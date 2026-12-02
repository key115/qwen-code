/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import ansiEscapes from 'ansi-escapes';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import stringWidth from 'string-width';
import stripAnsi from 'strip-ansi';
import {
  countOccurrences,
  createEraseLinesPattern,
  ERASE_LINE,
} from './terminalRedrawOptimizer.js';

const debugLogger = createDebugLogger('RESIZE_REFLOW');

// 【補足】このファイルの役割: ターミナル幅を縮めたときの「リフロー」（ターミナルが既に表示済みの
// 長い行を新しい幅で折り返し直し、物理行数が増える現象）に対する Ink の画面消去の不足を補正する
// （issue #8557）。Ink は再描画前に「前回の行数」分だけ行を消すが、その行数は古い幅で数えたものなので
// 縮小後は消し残しが出て、フレーム上部（バナー等）が重複して残ってしまう。
// stdout.write をモンキーパッチし、Ink の出力を観察してフレーム内容をモデル化（FrameModel）し、
// 縮小直後の消去シーケンスを書き換える:
// - VP（仮想ビューポート/代替スクリーン）モード: 縮小後しばらくは画面全体を消してから描画
// - Static モード: 消去行数をリフロー後の行数まで増やす（amplify）
// 主な呼び出し元: packages/cli/src/ui/startInteractiveUI.tsx（installTerminalResizeReflow）、
// packages/cli/src/ui/AppContainer.tsx（buildWakeRepaint、SIGCONT 等での再描画）。
// 関連: terminalRedrawOptimizer.ts（消去シーケンスの検出パターン）。

// 【補足】使用する ANSI エスケープシーケンス: ビューポート消去、CSI（ESC[）、ターミナル全消去。
const CLEAR_VIEWPORT = ansiEscapes.clearViewport;
const ESC = '\u001B[';
const CLEAR_TERMINAL = ansiEscapes.clearTerminal;

// Return-to-bottom prefixes carry cursorDown computed from pre-reflow
// geometry; the amplified erase needs the cursor advanced by the reflow
// delta too, or the erase window shifts up into scrollback.
//
// 日本語
// 「最下部へ戻る」プレフィックスには、リフロー前の形状から計算したカーソル下移動（cursorDown、
// ESC[nB）が含まれる。増幅した消去では、リフローで増えた行数分もカーソルを進める必要がある。
// そうしないと消去範囲が上にずれ、スクロールバック（scrollback）にまで食い込む。
// eslint-disable-next-line no-control-regex
const CURSOR_DOWN_PATTERN = /\x1b\[(\d+)B/;

// How long after a shrink every VP redraw starts from a clean viewport.
// 縮小後、VP の再描画をすべてクリーンなビューポートから始める期間（ミリ秒）。
export const CLEAR_WINDOW_MS = 600;

// The post-clear bare-write handoff (static append + live frame) happens
// within one synchronous Ink render; stray bare writes (notification bell,
// kitty APC images) arrive later and must not reach the model.
//
// 日本語
// 消去後の「素の書き込み」（bare write＝消去プレフィックスの無い書き込み）の引き継ぎ
// （Static への追記＋ライブフレーム）は、1 回の同期的な Ink 描画の中で起きる。
// はぐれた素の書き込み（通知ベル、kitty の APC 画像）は後から来るので、モデルに反映してはならない。
const HANDOFF_WINDOW_MS = 50;

// 【補足】Ink の行消去シーケンス（ESC[2K ESC[1A の繰り返し等）を検出する正規表現。
const ERASE_LINES_PATTERN = createEraseLinesPattern();

// Live frames are >= 8 rows; shorter printable bursts (console output, small
// redraws) must not be mistaken for a frame and clobber the model.
// ライブフレームは 8 行以上ある。それより短い表示可能な出力の塊（console 出力や小さな再描画）を
// フレームと取り違えてモデルを上書きしてはならない。
const MIN_FRAME_LINES = 8;

// Physical rows a logical line occupies once the terminal soft-wraps it at
// `columns`. Wide (2-cell) characters that do not fit a row's remaining
// cells wrap and waste a cell, so rows are greedy-packed per character
// rather than dividing total width.
//
// 日本語
// ターミナルが `columns` 幅でソフト折り返し（soft-wrap）したとき、1 つの論理行が占める物理行。
// 行の残りセルに収まらない全角（2 セル）文字は次の行へ折り返されて 1 セルが無駄になるので、
// 合計幅を割り算するのではなく、文字ごとに貪欲法（greedy）で行に詰めていく。
// 【補足】戻り値は「行ごとの文字幅の配列」の配列。呼び出し側は主に行数（length）を使う。
function greedyRows(charWidths: number[], columns: number): number[][] {
  const rows: number[][] = [];
  let current: number[] = [];
  let used = 0;
  const flush = () => {
    rows.push(current);
    current = [];
    used = 0;
  };
  for (const width of charWidths) {
    if (width <= 0) continue;
    if (used > 0 && used + width > columns) flush();
    current.push(width);
    used += width;
  }
  if (current.length > 0 || rows.length === 0) flush();
  return rows;
}

function lineCharWidths(line: string): number[] {
  // Grapheme-cluster widths: multi-code-point clusters (ZWJ emoji, skin-tone
  // modifiers) occupy one cell block, so per-code-point sums over-count and
  // would over-erase into committed scrollback. Tabs advance to the next
  // 8-column stop (stringWidth('\t') is 0) or tab-indented frames under-count.
  //
  // 日本語
  // 書記素クラスタ（grapheme cluster）単位の幅を使う。複数コードポイントからなるクラスタ（ZWJ 絵文字、
  // 肌色修飾子など）は 1 つのセル塊を占めるので、コードポイントごとに合計すると数え過ぎになり、
  // 確定済みのスクロールバックまで消し過ぎてしまう。タブは次の 8 桁境界まで進める
  // （stringWidth('\t') は 0 なので、そうしないとタブでインデントされたフレームを数え足りない）。
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  const widths: number[] = [];
  let col = 0;
  for (const { segment } of segmenter.segment(line)) {
    const width = segment === '\t' ? 8 - (col % 8) : stringWidth(segment);
    widths.push(width);
    col += width;
  }
  return widths;
}

// 【補足】最後にターミナルへ届いたフレームの記録。columns は記録時の幅。
interface FrameModel {
  // Raw content of the last frame that reached the terminal; rows are
  // packed lazily (the model is only consumed on shrink/wake).
  // 最後にターミナルへ届いたフレームの生の内容。行への詰め込みは遅延して行う
  // （モデルが使われるのは縮小時と復帰（wake）時だけなので）。
  content: string;
  columns: number;
  // Ink counts the cursor-below line for non-fullscreen frames (the trailing
  // '\n' it appends); the amplification target must include it.
  // Ink は全画面でないフレームではカーソルの下の行（末尾に付ける '\n'）も行数に数えるので、
  // 増幅の目標行数にもそれを含める必要がある。
  trailingNewline: boolean;
}

// 【補足】モデル化したフレームを新しい幅 columns で折り返したときの物理行数を返す。
function reflowModel(model: FrameModel, columns: number): number {
  // Re-pack from the raw frame in one step on every shrink: reflow terminals
  // track logical lines, so segmenting an already-segmented model compounds
  // (sum-of-ceils >= ceil-of-sum) and consecutive shrinks would over-erase
  // into committed scrollback. Widths come from ANSI-stripped lines — SGR
  // parameter bytes are invisible and would pack as phantom cells otherwise.
  //
  // 日本語
  // 縮小のたびに、生のフレームから一度で詰め直す。リフローするターミナルは論理行を追跡しているので、
  // 既に分割したモデルをさらに分割すると誤差が積み重なり（切り上げの和 >= 和の切り上げ）、
  // 連続して縮小すると確定済みのスクロールバックまで消し過ぎてしまう。幅は ANSI を除去した行から
  // 求める。SGR のパラメータバイトは目に見えないが、そうしないと幻のセルとして詰め込まれてしまう。
  const lines = stripAnsi(model.content).split('\n');
  if (model.trailingNewline && lines[lines.length - 1] === '') lines.pop();
  let total = 0;
  for (const line of lines) {
    total += greedyRows(lineCharWidths(line), columns).length;
  }
  return total + (model.trailingNewline ? 1 : 0);
}

export interface ResizeReflowOptions {
  /** VP / alternate-screen mode: the shrink clear may blank the viewport. （VP / 代替スクリーンモード: 縮小時の消去でビューポート全体を空にしてよい） */
  virtualViewport?: boolean;
}

// 【補足】installTerminalResizeReflow の戻り値。restore はパッチを外して元に戻す関数。
export interface TerminalResizeReflowHandle {
  restore: () => void;
  /**
   * Clear the viewport and replay the last frame that reached the terminal.
   * Ink skips redraws whose output is unchanged, so a wake/SIGCONT repaint
   * cannot rely on React alone after an external clear. Only the wake path
   * may call this — ordinary refreshStatic callers must stay write-free in
   * VP (replaying the pre-change frame would flash stale content). Absent
   * under QWEN_CODE_LEGACY_RESIZE_ERASE: the VP wake path then stays
   * write-free (static remount bump only), matching pre-PR behavior.
   *
   * 日本語
   * ビューポートを消去し、最後にターミナルへ届いたフレームを再生する。Ink は出力が変わらない
   * 再描画をスキップするので、外部から画面が消された後の wake/SIGCONT の再描画は React だけには
   * 頼れない。これを呼んでよいのは wake 経路だけ。通常の refreshStatic の呼び出し元は VP では
   * 書き込みをしてはならない（変更前のフレームを再生すると古い内容が一瞬表示されてしまう）。
   * QWEN_CODE_LEGACY_RESIZE_ERASE 下では存在しない。その場合 VP の wake 経路は書き込みをせず
   * （Static の再マウントキーを進めるだけ）、PR 以前の挙動と一致する。
   */
  repaint?: () => void;
}

// 【補足】buildWakeRepaint の依存関数群（AppContainer.tsx から渡される）。
export interface WakeRepaintDeps {
  isVP: boolean;
  repaintViewport?: () => void;
  refreshStatic: () => void;
  remountStaticHistory: () => void;
}

/**
 * Wake/SIGCONT selection, extracted for unit coverage: VP repaints by
 * replaying the last frame over a clean viewport (Ink skips unchanged-output
 * redraws) and bumps the static remount key so one-shot <Static> history
 * (agent tabs) is re-emitted over the clear. Without a repaint (the legacy
 * escape hatch) VP wake stays write-free — a bare viewport clear would blank
 * the screen, since Ink then writes zero bytes for byte-identical output —
 * matching pre-PR behavior (stale but visible). Static mode uses the
 * ordinary refreshStatic.
 *
 * 日本語
 * wake/SIGCONT（一時停止したプロセスの再開）時の再描画方法の選択。単体テストで検証できるよう
 * 切り出したもの。VP では、クリーンなビューポートの上に最後のフレームを再生して再描画し
 * （Ink は出力が同じ再描画をスキップするため）、Static の再マウントキーを進めて、一度だけ出力される
 * <Static> 履歴（エージェントタブ）を消去後に再出力させる。repaint が無い場合（旧挙動への退避手段）、
 * VP の wake は書き込みをしない。単にビューポートを消すと、Ink はバイト単位で同一の出力に対して
 * 0 バイトしか書かないので画面が真っ白になってしまうから。これは PR 以前の挙動（古いが見える）と
 * 一致する。Static モードでは通常の refreshStatic を使う。
 */
export function buildWakeRepaint(deps: WakeRepaintDeps): () => void {
  return () => {
    if (deps.isVP) {
      deps.repaintViewport?.();
      deps.remountStaticHistory();
    } else {
      deps.refreshStatic();
    }
  };
}

/**
 * Corrects Ink's shrink-time clear on reflow-capable terminals (issue #8557).
 *
 * Ink's `resized()` clears with `eraseLines(previousLineCount)` computed at
 * the OLD width; after the terminal reflows the printed frame into more
 * physical rows at the new width, that erase under-erases and the frame top
 * (banner) is stranded as duplicate copies on every terminal.
 *
 * - VP (alternate screen): the whole viewport is ours, so for a short window
 *   after a shrink every redraw starts from a viewport-wide clear (2J+H) —
 *   exact row counts are uncomputable anyway (full-width wrap boundaries add
 *   rows no width model predicts), and over-erasing clamps harmlessly on the
 *   alt screen.
 * - Static: the live region is amplified to the reflowed height of the last
 *   frame that actually reached the terminal (greedy-packed per character,
 *   plus Ink's cursor-below line); walking further up would eat committed
 *   scrollback, so the count stays conservative there.
 *
 * 日本語
 * リフロー対応のターミナルで、縮小時の Ink の消去を補正する（issue #8557）。
 *
 * Ink の `resized()` は「古い」幅で計算した `eraseLines(previousLineCount)` で消去する。
 * ターミナルが表示済みのフレームを新しい幅でより多くの物理行へリフローした後では、その消去は
 * 消し足りず、フレームの上部（バナー）が重複したコピーとしてどのターミナルでも取り残される。
 *
 * - VP（代替スクリーン）: ビューポート全体が自分のものなので、縮小後の短い期間は、すべての再描画を
 *   ビューポート全体の消去（2J+H）から始める。正確な行数はどのみち計算できない（全幅での折り返し
 *   境界は、どの幅モデルでも予測できない行を追加する）し、代替スクリーンでは消し過ぎても
 *   無害に切り詰められる。
 * - Static: ライブ領域の消去行数を、実際にターミナルへ届いた最後のフレームのリフロー後の高さ
 *   （文字ごとの貪欲な詰め込み＋Ink のカーソル下の行）まで増幅する。それより上へ進むと確定済みの
 *   スクロールバックを食ってしまうので、そこでは行数を控えめに保つ。
 * 【補足】環境変数 QWEN_CODE_LEGACY_RESIZE_ERASE=1 で無効化できる（何もしない restore だけを返す）。
 */
export function installTerminalResizeReflow(
  stdout: NodeJS.WriteStream,
  options: ResizeReflowOptions = {},
): TerminalResizeReflowHandle {
  if (process.env['QWEN_CODE_LEGACY_RESIZE_ERASE'] === '1') {
    return { restore: () => {} };
  }
  const isVP = options.virtualViewport ?? false;
  let lastWidth = stdout.columns ?? 0;
  const model: FrameModel = {
    content: '',
    columns: lastWidth,
    trailingNewline: false,
  };
  // 【補足】pendingAmplify: 次の消去シーケンスで使う目標行数（Static モード、0 なら補正なし）。
  let pendingAmplify = 0;
  // Ink's post-shrink redraw arrives bare (log.clear() resets its counter to
  // 0). A clear-only write arms the handoff; consecutive bare writes then
  // each re-model (last wins: the static append precedes the live frame),
  // and only printable writes consume it — Ink's standalone synchronized-
  // output control writes must not.
  //
  // 日本語
  // Ink の縮小後の再描画は素の書き込みで届く（log.clear() がカウンタを 0 に戻すため）。
  // 消去だけの書き込みで引き継ぎ待ち状態にし、続く素の書き込みはそれぞれモデルを作り直す
  // （最後のものが勝つ: Static への追記がライブフレームより先に来る）。この状態を消費するのは
  // 表示可能な書き込みだけで、Ink が単独で出す同期出力の制御シーケンスの書き込みは消費してはならない。
  let expectFrame = false;
  // Printable bare writes seen in the current armed burst; the second one is
  // the live frame following a static append and bypasses MIN_FRAME_LINES.
  // 現在の待ち状態で見た、表示可能な素の書き込みの数。2 つ目は Static 追記の後に来るライブフレームで、
  // MIN_FRAME_LINES の判定を迂回する。
  let barePrintableCount = 0;
  // The handoff closes shortly after arming: the commit's bare writes land in
  // one synchronous render; later stray bare writes are ignored.
  // 引き継ぎは待ち状態にした直後に締め切る。確定時の素の書き込みは 1 回の同期描画内に届くので、
  // それより後のはぐれた素の書き込みは無視する。
  let handoffUntil = 0;
  // After a shrink, every redraw (not just Ink's clear) erases with a stale
  // row count against the reflowed on-screen frame, re-stranding the frame
  // top each time. For this window, start every VP redraw from a clean
  // viewport instead.
  // 縮小後は（Ink の消去だけでなく）すべての再描画が、リフロー済みの画面上のフレームに対して
  // 古い行数で消去し、その都度フレーム上部を取り残す。この期間は代わりに、VP の再描画を毎回
  // クリーンなビューポートから始める。
  let clearUntil = 0;
  debugLogger.debug('installed', { width: lastWidth, isVP });

  // 【補足】フレーム内容を記録する。bypassMin=false なら 8 行未満の出力はフレームとみなさない。
  const modelFrame = (content: string, bypassMin = false) => {
    if (!bypassMin && content.split('\n').length < MIN_FRAME_LINES) return;
    model.content = content;
    model.columns = stdout.columns ?? lastWidth;
    // Ink appends the cursor suffix AFTER the frame's trailing newline, so
    // detect the newline on the ANSI-stripped content (the suffix is either
    // pure control bytes or a one-cell cursor block, never a '\n').
    // Ink はフレーム末尾の改行の「後」にカーソル用のサフィックスを付けるので、改行の有無は
    // ANSI を除去した内容で判定する（サフィックスは純粋な制御バイトか 1 セルのカーソル塊で、
    // '\n' になることはない）。
    model.trailingNewline = stripAnsi(content).endsWith('\n');
  };

  // 【補足】'resize' イベントの処理。幅が縮んだ（かつフレームを記録済みの）場合、VP なら消去期間を
  // 開始し、Static なら次の消去で使う目標行数を計算しておく。幅が広がった場合は保留中の補正を捨てる。
  const onResize = () => {
    const width = stdout.columns ?? lastWidth;
    debugLogger.debug('resize-event', {
      width,
      lastWidth,
      modeled: model.content.length > 0,
    });
    if (width > 0 && width < lastWidth && model.content.length > 0) {
      if (isVP) {
        clearUntil = Date.now() + CLEAR_WINDOW_MS;
      } else {
        pendingAmplify = reflowModel(model, width);
      }
      debugLogger.debug('shrink', {
        from: lastWidth,
        to: width,
        pendingAmplify,
        clearUntil,
      });
    } else if (width > lastWidth) {
      // A grow invalidates a pending shrink amplification: the stale count
      // was computed for a narrower width and would over-erase past the live
      // frame into committed scrollback.
      // 幅が広がると保留中の縮小時の増幅は無効になる。古い行数は狭い幅で計算されたもので、
      // ライブフレームを越えて確定済みのスクロールバックまで消し過ぎてしまうから。
      pendingAmplify = 0;
    }
    lastWidth = width;
  };
  stdout.on('resize', onResize);

  // 【補足】stdout.write の差し替え本体。文字列の書き込みを次の 4 種に分類する:
  // 1. 行消去シーケンスを含む書き込み: 消去の後ろが表示可能ならフレームとして記録、消去だけなら
  //    引き継ぎ待ちにする。さらに VP の消去期間中なら消去をビューポート全消去に置換し、
  //    Static で保留中の目標行数があれば消去行数を増やす（カーソル下移動も補正）。
  // 2. ターミナル全消去を含む書き込み（オーバーフロー時の全リセット）: フレームではないのでモデルを破棄。
  // 3. 引き継ぎ待ち中の素の書き込み: 期限内で表示可能ならフレームとして記録。
  // 4. それ以外: そのまま通す。
  // 最後に（書き換えた可能性のある）chunk を元の write に渡す。
  const originalWrite = stdout.write;
  const reflowWrite = function (
    this: NodeJS.WriteStream,
    chunk: unknown,
    encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void,
  ) {
    if (typeof chunk === 'string') {
      const match = ERASE_LINES_PATTERN.exec(chunk);
      if (match) {
        const content = chunk.slice(match.index + match[0].length);
        const printable = stripAnsi(content).trim() !== '';
        if (printable) {
          // Erase-prefixed printable writes are authoritative Ink renders of
          // the new live region (console interleaving arrives as clear-only +
          // bare), so they update the model even below MIN_FRAME_LINES —
          // rejecting them would freeze the amplification target on a stale
          // larger frame after every turn commit.
          //
          // 日本語
          // 消去プレフィックス付きの表示可能な書き込みは、新しいライブ領域を Ink が描画した正式なもの
          // （console 出力の割り込みは「消去だけ＋素の書き込み」で届く）なので、MIN_FRAME_LINES 未満でも
          // モデルを更新する。これを拒否すると、ターンが確定するたびに増幅の目標が古い大きなフレームの
          // まま固まってしまう。
          modelFrame(content, true);
          expectFrame = false;
          barePrintableCount = 0;
        } else {
          // Clear-only write (Ink's log.clear): the redraw follows bare.
          // 消去だけの書き込み（Ink の log.clear）: 再描画は素の書き込みで後に続く。
          expectFrame = true;
          barePrintableCount = 0;
          handoffUntil = Date.now() + HANDOFF_WINDOW_MS;
        }
        debugLogger.debug('match', { printable });
        if (isVP && Date.now() < clearUntil) {
          debugLogger.debug('clear-viewport');
          chunk =
            chunk.slice(0, match.index) +
            CLEAR_VIEWPORT +
            chunk.slice(match.index + match[0].length);
        } else if (pendingAmplify > 0) {
          const count = countOccurrences(match[0], ERASE_LINE);
          const target = pendingAmplify;
          pendingAmplify = 0;
          if (count < target) {
            // A return-to-bottom prefix's cursorDown was computed from
            // PRE-reflow geometry; the screen grew by (target - count) rows,
            // so advance the cursor by that delta too or the amplified erase
            // window shifts up into scrollback. Terminals clamp cursor moves
            // at the bottom row, keeping this safe.
            //
            // 日本語
            // 「最下部へ戻る」プレフィックスの cursorDown はリフロー「前」の形状から計算されている。
            // 画面は (target - count) 行増えたので、カーソルもその差分だけ進めないと、増幅した消去範囲が
            // 上へずれてスクロールバックに食い込む。ターミナルはカーソル移動を最下行で頭打ちにするので
            // これは安全。
            const delta = target - count;
            const prefix = chunk
              .slice(0, match.index)
              .replace(
                CURSOR_DOWN_PATTERN,
                (_m, n: string) => `${ESC}${Number(n) + delta}B`,
              );
            debugLogger.debug('amplify', { original: count, target });
            chunk =
              prefix +
              ansiEscapes.eraseLines(target) +
              chunk.slice(match.index + match[0].length);
          }
        }
      } else if (chunk.includes(CLEAR_TERMINAL)) {
        // Overflow-path full reset (clearTerminal + full static history +
        // live frame as one write, with NO preceding log.clear()): the chunk
        // is not a frame, so drop the model until a clean erase-prefixed
        // write re-anchors it. Not gated on expectFrame — the reset write
        // arrives unarmed in the normal interactive state.
        //
        // 日本語
        // オーバーフロー経路での全リセット（clearTerminal＋全 Static 履歴＋ライブフレームを 1 回で書き、
        // 直前に log.clear() が無い）: この chunk はフレームではないので、クリーンな消去プレフィックス付き
        // の書き込みが再び基準を与えるまでモデルを捨てる。expectFrame では判定しない（リセットの書き込みは
        // 通常の対話状態では待ち状態でないまま届くため）。
        expectFrame = false;
        barePrintableCount = 0;
        model.content = '';
      } else if (expectFrame) {
        if (Date.now() >= handoffUntil) {
          // The commit's bare writes land in one synchronous render; a bare
          // write this late is a stray (notification bell, kitty APC image,
          // tmux DCS), not the handoff.
          // 確定時の素の書き込みは 1 回の同期描画内に届く。これほど遅い素の書き込みは引き継ぎではなく、
          // はぐれたもの（通知ベル、kitty の APC 画像、tmux の DCS）。
          expectFrame = false;
        } else if (stripAnsi(chunk).trim() !== '') {
          // Bare redraw (or static append preceding it): model each printable
          // bare write, last one wins; the second printable bare write of a
          // commit is the live frame and replaces the model even below
          // MIN_FRAME_LINES. Once the live frame is consumed, disarm so later
          // strays cannot clobber the model during idle.
          //
          // 日本語
          // 素の再描画（またはその前の Static 追記）: 表示可能な素の書き込みごとにモデルを作り、最後のものが
          // 勝つ。確定時の 2 つ目の表示可能な素の書き込みはライブフレームであり、MIN_FRAME_LINES 未満でも
          // モデルを置き換える。ライブフレームを消費したら待ち状態を解除し、アイドル中に後から来る
          // はぐれた書き込みがモデルを上書きできないようにする。
          barePrintableCount++;
          modelFrame(chunk, barePrintableCount > 1);
          if (barePrintableCount > 1) expectFrame = false;
        }
      }
    }
    return originalWrite.call(
      this,
      chunk as string | Uint8Array,
      encodingOrCallback as BufferEncoding,
      callback,
    );
  } as typeof stdout.write;
  stdout.write = reflowWrite;

  // 【補足】restore: 自分のパッチが最上位のときだけ write を戻し、resize リスナーを外す。
  // repaint: ビューポートを消し、記録時と幅が同じなら最後のフレームを再出力する（幅が違えば
  // 折り返しが変わるので消去だけ）。originalWrite を直接使い、自身の補正処理を通さない。
  return {
    restore: () => {
      if (stdout.write === reflowWrite) {
        stdout.write = originalWrite;
      }
      stdout.off('resize', onResize);
    },
    repaint: () => {
      const columns = stdout.columns ?? lastWidth;
      originalWrite.call(
        stdout,
        model.columns === columns && model.content
          ? CLEAR_VIEWPORT + model.content
          : CLEAR_VIEWPORT,
      );
    },
  };
}
