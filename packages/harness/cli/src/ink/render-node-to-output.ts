/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import { applyTextStyles } from './colorize.js';
import type { DOMElement } from './dom.js';
import getMaxWidth from './get-max-width.js';
import type { Rectangle } from './layout/geometry.js';
import { LayoutDisplay, LayoutEdge, type LayoutNode } from './layout/node.js';
import { nodeCache, pendingClears } from './node-cache.js';
import type Output from './output.js';
import renderBorder from './render-border.js';
import type { Screen } from './screen.js';
import {
  type StyledSegment,
  squashTextNodesToSegments,
} from './squash-text-nodes.js';
import type { Color } from './styles.js';
import { isXtermJs } from './terminal.js';
import { widestLine } from './widest-line.js';
import wrapText from './wrap-text.js';

// Matches detectXtermJsWheel() in ScrollKeybindingHandler.tsx — the curve
// and drain must agree on terminal detection. TERM_PROGRAM check is the sync
// fallback; isXtermJs() is the authoritative XTVERSION-probe result.
// ScrollKeybindingHandler.tsx の detectXtermJsWheel() と同じ判定を使う。
// スクロールの加速曲線と残りの移動量を消化する処理で、端末の識別をそろえる必要がある。
// TERM_PROGRAM は同期で使える代替判定で、XTVERSION への問い合わせが済めば isXtermJs() の結果を優先する。
function isXtermJsHost(): boolean {
  return process.env['TERM_PROGRAM'] === 'vscode' || isXtermJs();
}

// Per-frame scratch: set when any node's yoga position/size differs from
// its cached value, or a child was removed. Read by ink.tsx to decide
// whether the full-damage sledgehammer (PR #20120) is needed this frame.
// Applies on both alt-screen and main-screen. Steady-state frames
// (spinner tick, clock tick, text append into a fixed-height box) don't
// shift layout → narrow damage bounds → O(changed cells) diff instead of
// O(rows×cols).
// フレーム内の一時フラグ。
// Yoga が求めた位置・寸法がノードのキャッシュと異なる場合や、子が削除された場合に設定する。
// ink.tsx は代替画面とメイン画面の両方で、全面を比較する処理（PR #20120）が必要かどうかの判定に使う。
// スピナー、時計、固定高の枠へのテキスト追加などで配置が動かなければ、差分計算は画面の行数×列数に比例する処理から、変更したセル数に比例する処理になる。
let layoutShifted = false;

export function resetLayoutShifted(): void {
  layoutShifted = false;
}

export function didLayoutShift(): boolean {
  return layoutShifted;
}

// DECSTBM scroll optimization hint. When a ScrollBox's scrollTop changes
// between frames (and nothing else moved), log-update.ts can emit a
// hardware scroll (DECSTBM + SU/SD) instead of rewriting the whole
// viewport. top/bottom are 0-indexed inclusive screen rows; delta > 0 =
// content moved up (scrollTop increased, CSI n S).
// DECSTBM によるスクロール最適化用の情報。
// フレーム間で ScrollBox の scrollTop だけが変わった場合、log-update.ts は表示領域を書き直さず、端末のスクロール命令 DECSTBM と SU または SD を使える。
// top と bottom は 0 から数え、両端の行を含む。
// delta が正なら内容は上へ動き、scrollTop が増えたことを示す（CSI n S）。
export type ScrollHint = { top: number; bottom: number; delta: number };
let scrollHint: ScrollHint | null = null;

// Rects of position:absolute nodes from the PREVIOUS frame, used by
// ScrollBox's blit+shift third-pass repair (see usage site). Recorded at
// three paths — full-render nodeCache.set, node-level blit early-return,
// blitEscapingAbsoluteDescendants — so clean-overlay consecutive scrolls
// still have the rect.
// 前のフレームの絶対配置ノードの矩形。
// ScrollBox が転写して移動した後、3回目の描画で修復するために使う。
// 全面描画での nodeCache.set、ノードの転写後の早期 return、blitEscapingAbsoluteDescendants の3経路で記録し、変化のないオーバーレイを連続スクロールしても位置を参照できるようにする。
let absoluteRectsPrev: Rectangle[] = [];
let absoluteRectsCur: Rectangle[] = [];

export function resetScrollHint(): void {
  scrollHint = null;
  absoluteRectsPrev = absoluteRectsCur;
  absoluteRectsCur = [];
}

export function getScrollHint(): ScrollHint | null {
  return scrollHint;
}

// The ScrollBox DOM node (if any) with pendingScrollDelta left after this
// frame's drain. renderer.ts calls markDirty(it) post-render so the NEXT
// frame's root blit check fails and we descend to continue draining.
// Without this, after the scrollbox's dirty flag is cleared (line ~721),
// the next frame blits root and never reaches the scrollbox — drain stalls.
// このフレームで処理しきれない pendingScrollDelta がある ScrollBox の DOM ノード。
// 該当すれば renderer.ts が描画後に markDirty し、次のフレームでルート全体の転写を避け、子に降りて残りを処理する。
// これがないと ScrollBox の変更フラグを消した次のフレームはルートを転写するだけで、残りのスクロールが止まる。
let scrollDrainNode: DOMElement | null = null;

export function resetScrollDrainNode(): void {
  scrollDrainNode = null;
}

export function getScrollDrainNode(): DOMElement | null {
  return scrollDrainNode;
}

// At-bottom follow scroll event this frame. When streaming content
// triggers scrollTop = maxScroll, the ScrollBox records the delta +
// viewport bounds here. ink.tsx consumes it post-render to translate any active
// text selection by -delta so the highlight stays anchored to the TEXT
// (native terminal behavior — the selection walks up the screen as content
// scrolls, eventually clipping at the top). The frontFrame screen buffer
// still holds the old content at that point — captureScrolledRows reads
// from it before the front/back swap to preserve the text for copy.
// 末尾追従でこのフレームに発生したスクロール。
// ストリーミング中に scrollTop を maxScroll へ合わせたとき、ScrollBox が差分と表示範囲を記録する。
// ink.tsx は描画後、選択範囲を差分の反対方向へ動かして、端末の標準動作と同様に文字への強調を保つ。
// スクロールに伴って強調も上に移り、やがて上端で切れる。
// この時点で前面バッファにはまだ古い内容があるため、captureScrolledRows が前面と背面の交換前にコピー用のテキストを保存できる。
export type FollowScroll = {
  delta: number;
  viewportTop: number;
  viewportBottom: number;
};
let followScroll: FollowScroll | null = null;

export function consumeFollowScroll(): FollowScroll | null {
  const f = followScroll;
  followScroll = null;
  return f;
}

// ── Native terminal drain (iTerm2/Ghostty/etc. — proportional events) ──
// Minimum rows applied per frame. Above this, drain is proportional (~3/4
// of remaining) so big bursts catch up in log₄ frames while the tail
// decelerates smoothly. Hard cap is innerHeight-1 so DECSTBM hint fires.
// iTerm2 や Ghostty など、移動量に比例するイベントを送る端末で1フレームに適用する最小行数。
// これを超えると残りの約4分の3ずつ進め、大きな移動は4を底とする対数に比例するフレーム数で追いつき、終わりは滑らかに減速する。
// DECSTBM の情報を使えるよう上限を innerHeight−1 とする。
const SCROLL_MIN_PER_FRAME = 4;

// ── xterm.js (VS Code) smooth drain ──
// Low pending (≤5) drains ALL in one frame — slow wheel clicks should be
// instant (click → visible jump → done), not micro-stutter 1-row frames.
// Higher pending drains at a small fixed step so fast-scroll animation
// stays smooth (no big jumps). Pending >MAX snaps excess.
// VS Code の xterm.js 向けの滑らかなスクロール。
// 残りが5行以下なら1フレームですべて適用し、ゆっくりしたホイール操作を1行ずつ細かく刻まず、すぐに表示する。
// それより多ければ小さな固定幅ずつ進め、速い操作でも大きく飛ばさない。
// MAX を超えた分は即座に進める。
const SCROLL_INSTANT_THRESHOLD = 5; // ≤ this: drain all at once（この値以下なら一度にすべて処理する。）
const SCROLL_HIGH_PENDING = 12; // threshold for HIGH step （HIGH 段階のしきい値）
const SCROLL_STEP_MED = 2; // pending (INSTANT, HIGH): catch-up （保留中（INSTANT、HIGH）の処理に追いつく。）
const SCROLL_STEP_HIGH = 3; // pending ≥ HIGH: fast flick（残量が HIGH 以上なら速いフリックとして扱う。）
const SCROLL_MAX_PENDING = 30; // snap excess beyond this（この値を超えた分は即座に進める。）

// xterm.js adaptive drain. Returns rows applied; mutates pendingScrollDelta.
// xterm.js の残りスクロール量に応じた処理。
// 適用した行数を返し、pendingScrollDelta を書き換える。
function drainAdaptive(
  node: DOMElement,
  pending: number,
  innerHeight: number,
): number {
  const sign = pending > 0 ? 1 : -1;
  let abs = Math.abs(pending);
  let applied = 0;
  // Snap excess beyond animation window so big flicks don't coast.
  // 大きく弾いた後も長く惰性で流れないよう、アニメーションで扱う範囲を超えた分は即座に進める。
  if (abs > SCROLL_MAX_PENDING) {
    applied += sign * (abs - SCROLL_MAX_PENDING);
    abs = SCROLL_MAX_PENDING;
  }
  // ≤5: drain all (slow click = instant). Above: small fixed step.
  // 5行以下は一度で処理し、ゆっくりしたホイール操作を即時に反映する。
  // それより多ければ小さな一定幅で進める。
  const step =
    abs <= SCROLL_INSTANT_THRESHOLD
      ? abs
      : abs < SCROLL_HIGH_PENDING
        ? SCROLL_STEP_MED
        : SCROLL_STEP_HIGH;
  applied += sign * step;
  const rem = abs - step;
  // Cap total at innerHeight-1 so DECSTBM blit+shift fast path fires
  // (matches drainProportional). Excess stays in pendingScrollDelta.
  // drainProportional と同様、DECSTBM と転写・移動の高速処理を使えるよう合計を innerHeight−1 に制限し、超過分は pendingScrollDelta に残す。
  const cap = Math.max(1, innerHeight - 1);
  const totalAbs = Math.abs(applied);
  if (totalAbs > cap) {
    const excess = totalAbs - cap;
    node.pendingScrollDelta = sign * (rem + excess);
    return sign * cap;
  }
  node.pendingScrollDelta = rem > 0 ? sign * rem : undefined;
  return applied;
}

// Native proportional drain. step = max(MIN, floor(abs*3/4)), capped at
// innerHeight-1 so DECSTBM + blit+shift fast path fire.
// ネイティブ端末では残量の絶対値の4分の3を切り捨て、MIN との大きい方を1回の移動量とする。
// DECSTBM と転写・移動を使えるよう、上限は innerHeight−1。
function drainProportional(
  node: DOMElement,
  pending: number,
  innerHeight: number,
): number {
  const abs = Math.abs(pending);
  const cap = Math.max(1, innerHeight - 1);
  const step = Math.min(cap, Math.max(SCROLL_MIN_PER_FRAME, (abs * 3) >> 2));
  if (abs <= step) {
    node.pendingScrollDelta = undefined;
    return pending;
  }
  const applied = pending > 0 ? step : -step;
  node.pendingScrollDelta = pending - applied;
  return applied;
}

// OSC 8 hyperlink escape sequences. Empty params (;;) — ansi-tokenize only
// recognizes this exact prefix. The id= param (for grouping wrapped lines)
// is added at terminal-output time in termio/osc.ts link().
// OSC 8 のハイパーリンク用エスケープシーケンス。
// ansi-tokenize が認識するのはパラメーターが空のこの接頭辞だけ。
// 折り返した複数行をまとめる id= は、端末へ出力する際に termio/osc.ts の link() が付ける。
const OSC = '\u001B]';
const BEL = '\u0007';

function wrapWithOsc8Link(text: string, url: string): string {
  return `${OSC}8;;${url}${BEL}${text}${OSC}8;;${BEL}`;
}

/**
 * Build a mapping from each character position in the plain text to its segment index.
 * Returns an array where charToSegment[i] is the segment index for character i.
 */
// プレーンテキスト内の各文字位置と、その文字を含む断片の添字を対応付ける。
// 返す配列の charToSegment[i] は、i 番目の文字の断片を指す。
function buildCharToSegmentMap(segments: StyledSegment[]): number[] {
  const map: number[] = [];
  for (let i = 0; i < segments.length; i++) {
    const len = segments[i]!.text.length;
    for (let j = 0; j < len; j++) {
      map.push(i);
    }
  }
  return map;
}

/**
 * Apply styles to wrapped text by mapping each character back to its original segment.
 * This preserves per-segment styles even when text wraps across lines.
 *
 * @param trimEnabled - Whether whitespace trimming is enabled (wrap-trim mode).
 *   When true, whitespace that wrapping replaced by a line break is skipped in
 *   the original before continuing. `wrap` mode is expected to be lossless, but
 *   the wrap engine is pluggable (Bun, npm wrap-ansi, local fallback), so the
 *   per-line resync below also runs there as a safety net.
 */
// 折り返したテキストの各文字を元の断片に対応付けて、行をまたいでも断片ごとのスタイルを保つ。
// trimEnabled が true の wrap-trim では、折り返し時に改行へ置き換えた空白を元の文字列で飛ばす。
// wrap モードは文字を保持する想定だが、Bun、npm の wrap-ansi、ローカル実装など折り返し方式は交換可能なので、念のためこのモードでも行ごとに位置を合わせる。
function applyStylesToWrappedText(
  wrappedPlain: string,
  segments: StyledSegment[],
  charToSegment: number[],
  originalPlain: string,
  trimEnabled: boolean = false,
): string {
  const lines = wrappedPlain.split('\n');
  const resultLines: string[] = [];

  let charIndex = 0;
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx]!;

    // Skip whitespace in the original that wrapping consumed at this line
    // break. Only skip if the original has whitespace but the output line
    // doesn't start with whitespace (meaning it was dropped). If both have
    // whitespace, it was preserved and we shouldn't skip.
    //
    // wrap-trim drops it by design. `wrap` is supposed to keep it, but a wrap
    // implementation that swallows it would otherwise shift the whole
    // continuation line by one character: every character would be attributed
    // to the previous segment, so colors and OSC 8 hyperlinks start one column
    // late (a wrapped link rendered `ttps://…` as its clickable text).
    // この改行を入れる際に取り除かれた元の空白を飛ばす。
    // 元の位置が空白でも、出力行の先頭も空白なら保持されたので飛ばさない。
    // wrap-trim は仕様上空白を取り除く。
    // wrap は保持するはずだが、実装が空白を取り除いた場合に補正しないと、続きの行の対応が1文字ずれる。
    // 各文字に一つ前の断片のスタイルが乗り、色や OSC 8 のリンクの開始が1列遅れる。
    // 折り返したリンクでクリック対象から先頭の h が抜けた例がある。
    if (line.length > 0) {
      const lineStartsWithWhitespace = /\s/.test(line[0]!);
      const originalHasWhitespace =
        charIndex < originalPlain.length &&
        /\s/.test(originalPlain[charIndex]!);

      // Only skip if original has whitespace but line doesn't
      // 元に空白があり、出力行の先頭にはない場合だけ飛ばす。
      if (originalHasWhitespace && !lineStartsWithWhitespace) {
        while (
          charIndex < originalPlain.length &&
          /\s/.test(originalPlain[charIndex]!)
        ) {
          charIndex++;
        }
      }
    }

    let styledLine = '';
    let runStart = 0;
    let runSegmentIndex = charToSegment[charIndex] ?? 0;

    for (let i = 0; i < line.length; i++) {
      const currentSegmentIndex = charToSegment[charIndex] ?? runSegmentIndex;

      if (currentSegmentIndex !== runSegmentIndex) {
        // Flush the current run
        // 現在の連続区間を出力する。
        const runText = line.slice(runStart, i);
        const segment = segments[runSegmentIndex];
        if (segment) {
          let styled = applyTextStyles(runText, segment.styles);
          if (segment.hyperlink) {
            styled = wrapWithOsc8Link(styled, segment.hyperlink);
          }
          styledLine += styled;
        } else {
          styledLine += runText;
        }
        runStart = i;
        runSegmentIndex = currentSegmentIndex;
      }

      charIndex++;
    }

    // Flush the final run
    // 最後の連続区間を出力する。
    const runText = line.slice(runStart);
    const segment = segments[runSegmentIndex];
    if (segment) {
      let styled = applyTextStyles(runText, segment.styles);
      if (segment.hyperlink) {
        styled = wrapWithOsc8Link(styled, segment.hyperlink);
      }
      styledLine += styled;
    } else {
      styledLine += runText;
    }

    resultLines.push(styledLine);

    // Skip newline character in original that corresponds to this line break.
    // This is needed when the original text contains actual newlines (not just
    // wrapping-inserted newlines). Without this, charIndex gets out of sync
    // because the newline is in originalPlain/charToSegment but not in the
    // split lines.
    // この改行に対応する改行文字が元の文章にある場合は飛ばす。
    // 折り返しによる改行だけでなく元からの改行があると、originalPlain と charToSegment に含まれる改行が分割後の各行にはないため、飛ばさないと charIndex がずれる。
    if (charIndex < originalPlain.length && originalPlain[charIndex] === '\n') {
      charIndex++;
    }

    // In trim mode, skip whitespace that was replaced by newline when wrapping.
    // We skip whitespace in the original until we reach a character that matches
    // the first character of the next line. This handles cases like:
    // - "AB   \tD" wrapped to "AB\n\tD" - skip spaces until we hit the tab
    // In non-trim mode, whitespace is preserved so no skipping is needed.
    // 空白を切るモードでは、折り返しが改行に置き換えた空白を元の文字列で飛ばし、次行の先頭文字と一致する地点で止める。
    // たとえば複数の空白とタブで隔てた文字列が、改行とタブでつながる形になった場合はタブの手前まで飛ばす。
    // 空白を残すモードでは飛ばす必要がない。
    if (trimEnabled && lineIdx < lines.length - 1) {
      const nextLine = lines[lineIdx + 1]!;
      const nextLineFirstChar = nextLine.length > 0 ? nextLine[0] : null;

      // Skip whitespace until we hit a char that matches the next line's first char
      // 次の行の先頭文字と一致するまで空白を飛ばす。
      while (
        charIndex < originalPlain.length &&
        /\s/.test(originalPlain[charIndex]!)
      ) {
        // Stop if we found the character that starts the next line
        // 次の行の先頭に当たる文字が見つかったら止める。
        if (
          nextLineFirstChar !== null &&
          originalPlain[charIndex] === nextLineFirstChar
        ) {
          break;
        }
        charIndex++;
      }
    }
  }

  return resultLines.join('\n');
}

/**
 * Wrap text and record which output lines are soft-wrap continuations
 * (i.e. the `\n` before them was inserted by word-wrap, not in the
 * source). wrapAnsi already processes each input line independently, so
 * wrapping per-input-line here gives identical output to a single
 * whole-string wrap while letting us mark per-piece provenance.
 * Truncate modes never add newlines (cli-truncate is whole-string) so
 * they fall through with softWrap undefined — no tracking, no behavior
 * change from the pre-softWrap path.
 */
// 折り返しで作った継続行を記録しながらテキストを折り返す。
// 継続行の直前の改行は元の文にはなく、自動折り返しが挿入したもの。
// wrapAnsi はもともと入力の行ごとに処理するので、ここで各入力行を別々に渡しても全体を一度に折り返す場合と出力は同じで、出力の各部分がどの行からできたかを記録できる。
// 切り詰めモードの cli-truncate は文字列全体を扱い改行を追加しないため、softWrap は未定義のままにし、追跡導入前の動作を保つ。
function wrapWithSoftWrap(
  plainText: string,
  maxWidth: number,
  textWrap: Parameters<typeof wrapText>[2],
): { wrapped: string; softWrap: boolean[] | undefined } {
  if (textWrap !== 'wrap' && textWrap !== 'wrap-trim') {
    return {
      wrapped: wrapText(plainText, maxWidth, textWrap),
      softWrap: undefined,
    };
  }
  const origLines = plainText.split('\n');
  const outLines: string[] = [];
  const softWrap: boolean[] = [];
  for (const orig of origLines) {
    const pieces = wrapText(orig, maxWidth, textWrap).split('\n');
    for (let i = 0; i < pieces.length; i++) {
      outLines.push(pieces[i]!);
      softWrap.push(i > 0);
    }
  }
  return { wrapped: outLines.join('\n'), softWrap };
}

// If parent container is `<Box>`, text nodes will be treated as separate nodes in
// the tree and will have their own coordinates in the layout.
// To ensure text nodes are aligned correctly, take X and Y of the first text node
// and use it as offset for the rest of the nodes
// Only first node is taken into account, because other text nodes can't have margin or padding,
// so their coordinates will be relative to the first node anyway
// 親が Box なら、各テキストノードはツリー上で独立し、それぞれレイアウト座標を持つ。
// 先頭のテキストノードの X と Y を残りのオフセットとして使い、正しい位置にそろえる。
// ほかのテキストノードはマージンやパディングを持てず、どのみち先頭ノードからの相対座標になるため、最初のノードだけ調べればよい。
function applyPaddingToText(
  node: DOMElement,
  text: string,
  softWrap?: boolean[],
): string {
  const yogaNode = node.childNodes[0]?.yogaNode;

  if (yogaNode) {
    const offsetX = yogaNode.getComputedLeft();
    const offsetY = yogaNode.getComputedTop();
    text = '\n'.repeat(offsetY) + text.replace(/^/gm, ' '.repeat(offsetX));
    if (softWrap && offsetY > 0) {
      // Prepend `false` for each padding line so indices stay aligned
      // with text.split('\n'). Mutate in place — caller owns the array.
      // text を改行で分割した結果と添字がそろうよう、余白用の行ごとに false を先頭に加える。
      // 配列は呼び出し側の所有なので、その場で更新する。
      softWrap.unshift(...Array<boolean>(offsetY).fill(false));
    }
  }

  return text;
}

// After nodes are laid out, render each to output object, which later gets rendered to terminal
// 各ノードのレイアウトを決めた後、まず出力オブジェクトに描画し、後から端末に表示する。
function renderNodeToOutput(
  node: DOMElement,
  output: Output,
  {
    offsetX = 0,
    offsetY = 0,
    prevScreen,
    skipSelfBlit = false,
    inheritedBackgroundColor,
  }: {
    offsetX?: number;
    offsetY?: number;
    prevScreen: Screen | undefined;
    // Force this node to descend instead of blitting its own rect, while
    // still passing prevScreen to children. Used for non-opaque absolute
    // overlays over a dirty clipped region: the overlay's full rect has
    // transparent gaps (stale underlying content in prevScreen), but its
    // opaque descendants' narrower rects are safe to blit.
    // このノード自身の矩形を転写せず子に降り、子には prevScreen を引き続き渡す。
    // 変更されたクリップ領域の上に不透明でない絶対配置のオーバーレイがある場合に使う。
    // オーバーレイ全体には透明な隙間があり、prevScreen でその下に見える内容は古いが、不透明な子孫の小さな矩形なら安全に転写できる。
    skipSelfBlit?: boolean;
    inheritedBackgroundColor?: Color;
  },
): void {
  const { yogaNode } = node;

  if (yogaNode) {
    if (yogaNode.getDisplay() === LayoutDisplay.None) {
      // Clear old position if node was visible before becoming hidden
      // 非表示になる前に見えていたノードは、元の位置を消去する。
      if (node.dirty) {
        const cached = nodeCache.get(node);
        if (cached) {
          output.clear({
            x: Math.floor(cached.x),
            y: Math.floor(cached.y),
            width: Math.floor(cached.width),
            height: Math.floor(cached.height),
          });
          // Drop descendants' cache too — hideInstance's markDirty walks UP
          // only, so descendants' .dirty stays false. Their nodeCache entries
          // survive with pre-hide rects. On unhide, if position didn't shift,
          // the blit check at line ~432 passes and copies EMPTY cells from
          // prevScreen (cleared here) → content vanishes.
          // 子孫のキャッシュも捨てる。
          // hideInstance の markDirty は親方向にしかたどらず、子孫の dirty は false のまま、非表示前の矩形が nodeCache に残る。
          // 位置を変えず再表示すると転写可能と判定され、ここで消去済みの prevScreen の空セルをコピーして内容が消えてしまう。
          dropSubtreeCache(node);
          layoutShifted = true;
        }
      }
      return;
    }

    // Left and top positions in Yoga are relative to their parent node
    // Yoga の左位置と上位置は親ノードからの相対座標。
    const x = offsetX + yogaNode.getComputedLeft();
    const yogaTop = yogaNode.getComputedTop();
    let y = offsetY + yogaTop;
    const width = yogaNode.getComputedWidth();
    const height = yogaNode.getComputedHeight();

    // Yoga can produce non-finite dimensions (Infinity/NaN) during certain
    // layout configurations (e.g. unconstrained cross-axis in column flex).
    // Skip rendering this node entirely — it will be painted correctly on
    // the next layout pass once constraints propagate.
    // 制約のない交差軸を持つ縦方向の flex などでは、Yoga の寸法が Infinity や NaN になる場合がある。
    // このノードの描画を一度見送り、制約が伝わった次のレイアウト計算後に描く。
    if (!Number.isFinite(width) || !Number.isFinite(height)) {
      return;
    }

    // Absolute-positioned overlays (e.g. autocomplete menus with bottom='100%')
    // can compute negative screen y when they extend above the viewport. Without
    // clamping, setCellAt drops cells at y<0, clipping the TOP of the content
    // (best matches in an autocomplete). By clamping to 0, we shift the element
    // down so the top rows are visible and the bottom overflows below — the
    // opaque prop ensures it paints over whatever is underneath.
    // 上端からはみ出す絶対配置のオーバーレイ、たとえば bottom が 100% の補完メニューは、画面の y 座標が負になりうる。
    // 補正しないと setCellAt が y<0 のセルを捨て、補完の最上位候補など上側の内容が切れる。
    // 0 に収めて要素を下へ動かし、上を表示して下にはみ出させる。
    // opaque 指定により、下の内容の上に描ける。
    if (y < 0 && node.style.position === 'absolute') {
      y = 0;
    }

    // Check if we can skip this subtree (clean node with unchanged layout).
    // Blit cells from previous screen instead of re-rendering.
    // 配置に変更がなく描画内容も変わらないノードであれば、部分木の再描画を省き、前の画面のセルを転写する。
    const cached = nodeCache.get(node);
    if (
      !node.dirty &&
      !skipSelfBlit &&
      node.pendingScrollDelta === undefined &&
      cached &&
      cached.x === x &&
      cached.y === y &&
      cached.width === width &&
      cached.height === height &&
      prevScreen
    ) {
      const fx = Math.floor(x);
      const fy = Math.floor(y);
      const fw = Math.floor(width);
      const fh = Math.floor(height);
      output.blit(prevScreen, fx, fy, fw, fh);
      if (node.style.position === 'absolute') {
        absoluteRectsCur.push(cached);
      }
      // Absolute descendants can paint outside this node's layout bounds
      // (e.g. a slash menu with position='absolute' bottom='100%' floats
      // above). If a dirty clipped sibling re-rendered and overwrote those
      // cells, the blit above only restored this node's own rect — the
      // absolute descendants' cells are lost. Re-blit them from prevScreen
      // so the overlays survive.
      // 絶対配置の子孫は親の範囲外にも描画できる。
      // たとえば bottom が 100% のスラッシュメニューは親の上に浮く。
      // クリップされた兄弟が再描画してそのセルを上書きした場合、親の転写だけでは絶対配置部分が失われる。
      // オーバーレイを保つため、その部分も prevScreen から転写し直す。
      blitEscapingAbsoluteDescendants(node, output, prevScreen, fx, fy, fw, fh);
      return;
    }

    // Clear stale content from the old position when re-rendering.
    // Dirty: content changed. Moved: position/size changed (e.g., sibling
    // above changed height), old cells still on the terminal.
    // 再描画時には古い位置に残る内容を消す。
    // dirty なら内容が変わっており、移動やサイズ変更があれば、上の兄弟の高さが変わった場合などに古いセルが端末上に残っている。
    const positionChanged =
      cached !== undefined &&
      (cached.x !== x ||
        cached.y !== y ||
        cached.width !== width ||
        cached.height !== height);
    if (positionChanged) {
      layoutShifted = true;
    }
    if (cached && (node.dirty || positionChanged)) {
      output.clear(
        {
          x: Math.floor(cached.x),
          y: Math.floor(cached.y),
          width: Math.floor(cached.width),
          height: Math.floor(cached.height),
        },
        node.style.position === 'absolute',
      );
    }

    // Read before deleting — hasRemovedChild disables prevScreen blitting
    // for siblings to prevent stale overflow content from being restored.
    // 削除前に読む。
    // hasRemovedChild があると古いはみ出しを戻さないよう、兄弟の prevScreen からの転写を止める。
    const clears = pendingClears.get(node);
    const hasRemovedChild = clears !== undefined;
    if (hasRemovedChild) {
      layoutShifted = true;
      for (const rect of clears) {
        output.clear({
          x: Math.floor(rect.x),
          y: Math.floor(rect.y),
          width: Math.floor(rect.width),
          height: Math.floor(rect.height),
        });
      }
      pendingClears.delete(node);
    }

    // Yoga squeezed this node to zero height (overflow in a height-constrained
    // parent) AND a sibling lands at the same y. Skip rendering — both would
    // write to the same row; if the sibling's content is shorter, this node's
    // tail chars ghost (e.g. "false" + "true" = "truee"). The clear above
    // already handled the visible→squeezed transition.
    //
    // The sibling-overlap check is load-bearing: Yoga's pixel-grid rounding
    // can give a box h=0 while still leaving a row for it (next sibling at
    // y+1, not y). HelpV2's third shortcuts column hits this — skipping
    // unconditionally drops "ctrl + z to suspend" from /help output.
    // 高さに制限のある親内で Yoga により高さが 0 になり、かつ兄弟が同じ y に来る場合は描画を飛ばす。
    // 両方描くと同じ行に書き込み、後の内容が短ければ false と true が truee のように混ざる。
    // 見えていたノードが縮んだときの消去は上で行っている。
    // 高さ 0 だけでは判定できない。
    // Yoga のピクセル格子への丸めで、高さは 0 でも次の兄弟が y+1 に置かれて1行使える場合がある。
    // HelpV2 のショートカットの3列目が該当し、無条件に省くと /help から Ctrl+Z による一時停止の案内が消える。
    if (height === 0 && siblingSharesY(node, yogaNode)) {
      nodeCache.set(node, { x, y, width, height, top: yogaTop });
      node.dirty = false;
      return;
    }

    if (node.nodeName === 'ink-raw-ansi') {
      // Pre-rendered ANSI content. The producer already wrapped to width and
      // emitted terminal-ready escape codes. Skip squash, measure, wrap, and
      // style re-application — output.write() parses ANSI directly into cells.
      // すでに ANSI 形式で描画された内容。
      // 作成側が幅に合わせて折り返し、端末用のエスケープコードを出しているので、テキストの結合、計測、折り返し、スタイルの再適用を省き、output.write() で ANSI を直接セルに変換する。
      const text = node.attributes['rawText'] as string;
      if (text) {
        output.write(x, y, text);
      }
    } else if (node.nodeName === 'ink-text') {
      const segments = squashTextNodesToSegments(
        node,
        inheritedBackgroundColor
          ? { backgroundColor: inheritedBackgroundColor }
          : undefined,
      );

      // First, get plain text to check if wrapping is needed
      // 折り返しが必要かを調べるため、まずプレーンテキストを取得する。
      const plainText = segments.map((s) => s.text).join('');

      if (plainText.length > 0) {
        // Upstream Ink uses getMaxWidth(yogaNode) unclamped here. That
        // width comes from Yoga's AtMost pass and can exceed the actual
        // screen space (see getMaxWidth docstring). Yoga's height for this
        // node already reflects the constrained Exactly pass, so clamping
        // the wrap width here keeps line count consistent with layout.
        // Without this, characters past the screen edge are dropped by
        // setCellAt's bounds check.
        // 元の Ink はここで getMaxWidth(yogaNode) の値をそのまま使うが、これは Yoga の AtMost 計算で得た幅で実際の画面領域を超えることがある（getMaxWidth の説明を参照）。
        // ノードの高さには制約付きの Exactly 計算がすでに反映されているので、折り返し幅も制限して行数をレイアウトに合わせる。
        // そうしないと画面端より先の文字は setCellAt の範囲検査で捨てられる。
        const maxWidth = Math.max(
          1,
          Math.min(getMaxWidth(yogaNode), output.width - x),
        );
        const textWrap = node.style.textWrap ?? 'wrap';

        // Check if wrapping is needed
        // 折り返しが必要か調べる。
        const needsWrapping = widestLine(plainText) > maxWidth;

        let text: string;
        let softWrap: boolean[] | undefined;
        if (needsWrapping && segments.length === 1) {
          // Single segment: wrap plain text first, then apply styles to each line
          // 断片が1つなら、先にプレーンテキストを折り返し、各行にスタイルを適用する。
          const segment = segments[0]!;
          const w = wrapWithSoftWrap(plainText, maxWidth, textWrap);
          softWrap = w.softWrap;
          text = w.wrapped
            .split('\n')
            .map((line) => {
              let styled = applyTextStyles(line, segment.styles);
              // Apply OSC 8 hyperlink per-line so each line is independently
              // clickable. output.ts splits on newlines and tokenizes each
              // line separately, so a single wrapper around the whole block
              // would only apply the hyperlink to the first line.
              // OSC 8 のリンクは各行に付け、どの行も単独でクリックできるようにする。
              // output.ts は改行で分割して行ごとにトークンを解析するので、ブロック全体を一度だけ囲むと最初の行にしかリンクが適用されない。
              if (segment.hyperlink) {
                styled = wrapWithOsc8Link(styled, segment.hyperlink);
              }
              return styled;
            })
            .join('\n');
        } else if (needsWrapping) {
          // Multiple segments with wrapping: wrap plain text first, then re-apply
          // each segment's styles based on character positions. This preserves
          // per-segment styles even when text wraps across lines.
          // 複数の断片をまたぐ場合は、まずプレーンテキストを折り返してから各文字の位置に基づいて断片のスタイルを戻し、複数行にわたる場合も個別のスタイルを保つ。
          const w = wrapWithSoftWrap(plainText, maxWidth, textWrap);
          softWrap = w.softWrap;
          const charToSegment = buildCharToSegmentMap(segments);
          text = applyStylesToWrappedText(
            w.wrapped,
            segments,
            charToSegment,
            plainText,
            textWrap === 'wrap-trim',
          );
          // Hyperlinks are handled per-run in applyStylesToWrappedText via
          // wrapWithOsc8Link, similar to how styles are applied per-run.
          // スタイルと同じく、リンクも applyStylesToWrappedText が連続区間ごとに wrapWithOsc8Link で付ける。
        } else {
          // No wrapping needed: apply styles directly
          // 折り返しが不要ならスタイルを直接適用する。
          text = segments
            .map((segment) => {
              let styledText = applyTextStyles(segment.text, segment.styles);
              if (segment.hyperlink) {
                styledText = wrapWithOsc8Link(styledText, segment.hyperlink);
              }
              return styledText;
            })
            .join('');
        }

        text = applyPaddingToText(node, text, softWrap);

        output.write(x, y, text, softWrap);
      }
    } else if (node.nodeName === 'ink-box') {
      const boxBackgroundColor =
        node.style.backgroundColor ?? inheritedBackgroundColor;

      // Mark this box's region as non-selectable (fullscreen text
      // selection). noSelect ops are applied AFTER blits/writes in
      // output.get(), so this wins regardless of what's rendered into
      // the region — including blits from prevScreen when the box is
      // clean (the op is emitted on both the dirty-render path here
      // AND on the blit fast-path at line ~235 since blitRegion copies
      // the noSelect bitmap alongside cells).
      //
      // 'from-left-edge' extends the exclusion from col 0 so any
      // upstream indentation (tool prefix, tree lines) is covered too
      // — a multi-row drag over a diff gutter shouldn't pick up the
      // `  ⎿  ` prefix on row 0 or the blank cells under it on row 1+.
      // 全画面でのテキスト選択から、このボックスの領域を除く。
      // noSelect の操作は output.get() で転写と書き込みの後に適用するため、何を描いても選択不可の指定が優先される。
      // blitRegion はセルと一緒に noSelect ビットマップも転写するため、この印付けはここでの再描画と、変更がないときの高速転写の両方で出す。
      // from-left-edge なら列 0 から除外し、ツールの接頭辞やツリー線など親側の字下げも含める。
      // これで差分の余白を複数行選択しても、先頭行の印やその真下の空白までコピーされない。
      if (node.style.noSelect) {
        const boxX = Math.floor(x);
        const fromEdge = node.style.noSelect === 'from-left-edge';
        output.noSelect({
          x: fromEdge ? 0 : boxX,
          y: Math.floor(y),
          width: fromEdge ? boxX + Math.floor(width) : Math.floor(width),
          height: Math.floor(height),
        });
      }

      const overflowX = node.style.overflowX ?? node.style.overflow;
      const overflowY = node.style.overflowY ?? node.style.overflow;
      const clipHorizontally = overflowX === 'hidden' || overflowX === 'scroll';
      const clipVertically = overflowY === 'hidden' || overflowY === 'scroll';
      const isScrollY = overflowY === 'scroll';

      const needsClip = clipHorizontally || clipVertically;
      let y1: number | undefined;
      let y2: number | undefined;
      if (needsClip) {
        const x1 = clipHorizontally
          ? x + yogaNode.getComputedBorder(LayoutEdge.Left)
          : undefined;

        const x2 = clipHorizontally
          ? x +
            yogaNode.getComputedWidth() -
            yogaNode.getComputedBorder(LayoutEdge.Right)
          : undefined;

        y1 = clipVertically
          ? y + yogaNode.getComputedBorder(LayoutEdge.Top)
          : undefined;

        y2 = clipVertically
          ? y +
            yogaNode.getComputedHeight() -
            yogaNode.getComputedBorder(LayoutEdge.Bottom)
          : undefined;

        output.clip({ x1, x2, y1, y2 });
      }

      if (isScrollY) {
        // Scroll containers follow the ScrollBox component structure:
        // a single content-wrapper child with flexShrink:0 (doesn't shrink
        // to fit), whose children are the scrollable items. scrollHeight
        // comes from the wrapper's intrinsic Yoga height. The wrapper is
        // rendered with its Y translated by -scrollTop; its children are
        // culled against the visible window.
        // スクロールコンテナーの構造は ScrollBox に合わせる。
        // 縮まない flexShrink:0 の内容ラッパーを子に1つ持ち、その子がスクロール対象の項目。
        // scrollHeight は Yoga が求めたラッパー固有の高さを使う。
        // ラッパーの Y を −scrollTop だけ移して描き、見える範囲の外にある子は省く。
        const padTop = yogaNode.getComputedPadding(LayoutEdge.Top);
        const innerHeight = Math.max(
          0,
          (y2 ?? y + height) -
            (y1 ?? y) -
            padTop -
            yogaNode.getComputedPadding(LayoutEdge.Bottom),
        );

        const content = node.childNodes.find(
          (c) => (c as DOMElement).yogaNode,
        ) as DOMElement | undefined;
        const contentYoga = content?.yogaNode;
        // scrollHeight is the intrinsic height of the content wrapper.
        // Do NOT add getComputedTop() — that's the wrapper's offset
        // within the viewport (equal to the scroll container's
        // paddingTop), and innerHeight already subtracts padding, so
        // including it double-counts padding and inflates maxScroll.
        // scrollHeight には内容ラッパー自体の高さを使い、getComputedTop() は足さない。
        // 後者は表示領域内でのラッパーのオフセットで、コンテナーの paddingTop と同じ。
        // innerHeight はすでに余白を差し引いているので、これも足すと二重に数えて maxScroll が大きくなる。
        const scrollHeight = contentYoga?.getComputedHeight() ?? 0;
        // Capture previous scroll bounds BEFORE overwriting — the at-bottom
        // follow check compares against last frame's max.
        // 末尾追従の判定は前フレームの最大値との比較を使うので、上書き前に以前のスクロール範囲を記録する。
        const prevScrollHeight = node.scrollHeight ?? scrollHeight;
        const prevInnerHeight = node.scrollViewportHeight ?? innerHeight;
        node.scrollHeight = scrollHeight;
        node.scrollViewportHeight = innerHeight;
        // Absolute screen-buffer row where the scrollable area (inside
        // padding) begins. Exposed via ScrollBoxHandle.getViewportTop() so
        // drag-to-scroll can detect when the drag leaves the scroll viewport.
        // 余白の内側でスクロール領域が始まる、画面バッファ上の絶対行。
        // ScrollBoxHandle.getViewportTop() で公開し、ドラッグでのスクロール中にポインターが表示範囲を出たことを検出できるようにする。
        node.scrollViewportTop = (y1 ?? y) + padTop;

        const maxScroll = Math.max(0, scrollHeight - innerHeight);
        // scrollAnchor: scroll so the anchored element's top is at the
        // viewport top (plus offset). Yoga is FRESH — same calculateLayout
        // pass that just produced scrollHeight. Deterministic alternative
        // to scrollTo(N) which bakes a number that's stale by the throttled
        // render; the element ref defers the read to now. One-shot snap.
        // A prior eased-seek version (proportional drain over ~5 frames)
        // moved scrollTop without firing React's notify → parent's quantized
        // store snapshot never updated → StickyTracker got stale range props
        // → firstVisible wrong. Also: SCROLL_MIN_PER_FRAME=4 with snap-at-1
        // ping-ponged forever at delta=2. Smooth needs drain-end notify
        // plumbing; shipping instant first. stickyScroll overrides.
        // scrollAnchor は指定要素の上端が表示領域の上端にオフセットを加えた位置に来るよう、一度で移動する。
        // 要素の ref を使うと、事前に決めた数値を scrollTo(N) に渡す場合と違い、描画時に scrollHeight と同じ最新の Yoga 計算を読める。
        // 以前の約5フレームで徐々に近づく方式では、scrollTop が変わっても React に通知されず、親のストアの段階化したスナップショットが更新されず、StickyTracker の範囲と firstVisible がずれた。
        // SCROLL_MIN_PER_FRAME が4で残り1のときに吸着する方式も、差が2だと往復し続けた。
        // 滑らかな移動には残量を消化した時点の通知が必要なので、まず即時移動を使う。
        // stickyScroll が優先される。
        if (node.scrollAnchor) {
          const anchorTop = node.scrollAnchor.el.yogaNode?.getComputedTop();
          if (anchorTop != null) {
            node.scrollTop = anchorTop + node.scrollAnchor.offset;
            node.pendingScrollDelta = undefined;
          }
          node.scrollAnchor = undefined;
        }
        // At-bottom follow. Positional: if scrollTop was at (or past) the
        // previous max, pin to the new max. Scroll away → stop following;
        // scroll back (or scrollToBottom/sticky attr) → resume. The sticky
        // flag is OR'd in for cold start (scrollTop=0 before first layout)
        // and scrollToBottom-from-far-away (flag set before scrollTop moves)
        // — the imperative field takes precedence over the attribute so
        // scrollTo/scrollBy can break stickiness. pendingDelta<0 guard:
        // don't cancel an in-flight scroll-up when content races in.
        // Capture scrollTop before follow so ink.tsx can translate any
        // active text selection by the same delta (native terminal behavior:
        // view keeps scrolling, highlight walks up with the text).
        // 位置に基づいて末尾に追従する。
        // 前の最大値以上に scrollTop があれば新しい最大値へ合わせ、離れると追従を停止し、戻すか scrollToBottom または sticky 属性を使えば再開する。
        // 初回レイアウト前や、遠くから scrollToBottom を指定して位置の更新前にフラグだけ立つ場合に備え、sticky フラグでも判定する。
        // scrollTo や scrollBy で解除できるよう、命令的な設定値を属性より優先する。
        // pendingDelta が負なら新しい内容が届いても上方向への移動を取り消さない。
        // ink.tsx が選択範囲を文字と同じ量だけ上にずらし、端末の標準動作に合わせられるよう、追従前の scrollTop を記録する。
        const scrollTopBeforeFollow = node.scrollTop ?? 0;
        const sticky =
          node.stickyScroll ?? Boolean(node.attributes['stickyScroll']);
        const prevMaxScroll = Math.max(0, prevScrollHeight - prevInnerHeight);
        // Positional check only valid when content grew — virtualization can
        // transiently SHRINK scrollHeight (tail unmount + stale heightCache
        // spacer) making scrollTop >= prevMaxScroll true by artifact, not
        // because the user was at bottom.
        // 位置を使った判定は内容が増えた場合だけ有効。
        // 仮想化により末尾がアンマウントされ、高さキャッシュのスペーサーが古いと、一時的に scrollHeight が縮んで scrollTop が以前の最大値以上になる。
        // これはユーザーが末尾にいたことを示さない。
        const grew = scrollHeight >= prevScrollHeight;
        const atBottom =
          sticky || (grew && scrollTopBeforeFollow >= prevMaxScroll);
        if (atBottom && (node.pendingScrollDelta ?? 0) >= 0) {
          node.scrollTop = maxScroll;
          node.pendingScrollDelta = undefined;
          // Sync flag so useVirtualScroll's isSticky() agrees with positional
          // state — sticky-broken-but-at-bottom (wheel tremor, click-select
          // at max) otherwise leaves useVirtualScroll's clamp holding the
          // viewport short of new streaming content. scrollTo/scrollBy set
          // false; this restores true, same as scrollToBottom() would.
          // Only restore when (a) positionally at bottom and (b) the flag
          // was explicitly broken (===false) by scrollTo/scrollBy. When
          // undefined (never set by user action) leave it alone — setting it
          // would make the sticky flag sticky-by-default and lock out
          // direct scrollTop writes (e.g. the alt-screen-perf test).
          // useVirtualScroll の isSticky() と現在位置が一致するようフラグを同期する。
          // ホイールの微動や末尾でのクリック選択で追従だけが解除されていると、表示範囲の制約が新しいストリーミング内容の手前に残る。
          // scrollTo と scrollBy が明示的に false にした場合に限り、実際に末尾にいるなら scrollToBottom() と同様に true に戻す。
          // ユーザー操作で何も設定されていない undefined のときは変更しない。
          // そこで true にすると、代替画面の性能テストなどで scrollTop を直接設定できなくなる。
          if (
            node.stickyScroll === false &&
            scrollTopBeforeFollow >= prevMaxScroll
          ) {
            node.stickyScroll = true;
          }
        }
        const followDelta = (node.scrollTop ?? 0) - scrollTopBeforeFollow;
        if (followDelta > 0) {
          const vpTop = node.scrollViewportTop ?? 0;
          followScroll = {
            delta: followDelta,
            viewportTop: vpTop,
            viewportBottom: vpTop + innerHeight - 1,
          };
        }
        // Drain pendingScrollDelta. Native terminals (proportional burst
        // events) use proportional drain; xterm.js (VS Code, sparse events +
        // app-side accel curve) uses adaptive small-step drain. isXtermJs()
        // depends on the async XTVERSION probe, but by the time this runs
        // (pendingScrollDelta is only set by wheel events, >>50ms after
        // startup) the probe has resolved — same timing guarantee the
        // wheel-accel curve relies on.
        // 残っている pendingScrollDelta を処理する。
        // 移動量に比例したイベントをまとめて送るネイティブ端末では残量に比例して進める。
        // イベントがまばらでアプリが加速を補う VS Code の xterm.js では状況に応じた小さな幅で進める。
        // isXtermJs() は非同期の XTVERSION 問い合わせに依存するが、pendingScrollDelta をセットするホイールイベントは起動後50ミリ秒を十分に過ぎて届くため、この時点では判定済み。
        // ホイールの加速曲線も同じ前提を使う。
        let cur = node.scrollTop ?? 0;
        const pending = node.pendingScrollDelta;
        const cMin = node.scrollClampMin;
        const cMax = node.scrollClampMax;
        const haveClamp = cMin !== undefined && cMax !== undefined;
        if (pending !== undefined && pending !== 0) {
          // Drain continues even past the clamp — the render-clamp below
          // holds the VISUAL at the mounted edge regardless. Hard-stopping
          // here caused stop-start jutter: drain hits edge → pause → React
          // commits → clamp widens → drain resumes → edge again. Letting
          // scrollTop advance smoothly while the clamp lags gives continuous
          // visual scroll at React's commit rate (the clamp catches up each
          // commit). But THROTTLE the drain when already past the clamp so
          // scrollTop doesn't race 5000 rows ahead of the mounted range
          // (slide-cap would then take 200 commits to catch up = long
          // perceived stall at the edge). Past-clamp drain caps at ~4 rows/
          // frame, roughly matching React's slide rate so the gap stays
          // bounded and catch-up is quick once input stops.
          // 表示をマウント済みの端に固定しても、内部のスクロール量は先へ進める。
          // 端で処理自体を止めると、React のコミットで範囲が広がるたびに再開と停止を繰り返してぎくしゃくする。
          // scrollTop を滑らかに進め、表示可能範囲が各コミットで追いつく形にする。
          // ただし範囲外で無制限に進めると、たとえば5,000行先に行った時に追いつくまで200コミットかかり、長く止まって見える。
          // 範囲外では1フレーム約4行までに抑え、React の範囲の移動に合わせ、入力が止まればすぐ追いつくようにする。
          const pastClamp =
            haveClamp &&
            ((pending < 0 && cur < cMin) || (pending > 0 && cur > cMax));
          const eff = pastClamp ? Math.min(4, innerHeight >> 3) : innerHeight;
          cur += isXtermJsHost()
            ? drainAdaptive(node, pending, eff)
            : drainProportional(node, pending, eff);
        } else if (pending === 0) {
          // Opposite scrollBy calls cancelled to zero — clear so we don't
          // schedule an infinite loop of no-op drain frames.
          // 逆方向の scrollBy が相殺してゼロになったので保留を解除し、何も動かないフレームを予定し続けるのを防ぐ。
          node.pendingScrollDelta = undefined;
        }
        let scrollTop = Math.max(0, Math.min(cur, maxScroll));
        // Virtual-scroll clamp: if scrollTop raced past the currently-mounted
        // range (burst PageUp before React re-renders), render at the EDGE of
        // the mounted children instead of blank spacer. Do NOT write back to
        // node.scrollTop — the clamped value is for this paint only; the real
        // scrollTop stays so React's next commit sees the target and mounts
        // the right range. Not scheduling scrollDrainNode here keeps the
        // clamp passive — React's commit → resetAfterCommit → onRender will
        // paint again with fresh bounds.
        // React の再描画前に PageUp が続くなどして scrollTop がマウント済みの範囲を越えた場合、空のスペーサーの代わりに、現在マウントされている子の端を描く。
        // 補正は今回の描画だけに使い、node.scrollTop には戻さない。
        // React が次のコミットで本来の目標を見て正しい範囲をマウントするため。
        // ここで scrollDrainNode を予定せず、次のコミットの resetAfterCommit から onRender が新しい範囲を描くのに任せる。
        const clamped = haveClamp
          ? Math.max(cMin, Math.min(scrollTop, cMax))
          : scrollTop;
        node.scrollTop = scrollTop;
        // Clamp hitting top/bottom consumes any remainder. Set drainPending
        // only after clamp so a wasted no-op frame isn't scheduled.
        // 上端または下端に達したら、それ以上の移動量は消化済みとする。
        // 無駄なフレームを予定しないよう、drainPending は位置の制限後に設定する。
        if (scrollTop !== cur) node.pendingScrollDelta = undefined;
        if (node.pendingScrollDelta !== undefined) scrollDrainNode = node;
        scrollTop = clamped;

        // Fill the scroll viewport with the background color, mirroring the
        // non-scroll path (line ~1155). Without this, scroll containers show
        // the terminal default background instead of the box's own
        // backgroundColor — visible as a mismatch between a scroll container
        // and its surrounding surface.
        // スクロールしない場合と同様に、スクロール表示領域を指定された背景色で塗る。
        // これがなければボックスの backgroundColor ではなく端末既定の背景が見え、周囲の面と色が食い違う。
        const ownBgScroll = node.style.backgroundColor;
        if (ownBgScroll) {
          const borderLeft = yogaNode.getComputedBorder(LayoutEdge.Left);
          const borderRight = yogaNode.getComputedBorder(LayoutEdge.Right);
          const borderTopVal = yogaNode.getComputedBorder(LayoutEdge.Top);
          const borderBottomVal = yogaNode.getComputedBorder(LayoutEdge.Bottom);
          const fillWidth = Math.floor(width) - borderLeft - borderRight;
          const fillHeight =
            Math.floor(height) - borderTopVal - borderBottomVal;
          if (fillWidth > 0 && fillHeight > 0) {
            const spaces = ' '.repeat(fillWidth);
            const fillLine = applyTextStyles(spaces, {
              backgroundColor: ownBgScroll,
            });
            const fill = Array(fillHeight).fill(fillLine).join('\n');
            output.write(x + borderLeft, y + borderTopVal, fill);
          }
        }

        if (content && contentYoga) {
          // Compute content wrapper's absolute render position with scroll
          // offset applied, then render its children with culling.
          // スクロール分を反映して内容ラッパーの絶対描画位置を計算し、表示範囲にある子だけを描く。
          const contentX = x + contentYoga.getComputedLeft();
          const contentY = y + contentYoga.getComputedTop() - scrollTop;
          // layoutShifted detection gap: when scrollTop moves by >= viewport
          // height (batched PageUps, fast wheel), every visible child gets
          // culled (cache dropped) and every newly-visible child has no
          // cache — so the children's positionChanged check can't fire.
          // The content wrapper's cached y (which encodes -scrollTop) is
          // the only node that survives to witness the scroll.
          // scrollTop が表示領域の高さ以上に動くと、前に見えていた子はすべて範囲外になってキャッシュが消え、新しく見える子にもキャッシュがない。
          // PageUp の連続や速いホイール操作などでこの状態になると、各子の positionChanged では layoutShifted を検出できない。
          // −scrollTop を含む、内容ラッパーのキャッシュ済み y だけが前後のスクロールを比較できる。
          const contentCached = nodeCache.get(content);
          let hint: ScrollHint | null = null;
          if (contentCached && contentCached.y !== contentY) {
            // delta = newScrollTop - oldScrollTop (positive = scrolled down).
            // Capture a DECSTBM hint if the container itself didn't move
            // and the shift fits within the viewport — otherwise the full
            // rewrite is needed anyway, and layoutShifted stays the fallback.
            // delta は新しい scrollTop から古い値を引いたもの。
            // 正なら下方向にスクロールした。
            // コンテナー自体が動かず、移動が表示領域内に収まる場合は DECSTBM 用の情報を記録する。
            // それ以外は全面の書き直しが必要なので、layoutShifted で処理する。
            const delta = contentCached.y - contentY;
            const regionTop = Math.floor(y + contentYoga.getComputedTop());
            const regionBottom = regionTop + innerHeight - 1;
            if (
              cached?.y === y &&
              cached.height === height &&
              innerHeight > 0 &&
              Math.abs(delta) < innerHeight
            ) {
              hint = { top: regionTop, bottom: regionBottom, delta };
              scrollHint = hint;
            } else {
              layoutShifted = true;
            }
          }
          // Fast path: scroll (hint captured) with usable prevScreen.
          // Blit prevScreen's scroll region into next.screen, shift in-place
          // by delta (mirrors DECSTBM), then render ONLY the edge rows. The
          // nested clip keeps child writes out of stable rows — a tall child
          // that spans edge+stable still renders but stable cells are
          // clipped, preserving the blit. Avoids re-rendering every visible
          // child (expensive for long syntax-highlighted transcripts).
          //
          // When content.dirty (e.g. streaming text at the bottom of the
          // scroll), we still use the fast path — the dirty child is almost
          // always in the edge rows (the bottom, where new content appears).
          // After edge rendering, any dirty children in stable rows are
          // re-rendered in a second pass to avoid showing stale blitted
          // content.
          //
          // Guard: the fast path only handles pure scroll or bottom-append.
          // Child removal/insertion changes the content height in a way that
          // doesn't match the scroll delta — fall back to the full path so
          // removed children don't leave stale cells and shifted siblings
          // render at their new positions.
          // スクロール用の情報と使える prevScreen がある場合の高速処理。
          // prevScreen のスクロール領域を next.screen にコピーし、DECSTBM と同様に delta だけ移動して、新しく入る端の行だけを描く。
          // 内側のクリップで安定した行への書き込みを防ぐため、両方にまたがる高い子を描いても転写済みのセルを保てる。
          // 長く構文強調された会話の全表示項目を描き直さずに済む。
          // 末尾のストリーミングなどで内容が変わっていても、通常は新しく描く端に変更した子があるので高速処理を使い、安定行に変更した子がいれば2回目の処理で描き直す。
          // 単純なスクロールか末尾追加だけが対象。
          // 挿入や削除で内容の高さが移動量と一致しない場合は全面描画し、削除したセルを残さず、移動した兄弟を新しい位置に描く。
          const scrollHeight = contentYoga.getComputedHeight();
          const prevHeight = contentCached?.height ?? scrollHeight;
          const heightDelta = scrollHeight - prevHeight;
          const safeForFastPath =
            !hint ||
            heightDelta === 0 ||
            (hint.delta > 0 && heightDelta === hint.delta);
          // scrollHint is set above when hint is captured. If safeForFastPath
          // is false the full path renders a next.screen that doesn't match
          // the DECSTBM shift — emitting DECSTBM leaves stale rows (seen as
          // content bleeding through during scroll-up + streaming). Clear it.
          // 上で記録した scrollHint は、safeForFastPath が false なら消す。
          // 全面描画した next.screen は DECSTBM で移動した結果に一致せず、その命令を出すと上へのスクロールとストリーミングが重なった際などに古い行が透けてしまう。
          if (!safeForFastPath) scrollHint = null;
          if (hint && prevScreen && safeForFastPath) {
            const { top, bottom, delta } = hint;
            const w = Math.floor(width);
            output.blit(prevScreen, Math.floor(x), top, w, bottom - top + 1);
            output.shift(top, bottom, delta);
            // Edge rows: new content entering the viewport.
            // 端の行には、新しく表示領域に入る内容が来る。
            const edgeTop = delta > 0 ? bottom - delta + 1 : top;
            const edgeBottom = delta > 0 ? bottom : top - delta - 1;
            output.clear({
              x: Math.floor(x),
              y: edgeTop,
              width: w,
              height: edgeBottom - edgeTop + 1,
            });
            output.clip({
              x1: undefined,
              x2: undefined,
              y1: edgeTop,
              y2: edgeBottom + 1,
            });
            // Snapshot dirty children before the first pass — the first
            // pass clears dirty flags, and edge-spanning children would be
            // missed by the second pass without this snapshot.
            // 1回目の処理で変更フラグが消える前に対象の子を記録する。
            // そうしないと端をまたぐ子の変更が2回目の処理で分からなくなる。
            const dirtyChildren = content.dirty
              ? new Set(
                  content.childNodes.filter((c) => (c as DOMElement).dirty),
                )
              : null;
            renderScrolledChildren(
              content,
              output,
              contentX,
              contentY,
              hasRemovedChild,
              undefined,
              // Cull to edge in child-local coords (inverse of contentY offset).
              // contentY のオフセットを逆に適用した子のローカル座標で、端の範囲だけに絞る。
              edgeTop - contentY,
              edgeBottom + 1 - contentY,
              boxBackgroundColor,
              true,
            );
            output.unclip();

            // Second pass: re-render children in stable rows whose screen
            // position doesn't match where the shift put their old pixels.
            // Covers TWO cases:
            //   1. Dirty children — their content changed, blitted pixels are
            //      stale regardless of position.
            //   2. Clean children BELOW a middle-growth point — when a dirty
            //      sibling above them grows, their yogaTop increases but
            //      scrollTop increases by the same amount (sticky), so their
            //      screenY is CONSTANT. The shift moved their old pixels to
            //      screenY-delta (wrong); they should stay at screenY. Without
            //      this, the spinner/tmux-monitor ghost at shifted positions
            //      during streaming (e.g. triple spinner, pill duplication).
            //   For bottom-append (the common case), all clean children are
            //   ABOVE the growth point; their screenY decreased by delta and
            //   the shift put them at the right place — skipped here, fast
            //   path preserved.
            // 2回目の処理では、安定した行のうち、スクロールで移した古い表示と現在位置が合わない子を描き直す。
            // 内容を変更した子は位置に関係なく古い。
            // 途中の兄弟が伸びた後ろの子は、末尾追従により yogaTop と scrollTop が同じだけ増えて画面上の位置は変わらないのに、転写では古いセルを screenY−delta に移してしまう。
            // ここで直さないとストリーミング中にスピナーや tmux の状態表示がずれて複数残る。
            // 一般的な末尾追加では変化のない子は増加点より前にあり、転写で正しい位置に移るので省ける。
            if (dirtyChildren) {
              const edgeTopLocal = edgeTop - contentY;
              const edgeBottomLocal = edgeBottom + 1 - contentY;
              const spaces = ' '.repeat(w);
              // Track cumulative height change of children iterated so far.
              // A clean child's yogaTop is unchanged iff this is zero (no
              // sibling above it grew/shrank/mounted). When zero, the skip
              // check cached.y−delta === screenY reduces to delta === delta
              // (tautology) → skip without yoga reads. Restores O(dirty)
              // that #24536 traded away: for bottom-append the dirty child
              // is last (all clean children skip); for virtual-scroll range
              // shift the topSpacer shrink + new-item heights self-balance
              // to zero before reaching the clean block. Middle-growth
              // leaves shift non-zero → clean children after the growth
              // point fall through to yoga + the fine-grained check below,
              // preserving the ghost-box fix.
              // ここまでに調べた子の高さの変化を合算する。
              // 合計がゼロなら、上の兄弟の高さやマウントの変化で位置がずれておらず、変更のない子の yogaTop を読まずに転写結果を使える。
              // #24536 で失われた、変更した子の数に応じた処理量に戻せる。
              // 末尾追加なら変更は最後の子だけで、仮想スクロールで範囲が動く場合も、上のスペーサーの縮みと新しい項目の高さが釣り合えば、安定した部分に来る前に合計はゼロになる。
              // 途中で伸びた場合は後続がゼロにならないので、下の詳細な Yoga 判定に進み、残像を防ぐ。
              let cumHeightShift = 0;
              for (const childNode of content.childNodes) {
                const childElem = childNode as DOMElement;
                const isDirty = dirtyChildren.has(childNode);
                if (!isDirty && cumHeightShift === 0) {
                  if (nodeCache.has(childElem)) continue;
                  // Uncached = culled last frame, now re-entering. blit
                  // never painted it → fall through to yoga + render.
                  // Height unchanged (clean), so cumHeightShift stays 0.
                  // キャッシュがなければ、前のフレームでは表示範囲外だった子が戻ってきたということ。
                  // 転写では描かれていないので Yoga を参照して描く。
                  // 子自体は変化せず高さも同じなので、cumHeightShift は 0 のまま。
                }
                const cy = childElem.yogaNode;
                if (!cy) continue;
                const childTop = cy.getComputedTop();
                const childH = cy.getComputedHeight();
                const childBottom = childTop + childH;
                if (isDirty) {
                  const prev = nodeCache.get(childElem);
                  cumHeightShift += childH - (prev ? prev.height : 0);
                }
                // Skip culled children (outside viewport)
                // 表示領域の外にある子は飛ばす。
                if (
                  childBottom <= scrollTop ||
                  childTop >= scrollTop + innerHeight
                )
                  continue;
                // Skip children entirely within edge rows (already rendered)
                // すべて端の行に収まる子はすでに描画したので飛ばす。
                if (childTop >= edgeTopLocal && childBottom <= edgeBottomLocal)
                  continue;
                const screenY = Math.floor(contentY + childTop);
                // Clean children reaching here have cumHeightShift ≠ 0 OR
                // no cache. Re-check precisely: cached.y − delta is where
                // the shift left old pixels; if it equals new screenY the
                // blit is correct (shift re-balanced at this child, or
                // yogaTop happens to net out). No cache → blit never
                // painted it → render.
                // ここに来た未変更の子は cumHeightShift がゼロ以外か、キャッシュがない。
                // 古いセルの移動先 cached.y−delta と新しい screenY が等しいかを確かめる。
                // ここで高さのずれが相殺された場合など、一致すれば転写結果が正しい。
                // キャッシュがなければ転写されていないので描画する。
                if (!isDirty) {
                  const childCached = nodeCache.get(childElem);
                  if (
                    childCached &&
                    Math.floor(childCached.y) - delta === screenY
                  ) {
                    continue;
                  }
                }
                // Wipe this child's region with spaces to overwrite stale
                // blitted content — output.clear() only expands damage and
                // cannot zero cells that the blit already wrote.
                // 古い転写内容を上書きするため、この子の領域を空白で埋める。
                // output.clear() は変更範囲を広げるだけで、転写済みのセルを消去できない。
                const screenBottom = Math.min(
                  Math.floor(contentY + childBottom),
                  Math.floor((y1 ?? y) + padTop + innerHeight),
                );
                if (screenY < screenBottom) {
                  const fill = Array(screenBottom - screenY)
                    .fill(spaces)
                    .join('\n');
                  output.write(Math.floor(x), screenY, fill);
                  output.clip({
                    x1: undefined,
                    x2: undefined,
                    y1: screenY,
                    y2: screenBottom,
                  });
                  renderNodeToOutput(childElem, output, {
                    offsetX: contentX,
                    offsetY: contentY,
                    prevScreen: undefined,
                    inheritedBackgroundColor: boxBackgroundColor,
                  });
                  output.unclip();
                }
              }
            }

            // Third pass: repair rows where shifted copies of absolute
            // overlays landed. The blit copied prevScreen cells INCLUDING
            // overlay pixels (overlays render AFTER this ScrollBox so they
            // painted into prevScreen's scroll region). After shift, those
            // pixels sit at (rect.y - delta) — neither edge render nor the
            // overlay's own re-render covers them. Wipe and re-render
            // ScrollBox content so the diff writes correct cells.
            // 3回目は、絶対配置のオーバーレイの像がスクロールで移った行を修復する。
            // オーバーレイは ScrollBox より後に描かれ、前のフレームのスクロール領域にそのセルが含まれるので、転写・移動すると rect.y−delta に残る。
            // 端の描画でもオーバーレイ自身の再描画でもここは覆われない。
            // 残った像を消し、ScrollBox の内容を描き直して、差分が正しいセルを書き込むようにする。
            const spaces = absoluteRectsPrev.length ? ' '.repeat(w) : '';
            for (const r of absoluteRectsPrev) {
              if (r.y >= bottom + 1 || r.y + r.height <= top) continue;
              const shiftedTop = Math.max(top, Math.floor(r.y) - delta);
              const shiftedBottom = Math.min(
                bottom + 1,
                Math.floor(r.y + r.height) - delta,
              );
              // Skip if entirely within edge rows (already rendered).
              // 端の行の範囲に丸ごと収まっていれば、すでに描画済みなので飛ばす。
              if (shiftedTop >= edgeTop && shiftedBottom <= edgeBottom + 1)
                continue;
              if (shiftedTop >= shiftedBottom) continue;
              const fill = Array(shiftedBottom - shiftedTop)
                .fill(spaces)
                .join('\n');
              output.write(Math.floor(x), shiftedTop, fill);
              output.clip({
                x1: undefined,
                x2: undefined,
                y1: shiftedTop,
                y2: shiftedBottom,
              });
              renderScrolledChildren(
                content,
                output,
                contentX,
                contentY,
                hasRemovedChild,
                undefined,
                shiftedTop - contentY,
                shiftedBottom - contentY,
                boxBackgroundColor,
                true,
              );
              output.unclip();
            }
          } else {
            // Full path. Two sub-cases:
            //
            // Scrolled without a usable hint (big jump, container moved):
            // child positions in prevScreen are stale. Clear the viewport
            // and disable blit so children don't restore shifted content.
            //
            // No scroll (spinner tick, content edit): child positions in
            // prevScreen are still valid. Skip the viewport clear and pass
            // prevScreen so unchanged children blit. Dirty children already
            // self-clear via their own cached-rect clear. Without this, a
            // spinner inside ScrollBox forces a full-content rewrite every
            // frame — on wide terminals over tmux (no BSU/ESU) the
            // bandwidth crosses the chunk boundary and the frame tears.
            // 通常の描画経路は2通り。
            // 大きな移動やコンテナー移動で利用できるスクロール情報がない場合は、prevScreen の子の位置が古いので表示領域を消去し、ずれた内容を転写させない。
            // スクロールせずスピナーや内容だけを更新した場合、位置は有効なため表示領域を消さず、prevScreen を渡して変更のない子を転写する。
            // 変化した子は自身のキャッシュ矩形で消去する。
            // こうしないとスピナーのある ScrollBox が毎フレーム全内容を書き直し、幅広い端末で BSU/ESU のない tmux を使う場合などに転送がチャンクをまたいで表示が途中で割れる。
            const scrolled = contentCached && contentCached.y !== contentY;
            if (scrolled && y1 !== undefined && y2 !== undefined) {
              output.clear({
                x: Math.floor(x),
                y: Math.floor(y1),
                width: Math.floor(width),
                height: Math.floor(y2 - y1),
              });
            }
            // positionChanged (ScrollBox height shrunk — pill mount) means a
            // child spanning the old bottom edge would blit its full cached
            // rect past the new clip. output.ts clips blits now, but also
            // disable prevScreen here so the partial-row child re-renders at
            // correct bounds instead of blitting a clipped (truncated) old
            // rect.
            // 状態表示が現れて ScrollBox の高さが縮んだ場合など、positionChanged のときは旧下端をまたぐ子が新しいクリップの外までキャッシュを転写しようとする。
            // output.ts はすでに転写をクリップするが、ここでも prevScreen を渡さず、途中で切れた古い矩形を転写する代わりに正しい範囲で描き直す。
            renderScrolledChildren(
              content,
              output,
              contentX,
              contentY,
              hasRemovedChild,
              scrolled || positionChanged ? undefined : prevScreen,
              scrollTop,
              scrollTop + innerHeight,
              boxBackgroundColor,
            );
          }
          nodeCache.set(content, {
            x: contentX,
            y: contentY,
            width: contentYoga.getComputedWidth(),
            height: contentYoga.getComputedHeight(),
          });
          content.dirty = false;
        }
      } else {
        // Fill interior with background color before rendering children.
        // This covers padding areas and empty space; child text inherits
        // the color via inheritedBackgroundColor so written cells also
        // get the background.
        // Disable prevScreen for children: the fill overwrites the entire
        // interior each render, so child blits from prevScreen would restore
        // stale cells (wrong bg if it changed) on top of the fresh fill.
        // 子を描く前に内側を背景色で埋め、余白や空き領域も塗る。
        // 子のテキストは inheritedBackgroundColor を引き継ぎ、文字があるセルにも背景色が付く。
        // 毎回内部全体を塗り直すので、子には prevScreen を渡さず、以前の背景色のセルなどを新しく塗った上に重ねるのを防ぐ。
        const ownBackgroundColor = node.style.backgroundColor;
        if (ownBackgroundColor || node.style.opaque) {
          const borderLeft = yogaNode.getComputedBorder(LayoutEdge.Left);
          const borderRight = yogaNode.getComputedBorder(LayoutEdge.Right);
          const borderTop = yogaNode.getComputedBorder(LayoutEdge.Top);
          const borderBottom = yogaNode.getComputedBorder(LayoutEdge.Bottom);
          const innerWidth = Math.floor(width) - borderLeft - borderRight;
          const innerHeight = Math.floor(height) - borderTop - borderBottom;
          if (innerWidth > 0 && innerHeight > 0) {
            const spaces = ' '.repeat(innerWidth);
            const fillLine = ownBackgroundColor
              ? applyTextStyles(spaces, { backgroundColor: ownBackgroundColor })
              : spaces;
            const fill = Array(innerHeight).fill(fillLine).join('\n');
            output.write(x + borderLeft, y + borderTop, fill);
          }
        }

        renderChildren(
          node,
          output,
          x,
          y,
          hasRemovedChild,
          // backgroundColor and opaque both disable child blit: the fill
          // overwrites the entire interior each render, so any child whose
          // layout position shifted would blit stale cells from prevScreen
          // on top of the fresh fill. Previously opaque kept blit enabled
          // on the assumption that plain-space fill + unchanged children =
          // valid composite, but children CAN reposition (ScrollBox remeasure
          // on re-render → /permissions body blanked on Down arrow, #25436).
          // backgroundColor と opaque はどちらも子の転写を無効にする。
          // 描画ごとに内部全体を塗り直すため、移動した子が prevScreen から古いセルを転写すると塗った上に重なる。
          // 以前の opaque は空白の塗り込み上なら未変更の子も転写できると考えていたが、子は移動しうる。
          // たとえば ScrollBox の再測定で、/permissions の下矢印を押すと本文が消える問題があった（#25436）。
          ownBackgroundColor || node.style.opaque ? undefined : prevScreen,
          boxBackgroundColor,
        );
      }

      if (needsClip) {
        output.unclip();
      }

      // Render border AFTER children to ensure it's not overwritten by child
      // clearing operations. When a child shrinks, it clears its old area,
      // which may overlap with where the parent's border now is.
      // 子の描画後に枠線を描き、子の消去処理で上書きされないようにする。
      // 子が縮むと古い領域を消去するため、新しい親の枠線と重なる場合がある。
      renderBorder(x, y, node, output);
    } else if (node.nodeName === 'ink-root') {
      renderChildren(
        node,
        output,
        x,
        y,
        hasRemovedChild,
        prevScreen,
        inheritedBackgroundColor,
      );
    }

    // Cache layout bounds for dirty tracking
    // 変更追跡用にレイアウトの境界をキャッシュする。
    const rect = { x, y, width, height, top: yogaTop };
    nodeCache.set(node, rect);
    if (node.style.position === 'absolute') {
      absoluteRectsCur.push(rect);
    }
    node.dirty = false;
  }
}

// Overflow contamination: content overflows right/down, so clean siblings
// AFTER a dirty/removed sibling can contain stale overflow in prevScreen.
// Disable blit for siblings after a dirty child — but still pass prevScreen
// TO the dirty child itself so its clean descendants can blit. The dirty
// child's own blit check already fails (node.dirty=true at line 216), so
// passing prevScreen only benefits its subtree.
// For removed children we don't know their original position, so
// conservatively disable blit for all.
//
// Clipped children (overflow hidden/scroll on both axes) cannot overflow
// onto later siblings — their content is confined to their layout bounds.
// Skip the contamination guard for them so later siblings can still blit.
// Without this, a spinner inside a ScrollBox dirties the wrapper on every
// tick and the bottom prompt section never blits → 100% writes every frame.
//
// Exception: absolute-positioned clipped children may have layout bounds
// that overlap arbitrary siblings, so the clipping does not help.
//
// Overlap contamination (seenDirtyClipped): a later ABSOLUTE sibling whose
// rect sits inside a dirty clipped child's bounds would blit stale cells
// from prevScreen — the clipped child just rewrote those cells this frame.
// The clipsBothAxes skip only protects against OVERFLOW (clipped child
// painting outside its bounds), not overlap (absolute sibling painting
// inside them). For non-opaque absolute siblings, skipSelfBlit forces
// descent (the full-width rect has transparent gaps → stale blit) while
// still passing prevScreen so opaque descendants can blit their narrower
// rects (NewMessagesPill's inner Text with backgroundColor). Opaque
// absolute siblings fill their entire rect — direct blit is safe.
// 内容が右や下にはみ出すと、変更または削除した子の後にある未変更の兄弟の prevScreen に古い内容が残りうる。
// 変更した子自身には prevScreen を渡して未変更の子孫の転写を許し、その後の兄弟では転写を止める。
// 変更した子自身の転写は dirty 判定ですでに止まる。
// 子を削除した場合は元の位置が分からないので、すべての兄弟で転写を止める。
// 両軸でクリップする子は範囲外へ描かないので通常はこの制限を除き、後続の兄弟を転写できるようにする。
// そうしないと ScrollBox 内のスピナーのたびに下の入力欄も再描画され、毎フレームすべて書き込むことになる。
// ただし、クリップした子でも絶対配置なら兄弟に重なる。
// クリップは範囲外へのはみ出しを防ぐだけで、後の絶対配置の兄弟がその領域内に古いセルを転写することは防げない。
// そこで透明部分を持つ絶対配置の兄弟には skipSelfBlit で子に降り、prevScreen は渡して、不透明な子孫の狭い矩形だけを転写できるようにする。
// NewMessagesPill の背景色付き Text がその例。
// 全面が不透明な絶対配置の兄弟は直接転写してよい。
function renderChildren(
  node: DOMElement,
  output: Output,
  offsetX: number,
  offsetY: number,
  hasRemovedChild: boolean,
  prevScreen: Screen | undefined,
  inheritedBackgroundColor: Color | undefined,
): void {
  let seenDirtyChild = false;
  let seenDirtyClipped = false;
  for (const childNode of node.childNodes) {
    const childElem = childNode as DOMElement;
    // Capture dirty before rendering — renderNodeToOutput clears the flag
    // renderNodeToOutput がフラグを消す前に、dirty の値を記録する。
    const wasDirty = childElem.dirty;
    const isAbsolute = childElem.style.position === 'absolute';
    renderNodeToOutput(childElem, output, {
      offsetX,
      offsetY,
      prevScreen: hasRemovedChild || seenDirtyChild ? undefined : prevScreen,
      // Short-circuits on seenDirtyClipped (false in the common case) so
      // the opaque/bg reads don't happen per-child per-frame.
      // 通常は false の seenDirtyClipped で先に短絡させ、フレームごと、子ごとに opaque や背景色を読むのを避ける。
      skipSelfBlit:
        seenDirtyClipped &&
        isAbsolute &&
        !childElem.style.opaque &&
        childElem.style.backgroundColor === undefined,
      inheritedBackgroundColor,
    });
    if (wasDirty && !seenDirtyChild) {
      if (!clipsBothAxes(childElem) || isAbsolute) {
        seenDirtyChild = true;
      } else {
        seenDirtyClipped = true;
      }
    }
  }
}

function clipsBothAxes(node: DOMElement): boolean {
  const ox = node.style.overflowX ?? node.style.overflow;
  const oy = node.style.overflowY ?? node.style.overflow;
  return (
    (ox === 'hidden' || ox === 'scroll') && (oy === 'hidden' || oy === 'scroll')
  );
}

// When Yoga squeezes a box to h=0, the ghost only happens if a sibling
// lands at the same computed top — then both write to that row and the
// shorter content leaves the longer's tail visible. Yoga's pixel-grid
// rounding can give h=0 while still advancing the next sibling's top
// (HelpV2's third shortcuts column), so h=0 alone isn't sufficient.
// Yoga がボックスを高さ 0 に縮めたとき、残像が出るのは兄弟の上端が同じ行にある場合だけ。
// 両方がそこに書くと、短い内容の後ろに長い方の末尾が残る。
// ピクセル格子への丸めによって、高さ 0 でも次の兄弟の上端が次の行に進むことがある。
// HelpV2 のショートカットの3列目などが該当するので、高さだけで判定しない。
function siblingSharesY(node: DOMElement, yogaNode: LayoutNode): boolean {
  const parent = node.parentNode;
  if (!parent) return false;
  const myTop = yogaNode.getComputedTop();
  const siblings = parent.childNodes;
  const idx = siblings.indexOf(node);
  for (let i = idx + 1; i < siblings.length; i++) {
    const sib = (siblings[i] as DOMElement).yogaNode;
    if (!sib) continue;
    return sib.getComputedTop() === myTop;
  }
  // No next sibling with a yoga node — check previous. A run of h=0 boxes
  // at the tail would all share y with each other.
  // 後ろに Yoga ノードを持つ兄弟がいなければ、前の兄弟を調べる。
  // 末尾に高さ 0 のボックスが続くと、全員が同じ y 座標になる。
  for (let i = idx - 1; i >= 0; i--) {
    const sib = (siblings[i] as DOMElement).yogaNode;
    if (!sib) continue;
    return sib.getComputedTop() === myTop;
  }
  return false;
}

// When a node blits, its absolute-positioned descendants that paint outside
// the node's layout bounds are NOT covered by the blit (which only copies
// the node's own rect). If a dirty sibling re-rendered and overwrote those
// cells, we must re-blit them from prevScreen so the overlays survive.
// Example: PromptInputFooter's slash menu uses position='absolute' bottom='100%'
// to float above the prompt; a spinner tick in the ScrollBox above re-renders
// and overwrites those cells. Without this, the menu vanishes on the next frame.
// ノード自体の転写はその矩形だけをコピーするため、絶対配置の子孫が外側に描いた部分は含まれない。
// 変更した兄弟が再描画してそこを上書きした場合は、オーバーレイを prevScreen から転写し直す。
// たとえば PromptInputFooter のスラッシュメニューは bottom が 100% の絶対配置で入力欄の上に浮く。
// 上の ScrollBox でスピナーが回って同じセルを描き直すと、補正しない限り次のフレームでメニューが消える。
function blitEscapingAbsoluteDescendants(
  node: DOMElement,
  output: Output,
  prevScreen: Screen,
  px: number,
  py: number,
  pw: number,
  ph: number,
): void {
  const pr = px + pw;
  const pb = py + ph;
  for (const child of node.childNodes) {
    if (child.nodeName === '#text') continue;
    const elem = child as DOMElement;
    if (elem.style.position === 'absolute') {
      const cached = nodeCache.get(elem);
      if (cached) {
        absoluteRectsCur.push(cached);
        const cx = Math.floor(cached.x);
        const cy = Math.floor(cached.y);
        const cw = Math.floor(cached.width);
        const ch = Math.floor(cached.height);
        // Only blit rects that extend outside the parent's layout bounds —
        // cells within the parent rect are already covered by the parent blit.
        // 親の矩形の内側はすでに親の転写で覆われるため、親のレイアウトの境界を越えて伸びる矩形だけを転写する。
        if (cx < px || cy < py || cx + cw > pr || cy + ch > pb) {
          output.blit(prevScreen, cx, cy, cw, ch);
        }
      }
    }
    // Recurse — absolute descendants can be nested arbitrarily deep
    // 絶対配置の子孫は任意の深さに入れ子になりうるため、再帰的に調べる。
    blitEscapingAbsoluteDescendants(elem, output, prevScreen, px, py, pw, ph);
  }
}

// Render children of a scroll container with viewport culling.
// scrollTopY..scrollBottomY are the visible window in CHILD-LOCAL Yoga coords
// (i.e. what getComputedTop() returns). Children entirely outside this window
// are skipped; their nodeCache entry is deleted so if they re-enter the
// viewport later they don't emit a stale clear for a position now occupied
// by a sibling.
// スクロールコンテナーの子のうち表示領域内のものを描く。
// scrollTopY～scrollBottomY は getComputedTop() と同じ子のローカルな Yoga 座標での表示範囲。
// 完全に外にある子は飛ばして nodeCache の項目を消し、後で画面に戻ったとき、今は別の兄弟が使っている古い位置を消去しないようにする。
function renderScrolledChildren(
  node: DOMElement,
  output: Output,
  offsetX: number,
  offsetY: number,
  hasRemovedChild: boolean,
  prevScreen: Screen | undefined,
  scrollTopY: number,
  scrollBottomY: number,
  inheritedBackgroundColor: Color | undefined,
  // When true (DECSTBM fast path), culled children keep their cache —
  // the blit+shift put stable rows in next.screen so stale cache is
  // never read. Avoids walking O(total_children * subtree_depth) per frame.
  // DECSTBM の高速経路で true の場合は、範囲外にある子のキャッシュも保つ。
  // 転写して移動した安定行が next.screen にあるため古いキャッシュを読む必要がなく、フレームごとに全子数×部分木の深さに比例する走査を避けられる。
  preserveCulledCache = false,
): void {
  let seenDirtyChild = false;
  // Track cumulative height shift of dirty children iterated so far. When
  // zero, a clean child's yogaTop is unchanged (no sibling above it grew),
  // so cached.top is fresh and the cull check skips yoga. Bottom-append
  // has the dirty child last → all prior clean children hit cache →
  // O(dirty) not O(mounted). Middle-growth leaves shift non-zero after
  // the dirty child → subsequent children yoga-read (needed for correct
  // culling since their yogaTop shifted).
  // ここまでに調べた変更済みの子の高さの変化を合算する。
  // ゼロなら上の兄弟の伸びによる位置ずれがなく、未変更の子の cached.top を使って Yoga を読まず表示対象か判定できる。
  // 末尾への追加では変更した子が最後にあるので、それ以前の子はキャッシュだけを使い、処理はマウント済みの子全体ではなく変更数に比例する。
  // 途中が伸びて差が残る場合は、それ以降の子の yogaTop を実際に読み、移動後の正しい位置で判定する。
  let cumHeightShift = 0;
  for (const childNode of node.childNodes) {
    const childElem = childNode as DOMElement;
    const cy = childElem.yogaNode;
    if (cy) {
      const cached = nodeCache.get(childElem);
      let top: number;
      let height: number;
      if (
        cached?.top !== undefined &&
        !childElem.dirty &&
        cumHeightShift === 0
      ) {
        top = cached.top;
        height = cached.height;
      } else {
        top = cy.getComputedTop();
        height = cy.getComputedHeight();
        if (childElem.dirty) {
          cumHeightShift += height - (cached ? cached.height : 0);
        }
        // Refresh cached top so next frame's cumShift===0 path stays
        // correct. For culled children with preserveCulledCache=true this
        // is the ONLY refresh point — without it, a middle-growth frame
        // leaves stale tops that misfire next frame.
        // 次のフレームで cumShift がゼロならキャッシュを使えるよう、保存した上端を更新する。
        // preserveCulledCache が true で範囲外の子には、ここが唯一の更新箇所。
        // 省くと途中が伸びたフレームの古い上端が残り、次のフレームの判定を誤る。
        if (cached) cached.top = top;
      }
      const bottom = top + height;
      if (bottom <= scrollTopY || top >= scrollBottomY) {
        // Culled — outside visible window. Drop stale cache entries from
        // the subtree so when this child re-enters it doesn't fire clears
        // at positions now occupied by siblings. The viewport-clear on
        // scroll-change handles the visible-area repaint.
        // 表示領域の外なので描画を省く。
        // 後でこの子が戻ったとき、現在は兄弟が使っている位置を消さないよう、部分木の古いキャッシュ項目を破棄する。
        // 表示部分の再描画はスクロール変更時の表示領域の消去で処理する。
        if (!preserveCulledCache) dropSubtreeCache(childElem);
        continue;
      }
    }
    const wasDirty = childElem.dirty;
    renderNodeToOutput(childElem, output, {
      offsetX,
      offsetY,
      prevScreen: hasRemovedChild || seenDirtyChild ? undefined : prevScreen,
      inheritedBackgroundColor,
    });
    if (wasDirty) {
      seenDirtyChild = true;
    }
  }
}

function dropSubtreeCache(node: DOMElement): void {
  nodeCache.delete(node);
  for (const child of node.childNodes) {
    if (child.nodeName !== '#text') {
      dropSubtreeCache(child as DOMElement);
    }
  }
}

// Exported for testing
// テストで使うため公開する。
export { buildCharToSegmentMap, applyStylesToWrappedText };

export default renderNodeToOutput;
