/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { MockTool } from '../test-utils/mock-tool.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import type { AnyDeclarativeTool } from '../tools/tools.js';
import { runLogger } from '../utils/runLogger.js';
import {
  disposeBuiltinPlugins,
  initializeBuiltinPlugins,
  registerBuiltinPlugins,
  getBuiltinPluginRegistry,
} from '../test-utils/builtinPluginLifecycle.js';
import { syncBuiltinPluginTools } from './tool.js';

// 【補足】このファイルの役割: tool.ts の syncBuiltinPluginTools()（組み込みプラグインが提供するツールを
// ホストの ToolRegistry へ差分同期する関数。config/config.ts から呼ばれる）の単体テスト。
// 検証観点: 新規登録 / 同名ホストツールの置き換え / 提供取り下げ時の削除（ホスト版は復活しない）/
// 変更なしなら再登録しない / 不正名・重複名は警告してスキップ。
//
// 【補足】変数の役割:
// - registry: 本物の ToolRegistry。Config は除外ツール一覧だけ使うので、その部分だけのダミーを `as unknown as Config` で渡す
// - owned: 「プラグイン層が登録したツール名」の集合。呼び出しをまたいで保持し、次回同期で削除対象を判定する
// - tools: プラグインの getTools() が返す一覧。テスト中に差し替えると「提供内容の変化」を再現できる
// MockTool（test-utils/mock-tool.ts）は実行すると固定メッセージを返すだけのテスト用ツール。
let registry: ToolRegistry;
let owned: Set<string>;
let tools: AnyDeclarativeTool[];

function tool(name: string, description = 'Plugin tool'): MockTool {
  return new MockTool({ name, description });
}

// 【補足】各テストの前に、ExampleTool を 1 つ提供するプラグインを登録・初期化しておく
// （syncBuiltinPluginTools は Registry が ready のときだけツールを取得するため）。
beforeEach(async () => {
  registry = new ToolRegistry({
    getExcludeTools: () => new Set<string>(),
  } as unknown as Config);
  owned = new Set();
  tools = [tool('ExampleTool')];
  registerBuiltinPlugins([
    {
      apiVersion: 1,
      id: 'override-test',
      initialize: async () => {},
      dispose: async () => {},
      getTools: () => tools,
    },
  ]);
  await initializeBuiltinPlugins({
    mode: 'interactive',
    isSettingSourceAllowed: () => true,
    whenReady: async () => {},
    notifyChanged: async () => {},
  });
});

afterEach(async () => {
  await disposeBuiltinPlugins();
  registerBuiltinPlugins([]);
});

// 【補足】ホストに無いツールは追加され、LLM に渡す関数宣言（function declarations）にも現れ、実行もできることを確認する。
it('registers a tool the host does not already have', async () => {
  syncBuiltinPluginTools(registry, owned, getBuiltinPluginRegistry());
  const registered = registry.getTool('ExampleTool');
  expect(registered).toBe(tools[0]);
  expect(registry.getFunctionDeclarations()).toEqual([
    expect.objectContaining({ name: 'ExampleTool', description: 'Plugin tool' }),
  ]);
  await expect(
    registered!.build({}).execute(new AbortController().signal),
  ).resolves.toEqual({
    llmContent: 'Tool ExampleTool executed successfully.',
    returnDisplay: 'Tool ExampleTool executed successfully.',
  });
});

// 【補足】同名のホストツールがある場合、プラグイン版が優先して置き換える（2 つ並ばず 1 つだけ残る）。
// 製品ビルドがオープン版のツール実装を差し替えるための仕組み。
it('replaces a host tool of the same name', () => {
  const host = tool('ExampleTool', 'Host tool');
  registry.registerTool(host);
  expect(registry.getFunctionDeclarations()[0].description).toBe('Host tool');

  syncBuiltinPluginTools(registry, owned, getBuiltinPluginRegistry());
  expect(registry.getAllToolNames()).toEqual(['ExampleTool']);
  expect(registry.getTool('ExampleTool')).toBe(tools[0]);
  expect(registry.getFunctionDeclarations()[0].description).toBe(
    'Plugin tool',
  );
});

it('removes the tool when the contribution is withdrawn, without restoring the host', () => {
  registry.registerTool(tool('ExampleTool', 'Host tool'));
  syncBuiltinPluginTools(registry, owned, getBuiltinPluginRegistry());
  expect(registry.getTool('ExampleTool')).toBe(tools[0]);

  tools = [];
  syncBuiltinPluginTools(registry, owned, getBuiltinPluginRegistry());
  // The product build replaces the open implementation outright, so there is
  // no host implementation left to fall back to.
  // 製品ビルドはオープン版の実装を丸ごと置き換えるので、フォールバック先のホスト実装は残っていない。
  // 【補足】そのため取り下げ後はツール自体が消え、owned も空になる。
  expect(registry.getTool('ExampleTool')).toBeUndefined();
  expect(registry.getAllToolNames()).toEqual([]);
  expect(owned.size).toBe(0);
});

// 【補足】既に削除済みのツールをもう一度同期しても例外にならない（同期処理の冪等性）。
it('tolerates repeated withdrawal', () => {
  syncBuiltinPluginTools(registry, owned, getBuiltinPluginRegistry());
  tools = [];
  syncBuiltinPluginTools(registry, owned, getBuiltinPluginRegistry());
  syncBuiltinPluginTools(registry, owned, getBuiltinPluginRegistry());
  expect(registry.getAllToolNames()).toEqual([]);
});

// 【補足】同じインスタンスなら再登録しない。再登録すると ToolRegistry が上書きの警告を出すため、
// runLogger.warn をスパイして警告が一度も出ないことで確認している（mockImplementation で出力は抑止）。
it('leaves an unchanged contribution alone instead of re-registering it', () => {
  const warn = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
  syncBuiltinPluginTools(registry, owned, getBuiltinPluginRegistry());
  const registered = registry.getTool('ExampleTool');
  expect(warn).not.toHaveBeenCalled();

  syncBuiltinPluginTools(registry, owned, getBuiltinPluginRegistry());

  expect(warn).not.toHaveBeenCalled();
  expect(registry.getTool('ExampleTool')).toBe(registered);
  expect([...owned]).toEqual(['ExampleTool']);
});

// 【補足】同名でも別インスタンスに変わったら新しいものに差し替える（owned は 1 件のまま）。
it('refreshes an existing contribution in place', () => {
  syncBuiltinPluginTools(registry, owned, getBuiltinPluginRegistry());
  const updated = tool('ExampleTool', 'Updated plugin tool');
  tools = [updated];
  syncBuiltinPluginTools(registry, owned, getBuiltinPluginRegistry());
  expect(registry.getTool('ExampleTool')).toBe(updated);
  expect(owned.size).toBe(1);
});

// 【補足】MCP ツール名は `mcp__<サーバー名>__<ツール名>` 形式でハイフンを含みうる。
// それも有効な名前として受け入れ、同名の既存ツールを置き換えられることを確認する。
it('accepts hyphenated names so host and MCP tools can be replaced', () => {
  const name = 'mcp__qw-builtin__present_files';
  registry.registerTool(tool(name, 'Host tool'));
  tools = [tool(name)];
  syncBuiltinPluginTools(registry, owned, getBuiltinPluginRegistry());
  expect(registry.getTool(name)).toBe(tools[0]);
  expect(registry.getAllToolNames()).toEqual([name]);
});

// 【補足】空白を含むなど不正な名前のツールは、例外で全体を止めずに警告してスキップし、正常なツールは登録する。
it('skips an invalid name, warns, and still registers the usable ones', () => {
  const warn = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
  const usable = tool('ExampleTool');
  tools = [usable, tool('invalid name')];
  expect(() => syncBuiltinPluginTools(registry, owned, getBuiltinPluginRegistry())).not.toThrow();
  expect(warn).toHaveBeenCalledWith(
    '[builtin-plugins] Skipping tool with an invalid name',
    { name: 'invalid name' },
  );
  expect(registry.getTool('ExampleTool')).toBe(usable);
  expect([...owned]).toEqual(['ExampleTool']);
});

// 【補足】プラグインが同名ツールを 2 つ提供した場合は先勝ちで、2 つ目は警告してスキップする。
it('keeps the first of two duplicate names and warns', () => {
  const warn = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
  const first = tool('ExampleTool', 'First');
  const second = tool('ExampleTool', 'Second');
  tools = [first, second];
  expect(() => syncBuiltinPluginTools(registry, owned, getBuiltinPluginRegistry())).not.toThrow();
  expect(warn).toHaveBeenCalledWith(
    '[builtin-plugins] Skipping duplicate plugin tool',
    { name: 'ExampleTool' },
  );
  expect(registry.getTool('ExampleTool')).toBe(first);
  expect([...owned]).toEqual(['ExampleTool']);
});
