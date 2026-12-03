/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Workflow ツール（workflow.ts の WorkflowTool）が「遅延ツール（deferred tool）」
// として正しく扱われるかを、本物の Config / ToolRegistry / ToolSearchTool / ToolCallTool を組み合わせて検証する。
// 遅延ツールとは:
//   1. 毎リクエストのツール一覧（function declarations）には完全なスキーマを載せず、
//      システムリマインダーに名前と 1 行説明だけを載せる（コンテキストのトークン節約のため）。
//   2. モデルは tool_search（ToolSearchTool）でスキーマを「レビュー」してから、
//      tool_call（ToolCallTool）経由で呼び出す（この 2 段構えを「ブリッジ」と呼んでいる）。
// ここでは、Direct（通常）モード／CodeMode／名前指定のみモード／サブエージェント内／セッション途中の有効化
// といった各状況で、一覧・リマインダー・呼び出し可否が食い違わないことを確かめる。
// 関連: packages/core/src/tools/tool-registry.ts、tool-search.ts、tool-call.ts、
//       packages/core/src/core/workflow-intent.ts（resolveWorkflowContext）

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Config, type ConfigParameters } from '../../config/config.js';
import { buildDeferredToolsReminder } from '../../core/environmentContext.js';
import {
  resolveWorkflowContext,
  resolveWorkflowIntent,
} from '../../core/workflow-intent.js';
import { WorkflowModeContext } from '../../core/workflow-mode.js';
import { runWithAgentContext } from '../../agents/runtime/agent-context.js';
import { MockTool } from '../../test-utils/mock-tool.js';
import { ToolRegistry } from '../tool-registry.js';
import { ToolSearchTool } from '../tool-search.js';
import { resolveDeferredToolCall, ToolCallTool } from '../tool-call.js';
import { ToolErrorType } from '../tool-error.js';
import { ToolNames } from '../tool-names.js';
import { WorkflowTool } from './workflow.js';

// 【補足】各テスト後に vi.spyOn で差し替えたメソッドを元に戻す。
afterEach(() => vi.restoreAllMocks());

// 【補足】テスト用の環境一式を組み立てるヘルパー。
// 1. 最小限の Config を作る（workflowsEnabled: true で Workflow 機能を有効化。params で上書き可能）。
// 2. 空の ToolRegistry を作り、config.getToolRegistry() がそれを返すよう差し替える
//    （Config 本来の初期化処理で全ツールを登録させず、必要なツールだけに絞るため）。
// 3. tool_search / tool_call / exec（CodeMode 用のダミー）/ workflow を登録する。
// 4. lookup(): tool_search を実行してスキーマを取得する関数。既定のクエリは 'select:workflow'（名前指定で選択）。
// `Partial<ConfigParameters>` は「全プロパティを省略可能にした型」を作る TypeScript のユーティリティ型。
function fixture(params: Partial<ConfigParameters> = {}) {
  const config = new Config({
    cwd: '/tmp',
    targetDir: '/tmp',
    model: 'test-model',
    embeddingModel: 'test-embedding-model',
    sandbox: undefined,
    debugMode: false,
    workflowsEnabled: true,
    ...params,
  });
  const registry = new ToolRegistry(config);
  vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
  const search = new ToolSearchTool(config);
  registry.registerTool(search);
  registry.registerTool(new ToolCallTool());
  registry.registerTool(new MockTool({ name: ToolNames.EXEC }));
  const workflow = new WorkflowTool(config);
  registry.registerTool(workflow);
  const lookup = (query = 'select:workflow') =>
    search.build({ query }).execute(new AbortController().signal);
  return { config, registry, workflow, lookup };
}

describe('deferred Workflow discovery', () => {
  // 【補足】新しい Direct リクエストでは、ツール一覧に Workflow の完全スキーマを含めず
  // （includeDeferred: true を指定したときだけ含まれる）、遅延ツールのリマインダーには名前と説明の 1 行目だけを載せる。
  // 説明の本文（**Runtime** 段落）やパラメータスキーマまで載せるとトークンの無駄になるため、それが無いことも確認する。
  it('keeps only the short catalog entry in a fresh Direct request', () => {
    const { registry, workflow } = fixture();
    expect(registry.getFunctionDeclarations()).not.toContainEqual(
      workflow.schema,
    );
    expect(
      registry.getFunctionDeclarations({ includeDeferred: true }),
    ).toContainEqual(workflow.schema);
    const reminder = buildDeferredToolsReminder(registry);
    expect(reminder).toContain('"workflow"');
    expect(reminder).toContain(workflow.description.split('\n')[0]);
    expect(reminder).not.toContain('**Runtime**');
    expect(reminder).not.toContain('parametersJsonSchema');
  });

  // 【補足】名前指定（select:）とキーワード検索の両方で、tool_search が完全スキーマを返すこと。
  // 手順: (1) スキーマ未レビューの状態で tool_call 経由の呼び出しを解決すると「レビューされていない」エラー、
  // (2) tool_search を実行すると <function>…</function> ブロックに Workflow のスキーマが入る、
  // (3) その後は同じ呼び出しが解決できる、(4) それでもツール一覧自体は広がらず、Workflow は隠れたまま。
  // 一覧を広げるとリクエストごとのトークンが増えるので「呼べるようにはなるが一覧には出さない」設計を確認する。
  it.each(['select:workflow', 'workflow orchestration'])(
    'returns the full schema without expanding declarations: %s',
    async (query) => {
      const { registry, workflow, lookup } = fixture();
      const declarations = registry.getFunctionDeclarations();
      const envelope = {
        name: 'workflow',
        arguments: { script: 'return 42;' },
      };
      expect(await resolveDeferredToolCall(registry, envelope)).toMatchObject({
        errorType: ToolErrorType.INVALID_TOOL_PARAMS,
        error: expect.objectContaining({
          message: expect.stringContaining('no verified schema review'),
        }),
      });
      const result = await lookup(query);
      expect(result.error).toBeUndefined();
      const block = String(result.llmContent).match(
        /<function>([\s\S]*?)<\/function>/,
      );
      expect(block).not.toBeNull();
      expect(JSON.parse(block![1])).toEqual(workflow.schema);
      expect(await resolveDeferredToolCall(registry, envelope)).toEqual({
        tool: workflow,
        arguments: envelope.arguments,
      });
      expect(registry.getFunctionDeclarations()).toEqual(declarations);
      expect(registry.isDeferredAndHidden('workflow')).toBe(true);
    },
  );

  // 【補足】利用者が「workflow」と打ったときのキーワードリマインダーと、Workflow モード時のリマインダーの両方が、
  // tool_search と tool_call を使うよう案内すること（Workflow が隠れているので直接は呼べないため）。
  it('directs native-deferred keyword and mode requests through the bridge', () => {
    const { config, registry } = fixture();
    const intent = resolveWorkflowIntent(config, { text: 'workflow' });
    const context = resolveWorkflowContext(config);
    const mode = new WorkflowModeContext();
    mode.setRequested(true);
    for (const reminder of [
      intent?.reminder,
      mode.prepare(context, null).reminder,
    ]) {
      expect(reminder).toContain('`tool_search`');
      expect(reminder).toContain('`tool_call`');
    }
    expect(registry.isDeferredAndHidden('workflow')).toBe(true);
  });

  // 【補足】tool_search か tool_call のどちらかが無いと隠れた Workflow を呼ぶ手段がないので、
  // resolveWorkflowContext は null（Workflow を案内しない）を返すこと。ただし Workflow が公開
  // （reveal）されれば直接呼べるので、ブリッジ不要（bridgeWorkflowTool=false）として扱う。
  it.each([ToolNames.TOOL_SEARCH, ToolNames.TOOL_CALL])(
    'does not advertise a hidden tool when %s is missing',
    (name) => {
      const { config, registry } = fixture();
      registry.unregisterTool(name);
      expect(resolveWorkflowContext(config)).toBeNull();
      registry.revealDeferredTool('workflow');
      expect(resolveWorkflowContext(config)?.bridgeWorkflowTool).toBe(false);
    },
  );

  // 【補足】設定 visibleTools で Workflow を明示的に表示対象にした場合は、最初から一覧に完全スキーマを載せ、
  // 遅延ツールのリマインダーもブリッジの案内も出さないこと。
  it('honors explicit visibility without suggesting bridge discovery', () => {
    const { config, registry, workflow } = fixture({
      visibleTools: ['workflow'],
    });
    expect(registry.getFunctionDeclarations()).toContainEqual(workflow.schema);
    expect(buildDeferredToolsReminder(registry)).toBeNull();
    expect(resolveWorkflowContext(config)?.bridgeWorkflowTool).toBe(false);
  });

  // 【補足】トークン予算内なら遅延ツールを先読み（preload）して一覧に載せる機能との関係を確認する。
  // 予算 0 なら先読みせず、十分な予算なら 1 件（Workflow）を先読みしてブリッジ不要になる。
  // clearRevealedDeferredTools()（/clear 相当）で公開状態を消すと、再び隠れてブリッジ案内が必要になる。
  it('preserves budget preload and restores deferral after clearing reveals', () => {
    const { config, registry, workflow } = fixture();
    expect(registry.preloadDeferredToolsWithinBudget(0)).toBe(0);
    expect(registry.preloadDeferredToolsWithinBudget(100_000)).toBe(1);
    expect(registry.getFunctionDeclarations()).toContainEqual(workflow.schema);
    expect(resolveWorkflowContext(config)?.bridgeWorkflowTool).toBe(false);
    registry.clearRevealedDeferredTools();
    expect(registry.getFunctionDeclarations()).not.toContainEqual(
      workflow.schema,
    );
    expect(resolveWorkflowContext(config)?.bridgeWorkflowTool).toBe(true);
  });

  // 【補足】CodeMode（ツールを exec 内の JavaScript から tools.xxx() として呼ぶモード）では、
  // exec の説明に Workflow を載せず、Direct モード向けのブリッジ案内も出さないこと。
  // tool_search の結果には JS から呼ぶための jsName と「exec 経由で呼ぶ」旨の文言が付くことを確認する。
  it('keeps CodeMode discovery behind exec without Direct bridge instructions', async () => {
    const { config, registry, workflow, lookup } = fixture({
      codeModeOnly: true,
    });
    const declarations = registry.getFunctionDeclarations();
    expect(JSON.stringify(declarations)).not.toContain('tools.workflow(args:');
    expect(resolveWorkflowContext(config)?.bridgeWorkflowTool).toBe(false);
    const result = await lookup();
    const block = String(result.llmContent).match(
      /<function>([\s\S]*?)<\/function>/,
    );
    expect(block).not.toBeNull();
    expect(JSON.parse(block![1])).toMatchObject({
      ...workflow.schema,
      jsName: 'workflow',
    });
    expect(result.llmContent).toContain('through exec');
    expect(registry.getFunctionDeclarations()).toEqual(declarations);
  });

  // 【補足】名前指定のみモード（workflowNameOnly）では、スキーマに name はあるが script が無く、
  // tool_search もその縮小スキーマを返すこと。script を渡してツールを組み立てようとすると例外になる。
  it('retains the named-only schema through discovery', async () => {
    const { workflow, lookup } = fixture({ workflowNameOnly: true });
    const result = await lookup();
    const block = String(result.llmContent).match(
      /<function>([\s\S]*?)<\/function>/,
    );
    expect(JSON.parse(block![1])).toEqual(workflow.schema);
    expect(workflow.parameterSchema).toHaveProperty('properties.name');
    expect(workflow.parameterSchema).not.toHaveProperty('properties.script');
    expect(() => workflow.build({ script: 'return 42;' })).toThrow(
      'named workflows',
    );
  });

  // 【補足】スキーマをレビュー済みでも、サブエージェント（runWithAgentContext('child', …) の中）からは
  // tool_call 経由で Workflow を呼べず EXECUTION_DENIED になること。サブエージェントがさらに大量の
  // エージェントを起動する再帰的な暴走を防ぐ制限を、遅延ツール経路で迂回できないことを確かめる。
  it('does not let a reviewed deferred Workflow bypass subagent restrictions', async () => {
    const { registry, lookup } = fixture();
    await lookup();
    const result = await runWithAgentContext('child', () =>
      resolveDeferredToolCall(registry, {
        name: 'workflow',
        arguments: { script: 'return 42;' },
      }),
    );
    expect(result).toMatchObject({ errorType: ToolErrorType.EXECUTION_DENIED });
    expect(result).not.toHaveProperty('tool');
  });

  // 【補足】最初は Workflow 無効のセッションで、途中から enableReviewWorkflow()（レビュー用ワークフローの有効化）
  // を呼んだ場合の検証。LLM クライアントへのツール再設定（setTools）が 1 回行われ、Workflow は遅延ツールとして
  // 隠れたまま tool_search で見つけられ、ツール一覧自体は増えないこと。
  // `as never` は部分的なモックを任意の型に通すための型キャスト（テスト専用の手段）。
  it('keeps mid-session review activation deferred and discoverable', async () => {
    const { config, registry, lookup } = fixture({
      workflowsEnabled: undefined,
    });
    registry.unregisterTool('workflow');
    const declarations = registry.getFunctionDeclarations();
    const setTools = vi.fn(async () => registry.warmAll());
    vi.spyOn(config, 'getLlmClient').mockReturnValue({ setTools } as never);
    await config.enableReviewWorkflow();
    expect(config.isWorkflowsEnabled()).toBe(true);
    expect(setTools).toHaveBeenCalledOnce();
    expect(registry.isDeferredAndHidden('workflow')).toBe(true);
    expect((await lookup()).llmContent).toContain('"name":"workflow"');
    expect(registry.getFunctionDeclarations()).toEqual(declarations);
  });
});
