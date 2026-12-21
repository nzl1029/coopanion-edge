import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { buildStrictTlsOptions, type TlsTrustConfig } from '../core/ws-client.ts';

export const CORTICO_SESSION_COOKIE = 'cortico_session';
export const CORTICO_AUTH_HEADER = 'x-cortico-auth';

export interface RemoteWebUiAuthDeps {
  getRemoteCoreUrl: () => string | null;
  getPassword: () => string | null;
  getTlsConfig?: () => TlsTrustConfig | undefined;
}

export interface RemoteWebUiAuthStatus {
  required: boolean;
  authenticated: boolean;
  error: string | null;
}

/** 从 `Set-Cookie` 响应头数组里提取 `cortico_session=<token>`。 */
export function extractSessionCookie(setCookie: string | string[] | undefined): string | null {
  if (!setCookie) return null;
  const list = Array.isArray(setCookie) ? setCookie : [setCookie];
  for (const raw of list) {
    const first = raw.split(';', 1)[0]?.trim() ?? '';
    if (!first.startsWith(`${CORTICO_SESSION_COOKIE}=`)) continue;
    const value = first.slice(CORTICO_SESSION_COOKIE.length + 1).trim();
    if (value) return `${CORTICO_SESSION_COOKIE}=${value}`;
  }
  return null;
}

/** 将 `cortico_session=<token>` 合并进现有 `Cookie` 请求头，替换旧值。 */
export function mergeCookieHeader(
  existing: string | string[] | undefined,
  sessionCookie: string | null,
): string | undefined {
  const base = Array.isArray(existing) ? existing.join('; ') : existing;
  if (!sessionCookie) return base;
  if (!base || !base.trim()) return sessionCookie;
  const parts = base
    .split(';')
    .map((p) => p.trim())
    .filter((p) => p && !p.startsWith(`${CORTICO_SESSION_COOKIE}=`));
  parts.push(sessionCookie);
  return parts.join('; ');
}

/**
 * 远端 Core WebUI 密码登录态管理。
 * Cortico WebUI 启用访问密码后使用 HttpOnly Cookie `cortico_session` 鉴权；
 * 本类负责按需调用 `POST /api/auth/login` 获取并缓存该 Cookie，
 * 避免浏览器侧因 401 + `X-Cortico-Auth: required` 陷入 `location.reload()` 死循环。
 */
export class RemoteWebUiAuthSession {
  private readonly deps: RemoteWebUiAuthDeps;
  private cookie: string | null = null;
  private authRequired = false;
  private lastError: string | null = null;
  private lastFingerprint = '';
  private failedFingerprint: string | null = null;
  private loginInFlight: Promise<boolean> | null = null;

  constructor(deps: RemoteWebUiAuthDeps) {
    this.deps = deps;
  }

  private currentFingerprint(): string {
    const url = (this.deps.getRemoteCoreUrl() || '').trim();
    const pwd = this.deps.getPassword() || '';
    return `${url}\0${pwd}`;
  }

  private syncFingerprint(): void {
    const fp = this.currentFingerprint();
    if (fp !== this.lastFingerprint) {
      this.lastFingerprint = fp;
      this.cookie = null;
      this.authRequired = false;
      this.lastError = null;
      this.failedFingerprint = null;
    }
  }

  reset(): void {
    this.lastFingerprint = this.currentFingerprint();
    this.cookie = null;
    this.authRequired = false;
    this.lastError = null;
    this.failedFingerprint = null;
  }

  hasPassword(): boolean {
    return Boolean(this.deps.getPassword());
  }

  getCookieHeader(): string | null {
    this.syncFingerprint();
    return this.cookie;
  }

  /** 远端要求密码且当前未持有有效会话（未填密码或密码已验证失败）。 */
  isAuthBlocked(): boolean {
    this.syncFingerprint();
    if (!this.authRequired || this.cookie) return false;
    if (!this.hasPassword()) return true;
    return this.failedFingerprint === this.currentFingerprint();
  }

  getStatus(): RemoteWebUiAuthStatus {
    this.syncFingerprint();
    return {
      required: this.authRequired,
      authenticated: Boolean(this.cookie),
      error: this.lastError,
    };
  }

  /** 当任意远端请求收到 `401` + `X-Cortico-Auth` 时调用。 */
  markAuthRequired(): void {
    this.syncFingerprint();
    this.cookie = null;
    this.authRequired = true;
    if (!this.hasPassword()) {
      this.lastError = '远端 WebUI 已启用密码，请在「远端连接」中填写访问密码';
    }
  }

  /**
   * 确保持有远端 WebUI 的登录 Cookie。
   * - 已有缓存 Cookie 时直接返回 true；
   * - 未配置密码或该密码已失败过时立即返回 false（避免触发远端 1s 串行失败队列）；
   * - 并发调用合并为单次 `POST /api/auth/login`。
   */
  async ensureLoggedIn(timeoutMs = 6_000): Promise<boolean> {
    this.syncFingerprint();
    const base = (this.deps.getRemoteCoreUrl() || '').trim();
    const password = this.deps.getPassword() || '';
    if (!base) return false;
    if (this.cookie) return true;
    if (!password) {
      if (this.authRequired) {
        this.lastError = '远端 WebUI 已启用密码，请在「远端连接」中填写访问密码';
      }
      return false;
    }
    const fp = this.currentFingerprint();
    if (this.failedFingerprint === fp) return false;
    if (this.loginInFlight) return this.loginInFlight;

    const run = this.performLogin(base, password, fp, timeoutMs).finally(() => {
      if (this.loginInFlight === run) {
        this.loginInFlight = null;
      }
    });
    this.loginInFlight = run;
    return run;
  }

  private async performLogin(base: string, password: string, fp: string, timeoutMs: number): Promise<boolean> {
    let target: URL;
    try {
      target = new URL('/api/auth/login', base);
    } catch {
      return false;
    }
    const isHttps = target.protocol === 'https:';
    let tlsOpts: Record<string, unknown> = {};
    if (isHttps) {
      try {
        tlsOpts = buildStrictTlsOptions(this.deps.getTlsConfig?.());
      } catch {
        return false;
      }
    }
    const payload = Buffer.from(JSON.stringify({ password }), 'utf8');
    const headers: Record<string, string> = {
      accept: 'application/json',
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(payload.byteLength),
    };
    const reqFn = isHttps ? httpsRequest : httpRequest;

    return new Promise<boolean>((resolve) => {
      const req = reqFn(
        target,
        { method: 'POST', headers, timeout: timeoutMs, ...tlsOpts },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            const status = res.statusCode ?? 502;
            // 若在请求期间用户修改了地址或密码，丢弃过期结果
            if (this.currentFingerprint() !== fp) {
              resolve(false);
              return;
            }
            if (status >= 200 && status < 300) {
              const extracted = extractSessionCookie(res.headers['set-cookie']);
              this.cookie = extracted;
              this.authRequired = false;
              this.lastError = null;
              this.failedFingerprint = null;
              resolve(true);
              return;
            }
            if (status === 401) {
              this.cookie = null;
              this.authRequired = true;
              this.failedFingerprint = fp;
              this.lastError = '远端 WebUI 密码错误，请检查后重新保存';
              resolve(false);
              return;
            }
            resolve(false);
          });
        },
      );
      req.on('timeout', () => req.destroy(new Error('login timeout')));
      req.on('error', () => resolve(false));
      req.write(payload);
      req.end();
    });
  }
}
