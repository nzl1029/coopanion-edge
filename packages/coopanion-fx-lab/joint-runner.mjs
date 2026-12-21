/* PC ↔ 安卓真机联调驱动器：支持直连安卓 Debug 端点与经 Remote Hub 编排，并聚合双端遥测报告 */

function normalizeBaseUrl(raw) {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  return /^https?:\/\//i.test(s) ? s : `http://${s}`;
}

export function parseTargetUrls(raw) {
  const parts = Array.isArray(raw)
    ? raw
    : String(raw || '').split(/[,;\s]+/);
  const seen = new Set();
  const out = [];
  for (const p of parts) {
    const u = normalizeBaseUrl(p);
    if (u && !seen.has(u)) {
      seen.add(u);
      out.push(u);
    }
  }
  return out;
}

function shortHostLabel(url) {
  try {
    const host = new URL(url).hostname;
    const parts = host.split('.');
    return parts.length === 4 ? `.${parts[2]}.${parts[3]}` : host;
  } catch {
    return url;
  }
}

export async function pingAndroidTargets(rawTargets, timeoutMs = 3500) {
  const urls = parseTargetUrls(rawTargets);
  const results = await Promise.all(urls.map((u) => pingAndroidTarget(u, timeoutMs)));
  const onlineCount = results.filter((r) => r.ok).length;
  return {
    ok: results.length > 0 && onlineCount === results.length,
    onlineCount,
    totalCount: results.length,
    results,
  };
}

export async function pingAndroidTarget(targetUrl, timeoutMs = 3500) {
  const base = normalizeBaseUrl(targetUrl);
  if (!base) return { ok: false, error: 'targetUrl required' };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const t0 = Date.now();
  try {
    const resp = await fetch(`${base}/fx-lab/ping`, { signal: ctrl.signal });
    const text = await resp.text();
    let data = {};
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return {
      ok: resp.ok,
      status: resp.status,
      rttMs: Date.now() - t0,
      targetUrl: base,
      ...data,
    };
  } catch (err) {
    return { ok: false, targetUrl: base, rttMs: Date.now() - t0, error: String(err?.message || err) };
  } finally {
    clearTimeout(timer);
  }
}

export async function sendAndroidJointCommand(targetUrl, cmd, timeoutMs = 12000) {
  const base = normalizeBaseUrl(targetUrl);
  if (!base) return { ok: false, error: 'targetUrl required' };
  const runId = cmd.runId || `joint_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const payload = {
    runId,
    kind: cmd.kind || 'transition',
    effectId: cmd.effectId || 'stardust_stream',
    durationMs: Number(cmd.durationMs) || 900,
    params: cmd.params || {},
    collectTelemetry: cmd.collectTelemetry !== false,
  };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const t0 = Date.now();
  try {
    const resp = await fetch(`${base}/fx-lab/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    const text = await resp.text();
    let data = {};
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return {
      ok: resp.ok && data.ok !== false,
      runId,
      roundTripMs: Date.now() - t0,
      transport: data.transport || 'direct',
      targetUrl: base,
      deviceId: data.deviceId || base,
      overlayReadyMs: data.overlayReadyMs ?? null,
      ttffMs: data.ttffMs ?? null,
      avgFps: data.avgFps ?? null,
      jank33: data.jank33 ?? null,
      glContextLost: data.glContextLost ?? 0,
      extra: data.extra ?? null,
      error: data.error || (!resp.ok ? `HTTP ${resp.status}` : undefined),
    };
  } catch (err) {
    return {
      ok: false,
      runId,
      roundTripMs: Date.now() - t0,
      transport: 'direct',
      targetUrl: base,
      error: String(err?.message || err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function sendHubJointCommand(hubUrl, peerDeviceId, cmd, timeoutMs = 12000) {
  const base = normalizeBaseUrl(hubUrl);
  if (!base) return { ok: false, error: 'hubUrl required' };
  const runId = cmd.runId || `hubjoint_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const t0 = Date.now();
  try {
    const resp = await fetch(`${base}${cmd.path || '/api/pet/transition'}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(cmd.headers || {}) },
      body: JSON.stringify({
        runId,
        device: peerDeviceId || undefined,
        effectId: cmd.effectId || 'stardust_stream',
        durationMs: Number(cmd.durationMs) || 900,
        kind: cmd.kind || 'transition',
        params: cmd.params || {},
        collectTelemetry: true,
      }),
      signal: ctrl.signal,
    });
    const text = await resp.text();
    let data = {};
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return {
      ok: resp.ok && data.ok !== false,
      runId,
      roundTripMs: Date.now() - t0,
      transport: data.transport || 'hub',
      deviceId: peerDeviceId || data.deviceId || base,
      overlayReadyMs: data.overlayReadyMs ?? null,
      ttffMs: data.ttffMs ?? null,
      avgFps: data.avgFps ?? null,
      jank33: data.jank33 ?? null,
      glContextLost: data.glContextLost ?? 0,
      error: data.error || (!resp.ok ? `HTTP ${resp.status}` : undefined),
    };
  } catch (err) {
    return {
      ok: false,
      runId,
      roundTripMs: Date.now() - t0,
      transport: 'hub',
      error: String(err?.message || err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function runMultiTargetJointCommand(rawTargets, cmd, opts = {}) {
  const urls = parseTargetUrls(rawTargets);
  const choreography = opts.choreography === 'relay' ? 'relay' : 'parallel';
  const relayStepMs = Math.max(0, Number(opts.relayStepMs ?? 220));
  const timeoutMs = Number(opts.timeoutMs ?? 12000);
  const baseRunId = cmd.runId || `multi_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const t0 = Date.now();

  const tasks = urls.map((url, idx) => (async () => {
    const startDelayMs = choreography === 'relay' ? idx * relayStepMs : 0;
    if (startDelayMs > 0) {
      await new Promise((r) => setTimeout(r, startDelayMs));
    }
    const res = await sendAndroidJointCommand(url, {
      ...cmd,
      runId: `${baseRunId}_d${idx}`,
    }, timeoutMs);
    return {
      ...res,
      targetIndex: idx,
      startDelayMs,
    };
  })());

  const results = await Promise.all(tasks);
  const rtts = results.map((r) => r.roundTripMs).filter((n) => typeof n === 'number');
  const spreadMs = rtts.length >= 2 ? Math.max(...rtts) - Math.min(...rtts) : 0;

  return {
    ok: results.length > 0 && results.every((r) => r.ok),
    runId: baseRunId,
    choreography,
    totalDurationMs: Date.now() - t0,
    spreadMs,
    results,
  };
}

export const JOINT_PRESETS = [
  { id: 'joint-transition-gl2', name: 'PC → 安卓 WebGL2 双层转场', kind: 'transition', effectId: 'real_dust_warp', durationMs: 950 },
  { id: 'joint-projectile', name: 'PC → 安卓 跨屏魔法弹道', kind: 'projectile', effectId: 'lab_magic_bolt', durationMs: 620, params: { fromX: -0.03, fromY: 0.55, toX: 0.55, toY: 0.62, arcPx: 50, edgeRipple: 'left', color: '#38bdf8' } },
  { id: 'joint-native-burst', name: '安卓原生 Canvas2D/AGSL 爆发层', kind: 'native-burst', effectId: 'wake_screen_burst', durationMs: 850 },
  { id: 'joint-reverse-to-pc', name: '安卓 → PC 反向跨屏接力', kind: 'reverse-to-pc', effectId: 'lab_magic_bolt', durationMs: 650 },
];

export const MULTI_JOINT_PRESETS = [
  { id: 'multi-sync-gl2', name: '多端齐播 WebGL2 转场', choreography: 'parallel', kind: 'transition', effectId: 'real_dust_warp', durationMs: 950 },
  { id: 'multi-sync-native', name: '多端齐播原生爆发', choreography: 'parallel', kind: 'native-burst', effectId: 'wake_screen_burst', durationMs: 850 },
  { id: 'multi-relay-proj', name: '链式接力弹道 (220ms)', choreography: 'relay', relayStepMs: 220, kind: 'projectile', effectId: 'lab_magic_bolt', durationMs: 620, params: { fromX: -0.03, fromY: 0.55, toX: 0.55, toY: 0.62, arcPx: 50, edgeRipple: 'left', color: '#38bdf8' } },
  { id: 'multi-reverse-pc', name: '双安卓→PC 反向接力', choreography: 'parallel', kind: 'reverse-to-pc', effectId: 'lab_magic_bolt', durationMs: 650 },
];

const ANIMATED_KINDS = new Set(['transition', 'projectile', 'native-burst']);

function evaluateJointCase(res, preset) {
  if (!res.ok) return { status: 'FAIL', warnings: [] };
  if ((res.glContextLost || 0) > 0) return { status: 'FAIL', warnings: [] };
  const warnings = [];
  if ((res.jank33 || 0) > 2) {
    warnings.push(`jank33=${res.jank33}`);
  }
  const kind = preset?.kind || '';
  if (ANIMATED_KINDS.has(kind)) {
    const frames = typeof res.extra?.frames === 'number' ? res.extra.frames : null;
    if (frames !== null && frames < 5) {
      warnings.push(`采样帧数过少(frames=${frames}, 疑似提前ACK)`);
    } else if (typeof res.avgFps === 'number' && res.avgFps <= 0) {
      warnings.push('avgFps=0(疑似未渲染)');
    }
  }
  return { status: warnings.length > 0 ? 'WARN' : 'PASS', warnings };
}

export async function runJointTestSuite(opts = {}) {
  const { targetUrl, hubUrl, peerDeviceId } = opts;
  const targets = parseTargetUrls(targetUrl);
  const cases = [];
  const t0 = Date.now();

  if (targets.length >= 2) {
    const pingAll = await pingAndroidTargets(targets);
    for (const preset of MULTI_JOINT_PRESETS) {
      const batch = await runMultiTargetJointCommand(targets, preset, {
        choreography: preset.choreography,
        relayStepMs: preset.relayStepMs ?? 220,
      });
      for (const r of batch.results) {
        const tag = shortHostLabel(r.targetUrl || '');
        const verdict = evaluateJointCase(r, preset);
        cases.push({
          id: `${preset.id}_${r.targetIndex}`,
          name: `${preset.name} [${tag}]`,
          choreography: preset.choreography,
          spreadMs: batch.spreadMs,
          status: verdict.status,
          warnings: verdict.warnings,
          ...r,
        });
      }
    }
    return {
      timestamp: new Date().toISOString(),
      totalDurationMs: Date.now() - t0,
      mode: 'direct-multi',
      target: targets.join(','),
      targets,
      peerDeviceId: peerDeviceId || null,
      pings: pingAll.results,
      summary: {
        total: cases.length,
        pass: cases.filter((c) => c.status === 'PASS').length,
        warn: cases.filter((c) => c.status === 'WARN').length,
        fail: cases.filter((c) => c.status === 'FAIL').length,
      },
      cases,
    };
  }

  const singleTarget = targets[0] || '';
  const ping = singleTarget ? await pingAndroidTarget(singleTarget) : null;

  for (const preset of JOINT_PRESETS) {
    const res = singleTarget
      ? await sendAndroidJointCommand(singleTarget, preset)
      : await sendHubJointCommand(hubUrl, peerDeviceId, preset);
    const verdict = evaluateJointCase(res, preset);
    cases.push({
      id: preset.id,
      name: preset.name,
      status: verdict.status,
      warnings: verdict.warnings,
      ...res,
    });
  }

  return {
    timestamp: new Date().toISOString(),
    totalDurationMs: Date.now() - t0,
    mode: singleTarget ? 'direct' : 'hub',
    target: singleTarget || hubUrl,
    targets,
    peerDeviceId: peerDeviceId || null,
    ping,
    summary: {
      total: cases.length,
      pass: cases.filter((c) => c.status === 'PASS').length,
      warn: cases.filter((c) => c.status === 'WARN').length,
      fail: cases.filter((c) => c.status === 'FAIL').length,
    },
    cases,
  };
}
