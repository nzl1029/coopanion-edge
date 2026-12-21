#!/usr/bin/env node
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { SUITES } from './scenarios.mjs';
import { runJointTestSuite } from './joint-runner.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

function resolveElectronBin() {
  const candidates = process.platform === 'win32'
    ? [
        path.join(REPO_ROOT, 'node_modules', 'electron', 'dist', 'electron.exe'),
        path.join(REPO_ROOT, 'packages', 'coopanion-edge', 'node_modules', 'electron', 'dist', 'electron.exe'),
        path.join(REPO_ROOT, 'node_modules', '.bin', 'electron.cmd'),
      ]
    : process.platform === 'darwin'
      ? [
          path.join(REPO_ROOT, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron'),
          path.join(REPO_ROOT, 'node_modules', '.bin', 'electron'),
        ]
      : [
          path.join(REPO_ROOT, 'node_modules', 'electron', 'dist', 'electron'),
          path.join(REPO_ROOT, 'node_modules', '.bin', 'electron'),
        ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error(`未找到 Electron 可执行文件，已检查: ${candidates.join(', ')}`);
}

const args = process.argv.slice(2);
if (args.includes('--list')) {
  for (const s of SUITES) {
    console.log(`${s.id.padEnd(25)} [${s.kind}]  ${s.name}`);
  }
  process.exit(0);
}

const asJson = args.includes('--json');
const uiMode = args.includes('--ui');
const outArg = args.find((a) => a.startsWith('--out='));
const androidArg = args.find((a) => a.startsWith('--android='));
const hubArg = args.find((a) => a.startsWith('--hub='));
const peerArg = args.find((a) => a.startsWith('--peer='));

if (androidArg || hubArg) {
  const report = await runJointTestSuite({
    targetUrl: androidArg ? androidArg.slice('--android='.length).trim() : '',
    hubUrl: hubArg ? hubArg.slice('--hub='.length).trim() : '',
    peerDeviceId: peerArg ? peerArg.slice('--peer='.length).trim() : '',
  });
  const serialized = JSON.stringify(report, null, 2);
  if (outArg) {
    const outPath = path.resolve(outArg.slice('--out='.length));
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, serialized, 'utf8');
  }
  if (asJson) {
    process.stdout.write(serialized + '\n');
  } else {
    console.log(`\nFX Lab PC ↔ 安卓真机联调报告 (${(report.totalDurationMs / 1000).toFixed(1)}s, mode=${report.mode}, target=${report.target})`);
    if (Array.isArray(report.pings)) {
      for (const p of report.pings) {
        const desc = p.ok
          ? `ONLINE (${p.rttMs}ms · ${p.model || p.deviceId} · SDK ${p.androidSdk ?? '?'} · probe=${p.probePluginLoaded ? 'ON' : 'OFF'})`
          : `UNREACHABLE (${p.error})`;
        console.log(`设备 Ping [${p.targetUrl}]: ${desc}`);
      }
    } else if (report.ping) {
      const p = report.ping;
      console.log(`设备 Ping: ${p.ok ? `ONLINE (${p.rttMs}ms · ${p.model || p.deviceId} · SDK ${p.androidSdk ?? '?'} · probe=${p.probePluginLoaded ? 'ON' : 'OFF'})` : `UNREACHABLE (${p.error})`}`);
    }
    console.log(`汇总: PASS ${report.summary.pass} | WARN ${report.summary.warn} | FAIL ${report.summary.fail}\n`);
    for (const c of report.cases) {
      const fps = typeof c.avgFps === 'number' ? `${c.avgFps}fps` : '--';
      const ov = typeof c.overlayReadyMs === 'number' ? `overlay=${c.overlayReadyMs}ms` : '';
      const ttff = typeof c.ttffMs === 'number' ? `ttff=${c.ttffMs}ms` : '';
      const frames = typeof c.extra?.frames === 'number' ? ` f=${c.extra.frames}` : '';
      const jank = typeof c.jank33 === 'number' && c.jank33 > 0 ? ` jank=${c.jank33}` : '';
      const rend = c.extra?.renderer ? ` [${c.extra.renderer}]` : '';
      const via = c.transport && c.transport !== 'direct' ? ` via=${c.transport}` : '';
      const notes = [...(c.warnings || []), ...(c.error ? [c.error] : [])].join('; ');
      const noteStr = notes ? `  -> ${notes}` : '';
      console.log(`  ${c.status.padEnd(4)}  ${c.name.padEnd(44)}  rtt=${c.roundTripMs}ms  ${fps.padEnd(8)} ${ov.padEnd(13)} ${ttff}${frames}${jank}${rend}${via}${noteStr}`);
    }
  }
  process.exit(report.summary.fail > 0 ? 1 : 0);
}
const electronBin = resolveElectronBin();
const runnerPath = path.join(__dirname, 'electron-runner.cjs');

if (uiMode) {
  const res = spawnSync(electronBin, [runnerPath, '--ui'], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
  });
  process.exit(res.status ?? 0);
}

const tmpOut = outArg
  ? path.resolve(outArg.slice('--out='.length))
  : path.join(os.tmpdir(), `fxlab-report-${Date.now()}-${process.pid}.json`);

const ciMode = args.includes('--ci');
const electronPreArgs = ciMode && process.platform === 'linux' ? ['--no-sandbox'] : [];
const runnerArgs = [
  ...electronPreArgs,
  runnerPath,
  ...args.filter((a) => !a.startsWith('--out=') && a !== '--json'),
  `--out=${tmpOut}`,
];

const res = spawnSync(electronBin, runnerArgs, {
  cwd: REPO_ROOT,
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
});

if (!fs.existsSync(tmpOut)) {
  console.error('[fx-lab] 未生成测试报告文件。');
  if (res.stderr) console.error(res.stderr);
  process.exit(res.status || 2);
}

const raw = fs.readFileSync(tmpOut, 'utf8');
if (!outArg) {
  try { fs.unlinkSync(tmpOut); } catch {}
}

if (asJson) {
  process.stdout.write(raw + '\n');
  process.exit(res.status ?? 0);
}

const report = JSON.parse(raw);
console.log(`\nFX Lab 实机自动化测试报告 (${(report.totalDurationMs / 1000).toFixed(1)}s)`);
console.log(`GPU: ${report.gpuInfo?.glRenderer || 'unknown'} | Viewport: ${(report.gpuInfo?.viewport || []).join('x')} @ DPR ${report.gpuInfo?.dpr}`);
console.log(`汇总: PASS ${report.summary.pass} | WARN ${report.summary.warn} | FAIL ${report.summary.fail} (总计 ${report.summary.total} 用例, 已注册转场 ${report.manifestCount} 个)\n`);

for (const s of report.suites) {
  console.log(`[${s.id}] ${s.name} (${(s.durationMs / 1000).toFixed(1)}s)`);
  for (const c of s.cases) {
    const tag = c.status === 'PASS' ? 'PASS' : c.status === 'WARN' ? 'WARN' : 'FAIL';
    const fps = typeof c.avgFps === 'number' ? `${c.avgFps}fps` : '--';
    const ttff = typeof c.ttffMs === 'number' ? `ttff=${c.ttffMs}ms` : '';
    const js = typeof c.jsMean === 'number' ? `js=${c.jsMean}ms` : '';
    const jank = typeof c.jank33 === 'number' ? `jank33=${c.jank33}` : '';
    const notes = [...(c.failures || []), ...(c.warnings || [])].join('; ');
    console.log(`  ${tag.padEnd(4)}  ${String(c.name).padEnd(32)}  ${fps.padEnd(9)} ${ttff.padEnd(13)} ${js.padEnd(12)} ${jank}${notes ? '  -> ' + notes : ''}`);
  }
}

process.exit(report.summary.fail > 0 ? 1 : 0);
