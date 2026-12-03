// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import {
  RecentSessions,
  sortRecentSessions,
  type RecentSessionEntry,
} from './RecentSessions';

// 【補足】このファイルの役割: RecentSessions.tsx（サイドバーの「最近のセッション」セクション）のテスト。
// このコンポーネントは信頼済みワークスペースごとのセッション一覧とスタンドアロン（ワークスペース無し）の一覧を
// デーモン API からページ単位で取得し、新しい順に統合して表示する。10 秒ごとに再取得（ポーリング）もする。
// 検証の柱:
// 1. 複数ソースの統合・除外条件（ピン留め・アーカイブ・子セッション等）・重複除去・ページ送り
// 2. スコープ変更やセッション切り替え時に古いデータを表示しない／古いレスポンスを捨てる（競合状態対策）
// 3. 折りたたみ状態の永続化と、折りたたみ中のポーリング停止
// 4. 一部ソースの失敗時の部分表示と再試行、「さらに表示」の段階的展開（最大 20 件）
// デーモンクライアントは本物を使わず、list*SessionsPage をモック関数にした偽オブジェクトを渡している。

// 【補足】i18n をモックし、t(key) が翻訳キーそのものを返すようにする（言語に依存しない検証のため）。
const { t } = vi.hoisted(() => ({ t: vi.fn((key: string) => key) }));
vi.mock('../../i18n', () => ({ useI18n: () => ({ t }) }));
// 【補足】React に act() を使うテスト環境であることを知らせるフラグ。
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】セッション要約のテストデータを作るファクトリ。既定のワークスペースは '/project'。
const session = (
  sessionId: string,
  updatedAt: string,
  extra: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary => ({
  sessionId,
  workspaceCwd: '/project',
  displayName: sessionId,
  updatedAt,
  ...extra,
});

let root: Root;
let container: HTMLDivElement;
// 【補足】デーモン API のモック。listWorkspaceSessionsPage(cwd, options) はワークスペース別、
// listStandaloneSessionsPage はスタンドアロンセッションの一覧を 1 ページ分返す。
// stableClient は再描画のたびに同じクライアントオブジェクトを渡すために保持する（参照が変わると再取得が走るため）。
let listWorkspaceSessionsPage: ReturnType<typeof vi.fn>;
let listStandaloneSessionsPage: ReturnType<typeof vi.fn>;
let stableClient: DaemonClient | undefined;
let onOpen: ReturnType<typeof vi.fn>;

// 【補足】コンポーネントを描画するヘルパー。引数で現在のセッション・更新一時停止・行の描画関数・並び順・
// 対象スコープ（ワークスペース一覧とスタンドアロンを含めるか）を変えられる。
// 既定のワークスペースは /project・/other（信頼済み）と /untrusted（未信頼。取得対象外のはず）の 3 つ。
// `??=` は「左辺が null/undefined のときだけ代入する」演算子で、初回だけクライアントを作るために使っている。
// 既定の行描画は「名前 · ワークスペース名」を title に持つボタンで、クリックすると onOpen(entry) が呼ばれる。
async function render(
  currentSessionId = 'standalone',
  refreshPaused = false,
  renderSessionOverride?: (entry: RecentSessionEntry) => ReactNode,
  sortBy?: 'updatedAt' | 'lastUserPromptAt',
  scope?: {
    workspaces: DaemonWorkspaceCapability[];
    includeStandalone: boolean;
  },
) {
  const client = (stableClient ??= {
    listWorkspaceSessionsPage,
    listStandaloneSessionsPage,
  } as unknown as DaemonClient);
  await act(async () =>
    root.render(
      <RecentSessions
        client={client}
        onNewSession={() => {}}
        newSessionDisabled={false}
        workspaces={
          scope?.workspaces ?? [
            { id: 'p', cwd: '/project', primary: true, trusted: true },
            { id: 'other', cwd: '/other', primary: false, trusted: true },
            {
              id: 'untrusted',
              cwd: '/untrusted',
              primary: false,
              trusted: false,
            },
          ]
        }
        includeStandalone={scope?.includeStandalone ?? true}
        sourceMetadataEnabled
        organizationEnabled
        currentSessionId={currentSessionId}
        refreshKey={0}
        refreshPaused={refreshPaused}
        sortBy={sortBy}
        renderSession={
          renderSessionOverride ??
          ((entry) => (
            <button
              title={`${entry.session.displayName} · ${entry.workspaceCwd?.slice(1) ?? 'sidebar.noWorkspace'}`}
              onClick={() => onOpen(entry)}
            >
              {entry.session.displayName}
            </button>
          ))
        }
      />,
    ),
  );
}
// 【補足】セッション行のボタンだけを取得する（title あり・aria-label なし。見出しや操作ボタンを除外するための条件）。
function buttons() {
  return [
    ...container.querySelectorAll<HTMLButtonElement>(
      'button[title]:not([aria-label])',
    ),
  ];
}
async function click(button: HTMLButtonElement) {
  await act(async () => button.click());
}

// 【補足】各テスト前に、クライアント・localStorage（折りたたみ状態の保存先）・モックを初期化する。
// 既定ではどの一覧 API も空のページを返す。
beforeEach(() => {
  stableClient = undefined;
  t.mockClear();
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  listWorkspaceSessionsPage = vi.fn().mockResolvedValue({ sessions: [] });
  listStandaloneSessionsPage = vi.fn().mockResolvedValue({ sessions: [] });
  onOpen = vi.fn();
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('recent sessions', () => {
  // 【補足】ワークスペース 2 つとスタンドアロンの一覧を更新時刻順に統合すること（同じ sessionId でもワークスペースが違えば別行）。
  // 未信頼ワークスペース（/untrusted）は取得しないこと、一覧取得時に「通常・アクティブ（未アーカイブ）・整理済みビュー・全グループ」の
  // 条件を渡していること、行をクリックすると正しいワークスペース（スタンドアロンなら undefined）で開くことも確認する。
  it('merges independent workspace and standalone catalogs by activity and opens each scope', async () => {
    listWorkspaceSessionsPage.mockImplementation(async (cwd: string) => ({
      sessions: [
        session(
          'same-id',
          cwd === '/other' ? '2026-10-20T12:00:00Z' : '2026-10-20T10:00:00Z',
          { isPinned: false },
        ),
      ],
    }));
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [
        session('standalone', '2026-10-20T11:00:00Z', {
          sourceType: 'standalone',
        }),
      ],
    });
    await render();
    expect(buttons().map((button) => button.title)).toEqual([
      'same-id · other',
      'standalone · sidebar.noWorkspace',
      'same-id · project',
    ]);
    expect(listWorkspaceSessionsPage.mock.calls.map((call) => call[0])).toEqual(
      ['/project', '/other'],
    );
    expect(listWorkspaceSessionsPage.mock.calls[0][1]).toMatchObject({
      sourceType: 'default',
      archiveState: 'active',
    });
    expect(listWorkspaceSessionsPage.mock.calls[0][1]).toMatchObject({
      view: 'organized',
      group: 'all',
    });
    await click(buttons()[0]);
    expect(onOpen.mock.lastCall?.[0].workspaceCwd).toBe('/other');
    await click(buttons()[1]);
    expect(onOpen.mock.lastCall?.[0].workspaceCwd).toBeUndefined();
  });

  // 【補足】1 ページ目が除外対象（子セッション・ピン留め・アーカイブ・チャンネル由来・リアルタイム音声）だけでも、
  // nextCursor を使って 2 ページ目まで読み進め、表示できるセッションを見つけること。
  // 2 ページ目の重複（同じ 'valid' が 2 件）は 1 件にまとめること。
  // 【推測】ピン留めは別セクションに表示されるため「最近」から除外していると思われる。
  it('continues past pages containing only excluded sessions and deduplicates', async () => {
    listWorkspaceSessionsPage.mockImplementation(
      async (cwd: string, options: { cursor?: string }) => {
        if (cwd !== '/project') return { sessions: [] };
        if (options.cursor)
          return {
            sessions: [
              session('valid', '2026-10-20'),
              session('valid', '2026-10-20'),
            ],
          };
        return {
          nextCursor: 'next',
          sessions: [
            session('child', '2026-10-21', { parentSessionId: 'parent' }),
            session('pinned', '2026-10-21', { isPinned: true }),
            session('archived', '2026-10-21', { isArchived: true }),
            session('channel', '2026-10-21', { sourceType: 'channel' }),
            session('live', '2026-10-21', { sourceId: 'realtime_voice:call' }),
          ],
        };
      },
    );
    await render();
    expect(buttons().map((button) => button.title)).toEqual([
      'valid · project',
    ]);
    expect(listWorkspaceSessionsPage).toHaveBeenCalledWith(
      '/project',
      expect.objectContaining({ cursor: 'next' }),
    );
  });

  // 【補足】対象スコープを /other のみ（スタンドアロン無し）に変えた直後、新しい取得が完了していない間でも
  // 旧スコープの行（/project やスタンドアロン）を描画しないこと。
  // new Promise(() => {}) は永遠に完了しない Promise で、「取得中のまま」の状態を作るためのテクニック。
  it('does not render stale rows while the workspace scope changes', async () => {
    listWorkspaceSessionsPage.mockImplementation(async (cwd: string) => ({
      sessions: [session(`${cwd}-row`, '2026-10-20T12:00:00Z')],
    }));
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [session('standalone-row', '2026-10-20T11:00:00Z')],
    });
    const renderRows = vi.fn((entry: RecentSessionEntry) => (
      <button title={entry.workspaceCwd ?? 'standalone'}>
        {entry.session.displayName}
      </button>
    ));
    await render('standalone', false, renderRows);
    renderRows.mockClear();
    listWorkspaceSessionsPage.mockReturnValue(new Promise(() => {}));
    await render('standalone', false, renderRows, undefined, {
      workspaces: [
        { id: 'other', cwd: '/other', primary: false, trusted: true },
      ],
      includeStandalone: false,
    });
    const renderedScopes = renderRows.mock.calls.map(
      ([entry]) => entry.workspaceCwd,
    );
    expect(renderedScopes).not.toContain('/project');
    expect(renderedScopes).not.toContain(undefined);
  });

  // 【補足】現在のセッションを切り替えて再取得が保留中の間も、既存の行の DOM 要素がそのまま残る（作り直されない）こと。
  // 読み込み中表示（role="status"）も出さず、切り替えのたびに一覧がちらつくのを防ぐ。
  it('keeps existing row nodes visible while a session switch refresh is pending', async () => {
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [session('chat', '2026-10-20')],
    });
    await render();
    const row = buttons()[0];
    listStandaloneSessionsPage.mockReturnValue(new Promise(() => {}));
    await render('another-chat');
    expect(buttons()[0]).toBe(row);
    expect(container.querySelector('[role="status"]')).toBeNull();
  });

  // 【補足】競合状態の検証。手順:
  // 1. 10 秒進めてポーリングの再取得を開始させ、その応答は手動で resolve するまで保留
  // 2. その間にセッションを切り替え、refreshPaused=true（更新一時停止）にする
  // 3. 保留していた古い応答（空一覧）が届いても破棄され、既存の行は残る。一時停止中は追加のポーリングもしない
  // 4. 一時停止を解除すると再取得され、新しい一覧（next-chat）が表示される
  it('keeps rows while switching and discards an obsolete in-flight catalog response', async () => {
    vi.useFakeTimers();
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [session('chat', '2026-10-20')],
    });
    await render();
    const row = buttons()[0];
    let resolvePage!: (page: { sessions: DaemonSessionSummary[] }) => void;
    listStandaloneSessionsPage.mockReturnValue(
      new Promise((resolve) => {
        resolvePage = resolve;
      }),
    );
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    const calls = listStandaloneSessionsPage.mock.calls.length;
    await render('next-chat', true);
    await act(async () => {
      resolvePage({ sessions: [] });
    });
    await act(async () => vi.advanceTimersByTimeAsync(20_000));
    expect(buttons()[0]).toBe(row);
    expect(listStandaloneSessionsPage).toHaveBeenCalledTimes(calls);
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [session('next-chat', '2026-10-21')],
    });
    await render('next-chat', false);
    expect(buttons()[0].textContent).toBe('next-chat');
  });

  // 【補足】展開/折りたたみ状態を localStorage に保存し、再マウント後も復元されること。
  // 折りたたみ状態で開いた場合はデーモンへの一覧取得を一切しない（不要な通信を避ける）こと、
  // 展開すると取得が始まること（ワークスペース 2 回 = 信頼済み 2 つ分、スタンドアロン 1 回）も確認する。
  it('persists an expanded-to-collapsed-to-expanded round trip across remounts', async () => {
    const key = 'qwen.web-shell.sidebar.workspace-expanded:recent-sessions';
    window.localStorage.setItem(key, 'true');
    await render();
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);
    expect(listStandaloneSessionsPage).toHaveBeenCalledTimes(1);

    await click(container.querySelector<HTMLButtonElement>('button')!);
    expect(window.localStorage.getItem(key)).toBe('false');
    await act(async () => root.unmount());
    root = createRoot(container);
    listWorkspaceSessionsPage.mockClear();
    listStandaloneSessionsPage.mockClear();
    await render();
    expect(
      container.querySelector('button')?.getAttribute('aria-expanded'),
    ).toBe('false');
    expect(listWorkspaceSessionsPage).not.toHaveBeenCalled();
    expect(listStandaloneSessionsPage).not.toHaveBeenCalled();

    await click(container.querySelector<HTMLButtonElement>('button')!);
    expect(window.localStorage.getItem(key)).toBe('true');
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);
    expect(listStandaloneSessionsPage).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
    root = createRoot(container);
    listWorkspaceSessionsPage.mockClear();
    listStandaloneSessionsPage.mockClear();
    await render();
    expect(
      container.querySelector('button')?.getAttribute('aria-expanded'),
    ).toBe('true');
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);
    expect(listStandaloneSessionsPage).toHaveBeenCalledTimes(1);
  });

  // 【補足】折りたたみ中は 30 秒経ってもポーリングしない（見えないデータを取りに行かない）こと、
  // 展開した瞬間に再取得することを、偽タイマーで時間を進めて確認する。
  it('stops polling while collapsed and reads again when expanded', async () => {
    vi.useFakeTimers();
    await render();
    await click(container.querySelector<HTMLButtonElement>('button')!);
    listWorkspaceSessionsPage.mockClear();
    listStandaloneSessionsPage.mockClear();
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(listWorkspaceSessionsPage).not.toHaveBeenCalled();
    expect(listStandaloneSessionsPage).not.toHaveBeenCalled();
    await click(container.querySelector<HTMLButtonElement>('button')!);
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);
    expect(listStandaloneSessionsPage).toHaveBeenCalledTimes(1);
  });

  // 【補足】ワークスペース側の取得が失敗しても、成功したスタンドアロン側の行は表示し続けること（部分的な失敗で全体を消さない）。
  // 「読み込み失敗」ボタンで再試行すると、回復したワークスペースの行が加わりエラー表示が消えること。
  it('keeps successful sources visible when another fails and supports retry', async () => {
    listWorkspaceSessionsPage.mockRejectedValue(
      new Error('workspace unavailable'),
    );
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [
        session('standalone', '2026-10-20', { sourceType: 'standalone' }),
      ],
    });
    await render();
    expect(buttons()).toHaveLength(1);
    const retry = [
      ...container.querySelectorAll<HTMLButtonElement>('button'),
    ].find((button) => button.textContent === 'sidebar.loadFailed')!;
    listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [session('recovered', '2026-10-21')],
    });
    await click(retry);
    expect(
      buttons().some((button) => button.title.startsWith('recovered')),
    ).toBe(true);
    expect(container.textContent).not.toContain('sidebar.loadFailed');
  });

  // 【補足】25 件あっても、初期表示 5 件 →「さらに表示」で 15 件 → 20 件（上限 LIMIT）で打ち止めになり、ボタンが消えること。
  // さらに 10 秒後のポーリングで新しいセッションが来たら先頭に表示される（活動順が更新される）こと。
  // 日付は padStart(2, '0') で 2 桁にゼロ埋めしている（例: 1 → '01'）。
  it('shows five previews, expands in steps to twenty, and refreshes activity order', async () => {
    vi.useFakeTimers();
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: Array.from({ length: 25 }, (_, i) =>
        session(`chat-${i}`, `2026-10-${String(i + 1).padStart(2, '0')}`, {
          sourceType: 'standalone',
        }),
      ),
    });
    await render();
    expect(buttons()).toHaveLength(5);
    const expand = () =>
      [...container.querySelectorAll<HTMLButtonElement>('button')].find(
        (button) => button.textContent === 'sidebar.showMoreSessions',
      )!;
    await click(expand());
    expect(buttons()).toHaveLength(15);
    await click(expand());
    expect(buttons()).toHaveLength(20);
    expect(expand()).toBeUndefined();
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [session('newest', '2026-10-26', { sourceType: 'standalone' })],
    });
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(buttons()[0].title).toBe('newest · sidebar.noWorkspace');
  });

  // 【補足】「さらに表示」で 15 件にした後、セクションを折りたたんで再展開すると初期の 5 件表示に戻ること。
  it('resets the expansion when the Recent section collapses', async () => {
    vi.useFakeTimers();
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: Array.from({ length: 25 }, (_, i) =>
        session(`chat-${i}`, `2026-10-${String(i + 1).padStart(2, '0')}`, {
          sourceType: 'standalone',
        }),
      ),
    });
    await render();
    const expand = () =>
      [...container.querySelectorAll<HTMLButtonElement>('button')].find(
        (button) => button.textContent === 'sidebar.showMoreSessions',
      );
    await click(expand()!);
    expect(buttons()).toHaveLength(15);
    const header = container.querySelector<HTMLButtonElement>('button')!;
    await click(header);
    await click(header);
    expect(buttons()).toHaveLength(5);
    expect(expand()).toBeDefined();
  });

  // 【補足】並び順を変えたときも展開状態を 5 件表示にリセットすること（並びが変わると表示中の内容の意味が変わるため）。
  it('resets the expansion when the sort changes', async () => {
    vi.useFakeTimers();
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: Array.from({ length: 25 }, (_, i) =>
        session(`chat-${i}`, `2026-10-${String(i + 1).padStart(2, '0')}`, {
          sourceType: 'standalone',
        }),
      ),
    });
    await render();
    const expand = () =>
      [...container.querySelectorAll<HTMLButtonElement>('button')].find(
        (button) => button.textContent === 'sidebar.showMoreSessions',
      );
    await click(expand()!);
    expect(buttons()).toHaveLength(15);
    await render('standalone', false, undefined, 'lastUserPromptAt');
    expect(buttons()).toHaveLength(5);
    expect(expand()).toBeDefined();
  });

  // 【補足】renderSession が null を返す（描画しない）行は件数に数えないこと。
  // 6 件中 1 件が描画されない場合、実際に隠れている描画可能な行は 0 件なので「さらに表示」を出さない。
  it('omits the expand button when no renderable row is hidden', async () => {
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: Array.from({ length: 6 }, (_, i) =>
        session(`chat-${i}`, `2026-10-${String(20 - i).padStart(2, '0')}`, {
          sourceType: 'standalone',
          ...(i === 5 ? { displayName: 'null-me' } : {}),
        }),
      ),
    });
    await render('standalone', false, (entry) =>
      entry.session.displayName === 'null-me' ? null : (
        <button title={entry.session.displayName}>
          {entry.session.displayName}
        </button>
      ),
    );
    expect(buttons()).toHaveLength(5);
    expect(
      [...container.querySelectorAll('button')].some(
        (button) => button.textContent === 'sidebar.showMoreSessions',
      ),
    ).toBe(false);
  });

  // 【補足】「さらに N 件表示」の N は、生のエントリ数ではなく描画可能な残り件数であること。
  // 8 件中 1 件が描画されないので、5 件表示時の残りは 2 件（3 ではない）。展開後は 7 件でボタンが消える。
  it('labels the renderable remainder, not the raw entry count', async () => {
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: Array.from({ length: 8 }, (_, i) =>
        session(`chat-${i}`, `2026-10-${String(20 - i).padStart(2, '0')}`, {
          sourceType: 'standalone',
          ...(i === 6 ? { displayName: 'null-me' } : {}),
        }),
      ),
    });
    await render('standalone', false, (entry) =>
      entry.session.displayName === 'null-me' ? null : (
        <button title={entry.session.displayName}>
          {entry.session.displayName}
        </button>
      ),
    );
    expect(buttons()).toHaveLength(5);
    expect(t).toHaveBeenCalledWith('sidebar.showMoreSessions', { count: 2 });
    const expand = () =>
      [...container.querySelectorAll<HTMLButtonElement>('button')].find(
        (button) => button.textContent === 'sidebar.showMoreSessions',
      )!;
    await click(expand());
    expect(buttons()).toHaveLength(7);
    expect(expand()).toBeUndefined();
  });
});

// 【補足】sortRecentSessions（純粋関数）の検証:
// - 'lastUserPromptAt' 指定時は質問時刻の新しい順で、質問時刻が無いものは更新時刻で代用せず（fallback しない）最後に回す
// - 既定（更新時刻順）では、更新が最も新しい 'unknown' が先頭になる
it('merges global recent candidates by question time without activity fallback', () => {
  const entries = [
    {
      workspaceCwd: '/a',
      session: session('a', '2026-10-20T10:10:00Z', {
        lastUserPromptAt: '2026-10-20T10:00:00Z',
      }),
    },
    {
      workspaceCwd: '/b',
      session: session('b', '2026-10-20T10:05:00Z', {
        lastUserPromptAt: '2026-10-20T10:05:00Z',
      }),
    },
    { session: session('unknown', '2026-10-20T12:00:00Z') },
  ];
  expect(
    sortRecentSessions(entries, 'lastUserPromptAt').map(
      (entry) => entry.session.sessionId,
    ),
  ).toEqual(['b', 'a', 'unknown']);
  expect(
    sortRecentSessions(entries).map((entry) => entry.session.sessionId),
  ).toEqual(['unknown', 'a', 'b']);
});
