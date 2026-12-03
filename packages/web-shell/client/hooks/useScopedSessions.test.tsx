// @vitest-environment jsdom
// 【補足】このファイルの役割: useScopedSessions.ts（セッション一覧を「プライマリ（現在の）ワークスペース」
// または「cwd で指定した別ワークスペース」から取得し、削除・解放（release）も対応する API へ振り分けるフック）のテスト。
// daemon SDK の useSessions / useWorkspace を vi.mock で差し替え、
// - cwd 指定時は workspaceByCwd(cwd) 経由の API を使い、プライマリ側の API を呼ばないこと
// - cwd 切替時に古い応答を無視すること
// - ページ完全性マーカー（nextCursor / truncated / liveMergeFailed / stale）を呼び出し側へ転送すること
// などを検証する。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { McpAppGeneratedUiOwnerContext } from '../mcpAppHostContext';

// 【補足】モック群。primary* はプライマリワークスペース用（useSessions が返す）、
// listWorkspaceSessionsPage / deleteSessionsData は workspaceByCwd(cwd) が返す「指定ワークスペース用クライアント」の API。
// workspaceClient.listWorkspaceSessionsPage は cwd 未指定時にプライマリ一覧の取得で使われる経路。
// テストではどちらの経路が呼ばれたかで、振り分けが正しいかを判定する。
const primarySessions = [
  { sessionId: 'primary', workspaceCwd: '/primary' },
] as DaemonSessionSummary[];
const primaryDeleteSessions = vi.fn();
const primaryReload = vi.fn();
const primaryDeleteSession = vi.fn();
const primaryReleaseSession = vi.fn();
const listWorkspaceSessionsPage = vi.fn();
const deleteSessionsData = vi.fn();
const workspaceByCwd = vi.fn(() => ({
  listWorkspaceSessionsPage,
  deleteSessionsData,
}));
const workspaceClient = {
  workspaceByCwd,
  listWorkspaceSessionsPage: vi.fn(),
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useSessions: () => ({
    sessions: primarySessions,
    loading: false,
    error: undefined,
    reload: primaryReload,
    deleteSession: primaryDeleteSession,
    deleteSessions: primaryDeleteSessions,
    releaseSession: primaryReleaseSession,
  }),
  useWorkspace: () => ({ client: workspaceClient, workspaceCwd: '/primary' }),
}));

// 【補足】vi.mock() を確実に適用させた後でテスト対象を読み込むため、トップレベル await の動的 import を使っている
// （ESM ではファイル直下で await が書ける）。
const { useScopedSessions } = await import('./useScopedSessions');

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let scopedResult: ReturnType<typeof useScopedSessions> | undefined;

// 【補足】フックを呼んで結果を DOM に表示する検証用コンポーネント。セッション ID をカンマ区切りで表示し、
// 「delete」「release」ボタンで 'secondary' の削除・解放を実行できる。scopedResult に最新の戻り値も保存する。
function Probe({
  cwd,
  sourceType,
  liveOnly,
}: {
  cwd?: string;
  sourceType?: string | null;
  liveOnly?: boolean;
}) {
  const result = useScopedSessions(cwd, {
    autoLoad: true,
    ...(sourceType !== undefined ? { sourceType } : {}),
    ...(liveOnly === true ? { liveOnly: true } : {}),
  });
  scopedResult = result;
  const { sessions, deleteSessions, releaseSession } = result;
  return (
    <div>
      <span data-testid="sessions">
        {sessions.map((session) => session.sessionId).join(',')}
      </span>
      <button
        data-action="delete"
        onClick={() => void deleteSessions(['secondary'])}
      >
        delete
      </button>
      <button
        data-action="release"
        onClick={() => void releaseSession?.('secondary')}
      >
        release
      </button>
    </div>
  );
}

function render(cwd?: string, sourceType?: string | null, liveOnly?: boolean) {
  act(() =>
    root!.render(
      <Probe cwd={cwd} sourceType={sourceType} liveOnly={liveOnly} />,
    ),
  );
}

// 【補足】各テストで新しい React ルートを作り、モックの呼び出し履歴と予約済み戻り値をリセットする。
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  scopedResult = undefined;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  listWorkspaceSessionsPage.mockReset();
  deleteSessionsData.mockReset();
  workspaceByCwd.mockClear();
  primaryDeleteSessions.mockReset();
  primaryReleaseSession.mockReset();
  workspaceClient.listWorkspaceSessionsPage.mockReset();
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe('useScopedSessions', () => {
  // 【補足】MCP App の生成 UI 所有者コンテキスト（McpAppGeneratedUiOwnerContext）がある状態で削除したとき:
  // 1. 削除 API より「前に」captureSessionDeletion(要求先ワークスペース) が呼ばれること（呼び出し順で確認）
  // 2. 削除済み（removed）と元から無かった（notFound）セッションだけが無効化対象に渡り、失敗（errors）は除かれること
  // it.each で所有者のワークスペースが要求先と同じ場合・異なる場合の両方を試し、
  // 所有者側の cwd ではなく「要求したワークスペース」が捕捉に使われることを確かめている。
  it.each(['/retained-deletion', '/another-workspace'])(
    'captures confirmed deletions in the requested workspace from owner %s',
    async (ownerWorkspace) => {
      listWorkspaceSessionsPage.mockResolvedValue({ sessions: [] });
      deleteSessionsData.mockResolvedValue({
        removed: ['secondary'],
        notFound: ['missing'],
        errors: [{ sessionId: 'failed', error: 'busy' }],
      });
      const invalidateDeleted = vi.fn();
      const captureSessionDeletion = vi.fn(() => invalidateDeleted);
      let sessions: ReturnType<typeof useScopedSessions> | undefined;
      function Harness() {
        sessions = useScopedSessions('/retained-deletion');
        return null;
      }
      act(() => {
        root!.render(
          <McpAppGeneratedUiOwnerContext.Provider
            value={{
              scopeId: 'retained-scope',
              workspaceCwd: ownerWorkspace,
              invalidate: vi.fn(),
              captureSessionDeletion,
              subscribeInvalidation: () => () => undefined,
            }}
          >
            <Harness />
          </McpAppGeneratedUiOwnerContext.Provider>,
        );
      });
      expect(invalidateDeleted).not.toHaveBeenCalled();
      await act(async () => {
        await sessions!.deleteSessions(['secondary', 'missing', 'failed']);
      });
      expect(captureSessionDeletion).toHaveBeenCalledWith('/retained-deletion');
      expect(captureSessionDeletion.mock.invocationCallOrder[0]).toBeLessThan(
        deleteSessionsData.mock.invocationCallOrder[0]!,
      );
      expect(invalidateDeleted).toHaveBeenCalledExactlyOnceWith([
        'secondary',
        'missing',
      ]);
    },
  );

  // 【補足】cwd 指定時、一覧取得は workspaceByCwd('/secondary') の API（既定の sourceType 'default' 付き）で行われ、
  // 削除ボタンもそのワークスペースの deleteSessionsData を呼び、プライマリ側の削除は呼ばれないこと。
  // `satisfies` は「型に合っているかだけ検査し、推論された型はそのまま保つ」TypeScript の演算子。
  // Promise.resolve() を 2 回 await しているのは、クリックから非同期処理が進むまでマイクロタスクを消化するため。
  it('loads and mutates sessions through the requested workspace', async () => {
    listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [
        { sessionId: 'secondary', workspaceCwd: '/secondary' },
      ] satisfies DaemonSessionSummary[],
    });
    deleteSessionsData.mockResolvedValue({
      removed: ['secondary'],
      notFound: [],
      errors: [],
    });

    render('/secondary');
    await act(async () => {
      await listWorkspaceSessionsPage.mock.results[0]?.value;
    });

    expect(
      container!.querySelector('[data-testid="sessions"]')?.textContent,
    ).toBe('secondary');
    expect(workspaceByCwd).toHaveBeenCalledWith('/secondary');
    expect(listWorkspaceSessionsPage).toHaveBeenCalledWith({
      sourceType: 'default',
    });

    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>('[data-action="delete"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(deleteSessionsData).toHaveBeenCalledWith(['secondary']);
    expect(primaryDeleteSessions).not.toHaveBeenCalled();
  });

  // 【補足】解放ダイアログ向けの呼び方（sourceType=null で全ソース種別、liveOnly=true で稼働中のみ）では、
  // sourceType を付けずに { liveOnly: true } だけを渡すこと。'channel' 由来のセッションも表示される。
  it('omits the source filter and requests live sessions for the release dialog', async () => {
    listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [
        {
          sessionId: 'channel',
          workspaceCwd: '/all-sources',
          sourceType: 'channel',
        },
      ] satisfies DaemonSessionSummary[],
    });

    render('/all-sources', null, true);
    await act(async () => {
      await listWorkspaceSessionsPage.mock.results[0]?.value;
    });

    expect(listWorkspaceSessionsPage).toHaveBeenCalledWith({ liveOnly: true });
    expect(
      container!.querySelector('[data-testid="sessions"]')?.textContent,
    ).toBe('channel');
  });

  // 【補足】cwd 未指定（プライマリ）でも liveOnly がプライマリ一覧の取得 API へ転送されること。
  it('forwards liveOnly through the unscoped primary catalog', async () => {
    workspaceClient.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [],
    });

    render(undefined, null, true);
    await act(async () => {
      await workspaceClient.listWorkspaceSessionsPage.mock.results[0]?.value;
    });

    expect(workspaceClient.listWorkspaceSessionsPage).toHaveBeenCalledWith(
      '/primary',
      { liveOnly: true },
    );
  });

  // 【補足】cwd 指定時の解放: 解放自体はプライマリ側のアクションで行い、その後は指定ワークスペースの
  // 一覧だけを無効化して再取得する（listWorkspaceSessionsPage が初回 + 再取得で 2 回）。
  // プライマリの一覧取得は呼ばれないこと（無関係な一覧を無駄に再読込しない）。
  it('releases a scoped session without invalidating the primary catalog', async () => {
    listWorkspaceSessionsPage.mockResolvedValue({ sessions: [] });
    primaryReleaseSession.mockResolvedValue(undefined);

    render('/release-workspace');
    await act(async () => {
      await listWorkspaceSessionsPage.mock.results[0]?.value;
    });

    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>('[data-action="release"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(primaryReleaseSession).toHaveBeenCalledWith('secondary');
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);
    expect(workspaceClient.listWorkspaceSessionsPage).not.toHaveBeenCalled();
  });

  // 【補足】/a の取得中に /b へ切り替えた後、/a の応答が遅れて届いても表示されず（空のまま）、
  // /b の応答だけが表示されること。ワークスペースを素早く切り替えたときに別ワークスペースの一覧が混ざるのを防ぐ。
  it('ignores an older workspace response after the cwd changes', async () => {
    let resolveA!: (page: { sessions: DaemonSessionSummary[] }) => void;
    let resolveB!: (page: { sessions: DaemonSessionSummary[] }) => void;
    listWorkspaceSessionsPage
      .mockImplementationOnce(
        () =>
          new Promise<{ sessions: DaemonSessionSummary[] }>((resolve) => {
            resolveA = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<{ sessions: DaemonSessionSummary[] }>((resolve) => {
            resolveB = resolve;
          }),
      );

    render('/a');
    render('/b');
    await act(async () => {
      resolveA({ sessions: [{ sessionId: 'a', workspaceCwd: '/a' }] });
      await Promise.resolve();
    });
    expect(
      container!.querySelector('[data-testid="sessions"]')?.textContent,
    ).toBe('');

    await act(async () => {
      resolveB({ sessions: [{ sessionId: 'b', workspaceCwd: '/b' }] });
      await Promise.resolve();
    });
    expect(
      container!.querySelector('[data-testid="sessions"]')?.textContent,
    ).toBe('b');
  });

  // 【補足】指定ワークスペースのページが持つ完全性マーカー（次ページのカーソル、件数打ち切り、稼働中セッションの
  // マージ失敗）が戻り値に転送されること。これが無いと呼び出し側の剪定（prune）処理が「このページに無いだけ」の
  // セッションを「消えた」と誤判定してしまう。
  it('forwards the page-completeness markers from the scoped page', async () => {
    // A fresh cwd: the catalog store is shared across this file's tests, and
    // reusing /secondary would serve its cached page (no markers) instead of
    // fetching.
    //
    // 日本語
    // 新しい cwd を使う。カタログストアはこのファイルのテスト間で共有されているため、/secondary を再利用すると
    // 取得せずにキャッシュ済みのページ（マーカー無し）が返ってしまう。
    listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [
        { sessionId: 'secondary', workspaceCwd: '/markers' },
      ] satisfies DaemonSessionSummary[],
      nextCursor: 'cursor-2',
      truncated: true,
      liveMergeFailed: true,
    });
    render('/markers');
    await act(async () => {
      await listWorkspaceSessionsPage.mock.results[0]?.value;
    });
    // The workspace-locked split call site reads the markers off the union:
    // a bounded scoped page is not proof of absence, so the prune guard must
    // see them.
    //
    // 日本語
    // ワークスペース固定の split 表示の呼び出し箇所は、ユニオン型からこれらのマーカーを読む。
    // 件数に上限のあるスコープ付きページは「そこに無い」ことの証明にならないので、剪定ガードがこれらを見る必要がある。
    expect(scopedResult?.nextCursor).toBe('cursor-2');
    expect(scopedResult?.truncated).toBe(true);
    expect(scopedResult?.liveMergeFailed).toBe(true);
    expect(scopedResult?.stale).toBe(false);
    expect(scopedResult?.error).toBeUndefined();
  });

  // 【補足】一度取得に成功した後、再取得（reload）が失敗した場合: reload の Promise は reject されるが、
  // ストアは前回のページを保持したまま stale=true と error を付けて返し続けること。
  // console.warn は失敗時のログ出力を黙らせるためにスパイしている。
  it('forwards a stale-retained scoped page after a failed refresh', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let calls = 0;
    listWorkspaceSessionsPage.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        return {
          sessions: [
            { sessionId: 'secondary', workspaceCwd: '/stale-refresh' },
          ] satisfies DaemonSessionSummary[],
        };
      }
      throw new Error('refresh failed');
    });
    // A fresh cwd: reusing a cached entry would skip the initial fetch (the
    // reload would then be call #1, i.e. the successful one).
    // （日本語）新しい cwd を使う。キャッシュ済みエントリを再利用すると初回取得が省かれ、
    // reload が 1 回目の呼び出し（＝成功する方）になってしまうため。
    render('/stale-refresh');
    await act(async () => {
      await listWorkspaceSessionsPage.mock.results[0]?.value;
    });
    expect(scopedResult?.stale).toBe(false);
    expect(scopedResult?.error).toBeUndefined();
    // A failed refresh rejects the reload promise; the store keeps serving
    // the retained page, marked stale.
    // （日本語）再取得の失敗は reload の Promise を reject するが、ストアは保持中のページを stale 印付きで返し続ける。
    await act(async () => {
      try {
        await scopedResult?.reload();
      } catch {
        // The store keeps serving the retained page.
        // （日本語）ストアは保持中のページを返し続ける（ここでは例外を握りつぶして状態だけを確認する）。
      }
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(scopedResult?.stale).toBe(true);
    expect(scopedResult?.error).toBeInstanceOf(Error);
    warn.mockRestore();
  });
});
