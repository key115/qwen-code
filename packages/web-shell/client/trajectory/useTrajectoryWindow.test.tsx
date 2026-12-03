// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { TrajectoryLiveContext } from './trajectory-live-context';
import {
  createTrajectoryLiveStore,
  type TrajectoryLiveStore,
} from './trajectory-live-store';
import { createTrajectoryPageLoader } from './transcriptPageLoader';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonHttpError, type DaemonEvent } from '@qwen-code/sdk/daemon';
import {
  useTrajectoryWindow,
  type TrajectoryPageLoader,
  type TrajectoryPageResult,
  type TrajectoryWindow,
} from './useTrajectoryWindow';

// 【補足】このファイルの役割: trajectory/useTrajectoryWindow.ts の React フック useTrajectoryWindow() のテスト。
// trajectory（軌跡）= セッションの実行履歴（ユーザー発言・LLM リクエスト・ツール呼び出しなど）を
// 時系列の行（rows）として見せるビューで、components/artifacts/TrajectoryPanel.tsx が使う。
// daemon のトランスクリプト（会話記録）はページ単位でしか読めないため、このフックは:
//   1. カーソルなしで最新ページを読み、nextCursor をたどってより古いページを最大 maxPages 枚まで読む
//      （これを「walk back（さかのぼり）」と呼ぶ）。
//   2. 全ページが揃ってから古い順に連結（fold）して一度に描画する（途中経過は描画しない）。
//   3. older() / newer() で履歴のさらに古い/新しい「窓（window）」へ移動する。移動先のカーソルは
//      ブックマークとして保持し、件数（bookmarkLimit）と文字数（cursorBudget）に上限がある。
//   4. refresh() / retry() / ローダー（セッション）切り替え時は、古い応答を世代管理で破棄する
//      （daemon クライアントに中断 API がないため、遅れて届いた応答は「受け取って捨てる」）。
// テストでは、ページを返す loader を vi.fn でモックし、deferred（後から解決できる Promise）で
// 応答のタイミングを細かく制御して、競合状態（race condition）を再現している。

// 【補足】React に「テスト環境で act() を使っている」と知らせるフラグ。これがないと act の警告が出る。
// act() は state 更新やエフェクトを同期的に処理し切ってから検証に進むための React のテスト用関数。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】外部から resolve/reject できる Promise（Java の CompletableFuture に近い）。
// ローダーの応答を任意のタイミングで返し、「応答待ちの間に別操作が起きた」状況を作るのに使う。
interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// 【補足】daemon が送るイベントの最小限の偽物を作るヘルパー群。
// userText: ユーザー発言（trajectory では 'user' 行になる）、requestFrame: LLM リクエストの所要時間情報
// （'request' 行になる）、page: ローダーが返す 1 ページ分の結果（既定は hasMore: false = これが最古）。
function userText(text: string, recordId: string): DaemonEvent {
  return {
    v: 1,
    type: 'session_update',
    data: {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text },
      _meta: {
        qwenTranscript: {
          sourceRecordIds: [recordId],
          segmentId: `${recordId}:0`,
        },
        'qwen.session.recordId': recordId,
      },
    },
  } as unknown as DaemonEvent;
}

function requestFrame(recordId: string, durationMs: number): DaemonEvent {
  return {
    v: 1,
    type: 'session_update',
    data: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: {
        timing: { kind: 'request', durationMs, status: 'ok' },
        'qwen.session.recordId': recordId,
      },
    },
  } as unknown as DaemonEvent;
}

function page(
  events: readonly DaemonEvent[],
  extra: Partial<TrajectoryPageResult> = {},
): TrajectoryPageResult {
  return { events, hasMore: false, ...extra };
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

// 【補足】フックを実際に React で描画して結果を取り出すためのテスト用ハーネス。
// フックはコンポーネントの中でしか呼べないので、何も描画しない Probe コンポーネントの中で呼び、
// 最新の戻り値を latest 変数に保存する。liveStore を渡すとライブ更新用 Context で包む。
// 戻り値: latest() で最新のフック結果、rerender() で別のローダー（＝別セッション）に切り替えて再描画。
function render(
  loadPage: TrajectoryPageLoader | undefined,
  options?: {
    pageSize?: number;
    maxPages?: number;
    bookmarkLimit?: number;
    cursorBudget?: number;
    liveStore?: TrajectoryLiveStore;
  },
): {
  latest: () => TrajectoryWindow;
  rerender: (next: TrajectoryPageLoader | undefined) => void;
} {
  let latest: TrajectoryWindow | undefined;
  function Probe({ loader }: { loader: TrajectoryPageLoader | undefined }) {
    latest = useTrajectoryWindow(loader, options);
    return null;
  }
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      options?.liveStore ? (
        <TrajectoryLiveContext.Provider value={options.liveStore}>
          <Probe loader={loadPage} />
        </TrajectoryLiveContext.Provider>
      ) : (
        <Probe loader={loadPage} />
      ),
    );
  });
  return {
    latest: () => latest!,
    rerender: (next) => {
      act(() => {
        root!.render(<Probe loader={next} />);
      });
    },
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  if (root) {
    const current = root;
    act(() => current.unmount());
  }
  container?.remove();
  root = null;
  container = null;
});

describe('useTrajectoryWindow', () => {
  // 【補足】ローダーを切り替えた直後の描画（リセット用の useEffect が走る前）で、前のローダーの
  // ページを表示してしまわないことを確認する。全描画フレームを frames に記録し、second ローダーで
  // 描画されたフレームがすべて「未表示・ready でない・0 ページ」であることを見る。
  // これがないと、一瞬だけ別セッションの履歴が表示されるちらつきが起きる。
  it('does not project previous-loader pages during the render before its reset effect', async () => {
    const first = vi.fn(async () => page([userText('first', 'first')]));
    const pending = deferred<TrajectoryPageResult>();
    const second = vi.fn(() => pending.promise);
    const frames: Array<{
      loader: TrajectoryPageLoader;
      trajectory: TrajectoryWindow['trajectory'];
      status: TrajectoryWindow['status'];
      loadedPages: number;
    }> = [];
    function Probe({ loader }: { loader: TrajectoryPageLoader }) {
      const state = useTrajectoryWindow(loader);
      frames.push({
        loader,
        trajectory: state.trajectory,
        status: state.status,
        loadedPages: state.loadedPages,
      });
      return null;
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root!.render(<Probe loader={first} />));
    expect(frames.some((frame) => frame.trajectory !== undefined)).toBe(true);
    act(() => root!.render(<Probe loader={second} />));
    expect(
      frames
        .filter((frame) => frame.loader === second)
        .every(
          (frame) =>
            frame.trajectory === undefined &&
            frame.status !== 'ready' &&
            frame.loadedPages === 0,
        ),
    ).toBe(true);
  });

  // 【補足】過去の窓（history モード）を見ている間に、ライブストア（リアルタイムでイベントを受ける
  // trajectory-live-store）でリプレイ完了や欠落（gap）による無効化が起きても、表示中の窓と
  // ナビゲーション版数は変わらず、余計な再読み込みもしないことを確認する。
  // ライフサイクル状態だけは 'stale'（最新ではない）になる。
  it('keeps the history window and navigation stable across live events and recovery', async () => {
    const store = createTrajectoryLiveStore();
    const owner = {};
    store.begin(owner, {
      sessionId: 's',
      scope: 'scope',
      epoch: 'epoch',
      events: [],
      incomplete: false,
    });
    const read = vi.fn(async (_id: string, opts: { cursor?: string }) =>
      opts.cursor
        ? page([userText('old', 'old')])
        : page([userText('new', 'new')], { hasMore: true, nextCursor: 'old' }),
    );
    const loader = createTrajectoryPageLoader(
      { getSessionTranscriptPage: read },
      's',
      'scope',
    );
    const view = render(loader, { maxPages: 1, liveStore: store });
    await act(async () => {});
    act(() => view.latest().older());
    await act(async () => {});
    const previous = view.latest();
    act(() =>
      store.ingest(owner, { v: 1, type: 'replay_complete', data: {} }, 'epoch'),
    );
    act(() => store.invalidate(owner, 'gap'));
    expect(view.latest().trajectory).toBe(previous.trajectory);
    expect(view.latest().navigationVersion).toBe(previous.navigationVersion);
    expect(view.latest().mode).toBe('history');
    expect(view.latest().lifecycle.status).toBe('stale');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('asks for nothing without a loader', async () => {
    const view = render(undefined);
    await act(async () => {});

    expect(view.latest().status).toBe('idle');
    expect(view.latest().trajectory).toBeUndefined();
  });

  // 【補足】マウント時に最新ページを 1 回だけ読み（既定の 1 ページ 250 件）、行に変換して ready になる。
  it('folds the newest page on mount', async () => {
    const loadPage = vi.fn(async () =>
      page([userText('go', 'rec-1'), requestFrame('rec-2', 1200)]),
    );
    const view = render(loadPage);
    await act(async () => {});

    expect(loadPage).toHaveBeenCalledTimes(1);
    expect(loadPage.mock.calls[0]![0]).toEqual({ limit: 250 });
    expect(view.latest().status).toBe('ready');
    expect(view.latest().truncated).toBe(false);
    expect(view.latest().trajectory?.rows.map((row) => row.kind)).toEqual([
      'user',
      'request',
    ]);
  });

  // 【補足】hasMore: true なのに nextCursor がないのは daemon 側のプロトコル違反。読めたページは表示するが、
  // それ以上さかのぼれないので 'protocol' エラーとして示し、older ボタンを無効化する。
  it('keeps a readable page but blocks navigation when more history has no cursor', async () => {
    const loadPage = vi.fn(async () =>
      page([userText('newest', 'rec-1')], { hasMore: true }),
    );
    const view = render(loadPage);
    await act(async () => {});

    expect(view.latest().truncated).toBe(true);
    expect(view.latest().status).toBe('ready');
    expect(view.latest().navigationError ?? view.latest().olderFailure).toEqual(
      {
        kind: 'protocol',
      },
    );
    expect(view.latest().canOlder).toBe(false);
    expect(view.latest().trajectory?.rows).toHaveLength(1);
    expect(loadPage).toHaveBeenCalledTimes(1);
  });

  // 【補足】初回表示時のさかのぼり読み込み（最新ページ → nextCursor で古いページへ）の挙動を検証する。
  describe('walking back', () => {
    /** Pages keyed by the cursor that asks for them; `''` is the newest. （それを要求するカーソルをキーにしたページ集。`''` が最新ページ） */
    // 【補足】値が Error ならそのカーソルの読み込みで例外を投げる。未定義のカーソルも例外にして、
    // 想定外の読み込みをテスト失敗として検出できるようにしている。
    function chain(
      pages: Record<string, TrajectoryPageResult | Error>,
    ): TrajectoryPageLoader & ReturnType<typeof vi.fn> {
      return vi.fn(async ({ cursor }: { limit: number; cursor?: string }) => {
        const entry = pages[cursor ?? ''];
        if (entry === undefined) throw new Error(`no page at ${cursor}`);
        if (entry instanceof Error) throw entry;
        return entry;
      });
    }

    // 【補足】描画された行のうちユーザー発言の本文だけを取り出す（並び順の検証用）。
    function promptTexts(window: TrajectoryWindow): string[] {
      return window
        .trajectory!.rows.filter((row) => row.kind === 'user')
        .map((row) => (row.kind === 'user' ? row.block.text : ''));
    }

    it('follows each cursor and folds the pages oldest first', async () => {
      const loadPage = chain({
        '': page([userText('newest', 'rec-3')], {
          hasMore: true,
          nextCursor: 'c1',
        }),
        c1: page([userText('middle', 'rec-2')], {
          hasMore: true,
          nextCursor: 'c2',
        }),
        c2: page([userText('oldest', 'rec-1')]),
      });
      const statuses: string[] = [];
      let latest: TrajectoryWindow | undefined;
      function Probe() {
        latest = useTrajectoryWindow(loadPage);
        statuses.push(`${latest.status}:${latest.trajectory ? 'drawn' : '-'}`);
        return null;
      }
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => {
        root!.render(<Probe />);
      });
      await act(async () => {});

      expect(loadPage.mock.calls.map((call) => call[0])).toEqual([
        { limit: 250 },
        { limit: 250, cursor: 'c1' },
        { limit: 250, cursor: 'c2' },
      ]);
      expect(promptTexts(latest!)).toEqual(['oldest', 'middle', 'newest']);
      expect(latest!.truncated).toBe(false);
      expect(latest!.loadedPages).toBe(3);
      // Drawn once, whole: no render shows a window that later grows above
      // the rows already on screen.
      // （訳）一度に丸ごと描画する: 既に画面にある行の上に、後から行が増えていくような窓を描画することはない。
      // 【補足】statuses には描画ごとの「状態:描画有無」が記録される。最初に描画されたフレームが
      // ready であり、それ以前は未描画、それ以降はすべて ready であることを確認している。
      const firstDrawn = statuses.findIndex((entry) => entry.endsWith('drawn'));
      expect(statuses[firstDrawn]).toBe('ready:drawn');
      expect(statuses.slice(0, firstDrawn).every((e) => e.endsWith(':-'))).toBe(
        true,
      );
      expect(statuses.filter((e) => e.startsWith('ready')).length).toBe(
        statuses.length - firstDrawn,
      );
    });

    it('draws nothing until the walk ends, counting pages as it goes', async () => {
      const oldest = deferred<TrajectoryPageResult>();
      const loadPage = vi.fn(async ({ cursor }: { cursor?: string }) => {
        if (cursor === 'c2') return oldest.promise;
        if (cursor === 'c1') {
          return page([userText('middle', 'rec-2')], {
            hasMore: true,
            nextCursor: 'c2',
          });
        }
        return page([userText('newest', 'rec-3')], {
          hasMore: true,
          nextCursor: 'c1',
        });
      });
      const view = render(loadPage);
      await act(async () => {});

      // Two pages are in and a third is on its way: showing the two now would
      // mean putting the third above rows the reader can already see.
      // （訳）2 ページが届き、3 ページ目が読み込み中。ここで 2 ページ分を表示すると、読み手が
      // 既に見ている行の上に 3 ページ目を差し込むことになってしまう（読んでいる位置がずれる）。
      expect(loadPage).toHaveBeenCalledTimes(3);
      expect(view.latest().status).toBe('loading');
      expect(view.latest().loadedPages).toBe(2);
      expect(view.latest().trajectory).toBeUndefined();

      await act(async () => {
        oldest.resolve(page([userText('oldest', 'rec-1')]));
      });
      expect(view.latest().status).toBe('ready');
      expect(view.latest().loadedPages).toBe(3);
      expect(promptTexts(view.latest())).toEqual([
        'oldest',
        'middle',
        'newest',
      ]);
    });

    it('stops at the page cap and says history is left', async () => {
      const pages: Record<string, TrajectoryPageResult> = {};
      for (let i = 0; i < 6; i += 1) {
        pages[i === 0 ? '' : `c${i}`] = page(
          [userText(`page ${i}`, `rec-${i}`)],
          { hasMore: true, nextCursor: `c${i + 1}` },
        );
      }
      const loadPage = chain(pages);
      const view = render(loadPage, { maxPages: 3 });
      await act(async () => {});

      expect(loadPage).toHaveBeenCalledTimes(3);
      expect(view.latest().loadedPages).toBe(3);
      expect(view.latest().truncated).toBe(true);
      expect(promptTexts(view.latest())).toEqual([
        'page 2',
        'page 1',
        'page 0',
      ]);
    });

    it('stops at the default cap of four pages', async () => {
      const pages: Record<string, TrajectoryPageResult> = {};
      for (let i = 0; i < 6; i += 1) {
        pages[i === 0 ? '' : `c${i}`] = page(
          [userText(`page ${i}`, `rec-${i}`)],
          { hasMore: true, nextCursor: `c${i + 1}` },
        );
      }
      const loadPage = chain(pages);
      render(loadPage);
      await act(async () => {});

      expect(loadPage).toHaveBeenCalledTimes(4);
    });

    // 【補足】以下はさかのぼり途中の失敗の扱い: 古いページが読めなくても新しい側のページは表示する。
    // ただし partial（途中までしか取れなかった）ページは穴の空いた履歴になるので連結しない。
    // 最新ページ自体が読めなければさかのぼらない。retry では窓全体を作り直す。
    it('keeps the newer pages when an older one cannot be read', async () => {
      const loadPage = chain({
        '': page([userText('newest', 'rec-3')], {
          hasMore: true,
          nextCursor: 'c1',
        }),
        c1: page([userText('middle', 'rec-2')], {
          hasMore: true,
          nextCursor: 'c2',
        }),
        c2: new Error('socket hang up'),
      });
      const view = render(loadPage);
      await act(async () => {});

      expect(view.latest().status).toBe('ready');
      expect(view.latest().error).toBeUndefined();
      expect(view.latest().olderFailure).toEqual({
        kind: 'unreadable',
        message: 'socket hang up',
      });
      expect(view.latest().truncated).toBe(true);
      expect(promptTexts(view.latest())).toEqual(['middle', 'newest']);
      expect(loadPage).toHaveBeenCalledTimes(3);
    });

    it('leaves a partial older page out rather than folding its hole', async () => {
      const loadPage = chain({
        '': page([userText('newest', 'rec-2')], {
          hasMore: true,
          nextCursor: 'c1',
        }),
        c1: page([userText('half of it', 'rec-1')], {
          partial: true as const,
          hasMore: true,
          nextCursor: 'c2',
        }),
      });
      const view = render(loadPage);
      await act(async () => {});

      expect(view.latest().olderFailure).toEqual({ kind: 'partial' });
      expect(promptTexts(view.latest())).toEqual(['newest']);
      expect(loadPage).toHaveBeenCalledTimes(2);
    });

    it('does not walk back from a newest page it could not read', async () => {
      const loadPage = chain({
        '': page([], {
          replayError: 'Replay conversion failed for this page',
          hasMore: true,
          nextCursor: 'c1',
        }),
        c1: page([userText('older', 'rec-1')]),
      });
      const view = render(loadPage);
      await act(async () => {});

      expect(view.latest().status).toBe('error');
      expect(loadPage).toHaveBeenCalledTimes(1);
    });

    it('rebuilds the whole window on retry after an older page failed', async () => {
      let olderFails = true;
      const loadPage = vi.fn(async ({ cursor }: { cursor?: string }) => {
        if (!cursor) {
          return page([userText('newest', 'rec-2')], {
            hasMore: true,
            nextCursor: 'c1',
          });
        }
        if (olderFails) throw new Error('down');
        return page([userText('oldest', 'rec-1')]);
      });
      const view = render(loadPage);
      await act(async () => {});
      expect(view.latest().olderFailure).toBeDefined();

      olderFails = false;
      await act(async () => {
        view.latest().refresh();
      });

      expect(view.latest().olderFailure).toBeUndefined();
      expect(view.latest().truncated).toBe(false);
      expect(promptTexts(view.latest())).toEqual(['oldest', 'newest']);
    });

    // 【補足】さかのぼり中に refresh されたら、古い walk は応答が届いても状態を書き換えず、
    // 次のページも要求しない（世代管理で破棄）。
    it('abandons a walk that a refresh superseded', async () => {
      const staleOlder = deferred<TrajectoryPageResult>();
      let round = 0;
      const loadPage = vi.fn(async ({ cursor }: { cursor?: string }) => {
        if (!cursor) {
          round += 1;
          return page([userText(`newest ${round}`, `rec-n${round}`)], {
            hasMore: true,
            nextCursor: `c-${round}`,
          });
        }
        if (cursor === 'c-1') return staleOlder.promise;
        return page([userText('fresh older', 'rec-o2')]);
      });
      const view = render(loadPage);
      await act(async () => {});
      expect(loadPage).toHaveBeenCalledTimes(2);

      await act(async () => {
        view.latest().refresh();
      });
      expect(loadPage).toHaveBeenCalledTimes(4);
      const settled = view.latest();

      await act(async () => {
        staleOlder.resolve(
          page([userText('stale older', 'rec-o1')], {
            hasMore: true,
            nextCursor: 'c-stale',
          }),
        );
      });

      // The old walk neither writes nor asks for the page after its reply.
      // （訳）古い walk は、応答を受け取った後に状態を書き込むことも、その次のページを要求することもしない。
      expect(loadPage).toHaveBeenCalledTimes(4);
      expect(view.latest().loadedPages).toBe(settled.loadedPages);
      expect(promptTexts(view.latest())).toEqual(['fresh older', 'newest 2']);
    });

    // 【補足】アンマウント（画面から消えた）後に応答が届いても state を更新しない。console.error を
    // スパイしているのは、アンマウント後の更新で React が出す警告がないことを確かめるため。
    it('abandons a walk when the component unmounts', async () => {
      const older = deferred<TrajectoryPageResult>();
      const loadPage = vi.fn(async ({ cursor }: { cursor?: string }) =>
        cursor
          ? older.promise
          : page([userText('newest', 'rec-2')], {
              hasMore: true,
              nextCursor: 'c1',
            }),
      );
      render(loadPage);
      await act(async () => {});

      const current = root!;
      act(() => current.unmount());
      root = null;

      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      await act(async () => {
        older.resolve(
          page([userText('older', 'rec-1')], {
            hasMore: true,
            nextCursor: 'c2',
          }),
        );
      });
      expect(errors).not.toHaveBeenCalled();
      expect(loadPage).toHaveBeenCalledTimes(2);
    });

    it('keeps the whole window when a refresh of the newest page fails', async () => {
      let newestFails = false;
      const loadPage = vi.fn(async ({ cursor }: { cursor?: string }) => {
        if (!cursor) {
          if (newestFails) throw new Error('down');
          return page([userText('newest', 'rec-2')], {
            hasMore: true,
            nextCursor: 'c1',
          });
        }
        return page([userText('oldest', 'rec-1')]);
      });
      const view = render(loadPage);
      await act(async () => {});

      newestFails = true;
      await act(async () => {
        view.latest().refresh();
      });

      expect(view.latest().status).toBe('error');
      expect(promptTexts(view.latest())).toEqual(['oldest', 'newest']);
      expect(view.latest().loadedPages).toBe(2);
    });
  });

  it('replaces the page on refresh rather than adding to it', async () => {
    let body = 'first';
    const loadPage = vi.fn(async () => page([userText(body, 'rec-1')]));
    const view = render(loadPage);
    await act(async () => {});
    expect(view.latest().trajectory!.rows).toHaveLength(1);

    body = 'second';
    await act(async () => {
      view.latest().refresh();
    });

    // Page boundaries are picked per request, so a fresh page and the held one
    // overlap by an unknown amount and cannot be joined without dropping or
    // repeating records.
    // （訳）ページの境界はリクエストごとに決まるので、新しく読んだページと保持中のページがどれだけ
    // 重なるかは分からず、記録を落としたり重複させたりせずに連結することはできない。
    // 【補足】だから refresh は追記ではなく置き換えになる。
    const rows = view.latest().trajectory!.rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.kind === 'user' && rows[0]!.block.text).toBe('second');
  });

  it('drops a reply that a refresh has already superseded', async () => {
    const stale = deferred<TrajectoryPageResult>();
    let first = true;
    const loadPage = vi.fn(async () => {
      if (first) {
        first = false;
        return stale.promise;
      }
      return page([userText('fresh', 'rec-2')]);
    });
    const view = render(loadPage);
    await act(async () => {});

    await act(async () => {
      view.latest().refresh();
    });
    await act(async () => {
      stale.resolve(page([userText('stale', 'rec-1')]));
    });

    const rows = view.latest().trajectory!.rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.kind === 'user' && rows[0]!.block.text).toBe('fresh');
  });

  it('drops a failure that a refresh has already superseded', async () => {
    const stale = deferred<TrajectoryPageResult>();
    let first = true;
    const loadPage = vi.fn(async () => {
      if (first) {
        first = false;
        return stale.promise;
      }
      return page([userText('fresh', 'rec-2')]);
    });
    const view = render(loadPage);
    await act(async () => {});

    await act(async () => {
      view.latest().refresh();
    });
    await act(async () => {
      stale.reject(new Error('socket hang up'));
    });

    // The read that failed is not the one on screen, so its error is not
    // this window's to report.
    // （訳）失敗した読み込みは画面に出ているものではないので、そのエラーはこの窓が報告すべきものではない。
    expect(view.latest().status).toBe('ready');
    expect(view.latest().error).toBeUndefined();
  });

  it('drops a reply that arrives after the loader changed', async () => {
    const stale = deferred<TrajectoryPageResult>();
    const first: TrajectoryPageLoader = vi.fn(async () => stale.promise);
    const second: TrajectoryPageLoader = vi.fn(async () =>
      page([userText('second session', 'rec-9')]),
    );
    const view = render(first);
    await act(async () => {});

    view.rerender(second);
    await act(async () => {});
    await act(async () => {
      stale.resolve(page([userText('first session', 'rec-1')]));
    });

    const rows = view.latest().trajectory!.rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.kind === 'user' && rows[0]!.block.text).toBe(
      'second session',
    );
  });

  it("drops the previous loader's page when the loader changes", async () => {
    const first: TrajectoryPageLoader = vi.fn(async () =>
      page([userText('first session', 'rec-1')]),
    );
    const failing = deferred<TrajectoryPageResult>();
    const second: TrajectoryPageLoader = vi.fn(async () => failing.promise);
    const view = render(first);
    await act(async () => {});
    expect(view.latest().trajectory!.rows).toHaveLength(1);

    view.rerender(second);
    await act(async () => {
      failing.reject(new Error('second session is unreadable'));
    });

    // A different loader is a different session. Holding the old rows is what
    // `refresh` does, and doing it here would leave one session's trajectory
    // on screen underneath another session's error.
    // （訳）ローダーが違えば別のセッション。古い行を保持するのは `refresh` の動作だが、ここでそれをすると、
    // 別セッションのエラー表示の下に、元のセッションの trajectory が残ってしまう。
    expect(view.latest().trajectory).toBeUndefined();
    expect(view.latest().error).toEqual({
      kind: 'unreadable',
      message: 'second session is unreadable',
    });
  });

  it('reads again after a failure', async () => {
    let calls = 0;
    const loadPage: TrajectoryPageLoader = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error('down');
      return page([userText('recovered', 'rec-1')]);
    });
    const view = render(loadPage);
    await act(async () => {});
    expect(view.latest().error).toEqual({
      kind: 'unreadable',
      message: 'down',
    });

    await act(async () => view.latest().refresh());

    expect(view.latest().trajectory!.rows).toHaveLength(1);
    expect(view.latest().error).toBeUndefined();
  });

  it('keeps the held window when a page cannot be read', async () => {
    let fail = false;
    const loadPage = vi.fn(async () =>
      fail
        ? page([], { replayError: 'Replay conversion failed for this page' })
        : page([userText('kept', 'rec-1')]),
    );
    const view = render(loadPage);
    await act(async () => {});

    fail = true;
    await act(async () => {
      view.latest().refresh();
    });

    expect(view.latest().status).toBe('error');
    expect(view.latest().error).toEqual({
      kind: 'unreadable',
      message: 'Replay conversion failed for this page',
    });
    expect(view.latest().trajectory!.rows).toHaveLength(1);
  });

  it('names a partial page as a kind rather than a word', async () => {
    const loadPage = vi.fn(async () =>
      page([userText('half', 'rec-1')], { partial: true as const }),
    );
    const view = render(loadPage);
    await act(async () => {});

    // `partial` is a flag on the page, not a sentence; carrying it as a kind
    // keeps the literal out of the message the reader is shown.
    // （訳）`partial` はページに付くフラグであって文章ではない。種別（kind）として運ぶことで、
    // 読み手に見せるメッセージに 'partial' という生の単語が出ないようにする（表示文言は UI 側で翻訳する）。
    expect(view.latest().error).toEqual({ kind: 'partial' });
  });

  it('reports a partial page as an error rather than folding a prefix', async () => {
    const loadPage = vi.fn(async () =>
      page([userText('half', 'rec-1')], { partial: true as const }),
    );
    const view = render(loadPage);
    await act(async () => {});

    expect(view.latest().status).toBe('error');
    expect(view.latest().trajectory).toBeUndefined();
  });

  it('surfaces a rejected fetch', async () => {
    const loadPage = vi.fn(async () => {
      throw new Error('daemon unreachable');
    });
    const view = render(loadPage);
    await act(async () => {});

    expect(view.latest().status).toBe('error');
    expect(view.latest().error).toEqual({
      kind: 'unreadable',
      message: 'daemon unreachable',
    });
  });

  it('does not write state after unmount', async () => {
    const pending = deferred<TrajectoryPageResult>();
    const loadPage = vi.fn(async () => pending.promise);
    render(loadPage);
    await act(async () => {});

    const current = root!;
    act(() => current.unmount());
    root = null;

    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await act(async () => {
      pending.resolve(page([userText('late', 'rec-1')]));
    });
    expect(errors).not.toHaveBeenCalled();
  });

  // 【補足】older() / newer() による履歴の窓移動と、その上限・エラー処理を検証する。
  // 用語: 窓（window）= 一度に表示する連続ページ群（最大 maxPages 枚）、ブックマーク = 戻るために
  // 覚えておく各窓の開始カーソル、navigationVersion = 窓が切り替わるたびに増える版数
  // （UI はこれでスクロール位置をリセットするかを判断する【推測】）。
  describe('bounded historical windows', () => {
    function texts(window: TrajectoryWindow): string[] {
      return window.trajectory!.rows.flatMap((row) =>
        row.kind === 'user' ? [row.block.text] : [],
      );
    }

    // 【補足】count ページの履歴を持つ偽ローダー。カーソル 'cN' で N 番目（0 が最新）のページを返す。
    function history(count = 8) {
      return vi.fn(async ({ cursor }: { limit: number; cursor?: string }) => {
        const index = cursor === undefined ? 0 : Number(cursor.slice(1));
        if (!Number.isInteger(index) || index < 0 || index >= count)
          throw new Error(`Unexpected cursor ${cursor}`);
        return page([userText(`page ${index}`, `rec-${index}`)], {
          hasMore: index + 1 < count,
          ...(index + 1 < count ? { nextCursor: `c${index + 1}` } : {}),
        });
      });
    }

    // 【補足】6 ページの履歴を 2 ページずつの窓で移動する例:
    //   最新窓 [1,0] → older → [3,2]（ブックマーク 1）→ older → [5,4]（ブックマーク 2）
    //   → newer → [3,2]（保存したカーソル c2 から読み直す）→ older → [5,4]。
    // newer で最新窓 [1,0] には戻らない（最新はカーソルで指定できず、戻るなら refresh を使う）。
    // 最後に loader の呼び出し順を確認し、余計な読み込みがないことを検証している。
    it('loads whole consecutive segments and returns only to cursor-addressed history', async () => {
      const loadPage = history(6);
      const view = render(loadPage, { maxPages: 2 });
      await act(async () => {});
      const initialVersion = view.latest().navigationVersion;
      expect(texts(view.latest())).toEqual(['page 1', 'page 0']);
      expect(view.latest().mode).toBe('latest');
      expect(view.latest().canNewer).toBe(false);

      await act(async () => view.latest().older());
      expect(texts(view.latest())).toEqual(['page 3', 'page 2']);
      expect(view.latest().mode).toBe('history');
      expect(view.latest().bookmarks).toBe(1);
      expect(view.latest().canNewer).toBe(false);
      expect(view.latest().navigationVersion).toBe(initialVersion + 1);
      const calls = loadPage.mock.calls.length;
      await act(async () => view.latest().newer());
      expect(loadPage).toHaveBeenCalledTimes(calls);

      await act(async () => view.latest().older());
      expect(texts(view.latest())).toEqual(['page 5', 'page 4']);
      expect(view.latest().canOlder).toBe(false);
      expect(view.latest().canNewer).toBe(true);
      expect(view.latest().bookmarks).toBe(2);

      await act(async () => view.latest().newer());
      expect(texts(view.latest())).toEqual(['page 3', 'page 2']);
      await act(async () => view.latest().older());
      expect(texts(view.latest())).toEqual(['page 5', 'page 4']);
      expect(view.latest().bookmarks).toBe(2);
      expect(loadPage.mock.calls.map(([opts]) => opts.cursor)).toEqual([
        undefined,
        'c1',
        'c2',
        'c3',
        'c4',
        'c5',
        'c2',
        'c3',
        'c4',
        'c5',
      ]);
    });

    // 【補足】移動先の窓（candidate）のページが 1 枚でも partial なら確定（commit）せず、元の窓を表示し続ける。
    // retry は失敗したページ（c3）だけを読み直し、成功した時点で新しい窓に切り替える。
    it('keeps the old window until every candidate page succeeds and retries only the failure', async () => {
      let partial = true;
      const loadPage = vi.fn(async ({ cursor }: { cursor?: string }) => {
        const index = cursor === undefined ? 0 : Number(cursor.slice(1));
        return page([userText(`page ${index}`, `rec-${index}`)], {
          ...(cursor === 'c3' && partial ? { partial: true as const } : {}),
          hasMore: index < 3,
          ...(index < 3 ? { nextCursor: `c${index + 1}` } : {}),
        });
      });
      const view = render(loadPage, { maxPages: 2 });
      await act(async () => {});
      const original = view.latest().trajectory;
      const version = view.latest().navigationVersion;
      await act(async () => view.latest().older());
      expect(view.latest().trajectory).toBe(original);
      expect(view.latest().navigationVersion).toBe(version);
      expect(view.latest().bookmarks).toBe(0);
      expect(view.latest().navigationError).toEqual({ kind: 'partial' });
      expect(view.latest().mode).toBe('latest');

      await act(async () => view.latest().retry());
      expect(view.latest().trajectory).toBe(original);
      partial = false;
      await act(async () => view.latest().retry());
      expect(texts(view.latest())).toEqual(['page 3', 'page 2']);
      expect(view.latest().navigationError).toBeUndefined();
      expect(view.latest().bookmarks).toBe(1);
      expect(loadPage.mock.calls.map(([opts]) => opts.cursor)).toEqual([
        undefined,
        'c1',
        'c2',
        'c3',
        'c3',
        'c3',
      ]);
    });

    // 【補足】初回の窓で c1 の読み込みに失敗した場合、older() は（失敗地点を飛ばして先へ進めないので）
    // 何もせず、retry で c1 から続きを読み直して最初の窓を完成させる。窓の切り替えではないので版数は変わらない。
    it('repairs the first window at its failed older page without skipping the gap', async () => {
      let fail = true;
      const loadPage = vi.fn(async ({ cursor }: { cursor?: string }) => {
        if (cursor === 'c1' && fail) throw new Error('offline');
        const index = cursor === undefined ? 0 : Number(cursor.slice(1));
        return page([userText(`page ${index}`, `rec-${index}`)], {
          hasMore: index < 3,
          ...(index < 3 ? { nextCursor: `c${index + 1}` } : {}),
        });
      });
      const view = render(loadPage, { maxPages: 3 });
      await act(async () => {});
      const version = view.latest().navigationVersion;
      expect(texts(view.latest())).toEqual(['page 0']);
      expect(view.latest().canOlder).toBe(false);
      await act(async () => view.latest().older());
      expect(loadPage).toHaveBeenCalledTimes(2);
      fail = false;
      await act(async () => view.latest().retry());
      expect(texts(view.latest())).toEqual(['page 2', 'page 1', 'page 0']);
      expect(view.latest().olderFailure).toBeUndefined();
      expect(view.latest().navigationVersion).toBe(version);
      expect(view.latest().canOlder).toBe(true);
      expect(loadPage.mock.calls.map(([opts]) => opts.cursor)).toEqual([
        undefined,
        'c1',
        'c1',
        'c2',
      ]);
    });

    // 【補足】履歴を見ている間に refresh（最新へ戻る）が失敗したら、表示中の窓とブックマークを保つ。
    // 成功したら最新モードに戻り、ブックマークを捨てる（最新スナップショットが変わり、古いカーソルは別系列になるため）。
    it('keeps historical bookmarks on failed latest refresh and clears them on success', async () => {
      let latestText = 'original';
      let latestFails = false;
      const loadPage = vi.fn(async ({ cursor }: { cursor?: string }) => {
        if (cursor === undefined) {
          if (latestFails) throw new Error('offline');
          return page([userText(latestText, 'latest')], {
            hasMore: true,
            nextCursor: 'c1',
          });
        }
        return page([userText(cursor, cursor)], {
          hasMore: true,
          nextCursor: cursor === 'c1' ? 'c2' : 'c3',
        });
      });
      const view = render(loadPage, { maxPages: 1 });
      await act(async () => {});
      await act(async () => view.latest().older());
      await act(async () => view.latest().older());
      const held = view.latest().trajectory;
      const version = view.latest().navigationVersion;
      latestFails = true;
      await act(async () => view.latest().refresh());
      expect(view.latest().trajectory).toBe(held);
      expect(view.latest().bookmarks).toBe(2);
      expect(view.latest().mode).toBe('history');
      expect(view.latest().navigationVersion).toBe(version);
      latestFails = false;
      latestText = 'appended';
      await act(async () => view.latest().refresh());
      expect(texts(view.latest())).toEqual(['appended']);
      expect(view.latest().mode).toBe('latest');
      expect(view.latest().bookmarks).toBe(0);
      expect(view.latest().canNewer).toBe(false);
      expect(view.latest().navigationVersion).toBe(version + 1);
    });

    // 【補足】older() を連打しても読み込みは 1 回だけ。その応答が届く前に refresh したら、
    // 遅れて届いた古い履歴の応答は捨てられ、refresh の結果が表示され続ける。
    it('ignores duplicate navigation and superseded historical replies', async () => {
      const pending = deferred<TrajectoryPageResult>();
      let latest = 0;
      const loadPage = vi.fn(async ({ cursor }: { cursor?: string }) => {
        if (cursor) return pending.promise;
        latest += 1;
        return page([userText(`latest ${latest}`, `latest-${latest}`)], {
          hasMore: true,
          nextCursor: 'c1',
        });
      });
      const view = render(loadPage, { maxPages: 1 });
      await act(async () => {});
      const held = view.latest().trajectory;
      act(() => {
        view.latest().older();
        view.latest().older();
      });
      await act(async () => {});
      expect(view.latest().trajectory).toBe(held);
      expect(loadPage).toHaveBeenCalledTimes(2);
      await act(async () => view.latest().refresh());
      const refreshed = view.latest().trajectory;
      await act(async () => {
        pending.resolve(
          page([userText('obsolete', 'old')], {
            hasMore: true,
            nextCursor: 'c2',
          }),
        );
      });
      expect(view.latest().trajectory).toBe(refreshed);
      expect(texts(view.latest())).toEqual(['latest 2']);
      expect(view.latest().bookmarks).toBe(0);
      expect(loadPage).toHaveBeenCalledTimes(3);
    });

    it('abandons a historical candidate and its continuation when the loader changes', async () => {
      const pending = deferred<TrajectoryPageResult>();
      const first = vi.fn(async ({ cursor }: { cursor?: string }) =>
        cursor
          ? pending.promise
          : page([userText('first', 'first')], {
              hasMore: true,
              nextCursor: 'c1',
            }),
      );
      const second = vi.fn(async () => page([userText('second', 'second')]));
      const view = render(first, { maxPages: 1 });
      await act(async () => {});
      act(() => view.latest().older());
      await act(async () => {});
      view.rerender(second);
      await act(async () => {});
      await act(async () =>
        pending.resolve(
          page([userText('late', 'late')], {
            hasMore: true,
            nextCursor: 'c2',
          }),
        ),
      );
      expect(texts(view.latest())).toEqual(['second']);
      expect(view.latest().bookmarks).toBe(0);
      expect(view.latest().canOlder).toBe(false);
      expect(first).toHaveBeenCalledTimes(2);
    });

    // 【補足】移動先ページの nextCursor が欠けている、または自分と同じカーソル（無限ループになる）なら
    // プロトコル違反として確定せず、さらに retry しても同じ結果になるので再読み込みもしない。
    it.each([
      ['missing', undefined],
      ['repeated', 'c1'],
    ])(
      'blocks a %s cursor without committing the candidate',
      async (_name, nextCursor) => {
        const loadPage = vi.fn(async ({ cursor }: { cursor?: string }) =>
          cursor === undefined
            ? page([userText('latest', 'latest')], {
                hasMore: true,
                nextCursor: 'c1',
              })
            : page([userText('candidate', 'candidate')], {
                hasMore: true,
                nextCursor,
              }),
        );
        const view = render(loadPage, { maxPages: 1 });
        await act(async () => {});
        const held = view.latest().trajectory;
        await act(async () => view.latest().older());
        expect(view.latest().trajectory).toBe(held);
        expect(view.latest().navigationError).toEqual({ kind: 'protocol' });
        expect(view.latest().canOlder).toBe(false);
        expect(view.latest().bookmarks).toBe(0);
        const calls = loadPage.mock.calls.length;
        await act(async () => view.latest().retry());
        expect(loadPage).toHaveBeenCalledTimes(calls);
      },
    );

    // 【補足】c1 → c2 → c1 … のように 2 つのカーソルが循環する場合も、既出カーソルを検出して止める。
    it('rejects a two-cursor loop inside a candidate', async () => {
      const loadPage = vi.fn(async ({ cursor }: { cursor?: string }) => {
        if (cursor === undefined)
          return page([userText('latest', 'latest')], {
            hasMore: true,
            nextCursor: 'c1',
          });
        return page([userText(cursor, cursor)], {
          hasMore: true,
          nextCursor: cursor === 'c1' ? 'c2' : 'c1',
        });
      });
      const view = render(loadPage, { maxPages: 1 });
      await act(async () => {});
      await act(async () => view.latest().older());
      const held = view.latest().trajectory;
      await act(async () => view.latest().older());
      expect(view.latest().trajectory).toBe(held);
      expect(view.latest().navigationError).toEqual({ kind: 'protocol' });
      expect(loadPage.mock.calls.map(([opts]) => opts.cursor)).toEqual([
        undefined,
        'c1',
        'c2',
      ]);
    });

    // 【補足】イベント 0 件のページも 1 ページとして数え、カーソルが進んでいれば先へたどれる。
    it('counts empty event pages and follows their advancing cursor', async () => {
      const loadPage = vi.fn(async ({ cursor }: { cursor?: string }) => {
        if (cursor === undefined)
          return page([userText('latest', 'latest')], {
            hasMore: true,
            nextCursor: 'c1',
          });
        if (cursor === 'c1')
          return page([], { hasMore: true, nextCursor: 'c2' });
        return page([userText('oldest', 'oldest')]);
      });
      const view = render(loadPage, { maxPages: 1 });
      await act(async () => {});
      await act(async () => view.latest().older());
      expect(view.latest().loadedPages).toBe(1);
      expect(view.latest().trajectory?.rows).toHaveLength(0);
      expect(view.latest().canOlder).toBe(true);
      await act(async () => view.latest().older());
      expect(texts(view.latest())).toEqual(['oldest']);
      expect(view.latest().canOlder).toBe(false);
    });

    // 【補足】ブックマーク数の上限（bookmarkLimit: 2）を超えたら、最も新しい側のブックマークを捨てる
    // （historyReleased: true）。こうすると残ったブックマークは連続しているので、newer で戻れる範囲は
    // 途切れずに短くなるだけで済む。refresh で最新に戻ると解除される。
    it('keeps a continuous newer chain when the bookmark count is capped', async () => {
      const loadPage = history(7);
      const view = render(loadPage, { maxPages: 1, bookmarkLimit: 2 });
      await act(async () => {});
      for (let index = 0; index < 4; index += 1)
        await act(async () => view.latest().older());
      expect(texts(view.latest())).toEqual(['page 4']);
      expect(view.latest().bookmarks).toBe(2);
      expect(view.latest().historyReleased).toBe(true);
      await act(async () => view.latest().newer());
      expect(texts(view.latest())).toEqual(['page 3']);
      expect(view.latest().canNewer).toBe(false);
      const count = loadPage.mock.calls.length;
      await act(async () => view.latest().newer());
      expect(loadPage).toHaveBeenCalledTimes(count);
      await act(async () => view.latest().older());
      expect(texts(view.latest())).toEqual(['page 4']);
      expect(view.latest().bookmarks).toBe(2);
      await act(async () => view.latest().refresh());
      expect(texts(view.latest())).toEqual(['page 0']);
      expect(view.latest().historyReleased).toBe(false);
    });

    // 【補足】カーソル文字列の合計サイズ上限（cursorBudget）でも、件数上限と同様に新しい側から捨てる。
    // カーソルは daemon が発行する不透明な文字列で長さが読めないため、メモリ量を文字数で制限している。
    it('bounds bookmark cursor text by evicting only the newest end', async () => {
      const loadPage = history(7);
      const view = render(loadPage, { maxPages: 1, cursorBudget: 4 });
      await act(async () => {});
      for (let index = 0; index < 3; index += 1)
        await act(async () => view.latest().older());
      expect(texts(view.latest())).toEqual(['page 3']);
      expect(view.latest().bookmarks).toBe(2);
      expect(view.latest().historyReleased).toBe(true);
      await act(async () => view.latest().newer());
      expect(texts(view.latest())).toEqual(['page 2']);
      expect(view.latest().canNewer).toBe(false);
    });

    // 【補足】1 つのカーソルだけで予算を超える場合は、切り詰め（壊れたカーソルになる）も要求もせず、
    // 'budget' エラーとして older を無効化する。
    it('rejects one cursor larger than the budget without truncating or requesting it', async () => {
      const cursor = 'unacceptably-long-opaque-cursor';
      const loadPage = vi.fn(async () =>
        page([userText('latest', 'latest')], {
          hasMore: true,
          nextCursor: cursor,
        }),
      );
      const view = render(loadPage, { maxPages: 1, cursorBudget: 4 });
      await act(async () => {});
      const held = view.latest().trajectory;
      await act(async () => view.latest().older());
      expect(view.latest().trajectory).toBe(held);
      expect(view.latest().navigationError).toEqual({ kind: 'budget' });
      expect(view.latest().canOlder).toBe(false);
      expect(loadPage).toHaveBeenCalledTimes(1);
    });

    // 【補足】daemon が 409 + code 'transcript_snapshot_unavailable'（カーソルが指すスナップショットが
    // もうない）を返したら、メッセージ文言ではなく構造化されたエラーコードで 'expired' と判定する。
    // 期限切れのカーソルを retry しても無駄なので retry では読まず、refresh で最新から読み直す必要がある。
    it('uses the structured snapshot error and requires a fresh latest read', async () => {
      let expired = true;
      const loadPage = vi.fn(async ({ cursor }: { cursor?: string }) => {
        if (cursor !== undefined && expired)
          throw new DaemonHttpError(
            409,
            { code: 'transcript_snapshot_unavailable' },
            'localized detail',
          );
        return page([userText(cursor ?? 'latest', cursor ?? 'latest')], {
          hasMore: true,
          nextCursor: cursor === undefined ? 'c1' : 'c2',
        });
      });
      const view = render(loadPage, { maxPages: 1 });
      await act(async () => {});
      const held = view.latest().trajectory;
      await act(async () => view.latest().older());
      expect(view.latest().trajectory).toBe(held);
      expect(view.latest().navigationError).toEqual({ kind: 'expired' });
      expect(view.latest().canOlder).toBe(false);
      const count = loadPage.mock.calls.length;
      await act(async () => view.latest().retry());
      expect(loadPage).toHaveBeenCalledTimes(count);
      expired = false;
      await act(async () => view.latest().refresh());
      expect(view.latest().navigationError).toBeUndefined();
      expect(view.latest().canOlder).toBe(true);
    });
  });
});
