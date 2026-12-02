/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ENV_MAX_CONCURRENT_SUBAGENTS,
  ENV_MAX_SUBAGENT_SPAWN_DEPTH,
  positiveIntegerFromEnv,
} from '../config/brand.js';

// 【補足】このファイルの役割: サブエージェント（Agent ツールで起動される子エージェント）の
// 「入れ子の深さ上限」と「同時実行数上限」を一元管理する。
// 値は環境変数（ENV_MAX_SUBAGENT_SPAWN_DEPTH / ENV_MAX_CONCURRENT_SUBAGENTS、
// ../config/brand.ts でブランド接頭辞付きの名前が定義される）から読み、未設定・不正値なら既定値を使う。
// 主な利用箇所:
//   - agents/subagent-tool.ts: 深さ超過時に Agent ツール呼び出しを拒否、同時実行スロット数の決定
//   - agents/agent-setup.ts の buildSubagentRegistries(): 上限を超えた子から Agent ツールを隠す
//   - skills/inlineSkillActivation.ts: スキル実行時に Agent ツールを許可するかの判定

// 【補足】既定では深さ 1 = メインエージェントが子を 1 段だけ起動でき、子はさらに孫を起動できない。
export const DEFAULT_MAX_SUBAGENT_SPAWN_DEPTH = 1;
// 【補足】同時にスロットを保持できるサブエージェント実行数の既定値。
export const DEFAULT_MAX_CONCURRENT_SUBAGENTS = 20;

// 【補足】positiveIntegerFromEnv() は環境変数が正の安全な整数ならその値、そうでなければ既定値を返す。
// 呼ばれるたびに process.env を読むので、テストや実行中の環境変数変更も反映される。
export function getMaxSubagentSpawnDepth(): number {
  return positiveIntegerFromEnv(
    ENV_MAX_SUBAGENT_SPAWN_DEPTH,
    DEFAULT_MAX_SUBAGENT_SPAWN_DEPTH,
  );
}

/**
 * Whether an agent already nested `depth` levels deep may spawn one more.
 * Single home for the comparison: the Agent tool refuses the call at this
 * boundary, and registry setup hides the tool from children that are past it.
 *
 * 日本語
 * すでに `depth` 段ネストしているエージェントが、さらに 1 段子を起動してよいかを返す。
 * この比較を行う唯一の場所: Agent ツールはこの境界で呼び出しを拒否し、
 * レジストリ構築側は境界を超えた子からツール自体を隠す。
 * 【補足】depth はメインセッションが 0。例: 上限 1 なら depth=0 は起動可、depth=1 は不可。
 */
export function canSpawnSubagentAtDepth(depth: number): boolean {
  return depth < getMaxSubagentSpawnDepth();
}

// 【補足】同時実行サブエージェント数の上限。subagent-tool.ts で実行スロット確保時に参照される。
export function getMaxConcurrentSubagents(): number {
  return positiveIntegerFromEnv(
    ENV_MAX_CONCURRENT_SUBAGENTS,
    DEFAULT_MAX_CONCURRENT_SUBAGENTS,
  );
}
