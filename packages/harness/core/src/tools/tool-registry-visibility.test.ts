/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: tool-registry.ts の ToolRegistry における「どのツールがモデルに見えるか
// （可視性 visibility）」のテスト。主に 2 つの観点:
//   1. 非同期のユーザー対話ツール（AskUserQuestionAsync / Sleep）の出し入れと、プランモード遷移時の
//      ツール宣言（function declarations）の安定性
//   2. getVisibleMcpTools(): 未登録の MCP ツール候補に、レジストリと同じ可視性ルール
//      （deny ルール、組み込みツールとの名前衝突、除外設定）を適用する処理
// makeFakeConfig() はテスト用の設定オブジェクト。new ToolRegistry(config, true) の第 2 引数は
// メインセッション用レジストリかどうか（false は子 = サブエージェント用）【推測】。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DiscoveredMCPTool } from '../mcp/tools/mcp-tool.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { MockTool } from '../test-utils/mock-tool.js';
import { runLogger } from '../utils/runLogger.js';
import { ToolRegistry } from './tool-registry.js';
import { AskUserTool } from './ask-user.js';
import { AskUserAsyncTool } from './ask-user-async.js';
import { SleepTool } from './sleep.js';

// 【補足】テスト用の MCP ツールを作るヘルパー。コンストラクタの多数の省略可能引数は undefined で埋め、
// 最後のオプションで exposedName（モデルに見せる別名）を指定できる。別名があれば alwaysLoad も true。
// `{} as never` はテストで使わない引数（MCP クライアント）を型チェックだけ通すための値。
function mcpTool(server: string, name: string, exposedName?: string) {
  return new DiscoveredMCPTool(
    {} as never,
    server,
    name,
    `${name} description`,
    { type: 'object', properties: {} },
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { exposedName, alwaysLoad: exposedName !== undefined },
  );
}

// 【補足】非同期ユーザー対話機能（ユーザーの返答を待たずに作業を続けられる質問ツール等）の有効/無効で
// ツールが出し入れされることを検証する。afterEach で vi.spyOn の差し替えを毎回元に戻す。
describe('async user interaction tool availability', () => {
  afterEach(() => vi.restoreAllMocks());

  // 【補足】確認していること（順に）:
  //   1. 既定では AskUserQuestion だけが見え、Async 版と Sleep は見えない
  //   2. 機能を有効化すると Async 版と Sleep が加わる（別の config には影響しない）
  //   3. プランモードに入っても宣言配列は同じオブジェクトのまま（toBe）で、キャッシュを無効化しても内容は同じ
  //      → 宣言が変わるとプロンプトキャッシュが効かなくなるので、モード遷移で揺らさないことが重要【推測】
  //   4. 無効化に戻すと Sleep が消える
  it('keeps declarations stable across Plan transitions without changing other sessions', async () => {
    const config = makeFakeConfig();
    const registry = new ToolRegistry(config, true);
    registry.registerTool(new AskUserTool(config));
    registry.registerTool(new AskUserAsyncTool(config));
    registry.registerTool(new SleepTool(config));
    const names = () => registry.getFunctionDeclarations().map((tool) => tool.name);
    expect(names()).toContain('AskUserQuestion');
    expect(registry.getTool('AskUserQuestionAsync')).toBeUndefined();
    expect(registry.getTool('Sleep')).toBeUndefined();
    await config.setAsyncUserInteractionEnabled(true);
    expect(names()).toEqual(expect.arrayContaining(['AskUserQuestionAsync', 'Sleep']));
    expect(names()).toContain('AskUserQuestion');
    expect(registry.getTool('AskUserQuestion')).toBeDefined();
    expect(makeFakeConfig().isAsyncUserInteractionEnabled()).toBe(false);
    const before = registry.getFunctionDeclarations();
    config.planStateManager.enter();
    expect(names()).toEqual(expect.arrayContaining(['AskUserQuestion', 'AskUserQuestionAsync', 'Sleep']));
    expect(registry.getTool('AskUserQuestion')).toBeDefined();
    expect(registry.getFunctionDeclarations()).toBe(before);
    registry.invalidateSchemaCache();
    expect(registry.getFunctionDeclarations()).toEqual(before);
    config.planStateManager.exit();
    registry.invalidateSchemaCache();
    expect(registry.getFunctionDeclarations()).toEqual(before);
    expect(registry.getTool('AskUserQuestion')).toBeDefined();
    await config.setAsyncUserInteractionEnabled(false);
    expect(names()).toContain('AskUserQuestion');
    expect(names()).not.toContain('Sleep');
  });

  // 【補足】ホスト側の除外設定（getExcludeTools）で外された AskUserQuestion を、プランモード等が復活させない。
  it('does not restore a synchronous question excluded by the host', async () => {
    const config = makeFakeConfig();
    await config.setAsyncUserInteractionEnabled(true);
    const registry = new ToolRegistry(config, true);
    registry.registerTool(new AskUserTool(config));
    vi.spyOn(config, 'getExcludeTools').mockReturnValue(new Set(['AskUserQuestion']));
    config.planStateManager.enter();
    expect(registry.getTool('AskUserQuestion')).toBeUndefined();
    expect(registry.getFunctionDeclarations()).toEqual([]);
  });

  // 【補足】子レジストリ（サブエージェント用）には非同期対話ツールを出さない。また、対話ツールを隠す設定
  // （shouldHideInteractiveTools）や除外設定を、この機能がすり抜けないことを確認する。
  it('does not expose new tools in a child registry or bypass interactive restrictions', async () => {
    const config = makeFakeConfig();
    await config.setAsyncUserInteractionEnabled(true);
    const child = new ToolRegistry(config, false);
    child.registerTool(new AskUserAsyncTool(config));
    child.registerTool(new SleepTool(config));
    expect(child.getTool('AskUserQuestionAsync')).toBeUndefined();
    expect(child.getTool('Sleep')).toBeUndefined();
    const main = new ToolRegistry(config, true);
    main.registerTool(new AskUserAsyncTool(config));
    main.registerTool(new SleepTool(config));
    vi.spyOn(config, 'shouldHideInteractiveTools').mockReturnValue(true);
    expect(main.getFunctionDeclarations().map((tool) => tool.name)).not.toContain('AskUserQuestionAsync');
    vi.spyOn(config, 'getExcludeTools').mockReturnValue(new Set(['Sleep']));
    expect(main.getTool('Sleep')).toBeUndefined();
  });
});

// 【補足】getVisibleMcpTools は、登録状態やスキーマのキャッシュを変えずに（＝副作用なしで）、
// 渡された MCP ツール候補のうち「見えるもの」だけを返す。遅延探索（CodeMode のスクリプト探索等）で使われる【推測】。
describe('ToolRegistry.getVisibleMcpTools', () => {
  afterEach(() => vi.restoreAllMocks());

  // 【補足】結果は名前順（navigate, snapshot）。登録済みツール一覧・宣言キャッシュ・getKnownTool に影響しない。
  it('includes unregistered tools without changing registrations or cached schemas', () => {
    const config = makeFakeConfig();
    const registry = new ToolRegistry(config, true);
    const builtin = new MockTool({ name: 'Read' });
    registry.registerTool(builtin);
    const schemas = registry.getFunctionDeclarations();
    const tools = [
      mcpTool('browser', 'snapshot'),
      mcpTool('browser', 'navigate'),
    ];

    expect(registry.getVisibleMcpTools(tools)).toEqual([tools[1], tools[0]]);
    expect(registry.getAllKnownTools()).toEqual([builtin]);
    expect(registry.getFunctionDeclarations()).toBe(schemas);
    expect(registry.getKnownTool(tools[0].name)).toBeUndefined();
  });

  it.each(['mcp__browser__navigate', 'mcp__browser__*', 'mcp__*'])(
    // 【補足】↑ 完全一致・サーバー単位・全 MCP の各 deny ルールが、その時点（live）のルールで適用される。
    // ルールを消せばすぐ見えるようになる（キャッシュされた判定を使わない）。
    'applies live deny rules to unregistered tools: %s',
    (rule) => {
      const config = makeFakeConfig();
      const registry = new ToolRegistry(config, true);
      const navigate = mcpTool('browser', 'navigate');
      const snapshot = mcpTool('browser', 'snapshot');
      config.permission!.setRules({
        allow: {},
        ask: {},
        deny: { userSettings: [rule] },
      });

      expect(registry.getVisibleMcpTools([navigate, snapshot])).toEqual(
        rule === navigate.name ? [snapshot] : [],
      );
      config.permission!.setRules({ allow: {}, ask: {}, deny: {} });
      expect(registry.getVisibleMcpTools([navigate, snapshot])).toEqual([
        navigate,
        snapshot,
      ]);
    },
  );

  // 【補足】別名 'Read' が組み込みの Read と衝突する MCP ツールは隠す（警告は出さない）。
  // ただし組み込みの Read が除外設定で外されていれば衝突しないので見える。
  it('filters aliases conflicting with builtins and rechecks live exclusions', () => {
    const config = makeFakeConfig();
    const registry = new ToolRegistry(config, true);
    registry.registerTool(new MockTool({ name: 'Read' }));
    const tool = mcpTool('browser', 'read', 'Read');
    const warn = vi.spyOn(runLogger, 'warn');

    expect(registry.getVisibleMcpTools([tool])).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    vi.spyOn(config, 'getExcludeTools').mockReturnValue(new Set(['Read']));
    expect(registry.getVisibleMcpTools([tool])).toEqual([tool]);
  });

  // 【補足】2 つのサーバーが同じ別名 SearchDocs を名乗ると両方とも隠す（どちらが正か決められないため）。
  // 片方だけなら見える。この判定では警告ログや診断イベントを発行しない（副作用なし）。
  it('resolves conflicts across the full catalog without publishing diagnostics', () => {
    const config = makeFakeConfig();
    const emitDiagnostic = vi.fn();
    vi.spyOn(config, 'getSessionMcpManager').mockReturnValue({
      emitDiagnostic,
    } as never);
    const registry = new ToolRegistry(config, true);
    const first = mcpTool('first', 'search', 'SearchDocs');
    const second = mcpTool('second', 'search', 'SearchDocs');
    const visible = mcpTool('first', 'read');
    const warn = vi.spyOn(runLogger, 'warn');

    expect(registry.getVisibleMcpTools([first, second, visible])).toEqual([
      visible,
    ]);
    expect(registry.getVisibleMcpTools([first, visible])).toEqual([
      visible,
      first,
    ]);
    expect(warn).not.toHaveBeenCalled();
    expect(emitDiagnostic).not.toHaveBeenCalled();
  });

  // 【補足】同名ツールは重複を除き、渡された新しい定義（fresh）を返す。登録済みの古い定義は差し替えない。
  it('uses fresh definitions and deduplicates already registered tools', () => {
    const config = makeFakeConfig();
    const registry = new ToolRegistry(config, true);
    const old = mcpTool('browser', 'navigate');
    const fresh = mcpTool('browser', 'navigate');
    registry.registerTool(old);

    expect(registry.getVisibleMcpTools([fresh, fresh])).toEqual([fresh]);
    expect(registry.getKnownTool(old.name)).toBe(old);
  });
});
