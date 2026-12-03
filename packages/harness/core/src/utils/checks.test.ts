/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: checks.ts の網羅性チェック用ヘルパーの単体テスト。
// checkExhaustive は switch の default 節などに置き、TypeScript の never 型で「全ケースを処理したか」を
// コンパイル時に保証しつつ、実行時に想定外の値が来たら例外を投げる。assumeExhaustive は型チェックだけで実行時は何もしない。
// `as never` は本来到達しない値をテスト用に無理やり渡すための型アサーション（Java のキャストに近いが実行時変換はしない）。
import { describe, it, expect } from 'vitest';
import { checkExhaustive, assumeExhaustive } from './checks.js';

describe('checks', () => {
  describe('checkExhaustive', () => {
    // 【補足】既定メッセージ「unexpected value <値>!」で例外を投げることを確認する。
    it('should throw an error with default message', () => {
      expect(() => {
        checkExhaustive('unexpected' as never);
      }).toThrow('unexpected value unexpected!');
    });

    it('should throw an error with custom message', () => {
      expect(() => {
        checkExhaustive('unexpected' as never, 'custom message');
      }).toThrow('custom message');
    });
  });

  describe('assumeExhaustive', () => {
    // 【補足】assumeExhaustive は型レベルの検査専用なので、実行時には何もせず例外も投げないことを確認する。
    it('should do nothing', () => {
      expect(() => {
        assumeExhaustive('unexpected' as never);
      }).not.toThrow();
    });
  });
});
