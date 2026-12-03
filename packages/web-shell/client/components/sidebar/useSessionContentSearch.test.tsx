/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSessionSearchResult,
} from '@qwen-code/sdk/daemon';
import {
  useSessionContentSearch,
  type SessionContentSearchHit,
} from './useSessionContentSearch';

// 【補足】このファイルの役割: useSessionContentSearch.ts（サイドバー検索ボックスの入力で、デーモンに会話本文の
// 全文検索を依頼するフック。WorkspaceSection.tsx から呼ばれる）のテスト。主な観点:
// - 2 文字未満は検索しない、入力が 300ms 止まってから検索する（デバウンス）、前後の空白は除去する
// - 失敗時は空のヒットに劣化する（サイドバー全体はエラーにしない）
// - 検索語や無効化キー（invalidationKey）が変わったら、古いヒットを 1 フレームたりとも表示しない
// - 古いリクエストの遅れた応答で新しい結果を上書きしない
// - 長すぎる検索語は 200 文字に切り詰め、絵文字のサロゲートペアを途中で切らない
//
// 【補足】React の act() 環境であることを知らせるグローバルフラグ（act 関連の警告を抑える）。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】captured にはフックが直近の描画で返したヒット（sessionId → ヒット）の Map が入る。
let container: HTMLDivElement | null = null;
let root: Root | null = null;
let captured: ReadonlyMap<string, SessionContentSearchHit> | undefined;

// 【補足】本文検索 API だけを持つモック client。`(typeof DaemonClient.prototype)['x']` で本物のメソッドの型を取り出している。
const searchWorkspaceSessions =
  vi.fn<(typeof DaemonClient.prototype)['searchWorkspaceSessions']>();
const client = { searchWorkspaceSessions } as unknown as DaemonClient;

// 【補足】ワークスペース '/work/a' を対象にフックを呼び、戻り値を captured に書き出す検査用コンポーネント。
function TestHost({
  query,
  invalidationKey = 0,
}: {
  query: string;
  invalidationKey?: number | string;
}) {
  captured = useSessionContentSearch(client, '/work/a', query, invalidationKey);
  return null;
}

// 【補足】初回だけ container と React ルートを作り、以後は同じルートへ再描画する（= props の変化として扱われる）。
// 再描画直後のフックの戻り値を返すので、「検索語を変えた瞬間に何が表示されるか」を検証できる。
async function renderHost(query: string, invalidationKey: number | string = 0) {
  if (!container) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  await act(async () => {
    root?.render(React.createElement(TestHost, { query, invalidationKey }));
  });
  if (!captured) throw new Error('hook did not render');
  return captured;
}

// 【補足】偽タイマーをデバウンス時間（300ms）進め、検索の Promise と状態更新を流し切る。
async function advanceDebounce() {
  await act(async () => {
    vi.advanceTimersByTime(300);
  });
  // Flush the search promise and resulting state update.
  // 検索の Promise と、それによる状態更新を流し切る。
  await act(async () => {});
}

// 【補足】各テスト前に captured とモックをリセットし、偽タイマーを有効にする。
beforeEach(() => {
  captured = undefined;
  searchWorkspaceSessions.mockReset();
  vi.useFakeTimers();
});

// 【補足】React ルートをアンマウントして DOM を片付け、本物のタイマーへ戻す。
afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
  vi.useRealTimers();
});

describe('useSessionContentSearch', () => {
  // 【補足】1 文字の入力では API を呼ばず、ヒットは空（1 文字検索は結果が多すぎ、負荷も高いため）。
  it('does not search for queries shorter than two characters', async () => {
    const hits = await renderHost('a');
    await advanceDebounce();

    expect(searchWorkspaceSessions).not.toHaveBeenCalled();
    expect(hits.size).toBe(0);
  });

  // 【補足】デバウンス前は呼ばれず、300ms 後に 1 回だけ、前後の空白を除いた検索語と AbortSignal 付きで呼ばれる。
  // 結果は sessionId をキーとする Map に変換される。
  it('debounces and maps results into hits keyed by session id', async () => {
    const result: DaemonSessionSearchResult = {
      results: [
        {
          session: { sessionId: 's1', workspaceCwd: '/work/a' },
          snippet: '...qdrant...',
        },
      ],
    };
    searchWorkspaceSessions.mockResolvedValue(result);

    await renderHost('  qdrant  ');
    expect(searchWorkspaceSessions).not.toHaveBeenCalled();
    await advanceDebounce();

    expect(searchWorkspaceSessions).toHaveBeenCalledTimes(1);
    expect(searchWorkspaceSessions).toHaveBeenCalledWith(
      '/work/a',
      'qdrant',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(captured?.get('s1')?.snippet).toBe('...qdrant...');
  });

  // 【補足】入力途中（'qd' → 100ms 後に 'qdrant'）では、最後の検索語だけで 1 回だけ検索する。
  it('searches only for the latest query while typing', async () => {
    searchWorkspaceSessions.mockResolvedValue({ results: [] });

    await renderHost('qd');
    await act(async () => {
      vi.advanceTimersByTime(100);
    });
    await renderHost('qdrant');
    await advanceDebounce();

    expect(searchWorkspaceSessions).toHaveBeenCalledTimes(1);
    expect(searchWorkspaceSessions).toHaveBeenCalledWith(
      '/work/a',
      'qdrant',
      expect.anything(),
    );
  });

  // 【補足】API が失敗（例: 古いデーモンで 404）しても例外を投げず、ヒット無しとして扱う。
  it('degrades to empty hits when the request fails', async () => {
    searchWorkspaceSessions.mockRejectedValue(new Error('404'));

    await renderHost('qdrant');
    await advanceDebounce();

    expect(captured?.size).toBe(0);
  });

  // 【補足】前回成功したヒットが残っていても、次の検索が失敗したら古いヒットを表示し続けずに空にする。
  it('clears established hits when a later request fails', async () => {
    searchWorkspaceSessions.mockResolvedValueOnce({
      results: [
        {
          session: { sessionId: 's1', workspaceCwd: '/work/a' },
          snippet: 'hit',
        },
      ],
    });
    await renderHost('qdrant');
    await advanceDebounce();
    expect(captured?.size).toBe(1);

    searchWorkspaceSessions.mockRejectedValueOnce(new Error('500'));
    await renderHost('other');
    await advanceDebounce();

    expect(captured?.size).toBe(0);
  });

  // 【補足】検索語を変えた瞬間（デバウンス待ちの間）に、前の検索語のヒットを新しい検索語の結果として出さない。
  it('resets settled hits as soon as the query changes', async () => {
    searchWorkspaceSessions.mockResolvedValue({
      results: [
        {
          session: { sessionId: 's1', workspaceCwd: '/work/a' },
          snippet: 'hit',
        },
      ],
    });
    await renderHost('qd');
    await advanceDebounce();
    expect(captured?.size).toBe(1);

    // Before the new debounce fires, the previous query's hits must not
    // render under the new query.
    // 新しいデバウンスが発火する前に、前の検索語のヒットを新しい検索語の下で表示してはいけない。
    const changed = await renderHost('qdrant');
    expect(changed.size).toBe(0);
  });

  // 【補足】'qd'（確定済み）→ 'qdrant'（応答待ち）→ 'qd' と戻したとき、以前の 'qd' のヒットをそのまま
  // 復活させない（その間にデータが変わっている可能性があるため、改めて検索し直す）。
  it('resets when the query reverts to a previously settled value', async () => {
    let resolveSecond:
      | ((result: DaemonSessionSearchResult) => void)
      | undefined;
    searchWorkspaceSessions
      .mockResolvedValueOnce({
        results: [
          {
            session: { sessionId: 's1', workspaceCwd: '/work/a' },
            snippet: 'hit',
          },
        ],
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );
    await renderHost('qd');
    await advanceDebounce();
    expect(captured?.size).toBe(1);

    // Move forward with the request still pending, then revert before any
    // new resolution: the settled hit for the reverted value must not be
    // handed straight back.
    // リクエストが保留中のまま先へ進み、何も解決しないうちに元の検索語へ戻す:
    // 戻した検索語について確定済みだったヒットを、そのまま返してはいけない。
    await renderHost('qdrant');
    await advanceDebounce();
    expect(resolveSecond).toBeDefined();
    const reverted = await renderHost('qd');
    expect(reverted.size).toBe(0);
  });

  // 【補足】古いリクエスト（'qd'）と新しいリクエスト（'qdrant'）の応答順を逆転させ、新しい方が先に届いた後に
  // 古い応答が届いても、古い結果（stale）で新しい結果（fresh）を上書きしないことを確認する（競合状態対策）。
  it('ignores a superseded request resolving after the newer one', async () => {
    let resolveFirst: ((result: DaemonSessionSearchResult) => void) | undefined;
    let resolveSecond:
      | ((result: DaemonSessionSearchResult) => void)
      | undefined;
    searchWorkspaceSessions
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );

    await renderHost('qd');
    await advanceDebounce();
    expect(searchWorkspaceSessions).toHaveBeenCalledTimes(1);

    await renderHost('qdrant');
    await advanceDebounce();
    expect(searchWorkspaceSessions).toHaveBeenCalledTimes(2);

    // The newer request resolves first, then the superseded one — its late
    // response must not overwrite the fresh hits.
    // 新しいリクエストが先に解決し、その後に置き換えられた古いリクエストが解決する —
    // 古い方の遅れた応答で新しいヒットを上書きしてはいけない。
    await act(async () => {
      resolveSecond?.({
        results: [
          {
            session: { sessionId: 'fresh', workspaceCwd: '/work/a' },
            snippet: 'fresh',
          },
        ],
      });
    });
    await act(async () => {
      resolveFirst?.({
        results: [
          {
            session: { sessionId: 'stale', workspaceCwd: '/work/a' },
            snippet: 'stale',
          },
        ],
      });
    });

    expect(captured?.has('fresh')).toBe(true);
    expect(captured?.has('stale')).toBe(false);
  });

  // 【補足】250 文字の検索語は、デーモン側ルートの上限に合わせて先頭 200 文字に切り詰めて送る（空白は除去後）。
  it('caps over-long queries at the daemon route limit', async () => {
    searchWorkspaceSessions.mockResolvedValue({
      results: [
        {
          session: { sessionId: 's1', workspaceCwd: '/work/a' },
          snippet: 'hit',
        },
      ],
    });

    await renderHost(` ${'a'.repeat(250)} `);
    await advanceDebounce();

    expect(searchWorkspaceSessions).toHaveBeenCalledWith(
      '/work/a',
      'a'.repeat(200),
      expect.anything(),
    );
    expect(captured?.size).toBe(1);
  });

  // 【補足】JS の文字列長は UTF-16 のコード単位で数えるため、絵文字（🚀）は 2 単位（サロゲートペア）になる。
  // 199 文字 + 🚀 の場合、200 単位目で切るとペアの片割れだけが残るので、その絵文字ごと落として 199 文字で送る。
  it('drops a lead surrogate straddling the query cap instead of slicing mid-pair', async () => {
    searchWorkspaceSessions.mockResolvedValue({
      results: [
        {
          session: { sessionId: 's1', workspaceCwd: '/work/a' },
          snippet: 'hit',
        },
      ],
    });

    await renderHost(`${'a'.repeat(199)}${'🚀'.repeat(5)}`);
    await advanceDebounce();

    // Slicing at code unit 200 would cut the first rocket's surrogate pair
    // and send a corrupted (U+FFFD) query the daemon can't match.
    // コード単位 200 で切ると最初のロケット絵文字のサロゲートペアが分断され、壊れた（U+FFFD = 置換文字の）
    // 検索語が送られてしまい、デーモン側で一致しなくなる。
    expect(searchWorkspaceSessions).toHaveBeenCalledWith(
      '/work/a',
      'a'.repeat(199),
      expect.anything(),
    );
    expect(captured?.size).toBe(1);
  });

  // 【補足】末尾に空白を足しただけの編集は、空白除去後の検索語が同じなので、ヒットを消さず再検索もしない。
  it('ignores whitespace-only edits after hits settle', async () => {
    searchWorkspaceSessions.mockResolvedValue({
      results: [
        {
          session: { sessionId: 's1', workspaceCwd: '/work/a' },
          snippet: 'hit',
        },
      ],
    });
    await renderHost('qdrant');
    await advanceDebounce();
    expect(captured?.size).toBe(1);
    expect(searchWorkspaceSessions).toHaveBeenCalledTimes(1);

    // The trimmed query is unchanged: no blanking, no redundant refetch.
    // 空白除去後の検索語は変わっていない: 表示を空にせず、無駄な再取得もしない。
    const spaced = await renderHost('qdrant ');
    await advanceDebounce();
    expect(spaced.size).toBe(1);
    expect(searchWorkspaceSessions).toHaveBeenCalledTimes(1);
  });

  // 【補足】「新しい検索語」と「古い検索語のヒット」の組み合わせが、一度も画面に確定（commit）されないことを確認する。
  // useLayoutEffect は DOM 反映直後・描画前に同期実行されるので、確定したすべての描画を漏れなく記録できる。
  // フック内で useEffect（描画後に実行）を使って古いヒットをリセットする実装だと、1 フレームだけ古い結果が
  // 見えてしまうため、それを検出するテストになっている。
  it('never commits a render pairing a changed query with settled hits', async () => {
    const committed: Array<[string, number]> = [];
    function RecordingHost({ query }: { query: string }) {
      const hits = useSessionContentSearch(client, '/work/a', query);
      // A layout effect observes committed renders before passive effects
      // run — a passive-effect reset would still paint one stale frame.
      // レイアウトエフェクト（useLayoutEffect）は、パッシブエフェクト（useEffect）が実行される前に確定済みの描画を観測する —
      // パッシブエフェクトでリセットする実装では、古いフレームが 1 回描画されてしまう。
      React.useLayoutEffect(() => {
        committed.push([query, hits.size]);
      });
      return null;
    }
    searchWorkspaceSessions.mockResolvedValue({
      results: [
        {
          session: { sessionId: 's1', workspaceCwd: '/work/a' },
          snippet: 'hit',
        },
      ],
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(React.createElement(RecordingHost, { query: 'qd' }));
    });
    await advanceDebounce();
    expect(committed).toContainEqual(['qd', 1]);

    await act(async () => {
      root?.render(React.createElement(RecordingHost, { query: 'qdrant' }));
    });

    expect(committed.some(([query]) => query === 'qdrant')).toBe(true);
    for (const [query, size] of committed) {
      if (query === 'qdrant') expect(size).toBe(0);
    }
  });

  // 【補足】検索語を空にしたら即座にヒットも空になる。
  it('clears hits when the query is cleared', async () => {
    searchWorkspaceSessions.mockResolvedValue({
      results: [
        {
          session: { sessionId: 's1', workspaceCwd: '/work/a' },
          snippet: 'hit',
        },
      ],
    });

    await renderHost('qdrant');
    await advanceDebounce();
    expect(captured?.size).toBe(1);

    const cleared = await renderHost('');
    expect(cleared.size).toBe(0);
  });

  // 【補足】invalidationKey（再読み込みトークン）が増えたら、確定済みヒットを即座に消して本文検索をやり直す。
  // 削除・アーカイブされたセッションが検索結果に残り続けないようにするため。
  it('invalidates settled hits when the reload token bumps', async () => {
    searchWorkspaceSessions.mockResolvedValue({
      results: [
        {
          session: { sessionId: 's1', workspaceCwd: '/work/a' },
          snippet: 'hit',
        },
      ],
    });
    await renderHost('qdrant', 0);
    await advanceDebounce();
    expect(captured?.size).toBe(1);

    // A catalog mutation (delete/archive) bumps the token: hits blank
    // immediately and the refetch observes the session is gone.
    // カタログの変更（削除/アーカイブ）でトークンが増える: ヒットは即座に空になり、
    // 再取得でそのセッションが消えたことが反映される。
    searchWorkspaceSessions.mockResolvedValue({ results: [] });
    const bumped = await renderHost('qdrant', 1);
    expect(bumped.size).toBe(0);
    await advanceDebounce();

    expect(searchWorkspaceSessions).toHaveBeenCalledTimes(2);
    expect(captured?.size).toBe(0);
  });

  // 【補足】invalidationKey にはカタログの構成を表す文字列キー（例: '0:a|s1'）も渡せる。ポーリングで
  // セッション s1 がカタログから消えたことが分かりキーが変わった場合も、同様にヒットを消して再検索する。
  it('invalidates settled hits when the catalog membership key changes', async () => {
    searchWorkspaceSessions.mockResolvedValue({
      results: [
        {
          session: { sessionId: 's1', workspaceCwd: '/work/a' },
          snippet: 'hit',
        },
      ],
    });
    await renderHost('qdrant', '0:a|s1');
    await advanceDebounce();
    expect(captured?.size).toBe(1);

    // A poll-observed membership change (no handler token bump): s1 left
    // the catalog, so the composite key changes and hits blank + refetch.
    // ポーリングで観測された構成の変化（操作ハンドラによるトークン増加は無い）: s1 がカタログから外れたので
    // 複合キーが変わり、ヒットは空になって再取得される。
    searchWorkspaceSessions.mockResolvedValue({ results: [] });
    const bumped = await renderHost('qdrant', '0:a');
    expect(bumped.size).toBe(0);
    await advanceDebounce();

    expect(searchWorkspaceSessions).toHaveBeenCalledTimes(2);
    expect(captured?.size).toBe(0);
  });
});
