/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Turn } from '../domain/interface/turn/turn.js';
import type { TurnStamp } from '../domain/interface/stamp/turn-stamp.js';
import { TurnImpl } from '../domain/impl/turn/turn-impl.js';
import { buildMessage } from './message-factory.js';

// 【補足】このファイルの役割: Turn（ユーザー入力 1 回分のまとまり）の組み立て。
// - buildTurn(): TurnStamp から 1 ターンを作る（session-factory.ts で stamp.turns がある場合に使用）。
// - groupMessagesIntoTurns(): 平坦なメッセージ列を promptId でターンに分割する
//   （session-factory.ts や、セッション実装の rebuildTurns() 等から使われる）。
// 共通で、user メッセージの payload からプロンプト本文・入力モードを取り出し、
// system メッセージの subtype === 'compact_boundary' があればコンパクション境界のターンとみなす。

/**
 * Builds a fully populated {@link Turn} from a stamp.
 *
 * Default-value logic and field assignment live here, not in the
 * {@link TurnImpl} constructor, keeping the implementation class empty
 * after `new` and letting this factory own the aggregate construction policy.
 *
 * 日本語
 * スタンプから、全フィールドを埋めた Turn を組み立てる。
 *
 * 既定値の決定とフィールド代入は TurnImpl のコンストラクターではなくここで行う。
 * 実装クラスは `new` 直後は空のままにし、集約の組み立て方針はこのファクトリーが持つ。
 * 【補足】promptText が渡されなければ、最初の user メッセージの payload から本文と入力モードを導出する。
 */
export function buildTurn(stamp: TurnStamp): Turn {
  const turn = new TurnImpl();
  turn.promptId = stamp.promptId ?? '';
  turn.sessionId = stamp.sessionId ?? '';
  turn.requestSetId = stamp.requestSetId;
  turn.promptText = stamp.promptText ?? '';
  turn.inputMode = stamp.inputMode ?? 'prompt';
  turn.agentId = stamp.agentId;

  if (stamp.messages) {
    turn.messages = stamp.messages.map((messageStamp) =>
      buildMessage(messageStamp),
    );
  }

  if (!turn.promptText && turn.messages.length > 0) {
    const user = turn.messages.find((m) => m.getRole() === 'user');
    if (user) {
      turn.promptText = extractPromptText(user);
      turn.inputMode = extractInputMode(user);
    }
  }

  turn.compactBoundary = turn.messages.some(
    (m) =>
      m.getRole() === 'system' &&
      m.getPayload()?.['subtype'] === 'compact_boundary',
  );

  return turn;
}

/**
 * Groups a flat message chain into turns by {@link promptId}.
 *
 * Messages without a promptId are attached to the most recent turn that has
 * one. If no preceding turn exists, each orphan message becomes its own
 * single-message turn so the chain is never lost.
 *
 * 日本語
 * 平坦なメッセージチェーンを promptId ごとのターンにまとめる。
 *
 * promptId を持たないメッセージは、直近の（promptId を持つ）ターンに付け加える。
 * 先行するターンが無い場合は、孤立したメッセージをそれぞれ 1 メッセージだけのターンにし、
 * チェーンが失われないようにする。
 *
 * 【補足】処理の流れ（例: [u1(p1), a1(なし), u2(p2)] → [[u1, a1], [u2]]）:
 * 1. 新しい promptId が現れたら新しいターンを開始する。
 * 2. promptId が無い（または現在と同じ）メッセージは現在のターンに追加する。
 * 3. 現在のターンが無ければ、孤立メッセージ用の合成ターンを作る（promptId が無ければ uuid を代用）。
 * 4. 最後に各ターンについて、user メッセージからプロンプト本文・入力モード・requestSetId を補い、
 *    コンパクション境界かどうかを判定する。
 * 【補足】ステップ 3 の合成ターンは以後 currentTurn になるので、後続の promptId 無しメッセージもそこへ入る。
 */
export function groupMessagesIntoTurns(
  messages: ReadonlyArray<import('../domain/interface/message/message.js').Message>,
  sessionId?: string,
): Turn[] {
  const turns: Turn[] = [];
  let currentTurn: TurnImpl | undefined;

  for (const message of messages) {
    const promptId = message.getPromptId();

    if (promptId && promptId !== currentTurn?.promptId) {
      currentTurn = new TurnImpl();
      currentTurn.promptId = promptId;
      currentTurn.sessionId = sessionId ?? message.getSessionId();
      currentTurn.requestSetId = message.getRequestSetId();
      currentTurn.agentId = message.getAgentId();
      currentTurn.messages = [message];
      turns.push(currentTurn);
      continue;
    }

    if (currentTurn) {
      currentTurn.messages = [...currentTurn.messages, message];
      if (!currentTurn.promptId && promptId) {
        currentTurn.promptId = promptId;
      }
      continue;
    }

    // Orphan message: create a synthetic single-message turn.
    // 孤立メッセージ: 1 メッセージだけの合成ターンを作る。
    const orphan = new TurnImpl();
    orphan.promptId = promptId ?? message.getUuid();
    orphan.sessionId = sessionId ?? message.getSessionId();
    orphan.agentId = message.getAgentId();
    orphan.messages = [message];
    turns.push(orphan);
    currentTurn = orphan;
  }

  // 【補足】turns 配列は Turn 型だが、中身はすべてこの関数で new した TurnImpl なのでダウンキャストしてよい。
  for (const turn of turns) {
    const impl = turn as TurnImpl;
    const user = impl.messages.find((m) => m.getRole() === 'user');
    if (user) {
      impl.promptText = extractPromptText(user);
      impl.inputMode = extractInputMode(user);
      if (!impl.requestSetId) {
        impl.requestSetId = user.getRequestSetId();
      }
    }
    impl.compactBoundary = impl.messages.some(
      (m) =>
        m.getRole() === 'system' &&
        m.getPayload()?.['subtype'] === 'compact_boundary',
    );
  }

  return turns;
}

// 【補足】プロンプト本文の取り出し。優先順位: payload.humanInput.text → payload.content（文字列のとき）→ ''。
function extractPromptText(
  message: import('../domain/interface/message/message.js').Message,
): string {
  const payload = message.getPayload();
  if (!payload) {
    return '';
  }
  const humanInput = payload['humanInput'];
  if (isHumanInputWithText(humanInput)) {
    return humanInput.text;
  }
  const content = payload['content'];
  if (typeof content === 'string') {
    return content;
  }
  return '';
}

interface HumanInputWithText {
  readonly text: string;
}

// 【補足】ユーザー定義型ガード（`value is T`）。true を返した後の分岐では、コンパイラーが value を
// HumanInputWithText として扱う。Java の instanceof + キャストを、構造（text が文字列か）で判定する版。
function isHumanInputWithText(value: unknown): value is HumanInputWithText {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { text } = value as { text?: unknown };
  return typeof text === 'string';
}

// 【補足】入力モードの取り出し。payload.humanInput.mode が 'prompt' / 'bash' ならそれを、それ以外は 'prompt'。
function extractInputMode(
  message: import('../domain/interface/message/message.js').Message,
): 'prompt' | 'bash' {
  const payload = message.getPayload();
  if (!payload) {
    return 'prompt';
  }
  const humanInput = payload['humanInput'];
  if (
    typeof humanInput === 'object' &&
    humanInput &&
    'mode' in humanInput &&
    (humanInput['mode'] === 'prompt' || humanInput['mode'] === 'bash')
  ) {
    return humanInput['mode'];
  }
  return 'prompt';
}
