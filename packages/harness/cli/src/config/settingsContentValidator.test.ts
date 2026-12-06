/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./settingsContentValidator.ts の createSettingsContentValidator() のテスト。
// この検証関数は ./config.ts で Config に登録され、AI エージェントが編集ツール（edit / write-file）で
// settings.json を書き換える直前に呼ばれる。壊れた設定を書き込ませないための安全装置なので、
// 「設定ファイル以外は素通し（null）」「設定ファイルなら JSON 構文・形・スキーマを検査してエラー文字列を返す」
// という契約をここで確認する。戻り値は null = 問題なし、文字列 = エラーメッセージ。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createSettingsContentValidator } from './settingsContentValidator.js';
import { getSettingsZodSchema } from './settings-validation.js';

// 【補足】isSettingsPath（そのパスが設定ファイルかの判定）を、「パスに `<CONFIG_DIR>/settings` を含むか」
// という単純な判定に差し替えるモック。実際のホームディレクトリ等に依存せず、/project/... のような
// 架空パスで判定できるようにする意図。
// 【推測】実装側は isSettingsPath を '@qwen-code/core' のパッケージルートから import しているため、
// このサブパス指定のモックが実際に効いているかは不明。効いていなくても本物の判定で同じ結果になる想定と思われる。
vi.mock(
  '@qwen-code/core/src/config/settingsPathDetector.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<typeof import('@qwen-code/core')>();
    return {
      isSettingsPath: vi.fn((filePath: string) =>
        filePath.includes(`${actual.CONFIG_DIR}/settings`),
      ),
    };
  },
);

describe('createSettingsContentValidator', () => {
  let validator: (filePath: string, content: string) => string | null;

  beforeEach(() => {
    validator = createSettingsContentValidator(getSettingsZodSchema());
  });

  // 【補足】設定ファイルでないパスなら、内容が不正 JSON でも検証せず null を返す（通常のファイル編集を妨げない）。
  it('should return null for non-settings files', () => {
    const result = validator('/project/src/config.json', '{ invalid }');
    expect(result).toBeNull();
  });

  // 【補足】スキーマに合う正しい設定なら null。
  it('should return null for valid settings JSON', async () => {
    const { CONFIG_DIR } = await import('@qwen-code/core');
    const validSettings = JSON.stringify({
      model: { name: 'gemini-2.0-flash-exp' },
    });
    const result = validator(
      `/project/${CONFIG_DIR}/settings.json`,
      validSettings,
    );
    expect(result).toBeNull();
  });

  // 【補足】旧形式（model が文字列）も、検証前に normalizeLegacySettingsShape() で新形式へ正規化されるので受け入れる。
  it('should accept legacy string model settings', async () => {
    const { CONFIG_DIR } = await import('@qwen-code/core');
    const validSettings = JSON.stringify({
      model: 'ultimate',
    });
    const result = validator(
      `/project/${CONFIG_DIR}/settings.json`,
      validSettings,
    );
    expect(result).toBeNull();
  });

  // 【補足】JSON として解析できない内容は 'Invalid JSON' を含むエラーになる。
  it('should return error for invalid JSON', async () => {
    const { CONFIG_DIR } = await import('@qwen-code/core');
    const result = validator(
      `/project/${CONFIG_DIR}/settings.json`,
      '{ not valid json',
    );
    expect(result).not.toBeNull();
    expect(result).toContain('Invalid JSON');
  });

  // 【補足】JSON としては正しくても、トップレベルがオブジェクトでない（文字列）場合はエラー。
  it('should return error for non-object JSON', async () => {
    const { CONFIG_DIR } = await import('@qwen-code/core');
    const result = validator(
      `/project/${CONFIG_DIR}/settings.json`,
      '"just a string"',
    );
    expect(result).not.toBeNull();
    expect(result).toContain('must contain a JSON object');
  });

  // 【補足】配列もオブジェクトではないのでエラー。JavaScript では typeof [] === 'object' になるため、
  // 配列を別扱いしているかを確認する意味がある。
  it('should return error for array JSON', async () => {
    const { CONFIG_DIR } = await import('@qwen-code/core');
    const result = validator(
      `/project/${CONFIG_DIR}/settings.json`,
      '[1, 2, 3]',
    );
    expect(result).not.toBeNull();
    expect(result).toContain('must contain a JSON object');
  });

  // 【補足】空オブジェクト {} は最小の正しい設定として受け入れる。
  it('should return null for empty object (minimal valid settings)', async () => {
    const { CONFIG_DIR } = await import('@qwen-code/core');
    const result = validator(`/project/${CONFIG_DIR}/settings.json`, '{}');
    expect(result).toBeNull();
  });

  // 【補足】フィールドの型違反（model.name が数値）はスキーマ検証でエラーになる。
  it('should return error for invalid field types', async () => {
    const { CONFIG_DIR } = await import('@qwen-code/core');
    const invalidSettings = JSON.stringify({
      model: { name: 12345 },
    });
    const result = validator(
      `/project/${CONFIG_DIR}/settings.json`,
      invalidSettings,
    );
    expect(result).not.toBeNull();
  });

  // 【補足】settings.local.json（個人用のローカル設定）も設定ファイルとして同様に検証されることを確認する。
  it('should work with settings.local.json path', async () => {
    const { CONFIG_DIR } = await import('@qwen-code/core');
    const validSettings = JSON.stringify({ model: { name: 'gemini-flash' } });
    const result = validator(
      `/project/${CONFIG_DIR}/settings.local.json`,
      validSettings,
    );
    expect(result).toBeNull();
  });
});
