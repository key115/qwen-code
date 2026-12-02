/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Text, Box } from 'ink';
import wrapAnsi from 'wrap-ansi';
import stripAnsi from 'strip-ansi';
import { getCachedStringWidth } from './textUtils.js';
import { TABLE_MAX_ROW_LINES as MAX_ROW_LINES } from './pending-rendered-height.js';
import { theme } from '../semantic-colors.js';
import { renderInlineLatex } from './latexRenderer.js';
import {
  mergeInlineMathMatches,
  unescapeMarkdownBeforeMath,
  unescapeMarkdownDollars,
} from './inline-math.js';
import {
  INK_INLINE_MARKDOWN_PATTERN,
  MD_LINK_CAPTURE,
  isSafeOscScheme,
  labelMayDeceive,
  osc8Close,
  osc8Open,
  sanitizeForOsc,
  shouldWrapMarkdownLink,
  supportsHyperlinks,
  trimTrailingUrlPunctuation,
} from './osc8.js';

// 【補足】このファイルの役割: Markdown の表を罫線付きの表として端末に描画するコンポーネント TableRenderer。
// Ink の Box を並べるのではなく、表全体を ANSI エスケープシーケンス付きの「1 つの文字列」として組み立て、
// 1 つの <Text> で出力する（Ink が行の途中で勝手に改行を入れるのを防ぐため）。
// 主な処理:
//   1. 各セルのインライン Markdown を ANSI 文字列に変換（renderMarkdownToAnsi。RenderInline の文字列版）
//   2. 列ごとの最小幅（最長の単語）と理想幅（全内容）を求め、端末幅に収まる列幅を決める
//   3. 行が高くなりすぎる・端末が狭すぎる場合は「見出し: 値」の縦型（vertical）形式に切り替える
// 呼び出し元: ./MarkdownDisplay.tsx の RenderTable。
// 関連: ./pending-rendered-height.js（ストリーミング中の高さ見積もり。MAX_ROW_LINES を共有）、
// ./osc8.js（端末ハイパーリンク）、./inline-math.js・./latexRenderer.js（インライン数式）。
// 【補足】SGR（Select Graphic Rendition）は `ESC [ … m` 形式の、文字色や太字などを指定する
// ANSI エスケープシーケンス。例: `\x1b[1m` 太字開始、`\x1b[22m` 太字終了、`\x1b[39m` 文字色を既定に戻す。

/** Minimum column width to prevent degenerate layouts （崩れたレイアウトを防ぐための列幅の最小値） */
const MIN_COLUMN_WIDTH = 3;

// MAX_ROW_LINES (the wrap-height threshold that switches a row to the vertical
// layout) is imported from pending-rendered-height so the renderer and the
// pending-height estimator can never disagree on the format decision.
//
// 日本語
// MAX_ROW_LINES（行を縦型レイアウトに切り替える、折り返し後の高さのしきい値）は
// pending-rendered-height から import している。こうすれば、レンダラーとストリーミング中の高さの
// 見積もり処理とで表示形式の判断が食い違うことがない。

/**
 * Below this width the column-aware budget (see `minHorizontalTableWidth`
 * below) is bypassed and we always switch to vertical: even a 1-column
 * table is barely readable horizontally under ~24 cols of content.
 *
 * 日本語
 * この幅未満では、列数を考慮した予算（下の `minHorizontalTableWidth` を参照）を使わず常に縦型に切り替える。
 * 内容の幅が約 24 桁未満だと、1 列の表でさえ横型ではほとんど読めないため。
 */
const ABSOLUTE_MIN_HORIZONTAL_TABLE_WIDTH = 24;

/** Safety margin to account for terminal resize races （端末のサイズ変更と描画の競合を見込んだ安全余白） */
const SAFETY_MARGIN = 4;

const INLINE_MARKDOWN_REGEX = new RegExp(INK_INLINE_MARKDOWN_PATTERN, 'g');

// 【補足】列の寄せ方。Markdown の区切り行 `:---`（左）、`:---:`（中央）、`---:`（右）から決まる。
export type ColumnAlign = 'left' | 'center' | 'right';

// 【補足】TableRenderer の props。headers は見出しセル、rows は各行のセル（列数が足りない行は空文字で補う）、
// contentWidth は使える幅、enableInlineMath は $...$ を数式として描画するか。
interface TableRendererProps {
  headers: string[];
  rows: string[][];
  contentWidth: number;
  /** Per-column alignment parsed from markdown separator line （Markdown の区切り行から解析した列ごとの寄せ方） */
  aligns?: ColumnAlign[];
  enableInlineMath?: boolean;
  /**
   * True while THIS table is still streaming its rows (the frontier). The
   * horizontal-vs-vertical decision is then anchored to the first row so the
   * format cannot flip as later rows arrive; a completed table (false/undefined)
   * — committed, or a mid-content table already closed by following text —
   * measures every row for the most readable layout.
   *
   * 日本語
   * 「この表」がまだ行をストリーミング中（最前線）なら true。その場合、横型か縦型かの判断は最初の行に
   * 固定され、後の行が届いても形式が切り替わらない。完成済みの表（false/undefined。確定済み、または後続の
   * テキストですでに閉じた途中の表）は、最も読みやすいレイアウトにするため全行を測る。
   */
  isStreaming?: boolean;
  /**
   * Maximum rendered text lines the table may occupy. When set (streaming
   * preview) and the fully rendered table exceeds it, output is clipped to
   * `maxHeight - 1` lines plus a cue. Backstop against a wrapped-cell table
   * overflowing the viewport and triggering the scroll-to-top lock.
   *
   * 日本語
   * 表が占めてよい描画後のテキスト行数の上限。指定され（ストリーミング中のプレビュー）、描画した表全体が
   * これを超える場合、出力を `maxHeight - 1` 行に切り詰め、案内の 1 行を加える。セルの折り返しで表が
   * 表示領域をはみ出し、scroll-to-top lock を引き起こすことへの最終防衛策。
   */
  maxHeight?: number;
}

/** Map Ink-compatible named colors to ANSI foreground codes （Ink 互換の色名を ANSI の文字色コードに対応付ける表） */
const INK_COLOR_TO_ANSI: Record<string, number> = {
  black: 30,
  red: 31,
  green: 32,
  yellow: 33,
  blue: 34,
  magenta: 35,
  cyan: 36,
  white: 37,
  gray: 90,
  grey: 90,
  blackbright: 90,
  redbright: 91,
  greenbright: 92,
  yellowbright: 93,
  bluebright: 94,
  magentabright: 95,
  cyanbright: 96,
  whitebright: 97,
};

const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const ESC = '\x1b';

// 【補足】#RGB / #RRGGBB の 16 進カラーは 24 ビットカラー（`ESC[38;2;R;G;Bm`）に、色名は表のコードに変換する。
// 解釈できない色は空文字を返し、呼び出し側は色を付けない。
/** Get raw ANSI foreground color escape (without reset) for re-application （再適用用に、リセットを含まない生の ANSI 文字色エスケープを得る） */
function getColorCode(color: string): string {
  if (!color) return '';
  if (color.startsWith('#')) {
    if (!HEX_COLOR_RE.test(color)) return '';
    const hex =
      color.length === 4
        ? color[1]! + color[1]! + color[2]! + color[2]! + color[3]! + color[3]!
        : color.slice(1);
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    return `\x1b[38;2;${r};${g};${b}m`;
  }
  const code = INK_COLOR_TO_ANSI[color.toLowerCase()];
  if (code !== undefined) return `\x1b[${code}m`;
  return '';
}

/** Apply an Ink-compatible color (hex or named) to text via raw ANSI codes （Ink 互換の色（16 進または色名）を、生の ANSI コードでテキストに適用する） */
function applyColor(text: string, color: string): string {
  const code = getColorCode(color);
  if (!code) return text;
  return `${code}${text}\x1b[39m`;
}

/**
 * Re-apply a color code after any SGR sequence that resets foreground:
 * \x1b[39m (default foreground) and \x1b[0m (full reset).
 *
 * 日本語
 * 文字色をリセットする SGR シーケンス、すなわち \x1b[39m（既定の文字色）と \x1b[0m（全リセット）の後ろに、
 * 色コードを付け直す。
 * 【補足】セル内のコードやリンクが自分の色を閉じると、セル全体の基本色（見出しならリンク色、本文なら主文字色）
 * まで消えてしまうため、閉じた直後に基本色を戻す。
 */
function recolorAfterResets(text: string, colorCode: string): string {
  const fgReset = '\x1b[39m';
  const fullReset = '\x1b[0m';
  return text
    .split(fgReset)
    .join(fgReset + colorCode)
    .split(fullReset)
    .join(fullReset + colorCode);
}

// 【補足】SGR シーケンスのパラメータ（例: "1;38;5;208"）を読み、現在有効な文字色のシーケンスを更新して返す。
// 0（全リセット）/39（既定色）→ 色なし、30〜37/90〜97 → 基本色、38;5;n → 256 色、38;2;r;g;b → 24 ビット色。
// 空のパラメータ（`ESC[m`）は 0 と同じ扱い。preserveForegroundAcrossLineBreaks() から使われる。
function updateActiveForeground(
  activeForeground: string,
  paramsText: string,
): string {
  const params =
    paramsText.length > 0
      ? paramsText.split(';').map((param) => Number(param))
      : [0];
  let foreground = activeForeground;

  for (let index = 0; index < params.length; index++) {
    const code = params[index];
    if (!Number.isFinite(code)) {
      continue;
    }

    if (code === 0 || code === 39) {
      foreground = '';
    } else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
      foreground = `\x1b[${code}m`;
    } else if (code === 38) {
      const mode = params[index + 1];
      if (mode === 5 && Number.isFinite(params[index + 2])) {
        foreground = `\x1b[38;5;${params[index + 2]}m`;
        index += 2;
      } else if (
        mode === 2 &&
        Number.isFinite(params[index + 2]) &&
        Number.isFinite(params[index + 3]) &&
        Number.isFinite(params[index + 4])
      ) {
        foreground = `\x1b[38;2;${params[index + 2]};${params[index + 3]};${params[index + 4]}m`;
        index += 4;
      }
    }
  }

  return foreground;
}

// 【補足】text の index 位置から SGR シーケンス（`ESC [` 数字と `;` … `m`）を読み取る。
// SGR でなければ null。戻り値はシーケンス全体・パラメータ部分・末尾の `m` の位置。
function readSgrSequence(
  text: string,
  index: number,
): { sequence: string; paramsText: string; endIndex: number } | null {
  if (text[index] !== ESC || text[index + 1] !== '[') {
    return null;
  }
  const endIndex = text.indexOf('m', index + 2);
  if (endIndex === -1) {
    return null;
  }
  const paramsText = text.slice(index + 2, endIndex);
  if (!/^[0-9;]*$/.test(paramsText)) {
    return null;
  }
  return {
    sequence: text.slice(index, endIndex + 1),
    paramsText,
    endIndex,
  };
}

// 【補足】折り返し後のテキストで、行をまたぐ文字色を各行で完結させる。色が有効な状態で改行があれば、
// 改行の前で色を閉じ（\x1b[39m）、次の行の先頭で同じ色を開き直す。こうしないと、表の各行の前後に
// 罫線を連結したとき、色が罫線や隣のセルに漏れてしまう。
// 処理: 文字列を SGR シーケンスごとに区切って走査し、区切りの間のテキストの改行を置換しながら、
// updateActiveForeground() で現在の色を追跡する。
function preserveForegroundAcrossLineBreaks(text: string): string {
  let activeForeground = '';
  let result = '';
  let lastIndex = 0;
  let index = 0;

  while (index < text.length) {
    const sgr = readSgrSequence(text, index);
    if (!sgr) {
      index += 1;
      continue;
    }

    const segment = text.slice(lastIndex, index);
    result += activeForeground
      ? segment.replace(/\n/g, `\x1b[39m\n${activeForeground}`)
      : segment;
    result += sgr.sequence;
    activeForeground = updateActiveForeground(activeForeground, sgr.paramsText);
    index = sgr.endIndex + 1;
    lastIndex = index;
  }

  const segment = text.slice(lastIndex);
  result += activeForeground
    ? segment.replace(/\n/g, `\x1b[39m\n${activeForeground}`)
    : segment;
  return result;
}

// 【補足】chalk は端末の色対応を自動判定し、非対応と判断すると装飾を出さない。ここでは常に出力し、
// 最終的な表示は Ink に任せる。終了側は全リセット（0）ではなく装飾ごとの解除コードを使い、他の装飾を壊さない。
/** ANSI text formatting helpers (always produce escape codes, unlike chalk) （ANSI の文字装飾ヘルパー。chalk と違い、常にエスケープコードを出力する） */
const ansiFmt = {
  bold: (t: string) => `\x1b[1m${t}\x1b[22m`,
  italic: (t: string) => `\x1b[3m${t}\x1b[23m`,
  underline: (t: string) => `\x1b[4m${t}\x1b[24m`,
  strikethrough: (t: string) => `\x1b[9m${t}\x1b[29m`,
};

/**
 * Convert inline markdown to ANSI-styled text.
 * Mirrors RenderInline's behavior but outputs strings instead of React nodes.
 *
 * 日本語
 * インライン Markdown を ANSI で装飾したテキストに変換する。
 * RenderInline（InlineMarkdownRenderer.tsx）と同じ振る舞いをするが、React ノードではなく文字列を出力する。
 * 【補足】判定条件（斜体の誤検出防止など）は RenderInline と同じにしてあるので、片方を直したら
 * もう片方も合わせる必要がある。
 */
function renderMarkdownToAnsi(text: string, enableInlineMath = false): string {
  // Capability is stable for the duration of one cell render — read it once
  // here instead of per matched token.
  // ハイパーリンク対応の有無はセル 1 つの描画中に変わらないので、一致したトークンごとではなくここで 1 回だけ読む。
  const canHyperlink = supportsHyperlinks();

  let result = '';
  let lastIndex = 0;

  for (const token of mergeInlineMathMatches(
    text,
    INLINE_MARKDOWN_REGEX,
    enableInlineMath,
  )) {
    const index =
      token.kind === 'math' ? token.span.index : (token.match.index ?? 0);
    const prose = text.slice(lastIndex, index);
    result +=
      token.kind === 'math'
        ? unescapeMarkdownBeforeMath(prose)
        : unescapeMarkdownDollars(prose);

    if (token.kind === 'math') {
      result += applyColor(
        renderInlineLatex(unescapeMarkdownDollars(token.span.content)),
        theme.text.accent,
      );
      lastIndex = index + token.span.raw.length;
      continue;
    }

    const match = token.match;
    const fullMatch = match[0]!;
    let rendered: string | null = null;

    if (
      fullMatch.startsWith('**') &&
      fullMatch.endsWith('**') &&
      fullMatch.length > 4
    ) {
      rendered = ansiFmt.bold(unescapeMarkdownDollars(fullMatch.slice(2, -2)));
    } else if (
      fullMatch.length > 2 &&
      ((fullMatch.startsWith('*') && fullMatch.endsWith('*')) ||
        (fullMatch.startsWith('_') && fullMatch.endsWith('_'))) &&
      !/\w/.test(text.substring(index - 1, index)) &&
      !/\w/.test(
        text.substring(index + fullMatch.length, index + fullMatch.length + 1),
      ) &&
      !/\S[./\\]/.test(text.substring(index - 2, index)) &&
      !/[./\\]\S/.test(
        text.substring(index + fullMatch.length, index + fullMatch.length + 2),
      )
    ) {
      rendered = ansiFmt.italic(
        unescapeMarkdownDollars(fullMatch.slice(1, -1)),
      );
    } else if (
      fullMatch.startsWith('~~') &&
      fullMatch.endsWith('~~') &&
      fullMatch.length > 4
    ) {
      rendered = ansiFmt.strikethrough(
        unescapeMarkdownDollars(fullMatch.slice(2, -2)),
      );
    } else if (
      fullMatch.startsWith('`') &&
      fullMatch.endsWith('`') &&
      fullMatch.length > 1
    ) {
      const codeMatch = fullMatch.match(/^(`+)(.+?)\1$/s);
      if (codeMatch?.[2]) {
        rendered = applyColor(codeMatch[2], theme.text.code);
      }
    } else if (
      fullMatch.startsWith('[') &&
      fullMatch.includes('](') &&
      fullMatch.endsWith(')')
    ) {
      const linkMatch = fullMatch.match(MD_LINK_CAPTURE);
      if (linkMatch) {
        const labelText = unescapeMarkdownDollars(linkMatch[1] ?? '');
        const url = linkMatch[2] ?? '';
        // When OSC 8 wraps, show only the label — long URLs in narrow
        // table cells were the worst offender for layout cluttering, so
        // this matters especially here. Fall back to the legacy
        // `label (url)` rendering when wrapping is off so the cell is
        // byte-identical to today on unsupported terminals / unsafe
        // schemes / whitespace URLs.
        //
        // 日本語
        // OSC 8 で囲む場合はラベルだけを表示する。狭い表のセルに入る長い URL はレイアウトを散らかす
        // 最大の原因だったので、ここでは特に重要。囲まない場合（非対応端末、安全でないスキーム、空白を含む
        // URL）は従来の `label (url)` 形式に戻し、セルの内容が現在とバイト単位で同一になるようにする。
        if (shouldWrapMarkdownLink(url, canHyperlink)) {
          // Strip bidi / C0 / C1 from BOTH the visible label and any URL
          // bytes that end up as visible text (empty-label fallback,
          // deceptive-label `(url)` suffix). The OSC target inside
          // `osc8Open` is already sanitized, but raw `url` reaching the
          // visible region would let U+202E etc. spoof the rendered text.
          //
          // 日本語
          // 表示されるラベルと、表示テキストになる URL のバイト（ラベルが空のときの代替表示や、偽装の
          // 疑いがあるラベルの `(url)` 接尾辞）の「両方」から bidi / C0 / C1 制御文字を取り除く。
          // `osc8Open` 内の OSC のリンク先はすでにサニタイズされているが、生の `url` が表示領域に届くと、
          // U+202E（右から左への上書き）などで表示テキストを偽装できてしまう。
          const safeLabel = sanitizeForOsc(labelText);
          const safeUrl = sanitizeForOsc(url);
          const visibleLabel = applyColor(
            safeLabel || safeUrl,
            theme.text.link,
          );
          const envelope = `${osc8Open(url)}${visibleLabel}${osc8Close()}`;
          // When the label looks like a (mismatched) URL, keep the `(url)`
          // suffix so the user can see where the click actually goes — same
          // mitigation as the React renderer.
          // ラベルが（リンク先と食い違う）URL のように見える場合は `(url)` 接尾辞を残し、クリックで実際に
          // どこへ行くのかユーザーが確認できるようにする。React 版レンダラーと同じ対策。
          rendered = labelMayDeceive(safeLabel, safeUrl)
            ? `${envelope} ${applyColor(`(${safeUrl})`, theme.text.link)}`
            : envelope;
        } else {
          rendered = `${labelText} ${applyColor(`(${url})`, theme.text.link)}`;
        }
      }
    } else if (
      fullMatch.startsWith('<u>') &&
      fullMatch.endsWith('</u>') &&
      fullMatch.length > 7
    ) {
      rendered = ansiFmt.underline(
        unescapeMarkdownDollars(fullMatch.slice(3, -4)),
      );
    } else if (/^https?:\/\//.test(fullMatch)) {
      // 【補足】生の URL。表示はそのまま、OSC 8 のリンク先だけ末尾の句読点を取り除く（RenderInline と同じ）。
      const visible = applyColor(fullMatch, theme.text.link);
      if (canHyperlink) {
        const trimmedUrl = trimTrailingUrlPunctuation(
          fullMatch,
          text[index + fullMatch.length],
        );
        rendered = isSafeOscScheme(trimmedUrl)
          ? `${osc8Open(trimmedUrl)}${visible}${osc8Close()}`
          : visible;
      } else {
        rendered = visible;
      }
    }

    result += rendered ?? unescapeMarkdownDollars(fullMatch);
    lastIndex = index + fullMatch.length;
  }

  result += unescapeMarkdownDollars(text.slice(lastIndex));
  return result;
}

/**
 * Pad `content` to `targetWidth` according to alignment.
 * `displayWidth` is the visible width of `content` — caller computes this
 * via stringWidth so ANSI codes in `content` don't affect padding.
 *
 * 日本語
 * 寄せ方に従って `content` を `targetWidth` まで空白で埋める。
 * `displayWidth` は `content` の見た目の幅。`content` 内の ANSI コードが埋める量に影響しないよう、
 * 呼び出し側が stringWidth で計算して渡す。
 * 【補足】中央寄せで余りが奇数のときは、右側の空白が 1 つ多くなる。
 */
function padAligned(
  content: string,
  displayWidth: number,
  targetWidth: number,
  align: ColumnAlign,
): string {
  const padding = Math.max(0, targetWidth - displayWidth);
  if (align === 'center') {
    const leftPad = Math.floor(padding / 2);
    return ' '.repeat(leftPad) + content + ' '.repeat(padding - leftPad);
  }
  if (align === 'right') {
    return ' '.repeat(padding) + content;
  }
  // left (default)
  // 左寄せ（既定）
  return content + ' '.repeat(padding);
}

/**
 * Wrap text to fit within a given width, returning array of lines.
 * ANSI-aware: preserves styling across line breaks.
 *
 * 日本語
 * テキストを指定した幅に収まるよう折り返し、行の配列を返す。
 * ANSI を考慮し、改行をまたいでも装飾を保つ。
 * 【補足】hard=false なら単語の途中では折り返さない（長い単語ははみ出す）。列幅が最長の単語より狭い場合は
 * 呼び出し側が hard=true を指定し、単語の途中でも強制的に折り返す。
 */
function wrapText(
  text: string,
  width: number,
  options?: { hard?: boolean },
): string[] {
  if (width <= 0) return [text];
  const trimmedText = text.trimEnd();
  const wrapped = wrapAnsi(trimmedText, width, {
    hard: options?.hard ?? false,
    trim: false,
    wordWrap: true,
  });
  const lines = preserveForegroundAcrossLineBreaks(wrapped).split('\n');
  // Trim trailing empty lines (wrap-ansi artifacts) but preserve internal ones
  // 末尾の空行（wrap-ansi が生む副産物）は取り除くが、途中の空行は残す
  while (lines.length > 1 && lines[lines.length - 1]!.length === 0) {
    lines.pop();
  }
  return lines.length > 0 ? lines : [''];
}

/**
 * Custom table renderer for markdown tables.
 *
 * Builds the table as pure ANSI strings (like Claude Code does)
 * to prevent Ink from inserting mid-row line breaks.
 *
 * Improvements over original:
 * 1. ANSI-aware + CJK-aware column width calculation via stringWidth
 * 2. Cell content wraps (multi-line) instead of truncation
 * 3. Supports left/center/right alignment from markdown separator markers
 * 4. Vertical fallback format when rows would be too tall
 * 5. Safety check against terminal resize races
 *
 * 日本語
 * Markdown の表のための独自の表レンダラー。
 *
 * Ink が行の途中に改行を挿入しないよう、（Claude Code と同様に）表を純粋な ANSI 文字列として組み立てる。
 *
 * 元の実装からの改善点:
 * 1. stringWidth による、ANSI と CJK を考慮した列幅の計算
 * 2. セルの内容を切り捨てずに（複数行へ）折り返す
 * 3. Markdown の区切り記号による左・中央・右寄せに対応
 * 4. 行が高くなりすぎる場合は縦型の形式にフォールバック
 * 5. 端末のサイズ変更との競合に対する安全確認
 */
export const TableRenderer: React.FC<TableRendererProps> = ({
  headers,
  rows,
  contentWidth,
  aligns,
  enableInlineMath = false,
  isStreaming = false,
  maxHeight,
}) => {
  const colCount = headers.length;

  // Empty table — nothing to render
  // 空の表 — 描画するものがない
  if (colCount === 0) {
    return <Box />;
  }

  // Clip the fully-rendered table to `maxHeight` text lines (streaming preview
  // backstop). Operates on the final joined string so it is exact for wrapped
  // rows and the vertical fallback alike.
  //
  // 日本語
  // 描画し終えた表を `maxHeight` 行のテキストに切り詰める（ストリーミング中プレビューの最終防衛策）。
  // 最終的に連結した文字列に対して処理するので、折り返した行でも縦型のフォールバックでも正確に働く。
  const clampToMaxHeight = (text: string): string => {
    if (maxHeight === undefined) return text;
    const all = text.split('\n');
    if (all.length <= maxHeight) return text;
    const kept = all.slice(0, Math.max(1, maxHeight - 1));
    kept.push(applyColor('… more rows streaming …', theme.text.secondary));
    return kept.join('\n');
  };

  // ── Precompute per-cell metrics to avoid repeated renderMarkdownToAnsi calls ──
  // ── renderMarkdownToAnsi の繰り返し呼び出しを避けるため、セルごとの測定値を先に計算する ──
  // 【補足】rendered は ANSI 装飾済みの文字列、renderedWidth は装飾を除いた表示幅、
  // minWordWidth は最も幅の広い単語の幅（その列をこれ以上狭くすると単語が割れる幅。最小 MIN_COLUMN_WIDTH）。
  const computeMetrics = (text: string) => {
    const rendered = renderMarkdownToAnsi(text, enableInlineMath);
    const visible = stripAnsi(rendered);
    const words = visible.split(/\s+/).filter((w) => w.length > 0);
    return {
      rendered,
      renderedWidth: getCachedStringWidth(visible),
      minWordWidth:
        words.length > 0
          ? Math.max(
              ...words.map((w) => getCachedStringWidth(w)),
              MIN_COLUMN_WIDTH,
            )
          : MIN_COLUMN_WIDTH,
    };
  };

  const headerMetrics = headers.map((h) => computeMetrics(h));
  const rowMetrics = rows.map((row) =>
    Array.from({ length: colCount }, (_, i) => computeMetrics(row[i] || '')),
  );

  // 【補足】Array.from({ length: colCount }, …) で列数ぶんの配列を作り、セルが足りない行は '' で補う。
  // ── Step 1: Calculate min (longest word) and ideal (full content) widths ──
  // ── 手順 1: 列ごとの最小幅（最長の単語）と理想幅（内容全体）を計算する ──
  const minColumnWidths = headers.map((_, colIndex) => {
    let maxMin = headerMetrics[colIndex]!.minWordWidth;
    for (const row of rowMetrics) {
      maxMin = Math.max(maxMin, row[colIndex]!.minWordWidth);
    }
    return maxMin;
  });

  const idealWidths = headers.map((_, colIndex) => {
    let maxIdeal = Math.max(
      headerMetrics[colIndex]!.renderedWidth,
      MIN_COLUMN_WIDTH,
    );
    for (const row of rowMetrics) {
      maxIdeal = Math.max(maxIdeal, row[colIndex]!.renderedWidth);
    }
    return maxIdeal;
  });

  // ── Step 2: Calculate available space ──
  // Border overhead: │ content │ content │ = 1 + (width + 3) per column.
  // NOTE: this value is reused below in the horizontal-vs-vertical threshold
  // (`minHorizontalTableWidth`). Any change to this formula will silently
  // shift the layout threshold — adjust both call sites together.
  //
  // 日本語
  // ── 手順 2: 使える幅を計算する ──
  // 罫線による余分な幅: │ 内容 │ 内容 │ = 1 + 列ごとに（幅 + 3）。
  // 注意: この値は下の横型/縦型のしきい値（`minHorizontalTableWidth`）でも再利用している。この式を変えると
  // レイアウトのしきい値も黙ってずれるので、両方の使用箇所をまとめて調整すること。
  // 【補足】列ごとの +3 は「左の空白 1 + 右の空白 1 + 区切りの │ 1」、先頭の +1 は左端の │。
  const borderOverhead = 1 + colCount * 3;
  const availableWidth = Math.max(
    contentWidth - borderOverhead - SAFETY_MARGIN,
    colCount * MIN_COLUMN_WIDTH,
  );

  // ── Step 3: Calculate column widths that fit available space ──
  // ── 手順 3: 使える幅に収まる列幅を計算する ──
  // 【補足】3 段階:
  //   (a) 理想幅の合計が収まる → 理想幅をそのまま使う（折り返しなし）。
  //   (b) 最小幅の合計なら収まる → 最小幅を基準に、余った幅を「理想幅 − 最小幅」の比率で各列に配分する。
  //   (c) 最小幅でも収まらない → 最小幅を比例縮小し、単語の途中でも強制的に折り返す（needsHardWrap）。
  //       MIN_COLUMN_WIDTH の下限で合計が超えた分は、最も広い列から順に削る。
  const totalMin = minColumnWidths.reduce((sum, w) => sum + w, 0);
  const totalIdeal = idealWidths.reduce((sum, w) => sum + w, 0);

  let needsHardWrap = false;
  let columnWidths: number[];

  if (totalIdeal <= availableWidth) {
    columnWidths = idealWidths;
  } else if (totalMin <= availableWidth) {
    const extraSpace = availableWidth - totalMin;
    const overflows = idealWidths.map(
      (ideal, i) => ideal - minColumnWidths[i]!,
    );
    const totalOverflow = overflows.reduce((sum, o) => sum + o, 0);

    columnWidths = minColumnWidths.map((min, i) => {
      if (totalOverflow === 0) return min;
      const extra = Math.floor((overflows[i]! / totalOverflow) * extraSpace);
      return min + extra;
    });
  } else {
    needsHardWrap = true;
    const scaleFactor = availableWidth / totalMin;
    columnWidths = minColumnWidths.map((w) =>
      Math.max(Math.floor(w * scaleFactor), MIN_COLUMN_WIDTH),
    );
    // Post-pass: MIN_COLUMN_WIDTH floor can push sum over availableWidth.
    // Shave wider columns until the total fits.
    // 後処理: MIN_COLUMN_WIDTH の下限のせいで合計が availableWidth を超えることがある。
    // 合計が収まるまで、幅の広い列から削る。
    let excess = columnWidths.reduce((s, w) => s + w, 0) - availableWidth;
    while (excess > 0) {
      const maxW = Math.max(...columnWidths);
      if (maxW <= MIN_COLUMN_WIDTH) break;
      const idx = columnWidths.indexOf(maxW);
      const reduction = Math.min(excess, maxW - MIN_COLUMN_WIDTH);
      columnWidths[idx] = maxW - reduction;
      excess -= reduction;
    }
  }

  // ── Step 4: Check max row lines to decide vertical fallback ──
  // While STREAMING (isStreaming), measure only the header + the FIRST data row.
  // Using every row lets a later, taller row push maxRowLines over the threshold
  // and flip an already-horizontal table to vertical mid-stream — a visible
  // format change. The first row is representative for the common case, so
  // anchoring to it keeps the format stable as rows stream in. A COMPLETED table
  // (committed, or a mid-content table already closed by text) has all its rows
  // and no flip concern, so it measures EVERY row for the most readable layout (a
  // short first row followed by tall rows still goes vertical). Column WIDTHS
  // always track all rows (redraw-on-wider is unchanged); only the
  // horizontal-vs-vertical CHOICE is anchored to the first row while streaming.
  //
  // 日本語
  // ── 手順 4: 行の最大行数を調べ、縦型にフォールバックするか決める ──
  // ストリーミング中（isStreaming）は、見出しと「最初の」データ行だけを測る。全行を使うと、後から届いた
  // 背の高い行が maxRowLines をしきい値より上に押し上げ、すでに横型で表示中の表をストリーミングの途中で
  // 縦型に切り替えてしまう（目に見える形式の変化）。一般的なケースでは最初の行が代表として十分なので、
  // それに固定することで、行が流れてきても形式が安定する。完成済みの表（確定済み、またはテキストで閉じた
  // 途中の表）は全行がそろっていて切り替わりの心配がないので、最も読みやすいレイアウトにするため「全行」を
  // 測る（短い最初の行の後に背の高い行が続く場合はやはり縦型になる）。列の「幅」は常に全行に追従する
  // （より広い行で描き直す動作は変わらない）。ストリーミング中に最初の行へ固定するのは、横型か縦型かの
  // 「選択」だけである。
  function calculateMaxRowLines(): number {
    let maxLines = 1;
    const rowsToMeasure = isStreaming ? rowMetrics.slice(0, 1) : rowMetrics;
    for (let i = 0; i < colCount; i++) {
      const headerWrapped = wrapText(
        headerMetrics[i]!.rendered,
        columnWidths[i]!,
        {
          hard: needsHardWrap,
        },
      );
      maxLines = Math.max(maxLines, headerWrapped.length);
    }
    for (const row of rowsToMeasure) {
      for (let i = 0; i < colCount; i++) {
        const cellWrapped = wrapText(row[i]!.rendered, columnWidths[i]!, {
          hard: needsHardWrap,
        });
        maxLines = Math.max(maxLines, cellWrapped.length);
      }
    }
    return maxLines;
  }

  const maxRowLines = calculateMaxRowLines();
  // Column-aware horizontal-vs-vertical decision: a horizontal table needs
  // at least `MIN_COLUMN_WIDTH` per column plus the border overhead computed
  // above, with a safety margin. This avoids the prior fixed 60-col floor
  // that forced vertical mode for a 2-col table on a 50-col terminal even
  // when content fit comfortably. The downstream `maxLineWidth` safety
  // check still catches content that would actually overflow.
  //
  // 日本語
  // 列数を考慮した横型/縦型の判断: 横型の表には、列ごとに最低 `MIN_COLUMN_WIDTH` と、上で計算した罫線分の幅、
  // さらに安全余白が必要である。これにより、以前の固定の 60 桁という下限（内容が十分収まる場合でも、
  // 50 桁の端末で 2 列の表を縦型にしてしまっていた）を避ける。実際にはみ出す内容は、後段の
  // `maxLineWidth` による安全確認で引き続き捕捉される。
  const minHorizontalTableWidth = Math.max(
    ABSOLUTE_MIN_HORIZONTAL_TABLE_WIDTH,
    colCount * MIN_COLUMN_WIDTH + borderOverhead + SAFETY_MARGIN,
  );
  // The horizontal-vs-vertical decision is the SAME while streaming and once
  // committed, so a table never flips format mid-stream (which reads as a jump).
  // A zero-row table is the live streaming header box: never vertical — the
  // vertical fallback iterates the rows and with none would render an empty
  // string (a blank box) on a narrow terminal where the width trigger fires.
  //
  // The vertical trigger is anchored to the header + first row (see
  // calculateMaxRowLines) so appending rows does not flip the format. Residual
  // corner: a very wide later row can force a proportional column shrink that
  // re-wraps the first row taller; that is rare and only for genuinely
  // overflowing tables, where vertical is the right call anyway.
  //
  // 日本語
  // 横型か縦型かの判断はストリーミング中も確定後も「同じ」であり、表がストリーミングの途中で形式を
  // 切り替える（表示が跳ねたように見える）ことはない。データ行が 0 の表はストリーミング中の見出しだけの箱であり、
  // 決して縦型にしない。縦型のフォールバックは行を順に処理するので、行が無いと、幅による切り替え条件が
  // 成立する狭い端末で空文字列（空白の箱）を描画してしまうため。
  //
  // 縦型への切り替え条件は見出しと最初の行に固定されている（calculateMaxRowLines を参照）ので、行を追加しても
  // 形式は切り替わらない。残る例外: 後の行が非常に幅広いと列幅の比例縮小が起き、最初の行がより高く折り返される
  // ことがある。これはまれで、本当にはみ出す表に限られ、その場合はいずれにせよ縦型が正しい選択である。
  const useVerticalFormat =
    rowMetrics.length > 0 &&
    (contentWidth < minHorizontalTableWidth || maxRowLines > MAX_ROW_LINES);

  // ── Helper: Get alignment for a column ──
  // ── 補助: 列の寄せ方を得る（指定が無ければ左寄せ）──
  const getAlign = (colIndex: number): ColumnAlign =>
    aligns?.[colIndex] ?? 'left';

  // ── Build horizontal border as pure string ──
  // ── 横方向の罫線を純粋な文字列として組み立てる ──
  // 【補足】type に応じて左端・横線・交点・右端の文字を選ぶ。各列は「幅 + 左右の空白 2」ぶんの横線。
  function renderBorderLine(type: 'top' | 'middle' | 'bottom'): string {
    const [left, mid, cross, right] = {
      top: ['┌', '─', '┬', '┐'],
      middle: ['├', '─', '┼', '┤'],
      bottom: ['└', '─', '┴', '┘'],
    }[type] as [string, string, string, string];

    let line = left;
    columnWidths.forEach((width, colIndex) => {
      line += mid.repeat(width + 2);
      line += colIndex < columnWidths.length - 1 ? cross : right;
    });
    return applyColor(line, theme.border.default);
  }

  // ── Build row lines as pure strings ──
  // renderedCells: pre-rendered ANSI text for each column (already colCount-normalized)
  // ── 1 行分（折り返しで複数の表示行になりうる）を純粋な文字列として組み立てる ──
  // renderedCells: 列ごとに事前に描画した ANSI テキスト（列数はすでに colCount にそろえてある）
  // 【補足】各セルを列幅で折り返し、最も行数の多いセルに高さを合わせる。短いセルは上下中央に配置する。
  function renderRowLines(
    renderedCells: string[],
    isHeader: boolean,
  ): string[] {
    const cellLines = renderedCells.map((cell, colIndex) =>
      wrapText(cell, columnWidths[colIndex]!, { hard: needsHardWrap }),
    );

    const maxLines = Math.max(...cellLines.map((l) => l.length), 1);
    // Vertical centering offset per cell
    // セルごとの上下中央寄せのオフセット（上に空ける行数）
    const offsets = cellLines.map((l) => Math.floor((maxLines - l.length) / 2));

    const borderPipe = applyColor('│', theme.border.default);
    const result: string[] = [];
    for (let lineIdx = 0; lineIdx < maxLines; lineIdx++) {
      let line = borderPipe;
      for (let colIndex = 0; colIndex < colCount; colIndex++) {
        const lines = cellLines[colIndex]!;
        const offset = offsets[colIndex]!;
        const contentLineIdx = lineIdx - offset;
        const lineText =
          contentLineIdx >= 0 && contentLineIdx < lines.length
            ? lines[contentLineIdx]!
            : '';

        const width = columnWidths[colIndex]!;
        const displayWidth = getCachedStringWidth(stripAnsi(lineText));
        // Respect explicit alignment; default headers to center when unspecified
        // 明示された寄せ方を尊重する。指定が無ければ見出しは中央、本文は左寄せにする
        const align =
          aligns?.[colIndex] != null
            ? getAlign(colIndex)
            : isHeader
              ? 'center'
              : 'left';
        const padded = padAligned(lineText, displayWidth, width, align);

        // Re-apply base color after any SGR reset (\x1b[39m or \x1b[0m)
        // SGR のリセット（\x1b[39m または \x1b[0m）の後ろで基本色を付け直す
        // 【補足】見出しはリンク色 + 太字、本文は主文字色。主文字色が ANSI に変換できない場合は色を付けない。
        if (isHeader) {
          const linkCode = getColorCode(theme.text.link);
          const recolored = linkCode
            ? recolorAfterResets(padded, linkCode)
            : padded;
          const styledPadded = applyColor(
            ansiFmt.bold(recolored),
            theme.text.link,
          );
          line += ' ' + styledPadded + ' ' + borderPipe;
        } else {
          const primaryCode = getColorCode(theme.text.primary);
          const recolored = primaryCode
            ? recolorAfterResets(padded, primaryCode)
            : padded;
          const styledCell = primaryCode
            ? applyColor(recolored, theme.text.primary)
            : recolored;
          line += ' ' + styledCell + ' ' + borderPipe;
        }
      }
      result.push(line);
    }
    return result;
  }

  // ── Vertical format (key-value pairs) for narrow terminals ──
  // ── 狭い端末向けの縦型形式（キーと値の組）──
  // 【補足】出力例:
  //   名前: Alice
  //   年齢: 30
  //   ────────
  //   名前: Bob
  //   ...
  // 行の間には最大 40 桁の区切り線を入れる。値の中の改行や連続する空白は 1 つの空白にまとめる。
  function renderVerticalFormat(): string {
    const lines: string[] = [];
    const separatorWidth = Math.max(Math.min(contentWidth - 1, 40), 0);
    const separator = separatorWidth > 0 ? '─'.repeat(separatorWidth) : '';

    rowMetrics.forEach((row, rowIndex) => {
      if (rowIndex > 0) {
        lines.push(separator);
      }
      for (let colIndex = 0; colIndex < colCount; colIndex++) {
        const rawLabel = headers[colIndex] ?? `Column ${colIndex + 1}`;
        const label = renderMarkdownToAnsi(rawLabel, enableInlineMath);
        const value = row[colIndex]!.rendered.trim()
          .replace(/\n+/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();

        const linkCode = getColorCode(theme.text.link);
        const recoloredLabel = linkCode
          ? recolorAfterResets(`${label}:`, linkCode)
          : `${label}:`;
        const primaryCode = getColorCode(theme.text.primary);
        const styledValue = primaryCode
          ? applyColor(
              recolorAfterResets(value, primaryCode),
              theme.text.primary,
            )
          : value;
        lines.push(
          `${applyColor(ansiFmt.bold(recoloredLabel), theme.text.link)} ${styledValue}`,
        );
      }
    });
    return lines.join('\n');
  }

  // ── Choose format ──
  // ── 形式を選ぶ ──
  if (useVerticalFormat) {
    return (
      <Box marginY={1}>
        <Text>{clampToMaxHeight(renderVerticalFormat())}</Text>
      </Box>
    );
  }

  // ── Build the complete horizontal table as strings ──
  // ── 横型の表全体を文字列として組み立てる ──
  const headerRendered = headerMetrics.map((m) => m.rendered);
  const tableLines: string[] = [];
  tableLines.push(renderBorderLine('top'));
  tableLines.push(...renderRowLines(headerRendered, true));
  // With no data rows yet (a live table whose first row is still streaming),
  // skip the header/body divider so the box reads as a clean header — otherwise
  // the divider stacked directly on the bottom border looks like an empty row.
  // データ行がまだ無い場合（最初の行をストリーミング中のライブの表）は、見出しと本文の間の区切り線を省き、
  // 箱がすっきりした見出しとして見えるようにする。そうしないと、区切り線が下端の罫線の真上に重なり、
  // 空の行のように見える。
  if (rowMetrics.length > 0) {
    tableLines.push(renderBorderLine('middle'));
    rowMetrics.forEach((row, rowIndex) => {
      tableLines.push(
        ...renderRowLines(
          row.map((m) => m.rendered),
          false,
        ),
      );
      if (rowIndex < rows.length - 1) {
        tableLines.push(renderBorderLine('middle'));
      }
    });
  }
  tableLines.push(renderBorderLine('bottom'));

  // ── Safety check: verify no line exceeds content width ──
  // ── 安全確認: どの行も内容の幅を超えていないことを確かめる ──
  const maxLineWidth = Math.max(
    ...tableLines.map((line) => getCachedStringWidth(stripAnsi(line))),
  );
  if (rowMetrics.length > 0 && maxLineWidth > contentWidth - SAFETY_MARGIN) {
    // Fallback to vertical format to prevent terminal resize flicker. Skipped
    // for a zero-row streaming header box: the vertical format iterates the
    // rows and would render an empty string (a blank box). Better to keep the
    // horizontal header — even if it slightly overflows a very narrow terminal
    // — than to make the box the PR draws immediately vanish.
    //
    // 日本語
    // 端末のサイズ変更時のちらつきを防ぐため縦型形式にフォールバックする。データ行が 0 のストリーミング中の
    // 見出しだけの箱では行わない。縦型形式は行を順に処理するので、空文字列（空白の箱）を描画してしまう。
    // 非常に狭い端末で少しはみ出すとしても、横型の見出しを残すほうが、この PR が描画する箱をすぐに
    // 消してしまうよりよい。
    return (
      <Box marginY={1}>
        <Text>{clampToMaxHeight(renderVerticalFormat())}</Text>
      </Box>
    );
  }

  // Render as a single Text block to prevent Ink wrapping mid-row
  // Ink が行の途中で折り返さないよう、1 つの Text ブロックとして描画する
  return (
    <Box flexDirection="column" marginY={1}>
      <Text>{clampToMaxHeight(tableLines.join('\n'))}</Text>
    </Box>
  );
};
