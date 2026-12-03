/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Config } from '@qwen-code/core';
import { listSessions, deleteSession } from './sessions.js';
import {
  SessionError,
  SessionSelector,
  type SessionInfo,
} from './sessionUtils.js';

// 【補足】このファイルの役割: sessions.ts の listSessions()（--list-sessions）と deleteSession()（--delete-session）の単体テスト。
// どちらも CLI 起動時のフラグ処理（startup/ 配下）から呼ばれ、結果を標準出力/標準エラーへ書いて終了する非対話のコマンド。
// SessionSelector（セッションの検索・一覧）はモックにして、出力文言と削除の可否・順序だけを検証する。
// 【補足】vi.hoisted() で作ったモックは vi.mock() のファクトリ内から参照できる（vi.mock は import より先に実行されるため）。
// writeToStdout / writeToStderr の呼び出し内容で、ユーザーに表示されるメッセージを検証する。
const mocks = vi.hoisted(() => ({
  writeToStdout: vi.fn(),
  writeToStderr: vi.fn(),
  releasePersistedWorktreeOwnerHandoff: vi.fn(),
  releasePersistedWorktreeSessionOwnership: vi.fn(),
}));

// Mock the SessionSelector and transcript store deletion.
// SessionSelector とトランスクリプトストアの削除処理をモックにする。
vi.mock('./sessionUtils.js', async () => {
  const actual =
    await vi.importActual<typeof import('./sessionUtils.js')>(
      './sessionUtils.js',
    );
  return {
    SessionSelector: vi.fn(),
    SessionError: actual.SessionError,
    formatRelativeTime: vi.fn(() => 'some time ago'),
  };
});

// 【補足】core は実装をそのまま使い、出力関数と worktree 所有権の解放関数だけを差し替える。
vi.mock('@qwen-code/core', async () => {
  const actual = await vi.importActual('@qwen-code/core');
  return {
    ...actual,
    writeToStdout: mocks.writeToStdout,
    writeToStderr: mocks.writeToStderr,
    releasePersistedWorktreeOwnerHandoff:
      mocks.releasePersistedWorktreeOwnerHandoff,
    releasePersistedWorktreeSessionOwnership:
      mocks.releasePersistedWorktreeSessionOwnership,
  };
});

// 【補足】--list-sessions の出力形式を検証するグループ。
// 各行は「番号. 表示名 (相対時刻, current) [セッション ID]」のような形になる（相対時刻はモックで 'some time ago' 固定）。
describe('listSessions', () => {
  let mockConfig: Config;
  let mockListSessions: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    // Create mock config
    // テスト用の設定を作る。
    mockConfig = {
      storage: {
        getProjectTempDir: vi.fn().mockReturnValue('/tmp/test-project'),
      },
      getSessionId: vi.fn().mockReturnValue('current-session-id'),
    } as unknown as Config;

    // Create mock listSessions method
    // listSessions のモックメソッドを作る。
    mockListSessions = vi.fn();

    // Mock SessionSelector constructor to return object with listSessions method
    // SessionSelector のコンストラクターをモックにし、listSessions を持つオブジェクトを返す。
    vi.mocked(SessionSelector).mockImplementation(
      () =>
        ({
          listSessions: mockListSessions,
        }) as unknown as InstanceType<typeof SessionSelector>,
    );
  });

  afterEach(() => {
    vi.clearAllMocks();
    mocks.writeToStdout.mockClear();
    mocks.writeToStderr.mockClear();
  });

  // 【補足】セッションが 1 件もなければ、その旨を表示する。
  it('should display message when no previous sessions were found', async () => {
    // Arrange: Return empty array from listSessions
    // 準備として listSessions から空の配列を返す。
    mockListSessions.mockResolvedValue([]);

    // Act
    // 実行（テスト対象の関数を呼び出す）
    await listSessions(mockConfig);

    // Assert
    // 結果の検証
    expect(mockListSessions).toHaveBeenCalledOnce();
    expect(mocks.writeToStdout).toHaveBeenCalledWith(
      'No previous sessions found for this project.',
    );
  });

  // 【補足】ヘッダー（件数付き）と各セッションの行が出力され、現在のセッションには ', current)' が付くこと。
  it('should list sessions when sessions are found', async () => {
    // Arrange: Create test sessions
    // テスト用のセッションを作る。
    const now = new Date('2025-01-20T12:00:00.000Z');
    const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000);
    const twoDaysAgo = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000);

    const mockSessions: SessionInfo[] = [
      {
        id: 'session-1',
        file: 'session-2025-01-18T12-00-00-session-1',
        fileName: 'session-2025-01-18T12-00-00-session-1.jsonl',
        startTime: twoDaysAgo.toISOString(),
        lastUpdated: twoDaysAgo.toISOString(),
        messageCount: 5,
        displayName: 'First user message',
        firstUserMessage: 'First user message',
        isCurrentSession: false,
        index: 1,
      },
      {
        id: 'session-2',
        file: 'session-2025-01-20T11-00-00-session-2',
        fileName: 'session-2025-01-20T11-00-00-session-2.jsonl',
        startTime: oneHourAgo.toISOString(),
        lastUpdated: oneHourAgo.toISOString(),
        messageCount: 10,
        displayName: 'Second user message',
        firstUserMessage: 'Second user message',
        isCurrentSession: false,
        index: 2,
      },
      {
        id: 'current-session-id',
        file: 'session-2025-01-20T12-00-00-current-s',
        fileName: 'session-2025-01-20T12-00-00-current-s.jsonl',
        startTime: now.toISOString(),
        lastUpdated: now.toISOString(),
        messageCount: 3,
        displayName: 'Current session',
        firstUserMessage: 'Current session',
        isCurrentSession: true,
        index: 3,
      },
    ];

    mockListSessions.mockResolvedValue(mockSessions);

    // Act
    // 実行（テスト対象の関数を呼び出す）
    await listSessions(mockConfig);

    // Assert
    // 結果の検証
    expect(mockListSessions).toHaveBeenCalledOnce();

    // Check that the header was displayed
    // ヘッダーが表示されたことを確認する。
    expect(mocks.writeToStdout).toHaveBeenCalledWith(
      '\nAvailable sessions for this project (3):\n',
    );

    // Check that each session was logged
    // 各セッションが出力されたことを確認する。
    expect(mocks.writeToStdout).toHaveBeenCalledWith(
      expect.stringContaining('1. First user message'),
    );
    expect(mocks.writeToStdout).toHaveBeenCalledWith(
      expect.stringContaining('[session-1]'),
    );

    expect(mocks.writeToStdout).toHaveBeenCalledWith(
      expect.stringContaining('2. Second user message'),
    );
    expect(mocks.writeToStdout).toHaveBeenCalledWith(
      expect.stringContaining('[session-2]'),
    );

    expect(mocks.writeToStdout).toHaveBeenCalledWith(
      expect.stringContaining('3. Current session'),
    );
    expect(mocks.writeToStdout).toHaveBeenCalledWith(
      expect.stringContaining(', current)'),
    );
    expect(mocks.writeToStdout).toHaveBeenCalledWith(
      expect.stringContaining('[current-session-id]'),
    );
  });

  // 【補足】作成日時ではなく、SessionSelector が返した順（最終更新の新しい順）のまま出力すること。
  // listSessions() 側で並べ替えると、番号が --resume <番号> の指定とずれてしまう。
  it('should preserve selector ordering by lastUpdated descending', async () => {
    // Arrange: Create sessions in non-display order
    // 表示順と異なる順でセッションを作る。
    const session1Time = new Date('2025-01-18T12:00:00.000Z');
    const session2Time = new Date('2025-01-19T12:00:00.000Z');
    const session3Time = new Date('2025-01-20T12:00:00.000Z');

    const mockSessions: SessionInfo[] = [
      {
        id: 'session-3',
        file: 'session-3',
        fileName: 'session-3.jsonl',
        startTime: session1Time.toISOString(), // Oldest created （作成が最も古い。）
        lastUpdated: session3Time.toISOString(), // Most recently updated （最終更新が最も新しい。）
        messageCount: 5,
        displayName: 'Most recently updated',
        firstUserMessage: 'Most recently updated',
        isCurrentSession: false,
        index: 1,
      },
      {
        id: 'session-2',
        file: 'session-2',
        fileName: 'session-2.jsonl',
        startTime: session3Time.toISOString(), // Newest created （作成が最も新しい。）
        lastUpdated: session2Time.toISOString(), // Middle updated （最終更新が中間。）
        messageCount: 5,
        displayName: 'Middle updated',
        firstUserMessage: 'Middle updated',
        isCurrentSession: false,
        index: 2,
      },
      {
        id: 'session-1',
        file: 'session-1',
        fileName: 'session-1.jsonl',
        startTime: session2Time.toISOString(), // Middle created （作成が中間。）
        lastUpdated: session1Time.toISOString(), // Least recently updated （最終更新が最も古い。）
        messageCount: 5,
        displayName: 'Least recently updated',
        firstUserMessage: 'Least recently updated',
        isCurrentSession: false,
        index: 3,
      },
    ];

    mockListSessions.mockResolvedValue(mockSessions);

    // Act
    // 実行（テスト対象の関数を呼び出す）
    await listSessions(mockConfig);

    // Assert
    // Get all the session log calls (skip the header)
    // ヘッダーを除いたセッション出力の呼び出しをすべて取得して検証する。
    const sessionCalls = mocks.writeToStdout.mock.calls.filter(
      (call): call is [string] =>
        // eslint-disable-next-line eslint-js/no-restricted-syntax
        typeof call[0] === 'string' &&
        call[0].includes('[session-') &&
        !call[0].includes('Available sessions'),
    );

    // Verify they match selector order (latest updated first)
    // 選択画面と同じ順序（更新の新しい順）であることを確認する。
    expect(sessionCalls[0][0]).toContain('1. Most recently updated');
    expect(sessionCalls[1][0]).toContain('2. Middle updated');
    expect(sessionCalls[2][0]).toContain('3. Least recently updated');
  });

  // 【補足】行に相対時刻とセッション ID（--resume にそのまま使える）が含まれること。
  it('should format session output with relative time and session ID', async () => {
    // Arrange
    // 準備（テスト用のデータとモックを用意する）
    const now = new Date('2025-01-20T12:00:00.000Z');
    const mockSessions: SessionInfo[] = [
      {
        id: 'abc123def456',
        file: 'session-file',
        fileName: 'session-file.jsonl',
        startTime: now.toISOString(),
        lastUpdated: now.toISOString(),
        messageCount: 5,
        displayName: 'Test message',
        firstUserMessage: 'Test message',
        isCurrentSession: false,
        index: 1,
      },
    ];

    mockListSessions.mockResolvedValue(mockSessions);

    // Act
    // 実行（テスト対象の関数を呼び出す）
    await listSessions(mockConfig);

    // Assert
    // 結果の検証
    expect(mocks.writeToStdout).toHaveBeenCalledWith(
      expect.stringContaining('1. Test message'),
    );
    expect(mocks.writeToStdout).toHaveBeenCalledWith(
      expect.stringContaining('some time ago'),
    );
    expect(mocks.writeToStdout).toHaveBeenCalledWith(
      expect.stringContaining('[abc123def456]'),
    );
  });

  // 【補足】1 件だけ（しかも現在のセッション）でも正しく出力されること。
  it('should handle single session', async () => {
    // Arrange
    // 準備（テスト用のデータとモックを用意する）
    const now = new Date('2025-01-20T12:00:00.000Z');
    const mockSessions: SessionInfo[] = [
      {
        id: 'single-session',
        file: 'session-file',
        fileName: 'session-file.jsonl',
        startTime: now.toISOString(),
        lastUpdated: now.toISOString(),
        messageCount: 5,
        displayName: 'Only session',
        firstUserMessage: 'Only session',
        isCurrentSession: true,
        index: 1,
      },
    ];

    mockListSessions.mockResolvedValue(mockSessions);

    // Act
    // 実行（テスト対象の関数を呼び出す）
    await listSessions(mockConfig);

    // Assert
    // 結果の検証
    expect(mocks.writeToStdout).toHaveBeenCalledWith(
      '\nAvailable sessions for this project (1):\n',
    );
    expect(mocks.writeToStdout).toHaveBeenCalledWith(
      expect.stringContaining('1. Only session'),
    );
    expect(mocks.writeToStdout).toHaveBeenCalledWith(
      expect.stringContaining(', current)'),
    );
  });

  // 【補足】表示には displayName（ここでは要約）を使い、長い最初の発言は出さないこと。
  it('should display summary as title when available instead of first user message', async () => {
    // Arrange
    // 準備（テスト用のデータとモックを用意する）
    const now = new Date('2025-01-20T12:00:00.000Z');
    const mockSessions: SessionInfo[] = [
      {
        id: 'session-with-summary',
        file: 'session-file',
        fileName: 'session-file.jsonl',
        startTime: now.toISOString(),
        lastUpdated: now.toISOString(),
        messageCount: 10,
        displayName: 'Add dark mode to the app', // Summary （要約を表示名に使う）
        firstUserMessage:
          'How do I add dark mode to my React application with CSS variables?',
        isCurrentSession: false,
        index: 1,
        summary: 'Add dark mode to the app',
      },
    ];

    mockListSessions.mockResolvedValue(mockSessions);

    // Act
    // 実行（テスト対象の関数を呼び出す）
    await listSessions(mockConfig);

    // Assert: Should show the summary (displayName), not the first user message
    // 最初のユーザーメッセージではなく、要約（displayName）を表示することを確認する。
    expect(mocks.writeToStdout).toHaveBeenCalledWith(
      expect.stringContaining('1. Add dark mode to the app'),
    );
    expect(mocks.writeToStdout).not.toHaveBeenCalledWith(
      expect.stringContaining('How do I add dark mode to my React application'),
    );
  });
});

// 【補足】--delete-session <番号 | UUID> の挙動を検証するグループ。
// 主な観点: 対象の特定は findSession に任せる、現在のセッションは削除不可、worktree の所有権を清算できなければ削除しない、
// 失敗時は例外を投げずに標準エラーへメッセージを出す。
describe('deleteSession', () => {
  let mockConfig: Config;
  let mockFindSession: ReturnType<typeof vi.fn>;
  let mockDeleteTranscript: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    // Create mock config
    // テスト用の設定を作る。
    mockDeleteTranscript = vi.fn();
    mockConfig = {
      storage: {
        getProjectTempDir: vi.fn().mockReturnValue('/tmp/test-project'),
      },
      getSessionId: vi.fn().mockReturnValue('current-session-id'),
      getTranscriptStore: vi.fn().mockReturnValue({
        deleteTranscript: mockDeleteTranscript,
      }),
      getSessionArtifactProjectRoot: vi
        .fn()
        .mockReturnValue('/tmp/test-project'),
    } as unknown as Config;

    // Create mock methods
    // モックメソッドを作る。
    mockFindSession = vi.fn();

    // Mock SessionSelector constructor
    // SessionSelector のコンストラクターをモックにする。
    vi.mocked(SessionSelector).mockImplementation(
      () =>
        ({
          findSession: mockFindSession,
        }) as unknown as InstanceType<typeof SessionSelector>,
    );
  });

  afterEach(() => {
    vi.clearAllMocks();
    mocks.releasePersistedWorktreeOwnerHandoff.mockReset();
    mocks.releasePersistedWorktreeSessionOwnership.mockReset();
  });

  // 【補足】セッションが存在しない場合はエラーメッセージを出し、削除処理を呼ばないこと。
  it('should display error when no sessions are found', async () => {
    // Arrange
    // 準備（テスト用のデータとモックを用意する）
    mockFindSession.mockRejectedValue(SessionError.noSessionsFound());

    // Act
    // 実行（テスト対象の関数を呼び出す）
    await deleteSession(mockConfig, '1');

    // Assert
    // 結果の検証
    expect(mockFindSession).toHaveBeenCalledWith('1');
    expect(mocks.writeToStderr).toHaveBeenCalledWith(
      'No previous sessions found for this project.',
    );
    expect(mockDeleteTranscript).not.toHaveBeenCalled();
  });

  // 【補足】UUID 指定で対象を見つけ、sessionPath のトランスクリプトを削除し、完了メッセージを出すこと。
  it('should delete session by UUID', async () => {
    // Arrange
    // 準備（テスト用のデータとモックを用意する）
    const now = new Date('2025-01-20T12:00:00.000Z');
    const session: SessionInfo = {
      id: 'session-uuid-123',
      file: 'session-file-123',
      fileName: 'session-file-123.jsonl',
      sessionPath: '/tmp/session-file-123.jsonl',
      startTime: now.toISOString(),
      lastUpdated: now.toISOString(),
      messageCount: 5,
      displayName: 'Test session',
      firstUserMessage: 'Test session',
      isCurrentSession: false,
      index: 1,
    };

    mockFindSession.mockResolvedValue(session);
    mockDeleteTranscript.mockResolvedValue(undefined);

    // Act
    // 実行（テスト対象の関数を呼び出す）
    await deleteSession(mockConfig, 'session-uuid-123');

    // Assert
    // 結果の検証
    expect(mockFindSession).toHaveBeenCalledWith('session-uuid-123');
    expect(mockDeleteTranscript).toHaveBeenCalledWith(
      '/tmp/session-file-123.jsonl',
    );
    expect(mocks.writeToStdout).toHaveBeenCalledWith(
      'Deleted session 1: Test session (some time ago)',
    );
    expect(mocks.writeToStderr).not.toHaveBeenCalled();
  });

  // 【補足】worktree の所有権引き継ぎ（handoff）中のセッション（pendingOwnerReleasePath あり）で、所有権の解放が失敗した場合、
  // トランスクリプトを削除せずエラーを表示すること。記録を消すと引き継ぎを完了できなくなるため。
  it('keeps a handoff transcript when owner release cannot be completed', async () => {
    const now = new Date('2025-01-20T12:00:00.000Z');
    const worktreeSession = {
      sessionId: 'session-with-handoff',
      worktreePath: '/tmp/worktree-b',
      worktreeName: 'worktree-b',
      originalCwd: '/tmp/project',
      lifecycle: 'attached',
      pendingOwnerReleasePath: '/tmp/worktree-a',
    } as NonNullable<SessionInfo['worktreeSession']>;
    const session: SessionInfo = {
      id: 'session-with-handoff',
      file: 'session-with-handoff',
      fileName: 'session-with-handoff.jsonl',
      sessionPath: '/tmp/session-with-handoff.jsonl',
      startTime: now.toISOString(),
      lastUpdated: now.toISOString(),
      messageCount: 1,
      displayName: 'Handoff session',
      firstUserMessage: 'Handoff session',
      isCurrentSession: false,
      index: 1,
      worktreeSession,
    };
    mockFindSession.mockResolvedValue(session);
    mocks.releasePersistedWorktreeSessionOwnership.mockRejectedValue(
      new Error('owner handoff unavailable'),
    );

    await deleteSession(mockConfig, 'session-with-handoff');

    expect(mocks.releasePersistedWorktreeSessionOwnership).toHaveBeenCalledWith(
      worktreeSession,
      'session-with-handoff',
    );
    expect(mockDeleteTranscript).not.toHaveBeenCalled();
    expect(mocks.writeToStderr).toHaveBeenCalledWith(
      'Failed to delete session: owner handoff unavailable',
    );
  });

  // 【補足】worktree の所有者（lifecycle: 'owner'）であるセッションは、所有権を解放してからトランスクリプトを削除すること。
  it('settles a current worktree owner before deleting its transcript', async () => {
    const now = new Date('2025-01-20T12:00:00.000Z');
    const worktreeSession = {
      sessionId: 'owner-session',
      worktreePath: '/tmp/worktree',
      worktreeName: 'worktree',
      originalCwd: '/tmp/project',
      lifecycle: 'owner',
    } as NonNullable<SessionInfo['worktreeSession']>;
    const session: SessionInfo = {
      id: 'owner-session',
      file: 'owner-session',
      fileName: 'owner-session.jsonl',
      sessionPath: '/tmp/owner-session.jsonl',
      startTime: now.toISOString(),
      lastUpdated: now.toISOString(),
      messageCount: 1,
      displayName: 'Owner session',
      firstUserMessage: 'Owner session',
      isCurrentSession: false,
      index: 1,
      worktreeSession,
    };
    mockFindSession.mockResolvedValue(session);

    await deleteSession(mockConfig, 'owner-session');

    expect(
      mocks.releasePersistedWorktreeSessionOwnership,
    ).toHaveBeenCalledWith(worktreeSession, 'owner-session');
    expect(mockDeleteTranscript).toHaveBeenCalledWith('/tmp/owner-session.jsonl');
  });

  // 【補足】一覧の番号（'2'）でも削除できること。
  it('should delete session by index', async () => {
    // Arrange
    // 準備（テスト用のデータとモックを用意する）
    const now = new Date('2025-01-20T12:00:00.000Z');
    const session: SessionInfo = {
      id: 'session-2',
      file: 'session-file-2',
      fileName: 'session-file-2.jsonl',
      sessionPath: '/tmp/session-file-2.jsonl',
      startTime: now.toISOString(),
      lastUpdated: now.toISOString(),
      messageCount: 10,
      displayName: 'Second session',
      firstUserMessage: 'Second session',
      isCurrentSession: false,
      index: 2,
    };

    mockFindSession.mockResolvedValue(session);
    mockDeleteTranscript.mockResolvedValue(undefined);

    // Act
    // 実行（テスト対象の関数を呼び出す）
    await deleteSession(mockConfig, '2');

    // Assert
    // 結果の検証
    expect(mockFindSession).toHaveBeenCalledWith('2');
    expect(mockDeleteTranscript).toHaveBeenCalledWith(
      '/tmp/session-file-2.jsonl',
    );
    expect(mocks.writeToStdout).toHaveBeenCalledWith(
      'Deleted session 2: Second session (some time ago)',
    );
  });

  // 【補足】以下 3 件は、不正な識別子（数字でない・範囲外・0）で findSession が投げた SessionError を
  // 標準エラーに表示し、何も削除しないことを確認する。
  it('should display error for invalid session identifier (non-numeric)', async () => {
    // Arrange
    // 準備（テスト用のデータとモックを用意する）
    mockFindSession.mockRejectedValue(
      SessionError.invalidSessionIdentifier('invalid-id'),
    );

    // Act
    // 実行（テスト対象の関数を呼び出す）
    await deleteSession(mockConfig, 'invalid-id');

    // Assert
    // 結果の検証
    expect(mocks.writeToStderr).toHaveBeenCalledWith(
      expect.stringContaining('Invalid session identifier "invalid-id"'),
    );
    expect(mockDeleteTranscript).not.toHaveBeenCalled();
  });

  it('should display error for invalid session identifier (out of range)', async () => {
    // Arrange
    // 準備（テスト用のデータとモックを用意する）
    mockFindSession.mockRejectedValue(
      SessionError.invalidSessionIdentifier('999'),
    );

    // Act
    // 実行（テスト対象の関数を呼び出す）
    await deleteSession(mockConfig, '999');

    // Assert
    // 結果の検証
    expect(mocks.writeToStderr).toHaveBeenCalledWith(
      expect.stringContaining('Invalid session identifier "999"'),
    );
    expect(mockDeleteTranscript).not.toHaveBeenCalled();
  });

  it('should display error for invalid session identifier (zero)', async () => {
    // Arrange
    // 準備（テスト用のデータとモックを用意する）
    mockFindSession.mockRejectedValue(
      SessionError.invalidSessionIdentifier('0'),
    );

    // Act
    // 実行（テスト対象の関数を呼び出す）
    await deleteSession(mockConfig, '0');

    // Assert
    // 結果の検証
    expect(mocks.writeToStderr).toHaveBeenCalledWith(
      expect.stringContaining('Invalid session identifier "0"'),
    );
    expect(mockDeleteTranscript).not.toHaveBeenCalled();
  });

  // 【補足】実行中のセッションを消すと書き込み先がなくなるため、番号指定でも削除を拒否すること。
  it('should prevent deletion of current session', async () => {
    // Arrange
    // 準備（テスト用のデータとモックを用意する）
    const now = new Date('2025-01-20T12:00:00.000Z');
    const session: SessionInfo = {
      id: 'current-session-id',
      file: 'current-session-file',
      fileName: 'current-session-file.jsonl',
      sessionPath: '/tmp/current-session-file.jsonl',
      startTime: now.toISOString(),
      lastUpdated: now.toISOString(),
      messageCount: 5,
      displayName: 'Current session',
      firstUserMessage: 'Current session',
      isCurrentSession: true,
      index: 1,
    };

    mockFindSession.mockResolvedValue(session);

    // Act - try to delete by index
    // 一覧番号を指定して削除を試みる。
    await deleteSession(mockConfig, '1');

    // Assert
    // 結果の検証
    expect(mocks.writeToStderr).toHaveBeenCalledWith(
      'Cannot delete the current active session.',
    );
    expect(mockDeleteTranscript).not.toHaveBeenCalled();
  });

  // 【補足】UUID 指定でも同様に現在のセッションの削除を拒否すること。
  it('should prevent deletion of current session by UUID', async () => {
    // Arrange
    // 準備（テスト用のデータとモックを用意する）
    const now = new Date('2025-01-20T12:00:00.000Z');
    const session: SessionInfo = {
      id: 'current-session-id',
      file: 'current-session-file',
      fileName: 'current-session-file.jsonl',
      sessionPath: '/tmp/current-session-file.jsonl',
      startTime: now.toISOString(),
      lastUpdated: now.toISOString(),
      messageCount: 5,
      displayName: 'Current session',
      firstUserMessage: 'Current session',
      isCurrentSession: true,
      index: 1,
    };

    mockFindSession.mockResolvedValue(session);

    // Act - try to delete by UUID
    // UUID を指定して削除を試みる。
    await deleteSession(mockConfig, 'current-session-id');

    // Assert
    // 結果の検証
    expect(mocks.writeToStderr).toHaveBeenCalledWith(
      'Cannot delete the current active session.',
    );
    expect(mockDeleteTranscript).not.toHaveBeenCalled();
  });

  // 【補足】ファイル削除が Error で失敗しても例外を外へ投げず、理由付きのメッセージを表示すること。
  it('should handle deletion errors gracefully', async () => {
    // Arrange
    // 準備（テスト用のデータとモックを用意する）
    const now = new Date('2025-01-20T12:00:00.000Z');
    const session: SessionInfo = {
      id: 'session-1',
      file: 'session-file-1',
      fileName: 'session-file-1.jsonl',
      sessionPath: '/tmp/session-file-1.jsonl',
      startTime: now.toISOString(),
      lastUpdated: now.toISOString(),
      messageCount: 5,
      displayName: 'Test session',
      firstUserMessage: 'Test session',
      isCurrentSession: false,
      index: 1,
    };

    mockFindSession.mockResolvedValue(session);
    mockDeleteTranscript.mockRejectedValue(new Error('File deletion failed'));

    // Act
    // 実行（テスト対象の関数を呼び出す）
    await deleteSession(mockConfig, '1');

    // Assert
    // 結果の検証
    expect(mockDeleteTranscript).toHaveBeenCalledWith(
      '/tmp/session-file-1.jsonl',
    );
    expect(mocks.writeToStderr).toHaveBeenCalledWith(
      'Failed to delete session: File deletion failed',
    );
  });

  // 【補足】JavaScript では Error 以外の値（ここでは文字列）も throw できるため、その場合は 'Unknown error' と表示すること。
  it('should handle non-Error deletion failures', async () => {
    // Arrange
    // 準備（テスト用のデータとモックを用意する）
    const now = new Date('2025-01-20T12:00:00.000Z');
    const session: SessionInfo = {
      id: 'session-1',
      file: 'session-file-1',
      fileName: 'session-file-1.jsonl',
      sessionPath: '/tmp/session-file-1.jsonl',
      startTime: now.toISOString(),
      lastUpdated: now.toISOString(),
      messageCount: 5,
      displayName: 'Test session',
      firstUserMessage: 'Test session',
      isCurrentSession: false,
      index: 1,
    };

    mockFindSession.mockResolvedValue(session);
    mockDeleteTranscript.mockImplementation(() => {
      // eslint-disable-next-line eslint-js/no-restricted-syntax
      throw 'Unknown error type';
    });

    // Act
    // 実行（テスト対象の関数を呼び出す）
    await deleteSession(mockConfig, '1');

    // Assert
    // 結果の検証
    expect(mocks.writeToStderr).toHaveBeenCalledWith(
      'Failed to delete session: Unknown error',
    );
  });

  // 【補足】番号から対象への変換を deleteSession 自身で行わず、findSession に任せていること
  // （一覧表示と削除で番号の解釈を一致させるため）。
  it('should delegate to findSession for index resolution', async () => {
    // Arrange
    // 準備（テスト用のデータとモックを用意する）
    const now = new Date('2025-01-20T12:00:00.000Z');
    const session: SessionInfo = {
      id: 'session-3',
      file: 'session-file-3',
      fileName: 'session-file-3.jsonl',
      sessionPath: '/tmp/session-file-3.jsonl',
      startTime: now.toISOString(),
      lastUpdated: now.toISOString(),
      messageCount: 5,
      displayName: 'Most recently updated',
      firstUserMessage: 'Most recently updated',
      isCurrentSession: false,
      index: 1,
    };

    mockFindSession.mockResolvedValue(session);
    mockDeleteTranscript.mockResolvedValue(undefined);

    // Act - delete index 1
    // 一覧番号 1 を削除する。
    await deleteSession(mockConfig, '1');

    // Assert - findSession handles the resolution
    // 対象の特定を findSession が担当することを検証する。
    expect(mockFindSession).toHaveBeenCalledWith('1');
    expect(mockDeleteTranscript).toHaveBeenCalledWith(
      '/tmp/session-file-3.jsonl',
    );
    expect(mocks.writeToStdout).toHaveBeenCalledWith(
      expect.stringContaining('Most recently updated'),
    );
  });
});
