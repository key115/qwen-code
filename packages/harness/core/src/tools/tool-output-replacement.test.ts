/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: tool-output-replacement.ts の projectToolOutputReplacementToLlmContent() のテスト。
// フック等がツールの出力を差し替えるとき、Anthropic 互換の「意味ブロック」形式
// （{ type: 'text', text } や { type: 'image', source: { base64 ... } }）で渡される。
// それを LLM 送信用の GenAI 形式のパーツ（{ text } / { inlineData }）に変換（射影）できるかを検証する。
// 呼び出し元: packages/harness/core/src/core/coreToolHookTriggers.ts（フックによる出力差し替え時）。
import { describe, expect, it } from 'vitest';
import { projectToolOutputReplacementToLlmContent } from './tool-output-replacement.js';

describe('tool output replacement', () => {
  // 【補足】テキストブロックの _meta のような余分なフィールドは捨て、画像は inlineData に変換される。
  it('projects Anthropic-compatible semantic blocks into GenAI model parts', () => {
    expect(
      projectToolOutputReplacementToLlmContent([
        { type: 'text', text: 'replacement text', _meta: { hidden: true } },
        {
          type: 'image',
          source: {
            type: 'base64',
            media_type: 'image/png',
            data: 'aW1hZ2U=',
          },
        },
      ]),
    ).toEqual([
      { text: 'replacement text' },
      { inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } },
    ]);
  });

  // 【補足】空の差し替えは空配列のまま返す。「出力なし」の扱いは後段の別処理に任せるため、ここで補完しない。
  it('keeps an empty semantic replacement empty for the later no-output mapper', () => {
    expect(projectToolOutputReplacementToLlmContent([])).toEqual([]);
  });
});
