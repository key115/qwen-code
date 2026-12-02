/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * ACP prompt turns and the /review worktree lease.
 *
 * Coverage:
 *   RL1: the turn body runs inside promptIdContext, so shell subprocesses
 *        (via getShellContextEnvVars) see QWEN_CODE_PROMPT_ID and
 *        `qwen review fetch-pr` can record its worktree lease.
 *   RL2: a completed prompt sweeps this prompt's review-worktree leases
 *        (no-op when the review's own cleanup step already cleared them).
 *   RL3: the sweep still runs when the model stream throws — the
 *        interrupted-/review case the lease mechanism exists for.
 *   RL4: consecutive prompts sweep under their own prompt IDs.
 *
 * Mirrors the harness in Session.worktree.test.ts: real Session, no
 * module-level mock of @qwen-code/qwen-code-core.
 */

// 日本語（上のヘッダーコメントの訳）
// ACP のプロンプトターンと /review のワークツリーリース（worktree lease）。
// 検証範囲:
//   RL1: ターン本体は promptIdContext の中で実行される。そのため（getShellContextEnvVars を
//        経由して）シェルのサブプロセスから QWEN_CODE_PROMPT_ID が見え、
//        `qwen review fetch-pr` が自分のワークツリーリースを記録できる。
//   RL2: 完了したプロンプトは、そのプロンプトのレビュー用ワークツリーのリースを一掃（sweep）する
//        （レビュー自身の後始末ステップで既に消えていれば何もしない）。
//   RL3: モデルのストリームが例外を投げても一掃は実行される。これは /review が途中で
//        中断されたケースで、リースの仕組みはまさにそのために存在する。
//   RL4: 連続するプロンプトは、それぞれ自分のプロンプト ID で一掃する。
// Session.worktree.test.ts のテスト用ハーネスにならい、本物の Session を使い、
// @qwen-code/qwen-code-core をモジュール単位ではモックしない。
//
// 【補足】このファイルの役割: session/Session.ts の prompt()（ACP の 1 ターン処理）が、
// ターン終了時（正常・異常どちらでも）に services/review-worktree-lease.ts の
// cleanupReviewWorktreeLeases() を正しいプロンプト ID で呼ぶことを検証する。
// /review スキルは `qwen review fetch-pr` で PR 用の一時ワークツリー（.qwen/tmp/review-pr-<n>）を作り、
// 「どのセッション・どのプロンプトが使っているか」をリースファイルに書く。キャンセルやエラーで
// スキル側の後始末が走らなくても、ターン終了時にこの一掃でワークツリーとブランチが残らないようにする。
// プロンプト ID は `<sessionId>########<turn番号>` 形式（Session.ts で生成）。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Session } from './Session.js';
import type { Config, LlmChat } from '@qwen-code/qwen-code-core';
import {
  ApprovalMode,
  AuthType,
  GoalPersistenceUnavailableError,
  Storage,
  promptIdContext,
} from '@qwen-code/qwen-code-core';
import * as core from '@qwen-code/qwen-code-core';
import type {
  AgentSideConnection,
  PromptRequest,
} from '@agentclientprotocol/sdk';
import type { LoadedSettings } from '../../config/settings.js';

// 【補足】スラッシュコマンド関連モジュールをモックし、利用可能コマンドを空にする
// （Session の初期化・プロンプト処理でコマンド一覧の読み込みが走っても副作用が出ないようにする）。
vi.mock('../../nonInteractiveCliCommands.js', () => ({
  ALLOWED_BUILTIN_COMMANDS_NON_INTERACTIVE: [],
  getAvailableCommands: vi.fn().mockResolvedValue([]),
  handleSlashCommand: vi.fn(),
}));

// 【補足】vi.mock() のファクトリーはファイル先頭へ巻き上げ（hoist）られて import より先に実行されるため、
// そこから参照するモック関数は vi.hoisted() で同じく先に作っておく必要がある。
// 実際のリース削除（git worktree 操作やファイル削除）は行わず、呼び出し引数だけを検証するためのモック。
const cleanupReviewWorktreeLeases = vi.hoisted(() => vi.fn());
vi.mock('../../services/review-worktree-lease.js', () => ({
  cleanupReviewWorktreeLeases,
}));

// 【補足】何も yield しない非同期ジェネレーター（async function*）を即座に呼び出して返す。
// モデルの応答ストリームが「空のまま正常終了した」状態を再現し、ターンをすぐ終わらせる。
function createEmptyStream() {
  return (async function* () {})();
}

function makePromptRequest(text = 'hello'): PromptRequest {
  return {
    sessionId: 'lease-test-session',
    prompt: [{ type: 'text', text }],
  };
}

describe('Session review-worktree lease sweep', () => {
  const SESSION_ID = 'lease-test-session';
  const PROJECT_ROOT = '/repo';

  // 【補足】promptIdContext は Node.js の AsyncLocalStorage（非同期処理をまたいで値を引き継ぐ
  // スレッドローカルのような仕組み。Java の ThreadLocal に近いが async/await の継続にも伝播する）。
  /** promptIdContext store observed inside each model send. （各モデル送信の内部で観測した promptIdContext の格納値。） */
  let observedPromptIds: Array<string | undefined>;
  let mockChat: LlmChat;
  let mockConfig: Config;
  let mockClient: AgentSideConnection;
  let mockSettings: LoadedSettings;

  // 【補足】各テスト前に、Session が参照する依存をすべて最小限のモックで組み立てる。
  // - mockChat.sendMessageStream: 呼ばれた時点の promptIdContext を記録し、空ストリームを返す。
  // - mockConfig: Session のコンストラクターと prompt() が触る Config のメソッド群のスタブ。
  //   `as unknown as Config` で巨大な Config 型の一部だけを実装したオブジェクトとして扱う。
  // - mockClient: ACP 接続（AgentSideConnection）。権限要求には常に「今回だけ許可」を返す。
  // - mockSettings: 読み込み済み設定（LoadedSettings）の空のスタブ。
  beforeEach(() => {
    cleanupReviewWorktreeLeases.mockClear();
    observedPromptIds = [];

    mockChat = {
      sendMessageStream: vi.fn().mockImplementation(async () => {
        observedPromptIds.push(promptIdContext.getStore());
        return createEmptyStream();
      }),
      addHistory: vi.fn(),
      getHistory: vi.fn().mockReturnValue([]),
      getHistoryShallow: vi.fn().mockReturnValue([]),
      setHistory: vi.fn(),
      truncateHistory: vi.fn(),
      stripThoughtsFromHistory: vi.fn(),
    } as unknown as LlmChat;

    const mockLlmClient = {
      getChat: vi.fn().mockReturnValue(mockChat),
      tryCompressChat: vi.fn().mockResolvedValue({
        originalTokenCount: 0,
        newTokenCount: 0,
        compressionStatus: core.CompressionStatus.NOOP,
      }),
      activatePreparedMemoryRecallTransition: vi
        .fn()
        .mockResolvedValue(undefined),
      beginManagedAutoMemoryRecall: vi.fn(),
      consumeManagedAutoMemoryRecall: vi.fn().mockResolvedValue(null),
      commitManagedAutoMemoryRecallDelivery: vi.fn(),
      discardManagedAutoMemoryRecallDelivery: vi.fn(),
      finishManagedAutoMemoryRecall: vi.fn(),
      captureCacheSafeParams: vi.fn(),
      recordCompletedToolCall: vi.fn(),
    };

    mockConfig = {
      storage: {
        getRuntimeBaseDir: vi.fn(() => Storage.getRuntimeBaseDir()),
      },
      setApprovalMode: vi.fn(),
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      switchModel: vi.fn(),
      getModel: vi.fn().mockReturnValue('qwen3'),
      getSessionId: vi.fn().mockReturnValue(SESSION_ID),
      takeActiveTodoReminder: vi.fn().mockReturnValue(undefined),
      getActiveTodoReminder: vi.fn().mockReturnValue(undefined),
      getActiveTodoWorkChainOwner: vi.fn((promptId: string) => promptId),
      getActiveTodoPlanWriterOwner: vi.fn().mockReturnValue(undefined),
      setActiveTodoReminder: vi.fn(),
      startActiveTodoWorkChain: vi.fn(),
      startAutomaticActiveTodoWorkChain: vi.fn(),
      endAutomaticActiveTodoWorkChain: vi.fn(),
      assertCanStartTurn: vi.fn().mockResolvedValue(undefined),
      getWorkingDir: vi.fn().mockReturnValue('/tmp'),
      getTelemetryLogPromptsEnabled: vi.fn().mockReturnValue(false),
      getUsageStatisticsEnabled: vi.fn().mockReturnValue(false),
      getContentGeneratorConfig: vi.fn().mockReturnValue(undefined),
      getChatRecordingService: vi.fn().mockReturnValue({
        getBranchCheckpointCursor: vi.fn().mockReturnValue({
          recordId: null,
          activeRecordCount: 0,
          pendingToolCalls: [],
        }),
        recordBranchCheckpointTransaction: vi.fn().mockResolvedValue(undefined),
        recordUserMessage: vi.fn(),
        recordUiTelemetryEvent: vi.fn(),
        recordToolResult: vi.fn(),
        recordSlashCommand: vi.fn(),
        rewindRecording: vi.fn(),
        setTitleRecordedCallback: vi.fn(),
      }),
      getSessionService: vi.fn().mockReturnValue({
        setSessionPrBoundCallback: vi.fn(),
        setSessionGoalChangedCallback: vi.fn(),
      }),
      setCurrentSessionScheduledTaskCreator: vi.fn(),
      getCurrentSessionScheduledTaskCreator: vi.fn(),
      getToolRegistry: vi.fn().mockReturnValue({
        getTool: vi.fn(),
        ensureTool: vi.fn().mockResolvedValue(true),
      }),
      getFileService: vi.fn().mockReturnValue({
        shouldGitIgnoreFile: vi.fn().mockReturnValue(false),
      }),
      getFileFilteringRespectGitIgnore: vi.fn().mockReturnValue(true),
      getEnableRecursiveFileSearch: vi.fn().mockReturnValue(false),
      getTargetDir: vi.fn().mockReturnValue('/tmp'),
      getProjectRoot: vi.fn().mockReturnValue(PROJECT_ROOT),
      getDebugMode: vi.fn().mockReturnValue(false),
      getAuthType: vi.fn().mockReturnValue(AuthType.USE_OPENAI),
      isCronEnabled: vi.fn().mockReturnValue(false),
      getSessionTokenLimit: vi.fn().mockReturnValue(0),
      getLlmClient: vi.fn().mockReturnValue(mockLlmClient),
      getManagedAutoMemoryEnabled: vi.fn().mockReturnValue(false),
      getMemoryManager: vi.fn().mockReturnValue({
        resetExhaustedBodyRefsForCurrentTurn: vi.fn(),
      }),
      getDisableAllHooks: vi.fn().mockReturnValue(true),
      hasHooksForEvent: vi.fn().mockReturnValue(false),
      getMessageBus: vi.fn().mockReturnValue(undefined),
      getStopHookBlockingCap: vi.fn().mockReturnValue(0),
      getBackgroundTaskRegistry: vi.fn().mockReturnValue({
        setNotificationCallback: vi.fn(),
        setStatusChangeCallback: vi.fn(),
        clearStatusChangeCallback: vi.fn(),
        listUnfinalizedBackgroundAgentIds: vi.fn().mockReturnValue([]),
      }),
      getMonitorRegistry: vi.fn().mockReturnValue({
        setNotificationCallback: vi.fn(),
      }),
      getBackgroundShellRegistry: vi.fn().mockReturnValue({
        setNotificationCallback: vi.fn(),
        setStatusChangeCallback: vi.fn(),
        clearStatusChangeCallback: vi.fn(),
        hasRunningEntries: vi.fn().mockReturnValue(false),
      }),
      getWorkflowRunRegistry: vi.fn().mockReturnValue({
        setStatusChangeCallback: vi.fn(),
        clearStatusChangeCallback: vi.fn(),
        setCompletionCallback: vi.fn(),
        setSnapshotPersistedCallback: vi.fn(),
        setApprovalRequestCallback: vi.fn(),
      }),
      setSubSessionSpawner: vi.fn(),
      getSubSessionSpawner: vi.fn(),
      getGoalProposalHostSupported: vi.fn().mockReturnValue(false),
      // The Session constructor and Session.prompt both reach for the
      // canonical Goal runtime. A real Config throws this exact error when
      // Goal persistence is off, and both call sites are written to fall
      // through on it — which is the shape these lease-sweep tests want.
      //
      // 日本語
      // Session のコンストラクターと Session.prompt はどちらも正規の Goal ランタイムを取得しにいく。
      // 本物の Config は Goal の永続化が無効のときにまさにこのエラーを投げ、両方の呼び出し箇所は
      // それを受けて処理を素通りするよう書かれている。これがリース一掃テストに望ましい形である。
      getGoalRuntime: vi.fn(() => {
        throw new GoalPersistenceUnavailableError();
      }),
      getGoalRuntimeReady: vi
        .fn()
        .mockRejectedValue(new GoalPersistenceUnavailableError()),
    } as unknown as Config;

    mockClient = {
      sessionUpdate: vi.fn().mockResolvedValue(undefined),
      requestPermission: vi.fn().mockResolvedValue({
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
      }),
      extNotification: vi.fn().mockResolvedValue(undefined),
    } as unknown as AgentSideConnection;

    mockSettings = {
      merged: {},
      isTrusted: false,
      user: { settings: {} },
      workspace: { settings: {} },
      setValue: vi.fn(),
    } as unknown as LoadedSettings;
  });

  // 【補足】テスト間の汚染を防ぐ後片付け: ランタイムのベースディレクトリ設定を既定に戻し、
  // spyOn などのモックを元に戻し、残ったタイマーを消す。
  afterEach(() => {
    Storage.setRuntimeBaseDir(null);
    vi.restoreAllMocks();
    vi.clearAllTimers();
  });

  // 【補足】RL1: モデル送信時点で promptIdContext に今回のプロンプト ID（1 ターン目なので ...########1）が
  // 入っていることを検証する。これが入っていないとシェル実行時に QWEN_CODE_PROMPT_ID が渡らず、
  // fetch-pr がリースをどのプロンプトに紐づけるか分からなくなる。
  it('RL1: the turn body observes this prompt in promptIdContext', async () => {
    const session = new Session(
      SESSION_ID,
      mockConfig,
      mockClient,
      mockSettings,
    );

    await session.prompt(makePromptRequest());

    expect(observedPromptIds).toEqual([`${SESSION_ID}########1`]);
  });

  // 【補足】RL2: 正常終了したターンの後、cleanupReviewWorktreeLeases がちょうど 1 回、
  // セッション ID・プロンプト ID・リポジトリのルート（getProjectRoot）を引数に呼ばれることを検証する。
  it('RL2: a completed prompt sweeps its review-worktree leases', async () => {
    const session = new Session(
      SESSION_ID,
      mockConfig,
      mockClient,
      mockSettings,
    );

    await session.prompt(makePromptRequest());

    expect(cleanupReviewWorktreeLeases).toHaveBeenCalledTimes(1);
    expect(cleanupReviewWorktreeLeases).toHaveBeenCalledWith({
      sessionId: SESSION_ID,
      promptId: `${SESSION_ID}########1`,
      repositoryRoot: PROJECT_ROOT,
    });
  });

  // 【補足】RL3: sendMessageStream を 1 回だけ reject させ（mockRejectedValueOnce）、
  // ストリームが例外で終わっても一掃が呼ばれることを検証する。prompt() 自体の reject は
  // `.catch(() => {})` で無視し、関心を一掃の有無だけに絞っている。
  it('RL3: the sweep still runs when the model stream throws', async () => {
    (
      mockChat.sendMessageStream as ReturnType<typeof vi.fn>
    ).mockRejectedValueOnce(new Error('stream exploded'));
    const session = new Session(
      SESSION_ID,
      mockConfig,
      mockClient,
      mockSettings,
    );

    await session.prompt(makePromptRequest()).catch(() => {});

    expect(cleanupReviewWorktreeLeases).toHaveBeenCalledTimes(1);
    expect(cleanupReviewWorktreeLeases).toHaveBeenCalledWith(
      expect.objectContaining({ promptId: `${SESSION_ID}########1` }),
    );
  });

  // 【補足】RL4: 同じ Session で 2 回プロンプトを送ると、それぞれ ...########1 と ...########2 の
  // 自分の ID で一掃されることを検証する（前のターンの ID を使い回して他ターンのリースを消さないため）。
  it('RL4: consecutive prompts sweep under their own prompt IDs', async () => {
    const session = new Session(
      SESSION_ID,
      mockConfig,
      mockClient,
      mockSettings,
    );

    await session.prompt(makePromptRequest('first'));
    await session.prompt(makePromptRequest('second'));

    expect(cleanupReviewWorktreeLeases).toHaveBeenCalledTimes(2);
    expect(cleanupReviewWorktreeLeases).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ promptId: `${SESSION_ID}########1` }),
    );
    expect(cleanupReviewWorktreeLeases).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ promptId: `${SESSION_ID}########2` }),
    );
  });
});
