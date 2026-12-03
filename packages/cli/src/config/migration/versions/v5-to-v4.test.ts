/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { V5ToV4Migration } from './v5-to-v4.js';

// 【補足】このファイルの役割: 降格（downgrade）移行 v5 → v4（v5-to-v4.ts の V5ToV4Migration）の単体テスト。
// #5089 で導入され後に取り消された v5 形式では、modelProviders の各値が
// { protocol, models } というオブジェクト（ProviderConfig）だった。取り消し後のコードは v4 形式
// （各値がモデル定義の配列）しか読めないため、v5 で保存済みの設定を v4 に戻す。例:
//   v5: modelProviders.openai = { protocol: 'openai', models: [{ id: 'gpt-4o' }] }
//   v4: modelProviders.openai = [{ id: 'gpt-4o' }]
// v4 ではプロトコルはプロバイダーキー（openai / vertex-ai など）から導くため protocol は捨てるが、
// キーから導くものと食い違う場合は情報が失われるので warnings で知らせる。
// この移行は ALL_MIGRATIONS（昇順チェーン）とは別枠で migration/index.ts から実行される。

describe('V5ToV4Migration', () => {
  const migration = new V5ToV4Migration();

  it('declares a v5 -> v4 transition', () => {
    expect(migration.fromVersion).toBe(5);
    expect(migration.toVersion).toBe(4);
  });

  // 【補足】$version: 5 なら true、6 以上など未知の新しいバージョンは false（壊さないため触らない）。
  // $version が無い場合は、modelProviders にオブジェクト形式（v5 形式）の値が 1 つでもあるかで判定する。
  describe('shouldMigrate', () => {
    it('returns true for V5 settings with object modelProviders', () => {
      expect(
        migration.shouldMigrate({
          $version: 5,
          modelProviders: {
            openai: { protocol: 'openai', models: [{ id: 'gpt-4o' }] },
          },
        }),
      ).toBe(true);
    });

    it('returns true for V5 settings without modelProviders', () => {
      expect(migration.shouldMigrate({ $version: 5 })).toBe(true);
    });

    it('returns false for V4 settings', () => {
      expect(
        migration.shouldMigrate({
          $version: 4,
          modelProviders: { openai: [{ id: 'gpt-4o' }] },
        }),
      ).toBe(false);
    });

    it('returns false for an unknown newer version', () => {
      expect(migration.shouldMigrate({ $version: 6 })).toBe(false);
    });

    it('returns false for non-object input', () => {
      expect(migration.shouldMigrate(null)).toBe(false);
      expect(migration.shouldMigrate('x')).toBe(false);
      expect(migration.shouldMigrate(42)).toBe(false);
    });

    it('returns true for versionless settings with object modelProviders', () => {
      expect(
        migration.shouldMigrate({
          modelProviders: {
            openai: { protocol: 'openai', models: [{ id: 'gpt-4o' }] },
          },
        }),
      ).toBe(true);
    });

    it('returns false for versionless settings with array modelProviders', () => {
      expect(
        migration.shouldMigrate({
          modelProviders: { openai: [{ id: 'gpt-4o' }] },
        }),
      ).toBe(false);
    });

    it('returns false for versionless settings without modelProviders', () => {
      expect(migration.shouldMigrate({})).toBe(false);
    });
  });

  describe('migrate', () => {
    it('unwraps the ProviderConfig object back to a models array', () => {
      const input = {
        $version: 5,
        modelProviders: {
          openai: {
            protocol: 'openai',
            models: [{ id: 'gpt-4o', name: 'GPT-4o' }],
          },
        },
      };
      const { settings, warnings } = migration.migrate(input, 'user') as {
        settings: Record<string, unknown>;
        warnings: string[];
      };

      expect(settings['$version']).toBe(4);
      expect(settings['modelProviders']).toEqual({
        openai: [{ id: 'gpt-4o', name: 'GPT-4o' }],
      });
      expect(warnings).toEqual([]);
    });

    it('unwraps multiple providers and drops the protocol field', () => {
      const input = {
        $version: 5,
        modelProviders: {
          openai: { protocol: 'openai', models: [{ id: 'gpt-4o' }] },
          'vertex-ai': { protocol: 'gemini', models: [{ id: 'gemini-pro' }] },
          anthropic: { protocol: 'anthropic', models: [{ id: 'claude-3' }] },
        },
      };
      const { settings, warnings } = migration.migrate(input, 'user') as {
        settings: Record<string, unknown>;
        warnings: string[];
      };

      expect(settings['modelProviders']).toEqual({
        openai: [{ id: 'gpt-4o' }],
        'vertex-ai': [{ id: 'gemini-pro' }],
        anthropic: [{ id: 'claude-3' }],
      });
      // vertex-ai -> gemini is the key-derived protocol, so no warning.
      //
      // 日本語
      // vertex-ai -> gemini はキーから導くプロトコルなので、警告しない。
      expect(warnings).toEqual([]);
    });

    it('warns when an explicit protocol differs from the key-derived one', () => {
      const input = {
        $version: 5,
        modelProviders: {
          openai: { protocol: 'anthropic', models: [{ id: 'weird' }] },
        },
      };
      const { settings, warnings } = migration.migrate(input, 'user') as {
        settings: Record<string, unknown>;
        warnings: string[];
      };

      expect(settings['modelProviders']).toEqual({ openai: [{ id: 'weird' }] });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('openai');
      expect(warnings[0]).toContain('anthropic');
    });

    it('treats a wrapped config with missing models as an empty array', () => {
      const input = {
        $version: 5,
        modelProviders: {
          openai: { protocol: 'openai' },
        },
      };
      const { settings } = migration.migrate(input, 'user') as {
        settings: Record<string, unknown>;
      };
      expect(settings['modelProviders']).toEqual({ openai: [] });
    });

    it('leaves already-array values untouched', () => {
      const input = {
        $version: 5,
        modelProviders: {
          openai: [{ id: 'gpt-4o' }],
        },
      };
      const { settings } = migration.migrate(input, 'user') as {
        settings: Record<string, unknown>;
      };
      expect(settings['modelProviders']).toEqual({
        openai: [{ id: 'gpt-4o' }],
      });
    });

    it('sets $version to 4 even without modelProviders', () => {
      const input = { $version: 5, ui: { theme: 'dark' } };
      const { settings } = migration.migrate(input, 'user') as {
        settings: Record<string, unknown>;
      };
      expect(settings['$version']).toBe(4);
      expect(settings['ui']).toEqual({ theme: 'dark' });
    });

    // 【補足】structuredClone は値の深いコピー（deep copy）を作る標準 API。移行前のスナップショットと
    // 比較して、入力オブジェクトが書き換えられていないこと（純粋関数であること）を確認する。
    it('does not mutate the input object', () => {
      const input = {
        $version: 5,
        modelProviders: {
          openai: { protocol: 'openai', models: [{ id: 'gpt-4o' }] },
        },
      };
      const snapshot = structuredClone(input);
      migration.migrate(input, 'user');
      expect(input).toEqual(snapshot);
    });

    it('throws for non-object input', () => {
      expect(() => migration.migrate(null, 'user')).toThrow();
    });
  });
});
