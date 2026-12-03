/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 把一次会话权限询问的落定事实写进 ask side channel 侧信道。
 *
 * 本通道由宿主对提示的应答落定，所以 `winnerParty` 记 `'prompt'`。
 *
 * 不记这条会丢拒绝元数据：执行门只有看到 `winnerParty === 'prompt'`，才把拒绝归成
 * `toolDenialKind: 'user-rejected'` 并带上拒绝理由。
 *
 * 日本語
 * セッションの権限確認（ask）が確定した事実を、ask サイドチャネル（side channel）に書き込む。
 *
 * このチャネルはホストがプロンプトに応答したことで確定するので、`winnerParty` には `'prompt'` を記録する。
 *
 * これを記録しないと拒否のメタデータが失われる: 実行ゲートは `winnerParty === 'prompt'` を見たときだけ、
 * 拒否を `toolDenialKind: 'user-rejected'` に分類し、拒否理由を添える。
 */

// 【補足】このファイルの役割:
// - 権限プロンプトに「誰が答えたか」（プロンプト = 人間 / PermissionRequest hook / 再チェック）を記録する小さなヘルパー。
// - 呼び出し元: host/sessionPermissionChannel.ts（ホストの権限応答を受けて settle する直前）。
// - 消費側: harness/core の tool-executor/streaming/pre-execution-gate.ts が askFacts.winnerParty を読み、
//   拒否が「ユーザーによる拒否」かどうかを判定する。
// - AskFactsStore の実体は harness/core の permissions/ask-handler/ask-facts.ts（ツール呼び出し ID をキーにした Map）。

import type { AskFactsStore } from '@qwen-code/core';

/**
 * 把一次询问落定折进执行门消费的 ask side channel 侧信道。
 *
 * 必须在 `settle(...)` 之前调用：执行门在结算后立刻读这份侧信道。
 *
 * 日本語
 * 1 回の ask の確定を、実行ゲートが消費する ask サイドチャネルへ反映する。
 *
 * 必ず `settle(...)` の前に呼ぶこと: 実行ゲートは確定（settle）直後にこのサイドチャネルを読むため。
 *
 * @param askFacts このセッション専用の AskFactsStore（セッション間で共有しない）
 * @param toolUseId 対象ツール呼び出しの ID（記録のキー）
 */
export function recordSessionAsk(
  askFacts: AskFactsStore,
  toolUseId: string,
): void {
  askFacts.record(toolUseId, { winnerParty: 'prompt' });
}
