/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The table has to be complete: the module refuses any tool it has no check for,
 * so a tool missing from the registry cannot run. These tests are what makes
 * that failure loud at build time rather than at the user's first call.
 *
 * 日本語
 * このテーブル（ツール名 → 権限チェッカー）は漏れなく揃っている必要がある。
 * このモジュールはチェッカーの無いツールを拒否するため、登録漏れのツールは実行できない。
 * これらのテストは、その失敗をユーザーの最初の呼び出し時ではなく、ビルド（テスト）時点で
 * はっきり検出するためのもの。
 */

// 【補足】このファイルの役割: checker-registry.ts の createToolCheckerMap() が作る
// 「ツール名 → HostToolChecker（権限チェッカー）」の Map を検証するテスト。
// 権限チェッカーは、モデルがツールを呼ぶ前に allow（そのまま実行）/ ask（ユーザーに確認）/
// deny（拒否）のいずれかを返す関門。主に次を確認する:
//   1. 組み込みツールすべてにチェッカーが登録されている（動画系はプラグイン提供なので除外）
//   2. 注入された内部パス（internalPaths: プロジェクト用ストレージ等）への操作は確認なしで許可される
//   3. AskUserQuestion のように「確認すること自体が機能」のツールは allow ルールでも ask のまま
//   4. プロダクトプラグインが渡すチェッカーもホストの権限ルール（deny 等）で包まれる
// 関連: rule-precedence.ts（ルール優先順位のラッパー群）、tool-names.ts（ツール名定数）。

import { describe, expect, it } from 'vitest';
import {
  PermissionModes,
  rulesForToolName,
  type PermissionRules,
  type ToolCheckContext,
} from '../../permissions/manager/decision/index.js';
import { createToolCheckerMap } from './checker-registry.js';
import {
  alwaysAllowChecker,
  askWithSelfAllowChecker,
} from './rule-precedence.js';
import {
  ALL_BUILTIN_TOOL_NAMES,
  VIDEO_GEN_TOOL_NAME,
  VIDEO_GEN_RETRIEVE_TOOL_NAME,
  IMAGE_SEARCH_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
  EDIT_TOOL_NAME,
  NOTEBOOK_EDIT_TOOL_NAME,
  GLOB_TOOL_NAME,
  GREP_TOOL_NAME,
  SHELL_TOOL_NAME,
  MONITOR_TOOL_NAME,
} from '../tool-names.js';
import type { ToolPermissionReason } from './checker-reasons.js';

// 【補足】createToolCheckerMap() に渡す依存（ToolCheckerRegistryDeps）のテスト用スタブ。
// skill: スキルは常に利用可・無効化なし・「安全なプロパティのみ」ではない、という最小設定。
// mcpCall: "mcp__<server>__<tool>" 形式の修飾名をサーバー名とツール名に分解する簡易実装。
const deps = {
  skill: {
    isAllowedForMainSession: () => true,
    isDisabled: () => false,
    hasOnlySafeProperties: () => false,
  },
  mcpCall: {
    isKnownTool: () => true,
    parseQualifiedName: (name: string) => {
      const rest = name.slice('mcp__'.length);
      const sep = rest.indexOf('__');
      return sep < 0
        ? {}
        : { serverName: rest.slice(0, sep), toolName: rest.slice(sep + 2) };
    },
  },
};

function emptyRules(): PermissionRules {
  return { allow: {}, deny: {}, ask: {} };
}

// 【補足】指定ツール用のチェックコンテキストを作るヘルパー。
// Default モード・ルールなし・cwd=/repo で、rulesForTool には該当ツール分のルールを抽出して入れる。
// 各テストはこれをスプレッド構文（{ ...contextFor(name), cwd }）で部分的に上書きして使う。
function contextFor(toolName: string): ToolCheckContext<ToolPermissionReason> {
  const rules = emptyRules();
  return {
    mode: PermissionModes.Default,
    rules,
    cwd: '/repo',
    additionalDirectories: [],
    rulesForTool: rulesForToolName(rules, toolName),
    toolUseId: 'tu-1',
  };
}

// 【補足】内部パス（internalPaths）の注入を検証する。内部パスとは Qwen Code 自身が管理する
// プロジェクト用ストレージ（メモリファイル等）の場所で、そこへのアクセスはユーザー確認不要で許可される。
describe('injected registry paths', () => {
  // 【補足】レジストリ作成時の resolve() より、チェック時のコンテキストに既に入っている
  // internalPaths が優先されることを確認する。'/configured/storage' ではなく
  // '/provided/storage' 配下へのアクセスが allow になれば、コンテキスト側が使われている証拠。
  it('uses internal paths already supplied in the tool check context', async () => {
    const map = createToolCheckerMap({
      ...deps,
      internalPaths: { resolve: () => ({ projectStorageDir: '/configured/storage' }) },
    }, new Map());
    for (const name of [
      READ_FILE_TOOL_NAME, WRITE_FILE_TOOL_NAME, EDIT_TOOL_NAME,
      NOTEBOOK_EDIT_TOOL_NAME, GLOB_TOOL_NAME, GREP_TOOL_NAME,
      SHELL_TOOL_NAME, MONITOR_TOOL_NAME,
    ]) {
      const ctx: ToolCheckContext<ToolPermissionReason> = {
        ...contextFor(name),
        internalPaths: { projectStorageDir: '/provided/storage' },
      };
      expect((await map.get(name)!.check({
        file_path: '/provided/storage/file.txt',
        path: '/provided/storage',
        notebook_path: '/provided/storage/file.ipynb',
        pattern: '*',
        command: 'cat /provided/storage/file.txt',
      }, ctx)).kind).toBe('allow');
    }
  });

  // 【補足】resolve() が cwd ごとに異なる内部パスを返す場合、各 cwd に対応するパスだけが
  // 許可されることを確認する。書き込み系（Write/Edit）でも allow になるのは
  // 「編集できるなら読める（edit-implies-read）」の関係を保つため。
  // 最後に、/two から /one の内部パスを読むと ask になる（別 cwd のパスは内部扱いしない）ことも検証。
  it('resolves paths for each cwd and preserves edit-implies-read', async () => {
    const map = createToolCheckerMap(
      {
        ...deps,
        internalPaths: {
          resolve: ({ cwd }: { cwd: string }) => ({
            projectStorageDir: '/runtime' + cwd,
          }),
        },
      },
      new Map(),
    );
    for (const cwd of ['/one', '/two']) {
      for (const name of [
        READ_FILE_TOOL_NAME,
        WRITE_FILE_TOOL_NAME,
        EDIT_TOOL_NAME,
        NOTEBOOK_EDIT_TOOL_NAME,
        GLOB_TOOL_NAME,
        GREP_TOOL_NAME,
      ]) {
        const result = await map
          .get(name)!
          .check(
            {
              file_path: '/runtime' + cwd + '/memory.txt',
              path: '/runtime' + cwd,
              notebook_path: '/runtime' + cwd + '/notebook.ipynb',
              pattern: '*',
            },
            { ...contextFor(name), cwd },
          );
        expect(result.kind).toBe('allow');
      }
    }
    const wrong = await map
      .get(READ_FILE_TOOL_NAME)!
      .check(
        { file_path: '/runtime/one/memory.txt' },
        { ...contextFor(READ_FILE_TOOL_NAME), cwd: '/two' },
      );
    expect(wrong.kind).toBe('ask');
  });
});

// 【補足】シェル系（Shell / Monitor）のチェッカーにも内部パスが渡り、
// 内部パスを読むだけのコマンド（cat）は確認なしで許可されることを確認する。
describe('command checker injected paths', () => {
  it('passes injected paths through shell and monitor read constraints', async () => {
    const map = createToolCheckerMap(
      {
        ...deps,
        internalPaths: {
          resolve: () => ({ projectStorageDir: '/runtime/storage' }),
        },
      },
      new Map(),
    );
    for (const name of [SHELL_TOOL_NAME, MONITOR_TOOL_NAME]) {
      expect(
        (
          await map
            .get(name)!
            .check(
              { command: 'cat /runtime/storage/file.txt' },
              contextFor(name),
            )
        ).kind,
      ).toBe('allow');
    }
  });
});

describe('tool checker registry', () => {
  const map = createToolCheckerMap(deps);

  // 【補足】組み込みツール一覧のうちチェッカー未登録なのは動画生成 2 種だけであることを確認。
  // 動画系はプロダクトプラグイン側がチェッカーを提供するため、Core のレジストリには無いのが正しい。
  it('covers core built-ins while video checkers are supplied by the product plugin', () => {
    const missing = ALL_BUILTIN_TOOL_NAMES.filter((name) => !map.has(name));
    expect(missing).toEqual([VIDEO_GEN_TOOL_NAME, VIDEO_GEN_RETRIEVE_TOOL_NAME]);
  });

  it('registers only built-ins and the tools that are added conditionally', () => {
    // Not in ALL_BUILTIN_TOOL_NAMES because they appear only in some sessions:
    // the codebase investigator when enabled, the lazy MCP meta tools when a
    // server is configured, and StructuredOutput, injected only into workflow
    // and hook agents. They are still real tools and still need a check.
    //
    // 日本語
    // 以下は一部のセッションにしか現れないため ALL_BUILTIN_TOOL_NAMES には含まれない:
    // 有効化時の CodebaseInvestigator、MCP サーバー設定時の遅延 MCP メタツール（mcp_call 等）、
    // ワークフロー/フック用エージェントにだけ注入される StructuredOutput。
    // それでも実在するツールなので、権限チェックは必要。
    // 【補足】逆方向の検証: 「想定外のツール名がレジストリに紛れ込んでいない」ことを確認する。
    const conditional = new Set([
      'CodebaseInvestigator',
      'mcp_call',
      'mcp_list',
      'mcp_get',
      'StructuredOutput',
      'CodeMode',
      'CodeModeWait',
    ]);
    const known = new Set<string>([...ALL_BUILTIN_TOOL_NAMES, ...conditional]);
    const unexpected = [...map.keys()].filter((name) => !known.has(name));
    expect(unexpected).toEqual([]);
  });

  it('lets the lazy discovery helpers run without a prompt', async () => {
    // mcp_list and mcp_get only describe what is connected; refusing them
    // would make lazy MCP unusable before the first dispatch could even be
    // asked about.
    // （訳）mcp_list と mcp_get は接続中のものを説明するだけ。これらを拒否すると、
    // 最初の呼び出し（dispatch）を確認する段階にすら進めず、遅延 MCP が使えなくなる。
    for (const name of ['mcp_list', 'mcp_get']) {
      const result = await map.get(name)!.check({}, contextFor(name));
      expect(result.kind).toBe('allow');
    }
  });

  // 【補足】CodeMode（コードを VM 内で実行するツール）はデフォルトでは allow だが、
  // ユーザー設定に ask / deny ルールを明示すればそれに従うことを確認する。
  // `as const` で ['ask', 'deny'] をリテラル型のタプルにし、rules[kind] の添字に使えるようにしている。
  it('authorizes only the CodeMode VM by default and respects explicit ask and deny', async () => {
    const checker = map.get('CodeMode')!;
    expect((await checker.check({}, contextFor('CodeMode'))).kind).toBe(
      'allow',
    );
    for (const kind of ['ask', 'deny'] as const) {
      const rules = emptyRules();
      rules[kind] = { userSettings: ['CodeMode'] };
      expect(
        (
          await checker.check(
            {},
            {
              ...contextFor('CodeMode'),
              rules,
              rulesForTool: rulesForToolName(rules, 'CodeMode'),
            },
          )
        ).kind,
      ).toBe(kind);
    }
  });

  // 【補足】入力が空でも、どのチェッカーも例外を投げずに allow/ask/deny のいずれかを返すことを確認
  // （不正な入力でクラッシュすると権限判定そのものが止まるため）。
  it('gives every registered tool a verdict on empty input and empty rules', async () => {
    for (const [name, checker] of map) {
      const result = await checker.check({}, contextFor(name));
      expect(['allow', 'ask', 'deny']).toContain(result.kind);
    }
  });

  // 【補足】次の 2 つは対になるテスト。AskUserQuestion は「ユーザーに質問すること」が機能そのもの。
  //   - deny ルールがあれば拒否される（管理者ポリシーで止められる）
  //   - allow ルールがあっても ask のまま（確認を飛ばすと機能が成立しない）
  it('lets a deny rule stop even the tools that exist to ask', async () => {
    const rules: PermissionRules = {
      allow: {},
      ask: {},
      deny: { policySettings: ['AskUserQuestion'] },
    };
    const checker = map.get('AskUserQuestion');
    const result = await checker!.check(
      {},
      {
        ...contextFor('AskUserQuestion'),
        rules,
        rulesForTool: rulesForToolName(rules, 'AskUserQuestion'),
      },
    );
    expect(result.kind).toBe('deny');
  });

  it('does not let an allow rule skip a prompt that is the feature', async () => {
    const rules: PermissionRules = {
      allow: { userSettings: ['AskUserQuestion'] },
      ask: {},
      deny: {},
    };
    const checker = map.get('AskUserQuestion');
    const result = await checker!.check(
      {},
      {
        ...contextFor('AskUserQuestion'),
        rules,
        rulesForTool: rulesForToolName(rules, 'AskUserQuestion'),
      },
    );
    expect(result.kind).toBe('ask');
  });

  // 【補足】プラグインが「常に許可」のチェッカーを渡しても、レジストリ登録時にホストの
  // ルール層（withToolLevelRules 等）で包まれるため、policySettings の deny ルールが勝つことを確認。
  // decisionPoint は「どの判定箇所で決まったか」を示す識別子で、権限ログ/レポート用。
  it('wraps a plugin allow policy with the host permission rules', async () => {
    const toolName = 'ProductLookup';
    const pluginMap = createToolCheckerMap(
      deps,
      new Map([
        [
          toolName,
          alwaysAllowChecker(toolName, 'product_lookup.default.allow'),
        ],
      ]),
    );

    const allowed = await pluginMap
      .get(toolName)!
      .check({}, contextFor(toolName));
    expect(allowed).toMatchObject({
      kind: 'allow',
      extra: { decisionPoint: 'product_lookup.default.allow' },
    });

    const rules: PermissionRules = {
      allow: {},
      ask: {},
      deny: { policySettings: [toolName] },
    };
    const denied = await pluginMap.get(toolName)!.check(
      {},
      {
        ...contextFor(toolName),
        rules,
        rulesForTool: rulesForToolName(rules, toolName),
      },
    );
    expect(denied.kind).toBe('deny');
  });

  // 【補足】askWithSelfAllowChecker の ask 結果に「このツールを今後許可する」提案
  // （suggestions: behavior 'allow', rules [{ toolName }]）が付くことを確認する。
  // これによりユーザーは確認ダイアログで「常に許可」を選んでルールとして記憶できる。
  it('turns a plugin ask policy into the standard rememberable prompt', async () => {
    const toolName = 'ProductMutation';
    const pluginMap = createToolCheckerMap(
      deps,
      new Map([
        [
          toolName,
          askWithSelfAllowChecker(
            toolName,
            'Run the product mutation?',
            'product_mutation.no_rule.ask',
          ),
        ],
      ]),
    );

    const result = await pluginMap
      .get(toolName)!
      .check({}, contextFor(toolName));
    expect(result).toMatchObject({
      kind: 'ask',
      reason: {
        message: 'Run the product mutation?',
        decisionPoint: 'product_mutation.no_rule.ask',
      },
      suggestions: [
        expect.objectContaining({
          behavior: 'allow',
          rules: [{ toolName }],
        }),
      ],
    });
  });

  // 【補足】プラグインのチェッカーは最後に登録されるため、Core に残っている旧チェッカー
  // （ここでは ImageSearch）を上書きできることを確認する。Core からプロダクトプラグインへ
  // ツールを移行する途中段階を支えるための仕組み。
  it('lets a product plugin override the legacy checker for a migrated tool', async () => {
    const pluginMap = createToolCheckerMap(
      deps,
      new Map([
        [
          IMAGE_SEARCH_TOOL_NAME,
          alwaysAllowChecker(
            IMAGE_SEARCH_TOOL_NAME,
            'plugin_image_search.default.allow',
          ),
        ],
      ]),
    );

    const result = await pluginMap
      .get(IMAGE_SEARCH_TOOL_NAME)!
      .check({}, contextFor(IMAGE_SEARCH_TOOL_NAME));

    expect(result).toMatchObject({
      kind: 'allow',
      extra: { decisionPoint: 'plugin_image_search.default.allow' },
    });
  });
});
