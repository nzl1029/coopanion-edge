import { readFile, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { safeDecodeURIComponent } from './security.ts';

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

interface CachedAsset {
  mtimeMs: number;
  size: number;
  etag: string;
  contentType: string;
  bytes: Buffer;
}

const MAX_CACHE_ENTRIES = 128;
const MAX_CACHED_FILE_BYTES = 2 * 1024 * 1024;
const assetCache = new Map<string, CachedAsset>();

function putCache(filePath: string, entry: CachedAsset): void {
  if (assetCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = assetCache.keys().next().value;
    if (oldestKey !== undefined) assetCache.delete(oldestKey);
  }
  assetCache.set(filePath, entry);
}

export interface ServeStaticAssetOptions {
  defaultFile?: string;
  cacheControl?: string;
  extraHeaders?: Record<string, string>;
}

/**
 * 异步静态资源服务（`fs/promises` + 轻量 mtime/ETag 内存缓存），替代同步 `existsSync`/`readFileSync`。
 * 返回 `true` 表示已命中并写出响应，`false` 表示文件不存在或越界未处理。
 */
export async function serveStaticAsset(
  req: IncomingMessage,
  res: ServerResponse,
  rootDir: string,
  encodedRelPath: string,
  opts: ServeStaticAssetOptions = {},
): Promise<boolean> {
  const decoded = safeDecodeURIComponent(encodedRelPath);
  if (decoded === null) {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Invalid URI encoding');
    return true;
  }

  const normalizedRoot = resolve(rootDir);
  const rel = decoded.replace(/^\/+/, '') || (opts.defaultFile ?? 'index.html');
  const targetFile = resolve(normalizedRoot, rel);
  if (targetFile !== normalizedRoot && !targetFile.startsWith(normalizedRoot + sep)) {
    return false;
  }

  let st;
  try {
    st = await stat(targetFile);
  } catch {
    return false;
  }
  if (!st.isFile()) return false;

  const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  const contentType = MIME_BY_EXT[extname(targetFile).toLowerCase()] ?? 'application/octet-stream';
  const commonHeaders: Record<string, string | number> = {
    'content-type': contentType,
    etag,
    'cache-control': opts.cacheControl ?? 'no-cache',
    ...(opts.extraHeaders ?? {}),
  };

  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, commonHeaders);
    res.end();
    return true;
  }

  let bytes: Buffer;
  const cached = assetCache.get(targetFile);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    bytes = cached.bytes;
  } else {
    try {
      bytes = await readFile(targetFile);
    } catch {
      return false;
    }
    if (bytes.byteLength <= MAX_CACHED_FILE_BYTES) {
      putCache(targetFile, { mtimeMs: st.mtimeMs, size: st.size, etag, contentType, bytes });
    }
  }

  const method = (req.method || 'GET').toUpperCase();
  res.writeHead(200, {
    ...commonHeaders,
    'content-length': bytes.byteLength,
  });
  res.end(method === 'HEAD' ? undefined : bytes);
  return true;
}

export function clearStaticAssetCache(): void {
  assetCache.clear();
}
