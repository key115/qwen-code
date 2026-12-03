/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: pr-watch-deps.ts（createPrWatchDeps / resolveGithubChannelWatchHost）の
// ユニットテスト。PR ウォッチの 2 つの継ぎ目（seam）—観測（watch: pr-watch-observation.ts）と
// ドレイン（drain: pr-watch-drain.ts）—に渡す依存オブジェクトが正しく組み立てられるかを検証する。
// 主な観点:
//   - 有効化ゲート（購読イベントが無ければ undefined）と許可ホスト集合の作り方
//   - 両 seam が同じウォッチディレクトリ・ロックレジストリ・言語設定を共有すること
//   - セッションの起床（wakeSession）・プロンプト受付（admitPrompt）での排他制御、信頼（trust）ゲート
//   - readPushedHeads: セッション自身が push した SHA の台帳（autofix-pr の状態ファイル）の読み取り
// 外部依存（gh hosts の読み取り、バインディング走査、プロンプト受付、worktree 列挙）は vi.mock で差し替え、
// SessionArchiveCoordinator や状態ファイルは本物を使う。本体の呼び出し元は run-qwen-serve.ts。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

// 【補足】vi.hoisted() は vi.mock() より先に評価される値を作るための仕組み。vi.mock のファクトリは
// import より前（モジュール読み込み時）に巻き上げ（hoist）て実行されるため、通常の const は参照できない。
const readGhConfiguredHostsMock = vi.hoisted(() => vi.fn());
const scanWorkspaceBindingsMock = vi.hoisted(() => vi.fn());
const admitSessionPromptMock = vi.hoisted(() => vi.fn());
const cloneWorktreesOfMock = vi.hoisted(() => vi.fn());
const vouchedScanRootsMock = vi.hoisted(() => vi.fn());

vi.mock('./pr-watch-gh-hosts.js', () => ({
  readGhConfiguredHosts: readGhConfiguredHostsMock,
}));
vi.mock('../routes/session-pr-bindings.js', () => ({
  scanWorkspaceBindings: scanWorkspaceBindingsMock,
}));
vi.mock('../routes/session-prompt-admission.js', () => ({
  admitSessionPrompt: admitSessionPromptMock,
}));
vi.mock('../routes/autofix-pr-watches.js', () => ({
  cloneWorktreesOf: cloneWorktreesOfMock,
}));
// Only the vouching is isolated; autofixPrPaths and readState stay real so the
// ledger cases still read genuine state files. Vouching needs a real git
// worktree anchor and otherwise keeps just the first root, which would hide the
// ordering this suite pins. It has its own coverage in the state suite.
// 日本語
// 差し替えるのは vouching（スキャン対象ルートの保証付け）だけ。autofixPrPaths と readState は本物のまま
// なので、台帳（ledger）のケースは実際の状態ファイルを読む。vouching には本物の git worktree の
// アンカーが必要で、それが無いと先頭のルートしか残さないため、このスイートが固定したい順序が隠れてしまう。
// vouching 自体は state のテストスイートで別途検証されている。
// 【補足】importOriginal() で本物のモジュールを読み込み、スプレッドで展開してから一部だけ上書きする
// 「部分モック」の書き方。
vi.mock('../../commands/autofix-pr/state.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  vouchedScanRoots: vouchedScanRootsMock,
}));

import {
  createPrWatchDeps,
  resolveGithubChannelWatchHost,
} from './pr-watch-deps.js';
import {
  resolvePrWatchSubscription,
  type HostedGithubChannel,
  type SessionPrWatchConfig,
} from './pr-watch-config.js';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import {
  autofixPrPaths,
  type AutofixPrState,
} from '../../commands/autofix-pr/state.js';
import {
  SessionArchivedError,
  SessionArchivingError,
  SessionNotFoundError,
} from '../acp-session-bridge.js';
import {
  WorktreeMarkerMissingError,
  WorktreeResetInterruptedError,
  WorktreeSessionSupersededError,
} from './worktree-reset-errors.js';
import {
  createWorkspaceGenerationGuard,
  WorkspaceGenerationClosedError,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import type { SessionRestoreResult } from './session-restore.js';
import {
  DaemonDrainingError,
  SessionArchiveCoordinator,
} from './session-archive.js';
import type { ConversationRuntimeActivityGate } from '../conversations/conversation-runtime-activity.js';

// 【補足】テスト共通の定数: ワークスペースのパス、セッション ID、監視対象 PR の URL。
const CWD = '/ws';
const SESSION = 'session-1';
const URL = 'https://github.com/o/r/pull/42';

// 【補足】テスト用 WorkspaceRuntime のファクトリ。bridge（ACP セッションブリッジ）のメソッドは vi.fn() で、
// 既定は「非 primary・信頼済み」のワークスペース。`as unknown as` は Java のダウンキャストに近い強制型変換。
function runtime(overrides: Partial<WorkspaceRuntime> = {}): WorkspaceRuntime {
  return {
    workspaceCwd: CWD,
    workspaceId: 'ws',
    primary: false,
    trusted: true,
    bridge: {
      listWorkspaceSessions: vi.fn(() => []),
      detachClient: vi.fn(async () => {}),
      // Present so "release does not kill" is a real assertion: against a
      // bridge that never had the method, `toBeUndefined()` holds no matter
      // what the code does.
      // 日本語: 「release は kill しない」を本物のアサーションにするため存在させている。
      // そもそもメソッドを持たないブリッジに対しては、コードが何をしても `toBeUndefined()` が成立してしまう。
      killSession: vi.fn(async () => {}),
    },
    ...overrides,
  } as unknown as WorkspaceRuntime;
}

// 【補足】autofix-pr の状態ファイル（AutofixPrState）のテスト用ファクトリ。pushedShas が
// 「このセッション自身が push した SHA」の台帳で、readPushedHeads のテストで使う。
function state(overrides: Partial<AutofixPrState> = {}): AutofixPrState {
  return {
    version: 1,
    sessionId: SESSION,
    host: 'github.com',
    owner: 'o',
    repo: 'r',
    prNumber: 42,
    remote: 'origin',
    pushTarget: 'origin',
    headRefName: 'head',
    baseRefName: 'main',
    branch: 'b',
    worktreePath: '/wt',
    viewer: 'v',
    prAuthor: 'a',
    lastKnownHeadSha: 'a'.repeat(40),
    pushedShas: ['b'.repeat(40)],
    handledCommentIds: [],
    postedCommentIds: [],
    ...overrides,
  } as AutofixPrState;
}

describe('createPrWatchDeps', () => {
  let dir: string;
  // A real coordinator: the admission envelope's shared hold and its
  // shutdown seal are the behaviour under test, so a stub would prove nothing.
  // 日本語: 本物のコーディネーターを使う: 受付処理を包む共有ロック（shared hold）と、シャットダウン時の
  // 封印（seal）こそがテスト対象なので、スタブでは何も証明できない。
  let coordinator: SessionArchiveCoordinator;
  let restore: ReturnType<
    typeof vi.fn<(input: unknown) => Promise<SessionRestoreResult>>
  >;

  beforeEach(async () => {
    vi.clearAllMocks();
    coordinator = new SessionArchiveCoordinator();
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pr-watch-deps-'));
    readGhConfiguredHostsMock.mockReturnValue(new Set<string>());
    scanWorkspaceBindingsMock.mockResolvedValue(false);
    cloneWorktreesOfMock.mockResolvedValue([]);
    // Identity: for the single-root fixtures this matches the real fallback,
    // which keeps only the first root when no git anchor can be established.
    // 日本語: 恒等関数: 単一ルートのフィクスチャでは、git アンカーを確立できないときに先頭ルートだけを
    // 残す本物のフォールバックと同じ結果になる。
    vouchedScanRootsMock.mockImplementation((roots: string[]) => roots);
    restore = vi.fn(
      async () => ({ kind: 'cancelled' }) as SessionRestoreResult,
    );
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  // 【補足】build(): 既定の設定（head_change を明示購読）で createPrWatchDeps を呼び、
  // 戻り値 { watch, drain } を返すヘルパー。overrides で各依存を差し替えられる。
  function build(
    overrides: {
      runtimes?: WorkspaceRuntime[];
      hosted?: readonly HostedGithubChannel[];
      withCoordinator?: boolean;
      activity?: ConversationRuntimeActivityGate;
      deadline?: number;
      config?: SessionPrWatchConfig;
      language?: 'en' | 'zh';
    } = {},
  ) {
    const runtimes = overrides.runtimes ?? [runtime()];
    const config = overrides.config ?? {
      events: new Set(['head_change']),
      explicit: true,
      wakeDormant: true,
      actions: undefined,
    };
    const deps = createPrWatchDeps({
      workspaceRegistry: { listAll: () => runtimes } as never,
      subscription: resolvePrWatchSubscription(config, overrides.hosted ?? []),
      wakeDormant: config.wakeDormant,
      archiveCoordinator: () =>
        overrides.withCoordinator === false ? undefined : coordinator,
      conversationRuntimeActivity: () => overrides.activity,
      restore: restore as never,
      hostedGithubChannels: () => overrides.hosted ?? [],
      ...(overrides.language ? { language: overrides.language } : {}),
      ...(overrides.deadline !== undefined
        ? { promptDeadlineMs: overrides.deadline }
        : {}),
    });
    if (!deps) throw new Error('expected watch deps for this fixture');
    return deps;
  }

  it('returns undefined when the subscription subscribes nothing', () => {
    // The single enablement gate: no event means no deps, so neither the tick
    // nor the drain can claim the watch directory or spend gh.
    // 日本語: 唯一の有効化ゲート: イベントが無ければ deps も無い。したがって tick（定期観測）も
    // drain もウォッチディレクトリを占有したり gh を消費したりできない。
    const deps = createPrWatchDeps({
      workspaceRegistry: { listAll: () => [runtime()] } as never,
      subscription: resolvePrWatchSubscription(
        {
          events: new Set(),
          explicit: true,
          wakeDormant: true,
          actions: undefined,
        },
        [],
      ),
      wakeDormant: true,
      archiveCoordinator: () => coordinator,
      restore: restore as never,
      hostedGithubChannels: () => [],
    });
    expect(deps).toBeUndefined();
  });

  it('maps a channel base URL to the bare web host', () => {
    // The channel's REST root is not the host its PRs live on: github.com's is
    // api.github.com, and a data-residency tenant splits the two as well. The
    // alias must key on the same notion as the allowed set.
    // 日本語: チャネルの REST ルートは、その PR が存在するホストではない。github.com の REST ルートは
    // api.github.com であり、データレジデンシー（data-residency）テナントでも両者は分かれる。
    // 別名は許可ホスト集合と同じ概念（Web ホスト）をキーにしなければならない。
    expect(resolveGithubChannelWatchHost('https://api.github.com')).toBe(
      'github.com',
    );
    expect(resolveGithubChannelWatchHost('https://api.acme.ghe.com')).toBe(
      'acme.ghe.com',
    );
    expect(resolveGithubChannelWatchHost('https://www.ghe.example.com')).toBe(
      'ghe.example.com',
    );
    // The watch identity deliberately drops the port; two channels on one
    // hostname share one entry.
    // 日本語: ウォッチ識別子は意図的にポートを落とす。同じホスト名の 2 つのチャネルは 1 エントリを共有する。
    expect(resolveGithubChannelWatchHost('https://ghe.example.com:8443')).toBe(
      'ghe.example.com',
    );
    expect(resolveGithubChannelWatchHost(undefined)).toBe('github.com');
  });

  it('always allows github.com and adds the gh hosts and hosted origins', () => {
    readGhConfiguredHostsMock.mockReturnValue(new Set(['ghe.example.com']));
    const { watch } = build({
      hosted: [
        {
          name: 'acme',
          host: resolveGithubChannelWatchHost('https://api.acme.ghe.com')!,
        },
      ],
    });
    // The bare hostname, not the origin URL: the watch identity carries no
    // scheme and no port, so an origin-shaped entry would never match.
    // 日本語: オリジン URL ではなく素のホスト名。ウォッチ識別子はスキームもポートも持たないので、
    // オリジン形式のエントリは決して一致しない。
    expect(watch.allowedHosts.has('https://acme.ghe.com')).toBe(false);
    expect([...watch.allowedHosts].sort()).toEqual([
      'acme.ghe.com',
      'ghe.example.com',
      'github.com',
    ]);
  });

  // 【補足】観測とドレインが別のディレクトリやロックを持つと、同じファイルへの排他が効かなくなる。
  it('shares one watch directory and lock registry between both seams', () => {
    const { watch, drain } = build();
    expect(drain.watchDir).toBe(watch.watchDir);
    expect(drain.locks).toBe(watch.locks);
  });

  it('carries the subscription to the observation seam', () => {
    const { watch } = build({
      config: {
        events: new Set(['state_change']),
        explicit: true,
        wakeDormant: true,
        actions: undefined,
      },
    });
    expect([...watch.eventsForHost!('github.com')]).toEqual(['state_change']);
  });

  it('carries actions and wakeDormant to the drain', () => {
    // Both were declared-and-read seams with no setter until the operator
    // setting existed; a drain that never receives them silently stays on
    // the legacy single winner and always wakes dormant sessions.
    // 日本語: どちらも運用者向け設定ができるまでは「宣言され読まれるがセッターが無い」継ぎ目だった。
    // これらを受け取らないドレインは黙って従来の単一勝者のままになり、常に休眠セッションを起こしてしまう。
    const actions = new Map([['review:head_change', 'Attribute it.']]);
    const { drain } = build({
      config: {
        events: new Set(['head_change']),
        explicit: true,
        wakeDormant: false,
        actions,
      },
    });
    expect(drain.actionsForEvent!('head_change', 'github.com')).toBe(actions);
    expect(drain.wakeDormant).toBe(false);
  });

  it('carries the language to both seams', () => {
    // The wiring this feature exists for: one value reaches the observation
    // and the drain together, so they cannot disagree about the locale within
    // one boot.
    // 日本語: この機能が存在する理由となる配線: 1 つの値が観測とドレインに同時に届くので、
    // 1 回の起動の中でロケールについて両者の意見が食い違うことはない。
    const { watch, drain } = build({ language: 'zh' });
    expect(watch.language).toBe('zh');
    expect(drain.language).toBe('zh');
  });

  it('leaves the language absent so both seams stay English', () => {
    const { watch, drain } = build();
    expect(watch.language).toBeUndefined();
    expect(drain.language).toBeUndefined();
  });

  it('leaves actions absent so the drain keeps the legacy single winner', () => {
    const { drain } = build();
    expect(drain.actionsForEvent!('head_change', 'github.com')).toBeUndefined();
    expect(drain.wakeDormant).toBe(true);
  });

  it('reuses an injected lock registry across both seams', () => {
    // A rebuild after the hosted channels change must keep the registry, or a
    // channel committing between the observation's and the drain's read hands
    // them different in-process locks for the same files.
    // 日本語: ホスト型チャネルが変わった後の再構築でもレジストリを保持しなければならない。さもないと、
    // 観測とドレインの読み取りの間にチャネルがコミットした場合、同じファイルに対して別々の
    // プロセス内ロックを渡すことになる。
    const locks = new PathMutexRegistry();
    const config: SessionPrWatchConfig = {
      events: new Set(['head_change']),
      explicit: true,
      wakeDormant: true,
      actions: undefined,
    };
    const deps = createPrWatchDeps({
      workspaceRegistry: { listAll: () => [runtime()] } as never,
      subscription: resolvePrWatchSubscription(config, []),
      wakeDormant: config.wakeDormant,
      archiveCoordinator: () => coordinator,
      restore: restore as never,
      hostedGithubChannels: () => [],
      locks,
    });
    if (!deps) throw new Error('expected watch deps for this fixture');
    const { watch, drain } = deps;
    expect(watch.locks).toBe(locks);
    expect(drain.locks).toBe(locks);
  });

  // 【補足】isSessionLive: ブリッジが現在そのセッションを保持（ライブ）しているかの判定。
  it('reports a session live only when the bridge lists it', () => {
    const live = runtime();
    const { drain } = build({ runtimes: [live] });
    expect(drain.isSessionLive(live, SESSION)).toBe(false);
    (
      live.bridge.listWorkspaceSessions as ReturnType<typeof vi.fn>
    ).mockReturnValue([{ sessionId: SESSION }]);
    expect(drain.isSessionLive(live, SESSION)).toBe(true);
  });

  it('treats an unreadable live list as not live rather than throwing', () => {
    const broken = runtime();
    (
      broken.bridge.listWorkspaceSessions as ReturnType<typeof vi.fn>
    ).mockImplementation(() => {
      throw new Error('bridge down');
    });
    const { drain } = build({ runtimes: [broken] });
    expect(drain.isSessionLive(broken, SESSION)).toBe(false);
  });

  // 【補足】scanBindings: ワークスペースのセッション⇔PR バインディング走査結果と、
  // 走査が部分的（partial）だったかのフラグをそのまま返すこと。
  it('carries the shared scan bindings and its partial flag', async () => {
    const rows = [{ sessionId: SESSION, workspaceCwd: CWD, prs: [] }];
    scanWorkspaceBindingsMock.mockImplementation(async (_rt, out) => {
      out.push(...rows);
      return true;
    });
    const { drain } = build();
    const result = await drain.scanBindings(runtime());
    expect(result.bindings).toEqual(rows);
    expect(result.partial).toBe(true);
  });

  it('maps every Gone restore error to gone and any other to unavailable', async () => {
    const { drain } = build();
    // One cell per class isGone lists. A class missing from that predicate
    // would leave a permanently-gone recipient retried on every tick.
    // 日本語: isGone が列挙するクラスごとに 1 ケース。述語から漏れたクラスがあると、永久に消えた
    // 受信者が tick のたびに再試行され続けてしまう。
    const goneErrors = [
      new SessionNotFoundError(SESSION),
      new SessionArchivedError(SESSION),
      new WorktreeSessionSupersededError(SESSION, 'replacement'),
      new WorktreeMarkerMissingError(SESSION),
      new WorktreeResetInterruptedError(SESSION),
    ];
    // Collected and compared as one array so a failure names the class that
    // regressed, without a second expect argument.
    // 日本語: 2 つ目の expect 引数を使わずに、どのクラスが退行したかを失敗時に示せるよう、
    // 1 つの配列に集めて比較する。
    const outcomes: Array<{ name: string; kind: string }> = [];
    for (const error of goneErrors) {
      restore.mockRejectedValueOnce(error);
      const outcome = await drain.wakeSession(SESSION, CWD);
      outcomes.push({ name: error.name, kind: outcome.kind });
    }
    expect(outcomes).toEqual(
      goneErrors.map((error) => ({ name: error.name, kind: 'gone' })),
    );
    // Deliberately not Gone: another process holds the writer now and may
    // release it, so the drain retries instead of excluding the recipient.
    // 日本語: 意図的に Gone ではない: 別プロセスが今 writer を保持しており解放する可能性があるので、
    // ドレインは受信者を除外せずに再試行する。
    restore.mockRejectedValueOnce(new Error('session_writer_conflict'));
    expect(await drain.wakeSession(SESSION, CWD)).toEqual({
      kind: 'unavailable',
    });
  });

  it('is unavailable without a runtime or a coordinator', async () => {
    const { drain } = build({ runtimes: [] });
    expect(await drain.wakeSession(SESSION, CWD)).toEqual({
      kind: 'unavailable',
    });
    const noCoordinator = build({ withCoordinator: false });
    expect(await noCoordinator.drain.wakeSession(SESSION, CWD)).toEqual({
      kind: 'unavailable',
    });
    expect(restore).not.toHaveBeenCalled();
  });

  it('releases the client the restore minted, without killing the session', async () => {
    const target = runtime();
    const { drain } = build({ runtimes: [target] });
    restore.mockResolvedValueOnce({
      kind: 'restored',
      session: { sessionId: SESSION, clientId: 'client-1' },
    } as unknown as SessionRestoreResult);
    const outcome = await drain.wakeSession(SESSION, CWD);
    expect(outcome.kind).toBe('restored');
    if (outcome.kind !== 'restored') throw new Error('unreachable');
    expect(target.bridge.detachClient).not.toHaveBeenCalled();
    await outcome.release();
    // Detach only: killing would drop the turn the drain just admitted.
    // 日本語: detach のみ: kill するとドレインが今受け付けたターンが失われてしまう。
    expect(target.bridge.detachClient).toHaveBeenCalledWith(
      SESSION,
      'client-1',
    );
    expect(target.bridge.killSession).not.toHaveBeenCalled();
  });

  // 【補足】ドレインが中継するテキストは「チャネル由来のプロンプト」として分類され、
  // ユーザー入力時に走るバインディングの補完（backfill）は起きない。冪等キーもそのまま渡る。
  it('admits relayed text as a channel turn so no binding backfill runs', async () => {
    admitSessionPromptMock.mockReturnValue({ deduplicated: false });
    const { drain } = build();
    const result = await drain.admitPrompt(runtime(), SESSION, 'text', 'key-1');
    expect(result).toEqual({ deduplicated: false });
    const [, input] = admitSessionPromptMock.mock.calls[0] as [
      unknown,
      { classification: Record<string, unknown>; idempotencyKey: string },
    ];
    expect(input.classification).toEqual({
      channelPrompt: true,
      requestedChannelPrompt: true,
    });
    expect(input.idempotencyKey).toBe('key-1');
  });

  it('holds a shared, not exclusive, coordinator lock across the admission', async () => {
    // Two arms, because runExclusiveMany is refused by either lock kind and so
    // cannot tell them apart on its own. runSharedMany is refused only by an
    // exclusive hold, so its success is what pins the hold as shared.
    // 日本語: 2 本立てにするのは、runExclusiveMany はどちらの種類のロックでも拒否されるため、
    // それだけでは区別できないから。runSharedMany は排他ロックにだけ拒否されるので、
    // その成功こそが「保持が共有ロックである」ことを固定する。
    // 【補足】受付処理の途中（モック内）で別のロック取得を試み、結果を Promise として後で検査している。
    let exclusive: Promise<{ ran?: string; refused?: unknown }> | undefined;
    let shared: Promise<{ ran?: string; refused?: unknown }> | undefined;
    admitSessionPromptMock.mockImplementation(() => {
      exclusive = coordinator
        .runExclusiveMany([SESSION], async () => 'archived')
        .then(
          (ran) => ({ ran }),
          (refused: unknown) => ({ refused }),
        );
      shared = coordinator
        .runSharedMany([SESSION], async () => 'second-reader')
        .then(
          (ran) => ({ ran }),
          (refused: unknown) => ({ refused }),
        );
      return { deduplicated: false };
    });
    const { drain } = build();
    await drain.admitPrompt(runtime(), SESSION, 'text', 'key-1');
    expect(admitSessionPromptMock).toHaveBeenCalledTimes(1);
    // Without the envelope the archive lane succeeds: it kills the session and
    // drops the turn this admission enqueues, while the drain records it
    // delivered.
    // 日本語: この包み（envelope）が無いとアーカイブ処理が成功してしまう: セッションを kill して
    // この受付がキューに積んだターンを捨てる一方、ドレインは配信済みとして記録してしまう。
    expect((await exclusive)?.refused).toBeInstanceOf(SessionArchivingError);
    expect(await shared).toEqual({ ran: 'second-reader' });
  });

  // 【補足】シャットダウン時にコーディネーターが封印（seal）されたら受付は DaemonDrainingError で拒否され、
  // ドレイン側のエントリは保留（pending）のまま残って次回起動で再送される。
  it('rejects a sealed coordinator so the entry stays pending', async () => {
    await coordinator.sealMaintenanceAndWait();
    const { drain } = build();
    await expect(
      drain.admitPrompt(runtime(), SESSION, 'text', 'key-1'),
    ).rejects.toBeInstanceOf(DaemonDrainingError);
    expect(admitSessionPromptMock).not.toHaveBeenCalled();
  });

  it('asserts the generation open before admitting', async () => {
    admitSessionPromptMock.mockReturnValue({ deduplicated: false });
    // The real guard, closed: a hand-built stub would only prove the mock
    // throws, not that a retired generation refuses the admission.
    // 日本語: 本物のガードを閉じた状態で使う。手作りのスタブではモックが例外を投げることしか証明できず、
    // 退役した世代（generation）が受付を拒否することは証明できない。
    const guard = createWorkspaceGenerationGuard();
    guard.close();
    const guarded = runtime({ generationGuard: guard });
    const { drain } = build({ runtimes: [guarded] });
    await expect(
      drain.admitPrompt(guarded, SESSION, 'text', 'key-1'),
    ).rejects.toBeInstanceOf(WorkspaceGenerationClosedError);
    expect(admitSessionPromptMock).not.toHaveBeenCalled();
  });

  // 【補足】内部ランタイム（provenance: 'live-conversation' の会話用ランタイム）への受付は、
  // 会話ランタイムのアクティビティゲート（activity gate）経由で実行されなければならない。
  it('runs an internal runtime admission through the activity gate', async () => {
    admitSessionPromptMock.mockReturnValue({ deduplicated: false });
    const gate = {
      run: vi.fn(async (task: () => Promise<unknown>) => task()),
    };
    const internal = runtime({
      provenance: 'live-conversation',
    } as Partial<WorkspaceRuntime>);
    const { drain } = build({
      runtimes: [internal],
      activity: gate as unknown as ConversationRuntimeActivityGate,
    });
    await drain.admitPrompt(internal, SESSION, 'text', 'key-1');
    expect(gate.run).toHaveBeenCalledTimes(1);
    // An ordinary workspace runtime is not gated, so the gate must not be
    // consulted for it — otherwise every admission would need a conversations
    // gate this daemon may never have built.
    // 日本語: 通常のワークスペースランタイムはゲート対象外なので、そのためにゲートを参照してはならない。
    // さもないと、この daemon が作らないかもしれない会話用ゲートがすべての受付で必要になってしまう。
    const plain = runtime();
    await drain.admitPrompt(plain, SESSION, 'text', 'key-2');
    expect(gate.run).toHaveBeenCalledTimes(1);
  });

  it('refuses an internal runtime admission with no activity gate', async () => {
    const internal = runtime({
      provenance: 'live-conversation',
    } as Partial<WorkspaceRuntime>);
    const { drain } = build({ runtimes: [internal] });
    await expect(
      drain.admitPrompt(internal, SESSION, 'text', 'key-1'),
    ).rejects.toThrow('no conversations runtime activity gate');
    expect(admitSessionPromptMock).not.toHaveBeenCalled();
  });

  it('refuses to admit when no archive coordinator is available', async () => {
    // The only guard that stops a delivery being recorded when no prompt was
    // admitted at all.
    // 日本語: プロンプトがまったく受け付けられていないのに配信が記録されるのを防ぐ唯一のガード。
    const { drain } = build({ withCoordinator: false });
    await expect(
      drain.admitPrompt(runtime(), SESSION, 'text', 'key-1'),
    ).rejects.toThrow('no archive coordinator');
    expect(admitSessionPromptMock).not.toHaveBeenCalled();
  });

  // 【補足】promptDeadlineMs（運用者が設定するプロンプトの締め切り）が admitSessionPrompt に渡ること。
  it('races a relayed prompt against the operator prompt deadline', async () => {
    admitSessionPromptMock.mockReturnValue({ deduplicated: false });
    const { drain } = build({ deadline: 4321 });
    await drain.admitPrompt(runtime(), SESSION, 'text', 'key-1');
    const [deps] = admitSessionPromptMock.mock.calls[0] as [
      { promptDeadlineMs?: number },
      unknown,
    ];
    expect(deps.promptDeadlineMs).toBe(4321);
  });

  it('refuses an untrusted non-primary recipient on every seam', async () => {
    // Trust revocation makes the tick partial, and a partial tick keeps the
    // retained rows — so the recipient can still arrive here after the
    // workspace stopped being observable.
    // 日本語: 信頼の取り消しは tick を部分的（partial）にし、部分的な tick は保持済みの行を残す。
    // そのため、ワークスペースが観測対象でなくなった後でも受信者がここに届き得る。
    const untrusted = runtime({ primary: false, trusted: false });
    const { drain } = build({ runtimes: [untrusted] });
    expect(drain.resolveRuntime(CWD)).toBeUndefined();
    expect(await drain.wakeSession(SESSION, CWD)).toEqual({
      kind: 'unavailable',
    });
    expect(restore).not.toHaveBeenCalled();
    expect(
      await drain.readPushedHeads({
        sessionId: SESSION,
        workspaceCwd: CWD,
        url: URL,
      }),
    ).toBeUndefined();
    expect(cloneWorktreesOfMock).not.toHaveBeenCalled();
  });

  it('keeps the primary exempt from the recipient trust gate', async () => {
    const primary = runtime({ primary: true, trusted: false });
    const { drain } = build({ runtimes: [primary] });
    expect(drain.resolveRuntime(CWD)).toBe(primary);
  });

  it('resolves the recipient by workspace cwd, not by registry order', async () => {
    // Every other fixture registers one runtime, so the cwd half of the
    // predicate was never exercised: returning the first entry would pass.
    // 日本語: 他のフィクスチャはすべてランタイムを 1 つしか登録しないので、述語の cwd 側は一度も
    // 実行されていなかった: 先頭のエントリを返すだけでも通ってしまう。
    const other = runtime({ workspaceCwd: '/other-ws', workspaceId: 'other' });
    const target = runtime();
    const { drain } = build({ runtimes: [other, target] });
    expect(drain.resolveRuntime(CWD)).toBe(target);
    expect(drain.resolveRuntime('/other-ws')).toBe(other);
    expect(drain.resolveRuntime('/absent-ws')).toBeUndefined();
  });

  // 【補足】readPushedHeads: セッション自身が push した SHA の台帳を autofix-pr の状態ファイルから読む。
  // ドレインはこれを使い、自分の push による head_change を本人に送り返さない（自己通知の抑止）。
  // undefined は「台帳なし＝抑止せず配信する」を意味する。
  describe('readPushedHeads', () => {
    const recipient = { sessionId: SESSION, workspaceCwd: CWD, url: URL };

    // 【補足】seedState: 指定ルート配下の PR 42 用の状態ファイルを実際に書き込むヘルパー。
    async function seedState(
      root: string,
      overrides: Partial<AutofixPrState> = {},
    ): Promise<void> {
      const paths = autofixPrPaths(root, 42);
      await fs.mkdir(path.dirname(paths.statePath), { recursive: true });
      await fs.writeFile(
        paths.statePath,
        JSON.stringify(state(overrides)),
        'utf8',
      );
    }

    it('returns the pushed shas of a matching watch', async () => {
      const root = path.join(dir, 'clone');
      await fs.mkdir(root, { recursive: true });
      await seedState(root);
      cloneWorktreesOfMock.mockResolvedValue([root]);
      const { drain } = build();
      const ledger = await drain.readPushedHeads(recipient);
      expect(ledger).toEqual(new Set(['b'.repeat(40)]));
    });

    it('refuses a watch owned by another session', async () => {
      const root = path.join(dir, 'clone');
      await fs.mkdir(root, { recursive: true });
      await seedState(root, { sessionId: 'someone-else' });
      cloneWorktreesOfMock.mockResolvedValue([root]);
      const { drain } = build();
      expect(await drain.readPushedHeads(recipient)).toBeUndefined();
    });

    it('refuses a watch for another repository', async () => {
      const root = path.join(dir, 'clone');
      await fs.mkdir(root, { recursive: true });
      await seedState(root, { repo: 'other' });
      cloneWorktreesOfMock.mockResolvedValue([root]);
      const { drain } = build();
      expect(await drain.readPushedHeads(recipient)).toBeUndefined();
    });

    it('matches a ledger whose host carries a non-default port', async () => {
      // The ledger keeps :8443 on purpose and sameRepository preserves it, so a
      // coordinate built from URL.hostname (no port) would never match and the
      // session's own push would be delivered back to it.
      // 日本語: 台帳は意図的に :8443 を保持し、sameRepository もそれを保つ。したがって URL.hostname
      // （ポート無し）から作った座標では一致せず、セッション自身の push が本人に配信されてしまう。
      const root = path.join(dir, 'clone');
      await fs.mkdir(root, { recursive: true });
      await seedState(root, { host: 'ghe.example.com:8443' });
      cloneWorktreesOfMock.mockResolvedValue([root]);
      const { drain } = build();
      expect(
        await drain.readPushedHeads({
          sessionId: SESSION,
          workspaceCwd: CWD,
          url: 'https://ghe.example.com:8443/o/r/pull/42',
        }),
      ).toEqual(new Set(['b'.repeat(40)]));
    });

    it('matches a bare-host ledger when the binding URL spells www', async () => {
      // pullRequestKey strips `www.`, so both spellings are one watch identity.
      // normalizeGhHostForUrl folds `www.` only for github.com, so a GHE host
      // spelled with it must be stripped here or the ledger never matches and
      // the session is re-prompted for its own push on every push.
      // 日本語: pullRequestKey は `www.` を取り除くので、どちらの綴りも 1 つのウォッチ識別子になる。
      // normalizeGhHostForUrl が `www.` を畳むのは github.com だけなので、それを付けて綴った GHE ホストは
      // ここで取り除かないと台帳と一致せず、push のたびにセッションが自分の push について再度プロンプトされる。
      const root = path.join(dir, 'clone');
      await fs.mkdir(root, { recursive: true });
      await seedState(root, { host: 'ghe.example.com' });
      cloneWorktreesOfMock.mockResolvedValue([root]);
      const { drain } = build();
      expect(
        await drain.readPushedHeads({
          sessionId: SESSION,
          workspaceCwd: CWD,
          url: 'https://www.ghe.example.com/o/r/pull/42',
        }),
      ).toEqual(new Set(['b'.repeat(40)]));
    });

    it('matches a ledger when the URL carries both www and a port', async () => {
      // The two normalizations must compose: strip www, keep the port.
      // 日本語: 2 つの正規化は合成できなければならない: www は取り除き、ポートは残す。
      const root = path.join(dir, 'clone');
      await fs.mkdir(root, { recursive: true });
      await seedState(root, { host: 'ghe.example.com:8443' });
      cloneWorktreesOfMock.mockResolvedValue([root]);
      const { drain } = build();
      expect(
        await drain.readPushedHeads({
          sessionId: SESSION,
          workspaceCwd: CWD,
          url: 'https://www.ghe.example.com:8443/o/r/pull/42',
        }),
      ).toEqual(new Set(['b'.repeat(40)]));
    });

    it('refuses a state file that describes another PR', async () => {
      const root = path.join(dir, 'clone');
      await fs.mkdir(root, { recursive: true });
      // Written under PR 42's path but describing PR 43.
      // 日本語: PR 42 のパスに書かれているが、内容は PR 43 を記述している。
      await seedState(root, { prNumber: 43 });
      cloneWorktreesOfMock.mockResolvedValue([root]);
      const { drain } = build();
      expect(await drain.readPushedHeads(recipient)).toBeUndefined();
    });

    it('prefers the session worktree ledger over a stale one in main', async () => {
      const main = path.join(dir, 'main');
      const live = path.join(dir, 'live');
      await fs.mkdir(main, { recursive: true });
      await fs.mkdir(live, { recursive: true });
      await seedState(main, { pushedShas: ['c'.repeat(40)] });
      await seedState(live, { pushedShas: ['d'.repeat(40)] });
      const target = runtime();
      (
        target.bridge.listWorkspaceSessions as ReturnType<typeof vi.fn>
      ).mockReturnValue([{ sessionId: SESSION, worktree: { path: live } }]);
      // Vouched order is main first; the live worktree must still win.
      // 日本語: 保証済み（vouched）の順序では main が先だが、それでもライブ worktree が勝たなければならない。
      cloneWorktreesOfMock.mockResolvedValue([main, live]);
      const { drain } = build({ runtimes: [target] });
      expect(await drain.readPushedHeads(recipient)).toEqual(
        new Set(['d'.repeat(40)]),
      );
    });

    it('enumerates worktrees from the live worktree when there is one', async () => {
      const live = path.join(dir, 'live');
      await fs.mkdir(live, { recursive: true });
      await seedState(live);
      const target = runtime();
      (
        target.bridge.listWorkspaceSessions as ReturnType<typeof vi.fn>
      ).mockReturnValue([{ sessionId: SESSION, worktree: { path: live } }]);
      cloneWorktreesOfMock.mockResolvedValue([live]);
      const { drain } = build({ runtimes: [target] });
      expect(await drain.readPushedHeads(recipient)).toEqual(
        new Set(['b'.repeat(40)]),
      );
      expect(cloneWorktreesOfMock).toHaveBeenCalledWith(live);
    });

    it('falls back to the binding cwd without a live worktree', async () => {
      const root = path.join(dir, 'clone');
      await fs.mkdir(root, { recursive: true });
      await seedState(root);
      cloneWorktreesOfMock.mockResolvedValue([root]);
      const { drain } = build();
      await drain.readPushedHeads(recipient);
      expect(cloneWorktreesOfMock).toHaveBeenCalledWith(CWD);
    });

    it('runs no git in an untrusted primary checkout', async () => {
      const untrusted = runtime({ primary: true, trusted: false });
      const { drain } = build({ runtimes: [untrusted] });
      expect(await drain.readPushedHeads(recipient)).toBeUndefined();
      expect(cloneWorktreesOfMock).not.toHaveBeenCalled();
    });

    // 【補足】worktree を列挙できない（git 失敗）ときは undefined を返し、抑止せず配信側に倒す。
    it('delivers when the clone cannot be enumerated', async () => {
      cloneWorktreesOfMock.mockRejectedValue(new Error('git failed'));
      const { drain } = build();
      expect(await drain.readPushedHeads(recipient)).toBeUndefined();
    });

    it('skips an unreadable root and still reads the next one', async () => {
      // A directory where the state file belongs makes readState throw. The
      // per-root catch must continue the scan: a rethrow would abort the seam
      // and lose the ledger a later root does hold.
      // 日本語: 状態ファイルがあるべき場所にディレクトリがあると readState が例外を投げる。
      // ルートごとの catch はスキャンを続けなければならない: 再スローすると継ぎ目全体が中断し、
      // 後続のルートが持つ台帳を失ってしまう。
      const bad = path.join(dir, 'bad');
      const good = path.join(dir, 'good');
      await fs.mkdir(bad, { recursive: true });
      await fs.mkdir(good, { recursive: true });
      await fs.mkdir(autofixPrPaths(bad, 42).statePath, { recursive: true });
      await seedState(good);
      cloneWorktreesOfMock.mockResolvedValue([bad, good]);
      const { drain } = build();
      expect(await drain.readPushedHeads(recipient)).toEqual(
        new Set(['b'.repeat(40)]),
      );
    });
  });
});
