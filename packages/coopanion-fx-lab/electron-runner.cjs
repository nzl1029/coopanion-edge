'use strict';

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { app, BrowserWindow } = require('electron');

// 确保 GPU 加速与精确性能计数可用；--ci 模式启用 SwiftShader 软件 WebGL2 以适配无物理 GPU 的 CI Runner
app.commandLine.appendSwitch('enable-precise-memory-info');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
if (process.argv.includes('--ci')) {
  app.commandLine.appendSwitch('enable-unsafe-swiftshader');
  app.commandLine.appendSwitch('use-gl', 'angle');
  app.commandLine.appendSwitch('use-angle', 'swiftshader');
  if (process.platform === 'linux') {
    app.commandLine.appendSwitch('no-sandbox');
    app.commandLine.appendSwitch('disable-dev-shm-usage');
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const out = { suite: 'all', rtt: 40, outPath: '', ui: false, ci: false, full: false };
  for (const a of argv) {
    if (a === '--ui') out.ui = true;
    else if (a === '--ci') out.ci = true;
    else if (a === '--full') out.full = true;
    else if (a.startsWith('--suite=')) out.suite = a.slice('--suite='.length).trim() || 'all';
    else if (a.startsWith('--rtt=')) out.rtt = Math.max(0, Number(a.slice('--rtt='.length)) || 0);
    else if (a.startsWith('--out=')) out.outPath = a.slice('--out='.length).trim();
  }
  return out;
}

function createStageWindow(url, width, height, x, y) {
  const win = new BrowserWindow({
    width,
    height,
    x,
    y,
    show: true,
    opacity: 0.01,
    frame: false,
    focusable: false,
    skipTaskbar: true,
    transparent: false,
    backgroundColor: '#090e1a',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      backgroundThrottling: false,
    },
  });
  win.loadURL(url);
  return win;
}

async function waitForClient(srv, screen, timeoutMs = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (srv.hasClient(screen)) return true;
    await sleep(60);
  }
  return false;
}

app.whenReady().then(async () => {
  const opts = parseArgs(process.argv.slice(2));
  const { createFxLabServer } = await import(pathToFileURL(path.join(__dirname, 'server.mjs')).href);
  const { SUITES, ASSERT_THRESHOLDS, evaluateCase } = await import(pathToFileURL(path.join(__dirname, 'scenarios.mjs')).href);

  const srv = createFxLabServer();
  const port = await srv.listen(0);
  const baseUrl = `http://127.0.0.1:${port}`;

  if (opts.ui) {
    const uiWin = new BrowserWindow({
      width: 1440,
      height: 920,
      title: 'FX Lab · 特效全场景测试面板',
      backgroundColor: '#0b1020',
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        backgroundThrottling: false,
      },
    });
    uiWin.loadURL(`${baseUrl}/panel.html`);
    app.on('window-all-closed', async () => {
      await srv.close();
      app.quit();
    });
    return;
  }

  const CI_SMOKE_SUITE = {
    id: 'ci-smoke',
    name: 'CI 极速烟雾回归（WebGL2 转场抓帧 + Canvas2D 常驻清理）',
    kind: 'single',
  };
  const useCiSmoke = opts.ci && !opts.full && opts.suite === 'all';
  const requestedIds = opts.suite === 'all'
    ? SUITES.map((s) => s.id)
    : opts.suite.split(',').map((s) => s.trim()).filter(Boolean);
  const selectedSuites = useCiSmoke
    ? [CI_SMOKE_SUITE]
    : SUITES.filter((s) => requestedIds.includes(s.id));
  const evalCase = (result, evalOpts = {}) => evaluateCase(result, { ciMode: opts.ci, ...evalOpts });
  const needDual = selectedSuites.some((s) => s.kind === 'dual');

  const tSuiteStart = Date.now();
  const winA = createStageWindow(`${baseUrl}/stage.html?screen=A&hud=1`, 1280, 720, 20, 20);
  const winB = needDual ? createStageWindow(`${baseUrl}/stage.html?screen=B&hud=1`, 412, 860, 1320, 20) : null;

  const evalOn = (win, code) => win.webContents.executeJavaScript(code, true);
  let seq = 0;

  async function runTransitionCase(win, screen, label, payload, evalOpts = {}) {
    const id = `fxlab-${++seq}`;
    const timeoutMs = Math.max(4000, (Number(payload.durationMs) || 900) + 3200);
    await evalOn(win, 'window.__fxLabProbe.start()');
    const ackP = srv.waitAck(id, timeoutMs);
    srv.pushEvent(screen, {
      id,
      action: 'teleport-in',
      scene: 'teleport',
      alreadyPrepared: true,
      x: 0.5,
      y: 0.74,
      ...payload,
    });
    const ack = await ackP;
    await sleep(evalOpts.settleMs ?? 100);
    const metrics = await evalOn(win, 'window.__fxLabProbe.stop()');
    const result = {
      name: label,
      screen,
      effectRequested: payload.effectId || 'auto',
      ackTimeout: Boolean(ack && ack.timeout),
      ackEffect: (ack && ack.effectId) || null,
      ackDurationMs: (ack && ack.durationMs) || 0,
      ...metrics,
    };
    const verdict = evalCase(result, { expectVisibleAfter: true, ...evalOpts });
    let snapshotPath = null;
    if (verdict.status === 'FAIL') {
      try {
        const snapDir = path.join(__dirname, 'snapshots');
        fs.mkdirSync(snapDir, { recursive: true });
        const img = await win.webContents.capturePage();
        const safeName = label.replace(/[^a-zA-Z0-9_-]/g, '_');
        snapshotPath = path.join(snapDir, `fail_${safeName}_${Date.now()}.png`);
        fs.writeFileSync(snapshotPath, img.toPNG());
      } catch { /* ignore */ }
    }
    return { ...result, ...verdict, ...(snapshotPath ? { snapshotPath } : {}) };
  }

  try {
    await waitForClient(srv, 'A', 8000);
    if (winB) await waitForClient(srv, 'B', 8000);
    // 等待 V2 空闲着色器预热完成（CI 烟雾模式缩短等待）
    await sleep(useCiSmoke ? 600 : 1800);

    const gpuInfo = await evalOn(winA, 'window.__fxLabCtrl.getGpuInfo()');
    const manifest = await evalOn(winA, 'window.__fxLabCtrl.getManifest()');
    const suiteReports = [];

    for (const suite of selectedSuites) {
      const cases = [];
      const st0 = Date.now();

      if (suite.id === 'ci-smoke') {
        // 1) 短时间 WebGL2 转场：同时校验页面注入、/figure-frame 原画抓帧、WebGL2 上下文与着色器编译、真实出帧与结束回调
        const preferred = Array.isArray(manifest) && manifest.some((m) => m.id === 'stardust_stream')
          ? 'stardust_stream'
          : (Array.isArray(manifest) && manifest[0]?.id) || 'stardust_stream';
        const glOk = Boolean(gpuInfo && gpuInfo.webgl2 !== false && gpuInfo.glRenderer);
        cases.push(await runTransitionCase(winA, 'A', `ci-webgl2:${preferred}`, {
          action: 'teleport-in',
          effectId: preferred,
          durationMs: 480,
        }, {
          expectedEffect: preferred,
          minFrames: 5,
          customChecks: [
            { ok: glOk, message: `WebGL2 上下文不可用 (${gpuInfo?.glRenderer || 'none'})` },
            { ok: Array.isArray(manifest) && manifest.length > 0, message: '特效 Manifest 为空，可能未正确注入' },
          ],
        }));

        // 2) 短时间 Canvas2D 常驻粒子挂载与清理：校验 pet-effects.js 调度与清场无 rAF 泄漏
        await evalOn(winA, 'window.__fxLabProbe.start()');
        await evalOn(winA, `(() => {
          window.__fxLabCtrl.dispatchFx({ op: 'particles', id: 'fxlab_ci_amb', count: 10, durationMs: 3000, anchor: 'around' });
        })()`);
        await sleep(340);
        await evalOn(winA, `(() => {
          window.__fxLabCtrl.dispatchFx({ op: 'stop', id: 'fxlab_ci_amb' });
          window.__fxLabCtrl.dispatchFx({ op: 'clear' });
        })()`);
        await sleep(120);
        const ambMetrics = await evalOn(winA, 'window.__fxLabProbe.stop()');
        const ambResult = {
          name: 'ci-canvas2d:ambient-cleanup',
          screen: 'A',
          ackTimeout: false,
          ...ambMetrics,
        };
        cases.push({
          ...ambResult,
          ...evalCase(ambResult, {
            expectAck: false,
            expectVisibleAfter: true,
            minFrames: 5,
            customChecks: [
              { ok: (ambMetrics.activeRafsAfter || 0) <= 1, message: `清场后残留未取消 rAF (${ambMetrics.activeRafsAfter})` },
            ],
          }),
        });
      } else if (suite.id === 'transitions') {
        const items = Array.isArray(manifest) && manifest.length
          ? manifest
          : [{ id: 'stardust_stream' }, { id: 'phantom_dash' }, { id: 'cyber_glitch' }, { id: 'real_dust_warp' }, { id: 'gravity_singularity' }];
        for (const item of items) {
          const eid = item.id;
          const isTransfer = Array.isArray(item.scenes) && item.scenes.includes('transfer') && !item.scenes.includes('teleport');
          const dur = isTransfer ? 1100 : 720;
          const maxTtff = eid === 'gravity_singularity' ? ASSERT_THRESHOLDS.maxTtffSettleMs : ASSERT_THRESHOLDS.maxTtffMs;
          cases.push(await runTransitionCase(winA, 'A', `transition:${eid}`, {
            action: 'teleport-in',
            effectId: eid,
            scene: isTransfer ? 'transfer' : 'teleport',
            durationMs: dur,
          }, { expectedEffect: eid, maxTtffMs: maxTtff }));
        }
      } else if (suite.id === 'capture-turn') {
        await evalOn(winA, 'window.__fxLabCtrl.triggerTurn(220)');
        cases.push(await runTransitionCase(winA, 'A', 'turn-0ms+stardust_stream', {
          action: 'teleport-in',
          effectId: 'stardust_stream',
          durationMs: 650,
        }, { expectedEffect: 'stardust_stream', maxTtffMs: 900 }));

        await evalOn(winA, 'window.__fxLabCtrl.triggerTurn(220)');
        await sleep(50);
        cases.push(await runTransitionCase(winA, 'A', 'turn-50ms+real_dust_warp', {
          action: 'teleport-in',
          effectId: 'real_dust_warp',
          durationMs: 750,
        }, { expectedEffect: 'real_dust_warp', maxTtffMs: 900 }));
      } else if (suite.id === 'four-slot') {
        await evalOn(winA, 'window.__fxLabProbe.start()');
        const id = `fxlab-${++seq}`;
        const ackP = srv.waitAck(id, 5000);
        srv.pushEvent('A', { id, action: 'teleport-in', scene: 'teleport', alreadyPrepared: true, x: 0.5, y: 0.74, effectId: 'real_dust_warp', durationMs: 800 });
        await evalOn(winA, `(() => {
          window.__fxLabCtrl.dispatchFx({ op: 'particles', id: 'fxlab_four_p', count: 28, durationMs: 750, anchor: 'center' });
          window.__fxLabCtrl.say('四槽位并发压测中', 850);
        })()`);
        const ack = await ackP;
        await sleep(120);
        const metrics = await evalOn(winA, 'window.__fxLabProbe.stop()');
        const result = {
          name: 'four-slot-concurrent',
          screen: 'A',
          ackTimeout: Boolean(ack && ack.timeout),
          ackEffect: (ack && ack.effectId) || null,
          ...metrics,
        };
        cases.push({
          ...result,
          ...evaluateCase(result, {
            expectedEffect: 'real_dust_warp',
            expectVisibleAfter: true,
            customChecks: [
              { ok: (metrics.clearGuardWarnings || 0) === 0, warnOnly: true, message: `清屏守卫警告 ${metrics.clearGuardWarnings} 次` },
            ],
          }),
        });
      } else if (suite.id === 'ambient') {
        await evalOn(winA, 'window.__fxLabProbe.start()');
        await evalOn(winA, `(() => {
          window.__fxLabCtrl.dispatchFx({ op: 'particles', id: 'fxlab_amb', count: 16, durationMs: 6000, anchor: 'around' });
          window.__fxLabCtrl.movePet(0.38, 0.74);
        })()`);
        await sleep(220);
        await evalOn(winA, 'window.__fxLabCtrl.triggerTurn(200); window.__fxLabCtrl.movePet(0.58, 0.74);');
        const id = `fxlab-${++seq}`;
        const ackP = srv.waitAck(id, 5000);
        srv.pushEvent('A', { id, action: 'teleport-in', scene: 'teleport', alreadyPrepared: true, x: 0.58, y: 0.74, effectId: 'phantom_dash', durationMs: 680 });
        const ack = await ackP;
        await evalOn(winA, `(() => {
          window.__fxLabCtrl.dispatchFx({ op: 'stop', id: 'fxlab_amb' });
          window.__fxLabCtrl.dispatchFx({ op: 'clear' });
          window.__fxLabCtrl.movePet(0.5, 0.74);
        })()`);
        await sleep(140);
        const metrics = await evalOn(winA, 'window.__fxLabProbe.stop()');
        const result = {
          name: 'ambient-coexist-and-cleanup',
          screen: 'A',
          ackTimeout: Boolean(ack && ack.timeout),
          ackEffect: (ack && ack.effectId) || null,
          ...metrics,
        };
        cases.push({
          ...result,
          ...evaluateCase(result, {
            expectedEffect: 'phantom_dash',
            expectVisibleAfter: true,
            customChecks: [
              { ok: (metrics.activeRafsAfter || 0) <= 1, message: `清场后残留未取消 rAF (${metrics.activeRafsAfter})` },
            ],
          }),
        });
      } else if (suite.id === 'cross-screen-projectile' && winB) {
        // Case 1: 水平直穿 A -> B
        await Promise.all([evalOn(winA, 'window.__fxLabProbe.start()'), evalOn(winB, 'window.__fxLabProbe.start()')]);
        const pA = await evalOn(winA, 'window.__fxLabRunProjectile({ fromX: 0.5, fromY: 0.6, toX: 1.03, toY: 0.6, arcPx: 0, color: "#38bdf8", durationMs: 360, edgeRipple: "right" })');
        if (opts.rtt > 0) await sleep(opts.rtt);
        const pB = await evalOn(winB, 'window.__fxLabRunProjectile({ fromX: -0.03, fromY: 0.6, toX: 0.52, toY: 0.6, arcPx: 0, color: "#38bdf8", durationMs: 360, edgeRipple: "left" })');
        const [mA, mB] = await Promise.all([evalOn(winA, 'window.__fxLabProbe.stop()'), evalOn(winB, 'window.__fxLabProbe.stop()')]);
        const res1 = {
          name: 'projectile-linear-A-to-B',
          screen: 'A->B',
          rttMs: opts.rtt,
          ...mA,
          bAvgFps: mB.avgFps,
          bJank33: mB.jank33,
          glContextLost: (mA.glContextLost || 0) + (mB.glContextLost || 0),
        };
        cases.push({
          ...res1,
          ...evaluateCase(res1, {
            expectAck: false,
            customChecks: [
              { ok: Boolean(pA && pA.ok && pB && pB.ok), message: '跨屏弹道 A/B 端未完整收尾' },
            ],
          }),
        });

        // Case 2: 弧线往返接力 A -> B -> A
        await Promise.all([evalOn(winA, 'window.__fxLabProbe.start()'), evalOn(winB, 'window.__fxLabProbe.start()')]);
        const r1 = await evalOn(winA, 'window.__fxLabRunProjectile({ fromX: 0.45, fromY: 0.7, toX: 1.03, toY: 0.35, arcPx: 120, color: "#f472b6", durationMs: 320, edgeRipple: "right" })');
        if (opts.rtt > 0) await sleep(opts.rtt);
        const r2 = await evalOn(winB, 'window.__fxLabRunProjectile({ fromX: -0.03, fromY: 0.35, toX: 0.55, toY: 0.72, arcPx: 90, color: "#f472b6", durationMs: 320, edgeRipple: "left" })');
        const r3 = await evalOn(winB, 'window.__fxLabRunProjectile({ fromX: 0.55, fromY: 0.72, toX: -0.03, toY: 0.42, arcPx: 80, color: "#a78bfa", durationMs: 300, edgeRipple: "left" })');
        if (opts.rtt > 0) await sleep(opts.rtt);
        const r4 = await evalOn(winA, 'window.__fxLabRunProjectile({ fromX: 1.03, fromY: 0.42, toX: 0.5, toY: 0.72, arcPx: 110, color: "#a78bfa", durationMs: 300, edgeRipple: "right" })');
        const [mA2, mB2] = await Promise.all([evalOn(winA, 'window.__fxLabProbe.stop()'), evalOn(winB, 'window.__fxLabProbe.stop()')]);
        const res2 = {
          name: 'projectile-arc-relay-A-B-A',
          screen: 'A<->B',
          rttMs: opts.rtt,
          ...mA2,
          bAvgFps: mB2.avgFps,
          glContextLost: (mA2.glContextLost || 0) + (mB2.glContextLost || 0),
        };
        cases.push({
          ...res2,
          ...evaluateCase(res2, {
            expectAck: false,
            customChecks: [
              { ok: Boolean(r1?.ok && r2?.ok && r3?.ok && r4?.ok), message: '往返弹道接力存在阶段失败' },
            ],
          }),
        });
      } else if (suite.id === 'cross-screen-action' && winB) {
        // Case 1: 串行动作接力 A 离场 -> RTT -> B 入场
        await evalOn(winA, 'window.__fxLabProbe.start()');
        await evalOn(winA, 'window.__fxLabCtrl.say("接住！", 600); window.__fxLabCtrl.triggerTurn(180);');
        const idOut = `fxlab-${++seq}`;
        const ackOutP = srv.waitAck(idOut, 5000);
        srv.pushEvent('A', { id: idOut, action: 'teleport-out', scene: 'teleport', alreadyPrepared: true, x: 0.5, y: 0.74, effectId: 'stardust_stream', durationMs: 560 });
        const ackOut = await ackOutP;
        const mA = await evalOn(winA, 'window.__fxLabProbe.stop()');
        if (opts.rtt > 0) await sleep(opts.rtt);
        await evalOn(winB, 'window.__fxLabProbe.start()');
        await evalOn(winB, 'window.__fxLabCtrl.say("接到啦！", 700);');
        const idIn = `fxlab-${++seq}`;
        const ackInP = srv.waitAck(idIn, 5000);
        srv.pushEvent('B', { id: idIn, action: 'teleport-in', scene: 'teleport', alreadyPrepared: true, x: 0.5, y: 0.74, effectId: 'stardust_stream', durationMs: 560 });
        const ackIn = await ackInP;
        await sleep(100);
        const mB = await evalOn(winB, 'window.__fxLabProbe.stop()');
        await evalOn(winA, 'window.__fxLabCtrl.setPetVisible(true)');
        const res1 = {
          name: 'cross-action-serial-relay',
          screen: 'A->B',
          ackTimeout: Boolean(ackOut?.timeout || ackIn?.timeout),
          ackEffect: ackIn?.effectId || ackOut?.effectId || null,
          ...mB,
          aAvgFps: mA.avgFps,
          glContextLost: (mA.glContextLost || 0) + (mB.glContextLost || 0),
        };
        cases.push({ ...res1, ...evaluateCase(res1, { expectVisibleAfter: true }) });

        // Case 2: 双端同拍并行齐演
        await Promise.all([evalOn(winA, 'window.__fxLabProbe.start()'), evalOn(winB, 'window.__fxLabProbe.start()')]);
        const idA = `fxlab-${++seq}`;
        const idB = `fxlab-${++seq}`;
        const [aA, aB] = await Promise.all([
          (async () => { const p = srv.waitAck(idA, 5000); srv.pushEvent('A', { id: idA, action: 'teleport-in', scene: 'teleport', alreadyPrepared: true, x: 0.5, y: 0.74, effectId: 'cyber_glitch', durationMs: 600 }); return p; })(),
          (async () => { const p = srv.waitAck(idB, 5000); srv.pushEvent('B', { id: idB, action: 'teleport-in', scene: 'teleport', alreadyPrepared: true, x: 0.5, y: 0.74, effectId: 'cyber_glitch', durationMs: 600 }); return p; })(),
        ]);
        await sleep(100);
        const [mA2, mB2] = await Promise.all([evalOn(winA, 'window.__fxLabProbe.stop()'), evalOn(winB, 'window.__fxLabProbe.stop()')]);
        const res2 = {
          name: 'cross-action-parallel-sync',
          screen: 'A+B',
          ackTimeout: Boolean(aA?.timeout || aB?.timeout),
          ackEffect: aA?.effectId || null,
          ...mA2,
          bAvgFps: mB2.avgFps,
          glContextLost: (mA2.glContextLost || 0) + (mB2.glContextLost || 0),
        };
        cases.push({ ...res2, ...evaluateCase(res2, { expectVisibleAfter: true }) });
      } else if (suite.id === 'figures-scale') {
        const combos = [
          { fig: 'whale', scale: 1.0, fx: 'stardust_stream' },
          { fig: 'kitten', scale: 0.85, fx: 'cyber_glitch' },
          { fig: 'wardrobe-whale', scale: 1.25, fx: 'phantom_dash' },
        ];
        for (const c of combos) {
          await evalOn(winA, `window.__fxLabCtrl.setFigure(${JSON.stringify(c.fig)}); window.__fxLabCtrl.setPetScale(${c.scale});`);
          await sleep(60);
          cases.push(await runTransitionCase(winA, 'A', `figure:${c.fig}@${c.scale}x`, {
            action: 'teleport-in',
            effectId: c.fx,
            durationMs: 600,
          }, { expectedEffect: c.fx }));
        }
        await evalOn(winA, 'window.__fxLabCtrl.setFigure("whale"); window.__fxLabCtrl.setPetScale(1);');
      } else if (suite.id === 'physics-interrupt') {
        // Case 1: 30% 进度强行打断
        await evalOn(winA, 'window.__fxLabProbe.start()');
        const id1 = `fxlab-${++seq}`;
        const id2 = `fxlab-${++seq}`;
        srv.pushEvent('A', { id: id1, action: 'teleport-in', scene: 'teleport', alreadyPrepared: true, x: 0.5, y: 0.74, effectId: 'real_dust_warp', durationMs: 950 });
        await sleep(280);
        const ack2P = srv.waitAck(id2, 5000);
        srv.pushEvent('A', { id: id2, action: 'teleport-in', scene: 'teleport', alreadyPrepared: true, x: 0.5, y: 0.74, effectId: 'cyber_glitch', durationMs: 560 });
        const ack2 = await ack2P;
        await sleep(120);
        const m1 = await evalOn(winA, 'window.__fxLabProbe.stop()');
        const res1 = {
          name: 'interrupt-at-30pct',
          screen: 'A',
          ackTimeout: Boolean(ack2 && ack2.timeout),
          ackEffect: (ack2 && ack2.effectId) || null,
          ...m1,
        };
        cases.push({ ...res1, ...evaluateCase(res1, { expectedEffect: 'cyber_glitch', expectVisibleAfter: true }) });

        // Case 2: 90ms 高频三连发
        await evalOn(winA, 'window.__fxLabProbe.start()');
        let lastId = '';
        let lastAckP = null;
        for (const fx of ['stardust_stream', 'phantom_dash', 'stardust_stream']) {
          lastId = `fxlab-${++seq}`;
          lastAckP = srv.waitAck(lastId, 5000);
          srv.pushEvent('A', { id: lastId, action: 'teleport-in', scene: 'teleport', alreadyPrepared: true, x: 0.5, y: 0.74, effectId: fx, durationMs: 540 });
          await sleep(90);
        }
        const ackLast = await lastAckP;
        await sleep(140);
        const m2 = await evalOn(winA, 'window.__fxLabProbe.stop()');
        const res2 = {
          name: 'rapid-fire-90ms-x3',
          screen: 'A',
          ackTimeout: Boolean(ackLast && ackLast.timeout),
          ackEffect: (ackLast && ackLast.effectId) || null,
          ...m2,
        };
        cases.push({
          ...res2,
          ...evaluateCase(res2, {
            expectVisibleAfter: true,
            customChecks: [
              { ok: (m2.domCanvasesNow || 0) <= 8, message: `疑似孤儿画布泄漏 (domCanvasesNow=${m2.domCanvasesNow})` },
            ],
          }),
        });
      } else if (suite.id === 'resilience') {
        // Case 1: WEBGL_lose_context 模拟恢复
        await evalOn(winA, 'window.__fxLabProbe.start()');
        const sim = await evalOn(winA, 'window.__fxLabCtrl.simulateContextLoss("front")');
        await sleep(240);
        const idRec = `fxlab-${++seq}`;
        const ackRecP = srv.waitAck(idRec, 5000);
        srv.pushEvent('A', { id: idRec, action: 'teleport-in', scene: 'teleport', alreadyPrepared: true, x: 0.5, y: 0.74, effectId: 'phantom_dash', durationMs: 600 });
        const ackRec = await ackRecP;
        await sleep(120);
        const mRec = await evalOn(winA, 'window.__fxLabProbe.stop()');
        const resRec = {
          name: 'webgl-context-loss-recovery',
          screen: 'A',
          contextLossSimulated: Boolean(sim && sim.supported),
          ackTimeout: Boolean(ackRec && ackRec.timeout),
          ackEffect: (ackRec && ackRec.effectId) || null,
          ...mRec,
        };
        cases.push({ ...resRec, ...evaluateCase(resRec, { allowContextLost: true, expectVisibleAfter: true }) });

        // Case 2: 未知特效名优雅降级
        cases.push(await runTransitionCase(winA, 'A', 'fuzz-unknown-effect', {
          action: 'teleport-in',
          effectId: 'nonexistent_fx_999',
          durationMs: 560,
        }, { expectVisibleAfter: true }));

        // Case 3: 越界坐标 + 超大 params (>18KB) 防护
        cases.push(await runTransitionCase(winA, 'A', 'fuzz-oob-and-oversized-params', {
          action: 'teleport-in',
          effectId: 'stardust_stream',
          durationMs: 560,
          x: -9999,
          y: 99999,
          params: { junk: 'X'.repeat(18500) },
        }, { expectVisibleAfter: true }));
      }

      suiteReports.push({
        id: suite.id,
        name: suite.name,
        durationMs: Date.now() - st0,
        cases,
      });
    }

    const allCases = suiteReports.flatMap((s) => s.cases);
    const summary = {
      total: allCases.length,
      pass: allCases.filter((c) => c.status === 'PASS').length,
      warn: allCases.filter((c) => c.status === 'WARN').length,
      fail: allCases.filter((c) => c.status === 'FAIL').length,
    };

    const report = {
      timestamp: new Date().toISOString(),
      totalDurationMs: Date.now() - tSuiteStart,
      rttMs: opts.rtt,
      gpuInfo,
      manifestCount: Array.isArray(manifest) ? manifest.length : 0,
      summary,
      suites: suiteReports,
    };

    const serialized = JSON.stringify(report, null, 2);
    if (opts.outPath) {
      fs.mkdirSync(path.dirname(path.resolve(opts.outPath)), { recursive: true });
      fs.writeFileSync(opts.outPath, serialized, 'utf8');
    } else {
      process.stdout.write(`__FXLAB_REPORT_BEGIN__\n${serialized}\n__FXLAB_REPORT_END__\n`);
    }

    try { winA.destroy(); } catch {}
    try { if (winB) winB.destroy(); } catch {}
    await srv.close();
    app.exit(summary.fail > 0 ? 1 : 0);
  } catch (err) {
    process.stderr.write(`[fx-lab] runner fatal error: ${err && err.stack ? err.stack : String(err)}\n`);
    try { winA.destroy(); } catch {}
    try { if (winB) winB.destroy(); } catch {}
    await srv.close();
    app.exit(2);
  }
});
