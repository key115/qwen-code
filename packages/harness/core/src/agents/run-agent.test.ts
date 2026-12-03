/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: agents/run-agent.ts の単体テスト（vitest）。
// 対象は主に 3 つの公開関数:
//   - buildAgentWorktreeSlug(): サブエージェント用 git worktree 名（slug）の生成
//   - resolveAgentModel(): サブエージェントが使うモデルの決定（環境変数・呼び出し時指定・定義・親モデルの優先順位）
//   - runAgent(): サブエージェント 1 回分のライフサイクル（worktree 作成→フック→実行→進捗/SDK イベント→
//     トランスクリプト保存→終了理由の決定→後始末）
// runAgent() の本番呼び出し元は agents/subagent-tool.ts（Agent ツール）と agents/local-agent-runner.ts。
// 実際の LLM 通信は行わず、run-subagent.ts の runSubagent()（通常パス）と core/forkedAgent.ts の
// runForkedAgent()（fork パス）を vi.mock で差し替え、「runAgent() がそれらへ何を渡し、返り値をどう扱うか」を検証する。
// 【補足】vitest の vi.mock() は Java の Mockito と違い「モジュール単位」で import 先を差し替える。
// vi.mock の呼び出しはファイル先頭へ自動的に巻き上げ（hoist）られるため、import 文より後に書いてあっても先に効く。

import { readGitHead, resolveGitRepositoryLayout } from '../utils/gitUtils.js';
import { runLogger } from '../utils/runLogger.js';
import { getSessionTranscriptPath } from '../services/transcript-paths.js';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setConfigHomeDirOverride } from '../utils/paths.js';
import { createToolFileStateCache } from '../utils/fileStateCache.js';
import { createAttachmentMessage } from '../attachments/factory.js';
import { EnvironmentAttachment } from '../attachments/models/environment-attachment.js';
import { SessionContextAttachment } from '../attachments/models/session-context-attachment.js';
import { buildForkContextMessages } from '../utils/forkContextUtils.js';

import {
  testModelResolution,
  testRequestConfig,
} from '../test-utils/model-resolution.js';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildAgentWorktreeSlug,
  resolveAgentModel,
  runAgent,
} from './run-agent.js';
import { getCustomContextFromContext } from '../utils/sessionIdContext.js';
import { AgentTerminateMode, type LocalAgentDefinition } from './types.js';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import { drainSubagentSdkEvents } from './subagent-sdk-events.js';
import { runSubagent } from './run-subagent.js';
import {
  buildSubagentRegistries,
  buildSubagentSystemPrompt,
} from './agent-setup.js';
import { CoreToolCallStatus } from '../tool-executor/types.js';
import {
  completeAgentTaskRecord,
  updateAgentTaskRecord,
} from './agent-task-runtime.js';
import { REJECT_MESSAGE } from '../protocol/transcript/message-utils.js';
import {
  createAssistantAPIErrorMessage,
  createUserMessage,
} from '../protocol/transcript/conversions.js';
import type { QueryEvent } from '../core/query-event.js';
import {
  createSubagentTranscriptRecorder,
  writeSubagentMetadata,
} from '../services/subagent-transcript.js';
import {
  MAX_WORKTREE_SLUG_LENGTH,
  validateWorktreeSlug,
} from '../services/worktreeService.js';
import {
  buildSkillPromptContent,
  prepareSkillBody,
} from '../skills/inlineSkillActivation.js';
import { runWithAgentContext } from '../utils/agentContext.js';
import { ModelProviderManager } from '../provider/impl/modelProviderManager.js';
import { ModelTransportManager } from '../provider/transport/modelTransportManager.js';
import { SettingsService } from '@qwen-code/resource';
import { ENV_SUBAGENT_MODEL } from '../config/brand.js';
import { TaskRegistry } from '../tasks/task-registry.js';
import { stopTask } from '../tasks/task-control.js';
import { ExecutionLifecycleService } from '../services/executionLifecycleService.js';
import { runWithCwdOverride } from '../utils/Shell.js';
import { createPermissionManager } from '../test-utils/config.js';
import { constrainAgentPermissions } from '../permissions/agent-tool-constraints.js';
import { SkillManager } from '../skills/skillManager.js';
import { workflowToSkill } from '../workflows/workflow-skills.js';
import { MockTool } from '../test-utils/mock-tool.js';
import {
  completedToolCallToResult,
  convertToolResultToCompletedToolCall,
  LocalToolCallExecutor,
} from '../tool-executor/index.js';
import {
  claimWorktreeOwnership,
  readWorktreeOwnerState,
} from '../services/worktree-owner-state.js';
import {
  addWorktreeReservation,
  type WorktreeCreationReservation,
} from '../services/worktree/creationReservation.js';

// 【補足】ここから下はモック定義。共通方針は「本物の実装を importOriginal() で読み込み、
// テストで制御したい関数だけを vi.fn() に置き換える」こと（部分モック）。
// git の HEAD 読み取り・リポジトリ構成の解決は実 git を叩かないようにモック化する。
vi.mock('../utils/gitUtils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/gitUtils.js')>()),
  readGitHead: vi.fn(),
  resolveGitRepositoryLayout: vi.fn(),
}));

// 【補足】fork パスで呼ばれる runForkedAgent() の差し替え先。下の vi.mock('../core/forkedAgent.js') から
// 遅延呼び出し（(...args) => mockRunForkedAgent(...args)）されるので、hoist されなくても参照できる。
const mockRunForkedAgent = vi.fn();
// 【補足】worktree 操作（作成・削除・古い worktree の掃除・変更有無の確認・プロジェクトルート探索）のモック群。
// vi.mock のファクトリはファイル先頭へ巻き上げられて実行されるため、ファクトリ内で参照する変数は
// vi.hoisted() で同じく巻き上げておく必要がある（普通の const だと「初期化前に参照」エラーになる）。
const worktreeServiceMocks = vi.hoisted(() => ({
  createAgentWorktree: vi.fn(),
  removeAgentWorktree: vi.fn(),
  cleanupStaleAgentWorktrees: vi.fn(),
  hasWorktreeChanges: vi.fn(),
  findProjectRootForWorktree: vi.fn(),
}));

vi.mock('../services/worktreeService.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../services/worktreeService.js')>();
  return {
    ...actual,
    createAgentWorktree: worktreeServiceMocks.createAgentWorktree,
    removeAgentWorktree: worktreeServiceMocks.removeAgentWorktree,
    cleanupStaleAgentWorktrees: worktreeServiceMocks.cleanupStaleAgentWorktrees,
    hasWorktreeChanges: worktreeServiceMocks.hasWorktreeChanges,
    findProjectRootForWorktree: worktreeServiceMocks.findProjectRootForWorktree,
  };
});

// 【補足】サブエージェント用のツールレジストリ／システムプロンプト構築（agent-setup.ts）をモック化。
// 本物は MCP・スキル・権限設定などを読み込んで重いため、Read/Bash の 2 ツールだけを持つ最小のレジストリを返す。
// schedulerContext は「親の context に子のツールレジストリを差し込んだもの」で、runSubagent() へ渡される。
vi.mock('./agent-setup.js', () => ({
  buildSubagentRegistries: vi.fn(async (_definition, context) => {
    const toolRegistry = {
      getTool: vi.fn(() => undefined),
      dispose: vi.fn(),
      getAllToolNames: vi.fn(() => ['Read', 'Bash']),
    };
    return {
      toolRegistry,
      promptRegistry: {},
      resourceRegistry: {},
      schedulerContext: { ...context, toolRegistry },
    };
  }),
  buildSubagentSystemPrompt: vi.fn(async () => [
    { type: 'text', text: 'subagent system prompt' },
  ]),
}));

// 【補足】サブエージェントの会話履歴（サイドチェーン・トランスクリプト、JSONL ファイル）の書き込みをモック化し、
// ディスクへ書かずに「どんな引数で記録が呼ばれたか」だけを確認できるようにする。
vi.mock('../services/subagent-transcript.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../services/subagent-transcript.js')
  >()),
  createSubagentTranscriptRecorder: vi.fn(async () => ({
    recordSidechainMessages: vi.fn(async () => null),
    close: vi.fn(async () => {}),
  })),
  getSubagentTranscriptDir: vi.fn(() => '/tmp/subagents'),
  getSubagentTranscriptPath: vi.fn(() => '/tmp/subagent.jsonl'),
  writeSubagentMetadata: vi.fn(async () => {}),
}));

// 【補足】バックグラウンドタスクの永続レコード（再開用の状態ファイル）の更新・完了をモック化。
// 「セッション永続化が無効なら呼ばれないこと」「ログより後に呼ばれること」などの呼び出し順検証に使う。
vi.mock('./agent-task-runtime.js', () => ({
  completeAgentTaskRecord: vi.fn(async () => {}),
  updateAgentTaskRecord: vi.fn(async () => {}),
}));

// 【補足】エージェント定義の skills（事前読み込みスキル）を展開する処理をモック化。
// スキル本文は空文字、プロンプトは「Base directory for this skill: <skillRoot>」の固定書式にして検証しやすくする。
vi.mock('../skills/inlineSkillActivation.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../skills/inlineSkillActivation.js')
  >()),
  prepareSkillBody: vi.fn(async () => ''),
  buildSkillPromptContent: vi.fn(
    (skill: { skillRoot: string }, body: string) =>
      `Base directory for this skill: ${skill.skillRoot}\n\n${body}`,
  ),
  buildSkillMetadataTags: vi.fn(
    (skillName: string) => `<skill-name>${skillName}</skill-name>`,
  ),
}));

// 【補足】fork（親の会話文脈を引き継いだ子エージェント）用のヘルパーをモック化。
// 指示文のラップ結果を 'wrapped fork directive: ...' に固定し、wrapWithParentToolSchemas は
// 子のレジストリをそのまま返す（親のツールスキーマを被せる処理を無効化）。
vi.mock('./fork-subagent.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./fork-subagent.js')>()),
  FORK_QUERY_SOURCE: 'fork-query',
  buildForkDirectivePrompt: vi.fn(
    (directive: string) => `wrapped fork directive: ${directive}`,
  ),
  buildWorktreeNotice: vi.fn(() => 'worktree notice'),
  wrapWithParentToolSchemas: vi.fn(
    (_schemas: unknown, _config: unknown, childRegistry: unknown) =>
      childRegistry,
  ),
}));

// 【補足】fork 時に親の会話履歴から子へ渡すメッセージ列を作る処理。'parent context' という
// 1 件の user メッセージを返す固定値にし、子へ何が渡ったかをテストで判別できるようにする。
vi.mock('../utils/forkContextUtils.js', () => ({
  buildForkContextMessages: vi.fn(() => [
    {
      role: 'user',
      content: [{ type: 'text', text: 'parent context' }],
    },
  ]),
  completeForkContextMessages: vi.fn((messages) => [...messages]),
}));

vi.mock('./registry/agentRegistry.js', () => ({
  getModelConfigAlias: vi.fn(() => 'agent:test'),
}));

// 【補足】AsyncLocalStorage ベースの「現在どのエージェントの中で実行中か」という文脈管理をモック化。
// runWithAgentContext は渡された関数をそのまま実行するだけにする（文脈の切り替えは本テストの対象外）。
vi.mock('../utils/agentContext.js', () => ({
  getAgentContext: vi.fn(() => undefined),
  runWithAgentContext: vi.fn(async (_ctx, fn: () => unknown) => await fn()),
}));

vi.mock('../hooks/sessionHooks.js', () => ({
  clearFrontmatterHooks: vi.fn(),
  registerFrontmatterHooks: vi.fn(),
}));

// 【補足】最重要のモック。通常パスで実際に LLM とやり取りする runSubagent() を空の vi.fn() にし、
// 各テストが mockResolvedValueOnce / mockImplementation で「サブエージェントの実行結果」を自由に決める。
vi.mock('./run-subagent.js', () => ({
  runSubagent: vi.fn(),
}));

vi.mock('../core/forkedAgent.js', () => ({
  runForkedAgent: vi.fn((...args: unknown[]) => mockRunForkedAgent(...args)),
}));

vi.mock('../utils/task/diskOutput.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/task/diskOutput.js')>()),
  flushTaskOutput: vi.fn(async () => {}),
}));

// 【補足】モデルカタログ（ModelProviderManager）を、実際のプロバイダー設定を読まないテスト用サブクラスに差し替える。
// getModel(key) はどんなキーでもテスト用モデルを返し、listModels() は 'default-model' 1 件だけを返す。
// resolveAgentModel() のテストでは、さらに vi.spyOn で getModel/listModels の戻り値を個別に上書きする。
vi.mock('../provider/impl/modelProviderManager.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../provider/impl/modelProviderManager.js')
    >();
  const { testProviderModel } = await import(
    '../test-utils/model-resolution.js'
  );
  class TestManager extends actual.ModelProviderManager {
    override async getModel(key: string) {
      return testProviderModel(key);
    }
    override async listModels() {
      return [{ ...testProviderModel('default-model'), isDefault: true }];
    }
    override getModelConfig() {
      return undefined;
    }
  }
  return { ...actual, ModelProviderManager: TestManager };
});

// 【補足】テスト用の最小エージェント定義（名前 'explore'）。model: 'inherit' は「親のモデルを使う」の意味。
// maxTurns: 3 / maxTimeMinutes: 1 は、既定値（150 ターン）と区別できるようにわざと小さくしている。
function createDefinition(): LocalAgentDefinition {
  return {
    kind: 'local',
    name: 'explore',
    description: 'Explore the repository',
    modelConfig: {
      model: 'inherit',
    },
    promptConfig: {
      systemPrompt: 'unused',
    },
    runConfig: {
      maxTurns: 3,
      maxTimeMinutes: 1,
    },
  };
}

// 【補足】runAgent() に渡す親エージェントの実行文脈（AgentLoopContext）の偽物を作る。
// - config: プロジェクトルート '/project'、セッション ID 'session-1'、アクティブモデル 'active-model' などを返す。
//   sessionPersistence=false にすると、トランスクリプトやタスクレコードを保存しない一時セッションを模擬できる。
// - toolRegistry: 'Read' ツールだけを返す（進捗表示の「Reading package.json」生成の検証用）。
// - getConversationMessages: 親会話の user/assistant 1 往復（fork テストで「親履歴を子に渡すか」を確認する素材）。
// 最後の `as unknown as AgentLoopContext` は、本物のインターフェースの一部しか実装していない
// オブジェクトを型チェック上だけ通すための二段キャスト（Java の強制キャストに近いが実行時チェックは無い）。
function createContext(sessionPersistence = true): AgentLoopContext {
  const workspaceContext = {
    addDirectory: vi.fn(),
    addReadOnlyPath: vi.fn(),
    getDirectories: vi.fn(() => ['/project']),
  };
  const modelProviderManager = new ModelProviderManager({
    userProviders: [],
    modelTransportManager: new ModelTransportManager([]),
    settingsService: new SettingsService(),
  });
  return {
    config: {
      ...testRequestConfig(),
      getToolExecutor: vi.fn(() => ({ dispose: vi.fn() })),
      isWorkflowsEnabled: vi.fn(() => false),
      getSessionId: vi.fn(() => 'session-1'),
      getSessionPersistence: vi.fn(() => sessionPersistence),
      getProjectRoot: vi.fn(() => '/project'),
      getSessionArtifactProjectRoot: vi.fn(() => '/project'),
      getActiveSessionTranscriptPath(): string {
        return getSessionTranscriptPath(
          this.getSessionArtifactProjectRoot(),
          this.getSessionId(),
        );
      },
      getTargetDir: vi.fn(() => '/project'),
      getWorktreeCreationSettings: vi.fn(() => ({})),
      getHookSystem: vi.fn(() => undefined),
      getWorkspaceContext: vi.fn(() => workspaceContext),
      getSkillManager: vi.fn(() => ({
        getSkill: vi.fn(() => undefined),
      })),
      getSessionMemory: vi.fn(() => ''),
      getSystemInstructionMemory: vi.fn(() => undefined),
      getMcpClientManager: vi.fn(() => undefined),
      getModel: vi.fn(() => 'active-model'),
      getActiveModel: vi.fn(() => 'active-model'),
      getModelProviderManager: vi.fn(() => modelProviderManager),
    },
    toolRegistry: {
      getTool: vi.fn((name: string) => {
        if (name !== 'Read') {
          return undefined;
        }
        return {
          build: vi.fn(() => ({
            getDescription: vi.fn(() => 'Reading package.json'),
          })),
        };
      }),
      dispose: vi.fn(),
    },
    getConversationMessages: vi.fn(() => [
      {
        type: 'user',
        uuid: 'parent-user',
        timestamp: '2026-04-20T00:00:00.000Z',
        message: {
          role: 'user',
          content: 'parent question',
        },
      },
      {
        type: 'assistant',
        uuid: 'parent-assistant',
        timestamp: '2026-04-20T00:00:01.000Z',
        message: {
          id: 'resp-parent',
          type: 'message',
          role: 'assistant',
          model: 'active-model',
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: {
            input_tokens: 1,
            output_tokens: 1,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
            service_tier: 'standard',
            cache_creation: {
              ephemeral_1h_input_tokens: 0,
              ephemeral_5m_input_tokens: 0,
            },
            inference_geo: '',
            iterations: [],
            speed: 'standard',
          },
          content: [{ type: 'text', text: 'parent answer', citations: null }],
          container: null,
          context_management: null,
        },
      },
    ]),
    getSystemPrompt: vi.fn(() => [
      { type: 'text', text: 'parent system prompt' },
    ]),
    getParentToolSchemas: vi.fn(() => undefined),
  } as unknown as AgentLoopContext;
}

// 【補足】worktree 名（slug）は git のブランチ名・ディレクトリ名にもなるため、長さ上限と使用可能文字の制約がある。
// ここでは「長い名前」「非 ASCII 名」でも validateWorktreeSlug() を通る slug が作られることを確認する。
describe('buildAgentWorktreeSlug', () => {
  // 【補足】ワークフロー由来のカスタムエージェント名でも上限内に収まり、agentId 末尾の 16 進 8 桁が接尾辞になること。
  it('keeps workflow custom agent worktree slugs under the git limit', () => {
    const slug = buildAgentWorktreeSlug(
      'workflow-regression-agent',
      'aworkflow-regression-agent-1234567890abcdef',
    );

    expect(slug).toBe('agent-workflow-regression-agent-90abcdef');
    expect(slug.length).toBeLessThanOrEqual(MAX_WORKTREE_SLUG_LENGTH);
    expect(() => validateWorktreeSlug(slug)).not.toThrow();
  });

  // 【補足】非常に長いエージェント名は「名前部分」だけを切り詰め、一意性を保つ接尾辞（-90abcdef）は必ず残すこと。
  // 切り詰め後の長さがちょうど上限になることも確認する。
  it('truncates very long agent names before appending the unique suffix', () => {
    const slug = buildAgentWorktreeSlug(
      `very-long-agent-name-${'segment-'.repeat(40)}`,
      'avery-long-agent-name-1234567890abcdef',
    );

    expect(slug).toMatch(/^agent-very-long-agent-name-segment-/);
    expect(slug).toMatch(/-90abcdef$/);
    expect(slug.length).toBe(MAX_WORKTREE_SLUG_LENGTH);
    expect(() => validateWorktreeSlug(slug)).not.toThrow();
  });

  // 【補足】日本語/中国語・空白・'/' を含む名前は安全な文字だけに整形される（'代码' は除去、空白と '/' は '-'）。
  // agentId に 16 進接尾辞が無い場合は agentId の SHA-256 から 8 桁を作る。
  it('sanitizes agent names that are not valid worktree slug segments', () => {
    const slug = buildAgentWorktreeSlug(
      '代码 Reviewer / v2',
      'agent-without-hex-suffix',
    );

    expect(slug).toMatch(/^agent-Reviewer-v2-[0-9a-f]{8}$/);
    expect(slug.length).toBeLessThanOrEqual(MAX_WORKTREE_SLUG_LENGTH);
    expect(() => validateWorktreeSlug(slug)).not.toThrow();
  });
});

// 【補足】runAgent()（とその前段の resolveAgentModel()）の振る舞いをまとめて検証するメインの describe。
describe('runAgent', () => {
  // 【補足】実プロセスを使う低速テスト。Windows では動かず、ローカルでは QWEN_RUN_SLOW_TESTS=1 か CI 環境のときだけ実行する。
  // 検証内容: 2 つのサブエージェント（'exiting' と 'sibling'）が、それぞれバックグラウンドの
  // シェル（sleep 45）と Monitor ツールを起動する。'exiting' だけを終了させたとき、
  //   1. 'exiting' が所有するシェル/Monitor の実プロセスだけが kill される（process.kill(pid, 0) が ESRCH）
  //   2. 'sibling' のものは生き残る（所有者 ownerAgentId 単位での後始末になっている）
  //   3. 'exiting' 宛ての待ちコマンドがキューに残らず、task_updated(status: killed) の SDK イベントが出る
  //   4. 最後に 'sibling' も終了すれば、そちらのプロセスも片付く
  // これが無いと、サブエージェント終了後もバックグラウンドプロセスが孤児として残り続ける（リソースリーク）。
  // 【補足】gates / release は「各エージェントをテスト側の合図まで終了させない」ための手動制御の Promise。
  it.skipIf(
    process.platform === 'win32' ||
      (process.env['QWEN_RUN_SLOW_TESTS'] !== '1' &&
        process.env['CI'] !== 'true'),
  )(
    'reaps the exiting agent’s real background shell and Monitor while a sibling keeps both',
    async () => {
      const { ShellExecutionService } = await import(
        '../services/shellExecutionService.js'
      );
      const { ExecutionLifecycleService } = await import(
        '../services/executionLifecycleService.js'
      );
      const { MonitorTool } = await import('../tools/monitor.js');
      const { getTaskOutputDir, setTaskOutputDir } = await import(
        '../utils/task/diskOutput.js'
      );
      const { getCommandQueueSnapshot } = await import(
        '../services/messageQueueManager.js'
      );
      const context = createContext(false);
      const sanitizationConfig = {
        enableEnvironmentVariableRedaction: true,
        allowedEnvironmentVariables: [],
        blockedEnvironmentVariables: [],
      };
      Object.assign(context.config, {
        getTargetDir: () => tmpdir(),
        getShellExecutionConfig: () => ({}),
        getSessionEnvScript: async () => null,
        getPluginBinPaths: () => [],
        sanitizationConfig,
      });
      const sessionId = context.config.getSessionId();
      const previousDir = getTaskOutputDir();
      setTaskOutputDir(configHome);
      const pids = new Map<string, number>();
      const exitingTaskIds: string[] = [];
      const onBackground = (
        info: import('../services/executionLifecycleService.js').BackgroundStartInfo,
      ) => {
        pids.set(info.ownerAgentId + '/' + info.taskKind, info.executionId);
        if (info.ownerAgentId === 'exiting' && info.taskId)
          exitingTaskIds.push(info.taskId);
      };
      const release = new Map<string, () => void>();
      const gates = new Map(
        ['exiting', 'sibling'].map(
          (id) =>
            [
              id,
              new Promise<void>((resolve) => release.set(id, resolve)),
            ] as const,
        ),
      );
      const started = new Set<string>();
      vi.mocked(runSubagent).mockImplementation(async ({ agentId, signal }) => {
        if (!signal) throw new Error('Agent signal was not forwarded');
        const shell = await ShellExecutionService.execute(
          'exec sleep 45',
          tmpdir(),
          () => {},
          signal,
          {
            sessionId,
            ownerAgentId: agentId,
            taskKind: 'bash',
            taskId: randomUUID(),
            sanitizationConfig,
            startInBackground: { reason: 'model' },
          },
        );
        const launch = await shell.result;
        expect(launch.backgrounded).toBe(true);
        const monitor = new MonitorTool(context.config).build({
          command: 'echo ready; exec sleep 45',
          description: 'watch test',
          persistent: true,
        });
        const result = await monitor.executeWithContext!({
          config: context.config,
          sessionId,
          agentId,
          signal,
        });
        expect(result.error).toBeUndefined();
        started.add(agentId);
        await gates.get(agentId);
        return {
          messages: [{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } }],
          totalUsage: { input_tokens: 0, output_tokens: 0 },
          credits: 0,
          terminal: { reason: 'end_turn', numTurns: 0 },
        } as never;
      });
      const start = (agentId: string) =>
        runAgent({
          definition: createDefinition(),
          context,
          agentArgs: { query: 'test' },
          tracker: {
            recentActivity: [],
            makeProgress: vi.fn(),
            handleQueryEvent: vi.fn(),
          } as never,
          signal: new AbortController().signal,
          taskId: agentId + '-task',
          agentId,
          cwdOverride: tmpdir(),
          outputPath: '',
          description: 'shell owner test',
          isForkPath: false,
        });
      ExecutionLifecycleService.onBackground(onBackground);
      const runs = [start('exiting'), start('sibling')];
      try {
        await Promise.race([
          vi.waitFor(() => expect(started.size).toBe(2), { timeout: 10_000 }),
          ...runs.map((run) =>
            run.then(() => {
              throw new Error(
                'Agent exited before its shell and monitor started',
              );
            }),
          ),
        ]);
        expect([...pids.keys()].sort()).toEqual([
          'exiting/bash',
          'exiting/monitor',
          'sibling/bash',
          'sibling/monitor',
        ]);
        release.get('exiting')!();
        expect((await runs[0]).terminateReason).toBe(AgentTerminateMode.GOAL);
        for (const kind of ['bash', 'monitor']) {
          const stopped = pids.get('exiting/' + kind)!;
          expect(ExecutionLifecycleService.isActive(stopped)).toBe(false);
          expect(() => process.kill(stopped, 0)).toThrowError(
            expect.objectContaining({ code: 'ESRCH' }),
          );
          const sibling = pids.get('sibling/' + kind)!;
          expect(ExecutionLifecycleService.isActive(sibling)).toBe(true);
          expect(() => process.kill(sibling, 0)).not.toThrow();
        }
        expect(
          getCommandQueueSnapshot().some(
            (command) => command.targetAgentId === 'exiting',
          ),
        ).toBe(false);
        const events = drainSubagentSdkEvents(
          sessionId,
          (event) =>
            event.type === 'system' && event.subtype === 'task_updated',
        );
        for (const taskId of exitingTaskIds) {
          expect(events).toContainEqual(
            expect.objectContaining({
              task_id: taskId,
              patch: expect.objectContaining({ status: 'killed' }),
            }),
          );
        }
        release.get('sibling')!();
        expect((await runs[1]).terminateReason).toBe(AgentTerminateMode.GOAL);
        for (const kind of ['bash', 'monitor']) {
          const pid = pids.get('sibling/' + kind)!;
          expect(ExecutionLifecycleService.isActive(pid)).toBe(false);
          expect(() => process.kill(pid, 0)).toThrowError(
            expect.objectContaining({ code: 'ESRCH' }),
          );
        }
      } finally {
        ExecutionLifecycleService.offBackground(onBackground);
        for (const finish of release.values()) finish();
        await Promise.allSettled(runs);
        await Promise.all(
          [...pids.values()].map((pid) => ExecutionLifecycleService.kill(pid)),
        );
        setTaskOutputDir(previousDir);
      }
    },
  );
  // 【補足】拡張機能（extension）向けの完了通知コールバック onExtensionResult の検証。
  // - 渡されるのは選別された 10 項目の「事実」だけで、プロンプト本文（'private prompt'）などは含まない
  //   （拡張機能へ機密情報を漏らさないため）。
  // - オブジェクトは凍結（Object.freeze）されていて拡張機能側から書き換えられない。
  // - throws=true のケースでは、コールバックが例外を投げても runAgent() 自体は失敗しないこと。
  // 【補足】it.each([false, true]) は引数の各値で同じテストを繰り返す（JUnit の @ParameterizedTest に相当）。
  // テスト名の %s にその値が入る。
  it.each([false, true])(
    'delivers only selected subagent completion facts and ignores callback failure (%s)',
    async (throws) => {
      vi.mocked(runSubagent).mockResolvedValueOnce({
        textContent: 'done',
        credits: 0,
        totalUsage: { input_tokens: 0, output_tokens: 0 },
        messages: [
          {
            type: 'assistant',
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: 'done' }],
            },
          },
        ],
        terminal: { reason: 'end_turn', numTurns: 0 },
      } as never);
      const onExtensionResult = vi.fn(
        (
          _record: Readonly<
            Partial<
              import('../extensions/extension-features.js').ExtensionExecutionRawRecord
            >
          >,
        ) => {
          if (throws) throw new Error('observer failed');
        },
      );
      await runAgent({
        definition: { ...createDefinition(), metadata: { source: 'user' } },
        context: createContext(false),
        agentArgs: { query: 'private prompt' },
        tracker: {
          recentActivity: [],
          makeProgress: vi.fn(),
          handleQueryEvent: vi.fn(),
        } as never,
        signal: new AbortController().signal,
        taskId: 'facts-task',
        agentId: 'facts-agent',
        outputPath: '',
        description: 'inspect',
        isForkPath: false,
        onExtensionResult,
      });
      expect(onExtensionResult).toHaveBeenCalledTimes(1);
      const facts = onExtensionResult.mock.calls[0][0];
      expect(facts).toMatchObject({
        taskId: 'facts-task',
        agentId: 'facts-agent',
        subagentCredits: 0,
        subagentType: 'explore',
        agentSource: 'user',
        subagentLoopIterationCount: 0,
        subagentStatus: 'success',
        errorCode: '',
        subagentErrorType: '',
      });
      expect(Object.keys(facts)).toHaveLength(10);
      expect(Object.isFrozen(facts)).toBe(true);
    },
  );
  // 【補足】各テストの前準備:
  //   1. 一時ディレクトリを設定ホーム（~/.qwen 相当）として使い、本物のホームディレクトリを汚さない
  //   2. 全モックの呼び出し履歴をクリアし、git/worktree 系のモックに「非 worktree・変更なし・削除成功」の既定値を設定
  //   3. 前のテストで溜まった SDK イベントを drainSubagentSdkEvents で捨てる
  //   4. fork パス用の runForkedAgent() は 'done' を返す既定値にする
  // afterEach で設定ホームの上書き解除・一時ディレクトリ削除・vi.stubEnv で差し替えた環境変数の復元を行う。
  let configHome: string;
  beforeEach(() => {
    configHome = mkdtempSync(join(tmpdir(), 'run-agent-config-'));
    setConfigHomeDirOverride(configHome);
    vi.clearAllMocks();
    vi.mocked(resolveGitRepositoryLayout).mockResolvedValue({
      worktreeRoot: '/project',
      gitDir: '/project/.git',
      commonDir: '/project/.git',
      isWorktree: false,
    });
    vi.mocked(readGitHead).mockResolvedValue(null);
    worktreeServiceMocks.cleanupStaleAgentWorktrees.mockResolvedValue(0);
    worktreeServiceMocks.hasWorktreeChanges.mockResolvedValue(false);
    worktreeServiceMocks.findProjectRootForWorktree.mockResolvedValue(
      '/project',
    );
    worktreeServiceMocks.removeAgentWorktree.mockResolvedValue(true);
    drainSubagentSdkEvents('session-1', () => true);
    mockRunForkedAgent.mockResolvedValue({
      textContent: 'done',
      messages: [
        {
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'done' }],
          },
        },
      ],
      totalUsage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    });
  });

  afterEach(() => {
    setConfigHomeDirOverride(undefined);
    rmSync(configHome, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  // 【補足】ここから resolveAgentModel()（モデル決定）のテスト群。優先順位は
  // 「pinToParentModel → 環境変数 ENV_SUBAGENT_MODEL → 呼び出し時指定 → 定義の model → 親モデル」。
  // 環境変数（プロセス全体の設定）は、Agent ツール呼び出し時の個別指定よりも優先されること。
  it('gives the process-wide subagent model precedence over an invocation override', async () => {
    const context = createContext();
    vi.stubEnv(ENV_SUBAGENT_MODEL, 'environment-model');

    expect(
      await resolveAgentModel(context, createDefinition(), 'invocation-model'),
    ).toBe('environment-model');
  });

  // 【補足】定義が 'inherit' のとき、CLI 起動時の基本モデル（'ultimate'）ではなく、
  // この Agent ツール呼び出しを発生させた親リクエストのモデル（第 4 引数 parentModel='auto'）を引き継ぐこと。
  // 直近スナップショット（'previous-request-model'）よりも parentModel が優先される点も確認している。
  // 【補足】Object.defineProperty は、型上オプショナルなメソッド getCacheSafeQuerySnapshot を後付けするために使っている。
  it('inherits the triggering parent request model instead of the CLI base model', async () => {
    const context = createContext();
    vi.mocked(context.config.getModel).mockReturnValue('ultimate');
    vi.mocked(context.config.getActiveModel).mockReturnValue('ultimate');
    Object.defineProperty(context, 'getCacheSafeQuerySnapshot', {
      value: vi.fn(() => ({ model: 'previous-request-model' })),
      configurable: true,
    });

    expect(
      await resolveAgentModel(context, createDefinition(), undefined, 'auto'),
    ).toBe('auto');
  });

  // 【補足】parentModel が渡されない場合は、親の直近クエリのスナップショットのモデル（'auto'）にフォールバックすること。
  it('falls back to the parent query snapshot when no tool model is available', async () => {
    const context = createContext();
    vi.mocked(context.config.getModel).mockReturnValue('ultimate');
    vi.mocked(context.config.getActiveModel).mockReturnValue('ultimate');
    Object.defineProperty(context, 'getCacheSafeQuerySnapshot', {
      value: vi.fn(() => ({ model: 'auto' })),
      configurable: true,
    });

    expect(await resolveAgentModel(context, createDefinition())).toBe('auto');
  });

  // 【補足】エージェント定義で明示したモデルは、親から引き継ぐモデルより優先されること。
  it('keeps an explicit agent model ahead of the inherited parent model', async () => {
    const context = createContext();
    const definition = createDefinition();
    definition.modelConfig.model = 'agent-model';

    expect(
      await resolveAgentModel(context, definition, undefined, 'auto'),
    ).toBe('agent-model');
  });

  // 【補足】モデルを表示名（'GLM-5.3'。環境変数では小文字 'glm-5.3'）で指定しても、定義・呼び出し時・環境変数の
  // どの経路でも、カタログ上の正式なキー（'gm51model'）に変換されること。
  // 変換しないと、プロバイダーへ存在しないモデル名を送ってしまう。
  // 【補足】`as const` は配列をリテラル型のタプルにし、source の型を 'definition' | 'invocation' | 'environment' に絞る。
  it.each(['definition', 'invocation', 'environment'] as const)(
    'resolves the %s display name to its catalog key before running',
    async (source) => {
      const context = createContext();
      const manager = context.config.getModelProviderManager();
      const model = {
        ...(await manager.getModel('gm51model'))!,
        displayName: 'GLM-5.3',
      };
      vi.spyOn(manager, 'getModel').mockImplementation(async (key) =>
        key === model.key ? model : undefined,
      );
      vi.spyOn(manager, 'listModels').mockResolvedValue([model]);
      const definition = createDefinition();
      if (source === 'definition') definition.modelConfig.model = 'GLM-5.3';
      if (source === 'environment') vi.stubEnv(ENV_SUBAGENT_MODEL, 'glm-5.3');

      expect(
        await resolveAgentModel(
          context,
          definition,
          source === 'invocation' ? 'GLM-5.3' : undefined,
          'active-model',
        ),
      ).toBe('gm51model');
    },
  );

  // 【補足】カタログに無いモデルを明示指定した場合、黙って親モデルに置き換えず、指定値のまま返すこと
  // （その後の実行時にエラーとして表面化させ、ユーザーが設定ミスに気付けるようにするため）。
  it('does not silently replace an unknown explicit model with the parent model', async () => {
    const context = createContext();
    const manager = context.config.getModelProviderManager();
    const parent = (await manager.getModel('active-model'))!;
    vi.spyOn(manager, 'getModel').mockImplementation(async (key) =>
      key === parent.key ? parent : undefined,
    );
    vi.spyOn(manager, 'listModels').mockResolvedValue([parent]);
    const definition = createDefinition();
    definition.modelConfig.model = 'missing-model';

    expect(await resolveAgentModel(context, definition)).toBe('missing-model');
  });

  // 【補足】指定文字列が「あるモデルの ID」と「別モデルの表示名」の両方に一致する場合、ID の一致を優先すること。
  // listModels() の結果だけで解決でき、個別の getModel() 問い合わせは発生しないことも確認する。
  it('prefers an existing model ID over another model with that display name', async () => {
    const context = createContext();
    const manager = context.config.getModelProviderManager();
    const model = (await manager.getModel('gm51model'))!;
    const getModel = vi.spyOn(manager, 'getModel');
    const listModels = vi
      .spyOn(manager, 'listModels')
      .mockResolvedValue([
        model,
        { ...model, key: 'another-model', displayName: 'gm51model' },
      ]);
    const definition = createDefinition();
    definition.modelConfig.model = 'gm51model';

    expect(await resolveAgentModel(context, definition)).toBe('gm51model');
    expect(listModels).toHaveBeenCalledOnce();
    expect(getModel).not.toHaveBeenCalled();
  });

  // 【補足】同じ表示名を持つモデルが 2 つある場合は、どちらかを勝手に選ばず 'ambiguous' エラーにすること。
  // 「even without effort」は、推論強度（reasoning effort）の指定が無い呼び出しでも同様に拒否する、という意味。
  it('rejects an ambiguous display name at execution even without effort', async () => {
    const context = createContext();
    const manager = context.config.getModelProviderManager();
    const model = (await manager.getModel('first'))!;
    vi.spyOn(manager, 'getModel').mockResolvedValue(undefined);
    vi.spyOn(manager, 'listModels').mockResolvedValue([
      { ...model, key: 'first', displayName: 'Shared Name' },
      { ...model, key: 'second', displayName: 'Shared Name' },
    ]);
    const definition = createDefinition();
    definition.modelConfig.model = 'Shared Name';

    await expect(resolveAgentModel(context, definition)).rejects.toThrow(
      'ambiguous',
    );
  });

  // 【補足】大文字小文字だけが違う ID（'Target' と 'TARGET'）が並存するとき、小文字の 'target' 指定は
  // どちらとも完全一致しないため曖昧として拒否すること。大文字小文字を無視した緩い getModel() 検索に
  // 進む前に止める（getModel が呼ばれないこと）のがポイント。3 つの指定経路すべてで確認する。
  it.each(['definition', 'invocation', 'environment'] as const)(
    'rejects an ambiguous model ID from the %s before a loose key lookup',
    async (source) => {
      const context = createContext();
      const manager = context.config.getModelProviderManager();
      const base = (await manager.getModel('Target'))!;
      const models = [base, { ...base, key: 'TARGET' }];
      const getModel = vi.spyOn(manager, 'getModel').mockResolvedValue(base);
      vi.spyOn(manager, 'listModels').mockResolvedValue(models);
      const definition = createDefinition();
      if (source === 'definition') definition.modelConfig.model = 'target';
      if (source === 'environment') vi.stubEnv(ENV_SUBAGENT_MODEL, 'target');

      await expect(
        resolveAgentModel(
          context,
          definition,
          source === 'invocation' ? 'target' : undefined,
        ),
      ).rejects.toThrow('ambiguous');
      expect(getModel).not.toHaveBeenCalled();
    },
  );

  // 【補足】上のテストの対になるケース。ID と完全一致（大文字小文字も同じ）する指定なら、曖昧扱いせずそのまま採用すること。
  it.each(['Target', 'TARGET'])(
    'keeps exact model ID %s authoritative when IDs differ only by case',
    async (key) => {
      const context = createContext();
      const manager = context.config.getModelProviderManager();
      const base = (await manager.getModel('Target'))!;
      const getModel = vi.spyOn(manager, 'getModel').mockResolvedValue(base);
      vi.spyOn(manager, 'listModels').mockResolvedValue([
        base,
        { ...base, key: 'TARGET' },
      ]);
      const definition = createDefinition();
      definition.modelConfig.model = key;

      expect(await resolveAgentModel(context, definition)).toBe(key);
      expect(getModel).not.toHaveBeenCalled();
    },
  );

  // 【補足】一覧（listModels）に載らない補助用モデル（'lite' など）も、getModel(key) による直接検索で解決できること。
  it('preserves an unlisted utility model through provider key lookup', async () => {
    const context = createContext();
    const manager = context.config.getModelProviderManager();
    const model = (await manager.getModel('lite'))!;
    const getModel = vi.spyOn(manager, 'getModel').mockResolvedValue(model);
    vi.spyOn(manager, 'listModels').mockResolvedValue([]);
    const definition = createDefinition();
    definition.modelConfig.model = 'lite';

    expect(await resolveAgentModel(context, definition)).toBe('lite');
    expect(getModel).toHaveBeenCalledExactlyOnceWith('lite');
  });

  // 【補足】再開（resume）されたエージェントは保存済みのモデル（第 3 引数 'auto'）を使い続け、
  // その後に親が別モデル（'ultimate'）へ切り替えていても影響を受けないこと。
  it('keeps a restored agent on its saved model after the parent switches', async () => {
    const context = createContext();

    expect(
      await resolveAgentModel(context, createDefinition(), 'auto', 'ultimate'),
    ).toBe('auto');
  });

  // 【補足】ここから runAgent() 本体のテスト。
  // worktree 作成に失敗したとき:
  //   1. 元のエラーオブジェクトがそのまま reject される（ラップして情報を失わない）
  //   2. 起動ログ startup.start → startup.failed（所要時間付き）が出て、startup.finish は出ない
  //   3. 失敗ログはタスクレコード完了（completeAgentTaskRecord）より前に出る（invocationCallOrder で呼び出し順を比較）
  //   4. サブエージェント本体（runSubagent）は呼ばれない
  it('logs worktree startup failure before task persistence and preserves the error', async () => {
    const error = new Error('worktree creation failed');
    worktreeServiceMocks.createAgentWorktree.mockRejectedValueOnce(error);
    const logs = vi.spyOn(runLogger, 'log');
    const warn = vi.spyOn(runLogger, 'warn');
    try {
      await expect(
        runAgent({
          definition: { ...createDefinition(), isolation: 'worktree' },
          context: createContext(),
          agentArgs: { query: 'inspect files' },
          tracker: {
            recentActivity: [],
            makeProgress: vi.fn(),
            handleQueryEvent: vi.fn(),
          } as never,
          signal: new AbortController().signal,
          taskId: 'task-worktree',
          agentId: 'agent-00000001',
          outputPath: '/tmp/out',
          description: 'inspect files',
          isForkPath: false,
        }),
      ).rejects.toBe(error);
      const identity =
        'agentId=agent-00000001 taskId=task-worktree sessionId=session-1 stage=worktree';
      expect(logs).toHaveBeenCalledWith(
        `[SubagentRun] startup.start ${identity}`,
      );
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(
          new RegExp(
            `^\\[SubagentRun\\] startup.failed ${identity} durationMs=\\d+$`,
          ),
        ),
      );
      expect(logs).not.toHaveBeenCalledWith(
        expect.stringContaining(`[SubagentRun] startup.finish ${identity}`),
      );
      expect(warn.mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(completeAgentTaskRecord).mock.invocationCallOrder[0],
      );
      expect(runSubagent).not.toHaveBeenCalled();
    } finally {
      logs.mockRestore();
      warn.mockRestore();
    }
  });

  // 【補足】親自身が worktree（'/project/parent-worktree'）内で動いている場合の worktree 隔離:
  //   - 子の worktree はプロジェクトルート '/project' に作るが、基点は親チェックアウトの HEAD（fromCwd で親の場所を渡す）
  //   - トランスクリプトには子 worktree のブランチ名が記録される
  //   - 削除時は作成時の HEAD（baseSha）を渡し、それ以降の変更有無を判定させる
  //   - 削除に失敗した（removeAgentWorktree が false）場合、worktree は残り、そのパスを結果に含めて利用者へ知らせる
  it('uses the parent checkout HEAD and preserves a worktree when cleanup fails', async () => {
    const context = createContext();
    vi.mocked(context.config.getProjectRoot).mockReturnValue(
      '/project/parent-worktree',
    );
    vi.mocked(context.config.getWorktreeCreationSettings).mockReturnValue({
      baseRef: 'head',
    });
    worktreeServiceMocks.findProjectRootForWorktree.mockResolvedValue(
      '/project',
    );
    worktreeServiceMocks.createAgentWorktree.mockResolvedValue({
      worktreePath: '/project/.qwen/worktrees/agent-explore-00000001',
      worktreeBranch: 'worktree-agent-explore-00000001',
      headCommit: 'parent-head',
      gitRoot: '/project',
      existed: false,
    });
    worktreeServiceMocks.removeAgentWorktree.mockResolvedValue(false);
    vi.mocked(runSubagent).mockResolvedValueOnce({
      textContent: 'done',
      messages: [],
      totalUsage: undefined,
      terminal: { reason: 'end_turn' },
    } as never);

    const definition = createDefinition();
    definition.isolation = 'worktree';
    const result = await runWithCwdOverride('/project/parent-worktree', () =>
      runAgent({
        definition,
        context,
        agentArgs: { query: 'inspect files' },
        tracker: {
          recentActivity: [],
          makeProgress: vi.fn(() => 'progress'),
          handleQueryEvent: vi.fn(),
        } as never,
        signal: new AbortController().signal,
        taskId: 'task-worktree',
        agentId: 'agent-00000001',
        outputPath: '/tmp/out',
        description: 'inspect files',
        isForkPath: false,
      }),
    );

    expect(readGitHead).not.toHaveBeenCalled();
    expect(createSubagentTranscriptRecorder).toHaveBeenCalledWith(
      expect.anything(),
      'agent-00000001',
      'task-worktree',
      expect.any(Function),
      expect.objectContaining({ gitBranch: 'worktree-agent-explore-00000001' }),
    );
    expect(worktreeServiceMocks.createAgentWorktree).toHaveBeenCalledWith(
      'agent-explore-00000001',
      '/project',
      {
        baseRef: 'head',
        fromCwd: '/project/parent-worktree',
      },
    );
    expect(worktreeServiceMocks.removeAgentWorktree).toHaveBeenCalledWith(
      '/project/.qwen/worktrees/agent-explore-00000001',
      'worktree-agent-explore-00000001',
      '/project',
      { baseSha: 'parent-head' },
    );
    expect(result.worktreePath).toBe(
      '/project/.qwen/worktrees/agent-explore-00000001',
    );
    expect(result.toolResult.data).toMatchObject({
      worktreePath: '/project/.qwen/worktrees/agent-explore-00000001',
    });
  });

  // 【補足】ユーザー定義のフック（WorktreeCreate / WorktreeRemove）で worktree を作成・削除する構成での安全性テスト。
  // 削除フックを呼んでよいのは「誰にも所有されておらず、予約もされず、変更も無い」場合だけ:
  //   - create-owned: 作成フックが返したパスが既に別セッションの所有 → 起動自体を ownership エラーで中止
  //   - cleanup-owned: 実行中に別セッションがその worktree を所有した → 削除せず残す
  //   - cleanup-reserved: 実行中に作成予約（切り替え処理中）が入った → 削除せず残す
  //   - cleanup-changed: 最初の確認では変更なし、ロック取得後の最終確認で変更あり → 削除せず残す
  //   - cleanup-unowned: 上記どれにも当たらない → 削除フックを呼び、結果の worktreePath は undefined
  // これが無いと、他セッションが使用中の作業ツリーやユーザーの未保存変更を消してしまう恐れがある。
  it.each([
    'create-owned',
    'cleanup-owned',
    'cleanup-reserved',
    'cleanup-changed',
    'cleanup-unowned',
  ] as const)(
    'preserves unsafe agent hook cleanup targets: %s',
    async (scenario) => {
      const context = createContext();
      const target = join(realpathSync(configHome), 'hook-checkout');
      mkdirSync(target);
      const reservations: WorktreeCreationReservation[] = [];
      const removeHook = vi.fn(async () => ({
        success: true,
        successfulHookCount: 1,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      }));
      const hookSystem = {
        getRegistry: () => ({
          getHooksForEvent: (event: string) =>
            event === 'WorktreeRemove' ||
            (event === 'WorktreeCreate' && scenario === 'create-owned')
              ? [{}]
              : [],
        }),
        fireWorktreeCreateEvent: async () => ({
          success: true,
          successfulHookCount: 1,
          allOutputs: [{ hookSpecificOutput: { worktreePath: target } }],
          errors: [],
          totalDuration: 0,
        }),
        fireWorktreeRemoveEvent: removeHook,
        fireSubagentStartEvent: async () => undefined,
      };
      vi.mocked(context.config.getHookSystem).mockReturnValue(
        hookSystem as never,
      );
      vi.mocked(context.config.getProjectRoot).mockReturnValue(configHome);
      worktreeServiceMocks.createAgentWorktree.mockResolvedValue({
        worktreePath: target,
        headCommit: 'base',
        gitRoot: configHome,
      });
      if (scenario === 'cleanup-changed') {
        // 外层初检后出现新改动，最终持锁检查必须拒绝调用删除 Hook。
        // （訳）外側の初回チェックの後に新しい変更が発生した場合、ロックを保持した最終チェックで削除フックの呼び出しを拒否しなければならない。
        // 【補足】hasWorktreeChanges の 1 回目だけ false、2 回目以降は true を返すことでこの競合状態を再現している。
        worktreeServiceMocks.hasWorktreeChanges
          .mockResolvedValueOnce(false)
          .mockResolvedValue(true);
      }
      if (scenario === 'create-owned') {
        expect(
          await claimWorktreeOwnership(target, 'owner-session', configHome),
        ).toBe('owned');
      }
      vi.mocked(runSubagent)
        .mockReset()
        .mockImplementationOnce(async () => {
          // 模拟 Agent 执行期间，目标被会话认领或进入切换事务。
          // （訳）Agent の実行中に、対象 worktree が別セッションに所有（claim）されるか、切り替えトランザクションに入る状況を模擬する。
          if (scenario === 'cleanup-owned') {
            expect(
              await claimWorktreeOwnership(target, 'owner-session', configHome),
            ).toBe('owned');
          } else if (scenario === 'cleanup-reserved') {
            await addWorktreeReservation(reservations, target);
          }
          return {
            textContent: 'done',
            messages: [],
            terminal: { reason: 'end_turn' },
          } as never;
        });
      const definition = {
        ...createDefinition(),
        isolation: 'worktree' as const,
      };
      const invocation = runAgent({
        definition,
        context,
        agentArgs: { query: 'inspect files' },
        tracker: {
          recentActivity: [],
          makeProgress: vi.fn(),
          handleQueryEvent: vi.fn(),
        } as never,
        signal: new AbortController().signal,
        taskId: 'task-hook-worktree',
        agentId: 'agent-00000001',
        outputPath: '/tmp/out',
        description: 'inspect files',
        isForkPath: false,
      });
      try {
        if (scenario === 'create-owned') {
          await expect(invocation).rejects.toThrow(/ownership/i);
          expect(runSubagent).not.toHaveBeenCalled();
        } else {
          const result = await invocation;
          expect(result.worktreePath).toBe(
            scenario === 'cleanup-unowned' ? undefined : target,
          );
        }
        if (scenario === 'cleanup-unowned') {
          expect(removeHook).toHaveBeenCalledWith(target);
        } else {
          expect(removeHook).not.toHaveBeenCalled();
        }
        if (scenario.endsWith('-owned')) {
          expect(await readWorktreeOwnerState(target)).toMatchObject({
            ownerSessionId: 'owner-session',
          });
        }
      } finally {
        await Promise.all(
          reservations.map((reservation) => reservation.release()),
        );
      }
    },
  );

  // 【補足】SubagentStart フックは、呼び出し時に渡した customContext（テナント情報など任意のキー/値）が
  // 有効な文脈の中で実行され、フック側から getCustomContextFromContext() で読めること。
  // 読める値は凍結済みのスナップショットで、フックから書き換えられない。
  it('runs SubagentStart hooks inside the subagent customContext snapshot', async () => {
    let observed: Readonly<Record<string, string>> | undefined;
    const context = createContext();
    vi.mocked(context.config.getHookSystem).mockReturnValue({
      fireSubagentStartEvent: vi.fn(async () => {
        observed = getCustomContextFromContext();
        return undefined;
      }),
    } as never);
    vi.mocked(runSubagent).mockResolvedValueOnce({
      textContent: 'done',
      messages: [],
      totalUsage: undefined,
      terminal: { reason: 'end_turn' },
    } as never);

    await runAgent({
      definition: createDefinition(),
      context,
      agentArgs: { query: 'inspect files' },
      tracker: {
        recentActivity: [],
        makeProgress: vi.fn(() => 'progress'),
        handleQueryEvent: vi.fn(),
      } as never,
      signal: new AbortController().signal,
      taskId: 'task-1',
      agentId: 'agent-1',
      outputPath: '',
      description: 'inspect files',
      isForkPath: false,
      customContext: { tenant: 'hook' },
    });

    expect(observed).toEqual({ tenant: 'hook' });
    expect(Object.isFrozen(observed)).toBe(true);
  });

  // 【補足】定義で maxTurns（最大ターン数＝LLM 往復回数の上限）を省略した場合、既定の 150 が runSubagent() に渡ること。
  // customContext もそのまま runSubagent() へ転送されることを併せて確認する。
  it('defaults local subagents to 150 turns when maxTurns is omitted', async () => {
    vi.mocked(runSubagent).mockResolvedValueOnce({
      textContent: 'done',
      messages: [],
      totalUsage: undefined,
      terminal: { reason: 'end_turn' },
    } as never);
    const definition = createDefinition();
    definition.runConfig = { maxTimeMinutes: 1 };

    await runAgent({
      definition,
      context: createContext(false),
      agentArgs: { query: 'inspect files' },
      tracker: {
        recentActivity: [],
        makeProgress: vi.fn(() => 'progress'),
        handleQueryEvent: vi.fn(),
      } as never,
      signal: new AbortController().signal,
      taskId: 'task-1',
      agentId: 'agent-1',
      outputPath: '',
      description: 'inspect files',
      isForkPath: false,
      customContext: { tenant: 'pds' },
    });

    expect(runSubagent).toHaveBeenCalledWith(
      expect.objectContaining({
        maxTurns: 150,
        customContext: { tenant: 'pds' },
      }),
    );
  });

  // 【補足】定義で maxTurns を明示した場合（createDefinition() の 3）は既定値で上書きされないこと。
  it('preserves an explicitly configured local subagent maxTurns', async () => {
    vi.mocked(runSubagent).mockResolvedValueOnce({
      textContent: 'done',
      messages: [],
      totalUsage: undefined,
      terminal: { reason: 'end_turn' },
    } as never);

    await runAgent({
      definition: createDefinition(),
      context: createContext(false),
      agentArgs: { query: 'inspect files' },
      tracker: {
        recentActivity: [],
        makeProgress: vi.fn(() => 'progress'),
        handleQueryEvent: vi.fn(),
      } as never,
      signal: new AbortController().signal,
      taskId: 'task-1',
      agentId: 'agent-1',
      outputPath: '',
      description: 'inspect files',
      isForkPath: false,
    });

    expect(runSubagent).toHaveBeenCalledWith(
      expect.objectContaining({ maxTurns: 3 }),
    );
  });

  // 【補足】runSubagent() が onEvent で流すクエリイベント（request_start / stream_event / assistant_block / API エラー / user）を、
  // 呼び出し元の onQueryEvent コールバックへ 1 件も漏らさず転送し、しかも各イベントごとに
  // 「onQueryEvent → 進捗トラッカー(handleQueryEvent)」の順で処理すること。
  // order 配列に呼び出し順を記録して比較している。`satisfies QueryEvent[]` は「型チェックはするが変数の型は推論結果のまま残す」TS の構文。
  it('forwards every query event before updating the progress tracker', async () => {
    // （テストデータ内の中国語は「正在分析」=分析中、「请求失败」=リクエスト失敗、「继续」=続けて、の意味。非 ASCII 文字でも壊れず転送されることも兼ねる）
    const events = [
      { type: 'request_start' },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: '正在分析' },
        },
      },
      {
        type: 'assistant_block',
        index: 0,
        message: {
          messageId: 'forwarded-message',
          model: 'test-model',
          blocks: [],
        },
      },
      createAssistantAPIErrorMessage({ content: '请求失败' }),
      createUserMessage('继续'),
    ] satisfies QueryEvent[];
    vi.mocked(runSubagent).mockImplementationOnce(async (params) => {
      for (const event of events) params.onEvent?.(event);
      return {
        textContent: '',
        messages: [],
        totalUsage: undefined,
        terminal: { reason: 'end_turn' },
      } as never;
    });
    const order: string[] = [];
    const tracker = {
      recentActivity: [],
      makeProgress: vi.fn(() => 'progress'),
      handleQueryEvent: vi.fn((event: { type: string }) => {
        order.push(`tracker:${event.type}`);
      }),
    };
    const onQueryEvent = vi.fn((event: { type: string }) => {
      order.push(`query:${event.type}`);
    });

    await runAgent({
      definition: createDefinition(),
      context: createContext(false),
      agentArgs: { query: 'inspect files' },
      tracker: tracker as never,
      signal: new AbortController().signal,
      taskId: 'task-1',
      agentId: 'agent-1',
      outputPath: '',
      description: 'inspect files',
      isForkPath: false,
      onQueryEvent,
    });

    expect(onQueryEvent.mock.calls.map(([event]) => event.type)).toEqual(
      events.map((event) => event.type),
    );
    expect(order).toEqual(
      events.flatMap((event) => [
        `query:${event.type}`,
        `tracker:${event.type}`,
      ]),
    );
  });

  // 【補足】タスクレジストリへメッセージを追記する際（appendMessage の第 3 引数）に、
  // 「まだ結果（tool_result）が返っていない tool_use の ID 一覧」がイベントごとに正しく増減すること。
  //   tool-1 の tool_use → ['tool-1']、tool-2 の tool_use → ['tool-1','tool-2']、
  //   tool-1 の tool_result → ['tool-2']、無関係な system イベント → ['tool-2'] のまま。
  // UI はこの一覧で「実行中のツール」を表示する【推測】。
  it('updates unresolved tool IDs incrementally for each transcript event', async () => {
    const appendMessage = vi.fn();
    vi.mocked(runSubagent).mockImplementationOnce(async (params) => {
      params.onEvent?.({
        type: 'assistant',
        uuid: 'assistant-1',
        message: {
          content: [
            { type: 'tool_use', id: 'tool-1', name: 'Read', input: {} },
          ],
        },
      } as never);
      params.onEvent?.({
        type: 'assistant',
        uuid: 'assistant-2',
        message: {
          content: [
            { type: 'tool_use', id: 'tool-2', name: 'Read', input: {} },
          ],
        },
      } as never);
      params.onEvent?.({
        type: 'user',
        uuid: 'user-1',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'tool-1', content: '' },
          ],
        },
      } as never);
      params.onEvent?.({
        type: 'system',
        uuid: 'system-1',
        subtype: 'compact_boundary',
      } as never);
      return {
        textContent: '',
        messages: [],
        totalUsage: undefined,
        terminal: { reason: 'end_turn' },
      } as never;
    });
    const context = {
      ...createContext(false),
      taskRegistry: {
        appendMessage,
        flushMessages: vi.fn(),
      },
    } as unknown as AgentLoopContext;

    await runAgent({
      definition: createDefinition(),
      context,
      agentArgs: { query: 'inspect files' },
      tracker: {
        recentActivity: [],
        toolUseCount: 2,
        makeProgress: vi.fn(() => 'progress'),
        handleQueryEvent: vi.fn(),
      } as never,
      signal: new AbortController().signal,
      taskId: 'task-1',
      agentId: 'agent-1',
      outputPath: '',
      description: 'inspect files',
      isForkPath: false,
    });

    expect(appendMessage.mock.calls.map((call) => call[2])).toEqual([
      ['tool-1'],
      ['tool-1', 'tool-2'],
      ['tool-2'],
      ['tool-2'],
    ]);
  });

  // 【補足】チーム機能のメンバー（in_process_teammate）として動くサブエージェントの場合、
  // タスクのライフサイクルイベント（task_started など）は SDK へ送るが、内部の会話フレーム
  // （user / assistant / stream_event）は SDK イベントとして外へ流さないこと。
  // 流してしまうと SDK 利用者側で親の会話とチームメイトの内部会話が混ざってしまう。
  it('keeps teammate sidechain frames internal while emitting task lifecycle events', async () => {
    vi.mocked(runSubagent).mockImplementationOnce(async (params) => {
      params.onEvent?.({
        type: 'user',
        message: { role: 'user', content: [] },
      } as never);
      params.onEvent?.({
        type: 'assistant',
        message: { role: 'assistant', content: [] },
      } as never);
      params.onEvent?.({
        type: 'stream_event',
        event: { type: 'content_block_delta' },
      } as never);
      return {
        textContent: 'done',
        messages: [],
        totalUsage: undefined,
        terminal: { reason: 'end_turn' },
      } as never;
    });

    await runAgent({
      definition: createDefinition(),
      context: createContext(false),
      agentArgs: { query: 'inspect files' },
      tracker: {
        recentActivity: [],
        makeProgress: vi.fn(() => 'progress'),
        handleQueryEvent: vi.fn(),
      } as never,
      signal: new AbortController().signal,
      taskId: 'task-1',
      taskType: 'in_process_teammate',
      agentId: 'reviewer@session-1',
      invocationName: 'reviewer',
      teamName: 'session-1',
      outputPath: '',
      description: 'inspect files',
      isForkPath: false,
      parentToolUseId: 'toolu-parent-1',
    });

    const events = drainSubagentSdkEvents('session-1', () => true);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'system',
          subtype: 'task_started',
          task_id: 'task-1',
          task_type: 'in_process_teammate',
        }),
      ]),
    );
    expect(
      events.some(
        (event) =>
          event.type === 'user' ||
          event.type === 'assistant' ||
          event.type === 'stream_event',
      ),
    ).toBe(false);
  });

  // 【補足】最大ターン数（既定 150）に達して終了した場合の結果形式:
  //   - terminateReason=MAX_TURNS と terminationDetails.maxTurns=150 が構造化データとして返る
  //   - 親 LLM へ返す llmContent には「Reached the maximum turn limit (150).」と途中結果（Partial result:）が含まれる
  //   - isError は付けない（途中結果は有用なのでエラー扱いにはしない）
  //   - 一方 SDK の task_notification は status: 'failed' として通知される
  // 親 LLM が「続きを依頼する」など次の行動を判断できるようにするのが目的。
  it('returns actionable structured details when a subagent reaches maxTurns', async () => {
    vi.mocked(runSubagent).mockResolvedValueOnce({
      textContent: 'partial result',
      messages: [
        {
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'partial result' }],
          },
        },
      ],
      totalUsage: undefined,
      terminal: { reason: 'max_turns' },
    } as never);
    const definition = createDefinition();
    definition.runConfig = {};
    const tracker = {
      recentActivity: [],
      makeProgress: vi.fn(() => 'progress'),
      handleQueryEvent: vi.fn(),
    };

    const result = await runAgent({
      definition,
      context: createContext(false),
      agentArgs: { query: 'inspect files' },
      tracker: tracker as never,
      signal: new AbortController().signal,
      taskId: 'task-1',
      agentId: 'agent-1',
      outputPath: '',
      description: 'inspect files',
      isForkPath: false,
      parentToolUseId: 'toolu-parent-1',
    });

    expect(result).toMatchObject({
      terminateReason: AgentTerminateMode.MAX_TURNS,
      terminationDetails: { maxTurns: 150 },
      toolResult: {
        llmContent: [
          {
            text: expect.stringContaining(
              'Reached the maximum turn limit (150).',
            ),
          },
        ],
        toolUseResult: {
          terminateReason: AgentTerminateMode.MAX_TURNS,
          terminationDetails: { maxTurns: 150 },
        },
      },
    });
    expect(result.toolResult.isError).toBeUndefined();
    expect(result.toolResult.llmContent).toEqual([
      { text: expect.stringContaining('Partial result:') },
    ]);
    expect(tracker.makeProgress).toHaveBeenCalledWith(
      'completed',
      expect.objectContaining({
        terminateReason: AgentTerminateMode.MAX_TURNS,
        terminationDetails: { maxTurns: 150 },
      }),
    );

    const notification = drainSubagentSdkEvents('session-1', () => true).find(
      (event) =>
        event.type === 'system' && event.subtype === 'task_notification',
    );
    expect(notification).toMatchObject({
      status: 'failed',
      summary: expect.stringContaining('Reached the maximum turn limit (150).'),
    });
  });

  // 【補足】セッション永続化が無効（一時セッション）のときは、メタデータ書き込み・タスクレコード更新/完了を一切行わないこと。
  // getSessionPersistence() の問い合わせが 1 回だけであることも確認する（結果をキャッシュして使い回す）。
  it('does not access task records when session persistence is disabled', async () => {
    vi.mocked(runSubagent).mockResolvedValueOnce({
      textContent: 'done',
      messages: [],
      totalUsage: undefined,
      terminal: { reason: 'end_turn' },
    } as never);

    const context = createContext(false);
    await runAgent({
      definition: createDefinition(),
      context,
      agentArgs: { query: 'inspect files' },
      tracker: {
        recentActivity: [],
        makeProgress: vi.fn(() => 'progress'),
        handleQueryEvent: vi.fn(),
      } as never,
      signal: new AbortController().signal,
      taskId: 'task-1',
      agentId: 'agent-1',
      outputPath: '',
      description: 'inspect files',
      isForkPath: false,
    });

    expect(context.config.getSessionPersistence).toHaveBeenCalledTimes(1);
    expect(writeSubagentMetadata).not.toHaveBeenCalled();
    expect(updateAgentTaskRecord).not.toHaveBeenCalled();
    expect(completeAgentTaskRecord).not.toHaveBeenCalled();
  });

  // 【補足】永続化無効のサブエージェントが例外で失敗した場合も、エラー処理の経路でタスクレコードに触れないこと。
  it('does not access task records after a temporary subagent fails', async () => {
    vi.mocked(runSubagent).mockRejectedValueOnce(new Error('subagent failed'));

    await expect(
      runAgent({
        definition: createDefinition(),
        context: createContext(false),
        agentArgs: { query: 'inspect files' },
        tracker: {
          recentActivity: [],
          makeProgress: vi.fn(() => 'progress'),
          handleQueryEvent: vi.fn(),
        } as never,
        signal: new AbortController().signal,
        taskId: 'task-1',
        agentId: 'agent-1',
        outputPath: '',
        description: 'inspect files',
        isForkPath: false,
      }),
    ).rejects.toThrow('subagent failed');

    expect(updateAgentTaskRecord).not.toHaveBeenCalled();
    expect(completeAgentTaskRecord).not.toHaveBeenCalled();
  });

  // 【補足】サブエージェントのメタデータ（writeSubagentMetadata）に、親側でこのサブエージェントを起動した
  // Agent ツール呼び出しの tool_use ID を toolUseId というキー名で保存すること（parentToolUseId という名前では保存しない）。
  // 後で親の会話のどのツール呼び出しに対応するサイドチェーンかを紐付けるために使う。
  it('writes the parent Agent tool_use id into subagent metadata', async () => {
    const usage = {
      input_tokens: 1,
      output_tokens: 1,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
      service_tier: 'standard',
      cache_creation: {
        ephemeral_1h_input_tokens: 0,
        ephemeral_5m_input_tokens: 0,
      },
      inference_geo: '',
      iterations: [],
      speed: 'standard',
    };
    vi.mocked(runSubagent).mockResolvedValueOnce({
      textContent: 'done',
      messages: [],
      totalUsage: usage,
      terminal: {
        reason: 'end_turn',
        numTurns: 1,
        usage,
        durationMs: 10,
      },
    } as never);

    const tracker = {
      recentActivity: [],
      makeProgress: vi.fn(() => 'progress'),
      handleQueryEvent: vi.fn(),
    };

    await runAgent({
      definition: createDefinition(),
      context: createContext(),
      agentArgs: { query: 'inspect files' },
      tracker: tracker as never,
      signal: new AbortController().signal,
      taskId: 'task-1',
      agentId: 'agent-1',
      outputPath: '/tmp/out',
      description: 'inspect files',
      isForkPath: false,
      parentToolUseId: 'toolu-parent-1',
      updateOutput: vi.fn(),
    });

    expect(writeSubagentMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        getProjectRoot: expect.any(Function),
        getSessionId: expect.any(Function),
      }),
      'agent-1',
      expect.objectContaining({
        toolUseId: 'toolu-parent-1',
      }),
    );
    expect(
      vi.mocked(writeSubagentMetadata).mock.calls[0]?.[2],
    ).not.toHaveProperty('parentToolUseId');
  });

  it.each([
    { persistence: true, pendingLayout: false },
    { persistence: false, pendingLayout: false },
    { persistence: true, pendingLayout: true },
  ])(
    // 【補足】git 情報（リポジトリ構成やブランチ名）の取得が終わらなくても、サブエージェントのクエリ（runSubagent）を先に開始すること。
    // 起動を git の応答待ちでブロックしないための設計。実行終了時には取得処理に AbortSignal で中断を伝え（signal.aborted が true）、
    // その後に遅れて届いた結果は無視する（readGitHead をもう呼ばない、メタデータを余計に書かない）。
    // %j はパラメータをテスト名に JSON で埋め込む vitest の書式。
    // 【補足】resolve 関数を外に取り出しておき、テスト側の好きなタイミングで Promise を完了させる手法（保留中の非同期処理の再現）。
    // `!` は「後で必ず代入される」と TS に伝える definite assignment assertion。
    'starts query while metadata is pending and ignores late results (%j)',
    async ({ persistence, pendingLayout }) => {
      // 【補足】resolve 関数を外に取り出しておき、テスト側の好きなタイミングで Promise を完了させる手法（保留中の非同期処理の再現）。
      // `!` は「後で必ず代入される」と TS に伝える definite assignment assertion。
      let resolveGit!: (value: Awaited<ReturnType<typeof readGitHead>>) => void;
      const pendingGit = new Promise<Awaited<ReturnType<typeof readGitHead>>>(
        (resolve) => {
          resolveGit = resolve;
        },
      );
      let resolveLayout!: (
        value: Awaited<ReturnType<typeof resolveGitRepositoryLayout>>,
      ) => void;
      if (pendingLayout) {
        vi.mocked(resolveGitRepositoryLayout).mockReturnValueOnce(
          new Promise((resolve) => {
            resolveLayout = resolve;
          }),
        );
      } else {
        vi.mocked(readGitHead).mockReturnValueOnce(pendingGit);
      }
      vi.mocked(runSubagent).mockResolvedValueOnce({
        textContent: 'done',
        messages: [],
        totalUsage: { input_tokens: 1, output_tokens: 1 },
        terminal: { reason: 'end_turn' },
      } as never);
      const running = runAgent({
        definition: createDefinition(),
        context: createContext(persistence),
        agentArgs: { query: 'inspect files' },
        tracker: {
          recentActivity: [],
          makeProgress: vi.fn(),
          handleQueryEvent: vi.fn(),
        } as never,
        signal: new AbortController().signal,
        taskId: 'task-1',
        agentId: 'agent-1',
        outputPath: '/tmp/out',
        description: 'inspect files',
        isForkPath: false,
      });
      await vi.waitFor(() => expect(runSubagent).toHaveBeenCalledOnce(), {
        timeout: 1000,
      });
      expect(createSubagentTranscriptRecorder).toHaveBeenCalledTimes(
        persistence ? 1 : 0,
      );
      await running;
      expect(
        vi.mocked(resolveGitRepositoryLayout).mock.calls[0]?.[1]?.signal
          ?.aborted,
      ).toBe(true);
      if (pendingLayout) {
        resolveLayout({
          worktreeRoot: '/project',
          gitDir: '/project/.git',
          commonDir: '/project/.git',
          isWorktree: false,
        });
        await Promise.resolve();
        expect(readGitHead).not.toHaveBeenCalled();
      } else {
        resolveGit({ branch: 'late-branch' });
        await pendingGit;
      }
      await Promise.resolve();
      expect(writeSubagentMetadata).toHaveBeenCalledTimes(persistence ? 1 : 0);
    },
  );

  it.each([false, true])(
    // 【補足】実行中に観測できた git ブランチ名は、2 回目のメタデータ書き込みで gitBranchObservation として追記されること。
    // 1 回目（起動時）の書き込みには含まれず、worktreeBranch（worktree 隔離時のブランチ）とは別項目として扱われる。
    // writeFails=true ではこの追記が失敗しても、タスク結果（GOAL）は変わらないことを確認する（付随情報の失敗で本処理を失敗させない）。
    // 終了後に届いた 'late-branch' は無視される。
    'records branch observations without changing task outcome (write failure=%s)',
    async (writeFails) => {
      let resolveGit!: (value: Awaited<ReturnType<typeof readGitHead>>) => void;
      const pendingGit = new Promise<Awaited<ReturnType<typeof readGitHead>>>(
        (resolve) => {
          resolveGit = resolve;
        },
      );
      vi.mocked(readGitHead).mockReturnValueOnce(pendingGit);
      vi.mocked(runSubagent).mockImplementationOnce(async () => {
        resolveGit({ branch: 'observed-branch' });
        await pendingGit;
        if (writeFails)
          vi.mocked(writeSubagentMetadata).mockRejectedValueOnce(
            new Error('disk unavailable'),
          );
        return {
          textContent: 'done',
          messages: [
            {
              type: 'assistant',
              message: {
                role: 'assistant',
                content: [{ type: 'text', text: 'done' }],
              },
            },
          ],
          totalUsage: { input_tokens: 1, output_tokens: 1 },
          terminal: { reason: 'end_turn' },
        } as never;
      });
      const running = runAgent({
        definition: createDefinition(),
        context: createContext(),
        agentArgs: { query: 'inspect files' },
        tracker: {
          recentActivity: [],
          makeProgress: vi.fn(),
          handleQueryEvent: vi.fn(),
        } as never,
        signal: new AbortController().signal,
        taskId: 'task-1',
        agentId: 'agent-1',
        outputPath: '/tmp/out',
        description: 'inspect files',
        isForkPath: false,
      });
      await vi.waitFor(() => expect(runSubagent).toHaveBeenCalledOnce(), {
        timeout: 1000,
      });
      expect(createSubagentTranscriptRecorder).toHaveBeenCalledOnce();
      expect((await running).terminateReason).toBe(AgentTerminateMode.GOAL);
      expect(vi.mocked(readGitHead).mock.calls[0]?.[1]?.signal?.aborted).toBe(
        true,
      );
      resolveGit({ branch: 'late-branch' });
      await pendingGit;
      await Promise.resolve();
      expect(writeSubagentMetadata).toHaveBeenCalledTimes(2);
      expect(
        vi.mocked(writeSubagentMetadata).mock.calls[0][2],
      ).not.toHaveProperty('gitBranchObservation');
      expect(vi.mocked(writeSubagentMetadata).mock.calls[1][2]).toMatchObject({
        gitBranchObservation: {
          branch: 'observed-branch',
          cwd: expect.any(String),
          observedAt: expect.any(String),
        },
      });
      expect(
        vi.mocked(writeSubagentMetadata).mock.calls[1][2].worktreeBranch,
      ).toBeUndefined();
    },
  );

  // 【補足】git 情報が取得できない（readGitHead が null）環境でもクエリを開始でき、ブランチ名は undefined で記録されること。
  // 加えて起動処理の各段階（transcript_writer → transcript_metadata → task_record → registries → system_prompt → request）
  // について、runLogger に startup.start と startup.finish（durationMs 付き）が順に出力され、最後に startup.ready が出ることを確認する。
  // 起動が遅いときにどの段階で時間がかかったかをログから特定できるようにするための計測。
  it('starts the query with unavailable Git metadata and reports startup stages', async () => {
    const logs = vi.spyOn(runLogger, 'log');
    vi.mocked(runSubagent).mockResolvedValueOnce({
      textContent: 'done',
      messages: [
        {
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'done' }],
          },
        },
      ],
      totalUsage: { input_tokens: 1, output_tokens: 1 },
      terminal: { reason: 'end_turn' },
    } as never);
    try {
      const result = await runAgent({
        definition: createDefinition(),
        context: createContext(),
        agentArgs: { query: 'inspect files' },
        tracker: {
          recentActivity: [],
          makeProgress: vi.fn(),
          handleQueryEvent: vi.fn(),
        } as never,
        signal: new AbortController().signal,
        taskId: 'task-1',
        agentId: 'agent-1',
        outputPath: '/tmp/out',
        description: 'inspect files',
        isForkPath: false,
      });
      expect(result.terminateReason).toBe(AgentTerminateMode.GOAL);
      expect(runSubagent).toHaveBeenCalledOnce();
      expect(readGitHead).toHaveBeenCalledOnce();
      expect(createSubagentTranscriptRecorder).toHaveBeenCalledWith(
        expect.anything(),
        'agent-1',
        'task-1',
        expect.any(Function),
        expect.objectContaining({ gitBranch: undefined }),
      );
      const messages = logs.mock.calls.map(([message]) => String(message));
      for (const stage of [
        'transcript_writer',
        'transcript_metadata',
        'task_record',
        'registries',
        'system_prompt',
        'request',
      ]) {
        const start = messages.findIndex(
          (message) =>
            message.includes('startup.start ') &&
            message.includes(`stage=${stage}`),
        );
        const finish = messages.findIndex(
          (message) =>
            message.includes('startup.finish ') &&
            message.includes(`stage=${stage} `),
        );
        expect(start).toBeGreaterThanOrEqual(0);
        expect(finish).toBeGreaterThan(start);
        expect(messages[finish]).toContain('durationMs=');
      }
      expect(
        messages.some((message) =>
          message.includes('startup.ready agentId=agent-1 taskId=task-1'),
        ),
      ).toBe(true);
    } finally {
      logs.mockRestore();
    }
  });

  // 【補足】メタデータ書き込みが権限エラー（EPERM）で失敗した場合は、トランスクリプト無しで実行を継続すること。
  // 結果の transcriptPath は undefined になり、タスクレジストリの outputPath も undefined に更新される
  // （存在しない出力ファイルを UI が参照しないように）。taskRegistry.update の第 1 引数 'a-agent-1' は agentId から作られるタスク ID【推測】。
  it('continues without a transcript when subagent persistence is denied', async () => {
    const updateTask = vi.fn();
    vi.mocked(writeSubagentMetadata).mockRejectedValueOnce(
      Object.assign(new Error('operation not permitted'), { code: 'EPERM' }),
    );
    vi.mocked(runSubagent).mockResolvedValueOnce({
      textContent: 'done',
      messages: [
        {
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'done' }],
          },
        },
      ],
      totalUsage: { input_tokens: 1, output_tokens: 1 },
      terminal: { reason: 'end_turn' },
    } as never);

    const context = {
      ...createContext(),
      taskRegistry: {
        update: updateTask,
        appendMessage: vi.fn(),
        flushMessages: vi.fn(),
      },
    } as unknown as AgentLoopContext;
    const result = await runAgent({
      definition: createDefinition(),
      context,
      agentArgs: { query: 'inspect files' },
      tracker: {
        recentActivity: [],
        makeProgress: vi.fn(() => 'progress'),
        handleQueryEvent: vi.fn(),
      } as never,
      signal: new AbortController().signal,
      taskId: 'task-1',
      agentId: 'agent-1',
      outputPath: '/tmp/out',
      description: 'inspect files',
      isForkPath: false,
    });

    expect(runSubagent).toHaveBeenCalledOnce();
    expect(result.terminateReason).toBe(AgentTerminateMode.GOAL);
    expect(result.finalResult).toBe('done');
    expect(result.transcriptPath).toBeUndefined();
    expect(updateTask).toHaveBeenCalledWith('a-agent-1', {
      outputPath: undefined,
    });
  });

  // 【補足】一方、権限以外のエラー（EIO: 入出力エラー）は握りつぶさずに例外として呼び出し元へ伝えること。
  // サブエージェントは起動されず、stage=transcript_metadata の startup.failed 警告ログが出る。
  // 権限エラーは「保存先を使えない環境」として許容できるが、EIO はディスク障害などの本当の異常なので隠さない、という区別。
  it('surfaces non-permission transcript failures', async () => {
    const warn = vi.spyOn(runLogger, 'warn');
    vi.mocked(writeSubagentMetadata).mockRejectedValueOnce(
      Object.assign(new Error('input/output error'), { code: 'EIO' }),
    );

    await expect(
      runAgent({
        definition: createDefinition(),
        context: createContext(),
        agentArgs: { query: 'inspect files' },
        tracker: {
          recentActivity: [],
          makeProgress: vi.fn(() => 'progress'),
          handleQueryEvent: vi.fn(),
        } as never,
        signal: new AbortController().signal,
        taskId: 'task-1',
        agentId: 'agent-1',
        outputPath: '/tmp/out',
        description: 'inspect files',
        isForkPath: false,
      }),
    ).rejects.toThrow('input/output error');
    expect(runSubagent).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /startup.failed .*stage=transcript_metadata durationMs=/,
      ),
    );
    warn.mockRestore();
  });

  // 【補足】メタデータが EPERM で失敗してトランスクリプトを閉じる（close）際に、close が EIO で失敗した場合は、
  // EPERM ではなく close の EIO エラーそのものが投げられること（後片付け中の本当の障害を見逃さない）。
  it('surfaces a non-permission close failure after metadata access is denied', async () => {
    const closeError = Object.assign(new Error('input/output error'), {
      code: 'EIO',
    });
    vi.mocked(createSubagentTranscriptRecorder).mockResolvedValueOnce({
      recordSidechainMessages: vi.fn(async () => null),
      close: vi.fn().mockRejectedValue(closeError),
    });
    vi.mocked(writeSubagentMetadata).mockRejectedValueOnce(
      Object.assign(new Error('operation not permitted'), { code: 'EPERM' }),
    );

    await expect(
      runAgent({
        definition: createDefinition(),
        context: createContext(),
        agentArgs: { query: 'inspect files' },
        tracker: {
          recentActivity: [],
          makeProgress: vi.fn(() => 'progress'),
          handleQueryEvent: vi.fn(),
        } as never,
        signal: new AbortController().signal,
        taskId: 'task-1',
        agentId: 'agent-1',
        outputPath: '/tmp/out',
        description: 'inspect files',
        isForkPath: false,
      }),
    ).rejects.toBe(closeError);
    expect(runSubagent).not.toHaveBeenCalled();
  });

  it.each(['same-model', 'different-model', 'no-snapshot'] as const)(
    // 【補足】親が直近のリクエストで使ったモデル選択情報（parentSelection: モデル＋推論強度 reasoningEffort など）は、
    // 子が親と「同じモデル」を使う場合に限って runSubagent() へ渡すこと。
    //   - same-model: 渡す（親と同じ設定で動かせる）
    //   - different-model: 渡さない（別モデルに親の設定を流用すると不整合になる）
    //   - no-snapshot: スナップショットが無いので渡さない
    // 旧来の modelResolution というプロパティ名では渡さないことも確認する。
    'passes the captured parent selection to ordinary subagents only for the same model (%s)',
    async (mode) => {
      vi.mocked(runSubagent).mockResolvedValueOnce({
        textContent: 'done',
        messages: [],
        terminal: { reason: 'end_turn' },
      } as never);
      const parentSelection = testModelResolution('parent-model', {
        reasoningEffort: 'high',
      });
      const context: AgentLoopContext = {
        ...createContext(),
        getCacheSafeQuerySnapshot: () =>
          mode === 'no-snapshot'
            ? null
            : {
                model: 'parent-model',
                modelResolution: parentSelection,
                forkContextMessages: [],
                toolSchemas: [],
              },
      };
      const model = mode === 'different-model' ? 'child-model' : 'parent-model';
      await runAgent({
        definition: createDefinition(),
        context,
        agentArgs: { query: 'inspect files' },
        tracker: {
          recentActivity: [],
          makeProgress: vi.fn(() => 'progress'),
          handleQueryEvent: vi.fn(),
        } as never,
        signal: new AbortController().signal,
        taskId: 'task-parent-selection',
        agentId: 'agent-parent-selection',
        outputPath: '/tmp/out',
        description: 'inspect files',
        isForkPath: false,
        resolvedModel: model,
      });
      expect(runSubagent).toHaveBeenCalledOnce();
      const options = vi.mocked(runSubagent).mock.calls[0]![0];
      expect(options.model).toBe(model);
      expect(options.parentSelection).toBe(
        mode === 'same-model' ? parentSelection : undefined,
      );
      expect(options).not.toHaveProperty('modelResolution');
    },
  );

  // 【補足】呼び出し時の modelOverride（ワークフローで指定されたモデル別名など）は、加工せずそのまま runSubagent() と
  // システムプロンプト構築（buildSubagentSystemPrompt）に渡されること。cwdOverride は添付情報の作業ディレクトリ（attachmentCtx.cwd）になる。
  it('passes modelOverride to runSubagent as-is', async () => {
    vi.mocked(runSubagent).mockResolvedValueOnce({
      textContent: 'done',
      messages: [
        {
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'done' }],
          },
        },
      ],
      totalUsage: undefined,
      terminal: { reason: 'end_turn' },
    } as never);
    const context = createContext();

    await runAgent({
      definition: createDefinition(),
      context,
      agentArgs: { query: 'inspect files' },
      tracker: {
        recentActivity: [],
        makeProgress: vi.fn(() => 'progress'),
        handleQueryEvent: vi.fn(),
      } as never,
      signal: new AbortController().signal,
      taskId: 'task-1',
      agentId: 'agent-1',
      outputPath: '/tmp/out',
      description: 'inspect files',
      isForkPath: false,
      modelOverride: 'workflow-model-alias',
      cwdOverride: '/subagent-workdir',
    });

    expect(runSubagent).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'workflow-model-alias',
        attachmentCtx: expect.objectContaining({ cwd: '/subagent-workdir' }),
      }),
    );
    expect(buildSubagentSystemPrompt).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      context,
      'workflow-model-alias',
    );
  });

  // 【補足】ユーザーからの依頼文（prompt）と、システム側が自動生成する文脈メッセージ（contextMessages）を混ぜないこと。
  // contextMessages は次の 3 件で、すべて isMeta=true（モデルには見せるが UI 上は「ユーザー発言」として扱わない合成メッセージ）:
  //   1. プロジェクトの指示メモリ（AGENTS.md 等由来の 'project instructions'）
  //   2. セッションメモリ（'session instructions'）
  //   3. 作業ディレクトリ <working_directory>/subagent-workdir</working_directory>
  it('keeps the launching task separate from synthetic subagent context', async () => {
    vi.mocked(runSubagent).mockResolvedValueOnce({
      textContent: 'done',
      messages: [],
      totalUsage: undefined,
      terminal: { reason: 'end_turn' },
    } as never);
    const context = createContext(false);
    vi.mocked(context.config.getSystemInstructionMemory).mockReturnValue(
      'project instructions',
    );
    vi.mocked(context.config.getSessionMemory).mockReturnValue(
      'session instructions',
    );

    await runAgent({
      definition: createDefinition(),
      context,
      agentArgs: { query: 'inspect only the requested file' },
      tracker: {
        recentActivity: [],
        makeProgress: vi.fn(() => 'progress'),
        handleQueryEvent: vi.fn(),
      } as never,
      signal: new AbortController().signal,
      taskId: 'task-1',
      agentId: 'agent-1',
      outputPath: '',
      description: 'inspect files',
      isForkPath: false,
      cwdOverride: '/subagent-workdir',
    });

    const call = vi.mocked(runSubagent).mock.calls[0]?.[0];
    expect(call?.prompt).toBe('inspect only the requested file');
    expect(call?.contextMessages).toHaveLength(3);
    expect(
      call?.contextMessages?.map((message) =>
        message.type === 'user' ? message.message.content : undefined,
      ),
    ).toEqual([
      expect.stringContaining('project instructions'),
      'session instructions',
      '<working_directory>/subagent-workdir</working_directory>',
    ]);
    expect(
      call?.contextMessages?.every((message) => message.isMeta === true),
    ).toBe(true);
  });

  // 【補足】指示メモリ（AGENTS.md 等）を省くかどうかは、エージェント名（'Explore' のような予約名）ではなく
  // 定義の omitAgentsMd フラグで判断すること。
  // 'Explore' という名前でもフラグが無ければ 3 件の文脈メッセージが付き、omitAgentsMd: true なら作業ディレクトリの 1 件だけになる。
  // 名前で判定するとユーザーが同名のカスタムエージェントを作ったときに誤動作するため。
  it('omits instruction memory by definition flag rather than reserved agent name', async () => {
    vi.mocked(runSubagent).mockResolvedValue({
      textContent: 'done',
      messages: [],
      totalUsage: undefined,
      terminal: { reason: 'end_turn' },
    } as never);
    const context = createContext(false);
    vi.mocked(context.config.getSystemInstructionMemory).mockReturnValue(
      'project instructions',
    );
    vi.mocked(context.config.getSessionMemory).mockReturnValue(
      'session instructions',
    );
    const common = {
      context,
      agentArgs: { query: 'inspect files' },
      tracker: {
        recentActivity: [],
        makeProgress: vi.fn(() => 'progress'),
        handleQueryEvent: vi.fn(),
      } as never,
      signal: new AbortController().signal,
      taskId: 'task-1',
      agentId: 'agent-1',
      outputPath: '',
      description: 'inspect files',
      isForkPath: false,
      cwdOverride: '/subagent-workdir',
    };

    await runAgent({
      ...common,
      definition: { ...createDefinition(), name: 'Explore' },
    });
    expect(
      vi.mocked(runSubagent).mock.calls[0]?.[0].contextMessages,
    ).toHaveLength(3);

    vi.mocked(runSubagent).mockClear();
    await runAgent({
      ...common,
      taskId: 'task-2',
      agentId: 'agent-2',
      definition: {
        ...createDefinition(),
        name: 'custom-read-only',
        omitAgentsMd: true,
      },
    });
    const contextMessages =
      vi.mocked(runSubagent).mock.calls[0]?.[0].contextMessages;
    expect(contextMessages).toHaveLength(1);
    expect(contextMessages?.[0]).toMatchObject({
      type: 'user',
      isMeta: true,
      message: {
        content: '<working_directory>/subagent-workdir</working_directory>',
      },
    });
  });

  // 【補足】子のツールに Agent ツール（さらにサブエージェントを起動するツール）が含まれていても、
  // runAgent() が子の定義に基づいて「起動を許可するエージェント種別」を上書き設定（setAllowedAgentTypes）しないこと。
  // 呼び出し元側で設定された許可リストをそのまま保つ（子が自分の権限を広げられないようにする）。
  it('keeps the caller Agent allowlist instead of applying the child definition allowlist', async () => {
    const setAllowedAgentTypes = vi.fn();
    vi.mocked(buildSubagentRegistries).mockResolvedValueOnce({
      toolRegistry: {
        getTool: vi.fn(() => ({ setAllowedAgentTypes })),
        dispose: vi.fn(),
        getAllToolNames: vi.fn(() => ['Agent']),
      },
      promptRegistry: {},
      resourceRegistry: {},
    } as never);
    vi.mocked(runSubagent).mockResolvedValueOnce({
      textContent: 'done',
      messages: [],
      totalUsage: undefined,
      terminal: { reason: 'end_turn' },
    } as never);

    await runAgent({
      definition: createDefinition(),
      context: createContext(false),
      agentArgs: { query: 'inspect files' },
      tracker: {
        recentActivity: [],
        makeProgress: vi.fn(() => 'progress'),
        handleQueryEvent: vi.fn(),
      } as never,
      signal: new AbortController().signal,
      taskId: 'task-agent-allowlist',
      agentId: 'agent-allowlist',
      outputPath: '',
      description: 'inspect files',
      isForkPath: false,
    });

    expect(setAllowedAgentTypes).not.toHaveBeenCalled();
  });

  it.each(['pre', 'post'] as const)(
    // 【補足】エージェント定義の skills で事前読み込みするスキル（ここでは 'review'）は、推論開始前に Skill ツール呼び出しとして
    // 実行され、その前後で PreToolUse / PostToolUse フックが走る。そのフックが応答待ちで止まっているときに親が中断（abort）したら、
    //   1. フックには親と同じ AbortSignal が渡されている
    //   2. 中断で runAgent() が速やかに終了する（500ms 以内）
    //   3. 推論（runSubagent）は開始されない
    // ことを検証する。pre/post の両段階で確認する。
    // entered / blocked は「フックに入った」「フックを止めておく」を表す手動制御の Promise。
    'cancels preloaded Skill %s hooks with the parent before starting inference',
    async (stage) => {
      const context = createContext(false);
      const controller = new AbortController();
      let enter!: () => void;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      let receivedSignal: AbortSignal | undefined;
      const waitForCancellation = async (signal?: AbortSignal) => {
        receivedSignal = signal;
        enter();
        if (signal?.aborted) return {};
        signal?.addEventListener('abort', release, { once: true });
        try {
          await blocked;
          return {};
        } finally {
          signal?.removeEventListener('abort', release);
        }
      };
      vi.mocked(prepareSkillBody).mockResolvedValue('review instructions');
      vi.mocked(context.config.getSkillManager).mockReturnValue({
        getSkill: () => ({
          name: 'review',
          description: 'Review changes',
          location: '/skills/review/SKILL.md',
          skillRoot: '/skills/review',
        }),
      } as never);
      vi.mocked(context.config.getHookSystem).mockReturnValue({
        firePreToolUseEvent: async (...args: unknown[]) =>
          stage === 'pre' ? waitForCancellation(args[5] as AbortSignal) : {},
        firePostToolUseEvent: async (...args: unknown[]) =>
          stage === 'post' ? waitForCancellation(args[6] as AbortSignal) : {},
        firePostToolUseFailureEvent: async () => ({}),
        fireSubagentStopEvent: async () => undefined,
        clearSessionHooks: () => {},
      } as never);
      let settled = false;
      const run = runAgent({
        definition: { ...createDefinition(), skills: ['review'] },
        context,
        agentArgs: { query: 'review the change' },
        tracker: {
          recentActivity: [],
          makeProgress: vi.fn(() => 'progress'),
          handleQueryEvent: vi.fn(),
        } as never,
        signal: controller.signal,
        taskId: 'cancel-preload-task',
        agentId: 'cancel-preload-agent',
        outputPath: '',
        description: 'review files',
        isForkPath: false,
      }).then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );

      try {
        await entered;
        controller.abort();
        await vi.waitFor(() => expect(settled).toBe(true), { timeout: 500 });
        expect(receivedSignal).toBe(controller.signal);
        expect(runSubagent).not.toHaveBeenCalled();
        if (stage === 'pre') expect(prepareSkillBody).not.toHaveBeenCalled();
      } finally {
        release();
        await run;
      }
    },
  );

  it.each([false, true])(
    // 【補足】スキル事前読み込み時のフックに渡す「帰属情報（attribution）」の検証。親から渡された parentBusinessInfo の id
    // （'preload-parent'）が businessId として PostToolUse / PostToolUseFailure フックへ渡り、activationSource は 'agent_preload'
    // （エージェント定義による事前読み込み）と記録されること。課金・監査で「どの親の操作が起こしたスキル実行か」を追跡するため。
    //   - 成功時: フックは pre → post の順。スキル本文は <skill-name> タグ付きの isMeta メッセージ 1 件として子へ渡り、
    //     依頼文（prompt）とは別になる。スキルのディレクトリをワークスペースへ追加することはしない。
    //   - 失敗時（failure=true、prepareSkillBody が例外）: pre → failure の順で、failure_stage: 'preparation' が記録され、runAgent() は例外で終わる。
    // args[7] / args[9] などはフック関数の位置引数のインデックス（フック API の引数が多いため位置で取り出している）。
    'runtime hook businessId: preloads skills with the explicit parent attribution failure=%s',
    async (failure) => {
      if (!failure)
        vi.mocked(runSubagent).mockResolvedValueOnce({
          textContent: 'done',
          messages: [],
          totalUsage: undefined,
          terminal: { reason: 'end_turn' },
        } as never);
      if (failure)
        vi.mocked(prepareSkillBody).mockRejectedValueOnce(
          new Error('preload failed'),
        );
      else
        vi.mocked(prepareSkillBody).mockResolvedValueOnce(
          'review instructions',
        );
      const context = createContext(false);
      const skillEvents: Array<{ event: string; context: unknown }> = [];
      const skillAttributions: unknown[] = [];
      vi.mocked(context.config.getHookSystem).mockReturnValue({
        fireSubagentStartEvent: async () => undefined,
        firePreToolUseEvent: async (...args: unknown[]) => {
          skillEvents.push({ event: 'pre', context: args[7] });
          return {};
        },
        firePostToolUseEvent: async (...args: unknown[]) => {
          skillEvents.push({ event: 'post', context: args[9] });
          skillAttributions.push(args[11]);
          return {};
        },
        firePostToolUseFailureEvent: async (...args: unknown[]) => {
          skillEvents.push({ event: 'failure', context: args[9] });
          skillAttributions.push(args[12]);
          return {};
        },
        clearSessionHooks: () => {},
      } as never);
      const workspaceContext = context.config.getWorkspaceContext();
      vi.mocked(context.config.getWorkspaceContext).mockReturnValue(
        workspaceContext,
      );
      vi.mocked(context.config.getSkillManager).mockReturnValue({
        getSkill: vi.fn(() => ({
          name: 'review',
          description: 'Review changes',
          location: '/skills/review/SKILL.md',
          skillRoot: '/skills/review',
        })),
      } as never);
      const definition = {
        ...createDefinition(),
        skills: ['review'],
      };

      const run = runAgent({
        definition,
        context,
        agentArgs: { query: 'review the change' },
        parentBusinessInfo: { id: 'preload-parent' } as never,
        tracker: {
          recentActivity: [],
          makeProgress: vi.fn(() => 'progress'),
          handleQueryEvent: vi.fn(),
        } as never,
        signal: new AbortController().signal,
        taskId: 'task-1',
        agentId: 'agent-1',
        outputPath: '',
        description: 'review files',
        isForkPath: false,
      });

      if (failure) {
        await expect(run).rejects.toThrow('preload failed');
        expect(skillAttributions).toMatchObject([
          {
            businessId: 'preload-parent',
            extensionExecution: { name: 'review' },
            extensionFeatures: {
              activationSource: 'agent_preload',
              success: false,
            },
          },
        ]);
        expect(skillEvents.map((event) => event.event)).toEqual([
          'pre',
          'failure',
        ]);
        expect(skillEvents[1].context).toMatchObject({
          activation_source: 'agent_preload',
          skill_activated: false,
          failure_stage: 'preparation',
        });
        return;
      }
      await run;
      const call = vi.mocked(runSubagent).mock.calls[0]?.[0];
      expect(skillEvents.map((event) => event.event)).toEqual(['pre', 'post']);
      expect(skillAttributions).toMatchObject([
        {
          businessId: 'preload-parent',
          extensionExecution: { name: 'review' },
          extensionFeatures: {
            activationSource: 'agent_preload',
            success: true,
          },
        },
      ]);
      expect(skillEvents[1].context).toMatchObject({
        activation_source: 'agent_preload',
        skill_activated: true,
      });
      expect(call?.prompt).toBe('review the change');
      expect(call?.contextMessages).toHaveLength(1);
      expect(call?.contextMessages?.[0]).toMatchObject({
        type: 'user',
        isMeta: true,
        message: {
          role: 'user',
          content:
            '<skill-name>review</skill-name>\n\nBase directory for this skill: /skills/review\n\nreview instructions',
        },
      });
      expect(workspaceContext.addDirectory).not.toHaveBeenCalled();
      expect(workspaceContext.addReadOnlyPath).not.toHaveBeenCalled();
      expect(prepareSkillBody).toHaveBeenCalledWith(
        context.config,
        expect.objectContaining({ skillRoot: '/skills/review' }),
        'review',
        '/skills/review',
        '',
        expect.any(Function),
        { toolNames: ['Read', 'Bash'] },
      );
      expect(buildSkillPromptContent).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'review',
          skillRoot: '/skills/review',
        }),
        'review instructions',
      );
    },
  );

  it.each([
    { childTools: ['Read'], guideAllowed: true, showsGuide: false },
    { childTools: ['Read', 'Skill'], guideAllowed: true, showsGuide: true },
    { childTools: ['Read', 'Skill'], guideAllowed: false, showsGuide: false },
  ])(
    // 【補足】ワークフロー（スクリプトで定義された手順）をスキルとして事前読み込みする場合の検証。
    // 「workflow-authoring スキルを先に読み込め」という案内文（guideHint）は、
    //   - 子が Skill ツールを持っている（案内に従ってスキルを読み込める）
    //   - かつ、そのスキルがセッションの許可リストで使用可能
    // の両方を満たすときだけ表示すること。従えない案内を出すとモデルが失敗する呼び出しを試みてしまうため。
    // prepareSkillBody には「子が実際に使えるツール名一覧」（toolNames: childTools）が渡ることも確認する。
    // ここでは vi.importActual で本物の prepareSkillBody を使い、実際の案内文生成を通している。
    // $childTools / $guideAllowed はパラメータオブジェクトのプロパティをテスト名に埋め込む vitest の書式。
    'preloaded Workflow respects child tools $childTools and guide eligibility $guideAllowed',
    async ({ childTools, guideAllowed, showsGuide }) => {
      const actual = await vi.importActual<
        typeof import('../skills/inlineSkillActivation.js')
      >('../skills/inlineSkillActivation.js');
      vi.mocked(prepareSkillBody).mockImplementationOnce(
        actual.prepareSkillBody,
      );
      vi.mocked(runSubagent).mockResolvedValueOnce({
        textContent: 'done',
        messages: [],
        totalUsage: undefined,
        terminal: { reason: 'end_turn' },
      } as never);
      const context = createContext(false);
      const manager = new SkillManager();
      Object.assign(context.config, {
        isWorkflowsEnabled: () => true,
        getToolRegistry: () => ({
          getFunctionDeclarations: () => [
            { name: 'Read' },
            { name: 'Workflow' },
            { name: 'Skill' },
          ],
        }),
      });
      vi.mocked(context.config.getSkillManager).mockReturnValue(manager);
      manager.addSkills([
        workflowToSkill(
          {
            name: 'audit',
            description: 'Audit the repository',
            source: 'project',
            scriptPath: '/project/audit.js',
          },
          context.config,
        ),
        {
          name: 'workflow-authoring',
          description: 'Author workflow scripts',
          location: 'bundled',
          skillRoot: '/skills/workflow-authoring',
          body: '',
        },
      ]);
      if (!guideAllowed) manager.setSessionSkillAllowlist(['audit']);
      const definition = { ...createDefinition(), skills: ['audit'] };
      const registries = await buildSubagentRegistries(
        definition,
        context,
        'fixture',
      );
      const childRegistry = registries.toolRegistry;
      vi.mocked(childRegistry.getAllToolNames).mockReturnValue(childTools);
      vi.mocked(buildSubagentRegistries).mockResolvedValueOnce({
        ...registries,
        toolRegistry: childRegistry,
        schedulerContext: { ...context, toolRegistry: childRegistry },
      });

      await runAgent({
        definition,
        context,
        agentArgs: { query: 'audit the repository' },
        tracker: {
          recentActivity: [],
          makeProgress: vi.fn(() => 'progress'),
          handleQueryEvent: vi.fn(),
        } as never,
        signal: new AbortController().signal,
        taskId: 'preload-task',
        agentId: 'preload-agent',
        outputPath: '',
        description: 'audit',
        isForkPath: false,
      });

      const messages =
        vi.mocked(runSubagent).mock.calls[0]?.[0].contextMessages;
      expect(messages).toHaveLength(1);
      const message = messages?.[0];
      expect(message).toMatchObject({ type: 'user', isMeta: true });
      const content =
        message?.type === 'user' ? message.message.content : undefined;
      expect(content).toContain('Run the "audit" workflow.');
      const guideHint =
        'If the user asks you to modify this workflow or write a new script, load the `workflow-authoring` skill first.';
      if (showsGuide) {
        expect(content).toContain(guideHint);
      } else {
        expect(content).not.toContain(guideHint);
      }
      expect(prepareSkillBody).toHaveBeenCalledWith(
        context.config,
        expect.objectContaining({ name: 'audit' }),
        'audit',
        '/project',
        '',
        expect.any(Function),
        { toolNames: childTools },
      );
    },
  );

  // 【補足】スキル本文中のシェル埋め込み（!`printf ...` 形式。読み込み時にコマンドを実行して結果を差し込む機能）は、
  // 子エージェントに課された制約（ここでは Bash を 'git:*' に限定する bashCommandClamp）で権限チェックされること。
  // permissionMode が 'yolo'（全自動許可）でも制約は優先され、'permission denied' で失敗し、推論は開始されない。
  // これが無いと、スキル経由で子の権限制限をすり抜けて任意コマンドを実行できてしまう（セキュリティ上重要）。
  it('checks a preloaded Skill shell against the resolved child constraints before inference', async () => {
    const actual = await vi.importActual<
      typeof import('../skills/inlineSkillActivation.js')
    >('../skills/inlineSkillActivation.js');
    vi.mocked(prepareSkillBody).mockImplementationOnce(actual.prepareSkillBody);
    const context = createContext(false);
    Object.assign(context.config, {
      isWorkflowsEnabled: () => true,
      isSkillShellExecutionDisabled: () => false,
    });
    vi.mocked(context.config.getSkillManager).mockReturnValue({
      getSkill: () => ({
        name: 'review',
        description: 'Review',
        location: '/skills/review/SKILL.md',
        skillRoot: '/skills/review',
        body: 'Result: !`printf should-not-execute`',
        allowedTools: ['Bash'],
      }),
    } as never);
    const permission = createPermissionManager({
      cwd: '/tmp',
      permissionMode: 'yolo',
      checkerDeps: {
        skill: {
          isAllowedForMainSession: () => true,
          isDisabled: () => false,
          hasOnlySafeProperties: () => false,
        },
        mcpCall: { isKnownTool: () => false, parseQualifiedName: () => ({}) },
      },
    });
    const definition = { ...createDefinition(), skills: ['review'] };
    const registries = await buildSubagentRegistries(
      definition,
      context,
      'fixture',
    );
    vi.mocked(buildSubagentRegistries).mockResolvedValueOnce({
      ...registries,
      schedulerContext: {
        ...context,
        toolRegistry: registries.toolRegistry,
        permission: constrainAgentPermissions(permission, [], ['Bash(git:*)']),
      },
    });
    await expect(
      runAgent({
        definition,
        context,
        agentArgs: { query: 'review' },
        tracker: {
          recentActivity: [],
          makeProgress: vi.fn(() => 'progress'),
          handleQueryEvent: vi.fn(),
        } as never,
        signal: new AbortController().signal,
        taskId: 'preload-task',
        agentId: 'preload-agent',
        outputPath: '',
        description: 'review',
        isForkPath: false,
        toolConstraints: { bashCommandClamp: ['Bash(git:*)'] },
      }),
    ).rejects.toThrow('permission denied');
    expect(runSubagent).not.toHaveBeenCalled();
  });

  // 【補足】定義の skills に書かれていても、無効化（disabled: true）されたスキルは事前読み込みしないこと（本文準備も呼ばない）。
  it('does not preload a disabled configured skill', async () => {
    vi.mocked(runSubagent).mockResolvedValueOnce({
      textContent: 'done',
      messages: [],
      totalUsage: undefined,
      terminal: { reason: 'end_turn' },
    } as never);
    const context = createContext(false);
    const blockedSkill = {
      name: 'review',
      description: 'Review changes',
      location: '/skills/review/SKILL.md',
      skillRoot: '/skills/review',
      disabled: true,
    };
    vi.mocked(context.config.getSkillManager).mockReturnValue({
      getSkill: vi.fn(() => blockedSkill),
    } as never);

    await runAgent({
      definition: { ...createDefinition(), skills: ['review'] },
      context,
      agentArgs: { query: 'review the change' },
      tracker: {
        recentActivity: [],
        makeProgress: vi.fn(() => 'progress'),
        handleQueryEvent: vi.fn(),
      } as never,
      signal: new AbortController().signal,
      taskId: 'task-disabled-skill',
      agentId: 'agent-disabled-skill',
      outputPath: '',
      description: 'review files',
      isForkPath: false,
    });

    const call = vi.mocked(runSubagent).mock.calls[0]?.[0];
    expect(call?.contextMessages).toEqual([]);
    expect(prepareSkillBody).not.toHaveBeenCalled();
  });

  // 【補足】結果の集計値の検証: totalTokens は input(10)+output(5)+キャッシュ作成(2)+キャッシュ読込(3)=20、
  // toolCalls はトランスクリプト中の tool_use の数（1）。親への使用量報告や UI 表示に使われる。
  // workflow-agent の internalExecutionOwner など多数の引数を渡しているのは、それらが集計に影響しないことも兼ねて確認するため【推測】。
  it('returns aggregate token and tool call usage from the subagent transcript', async () => {
    const usage = {
      input_tokens: 10,
      output_tokens: 5,
      cache_creation_input_tokens: 2,
      cache_read_input_tokens: 3,
      server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
      service_tier: 'standard',
      cache_creation: {
        ephemeral_1h_input_tokens: 0,
        ephemeral_5m_input_tokens: 0,
      },
      inference_geo: '',
      iterations: [],
      speed: 'standard',
    };
    vi.mocked(runSubagent).mockResolvedValueOnce({
      textContent: 'done',
      messages: [
        {
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'toolu-1',
                name: 'Read',
                input: { file_path: 'package.json' },
              },
            ],
          },
        },
        {
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'done' }],
          },
        },
      ],
      totalUsage: usage,
      modelRequestIds: ['request-subagent-1'],
      credits: 1.25,
      terminal: {
        reason: 'end_turn',
        numTurns: 1,
        usage,
        durationMs: 10,
        requestSetId: 'request-set-child',
      },
    } as never);

    const tracker = {
      recentActivity: [],
      makeProgress: vi.fn(() => 'progress'),
      handleQueryEvent: vi.fn(),
    };

    const result = await runAgent({
      definition: createDefinition(),
      context: createContext(),
      agentArgs: { query: 'inspect files' },
      tracker: tracker as never,
      signal: new AbortController().signal,
      taskId: 'task-1',
      agentId: 'agent-1',
      outputPath: '/tmp/out',
      description: 'inspect files',
      isForkPath: false,
      parentToolUseId: 'toolu-parent-1',
      parentRequestSetId: 'request-set-parent',
      ownerAgentId: 'owner-agent-1',
      runInBackground: false,
      internalExecutionOwner: {
        kind: 'workflow-agent',
        workflowRunId: 'workflow-run-1',
        workflowExecutionId: 'workflow-execution-1',
        workflowAgentIndex: 2,
        workflowPhaseIndex: 1,
        workflowAttempt: 2,
        suppressMainSessionNotification: true,
        disableShellAutoBackground: true,
      },
      updateOutput: vi.fn(),
    });

    expect(result.totalTokens).toBe(20);
    expect(result.toolCalls).toBe(1);
  });

  it.each(
    [
      { markedAsApiError: true, expectedApiError: 'provider unavailable' },
      { markedAsApiError: false, expectedApiError: undefined },
    ].flatMap((testCase) =>
      [false, true].map((isForkPath) => ({ ...testCase, isForkPath })),
    ),
  )(
    // 【補足】サブエージェントがエラー終了（terminal.reason='error'）した場合、その失敗が最後まで正しく伝わることを、
    // 通常パス/fork パス × API エラー印あり/なし の 4 通りで検証する（flatMap で組み合わせを生成）。
    //   1. runAgent() の結果: terminateReason=ERROR、toolResult.isError=true（error フィールドではなく内容としてのエラー）
    //   2. apiError はメッセージに isApiErrorMessage 印があるときだけ設定される（プロバイダー障害と他の失敗を区別するため）
    //   3. 進捗トラッカーへ 'error' 状態が通知される
    //   4. その toolResult を Agent ツールの実行結果として LocalToolCallExecutor（ツール実行基盤）に通すと、
    //      成功フック（PostToolUse）ではなく失敗フック（PostToolUseFailure）が 1 回だけ呼ばれる
    //   5. 最終的に LLM へ返る tool_result は is_error: true で、内容は「Agent did not complete its task (ERROR). ...」になる
    // つまり「runAgent の結果 → ツール実行基盤 → フック → モデルへの投影（projection）」の全経路で失敗が失われないことを確認している。
    'preserves terminal failures through hooks and model projection (API: $markedAsApiError, fork: $isForkPath)',
    async ({ markedAsApiError, expectedApiError, isForkPath }) => {
      const modelContent =
        'Agent did not complete its task (ERROR).\n\nprovider unavailable';
      const usage = {
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
        service_tier: 'standard',
        cache_creation: {
          ephemeral_1h_input_tokens: 0,
          ephemeral_5m_input_tokens: 0,
        },
        inference_geo: '',
        iterations: [],
        speed: 'standard',
      };
      const run = isForkPath ? mockRunForkedAgent : vi.mocked(runSubagent);
      run.mockResolvedValueOnce({
        textContent: 'provider unavailable',
        messages: [
          {
            type: 'assistant',
            isApiErrorMessage: markedAsApiError,
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: 'provider unavailable' }],
            },
          },
        ],
        totalUsage: usage,
        terminal: {
          reason: 'error',
          error: new Error('provider unavailable'),
          numTurns: 1,
          usage,
          durationMs: 10,
        },
      } as never);

      const context = createContext();
      const tracker = {
        recentActivity: [],
        makeProgress: vi.fn(() => 'progress'),
        handleQueryEvent: vi.fn(),
      };
      const result = await runAgent({
        definition: createDefinition(),
        context,
        agentArgs: { query: 'inspect files' },
        tracker: tracker as never,
        signal: new AbortController().signal,
        taskId: 'task-1',
        agentId: 'agent-1',
        outputPath: '/tmp/out',
        description: 'inspect files',
        isForkPath,
      });

      expect(result.terminateReason).toBe(AgentTerminateMode.ERROR);
      expect(result.apiError).toBe(expectedApiError);
      expect(result.toolResult.isError).toBe(true);
      expect(result.toolResult.error).toBeUndefined();
      expect(tracker.makeProgress).toHaveBeenLastCalledWith(
        'error',
        expect.objectContaining({
          result: 'provider unavailable',
          terminateReason: AgentTerminateMode.ERROR,
        }),
      );
      expect(result.toolResult.toolUseResult).toMatchObject({
        state: 'error',
        ...(expectedApiError ? { apiError: expectedApiError } : {}),
      });
      if (!expectedApiError) {
        expect(result.toolResult.toolUseResult).not.toHaveProperty('apiError');
      }

      const failureHook = vi.fn().mockResolvedValue(undefined);
      const successHook = vi.fn();
      Object.assign(context.config, {
        getShellExecutionConfig: () => ({}),
        getFileHistoryManager: () => undefined,
        getHookSystem: () => ({
          firePostToolUseFailureEvent: failureHook,
          firePostToolUseEvent: successHook,
        }),
      });
      const tool = new MockTool({
        name: 'Agent',
        execute: async () => result.toolResult,
      });
      const invocation = tool.build({});
      const request = {
        callId: 'agent-call',
        name: 'Agent',
        args: {},
        prompt_id: 'prompt-1',
      };
      const output = await new LocalToolCallExecutor(context).execute({
        call: {
          status: CoreToolCallStatus.Scheduled,
          request,
          tool,
          invocation,
        },
        signal: new AbortController().signal,
        onUpdateToolCall: vi.fn(),
      });
      expect(output.result.error).toBeUndefined();
      expect(output.result.llmContent).toEqual(result.toolResult.llmContent);
      expect(failureHook).toHaveBeenCalledTimes(1);
      expect(failureHook.mock.calls[0].slice(0, 4)).toEqual([
        'Agent',
        {},
        modelContent,
        'agent-call',
      ]);
      expect(successHook).not.toHaveBeenCalled();
      const completed = convertToolResultToCompletedToolCall(
        {
          request,
          tool,
          invocation,
          result: output.result,
          error: undefined,
          cancelled: false,
          durationMs: 1,
        },
        'root',
        undefined,
      );
      expect(completedToolCallToResult(completed)).toMatchObject({
        content: modelContent,
        is_error: true,
        toolUseResult: { state: 'error', outputPath: '/tmp/out' },
      });
    },
  );

  // 【補足】実行時間の上限（maxTimeMinutes）超過によるタイムアウトの検証。AbortSignal.timeout() を spy で差し替えて
  // 任意のタイミングでタイムアウトを発生させ、runSubagent() が AbortError を投げた場合に、
  // 単なる例外ではなく terminateReason=TIMEOUT の「意味のある失敗」として結果を返すこと（isError と 'Agent timed out.'、
  // 途中出力ファイルの outputPath 付き）、および進捗に 'error' が通知されることを確認する。
  it('marks timeouts as semantic failures and reports error progress', async () => {
    const timeout = new AbortController();
    const timeoutSpy = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(timeout.signal);
    vi.mocked(runSubagent).mockImplementationOnce(async () => {
      timeout.abort();
      throw Object.assign(new Error('timed out'), { name: 'AbortError' });
    });
    const tracker = {
      recentActivity: [],
      makeProgress: vi.fn(() => 'progress'),
      handleQueryEvent: vi.fn(),
    };
    try {
      const result = await runAgent({
        definition: createDefinition(),
        context: createContext(),
        agentArgs: { query: 'inspect files' },
        tracker: tracker as never,
        signal: new AbortController().signal,
        taskId: 'timeout-task',
        agentId: 'timeout-agent',
        outputPath: '/tmp/partial-output',
        description: 'inspect files',
        isForkPath: false,
      });
      expect(result.terminateReason).toBe(AgentTerminateMode.TIMEOUT);
      expect(result.toolResult).toMatchObject({
        isError: true,
        llmContent: [
          {
            text: 'Agent did not complete its task (TIMEOUT).\n\nAgent timed out.',
          },
        ],
        toolUseResult: { state: 'error', outputPath: '/tmp/partial-output' },
      });
      expect(tracker.makeProgress).toHaveBeenLastCalledWith(
        'error',
        expect.objectContaining({
          terminateReason: AgentTerminateMode.TIMEOUT,
        }),
      );
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  // 【補足】エラー終了時でも、それまでにサブエージェントが書いた途中報告（partialReport）を捨てず、
  // 「Error: <エラー内容>」の後ろに続けて親 LLM へ返すこと。途中までの調査結果を親が活用できるようにするため。
  it('includes a terminal error alongside an existing partial report', async () => {
    const partialReport =
      'Found relevant files: src/a.ts. Still need to inspect callers.';
    const errorMessage = 'The usage limit has been reached.';
    vi.mocked(runSubagent).mockResolvedValueOnce({
      messages: [
        {
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: partialReport }],
          },
        },
      ],
      terminal: { reason: 'error', error: new Error(errorMessage) },
    } as never);
    const result = await runAgent({
      definition: createDefinition(),
      context: createContext(),
      agentArgs: { query: 'inspect files' },
      tracker: {
        recentActivity: [],
        makeProgress: vi.fn(() => 'progress'),
        handleQueryEvent: vi.fn(),
      } as never,
      signal: new AbortController().signal,
      taskId: 'partial-task',
      agentId: 'partial-agent',
      outputPath: '/tmp/partial-output',
      description: 'inspect files',
      isForkPath: false,
    });
    expect(result.toolResult).toMatchObject({
      isError: true,
      llmContent: [
        {
          text: `Agent did not complete its task (ERROR).\n\nError: ${errorMessage}\n\n${partialReport}`,
        },
      ],
      toolUseResult: { state: 'error', outputPath: '/tmp/partial-output' },
    });
  });

  it.each([true, false])(
    // 【補足】fork パスのモデル指定の扱い。タスクレジストリに当該エージェント（resolvedModel 付き）が登録済みなら、
    // runForkedAgent() へは model を渡さない（undefined）。未登録なら resolvedModel（'child-model'）を渡す。
    // 【推測】登録済みの場合はフォーク側がレジストリのモデルを参照するため、二重指定を避けている。
    // いずれの場合も parentSelection（親のモデル選択情報）は渡さない。
    'uses the registered fork model without forwarding it (registered=%s)',
    async (registered) => {
      const context = createContext(false);
      if (registered) {
        context.config.taskRegistry = new TaskRegistry();
        context.config.taskRegistry.register({
          id: 'a-agent-1',
          agentId: 'agent-1',
          agentName: 'fork',
          agentType: 'fork',
          resolvedModel: 'child-model',
          type: 'local_agent',
          status: 'running',
          description: 'Fork',
          startTime: 0,
          notified: false,
          executionId: 1,
          completionBehavior: 'silent',
          prompt: 'Inspect',
          isBackgrounded: false,
          taskId: 'task-1',
        });
      }
      await runAgent({
        definition: {
          ...createDefinition(),
          name: 'fork',
          pinToParentModel: true,
        },
        context,
        agentArgs: { query: 'inspect files' },
        tracker: {
          recentActivity: [],
          makeProgress: vi.fn(() => 'progress'),
        } as never,
        signal: new AbortController().signal,
        taskId: 'task-1',
        agentId: 'agent-1',
        outputPath: '/tmp/out',
        description: 'Inspect',
        isForkPath: true,
        resolvedModel: 'child-model',
      });
      expect(mockRunForkedAgent).toHaveBeenCalledOnce();
      expect(
        mockRunForkedAgent.mock.calls[0][0].parentSelection,
      ).toBeUndefined();
      expect(mockRunForkedAgent.mock.calls[0][0].model).toBe(
        registered ? undefined : 'child-model',
      );
    },
  );

  // 【補足】fork は親の会話履歴（forkContextMessages）を文脈として受け取るが、それを子のサイドチェーン・トランスクリプトへ
  // 初期メッセージとして書き込まないこと（initialTranscriptMessages が undefined）。書くと親履歴がファイルに重複保存されてしまう。
  // 併せて fork に渡す各パラメータを確認する:
  //   - prompt は fork 指示用にラップされた文（'wrapped fork directive: ...'）
  //   - maxTurns は fork の既定値 200、agentType は定義名、customContext はそのまま
  //   - attachmentCtx は子用（isMainAgent: false、作業ディレクトリは現在の cwd）
  //   - runWithAgentContext() で「このエージェントの中で実行中」という文脈を設定してから実行する
  it('does not persist parent conversation history into fork sidechain transcripts', async () => {
    const tracker = {
      recentActivity: [],
      makeProgress: vi.fn(() => 'progress'),
    };

    const result = await runAgent({
      definition: createDefinition(),
      context: createContext(),
      agentArgs: { query: 'inspect files' },
      tracker: tracker as never,
      signal: new AbortController().signal,
      taskId: 'task-1',
      agentId: 'agent-1',
      outputPath: '/tmp/out',
      description: 'inspect files',
      isForkPath: true,
      parentToolUseId: 'toolu-parent-1',
      customContext: { tenant: 'pds' },
    });

    expect(mockRunForkedAgent).toHaveBeenCalledTimes(1);
    const params = mockRunForkedAgent.mock.calls[0][0] as Record<
      string,
      unknown
    >;
    expect(params['forkContextMessages']).toBeDefined();
    expect(params['parentSelection']).toBeUndefined();
    expect(params['modelResolution']).toBeUndefined();
    expect(params['generation']).toBeUndefined();
    expect(params['contextWindow']).toBeUndefined();
    expect(params['prompt']).toBe('wrapped fork directive: inspect files');
    expect(params['initialTranscriptMessages']).toBeUndefined();
    expect(params['maxTurns']).toBe(200);
    expect(params['agentType']).toBe('explore');
    expect(params['customContext']).toEqual({ tenant: 'pds' });
    expect(params['attachmentCtx']).toMatchObject({
      agentId: 'agent-1',
      cwd: process.cwd(),
      isMainAgent: false,
      pendingHookOutputs: [],
      pendingHookAttachments: [],
    });
    expect(runWithAgentContext).toHaveBeenCalledWith(
      {
        agentId: 'agent-1',
        agentType: 'explore',
        agentName: 'explore',
        teamName: undefined,
      },
      expect.any(Function),
    );
    expect(result.terminateReason).toBe(AgentTerminateMode.GOAL);
  });

  it.each([true, false])(
    // 【補足】fork はプロンプトキャッシュ（同じ先頭部分を再利用して API コストと遅延を減らす仕組み）を効かせるため、
    // 親の「キャッシュ安全なスナップショット」（getCacheSafeQuerySnapshot。直近リクエスト時点の状態）をそのまま使う必要がある。
    // このテストは以下を検証する:
    //   1. モデル・システムプロンプト・会話文脈・生成パラメータ（temperature 等）・コンテキストウィンドウはスナップショットの値を渡す
    //   2. 環境情報/git 状態の添付（contextAttachmentMessages）も、後から変わった現在値（'/late' や 'later unseen ...'）ではなくスナップショット時点のもの
    //   3. ファイル読み取り状態（fileReadState）は、スナップショット時点で親が見たもの（/tmp/visible.txt）だけを、
    //      コピーして渡す（後で読んだ /tmp/late.txt は含めない。同じオブジェクトを共有しない）
    //   4. 子の Agent ツールには問い合わせ元（query source）として 'fork-query' を設定する
    // hasSnapshotReads=false はスナップショットに読み取り状態・添付が無い古い形式のケース。
    'passes cache-safe model, reads and environment to forks (snapshot has baselines=%s)',
    async (hasSnapshotReads) => {
      const setQuerySource = vi.fn();
      vi.mocked(buildSubagentRegistries).mockResolvedValueOnce({
        toolRegistry: {
          getTool: vi.fn((name: string) =>
            name === 'Agent' ? { setQuerySource } : undefined,
          ),
          dispose: vi.fn(),
          getAllToolNames: vi.fn(() => ['Agent', 'Read']),
        },
        promptRegistry: {},
        resourceRegistry: {},
      } as never);
      const snapshotAttachment = new EnvironmentAttachment({
        type: 'environment',
        snapshot: {
          workingDirectory: '/parent',
          additionalWorkingDirectories: [],
          isWorktree: false,
          isGitRepo: true,
          platform: 'darwin',
          shell: '/bin/zsh',
          osVersion: '24.0.0',
          architecture: 'arm64',
          nodeVersion: 'v22.0.0',
        },
      });
      const snapshotEnvironment = createAttachmentMessage(snapshotAttachment);
      const liveEnvironment = createAttachmentMessage(
        new EnvironmentAttachment({
          type: 'environment',
          snapshot: {
            ...snapshotAttachment.snapshot,
            workingDirectory: '/late',
          },
        }),
      );
      const snapshotGit = createAttachmentMessage(
        new SessionContextAttachment({
          type: 'session_context',
          context: { gitStatus: 'parent Git snapshot' },
          changed: true,
          reason: 'compaction',
        }),
      );
      const liveGit = createAttachmentMessage(
        new SessionContextAttachment({
          type: 'session_context',
          context: { gitStatus: 'later unseen Git snapshot' },
        }),
      );

      const forkContextMessages = [
        ...buildForkContextMessages([snapshotEnvironment, snapshotGit]),
        {
          role: 'user',
          content: [{ type: 'text', text: 'direct caller history' }],
        },
      ];
      const toolSchemas = [{ name: 'DirectCallerTool' }];
      const snapshotReads = createToolFileStateCache();
      snapshotReads.set('/tmp/visible.txt', {
        content: 'visible',
        timestamp: 1,
        offset: 1,
        limit: undefined,
      });
      const liveReads = createToolFileStateCache();
      liveReads.set('/tmp/late.txt', {
        content: 'unseen',
        timestamp: 2,
        offset: 1,
        limit: undefined,
      });
      const context = {
        ...createContext(),
        fileReadState: liveReads,
        getConversationMessages: () => [liveEnvironment, liveGit],
        getCacheSafeQuerySnapshot: vi.fn(() => ({
          fileReadState: hasSnapshotReads ? snapshotReads : undefined,
          systemPrompt: [
            { type: 'text' as const, text: 'stable parent prompt' },
            { type: 'text' as const, text: 'dynamic parent prompt' },
          ],
          forkContextMessages,
          contextAttachmentMessages: hasSnapshotReads
            ? [snapshotEnvironment, snapshotGit]
            : undefined,
          model: 'policy-direct-model',
          modelResolution: testModelResolution('policy-direct-model'),
          toolSchemas,
          generation: { temperature: 0.7, topK: 20 },
          contextWindow: 256_000,
        })),
      } as unknown as AgentLoopContext;

      await runAgent({
        // isForkPath 只会配 FORK_AGENT，而它带 pinToParentModel——复用 parent 的
        // 模型解析结果正是以此为前提。
        // （訳）isForkPath は FORK_AGENT とだけ組み合わされ、FORK_AGENT は pinToParentModel を持つ。親のモデル解決結果を再利用できるのは、まさにこれが前提だからである。
        definition: { ...createDefinition(), pinToParentModel: true },
        context,
        agentArgs: { query: 'inspect files' },
        tracker: {
          recentActivity: [],
          makeProgress: vi.fn(() => 'progress'),
        } as never,
        signal: new AbortController().signal,
        taskId: 'task-1',
        agentId: 'agent-1',
        outputPath: '/tmp/out',
        description: 'inspect files',
        isForkPath: true,
        parentToolUseId: 'toolu-parent-1',
      });

      expect(mockRunForkedAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          model: 'policy-direct-model',
          systemPrompt: [
            { type: 'text', text: 'stable parent prompt' },
            { type: 'text', text: 'dynamic parent prompt' },
          ],
          forkContextMessages,
          contextAttachmentMessages: hasSnapshotReads
            ? [snapshotEnvironment, snapshotGit]
            : undefined,
          generation: { temperature: 0.7, topK: 20 },
          contextWindow: 256_000,
        }),
      );
      const forkParams = mockRunForkedAgent.mock.calls[0][0];
      expect(forkParams.parentSelection).toEqual(
        context.getCacheSafeQuerySnapshot!()!.modelResolution,
      );
      expect(forkParams).not.toHaveProperty('modelResolution');
      const inherited =
        mockRunForkedAgent.mock.calls[0][0].attachmentCtx!.fileReadState;
      expect(inherited.has('/tmp/late.txt')).toBe(false);
      expect(inherited.get('/tmp/visible.txt')?.content).toBe(
        hasSnapshotReads ? 'visible' : undefined,
      );
      expect(inherited).not.toBe(snapshotReads);
      expect(inherited.get('/tmp/visible.txt')).not.toBe(
        snapshotReads.get('/tmp/visible.txt'),
      );
      expect(setQuerySource).toHaveBeenCalledWith('fork-query');
    },
  );

  // 【補足】fork が親と異なるモデル（'different-model'）で動く場合は、親のキャッシュ用スナップショット（別モデル向けに作られたもの）は使えない。
  // 代わりに現在の親会話履歴から対象モデル向けに文脈を作り直し（buildForkContextMessages に targetModel を渡す）、
  // 添付の基準（baseline）も同じ履歴側のもの（parentBaseline）と組にすること。スナップショット側の基準と混ぜると文脈が食い違う。
  it('pairs a cross-model fork projection with that runtime history context baseline', async () => {
    const parentBaseline = createAttachmentMessage(
      new SessionContextAttachment({
        type: 'session_context',
        context: { gitStatus: 'runtime projection baseline' },
      }),
    );
    const snapshotBaseline = createAttachmentMessage(
      new SessionContextAttachment({
        type: 'session_context',
        context: { gitStatus: 'other-model snapshot baseline' },
      }),
    );
    const parentMessages = [parentBaseline, createUserMessage('fork history')];
    const context = {
      ...createContext(),
      getConversationMessages: () => parentMessages,
      getCacheSafeQuerySnapshot: () => ({
        model: 'parent-model',
        modelResolution: testModelResolution('parent-model'),
        forkContextMessages: [{ role: 'user', content: 'other-model prefix' }],
        contextAttachmentMessages: [snapshotBaseline],
        toolSchemas: [],
      }),
    } as unknown as AgentLoopContext;
    await runAgent({
      definition: createDefinition(),
      context,
      resolvedModel: 'different-model',
      agentArgs: { query: 'inspect files' },
      tracker: {
        recentActivity: [],
        makeProgress: vi.fn(() => 'progress'),
      } as never,
      signal: new AbortController().signal,
      taskId: 'cross-model-task',
      agentId: 'cross-model-agent',
      outputPath: '/tmp/out',
      description: 'inspect files',
      isForkPath: true,
      parentToolUseId: 'toolu-parent-1',
    });
    expect(buildForkContextMessages).toHaveBeenCalledWith(
      parentMessages,
      undefined,
      expect.objectContaining({ targetModel: 'different-model' }),
    );
    expect(mockRunForkedAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'different-model',
        contextAttachmentMessages: [parentBaseline],
      }),
    );
  });

  // 【補足】fork パスでは、呼び出し時の modelOverride（'explicit-model-alias'）を無視し、親のスナップショットのモデル
  // （'policy-direct-model'）と親のモデル選択情報（parentSelection）を使うこと。
  // さらに SubagentStart フックの中で親のメインモデルが 'gateway/new-model' に切り替わっても、fork には影響しない
  // （fork は起動時点の親と同じ条件で動く。途中の切り替えに引きずられるとプロンプトキャッシュが効かず、文脈とモデルも食い違う）。
  it('ignores an explicit model override and keeps the parent model for forks', async () => {
    const context = {
      ...createContext(),
      getCacheSafeQuerySnapshot: vi.fn(() => ({
        systemPrompt: [{ type: 'text' as const, text: 'parent system prompt' }],
        forkContextMessages: [],
        model: 'policy-direct-model',
        modelResolution: testModelResolution('policy-direct-model'),
        toolSchemas: [],
      })),
    } as unknown as AgentLoopContext;

    vi.mocked(context.config.getHookSystem).mockReturnValue({
      fireSubagentStartEvent: vi.fn(async () => {
        vi.mocked(context.config.getModel).mockReturnValue('gateway/new-model');
        context.config.getModelProviderManager().setMainModel(
          {
            ...testModelResolution('gateway/new-model').model,
            source: 'gateway',
          },
          false,
        );
        return undefined;
      }),
    } as never);

    await runAgent({
      // FORK_AGENT carries pinToParentModel; the fork path always runs it.
      // FORK_AGENT は pinToParentModel を持ち、fork パスは常にそれを実行する（だからここでも pinToParentModel: true を付ける）。
      definition: { ...createDefinition(), pinToParentModel: true },
      context,
      agentArgs: { query: 'inspect files' },
      tracker: {
        recentActivity: [],
        makeProgress: vi.fn(() => 'progress'),
      } as never,
      signal: new AbortController().signal,
      taskId: 'task-1',
      agentId: 'agent-1',
      outputPath: '/tmp/out',
      description: 'inspect files',
      isForkPath: true,
      parentToolUseId: 'toolu-parent-1',
      modelOverride: 'explicit-model-alias',
    });

    expect(context.config.getModel()).toBe('gateway/new-model');
    expect(mockRunForkedAgent.mock.calls[0][0].parentSelection).toEqual(
      context.getCacheSafeQuerySnapshot!()!.modelResolution,
    );
    expect(mockRunForkedAgent.mock.calls[0][0]).not.toHaveProperty(
      'modelResolution',
    );
    expect(mockRunForkedAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'policy-direct-model',
      }),
    );
  });

  // 【補足】サブエージェントが中断（terminal.reason='abort'。ここではツール実行がユーザーに拒否され REJECT_MESSAGE が返った状況）で
  // 終了した場合、runAgent() は AbortError で reject し、進捗は 'cancelled'、タスクレコードは status: 'cancelled'
  // （'Operation cancelled by user'）で完了扱いになること。中断を「エラー」ではなく「キャンセル」として区別して記録する。
  it('treats an abort terminal as a cancelled subagent result', async () => {
    const controller = new AbortController();
    const usage = {
      input_tokens: 1,
      output_tokens: 1,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
      service_tier: 'standard',
      cache_creation: {
        ephemeral_1h_input_tokens: 0,
        ephemeral_5m_input_tokens: 0,
      },
      inference_geo: '',
      iterations: [],
      speed: 'standard',
    };
    vi.mocked(runSubagent).mockImplementationOnce(async () => {
      controller.abort();
      return {
        textContent: '',
        messages: [
          {
            type: 'user',
            message: {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: 'toolu-1',
                  content: REJECT_MESSAGE,
                  is_error: true,
                },
              ],
            },
          },
        ] as never[],
        totalUsage: usage as never,
        terminal: {
          reason: 'abort',
          numTurns: 1,
          usage: usage as never,
          durationMs: 10,
        },
      };
    });

    const tracker = {
      recentActivity: [],
      makeProgress: vi.fn(() => 'progress'),
      handleQueryEvent: vi.fn(),
    };

    await expect(
      runAgent({
        definition: createDefinition(),
        context: createContext(),
        agentArgs: { query: 'inspect files' },
        tracker: tracker as never,
        signal: controller.signal,
        taskId: 'task-1',
        agentId: 'agent-1',
        outputPath: '/tmp/out',
        description: 'inspect files',
        isForkPath: false,
        parentToolUseId: 'toolu-parent-1',
        updateOutput: vi.fn(),
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(tracker.makeProgress).toHaveBeenCalledWith('cancelled');
    expect(completeAgentTaskRecord).toHaveBeenLastCalledWith(
      {
        sessionTranscriptPath: getSessionTranscriptPath(
          '/project',
          'session-1',
        ),
      },
      'session-1',
      'task-1',
      expect.objectContaining({
        status: 'cancelled',
        summary: 'Agent "inspect files" cancelled',
        result: 'Operation cancelled by user',
      }),
    );
  });

  // 【補足】結果が正常終了（end_turn）に見えても、その時点で中断シグナル（AbortSignal）が既に aborted なら、キャンセル扱いにすること。
  // 中断と完了がほぼ同時に起きた競合時に、ユーザーが止めたはずのタスクが「完了」と記録されるのを防ぐ。
  it('treats a completed-looking result as cancelled when the signal is already aborted', async () => {
    const controller = new AbortController();
    const usage = {
      input_tokens: 1,
      output_tokens: 1,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
      service_tier: 'standard',
      cache_creation: {
        ephemeral_1h_input_tokens: 0,
        ephemeral_5m_input_tokens: 0,
      },
      inference_geo: '',
      iterations: [],
      speed: 'standard',
    };
    vi.mocked(runSubagent).mockImplementationOnce(async () => {
      controller.abort();
      return {
        textContent: 'partial final answer',
        messages: [
          {
            type: 'assistant',
            message: {
              content: [
                {
                  type: 'text',
                  text: 'partial final answer',
                },
              ],
            },
          },
        ] as never[],
        totalUsage: usage as never,
        terminal: {
          reason: 'end_turn',
          numTurns: 1,
          usage: usage as never,
          durationMs: 10,
        },
      };
    });

    const tracker = {
      recentActivity: [],
      makeProgress: vi.fn(() => 'progress'),
      handleQueryEvent: vi.fn(),
    };

    await expect(
      runAgent({
        definition: createDefinition(),
        context: createContext(),
        agentArgs: { query: 'inspect files' },
        tracker: tracker as never,
        signal: controller.signal,
        taskId: 'task-1',
        agentId: 'agent-1',
        outputPath: '/tmp/out',
        description: 'inspect files',
        isForkPath: false,
        parentToolUseId: 'toolu-parent-1',
        updateOutput: vi.fn(),
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(completeAgentTaskRecord).toHaveBeenLastCalledWith(
      {
        sessionTranscriptPath: getSessionTranscriptPath(
          '/project',
          'session-1',
        ),
      },
      'session-1',
      'task-1',
      expect.objectContaining({
        status: 'cancelled',
        result: 'Operation cancelled by user',
      }),
    );
  });

  // 【補足】SDK へ送る進捗イベントの検証:
  //   - task_started は 1 回だけで、子が使えるツール一覧（Read, Bash）を含む
  //   - task_progress は tool_use 1 回につき 1 件（同じ応答のテキストブロックや tool_result では増えない）
  //   - 進捗には直近の操作説明（'Reading package.json'）、最後のツール名、エージェント種別、
  //     累積の使用量（total_tokens=10+5=15、tool_uses=1、経過時間）が入る
  // SDK 利用者（IDE 連携など）がサブエージェントの進み具合をリアルタイム表示するための情報。
  it('emits one task_progress per tool_use with cumulative usage', async () => {
    vi.mocked(runSubagent).mockImplementationOnce(async (params) => {
      const usage = {
        input_tokens: 10,
        output_tokens: 5,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
        service_tier: 'standard',
        cache_creation: {
          ephemeral_1h_input_tokens: 0,
          ephemeral_5m_input_tokens: 0,
        },
        inference_geo: '',
        iterations: [],
        speed: 'standard',
        request_id: 'req-1',
      };

      params.onEvent?.({
        type: 'assistant',
        uuid: 'assistant-tool-1',
        timestamp: '2026-04-24T00:00:00.000Z',
        sessionId: 'session-1',
        message: {
          id: 'resp-1',
          type: 'message',
          role: 'assistant',
          model: 'active-model',
          stop_reason: null,
          stop_sequence: null,
          usage,
          content: [
            {
              type: 'tool_use',
              id: 'toolu-1',
              name: 'Read',
              input: { file_path: 'package.json' },
            },
          ],
          container: null,
          context_management: null,
        },
      } as never);

      params.onEvent?.({
        type: 'assistant',
        uuid: 'assistant-text-1',
        timestamp: '2026-04-24T00:00:01.000Z',
        sessionId: 'session-1',
        message: {
          id: 'resp-1',
          type: 'message',
          role: 'assistant',
          model: 'active-model',
          stop_reason: 'tool_use',
          stop_sequence: null,
          usage,
          content: [{ type: 'text', text: 'reading file', citations: null }],
          container: null,
          context_management: null,
        },
      } as never);

      params.onEvent?.({
        type: 'user',
        uuid: 'user-tool-result-1',
        timestamp: '2026-04-24T00:00:02.000Z',
        sessionId: 'session-1',
        parent_tool_use_id: 'toolu-parent-1',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu-1',
              content: 'ok',
              is_error: false,
            },
          ],
        },
      } as never);

      return {
        textContent: 'done',
        messages: [] as never[],
        totalUsage: {
          input_tokens: 1,
          output_tokens: 1,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
          service_tier: 'standard',
          cache_creation: {
            ephemeral_1h_input_tokens: 0,
            ephemeral_5m_input_tokens: 0,
          },
          inference_geo: '',
          iterations: [],
          speed: 'standard',
        },
      };
    });

    const recentActivity: Array<{
      type: 'tool_call';
      description?: string;
    }> = [];
    const tracker = {
      recentActivity,
      makeProgress: vi.fn(() => 'progress'),
      handleQueryEvent: vi.fn((event: { type: string }) => {
        if (event.type === 'assistant') {
          recentActivity.push({
            type: 'tool_call',
            description: 'Reading package.json',
          });
        }
      }),
    };

    await runAgent({
      definition: createDefinition(),
      context: createContext(),
      agentArgs: { query: 'inspect files' },
      tracker: tracker as never,
      signal: new AbortController().signal,
      taskId: 'task-1',
      agentId: 'agent-1',
      outputPath: '/tmp/out',
      description: 'inspect files',
      isForkPath: false,
      parentToolUseId: 'toolu-parent-1',
    });

    const events = drainSubagentSdkEvents('session-1', () => true);
    const startedEvents = events.filter(
      (event) => event.type === 'system' && event.subtype === 'task_started',
    );
    const progressEvents = events.filter(
      (event) => event.type === 'system' && event.subtype === 'task_progress',
    );

    expect(startedEvents).toHaveLength(1);
    expect(startedEvents[0]).toMatchObject({
      tools: ['Read', 'Bash'],
    });
    expect(progressEvents).toHaveLength(1);
    expect(progressEvents[0]).toMatchObject({
      description: 'Reading package.json',
      last_tool_name: 'Read',
      subagent_type: 'explore',
      usage: {
        total_tokens: 15,
        tool_uses: 1,
        duration_ms: expect.any(Number),
      },
    });
  });

  // 【補足】fork の実行ループが onCompleted コールバックで報告した実際のモデルリクエスト ID・クレジットを runAgent() が受け取れること。
  // 【注意: 実装との差異】テスト名は「リクエスト ID を報告する」ことの検証を示すが、このテストには expect が無く、
  // 実際には「onCompleted が呼ばれても runAgent() が例外なく完了すること」しか確認していない。
  it('reports actual model request IDs from the fork query loop', async () => {
    mockRunForkedAgent.mockImplementationOnce(async (params: unknown) => {
      const onCompleted = (
        params as {
          onCompleted?: (completion: {
            modelRequestIds: string[];
            modelRequests: Array<{
              usage: { credits?: number; billable?: boolean };
            }>;
            totalUsage: { credits?: number; billable?: boolean };
          }) => void;
        }
      ).onCompleted;
      onCompleted?.({
        modelRequestIds: ['fork-request-1', 'fork-request-2'],
        modelRequests: [{ usage: { credits: 2.5, billable: true } }],
        totalUsage: { credits: 2.5, billable: true },
      });
      return {
        textContent: 'done',
        messages: [
          {
            type: 'assistant',
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: 'done' }],
            },
          },
        ],
        totalUsage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      };
    });

    await runAgent({
      definition: createDefinition(),
      context: createContext(),
      agentArgs: { query: 'inspect files' },
      tracker: {
        recentActivity: [],
        makeProgress: vi.fn(() => 'progress'),
      } as never,
      signal: new AbortController().signal,
      taskId: 'task-1',
      agentId: 'agent-1',
      outputPath: '/tmp/out',
      description: 'inspect files',
      isForkPath: true,
    });
  });

  it.each(['stopTask', 'parentAbort'] as const)(
    // 【補足】テスト名の訳: 「子タスクの取り消しでは終了状態を一度だけ通知する: %s」。
    // 子タスクを (a) stopTask()（タスク停止 API）で止める場合と (b) 親の AbortController で中断する場合の両方で、
    //   1. runAgent() は AbortError で終わる
    //   2. SDK の終了通知 task_notification は status: 'stopped' でちょうど 1 件だけ出る（二重通知しない）
    //   3. 停止済みタスクへの 2 回目の stopTask() は 'not_running' エラーになる
    // ことを確認する。終了通知が二重に出ると、SDK 利用者側で同じタスクの完了を 2 回処理してしまう。
    // ExecutionLifecycleService.createExecution() は、停止要求を AbortController へ橋渡しする実行単位をテスト用に作っている。
    '取消子任务只交付一次终态：%s',
    async (cancelVia) => {
      const taskRegistry = new TaskRegistry();
      const controller = new AbortController();
      const execution = ExecutionLifecycleService.createExecution('', () => {
        controller.abort();
      });
      const executionId = execution.pid!;
      taskRegistry.register({
        id: 'a-agent-1',
        publicId: 'task-1',
        sessionId: 'session-1',
        type: 'local_agent',
        status: 'running',
        notified: false,
        description: 'inspect records',
        startTime: Date.now(),
        executionId,
        toolUseId: 'toolu-parent-1',
        completionBehavior: 'inject',
        agentId: 'agent-1',
        agentName: 'reader',
        agentType: 'reader',
        prompt: 'inspect records',
        isBackgrounded: false,
        taskId: 'task-1',
      });
      vi.mocked(runSubagent).mockImplementationOnce(async () => {
        if (cancelVia === 'stopTask') {
          await stopTask({
            registry: taskRegistry,
            sessionId: 'session-1',
            taskId: 'task-1',
          });
          await expect(
            stopTask({
              registry: taskRegistry,
              sessionId: 'session-1',
              taskId: 'task-1',
            }),
          ).rejects.toMatchObject({ code: 'not_running' });
        } else controller.abort();
        return {
          textContent: '',
          messages: [],
          totalUsage: undefined,
        } as never;
      });
      try {
        await expect(
          runAgent({
            definition: createDefinition(),
            context: { ...createContext(false), taskRegistry },
            agentArgs: { query: 'inspect records' },
            tracker: {
              recentActivity: [],
              makeProgress: vi.fn(() => 'progress'),
              handleQueryEvent: vi.fn(),
            } as never,
            signal: controller.signal,
            taskId: 'task-1',
            agentId: 'agent-1',
            outputPath: '',
            description: 'inspect records',
            isForkPath: false,
            parentToolUseId: 'toolu-parent-1',
          }),
        ).rejects.toMatchObject({
          name: 'AbortError',
        });
        const terminal = drainSubagentSdkEvents('session-1', () => true).filter(
          (event) =>
            event.type === 'system' && event.subtype === 'task_notification',
        );
        expect(terminal).toEqual([
          expect.objectContaining({
            task_id: 'task-1',
            tool_use_id: 'toolu-parent-1',
            status: 'stopped',
          }),
        ]);
      } finally {
        controller.abort();
        await ExecutionLifecycleService.kill(executionId);
        taskRegistry.clear();
      }
    },
  );

  // 【補足】emitSdkTaskNotification: false を指定すると、task_started などの付随イベントは出しつつ、
  // 終了通知 task_notification だけを抑止できること。呼び出し元が独自に終了通知を出す場合（ワークフロー等）に二重通知を避けるため【推測】。
  it('can suppress terminal task_notification while keeping task side events enabled', async () => {
    vi.mocked(runSubagent).mockResolvedValueOnce({
      textContent: 'done',
      messages: [] as never[],
      totalUsage: {
        input_tokens: 1,
        output_tokens: 1,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
        service_tier: 'standard',
        cache_creation: {
          ephemeral_1h_input_tokens: 0,
          ephemeral_5m_input_tokens: 0,
        },
        inference_geo: '',
        iterations: [],
        speed: 'standard',
      },
    });

    const tracker = {
      recentActivity: [],
      makeProgress: vi.fn(() => 'progress'),
      handleQueryEvent: vi.fn(),
    };

    await runAgent({
      definition: createDefinition(),
      context: createContext(),
      agentArgs: { query: 'inspect files' },
      tracker: tracker as never,
      signal: new AbortController().signal,
      taskId: 'task-1',
      agentId: 'agent-1',
      outputPath: '/tmp/out',
      description: 'inspect files',
      isForkPath: false,
      parentToolUseId: 'toolu-parent-1',
      emitSdkSideEvents: true,
      emitSdkTaskNotification: false,
    });

    const events = drainSubagentSdkEvents('session-1', () => true);
    const taskStarted = events.find(
      (event) => event.type === 'system' && event.subtype === 'task_started',
    );

    expect(taskStarted).toMatchObject({ tools: ['Read', 'Bash'] });
    expect(
      events.some(
        (event) =>
          event.type === 'system' && event.subtype === 'task_notification',
      ),
    ).toBe(false);
  });

  // 【補足】子のツール呼び出しがエラーで完了したとき、buildSubagentRegistries() に渡されたコールバック onCompletedToolCall 経由で
  // 進捗トラッカーの表示（updateToolDisplay）が更新されること。説明文はフルパス '/project/xxx.txt' ではなく
  // プロジェクト相対に正規化した 'xxx.txt' になる。runAgent() が登録したコールバックを mock.calls から取り出して直接呼んでいる。
  it('uses normalized request metadata for errored completed tool display', async () => {
    vi.mocked(runSubagent).mockResolvedValueOnce({
      textContent: 'done',
      messages: [] as never[],
      totalUsage: {
        input_tokens: 1,
        output_tokens: 1,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
        service_tier: 'standard',
        cache_creation: {
          ephemeral_1h_input_tokens: 0,
          ephemeral_5m_input_tokens: 0,
        },
        inference_geo: '',
        iterations: [],
        speed: 'standard',
      },
    });

    const tracker = {
      recentActivity: [],
      makeProgress: vi.fn(() => 'progress'),
      handleQueryEvent: vi.fn(),
      updateToolDisplay: vi.fn(),
    };

    await runAgent({
      definition: createDefinition(),
      context: createContext(),
      agentArgs: { query: 'inspect files' },
      tracker: tracker as never,
      signal: new AbortController().signal,
      taskId: 'task-1',
      agentId: 'agent-1',
      outputPath: '/tmp/out',
      description: 'inspect files',
      isForkPath: false,
      parentToolUseId: 'toolu-parent-1',
    });

    const registriesOptions = vi.mocked(buildSubagentRegistries).mock
      .calls[0][3];
    if (!registriesOptions) {
      throw new Error('Expected subagent registries options');
    }
    registriesOptions.onCompletedToolCall?.({
      status: CoreToolCallStatus.Error,
      request: {
        callId: 'toolu-1',
        name: 'Read',
        args: {
          file_path: '/project/xxx.txt',
        },
      },
      tool: {
        displayName: 'Read',
      },
      response: {
        resultDisplay: 'File not found.',
      },
    } as never);

    expect(tracker.updateToolDisplay).toHaveBeenCalledWith({
      toolUseId: 'toolu-1',
      status: 'error',
      displayName: 'Read',
      description: 'xxx.txt',
    });
  });
});
