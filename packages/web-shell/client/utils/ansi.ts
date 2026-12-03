// 【補足】このファイルの役割: シェルコマンドの出力に含まれる ANSI エスケープシーケンス
// （端末で文字色や太字を指定する "\x1b[31m" のような制御文字列）を解析し、
// 色・太字・薄字の情報を持つテキスト片の配列に変換する。ブラウザでは制御文字を解釈できないため、
// これを使って色付きの span として描画する。
// 呼び出し元: components/messages/tools/ShellToolOutput.tsx（hasAnsi で判定し parseAnsi で分割）。
// 対応する SGR（Select Graphic Rendition）コード: 0（リセット）、1（太字）、2（薄字）、22（太字/薄字解除）、
// 30-37/90-97（前景色）、39（前景色リセット）、38;5;n（256 色）、38;2;r;g;b（トゥルーカラー）。

// 【補足】基本 16 色（30-37 = 通常、90-97 = 明るい色）を、暗い背景で見やすい色に割り当てた表。
const ANSI_COLORS: Record<number, string> = {
  30: '#4a4a4a',
  31: '#fc8181',
  32: '#48bb78',
  33: '#ecc94b',
  34: '#4a9eff',
  35: '#b794f4',
  36: '#76e4f7',
  37: '#e0e6f0',
  90: '#5a6a8a',
  91: '#feb2b2',
  92: '#9ae6b4',
  93: '#fefcbf',
  94: '#90cdf4',
  95: '#d6bcfa',
  96: '#b2f5ea',
  97: '#ffffff',
};

/** The six channel levels of the xterm 6x6x6 color cube (indices 16-231). （xterm の 6x6x6 カラーキューブ（インデックス 16〜231）で各チャンネルが取る 6 段階の値） */
const CUBE_LEVELS = [0, 95, 135, 175, 215, 255];

interface Segment {
  text: string;
  color?: string;
  bold?: boolean;
  dim?: boolean;
}

// The channel and index parameters are read straight out of the escape
// sequence, so a truncated one yields `undefined` — the types say so rather
// than asserting the value away, and the guards below are what reject it.
// チャンネルやインデックスの引数はエスケープシーケンスからそのまま読み取るので、途中で切れた
// シーケンスでは `undefined` になる。型でそれを正直に表し（値があると決めつけない）、
// 下のガードがそれを弾く。
// 【補足】r, g, b を "#rrggbb" に変換する。0〜255 の整数でなければ undefined。
function toHex(
  r: number | undefined,
  g: number | undefined,
  b: number | undefined,
): string | undefined {
  let hex = '#';
  for (const v of [r, g, b]) {
    if (v === undefined || !Number.isInteger(v) || v < 0 || v > 255) {
      return undefined;
    }
    hex += v.toString(16).padStart(2, '0');
  }
  return hex;
}

/** Resolve an xterm 256-color index to a hex string. （xterm の 256 色インデックスを 16 進カラー文字列に変換する） */
// 【補足】256 色の内訳: 0-15 = 基本 16 色、16-231 = 6x6x6 のカラーキューブ、232-255 = 24 段階のグレー。
function xterm256(index: number | undefined): string | undefined {
  if (index === undefined || !Number.isInteger(index)) return undefined;
  if (index < 0 || index > 255) return undefined;
  // 0-15 stay on the palette above, so a tool emitting `38;5;2` and one
  // emitting `32` render as the same green.
  // 0〜15 は上のパレットに合わせるので、`38;5;2` を出すツールと `32` を出すツールが同じ緑で表示される。
  if (index < 8) return ANSI_COLORS[30 + index];
  if (index < 16) return ANSI_COLORS[90 + (index - 8)];
  if (index < 232) {
    const v = index - 16;
    return toHex(
      CUBE_LEVELS[Math.floor(v / 36)],
      CUBE_LEVELS[Math.floor(v / 6) % 6],
      CUBE_LEVELS[v % 6],
    );
  }
  const level = 8 + (index - 232) * 10;
  return toHex(level, level, level);
}

// 【補足】解析手順:
// 1. 正規表現で "\x1b[...m" を順に探す。
// 2. 直前のエスケープからこのエスケープまでのテキストを、現在のスタイル（color/bold/dim）で片として追加。
// 3. エスケープ内の数値列（; 区切り）を順に解釈してスタイルを更新する。
// 4. 最後のエスケープ以降の残りテキストを追加する。
// 例: "\x1b[31mERR\x1b[0m ok" → [{text:"ERR", color:赤}, {text:" ok", color:undefined}]
export function parseAnsi(input: string): Segment[] {
  const segments: Segment[] = [];
  let color: string | undefined;
  let bold = false;
  let dim = false;
  let pos = 0;

  const re = new RegExp(String.raw`\x1b\[([0-9;]*)m`, 'g');
  let match: RegExpExecArray | null;

  while ((match = re.exec(input)) !== null) {
    if (match.index > pos) {
      segments.push({ text: input.slice(pos, match.index), color, bold, dim });
    }
    pos = match.index + match[0].length;

    const codes = match[1].split(';').map(Number);
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i];
      // 38/48/58 (foreground/background/underline color) never stand alone:
      // each is followed by `5;<index>` or `2;<r>;<g>;<b>`. Those arguments
      // have to be consumed here, or the loop reads them as codes in their own
      // right — `38;5;2` would take the color index for "dim", and a truecolor
      // value with a zero channel would hit the reset below and drop the
      // color, bold and dim state that was already correct.
      // 38/48/58（前景色/背景色/下線色）は単独では現れず、必ず `5;<インデックス>` か
      // `2;<r>;<g>;<b>` が続く。それらの引数をここで消費しないと、ループがそれを独立したコードとして
      // 読んでしまう。`38;5;2` では色インデックスの 2 を「薄字」と解釈し、チャンネルに 0 を含む
      // トゥルーカラーは下のリセット（0）に当たって、正しかった色・太字・薄字の状態を消してしまう。
      if (code === 38 || code === 48 || code === 58) {
        const mode = codes[i + 1];
        let value: string | undefined;
        if (mode === 5) {
          value = xterm256(codes[i + 2]);
          i += 2;
        } else if (mode === 2) {
          value = toHex(codes[i + 2], codes[i + 3], codes[i + 4]);
          i += 4;
        } else {
          // An unrecognized form has an unknown argument count, so there is no
          // safe place to resume; drop the rest of this sequence rather than
          // guess where the color ends.
          // 未知の形式は引数の個数が分からず、安全に再開できる位置がない。色の終わりを推測するのではなく、
          // このシーケンスの残りを捨てる。
          break;
        }
        // Only the foreground maps onto a Segment. Background and underline
        // color are still parsed so their arguments cannot leak into the loop.
        // A malformed value leaves the current color alone: an unreadable
        // sequence is ignored, not treated as a reset.
        // Segment に反映するのは前景色だけ。背景色と下線色も、引数がループに漏れないよう解析はしておく。
        // 値が不正な場合は現在の色をそのまま残す。読めないシーケンスは無視するのであって、リセット扱いにはしない。
        if (code === 38 && value !== undefined) color = value;
      } else if (code === 0) {
        color = undefined;
        bold = false;
        dim = false;
      } else if (code === 1) {
        bold = true;
      } else if (code === 2) {
        dim = true;
      } else if (code === 22) {
        bold = false;
        dim = false;
      } else if (code >= 30 && code <= 37) {
        color = ANSI_COLORS[code];
      } else if (code >= 90 && code <= 97) {
        color = ANSI_COLORS[code];
      } else if (code === 39) {
        color = undefined;
      }
    }
  }

  if (pos < input.length) {
    segments.push({ text: input.slice(pos), color, bold, dim });
  }

  return segments;
}

// 【補足】ANSI エスケープ（ESC + "["）を含むか。含まなければ解析を省いてそのまま表示できる。
export function hasAnsi(input: string): boolean {
  return new RegExp(String.raw`\x1b\[`).test(input);
}
