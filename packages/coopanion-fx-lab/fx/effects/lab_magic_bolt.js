/* FX Lab 插件自带特效：跨屏魔法弹道（标准 window.__coopanionRegisterEffect 注册，走 Canvas2D 槽位） */
(() => {
  if (typeof window.__coopanionRegisterEffect !== 'function') return;

  window.__coopanionRegisterEffect({
    id: 'lab_magic_bolt',
    renderer: '2d',
    layer: 'front',
    play(c) {
      const params = c.params || {};
      const dur = Math.max(200, Math.min(3000, Number(c.durationMs) || 420));
      const W = c.w || window.innerWidth || 1;
      const H = c.h || window.innerHeight || 1;
      const x0 = (typeof params.fromX === 'number' ? params.fromX : 0.5) * W;
      const y0 = (typeof params.fromY === 'number' ? params.fromY : 0.6) * H;
      const x1 = (typeof params.toX === 'number' ? params.toX : 1.03) * W;
      const y1 = (typeof params.toY === 'number' ? params.toY : 0.6) * H;
      const arcPx = Number(params.arcPx) || 0;
      const color = typeof params.color === 'string' ? params.color : '#38bdf8';
      const edgeRipple = params.edgeRipple || '';
      const trail = [];

      return c.animate(dur, (p) => {
        const ctx = c.ctx;
        if (!ctx) return;
        const cx = x0 + (x1 - x0) * p;
        const cy = y0 + (y1 - y0) * p - Math.sin(p * Math.PI) * arcPx;
        trail.push({ x: cx, y: cy });
        if (trail.length > 16) trail.shift();

        const showLeft = edgeRipple === 'left' && p < 0.35;
        const showRight = edgeRipple === 'right' && p > 0.65;
        if (showLeft || showRight) {
          const edgeX = showLeft ? 4 : W - 4;
          const edgeY = showLeft ? y0 : y1;
          const rp = Math.max(0, Math.min(1, showLeft ? p / 0.35 : (p - 0.65) / 0.35));
          ctx.save();
          ctx.strokeStyle = color;
          ctx.globalAlpha = Math.max(0, 1 - rp) * 0.85;
          ctx.lineWidth = 3;
          ctx.beginPath();
          ctx.arc(edgeX, edgeY, 12 + rp * 50, 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
        }

        ctx.save();
        for (let i = 1; i < trail.length; i++) {
          const k = i / trail.length;
          ctx.strokeStyle = color;
          ctx.globalAlpha = k * 0.72 * (1 - p * 0.2);
          ctx.lineWidth = 2 + k * 9;
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(trail[i - 1].x, trail[i - 1].y);
          ctx.lineTo(trail[i].x, trail[i].y);
          ctx.stroke();
        }
        ctx.globalAlpha = 1;
        const g = ctx.createRadialGradient(cx, cy, 1, cx, cy, 22);
        g.addColorStop(0, '#ffffff');
        g.addColorStop(0.35, color);
        g.addColorStop(1, 'rgba(56,189,248,0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(cx, cy, 22, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      });
    },
  });
})();
