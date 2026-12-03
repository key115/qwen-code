/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '../../test-utils/render.js';
import { act } from 'react';
import { useSessionBrowser } from './useSessionBrowser.js';
import {
  SessionSelector,
  SessionError,
  type SessionInfo,
  convertMessagesToHistoryFormats,
} from '../../utils/sessionUtils.js';
import {
  type Config,
  createUserMessage,
  createAssistantMessage,
  cloneUsage,
  ForkSessionService,
} from '@qwen-code/core';
import { coreEvents } from '@qwen-code/core';
import { applyWorktreeStartupRequest } from '../../utils/worktreeStartupRequest.js';

// 【補足】このファイルの役割: useSessionBrowser.ts（AppContainer.tsx から呼ばれる）の単体テスト。
// useSessionBrowser は /resume・/continue・フォーク（会話の分岐）などで過去のセッションを選んで再開するための
// セッションブラウザーの開閉状態と、再開・削除処理（handleResumeSession / handleDeleteSession）を提供する。
// セッションの検索（SessionSelector）、ワークツリー（git worktree）の所有権、フォーク作成（ForkSessionService）は
// すべてモックにし、「どの関数がどの引数で呼ばれるか」「失敗時にどう通知するか」を検証する。
// 末尾の describe は、保存済みメッセージを UI 履歴形式へ変換する convertMessagesToHistoryFormats のテスト。
// 
// 【補足】ワークツリーの所有権解放関数のモック。vi.mock のファクトリから参照するため vi.hoisted で先に作る。
const worktreeOwnershipMocks = vi.hoisted(() => ({
  releasePersistedWorktreeSessionOwnership: vi.fn(),
}));

// Mock modules
// モジュールをモックに差し替えます。
// 【補足】SessionSelector はクラスなので vi.fn() に置き換え、beforeEach で new された時に返す偽インスタンスを設定する。
vi.mock('../../utils/sessionUtils.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../utils/sessionUtils.js')>();
  return {
    ...actual,
    SessionSelector: vi.fn(),
  };
});
vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/core')>();
  return {
    ...actual,
    releasePersistedWorktreeSessionOwnership:
      worktreeOwnershipMocks.releasePersistedWorktreeSessionOwnership,
  };
});
vi.mock('../../utils/worktreeStartupRequest.js', () => ({
  applyWorktreeStartupRequest: vi.fn(),
}));

// 【補足】再開対象のセッション ID と、「現在開いているセッション」の ID。
const MOCKED_SESSION_ID = 'test-session-123';
const MOCKED_CURRENT_SESSION_ID = 'current-session-id';

describe('useSessionBrowser', () => {
  const mockedSessionSelector = vi.mocked(SessionSelector);
  const mockResolveSession = vi.fn();
  const mockResolveSelectedSession = vi.fn();
  const mockResolveLatestSession = vi.fn();

  // 【補足】useSessionBrowser が使う Config のメソッドだけを持つ偽 Config。
  // topicState は会話の話題（トピック）の状態で、セッション切替時にリセット・設定される。
  const mockConfig = {
    persistSessionTitle: vi.fn().mockResolvedValue(undefined),
    setSessionId: vi.fn(),
    getSessionId: vi.fn(),
    getProjectRoot: vi.fn(),
    getSessionArtifactProjectRoot: vi.fn(),
    getTranscriptStore: vi.fn(),
    getWorktreeSettings: vi.fn(),
    topicState: {
      setTopic: vi.fn(),
      getTopic: vi.fn(),
      getIntent: vi.fn(),
      reset: vi.fn(),
    },
  } as unknown as Config;

  // 【補足】読み込んだ履歴を実際に画面・ランタイムへ反映するコールバック（本番は AppContainer.tsx 側）。
  // true を返すと「再開成功」、false だと「再開を取りやめた」を意味する。
  const mockOnLoadHistory = vi.fn().mockResolvedValue(true);

  // 【補足】resetAllMocks で実装ごとリセットした後、各モックの既定の戻り値を設定し直す。
  // coreEvents.emitFeedback（ユーザーへのエラー/情報通知）はスパイして呼び出しを検証できるようにする。
  beforeEach(() => {
    vi.resetAllMocks();
    worktreeOwnershipMocks.releasePersistedWorktreeSessionOwnership.mockResolvedValue(
      undefined,
    );
    vi.spyOn(coreEvents, 'emitFeedback').mockImplementation(() => {});
    mockOnLoadHistory.mockResolvedValue(true);
    vi.mocked(applyWorktreeStartupRequest).mockResolvedValue(undefined);
    vi.mocked(mockConfig.getSessionId).mockReturnValue(
      MOCKED_CURRENT_SESSION_ID,
    );
    vi.mocked(mockConfig.getWorktreeSettings).mockReturnValue(undefined);
    vi.mocked(mockConfig.getSessionArtifactProjectRoot).mockReturnValue(
      '/target-project',
    );
    mockedSessionSelector.mockImplementation(
      () =>
        ({
          resolveSession: mockResolveSession,
          resolveSelectedSession: mockResolveSelectedSession,
          resolveLatestSession: mockResolveLatestSession,
        }) as unknown as InstanceType<typeof SessionSelector>,
    );
  });

  // 【補足】選択したセッションを解決→履歴読み込み→ブラウザーを閉じる、という正常系の流れ。
  it('should successfully resume a session', async () => {
    const mockSession = {
      id: MOCKED_SESSION_ID,
      fileName: 'session.jsonl',
    } as SessionInfo;
    mockResolveSelectedSession.mockResolvedValue({
      sessionPath: '/tmp/session.jsonl',
      messages: [createUserMessage('Hello')],
      directories: ['/tmp'],
      sessionInfo: mockSession,
    });

    const { result } = await renderHook(() =>
      useSessionBrowser(mockConfig, mockOnLoadHistory),
    );

    await act(async () => {
      await result.current.handleResumeSession(mockSession);
    });
    expect(mockResolveSelectedSession).toHaveBeenCalledWith(mockSession);
    expect(result.current.isSessionBrowserOpen).toBe(false);
    expect(mockOnLoadHistory).toHaveBeenCalled();
  });

  // 【補足】ブラウザーを開くときに指定したワークツリー作成要求が、再開処理（onLoadHistory の第 3 引数）にそのまま渡されること。
  // ここで先に applyWorktreeStartupRequest を実行しない（再開処理側に一括して任せる）ことも確認する。
  it('passes a browser-selected worktree request into the resume transaction', async () => {
    const onResumeError = vi.fn();
    const mockSession = {
      id: MOCKED_SESSION_ID,
      fileName: 'session.jsonl',
    } as SessionInfo;
    mockResolveSelectedSession.mockResolvedValue({
      sessionPath: '/tmp/session.jsonl',
      messages: [createUserMessage('Hello')],
      directories: ['/tmp'],
      sessionInfo: mockSession,
    });
    const { result } = await renderHook(() =>
      useSessionBrowser(mockConfig, mockOnLoadHistory, onResumeError),
    );

    await act(async () => {
      result.current.openSessionBrowser({
        worktreeStartupRequest: {
          kind: 'create',
          name: 'feature-login',
          originalCwd: '/tmp',
        },
      });
    });
    await act(async () => {
      await result.current.handleResumeSession(mockSession);
    });

    expect(mockOnLoadHistory).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({ sessionId: MOCKED_SESSION_ID }),
      expect.objectContaining({
        worktreeStartupRequest: {
          kind: 'create',
          name: 'feature-login',
          originalCwd: '/tmp',
        },
      }),
    );
    expect(applyWorktreeStartupRequest).not.toHaveBeenCalled();
    expect(onResumeError).not.toHaveBeenCalled();
  });

  // 【補足】プレビュー表示で既に読み込んだ結果を第 2 引数で渡せば、ファイルを再度読み直さない（resolveSelectedSession を呼ばない）こと。
  it('reuses a session result already loaded by preview', async () => {
    const mockSession = {
      id: MOCKED_SESSION_ID,
      fileName: 'session.jsonl',
    } as SessionInfo;
    const resolved = {
      sessionPath: '/tmp/session.jsonl',
      messages: [createUserMessage('Hello')],
      directories: ['/tmp'],
      displayInfo: 'preview',
      sessionInfo: mockSession,
    };

    const { result } = await renderHook(() =>
      useSessionBrowser(mockConfig, mockOnLoadHistory),
    );

    await act(async () => {
      await result.current.handleResumeSession(mockSession, resolved);
    });

    expect(mockResolveSelectedSession).not.toHaveBeenCalled();
    expect(mockOnLoadHistory).toHaveBeenCalled();
  });

  // 【補足】ワークツリーを所有するセッションを削除するときは、先にワークツリーの所有権を解放してから記録（transcript）ファイルを削除すること。
  // 順序を誤ると、所有者のいないワークツリーが残る恐れがある。
  it('settles a session worktree owner before deleting from the browser', async () => {
    const deleteTranscript = vi.fn().mockResolvedValue(undefined);
    vi.mocked(mockConfig.getTranscriptStore).mockReturnValue({
      deleteTranscript,
    } as unknown as ReturnType<Config['getTranscriptStore']>);
    const session = {
      id: MOCKED_SESSION_ID,
      fileName: 'session.jsonl',
      sessionPath: '/tmp/session.jsonl',
      worktreeSession: {
        sessionId: MOCKED_SESSION_ID,
        originalCwd: '/tmp/project',
        worktreePath: '/tmp/worktree',
        worktreeName: 'worktree',
        lifecycle: 'owner',
      },
    } as SessionInfo;
    const { result } = await renderHook(() =>
      useSessionBrowser(mockConfig, mockOnLoadHistory),
    );

    await act(async () => {
      await result.current.handleDeleteSession(session);
    });

    expect(
      worktreeOwnershipMocks.releasePersistedWorktreeSessionOwnership,
    ).toHaveBeenCalledWith(session.worktreeSession, MOCKED_SESSION_ID);
    expect(deleteTranscript).toHaveBeenCalledWith('/tmp/session.jsonl');
  });

  // 【補足】セッションファイルの読み込みに失敗したら、エラー通知（emitFeedback）と onResumeError コールバックを呼び、ブラウザーを閉じること。
  it('should handle file read error', async () => {
    const onResumeError = vi.fn();
    const mockSession = {
      id: MOCKED_SESSION_ID,
      fileName: 'session.jsonl',
    } as SessionInfo;
    mockResolveSelectedSession.mockRejectedValue(new Error('File not found'));

    const { result } = await renderHook(() =>
      useSessionBrowser(mockConfig, mockOnLoadHistory, onResumeError),
    );

    await act(async () => {
      await result.current.handleResumeSession(mockSession);
    });

    expect(coreEvents.emitFeedback).toHaveBeenCalledWith(
      'error',
      'Error resuming session:',
      expect.any(Error),
    );
    expect(onResumeError).toHaveBeenCalledWith(expect.any(Error));
    expect(result.current.isSessionBrowserOpen).toBe(false);
  });

  // 【補足】セッションファイル（JSONL 形式）が壊れていてパースに失敗した場合も、同様にエラー通知してブラウザーを閉じること。
  it('should handle JSON parse error', async () => {
    const mockSession = {
      id: MOCKED_SESSION_ID,
      fileName: 'invalid.jsonl',
    } as SessionInfo;
    mockResolveSelectedSession.mockRejectedValue(new Error('invalid json'));

    const { result } = await renderHook(() =>
      useSessionBrowser(mockConfig, mockOnLoadHistory),
    );

    await act(async () => {
      await result.current.handleResumeSession(mockSession);
    });

    expect(coreEvents.emitFeedback).toHaveBeenCalledWith(
      'error',
      'Error resuming session:',
      expect.any(Error),
    );
    expect(result.current.isSessionBrowserOpen).toBe(false);
  });

  // 【補足】/continue 相当（continueLatest: true）では、ブラウザーを表示せず最新セッションを直接再開すること。
  it('should continue the latest session when requested', async () => {
    mockResolveLatestSession.mockResolvedValue({
      sessionPath: '/tmp/session.jsonl',
      messages: [createUserMessage('Hello')],
      directories: ['/tmp'],
      sessionInfo: {
        id: 'latest-session',
      },
    });

    const { result } = await renderHook(() =>
      useSessionBrowser(mockConfig, mockOnLoadHistory),
    );

    await act(async () => {
      result.current.openSessionBrowser({ continueLatest: true });
    });

    expect(mockResolveLatestSession).toHaveBeenCalled();
    expect(mockOnLoadHistory).toHaveBeenCalled();
    expect(result.current.isSessionBrowserOpen).toBe(false);
  });

  it('does not cold-resume the session that is already open', async () => {
    // 当前会话的 Writer 仍持有 transcript 状态，冷恢复必然以 conflict 失败；
    // picker 早已把当前会话排除在可恢复范围外，/continue 必须遵守同一条规则。
    // （訳）現在のセッションの Writer はまだ記録（transcript）の状態を保持しているため、コールド再開（cold resume）は
    // 必ず競合（conflict）で失敗する。セッション選択画面（picker）は以前から現在のセッションを再開対象から除外しており、
    // /continue も同じルールに従わなければならない。
    // 【補足】その代わりに「このセッションは既に開いています」と通知し、確保した読み込み枠（resumeAttempt）を finish() で解放する。
    const finish = vi.fn();
    mockResolveLatestSession.mockResolvedValue({
      sessionPath: '/tmp/current.jsonl',
      messages: [createUserMessage('Hello')],
      directories: ['/tmp'],
      sessionInfo: {
        id: MOCKED_CURRENT_SESSION_ID,
        isCurrentSession: true,
      },
      resumeAttempt: { finish } as unknown as import('@qwen-code/core').ResumeReadAttempt,
    });

    const { result } = await renderHook(() =>
      useSessionBrowser(mockConfig, mockOnLoadHistory),
    );

    await act(async () => {
      result.current.openSessionBrowser({ continueLatest: true });
    });

    expect(mockOnLoadHistory).not.toHaveBeenCalled();
    expect(coreEvents.emitFeedback).toHaveBeenCalledWith(
      'info',
      'This session is already open.',
    );
    expect(finish).toHaveBeenCalled();
  });

  // 【補足】再開できるセッションが 1 つも無い場合は、ブラウザーを開かずにエラー通知だけを出すこと。
  it('should fail continue without opening the browser when no session exists', async () => {
    mockResolveLatestSession.mockRejectedValue(SessionError.noSessionsFound());

    const { result } = await renderHook(() =>
      useSessionBrowser(mockConfig, mockOnLoadHistory),
    );

    await act(async () => {
      result.current.openSessionBrowser({ continueLatest: true });
    });

    expect(coreEvents.emitFeedback).toHaveBeenCalledWith(
      'error',
      'No conversation found to continue',
    );
    expect(result.current.isSessionBrowserOpen).toBe(false);
    expect(mockOnLoadHistory).not.toHaveBeenCalled();
  });

  // 【補足】`/resume <文字列>` の文字列がセッション ID と完全一致しない場合は、その文字列を初期検索語にしてブラウザーを開くこと。
  it('should open the browser in search mode when the resume target is not an exact match', async () => {
    mockResolveSession.mockRejectedValue(
      SessionError.invalidSessionIdentifier('missing'),
    );

    const { result } = await renderHook(() =>
      useSessionBrowser(mockConfig, mockOnLoadHistory),
    );

    await act(async () => {
      result.current.openSessionBrowser({ resumeTarget: 'missing' });
    });

    expect(result.current.isSessionBrowserOpen).toBe(true);
    expect(result.current.sessionBrowserOptions).toEqual({
      initialSearchQuery: 'missing',
    });
    expect(mockOnLoadHistory).not.toHaveBeenCalled();
  });

  // 【補足】'latest' という文字列も特別扱いせず、解決に失敗すれば検索モードでブラウザーを開くこと。
  it('should open the browser in search mode when the resume target is latest', async () => {
    mockResolveSession.mockRejectedValue(
      SessionError.invalidSessionIdentifier('latest'),
    );

    const { result } = await renderHook(() =>
      useSessionBrowser(mockConfig, mockOnLoadHistory),
    );

    await act(async () => {
      result.current.openSessionBrowser({ resumeTarget: 'latest' });
    });

    expect(mockResolveSession).toHaveBeenCalledWith('latest');
    expect(result.current.isSessionBrowserOpen).toBe(true);
    expect(result.current.sessionBrowserOptions).toEqual({
      initialSearchQuery: 'latest',
    });
    expect(mockOnLoadHistory).not.toHaveBeenCalled();
  });

  // 【補足】再開時に指定したセッションタイトルは、ここで保存（persistSessionTitle）せず、再開先のランタイムへ渡して保存を任せること。
  // 空白もそのまま渡す（整形は受け取り側の責務）。
  it('passes the initial title into resume so the target runtime persists it', async () => {
    mockResolveSession.mockResolvedValue({
      sessionPath: '/tmp/session.jsonl',
      messages: [createUserMessage('Hello')],
      directories: ['/tmp'],
      sessionInfo: {
        id: MOCKED_SESSION_ID,
      },
    });

    const { result } = await renderHook(() =>
      useSessionBrowser(mockConfig, mockOnLoadHistory),
    );

    await act(async () => {
      result.current.openSessionBrowser({
        resumeTarget: MOCKED_SESSION_ID,
        initialSessionTitle: '  Fix login flow  ',
      });
    });

    expect(mockOnLoadHistory).toHaveBeenCalledWith(
      expect.any(Array),
      expect.any(Object),
      expect.objectContaining({ initialSessionTitle: '  Fix login flow  ' }),
    );
    expect(mockConfig.persistSessionTitle).not.toHaveBeenCalled();
  });

  // 【補足】履歴の読み込みが取りやめ（false）になった場合、タイトルを保存しないこと。
  it('should not persist an initial session title when resume fails after resolution', async () => {
    mockResolveSession.mockResolvedValue({
      sessionPath: '/tmp/session.jsonl',
      messages: [createUserMessage('Hello')],
      directories: ['/tmp'],
      sessionInfo: {
        id: MOCKED_SESSION_ID,
      },
    });
    mockOnLoadHistory.mockResolvedValueOnce(false);

    const { result } = await renderHook(() =>
      useSessionBrowser(mockConfig, mockOnLoadHistory),
    );

    await act(async () => {
      result.current.openSessionBrowser({
        resumeTarget: MOCKED_SESSION_ID,
        initialSessionTitle: 'Fix login flow',
      });
    });

    expect(mockOnLoadHistory).toHaveBeenCalled();
    expect(mockConfig.persistSessionTitle).not.toHaveBeenCalled();
  });

  // 【補足】フォーク（既存セッションを分岐させた新セッション）の作成後に履歴読み込みが取りやめになった場合、
  // 作成したフォークのファイル類（deleteForkArtifacts）を削除して後始末すること。
  // あわせて createFork に渡す引数（元セッションのプロジェクトルート・ワークツリー情報など）が正しいことも検証する。
  // ForkSessionService.prototype をスパイしているので、try/finally で必ず mockRestore して他テストへの影響を防いでいる。
  it('removes a newly created fork when history loading declines the resume', async () => {
    const sourceMessage = createUserMessage('Hello');
    const sourceInfo = {
      id: MOCKED_SESSION_ID,
      transcriptProjectRoot: '/source-project',
      worktreeSession: {
        originalCwd: '/source-project',
        worktreePath: '/source-project/.qwen/worktrees/source',
        worktreeCwd: '/source-project/.qwen/worktrees/source/apps/desktop',
        worktreeName: 'source',
        sessionId: MOCKED_SESSION_ID,
        lifecycle: 'owner',
        pendingOwnerReleasePath: '/source-project/.qwen/worktrees/previous',
      },
    } as SessionInfo;
    mockResolveSelectedSession.mockResolvedValue({
      sessionPath: '/source-project/source.jsonl',
      messages: [sourceMessage],
      directories: ['/source-project'],
      sessionInfo: sourceInfo,
    });
    vi.mocked(mockConfig.getProjectRoot).mockReturnValue(
      '/target-project/.qwen/worktrees/feature-login/apps/desktop',
    );
    vi.mocked(mockConfig.getTranscriptStore).mockReturnValue(
      {} as ReturnType<Config['getTranscriptStore']>,
    );
    vi.mocked(mockConfig.getWorktreeSettings).mockReturnValue({
      name: 'feature-login',
      path: '/target-project/.qwen/worktrees/feature-login',
      worktreeCwd:
        '/target-project/.qwen/worktrees/feature-login/apps/desktop',
      baseSha: 'abc123',
      lifecycle: 'owner',
      originalCwd: '/target-project',
      worktreeBranch: 'worktree-feature-login',
      originalBranch: 'develop',
      originalHeadCommit: 'abc123',
      sessionId: MOCKED_CURRENT_SESSION_ID,
    });
    const attachedWorktreeSession = {
      originalCwd: '/source-project',
      worktreePath: '/source-project/.qwen/worktrees/source',
      worktreeCwd: '/source-project/.qwen/worktrees/source/apps/desktop',
      worktreeName: 'source',
      sessionId: 'fork-session-id',
      lifecycle: 'attached' as const,
    };
    const createFork = vi
      .spyOn(ForkSessionService.prototype, 'createFork')
      .mockResolvedValue({
        entries: [],
        sessionId: 'fork-session-id',
        sessionPath: '/source-project/fork-session-id.jsonl',
        messages: [sourceMessage],
        directories: ['/source-project'],
        fileHistorySnapshots: [],
        sourceSessionInfo: sourceInfo as never,
        worktreeSession: attachedWorktreeSession,
        forkedFrom: {
          sessionId: MOCKED_SESSION_ID,
          messageUuid: sourceMessage.uuid,
        },
        resumeState: {
          filePath: '/source-project/fork-session-id.jsonl',
          sessionId: 'fork-session-id',
          snapshot: {
            device: 0,
            inode: 0,
            size: 0,
            modifiedTimeMs: 0,
          },
          writerState: { messageUuids: [] },
          runtimeTailUuid: null,
          worktreeStates: [],
        },
      });
    const deleteForkArtifacts = vi
      .spyOn(ForkSessionService.prototype, 'deleteForkArtifacts')
      .mockResolvedValue(undefined);
    mockOnLoadHistory.mockResolvedValueOnce(false);

    try {
      const { result } = await renderHook(() =>
        useSessionBrowser(mockConfig, mockOnLoadHistory),
      );

      await act(async () => {
        result.current.openSessionBrowser({
          forkSession: true,
          targetSessionId: 'fork-session-id',
        });
      });
      await act(async () => {
        await result.current.handleResumeSession(sourceInfo, undefined);
      });

      expect(createFork).toHaveBeenCalledWith({
        projectRoot: '/source-project',
        sourceSessionId: MOCKED_SESSION_ID,
        sourceSessionPath: '/source-project/source.jsonl',
        sourceProjectRoot: '/source-project',
        targetSessionId: 'fork-session-id',
        targetWorktreeSession: attachedWorktreeSession,
        targetCwd: '/source-project/.qwen/worktrees/source/apps/desktop',
      });
      expect(mockOnLoadHistory.mock.calls.at(-1)?.[1]).toMatchObject({
        sessionId: 'fork-session-id',
        sourceSessionId: MOCKED_SESSION_ID,
        sessionPath: '/source-project/fork-session-id.jsonl',
        sourceSessionPath: '/source-project/source.jsonl',
      });
      expect(deleteForkArtifacts).toHaveBeenCalledWith({
        projectRoot: '/source-project',
        sessionId: 'fork-session-id',
        sessionPath: '/source-project/fork-session-id.jsonl',
      });
    } finally {
      createFork.mockRestore();
      deleteForkArtifacts.mockRestore();
    }
  });
});

// 【補足】保存形式のユーザー/アシスタントメッセージが、UI 履歴の 'user' / 'gemini' 項目に変換されること。
// usage の即時関数は、snake_case の使用量オブジェクトを camelCase に詰め替えているだけ。
describe('convertMessagesToHistoryFormats', () => {
  it('converts basic transcript user and assistant messages', () => {
    const result = convertMessagesToHistoryFormats([
      createUserMessage('Hello'),
      createAssistantMessage({
        messageId: 'assistant-1',

        blocks: [{ type: 'text', text: 'Hi there' }],

        model: 'test-model',
        stopReason: 'end_turn',

        usage: ((value) => ({
          inputTokens: value.input_tokens,
          outputTokens: value.output_tokens,
          cacheReadInputTokens: value.cache_read_input_tokens,
          cacheCreationInputTokens: value.cache_creation_input_tokens,
        }))(cloneUsage()),
      }),
    ]);

    expect(result.uiHistory).toEqual([
      { type: 'user', text: 'Hello' },
      { type: 'gemini', text: 'Hi there' },
    ]);
  });
});
