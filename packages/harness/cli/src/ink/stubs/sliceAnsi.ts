/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: npm の slice-ansi パッケージの代替実装。
// 主な呼び出し元: packages/harness/cli/src/ink/wrap-text.ts（truncate 系の切り詰め）、wrapAnsi.ts（長い単語の分割）、
// output.ts（描画領域からはみ出した部分のクリップ）。テストは同じディレクトリの sliceAnsi.test.ts。
// 【補足】ここでの「表示上の文字位置」は UTF-16 のコード単位（code unit）単位で数えている。
// 全角文字や絵文字の表示幅（セル幅）は考慮しないので、幅を考慮した切り出しは呼び出し側で行う【推測】。
//
// ANSI-aware string slice that preserves active ANSI styles.
// Slices a string by visible character positions while maintaining
// ANSI escape code context — active styles at the slice start point
// are prepended so the sliced text renders identically to the
// corresponding region of the original.
// ANSI スタイルを保ちながら、表示上の文字位置で文字列を切り出す。
// 開始位置ですでに有効なスタイルを先頭に補うので、切り出した部分は元の文字列の同じ範囲と同じ見た目になる。

// 【補足】ANSI_RE の `y`（sticky）フラグは「lastIndex の位置ちょうどからだけ一致を試みる」指定。
// SGR（Select Graphic Rendition、色や太字などの指定）形式 `ESC [ 数字;数字 m` だけを ANSI コードとして認識する。
const ESC = 0x1b;
const ANSI_RE = /\x1b\[[0-9;]*m/y;

// 【補足】引数 start / end は表示文字のインデックス（end は含まない、String.prototype.slice と同じ半開区間）。
// end 省略時は末尾まで。戻り値は「開始位置で有効なスタイル + 範囲内の生文字列」。
// 範囲内に含まれる ANSI コード（終了リセット等）はそのまま残るが、末尾に閉じのリセットは追加しない点に注意。
export default function sliceAnsi(
  str: string,
  start: number,
  end?: number,
): string {
  // Single pass: collect visible-char positions and ANSI codes.
  // 一度の走査で、表示する文字の位置と ANSI コードを集める。
  const visibleToRaw: number[] = [];
  // ANSI codes encountered, grouped by the visible-char index they precede.
  // 見つけた ANSI コードを、その直後に来る表示文字のインデックスごとにまとめる。
  const ansiBeforeVisible: Array<{
    code: string;
    visibleIndex: number;
  }> = [];
  let visible = 0;
  let i = 0;
  while (i < str.length) {
    if (str.charCodeAt(i) === ESC) {
      ANSI_RE.lastIndex = i;
      const match = ANSI_RE.exec(str);
      if (match) {
        ansiBeforeVisible.push({
          code: match[0],
          visibleIndex: visible,
        });
        i += match[0].length;
        continue;
      }
    }
    visibleToRaw.push(i);
    visible++;
    i++;
  }

  // 【補足】範囲を [0, visible] に収め、空の範囲なら空文字列を返す。
  const actualEnd = end === undefined ? visible : Math.min(end, visible);
  const actualStart = Math.max(0, start);

  if (actualStart >= actualEnd || actualStart >= visible) return '';

  // Determine which ANSI styles are active at the slice start.
  // Replay all codes whose visibleIndex <= actualStart to compute
  // the cumulative SGR state.  We track: endCode → most-recent startCode.
  // 切り出し開始位置で有効な ANSI スタイルを特定する。
  // visibleIndex が actualStart 以下のコードを順に適用して SGR の状態を求め、終了コードに対応する最新の開始コードを記憶する。
  // 【補足】Map のキーは「そのスタイルを解除するコード」（例: 前景色なら '\x1b[39m'）、値は最後に適用された開始コード。
  // 同じ種類のスタイル（例: 赤 → 青）は同じキーなので上書きされ、最新のものだけが残る。
  // 開始位置ちょうど（visibleIndex === actualStart）のコードは切り出し範囲の外にあるため、ここで反映しておく必要がある。
  const activeStyles = new Map<string, string>();

  for (const entry of ansiBeforeVisible) {
    if (entry.visibleIndex > actualStart) break;
    applyCode(entry.code, activeStyles);
  }

  // Extract the raw substring for the visible range.
  // 表示する範囲の元の部分文字列を取り出す。
  const rawStart = visibleToRaw[actualStart] ?? 0;
  // 【補足】actualEnd が末尾以上なら元の文字列の最後まで（末尾の ANSI コードも含める）。
  const rawEnd =
    actualEnd >= visible ? str.length : (visibleToRaw[actualEnd] ?? str.length);

  const slice = str.slice(rawStart, rawEnd);

  if (activeStyles.size === 0) return slice;

  // Prepend the active styles so the slice renders correctly.
  // 切り出した部分を正しく描けるよう、有効なスタイルを先頭に補う。
  let prefix = '';
  for (const [, startCode] of activeStyles) {
    prefix += startCode;
  }

  return prefix + slice;
}

/** Apply a single SGR code to the active-styles map. */
// 一つの SGR コードを適用中のスタイルの対応表に反映する。
function applyCode(code: string, active: Map<string, string>): void {
  // Full reset: \x1b[0m or \x1b[m
  // SGR 0、または引数を省いた SGR は、すべてのスタイルをリセットする。
  if (code === '\x1b[0m' || code === '\x1b[m') {
    active.clear();
    return;
  }

  const endCode = sgrEndCode(code);
  if (endCode === null) return;

  if (endCode === code) {
    // The code IS a reset — remove the style it closes.
    // コード自体がリセットなので、対応するスタイルを外す。
    active.delete(code);
  } else {
    active.set(endCode, code);
  }
}

/**
 * Return the SGR reset code that turns off `code`, or `code` itself if
 * `code` is already a reset.  Returns null for unrecognised codes.
 */
// code の効果を解除する SGR リセットコードを返す。
// すでにリセットコードならその code を、未知のコードなら null を返す。
// 【補足】例: '\x1b[1m'（太字）→ '\x1b[22m'、'\x1b[31m'（赤）→ '\x1b[39m'、'\x1b[22m' → '\x1b[22m'（自身）。
// 複数パラメーターを含むコード（'\x1b[1;31m' 等）は parseInt が先頭の 1 だけを読むため、太字としてのみ扱われる。
function sgrEndCode(code: string): string | null {
  const match = code.match(/^\x1b\[([0-9;]*)m$/);
  if (!match) return null;
  const params = match[1]!;

  // 24-bit / 256-colour foreground: \x1b[38;2;R;G;Bm / \x1b[38;5;Nm
  // 24 ビットまたは 256 色パレットの前景色。
  if (params.startsWith('38;') || params === '38') return '\x1b[39m';
  // 24-bit / 256-colour background
  // 24 ビットまたは 256 色パレットの背景色。
  if (params.startsWith('48;') || params === '48') return '\x1b[49m';

  const n = parseInt(params, 10);
  if (isNaN(n)) return null;

  // prettier-ignore
  switch (n) {
    // ── style toggles ────────────────────────────────────
    // スタイルの有効化と解除。
    case  1: return '\x1b[22m'  // bold（太字。）
    case  2: return '\x1b[22m'  // dim（淡色表示。）
    case  3: return '\x1b[23m'  // italic（斜体にする。）
    case  4: return '\x1b[24m'  // underline（下線を引く。）
    case  7: return '\x1b[27m'  // inverse（前景色と背景色の反転。）
    case  8: return '\x1b[28m'  // hidden（非表示にする。）
    case  9: return '\x1b[29m'  // strikethrough（取り消し線。）
    case 53: return '\x1b[55m'  // overline（上線を引く。）

    // ── 3/4-bit foreground ───────────────────────────────
    // 3 ビットまたは 4 ビットの前景色。
    case 30: case 31: case 32: case 33:
    case 34: case 35: case 36: case 37:
    case 90: case 91: case 92: case 93:
    case 94: case 95: case 96: case 97:
      return '\x1b[39m'

    // ── 3/4-bit background ───────────────────────────────
    // 3 ビットまたは 4 ビットの背景色。
    case 40: case 41: case 42: case 43:
    case 44: case 45: case 46: case 47:
    case 100: case 101: case 102: case 103:
    case 104: case 105: case 106: case 107:
      return '\x1b[49m'

    // ── reset codes (the code IS its own end) ────────────
    // リセットコードは自身が終了コードとなる。
    case  0: return '\x1b[0m'
    case 22: return '\x1b[22m'
    case 23: return '\x1b[23m'
    case 24: return '\x1b[24m'
    case 27: return '\x1b[27m'
    case 28: return '\x1b[28m'
    case 29: return '\x1b[29m'
    case 39: return '\x1b[39m'
    case 49: return '\x1b[49m'
    case 55: return '\x1b[55m'

    default: return null
  }
}
