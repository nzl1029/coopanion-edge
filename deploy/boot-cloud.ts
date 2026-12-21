/**
 * 无头云端服务器独立启动入口（`node --import tsx deploy/boot-cloud.ts`）。
 *
 * 与桌面版 `core/boot.ts` 的区别：
 * - 不加载 `cortico-world-desktop-pet`（无 Electron 依赖，不触发无头环境下载阻塞）；
 * - 将 `cortico-world-remote-hub` 作为内置 World 装配（默认启用、防误关、免建 extensions 软链）；
 * - 直接复用上游 `vendor/cortico` 与 `core/` 的无桌宠模块，保持上游目录零修改。
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = fileURLToPath(new URL('../', import.meta.url));
const CORTICO = process.env.CORTICO_COMPANION_ROOT ?? join(APP, 'build', 'cortico');
if (!existsSync(join(CORTICO, 'src', 'core'))) {
  console.error(`Cortico not found: ${CORTICO} (from source, run \`corepack pnpm run build:cortico\` first)`);
  process.exit(2);
}

process.env.CORTICO_HOME ??= join(APP, 'build', 'home');
process.env.CORTICO_EXTENSIONS_DIR ??= join(APP, 'build', 'data', 'extensions');

await import(pathToFileURL(join(CORTICO, 'src', 'extensions', 'runtime.ts')).href);
const { main } = await import('./cloud-companion.ts');
await main();
