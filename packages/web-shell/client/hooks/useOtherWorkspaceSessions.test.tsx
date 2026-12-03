// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { SESSION_LIST_PAGE_SIZE } from '../constants/sessions';
import { SESSION_CATALOG_ERROR_RETRY_MS } from '../session-catalog/session-catalog-store';

// 【補足】このファイルの役割: useOtherWorkspaceSessions フックの単体テスト。
// このフックは「主ワークスペース以外の、信頼済み（trusted）ワークスペース」それぞれのセッション一覧を
// 並行取得（fan-out）して 1 つに統合し、併せて「まだ一覧が確定していない cwd」（notReadyCwds）を返す。
// 被テスト側: client/hooks/useOtherWorkspaceSessions.ts（呼び出し元は SplitView.tsx /
// SessionOverviewPanel.tsx）。取得とキャッシュは session-catalog-store.ts が担う。
// 特に重要な検証観点は notReadyCwds: 分割表示（split）のペインは「カタログにセッションが無い」ことを
// 理由に閉じられる（prune）ため、取得失敗・未着・不完全・古いページを「無い」と誤認すると、
// 生きているセッションのペインを誤って閉じてしまう。各テストはその判定条件を 1 つずつ固定している。

// 【補足】IS_REACT_ACT_ENVIRONMENT=true で「act() を使うテスト環境」だと React に伝え、警告を抑える。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

/* eslint-disable @typescript-eslint/no-explicit-any */
let capabilities: any;
let listWorkspaceSessionsPage: ReturnType<typeof vi.fn>;
// Stable client object (per test) — the real `useWorkspace().client` is a
// memoized `DaemonClient`, and the hook depends on its identity, so an unstable
// mock would re-fire the load effect on every render (infinite loop).
//
// 日本語
// テストごとに参照が固定されたクライアントオブジェクト。本物の `useWorkspace().client` は
// メモ化された `DaemonClient` で、フックはその同一性（参照）に依存している。参照が描画のたびに
// 変わるモックだと、読み込み effect が毎回再実行されて無限ループになる。
let client: { listWorkspaceSessionsPage: ReturnType<typeof vi.fn> };

// 【補足】daemon-react-sdk の useWorkspace を差し替え、テストごとに書き換える client と
// capabilities（daemon が公開するワークスペース一覧など）を返させる。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ client, capabilities }),
}));

// 【補足】vi.mock の登録後に被テストモジュールを動的 import（トップレベル await）して、
// モック済みの依存で読み込まれるようにしている。
const { useOtherWorkspaceSessions } = await import(
  './useOtherWorkspaceSessions'
);

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let latest: ReturnType<typeof useOtherWorkspaceSessions>;
let enabled = true;

// 【補足】フックの戻り値を latest に書き出すだけのテスト用コンポーネント。
function Harness() {
  latest = useOtherWorkspaceSessions(enabled);
  return null;
}

function render(): void {
  container = document.createElement('div');
  root = createRoot(container);
  act(() => root!.render(<Harness />));
}

// Flush the hook's async fan-out (Promise.allSettled + the effect's `.then`
// setState). Three ticks so the React state update lands inside `act`.
// フックの非同期 fan-out（Promise.allSettled と effect 内 `.then` での setState）を消化する。
// React の状態更新が `act` の内側で反映されるよう、マイクロタスクを 3 回進める。
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

// 【補足】テストデータ生成ヘルパー: ws() はワークスペース情報（primary=主か、trusted=信頼済みか）、
// session() はセッション要約を作る。
function ws(
  cwd: string,
  primary: boolean,
  trusted: boolean,
): DaemonWorkspaceCapability {
  return { id: cwd, cwd, primary, trusted };
}

function session(id: string, cwd: string): DaemonSessionSummary {
  return { sessionId: id, workspaceCwd: cwd };
}

// 【補足】各テスト前に有効化・ワークスペース一覧なし・「空一覧を返す」モックへ初期化する。
beforeEach(() => {
  enabled = true;
  capabilities = {};
  listWorkspaceSessionsPage = vi.fn(async () => ({ sessions: [] }));
  client = { listWorkspaceSessionsPage };
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container = null;
});

describe('useOtherWorkspaceSessions', () => {
  // 【補足】enabled=false のときは daemon に問い合わせず、loading=false・notReadyCwds/queriedCwds も空に
  // なることを検証する。
  it('does not query other workspaces when disabled', async () => {
    enabled = false;
    capabilities = {
      workspaces: [ws('/w', true, true), ws('/b', false, true)],
    };

    render();
    await flush();

    expect(latest.sessions).toEqual([]);
    expect(listWorkspaceSessionsPage).not.toHaveBeenCalled();
    // A disabled fan-out certifies nothing about the other workspaces: it must
    // not report any cwd not-ready (that would block every prune in a
    // workspace-locked split).
    // 無効化された fan-out は他ワークスペースについて何も保証しない。だからといって cwd を
    // not-ready と報告してはならない（ワークスペース固定の分割表示で、すべての prune を妨げてしまう）。
    expect(latest.loading).toBe(false);
    expect(latest.notReadyCwds).toEqual([]);
    expect(latest.queriedCwds).toEqual([]);
  });

  // 【補足】capabilities に workspaces が無い（daemon が一覧を公開していない）場合、空配列を返し
  // daemon に問い合わせないことを検証する。
  it('returns [] and never queries the daemon without a workspaces list', async () => {
    render();
    await flush();
    expect(latest.sessions).toEqual([]);
    expect(listWorkspaceSessionsPage).not.toHaveBeenCalled();
  });

  // 【補足】主ワークスペース（/w）と未信頼ワークスペース（/c）は除外し、/b だけを問い合わせること、
  // および問い合わせ条件（ページサイズ・アーカイブされていない active・sourceType 'default'）を検証する。
  it('lists only non-primary, trusted workspaces (live/active)', async () => {
    capabilities = {
      workspaces: [
        ws('/w', true, true), // primary → skipped （主なので対象外）
        ws('/b', false, true), // listed （一覧に含める）
        ws('/c', false, false), // untrusted → skipped （未信頼なので対象外）
      ],
    };
    listWorkspaceSessionsPage.mockImplementation(async (cwd: string) =>
      cwd === '/b' ? { sessions: [session('b1', '/b')] } : { sessions: [] },
    );
    render();
    await flush();
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(1);
    expect(listWorkspaceSessionsPage).toHaveBeenCalledWith('/b', {
      pageSize: SESSION_LIST_PAGE_SIZE,
      archiveState: 'active',
      sourceType: 'default',
    });
    expect(latest.sessions.map((s) => s.sessionId)).toEqual(['b1']);
  });

  // 【補足】一部のワークスペース（/c）が失敗しても、成功した /b の結果は残り、失敗は console.warn で
  // 報告されることを検証する。console.warn はスパイで出力を抑止しつつ呼ばれたかを確認する。
  it('merges workspaces and keeps the ones that respond when another fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    capabilities = {
      workspaces: [
        ws('/w', true, true),
        ws('/b', false, true),
        ws('/c', false, true),
      ],
    };
    listWorkspaceSessionsPage.mockImplementation(async (cwd: string) => {
      if (cwd === '/b') return { sessions: [session('b1', '/b')] };
      throw new Error('workspace /c is unreachable');
    });
    render();
    await flush();
    // /b's session survives even though /c rejected.
    // /c が失敗（reject）しても /b のセッションは残る。
    expect(latest.sessions.map((s) => s.sessionId)).toEqual(['b1']);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  // 【補足】reload() を呼ぶと対象ワークスペースを再取得することを検証する（キャッシュ済みでも再要求する）。
  it('re-fetches the target workspaces when reload() is called', async () => {
    capabilities = {
      workspaces: [ws('/w', true, true), ws('/b', false, true)],
    };
    listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [session('b1', '/b')],
    });
    render();
    await flush();
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(1);
    // The callers drive refresh via reload() (poll tick / picker open) — it must
    // fetch again.
    // 呼び出し側はポーリングの周期処理やピッカーを開いたときに reload() で更新を促すので、
    // 必ずもう一度取得しなければならない。
    await act(async () => {
      await latest.reload();
    });
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);
    expect(latest.sessions.map((s) => s.sessionId)).toEqual(['b1']);
  });

  // 【補足】取得中に対象ワークスペースが /b → /c に変わった場合、遅れて届いた古い /b の結果で
  // /c の結果が上書きされないことを検証する（競合状態 race condition の防止）。
  it('discards a stale in-flight fetch when the target set changes', async () => {
    // /b resolves slowly; after the target set switches to /c (a workspace is
    // (un)registered mid-flight), the stale /b result must not overwrite /c's.
    // /b はゆっくり解決する。途中で対象が /c に切り替わった（ワークスペースの登録/解除が起きた）後、
    // 古い /b の結果が /c の結果を上書きしてはならない。
    let resolveB: (v: { sessions: DaemonSessionSummary[] }) => void = () => {};
    const bPending = new Promise<{ sessions: DaemonSessionSummary[] }>((r) => {
      resolveB = r;
    });
    listWorkspaceSessionsPage.mockImplementation(async (cwd: string) => {
      if (cwd === '/b') return bPending;
      if (cwd === '/c') return { sessions: [session('c1', '/c')] };
      return { sessions: [] };
    });

    capabilities = {
      workspaces: [ws('/w', true, true), ws('/b', false, true)],
    };
    render();
    // Do not flush — /b's fetch is still in flight (bPending is unresolved).
    // ここでは flush しない — /b の取得はまだ進行中（bPending が未解決）。

    // Switch the target set to /c before /b resolves.
    // /b が解決する前に対象を /c に切り替える。
    capabilities = {
      workspaces: [ws('/w', true, true), ws('/c', false, true)],
    };
    await act(async () => {
      root!.render(<Harness />);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    // Background catalog loads intentionally share one slot, so /c waits
    // until the obsolete /b request releases it.
    // バックグラウンドのカタログ読み込みは意図的に 1 つの枠（slot）を共有するので、
    // 不要になった /b の要求がその枠を解放するまで /c は待たされる（だからまだ空）。
    expect(latest.sessions).toEqual([]);

    // Now resolve the stale /b fetch — its `cancelled` guard must drop it, so
    // the list stays on /c's result rather than reverting to /b's.
    // ここで古い /b の取得を解決させる — `cancelled` ガードがそれを捨てるので、
    // 一覧は /b の結果に戻らず /c の結果のままになる。
    await act(async () => {
      resolveB({ sessions: [session('b1', '/b')] });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latest.sessions.map((s) => s.sessionId)).toEqual(['c1']);
  });

  // 【補足】初回取得の失敗は「読み込み中ではない（loading=false）が not-ready」と報告され、
  // ストアのエラー後再試行（SESSION_CATALOG_ERROR_RETRY_MS 経過後）が成功すると not-ready が解消される
  // ことを検証する。偽タイマー（vi.useFakeTimers）で再試行待ちを即座に進める。
  // try/finally で、失敗時もスパイと偽タイマーを必ず元に戻す。
  it('reports a failed first fetch as settled-but-not-ready, then settles once the retry lands', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      capabilities = {
        workspaces: [ws('/w', true, true), ws('/b', false, true)],
      };
      let calls = 0;
      listWorkspaceSessionsPage.mockImplementation(async () => {
        calls += 1;
        if (calls === 1) throw new Error('first fetch failed');
        return { sessions: [session('b1', '/b')] };
      });
      render();
      await flush();
      // The first fetch failed: the workspace is settled (not in flight), so
      // `loading` must NOT be pinned — but it is not-ready (errored with no
      // page), so a consumer must not trust an absence from its list.
      // 初回取得が失敗した: ワークスペースは決着済み（進行中ではない）ので `loading` を true に
      // 固定してはならない。ただしページが無いままエラーになったので not-ready であり、
      // 利用側はその一覧に「無い」ことを信用してはならない。
      expect(latest.loading).toBe(false);
      expect(latest.notReadyCwds).toEqual(['/b']);
      expect(latest.sessions).toEqual([]);
      // Advance past the store's error-retry window: it re-fetches /b and the
      // retry lands a page, so the fan-out can prove absence again.
      // ストアのエラー再試行の待ち時間を過ぎるまで進める: /b を再取得し、再試行でページが届くので、
      // fan-out は再び「無いこと」を証明できるようになる。
      await act(async () => {
        vi.advanceTimersByTime(SESSION_CATALOG_ERROR_RETRY_MS);
      });
      await flush();
      await flush();
      expect(latest.notReadyCwds).toEqual([]);
      expect(latest.loading).toBe(false);
      expect(latest.sessions.map((s) => s.sessionId)).toEqual(['b1']);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】truncated（件数上限で切り詰められた）ページは、セッションが届いていても not-ready と
  // 扱うことを検証する。一部しか見えていないので「無い」ことの証明にならないため。
  it('treats a truncated fan-out page as not-ready for its cwd', async () => {
    capabilities = {
      workspaces: [ws('/w', true, true), ws('/b', false, true)],
    };
    listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [session('b1', '/b')],
      truncated: true,
    });
    render();
    await flush();
    // A bounded page is not proof of absence: the cwd stays not-ready even
    // though its sessions landed.
    // 件数が制限されたページは「存在しないこと」の証明にならない: セッションが届いても cwd は not-ready のまま。
    expect(latest.queriedCwds).toEqual(['/b']);
    expect(latest.notReadyCwds).toEqual(['/b']);
    expect(latest.loading).toBe(false);
    expect(latest.sessions.map((s) => s.sessionId)).toEqual(['b1']);
  });

  // 【補足】nextCursor（続きのページがある印）付きのページも不完全なので not-ready と扱うことを検証する。
  it('treats a fan-out page with a next cursor as not-ready for its cwd', async () => {
    capabilities = {
      workspaces: [ws('/w', true, true), ws('/b', false, true)],
    };
    listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [session('b1', '/b')],
      nextCursor: 'cursor-2',
    });
    render();
    await flush();
    expect(latest.queriedCwds).toEqual(['/b']);
    expect(latest.notReadyCwds).toEqual(['/b']);
  });

  // 【補足】liveMergeFailed（daemon 側で実行中セッション情報との統合に失敗した）ページも
  // 不完全なので not-ready と扱うことを検証する。
  it('treats a fan-out page whose live merge failed as not-ready for its cwd', async () => {
    capabilities = {
      workspaces: [ws('/w', true, true), ws('/b', false, true)],
    };
    listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [session('b1', '/b')],
      liveMergeFailed: true,
    });
    render();
    await flush();
    expect(latest.queriedCwds).toEqual(['/b']);
    expect(latest.notReadyCwds).toEqual(['/b']);
  });

  // 【補足】まだ一度もページが届いていない間は not-ready かつ loading=true、届いた後は ready になる
  // ことを検証する。resolveB を外に取り出して、応答の到着タイミングをテストから制御している。
  it('treats a never-landed fan-out page as not-ready, then ready once it lands', async () => {
    capabilities = {
      workspaces: [ws('/w', true, true), ws('/b', false, true)],
    };
    let resolveB: (v: { sessions: DaemonSessionSummary[] }) => void = () => {};
    listWorkspaceSessionsPage.mockImplementation(
      () =>
        new Promise<{ sessions: DaemonSessionSummary[] }>((resolve) => {
          resolveB = resolve;
        }),
    );
    render();
    await flush();
    // The page never landed: absence from the (empty) list proves nothing.
    // ページが一度も届いていない: （空の）一覧に無いことは何も証明しない。
    expect(latest.notReadyCwds).toEqual(['/b']);
    expect(latest.loading).toBe(true);
    resolveB({ sessions: [session('b1', '/b')] });
    await flush();
    expect(latest.notReadyCwds).toEqual([]);
    expect(latest.sessions.map((s) => s.sessionId)).toEqual(['b1']);
  });

  // 【補足】一度成功した後に再取得（reload）が失敗した場合、ストアは古いページを保持して表示を続けるが、
  // それは stale（古い）なので not-ready と扱うことを検証する。
  it('keeps a stale-retained fan-out page not-ready after a failed refresh', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    capabilities = {
      workspaces: [ws('/w', true, true), ws('/b', false, true)],
    };
    let calls = 0;
    listWorkspaceSessionsPage.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) return { sessions: [session('b1', '/b')] };
      throw new Error('refresh failed');
    });
    render();
    await flush();
    // A fresh, complete page: absence can be proven.
    // 新鮮で完全なページ: 「無いこと」を証明できる。
    expect(latest.notReadyCwds).toEqual([]);
    // A failed refresh retains the page but marks it stale: it is no longer a
    // fresh answer from the daemon, so absence from it proves nothing.
    // 再取得に失敗するとページは保持されるが stale と印が付く: もう daemon からの新鮮な回答では
    // ないので、そこに「無い」ことは何も証明しない。
    await act(async () => {
      await latest.reload();
    });
    await flush();
    expect(latest.notReadyCwds).toEqual(['/b']);
    expect(latest.sessions.map((s) => s.sessionId)).toEqual(['b1']);
    warn.mockRestore();
  });

  // 【補足】再取得の進行中（まだエラーも結果も無い）でも、保持中のページは stale なので not-ready と
  // 扱うことを検証する。2 回目以降の取得は永遠に解決しない Promise を返して「進行中」を再現する。
  it('treats a fan-out page mid-refresh as not-ready for its cwd', async () => {
    capabilities = {
      workspaces: [ws('/w', true, true), ws('/b', false, true)],
    };
    let calls = 0;
    listWorkspaceSessionsPage.mockImplementation(() => {
      calls += 1;
      if (calls === 1)
        return Promise.resolve({ sessions: [session('b1', '/b')] });
      return new Promise(() => {});
    });
    render();
    await flush();
    expect(latest.notReadyCwds).toEqual([]);
    // The store marks the retained page stale the moment a refresh starts,
    // with no error yet: absence from it proves nothing until it lands.
    // ストアは再取得を始めた瞬間に（まだエラーが無くても）保持中のページを stale と印付けする:
    // 新しい結果が届くまで、そこに「無い」ことは何も証明しない。
    act(() => {
      void latest.reload();
    });
    expect(latest.notReadyCwds).toEqual(['/b']);
    expect(latest.sessions.map((s) => s.sessionId)).toEqual(['b1']);
  });
});
