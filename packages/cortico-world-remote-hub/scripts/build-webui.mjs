import { build } from 'esbuild';
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

mkdirSync(join(ROOT, 'dist'), { recursive: true });

await build({
  entryPoints: [join(ROOT, 'src', 'webui', 'client.ts')],
  outfile: join(ROOT, 'dist', 'webui.js'),
  bundle: true,
  format: 'esm',
  target: 'es2022',
  platform: 'browser',
  minify: true,
  sourcemap: true,
  logLevel: 'warning',
});

copyFileSync(join(ROOT, 'src', 'webui', 'styles.css'), join(ROOT, 'dist', 'webui.css'));
