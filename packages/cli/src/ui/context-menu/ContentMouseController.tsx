/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: VP モード（Virtualized History、アプリ自身が画面全体とスクロールを管理する表示モード）
// で、会話表示領域に対するマウス操作のうち「リンクのクリックで開く」と「右クリックのコンテキストメニュー」を担う
// 描画なし（headless）のコントローラーコンポーネント。
// - components/MainContent.tsx と components/agent-view/AgentChatContent.tsx から配置される。
// - マウスイベントは hooks/useMouseEvents.ts（SGR マウストラッキング）で受け取り、
//   画面上のセル位置を selection/ 配下のスクリーンバッファ・座標変換ユーティリティで合成フレーム上の座標に変換する。
// - メニューの状態は ContextMenuContext.tsx（useContextMenu()）が持ち、描画は ContextMenuOverlay.tsx が行う。
// - テキスト選択は別の TextSelectionController（selection/use-text-selection.tsx）が担当しており、
//   ダブル/トリプルクリック判定のルールをそちらと揃えている。
import { useCallback, useEffect, useRef, type MutableRefObject } from 'react';
import { useStdout } from 'ink';
import {
  createDebugLogger,
  openBrowserSecurely,
} from '@qwen-code/qwen-code-core';
import { useMouseEvents } from '../hooks/useMouseEvents.js';
import type { MouseEvent } from '../utils/mouse.js';
import { copyToClipboard } from '../utils/commandUtils.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import {
  getScreenBuffer,
  type ScreenBuffer,
} from '../selection/screen-buffer.js';
import { getSelectedText } from '../selection/selection-text.js';
import {
  terminalToGrid,
  snapWideChar,
  pointInViewport,
  type ViewportRect,
} from '../selection/selection-coords.js';
import type { Point } from '../selection/selection-state.js';
import { hyperlinkAtCell } from '../utils/hyperlink-at.js';
import {
  useContextMenu,
  contextMenuSize,
  clampMenuPosition,
  type ContextMenuItem,
} from './ContextMenuContext.js';
import {
  MULTI_CLICK_MS,
  type SelectionQuery,
} from '../selection/use-text-selection.js';

// 【補足】ContentMouseController の props。関数 props はイベント発生時点の最新値を読むためのもの。
export interface ContentMouseControllerProps {
  /** Only handled while active (VP mode, no dialog open). （有効時のみ処理する。VP モードかつダイアログ非表示のとき） */
  isActive: boolean;
  /** Reads the history viewport rect at event time (may be null early). （イベント発生時に履歴表示領域の矩形を読む。初期は null の場合あり） */
  getViewportRect: () => ViewportRect | null;
  // 【補足】指定セルがスクロールバー上かを判定する。スクロールバー上のクリックはリンク操作の対象外にする。
  hitTestScrollbar: (location: { col: number; row: number }) => boolean;
  /** Live selection query for the "Copy Selection" item (optional). （「Copy Selection」項目用に現在の選択範囲を問い合わせる参照。省略可） */
  selectionQueryRef?: MutableRefObject<SelectionQuery | null>;
}

const debugLogger = createDebugLogger('CONTENT_MOUSE');

// 【補足】直前のクリック位置・時刻・連続回数（1=シングル, 2=ダブル, 3=トリプル）の記録。
interface ClickRecord {
  x: number;
  y: number;
  time: number;
  count: number;
}

/**
 * Headless controller restoring the two mouse capabilities SGR tracking takes
 * from the terminal in VP mode:
 *
 * - **A plain click opens an OSC 8 link.** The URL is read from the
 *   composited frame cell under the pointer (ink preserves the OSC 8 escape
 *   in per-cell styles), so no markdown re-parsing or column math is
 *   involved. Cmd is not detectable through SGR (it never reaches the app),
 *   which is why the plain click — not a modifier gesture — is the opener.
 *   The click must land on the link cell: a press followed by a move to
 *   another cell is a drag (text selection keeps working), and the open is
 *   delayed by the multi-click window so a double/triple click keeps its
 *   word/line-selection priority — a follow-up press inside the window
 *   cancels the pending open.
 * - **Right-click opens a context menu** (Open Link / Copy Link Address over
 *   a link, Copy Selection over an active selection), rendered by
 *   {@link ContextMenuOverlay}.
 *
 * While the menu is open this controller also owns its mouse interaction
 * (hover highlight, click-to-execute, dismiss on outside press / scroll) and
 * upgrades tracking to `'any'` so bare pointer motion reaches it.
 *
 * 日本語
 * VP モードで SGR マウストラッキングを有効にすると端末から奪われてしまう 2 つのマウス機能を
 * 復元する、描画を持たない（headless）コントローラー。
 *
 * - **通常のクリックで OSC 8 リンクを開く。** URL はポインタ下の合成フレームのセルから読む
 *   （Ink はセルごとのスタイルに OSC 8 エスケープを保持している）ため、Markdown の再解析や桁位置の計算は不要。
 *   Cmd キーは SGR では検出できない（アプリまで届かない）ので、修飾キー付きの操作ではなく通常クリックで開く仕様にしている。
 *   クリックはリンクのセル上で完結する必要がある: 押下後に別セルへ移動したらドラッグ扱い（テキスト選択はそのまま機能する）。
 *   また、ダブル/トリプルクリックによる単語/行選択を優先させるため、リンクを開くのはマルチクリック判定時間だけ遅らせ、
 *   その時間内に次の押下があれば保留中のオープンを取り消す。
 * - **右クリックでコンテキストメニューを開く**（リンク上なら Open Link / Copy Link Address、
 *   選択範囲があれば Copy Selection）。描画は {@link ContextMenuOverlay} が行う。
 *
 * メニュー表示中は、メニューのマウス操作（ホバーでのハイライト、クリックで実行、外側の押下やスクロールで閉じる）も
 * このコントローラーが受け持ち、ボタンを押していないポインタ移動も届くようトラッキングを `'any'` に引き上げる。
 *
 * 【補足】OSC 8 は端末でハイパーリンクを表現するエスケープシーケンス。SGR はマウス位置をエスケープシーケンスで
 * アプリに通知する方式（1006 モード）で、これを有効にすると端末標準のリンククリック・右クリックメニューが使えなくなる。
 * 戻り値は常に null（画面には何も描かない React コンポーネント）。
 */
export function ContentMouseController(
  props: ContentMouseControllerProps,
): null {
  const { stdout } = useStdout();
  const { columns, rows } = useTerminalSize();
  const menu = useContextMenu();
  const bufferRef = useRef<ScreenBuffer | undefined>(undefined);
  // Grid cell of a pending left-press; survives same-cell jitter only.
  // 保留中の左ボタン押下のセル位置。同一セル内の微小な揺れのときだけ保持される。
  // 【補足】useRef は再描画を起こさずに値を保持する入れ物（クラスのインスタンスフィールドに近い）。
  const pressRef = useRef<Point | null>(null);
  // Multi-click chain mirroring TextSelectionController's `near` rule, so a
  // release completing a double/triple click never opens the link under it.
  // TextSelectionController の `near` ルールと同じ規則で連続クリックを追跡し、
  // ダブル/トリプルクリックを完成させるリリースでは、その下のリンクを開かないようにする。
  const lastClickRef = useRef<ClickRecord | null>(null);
  // Link open armed at release; fires after the multi-click window unless a
  // later press, a scroll, or teardown cancels it.
  // ボタンを離した時点で予約されたリンクオープン。後続の押下・スクロール・破棄で取り消されない限り、
  // マルチクリック判定時間の経過後に実行される。
  const pendingOpenRef = useRef<{
    url: string;
    timer: NodeJS.Timeout;
  } | null>(null);
  // 【補足】最新の props を ref に保持し、useCallback 内のハンドラーが古い props を参照しない（stale closure を避ける）ようにする。
  const propsRef = useRef(props);
  propsRef.current = props;

  // 【補足】Ink の描画結果（合成フレーム）を保持するスクリーンバッファを初回アクセス時に取得してキャッシュする。
  const getBuffer = useCallback((): ScreenBuffer | undefined => {
    if (!bufferRef.current) {
      bufferRef.current = getScreenBuffer(stdout);
    }
    return bufferRef.current;
  }, [stdout]);

  /** 1-based terminal cell → wide-char-snapped composited-frame point. （1 始まりの端末セル位置 → 全角文字の境界に合わせた合成フレーム上の座標） */
  // 【補足】フレームが端末より高い場合はフレーム下端が端末下端に揃うため、terminalToGrid() で行のずれを補正する。
  // snapWideChar() は全角文字（2 桁）の右半分を指した場合に左半分へ寄せる。
  const mapPoint = useCallback(
    (event: MouseEvent): Point | null => {
      const buffer = getBuffer();
      if (!buffer) return null;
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

  // Degrade an unopenable link to a clipboard copy with a user-visible hint
  // (mirrors openBrowserSecurely's own manual-open warning) — intentionally
  // console.warn, not the debug logger.
  // 開けないリンクはクリップボードへのコピーに格下げし、ユーザーに見えるヒントを出す
  // （openBrowserSecurely 自身の「手動で開いてください」警告に合わせている）。デバッグロガーではなく
  // 意図的に console.warn を使っている。
  const fallbackCopy = useCallback((url: string) => {
    void copyToClipboard(url)
      .then(() => {
        // eslint-disable-next-line no-console
        console.warn(
          `Link copied to clipboard (not openable directly): ${url}`,
        );
      })
      .catch((error: unknown) => {
        // eslint-disable-next-line no-console
        console.warn(`Unable to copy link to clipboard: ${url}`);
        debugLogger.warn('Clipboard copy failed:', error);
      });
  }, []);

  // 【補足】リンクを開く。http(s) のみブラウザで開き、それ以外のスキームや開けなかった場合はクリップボードへコピーする。
  const openLink = useCallback(
    (url: string) => {
      if (/^https?:\/\//i.test(url)) {
        // openBrowserSecurely still rejects http(s) URLs that fail strict
        // validation (e.g. `https://` with no host — wrappable by the
        // markdown renderer); catch so a crafted link cannot surface an
        // unhandled rejection.
        // openBrowserSecurely は厳格な検証に通らない http(s) URL（例: ホストのない `https://`。
        // Markdown レンダラーがリンク化しうる）を拒否する。細工されたリンクで未処理の Promise 拒否
        // （unhandled rejection）が起きないよう catch しておく。
        // 【補足】`void` は Promise を意図的に await しないことを明示する演算子（lint の floating promise 警告対策）。
        void openBrowserSecurely(url).catch(() => fallbackCopy(url));
        return;
      }
      // OSC 8 also allows mailto:/ftp:/ssh: targets, which
      // openBrowserSecurely rejects by policy.
      // OSC 8 は mailto: / ftp: / ssh: なども許すが、openBrowserSecurely はポリシーとしてそれらを拒否する。
      fallbackCopy(url);
    },
    [fallbackCopy],
  );

  // 【補足】予約中のリンクオープンがあればタイマーを解除して取り消す。
  const cancelPendingOpen = useCallback(() => {
    const pending = pendingOpenRef.current;
    if (pending) {
      clearTimeout(pending.timer);
      pendingOpenRef.current = null;
    }
  }, []);

  // 【補足】リンクオープンを MULTI_CLICK_MS（400ms）後に予約する。既存の予約は先に取り消す。
  const armPendingOpen = useCallback(
    (url: string) => {
      cancelPendingOpen();
      const timer = setTimeout(() => {
        pendingOpenRef.current = null;
        openLink(url);
      }, MULTI_CLICK_MS);
      pendingOpenRef.current = { url, timer };
    },
    [cancelPendingOpen, openLink],
  );

  // 【補足】すべてのマウスイベントの入口。処理の流れ:
  // 1. 押下・スクロールなら保留中のリンクオープンを取り消す。
  // 2. メニュー表示中ならメニュー操作（ホバー/クリック実行/閉じる）として処理する。
  // 3. スクロールやドラッグなら押下アンカー・クリック連鎖を更新して終了。
  // 4. 表示領域外・スクロールバー上なら無視。
  // 5. 右クリックならメニュー項目を組み立てて開く。左押下/左リリースならリンクオープンを予約する。
  const handleMouse = useCallback(
    (event: MouseEvent) => {
      // Any new press or scroll supersedes a pending open: the follow-up
      // press may be the second click of a double-click, and scrolled-away
      // content is no longer what the user meant to open.
      // 新たな押下やスクロールは保留中のオープンを無効にする: 次の押下はダブルクリックの 2 回目かもしれず、
      // スクロールで移動した内容はもはやユーザーが開こうとしたものではない。
      if (event.name.endsWith('-press') || event.name.startsWith('scroll-')) {
        cancelPendingOpen();
      }

      const openMenuState = menu.menu;

      // ── Menu open: own all mouse interaction ──────────────────────────
      // ── メニュー表示中: マウス操作をすべてこちらで処理する ──
      // 【補足】itemIndexOf は枠線 1 行分を引いて行位置を項目インデックスに変換する。
      if (openMenuState) {
        const { position, items } = openMenuState;
        const size = contextMenuSize(items);
        const inMenu = (p: Point): boolean =>
          p.x >= position.x &&
          p.x < position.x + size.width &&
          p.y >= position.y &&
          p.y < position.y + size.height;
        const itemIndexOf = (p: Point): number => p.y - position.y - 1;

        if (event.name === 'move') {
          const p = mapPoint(event);
          if (p && inMenu(p)) {
            const index = itemIndexOf(p);
            if (index >= 0 && index < items.length) {
              menu.setSelectedIndex(index);
            }
          }
          return;
        }
        if (event.name === 'left-press') {
          const p = mapPoint(event);
          if (p && inMenu(p)) {
            const index = itemIndexOf(p);
            if (index >= 0 && index < items.length) {
              menu.executeIndex(index);
              return;
            }
          }
          menu.closeMenu();
          return;
        }
        if (event.name.startsWith('scroll-')) {
          menu.closeMenu();
          return;
        }
        if (event.name === 'right-press') {
          // Close, then fall through and re-open at the new cell.
          // いったん閉じ、そのまま後続処理へ進んで新しいセル位置でメニューを開き直す。
          menu.closeMenu();
        } else if (event.name.endsWith('-press')) {
          // Any other press outside the menu (e.g. middle-press) dismisses
          // it. Releases are ignored so the right-release that opened the
          // menu cannot close it again.
          // メニュー外でのその他の押下（例: 中ボタン）はメニューを閉じる。リリースは無視するので、
          // メニューを開いた右ボタンのリリースで再び閉じてしまうことはない。
          menu.closeMenu();
          return;
        } else {
          return;
        }
      }

      // A pending press anchors to a grid cell, but scrolling swaps the
      // content that cell carries (and streaming reflow moves it too), so any
      // wheel tick invalidates the anchor.
      // 保留中の押下はグリッドセルに紐づくが、スクロールするとそのセルの内容が入れ替わる
      // （ストリーミング中の再レイアウトでも動く）ため、ホイールを 1 目盛り回しただけでアンカーを無効にする。
      if (event.name.startsWith('scroll-')) {
        pressRef.current = null;
        lastClickRef.current = null;
        return;
      }
      if (event.name === 'move' && event.button !== 'none') {
        // A held-button move is a drag. Same-cell jitter keeps the anchor;
        // leaving the cell drops it (this click will not open anything).
        // It also breaks a single-click chain, mirroring
        // TextSelectionController so both controllers agree on whether the
        // next press continues a multi-click. Chains at count ≥ 2 (a held
        // word/line drag) are kept, again mirroring it.
        // ボタンを押したままの移動はドラッグ。同じセル内の揺れならアンカーを保持し、セルを出たら破棄する
        // （このクリックでは何も開かない）。また、シングルクリックの連鎖も切る。これは TextSelectionController と同じ挙動で、
        // 次の押下がマルチクリックの続きかどうかを両コントローラーで一致させるため。
        // 回数が 2 以上の連鎖（単語/行選択のままドラッグ中）は、これも同様に保持する。
        if (lastClickRef.current?.count === 1) {
          lastClickRef.current = null;
        }
        const anchor = pressRef.current;
        if (anchor) {
          const point = mapPoint(event);
          if (!point || point.x !== anchor.x || point.y !== anchor.y) {
            pressRef.current = null;
          }
        }
        return;
      }

      const rect = propsRef.current.getViewportRect();
      if (!rect) return;
      if (
        propsRef.current.hitTestScrollbar({ col: event.col, row: event.row })
      ) {
        return;
      }
      const point = mapPoint(event);
      if (!point || !pointInViewport(point, rect)) return;

      // ── Right-click: build and open the context menu ─────────────────
      // ── 右クリック: コンテキストメニューの項目を組み立てて開く ──
      // 【補足】リンク上なら「Open Link」「Copy Link Address」、選択範囲があれば「Copy Selection」を追加し、
      // 項目が 1 つもなければメニューは開かない。
      if (event.name === 'right-press') {
        const frame = getBuffer()?.frame ?? null;
        const items: ContextMenuItem[] = [];
        const url = hyperlinkAtCell(frame, point.x, point.y);
        if (url) {
          items.push({
            id: 'open-link',
            label: 'Open Link',
            onSelect: () => openLink(url),
          });
          items.push({
            id: 'copy-link',
            label: 'Copy Link Address',
            onSelect: () => {
              void copyToClipboard(url).catch((error: unknown) => {
                debugLogger.warn('Failed to copy link address:', error);
              });
            },
          });
        }
        const range = propsRef.current.selectionQueryRef?.current?.getRange();
        if (range) {
          // Snapshot the selected text now rather than at execute time: the
          // frame can keep streaming while the menu is open, and re-deriving
          // a stale range against new cells would copy the wrong text.
          // 選択テキストは実行時ではなく今の時点でスナップショットを取る: メニュー表示中もフレームは
          // ストリーミングで更新され続けうるので、古い範囲を新しいセルに当て直すと誤ったテキストをコピーしてしまう。
          const selectionText = getSelectedText(frame, range);
          if (selectionText) {
            items.push({
              id: 'copy-selection',
              label: 'Copy Selection',
              onSelect: () => {
                void copyToClipboard(selectionText).catch((error: unknown) => {
                  debugLogger.warn('Failed to copy selected text:', error);
                });
              },
            });
          }
        }
        if (items.length === 0) return;
        // Clamp to the composited frame, not the raw terminal: the overlay
        // can only paint inside the frame, and when the frame overflows the
        // terminal the visible grid rows start below zero-row.
        // 位置は生の端末ではなく合成フレームの範囲にクランプする: オーバーレイはフレーム内にしか描けず、
        // フレームが端末からはみ出す場合、見えているグリッド行は 0 行目より下から始まるため。
        const frameHeight = getBuffer()?.dimensions.height ?? rows;
        const visibleTop = Math.max(0, frameHeight - rows);
        const position = clampMenuPosition(
          { x: point.x, y: Math.max(point.y, visibleTop) },
          contextMenuSize(items),
          columns,
          frameHeight,
        );
        menu.openMenu(items, position);
        return;
      }

      // ── Left click: open the OSC 8 link under the pointer ────────────
      // ── 左クリック: ポインタ下の OSC 8 リンクを開く ──
      // 【補足】押下（left-press）で位置とクリック連鎖を記録し、同じセルでのリリース（left-release）かつ
      // シングルクリックのときだけ armPendingOpen() でオープンを予約する。
      if (event.name === 'left-press') {
        pressRef.current = point;
        // Multi-click chain (double = word, triple = line): the same `near`
        // rule TextSelectionController applies, so the two controllers agree
        // on which release completes a multi-click.
        // 連続クリックの連鎖（ダブル=単語選択、トリプル=行選択）: TextSelectionController と同じ `near` ルール
        // （同じ行・横 1 セル以内・MULTI_CLICK_MS 以内）を使い、どのリリースがマルチクリックを完成させるかを両者で一致させる。
        const now = Date.now();
        const prev = lastClickRef.current;
        const near =
          prev != null &&
          prev.y === point.y &&
          Math.abs(prev.x - point.x) <= 1 &&
          now - prev.time < MULTI_CLICK_MS;
        lastClickRef.current = {
          x: point.x,
          y: point.y,
          time: now,
          count: near ? Math.min(prev!.count + 1, 3) : 1,
        };
        return;
      }
      if (event.name === 'left-release') {
        const press = pressRef.current;
        pressRef.current = null;
        if (!press || press.x !== point.x || press.y !== point.y) return;
        // A release completing a multi-click belongs to word/line selection,
        // not to link opening.
        // マルチクリックを完成させるリリースは単語/行選択のためのもので、リンクを開くためではない。
        if (lastClickRef.current?.count !== 1) return;
        const url = hyperlinkAtCell(
          getBuffer()?.frame ?? null,
          point.x,
          point.y,
        );
        if (url) {
          armPendingOpen(url);
        }
        return;
      }
    },
    [
      menu,
      mapPoint,
      getBuffer,
      openLink,
      armPendingOpen,
      cancelPendingOpen,
      columns,
      rows,
    ],
  );

  // Hover needs bare-motion events (?1003h), which only the open menu wants;
  // stay on the cheaper button level otherwise.
  // ホバーにはボタンなしの移動イベント（?1003h）が必要だが、それを必要とするのはメニュー表示中だけ。
  // それ以外は負荷の軽いボタンレベルのトラッキングに留める。
  useMouseEvents(handleMouse, {
    isActive: props.isActive,
    tracking: menu.menu !== null ? 'any' : 'button',
  });

  // Close a stranded menu and drop a pending open when the controller
  // deactivates (a dialog opening mid-interaction) or unmounts (a view switch
  // removing MainContent while the menu is open). Without this the menu stays
  // rendered — provider-level state that outlives its owner — while every VP
  // mouse consumer stays quieted for an overlay nobody can dismiss except
  // Esc; and the orphaned timer would still open the link.
  // コントローラーが無効化されたとき（操作中にダイアログが開いた）やアンマウントされたとき
  // （メニュー表示中にビュー切り替えで MainContent が消えた）は、取り残されたメニューを閉じ、保留中のオープンも破棄する。
  // これがないと、メニューの状態はプロバイダー側にあり所有者より長生きするため描画され続け、
  // Esc 以外で閉じられないオーバーレイのために VP のマウス処理すべてが沈黙したままになる。さらに孤立したタイマーがリンクを開いてしまう。
  // 【補足】useEffect が返す関数はクリーンアップ関数で、依存値の変化時やアンマウント時に呼ばれる。
  const { closeMenu } = menu;
  const isActive = props.isActive;
  useEffect(() => {
    if (!isActive) {
      closeMenu();
      cancelPendingOpen();
    }
    return () => {
      closeMenu();
      cancelPendingOpen();
    };
  }, [isActive, closeMenu, cancelPendingOpen]);

  // The position clamp runs once, at open time. A resize while open can push
  // the menu outside the composited frame where it renders invisibly — yet
  // menu !== null keeps every VP mouse consumer quiet, and the still-mounted
  // overlay's keypress handler would execute the invisible item on Enter.
  // Close on any dimension change instead.
  // 位置のクランプはメニューを開いた時点で 1 回だけ行われる。表示中にリサイズされるとメニューが合成フレーム外に
  // 押し出されて見えなくなるが、menu !== null のため VP のマウス処理はすべて沈黙したままで、
  // マウントされたままのオーバーレイのキー入力ハンドラーは Enter で見えない項目を実行してしまう。
  // そこで、端末サイズが変わったら常にメニューを閉じる。
  const prevSizeRef = useRef({ columns, rows });
  useEffect(() => {
    const prev = prevSizeRef.current;
    prevSizeRef.current = { columns, rows };
    if (prev.columns !== columns || prev.rows !== rows) {
      closeMenu();
    }
  }, [columns, rows, closeMenu]);

  return null;
}
