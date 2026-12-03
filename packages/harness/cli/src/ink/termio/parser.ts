/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

/**
 * ANSI Parser - Semantic Action Generator
 *
 * A streaming parser for ANSI escape sequences that produces semantic actions.
 * Uses the tokenizer for escape sequence boundary detection, then interprets
 * each sequence to produce structured actions.
 *
 * Key design decisions:
 * - Streaming: can process input incrementally
 * - Semantic output: produces structured actions, not string tokens
 * - Style tracking: maintains current text style state
 */
// ANSI エスケープシーケンスを逐次受け取り、その意味に対応する構造化した操作を返すパーサー。
// トークナイザーで境界を検出してから各シーケンスを解釈する。
// 入力を部分ごとに処理でき、文字列トークンにとどまらず操作を返し、現在の文字スタイルも追跡する。
//
// 【補足】このファイルの役割: 端末への「出力」文字列（ANSI エスケープ入り）を解析し、Action の配列
// （text / cursor / erase / scroll / mode / link / bell / unknown など）に変換する。キー入力の解析（parse-keypress.ts）とは別物。
// 主な呼び出し元: packages/harness/cli/src/ink/components/Ansi.tsx の parseToSpans()（ANSI 付き文字列を
// <Text> の書式区間に変換して表示する）。
// 【補足】処理の流れ:
// 1. tokenize.ts のトークナイザーで入力を「テキスト」と「エスケープシーケンス」のトークンに分ける（途中で切れたシーケンスは次回の feed まで保持）。
// 2. テキストは書記素（grapheme）単位に分割し、表示幅（1 か 2）と現在のスタイルを付けた text アクションにする。
// 3. シーケンスは種類（CSI / OSC / ESC / SS3）を判別して個別の解析関数に渡す。SGR はアクションを返さず内部スタイルを更新するだけ。

import { getGraphemeSegmenter } from '../stubs/intl.js';
import { C0 } from './ansi.js';
import { CSI, CURSOR_STYLES, ERASE_DISPLAY, ERASE_LINE_REGION } from './csi.js';
import { DEC } from './dec.js';
import { parseEsc } from './esc.js';
import { parseOSC } from './osc.js';
import { applySGR } from './sgr.js';
import { createTokenizer, type Token, type Tokenizer } from './tokenize.js';
import type { Action, Grapheme, TextStyle } from './types.js';
import { defaultStyle } from './types.js';

// =============================================================================
// Grapheme Utilities
// =============================================================================
// 書記素を扱う補助関数。

// 【補足】以下の幅判定は Unicode の East Asian Width を簡略化した範囲表。代表的な絵文字ブロックと
// CJK（ハングル、漢字、かな、全角記号など）を幅 2 とみなす。厳密な判定は stringWidth.ts 側にある。
function isEmoji(codePoint: number): boolean {
  return (
    (codePoint >= 0x2600 && codePoint <= 0x26ff) ||
    (codePoint >= 0x2700 && codePoint <= 0x27bf) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1f9ff) ||
    (codePoint >= 0x1fa00 && codePoint <= 0x1faff) ||
    (codePoint >= 0x1f1e0 && codePoint <= 0x1f1ff)
  );
}

function isEastAsianWide(codePoint: number): boolean {
  return (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x2e80 && codePoint <= 0x9fff) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe1f) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x20000 && codePoint <= 0x2fffd) ||
    (codePoint >= 0x30000 && codePoint <= 0x3fffd)
  );
}

function hasMultipleCodepoints(str: string): boolean {
  let count = 0;
  for (const _ of str) {
    count++;
    if (count > 1) return true;
  }
  return false;
}

// 【補足】複数のコードポイントからなる書記素（ZWJ で結合した絵文字、国旗、異体字セレクター付きなど）は幅 2 とみなす。
// 結合文字付きのラテン文字（'é' を e + 結合アクセントで書いた場合など）も 2 になる簡易判定である点に注意。
function graphemeWidth(grapheme: string): 1 | 2 {
  if (hasMultipleCodepoints(grapheme)) return 2;
  const codePoint = grapheme.codePointAt(0);
  if (codePoint === undefined) return 1;
  if (isEmoji(codePoint) || isEastAsianWide(codePoint)) return 2;
  return 1;
}

// 【補足】`function*` はジェネレーター関数。yield で 1 つずつ値を返す遅延イテレーター（Java の Iterator を簡潔に書ける構文）。
// 呼び出し側は `[...segmentGraphemes(s)]` で配列に展開している。
function* segmentGraphemes(str: string): Generator<Grapheme> {
  for (const { segment } of getGraphemeSegmenter().segment(str)) {
    yield { value: segment, width: graphemeWidth(segment) };
  }
}

// =============================================================================
// Sequence Parsing
// =============================================================================
// シーケンスの解析。

// 【補足】'1;2' → [1, 2]。空の要素（';5' の先頭など）は 0 とする。区切りにスペースも許容している。
function parseCSIParams(paramStr: string): number[] {
  if (paramStr === '') return [];
  return paramStr.split(/[;:]/).map((s) => (s === '' ? 0 : parseInt(s, 10)));
}

/** Parse a raw CSI sequence (e.g., "\x1b[31m") into an action */
// 生の CSI シーケンスを解析して、対応する操作を返す。
function parseCSI(rawSequence: string): Action | null {
  // 【補足】CSI シーケンスの構造: ESC [ <プライベート接頭辞 ?>=> <パラメーター> <中間バイト> <終端バイト>
  // 例: '\x1b[?25h' → privateMode='?'、paramStr='25'、finalByte='h'。'\x1b[2 q' → paramStr='2'、intermediate=' '、finalByte='q'。
  // 先頭 2 文字（ESC と '['）を除き、最後の 1 文字を終端バイトとして取り出してから、前後の要素を順に切り分ける。
  const inner = rawSequence.slice(2);
  if (inner.length === 0) return null;

  const finalByte = inner.charCodeAt(inner.length - 1);
  const beforeFinal = inner.slice(0, -1);

  let privateMode = '';
  let paramStr = beforeFinal;
  let intermediate = '';

  if (beforeFinal.length > 0 && '?>='.includes(beforeFinal[0]!)) {
    privateMode = beforeFinal[0]!;
    paramStr = beforeFinal.slice(1);
  }

  const intermediateMatch = paramStr.match(/([^0-9;:]+)$/);
  if (intermediateMatch) {
    intermediate = intermediateMatch[1]!;
    paramStr = paramStr.slice(0, -intermediate.length);
  }

  const params = parseCSIParams(paramStr);
  // 【補足】移動量などのパラメーターは省略時 1 が既定（CSI の慣習）。ただし消去系は 0 が既定なので params[0] ?? 0 を個別に使う。
  const p0 = params[0] ?? 1;
  const p1 = params[1] ?? 1;

  // SGR (Select Graphic Rendition)
  // SGR による文字の表示属性の選択。
  if (finalByte === CSI.SGR && privateMode === '') {
    return { type: 'sgr', params: paramStr };
  }

  // Cursor movement
  // カーソルの移動
  if (finalByte === CSI.CUU) {
    return {
      type: 'cursor',
      action: { type: 'move', direction: 'up', count: p0 },
    };
  }
  if (finalByte === CSI.CUD) {
    return {
      type: 'cursor',
      action: { type: 'move', direction: 'down', count: p0 },
    };
  }
  if (finalByte === CSI.CUF) {
    return {
      type: 'cursor',
      action: { type: 'move', direction: 'forward', count: p0 },
    };
  }
  if (finalByte === CSI.CUB) {
    return {
      type: 'cursor',
      action: { type: 'move', direction: 'back', count: p0 },
    };
  }
  if (finalByte === CSI.CNL) {
    return { type: 'cursor', action: { type: 'nextLine', count: p0 } };
  }
  if (finalByte === CSI.CPL) {
    return { type: 'cursor', action: { type: 'prevLine', count: p0 } };
  }
  if (finalByte === CSI.CHA) {
    return { type: 'cursor', action: { type: 'column', col: p0 } };
  }
  if (finalByte === CSI.CUP || finalByte === CSI.HVP) {
    return { type: 'cursor', action: { type: 'position', row: p0, col: p1 } };
  }
  if (finalByte === CSI.VPA) {
    return { type: 'cursor', action: { type: 'row', row: p0 } };
  }

  // Erase
  // 消去操作。
  if (finalByte === CSI.ED) {
    const region = ERASE_DISPLAY[params[0] ?? 0] ?? 'toEnd';
    return { type: 'erase', action: { type: 'display', region } };
  }
  if (finalByte === CSI.EL) {
    const region = ERASE_LINE_REGION[params[0] ?? 0] ?? 'toEnd';
    return { type: 'erase', action: { type: 'line', region } };
  }
  if (finalByte === CSI.ECH) {
    return { type: 'erase', action: { type: 'chars', count: p0 } };
  }

  // Scroll
  // スクロール
  if (finalByte === CSI.SU) {
    return { type: 'scroll', action: { type: 'up', count: p0 } };
  }
  if (finalByte === CSI.SD) {
    return { type: 'scroll', action: { type: 'down', count: p0 } };
  }
  if (finalByte === CSI.DECSTBM) {
    return {
      type: 'scroll',
      action: { type: 'setRegion', top: p0, bottom: p1 },
    };
  }

  // Cursor save/restore
  // カーソル位置の保存と復元。
  if (finalByte === CSI.SCOSC) {
    return { type: 'cursor', action: { type: 'save' } };
  }
  if (finalByte === CSI.SCORC) {
    return { type: 'cursor', action: { type: 'restore' } };
  }

  // Cursor style
  // カーソルスタイル
  if (finalByte === CSI.DECSCUSR && intermediate === ' ') {
    const styleInfo = CURSOR_STYLES[p0] ?? CURSOR_STYLES[0]!;
    return { type: 'cursor', action: { type: 'style', ...styleInfo } };
  }

  // Private modes
  // プライベートモード
  if (privateMode === '?' && (finalByte === CSI.SM || finalByte === CSI.RM)) {
    const enabled = finalByte === CSI.SM;

    if (p0 === DEC.CURSOR_VISIBLE) {
      return {
        type: 'cursor',
        action: enabled ? { type: 'show' } : { type: 'hide' },
      };
    }
    if (p0 === DEC.ALT_SCREEN_CLEAR || p0 === DEC.ALT_SCREEN) {
      return { type: 'mode', action: { type: 'alternateScreen', enabled } };
    }
    if (p0 === DEC.BRACKETED_PASTE) {
      return { type: 'mode', action: { type: 'bracketedPaste', enabled } };
    }
    if (p0 === DEC.MOUSE_NORMAL) {
      return {
        type: 'mode',
        action: { type: 'mouseTracking', mode: enabled ? 'normal' : 'off' },
      };
    }
    if (p0 === DEC.MOUSE_BUTTON) {
      return {
        type: 'mode',
        action: { type: 'mouseTracking', mode: enabled ? 'button' : 'off' },
      };
    }
    if (p0 === DEC.MOUSE_ANY) {
      return {
        type: 'mode',
        action: { type: 'mouseTracking', mode: enabled ? 'any' : 'off' },
      };
    }
    if (p0 === DEC.FOCUS_EVENTS) {
      return { type: 'mode', action: { type: 'focusEvents', enabled } };
    }
  }

  return { type: 'unknown', sequence: rawSequence };
}

/**
 * Identify the type of escape sequence from its raw form.
 */
// 生のシーケンスからエスケープシーケンスの種類を識別する。
// 【補足】ESC の次の文字で判別する: '[' = CSI（制御シーケンス）、']' = OSC（OS コマンド）、'O' = SS3、それ以外 = 2 文字の ESC シーケンス。
function identifySequence(
  seq: string,
): 'csi' | 'osc' | 'esc' | 'ss3' | 'unknown' {
  if (seq.length < 2) return 'unknown';
  if (seq.charCodeAt(0) !== C0.ESC) return 'unknown';

  const second = seq.charCodeAt(1);
  if (second === 0x5b) return 'csi'; // [
  if (second === 0x5d) return 'osc'; // ]
  if (second === 0x4f) return 'ss3'; // O
  return 'esc';
}

// =============================================================================
// Main Parser
// =============================================================================
// パーサー本体。

/**
 * Parser class - maintains state for streaming/incremental parsing
 *
 * Usage:
 * ```typescript
 * const parser = new Parser()
 * const actions1 = parser.feed('partial\x1b[')
 * const actions2 = parser.feed('31mred')  // state maintained internally
 * ```
 */
// Parser クラス: ストリーミング（逐次的）な解析のために状態を保持する。
// 使い方の例では、'partial\x1b[' のように途中で切れたシーケンスを渡しても、
// 次の feed('31mred') で続きとして解釈される（状態は内部で保持される）。
// 【補足】保持する状態: トークナイザーの未完了バッファー、現在のテキストスタイル（style）、ハイパーリンク中かどうか（inLink / linkUrl）。
// 1 つの入力ストリームごとに 1 インスタンスを使う（Ansi.tsx は parseToSpans() のたびに新しく生成する）。
export class Parser {
  private tokenizer: Tokenizer = createTokenizer();

  style: TextStyle = defaultStyle();
  inLink = false;
  linkUrl: string | undefined;

  reset(): void {
    this.tokenizer.reset();
    this.style = defaultStyle();
    this.inLink = false;
    this.linkUrl = undefined;
  }

  /** Feed input and get resulting actions */
  // 入力を渡し、解析結果の操作を受け取る。
  feed(input: string): Action[] {
    const tokens = this.tokenizer.feed(input);
    const actions: Action[] = [];

    for (const token of tokens) {
      const tokenActions = this.processToken(token);
      actions.push(...tokenActions);
    }

    return actions;
  }

  private processToken(token: Token): Action[] {
    switch (token.type) {
      case 'text':
        return this.processText(token.value);

      case 'sequence':
        return this.processSequence(token.value);
    }
  }

  // 【補足】BEL（\x07、ベル音）を区切りにテキストを分割し、text アクションと bell アクションを出現順に並べる。
  // style は `{ ...this.style }` でコピーして渡すので、後のスタイル変更が既に返したアクションに影響しない。
  private processText(text: string): Action[] {
    // Handle BEL characters embedded in text
    // テキスト内に含まれる BEL 文字を処理する。
    const actions: Action[] = [];
    let current = '';

    for (const char of text) {
      if (char.charCodeAt(0) === C0.BEL) {
        if (current) {
          const graphemes = [...segmentGraphemes(current)];
          if (graphemes.length > 0) {
            actions.push({ type: 'text', graphemes, style: { ...this.style } });
          }
          current = '';
        }
        actions.push({ type: 'bell' });
      } else {
        current += char;
      }
    }

    if (current) {
      const graphemes = [...segmentGraphemes(current)];
      if (graphemes.length > 0) {
        actions.push({ type: 'text', graphemes, style: { ...this.style } });
      }
    }

    return actions;
  }

  private processSequence(seq: string): Action[] {
    const seqType = identifySequence(seq);

    switch (seqType) {
      case 'csi': {
        const action = parseCSI(seq);
        if (!action) return [];
        if (action.type === 'sgr') {
          this.style = applySGR(action.params, this.style);
          return [];
        }
        return [action];
      }

      case 'osc': {
        // Extract OSC content (between ESC ] and terminator)
        // 導入子の ESC ] と終端の間にある OSC の内容を取り出す。
        let content = seq.slice(2);
        // Remove terminator (BEL or ESC \)
        // BEL または ESC とバックスラッシュからなる終端を取り除く。
        if (content.endsWith('\x07')) {
          content = content.slice(0, -1);
        } else if (content.endsWith('\x1b\\')) {
          content = content.slice(0, -2);
        }

        // 【補足】OSC 8（ハイパーリンク）の開始/終了を追跡し、Parser の inLink / linkUrl 状態に反映する。
        const action = parseOSC(content);
        if (action) {
          if (action.type === 'link') {
            if (action.action.type === 'start') {
              this.inLink = true;
              this.linkUrl = action.action.url;
            } else {
              this.inLink = false;
              this.linkUrl = undefined;
            }
          }
          return [action];
        }
        return [];
      }

      case 'esc': {
        const escContent = seq.slice(1);
        const action = parseEsc(escContent);
        return action ? [action] : [];
      }

      case 'ss3':
        // SS3 sequences are typically cursor keys in application mode
        // For output parsing, treat as unknown
        // SS3 シーケンスは通常アプリケーションモードのカーソルキーを表す。
        // 出力を解析するときは未知のシーケンスとして扱う。
        return [{ type: 'unknown', sequence: seq }];

      default:
        return [{ type: 'unknown', sequence: seq }];
    }
  }
}
