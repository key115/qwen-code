/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  HookEventName,
  HookType,
  ConfigSource,
} from '../hooks/types.js';
import type { HookDefinition } from '../hooks/types.js';
import type { Config } from '../config/config.js';

/**
 * First-party goal-loop runtime hooks, always mounted by the hook registry.
 * The stop hook itself no-ops when no goal exists on disk, so mounting is
 * unconditional (there is no dynamic attach/detach API).
 *
 * Kept as a standalone module so hook-related tests can mock it to stay
 * environment-independent.
 *
 * 日本語
 * Goal ループ用のファーストパーティ（組み込み）ランタイム Hook。Hook レジストリに常にマウントされる。
 * ディスク上に Goal が無ければ Stop Hook 自体が何もしないため、無条件にマウントしてよい（動的に付け外しする API は無い）。
 *
 * Hook 関連のテストがこのモジュールをモックして環境非依存にできるよう、独立したモジュールにしている。
 *
 * 【補足】呼び出し元: packages/harness/core/src/hooks/hookRegistry.ts。
 * エージェントのターンが終わろうとする（Stop イベント）たびに GoalManager.goalLoopStopHook() が呼ばれ、
 * Goal が未達なら「継続せよ」というプロンプトを返して次のターンを自動で開始させる。
 */
export function getGoalHooksConfiguration(config: Config): Partial<
  Record<HookEventName, HookDefinition[]>
> {
  return {
    [HookEventName.Stop]: [
      {
        hooks: [
          {
            type: HookType.Runtime,
            name: 'goal-loop-stop',
            action: (input, options) =>
              config.getGoalManager().goalLoopStopHook(input, options),
            source: ConfigSource.System,
          },
        ],
      },
    ],
  };
}
