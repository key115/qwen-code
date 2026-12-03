/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import {
  Config,
  ApprovalMode,
  deriveWorktreeConfig,
  deriveConfig,
  installSessionWorkflowRevisionWriteThrough,
  type SessionWorkflowPlanRevision,
} from '../../config/config.js';
import { isPlanModeBlocked } from '../../core/permissionFlow.js';
import type { ToolCallConfirmationDetails } from '../tools.js';
import {
  createApprovalModeOverride,
  hasRebuiltToolRegistry,
  rebuildToolRegistryOnOverride,
  TOOL_REGISTRY_REBUILT,
} from './agent.js';
import { ToolNames } from '../tool-names.js';
import { EditTool } from '../edit.js';
import { WriteFileTool } from '../write-file.js';
import { ReadFileTool } from '../read-file.js';
import { recordBlock } from '../../permissions/denialTracking.js';
import { PermissionManager } from '../../permissions/permission-manager.js';
import { DiscoveredTool } from '../tool-registry.js';
import { AgentCore } from '../../agents/runtime/agent-core.js';
import type { LlmChat } from '../../core/llm-chat.js';
import type { Content, Part } from '@google/genai';
import {
  EXECUTION_TOOL_NAMES,
  type ExecutionEnvironment,
} from '../../services/execution-environment.js';

// 【補足】このファイルの役割: ./agent.ts の createApprovalModeOverride()（サブエージェント用に承認モードを
// 差し替えた派生 Config を作り、ツールレジストリを作り直す関数）と、関連する
// rebuildToolRegistryOnOverride() / hasRebuiltToolRegistry() / TOOL_REGISTRY_REBUILT のテスト。
// 背景: サブエージェントの Config は Object.create(parent) で親をプロトタイプとする「ラッパー」として作られる
// （Java の継承とは違い、実行時にインスタンス単位で親オブジェクトへ委譲する仕組み）。ラッパーに無い
// プロパティやメソッドは親から読まれるため、放っておくとサブエージェントが親のツール・親の承認モード・
// 親のファイル読み取りキャッシュを使ってしまう。ここでは主に次を検証する:
// - 子 Config のツールが子 Config に束縛され、キャッシュ・承認モードが親と独立していること
// - 実行環境（ExecutionEnvironment、コンテナ/ワーカー）付きの子では、ファイル操作がその環境経由になること
// - 子が承認モードを変えても親に影響しないこと（plan モード、worktree ラッパー、改訂番号など）
// - AUTO モードで一時的に外す危険な許可ルールの strip/restore が正しい回数・時機で行われること
// - 永続化された起動フラグ（再開時用）が再構築前に反映されること
// 呼び出し元の本番コード: tools/agent/agent.ts の execute()、agents/forkedAgent.ts、
// agents/background-agent-resume.ts。

/**
 * Regression: Object.create(parent) is not enough to isolate a subagent's
 * core tools. The parent's tool registry caches `EditTool` /
 * `WriteFileTool` / `ReadFileTool` instances bound at parent-init time
 * with `this.config = parent`, so any subagent that walks up the
 * prototype chain to read `getToolRegistry()` ends up invoking those
 * parent-bound tools — which then read FileReadCache / approval mode
 * from the parent rather than the subagent.
 *
 * `createApprovalModeOverride` must rebuild the registry on the override
 * Config so the core tools resolve `this.config` to the override.
 *
 * 日本語
 * 回帰テスト: Object.create(parent) だけではサブエージェントのコアツールを分離できない。親のツール
 * レジストリは、親の初期化時に `this.config = parent` で束縛された `EditTool` / `WriteFileTool` /
 * `ReadFileTool` のインスタンスをキャッシュしている。そのため、プロトタイプチェーンをたどって
 * `getToolRegistry()` を読むサブエージェントは、親に束縛されたツールを呼ぶことになり、そのツールは
 * FileReadCache や承認モードをサブエージェントではなく親から読んでしまう。
 *
 * `createApprovalModeOverride` は上書き Config 上でレジストリを再構築し、コアツールの `this.config` が
 * 上書き Config を指すようにしなければならない。
 */
describe('createApprovalModeOverride bound-tool isolation', () => {
  // Use bare mode so createToolRegistry() registers only ReadFile / Edit /
  // Shell — keeps the test focused on the bound-tool path without dragging
  // in optional tools that may need extra setup (LSP, ripgrep, MCP, …).
  // bare モードを使い、createToolRegistry() が ReadFile / Edit / Shell だけを登録するようにする。
  // 追加のセットアップが必要な任意ツール（LSP、ripgrep、MCP など）を巻き込まず、
  // 束縛済みツールの経路にテストを集中させるため。
  const baseParams = {
    cwd: '/tmp',
    targetDir: '/tmp',
    debugMode: false,
    model: 'test-model',
    usageStatisticsEnabled: false,
    bareMode: true,
    // Pin a DEFAULT baseline: these tests exercise override isolation and the
    // DEFAULT→AUTO rule strip/restore transitions, so they must not depend on
    // the constructor's default approval mode (which is now AUTO).
    // 基準を DEFAULT に固定する: これらのテストは上書きの分離と、DEFAULT→AUTO 遷移でのルールの
    // strip/restore を扱うので、コンストラクタの既定承認モード（現在は AUTO）に依存してはならない。
    approvalMode: ApprovalMode.DEFAULT,
  };

  // 【補足】親 Config を作り、ツールレジストリを生成して private フィールド toolRegistry に直接
  // 差し込む（通常の initialize() を通さず軽量に準備するため）。skipDiscovery で MCP 等の発見処理を省く。
  async function createParentWithRegistry(
    parent = new Config(baseParams),
  ): Promise<Config> {
    const parentRegistry = await parent.createToolRegistry(undefined, {
      skipDiscovery: true,
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (parent as any).toolRegistry = parentRegistry;
    return parent;
  }

  /** A registry-backed parent (default: a fresh bare Config) and its `mode` override. （レジストリ付きの親（既定は新しい bare Config）と、その `mode` 承認モードの上書き Config を作る） */
  async function createOverride(mode: ApprovalMode, parent?: Config) {
    const base = await createParentWithRegistry(parent);
    const { config: child, cleanup } = await createApprovalModeOverride(
      base,
      mode,
    );
    return { parent: base, child, cleanup };
  }

  /** The Config a registry tool was bound to at construction. （レジストリのツールが生成時に束縛された Config を取り出す） */
  const boundConfig = (tool: unknown) => (tool as { config: Config }).config;

  // 【補足】実行環境（ExecutionEnvironment: ツール実行をコンテナやリモートへ委譲する仕組み）付きの子では、
  // レジストリに「実行用ファサード（EXECUTION_TOOL_NAMES、ただし LS を除く）」と tool_call / tool_search
  // だけが登録され、read_file の実行が environment.prepare → execute 経由になる（ホストのファイルではなく
  // コンテナ内のファイルを読む）ことを確認する。親の実行環境は未設定のまま、レジストリも別インスタンス。
  it('registers only execution facades and delegates file access through the child environment', async () => {
    const parent = await createParentWithRegistry();
    const environment = {
      prepare: vi.fn().mockResolvedValue({
        description: 'Remote read',
        locations: [],
        params: { file_path: '/container-only.txt' },
      }),
      execute: vi.fn().mockResolvedValue({
        llmContent: 'Remote file content',
        returnDisplay: 'Remote file content',
      }),
      release: vi.fn().mockResolvedValue(undefined),
      invalidateReadCache: vi.fn().mockResolvedValue(undefined),
    } as unknown as ExecutionEnvironment;
    const base = deriveConfig(parent, {
      getExecutionEnvironment: () => environment,
    });
    const { config: child } = await createApprovalModeOverride(
      base,
      ApprovalMode.DEFAULT,
    );
    const registry = child.getToolRegistry();
    expect(registry.getAllToolNames().sort()).toEqual(
      [...EXECUTION_TOOL_NAMES, ToolNames.TOOL_CALL, ToolNames.TOOL_SEARCH]
        .filter((name) => name !== ToolNames.LS)
        .sort(),
    );
    expect(parent.getExecutionEnvironment()).toBeUndefined();
    expect(registry).not.toBe(parent.getToolRegistry());
    await registry.warmAll();
    const read = registry.getTool(ToolNames.READ_FILE);
    const result = await read!
      .build({ file_path: '/container-only.txt' })
      .execute(new AbortController().signal);
    expect(result.llmContent).toBe('Remote file content');
    expect(environment.prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: ToolNames.READ_FILE,
        params: { file_path: '/container-only.txt' },
      }),
      expect.any(AbortSignal),
    );
    expect(environment.execute).toHaveBeenCalledOnce();
    await registry.stop();
    await parent.getToolRegistry().stop();
  });

  // 【補足】eagerTools: [] で全ツールを遅延（tool_search で発見してから tool_call で呼ぶ）にした状態で、
  // 子の tool_search が次のように振る舞うことを確認する:
  // - コンテナ用の read_file は見つかる（スキーマが返る）
  // - 親だけで発見されたツール（parent_only_tool）と、permissions.deny で拒否された Shell は
  //   「Not found」になる（子のレジストリにそもそも登録されない＝ホスト側のツールが漏れない）
  // - 検索しても関数宣言リストは tool_call / tool_search のまま（setTools も呼ばれない）で、
  //   親レジストリの遅延状態にも影響しない
  // - 検索だけでは実行環境の prepare/execute は呼ばれない
  it('discovers deferred container tools without exposing parent tools or denied tools', async () => {
    const parent = new Config({
      ...baseParams,
      eagerTools: [],
      permissions: { deny: [ToolNames.SHELL] },
    });
    const permissionManager = new PermissionManager(parent);
    permissionManager.initialize();
    vi.spyOn(parent, 'getPermissionManager').mockReturnValue(permissionManager);
    await createParentWithRegistry(parent);
    const parentRegistry = parent.getToolRegistry();
    const parentTool = new DiscoveredTool(
      parent,
      'parent_only_tool',
      'A tool discovered on the host',
      { type: 'object', properties: {} },
    );
    parentRegistry.registerPermissionDeferredFactory(
      parentTool.name,
      async () => parentTool,
    );
    await parentRegistry.ensureTool(parentTool.name);
    await parentRegistry.ensureTool(ToolNames.READ_FILE);
    const environment = {
      prepare: vi.fn(),
      execute: vi.fn(),
    } as unknown as ExecutionEnvironment;
    const base = deriveConfig(parent, {
      getExecutionEnvironment: () => environment,
    });
    const { config: child, cleanup } = await createApprovalModeOverride(
      base,
      ApprovalMode.DEFAULT,
    );
    const registry = child.getToolRegistry();
    const setTools = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(child, 'getLlmClient').mockReturnValue({ setTools } as never);

    try {
      await registry.warmAll();
      expect(
        registry.getFunctionDeclarations().map((tool) => tool.name),
      ).toEqual([ToolNames.TOOL_CALL, ToolNames.TOOL_SEARCH]);
      expect(registry.isPermissionDeferred(ToolNames.READ_FILE)).toBe(true);
      expect(registry.isDeferredAndHidden(ToolNames.READ_FILE)).toBe(true);
      expect(registry.getAllToolNames()).not.toContain(ToolNames.SHELL);
      expect(registry.getAllToolNames()).not.toContain(parentTool.name);

      const search = registry.getTool(ToolNames.TOOL_SEARCH);
      const result = await search!
        .build({
          query: `select:${ToolNames.READ_FILE},${ToolNames.SHELL},${parentTool.name}`,
        })
        .execute(new AbortController().signal);

      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain(`"name":"${ToolNames.READ_FILE}"`);
      expect(result.llmContent).toContain(
        `Not found: ${ToolNames.SHELL}, ${parentTool.name}`,
      );
      expect(registry.isDeferredAndHidden(ToolNames.READ_FILE)).toBe(true);
      expect(
        registry.getFunctionDeclarations().map((tool) => tool.name),
      ).toEqual([ToolNames.TOOL_CALL, ToolNames.TOOL_SEARCH]);
      expect(parentRegistry.isDeferredAndHidden(ToolNames.READ_FILE)).toBe(
        true,
      );
      expect(parentRegistry.isDeferredAndHidden(parentTool.name)).toBe(true);
      expect(setTools).not.toHaveBeenCalled();
      expect(environment.prepare).not.toHaveBeenCalled();
      expect(environment.execute).not.toHaveBeenCalled();
    } finally {
      cleanup();
      await registry.stop();
      await parentRegistry.stop();
    }
  });

  // 【補足】サブエージェントの推論ループ（AgentCore.runReasoningLoop）を偽のチャットで 3 ターン回し、
  // 遅延ツールを「tool_search で発見 → tool_call で実行」する流れを端から端まで検証する。
  // 1 ターン目: モデルが tool_search('select:read_file') を呼ぶ
  // 2 ターン目: モデルが tool_call で read_file を呼ぶ（ワーカー環境の execute が実行される）
  // 3 ターン目: ツール結果 'worker file content' がモデルへのメッセージに含まれ、モデルは 'Done' と返す
  // 「stable bridge（安定した橋渡し）」とは、発見後も関数宣言リストに read_file を追加せず
  // tool_call 経由で呼ばせること。宣言リストが変わらないのでプロンプトキャッシュが崩れない（【推測】）。
  // また親の LLM クライアント（getLlmClient）が一切使われないことも確認する。
  it('discovers and executes a deferred worker tool through the stable bridge', async () => {
    const parent = new Config({ ...baseParams, eagerTools: [] });
    const permissions = new PermissionManager(parent);
    permissions.initialize();
    vi.spyOn(parent, 'getPermissionManager').mockReturnValue(permissions);
    await createParentWithRegistry(parent);
    await parent.getToolRegistry().ensureTool(ToolNames.READ_FILE);
    const environment = {
      prepare: vi.fn().mockResolvedValue({
        description: 'Worker read',
        params: { file_path: '/worker-only.txt' },
        locations: [],
      }),
      permission: vi.fn().mockResolvedValue('allow'),
      execute: vi.fn().mockResolvedValue({
        llmContent: 'worker file content',
        returnDisplay: 'worker file content',
      }),
      release: vi.fn().mockResolvedValue(undefined),
      invalidateReadCache: vi.fn().mockResolvedValue(undefined),
    } as unknown as ExecutionEnvironment;
    const { config: child, cleanup } = await createApprovalModeOverride(
      deriveConfig(parent, { getExecutionEnvironment: () => environment }),
      ApprovalMode.DEFAULT,
    );
    const parentClient = vi.spyOn(parent, 'getLlmClient');
    const core = new AgentCore(
      'contained',
      child,
      { systemPrompt: '' },
      { model: 'test-model' },
      { max_turns: 3 },
    );
    const calls = [
      {
        id: 'discover',
        name: ToolNames.TOOL_SEARCH,
        args: { query: `select:${ToolNames.READ_FILE}` },
      },
      {
        id: 'read',
        name: ToolNames.TOOL_CALL,
        args: {
          name: ToolNames.READ_FILE,
          arguments: { file_path: '/worker-only.txt' },
        },
      },
    ];
    let round = 0;
    // Record turns like a real LlmChat: the tool_call review gate rebuilds
    // its reviewed schemas from the subagent's own history.
    // 本物の LlmChat と同じようにターンを記録する: tool_call の審査ゲートは、確認済みスキーマを
    // サブエージェント自身の履歴から組み立て直すため（履歴に tool_search 呼び出しが無いと
    // tool_call が「未確認のツール」として拒否されうる）。
    // 【補足】sendMessageStream は async function*（非同期ジェネレーター）で、ストリーミング応答の
    // チャンクを yield で 1 つずつ返す本物の API を模している。
    const history: Content[] = [];
    const sendMessageStream = vi.fn(async function* (
      _model: string,
      params: { message: Part[] },
    ) {
      history.push({ role: 'user', parts: params.message });
      const call = calls[round++];
      if (call) {
        history.push({ role: 'model', parts: [{ functionCall: call }] });
      }
      yield {
        type: 'chunk',
        value: call
          ? { functionCalls: [call] }
          : { candidates: [{ content: { parts: [{ text: 'Done' }] } }] },
      };
    });
    const chat = {
      getHistoryToolCallFingerprints: () => new Map(),
      getHistoryShallow: () => history,
      sendMessageStream,
    } as unknown as LlmChat;
    try {
      const initialTools = await core.prepareTools();
      expect(initialTools.map((tool) => tool.name)).not.toContain(
        ToolNames.READ_FILE,
      );
      const result = await core.runReasoningLoop(
        chat,
        [],
        initialTools,
        new AbortController(),
        { maxTurns: 3 },
      );
      expect(result.turnsUsed).toBe(3);
      const requests = sendMessageStream.mock.calls as unknown as Array<
        [
          unknown,
          {
            message: unknown;
            config: {
              tools: Array<{ functionDeclarations: Array<{ name: string }> }>;
            };
          },
        ]
      >;
      // 【補足】n 回目のリクエストでモデルに宣言されたツール名一覧を取り出すヘルパー。
      const declaredNames = (round: number) =>
        requests[round][1].config.tools[0].functionDeclarations.map(
          (tool) => tool.name,
        );
      expect(declaredNames(0)).not.toContain(ToolNames.READ_FILE);
      expect(declaredNames(1)).not.toContain(ToolNames.READ_FILE);
      expect(declaredNames(1)).toContain(ToolNames.TOOL_CALL);
      expect(JSON.stringify(requests[2][1].message)).toContain(
        'worker file content',
      );
      expect(environment.execute).toHaveBeenCalledOnce();
      expect(parentClient).not.toHaveBeenCalled();
      expect(
        parent.getToolRegistry().isDeferredAndHidden(ToolNames.READ_FILE),
      ).toBe(true);
    } finally {
      parentClient.mockRestore();
      cleanup();
      await child.getToolRegistry().stop();
      await parent.getToolRegistry().stop();
    }
  });

  // 【補足】親に偽の PermissionManager を差し込み、AUTO モード用の 2 メソッドの呼び出し回数を観測できるようにする。
  // - stripDangerousRulesForAutoMode: AUTO に入るとき、危険な許可ルール（例: 広すぎる Shell 許可）を一時的に外す
  // - restoreDangerousRules: AUTO から出るとき、外したルールを戻す
  // 戻し忘れるとユーザーの許可ルールが消えたままになり、二重に戻すと状態が壊れるため回数を厳密に見る。
  function attachFakePermissionManager(parent: Config) {
    const stripDangerousRulesForAutoMode = vi.fn();
    const restoreDangerousRules = vi.fn();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (parent as any).permissionManager = {
      stripDangerousRulesForAutoMode,
      restoreDangerousRules,
    };
    return { stripDangerousRulesForAutoMode, restoreDangerousRules };
  }

  /**
   * Parent with a fake permission manager (optionally already in trusted
   * AUTO mode), then its `mode` override.
   *
   * 日本語
   * 偽の PermissionManager を持つ親（必要なら信頼済みフォルダとして既に AUTO モードにしておく）を作り、
   * その `mode` 承認モードの上書き Config を作る。
   * 【補足】AUTO などの特権モードは信頼済みフォルダでしか有効にできないため、isTrustedFolder を true にモックする。
   */
  async function overrideWithFakeRules(
    mode: ApprovalMode,
    { parentInAuto = false } = {},
  ) {
    const parent = await createParentWithRegistry();
    const rules = attachFakePermissionManager(parent);
    if (parentInAuto) {
      vi.spyOn(parent, 'isTrustedFolder').mockReturnValue(true);
      parent.setApprovalMode(ApprovalMode.AUTO);
    }
    const { config: child, cleanup } = await createApprovalModeOverride(
      parent,
      mode,
    );
    return { child, cleanup, ...rules };
  }

  // 【補足】親が PLAN → DEFAULT と手動で plan モードを抜けると「plan 終了通知」が保留される。
  // 子を作る時点の通知は子にもコピーされ（同じ version、ただし currentMode は子のモード）、
  // それ以降に親で起きた plan 終了は子には伝わらない（分離されている）ことを確認する。
  it('copies the current plan-exit event before isolating approval mode', async () => {
    const parent = await createParentWithRegistry();
    parent.setApprovalMode(ApprovalMode.PLAN);
    parent.setApprovalMode(ApprovalMode.DEFAULT);

    const { config: child } = await createApprovalModeOverride(
      parent,
      ApprovalMode.AUTO_EDIT,
    );

    const childNotice = child.takePendingManualPlanExitNotice();
    const parentNotice = parent.takePendingManualPlanExitNotice();
    expect(childNotice?.version).toBe(parentNotice?.version);
    expect(childNotice?.currentMode).toBe(ApprovalMode.AUTO_EDIT);
    expect(parentNotice?.currentMode).toBe(ApprovalMode.DEFAULT);

    parent.setApprovalMode(ApprovalMode.PLAN);
    parent.setApprovalMode(ApprovalMode.DEFAULT);
    expect(child.takePendingManualPlanExitNotice()).toBeUndefined();
    expect(parent.takePendingManualPlanExitNotice()).toBeDefined();
  });

  it('returns a Config whose registry is a distinct instance from the parent', async () => {
    // Parent's getToolRegistry() is what subagents would walk through if
    // we did NOT rebuild — so the parent gets a real registry to compare.
    // 再構築しなかった場合にサブエージェントがたどるのは親の getToolRegistry() なので、
    // 比較のため親には本物のレジストリを持たせる。
    const { parent, child } = await createOverride(ApprovalMode.AUTO_EDIT);
    const childRegistry = child.getToolRegistry();

    expect(childRegistry).toBeDefined();
    expect(childRegistry).not.toBe(parent.getToolRegistry());
  });

  it('binds Edit / WriteFile / ReadFile on the override registry to the override Config, not the parent', async () => {
    const { parent, child } = await createOverride(ApprovalMode.AUTO_EDIT);
    const parentRegistry = parent.getToolRegistry();
    const childRegistry = child.getToolRegistry();

    // Force lazy factories to instantiate their tools on both registries.
    // 両方のレジストリで遅延ファクトリにツールを実体化させる（ensureTool は未生成なら生成して返す）。
    const parentEdit = await parentRegistry.ensureTool(ToolNames.EDIT);
    const childEdit = await childRegistry.ensureTool(ToolNames.EDIT);
    const parentRead = await parentRegistry.ensureTool(ToolNames.READ_FILE);
    const childRead = await childRegistry.ensureTool(ToolNames.READ_FILE);

    expect(parentEdit).toBeInstanceOf(EditTool);
    expect(childEdit).toBeInstanceOf(EditTool);
    expect(parentRead).toBeInstanceOf(ReadFileTool);
    expect(childRead).toBeInstanceOf(ReadFileTool);

    // The crux: parent-bound tool resolves to parent, child-bound tool
    // resolves to child. The parent and child are distinct Config
    // instances, so this also implies their FileReadCaches and
    // ApprovalModes are independent.
    // 核心: 親に束縛されたツールは親を、子に束縛されたツールは子を参照する。親と子は別の Config
    // インスタンスなので、それぞれの FileReadCache と承認モードも独立していることになる。
    expect(boundConfig(parentEdit)).toBe(parent);
    expect(boundConfig(childEdit)).toBe(child);
    expect(boundConfig(parentRead)).toBe(parent);
    expect(boundConfig(childRead)).toBe(child);
  });

  it('routes child tools through the child FileReadCache, not the parent', async () => {
    const { parent, child } = await createOverride(ApprovalMode.AUTO_EDIT);

    const childEdit = await child.getToolRegistry().ensureTool(ToolNames.EDIT);
    expect(childEdit).toBeInstanceOf(EditTool);

    // The bound tool's `this.config.getFileReadCache()` must resolve to
    // the child's lazy own-property cache, not the parent's. We don't
    // call EditTool's execute here (it would reach the filesystem); we
    // just observe that the cache instance the bound tool would touch
    // is the child's, not the parent's.
    // 束縛されたツールの `this.config.getFileReadCache()` は、親のキャッシュではなく子が遅延生成する
    // 自前（own プロパティ）のキャッシュを返さなければならない。EditTool の execute はファイルシステムに
    // 触れるので呼ばず、束縛ツールが触るはずのキャッシュインスタンスが子のものであることだけを観測する。
    // 【補足】FileReadCache は「どのファイルをいつ読んだか」の記録で、Edit が「読まずに編集」を防ぐのに
    // 使う。親子で共有すると、親が読んだだけのファイルを子が読まずに編集できてしまう。
    const cache = boundConfig(childEdit).getFileReadCache();
    expect(cache).toBe(child.getFileReadCache());
    expect(cache).not.toBe(parent.getFileReadCache());
  });

  // 【補足】親が DEFAULT でも、YOLO（全自動承認）で作った子のツールからは YOLO が見えること。
  it('preserves the override approval mode on the bound tools', async () => {
    const parent = await createParentWithRegistry();

    expect(parent.getApprovalMode()).toBe(ApprovalMode.DEFAULT);

    const { config: child } = await createApprovalModeOverride(
      parent,
      ApprovalMode.YOLO,
    );
    expect(child.getApprovalMode()).toBe(ApprovalMode.YOLO);

    const childEdit = await child.getToolRegistry().ensureTool(ToolNames.EDIT);
    expect(boundConfig(childEdit).getApprovalMode()).toBe(ApprovalMode.YOLO);
  });

  // 【補足】PLAN モードで作った子が自分で plan モードを抜けても、親のモードは変わらないこと。
  it('lets a plan-mode override leave plan mode without changing the parent', async () => {
    const { parent, child } = await createOverride(ApprovalMode.PLAN);

    expect(child.getApprovalMode()).toBe(ApprovalMode.PLAN);

    child.setApprovalMode(ApprovalMode.DEFAULT);

    expect(child.getApprovalMode()).toBe(ApprovalMode.DEFAULT);
    expect(parent.getApprovalMode()).toBe(ApprovalMode.DEFAULT);
  });

  // 【補足】worktree 用の派生 Config（deriveWorktreeConfig）は承認モードを変更できない（例外）が、
  // その上に重ねた承認モード上書きの子は変更でき、変更は子だけに留まることを確認する。
  // サブエージェントを git worktree で隔離して起動する経路はこの 2 層構造になるため。
  it('lets an approval override above a worktree Config change mode', async () => {
    const parent = await createParentWithRegistry();
    const worktree = deriveWorktreeConfig(parent, '/tmp/worktree');
    const { config: child } = await createApprovalModeOverride(
      worktree,
      ApprovalMode.PLAN,
    );

    expect(() => worktree.setApprovalMode(ApprovalMode.DEFAULT)).toThrow(
      'Derived Configs cannot change approval mode',
    );
    expect(() => child.setApprovalMode(ApprovalMode.DEFAULT)).not.toThrow();
    expect(child.getApprovalMode()).toBe(ApprovalMode.DEFAULT);
    expect(parent.getApprovalMode()).toBe(ApprovalMode.DEFAULT);
  });

  // AgentTool's isolation path layers the approval override above a
  // deriveWorktreeConfig wrapper; both layers sit between the subagent's
  // tools and the root Config. Without the worktree layer forwarding
  // revision mutations (as AgentTool installs it), the approval
  // override's write-through would land as an OWN property on the
  // worktree wrapper and shadow the session-global revision.
  // AgentTool の隔離経路では、承認モードの上書きが deriveWorktreeConfig のラッパーの上に重なり、
  // 両方の層がサブエージェントのツールとルート Config の間に挟まる。worktree 層が改訂の変更を
  // （AgentTool が設定するように）転送しないと、承認上書きの書き込み転送（write-through）は worktree
  // ラッパーの自前（own）プロパティとして書き込まれ、セッション全体の改訂を覆い隠してしまう。
  // 【補足】JS ではプロトタイプ経由で読めるプロパティでも、`this.x = v` と代入すると代入先オブジェクト
  // 自身に新しいプロパティができ、親の値は隠れる（シャドーイング）。それを防げているかを
  // Object.hasOwn() で確認している。
  it('forwards Session Workflow revision mutations through a worktree wrapper beneath the approval override', async () => {
    const parent = await createParentWithRegistry(
      new Config({
        ...baseParams,
        sessionWorkflowEnabled: true,
      }),
    );
    const worktree = deriveWorktreeConfig(parent, '/tmp/worktree');
    installSessionWorkflowRevisionWriteThrough(worktree, parent);
    const { config: child } = await createApprovalModeOverride(
      worktree,
      ApprovalMode.DEFAULT,
    );

    const sentinel: SessionWorkflowPlanRevision = {
      planId: 'plan-isolated',
      sourceCallId: 'call-isolated',
      todoIds: ['t1'],
    };
    child.setSessionWorkflowPlanRevision(sentinel);
    expect(parent.getSessionWorkflowPlanRevision()).toEqual(sentinel);
    expect(Object.hasOwn(child, 'sessionWorkflowPlanRevision')).toBe(false);
    expect(Object.hasOwn(worktree, 'sessionWorkflowPlanRevision')).toBe(false);

    child.clearSessionWorkflowPlanRevision();
    expect(parent.getSessionWorkflowPlanRevision()).toBeUndefined();
    expect(Object.hasOwn(worktree, 'sessionWorkflowPlanRevision')).toBe(false);
  });

  // 【補足】子が plan モードを抜けた後は、isPlanModeBlocked()（plan モード中にコマンド実行などを止める判定、
  // core/permissionFlow.ts）がもう exec 系ツールをブロックしないことを確認する。
  it('stops plan-mode blocking exec tools after a child override exits plan mode', async () => {
    const { child } = await createOverride(ApprovalMode.PLAN);

    child.setApprovalMode(ApprovalMode.DEFAULT);

    const execDetails = {
      type: 'exec',
    } as unknown as ToolCallConfirmationDetails;
    expect(child.getApprovalMode()).toBe(ApprovalMode.DEFAULT);
    const isPlanMode = child.getApprovalMode() === ApprovalMode.PLAN;

    expect(isPlanModeBlocked(isPlanMode, false, false, execDetails)).toBe(
      false,
    );
  });

  // 【補足】承認モードの改訂番号（revision: モード変更のたびに増えるカウンタ）は子で 0 から始まり、
  // 子の変更は子の番号だけを進めて親の番号・モードは変えないこと。また plan 前のモード（prePlanMode、
  // plan を抜けるときに戻す先）は親から引き継ぐこと（親は YOLO → PLAN なので YOLO）。
  it('isolates child approval-mode revisions from a parent in plan mode', async () => {
    const parent = await createParentWithRegistry();
    vi.spyOn(parent, 'isTrustedFolder').mockReturnValue(true);
    parent.setApprovalMode(ApprovalMode.YOLO);
    parent.setApprovalMode(ApprovalMode.PLAN);
    const parentRevision = parent.getApprovalModeRevision();
    expect(parent.getPrePlanMode()).toBe(ApprovalMode.YOLO);

    const { config: child } = await createApprovalModeOverride(
      parent,
      ApprovalMode.PLAN,
    );

    expect(child.getPrePlanMode()).toBe(ApprovalMode.YOLO);
    expect(child.getApprovalModeRevision()).toBe(0);

    child.setApprovalMode(ApprovalMode.DEFAULT);
    child.setApprovalMode(ApprovalMode.PLAN);

    expect(child.getApprovalMode()).toBe(ApprovalMode.PLAN);
    expect(child.getApprovalModeRevision()).toBe(2);
    expect(parent.getApprovalMode()).toBe(ApprovalMode.PLAN);
    expect(parent.getApprovalModeRevision()).toBe(parentRevision);
  });

  // 【補足】AUTO モードの拒否カウンタ（連続ブロック回数など。一定回数を超えると AUTO を止める判断に使う）が、
  // 親で既に増えていても子ではゼロから始まる別オブジェクトであること。
  it('starts child AUTO denial state independent from the parent', async () => {
    const parent = await createParentWithRegistry();
    parent.setAutoModeDenialState(recordBlock(parent.getAutoModeDenialState()));
    const parentDenialState = parent.getAutoModeDenialState();

    const { config: child } = await createApprovalModeOverride(
      parent,
      ApprovalMode.DEFAULT,
    );

    expect(child.getAutoModeDenialState()).toEqual({
      consecutiveBlock: 0,
      consecutiveUnavailable: 0,
      totalBlock: 0,
      totalUnavailable: 0,
    });
    expect(child.getAutoModeDenialState()).not.toBe(parentDenialState);
  });

  // 【補足】親が plan モードでない場合、plan モードの子の「plan 前のモード」は親の現在モード（AUTO_EDIT）になること。
  it('uses the parent current mode as pre-plan mode when a non-plan parent creates a plan child', async () => {
    const parent = await createParentWithRegistry();
    vi.spyOn(parent, 'isTrustedFolder').mockReturnValue(true);
    parent.setApprovalMode(ApprovalMode.AUTO_EDIT);

    const { config: child } = await createApprovalModeOverride(
      parent,
      ApprovalMode.PLAN,
    );

    expect(child.getPrePlanMode()).toBe(ApprovalMode.AUTO_EDIT);
  });

  // 【補足】ここから AUTO ルールの strip/restore のテスト群。
  // AUTO の子を作るとルールが 1 回外され、子が AUTO のまま終わったら cleanup() で 1 回戻されること。
  it('restores AUTO rules when an AUTO child finishes still in AUTO mode', async () => {
    const { cleanup, stripDangerousRulesForAutoMode, restoreDangerousRules } =
      await overrideWithFakeRules(ApprovalMode.AUTO);

    expect(stripDangerousRulesForAutoMode).toHaveBeenCalledTimes(1);

    cleanup();
    expect(restoreDangerousRules).toHaveBeenCalledTimes(1);
  });

  // 【補足】レジストリ再構築が失敗しても、外したルールが戻されてから例外が伝わること
  // （createApprovalModeOverride の catch 内の cleanup()）。戻さないとユーザーの許可ルールが失われる。
  it('restores AUTO rules when registry setup fails', async () => {
    const parent = await createParentWithRegistry();
    const { stripDangerousRulesForAutoMode, restoreDangerousRules } =
      attachFakePermissionManager(parent);
    vi.spyOn(parent, 'createToolRegistry').mockRejectedValue(
      new Error('registry boom'),
    );

    await expect(
      createApprovalModeOverride(parent, ApprovalMode.AUTO),
    ).rejects.toThrow('registry boom');

    expect(stripDangerousRulesForAutoMode).toHaveBeenCalledTimes(1);
    expect(restoreDangerousRules).toHaveBeenCalledTimes(1);
  });

  // 【補足】子が自分で AUTO を抜けた時点でルールは戻されるので、cleanup() で二重に戻さないこと。
  it('does not need cleanup restore after a child leaves AUTO mode itself', async () => {
    const {
      child,
      cleanup,
      stripDangerousRulesForAutoMode,
      restoreDangerousRules,
    } = await overrideWithFakeRules(ApprovalMode.AUTO);

    expect(stripDangerousRulesForAutoMode).toHaveBeenCalledTimes(1);

    child.setApprovalMode(ApprovalMode.DEFAULT);
    expect(restoreDangerousRules).toHaveBeenCalledTimes(1);

    cleanup();
    expect(restoreDangerousRules).toHaveBeenCalledTimes(1);
  });

  // 【補足】親が既に AUTO の場合、ルールは親の AUTO のために外れている状態なので、子の終了時に
  // 戻してはならない（戻すと親が AUTO のまま危険なルールが復活してしまう）。
  it('does not restore AUTO rules on cleanup when the parent is already in AUTO mode', async () => {
    const { cleanup, stripDangerousRulesForAutoMode, restoreDangerousRules } =
      await overrideWithFakeRules(ApprovalMode.AUTO, { parentInAuto: true });

    expect(stripDangerousRulesForAutoMode).toHaveBeenCalledTimes(1);

    cleanup();
    expect(restoreDangerousRules).not.toHaveBeenCalled();
  });

  // 【補足】同上で、子が途中で AUTO を抜けた場合も、親が AUTO のままなら戻さないこと。
  it('does not restore AUTO rules when a child leaves AUTO while the parent stays in AUTO', async () => {
    const {
      child,
      cleanup,
      stripDangerousRulesForAutoMode,
      restoreDangerousRules,
    } = await overrideWithFakeRules(ApprovalMode.AUTO, { parentInAuto: true });

    child.setApprovalMode(ApprovalMode.DEFAULT);

    expect(stripDangerousRulesForAutoMode).toHaveBeenCalledTimes(1);
    expect(restoreDangerousRules).not.toHaveBeenCalled();

    cleanup();
    expect(restoreDangerousRules).not.toHaveBeenCalled();
  });

  // 【補足】親が AUTO の状態で子のモード変更が例外（フォルダが信頼されなくなり特権モードに切り替えられない）
  // になった場合、子に自前の permissionManager プロパティが残らず、親から継承したものに戻っていること。
  // 中途半端な状態が残ると、子だけ別の権限ルールで動いてしまう。
  it('restores the inherited permission manager when AUTO-parent mode changes throw', async () => {
    const parent = await createParentWithRegistry();
    attachFakePermissionManager(parent);
    const parentPermissionManager = parent.getPermissionManager();
    const trustSpy = vi.spyOn(parent, 'isTrustedFolder').mockReturnValue(true);
    parent.setApprovalMode(ApprovalMode.AUTO);

    const { config: child } = await createApprovalModeOverride(
      parent,
      ApprovalMode.AUTO,
    );

    trustSpy.mockReturnValue(false);

    expect(() => child.setApprovalMode(ApprovalMode.AUTO_EDIT)).toThrow(
      'Cannot enable privileged approval modes in an untrusted folder.',
    );
    expect(child.getPermissionManager()).toBe(parentPermissionManager);
    expect(
      Object.prototype.hasOwnProperty.call(child, 'permissionManager'),
    ).toBe(false);
  });

  // 【補足】PLAN で作った子が途中で AUTO に入った場合も、その時点でルールが外され、
  // AUTO のまま終われば cleanup() で戻されること。
  it('restores AUTO rules when a non-AUTO child enters AUTO and finishes there', async () => {
    const {
      child,
      cleanup,
      stripDangerousRulesForAutoMode,
      restoreDangerousRules,
    } = await overrideWithFakeRules(ApprovalMode.PLAN);

    child.setApprovalMode(ApprovalMode.AUTO);
    expect(stripDangerousRulesForAutoMode).toHaveBeenCalledTimes(1);

    cleanup();
    expect(restoreDangerousRules).toHaveBeenCalledTimes(1);
  });

  it('copies discovered tools from the parent registry without re-discovering', async () => {
    const parent = await createParentWithRegistry();
    const parentRegistry = parent.getToolRegistry();

    // Bare mode keeps the parent registry small; this test mostly
    // guards that copyDiscoveredToolsFrom is invoked. We verify the
    // hook is reachable by introspecting the parent registry first.
    // bare モードでは親レジストリは小さい。このテストは主に copyDiscoveredToolsFrom が呼ばれることを守るもので、
    // まず親レジストリを調べて、その仕組みに到達できることを確かめる。
    const beforeNames = parentRegistry.getAllToolNames().sort();

    const { config: child } = await createApprovalModeOverride(
      parent,
      ApprovalMode.AUTO_EDIT,
    );
    // Force registration of all lazy factories on the child so
    // getAllToolNames() reflects core tools too. (Without warming, only
    // already-resolved tools and discovered tools show up.)
    // getAllToolNames() にコアツールも反映されるよう、子の遅延ファクトリをすべて登録させる
    // （warmAll しないと、解決済みのツールと発見済みツールしか現れない）。
    await child.getToolRegistry().warmAll();
    await parentRegistry.warmAll();

    const childNames = child.getToolRegistry().getAllToolNames().sort();
    // 【補足】ゴール管理ツール（get_goal / update_goal）はメインセッション専用で、サブエージェントには渡さない。
    const topLevelOnlyTools = new Set<string>([
      ToolNames.GET_GOAL,
      ToolNames.UPDATE_GOAL,
    ]);
    const expectedChildNames = parentRegistry
      .getAllToolNames()
      .filter((name) => !topLevelOnlyTools.has(name))
      .sort();

    // The child registry copies discovered tools and rebuilds the same core
    // toolset, except for session-owned tools intentionally excluded from
    // subagent contexts.
    // 子レジストリは発見済みツールをコピーし、同じコアツール群を再構築する。ただしサブエージェントの
    // 文脈から意図的に除外されるセッション所有のツールは除く。
    expect(childNames).toEqual(expectedChildNames);
    // And the parent's pre-warm names must be a subset of the post-warm
    // names — sanity check that warmAll didn't lose anything.
    // さらに、親の warm 前のツール名は warm 後の名前の部分集合でなければならない —
    // warmAll が何も失っていないことの健全性チェック。
    const beforeSet = new Set(
      beforeNames.filter((name) => !topLevelOnlyTools.has(name)),
    );
    for (const name of beforeSet) {
      expect(childNames).toContain(name);
    }
    expect(childNames).not.toContain(ToolNames.GET_GOAL);
    expect(childNames).not.toContain(ToolNames.UPDATE_GOAL);

    // Sanity: WriteFile is registered in non-bare mode only, so bare mode
    // should NOT have it.
    // 健全性チェック: WriteFile は bare でないモードでしか登録されないので、bare モードには無いはず。
    expect(childNames).not.toContain(ToolNames.WRITE_FILE);

    // Spy-side check via plain reflection: ensure WriteFile import path
    // is wired correctly by switching to non-bare and re-running.
    // 素朴なリフレクションによる確認: bare でないモードに切り替えて再実行し、WriteFile の
    // import 経路が正しくつながっている（子に束縛された WriteFileTool が得られる）ことを確かめる。
    const { child: childNonBare } = await createOverride(
      ApprovalMode.AUTO_EDIT,
      new Config({ ...baseParams, bareMode: false }),
    );
    const childNonBareWrite = await childNonBare
      .getToolRegistry()
      .ensureTool(ToolNames.WRITE_FILE);
    expect(childNonBareWrite).toBeInstanceOf(WriteFileTool);
    expect(boundConfig(childNonBareWrite)).toBe(childNonBare);
  });

  // 【補足】バックグラウンドエージェントの再開時には、起動時に保存した CLI フラグ（persistedCliFlags）を
  // 子 Config に再適用する。親は bare=false でも、保存されたフラグ bare=true がレジストリ再構築より前に
  // 反映されるため、子のレジストリには WriteFile が登録されないこと（＝順序が正しいこと）を確認する。
  // sandbox: null は「サンドボックスなし」を表し、getSandbox() は undefined になる。
  it('applies persisted launch flags before rebuilding the child registry', async () => {
    const parent = await createParentWithRegistry(
      new Config({ ...baseParams, bareMode: false }),
    );

    const { config: child } = await createApprovalModeOverride(
      parent,
      ApprovalMode.AUTO_EDIT,
      {
        persistedCliFlags: {
          bare: true,
          sandbox: null,
          screenReader: true,
          model: 'agent-model',
          maxSessionTurns: 7,
          maxToolCalls: 11,
          maxSubagentDepth: 2,
        },
      },
    );

    expect(child.getBareMode()).toBe(true);
    expect(child.getSandbox()).toBeUndefined();
    expect(child.getScreenReader()).toBe(true);
    expect(child.getModel()).toBe('agent-model');
    expect(child.getMaxSessionTurns()).toBe(7);
    expect(child.getMaxToolCalls()).toBe(11);
    // Launch-time nesting cap survives resume even when the resuming
    // session's own cap differs (codex review).
    // 起動時のネスト上限（サブエージェントの入れ子の深さ）は、再開する側のセッションの上限が異なっていても
    // 再開後に引き継がれる（codex レビューでの指摘）。
    expect(child.getMaxSubagentDepth()).toBe(2);

    await child.getToolRegistry().warmAll();
    expect(child.getToolRegistry().getAllToolNames()).not.toContain(
      ToolNames.WRITE_FILE,
    );
  });

  // 【補足】保存フラグは JSON ファイル由来で壊れている可能性があるため、小数の maxSessionTurns は検証エラーで拒否すること。
  it('rejects fractional maxSessionTurns from persisted launch flags', async () => {
    const parent = await createParentWithRegistry();

    await expect(
      createApprovalModeOverride(parent, ApprovalMode.DEFAULT, {
        persistedCliFlags: { maxSessionTurns: 0.5 },
      }),
    ).rejects.toThrow(/maxSessionTurns: must be an integer/);
  });

  describe('TOOL_REGISTRY_REBUILT marker propagation', () => {
    // Reviewer raised a concern that
    // `Object.prototype.hasOwnProperty.call(base, 'getToolRegistry')`
    // returns false when `base` is an Object.create wrapper above the
    // rebuilt Config (e.g. `bgConfig = Object.create(agentConfig)`),
    // causing a redundant rebuild. Switching to a Symbol-keyed marker
    // fixes that because Symbol property reads walk the prototype
    // chain through normal lookup. These tests pin that contract.
    // レビューで次の懸念が挙がった:
    // `Object.prototype.hasOwnProperty.call(base, 'getToolRegistry')` は、`base` が再構築済み Config の上に
    // 重ねた Object.create のラッパー（例: `bgConfig = Object.create(agentConfig)`）だと false を返し、
    // 冗長な再構築を引き起こす。Symbol をキーとする目印に切り替えれば、Symbol プロパティの読み取りは
    // 通常の探索でプロトタイプチェーンをたどるので、この問題は解消する。以下のテストはその契約を固定する。

    it('hasRebuiltToolRegistry returns true even when checked on an Object.create wrapper above the rebuilt Config', async () => {
      const { child: upstream } = await createOverride(ApprovalMode.AUTO_EDIT);
      expect(hasRebuiltToolRegistry(upstream)).toBe(true);

      // bgConfig pattern: Object.create wrapper above the rebuilt
      // Config, with a method override layered on top.
      // bgConfig パターン: 再構築済み Config の上に Object.create のラッパーを重ね、さらにメソッドを上書きしたもの。
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const bgWrapper = Object.create(upstream) as any;
      bgWrapper.getShouldAvoidPermissionPrompts = () => true;

      // The plain own-property check would miss this — Symbol lookup
      // doesn't.
      // 単純な own プロパティ判定ではこれを見逃すが、Symbol による探索は見逃さない。
      expect(
        Object.prototype.hasOwnProperty.call(bgWrapper, 'getToolRegistry'),
      ).toBe(false);
      expect(hasRebuiltToolRegistry(bgWrapper as Config)).toBe(true);
    });

    it('hasRebuiltToolRegistry returns false on a fresh Config and on a wrapper that was not rebuilt', () => {
      const parent = new Config(baseParams);
      expect(hasRebuiltToolRegistry(parent)).toBe(false);

      // Plain Object.create wrapper without a rebuild — must still
      // report false so the downstream caller knows it has to rebuild.
      // 再構築していない素の Object.create ラッパー — 下流の呼び出し元が「自分で再構築が必要」と
      // 判断できるよう、false を返し続けなければならない。
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const plainWrapper = Object.create(parent) as any;
      plainWrapper.getApprovalMode = () => ApprovalMode.AUTO_EDIT;
      expect(hasRebuiltToolRegistry(plainWrapper as Config)).toBe(false);
    });

    // 【補足】rebuildToolRegistryOnOverride() を直接呼ぶと、ラッパー自身（own）に getToolRegistry と
    // TOOL_REGISTRY_REBUILT 目印の両方が設定されることを確認する。
    it('rebuildToolRegistryOnOverride installs the marker and an own getToolRegistry', async () => {
      const parent = await createParentWithRegistry();

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const override = Object.create(parent) as any;
      override.getApprovalMode = () => ApprovalMode.YOLO;
      await rebuildToolRegistryOnOverride(override as Config, parent);

      expect(
        Object.prototype.hasOwnProperty.call(override, 'getToolRegistry'),
      ).toBe(true);
      expect(
        Object.prototype.hasOwnProperty.call(override, TOOL_REGISTRY_REBUILT),
      ).toBe(true);
      expect(override[TOOL_REGISTRY_REBUILT]).toBe(true);
      expect(hasRebuiltToolRegistry(override as Config)).toBe(true);
    });
  });
});
