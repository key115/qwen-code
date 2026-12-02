/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { parseEnvFile, generateEnvFile, validateSettings } from './settings.js';
import type { ExtensionSetting } from './extensionSettings.js';

// 【補足】このファイルの役割: settings.ts の .env 読み書きユーティリティ（parseEnvFile / generateEnvFile /
// validateSettings）の単体テスト。いずれもファイル I/O を伴わない純粋関数なので、モックは使わず
// 文字列やオブジェクトを直接渡して戻り値を検証する。
// settings.ts は現状テストからのみ参照されている（実際の拡張設定管理は extensionSettings.ts 側）。
// `import type` は型情報だけを取り込む構文で、コンパイル後の JS には残らない（Java の import と違い実行時に消える）。

describe('Extension Settings', () => {
  // 【補足】parseEnvFile: .env 形式の文字列を { KEY: VALUE } に変換する処理の検証。
  describe('parseEnvFile', () => {
    it('should parse simple KEY=VALUE pairs', () => {
      const content = 'API_KEY=abc123\nSERVER_URL=http://example.com';
      const result = parseEnvFile(content);
      expect(result).toEqual({
        API_KEY: 'abc123',
        SERVER_URL: 'http://example.com',
      });
    });

    // 【補足】`#` で始まる行と空行がキーとして取り込まれないこと（コメント行が値を汚さないこと）を確認する。
    it('should skip empty lines and comments', () => {
      const content = `
# This is a comment
API_KEY=secret

# Another comment
DEBUG=true
`;
      const result = parseEnvFile(content);
      expect(result).toEqual({
        API_KEY: 'secret',
        DEBUG: 'true',
      });
    });

    // 【補足】ダブル/シングルクォートで囲まれた値から引用符が外されること（空白を含む値を書ける）を確認する。
    it('should handle quoted values', () => {
      const content = `API_KEY="my secret key"\nPATH='/usr/local/bin'`;
      const result = parseEnvFile(content);
      expect(result).toEqual({
        API_KEY: 'my secret key',
        PATH: '/usr/local/bin',
      });
    });

    // 【補足】`=` を含まない行は例外にせず黙って読み飛ばし、前後の正常な行は取り込まれることを確認する。
    it('should ignore invalid lines', () => {
      const content = 'VALID=value\nINVALID LINE\nANOTHER=valid';
      const result = parseEnvFile(content);
      expect(result).toEqual({
        VALID: 'value',
        ANOTHER: 'valid',
      });
    });
  });

  // 【補足】generateEnvFile: オブジェクトから .env 文字列を生成する処理（parseEnvFile の逆変換）の検証。
  describe('generateEnvFile', () => {
    // 【補足】KEY=VALUE 行と、先頭のヘッダーコメント（# Extension Settings）が出力されることを確認する。
    it('should generate properly formatted .env content', () => {
      const settings = {
        API_KEY: 'secret123',
        DEBUG: 'true',
      };
      const result = generateEnvFile(settings);
      expect(result).toContain('API_KEY=secret123');
      expect(result).toContain('DEBUG=true');
      expect(result).toContain('# Extension Settings');
    });

    // 【補足】空白を含む値だけがダブルクォートで囲まれ、空白の無い値はそのまま出力されることを確認する
    // （囲まないと parseEnvFile で読み戻したときに値が壊れる）。
    it('should quote values with spaces', () => {
      const settings = {
        MESSAGE: 'Hello World',
        PATH: '/usr/local/bin',
      };
      const result = generateEnvFile(settings);
      expect(result).toContain('MESSAGE="Hello World"');
      expect(result).toContain('PATH=/usr/local/bin');
    });
  });

  // 【補足】validateSettings: 設定値が設定定義（ExtensionSetting[]）に照らして妥当かの検証。
  // 戻り値はエラーメッセージの配列で、問題が無ければ空配列。
  describe('validateSettings', () => {
    it('should pass validation for valid string settings', () => {
      const settingsConfig: ExtensionSetting[] = [
        {
          name: 'API Key',
          description: 'Your API key for the service',
          envVar: 'API_KEY',
        },
      ];
      const settings = { API_KEY: 'my-key' };
      const errors = validateSettings(settings, settingsConfig);
      expect(errors).toHaveLength(0);
    });

    it('should fail validation for non-string values', () => {
      const settingsConfig: ExtensionSetting[] = [
        {
          name: 'API Key',
          description: 'Your API key for the service',
          envVar: 'API_KEY',
        },
      ];
      // In TypeScript, this would be caught at compile time,
      // but at runtime we check the type
      // TypeScript ならコンパイル時に検出されるが、
      // 実行時にも型チェックしていることを確かめる
      // 【補足】`123 as unknown as string` は型システムを意図的に欺く二段キャスト。
      // TypeScript の型は実行時に消えるため、JSON 由来などで数値が紛れ込むケースを再現している。
      const settings = { API_KEY: 123 as unknown as string };
      const errors = validateSettings(settings, settingsConfig);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('API Key');
      expect(errors[0]).toContain('string');
    });

    // 【補足】定義はあるが値が未設定の場合でもエラーにならないこと（Gemini Extension 形式では全設定が任意）を確認する。
    it('should allow undefined/missing settings (all settings are optional)', () => {
      const settingsConfig: ExtensionSetting[] = [
        {
          name: 'Optional Setting',
          description: 'An optional setting',
          envVar: 'OPTIONAL_VAR',
        },
      ];

      const settings = {};
      const errors = validateSettings(settings, settingsConfig);
      expect(errors).toHaveLength(0);
    });

    // 【補足】sensitive: true（秘密情報扱い）の設定も、検証ロジックは通常の設定と同じであることを確認する。
    it('should validate sensitive settings the same way', () => {
      const settingsConfig: ExtensionSetting[] = [
        {
          name: 'Secret Key',
          description: 'Your secret key',
          envVar: 'SECRET_KEY',
          sensitive: true,
        },
      ];

      const validSettings = { SECRET_KEY: 'super-secret' };
      expect(validateSettings(validSettings, settingsConfig)).toHaveLength(0);
    });
  });
});
