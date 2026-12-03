#!/usr/bin/env node

/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Render a command's terminal output to a PNG, for `/verify` evidence images.
 *
 * Why this exists: the `verify-pr` skill asked the agent to assemble its own
 * node-pty -> xterm.js -> Playwright pipeline. Those dependencies do resolve
 * from this repo (node-pty is a root optionalDependency shipping prebuilt
 * binaries; playwright is declared at the repository root and in
 * integration-tests/terminal-capture), but the route needs a browser, is slow,
 * and — the real fragility — integration-tests/terminal-capture is not a root
 * workspace, so its package.json is never installed as a unit and resolves only
 * because every dependency happens to be hoisted. Four live runs still produced
 * zero images. This makes a capture one fast command on deps already installed:
 * no browser, no pseudo-terminal.
 *
 * Pipeline: run the command, feed its bytes to @xterm/headless (which parses
 * ANSI into a cell grid with colour and bold attributes), emit that grid as
 * SVG, and let sharp rasterise it. No browser, no pseudo-terminal.
 *
 * Usage:
 *   node scripts/verify-capture.mjs --out evidence/01-ab.png -- npm test -w pkg
 *   some-harness | node scripts/verify-capture.mjs --out evidence/02-matrix.png
 *
 * Options:
 *   --out <path>     required; parent dirs are created
 *   --cols <n>       terminal width  (default 100)
 *   --rows <n>       max rows kept   (default 40, trailing blanks trimmed)
 *   --title <text>   caption drawn above the output
 *
 * Exit codes: 0 on a written PNG, 1 on usage or render failure. The captured
 * command's own exit code is reported on stderr but does NOT fail the capture —
 * a failing command is usually exactly what is being captured.
 *
 * 日本語
 * コマンドの端末出力を PNG 画像に描画する。`/verify` の証拠画像（evidence）用。
 *
 * これが存在する理由: 以前の `verify-pr` スキルは、エージェント自身に
 * node-pty → xterm.js → Playwright のパイプラインを組み立てさせていた。これらの依存は確かにこの
 * リポジトリから解決できる（node-pty はビルド済みバイナリ付きのルートの optionalDependency、
 * playwright はリポジトリルートと integration-tests/terminal-capture で宣言済み）。しかしこの方法は
 * ブラウザが必要で遅く、さらに本当に脆いのは、integration-tests/terminal-capture がルートの
 * ワークスペースではないため、その package.json が単体としてインストールされることはなく、
 * たまたま全依存が巻き上げ（hoist）られているから解決できているにすぎない点である。実際に 4 回の
 * 本番実行で画像が 1 枚も生成されなかった。このスクリプトは、既にインストール済みの依存だけで
 * キャプチャを 1 本の高速なコマンドにする。ブラウザも疑似端末（PTY）も不要。
 *
 * 処理の流れ: コマンドを実行し、その出力バイト列を @xterm/headless に流し込む（ANSI を解釈して
 * 色と太字属性付きのセルのグリッドにする）。そのグリッドを SVG として書き出し、sharp でラスタライズ（PNG 化）する。
 *
 * 使い方: 上記 Usage 参照（`--` の後に実行コマンド、またはパイプで標準入力に渡す）。
 *
 * オプション:
 *   --out <path>     必須。親ディレクトリは自動作成
 *   --cols <n>       端末の幅（既定 100）
 *   --rows <n>       保持する最大行数（既定 40、末尾の空行は削除）
 *   --title <text>   出力の上に描くキャプション
 *
 * 終了コード: PNG を書き出せたら 0、使い方の誤りや描画失敗なら 1。キャプチャ対象コマンド自身の
 * 終了コードは stderr に報告するが、キャプチャの失敗にはしない。失敗するコマンドこそが
 * キャプチャしたい対象であることが多いため。
 * 【補足】呼び出し元: .qwen/skills/verify-pr/SKILL.md（verify-pr スキル）が証拠画像の作成に使う。
 * テストは scripts/tests/verify-capture.test.js。トップレベル await を使う ESM スクリプトなので、
 * import しただけで実行される（ライブラリとしては使わない）。
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';

const require = createRequire(import.meta.url);

// xterm's headless build is CommonJS; a named ESM import of `Terminal` throws.
// xterm の headless ビルドは CommonJS なので、ESM の名前付き import で `Terminal` を読むと例外になる（そのため require を使う）。
const { Terminal } = require('@xterm/headless');
const sharp = require('sharp');

// The 16 ANSI colours as xterm reports them from getFgColor()/getBgColor().
// xterm の getFgColor()/getBgColor() が返す番号に対応する、ANSI 16 色。
// 【補足】インデックス 0〜7 が通常色、8〜15 が明るい色。それ以外（256 色・RGB 指定）は FG_DEFAULT で描く。
// CELL_W/CELL_H は 1 文字セルの幅・高さ（px）、PAD は画像の余白。
const ANSI = [
  '#1e1e1e',
  '#cd3131',
  '#0dbc79',
  '#e5e510',
  '#2472c8',
  '#bc3fbc',
  '#11a8cd',
  '#e5e5e5',
  '#666666',
  '#f14c4c',
  '#23d18b',
  '#f5f543',
  '#3b8eea',
  '#d670d6',
  '#29b8db',
  '#ffffff',
];
const FG_DEFAULT = '#d4d4d4';
const BG = '#1e1e1e';
const CELL_W = 8.4;
const CELL_H = 18;
const PAD = 12;
const FONT_SIZE = 14;

// 【補足】エラーメッセージと使い方を stderr に出して終了コード 1 で終わる。
function usage(message) {
  process.stderr.write(`verify-capture: ${message}\n`);
  process.stderr.write(
    'usage: verify-capture.mjs --out <png> [--cols n] [--rows n] [--title s] [-- cmd ...]\n',
  );
  process.exit(1);
}

// 【補足】引数を解析し、`--` 以降を実行するコマンド（cmd）として切り出す。
function parseArgs(argv) {
  const opts = { cols: 100, rows: 40, out: '', title: '' };
  const cmd = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      cmd.push(...argv.slice(i + 1));
      break;
    }
    const next = () => {
      i += 1;
      if (i >= argv.length) usage(`${arg} needs a value`);
      return argv[i];
    };
    switch (arg) {
      case '--out':
        opts.out = next();
        break;
      case '--cols':
        opts.cols = Number(next());
        break;
      case '--rows':
        opts.rows = Number(next());
        break;
      case '--title':
        opts.title = next();
        break;
      default:
        usage(`unknown option ${arg}`);
    }
  }
  if (!opts.out) usage('--out is required');
  // Guard the geometry: a NaN or absurd value would otherwise reach sharp as a
  // broken SVG and fail with something unrelated to the real mistake.
  // 日本語: 寸法を検査する。NaN や極端な値がそのまま進むと、壊れた SVG として sharp に届き、
  // 本当の誤りとは無関係なエラーで失敗してしまうため。
  for (const key of ['cols', 'rows']) {
    if (!Number.isInteger(opts[key]) || opts[key] < 1 || opts[key] > 500) {
      usage(`--${key} must be an integer between 1 and 500`);
    }
  }
  return { opts, cmd };
}

// 【補足】SVG（XML）に埋め込む文字列の特殊文字をエスケープする。
const escapeXml = (s) =>
  s.replace(
    /[<>&"]/g,
    (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c],
  );

/** Collect the bytes to render: either a child command's output, or stdin. （描画するバイト列を集める: 子コマンドの出力か、標準入力のどちらか） */
function collectOutput(cmd) {
  if (cmd.length === 0) {
    if (process.stdin.isTTY)
      usage('no command given and nothing piped to stdin');
    try {
      return readFileSync(0, 'utf8');
    } catch {
      usage('no command given and stdin is empty');
    }
  }
  // 【補足】NO_COLOR が設定されていると多くのツールが色を出さなくなるので、子プロセスの環境から外す。
  const env = { ...process.env };
  delete env.NO_COLOR;
  const res = spawnSync(cmd[0], cmd.slice(1), {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    // Ask for colour without a pty: most tools honour one of these, and a
    // purpose-built harness emits ANSI unconditionally anyway.
    // 日本語: PTY なしで色付き出力を要求する。多くのツールはこのどちらかに従い、専用のハーネスはそもそも常に ANSI を出す。
    env: { ...env, FORCE_COLOR: '1', CLICOLOR_FORCE: '1' },
  });
  if (res.error) {
    process.stderr.write(`verify-capture: ${res.error.message}\n`);
    process.exit(1);
  }
  // A non-zero exit is not a capture failure — capturing a failing base arm is
  // the normal case for an A/B cell. A signal-killed child has status === null,
  // so name the signal rather than printing "exited null".
  // 日本語: 非 0 終了はキャプチャの失敗ではない。A/B 比較のセルでは、失敗する base 側をキャプチャするのが
  // 通常のケースである。シグナルで kill された子は status が null になるので、"exited null" と出す代わりにシグナル名を示す。
  const how =
    res.signal != null ? `killed by ${res.signal}` : `exited ${res.status}`;
  process.stderr.write(`verify-capture: command ${how}\n`);
  // Only insert a separator when stdout lacks a trailing newline; a
  // console.log-terminated stdout already ends with \n, and join('\n') would
  // add a phantom blank row that never appeared on the real terminal.
  // 日本語: stdout が改行で終わっていないときだけ区切りの改行を挟む。console.log で終わる stdout は
  // 既に \n で終わっているので、join('\n') すると本物の端末には無かった空行が 1 行増えてしまう。
  // 【補足】stdout と stderr は別々に集めているため、実際の端末上での出力の混ざり方（順序）は再現されない。
  return res.stdout && res.stderr && !res.stdout.endsWith('\n')
    ? res.stdout + '\n' + res.stderr
    : res.stdout + res.stderr;
}

/** Parse ANSI into a cell grid, then emit it as SVG. （ANSI を解釈してセルのグリッドにし、SVG として書き出す） */
// 【補足】処理手順:
// 1. xterm のヘッドレス端末に出力を書き込む（画面を持たない端末エミュレーター）
// 2. バッファから各セルの文字・前景色・太字を読み取り、末尾の空行を削る
// 3. セルごとに <text> 要素を並べた SVG を組み立てる
// 4. sharp で PNG に変換して保存し、行があふれて先頭が欠けた場合は警告を出す
async function render(raw, opts) {
  const term = new Terminal({
    cols: opts.cols,
    rows: opts.rows,
    scrollback: 0,
    allowProposedApi: true,
  });
  // U+FE0F (emoji variation selector) makes Pango abort() in native code when
  // no colour-emoji font exists — uncatchable here — so strip it; the base
  // codepoint still renders. CRLF is required or a bare LF leaves the cursor in
  // the old column and indents every later line. Await xterm's write callback
  // (fires once the parser has drained the input) rather than a fixed sleep, so
  // a large capture is not read mid-parse and silently come out blank.
  //
  // 日本語
  // U+FE0F（絵文字の異体字セレクター）は、カラー絵文字フォントが無い環境で Pango がネイティブコード内で
  // abort() する原因になる（ここでは捕捉できない）ので取り除く。基の文字自体は描画される。
  // CRLF への変換は必須で、素の LF だとカーソルが元の列に残り、以降の行がすべて字下げされてしまう。
  // 固定時間のスリープではなく xterm の write コールバック（パーサーが入力を処理し終えたら呼ばれる）を
  // await することで、大きなキャプチャが解析途中で読まれて黙って空白になるのを防ぐ。
  await new Promise((r) =>
    term.write(raw.replace(/\uFE0F/g, '').replace(/\r?\n/g, '\r\n'), r),
  );

  const buf = term.buffer.active;
  const rows = [];
  for (let y = 0; y < opts.rows; y += 1) {
    const line = buf.getLine(y);
    if (!line) break;
    const cells = [];
    for (let x = 0; x < opts.cols; x += 1) {
      const cell = line.getCell(x);
      const chars = cell?.getChars();
      if (!chars) continue;
      cells.push({
        x,
        chars,
        fg: cell.getFgColor(),
        bold: cell.isBold() !== 0,
        blank: chars === ' ',
      });
    }
    rows.push(cells);
  }
  // Trim trailing blank rows so a 40-row default does not pad every capture
  // with empty space.
  // 日本語: 末尾の空行を削り、既定の 40 行のせいで毎回のキャプチャが空白で水増しされないようにする。
  while (rows.length > 0 && rows.at(-1).every((c) => c.blank)) rows.pop();
  if (rows.length === 0) {
    process.stderr.write('verify-capture: nothing to render (empty output)\n');
    process.exit(1);
  }

  const titleRows = opts.title ? 1 : 0;
  const width = Math.round(PAD * 2 + opts.cols * CELL_W);
  const height = PAD * 2 + (rows.length + titleRows) * CELL_H;
  let body = '';
  if (opts.title) {
    body +=
      `<text x="${PAD}" y="${PAD + CELL_H - 5}" fill="#9cdcfe" ` +
      `font-weight="bold">${escapeXml(opts.title)}</text>`;
  }
  rows.forEach((cells, y) => {
    const baseline = PAD + (y + titleRows + 1) * CELL_H - 5;
    for (const cell of cells) {
      if (cell.blank) continue;
      const mapped =
        cell.fg >= 0 && cell.fg < ANSI.length ? ANSI[cell.fg] : FG_DEFAULT;
      // SGR 30 maps to #1e1e1e — identical to the canvas BG — so black-foreground
      // text (the normal way to label a coloured badge, e.g. vitest's project
      // badge) would vanish as black-on-black; lift it to the default grey.
      // 日本語: SGR 30（黒）は #1e1e1e に対応し、キャンバスの背景色と同じになる。そのため黒文字のテキスト
      // （色付きバッジのラベルによくある書き方。例: vitest のプロジェクトバッジ）が黒地に黒で消えてしまう。
      // そこで既定のグレーに持ち上げる。
      const colour = mapped === BG ? FG_DEFAULT : mapped;
      body +=
        `<text x="${(PAD + cell.x * CELL_W).toFixed(1)}" y="${baseline}" ` +
        `fill="${colour}"${cell.bold ? ' font-weight="bold"' : ''}>` +
        `${escapeXml(cell.chars)}</text>`;
    }
  });

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
    `<rect width="${width}" height="${height}" fill="${BG}"/>` +
    `<g font-family="DejaVu Sans Mono,Menlo,Consolas,monospace" ` +
    `font-size="${FONT_SIZE}" xml:space="preserve">${body}</g></svg>`;

  const out = resolve(opts.out);
  mkdirSync(dirname(out), { recursive: true });
  const info = await sharp(Buffer.from(svg))
    .png({ compressionLevel: 9 })
    .toFile(out);
  // scrollback: 0 keeps only the last --rows rows, so a taller input loses its
  // top — often the header — with no visible sign; say so rather than shipping
  // an image that looks complete but starts halfway down. Count wrapped rows
  // (a line wider than --cols occupies ceil(len / cols) terminal rows) so the
  // warning also fires when wrapping, not just newlines, pushes past --rows.
  //
  // 日本語
  // scrollback: 0 では最後の --rows 行しか保持されないので、それより高い入力は先頭（多くはヘッダー）を
  // 目に見える兆候なく失う。完全に見えて実は途中から始まっている画像を出す代わりに、その旨を警告する。
  // 折り返された行（--cols より長い行は ceil(長さ / cols) 行を占める）も数えるので、改行だけでなく
  // 折り返しによって --rows を超えた場合にも警告が出る。
  const ESC = String.fromCharCode(27);
  const stripAnsi = (s) =>
    s.replace(new RegExp(`${ESC}\\[[0-9;]*[a-zA-Z]`, 'g'), '');
  const wrappedRows = raw
    .replace(/\r?\n$/, '')
    .split(/\r?\n/)
    .reduce(
      (sum, line) =>
        sum + Math.max(1, Math.ceil(stripAnsi(line).length / opts.cols)),
      0,
    );
  // Newline-terminated output needs one row BEYOND its last line: the final
  // CRLF advances the cursor off the viewport and scrolls one row away, so with
  // scrollback: 0 the usable capacity is rows - 1, not rows. Comparing against
  // opts.rows instead let input of exactly --rows lines lose its top silently —
  // the very case this warning exists for.
  //
  // 日本語
  // 改行で終わる出力は、最終行の「さらに 1 行先」が必要になる。最後の CRLF がカーソルを表示領域の外へ進め、
  // 1 行スクロールして消えるので、scrollback: 0 では使える容量は rows ではなく rows - 1 になる。
  // opts.rows と比較していた以前の実装では、ちょうど --rows 行の入力が黙って先頭を失っていた。
  // まさにこの警告が対象とすべきケースである。
  const capacity = /\r?\n$/.test(raw) ? opts.rows - 1 : opts.rows;
  if (wrappedRows > capacity) {
    process.stderr.write(
      `verify-capture: warning: input occupies ${wrappedRows} terminal rows; ` +
        `--rows ${opts.rows} kept the last ${capacity} and dropped the top ` +
        `${wrappedRows - capacity}\n`,
    );
  }
  process.stdout.write(
    `${out} ${info.width}x${info.height} ${info.size}B ${rows.length} rows\n`,
  );
}

// 【補足】トップレベル await（ESM のモジュール直下で await が使える機能）でメイン処理を実行する。
const { opts, cmd } = parseArgs(process.argv.slice(2));
try {
  await render(collectOutput(cmd), opts);
} catch (error) {
  process.stderr.write(`verify-capture: ${error?.message ?? error}\n`);
  process.exit(1);
}
