/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { ModelPrompt } from '../modelStreamRequest.js';
import { applyPromptCachePolicy } from './customPromptCache.js';

// 【補足】このファイルの役割:
// applyPromptCachePolicy()（customPromptCache.ts）のテスト。プロンプトキャッシュ（prompt caching）とは、
// LLM API に「ここまでの入力は前回と同じなので再利用してよい」という目印（キャッシュの区切り点＝breakpoint、
// Anthropic API の cache_control）を付け、入力トークンの課金や処理時間を減らす仕組み。
// この関数はプロバイダーのキャッシュ方針（policy。undefined ならキャッシュ無効）に従って、
// メッセージの cacheControl を「追加・TTL（有効期間）の統一・削除」する。
// CustomModelProvider.inference() から送信直前に呼ばれる（customModelProviderFactory.test.ts 参照）。
// テスト名は中国語なので、各テストの上に日本語の意味を書いている。

// 【補足】tip は TTL 指定なしの区切り点（既定 5 分）。prompt() は system に 3 つのテキストブロック
// （安定部分・動的部分・空文字）、user に既に区切り点付きのブロックを持つ基本の入力を作る。
const tip = { type: 'ephemeral' } as const;

function prompt(): ModelPrompt {
  return {
    messages: [
      {
        role: 'system',
        content: [
          { type: 'text', text: 'stable' },
          { type: 'text', text: 'dynamic' },
          { type: 'text', text: '' },
        ],
      },
      { role: 'user', content: [{ type: 'text', text: 'q', cacheControl: tip }] },
    ],
  };
}

describe('applyPromptCachePolicy', () => {
  // 【補足】テスト名の意味: ツール結果メッセージ外側の区切り点は TTL の書き換えと削除に対応し、
  // 本文（content。文字列でもブロック配列でも）はそのまま保つ。
  // 加えて、変更不要なら同じオブジェクトを返すこと、元の入力を破壊的に変更しないこと
  // （structuredClone で取ったコピーと比較）も確認する。
  it.each(['result', [{ type: 'text', text: 'result' }]] as const)(
    '工具结果外层断点支持 TTL 改写及关闭，正文保持原状：%j',
    (content) => {
      const input: ModelPrompt = {
        messages: [
          {
            role: 'tool',
            toolCallId: 'read',
            content,
            cacheControl: tip,
          },
        ],
      };
      const saved = structuredClone(input);
      const policy = { type: 'ephemeral', ttl: '1h' } as const;
      expect(applyPromptCachePolicy(input, policy).messages[0]).toEqual({
        ...input.messages[0],
        cacheControl: policy,
      });
      const disabled = applyPromptCachePolicy(input, undefined);
      expect(disabled.messages[0]).toEqual({
        role: 'tool',
        toolCallId: 'read',
        content,
      });
      expect(applyPromptCachePolicy(disabled, undefined)).toBe(disabled);
      expect(input).toEqual(saved);
    },
  );

  // 【補足】テスト名の意味: キャッシュ有効時は system の「最後の空でないブロック」（ここでは 'dynamic'）に
  // 区切り点を追加し、既存の区切り点（user 側）の TTL も方針に合わせて統一する。
  it('开启时在 system 末个非空块补断点，并统一已有断点的 TTL', () => {
    const cacheControl = { type: 'ephemeral', ttl: '1h' } as const;
    expect(applyPromptCachePolicy(prompt(), cacheControl).messages).toEqual([
      {
        role: 'system',
        content: [
          { type: 'text', text: 'stable' },
          { type: 'text', text: 'dynamic', cacheControl },
          { type: 'text', text: '' },
        ],
      },
      { role: 'user', content: [{ type: 'text', text: 'q', cacheControl }] },
    ]);
  });

  // 【補足】テスト名の意味: 文字列の system はブロック 1 個に変換して区切り点を付ける。対象は
  // 先頭から連続する system メッセージのうち最後の 1 件（'second'）だけで、user の後の system は対象外。
  it('字符串 system 转为带断点的单个文本块，只标记连续前置 system 的最后一条', () => {
    const result = applyPromptCachePolicy(
      {
        messages: [
          { role: 'system', content: 'first' },
          { role: 'system', content: 'second' },
          { role: 'user', content: 'q' },
          { role: 'system', content: 'later' },
        ],
      },
      tip,
    );
    expect(result.messages).toEqual([
      { role: 'system', content: 'first' },
      {
        role: 'system',
        content: [{ type: 'text', text: 'second', cacheControl: tip }],
      },
      { role: 'user', content: 'q' },
      { role: 'system', content: 'later' },
    ]);
  });

  // 【補足】テスト名の意味: キャッシュ無効時は上流（呼び出し側）が付けた区切り点を削除するが、
  // system メッセージは書き換えない（同一オブジェクトのまま）。
  it('关闭时清除上游断点，不改写 system', () => {
    const input = prompt();
    const result = applyPromptCachePolicy(input, undefined);
    expect(result.messages[0]).toBe(input.messages[0]);
    expect(result.messages[1]).toStrictEqual({
      role: 'user',
      content: [{ type: 'text', text: 'q' }],
    });
  });

  // 【補足】テスト名の意味: 書き換えが不要なら元の prompt オブジェクトをそのまま返す（無駄なコピーをしない）。
  it('无需改写时返回原 prompt', () => {
    const input: ModelPrompt = { messages: [{ role: 'user', content: 'q' }] };
    expect(applyPromptCachePolicy(input, undefined)).toBe(input);
  });

  // 【補足】テスト名の意味: ツール結果の内部ブロックにある区切り点も、外側の区切り点と一緒に書き換え・削除される。
  it('工具结果原有内部断点与整体断点一起改写或清除', () => {
    const input: ModelPrompt = {
      messages: [
        {
          role: 'tool',
          toolCallId: 'read',
          cacheControl: tip,
          content: [{ type: 'text', text: 'result', cacheControl: tip }],
        },
      ],
    };
    const cacheControl = { type: 'ephemeral', ttl: '1h' } as const;
    expect(applyPromptCachePolicy(input, cacheControl).messages[0]).toEqual({
      role: 'tool',
      toolCallId: 'read',
      cacheControl,
      content: [{ type: 'text', text: 'result', cacheControl }],
    });
    expect(applyPromptCachePolicy(input, undefined).messages[0]).toEqual({
      role: 'tool',
      toolCallId: 'read',
      content: [{ type: 'text', text: 'result' }],
    });
  });
});
