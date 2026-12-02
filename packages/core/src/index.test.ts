/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  GeminiChat,
  GeminiClient,
  GeminiEventType,
  LlmChat,
  LlmClient,
  LlmEventType,
} from './index.js';
import { LlmChat as LegacyPathLlmChat } from './core/geminiChat.js';
import {
  GeminiContentGenerator as LegacyPathGeminiContentGenerator,
  createGeminiContentGenerator as legacyCreateGeminiContentGenerator,
} from './core/geminiContentGenerator/index.js';
import { GeminiContentGenerator as LegacyLeafGeminiContentGenerator } from './core/geminiContentGenerator/geminiContentGenerator.js';
import {
  LlmContentGenerator,
  createLlmContentGenerator,
} from './core/llm-content-generator/index.js';

// 【補足】このファイルの役割: パッケージ入口（index.ts）と旧モジュールパスが、
// 「Gemini」から「Llm」への名前変更後も旧名の別名（alias）を公開し続けていることを確認する互換性テスト。
// 旧名は core/client.ts（GeminiClient）、core/llm-chat.ts（GeminiChat）、core/turn.ts（GeminiEventType）、
// core/geminiContentGenerator/index.ts（GeminiContentGenerator 等）で `export { 新名 as 旧名 }` として再エクスポートされている。
// 外部の利用者（SDK や拡張）が旧名で import していても壊れないことを保証するのが目的。

describe('deprecated LLM rename aliases', () => {
  // 【補足】toBe() は参照の同一性（Java の == に相当）を比較する。単に同名の別クラスではなく、
  // 旧名と新名がまったく同じクラス/enum/関数オブジェクトを指していることを確かめている。
  it('keeps the published class, enum, and module-path aliases', () => {
    expect(GeminiClient).toBe(LlmClient);
    expect(GeminiChat).toBe(LlmChat);
    expect(GeminiEventType).toBe(LlmEventType);
    expect(LegacyPathLlmChat).toBe(LlmChat);
    expect(LegacyPathGeminiContentGenerator).toBe(LlmContentGenerator);
    expect(LegacyLeafGeminiContentGenerator).toBe(LlmContentGenerator);
    expect(legacyCreateGeminiContentGenerator).toBe(createLlmContentGenerator);
  });
});
