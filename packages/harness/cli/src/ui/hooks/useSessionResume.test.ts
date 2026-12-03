/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: useSessionResume フック（useSessionResume.ts）の単体テスト。
// このフックは ui/AppContainer.tsx から使われ、過去の会話（セッション）を現在の CLI に読み込んで「再開」する。
// 再開の入口は 2 つ:
//   - 起動時の --resume / --continue: resumedSessionData を渡すとマウント後に自動で再開する。
//   - /resume コマンドやセッション一覧からの選択: 返り値の loadHistoryForResume(uiHistory, resumedData) を呼ぶ。
// 再開の大まかな流れ（各テストはこの順序や失敗時の扱いを検証する）:
//   1. 別プロジェクトのセッションなら onProjectResume に委譲する。
//   2. replaceMessages でランタイム（LLM に送る会話履歴と transcript の書き込み先）を再開先に切り替える＝「コミット」。
//   3. UI 履歴を一括で入れ替え、モデル・コンテキストウィンドウ・タイトルなどを復元し、トークン数を数え直す。
//   4. 起動時の worktree 指定があれば適用する。
// 処理中は isResuming=true になり、初期プロンプトやキューの自動送信を止める（再開前の状態に送ってしまわないため）。
// Config・履歴管理・core の統計サービスなどはほぼすべてモックで、「何がどの順で呼ばれたか」を検証するテストが多い。
// mock.invocationCallOrder は各呼び出しの通し番号で、異なるモック間の呼び出し順序の比較に使う。
import { act, useEffect, useLayoutEffect, useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '../../test-utils/render.js';
import { waitFor } from '../../test-utils/async.js';
import { useSessionResume } from './useSessionResume.js';
import type {
  Config,
  SessionResumeData,
  Message,
  Model,
} from '@qwen-code/core';
import {
  coreEvents,
  sessionStatsService,
  createUserMessage,
  createAssistantMessage,
  cloneUsage,
  CoreEvent,
  CoreToolCallStatus,
  loadLatestSessionUsage,
  SessionEndReason,
  TranscriptRepository,
} from '@qwen-code/core';
import type { UseHistoryManagerReturn } from './useHistoryManager.js';
import type { HistoryItemWithoutId } from '../types.js';
import * as subagentResume from '../../utils/subagentResume.js';
import { testListedModel } from '../../../../core/src/test-utils/listed-model.js';

// 【補足】起動時の worktree 指定（例: 新しい git worktree を作ってその中で作業する）を適用する関数のモック。
// 本物は git 操作を伴うため、呼ばれた回数・順序だけを観測できるようにする。
const mockApplyWorktreeStartupRequest = vi.hoisted(() =>
  vi.fn(async () => undefined),
);

vi.mock('../../utils/worktreeStartupRequest.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../utils/worktreeStartupRequest.js')
    >();
  return {
    ...actual,
    applyWorktreeStartupRequest: mockApplyWorktreeStartupRequest,
  };
});

// 【補足】古い形式の会話ログを模した型。'gemini' はアシスタントの発言を表す（Gemini CLI から引き継いだ名残の型名）。
// ユニオン型（A | B）で、type フィールドの値によってどちらの形かを区別する（判別可能なユニオン）。
type LegacyResumeMessage =
  | {
      id: string;
      timestamp?: string;
      content: string;
      type: 'user';
    }
  | {
      id: string;
      timestamp?: string;
      content: string;
      type: 'gemini';
    };

type LegacyResumeConversation = {
  sessionId: string;
  projectHash: string;
  startTime: string;
  lastUpdated: string;
  messages: LegacyResumeMessage[];
};

// 【補足】ユーザーがツール実行を拒否・中断したときにツール結果として記録される定型文。キャンセルされた Agent ツールの再現に使う。
const REJECT_MESSAGE =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.";

// 【補足】外から resolve / reject できる Promise を作るヘルパー（Java の CompletableFuture に近い）。
// 「処理が途中で止まっている状態」を作り、その間の isResuming などを観測するために使う。
function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

// 【補足】セッション統計（トークン数など）のサービスと、最新の使用量の読み込みをモックにする。他の core 機能は本物。
vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/core')>();
  return {
    ...actual,
    sessionStatsService: {
      clear: vi.fn(),
      hydrateFromMessages: vi.fn(),
      getLastPromptTokenCount: vi.fn().mockReturnValue(0),
      setLastPromptTokenCount: vi.fn(),
    },
    loadLatestSessionUsage: vi.fn(),
  };
});

describe('useSessionResume', () => {
  const mockFireSessionEndEvent = vi.fn().mockResolvedValue(undefined);
  // 【補足】モデル一覧・モデル設定を管理するプロバイダーマネージャーのモック。モデル復元のテストで呼び出しを確認する。
  const manager = {
    getModel: vi.fn(async (key: string) =>
      testListedModel(key, {
        available_context_windows: [128000, 200000, 256000],
        max_input_tokens: 256000,
      }),
    ),
    listModels: vi.fn<() => Promise<Model[]>>(async () => []),
    getModelConfig: vi.fn(() => undefined),
    setModelConfig: vi.fn(() => true),
  };
  // 【補足】Config（CLI 全体の設定とランタイム状態を持つ中心オブジェクト）の偽物。テストに必要なメソッドだけを用意している。
  const mockConfig = {
    setSessionId: vi.fn(),
    getModel: vi.fn().mockReturnValue('current-model'),
    getCliModel: vi.fn().mockReturnValue(undefined),
    getCliReasoningEffort: vi.fn().mockReturnValue(undefined),
    getCliContextWindow: vi.fn().mockReturnValue(undefined),
    getModelProviderManager: () => manager,
    getModelRequestIdentity: () => 'test-account',
    getAvailableContextWindows: vi.fn().mockReturnValue([128000, 200000]),
    setModel: vi.fn(),
    getProjectRoot: vi.fn().mockReturnValue('/project'),
    getWorkingDir: vi.fn().mockReturnValue('/project'),
    getWorktreeSettings: vi.fn<Config['getWorktreeSettings']>(),
    getSessionArtifactProjectRoot: vi.fn().mockReturnValue('/artifact-project'),
    setSessionArtifactWorktreeStates: vi.fn(),
    getActiveSessionTranscriptPath: () =>
      '/artifact-bucket/current-session.jsonl',
    getTargetDir: vi.fn().mockReturnValue('/project'),
    getWorkspaceContext: vi.fn().mockReturnValue({
      addDirectories: vi.fn().mockReturnValue({ added: [], failed: [] }),
    }),
    storage: {
      getProjectRoot: vi.fn().mockReturnValue('/project'),
      getPlansDir: vi.fn().mockReturnValue('/plans'),
    },
    getSessionId: vi.fn().mockReturnValue('current-session'),
    getHookSystem: vi.fn().mockReturnValue({
      fireSessionEndEvent: mockFireSessionEndEvent,
    }),
    persistSessionTitle: vi.fn(async () => undefined),
    planStateManager: {
      copyPlanForResume: vi.fn().mockResolvedValue(undefined),
    },
  };

  const createMockHistoryManager = (): UseHistoryManagerReturn => ({
    history: [],
    addItem: vi.fn(),
    updateItem: vi.fn(),
    clearItems: vi.fn(),
    loadHistory: vi.fn(),
    loadHistoryItems: vi.fn(),
  });

  let mockHistoryManager: UseHistoryManagerReturn;

  const mockRequestTranscriptReplacement = vi.fn();
  const mockSetQuittingMessages = vi.fn();
  const mockReplaceMessages = vi.fn();

  // 【補足】古い形式の会話を、現在の transcript メッセージ形式（Message[]）に変換するテスト用ヘルパー。
  // reduce で 1 件ずつ user / assistant メッセージを作って配列に積み上げる。
  const toMessages = (conversation: LegacyResumeConversation): Message[] =>
    conversation.messages.reduce<Message[]>((messages, message, index) => {
      const timestamp = message.timestamp ?? `2025-01-01T00:00:0${index}Z`;

      if (message.type === 'user') {
        const convertedMessage = createUserMessage(
          typeof message.content === 'string' ? message.content : '',
        );
        convertedMessage.sessionId = conversation.sessionId;
        convertedMessage.uuid = message.id;
        convertedMessage.timestamp = timestamp;
        messages.push(convertedMessage);
        return messages;
      }

      if (message.type === 'gemini') {
        const usage = cloneUsage();
        usage.input_tokens = 1;
        usage.output_tokens = 1;
        const convertedMessage = createAssistantMessage(
          {
            messageId: `assistant-${message.id}`,

            model: 'test-model',
            stopReason: 'end_turn',

            usage: { inputTokens: 1, outputTokens: 1 },
            blocks: [
              {
                type: 'text',
                text:
                  typeof message.content === 'string' ? message.content : '',
              },
            ],
          },
          undefined,
          undefined,
          usage,
        );
        convertedMessage.sessionId = conversation.sessionId;
        convertedMessage.uuid = message.id;
        convertedMessage.timestamp = timestamp;
        messages.push(convertedMessage);
      }

      return messages;
    }, []);

  const mockRefreshContextTokenCount = vi.fn(async () => {});
  // 【補足】フックに渡す既定の引数。各テストはスプレッド構文（...getDefaultProps()）で一部だけ上書きして使う。
  const getDefaultProps = () => ({
    config: mockConfig as unknown as Config,
    historyManager: mockHistoryManager,
    requestTranscriptReplacement: mockRequestTranscriptReplacement,
    isRuntimeReady: true,
    setQuittingMessages: mockSetQuittingMessages,
    resumedSessionData: undefined,
    isStartupHeld: false,
    replaceMessages: mockReplaceMessages,
    refreshContextTokenCount: mockRefreshContextTokenCount,
  });

  // 【補足】モックの戻り値をテストごとに初期状態へ戻す。replaceMessages は、setConfigSessionId が指定されたら
  // Config のセッション ID を切り替える、という本物の振る舞いを最低限まねている。
  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig.getWorktreeSettings.mockReturnValue(undefined);
    mockConfig.getSessionId.mockReturnValue('current-session');
    mockFireSessionEndEvent.mockResolvedValue(undefined);
    mockConfig.getModel.mockReturnValue('current-model');
    mockConfig.getCliModel.mockReturnValue(undefined);
    mockConfig.getCliReasoningEffort.mockReturnValue(undefined);
    mockConfig.getCliContextWindow.mockReturnValue(undefined);
    manager.getModelConfig.mockReturnValue(undefined);
    mockConfig.getAvailableContextWindows.mockReturnValue([128000, 200000]);
    vi.mocked(loadLatestSessionUsage).mockResolvedValue(null);
    mockHistoryManager = createMockHistoryManager();
    mockReplaceMessages.mockImplementation(
      async (_messages, sessionId, options) => {
        if (options?.setConfigSessionId && sessionId) {
          mockConfig.setSessionId(sessionId);
        }
      },
    );
  });

  // 【補足】再開先が別プロジェクト（originalCwd が違う）なら、現在のランタイムには一切触れず（replaceMessages を呼ばず）
  // onProjectResume に処理を任せ、その完了まで isResuming=true で入力を止め続けることを確認する。
  it('delegates cross-project resume before touching the outgoing runtime and keeps input blocked', async () => {
    const replacement = deferred<boolean>();
    const onProjectResume = vi.fn(() => replacement.promise);
    const data = {
      sessionId: 'selected',
      originalCwd: '/another-project',
      sessionPath: '/legacy/selected.jsonl',
      messages: [],
    };
    const { result, unmount } = await renderHook(() =>
      useSessionResume({
        ...getDefaultProps(),
        onProjectResume,
      }),
    );
    let pending!: Promise<boolean>;
    await act(async () => {
      pending = result.current.loadHistoryForResume([], data);
    });
    expect(result.current.isResuming).toBe(true);
    expect(mockReplaceMessages).not.toHaveBeenCalled();
    expect(onProjectResume).toHaveBeenCalledWith(data, expect.any(Object));
    await act(async () => {
      replacement.resolve(true);
      await pending;
    });
    unmount();
  });

  // 【補足】現在のプロジェクトルートが同じプロジェクト内の worktree（.qwen/worktrees/...）なだけなら、
  // 別プロジェクト扱いにせず、今のランタイムを再利用して再開することを確認する。
  it('reuses the resource runtime when only worktreeCwd differs', async () => {
    const onProjectResume = vi.fn();
    mockConfig.getProjectRoot.mockReturnValueOnce(
      '/project/.qwen/worktrees/active',
    );
    const { result, unmount } = await renderHook(() =>
      useSessionResume({
        ...getDefaultProps(),
        onProjectResume,
      }),
    );
    await act(async () => {
      await result.current.loadHistoryForResume([], {
        sessionId: 'selected',
        originalCwd: '/project',
        messages: [],
      });
    });
    expect(onProjectResume).not.toHaveBeenCalled();
    expect(mockReplaceMessages).toHaveBeenCalled();
    unmount();
  });

  // 【補足】再開したセッションの worktree（checkout-a）と、その後に起動指定で入った worktree（checkout-b）の両方が
  // 「セッション成果物（ワークフロー記録など）を探す場所」として Config に登録されることを確認する。
  // 片方が漏れると、その worktree で作った成果物が一覧に出なくなる。
  it('includes the resolved legacy subdirectory and a subsequently entered checkout in session artifact roots', async () => {
    const sessionId = 'selected';
    const sessionPath = '/artifact-bucket/selected.jsonl';
    const repository = new TranscriptRepository();
    const loaded = repository.resolveBuffer(
      sessionPath,
      Buffer.from(
        JSON.stringify({
          type: 'user',
          uuid: 'first',
          parentUuid: null,
          isSidechain: false,
          sessionId,
          cwd: '/artifact-project',
          userType: 'external',
          version: '1.0.0',
          timestamp: '2026-10-10T00:00:00Z',
          message: { role: 'user', content: 'hello' },
        }) + '\n',
      ),
      { sessionId },
    );
    const resumedData: SessionResumeData = {
      sessionId,
      sessionPath,
      messages: [...loaded.messages],
      worktreeSession: {
        sessionId,
        originalCwd: '/artifact-project',
        worktreePath: '/checkout-a',
        worktreeName: 'a',
        lifecycle: 'attached',
      },
      transcriptReadState: repository.createResumeReadState(loaded, sessionId),
    };
    mockReplaceMessages.mockImplementationOnce(async () => {
      mockConfig.getSessionId.mockReturnValue(sessionId);
      mockConfig.getWorktreeSettings.mockReturnValue({
        originalCwd: '/artifact-project',
        path: '/checkout-a',
        worktreeCwd: '/checkout-a/app',
        name: 'a',
        baseSha: '',
        lifecycle: 'attached',
      });
    });
    mockApplyWorktreeStartupRequest.mockImplementationOnce(async () => {
      mockConfig.getWorktreeSettings.mockReturnValue({
        originalCwd: '/artifact-project',
        path: '/checkout-b',
        worktreeCwd: '/checkout-b/app',
        name: 'b',
        baseSha: '',
        lifecycle: 'attached',
      });
    });
    const { result, unmount } = await renderHook(() =>
      useSessionResume(getDefaultProps()),
    );
    await act(async () => {
      await result.current.loadHistoryForResume([], resumedData, {
        worktreeStartupRequest: {
          kind: 'create',
          name: 'b',
          originalCwd: '/artifact-project',
        },
      });
    });
    expect(mockConfig.setSessionArtifactWorktreeStates).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ worktreeCwd: '/checkout-a/app' }),
        expect.objectContaining({ worktreeCwd: '/checkout-b/app' }),
      ]),
    );
    unmount();
  });

  // 【補足】指定されたセッションタイトルは、transcript の書き込み先が再開先に切り替わった後で保存することを確認する。
  // 先に保存すると、切り替え前の（別の）セッションにタイトルが書かれてしまう。
  it('persists the requested title only after the target writer has resumed', async () => {
    const { result, unmount } = await renderHook(() =>
      useSessionResume(getDefaultProps()),
    );
    mockReplaceMessages.mockImplementationOnce(async () => {
      expect(mockConfig.persistSessionTitle).not.toHaveBeenCalled();
    });
    await act(async () => {
      await result.current.loadHistoryForResume(
        [],
        { sessionId: 'selected', messages: [] },
        {
          initialSessionTitle: 'Resumed title',
        },
      );
    });
    expect(mockConfig.persistSessionTitle).toHaveBeenCalledWith(
      'Resumed title',
    );
    unmount();
  });

  // 【補足】起動時の --resume では、ランタイム準備完了の最初の描画から、再開（と worktree 適用）が終わるまで
  // 自動入力（初期プロンプトやキュー）を送らせないことを、worktree 指定なし/ありの 2 通りで確認する。
  // submitted は「自動入力が送られた」ことを表すスパイで、isResuming が false になって初めて呼ばれるべき。
  it.each([false, true])(
    'blocks automatic input from the first ready render through historical resume (explicit worktree: %s)',
    async (enterWorktree) => {
      const replacement = deferred<void>();
      const worktree = deferred<undefined>();
      mockReplaceMessages.mockReturnValueOnce(replacement.promise);
      if (enterWorktree) {
        mockApplyWorktreeStartupRequest.mockReturnValueOnce(worktree.promise);
      }
      const submitted = vi.fn();
      const props = {
        ...getDefaultProps(),
        resumedSessionData: { sessionId: 'historical', messages: [] },
        worktreeStartupRequest: enterWorktree
          ? { kind: 'create' as const, name: 'next', originalCwd: '/project' }
          : undefined,
      };
      const { result, rerender, unmount } = await renderHook(
        ({ ready }: { ready: boolean }) => {
          const state = useSessionResume({ ...props, isRuntimeReady: ready });
          // 自动 Prompt 和队列在后续 effect 中消费同一就绪条件，不能只检查重渲染后的状态。
          // （訳）自動送信のプロンプトとキューは、後続の effect で同じ「準備完了」条件を見て消費される。
          // そのため再描画後の状態だけを確認するのでは不十分で、effect 内で送信が起きないことまで確かめる必要がある。
          useEffect(() => {
            if (ready && !state.isResuming) submitted();
          }, [ready, state.isResuming]);
          return state;
        },
        { initialProps: { ready: false } },
      );
      try {
        rerender({ ready: true });
        await waitFor(() => expect(mockReplaceMessages).toHaveBeenCalled());
        expect(submitted).not.toHaveBeenCalled();
        await act(async () => replacement.resolve());
        if (enterWorktree) {
          await waitFor(() =>
            expect(mockApplyWorktreeStartupRequest).toHaveBeenCalled(),
          );
          expect(submitted).not.toHaveBeenCalled();
          await act(async () => worktree.resolve(undefined));
        }
        await waitFor(() => expect(result.current.isResuming).toBe(false));
        expect(submitted).toHaveBeenCalled();
      } finally {
        await act(async () => {
          replacement.resolve();
          worktree.resolve(undefined);
          await replacement.promise;
          await worktree.promise;
        });
        unmount();
      }
    },
  );

  // 【補足】起動時の再開で、モデル設定の復元は「ランタイム準備完了（ready）」かつ「起動の保留解除（held=false、認証中などでない）」
  // になるまで始めないこと、さらにモデル一覧（カタログ）の取得が終わるまで入力を止め続けることを確認する。
  // 手順: held 中は何もしない → 解除で listModels 開始 → 一覧が返ったらモデル・温度・推論強度・コンテキストウィンドウを復元
  //       → 完了通知（onInitialResumeComplete）→ その後に初めて自動入力が送られる（最後の setModelConfig より後）。
  it('defers initial model restoration until runtime and startup gates open and keeps input blocked through catalog readiness', async () => {
    const modelsReady = deferred<Model[]>();
    manager.listModels.mockReturnValueOnce(modelsReady.promise);
    mockConfig.setModel.mockImplementationOnce(async (model: string) => {
      mockConfig.getModel.mockReturnValue(model);
      return true;
    });
    const submitted = vi.fn();
    const onInitialResumeComplete = vi.fn();
    const resumedSessionData: SessionResumeData = {
      sessionId: 'historical-session',
      messages: [],
      model: 'historical-model',
      generation: { temperature: 0.6 },
      reasoningEffort: 'high',
      contextWindow: 200000,
    };
    const { result, rerender, unmount } = await renderHook(
      ({ ready, held }: { ready: boolean; held: boolean }) => {
        const state = useSessionResume({
          ...getDefaultProps(),
          isRuntimeReady: ready,
          isStartupHeld: held,
          resumedSessionData,
          onInitialResumeComplete,
        });
        useEffect(() => {
          if (
            ready &&
            !held &&
            !state.isResuming &&
            !state.isAutomaticInputBlocked
          ) {
            submitted();
          }
        }, [ready, held, state.isResuming, state.isAutomaticInputBlocked]);
        return state;
      },
      { initialProps: { ready: false, held: true } },
    );
    try {
      expect(result.current.isResuming).toBe(true);
      expect(manager.listModels).not.toHaveBeenCalled();
      rerender({ ready: true, held: true });
      expect(mockReplaceMessages).not.toHaveBeenCalled();
      expect(manager.listModels).not.toHaveBeenCalled();
      rerender({ ready: true, held: false });
      await waitFor(() => expect(manager.listModels).toHaveBeenCalledOnce());
      expect(result.current.isResuming).toBe(true);
      expect(mockConfig.setModel).not.toHaveBeenCalled();
      expect(submitted).not.toHaveBeenCalled();

      await act(async () => {
        modelsReady.resolve([testListedModel('historical-model')]);
      });
      await waitFor(() => expect(result.current.isResuming).toBe(false));
      expect(mockConfig.setModel).toHaveBeenCalledWith(
        'historical-model',
        true,
      );
      expect(manager.setModelConfig).toHaveBeenCalledWith(
        expect.objectContaining({ key: 'historical-model' }),
        expect.objectContaining({
          sampling: expect.objectContaining({ temperature: 0.6 }),
        }),
        undefined,
      );
      expect(manager.setModelConfig).toHaveBeenCalledWith(
        expect.objectContaining({ key: 'historical-model' }),
        { reasoning: { effort: 'high' } },
        undefined,
      );
      expect(manager.setModelConfig).toHaveBeenCalledWith(
        expect.objectContaining({ key: 'historical-model' }),
        { context: { contextWindow: 200000 } },
        undefined,
      );
      expect(onInitialResumeComplete).toHaveBeenCalledWith(true);
      expect(submitted).toHaveBeenCalledOnce();
      expect(
        manager.setModelConfig.mock.invocationCallOrder.at(-1),
      ).toBeLessThan(submitted.mock.invocationCallOrder[0]);
    } finally {
      await act(async () => modelsReady.resolve([]));
      unmount();
    }
  });

  // 【補足】手動再開（/resume など）の入口 loadHistoryForResume の詳細な振る舞い。戻り値は再開に成功したかどうか（boolean）。
  describe('loadHistoryForResume', () => {
    it('should return a loadHistoryForResume callback', async () => {
      const { result } = await renderHook(() =>
        useSessionResume(getDefaultProps()),
      );

      expect(result.current.loadHistoryForResume).toBeInstanceOf(Function);
    });

    // 【補足】再開したセッションに付けられていた名前（customTitle）を、ランタイム切り替えの後で通知することを確認する。
    it('reports the resumed custom title after the runtime switch', async () => {
      const onResumedCustomTitle = vi.fn();
      const { result } = await renderHook(() =>
        useSessionResume({ ...getDefaultProps(), onResumedCustomTitle }),
      );

      await act(async () => {
        await result.current.loadHistoryForResume([], {
          sessionId: 'named-session',
          messages: [],
          customTitle: 'hello-world',
        });
      });

      expect(onResumedCustomTitle).toHaveBeenCalledTimes(1);
      expect(onResumedCustomTitle).toHaveBeenCalledWith(
        'hello-world',
        'named-session',
      );
      expect(mockReplaceMessages.mock.invocationCallOrder[0]).toBeLessThan(
        onResumedCustomTitle.mock.invocationCallOrder[0],
      );
    });

    // 【補足】名前の無いセッションでも undefined で通知する（前のセッションの名前表示を消すため）。
    it('reports an undefined custom title for an unnamed session', async () => {
      const onResumedCustomTitle = vi.fn();
      const { result } = await renderHook(() =>
        useSessionResume({ ...getDefaultProps(), onResumedCustomTitle }),
      );

      await act(async () => {
        await result.current.loadHistoryForResume([], {
          sessionId: 'unnamed-session',
          messages: [],
        });
      });

      expect(onResumedCustomTitle).toHaveBeenCalledWith(
        undefined,
        'unnamed-session',
      );
    });

    // 【補足】ランタイム切り替えに失敗したら false を返し、タイトルも通知しない（実際には切り替わっていないので）。
    it('does not report a custom title when the runtime switch fails', async () => {
      const onResumedCustomTitle = vi.fn();
      mockReplaceMessages.mockRejectedValueOnce(new Error('switch failed'));
      const { result } = await renderHook(() =>
        useSessionResume({ ...getDefaultProps(), onResumedCustomTitle }),
      );

      let didResume = true;
      await act(async () => {
        didResume = await result.current.loadHistoryForResume([], {
          sessionId: 'named-session',
          messages: [],
          customTitle: 'hello-world',
        });
      });

      expect(didResume).toBe(false);
      expect(onResumedCustomTitle).not.toHaveBeenCalled();
    });

    // 【補足】正常系の総合確認: セッション ID の切り替え、統計の復元、終了メッセージのクリア、UI 履歴の一括読み込み、
    // 画面の再描画要求（requestTranscriptReplacement）、replaceMessages に渡す引数一式を確認する。
    it('should clear history and add items when loading history', async () => {
      const { result } = await renderHook(() =>
        useSessionResume(getDefaultProps()),
      );

      const uiHistory: HistoryItemWithoutId[] = [
        { type: 'user', text: 'Hello' },
        { type: 'gemini', text: 'Hi there!' },
      ];

      const resumedData: SessionResumeData = {
        sessionId: 'test-123',
        messages: [],
      };

      let didResume = false;
      await act(async () => {
        didResume = await result.current.loadHistoryForResume(
          uiHistory,
          resumedData,
        );
      });

      expect(didResume).toBe(true);
      expect(mockConfig.setSessionArtifactWorktreeStates).toHaveBeenCalledWith(
        undefined,
      );
      expect(mockConfig.setSessionId).toHaveBeenCalledWith('test-123');
      expect(sessionStatsService.hydrateFromMessages).toHaveBeenCalledWith(
        'test-123',
        [],
      );
      expect(mockSetQuittingMessages).toHaveBeenCalledWith(null);
      // Resume bulk-loads the merged history in one state update instead of
      // clearItems() + per-item addItem() calls.
      // 再開時は統合された履歴を1回の状態更新で読み込みます。
      // clearItems() や項目ごとの addItem() に分けて呼び出す必要はありません。
      expect(mockHistoryManager.loadHistoryItems).toHaveBeenCalledTimes(1);
      expect(mockHistoryManager.loadHistoryItems).toHaveBeenCalledWith([
        { type: 'user', text: 'Hello' },
        { type: 'gemini', text: 'Hi there!' },
      ]);
      expect(mockHistoryManager.addItem).not.toHaveBeenCalled();
      expect(mockRequestTranscriptReplacement).toHaveBeenCalledTimes(1);
      expect(mockReplaceMessages).toHaveBeenCalledWith([], 'test-123', {
        restoreExistingSession: true,
        sourceSessionId: undefined,
        fileHistorySnapshots: undefined,
        persistFileHistoryToTranscript: undefined,
        copyFileHistoryBackups: undefined,
        sessionPath: undefined,
        setConfigSessionId: true,
        targetWorkspaceDirectories: undefined,
        transcriptProjectRoot: undefined,
        worktreeSession: undefined,
      });
    });

    // 【補足】endOutgoingSession 指定時は、切り替え前のセッションに対して SessionEnd フック（理由: Resume）を発火してから
    // ランタイムを切り替えることを確認する。順序が逆だと、フックが新しいセッションの終了として扱われてしまう。
    it('fires SessionEnd before command-driven branch resume switches runtime state', async () => {
      const { result } = await renderHook(() =>
        useSessionResume(getDefaultProps()),
      );
      const resumedData: SessionResumeData = {
        sessionId: 'branch-session',
        messages: [],
      };

      await act(async () => {
        await result.current.loadHistoryForResume([], resumedData, {
          endOutgoingSession: true,
        });
      });

      expect(mockFireSessionEndEvent).toHaveBeenCalledWith(
        SessionEndReason.Resume,
      );
      expect(mockFireSessionEndEvent.mock.invocationCallOrder[0]).toBeLessThan(
        mockReplaceMessages.mock.invocationCallOrder[0],
      );
    });

    // 【補足】起動時の worktree 指定は、再開を 2 回呼んでも 1 回だけ、かつランタイム切り替えの後に適用されることを確認する。
    it('applies a startup worktree request once after the resumed writer switch', async () => {
      const worktreeStartupRequest = {
        kind: 'create' as const,
        name: 'explicit',
        originalCwd: '/project',
      };
      const { result } = await renderHook(() =>
        useSessionResume({
          ...getDefaultProps(),
          worktreeStartupRequest,
        }),
      );
      const resumedData: SessionResumeData = {
        sessionId: 'target-session',
        messages: [],
      };

      await act(async () => {
        await result.current.loadHistoryForResume([], resumedData);
        await result.current.loadHistoryForResume([], resumedData);
      });

      expect(mockApplyWorktreeStartupRequest).toHaveBeenCalledExactlyOnceWith(
        mockConfig,
        worktreeStartupRequest,
      );
      expect(mockReplaceMessages.mock.invocationCallOrder[0]).toBeLessThan(
        mockApplyWorktreeStartupRequest.mock.invocationCallOrder[0],
      );
    });

    // 【補足】--resume なしで worktree 指定だけがある起動では、まず新規セッションの書き込み先を用意
    // （restoreExistingSession: false）してから worktree を適用することを確認する。
    it('applies a startup worktree request after provisioning a new session writer', async () => {
      const worktreeStartupRequest = {
        kind: 'create' as const,
        name: 'initial-worktree',
        originalCwd: '/project',
      };

      await renderHook(() =>
        useSessionResume({
          ...getDefaultProps(),
          worktreeStartupRequest,
        }),
      );

      await waitFor(() => {
        expect(mockApplyWorktreeStartupRequest).toHaveBeenCalledOnce();
      });
      expect(mockReplaceMessages).toHaveBeenCalledWith([], 'current-session', {
        restoreExistingSession: false,
        persistFileHistoryToTranscript: undefined,
        copyFileHistoryBackups: undefined,
      });
      expect(mockApplyWorktreeStartupRequest).toHaveBeenCalledWith(
        mockConfig,
        worktreeStartupRequest,
      );
      expect(mockReplaceMessages.mock.invocationCallOrder[0]).toBeLessThan(
        mockApplyWorktreeStartupRequest.mock.invocationCallOrder[0],
      );
    });

    // 【補足】worktree の適用（非同期）が終わるまで isResuming=true で入力を止めることを確認する。
    it('blocks input until an initial startup worktree request settles', async () => {
      const worktreeOperation = deferred<undefined>();
      mockApplyWorktreeStartupRequest.mockReturnValueOnce(
        worktreeOperation.promise,
      );
      const worktreeStartupRequest = {
        kind: 'create' as const,
        name: 'initial-worktree',
        originalCwd: '/project',
      };

      const { result } = await renderHook(() =>
        useSessionResume({
          ...getDefaultProps(),
          worktreeStartupRequest,
        }),
      );

      const wasBlockedBeforeWorktreeSettled = result.current.isResuming;
      await waitFor(() => {
        expect(mockApplyWorktreeStartupRequest).toHaveBeenCalledOnce();
      });

      await act(async () => {
        worktreeOperation.resolve(undefined);
        await worktreeOperation.promise;
      });

      await waitFor(() => {
        expect(result.current.isResuming).toBe(false);
      });
      expect(wasBlockedBeforeWorktreeSettled).toBe(true);
    });

    // 【補足】worktree の適用に失敗したら、isResuming は false に戻す（操作はできる）が、自動入力は止めたまま
    // （isAutomaticInputBlocked=true）にし、「自動入力を一時停止した」旨の警告を出すことを確認する。
    // 意図しないディレクトリで初期プロンプトが勝手に実行されるのを防ぐため。
    it('unblocks input and reports feedback when an initial startup worktree request fails', async () => {
      const worktreeError = new Error('worktree unavailable');
      const worktreeOperation = deferred<undefined>();
      mockApplyWorktreeStartupRequest.mockReturnValueOnce(
        worktreeOperation.promise,
      );
      const emitFeedbackSpy = vi.spyOn(coreEvents, 'emitFeedback');
      const worktreeStartupRequest = {
        kind: 'create' as const,
        name: 'initial-worktree',
        originalCwd: '/project',
      };

      const { result } = await renderHook(() =>
        useSessionResume({
          ...getDefaultProps(),
          worktreeStartupRequest,
        }),
      );

      await waitFor(() => {
        expect(mockApplyWorktreeStartupRequest).toHaveBeenCalledOnce();
      });
      await act(async () => {
        worktreeOperation.reject(worktreeError);
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(emitFeedbackSpy).toHaveBeenCalledWith(
          'warning',
          expect.stringContaining('Automatic input is paused'),
          worktreeError,
        );
        expect(result.current.isResuming).toBe(false);
        expect(result.current.isAutomaticInputBlocked).toBe(true);
      });
    });

    // 【補足】--resume と worktree 指定が両方ある場合も、worktree 失敗時は同じ警告を 1 回出して自動入力を止めることを確認する。
    it('reports a failed startup worktree request once after the session has resumed', async () => {
      const worktreeError = new Error('worktree unavailable');
      mockApplyWorktreeStartupRequest.mockRejectedValueOnce(worktreeError);
      const emitFeedbackSpy = vi.spyOn(coreEvents, 'emitFeedback');
      const worktreeStartupRequest = {
        kind: 'create' as const,
        name: 'feature',
        originalCwd: '/project',
      };
      const resumedData: SessionResumeData = {
        sessionId: 'target-session',
        messages: [],
      };
      const { result } = await renderHook(() =>
        useSessionResume({
          ...getDefaultProps(),
          worktreeStartupRequest,
          resumedSessionData: resumedData,
        }),
      );

      await waitFor(() => {
        expect(mockApplyWorktreeStartupRequest).toHaveBeenCalledOnce();
        expect(emitFeedbackSpy).toHaveBeenCalledWith(
          'warning',
          expect.stringContaining('Automatic input is paused'),
          worktreeError,
        );
        expect(result.current.isResuming).toBe(false);
        expect(result.current.isAutomaticInputBlocked).toBe(true);
      });
    });

    // 【補足】モデル復元: CLI の --model 指定が無ければ、再開したセッションで使っていたモデルに戻す。
    it('restores the resumed transcript model when no CLI model override is set', async () => {
      const { result } = await renderHook(() =>
        useSessionResume(getDefaultProps()),
      );

      const resumedData: SessionResumeData = {
        sessionId: 'test-model-restore',
        messages: [],
        model: 'large-context-model',
      };

      await act(async () => {
        await result.current.loadHistoryForResume([], resumedData);
      });

      expect(mockConfig.setModel).toHaveBeenCalledWith(
        'large-context-model',
        true,
      );
    });

    // 【補足】CLI で --model を明示した場合は、そちらを優先してセッションのモデルには戻さない。
    it('keeps the CLI model override when resuming a transcript model', async () => {
      mockConfig.getCliModel.mockReturnValue('explicit-cli-model');

      const { result } = await renderHook(() =>
        useSessionResume(getDefaultProps()),
      );

      const resumedData: SessionResumeData = {
        sessionId: 'test-model-skip',
        messages: [],
        model: 'large-context-model',
      };

      await act(async () => {
        await result.current.loadHistoryForResume([], resumedData);
      });

      expect(mockConfig.setModel).not.toHaveBeenCalled();
    });

    // 【補足】コンテキストウィンドウ（一度に扱えるトークン数）も、CLI 指定が無ければセッションの値に戻す。
    it('restores the resumed context window when no CLI override is set', async () => {
      mockConfig.getAvailableContextWindows.mockReturnValue([128000, 256000]);

      const { result } = await renderHook(() =>
        useSessionResume(getDefaultProps()),
      );

      const resumedData: SessionResumeData = {
        sessionId: 'test-context-restore',
        messages: [],
        contextWindow: 256000,
      };

      await act(async () => {
        await result.current.loadHistoryForResume([], resumedData);
      });

      expect(manager.setModelConfig).toHaveBeenCalledWith(
        expect.objectContaining({ key: 'current-model' }),
        { context: { contextWindow: 256000 } },
        undefined,
      );
    });

    // 【補足】CLI でコンテキストウィンドウを指定した場合は、セッションの値で上書きしない。
    it('keeps the CLI context window override when resuming', async () => {
      mockConfig.getCliContextWindow.mockReturnValue('128000');

      const { result } = await renderHook(() =>
        useSessionResume(getDefaultProps()),
      );

      const resumedData: SessionResumeData = {
        sessionId: 'test-context-skip',
        messages: [],
        contextWindow: 256000,
      };

      await act(async () => {
        await result.current.loadHistoryForResume([], resumedData);
      });

      expect(manager.setModelConfig).not.toHaveBeenCalled();
    });

    // 【補足】会話を圧縮（compact）した境界メッセージには「圧縮後のトークン数」（postTokens）が記録されているが、
    // それを信用せず、履歴の設置とモデル復元が済んだ後に実際のプロンプトでトークン数を数え直すことを確認する。
    // モデルが変わるとトークナイザーも変わり、記録された数値が正しくなくなるため。
    it('recounts after installing history and restoring the model instead of using boundary tokens', async () => {
      const { result } = await renderHook(() =>
        useSessionResume(getDefaultProps()),
      );
      mockRefreshContextTokenCount.mockImplementationOnce(async () => {
        expect(mockReplaceMessages).toHaveBeenCalled();
        expect(mockConfig.setModel).toHaveBeenCalledWith(
          'restored-model',
          true,
        );
      });
      await act(async () => {
        await result.current.loadHistoryForResume([], {
          sessionId: 'post-compact-resume',
          model: 'restored-model',
          messages: [
            {
              type: 'system',
              subtype: 'compact_boundary',
              uuid: 'boundary',
              timestamp: '2026-01-01T00:00:00.000Z',
              compactMetadata: {
                trigger: 'manual',
                preTokens: 90000,
                postTokens: 1,
              },
            } as Message,
          ],
        });
      });
      expect(mockRefreshContextTokenCount).toHaveBeenCalledOnce();
      expect(loadLatestSessionUsage).not.toHaveBeenCalled();
      expect(
        sessionStatsService.setLastPromptTokenCount,
      ).not.toHaveBeenCalledWith(1);
    });

    // 【補足】トークン数の再計算に失敗しても、再開自体は成功（true）とし、トークン数は 0 にリセットして続行することを確認する。
    it('keeps a committed resume usable when prompt counting cannot be refreshed', async () => {
      mockRefreshContextTokenCount.mockRejectedValueOnce(
        new Error('prompt unavailable'),
      );
      const { result } = await renderHook(() =>
        useSessionResume(getDefaultProps()),
      );
      let restored = false;
      await act(async () => {
        restored = await result.current.loadHistoryForResume([], {
          sessionId: 'refresh-failed',
          messages: [],
        });
      });
      expect(restored).toBe(true);
      expect(mockHistoryManager.loadHistoryItems).toHaveBeenCalled();
      expect(sessionStatsService.setLastPromptTokenCount).toHaveBeenCalledWith(
        0,
      );
    });

    // 【補足】ランタイムの準備ができていなければ何もせず false を返す（中途半端に状態を変えない）。
    it('should not load history if runtime is not ready', async () => {
      const { result } = await renderHook(() =>
        useSessionResume({
          ...getDefaultProps(),
          isRuntimeReady: false,
        }),
      );

      const uiHistory: HistoryItemWithoutId[] = [
        { type: 'user', text: 'Hello' },
      ];
      const resumedData: SessionResumeData = {
        sessionId: 'test-123',
        messages: [],
      };

      let didResume = true;
      await act(async () => {
        didResume = await result.current.loadHistoryForResume(
          uiHistory,
          resumedData,
        );
      });

      expect(didResume).toBe(false);
      expect(mockHistoryManager.clearItems).not.toHaveBeenCalled();
      expect(mockHistoryManager.addItem).not.toHaveBeenCalled();
      expect(mockHistoryManager.loadHistoryItems).not.toHaveBeenCalled();
      expect(mockReplaceMessages).not.toHaveBeenCalled();
      expect(mockConfig.setSessionId).not.toHaveBeenCalled();
      expect(sessionStatsService.hydrateFromMessages).not.toHaveBeenCalled();
    });

    // 【補足】UI 履歴が空でも正常に再開できる（空配列で一括読み込みする）ことを確認する。
    it('should handle empty history arrays', async () => {
      const { result } = await renderHook(() =>
        useSessionResume(getDefaultProps()),
      );

      const resumedData: SessionResumeData = {
        sessionId: 'test-123',
        messages: [],
      };

      let didResume = false;
      await act(async () => {
        didResume = await result.current.loadHistoryForResume([], resumedData);
      });

      expect(didResume).toBe(true);
      expect(mockHistoryManager.loadHistoryItems).toHaveBeenCalledTimes(1);
      expect(mockHistoryManager.loadHistoryItems).toHaveBeenCalledWith([]);
      expect(mockHistoryManager.addItem).not.toHaveBeenCalled();
      expect(mockRequestTranscriptReplacement).toHaveBeenCalledTimes(1);
      expect(mockReplaceMessages).toHaveBeenCalledWith([], 'test-123', {
        restoreExistingSession: true,
        sourceSessionId: undefined,
        fileHistorySnapshots: undefined,
        persistFileHistoryToTranscript: undefined,
        copyFileHistoryBackups: undefined,
        sessionPath: undefined,
        setConfigSessionId: true,
        targetWorkspaceDirectories: undefined,
        transcriptProjectRoot: undefined,
        worktreeSession: undefined,
      });
      expect(mockConfig.setSessionId).toHaveBeenCalledWith('test-123');
      expect(sessionStatsService.hydrateFromMessages).toHaveBeenCalledWith(
        'test-123',
        [],
      );
    });

    // 【補足】ランタイムの切り替え（コミット）前に失敗したら false を返し、「再開に失敗した」エラーを表示する。
    it('returns false when replaceMessages fails', async () => {
      mockReplaceMessages.mockRejectedValueOnce(new Error('resume failed'));
      const emitFeedbackSpy = vi.spyOn(coreEvents, 'emitFeedback');
      const { result } = await renderHook(() =>
        useSessionResume(getDefaultProps()),
      );

      const resumedData: SessionResumeData = {
        sessionId: 'test-123',
        messages: [],
      };

      let didResume = true;
      await act(async () => {
        didResume = await result.current.loadHistoryForResume([], resumedData);
      });

      expect(didResume).toBe(false);
      expect(emitFeedbackSpy).toHaveBeenCalledWith(
        'error',
        'Failed to resume session. Please try again.',
        expect.any(Error),
      );
    });

    // 【補足】ランタイム切り替え後に画面の更新だけが失敗した場合は、セッション自体は切り替わっているので true を返し、
    // 「再開はしたが画面の更新が完了しなかった」という警告にとどめる。false を返すと呼び出し側が再開失敗と誤解する。
    it('returns true when interface refresh fails after the runtime switch commits', async () => {
      const refreshError = new Error('terminal refresh failed');
      mockRequestTranscriptReplacement.mockImplementationOnce(() => {
        throw refreshError;
      });
      const emitFeedbackSpy = vi.spyOn(coreEvents, 'emitFeedback');
      const { result } = await renderHook(() =>
        useSessionResume(getDefaultProps()),
      );
      const resumedData: SessionResumeData = {
        sessionId: 'committed-session',
        messages: [],
      };

      let didResume = false;
      await act(async () => {
        didResume = await result.current.loadHistoryForResume([], resumedData);
      });

      expect(didResume).toBe(true);
      expect(mockConfig.setSessionId).toHaveBeenCalledWith('committed-session');
      expect(emitFeedbackSpy).toHaveBeenCalledWith(
        'warning',
        'The session resumed, but the interface could not finish refreshing.',
        refreshError,
      );
    });

    // 【補足】さらに、その警告の表示処理まで例外を投げた場合でも true を返し、例外を外に漏らさないことを確認する。
    it('returns true when post-commit feedback rendering also fails', async () => {
      const refreshError = new Error('history rendering failed');
      const feedbackError = new Error('warning rendering failed');
      mockHistoryManager.loadHistoryItems = vi.fn(() => {
        throw refreshError;
      });
      const feedbackListener = vi.fn(() => {
        throw feedbackError;
      });
      coreEvents.on(CoreEvent.UserFeedback, feedbackListener);
      const { result } = await renderHook(() =>
        useSessionResume(getDefaultProps()),
      );
      const resumedData: SessionResumeData = {
        sessionId: 'committed-session',
        messages: [],
      };
      const uiHistory: HistoryItemWithoutId[] = [
        { type: 'user', text: 'Hello' },
      ];

      let didResume = false;
      try {
        await act(async () => {
          didResume = await result.current.loadHistoryForResume(
            uiHistory,
            resumedData,
          );
        });
      } finally {
        coreEvents.off(CoreEvent.UserFeedback, feedbackListener);
      }

      expect(didResume).toBe(true);
      expect(mockConfig.setSessionId).toHaveBeenCalledWith('committed-session');
      expect(feedbackListener).toHaveBeenCalledTimes(1);
    });

    // 【補足】フォーク（分岐）したセッションを再開する場合、サブエージェント記録と計画（plan）ファイルは
    // 分岐元のセッション（sourceSessionId）から読み込み、新しいセッション ID へ引き継ぐことを確認する。
    it('uses the source session when loading a forked session', async () => {
      const loadSubagentHistorySpy = vi
        .spyOn(subagentResume, 'loadResumedSubagentHistory')
        .mockResolvedValueOnce([]);
      const mockPlanStateManager = {
        copyPlanForResume: vi.fn().mockResolvedValue(undefined),
      };
      const configWithPlans = {
        ...mockConfig,
        storage: {
          getPlansDir: vi.fn().mockReturnValue('/plans'),
        },
        getSessionId: vi.fn().mockReturnValue('fork-target'),
        planStateManager: mockPlanStateManager,
      };

      const { result } = await renderHook(() =>
        useSessionResume({
          ...getDefaultProps(),
          config: configWithPlans as unknown as Config,
        }),
      );

      const resumedData: SessionResumeData = {
        sessionId: 'fork-target',
        sourceSessionId: 'source-session',
        sessionPath: '/artifact-bucket/fork-target.jsonl',
        sourceSessionPath: '/legacy-bucket/source-session.jsonl',
        messages: [],
      };

      await act(async () => {
        await result.current.loadHistoryForResume([], resumedData);
      });

      expect(mockReplaceMessages).toHaveBeenCalledWith([], 'fork-target', {
        restoreExistingSession: true,
        sourceSessionId: 'source-session',
        fileHistorySnapshots: undefined,
        persistFileHistoryToTranscript: undefined,
        copyFileHistoryBackups: undefined,
        sessionPath: '/artifact-bucket/fork-target.jsonl',
        setConfigSessionId: true,
        targetWorkspaceDirectories: undefined,
        transcriptProjectRoot: undefined,
      });
      expect(loadSubagentHistorySpy).toHaveBeenCalledWith(
        '/artifact-project',
        'source-session',
        '/legacy-bucket/source-session.jsonl',
      );
      expect(mockPlanStateManager.copyPlanForResume).toHaveBeenCalledWith(
        [],
        'source-session',
        'fork-target',
        '/plans',
      );
    });

    // 【補足】フォーク用の transcript が既に書き出し済み（forkTranscriptPath あり）なら、ファイル変更履歴の
    // スナップショットを再度書き込んだりバックアップをコピーしたりしない（二重記録を防ぐ）。
    it('skips file-history persistence when resuming a prewritten fork transcript', async () => {
      vi.spyOn(
        subagentResume,
        'loadResumedSubagentHistory',
      ).mockResolvedValueOnce([]);
      const mockPlanStateManager = {
        copyPlanForResume: vi.fn().mockResolvedValue(undefined),
      };
      const configWithPlans = {
        ...mockConfig,
        storage: {
          getPlansDir: vi.fn().mockReturnValue('/plans'),
        },
        getSessionId: vi.fn().mockReturnValue('fork-target'),
        planStateManager: mockPlanStateManager,
      };
      const { result } = await renderHook(() =>
        useSessionResume({
          ...getDefaultProps(),
          config: configWithPlans as unknown as Config,
        }),
      );
      const snapshots = [{ messageId: 'm1', trackedFileBackups: {} }] as never;

      const resumedData: SessionResumeData = {
        sessionId: 'fork-target',
        sourceSessionId: 'source-session',
        sessionPath: '/artifact-bucket/fork-target.jsonl',
        sourceSessionPath: '/legacy-bucket/source-session.jsonl',
        forkTranscriptPath: '/artifact-bucket/fork-target.jsonl',
        messages: [],
        fileHistorySnapshots: snapshots,
      };

      await act(async () => {
        await result.current.loadHistoryForResume([], resumedData);
      });

      expect(mockReplaceMessages).toHaveBeenCalledWith(
        [],
        'fork-target',
        expect.objectContaining({
          fileHistorySnapshots: snapshots,
          persistFileHistoryToTranscript: false,
          copyFileHistoryBackups: false,
        }),
      );
    });

    // 【補足】再開したセッションで追加されていた作業ディレクトリは、現在のワークスペースに直接追加せず
    // （addDirectories を呼ばず）、replaceMessages の引数として切り替え処理の中でまとめて反映する。
    // 切り替えに失敗したときに、現在のセッションのワークスペースだけが変わってしまうのを防ぐため。
    it('passes restored directories to the writer transaction without changing the outgoing workspace', async () => {
      const mockAddDirectories = vi
        .fn()
        .mockReturnValue({ added: [], failed: [] });
      const mockWorkspaceContext = {
        addDirectories: mockAddDirectories,
      };
      const configWithWorkspace = {
        ...mockConfig,
        getWorkspaceContext: vi.fn().mockReturnValue(mockWorkspaceContext),
      };

      const { result } = await renderHook(() =>
        useSessionResume({
          ...getDefaultProps(),
          config: configWithWorkspace as unknown as Config,
        }),
      );

      const resumedData: SessionResumeData = {
        sessionId: 'test-123',
        messages: [],
        directories: ['/restored/dir1', '/restored/dir2'],
      };

      await act(async () => {
        await result.current.loadHistoryForResume([], resumedData);
      });

      expect(mockAddDirectories).not.toHaveBeenCalled();
      expect(mockReplaceMessages).toHaveBeenCalledWith([], 'test-123', {
        restoreExistingSession: true,
        sourceSessionId: undefined,
        fileHistorySnapshots: undefined,
        persistFileHistoryToTranscript: undefined,
        copyFileHistoryBackups: undefined,
        sessionPath: undefined,
        setConfigSessionId: true,
        targetWorkspaceDirectories: ['/restored/dir1', '/restored/dir2'],
        transcriptProjectRoot: undefined,
        worktreeSession: undefined,
      });
    });

    // 【補足】追加ディレクトリの記録が無ければ、何も追加しない。
    it('should not call addDirectories when no directories in resumed session', async () => {
      const mockAddDirectories = vi.fn();
      const mockWorkspaceContext = {
        addDirectories: mockAddDirectories,
      };
      const configWithWorkspace = {
        ...mockConfig,
        getWorkspaceContext: vi.fn().mockReturnValue(mockWorkspaceContext),
      };

      const { result } = await renderHook(() =>
        useSessionResume({
          ...getDefaultProps(),
          config: configWithWorkspace as unknown as Config,
        }),
      );

      const resumedData: SessionResumeData = {
        sessionId: 'test-123',
        messages: [],
      };

      await act(async () => {
        await result.current.loadHistoryForResume([], resumedData);
      });

      expect(mockAddDirectories).not.toHaveBeenCalled();
    });

    // 【補足】サブエージェントの実行記録は、それを起動した Agent ツール呼び出し（callId が一致する tool_group）に結合される。
    // 新しい行として末尾に追加されるのではなく、該当ツールの表示（resultDisplay）に進捗情報として入ることを確認する。
    it('anchors resumed subagent history after the matching tool group', async () => {
      vi.spyOn(
        subagentResume,
        'loadResumedSubagentHistory',
      ).mockResolvedValueOnce([
        {
          agentName: 'Explorer',
          parentToolUseId: 'toolu-agent-1',
          progress: {
            isSubagentProgress: true,
            agentName: 'Explorer',
            recentActivity: [],
            state: 'completed',
            result: 'Workspace inspected.',
          },
        },
      ]);

      const { result } = await renderHook(() =>
        useSessionResume(getDefaultProps()),
      );

      const uiHistory: HistoryItemWithoutId[] = [
        { type: 'user', text: '用一个subagent看下当前文件夹里有什么' },
        {
          type: 'tool_group',
          tools: [
            {
              callId: 'toolu-agent-1',
              name: 'Agent',
              description: '',
              resultDisplay: undefined,
              status: CoreToolCallStatus.Success,
              confirmationDetails: undefined,
            },
          ],
        },
        { type: 'gemini', text: '当前目录是一个 monorepo。' },
      ];

      const resumedData: SessionResumeData = {
        sessionId: 'test-123',
        messages: [],
      };

      await act(async () => {
        await result.current.loadHistoryForResume(uiHistory, resumedData);
      });

      const loadedItems = (
        mockHistoryManager.loadHistoryItems as ReturnType<typeof vi.fn>
      ).mock.calls[0]?.[0];
      expect(loadedItems).toHaveLength(3);
      expect(loadedItems[0]).toEqual(uiHistory[0]);
      expect(loadedItems[1]).toEqual(
        expect.objectContaining({
          type: 'tool_group',
          tools: [
            expect.objectContaining({
              callId: 'toolu-agent-1',
              kind: 'agent',
              resultDisplay: expect.objectContaining({
                isSubagentProgress: true,
                agentName: 'Explorer',
                state: 'completed',
                result: 'Workspace inspected.',
              }),
            }),
          ],
        }),
      );
      expect(loadedItems[2]).toEqual(uiHistory[2]);
    });

    // 【補足】親の Agent ツールがキャンセル（Error 状態）だった場合も、ステータスは Error のまま残しつつ、
    // サブエージェントの詳細（実行したツールの履歴 subagentHistory）は結合して表示できることを確認する。
    it('keeps cancelled parent Agent results as errors while attaching resumed subagent details', async () => {
      vi.spyOn(
        subagentResume,
        'loadResumedSubagentHistory',
      ).mockResolvedValueOnce([
        {
          agentName: 'Explorer',
          parentToolUseId: 'toolu-agent-1',
          progress: {
            isSubagentProgress: true,
            agentName: 'Explorer',
            recentActivity: [
              {
                id: 'read-package',
                type: 'tool_call',
                status: 'completed',
                content: 'Read',
                displayName: 'Read',
                description: 'package.json',
              },
            ],
            state: 'completed',
            result: 'Workspace inspected.',
          },
        },
      ]);

      const { result } = await renderHook(() =>
        useSessionResume(getDefaultProps()),
      );

      const uiHistory: HistoryItemWithoutId[] = [
        { type: 'user', text: '演示一下并行 subagent' },
        {
          type: 'tool_group',
          tools: [
            {
              callId: 'toolu-agent-1',
              name: 'Agent',
              description: '',
              resultDisplay: REJECT_MESSAGE,
              status: CoreToolCallStatus.Error,
              confirmationDetails: undefined,
            },
          ],
        },
      ];

      const resumedData: SessionResumeData = {
        sessionId: 'test-123',
        messages: [],
      };

      await act(async () => {
        await result.current.loadHistoryForResume(uiHistory, resumedData);
      });

      const loadedItems = (
        mockHistoryManager.loadHistoryItems as ReturnType<typeof vi.fn>
      ).mock.calls[0]?.[0];
      expect(loadedItems).toHaveLength(2);
      expect(loadedItems[0]).toEqual(uiHistory[0]);
      expect(loadedItems[1]).toEqual(
        expect.objectContaining({
          type: 'tool_group',
          tools: [
            expect.objectContaining({
              callId: 'toolu-agent-1',
              kind: 'agent',
              status: CoreToolCallStatus.Error,
              resultDisplay: expect.objectContaining({
                isSubagentProgress: true,
                agentName: 'Explorer',
                state: 'completed',
                result: 'Workspace inspected.',
              }),
              subagentHistory: [
                expect.objectContaining({
                  id: 'read-package',
                  status: 'completed',
                }),
              ],
            }),
          ],
        }),
      );
    });

    // 【補足】並列に起動した 3 つのサブエージェント（隣り合う 3 つの tool_group）が 1 つにまとめられず、
    // それぞれ別の項目として、各自の記録（completed / cancelled）と正しく対応付けられることを確認する。
    it('preserves adjacent resumed Agent tool groups as separate transcript entries', async () => {
      vi.spyOn(
        subagentResume,
        'loadResumedSubagentHistory',
      ).mockResolvedValueOnce([
        {
          agentName: 'Explorer',
          parentToolUseId: 'toolu-agent-1',
          progress: {
            isSubagentProgress: true,
            agentName: 'Explorer',
            recentActivity: [],
            state: 'completed',
            result: '技术栈已检查。',
          },
        },
        {
          agentName: 'Explorer',
          parentToolUseId: 'toolu-agent-2',
          progress: {
            isSubagentProgress: true,
            agentName: 'Explorer',
            recentActivity: [],
            state: 'cancelled',
            result: 'Operation cancelled by user',
          },
        },
        {
          agentName: 'Explorer',
          parentToolUseId: 'toolu-agent-3',
          progress: {
            isSubagentProgress: true,
            agentName: 'Explorer',
            recentActivity: [],
            state: 'cancelled',
            result: 'Operation cancelled by user',
          },
        },
      ]);

      const { result } = await renderHook(() =>
        useSessionResume(getDefaultProps()),
      );

      const createCancelledAgentGroup = (
        callId: string,
      ): HistoryItemWithoutId => ({
        type: 'tool_group',
        tools: [
          {
            callId,
            name: 'Agent',
            description: '',
            resultDisplay: REJECT_MESSAGE,
            status: CoreToolCallStatus.Error,
            confirmationDetails: undefined,
          },
        ],
      });

      const uiHistory: HistoryItemWithoutId[] = [
        { type: 'user', text: '演示一下并行 subagent' },
        { type: 'gemini', text: '我会同时启动 3 个 Explore 子代理。' },
        createCancelledAgentGroup('toolu-agent-1'),
        createCancelledAgentGroup('toolu-agent-2'),
        createCancelledAgentGroup('toolu-agent-3'),
      ];

      const resumedData: SessionResumeData = {
        sessionId: 'test-123',
        messages: [],
      };

      await act(async () => {
        await result.current.loadHistoryForResume(uiHistory, resumedData);
      });

      const loadedItems = (
        mockHistoryManager.loadHistoryItems as ReturnType<typeof vi.fn>
      ).mock.calls[0]?.[0];
      expect(loadedItems).toHaveLength(5);
      expect(mockHistoryManager.loadHistoryItems).toHaveBeenCalledTimes(1);
      expect(loadedItems[2]).toEqual(
        expect.objectContaining({
          type: 'tool_group',
          tools: [
            expect.objectContaining({
              callId: 'toolu-agent-1',
              status: CoreToolCallStatus.Error,
              resultDisplay: expect.objectContaining({
                state: 'completed',
              }),
            }),
          ],
        }),
      );
      expect(loadedItems[3]).toEqual(
        expect.objectContaining({
          type: 'tool_group',
          tools: [
            expect.objectContaining({
              callId: 'toolu-agent-2',
              status: CoreToolCallStatus.Error,
              resultDisplay: expect.objectContaining({
                state: 'cancelled',
              }),
            }),
          ],
        }),
      );
      expect(loadedItems[4]).toEqual(
        expect.objectContaining({
          type: 'tool_group',
          tools: [
            expect.objectContaining({
              callId: 'toolu-agent-3',
              status: CoreToolCallStatus.Error,
              resultDisplay: expect.objectContaining({
                state: 'cancelled',
              }),
            }),
          ],
        }),
      );
    });

    // 【補足】対応する親ツールが UI 履歴に無い（例: 会話の圧縮で消えた【推測】）場合は、サブエージェント記録を宙に浮いた形で追加しない。
    it('does not append resumed subagent history when the parent tool group is missing from resumed ui history', async () => {
      vi.spyOn(
        subagentResume,
        'loadResumedSubagentHistory',
      ).mockResolvedValueOnce([
        {
          agentName: 'Explorer',
          parentToolUseId: 'toolu-agent-1',
          progress: {
            isSubagentProgress: true,
            agentName: 'Explorer',
            recentActivity: [],
            state: 'completed',
            result: 'Workspace inspected.',
          },
        },
      ]);

      const { result } = await renderHook(() =>
        useSessionResume(getDefaultProps()),
      );

      const uiHistory: HistoryItemWithoutId[] = [
        { type: 'user', text: '继续' },
        { type: 'gemini', text: '当前目录是一个 monorepo。' },
      ];

      const resumedData: SessionResumeData = {
        sessionId: 'test-123',
        messages: [],
      };

      await act(async () => {
        await result.current.loadHistoryForResume(uiHistory, resumedData);
      });

      const loadedItems = (
        mockHistoryManager.loadHistoryItems as ReturnType<typeof vi.fn>
      ).mock.calls[0]?.[0];
      expect(loadedItems).toEqual(uiHistory);
    });
  });

  // 【補足】loadHistoryForResume は useCallback で作られる。依存値が同じなら同じ関数参照を返し（無駄な再描画を防ぐ）、
  // config が変わったら作り直す（古い config を使い続けないため）ことを確認する。
  describe('callback stability', () => {
    it('should maintain stable loadHistoryForResume reference across renders', async () => {
      const { result, rerender } = await renderHook(() =>
        useSessionResume(getDefaultProps()),
      );

      const initialCallback = result.current.loadHistoryForResume;

      rerender();

      expect(result.current.loadHistoryForResume).toBe(initialCallback);
    });

    it('should update callback when config changes', async () => {
      const { result, rerender } = await renderHook(
        ({ config }: { config: Config }) =>
          useSessionResume({
            ...getDefaultProps(),
            config,
          }),
        {
          initialProps: { config: mockConfig as unknown as Config },
        },
      );

      const initialCallback = result.current.loadHistoryForResume;

      const newMockConfig = {};

      rerender({ config: newMockConfig as unknown as Config });

      expect(result.current.loadHistoryForResume).not.toBe(initialCallback);
    });
  });

  // 【補足】起動時の --resume（resumedSessionData あり）による自動再開の振る舞い。
  describe('automatic resume on mount', () => {
    // 【補足】再開完了後は、フックが余計な再描画を発生させないことを確認する。
    // 親の表示更新（ストリーミング中の思考テキストなど）1 回につき描画が 2 回（初期値 → 新しい値）だけ起きることで判定している。
    it('settles display updates after resume without scheduling another render', async () => {
      const resumedSessionData: SessionResumeData = {
        sessionId: 'resumed-session',
        messages: [],
      };
      const renders = vi.fn();
      const { result, rerender, unmount } = await renderHook(
        ({ text }: { text: string }) => {
          const [displayText, setDisplayText] = useState(text);
          const resume = useSessionResume({
            ...getDefaultProps(),
            resumedSessionData,
            replaceMessages: (...args) => mockReplaceMessages(...args),
          });
          useLayoutEffect(() => {
            setDisplayText(text);
          }, [text]);
          renders(displayText);
          return resume;
        },
        { initialProps: { text: '' } },
      );
      await waitFor(() => expect(result.current.isResuming).toBe(false));
      renders.mockClear();

      rerender({ text: 'streamed thinking' });

      expect(renders.mock.calls).toEqual([[''], ['streamed thinking']]);
      expect(mockReplaceMessages).toHaveBeenCalledOnce();
      unmount();
    });

    // 【補足】再開データが無ければ何もしない。
    it('should not resume when resumedSessionData is not provided', async () => {
      await renderHook(() => useSessionResume(getDefaultProps()));

      expect(mockHistoryManager.clearItems).not.toHaveBeenCalled();
      expect(mockHistoryManager.addItem).not.toHaveBeenCalled();
      expect(mockReplaceMessages).not.toHaveBeenCalled();
    });

    // 【補足】起動が保留中（isStartupHeld: 認証ダイアログ表示中など）の間は再開を始めない。
    it('should not resume when user is authenticating', async () => {
      const conversation: LegacyResumeConversation = {
        sessionId: 'auto-resume-123',
        projectHash: 'project-123',
        startTime: '2025-01-01T00:00:00Z',
        lastUpdated: '2025-01-01T01:00:00Z',
        messages: [
          {
            id: 'msg-1',
            timestamp: '2025-01-01T00:01:00Z',
            content: 'Test message',
            type: 'user',
          },
        ],
      };

      await renderHook(() =>
        useSessionResume({
          ...getDefaultProps(),
          resumedSessionData: {
            sessionId: conversation.sessionId,
            messages: toMessages(conversation),
          },
          isStartupHeld: true,
        }),
      );

      expect(mockHistoryManager.clearItems).not.toHaveBeenCalled();
      expect(mockHistoryManager.addItem).not.toHaveBeenCalled();
      expect(mockReplaceMessages).not.toHaveBeenCalled();
    });

    // 【補足】ランタイムの準備ができていない間も再開を始めない。
    it('should not resume when runtime is not ready', async () => {
      const conversation: LegacyResumeConversation = {
        sessionId: 'auto-resume-123',
        projectHash: 'project-123',
        startTime: '2025-01-01T00:00:00Z',
        lastUpdated: '2025-01-01T01:00:00Z',
        messages: [
          {
            id: 'msg-1',
            timestamp: '2025-01-01T00:01:00Z',
            content: 'Test message',
            type: 'user',
          },
        ],
      };

      await renderHook(() =>
        useSessionResume({
          ...getDefaultProps(),
          resumedSessionData: {
            sessionId: conversation.sessionId,
            messages: toMessages(conversation),
          },
          isRuntimeReady: false,
        }),
      );

      expect(mockHistoryManager.clearItems).not.toHaveBeenCalled();
      expect(mockHistoryManager.addItem).not.toHaveBeenCalled();
      expect(mockReplaceMessages).not.toHaveBeenCalled();
    });

    // 【補足】条件が揃えば自動で再開し、メッセージが UI 履歴（user / gemini の表示項目）に変換されて 1 回で読み込まれることを確認する。
    it('should automatically resume session when resumedSessionData is provided', async () => {
      const conversation: LegacyResumeConversation = {
        sessionId: 'auto-resume-123',
        projectHash: 'project-123',
        startTime: '2025-01-01T00:00:00Z',
        lastUpdated: '2025-01-01T01:00:00Z',
        messages: [
          {
            id: 'msg-1',
            timestamp: '2025-01-01T00:01:00Z',
            content: 'Hello from resumed session',
            type: 'user',
          },
          {
            id: 'msg-2',
            timestamp: '2025-01-01T00:02:00Z',
            content: 'Welcome back!',
            type: 'gemini',
          },
        ],
      };

      await act(async () => {
        await renderHook(() =>
          useSessionResume({
            ...getDefaultProps(),
            resumedSessionData: {
              sessionId: conversation.sessionId,
              messages: toMessages(conversation),
            },
          }),
        );
      });

      await waitFor(() => {
        expect(mockHistoryManager.loadHistoryItems).toHaveBeenCalled();
      });

      expect(mockConfig.setSessionId).toHaveBeenCalledWith('auto-resume-123');
      expect(sessionStatsService.hydrateFromMessages).toHaveBeenCalledWith(
        conversation.sessionId,
        toMessages(conversation),
      );
      expect(mockHistoryManager.loadHistoryItems).toHaveBeenCalledTimes(1);
      expect(mockHistoryManager.loadHistoryItems).toHaveBeenCalledWith([
        { type: 'user', text: 'Hello from resumed session' },
        { type: 'gemini', text: 'Welcome back!' },
      ]);
      expect(mockRequestTranscriptReplacement).toHaveBeenCalledTimes(1);
      expect(mockReplaceMessages).toHaveBeenCalledTimes(1);
    });

    // 【補足】再開後に props（コールバック）が変わって effect が再実行されても、再開を繰り返さないことを確認する。
    // 繰り返すと、ユーザーが再開後に話した内容が古い履歴で上書きされてしまう。
    it('should only resume once even if props change', async () => {
      const conversation: LegacyResumeConversation = {
        sessionId: 'auto-resume-123',
        projectHash: 'project-123',
        startTime: '2025-01-01T00:00:00Z',
        lastUpdated: '2025-01-01T01:00:00Z',
        messages: [
          {
            id: 'msg-1',
            timestamp: '2025-01-01T00:01:00Z',
            content: 'Test message',
            type: 'user',
          },
        ],
      };

      let rerenderFunc: (props: {
        requestTranscriptReplacement: () => void;
      }) => void;
      await act(async () => {
        const { rerender } = await renderHook(
          ({
            requestTranscriptReplacement,
          }: {
            requestTranscriptReplacement: () => void;
          }) =>
            useSessionResume({
              ...getDefaultProps(),
              requestTranscriptReplacement,
              resumedSessionData: {
                sessionId: conversation.sessionId,
                messages: toMessages(conversation),
              },
            }),
          {
            initialProps: {
              requestTranscriptReplacement:
                mockRequestTranscriptReplacement as () => void,
            },
          },
        );
        rerenderFunc = rerender;
      });

      await waitFor(() => {
        expect(mockHistoryManager.loadHistoryItems).toHaveBeenCalled();
      });

      const loadHistoryItemsCallCount = (
        mockHistoryManager.loadHistoryItems as ReturnType<typeof vi.fn>
      ).mock.calls.length;

      // Rerender with a different transcript replacement callback.
      // トランスクリプトを置き換えるコールバックを変更し、再描画します。
      const newRequestTranscriptReplacement = vi.fn();
      await act(async () => {
        rerenderFunc({
          requestTranscriptReplacement: newRequestTranscriptReplacement,
        });
      });

      // Should not resume again
      // 再開処理が繰り返されないはずです。
      expect(mockHistoryManager.loadHistoryItems).toHaveBeenCalledTimes(
        loadHistoryItemsCallCount,
      );
    });

    // 【補足】'/help' のようなスラッシュコマンドのユーザー入力も、通常のユーザーメッセージとして履歴に復元されることを確認する。
    it('should convert session messages correctly during auto-resume', async () => {
      const conversation: LegacyResumeConversation = {
        sessionId: 'auto-resume-with-tools',
        projectHash: 'project-123',
        startTime: '2025-01-01T00:00:00Z',
        lastUpdated: '2025-01-01T01:00:00Z',
        messages: [
          {
            id: 'msg-1',
            timestamp: '2025-01-01T00:01:00Z',
            content: '/help',
            type: 'user',
          },
          {
            id: 'msg-2',
            timestamp: '2025-01-01T00:02:00Z',
            content: 'Regular message',
            type: 'user',
          },
        ],
      };

      await act(async () => {
        await renderHook(() =>
          useSessionResume({
            ...getDefaultProps(),
            resumedSessionData: {
              sessionId: conversation.sessionId,
              messages: toMessages(conversation),
            },
          }),
        );
      });

      await waitFor(() => {
        expect(mockReplaceMessages).toHaveBeenCalled();
      });

      expect(mockHistoryManager.loadHistoryItems).toHaveBeenCalledTimes(1);
      expect(mockHistoryManager.loadHistoryItems).toHaveBeenCalledWith([
        { type: 'user', text: '/help' },
        { type: 'user', text: 'Regular message' },
      ]);
    });
  });
});
