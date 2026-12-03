/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Reply-loop counts per peer address. A human turn resets all counts. （ピアのアドレスごとの返信ループ回数。人間のターンが来るとすべての回数がリセットされる） */

// 【補足】このファイルの役割: 2 つのエージェント（セッション）が互いに返信し合って
// 無限ループになるのを防ぐ送信回数カウンター。
// - agents/teams/agent-team-tools.ts の SendMessage が送信前に peerSendAllowed()、成功後に notePeerSend() を呼ぶ
// - input/executor.ts が人間の入力を受けたときに noteHumanTurn() でリセットする
// 状態はモジュール変数の Map（プロセス内のシングルトン）として保持する。

/** Sends to one peer allowed between two human messages. （人間のメッセージ 2 つの間に、1 つのピアへ送ってよい回数） */
export const MAX_PEER_SENDS_WITHOUT_HUMAN = 3;

const sendsSinceHuman = new Map<string, number>();

/** A human message reached the model: every peer's count starts over. （人間のメッセージがモデルに届いた: 全ピアの回数を数え直す） */
export function noteHumanTurn(): void {
  sendsSinceHuman.clear();
}

/** Whether another send to `address` stays within the reply-loop limit. （`address` へもう 1 回送っても返信ループの上限内に収まるかどうか） */
export function peerSendAllowed(address: string): boolean {
  return (sendsSinceHuman.get(address) ?? 0) < MAX_PEER_SENDS_WITHOUT_HUMAN;
}

/** Counts a send that went out. Failed sends do not count. （送信できた 1 回を数える。失敗した送信は数えない） */
export function notePeerSend(address: string): void {
  sendsSinceHuman.set(address, (sendsSinceHuman.get(address) ?? 0) + 1);
}

// 【補足】テスト間で状態が漏れないよう、モジュール変数をリセットするテスト専用関数。
export function _resetOutboundTrackingForTest(): void {
  sendsSinceHuman.clear();
}
