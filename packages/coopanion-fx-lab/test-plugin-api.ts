/* 使用真实的 PetFxHost（packages/coopanion-edge/src/fx/pet-fx-host.ts）挂载 coopanion-fx-lab 插件并执行全套 ScopedPetFxApi 契约验证 */
import { PetFxHost } from '../coopanion-edge/src/fx/pet-fx-host.ts';
import plugin from './src/index.ts';

async function main() {
  const dispatched: Array<Record<string, unknown>> = [];
  const host = new PetFxHost({
    deviceId: 'pc-edge-A',
    dispatchToRenderer: (cmd) => { dispatched.push(cmd); },
    listEffects: () => ['lab_magic_bolt', 'lab_ambient_halo', 'stardust_stream', 'real_dust_warp'],
    playEffect: async (opts) => ({ ok: true, id: opts.id || 'fx_live_1' }),
    playChoreography: async (spec) => ({
      ok: true,
      runId: spec.runId || 'choreo_live_1',
      leadMs: 40,
      readyDeviceIds: ['pc-edge-A', 'peer-mobile-B'],
      lanSyncedDeviceIds: ['peer-mobile-B'],
      cloudFallbackDeviceIds: [],
      measuredHalfRttMs: { 'peer-mobile-B': 20 },
    }),
    stopEffect: () => true,
  });

  // 按 Edge LocalExtensionSubsystem 真实挂载方式注入 scoped petFx
  const world = plugin.create({ petFx: host.scope(`world:${plugin.id}`) });
  await world.start();

  const runTool = world.tools().find((t) => t.name === 'fx_lab_run_contract');
  if (!runTool) throw new Error('fx_lab_run_contract tool not found');

  const raw = await runTool.handler({ effectId: 'lab_magic_bolt', durationMs: 360 });
  const report = JSON.parse(String(raw));
  await world.stop();
  host.dispose();

  console.log(`\nFX Lab 真实 PetFxHost 插件接口契约测试 (${report.durationMs}ms, owner=${report.ownerId})`);
  console.log(`渲染层指令派发: ${dispatched.length} 条 | 通过: ${report.passed}/${report.checks.length}`);
  for (const c of report.checks) {
    console.log(`  ${c.ok ? 'PASS' : 'FAIL'}  ${c.name.padEnd(30)}  ${c.detail}`);
  }
  process.exit(report.ok ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
