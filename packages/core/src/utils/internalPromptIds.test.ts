/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { isInternalPromptId } from './internalPromptIds.js';

// 【補足】このファイルの役割: internalPromptIds.ts の isInternalPromptId のテスト。
// prompt_id は LLM への各リクエストに付く識別子で、ユーザーの入力によるもの（user_query 等）と、
// エージェントが裏で自動実行する「内部」リクエスト（入力候補の生成 prompt_suggestion、フォークした問い合わせ
// forked_query、投機実行 speculation、'side-query:' で始まるチャット圧縮・セッション要約など）を区別する。
// telemetry/loggers.ts や core/loggingContentGenerator などがこの判定を使い、内部リクエストを
// ログ・統計・UI 表示から除外したり別扱いにしたりする。
// 判定を誤ると、内部処理がユーザーの操作として記録・表示されてしまうため、境界ケースを確認している:
//   - undefined や空文字は false
//   - 'side-query:' は「前方一致」のみ true（途中に含む・先頭に空白がある場合は false）

describe('isInternalPromptId', () => {
  it('returns true for prompt_suggestion', () => {
    expect(isInternalPromptId('prompt_suggestion')).toBe(true);
  });

  it('returns true for forked_query', () => {
    expect(isInternalPromptId('forked_query')).toBe(true);
  });

  it('returns true for speculation', () => {
    expect(isInternalPromptId('speculation')).toBe(true);
  });

  it('returns false for user_query', () => {
    expect(isInternalPromptId('user_query')).toBe(false);
  });

  it('returns false for empty string', () => {
    expect(isInternalPromptId('')).toBe(false);
  });

  it('returns false for arbitrary prompt ids', () => {
    expect(isInternalPromptId('btw-prompt-id')).toBe(false);
    expect(isInternalPromptId('context-prompt-id')).toBe(false);
  });

  it('returns false for undefined', () => {
    expect(isInternalPromptId(undefined)).toBe(false);
  });

  it('returns true for any side-query: prefixed id', () => {
    expect(isInternalPromptId('side-query:chat-compression')).toBe(true);
    expect(isInternalPromptId('side-query:session-recap')).toBe(true);
    expect(isInternalPromptId('side-query:')).toBe(true);
  });

  it('returns false for ids that contain but do not start with side-query:', () => {
    expect(isInternalPromptId('my-side-query:test')).toBe(false);
    expect(isInternalPromptId(' side-query:leading-space')).toBe(false);
  });
});
