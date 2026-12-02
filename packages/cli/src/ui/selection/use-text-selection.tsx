/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, type MutableRefObject } from 'react';
import { useStdout, type ReadonlyFrame } from 'ink';
import { createDebugLogger } from '@qwen-code/qwen-code-core';
import { useMouseEvents } from '../hooks/useMouseEvents.js';
import type { MouseEvent } from '../utils/mouse.js';
import { copyToClipboard } from '../utils/commandUtils.js';
import { getScreenBuffer, type ScreenBuffer } from './screen-buffer.js';
import {
  SelectionState,
  type NormalizedSelection,
  type SelectionMode,
} from './selection-state.js';
import { getSelectedText } from './selection-text.js';
import { spanAtForMode } from './selection-span.js';
import {
  terminalToGrid,
  snapWideChar,
  pointInViewport,
  clampToViewport,
  type ViewportRect,
} from './selection-coords.js';

// 【補足】このファイルの役割: Ink 版 UI の「マウスでのテキスト選択 → 自動コピー」機能の本体。
// 描画を持たない（null を返す）React コンポーネント TextSelectionController が、マウスイベントを受けて
// selection/ 配下の部品（座標変換・状態・範囲・テキスト抽出・画面バッファ）を組み合わせて動かす。
// 呼び出し元（JSX で配置）: ../components/MainContent.tsx（メイン会話履歴）、
// ../components/agent-view/AgentChatContent.tsx（チームメイト/サブエージェントのタブ）。
// MULTI_CLICK_MS と SelectionQuery は ../context-menu/ContentMouseController.tsx（右クリックメニュー・
// リンククリック）からも参照される。
// 【補足】React の useRef は「再描画をまたいで保持される可変の箱（.current）」で、値を変えても
// 再描画は起きない。この選択処理では状態の大半を useRef に置き、マウス移動ごとの再描画を避けている。

// 【補足】履歴ビューポートのスクロール状態（スクロール位置・内容全体の高さ・表示領域の高さ）。
interface ScrollState {
  scrollTop: number;
  scrollHeight: number;
  innerHeight: number;
}

// 【補足】選択開始時のフレーム（previous）と現在のフレームで、指定矩形内の全セルの文字と
// 全角フラグが同じかを比較する。違えば「選択した内容が描き変わった」として選択を無効化する。
const sameViewportContent = (
  previous: ReadonlyFrame | null,
  current: ReadonlyFrame,
  rect: ViewportRect,
): boolean => {
  if (!previous) {
    return false;
  }
  for (let y = rect.y; y < rect.y + rect.height; y++) {
    for (let x = rect.x; x < rect.x + rect.width; x++) {
      const cell = previous.cells[y]?.[x];
      const currentCell = current.cells[y]?.[x];
      if (
        cell?.value !== currentCell?.value ||
        cell?.fullWidth !== currentCell?.fullWidth
      ) {
        return false;
      }
    }
  }
  return true;
};

// 【補足】2 つの矩形が同一か。戻り値型 `current is ViewportRect` は型ガードで、true のとき
// 呼び出し側で current が null でない ViewportRect に絞り込まれる。
const sameViewportRect = (
  previous: ViewportRect | null,
  current: ViewportRect | null,
): current is ViewportRect =>
  previous !== null &&
  current !== null &&
  previous.x === current.x &&
  previous.y === current.y &&
  previous.width === current.width &&
  previous.height === current.height;

/**
 * Read-only view of the controller's live selection, for consumers that must
 * not own the state (the context-menu "Copy Selection" item). The ref is
 * populated on mount and cleared on unmount; `null` while no controller is
 * mounted.
 *
 * 日本語
 * コントローラーが持つ現在の選択を読み取り専用で参照するためのビュー。状態を所有しては
 * いけない利用者（右クリックメニューの「Copy Selection」項目）向け。ref はマウント時に設定され
 * アンマウント時にクリアされる。コントローラーがマウントされていない間は `null`。
 */
export interface SelectionQuery {
  /** Reading-order range of the current selection, or null when none. （現在の選択の読み順の範囲。選択がなければ null） */
  getRange: () => NormalizedSelection | null;
}

// 【補足】TextSelectionController の props。get～ 系はすべて関数で受け取り、イベント発生時に
// その時点の最新値を読む（props の値をキャプチャしたままにならないようにするため）。
export interface TextSelectionControllerProps {
  /** Selection is only handled while active (VP mode, no dialog, focused). （有効なときだけ選択を処理する（VP モード、ダイアログなし、フォーカスあり）） */
  isActive: boolean;
  /**
   * Temporarily ignore mouse events WITHOUT clearing the current selection.
   * Used while the context menu owns the pointer: the existing selection must
   * survive (the menu's "Copy Selection" offers it), but new presses must not
   * start or extend a selection underneath the menu. Deactivation
   * (`isActive`) still clears; pausing does not.
   *
   * 日本語
   * 現在の選択をクリア *せずに*、マウスイベントを一時的に無視する。
   * 右クリックメニューがポインタを占有している間に使う: 既存の選択は残す必要がある
   * （メニューの「Copy Selection」がそれを提供する）が、新たなクリックでメニューの下に
   * 選択を開始・拡張してはならない。無効化（`isActive`）は選択をクリアするが、一時停止はしない。
   */
  eventsPaused?: boolean;
  /** Reads from the history viewport; called at event time (may be null early). （履歴ビューポートの矩形を読む。イベント発生時に呼ばれる（初期は null のことがある）） */
  getViewportRect: () => ViewportRect | null;
  /** Additional selectable regions outside the history viewport. （履歴ビューポート外の追加の選択可能領域（フッター等）） */
  getAdditionalSelectableRects?: () => readonly ViewportRect[];
  getScrollState: () => ScrollState;
  hitTestScrollbar: (location: { col: number; row: number }) => boolean;
  /** Optional sink exposing the live selection range to other components. （現在の選択範囲を他のコンポーネントへ公開するための任意の受け口） */
  selectionQueryRef?: MutableRefObject<SelectionQuery | null>;
}

/**
 * Max gap between clicks (ms) to count as a double/triple click. Shared with
 * ContentMouseController, whose delayed link-open window must match this
 * value so a second press always lands inside it and cancels the open.
 *
 * 日本語
 * ダブル / トリプルクリックとみなすクリック間隔の上限（ミリ秒）。ContentMouseController と共有する。
 * あちらのリンクを開く遅延時間はこの値と一致させる必要があり、そうすることで 2 回目の押下が
 * 必ずその時間内に収まり、リンクを開く処理を取り消せる。
 */
export const MULTI_CLICK_MS = 400;
const debugLogger = createDebugLogger('TEXT_SELECTION');

// 【補足】直前のクリックの位置・時刻・連続回数（1〜3）。マルチクリック判定に使う。
interface ClickRecord {
  x: number;
  y: number;
  time: number;
  count: number;
}

/**
 * Headless controller that turns mouse press/drag/release in selectable VP
 * regions into a text selection: it maps terminal coordinates to the
 * composited frame, drives the {@link SelectionState}, highlights the range
 * through the frame controller, and copies on release. Double/triple click
 * select a word/line. B1 scope: visible-region only; history selections clear
 * on scroll, while every selection clears when its owning content or layout
 * changes.
 *
 * 日本語
 * 画面を持たない（headless）コントローラー。選択可能な VP 領域でのマウスの押下 / ドラッグ / 離しを
 * テキスト選択に変換する: ターミナル座標を合成フレームへ写像し、{@link SelectionState} を操作し、
 * フレームコントローラー経由で範囲をハイライトし、マウスを離したときにコピーする。
 * ダブル / トリプルクリックで単語 / 行を選択する。B1 の範囲: 可視領域のみ。履歴の選択はスクロールで
 * クリアされ、どの選択も、それを所有する内容やレイアウトが変わるとクリアされる。
 *
 * 【補足】主な ref の役割:
 *   - selectionRef: 選択状態本体（SelectionState）
 *   - baseline*Ref: 選択開始時のスクロール位置・内容高さ・フレーム・矩形（変化検知の基準）
 *   - activeRectIndexRef: 選択中の矩形の番号（0 = 履歴ビューポート、1 以降 = 追加領域）
 *   - selectionGenerationRef: 選択の世代番号。押下・クリアのたびに加算し、遅延処理が古い選択に
 *     作用しないようにする
 *   - anchorSpanRef: 単語 / 行モードでドラッグ中の、起点となった単語 / 行の範囲
 *   - propsRef: 最新の props（useCallback 内のクロージャが古い props を見ないようにする定番手法）
 */
export function TextSelectionController(
  props: TextSelectionControllerProps,
): null {
  const { stdout } = useStdout();
  const selectionRef = useRef(new SelectionState());
  const dragScrollTopRef = useRef<number | null>(null);
  const baselineScrollTopRef = useRef<number>(0);
  const baselineScrollHeightRef = useRef<number>(0);
  const baselineFrameRef = useRef<ReadonlyFrame | null>(null);
  const baselineRectRef = useRef<ViewportRect | null>(null);
  const activeRectIndexRef = useRef<number | null>(null);
  const selectionGenerationRef = useRef(0);
  // Generation of a queued frame-invalidation that has not run yet; a release
  // in the same generation must not copy content the repaint already replaced.
  // まだ実行されていない、キュー済みのフレーム無効化処理の世代番号。同じ世代でのマウス離しは、
  // 再描画ですでに置き換わった内容をコピーしてはならない。
  const pendingInvalidationGenRef = useRef<number | null>(null);
  const lastClickRef = useRef<ClickRecord | null>(null);
  // Anchor span and mode of an active word/line drag; null for char drags.
  // 単語 / 行ドラッグ中の起点範囲とモード。文字単位のドラッグでは null。
  const anchorSpanRef = useRef<{
    span: NormalizedSelection;
    mode: Exclude<SelectionMode, 'char'>;
  } | null>(null);
  const bufferRef = useRef<ScreenBuffer | undefined>(undefined);
  const propsRef = useRef(props);
  propsRef.current = props;

  // 【補足】ScreenBuffer は初回アクセス時に遅延生成する（Ink の render 前は取得できないため）。
  // useCallback は依存配列（ここでは [stdout]）が変わらない限り同じ関数インスタンスを返す。
  const getBuffer = useCallback((): ScreenBuffer | undefined => {
    if (!bufferRef.current) {
      bufferRef.current = getScreenBuffer(stdout);
    }
    return bufferRef.current;
  }, [stdout]);

  // 【補足】選択を解除する。世代番号は常に進める（保留中の遅延クリアや無効化判定を古くするため）。
  // 選択が空なら Ink へのハイライト解除は省略する。
  const clearSelection = useCallback(() => {
    selectionGenerationRef.current += 1;
    activeRectIndexRef.current = null;
    const selection = selectionRef.current;
    anchorSpanRef.current = null;
    if (selection.isEmpty) {
      return;
    }
    selection.clear();
    getBuffer()?.setSelection(null);
  }, [getBuffer]);

  // 【補足】現在の選択範囲を Ink に渡してハイライトさせる。char モードの単なるクリック（1 点）は
  // ハイライトしない。
  const applyHighlight = useCallback(() => {
    const selection = selectionRef.current;
    const normalized = selection.normalized();
    getBuffer()?.setSelection(
      normalized && !selection.isBareClick ? normalized : null,
    );
  }, [getBuffer]);

  // 【補足】選択可能な矩形の一覧。先頭（インデックス 0）が必ず履歴ビューポートで、
  // その後に追加領域が続く。ビューポートが未確定なら空配列（どこも選択できない）。
  const getSelectableRects = useCallback((): readonly ViewportRect[] => {
    const viewportRect = propsRef.current.getViewportRect();
    if (!viewportRect) {
      return [];
    }
    const additionalRects =
      propsRef.current.getAdditionalSelectableRects?.() ?? [];
    return [viewportRect, ...additionalRects];
  }, []);

  const getActiveRect = useCallback((): ViewportRect | null => {
    const index = activeRectIndexRef.current;
    return index === null ? null : (getSelectableRects()[index] ?? null);
  }, [getSelectableRects]);

  // 【補足】選択開始時点のスクロール状態・フレーム・矩形を記録する。後でフレーム更新時に
  // これと比較し、内容が動いたら選択を無効化する。
  const recordBaseline = useCallback(
    (rect: ViewportRect) => {
      const scrollState = propsRef.current.getScrollState();
      baselineScrollTopRef.current = scrollState.scrollTop;
      baselineScrollHeightRef.current = scrollState.scrollHeight;
      baselineFrameRef.current = getBuffer()?.frame ?? null;
      baselineRectRef.current = rect;
    },
    [getBuffer],
  );

  // 【補足】選択範囲のテキストをクリップボードへコピーする。copyToClipboard は Promise を返すが
  // 結果は待たない（`void` で「意図的に await しない」ことを示す）。失敗はデバッグログに残すだけ。
  const copySelection = useCallback(() => {
    const normalized = selectionRef.current.normalized();
    const text = normalized
      ? getSelectedText(getBuffer()?.frame ?? null, normalized)
      : '';
    if (text) {
      void copyToClipboard(text).catch((error: unknown) => {
        debugLogger.warn('Failed to copy selected text:', error);
      });
    }
  }, [getBuffer]);

  // 【補足】マウスイベントのターミナル座標をフレームのグリッド座標に変換し、全角文字の右半分なら
  // 左セルに寄せる。stdout.rows（ターミナルの行数）は unknown 経由のキャストで読み、
  // 取れなければ（非 TTY など）フレーム高を代用する。
  // 【推測】キャストは、rows が常に存在するとは限らない（optional）ことを型で明示するため。
  const mapEvent = useCallback(
    (event: MouseEvent): ReturnType<typeof terminalToGrid> | null => {
      const buffer = getBuffer();
      if (!buffer) {
        return null;
      }
      const frameHeight = buffer.dimensions.height;
      const terminalHeight =
        (stdout as unknown as { rows?: number }).rows ?? frameHeight;
      const point = terminalToGrid(
        event.col,
        event.row,
        terminalHeight,
        frameHeight,
      );
      return snapWideChar(buffer.frame, point);
    },
    [getBuffer, stdout],
  );

  // Extend an active word/line drag so the range spans from the original
  // multi-click span to the word/line boundary at the current point (issue
  // #8738). Falls back to a single cell when the cursor is over whitespace.
  // 単語 / 行ドラッグを拡張し、範囲が「元のマルチクリックの範囲」から「現在位置の単語 / 行の境界」
  // までになるようにする（issue #8738）。カーソルが空白上にあるときは 1 セルにフォールバックする。
  // 【補足】カーソルが起点範囲より後ろなら anchor を起点範囲の先頭、focus を現在範囲の末尾にし、
  // 前なら anchor を起点範囲の末尾、focus を現在範囲の先頭にする（起点の単語 / 行は常に選択に含まれる）。
  const extendSpanDrag = useCallback(
    (point: { x: number; y: number }) => {
      const anchor = anchorSpanRef.current;
      if (!anchor) return;
      const { span, mode } = anchor;
      const selection = selectionRef.current;
      const frame = getBuffer()?.frame ?? null;
      const current = spanAtForMode(frame, mode, point) ?? {
        sx: point.x,
        sy: point.y,
        ex: point.x,
        ey: point.y,
      };
      const cursorAfter =
        point.y > span.ey || (point.y === span.ey && point.x >= span.ex);
      selection.anchor = cursorAfter
        ? { x: span.sx, y: span.sy }
        : { x: span.ex, y: span.ey };
      selection.focus = cursorAfter
        ? { x: current.ex, y: current.ey }
        : { x: current.sx, y: current.sy };
    },
    [getBuffer],
  );

  // 【補足】単語 / 行ドラッグなら extendSpanDrag、文字単位なら SelectionState.extend で拡張する。
  const extendActiveDrag = useCallback(
    (point: { x: number; y: number }) => {
      if (anchorSpanRef.current) {
        extendSpanDrag(point);
      } else {
        selectionRef.current.extend(point);
      }
    },
    [extendSpanDrag],
  );

  // 【補足】マウスイベントの中心処理。イベント種別ごとの分岐:
  //   - 一時停止中: 何もしない（ドラッグ中の left-release だけ finish）
  //   - scroll-*: 履歴ビューポートの選択ならクリア
  //   - left-press: 選択開始（スクロールバー上・領域外ならクリア、マルチクリックなら単語 / 行選択）
  //   - move: ドラッグ中なら選択を拡張（スクロールしていたらクリア）
  //   - left-release: 選択を確定してコピー（単なるクリックならクリア）
  const handleMouse = useCallback(
    (event: MouseEvent) => {
      const selection = selectionRef.current;

      // While paused (context menu owns the pointer) ignore press/move/release
      // so they can't start or extend a selection under the menu — but do NOT
      // clear: the existing selection is what the menu's Copy Selection
      // offers. Nothing can scroll the viewport while paused, so wheel ticks
      // are dropped here too (before the scroll-clear branch). A left-release
      // must still finish a drag that was in flight when the menu opened, or
      // the stale dragging state misroutes the next press/release pair.
      // 一時停止中（右クリックメニューがポインタを占有中）は押下 / 移動 / 離しを無視し、メニューの下で
      // 選択が開始・拡張されないようにする。ただしクリアは *しない*: 既存の選択こそメニューの
      // Copy Selection が提供するものだから。一時停止中はビューポートをスクロールできないので、
      // ホイールの入力もここで（スクロール時クリアの分岐より前で）捨てる。それでも左ボタンの離しは、
      // メニューが開いた時点で進行中だったドラッグを終了させなければならない。そうしないと、
      // 古いドラッグ中状態のせいで次の押下 / 離しの組が誤った処理に回される。
      if (propsRef.current.eventsPaused) {
        if (event.name === 'left-release') {
          selection.finish();
        }
        return;
      }

      // History scrolls invalidate history-owned selection coordinates. Footer
      // selections live outside the scrollable viewport and remain valid.
      // 履歴のスクロールは、履歴に属する選択の座標を無効にする。フッターの選択はスクロール可能な
      // ビューポートの外にあるので有効なまま。
      if (event.name.startsWith('scroll-')) {
        if (activeRectIndexRef.current === 0) {
          clearSelection();
        }
        return;
      }

      if (event.name === 'left-press') {
        selectionGenerationRef.current += 1;
        if (
          propsRef.current.hitTestScrollbar({ col: event.col, row: event.row })
        ) {
          clearSelection();
          return;
        }
        const point = mapEvent(event);
        const rects = getSelectableRects();
        const rectIndex = point
          ? rects.findIndex((rect) => pointInViewport(point, rect))
          : -1;
        if (!point || rectIndex < 0) {
          clearSelection();
          return;
        }
        const rect = rects[rectIndex];
        activeRectIndexRef.current = rectIndex;

        // Multi-click detection (double = word, triple = line).
        // マルチクリック判定（ダブル = 単語、トリプル = 行）。
        // 【補足】同じ行・横 1 セル以内・MULTI_CLICK_MS 未満なら連続クリックとみなし、回数は最大 3。
        const now = Date.now();
        const prev = lastClickRef.current;
        const near =
          prev != null &&
          prev.y === point.y &&
          Math.abs(prev.x - point.x) <= 1 &&
          now - prev.time < MULTI_CLICK_MS;
        const count = near ? Math.min(prev!.count + 1, 3) : 1;
        lastClickRef.current = { x: point.x, y: point.y, time: now, count };

        if (count >= 2) {
          const frame = getBuffer()?.frame ?? null;
          const mode = count === 2 ? 'word' : 'line';
          const span = spanAtForMode(frame, mode, point);
          if (span) {
            // Enter a drag-capable word/line selection so a held double/triple
            // click can extend by word/line on move (issue #8738). Copy at
            // press too: a streaming repaint before release clears the
            // selection, skipping the release copy. Release copies again when
            // the drag grew the range.
            // ドラッグ可能な単語 / 行選択に入り、ダブル / トリプルクリックを押したまま動かすと
            // 単語 / 行単位で拡張できるようにする（issue #8738）。押下時点でもコピーする:
            // 離す前にストリーミングによる再描画があると選択がクリアされ、離したときのコピーが
            // 行われないため。ドラッグで範囲が広がった場合は、離したときにもう一度コピーする。
            selection.start({ x: span.sx, y: span.sy }, mode);
            selection.extend({ x: span.ex, y: span.ey });
            anchorSpanRef.current = { span, mode };
            dragScrollTopRef.current =
              propsRef.current.getScrollState().scrollTop;
            recordBaseline(rect);
            applyHighlight();
            copySelection();
            return;
          }
        }

        // 【補足】通常のクリック（または単語 / 行が見つからないマルチクリック）: 文字単位の選択を開始する。
        anchorSpanRef.current = null;
        selection.start(point);
        dragScrollTopRef.current = propsRef.current.getScrollState().scrollTop;
        recordBaseline(rect);
        applyHighlight();
        return;
      }

      if (event.name === 'move') {
        if (!selection.dragging) {
          return;
        }
        // A held multi-click keeps its click record so pointer drift cannot
        // break a triple-click; char drags still break the chain.
        // 押したままのマルチクリックはクリック記録を保持し、ポインタが少しずれてもトリプルクリックが
        // 途切れないようにする。文字単位のドラッグでは連続クリックの連鎖を断ち切る。
        if (!anchorSpanRef.current) {
          lastClickRef.current = null;
        }
        // A scroll under a history drag invalidates its viewport coordinates.
        // 履歴でのドラッグ中にスクロールが起きると、そのビューポート座標は無効になる。
        if (
          activeRectIndexRef.current === 0 &&
          propsRef.current.getScrollState().scrollTop !==
            dragScrollTopRef.current
        ) {
          clearSelection();
          return;
        }
        const point = mapEvent(event);
        const rect = getActiveRect();
        if (!point || !rect) {
          clearSelection();
          return;
        }
        extendActiveDrag(clampToViewport(point, rect));
        applyHighlight();
        return;
      }

      if (event.name === 'left-release') {
        if (!selection.dragging) {
          return;
        }
        // A repaint invalidated this selection but the deferred clear has not
        // run yet; drop it without extending or copying the stale content.
        // 再描画がこの選択を無効化したが、遅延クリアがまだ実行されていない。古い内容を拡張・コピーせずに破棄する。
        if (
          pendingInvalidationGenRef.current === selectionGenerationRef.current
        ) {
          clearSelection();
          return;
        }
        const point = mapEvent(event);
        const rect = getActiveRect();
        if (point && rect) {
          extendActiveDrag(clampToViewport(point, rect));
        }
        // Clear the span drag only after extending, so the release cell still
        // applies to a word/line drag when no move covered it.
        // 単語 / 行ドラッグの解除は拡張の *後* に行う。こうすると、移動イベントがその位置を
        // 通らなかった場合でも、離した位置のセルが単語 / 行ドラッグとして反映される。
        anchorSpanRef.current = null;
        selection.finish();
        if (selection.isEmpty || selection.isBareClick) {
          clearSelection();
          return;
        }
        applyHighlight();
        copySelection();
        return;
      }
    },
    [
      clearSelection,
      applyHighlight,
      copySelection,
      recordBaseline,
      mapEvent,
      getBuffer,
      getSelectableRects,
      getActiveRect,
      extendActiveDrag,
    ],
  );

  // 【補足】../hooks/useMouseEvents.ts でマウスイベントを購読する。tracking: 'button' は
  // ボタン押下中の移動（ドラッグ）も報告させるターミナルのマウス追跡モード（DEC 1002。../utils/mouse.ts）。
  useMouseEvents(handleMouse, {
    isActive: props.isActive,
    tracking: 'button',
  });

  // Invalidate the selection when the content scrolls, streams, or the terminal
  // resizes — anything that moves the composited frame under a fixed selection.
  // A resize reflows content, which changes the frame/scroll height, so the
  // frame subscription already covers it (no extra stdout 'resize' listener,
  // which would trip the max-listeners warning). Our own highlight renders keep
  // the frame's characters and dimensions unchanged, so this does not feed back
  // into a render loop.
  // 内容のスクロール・ストリーミング・ターミナルのリサイズなど、固定された選択の下で合成フレームを
  // 動かすあらゆる変化があったら選択を無効化する。リサイズは内容を再レイアウトし、フレーム / スクロール
  // の高さを変えるので、フレームの購読だけで既にカバーされる（stdout の 'resize' リスナーを別に追加すると
  // max-listeners 警告に引っかかるため追加しない）。自分自身のハイライト描画はフレームの文字や寸法を
  // 変えないので、描画ループのフィードバックにはならない。
  // 【補足】無効化は queueMicrotask（現在の同期処理の直後に実行されるマイクロタスク）で遅延させる。
  // フレーム購読コールバックは Ink の描画処理の途中で呼ばれるため、その中で setSelection を
  // 呼ぶのを避ける意図と思われる【推測】。遅延中にマウスが離された場合は pendingInvalidationGenRef で
  // 検出してコピーを抑止し、遅延中に新しい選択が始まった（世代が進んだ）場合はクリアしない。
  useEffect(() => {
    const buffer = getBuffer();
    if (!buffer) {
      return;
    }
    return buffer.subscribe((frame) => {
      if (selectionRef.current.isEmpty) {
        return;
      }
      const { scrollTop, scrollHeight } = propsRef.current.getScrollState();
      const activeRect = getActiveRect();
      const isViewportSelection = activeRectIndexRef.current === 0;
      if (
        (isViewportSelection &&
          (scrollTop !== baselineScrollTopRef.current ||
            scrollHeight !== baselineScrollHeightRef.current)) ||
        !sameViewportRect(baselineRectRef.current, activeRect) ||
        !sameViewportContent(baselineFrameRef.current, frame, activeRect)
      ) {
        const invalidatedGeneration = selectionGenerationRef.current;
        pendingInvalidationGenRef.current = invalidatedGeneration;
        queueMicrotask(() => {
          pendingInvalidationGenRef.current = null;
          if (selectionGenerationRef.current === invalidatedGeneration) {
            clearSelection();
          }
        });
      }
    });
  }, [getBuffer, getActiveRect, clearSelection]);

  // 【補足】無効化（ダイアログ表示など）されたら選択をクリアする。
  useEffect(() => {
    if (!props.isActive) {
      clearSelection();
    }
  }, [props.isActive, clearSelection]);

  // The painted range lives on the per-stdout frame controller, outside React,
  // so it outlives this controller: ink re-reads it on every serialization pass
  // and stamps the highlight onto whatever cells now occupy those coordinates.
  // A view that unmounts with a selection on screen (switching away from a
  // teammate tab, or between teammates) would therefore leave a highlight band
  // over content the user never selected there. `clearSelection()` cannot do
  // this teardown: it early-returns while its own selection is empty, and a
  // successor controller always starts empty, so nothing downstream repairs it
  // either. Unmount only — never `eventsPaused`, which must keep the selection
  // the open context menu's "Copy Selection" offers. `getBuffer` is a
  // `useCallback` keyed on `[stdout]`, so this cleanup runs once, on unmount.
  // 描画された範囲は stdout ごとのフレームコントローラー上（React の外）に存在するので、この
  // コントローラーより長生きする: Ink はシリアライズのたびにそれを読み直し、その座標に今あるセルが
  // 何であってもハイライトを刻む。そのため、画面上に選択を残したままビューがアンマウントされると
  // （チームメイトのタブから離れる、チームメイト間を切り替えるなど）、ユーザーがそこで選択していない
  // 内容の上にハイライトの帯が残ってしまう。`clearSelection()` ではこの後始末はできない: 自分の選択が
  // 空なら早期 return するし、後継のコントローラーは常に空の状態で始まるので、後段でも誰も直さない。
  // アンマウント時のみ行う — `eventsPaused` では決して行わない（開いている右クリックメニューの
  // 「Copy Selection」が提供する選択を保持しなければならないため）。`getBuffer` は `[stdout]` を
  // キーとする `useCallback` なので、このクリーンアップはアンマウント時に 1 回だけ実行される。
  // 【補足】`useEffect(() => () => ...)` は「何もしない effect 本体が、クリーンアップ関数を返す」形。
  useEffect(() => () => getBuffer()?.setSelection(null), [getBuffer]);

  // Expose the live selection to an external query ref (context menu "Copy
  // Selection"). A collapsed char-mode selection is a bare click (cleared on
  // release anyway) and carries no text; a collapsed word/line span still
  // holds its cell(s), so it stays offerable.
  // 現在の選択を外部の問い合わせ用 ref に公開する（右クリックメニューの「Copy Selection」）。
  // char モードで 1 点に縮退した選択は単なるクリック（どうせ離したときにクリアされる）でテキストを
  // 持たない。一方、1 点に縮退した単語 / 行の範囲はセルを保持しているので、提供対象のままにする。
  const selectionQueryRef = props.selectionQueryRef;
  useEffect(() => {
    if (!selectionQueryRef) {
      return;
    }
    selectionQueryRef.current = {
      getRange: () => {
        const selection = selectionRef.current;
        if (
          selection.isEmpty ||
          (selection.isCollapsed && selection.mode === 'char')
        ) {
          return null;
        }
        return selection.normalized();
      },
    };
    return () => {
      selectionQueryRef.current = null;
    };
  }, [selectionQueryRef]);

  return null;
}
