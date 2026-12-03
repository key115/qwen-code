/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';

/**
 * Whether everything a cancelled turn left behind its prompt can go with it.
 * Thoughts count as nothing: cancelling mid-reasoning is exactly when taking
 * the prompt back matters, and the TUI's restore-on-cancel treats them the
 * same way. An answer, a tool call, shell output, a permission request or a
 * later user message all keep the turn.
 *
 * Only meaningful once the daemon has settled the turn: until its terminal
 * event arrives, "nothing received yet" is not "nothing produced".
 *
 * 日本語
 * キャンセルされたターン（ユーザーの 1 回の送信に対するエージェントの応答 1 往復）が、
 * プロンプトの後ろに残したものをプロンプトと一緒に片付けてよいか（＝実質何も生成していないか）を判定する。
 * 思考（thought）は「何もない」とみなす。推論の途中でキャンセルしたときこそ、
 * プロンプトを入力欄に取り戻したい場面であり、TUI のキャンセル時復元も同じ扱いをしている。
 * 回答、ツール呼び出し、シェル出力、権限確認リクエスト、後続のユーザーメッセージのどれかがあれば
 * そのターンは残す。
 *
 * デーモンがターンを確定させた後でのみ意味を持つ。終了イベントが届くまでは、
 * 「まだ何も受け取っていない」は「何も生成されなかった」と同じではない。
 *
 * 【補足】呼び出し元: App.tsx（キャンセル後にプロンプトを入力欄へ戻し、履歴から
 * そのターンを消すかを決める）。status / error / debug / prompt_cancelled も
 * 「内容のないブロック」として扱われる。
 */
export function cancelledTurnProducedNothing(
  blocksAfterPrompt: readonly DaemonTranscriptBlock[],
): boolean {
  return blocksAfterPrompt.every(
    (block) =>
      block.kind === 'thought' ||
      block.kind === 'status' ||
      block.kind === 'error' ||
      block.kind === 'debug' ||
      block.kind === 'prompt_cancelled',
  );
}
