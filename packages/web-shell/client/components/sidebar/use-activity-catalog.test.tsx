// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonClient, DaemonEvent } from '@qwen-code/sdk/daemon';
import type {
  SessionCatalogSnapshot,
  SessionCatalogQuery,
} from '../../session-catalog/session-catalog-store';
import {
  activityBatch,
  activityKey,
  activityPreview,
  useActivityCatalog,
} from './use-activity-catalog';

// 【補足】このファイルの役割: use-activity-catalog.ts（サイドバーの「アクティビティ」ビュー用のデータ取得・
// 操作フック）のテスト。
// - 'activity reads': 純粋関数 activityPreview（会話プレビュー文字列の抽出）と activityBatch（同時実行数制限）
// - 'activity controller': useActivityCatalog フック本体（ページ送り、ポーリング、再試行、アーカイブ後の遷移）
// セッション一覧の取得・キャッシュ層（session-catalog-hooks / session-catalog-store）は vi.mock で差し替え、
// フックが「どんなクエリを、どんなポーリング間隔で要求したか」を fixtures に記録して検証する。
//
// 【補足】モックとテストが共有する状態。vi.mock のファクトリはファイル先頭へ巻き上げ（hoist）られて
// import より先に実行されるため、ファクトリから参照する値は vi.hoisted() で同じく先に作っておく必要がある。
// - snapshots: 各クエリに返す取得結果（byCursor が無いとき）
// - queries / pollIntervals: フックが要求したクエリと、クエリごとのポーリング間隔（記録用）
// - byCursor: ページカーソル（'' = 1 ページ目）ごとに返す結果。ページ送りのテストで使う
// - patch / invalidate / reload: カタログストアの操作のスパイ
const fixtures = vi.hoisted(() => ({
  snapshots: [] as SessionCatalogSnapshot[],
  queries: [] as readonly SessionCatalogQuery[],
  pollIntervals: [] as Array<number | undefined>,
  byCursor: undefined as Map<string, SessionCatalogSnapshot> | undefined,
  patch: vi.fn(),
  invalidate: vi.fn(),
  reload: vi.fn().mockResolvedValue(undefined),
}));
// 【補足】useSessionCatalogQueries のモック。受け取ったクエリとポーリング設定を記録し、
// pollQueries が false を返すクエリはポーリング無し（undefined）として記録する。
// 戻り値は byCursor があればカーソルごとの結果、無ければ snapshots。
vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useSessionCatalogQueries: (
    _client: unknown,
    queries: readonly SessionCatalogQuery[],
    options?: {
      pollIntervalMs?: number;
      pollQueries?: (query: SessionCatalogQuery, index: number) => boolean;
    },
  ) => {
    fixtures.queries = queries;
    fixtures.pollIntervals = queries.map((query, index) =>
      options?.pollQueries?.(query, index) === false
        ? undefined
        : options?.pollIntervalMs,
    );
    return fixtures.byCursor
      ? queries.map(
          (query) => fixtures.byCursor!.get(query.options.cursor ?? '')!,
        )
      : fixtures.snapshots;
  },
}));
// 【補足】カタログストアのモック。loadOnce / refresh はどちらも reload スパイにまとめて、再取得回数を数える。
vi.mock('../../session-catalog/session-catalog-store', () => ({
  getSessionCatalogStore: () => ({
    patchSession: fixtures.patch,
    invalidateWorkspace: fixtures.invalidate,
    loadOnce: fixtures.reload,
    refresh: fixtures.reload,
  }),
}));

// 【補足】テキストを持つ session_update イベント（デーモンから流れてくる会話イベント）を作るヘルパー。
function event(sessionUpdate: string, text: string): DaemonEvent {
  return {
    v: 1,
    type: 'session_update',
    data: { update: { sessionUpdate, content: { type: 'text', text } } },
  };
}

// 【補足】フックを使わない純粋関数のテスト。
describe('activity reads', () => {
  // 【補足】プレビューには最後のエージェント応答テキストだけを出す。ユーザー入力・思考過程（thought）・
  // ツール呼び出しの JSON はプレビューに漏らさない（プライバシーと見た目のため）。
  // 2 つ目の expect: 絵文字（サロゲートペア）でも文字を壊さず、コードポイント単位で 600 文字に切り詰める。
  // 3 つ目の expect: 応答テキストが無ければ undefined。
  it('extracts assistant text without exposing analysis, tool JSON or user input', () => {
    expect(
      activityPreview([
        event('agent_message_chunk', 'Old reply'),
        event('user_message_chunk', 'Secret user prompt'),
        event('agent_thought_chunk', 'Private analysis'),
        event('tool_call', '{"raw":"tool"}'),
        event('agent_message_chunk', 'Final '),
        event('agent_message_chunk', 'reply'),
      ]),
    ).toBe('Final reply');
    expect([
      ...activityPreview([event('agent_message_chunk', '😀'.repeat(700))])!,
    ]).toHaveLength(600);
    expect(
      activityPreview([event('agent_thought_chunk', 'thinking')]),
    ).toBeUndefined();
  });

  // 【補足】19 件を処理しても同時実行数のピークが 8 を超えないこと、1 件が失敗しても残りは処理され、
  // 全件の結果（成功 18 件 + 失敗 1 件）が返ることを確認する。active/peak で同時実行数を計測している。
  it('bounds bulk work and continues after individual failures', async () => {
    let active = 0;
    let peak = 0;
    const results = await activityBatch(
      Array.from({ length: 19 }, (_, i) => i),
      async (value) => {
        peak = Math.max(peak, ++active);
        await Promise.resolve();
        active--;
        if (value === 3) throw new Error('unavailable');
        return value;
      },
    );
    expect(peak).toBe(8);
    expect(results).toHaveLength(19);
    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(18);
  });
});

// 【補足】useActivityCatalog フック本体のテスト。client は workspaceByCwd() でワークスペース API を返す
// 最小限のモック（`as unknown as DaemonClient` で型を合わせている）。open / liveStateEnabled / currentKey は
// let 変数で、値を変えてから render() し直すことで props の変化を再現する。
describe('activity controller', () => {
  let root: Root;
  let container: HTMLDivElement;
  let controller: ReturnType<typeof useActivityCatalog>;
  const stamp = '2026-10-31T03:00:00.000Z';
  const organizationWrite = vi.fn();
  const archived = vi.fn();
  const onArchivedCurrent = vi.fn();
  let currentKey: string | undefined;
  let open = true;
  let liveStateEnabled = true;
  const client = {
    workspaceByCwd: vi.fn(() => ({
      updateSessionOrganization: organizationWrite,
      archiveSessionsData: archived,
      unarchiveSessionsData: vi.fn(),
      getSessionTranscriptPage: vi.fn().mockResolvedValue({ events: [] }),
    })),
  } as unknown as DaemonClient;
  // 【補足】フックを呼んで戻り値を controller に書き出すだけの検査用コンポーネント。
  function Harness() {
    controller = useActivityCatalog({
      client,
      workspaceCwds: ['/work'],
      enabled: true,
      open,
      liveStateEnabled,
      currentKey,
      onArchivedCurrent,
    });
    return null;
  }
  const render = async () => {
    await act(async () => {
      root.render(<Harness />);
    });
  };
  // 【補足】既定状態: '/work' に 'one' という 1 セッションだけがあり、それが現在開いている会話。
  // document.hasFocus を true に固定しているのは、ウィンドウのフォーカス状態に依存する処理を安定させるため【推測】
  // （ただし現在の use-activity-catalog.ts と session-catalog 配下は hasFocus を直接参照していない）。
  beforeEach(() => {
    vi.clearAllMocks();
    fixtures.reload.mockResolvedValue(undefined);
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    fixtures.snapshots = [
      {
        loading: false,
        stale: false,
        page: {
          sessions: [
            { sessionId: 'one', workspaceCwd: '/work', updatedAt: stamp },
          ],
        },
      },
    ];
    currentKey = activityKey('/work', 'one');
    open = true;
    liveStateEnabled = true;
    fixtures.byCursor = undefined;
    fixtures.pollIntervals = [];
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });
  // 【補足】初回表示やプレビュー読み込みだけでは、セッションの整理情報（既読状態など）をサーバーにもストアにも
  // 書き込まないこと。閲覧しただけで状態が変わる副作用を防ぐ。
  it('does not write read state when hydrating or previewing the current conversation', async () => {
    await render();
    await controller.loadPreview(controller.entries[0]!);
    expect(organizationWrite).not.toHaveBeenCalled();
    expect(fixtures.patch).not.toHaveBeenCalled();
    expect(controller.entries[0]).toEqual({
      key: activityKey('/work', 'one'),
      session: { sessionId: 'one', workspaceCwd: '/work', updatedAt: stamp },
    });
  });
  // 【補足】ページ送り（nextCursor を辿る追加ページ）の管理。
  // 1. 1 ページ目の nextCursor が 'a' なら、クエリは [1 ページ目, 'a'] になる。
  // 2. 1 ページ目が更新されて nextCursor が 'b' に変わったら、古い 'a' の連鎖は捨てて [1 ページ目, 'b'] にする。
  // 3. ビューを閉じたら（open=false）追加ページは解放され、1 ページ目のクエリだけが残る。
  it('replaces obsolete cursor chains and releases extra pages on close', async () => {
    fixtures.byCursor = new Map([
      [
        '',
        {
          loading: false,
          stale: false,
          page: { sessions: [], nextCursor: 'a' },
        },
      ],
      ['a', { loading: false, stale: false, page: { sessions: [] } }],
      ['b', { loading: false, stale: false, page: { sessions: [] } }],
    ]);
    await render();
    expect(fixtures.queries.map((query) => query.options.cursor)).toEqual([
      undefined,
      'a',
    ]);
    fixtures.byCursor.set('', {
      loading: false,
      stale: false,
      page: { sessions: [], nextCursor: 'b' },
    });
    await render();
    expect(fixtures.queries.map((query) => query.options.cursor)).toEqual([
      undefined,
      'b',
    ]);
    open = false;
    await render();
    expect(fixtures.queries).toHaveLength(1);
  });
  // 【補足】ライブ状態の push が使えない（liveStateEnabled=false）とき、1 ページ目だけ 30 秒間隔でポーリングし、
  // 正常に取得済みの過去ページはポーリングしない（負荷を抑えるため）。
  it('polls root queries without polling healthy historical pages', async () => {
    liveStateEnabled = false;
    fixtures.byCursor = new Map([
      [
        '',
        {
          loading: false,
          stale: false,
          page: { sessions: [], nextCursor: 'a' },
        },
      ],
      ['a', { loading: false, stale: false, page: { sessions: [] } }],
    ]);
    await render();
    expect(fixtures.pollIntervals).toEqual([30_000, undefined]);
  });

  // 【補足】it.each は同じテストを引数を変えて繰り返す（JUnit の @ParameterizedTest 相当）。%s に値が入る。
  // 追加ページ 'b' がエラー / 切り詰め（truncated）/ ライブマージ失敗のいずれかの状態なら、retry() で
  // 1 ページ目に加えてその失敗ページも対話的（interactive: true）に即再取得されることを確認する。
  it.each(['error', 'truncated', 'liveMergeFailed'] as const)(
    'retries a failed extra cursor page immediately: %s',
    async (failure) => {
      const failedPage: SessionCatalogSnapshot =
        failure === 'error'
          ? {
              loading: false,
              stale: true,
              error: new Error('offline'),
            }
          : {
              loading: false,
              stale: true,
              page: {
                sessions: [],
                ...(failure === 'truncated'
                  ? { truncated: true }
                  : { liveMergeFailed: true }),
              },
            };
      fixtures.byCursor = new Map([
        [
          '',
          {
            loading: false,
            stale: false,
            page: { sessions: [], nextCursor: 'a' },
          },
        ],
        [
          'a',
          {
            loading: false,
            stale: false,
            page: { sessions: [], nextCursor: 'b' },
          },
        ],
        ['b', failedPage],
      ]);
      await render();
      const failedQuery = fixtures.queries.find(
        (query) => query.options.cursor === 'b',
      );
      expect(failedQuery).toBeDefined();
      await act(async () => controller.retry());
      expect(fixtures.reload).toHaveBeenCalledTimes(2);
      expect(fixtures.reload).toHaveBeenCalledWith(failedQuery, {
        interactive: true,
      });
    },
  );

  // 【補足】1 ページ目の取得が失敗していると unavailable=true になり、retry() で再取得される。
  // 再試行がセッションの整理情報の書き込みを伴わないことも確認する。
  it('retries unavailable catalogs without writing session organization', async () => {
    fixtures.snapshots[0] = {
      ...fixtures.snapshots[0]!,
      error: new Error('offline'),
    };
    await render();
    expect(controller.unavailable).toBe(true);
    await act(async () => controller.retry());
    expect(fixtures.reload).toHaveBeenCalledWith(fixtures.queries[0], {
      interactive: true,
    });
    expect(organizationWrite).not.toHaveBeenCalled();
  });
  // 【補足】アーカイブ API の応答を complete() で手動解決できる Promise にしておき、
  // 応答待ちの間にユーザーが別の会話へ移動したケースを再現する。遅れてアーカイブが完了しても、
  // 今見ている別の会話から勝手に移動させない（onArchivedCurrent を呼ばない）。
  it('does not navigate away from a different conversation when an archive finishes late', async () => {
    let complete!: (value: {
      archived: string[];
      alreadyArchived: string[];
      errors: never[];
      notFound: never[];
    }) => void;
    archived.mockReturnValue(
      new Promise((resolve) => {
        complete = resolve;
      }),
    );
    await render();
    let operation!: ReturnType<typeof controller.archive>;
    await act(async () => {
      operation = controller.archive(controller.entries);
    });
    currentKey = activityKey('/work', 'different');
    await render();
    await act(async () => {
      complete({
        archived: ['one'],
        alreadyArchived: [],
        errors: [],
        notFound: [],
      });
      await operation;
    });
    expect(onArchivedCurrent).not.toHaveBeenCalled();
    expect(client.workspaceByCwd).toHaveBeenCalledWith('/work');
  });
  // 【補足】アーカイブ応答より先にデーモンが現在の会話の紐づけを解除した（currentKey が undefined になった）場合は、
  // アーカイブした会話から離れるよう onArchivedCurrent が 1 回呼ばれる。
  it('leaves the archived conversation after the daemon clears its attachment before replying', async () => {
    let complete!: (value: {
      archived: string[];
      alreadyArchived: string[];
      errors: never[];
      notFound: never[];
    }) => void;
    archived.mockReturnValue(
      new Promise((resolve) => {
        complete = resolve;
      }),
    );
    await render();
    let operation!: ReturnType<typeof controller.archive>;
    await act(async () => {
      operation = controller.archive(controller.entries);
    });
    currentKey = undefined;
    await render();
    await act(async () => {
      complete({
        archived: ['one'],
        alreadyArchived: [],
        errors: [],
        notFound: [],
      });
      await operation;
    });
    expect(onArchivedCurrent).toHaveBeenCalledOnce();
  });
});
