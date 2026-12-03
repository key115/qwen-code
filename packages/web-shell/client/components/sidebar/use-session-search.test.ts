/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import React, { act } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DaemonClient,
  DaemonHttpError,
  type DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  useSessionSearch,
  type SessionSearchOptions,
} from './use-session-search';

// 【補足】このファイルの役割: use-session-search.ts（セッション検索ダイアログ SessionSearchDialog.tsx 用の
// useSessionSearch フック）のテスト。フックは次の 3 つを組み合わせて検索結果を作る:
// 1. 各ワークスペースのセッション一覧 API（listWorkspaceSessionsPage。検索語があれば全ページを辿る）
// 2. スタンドアロンセッション一覧 API（listStandaloneSessionsPage。includeStandalone のとき）
// 3. 会話本文の検索 API（searchWorkspaceSessions。検索語が 2 文字以上のとき）
// テストでは、正しい API ルートを使うか、信頼されていないワークスペースを読まないか、古い検索結果を捨てるか、
// 一部失敗・未対応デーモンでどう劣化するか、を確認する。入力のデバウンス（300ms）があるので偽タイマーを使う。
//
// 【補足】React に「act() の中でテストしている環境だ」と知らせるグローバルフラグ。これが無いと
// act 関連の警告が出る（test/setup.ts でも同じ設定をしている）。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】DaemonClient のうち、フックが使うメソッドだけを vi.fn() で用意したモック client。
// `vi.fn<DaemonClient['x']>()` で本物のメソッドと同じ型のモックにしている。
// workspaceByCwd(cwd) 経由の呼び出しも、cwd を第 1 引数にして同じ listWorkspaceSessionsPage モックへ流し、
// どのワークスペースに対して呼ばれたかを mock.calls から検証できるようにしている。
const listWorkspaceSessionsPage =
  vi.fn<DaemonClient['listWorkspaceSessionsPage']>();
const listStandaloneSessionsPage =
  vi.fn<DaemonClient['listStandaloneSessionsPage']>();
const searchWorkspaceSessions =
  vi.fn<DaemonClient['searchWorkspaceSessions']>();
const client = {
  listWorkspaceSessionsPage,
  workspaceByCwd: (cwd: string) => ({
    listWorkspaceSessionsPage: (
      options: Parameters<DaemonClient['listWorkspaceSessionsPage']>[1],
    ) => listWorkspaceSessionsPage(cwd, options),
  }),
  listStandaloneSessionsPage,
  searchWorkspaceSessions,
} as unknown as DaemonClient;
let root: Root;
let container: HTMLDivElement;
let result: ReturnType<typeof useSessionSearch>;
// 【補足】テスト用セッションを作るヘルパー。表示名は既定で 'Needle session'（検索語 'needle' にタイトル一致する）。
const session = (
  sessionId: string,
  workspaceCwd = '/a',
): DaemonSessionSummary => ({
  sessionId,
  workspaceCwd,
  displayName: 'Needle session',
});
// 【補足】フックの既定オプション。ワークスペースは '/a'（プライマリ）・'/b'・信頼されていない '/untrusted' の 3 つ。
// qualified=true は「ワークスペース単位のルート（/workspaces/:cwd/...）に対応した新しいデーモン」を意味する。
const defaults: SessionSearchOptions = {
  client,
  workspaces: [
    { cwd: '/a' },
    { cwd: '/b' },
    { cwd: '/untrusted', trusted: false },
  ],
  primaryWorkspaceCwd: '/a',
  initialSessions: [],
  includeStandalone: false,
  organizationEnabled: true,
  qualified: true,
  catalogKey: '',
  query: '',
};

// 【補足】フックを呼んで戻り値を result に書き出すだけの検査用コンポーネント。
function Host(props: SessionSearchOptions) {
  result = useSessionSearch(props);
  return null;
}
// 【補足】既定オプションに上書きを加えて描画（再描画）する。
async function render(overrides: Partial<SessionSearchOptions> = {}) {
  await act(async () =>
    root.render(React.createElement(Host, { ...defaults, ...overrides })),
  );
}
// 【補足】偽タイマーを進める（既定 300ms = デバウンス時間ちょうど）。Async 版なので、進めた間に
// 解決される Promise のコールバックも実行される。
async function advance(ms = 300) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}
// 【補足】各テスト前にモックを初期化（mockReset）し、既定ではすべての API が空の結果を返すようにする。
beforeEach(() => {
  vi.useFakeTimers();
  listWorkspaceSessionsPage.mockReset().mockResolvedValue({ sessions: [] });
  listStandaloneSessionsPage.mockReset().mockResolvedValue({ sessions: [] });
  searchWorkspaceSessions.mockReset().mockResolvedValue({ results: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('useSessionSearch', () => {
  // 【補足】本物の DaemonClient に偽の fetch を渡し、実際にどの URL パスへリクエストしたかを記録する。
  // qualified=true なら新しいルート（/workspaces/<cwd>/sessions）で信頼済みの全ワークスペースへ、
  // false（古いデーモン）ならレガシールート（/workspace/<cwd>/sessions）でプライマリだけへ問い合わせる。
  it.each([true, false])(
    'uses the SDK route for qualified=%s',
    async (qualified) => {
      const requests: string[] = [];
      const actualClient = new DaemonClient({
        baseUrl: 'http://127.0.0.1:4170',
        fetch: async (input) => {
          requests.push(new URL(String(input)).pathname);
          return new Response(JSON.stringify({ sessions: [] }), {
            headers: { 'Content-Type': 'application/json' },
          });
        },
      });
      await render({ client: actualClient, qualified });
      await advance();
      expect(requests).toEqual(
        qualified
          ? ['/workspaces/%2Fa/sessions', '/workspaces/%2Fb/sessions']
          : ['/workspace/%2Fa/sessions'],
      );
      expect(result.failed).toBe(false);
    },
  );

  // 【補足】新しいルートが 503 で失敗しても、レガシールートへ勝手に切り替えて再試行しない。
  // 失敗は failed=true として表示し、読み込み中表示は終わらせる。
  it('does not fall back to a legacy route when a qualified workspace fails', async () => {
    const requests: string[] = [];
    const actualClient = new DaemonClient({
      baseUrl: 'http://127.0.0.1:4170',
      fetch: async (input) => {
        requests.push(new URL(String(input)).pathname);
        return new Response(
          JSON.stringify({ error: 'Workspace unavailable' }),
          {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          },
        );
      },
    });
    await render({ client: actualClient, workspaces: [{ cwd: '/a' }] });
    await advance();
    expect(requests).toEqual(['/workspaces/%2Fa/sessions']);
    expect(result.failed).toBe(true);
    expect(result.loading).toBe(false);
  });

  // 【補足】検索語 'old' の 1 ページ目の応答を保留しておき、検索語を 'new' に変えた後で
  // 「次ページあり（nextCursor）」として解決する。古い検索のページ送り（2 ページ目の要求）が
  // 続かないこと（cursor 付きの呼び出しが無いこと）、古い結果が表示されないことを確認する。
  it('stops old workspace and standalone pagination when the query changes', async () => {
    let resolveWorkspace: (page: {
      sessions: [];
      nextCursor: string;
    }) => void = () => {};
    let resolveStandalone: (page: {
      sessions: [];
      nextCursor: string;
    }) => void = () => {};
    listWorkspaceSessionsPage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveWorkspace = resolve;
        }),
    );
    listStandaloneSessionsPage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStandalone = resolve;
        }),
    );
    const options = { workspaces: [{ cwd: '/a' }], includeStandalone: true };
    await render({ ...options, query: 'old' });
    await advance();
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(1);
    expect(listStandaloneSessionsPage).toHaveBeenCalledTimes(1);
    await render({ ...options, query: 'new' });
    await advance();
    await act(async () => {
      resolveWorkspace({ sessions: [], nextCursor: 'old-page-2' });
      resolveStandalone({ sessions: [], nextCursor: 'old-page-2' });
    });
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);
    expect(listStandaloneSessionsPage).toHaveBeenCalledTimes(2);
    expect(
      listWorkspaceSessionsPage.mock.calls.map(([, page]) => page?.cursor),
    ).toEqual([undefined, undefined]);
    expect(
      listStandaloneSessionsPage.mock.calls.map(([page]) => page?.cursor),
    ).toEqual([undefined, undefined]);
    expect(result.entries).toEqual([]);
    expect(result.loading).toBe(false);
  });

  // 【補足】別ワークスペースに同じ sessionId（'same'）があっても、ワークスペースごとに別の結果として残す。
  // また trusted: false の '/untrusted' には一切問い合わせない（信頼されていないフォルダのデータを読まない）。
  it('keeps duplicate IDs qualified and never reads untrusted workspaces', async () => {
    listWorkspaceSessionsPage.mockImplementation(async (cwd) => ({
      sessions: [session('same', cwd)],
    }));
    await render();
    await advance();
    expect(result.entries.map((entry) => entry.workspaceCwd)).toEqual([
      '/a',
      '/b',
    ]);
    expect(listWorkspaceSessionsPage.mock.calls.map(([cwd]) => cwd)).toEqual([
      '/a',
      '/b',
    ]);
    expect(result.loading).toBe(false);
  });

  // 【補足】検索語があるときは、タイトル一致を漏らさないよう nextCursor を辿って全ページを取得する。
  // 2 ページ目にあるピン留めセッション 'older' もヒットする。299ms 時点ではまだ呼ばれない（デバウンス）こと、
  // 2 ページ目の要求が整理済みビュー・全グループ・アクティブのみの条件で送られることも確認する。
  it('walks all pages for title queries, including pinned results', async () => {
    listWorkspaceSessionsPage.mockImplementation(async (cwd, options) => ({
      sessions:
        cwd === '/b'
          ? []
          : options?.cursor
            ? [{ ...session('older'), isPinned: true }]
            : [{ ...session('recent'), displayName: 'Other' }],
      ...(cwd === '/a' && !options?.cursor ? { nextCursor: 'next' } : {}),
    }));
    await render({ query: 'needle' });
    await advance(299);
    expect(listWorkspaceSessionsPage).not.toHaveBeenCalled();
    await advance(1);
    expect(result.entries.map((entry) => entry.session.sessionId)).toEqual([
      'older',
    ]);
    expect(listWorkspaceSessionsPage).toHaveBeenCalledWith(
      '/a',
      expect.objectContaining({
        cursor: 'next',
        view: 'organized',
        group: 'all',
        archiveState: 'active',
      }),
    );
  });

  // 【補足】本文検索 API が無い古いデーモン（404 / 501 が返る）では、エラー扱いにせず
  // ローカル（タイトル等）の検索結果だけで動作する（failed=false）。
  it.each([404, 501])(
    'degrades an unsupported content-search route (%s) to local-only',
    async (status) => {
      searchWorkspaceSessions.mockRejectedValue(
        new DaemonHttpError(status, undefined, `${status} not found`),
      );
      await render({
        query: 'needle',
        initialSessions: [session('local')],
      });
      await advance();
      expect(result.failed).toBe(false);
      expect(result.entries.map((entry) => entry.session.sessionId)).toEqual([
        'local',
      ]);
    },
  );

  // 【補足】503 など「API はあるが失敗した」場合は、一部失敗として failed=true を立てる。
  it('keeps real content-search failures as partial failures', async () => {
    searchWorkspaceSessions.mockRejectedValue(
      new DaemonHttpError(503, undefined, 'unavailable'),
    );
    await render({ query: 'needle' });
    await advance();
    expect(result.failed).toBe(true);
  });

  // 【補足】client が未設定（接続前など）の場合はどの API も呼ばない。処理されない Promise の reject
  // （unhandledRejection）も発生しないことを、Node.js の process イベントを監視して確認する。
  it('issues no daemon traffic without a client', async () => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', onRejection);
    try {
      await render({ client: undefined, query: '' });
      await advance();
      expect(listWorkspaceSessionsPage).not.toHaveBeenCalled();
      expect(listStandaloneSessionsPage).not.toHaveBeenCalled();
      expect(searchWorkspaceSessions).not.toHaveBeenCalled();
      await render({ client: undefined, query: 'ab' });
      await advance();
      expect(listWorkspaceSessionsPage).not.toHaveBeenCalled();
      expect(listStandaloneSessionsPage).not.toHaveBeenCalled();
      expect(searchWorkspaceSessions).not.toHaveBeenCalled();
      expect(result.loading).toBe(false);
      await new Promise((resolve) => process.nextTick(resolve));
      expect(rejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });

  // 【補足】'/b' の取得だけが失敗しても、成功した '/a' の結果と、'/b' の手元の初期データ（fallback）は表示し続ける。
  // retry() で再試行し、成功すれば failed が解除される。
  it('preserves successful and local results on partial failure and retries', async () => {
    listWorkspaceSessionsPage.mockImplementation(async (cwd) => {
      if (cwd === '/b') throw new Error('unavailable');
      return { sessions: [session('remote')] };
    });
    await render({ initialSessions: [session('fallback', '/b')] });
    await advance();
    expect(result.failed).toBe(true);
    expect(
      result.entries.map((entry) => entry.session.sessionId).sort(),
    ).toEqual(['fallback', 'remote']);
    listWorkspaceSessionsPage.mockResolvedValue({ sessions: [] });
    await act(async () => result.retry());
    await advance();
    expect(result.failed).toBe(false);
  });

  // 【補足】検索語が変わったら、古い検索の本文検索リクエストを AbortSignal で中断する
  // （モックの第 3 引数に渡された signal が aborted になる）。さらに古い応答が遅れて届いても結果に混ぜない。
  it('drops old query responses and aborts their content request', async () => {
    let resolveOld:
      | ((value: {
          results: { session: DaemonSessionSummary; snippet: string }[];
        }) => void)
      | undefined;
    searchWorkspaceSessions.mockImplementation((cwd, query) =>
      query === 'old' && cwd === '/a'
        ? new Promise((resolve) => {
            resolveOld = resolve;
          })
        : Promise.resolve({ results: [] }),
    );
    await render({ query: 'old' });
    await advance();
    const signal = searchWorkspaceSessions.mock.calls[0][2]?.signal;
    await render({ query: 'new' });
    expect(signal?.aborted).toBe(true);
    await advance();
    await act(async () =>
      resolveOld?.({
        results: [{ session: session('stale'), snippet: 'old' }],
      }),
    );
    expect(result.entries).toEqual([]);
    expect(result.loading).toBe(false);
  });

  // 【補足】catalogKey（カタログに含まれるセッション構成を表すキー）が変わったら、確定済みの本文ヒットを
  // 即座に破棄し（flushSync で同期的に再描画して確認）、本文検索を自動的にやり直す。
  it('drops settled content hits when catalog membership changes', async () => {
    searchWorkspaceSessions.mockImplementation(async (cwd) => ({
      results:
        cwd === '/a' ? [{ session: session('ghost'), snippet: 'needle' }] : [],
    }));
    await render({ query: 'needle', catalogKey: '0:ghost' });
    await advance();
    expect(result.entries.map((entry) => entry.session.sessionId)).toEqual([
      'ghost',
    ]);
    const callsBefore = searchWorkspaceSessions.mock.calls.length;
    searchWorkspaceSessions.mockImplementation(async (cwd) => ({
      results:
        cwd === '/a' ? [{ session: session('kept'), snippet: 'needle' }] : [],
    }));
    flushSync(() =>
      root.render(
        React.createElement(Host, {
          ...defaults,
          query: 'needle',
          catalogKey: '1:',
        }),
      ),
    );
    expect(result.entries).toEqual([]);
    await advance();
    // The catalog change must re-issue the content search, not merely blank
    // the list until the user retypes.
    // カタログの変化では本文検索を再発行しなければならない。ユーザーが入力し直すまで一覧を空にするだけではいけない。
    // （'/a' と '/b' の 2 ワークスペース分なので呼び出しが 2 回増える）
    expect(searchWorkspaceSessions.mock.calls).toHaveLength(callsBefore + 2);
    expect(result.entries.map((entry) => entry.session.sessionId)).toEqual([
      'kept',
    ]);
  });

  // 【補足】本文ヒットしたセッションについて、より新しいカタログ情報（ここでは改名とアーカイブ）が届いたら
  // カタログ側を優先する。アーカイブ済みになったので結果から消える。
  it('lets a fresh catalog snapshot win over a settled content hit', async () => {
    searchWorkspaceSessions.mockImplementation(async (cwd) => ({
      results:
        cwd === '/a' ? [{ session: session('ghost'), snippet: 'needle' }] : [],
    }));
    await render({
      query: 'needle',
      catalogKey: '0:ghost',
      // The catalog title does not match the query, so only the content hit
      // can surface this row.
      // カタログ上のタイトルは検索語に一致しないので、この行が表示されるのは本文ヒットによる場合だけ。
      initialSessions: [{ ...session('ghost'), displayName: 'Elsewhere' }],
    });
    await advance();
    expect(result.entries.map((entry) => entry.session.sessionId)).toEqual([
      'ghost',
    ]);
    expect(result.entries[0].snippet).toBe('needle');
    await render({
      query: 'needle',
      catalogKey: '0:ghost',
      initialSessions: [
        {
          ...session('ghost'),
          displayName: 'Renamed and archived',
          isArchived: true,
        },
      ],
    });
    expect(result.entries).toEqual([]);
  });

  // 【補足】スタンドアロンセッション（ワークスペースに属さない）も結果に含まれ、workspaceCwd は undefined になる。
  // ソースフィルタ 'default' ではチャネル由来は除外し、Qwen Live のタスクは含める。
  it('includes standalone results without a workspace route and respects source scope', async () => {
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [
        {
          ...session('standalone'),
          sourceType: 'standalone',
          context: { kind: 'standalone' },
        },
      ],
    });
    listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [
        { ...session('channel'), sourceType: 'channel' },
        { ...session('live'), sourceType: 'qwen-live' },
      ],
    });
    await render({
      includeStandalone: true,
      source: 'default',
      query: 'needle',
    });
    await advance();
    expect(
      result.entries.some((entry) => entry.session.sessionId === 'channel'),
    ).toBe(false);
    const standalone = result.entries.find(
      (entry) => entry.session.sessionId === 'standalone',
    );
    expect(standalone).toBeDefined();
    expect(standalone?.workspaceCwd).toBeUndefined();
    expect(
      result.entries.some((entry) => entry.session.sessionId === 'live'),
    ).toBe(true);
  });

  // 【補足】API を持たない古いデーモン（空オブジェクトの client、qualified=false）では、プライマリワークスペース
  // '/a' の手元データだけを使い、'/b' のセッションは出さない。
  it('limits legacy daemons to the primary workspace and uses local fallback', async () => {
    await render({
      client: {} as DaemonClient,
      qualified: false,
      initialSessions: [session('local'), session('secondary', '/b')],
    });
    await advance();
    expect(result.entries.map((entry) => entry.session.sessionId)).toEqual([
      'local',
    ]);
    expect(result.loading).toBe(false);
  });

  // 【補足】本文だけでヒットした（タイトルは不一致の）セッションは、問い合わせたワークスペースに属する結果として残り、
  // アーカイブ済みのヒットは除外される。後半では '/a' を信頼されていない状態に変えると、
  // 再検索前に結果を一旦空にし、再検索後は '/b' の結果だけになることを確認する。
  it('keeps content-only hits in their requested workspace and excludes archived hits', async () => {
    searchWorkspaceSessions.mockImplementation(async (cwd) => ({
      results: [
        {
          session: { ...session('content', cwd), displayName: 'Other title' },
          snippet: 'needle in history',
        },
        {
          session: { ...session('archived', cwd), isArchived: true },
          snippet: 'needle',
        },
      ],
    }));
    await render({ query: 'needle', source: 'default' });
    await advance();
    expect(
      result.entries.map((entry) => [
        entry.session.sessionId,
        entry.workspaceCwd,
      ]),
    ).toEqual([
      ['content', '/a'],
      ['content', '/b'],
    ]);
    await render({
      query: 'needle',
      workspaces: [{ cwd: '/a', trusted: false }, { cwd: '/b' }],
      source: 'default',
    });
    expect(result.entries).toEqual([]);
    await advance();
    expect(result.entries.map((entry) => entry.workspaceCwd)).toEqual(['/b']);
  });
});
