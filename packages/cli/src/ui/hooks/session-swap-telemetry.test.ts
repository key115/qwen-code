/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

/**
 * Regression tests for #9833: a /resume or /branch that fails AFTER the
 * client's initialize() replayed the incoming session's stored telemetry
 * must not leave that replay in the process-wide usage aggregate (and must
 * not let the rollback's own re-initialize add a second copy on top).
 *
 * These tests drive the REAL hooks against the REAL LlmClient and the
 * REAL UiTelemetryService singleton — only the startChat side of the client
 * and the session-service I/O are stubbed — so the assertions observe the
 * actual aggregate the /stats display and persistSessionUsage read.
 *
 * 日本語
 * #9833 の回帰テスト: /resume や /branch が、クライアントの initialize() が移行先セッションの
 * 保存済みテレメトリをリプレイ（再集計）した「後」で失敗した場合、そのリプレイ分をプロセス全体の
 * 使用量集計（aggregate）に残してはならない（さらに、ロールバック時の再 initialize が
 * 2 重にリプレイを足すことも防がなければならない）。
 *
 * これらのテストは本物のフック・本物の LlmClient・本物の UiTelemetryService シングルトンを
 * 動かす。スタブ化するのはクライアントの startChat 側とセッションサービスの I/O だけなので、
 * アサーションは /stats 表示や persistSessionUsage が読む実際の集計値を観測している。
 */

// 【補足】このファイルの役割: useResumeCommand（/resume）と useBranchCommand（/branch）による
// 「セッション切り替え（swap）」時のトークン使用量テレメトリの整合性を検証する結合寄りのテスト。
// 背景:
// 1. セッションを再開すると、保存済みの api_response イベントが uiTelemetryService に
//    リプレイされ、/stats の表示用集計に過去分が載る（表示上は正しい）。
// 2. ただし切り替えが途中で失敗したら、そのリプレイ分は取り消さないと二重計上になる。
// 3. 一方「使用量履歴（persistSessionUsage）」に保存するのは、その実行で実際に使った分（live）だけ。
// 数値の読み方: establishLiveSessionA(100) 後は「リプレイ 100 + ライブ 5 = 105 トークン / 2 リクエスト」。
// 別セッションへの切り替えが成功するとさらにリプレイ 100 が足されて 205 / 3 になる。
// 関連: utils/usage-persistence.ts（persistRunUsageOnExit）、core の uiTelemetryService。

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';

import { useBranchCommand } from './useBranchCommand.js';
import { useResumeCommand } from './useResumeCommand.js';
import type { LoadedSettings } from '../../config/settings.js';

// Replace only SessionService (file I/O); keep LlmClient and the real
// uiTelemetryService singleton intact.
// SessionService（ファイル I/O）だけを差し替え、LlmClient と本物の uiTelemetryService
// シングルトンはそのまま使う。
// 【補足】vi.hoisted() で作った値は vi.mock() のファクトリ（ファイル先頭に巻き上げられて import より
// 先に実行される）から参照できる。sessions はセッション ID → 保存済み会話の疑似ストア。
const sessionServiceMocks = vi.hoisted(() => ({
  sessions: new Map<string, { conversation: unknown }>(),
}));
const persistUsageMock = vi.hoisted(() => vi.fn());

// 【補足】使用量履歴への書き込み（persistSessionUsage）をモックに置き換え、実ファイルに書かずに
// 「いつ・どのセッション ID で・どんなメトリクスを保存しようとしたか」を検証できるようにする。
// importOriginal で本物のモジュールを読み込み、この関数だけ上書きする（部分モック）。
vi.mock(
  '@qwen-code/qwen-code-core/services/usageHistoryService.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/services/usageHistoryService.js')
    >()),
    persistSessionUsage: persistUsageMock,
  }),
);

// Fault injection for the pre-UI-commit "history swap" step: both hooks
// build the resumed history items AFTER the client initialized but BEFORE
// the UI swap commits, and a throw there must roll core (and the usage
// aggregate) back.
//
// 日本語
// UI 確定前の「履歴差し替え」ステップへの障害注入。両フックとも、クライアントの初期化後かつ
// UI の切り替え確定前に、再開後の履歴アイテムを組み立てる。そこで例外が起きたら、core
// （と使用量集計）をロールバックしなければならない。
// 【補足】throwOnBuild.value を true にしたテストだけ buildResumedHistoryItems が例外を投げる。
const historyUtilsMocks = vi.hoisted(() => ({
  throwOnBuild: { value: false },
}));

vi.mock('../utils/resumeHistoryUtils.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/resumeHistoryUtils.js')>();
  return {
    ...actual,
    buildResumedHistoryItems: vi.fn(
      (...args: Parameters<typeof actual.buildResumedHistoryItems>) => {
        if (historyUtilsMocks.throwOnBuild.value) {
          throw new Error('history swap failed');
        }
        return actual.buildResumedHistoryItems(...args);
      },
    ),
  };
});

// 【補足】core パッケージ全体は本物を使い、SessionService クラスと persistSessionUsage だけ差し替える。
// SessionService の loadSession は上の疑似ストア（sessionServiceMocks.sessions）から読む。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  class SessionService {
    constructor(_cwd: string) {}
    assertLegacySessionExecution = vi.fn();
    async loadSession(sessionId: string) {
      return sessionServiceMocks.sessions.get(sessionId);
    }
    getSessionTitle(_sessionId: string) {
      return undefined;
    }
  }
  return {
    ...original,
    SessionService,
    persistSessionUsage: persistUsageMock,
  };
});

import {
  LlmClient,
  uiTelemetryService,
  EVENT_API_RESPONSE,
  persistSessionUsage,
  type Config,
  type ResumedSessionData,
  type UiEvent,
} from '@qwen-code/qwen-code-core';
import { persistRunUsageOnExit } from '../../utils/usage-persistence.js';

const SESSION_A = 'session-A';
const SESSION_B = 'session-B';

// 【補足】フックが読む設定の最小限のスタブ。再開時に履歴を折りたたまない設定にしておく。
const mockSettings = {
  merged: { ui: { history: { collapseOnResume: false } } },
} as unknown as LoadedSettings;

/** A stored api_response telemetry event worth `tokens` prompt tokens. （プロンプトトークン数が `tokens` の、保存済み api_response テレメトリイベント。） */
function storedApiEvent(tokens: number): UiEvent {
  return {
    'event.name': EVENT_API_RESPONSE,
    'event.timestamp': '2026-08-24T00:00:00.000Z',
    response_id: `resp-${tokens}`,
    model: 'test-model',
    duration_ms: 10,
    input_token_count: tokens,
    output_token_count: 0,
    cached_content_token_count: 0,
    thoughts_token_count: 0,
    total_token_count: tokens,
    prompt_id: SESSION_A,
  } as UiEvent;
}

/** ChatRecord-shaped system record persisting one telemetry event. （テレメトリイベント 1 件を保存する、ChatRecord 形式の system レコード。） */
// 【補足】セッションの JSONL 記録には subtype 'ui_telemetry' のレコードとして使用量が残っており、
// 再開時の initialize() がこれを読み出して uiTelemetryService にリプレイする。
function telemetryRecord(tokens: number) {
  return {
    uuid: `t-${tokens}`,
    parentUuid: null,
    sessionId: SESSION_A,
    type: 'system' as const,
    subtype: 'ui_telemetry',
    timestamp: '2026-08-24T00:00:00.000Z',
    cwd: '/',
    version: 'test',
    systemPayload: { uiEvent: storedApiEvent(tokens) },
  };
}

// 【補足】会話記録上のユーザー発言レコード。会話として成立させるためのダミー。
function userRecord(text: string) {
  return {
    uuid: `u-${text.slice(0, 3)}`,
    parentUuid: null,
    sessionId: SESSION_A,
    type: 'user' as const,
    timestamp: '2026-08-24T00:00:00.000Z',
    cwd: '/',
    version: 'test',
    message: { role: 'user', parts: [{ text }] },
  };
}

/** Conversation whose stored telemetry replays as `tokens` prompt tokens. （保存済みテレメトリが `tokens` プロンプトトークンとしてリプレイされる会話。） */
function conversationWith(tokens: number) {
  return {
    sessionId: SESSION_A,
    projectHash: 'project-1',
    startTime: '2026-08-24T00:00:00.000Z',
    lastUpdated: '2026-08-24T00:00:00.000Z',
    messages: [userRecord('hello world'), telemetryRecord(tokens)],
  };
}

// 【補足】表示用集計（getMetrics）の全モデル合計の API リクエスト数 / プロンプトトークン数を返す
// 検証用ヘルパー。リプレイ分もライブ分も含まれる。
function totalRequests(): number {
  return Object.values(uiTelemetryService.getMetrics().models).reduce(
    (sum, m) => sum + m.api.totalRequests,
    0,
  );
}

function promptTokens(): number {
  return Object.values(uiTelemetryService.getMetrics().models).reduce(
    (sum, m) => sum + m.tokens.prompt,
    0,
  );
}

/**
 * A stateful fake Config wired to a REAL LlmClient. Tracks the live
 * session id + resumed data exactly like Config.startNewSession does, so
 * client.initialize() sees the same facts the hooks set.
 *
 * 日本語
 * 本物の LlmClient につないだ、状態を持つ偽の Config。Config.startNewSession と同じように
 * 現在のセッション ID と再開データを保持するので、client.initialize() はフックが設定した
 * のと同じ情報を参照できる。
 * 【補足】フックが呼ぶ Config のメソッド（レジストリ類、デバッグロガー等）は、テストに影響しない
 * 無害な値を返すスタブとして必要最小限だけ用意している。
 */
function makeFakeEnv() {
  let currentSessionId = SESSION_A;
  let sessionData: ResumedSessionData | undefined;

  const fakeChat = {
    seedResumeTokenCounts: vi.fn(),
    setLastPromptTokenCount: vi.fn(),
    setCompletedToolCallIds: vi.fn(),
  };

  // One shared session-service object: every getSessionService() call sees
  // the same fake, and tests can inspect its mocks afterwards (e.g. derive
  // the fork id from forkSession's call args) (#9844 review).
  // セッションサービスは 1 つのオブジェクトを共有する。getSessionService() を何度呼んでも同じ偽物が
  // 返るので、テスト後にそのモックを調べられる（例: forkSession の呼び出し引数からフォーク ID を得る）。
  const sessionService = {
    forkSession: vi
      .fn()
      .mockImplementation(async (from: string, to: string) => {
        const source = sessionServiceMocks.sessions.get(from);
        if (source) sessionServiceMocks.sessions.set(to, source);
        return { filePath: `/tmp/${to}.jsonl`, copiedCount: 2 };
      }),
    loadSession: async (id: string) => sessionServiceMocks.sessions.get(id),
    // Realistic like SessionService.removeSession (deletes the fork JSONL):
    // the branch hook calls it in exactly the failure path these tests
    // drive (forkCreated && !uiSwapped), so the fork must not survive in
    // the store afterwards (#9844 review).
    // 本物の SessionService.removeSession（フォークの JSONL を削除する）と同様に振る舞う。
    // branch フックは、これらのテストが通す失敗経路（forkCreated && !uiSwapped）でちょうどこれを呼ぶ
    // ので、その後フォークがストアに残っていてはならない。
    removeSession: vi.fn().mockImplementation(async (id: string) => {
      sessionServiceMocks.sessions.delete(id);
      return true;
    }),
    renameSession: vi.fn().mockResolvedValue(true),
    findSessionTitlesByPrefix: vi.fn().mockResolvedValue([]),
    // Exactly ONE copy, deliberately: the duplicate-key cleanup (#10022 on
    // main, its twin on this branch) each removed a DIFFERENT copy of this
    // member, and the clean merge of the two resolved to zero — the /branch
    // hook then TypeError'd on the absent method and three tests here went
    // red (R17-1).
    // 意図的に「ちょうど 1 つ」だけ定義している。重複キーの整理（main 側の #10022 とこのブランチ側の
    // 対になる修正）がそれぞれ別のコピーを消し、きれいにマージした結果ゼロ個になってしまい、/branch
    // フックが存在しないメソッドで TypeError を起こして 3 件のテストが失敗したことがあるため。
    getSessionDisplayName: vi.fn().mockResolvedValue(undefined),
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const config: any = {
    getSessionId: () => currentSessionId,
    getResumedSessionData: () => sessionData,
    getProjectRoot: () => '/tmp/project',
    getTargetDir: () => '/tmp/project',
    startNewSession: (sessionId?: string, data?: ResumedSessionData) => {
      currentSessionId = sessionId ?? currentSessionId;
      sessionData = data;
      return currentSessionId;
    },
    getChatRecordingService: () => ({
      finalize: vi.fn(),
      flush: vi.fn().mockResolvedValue(undefined),
      rebuildTurnBoundaries: vi.fn(),
      getCurrentCustomTitle: vi.fn().mockReturnValue(undefined),
    }),
    getSessionService: () => sessionService,
    getGoalRuntimeReady: vi.fn().mockResolvedValue({}),
    loadPausedBackgroundAgents: vi.fn().mockResolvedValue([]),
    getBackgroundAgentResumeService: () => ({
      buildRecoveredBackgroundAgentsNotice: () => '',
    }),
    getBackgroundTaskRegistry: () => ({
      hasRunningTasks: () => false,
      getAll: () => [],
      reset: vi.fn(),
    }),
    getMonitorRegistry: () => ({
      getRunning: () => [],
      reset: vi.fn(),
    }),
    getBackgroundShellRegistry: () => ({
      hasRunningEntries: () => false,
      getAll: () => [],
      reset: vi.fn(),
    }),
    getWorkflowRunRegistry: () => ({
      hasRunningEntries: () => false,
      list: () => [],
      reset: vi.fn(),
      abortAll: vi.fn(),
    }),
    getToolRegistry: () => ({
      getTool: () => undefined,
      warmAll: async () => {},
      getDeferredToolSummary: () => ({}),
    }),
    getDebugLogger: () => ({
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      isEnabled: () => false,
    }),
  };

  // 【補足】LlmClient は本物。initialize() 内のテレメトリリプレイ処理が検証対象なので差し替えない。
  const client = new LlmClient(config as Config);
  config.getLlmClient = () => client;
  // initialize() rebuilds the chat through startChat; stub only that side
  // effect so the replay path (the unit under test) stays real.
  // initialize() は startChat を通じてチャットを作り直す。その副作用だけをスタブにし、
  // リプレイ経路（テスト対象）は本物のまま動かす。
  // 【補足】vi.spyOn(...).mockImplementation で、実際の LLM 接続を伴うチャット生成を偽チャットに置き換える。
  vi.spyOn(client, 'startChat').mockImplementation(async function (
    this: LlmClient,
  ) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (this as any).chat = fakeChat;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return fakeChat as any;
  });

  return { config, client, sessionService };
}

describe('session swap telemetry accounting (#9833)', () => {
  // 【補足】uiTelemetryService はプロセス全体のシングルトンなので、テストごとに reset して
  // 前のテストの集計が混ざらないようにする。疑似ストアと障害注入フラグも初期化する。
  beforeEach(() => {
    vi.clearAllMocks();
    sessionServiceMocks.sessions.clear();
    historyUtilsMocks.throwOnBuild.value = false;
    uiTelemetryService.reset();
  });

  /**
   * Process state shared by both scenarios: session A was resumed at
   * process start (its stored history H replayed into the aggregate), then
   * one live turn L happened. This is the state a failed swap must restore.
   *
   * 日本語
   * 両シナリオ共通のプロセス状態: プロセス起動時にセッション A を再開し（保存済み履歴 H が集計に
   * リプレイされた）、その後ライブのターン L が 1 回行われた。失敗した切り替えはこの状態に戻す必要がある。
   * 【補足】historyTokens=100 なら、集計は「リプレイ 100 + ライブ 5」= 105 トークン / 2 リクエスト。
   */
  async function establishLiveSessionA(historyTokens: number) {
    sessionServiceMocks.sessions.set(SESSION_A, {
      conversation: conversationWith(historyTokens),
    });
    const { config, client, sessionService } = makeFakeEnv();

    // Process-startup resume of A (`qwen --resume`): Config hands the client
    // the resumed session data, then initialize() replays it. Replay is
    // legitimate here and must survive everything that follows.
    // プロセス起動時の A の再開（`qwen --resume`）: Config が再開データをクライアントに渡し、
    // initialize() がそれをリプレイする。ここでのリプレイは正当であり、以降の何が起きても残らねばならない。
    config.startNewSession(SESSION_A, {
      conversation: conversationWith(historyTokens),
    });
    await client.initialize();
    // Live usage accrued after startup.
    // 起動後に発生したライブ使用量（5 トークン）。
    uiTelemetryService.addEvent(storedApiEvent(5), SESSION_A);
    return { config, client, sessionService };
  }

  // 【補足】表示用集計（getMetrics）にはリプレイ分が含まれるが、使用量履歴に使うライブ集計
  // （getLiveMetrics）には今回の実行分（5 トークン / 1 リクエスト）だけが含まれることを検証する。
  it('a resumed session persists only its own usage, not the replayed history', async () => {
    await establishLiveSessionA(100);

    // The display aggregate legitimately carries the conversation's history.
    // 表示用の集計には会話の履歴分が載っていて正しい。
    expect(totalRequests()).toBe(2);
    expect(promptTokens()).toBe(105);

    // Cross-session usage history bills only the turn this run made. Billing
    // the replay again is what made a short resume of a long conversation look
    // like it spent the whole conversation's tokens.
    // セッションをまたぐ使用量履歴には、この実行で行ったターンの分だけを計上する。リプレイ分まで
    // 再度計上していたせいで、長い会話を少し再開しただけで会話全体のトークンを使ったように見えていた。
    const live = uiTelemetryService.getLiveMetrics();
    expect(
      Object.values(live.models).reduce(
        (sum, m) => sum + m.api.totalRequests,
        0,
      ),
    ).toBe(1);
    expect(
      Object.values(live.models).reduce((sum, m) => sum + m.tokens.prompt, 0),
    ).toBe(5);
  });

  // 【補足】/branch（フォーク作成 → フォークへ切り替え）が UI 確定前に失敗したら、集計が切り替え前と
  // 完全に同じに戻り、フォークのリプレイ分が消え、フォーク自体も削除されることを検証する。
  it('a failed /branch restores the process-wide aggregate', async () => {
    const { config, sessionService } = await establishLiveSessionA(100);
    const preSwap = structuredClone(uiTelemetryService.getMetrics());
    expect(totalRequests()).toBe(2); // 1 replayed + 1 live （リプレイ 1 + ライブ 1）

    // Fault after the fork's initialize() replayed, but before the UI swap
    // commits: the branch hook builds the resumed history items in exactly
    // that window. A throw there must roll core (and the aggregate) back.
    // フォークの initialize() がリプレイした後、UI の切り替え確定前に障害を起こす。branch フックは
    // ちょうどこの区間で再開後の履歴アイテムを組み立てる。そこで例外が出たら core（と集計）を戻す必要がある。
    historyUtilsMocks.throwOnBuild.value = true;
    const addItem = vi.fn();
    const { result } = renderHook(() =>
      useBranchCommand({
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        config: config as any,
        settings: mockSettings,
        historyManager: {
          clearItems: vi.fn(),
          loadHistory: vi.fn(),
          addItem,
        },
        startNewSession: vi.fn(),
        seedPromptCount: vi.fn(),
        clearPendingState: vi.fn(),
        setSessionName: vi.fn(),
        remount: vi.fn(),
      }),
    );

    await act(async () => {
      await result.current.handleBranch();
    });

    // Guard: the scenario must fail at the injected point (after the fork's
    // replay committed, before the UI swap), not at some earlier step.
    // 前提確認: シナリオは注入した地点（フォークのリプレイ確定後、UI 切り替え前）で失敗しなければ
    // ならず、それより前のステップで失敗していてはいけない。
    expect(addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('Failed to branch conversation'),
      }),
      expect.any(Number),
    );

    // The swap failed and core rolled back to A: the aggregate must be
    // exactly what it was before the swap attempt.
    // 切り替えは失敗し core は A に戻った。集計は切り替え試行前とまったく同じでなければならない。
    expect(promptTokens()).toBe(preSwap.models['test-model']!.tokens.prompt);
    expect(totalRequests()).toBe(2);
    // The fork's replay-created bucket must be gone; A's bucket intact.
    // Assert on the fork's actual id — the randomUUID() the branch hook
    // derived, swapped core to, and the replay keyed its events by. Derive
    // it from the fork call itself, not post-cleanup store membership:
    // production deletes the fork from the store in this exact failure
    // branch (forkCreated && !uiSwapped → removeSession), and the fake
    // removeSession now does the same, so the fork must NOT survive here
    // (#9844). getMetricsForSession returns fresh empty metrics for ANY
    // unknown id, so deriving a wrong forkId would pass vacuously — the
    // fork-call derivation is the id the replay actually keyed by.
    // フォークのリプレイで作られたバケット（セッション別集計）は消え、A のバケットは無傷であること。
    // 検証にはフォークの実際の ID（branch フックが randomUUID() で生成し、core を切り替え、リプレイが
    // イベントのキーにした ID）を使う。後始末後のストアの中身からではなく、フォーク呼び出しそのものから
    // 取り出す: 本番コードはこの失敗経路（forkCreated && !uiSwapped → removeSession）でフォークを
    // ストアから消し、偽の removeSession も同様に消すので、ここでフォークは残っていてはならない。
    // getMetricsForSession は未知の ID には常に空のメトリクスを返すため、誤ったフォーク ID を使うと
    // テストが空振りで通ってしまう。フォーク呼び出しから得た ID こそリプレイが実際に使ったキーである。
    expect(sessionService.forkSession).toHaveBeenCalledTimes(1);
    const forkId = sessionService.forkSession.mock.calls[0][1];
    expect(typeof forkId).toBe('string');
    expect(uiTelemetryService.getMetricsForSession(forkId).models).toEqual({});
    // Post-cleanup shape: the fork was removed, only the parent remains.
    // 後始末後の状態: フォークは削除され、親セッション（A）だけが残る。
    expect([...sessionServiceMocks.sessions.keys()]).toEqual([SESSION_A]);
    expect(sessionService.removeSession).toHaveBeenCalledWith(forkId);
    expect(
      uiTelemetryService.getMetricsForSession(SESSION_A).models['test-model']
        ?.api.totalRequests,
    ).toBe(2);
  });

  // 【補足】/resume で別セッション B に切り替える途中（initialize 成功後のバックグラウンドエージェント
  // 読み込み）で失敗した場合、B のリプレイ分が集計から取り除かれ A の状態に戻ることを検証する。
  it('a failed /resume restores the process-wide aggregate', async () => {
    const { config } = await establishLiveSessionA(100);
    expect(totalRequests()).toBe(2);

    // Resume target B: same stored history shape, different session id.
    // 再開先 B: 保存済み履歴の形は同じで、セッション ID だけが異なる。
    sessionServiceMocks.sessions.set(SESSION_B, {
      conversation: { ...conversationWith(100), sessionId: SESSION_B },
    });
    // The failure window from the report: initialize() succeeds, then the
    // paused-background-agent load rejects.
    // 報告された失敗区間: initialize() は成功し、その後の一時停止中バックグラウンドエージェントの
    // 読み込みが reject される。
    config.loadPausedBackgroundAgents = vi
      .fn()
      .mockRejectedValue(new Error('agent load failed'));

    const addItem = vi.fn();
    const { result } = renderHook(() =>
      useResumeCommand({
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        config: config as any,
        settings: mockSettings,
        historyManager: {
          addItem,
          clearItems: vi.fn(),
          loadHistory: vi.fn(),
        },
        startNewSession: vi.fn(),
        seedPromptCount: vi.fn(),
        clearPendingState: vi.fn(),
        setSessionName: vi.fn(),
        remount: vi.fn(),
      }),
    );

    await act(async () => {
      await result.current.handleResume(SESSION_B);
    });

    // Guard: the scenario must fail at the injected point (after the replay
    // committed), not at some earlier setup step.
    // 前提確認: シナリオは注入した地点（リプレイ確定後）で失敗しなければならず、それより前の
    // 準備ステップで失敗していてはいけない。
    expect(config.loadPausedBackgroundAgents).toHaveBeenCalledWith(SESSION_B);
    expect(addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('Failed to resume session'),
      }),
      expect.any(Number),
    );

    // Rollback put core back on A; the abandoned replay of B's history
    // must not remain in the aggregate.
    // ロールバックで core は A に戻った。放棄された B の履歴リプレイは集計に残ってはならない。
    expect(totalRequests()).toBe(2);
    expect(promptTokens()).toBe(105);
    expect(uiTelemetryService.getMetricsForSession(SESSION_B).models).toEqual(
      {},
    );
  });

  // 【補足】/branch が成功した場合: フォークのリプレイ分は表示用集計に残り（205 / 3）、
  // 切り替え元 A の実行分（ライブの 5 トークン / 1 リクエスト）だけが persistSessionUsage で保存され、
  // 新しい実行のライブ集計は空から始まることを検証する。
  it('a successful /branch persists the outgoing run and keeps the replayed display', async () => {
    const { config } = await establishLiveSessionA(100);

    const { result } = renderHook(() =>
      useBranchCommand({
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        config: config as any,
        settings: mockSettings,
        historyManager: {
          clearItems: vi.fn(),
          loadHistory: vi.fn(),
          addItem: vi.fn(),
        },
        startNewSession: vi.fn(),
        seedPromptCount: vi.fn(),
        clearPendingState: vi.fn(),
        setSessionName: vi.fn(),
        remount: vi.fn(),
      }),
    );

    await act(async () => {
      await result.current.handleBranch();
    });

    // Committed swap: the fork's replayed history legitimately stays in the
    // aggregate and in the fork's bucket. Pre-swap is 2 requests (startup
    // replay + live); the fork's single stored event adds one more.
    // 切り替えが確定したので、フォークのリプレイ済み履歴は集計とフォークのバケットに正当に残る。
    // 切り替え前は 2 リクエスト（起動時のリプレイ + ライブ）で、フォークの保存済みイベント 1 件が加わる。
    expect(totalRequests()).toBe(3);
    expect(promptTokens()).toBe(205);
    // The outgoing run was written under A, without its replayed history.
    // 切り替え元の実行分は、リプレイ済み履歴を含めずに A の名前で書き込まれた。
    expect(persistSessionUsage).toHaveBeenCalledTimes(1);
    const outgoing = vi.mocked(persistSessionUsage).mock.calls[0]?.[0];
    expect(outgoing?.sessionId).toBe(SESSION_A);
    expect(outgoing?.metrics.models['test-model']?.api.totalRequests).toBe(1);
    expect(outgoing?.metrics.models['test-model']?.tokens.prompt).toBe(5);
    // The next run starts with an empty live bucket; replay stays display-only.
    // 次の実行は空のライブ集計から始まる。リプレイ分は表示専用にとどまる。
    expect(uiTelemetryService.getLiveMetrics().models).toEqual({});
    // A later failed swap of a THIRD session must not undo this commit.
    // 後で 3 つ目のセッションへの切り替えが失敗しても、この確定を取り消してはならない。
    // 【補足】この点は最後のテスト（'an undo committed by an earlier swap ...'）で検証している。
  });

  // 【補足】API 応答が 1 件もなく、スキル呼び出しだけがあった実行でも /branch 時に保存されることを検証する。
  // モデル使用量が空でも「スキル 1 回」という使用実績を捨てないため。保存後、ライブ集計のスキル数は
  // 0 に戻り、表示用集計には 1 回が残る。
  it('persists a skills-only run when a branch happens before any API response', async () => {
    const { config } = await establishLiveSessionA(100);
    uiTelemetryService.resetLiveMetrics();
    uiTelemetryService.recordSkillInvocation('review', true, SESSION_A);

    const { result } = renderHook(() =>
      useBranchCommand({
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        config: config as any,
        settings: mockSettings,
        historyManager: {
          clearItems: vi.fn(),
          loadHistory: vi.fn(),
          addItem: vi.fn(),
        },
        startNewSession: vi.fn(),
        seedPromptCount: vi.fn(),
        clearPendingState: vi.fn(),
        setSessionName: vi.fn(),
        remount: vi.fn(),
      }),
    );

    await act(async () => {
      await result.current.handleBranch();
    });

    expect(persistSessionUsage).toHaveBeenCalledTimes(1);
    const outgoing = vi.mocked(persistSessionUsage).mock.calls[0]?.[0];
    expect(outgoing?.sessionId).toBe(SESSION_A);
    expect(outgoing?.metrics.models).toEqual({});
    expect(outgoing?.metrics.skills?.totalCalls).toBe(1);
    expect(uiTelemetryService.getLiveMetrics().skills?.totalCalls).toBe(0);
    expect(uiTelemetryService.getMetrics().skills?.totalCalls).toBe(1);
  });

  // 【補足】/resume 成功時、切り替え元 A の実行分と切り替え先 B の実行分が別々のレコードとして保存される
  // ことを検証する。A は切り替え時に保存（5 トークン）、B は終了時の persistRunUsageOnExit で保存
  // （7 トークン）され、B の開始時刻は A の終了時刻以降になる。
  it('a successful /resume separates the outgoing and incoming run records', async () => {
    const { config } = await establishLiveSessionA(100);
    sessionServiceMocks.sessions.set(SESSION_B, {
      conversation: { ...conversationWith(100), sessionId: SESSION_B },
    });

    const { result } = renderHook(() =>
      useResumeCommand({
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        config: config as any,
        settings: mockSettings,
        historyManager: {
          addItem: vi.fn(),
          clearItems: vi.fn(),
          loadHistory: vi.fn(),
        },
        startNewSession: vi.fn(),
        seedPromptCount: vi.fn(),
      }),
    );

    await act(async () => {
      await result.current.handleResume(SESSION_B);
    });
    expect(config.getSessionId()).toBe(SESSION_B);
    expect(totalRequests()).toBe(3);
    expect(promptTokens()).toBe(205);

    uiTelemetryService.addEvent(storedApiEvent(7), SESSION_B);
    persistRunUsageOnExit(config);

    expect(persistSessionUsage).toHaveBeenCalledTimes(2);
    const [outgoing, incoming] = vi
      .mocked(persistSessionUsage)
      .mock.calls.map(([record]) => record);
    expect(outgoing?.sessionId).toBe(SESSION_A);
    expect(outgoing?.metrics.models['test-model']?.tokens.prompt).toBe(5);
    expect(incoming?.sessionId).toBe(SESSION_B);
    expect(incoming?.metrics.models['test-model']?.api.totalRequests).toBe(1);
    expect(incoming?.metrics.models['test-model']?.tokens.prompt).toBe(7);
    expect(incoming?.startTime.getTime()).toBeGreaterThanOrEqual(
      outgoing!.endTime.getTime(),
    );
  });

  it('a failure after the UI re-key does not roll back or undo', async () => {
    // Trap (3) from #9833: once the stats provider is re-keyed to the new
    // session, restoring the snapshot (which drops the new session's bucket)
    // would make every usage display render zeros. The commit point is the
    // re-key itself, so a later failure keeps the swap and its usage.
    // #9833 の罠 (3): 統計プロバイダーが新セッションのキーに付け替えられた（re-key）後でスナップショットを
    // 復元すると（新セッションのバケットが消えるため）、すべての使用量表示が 0 になってしまう。
    // 確定点は re-key そのものなので、それより後の失敗では切り替えとその使用量を維持する。
    // 【補足】loadHistory（re-key 後に呼ばれる）で例外を投げ、ロールバックされないことを確認する。
    const { config } = await establishLiveSessionA(100);

    const loadHistory = vi.fn().mockImplementation(() => {
      throw new Error('history items failed after re-key');
    });
    const addItem = vi.fn();
    const { result } = renderHook(() =>
      useBranchCommand({
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        config: config as any,
        settings: mockSettings,
        historyManager: {
          clearItems: vi.fn(),
          loadHistory,
          addItem,
        },
        startNewSession: vi.fn(),
        seedPromptCount: vi.fn(),
        clearPendingState: vi.fn(),
        setSessionName: vi.fn(),
        remount: vi.fn(),
      }),
    );

    await act(async () => {
      await result.current.handleBranch();
    });

    expect(loadHistory).toHaveBeenCalledOnce();
    // The failure surfaces as an error item...
    // 失敗はエラーアイテムとして表示される…
    expect(addItem).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error' }),
      expect.any(Number),
    );
    // ...but the swap stands: core is on the fork, the fork's replay stays
    // in the aggregate, and the fork's bucket is intact for the re-keyed
    // display (nothing restored it away).
    // …が、切り替えは維持される: core はフォーク上にあり、フォークのリプレイ分は集計に残り、
    // フォークのバケットも re-key 後の表示のためにそのまま残る（復元処理で消されていない）。
    expect(config.getSessionId()).not.toBe(SESSION_A);
    expect(totalRequests()).toBe(3);
    expect(promptTokens()).toBe(205);
    expect(
      uiTelemetryService.getMetricsForSession(config.getSessionId()).models[
        'test-model'
      ]?.api.totalRequests,
    ).toBe(1);
  });

  // 【補足】今いるセッションと同じセッションを /resume し、その後のステップが失敗した場合でも
  // 集計が変化しないことを検証する（リプレイが起きていないのに「取り消し」をしてしまわないか）。
  it('same-session /resume does not disturb the aggregate', async () => {
    const { config } = await establishLiveSessionA(100);
    expect(totalRequests()).toBe(2);

    // Resume the session the user is already on; make the post-initialize
    // step fail so the rollback path runs.
    // ユーザーがすでにいるセッションを再開し、initialize 後のステップを失敗させてロールバック経路を通す。
    config.loadPausedBackgroundAgents = vi
      .fn()
      .mockRejectedValue(new Error('agent load failed'));

    const { result } = renderHook(() =>
      useResumeCommand({
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        config: config as any,
        settings: mockSettings,
        historyManager: {
          addItem: vi.fn(),
          clearItems: vi.fn(),
          loadHistory: vi.fn(),
        },
        startNewSession: vi.fn(),
        seedPromptCount: vi.fn(),
        clearPendingState: vi.fn(),
        setSessionName: vi.fn(),
        remount: vi.fn(),
      }),
    );

    await act(async () => {
      await result.current.handleResume(SESSION_A);
    });

    // initialize() early-returns for the same session (no replay decision),
    // so the failed rollback must leave the aggregate untouched.
    // 同じセッションの場合 initialize() は早期 return する（リプレイの判断をしない）ので、
    // 失敗によるロールバックは集計に一切触れてはならない。
    expect(totalRequests()).toBe(2);
    expect(promptTokens()).toBe(105);
  });

  it('rejects a concurrent /resume submitted while a swap is in flight', async () => {
    // The session picker fires handleResume fire-and-forget (the dialog
    // closes immediately, the promise is never awaited) and no input gate
    // covers the swap, so a second /resume can be submitted while the first
    // is still in flight. Before the fix the second begin was a ??= no-op
    // and the two swaps entangled the single transaction slot: C committed
    // and cleared the slot, then B's late failure could no longer settle —
    // B's abandoned replay stayed permanently double-counted in the
    // aggregate while core rolled back under C's committed UI (SCENARIO A
    // of the #9844 review). The fix rejects C while B's transaction is
    // open.
    //
    // 日本語
    // セッション選択画面は handleResume を投げっぱなし（fire-and-forget）で呼ぶ（ダイアログはすぐ閉じ、
    // Promise は await されない）。また切り替え中に入力をブロックする仕組みもないため、1 回目が処理中の
    // うちに 2 回目の /resume を送れてしまう。修正前は、2 回目の開始処理が `??=`（未設定時だけ代入）で
    // 何もせず、2 つの切り替えが 1 つしかないトランザクション枠を共有して絡み合っていた: C が確定して枠を
    // 空にし、その後 B が遅れて失敗しても後始末できず、放棄された B のリプレイが集計に永久に二重計上され、
    // しかも core は C の確定済み UI の下でロールバックされていた（#9844 レビューのシナリオ A）。
    // 修正後は、B のトランザクションが開いている間は C を拒否する。
    // 【補足】流れ: (1) B を開始し、リプレイ後の地点で止める → (2) C を送って拒否されることを確認
    // → (3) B を失敗させ、集計が A の状態（105 / 2）に正確に戻ることを確認する。
    const SESSION_C = 'session-C';
    const { config } = await establishLiveSessionA(100);
    expect(promptTokens()).toBe(105);

    sessionServiceMocks.sessions.set(SESSION_B, {
      conversation: { ...conversationWith(100), sessionId: SESSION_B },
    });
    sessionServiceMocks.sessions.set(SESSION_C, {
      conversation: { ...conversationWith(100), sessionId: SESSION_C },
    });

    // Deterministic interleaving: B's swap hangs on a deferred
    // loadPausedBackgroundAgents AFTER its forward initialize() replay
    // committed (transaction open, aggregate includes B's history), so C
    // can be submitted into exactly that window.
    // 実行順序を決定的にする: B の切り替えは、前段の initialize() によるリプレイ確定後（トランザクションが
    // 開いていて、集計に B の履歴が含まれる状態）で、遅延させた loadPausedBackgroundAgents に止まる。
    // これにより、ちょうどその区間に C を送り込める。
    // 【補足】B 用には解決されない Promise を返し、reject 関数を failB に保存して後から失敗させる。
    let failB!: (err: Error) => void;
    config.loadPausedBackgroundAgents = vi.fn((id: string) =>
      id === SESSION_B
        ? new Promise<never>((_resolve, reject) => {
            failB = reject;
          })
        : Promise.resolve([]),
    );

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const renderResume = (addItemMock: any) =>
      renderHook(() =>
        useResumeCommand({
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          config: config as any,
          settings: mockSettings,
          historyManager: {
            addItem: addItemMock,
            clearItems: vi.fn(),
            loadHistory: vi.fn(),
          },
          startNewSession: vi.fn(),
          seedPromptCount: vi.fn(),
          clearPendingState: vi.fn(),
          setSessionName: vi.fn(),
          remount: vi.fn(),
        }),
      ).result;

    const addItemB = vi.fn();
    const addItemC = vi.fn();
    const resultB = renderResume(addItemB);
    const resultC = renderResume(addItemC);

    // Fire-and-forget B, exactly like the resume dialog fires it.
    // 再開ダイアログと同じように、B を投げっぱなしで呼ぶ。
    let pendingB!: Promise<void>;
    await act(async () => {
      pendingB = resultB.current.handleResume(SESSION_B);
      // Let B reach the deferred loadPausedBackgroundAgents; its replay has
      // committed by then.
      // B が遅延中の loadPausedBackgroundAgents に到達するまで進める。その時点でリプレイは確定済み。
      // 【補足】await Promise.resolve() でマイクロタスクを 1 つずつ進め、集計が 3 リクエストになるまで
      // （最大 100 回）待つ。タイマーを使わずに非同期処理を必要なところまで進める手法。
      for (let i = 0; i < 100 && totalRequests() < 3; i++) {
        await Promise.resolve();
      }
    });
    expect(totalRequests()).toBe(3); // B's replay is in the aggregate （B のリプレイ分が集計に入っている）

    // Submit C while B's transaction is open: it must be rejected without
    // replaying anything or touching core's session.
    // B のトランザクションが開いている間に C を送る: 何もリプレイせず、core のセッションにも
    // 触れずに拒否されなければならない。
    await act(async () => {
      await resultC.current.handleResume(SESSION_C);
    });
    expect(addItemC).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('already in progress'),
      }),
      expect.any(Number),
    );
    expect(promptTokens()).toBe(205); // C added nothing （C は何も加算していない）
    expect(config.getSessionId()).toBe(SESSION_B); // C swapped nothing （C は切り替えていない）

    // Now B fails late: because C never entangled the slot, B's own
    // transaction settles cleanly — the aggregate is restored exactly
    // instead of keeping B's abandoned replay forever (which read 305 with
    // core rolled back under C's committed UI before the fix).
    // ここで B が遅れて失敗する: C が枠を乱さなかったので、B 自身のトランザクションがきれいに決着し、
    // 放棄された B のリプレイを永久に残す代わりに集計が正確に復元される（修正前は 305 となり、
    // core は C の確定済み UI の下でロールバックされていた）。
    await act(async () => {
      failB(new Error('late failure'));
      await pendingB;
    });
    expect(addItemB).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('Failed to resume session'),
      }),
      expect.any(Number),
    );
    expect(config.getSessionId()).toBe(SESSION_A);
    expect(promptTokens()).toBe(105);
    expect(totalRequests()).toBe(2);
    expect(uiTelemetryService.getMetricsForSession(SESSION_B).models).toEqual(
      {},
    );
  });

  it('rejects a /branch submitted while a swap is in flight', async () => {
    // Mirror of the /resume-into-/resume rejection for the branch hook:
    // its rejection throws inside the try, so the catch must skip settling
    // (the slot belongs to the in-flight swap) while still surfacing the
    // failure. Before the fix the catch's unguarded settle committed the
    // in-flight swap's transaction, discarding its armed undo — the later
    // failure then had nothing to restore and the abandoned replay stayed
    // double-counted (#9844).
    //
    // 日本語
    // /resume 中の /resume 拒否を branch フックに当てはめた対のテスト。branch フックの拒否は try の中で
    // 例外として投げられるので、catch では（枠は処理中の切り替えのものなので）決着処理をスキップしつつ、
    // 失敗の表示は行わなければならない。修正前は catch のガードなしの決着処理が処理中の切り替えの
    // トランザクションを確定させ、用意済みの取り消し（undo）を捨てていた。そのため後の失敗で復元する
    // ものがなく、放棄されたリプレイが二重計上のまま残った。
    const { config } = await establishLiveSessionA(100);
    expect(promptTokens()).toBe(105);

    sessionServiceMocks.sessions.set(SESSION_B, {
      conversation: { ...conversationWith(100), sessionId: SESSION_B },
    });

    // B's swap hangs on a deferred loadPausedBackgroundAgents AFTER its
    // replay committed (transaction open), so /branch lands in exactly
    // that window.
    // B の切り替えはリプレイ確定後（トランザクションが開いた状態）で、遅延させた
    // loadPausedBackgroundAgents に止まる。そのため /branch はちょうどその区間に入る。
    let failB!: (err: Error) => void;
    config.loadPausedBackgroundAgents = vi.fn((id: string) =>
      id === SESSION_B
        ? new Promise<never>((_resolve, reject) => {
            failB = reject;
          })
        : Promise.resolve([]),
    );

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const renderResume = (addItemMock: any) =>
      renderHook(() =>
        useResumeCommand({
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          config: config as any,
          settings: mockSettings,
          historyManager: {
            addItem: addItemMock,
            clearItems: vi.fn(),
            loadHistory: vi.fn(),
          },
          startNewSession: vi.fn(),
          seedPromptCount: vi.fn(),
          clearPendingState: vi.fn(),
          setSessionName: vi.fn(),
          remount: vi.fn(),
        }),
      ).result;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const renderBranch = (addItemMock: any) =>
      renderHook(() =>
        useBranchCommand({
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          config: config as any,
          settings: mockSettings,
          historyManager: {
            clearItems: vi.fn(),
            loadHistory: vi.fn(),
            addItem: addItemMock,
          },
          startNewSession: vi.fn(),
          seedPromptCount: vi.fn(),
          clearPendingState: vi.fn(),
          setSessionName: vi.fn(),
          remount: vi.fn(),
        }),
      ).result;

    const addItemB = vi.fn();
    const resultB = renderResume(addItemB);

    // Fire-and-forget B, exactly like the resume dialog fires it.
    // 再開ダイアログと同じように、B を投げっぱなしで呼ぶ。
    let pendingB!: Promise<void>;
    await act(async () => {
      pendingB = resultB.current.handleResume(SESSION_B);
      for (let i = 0; i < 100 && totalRequests() < 3; i++) {
        await Promise.resolve();
      }
    });
    expect(totalRequests()).toBe(3); // B's replay is in the aggregate （B のリプレイ分が集計に入っている）

    const addItemBranch = vi.fn();
    const resultBranch = renderBranch(addItemBranch);
    await act(async () => {
      await resultBranch.current.handleBranch();
    });

    // Rejected at the latch before any fork work: error item, no fork
    // created, core untouched — and, the load-bearing bit, the in-flight
    // transaction untouched.
    // フォーク処理を始める前にラッチ（排他フラグ）で拒否される: エラーアイテムが出て、フォークは
    // 作られず、core は変わらない。そして最も重要なのは、処理中のトランザクションに触れていないこと。
    expect(addItemBranch).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('already in progress'),
      }),
      expect.any(Number),
    );
    expect(
      [...sessionServiceMocks.sessions.keys()].filter(
        (id) => id !== SESSION_A && id !== SESSION_B,
      ),
    ).toEqual([]); // the rejected attempt created no fork （拒否された試行はフォークを作っていない）
    expect(config.getSessionId()).toBe(SESSION_B); // branch swapped nothing （branch は切り替えていない）
    expect(promptTokens()).toBe(205); // branch settled nothing （branch は何も決着させていない）

    // B's later failure still settles through its own transaction.
    // B の後からの失敗は、依然として B 自身のトランザクションを通じて決着する。
    await act(async () => {
      failB(new Error('late failure'));
      await pendingB;
    });
    expect(config.getSessionId()).toBe(SESSION_A);
    expect(promptTokens()).toBe(105);
    expect(totalRequests()).toBe(2);
  });

  it('rejects a /resume before its session load when a swap is in flight', async () => {
    // The latch opens BEFORE the outgoing-session capture and the incoming
    // loadSession await: a concurrent attempt is rejected at the latch and
    // its pre-swap work can never settle the in-flight swap's transaction.
    // Before the fix, loadSession ran first, and its failure during an
    // in-flight swap reached the catch's unguarded settle and committed the
    // OTHER swap's transaction (#9844).
    // ラッチは、切り替え元セッションの取得や切り替え先の loadSession の await より「前に」開く。
    // そのため並行した試行はラッチで拒否され、その切り替え前の処理が処理中の切り替えのトランザクションを
    // 決着させることは決してない。修正前は loadSession が先に動き、処理中の切り替えがある間にその読み込みが
    // 失敗すると catch のガードなしの決着処理に達し、他方の切り替えのトランザクションを確定させていた。
    const SESSION_C = 'session-C'; // never stored: loadSession finds nothing （ストアに保存しないので loadSession は何も見つけない）
    const { config } = await establishLiveSessionA(100);

    sessionServiceMocks.sessions.set(SESSION_B, {
      conversation: { ...conversationWith(100), sessionId: SESSION_B },
    });

    let failB!: (err: Error) => void;
    config.loadPausedBackgroundAgents = vi.fn((id: string) =>
      id === SESSION_B
        ? new Promise<never>((_resolve, reject) => {
            failB = reject;
          })
        : Promise.resolve([]),
    );

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const renderResume = (addItemMock: any) =>
      renderHook(() =>
        useResumeCommand({
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          config: config as any,
          settings: mockSettings,
          historyManager: {
            addItem: addItemMock,
            clearItems: vi.fn(),
            loadHistory: vi.fn(),
          },
          startNewSession: vi.fn(),
          seedPromptCount: vi.fn(),
          clearPendingState: vi.fn(),
          setSessionName: vi.fn(),
          remount: vi.fn(),
        }),
      ).result;

    const addItemB = vi.fn();
    const addItemC = vi.fn();
    const resultB = renderResume(addItemB);
    const resultC = renderResume(addItemC);

    let pendingB!: Promise<void>;
    await act(async () => {
      pendingB = resultB.current.handleResume(SESSION_B);
      for (let i = 0; i < 100 && totalRequests() < 3; i++) {
        await Promise.resolve();
      }
    });
    expect(totalRequests()).toBe(3);

    await act(async () => {
      await resultC.current.handleResume(SESSION_C);
    });
    // Rejected at the latch BEFORE loadSession (which would have found
    // nothing and returned silently — the pre-fix shape that then settled
    // B's transaction through the catch's unguarded commit).
    // loadSession より前にラッチで拒否された（もし loadSession が動いていたら何も見つけずに黙って
    // return していた。これが修正前の形で、その後 catch のガードなしの確定処理で B のトランザクションを
    // 決着させてしまっていた）。
    expect(addItemC).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('already in progress'),
      }),
      expect.any(Number),
    );
    expect(promptTokens()).toBe(205); // C settled nothing （C は何も決着させていない）

    await act(async () => {
      failB(new Error('late failure'));
      await pendingB;
    });
    expect(config.getSessionId()).toBe(SESSION_A);
    expect(promptTokens()).toBe(105);
    expect(totalRequests()).toBe(2);
  });

  it('resuming a missing session frees the swap slot for the next swap', async () => {
    // The latch now opens BEFORE the incoming session is loaded, so the
    // missing-session early return must settle the transaction it opened;
    // forgetting that would leave the single slot occupied and every later
    // swap rejected (#9844).
    // ラッチは切り替え先セッションの読み込みより前に開くようになったので、セッションが見つからない
    // 場合の早期 return でも、自分が開いたトランザクションを決着させなければならない。忘れると
    // 1 つしかない枠が占有されたままになり、以後の切り替えがすべて拒否されてしまう。
    const { config } = await establishLiveSessionA(100);

    const addItem = vi.fn();
    const { result } = renderHook(() =>
      useResumeCommand({
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        config: config as any,
        settings: mockSettings,
        historyManager: {
          addItem,
          clearItems: vi.fn(),
          loadHistory: vi.fn(),
        },
        startNewSession: vi.fn(),
        seedPromptCount: vi.fn(),
        clearPendingState: vi.fn(),
        setSessionName: vi.fn(),
        remount: vi.fn(),
      }),
    );

    await act(async () => {
      await result.current.handleResume('missing-session');
    });
    // Silent no-op, as before — no session, no error.
    // 従来どおり何もせず静かに終わる。セッションがないだけでエラーは出さない。
    expect(addItem).not.toHaveBeenCalled();
    expect(config.getSessionId()).toBe(SESSION_A);

    sessionServiceMocks.sessions.set(SESSION_B, {
      conversation: { ...conversationWith(100), sessionId: SESSION_B },
    });
    await act(async () => {
      await result.current.handleResume(SESSION_B);
    });
    // The second swap ran (was not rejected by a stuck slot) and committed.
    // 2 回目の切り替えは（枠が詰まって拒否されることなく）実行され、確定した。
    expect(config.getSessionId()).toBe(SESSION_B);
    expect(promptTokens()).toBe(205);
  });

  it('an undo committed by an earlier swap is never restored later', async () => {
    // Trap (2) from #9833: the undo's lifetime is one swap transaction, not
    // the process. A snapshot taken by an EARLIER (committed) swap — or by
    // the startup resume — must never be what a LATER failed swap restores.
    // #9833 の罠 (2): 取り消し（undo）の有効期間はプロセス全体ではなく、1 回の切り替えトランザクション。
    // 以前の（確定済みの）切り替え、あるいは起動時の再開で取ったスナップショットを、後で失敗した
    // 切り替えが復元に使ってはならない。
    const { config } = await establishLiveSessionA(100);
    expect(promptTokens()).toBe(105);

    sessionServiceMocks.sessions.set(SESSION_B, {
      conversation: { ...conversationWith(100), sessionId: SESSION_B },
    });

    const { result } = renderHook(() =>
      useResumeCommand({
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        config: config as any,
        settings: mockSettings,
        historyManager: {
          addItem: vi.fn(),
          clearItems: vi.fn(),
          loadHistory: vi.fn(),
        },
        startNewSession: vi.fn(),
        seedPromptCount: vi.fn(),
        clearPendingState: vi.fn(),
        setSessionName: vi.fn(),
        remount: vi.fn(),
      }),
    );

    // First swap succeeds and commits: its replay now belongs to the session
    // the user is on.
    // 1 回目の切り替えは成功して確定する。そのリプレイ分は、ユーザーが今いるセッションのものになる。
    await act(async () => {
      await result.current.handleResume(SESSION_B);
    });
    expect(promptTokens()).toBe(205); // startup 100 + live 5 + committed 100 （起動時 100 + ライブ 5 + 確定済み 100）

    // Second swap fails after initialize(): the restore point is pre-SECOND-
    // swap (205), never the first swap's snapshot (105) or pre-startup (0).
    // 2 回目の切り替えは initialize() 後に失敗する: 復元先は 2 回目の切り替え直前（205）であり、
    // 1 回目の切り替えのスナップショット（105）や起動前（0）ではない。
    const SESSION_C = 'session-C';
    sessionServiceMocks.sessions.set(SESSION_C, {
      conversation: { ...conversationWith(100), sessionId: SESSION_C },
    });
    config.loadPausedBackgroundAgents = vi
      .fn()
      .mockRejectedValue(new Error('agent load failed'));

    await act(async () => {
      await result.current.handleResume(SESSION_C);
    });

    expect(promptTokens()).toBe(205);
  });
});
