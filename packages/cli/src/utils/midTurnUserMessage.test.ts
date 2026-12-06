/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Part } from '@google/genai';
import {
  MID_TURN_INTERRUPT_USER_MESSAGE_PREFIX,
  MID_TURN_USER_MESSAGE_PREFIX,
  prefixMidTurnUserMessageParts,
} from './midTurnUserMessage.js';

// 【補足】このファイルの役割: midTurnUserMessage.ts の prefixMidTurnUserMessageParts() の単体テスト。
// この関数は「ツール実行中やモデル応答中（ターンの途中＝mid-turn）にユーザーが送ったメッセージ」の
// 先頭に `[User message received during tool execution]: ` のような接頭辞を付け、
// LLM に「これは割り込みで届いた発言だ」と分かるようにする。
// 主な呼び出し元: packages/cli/src/acp-integration/session/Session.ts、
// packages/cli/src/ui/hooks/use-llm-stream.ts、packages/cli/src/nonInteractiveCli.ts。
// Part は @google/genai の型で、LLM へ送るメッセージの 1 要素（テキスト・画像など）を表す。

describe('prefixMidTurnUserMessageParts', () => {
  // 【補足】parts が空配列のとき、Part が無いので表示用テキスト（displayText）から
  // テキスト Part を 1 つ作って返すことを確認する（メッセージが消えないようにするため）。
  it('returns a text-only part when parts normalize to empty', () => {
    expect(prefixMidTurnUserMessageParts([], 'fallback')).toEqual([
      { text: `${MID_TURN_USER_MESSAGE_PREFIX}fallback` },
    ]);
  });

  // 【補足】先頭がテキスト Part なら、新しい Part を足さずにそのテキストの前へ接頭辞を連結する。
  // 2 つ目以降の Part（'world'）は変更されないことも確認している。
  it('prepends the prefix to the first text part', () => {
    const parts: Part[] = [{ text: 'hello' }, { text: 'world' }];

    expect(prefixMidTurnUserMessageParts(parts, 'hello')).toEqual([
      { text: `${MID_TURN_USER_MESSAGE_PREFIX}hello` },
      { text: 'world' },
    ]);
  });

  // 【補足】先頭が画像（inlineData）のようにテキストを持たない Part の場合は、
  // 画像を書き換えられないので、接頭辞＋displayText のテキスト Part を前に追加する。
  it('prepends a text prefix before non-text first parts', () => {
    const imagePart: Part = {
      inlineData: { mimeType: 'image/png', data: 'abc' },
    };

    expect(prefixMidTurnUserMessageParts([imagePart], 'inspect this')).toEqual([
      { text: `${MID_TURN_USER_MESSAGE_PREFIX}inspect this` },
      imagePart,
    ]);
  });

  // 【補足】第 3 引数で接頭辞を差し替えられること（応答を中断した割り込み用の
  // MID_TURN_INTERRUPT_USER_MESSAGE_PREFIX など）を確認する。
  it('uses the given prefix instead of the default', () => {
    expect(
      prefixMidTurnUserMessageParts(
        [{ text: 'stop' }],
        'stop',
        MID_TURN_INTERRUPT_USER_MESSAGE_PREFIX,
      ),
    ).toEqual([{ text: `${MID_TURN_INTERRUPT_USER_MESSAGE_PREFIX}stop` }]);
  });
});
