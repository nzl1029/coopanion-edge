import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { Language } from '../../../../vendor/cortico/src/core/language.ts';

export type WorldInstallTarget = 'ask' | 'local' | 'remote';

export const EDGE_LANGUAGE_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'zh', label: '简体中文' },
  { value: 'zh-Hant', label: '繁體中文' },
  { value: 'en', label: 'English' },
  { value: 'ja', label: '日本語' },
  { value: 'ko', label: '한국어' },
  { value: 'fr', label: 'Français' },
  { value: 'de', label: 'Deutsch' },
  { value: 'es-419', label: 'Español (Latinoamérica)' },
  { value: 'pt-BR', label: 'Português (Brasil)' },
  { value: 'it', label: 'Italiano' },
  { value: 'ru', label: 'Русский' },
];

export type PetFxMode = 'off' | '2d' | 'full';

export function normalizePetFxMode(raw: unknown): PetFxMode {
  if (raw === 'off' || raw === '2d' || raw === 'full') return raw;
  return 'full';
}

export function normalizePetFxEasterEgg(raw: unknown): boolean {
  return raw !== false;
}

export function normalizePetFxJsTofu(raw: unknown): boolean {
  return raw !== false;
}

export interface PersistedEdgeState {
  deviceId: string;
  deviceAlias: string;
  remoteCoreUrl: string;
  hubWsUrl: string;
  hubHttpUrl: string;
  pairingToken: string;
  remoteWebUiPassword: string;
  pinnedSha256?: string;
  caPath?: string;
  worldInstallTarget: WorldInstallTarget;
  onboarded?: boolean;
  pendingRemoteUpdate?: { targetTag: string; targetVersion: string; startedAt: number };
  /** 可编辑的局域网直连允许 CIDR 列表（默认 RFC1918 私网三段）。 */
  lanAllowedCidrs?: string[];
  /** 是否仅探测与本机同 `/24` 网段的局域网端点（默认 `true`）。 */
  lanSameSubnetOnly?: boolean;
  /** 本机桌宠特效引擎模式：'off'（不注入）| '2d'（仅轻量 2D）| 'full'（完整 2D + WebGL2，默认）。 */
  petFxMode?: PetFxMode;
  /** 是否允许随机抽中声明了 `easterEgg: true` 的彩蛋特效（默认 `true`；关闭后仍允许手动指定/预览）。 */
  petFxEasterEgg?: boolean;
  /** 是否对跨端同步到达的新增/变更 `.js` 特效脚本启用首次信任审核（TOFU，默认 `true`）。 */
  petFxJsTofu?: boolean;
  localWorldConfigs: Record<string, Record<string, unknown>>;
  companionConfig?: Record<string, unknown>;
}

export interface SecretCodec {
  encrypt(values: Record<string, string>): Promise<Record<string, string> | null>;
  decrypt(values: Record<string, string>): Promise<Record<string, string> | null>;
}

export const EDGE_STATE_SCHEMA_VERSION = 1;

interface DiskEdgeState extends PersistedEdgeState {
  schemaVersion?: number;
  encryptedSecrets?: {
    pairingToken?: string;
    remoteWebUiPassword?: string;
  };
}

const VALID_LANGUAGES = new Set(EDGE_LANGUAGE_OPTIONS.map((o) => o.value));

export function normalizeEdgeLanguage(raw: unknown): Language {
  if (typeof raw !== 'string') return 'zh';
  const trimmed = raw.trim();
  if (VALID_LANGUAGES.has(trimmed)) return trimmed as Language;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('zh-tw') || lower.startsWith('zh-hk') || lower.startsWith('zh-mo') || lower.includes('hant')) return 'zh-Hant';
  if (lower.startsWith('zh')) return 'zh';
  if (lower.startsWith('ja')) return 'ja';
  if (lower.startsWith('ko')) return 'ko';
  if (lower.startsWith('fr')) return 'fr';
  if (lower.startsWith('de')) return 'de';
  if (lower.startsWith('es')) return 'es-419';
  if (lower.startsWith('pt')) return 'pt-BR';
  if (lower.startsWith('it')) return 'it';
  if (lower.startsWith('ru')) return 'ru';
  if (lower.startsWith('en')) return 'en';
  return 'zh';
}

function buildStateFromParsed(
  parsed: Partial<DiskEdgeState>,
  decrypted?: Record<string, string> | null,
): PersistedEdgeState {
  return {
    deviceId: parsed.deviceId || `edge-${randomUUID()}`,
    deviceAlias: parsed.deviceAlias || hostname(),
    remoteCoreUrl: parsed.remoteCoreUrl || process.env.COOPANION_REMOTE_CORE_URL || '',
    hubWsUrl: parsed.hubWsUrl || process.env.COOPANION_HUB_WS_URL || '',
    hubHttpUrl: parsed.hubHttpUrl || process.env.COOPANION_HUB_HTTP_URL || '',
    pairingToken: decrypted?.pairingToken || parsed.pairingToken || process.env.COOPANION_PAIRING_TOKEN || '',
    remoteWebUiPassword:
      decrypted?.remoteWebUiPassword || parsed.remoteWebUiPassword || process.env.COOPANION_REMOTE_WEBUI_PASSWORD || '',
    pinnedSha256: parsed.pinnedSha256,
    caPath: parsed.caPath,
    worldInstallTarget: parsed.worldInstallTarget || 'ask',
    ...(parsed.onboarded ? { onboarded: true } : {}),
    ...(parsed.pendingRemoteUpdate ? { pendingRemoteUpdate: parsed.pendingRemoteUpdate } : {}),
    ...(Array.isArray(parsed.lanAllowedCidrs) ? { lanAllowedCidrs: parsed.lanAllowedCidrs } : {}),
    ...(typeof parsed.lanSameSubnetOnly === 'boolean' ? { lanSameSubnetOnly: parsed.lanSameSubnetOnly } : {}),
    ...(parsed.petFxMode ? { petFxMode: normalizePetFxMode(parsed.petFxMode) } : {}),
    ...(typeof parsed.petFxEasterEgg === 'boolean' ? { petFxEasterEgg: parsed.petFxEasterEgg } : {}),
    ...(typeof parsed.petFxJsTofu === 'boolean' ? { petFxJsTofu: parsed.petFxJsTofu } : {}),
    localWorldConfigs: parsed.localWorldConfigs || {},
    companionConfig: parsed.companionConfig || {},
  };
}

function createFreshState(): PersistedEdgeState {
  return {
    deviceId: `edge-${randomUUID()}`,
    deviceAlias: hostname(),
    remoteCoreUrl: process.env.COOPANION_REMOTE_CORE_URL || '',
    hubWsUrl: process.env.COOPANION_HUB_WS_URL || '',
    hubHttpUrl: process.env.COOPANION_HUB_HTTP_URL || '',
    pairingToken: process.env.COOPANION_PAIRING_TOKEN || '',
    remoteWebUiPassword: process.env.COOPANION_REMOTE_WEBUI_PASSWORD || '',
    worldInstallTarget: 'ask',
    localWorldConfigs: {},
    companionConfig: {},
  };
}

function archiveIncompatibleEdgeState(file: string, reason: string, oldVersion?: unknown): void {
  if (!existsSync(file)) return;
  const tag = typeof oldVersion === 'number' && Number.isFinite(oldVersion) ? `v${oldVersion}` : 'legacy';
  const backup = `${file}.${tag}.bak`;
  try {
    renameSync(file, backup);
    console.warn(`[edge-state:warn] archived incompatible edge-state.json (${reason}) -> ${backup}; resetting to onboarding`);
  } catch (err) {
    console.warn(
      `[edge-state:warn] failed to archive incompatible edge-state.json (${reason}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function writeDiskState(dataDir: string, disk: DiskEdgeState): void {
  mkdirSync(dataDir, { recursive: true });
  const file = join(dataDir, 'edge-state.json');
  const tmp = `${file}.tmp`;
  const payload: DiskEdgeState = {
    schemaVersion: EDGE_STATE_SCHEMA_VERSION,
    ...disk,
  };
  writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, file);
}

export function loadOrCreateEdgeState(dataDir: string): PersistedEdgeState {
  const file = join(dataDir, 'edge-state.json');
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<DiskEdgeState>;
      if (parsed.schemaVersion !== EDGE_STATE_SCHEMA_VERSION) {
        archiveIncompatibleEdgeState(
          file,
          `schemaVersion=${String(parsed.schemaVersion)}, expected=${EDGE_STATE_SCHEMA_VERSION}`,
          parsed.schemaVersion,
        );
      } else {
        return buildStateFromParsed(parsed);
      }
    } catch (err) {
      archiveIncompatibleEdgeState(file, `invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const fresh = createFreshState();
  saveEdgeState(dataDir, fresh);
  return fresh;
}

export function saveEdgeState(dataDir: string, state: PersistedEdgeState): void {
  writeDiskState(dataDir, state);
}

export async function loadOrCreateEdgeStateAsync(
  dataDir: string,
  codec?: SecretCodec,
): Promise<PersistedEdgeState> {
  const file = join(dataDir, 'edge-state.json');
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<DiskEdgeState>;
      if (parsed.schemaVersion !== EDGE_STATE_SCHEMA_VERSION) {
        archiveIncompatibleEdgeState(
          file,
          `schemaVersion=${String(parsed.schemaVersion)}, expected=${EDGE_STATE_SCHEMA_VERSION}`,
          parsed.schemaVersion,
        );
      } else {
        const enc = parsed.encryptedSecrets;
        let decrypted: Record<string, string> | null = null;
        if (codec && enc && typeof enc === 'object') {
          const toDecrypt: Record<string, string> = {};
          if (typeof enc.pairingToken === 'string' && enc.pairingToken) toDecrypt.pairingToken = enc.pairingToken;
          if (typeof enc.remoteWebUiPassword === 'string' && enc.remoteWebUiPassword) toDecrypt.remoteWebUiPassword = enc.remoteWebUiPassword;
          if (Object.keys(toDecrypt).length > 0) {
            decrypted = await codec.decrypt(toDecrypt);
          }
        }
        const state = buildStateFromParsed(parsed, decrypted);
        const hadPlaintextOnDisk = Boolean(parsed.pairingToken || parsed.remoteWebUiPassword);
        if (codec && hadPlaintextOnDisk) {
          await saveEdgeStateAsync(dataDir, state, codec);
        }
        return state;
      }
    } catch (err) {
      archiveIncompatibleEdgeState(file, `invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const fresh = createFreshState();
  await saveEdgeStateAsync(dataDir, fresh, codec);
  return fresh;
}

export async function saveEdgeStateAsync(
  dataDir: string,
  state: PersistedEdgeState,
  codec?: SecretCodec,
): Promise<void> {
  const toEncrypt: Record<string, string> = {};
  if (state.pairingToken) toEncrypt.pairingToken = state.pairingToken;
  if (state.remoteWebUiPassword) toEncrypt.remoteWebUiPassword = state.remoteWebUiPassword;

  if (codec && Object.keys(toEncrypt).length > 0) {
    const encrypted = await codec.encrypt(toEncrypt);
    if (encrypted) {
      const disk: DiskEdgeState = {
        ...state,
        pairingToken: '',
        remoteWebUiPassword: '',
        encryptedSecrets: {
          ...(encrypted.pairingToken ? { pairingToken: encrypted.pairingToken } : {}),
          ...(encrypted.remoteWebUiPassword ? { remoteWebUiPassword: encrypted.remoteWebUiPassword } : {}),
        },
      };
      writeDiskState(dataDir, disk);
      return;
    }
  }

  writeDiskState(dataDir, state);
}

export function deepMergeRecord(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = deepMergeRecord(out[k] as Record<string, unknown>, v as Record<string, unknown>);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

export function flattenDotPaths(
  obj: Record<string, unknown>,
  prefix: string,
  out: Record<string, unknown> = {},
): Record<string, unknown> {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      flattenDotPaths(v as Record<string, unknown>, key, out);
    } else {
      out[key] = v;
    }
  }
  return out;
}

export function setByDotPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split('.').filter(Boolean);
  if (parts.length === 0) return;
  let cur: Record<string, unknown> = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    if (!cur[p] || typeof cur[p] !== 'object' || Array.isArray(cur[p])) {
      cur[p] = {};
    }
    cur = cur[p] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]] = value;
}
