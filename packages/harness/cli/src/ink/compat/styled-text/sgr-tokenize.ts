/**
 * SGR text tokenizer — converts an ANSI-styled string into a stream of
 * character and escape-sequence tokens, then builds a StyledLine from them.
 *
 * Ported from @jrichman/ink@6.6.7 build/tokenize.js to standalone TypeScript.
 * Origin licence: MIT (Copyright (c) Vadym Demedes <vadimdemedes@hey.com>)
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 *
 * Note: This is the *render-side* tokenizer (styled text → StyledLine).
 *       It is entirely separate from packages/cli/src/ink/termio/tokenize.ts
 *       which handles *input-side* keyboard escape sequences.
 */

// 日本語（上のヘッダーコメントの訳）
// SGR テキストのトークナイザー。ANSI 書式付き文字列を「文字トークン」と
// 「エスケープシーケンストークン」の列に変換し、そこから StyledLine を組み立てる。
// @jrichman/ink@6.6.7 の build/tokenize.js を単独の TypeScript に移植したもの
// （元のライセンスは MIT。全文は packages/cli/src/ink/LICENSE を参照）。
// 注意: これは「描画側」のトークナイザー（書式付きテキスト → StyledLine）であり、
// 「入力側」のキーボードエスケープシーケンスを扱う packages/cli/src/ink/termio/tokenize.ts
// とはまったく別物である。
//
// 【補足】このファイルの役割:
// - tokenize(): 文字列を AnsiToken / ControlToken / CharToken の配列に分解する。
// - styledLineFromTokens(): トークン列を走査して「現在の書式状態」を追跡し、
//   1 文字ずつ書式付きで StyledLine に積む（styled-line.ts）。
// - styledLineToString(): StyledLine を最小限のエスケープコードで文字列に戻す。
// 主な呼び出し元: 同ディレクトリの measure.ts の toStyledCharacters()
// （tokenize + styledLineFromTokens）と、compat/styled-text.ts 経由で
// styledLineToString() を使う src/ui/utils/TableRenderer.tsx（表の折り返し描画）。
// 【補足】SGR（Select Graphic Rendition）は `ESC [ ... m` 形式の端末制御コードで、
// 太字・色などを指定する。OSC（Operating System Command）は `ESC ] ...` 形式で、
// ここではハイパーリンク（OSC 8）を扱う。

import { eastAsianWidth } from 'get-east-asian-width';
import {
  CC_ESC,
  CC_OSC,
  CC_CSI,
  CC_BEL,
  CC_C1_ST,
  CC_BACKSLASH,
  CC_0,
  CC_9,
  CC_SEMI,
  CC_M,
  ESCAPES,
  linkCodePrefix,
  linkCodePrefixCharCodes,
  linkEndCode,
  linkEndCodeST,
  linkEndCodeC1ST,
  getEndCode,
  SGR,
  BOLD_MASK,
  DIM_MASK,
  ITALIC_MASK,
  UNDERLINE_MASK,
  STRIKETHROUGH_MASK,
  INVERSE_MASK,
  HIDDEN_MASK,
  FULL_WIDTH_MASK,
} from './ansi-constants.js';
import { StyledLine } from './styled-line.js';

// ── Inline isFullwidthCodePoint (avoids dep on is-fullwidth-code-point pkg) ──
// is-fullwidth-code-point パッケージに依存しないよう、isFullwidthCodePoint をここで定義する。
function isFullwidthCodePoint(codePoint: number): boolean {
  if (!Number.isInteger(codePoint)) return false;
  return eastAsianWidth(codePoint) === 2;
}

// ── Token types ───────────────────────────────────────────────────────────────
// トークンの型。

interface AnsiToken {
  type: 'ansi';
  code: string;
  endCode: string;
}

interface ControlToken {
  type: 'control';
  code: string;
}

interface CharToken {
  type: 'char';
  value: string;
  fullWidth: boolean;
}

// 【補足】Token は 3 種類のユニオン型（union type）。`type` プロパティの文字列リテラルで
// 種類を判別できる「判別可能なユニオン（discriminated union）」で、`token.type === 'ansi'`
// と書くと TypeScript がその分岐内で AnsiToken 型に絞り込む（Java の instanceof +
// キャストを型システムが自動でやるイメージ）。
// - AnsiToken: 書式を変える SGR コードや OSC 8 リンク。endCode はその書式を閉じるコード。
// - ControlToken: リンク以外の OSC など、書式に影響しない制御シーケンス（描画では無視）。
// - CharToken: 表示文字 1 つ。fullWidth は全角（2 列幅）かどうか。
type Token = AnsiToken | ControlToken | CharToken;

// ── OSC / SGR parsers ────────────────────────────────────────────────────────
// OSC と SGR の解析。

// 【補足】OSC シーケンスの終端位置を探す。終端は BEL(0x07)、C1 の ST(0x9C)、
// または ESC + バックスラッシュ（7 ビット版の ST）のいずれか。見つからなければ -1。
function findOSCTerminatorIndex(string: string, startIndex: number): number {
  for (let i = startIndex; i < string.length; i++) {
    const ch = string.charCodeAt(i);
    if (ch === CC_BEL) return i;
    if (ch === CC_C1_ST) return i;
    if (
      ch === CC_ESC &&
      i + 1 < string.length &&
      string.charCodeAt(i + 1) === CC_BACKSLASH
    )
      return i + 1;
  }
  return -1;
}

// 【補足】offset 位置から OSC 8 ハイパーリンク（`ESC ] 8 ; params ; URL 終端`）を
// 切り出す。リンク形式でなければ undefined を返し、呼び出し元は汎用 OSC として再解析する。
function parseLinkCode(string: string, offset: number): string | undefined {
  string = string.slice(offset);
  for (let index = 1; index < linkCodePrefixCharCodes.length; index++) {
    if (string.charCodeAt(index) !== linkCodePrefixCharCodes[index])
      return undefined;
  }
  const paramsEndIndex = string.indexOf(';', linkCodePrefix.length);
  if (paramsEndIndex === -1) return undefined;
  const endIndex = findOSCTerminatorIndex(string, paramsEndIndex + 1);
  if (endIndex === -1) return undefined;
  return string.slice(0, endIndex + 1);
}

function parseOSCSequence(string: string, offset: number): string | undefined {
  string = string.slice(offset);
  const endIndex = findOSCTerminatorIndex(string, 2);
  if (endIndex === -1) return undefined;
  return string.slice(0, endIndex + 1);
}

// 【補足】`ESC [` の後ろが数字と ';' だけで構成され 'm' で終わる場合のみ SGR とみなし、
// 'm' の位置を返す。それ以外（カーソル移動など他の CSI）は -1 で、トークン化されずに
// 通常文字として扱われる。
function findSGRSequenceEndIndex(str: string): number {
  for (let index = 2; index < str.length; index++) {
    const charCode = str.charCodeAt(index);
    if (charCode === CC_M) return index;
    if (charCode === CC_SEMI) continue;
    if (charCode >= CC_0 && charCode <= CC_9) continue;
    break;
  }
  return -1;
}

function parseSGRSequence(string: string, offset: number): string | undefined {
  string = string.slice(offset);
  const endIndex = findSGRSequenceEndIndex(string);
  if (endIndex === -1) return undefined;
  return string.slice(0, endIndex + 1);
}

// 【補足】`ESC[1;31m` のような複合 SGR を `ESC[1m`, `ESC[31m` に分解する。
// 38/48（前景/背景の拡張色）は後続パラメーターとセットで 1 つにまとめる:
// 例 `38;5;196`（256 色）は 3 要素、`38;2;R;G;B`（トゥルーカラー）は 5 要素。
// 分解しておくと styledLineFromTokens() の switch で 1 コードずつ判定できる。
function splitCompoundSGRSequences(code: string): string[] {
  if (!code.includes(';')) return [code];
  const codeParts = code.slice(2, -1).split(';');
  const ret: string[] = [];
  for (let i = 0; i < codeParts.length; i++) {
    const rawCode = codeParts[i]!;
    if (rawCode === '38' || rawCode === '48') {
      if (i + 2 < codeParts.length && codeParts[i + 1] === '5') {
        ret.push(codeParts.slice(i, i + 3).join(';'));
        i += 2;
        continue;
      } else if (i + 4 < codeParts.length && codeParts[i + 1] === '2') {
        ret.push(codeParts.slice(i, i + 5).join(';'));
        i += 4;
        continue;
      }
    }
    ret.push(rawCode);
  }
  return ret.map((part) => `\u001B[${part}m`);
}

// ── Public tokenizer ──────────────────────────────────────────────────────────
// 公開するトークン化処理。

/**
 * Convert a styled string into a flat array of tokens (ANSI codes + chars).
 * `endChar` limits tokenisation to the first N visible columns (default: ∞).
 */
// 書式付き文字列を ANSI コードと文字の 1 次元トークン配列に変換する。
// endChar を指定すると先頭から指定列数までを対象にする。
// 既定は制限なし。
export function tokenize(
  str: string,
  endChar = Number.POSITIVE_INFINITY,
): Token[] {
  const ret: Token[] = [];
  // 【補足】visible はここまでに積んだ表示列数（全角は 2 列）。endChar に達したら打ち切る。
  let visible = 0;
  let i = 0;

  while (i < str.length) {
    const codePoint = str.codePointAt(i)!;
    // 【補足】JavaScript の文字列は UTF-16 なので、U+FFFF を超える文字（絵文字など）は
    // サロゲートペアで 2 要素を占める。そのため 1 文字の長さを 1 か 2 に切り替える。
    const charLength = codePoint > 0xff_ff ? 2 : 1;
    const charStr = str.slice(i, i + charLength);

    if (ESCAPES.has(codePoint)) {
      let code: string | undefined;
      const nextCodePoint = str.codePointAt(i + 1);
      if (nextCodePoint === CC_OSC) {
        code = parseLinkCode(str, i);
        if (code) {
          ret.push({ type: 'ansi', code, endCode: getEndCode(code) });
        } else {
          code = parseOSCSequence(str, i);
          if (code) ret.push({ type: 'control', code });
        }
      } else if (nextCodePoint === CC_CSI) {
        code = parseSGRSequence(str, i);
        if (code) {
          const codes = splitCompoundSGRSequences(code);
          for (const individualCode of codes) {
            ret.push({
              type: 'ansi',
              code: individualCode,
              endCode: getEndCode(individualCode),
            });
          }
        }
      }
      // 【補足】エスケープシーケンスとして解析できた場合だけ、その長さ分読み飛ばす。
      // 解析できなかった ESC は下の処理で通常文字として扱われる。
      if (code) {
        i += code.length;
        continue;
      }
    }

    // Variation Selector 16 forces emoji presentation (2 cols wide)
    // 異体字セレクター 16 は、幅 2 列の絵文字表示を指定する。
    const isVariationSelector = charStr.includes('\uFE0F');
    // Regional indicator pairs form flag emoji (2 cols wide)
    // 地域指示記号の対は幅 2 列の国旗の絵文字を表す。
    const isRegionalIndicator =
      codePoint >= 0x1_f1_e6 && codePoint <= 0x1_f1_ff;
    const fullWidth =
      isVariationSelector ||
      isRegionalIndicator ||
      isFullwidthCodePoint(codePoint);

    ret.push({ type: 'char', value: charStr, fullWidth });
    visible += fullWidth ? 2 : 1;
    if (visible >= endChar) break;
    i += charLength;
  }

  return ret;
}

// ── StyledLine builder ────────────────────────────────────────────────────────
// StyledLine の組み立て。

/**
 * Reconstruct a StyledLine from the token stream produced by `tokenize()`.
 * Tracks open SGR codes and accumulates them as span metadata.
 */
// tokenize() が生成したトークン列から StyledLine を復元する。
// 適用中の SGR コードを追跡し、書式区間のメタデータとして蓄積する。
export function styledLineFromTokens(tokens: Token[]): StyledLine {
  const line = new StyledLine();
  // 【補足】現在の書式状態。formatFlags は太字・斜体などをビットフラグで重ね合わせた整数
  // （*_MASK は ansi-constants.ts で定義）。色とリンクはエスケープコード文字列そのものを保持する。
  let formatFlags = 0;
  let fgColor: string | undefined;
  let bgColor: string | undefined;
  let link: string | undefined;

  for (const token of tokens) {
    if (token.type === 'ansi') {
      const { code } = token;
      switch (code) {
        case SGR.reset.open: {
          formatFlags = 0;
          fgColor = undefined;
          bgColor = undefined;
          link = undefined;
          break;
        }
        case SGR.bold.open: {
          formatFlags |= BOLD_MASK;
          break;
        }
        case SGR.dim.open: {
          formatFlags |= DIM_MASK;
          break;
        }
        case SGR.italic.open: {
          formatFlags |= ITALIC_MASK;
          break;
        }
        case SGR.underline.open: {
          formatFlags |= UNDERLINE_MASK;
          break;
        }
        case SGR.strikethrough.open: {
          formatFlags |= STRIKETHROUGH_MASK;
          break;
        }
        case SGR.inverse.open: {
          formatFlags |= INVERSE_MASK;
          break;
        }
        case SGR.hidden.open: {
          formatFlags |= HIDDEN_MASK;
          break;
        }
        // bold.close and dim.close share \e[22m — clear both
        // bold.close と dim.close は同じ終了シーケンスを使うため、両方を解除する。
        case SGR.bold.close: {
          formatFlags &= ~BOLD_MASK;
          formatFlags &= ~DIM_MASK;
          break;
        }
        case SGR.italic.close: {
          formatFlags &= ~ITALIC_MASK;
          break;
        }
        case SGR.underline.close: {
          formatFlags &= ~UNDERLINE_MASK;
          break;
        }
        case SGR.strikethrough.close: {
          formatFlags &= ~STRIKETHROUGH_MASK;
          break;
        }
        case SGR.inverse.close: {
          formatFlags &= ~INVERSE_MASK;
          break;
        }
        case SGR.hidden.close: {
          formatFlags &= ~HIDDEN_MASK;
          break;
        }
        // 【補足】色とリンクは種類が多いので switch の case ではなく default 内で判定する。
        // 前景色: 38;（拡張色）、30〜37（標準色）、90〜97（明るい色）。
        // 背景色: 48;、40〜47、100〜107。文字列の大小比較で範囲判定している点に注意
        // （同じ長さのコード同士なので辞書順比較が数値の範囲判定として機能する）。
        default: {
          if (
            code.startsWith('\u001B[38;') ||
            (code >= '\u001B[30m' && code <= '\u001B[37m') ||
            (code >= '\u001B[90m' && code <= '\u001B[97m')
          ) {
            fgColor = code;
          } else if (
            code.startsWith('\u001B[48;') ||
            (code >= '\u001B[40m' && code <= '\u001B[47m') ||
            (code >= '\u001B[100m' && code <= '\u001B[107m')
          ) {
            bgColor = code;
          } else if (code === SGR.colorClose) {
            fgColor = undefined;
          } else if (code === SGR.bgColorClose) {
            bgColor = undefined;
          } else if (code.startsWith(linkCodePrefix)) {
            link = code;
          } else if (
            code === linkEndCode ||
            code === linkEndCodeST ||
            code === linkEndCodeC1ST
          ) {
            link = undefined;
          }
        }
      }
    // 【補足】ControlToken は書式に影響しないので何もしない（出力にも残らない）。
    } else if (token.type === 'char') {
      let finalFlags = formatFlags;
      if (token.fullWidth) finalFlags |= FULL_WIDTH_MASK;
      line.pushChar(token.value, finalFlags, fgColor, bgColor, link);
    }
  }

  return line;
}

// ── styledLineToString ────────────────────────────────────────────────────────
// スタイル付きの行を文字列に戻す。

/**
 * Serialise a StyledLine back to an ANSI-escaped string, emitting only the
 * minimal set of open/close codes needed to represent each span transition.
 */
// StyledLine を ANSI エスケープ付きの文字列に戻す。
// 書式区間の変わり目ごとに必要最小限の開始・終了コードだけを出力する。
export function styledLineToString(line: StyledLine): string {
  // 【補足】直前の文字の書式（prev*）と比べ、変化した属性についてだけ開始/終了コードを出す。
  // 書式が同じ文字が続く間はエスケープを挟まずに value を連結する。
  let ret = '';
  let prevFormatFlags = 0;
  let prevFgColor: string | undefined;
  let prevBgColor: string | undefined;
  let prevLink: string | undefined;

  for (const { value, formatFlags, fgColor, bgColor, link } of line) {
    if (
      formatFlags === prevFormatFlags &&
      fgColor === prevFgColor &&
      bgColor === prevBgColor &&
      link === prevLink
    ) {
      ret += value;
      continue;
    }

    // Bold/dim share the same close code (\e[22m).  If either was on and is
    // now off, emit the close, then re-open any that should remain on.
    // 太字と淡色は終了コードを共用する。
    // どちらかを解除するときはいったん両方を終了し、引き続き必要な方の開始コードを再出力する。
    let needResetBoldDim = false;
    if (
      (prevFormatFlags & BOLD_MASK && !(formatFlags & BOLD_MASK)) ||
      (prevFormatFlags & DIM_MASK && !(formatFlags & DIM_MASK))
    ) {
      needResetBoldDim = true;
    }
    if (needResetBoldDim) ret += SGR.bold.close;

    if (
      (needResetBoldDim ||
        (formatFlags & BOLD_MASK && !(prevFormatFlags & BOLD_MASK))) &&
      formatFlags & BOLD_MASK
    )
      ret += SGR.bold.open;
    if (
      (needResetBoldDim ||
        (formatFlags & DIM_MASK && !(prevFormatFlags & DIM_MASK))) &&
      formatFlags & DIM_MASK
    )
      ret += SGR.dim.open;

    if (formatFlags & ITALIC_MASK && !(prevFormatFlags & ITALIC_MASK))
      ret += SGR.italic.open;
    if (!(formatFlags & ITALIC_MASK) && prevFormatFlags & ITALIC_MASK)
      ret += SGR.italic.close;
    if (formatFlags & UNDERLINE_MASK && !(prevFormatFlags & UNDERLINE_MASK))
      ret += SGR.underline.open;
    if (!(formatFlags & UNDERLINE_MASK) && prevFormatFlags & UNDERLINE_MASK)
      ret += SGR.underline.close;
    if (
      formatFlags & STRIKETHROUGH_MASK &&
      !(prevFormatFlags & STRIKETHROUGH_MASK)
    )
      ret += SGR.strikethrough.open;
    if (
      !(formatFlags & STRIKETHROUGH_MASK) &&
      prevFormatFlags & STRIKETHROUGH_MASK
    )
      ret += SGR.strikethrough.close;
    if (formatFlags & INVERSE_MASK && !(prevFormatFlags & INVERSE_MASK))
      ret += SGR.inverse.open;
    if (!(formatFlags & INVERSE_MASK) && prevFormatFlags & INVERSE_MASK)
      ret += SGR.inverse.close;
    if (formatFlags & HIDDEN_MASK && !(prevFormatFlags & HIDDEN_MASK))
      ret += SGR.hidden.open;
    if (!(formatFlags & HIDDEN_MASK) && prevFormatFlags & HIDDEN_MASK)
      ret += SGR.hidden.close;

    if (fgColor !== prevFgColor)
      ret += fgColor === undefined ? SGR.colorClose : fgColor;
    if (bgColor !== prevBgColor)
      ret += bgColor === undefined ? SGR.bgColorClose : bgColor;
    if (link !== prevLink) ret += link === undefined ? linkEndCode : link;

    ret += value;
    prevFormatFlags = formatFlags;
    prevFgColor = fgColor;
    prevBgColor = bgColor;
    prevLink = link;
  }

  // Reset any styles still active at end of string
  // 文字列の末尾で、まだ適用中の書式をすべてリセットする。
  if (prevFgColor !== undefined) ret += SGR.colorClose;
  if (prevBgColor !== undefined) ret += SGR.bgColorClose;
  if (prevFormatFlags & (BOLD_MASK | DIM_MASK)) ret += SGR.bold.close;
  if (prevFormatFlags & ITALIC_MASK) ret += SGR.italic.close;
  if (prevFormatFlags & UNDERLINE_MASK) ret += SGR.underline.close;
  if (prevFormatFlags & STRIKETHROUGH_MASK) ret += SGR.strikethrough.close;
  if (prevFormatFlags & INVERSE_MASK) ret += SGR.inverse.close;
  if (prevFormatFlags & HIDDEN_MASK) ret += SGR.hidden.close;
  if (prevLink !== undefined) ret += linkEndCode;

  return ret;
}
