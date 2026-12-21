/* FX Lab 插件自带特效：常驻光环场景（用于验证 upsertScene / patchScene / removeScene） */
(() => {
  if (typeof window.__coopanionRegisterEffect !== 'function') return;

  window.__coopanionRegisterEffect({
    id: 'lab_ambient_halo',
    renderer: '2d',
    layer: 'behind',
    play(c) {
      const params = c.params || {};
      const color = typeof params.color === 'string' ? params.color : '#a78bfa';
      const dur = Number(c.durationMs) > 0 ? Number(c.durationMs) : 6000;
      return c.animate(dur, (p) => {
        const ctx = c.ctx;
        if (!ctx) return;
        const x = c.pos ? c.pos.xPx : (c.w || 800) * 0.5;
        const y = c.pos ? c.pos.yPx : (c.h || 600) * 0.7;
        const pulse = 0.85 + 0.15 * Math.sin(p * Math.PI * 8);
        const r = 68 * pulse;
        ctx.save();
        const g = ctx.createRadialGradient(x, y, 8, x, y, r);
        g.addColorStop(0, 'rgba(255,255,255,0.22)');
        g.addColorStop(0.5, color);
        g.addColorStop(1, 'rgba(167,139,250,0)');
        ctx.globalAlpha = 0.55;
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      });
    },
  });
})();
