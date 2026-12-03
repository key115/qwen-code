/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: createSessionTranscriptStore()（session-transcript-store-factory.ts）の
// スモークテスト。生成されたストアが書き込み口の取得・一括 flush・close を持つことだけを確認する
// （挙動の詳細は domain/impl/writer/default-session-transcript-store.test.ts で検証）。
import { describe, expect, it } from 'vitest';
import { createSessionTranscriptStore } from './session-transcript-store-factory.js';

describe('createSessionTranscriptStore', () => {
  it('returns a SessionTranscriptStore with writer lifecycle methods', () => {
    const store = createSessionTranscriptStore();

    expect(typeof store.acquireWriter).toBe('function');
    expect(typeof store.flushAll).toBe('function');
    expect(typeof store.close).toBe('function');
  });
});
