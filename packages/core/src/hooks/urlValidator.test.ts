/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { UrlValidator, createUrlValidator } from './urlValidator.js';

// 【補足】このファイルの役割: UrlValidator（urlValidator.ts）の単体テスト。
// HTTP フックの送信先 URL を、DNS 解決前の「URL レベル」で検証するクラスで、httpHookRunner.ts の
// HttpHookRunner が送信前に validate() を呼ぶ。役割は 2 つ:
//   - isBlocked: SSRF 対策。プライベート IP やクラウドのメタデータエンドポイントへの URL を拒否する
//     （ループバックはローカル開発用に許可。第 2 引数 allowPrivateNetworkHosts=true ならプライベート IP は許可）
//   - isAllowed: 設定の許可 URL パターン（allowlist、`*` ワイルドカード、大文字小文字を区別しない）との照合
// validate はその両方をまとめて { allowed, reason } を返す。

describe('UrlValidator', () => {
  // 【補足】isBlocked（SSRF 対策のブロック判定）の検証群。
  describe('isBlocked', () => {
    it('should ALLOW 127.0.0.1 for local dev hooks', () => {
      const validator = new UrlValidator([]);
      expect(validator.isBlocked('http://127.0.0.1:8080/api')).toBe(false);
      expect(validator.isBlocked('http://127.0.0.1/api')).toBe(false);
      expect(validator.isBlocked('http://127.0.0.1:9876/hook')).toBe(false);
    });

    it('should ALLOW localhost for local dev hooks', () => {
      const validator = new UrlValidator([]);
      expect(validator.isBlocked('http://localhost:8080/api')).toBe(false);
      expect(validator.isBlocked('http://localhost:9876/hook')).toBe(false);
    });

    it('should block private IP 192.168.x.x', () => {
      const validator = new UrlValidator([]);
      expect(validator.isBlocked('http://192.168.1.1/api')).toBe(true);
      expect(validator.isBlocked('http://192.168.0.100:8080/api')).toBe(true);
    });

    it('should block private IP 10.x.x.x', () => {
      const validator = new UrlValidator([]);
      expect(validator.isBlocked('http://10.0.0.1/api')).toBe(true);
      expect(validator.isBlocked('http://10.255.255.255/api')).toBe(true);
    });

    it('should block private IP 172.16.x.x - 172.31.x.x', () => {
      const validator = new UrlValidator([]);
      expect(validator.isBlocked('http://172.16.0.1/api')).toBe(true);
      expect(validator.isBlocked('http://172.31.255.255/api')).toBe(true);
    });

    it('should block cloud metadata endpoints', () => {
      const validator = new UrlValidator([]);
      expect(
        validator.isBlocked('http://169.254.169.254/latest/meta-data'),
      ).toBe(true);
      expect(
        validator.isBlocked('http://metadata.google.internal/computeMetadata'),
      ).toBe(true);
    });

    it('should allow public URLs', () => {
      const validator = new UrlValidator([]);
      expect(validator.isBlocked('https://api.example.com/hook')).toBe(false);
      expect(validator.isBlocked('https://hooks.example.com/test')).toBe(false);
    });

    // 【補足】URL として解析できない文字列は安全側に倒してブロックすることを検証。
    it('should block invalid URLs', () => {
      const validator = new UrlValidator([]);
      expect(validator.isBlocked('not-a-url')).toBe(true);
      expect(validator.isBlocked('')).toBe(true);
    });

    // 【補足】プライベートネットワーク許可を有効にした場合の検証群。社内ネットワークのフックサーバーは許可するが、
    // メタデータエンドポイント（IPv4 射影 IPv6 の表記揺れを含む）は引き続き拒否することを確認する。
    describe('with allowPrivateNetworkHosts', () => {
      it('should allow private IP ranges', () => {
        const validator = new UrlValidator([], true);
        expect(validator.isBlocked('http://192.168.1.1/api')).toBe(false);
        expect(validator.isBlocked('http://10.0.0.1/api')).toBe(false);
        expect(validator.isBlocked('http://172.16.0.1/api')).toBe(false);
      });

      it('should still block cloud metadata endpoints', () => {
        const validator = new UrlValidator([], true);
        expect(
          validator.isBlocked('http://169.254.169.254/latest/meta-data'),
        ).toBe(true);
        expect(
          validator.isBlocked(
            'http://metadata.google.internal/computeMetadata',
          ),
        ).toBe(true);
      });

      it('should still block the Alibaba Cloud metadata IP (CGNAT range)', () => {
        const validator = new UrlValidator([], true);
        expect(
          validator.isBlocked('http://100.100.100.200/latest/meta-data'),
        ).toBe(true);
      });

      it('should still block IPv4-mapped IPv6 forms of metadata IPs', () => {
        const validator = new UrlValidator([], true);
        // ::ffff:169.254.169.254 (mixed dotted form)
        // （::ffff:169.254.169.254 は IPv6 と IPv4 ドット表記の混在形式）
        expect(
          validator.isBlocked(
            'http://[::ffff:169.254.169.254]/latest/meta-data',
          ),
        ).toBe(true);
        // ::ffff:a9fe:a9fe = 169.254.169.254
        // （::ffff:a9fe:a9fe は 169.254.169.254 の IPv6 表記）
        expect(
          validator.isBlocked('http://[::ffff:a9fe:a9fe]/latest/meta-data'),
        ).toBe(true);
        // ::ffff:6464:64c8 = 100.100.100.200
        // （::ffff:6464:64c8 は 100.100.100.200 の IPv6 表記）
        expect(
          validator.isBlocked('http://[::ffff:6464:64c8]/latest/meta-data'),
        ).toBe(true);
      });

      it('should allow IPv4-mapped IPv6 forms of ordinary private IPs', () => {
        const validator = new UrlValidator([], true);
        // ::ffff:ac10:1 = 172.16.0.1 — private, but not a metadata endpoint
        // （::ffff:ac10:1 は 172.16.0.1 — プライベートだがメタデータエンドポイントではない）
        expect(validator.isBlocked('http://[::ffff:ac10:1]/api')).toBe(false);
      });
    });
  });

  // 【補足】isAllowed（許可 URL パターンとの照合）の検証群。パターン未設定なら全許可、完全一致・ワイルドカード・
  // 複数パターン・大文字小文字の無視を確認する。パターン中のドットは正規表現上の意味を消すためエスケープ済み。
  describe('isAllowed', () => {
    it('should allow all URLs when no patterns configured', () => {
      const validator = new UrlValidator([]);
      expect(validator.isAllowed('https://any.example.com/api')).toBe(true);
    });

    it('should match exact URL pattern', () => {
      const validator = new UrlValidator(['https://api\\.example\\.com/hook']);
      expect(validator.isAllowed('https://api.example.com/hook')).toBe(true);
      expect(validator.isAllowed('https://api.example.com/other')).toBe(false);
    });

    it('should match wildcard pattern', () => {
      const validator = new UrlValidator(['https://api\\.example\\.com/*']);
      expect(validator.isAllowed('https://api.example.com/hook')).toBe(true);
      expect(validator.isAllowed('https://api.example.com/v1/hook')).toBe(true);
      expect(validator.isAllowed('https://other.example.com/hook')).toBe(false);
    });

    it('should match multiple patterns', () => {
      const validator = new UrlValidator([
        'https://api\\.example\\.com/*',
        'https://hooks\\.example\\.com/*',
      ]);
      expect(validator.isAllowed('https://api.example.com/hook')).toBe(true);
      expect(validator.isAllowed('https://hooks.example.com/test')).toBe(true);
      expect(validator.isAllowed('https://other.com/hook')).toBe(false);
    });

    it('should be case insensitive', () => {
      const validator = new UrlValidator(['https://API\\.Example\\.COM/*']);
      expect(validator.isAllowed('https://api.example.com/hook')).toBe(true);
    });
  });

  // 【補足】validate（ブロック判定 + 許可パターン照合の総合判定）の検証群。拒否時の reason に
  // 原因（'SSRF' や 'does not match'）が含まれることも確認する。この reason は HttpHookRunner のエラーメッセージに使われる。
  describe('validate', () => {
    it('should return allowed for valid public URL matching whitelist', () => {
      const validator = new UrlValidator(['https://api\\.example\\.com/*']);
      const result = validator.validate('https://api.example.com/hook');
      expect(result.allowed).toBe(true);
      expect(result.reason).toBeUndefined();
    });

    it('should return not allowed for blocked URL (private IP)', () => {
      const validator = new UrlValidator(['*']);
      const result = validator.validate('http://192.168.1.1:8080/api');
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain('SSRF');
    });

    it('should return allowed for localhost/loopback URLs', () => {
      const validator = new UrlValidator(['*']);
      const result1 = validator.validate('http://localhost:8080/api');
      expect(result1.allowed).toBe(true);
      const result2 = validator.validate('http://127.0.0.1:9876/hook');
      expect(result2.allowed).toBe(true);
    });

    it('should return not allowed for URL not matching whitelist', () => {
      const validator = new UrlValidator(['https://api\\.example\\.com/*']);
      const result = validator.validate('https://other.com/hook');
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain('does not match');
    });
  });

  // 【補足】ファクトリ関数 createUrlValidator の検証群。undefined や空配列を渡すと全 URL 許可になることを確認する。
  describe('createUrlValidator', () => {
    it('should create validator with allowed URLs', () => {
      const validator = createUrlValidator(['https://api\\.example\\.com/*']);
      expect(validator.isAllowed('https://api.example.com/hook')).toBe(true);
    });

    it('should create validator with empty array', () => {
      const validator = createUrlValidator([]);
      expect(validator.isAllowed('https://any.com/hook')).toBe(true);
    });

    it('should create validator with undefined', () => {
      const validator = createUrlValidator(undefined);
      expect(validator.isAllowed('https://any.com/hook')).toBe(true);
    });
  });
});
