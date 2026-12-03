/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: session-id-admission.ts（クライアントがセッション ID を指定して
// セッションを作成・復元するときの受け入れ判定）の単体テスト。
// 同じ ID が live（どこかのブリッジで稼働中）/ pending（作成・復元の途中）/ persisted（ディスクに履歴あり）
// のいずれかなら衝突として拒否すること、復元予約の相乗り（参照カウント）、古い release が新しい予約を
// 消さないこと、判定不能時は再試行可能エラーで fail-closed することを検証する。
// core の SessionService は vi.mock で差し替え、ディスク走査の結果をテストごとに制御する。
// テスト対象は routes/session.ts、acp-http/dispatch.ts、server/session-restore.ts などから呼ばれる。

import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionIdCaseConflictError } from '@qwen-code/qwen-code-core';
import type { AcpSessionBridge } from './acp-session-bridge.js';
import { SessionNotFoundError } from './acp-session-bridge.js';
import { SessionArchiveCoordinator } from './server/session-archive.js';
import {
  createRequestedSessionIdAdmission,
  RequestedSessionIdAdmissionError,
} from './session-id-admission.js';

// 【補足】vi.hoisted() で作ったモック関数は vi.mock() のファクトリより先に初期化される
// （vi.mock はファイル先頭に巻き上げられるため、通常の const だと未初期化で参照できない）。
// exists: 永続化済み履歴の有無、sidecarPath: worktree セッション用サイドカーファイルのパスを制御する。
const sessionServiceMock = vi.hoisted(() => ({
  exists:
    vi.fn<
      (
        cwd: string,
        runtimeBaseDir: string,
        sessionId: string,
      ) => Promise<boolean>
    >(),
  sidecarPath:
    vi.fn<
      (
        cwd: string,
        runtimeBaseDir: string,
        sessionId: string,
        state: 'active' | 'archived',
      ) => string
    >(),
}));

// 【補足】core の SessionService を偽クラスに差し替える。importOriginal で本物のモジュールを取り込み、
// SessionIdCaseConflictError などは本物を残したまま SessionService だけを上書きする（部分モック）。
// 偽クラスのメソッドは上記モック関数に委譲するので、テストは cwd/runtimeBaseDir ごとの結果を指定できる。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    SessionService: class {
      constructor(
        private readonly cwd: string,
        private readonly options: { runtimeBaseDir: string },
      ) {}

      async findSessionIdIgnoringCase(
        sessionId: string,
      ): Promise<string | undefined> {
        return (await sessionServiceMock.exists(
          this.cwd,
          this.options.runtimeBaseDir,
          sessionId,
        ))
          ? sessionId
          : undefined;
      }

      getWorktreeSessionPathForArchiveState(
        sessionId: string,
        state: 'active' | 'archived',
      ): string {
        return sessionServiceMock.sidecarPath(
          this.cwd,
          this.options.runtimeBaseDir,
          sessionId,
          state,
        );
      }
    },
  };
});

const SESSION_ID = '550e8400-e29b-41d4-a716-446655440000';
// 【補足】テスト中に作った一時ディレクトリ。afterEach でまとめて削除する。
const tempDirs: string[] = [];

// 【補足】AcpSessionBridge の最小限の偽物。liveSessionIds に含まれる ID だけ稼働中として
// サマリーを返し、それ以外は本物と同じく SessionNotFoundError を投げる。
// `as unknown as AcpSessionBridge` は必要なメソッドだけ実装したオブジェクトを型として通すための二重キャスト。
function fakeBridge(liveSessionIds: string[] = []): AcpSessionBridge {
  const live = new Set(liveSessionIds);
  return {
    getSessionSummary(sessionId: string) {
      if (!live.has(sessionId)) throw new SessionNotFoundError(sessionId);
      return { sessionId, workspaceCwd: '/live' };
    },
  } as unknown as AcpSessionBridge;
}

// 【補足】外部から resolve できる Promise を作るヘルパー（Java の CompletableFuture に近い）。
// ディスク走査の完了タイミングをテスト側で制御し、走査中の状態を検証するのに使う。
// `let resolve!:` の `!` は「後で必ず代入される」と型チェッカーに伝える明確な代入アサーション。
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('RequestedSessionIdAdmission', () => {
  // 【補足】既定では「永続化済み履歴なし」「サイドカーは存在しないパス」に設定し、
  // 各テストが必要な分だけ上書きする。
  beforeEach(() => {
    sessionServiceMock.exists.mockReset();
    sessionServiceMock.exists.mockResolvedValue(false);
    sessionServiceMock.sidecarPath.mockReset();
    sessionServiceMock.sidecarPath.mockReturnValue(
      path.join(os.tmpdir(), `missing-${crypto.randomUUID()}`),
    );
  });

  afterEach(async () => {
    await Promise.all(
      tempDirs
        .splice(0)
        .map((dir) => fsp.rm(dir, { recursive: true, force: true })),
    );
  });

  // 【補足】reserveCreate は await でディスク走査に入る前に同期的に pending 登録するので、
  // 走査が終わらないうちに来た 2 件目の同一 ID 作成は pending 衝突で拒否されること。
  // 同時リクエストによる ID の二重作成（競合状態）を防ぐための検証。
  it('claims synchronously before the persisted scan finishes', async () => {
    const scan = deferred<boolean>();
    sessionServiceMock.exists.mockReturnValue(scan.promise);
    const bridge = fakeBridge();
    const admission = createRequestedSessionIdAdmission({
      archiveCoordinator: new SessionArchiveCoordinator(),
      getBridges: () => [bridge],
      getPersistenceTargets: () => [
        { workspaceCwd: '/one', runtimeBaseDir: '/runtime-one' },
      ],
    });

    const first = admission.reserveCreate(SESSION_ID, {
      bridge,
      workspaceCwd: '/one',
    });
    await expect(
      admission.reserveCreate(SESSION_ID, {
        bridge,
        workspaceCwd: '/one',
      }),
    ).rejects.toMatchObject({ code: 'session_id_conflict' });

    scan.resolve(false);
    (await first).release();
  });

  // 【補足】(1) 自分以外のブリッジ（排出中の旧世代など）で稼働中でも live 衝突になること。
  // (2) 登録済みの全永続化先を走査し、別ワークスペース '/two' に履歴があれば persisted 衝突になり、
  //     その場所が liveWorkspaceCwd として返ること。
  it('checks every live bridge and every registered persistence target', async () => {
    const current = fakeBridge();
    const draining = fakeBridge([SESSION_ID]);
    const admission = createRequestedSessionIdAdmission({
      archiveCoordinator: new SessionArchiveCoordinator(),
      getBridges: () => [current, draining],
      getPersistenceTargets: () => [],
    });

    await expect(
      admission.reserveCreate(SESSION_ID, {
        bridge: current,
        workspaceCwd: '/current',
      }),
    ).rejects.toMatchObject({
      code: 'session_id_conflict',
      details: { conflict: 'live', liveWorkspaceCwd: '/live' },
    });

    const diskAdmission = createRequestedSessionIdAdmission({
      archiveCoordinator: new SessionArchiveCoordinator(),
      getBridges: () => [current],
      getPersistenceTargets: () => [
        { workspaceCwd: '/one', runtimeBaseDir: '/runtime-one' },
        { workspaceCwd: '/two', runtimeBaseDir: '/runtime-two' },
      ],
    });
    sessionServiceMock.exists.mockImplementation(async (cwd) => cwd === '/two');
    await expect(
      diskAdmission.reserveCreate(SESSION_ID, {
        bridge: current,
        workspaceCwd: '/one',
      }),
    ).rejects.toMatchObject({
      code: 'session_id_conflict',
      details: { conflict: 'persisted', liveWorkspaceCwd: '/two' },
    });
    expect(sessionServiceMock.exists).toHaveBeenCalledWith(
      '/two',
      '/runtime-two',
      SESSION_ID,
    );
  });

  // 【補足】通常の履歴が無くても、worktree セッションのサイドカーファイルが active/archived の
  // どちらかに実在すれば persisted 衝突とみなすこと。実ファイルを一時ディレクトリに作って確認する。
  it.each(['active', 'archived'] as const)(
    'treats an %s worktree sidecar as persisted history',
    async (persistedState) => {
      const bridge = fakeBridge();
      const admission = createRequestedSessionIdAdmission({
        archiveCoordinator: new SessionArchiveCoordinator(),
        getBridges: () => [bridge],
        getPersistenceTargets: () => [
          { workspaceCwd: '/one', runtimeBaseDir: '/runtime-one' },
        ],
      });
      const tempDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'requested-session-id-'),
      );
      tempDirs.push(tempDir);
      const persistedSidecar = path.join(
        tempDir,
        `${persistedState}.worktree.json`,
      );
      await fsp.writeFile(persistedSidecar, '{}');
      sessionServiceMock.sidecarPath.mockImplementation(
        (_cwd, _runtimeBaseDir, _sessionId, state) =>
          state === persistedState
            ? persistedSidecar
            : path.join(tempDir, `${state}.missing.json`),
      );

      await expect(
        admission.reserveCreate(SESSION_ID, {
          bridge,
          workspaceCwd: '/one',
        }),
      ).rejects.toMatchObject({
        code: 'session_id_conflict',
        details: { conflict: 'persisted' },
      });
    },
  );

  // 【補足】大文字小文字違いの履歴が複数ある（SessionIdCaseConflictError）場合も「存在する」扱いで
  // persisted 衝突になること。判定不能をエラーにせず、安全側（使用中）に倒す。
  it('treats a case-only transcript conflict as persisted occupancy', async () => {
    const bridge = fakeBridge();
    const admission = createRequestedSessionIdAdmission({
      archiveCoordinator: new SessionArchiveCoordinator(),
      getBridges: () => [bridge],
      getPersistenceTargets: () => [
        { workspaceCwd: '/one', runtimeBaseDir: '/runtime-one' },
      ],
    });
    sessionServiceMock.exists.mockRejectedValueOnce(
      new SessionIdCaseConflictError(SESSION_ID),
    );

    await expect(
      admission.reserveCreate(SESSION_ID, {
        bridge,
        workspaceCwd: '/one',
      }),
    ).rejects.toMatchObject({
      code: 'session_id_conflict',
      details: { conflict: 'persisted' },
    });
  });

  // 【補足】同じブリッジからの復元予約は相乗り（参照カウント加算）できるが、別ブリッジからの復元は
  // 拒否されること。参照カウントが 0 になる（2 つとも release される）まで他ブリッジは予約できない。
  it('shares restore claims only on the same bridge generation', () => {
    const firstBridge = fakeBridge();
    const secondBridge = fakeBridge();
    const admission = createRequestedSessionIdAdmission({
      archiveCoordinator: new SessionArchiveCoordinator(),
      getBridges: () => [firstBridge, secondBridge],
      getPersistenceTargets: () => [],
    });
    const first = admission.reserveRestore(SESSION_ID, {
      bridge: firstBridge,
      workspaceCwd: '/one',
    });
    const second = admission.reserveRestore(SESSION_ID, {
      bridge: firstBridge,
      workspaceCwd: '/alias-for-one',
      workspaceId: 'same-generation',
    });
    expect(() =>
      admission.reserveRestore(SESSION_ID, {
        bridge: secondBridge,
        workspaceCwd: '/two',
      }),
    ).toThrowError(RequestedSessionIdAdmissionError);
    first.release();
    expect(() =>
      admission.reserveRestore(SESSION_ID, {
        bridge: secondBridge,
        workspaceCwd: '/two',
      }),
    ).toThrowError(RequestedSessionIdAdmissionError);
    second.release();
    admission
      .reserveRestore(SESSION_ID, {
        bridge: secondBridge,
        workspaceCwd: '/two',
      })
      .release();
  });

  // 【補足】ID は正規化（小文字化）されるため、大文字の UUID でも同じ予約として衝突判定されること。
  it('treats mixed-case caller UUIDs as the same restore claim', () => {
    const firstBridge = fakeBridge();
    const secondBridge = fakeBridge();
    const admission = createRequestedSessionIdAdmission({
      archiveCoordinator: new SessionArchiveCoordinator(),
      getBridges: () => [firstBridge, secondBridge],
      getPersistenceTargets: () => [],
    });
    const first = admission.reserveRestore(SESSION_ID, {
      bridge: firstBridge,
      workspaceCwd: '/one',
    });

    expect(() =>
      admission.reserveRestore(SESSION_ID.toUpperCase(), {
        bridge: secondBridge,
        workspaceCwd: '/two',
      }),
    ).toThrowError(RequestedSessionIdAdmissionError);

    first.release();
  });

  // 【補足】同じブリッジで既に稼働中のセッションは、workspaceCwd の表記が違っても復元予約できること
  // （判定はパス文字列ではなくブリッジの同一性で行う）。
  it('accepts an equivalent workspace spelling on the same live bridge', () => {
    const bridge = fakeBridge([SESSION_ID]);
    const admission = createRequestedSessionIdAdmission({
      archiveCoordinator: new SessionArchiveCoordinator(),
      getBridges: () => [bridge],
      getPersistenceTargets: () => [],
    });

    admission
      .reserveRestore(SESSION_ID, {
        bridge,
        workspaceCwd: '/alias-for-live',
      })
      .release();
  });

  // 【補足】別ブリッジで稼働中のセッションを復元しようとしたとき、エラー詳細に所有者の
  // ワークスペース cwd と ID（getBridgeWorkspaceId で解決）が含まれること。クライアントが正しい
  // ワークスペースへ誘導できるようにするため。
  it('names the live foreign owner workspace id on restore conflicts', () => {
    const liveBridge = fakeBridge([SESSION_ID]);
    const foreignBridge = fakeBridge();
    const admission = createRequestedSessionIdAdmission({
      archiveCoordinator: new SessionArchiveCoordinator(),
      getBridges: () => [liveBridge, foreignBridge],
      getPersistenceTargets: () => [],
      getBridgeWorkspaceId: (bridge) =>
        bridge === liveBridge ? 'live-workspace' : undefined,
    });

    let error: unknown;
    try {
      admission.reserveRestore(SESSION_ID, {
        bridge: foreignBridge,
        workspaceCwd: '/two',
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(RequestedSessionIdAdmissionError);
    expect((error as RequestedSessionIdAdmissionError).details).toMatchObject({
      conflict: 'live',
      liveWorkspaceCwd: '/live',
      liveWorkspaceId: 'live-workspace',
    });
  });

  // 【補足】解放済みの古い予約ハンドルで release() を再度呼んでも、その後に取られた新しい予約を
  // 消さないこと（二重解放の無視と、pending の中身が別予約に置き換わっていたら何もしない仕組み）。
  it('does not let a stale release remove a newer claim', async () => {
    const bridge = fakeBridge();
    const admission = createRequestedSessionIdAdmission({
      archiveCoordinator: new SessionArchiveCoordinator(),
      getBridges: () => [bridge],
      getPersistenceTargets: () => [],
    });
    const stale = admission.reserveRestore(SESSION_ID, {
      bridge,
      workspaceCwd: '/one',
    });
    stale.release();
    const current = await admission.reserveCreate(SESSION_ID, {
      bridge,
      workspaceCwd: '/one',
    });
    stale.release();

    await expect(
      admission.reserveCreate(SESSION_ID, {
        bridge,
        workspaceCwd: '/one',
      }),
    ).rejects.toMatchObject({ code: 'session_id_conflict' });
    current.release();
  });

  // 【補足】ディスク走査が失敗したら retryable な session_id_admission_unavailable を返し、
  // 予約も解放されるので、再試行すれば成功すること。
  it('returns retryable unavailable and releases when a scan fails', async () => {
    const bridge = fakeBridge();
    const admission = createRequestedSessionIdAdmission({
      archiveCoordinator: new SessionArchiveCoordinator(),
      getBridges: () => [bridge],
      getPersistenceTargets: () => [
        { workspaceCwd: '/one', runtimeBaseDir: '/runtime-one' },
      ],
    });
    sessionServiceMock.exists.mockRejectedValueOnce(new Error('scan failed'));

    await expect(
      admission.reserveCreate(SESSION_ID, {
        bridge,
        workspaceCwd: '/one',
      }),
    ).rejects.toMatchObject({
      code: 'session_id_admission_unavailable',
      details: { retryable: true },
    });

    const retry = await admission.reserveCreate(SESSION_ID, {
      bridge,
      workspaceCwd: '/one',
    });
    retry.release();
  });

  // 【補足】サイドカー確認で ENOENT 以外のエラーが出たら「存在しない」とは解釈せず、
  // 再試行可能な判定不能エラーにすること。
  it('returns retryable unavailable for a non-ENOENT sidecar error', async () => {
    const bridge = fakeBridge();
    const admission = createRequestedSessionIdAdmission({
      archiveCoordinator: new SessionArchiveCoordinator(),
      getBridges: () => [bridge],
      getPersistenceTargets: () => [
        { workspaceCwd: '/one', runtimeBaseDir: '/runtime-one' },
      ],
    });
    const tempDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'requested-session-id-error-'),
    );
    tempDirs.push(tempDir);
    const nonDirectory = path.join(tempDir, 'not-a-directory');
    await fsp.writeFile(nonDirectory, 'file');
    // Traversing a regular file raises ENOTDIR only on POSIX; Windows reports
    // ENOENT, which the admission legitimately reads as "no persisted
    // session". A NUL byte makes fs.access reject with ERR_INVALID_ARG_VALUE
    // on every platform, keeping the non-ENOENT contract under test.
    //
    // 日本語
    // 通常ファイルをディレクトリとして辿ると ENOTDIR になるのは POSIX だけで、Windows では ENOENT になり、
    // 受け入れ判定はそれを正当に「永続化セッションなし」と解釈してしまう。パスに NUL バイトを含めると
    // どのプラットフォームでも fs.access が ERR_INVALID_ARG_VALUE で reject するので、
    // 「ENOENT 以外のエラー」の契約を確実にテストできる。
    sessionServiceMock.sidecarPath.mockReturnValue(
      path.join(nonDirectory, 'sidecar\0.json'),
    );

    await expect(
      admission.reserveCreate(SESSION_ID, {
        bridge,
        workspaceCwd: '/one',
      }),
    ).rejects.toMatchObject({
      code: 'session_id_admission_unavailable',
      details: { retryable: true },
    });
  });

  // 【補足】ブリッジへの問い合わせが SessionNotFoundError 以外で失敗したら、稼働していないと誤判定せず
  // 再試行可能エラーで拒否すること（fail-closed）。
  it('fails closed when a bridge cannot be inspected', async () => {
    const bridge = {
      getSessionSummary() {
        throw new Error('bridge unavailable');
      },
    } as unknown as AcpSessionBridge;
    const admission = createRequestedSessionIdAdmission({
      archiveCoordinator: new SessionArchiveCoordinator(),
      getBridges: () => [bridge],
      getPersistenceTargets: () => [],
    });

    await expect(
      admission.reserveCreate(SESSION_ID, {
        bridge,
        workspaceCwd: '/one',
      }),
    ).rejects.toMatchObject({
      code: 'session_id_admission_unavailable',
      details: { retryable: true },
    });
  });

  // 【補足】ブリッジ一覧の取得自体が失敗した場合も同様に fail-closed になること。
  it('fails closed when live bridges cannot be enumerated', async () => {
    const bridge = fakeBridge();
    const admission = createRequestedSessionIdAdmission({
      archiveCoordinator: new SessionArchiveCoordinator(),
      getBridges: () => {
        throw new Error('registry unavailable');
      },
      getPersistenceTargets: () => [],
    });

    await expect(
      admission.reserveCreate(SESSION_ID, {
        bridge,
        workspaceCwd: '/one',
      }),
    ).rejects.toMatchObject({
      code: 'session_id_admission_unavailable',
      details: { retryable: true },
    });
  });
});
