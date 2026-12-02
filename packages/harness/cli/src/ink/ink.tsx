/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

/// <reference path="./types.d.ts" />
import autoBind from 'auto-bind';
import {
  closeSync,
  constants as fsConstants,
  openSync,
  readSync,
  writeSync,
} from 'fs';
import noop from 'lodash-es/noop.js';
import throttle from 'lodash-es/throttle.js';
import { type ReactNode } from 'react';
import type { FiberRoot } from 'react-reconciler';
import { ConcurrentRoot } from 'react-reconciler/constants.js';
import { onExit } from 'signal-exit';
import { flushInteractionTime } from './stubs/state.js';
import { FocusManager } from './focus.js';
import { getYogaCounters } from './stubs/yoga-counters.js';
import { logForDebugging } from './stubs/debug.js';
import { logError } from './stubs/log.js';
import { format } from 'util';
import App from './components/App.js';
import type {
  CursorDeclaration,
  CursorDeclarationSetter,
} from './components/CursorDeclarationContext.js';
import { FRAME_INTERVAL_MS } from './constants.js';
import * as dom from './dom.js';
import { emptyFrame, type Frame, type FrameEvent } from './frame.js';
import instances from './instances.js';
import { LogUpdate } from './log-update.js';
import { nodeCache } from './node-cache.js';
import { optimize } from './optimizer.js';
import reconciler, {
  getLastCommitMs,
  getLastYogaMs,
  recordYogaMs,
  resetProfileCounters,
} from './reconciler.js';
import { didLayoutShift } from './render-node-to-output.js';
import createRenderer, { type Renderer } from './renderer.js';
import {
  CharPool,
  createScreen,
  HyperlinkPool,
  migrateScreenPools,
  StylePool,
} from './screen.js';
import {
  SYNC_OUTPUT_SUPPORTED,
  supportsExtendedKeys,
  type Terminal,
  writeDiffToTerminal,
} from './terminal.js';
import {
  clampCursorMoveY,
  CURSOR_HOME,
  cursorMove,
  cursorPosition,
  DISABLE_KITTY_KEYBOARD,
  DISABLE_MODIFY_OTHER_KEYS,
  ENABLE_KITTY_KEYBOARD,
  ENABLE_MODIFY_OTHER_KEYS,
  ERASE_SCREEN,
  ERASE_SCROLLBACK,
  eraseToEndOfScreen,
  RESET_SCROLL_REGION,
} from './termio/csi.js';
import {
  DBP,
  DFE,
  DISABLE_MOUSE_TRACKING,
  ENABLE_MOUSE_TRACKING,
  ENTER_ALT_SCREEN,
  EXIT_ALT_SCREEN,
  SHOW_CURSOR,
} from './termio/dec.js';
import { RESTORE_CURSOR, SAVE_CURSOR } from './termio/esc.js';
import {
  hasReportedProgramStatus,
  markProgramStatusReported,
} from './program-status.js';
import { CLEAR_PROGRAM_STATUS } from './termio/programStatus.js';
import {
  CLEAR_ITERM2_PROGRESS,
  CLEAR_TAB_STATUS,
  LINK_END,
  supportsTabStatus,
  wrapForMultiplexer,
} from './termio/osc.js';
import {
  flushResizeObserversSync,
  triggerResizeObservers,
} from './compat/ResizeObserver.js';
import {
  type AfterLayoutRegistry,
  createAfterLayoutRegistry,
} from './layout-effects.js';

// Alt-screen: renderer.ts sets cursor.visible = !isTTY || screen.height===0,
// which is always false in alt-screen (TTY + content fills screen).
// Reusing a frozen object saves 1 allocation per frame.
// 代替画面では TTY に内容が画面いっぱいに入るため、renderer.ts が求める cursor.visible は常に false になる。
// 凍結したオブジェクトを再利用し、フレームごとの割り当てを1回省く。
const ALT_SCREEN_ANCHOR_CURSOR = Object.freeze({
  x: 0,
  y: 0,
  visible: false,
});
// Upper bound on layout→measure→setState rounds inside one frame. Three is
// generous for the real chains (controls height → available height → list
// measurement); hitting it means something is oscillating, and the frame is
// repainted next tick rather than looping synchronously forever.
// 1フレーム内でレイアウト計算、測定、setState を繰り返す回数の上限。
// コントロールの高さから利用可能な高さを求め、一覧を測定するような実際の連鎖には3回で十分。
// 上限に達した場合は値が行き来しているので、同期的に繰り返し続けず次のティックで再描画する。
const MAX_LAYOUT_SETTLE_PASSES = 3;

const CURSOR_HOME_PATCH = Object.freeze({
  type: 'stdout' as const,
  content: CURSOR_HOME,
});

// Cached per-Ink-instance, invalidated on resize. frame.cursor.y for
// alt-screen is always terminalRows - 1 (renderer.ts).
// Ink のインスタンスごとにキャッシュし、サイズ変更で無効化する。
// 代替画面の frame.cursor.y は、renderer.ts により常に terminalRows − 1 になる。
function makeAltScreenParkPatch(terminalRows: number) {
  return Object.freeze({
    type: 'stdout' as const,
    content: cursorPosition(terminalRows, 1),
  });
}
export type Options = {
  stdout: NodeJS.WriteStream;
  stdin: NodeJS.ReadStream;
  stderr: NodeJS.WriteStream;
  exitOnCtrlC: boolean;
  patchConsole: boolean;
  waitUntilExit?: () => Promise<void>;
  onFrame?: (event: FrameEvent) => void;
};
export default class Ink {
  private readonly log: LogUpdate;
  private readonly terminal: Terminal;
  private scheduleRender: (() => void) & {
    cancel?: () => void;
  };
  // Ignore last render after unmounting a tree to prevent empty output before exit
  // 終了直前に空の出力が表示されないよう、ツリーのアンマウント後は最後の描画を無視する。
  private isUnmounted = false;
  private isPaused = false;
  private readonly container: FiberRoot;
  private rootNode: dom.DOMElement;
  private renderer: Renderer;
  private readonly stylePool: StylePool;
  private charPool: CharPool;
  private hyperlinkPool: HyperlinkPool;
  private exitPromise?: Promise<void>;
  private restoreConsole?: () => void;
  private restoreStderr?: () => void;
  private readonly unsubscribeTTYHandlers?: () => void;
  private terminalColumns: number;
  private terminalRows: number;
  private currentNode: ReactNode = null;
  private frontFrame: Frame;
  private backFrame: Frame;
  private lastPoolResetTime = performance.now();
  private drainTimer: ReturnType<typeof setTimeout> | null = null;
  // Set by onComputeLayout after every commit; cleared by computeLayoutNow.
  // コミットのたびに onComputeLayout がセットし、computeLayoutNow がクリアする。
  private layoutDirty = false;
  // Re-entrancy guard for the per-frame settle loop, which commits React work
  // and would otherwise re-enter through onRender/onImmediateRender.
  // フレーム内でレイアウトを収束させるループの再入を防ぐ。
  // ループ内の React コミットで onRender または onImmediateRender から再び呼ばれるため。
  private isSettling = false;
  private readonly afterLayoutRegistry: AfterLayoutRegistry =
    createAfterLayoutRegistry();
  private lastYogaCounters: {
    ms: number;
    visited: number;
    measured: number;
    cacheHits: number;
    live: number;
  } = {
    ms: 0,
    visited: 0,
    measured: 0,
    cacheHits: 0,
    live: 0,
  };
  private altScreenParkPatch: Readonly<{
    type: 'stdout';
    content: string;
  }>;
  // Set by <AlternateScreen> via setAltScreenActive(). Controls the
  // renderer's cursor.y clamping (keeps cursor in-viewport to avoid
  // LF-induced scroll when screen.height === terminalRows) and gates
  // alt-screen-aware SIGCONT/resize/unmount handling.
  // AlternateScreen が setAltScreenActive() で設定する。
  // 描画時に cursor.y を表示領域内に収め、高さが端末の行数と一致したときに LF でスクロールするのを防ぐ。
  // また、SIGCONT、サイズ変更、アンマウント時の代替画面用処理を切り替える。
  private altScreenActive = false;
  // Set alongside altScreenActive so SIGCONT resume knows whether to
  // re-enable mouse tracking (not all <AlternateScreen> uses want it).
  // altScreenActive と一緒に設定し、SIGCONT での再開時にマウス追跡を戻すべきか判定する。
  // すべての AlternateScreen で追跡が必要なわけではない。
  private altScreenMouseTracking = false;
  // True when the previous frame's screen buffer cannot be trusted for
  // blit — resetFramesForAltScreen() replaced it with blanks, or
  // a destructive clear reset it to 0×0. Forces one full-render frame;
  // steady-state frames after clear it and regain the blit + narrow-damage
  // fast path.
  // resetFramesForAltScreen() で前フレームが空白に置き換わった場合や、画面消去で 0×0 に戻った場合は、前フレームからの転写に使えない。
  // 次の1フレームを全面描画するとフラグが消え、以後は転写と変更範囲だけの比較に戻せる。
  private prevFrameContaminated = false;
  // Native cursor positioning: a component (via useDeclaredCursor) declares
  // where the caret is; onRender parks the physical terminal cursor there
  // so the OS IME candidate window appears at the right position.
  // コンポーネントが useDeclaredCursor でキャレット位置を宣言し、onRender が実際の端末カーソルをそこに置く。
  // これにより OS の IME 候補ウィンドウが正しい位置に表示される。
  private cursorDeclaration: CursorDeclaration | null = null;
  private displayCursor: { x: number; y: number } | null = null;
  private setCursorDeclaration: CursorDeclarationSetter = (
    decl,
    clearIfNode,
  ) => {
    if (
      decl === null &&
      clearIfNode !== undefined &&
      this.cursorDeclaration?.node !== clearIfNode
    ) {
      return;
    }
    this.cursorDeclaration = decl;
  };
  constructor(private readonly options: Options) {
    autoBind(this);
    if (this.options.patchConsole) {
      this.restoreConsole = this.patchConsole();
      this.restoreStderr = this.patchStderr();
    }
    this.terminal = {
      stdout: options.stdout,
      stderr: options.stderr,
    };
    this.terminalColumns = options.stdout.columns || 80;
    this.terminalRows = options.stdout.rows || 24;
    this.altScreenParkPatch = makeAltScreenParkPatch(this.terminalRows);
    this.stylePool = new StylePool();
    this.charPool = new CharPool();
    this.hyperlinkPool = new HyperlinkPool();
    this.frontFrame = emptyFrame(
      this.terminalRows,
      this.terminalColumns,
      this.stylePool,
      this.charPool,
      this.hyperlinkPool,
    );
    this.backFrame = emptyFrame(
      this.terminalRows,
      this.terminalColumns,
      this.stylePool,
      this.charPool,
      this.hyperlinkPool,
    );

    // Keep the shell prefix through the current cursor in native scrollback,
    // discard stale cells below it, and give the first frame a blank viewport.
    // Saving the cursor is necessary because DECSTBM homes it on some terminals.
    // シェル出力のうち現在のカーソル位置までを端末のスクロールバックに残し、その下の古いセルを捨てて、最初のフレームに空の表示領域を渡す。
    // 一部の端末では DECSTBM がカーソルをホームに戻すため、位置を保存しておく。
    if (options.stdout.isTTY) {
      options.stdout.write(
        LINK_END +
          '\x1b[0m' +
          SAVE_CURSOR +
          RESET_SCROLL_REGION +
          RESTORE_CURSOR +
          eraseToEndOfScreen() +
          '\r\n'.repeat(this.terminalRows) +
          CURSOR_HOME +
          SHOW_CURSOR,
      );
    }

    this.log = new LogUpdate({
      isTTY: (options.stdout.isTTY as boolean | undefined) || false,
      stylePool: this.stylePool,
    });

    // scheduleRender is called from the reconciler's resetAfterCommit, which
    // runs BEFORE React's layout phase (ref attach + useLayoutEffect). Any
    // state set in layout effects — notably the cursorDeclaration from
    // useDeclaredCursor — would lag one commit behind if we rendered
    // synchronously. Deferring to a microtask runs onRender after layout
    // effects have committed, so the native cursor tracks the caret without
    // a one-keystroke lag. Same event-loop tick, so throughput is unchanged.
    // Test env uses onImmediateRender (direct onRender, no throttle) so
    // existing synchronous lastFrame() tests are unaffected.
    // scheduleRender はリコンサイラーの resetAfterCommit から呼ばれる。
    // ここは React が ref を関連付けて useLayoutEffect を実行する前なので、同期的に描画すると useDeclaredCursor のカーソル宣言などが1コミット遅れる。
    // マイクロタスクに送れば、同じイベントループのティック内のレイアウトエフェクト完了後に onRender が走り、処理量を落とさず実際のカーソルが1打鍵遅れるのを防げる。
    // テストは onImmediateRender で直接 onRender を呼ぶので、lastFrame() を同期的に確認できる。
    const deferredRender = (): void => queueMicrotask(this.onRender);
    this.scheduleRender = throttle(deferredRender, FRAME_INTERVAL_MS, {
      leading: true,
      trailing: true,
    });

    // Ignore last render after unmounting a tree to prevent empty output before exit
    // 終了直前に空の出力が表示されないよう、ツリーのアンマウント後は最後の描画を無視する。
    this.isUnmounted = false;

    // Unmount when process exits
    // プロセス終了時にアンマウントする。
    this.unsubscribeExit = onExit(this.unmount, {
      alwaysLast: false,
    });
    if (options.stdout.isTTY) {
      options.stdout.on('resize', this.handleResize);
      process.on('SIGCONT', this.handleResume);
      this.unsubscribeTTYHandlers = () => {
        options.stdout.off('resize', this.handleResize);
        process.off('SIGCONT', this.handleResume);
      };
    }
    this.rootNode = dom.createNode('ink-root');
    this.rootNode.focusManager = new FocusManager(() => false);
    this.renderer = createRenderer(this.rootNode, this.stylePool);
    this.rootNode.onRender = this.scheduleRender;
    this.rootNode.onImmediateRender = this.onRender.bind(this);
    // The reconciler calls this after every commit. It only records that the
    // tree changed — the layout itself happens once per frame in
    // computeLayoutNow(). Layout used to run here, which meant a full yoga
    // pass per commit (~2x the frame rate while streaming) even though only
    // the frame consumes the result.
    // コミットのたびにリコンサイラーがここを呼ぶ。
    // ツリーの変更だけを記録し、レイアウト計算は computeLayoutNow() でフレームごとにまとめる。
    // 以前はここで毎コミット Yoga 全体を計算していた。
    // 結果を使うのは描画フレームだけなのに、ストリーミング中にはその約2倍の頻度で計算していた。
    this.rootNode.onComputeLayout = () => {
      this.layoutDirty = true;
    };
    // Readers that run between frames (measureElement from a layout effect,
    // getBoundingBox from a mouse handler) call this to avoid stale geometry.
    // レイアウトエフェクトの measureElement やマウスハンドラーの getBoundingBox など、フレーム間で座標や寸法を読む処理は、古い値を使わないようここを呼ぶ。
    this.rootNode.ensureLayout = this.computeLayoutNow;

    this.container = reconciler.createContainer(
      this.rootNode,
      ConcurrentRoot,
      null,
      false,
      null,
      'id',
      noop,
      // onUncaughtError
      noop,
      // onCaughtError
      noop,
      // onRecoverableError
      noop, // onDefaultTransitionIndicator
    );
    if (process.env['DEV'] === 'true') {
      // @ts-expect-error outdated types
      reconciler.injectIntoDevTools();
    }
  }
  /**
   * Recompute yoga layout if a commit has dirtied it. Idempotent and free of
   * React side effects, so it is safe to call from anywhere — including a
   * layout effect or a mouse handler.
   */
  // コミットでレイアウトが古くなった場合に Yoga で計算し直す。
  // 何度呼んでも結果は同じで React 側に副作用がなく、レイアウトエフェクトやマウスハンドラーからも呼べる。
  private computeLayoutNow = (): void => {
    // Guard against accessing freed Yoga nodes after unmount
    // アンマウント後に解放済みの Yoga ノードにアクセスするのを防ぐ。
    if (this.isUnmounted || !this.layoutDirty) {
      return;
    }
    if (!this.rootNode.yogaNode) {
      return;
    }
    this.layoutDirty = false;
    const t0 = performance.now();
    this.rootNode.yogaNode.setWidth(this.terminalColumns);
    this.rootNode.yogaNode.calculateLayout(this.terminalColumns);
    const ms = performance.now() - t0;
    recordYogaMs(ms);
    const c = getYogaCounters();
    // Accumulated across the frame's settle passes so onFrame reports the
    // whole cost rather than only the last pass.
    // onFrame で最後の計算だけでなく全体の所要時間を報告できるよう、フレーム内の各反復の時間を合算する。
    this.lastYogaCounters = {
      ms: this.lastYogaCounters.ms + ms,
      visited: this.lastYogaCounters.visited + c.visited,
      measured: this.lastYogaCounters.measured + c.measured,
      cacheHits: this.lastYogaCounters.cacheHits + c.cacheHits,
      live: c.live,
    };
    // After yoga layout is computed, notify ResizeObservers so components
    // like VirtualizedList can measure their container dimensions.
    // Yoga のレイアウト計算が済んだら ResizeObserver に通知し、VirtualizedList などが自分のコンテナーの寸法を測れるようにする。
    triggerResizeObservers();
  };

  /**
   * Bring layout and the components that read it to a fixed point for this
   * frame, then leave the tree ready to paint.
   *
   * The loop reproduces what used to happen synchronously per commit —
   * layout, measure, setState, layout again — but at most once per frame.
   * `flushSyncFromReconciler` (not `flushSyncWork`) is required: callbacks run
   * outside React's event scope, so their updates land in the default lane and
   * would otherwise survive the loop and leave it falsely converged.
   */
  // 描画前に、レイアウトとそれを参照するコンポーネントの状態をこのフレーム内で収束させる。
  // 以前は各コミットで同期的に走っていたレイアウト、測定、setState、再計算の連鎖を、フレームにつき1回のループで行う。
  // コールバックは React のイベント処理の外で走り、その更新は既定のレーンに入る。
  // flushSyncFromReconciler を使わず flushSyncWork だけにすると、更新がループ後にも残り、収束したと誤認する。
  private settleLayoutForFrame(): void {
    if (this.isSettling) return;
    this.isSettling = true;
    // Both render entry points must be muted: resetAfterCommit calls
    // onImmediateRender under NODE_ENV=test and onRender otherwise, and a
    // flush below will commit.
    // 描画の入口は両方とも一時停止する必要がある。
    // 後続のフラッシュでコミットが起きると、resetAfterCommit が NODE_ENV=test では onImmediateRender、それ以外では onRender を呼ぶため。
    const origOnRender = this.rootNode.onRender;
    const origOnImmediateRender = this.rootNode.onImmediateRender;
    this.rootNode.onRender = noop;
    this.rootNode.onImmediateRender = noop;
    let unsettled = false;
    try {
      for (let pass = 0; pass < MAX_LAYOUT_SETTLE_PASSES; pass++) {
        // Callbacks are armed by a commit, and layout may already have been
        // computed on demand (measureElement, getBoundingBox) since then — so
        // pending work, not just a dirty tree, has to keep the loop going.
        // コミット時にコールバックが実行待ちになるが、その後に measureElement や getBoundingBox が必要に応じてレイアウトを計算済みの場合もある。
        // ループ継続の判定にはツリーの更新フラグだけでなく、保留中の処理も使う。
        if (!this.layoutDirty && !this.afterLayoutRegistry.hasPending()) break;
        this.computeLayoutNow();
        flushResizeObserversSync();
        // flushSyncFromReconciler raises the callbacks' updates to the sync
        // lane; flushSyncWork then drains them. Without the second call the
        // commit lands on a later tick and the frame paints stale geometry.
        // flushSyncFromReconciler でコールバックによる更新を同期レーンに移し、続く flushSyncWork で実行する。
        // 後者がなければコミットは後のティックに回り、このフレームには古い配置が描かれる。
        reconciler.flushSyncFromReconciler(this.runAfterLayoutCallbacks);
        reconciler.flushSyncWork();
      }
      if (this.layoutDirty || this.afterLayoutRegistry.hasPending()) {
        // Did not converge. Paint geometry that matches the committed tree
        // rather than a half-updated frame, and try again next frame.
        // 収束しなかった場合は、更新途中のフレームを描かず、コミット済みのツリーに合う配置を描いて次のフレームで再試行する。
        this.computeLayoutNow();
        unsettled = true;
      }
    } finally {
      this.rootNode.onRender = origOnRender;
      this.rootNode.onImmediateRender = origOnImmediateRender;
      this.isSettling = false;
    }
    if (unsettled) {
      logForDebugging(
        `layout did not settle within ${MAX_LAYOUT_SETTLE_PASSES} passes; ` +
          'repainting next frame',
        { level: 'warn' },
      );
      this.scheduleRender();
    }
  }

  private runAfterLayoutCallbacks = (): void => {
    this.afterLayoutRegistry.runPending();
  };

  private handleResume = () => {
    if (!this.options.stdout.isTTY || this.isUnmounted || this.isPaused) {
      return;
    }

    this.reassertTerminalModes();

    if (this.altScreenActive) {
      this.reenterAltScreen();
    } else {
      this.displayCursor = null;
      this.log.forceReset('recovery');
    }

    this.scheduleRender();
  };

  // NOT debounced. A debounce opens a window where stdout.columns is NEW
  // but this.terminalColumns/Yoga are OLD — any scheduleRender during that
  // window (spinner, clock) makes log-update detect a width change and
  // clear the screen, then the debounce fires and clears again (double
  // blank→paint flicker). useVirtualScroll's height scaling already bounds
  // the per-resize cost; synchronous handling keeps dimensions consistent.
  // サイズ変更は遅延させない。
  // 遅延中に stdout.columns だけが新しく、terminalColumns と Yoga の幅が古い状態でスピナーや時計が scheduleRender を呼ぶと、log-update が幅の変化を検出して消去し、遅延処理でも再び消去して画面が2度ちらつく。
  // サイズ変更ごとの負荷は useVirtualScroll の高さ調整で抑えられるため、同期的な処理で寸法をそろえる。
  private handleResize = () => {
    const cols = this.options.stdout.columns || 80;
    const rows = this.options.stdout.rows || 24;
    // Terminals often emit 2+ resize events for one user action (window
    // settling). Same-dimension events are no-ops; skip to avoid redundant
    // frame resets and renders.
    // ウィンドウの寸法が落ち着くまで、端末が1回の操作でサイズ変更を複数回通知することがある。
    // 寸法が同じイベントを無視して、不要なフレームのリセットと描画を避ける。
    if (cols === this.terminalColumns && rows === this.terminalRows) return;
    this.terminalColumns = cols;
    this.terminalRows = rows;
    this.altScreenParkPatch = makeAltScreenParkPatch(this.terminalRows);

    // Alt-screen resize: clear alt buffer and do a single synchronous
    // repaint. Do NOT exit/re-enter alt — the bounce through main screen
    // causes iTerm2 to capture main-screen content into alt scrollback,
    // which is exactly the "duplicate content on scroll-up" bug.
    // Just erase the visible alt area and repaint atomically.
    // 代替画面のサイズ変更では代替バッファの表示部分を消去し、同期的に一度だけ再描画する。
    // いったんメイン画面を経由すると iTerm2 がその内容を代替画面のスクロールバックに取り込み、上にスクロールしたときに内容が重複するため、画面の切り替えなしに一括で描き直す。
    if (
      this.altScreenActive &&
      !this.isPaused &&
      this.options.stdout.isTTY &&
      this.currentNode !== null
    ) {
      this.options.stdout.write(
        ERASE_SCREEN +
          CURSOR_HOME +
          (this.altScreenMouseTracking ? ENABLE_MOUSE_TRACKING : ''),
      );
      this.resetFramesForAltScreen();
      // Suppress onRender from reconciler's resetAfterCommit during render().
      // render() の実行中は、リコンサイラーの resetAfterCommit からの onRender を抑止する。
      const origOnRender = this.rootNode.onRender;
      this.rootNode.onRender = noop;
      try {
        this.render(this.currentNode);
      } catch (e) {
        this.rootNode.onRender = origOnRender;
        throw e;
      }
      this.rootNode.onRender = origOnRender;
      this.scheduleRender.cancel?.();
      this.onRender();
      return;
    }

    // Re-render the React tree with updated props so the context value changes.
    // React's commit phase will call onComputeLayout() to recalculate yoga layout
    // with the new dimensions, then call onRender() to render the updated frame.
    // We don't call scheduleRender() here because that would render before the
    // layout is updated, causing a mismatch between viewport and content dimensions.
    // 更新した props で React ツリーを再描画し、コンテキストの値に反映する。
    // コミット時に onComputeLayout() で新しい寸法に合わせて Yoga レイアウトを計算し、続いて onRender() がフレームを描く。
    // ここで先に scheduleRender() を呼ぶと、表示領域と古いレイアウトの寸法が食い違う。

    // Keep the Windows path synchronous to avoid ConPTY's async resize echo,
    // but let LogUpdate own the viewport reset instead of writing CSI 2J/3J.
    // Windows では ConPTY がサイズ変更を非同期で返す影響を避けるため、同期処理を保つ。
    // 表示領域のリセットは LogUpdate に任せ、CSI 2J/3J を直接書き込まない。
    if (
      process.platform === 'win32' &&
      !this.altScreenActive &&
      !this.isPaused &&
      this.options.stdout.isTTY &&
      this.currentNode !== null
    ) {
      this.log.forceReset('resize');
      const origOnRender = this.rootNode.onRender;
      this.rootNode.onRender = noop;
      try {
        this.render(this.currentNode);
      } finally {
        this.rootNode.onRender = origOnRender;
      }
      this.scheduleRender.cancel?.();
      this.onRender();
      return;
    }

    if (this.currentNode !== null) {
      this.render(this.currentNode);
    }
  };
  resolveExitPromise: () => void = () => {};
  rejectExitPromise: (reason?: Error) => void = () => {};
  unsubscribeExit: () => void = () => {};

  /**
   * First half of `enterAlternateScreen()`: pause Ink, suspend stdin, and turn
   * off every terminal mode that generates input — kitty keyboard,
   * modifyOtherKeys, mouse tracking, focus reporting.
   *
   * Disabling them is not optional on that path. stdin is suspended (listeners
   * removed, raw mode off), so nothing drains it and the tty echoes whatever
   * arrives straight onto the screen: focus reporting alone paints `^[[O` /
   * `^[[I` on every focus change, and mouse tracking spews on every pointer
   * move. Restored by `exitAlternateScreen()`.
   *
   * Private on purpose. This is a terminal handoff, appropriate only when a
   * child process takes over the terminal and drives its own termios. A GUI
   * editor needs no handoff at all: leaving raw mode drops the tty into
   * canonical mode, where ECHO paints onto the live frame, ICANON queues
   * keystrokes for late delivery, and ISIG turns Ctrl+C into a session-killing
   * SIGINT. That path drops input in software instead — see inputLockedRef in
   * KeypressContext.
   */
  // enterAlternateScreen() の前半で Ink と stdin を一時停止し、入力を発生させる Kitty キーボード、modifyOtherKeys、マウス追跡、フォーカス報告をすべて無効にする。
  // stdin のリスナーと raw モードを外すと入力が読み取られず、端末がフォーカスの変化やマウス移動の報告を画面にそのまま表示してしまう。
  // exitAlternateScreen() で各モードを戻す。
  // この非公開メソッドは、子プロセスが端末を引き受けて自ら termios を制御する場合に限る。
  // GUI エディターでは引き渡しが不要で、raw モードを外すと ECHO による画面への書き込み、ICANON による入力の遅配、ISIG による Ctrl+C の SIGINT 化が起きるため、KeypressContext の inputLockedRef で入力を捨てる。
  private suspendTerminalModes(): void {
    this.pause();
    this.suspendStdin();
    this.options.stdout.write(
      // Disable extended key reporting first — editors that don't speak
      // CSI-u (e.g. nano) show "Unknown sequence" for every Ctrl-<key> if
      // kitty/modifyOtherKeys stays active.
      // まず拡張キー報告を無効にする。
      // Kitty や modifyOtherKeys を有効にしたままでは、nano など CSI u 非対応のエディターが Ctrl を含むキーを押すたびに不明なシーケンスとして扱う。
      DISABLE_KITTY_KEYBOARD +
        DISABLE_MODIFY_OTHER_KEYS +
        (this.altScreenMouseTracking ? DISABLE_MOUSE_TRACKING : '') +
        '\x1b[?1004l', // disable focus reporting （フォーカスの通知を無効にする。）
    );
  }

  /**
   * Re-arm the terminal modes `suspendTerminalModes()` turned off.
   *
   * Pop-before-push keeps the Kitty stack balanced: a well-behaved editor
   * restores our entry on exit, so without the pop we'd accumulate depth on
   * each round-trip. Terminal editors also write their own modifyOtherKeys
   * level on entry, leaving us unable to tell ctrl+shift+<letter> from
   * ctrl+<letter> until we re-assert ours.
   */
  // suspendTerminalModes() で停止したモードを再設定する。
  // 正しく動作するエディターは終了時にこちらの Kitty 設定に戻すため、先にポップしてからプッシュし、往復ごとにスタックの深さが増えるのを防ぐ。
  // 端末エディターは起動時に modifyOtherKeys のレベルも書き換えるため、こちらの設定を戻さないと Ctrl+Shift+英字と Ctrl+英字を区別できなくなる。
  private writeRestoredInputModes(): void {
    this.options.stdout.write(
      '\x1b[?1004h' +
        (supportsExtendedKeys()
          ? DISABLE_KITTY_KEYBOARD +
            ENABLE_KITTY_KEYBOARD +
            ENABLE_MODIFY_OTHER_KEYS
          : ''),
    );
  }

  /**
   * Pause Ink and hand the terminal over to an external TUI (e.g. git
   * commit editor). In non-fullscreen mode this enters the alt screen;
   * in fullscreen mode we're already in alt so we just clear it.
   * Call `exitAlternateScreen()` when done to restore Ink.
   */
  // Ink を止めて、git commit のエディターなど外部の TUI に端末を引き渡す。
  // 通常表示では代替画面に入り、全画面表示ではすでに代替画面にいるので消去する。
  // 完了時に exitAlternateScreen() で Ink に戻す。
  enterAlternateScreen(): void {
    // Input-mode suspension, then the screen switch.
    // 入力関連のモードを停止してから画面を切り替える。
    this.suspendTerminalModes();
    this.options.stdout.write(
      // If already in alt screen, must exit first so that the erase below
      // clears MAIN screen scrollback (not alt buffer scrollback). iTerm2
      // shows main-screen scrollback when user scrolls up in alt mode.
      // すでに代替画面にいる場合はいったん抜け、後の消去でメイン画面のスクロールバックを消せるようにする。
      // iTerm2 では代替画面を上にスクロールするとメイン画面の履歴が見えるため。
      (this.altScreenActive
        ? EXIT_ALT_SCREEN + '\x1b[2J\x1b[3J\x1b[H' + ENTER_ALT_SCREEN
        : '\x1b[?1049h') +
        '\x1b[0m' +
        // reset attributes
        // 表示属性をリセットする。
        '\x1b[?25h' +
        // show cursor
        // カーソルを表示する。
        '\x1b[2J' +
        // clear alt screen
        // 代替画面を消去する。
        '\x1b[H', // cursor home（カーソルをホーム位置へ戻す。）
    );
  }

  /**
   * Resume Ink after an external TUI handoff with a full repaint.
   * In non-fullscreen mode this exits the alt screen back to main;
   * in fullscreen mode we re-enter alt and clear + repaint.
   *
   * The re-enter matters: terminal editors (vim, nano, less) write
   * smcup/rmcup (?1049h/?1049l), so even though we started in alt,
   * the editor's rmcup on exit drops us to main screen. Without
   * re-entering, the 2J below wipes the user's main-screen scrollback
   * and subsequent renders land in main — native terminal scroll
   * returns, fullscreen scroll is dead.
   */
  // 外部 TUI の終了後に Ink を再開し、全面を描き直す。
  // 通常表示では代替画面を抜けてメイン画面へ戻る。
  // 全画面表示では代替画面に入り直して消去、再描画する。
  // vim、nano、less などは smcup と rmcup を送るため、代替画面で起動しても終了時にはメイン画面になる。
  // 入り直さずに後の 2J を送ると、ユーザーのメイン画面のスクロールバックを消し、それ以降もメイン画面に描いて端末自体がスクロールし、全画面内のスクロールが動かなくなる。
  exitAlternateScreen(): void {
    if (this.altScreenActive) {
      // Fullscreen mode: vim's rmcup dropped us to main. Clear main screen
      // scrollback first (so iTerm2 scroll-up shows nothing), then re-enter alt.
      // 全画面表示では vim の rmcup によりメイン画面に戻っている。
      // iTerm2 で上にスクロールしても履歴が見えないよう、メイン画面のスクロールバックを消してから代替画面に入り直す。
      this.options.stdout.write(
        '\x1b[2J\x1b[3J\x1b[H' +
          // clear main screen + scrollback + home
          // メイン画面とスクロールバックを消去し、カーソルをホームに戻す。
          ENTER_ALT_SCREEN +
          // re-enter alt
          // 代替画面に入り直す。
          '\x1b[2J\x1b[H' +
          // clear alt buffer + home
          // 代替バッファを消去し、カーソルをホームに戻す。
          (this.altScreenMouseTracking ? ENABLE_MOUSE_TRACKING : '') +
          '\x1b[?25l', // hide cursor (Ink manages)（Ink が管理するカーソルを隠す。）
      );
    } else {
      // Non-fullscreen: clear the temporary alt screen, then restore the main
      // screen. The alt buffer is discarded, so CSI 3J is unnecessary and
      // could be interpreted by some terminals as clearing main scrollback.
      // 通常表示では一時的な代替画面を消去してからメイン画面を復元する。
      // 代替バッファは破棄されるので CSI 3J は不要。
      // 一部の端末ではメイン画面のスクロールバックまで消しかねない。
      this.options.stdout.write(
        ERASE_SCREEN +
          CURSOR_HOME +
          EXIT_ALT_SCREEN +
          '\x1b[?25l', // hide cursor （カーソルを隠す。）
      );
    }
    this.resumeStdin();
    if (this.altScreenActive) {
      this.resetFramesForAltScreen();
    } else {
      this.displayCursor = null;
      this.log.forceReset('recovery');
    }
    this.resume();
    this.writeRestoredInputModes();
  }
  onRender() {
    if (this.isUnmounted || this.isPaused || this.isSettling) {
      return;
    }
    // Entering a render cancels any pending drain tick — this render will
    // handle the drain (and re-schedule below if needed). Prevents a
    // wheel-event-triggered render AND a drain-timer render both firing.
    // 描画を始めるときに保留中のスクロール処理のタイマーを取り消す。
    // この描画で残りを処理し、必要なら改めて予定する。
    // ホイールイベントとタイマーの両方が描画を起動するのを防ぐ。
    if (this.drainTimer !== null) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }

    // Flush deferred interaction-time update before rendering so we call
    // Date.now() at most once per frame instead of once per keypress.
    // Done before the render to avoid dirtying state that would trigger
    // an extra React re-render cycle.
    // 最後に操作した時刻の保留更新を描画前に反映し、Date.now() を打鍵ごとではなく最大で1フレームに1回だけ呼ぶ。
    // 先に反映して、この更新だけで React の再描画がもう1回起きるのを避ける。
    flushInteractionTime();
    // Layout is no longer computed per commit; bring it (and everything that
    // measures it) to a fixed point before painting.
    // レイアウトはコミットごとに計算しない。
    // 描画前にそれ自体と、それを測定する処理の結果を収束させる。
    this.settleLayoutForFrame();
    const renderStart = performance.now();
    const terminalWidth = this.options.stdout.columns || 80;
    const terminalRows = this.options.stdout.rows || 24;
    const frame = this.renderer({
      frontFrame: this.frontFrame,
      backFrame: this.backFrame,
      isTTY: this.options.stdout.isTTY,
      terminalWidth,
      terminalRows,
      altScreen: this.altScreenActive,
      prevFrameContaminated: this.prevFrameContaminated,
    });
    const rendererMs = performance.now() - renderStart;

    // Full-damage backstop: applies on BOTH alt-screen and main-screen.
    // Layout shifts (spinner appears, status line resizes) can leave stale
    // cells at sibling boundaries that per-node damage tracking misses.
    // didLayoutShift() tracks exactly this (any node's cached yoga
    // position/size differs from current, or a child was removed).
    // Steady-state frames (spinner rotate, clock tick, text stream into
    // fixed-height box) don't shift layout, so normal damage bounds are
    // correct and diffEach only compares the damaged region.
    // prevFrameContaminated covers explicit cache invalidation/clear cleanup.
    // 代替画面とメイン画面の両方で、必要に応じ画面全体を差分比較する。
    // スピナーの出現やステータス行の高さの変化で配置がずれると、兄弟ノードの境目に、ノード別の変更範囲では拾えない古いセルが残る。
    // didLayoutShift() は Yoga の位置・寸法がキャッシュと違う場合や子の削除を検出する。
    // スピナーの回転、時計の更新、固定高の枠への文字追加など、配置が動かないフレームでは通常の変更範囲だけを diffEach で比べる。
    // 明示的なキャッシュ無効化や消去後の処理は prevFrameContaminated で扱う。
    if (didLayoutShift() || this.prevFrameContaminated) {
      frame.screen.damage = {
        x: 0,
        y: 0,
        width: frame.screen.width,
        height: frame.screen.height,
      };
    }

    // Alt-screen: anchor the physical cursor to (0,0) before every diff.
    // All cursor moves in log-update are RELATIVE to prev.cursor; if tmux
    // (or any emulator) perturbs the physical cursor out-of-band (status
    // bar refresh, pane redraw, Cmd+K wipe), the relative moves drift and
    // content creeps up 1 row/frame. CSI H resets the physical cursor;
    // passing prev.cursor=(0,0) makes the diff compute from the same spot.
    // Self-healing against any external cursor manipulation. Main-screen
    // can't do this — cursor.y tracks scrollback rows CSI H can't reach.
    // The CSI H write is deferred until after the diff is computed so we
    // can skip it for empty diffs (no writes → physical cursor unused).
    // 代替画面では差分を描く前に実際のカーソルを (0,0) にそろえる。
    // log-update の相対移動は prev.cursor が基準なので、tmux のステータスバーやペインの再描画、Cmd+K での消去などによって端末側で位置が変わると、1フレームごとに内容が1行上へずれてしまう。
    // CSI H で実際のカーソルを戻し、比較側の prev.cursor も (0,0) にする。
    // メイン画面では cursor.y が CSI H では届かないスクロールバックの行を指すため、この方式は使えない。
    // 差分が空なら書き込みも不要なので、CSI H の出力は差分計算後まで遅らせる。
    let prevFrame = this.frontFrame;
    // Main-screen preamble: if we previously parked the cursor at a
    // declared position, the diff engine assumes it starts at
    // prevFrame.cursor. Prepend a move back before the diff.
    // メイン画面の差分描画の準備。
    // 直前に宣言された位置へカーソルを置いた場合は、差分処理が前提にする prevFrame.cursor に先に戻す。
    let cursorPreamble: string | null = null;
    if (this.displayCursor !== null && !this.altScreenActive) {
      const pdx = this.frontFrame.cursor.x - this.displayCursor.x;
      const pdy = clampCursorMoveY(
        this.frontFrame.cursor.y - this.displayCursor.y,
        terminalRows,
      );
      if (pdx !== 0 || pdy !== 0) {
        cursorPreamble = cursorMove(pdx, pdy);
      }
    }
    if (this.altScreenActive) {
      prevFrame = {
        ...this.frontFrame,
        cursor: ALT_SCREEN_ANCHOR_CURSOR,
      };
    }
    const tDiff = performance.now();
    const diff = this.log.render(
      prevFrame,
      frame,
      this.altScreenActive,
      // DECSTBM needs BSU/ESU atomicity — without it the outer terminal
      // renders the scrolled-but-not-yet-repainted intermediate state.
      // tmux is the main case (re-emits DECSTBM with its own timing and
      // doesn't implement DEC 2026, so SYNC_OUTPUT_SUPPORTED is false).
      // DECSTBM には BSU と ESU による一括更新が必要。
      // これがないと外側の端末が、スクロールしたがまだ描き直していない中間状態を表示する。
      // 主な例は、独自のタイミングで DECSTBM を再出力し、DEC 2026 に対応しないため SYNC_OUTPUT_SUPPORTED が false になる tmux。
      SYNC_OUTPUT_SUPPORTED,
    );
    const diffMs = performance.now() - tDiff;
    // Swap buffers
    // バッファを入れ替える。
    this.backFrame = this.frontFrame;
    this.frontFrame = frame;

    // Periodically reset char/hyperlink pools to prevent unbounded growth
    // during long sessions. 5 minutes is infrequent enough that the O(cells)
    // migration cost is negligible. Reuses renderStart to avoid extra clock call.
    // 長時間のセッションで文字やハイパーリンクのプールが増え続けないよう、定期的にリセットする。
    // 間隔が5分あれば、セル数に比例する移行コストは無視できる。
    // 時計の読み取りを増やさないよう renderStart を再利用する。
    if (renderStart - this.lastPoolResetTime > 5 * 60 * 1000) {
      this.resetPools();
      this.lastPoolResetTime = renderStart;
    }
    const flickers: FrameEvent['flickers'] = [];
    for (const patch of diff) {
      if (
        patch.type === 'clearTerminal' ||
        patch.type === 'eraseViewport'
      ) {
        flickers.push({
          desiredHeight: frame.screen.height,
          availableHeight: frame.viewport.height,
          reason: patch.reason,
        });
      }
    }
    const tOptimize = performance.now();
    const optimized = optimize(diff);
    const optimizeMs = performance.now() - tOptimize;
    const hasDiff = optimized.length > 0;
    const hasTerminalReset = optimized.some(
      (patch) =>
        patch.type === 'eraseViewport' || patch.type === 'clearTerminal',
    );
    // Main-screen preamble: move cursor back from park position before diff.
    // メイン画面では差分を描く前に、待機位置にあるカーソルを元に戻す。
    if (
      cursorPreamble !== null &&
      hasDiff &&
      !hasTerminalReset &&
      !this.altScreenActive
    ) {
      optimized.unshift({ type: 'stdout' as const, content: cursorPreamble });
    }
    if (this.altScreenActive && hasDiff) {
      // Prepend CSI H to anchor the physical cursor to (0,0) so
      // log-update's relative moves compute from a known spot (self-healing
      // against out-of-band cursor drift, see the ALT_SCREEN_ANCHOR_CURSOR
      // comment above). Append CSI row;1 H to park the cursor at the bottom
      // row (where the prompt input is) — without this, the cursor ends
      // wherever the last diff write landed (a different row every frame),
      // making iTerm2's cursor guide flicker as it chases the cursor.
      // BSU/ESU protects content atomicity but iTerm2's guide tracks cursor
      // position independently. Parking at bottom (not 0,0) keeps the guide
      // where the user's attention is.
      //
      // 差分の先頭に CSI H を付けて実際のカーソルを (0,0) にそろえ、log-update が既知の位置から相対移動できるようにする。
      // 上の ALT_SCREEN_ANCHOR_CURSOR の説明どおり、外部要因でずれた位置も修正される。
      // 最後に CSI で入力欄のある最下行の先頭へ移動する。
      // 差分の最後の書き込み位置はフレームごとに変わるので、そこに放置すると iTerm2 のカーソルガイドが追いかけてちらつく。
      // BSU と ESU が内容を一括表示してもガイドは独立して動くため、ユーザーが見ている最下行に置く。
      optimized.unshift(CURSOR_HOME_PATCH);
      optimized.push(this.altScreenParkPatch);
    }

    // Native cursor positioning: park the terminal cursor at the declared
    // position so IME preedit text renders inline and screen readers /
    // magnifiers can follow the input. nodeCache holds the absolute screen
    // rect populated by renderNodeToOutput this frame — if the declared
    // node didn't render (stale declaration after remount, or scrolled out
    // of view), it won't be in the cache and no move is emitted.
    // 宣言された位置に端末カーソルを置き、IME の未確定文字を入力欄に表示し、スクリーンリーダーや拡大鏡が追従できるようにする。
    // nodeCache には、このフレームで renderNodeToOutput が求めた絶対座標の矩形が入る。
    // 再マウント後に古い宣言が残ったり、スクロールで画面外に出たりして対象ノードを描いていなければ、キャッシュに存在せずカーソルも移動しない。
    const decl = this.cursorDeclaration;
    const rect = decl !== null ? nodeCache.get(decl.node) : undefined;
    const target =
      decl !== null && rect !== undefined
        ? { x: rect.x + decl.relativeX, y: rect.y + decl.relativeY }
        : null;
    const parked = this.displayCursor;
    const targetMoved =
      target !== null &&
      (parked === null || parked.x !== target.x || parked.y !== target.y);
    if (hasDiff || targetMoved || (target === null && parked !== null)) {
      if (target !== null) {
        if (this.altScreenActive) {
          // Absolute CUP (1-indexed); replaces the default bottom-row park.
          // 1 から数える絶対座標の CUP を使い、既定の最下行への移動を置き換える。
          const row = Math.min(Math.max(target.y + 1, 1), terminalRows);
          const col = Math.min(Math.max(target.x + 1, 1), terminalWidth);
          // Remove the default altScreenParkPatch (last element) and
          // replace with the declared cursor position.
          // 末尾にある既定の altScreenParkPatch を取り除き、宣言されたカーソル位置への移動に置き換える。
          if (this.altScreenActive && optimized.length > 0) {
            const last = optimized[optimized.length - 1];
            if (
              last &&
              'content' in last &&
              last.content === this.altScreenParkPatch.content
            ) {
              optimized[optimized.length - 1] = {
                type: 'stdout' as const,
                content: cursorPosition(row, col),
              };
            } else {
              optimized.push({
                type: 'stdout' as const,
                content: cursorPosition(row, col),
              });
            }
          }
        } else {
          // Main screen: move cursor from frame.cursor to target.
          // メイン画面では frame.cursor から目的の位置へカーソルを移す。
          const from =
            !hasDiff && parked !== null
              ? parked
              : { x: frame.cursor.x, y: frame.cursor.y };
          const dx = target.x - from.x;
          const dy = clampCursorMoveY(target.y - from.y, terminalRows);
          if (dx !== 0 || dy !== 0) {
            optimized.push({
              type: 'stdout' as const,
              content: cursorMove(dx, dy),
            });
          }
        }
        this.displayCursor = target;
      } else {
        // Declaration cleared (input blur, unmount).
        // 入力欄がフォーカスを失ったかアンマウントされ、カーソル位置の宣言が解除された。
        if (parked !== null && !this.altScreenActive && !hasDiff) {
          const rdx = frame.cursor.x - parked.x;
          const rdy = clampCursorMoveY(frame.cursor.y - parked.y, terminalRows);
          if (rdx !== 0 || rdy !== 0) {
            optimized.push({
              type: 'stdout' as const,
              content: cursorMove(rdx, rdy),
            });
          }
        }
        this.displayCursor = null;
      }
    }

    const tWrite = performance.now();
    writeDiffToTerminal(
      this.terminal,
      optimized,
      this.altScreenActive && !SYNC_OUTPUT_SUPPORTED,
      terminalRows,
    );
    const writeMs = performance.now() - tWrite;

    // Update blit safety for the NEXT frame.
    // 次のフレームで前フレームから転写してよいかを更新する。
    this.prevFrameContaminated = false;

    // A ScrollBox has pendingScrollDelta left to drain — schedule the next
    // frame. MUST NOT call this.scheduleRender() here: we're inside a
    // trailing-edge throttle invocation, timerId is undefined, and lodash's
    // debounce sees timeSinceLastCall >= wait (last call was at the start
    // of this window) → leadingEdge fires IMMEDIATELY → double render ~0.1ms
    // apart → jank. Use a plain timeout. If a wheel event arrives first,
    // its scheduleRender path fires a render which clears this timer at
    // the top of onRender — no double.
    //
    // Drain frames are cheap (DECSTBM + ~10 patches, ~200 bytes) so run at
    // quarter interval (~250fps, setTimeout practical floor) for max scroll
    // speed. Regular renders stay at FRAME_INTERVAL_MS via the throttle.
    // ScrollBox に処理しきれない pendingScrollDelta があるので次のフレームを予定する。
    // ここは間引き処理の末尾の呼び出しで、timerId は未設定。
    // ここで scheduleRender() を呼ぶと lodash の debounce が前回呼び出しから待ち時間が過ぎたと判定し、即座に先頭の呼び出しを実行する。
    // 約 0.1 ミリ秒差で二度描画して動きが乱れるため、通常のタイマーを使う。
    // 先にホイールイベントで描画が始まれば onRender の先頭でこのタイマーを消す。
    // 残りのスクロールの描画は DECSTBM と約10件の差分、約200バイトで済むため、通常の4分の1の間隔（setTimeout の実用上の下限に当たる約 250 fps）で動かす。
    // 通常の描画は FRAME_INTERVAL_MS の間引きを保つ。
    if (frame.scrollDrainPending) {
      this.drainTimer = setTimeout(
        () => this.onRender(),
        FRAME_INTERVAL_MS >> 2,
      );
    }
    const yogaMs = getLastYogaMs();
    const commitMs = getLastCommitMs();
    const yc = this.lastYogaCounters;
    // Reset so drain-only frames (no React commit) don't repeat stale values.
    // React のコミットを伴わず残りのスクロールだけを処理するフレームで、古い値を繰り返し使わないようにリセットする。
    resetProfileCounters();
    this.lastYogaCounters = {
      ms: 0,
      visited: 0,
      measured: 0,
      cacheHits: 0,
      live: 0,
    };
    this.options.onFrame?.({
      durationMs: performance.now() - renderStart,
      phases: {
        renderer: rendererMs,
        diff: diffMs,
        optimize: optimizeMs,
        write: writeMs,
        patches: diff.length,
        yoga: yogaMs,
        commit: commitMs,
        yogaVisited: yc.visited,
        yogaMeasured: yc.measured,
        yogaCacheHits: yc.cacheHits,
        yogaLive: yc.live,
      },
      flickers,
    });
  }
  pause(): void {
    // Flush pending React updates and render before pausing.
    // 一時停止の前に、保留中の React 更新を反映して描画する。
    reconciler.flushSyncFromReconciler();
    this.onRender();
    this.isPaused = true;
  }
  resume(): void {
    this.isPaused = false;
    this.onRender();
  }

  /**
   * Reset frame buffers so the next render writes the full screen from scratch.
   * Call this before resume() when the terminal content has been corrupted by
   * an external process (e.g. tmux, shell, full-screen TUI).
   */
  // フレームバッファをリセットし、次の描画で画面全体を一から書き込む。
  // tmux、シェル、全画面の TUI など外部プロセスで端末の表示が崩れた場合は、resume() の前に呼ぶ。
  repaint(): void {
    this.displayCursor = null;
    this.frontFrame = emptyFrame(
      this.frontFrame.viewport.height,
      this.frontFrame.viewport.width,
      this.stylePool,
      this.charPool,
      this.hyperlinkPool,
    );
    this.backFrame = emptyFrame(
      this.backFrame.viewport.height,
      this.backFrame.viewport.width,
      this.stylePool,
      this.charPool,
      this.hyperlinkPool,
    );
    this.log.reset();
  }

  /** Request a renderer-owned active viewport rebuild on the next frame. */
  // 次のフレームで、描画側が現在の表示領域を再構築するよう要求する。
  requestViewportReset(): void {
    if (!this.options.stdout.isTTY || this.isUnmounted || this.isPaused) return;
    this.displayCursor = null;
    this.log.forceReset('recovery');
    this.scheduleRender();
  }

  /** Replace the active transcript and replay its complete logical frame. */
  // 表示中の会話記録を置き換え、その論理フレーム全体を再描画する。
  requestTranscriptReplacement(): void {
    if (!this.options.stdout.isTTY || this.isUnmounted || this.isPaused) return;
    this.displayCursor = null;
    this.log.forceTranscriptReplacement();
    this.scheduleRender();
  }

  /**
   * Clear the active screen and native scrollback without rendering.
   *
   * Callers update the React conversation state at the same time. Scheduling
   * here would replay the old tree before that state commits and copy stale
   * conversation rows back into the freshly cleared terminal.
   */
  // 描画せず、現在の画面と端末のスクロールバックを消去する。
  // 呼び出し側は同時に React の会話状態を更新する。
  // ここで描画を予定すると、その更新のコミット前に古いツリーを描き、消去直後の端末に前の会話の行を戻してしまう。
  clearConversation(): void {
    if (!this.options.stdout.isTTY || this.isUnmounted || this.isPaused) return;
    if (this.altScreenActive) {
      this.options.stdout.write(
        LINK_END +
          '\x1b[0m' +
          EXIT_ALT_SCREEN +
          ERASE_SCREEN +
          ERASE_SCROLLBACK +
          CURSOR_HOME +
          ENTER_ALT_SCREEN +
          ERASE_SCREEN +
          CURSOR_HOME,
      );
      this.resetFramesForAltScreen();
    } else {
      this.options.stdout.write(
        LINK_END +
          '\x1b[0m' +
          ERASE_SCREEN +
          ERASE_SCROLLBACK +
          CURSOR_HOME,
      );
      this.repaint();
      this.prevFrameContaminated = true;
    }
  }

  /**
   * Mark the previous frame as untrustworthy for blit, forcing the next
   * render to do a full-damage diff instead of the per-node fast path.
   *
   * This performs no screen clear or extra stdout write. Call
   * from a useLayoutEffect cleanup when unmounting a tall overlay: the
   * blit fast path can copy stale cells from the overlay frame into rows
   * the shrunken layout no longer reaches, leaving a ghost title/divider.
   * onRender resets the flag at frame end so it's one-shot.
   */
  // 前フレームを転写元に使えないと記録し、次回はノードごとの高速処理に代えて全範囲の差分を計算する。
  // 画面消去や余分な標準出力への書き込みは発生しない。
  // 高いオーバーレイを閉じるときに useLayoutEffect のクリーンアップから呼ぶ。
  // 縮んだレイアウトでは届かない行にオーバーレイの古いセルが転写され、タイトルや区切り線が残るのを防ぐ。
  // onRender がフレームの最後にフラグを戻すため、適用は1回だけ。
  invalidatePrevFrame(): void {
    this.prevFrameContaminated = true;
  }

  /**
   * Called by the <AlternateScreen> component on mount/unmount.
   * Controls cursor.y clamping in the renderer and gates alt-screen-aware
   * behavior in SIGCONT/resize/unmount handlers. Repaints on change so
   * the first alt-screen frame (and first main-screen frame on exit) is
   * a full redraw with no stale diff state.
   */
  // AlternateScreen のマウント時とアンマウント時に呼ぶ。
  // 描画側で cursor.y を収める範囲を変え、SIGCONT、サイズ変更、アンマウントの各ハンドラーの代替画面用動作を切り替える。
  // 切り替え時は描き直し、代替画面に入った直後とメイン画面に戻った直後を、古い差分の状態を使わず全面描画する。
  setAltScreenActive(active: boolean, mouseTracking = false): void {
    if (this.altScreenActive === active) return;
    this.altScreenActive = active;
    this.altScreenMouseTracking = active && mouseTracking;
    if (active) {
      this.resetFramesForAltScreen();
    } else {
      this.displayCursor = null;
      this.log.forceReset('recovery');
    }
  }
  get isAltScreenActive(): boolean {
    return this.altScreenActive;
  }

  /**
   * Re-assert terminal modes after a gap (>5s stdin silence or event-loop
   * stall). Catches tmux detach→attach, ssh reconnect, and laptop
   * sleep/wake — none of which send SIGCONT. The terminal may reset DEC
   * private modes on reconnect; this method restores them.
   *
   * Always re-asserts extended key reporting and mouse tracking. Mouse
   * tracking is idempotent (DEC private mode set-when-set is a no-op). The
   * Kitty keyboard protocol is NOT — CSI >1u is a stack push, so we pop
   * first to keep depth balanced (pop on empty stack is a no-op per spec,
   * so after a terminal reset this still restores depth 0→1). Without the
   * pop, each >5s idle gap adds a stack entry, and the single pop on exit
   * or suspend can't drain them — the shell is left in CSI u mode where
   * Ctrl+C/Ctrl+D leak as escape sequences. The alt-screen
   * re-entry (ERASE_SCREEN + frame reset) is NOT idempotent — it blanks the
   * screen — so it's opt-in via includeAltScreen. The stdin-gap caller fires
   * on ordinary >5s idle + keypress and must not erase; the event-loop stall
   * detector fires on genuine sleep/wake and opts in. tmux attach / ssh
   * reconnect typically send a resize, which already covers alt-screen via
   * handleResize.
   */
  // stdin が5秒を超えて途切れた場合やイベントループが止まった場合に、端末モードを再設定する。
  // SIGCONT が届かない tmux の再接続、SSH の再接続、スリープからの復帰にも対応する。
  // 再接続で DEC のプライベートモードがリセットされる場合があるため、拡張キー報告とマウス追跡を再設定する。
  // マウス追跡の再有効化は何度行ってもよい。
  // Kitty の CSI >1u はスタックに積む操作なので先にポップする。
  // 空でのポップは仕様上何もしないので、端末のリセット後も深さは 0 から 1 に戻る。
  // 先にポップしないと各休止後に深さが増え、終了・一時停止時に1回戻すだけでは足りず、シェルに CSI u モードが残って Ctrl+C や Ctrl+D がエスケープシーケンスとして漏れる。
  // 代替画面への入り直しは消去を伴うため includeAltScreen で明示する。
  // 通常のアイドル後の打鍵では画面を消さず、イベントループ停止で本当のスリープ復帰を検出した場合だけ有効にする。
  // tmux や SSH の再接続では通常サイズ変更が届き、handleResize が代替画面も処理する。
  reassertTerminalModes = (includeAltScreen = false): void => {
    if (!this.options.stdout.isTTY) return;
    // Don't touch the terminal during an editor handoff — re-enabling kitty
    // keyboard here would undo enterAlternateScreen's disable and nano would
    // start seeing CSI-u sequences again.
    // エディターに端末を引き渡している間は端末の設定に触れない。
    // ここで Kitty キーボードを再度有効にすると、enterAlternateScreen による無効化を取り消し、nano に再び CSI u シーケンスが届く。
    if (this.isPaused) return;
    // Extended keys — re-assert if enabled (App.tsx enables these on
    // allowlisted terminals at raw-mode entry; a terminal reset clears them).
    // Pop-before-push keeps Kitty stack depth at 1 instead of accumulating
    // on each call.
    // 拡張キーが有効なら再設定する。
    // App.tsx は対応端末が raw モードに入るときに有効にするが、端末のリセットで解除される。
    // 先にポップしてからプッシュすることで、呼び出すたびに Kitty のスタックが深くならず、深さを 1 に保てる。
    if (supportsExtendedKeys()) {
      this.options.stdout.write(
        DISABLE_KITTY_KEYBOARD +
          ENABLE_KITTY_KEYBOARD +
          ENABLE_MODIFY_OTHER_KEYS,
      );
    }
    if (!this.altScreenActive) return;
    // Mouse tracking — idempotent, safe to re-assert on every stdin gap.
    // マウス追跡は繰り返し有効化できるため、stdin が途切れるたびに再設定してよい。
    if (this.altScreenMouseTracking) {
      this.options.stdout.write(ENABLE_MOUSE_TRACKING);
    }
    // Alt-screen re-entry — destructive (ERASE_SCREEN). Only for callers that
    // have a strong signal the terminal actually dropped mode 1049.
    // 代替画面に入り直すと ERASE_SCREEN で画面が消える。
    // 端末が実際にモード 1049 を離れたと考える十分な根拠がある場合だけ使う。
    if (includeAltScreen) {
      this.reenterAltScreen();
    }
  };

  /**
   * Mark this instance as unmounted so future unmount() calls early-return.
   * Called by gracefulShutdown's cleanupTerminalModes() after it has sent
   * EXIT_ALT_SCREEN but before the remaining terminal-reset sequences.
   * Without this, signal-exit's deferred ink.unmount() (triggered by
   * process.exit()) runs the full unmount path: onRender() + writeSync
   * cleanup block + updateContainerSync → AlternateScreen unmount cleanup.
   * The result is 2-3 redundant EXIT_ALT_SCREEN sequences landing on the
   * main screen AFTER printResumeHint(), which tmux (at least) interprets
   * as restoring the saved cursor position — clobbering the resume hint.
   */
  // このインスタンスをアンマウント済みとし、以降の unmount() がすぐ戻るようにする。
  // gracefulShutdown の cleanupTerminalModes() が EXIT_ALT_SCREEN を送った後、残りの端末リセットを送る前に呼ぶ。
  // これがないと process.exit() を受けた signal-exit の遅延 ink.unmount() が、onRender()、同期書き込みのクリーンアップ、updateContainerSync、AlternateScreen のアンマウント処理まで実行する。
  // printResumeHint() の後でメイン画面に EXIT_ALT_SCREEN が余分に2～3回届き、少なくとも tmux では保存したカーソル位置に戻って再開案内を上書きしてしまう。
  detachForShutdown(): void {
    this.isUnmounted = true;
    // Cancel any pending throttled render so it doesn't fire between
    // cleanupTerminalModes() and process.exit() and write to main screen.
    // 保留中の描画を取り消し、cleanupTerminalModes() から process.exit() までの間にメイン画面へ書き込むのを防ぐ。
    this.scheduleRender.cancel?.();
    // Restore stdin from raw mode. unmount() used to do this via React
    // unmount (App.componentWillUnmount → handleSetRawMode(false)) but we're
    // short-circuiting that path. Must use this.options.stdin — NOT
    // process.stdin — because getStdinOverride() may have opened /dev/tty
    // when stdin is piped.
    // stdin を raw モードから戻す。
    // 従来は unmount() が React のアンマウントを通じて App.componentWillUnmount から handleSetRawMode(false) を呼んでいたが、ここではその経路を省く。
    // stdin がパイプの場合、getStdinOverride() が /dev/tty を開いていることがあるので、process.stdin ではなく this.options.stdin を使う。
    const stdin = this.options.stdin as NodeJS.ReadStream & {
      isRaw?: boolean;
      setRawMode?: (m: boolean) => void;
    };
    this.drainStdin();
    if (stdin.isTTY && stdin.isRaw && stdin.setRawMode) {
      stdin.setRawMode(false);
    }
  }

  /** @see drainStdin */
  drainStdin(): void {
    drainStdin(this.options.stdin);
  }

  /**
   * Re-enter alt-screen, clear, home, re-enable mouse tracking, and reset
   * frame buffers so the next render repaints from scratch. Self-heal for
   * SIGCONT, resize, and stdin-gap/event-loop-stall (sleep/wake) — any of
   * which can leave the terminal in main-screen mode while altScreenActive
   * stays true. ENTER_ALT_SCREEN is a terminal-side no-op if already in alt.
   */
  // 代替画面に入り直し、画面を消去してカーソルをホームに戻し、マウス追跡を再有効化してフレームバッファをリセットする。
  // 次の描画は全面を描き直す。
  // SIGCONT、サイズ変更、stdin の中断やイベントループの停止、スリープからの復帰などで、altScreenActive が true のまま端末だけメイン画面に戻った場合の復旧処理。
  // すでに代替画面にいるときの ENTER_ALT_SCREEN は端末側では何もしない。
  private reenterAltScreen(): void {
    // Exit alt screen first so the subsequent ERASE clears the MAIN screen's
    // scrollback (iTerm2 shows main-screen scrollback when scrolling up in
    // alt mode). Then re-enter alt and clear the alt buffer.
    // いったん代替画面を抜け、続く消去でメイン画面のスクロールバックを消す。
    // iTerm2 では代替画面から上にスクロールするとメイン画面の履歴も見えるため。
    // その後、代替画面に入り直して代替バッファを消去する。
    this.options.stdout.write(
      EXIT_ALT_SCREEN +
        ERASE_SCREEN +
        ERASE_SCROLLBACK +
        CURSOR_HOME +
        ENTER_ALT_SCREEN +
        ERASE_SCREEN +
        CURSOR_HOME +
        (this.altScreenMouseTracking ? ENABLE_MOUSE_TRACKING : ''),
    );
    this.resetFramesForAltScreen();
  }

  /**
   * Seed prev/back frames with full-size BLANK screens (rows×cols of empty
   * cells, not 0×0). In alt-screen mode, next.screen.height is always
   * terminalRows; if prev.screen.height is 0 (emptyFrame's default),
   * log-update sees heightDelta > 0 ('growing') and calls renderFrameSlice,
   * whose trailing per-row CR+LF at the last row scrolls the alt screen,
   * permanently desyncing the virtual and physical cursors by 1 row.
   *
   * With a rows×cols blank prev, heightDelta === 0 → standard diffEach
   * → moveCursorTo (CSI cursorMove, no LF, no scroll).
   *
   * viewport.height = rows + 1 matches the renderer's alt-screen output,
   * preventing a spurious resize trigger on the first frame. cursor.y = 0
   * matches the physical cursor after ENTER_ALT_SCREEN + CSI H (home).
   */
  // 前フレームと背面フレームを、0×0 ではなく端末の行数×列数の空セルで初期化する。
  // 代替画面の次フレームの高さは常に端末の行数。
  // 以前の高さを emptyFrame の既定値 0 にすると、log-update は高さが増したと判定して renderFrameSlice を呼ぶ。
  // 最終行の CR と LF で代替画面がスクロールし、仮想カーソルと実際のカーソルが1行ずれ続ける。
  // 初めから同じ高さなら通常の diffEach と moveCursorTo が使われ、LF もスクロールも生じない。
  // viewport.height は描画側の代替画面出力に合わせて行数＋1とし、最初のフレームをサイズ変更と誤認するのを防ぐ。
  // cursor.y の 0 は、代替画面に入って CSI H でホームへ戻した実際の位置に対応する。
  private resetFramesForAltScreen(): void {
    this.displayCursor = null;
    const rows = this.terminalRows;
    const cols = this.terminalColumns;
    const blank = (): Frame => ({
      screen: createScreen(
        cols,
        rows,
        this.stylePool,
        this.charPool,
        this.hyperlinkPool,
      ),
      viewport: {
        width: cols,
        height: rows + 1,
      },
      cursor: {
        x: 0,
        y: 0,
        visible: true,
      },
    });
    this.frontFrame = blank();
    this.backFrame = blank();
    this.log.reset();
    // Fresh frontFrame is blank rows×cols — blitting from it would copy
    // blanks over content. Next alt-screen frame must full-render.
    // 新しい frontFrame は画面全体が空白なので、転写元にすると内容に空白を重ねてしまう。
    // 次の代替画面フレームは全面を描き直す。
    this.prevFrameContaminated = true;
  }

  // Methods to properly suspend stdin for external editor usage
  // This is needed to prevent Ink from swallowing keystrokes when an external editor is active
  // 外部エディターが稼働中に Ink がその打鍵を横取りしないよう、stdin を適切に一時停止するためのメソッド。
  private stdinListeners: Array<{
    event: string;
    listener: (...args: unknown[]) => void;
  }> = [];
  private wasRawMode = false;
  suspendStdin(): void {
    const stdin = this.options.stdin;
    if (!stdin.isTTY) {
      return;
    }

    // Store and remove all 'readable' event listeners temporarily
    // This prevents Ink from consuming stdin while the editor is active
    // readable イベントのリスナーをすべて保存して一時的に外し、エディターの動作中に Ink が stdin を読み取るのを防ぐ。
    const readableListeners = stdin.listeners('readable');
    logForDebugging(
      `[stdin] suspendStdin: removing ${readableListeners.length} readable listener(s), wasRawMode=${
        (
          stdin as NodeJS.ReadStream & {
            isRaw?: boolean;
          }
        ).isRaw ?? false
      }`,
    );
    readableListeners.forEach((listener) => {
      this.stdinListeners.push({
        event: 'readable',
        listener: listener as (...args: unknown[]) => void,
      });
      stdin.removeListener(
        'readable',
        listener as (...args: unknown[]) => void,
      );
    });

    // If raw mode is enabled, disable it temporarily
    // raw モードが有効なら一時的に解除する。
    const stdinWithRaw = stdin as NodeJS.ReadStream & {
      isRaw?: boolean;
      setRawMode?: (mode: boolean) => void;
    };
    if (stdinWithRaw.isRaw && stdinWithRaw.setRawMode) {
      stdinWithRaw.setRawMode(false);
      this.wasRawMode = true;
    }
  }
  resumeStdin(): void {
    const stdin = this.options.stdin;
    if (!stdin.isTTY) {
      return;
    }

    // Re-attach all the stored listeners
    // 保存しておいたすべてのリスナーを再登録する。
    if (this.stdinListeners.length === 0 && !this.wasRawMode) {
      logForDebugging(
        '[stdin] resumeStdin: called with no stored listeners and wasRawMode=false (possible desync)',
        {
          level: 'warn',
        },
      );
    }
    logForDebugging(
      `[stdin] resumeStdin: re-attaching ${this.stdinListeners.length} listener(s), wasRawMode=${this.wasRawMode}`,
    );
    this.stdinListeners.forEach(({ event, listener }) => {
      stdin.addListener(event, listener);
    });
    this.stdinListeners = [];

    // Re-enable raw mode if it was enabled before
    // 以前 raw モードが有効だった場合は再度有効にする。
    if (this.wasRawMode) {
      const stdinWithRaw = stdin as NodeJS.ReadStream & {
        setRawMode?: (mode: boolean) => void;
      };
      if (stdinWithRaw.setRawMode) {
        stdinWithRaw.setRawMode(true);
      }
      this.wasRawMode = false;
    }
  }

  render(node: ReactNode): void {
    this.currentNode = node;
    const tree = (
      <App
        stdin={this.options.stdin}
        stdout={this.options.stdout}
        stderr={this.options.stderr}
        exitOnCtrlC={this.options.exitOnCtrlC}
        onExit={this.unmount}
        terminalColumns={this.terminalColumns}
        terminalRows={this.terminalRows}
        onStdinResume={this.reassertTerminalModes}
        scheduleRender={this.scheduleRender}
        requestViewportReset={this.requestViewportReset}
        requestTranscriptReplacement={this.requestTranscriptReplacement}
        invalidatePrevFrame={this.invalidatePrevFrame}
        clearConversation={this.clearConversation}
        onCursorDeclaration={this.setCursorDeclaration}
        afterLayoutRegistry={this.afterLayoutRegistry}
      >
        {node}
      </App>
    );

    reconciler.updateContainerSync(tree, this.container, null, noop);
    reconciler.flushSyncWork();

    // In test mode the reconciler paints from resetAfterCommit, which runs
    // *before* React's layout phase — so on the first commit the after-layout
    // registry is still empty and nothing has measured. flushSyncWork above
    // has now run those layout effects, so paint once more to give tests the
    // settled frame they used to get from the measurement-driven second
    // commit. Later commits already have a populated registry.
    // テスト環境では、リコンサイラーは React のレイアウトフェーズより前の resetAfterCommit で描画する。
    // 最初のコミットではレイアウト後のコールバックがまだ登録されず、測定も行われていない。
    // 上の flushSyncWork でレイアウトエフェクトが実行されたので、もう一度描画し、以前は測定による2回目のコミットで得ていた安定後のフレームをテストに渡す。
    // 以後のコミットではすでにコールバックが登録されている。
    if (process.env['NODE_ENV'] === 'test') {
      this.onRender();
    }
  }
  unmount(error?: Error | number | null): void {
    if (this.isUnmounted) {
      return;
    }
    this.onRender();
    this.unsubscribeExit();
    if (typeof this.restoreConsole === 'function') {
      this.restoreConsole();
    }
    this.restoreStderr?.();
    this.unsubscribeTTYHandlers?.();

    // Non-TTY environments don't handle erasing ansi escapes well, so it's better to
    // only render last frame of non-static output
    // TTY でない環境は ANSI の消去シーケンスをうまく扱えないので、変化する出力は最後のフレームだけを描画する。
    const diff = this.log.renderPreviousOutput_DEPRECATED(this.frontFrame);
    writeDiffToTerminal(
      this.terminal,
      optimize(diff),
      false,
      this.options.stdout.rows || 24,
    );

    // Clean up terminal modes synchronously before process exit.
    // React's componentWillUnmount won't run in time when process.exit() is called,
    // so we must reset terminal modes here to prevent escape sequence leakage.
    // Use writeSync to stdout (fd 1) to ensure writes complete before exit.
    // We unconditionally send all disable sequences because terminal detection
    // may not work correctly (e.g., in tmux, screen) and these are no-ops on
    // terminals that don't support them.
    // プロセス終了前に同期的に端末モードを戻す。
    // process.exit() では React の componentWillUnmount が間に合わないので、終了後にエスケープシーケンスが漏れないよう、ここで標準出力（fd 1）への writeSync を使って書き込みを終える。
    // tmux や screen などでは端末検出が正しく動作しない場合があり、未対応端末では何も起きないため、無効化シーケンスをすべて無条件で送る。
    /* eslint-disable custom-rules/no-sync-fs -- process exiting; async writes would be dropped */
    if (this.options.stdout.isTTY) {
      if (this.altScreenActive) {
        // <AlternateScreen>'s unmount effect won't run during signal-exit.
        // Exit alt screen FIRST so other cleanup sequences go to the main screen.
        // signal-exit 中は AlternateScreen のアンマウントエフェクトが実行されない。
        // ほかのクリーンアップシーケンスがメイン画面に届くよう、先に代替画面を抜ける。
        writeSync(1, EXIT_ALT_SCREEN);
      }
      // Disable mouse tracking — unconditional because altScreenActive can be
      // stale if AlternateScreen's unmount (which flips the flag) raced a
      // blocked event loop + SIGINT. No-op if tracking was never enabled.
      // マウス追跡を無条件で無効にする。
      // イベントループの停止と SIGINT が AlternateScreen のアンマウントに重なると、その際に切り替える altScreenActive が古いままの場合がある。
      // 追跡が一度も有効でなければ何も起きない。
      writeSync(1, DISABLE_MOUSE_TRACKING);
      // Drain stdin so in-flight mouse events don't leak to the shell
      // stdin に残る入力を読み捨て、途中のマウスイベントがシェルに漏れないようにする。
      this.drainStdin();
      // Disable extended key reporting (both kitty and modifyOtherKeys)
      // Kitty と modifyOtherKeys の両方の拡張キー報告を無効にする。
      writeSync(1, DISABLE_MODIFY_OTHER_KEYS);
      writeSync(1, DISABLE_KITTY_KEYBOARD);
      // Disable focus events (DECSET 1004)
      // フォーカスイベント（DECSET 1004）を無効にする。
      writeSync(1, DFE);
      // Disable bracketed paste mode
      // 開始と終了を通知する貼り付けモードを無効にする。
      writeSync(1, DBP);
      // Show cursor
      // カーソルを表示する。
      writeSync(1, SHOW_CURSOR);
      // Clear iTerm2 progress bar
      // iTerm2 の進捗バーを消去する。
      writeSync(1, CLEAR_ITERM2_PROGRESS);
      // Clear tab status (OSC 21337) so a stale dot doesn't linger
      // タブの状態（OSC 21337）をクリアし、古い状態を示す点が残らないようにする。
      if (supportsTabStatus())
        writeSync(1, wrapForMultiplexer(CLEAR_TAB_STATUS));
      // Drop our OSC 7501 records. Never multiplexer-wrapped: the outer
      // terminal cannot tell panes apart.
      // このインスタンスの OSC 7501 の記録を消す。
      // 外側の端末はペインを識別できないため、マルチプレクサーを通すラッパーは使わない。
      if (hasReportedProgramStatus()) {
        writeSync(1, CLEAR_PROGRAM_STATUS);
        markProgramStatusReported(false);
      }
    }
    /* eslint-enable custom-rules/no-sync-fs */

    this.isUnmounted = true;

    // Cancel any pending throttled renders to prevent accessing freed Yoga nodes
    // 保留中の描画を取り消し、解放済みの Yoga ノードにアクセスするのを防ぐ。
    this.scheduleRender.cancel?.();
    if (this.drainTimer !== null) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }

    reconciler.updateContainerSync(null, this.container, null, noop);
    reconciler.flushSyncWork();
    instances.delete(this.options.stdout);

    // Free the root yoga node, then clear its reference. Children are already
    // freed by the reconciler's removeChildFromContainer; using .free() (not
    // .freeRecursive()) avoids double-freeing them.
    // ルートの Yoga ノードを解放してから参照を消す。
    // 子はリコンサイラーの removeChildFromContainer ですでに解放されているため、二重解放を防ぐために freeRecursive() ではなく free() を使う。
    this.rootNode.yogaNode?.free();
    this.rootNode.yogaNode = undefined;
    if (error instanceof Error) {
      this.rejectExitPromise(error);
    } else {
      this.resolveExitPromise();
    }
  }
  async waitUntilExit(): Promise<void> {
    this.exitPromise ||= new Promise((resolve, reject) => {
      this.resolveExitPromise = resolve;
      this.rejectExitPromise = reject;
    });
    return this.exitPromise;
  }
  resetLineCount(): void {
    if (this.options.stdout.isTTY) {
      this.displayCursor = null;
      // Swap so old front becomes back (for screen reuse), then reset front
      // バッファを交換し、画面を再利用できるよう以前の前面を背面に移してから、新しい前面をリセットする。
      this.backFrame = this.frontFrame;
      this.frontFrame = emptyFrame(
        this.frontFrame.viewport.height,
        this.frontFrame.viewport.width,
        this.stylePool,
        this.charPool,
        this.hyperlinkPool,
      );
      this.log.reset();
    }
  }

  /**
   * Replace char/hyperlink pools with fresh instances to prevent unbounded
   * growth during long sessions. Migrates the front frame's screen IDs into
   * the new pools so diffing remains correct. The back frame doesn't need
   * migration — resetScreen zeros it before any reads.
   *
   * Call between conversation turns or periodically.
   */
  // 長時間のセッションで文字やハイパーリンクのプールが増え続けないよう、新しいものに置き換える。
  // 前面フレームのセルの ID は新しいプールへ移し、以降も正しく差分を取れるようにする。
  // 背面フレームは読み取り前に resetScreen でゼロにするので移行は不要。
  // 会話のターンの間、または定期的に呼ぶ。
  resetPools(): void {
    this.charPool = new CharPool();
    this.hyperlinkPool = new HyperlinkPool();
    migrateScreenPools(
      this.frontFrame.screen,
      this.charPool,
      this.hyperlinkPool,
    );
    // Back frame's data is zeroed by resetScreen before reads, but its pool
    // references are used by the renderer to intern new characters. Point
    // them at the new pools so the next frame's IDs are comparable.
    // 背面フレームのデータは読む前に resetScreen でゼロにするが、レンダラーは背面フレームが参照するプールに新しい文字を登録する。
    // 次フレームの ID を比較できるよう、新しいプールを参照させる。
    this.backFrame.screen.charPool = this.charPool;
    this.backFrame.screen.hyperlinkPool = this.hyperlinkPool;
  }
  patchConsole(): () => void {
    // biome-ignore lint/suspicious/noConsole: intentionally patching global console
    const con = console;
    const originals: Partial<Record<keyof Console, Console[keyof Console]>> =
      {};
    const toDebug = (...args: unknown[]) =>
      logForDebugging(`console.log: ${format(...args)}`);
    const toError = (...args: unknown[]) =>
      logError(new Error(`console.error: ${format(...args)}`));
    for (const m of CONSOLE_STDOUT_METHODS) {
      originals[m] = con[m];
      con[m] = toDebug;
    }
    for (const m of CONSOLE_STDERR_METHODS) {
      originals[m] = con[m];
      con[m] = toError;
    }
    originals.assert = con.assert;
    con.assert = (condition: unknown, ...args: unknown[]) => {
      if (!condition) toError(...args);
    };
    return () => Object.assign(con, originals);
  }

  /**
   * Intercept process.stderr.write so stray writes (config.ts, hooks.ts,
   * third-party deps) don't corrupt the alt-screen buffer. patchConsole only
   * hooks console.* methods — direct stderr writes bypass it, land at the
   * parked cursor, scroll the alt-screen, and desync frontFrame from the
   * physical terminal. Next diff writes only changed-in-React cells at
   * absolute coords → interleaved garbage.
   *
   * Swallows the write (routes text to the debug log) and, in alt-screen,
   * forces a full-damage repaint as a defensive recovery. Not patching
   * process.stdout — Ink itself writes there.
   */
  // process.stderr.write を捕捉して、config.ts、hooks.ts、外部依存などからの書き込みで代替画面のバッファが崩れるのを防ぐ。
  // patchConsole は console のメソッドしか対象にしない。
  // stderr に直接書くと待機中のカーソル位置に表示され、代替画面がスクロールして frontFrame と実際の表示がずれる。
  // 次の差分では React 側で変わったセルしか絶対座標に書かず、表示が混ざる。
  // そこで文面をデバッグログに送り、代替画面では復旧のために全面を差分比較する。
  // Ink 自体が書き込む process.stdout は対象外。
  private patchStderr(): () => void {
    const stderr = process.stderr;
    const originalWrite = stderr.write;
    let reentered = false;
    const intercept = (
      chunk: Uint8Array | string,
      encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
      cb?: (err?: Error | null) => void,
    ): boolean => {
      const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
      // Reentrancy guard: logForDebugging → writeToStderr → here. Pass
      // through to the original so --debug-to-stderr still works and we
      // don't stack-overflow.
      // logForDebugging が writeToStderr を経由してここに戻る場合の再入を防ぐ。
      // 元の書き込みに渡し、--debug-to-stderr を機能させつつスタックのあふれを防ぐ。
      if (reentered) {
        const encoding =
          typeof encodingOrCb === 'string' ? encodingOrCb : undefined;
        return originalWrite.call(stderr, chunk, encoding, callback);
      }
      reentered = true;
      try {
        const text =
          typeof chunk === 'string'
            ? chunk
            : Buffer.from(chunk).toString('utf8');
        logForDebugging(`[stderr] ${text}`, {
          level: 'warn',
        });
        if (this.altScreenActive && !this.isUnmounted && !this.isPaused) {
          this.prevFrameContaminated = true;
          this.scheduleRender();
        }
      } finally {
        reentered = false;
        callback?.();
      }
      return true;
    };
    stderr.write = intercept;
    return () => {
      if (stderr.write === intercept) {
        stderr.write = originalWrite;
      }
    };
  }
}

/**
 * Discard pending stdin bytes so in-flight escape sequences (mouse tracking
 * reports, bracketed-paste markers) don't leak to the shell after exit.
 *
 * Two layers of trickiness:
 *
 * 1. setRawMode is termios, not fcntl — the stdin fd stays blocking, so
 *    readSync on it would hang forever. Node doesn't expose fcntl, so we
 *    open /dev/tty fresh with O_NONBLOCK (all fds to the controlling
 *    terminal share one line-discipline input queue).
 *
 * 2. By the time forceExit calls this, detachForShutdown has already put
 *    the TTY back in cooked (canonical) mode. Canonical mode line-buffers
 *    input until newline, so O_NONBLOCK reads return EAGAIN even when
 *    mouse bytes are sitting in the buffer. We briefly re-enter raw mode
 *    so reads return any available bytes, then restore cooked mode.
 *
 * Safe to call multiple times. Call as LATE as possible in the exit path:
 * DISABLE_MOUSE_TRACKING has terminal round-trip latency, so events can
 * arrive for a few ms after it's written.
 */
// 終了後にマウス追跡の報告や貼り付けマーカーがシェルへ漏れないよう、stdin に残るバイトを読み捨てる。
// setRawMode は termios を設定するだけで、stdin のファイル記述子はブロッキングのままなので、そこで readSync を使うと止まってしまう。
// Node は fcntl を公開していないため、同じ制御端末の入力キューを共有する /dev/tty を O_NONBLOCK で新たに開く。
// forceExit が呼ぶ頃には detachForShutdown が標準の行単位入力モードに戻している。
// 改行までデータが留まり、マウス入力があっても EAGAIN になるため、一時的に raw にして読み、元のモードに戻す。
// 複数回呼んでもよい。
// マウス追跡の停止が端末との間を往復するまでの数ミリ秒間はイベントが届きうるため、終了処理のできるだけ後で実行する。
/* eslint-disable custom-rules/no-sync-fs -- must be sync; called from signal handler / unmount */
export function drainStdin(stdin: NodeJS.ReadStream = process.stdin): void {
  if (!stdin.isTTY) return;
  // Drain Node's stream buffer (bytes libuv already pulled in). read()
  // returns null when empty — never blocks.
  // libuv がすでに取り込んだバイトを Node のストリームバッファから読み捨てる。
  // 空なら read() は null を返し、待たない。
  try {
    while (stdin.read() !== null) {
      /* discard */
      // 読み捨てる。
    }
  } catch {
    /* stream may be destroyed */
    // ストリームはすでに破棄されている場合がある。
  }
  // No /dev/tty on Windows; CONIN$ doesn't support O_NONBLOCK semantics.
  // Windows Terminal also doesn't buffer mouse reports the same way.
  // Windows には /dev/tty がなく、CONIN$ は O_NONBLOCK 相当の動作に対応しない。
  // Windows Terminal でのマウス入力のバッファリング方式も異なる。
  if (process.platform === 'win32') return;
  // termios is per-device: flip stdin to raw so canonical-mode line
  // buffering doesn't hide partial input from the non-blocking read.
  // Restored in the finally block.
  // termios はデバイスごとの設定なので、stdin を raw にして、行単位入力モードのバッファリングで途中の入力が非ブロッキング読み取りから隠れないようにする。
  // finally で元に戻す。
  const tty = stdin as NodeJS.ReadStream & {
    isRaw?: boolean;
    setRawMode?: (raw: boolean) => void;
  };
  const wasRaw = tty.isRaw === true;
  // Drain the kernel TTY buffer via a fresh O_NONBLOCK fd. Bounded at 64
  // reads (64KB) — a real mouse burst is a few hundred bytes; the cap
  // guards against a terminal that ignores O_NONBLOCK.
  // O_NONBLOCK で開いた新しいファイル記述子を使って、カーネルの TTY バッファを読み捨てる。
  // 実際のマウス入力の集中は数百バイトほどで、O_NONBLOCK を無視する端末に備え、上限を64回（64 KB）とする。
  let fd = -1;
  try {
    // setRawMode inside try: on revoked TTY (SIGHUP/SSH disconnect) the
    // ioctl throws EBADF — same recovery path as openSync/readSync below.
    // setRawMode も try の中で呼ぶ。
    // SIGHUP や SSH 切断で TTY が無効になると ioctl が EBADF を返すため、後続の openSync や readSync と同じ経路で処理する。
    if (!wasRaw) tty.setRawMode?.(true);
    fd = openSync('/dev/tty', fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    const buf = Buffer.alloc(1024);
    for (let i = 0; i < 64; i++) {
      if (readSync(fd, buf, 0, buf.length, null) <= 0) break;
    }
  } catch {
    // EAGAIN (buffer empty — expected), ENXIO/ENOENT (no controlling tty),
    // EBADF/EIO (TTY revoked — SIGHUP, SSH disconnect)
    // EAGAIN は想定どおりバッファが空であることを、ENXIO と ENOENT は制御端末がないことを、EBADF と EIO は SIGHUP や SSH の切断で TTY が無効になったことを表す。
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
        // 無視する
      }
    }
    if (!wasRaw) {
      try {
        tty.setRawMode?.(false);
      } catch {
        /* TTY may be gone */
        // TTY はすでに利用できない場合がある。
      }
    }
  }
}
/* eslint-enable custom-rules/no-sync-fs */

const CONSOLE_STDOUT_METHODS = [
  'log',
  'info',
  'debug',
  'dir',
  'dirxml',
  'count',
  'countReset',
  'group',
  'groupCollapsed',
  'groupEnd',
  'table',
  'time',
  'timeEnd',
  'timeLog',
] as const;
const CONSOLE_STDERR_METHODS = ['warn', 'error', 'trace'] as const;
