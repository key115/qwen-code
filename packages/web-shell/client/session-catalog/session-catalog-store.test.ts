// @vitest-environment jsdom

// 【補足】このファイルの役割: session-catalog-store.ts の SessionCatalogStore を単体で検証するテスト。
// SessionCatalogStore は Web Shell（ブラウザ側 UI）で「ワークスペースごとのセッション一覧」を
// キャッシュ・共有する中央ストアで、主に次の責務を持つ:
// 1. クエリ（ワークスペース + 一覧オプション）ごとにページをキャッシュし、購読者（React フック）へ通知する。
// 2. デーモンへの一覧取得リクエストを優先度付きキューで最大 2 並列に制限し、重複リクエストを共有する。
// 3. 版数（revision）で古い応答を捨て、エラー時はバックオフ、タブ非表示時はバックグラウンド取得を止める。
// 4. live-state（実行中ターンなどの揮発情報）をページに重ね合わせ（overlay）、ピン留め・タイトル等を局所パッチする。
// 呼び出し元: session-catalog-hooks.ts の useSessionCatalogQuery() など、
// workspace-session-live-state.ts の useWorkspaceSessionLiveState()（live-state 連携）。
// テストでは DaemonClient の一覧取得 API を vi.fn() でモックし、偽タイマーで時間を制御する。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSessionListPage,
} from '@qwen-code/sdk/daemon';
import {
  SESSION_CATALOG_RETENTION_MS,
  SessionCatalogStore,
  getSessionCatalogQueryKey,
  loadSessionCatalogOnce,
  peekSessionCatalogDisplayName,
  type SessionCatalogQuery,
} from './session-catalog-store';

// 【補足】外から resolve/reject できる Promise（いわゆる Deferred）。
// 「リクエストがまだ返っていない（in-flight）」状態を作り、任意のタイミングで応答させるために使う。
// Java の CompletableFuture を手動で complete() するのに近い。
interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

// 【補足】Promise の後続処理（マイクロタスク）を 8 回分進める。
// await の連鎖が複数段あるため、ストア内部の非同期処理が一通り終わるまで待つ目的。
async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

// 【補足】1 セッションだけのページを作るヘルパー。nextCursor・liveMergeFailed・truncated などの
// ページのメタデータも入れておき、「ストアがメタデータを落とさず保持するか」も検証できるようにしている。
function page(
  sessionId: string,
  workspaceCwd = '/work',
): DaemonSessionListPage {
  return {
    sessions: [{ sessionId, workspaceCwd }],
    nextCursor: 'next',
    liveMergeFailed: true,
    truncated: true,
  };
}

// 【補足】ワークスペースごとの一覧クエリを作るヘルパー。routeKind は
// 'legacy'（client.listWorkspaceSessionsPage を直接呼ぶ旧経路）か
// 'qualified'（client.workspaceByCwd(cwd).listWorkspaceSessionsPage を呼ぶワークスペース限定経路）。
function query(
  workspaceCwd: string,
  routeKind: SessionCatalogQuery['routeKind'] = 'legacy',
): SessionCatalogQuery {
  return {
    routeKind,
    workspaceCwd,
    options: { pageSize: 1000, archiveState: 'active' },
  };
}

describe('SessionCatalogStore', () => {
  let legacy: ReturnType<typeof vi.fn>;
  let qualified: ReturnType<typeof vi.fn>;
  let store: SessionCatalogStore;

  // 【補足】legacy / qualified それぞれの一覧取得 API を別々の vi.fn() にして、
  // どちらの経路でリクエストされたかを検証できるようにしている。
  beforeEach(() => {
    vi.useFakeTimers();
    legacy = vi.fn();
    qualified = vi.fn();
    const client = {
      listWorkspaceSessionsPage: legacy,
      workspaceByCwd: vi.fn(() => ({
        listWorkspaceSessionsPage: qualified,
      })),
    } as unknown as DaemonClient;
    store = new SessionCatalogStore(client);
  });

  // 【補足】ストアのタイマー・リスナーを破棄し、document.hidden の上書きを元に戻す
  // （タブ非表示を再現するテストが他のテストに影響しないように）。
  afterEach(() => {
    store.dispose();
    vi.useRealTimers();
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
  });

  // 【補足】デーモン停止などで一時停止（setPaused(true)）している間は、
  // ポーリング・visibilitychange でもリクエストを出さず、キャッシュ済み一覧を保持すること、
  // refresh() は DaemonUnavailableError で即失敗すること、
  // 再開（setPaused(false)）すると購読者のために再取得することを確認する。
  it('preserves the catalog while paused and refreshes subscribers after recovery', async () => {
    legacy.mockResolvedValue(page('cached'));
    const target = query('/work');
    const unsubscribe = store.subscribe(target, vi.fn(), {
      autoLoad: true,
      pollIntervalMs: 10_000,
    });
    await flushMicrotasks();
    expect(store.getSnapshot(target).page?.sessions[0].sessionId).toBe(
      'cached',
    );
    store.setPaused(true);
    await vi.advanceTimersByTimeAsync(60_000);
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();
    expect(legacy).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot(target).page?.sessions[0].sessionId).toBe(
      'cached',
    );
    await expect(store.refresh(target)).rejects.toMatchObject({
      name: 'DaemonUnavailableError',
    });
    legacy.mockResolvedValue(page('fresh'));
    store.setPaused(false);
    await flushMicrotasks();
    expect(legacy).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot(target).page?.sessions[0].sessionId).toBe('fresh');
    unsubscribe();
  });

  // 【補足】一時停止→再開の時点で古いリクエストがまだ実行中なら、再開時の復旧読み込みは
  // その完了（成功でも失敗でも）を待ってからキューに並び、二重リクエストにならないこと、
  // そして復旧後は余分なポーリングをしないことを確認する。
  it.each(['success', 'failure'])(
    'queues a recovery read behind an old in-flight %s without polling',
    async (completion) => {
      const old = deferred<DaemonSessionListPage>();
      legacy.mockReturnValueOnce(old.promise).mockResolvedValue(page('fresh'));
      const target = query('/work');
      const unsubscribe = store.subscribe(target, vi.fn(), {
        autoLoad: true,
        maxAgeMs: 1_000,
      });
      await flushMicrotasks();
      expect(legacy).toHaveBeenCalledOnce();
      store.setPaused(true);
      store.setPaused(false);
      expect(legacy).toHaveBeenCalledOnce();

      if (completion === 'success') old.resolve(page('old'));
      else old.reject(new TypeError('offline'));
      await flushMicrotasks();
      expect(legacy).toHaveBeenCalledTimes(2);
      expect(store.getSnapshot(target).page?.sessions[0].sessionId).toBe(
        'fresh',
      );
      expect(store.getSnapshot(target).stale).toBe(false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(legacy).toHaveBeenCalledTimes(2);
      unsubscribe();
    },
  );

  // 【補足】キャッシュキー（getSessionCatalogQueryKey）が、サーバーへの送信内容に影響する
  // すべてのオプションと routeKind を区別することを確認する。
  // 区別しないと、別条件の一覧が同じキャッシュを共有して誤表示になる。
  // 一方、同じ内容なら別オブジェクトでも同じキーになる（JSON 文字列化で比較するため）。
  it('keys every wire-affecting option and route kind', () => {
    const base = query('/work');
    expect(getSessionCatalogQueryKey(base)).toBe(
      getSessionCatalogQueryKey({ ...base, options: { ...base.options } }),
    );
    expect(getSessionCatalogQueryKey(base)).not.toBe(
      getSessionCatalogQueryKey({ ...base, routeKind: 'qualified' }),
    );
    expect(getSessionCatalogQueryKey(base)).not.toBe(
      getSessionCatalogQueryKey({ ...base, workspaceCwd: '/other' }),
    );
    expect(getSessionCatalogQueryKey(base)).not.toBe(
      getSessionCatalogQueryKey({
        ...base,
        options: { ...base.options, sourceId: 'source' },
      }),
    );
    for (const options of [
      { pageSize: 25 },
      { cursor: 'cursor' },
      { archiveState: 'archived' as const },
      { view: 'organized' as const },
      { group: 'pinned' },
      { parentSessionId: 'parent' },
      { sourceType: 'side-task' },
      { sourceId: 'source' },
      { liveOnly: true },
    ]) {
      expect(getSessionCatalogQueryKey(base)).not.toBe(
        getSessionCatalogQueryKey({
          ...base,
          options: { ...base.options, ...options },
        }),
      );
    }
  });

  // 【補足】live-state の hasTurnError（直前ターンがエラー終了したか）が
  // 一覧の行に反映され、false になればクリアされることを確認する。
  it('updates and clears turn errors from live state', async () => {
    const target = query('/work');
    legacy.mockResolvedValue({
      sessions: [{ sessionId: 'one', workspaceCwd: '/work' }],
    });
    await store.loadOnce(target);
    const live = {
      sessionId: 'one',
      clientCount: 1,
      hasActivePrompt: false,
      isWaitingForPermission: false,
      isWaitingForUserQuestion: false,
    };
    store.applyLiveState('/work', [{ ...live, hasTurnError: true }]);
    expect(store.getSnapshot(target).page?.sessions[0]).toMatchObject({
      hasTurnError: true,
    });
    store.applyLiveState('/work', [{ ...live, hasTurnError: false }]);
    expect(store.getSnapshot(target).page?.sessions[0]).toMatchObject({
      hasTurnError: false,
    });
  });

  // 【補足】「続きが必要（needsContinuation）」ヒントの鮮度判定。
  // 一覧取得時点より新しいウォーターマーク（updatedAt）が live-state で届いたら、
  // その後にターンが進んだ＝ヒントは古いとみなして消す。同じか古い時刻、または時刻なしでは残す。
  describe('continuation hint freshness', () => {
    const target = query('/work');
    const live = {
      sessionId: 'one',
      clientCount: 1,
      hasActivePrompt: false,
      isWaitingForPermission: false,
      isWaitingForUserQuestion: false,
    };

    beforeEach(async () => {
      legacy.mockResolvedValue({
        sessions: [
          {
            sessionId: 'one',
            workspaceCwd: '/work',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:01:00.000Z',
            needsContinuation: true,
          },
        ],
      });
      await store.loadOnce(target);
    });

    it('clears the hint when a newer live terminal watermark lands', () => {
      store.applyLiveState('/work', [
        { ...live, updatedAt: '2026-01-01T00:02:00.000Z' },
      ]);
      expect(
        store.getSnapshot(target).page?.sessions[0]?.needsContinuation,
      ).toBeUndefined();
    });

    it.each([
      ['equal', '2026-01-01T00:01:00.000Z'],
      ['older', '2026-01-01T00:00:30.000Z'],
    ])('keeps the hint for an %s watermark', (_label, updatedAt) => {
      store.applyLiveState('/work', [{ ...live, updatedAt }]);
      expect(
        store.getSnapshot(target).page?.sessions[0]?.needsContinuation,
      ).toBe(true);
    });

    it('keeps the hint when the live entry carries no watermark', () => {
      store.applyLiveState('/work', [live]);
      expect(
        store.getSnapshot(target).page?.sessions[0]?.needsContinuation,
      ).toBe(true);
    });
  });

  // 【補足】プロンプト送信直後に仮タイトル（pending title）を設定すると、
  // サーバーがまだ自動生成の displayName（最初のプロンプト文など）しか返さない間は仮タイトルを表示し続け、
  // ユーザー指定のタイトル（titleSource: 'manual'）が届いたらそちらを優先、
  // その後は仮タイトルが消えることを確認する。
  it('keeps a pending prompt title on every catalog read until a custom title lands', async () => {
    store.setPendingSessionTitle('/work', 'session-1', 'Fix login');
    legacy.mockResolvedValueOnce(page('session-1'));
    await store.loadOnce(query('/work'), { fresh: true });
    expect(
      store.getSnapshot(query('/work')).page?.sessions[0]?.displayName,
    ).toBe('Fix login');

    legacy.mockResolvedValueOnce({
      ...page('session-1'),
      sessions: [
        {
          sessionId: 'session-1',
          workspaceCwd: '/work',
          displayName: 'a long first prompt',
        },
      ],
    });
    await store.loadOnce(query('/work'), { fresh: true });
    expect(
      store.getSnapshot(query('/work')).page?.sessions[0]?.displayName,
    ).toBe('Fix login');

    legacy.mockResolvedValueOnce({
      ...page('session-1'),
      sessions: [
        {
          sessionId: 'session-1',
          workspaceCwd: '/work',
          displayName: 'Server title',
          titleSource: 'manual',
        },
      ],
    });
    await store.loadOnce(query('/work'), { fresh: true });
    expect(
      store.getSnapshot(query('/work')).page?.sessions[0]?.displayName,
    ).toBe('Server title');

    legacy.mockResolvedValueOnce(page('session-1'));
    await store.loadOnce(query('/work'), { fresh: true });
    expect(
      store.getSnapshot(query('/work')).page?.sessions[0]?.displayName,
    ).toBeUndefined();
  });

  // 【補足】本当のリネームで仮タイトルがクリアされた場合は、以後の読み込みで仮タイトルを付けないことを確認する。
  it('drops a pending title when a real rename clears it', async () => {
    store.setPendingSessionTitle('/work', 'session-1', 'Fix login');
    store.clearPendingSessionTitle('/work', 'session-1');
    legacy.mockResolvedValueOnce(page('session-1'));
    await store.loadOnce(query('/work'), { fresh: true });
    expect(
      store.getSnapshot(query('/work')).page?.sessions[0]?.displayName,
    ).toBeUndefined();
  });

  // 【補足】仮タイトルをクリアした後に手動リネーム（patchSession）した名前が、
  // 無効化（invalidateWorkspace）を経ても仮タイトルで上書きされないことを確認する。
  it('does not let a cleared pending title overwrite a manual rename', async () => {
    legacy.mockResolvedValueOnce(page('session-1'));
    await store.loadOnce(query('/work'), { fresh: true });
    store.setPendingSessionTitle('/work', 'session-1', 'Fix login');
    store.clearPendingSessionTitle('/work', 'session-1');
    store.patchSession('/work', 'session-1', { displayName: 'Bug hunt' });
    store.invalidateWorkspace('/work');
    expect(
      store.getSnapshot(query('/work')).page?.sessions[0]?.displayName,
    ).toBe('Bug hunt');
  });

  // 【補足】peekSessionDisplayName() はキャッシュ済みの表示名を「覗く」だけで、
  // リクエストもタイマーも発生させないことを確認する（副作用のない読み取り）。
  it('peeks a cached display name without scheduling a request', async () => {
    const response = deferred<DaemonSessionListPage>();
    legacy.mockReturnValue(response.promise);
    const target = query('/work');
    const unsubscribe = store.subscribe(target, vi.fn(), { autoLoad: true });
    response.resolve({
      ...page('s1'),
      sessions: [
        {
          sessionId: 's1',
          workspaceCwd: '/work',
          displayName: 'Fix the header',
        },
      ],
    });
    await vi.runAllTimersAsync();
    unsubscribe();

    legacy.mockClear();
    const timersBefore = vi.getTimerCount();
    expect(store.peekSessionDisplayName('s1', '/work')).toBe('Fix the header');
    // "Without scheduling a request" means no request AND no timer: a trailing
    // refresh would only fire on a later tick, so check both before and after
    // letting the timers run.
    //
    // 日本語
    // 「リクエストを予約しない」とは、リクエストもタイマーも無いということ。
    // 末尾（trailing）リフレッシュは後の tick でしか発火しないので、タイマーを進める前後の両方で確認する。
    expect(vi.getTimerCount()).toBe(timersBefore);
    await vi.advanceTimersByTimeAsync(0);
    expect(legacy).not.toHaveBeenCalled();
  });

  // 【補足】同じワークスペースの複数クエリ（legacy / qualified）に同じセッションがある場合、
  // クエリの登録順に関係なく「最も新しく取得された」ページの表示名を返すことを確認する。
  it.each([false, true])(
    'peeks the most recently refreshed title regardless of query insertion order (reversed: %s)',
    async (reversed) => {
      const legacyQuery = query('/work');
      const qualifiedQuery = query('/work', 'qualified');
      for (const target of reversed
        ? [qualifiedQuery, legacyQuery]
        : [legacyQuery, qualifiedQuery]) {
        store.getSnapshot(target);
      }
      legacy.mockResolvedValue({
        ...page('s1'),
        sessions: [
          { sessionId: 's1', workspaceCwd: '/work', displayName: 'Old' },
        ],
      });
      await store.loadOnce(legacyQuery);
      await vi.advanceTimersByTimeAsync(1);
      qualified.mockResolvedValue({
        ...page('s1'),
        sessions: [
          { sessionId: 's1', workspaceCwd: '/work', displayName: 'New' },
        ],
      });
      await store.loadOnce(qualifiedQuery);
      expect(store.peekSessionDisplayName('s1', '/work')).toBe('New');

      await vi.advanceTimersByTimeAsync(1);
      legacy.mockResolvedValue({
        ...page('s1'),
        sessions: [
          { sessionId: 's1', workspaceCwd: '/work', displayName: 'Newest' },
        ],
      });
      await store.loadOnce(legacyQuery, { fresh: true });
      expect(store.peekSessionDisplayName('s1', '/work')).toBe('Newest');
    },
  );

  // 【補足】表示名の peek はワークスペース単位で行い、空白だけの名前や未知の ID には
  // undefined を返すことを確認する。
  it('peeks by workspace and ignores blank or unknown names', async () => {
    const response = deferred<DaemonSessionListPage>();
    legacy.mockReturnValue(response.promise);
    const unsubscribe = store.subscribe(query('/work'), vi.fn(), {
      autoLoad: true,
    });
    response.resolve({
      ...page('s1'),
      sessions: [
        { sessionId: 's1', workspaceCwd: '/work', displayName: 'Named' },
        { sessionId: 's2', workspaceCwd: '/work', displayName: '   ' },
      ],
    });
    await vi.runAllTimersAsync();
    unsubscribe();

    expect(store.peekSessionDisplayName('s1', '/work')).toBe('Named');
    expect(store.peekSessionDisplayName('s2', '/work')).toBeUndefined();
    expect(store.peekSessionDisplayName('missing', '/work')).toBeUndefined();
    // A same-id session in another workspace must not answer.
    // 別ワークスペースにある同じ ID のセッションが答えてはならない。
    expect(store.peekSessionDisplayName('s1', '/other')).toBeUndefined();
    expect(store.peekSessionDisplayName('s1', undefined)).toBeUndefined();
  });

  // 【補足】ページ内に別ワークスペースの行が混ざっていても、その行の名前は返さないことを確認する。
  // workspaceCwd を持たない行は、そのページのワークスペースのものとして扱う。
  it('does not answer with a row from another workspace', async () => {
    const response = deferred<DaemonSessionListPage>();
    legacy.mockReturnValue(response.promise);
    const unsubscribe = store.subscribe(query('/work'), vi.fn(), {
      autoLoad: true,
    });
    response.resolve({
      ...page('foreign'),
      sessions: [
        {
          sessionId: 'foreign',
          workspaceCwd: '/elsewhere',
          displayName: 'Foreign title',
        },
        { sessionId: 'bare', displayName: 'Row without a workspace' },
      ],
    });
    await vi.runAllTimersAsync();
    unsubscribe();

    // A page for one workspace can carry rows from another (the daemon merges
    // live runtime state); they must not name a session here.
    //
    // 日本語
    // 1 つのワークスペースのページにも、他のワークスペースの行が含まれることがある
    // （デーモンがライブランタイムの状態をマージするため）。それらにここでセッション名を答えさせてはならない。
    expect(store.peekSessionDisplayName('foreign', '/work')).toBeUndefined();
    expect(store.peekSessionDisplayName('bare', '/work')).toBe(
      'Row without a workspace',
    );
  });

  // 【補足】モジュールから export されたヘルパー（loadSessionCatalogOnce / peekSessionCatalogDisplayName）が、
  // client ごとに共有されるストア（getSessionCatalogStore）へ委譲することを確認する。
  it('delegates the exported peek to the client store', async () => {
    const client = {
      listWorkspaceSessionsPage: vi.fn().mockResolvedValue({
        ...page('s1'),
        sessions: [
          { sessionId: 's1', workspaceCwd: '/work', displayName: 'Named' },
        ],
      }),
      workspaceByCwd: vi.fn(),
    } as unknown as DaemonClient;
    const loaded = loadSessionCatalogOnce(client, query('/work'));
    // Only the zero-delay load schedule may run: `runAllTimersAsync` would
    // also fire the retention cleanup and drop the entry this peeks at.
    //
    // 日本語
    // 実行してよいのは遅延 0 の読み込みスケジュールだけ。runAllTimersAsync だと
    // 保持期間（retention）のクリーンアップまで発火し、peek 対象のエントリが消えてしまう。
    await vi.advanceTimersByTimeAsync(0);
    await loaded;

    expect(peekSessionCatalogDisplayName(client, 's1', '/work')).toBe('Named');
    expect(
      peekSessionCatalogDisplayName(client, undefined, '/work'),
    ).toBeUndefined();
  });

  // 【補足】同じクエリを 2 つの購読者が autoLoad で購読しても、リクエストは 1 回だけ（共有）で、
  // 応答のメタデータ（nextCursor 等）もそのままスナップショットに残ることを確認する。
  it('shares an automatic request and preserves page metadata', async () => {
    const response = deferred<DaemonSessionListPage>();
    legacy.mockReturnValue(response.promise);
    const target = query('/work');
    const first = vi.fn();
    const second = vi.fn();

    const unsubscribeFirst = store.subscribe(target, first, { autoLoad: true });
    const unsubscribeSecond = store.subscribe(target, second, {
      autoLoad: true,
    });
    expect(legacy).toHaveBeenCalledTimes(1);

    response.resolve(page('s1'));
    await vi.runAllTimersAsync();
    expect(store.getSnapshot(target).page).toEqual(page('s1'));
    expect(store.getSnapshot(target).stale).toBe(false);
    unsubscribeFirst();
    unsubscribeSecond();
  });

  // 【補足】購読解除後も一覧は一定時間保持（retain）される。新しい購読者の maxAgeMs より
  // 古くなっていれば再取得し、まだ新しければ再取得しないことを確認する。
  it('refreshes an expired retained page for a new automatic subscriber', async () => {
    legacy
      .mockResolvedValueOnce(page('cached'))
      .mockResolvedValueOnce(page('refreshed'));
    const target = query('/work');
    const unsubscribe = store.subscribe(target, vi.fn(), { autoLoad: true });
    await flushMicrotasks();
    unsubscribe();

    const unsubscribeFresh = store.subscribe(target, vi.fn(), {
      autoLoad: true,
      maxAgeMs: 1_000,
    });
    await flushMicrotasks();
    expect(legacy).toHaveBeenCalledTimes(1);
    unsubscribeFresh();

    await vi.advanceTimersByTimeAsync(1_000);
    const unsubscribeAgain = store.subscribe(target, vi.fn(), {
      autoLoad: true,
      maxAgeMs: 1_000,
    });
    await flushMicrotasks();

    expect(legacy).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot(target).page).toEqual(page('refreshed'));
    unsubscribeAgain();
  });

  // 【補足】fresh 指定のないコマンド的な読み込み（loadOnce）が同時に 2 回呼ばれても、
  // 実行中のリクエストを共有して 1 回しか API を呼ばないことを確認する。
  it('shares an in-flight request between non-fresh command loads', async () => {
    const response = deferred<DaemonSessionListPage>();
    legacy.mockReturnValue(response.promise);
    const target = query('/work');

    const first = store.loadOnce(target);
    const second = store.loadOnce(target);

    expect(legacy).toHaveBeenCalledTimes(1);
    response.resolve(page('shared'));
    await expect(Promise.all([first, second])).resolves.toEqual([
      page('shared'),
      page('shared'),
    ]);
    expect(legacy).toHaveBeenCalledTimes(1);
  });

  // 【補足】リクエスト失敗を受けて購読者のリスナー内で loadOnce を呼んだとき、
  // すでに失敗した版数（revision）の結果に相乗りせず、新しいリクエストを発行して回復できることを確認する。
  it('does not attach a command load to an already failed revision', async () => {
    const first = deferred<DaemonSessionListPage>();
    const second = deferred<DaemonSessionListPage>();
    legacy
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const target = query('/work');
    let recovery: Promise<DaemonSessionListPage> | undefined;
    let recoveryStarted = false;
    const unsubscribe = store.subscribe(
      target,
      () => {
        if (store.getSnapshot(target).error && !recoveryStarted) {
          recoveryStarted = true;
          recovery = store.loadOnce(target);
        }
      },
      { autoLoad: true },
    );

    first.reject(new Error('offline'));
    await flushMicrotasks();
    expect(legacy).toHaveBeenCalledTimes(2);

    second.resolve(page('recovered'));
    await expect(recovery).resolves.toEqual(page('recovered'));
    unsubscribe();
  });

  // 【補足】同時実行 2 枠のうち 1 枠は対話的（interactive）な作業用に予約され、
  // 自動読み込みが 3 件あっても 1 件しか同時に走らないことを確認する。
  // これにより、ユーザー操作（fresh な loadOnce）が自動読み込みの後ろで待たされない。
  it('reserves one request slot for interactive work', async () => {
    const requests = new Map<string, Deferred<DaemonSessionListPage>>();
    legacy.mockImplementation((cwd: string) => {
      const request = deferred<DaemonSessionListPage>();
      requests.set(cwd, request);
      return request.promise;
    });
    const unsubscribeA = store.subscribe(query('/a'), vi.fn(), {
      autoLoad: true,
    });
    const unsubscribeB = store.subscribe(query('/b'), vi.fn(), {
      autoLoad: true,
    });
    const unsubscribeC = store.subscribe(query('/c'), vi.fn(), {
      autoLoad: true,
    });
    expect(legacy).toHaveBeenCalledTimes(1);

    const interactive = store.loadOnce(query('/interactive'), { fresh: true });
    expect(legacy).toHaveBeenCalledTimes(2);
    expect(legacy).toHaveBeenLastCalledWith('/interactive', expect.any(Object));

    requests.get('/interactive')?.resolve(page('interactive'));
    await interactive;
    expect(legacy).toHaveBeenCalledTimes(2);
    requests.get('/a')?.resolve(page('a'));
    await flushMicrotasks();
    expect(legacy).toHaveBeenCalledTimes(3);
    requests.get('/b')?.resolve(page('b'));
    requests.get('/c')?.resolve(page('c'));
    unsubscribeA();
    unsubscribeB();
    unsubscribeC();
  });

  // 【補足】全体の同時実行数が 2 に制限され、既にキューにある自動読み込み（/c）に
  // refresh() が来たら新しいジョブを作らず優先度を引き上げる（upgrade）ことを確認する。
  // 実行順: /a（自動）と /c（昇格）→ /d（対話的）→ /b（自動）。
  it('caps total concurrency at two and upgrades an existing queued job', async () => {
    const requests = new Map<string, Deferred<DaemonSessionListPage>>();
    legacy.mockImplementation((cwd: string) => {
      const request = deferred<DaemonSessionListPage>();
      requests.set(cwd, request);
      return request.promise;
    });
    const unsubscribeA = store.subscribe(query('/a'), vi.fn(), {
      autoLoad: true,
    });
    const unsubscribeB = store.subscribe(query('/b'), vi.fn(), {
      autoLoad: true,
    });
    const unsubscribeC = store.subscribe(query('/c'), vi.fn(), {
      autoLoad: true,
    });

    const refreshC = store.refresh(query('/c'));
    expect(legacy.mock.calls.map(([cwd]) => cwd)).toEqual(['/a', '/c']);

    const refreshD = store.refresh(query('/d'));
    expect(legacy).toHaveBeenCalledTimes(2);
    requests.get('/c')?.resolve(page('c'));
    await refreshC;
    await flushMicrotasks();
    expect(legacy.mock.calls.map(([cwd]) => cwd)).toEqual(['/a', '/c', '/d']);

    requests.get('/d')?.resolve(page('d'));
    await refreshD;
    expect(legacy).toHaveBeenCalledTimes(3);
    requests.get('/a')?.resolve(page('a'));
    await flushMicrotasks();
    expect(legacy.mock.calls.map(([cwd]) => cwd)).toEqual([
      '/a',
      '/c',
      '/d',
      '/b',
    ]);
    requests.get('/b')?.resolve(page('b'));
    await flushMicrotasks();
    unsubscribeA();
    unsubscribeB();
    unsubscribeC();
  });

  // 【補足】ポーリング優先度でキューに入っているクエリに、初回読み込み（initial）の購読者が付いたら、
  // その優先度に引き上げられ、後から来た別の初回読み込み（/initial）より先に実行されることを確認する。
  it('upgrades a queued poll when the query gains an initial-load subscriber', async () => {
    const requests = new Map<string, Deferred<DaemonSessionListPage>>();
    legacy.mockImplementation((cwd: string) => {
      const request = deferred<DaemonSessionListPage>();
      requests.set(cwd, request);
      return request.promise;
    });
    const unsubscribeBlocker = store.subscribe(query('/blocker'), vi.fn(), {
      autoLoad: true,
    });
    const target = query('/poll');
    const unsubscribePoll = store.subscribe(target, vi.fn(), {
      pollIntervalMs: 100,
    });

    await vi.advanceTimersByTimeAsync(100);
    const unsubscribeInitial = store.subscribe(query('/initial'), vi.fn(), {
      autoLoad: true,
    });
    const unsubscribeTargetLoad = store.subscribe(target, vi.fn(), {
      autoLoad: true,
    });

    requests.get('/blocker')?.resolve(page('blocker'));
    await flushMicrotasks();
    expect(legacy.mock.calls.map(([cwd]) => cwd)).toEqual([
      '/blocker',
      '/poll',
    ]);

    requests.get('/poll')?.resolve(page('poll'));
    await flushMicrotasks();
    requests.get('/initial')?.resolve(page('initial'));
    await flushMicrotasks();
    unsubscribeTargetLoad();
    unsubscribeInitial();
    unsubscribePoll();
    unsubscribeBlocker();
  });

  // 【補足】実行中のリクエストの後に fresh な再読み込み（refresh）が来たら、
  // 先の応答（stale）は版数が古いので捨てられ、表示されないことを確認する。
  it('discards an in-flight response invalidated by a fresh reload', async () => {
    const first = deferred<DaemonSessionListPage>();
    const second = deferred<DaemonSessionListPage>();
    legacy
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const target = query('/work');
    const unsubscribe = store.subscribe(target, vi.fn(), { autoLoad: true });
    const reload = store.refresh(target);

    first.resolve(page('stale'));
    await flushMicrotasks();
    expect(legacy).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot(target).page).toBeUndefined();

    second.resolve(page('fresh'));
    await expect(reload).resolves.toEqual(page('fresh'));
    expect(store.getSnapshot(target).page?.sessions[0]?.sessionId).toBe(
      'fresh',
    );
    unsubscribe();
  });

  // 【補足】fresh な loadOnce の実行中に無効化（invalidateWorkspace）されると、古い応答は捨てられるが、
  // 購読者がいなくても loadOnce 自体は再取得して新しい結果で完了することを確認する（呼び出し側を宙ぶらりんにしない）。
  it('finishes an unobserved fresh load after an in-flight invalidation', async () => {
    const first = deferred<DaemonSessionListPage>();
    const second = deferred<DaemonSessionListPage>();
    legacy
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const target = query('/work');
    const load = store.loadOnce(target, { fresh: true });

    store.invalidateWorkspace('/work', { background: true });
    first.resolve(page('stale'));
    await flushMicrotasks();

    expect(legacy).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot(target).page).toBeUndefined();

    second.resolve(page('fresh'));
    await expect(load).resolves.toEqual(page('fresh'));
  });

  // 【補足】リクエスト実行中にポーリングの tick が何度来ても新しいリクエストは出さず（合流 = coalesce）、
  // 完了後は改めてポーリング間隔だけ待ってから次を出すことを確認する。
  it('coalesces poll ticks while a request is in flight', async () => {
    const response = deferred<DaemonSessionListPage>();
    legacy.mockReturnValue(response.promise);
    const target = query('/work');
    const unsubscribe = store.subscribe(target, vi.fn(), {
      autoLoad: true,
      pollIntervalMs: 100,
    });

    await vi.advanceTimersByTimeAsync(500);
    expect(legacy).toHaveBeenCalledTimes(1);
    response.resolve(page('done'));
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(99);
    expect(legacy).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  // 【補足】同じクエリに複数の購読者がいてポーリング間隔が違う場合、最も短い間隔（100ms）が使われることを確認する。
  it('uses the shortest subscriber poll interval', async () => {
    legacy.mockResolvedValue(page('polled'));
    const target = query('/work');
    const unsubscribeSlow = store.subscribe(target, vi.fn(), {
      autoLoad: true,
      pollIntervalMs: 300,
    });
    const unsubscribeFast = store.subscribe(target, vi.fn(), {
      pollIntervalMs: 100,
    });
    await flushMicrotasks();
    legacy.mockClear();

    await vi.advanceTimersByTimeAsync(99);
    expect(legacy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(legacy).toHaveBeenCalledTimes(1);
    unsubscribeFast();
    unsubscribeSlow();
  });

  // 【補足】取得に失敗しても既存の一覧は消さずに stale=true + error 付きで保持すること、
  // 手動の refresh() はエラーバックオフを無視して即座に再試行できることを確認する。
  it('retains stale data on error, backs off automatic retries, and lets manual refresh bypass backoff', async () => {
    legacy.mockResolvedValueOnce(page('cached'));
    const target = query('/work');
    await store.loadOnce(target, { fresh: true });
    const unsubscribe = store.subscribe(target, vi.fn(), { autoLoad: true });

    legacy.mockRejectedValueOnce(new Error('offline'));
    await expect(store.refresh(target)).rejects.toThrow('offline');
    expect(store.getSnapshot(target)).toMatchObject({
      page: page('cached'),
      stale: true,
      error: expect.objectContaining({ message: 'offline' }),
    });

    legacy.mockResolvedValueOnce(page('manual'));
    await expect(store.refresh(target)).resolves.toEqual(page('manual'));
    expect(legacy).toHaveBeenCalledTimes(3);
    unsubscribe();
  });

  // 【補足】自動読み込みが失敗したら、再試行まで 30 秒（SESSION_CATALOG_ERROR_RETRY_MS）待つことを
  // 29,999ms / 30,000ms の境界で確認する。
  it('waits thirty seconds before retrying a failed automatic load', async () => {
    legacy
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(page('retried'));
    const unsubscribe = store.subscribe(query('/work'), vi.fn(), {
      autoLoad: true,
    });
    await flushMicrotasks();
    expect(legacy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(29_999);
    expect(legacy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(legacy).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  // 【補足】バックオフ中に購読者が入れ替わって（新規購読→旧購読解除）も、予約済みの自動再試行が
  // 失われず 30 秒後に実行されることを確認する。
  it('preserves an automatic retry when a query resubscribes during backoff', async () => {
    legacy
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(page('retried'));
    const target = query('/work');
    const unsubscribeFirst = store.subscribe(target, vi.fn(), {
      autoLoad: true,
    });
    await flushMicrotasks();
    const unsubscribeSecond = store.subscribe(target, vi.fn(), {
      autoLoad: true,
    });
    unsubscribeFirst();

    await vi.advanceTimersByTimeAsync(29_999);
    expect(legacy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(legacy).toHaveBeenCalledTimes(2);

    unsubscribeSecond();
  });

  // 【補足】patchSession() は指定したワークスペースのページだけを書き換え、
  // nextCursor などページのメタデータは変えないことを確認する（/b のページは影響を受けない）。
  it('patches only the owning workspace without changing page metadata', async () => {
    legacy.mockImplementation(async (cwd: string) => page(cwd, cwd));
    await store.loadOnce(query('/a'), { fresh: true });
    await store.loadOnce(query('/b'), { fresh: true });

    store.patchSession('/a', '/a', {
      displayName: 'Renamed',
      hasActivePrompt: true,
    });

    const patched = store.getSnapshot(query('/a')).page;
    expect(patched?.sessions[0]).toMatchObject({
      displayName: 'Renamed',
      hasActivePrompt: true,
    });
    expect(patched?.nextCursor).toBe('next');
    expect(store.getSnapshot(query('/b')).page?.sessions[0]?.displayName).toBe(
      undefined,
    );
  });

  // 【補足】ピン留めの切り替え（applySessionPinToggle）をサーバー再取得なしで
  // 読み込み済みのキャッシュへ即時反映する処理の検証。
  // pinnedView は「整理ビュー（organized）のピン留めグループ」だけを取得するクエリ。
  describe('applySessionPinToggle', () => {
    const pinnedView = (workspaceCwd: string): SessionCatalogQuery => ({
      routeKind: 'legacy',
      workspaceCwd,
      options: {
        pageSize: 1000,
        archiveState: 'active',
        view: 'organized',
        group: 'pinned',
      },
    });

    // 【補足】読み込み済みの全ページで対象行にピン留めを反映し、未読み込みのページ（/work のピン留めビュー）を
    // 勝手に作らないこと、別ワークスペースのページには触れないことを確認する。
    it('pins across loaded pages and leaves unloaded or foreign pages alone', async () => {
      const row = { sessionId: 'plain', workspaceCwd: '/work' };
      const existingPin = {
        sessionId: 'other',
        workspaceCwd: '/work',
        isPinned: true,
        pinnedAt: '2026-01-01T00:00:00.000Z',
      };
      legacy.mockImplementation(async (cwd: string) => ({
        sessions:
          cwd === '/work'
            ? [row]
            : [{ sessionId: 'foreign', workspaceCwd: cwd }],
      }));
      await store.loadOnce(query('/work'), { fresh: true });
      await store.loadOnce(query('/other'), { fresh: true });
      // The pinned-view page stays unloaded for /work: no entry may be
      // invented for it.
      //
      // 日本語
      // /work のピン留めビューのページは未読み込みのまま。そのためのエントリを勝手に作ってはならない。
      await store.loadOnce(pinnedView('/other'), { fresh: true });
      legacy.mockImplementation(async () => ({ sessions: [existingPin] }));

      store.applySessionPinToggle(
        '/work',
        { ...row },
        {
          pinned: true,
          pinnedAt: '2026-02-02T00:00:00.000Z',
        },
      );

      expect(store.getSnapshot(query('/work')).page?.sessions[0]).toMatchObject(
        {
          isPinned: true,
          pinnedAt: '2026-02-02T00:00:00.000Z',
        },
      );
      expect(
        store.getSnapshot(query('/other')).page?.sessions[0],
      ).toMatchObject({ sessionId: 'foreign' });
      expect(store.getSnapshot(pinnedView('/work')).page).toBeUndefined();
    });

    // 【補足】読み込み済みのピン留めビューにはピン留めした行を末尾に追加し、
    // 既にある場合は重複させずにその場で更新することを確認する。
    it('inserts the row into a loaded pinned-view page and patches it in place when already present', async () => {
      const row = { sessionId: 'plain', workspaceCwd: '/work' };
      const existingPin = {
        sessionId: 'other',
        workspaceCwd: '/work',
        isPinned: true,
        pinnedAt: '2026-01-01T00:00:00.000Z',
      };
      legacy.mockImplementation(
        async (_cwd: string, options: { group?: string }) =>
          options?.group === 'pinned'
            ? { sessions: [existingPin] }
            : { sessions: [row] },
      );
      await store.loadOnce(query('/work'), { fresh: true });
      await store.loadOnce(pinnedView('/work'), { fresh: true });

      store.applySessionPinToggle(
        '/work',
        { ...row },
        {
          pinned: true,
          pinnedAt: '2026-02-02T00:00:00.000Z',
        },
      );

      expect(store.getSnapshot(pinnedView('/work')).page?.sessions).toEqual([
        existingPin,
        {
          ...row,
          isPinned: true,
          pinnedAt: '2026-02-02T00:00:00.000Z',
        },
      ]);

      // Re-pin patches the existing row instead of duplicating it.
      // 再度ピン留めすると、行を重複させずに既存の行を更新する。
      store.applySessionPinToggle(
        '/work',
        { ...row },
        {
          pinned: true,
          pinnedAt: '2026-03-03T00:00:00.000Z',
        },
      );
      expect(
        store.getSnapshot(pinnedView('/work')).page?.sessions,
      ).toHaveLength(2);
    });

    // 【補足】ピン留め解除では、ピン留めビューから行を取り除き、他のページでは isPinned=false・pinnedAt なしにすることを確認する。
    it('unpins by removing the row from the pinned page and clearing pinnedAt elsewhere', async () => {
      const row = {
        sessionId: 'plain',
        workspaceCwd: '/work',
        isPinned: true,
        pinnedAt: '2026-01-01T00:00:00.000Z',
      };
      legacy.mockImplementation(
        async (_cwd: string, options: { group?: string }) =>
          options?.group === 'pinned'
            ? { sessions: [row] }
            : { sessions: [row] },
      );
      await store.loadOnce(query('/work'), { fresh: true });
      await store.loadOnce(pinnedView('/work'), { fresh: true });

      store.applySessionPinToggle('/work', { ...row }, { pinned: false });

      expect(store.getSnapshot(pinnedView('/work')).page?.sessions).toEqual([]);
      const patched = store.getSnapshot(query('/work')).page?.sessions[0];
      expect(patched?.isPinned).toBe(false);
      expect(patched?.pinnedAt).toBeUndefined();
    });

    // 【補足】ピン留め直後に、無関係なパッチ（別セッションのリネーム、live-state の反映）で
    // ページオブジェクトが作り直されても、ピン留め状態が失われないことを確認する（レビュー指摘 R5-1 の回帰テスト）。
    it('survives unrelated patchSession churn after the toggle (R5-1)', async () => {
      const row = { sessionId: 'plain', workspaceCwd: '/work' };
      const sibling = {
        sessionId: 'sibling',
        workspaceCwd: '/work',
        isPinned: true,
        pinnedAt: '2026-01-01T00:00:00.000Z',
      };
      legacy.mockImplementation(
        async (_cwd: string, options: { group?: string }) =>
          options?.group === 'pinned'
            ? { sessions: [sibling] }
            : { sessions: [row, sibling] },
      );
      await store.loadOnce(query('/work'), { fresh: true });
      await store.loadOnce(pinnedView('/work'), { fresh: true });

      store.applySessionPinToggle(
        '/work',
        { ...row },
        {
          pinned: true,
          pinnedAt: '2026-02-02T00:00:00.000Z',
        },
      );
      // Churn that never touches pin state: a rename of another session and
      // a live-state tick both mint fresh page references.
      //
      // 日本語
      // ピン状態には触れない変更: 別セッションのリネームと live-state の tick は、どちらも新しいページ参照を生成する。
      store.patchSession('/work', 'sibling', { displayName: 'Renamed' });
      store.applyLiveState('/work', [
        {
          sessionId: 'sibling',
          clientCount: 1,
          hasActivePrompt: true,
          isWaitingForPermission: false,
          isWaitingForUserQuestion: false,
          updatedAt: '2026-02-03T00:00:00.000Z',
        },
      ]);

      expect(
        store
          .getSnapshot(pinnedView('/work'))
          .page?.sessions.map((session) => session.sessionId),
      ).toEqual(['sibling', 'plain']);
      // The all-sessions page keeps activity order; the toggled row must
      // still carry the pin state after the churn.
      //
      // 日本語
      // 全セッションのページはアクティビティ順を保つ。切り替えた行はこの変更の後もピン状態を持っていなければならない。
      expect(
        store
          .getSnapshot(query('/work'))
          .page?.sessions.find((session) => session.sessionId === 'plain'),
      ).toMatchObject({
        isPinned: true,
        pinnedAt: '2026-02-02T00:00:00.000Z',
      });
    });
  });

  // 【補足】live-state をページに重ね合わせる（overlay）処理の検証。
  // live-state に含まれる行は clientCount や hasActivePrompt などの揮発的なフィールドを上書きし、
  // live-state に含まれない（永続化されているだけの）行は、それらを 0/false にクリアする。
  // 一覧取得時の古い「実行中」表示が残り続けるのを防ぐため。
  it('overlays live state and clears volatile fields for persisted-only sessions', async () => {
    legacy.mockResolvedValue({
      sessions: [
        {
          sessionId: 'live',
          workspaceCwd: '/work',
          displayName: 'Live session',
          clientCount: 0,
          hasActivePrompt: false,
        },
        {
          sessionId: 'persisted',
          workspaceCwd: '/work',
          displayName: 'Persisted session',
          clientCount: 2,
          hasActivePrompt: true,
          isWaitingForPermission: true,
          isWaitingForUserQuestion: true,
        },
      ],
    });
    const target = query('/work');
    await store.loadOnce(target, { fresh: true });

    store.applyLiveState('/work', [
      {
        sessionId: 'live',
        clientCount: 1,
        hasActivePrompt: true,
        isWaitingForPermission: true,
        isWaitingForUserQuestion: false,
      },
    ]);

    expect(store.getSnapshot(target).page?.sessions).toEqual([
      expect.objectContaining({
        sessionId: 'live',
        displayName: 'Live session',
        clientCount: 1,
        hasActivePrompt: true,
        isWaitingForPermission: true,
        isWaitingForUserQuestion: false,
      }),
      expect.objectContaining({
        sessionId: 'persisted',
        displayName: 'Persisted session',
        clientCount: 0,
        hasActivePrompt: false,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
      }),
    ]);
  });

  // 【補足】live-state の updatedAt（ウォーターマーク）が一覧の値より新しければ行に反映し、
  // アクティブページを最新順に並べ替えることを確認する（a が b より前に来る）。
  it('stamps a fresher live watermark and reorders the active page', async () => {
    legacy.mockResolvedValue({
      sessions: [
        {
          sessionId: 'b',
          workspaceCwd: '/work',
          updatedAt: '2026-08-17T00:00:02.000Z',
        },
        {
          sessionId: 'a',
          workspaceCwd: '/work',
          updatedAt: '2026-08-17T00:00:01.000Z',
        },
      ],
    });
    const target = query('/work');
    await store.loadOnce(target, { fresh: true });

    store.applyLiveState('/work', [
      {
        sessionId: 'a',
        clientCount: 1,
        hasActivePrompt: false,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
        updatedAt: '2026-08-17T00:00:03.000Z',
      },
    ]);

    expect(
      store.getSnapshot(target).page?.sessions.map((session) => ({
        sessionId: session.sessionId,
        updatedAt: session.updatedAt,
      })),
    ).toEqual([
      { sessionId: 'a', updatedAt: '2026-08-17T00:00:03.000Z' },
      { sessionId: 'b', updatedAt: '2026-08-17T00:00:02.000Z' },
    ]);
  });

  // 【補足】一覧より古い、解析できない、またはアーカイブ済み行に対するウォーターマークは
  // 反映しないことを確認する。古い時刻で巻き戻ったり、不正値で行が壊れたりするのを防ぐ。
  it('ignores stale, invalid, or archived-row watermarks', async () => {
    legacy.mockResolvedValue({
      sessions: [
        {
          sessionId: 'a',
          workspaceCwd: '/work',
          updatedAt: '2026-08-17T00:00:02.000Z',
        },
        {
          sessionId: 'gone',
          workspaceCwd: '/work',
          isArchived: true,
          updatedAt: '2026-08-17T00:00:01.000Z',
        },
      ],
    });
    const target = query('/work');
    await store.loadOnce(target, { fresh: true });

    const volatileState = {
      clientCount: 0,
      hasActivePrompt: false,
      isWaitingForPermission: false,
      isWaitingForUserQuestion: false,
    };
    // Each case applies separately — live-state rows are indexed by session
    // id, so batching duplicate ids would drop all but the last entry.
    // Stale and unparsable stamps must not regress or corrupt the row.
    //
    // 日本語
    // 各ケースは別々に適用する。live-state の行はセッション ID で索引付けされるため、
    // 同じ ID をまとめて渡すと最後のエントリ以外が失われる。
    // 古いスタンプや解析できないスタンプで、行の値が巻き戻ったり壊れたりしてはならない。
    store.applyLiveState('/work', [
      {
        sessionId: 'a',
        ...volatileState,
        updatedAt: '2026-08-17T00:00:01.000Z',
      },
    ]);
    store.applyLiveState('/work', [
      { sessionId: 'a', ...volatileState, updatedAt: 'not-a-timestamp' },
    ]);
    // An archived row never accepts a live activity stamp.
    // アーカイブ済みの行は live のアクティビティスタンプを決して受け付けない。
    store.applyLiveState('/work', [
      {
        sessionId: 'gone',
        ...volatileState,
        updatedAt: '2026-08-17T00:00:09.000Z',
      },
    ]);

    expect(
      store.getSnapshot(target).page?.sessions.map((session) => ({
        sessionId: session.sessionId,
        updatedAt: session.updatedAt,
      })),
    ).toEqual([
      { sessionId: 'a', updatedAt: '2026-08-17T00:00:02.000Z' },
      { sessionId: 'gone', updatedAt: '2026-08-17T00:00:01.000Z' },
    ]);
  });

  // 【補足】アーカイブ済み一覧のページや、カーソル付き（2 ページ目以降）のページには
  // ウォーターマークを書き込まないことを確認する。これらのページは「最新順の並べ替え」を
  // 担当していないため。ただし clientCount などの揮発的な overlay は適用される。
  it('never stamps archived or cursored pages', async () => {
    legacy.mockResolvedValue({
      sessions: [
        {
          sessionId: 'a',
          workspaceCwd: '/work',
          updatedAt: '2026-08-17T00:00:01.000Z',
        },
      ],
    });
    const archived = {
      ...query('/work'),
      options: { pageSize: 1000, archiveState: 'archived' as const },
    };
    const cursored = {
      ...query('/work'),
      options: { ...query('/work').options, cursor: 'cursor-1' },
    };
    await store.loadOnce(archived, { fresh: true });
    await store.loadOnce(cursored, { fresh: true });

    store.applyLiveState('/work', [
      {
        sessionId: 'a',
        clientCount: 3,
        hasActivePrompt: false,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
        updatedAt: '2026-08-17T00:00:09.000Z',
      },
    ]);

    for (const target of [archived, cursored]) {
      const row = store.getSnapshot(target).page?.sessions[0];
      // The volatile overlay still applies; only the activity stamp is
      // rejected outside reorder-owning pages.
      //
      // 日本語
      // 揮発的な overlay は引き続き適用される。並べ替えを担当するページ以外で拒否されるのはアクティビティスタンプだけ。
      expect(row).toMatchObject({
        sessionId: 'a',
        clientCount: 3,
        updatedAt: '2026-08-17T00:00:01.000Z',
      });
    }
  });

  // 【補足】「最後のユーザー質問時刻（lastUserPromptAt）」順のページは別キャッシュになり、
  // アシスタント側の活動（updatedAt の更新）では並び順が変わらないことを確認する。
  // updatedAt の値自体は行に反映される。
  it('separates question-sort cache pages and preserves their order on assistant activity', async () => {
    legacy.mockResolvedValue({
      sessions: [
        {
          sessionId: 'b',
          workspaceCwd: '/work',
          lastUserPromptAt: '2026-08-17T00:00:02.000Z',
          updatedAt: '2026-08-17T00:00:02.000Z',
        },
        {
          sessionId: 'a',
          workspaceCwd: '/work',
          lastUserPromptAt: '2026-08-17T00:00:01.000Z',
          updatedAt: '2026-08-17T00:00:01.000Z',
        },
      ],
    });
    const sorted = {
      ...query('/work'),
      options: {
        ...query('/work').options,
        sortBy: 'lastUserPromptAt' as const,
      },
    };
    expect(getSessionCatalogQueryKey(sorted)).not.toBe(
      getSessionCatalogQueryKey(query('/work')),
    );
    await store.loadOnce(sorted, { fresh: true });
    store.applyLiveState('/work', [
      {
        sessionId: 'a',
        clientCount: 1,
        hasActivePrompt: true,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
        updatedAt: '2026-08-17T00:10:00.000Z',
      },
    ]);
    const rows = store.getSnapshot(sorted).page?.sessions;
    expect(rows?.map((row) => row.sessionId)).toEqual(['b', 'a']);
    expect(rows?.[1].updatedAt).toBe('2026-08-17T00:10:00.000Z');
  });

  // 【補足】整理ビュー（organized）のページを最新順に並べ替えるとき、
  // ピン留めされた行は常に先頭に残ることを確認する（pinned → a → b）。
  it('keeps pinned rows ahead when reordering an organized page', async () => {
    legacy.mockResolvedValue({
      sessions: [
        {
          sessionId: 'pinned',
          workspaceCwd: '/work',
          isPinned: true,
          updatedAt: '2026-08-17T00:00:01.000Z',
        },
        {
          sessionId: 'b',
          workspaceCwd: '/work',
          updatedAt: '2026-08-17T00:00:03.000Z',
        },
        {
          sessionId: 'a',
          workspaceCwd: '/work',
          updatedAt: '2026-08-17T00:00:02.000Z',
        },
      ],
    });
    const organized = {
      ...query('/work'),
      options: {
        ...query('/work').options,
        view: 'organized' as const,
        group: 'all',
      },
    };
    await store.loadOnce(organized, { fresh: true });

    store.applyLiveState('/work', [
      {
        sessionId: 'a',
        clientCount: 0,
        hasActivePrompt: false,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
        updatedAt: '2026-08-17T00:00:04.000Z',
      },
    ]);

    expect(
      store
        .getSnapshot(organized)
        .page?.sessions.map((session) => session.sessionId),
    ).toEqual(['pinned', 'a', 'b']);
  });

  // 【補足】ターン完了などの「セッション活動」の保留記録（pending activity）の一連の流れを検証する。
  // - live-state を保持（retain）している所有者がいなければ記録しない。
  // - 記録すると wake リスナーが呼ばれ、ポーリングループを起こす。
  // - 記録ごとに連番（sequence）が増え、古い連番で解決しても新しい記録は残る。
  // - 最後の retain が解放されると保留記録は破棄される。
  it('records, snapshots, and resolves pending session activity', async () => {
    const wake = vi.fn();
    const stopWake = store.onLiveStateWake(wake);

    // Without live-state ownership the record is a no-op.
    // live-state の所有者がいなければ記録は何もしない。
    store.recordSessionActivity('/work', 'a');
    expect(store.snapshotSessionActivity('/work')).toBeUndefined();
    expect(wake).not.toHaveBeenCalled();

    const releaseLiveState = store.retainWorkspaceLiveState('/work');
    store.recordSessionActivity('/work', 'a');
    expect(wake).toHaveBeenCalledWith('/work');
    const first = store.snapshotSessionActivity('/work');
    const firstSequence = first?.get('a');
    expect(firstSequence).toBeDefined();

    // A completion recorded mid-flight bumps the sequence; settling with
    // the stale sequence must keep the newer pending entry.
    //
    // 日本語
    // リクエスト実行中に記録された完了は連番を進める。古い連番で解決しても、新しい保留エントリは残らなければならない。
    store.recordSessionActivity('/work', 'a');
    store.resolveSessionActivity('/work', 'a', firstSequence!);
    const second = store.snapshotSessionActivity('/work');
    expect(second?.get('a')).toBeGreaterThan(firstSequence!);

    store.resolveSessionActivity('/work', 'a', second!.get('a')!);
    expect(store.snapshotSessionActivity('/work')).toBeUndefined();

    // Releasing the last live-state user drops pending completions.
    // 最後の live-state 利用者が解放されると、保留中の完了は破棄される。
    store.recordSessionActivity('/work', 'b');
    releaseLiveState();
    await Promise.resolve();
    expect(store.snapshotSessionActivity('/work')).toBeUndefined();
    stopWake();
  });

  // 【補足】applyLiveState() の戻り値（ウォーターマークを「吸収」した＝並び順に反映できたセッション ID の集合）は、
  // 並べ替えを担当するページ（未アーカイブ・カーソルなしのアクティブページ）にあり、
  // このワークスペースの行で、アーカイブされておらず、ウォーターマークを持つものだけになることを確認する。
  // 吸収されなかったセッションは、呼び出し側（workspace-session-live-state.ts）が全件 reconcile にフォールバックする。
  it('absorbs watermarks only for rows on reorder-owning pages', async () => {
    legacy.mockImplementation(
      async (_cwd: string, options: { archiveState?: string }) => ({
        sessions:
          options.archiveState === 'archived'
            ? [{ sessionId: 'archived-only', workspaceCwd: '/work' }]
            : [
                { sessionId: 'a', workspaceCwd: '/work' },
                {
                  sessionId: 'row-archived',
                  workspaceCwd: '/work',
                  isArchived: true,
                },
                { sessionId: 'foreign-row', workspaceCwd: '/elsewhere' },
                { sessionId: 'no-watermark', workspaceCwd: '/work' },
              ],
      }),
    );
    await store.loadOnce(query('/work'), { fresh: true });
    await store.loadOnce(
      {
        ...query('/work'),
        options: { pageSize: 1000, archiveState: 'archived' as const },
      },
      { fresh: true },
    );
    // The cursored page holds the only copy of a distinct session id, so a
    // watermark for it must not be reported as absorbed.
    //
    // 日本語
    // カーソル付きページは、他にないセッション ID の唯一のコピーを持っている。
    // そのセッションのウォーターマークを「吸収済み」と報告してはならない。
    legacy.mockResolvedValue({
      sessions: [{ sessionId: 'cursor-only', workspaceCwd: '/work' }],
    });
    await store.loadOnce(
      {
        ...query('/work'),
        options: { ...query('/work').options, cursor: 'cursor-1' },
      },
      { fresh: true },
    );

    const volatileState = {
      clientCount: 0,
      hasActivePrompt: false,
      isWaitingForPermission: false,
      isWaitingForUserQuestion: false,
    };
    const stamp = '2026-08-17T00:00:09.000Z';
    const absorbed = store.applyLiveState('/work', [
      { sessionId: 'a', ...volatileState, updatedAt: stamp },
      { sessionId: 'row-archived', ...volatileState, updatedAt: stamp },
      { sessionId: 'foreign-row', ...volatileState, updatedAt: stamp },
      { sessionId: 'archived-only', ...volatileState, updatedAt: stamp },
      { sessionId: 'cursor-only', ...volatileState, updatedAt: stamp },
      { sessionId: 'unknown', ...volatileState, updatedAt: stamp },
      { sessionId: 'no-watermark', ...volatileState },
    ]);

    expect([...absorbed]).toEqual(['a']);
  });

  // 【補足】updatedAt のない行は createdAt で並べ、ウォーターマークは createdAt を下限として検証することを確認する。
  // サーバー側の getSummaryActivityTime と同じ規則（活動時刻 = updatedAt、無ければ createdAt）。
  it('orders unstamped rows by createdAt and bounds stamps by createdAt', async () => {
    legacy.mockResolvedValue({
      sessions: [
        {
          sessionId: 'm',
          workspaceCwd: '/work',
          updatedAt: '2026-08-17T00:00:03.000Z',
        },
        {
          sessionId: 'zzz',
          workspaceCwd: '/work',
          createdAt: '2026-08-17T00:00:02.000Z',
        },
        {
          sessionId: 'aaa',
          workspaceCwd: '/work',
          createdAt: '2026-08-17T00:00:01.000Z',
        },
      ],
    });
    const target = query('/work');
    await store.loadOnce(target, { fresh: true });

    const volatileState = {
      clientCount: 0,
      hasActivePrompt: false,
      isWaitingForPermission: false,
      isWaitingForUserQuestion: false,
    };
    // A live stamp older than a row's createdAt lower bound is rejected.
    // 行の createdAt（下限）より古い live スタンプは拒否される。
    store.applyLiveState('/work', [
      {
        sessionId: 'zzz',
        ...volatileState,
        updatedAt: '2026-08-17T00:00:01.500Z',
      },
    ]);
    expect(
      store
        .getSnapshot(target)
        .page?.sessions.find((session) => session.sessionId === 'zzz')
        ?.updatedAt,
    ).toBeUndefined();

    // A fresher stamp on another row triggers a re-sort; the unstamped rows
    // must order by their createdAt lower bound, not the id tie-break.
    //
    // 日本語
    // 別の行に新しいスタンプが付くと並べ替えが起きる。スタンプのない行は ID による
    // タイブレークではなく、createdAt の下限で並ばなければならない。
    store.applyLiveState('/work', [
      {
        sessionId: 'm',
        ...volatileState,
        updatedAt: '2026-08-17T00:00:04.000Z',
      },
    ]);
    expect(
      store.getSnapshot(target).page?.sessions.map((s) => s.sessionId),
    ).toEqual(['m', 'zzz', 'aaa']);

    // A stamp above the createdAt lower bound is accepted.
    // createdAt の下限より新しいスタンプは受け付けられる。
    store.applyLiveState('/work', [
      {
        sessionId: 'zzz',
        ...volatileState,
        updatedAt: '2026-08-17T00:00:05.000Z',
      },
    ]);
    expect(
      store.getSnapshot(target).page?.sessions.map((s) => s.sessionId),
    ).toEqual(['zzz', 'm', 'aaa']);
  });

  // 【補足】stageWorkspaceRefresh() は「購読中のアクティブなクエリ」だけを、そのクエリ自身の routeKind
  // （ここでは legacy なので qualified は呼ばない）で取得し、コミットまでは表示中のページを差し替えないこと
  // （ステージング = 一時置き場）を確認する。購読者のいない保持ページ（pinned）は再取得せず stale にし、
  // 別ワークスペース（/other）には影響しない。commitWorkspaceRefresh() で初めて新しいページが公開される。
  it('stages active queries through their own route kind and stales retained pages', async () => {
    legacy.mockImplementation(async (cwd: string) => page(cwd, cwd));
    const active = query('/work');
    const pinned = {
      ...query('/work'),
      options: { ...query('/work').options, view: 'organized' as const },
    };
    const other = query('/other');
    await store.loadOnce(active, { fresh: true });
    await store.loadOnce(pinned, { fresh: true });
    await store.loadOnce(other, { fresh: true });
    const unsubscribe = store.subscribe(active, vi.fn());
    const activeBefore = store.getSnapshot(active).page;
    const pinnedBefore = store.getSnapshot(pinned).page;
    qualified.mockResolvedValue(page('fresh'));

    const staged = await store.stageWorkspaceRefresh('/work');

    expect(qualified).not.toHaveBeenCalled();
    expect(legacy).toHaveBeenCalledTimes(4);
    expect(store.getSnapshot(active).page).toBe(activeBefore);
    expect(store.getSnapshot(pinned).page).toBe(pinnedBefore);
    expect(store.getSnapshot(active).stale).toBe(true);
    expect(store.commitWorkspaceRefresh(staged)).toBe(true);
    expect(store.getSnapshot(active).stale).toBe(false);
    expect(store.getSnapshot(pinned).stale).toBe(true);
    expect(store.getSnapshot(other).stale).toBe(false);
    expect(store.getSnapshot(active).page?.sessions[0]?.sessionId).toBe(
      '/work',
    );
    unsubscribe();
  });

  // 【補足】ステージングしたワークスペース再取得をコミットするときにも、仮タイトルが適用されることを確認する。
  it('applies a pending title when a staged workspace refresh commits', async () => {
    const active = query('/work');
    legacy.mockResolvedValueOnce(page('cached'));
    await store.loadOnce(active, { fresh: true });
    const unsubscribe = store.subscribe(active, vi.fn());
    store.setPendingSessionTitle('/work', 'fresh', 'Fix login');
    legacy.mockResolvedValueOnce(page('fresh'));

    const staged = await store.stageWorkspaceRefresh('/work');

    expect(store.commitWorkspaceRefresh(staged)).toBe(true);
    expect(store.getSnapshot(active).page?.sessions[0]?.displayName).toBe(
      'Fix login',
    );
    unsubscribe();
  });

  // 【補足】ワークスペースの live-state を誰かが保持（retainWorkspaceLiveState）している「live モード」では、
  // 無効化や新しいクエリの購読があっても、ストアは自分で一覧を取得せず、
  // 「対話的リフレッシュ要求（'interactive'）」を記録して live-state ポーラーの reconcile に任せることを確認する。
  // 要求は consumeWorkspaceLiveStateRefreshRequest() で 1 回読むと消える。
  // タブの非表示→表示でも独自取得はしない（ポーラー側が担当するため）。
  it('routes live workspace invalidations and new queries through reconciliation', async () => {
    legacy.mockResolvedValue(page('cached'));
    const active = query('/work');
    await store.loadOnce(active, { fresh: true });
    const releaseLiveState = store.retainWorkspaceLiveState('/work');

    store.invalidateWorkspace('/work');
    const unsubscribeActive = store.subscribe(active, vi.fn(), {
      autoLoad: true,
    });

    expect(legacy).toHaveBeenCalledTimes(1);
    expect(qualified).not.toHaveBeenCalled();
    expect(store.consumeWorkspaceLiveStateRefreshRequest('/work')).toBe(
      'interactive',
    );
    expect(
      store.consumeWorkspaceLiveStateRefreshRequest('/work'),
    ).toBeUndefined();

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();
    expect(legacy).toHaveBeenCalledTimes(1);

    const channel = {
      ...active,
      options: { ...active.options, sourceType: 'channel' },
    };
    const unsubscribeChannel = store.subscribe(channel, vi.fn());

    expect(legacy).toHaveBeenCalledTimes(1);
    expect(qualified).not.toHaveBeenCalled();
    expect(store.consumeWorkspaceLiveStateRefreshRequest('/work')).toBe(
      'interactive',
    );

    unsubscribeChannel();
    releaseLiveState();
    unsubscribeActive();
  });

  // 【補足】live モードでの明示的な refresh() は直接取得せず、live-state ポーラーが
  // ステージング→コミットした時点で初めて解決（resolve）されることを確認する。
  it('resolves an explicit live-state refresh only from a staged commit', async () => {
    legacy
      .mockResolvedValueOnce(page('cached'))
      .mockResolvedValueOnce(page('refreshed'));
    const target = query('/work');
    await store.loadOnce(target, { fresh: true });
    const releaseLiveState = store.retainWorkspaceLiveState('/work');

    const refresh = store.refresh(target);

    expect(legacy).toHaveBeenCalledTimes(1);
    expect(qualified).not.toHaveBeenCalled();
    expect(store.consumeWorkspaceLiveStateRefreshRequest('/work')).toBe(
      'interactive',
    );

    const staged = await store.stageWorkspaceRefresh('/work');
    expect(legacy).toHaveBeenCalledTimes(2);
    expect(qualified).not.toHaveBeenCalled();
    expect(store.getSnapshot(target).page).toEqual(page('cached'));
    expect(store.commitWorkspaceRefresh(staged)).toBe(true);
    await expect(refresh).resolves.toEqual(page('refreshed'));

    releaseLiveState();
  });

  // 【補足】live モードで refresh() を待っている途中に live-state の所有者が解放されたら、
  // ストアが通常（legacy）の取得に戻って refresh() を完了させることを確認する（待ちっぱなしにしない）。
  it('resumes an explicit refresh when live-state ownership is released', async () => {
    const stagedResponse = deferred<DaemonSessionListPage>();
    legacy
      .mockResolvedValueOnce(page('cached'))
      .mockReturnValueOnce(stagedResponse.promise)
      .mockResolvedValueOnce(page('legacy-refresh'));
    const target = query('/work');
    await store.loadOnce(target, { fresh: true });
    const releaseLiveState = store.retainWorkspaceLiveState('/work');
    const refresh = store.refresh(target);
    const stagedPromise = store.stageWorkspaceRefresh('/work');
    expect(legacy).toHaveBeenCalledTimes(2);
    expect(qualified).not.toHaveBeenCalled();

    releaseLiveState();
    stagedResponse.resolve(page('staged'));
    await stagedPromise;
    await flushMicrotasks();

    expect(legacy).toHaveBeenCalledTimes(3);
    await expect(refresh).resolves.toEqual(page('legacy-refresh'));
  });

  // 【補足】ステージング開始前に出ていた古いリクエストの応答（superseded）は公開せず、
  // ステージングした応答もコミットされるまでは公開しないことを確認する。
  it('does not publish an older request or a staged page before commit', async () => {
    const initial = deferred<DaemonSessionListPage>();
    const stagedResponse = deferred<DaemonSessionListPage>();
    legacy
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(stagedResponse.promise);
    const target = query('/work');
    const unsubscribe = store.subscribe(target, vi.fn(), { autoLoad: true });

    const stagedPromise = store.stageWorkspaceRefresh('/work');
    initial.resolve(page('superseded'));
    await flushMicrotasks();
    expect(legacy).toHaveBeenCalledTimes(2);
    expect(qualified).not.toHaveBeenCalled();
    expect(store.getSnapshot(target).page).toBeUndefined();

    stagedResponse.resolve(page('staged'));
    const staged = await stagedPromise;
    expect(store.getSnapshot(target).page).toBeUndefined();
    expect(store.commitWorkspaceRefresh(staged)).toBe(true);
    expect(store.getSnapshot(target).page).toEqual(page('staged'));
    unsubscribe();
  });

  // 【補足】ステージング中に明示的な refresh() が来ると、その refresh は別リクエストとして並び、
  // 古くなったステージング結果のコミットは拒否（false）されることを確認する。
  // 表示は refresh の結果が届くまでキャッシュのまま。
  it('queues an explicit refresh behind staging and rejects the stale commit', async () => {
    legacy.mockResolvedValueOnce(page('cached'));
    const target = query('/work');
    await store.loadOnce(target, { fresh: true });
    const unsubscribe = store.subscribe(target, vi.fn());
    const stagedResponse = deferred<DaemonSessionListPage>();
    const refreshedResponse = deferred<DaemonSessionListPage>();
    legacy
      .mockReturnValueOnce(stagedResponse.promise)
      .mockReturnValueOnce(refreshedResponse.promise);

    const stagedPromise = store.stageWorkspaceRefresh('/work');
    const refreshPromise = store.refresh(target);
    expect(legacy).toHaveBeenCalledTimes(2);
    expect(qualified).not.toHaveBeenCalled();
    stagedResponse.resolve(page('staged'));
    const staged = await stagedPromise;

    expect(store.commitWorkspaceRefresh(staged)).toBe(false);
    expect(store.getSnapshot(target).page).toEqual(page('cached'));
    expect(legacy).toHaveBeenCalledTimes(3);
    refreshedResponse.resolve(page('refreshed'));
    await expect(refreshPromise).resolves.toEqual(page('refreshed'));
    unsubscribe();
  });

  // 【補足】ステージングより前に始まった明示的な fresh 読み込みは、ステージングによって取り消されず、
  // その場合のステージングは不完全（complete=false）として扱われることを確認する。
  it('does not supersede an explicit request that started before staging', async () => {
    const response = deferred<DaemonSessionListPage>();
    legacy.mockReturnValueOnce(response.promise);
    const target = query('/work');
    const request = store.loadOnce(target, { fresh: true });

    const staged = await store.stageWorkspaceRefresh('/work');

    expect(staged.complete).toBe(false);
    expect(qualified).not.toHaveBeenCalled();
    response.resolve(page('explicit'));
    await expect(request).resolves.toEqual(page('explicit'));
  });

  // 【補足】live モード開始前から待っていた（live-state と協調していない）loadOnce が、
  // live モード中の無効化で版数が進んだ後も、実際の追加リクエストで解決されることを確認する。
  it('resolves a non-coordinated waiter after a live-mode invalidation', async () => {
    const initial = deferred<DaemonSessionListPage>();
    legacy
      .mockReturnValueOnce(initial.promise)
      .mockResolvedValueOnce(page('rescued'));
    const target = query('/work');
    const request = store.loadOnce(target, { fresh: true });
    const releaseLiveState = store.retainWorkspaceLiveState('/work');

    store.invalidateWorkspace('/work');

    initial.resolve(page('stale'));
    await flushMicrotasks();
    // The invalidation bumped the revision past the in-flight job; a real
    // follow-up job must settle the pre-live waiter.
    //
    // 日本語
    // 無効化によって版数が実行中ジョブより先に進んだ。live 以前からの待機者は、本物の後続ジョブで解決しなければならない。
    await expect(request).resolves.toEqual(page('rescued'));
    expect(legacy).toHaveBeenCalledTimes(2);
    releaseLiveState();
  });

  // 【補足】ステージング中に 1 つのクエリ（pinned）の取得だけ失敗した場合、
  // そのエラーは失敗したエントリだけに付き、他のエントリ（active）にはエラーも loading も残らないことを確認する。
  it('scopes a staged failure to the failing entry', async () => {
    legacy.mockResolvedValue(page('cached'));
    const active = query('/work');
    const pinned = {
      ...query('/work'),
      options: { ...query('/work').options, view: 'organized' as const },
    };
    await store.loadOnce(active, { fresh: true });
    await store.loadOnce(pinned, { fresh: true });
    const unsubscribeActive = store.subscribe(active, vi.fn());
    const unsubscribePinned = store.subscribe(pinned, vi.fn());
    let calls = 0;
    legacy.mockImplementation(async () => {
      calls += 1;
      if (calls === 2) throw new Error('pinned blip');
      return page('fresh');
    });

    await expect(store.stageWorkspaceRefresh('/work')).rejects.toThrow(
      'pinned blip',
    );

    expect(store.getSnapshot(active).error).toBeUndefined();
    expect(store.getSnapshot(active).loading).toBe(false);
    expect(store.getSnapshot(pinned).error?.message).toBe('pinned blip');
    expect(store.getSnapshot(pinned).loading).toBe(false);
    unsubscribeActive();
    unsubscribePinned();
  });

  // 【補足】live モードで maxAgeMs（許容する古さ）を過ぎたデータに購読者が付いたら、
  // 自分で取得せず対話的リフレッシュ要求を立てることを確認する。
  it('flags an interactive refresh when a live-mode subscriber maxAge expires', async () => {
    legacy.mockResolvedValue(page('cached'));
    const target = query('/work');
    await store.loadOnce(target, { fresh: true });
    const releaseLiveState = store.retainWorkspaceLiveState('/work');

    vi.advanceTimersByTime(2_000);
    const unsubscribe = store.subscribe(target, vi.fn(), {
      autoLoad: true,
      maxAgeMs: 1_000,
    });

    expect(store.consumeWorkspaceLiveStateRefreshRequest('/work')).toBe(
      'interactive',
    );
    unsubscribe();
    releaseLiveState();
  });

  // 【補足】onLiveStateWake のリスナーは、単なる無効化では呼ばれず、refresh() のときだけ呼ばれることを確認する。
  // 第 2 引数は「バックオフを迂回するか（interactive 指定）」。
  it('wakes live-state listeners for interactive refreshes only', () => {
    const wake = vi.fn();
    const stopWake = store.onLiveStateWake(wake);
    const releaseLiveState = store.retainWorkspaceLiveState('/work');
    legacy.mockResolvedValue(page('cached'));

    store.invalidateWorkspace('/work');
    expect(wake).not.toHaveBeenCalled();

    // The waiter settles via a later staged commit (not exercised here), so
    // drop the promise; the wake fires synchronously inside refresh().
    //
    // 日本語
    // 待機者は後のステージングのコミットで解決される（ここでは扱わない）ので Promise は捨てる。
    // wake は refresh() の中で同期的に発火する。
    void store.refresh(query('/work')).catch(() => undefined);
    expect(wake).toHaveBeenCalledWith('/work', false);

    void store
      .refresh(query('/work'), { interactive: true })
      .catch(() => undefined);
    expect(wake).toHaveBeenLastCalledWith('/work', true);

    stopWake();
    releaseLiveState();
  });

  // 【補足】live モード移行時に、ステージング対象の版数で予約された「末尾の非ステージングジョブ」が失敗しても、
  // ステージングのコミットで解決されるはずの待機者を reject しないことを確認する。
  it('does not let a trailing non-staged job settle staged-revision waiters', async () => {
    const initial = deferred<DaemonSessionListPage>();
    const trailing = deferred<DaemonSessionListPage>();
    const stagedResponse = deferred<DaemonSessionListPage>();
    legacy
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(trailing.promise)
      .mockReturnValueOnce(stagedResponse.promise);
    const target = query('/work');
    // A legacy background job is in flight when live-state takes over.
    // live-state が引き継ぐ時点で、legacy のバックグラウンドジョブが実行中。
    const unsubscribe = store.subscribe(target, vi.fn(), { autoLoad: true });
    const releaseLiveState = store.retainWorkspaceLiveState('/work');

    // Staging begins while the legacy job runs; the follower loadOnce arms
    // a trailing non-staged job at the staging-target revision.
    //
    // 日本語
    // legacy ジョブの実行中にステージングが始まり、後続の loadOnce がステージング対象の版数で
    // 末尾の非ステージングジョブを予約する。
    const stagedPromise = store.stageWorkspaceRefresh('/work');
    const followUp = store.loadOnce(target);
    initial.resolve(page('initial'));
    await flushMicrotasks();

    // The trailing job fails at the staged revision: it must not reject
    // the waiters the staged commit is about to resolve.
    //
    // 日本語
    // 末尾ジョブがステージング対象の版数で失敗する。ステージングのコミットがこれから解決する待機者を reject してはならない。
    trailing.reject(new Error('trailing blip'));
    stagedResponse.resolve(page('staged'));
    const staged = await stagedPromise;
    expect(staged.complete).toBe(true);
    expect(store.commitWorkspaceRefresh(staged)).toBe(true);
    await expect(followUp).resolves.toEqual(page('staged'));
    expect(store.getSnapshot(target).error).toBeUndefined();

    unsubscribe();
    releaseLiveState();
  });

  // 【補足】routeKind が 'qualified' のクエリだけが workspaceByCwd(cwd) 経由の API を使い、
  // 応答の行に workspaceCwd がなくてもクエリのワークスペースが補われることを確認する。
  it('uses the qualified client only for qualified queries', async () => {
    qualified.mockResolvedValue({
      sessions: [{ sessionId: 'qualified' }],
    } satisfies DaemonSessionListPage);
    await store.loadOnce(query('/work', 'qualified'), { fresh: true });
    expect(qualified).toHaveBeenCalledWith(
      expect.objectContaining({ archiveState: 'active' }),
    );
    expect(legacy).not.toHaveBeenCalled();
    expect(
      store.getSnapshot(query('/work', 'qualified')).page?.sessions[0]
        ?.workspaceCwd,
    ).toBe('/work');
  });

  // 【補足】タブが非表示（document.hidden=true）の間は自動（バックグラウンド）読み込みを始めず、
  // 表示に戻ったら（visibilitychange）すぐに取得することを確認する。
  it('defers background loads while hidden and refreshes when visible', async () => {
    legacy.mockResolvedValue(page('visible'));
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });
    const target = query('/work');
    const unsubscribe = store.subscribe(target, vi.fn(), { autoLoad: true });
    expect(legacy).not.toHaveBeenCalled();

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(legacy).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    unsubscribe();
  });

  // 【補足】キューで待っていたバックグラウンド作業は、タブが非表示になった後は開始されず、
  // 表示に戻ってから開始されることを確認する。
  it('does not start queued background work after the page becomes hidden', async () => {
    const first = deferred<DaemonSessionListPage>();
    legacy
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(page('visible'));
    const unsubscribeA = store.subscribe(query('/a'), vi.fn(), {
      autoLoad: true,
    });
    const unsubscribeB = store.subscribe(query('/b'), vi.fn(), {
      autoLoad: true,
    });
    expect(legacy).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    first.resolve(page('a'));
    await flushMicrotasks();
    expect(legacy).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(legacy).toHaveBeenCalledTimes(2);
    unsubscribeA();
    unsubscribeB();
  });

  // 【補足】非表示中のバックグラウンド無効化では、実行中の古い応答を捨てるだけで、
  // 非表示のまま末尾の再取得を勝手に作らないこと（表示に戻ってから取得する）を確認する。
  it('does not invent a tail refresh for a hidden background invalidation', async () => {
    const first = deferred<DaemonSessionListPage>();
    legacy
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(page('new'));
    const target = query('/work');
    const unsubscribe = store.subscribe(target, vi.fn(), { autoLoad: true });
    expect(legacy).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    store.invalidateWorkspace('/work', { background: true });
    first.resolve(page('old'));
    await flushMicrotasks();

    expect(legacy).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot(target)).toMatchObject({
      loading: false,
      stale: true,
    });
    expect(store.getSnapshot(target).page).toBeUndefined();

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();
    expect(legacy).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  // 【補足】失敗後のバックオフ中に、非表示の間に変更操作による無効化が入った場合、
  // 表示に戻ったときにそのバックオフを引き継がず、すぐに再取得することを確認する。
  it('does not carry automatic backoff across a hidden mutation invalidation', async () => {
    legacy
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(page('recovered'));
    const target = query('/work');
    const unsubscribe = store.subscribe(target, vi.fn(), { autoLoad: true });
    await flushMicrotasks();
    expect(legacy).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    store.invalidateWorkspace('/work', { background: true });

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();

    expect(legacy).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot(target).page).toEqual(page('recovered'));
    unsubscribe();
  });

  // 【補足】ポーリングのみの購読者（autoLoad なし）でも、非表示中に期限を過ぎた無効化は
  // 表示に戻ったときに取得されることを確認する。
  it('restores an overdue hidden invalidation for a poll-only subscriber', async () => {
    legacy.mockResolvedValue(page('visible'));
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });
    const target = query('/work');
    const unsubscribe = store.subscribe(target, vi.fn(), {
      pollIntervalMs: 10_000,
    });
    store.invalidateWorkspace('/work', { background: true });
    expect(legacy).not.toHaveBeenCalled();

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();

    expect(legacy).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  // 【補足】スナップショットを読むだけの購読者（autoLoad もポーリングもなし）でも、
  // 非表示中に入った無効化による末尾の再取得は、表示に戻ったときに復元されることを確認する。
  it('restores a hidden tail invalidation for a snapshot-only subscriber', async () => {
    legacy
      .mockResolvedValueOnce(page('cached'))
      .mockResolvedValueOnce(page('visible'));
    const target = query('/work');
    await store.loadOnce(target, { fresh: true });
    const unsubscribe = store.subscribe(target, vi.fn());

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    store.invalidateWorkspace('/work', { background: true });
    expect(legacy).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();

    expect(legacy).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot(target).page).toEqual(page('visible'));
    unsubscribe();
  });

  // 【補足】非表示中に無効化が入った後で古いリクエストが完了しても、その古い応答は採用せず
  // （キャッシュのまま stale=true）、無効化を忘れずに表示復帰時に再取得することを確認する。
  it('preserves a hidden invalidation after an older request finishes', async () => {
    const stale = deferred<DaemonSessionListPage>();
    legacy
      .mockResolvedValueOnce(page('cached'))
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce(page('visible'));
    const target = query('/work');
    await store.loadOnce(target, { fresh: true });
    await flushMicrotasks();
    const unsubscribe = store.subscribe(target, vi.fn());

    store.invalidateWorkspace('/work', { background: true });
    expect(legacy).toHaveBeenCalledTimes(2);
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    store.invalidateWorkspace('/work', { background: true });
    stale.resolve(page('stale'));
    await flushMicrotasks();

    expect(store.getSnapshot(target)).toMatchObject({
      page: page('cached'),
      loading: false,
      stale: true,
    });
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();

    expect(legacy).toHaveBeenCalledTimes(3);
    expect(store.getSnapshot(target).page).toEqual(page('visible'));
    unsubscribe();
  });

  // 【補足】表示中に予約された末尾のバックグラウンド再取得は、その後タブが非表示になったら延期され、
  // 表示に戻ってから実行されることを確認する。
  it('defers a visible trailing background refresh when the page becomes hidden', async () => {
    const stale = deferred<DaemonSessionListPage>();
    legacy
      .mockResolvedValueOnce(page('cached'))
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce(page('visible'));
    const target = query('/work');
    await store.loadOnce(target, { fresh: true });
    await flushMicrotasks();
    const unsubscribe = store.subscribe(target, vi.fn());

    store.invalidateWorkspace('/work', { background: true });
    expect(legacy).toHaveBeenCalledTimes(2);
    store.invalidateWorkspace('/work', { background: true });
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    stale.resolve(page('stale'));
    await flushMicrotasks();

    expect(legacy).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot(target)).toMatchObject({
      page: page('cached'),
      loading: false,
      stale: true,
    });

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();

    expect(legacy).toHaveBeenCalledTimes(3);
    expect(store.getSnapshot(target).page).toEqual(page('visible'));
    unsubscribe();
  });

  // 【補足】最後の購読者が去った後は、予約されていた末尾のバックグラウンド再取得を捨てる
  // （誰も見ていないのに取得しない）こと、再購読したときに改めて取得することを確認する。
  it('drops a trailing background refresh after the last subscriber leaves', async () => {
    const stale = deferred<DaemonSessionListPage>();
    legacy
      .mockResolvedValueOnce(page('cached'))
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce(page('resubscribed'));
    const target = query('/work');
    await store.loadOnce(target, { fresh: true });
    await flushMicrotasks();
    const unsubscribe = store.subscribe(target, vi.fn());

    store.invalidateWorkspace('/work', { background: true });
    expect(legacy).toHaveBeenCalledTimes(2);
    store.invalidateWorkspace('/work', { background: true });
    unsubscribe();
    stale.resolve(page('stale'));
    await flushMicrotasks();

    expect(legacy).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot(target)).toMatchObject({
      page: page('cached'),
      loading: false,
      stale: true,
    });

    const unsubscribeAgain = store.subscribe(target, vi.fn());
    await flushMicrotasks();
    expect(legacy).toHaveBeenCalledTimes(3);
    expect(store.getSnapshot(target).page).toEqual(page('resubscribed'));
    unsubscribeAgain();
  });

  // 【補足】スナップショットのみの購読者のバックグラウンド作業が、非表示化でキューから外された場合
  // （loading も false に戻る）、表示復帰時に復元されて実行されることを確認する。
  it('restores snapshot-only background work removed from the visible queue', async () => {
    legacy.mockResolvedValueOnce(page('cached'));
    const target = query('/work');
    await store.loadOnce(target, { fresh: true });
    await flushMicrotasks();

    const blocker = deferred<DaemonSessionListPage>();
    legacy
      .mockReturnValueOnce(blocker.promise)
      .mockResolvedValueOnce(page('visible'));
    const unsubscribeBlocker = store.subscribe(query('/blocker'), vi.fn(), {
      autoLoad: true,
    });
    const unsubscribeTarget = store.subscribe(target, vi.fn());
    store.invalidateWorkspace('/work', { background: true });
    expect(legacy).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot(target).loading).toBe(true);

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(store.getSnapshot(target).loading).toBe(false);
    blocker.resolve(page('blocker'));
    await flushMicrotasks();
    expect(legacy).toHaveBeenCalledTimes(2);

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(store.getSnapshot(target).loading).toBe(true);
    await flushMicrotasks();

    expect(legacy).toHaveBeenCalledTimes(3);
    expect(store.getSnapshot(target).page).toEqual(page('visible'));
    unsubscribeTarget();
    unsubscribeBlocker();
  });

  // 【補足】保持（retain）中のエントリが無効化された後、次に購読されたときに再取得されることを確認する。
  it('refreshes an invalidated retained entry on its next subscription', async () => {
    legacy
      .mockResolvedValueOnce(page('cached'))
      .mockResolvedValueOnce(page('refreshed'));
    const target = query('/work');
    await store.loadOnce(target, { fresh: true });
    await flushMicrotasks();

    store.invalidateWorkspace('/work');
    expect(store.getSnapshot(target).stale).toBe(true);
    expect(legacy).toHaveBeenCalledTimes(1);

    const unsubscribe = store.subscribe(target, vi.fn());
    await flushMicrotasks();

    expect(legacy).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot(target).page).toEqual(page('refreshed'));
    unsubscribe();
  });

  // 【補足】購読者のいなくなったスナップショットは 30 秒（SESSION_CATALOG_RETENTION_MS）保持され、
  // その後メモリから解放されることを境界値で確認する。短時間の画面切り替えでの再取得を避けるための保持。
  it('retains an unused snapshot for thirty seconds and then releases it', async () => {
    legacy.mockResolvedValue(page('retained'));
    const target = query('/work');
    const unsubscribe = store.subscribe(target, vi.fn(), { autoLoad: true });
    await flushMicrotasks();
    unsubscribe();

    await vi.advanceTimersByTimeAsync(29_999);
    expect(store.getSnapshot(target).page).toEqual(page('retained'));
    await vi.advanceTimersByTimeAsync(1);
    expect(store.getSnapshot(target).page).toBeUndefined();
  });

  // 【補足】getSnapshot() で読んだだけ（取得をコミットしていない）で作られたエントリも保持期間後に解放され、
  // その後の購読で無効化済みとして勝手に取得されないことを確認する（メモリリーク防止）。
  it('releases entries created by an uncommitted snapshot read', async () => {
    const target = query('/work');
    store.getSnapshot(target);
    store.invalidateWorkspace('/work');

    await vi.advanceTimersByTimeAsync(SESSION_CATALOG_RETENTION_MS);
    const unsubscribe = store.subscribe(target, vi.fn());

    expect(legacy).not.toHaveBeenCalled();
    unsubscribe();
  });
});

// 【補足】live-state のセッション単位スナップショット（#9487 関連）の検証。
// 一覧ページとは独立して「どのセッションが実行中か」を保持し、
// subscribeLiveSessions（内容が変わったときだけ通知）と
// subscribeLiveSessionObservations（ポーリング応答が届くたびに通知）の 2 種類の購読を提供する。
describe('SessionCatalogStore live-session snapshots (#9487)', () => {
  let store: SessionCatalogStore;

  // 【補足】live-state の 1 行を作るヘルパー（実行中フラグだけ変えられる）。
  function live(sessionId: string, hasActivePrompt: boolean) {
    return {
      sessionId,
      clientCount: 1,
      hasActivePrompt,
      isWaitingForPermission: false,
      isWaitingForUserQuestion: false,
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    const client = {
      listWorkspaceSessionsPage: vi.fn(),
      workspaceByCwd: vi.fn(() => ({
        listWorkspaceSessionsPage: vi.fn(),
      })),
    } as unknown as DaemonClient;
    store = new SessionCatalogStore(client);
  });

  afterEach(() => {
    store.dispose();
    vi.useRealTimers();
  });

  // 【補足】セッションが実行中のまま、バックグラウンドターン（backgroundTurn: 自動実行中のエージェント等）が
  // 別のものに切り替わった場合も変更として通知され、実行終了でクリアされることを確認する。
  it('publishes background execution changes while the session remains busy', () => {
    const first = {
      turnId: 'auto-1',
      taskId: 'task-1',
      kind: 'agent' as const,
      startedAt: 100,
    };
    store.applyLiveState('/work', [
      { ...live('session', true), backgroundTurn: first },
    ]);
    const observer = vi.fn();
    const unsubscribe = store.subscribeLiveSessionObservations(
      '/work',
      observer,
    );
    const second = {
      ...first,
      turnId: 'auto-2',
      taskId: 'task-2',
      startedAt: 200,
    };
    store.applyLiveState('/work', [
      { ...live('session', true), backgroundTurn: second },
    ]);
    expect(store.getLiveSession('/work', 'session')?.backgroundTurn).toEqual(
      second,
    );
    expect(observer).toHaveBeenCalled();
    store.applyLiveState('/work', [live('session', false)]);
    expect(
      store.getLiveSession('/work', 'session')?.backgroundTurn,
    ).toBeUndefined();
    unsubscribe();
  });

  // 【補足】ライブセッションの検索は、一覧ページが読み込まれているかどうかに関係なく
  // live-state の応答だけで答えられることを確認する。
  it('answers per-session lookups independently of any loaded page', () => {
    expect(store.hasLiveSessions('/work')).toBe(false);
    expect(store.getLiveSession('/work', 'off-page')).toBeUndefined();

    // One live-state response is enough: no catalog page was ever loaded,
    // yet a session that no page contains resolves from the snapshot.
    //
    // 日本語
    // live-state の応答 1 回で十分。一覧ページは一度も読み込まれていないが、
    // どのページにも含まれないセッションもスナップショットから解決できる。
    store.applyLiveState('/work', [live('off-page', true)]);

    expect(store.hasLiveSessions('/work')).toBe(true);
    expect(store.getLiveSession('/work', 'off-page')?.hasActivePrompt).toBe(
      true,
    );
    expect(store.getLiveSession('/work', 'unknown')).toBeUndefined();
  });

  // 【補足】内容が変わったときの通知（listener）と、新しい観測が届いたときの通知（observationListener）が
  // 区別されることを確認する。同一内容のポーリングでは前者は鳴らず、後者だけが鳴る。購読解除後はどちらも鳴らない。
  it('separates content changes from fresh live-state observations', () => {
    const listener = vi.fn();
    const observationListener = vi.fn();
    const unsubscribe = store.subscribeLiveSessions('/work', listener);
    const unsubscribeObservations = store.subscribeLiveSessionObservations(
      '/work',
      observationListener,
    );

    store.applyLiveState('/work', [live('s1', true)]);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(observationListener).toHaveBeenCalledTimes(1);

    // Identical polls do not churn content readers, but still advance the
    // freshness signal used by session ownership handoffs.
    //
    // 日本語
    // 同一内容のポーリングでは内容の読み手を無駄に再描画させないが、
    // セッション所有権の引き継ぎで使う「鮮度」のシグナルは進める。
    store.applyLiveState('/work', [live('s1', true)]);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(observationListener).toHaveBeenCalledTimes(2);

    store.applyLiveState('/work', [live('s1', false)]);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(observationListener).toHaveBeenCalledTimes(3);

    unsubscribe();
    unsubscribeObservations();
    store.applyLiveState('/work', [live('s1', true)]);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(observationListener).toHaveBeenCalledTimes(3);
  });

  // 【補足】メインのプロンプトが idle のままでも、バックグラウンドタスクの実行状態が変われば
  // 内容の変更として通知されることを確認する（サイドバーの「作業中」表示に影響するため）。
  it('publishes background activity changes while the main prompt remains idle', () => {
    store.applyLiveState('/work', [
      { ...live('s1', false), hasRunningBackgroundTasks: true },
    ]);
    const listener = vi.fn();
    const unsubscribe = store.subscribeLiveSessions('/work', listener);
    store.applyLiveState('/work', [
      { ...live('s1', false), hasRunningBackgroundTasks: false },
    ]);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getLiveSession('/work', 's1')).toMatchObject({
      hasActivePrompt: false,
      hasRunningBackgroundTasks: false,
    });
    unsubscribe();
  });

  // 【補足】最後の retain が解放されたら、ライブスナップショットを破棄して購読者に通知することを確認する。
  // 破棄はマイクロタスク 1 つ分遅延される（同一 tick 内の引き継ぎに備えるため）。
  it('drops the snapshot when the last live-state retainer releases', async () => {
    const release = store.retainWorkspaceLiveState('/work');
    store.applyLiveState('/work', [live('s1', true)]);
    const listener = vi.fn();
    const unsubscribe = store.subscribeLiveSessions('/work', listener);

    release();

    expect(store.hasLiveSessions('/work')).toBe(true);
    await Promise.resolve();
    expect(store.hasLiveSessions('/work')).toBe(false);
    expect(store.getLiveSession('/work', 's1')).toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  // 【補足】同じ tick 内で retain の所有者が入れ替わった（解放→即再取得）場合は、
  // スナップショットを破棄せず通知もしないことを確認する（React の再マウントなどで表示がちらつかないように）。
  it('keeps the snapshot during a same-tick live-state owner handoff', async () => {
    const releaseFirst = store.retainWorkspaceLiveState('/work');
    store.applyLiveState('/work', [live('s1', true)]);
    const listener = vi.fn();
    const unsubscribe = store.subscribeLiveSessions('/work', listener);

    releaseFirst();
    const releaseSecond = store.retainWorkspaceLiveState('/work');
    await Promise.resolve();

    expect(store.getLiveSession('/work', 's1')).toEqual(live('s1', true));
    expect(listener).not.toHaveBeenCalled();

    releaseSecond();
    await Promise.resolve();
    unsubscribe();
  });
});
