/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: fakeResponseStore.ts の FakeResponseStore を検証するテスト。
// FakeResponseStore は、記録済みのモデル応答（JSONL ファイル）を順番に返す「偽のモデル応答置き場」で、
// 実際の LLM を呼ばずに CLI を動かす E2E テスト等で使われる
// （config/config.ts の getFakeResponseStore() → provider/impl/fakeModelProvider.ts から利用）。
import { describe, it, expect } from 'vitest';
import { promises } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CountTokensResponse } from '@google/genai';
import { FakeResponseStore, type FakeResponse } from './fakeResponseStore.js';
import { SessionIdInvariantError } from '../utils/sessionIdInvariantError.js';

describe('FakeResponseStore', () => {
  // 【補足】記録された順番どおりに応答が返ることを確認する（キューのように先頭から消費される）。
  it('returns responses strictly in recorded order', () => {
    const store = new FakeResponseStore([
      { method: 'countTokens', response: { totalTokens: 1 } },
      { method: 'countTokens', response: { totalTokens: 2 } },
    ]);

    expect(
      (store.getNextResponse('countTokens', {}) as CountTokensResponse)
        .totalTokens,
    ).toBe(1);
    expect(
      (store.getNextResponse('countTokens', {}) as CountTokensResponse)
        .totalTokens,
    ).toBe(2);
  });

  // 【補足】応答を使い切った後に要求すると、黙って undefined を返さずに例外になることを確認する。
  // テストシナリオと実際の呼び出し回数のずれをすぐ検出するため。
  it('throws when responses are exhausted', () => {
    const store = new FakeResponseStore([]);
    expect(() => store.getNextResponse('countTokens', { some: 'req' })).toThrow(
      /No more mock responses for countTokens/,
    );
  });

  // 【補足】次の応答が別メソッド用（embedContent）なのに countTokens を要求した場合はエラー。
  // 呼び出し順の食い違いを検出するための厳密チェック。
  it('throws when the next response is for a different method', () => {
    const store = new FakeResponseStore([
      { method: 'embedContent', response: {} },
    ]);
    expect(() => store.getNextResponse('countTokens', {})).toThrow(
      /next response was for embedContent but expected countTokens/,
    );
  });

  // 【補足】応答に expectedSessionId が付いている場合、リクエストの sessionId が一致しなければ
  // SessionIdInvariantError を投げることを確認する。別セッションの応答が混ざるバグを検出するため。
  it('enforces the expectedSessionId invariant on utility responses', () => {
    const responses: FakeResponse[] = [
      {
        method: 'utilityGenerateContent',
        response: 'ok',
        expectedSessionId: 'session-a',
      },
      {
        method: 'utilityGenerateContent',
        response: 'ok',
        expectedSessionId: 'session-a',
      },
    ];
    const store = new FakeResponseStore(responses);

    expect(
      store.getNextResponse('utilityGenerateContent', {
        sessionId: 'session-a',
      }),
    ).toBe('ok');
    expect(() =>
      store.getNextResponse('utilityGenerateContent', {
        sessionId: 'session-b',
      }),
    ).toThrow(SessionIdInvariantError);
  });

  // 【補足】expectedSessionId が無い応答では sessionId を検査しないこと（後方互換）を確認する。
  it('does not check sessionId when expectedSessionId is absent', () => {
    const store = new FakeResponseStore([
      { method: 'utilityGenerateContent', response: 'ok' },
    ]);
    expect(
      store.getNextResponse('utilityGenerateContent', {
        sessionId: 'anything',
      }),
    ).toBe('ok');
  });

  // 【補足】fromFile が JSONL（1 行 1 JSON）ファイルを読み込み、空行を無視して応答列を作ることを確認する。
  // 一時ディレクトリにファイルを書き、finally で必ず削除する（テスト失敗時もゴミを残さない）。
  it('parses a JSONL recording file via fromFile', async () => {
    const file = join(tmpdir(), `fake-responses-${process.pid}.jsonl`);
    await promises.writeFile(
      file,
      [
        JSON.stringify({
          method: 'countTokens',
          response: { totalTokens: 7 },
        }),
        '',
        JSON.stringify({ method: 'utilityGenerateContent', response: 'hi' }),
      ].join('\n'),
      'utf-8',
    );
    try {
      const store = await FakeResponseStore.fromFile(file);
      expect(
        (store.getNextResponse('countTokens', {}) as CountTokensResponse)
          .totalTokens,
      ).toBe(7);
      expect(store.getNextResponse('utilityGenerateContent', {})).toBe('hi');
    } finally {
      await promises.unlink(file);
    }
  });
});
