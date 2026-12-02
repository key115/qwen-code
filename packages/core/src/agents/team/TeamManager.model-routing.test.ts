/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * #10071 の回帰テストです。`.qwen/agents/<name>.md` の定義から名前を指定して起動する Agent Team のチームメイトも、同じ定義を通常のサブエージェントとして起動した場合と同じモデルとプロバイダーのルートを使う必要があります。修正前は `TeamManager.spawnTeammate` がセレクターの authType を落とし、`inProcess.authOverrides` を設定しなかったため、InProcessBackend は専用の ContentGenerator を作らず、チームメイトが何も知らせずにリーダーのルートで動いていました。
 * @fileoverview Regression tests for #10071: a named Agent Team teammate
 * spawned from a `.qwen/agents/<name>.md` definition must resolve the same
 * model/provider route as the same definition launched as an ordinary
 * subagent. Before the fix, `TeamManager.spawnTeammate` dropped the
 * selector's authType and never set `inProcess.authOverrides`, so
 * InProcessBackend built no per-agent ContentGenerator and the teammate
 * silently ran on the leader's provider route.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { TeamManager } from './TeamManager.js';
import { InProcessBackend } from '../backends/InProcessBackend.js';
import type { Backend } from '../backends/types.js';
import { AgentStatus } from '../runtime/agent-types.js';
import { SubagentManager } from '../../subagents/subagent-manager.js';
import type { Config } from '../../config/config.js';
import type { TeamFile } from './types.js';
import { formatAgentId } from './teamHelpers.js';

// ─── Module mocks ────────────────────────────────────────────
//
// 日本語
// ─── モジュールのモック ───

// Mock createContentGenerator so no real API client is created. Every
// call is an observable: a per-agent ContentGenerator is built if and
// only if the spawn path resolved a dedicated route for the agent.
//
// 日本語
// 実際の API クライアントを生成しないよう createContentGenerator をモックします。
// 起動処理でエージェントの専用ルートを解決した場合だけ専用の ContentGenerator が作られるため、
// 呼び出しの有無を観測して確認できます。
const mockCreateContentGenerator = vi.hoisted(() => vi.fn());
vi.mock('../../core/contentGenerator.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../core/contentGenerator.js')>();
  return {
    ...actual,
    createContentGenerator: mockCreateContentGenerator,
  };
});

// Mock AgentCore to avoid real model calls while keeping the real
// InProcessBackend + AgentInteractive wiring; the factory is shared with
// InProcessBackend.test.ts so both suites assert against the same surface.
//
// 日本語
// モデルへの実リクエストを避けるため AgentCore をモックし、InProcessBackend と
// AgentInteractive の接続は実際の実装を使います。ファクトリーを InProcessBackend.test.ts と
// 共用し、両方のスイートが同じインターフェースに対して検証します。
vi.mock('../runtime/agent-core.js', async () =>
  (await import('../runtime/agent-core-test-mock.js')).agentCoreMockModule(),
);
import { AgentCore } from '../runtime/agent-core.js';
import {
  runReasoningLoopMock,
  destructureAgentCoreCall,
  createMockToolRegistry,
} from '../runtime/agent-core-test-mock.js';

// Mock Storage so team files land in a per-test temp dir (same pattern
// as coordination-harness.test.ts).
//
// 日本語
// Storage をモックし、各テスト用の一時ディレクトリにチームファイルを保存します。
// coordination-harness.test.ts と同じ方法です。
vi.mock('../../config/storage.js', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../../config/storage.js')>();
  let mockGlobalDir = '';
  return {
    ...original,
    Storage: {
      ...original.Storage,
      getGlobalQwenDir: () => mockGlobalDir,
      __setMockGlobalDir: (dir: string) => {
        mockGlobalDir = dir;
      },
    },
  };
});
import { Storage } from '../../config/storage.js';

function setMockGlobalDir(dir: string): void {
  (
    Storage as unknown as { __setMockGlobalDir: (d: string) => void }
  ).__setMockGlobalDir(dir);
}

// ─── Leader Config mock ──────────────────────────────────────
//
// 日本語
// ─── リーダーの Config のモック ───

const LEADER_MODEL = 'leader-model';
const LEADER_AUTH_TYPE = 'openai';

// Leader route: openai/leader-model @ https://leader.example.com. Anything a
// spawned teammate resolves to differently is observable against these.
//
// 日本語
// リーダーのルートは https://leader.example.com の openai/leader-model です。
// チームメイトの解決結果がこれと異なる場合を識別できます。
function createLeaderConfig(projectRoot: string): Config {
  const leaderGenerator = { generateContentStream: vi.fn() };
  return {
    getModel: vi.fn().mockReturnValue(LEADER_MODEL),
    getFastModel: vi.fn().mockReturnValue(undefined),
    getAllConfiguredModels: vi.fn().mockReturnValue([]),
    getToolRegistry: vi.fn().mockReturnValue(createMockToolRegistry()),
    createToolRegistry: vi.fn().mockResolvedValue(createMockToolRegistry()),
    getMonitorRegistry: vi.fn().mockReturnValue({
      setAgentNotificationCallback: vi.fn(),
      cancelRunningForOwner: vi.fn(),
    }),
    getSessionId: vi.fn().mockReturnValue('leader-session'),
    getPlansDir: vi.fn().mockReturnValue(path.join(projectRoot, 'plans')),
    getApprovalMode: vi.fn().mockReturnValue('default'),
    getPrePlanMode: vi.fn().mockReturnValue('default'),
    setApprovalMode: vi.fn(),
    isTrustedFolder: vi.fn().mockReturnValue(true),
    getPermissionManager: vi.fn().mockReturnValue(null),
    getWorkingDir: vi.fn().mockReturnValue(projectRoot),
    getTargetDir: vi.fn().mockReturnValue(projectRoot),
    getProjectRoot: vi.fn().mockReturnValue(projectRoot),
    getContentGenerator: vi.fn().mockReturnValue(leaderGenerator),
    getContentGeneratorConfig: vi.fn().mockReturnValue({
      model: LEADER_MODEL,
      authType: LEADER_AUTH_TYPE,
      apiKey: 'leader-key',
      baseUrl: 'https://leader.example.com',
    }),
    getAuthType: vi.fn().mockReturnValue(LEADER_AUTH_TYPE),
    getModelsConfig: vi.fn().mockReturnValue({
      getResolvedModel: vi.fn().mockReturnValue(undefined),
    }),
    getFileFilteringOptions: vi.fn().mockReturnValue({
      customIgnoreFiles: [],
    }),
    getAgentsSettings: vi.fn().mockReturnValue({}),
  } as never;
}

describe('TeamManager teammate model routing (#10071)', () => {
  let tmpDir: string;
  let projectDir: string;
  let globalDir: string;
  let leaderConfig: Config;
  let backend: InProcessBackend;
  let teamManager: TeamManager;
  const TEAM_NAME = 'route-team';

  const teamFileFixture = (): TeamFile => ({
    name: TEAM_NAME,
    createdAt: Date.now(),
    leadAgentId: formatAgentId('leader', TEAM_NAME),
    members: [],
  });
  const agentId = (name: string) => formatAgentId(name, TEAM_NAME);
  const members = () => teamManager.getTeamFile().members;

  /** Writes `.qwen/agents/<name>.md`; omitting `model` leaves no selector. （`.qwen/agents/<name>.md` を書き込みます。`model` を省くとセレクターは設定されません。） */
  async function define(name: string, description: string, model?: string) {
    const dir = path.join(projectDir, '.qwen', 'agents');
    await fs.mkdir(dir, { recursive: true });
    const fm = [`name: ${name}`, `description: ${description}`]
      .concat(model ? [`model: ${model}`] : [])
      .join('\n');
    await fs.writeFile(
      path.join(dir, `${name}.md`),
      `---\n${fm}\n---\n\nYou are a worker agent.\n`,
      'utf-8',
    );
  }

  const spawn = (
    opts: { name: string; agentType: string; model?: string },
    manager = teamManager,
  ) => manager.spawnTeammate({ ...opts, cwd: projectDir });

  const lastCoreCall = () =>
    destructureAgentCoreCall(
      (AgentCore as unknown as ReturnType<typeof vi.fn>).mock.calls.at(-1)!,
    );

  const expectRouteCreated = (model: string) =>
    expect(mockCreateContentGenerator).toHaveBeenCalledWith(
      expect.objectContaining({ authType: 'anthropic', model }),
      expect.anything(),
    );

  function expectLeaderRoute(name: string) {
    expect(mockCreateContentGenerator).not.toHaveBeenCalled();
    expect(backend.getAgentContentGenerator(agentId(name))).toBe(
      leaderConfig.getContentGenerator(),
    );
  }

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'team-model-route-'));
    projectDir = path.join(tmpDir, 'project');
    globalDir = path.join(tmpDir, 'global');
    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(globalDir, { recursive: true });
    setMockGlobalDir(globalDir);

    runReasoningLoopMock.mockReset();
    runReasoningLoopMock.mockResolvedValue({
      text: 'Done',
      terminateMode: null,
      turnsUsed: 1,
    });
    mockCreateContentGenerator.mockReset();
    mockCreateContentGenerator.mockResolvedValue({
      generateContentStream: vi.fn(),
    });
    (AgentCore as unknown as ReturnType<typeof vi.fn>).mockClear();

    leaderConfig = createLeaderConfig(projectDir);
    backend = new InProcessBackend(leaderConfig);
    await backend.init();
    const subagentManager = new SubagentManager(leaderConfig);
    teamManager = new TeamManager(backend, teamFileFixture(), subagentManager);
  });

  afterEach(async () => {
    await teamManager.cleanup();
    await backend.cleanup();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('routes a teammate through the custom provider selected in its agent definition', async () => {
    // Leader runs on openai/leader-model; the definition selects
    // anthropic:claude-worker. An ordinary subagent gets a dedicated
    // ContentGenerator for that route — a named teammate must too.
    //
    // 日本語
    // リーダーは openai/leader-model で動き、定義は
    // anthropic:claude-worker を選びます。通常のサブエージェントにそのルートの専用
    // ContentGenerator が割り当てられるのと同じように、名前を指定したチームメイトにも必要です。
    await define(
      'worker',
      'A worker with a custom model route',
      'anthropic:claude-worker',
    );
    await spawn({ name: 'w1', agentType: 'worker' });

    // A dedicated generator for the teammate's own route, not the leader's.
    //
    // 日本語
    // リーダーではなくチームメイト自身のルート用の専用ジェネレーターを確認します。
    expectRouteCreated('claude-worker');
    const teammateGenerator = backend.getAgentContentGenerator(agentId('w1'));
    expect(teammateGenerator).toBeDefined();
    expect(teammateGenerator).not.toBe(leaderConfig.getContentGenerator());

    // The runtime receives the view so Config getters resolve the
    // teammate's route during the run.
    //
    // 日本語
    // ランタイムにはビューが渡るので、実行中に Config の getter を呼ぶと
    // チームメイトのルートが得られます。
    const { modelConfig, runtimeView } = lastCoreCall();
    expect(modelConfig.model).toBe('claude-worker');
    expect(runtimeView).toBeDefined();
    expect(runtimeView!.contentGeneratorConfig.authType).toBe('anthropic');
    expect(runtimeView!.contentGenerator).toBe(teammateGenerator);
    // The team file reflects the model the teammate actually runs on.
    //
    // 日本語
    // チームファイルに、チームメイトが実際に使うモデルが反映されます。
    expect(members()[0]!.model).toBe('claude-worker');
  });

  it('resolves a fast selector in the definition against the runtime context', async () => {
    // convertToRuntimeConfig alone gets no runtime context, so `fast`
    // could not resolve and the teammate silently inherited the leader's
    // model. The spawn path must resolve it.
    //
    // 日本語
    // convertToRuntimeConfig だけでは実行時コンテキストが渡らないため、以前は `fast` を
    // 解決できず、チームメイトが暗黙にリーダーのモデルを継承していました。
    // 起動経路でこれを解決する必要があります。
    (
      leaderConfig as unknown as { getFastModel: ReturnType<typeof vi.fn> }
    ).getFastModel.mockReturnValue('anthropic:claude-fast');
    await define('fast-worker', 'A worker selecting the fast model', 'fast');
    await spawn({ name: 'w2', agentType: 'fast-worker' });

    expectRouteCreated('claude-fast');
    expect(lastCoreCall().modelConfig.model).toBe('claude-fast');
  });

  it('keeps the leader route for definitions that do not select a model', async () => {
    // Regression guard: no selector means inherit — the teammate keeps
    // running on the leader's ContentGenerator exactly as before.
    //
    // 日本語
    // 回帰の確認です。セレクターがなければ継承するため、チームメイトは
    // 従来どおりリーダーの ContentGenerator で実行されます。
    await define('plain-worker', 'A worker without a model selector');
    await spawn({ name: 'w3', agentType: 'plain-worker' });

    expectLeaderRoute('w3');
    const { modelConfig, runtimeView } = lastCoreCall();
    expect(modelConfig.model).toBeUndefined();
    expect(runtimeView).toBeUndefined();
  });

  it('keeps the leader route for inherit selectors', async () => {
    await define(
      'inherit-worker',
      'A worker inheriting the leader model',
      'inherit',
    );
    await spawn({ name: 'w4', agentType: 'inherit-worker' });
    expectLeaderRoute('w4');
  });

  it('keeps the leader route when the leader overrides the model at spawn time', async () => {
    // The definition selects a route, but the leader picks the model at
    // spawn time: the definition does not vouch for the route of a model
    // it did not select, so the `!config.model` guard must skip
    // authOverrides entirely.
    //
    // 日本語
    // 定義でルートを選んでいても、起動時にリーダーがモデルを指定した場合、
    // 定義が選択していないモデルのルートまでその定義が保証するわけではありません。
    // そのため `!config.model` の判定で
    // authOverrides の適用全体を省く必要があります。
    await define(
      'overridden-worker',
      'A worker whose route must yield to a spawn override',
      'anthropic:claude-worker',
    );
    await spawn({
      name: 'w5',
      agentType: 'overridden-worker',
      model: 'leader-picked-model',
    });

    // No generator on the definition's route, the teammate runs on the
    // leader's generator, and every surface agrees on the spawn-time model.
    //
    // 日本語
    // 定義のルートにはジェネレーターを作らず、チームメイトはリーダーのジェネレーターで動作します。
    // 起動時に指定したモデルがすべての表示・取得経路で一致します。
    expectLeaderRoute('w5');
    const { modelConfig, runtimeView } = lastCoreCall();
    expect(modelConfig.model).toBe('leader-picked-model');
    expect(runtimeView).toBeUndefined();
    expect(members()[0]!.model).toBe('leader-picked-model');
  });

  it('fails loudly when the dedicated route generator cannot be created', async () => {
    // The route's generator cannot be created (e.g. missing API key).
    // InProcessBackend swallows that and falls back to the leader's
    // generator; the spawn path must detect the missing dedicated generator
    // and fail into the rollback instead of joining misrouted (#10071).
    //
    // 日本語
    // 例えば API キーがないため、そのルート用のジェネレーターを作成できない場合です。
    // InProcessBackend はこの失敗を外に送出せず、リーダーのジェネレーターに
    // フォールバックします。起動処理は専用ジェネレーターがないことを検出し、
    // 誤ったルートのまま参加させず、失敗としてロールバックする必要があります（#10071）。
    await define(
      'unroutable-worker',
      'A worker whose route cannot be created',
      'anthropic:claude-worker',
    );
    mockCreateContentGenerator.mockRejectedValueOnce(
      new Error('The API key for Anthropic is not set'),
    );

    // The swallowed failure must surface in the spawn error: the
    // ordinary-subagent path reports the provider's message, and the debug
    // log that used to be the only trace is a no-op without
    // QWEN_DEBUG_LOG_FILE.
    //
    // 日本語
    // 内部で捕捉した失敗も、起動エラーの中で報告します。
    // 通常のサブエージェントならプロバイダーのメッセージを報告します。以前はデバッグログしか記録がなく、
    // QWEN_DEBUG_LOG_FILE を設定していなければ
    // そのログも出力されませんでした。
    await expect(
      spawn({ name: 'w6', agentType: 'unroutable-worker' }),
    ).rejects.toThrow(
      /could not create a dedicated ContentGenerator for model "claude-worker" \(anthropic\): The API key for Anthropic is not set/,
    );

    // Rollback must run: no member persisted, and the id must stay
    // respawnable — otherwise every retry dies with 'Agent "X" already
    // exists.' masking this route failure. The stopped handle stays readable
    // for post-stop inspection (Arena reads transcripts through it on the
    // timeout path); the backend tracks the stop separately so the respawn
    // gate still clears, as pinned by the retry test below.
    //
    // 日本語
    // ロールバックによってメンバー情報が保存されず、同じ ID を再起動に使える必要があります。
    // そうしなければ、再試行は毎回 'Agent "X" already
    // exists.' で失敗し、ルートの本当のエラーが隠れます。停止済みハンドルは後で確認できるように残します。
    // Arena はタイムアウト時にそのハンドルを使って会話記録を読みます。
    // 停止状態はバックエンドが別に追跡し、再起動の判定は通るようにします。
    // 以下の再試行テストでその動作を確認します。
    expect(members()).toHaveLength(0);
    expect(backend.getAgent(agentId('w6'))?.getStatus()).toBe(
      AgentStatus.CANCELLED,
    );
  });

  it('releases a rolled-back teammate name so the same spawn can retry', async () => {
    // Route-verification failure rolls back via backend.stopAgent, which
    // used to keep the id in its `agents` map, so the retry — same
    // name/agentId, since generateUniqueTeammateName only dedupes against
    // current members — was permanently rejected with 'Agent "X" already
    // exists.', masking the real route failure.
    //
    // 日本語
    // ルートの検証に失敗すると backend.stopAgent でロールバックします。以前は
    // バックエンドが `agents` マップに ID を残していたため、同じ name と agentId を使う再試行が
    // 恒久的に拒否されていました。generateUniqueTeammateName が重複を調べるのは現在のメンバーだけです。
    // その結果 'Agent "X" already
    // exists.' が繰り返され、本来のルートのエラーが隠れていました。
    await define(
      'retry-worker',
      'A worker whose route fails then succeeds',
      'anthropic:claude-worker',
    );
    mockCreateContentGenerator.mockRejectedValueOnce(
      new Error('The API key for Anthropic is not set'),
    );
    const retry = () => spawn({ name: 'w8', agentType: 'retry-worker' });

    // First attempt: route creation fails, spawn fails, rollback runs.
    //
    // 日本語
    // 初回はルートを作成できず起動が失敗し、ロールバックが実行されます。
    await expect(retry()).rejects.toThrow(
      /could not create a dedicated ContentGenerator for model "claude-worker" \(anthropic\)/,
    );
    expect(members()).toHaveLength(0);

    // Same-name respawn must succeed once the route is creatable.
    //
    // 日本語
    // ルートを作成できるようになれば、同じ名前での再起動は成功する必要があります。
    await retry();
    expect(members()).toHaveLength(1);
    expect(backend.getAgent(agentId('w8'))).toBeDefined();
    expect(backend.getAgentContentGenerator(agentId('w8'))).toBeDefined();

    // A third spawn now fails with the genuine team-level name collision —
    // not the stale backend gate.
    //
    // 日本語
    // 3 回目の起動は、今度はチーム内の実際の名前の重複によって失敗します。
    // 古いバックエンドの登録が原因になってはいけません。
    await expect(retry()).rejects.toThrow(/already exists in this team/);
    expect(members()).toHaveLength(1);
  });

  it('treats an empty spawn-time model override the same as none', async () => {
    // `model: ''` must fall back to the definition's route/model like
    // `undefined`. The guards used to mix nullish (`??`) and falsy (`!`)
    // checks, so '' was kept as the model while the route guard saw no
    // override — pinning the teammate to '' over the leader's generator.
    //
    // 日本語
    // `model: ''` も undefined と同じく、定義のルートとモデルを使う必要があります。
    // 以前は null または `undefined` を判定する `??` と、偽と評価される値を判定する `!` が混在し、
    // モデルの値には '' が残るのに、ルートの判定は「上書きなし」と解釈していました。
    // このためチームメイトがリーダーのジェネレーター上の空文字列のモデルに固定されていました。
    await define(
      'empty-override-worker',
      'A worker with a custom model route',
      'anthropic:claude-worker',
    );
    await spawn({ name: 'w9', agentType: 'empty-override-worker', model: '' });

    expectRouteCreated('claude-worker');
    expect(backend.getAgentContentGenerator(agentId('w9'))).toBeDefined();
    expect(lastCoreCall().modelConfig.model).toBe('claude-worker');
    expect(members()[0]!.model).toBe('claude-worker');
  });

  it('fails loudly on a backend that omits getAgentContentGenerator', async () => {
    // PTY-style backends may omit getAgentContentGenerator (types.ts allows
    // it). A model-selecting definition there must fail with the real cause
    // — not a missing-generator error that looks like a missing API key,
    // and not by silently joining on the leader's generator (#10071).
    //
    // 日本語
    // PTY 型バックエンドは、types.ts の仕様上 getAgentContentGenerator を省略できます。
    // そこでモデルを選ぶ定義を起動する場合、失敗の本当の原因を示す必要があります。
    // API キー不足と誤解させるジェネレーター未生成エラーにしたり、
    // 黙ってリーダーのジェネレーターで参加させたりしてはいけません（#10071）。
    await define(
      'routed-worker',
      'A worker with a custom model route',
      'anthropic:claude-worker',
    );

    const ptyStyleBackend = {
      type: 'tmux',
      init: vi.fn().mockResolvedValue(undefined),
      spawnAgent: vi.fn().mockResolvedValue(undefined),
      stopAgent: vi.fn(),
      getAgent: vi.fn().mockReturnValue({
        getStatus: vi.fn().mockReturnValue(AgentStatus.IDLE),
        getError: vi.fn().mockReturnValue(undefined),
      }),
      stopAll: vi.fn(),
      cleanup: vi.fn().mockResolvedValue(undefined),
      setOnAgentExit: vi.fn(),
      // getAgentContentGenerator intentionally omitted.
      //
      // 日本語
      // getAgentContentGenerator は意図して省略しています。
    } as unknown as Backend;
    const localTeamManager = new TeamManager(
      ptyStyleBackend,
      teamFileFixture(),
      new SubagentManager(leaderConfig),
    );

    await expect(
      spawn({ name: 'w7', agentType: 'routed-worker' }, localTeamManager),
    ).rejects.toThrow(
      /does not support dedicated per-agent ContentGenerators required by model "claude-worker" \(anthropic\)/,
    );
    // Rollback must run: no member persisted.
    //
    // 日本語
    // ロールバックが実行され、メンバー情報は保存されないことを確認します。
    expect(localTeamManager.getTeamFile().members).toHaveLength(0);
    await localTeamManager.cleanup();
  });
});
