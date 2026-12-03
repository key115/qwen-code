/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  resolveField,
  resolveOptionalField,
  layer,
  envLayer,
  cliSource,
  settingsSource,
  defaultSource,
} from './configResolver.js';

// 【補足】このファイルの役割: configResolver.ts（設定値を複数の出所から優先順位付きで解決する仕組み）の単体テスト。
// 設定値は「CLI 引数 > 環境変数 > settings.json > 既定値」のように複数の層（layer）から来る。
// resolveField() は層を先頭から順に見て最初に「値がある」層を採用し、値と一緒にその出所（source）を返す。
// 出所は「この設定はどこから来たか」の表示・デバッグに使われる。
// 主な利用元: packages/core/src/models/modelConfigResolver.ts、packages/core/src/core/contentGenerator.ts。

describe('configResolver', () => {
  describe('resolveField', () => {
    // 【補足】CLI 層が undefined のため飛ばされ、2 番目の環境変数層の値と出所が採用されることを確認。
    it('returns first present value from layers', () => {
      const result = resolveField(
        [
          layer(undefined, cliSource('--model')),
          envLayer({ MODEL: 'from-env' }, 'MODEL'),
          layer('from-settings', settingsSource('model.name')),
        ],
        'default-model',
      );

      expect(result.value).toBe('from-env');
      expect(result.source).toEqual({ kind: 'env', envKey: 'MODEL' });
    });

    it('returns default when all layers are undefined', () => {
      const result = resolveField(
        [layer(undefined, cliSource('--model')), envLayer({}, 'MODEL')],
        'default-model',
        defaultSource('default-model'),
      );

      expect(result.value).toBe('default-model');
      expect(result.source).toEqual({
        kind: 'default',
        detail: 'default-model',
      });
    });

    it('respects layer priority order', () => {
      const result = resolveField(
        [
          layer('cli-value', cliSource('--model')),
          envLayer({ MODEL: 'env-value' }, 'MODEL'),
          layer('settings-value', settingsSource('model.name')),
        ],
        'default',
      );

      expect(result.value).toBe('cli-value');
      expect(result.source.kind).toBe('cli');
    });

    // 【補足】空文字列は「値なし」とみなして次の層へ進む（例: MODEL="" を設定しても既定値を潰さない）。
    it('skips empty strings', () => {
      const result = resolveField(
        [
          layer('', cliSource('--model')),
          envLayer({ MODEL: 'env-value' }, 'MODEL'),
        ],
        'default',
      );

      expect(result.value).toBe('env-value');
    });
  });

  // 【補足】resolveOptionalField: 既定値を持たない版。どの層にも値がなければ undefined を返す。
  describe('resolveOptionalField', () => {
    it('returns undefined when no value present', () => {
      const result = resolveOptionalField([
        layer(undefined, cliSource('--key')),
        envLayer({}, 'KEY'),
      ]);

      expect(result).toBeUndefined();
    });

    it('returns first present value', () => {
      const result = resolveOptionalField([
        layer(undefined, cliSource('--key')),
        envLayer({ KEY: 'found' }, 'KEY'),
      ]);

      expect(result).toBeDefined();
      expect(result!.value).toBe('found');
      expect(result!.source.kind).toBe('env');
    });
  });

  // 【補足】envLayer: 環境変数オブジェクトから 1 キーを読んで層を作る。第 3 引数の変換関数で
  // 文字列を数値などに変換できる（環境変数は常に文字列のため）。
  describe('envLayer', () => {
    it('creates layer from environment variable', () => {
      const env = { MY_VAR: 'my-value' };
      const result = envLayer(env, 'MY_VAR');

      expect(result.value).toBe('my-value');
      expect(result.source).toEqual({ kind: 'env', envKey: 'MY_VAR' });
    });

    it('handles missing environment variable', () => {
      const env = {};
      const result = envLayer(env, 'MISSING_VAR');

      expect(result.value).toBeUndefined();
      expect(result.source).toEqual({ kind: 'env', envKey: 'MISSING_VAR' });
    });

    it('supports transform function', () => {
      const env = { PORT: '3000' };
      const result = envLayer(env, 'PORT', (v) => parseInt(v, 10));

      expect(result.value).toBe(3000);
    });
  });

  // 【補足】出所（source）を表すオブジェクトを作るファクトリー関数。kind フィールドで種類を区別する
  // 判別可能なユニオン型（discriminated union）で、Java の sealed interface + record の組み合わせに近い。
  describe('source factory functions', () => {
    it('creates CLI source', () => {
      expect(cliSource('--model')).toEqual({ kind: 'cli', detail: '--model' });
    });

    it('creates settings source', () => {
      expect(settingsSource('model.name')).toEqual({
        kind: 'settings',
        settingsPath: 'model.name',
      });
    });

    it('creates default source', () => {
      expect(defaultSource('my-default')).toEqual({
        kind: 'default',
        detail: 'my-default',
      });
    });
  });
});
