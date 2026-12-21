/**
 * Verifies zero-Agent residue in `build/edge/` via static AST / import-graph scanning (Section 7.1)
 * and prepares the flat Edge distribution directory (`build/edge-app/`).
 *
 * Run: `pnpm run pack:edge`
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const EDGE_STAGED = join(ROOT, 'build', 'edge');
const EDGE_APP_OUT = join(ROOT, 'build', 'edge-app');

/** Forbidden Agent runtime symbols & import specifiers that MUST NOT appear in `build/edge/`. */
export const FORBIDDEN_AGENT_SYMBOLS = [
  'MainLoop',
  'WakeBus',
  'EventStore',
  'Cormini',
  'cortico-provider-coo',
] as const;

export interface ResidueViolation {
  file: string;
  symbol: string;
  line: number;
}

function walkFiles(dir: string, acc: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkFiles(full, acc);
    } else if (/\.(ts|mts|js|mjs|cjs)$/.test(name)) {
      acc.push(full);
    }
  }
  return acc;
}

/**
 * Scans staged Edge runtime code (`packages/coopanion-edge` + `app/`) for forbidden Agent
 * imports or runtime symbol references. Comments are stripped before checking so doc notes
 * explaining "Zero WakeBus" do not trigger false positives.
 */
export function scanForAgentResidue(edgeRoot: string): ResidueViolation[] {
  const violations: ResidueViolation[] = [];
  const targetDirs = [
    join(edgeRoot, 'packages', 'coopanion-edge'),
    join(edgeRoot, 'app'),
  ];

  for (const dir of targetDirs) {
    if (!existsSync(dir)) continue;
    for (const file of walkFiles(dir)) {
      const raw = readFileSync(file, 'utf8');
      // Strip block comments and line comments without truncating `http://` / `https://` / `ws://` URLs
      const stripped = raw
        .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
        .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
      const lines = stripped.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (/^\s*import\s+type\b/.test(line)) continue;
        for (const sym of FORBIDDEN_AGENT_SYMBOLS) {
          const re = new RegExp(`\\b${sym.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')}\\b`);
          if (re.test(line)) {
            violations.push({
              file: relative(edgeRoot, file).split(sep).join('/'),
              symbol: sym,
              line: i + 1,
            });
          }
        }
      }
    }
  }
  return violations;
}

export function packEdge(): void {
  if (!existsSync(EDGE_STAGED)) {
    throw new Error('build/edge does not exist. Run `tsx scripts/stage-edge.ts` first.');
  }

  // Hard CI Gate: assert zero Agent residue
  const violations = scanForAgentResidue(EDGE_STAGED);
  if (violations.length > 0) {
    const details = violations.map((v) => `  - ${v.file}:${v.line} references forbidden symbol "${v.symbol}"`).join('\n');
    throw new Error(`CI Zero-Agent Assertion FAILED! Found forbidden Agent symbols in build/edge:\n${details}`);
  }

  // Assemble flat build/edge-app/ manifest (zero core/ and zero cortico-provider-coo)
  rmSync(EDGE_APP_OUT, { recursive: true, force: true });
  mkdirSync(EDGE_APP_OUT, { recursive: true });
  cpSync(EDGE_STAGED, EDGE_APP_OUT, { recursive: true });

  const rootPkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string };
  writeFileSync(
    join(EDGE_APP_OUT, 'package.json'),
    JSON.stringify(
      {
        name: 'coopanion-edge-client',
        productName: 'Coopanion Edge',
        version: rootPkg.version,
        private: true,
        type: 'module',
        main: 'app/main.cjs',
        coopanion: { mode: 'edge' },
        dependencies: {
          ws: '^8.21.3',
          tsx: '^4.23.15',
        },
      },
      null,
      2,
    ),
  );

  console.log(`pack-edge OK: zero Agent residue verified -> build/edge-app/`);
}

function isDirectEntry(): boolean {
  if (!process.argv[1]) return false;
  const selfPath = resolve(fileURLToPath(import.meta.url));
  const argvPath = resolve(process.argv[1]);
  return process.platform === 'win32'
    ? selfPath.toLowerCase() === argvPath.toLowerCase()
    : selfPath === argvPath;
}

if (isDirectEntry()) {
  packEdge();
}
