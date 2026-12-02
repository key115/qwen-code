/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { ContentGeneratorConfig } from '../../contentGenerator.js';
import { isOpenRouterHostname } from './openrouter.js';

// 【補足】このファイルの役割: ./openrouter.ts の isOpenRouterHostname() のテスト。
// この関数は ../pipeline.ts、./default.ts、../../reasoning-overrides.ts、
// ../../kimi-reasoning.ts などで OpenRouter 固有の扱い（推論パラメータの形式など）を
// 適用するかの判定に使われるため、誤判定すると他のエンドポイントに不正なフィールドを送ってしまう。

// 【補足】ケース表:
// - openrouter.ai とそのサブドメイン（eu.openrouter.ai）→ true
// - openrouter.ai.evil.com（後ろに別ドメインが続く）/ evilopenrouter.ai（前に文字が付く）→ false
//   （単純な文字列包含ではなく、ホスト名の完全一致かドット区切りのサフィックス一致で判定していることの確認）
// - URL として解釈できない文字列や空文字 → 例外を投げずに false
describe('isOpenRouterHostname', () => {
  it.each([
    ['https://openrouter.ai/api/v1', true],
    ['https://eu.openrouter.ai/api/v1', true],
    ['https://openrouter.ai.evil.com/v1', false],
    ['https://evilopenrouter.ai/v1', false],
    ['not a url', false],
    ['', false],
  ])('classifies %s as %s', (baseUrl, expected) => {
    expect(isOpenRouterHostname({ baseUrl } as ContentGeneratorConfig)).toBe(
      expected,
    );
  });
});
