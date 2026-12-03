/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  sanitizeErrorMessage,
  sanitizeToolArgs,
  sanitizeThoughtContent,
} from './agent-sanitization-utils.js';

// 【補足】このファイルの役割: agent-sanitization-utils.ts の秘匿情報マスキング（redaction）関数の単体テスト。
// エージェントのエラーメッセージ・ツール引数・思考内容（thought）はログやテレメトリ、
// UI に流れるため、秘密鍵（PEM）・パスワード・API キー・トークンなどを [REDACTED] に置き換える必要がある。
// ここでは「隠すべき値は確実に隠し、session_id のような無害な ID は残す」という線引きと、
// 正規表現が悪意ある入力で固まらない（ReDoS 耐性）ことを検証する。

describe('agent-sanitization-utils', () => {
  // 【補足】文字列（エラーメッセージ）中の PEM ブロック・key=value・「password xxx」形式をマスクする。
  describe('sanitizeErrorMessage', () => {
    it('should redact standard inline PEM content', () => {
      const input =
        'Here is my key: -----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA12345\n-----END RSA PRIVATE KEY----- do not share.';
      const expected = 'Here is my key: [REDACTED_PEM] do not share.';
      expect(sanitizeErrorMessage(input)).toBe(expected);
    });

    // 【補足】ラベルに「.」や数字を含む PEM（X.509 など）もマスク対象になること。
    it('should redact non-standard inline PEM content (with punctuation)', () => {
      const input =
        '-----BEGIN X.509 CERTIFICATE-----\nMIIEowIBAAKCAQEA12345\n-----END X.509 CERTIFICATE-----';
      const expected = '[REDACTED_PEM]';
      expect(sanitizeErrorMessage(input)).toBe(expected);
    });

    // 【補足】ReDoS（正規表現の過剰なバックトラックによるサービス拒否）対策の回帰テスト。
    // 終端の無い "-----BEGIN " + 大量の空白 を与えても 50ms 未満で処理が終わることを確認する。
    it('should not hang on ReDoS attack string for PEM redaction', () => {
      const start = Date.now();
      // A string that starts with -----BEGIN but has no ending, with many spaces
      // In the vulnerable regex, this would cause catastrophic backtracking.
      //
      // 日本語
      // -----BEGIN で始まるが終端が無く、空白が大量に続く文字列。
      // 脆弱な正規表現だと、これで破滅的バックトラック（catastrophic backtracking）が起きる。
      const maliciousInput = '-----BEGIN ' + ' '.repeat(50000) + 'A';
      const result = sanitizeErrorMessage(maliciousInput);
      const duration = Date.now() - start;

      // Should process very quickly (e.g. < 50ms)
      // 非常に速く（例: 50ms 未満で）処理できること
      expect(duration).toBeLessThan(50);

      // Since it doesn't match the full PEM block pattern, it should return the input unaltered
      // 完全な PEM ブロックの形に一致しないので、入力はそのまま返されるはず
      expect(result).toBe(maliciousInput);
    });

    it('should redact key-value pairs with sensitive keys', () => {
      const input = 'Error: connection failed. --api-key="secret123"';
      const result = sanitizeErrorMessage(input);
      expect(result).toContain('[REDACTED]');
      expect(result).not.toContain('secret123');
    });

    it('should redact space-separated sensitive keywords', () => {
      // The keyword regex requires tokens to be 8+ chars
      // キーワード用の正規表現は、値（トークン）が 8 文字以上であることを条件にしている
      // 【補足】短い単語まで隠すと普通の文章を壊しすぎるため、秘密らしい長さに限定している。
      const input = 'Using password mySuperSecretPassword123';
      const result = sanitizeErrorMessage(input);
      expect(result).toContain('[REDACTED]');
      expect(result).not.toContain('mySuperSecretPassword123');
    });

    // 【補足】`session_id` / `client_id` は「id」で終わる識別子なので残し、
    // `client_secret` / `session_token` の値だけを隠すこと（キー名の部分一致による過剰マスクの防止）。
    it('should preserve non-sensitive ids while redacting sensitive key values', () => {
      const input =
        'session_id=session-123 client_id=client-456 client_secret=secret-789 session_token=token-12345678';
      const result = sanitizeErrorMessage(input);

      expect(result).toContain('session_id=session-123');
      expect(result).toContain('client_id=client-456');
      expect(result).not.toContain('secret-789');
      expect(result).not.toContain('token-12345678');
      expect(result).toBe(
        'session_id=session-123 client_id=client-456 client_secret=[REDACTED] session_token=[REDACTED]',
      );
    });
  });

  // 【補足】ツール引数（ネストしたオブジェクト・配列）を再帰的に走査し、
  // 機密っぽいキーの値を丸ごと隠し、文字列値には sanitizeErrorMessage と同じ処理をかける。
  describe('sanitizeToolArgs', () => {
    it('should redact sensitive fields in an object', () => {
      const input = {
        username: 'admin',
        password: 'superSecretPassword',
        nested: {
          api_key: 'abc123xyz',
          normal_field: 'hello',
        },
      };

      const result = sanitizeToolArgs(input);

      expect(result).toEqual({
        username: 'admin',
        password: '[REDACTED]',
        nested: {
          api_key: '[REDACTED]',
          normal_field: 'hello',
        },
      });
    });

    it('should handle arrays and strings correctly', () => {
      const input = ['normal string', '--api-key="secret123"'];
      const result = sanitizeToolArgs(input) as string[];

      expect(result[0]).toBe('normal string');
      expect(result[1]).toContain('[REDACTED]');
      expect(result[1]).not.toContain('secret123');
    });

    it('should preserve non-sensitive ids while redacting sensitive fields', () => {
      const input = {
        session_id: 'session-123',
        client_id: 'client-456',
        session_token: 'token-123',
        client_secret: 'secret-789',
        password: 'password-abc',
        api_key: 'api-key-def',
      };

      const result = sanitizeToolArgs(input);

      expect(result).toEqual({
        session_id: 'session-123',
        client_id: 'client-456',
        session_token: '[REDACTED]',
        client_secret: '[REDACTED]',
        password: '[REDACTED]',
        api_key: '[REDACTED]',
      });
    });
  });

  // 【補足】LLM の思考（thought）テキスト中に現れた token などの値もマスクされること。
  describe('sanitizeThoughtContent', () => {
    it('should redact sensitive patterns from thought content', () => {
      const input = 'I will now authenticate using token 1234567890abcdef.';
      const result = sanitizeThoughtContent(input);

      expect(result).toContain('[REDACTED]');
      expect(result).not.toContain('1234567890abcdef');
    });
  });
});
