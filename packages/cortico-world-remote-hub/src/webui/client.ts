/**
 * Cortico WebUI Panel Bundle for `cortico-world-remote-hub`.
 * Implements the strict `WebUiClientBundle` contract (`{ panels: { [id]: { mount(ctx) } } }`)
 * using Cortico theme variables and zero `innerHTML` XSS.
 */
import type { WebUiClientBundle, WebUiPanel, WebUiPanelContext } from 'cortico/web/shared/client-panel.ts';

interface DeviceItem {
  deviceId: string;
  assignedAlias: string;
  platform: string;
  status: 'online' | 'grace-offline' | string;
  sessionEpoch?: number;
  worldCount: number;
  packCount?: number;
}

interface TokenItem {
  id: string;
  deviceId?: string;
  label: string;
  createdAt?: string;
  tokenPreview: string;
  revoked: boolean;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatPlatform(platform: string): string {
  const p = platform.toLowerCase();
  if (p === 'win32' || p === 'windows') return 'Windows';
  if (p === 'darwin' || p === 'macos') return 'macOS';
  if (p === 'linux') return 'Linux';
  return platform || '未知平台';
}

function formatTime(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function shortId(id: string): string {
  if (id.length <= 16) return id;
  return `${id.slice(0, 10)}…${id.slice(-4)}`;
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function makeStatCard(label: string, value: string, opts?: { mono?: boolean; hint?: string; dot?: 'online' | 'grace' }): HTMLElement {
  const card = el('div', 'rh-stat-card');
  const lbl = el('div', 'rh-stat-label');
  if (opts?.dot) lbl.append(el('span', `rh-dot rh-dot--${opts.dot}`));
  lbl.append(el('span', undefined, label));
  const val = el('div', opts?.mono ? 'rh-stat-value rh-stat-value--mono' : 'rh-stat-value', value);
  card.append(lbl, val);
  if (opts?.hint) card.append(el('div', 'rh-stat-hint', opts.hint));
  return card;
}

const devicesPanel: WebUiPanel = {
  mount(ctx: WebUiPanelContext) {
    let lastIssued: { label: string; token: string } | null = null;
    let confirmingRevokeId: string | null = null;
    let confirmingDeleteId: string | null = null;
    let errorMessage: string | null = null;
    let busy = false;
    let lastSnapshotJson = '';
    let fxDebugOpen = false;
    let fxSelectedTargetId = '';
    let fxEffectValue = '';
    let fxStatusText = '待命';
    let fxStatusTone: 'idle' | 'ok' | 'danger' = 'idle';

    const render = async (opts?: { silent?: boolean }) => {
      try {
        type EffectSummary = {
          id: string;
          syncMode?: string;
          renderer?: string;
          fallbackEffectId?: string | string[];
        };
        const data = await ctx.invoke<{
          devices: DeviceItem[];
          tokens: TokenItem[];
          warnings: string[];
          outputRouting?: string;
          primaryDeviceId?: string;
          petPresenceMode?: string;
          activePetDeviceId?: string;
          availableEffects?: EffectSummary[];
          deviceEffects?: Record<string, EffectSummary[]>;
          canRevoke?: boolean;
          adminTokensFile?: string;
        }>('list');
        errorMessage = null;
        const snapshotJson = JSON.stringify(data);
        if (opts?.silent && snapshotJson === lastSnapshotJson) return;
        lastSnapshotJson = snapshotJson;

        const onlineCount = data.devices.filter((d) => d.status === 'online').length;
        const graceCount = data.devices.filter((d) => d.status !== 'online').length;
        const activeTokenCount = data.tokens.filter((t) => !t.revoked).length;

        ctx.root.replaceChildren();
        const wrap = el('div', 'rh-panel');

        // Header
        const header = el('div', 'rh-header');
        const hTitle = el('div', 'rh-header-title');
        hTitle.append(
          el('h3', 'rh-title', '边缘设备与配对令牌'),
          el('p', 'rh-subtitle', '管理已接入的本地 Edge 设备，签发或吊销独立设备配对凭证'),
        );
        const hActions = el('div', 'rh-actions');
        const refreshBtn = el('button', 'rh-btn rh-btn--sm', '刷新');
        refreshBtn.type = 'button';
        refreshBtn.addEventListener('click', () => void render(), { signal: ctx.signal });
        hActions.append(refreshBtn);
        header.append(hTitle, hActions);
        wrap.append(header);

        // KPI Stats
        const stats = el('div', 'rh-stats');
        stats.append(
          makeStatCard('在线设备', String(onlineCount), {
            dot: onlineCount > 0 ? 'online' : undefined,
            hint: data.devices.length > 0 ? `共 ${data.devices.length} 台已注册` : '等待设备接入',
          }),
          makeStatCard('宽限离线', String(graceCount), {
            dot: graceCount > 0 ? 'grace' : undefined,
            hint: '90s 断线保护窗口',
          }),
          makeStatCard('有效配对码', String(activeTokenCount), {
            hint: `历史签发 ${data.tokens.length} 个`,
          }),
        );
        wrap.append(stats);

        // Schema warnings banner
        if (data.warnings.length > 0) {
          const warnBanner = el('div', 'rh-banner rh-banner--warn');
          warnBanner.append(el('span', undefined, `工具 Schema 告警：${data.warnings.join('；')}`));
          wrap.append(warnBanner);
        }

        // Newly issued token banner
        if (lastIssued) {
          const issued = lastIssued;
          const banner = el('div', 'rh-banner');
          const box = el('div', 'rh-token-box');
          box.append(
            el('div', 'rh-token-label', `已为「${issued.label}」签发配对码（请复制到目标设备的 /edge/setup，刷新后将隐藏完整明文）`),
            el('div', 'rh-token-value', issued.token),
          );
          const actions = el('div', 'rh-actions');
          const copyBtn = el('button', 'rh-btn rh-btn--primary rh-btn--sm', '复制配对码');
          copyBtn.type = 'button';
          copyBtn.addEventListener(
            'click',
            async () => {
              const ok = await copyText(issued.token);
              copyBtn.textContent = ok ? '已复制 ✓' : '请手动复制';
              setTimeout(() => {
                copyBtn.textContent = '复制配对码';
              }, 2000);
            },
            { signal: ctx.signal },
          );
          const dismissBtn = el('button', 'rh-btn rh-btn--sm', '关闭');
          dismissBtn.type = 'button';
          dismissBtn.addEventListener(
            'click',
            () => {
              lastIssued = null;
              void render();
            },
            { signal: ctx.signal },
          );
          actions.append(copyBtn, dismissBtn);
          banner.append(box, actions);
          wrap.append(banner);
        }

        // Output Routing Policy Section
        const routingSection = el('section', 'rh-section');
        const routingHead = el('div', 'rh-section-head');
        const routingTitle = el('h4', 'rh-section-title', '多端回复路由策略');
        const routingStatus = el('span', 'rh-badge', '即时生效');
        routingHead.append(routingTitle, routingStatus);
        routingSection.append(routingHead);

        const routingBar = el('div', 'rh-form-bar');
        const modeSelect = el('select', 'rh-input');
        const currentMode = data.outputRouting || 'follow-input';
        for (const [val, label] of [
          ['follow-input', '跟随发言设备 — 在哪台设备说话，回复发回哪台'],
          ['primary-device', '固定主设备 — 默认回复始终发往指定主设备'],
          ['broadcast-all', '广播全部设备 — 所有在线设备同步显示回复'],
        ] as const) {
          const opt = el('option', undefined, label);
          opt.value = val;
          if (val === currentMode) opt.selected = true;
          modeSelect.append(opt);
        }

        const primarySelect = el('select', 'rh-input');
        primarySelect.style.display = currentMode === 'primary-device' ? '' : 'none';
        const emptyOpt = el('option', undefined, data.devices.length > 0 ? '选择主设备（默认首个在线设备）' : '暂无已接入设备');
        emptyOpt.value = '';
        primarySelect.append(emptyOpt);
        for (const d of data.devices) {
          const opt = el('option', undefined, `${d.assignedAlias} (${shortId(d.deviceId)})`);
          opt.value = d.deviceId;
          if (data.primaryDeviceId && data.primaryDeviceId === d.deviceId) opt.selected = true;
          primarySelect.append(opt);
        }

        const saveRouting = async () => {
          const nextMode = modeSelect.value;
          primarySelect.style.display = nextMode === 'primary-device' ? '' : 'none';
          const nextPrimary = nextMode === 'primary-device' ? primarySelect.value : '';
          routingStatus.className = 'rh-badge';
          routingStatus.textContent = '保存中…';
          try {
            await ctx.invoke('setRouting', [nextMode, nextPrimary]);
            routingStatus.className = 'rh-badge rh-badge--ok';
            routingStatus.textContent = '已保存 ✓';
          } catch {
            routingStatus.className = 'rh-badge rh-badge--danger';
            routingStatus.textContent = '保存失败';
          }
        };
        modeSelect.addEventListener('change', () => void saveRouting(), { signal: ctx.signal });
        primarySelect.addEventListener('change', () => void saveRouting(), { signal: ctx.signal });
        routingBar.append(modeSelect, primarySelect);
        routingSection.append(routingBar);
        wrap.append(routingSection);

        // Multi-device Pet Presence Mode Section
        const petModeSection = el('section', 'rh-section');
        const petModeHead = el('div', 'rh-section-head');
        const petModeTitle = el('h4', 'rh-section-title', '多端桌宠显示模式');
        const petModeStatus = el('span', 'rh-badge', '即时生效');
        petModeHead.append(petModeTitle, petModeStatus);
        petModeSection.append(petModeHead);

        const petModeBar = el('div', 'rh-form-bar');
        const petModeSelect = el('select', 'rh-input');
        const curPetMode = data.petPresenceMode === 'single' ? 'single' : 'all';
        for (const [val, label] of [
          ['all', '多端共存 — 每台在线设备各自显示桌宠'],
          ['single', '仅显示一只 — 仅在活跃设备显示，可通过工具跨屏游走'],
        ] as const) {
          const opt = el('option', undefined, label);
          opt.value = val;
          if (val === curPetMode) opt.selected = true;
          petModeSelect.append(opt);
        }

        const activePetSelect = el('select', 'rh-input');
        activePetSelect.style.display = curPetMode === 'single' ? '' : 'none';
        const autoPetOpt = el('option', undefined, data.devices.length > 0 ? '自动选择首个在线设备' : '暂无已接入设备');
        autoPetOpt.value = '';
        activePetSelect.append(autoPetOpt);
        for (const d of data.devices) {
          const opt = el('option', undefined, `${d.assignedAlias} (${shortId(d.deviceId)})`);
          opt.value = d.deviceId;
          if (data.activePetDeviceId && data.activePetDeviceId === d.deviceId) opt.selected = true;
          activePetSelect.append(opt);
        }

        let petModeInFlight = false;
        const savePetMode = async () => {
          if (petModeInFlight) return;
          petModeInFlight = true;
          petModeSelect.disabled = true;
          activePetSelect.disabled = true;
          const nextMode = petModeSelect.value;
          activePetSelect.style.display = nextMode === 'single' ? '' : 'none';
          const nextActive = nextMode === 'single' ? activePetSelect.value : '';
          petModeStatus.className = 'rh-badge';
          petModeStatus.textContent = '切换中…';
          try {
            const targetOnline = data.devices.some((d) => d.deviceId === nextActive && d.status === 'online');
            const prevActive = data.activePetDeviceId ?? '';
            if (
              curPetMode === 'single' &&
              nextMode === 'single' &&
              nextActive &&
              nextActive !== prevActive &&
              targetOnline
            ) {
              const res = await ctx.invoke<{ ok?: boolean; text?: string }>('movePetToDevice', [nextActive]);
              if (res && res.ok === false) {
                petModeStatus.className = 'rh-badge rh-badge--danger';
                petModeStatus.textContent = res.text || '传送失败';
                return;
              }
            } else {
              await ctx.invoke('setPetPresenceMode', [nextMode, nextActive]);
            }
            petModeStatus.className = 'rh-badge rh-badge--ok';
            petModeStatus.textContent = '已保存 ✓';
            lastSnapshotJson = '';
            void render();
          } catch {
            petModeStatus.className = 'rh-badge rh-badge--danger';
            petModeStatus.textContent = '保存失败';
          } finally {
            petModeInFlight = false;
            petModeSelect.disabled = false;
            activePetSelect.disabled = false;
          }
        };
        petModeSelect.addEventListener('change', () => void savePetMode(), { signal: ctx.signal });
        activePetSelect.addEventListener('change', () => void savePetMode(), { signal: ctx.signal });
        petModeBar.append(petModeSelect, activePetSelect);
        petModeSection.append(petModeBar);
        wrap.append(petModeSection);

        // Devices Section
        const devSection = el('section', 'rh-section');
        const devHead = el('div', 'rh-section-head');
        const devHeadTitle = el('h4', 'rh-section-title');
        devHeadTitle.append(
          el('span', undefined, '已接入边缘设备'),
          el('span', 'rh-count-pill', String(data.devices.length)),
        );
        devHead.append(devHeadTitle);
        devSection.append(devHead);

        const devList = el('div', 'rh-list');
        if (data.devices.length === 0) {
          devList.append(el('div', 'rh-empty', '暂无已连接的边缘设备。请先在下方签发配对码，并在目标客户端 /edge/setup 中完成配对。'));
        } else {
          for (const d of data.devices) {
            const row = el('div', 'rh-row');
            const main = el('div', 'rh-row-main');
            const isOnline = d.status === 'online';
            main.append(el('span', `rh-dot ${isOnline ? 'rh-dot--online' : 'rh-dot--grace'}`));

            const info = el('div', 'rh-row-info');
            const nameRow = el('div', 'rh-row-name');
            nameRow.append(
              el('span', undefined, d.assignedAlias),
              el('span', 'rh-badge', formatPlatform(d.platform)),
            );
            const metaRow = el('div', 'rh-row-meta');
            const idCode = el('span', 'rh-code', shortId(d.deviceId));
            idCode.title = d.deviceId;
            metaRow.append(
              idCode,
              el('span', undefined, `Worlds: ${d.worldCount}`),
              ...(typeof d.sessionEpoch === 'number' ? [el('span', undefined, `Epoch #${d.sessionEpoch}`)] : []),
            );
            info.append(nameRow, metaRow);
            main.append(info);

            const right = el('div', 'rh-row-right');
            right.append(
              el('span', `rh-badge ${isOnline ? 'rh-badge--ok' : 'rh-badge--warn'}`, isOnline ? '在线' : '宽限离线'),
            );
            row.append(main, right);
            devList.append(row);
          }
        }
        devSection.append(devList);
        wrap.append(devSection);

        // Tokens Section
        const tokSection = el('section', 'rh-section');
        const tokHead = el('div', 'rh-section-head');
        const tokHeadTitle = el('h4', 'rh-section-title');
        const canRevoke = data.canRevoke === true;
        tokHeadTitle.append(
          el('span', undefined, '设备配对令牌'),
          el('span', 'rh-count-pill', String(activeTokenCount)),
        );
        tokHead.append(tokHeadTitle);
        if (!canRevoke) {
          const roBadge = el('span', 'rh-badge', '仅查看（无吊销权限）');
          roBadge.title = data.adminTokensFile
            ? `仅手动写入 ${data.adminTokensFile} 的固定管理员令牌才可吊销/删除`
            : '仅手动写入远端 remote-hub-admin-tokens.json 的固定管理员令牌才可吊销/删除';
          tokHead.append(roBadge);
        }
        tokSection.append(tokHead);

        // Inline issue form (replaces window.prompt)
        const form = el('form', 'rh-form-bar');
        const input = el('input', 'rh-input');
        input.type = 'text';
        input.placeholder = '输入设备备注名，例如：办公室台式机 / MacBook';
        input.maxLength = 40;
        const submitBtn = el('button', 'rh-btn rh-btn--primary', '签发新配对码');
        submitBtn.type = 'submit';
        submitBtn.disabled = busy;

        form.addEventListener(
          'submit',
          async (e) => {
            e.preventDefault();
            if (busy) return;
            const label = input.value.trim() || '新边缘设备';
            busy = true;
            submitBtn.disabled = true;
            submitBtn.textContent = '签发中…';
            try {
              const issued = await ctx.invoke<{ token: string; label?: string }>('issueToken', [label]);
              lastIssued = { label: issued.label || label, token: issued.token };
              confirmingRevokeId = null;
              confirmingDeleteId = null;
            } finally {
              busy = false;
            }
            await render();
          },
          { signal: ctx.signal },
        );
        form.append(input, submitBtn);
        tokSection.append(form);

        const tokList = el('div', 'rh-list');
        if (data.tokens.length === 0) {
          tokList.append(el('div', 'rh-empty', '尚未签发任何设备配对令牌'));
        } else {
          for (const t of data.tokens) {
            const row = el('div', 'rh-row');
            const main = el('div', 'rh-row-main');
            main.append(el('span', `rh-dot ${t.revoked ? 'rh-dot--revoked' : 'rh-dot--online'}`));

            const info = el('div', 'rh-row-info');
            const nameRow = el('div', 'rh-row-name');
            nameRow.append(
              el('span', undefined, t.label),
              el('span', 'rh-code', t.tokenPreview),
            );
            const metaRow = el('div', 'rh-row-meta');
            metaRow.append(
              el('span', undefined, `创建于 ${formatTime(t.createdAt)}`),
              ...(t.deviceId ? [el('span', undefined, `已绑定 ${shortId(t.deviceId)}`)] : [el('span', undefined, '待首次绑定')]),
            );
            info.append(nameRow, metaRow);
            main.append(info);

            const right = el('div', 'rh-row-right');
            if (t.revoked) {
              right.append(el('span', 'rh-badge rh-badge--danger', '已吊销'));
              if (canRevoke) {
                const isConfirmingDelete = confirmingDeleteId === t.id;
                const deleteBtn = el('button', 'rh-btn rh-btn--sm rh-btn--danger', isConfirmingDelete ? '确认删除？' : '删除');
                deleteBtn.type = 'button';
                deleteBtn.addEventListener(
                  'click',
                  async () => {
                    if (confirmingDeleteId !== t.id) {
                      confirmingDeleteId = t.id;
                      confirmingRevokeId = null;
                      await render();
                      return;
                    }
                    confirmingDeleteId = null;
                    await ctx.invoke<{ ok: boolean }>('deleteToken', [t.id]);
                    await render();
                  },
                  { signal: ctx.signal },
                );
                right.append(deleteBtn);
              }
            } else {
              right.append(el('span', 'rh-badge rh-badge--ok', '有效'));
              if (canRevoke) {
                const isConfirming = confirmingRevokeId === t.id;
                const revokeBtn = el('button', 'rh-btn rh-btn--sm rh-btn--danger', isConfirming ? '确认吊销？' : '吊销');
                revokeBtn.type = 'button';
                revokeBtn.addEventListener(
                  'click',
                  async () => {
                    if (confirmingRevokeId !== t.id) {
                      confirmingRevokeId = t.id;
                      await render();
                      return;
                    }
                    confirmingRevokeId = null;
                    await ctx.invoke<{ ok: boolean }>('revokeToken', [t.id]);
                    await render();
                  },
                  { signal: ctx.signal },
                );
                right.append(revokeBtn);
              }
            }
            row.append(main, right);
            tokList.append(row);
          }
        }
        tokSection.append(tokList);
        wrap.append(tokSection);

        // Collapsible FX Debug Section (transfer test with optional effectId)
        const onlineDevices = data.devices.filter((d) => d.status === 'online');
        const fxDebug = document.createElement('details');
        fxDebug.className = 'rh-section';
        fxDebug.open = fxDebugOpen;
        fxDebug.addEventListener(
          'toggle',
          () => {
            fxDebugOpen = fxDebug.open;
          },
          { signal: ctx.signal },
        );
        const fxSummary = document.createElement('summary');
        fxSummary.className = 'rh-section-title';
        fxSummary.style.cursor = 'pointer';
        fxSummary.textContent = '特效联调（跨端传送测试）';
        fxDebug.append(fxSummary);

        const fxBar = el('div', 'rh-form-bar');
        fxBar.style.marginTop = '10px';
        fxBar.style.flexWrap = 'wrap';

        const fxTargetSelect = el('select', 'rh-input');
        const hasPrevTarget = Boolean(fxSelectedTargetId && onlineDevices.some((d) => d.deviceId === fxSelectedTargetId));
        if (onlineDevices.length === 0) {
          const opt = el('option', undefined, '暂无在线设备');
          opt.value = '';
          fxTargetSelect.append(opt);
          fxSelectedTargetId = '';
        } else {
          if (!hasPrevTarget) {
            const preferred =
              (data.activePetDeviceId && onlineDevices.find((d) => d.deviceId !== data.activePetDeviceId)) ||
              onlineDevices[0];
            fxSelectedTargetId = preferred.deviceId;
          }
          for (const d of onlineDevices) {
            const mark = data.activePetDeviceId === d.deviceId ? ' ★当前（本机自测）' : '';
            const opt = el('option', undefined, `${d.assignedAlias}${mark}`);
            opt.value = d.deviceId;
            if (d.deviceId === fxSelectedTargetId) opt.selected = true;
            fxTargetSelect.append(opt);
          }
        }

        const fxEffectInput = el('input', 'rh-input');
        fxEffectInput.type = 'text';
        fxEffectInput.value = fxEffectValue;
        const fxDatalistId = 'rh-fx-effect-list';
        fxEffectInput.setAttribute('list', fxDatalistId);
        const fxDatalist = document.createElement('datalist');
        fxDatalist.id = fxDatalistId;

        const computeEffectsForTarget = (targetId: string): EffectSummary[] => {
          const map = data.deviceEffects;
          if (!map || !targetId) return data.availableEffects ?? [];
          const targetList = map[targetId];
          if (!targetList) return data.availableEffects ?? [];
          const isSame = Boolean(data.activePetDeviceId && data.activePetDeviceId === targetId) || onlineDevices.length <= 1;
          if (isSame) return targetList;
          const sourceDev =
            (data.activePetDeviceId && onlineDevices.find((d) => d.deviceId === data.activePetDeviceId && d.deviceId !== targetId)) ||
            onlineDevices.find((d) => d.deviceId !== targetId);
          const sourceList = sourceDev ? map[sourceDev.deviceId] : undefined;
          if (!sourceList) return targetList;
          const targetIds = new Set(targetList.map((e) => e.id));
          return sourceList.filter((e) => targetIds.has(e.id));
        };

        const syncFxOptions = () => {
          fxDatalist.replaceChildren();
          const list = computeEffectsForTarget(fxTargetSelect.value.trim());
          for (const eff of list) {
            const opt = document.createElement('option');
            opt.value = eff.id;
            const tags = [eff.syncMode, eff.renderer].filter(Boolean).join('/');
            opt.label = tags ? `${eff.id} (${tags})` : eff.id;
            fxDatalist.append(opt);
          }
          fxEffectInput.placeholder =
            list.length > 0
              ? `特效 ID（共 ${list.length} 个可用，留空随机）`
              : '当前两端无共同可用特效（请先同步或更新对端）';
        };
        syncFxOptions();

        fxTargetSelect.addEventListener(
          'change',
          () => {
            fxSelectedTargetId = fxTargetSelect.value.trim();
            syncFxOptions();
          },
          { signal: ctx.signal },
        );
        fxEffectInput.addEventListener(
          'input',
          () => {
            fxEffectValue = fxEffectInput.value;
          },
          { signal: ctx.signal },
        );

        const fxTriggerBtn = el('button', 'rh-btn rh-btn--primary', '触发传送');
        fxTriggerBtn.type = 'button';
        fxTriggerBtn.disabled = onlineDevices.length === 0;
        const fxStatus = el(
          'span',
          fxStatusTone === 'ok'
            ? 'rh-badge rh-badge--ok'
            : fxStatusTone === 'danger'
              ? 'rh-badge rh-badge--danger'
              : 'rh-badge',
          fxStatusText,
        );

        fxTriggerBtn.addEventListener(
          'click',
          async () => {
            const targetId = fxTargetSelect.value.trim();
            if (!targetId) return;
            fxSelectedTargetId = targetId;
            const effectId = fxEffectInput.value.trim();
            fxEffectValue = fxEffectInput.value;
            fxTriggerBtn.disabled = true;
            fxStatusTone = 'idle';
            fxStatusText = '传送中…';
            fxStatus.className = 'rh-badge';
            fxStatus.textContent = fxStatusText;
            try {
              const args: unknown[] = effectId ? [targetId, { effectId }] : [targetId];
              const res = await ctx.invoke<{ ok?: boolean; text?: string; effectId?: string }>('movePetToDevice', args);
              if (res && res.ok === false) {
                fxStatusTone = 'danger';
                fxStatusText = res.text || '传送失败';
                fxStatus.className = 'rh-badge rh-badge--danger';
                fxStatus.textContent = fxStatusText;
              } else {
                fxStatusTone = 'ok';
                fxStatusText = res?.effectId
                  ? `传送完成 ✓（${res.effectId}）`
                  : res?.text || '传送完成 ✓';
                fxStatus.className = 'rh-badge rh-badge--ok';
                fxStatus.textContent = fxStatusText;
                lastSnapshotJson = '';
              }
            } catch (err) {
              fxStatusTone = 'danger';
              fxStatusText = err instanceof Error ? err.message : '传送异常';
              fxStatus.className = 'rh-badge rh-badge--danger';
              fxStatus.textContent = fxStatusText;
            } finally {
              fxTriggerBtn.disabled = onlineDevices.length === 0;
            }
          },
          { signal: ctx.signal },
        );

        fxBar.append(fxTargetSelect, fxEffectInput, fxDatalist, fxTriggerBtn, fxStatus);
        fxDebug.append(fxBar);
        wrap.append(fxDebug);

        ctx.root.append(wrap);
      } catch (err) {
        errorMessage = err instanceof Error ? err.message : String(err);
        ctx.root.replaceChildren();
        const wrap = el('div', 'rh-panel');
        const errBanner = el('div', 'rh-banner rh-banner--error');
        errBanner.append(el('span', undefined, `加载设备列表失败：${errorMessage}`));
        const retryBtn = el('button', 'rh-btn rh-btn--sm', '重试');
        retryBtn.type = 'button';
        retryBtn.addEventListener('click', () => void render(), { signal: ctx.signal });
        errBanner.append(retryBtn);
        wrap.append(errBanner);
        ctx.root.append(wrap);
      }
    };

    void render();

    // 实时轮询设备上下线与活跃桌宠状态（输入或二次确认期间跳过，避免打断焦点）
    const pollTimer = setInterval(() => {
      if (ctx.signal.aborted || busy || confirmingRevokeId || confirmingDeleteId) return;
      const activeEl = document.activeElement;
      if (activeEl && ctx.root.contains(activeEl) && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'SELECT')) {
        return;
      }
      void render({ silent: true });
    }, 2500);
    ctx.signal.addEventListener('abort', () => clearInterval(pollTimer), { once: true });
  },
};

const diagnosticsPanel: WebUiPanel = {
  mount(ctx: WebUiPanelContext) {
    const render = async () => {
      try {
        const summary = await ctx.invoke<{
          gatewayPort: number;
          devices: DeviceItem[];
          pendingBlobs: number;
          llmLatencyMs: number | null;
          schemaWarnings?: string[];
          updateStatus?: {
            enabled: boolean;
            serverVersion: string;
            inProgress: boolean;
            phase: string;
            targetTag: string | null;
            error: string | null;
          };
        }>('summary');

        const devices = Array.isArray(summary.devices) ? summary.devices : [];
        const onlineCount = devices.filter((d) => d.status === 'online').length;
        const warnings = Array.isArray(summary.schemaWarnings) ? summary.schemaWarnings : [];
        const upd = summary.updateStatus;

        ctx.root.replaceChildren();
        const wrap = el('div', 'rh-panel');

        const header = el('div', 'rh-header');
        const hTitle = el('div', 'rh-header-title');
        hTitle.append(
          el('h3', 'rh-title', '端云三段式链路诊断'),
          el('p', 'rh-subtitle', '实时查看独立边缘网关状态、待回收附件缓存与各端连接健康度'),
        );
        const refreshBtn = el('button', 'rh-btn rh-btn--sm', '刷新诊断');
        refreshBtn.type = 'button';
        refreshBtn.addEventListener('click', () => void render(), { signal: ctx.signal });
        header.append(hTitle, refreshBtn);
        wrap.append(header);

        const stats = el('div', 'rh-stats');
        stats.append(
          makeStatCard('边缘网关端口', summary.gatewayPort > 0 ? `:${summary.gatewayPort}` : '未启动', {
            mono: true,
            dot: summary.gatewayPort > 0 ? 'online' : undefined,
            hint: '/edge/ws · /edge/blobs',
          }),
          makeStatCard('在线边缘节点', `${onlineCount} / ${devices.length}`, {
            dot: onlineCount > 0 ? 'online' : undefined,
            hint: onlineCount > 0 ? 'WSS 心跳正常' : '当前无在线节点',
          }),
          makeStatCard('待回收 Blob', String(summary.pendingBlobs), {
            hint: '10 分钟孤儿自动 GC',
          }),
          makeStatCard('远端版本', upd?.serverVersion ? `v${upd.serverVersion}` : '—', {
            mono: true,
            dot: upd?.inProgress ? 'grace' : upd?.enabled ? 'online' : undefined,
            hint: upd?.inProgress
              ? `更新中 (${upd.phase})`
              : upd?.enabled
                ? '已开启 Release 联动更新'
                : '未开启自更新',
          }),
          makeStatCard('远端 LLM 延迟', summary.llmLatencyMs !== null ? `${summary.llmLatencyMs} ms` : '—', {
            mono: summary.llmLatencyMs !== null,
            hint: summary.llmLatencyMs !== null ? '探针实测' : '未接入探针回调',
          }),
        );
        wrap.append(stats);

        if (upd?.inProgress) {
          const updBanner = el('div', 'rh-banner rh-banner--warn');
          updBanner.append(el('span', undefined, `远端正在同步更新至 ${upd.targetTag || '新版本'}（阶段：${upd.phase}），完成后将自动重启。`));
          wrap.append(updBanner);
        } else if (upd?.phase === 'failed' && upd.error) {
          const errBanner = el('div', 'rh-banner rh-banner--error');
          errBanner.append(el('span', undefined, `上次远端更新（${upd.targetTag || ''}）失败：${upd.error}`));
          wrap.append(errBanner);
        }

        if (warnings.length > 0) {
          const warnBanner = el('div', 'rh-banner rh-banner--warn');
          warnBanner.append(el('span', undefined, `Schema 冲突告警（${warnings.length}）：${warnings.join('；')}`));
          wrap.append(warnBanner);
        } else {
          const okBanner = el('div', 'rh-banner rh-banner--ok');
          okBanner.append(el('span', undefined, '所有已接入设备的工具 Schema 校验通过，无冲突告警。'));
          wrap.append(okBanner);
        }

        const devSection = el('section', 'rh-section');
        const devHead = el('div', 'rh-section-head');
        const devTitle = el('h4', 'rh-section-title');
        devTitle.append(
          el('span', undefined, '节点链路明细'),
          el('span', 'rh-count-pill', String(devices.length)),
        );
        devHead.append(devTitle);
        devSection.append(devHead);

        const list = el('div', 'rh-list');
        if (devices.length === 0) {
          list.append(el('div', 'rh-empty', '暂无可诊断的边缘节点'));
        } else {
          for (const d of devices) {
            const isOnline = d.status === 'online';
            const row = el('div', 'rh-row');
            const main = el('div', 'rh-row-main');
            main.append(el('span', `rh-dot ${isOnline ? 'rh-dot--online' : 'rh-dot--grace'}`));
            const info = el('div', 'rh-row-info');
            info.append(
              el('div', 'rh-row-name', `${d.assignedAlias} · ${formatPlatform(d.platform)}`),
              el('div', 'rh-row-meta', `ID: ${shortId(d.deviceId)} · Epoch #${d.sessionEpoch ?? 0} · Worlds: ${d.worldCount}`),
            );
            main.append(info);
            const right = el('div', 'rh-row-right');
            right.append(el('span', `rh-badge ${isOnline ? 'rh-badge--ok' : 'rh-badge--warn'}`, isOnline ? '链路正常' : '宽限离线'));
            row.append(main, right);
            list.append(row);
          }
        }
        devSection.append(list);
        wrap.append(devSection);

        ctx.root.append(wrap);
      } catch (err) {
        ctx.root.replaceChildren();
        const wrap = el('div', 'rh-panel');
        const errBanner = el('div', 'rh-banner rh-banner--error');
        errBanner.append(el('span', undefined, `诊断信息读取失败：${err instanceof Error ? err.message : String(err)}`));
        wrap.append(errBanner);
        ctx.root.append(wrap);
      }
    };

    void render();

    const pollTimer = setInterval(() => {
      if (ctx.signal.aborted) return;
      const activeEl = document.activeElement;
      if (activeEl && ctx.root.contains(activeEl) && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'SELECT')) {
        return;
      }
      void render();
    }, 3000);
    ctx.signal.addEventListener('abort', () => clearInterval(pollTimer), { once: true });
  },
};

const logsPanel: WebUiPanel = {
  mount(ctx: WebUiPanelContext) {
    let limit = 100;

    const render = async () => {
      try {
        const data = await ctx.invoke<{
          coreLogs: string[];
          devices: Array<{ deviceId?: string; alias: string; status: string }>;
        }>('tail', [limit]);

        const logText = data.coreLogs.join('\n');
        ctx.root.replaceChildren();
        const wrap = el('div', 'rh-panel');

        const header = el('div', 'rh-header');
        const hTitle = el('div', 'rh-header-title');
        hTitle.append(
          el('h3', 'rh-title', '双端运行日志'),
          el('p', 'rh-subtitle', '查看远端 Core 近期日志与在线设备状态，支持一键复制或导出'),
        );

        const actions = el('div', 'rh-actions');
        for (const n of [50, 100, 200]) {
          const sizeBtn = el('button', `rh-btn rh-btn--sm${limit === n ? ' rh-btn--active' : ''}`, `${n} 行`);
          sizeBtn.type = 'button';
          sizeBtn.addEventListener(
            'click',
            () => {
              limit = n;
              void render();
            },
            { signal: ctx.signal },
          );
          actions.append(sizeBtn);
        }

        const copyBtn = el('button', 'rh-btn rh-btn--sm', '复制');
        copyBtn.type = 'button';
        copyBtn.disabled = !logText;
        copyBtn.addEventListener(
          'click',
          async () => {
            const ok = await copyText(logText);
            copyBtn.textContent = ok ? '已复制 ✓' : '复制失败';
            setTimeout(() => {
              copyBtn.textContent = '复制';
            }, 1800);
          },
          { signal: ctx.signal },
        );

        const exportBtn = el('button', 'rh-btn rh-btn--sm', '导出 .log');
        exportBtn.type = 'button';
        exportBtn.disabled = !logText;
        exportBtn.addEventListener(
          'click',
          () => {
            const blob = new Blob([logText], { type: 'text/plain;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `remote-hub-logs-${new Date().toISOString().replace(/[:.]/g, '-')}.log`;
            a.click();
            URL.revokeObjectURL(url);
          },
          { signal: ctx.signal },
        );

        const refreshBtn = el('button', 'rh-btn rh-btn--sm', '刷新');
        refreshBtn.type = 'button';
        refreshBtn.addEventListener('click', () => void render(), { signal: ctx.signal });

        actions.append(copyBtn, exportBtn, refreshBtn);
        header.append(hTitle, actions);
        wrap.append(header);

        const section = el('section', 'rh-section');
        const head = el('div', 'rh-section-head');
        const headTitle = el('h4', 'rh-section-title', '远端 Core 日志输出');
        const pills = el('div', 'rh-pill-group');
        if (data.devices.length === 0) {
          pills.append(el('span', 'rh-badge', '无在线设备'));
        } else {
          for (const d of data.devices) {
            const isOnline = d.status === 'online';
            pills.append(el('span', `rh-badge ${isOnline ? 'rh-badge--ok' : 'rh-badge--warn'}`, `${d.alias} · ${isOnline ? '在线' : '离线'}`));
          }
        }
        head.append(headTitle, pills);
        section.append(head);

        const pre = el('pre', 'rh-log-viewer', logText || '（暂无远端 Core 日志输出）');
        section.append(pre);
        wrap.append(section);

        ctx.root.append(wrap);
      } catch (err) {
        ctx.root.replaceChildren();
        const wrap = el('div', 'rh-panel');
        const errBanner = el('div', 'rh-banner rh-banner--error');
        errBanner.append(el('span', undefined, `读取日志失败：${err instanceof Error ? err.message : String(err)}`));
        wrap.append(errBanner);
        ctx.root.append(wrap);
      }
    };

    void render();
  },
};

const bundle = {
  panels: {
    devices: devicesPanel,
    diagnostics: diagnosticsPanel,
    logs: logsPanel,
  },
} satisfies WebUiClientBundle;

export default bundle;
