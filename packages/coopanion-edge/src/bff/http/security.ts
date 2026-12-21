import type { IncomingMessage, ServerResponse } from 'node:http';
import { joinRemoteUrl } from '../../core/protocol.ts';

export const MAX_JSON_BODY_BYTES = 10 * 1024 * 1024;

export class BodyTooLargeError extends Error {
  readonly statusCode = 413;
  constructor(limitBytes = MAX_JSON_BODY_BYTES) {
    super(`Request body exceeds ${Math.round(limitBytes / (1024 * 1024))}MB limit`);
    this.name = 'BodyTooLargeError';
  }
}

export class InvalidJsonBodyError extends Error {
  readonly statusCode = 400;
  constructor(cause?: unknown) {
    super(`Invalid JSON body: ${cause instanceof Error ? cause.message : String(cause ?? 'parse error')}`);
    this.name = 'InvalidJsonBodyError';
  }
}

export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || h === '::1';
}

export function safeDecodeURIComponent(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export function isValidRequestPath(rawUrl: string): boolean {
  if (!rawUrl || !rawUrl.startsWith('/') || rawUrl.startsWith('//') || rawUrl.startsWith('/\\')) {
    return false;
  }
  for (let i = 0; i < rawUrl.length; i += 1) {
    const code = rawUrl.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

export function resolveSafeRemoteUrl(path: string, base: string): URL | null {
  if (!isValidRequestPath(path)) {
    return null;
  }
  try {
    return joinRemoteUrl(base, path);
  } catch {
    return null;
  }
}

export function isLoopbackOriginAllowed(req: IncomingMessage, port: number): boolean {
  const rawHost = String(req.headers.host || '').trim();
  if (rawHost) {
    try {
      const parsedHost = new URL(`http://${rawHost}`);
      if (!isLoopbackHost(parsedHost.hostname)) {
        return false;
      }
    } catch {
      return false;
    }
  }
  if (String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site') {
    return false;
  }
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const u = new URL(origin);
    const defaultPort = u.protocol === 'https:' ? 443 : 80;
    const originPort = Number(u.port || defaultPort);
    return isLoopbackHost(u.hostname) && originPort === port;
  } catch {
    return false;
  }
}

/**
 * 反向代理改写 Host 后，浏览器自带的 Origin 仍是本机 BFF 的地址，与远端 Host 不同名；
 * Core 的 isForeignOrigin() 按 Host 校验，会把它判成跨站并对所有非 GET 请求回 403。
 * 因此只有在 Origin 与本次请求的 Host 同源（即本就属于本 BFF 自己）时才改写成远端 origin；
 * 外站 Origin 与 `null`/非法 Origin 原样转发，继续交给 Core 的同源闸门拦下。
 */
export function normalizeProxyOrigin(
  origin: string | string[],
  incomingHost: string | string[] | undefined,
  remote: URL,
): string | string[] {
  const raw = typeof origin === 'string' ? origin.trim() : '';
  const hostHeader = typeof incomingHost === 'string' ? incomingHost.trim() : '';
  if (!raw || !hostHeader) return origin;
  let parsed: URL;
  let self: URL;
  try {
    parsed = new URL(raw);
    self = new URL(`http://${hostHeader}`);
  } catch {
    return origin;
  }
  const originName = parsed.hostname.toLowerCase();
  const selfName = self.hostname.toLowerCase();
  const defaultPort = (protocol: string): string => (protocol === 'https:' ? '443' : '80');
  const originPort = parsed.port || defaultPort(parsed.protocol);
  const selfPort = self.port || defaultPort(self.protocol);
  const sameHost = originName === selfName || (isLoopbackHost(originName) && isLoopbackHost(selfName));
  if (!sameHost || originPort !== selfPort) return origin;
  return remote.origin;
}

export function readJsonBody(req: IncomingMessage, maxBytes = MAX_JSON_BODY_BYTES): Promise<Record<string, unknown>> {
  const rawLen = req.headers['content-length'];
  const declaredLen = typeof rawLen === 'string' && /^\d+$/.test(rawLen.trim()) ? Number(rawLen.trim()) : 0;
  if (declaredLen > maxBytes) {
    req.resume();
    return Promise.reject(new BodyTooLargeError(maxBytes));
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on('data', (c: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      total += buf.byteLength;
      if (total > maxBytes) {
        chunks.length = 0;
        req.resume();
        fail(new BodyTooLargeError(maxBytes));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          resolve(parsed as Record<string, unknown>);
        } else {
          resolve({});
        }
      } catch (err) {
        reject(new InvalidJsonBodyError(err));
      }
    });
    req.on('error', (err) => fail(err));
  });
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

export function sendBodyError(res: ServerResponse, err: unknown): boolean {
  if (err instanceof BodyTooLargeError) {
    sendJson(res, 413, { ok: false, error: err.message });
    return true;
  }
  if (err instanceof InvalidJsonBodyError) {
    sendJson(res, 400, { ok: false, error: err.message });
    return true;
  }
  return false;
}
