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
 * SGR (Select Graphic Rendition) Parser
 *
 * Parses SGR parameters and applies them to a TextStyle.
 * Handles both semicolon (;) and colon (:) separated parameters.
 */
// 表示属性を選ぶ SGR のパラメーターを解析し、TextStyle に適用する。
// セミコロン区切りとコロン区切りの両方を扱う。
//
// 【補足】このファイルの役割: 'ESC [ ... m' の「...」部分（例: '1;31' や '38;2;255;0;0'）を解釈し、
// 現在のテキストスタイル（TextStyle）に適用した新しいスタイルを返す。
// 呼び出し元: packages/harness/cli/src/ink/termio/parser.ts の Parser（SGR シーケンスを受け取るたびに applySGR() を呼ぶ）。

import type { NamedColor, TextStyle, UnderlineStyle } from './types.js';
import { defaultStyle } from './types.js';

// 【補足】SGR 30〜37 / 40〜47 が先頭 8 色、90〜97 / 100〜107 が明るい 8 色（配列の後半、インデックス + 8）に対応する。
const NAMED_COLORS: NamedColor[] = [
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite',
];

// 【補足】拡張下線 'ESC [ 4:N m' の N（0〜5）に対応する下線の種類（none/一重/二重/波線/点線/破線）。
const UNDERLINE_STYLES: UnderlineStyle[] = [
  'none',
  'single',
  'double',
  'curly',
  'dotted',
  'dashed',
];

// 【補足】1 つのパラメーター。value は主値、subparams はコロン区切りの副値、colon はコロン形式だったかどうか。
// 例: '38:2::255:0:0' → { value: 38, subparams: [2, 255, 0, 0], colon: true }（空の副値は捨てられる）。
type Param = { value: number | null; subparams: number[]; colon: boolean };

// 【補足】パラメーター文字列を 1 文字ずつ走査する小さな状態機械（state machine）。
// ';' で次のパラメーターへ、':' で副値モードへ移る。ループを str.length まで回し、末尾（c === undefined）を ';' と同様に扱って最後の値を確定する。
// 空文字列（'ESC [ m'）は SGR 0（リセット）と同じ意味なので value: 0 を返す。
function parseParams(str: string): Param[] {
  if (str === '') return [{ value: 0, subparams: [], colon: false }];

  const result: Param[] = [];
  let current: Param = { value: null, subparams: [], colon: false };
  let num = '';
  let inSub = false;

  for (let i = 0; i <= str.length; i++) {
    const c = str[i];
    if (c === ';' || c === undefined) {
      const n = num === '' ? null : parseInt(num, 10);
      if (inSub) {
        if (n !== null) current.subparams.push(n);
      } else {
        current.value = n;
      }
      result.push(current);
      current = { value: null, subparams: [], colon: false };
      num = '';
      inSub = false;
    } else if (c === ':') {
      const n = num === '' ? null : parseInt(num, 10);
      if (!inSub) {
        current.value = n;
        current.colon = true;
        inSub = true;
      } else {
        if (n !== null) current.subparams.push(n);
      }
      num = '';
    } else if (c >= '0' && c <= '9') {
      num += c;
    }
  }
  return result;
}

// 【補足】拡張色（38=前景、48=背景、58=下線色）の色指定を解釈する。2 つの書式に対応する:
// - コロン形式: '38:5:N'（256 色）、'38:2:R:G:B' または '38:2:色空間ID:R:G:B'（24 ビット色、副値が 5 個なら先頭の色空間 ID を飛ばす）
// - セミコロン形式: '38;5;N'、'38;2;R;G;B'（後続のパラメーターを読む）
// 戻り値は { index }（パレット番号）か { r, g, b }、解釈できなければ null。
function parseExtendedColor(
  params: Param[],
  idx: number,
): { r: number; g: number; b: number } | { index: number } | null {
  const p = params[idx];
  if (!p) return null;

  if (p.colon && p.subparams.length >= 1) {
    if (p.subparams[0] === 5 && p.subparams.length >= 2) {
      return { index: p.subparams[1]! };
    }
    if (p.subparams[0] === 2 && p.subparams.length >= 4) {
      const off = p.subparams.length >= 5 ? 1 : 0;
      return {
        r: p.subparams[1 + off]!,
        g: p.subparams[2 + off]!,
        b: p.subparams[3 + off]!,
      };
    }
  }

  const next = params[idx + 1];
  if (!next) return null;
  if (
    next.value === 5 &&
    params[idx + 2]?.value !== null &&
    params[idx + 2]?.value !== undefined
  ) {
    return { index: params[idx + 2]!.value! };
  }
  if (next.value === 2) {
    const r = params[idx + 2]?.value;
    const g = params[idx + 3]?.value;
    const b = params[idx + 4]?.value;
    if (
      r !== null &&
      r !== undefined &&
      g !== null &&
      g !== undefined &&
      b !== null &&
      b !== undefined
    ) {
      return { r, g, b };
    }
  }
  return null;
}

// 【補足】引数の style は変更せず、スプレッド構文 `{ ...style }` で浅いコピーを作ってから書き換えて返す（イミュータブルな更新）。
// パラメーターを先頭から順に処理し、コードごとに属性を設定/解除する。未知のコードは無視して次へ進む。
export function applySGR(paramStr: string, style: TextStyle): TextStyle {
  const params = parseParams(paramStr);
  let s = { ...style };
  let i = 0;

  while (i < params.length) {
    const p = params[i]!;
    const code = p.value ?? 0;

    if (code === 0) {
      s = defaultStyle();
      i++;
      continue;
    }
    if (code === 1) {
      s.bold = true;
      i++;
      continue;
    }
    if (code === 2) {
      s.dim = true;
      i++;
      continue;
    }
    if (code === 3) {
      s.italic = true;
      i++;
      continue;
    }
    if (code === 4) {
      s.underline = p.colon
        ? (UNDERLINE_STYLES[p.subparams[0]!] ?? 'single')
        : 'single';
      i++;
      continue;
    }
    if (code === 5 || code === 6) {
      s.blink = true;
      i++;
      continue;
    }
    if (code === 7) {
      s.inverse = true;
      i++;
      continue;
    }
    if (code === 8) {
      s.hidden = true;
      i++;
      continue;
    }
    if (code === 9) {
      s.strikethrough = true;
      i++;
      continue;
    }
    if (code === 21) {
      s.underline = 'double';
      i++;
      continue;
    }
    if (code === 22) {
      s.bold = false;
      s.dim = false;
      i++;
      continue;
    }
    if (code === 23) {
      s.italic = false;
      i++;
      continue;
    }
    if (code === 24) {
      s.underline = 'none';
      i++;
      continue;
    }
    if (code === 25) {
      s.blink = false;
      i++;
      continue;
    }
    if (code === 27) {
      s.inverse = false;
      i++;
      continue;
    }
    if (code === 28) {
      s.hidden = false;
      i++;
      continue;
    }
    if (code === 29) {
      s.strikethrough = false;
      i++;
      continue;
    }
    if (code === 53) {
      s.overline = true;
      i++;
      continue;
    }
    if (code === 55) {
      s.overline = false;
      i++;
      continue;
    }

    if (code >= 30 && code <= 37) {
      s.fg = { type: 'named', name: NAMED_COLORS[code - 30]! };
      i++;
      continue;
    }
    if (code === 39) {
      s.fg = { type: 'default' };
      i++;
      continue;
    }
    if (code >= 40 && code <= 47) {
      s.bg = { type: 'named', name: NAMED_COLORS[code - 40]! };
      i++;
      continue;
    }
    if (code === 49) {
      s.bg = { type: 'default' };
      i++;
      continue;
    }
    if (code >= 90 && code <= 97) {
      s.fg = { type: 'named', name: NAMED_COLORS[code - 90 + 8]! };
      i++;
      continue;
    }
    if (code >= 100 && code <= 107) {
      s.bg = { type: 'named', name: NAMED_COLORS[code - 100 + 8]! };
      i++;
      continue;
    }

    if (code === 38) {
      const c = parseExtendedColor(params, i);
      if (c) {
        s.fg =
          'index' in c
            ? { type: 'indexed', index: c.index }
            : { type: 'rgb', ...c };
        // 【補足】消費したパラメーター数だけ進める。コロン形式は 1 個にまとまっているので 1、
        // セミコロン形式は '38;5;N' なら 3 個、'38;2;R;G;B' なら 5 個。
        i += p.colon ? 1 : 'index' in c ? 3 : 5;
        continue;
      }
    }
    if (code === 48) {
      const c = parseExtendedColor(params, i);
      if (c) {
        s.bg =
          'index' in c
            ? { type: 'indexed', index: c.index }
            : { type: 'rgb', ...c };
        i += p.colon ? 1 : 'index' in c ? 3 : 5;
        continue;
      }
    }
    if (code === 58) {
      const c = parseExtendedColor(params, i);
      if (c) {
        s.underlineColor =
          'index' in c
            ? { type: 'indexed', index: c.index }
            : { type: 'rgb', ...c };
        i += p.colon ? 1 : 'index' in c ? 3 : 5;
        continue;
      }
    }
    if (code === 59) {
      s.underlineColor = { type: 'default' };
      i++;
      continue;
    }

    i++;
  }
  return s;
}
