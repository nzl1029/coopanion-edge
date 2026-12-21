/* 宠物动作调度器：独立于视觉特效的语义意图通道、优先级防冲突仲裁与三级兜底（零侵入上游形象） */
(() => {
  if (window.__coopanionPetActions && typeof window.__coopanionPetActions.play === 'function') return;

  const core = window.__coopanionFxCore || null;
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const clamp01 = (v) => clamp(v, 0, 1);

  const intentRegistry = new Map(); // intentName -> { durationMs, priority, fallbackWord, fallbackPose, resolveFallback }
  const poseDrivers = []; // [{ name, priority, getFigureId?, supports?, play, stop?, clear? }]
  const lastIntentAt = new Map(); // intentName -> timestamp ms

  let active = null; // { id, intent, priority, nonInterruptible, tier, timer, cancelJob, driver, cancelDriver }
  let seq = 0;

  const normalizePriority = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };

  const normalizeDurationMs = (v, fallback = 800) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return fallback;
    return Math.round(clamp(n, 80, 30000));
  };

  const registerIntent = (name, def = {}) => {
    if (typeof name !== 'string' || !name.trim()) return false;
    const key = name.trim();
    intentRegistry.set(key, {
      durationMs: normalizeDurationMs(def.durationMs, 800),
      priority: normalizePriority(def.priority),
      fallbackWord: typeof def.fallbackWord === 'string' ? def.fallbackWord.trim() : '',
      fallbackPose: typeof def.fallbackPose === 'string' ? def.fallbackPose.trim() : '',
      resolveFallback: typeof def.resolveFallback === 'function' ? def.resolveFallback : null,
    });
    return true;
  };

  // 内置常用语义意图（可被插件或各端按需覆盖/扩展）
  registerIntent('point', { durationMs: 750, priority: 10, fallbackPose: 'lean' });
  registerIntent('swipe', { durationMs: 850, priority: 10, fallbackPose: 'lean' });
  registerIntent('wave', { durationMs: 1100, priority: 5, fallbackWord: 'wave', fallbackPose: 'bounce' });
  registerIntent('cheer', { durationMs: 1000, priority: 5, fallbackWord: 'happy', fallbackPose: 'bounce' });
  registerIntent('nod', { durationMs: 700, priority: 5, fallbackWord: 'nod', fallbackPose: 'nudge' });
  registerIntent('think', { durationMs: 1200, priority: 3, fallbackWord: 'thinking', fallbackPose: 'nudge' });
  registerIntent('surprise', { durationMs: 800, priority: 6, fallbackWord: 'surprised', fallbackPose: 'bounce' });

  /**
   * 注册可插拔骨骼驱动（Tier 1）。
   * driver: { name, priority?, getFigureId?, supports?(intent, figureId, params), play(ctx), stop?(id), clear?() }
   * play(ctx) 返回 true、取消函数 () => void、或 { handled: true, cancel?: () => void } 即视为已消费。
   */
  const registerPoseDriver = (driver) => {
    if (!driver || typeof driver.play !== 'function') return () => {};
    const entry = {
      name: typeof driver.name === 'string' && driver.name.trim() ? driver.name.trim() : `driver_${poseDrivers.length + 1}`,
      priority: normalizePriority(driver.priority),
      getFigureId: typeof driver.getFigureId === 'function' ? driver.getFigureId : null,
      supports: typeof driver.supports === 'function' ? driver.supports : null,
      play: driver.play,
      stop: typeof driver.stop === 'function' ? driver.stop : null,
      clear: typeof driver.clear === 'function' ? driver.clear : null,
    };
    const existingIdx = poseDrivers.findIndex((d) => d.name === entry.name);
    if (existingIdx >= 0) poseDrivers.splice(existingIdx, 1);
    poseDrivers.push(entry);
    poseDrivers.sort((a, b) => b.priority - a.priority);
    return () => {
      const idx = poseDrivers.indexOf(entry);
      if (idx >= 0) poseDrivers.splice(idx, 1);
    };
  };

  const resolveFigureId = (cmd) => {
    if (cmd && typeof cmd.figureId === 'string' && cmd.figureId.trim()) return cmd.figureId.trim();
    for (const d of poseDrivers) {
      if (d.getFigureId) {
        try {
          const fid = d.getFigureId();
          if (typeof fid === 'string' && fid.trim()) return fid.trim();
        } catch { /* ignore */ }
      }
    }
    return '';
  };

  const finishActive = (reason = 'done') => {
    const cur = active;
    if (!cur) return false;
    active = null;
    if (cur.timer) {
      clearTimeout(cur.timer);
      cur.timer = 0;
    }
    if (typeof cur.cancelJob === 'function') {
      try { cur.cancelJob(); } catch { /* ignore */ }
      cur.cancelJob = null;
    }
    if (cur.tier === 1) {
      if (typeof cur.cancelDriver === 'function') {
        try { cur.cancelDriver(reason); } catch { /* ignore */ }
      } else if (cur.driver && cur.driver.stop) {
        try { cur.driver.stop(cur.id, reason); } catch { /* ignore */ }
      }
    }
    if (cur.tier === 3 && core && typeof core.setPetPose === 'function') {
      try { core.setPetPose(null); } catch { /* ignore */ }
    }
    if (cur.ackId && core && core.bus && typeof core.bus.ack === 'function') {
      try { core.bus.ack(cur.ackId); } catch { /* ignore */ }
    }
    return true;
  };

  const runTier3Pose = (entry, mode, params, durationMs) => {
    if (!core || typeof core.setPetPose !== 'function') return false;
    const dx = Number(params.dx);
    const dy = Number(params.dy);
    const hasDir = Number.isFinite(dx) || Number.isFinite(dy);
    const dirX = Number.isFinite(dx) ? clamp(dx, -1, 1) : 0;
    const dirY = Number.isFinite(dy) ? clamp(dy, -1, 1) : 0;
    const intensity = clamp(Number(params.intensity) || 1, 0.25, 2);

    const applyFrame = (p) => {
      // 平滑包络：前 25% 抬起，中间保持，后 35% 回落归零
      const env = p < 0.25
        ? p / 0.25
        : p > 0.65
          ? Math.max(0, (1 - p) / 0.35)
          : 1;
      const eased = env * env * (3 - 2 * env);
      if (mode === 'lean') {
        const tilt = (hasDir ? (dirX !== 0 ? dirX : (dirY >= 0 ? 0.5 : -0.5)) : 0.6) * 8 * intensity * eased;
        const ox = (hasDir ? dirX : 0) * 6 * intensity * eased;
        const oy = (hasDir ? dirY : -0.3) * 4 * intensity * eased;
        core.setPetPose({ offsetX: ox, offsetY: oy, rotateDeg: tilt });
      } else if (mode === 'bounce') {
        const lift = Math.sin(p * Math.PI) * 10 * intensity;
        const squash = 1 + Math.sin(p * Math.PI * 2) * 0.05 * intensity;
        core.setPetPose({ offsetY: -lift, scaleX: 1 / squash, scaleY: squash });
      } else {
        // nudge
        const tilt = Math.sin(p * Math.PI) * 5 * intensity;
        core.setPetPose({ rotateDeg: tilt, offsetY: -3 * intensity * eased });
      }
    };

    if (core.scheduler && typeof core.scheduler.submitLogic === 'function') {
      entry.cancelJob = core.scheduler.submitLogic({
        id: `pet-action:${entry.id}`,
        ownerId: `pet-action:${entry.id}`,
        durationMs,
        isAlive: () => active === entry,
        tick: (p) => {
          applyFrame(clamp01(p));
          return true;
        },
        onDone: () => {
          if (active === entry) finishActive('done');
        },
      });
    } else {
      applyFrame(0.5);
    }
    return true;
  };

  /**
   * 播放语义动作：严格单活仲裁 + 三级兜底（Tier 1 骨骼驱动 -> Tier 2 原生 body.do -> Tier 3 外层位姿）。
   */
  const play = (rawCmd) => {
    if (!rawCmd || typeof rawCmd !== 'object') {
      return { accepted: false, reason: 'invalid' };
    }
    const intent = typeof rawCmd.intent === 'string' ? rawCmd.intent.trim() : '';
    if (!intent) {
      return { accepted: false, reason: 'missing-intent' };
    }
    const def = intentRegistry.get(intent) || null;
    const params = rawCmd.params && typeof rawCmd.params === 'object' ? rawCmd.params : {};
    const priority = rawCmd.priority !== undefined ? normalizePriority(rawCmd.priority) : (def ? def.priority : 0);
    const durationMs = normalizeDurationMs(rawCmd.durationMs ?? params.durationMs, def ? def.durationMs : 800);
    const cooldownMs = Math.max(0, Number(rawCmd.cooldownMs) || 0);
    const now = Date.now();

    if (cooldownMs > 0) {
      const prevAt = lastIntentAt.get(intent) || 0;
      const canBypassCooldown = active && priority > active.priority;
      if (!canBypassCooldown && now - prevAt < cooldownMs) {
        return { accepted: false, reason: 'cooldown' };
      }
    }

    if (active) {
      if (priority < active.priority) {
        return { accepted: false, reason: 'lower-priority' };
      }
      if (priority === active.priority && (rawCmd.ifIdle || active.nonInterruptible)) {
        return { accepted: false, reason: 'busy' };
      }
      finishActive('preempted');
    }

    const id = typeof rawCmd.id === 'string' && rawCmd.id.trim()
      ? rawCmd.id.trim()
      : `act_${++seq}_${now.toString(36)}`;
    const figureId = resolveFigureId(rawCmd);
    const entry = {
      id,
      intent,
      priority,
      nonInterruptible: Boolean(rawCmd.nonInterruptible),
      tier: 0,
      timer: 0,
      cancelJob: null,
      driver: null,
      cancelDriver: null,
      ackId: typeof rawCmd.ackId === 'string' ? rawCmd.ackId : '',
    };
    active = entry;
    lastIntentAt.set(intent, now);

    // Tier 1: 可插拔骨骼驱动（命中即独享，绝不叠跑 Tier 2/3）
    for (const driver of poseDrivers) {
      if (driver.supports) {
        let ok = false;
        try { ok = Boolean(driver.supports(intent, figureId, params)); } catch { ok = false; }
        if (!ok) continue;
      }
      try {
        const res = driver.play({
          id,
          intent,
          figureId,
          params,
          durationMs,
          priority,
          cmd: rawCmd,
          done: () => { if (active === entry) finishActive('done'); },
        });
        const handled = res === true || typeof res === 'function' || (res && typeof res === 'object' && res.handled);
        if (handled) {
          entry.tier = 1;
          entry.driver = driver;
          if (typeof res === 'function') entry.cancelDriver = res;
          else if (res && typeof res === 'object' && typeof res.cancel === 'function') entry.cancelDriver = res.cancel;
          entry.timer = setTimeout(() => { if (active === entry) finishActive('timeout'); }, durationMs + 60);
          return { accepted: true, id, tier: 1, driver: driver.name };
        }
      } catch (err) {
        console.warn('[pet-action-scheduler] poseDriver failed:', driver.name, err);
      }
    }

    // 解析兜底策略（严格二选一：Tier 2 或 Tier 3，不叠加）
    const resolved = def && def.resolveFallback ? (def.resolveFallback(params, figureId) || {}) : {};
    const fallbackWord = typeof rawCmd.fallbackWord === 'string'
      ? rawCmd.fallbackWord.trim()
      : (typeof resolved.word === 'string' ? resolved.word.trim() : (def ? def.fallbackWord : ''));
    const fallbackPose = typeof rawCmd.fallbackPose === 'string'
      ? rawCmd.fallbackPose.trim()
      : (typeof resolved.pose === 'string' ? resolved.pose.trim() : (def ? def.fallbackPose : ''));

    // Tier 2: 原生 body.do / postPetAct（底层直发，避免与 triggerAct 递归）
    const sendRawAct = core && (typeof core.postPetAct === 'function' ? core.postPetAct : (typeof core.triggerAct === 'function' ? core.triggerAct : null));
    if (fallbackWord && sendRawAct) {
      entry.tier = 2;
      try { sendRawAct([fallbackWord]); } catch { /* ignore */ }
      entry.timer = setTimeout(() => { if (active === entry) finishActive('done'); }, durationMs);
      return { accepted: true, id, tier: 2, word: fallbackWord };
    }

    // Tier 3: 外层轻量位姿变换
    if (fallbackPose && fallbackPose !== 'none') {
      if (runTier3Pose(entry, fallbackPose, params, durationMs)) {
        entry.tier = 3;
        entry.timer = setTimeout(() => { if (active === entry) finishActive('done'); }, durationMs + 60);
        return { accepted: true, id, tier: 3, pose: fallbackPose };
      }
    }

    finishActive('noop');
    return { accepted: true, id, tier: 0 };
  };

  const stop = (id) => {
    if (!active) return false;
    if (id && active.id !== id) return false;
    return finishActive('stopped');
  };

  const clear = () => {
    finishActive('cleared');
    lastIntentAt.clear();
    for (const d of poseDrivers) {
      if (d.clear) {
        try { d.clear(); } catch { /* ignore */ }
      }
    }
  };

  const dispatch = (cmd) => {
    if (!cmd || typeof cmd !== 'object') return { accepted: false, reason: 'invalid' };
    const op = typeof cmd.op === 'string' ? cmd.op.trim() : '';
    if (op === 'stop') {
      const ok = stop(typeof cmd.id === 'string' ? cmd.id : '');
      if (cmd.ackId && core && core.bus && typeof core.bus.ack === 'function') core.bus.ack(cmd.ackId);
      return { accepted: ok, op: 'stop' };
    }
    if (op === 'clear') {
      clear();
      if (cmd.ackId && core && core.bus && typeof core.bus.ack === 'function') core.bus.ack(cmd.ackId);
      return { accepted: true, op: 'clear' };
    }
    return play({ ...cmd, ackId: typeof cmd.id === 'string' && cmd.action === 'pet-action' ? cmd.id : (cmd.ackId || '') });
  };

  /**
   * 统一仲裁来自特效脚本（`c.act(actions, opts?)`）的词表动作序列：
   * 复用同一套优先级 / `nonInterruptible` / `cooldownMs` 冲突仲裁，通过后走 `core.postPetAct` 下发。
   */
  const playActions = (actions, opts = {}) => {
    if (!Array.isArray(actions) || actions.length === 0) {
      return { accepted: false, reason: 'empty' };
    }
    const cleaned = actions.map((a) => (typeof a === 'string' ? a.trim() : '')).filter(Boolean);
    if (cleaned.length === 0) {
      return { accepted: false, reason: 'empty' };
    }
    const cfg = opts && typeof opts === 'object' ? opts : {};
    const intent = typeof cfg.intent === 'string' && cfg.intent.trim() ? cfg.intent.trim() : `act:${cleaned[0]}`;
    const priority = cfg.priority !== undefined ? normalizePriority(cfg.priority) : 4;
    const durationMs = normalizeDurationMs(cfg.durationMs, 900);
    const cooldownMs = Math.max(0, Number(cfg.cooldownMs) || 0);
    const now = Date.now();

    if (cooldownMs > 0) {
      const prevAt = lastIntentAt.get(intent) || 0;
      const canBypassCooldown = active && priority > active.priority;
      if (!canBypassCooldown && now - prevAt < cooldownMs) {
        return { accepted: false, reason: 'cooldown' };
      }
    }

    if (active) {
      if (priority < active.priority) {
        return { accepted: false, reason: 'lower-priority' };
      }
      if (priority === active.priority && (cfg.ifIdle || active.nonInterruptible)) {
        return { accepted: false, reason: 'busy' };
      }
      finishActive('preempted');
    }

    const id = typeof cfg.id === 'string' && cfg.id.trim()
      ? cfg.id.trim()
      : `act_${++seq}_${now.toString(36)}`;
    const entry = {
      id,
      intent,
      priority,
      nonInterruptible: Boolean(cfg.nonInterruptible),
      tier: 2,
      timer: 0,
      cancelJob: null,
      driver: null,
      cancelDriver: null,
      ackId: '',
    };
    active = entry;
    lastIntentAt.set(intent, now);

    const sendRawAct = core && (typeof core.postPetAct === 'function' ? core.postPetAct : null);
    if (sendRawAct) {
      try { sendRawAct(cleaned); } catch { /* ignore */ }
    }
    entry.timer = setTimeout(() => { if (active === entry) finishActive('done'); }, durationMs);
    return { accepted: true, id, tier: 2, actions: cleaned };
  };

  const api = {
    play,
    playActions,
    stop,
    clear,
    dispatch,
    registerIntent,
    registerPoseDriver,
    getActive: () => (active ? { id: active.id, intent: active.intent, priority: active.priority, tier: active.tier } : null),
    listIntents: () => [...intentRegistry.keys()],
    listPoseDrivers: () => poseDrivers.map((d) => d.name),
  };

  if (core) {
    core.actionScheduler = api;
    if (core.bus && typeof core.bus.onAction === 'function') {
      core.bus.onAction('pet-action', (cmd) => { dispatch(cmd); });
    }
  }
  window.__coopanionPetActions = api;
})();
