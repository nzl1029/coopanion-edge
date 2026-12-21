/* 独立渲染引擎 v2：双槽位纯 WebGL2 画笔（behind / front 按需独立创建与休眠，支持局部 scissor 与轻量状态管理） */
(() => {
  const core = window.__coopanionFxCore;
  if (!core || typeof core.registerEngine !== 'function') return;

  let globalDead = false;
  const shaderSpecs = new Map(); // ownerId -> { [name]: [vs, fs] | { vs, fs } }

  const wrapProgram = (ctxGl, program) => {
    const locCache = Object.create(null);
    let destroyed = false;
    return {
      program,
      u(name) {
        if (locCache[name] === undefined) locCache[name] = ctxGl.getUniformLocation(program, name);
        return locCache[name];
      },
      use() { ctxGl.useProgram(program); },
      destroy() {
        if (destroyed) return;
        destroyed = true;
        try { ctxGl.deleteProgram(program); } catch { /* ignore */ }
      },
    };
  };

  const parseShaderPair = (spec, targetLayer = null) => {
    if (Array.isArray(spec) && spec.length >= 2 && typeof spec[0] === 'string' && typeof spec[1] === 'string') {
      return { vsSrc: spec[0], fsSrc: spec[1] };
    }
    if (spec && typeof spec === 'object' && typeof spec.vs === 'string' && typeof spec.fs === 'string') {
      if (targetLayer) {
        if (typeof spec.layer === 'string' && spec.layer !== 'dual' && spec.layer !== targetLayer) return null;
        if (Array.isArray(spec.layers) && spec.layers.length > 0 && !spec.layers.includes(targetLayer)) return null;
      }
      return { vsSrc: spec.vs, fsSrc: spec.fs };
    }
    return null;
  };

  const submitProgramLink = (ctxGl, name, vsSrc, fsSrc) => {
    const vs = ctxGl.createShader(ctxGl.VERTEX_SHADER);
    ctxGl.shaderSource(vs, vsSrc);
    ctxGl.compileShader(vs);
    const fs = ctxGl.createShader(ctxGl.FRAGMENT_SHADER);
    ctxGl.shaderSource(fs, fsSrc);
    ctxGl.compileShader(fs);
    const program = ctxGl.createProgram();
    ctxGl.attachShader(program, vs);
    ctxGl.attachShader(program, fs);
    ctxGl.linkProgram(program);
    return { name, program, vs, fs };
  };

  const finalizeProgramEntry = (ctxGl, entry) => {
    const { name, program, vs, fs } = entry;
    const ok = ctxGl.getProgramParameter(program, ctxGl.LINK_STATUS);
    if (!ok) {
      let detail = ctxGl.getProgramInfoLog(program) || 'unknown link error';
      if (!ctxGl.getShaderParameter(vs, ctxGl.COMPILE_STATUS)) {
        detail = `vertex shader: ${ctxGl.getShaderInfoLog(vs) || detail}`;
      } else if (!ctxGl.getShaderParameter(fs, ctxGl.COMPILE_STATUS)) {
        detail = `fragment shader: ${ctxGl.getShaderInfoLog(fs) || detail}`;
      }
      try { ctxGl.deleteShader(vs); } catch { /* ignore */ }
      try { ctxGl.deleteShader(fs); } catch { /* ignore */ }
      try { ctxGl.deleteProgram(program); } catch { /* ignore */ }
      throw new Error(`WebGL2 program "${name}" failed: ${detail}`);
    }
    try { ctxGl.deleteShader(vs); } catch { /* ignore */ }
    try { ctxGl.deleteShader(fs); } catch { /* ignore */ }
    return wrapProgram(ctxGl, program);
  };

  const glUtils = {
    createProgram(targetGl, vsSrc, fsSrc) {
      if (!targetGl) throw new Error('webgl2_context_missing');
      return finalizeProgramEntry(targetGl, submitProgramLink(targetGl, 'program', vsSrc, fsSrc));
    },
    createPrograms(targetGl, shaderMap) {
      if (!targetGl) throw new Error('webgl2_context_missing');
      if (!shaderMap || typeof shaderMap !== 'object') return {};
      const submitted = [];
      for (const [name, rawSpec] of Object.entries(shaderMap)) {
        const pair = parseShaderPair(rawSpec);
        if (!pair) continue;
        submitted.push(submitProgramLink(targetGl, name, pair.vsSrc, pair.fsSrc));
      }
      const out = Object.create(null);
      try {
        for (let i = 0; i < submitted.length; i++) {
          const item = submitted[i];
          out[item.name] = finalizeProgramEntry(targetGl, item);
        }
      } catch (err) {
        for (const p of Object.values(out)) {
          try { p.destroy(); } catch { /* ignore */ }
        }
        for (const item of submitted) {
          if (out[item.name]) continue;
          try { targetGl.deleteShader(item.vs); } catch { /* ignore */ }
          try { targetGl.deleteShader(item.fs); } catch { /* ignore */ }
          try { targetGl.deleteProgram(item.program); } catch { /* ignore */ }
        }
        throw err;
      }
      return out;
    },
    createTextureFromBitmap(targetGl, bitmap, opts = {}) {
      if (!targetGl || !bitmap) return null;
      const tex = targetGl.createTexture();
      const filter = opts.nearest ? targetGl.NEAREST : targetGl.LINEAR;
      targetGl.bindTexture(targetGl.TEXTURE_2D, tex);
      targetGl.pixelStorei(targetGl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, opts.premultiplyAlpha === false ? 0 : 1);
      targetGl.pixelStorei(targetGl.UNPACK_FLIP_Y_WEBGL, opts.flipY ? 1 : 0);
      targetGl.texParameteri(targetGl.TEXTURE_2D, targetGl.TEXTURE_WRAP_S, targetGl.CLAMP_TO_EDGE);
      targetGl.texParameteri(targetGl.TEXTURE_2D, targetGl.TEXTURE_WRAP_T, targetGl.CLAMP_TO_EDGE);
      targetGl.texParameteri(targetGl.TEXTURE_2D, targetGl.TEXTURE_MIN_FILTER, filter);
      targetGl.texParameteri(targetGl.TEXTURE_2D, targetGl.TEXTURE_MAG_FILTER, filter);
      targetGl.texImage2D(targetGl.TEXTURE_2D, 0, targetGl.RGBA, targetGl.RGBA, targetGl.UNSIGNED_BYTE, bitmap);
      targetGl.bindTexture(targetGl.TEXTURE_2D, null);
      let destroyed = false;
      return {
        texture: tex,
        width: bitmap.width || 0,
        height: bitmap.height || 0,
        bind(unit = 0) {
          targetGl.activeTexture(targetGl.TEXTURE0 + unit);
          targetGl.bindTexture(targetGl.TEXTURE_2D, tex);
        },
        destroy() {
          if (destroyed) return;
          destroyed = true;
          try { targetGl.deleteTexture(tex); } catch { /* ignore */ }
        },
      };
    },
  };

  const createWebGL2Slot = (layer) => {
    const isBehind = layer === 'behind';
    let canvas = null;
    let gl = null;
    let rawClear = null;
    let rawBindFramebuffer = null;
    let isDefaultDrawFB = true;
    let warnedClear = false;
    let quadVao = null;
    let version = 0;
    let canvasVisible = false;
    let viewportW = 0;
    let viewportH = 0;
    let blendMode = '';
    let scissorActive = false;
    let lastW = 0;
    let lastH = 0;
    let lastDpr = 1;
    let parallelExt = null;
    const ownerResources = new Map();
    const compiledPrograms = new Map(); // ownerId -> { version, progs }
    const pendingLinks = new Map(); // ownerId -> { version, entries: Map<name, entry> }
    const imageTextures = new Map(); // cacheKey -> { version, url, tex }

    const deleteResource = (res) => {
      if (!res) return;
      try {
        if (typeof res.destroy === 'function') { res.destroy(); return; }
        if (!gl || (typeof gl.isContextLost === 'function' && gl.isContextLost())) return;
        if (typeof WebGLProgram !== 'undefined' && res instanceof WebGLProgram) gl.deleteProgram(res);
        else if (typeof WebGLVertexArrayObject !== 'undefined' && res instanceof WebGLVertexArrayObject) gl.deleteVertexArray(res);
        else if (typeof WebGLBuffer !== 'undefined' && res instanceof WebGLBuffer) gl.deleteBuffer(res);
        else if (typeof WebGLTexture !== 'undefined' && res instanceof WebGLTexture) gl.deleteTexture(res);
        else if (typeof WebGLFramebuffer !== 'undefined' && res instanceof WebGLFramebuffer) gl.deleteFramebuffer(res);
        else if (typeof WebGLRenderbuffer !== 'undefined' && res instanceof WebGLRenderbuffer) gl.deleteRenderbuffer(res);
      } catch { /* ignore */ }
    };

    const own = (ownerId, res) => {
      if (!ownerId || !res) return res;
      let set = ownerResources.get(ownerId);
      if (!set) {
        set = new Set();
        ownerResources.set(ownerId, set);
      }
      set.add(res);
      return res;
    };

    const clearPendingForOwner = (ownerId) => {
      const pend = pendingLinks.get(ownerId);
      if (!pend) return;
      pendingLinks.delete(ownerId);
      if (!gl || (typeof gl.isContextLost === 'function' && gl.isContextLost())) return;
      for (const entry of pend.entries.values()) {
        try { gl.deleteShader(entry.vs); } catch { /* ignore */ }
        try { gl.deleteShader(entry.fs); } catch { /* ignore */ }
        try { gl.deleteProgram(entry.program); } catch { /* ignore */ }
      }
    };

    const releaseOwner = (ownerId) => {
      if (!ownerId) return;
      clearPendingForOwner(ownerId);
      compiledPrograms.delete(ownerId);
      const set = ownerResources.get(ownerId);
      if (!set) return;
      ownerResources.delete(ownerId);
      for (const res of set) deleteResource(res);
    };

    const setBlend = (mode = 'alpha') => {
      if (!gl || (typeof gl.isContextLost === 'function' && gl.isContextLost())) return;
      if (blendMode === mode) return;
      blendMode = mode;
      gl.enable(gl.BLEND);
      gl.blendEquation(gl.FUNC_ADD);
      if (mode === 'add') {
        gl.blendFunc(gl.ONE, gl.ONE);
      } else if (mode === 'screen') {
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_COLOR);
      } else {
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      }
    };

    const drawQuad = (mode, count = 3) => {
      if (!gl || !quadVao) return;
      gl.bindVertexArray(quadVao);
      gl.drawArrays(mode ?? gl.TRIANGLES, 0, count);
      gl.bindVertexArray(null);
    };

    const installClearGuard = (targetGl) => {
      if (!targetGl) return;
      isDefaultDrawFB = true;
      if (targetGl.__coopanionClearGuarded) return;
      rawClear = targetGl.clear.bind(targetGl);
      rawBindFramebuffer = targetGl.bindFramebuffer.bind(targetGl);
      const rawClearBufferfv = typeof targetGl.clearBufferfv === 'function' ? targetGl.clearBufferfv.bind(targetGl) : null;
      const rawClearBufferiv = typeof targetGl.clearBufferiv === 'function' ? targetGl.clearBufferiv.bind(targetGl) : null;
      const rawClearBufferuiv = typeof targetGl.clearBufferuiv === 'function' ? targetGl.clearBufferuiv.bind(targetGl) : null;
      const warnOnce = (method) => {
        if (warnedClear) return;
        warnedClear = true;
        console.warn(`[fx-engine:webgl2:${layer}] Blocked gl.${method}() on default color buffer; clearing is managed by fx-scheduler (offscreen FBOs and depth/stencil clears remain allowed).`);
      };
      targetGl.bindFramebuffer = (target, fb) => {
        if (target === targetGl.FRAMEBUFFER || target === targetGl.DRAW_FRAMEBUFFER) {
          isDefaultDrawFB = (fb === null || fb === undefined);
        }
        return rawBindFramebuffer(target, fb);
      };
      targetGl.clear = (mask) => {
        if (!isDefaultDrawFB) return rawClear(mask);
        if ((mask & targetGl.COLOR_BUFFER_BIT) !== 0) {
          warnOnce('clear');
          const safeMask = mask & ~targetGl.COLOR_BUFFER_BIT;
          if (safeMask !== 0) return rawClear(safeMask);
          return;
        }
        return rawClear(mask);
      };
      if (rawClearBufferfv) {
        targetGl.clearBufferfv = (buffer, drawbuffer, values, srcOffset) => {
          if (isDefaultDrawFB && buffer === targetGl.COLOR) {
            warnOnce('clearBufferfv');
            return;
          }
          return srcOffset !== undefined
            ? rawClearBufferfv(buffer, drawbuffer, values, srcOffset)
            : rawClearBufferfv(buffer, drawbuffer, values);
        };
      }
      if (rawClearBufferiv) {
        targetGl.clearBufferiv = (buffer, drawbuffer, values, srcOffset) => {
          if (isDefaultDrawFB && buffer === targetGl.COLOR) {
            warnOnce('clearBufferiv');
            return;
          }
          return srcOffset !== undefined
            ? rawClearBufferiv(buffer, drawbuffer, values, srcOffset)
            : rawClearBufferiv(buffer, drawbuffer, values);
        };
      }
      if (rawClearBufferuiv) {
        targetGl.clearBufferuiv = (buffer, drawbuffer, values, srcOffset) => {
          if (isDefaultDrawFB && buffer === targetGl.COLOR) {
            warnOnce('clearBufferuiv');
            return;
          }
          return srcOffset !== undefined
            ? rawClearBufferuiv(buffer, drawbuffer, values, srcOffset)
            : rawClearBufferuiv(buffer, drawbuffer, values);
        };
      }
      targetGl.__coopanionClearGuarded = true;
    };

    const bindDefaultFramebuffer = () => {
      if (!gl) return;
      if (rawBindFramebuffer) rawBindFramebuffer(gl.FRAMEBUFFER, null);
      else gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      isDefaultDrawFB = true;
    };

    const clearDefaultColor = () => {
      if (!gl) return;
      if (rawClear) rawClear(gl.COLOR_BUFFER_BIT);
      else gl.clear(gl.COLOR_BUFFER_BIT);
    };

    const initDefaultState = () => {
      if (!gl) return;
      bindDefaultFramebuffer();
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.SCISSOR_TEST);
      gl.disable(gl.CULL_FACE);
      gl.disable(gl.STENCIL_TEST);
      gl.colorMask(true, true, true, true);
      scissorActive = false;
      blendMode = '';
      setBlend('alpha');
    };

    const applyScissor = (rect) => {
      if (!gl || !canvas) return;
      if (rect && rect.w > 0 && rect.h > 0) {
        const dpr = lastDpr || 1;
        const sx = Math.max(0, Math.floor(rect.x * dpr));
        const sw = Math.min(canvas.width - sx, Math.ceil(rect.w * dpr));
        const topPx = Math.max(0, Math.floor(rect.y * dpr));
        const sh = Math.min(canvas.height - topPx, Math.ceil(rect.h * dpr));
        const sy = Math.max(0, canvas.height - (topPx + sh));
        if (sw > 0 && sh > 0) {
          if (!scissorActive) {
            gl.enable(gl.SCISSOR_TEST);
            scissorActive = true;
          }
          gl.scissor(sx, sy, sw, sh);
          return;
        }
      }
      if (scissorActive) {
        gl.disable(gl.SCISSOR_TEST);
        scissorActive = false;
      }
    };

    const ensureGL = (show = true) => {
      if (globalDead) return null;
      const W = window.innerWidth || 1;
      const H = window.innerHeight || 1;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (!gl || !canvas || !canvas.isConnected || (typeof gl.isContextLost === 'function' && gl.isContextLost())) {
        if (canvas && canvas.isConnected) {
          try { canvas.remove(); } catch { /* ignore */ }
        }
        canvas = document.createElement('canvas');
        canvas.id = isBehind ? 'coopanion-fx-behind-gl-canvas' : 'coopanion-fx-front-gl-canvas';
        canvas.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none;display:block;visibility:hidden;opacity:0;';
        canvas.addEventListener('webglcontextlost', (ev) => {
          ev.preventDefault();
          gl = null;
          parallelExt = null;
          quadVao = null;
          viewportW = 0;
          viewportH = 0;
          blendMode = '';
          scissorActive = false;
          version += 1;
          ownerResources.clear();
          compiledPrograms.clear();
          pendingLinks.clear();
          imageTextures.clear();
          if (core.scheduler && typeof core.scheduler.cancelSlot === 'function') {
            core.scheduler.cancelSlot('webgl2', layer);
          }
        });
        canvas.addEventListener('webglcontextrestored', () => {
          globalDead = false;
          gl = canvas ? canvas.getContext('webgl2', {
            alpha: true,
            premultipliedAlpha: true,
            antialias: false,
            depth: true,
            stencil: false,
            preserveDrawingBuffer: false,
          }) : null;
          if (gl) {
            installClearGuard(gl);
            try { parallelExt = gl.getExtension('KHR_parallel_shader_compile'); } catch { parallelExt = null; }
            quadVao = gl.createVertexArray();
            version += 1;
            viewportW = 0;
            viewportH = 0;
            initDefaultState();
            if (typeof core.notifyContextRestored === 'function') {
              try { core.notifyContextRestored('webgl2', version, layer); } catch { /* ignore */ }
            }
            scheduleIdlePrewarm(300);
          }
        });
        if (!document.body) return null;
        if (typeof core.mountSlotCanvas === 'function') {
          core.mountSlotCanvas(canvas, layer, 'webgl2');
        } else {
          document.body.appendChild(canvas);
        }
        gl = canvas.getContext('webgl2', {
          alpha: true,
          premultipliedAlpha: true,
          antialias: false,
          depth: true,
          stencil: false,
          preserveDrawingBuffer: false,
        });
        if (!gl) {
          globalDead = true;
          if (core.capabilities) {
            core.capabilities.webgl2 = false;
            if (typeof core.notifyCapabilitiesChange === 'function') core.notifyCapabilitiesChange();
          }
          try { canvas.remove(); } catch { /* ignore */ }
          canvas = null;
          return null;
        }
        installClearGuard(gl);
        try { parallelExt = gl.getExtension('KHR_parallel_shader_compile'); } catch { parallelExt = null; }
        quadVao = gl.createVertexArray();
        version += 1;
        canvasVisible = false;
        viewportW = 0;
        viewportH = 0;
        initDefaultState();
      }
      if (show || canvasVisible) {
        const targetW = Math.round(W * dpr);
        const targetH = Math.round(H * dpr);
        if (canvas.width !== targetW || canvas.height !== targetH) {
          canvas.width = targetW;
          canvas.height = targetH;
        }
        if (viewportW !== targetW || viewportH !== targetH) {
          gl.viewport(0, 0, targetW, targetH);
          viewportW = targetW;
          viewportH = targetH;
        }
      } else if (canvas.width !== 1 || canvas.height !== 1) {
        canvas.width = 1;
        canvas.height = 1;
        viewportW = 0;
        viewportH = 0;
      }
      lastW = W;
      lastH = H;
      lastDpr = dpr;
      if (show && !canvasVisible) {
        canvas.style.visibility = 'visible';
        canvas.style.opacity = '1';
        canvasVisible = true;
      }
      return {
        canvas,
        gl,
        quadVao,
        drawQuad,
        setBlend,
        utils: glUtils,
        w: W,
        h: H,
        dpr,
        version,
        layer,
      };
    };

    const beginFrame = (scissorRect = null) => {
      const info = ensureGL(true);
      if (!info) return null;
      bindDefaultFramebuffer();
      applyScissor(scissorRect);
      gl.clearColor(0, 0, 0, 0);
      clearDefaultColor();
      setBlend('alpha');
      return info;
    };

    const beforePass = (scissorRect = null) => {
      if (!gl || (typeof gl.isContextLost === 'function' && gl.isContextLost())) return;
      bindDefaultFramebuffer();
      blendMode = '';
      setBlend('alpha');
      applyScissor(scissorRect);
    };

    const endFrame = () => {
      if (!gl || (typeof gl.isContextLost === 'function' && gl.isContextLost())) return;
      if (scissorActive) {
        gl.disable(gl.SCISSOR_TEST);
        scissorActive = false;
      }
    };

    const hide = () => {
      if (!canvas) return;
      if (gl && !(typeof gl.isContextLost === 'function' && gl.isContextLost())) {
        try {
          applyScissor(null);
          bindDefaultFramebuffer();
          gl.clearColor(0, 0, 0, 0);
          clearDefaultColor();
        } catch { /* ignore */ }
      }
      if (canvasVisible) {
        canvas.style.opacity = '0';
        canvas.style.visibility = 'hidden';
        canvasVisible = false;
      }
    };

    const shrink = () => {
      if (!canvas || !canvas.isConnected || canvasVisible) return;
      if (canvas.width > 1 || canvas.height > 1) {
        canvas.width = 1;
        canvas.height = 1;
        viewportW = 0;
        viewportH = 0;
      }
    };

    const resize = () => {
      if (!canvas || !canvas.isConnected) return;
      ensureGL(canvasVisible);
    };

    const getTargetShaderPairs = (ownerId) => {
      const spec = shaderSpecs.get(ownerId);
      if (!spec || typeof spec !== 'object') return [];
      const pairs = [];
      for (const [name, rawSpec] of Object.entries(spec)) {
        const pair = parseShaderPair(rawSpec, layer);
        if (pair) pairs.push([name, pair]);
      }
      return pairs;
    };

    const prewarmStep = (ownerId, maxSubmit = 2) => {
      if (!ownerId || globalDead || !document.body) return 'done';
      const pairs = getTargetShaderPairs(ownerId);
      if (pairs.length === 0) return 'done';
      const info = ensureGL(false);
      if (!info) return 'skip';

      let rec = compiledPrograms.get(ownerId);
      if (!rec || rec.version !== info.version) {
        rec = { version: info.version, progs: Object.create(null) };
        compiledPrograms.set(ownerId, rec);
      }
      let pend = pendingLinks.get(ownerId);
      if (pend && pend.version !== info.version) {
        pendingLinks.delete(ownerId);
        pend = null;
      }
      if (!pend) {
        pend = { version: info.version, entries: new Map() };
        pendingLinks.set(ownerId, pend);
      }

      // 1. 先收割已在后台编译完成的 Program（不阻塞主线程）
      if (pend.entries.size > 0) {
        for (const [name, entry] of [...pend.entries.entries()]) {
          if (parallelExt) {
            let ready = false;
            try { ready = Boolean(info.gl.getProgramParameter(entry.program, parallelExt.COMPLETION_STATUS_KHR)); } catch { ready = true; }
            if (!ready) continue;
          }
          pend.entries.delete(name);
          try {
            const prog = finalizeProgramEntry(info.gl, entry);
            rec.progs[name] = prog;
            own(ownerId, prog);
          } catch (err) {
            console.warn(`[fx-engine:webgl2:${layer}] Prewarm shader "${ownerId}.${name}" failed:`, err);
          }
        }
      }

      // 2. 分片提交尚未编译的 Program（交给驱动后台并行编译线程）
      const submitBudget = parallelExt ? maxSubmit : 1;
      let submitted = 0;
      let remaining = 0;
      for (let i = 0; i < pairs.length; i++) {
        const [name, pair] = pairs[i];
        if (rec.progs[name] || pend.entries.has(name)) continue;
        if (submitted < submitBudget) {
          pend.entries.set(name, submitProgramLink(info.gl, name, pair.vsSrc, pair.fsSrc));
          submitted += 1;
        } else {
          remaining += 1;
        }
      }

      if (pend.entries.size === 0 && remaining === 0) {
        pendingLinks.delete(ownerId);
        return 'done';
      }
      return 'pending';
    };

    const getPrograms = (ownerId) => {
      if (!ownerId) return null;
      const pairs = getTargetShaderPairs(ownerId);
      if (pairs.length === 0) return null;
      const info = ensureGL(false);
      if (!info) return null;

      let rec = compiledPrograms.get(ownerId);
      if (!rec || rec.version !== info.version) {
        rec = { version: info.version, progs: Object.create(null) };
        compiledPrograms.set(ownerId, rec);
      }
      let pend = pendingLinks.get(ownerId);
      if (pend && pend.version !== info.version) {
        pendingLinks.delete(ownerId);
        pend = null;
      }

      // 若全部已预编译命中，直接 0ms 返回
      let allReady = true;
      for (let i = 0; i < pairs.length; i++) {
        if (!rec.progs[pairs[i][0]]) { allReady = false; break; }
      }
      if (allReady) {
        if (pend && pend.entries.size === 0) pendingLinks.delete(ownerId);
        return rec.progs;
      }

      // 复用正在后台编译的 pendingLinks，仅补交缺失的 Program
      const toFinalize = [];
      for (let i = 0; i < pairs.length; i++) {
        const [name, pair] = pairs[i];
        if (rec.progs[name]) continue;
        if (pend && pend.entries.has(name)) {
          toFinalize.push(pend.entries.get(name));
          pend.entries.delete(name);
        } else {
          toFinalize.push(submitProgramLink(info.gl, name, pair.vsSrc, pair.fsSrc));
        }
      }
      if (pend && pend.entries.size === 0) pendingLinks.delete(ownerId);

      try {
        for (let i = 0; i < toFinalize.length; i++) {
          const item = toFinalize[i];
          const prog = finalizeProgramEntry(info.gl, item);
          rec.progs[item.name] = prog;
          own(ownerId, prog);
        }
      } catch (err) {
        for (const item of toFinalize) {
          if (rec.progs[item.name]) continue;
          try { info.gl.deleteShader(item.vs); } catch { /* ignore */ }
          try { info.gl.deleteShader(item.fs); } catch { /* ignore */ }
          try { info.gl.deleteProgram(item.program); } catch { /* ignore */ }
        }
        throw err;
      }
      return rec.progs;
    };

    const getImageTexture = (url, bitmap, opts = {}) => {
      if (!url || !bitmap) return null;
      const info = ensureGL(false);
      if (!info) return null;
      const cacheKey = `${url}|n=${opts.nearest ? 1 : 0}|f=${opts.flipY ? 1 : 0}|p=${opts.premultiplyAlpha === false ? 0 : 1}`;
      const existing = imageTextures.get(cacheKey);
      if (existing && existing.version === info.version) return existing.tex;
      const tex = glUtils.createTextureFromBitmap(info.gl, bitmap, opts);
      if (!tex) return null;
      imageTextures.set(cacheKey, { version: info.version, url, tex });
      return tex;
    };

    const invalidateTextures = (urls) => {
      if (!Array.isArray(urls) || urls.length === 0) {
        for (const rec of imageTextures.values()) deleteResource(rec.tex);
        imageTextures.clear();
        return;
      }
      const set = new Set(urls);
      for (const [key, rec] of [...imageTextures.entries()]) {
        if (set.has(rec.url)) {
          deleteResource(rec.tex);
          imageTextures.delete(key);
        }
      }
    };

    return {
      engine: 'webgl2',
      layer,
      ensureGL,
      beginFrame,
      beforePass,
      endFrame,
      hide,
      shrink,
      resize,
      own,
      releaseOwner,
      prewarmStep,
      getPrograms,
      getImageTexture,
      invalidateTextures,
      getContext: () => gl,
      isActive: () => Boolean(canvas && canvas.isConnected && canvasVisible),
      getCanvas: () => (canvas && canvas.isConnected ? canvas : null),
    };
  };

  const behindSlot = createWebGL2Slot('behind');
  const frontSlot = createWebGL2Slot('front');
  const slotFor = (layer) => (layer === 'behind' ? behindSlot : frontSlot);

  if (typeof core.registerSlot === 'function') {
    core.registerSlot('webgl2', 'behind', behindSlot);
    core.registerSlot('webgl2', 'front', frontSlot);
  }

  let prewarmTimer = null;
  let prewarmIdleId = null;

  const isBusyForPrewarm = () => {
    if (behindSlot.isActive() || frontSlot.isActive()) return true;
    if (typeof window.__coopanionTransitionBusy === 'function') {
      try { if (window.__coopanionTransitionBusy()) return true; } catch { /* ignore */ }
    }
    if (core.scheduler && typeof core.scheduler.isRunning === 'function') {
      try { if (core.scheduler.isRunning()) return true; } catch { /* ignore */ }
    }
    return false;
  };

  const runIdlePrewarmSlice = () => {
    prewarmIdleId = null;
    if (globalDead || !core.capabilities || !core.capabilities.webgl2 || shaderSpecs.size === 0) return;
    if (!document.body) {
      scheduleIdlePrewarm(400);
      return;
    }
    if (isBusyForPrewarm()) {
      scheduleIdlePrewarm(280);
      return;
    }
    let hasPending = false;
    let workDone = 0;
    const owners = [...shaderSpecs.keys()];
    for (let i = 0; i < owners.length; i++) {
      const ownerId = owners[i];
      for (const slot of [behindSlot, frontSlot]) {
        const st = slot.prewarmStep(ownerId, 2);
        if (st === 'pending') {
          hasPending = true;
          workDone += 1;
          if (workDone >= 2) break;
        }
      }
      if (workDone >= 2) break;
    }
    if (hasPending) {
      scheduleIdlePrewarm(45);
    }
  };

  function scheduleIdlePrewarm(delayMs = 500) {
    if (globalDead || !core.capabilities || !core.capabilities.webgl2 || shaderSpecs.size === 0) return;
    if (prewarmTimer || prewarmIdleId) return;
    prewarmTimer = setTimeout(() => {
      prewarmTimer = null;
      if (typeof window.requestIdleCallback === 'function') {
        prewarmIdleId = window.requestIdleCallback(() => runIdlePrewarmSlice(), { timeout: 600 });
      } else {
        runIdlePrewarmSlice();
      }
    }, Math.max(0, delayMs));
  }

  const registerShaders = (ownerId, shaderMap) => {
    if (!ownerId || !shaderMap || typeof shaderMap !== 'object') return;
    behindSlot.releaseOwner(ownerId);
    frontSlot.releaseOwner(ownerId);
    shaderSpecs.set(ownerId, shaderMap);
    scheduleIdlePrewarm(450);
  };

  core.registerEngine('webgl2', {
    isSupported: () => !globalDead && Boolean(core.capabilities.webgl2),
    getSlot: slotFor,
    utils: glUtils,
    registerShaders,
    prewarmAll: () => scheduleIdlePrewarm(0),
    getPrograms: (ownerId, layer = 'front') => slotFor(layer).getPrograms(ownerId),
    own: (ownerId, res, layer = 'front') => slotFor(layer).own(ownerId, res),
    releaseOwner: (ownerId) => {
      shaderSpecs.delete(ownerId);
      behindSlot.releaseOwner(ownerId);
      frontSlot.releaseOwner(ownerId);
    },
    getImageTexture: (url, bitmap, opts = {}, layer = 'front') => slotFor(layer).getImageTexture(url, bitmap, opts),
    invalidateTextures: (urls) => {
      behindSlot.invalidateTextures(urls);
      frontSlot.invalidateTextures(urls);
    },
    stopAll: () => {
      behindSlot.hide();
      frontSlot.hide();
    },
    getContext: (layer = 'front') => slotFor(layer).getContext(),
    isActive: () => behindSlot.isActive() || frontSlot.isActive(),
    getCanvas: (layer = 'front') => slotFor(layer).getCanvas(),
  });
})();
