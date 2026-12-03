/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, it, vi } from 'vitest';
import {
  registerBuiltinPlugins,
  initializeBuiltinPlugins,
  disposeBuiltinPlugins,
  getBuiltinPluginRegistry,
  getBuiltinPluginSkills,
  getBuiltinPluginHooks,
  getBuiltinPluginTools,
  getConfiguredBuiltinPluginToolCheckers,
  areBuiltinPluginsReady,
} from '../test-utils/builtinPluginLifecycle.js';
import type { BuiltinPlugin } from './types.js';
import { alwaysAllowChecker } from '../tools/tool-checkers/rule-precedence.js';

// 【補足】このファイルの役割: 組み込みプラグイン（BuiltinPlugin）の登録〜初期化の流れと、
// index.ts の collectToolCheckers()（各プラグインのツール権限チェッカーを 1 つの Map に集める処理）の検証。
// 本番コードにはグローバルな Registry が無いため、test-utils/builtinPluginLifecycle.ts のテスト用ラッパー
// （モジュール内変数に plugins / registry を保持する）経由で操作する。
// registerBuiltinPlugins() の時点で collectToolCheckers() が走るので、チェッカーの検証エラーは
// 「登録時に」例外になる、という点が多くのテストの前提になっている。
// alwaysAllowChecker() は「常に許可」を返す本物のチェッカー生成関数で、ダミーとして使っている。

// 【補足】モジュール内のグローバル状態がテスト間で漏れないよう、毎回 dispose して空リストで登録し直す。
afterEach(async () => {
  await disposeBuiltinPlugins();
  registerBuiltinPlugins([]);
});

// 【補足】プラグインが 0 件なら Registry 自体を作らない（無駄な初期化を避ける）。
// そのため ready にはならず、getBuiltinPluginRegistry() は「not initialized」で例外、各一覧は空配列、
// コールバック（notifyChanged / whenReady）も呼ばれない。dispose を 2 回呼んでも安全なこと（冪等性）も確認する。
it('skips registry creation for an empty plugin list', async () => {
  registerBuiltinPlugins([]);
  const notifyChanged = vi.fn();
  const whenReady = vi.fn();
  await initializeBuiltinPlugins({
    mode: 'interactive',
    isSettingSourceAllowed: () => true,
    notifyChanged,
    whenReady,
  });
  expect(areBuiltinPluginsReady()).toBe(false);
  expect(() => getBuiltinPluginRegistry()).toThrow('not initialized');
  expect(getBuiltinPluginSkills()).toEqual([]);
  expect(getBuiltinPluginHooks()).toEqual([]);
  expect(getBuiltinPluginTools()).toEqual([]);
  expect(notifyChanged).not.toHaveBeenCalled();
  expect(whenReady).not.toHaveBeenCalled();
  await disposeBuiltinPlugins();
  await disposeBuiltinPlugins();
});

// 【補足】ツール権限チェッカーは PermissionManager の構築時（プラグインの initialize() より前）に必要になるため、
// 登録しただけで取得できなければならない。initialize が呼ばれていないこと、
// getToolCheckers は登録時の 1 回だけ呼ばれ、以降はキャッシュされた結果が返ることも確認する。
it('exposes tool checkers before plugin initialization', () => {
  const initialize = vi.fn(async () => {});
  const checker = alwaysAllowChecker(
    'ProductLookup',
    'product_lookup.default.allow',
  );
  const getToolCheckers = vi.fn(
    () => new Map([['ProductLookup', checker]]),
  );
  registerBuiltinPlugins([
    {
      apiVersion: 1,
      id: 'tool-permissions',
      initialize,
      getToolCheckers,
      dispose: async () => {},
    },
  ]);

  expect(getConfiguredBuiltinPluginToolCheckers()).toEqual(
    new Map([['ProductLookup', checker]]),
  );
  expect(initialize).not.toHaveBeenCalled();
  expect(areBuiltinPluginsReady()).toBe(false);
  getConfiguredBuiltinPluginToolCheckers();
  expect(getToolCheckers).toHaveBeenCalledTimes(1);
});

// 【補足】同じツール名のチェッカーを 2 つのプラグインが提供すると、どちらの判定を使うか曖昧になるため登録時に拒否する。
it('rejects duplicate tool checkers', () => {
  const checker = alwaysAllowChecker('ProductLookup');

  expect(() =>
    registerBuiltinPlugins([
      {
        apiVersion: 1,
        id: 'first',
        initialize: async () => {},
        getToolCheckers: () => new Map([['ProductLookup', checker]]),
        dispose: async () => {},
      },
      {
        apiVersion: 1,
        id: 'second',
        initialize: async () => {},
        getToolCheckers: () => new Map([['ProductLookup', checker]]),
        dispose: async () => {},
      },
    ]),
  ).toThrow('Duplicate builtin plugin tool checker: ProductLookup');
});

// 【補足】it.each は同じテストを引数違いで複数回実行する（JUnit の @ParameterizedTest に相当、%j は JSON 表記で埋め込み）。
// チェッカー名はツール名の規則（英字で始まり英数字・_・- のみ）に従う必要があり、空文字・空白入り・
// 権限ルール構文（`Bash(git:*)`）のような値は拒否される。
it.each(['', 'bad name', 'Bash(git:*)', 'Read Write'])(
  'rejects invalid checker name %j during registration',
  (name) => {
    expect(() =>
      registerBuiltinPlugins([
        {
          apiVersion: 1,
          id: 'invalid-name',
          initialize: async () => {},
          getToolCheckers: () =>
            new Map([[name, alwaysAllowChecker(name)]]),
          dispose: async () => {},
        },
      ]),
    ).toThrow('Invalid builtin plugin tool checker name');
  },
);

// 【補足】チェッカー本体が undefined のような不正値の場合も登録時に例外にする。
// `as unknown as ...` は型検査をわざとすり抜けさせるための二段キャスト（TypeScript では直接の不整合キャストは
// エラーになるため unknown を経由する）。型を無視した JS からの呼び出しを模している。
it('rejects an invalid checker during registration', () => {
  expect(() =>
    registerBuiltinPlugins([
      {
        apiVersion: 1,
        id: 'invalid-checker',
        initialize: async () => {},
        getToolCheckers: () =>
          new Map([['Broken', undefined]]) as unknown as ReturnType<
            NonNullable<BuiltinPlugin['getToolCheckers']>
          >,
        dispose: async () => {},
      },
    ]),
  ).toThrow('Invalid builtin plugin tool checker from invalid-checker: Broken');
});

// 【補足】プラグイン配列の要素自体が undefined の場合も、何番目が不正かを示すメッセージで拒否する。
it('rejects an invalid plugin during registration', () => {
  expect(() =>
    registerBuiltinPlugins([
      undefined as unknown as BuiltinPlugin,
    ]),
  ).toThrow('Invalid builtin plugin at index 0');
});
