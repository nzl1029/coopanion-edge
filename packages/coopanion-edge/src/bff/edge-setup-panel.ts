/**
 * 本机边缘连接设置（`world:edge-setup`）的 Cortico 原生 WebUI 面板包。
 * 由 EdgeBffServer 在 `/assets/edge-local/edge-setup/webui.{js,css}` 本地直出，
 * 因此即使远端 Core 离线，也能在设置窗口侧栏里正常使用。
 */

export const EDGE_SETUP_PANEL_CSS = `
.es-panel {
  font-family: var(--sans, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif);
  color: var(--ink, #1b1a1e);
  display: flex;
  flex-direction: column;
  gap: 16px;
  padding: 4px 2px 12px;
}

.es-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.es-header-title {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.es-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--ink, #1b1a1e);
  letter-spacing: -0.01em;
}

.es-subtitle {
  margin: 0;
  font-size: 12.5px;
  color: var(--ink-dim, #8b8b8f);
}

.es-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.es-stats {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(155px, 1fr));
  gap: 10px;
}

.es-stat-card {
  background: var(--sheet, #fbfbfb);
  border: 1px solid var(--line, #e3e4e3);
  border-radius: var(--radius-md, 10px);
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  transition: border-color 140ms ease;
}

.es-stat-card:hover {
  border-color: var(--line-2, #d0d2d0);
}

.es-stat-label {
  font-size: 12px;
  color: var(--ink-dim, #8b8b8f);
  display: flex;
  align-items: center;
  gap: 6px;
}

.es-stat-value {
  font-size: 18px;
  font-weight: 600;
  color: var(--ink, #1b1a1e);
  font-variant-numeric: tabular-nums;
  line-height: 1.3;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.es-stat-hint {
  font-size: 11.5px;
  color: var(--ink-soft, #5c5c60);
  font-family: var(--mono, ui-monospace, Consolas, monospace);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.es-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  display: inline-block;
  flex-shrink: 0;
  background: var(--ink-dim, #9ca3af);
}

.es-dot--online { background: var(--ok, #16a34a); box-shadow: 0 0 0 3px color-mix(in srgb, var(--ok, #16a34a) 18%, transparent); }
.es-dot--warn { background: var(--warn, #d97706); }
.es-dot--off { background: var(--ink-dim, #9ca3af); }

.es-section {
  background: var(--sheet, #fbfbfb);
  border: 1px solid var(--line, #e3e4e3);
  border-radius: var(--radius-md, 10px);
  overflow: hidden;
}

.es-lan-list {
  display: flex;
  flex-direction: column;
}

.es-lan-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 14px;
  border-top: 1px solid var(--line, #e3e4e3);
  flex-wrap: wrap;
}

.es-lan-row:first-child {
  border-top: none;
}

.es-lan-main {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.es-lan-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--ink, #1b1a1e);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.es-lan-id {
  font-size: 11.5px;
  color: var(--ink-dim, #8b8b8f);
  font-family: var(--mono, ui-monospace, Consolas, monospace);
}

.es-lan-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12px;
  color: var(--ink-soft, #5c5c60);
  font-family: var(--mono, ui-monospace, Consolas, monospace);
}

.es-lan-tag {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 999px;
  border: 1px solid var(--line, #e3e4e3);
  background: var(--bg, #ffffff);
  color: var(--ink-soft, #5c5c60);
  font-family: var(--sans, -apple-system, "Segoe UI", "PingFang SC", sans-serif);
}

.es-lan-empty {
  padding: 14px;
  font-size: 12.5px;
  color: var(--ink-dim, #8b8b8f);
}

.es-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 11px 14px;
  border-bottom: 1px solid var(--line, #e3e4e3);
  background: var(--sheet-2, #f2f3f2);
}

.es-section-title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--ink, #1b1a1e);
  display: flex;
  align-items: center;
  gap: 8px;
}

.es-form-body {
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.es-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 12px 14px;
}

.es-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.es-field--full {
  grid-column: 1 / -1;
}

.es-label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.es-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--ink-soft, #5c5c60);
}

.es-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  background: var(--sheet-2, #f2f3f2);
  color: var(--ink-soft, #5c5c60);
  border: 1px solid var(--line, #e3e4e3);
}

.es-badge--ok {
  background: color-mix(in srgb, var(--ok, #16a34a) 12%, transparent);
  color: var(--ok, #15803d);
  border-color: color-mix(in srgb, var(--ok, #16a34a) 28%, transparent);
}

.es-badge--warn {
  background: color-mix(in srgb, var(--warn, #d97706) 14%, transparent);
  color: var(--warn, #b45309);
  border-color: color-mix(in srgb, var(--warn, #d97706) 32%, transparent);
}

.es-input-group {
  display: flex;
  align-items: stretch;
  gap: 6px;
}

.es-input,
.es-select {
  width: 100%;
  box-sizing: border-box;
  padding: 7px 10px;
  font-size: 13px;
  font-family: var(--sans, inherit);
  color: var(--ink, #1b1a1e);
  background: var(--bg, #ffffff);
  border: 1px solid var(--line, #d8dad8);
  border-radius: var(--radius-sm, 7px);
  outline: none;
  transition: border-color 140ms ease, box-shadow 140ms ease;
}

.es-input--mono {
  font-family: var(--mono, ui-monospace, Consolas, monospace);
  font-size: 12.5px;
}

.es-input:focus,
.es-select:focus {
  border-color: var(--accent, #2563eb);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent, #2563eb) 18%, transparent);
}

.es-hint {
  font-size: 11.5px;
  color: var(--ink-dim, #8b8b8f);
  line-height: 1.4;
}

.es-details {
  border: 1px solid var(--line, #e3e4e3);
  border-radius: var(--radius-sm, 8px);
  background: var(--bg, transparent);
}

.es-details > summary {
  cursor: pointer;
  padding: 9px 12px;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--ink-soft, #5c5c60);
  user-select: none;
  list-style: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.es-details > summary::after {
  content: '▸';
  font-size: 11px;
  color: var(--ink-dim, #8b8b8f);
  transition: transform 140ms ease;
}

.es-details[open] > summary::after {
  transform: rotate(90deg);
}

.es-details-body {
  padding: 10px 12px 12px;
  border-top: 1px solid var(--line, #e3e4e3);
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 12px;
}

.es-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 7px 13px;
  font-size: 12.5px;
  font-weight: 500;
  font-family: inherit;
  color: var(--ink, #1b1a1e);
  background: var(--bg, #ffffff);
  border: 1px solid var(--line, #d8dad8);
  border-radius: var(--radius-sm, 7px);
  cursor: pointer;
  white-space: nowrap;
  transition: background 120ms ease, border-color 120ms ease, opacity 120ms ease;
}

.es-btn:hover:not(:disabled) {
  background: var(--sheet-2, #f2f3f2);
  border-color: var(--line-2, #c4c6c4);
}

.es-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.es-btn--sm {
  padding: 5px 10px;
  font-size: 12px;
}

.es-btn--primary {
  background: var(--accent, #2563eb);
  border-color: var(--accent, #2563eb);
  color: #ffffff;
}

.es-btn--primary:hover:not(:disabled) {
  background: color-mix(in srgb, var(--accent, #2563eb) 88%, #000000);
  border-color: color-mix(in srgb, var(--accent, #2563eb) 88%, #000000);
}

.es-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding-top: 4px;
}

.es-banner {
  padding: 9px 12px;
  border-radius: var(--radius-sm, 8px);
  font-size: 12.5px;
  border: 1px solid var(--line, #e3e4e3);
  background: var(--sheet-2, #f2f3f2);
}

.es-banner--ok {
  background: color-mix(in srgb, var(--ok, #16a34a) 10%, transparent);
  border-color: color-mix(in srgb, var(--ok, #16a34a) 30%, transparent);
  color: var(--ok, #15803d);
}

.es-banner--err {
  background: color-mix(in srgb, var(--err, #dc2626) 10%, transparent);
  border-color: color-mix(in srgb, var(--err, #dc2626) 30%, transparent);
  color: var(--err, #b91c1c);
}

.es-banner--warn {
  background: color-mix(in srgb, var(--warn, #d97706) 10%, transparent);
  border-color: color-mix(in srgb, var(--warn, #d97706) 32%, transparent);
  color: var(--warn, #b45309);
}

.es-log-viewer {
  margin: 0;
  padding: 12px 14px;
  max-height: 240px;
  overflow: auto;
  font-family: var(--mono, ui-monospace, Consolas, monospace);
  font-size: 11.5px;
  line-height: 1.55;
  color: var(--ink-soft, #4b5563);
  background: var(--bg, #ffffff);
  white-space: pre-wrap;
  word-break: break-all;
}

/* ---------- 高级设置：三档分级胶囊特效滑块（关 / 2D / WebGL） ---------- */
.es-adv-item {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.es-fx-slider {
  --fx-pos: 1;
  --fx-h: 36px;
  --fx-knob: 32px;
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px 18px 14px;
  border-radius: 14px;
  border: 1px solid var(--line, #e3e4e3);
  background: var(--bg, #ffffff);
  user-select: none;
  -webkit-user-select: none;
  transition: border-color 260ms ease, box-shadow 300ms ease, background 260ms ease;
}

.es-fx-slider[data-tier="1"] {
  border-color: rgba(56, 189, 248, 0.45);
  box-shadow: 0 6px 24px -10px rgba(14, 165, 233, 0.36);
}

.es-fx-slider[data-tier="2"] {
  border-color: rgba(139, 92, 246, 0.56);
  box-shadow: 0 8px 30px -10px rgba(124, 58, 237, 0.48), 0 0 0 1px rgba(192, 132, 252, 0.16);
}

.es-fx-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.es-fx-head-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--ink, #1b1a1e);
  letter-spacing: -0.01em;
}

.es-fx-head-tier {
  font-size: 14px;
  font-weight: 700;
  letter-spacing: 0.01em;
  color: var(--ink-dim, #71717a);
  transition: color 220ms ease, text-shadow 240ms ease;
}

.es-fx-slider[data-tier="1"] .es-fx-head-tier {
  color: #0ea5e9;
  text-shadow: 0 0 12px rgba(14, 165, 233, 0.25);
}

.es-fx-slider[data-tier="2"] .es-fx-head-tier {
  color: #38bdf8;
  text-shadow: 0 0 14px rgba(56, 189, 248, 0.42);
}

.es-fx-track-wrap {
  position: relative;
  height: var(--fx-h);
  display: flex;
  align-items: center;
  cursor: grab;
  touch-action: none;
  outline: none;
  border-radius: 999px;
}

.es-fx-track-wrap:focus-visible {
  box-shadow: 0 0 0 3px rgba(129, 140, 248, 0.42);
}

.es-fx-slider[data-dragging="1"] .es-fx-track-wrap {
  cursor: grabbing;
}

.es-fx-track {
  position: relative;
  width: 100%;
  height: var(--fx-h);
  border-radius: 999px;
  background: linear-gradient(180deg, #171928 0%, #22263c 100%);
  border: 1px solid rgba(148, 163, 184, 0.24);
  box-shadow: inset 0 2px 6px rgba(0, 0, 0, 0.42);
  overflow: hidden;
  transition: border-color 260ms ease, box-shadow 300ms ease;
}

.es-fx-slider[data-tier="1"] .es-fx-track {
  border-color: rgba(56, 189, 248, 0.48);
  box-shadow: inset 0 2px 6px rgba(0, 0, 0, 0.32), 0 0 18px -4px rgba(56, 189, 248, 0.48);
}

.es-fx-slider[data-tier="2"] .es-fx-track {
  border-color: rgba(192, 132, 252, 0.62);
  box-shadow: inset 0 2px 6px rgba(0, 0, 0, 0.26), 0 0 26px -3px rgba(168, 85, 247, 0.68);
}

.es-fx-fill {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: calc(var(--fx-h) + var(--fx-pos) * (100% - var(--fx-h)));
  border-radius: 999px;
  background: linear-gradient(90deg, #475569 0%, #64748b 100%);
  overflow: hidden;
  transition: width 280ms cubic-bezier(0.22, 1, 0.36, 1), background 280ms ease, box-shadow 280ms ease;
}

.es-fx-slider[data-dragging="1"] .es-fx-fill,
.es-fx-slider[data-dragging="1"] .es-fx-stars,
.es-fx-slider[data-dragging="1"] .es-fx-thumb {
  transition: background 220ms ease, box-shadow 220ms ease, opacity 220ms ease, transform 120ms ease;
}

.es-fx-slider[data-tier="1"] .es-fx-fill {
  background: linear-gradient(90deg, #2b4c8c 0%, #0284c7 52%, #38bdf8 100%);
  box-shadow: 0 0 18px rgba(56, 189, 248, 0.42);
}

.es-fx-slider[data-tier="2"] .es-fx-fill {
  background: linear-gradient(90deg, #5c5082 0%, #6f42d6 26%, #934af6 58%, #bc62fa 82%, #e59dff 100%);
  background-size: 160% 100%;
  animation: es-fx-aurora 5.5s ease-in-out infinite alternate;
  box-shadow: 0 0 24px rgba(168, 85, 247, 0.62);
}

.es-fx-fill::after {
  content: "";
  position: absolute;
  inset: 0;
  border-radius: inherit;
  background: linear-gradient(110deg, transparent 22%, rgba(255, 255, 255, 0.24) 48%, transparent 74%);
  transform: translateX(-120%);
  opacity: 0;
  pointer-events: none;
}

.es-fx-slider[data-tier="2"] .es-fx-fill::after {
  opacity: 1;
  animation: es-fx-shimmer 3.8s ease-in-out infinite;
}

.es-fx-stars {
  position: absolute;
  inset: 0;
  pointer-events: none;
  opacity: 0;
  overflow: hidden;
  clip-path: inset(0 calc((1 - var(--fx-pos)) * (100% - var(--fx-h))) 0 0 round 999px);
  transition: clip-path 280ms cubic-bezier(0.22, 1, 0.36, 1), opacity 280ms ease;
}

.es-fx-slider[data-tier="1"] .es-fx-stars {
  opacity: 0.62;
}

.es-fx-slider[data-tier="2"] .es-fx-stars {
  opacity: 1;
}

.es-fx-star-belt {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: 200%;
  will-change: transform;
  pointer-events: none;
}

.es-fx-star-belt--far {
  animation: es-fx-star-flow 18s linear infinite;
}

.es-fx-star-belt--near {
  opacity: 0;
  transition: opacity 280ms ease;
  animation: es-fx-star-flow 10.5s linear infinite;
}

.es-fx-slider[data-tier="2"] .es-fx-star-belt--near {
  opacity: 1;
}

.es-fx-slider[data-tier="0"] .es-fx-star-belt {
  animation: none;
}

.es-fx-star {
  position: absolute;
  border-radius: 50%;
  background: #ffffff;
  box-shadow: 0 0 6px 1px rgba(255, 255, 255, 0.92), 0 0 12px rgba(233, 213, 255, 0.65);
  animation: es-fx-twinkle var(--s-dur, 2.8s) ease-in-out var(--s-delay, 0s) infinite alternate;
}

.es-fx-slider[data-tier="0"] .es-fx-star {
  animation: none;
  opacity: 0;
}

.es-fx-slider[data-tier="1"] .es-fx-star-belt--near,
.es-fx-slider[data-tier="1"] .es-fx-star-belt--near .es-fx-star {
  animation: none;
}

.es-fx-stops {
  position: absolute;
  inset: 0;
  pointer-events: none;
}

.es-fx-stop {
  position: absolute;
  top: 50%;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  transform: translate(-50%, -50%);
  background: rgba(255, 255, 255, 0.22);
  transition: opacity 200ms ease;
}

.es-fx-stop--0 { left: calc(var(--fx-h) * 0.5); }
.es-fx-stop--1 { left: 50%; }
.es-fx-stop--2 { left: calc(100% - var(--fx-h) * 0.5); }

.es-fx-thumb {
  position: absolute;
  top: 50%;
  left: calc(var(--fx-h) * 0.5 + var(--fx-pos) * (100% - var(--fx-h)));
  width: var(--fx-knob);
  height: var(--fx-knob);
  border-radius: 50%;
  transform: translate(-50%, -50%);
  background: radial-gradient(circle at 35% 30%, #ffffff 0%, #f8fafc 74%, #e2e8f0 100%);
  box-shadow: 0 2px 8px rgba(15, 23, 42, 0.34), 0 0 0 1px rgba(255, 255, 255, 0.75);
  pointer-events: none;
  transition: left 280ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 260ms ease, transform 160ms ease;
}

.es-fx-slider[data-tier="1"] .es-fx-thumb {
  box-shadow: 0 2px 10px rgba(15, 23, 42, 0.32), 0 0 14px rgba(186, 230, 253, 0.72);
}

.es-fx-slider[data-tier="2"] .es-fx-thumb {
  background: #ffffff;
  box-shadow: 0 2px 12px rgba(15, 23, 42, 0.3), 0 0 18px rgba(255, 255, 255, 0.82), 0 0 26px rgba(216, 180, 254, 0.55);
}

.es-fx-slider[data-dragging="1"] .es-fx-thumb {
  transform: translate(-50%, -50%) scale(1.06);
}

.es-fx-labels {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  align-items: center;
  gap: 6px;
}

.es-fx-label-btn {
  appearance: none;
  background: transparent;
  border: 0;
  padding: 2px 4px;
  font-size: 12px;
  font-weight: 500;
  color: var(--ink-dim, #71717a);
  cursor: pointer;
  border-radius: 6px;
  transition: color 180ms ease, transform 180ms ease;
}

.es-fx-label-btn:first-child { text-align: left; }
.es-fx-label-btn:nth-child(2) { text-align: center; }
.es-fx-label-btn:last-child { text-align: right; }

.es-fx-label-btn:hover { color: var(--ink, #1b1a1e); }

.es-fx-label-btn--active {
  font-weight: 600;
  color: var(--ink, #1b1a1e);
}

.es-fx-slider[data-tier="1"] .es-fx-label-btn--active { color: #0ea5e9; }
.es-fx-slider[data-tier="2"] .es-fx-label-btn--active { color: #8b5cf6; }

.es-fx-detail {
  font-size: 12px;
  color: var(--ink-soft, #5c5c60);
  padding: 8px 10px;
  border-radius: var(--radius-sm, 7px);
  background: var(--sheet-2, #f2f3f2);
  border: 1px solid var(--line, #e3e4e3);
  line-height: 1.5;
}

.es-adv-toggle-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 12px 14px;
  border-radius: 12px;
  border: 1px solid var(--line, #e3e4e3);
  background: var(--bg, #ffffff);
  transition: opacity 200ms ease, border-color 220ms ease;
}

.es-adv-toggle-row[data-disabled="1"] {
  opacity: 0.52;
}

.es-adv-toggle-meta {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.es-adv-toggle-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--ink, #1b1a1e);
}

.es-adv-toggle-desc {
  font-size: 12px;
  color: var(--ink-dim, #71717a);
  line-height: 1.45;
}

.es-switch {
  position: relative;
  flex: 0 0 auto;
  width: 48px;
  height: 28px;
  padding: 0;
  border-radius: 999px;
  border: 1px solid rgba(148, 163, 184, 0.34);
  background: linear-gradient(180deg, #1d2033 0%, #2a2e47 100%);
  cursor: pointer;
  transition: background 240ms ease, border-color 240ms ease, box-shadow 260ms ease;
}

.es-switch[aria-checked="true"] {
  border-color: rgba(192, 132, 252, 0.65);
  background: linear-gradient(90deg, #6366f1 0%, #9333ea 58%, #d946ef 100%);
  box-shadow: 0 0 16px -2px rgba(168, 85, 247, 0.62);
}

.es-switch:disabled {
  cursor: not-allowed;
}

.es-switch:focus-visible {
  outline: none;
  box-shadow: 0 0 0 3px rgba(129, 140, 248, 0.42);
}

.es-switch-knob {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  background: #ffffff;
  box-shadow: 0 1px 4px rgba(15, 23, 42, 0.35);
  transition: transform 240ms cubic-bezier(0.22, 1, 0.36, 1);
  pointer-events: none;
}

.es-switch[aria-checked="true"] .es-switch-knob {
  transform: translateX(20px);
}

@keyframes es-fx-aurora {
  0% { background-position: 0% 50%; }
  100% { background-position: 100% 50%; }
}

.es-tofu-panel {
  margin-top: 10px;
  padding: 10px 12px;
  border-radius: 12px;
  border: 1px solid rgba(245, 158, 11, 0.38);
  background: rgba(245, 158, 11, 0.08);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.es-tofu-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12.5px;
  font-weight: 600;
  color: #b45309;
}

.es-tofu-item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 9px;
  background: rgba(255, 255, 255, 0.65);
  border: 1px solid rgba(148, 163, 184, 0.24);
}

.es-tofu-meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.es-tofu-name {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink, #1b1a1e);
  word-break: break-all;
}

.es-tofu-sub {
  font-size: 11px;
  color: var(--ink-dim, #71717a);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}

.es-tofu-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.es-tofu-btn {
  padding: 4px 10px;
  font-size: 12px;
  border-radius: 7px;
  border: 1px solid rgba(148, 163, 184, 0.35);
  background: #ffffff;
  color: #1e293b;
  cursor: pointer;
}

.es-tofu-btn--primary {
  background: #4f46e5;
  border-color: #4f46e5;
  color: #ffffff;
}

.es-tofu-btn--danger {
  color: #dc2626;
  border-color: rgba(220, 38, 38, 0.32);
}

@keyframes es-fx-shimmer {
  0%, 35% { transform: translateX(-120%); }
  100% { transform: translateX(140%); }
}

@keyframes es-fx-star-flow {
  0% { transform: translate3d(-50%, 0, 0); }
  100% { transform: translate3d(0%, 0, 0); }
}

@keyframes es-fx-twinkle {
  0% { opacity: 0.28; transform: translate(-50%, calc(-50% - var(--s-bob, 2px))) scale(0.76); }
  100% { opacity: 1; transform: translate(-50%, calc(-50% + var(--s-bob, 2px))) scale(1.18); }
}

@media (prefers-reduced-motion: reduce) {
  .es-fx-slider[data-tier="2"] .es-fx-fill,
  .es-fx-slider[data-tier="2"] .es-fx-fill::after,
  .es-fx-star-belt,
  .es-fx-star {
    animation: none;
  }
}
`;

export const EDGE_SETUP_PANEL_JS = `
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function shortId(id) {
  if (!id || id.length <= 18) return id || '—';
  return id.slice(0, 10) + '…' + id.slice(-6);
}

function formatDuration(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return sec < 5 ? '刚刚' : sec + ' 秒';
  const min = Math.floor(sec / 60);
  if (min < 60) return min + ' 分钟';
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? hr + ' 小时 ' + remMin + ' 分' : hr + ' 小时';
}

function makeStatCard(label, value, opts) {
  const card = el('div', 'es-stat-card');
  const lbl = el('div', 'es-stat-label');
  if (opts && opts.dot) lbl.append(el('span', 'es-dot es-dot--' + opts.dot));
  lbl.append(el('span', undefined, label));
  const val = el('div', 'es-stat-value', value);
  card.append(lbl, val);
  if (opts && opts.hint) card.append(el('div', 'es-stat-hint', opts.hint));
  return card;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

const connectionPanel = {
  mount(ctx) {
    let notice = null;
    let saving = false;

    const render = async () => {
      try {
        const data = await ctx.invoke('state');
        const setup = data.setup || {};
        const diag = data.diag || {};
        const lan = data.lan || { enabled: false, localEndpoints: [], peers: [] };
        const lanPeers = Array.isArray(lan.peers) ? lan.peers : [];
        const lanLocalEndpoints = Array.isArray(lan.localEndpoints) ? lan.localEndpoints : [];
        const remoteAuth = data.remoteAuth || {};
        const logs = Array.isArray(data.logs) ? data.logs : [];

        ctx.root.replaceChildren();
        const wrap = el('div', 'es-panel');

        // 标题区
        const header = el('div', 'es-header');
        const hTitle = el('div', 'es-header-title');
        hTitle.append(
          el('h3', 'es-title', '远端连接与边缘配置'),
          el('p', 'es-subtitle', '管理本机边缘节点与远端聚合枢纽的连接地址、配对凭证、TLS 校验及扩展安装偏好'),
        );
        const refreshBtn = el('button', 'es-btn es-btn--sm', '刷新状态');
        refreshBtn.type = 'button';
        refreshBtn.addEventListener('click', () => { notice = null; void render(); }, { signal: ctx.signal });
        header.append(hTitle, refreshBtn);
        wrap.append(header);

        // 关键指标
        const wsState = diag.state || 'disconnected';
        const stateLabel = wsState === 'connected' ? '已连接' : wsState === 'connecting' || wsState === 'reconnecting' ? '连接中' : '未连接';
        const stateDot = wsState === 'connected' ? 'online' : wsState === 'connecting' || wsState === 'reconnecting' ? 'warn' : 'off';
        const rttHint = typeof diag.lastRttMs === 'number'
          ? 'Epoch #' + (diag.sessionEpoch || 0) + ' · RTT ' + diag.lastRttMs + ' ms'
          : 'Epoch #' + (diag.sessionEpoch || 0);

        const lanListenHint = lan.enabled
          ? (lanLocalEndpoints.length > 0 ? lanLocalEndpoints[0].ip + ':' + lanLocalEndpoints[0].port : '监听中')
          : '未启用';

        const stats = el('div', 'es-stats');
        stats.append(
          makeStatCard('远端链路状态', stateLabel, { dot: stateDot, hint: rttHint }),
          makeStatCard('LAN 直连', lanPeers.length > 0 ? lanPeers.length + ' 台已连接' : '0 台', {
            dot: lanPeers.length > 0 ? 'online' : 'off',
            hint: lanListenHint,
          }),
          makeStatCard('离线缓冲队列', String(diag.outboxSize || 0) + ' 条', {
            hint: String(diag.outboxBytes || 0) + ' B · WAL 持久化',
          }),
          makeStatCard('本机设备', data.deviceAlias || 'EdgeDevice', {
            hint: shortId(data.deviceId),
          }),
        );
        wrap.append(stats);

        // 局域网直连设备卡片
        const lanSection = el('section', 'es-section');
        const lanHead = el('div', 'es-section-head');
        lanHead.append(el('h4', 'es-section-title', '局域网直连设备 (' + lanPeers.length + ')'));
        const lanActions = el('div', 'es-actions');
        if (lanLocalEndpoints.length > 0) {
          lanActions.append(el('span', 'es-badge', '本机 ' + lanLocalEndpoints.map((e) => e.ip + ':' + e.port).join(' / ')));
        }
        if (lanPeers.length > 0) {
          const pingBtn = el('button', 'es-btn es-btn--sm', '测速');
          pingBtn.type = 'button';
          pingBtn.addEventListener('click', async () => {
            pingBtn.disabled = true;
            pingBtn.textContent = '探测中…';
            try {
              await ctx.invoke('pingLan');
            } finally {
              void render();
            }
          }, { signal: ctx.signal });
          lanActions.append(pingBtn);
        }
        lanHead.append(lanActions);
        lanSection.append(lanHead);

        if (lanPeers.length === 0) {
          lanSection.append(
            el(
              'div',
              'es-lan-empty',
              lan.enabled
                ? '当前无已建立的局域网直连设备（同局域网跨端协同时将自动建立加密长连接并保持复用）'
                : '本机局域网直连监听未启用',
            ),
          );
        } else {
          const list = el('div', 'es-lan-list');
          const nowMs = Date.now();
          for (const peer of lanPeers) {
            const row = el('div', 'es-lan-row');
            const main = el('div', 'es-lan-main');
            main.append(el('span', 'es-dot es-dot--online'));
            const displayName = peer.deviceAlias || shortId(peer.deviceId);
            const nameEl = el('span', 'es-lan-name', displayName);
            nameEl.title = peer.deviceId || '';
            main.append(nameEl);
            if (peer.deviceAlias) {
              main.append(el('span', 'es-lan-id', shortId(peer.deviceId)));
            }
            const meta = el('div', 'es-lan-meta');
            meta.append(
              el('span', undefined, (peer.ip || '?') + ':' + (peer.port || '?')),
              el('span', 'es-lan-tag', peer.direction === 'inbound' ? '入站' : '出站'),
              el('span', undefined, typeof peer.lastRttMs === 'number' ? 'RTT ' + peer.lastRttMs + ' ms' : 'RTT 未测'),
              el('span', undefined, '已连 ' + formatDuration(nowMs - (peer.connectedAt || nowMs))),
            );
            row.append(main, meta);
            list.append(row);
          }
          lanSection.append(list);
        }
        wrap.append(lanSection);

        if (remoteAuth.required && !remoteAuth.authenticated) {
          wrap.append(
            el(
              'div',
              'es-banner es-banner--warn',
              remoteAuth.error || '远端 WebUI 已启用密码保护：请在下方填写「远端 WebUI 访问密码」并点击保存。',
            ),
          );
        }

        if (notice) {
          wrap.append(el('div', 'es-banner ' + (notice.ok ? 'es-banner--ok' : 'es-banner--err'), notice.text));
        }

        // 主表单区
        const formSection = el('section', 'es-section');
        const formHead = el('div', 'es-section-head');
        formHead.append(el('h4', 'es-section-title', '连接与配对参数'));
        formSection.append(formHead);

        const form = el('form', 'es-form-body');
        const grid = el('div', 'es-grid');

        const makeInputField = (labelText, opts) => {
          const field = el('div', 'es-field' + (opts.full ? ' es-field--full' : ''));
          const lblRow = el('div', 'es-label-row');
          lblRow.append(el('label', 'es-label', labelText));
          if (opts.badge) {
            const badgeCls = opts.badgeWarn ? ' es-badge--warn' : opts.badgeOk ? ' es-badge--ok' : '';
            lblRow.append(el('span', 'es-badge' + badgeCls, opts.badge));
          }
          field.append(lblRow);

          const input = el('input', 'es-input' + (opts.mono ? ' es-input--mono' : ''));
          input.type = opts.type || 'text';
          input.value = opts.value || '';
          input.placeholder = opts.placeholder || '';
          input.autocomplete = 'off';

          if (opts.type === 'password') {
            const grp = el('div', 'es-input-group');
            const toggle = el('button', 'es-btn es-btn--sm', '显示');
            toggle.type = 'button';
            toggle.addEventListener('click', () => {
              const show = input.type === 'password';
              input.type = show ? 'text' : 'password';
              toggle.textContent = show ? '隐藏' : '显示';
            }, { signal: ctx.signal });
            grp.append(input, toggle);
            field.append(grp);
          } else if (opts.pickCa) {
            const grp = el('div', 'es-input-group');
            const pickBtn = el('button', 'es-btn es-btn--sm', '浏览…');
            pickBtn.type = 'button';
            pickBtn.addEventListener('click', async () => {
              const picked = await ctx.invoke('pickCa', [input.value]);
              if (picked && typeof picked.path === 'string' && picked.path) {
                input.value = picked.path;
              }
            }, { signal: ctx.signal });
            grp.append(input, pickBtn);
            field.append(grp);
          } else {
            field.append(input);
          }

          if (opts.hint) field.append(el('div', 'es-hint', opts.hint));
          return { field, input };
        };

        const fCore = makeInputField('远端 Core 地址 (HTTP / HTTPS)', {
          value: setup.remoteCoreUrl || '',
          placeholder: 'https://your-server:6185',
          mono: true,
        });
        const fHub = makeInputField('远端 Hub 网关地址 (WS / WSS)', {
          value: setup.hubWsUrl || '',
          placeholder: 'wss://your-server:6185/edge/ws',
          mono: true,
        });
        const fAlias = makeInputField('本机设备别名', {
          value: data.deviceAlias || '',
          placeholder: '例如：办公室台式机 / MacBook',
        });

        // World 安装目标选择
        const fTargetWrap = el('div', 'es-field');
        const targetLblRow = el('div', 'es-label-row');
        targetLblRow.append(el('label', 'es-label', 'World 扩展安装位置偏好'));
        fTargetWrap.append(targetLblRow);
        const fTarget = el('select', 'es-select');
        for (const [val, txt] of [
          ['ask', '每次安装时弹窗询问（推荐）'],
          ['local', '默认安装到本机'],
          ['remote', '默认安装到远端 Core'],
        ]) {
          const opt = el('option', undefined, txt);
          opt.value = val;
          if ((setup.worldInstallTarget || 'ask') === val) opt.selected = true;
          fTarget.append(opt);
        }
        fTargetWrap.append(fTarget);

        const fPair = makeInputField('设备配对令牌 (Pairing Token)', {
          type: 'password',
          value: '',
          placeholder: data.hasPairingToken ? '已保存（留空则保持不变）' : '输入 cpk_... 配对令牌',
          mono: true,
          badge: data.hasPairingToken ? '已加密保存' : '未配置',
          badgeOk: !!data.hasPairingToken,
        });
        const webUiPwdNeedsInput = !!(remoteAuth.required && !remoteAuth.authenticated);
        const fWebUiPwd = makeInputField('远端 WebUI 访问密码 (可选)', {
          type: 'password',
          value: '',
          placeholder: data.hasWebUiPassword ? '已保存（留空则保持不变）' : '远端 WebUI 启用密码时填写',
          badge: webUiPwdNeedsInput
            ? (data.hasWebUiPassword ? '密码错误' : '需要密码')
            : remoteAuth.authenticated
              ? '已登录'
              : data.hasWebUiPassword
                ? '已加密保存'
                : '可选',
          badgeOk: !webUiPwdNeedsInput && !!(remoteAuth.authenticated || data.hasWebUiPassword),
          badgeWarn: webUiPwdNeedsInput,
          hint: '对应远端服务器 WebUI 的登录密码，用于自动换取登录态 Cookie。',
        });

        grid.append(fCore.field, fHub.field, fAlias.field, fTargetWrap, fPair.field, fWebUiPwd.field);
        form.append(grid);

        // 可折叠的 TLS 配置区
        const tlsDetails = el('details', 'es-details');
        if (setup.pinnedSha256 || setup.caPath) tlsDetails.open = true;
        tlsDetails.append(el('summary', undefined, 'TLS 证书校验高级设置（自签证书 / 指纹锁定）'));
        const tlsBody = el('div', 'es-details-body');
        const fPin = makeInputField('证书 SHA-256 指纹 (可选)', {
          value: setup.pinnedSha256 || '',
          placeholder: 'AA:BB:CC:...',
          mono: true,
        });
        const fCa = makeInputField('自定义 CA 证书路径 (可选)', {
          value: setup.caPath || '',
          placeholder: '选择 .pem / .crt 证书文件',
          mono: true,
          pickCa: true,
        });
        tlsBody.append(fPin.field, fCa.field);
        tlsDetails.append(tlsBody);
        form.append(tlsDetails);

        const footer = el('div', 'es-footer');
        footer.append(el('span', 'es-hint', '凭证由 Electron safeStorage 加密保存，保存后立即重连远端网关。'));
        const saveBtn = el('button', 'es-btn es-btn--primary', saving ? '保存中…' : '保存并重新连接');
        saveBtn.type = 'submit';
        saveBtn.disabled = saving;
        footer.append(saveBtn);
        form.append(footer);

        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          if (saving) return;
          saving = true;
          saveBtn.disabled = true;
          saveBtn.textContent = '保存中…';
          try {
            const payload = {
              remoteCoreUrl: fCore.input.value.trim(),
              hubWsUrl: fHub.input.value.trim(),
              deviceAlias: fAlias.input.value.trim(),
              worldInstallTarget: fTarget.value,
              pinnedSha256: fPin.input.value.trim(),
              caPath: fCa.input.value.trim(),
            };
            if (fPair.input.value.trim()) payload.pairingToken = fPair.input.value.trim();
            if (fWebUiPwd.input.value) payload.remoteWebUiPassword = fWebUiPwd.input.value;
            const res = await ctx.invoke('save', [payload]);
            notice = res && res.error
              ? { ok: false, text: '保存失败：' + res.error }
              : { ok: true, text: '配置已加密保存，正在重新建立远端连接。' };
          } catch (err) {
            notice = { ok: false, text: '保存失败：' + (err instanceof Error ? err.message : String(err)) };
          } finally {
            saving = false;
          }
          await render();
        }, { signal: ctx.signal });

        formSection.append(form);
        wrap.append(formSection);

        // 本机日志区
        const logSection = el('section', 'es-section');
        const logHead = el('div', 'es-section-head');
        logHead.append(el('h4', 'es-section-title', '本机 Edge 运行日志'));
        const logActions = el('div', 'es-actions');
        const logText = logs.join('\\n');
        const copyBtn = el('button', 'es-btn es-btn--sm', '复制日志');
        copyBtn.type = 'button';
        copyBtn.disabled = !logText;
        copyBtn.addEventListener('click', async () => {
          const ok = await copyText(logText);
          copyBtn.textContent = ok ? '已复制 ✓' : '复制失败';
          setTimeout(() => { copyBtn.textContent = '复制日志'; }, 1800);
        }, { signal: ctx.signal });
        logActions.append(copyBtn);
        logHead.append(logActions);
        logSection.append(logHead);
        logSection.append(el('pre', 'es-log-viewer', logText || '（暂无本机日志输出）'));
        wrap.append(logSection);

        ctx.root.append(wrap);
      } catch (err) {
        ctx.root.replaceChildren();
        const wrap = el('div', 'es-panel');
        wrap.append(el('div', 'es-banner es-banner--err', '加载边缘连接配置失败：' + (err instanceof Error ? err.message : String(err))));
        ctx.root.append(wrap);
      }
    };

    void render();
  },
};

const FX_TIERS = [
  {
    mode: 'off',
    label: '关',
    tierText: '已关闭',
    badge: '纯净零开销',
    detail: '完全不向桌宠页面注入任何特效脚本（0 JS 加载、0 WebGL 上下文），跨端传送自动走无特效瞬移，适合老旧低配设备。',
  },
  {
    mode: '2d',
    label: '2D',
    tierText: '2D 画布',
    badge: '轻量兼容',
    detail: '仅启用 2D Canvas 引擎并屏蔽 WebGL2，所有高级 Shader 特效自动降级为轻量 2D 版本，兼顾流畅与观感。',
  },
  {
    mode: 'full',
    label: 'WebGL',
    tierText: 'WebGL 完整',
    badge: '完整硬件加速',
    detail: '启用完整 2D + WebGL2 共享引擎（支持声明式并行着色器、双层夹心 3D 环绕、托管 SVG 滤镜与粒子特效）。',
  },
];

// 胶囊填充区内的星光微粒分布：[left%, top%, sizePx, durationSec, delaySec, onlyHighTier]
const FX_CAPSULE_STARS = [
  [5, 58, 3.2, 2.6, 0.0, 0],
  [9, 38, 2.4, 3.1, 0.4, 1],
  [13, 28, 3.6, 2.4, 1.1, 0],
  [18, 44, 2.2, 3.4, 0.7, 1],
  [23, 82, 3.4, 2.9, 1.5, 0],
  [27, 22, 3.0, 2.5, 0.2, 1],
  [33, 74, 4.4, 2.7, 0.9, 0],
  [38, 48, 2.5, 3.3, 1.8, 1],
  [44, 52, 2.4, 2.8, 0.5, 1],
  [49, 26, 3.8, 2.3, 1.2, 0],
  [52, 46, 3.2, 3.0, 0.3, 1],
  [57, 68, 2.8, 2.6, 1.6, 1],
  [64, 54, 2.6, 3.2, 0.8, 1],
  [68, 44, 3.2, 2.4, 1.9, 0],
  [72, 62, 2.4, 2.9, 0.6, 1],
  [76, 32, 2.6, 3.1, 1.3, 1],
  [81, 24, 3.8, 2.5, 0.1, 0],
  [86, 52, 3.2, 2.8, 1.0, 1],
  [90, 74, 2.4, 3.3, 1.7, 1],
];

const advancedPanel = {
  mount(ctx) {
    let notice = null;
    let saving = false;

    const render = async () => {
      try {
        const data = await ctx.invoke('state');
        const setup = (data && data.setup) || {};
        let currentIdx = FX_TIERS.findIndex((t) => t.mode === setup.petFxMode);
        if (currentIdx < 0) currentIdx = 2;
        let easterEggEnabled = setup.petFxEasterEgg !== false;
        let jsTofuEnabled = setup.petFxJsTofu !== false;
        const pendingFxReviews = Array.isArray(data.pendingFxReviews) ? data.pendingFxReviews : [];

        ctx.root.replaceChildren();
        const wrap = el('div', 'es-panel');

        const header = el('div', 'es-header');
        const headerTitle = el('div', 'es-header-title');
        headerTitle.append(
          el('h3', 'es-title', '高级设置'),
          el('p', 'es-subtitle', '本机性能、特效引擎与实验性偏好（仅保存在本机，不同步至其他设备）'),
        );
        header.append(headerTitle);
        wrap.append(header);

        if (notice) {
          wrap.append(el('div', 'es-banner ' + (notice.ok ? 'es-banner--ok' : 'es-banner--err'), notice.text));
        }

        const fxSection = el('section', 'es-section');
        const fxHead = el('div', 'es-section-head');
        fxHead.append(el('h4', 'es-section-title', '渲染与性能'));
        const statusBadge = el('span', 'es-badge', FX_TIERS[currentIdx].badge);
        fxHead.append(statusBadge);
        fxSection.append(fxHead);

        const body = el('div', 'es-form-body');
        const item = el('div', 'es-adv-item');

        const slider = el('div', 'es-fx-slider');
        slider.dataset.tier = String(currentIdx);
        slider.style.setProperty('--fx-pos', String(currentIdx / 2));

        const sliderHead = el('div', 'es-fx-head');
        const sliderTitle = el('span', 'es-fx-head-title', '桌宠特效引擎');
        const sliderTierText = el('span', 'es-fx-head-tier', FX_TIERS[currentIdx].tierText);
        sliderHead.append(sliderTitle, sliderTierText);

        const trackWrap = el('div', 'es-fx-track-wrap');
        trackWrap.tabIndex = 0;
        trackWrap.setAttribute('role', 'slider');
        trackWrap.setAttribute('aria-label', '桌宠特效引擎档位');
        trackWrap.setAttribute('aria-valuemin', '0');
        trackWrap.setAttribute('aria-valuemax', '2');
        trackWrap.setAttribute('aria-valuenow', String(currentIdx));
        trackWrap.setAttribute('aria-valuetext', FX_TIERS[currentIdx].tierText);

        const track = el('div', 'es-fx-track');
        const fill = el('div', 'es-fx-fill');
        const stars = el('div', 'es-fx-stars');
        const farBelt = el('div', 'es-fx-star-belt es-fx-star-belt--far');
        const nearBelt = el('div', 'es-fx-star-belt es-fx-star-belt--near');
        for (const [lx, ty, sz, dur, delay, hi] of FX_CAPSULE_STARS) {
          const targetBelt = hi ? nearBelt : farBelt;
          const bob = (hi ? 2.4 : 1.5) * (Math.round(lx) % 2 === 0 ? 1 : -1);
          // 宽 200% 的双联星带左右各铺一份完全相同的微粒，配合 translate3d(-50% -> 0%) 实现无缝无限向右流动
          for (const offset of [0, 50]) {
            const st = el('span', 'es-fx-star');
            st.style.left = (lx * 0.5 + offset) + '%';
            st.style.top = ty + '%';
            st.style.width = sz + 'px';
            st.style.height = sz + 'px';
            st.style.setProperty('--s-dur', dur + 's');
            st.style.setProperty('--s-delay', delay + 's');
            st.style.setProperty('--s-bob', bob + 'px');
            targetBelt.append(st);
          }
        }
        stars.append(farBelt, nearBelt);

        const stops = el('div', 'es-fx-stops');
        stops.append(
          el('span', 'es-fx-stop es-fx-stop--0'),
          el('span', 'es-fx-stop es-fx-stop--1'),
          el('span', 'es-fx-stop es-fx-stop--2'),
        );
        track.append(stops, fill, stars);
        const thumb = el('div', 'es-fx-thumb');
        trackWrap.append(track, thumb);

        const labels = el('div', 'es-fx-labels');
        const labelBtns = FX_TIERS.map((t, idx) => {
          const btn = el('button', 'es-fx-label-btn' + (idx === currentIdx ? ' es-fx-label-btn--active' : ''), t.label);
          btn.type = 'button';
          labels.append(btn);
          return btn;
        });

        const detailBox = el('div', 'es-fx-detail', FX_TIERS[currentIdx].detail);

        const eggRow = el('div', 'es-adv-toggle-row');
        const eggMeta = el('div', 'es-adv-toggle-meta');
        eggMeta.append(
          el('div', 'es-adv-toggle-title', '启用彩蛋特效'),
          el('div', 'es-adv-toggle-desc', '允许随机传送触发声明了 easterEgg: true 的彩蛋特效；关闭后仅跳过随机抽选，仍支持手动指定与预览（无需重启窗口）。'),
        );
        const eggSwitch = el('button', 'es-switch');
        eggSwitch.type = 'button';
        eggSwitch.setAttribute('role', 'switch');
        eggSwitch.setAttribute('aria-label', '启用彩蛋特效');
        eggSwitch.append(el('span', 'es-switch-knob'));
        eggRow.append(eggMeta, eggSwitch);

        const syncEggVisual = (tierIdx) => {
          const disabled = tierIdx === 0;
          eggRow.dataset.disabled = disabled ? '1' : '0';
          eggSwitch.disabled = disabled || saving;
          eggSwitch.setAttribute('aria-checked', easterEggEnabled ? 'true' : 'false');
        };
        syncEggVisual(currentIdx);

        const tofuRow = el('div', 'es-adv-toggle-row');
        const tofuMeta = el('div', 'es-adv-toggle-meta');
        tofuMeta.append(
          el('div', 'es-adv-toggle-title', '跨端特效脚本审核（TOFU）'),
          el('div', 'es-adv-toggle-desc', '开启后，其他设备同步过来的新增或变更 .js 特效脚本会先弹窗/入暂存区，经确认后再加载；默认开启。'),
        );
        const tofuSwitch = el('button', 'es-switch');
        tofuSwitch.type = 'button';
        tofuSwitch.setAttribute('role', 'switch');
        tofuSwitch.setAttribute('aria-label', '跨端特效脚本审核');
        tofuSwitch.setAttribute('aria-checked', jsTofuEnabled ? 'true' : 'false');
        tofuSwitch.append(el('span', 'es-switch-knob'));
        tofuRow.append(tofuMeta, tofuSwitch);

        tofuSwitch.addEventListener('click', async () => {
          if (saving) return;
          const prev = jsTofuEnabled;
          const next = !prev;
          jsTofuEnabled = next;
          tofuSwitch.setAttribute('aria-checked', next ? 'true' : 'false');
          saving = true;
          tofuSwitch.disabled = true;
          try {
            const res = await ctx.invoke('saveAdvanced', [{ petFxJsTofu: next }]);
            if (res && res.error) {
              jsTofuEnabled = prev;
              notice = { ok: false, text: '保存失败：' + res.error };
            } else {
              notice = { ok: true, text: next ? '已开启跨端特效脚本审核（新脚本需确认后加载）。' : '已关闭跨端特效脚本审核（已配对设备脚本将自动同步生效）。' };
            }
          } catch (err) {
            jsTofuEnabled = prev;
            notice = { ok: false, text: '保存失败：' + (err instanceof Error ? err.message : String(err)) };
          } finally {
            saving = false;
          }
          await render();
        }, { signal: ctx.signal });

        slider.append(sliderHead, trackWrap, labels);
        item.append(slider, detailBox, eggRow, tofuRow);

        if (pendingFxReviews.length > 0) {
          const tofuPanel = el('div', 'es-tofu-panel');
          tofuPanel.append(
            el('div', 'es-tofu-head', '待审核的跨端特效脚本（' + pendingFxReviews.length + '）'),
          );
          for (const rev of pendingFxReviews) {
            const row = el('div', 'es-tofu-item');
            const meta = el('div', 'es-tofu-meta');
            meta.append(
              el('div', 'es-tofu-name', (rev.kind || 'effects') + '/' + (rev.name || '?')),
              el('div', 'es-tofu-sub', '来源 ' + (rev.fromDeviceName || rev.fromDeviceId || '未知设备') + ' · SHA256 ' + String(rev.sha256 || '').slice(0, 12)),
            );
            const actions = el('div', 'es-tofu-actions');
            const btnApprove = el('button', 'es-tofu-btn es-tofu-btn--primary', '允许');
            btnApprove.type = 'button';
            btnApprove.addEventListener('click', async () => {
              await ctx.invoke('approvePendingFxReview', [{ reviewId: rev.reviewId, trustDeviceMinutes: 0 }]);
              notice = { ok: true, text: '已允许加载脚本：' + rev.name };
              await render();
            }, { signal: ctx.signal });

            const btnTrust = el('button', 'es-tofu-btn', '信任 30 分钟');
            btnTrust.type = 'button';
            btnTrust.addEventListener('click', async () => {
              await ctx.invoke('approvePendingFxReview', [{ reviewId: rev.reviewId, trustDeviceMinutes: 30 }]);
              notice = { ok: true, text: '已允许并信任该设备 30 分钟（同设备其余待审脚本已自动放行）。' };
              await render();
            }, { signal: ctx.signal });

            const btnReject = el('button', 'es-tofu-btn es-tofu-btn--danger', '拒绝');
            btnReject.type = 'button';
            btnReject.addEventListener('click', async () => {
              await ctx.invoke('rejectPendingFxReview', [{ reviewId: rev.reviewId }]);
              notice = { ok: true, text: '已拒绝并丢弃脚本：' + rev.name };
              await render();
            }, { signal: ctx.signal });

            actions.append(btnApprove, btnTrust, btnReject);
            row.append(meta, actions);
            tofuPanel.append(row);
          }
          item.append(tofuPanel);
        }

        body.append(item);
        fxSection.append(body);
        wrap.append(fxSection);

        const applyVisual = (ratio, previewIdx) => {
          const clamped = Math.max(0, Math.min(1, ratio));
          slider.style.setProperty('--fx-pos', clamped.toFixed(4));
          slider.dataset.tier = String(previewIdx);
          sliderTierText.textContent = FX_TIERS[previewIdx].tierText;
          statusBadge.textContent = FX_TIERS[previewIdx].badge;
          detailBox.textContent = FX_TIERS[previewIdx].detail;
          trackWrap.setAttribute('aria-valuenow', String(previewIdx));
          trackWrap.setAttribute('aria-valuetext', FX_TIERS[previewIdx].tierText);
          labelBtns.forEach((b, i) => {
            b.className = 'es-fx-label-btn' + (i === previewIdx ? ' es-fx-label-btn--active' : '');
          });
          syncEggVisual(previewIdx);
        };

        const toggleEasterEgg = async () => {
          if (saving || currentIdx === 0) return;
          const prev = easterEggEnabled;
          const next = !prev;
          easterEggEnabled = next;
          syncEggVisual(currentIdx);
          saving = true;
          eggSwitch.disabled = true;
          try {
            const res = await ctx.invoke('saveAdvanced', [{ petFxEasterEgg: next }]);
            if (res && res.error) {
              easterEggEnabled = prev;
              notice = { ok: false, text: '保存失败：' + res.error };
            } else {
              notice = { ok: true, text: next ? '已启用随机彩蛋特效（即时生效）。' : '已关闭随机彩蛋特效（即时生效，仍支持手动预览与指定）。' };
            }
          } catch (err) {
            easterEggEnabled = prev;
            notice = { ok: false, text: '保存失败：' + (err instanceof Error ? err.message : String(err)) };
          } finally {
            saving = false;
          }
          await render();
        };
        eggSwitch.addEventListener('click', () => { void toggleEasterEgg(); }, { signal: ctx.signal });

        const commitTier = async (nextIdx) => {
          const clampedIdx = Math.max(0, Math.min(2, Math.round(nextIdx)));
          applyVisual(clampedIdx / 2, clampedIdx);
          if (clampedIdx === currentIdx || saving) return;
          const prevIdx = currentIdx;
          currentIdx = clampedIdx;
          saving = true;
          try {
            const res = await ctx.invoke('saveAdvanced', [{ petFxMode: FX_TIERS[clampedIdx].mode }]);
            if (res && res.error) {
              currentIdx = prevIdx;
              notice = { ok: false, text: '保存失败：' + res.error };
            } else {
              notice = { ok: true, text: '已切换为「' + FX_TIERS[clampedIdx].tierText + '」模式（显示中自动重载，隐藏时下次显示生效）。' };
            }
          } catch (err) {
            currentIdx = prevIdx;
            notice = { ok: false, text: '保存失败：' + (err instanceof Error ? err.message : String(err)) };
          } finally {
            saving = false;
          }
          await render();
        };

        let dragging = false;
        let dragRatio = currentIdx / 2;

        const ratioFromEvent = (ev) => {
          const rect = trackWrap.getBoundingClientRect();
          const span = rect.width - rect.height;
          if (span <= 1) return currentIdx / 2;
          return Math.max(0, Math.min(1, (ev.clientX - rect.left - rect.height * 0.5) / span));
        };

        trackWrap.addEventListener('pointerdown', (ev) => {
          if (saving || ev.button !== 0) return;
          dragging = true;
          slider.dataset.dragging = '1';
          if (typeof trackWrap.setPointerCapture === 'function') {
            try { trackWrap.setPointerCapture(ev.pointerId); } catch { /* ignore */ }
          }
          dragRatio = ratioFromEvent(ev);
          applyVisual(dragRatio, Math.round(dragRatio * 2));
        }, { signal: ctx.signal });

        trackWrap.addEventListener('pointermove', (ev) => {
          if (!dragging) return;
          dragRatio = ratioFromEvent(ev);
          applyVisual(dragRatio, Math.round(dragRatio * 2));
        }, { signal: ctx.signal });

        const finishDrag = (ev) => {
          if (!dragging) return;
          dragging = false;
          delete slider.dataset.dragging;
          if (typeof trackWrap.releasePointerCapture === 'function') {
            try { trackWrap.releasePointerCapture(ev.pointerId); } catch { /* ignore */ }
          }
          dragRatio = ratioFromEvent(ev);
          void commitTier(Math.round(dragRatio * 2));
        };

        trackWrap.addEventListener('pointerup', finishDrag, { signal: ctx.signal });
        trackWrap.addEventListener('pointercancel', finishDrag, { signal: ctx.signal });

        trackWrap.addEventListener('keydown', (ev) => {
          if (ev.key === 'ArrowLeft' || ev.key === 'ArrowDown') {
            ev.preventDefault();
            void commitTier(currentIdx - 1);
          } else if (ev.key === 'ArrowRight' || ev.key === 'ArrowUp') {
            ev.preventDefault();
            void commitTier(currentIdx + 1);
          }
        }, { signal: ctx.signal });

        labelBtns.forEach((btn, idx) => {
          btn.addEventListener('click', () => { void commitTier(idx); }, { signal: ctx.signal });
        });

        ctx.root.append(wrap);
      } catch (err) {
        ctx.root.replaceChildren();
        const wrap = el('div', 'es-panel');
        wrap.append(el('div', 'es-banner es-banner--err', '加载高级设置失败：' + (err instanceof Error ? err.message : String(err))));
        ctx.root.append(wrap);
      }
    };

    void render();
  },
};

export default {
  panels: {
    connection: connectionPanel,
    advanced: advancedPanel,
  },
};
`;
