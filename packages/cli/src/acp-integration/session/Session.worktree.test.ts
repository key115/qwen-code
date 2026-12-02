/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Phase C — Session.pendingWorktreeNotice consumption tests.
 *
 * Coverage:
 *   VP3: first Session.prompt() prepends pendingWorktreeNotice as a
 *        <system-reminder> block at the front of the user message parts.
 *   VP3b: pendingWorktreeNotice is cleared (null) after the first prompt.
 *   VP4: second Session.prompt() does NOT inject the notice again.
 *   VP4b: no notice set — first prompt is sent without any worktree reminder.
 *
 * This file does NOT mock @qwen-code/qwen-code-core at the module level so
 * the real Session class and its dependencies resolve correctly.
 */

// 【補足】このファイルの役割: ACP セッション（packages/cli/src/acp-integration/session/Session.ts）の
// prompt() が、1 回限りの通知（pendingWorktreeNotice / pendingRecoveredAgentsNotice）を
// 正しいタイミング・順序でモデル送信メッセージに差し込むかを検証するテスト。
// 上のライセンスヘッダー内の説明の訳:
//   Phase C — Session.pendingWorktreeNotice の消費テスト。
//   VP3: 最初の Session.prompt() は pendingWorktreeNotice を <system-reminder> ブロックとして
//        ユーザーメッセージ parts の先頭に付ける。
//   VP3b: 最初のプロンプトの後、pendingWorktreeNotice はクリア（null）される。
//   VP4: 2 回目の Session.prompt() では通知を再注入しない。
//   VP4b: 通知が未設定なら、最初のプロンプトは worktree リマインダー無しで送られる。
//   このファイルは @qwen-code/qwen-code-core をモジュール単位でモックしないので、
//   本物の Session クラスとその依存がそのまま解決される。
// 通知を設定する側は packages/cli/src/acp-integration/acpAgent.ts（--resume / loadSession 時の
// worktree 文脈復元、およびバックグラウンドエージェント復元）。設定側のテストは
// acpAgent.worktree.test.ts にある。
// 【補足】Config・LlmChat・ACP クライアントは `as unknown as 型` で必要なメソッドだけを持つ
// 手書きのスタブにしている（Java の Mockito で必要メソッドだけ when() するのに近い）。
// Session が新しい Config メソッドを呼ぶようになると、ここに追加しないと TypeError で落ちる。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Session } from './Session.js';
import type { Part } from '@google/genai';
import { getAutoMemorySnapshot } from '@qwen-code/qwen-code-core/memory/request-context.js';
import type { Config, LlmChat } from '@qwen-code/qwen-code-core';
import {
  ApprovalMode,
  AuthType,
  GoalPersistenceUnavailableError,
  Storage,
} from '@qwen-code/qwen-code-core';
import * as core from '@qwen-code/qwen-code-core';
import type {
  AgentSideConnection,
  PromptRequest,
} from '@agentclientprotocol/sdk';
import type { LoadedSettings } from '../../config/settings.js';
import { handleSlashCommand } from '../../nonInteractiveCliCommands.js';

// Stub the non-interactive CLI commands that Session.ts imports transitively.
// Session.ts が推移的に import する非対話 CLI コマンド群をスタブ化する。
// 【補足】handleSlashCommand は「スラッシュコマンド入力時に通知を消費しない」テストで
// 戻り値を差し替えるため vi.fn() にしてある。
vi.mock('../../nonInteractiveCliCommands.js', () => ({
  ALLOWED_BUILTIN_COMMANDS_NON_INTERACTIVE: [],
  getAvailableCommands: vi.fn().mockResolvedValue([]),
  handleSlashCommand: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
// ヘルパー

/** Returns an async generator that immediately completes (end_turn). （すぐに完了する非同期ジェネレーターを返す＝モデル応答が空のまま end_turn で終わる） */
// 【補足】`async function*` は非同期ジェネレーター（for await で消費できる AsyncIterable）。
// 本物の sendMessageStream はストリームのチャンクを順に yield するが、ここでは何も返さない。
function createEmptyStream() {
  return (async function* () {})();
}

/** Minimal PromptRequest （最小限の PromptRequest：ACP クライアントから届くプロンプト要求） */
function makePromptRequest(text = 'hello'): PromptRequest {
  return {
    sessionId: 'wt-test-session',
    prompt: [{ type: 'text', text }],
  };
}

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------
// 共有フィクスチャ

describe('Session.pendingWorktreeNotice', () => {
  const SESSION_ID = 'wt-test-session';

  /** Parts arrays captured on each sendMessageStream call. （sendMessageStream 呼び出しごとに捕捉した parts 配列） */
  // 【補足】capturedMessages[n] が n 回目にモデルへ送られた parts。各テストはこれを見て
  // 通知（<system-reminder>）が含まれるか・どの位置にあるかを検証する。
  let capturedMessages: unknown[][];
  let mockChat: LlmChat;
  let mockConfig: Config;
  let mockClient: AgentSideConnection;
  let mockSettings: LoadedSettings;

  beforeEach(() => {
    capturedMessages = [];
    vi.mocked(handleSlashCommand).mockReset();

    // 【補足】LlmChat（会話履歴とモデル送信を担うチャット）のスタブ。sendMessageStream は
    // 送られた message（parts 配列）を記録し、空ストリームを返して即ターン終了させる。
    // getHistory は既定で空履歴。継続（continuation）系テストでは戻り値を差し替えて
    // 「直前のターンが途中で終わった」履歴を再現する。
    mockChat = {
      sendMessageStream: vi
        .fn()
        .mockImplementation(
          async (
            _model: string,
            args: { message: unknown[]; config: unknown },
            _promptId: string,
          ) => {
            capturedMessages.push(args.message);
            return createEmptyStream();
          },
        ),
      addHistory: vi.fn(),
      getHistory: vi.fn().mockReturnValue([]),
      getHistoryShallow: vi.fn(() => mockChat.getHistory()),
      setHistory: vi.fn(),
      truncateHistory: vi.fn(),
      stripThoughtsFromHistory: vi.fn(),
    } as unknown as LlmChat;

    // 【補足】LlmClient のスタブ。履歴圧縮（tryCompressChat）は「何もしない（NOOP）」、
    // 自動メモリ想起（auto memory recall）関連は無効相当の値を返す。
    const mockLlmClient = {
      isInitialized: vi.fn().mockReturnValue(true),
      getChat: vi.fn().mockReturnValue(mockChat),
      stripOrphanedUserEntriesFromHistory: vi.fn().mockReturnValue([]),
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

    // 【補足】Config のスタブ。承認モードは DEFAULT、フック・テレメトリ・cron・自動メモリは無効。
    // Session のコンストラクタと prompt() が触るメソッドを最低限そろえている。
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
        readActiveTranscriptChain: vi.fn().mockResolvedValue([]),
        getBranchCheckpointCursor: vi.fn().mockReturnValue({
          recordId: null,
          activeRecordCount: 0,
          pendingToolCalls: [],
        }),
        recordBranchCheckpointTransaction: vi.fn().mockResolvedValue(undefined),
        recordUserMessage: vi.fn(),
        recordTurnAttempt: vi.fn(),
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
      getFileFilteringOptions: vi.fn().mockReturnValue({
        respectGitIgnore: true,
        respectQwenIgnore: true,
      }),
      getEnableRecursiveFileSearch: vi.fn().mockReturnValue(false),
      getTargetDir: vi.fn().mockReturnValue('/tmp'),
      // The prompt turn's finally sweeps review-worktree leases against the
      // project root (see Session.review-lease.test.ts).
      // プロンプトターンの finally 節が、プロジェクトルートを基準にレビュー用 worktree の
      // リース（lease）を掃除するため（Session.review-lease.test.ts 参照）。
      getProjectRoot: vi.fn().mockReturnValue('/tmp'),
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
      // Added on main after the test was written; Session.prompt's stop-hook
      // loop reads this so the mock has to provide it.
      // テスト作成後に main で追加されたもの。Session.prompt の Stop フックのループが
      // これを読むので、モックでも用意する必要がある。
      getStopHookBlockingCap: vi.fn().mockReturnValue(0),
      // Session constructor registers background-notification callbacks on
      // these registries; provide no-op stubs so construction succeeds.
      // Session のコンストラクタはこれらのレジストリにバックグラウンド通知用コールバックを
      // 登録するので、構築が成功するよう何もしないスタブを渡す。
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
      // through on it — which is the shape these worktree-notice tests want.
      // Session のコンストラクタと Session.prompt はどちらも正規の Goal ランタイムを取得しに行く。
      // Goal の永続化が無効なとき本物の Config はまさにこのエラーを投げ、両方の呼び出し箇所は
      // それを受けて素通りするよう書かれている。worktree 通知のテストにはその形が都合がよい。
      getGoalRuntime: vi.fn(() => {
        throw new GoalPersistenceUnavailableError();
      }),
      getGoalRuntimeReady: vi
        .fn()
        .mockRejectedValue(new GoalPersistenceUnavailableError()),
    } as unknown as Config;

    // 【補足】ACP のクライアント側接続（AgentSideConnection）のスタブ。sessionUpdate は
    // クライアントへの進捗通知、requestPermission は権限確認（常に「今回だけ許可」を返す）。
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

  // 【補足】ランタイムの基準ディレクトリ（静的状態）やモック・タイマーを毎テスト後に戻し、
  // テスト間で状態が漏れないようにする。
  afterEach(() => {
    Storage.setRuntimeBaseDir(null);
    vi.restoreAllMocks();
    vi.clearAllTimers();
  });

  // VP3: notice is prepended as <system-reminder> on first prompt
  // VP3: 最初のプロンプトで通知が <system-reminder> として先頭に付く
  // 【補足】再開した worktree のパスをモデルに確実に伝えるための仕組みが、送信 parts に
  // 実際に現れることを確認する。
  it('VP3: first prompt prepends pendingWorktreeNotice as a <system-reminder> block', async () => {
    const session = new Session(
      SESSION_ID,
      mockConfig,
      mockClient,
      mockSettings,
    );

    const notice =
      '[Resumed] Active worktree: "feat" at /repo/.qwen/worktrees/feat ' +
      '(branch: worktree-feat). Continue using this path for all file operations.';
    session.pendingWorktreeNotice = notice;

    await session.prompt(makePromptRequest('first prompt'));

    expect(capturedMessages.length).toBeGreaterThanOrEqual(1);

    const firstParts = capturedMessages[0] as Array<{ text?: string }>;
    const reminderPart = firstParts.find(
      (p) =>
        typeof p.text === 'string' &&
        p.text.includes('<system-reminder>') &&
        p.text.includes(notice),
    );
    expect(reminderPart).toBeDefined();
  });

  // VP3b: notice cleared after first prompt
  // VP3b: 最初のプロンプトの後に通知がクリアされる
  it('VP3b: pendingWorktreeNotice is null after the first prompt', async () => {
    const session = new Session(
      SESSION_ID,
      mockConfig,
      mockClient,
      mockSettings,
    );

    session.pendingWorktreeNotice = 'notice text';
    await session.prompt(makePromptRequest('first'));

    expect(session.pendingWorktreeNotice).toBeNull();
  });

  // VP4: second prompt does NOT re-inject the notice
  // VP4: 2 回目のプロンプトでは通知を再注入しない
  // 【補足】毎ターン注入すると履歴が同じ通知で散らかるため、1 回限り（one-shot）であることを固定する。
  it('VP4: second prompt does not re-inject pendingWorktreeNotice', async () => {
    const session = new Session(
      SESSION_ID,
      mockConfig,
      mockClient,
      mockSettings,
    );

    const notice = 'some-worktree-context-notice';
    session.pendingWorktreeNotice = notice;

    await session.prompt(makePromptRequest('first prompt'));
    await session.prompt(makePromptRequest('second prompt'));

    // Two model sends should have been captured.
    // モデルへの送信が 2 回捕捉されているはず。
    expect(capturedMessages.length).toBeGreaterThanOrEqual(2);

    // Second send must NOT include the system-reminder block with the notice.
    // 2 回目の送信には、通知を含む system-reminder ブロックが入っていてはならない。
    const secondParts = capturedMessages[1] as Array<{ text?: string }>;
    const reminderPart = secondParts.find(
      (p) =>
        typeof p.text === 'string' &&
        p.text.includes('<system-reminder>') &&
        p.text.includes(notice),
    );
    expect(reminderPart).toBeUndefined();

    // Stays null after the second call as well.
    // 2 回目の呼び出し後も null のまま。
    expect(session.pendingWorktreeNotice).toBeNull();
  });

  // 【補足】セッション再開時に復元されたバックグラウンドエージェントの通知
  // （acpAgent.ts が pendingRecoveredAgentsNotice に設定）も、次の通常プロンプトで 1 回だけ注入される。
  it('injects a recovered-agents notice into the next prompt once', async () => {
    const session = new Session(
      SESSION_ID,
      mockConfig,
      mockClient,
      mockSettings,
    );
    const notice =
      '2 background agents were restored. Use list_agents to inspect them.';
    session.pendingRecoveredAgentsNotice = notice;

    await session.prompt(makePromptRequest('first prompt'));
    await session.prompt(makePromptRequest('second prompt'));

    const firstParts = capturedMessages[0] as Array<{ text?: string }>;
    expect(firstParts.some((part) => part.text?.includes(notice))).toBe(true);
    const secondParts = capturedMessages[1] as Array<{ text?: string }>;
    expect(secondParts.some((part) => part.text?.includes(notice))).toBe(false);
    expect(session.pendingRecoveredAgentsNotice).toBeNull();
  });

  // 【補足】スラッシュコマンド（例: /testcommand）が展開したプロンプトには通知を付けず、
  // 次の通常プロンプトまで保留することを検証する（Session.ts の `!isSlashInput` ガード）。
  // handleSlashCommand は submit_prompt を返し、コマンド由来のテキストだけがそのまま送られる。
  it('does not consume a recovered-agents notice for a slash command', async () => {
    vi.mocked(handleSlashCommand).mockResolvedValueOnce({
      type: 'submit_prompt',
      content: [{ text: 'Prompt from command' }],
    });
    const session = new Session(
      SESSION_ID,
      mockConfig,
      mockClient,
      mockSettings,
    );
    const notice = 'Recovered agents are available.';
    session.pendingRecoveredAgentsNotice = notice;

    await session.prompt(makePromptRequest('/testcommand'));
    await session.prompt(makePromptRequest('ordinary prompt'));

    expect(capturedMessages[0]).toEqual([{ text: 'Prompt from command' }]);
    expect(capturedMessages[1]).toEqual(
      expect.arrayContaining([
        { text: expect.stringContaining(notice) as string },
        { text: 'ordinary prompt' },
      ]),
    );
    expect(session.pendingRecoveredAgentsNotice).toBeNull();
  });

  it('does not consume a recovered-agents notice on an interrupted-turn continuation', async () => {
    const session = new Session(
      SESSION_ID,
      mockConfig,
      mockClient,
      mockSettings,
    );
    const notice = 'Recovered agents are available.';
    session.pendingRecoveredAgentsNotice = notice;

    // A daemon continuation (`qwen.daemon.continueLastTurn`) closing a dangling
    // tool call re-sends synthesized functionResponse parts. The one-shot
    // recovered-agents notice must survive it (the `!isContinue` guard) so it
    // is delivered on the user's next ordinary prompt instead.
    // デーモンの継続（`qwen.daemon.continueLastTurn`）が宙ぶらりんのツール呼び出しを閉じるときは、
    // 合成した functionResponse パーツを再送する。1 回限りの recovered-agents 通知はそこで
    // 消費されずに残り（`!isContinue` ガード）、代わりにユーザーの次の通常プロンプトで届けられる必要がある。
    // 【補足】履歴の末尾が「model の functionCall（応答なし）」なので、Session は
    // interrupted_turn 継続と判断し、合成のエラー応答（functionResponse）でそれを閉じて送る。
    vi.mocked(mockChat.getHistory).mockReturnValue([
      {
        role: 'model',
        parts: [
          { functionCall: { id: 'call-1', name: 'read_file', args: {} } },
        ],
      },
    ] as never);
    await session.prompt({
      ...makePromptRequest(''),
      _meta: { 'qwen.daemon.continueLastTurn': true },
    } as PromptRequest);

    // The continuation send leads with the synthesized functionResponse and
    // carries no recovered-agents notice; the notice is still pending.
    // 継続の送信は合成された functionResponse から始まり、recovered-agents 通知は含まない。
    // 通知はまだ保留中のまま。
    const continuationParts = capturedMessages[0] as Array<{ text?: string }>;
    expect(continuationParts.some((part) => part.text?.includes(notice))).toBe(
      false,
    );
    expect(session.pendingRecoveredAgentsNotice).toBe(notice);

    // The next ordinary prompt consumes it exactly once.
    // 次の通常プロンプトがちょうど 1 回だけそれを消費する。
    vi.mocked(mockChat.getHistory).mockReturnValue([]);
    await session.prompt(makePromptRequest('ordinary prompt'));
    const ordinaryParts = capturedMessages[1] as Array<{ text?: string }>;
    expect(ordinaryParts.some((part) => part.text?.includes(notice))).toBe(
      true,
    );
    expect(session.pendingRecoveredAgentsNotice).toBeNull();
  });

  // VP4b: sanity — no notice set, prompt works normally, no worktree reminder injected
  // VP4b: 健全性確認 — 通知未設定ならプロンプトは通常どおり動き、worktree リマインダーは注入されない
  it('VP4b: no notice set — prompt proceeds normally without worktree system-reminder', async () => {
    const session = new Session(
      SESSION_ID,
      mockConfig,
      mockClient,
      mockSettings,
    );

    expect(session.pendingWorktreeNotice).toBeNull();

    await session.prompt(makePromptRequest('plain prompt'));

    expect(session.pendingWorktreeNotice).toBeNull();
    // Message was still sent to the model.
    // メッセージは問題なくモデルに送られている。
    expect(capturedMessages.length).toBeGreaterThanOrEqual(1);
  });

  // 【補足】plan モード時の継続（履歴末尾が user ターン＝interrupted_prompt 継続）で、
  // 再送される user parts に自動メモリのカタログスナップショット（getAutoMemorySnapshot が作る
  // "Current memory catalog ..." パーツ）が含まれていても、plan リマインダーの扱いが正しいかを検証する。
  //   - 既存の plan リマインダーがある（withReminder=true）→ 重複させず parts をそのまま送る
  //   - 無い（false）→ "Plan mode is active." リマインダーを先頭に付ける
  // カタログパーツは `<system-reminder>` で包まれていないので「既にリマインダーがある」とは
  // 判定されない（Session.ts の isWrappedSystemReminderPart による alreadyHasReminder 判定）。
  // `it.each([...])` は配列の各値でテストを繰り返すパラメータ化テスト（JUnit の @ParameterizedTest 相当）。
  it.each([false, true])(
    'preserves plan reminders on catalog-bearing continuation, existing reminder=%s',
    async (withReminder) => {
      vi.mocked(mockConfig.getApprovalMode).mockReturnValue(ApprovalMode.PLAN);
      const parts: Part[] = [
        { text: 'do the thing' },
        getAutoMemorySnapshot(
          [],
          '<system-reminder>CATALOG</system-reminder>',
        )!,
      ];
      if (withReminder) {
        parts.unshift({
          text: '<system-reminder>Existing plan reminder</system-reminder>',
        });
      }
      vi.mocked(mockChat.getHistory).mockReturnValue([{ role: 'user', parts }]);
      const session = new Session(
        SESSION_ID,
        mockConfig,
        mockClient,
        mockSettings,
      );
      await session.prompt({
        sessionId: SESSION_ID,
        prompt: [],
        _meta: { 'qwen.daemon.continueLastTurn': true },
      } as unknown as PromptRequest);
      expect(capturedMessages).toHaveLength(1);
      expect(capturedMessages[0]).toEqual(
        withReminder
          ? parts
          : [
              { text: expect.stringContaining('Plan mode is active.') },
              ...parts,
            ],
      );
    },
  );

  // VP5: ordering contract when the worktree notice, system reminders, and a
  // continuation that leads with functionResponse parts all combine. Locks the
  // `[...functionResponses, worktreeNotice, ...systemReminders, ...]` order so
  // the two insert-after-functionResponses phases can't silently reorder.
  // VP5: worktree 通知、システムリマインダー、functionResponse パーツで始まる継続の 3 つが
  // 組み合わさったときの順序の契約。`[...functionResponses, worktreeNotice, ...systemReminders, ...]`
  // という順序を固定し、「functionResponse の後に挿入」する 2 つの処理段階が黙って順序を
  // 入れ替えないようにする。
  // 【補足】Session.ts ではリマインダーを先に、worktree 通知を後に、どちらも
  // insertAfterFunctionResponses() で挿入する。後から挿入した通知が functionResponse の直後に入るため、
  // 結果として「通知 → リマインダー」の順になる。
  it('VP5: continuation keeps functionResponses first, then worktree notice, then reminders', async () => {
    // Plan mode makes #buildInitialSystemReminders emit a reminder part.
    // plan モードにすると #buildInitialSystemReminders がリマインダーパーツを出力する。
    (mockConfig.getApprovalMode as ReturnType<typeof vi.fn>).mockReturnValue(
      ApprovalMode.PLAN,
    );
    // History ends on a model turn with a dangling tool call → an
    // `interrupted_turn` continuation whose parts lead with functionResponses.
    // 履歴は宙ぶらりんのツール呼び出しを持つ model ターンで終わる → parts が functionResponse で
    // 始まる `interrupted_turn` 継続になる。
    (mockChat.getHistory as ReturnType<typeof vi.fn>).mockReturnValue([
      { role: 'user', parts: [{ text: 'run a command' }] },
      {
        role: 'model',
        parts: [{ functionCall: { id: 'call-1', name: 'shell' } }],
      },
    ]);

    const session = new Session(
      SESSION_ID,
      mockConfig,
      mockClient,
      mockSettings,
    );

    const notice = 'worktree restore notice';
    session.pendingWorktreeNotice = notice;

    await session.prompt({
      sessionId: SESSION_ID,
      prompt: [],
      _meta: { 'qwen.daemon.continueLastTurn': true },
    } as unknown as PromptRequest);

    expect(capturedMessages.length).toBeGreaterThanOrEqual(1);
    const parts = capturedMessages[0] as Array<{
      text?: string;
      functionResponse?: unknown;
    }>;

    // tool_result blocks must stay first (Anthropic-compatible ordering).
    // tool_result ブロックは先頭のままでなければならない（Anthropic 互換 API の順序要件）。
    expect(parts[0].functionResponse).toBeDefined();
    const noticeIdx = parts.findIndex(
      (p) => typeof p.text === 'string' && p.text.includes(notice),
    );
    const reminderIdx = parts.findIndex(
      (p) =>
        typeof p.text === 'string' &&
        p.text.includes('<system-reminder>') &&
        !p.text.includes(notice),
    );
    expect(noticeIdx).toBeGreaterThan(0);
    expect(reminderIdx).toBeGreaterThan(noticeIdx);
  });
});
