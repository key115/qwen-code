/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: contract.ts の isBlankAgentText（エージェントの返答が実質的に空かの判定）の
// 単体テスト。空と判定された返答は空メッセージとして記録せず「応答なし」（スクワッドリーダーなら
// no_action）として扱われる。呼び出し元: packages/cli/src/serve/session-agents/orchestrator.ts。
// 同じ判定は web-shell の agent-message-details.tsx にも複製されている。
import { describe, expect, it } from 'vitest';
import { isBlankAgentText } from './contract.js';

describe('isBlankAgentText', () => {
  // 【補足】検証内容: 空文字・空白に加え、ゼロ幅スペース (U+200B) などの不可視文字だけの文字列も空とみなすこと。
  // String.prototype.trim() では U+200B が残る（= trim では判定できない）ことも明示的に確かめている。
  it('treats whitespace and invisible characters as no text', () => {
    expect(isBlankAgentText('')).toBe(true);
    expect(isBlankAgentText(' \n\t ')).toBe(true);
    // What real squad leaders answered with: `trim()` keeps it.
    //
    // 日本語
    // 実際のチームリーダーが返した文字です。trim() では残ります。
    expect('\u200B'.trim()).toBe('\u200B');
    expect(isBlankAgentText('\u200B')).toBe(true);
    expect(isBlankAgentText(' \u200B\u200C\u200D\u2060\uFEFF\u00AD \n')).toBe(
      true,
    );
  });

  // 【補足】検証内容: Unicode の Default_Ignorable_Code_Point プロパティに属する文字を
  // 網羅的に不可視として扱うこと（手作業の一覧ではなく正規表現の \p{...} で照合しているため）。
  it('treats every default-ignorable code point as invisible', () => {
    // Bidi marks, embeddings, isolates and invisible operators show nothing.
    //
    // 日本語
    // 双方向テキストの制御文字、埋め込みと分離の制御文字、不可視の演算子は画面に表示されません。
    expect(isBlankAgentText('\u200E')).toBe(true);
    expect(isBlankAgentText('\u200F\u061C\u180E')).toBe(true);
    expect(isBlankAgentText('\u202A\u202E\u2061\u2064\u2066\u2069')).toBe(true);
  });

  // 【補足】検証内容: 1 文字でも見える文字があれば空ではないこと。U+0600（アラビア数字記号）は
  // 書式文字 (Cf) だが字形を表示するので空扱いしない、という境界ケースを含む。
  it('keeps any visible character', () => {
    expect(isBlankAgentText('\u200Bok')).toBe(false);
    expect(isBlankAgentText('\u200Eok')).toBe(false);
    // A format character that renders a glyph is not blank.
    //
    // 日本語
    // 字形として表示する書式文字は、空として扱いません。
    expect(isBlankAgentText('\u0600')).toBe(false);
    expect(isBlankAgentText('.')).toBe(false);
    expect(isBlankAgentText('\u200B@alice\u200B')).toBe(false);
  });
});
