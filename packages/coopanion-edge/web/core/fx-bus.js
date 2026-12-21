/* 特效与传送公共底座 · 通信与指令路由总线（SSE、ack/ready、热重载队列与平级模块分发） */
(() => {
  const core = window.__coopanionFxCore;
  if (!core) return;

  const actionHandlers = new Map(); // action -> (cmd) => void
  const hotChangeHandlers = new Map(); // kind ('transitions' | 'effects') -> async (change) => void
  const openListeners = new Set();
  const configListeners = new Set();
  const busyCheckers = new Set();
  let defaultHandler = null;

  let pendingHotChanges = [];
  let hotFlushRunning = false;
  let connected = false;

  const ack = (id, pos, effectId, durationMs, extra) => {
    if (!id) return;
    let url = '/edge/pet-transition/ack?id=' + encodeURIComponent(id);
    if (pos && typeof pos.xNorm === 'number' && Number.isFinite(pos.xNorm)) {
      url += '&x=' + encodeURIComponent(pos.xNorm.toFixed(4));
    }
    if (pos && typeof pos.yNorm === 'number' && Number.isFinite(pos.yNorm)) {
      url += '&y=' + encodeURIComponent(pos.yNorm.toFixed(4));
    }
    if (typeof effectId === 'string' && effectId) {
      url += '&effectId=' + encodeURIComponent(effectId);
    }
    if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0) {
      url += '&durationMs=' + encodeURIComponent(String(Math.round(durationMs)));
    }
    if (extra && typeof extra.syncMode === 'string' && extra.syncMode) {
      url += '&syncMode=' + encodeURIComponent(extra.syncMode);
    }
    if (extra && typeof extra.prepareTimeoutMs === 'number' && Number.isFinite(extra.prepareTimeoutMs) && extra.prepareTimeoutMs > 0) {
      url += '&prepareTimeoutMs=' + encodeURIComponent(String(Math.round(extra.prepareTimeoutMs)));
    }
    fetch(url, { method: 'POST' }).catch(() => {});
  };

  const isAnyBusy = () => {
    for (const fn of busyCheckers) {
      try { if (fn()) return true; } catch { /* ignore */ }
    }
    return false;
  };

  const flushHotChanges = async () => {
    if (hotFlushRunning || pendingHotChanges.length === 0 || isAnyBusy()) return;
    hotFlushRunning = true;
    try {
      while (pendingHotChanges.length > 0) {
        if (isAnyBusy()) break;
        const change = pendingHotChanges.shift();
        if (!change || typeof change !== 'object') continue;
        const kind = change.kind || 'transitions';
        const handler = hotChangeHandlers.get(kind);
        if (handler) {
          try { await handler(change); } catch { /* ignore */ }
        }
      }
    } finally {
      hotFlushRunning = false;
    }
  };

  const flushHotChangesSoon = () => {
    if (pendingHotChanges.length === 0 || hotFlushRunning || isAnyBusy()) return;
    setTimeout(() => { void flushHotChanges(); }, 20);
  };

  const enqueueHotChanges = (changes) => {
    for (const ch of changes) {
      if (!ch || typeof ch.file !== 'string') continue;
      const key = `${ch.kind || 'transitions'}/${ch.file}`;
      pendingHotChanges = pendingHotChanges.filter((item) => `${item.kind || 'transitions'}/${item.file}` !== key);
      pendingHotChanges.push(ch);
    }
    void flushHotChanges();
  };

  const dispatchCommand = (cmd) => {
    if (!cmd || typeof cmd !== 'object') return;
    if (cmd.action === 'set-config') {
      if (typeof cmd.hideFromCapture === 'boolean') {
        window.__coopanionUserHideFromCapture = cmd.hideFromCapture;
      }
      for (const cb of configListeners) {
        try { cb(cmd); } catch { /* ignore */ }
      }
      return;
    }
    if (cmd.action === 'invalidate-assets') {
      if (typeof core.invalidateAssetCache === 'function') core.invalidateAssetCache(cmd.files);
      return;
    }
    if (cmd.action === 'reload-scripts') {
      if (Array.isArray(cmd.changes) && cmd.changes.length > 0) {
        enqueueHotChanges(cmd.changes);
      }
      return;
    }
    if (cmd.action === 'cancel-prepare') {
      if (typeof core.clearPreparedScreenSnap === 'function') {
        core.clearPreparedScreenSnap(typeof cmd.transferId === 'string' ? cmd.transferId : undefined);
      }
      ack(cmd.id);
      return;
    }
    const handler = typeof cmd.action === 'string' ? actionHandlers.get(cmd.action) : null;
    if (handler) {
      handler(cmd);
      return;
    }
    if (typeof defaultHandler === 'function') {
      defaultHandler(cmd);
    } else if (cmd.id) {
      ack(cmd.id);
    }
  };

  const connect = () => {
    if (connected) return;
    connected = true;
    const openStream = () => {
      try {
        const es = new EventSource('/edge/pet-transition/stream');
        es.onopen = () => {
          for (const cb of openListeners) {
            try { cb(); } catch { /* ignore */ }
          }
        };
        es.onmessage = (ev) => {
          try {
            const cmd = JSON.parse(ev.data);
            if (cmd && typeof cmd === 'object') dispatchCommand(cmd);
          } catch { /* ignore */ }
        };
        es.onerror = () => {
          try { es.close(); } catch { /* ignore */ }
          setTimeout(openStream, 1500);
        };
      } catch { /* ignore */ }
    };
    openStream();
  };

  const bus = {
    ack,
    dispatch: dispatchCommand,
    onAction: (action, fn) => {
      if (typeof action === 'string' && typeof fn === 'function') actionHandlers.set(action, fn);
    },
    setDefaultHandler: (fn) => {
      defaultHandler = typeof fn === 'function' ? fn : null;
    },
    onHotChange: (kind, fn) => {
      if (typeof kind === 'string' && typeof fn === 'function') hotChangeHandlers.set(kind, fn);
    },
    onOpen: (fn) => {
      if (typeof fn === 'function') openListeners.add(fn);
    },
    onConfig: (fn) => {
      if (typeof fn === 'function') configListeners.add(fn);
    },
    addBusyChecker: (fn) => {
      if (typeof fn === 'function') busyCheckers.add(fn);
    },
    flushHotChangesSoon,
  };

  core.bus = bus;
  window.__coopanionTransition = dispatchCommand;

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => { connect(); }, { once: true });
    } else {
      connect();
    }
  }
})();
