/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import { buildTrajectory } from './buildTrajectory';
import { projectTrajectoryWindow } from './projectTrajectoryWindow';
import type { Trajectory } from './types';
import {
  projectHistoricalLifecycle,
  projectTrajectoryLifecycle,
  type TrajectoryLifecycleProjection,
} from './project-trajectory-lifecycle';
import { trajectoryLoaderIdentity } from './transcriptPageLoader';
import { useTrajectoryLiveSnapshot } from './trajectory-live-context';

// 【補足】このファイルの役割: トラジェクトリパネルが表示する「ウィンドウ」（トランスクリプトの連続した
// 数ページ分）を読み込み・保持し、過去/新しい方向へのページ移動と再読み込みを提供する React カスタム Hook。
// - components/artifacts/TrajectoryPanel.tsx / ArtifactPanel.tsx が useTrajectoryWindow(loadPage) を呼ぶ。
// - 読み込んだページを projectTrajectoryWindow() → buildTrajectory() で表データに変換し、
//   さらに project-trajectory-lifecycle.ts でライブ状態（trajectory-live-context.tsx）と統合して返す。
// - 用語: cursor = デーモンが返す「次の（より古い）ページの開始位置」を表す不透明な文字列。
//   bookmark = 過去へ移動した際の各ウィンドウの開始カーソルの履歴（新しい方へ戻るために保存）。

/**
 * Records asked for per read. The daemon caps a page at 500 records and at
 * 4 MB, whichever binds first, so a session whose tools wrote a lot comes back
 * shorter than this — `truncated` is what says so, never the count.
 *
 * 日本語
 * 1 回の読み込みで要求するレコード数。デーモンは 1 ページを 500 レコードと 4 MB のどちらか先に
 * 達した方で打ち切るので、ツールが大量に書き込んだセッションではこれより少なく返ってくる。
 * それを示すのは `truncated` であり、件数で判断してはならない。
 */
export const TRAJECTORY_PAGE_SIZE = 250;

/**
 * Pages read, newest first, before the window is drawn. The window is
 * re-projected whole on every change and each page is a full replay of its
 * records, so this is what bounds the retained bytes and the per-change work —
 * and holding four pages where the table held one raises both by four, to 1000
 * records nominally. The true worst case is nearer 3000: a backward page can
 * exceed the limit it was asked for, because the daemon extends it to keep
 * turns and tool pairs whole, up to `3 * limit` records and its own 4 MB
 * ceiling. Four is where that ceiling stays defensible while still reaching a
 * useful way back.
 *
 * 日本語
 * ウィンドウを描画する前に、最新から順に読むページ数。ウィンドウは変更のたびに丸ごと再投影され、
 * 各ページはそのレコードの完全なリプレイなので、この値が保持バイト数と変更ごとの処理量の上限を決める。
 * 表が 1 ページしか持たなかった頃に比べ 4 ページ持つと両方が 4 倍になり、名目上 1000 レコードになる。
 * 本当の最悪値は 3000 近い: 過去方向のページは要求された上限を超えうる。デーモンがターンや
 * ツール呼び出しの対を分断しないようページを延長するからで、最大 `3 * limit` レコードと独自の 4 MB 上限まで伸びる。
 * 4 は、その上限が妥当な範囲に収まりつつ、十分過去まで遡れる値である。
 */
export const TRAJECTORY_MAX_PAGES = 4;

/**
 * The fields of a transcript page this view reads. Narrower than the daemon's
 * own page type on purpose: the client's page satisfies it structurally, and a
 * test can hand back a page without standing up the rest of the envelope.
 *
 * 日本語
 * この画面が読むトランスクリプトページのフィールド。意図的にデーモン自身のページ型より狭くしている:
 * クライアントのページは構造的にこれを満たし、テストはエンベロープの残りを用意せずにページを返せる。
 */
export interface TrajectoryPageResult {
  events: readonly DaemonEvent[];
  hasMore: boolean;
  /** Where the next older page starts; absent when there is none to ask for. （次の、より古いページの開始位置。要求すべきページが無ければ無し） */
  nextCursor?: string;
  partial?: true;
  replayError?: string;
}

/**
 * Fetches one page of the session's transcript: the newest without a cursor,
 * the one older than a previous page with that page's `nextCursor`.
 *
 * Supplied by the host rather than called here so the panel never reaches for
 * a daemon client of its own. There is no cancellation: the daemon client
 * exposes no abort, so a superseded request is discarded on arrival by
 * generation rather than stopped in flight.
 *
 * 日本語
 * セッションのトランスクリプトを 1 ページ取得する: カーソル無しなら最新ページ、前回ページの
 * `nextCursor` を渡せばそれより古いページ。
 *
 * ここで直接呼ぶのではなくホストから渡されるので、パネルが自前のデーモンクライアントに手を伸ばすことはない。
 * キャンセル機能は無い: デーモンクライアントは中断（abort）を公開していないため、置き換えられた要求は
 * 通信途中で止めるのではなく、到着時に世代番号（generation）で判定して捨てる。
 */
export type TrajectoryPageLoader = (opts: {
  limit: number;
  cursor?: string;
}) => Promise<TrajectoryPageResult>;

/**
 * Why a read failed. `partial` is not a message — the daemon reports it as a
 * flag — so it is carried as a kind for the view to name, rather than as a
 * word that would end up quoted at the reader.
 *
 * 日本語
 * 読み込みが失敗した理由。`partial` はメッセージではない（デーモンはフラグとして報告する）ので、
 * 読み手にそのまま引用されてしまう単語としてではなく、画面側が名前を付ける kind として運ぶ。
 * 【補足】'expired' = カーソル/スナップショットが失効、'protocol' = カーソルの循環など想定外の応答、
 * 'budget' = カーソル文字列が上限サイズ超過、'unreadable' = 通信やリプレイの失敗。
 */
export type TrajectoryWindowFailure =
  | { kind: 'partial' }
  | { kind: 'unreadable'; message: string }
  | { kind: 'expired' | 'protocol' | 'budget' };

// 【補足】保存するブックマーク（過去ウィンドウの開始カーソル）の最大数と、カーソル文字列の合計バイト上限。
// 超えた分は古いものから捨て、historyReleased を立てる（もうそこまで「新しい方へ」戻れない印）。
export const TRAJECTORY_BOOKMARK_LIMIT = 64;
export const TRAJECTORY_CURSOR_BUDGET = 256 * 1024;

// 【補足】Hook の戻り値。主な項目:
// - lifecycle / trajectory: 表示用データ。status / error: 読み込み状態。
// - mode: 'latest'（最新を表示）か 'history'（過去へ移動中）。navigationVersion はウィンドウ移動の通し番号。
// - olderFailure: 初回読み込みで途中のページが読めなかった（読めた分だけ表示している）。
// - canRefresh / canOlder / canNewer: 各ボタンを押せるか。refresh/older/newer/retry: 操作関数。
export interface TrajectoryWindow {
  lifecycle: TrajectoryLifecycleProjection;
  trajectory: Trajectory | undefined;
  status: 'idle' | 'loading' | 'ready' | 'error';
  error?: TrajectoryWindowFailure;
  loadedPages: number;
  windowPages: number;
  truncated: boolean;
  olderFailure?: TrajectoryWindowFailure;
  navigationError?: TrajectoryWindowFailure;
  /** What the read in flight is for; absent while nothing is loading. （進行中の読み込みの目的。何も読み込んでいなければ無し） */
  loadingKind?: 'latest' | 'older' | 'newer';
  mode: 'latest' | 'history';
  navigationVersion: number;
  canRefresh: boolean;
  canOlder: boolean;
  canNewer: boolean;
  historyReleased: boolean;
  bookmarks: number;
  refresh: () => void;
  older: () => void;
  newer: () => void;
  retry: () => void;
}

type Pages = ReadonlyArray<readonly DaemonEvent[]>;

// 【補足】Hook の内部状態。pages は古い順のページ配列（各ページはイベント配列）。
// cursors はブックマーク、index は現在表示中のブックマーク位置（-1 = 最新）、blocked は回復不能な失敗で操作停止中。
interface WindowState {
  pages?: Pages;
  loadedPages: number;
  truncated: boolean;
  nextCursor?: string;
  status: TrajectoryWindow['status'];
  error?: TrajectoryWindowFailure;
  olderFailure?: TrajectoryWindowFailure;
  navigationError?: TrajectoryWindowFailure;
  mode: TrajectoryWindow['mode'];
  navigationVersion: number;
  cursors: string[];
  index: number;
  historyReleased: boolean;
  blocked: boolean;
}

const EMPTY_STATE: WindowState = {
  loadedPages: 0,
  truncated: false,
  status: 'idle',
  mode: 'latest',
  navigationVersion: 0,
  cursors: [],
  index: -1,
  historyReleased: false,
  blocked: false,
};

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  const text = String(error ?? '');
  return text.length > 0 ? text : 'Unknown error';
}

// 【補足】例外を失敗種別に変換する。カーソル失効系のエラーコードなら 'expired'、それ以外は 'unreadable'。
function readFailure(error: unknown): TrajectoryWindowFailure {
  // REST errors expose body.code; ACP transports use body.data.errorKind.
  // （REST のエラーは body.code、ACP トランスポートは body.data.errorKind でエラー種別を示す）
  const body =
    typeof error === 'object' && error !== null && 'body' in error
      ? error.body
      : undefined;
  if (typeof body === 'object' && body !== null) {
    const code = 'code' in body ? body.code : undefined;
    const data = 'data' in body ? body.data : undefined;
    const kind =
      typeof data === 'object' && data !== null && 'errorKind' in data
        ? data.errorKind
        : undefined;
    if (
      [code, kind].some(
        (value) =>
          value === 'invalid_transcript_cursor' ||
          value === 'transcript_snapshot_unavailable',
      )
    )
      return { kind: 'expired' };
  }
  return { kind: 'unreadable', message: errorMessage(error) };
}

// 【補足】1 回の読み込み操作。kind: 最新/古い方へ/新しい方へ。start は開始カーソル（ブックマークになる）、
// cursor は次に読むカーソル、pages は読み込み済みページ、seen は使用済みカーソル（循環検出用）、
// target は完了時に設定するブックマーク位置。失敗時に retry() で同じ操作を再開できるよう保持される。
interface Operation {
  kind: 'latest' | 'older' | 'newer';
  start?: string;
  cursor?: string;
  pages: Array<readonly DaemonEvent[]>;
  seen: Set<string>;
  target: number;
}

/**
 * Windows are contiguous cursor walks, committed whole. Only bookmarks survive
 * a switch: replaying a saved cursor stays in its snapshot, whereas a read
 * without one explicitly returns to the latest snapshot.
 *
 * 日本語
 * ウィンドウはカーソルを連続して辿ったもので、丸ごと確定（コミット）される。切り替えをまたいで残るのは
 * ブックマークだけ: 保存したカーソルを再生すればそのスナップショット内に留まり、カーソル無しの
 * 読み込みは明示的に最新のスナップショットへ戻る。
 *
 * 【補足】読み込み（run）の流れ:
 *   1. 世代番号を進め、以前の操作は破棄。状態を 'loading' にする。
 *   2. maxPages に達するか hasMore が false になるまで、カーソルを辿ってページを読み、先頭へ追加（unshift）する。
 *      各ページ後に「自分がまだ最新の操作か（current()）」を確認し、古ければ結果を捨てる。
 *   3. partial / replayError / カーソル循環 / カーソル過大は失敗（fail）として扱う。
 *   4. 成功したら pages を確定し、ブックマークを更新（最新なら全消去、古い方へなら追加して上限で古いものを捨てる）。
 */
export function useTrajectoryWindow(
  loadPage: TrajectoryPageLoader | undefined,
  options: {
    pageSize?: number;
    maxPages?: number;
    bookmarkLimit?: number;
    cursorBudget?: number;
  } = {},
): TrajectoryWindow {
  const pageSize = options.pageSize ?? TRAJECTORY_PAGE_SIZE;
  const maxPages = options.maxPages ?? TRAJECTORY_MAX_PAGES;
  const bookmarkLimit = options.bookmarkLimit ?? TRAJECTORY_BOOKMARK_LIMIT;
  const cursorBudget = options.cursorBudget ?? TRAJECTORY_CURSOR_BUDGET;
  const [state, setState] = useState<WindowState>(EMPTY_STATE);
  const stateRef = useRef(state);
  const generationRef = useRef(0);
  const pagesOwnerRef = useRef(loadPage);
  const pendingRef = useRef<Operation | undefined>(undefined);

  // 【補足】stateRef にも同時に書くのは、非同期処理の途中で最新の状態を同期的に読むため
  // （useState の値はクロージャに古い値が閉じ込められるので、ref で回避する定番パターン）。
  const update = useCallback((next: WindowState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const run = useCallback(
    (operation: Operation) => {
      if (!loadPage) return;
      const generation = ++generationRef.current;
      const previous = pendingRef.current;
      if (previous && previous !== operation) {
        previous.pages = [];
        previous.seen.clear();
      }
      pendingRef.current = operation;
      const current = () => generationRef.current === generation;
      update({
        ...stateRef.current,
        status: 'loading',
        error: undefined,
        navigationError:
          operation.kind === 'latest'
            ? undefined
            : stateRef.current.navigationError,
        loadedPages: operation.pages.length,
      });

      const fail = (failure: TrajectoryWindowFailure) => {
        const previous = stateRef.current;
        const blocked =
          failure.kind === 'expired' ||
          failure.kind === 'protocol' ||
          failure.kind === 'budget';
        // On the first load, the readable prefix is useful. Subsequent failed
        // replacements retain the entire window the reader was already using.
        // （初回読み込みでは、読めた先頭部分だけでも役に立つので表示する。2 回目以降の置き換えが失敗した場合は、
        //  読み手がそれまで使っていたウィンドウ全体をそのまま保持する）
        if (!previous.pages && operation.pages.length > 0) {
          update({
            ...previous,
            pages: [...operation.pages],
            status: 'ready',
            loadedPages: operation.pages.length,
            truncated: true,
            nextCursor: operation.cursor,
            olderFailure: failure,
            blocked,
          });
        } else {
          const fillingInitialWindow = previous.olderFailure !== undefined;
          update({
            ...previous,
            status:
              previous.pages &&
              (operation.kind !== 'latest' || fillingInitialWindow)
                ? 'ready'
                : 'error',
            loadedPages: previous.pages?.length ?? 0,
            ...(fillingInitialWindow
              ? { olderFailure: failure }
              : operation.kind === 'latest'
                ? { error: failure }
                : { navigationError: failure }),
            blocked: previous.blocked || blocked,
          });
        }
        if (blocked) pendingRef.current = undefined;
      };

      // 【補足】`void (async () => {...})()` は非同期関数を即時実行し、戻り値の Promise を意図的に
      // 待たないことを示す書き方（useCallback 自体は同期関数のままにするため）。
      void (async () => {
        let more = true;
        while (operation.pages.length < maxPages && more) {
          const cursor = operation.cursor;
          if (cursor !== undefined && cursor.length > cursorBudget) {
            fail({ kind: 'budget' });
            return;
          }
          let page: TrajectoryPageResult;
          try {
            page = await loadPage({
              limit: pageSize,
              ...(cursor !== undefined ? { cursor } : {}),
            });
          } catch (error) {
            if (current()) fail(readFailure(error));
            return;
          }
          if (!current()) return;
          if (page.partial || page.replayError) {
            fail(
              page.replayError
                ? { kind: 'unreadable', message: page.replayError }
                : { kind: 'partial' },
            );
            return;
          }
          if (cursor !== undefined) operation.seen.add(cursor);
          operation.pages.unshift(page.events);
          more = page.hasMore;
          operation.cursor = page.nextCursor;
          if (
            more &&
            (!page.nextCursor ||
              operation.seen.has(page.nextCursor) ||
              (operation.kind !== 'latest' &&
                stateRef.current.cursors
                  .slice(0, operation.target + 1)
                  .includes(page.nextCursor)))
          ) {
            fail({ kind: 'protocol' });
            return;
          }
          update({
            ...stateRef.current,
            loadedPages: operation.pages.length,
          });
        }
        const previous = stateRef.current;
        let cursors = previous.cursors;
        let index = operation.target;
        let historyReleased = previous.historyReleased;
        if (operation.kind === 'latest') {
          cursors = [];
          index = -1;
          historyReleased = false;
        } else if (index === cursors.length) {
          cursors = [...cursors, operation.start!];
          let bytes = cursors.reduce(
            (total, cursor) => total + cursor.length,
            0,
          );
          while (cursors.length > bookmarkLimit || bytes > cursorBudget) {
            bytes -= cursors[0]!.length;
            cursors = cursors.slice(1);
            index -= 1;
            historyReleased = true;
          }
        }
        pendingRef.current = undefined;
        update({
          pages: operation.pages,
          loadedPages: operation.pages.length,
          status: 'ready',
          truncated: more,
          nextCursor: more ? operation.cursor : undefined,
          mode: operation.kind === 'latest' ? 'latest' : 'history',
          navigationVersion:
            previous.navigationVersion +
            (operation.kind !== 'latest' || previous.mode === 'history'
              ? 1
              : 0),
          cursors,
          index,
          historyReleased,
          blocked: false,
        });
      })();
    },
    [loadPage, pageSize, maxPages, bookmarkLimit, cursorBudget, update],
  );

  const refresh = useCallback(() => {
    run({ kind: 'latest', pages: [], seen: new Set(), target: -1 });
  }, [run]);

  // 【補足】1 つ古いウィンドウへ移動。既存ブックマークがあればそれを、無ければ nextCursor を開始位置にする。
  // 既に使ったカーソルが再登場したら循環とみなし 'protocol' エラーで停止する。
  const older = useCallback(() => {
    const previous = stateRef.current;
    if (
      previous.status === 'loading' ||
      previous.blocked ||
      previous.olderFailure ||
      pendingRef.current ||
      !previous.nextCursor
    )
      return;
    const target = previous.index + 1;
    const start = previous.cursors[target] ?? previous.nextCursor;
    if (previous.cursors.slice(0, target).includes(start)) {
      update({
        ...previous,
        navigationError: { kind: 'protocol' },
        blocked: true,
      });
      return;
    }
    run({
      kind: 'older',
      start,
      cursor: start,
      pages: [],
      seen: new Set(),
      target,
    });
  }, [run, update]);

  // 【補足】1 つ新しいウィンドウへ移動。保存済みブックマークのカーソルから読み直す。
  const newer = useCallback(() => {
    const previous = stateRef.current;
    if (
      previous.status === 'loading' ||
      previous.blocked ||
      previous.olderFailure ||
      pendingRef.current ||
      previous.index <= 0
    )
      return;
    const target = previous.index - 1;
    const start = previous.cursors[target]!;
    run({
      kind: 'newer',
      start,
      cursor: start,
      pages: [],
      seen: new Set(),
      target,
    });
  }, [run]);

  // 【補足】失敗して中断した操作（pendingRef に残っているもの）を、読めたページの続きから再開する。
  const retry = useCallback(() => {
    if (stateRef.current.status === 'loading') return;
    const operation = pendingRef.current;
    if (operation) run(operation);
  }, [run]);

  // 【補足】ローダー（= 表示セッション）が変わったら状態をリセットして最新ページを読み込む。
  // クリーンアップで世代番号を進め、前のセッションの読み込み結果が後から届いても捨てられるようにする。
  useEffect(() => {
    pagesOwnerRef.current = loadPage;
    update(EMPTY_STATE);
    pendingRef.current = undefined;
    if (loadPage) refresh();
    return () => {
      generationRef.current += 1;
      if (pendingRef.current) {
        pendingRef.current.pages = [];
        pendingRef.current.seen.clear();
      }
      pendingRef.current = undefined;
    };
  }, [loadPage, refresh, update]);

  // 【補足】loadPage が変わった直後のレンダー（effect 実行前）に古いセッションの状態を見せないためのガード。
  const windowState = pagesOwnerRef.current === loadPage ? state : EMPTY_STATE;
  const pages = windowState.pages;
  const {
    requests,
    tools,
    status: liveStatus,
    scope,
    sessionId,
    incomplete,
    truncated: liveTruncated,
  } = useTrajectoryLiveSnapshot();
  // 【補足】useMemo で、ページ（またはライブ状態）が変わったときだけ重い変換（投影・構築・統合）をやり直す。
  const trajectory = useMemo(
    () =>
      pages === undefined
        ? undefined
        : buildTrajectory(projectTrajectoryWindow(pages.flat())),
    [pages],
  );
  const historicalLifecycle = useMemo(
    () => projectHistoricalLifecycle(pages?.flat() ?? []),
    [pages],
  );
  const lifecycle = useMemo(
    () =>
      projectTrajectoryLifecycle(
        historicalLifecycle,
        trajectory,
        trajectoryLoaderIdentity(loadPage),
        {
          requests,
          tools,
          status: liveStatus,
          scope,
          sessionId,
          incomplete,
          truncated: liveTruncated,
        },
      ),
    [
      historicalLifecycle,
      trajectory,
      loadPage,
      requests,
      tools,
      liveStatus,
      scope,
      sessionId,
      incomplete,
      liveTruncated,
    ],
  );
  // 【補足】ページ移動ボタンは、読み込み中・停止中・失敗中・保留中の操作があるときは押せない。
  const navigable =
    windowState.status !== 'loading' &&
    !windowState.blocked &&
    !windowState.olderFailure &&
    !windowState.navigationError &&
    !pendingRef.current;

  return {
    lifecycle,
    trajectory,
    status: windowState.status,
    error: windowState.error,
    loadedPages: windowState.loadedPages,
    windowPages: windowState.pages?.length ?? 0,
    truncated: windowState.truncated,
    olderFailure: windowState.olderFailure,
    navigationError: windowState.navigationError,
    loadingKind:
      windowState.status === 'loading' ? pendingRef.current?.kind : undefined,
    mode: windowState.mode,
    navigationVersion: windowState.navigationVersion,
    canRefresh: Boolean(
      loadPage &&
        (windowState.status !== 'loading' ||
          pendingRef.current?.kind !== 'latest'),
    ),
    canOlder: Boolean(navigable && windowState.nextCursor),
    canNewer: Boolean(navigable && windowState.index > 0),
    historyReleased: windowState.historyReleased,
    bookmarks: windowState.cursors.length,
    refresh,
    older,
    newer,
    retry,
  };
}
