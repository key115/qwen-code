/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from './random-uuid.js';

// 【補足】このファイルの役割: utils/random-uuid.ts の randomUUID() のテスト。
// ブラウザの crypto.randomUUID は「安全なコンテキスト（HTTPS または localhost）」でしか使えない。
// Web Shell は LAN 内の http:// で開かれることもあるため、その場合は
// crypto.getRandomValues で自前に UUID v4 を組み立て、crypto 自体がなければ別手段で生成する。
// managed-session-storage.ts や SplitView.tsx などの ID 採番に使われ、ID 衝突は
// セッションや保留プロンプトの取り違えにつながるため、各フォールバック経路を検証する。
// vi.stubGlobal でグローバルの crypto を差し替え、afterEach で元に戻している。

// 【補足】UUID v4 の形式: 3 番目のグループ先頭が "4"（version）、4 番目の先頭が 8/9/a/b（variant）。
const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('randomUUID', () => {
  const realCrypto = globalThis.crypto;

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // 【補足】ネイティブの crypto.randomUUID があればそれをそのまま 1 回だけ使う。
  it('delegates to crypto.randomUUID when the context exposes it', () => {
    const minted = vi.fn(() => '0b9c6f4e-1d2a-4f3b-9c8d-7e6f5a4b3c2d');
    vi.stubGlobal('crypto', {
      randomUUID: minted,
      getRandomValues: realCrypto.getRandomValues.bind(realCrypto),
    });
    expect(randomUUID()).toBe('0b9c6f4e-1d2a-4f3b-9c8d-7e6f5a4b3c2d');
    expect(minted).toHaveBeenCalledTimes(1);
  });

  // 【補足】非安全コンテキストを模擬（randomUUID なし）。500 個生成し、全て v4 形式かつ重複なしを確認。
  it('mints unique v4 ids without crypto.randomUUID (non-secure context)', () => {
    vi.stubGlobal('crypto', {
      getRandomValues: realCrypto.getRandomValues.bind(realCrypto),
    });
    const ids = new Set<string>();
    for (let i = 0; i < 500; i++) {
      const id = randomUUID();
      expect(id).toMatch(UUID_V4);
      ids.add(id);
    }
    expect(ids.size).toBe(500);
  });

  // 【補足】乱数が全ビット 0 / 全ビット 1 という極端な入力で、version（4）と variant（10xx）の
  // ビットがビット演算で正しく「立てられ」「落とされ」ることを確認する境界値テスト。
  it('sets the version and variant bits on all-zero entropy', () => {
    vi.stubGlobal('crypto', {
      getRandomValues: (bytes: Uint8Array) => {
        bytes.fill(0x00);
        return bytes;
      },
    });
    expect(randomUUID()).toBe('00000000-0000-4000-8000-000000000000');
  });

  it('clears the version and variant bits on all-one entropy', () => {
    vi.stubGlobal('crypto', {
      getRandomValues: (bytes: Uint8Array) => {
        bytes.fill(0xff);
        return bytes;
      },
    });
    expect(randomUUID()).toBe('ffffffff-ffff-4fff-bfff-ffffffffffff');
  });

  // 【補足】crypto グローバル自体がない古い環境でも、少なくとも異なる ID を返すこと。
  it('mints distinct ids when the crypto global is absent', () => {
    vi.stubGlobal('crypto', undefined);
    const first = randomUUID();
    const second = randomUUID();
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    expect(first).not.toBe(second);
  });
});
