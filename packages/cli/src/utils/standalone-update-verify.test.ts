/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { verifySignature } from './standalone-update-verify.js';

describe('standalone-update-verify', () => {
  // Since we can't use the embedded key's private counterpart in tests,
  // we test the structure and error paths.
  //
  // 日本語
  // テスト環境では、組み込みの公開鍵に対応する秘密鍵を使えないため、
  // 構造とエラー経路を検証する。

  describe('verifySignature', () => {
    it('rejects signature with wrong length', () => {
      expect(() => verifySignature('test content', 'dG9vc2hvcnQ=')).toThrow(
        'Invalid signature length',
      );
    });

    it('rejects invalid signature (correct length but wrong bytes)', () => {
      // 64 bytes of zeros, base64 encoded
      //
      // 日本語
      // ゼロで埋めた 64 バイトを Base64 でエンコードした値。
      const fakeSig = Buffer.alloc(64, 0).toString('base64');
      expect(() => verifySignature('test content', fakeSig)).toThrow(
        'signature verification failed',
      );
    });

    it('rejects tampered content with valid-length signature', () => {
      // Even a random 64-byte signature should fail verification
      //
      // 日本語
      // 正しい長さの 64 バイトでも、ランダムな署名は検証に失敗するはず。
      const randomSig = Buffer.from(
        Array.from({ length: 64 }, () => Math.floor(Math.random() * 256)),
      ).toString('base64');
      expect(() =>
        verifySignature('some SHA256SUMS content', randomSig),
      ).toThrow('signature verification failed');
    });
  });
});
