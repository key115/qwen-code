/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { maybe, withTimeout } from './maybe.js';

// 【補足】このファイルの役割: attachments/maybe.ts の maybe() / withTimeout() の単体テスト。
// 両関数は getAttachments()（attachments/get-attachments.ts）が各添付ジェネレーターを
// 呼ぶときのラッパーで、「失敗・タイムアウトしても例外を外に漏らさず空配列 [] を返す」
// （静かな縮退: Silent Degradation）ことが契約。ここが崩れると 1 つの添付生成の失敗で
// ターン全体（LLM へのリクエスト組み立て）が落ちてしまうため、その契約を固定している。
// モックは使わず、成功・throw・reject・遅延の各ジェネレーターを直接渡して確認する。

// 【補足】maybe(): 例外捕捉のみ（タイムアウトなし）のラッパーの検証。
describe('maybe()', () => {
  it('returns generator result on success', async () => {
    const result = await maybe('test', async () => [1, 2, 3]);
    expect(result).toEqual([1, 2, 3]);
  });

  it('returns [] on error (silent degradation)', async () => {
    const result = await maybe('test', async () => {
      throw new Error('boom');
    });
    expect(result).toEqual([]);
  });

  // 【補足】async 関数内の throw と、Promise.reject() で直接失敗する場合の両方を確認する。
  // どちらも await 時に例外として現れ、同じ catch で [] に変換されることを保証する。
  it('returns [] when generator rejects', async () => {
    const result = await maybe('test', () =>
      Promise.reject(new Error('rejected')),
    );
    expect(result).toEqual([]);
  });

  // 【補足】呼び出し側は結果をそのまま展開（...result）して結合するため、
  // undefined ではなく必ず配列であることが重要。
  it('returns empty array not undefined on error', async () => {
    const result = await maybe('test', async () => {
      throw new Error('fail');
    });
    expect(Array.isArray(result)).toBe(true);
    expect(result.length).toBe(0);
  });
});

// 【補足】withTimeout(): 例外に加えて時間切れでも [] を返すラッパーの検証。
describe('withTimeout()', () => {
  it('returns result before timeout', async () => {
    const result = await withTimeout('test', async () => ['a', 'b'], 1000);
    expect(result).toEqual(['a', 'b']);
  });

  // 【補足】500ms かかるジェネレーターに 50ms の期限を与え、タイマー側が先に確定して
  // [] が返ることを確認する（遅い結果 ['slow'] は捨てられる）。実時間で待つテスト。
  it('returns [] when timeout exceeded', async () => {
    const result = await withTimeout(
      'test',
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 500));
        return ['slow'];
      },
      50, // 50ms timeout （タイムアウト 50ms）
    );
    expect(result).toEqual([]);
  });

  it('returns [] on error', async () => {
    const result = await withTimeout(
      'test',
      async () => {
        throw new Error('fail');
      },
      1000,
    );
    expect(result).toEqual([]);
  });
});
