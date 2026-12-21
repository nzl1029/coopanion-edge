import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { SUITES } from './scenarios.mjs';
import { parseTargetUrls, pingAndroidTarget, pingAndroidTargets, sendAndroidJointCommand, runMultiTargetJointCommand, sendHubJointCommand, JOINT_PRESETS } from './joint-runner.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const WEB_DIR = path.resolve(__dirname, '../coopanion-edge/web');
const PLUGIN_EFFECTS_DIR = path.join(__dirname, 'fx', 'effects');

const FIGURE_ASSET_CANDIDATES = {
  whale: [
    path.join(REPO_ROOT, 'packages', 'cortico-world-desktop-pet', 'web', 'whale', 'thumbs', 'gemini.png'),
    path.join(REPO_ROOT, 'packages', 'cortico-world-desktop-pet', 'web', 'whale', 'thumbs', 'cape.png'),
  ],
  kitten: [
    path.join(REPO_ROOT, 'packages', 'cortico-world-desktop-pet', 'web', 'kitten', 'thumbs', 'original.png'),
    path.join(REPO_ROOT, 'packages', 'cortico-world-desktop-pet', 'web', 'kitten', 'thumbs', 'gemini.png'),
  ],
  'wardrobe-whale': [
    path.join(REPO_ROOT, 'scratch', 'edge-data', 'home', 'data', 'figures', 'wardrobe-whale', 'thumb.png'),
    path.join(REPO_ROOT, 'packages', 'cortico-world-desktop-pet', 'web', 'whale', 'thumbs', 'cape.png'),
  ],
};

function resolveFigureImage(name) {
  const list = FIGURE_ASSET_CANDIDATES[name] || [];
  for (const p of list) {
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  }
  return null;
}

function listTransitionFiles() {
  const dir = path.join(WEB_DIR, 'transitions');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.js')).sort();
}

function listPluginEffectFiles() {
  if (!fs.existsSync(PLUGIN_EFFECTS_DIR)) return [];
  return fs.readdirSync(PLUGIN_EFFECTS_DIR).filter((f) => f.endsWith('.js')).sort();
}

export function createFxLabServer(opts = {}) {
  const webDir = opts.webDir || WEB_DIR;
  const sseByScreen = new Map(); // screenId -> Set<res>
  const ackWaiters = new Map(); // id -> fn(data)
  let lastManifest = [];

  const getSet = (screenId) => {
    let s = sseByScreen.get(screenId);
    if (!s) { s = new Set(); sseByScreen.set(screenId, s); }
    return s;
  };

  function pushEvent(screenId, payload) {
    const line = `data: ${JSON.stringify(payload)}\n\n`;
    const set = sseByScreen.get(screenId);
    if (!set) return 0;
    let sent = 0;
    for (const res of set) {
      try { res.write(line); sent += 1; } catch { /* ignore */ }
    }
    return sent;
  }

  function waitAck(id, timeoutMs = 10000) {
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        ackWaiters.delete(id);
        resolve({ timeout: true, id });
      }, timeoutMs);
      ackWaiters.set(id, (data) => {
        clearTimeout(t);
        ackWaiters.delete(id);
        resolve(data);
      });
    });
  }

  const readJsonBody = (req) => new Promise((resolve) => {
    let buf = '';
    req.on('data', (c) => { buf += c; });
    req.on('end', () => {
      try { resolve(JSON.parse(buf || '{}')); } catch { resolve({}); }
    });
  });

  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    const u = parsed.pathname;

    if (u === '/' || u === '/panel.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(path.join(__dirname, 'panel.html')));
      return;
    }
    if (u === '/stage.html') {
      const raw = fs.readFileSync(path.join(__dirname, 'stage.html'), 'utf8');
      const transTags = listTransitionFiles().map((f) => `<script src="/edge/transitions/${encodeURIComponent(f)}"></script>`).join('\n');
      const effTags = listPluginEffectFiles().map((f) => `<script src="/edge/effects/${encodeURIComponent(f)}"></script>`).join('\n');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(raw.replace('<!--TRANSITION_SCRIPTS-->', transTags).replace('<!--EFFECT_SCRIPTS-->', effTags));
      return;
    }
    if (u === '/figure.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(path.join(__dirname, 'figure.html')));
      return;
    }
    if (u === '/probe.js' || u === '/scenarios.mjs') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
      res.end(fs.readFileSync(path.join(__dirname, u.slice(1))));
      return;
    }
    if (u === '/api/suites') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ suites: SUITES, transitions: listTransitionFiles(), effects: listPluginEffectFiles(), jointPresets: JOINT_PRESETS, manifest: lastManifest }));
      return;
    }
    if (u === '/api/push' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const screen = String(body.screen || 'A');
      const sent = pushEvent(screen, body.payload || {});
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, sent }));
      return;
    }
    if (u === '/api/push-and-wait' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const screen = String(body.screen || 'A');
      const payload = body.payload || {};
      const id = String(payload.id || `ui_${Date.now().toString(36)}`);
      const timeoutMs = Math.max(1500, Math.min(30000, Number(body.timeoutMs) || 8000));
      const ackP = waitAck(id, timeoutMs);
      const sent = pushEvent(screen, { ...payload, id });
      const ack = await ackP;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: !ack.timeout, sent, ack }));
      return;
    }
    if (u === '/api/joint/ping' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const targets = parseTargetUrls(body.targetUrl);
      const result = targets.length >= 2
        ? await pingAndroidTargets(targets)
        : await pingAndroidTarget(body.targetUrl);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(result));
      return;
    }
    if (u === '/api/joint/run' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const targets = parseTargetUrls(body.targetUrl);
      const result = targets.length >= 2
        ? await runMultiTargetJointCommand(targets, body.cmd || {}, {
            choreography: body.choreography || 'parallel',
            relayStepMs: body.relayStepMs ?? 220,
          })
        : body.targetUrl
          ? await sendAndroidJointCommand(body.targetUrl, body.cmd || {})
          : await sendHubJointCommand(body.hubUrl, body.peerDeviceId, body.cmd || {});
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(result));
      return;
    }
    if (u === '/api/forward-hub' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const hubUrl = String(body.hubUrl || '').replace(/\/+$/, '');
      if (!hubUrl) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'hubUrl required' }));
        return;
      }
      try {
        const resp = await fetch(`${hubUrl}${body.path || '/api/pet/transition'}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(body.headers || {}) },
          body: JSON.stringify(body.payload || {}),
        });
        const text = await resp.text();
        res.writeHead(resp.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: resp.ok, status: resp.status, body: text }));
      } catch (err) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
      }
      return;
    }
    if (u === '/edge/pet-transition/stream') {
      const screen = parsed.searchParams.get('screen') || 'A';
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        'connection': 'keep-alive',
      });
      res.write(': connected\n\n');
      const set = getSet(screen);
      set.add(res);
      req.on('close', () => { set.delete(res); });
      return;
    }
    if (u === '/edge/pet-transition/ack' || u === '/edge/pet-effects/ack') {
      const qid = parsed.searchParams.get('id');
      if (qid && ackWaiters.has(qid)) {
        ackWaiters.get(qid)({
          id: qid,
          effectId: parsed.searchParams.get('effectId'),
          durationMs: Number(parsed.searchParams.get('durationMs')) || 0,
        });
      }
      const body = await readJsonBody(req);
      if (body.id && ackWaiters.has(body.id)) ackWaiters.get(body.id)(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    if (u === '/edge/pet-transition/manifest') {
      const body = await readJsonBody(req);
      if (Array.isArray(body.transitions)) lastManifest = body.transitions;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    if (u.startsWith('/assets/figures/') && u.endsWith('.png')) {
      const figName = decodeURIComponent(u.slice('/assets/figures/'.length, -4));
      const full = resolveFigureImage(figName);
      if (full) {
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-cache' });
        res.end(fs.readFileSync(full));
        return;
      }
    }
    if (u.startsWith('/edge/effects/')) {
      const name = decodeURIComponent(u.slice('/edge/effects/'.length));
      const pluginFull = path.resolve(PLUGIN_EFFECTS_DIR, name);
      if (pluginFull.startsWith(path.resolve(PLUGIN_EFFECTS_DIR)) && fs.existsSync(pluginFull) && fs.statSync(pluginFull).isFile()) {
        res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
        res.end(fs.readFileSync(pluginFull));
        return;
      }
    }
    if (u.startsWith('/edge/')) {
      const rel = decodeURIComponent(u.slice('/edge/'.length));
      const full = path.resolve(webDir, rel);
      if (full.startsWith(path.resolve(webDir)) && fs.existsSync(full) && fs.statSync(full).isFile()) {
        const ext = path.extname(full).toLowerCase();
        const ct = ext === '.css' ? 'text/css' : ext === '.json' ? 'application/json' : ext === '.png' ? 'image/png' : 'application/javascript; charset=utf-8';
        res.writeHead(200, { 'content-type': ct });
        res.end(fs.readFileSync(full));
        return;
      }
    }
    res.writeHead(404);
    res.end('not found');
  });

  return {
    server,
    pushEvent,
    waitAck,
    hasClient: (screenId = 'A') => (sseByScreen.get(screenId)?.size || 0) > 0,
    getManifest: () => lastManifest,
    listen: (port = 0) => new Promise((resolve) => {
      server.listen(port, '127.0.0.1', () => resolve(server.address().port));
    }),
    close: () => new Promise((resolve) => {
      for (const set of sseByScreen.values()) {
        for (const res of set) {
          try { res.end(); } catch { /* ignore */ }
        }
        set.clear();
      }
      if (typeof server.closeAllConnections === 'function') {
        try { server.closeAllConnections(); } catch { /* ignore */ }
      }
      server.close(() => resolve());
    }),
  };
}
