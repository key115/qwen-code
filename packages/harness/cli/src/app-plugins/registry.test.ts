/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Command, Option } from '@commander-js/extra-typings';
import { afterEach, expect, it, vi } from 'vitest';
import type { AppPlugin } from './types.js';
import { CommandKind, type SlashCommand } from '../ui/commands/types.js';
import { MockTool } from '../../../core/src/test-utils/mock-tool.js';

// 【補足】このファイルの役割: app-plugins/registry.ts の AppPluginRegistry
// （core の BuiltinPluginRegistry を CLI 向けに拡張したもの）のライフサイクルを検証する。
// 主な観点:
//   - 初期化前でも端末コマンド・ルートオプション（ヘルプ表示に必要なメタデータ）は取得できる。
//   - スラッシュコマンドやプロンプト提案は初期化（準備完了）後にだけ公開される。
//   - initialize()/dispose() は何度呼んでも 1 回しか実行されない（冪等）。
//   - 初期化失敗時は dispose され、中途半端な状態の提供物を公開しない。
// レジストリは test-utils/appPluginFixture.ts の createAppPluginFixture() で
// テストファイルごとに独立に作る（グローバル状態を共有しないため）。

// Use the real Core registry without importing the unrelated Core services.
// 無関係な Core のサービスは読み込まず、本物の Core レジストリを使う。
vi.mock('@qwen-code/core', async () => ({
  ...(await import('../../../core/src/builtin-plugins/registry.js')),
  runLogger: { warn: vi.fn() },
}));
// 【補足】vi.mock() は vitest の巻き上げ（hoist）機能でファイル先頭に移動して実行される。
// '@qwen-code/core' 全体の代わりに builtin-plugins/registry.js だけを差し込み、
// ログ出力 runLogger はダミー関数にしている（テストを軽く・副作用なしにするため）。
import { createAppPluginFixture } from '../test-utils/appPluginFixture.js';
const { registerAppPlugins,
  getAppPluginPromptSuggestionContributions,
  getAppPluginSlashCommands,
  getAppPluginRootOptions,
  getAppPluginTerminalCommands,
 initializeAppPlugins, disposeAppPlugins, getAppPluginTools } = createAppPluginFixture();

// 【補足】initializeAppPlugins() に渡すプラグインコンテキスト（BuiltinPluginContext の一部）の最小スタブ。
// `as const` はリテラル型 'interactive' として固定する指定（string に広げない）。
const context = {
  mode: 'interactive' as const,
  isSettingSourceAllowed: () => true,
  notifyChanged: async () => {},
  whenReady: async () => {},
};

// 【補足】各テスト後にプラグインを破棄し、空の一覧で登録し直して次のテストへ状態を持ち越さない。
afterEach(async () => {
  await disposeAppPlugins();
  registerAppPlugins([]);
});

// 【補足】中心となるライフサイクルのテスト。手順:
//   1. 登録直後（未初期化）: ルートオプション・端末コマンドは見えるが、スラッシュコマンドと
//      プロンプト提案は空で、getSlashCommands()/initialize() はまだ呼ばれていない。
//      → `qwen --help` などで重い初期化をせずにコマンド一覧を出せることの確認。
//   2. initializeAppPlugins() を 2 回呼んでも initialize は 1 回だけ（core の共通ライフサイクル）。
//   3. 初期化後はスラッシュコマンド（同一オブジェクト）・プロンプト提案・ツールが取得できる。
//   4. dispose を 2 回呼んでも 1 回だけ実行され、その後は再び空になる。
it('keeps terminal help available before initialization and shares the Core lifecycle', async () => {
  let slashCommands: SlashCommand[] = [];
  let promptContributions = [{ id: 'example', prompt: 'Example prompt' }];
  const terminal = new Command('example').description('Example');
  const rootOption = new Option('--example-root');
  const tool = new MockTool({ name: 'ExampleTool', description: 'Example' });
  const plugin: AppPlugin = {
    apiVersion: 1,
    id: 'example',
    initialize: vi.fn(async () => {
      slashCommands = [
        {
          name: 'example',
          description: 'Example',
          kind: CommandKind.BUILT_IN,
          altNames: ['ex'],
          progressMessage: 'Working...',
          completion: () => ['argument'],
          action: async () => ({
            type: 'message',
            messageType: 'info',
            content: 'ok',
          }),
        },
      ];
    }),
    dispose: vi.fn(async () => {}),
    getRootOptions: () => [rootOption],
    getTerminalCommands: () => [terminal],
    getSlashCommands: vi.fn(() => slashCommands),
    getPromptSuggestionContributions: vi.fn(() => promptContributions),
    getTools: () => [tool],
  };
  registerAppPlugins([plugin]);
  expect(getAppPluginRootOptions()).toEqual([rootOption]);
  expect(getAppPluginTerminalCommands()).toEqual([terminal]);
  expect(getAppPluginSlashCommands()).toEqual([]);
  expect(getAppPluginPromptSuggestionContributions()).toEqual([]);
  expect(plugin.getSlashCommands).not.toHaveBeenCalled();
  expect(plugin.initialize).not.toHaveBeenCalled();

  await initializeAppPlugins(context);
  await initializeAppPlugins(context);
  expect(plugin.initialize).toHaveBeenCalledOnce();
  expect(getAppPluginSlashCommands()).toEqual(slashCommands);
  expect(getAppPluginSlashCommands()[0]).toBe(slashCommands[0]);
  expect(getAppPluginPromptSuggestionContributions()).toEqual(
    promptContributions,
  );
  expect(getAppPluginTools()).toEqual([tool]);

  // Contributions are read again, rather than cached at initialization.
  // 提供項目を初期化時にキャッシュせず、再度読み出す。
  // 【補足】slashCommands / promptContributions 変数を書き換えると、次の取得結果にすぐ反映される
  // ことを確かめている。キャッシュされていると、設定変更後の再読み込み（refresh）で古い一覧が残ってしまう。
  slashCommands = [];
  expect(getAppPluginSlashCommands()).toEqual([]);
  slashCommands = [
    {
      name: 'updated',
      description: 'Updated',
      kind: CommandKind.BUILT_IN,
      action: async () => ({
        type: 'message',
        messageType: 'info',
        content: 'ok',
      }),
    },
  ];
  expect(getAppPluginSlashCommands()).toEqual(slashCommands);
  promptContributions = [];
  expect(getAppPluginPromptSuggestionContributions()).toEqual([]);
  await disposeAppPlugins();
  await disposeAppPlugins();
  expect(plugin.dispose).toHaveBeenCalledOnce();
  expect(getAppPluginSlashCommands()).toEqual([]);
  expect(getAppPluginPromptSuggestionContributions()).toEqual([]);
});

// 【補足】端末コマンドは Command 単体だけでなく { command, hidden, startup } 形式でも提供できる。
// hidden（ヘルプに出さない）や startup: 'local'（フレームワークを起動しない）といった
// メタデータが、初期化前の取得でも欠落せずそのまま返ることを確認する。
it('preserves hidden command metadata contributed through AppPlugin before initialization', () => {
  const initialize = vi.fn(async () => {});
  const contribution = {
    command: new Command('management'),
    hidden: true,
    startup: 'local' as const,
  };
  registerAppPlugins([
    {
      apiVersion: 1,
      id: 'command-plugin',
      initialize,
      dispose: async () => {},
      getTerminalCommands: () => [contribution],
    },
  ]);

  expect(getAppPluginTerminalCommands()).toEqual([contribution]);
  expect(initialize).not.toHaveBeenCalled();
});

// 【補足】initialize() が例外を投げた場合: 例外は呼び出し元に伝わり、後始末として dispose が呼ばれ、
// スラッシュコマンドは公開されない（getSlashCommands 自体が呼ばれない）ことを確認する。
// 失敗したプラグインのコマンドが UI に出ると、実行時にさらに壊れた動作を招くため。
it('does not expose slash commands after a partial initialization failure', async () => {
  const plugin: AppPlugin = {
    apiVersion: 1,
    id: 'broken',
    initialize: async () => {
      throw new Error('failed');
    },
    dispose: vi.fn(async () => {}),
    getSlashCommands: vi.fn(() => []),
  };
  registerAppPlugins([plugin]);
  await expect(initializeAppPlugins(context)).rejects.toThrow('failed');
  expect(plugin.dispose).toHaveBeenCalledOnce();
  expect(getAppPluginSlashCommands()).toEqual([]);
  expect(plugin.getSlashCommands).not.toHaveBeenCalled();
});

// 【補足】registerAppPlugins([]) で登録し直すと、前のプラグインの端末コマンドが残らないことを確認する。
// 前回のホスト（別アプリ）の提供物が混ざり込むのを防ぐ。
it('clears CLI command contributions when a new host registers no plugins', () => {
  registerAppPlugins([
    {
      apiVersion: 1,
      id: 'previous',
      initialize: async () => {},
      dispose: async () => {},
      getTerminalCommands: () => [
        new Command('previous').description('Previous'),
      ],
    },
  ]);
  registerAppPlugins([]);
  expect(getAppPluginTerminalCommands()).toEqual([]);
  expect(getAppPluginSlashCommands()).toEqual([]);
});
