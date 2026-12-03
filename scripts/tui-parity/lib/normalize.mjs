// 【補足】このファイルの役割: 生の ANSI 出力を「簡易的な端末エミュレーター」で再生し、
// 最後に画面に残っている文字だけをプレーンテキストとして取り出す（renderFinalScreen）。
// ベース（Ink）と修正版（OpenTUI）は描画の手順（エスケープシーケンスの並び）が違っても、
// 最終画面が同じなら「見た目は同等」と判定できる。そのための正規化処理。
// 呼び出し元: scripts/tui-parity/runner.mjs（final-screen の比較・成果物出力）、
// テストは scripts/tui-parity/test/normalize.test.mjs。
// 色や装飾（SGR）は無視し、文字の配置だけを再現する。xterm の完全な再現ではない点に注意。

// 【補足】画面を「行の配列 × 各行は 1 文字ずつの配列」の 2 次元グリッドとして表す。
const makeRow = (columns) => new Array(columns).fill(' ');
const makeGrid = (rows, columns) =>
  Array.from({ length: rows }, () => makeRow(columns));

// 【補足】raw を先頭から解釈してグリッドを更新し、最終画面を改行区切りの文字列で返す。
// 各行の末尾空白と、末尾の空行は削除する（比較時に余計な差分を出さないため）。
// main = 通常画面、alt = 代替画面（alternate screen。全画面 TUI が使う別バッファ）。
export function renderFinalScreen(raw, { rows = 24, columns = 80 } = {}) {
  const main = makeGrid(rows, columns);
  let alt = null;
  let grid = main;
  const cur = { r: 0, c: 0 };
  let savedCursor = null;

  const clamp = (value, max) => Math.max(0, Math.min(value, max));
  const clampCursor = () => {
    cur.r = clamp(cur.r, rows - 1);
    cur.c = clamp(cur.c, columns - 1);
  };
  // 【補足】最下行での改行は画面全体を 1 行スクロール（先頭行を捨てて空行を追加）する。
  const linefeed = () => {
    if (cur.r >= rows - 1) {
      grid.shift();
      grid.push(makeRow(columns));
    } else {
      cur.r += 1;
    }
  };
  // 【補足】1 文字書き込む。右端を超えたら自動折り返し（行頭へ移動して改行）する。
  // 全角文字の幅（2 カラム）は考慮していない簡易実装。
  const put = (ch) => {
    if (cur.c >= columns) {
      cur.c = 0;
      linefeed();
    }
    grid[cur.r][cur.c] = ch;
    cur.c += 1;
  };
  const fillRow = (r, from, to) => {
    for (let c = from; c <= to; c += 1) grid[r][c] = ' ';
  };
  // 【補足】CSI J（画面消去）。mode 0=カーソル位置から画面末尾まで、1=画面先頭からカーソル位置まで、
  // 2/3=画面全体。
  const eraseDisplay = (mode) => {
    if (mode === 0) {
      fillRow(cur.r, cur.c, columns - 1);
      for (let r = cur.r + 1; r < rows; r += 1) fillRow(r, 0, columns - 1);
    } else if (mode === 1) {
      for (let r = 0; r < cur.r; r += 1) fillRow(r, 0, columns - 1);
      fillRow(cur.r, 0, cur.c);
    } else {
      for (let r = 0; r < rows; r += 1) fillRow(r, 0, columns - 1);
    }
  };
  // 【補足】代替画面への切り替え（CSI ?1049h 等）。新しい空グリッドを使い、カーソル位置を退避する。
  // 戻るとき（leaveAltScreen）は通常画面とカーソル位置を復元する。TUI 終了後に元のシェル画面が戻るのと同じ挙動。
  const enterAltScreen = () => {
    if (alt) return;
    alt = makeGrid(rows, columns);
    savedCursor = { r: cur.r, c: cur.c };
    grid = alt;
    cur.r = 0;
    cur.c = 0;
  };
  const leaveAltScreen = () => {
    if (!alt) return;
    alt = null;
    grid = main;
    if (savedCursor) {
      cur.r = savedCursor.r;
      cur.c = savedCursor.c;
      savedCursor = null;
    }
    clampCursor();
  };

  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch !== '\x1b') {
      if (ch === '\n') linefeed();
      else if (ch === '\r') cur.c = 0;
      else if (ch === '\b') cur.c = Math.max(0, cur.c - 1);
      else if (ch === '\t')
        cur.c = clamp((Math.floor(cur.c / 8) + 1) * 8, columns - 1);
      else if (ch >= ' ') put(ch);
      i += 1;
      continue;
    }

    const next = raw[i + 1];
    if (next === undefined) {
      i += 1;
      continue;
    }

    if (next === '[') {
      let j = i + 2;
      let priv = '';
      while (j < raw.length && raw[j] >= '<' && raw[j] <= '?') {
        priv += raw[j];
        j += 1;
      }
      const paramStart = j;
      // `:` is the CSI sub-parameter separator (SGR `38:2::r:g:b`); without
      // it the scan stops at the first colon and the rest of the sequence
      // leaks into the grid as printable text.
      //
      // 日本語
      // `:` は CSI のサブパラメーター区切り（SGR の `38:2::r:g:b` など）。これを含めないと
      // 最初のコロンで走査が止まり、シーケンスの残りが表示文字としてグリッドに漏れ出してしまう。
      while (
        j < raw.length &&
        ((raw[j] >= '0' && raw[j] <= '9') || raw[j] === ';' || raw[j] === ':')
      ) {
        j += 1;
      }
      const paramText = raw.slice(paramStart, j);
      while (j < raw.length && raw[j] >= ' ' && raw[j] <= '/') {
        j += 1;
      }
      const final = j < raw.length ? raw[j] : '';
      j += 1;
      i = j;
      const params =
        paramText === ''
          ? []
          : paramText.split(';').map((part) => {
              const n = Number.parseInt(part, 10);
              return Number.isNaN(n) ? 0 : n;
            });
      // 【補足】パラメーター省略時や 0 のときは既定値 dflt を使う（例: CSI A は CSI 1A と同じ）。
      const paramAt = (index, dflt) =>
        params.length > index && params[index] > 0 ? params[index] : dflt;
      const n1 = paramAt(0, 1);

      // 【補足】終端文字ごとの処理: A/B/C/D=上下右左に移動、E/F=次/前の行頭、G/`=列指定、d=行指定、
      // H/f=行列指定（1 始まり）、J/K=画面/行の消去、L/M=行の挿入/削除、@/P=文字の挿入/削除、
      // X=文字の消去、?h/?l=代替画面の切り替え。それ以外（SGR の m など）は画面の文字に影響しないので無視する。
      switch (final) {
        case 'A':
          cur.r -= n1;
          break;
        case 'B':
        case 'e':
          cur.r += n1;
          break;
        case 'C':
        case 'a':
          cur.c += n1;
          break;
        case 'D':
          cur.c -= n1;
          break;
        case 'E':
          cur.r += n1;
          cur.c = 0;
          break;
        case 'F':
          cur.r -= n1;
          cur.c = 0;
          break;
        case 'G':
        case '`':
          cur.c = paramAt(0, 1) - 1;
          break;
        case 'd':
          cur.r = paramAt(0, 1) - 1;
          break;
        case 'H':
        case 'f':
          cur.r = paramAt(0, 1) - 1;
          cur.c = paramAt(1, 1) - 1;
          break;
        case 'J':
          eraseDisplay(paramAt(0, 0));
          break;
        case 'K': {
          const mode = paramAt(0, 0);
          if (mode === 0) fillRow(cur.r, cur.c, columns - 1);
          else if (mode === 1) fillRow(cur.r, 0, cur.c);
          else fillRow(cur.r, 0, columns - 1);
          break;
        }
        case 'L': {
          const count = Math.min(paramAt(0, 1), rows - cur.r);
          const blanks = Array.from({ length: count }, () => makeRow(columns));
          grid.splice(cur.r, 0, ...blanks);
          grid.splice(rows, grid.length - rows);
          break;
        }
        case 'M': {
          const count = Math.min(paramAt(0, 1), rows - cur.r);
          grid.splice(cur.r, count);
          while (grid.length < rows) grid.push(makeRow(columns));
          break;
        }
        case '@': {
          const count = Math.min(paramAt(0, 1), columns - cur.c);
          grid[cur.r].splice(cur.c, 0, ...new Array(count).fill(' '));
          grid[cur.r].splice(columns, grid[cur.r].length - columns);
          break;
        }
        case 'P': {
          const count = Math.min(paramAt(0, 1), columns - cur.c);
          grid[cur.r].splice(cur.c, count);
          while (grid[cur.r].length < columns) grid[cur.r].push(' ');
          break;
        }
        case 'X': {
          const count = Math.min(paramAt(0, 1), columns - cur.c);
          fillRow(cur.r, cur.c, cur.c + count - 1);
          break;
        }
        case 'h':
        case 'l':
          if (priv === '?') {
            for (const p of params) {
              if (final === 'h' && (p === 1049 || p === 1047 || p === 47))
                enterAltScreen();
              else if (final === 'l' && (p === 1049 || p === 1047 || p === 47))
                leaveAltScreen();
            }
          }
          break;
        default:
          break;
      }
      clampCursor();
      continue;
    }

    // 【補足】OSC（ESC ]）は画面に文字を出さないので、終端（BEL または ESC \\）まで読み飛ばす。
    if (next === ']') {
      let j = i + 2;
      while (j < raw.length) {
        if (raw[j] === '\x07') {
          j += 1;
          break;
        }
        if (raw[j] === '\x1b' && raw[j + 1] === '\\') {
          j += 2;
          break;
        }
        j += 1;
      }
      i = j;
      continue;
    }

    // 【補足】ESC c（RIS: 端末リセット）は代替画面を抜けて通常画面を全消去し、カーソルを左上に戻す。
    if (next === 'c') {
      alt = null;
      grid = main;
      for (let r = 0; r < rows; r += 1) main[r] = makeRow(columns);
      cur.r = 0;
      cur.c = 0;
      i += 2;
      continue;
    }

    // String sequences (DCS `ESC P`, SOS `ESC X`, PM `ESC ^`, APC `ESC _`):
    // consume through ST (`ESC \`) or BEL so payloads stay out of the grid.
    // 文字列シーケンス（DCS `ESC P`、SOS `ESC X`、PM `ESC ^`、APC `ESC _`）は、
    // ST（`ESC \`）または BEL まで読み飛ばし、ペイロードがグリッドに入らないようにする。
    if (next === 'P' || next === 'X' || next === '^' || next === '_') {
      let j = i + 2;
      while (j < raw.length) {
        if (raw[j] === '\x07') {
          j += 1;
          break;
        }
        if (raw[j] === '\x1b' && raw[j + 1] === '\\') {
          j += 2;
          break;
        }
        j += 1;
      }
      i = j;
      continue;
    }

    // Intermediate-byte sequences (charset designation `ESC ( B`,
    // `ESC ) 0`, …): consume ESC + the 0x20–0x2F intermediates + the final
    // byte. The old 2-byte fallback below leaked the tail (e.g. `B`) into
    // the grid as printable text.
    //
    // 日本語
    // 中間バイトを持つシーケンス（文字セット指定の `ESC ( B`、`ESC ) 0` など）は、
    // ESC + 0x20〜0x2F の中間バイト + 終端バイトまでをまとめて読み飛ばす。
    // 以前の 2 バイト固定のフォールバック（下の処理）では、末尾（例: `B`）が表示文字として漏れていた。
    if (next >= ' ' && next <= '/') {
      let j = i + 1;
      while (j < raw.length && raw[j] >= ' ' && raw[j] <= '/') j += 1;
      if (j < raw.length) j += 1;
      i = j;
      continue;
    }

    // 【補足】その他の 2 バイトのエスケープ（ESC 7 / ESC 8 など）は読み飛ばすだけ（カーソル保存は未対応）。
    i += 2;
  }

  const lines = grid.map((row) => row.join('').replace(/[ ]+$/, ''));
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.join('\n');
}
