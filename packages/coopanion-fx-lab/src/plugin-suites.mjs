/* 插件接口契约测试套件：完全通过官方 ScopedPetFxApi 调用，模拟真实第三方插件 */

export async function runPluginApiContractSuite(petFx, opts = {}) {
  const checks = [];
  const t0 = Date.now();
  const push = (name, ok, detail = '') => checks.push({ name, ok: Boolean(ok), detail });

  // 1. 宿主状态 & 特效清单读取
  const state0 = petFx.getPetState();
  push('getPetState', Boolean(state0 && typeof state0.x === 'number' && typeof state0.deviceId === 'string'), JSON.stringify(state0));
  const effects = petFx.listEffects();
  push('listEffects', Array.isArray(effects), `count=${effects.length}`);

  // 2. 常驻场景三档可见性（ghost / solid / semantic）+ patchScene + listScenes 过滤校验
  const ghostRec = petFx.upsertScene({
    sceneId: 'fxlab_ghost',
    effectId: 'lab_ambient_halo',
    visibility: 'ghost',
    anchor: 'pet-follow',
    layout: { x: 100, y: 100, width: 80, height: 80 },
  });
  const solidRec = petFx.upsertScene({
    sceneId: 'fxlab_solid',
    effectId: 'lab_ambient_halo',
    visibility: 'solid',
    collider: { x: 200, y: 300, w: 96, h: 64 },
  });
  const semRec = petFx.upsertScene({
    sceneId: 'fxlab_semantic',
    effectId: 'lab_ambient_halo',
    visibility: 'semantic',
    kind: 'portal',
    label: '测试传送阵',
    tags: ['fx-lab', 'magic'],
    collider: { x: 400, y: 320, w: 120, h: 120 },
  });
  const patched = petFx.patchScene('fxlab_semantic', { label: '已更新传送阵', state: { energy: 100 } });
  const visible = petFx.listScenes();
  const hasGhost = visible.some((s) => s.sceneId === 'fxlab_ghost');
  const hasSolid = visible.some((s) => s.sceneId === 'fxlab_solid' && s.visibility === 'solid');
  const hasSemantic = visible.some((s) => s.sceneId === 'fxlab_semantic' && s.visibility === 'semantic' && s.label === '已更新传送阵');
  push(
    'scene-visibility-and-patch',
    Boolean(ghostRec && solidRec && semRec && patched && !hasGhost && hasSolid && hasSemantic),
    `visible=${visible.length}, ghostHidden=${!hasGhost}, patchedRev=${patched?.rev ?? 0}`,
  );

  // 3. 场景事件总线：正常送达 + ghost 拒绝 + 超 16KB PAYLOAD_TOO_LARGE 门禁
  const received = [];
  const offScene = petFx.onSceneEvent((ev) => received.push(ev));
  const evOk = petFx.emitSceneEvent('fxlab_semantic', 'charge', { power: 42 });
  const evGhost = petFx.emitSceneEvent('fxlab_ghost', 'ping', { ok: true });
  const evTooBig = petFx.emitSceneEvent('fxlab_semantic', 'flood', { blob: 'A'.repeat(17000) });
  offScene();
  push(
    'scene-event-gates',
    Boolean(evOk.ok && received.length === 1 && !evGhost.ok && evGhost.code === 'GHOST_SCENE' && !evTooBig.ok && evTooBig.code === 'PAYLOAD_TOO_LARGE'),
    `ok=${evOk.ok}, received=${received.length}, ghost=${evGhost.code}, big=${evTooBig.code}`,
  );

  // 4. 桌宠控制权租约与偏移量（tryAcquirePetControl -> setPetOffset -> releasePetControl）
  const acquired = petFx.tryAcquirePetControl(1500);
  const offsetOk = petFx.setPetOffset(12, -8);
  const stateMoved = petFx.getPetState();
  const resetOk = petFx.setPetOffset(0, 0);
  const released = petFx.releasePetControl();
  push(
    'pet-control-lease-and-offset',
    Boolean(acquired && offsetOk && stateMoved.offsetX === 12 && stateMoved.offsetY === -8 && resetOk && released),
    `owner=${stateMoved.controllerOwnerId}, offset=(${stateMoved.offsetX},${stateMoved.offsetY})`,
  );

  // 5. play / stop 特效调用
  const playRes = await petFx.play({
    effectId: opts.effectId || 'lab_magic_bolt',
    durationMs: opts.durationMs || 420,
    wait: opts.wait !== false,
    params: { fromX: 0.4, fromY: 0.65, toX: 0.9, toY: 0.55, arcPx: 50, color: '#38bdf8' },
  });
  const stopOk = playRes.id ? petFx.stop(playRes.id) : false;
  push('play-and-stop', Boolean(playRes.ok && playRes.id), `id=${playRes.id}, stop=${stopOk}`);

  // 6. playChoreography 跨屏编排调用
  const choreoRes = await petFx.playChoreography({
    runId: `fxlab_choreo_${Date.now().toString(36)}`,
    steps: [
      { deviceId: state0.deviceId, effectId: 'lab_magic_bolt', phase: 'out', durationMs: 360, params: { fromX: 0.5, toX: 1.03, edgeRipple: 'right' } },
      { deviceId: opts.peerDeviceId || 'peer-mobile-B', effectId: 'lab_magic_bolt', phase: 'in', durationMs: 360, delayMs: opts.rttMs ?? 40, params: { fromX: -0.03, toX: 0.52, edgeRipple: 'left' } },
    ],
  });
  push('play-choreography', Boolean(choreoRes && choreoRes.ok), `runId=${choreoRes?.runId || ''}`);

  // 7. 场景移除与 owner 级全量清理
  const removedOne = petFx.removeScene('fxlab_solid');
  const clearedCount = petFx.clear();
  const afterClear = petFx.listScenes().filter((s) => s.sceneId.startsWith('fxlab_'));
  push(
    'remove-and-clear-owner',
    Boolean(removedOne && clearedCount >= 2 && afterClear.length === 0),
    `removedSolid=${removedOne}, cleared=${clearedCount}, remaining=${afterClear.length}`,
  );

  const failed = checks.filter((c) => !c.ok);
  return {
    ok: failed.length === 0,
    ownerId: petFx.ownerId,
    durationMs: Date.now() - t0,
    passed: checks.length - failed.length,
    failed: failed.length,
    checks,
  };
}
