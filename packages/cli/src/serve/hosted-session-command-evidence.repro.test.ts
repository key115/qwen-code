/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: issue #14063 の再現（repro）テスト。
// hosted-session-command-session.ts の sessionCommandEvidenceText() が返す
// 「返信が来ないまま終わったコマンド」についてモデル（メンバーエージェント）向けの回答文を検証する。
// この文言は hosted-workspace-tool-turn.ts（ライブの待ち）と hosted-runtime-recovery.ts
// （再起動後の再開・中断ターンの決着）の両方からツール結果としてモデルに返される。
// 問題だった点: member_message（他メンバーへのメッセージ送信）がタイムアウトしたとき、
// board_write 用の「ボードを読み直してから書き込みを繰り返せ」という案内が返り、モデルが
// メッセージを再送して受信者に重複配信してしまう恐れがあった。
// 【補足】it.each([...] as const) は Java の JUnit @ParameterizedTest に相当し、配列の各値で
// 同じテストを繰り返す。`as const` で要素がリテラル型（'accepting' | 'unknown'）になり、
// 関数の state 引数のユニオン型に合致する。テスト名の %s には値が埋め込まれる。

import { describe, expect, it } from 'vitest';
import { sessionCommandEvidenceText } from './hosted-session-command-session.js';

describe('issue #14063 member-message timeout guidance', () => {
  it.each(['accepting', 'unknown'] as const)(
    'does not suggest inspecting the board or resending for %s',
    // 【補足】配信結果が不明（accepting = リーダーに届いたが返信待ちで時間切れ / unknown = 結果不明）な
    // member_message では、「ボードを読み直せ」を言わず「再送するな」と明示し、受信者が既に受け取った
    // か後で受け取る可能性を伝えることを確認する。再送すると同じメッセージが二重に届くため。
    (state) => {
      const text = sessionCommandEvidenceText(state, 'member_message');

      expect(text).not.toMatch(/read the board/i);
      expect(text).toMatch(/do not send it again/i);
      expect(text).toMatch(/recipients.*(?:already|later)/i);
    },
  );

  it.each(['accepting', 'unknown'] as const)(
    'preserves non-message guidance for %s',
    // 【補足】修正が member_message 以外へ波及していないことの確認。board_read / board_write /
    // plan_submit では kind を省略したとき（既定値 'board_write'）と同じ文言になり、従来どおり
    // 「ボードを読み直せ」の案内が残っていること（書き込みの重複を避けるには再読込が正しい対処）。
    (state) => {
      for (const kind of [
        'board_read',
        'board_write',
        'plan_submit',
      ] as const) {
        expect(sessionCommandEvidenceText(state, kind)).toBe(
          sessionCommandEvidenceText(state),
        );
      }
      expect(sessionCommandEvidenceText(state)).toMatch(/read the board/i);
    },
  );

  it.each(['planned', 'rejected', 'cancelled'] as const)(
    'preserves the known non-delivery guidance for %s',
    // 【補足】planned（未送信）/ rejected（拒否）/ cancelled（取消）は「確実に配信されていない」状態
    // なので、kind が member_message でも文言は他の種別と同一のまま（種別ごとの分岐が無い）であることを確認。
    (state) => {
      expect(sessionCommandEvidenceText(state, 'member_message')).toBe(
        sessionCommandEvidenceText(state),
      );
    },
  );
});
