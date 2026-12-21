export type ConfigFieldScope = 'shared' | 'local';

/**
 * 内置 World 的字段归属分类表：这些官方/已知 World 的上游
 * `configSchema` 没有显式标注 `shared` / `local`。
 *
 * 安全默认（3.3.2 节）：
 * 未显式列为 `'shared'` 的字段一律归 `'local'`，避免未适配的第三方
 * World 把系统路径、令牌或 CUA 开关同步到其他设备。
 */
export const BUILTIN_WORLD_SHARED_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  'desktop-pet': new Set([
    'skin',
    'looks',
    'figureScales',
    'user',
    'roam',
    'snoreSeconds',
    'selfAdjust',
    'selfAdjustCustom',
    'touch',
    'sound',
    'look',
    'figure',
    'figureId',
    'packId',
    'theme',
    'bubbleScale',
    'scale',
    'opacity',
    'habits',
    'personaOverlay',
    'promptOverride',
    'favouriteLooks',
    'language',
  ]),
};

/**
 * 已知明确归属本机的内置 World 顶层字段表（用于与上游 `DESKTOP_PET_DEFAULTS` 对账）。
 * 上游新增顶层字段时，契约单测会因“未归类”立即失败，防止静默不同步。
 */
export const BUILTIN_WORLD_KNOWN_LOCAL_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  'desktop-pet': new Set([
    'enabled',
    'port',
    'window',
    'sounds',
    'speech',
    'rememberPosition',
    'petX',
    'petY',
    'hoverButtons',
    'doubleClickChat',
    'typeKey',
    'throughPauseKey',
    'statusBubble',
    'saidBubbles',
    'saidBubbleHoldSec',
    'cua',
    'asr',
  ]),
};

/** 明确受保护的本地字段，永远不允许变成共享项。 */
export const ALWAYS_LOCAL_FIELDS = new Set<string>([
  'cua',
  'cuaEnabled',
  'cua.enabled',
  'cuaConfirm',
  'computerUse',
  'computerUse.enabled',
  'asrModelPath',
  'ttsModelPath',
  'micDeviceId',
  'microphone',
  'audioInput',
  'windowBounds',
  'displayId',
  'localPath',
  'token',
  'secret',
  'apiKey',
]);

export interface SplitConfigResult {
  localPatch: Record<string, unknown>;
  sharedPatch: Record<string, unknown>;
  hasLocal: boolean;
  hasShared: boolean;
}

/**
 * 从第三方 World 插件的 `package.json`（`cortico.sharedConfigFields`）
 * 或 `configGroups`（JSON Schema 属性中的 `'x-edge-scope': 'shared'`）
 * 提取插件自主声明的可共享字段集合。
 *
 * 注意：安全底线锁（`ALWAYS_LOCAL_FIELDS` 与 `cua`/`secret`/`token`/`path`）
 * 仍在 `classifyWorldField()` 中具有最高优先级，防止插件误共享敏感字段。
 */
export function extractDeclaredSharedFields(input: {
  worldId?: string;
  packageJson?: unknown;
  configGroups?: unknown;
}): Set<string> {
  const out = new Set<string>();
  const prefix = input.worldId ? `worlds.${input.worldId}.` : '';
  const normalizeKey = (raw: string): string => {
    const trimmed = raw.trim();
    if (!trimmed) return '';
    if (prefix && trimmed.startsWith(prefix)) return trimmed.slice(prefix.length);
    const generic = trimmed.match(/^worlds\.[^.]+\.(.+)$/);
    return generic ? generic[1] : trimmed;
  };

  const pkg = input.packageJson as { cortico?: { sharedConfigFields?: unknown } } | undefined;
  const declaredList = pkg?.cortico?.sharedConfigFields;
  if (Array.isArray(declaredList)) {
    for (const item of declaredList) {
      if (typeof item === 'string') {
        const key = normalizeKey(item);
        if (key) out.add(key);
      }
    }
  }

  const visitSchema = (schema: unknown): void => {
    if (!schema || typeof schema !== 'object') return;
    const props = (schema as { properties?: unknown }).properties;
    if (!props || typeof props !== 'object') return;
    for (const [propKey, propDef] of Object.entries(props as Record<string, unknown>)) {
      if (!propDef || typeof propDef !== 'object') continue;
      const scope = (propDef as Record<string, unknown>)['x-edge-scope'];
      if (scope === 'shared') {
        const key = normalizeKey(propKey);
        if (key) {
          out.add(key);
          const topKey = key.split('.')[0];
          if (topKey) out.add(topKey);
        }
      }
      visitSchema(propDef);
    }
  };

  if (Array.isArray(input.configGroups)) {
    for (const entry of input.configGroups) {
      if (!entry || typeof entry !== 'object') continue;
      const groupObj = (entry as { group?: unknown; schema?: unknown }).group ?? entry;
      if (groupObj && typeof groupObj === 'object') {
        visitSchema((groupObj as { schema?: unknown }).schema);
      }
    }
  }

  return out;
}

export function classifyWorldField(
  worldId: string,
  fieldKey: string,
  explicitSharedFields?: ReadonlySet<string>,
): ConfigFieldScope {
  if (ALWAYS_LOCAL_FIELDS.has(fieldKey)) return 'local';
  const lower = fieldKey.toLowerCase();
  if (lower.includes('cua') || lower.includes('secret') || lower.includes('token') || lower.includes('path')) {
    return 'local';
  }
  if (explicitSharedFields?.has(fieldKey)) return 'shared';
  const builtin = BUILTIN_WORLD_SHARED_FIELDS[worldId];
  if (builtin?.has(fieldKey)) return 'shared';
  // 安全兜底：未知的第三方字段一律留在本机
  return 'local';
}

/**
 * 把一个 World 配置补丁拆成 `localPatch`（仅本机落盘）
 * 与 `sharedPatch`（转发远端并经 `config.sync` 同步）。
 */
export function splitWorldConfig(
  worldId: string,
  patch: Record<string, unknown>,
  explicitSharedFields?: ReadonlySet<string>,
): SplitConfigResult {
  const localPatch: Record<string, unknown> = {};
  const sharedPatch: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(patch)) {
    // 即使以 `{ cua: { enabled: true } }` 形式传入，也安全处理嵌套的 `cua` 对象
    if (key === 'cua' || key === 'computerUse') {
      localPatch[key] = value;
      continue;
    }
    const scope = classifyWorldField(worldId, key, explicitSharedFields);
    if (scope === 'shared') {
      sharedPatch[key] = value;
    } else {
      localPatch[key] = value;
    }
  }

  return {
    localPatch,
    sharedPatch,
    hasLocal: Object.keys(localPatch).length > 0,
    hasShared: Object.keys(sharedPatch).length > 0,
  };
}

/**
 * 把远端 `sharedConfig` 与本机私有配置合并，供 `console/` 渲染。
 * 本机私有字段始终优先于远端值（保护 CUA 安全锁与系统路径）。
 */
export function mergeWorldConfig(
  worldId: string,
  remoteShared: Record<string, unknown> | undefined,
  localPrivate: Record<string, unknown> | undefined,
  explicitSharedFields?: ReadonlySet<string>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (remoteShared) {
    for (const [k, v] of Object.entries(remoteShared)) {
      // 防御性过滤：即使远端下发了受保护的本地键，也绝不覆盖本机安全锁
      if (classifyWorldField(worldId, k, explicitSharedFields) === 'shared') {
        result[k] = v;
      }
    }
  }
  if (localPrivate) {
    for (const [k, v] of Object.entries(localPrivate)) {
      result[k] = v;
    }
  }
  return result;
}

function isNonEmptySharedValue(val: unknown): boolean {
  if (val === undefined || val === null) return false;
  if (typeof val === 'string') return val.trim().length > 0;
  if (typeof val === 'object' && !Array.isArray(val)) {
    return Object.keys(val as Record<string, unknown>).length > 0;
  }
  return true;
}

function isMissingRemoteSharedValue(val: unknown): boolean {
  if (val === undefined || val === null) return true;
  if (typeof val === 'string') return val.trim().length === 0;
  return false;
}

/**
 * 计算上线握手时需要从本机持久化配置回补到云端的共享字段差集：
 * - 仅以本机持久化记录 `persistedLocal` 为来源（空机返回 `{}`，不会把默认值灌入云端）；
 * - 仅回补云端缺失（`undefined`/`null`/空串）且本机存在有效值的共享字段。
 */
export function computeSharedConfigBackfill(
  worldId: string,
  persistedLocal: Record<string, unknown> | undefined,
  remoteShared: Record<string, unknown> | undefined,
  opts?: { explicitSharedFields?: ReadonlySet<string> },
): Record<string, unknown> {
  if (!persistedLocal || typeof persistedLocal !== 'object' || Array.isArray(persistedLocal)) return {};
  const split = splitWorldConfig(worldId, persistedLocal, opts?.explicitSharedFields);
  const missing: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(split.sharedPatch)) {
    if (!isNonEmptySharedValue(value)) continue;
    if (isMissingRemoteSharedValue(remoteShared?.[key])) missing[key] = value;
  }
  return missing;
}
