/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: strip-inline-data.ts の stripInlineDataForCompaction() の単体テスト。
// 圧縮（要約）リクエストに巨大な base64 画像を再送しないよう、画像ブロックを "[image]" テキストに
// 置き換える関数で、本番では fork-compact.ts から呼ばれる。
// 検証の観点: (1) 置換されること、(2) 入力オブジェクトを変更しない（イミュータブル）こと、
// (3) 画像が無いメッセージは同じ参照を再利用する（無駄なコピーをしない）こと。

import { describe, expect, it } from 'vitest';
import type { ModelStreamMessage } from '../provider/modelStreamRequest.js';
import { stripInlineDataForCompaction } from './strip-inline-data.js';

describe('stripInlineDataForCompaction', () => {
  // 【補足】user メッセージ直下の画像ブロックが '[image]' テキストに置き換わり、
  // 結果は新しいオブジェクト（not.toBe）で、元メッセージには base64 データが残っていることを確認する。
  it('replaces top-level images without mutating the original message', () => {
    const original: ModelStreamMessage = {
      role: 'user',
      content: [
        { type: 'text', text: 'inspect this' },
        {
          type: 'image',
          source: {
            type: 'base64',
            mediaType: 'image/png',
            data: 'large-base64-payload',
          },
        },
      ],
    };

    const result = stripInlineDataForCompaction([original]);

    expect(result[0]).not.toBe(original);
    expect(result[0]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'inspect this' },
        { type: 'text', text: '[image]' },
      ],
    });
    expect(JSON.stringify(original)).toContain('large-base64-payload');
  });

  // 【補足】tool ロール（ツール実行結果）内の画像も置換され、テキストは残ることを確認する。
  // 入力を Object.freeze で凍結しているので、もし関数が入力を書き換えようとすると
  // strict mode では TypeError になる。structuredClone で取った保存コピーとの比較でも非変更を二重に確認している。
  it('replaces images nested inside tool results and preserves text', () => {
    const original: ModelStreamMessage = Object.freeze({
      role: 'tool',
      toolCallId: 'tool-1',
      isError: false,
      content: Object.freeze([
        Object.freeze({ type: 'text', text: 'screenshot result' }),
        Object.freeze({
          type: 'image',
          source: Object.freeze({
            type: 'base64',
            mediaType: 'image/jpeg',
            data: 'large-base64-payload',
          }),
        }),
      ]),
    });
    const saved = structuredClone(original);

    const result = stripInlineDataForCompaction([original]);

    expect(result[0]).toEqual({
      role: 'tool',
      toolCallId: 'tool-1',
      isError: false,
      content: [
        { type: 'text', text: 'screenshot result' },
        { type: 'text', text: '[image]' },
      ],
    });
    expect(original).toEqual(saved);
  });

  // 【補足】画像を含まないメッセージは同じ参照（toBe）がそのまま返ることを確認する。
  // 参照を保つことで、呼び出し側（fork-compact.ts）が「変化なし」を安く判定できる。
  it('reuses messages that contain no inline media', () => {
    const user: ModelStreamMessage = {
      role: 'user',
      content: [{ type: 'text', text: 'hello' }],
    };
    const assistant: ModelStreamMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: 'hi' }],
    };

    const result = stripInlineDataForCompaction([user, assistant]);

    expect(result[0]).toBe(user);
    expect(result[1]).toBe(assistant);
  });
});
