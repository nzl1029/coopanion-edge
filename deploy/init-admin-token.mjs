import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_ROOT = fileURLToPath(new URL('../', import.meta.url));
const CACHE_SCHEMA_VERSION = 1;

function parseArgs(argv) {
  let dataDir = '';
  let label = 'Admin Device';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--data-dir' && argv[i + 1]) {
      dataDir = argv[++i];
    } else if (a === '--label' && argv[i + 1]) {
      label = argv[++i];
    } else if (a === '-h' || a === '--help') {
      console.log('Usage: node deploy/init-admin-token.mjs [--data-dir <dir>] [--label <name>]');
      process.exit(0);
    }
  }
  const resolvedDir = dataDir
    ? resolve(dataDir)
    : process.env.COOPANION_DATA_DIR
      ? resolve(process.env.COOPANION_DATA_DIR)
      : join(resolve(process.env.CORTICO_HOME || join(APP_ROOT, 'build', 'home')), 'companion');
  const cleanLabel = label.replace(/[\r\n\t\x00-\x1f\x7f[\]<>`]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 32) || 'Admin Device';
  return { dataDir: resolvedDir, label: cleanLabel };
}

function writeJsonAtomic(filePath, obj) {
  const tmp = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  renameSync(tmp, filePath);
}

const { dataDir, label } = parseArgs(process.argv.slice(2));
mkdirSync(dataDir, { recursive: true });

const now = new Date().toISOString();
const id = `tok_${randomBytes(6).toString('hex')}`;
const token = `cpk_${randomBytes(24).toString('hex')}`;
const record = { id, token, label, createdAt: now, revoked: false };

// 1. 写入/合并 remote-hub-cache.json
const cachePath = join(dataDir, 'remote-hub-cache.json');
let cache = {
  schemaVersion: CACHE_SCHEMA_VERSION,
  savedAt: now,
  devices: [],
  pairingTokens: [],
  sharedConfigs: {},
};
if (existsSync(cachePath)) {
  try {
    const parsed = JSON.parse(readFileSync(cachePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.schemaVersion === CACHE_SCHEMA_VERSION) {
      cache = {
        ...parsed,
        savedAt: now,
        devices: Array.isArray(parsed.devices) ? parsed.devices : [],
        pairingTokens: Array.isArray(parsed.pairingTokens) ? parsed.pairingTokens : [],
        sharedConfigs: parsed.sharedConfigs && typeof parsed.sharedConfigs === 'object' ? parsed.sharedConfigs : {},
      };
    }
  } catch {
    // 损坏文件保持新建，不破坏其他字段
  }
}
cache.pairingTokens.push(record);
writeJsonAtomic(cachePath, cache);

// 2. 写入/合并 remote-hub-admin-tokens.json
const adminPath = join(dataDir, 'remote-hub-admin-tokens.json');
const adminSet = new Set();
if (existsSync(adminPath)) {
  try {
    const parsed = JSON.parse(readFileSync(adminPath, 'utf8'));
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray(parsed.adminTokens)
        ? parsed.adminTokens
        : [];
    for (const item of list) {
      if (typeof item === 'string' && item.trim()) adminSet.add(item.trim());
    }
  } catch {
    // ignore invalid existing admin file
  }
}
adminSet.add(token);
writeJsonAtomic(adminPath, { adminTokens: [...adminSet] });

console.log(`已生成初始管理员配对令牌（${label}）`);
console.log(`Token: ${token}`);
console.log(`数据目录: ${dataDir}`);
console.log('提示：若云端 Core 已在运行，请重启服务使其加载新令牌。');
