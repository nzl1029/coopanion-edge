import type { ToolDef, World } from '../../../vendor/cortico/src/core/types.ts';
import type { PublicSceneSummary, ScopedPetFxApi } from '../../coopanion-edge/src/fx/pet-fx-host.ts';

export interface SceneSenseWorldOptions {
  petFx: Pick<ScopedPetFxApi, 'listScenes' | 'getPetState'>;
}

/**
 * 可选官方场景感知插件（`scene-sense`）：
 * - 按需安装，未安装时对基础 System Prefix 零占用；
 * - 消费 `host.petFx.listScenes()` 聚合返回当前可见的 `solid` / `semantic` 场景（`ghost` 场景自动隐身）与桌宠坐标，暴露单一 `pet_look_around` 工具。
 */
export function createSceneSenseWorld(opts: SceneSenseWorldOptions): World {
  return {
    id: 'scene-sense',
    envPromptVars: () => ({}),
    start: async () => {},
    stop: async () => {},
    tools: (): ToolDef[] => [
      {
        name: 'pet_look_around',
        description: 'Inspect visible interactive scenes and objects currently on the desktop around the pet.',
        tags: ['read'],
        parameters: {
          type: 'object',
          properties: {
            tag: {
              type: 'string',
              description: 'Optional tag filter for semantic scenes (e.g. "water", "plant").',
            },
          },
        },
        handler: async (args) => {
          const tagFilter = typeof args?.tag === 'string' && args.tag.trim() ? args.tag.trim().toLowerCase() : null;
          const all: PublicSceneSummary[] = opts.petFx.listScenes();
          const filtered = tagFilter
            ? all.filter((s) => s.visibility === 'semantic' && Array.isArray(s.tags) && s.tags.some((t) => t.toLowerCase() === tagFilter))
            : all;
          return JSON.stringify({
            pet: opts.petFx.getPetState(),
            count: filtered.length,
            scenes: filtered,
          });
        },
      },
    ],
  };
}
