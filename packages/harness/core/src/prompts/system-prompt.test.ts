/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, expectTypeOf, it } from 'vitest';
import type { QueryParams } from '../core/agent-loop.js';
import type { PromptBuildResult, SystemPrompt } from './types.js';
import {
  appendSystemPromptText,
  systemPromptFromText,
  systemPromptToText,
} from './system-prompt.js';

// 【補足】このファイルの役割: system-prompt.ts の「システムプロンプトの表現形式」の単体テスト。
// システムプロンプトは単なる文字列ではなく、テキストブロックの配列（SystemPrompt 型:
// [{ type: 'text', text: ... }, ...]）として扱う。ブロック単位にしておくと、
// stable / dynamic の境界を保ったまま LLM API に渡せ、プロンプトキャッシュを効かせやすい。
// - systemPromptFromText(): 文字列 → ブロック配列
// - systemPromptToText(): ブロック配列 → 文字列（ブロック間は空行 \n\n で連結）
// - appendSystemPromptText(): 末尾ブロックに追記した新しい配列を返す（元の配列は変更しない）

describe('system prompt representation', () => {
  // 【補足】型レベルのテスト（expectTypeOf は実行時ではなくコンパイル時の型を検査する）。
  // - string は SystemPrompt 型として受け付けない
  // - モデル呼び出しの引数（QueryParams['systemPrompt']）の型は SystemPrompt | undefined
  // - 組み立て結果（PromptBuildResult）に text プロパティが無い
  // うっかり文字列のまま渡してブロック境界（キャッシュ境界）を失う実装を、型で防いでいることを保証する。
  it('rejects strings at the model request boundary', () => {
    expectTypeOf<string>().not.toMatchTypeOf<SystemPrompt>();
    expectTypeOf<QueryParams['systemPrompt']>().toEqualTypeOf<
      SystemPrompt | undefined
    >();
    expectTypeOf<PromptBuildResult>().not.toHaveProperty('text');
  });

  // 【補足】空文字はブロック 0 個（空配列）で表す。前後の空白や改行は書かれたとおり保持する（trim しない）。
  it('preserves authored whitespace and represents an empty prompt without blocks', () => {
    expect(systemPromptFromText('')).toEqual([]);
    expect(systemPromptFromText('  prompt\n')).toEqual([
      { type: 'text', text: '  prompt\n' },
    ]);
  });

  // 【補足】テキスト化しても元のブロック配列は 2 個のまま（変換は読み取り専用）。
  it('projects text without altering block boundaries', () => {
    const blocks = [
      { type: 'text', text: 'stable' },
      { type: 'text', text: 'dynamic' },
    ] as const;
    expect(systemPromptToText(blocks)).toBe('stable\n\ndynamic');
    expect(blocks).toHaveLength(2);
  });

  // 【補足】追記は最後のブロックに \n\n で連結し、ブロックを 1 つにまとめたりしない。
  // 凍結した親配列が変更されないこと、空文字の追記では同じ配列（参照）をそのまま返すこと、
  // 空の配列への追記は新しいブロック 1 個になることを確認する。
  it('appends instructions without flattening or mutating the parent', () => {
    const parent = Object.freeze([
      Object.freeze({ type: 'text' as const, text: 'stable' }),
      Object.freeze({ type: 'text' as const, text: 'dynamic' }),
    ]);
    expect(appendSystemPromptText(parent, 'suffix')).toEqual([
      { type: 'text', text: 'stable' },
      { type: 'text', text: 'dynamic\n\nsuffix' },
    ]);
    expect(parent[1].text).toBe('dynamic');
    expect(appendSystemPromptText(parent, '')).toBe(parent);
    expect(appendSystemPromptText([], 'suffix')).toEqual(
      systemPromptFromText('suffix'),
    );
  });
});
