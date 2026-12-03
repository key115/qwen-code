/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: 前フレームと今フレームの画面バッファー（Screen）をセル単位で比較し、
// 端末に送るべき最小限の操作列（Patch[] = Diff）を生成する「差分描画エンジン」LogUpdate を定義する。
// 描画パイプラインの第 2 段階（renderer.ts → 【ここ】→ optimizer.ts → terminal.ts の writeDiffToTerminal）。
// - ink.tsx の onRender() が毎フレーム `this.log.render(prevFrame, frame, altScreen, SYNC_OUTPUT_SUPPORTED)` を呼ぶ。
// - サイズ変更・復旧時は ink.tsx が forceReset() / forceTranscriptReplacement() を予約し、次の render() で画面を作り直す。
// 主な考え方:
//   1. メイン画面（通常モード）では、画面からあふれて端末のスクロールバック（scrollback）に流れた行は
//      カーソル移動で書き換えられないので、変更があっても書かない（viewportStart / visibleStart で管理）。
//   2. 代替画面（alt screen、全画面モード）では全行がカーソルで届くので、差分だけ書く。
//   3. 差分で追い切れない状況（大きく縮んだ、スクロールバック側が変わった等）は表示領域の再構築（renderViewportReset）にする。
//   4. カーソルは相対移動で動かすため、VirtualScreen が「端末のカーソルが今どこにあるか」を仮想的に追跡する。
// 【補足】用語: SGR = 文字色・太字などの属性指定シーケンス、CHA = 列への絶対移動（CSI n G）、
// CSI K = 行末までの消去、DECSTBM = スクロール範囲の設定、LF = 改行（\n）、CR = 復帰（\r）。

import {
  type AnsiCode,
  ansiCodesToString,
  diffAnsiCodes,
} from '@alcalzone/ansi-tokenize';
import { logForDebugging } from './stubs/debug.js';
import type {
  Diff,
  Frame,
  RendererResetReason,
  ViewportResetReason,
} from './frame.js';
import type { Point } from './layout/geometry.js';
import {
  type Cell,
  CellWidth,
  cellAt,
  diffEach,
  type Hyperlink,
  isEmptyCellAt,
  type StylePool,
  shiftRows,
  visibleCellAtIndex,
} from './screen.js';
import {
  CURSOR_HOME,
  eraseToEndOfLine,
  scrollDown as csiScrollDown,
  scrollUp as csiScrollUp,
  RESET_SCROLL_REGION,
  setScrollRegion,
} from './termio/csi.js';
import { LINK_END, link as oscLink } from './termio/osc.js';

// 【補足】previousOutput は現状 '' にリセットされるだけで読まれていない、npm 版 Ink 由来の名残と思われる【推測】。
type State = {
  previousOutput: string;
};

type Options = {
  isTTY: boolean;
  stylePool: StylePool;
};

// 【補足】次の render() で行う予約済みリセットの種類（判別共用体）。
// - 'preserve-scrollback': スクロールバックを残したまま表示領域だけを消して描き直す（eraseViewport）。
// - 'replace-transcript': 端末全体（スクロールバック含む）を消して全フレームを描き直す（clearTerminal）。
type PendingReset =
  | {
      strategy: 'preserve-scrollback';
      reason: ViewportResetReason;
    }
  | {
      strategy: 'replace-transcript';
      reason: 'transcript-switch';
    };

// 【補足】よく使うパッチを定数化し、毎回オブジェクトを生成しないようにしている（as const で不変のリテラル型）。
const CARRIAGE_RETURN = { type: 'carriageReturn' } as const;
const NEWLINE = { type: 'stdout', content: '\n' } as const;
const ERASE_TO_END_OF_LINE = {
  type: 'stdout',
  content: eraseToEndOfLine(),
} as const;

// 【補足】Ink インスタンス 1 つにつき 1 つ作られる（ink.tsx のコンストラクターで new LogUpdate(...)）。
export class LogUpdate {
  private state: State;
  private pendingReset: PendingReset | null = null;
  // A tall transient surface can scroll a stable transcript prefix out of
  // reach. Keep that prefix in native scrollback after the surface closes.
  // 背の高い一時画面があると、確定済みの会話記録の先頭部分がスクロールして届かなくなる場合がある。
  // 一時画面を閉じた後、その部分を端末のスクロールバックに残す。
  private viewportStart = 0;

  // 【補足】`private readonly options` はコンストラクター引数にアクセス修飾子を付けた「パラメータープロパティ」で、
  // 同名フィールドの宣言と代入を自動で行う（Java でフィールド宣言＋ this.options = options を書くのと同じ）。
  constructor(private readonly options: Options) {
    this.state = {
      previousOutput: '',
    };
  }

  // 【補足】アンマウント（終了）時に ink.tsx から呼ばれ、最後の後始末（カーソルを再表示する等）のパッチを返す。
  renderPreviousOutput_DEPRECATED(prevFrame: Frame): Diff {
    if (!this.options.isTTY) {
      // Non-TTY output is no longer supported (string output was removed)
      // 文字列出力を削除したため、TTY 以外への出力には対応しない。
      return [NEWLINE];
    }
    return this.getRenderOpsForDone(prevFrame);
  }

  // Called when process resumes from suspension (SIGCONT) to prevent clobbering terminal content
  // プロセスが SIGCONT で再開したときに呼び、端末の既存表示を上書きしないようにする。
  reset(): void {
    this.state.previousOutput = '';
    this.viewportStart = 0;
  }

  // 【補足】次の render() で表示領域を作り直すよう予約する。ink.tsx からリサイズ（'resize'）や
  // 復旧（'recovery'）時に呼ばれる。ここでは予約するだけで、実際のパッチ生成は renderFrame() で行う。
  forceReset(reason: ViewportResetReason = 'recovery'): void {
    this.pendingReset = { strategy: 'preserve-scrollback', reason };
  }

  // 【補足】会話記録（transcript）を丸ごと差し替えるとき（ink.tsx の requestTranscriptReplacement()）に、
  // スクロールバックごと消して描き直すよう予約する。
  forceTranscriptReplacement(): void {
    this.pendingReset = {
      strategy: 'replace-transcript',
      reason: 'transcript-switch',
    };
  }

  // 【補足】TTY でない出力先（パイプやファイル）用。差分ではなく画面全体を 1 つの文字列にして返す。
  // 各セルの文字の前に、必要なときだけスタイルやリンクの切り替えコードを挟む。
  private renderFullFrame(frame: Frame): Diff {
    const { screen } = frame;
    const lines: string[] = [];
    let currentStyles: AnsiCode[] = [];
    let currentHyperlink: Hyperlink = undefined;
    for (let y = 0; y < screen.height; y++) {
      let line = '';
      for (let x = 0; x < screen.width; x++) {
        const cell = cellAt(screen, x, y);
        if (cell && cell.width !== CellWidth.SpacerTail) {
          // Handle hyperlink transitions
          // ハイパーリンクの切り替えを処理する。
          if (cell.hyperlink !== currentHyperlink) {
            if (currentHyperlink !== undefined) {
              line += LINK_END;
            }
            if (cell.hyperlink !== undefined) {
              line += oscLink(cell.hyperlink);
            }
            currentHyperlink = cell.hyperlink;
          }
          const cellStyles = this.options.stylePool.get(cell.styleId);
          const styleDiff = diffAnsiCodes(currentStyles, cellStyles);
          if (styleDiff.length > 0) {
            line += ansiCodesToString(styleDiff);
            currentStyles = cellStyles;
          }
          line += cell.char;
        }
      }
      // Close any open hyperlink before resetting styles
      // スタイルをリセットする前に、開いているリンクを閉じる。
      if (currentHyperlink !== undefined) {
        line += LINK_END;
        currentHyperlink = undefined;
      }
      // Reset styles at end of line so trimEnd doesn't leave dangling codes
      // trimEnd の後に終わりのない制御コードが残らないよう、行末でスタイルをリセットする。
      const resetCodes = diffAnsiCodes(currentStyles, []);
      if (resetCodes.length > 0) {
        line += ansiCodesToString(resetCodes);
        currentStyles = [];
      }
      lines.push(line.trimEnd());
    }

    if (lines.length === 0) {
      return [];
    }
    return [{ type: 'stdout', content: lines.join('\n') }];
  }

  private getRenderOpsForDone(prev: Frame): Diff {
    this.state.previousOutput = '';

    if (!prev.cursor.visible) {
      return [{ type: 'cursorShow' }];
    }
    return [];
  }

  // 【補足】公開の差分生成メソッド。prev（表示中）と next（新しいフレーム）を比べて Diff を返す。
  // 本体は renderFrame() で、ここでは描画後にスクロールバックへ保持中の先頭位置（viewportStart）を
  // 解除してよいか（全消去した、または自然な表示開始位置がそこに追いついた）を判定する。
  render(
    prev: Frame,
    next: Frame,
    altScreen = false,
    decstbmSafe = true,
  ): Diff {
    const diff = this.renderFrame(prev, next, altScreen, decstbmSafe);
    const naturalStart = Math.max(
      0,
      next.screen.height - next.viewport.height +
        (next.cursor.y >= next.screen.height ? 1 : 0),
    );
    if (
      diff.some((patch) => patch.type === 'clearTerminal') ||
      naturalStart >= this.viewportStart
    ) {
      this.viewportStart = 0;
    }
    return diff;
  }

  // 【補足】差分生成の中核。処理の順序:
  //   1. 非 TTY → renderFullFrame()。
  //   2. 端末サイズ変更 or 'replace-transcript' 予約 → 全消去して描き直し（buildDestructiveResetPatches）。
  //   3. 'preserve-scrollback' 予約 → 表示領域の再構築（renderViewportReset）。
  //   4. 代替画面でスクロールヒントがあれば DECSTBM のハードウェアスクロールを先に出す。
  //   5. 大きく縮んだ場合は再構築、届く範囲の縮小なら末尾行を clear。
  //   6. diffEach() で既存行のセル差分を書く（スクロールバックに入った行は書かない）。
  //   7. 伸びた分の新しい行を renderFrameSlice() でまとめて書き、最後にカーソルを所定位置へ戻す。
  private renderFrame(
    prev: Frame,
    next: Frame,
    altScreen: boolean,
    decstbmSafe: boolean,
  ): Diff {
    if (!this.options.isTTY) {
      return this.renderFullFrame(next);
    }

    const startTime = performance.now();
    const stylePool = this.options.stylePool;
    const prevHeight = prev.screen.height;
    const nextHeight = next.screen.height;
    const prevViewportHeight = prev.viewport.height;
    const nextViewportHeight = next.viewport.height;
    // 【補足】以下は「端末に今見えているのは論理フレームの何行目からか」を求める計算。
    // メイン画面では内容が端末の行数を超えると、上の行がスクロールバックへ流れて見えなくなる。
    // visibleStart より上の行はカーソルで届かない（書き換えられない）行、overflowHint は再構築時の開始行の目安。
    // cursorRestoreScroll は、前フレームがあふれていてカーソルが最終行の次の行にある場合の 1 行分のずれ。
    const heightDelta =
      Math.max(nextHeight, 1) - Math.max(prevHeight, 1);
    const shrinking = heightDelta < 0;
    const growing = heightDelta > 0;
    const previousOverflowed =
      prev.cursor.y >= prevHeight && prevHeight >= prevViewportHeight;
    const cursorRestoreScroll = previousOverflowed ? 1 : 0;
    const visibleStart = Math.max(
      this.viewportStart,
      growing
        ? prevHeight - prevViewportHeight + cursorRestoreScroll
        : Math.max(prevHeight, nextHeight) -
            nextViewportHeight +
            cursorRestoreScroll,
    );
    const overflowHint =
      Math.max(
        this.viewportStart,
        Math.max(
          0,
          prevHeight - Math.min(prevViewportHeight, nextViewportHeight),
        ) + (prevHeight >= prevViewportHeight ? 1 : 0),
      );

    // 【補足】予約済みリセットを取り出して消費する（1 回限り）。
    const forcedReset = this.pendingReset;
    this.pendingReset = null;
    const widthChanged =
      prev.viewport.width !== 0 &&
      next.viewport.width !== prev.viewport.width;
    const heightChanged =
      prevViewportHeight !== 0 && nextViewportHeight !== prevViewportHeight;
    const resizeRequested = widthChanged || heightChanged;

    if (resizeRequested) {
      return buildDestructiveResetPatches(
        next,
        'resize',
        altScreen,
        stylePool,
      );
    }

    if (forcedReset?.strategy === 'replace-transcript') {
      return buildDestructiveResetPatches(
        next,
        forcedReset.reason,
        altScreen,
        stylePool,
      );
    }

    if (forcedReset !== null) {
      return this.renderViewportReset(
        prev,
        next,
        forcedReset.reason,
        altScreen,
        overflowHint,
      );
    }

    // DECSTBM scroll optimization: when a ScrollBox's scrollTop changed,
    // shift content with a hardware scroll (CSI top;bot r + CSI n S/T)
    // instead of rewriting the whole scroll region. The shiftRows on
    // prev.screen simulates the shift so the diff loop below naturally
    // finds only the rows that scrolled IN as diffs. prev.screen is
    // about to become backFrame (reused next render) so mutation is safe.
    // CURSOR_HOME after RESET_SCROLL_REGION is defensive — DECSTBM reset
    // homes cursor per spec but terminal implementations vary.
    //
    // decstbmSafe: caller passes false when the DECSTBM→diff sequence
    // can't be made atomic (no DEC 2026 / BSU/ESU). Without atomicity the
    // outer terminal renders the intermediate state — region scrolled,
    // edge rows not yet painted — a visible vertical jump on every frame
    // where scrollTop moves. Falling through to the diff loop writes all
    // shifted rows: more bytes, no intermediate state. next.screen from
    // render-node-to-output's blit+shift is correct either way.
    // ScrollBox の scrollTop が変わったとき、領域全体を書き直さず、DECSTBM と端末の上下スクロール命令で移動する。
    // prev.screen にも shiftRows で同じ移動を再現すると、後の差分ループで新しく入った行だけを検出できる。
    // prev.screen はまもなく次回再利用する背面フレームになるので変更してよい。
    // DECSTBM の範囲解除後は仕様上カーソルがホームに戻るが、実装差に備えて明示的に戻す。
    // DEC 2026 の BSU/ESU が使えず端末スクロールと差分更新を一括表示できないときは、呼び出し側が decstbmSafe を false にする。
    // 一括でなければ端だけがまだ描かれていない途中の表示が見え、移動するフレームごとに縦に跳ねる。
    // 移動した全行を差分で書けば出力量は増えるが途中の状態は見えない。
    // 描画側が転写・移動で作った next.screen はどちらの場合も正しい。
    let scrollPatch: Diff = [];
    if (altScreen && next.scrollHint && decstbmSafe) {
      const { top, bottom, delta } = next.scrollHint;
      if (
        top >= 0 &&
        bottom < prev.screen.height &&
        bottom < next.screen.height
      ) {
        shiftRows(prev.screen, top, bottom, delta);
        scrollPatch = [
          {
            type: 'stdout',
            content:
              setScrollRegion(top + 1, bottom + 1) +
              (delta > 0 ? csiScrollUp(delta) : csiScrollDown(-delta)) +
              RESET_SCROLL_REGION +
              CURSOR_HOME,
          },
        ];
      }
    }

    // 【補足】縮んだ行数が表示領域より多い、または前フレームがあふれていて今回は収まる場合は、
    // スクロールバック側の行が見えるようになるため、差分では対応できず表示領域を作り直す。
    const linesToClear = shrinking ? prevHeight - nextHeight : 0;
    if (
      shrinking &&
      (linesToClear > nextViewportHeight ||
        (previousOverflowed && nextHeight <= nextViewportHeight))
    ) {
      return this.renderViewportReset(
        prev,
        next,
        'offscreen',
        altScreen,
        overflowHint,
      );
    }

    // 【補足】前フレーム描画後のカーソル位置から仮想カーソルの追跡を始める。以降のパッチはこの screen.diff に溜まる。
    const screen = new VirtualScreen(prev.cursor, next.viewport.width);

    // Handle a reachable tail shrink before applying cell diffs.
    // 画面からまだ届く末尾が縮んだ場合は、セル差分の適用前に処理する。
    if (shrinking) {
      // clear(N) moves cursor UP by N-1 lines and to column 0
      // This puts us at line prev.screen.height - N = next.screen.height
      // But we want to be at next.screen.height - 1 (bottom of new screen)
      // clear(N) はカーソルを N−1 行上の列 0 に移すので、行は prev.screen.height−N、すなわち next.screen.height になる。
      // 目標はそれより1つ前の、新しい画面の最終行。
      screen.txn((prev) => [
        [
          { type: 'clear', count: linesToClear },
          { type: 'cursorMove', x: 0, y: -1 },
        ],
        { dx: -prev.x, dy: -linesToClear },
      ]);
    }

    let currentStyleId = stylePool.none;
    let currentHyperlink: Hyperlink = undefined;
    let currentRow = -1;
    let lastNonEmptyColumn = -1;
    let tailScanned = false;
    let tailErased = false;

    let needsViewportReset = false;
    let retainedPrefixChanged = false;
    let visibleRowsChanged = false;
    // First pass: render changes to existing rows (rows < prev.screen.height)
    // 1回目の走査で、前フレームの高さの範囲内にある既存行の変更を描く。
    // 【補足】diffEach() は変化したセルごとにコールバックを呼ぶ（removed = 旧セル、added = 新セル）。
    // コールバックが true を返すと走査を打ち切る（ここでは再構築が必要と分かった時点で中断する）。
    diffEach(prev.screen, next.screen, (x, y, removed, added) => {
      // Skip new rows - we'll render them directly after
      // 新しく増えた行は後で直接描くので、ここでは飛ばす。
      if (growing && y >= prev.screen.height) {
        visibleRowsChanged = true;
        return false;
      }

      // Skip spacers during rendering because the terminal will automatically
      // advance 2 columns when we write the wide character itself.
      // SpacerTail: Second cell of a wide character
      // SpacerHead: Marks line-end position where wide char wraps to next line
      // 2列幅の文字を書くと端末のカーソルが自動的に2列進むため、幅を埋める補助セルは描かない。
      // SpacerTail はその文字の2セル目、SpacerHead は文字が次行に折り返すときの行末の位置。
      if (
        added &&
        (added.width === CellWidth.SpacerTail ||
          added.width === CellWidth.SpacerHead)
      ) {
        return false;
      }

      if (
        removed &&
        (removed.width === CellWidth.SpacerTail ||
          removed.width === CellWidth.SpacerHead) &&
        !added
      ) {
        return false;
      }

      // Skip empty cells that don't need to overwrite existing content.
      // This prevents writing trailing spaces that would cause unnecessary
      // line wrapping at the edge of the screen.
      // Uses isEmptyCellAt to check if both packed words are zero (empty cell).
      // 既存の内容を消す必要がない空セルは飛ばし、行末に不要な空白を書いて画面端で余計に折り返すのを防ぐ。
      // isEmptyCellAt で格納した2ワードがともにゼロかを調べる。
      if (added && isEmptyCellAt(next.screen, x, y) && !removed) {
        return false;
      }

      // Native scrollback rows cannot be addressed with cursor movement. In
      // steady-state main-screen rendering they are immutable snapshots, so
      // skip the physical write while still advancing the logical frame. A
      // shrink can bring those rows back into view and therefore rebuilds the
      // active viewport instead. Alternate screen has no snapshot semantics.
      // 端末のスクロールバックに入った行にはカーソル移動で届かない。
      // 通常のメイン画面描画では固定された記録として、論理フレームだけを進め、実際の書き込みは省く。
      // 高さが縮むとその行が表示領域に戻る場合があるので、表示領域を再構築する。
      // 代替画面にはこのような記録の扱いはない。
      if (y < this.viewportStart) {
        retainedPrefixChanged = true;
      }
      if (y < visibleStart) {
        if (altScreen || shrinking) {
          needsViewportReset = true;
          return true;
        }
        return false;
      }
      visibleRowsChanged = true;

      if (y !== currentRow) {
        currentHyperlink = transitionHyperlink(
          screen.diff,
          currentHyperlink,
          undefined,
        );
        currentRow = y;
        lastNonEmptyColumn = -1;
        tailScanned = false;
        tailErased = false;
      }

      // A run of removed cells at the end of a row must clear the whole
      // physical tail, not only cells that existed in the previous logical
      // frame. The physical row may contain older, longer styled content after
      // a scrollback-preserving layout shift. CSI K repairs that tail once.
      // 行末に連続して削除したセルがあるときは、前の論理フレームで存在した部分だけでなく、実際の端末の行末全体を消す。
      // スクロールバックを保つ配置変更の後には、より古く長い装飾付きの内容がその行に残る場合がある。
      // CSI K で一度に消去する。
      if (removed && isEmptyCellAt(next.screen, x, y)) {
        if (!tailScanned) {
          tailScanned = true;
          if (y < next.screen.height) {
            for (let column = next.screen.width - 1; column > x; column--) {
              if (!isEmptyCellAt(next.screen, column, y)) {
                lastNonEmptyColumn = column;
                break;
              }
            }
          }
        }

        if (x > lastNonEmptyColumn) {
          if (tailErased) {
            return false;
          }
          tailErased = true;
          currentStyleId = transitionStyle(
            screen.diff,
            stylePool,
            currentStyleId,
            stylePool.none,
          );
          currentHyperlink = transitionHyperlink(
            screen.diff,
            currentHyperlink,
            undefined,
          );
          moveCursorTo(screen, x, y);
          screen.diff.push(ERASE_TO_END_OF_LINE);
          return false;
        }
      }

      // Reset active SGR before cursor movement. When moving to a
      // non-adjacent cell, the terminal emits CSI C (cursor forward).
      // Some terminals (Terminal.app) paint skipped positions with
      // whatever SGR state is active, causing color bleed artifacts.
      // 隣接しないセルに移る前に有効な SGR 属性をリセットする。
      // カーソルを前に飛ばす CSI C に対し、ターミナル.app などは通過した位置を現在の属性で描くことがあり、色がにじむのを防ぐ。
      if (currentStyleId !== stylePool.none) {
        currentStyleId = transitionStyle(
          screen.diff,
          stylePool,
          currentStyleId,
          stylePool.none,
        );
      }

      moveCursorTo(screen, x, y);

      if (added) {
        const targetHyperlink = added.hyperlink;
        currentHyperlink = transitionHyperlink(
          screen.diff,
          currentHyperlink,
          targetHyperlink,
        );
        const styleStr = stylePool.transition(currentStyleId, added.styleId);
        if (writeCellWithStyleStr(screen, added, styleStr)) {
          currentStyleId = added.styleId;
        }
      } else if (removed) {
        // Cell was removed - clear it with a space
        // (This handles shrinking content)
        // Reset any active styles/hyperlinks first to avoid leaking into cleared cells
        // セルが削除されたら、スタイルとリンクを先に解除して空白で消す。
        // 内容が縮んだときに、消したセルに以前の属性が残るのを防ぐ。
        const styleIdToReset = currentStyleId;
        const hyperlinkToReset = currentHyperlink;
        currentStyleId = stylePool.none;
        currentHyperlink = undefined;

        screen.txn(() => {
          const patches: Diff = [];
          transitionStyle(patches, stylePool, styleIdToReset, stylePool.none);
          transitionHyperlink(patches, hyperlinkToReset, undefined);
          patches.push({ type: 'stdout', content: ' ' });
          return [patches, { dx: 1, dy: 0 }];
        });
      }
      return false;
    });
    // An unchanged height can hide a history-window shift behind a growing
    // live surface. If both the retained prefix and visible rows changed,
    // recover their mapping before writing relative cursor movements. A
    // prefix-only update still keeps the native scrollback snapshot intact.
    // 全体の高さが同じでも、変化中の表示部分が伸びる背後で、表示する履歴の範囲がずれる場合がある。
    // 保持した先頭部分と表示行の両方が変われば、相対カーソル移動を出す前に行の対応を再構築する。
    // 先頭部分だけの変更なら端末のスクロールバックにある記録はそのまま保つ。
    if (
      needsViewportReset ||
      (retainedPrefixChanged && visibleRowsChanged)
    ) {
      return this.renderViewportReset(
        prev,
        next,
        'offscreen',
        altScreen,
        overflowHint,
      );
    }

    // Reset styles before rendering new rows (they'll set their own styles)
    // 新しい行は自身のスタイルを設定するので、描き始める前に既存のスタイルをリセットする。
    currentStyleId = transitionStyle(
      screen.diff,
      stylePool,
      currentStyleId,
      stylePool.none,
    );
    currentHyperlink = transitionHyperlink(
      screen.diff,
      currentHyperlink,
      undefined,
    );

    // Handle growth: render new rows directly (they naturally scroll the terminal)
    // 高さが増えたら新しい行を直接描き、端末を自然にスクロールさせる。
    if (growing) {
      renderFrameSlice(
        screen,
        next,
        prev.screen.height,
        next.screen.height,
        stylePool,
      );
    }

    restoreCursor(screen, next, altScreen);

    const elapsed = performance.now() - startTime;
    if (elapsed > 50) {
      const damage = next.screen.damage;
      const damageInfo = damage
        ? `${damage.width}x${damage.height} at (${damage.x},${damage.y})`
        : 'none';
      logForDebugging(
        `Slow render: ${elapsed.toFixed(1)}ms, screen: ${next.screen.height}x${next.screen.width}, damage: ${damageInfo}, changes: ${screen.diff.length}`,
      );
    }

    // 【補足】DECSTBM のスクロール命令は、セル差分より先に端末へ送る必要があるので先頭に連結する。
    return scrollPatch.length > 0
      ? [...scrollPatch, ...screen.diff]
      : screen.diff;
  }

  // 【補足】表示領域の再構築。スクロールバックに残っている部分は消さず、端末に見えている範囲だけを消して
  // 論理フレームの startY 行目以降を描き直す。startY の決め方:
  //   - 代替画面なら 0（全体が見えている）。
  //   - メイン画面なら、前フレームと変わらない先頭行数（unchangedPrefixRows）と、表示領域に入る末尾の開始位置
  //     （visibleTailStart）から、スクロールバックの既存内容を最大限残せる行を選ぶ。
  // 選んだ startY は viewportStart に記録し、次回以降の差分計算で「ここより上は書かない」基準にする。
  private renderViewportReset(
    prev: Frame,
    next: Frame,
    reason: ViewportResetReason,
    altScreen: boolean,
    overflowHint: number,
  ): Diff {
    let unchangedPrefixRows = 0;
    if (
      !altScreen &&
      prev.screen.width === next.screen.width
    ) {
      // 【補足】最初の差分セルで true を返して走査を打ち切り、「最初に変わった行」を unchangedPrefixRows に得る。
      // 差分がなければ初期値（両フレームの低い方の高さ）のまま。
      unchangedPrefixRows = Math.min(prev.screen.height, next.screen.height);
      diffEach(prev.screen, next.screen, (_x, y) => {
        unchangedPrefixRows = y;
        return true;
      });
    }
    const visibleTailStart = Math.min(
      overflowHint,
      Math.max(0, next.screen.height - next.viewport.height + 1),
    );
    const startY = altScreen
      ? 0
      : Math.max(
          visibleTailStart,
          // Preserve unchanged scrollback before the first changed row.
          // A pure tail removal has no changed row to anchor the live area;
          // retain its existing viewport recovery instead of hiding controls.
          // 最初に変わった行より前の、変更されていないスクロールバックを保つ。
          // 末尾の削除だけでは表示中の領域の基準となる変更行がないため、操作部分を隠さず従来の表示領域の復元処理を使う。
          unchangedPrefixRows < next.screen.height
            ? Math.min(overflowHint, unchangedPrefixRows)
            : this.viewportStart < next.screen.height
              ? this.viewportStart
              : 0,
        );
    this.viewportStart = startY;
    return buildViewportResetPatches(
      next,
      reason,
      altScreen,
      startY,
      this.options.stylePool,
    );
  }
}

// 【補足】現在のリンク状態から目標のリンク状態へ切り替えるパッチ（OSC 8）を必要なときだけ追加し、新しい状態を返す。
// uri が '' のパッチはリンクの終了を意味する。
function transitionHyperlink(
  diff: Diff,
  current: Hyperlink,
  target: Hyperlink,
): Hyperlink {
  if (current !== target) {
    diff.push({ type: 'hyperlink', uri: target ?? '' });
    return target;
  }
  return current;
}

// 【補足】スタイル ID currentId → targetId の切り替え文字列（SGR）を StylePool から取得し、空でなければパッチを追加する。
function transitionStyle(
  diff: Diff,
  stylePool: StylePool,
  currentId: number,
  targetId: number,
): number {
  const str = stylePool.transition(currentId, targetId);
  if (str.length > 0) {
    diff.push({ type: 'styleStr', str });
  }
  return targetId;
}

// 【補足】表示領域だけを消す（代替画面なら全消去）パッチ＋ startY 以降の再描画パッチを作る。
function buildViewportResetPatches(
  frame: Frame,
  reason: ViewportResetReason,
  altScreen: boolean,
  startY: number,
  stylePool: StylePool,
): Diff {
  const rendered = renderResetSlice(
    frame,
    startY,
    altScreen,
    stylePool,
  );

  const resetPatch: Diff[number] = altScreen
    ? { type: 'clearTerminal', reason }
    : {
        type: 'eraseViewport',
        rows: frame.viewport.height,
        reason,
      };

  return [
    resetPatch,
    ...rendered,
  ];
}

// 【補足】スクロールバックも含めて端末全体を消し、フレームを 0 行目から描き直すパッチを作る。
// リサイズ時（折り返し位置が変わり、既存の表示と論理フレームの対応が取れなくなるため）などに使う。
function buildDestructiveResetPatches(
  frame: Frame,
  reason: RendererResetReason,
  altScreen: boolean,
  stylePool: StylePool,
): Diff {
  return [
    { type: 'clearTerminal', reason },
    ...renderResetSlice(frame, 0, altScreen, stylePool),
  ];
}

function renderResetSlice(
  frame: Frame,
  startY: number,
  altScreen: boolean,
  stylePool: StylePool,
): Diff {
  // A reset establishes physical viewport (0, 0). Track that cursor in
  // logical frame coordinates so all following relative movement is exact.
  // リセットで実際の表示領域のカーソルは (0, 0) に来る。
  // その位置を論理フレームの座標で記録し、その後の相対移動を正確にする。
  const screen = new VirtualScreen(
    { x: 0, y: startY },
    frame.viewport.width,
  );
  renderFrameSlice(screen, frame, startY, frame.screen.height, stylePool);
  restoreCursor(screen, frame, altScreen);
  return screen.diff;
}

// 【補足】描画後、端末のカーソルを frame.cursor の位置へ移す。メイン画面では通常、内容の最終行の
// 次の行（cursor.y = screen.height）に置くので、必要な分だけ改行（LF）を出して新しい行を作る。
function restoreCursor(
  screen: VirtualScreen,
  frame: Frame,
  altScreen: boolean,
): void {
  // Alt-screen starts each frame from CSI H and parks the cursor separately.
  // 代替画面は各フレームを CSI H で始め、描画後のカーソルの待機位置は別に設定する。
  if (altScreen) return;

  if (frame.cursor.y >= frame.screen.height) {
    screen.txn((prev) => {
      const rowsToCreate = frame.cursor.y - prev.y;
      if (rowsToCreate > 0) {
        const patches: Diff = new Array<Diff[number]>(1 + rowsToCreate);
        patches[0] = CARRIAGE_RETURN;
        for (let i = 0; i < rowsToCreate; i++) {
          patches[1 + i] = NEWLINE;
        }
        return [patches, { dx: -prev.x, dy: rowsToCreate }];
      }

      const dy = frame.cursor.y - prev.y;
      if (dy !== 0 || prev.x !== frame.cursor.x) {
        return [
          [
            CARRIAGE_RETURN,
            { type: 'cursorMove', x: frame.cursor.x, y: dy },
          ],
          { dx: frame.cursor.x - prev.x, dy },
        ];
      }
      return [[], { dx: 0, dy: 0 }];
    });
    return;
  }

  moveCursorTo(screen, frame.cursor.x, frame.cursor.y);
}

/**
 * Render a slice of rows from the frame's screen.
 * Each row is rendered followed by a newline. Cursor ends at (0, endY).
 */
// フレーム内の指定行範囲を描画する。
// 各行の後に改行を出し、最後のカーソル位置は (0, endY) になる。
function renderFrameSlice(
  screen: VirtualScreen,
  frame: Frame,
  startY: number,
  endY: number,
  stylePool: StylePool,
): VirtualScreen {
  let currentStyleId = stylePool.none;
  let currentHyperlink: Hyperlink = undefined;
  // Track the styleId of the last rendered cell on this line (-1 if none).
  // Passed to visibleCellAtIndex to enable fg-only space optimization.
  // この行で最後に描いたセルの styleId を記録し、まだなければ −1 とする。
  // visibleCellAtIndex に渡し、前景色だけが付いた空白の処理を省けるようにする。
  let lastRenderedStyleId = -1;

  const { width: screenWidth, cells, charPool, hyperlinkPool } = frame.screen;

  let index = startY * screenWidth;
  for (let y = startY; y < endY; y += 1) {
    // Advance cursor to this row using LF (not CSI CUD / cursor-down).
    // CSI CUD stops at the viewport bottom margin and cannot scroll,
    // but LF scrolls the viewport to create new lines. Without this,
    // when the cursor is at the viewport bottom, moveCursorTo's
    // cursor-down silently fails, creating a permanent off-by-one
    // between the virtual cursor and the real terminal cursor.
    // この行までは CSI CUD による下移動ではなく LF で進む。
    // CUD は表示領域の下端で止まるが、LF はそこからスクロールして新たに行を作れる。
    // 下端で moveCursorTo の下移動が効かず、仮想カーソルと端末のカーソルが1行ずれ続けるのを防ぐ。
    if (screen.cursor.y < y) {
      const rowsToAdvance = y - screen.cursor.y;
      screen.txn((prev) => {
        const patches: Diff = new Array<Diff[number]>(1 + rowsToAdvance);
        patches[0] = CARRIAGE_RETURN;
        for (let i = 0; i < rowsToAdvance; i++) {
          patches[1 + i] = NEWLINE;
        }
        return [patches, { dx: -prev.x, dy: rowsToAdvance }];
      });
    }
    // Reset at start of each line — no cell rendered yet
    // 各行の先頭では、まだセルを描いていない状態に戻す。
    lastRenderedStyleId = -1;

    for (let x = 0; x < screenWidth; x += 1, index += 1) {
      // Skip spacers, unstyled empty cells, and fg-only styled spaces that
      // match the last rendered style (since cursor-forward produces identical
      // visual result). visibleCellAtIndex handles the optimization internally
      // to avoid allocating Cell objects for skipped cells.
      // 補助セル、無装飾の空セル、直前に描いたスタイルと同じ前景色だけの空白は、カーソルを進めるだけで見た目が同じなので飛ばす。
      // visibleCellAtIndex の内部で判定し、そのセルのための Cell オブジェクトは作らない。
      const cell = visibleCellAtIndex(
        cells,
        charPool,
        hyperlinkPool,
        index,
        lastRenderedStyleId,
      );
      if (!cell) {
        // Reset active SGR before skipping. When the next visible cell
        // triggers moveCursorTo → CSI C (cursor forward), some terminals
        // (notably Terminal.app) paint the skipped positions with whatever
        // SGR state is active. Resetting here ensures cursor-forward
        // traverses only default-styled cells, preventing color bleed.
        // セルを飛ばす前に有効な SGR 属性をリセットする。
        // 次に見えるセルへ moveCursorTo が CSI C で移動すると、特にターミナル.app では通過した位置をその時の属性で描くことがある。
        // 先にリセットして既定のスタイルで通過させ、色のにじみを防ぐ。
        if (currentStyleId !== stylePool.none) {
          currentStyleId = transitionStyle(
            screen.diff,
            stylePool,
            currentStyleId,
            stylePool.none,
          );
        }
        continue;
      }

      moveCursorTo(screen, x, y);

      // Handle hyperlink
      // ハイパーリンクを処理する。
      const targetHyperlink = cell.hyperlink;
      currentHyperlink = transitionHyperlink(
        screen.diff,
        currentHyperlink,
        targetHyperlink,
      );

      // Style transition — cached string, zero allocations after warmup
      // スタイルの切り替えはキャッシュした文字列を使い、キャッシュに載った後は追加の割り当てがない。
      const styleStr = stylePool.transition(currentStyleId, cell.styleId);
      if (writeCellWithStyleStr(screen, cell, styleStr)) {
        currentStyleId = cell.styleId;
        lastRenderedStyleId = cell.styleId;
      }
    }
    // Reset styles/hyperlinks before newline so background color doesn't
    // bleed into the next line when the terminal scrolls. The old code
    // reset implicitly by writing trailing unstyled spaces; now that we
    // skip empty cells, we must reset explicitly.
    // 改行前にスタイルとリンクをリセットし、端末がスクロールしたときに次の行へ背景色が漏れるのを防ぐ。
    // 以前は行末に無装飾の空白を書いて暗黙にリセットしていたが、現在は空セルを飛ばすので明示的に解除する。
    currentStyleId = transitionStyle(
      screen.diff,
      stylePool,
      currentStyleId,
      stylePool.none,
    );
    currentHyperlink = transitionHyperlink(
      screen.diff,
      currentHyperlink,
      undefined,
    );
    // CR+LF at end of row — \r resets to column 0, \n moves to next line.
    // Without \r, the terminal cursor stays at whatever column content ended
    // (since we skip trailing spaces, this can be mid-row).
    // 行末で CR と LF を送り、列 0 に戻ってから次の行へ進む。
    // CR がなければ、末尾の空白を飛ばしているため、文字を描き終えた列がたとえ途中でもそこにカーソルが残る。
    screen.txn((prev) => [[CARRIAGE_RETURN, NEWLINE], { dx: -prev.x, dy: 1 }]);
  }

  // Reset any open style/hyperlink at end of slice
  // 対象範囲の末尾で、有効なスタイルや開いているリンクを解除する。
  transitionStyle(screen.diff, stylePool, currentStyleId, stylePool.none);
  transitionHyperlink(screen.diff, currentHyperlink, undefined);

  return screen;
}

// 【補足】txn() で 1 回の操作後にカーソルが動く量（相対値）。
type Delta = { dx: number; dy: number };

/**
 * Write a cell with a pre-serialized style transition string (from
 * StylePool.transition). Inlines the txn logic to avoid closure/tuple/delta
 * allocations on every cell.
 *
 * Returns true if the cell was written, false if skipped (wide char at
 * viewport edge). Callers MUST gate currentStyleId updates on this — when
 * skipped, styleStr is never pushed and the terminal's style state is
 * unchanged. Updating the virtual tracker anyway desyncs it from the
 * terminal, and the next transition is computed from phantom state.
 */
// StylePool.transition があらかじめ直列化したスタイル切り替え文字列を使ってセルを書く。
// セルごとにクロージャー、タプル、差分を割り当てないよう、書き込み処理を直接行う。
// 書いた場合は true、表示領域の端の2列幅文字などを飛ばしたときは false を返す。
// 呼び出し側は true のときだけ currentStyleId を更新する。
// 飛ばした場合は styleStr も書かず端末側の属性は変わらないので、仮想側だけ更新すると次の切り替えを実在しない状態から計算してしまう。
function writeCellWithStyleStr(
  screen: VirtualScreen,
  cell: Cell,
  styleStr: string,
): boolean {
  const cellWidth = cell.width === CellWidth.Wide ? 2 : 1;
  const px = screen.cursor.x;
  const vw = screen.viewportWidth;

  // Don't write wide chars that would cross the viewport edge.
  // Single-codepoint chars (CJK) at vw-2 are safe; multi-codepoint
  // graphemes (flags, ZWJ emoji) need stricter threshold.
  // 表示領域の端を越える2列幅文字は書かない。
  // CJK 文字などコードポイント1つだけのものなら vw−2 で描けるが、旗や ZWJ 絵文字など複数のコードポイントの書記素には、より厳しい限界を使う。
  if (cellWidth === 2 && px < vw) {
    const threshold = cell.char.length > 2 ? vw : vw + 1;
    if (px + 2 >= threshold) {
      return false;
    }
  }

  const diff = screen.diff;
  if (styleStr.length > 0) {
    diff.push({ type: 'styleStr', str: styleStr });
  }

  const needsCompensation =
    cellWidth === 2 && needsWidthCompensation(cell.char);

  // On terminals with old wcwidth tables, a compensated emoji only advances
  // the cursor 1 column, so the CHA below skips column x+1 without painting
  // it. Write a styled space there first — on correct terminals the emoji
  // glyph (width 2) overwrites it harmlessly; on old terminals it fills the
  // gap with the emoji's background. Also clears any stale content at x+1.
  // CHA is 1-based, so column px+1 (0-based) is CHA target px+2.
  // 古い wcwidth の表を使う端末では、幅を補正する絵文字でカーソルが1列しか進まず、後の CHA が x+1 を塗らず飛ばすことがある。
  // 先にその位置を装飾付きの空白で埋める。
  // 正しい端末では2列幅の絵文字が上書きし、古い端末では隙間が絵文字の背景色で埋まる。
  // x+1 に残る古い内容も消える。
  // CHA は1始まりなので、0始まりの px+1 列を指す値は px+2。
  if (needsCompensation && px + 1 < vw) {
    diff.push({ type: 'cursorTo', col: px + 2 });
    diff.push({ type: 'stdout', content: ' ' });
    diff.push({ type: 'cursorTo', col: px + 1 });
  }

  diff.push({ type: 'stdout', content: cell.char });

  // Force terminal cursor to correct column after the emoji.
  // 絵文字の後で端末カーソルを正しい列に強制的に合わせる。
  if (needsCompensation) {
    diff.push({ type: 'cursorTo', col: px + cellWidth + 1 });
  }

  // Update cursor — mutate in place to avoid Point allocation
  // Point の割り当てを避け、カーソル座標をその場で更新する。
  if (px >= vw) {
    screen.cursor.x = cellWidth;
    screen.cursor.y++;
  } else {
    screen.cursor.x = px + cellWidth;
  }
  return true;
}

// 【補足】仮想カーソルの現在位置から (targetX, targetY) への移動パッチを作る。
// 行が変わるなら CR（列 0 へ）＋相対移動、同じ行なら CHA（列への絶対移動、1 始まりなので +1）を使う。
function moveCursorTo(screen: VirtualScreen, targetX: number, targetY: number) {
  screen.txn((prev) => {
    const dx = targetX - prev.x;
    const dy = targetY - prev.y;
    const inPendingWrap = prev.x >= screen.viewportWidth;

    // If we're in pending wrap state (cursor.x >= width), use CR
    // to reset to column 0 on the current line without advancing
    // to the next line, then issue the cursor movement.
    // cursor.x が幅以上で自動折り返し待ちなら、CR を送り、次の行へ進まず現在行の列 0 に戻してからカーソル移動を実行する。
    if (inPendingWrap) {
      return [
        [CARRIAGE_RETURN, { type: 'cursorMove', x: targetX, y: dy }],
        { dx, dy },
      ];
    }

    // When moving to a different line, use carriage return (\r) to reset to
    // column 0 first, then cursor move.
    // 別の行へ移るときは、先に CR で列 0 に戻してからカーソルを移動する。
    if (dy !== 0) {
      return [
        [CARRIAGE_RETURN, { type: 'cursorMove', x: targetX, y: dy }],
        { dx, dy },
      ];
    }

    if (dx !== 0) {
      return [[{ type: 'cursorTo', col: targetX + 1 }], { dx, dy }];
    }

    return [[], { dx: 0, dy: 0 }];
  });
}

/**
 * Identify emoji where the terminal's wcwidth may disagree with Unicode.
 * On terminals with correct tables, the CHA we emit is a harmless no-op.
 *
 * Two categories:
 * 1. Newer emoji (Unicode 12.0+) missing from terminal wcwidth tables.
 * 2. Text-by-default emoji + VS16 (U+FE0F): the base codepoint is width 1
 *    in wcwidth, but VS16 triggers emoji presentation making it width 2.
 *    Examples: ⚔️ (U+2694), ☠️ (U+2620), ❤️ (U+2764).
 */
// 端末の wcwidth が Unicode と異なる可能性のある絵文字を判定する。
// 正しい幅の表を持つ端末では、送る CHA は結果を変えない。
// 対象は、幅の表にまだ載っていない Unicode 12.0 以降の新しい絵文字と、既定がテキスト表示で VS16（U+FE0F）を加えると絵文字表示になるもの。
// 後者は基底コードポイントが幅 1 でも、絵文字としては幅 2 になる。
// 原文の例は剣、どくろ、ハート。
function needsWidthCompensation(char: string): boolean {
  const cp = char.codePointAt(0);
  if (cp === undefined) return false;
  // U+1FA70-U+1FAFF: Symbols and Pictographs Extended-A (Unicode 12.0-15.0)
  // U+1FB00-U+1FBFF: Symbols for Legacy Computing (Unicode 13.0)
  // U+1FA70～U+1FAFF は Unicode 12.0～15.0 の記号と絵文字拡張 A、U+1FB00～U+1FBFF は Unicode 13.0 の旧式コンピューター用記号。
  if ((cp >= 0x1fa70 && cp <= 0x1faff) || (cp >= 0x1fb00 && cp <= 0x1fbff)) {
    return true;
  }
  // Text-by-default emoji with VS16: scan for U+FE0F in multi-codepoint
  // graphemes. Single BMP chars (length 1) and surrogate pairs without VS16
  // skip this check. VS16 (0xFE0F) can't collide with surrogates (0xD800-0xDFFF).
  // 既定がテキスト表示の絵文字は、複数コードポイントの書記素内に VS16（U+FE0F）があるか調べる。
  // 長さ1の BMP 文字と VS16 のないサロゲートペアはこの検査を省く。
  // VS16 の値はサロゲート範囲 0xD800～0xDFFF と重ならない。
  if (char.length >= 2) {
    for (let i = 0; i < char.length; i++) {
      if (char.charCodeAt(i) === 0xfe0f) return true;
    }
  }
  return false;
}

// 【補足】端末のカーソル位置を仮想的に追跡しながらパッチを溜めるクラス。
// 端末には「今のカーソル位置」を問い合わせずに相対移動を送るため、自分で正確に追跡しておく必要がある。
// ずれると以降の描画がすべて 1 行・1 列ずれて表示が崩れる。
class VirtualScreen {
  // Public for direct mutation by writeCellWithStyleStr (avoids txn overhead).
  // File-private class — not exposed outside log-update.ts.
  // writeCellWithStyleStr が直接更新してトランザクション処理のコストを避けられるよう公開する。
  // このクラスは log-update.ts 内部専用で、ファイル外には公開しない。
  cursor: Point;
  diff: Diff = [];

  constructor(
    origin: Point,
    readonly viewportWidth: number,
  ) {
    this.cursor = { ...origin };
  }

  // 【補足】「トランザクション」風の更新: fn に現在のカーソルを渡し、返されたパッチ列を diff に追加して、
  // 移動量 Delta をカーソルに反映する。パッチとカーソル更新を必ず対で行うための仕組み。
  txn(fn: (prev: Point) => [patches: Diff, next: Delta]): void {
    const [patches, next] = fn(this.cursor);
    for (const patch of patches) {
      this.diff.push(patch);
    }
    this.cursor.x += next.dx;
    this.cursor.y += next.dy;
  }
}
