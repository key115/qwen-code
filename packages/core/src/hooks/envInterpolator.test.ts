/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  interpolateEnvVars,
  interpolateHeaders,
  interpolateUrl,
  hasEnvVarReferences,
  extractEnvVarNames,
  sanitizeHeaderValue,
} from './envInterpolator.js';

// 【補足】このファイルの役割: envInterpolator.ts（HTTP フックの URL・ヘッダー内の環境変数展開）のテスト。
// HTTP フックは httpHookRunner.ts から外部 URL へリクエストを送るため、展開した値はネットワーク越しに外へ出る。
// そこで次のセキュリティ要件を検証する:
// 1. 許可リスト（allowedEnvVars）にある変数だけを展開し、それ以外は空文字にする。
// 2. Qwen 内部の秘密情報（QWEN_SERVER_TOKEN 等）は許可リストにあっても決して展開しない。
// 3. 値中の CR / LF / NUL を除去して HTTP ヘッダーインジェクション（CRLF injection）を防ぐ。
describe('envInterpolator', () => {
  // 【補足】process.env をテストごとにコピーで差し替え、afterEach で元のオブジェクトに戻す。
  // テスト中に設定した環境変数が他のテストやプロセス全体に漏れないようにするため。
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    process.env['MY_TOKEN'] = 'secret-token';
    process.env['API_KEY'] = 'api-key-123';
    process.env['EMPTY_VAR'] = '';
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  // 【補足】文字列中の $VAR / ${VAR} を、許可リストに基づいて展開する中核関数のテスト。
  describe('interpolateEnvVars', () => {
    it('should replace allowed environment variables with $VAR syntax', () => {
      const result = interpolateEnvVars('Bearer $MY_TOKEN', ['MY_TOKEN']);
      expect(result).toBe('Bearer secret-token');
    });

    it('should replace allowed environment variables with ${VAR} syntax', () => {
      const result = interpolateEnvVars('Bearer ${MY_TOKEN}', ['MY_TOKEN']);
      expect(result).toBe('Bearer secret-token');
    });

    // 【補足】許可されていない変数は参照文字列のまま残すのではなく空文字に置換する（変数名すら外部に送らない）。
    it('should replace variables not in whitelist with empty string', () => {
      const result = interpolateEnvVars('Bearer $OTHER_VAR', ['MY_TOKEN']);
      expect(result).toBe('Bearer ');
    });

    it('should handle multiple variables', () => {
      const result = interpolateEnvVars('$MY_TOKEN:$API_KEY', [
        'MY_TOKEN',
        'API_KEY',
      ]);
      expect(result).toBe('secret-token:api-key-123');
    });

    it('should handle mixed allowed and disallowed variables', () => {
      const result = interpolateEnvVars('$MY_TOKEN:$OTHER_VAR', ['MY_TOKEN']);
      expect(result).toBe('secret-token:');
    });

    it('should handle undefined environment variables', () => {
      const result = interpolateEnvVars('$UNDEFINED_VAR', ['UNDEFINED_VAR']);
      expect(result).toBe('');
    });

    it('should handle empty whitelist', () => {
      const result = interpolateEnvVars('$MY_TOKEN', []);
      expect(result).toBe('');
    });

    // 【補足】デーモンの認証トークンや外部ツールガードのトークンなど、Qwen 内部の秘密は
    // フック設定で許可されていても展開されないことを確認する（小文字の別名も対象）。
    // 悪意ある/誤ったフック設定から内部秘密が外部 URL に流出するのを防ぐ多層防御。
    it.each([
      ['$QWEN_SERVER_TOKEN', 'QWEN_SERVER_TOKEN'],
      ['${QWEN_SERVER_TOKEN}', 'QWEN_SERVER_TOKEN'],
      ['$qwen_server_token', 'qwen_server_token'],
      [
        '$QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN',
        'QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN',
      ],
    ])(
      'never interpolates the Qwen-internal secret %s even when whitelisted',
      (reference, name) => {
        process.env['QWEN_SERVER_TOKEN'] = 'daemon-secret';
        process.env['qwen_server_token'] = 'daemon-secret';
        process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'] = 'guard-secret';
        const result = interpolateEnvVars(`token=${reference}`, [name]);
        expect(result).toBe('token=');
      },
    );

    // 【補足】$ が無ければ変数名と同じ文字列でも置換しない。
    it('should not replace text without $ prefix', () => {
      const result = interpolateEnvVars('MY_TOKEN', ['MY_TOKEN']);
      expect(result).toBe('MY_TOKEN');
    });

    // 【補足】以下 4 件: 環境変数の値に改行や NUL が含まれていても、展開結果から除去されることを確認する。
    // 除去しないと "good\r\nX-Evil: injected" がヘッダー値に入り、リクエストに別のヘッダーを注入できてしまう。
    it('should sanitize CR characters to prevent header injection', () => {
      process.env['EVIL_TOKEN'] = 'good\r\nX-Evil: injected';
      const result = interpolateEnvVars('$EVIL_TOKEN', ['EVIL_TOKEN']);
      expect(result).toBe('goodX-Evil: injected');
    });

    it('should sanitize LF characters to prevent header injection', () => {
      process.env['EVIL_TOKEN'] = 'good\nX-Evil: injected';
      const result = interpolateEnvVars('$EVIL_TOKEN', ['EVIL_TOKEN']);
      expect(result).toBe('goodX-Evil: injected');
    });

    it('should sanitize NUL characters', () => {
      process.env['EVIL_TOKEN'] = 'good\x00bad';
      const result = interpolateEnvVars('$EVIL_TOKEN', ['EVIL_TOKEN']);
      expect(result).toBe('goodbad');
    });

    it('should sanitize CRLF and NUL combined', () => {
      process.env['EVIL_TOKEN'] = 'token\r\nX-Injected: 1\x00more';
      const result = interpolateEnvVars('Bearer $EVIL_TOKEN', ['EVIL_TOKEN']);
      expect(result).toBe('Bearer tokenX-Injected: 1more');
    });
  });

  // 【補足】ヘッダーオブジェクトの各値を展開する。変数参照の無い値（Content-Type 等）はそのまま残る。
  describe('interpolateHeaders', () => {
    it('should interpolate all header values', () => {
      const headers = {
        Authorization: 'Bearer $MY_TOKEN',
        'X-API-Key': '$API_KEY',
        'Content-Type': 'application/json',
      };
      const result = interpolateHeaders(headers, ['MY_TOKEN', 'API_KEY']);
      expect(result).toEqual({
        Authorization: 'Bearer secret-token',
        'X-API-Key': 'api-key-123',
        'Content-Type': 'application/json',
      });
    });

    it('should handle empty headers', () => {
      const result = interpolateHeaders({}, ['MY_TOKEN']);
      expect(result).toEqual({});
    });
  });

  // 【補足】フックの送信先 URL 内の変数を展開する（例: ホスト名を環境ごとに切り替える用途）。
  describe('interpolateUrl', () => {
    it('should interpolate URL with environment variables', () => {
      process.env['API_HOST'] = 'api.example.com';
      const result = interpolateUrl('https://$API_HOST/v1/hook', ['API_HOST']);
      expect(result).toBe('https://api.example.com/v1/hook');
    });
  });

  // 【補足】文字列に $VAR / ${VAR} 形式の参照が含まれるかの判定。
  describe('hasEnvVarReferences', () => {
    it('should return true for $VAR syntax', () => {
      expect(hasEnvVarReferences('$MY_TOKEN')).toBe(true);
    });

    it('should return true for ${VAR} syntax', () => {
      expect(hasEnvVarReferences('${MY_TOKEN}')).toBe(true);
    });

    it('should return false for plain text', () => {
      expect(hasEnvVarReferences('plain text')).toBe(false);
    });

    it('should return false for empty string', () => {
      expect(hasEnvVarReferences('')).toBe(false);
    });
  });

  // 【補足】文字列内で参照されている変数名を重複なしで抽出する（出現順を保つ）。
  describe('extractEnvVarNames', () => {
    it('should extract single variable name', () => {
      expect(extractEnvVarNames('$MY_TOKEN')).toEqual(['MY_TOKEN']);
    });

    it('should extract multiple variable names', () => {
      expect(extractEnvVarNames('$MY_TOKEN:$API_KEY')).toEqual([
        'MY_TOKEN',
        'API_KEY',
      ]);
    });

    it('should extract from ${VAR} syntax', () => {
      expect(extractEnvVarNames('${MY_TOKEN}')).toEqual(['MY_TOKEN']);
    });

    it('should not duplicate variable names', () => {
      expect(extractEnvVarNames('$MY_TOKEN:$MY_TOKEN')).toEqual(['MY_TOKEN']);
    });

    it('should return empty array for no variables', () => {
      expect(extractEnvVarNames('plain text')).toEqual([]);
    });
  });

  // 【補足】CR / LF / NUL を取り除くサニタイズ関数単体のテスト。安全な値は変更されないことも確認する。
  describe('sanitizeHeaderValue', () => {
    it('should strip CR characters', () => {
      expect(sanitizeHeaderValue('token\r\nX-Evil: 1')).toBe('tokenX-Evil: 1');
    });

    it('should strip LF characters', () => {
      expect(sanitizeHeaderValue('token\nX-Evil: 1')).toBe('tokenX-Evil: 1');
    });

    it('should strip NUL characters', () => {
      expect(sanitizeHeaderValue('good\x00bad')).toBe('goodbad');
    });

    it('should strip all three dangerous characters', () => {
      expect(sanitizeHeaderValue('a\r\nb\x00c')).toBe('abc');
    });

    it('should not affect safe values', () => {
      expect(sanitizeHeaderValue('Bearer abc123')).toBe('Bearer abc123');
    });

    it('should handle empty string', () => {
      expect(sanitizeHeaderValue('')).toBe('');
    });
  });
});
