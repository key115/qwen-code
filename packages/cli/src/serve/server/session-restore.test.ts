/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: session-restore.ts の restoreSessionCore()（保存済みセッションの load/resume を
// 行う HTTP 非依存の中核処理）のユニットテスト。本体は serve/routes/session.ts のルートや serve/server.ts、
// serve/run-qwen-serve.ts から呼ばれる。ここでは依存（worktree サイドカーの読み込み、アーカイブ判定、
// ストレージ、ライブ会話のメタデータ、プロンプト終端台帳）をすべてモックし、主に次を検証する:
// - 復元中に worktree サイドカーが消えたり旧形式に変わった場合の破棄処理
// - キャンセル判定（isCancelled）の 2 つの分岐（worktree 調整の前／後）と後片付けの待ち方
// - 失敗やキャンセル時に予約（reservation）や worktree 所有権が必ず解放されること
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionArchiveCoordinator } from './session-archive.js';
import type { RequestedSessionIdAdmission } from '../session-id-admission.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import type { WorkspaceRuntimeProvenance } from '../managed-scratch-workspace.js';
import { restoreSessionCore } from './session-restore.js';

// These cases drive the core directly rather than through supertest. The
// route-level suite records why: an HTTP disconnect assertion depends on
// Node's close-event timing and is flaky in CI. The cancellation predicate is
// the seam the extraction introduced, so it can be flipped deterministically
// here — which is the only way to pin the two cleanup arms and the telemetry
// sink that the HTTP oracle passes with mutated.
//
// 日本語
// これらのケースは supertest（HTTP 経由）ではなく中核処理を直接動かす。理由はルートレベルのスイートに記録されている:
// HTTP の切断に関するアサーションは Node の close イベントのタイミングに依存し、CI で不安定になる。
// キャンセル判定の述語は、この抽出（restoreSessionCore への切り出し）で導入された差し込み口なので、ここでは
// 決定的に切り替えられる — それが、HTTP 側の判定基準（oracle）では変異させても合格してしまう 2 つの後片付けの
// 分岐とテレメトリの出力先を固定する唯一の方法である。
// 【補足】vi.hoisted() で作ったモックは、巻き上げられる vi.mock() のファクトリ内から参照できる。
const mocks = vi.hoisted(() => ({
  readWorktreeSessionStrict: vi.fn(),
  resolveSessionIdForRestore: vi.fn(),
  assertSessionRestorable: vi.fn(),
  readLoadableLiveConversationMetadata: vi.fn(),
  reconcileDanglingPromptTerminals: vi.fn(),
  readRecentPromptTerminals: vi.fn(),
  sessionService: {
    getWorktreeSessionPath: vi.fn((id: string) => `/store/${id}.worktree.json`),
    readCreationMetadata: vi.fn(),
  },
}));

// 【補足】各モジュールは実装を残しつつ（importOriginal でスプレッド）、テストで制御したい関数だけを差し替える。
// workspace-runtime-storage.js は丸ごと置き換え、ストレージ文脈はそのまま fn() を実行し、
// セッションサービスは mocks.sessionService を返す。
vi.mock(
  '@qwen-code/qwen-code-core/services/worktreeSessionService.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/services/worktreeSessionService.js')
    >()),
    readWorktreeSessionStrict: mocks.readWorktreeSessionStrict,
  }),
);
vi.mock('./session-archive.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./session-archive.js')>()),
  resolveSessionIdForRestore: mocks.resolveSessionIdForRestore,
  assertSessionRestorable: mocks.assertSessionRestorable,
}));
vi.mock('../workspace-runtime-storage.js', () => ({
  runWithWorkspaceRuntimeStorage: (
    _runtime: unknown,
    fn: () => Promise<unknown>,
  ) => fn(),
  createWorkspaceRuntimeSessionService: () => mocks.sessionService,
}));
vi.mock('../../runtime/live-session-source.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../runtime/live-session-source.js')
  >()),
  readLoadableLiveConversationMetadata:
    mocks.readLoadableLiveConversationMetadata,
}));
vi.mock('../prompt-terminal-ledger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../prompt-terminal-ledger.js')>()),
  reconcileDanglingPromptTerminals: mocks.reconcileDanglingPromptTerminals,
  readRecentPromptTerminals: mocks.readRecentPromptTerminals,
}));

const SESSION_ID = '11111111-2222-4333-8444-555555555555';
const WORKSPACE_CWD = '/ws';

// 【補足】テスト用の偽物群:
// - restoredSession(): ブリッジが返す復元済みセッションの最小形。
// - fakeBridge(): ACP セッションブリッジ（子プロセスのエージェントとの接続管理）の偽物。overrides で一部差し替え。
// - fakeRuntime(): WorkspaceRuntime の偽物。provenance はランタイムの出自（既存／ライブ会話用など）。
// - archiveCoordinator: 共有レーンを取らずにそのまま fn() を実行するだけの偽物。
// - fakeAdmission(): 要求されたセッション ID の予約（reserveRestore）と、その解放 release のスパイ。
function restoredSession() {
  return {
    sessionId: SESSION_ID,
    clientId: 'client-1',
    attached: false,
    hasActivePrompt: false,
    currentCwd: undefined as string | undefined,
  };
}

function fakeBridge(overrides: Record<string, unknown> = {}) {
  return {
    loadSession: vi.fn(async () => restoredSession()),
    resumeSession: vi.fn(async () => restoredSession()),
    detachClient: vi.fn(async () => {}),
    killSession: vi.fn(async () => {}),
    changeSessionCwd: vi.fn(async (_id: string, req: { path: string }) => ({
      newCwd: req.path,
    })),
    setSessionWorktree: vi.fn(),
    fireDeferredRestoreAskUserQuestionPrompt: undefined,
    discardDeferredRestoreAskUserQuestionPrompt: undefined,
    ...overrides,
  };
}

function fakeRuntime(
  bridge: ReturnType<typeof fakeBridge>,
  provenance: WorkspaceRuntimeProvenance = 'existing',
): WorkspaceRuntime {
  return {
    bridge,
    workspaceCwd: WORKSPACE_CWD,
    workspaceId: 'ws-1',
    provenance,
    sessionRuntimeBaseDir: '/store',
    trusted: true,
  } as unknown as WorkspaceRuntime;
}

const archiveCoordinator = {
  runSharedMany: async <T>(_ids: string[], fn: () => Promise<T>) => fn(),
} as unknown as SessionArchiveCoordinator;

function fakeAdmission() {
  const release = vi.fn();
  const admission = {
    reserveRestore: vi.fn(() => ({ release })),
  } as unknown as RequestedSessionIdAdmission;
  return { admission, release };
}

// 【補足】`Parameters<typeof f>[0]` は関数 f の第 1 引数の型を取り出す TypeScript のユーティリティ型。
// coreOptions() は restoreSessionCore() に渡す既定のオプション（action: 'load'、キャンセルなし）を作り、
// 予約解放のスパイ release と一緒に返す。
type CoreOptions = Parameters<typeof restoreSessionCore>[0];

function coreOptions(
  runtime: WorkspaceRuntime,
  overrides: Partial<CoreOptions> = {},
) {
  const { admission, release } = fakeAdmission();
  return {
    release,
    options: {
      action: 'load' as const,
      runtime,
      workspaceCwd: WORKSPACE_CWD,
      sessionId: SESSION_ID,
      archiveCoordinator,
      requestedSessionIdAdmission: admission,
      assertRuntimeGenerationOpen: undefined,
      daemonLog: undefined,
      materializeLiveConversationDirectory: undefined,
      historyPageSize: undefined,
      liveReplayMode: undefined,
      compactedReplayMode: undefined,
      clientId: undefined,
      approvalMode: undefined,
      restoreSource: {},
      isCancelled: () => false,
      ...overrides,
    },
  };
}

/** Lets every pending microtask run; a bare `await null` samples too early. （保留中のマイクロタスクをすべて実行させる。素の `await null` では判定が早すぎる。） */
async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

// 【補足】条件が真になるまで flush() を最大 500 回繰り返して待つ。成立しなければ例外でテストを失敗させる。
async function until(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (predicate()) return;
    await flush();
  }
  throw new Error('condition never became true');
}

beforeEach(() => {
  vi.clearAllMocks();
  // A missing sidecar keeps the reconcile a no-op, so these cases observe the
  // cancellation arms rather than the worktree classification rules.
  // 日本語
  // サイドカーが存在しない状態にしておけば worktree の調整は何もしないので、これらのケースは worktree の
  // 分類ルールではなくキャンセルの分岐を観測できる。
  mocks.readWorktreeSessionStrict.mockResolvedValue({ state: 'missing' });
  mocks.resolveSessionIdForRestore.mockResolvedValue(undefined);
  mocks.assertSessionRestorable.mockResolvedValue(undefined);
  mocks.readLoadableLiveConversationMetadata.mockResolvedValue({});
  mocks.reconcileDanglingPromptTerminals.mockResolvedValue(undefined);
  mocks.readRecentPromptTerminals.mockReturnValue([]);
  mocks.sessionService.readCreationMetadata.mockResolvedValue({});
  mocks.sessionService.getWorktreeSessionPath.mockImplementation(
    (id: string) => `/store/${id}.worktree.json`,
  );
});

describe('restoreSessionCore', () => {
  // 【補足】strictSidecar は workspaceCwd を持つ新形式（strict）の worktree サイドカー、legacySidecar は
  // workspaceCwd を持たない旧形式。strict の場合だけ所有権ロックの下で厳密に検証される。
  // `as const` はリテラル型として固定する指定（'valid' が string ではなく 'valid' 型になる）。
  const strictSidecar = () =>
    ({
      state: 'valid',
      session: {
        workspaceCwd: WORKSPACE_CWD,
        originalCwd: WORKSPACE_CWD,
        worktreePath: `${WORKSPACE_CWD}/.qwen/worktrees/task`,
        worktreeBranch: 'worktree-task',
        slug: 'task',
      },
    }) as const;
  const legacySidecar = () =>
    ({
      state: 'valid',
      session: {
        originalCwd: WORKSPACE_CWD,
        worktreePath: `${WORKSPACE_CWD}/.qwen/worktrees/task`,
        worktreeBranch: 'worktree-task',
        slug: 'task',
      },
    }) as const;

  it.each(['missing', 'legacy'] as const)(
    'discards a cold restore when its strict worktree sidecar becomes %s',
    async (state) => {
      // Pre-read, then the read under the ownership lock: both strict.
      // 事前読み込みと、所有権ロック下での読み込み: どちらも strict。
      // 【補足】その後（復元中の再読み込み）でサイドカーが missing / legacy に変わると、復元は
      // 「Worktree sidecar ... during restore」エラーで破棄され、セッションは kill され、cwd 変更も
      // 保留中の AskUserQuestion プロンプトの発火も行われない。予約は必ず解放される。
      mocks.readWorktreeSessionStrict
        .mockResolvedValueOnce(strictSidecar())
        .mockResolvedValueOnce(strictSidecar())
        .mockResolvedValue(
          state === 'missing' ? { state: 'missing' } : legacySidecar(),
        );
      const bridge = fakeBridge({
        fireDeferredRestoreAskUserQuestionPrompt: vi.fn(),
        discardDeferredRestoreAskUserQuestionPrompt: vi.fn(),
      });
      const { options, release } = coreOptions(fakeRuntime(bridge));

      await expect(restoreSessionCore(options)).rejects.toThrow(
        /Worktree sidecar .* during restore/,
      );
      expect(bridge.loadSession).toHaveBeenCalledWith(
        expect.objectContaining({ deferAutomaticWorkUntilCwdRestore: true }),
      );
      expect(bridge.killSession).toHaveBeenCalledWith(SESSION_ID, {
        requireZeroAttaches: true,
      });
      expect(bridge.changeSessionCwd).not.toHaveBeenCalled();
      expect(
        bridge.fireDeferredRestoreAskUserQuestionPrompt,
      ).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledOnce();
    },
  );

  it('keeps the lock-free legacy path when the locked read is already legacy', async () => {
    // A reset or transfer can replace a strict sidecar while the restore
    // waits for the ownership lock. The locked read is authoritative: a
    // legacy record there never earned the automatic-work hold, so the
    // restore must not disarm it with a failure the older path tolerated.
    // 日本語
    // 復元が所有権ロックを待っている間に、リセットや移譲で strict のサイドカーが置き換えられることがある。
    // ロック下での読み込みが正となる: そこで旧形式の記録だったなら、自動作業の保留（automatic-work hold）を
    // 受ける資格はそもそもなかったので、復元は旧来の経路が許容していた失敗でそれを解除してはならない。
    // 【補足】つまりロックを取らない legacy 経路のまま正常に復元され、deferAutomaticWorkUntilCwdRestore も付かない。
    mocks.readWorktreeSessionStrict
      .mockResolvedValueOnce(strictSidecar())
      .mockResolvedValueOnce(legacySidecar())
      .mockResolvedValue(legacySidecar());
    const bridge = fakeBridge({
      fireDeferredRestoreAskUserQuestionPrompt: vi.fn(),
      discardDeferredRestoreAskUserQuestionPrompt: vi.fn(),
    });
    const { options, release } = coreOptions(fakeRuntime(bridge));

    const result = await restoreSessionCore(options);

    expect(result.kind).toBe('restored');
    expect(bridge.loadSession).toHaveBeenCalledWith(
      expect.not.objectContaining({ deferAutomaticWorkUntilCwdRestore: true }),
    );
    expect(bridge.killSession).not.toHaveBeenCalled();
    expect(bridge.changeSessionCwd).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });

  // 【補足】正常系: 復元結果が 'restored' で、ブリッジの loadSession が 1 回呼ばれ、予約が解放される。
  it('returns the restored session and releases the reservation', async () => {
    const bridge = fakeBridge();
    const { options, release } = coreOptions(fakeRuntime(bridge));

    const result = await restoreSessionCore(options);

    expect(result.kind).toBe('restored');
    expect(bridge.loadSession).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
  });

  // 【補足】キャンセル分岐その 1（worktree 調整の前）: 後片付け（killSession）は開始されるが await されず、
  // 呼び出し元は kill の完了を待たずに { kind: 'cancelled' } を受け取る。gate（手動で resolve する Promise）で
  // kill を途中で止めて、それを確認する。
  it('cancels before the worktree reconcile without awaiting the cleanup', async () => {
    let openGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    let killStarted = false;
    let killFinished = false;
    const bridge = fakeBridge({
      killSession: vi.fn(async () => {
        killStarted = true;
        await gate;
        killFinished = true;
      }),
    });
    const { options, release } = coreOptions(fakeRuntime(bridge), {
      isCancelled: () => true,
    });

    const result = await restoreSessionCore(options);

    expect(result).toEqual({ kind: 'cancelled' });
    // One sidecar read only: the pre-restore read. The reconcile never ran,
    // which is what places this arm before it rather than after.
    // 日本語
    // サイドカーの読み込みは復元前の 1 回だけ。調整は一度も走っていない — これがこの分岐を調整の後ではなく
    // 前に位置づける根拠になる。
    expect(mocks.readWorktreeSessionStrict).toHaveBeenCalledTimes(1);
    expect(killStarted).toBe(true);
    // `void cleanupRestoredSession()` — the caller is not held for the kill.
    // `void cleanupRestoredSession()`（結果を待たない呼び出し）— 呼び出し元は kill の完了まで待たされない。
    expect(killFinished).toBe(false);
    expect(release).toHaveBeenCalledTimes(1);

    openGate();
    await until(() => killFinished);
  });

  // 【補足】キャンセル分岐その 2（worktree 調整の後）: こちらは後片付けを await するので、kill が終わるまで
  // restoreSessionCore() の Promise は解決しない。
  it('cancels after the worktree reconcile and awaits the cleanup', async () => {
    let openGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    let killStarted = false;
    let killFinished = false;
    const bridge = fakeBridge({
      killSession: vi.fn(async () => {
        killStarted = true;
        await gate;
        killFinished = true;
      }),
    });
    // Flip on the reconcile's own sidecar read rather than on a call ordinal:
    // the boundary being pinned is "the reconcile has run", so reordering the
    // two predicate calls must not be able to satisfy this fixture.
    // 日本語
    // 呼び出し回数の序数ではなく、調整自身によるサイドカー読み込みをきっかけに切り替える: 固定したい境界は
    // 「調整が実行された」ことなので、2 回の述語呼び出しの順序を入れ替えてもこのフィクスチャを満たせては
    // ならない。
    const { options, release } = coreOptions(fakeRuntime(bridge), {
      isCancelled: () => mocks.readWorktreeSessionStrict.mock.calls.length >= 2,
    });

    let settled = false;
    const pending = restoreSessionCore(options).then((r) => {
      settled = true;
      return r;
    });
    await until(() => killStarted);

    // Two sidecar reads: the pre-restore read and the reconcile's own read.
    // サイドカーの読み込みは 2 回: 復元前の読み込みと、調整自身の読み込み。
    expect(mocks.readWorktreeSessionStrict).toHaveBeenCalledTimes(2);
    // `await cleanupRestoredSession()` — the core must not settle first.
    // `await cleanupRestoredSession()` — 中核処理が先に完了（settle）してはならない。
    expect(settled).toBe(false);
    expect(killFinished).toBe(false);

    openGate();
    const result = await pending;

    expect(result).toEqual({ kind: 'cancelled' });
    expect(killFinished).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
  });

  // 【補足】呼び出し元から引き継いだ worktree 所有権（worktreeRestoreHandoff）は、キャンセル時もブリッジ失敗時も
  // 必ず 1 回解放される（解放漏れがあると worktree がロックされたままになる）。it.each で 2 パターンを回す。
  it.each(['cancellation', 'bridge failure'] as const)(
    'releases inherited worktree ownership on %s',
    async (outcome) => {
      mocks.readWorktreeSessionStrict.mockResolvedValue(strictSidecar());
      const handoffRelease = vi.fn();
      const bridge = fakeBridge({
        ...(outcome === 'bridge failure'
          ? {
              loadSession: vi.fn(async () => {
                throw new Error('bridge exploded');
              }),
            }
          : {}),
      });
      const { options, release } = coreOptions(fakeRuntime(bridge), {
        isCancelled: () => outcome === 'cancellation',
        worktreeRestoreHandoff: {
          worktreeKey: strictSidecar().session.worktreePath,
          release: handoffRelease,
        },
      });

      if (outcome === 'cancellation') {
        await expect(restoreSessionCore(options)).resolves.toEqual({
          kind: 'cancelled',
        });
        expect(bridge.killSession).toHaveBeenCalledWith(SESSION_ID, {
          requireZeroAttaches: true,
        });
      } else {
        await expect(restoreSessionCore(options)).rejects.toThrow(
          'bridge exploded',
        );
      }
      expect(handoffRelease).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】内部ランタイム（provenance: 'live-conversation'）では、解決されたワークスペースの cwd を
  // onWorkspaceResolved コールバックでちょうど 1 回通知する。
  it('publishes the resolved workspace once for an internal runtime', async () => {
    const bridge = fakeBridge();
    const onWorkspaceResolved = vi.fn();
    mocks.resolveSessionIdForRestore.mockResolvedValue(SESSION_ID);
    mocks.assertSessionRestorable.mockResolvedValue({ kind: 'workspace' });
    const { options } = coreOptions(fakeRuntime(bridge, 'live-conversation'), {
      onWorkspaceResolved,
      materializeLiveConversationDirectory: async () => '/ws/live/1',
    });

    const result = await restoreSessionCore(options);

    expect(result.kind).toBe('restored');
    expect(onWorkspaceResolved).toHaveBeenCalledTimes(1);
    expect(onWorkspaceResolved).toHaveBeenCalledWith(WORKSPACE_CWD);
  });

  // 【補足】ブリッジの復元が例外を投げても、エラーは呼び出し元へ伝播しつつ予約は解放される（finally 相当）。
  it('releases the reservation when the bridge restore fails', async () => {
    const bridge = fakeBridge({
      loadSession: vi.fn(async () => {
        throw new Error('bridge exploded');
      }),
    });
    const { options, release } = coreOptions(fakeRuntime(bridge));

    await expect(restoreSessionCore(options)).rejects.toThrow(
      'bridge exploded',
    );

    expect(release).toHaveBeenCalledTimes(1);
  });
});
