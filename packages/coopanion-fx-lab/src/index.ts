import type { ToolDef, World } from '../../../vendor/cortico/src/core/types.ts';
import type { ScopedPetFxApi } from '../../coopanion-edge/src/fx/pet-fx-host.ts';
import { SUITES } from '../scenarios.mjs';
import { runPluginApiContractSuite } from './plugin-suites.mjs';

export interface FxLabWorldContext {
  cfg?: Record<string, unknown>;
  petFx?: ScopedPetFxApi;
  log?: { info?: (msg: string) => void; warn?: (msg: string) => void };
}

/**
 * FX Lab 官方测试插件（标准 Cortico World 插件）：
 * - 位于 `packages/coopanion-fx-lab/`，与 `coopanion-scene-sense` 等插件同级；
 * - 完全通过宿主注入的 `ctx.petFx`（`ScopedPetFxApi`）发起特效播放、常驻场景管理、事件总线与跨屏编排调用；
 * - 自带 `fx/effects/*.js` 插件特效目录，由 Edge `onPluginFxDir` 自动挂载隔离。
 */
export function createFxLabWorld(ctx: FxLabWorldContext): World {
  const petFx = ctx.petFx;

  return {
    id: 'fx-lab',
    envPromptVars: () => ({}),
    start: async () => {
      ctx.log?.info?.('[fx-lab] world plugin started');
    },
    stop: async () => {
      petFx?.clear();
    },
    tools: (): ToolDef[] => [
      {
        name: 'fx_lab_list_suites',
        description: 'List all available FX Lab verification suites and registered runtime effects.',
        tags: ['read'],
        parameters: { type: 'object', properties: {} },
        handler: async () => JSON.stringify({
          suites: SUITES,
          effects: petFx ? petFx.listEffects() : [],
          pet: petFx ? petFx.getPetState() : null,
        }),
      },
      {
        name: 'fx_lab_run_contract',
        description: 'Run the ScopedPetFxApi plugin contract suite against the live host (play, playChoreography, persistent scenes, pet control lease, scene event gates, cleanup).',
        tags: ['write'],
        parameters: {
          type: 'object',
          properties: {
            effectId: { type: 'string', description: 'Optional effect ID to test via petFx.play()' },
            durationMs: { type: 'number', description: 'Effect duration in milliseconds' },
            peerDeviceId: { type: 'string', description: 'Optional peer device ID for cross-screen choreography' },
          },
        },
        handler: async (args) => {
          if (!petFx) {
            return JSON.stringify({ ok: false, error: 'ScopedPetFxApi (ctx.petFx) not injected by host' });
          }
          const report = await runPluginApiContractSuite(petFx, {
            effectId: typeof args?.effectId === 'string' ? args.effectId : undefined,
            durationMs: typeof args?.durationMs === 'number' ? args.durationMs : undefined,
            peerDeviceId: typeof args?.peerDeviceId === 'string' ? args.peerDeviceId : undefined,
          });
          return JSON.stringify(report);
        },
      },
      {
        name: 'fx_lab_cleanup',
        description: 'Clean up all persistent scenes and active effects owned by the FX Lab plugin.',
        tags: ['write'],
        parameters: { type: 'object', properties: {} },
        handler: async () => {
          const cleared = petFx ? petFx.clear() : 0;
          return JSON.stringify({ ok: true, cleared });
        },
      },
    ],
  };
}

export default {
  id: 'fx-lab',
  label: 'FX Lab',
  defaults: () => ({ enabled: true }),
  create: (ctx: FxLabWorldContext) => createFxLabWorld(ctx),
};
