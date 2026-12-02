/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 応答が長引いているとき、スピナー（処理中表示）に /btw コマンド
// （メインの応答を止めずに補助的な質問をする機能）のヒントを出すかどうかを判定する。
// 呼び出し元: packages/cli/src/ui/AppContainer.tsx。関連: ./btw-view.ts（/btw の表示内容）、
// ../../services/tips/（ヒントの表示履歴）。
import type { TipHistory } from '../../services/tips/index.js';
import { StreamingState } from '../types.js';

/** Seconds a turn must run before the spinner suggests /btw. （スピナーが /btw を勧めるまでにターンが経過している必要のある秒数。） */
export const BTW_TIP_MIN_ELAPSED_SECONDS = 30;

/**
 * The spinner suggests /btw during long turns until the user has tried it.
 * `tipHistory` is null when tips are disabled. `WaitingForConfirmation` keeps
 * the turn's elapsed time, but its spinner phrase is the only text announcing
 * that state, so the tip must not replace it.
 *
 * 日本語
 * ユーザーが一度 /btw を試すまで、長いターンの間はスピナーが /btw を勧める。
 * ヒントが無効な場合 `tipHistory` は null。`WaitingForConfirmation`（ツール承認待ち）でも
 * ターンの経過時間は保たれるが、その状態を知らせる文言はスピナーの文言だけなので、
 * ヒントでそれを置き換えてはならない。
 * 【補足】判定条件（すべて満たすと true）:
 *   1. 応答中（StreamingState.Responding）である
 *   2. ヒントが有効（tipHistory が null でない）
 *   3. /btw をまだ一度も使っていない（btwUseCount === 0）
 *   4. 経過時間が BTW_TIP_MIN_ELAPSED_SECONDS 以上
 * 引数はオブジェクトの分割代入（destructuring）で受け取る。名前付き引数のように使える。
 * `Pick<TipHistory, 'btwUseCount'>` は TipHistory から btwUseCount だけを抜き出した型で、
 * テストでは最小限のオブジェクトを渡せる。
 */
export function shouldShowBtwTip({
  tipHistory,
  elapsedTime,
  streamingState,
}: {
  tipHistory: Pick<TipHistory, 'btwUseCount'> | null;
  elapsedTime: number;
  streamingState: StreamingState;
}): boolean {
  return (
    streamingState === StreamingState.Responding &&
    tipHistory !== null &&
    tipHistory.btwUseCount === 0 &&
    elapsedTime >= BTW_TIP_MIN_ELAPSED_SECONDS
  );
}
