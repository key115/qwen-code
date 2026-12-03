/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { stripThoughtSignaturesFromMessages } from './conversation-history.js';
import { cloneUsage } from '../provider/empty-usage.js';
import { createAssistantMessage, createUserMessage } from './conversions.js';

// 【補足】このファイルの役割: conversation-history.ts の stripThoughtSignaturesFromMessages() のテスト。
// この関数は、会話履歴のアシスタントメッセージに含まれる thinking ブロックの思考署名
// （thought signature: プロバイダーが思考内容の正当性を検証するための署名文字列）を '' に置き換える。
// 主な呼び出し元は agents/subagent-fork-context.ts（サブエージェントへ履歴をフォークする時）など。
// 別プロバイダーが発行した署名を送るとリクエストが拒否されるため、その前処理として使われる。
// 検証の観点は 2 つ:
//   1. 変更不要なら「同じ配列・同じオブジェクト」を返す（無駄なコピーをしない／呼び出し側が === で変化検出できる）
//   2. 変更が必要なら元オブジェクトを書き換えず、新しいオブジェクトを返す（イミュータブル更新）

describe('stripThoughtSignaturesFromMessages', () => {
  // 【補足】テスト名（中国語）の訳: 「消去すべき署名がない場合、メッセージと配列の同一性（identity）を保つ」。
  // toBe は Java の == と同じ参照比較（toEqual が equals 相当の値比較）。
  // Object.freeze した readonly 配列でも、書き換えを試みず同じ参照が返ることを確認している。
  it('没有需要清除的签名时保留消息和数组身份', () => {
    const user = createUserMessage('hello');
    const messages = [user];

    expect(stripThoughtSignaturesFromMessages(messages)).toBe(messages);
    expect(messages[0]).toBe(user);
    const readonlyMessages = Object.freeze([user]);
    expect(stripThoughtSignaturesFromMessages(readonlyMessages)).toBe(
      readonlyMessages,
    );
  });

  // 【補足】署名付き thinking ブロックを持つアシスタントメッセージで、署名が '' に置き換わることを検証する。
  // usage はスネークケース（input_tokens 等）の cloneUsage() をキャメルケースに詰め替えている（即時実行関数）。
  // 全階層を Object.freeze しておくのがポイント: 実装が元オブジェクトを直接書き換えると
  // （strict mode の ESM では）TypeError になるため、「コピーして更新している」ことを保証できる。
  it('strips thinking signatures from runtime assistant messages', () => {
    const assistant = createAssistantMessage({
      messageId: 'msg-2',

      model: 'test-model',
      stopReason: 'end_turn',

      usage: ((value) => ({
        inputTokens: value.input_tokens,
        outputTokens: value.output_tokens,
        cacheReadInputTokens: value.cache_read_input_tokens,
        cacheCreationInputTokens: value.cache_creation_input_tokens,
      }))(cloneUsage()),
      blocks: [
        {
          type: 'thinking',
          thinking: 'private reasoning',
          signature: 'sig-1',
        },
        { type: 'text', text: 'visible output' },
      ],
    });

    Object.freeze(assistant.message.content[0]);
    Object.freeze(assistant.message.content);
    Object.freeze(assistant.message);
    Object.freeze(assistant);
    const messages = Object.freeze([assistant]);
    const sanitized = stripThoughtSignaturesFromMessages(messages);
    expect(sanitized).not.toBe(messages);
    const thinkingBlock =
      sanitized[0]?.type === 'assistant'
        ? sanitized[0].message.content[0]
        : undefined;

    expect(thinkingBlock).toEqual({
      type: 'thinking',
      thinking: 'private reasoning',
      signature: '',
    });
    // 【補足】戻り値は新オブジェクトで、元の assistant の署名 'sig-1' はそのまま残っていること（非破壊）。
    expect(sanitized[0]).not.toBe(assistant);
    expect(assistant.message.content[0]).toEqual({
      type: 'thinking',
      thinking: 'private reasoning',
      signature: 'sig-1',
    });
  });
});
