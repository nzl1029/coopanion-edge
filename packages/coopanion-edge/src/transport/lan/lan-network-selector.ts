import { networkInterfaces } from 'node:os';
import type { WireLanEndpoint } from '../../core/protocol.ts';

/** 默认允许全部 RFC1918 私有局域网段（同 `/24` 优先，自动过滤虚拟网卡）。 */
export const DEFAULT_LAN_ALLOWED_CIDRS: readonly string[] = [
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
];

const VIRTUAL_IFACE_RE =
  /^(docker|veth|br-|virbr|vboxnet|vmnet|tailscale|utun|tun|tap|wg|zt|lo|wsl|vethernet|hyper-v|hamachi|zerotier|npcap)/i;

export function isVirtualInterfaceName(name: string): boolean {
  return VIRTUAL_IFACE_RE.test(name.trim());
}

/** 将点分十进制 IPv4 字符串转为 32 位无符号整数，非法返回 `null`。 */
export function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.trim().split('.');
  if (parts.length !== 4) return null;
  let val = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    val = ((val << 8) | n) >>> 0;
  }
  return val;
}

/** 提取任意合法 IPv4 的 `/24` 网段前缀（`a.b.c`）。 */
export function getIpv4Subnet24(ip: string): string | null {
  if (parseIpv4ToUint32(ip) === null) return null;
  const parts = ip.trim().split('.');
  return `${parts[0]}.${parts[1]}.${parts[2]}`;
}

/**
 * 判断 IPv4 是否命中 CIDR 或点分前缀规则：
 * - 支持标准 CIDR（如 `192.168.0.0/16`、`10.0.0.0/8`、`172.16.0.0/12`、`100.64.0.0/10`）
 * - 支持简写前缀（如 `192.168.`、`10.`、`192.168.1.20`）
 */
export function matchesIpv4Cidr(ip: string, rule: string): boolean {
  const ipNum = parseIpv4ToUint32(ip);
  if (ipNum === null) return false;
  const clean = rule.trim();
  if (!clean) return false;
  if (clean.includes('/')) {
    const [baseStr, prefixStr] = clean.split('/');
    const baseNum = parseIpv4ToUint32(baseStr);
    const prefix = Number(prefixStr);
    if (baseNum === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
    if (prefix === 0) return true;
    const mask = (0xffffffff << (32 - prefix)) >>> 0;
    return ((ipNum & mask) >>> 0) === ((baseNum & mask) >>> 0);
  }
  if (clean.endsWith('.')) {
    return ip.trim().startsWith(clean);
  }
  const exactNum = parseIpv4ToUint32(clean);
  return exactNum !== null && exactNum === ipNum;
}

/** 解析环境变量 `COOPANION_LAN_CIDRS`（逗号或分号分隔）。 */
export function parseLanCidrsEnv(raw?: string): string[] | undefined {
  if (!raw || !raw.trim()) return undefined;
  const items = raw
    .split(/[,;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

/** 采集本机命中允许 CIDR 列表的非回环、非虚拟网卡 IPv4 地址。 */
export function collectLocalLanIps(allowedCidrs: readonly string[] = DEFAULT_LAN_ALLOWED_CIDRS): string[] {
  const cidrs = allowedCidrs.length > 0 ? allowedCidrs : DEFAULT_LAN_ALLOWED_CIDRS;
  const ifaces = networkInterfaces();
  const out = new Set<string>();
  for (const [ifaceName, list] of Object.entries(ifaces)) {
    if (!list || isVirtualInterfaceName(ifaceName)) continue;
    for (const item of list) {
      if (item.family === 'IPv4' && !item.internal && cidrs.some((c) => matchesIpv4Cidr(item.address, c))) {
        out.add(item.address);
      }
    }
  }
  return [...out];
}

/** 过滤出本机允许探测的局域网端点，并按「同 `/24` 网段优先」排序。 */
export function filterAllowedLanEndpoints(
  localIps: readonly string[],
  remoteEndpoints: readonly WireLanEndpoint[],
  opts?: { allowedCidrs?: readonly string[]; sameSubnetOnly?: boolean; allowLoopbackForTest?: boolean },
): WireLanEndpoint[] {
  const cidrs = opts?.allowedCidrs && opts.allowedCidrs.length > 0 ? opts.allowedCidrs : DEFAULT_LAN_ALLOWED_CIDRS;
  const sameSubnetOnly = opts?.sameSubnetOnly ?? false;
  const localSubnets = new Set<string>();
  for (const ip of localIps) {
    if (opts?.allowLoopbackForTest && ip === '127.0.0.1') {
      localSubnets.add('127.0.0');
      continue;
    }
    if (!cidrs.some((c) => matchesIpv4Cidr(ip, c))) continue;
    const sub = getIpv4Subnet24(ip);
    if (sub) localSubnets.add(sub);
  }
  const sameSubnet: WireLanEndpoint[] = [];
  const otherAllowed: WireLanEndpoint[] = [];
  for (const ep of remoteEndpoints) {
    if (!ep || typeof ep.ip !== 'string' || !Number.isInteger(ep.port) || ep.port <= 0 || ep.port > 65535) continue;
    if (opts?.allowLoopbackForTest && ep.ip === '127.0.0.1') {
      if (localSubnets.has('127.0.0')) sameSubnet.push(ep);
      continue;
    }
    if (!cidrs.some((c) => matchesIpv4Cidr(ep.ip, c))) continue;
    const sub = getIpv4Subnet24(ep.ip);
    if (sub && localSubnets.has(sub)) {
      sameSubnet.push(ep);
    } else if (!sameSubnetOnly) {
      otherAllowed.push(ep);
    }
  }
  return [...sameSubnet, ...otherAllowed];
}

/** 判定两组端点之间是否具备局域网直连路由可能（用于 Hub 侧快速预判）。 */
export function hasSharedLanRoute(
  aEndpoints?: readonly WireLanEndpoint[],
  bEndpoints?: readonly WireLanEndpoint[],
  opts?: { allowLoopbackForTest?: boolean; requireSameSubnet24?: boolean },
): boolean {
  if (!aEndpoints?.length || !bEndpoints?.length) return false;
  const requireSame = opts?.requireSameSubnet24 ?? false;
  const validA = aEndpoints.filter((e) => parseIpv4ToUint32(e.ip) !== null && e.port > 0);
  const validB = bEndpoints.filter((e) => parseIpv4ToUint32(e.ip) !== null && e.port > 0);
  if (validA.length === 0 || validB.length === 0) return false;
  if (!requireSame) return true;
  const subsA = new Set<string>();
  for (const e of validA) {
    if (opts?.allowLoopbackForTest && e.ip === '127.0.0.1') subsA.add('127.0.0');
    else {
      const sub = getIpv4Subnet24(e.ip);
      if (sub) subsA.add(sub);
    }
  }
  for (const e of validB) {
    if (opts?.allowLoopbackForTest && e.ip === '127.0.0.1' && subsA.has('127.0.0')) return true;
    const sub = getIpv4Subnet24(e.ip);
    if (sub && subsA.has(sub)) return true;
  }
  return false;
}
