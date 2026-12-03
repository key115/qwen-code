#!/usr/bin/env node
/**
 * Quick-and-dirty TUI flicker quantifier.
 *
 * Counts the ANSI escape sequences that betray flicker — clearing the screen,
 * erasing lines, or jumping the cursor up to redraw — inside a recorded raw
 * terminal stream. Useful for "before/after" sanity checks when refactoring
 * TUI components.
 *
 * Recording phase (do this yourself; this script doesn't drive interactive
 * TUIs — it just analyses what you recorded):
 *
 *   # macOS / BSD `script`:
 *   script -q /tmp/qwen.before.raw node dist/cli.js --yolo
 *   # …drive a SubAgent scenario, then exit qwen with /quit or Ctrl-D
 *
 *   # Linux / util-linux `script`:
 *   script -q -c 'node dist/cli.js --yolo' /tmp/qwen.before.raw
 *
 *   # tmux variant: a tmux session preserves whatever you do live; pipe-pane
 *   # gives you the same raw bytes.
 *   tmux new -s flicker -d 'node dist/cli.js --yolo'
 *   tmux pipe-pane -t flicker -o 'cat > /tmp/qwen.before.raw'
 *   tmux attach -t flicker
 *
 * Then:
 *
 *   node scripts/measure-flicker.mjs /tmp/qwen.before.raw
 *   node scripts/measure-flicker.mjs /tmp/qwen.after.raw /tmp/qwen.before.raw
 *
 * The second form prints both, and the delta — lower clearTerminalPair on
 * "current" vs "baseline" is the win condition for a flicker fix.
 *
 * 日本語
 * TUI のちらつき（flicker）を手早く数値化する簡易ツール。
 *
 * 記録した生のターミナル出力ストリームの中から、ちらつきの原因となる ANSI エスケープ
 * シーケンス（画面のクリア、行の消去、再描画のためのカーソル上移動）を数える。
 * TUI コンポーネントをリファクタリングするときの「変更前/変更後」の簡単な確認に便利。
 *
 * 記録手順（自分で行うこと。このスクリプトは対話型 TUI を操作せず、記録したものを
 * 分析するだけ）:
 *   - macOS / BSD の `script` コマンド: 上記 1 つ目の例のように起動し、SubAgent の
 *     シナリオを操作してから /quit か Ctrl-D で qwen を終了する。
 *   - Linux（util-linux）の `script` コマンド: 上記 2 つ目の例（-c でコマンドを渡す）。
 *   - tmux を使う方法: tmux セッションは操作内容をそのまま保持し、pipe-pane で
 *     同じ生のバイト列を得られる。
 *
 * その後、上記のように 1 ファイル（現状のみ）または 2 ファイル（現状と基準）を渡して実行する。
 * 2 つ目の形式では両方の結果と差分（delta）を表示する。「current（現状）」の
 * clearTerminalPair が「baseline（基準）」より少なければ、ちらつき対策は成功である。
 *
 * 【補足】Ink（React でターミナル UI を描画するライブラリ）は、画面全体を再描画するときに
 * 画面クリア（ESC[2J ESC[3J ESC[H）を出力し、これが目に見えるちらつきになる。
 * 終了コード 64/66 は sysexits.h の EX_USAGE（使い方の誤り）/ EX_NOINPUT（入力なし）に相当。
 */

import { readFileSync, statSync } from 'node:fs';
import { argv, exit, stdout } from 'node:process';

if (argv.length < 3 || argv.length > 4) {
  stdout.write(
    'usage: node scripts/measure-flicker.mjs <raw-stream> [baseline-raw-stream]\n',
  );
  exit(64);
}

// 【補足】数える対象の ANSI エスケープシーケンスの一覧。\x1b は ESC 文字（0x1B）。
// 正規表現の g フラグにより、match() は一致したすべての箇所を配列で返す。
// 下の eslint-disable は、正規表現に制御文字（ESC）を書くことへの警告を意図的に抑止するもの。
/* eslint-disable no-control-regex -- ANSI escape patterns deliberately match ESC */
const PATTERNS = [
  {
    name: 'clearTerminalPair',
    description: 'ESC [ 2 J  ESC [ 3 J  ESC [ H  (Ink full-screen redraw)',
    regex: /\x1b\[2J\x1b\[3J\x1b\[H/g,
  },
  {
    name: 'clearScreen',
    description: 'ESC [ 2 J  |  ESC [ 3 J  |  ESC c  (any clear-screen op)',
    regex: /\x1b\[2J|\x1b\[3J|\x1bc/g,
  },
  {
    name: 'eraseLine',
    description: 'ESC [ 0|1|2 K  (erase part/all of current line)',
    regex: /\x1b\[[0-2]?K/g,
  },
  {
    name: 'cursorUp',
    description: 'ESC [ N A  (cursor up — Ink uses this for in-place redraw)',
    regex: /\x1b\[\d+A/g,
  },
];
/* eslint-enable no-control-regex */

function readBytes(path) {
  try {
    statSync(path);
  } catch {
    stdout.write(`error: ${path} not found\n`);
    exit(66);
  }
  // Read as binary so a NUL doesn't truncate the buffer; toString('binary')
  // preserves byte values 0x00..0xFF as code points 0x00..0xFF, which is
  // exactly what our regex patterns expect (they match \x1b literally).
  // バイナリとして読むので、NUL があってもバッファが途中で切れない。toString('binary')
  // はバイト値 0x00..0xFF をそのまま 0x00..0xFF のコードポイントに対応させる。これは
  // 正規表現パターンが期待するもの（\x1b をそのまま照合する）とちょうど一致する。
  // 【補足】UTF-8 としてデコードすると、不正なバイト列が置換文字に化けて位置や数がずれうる。
  return readFileSync(path).toString('binary');
}

// 【補足】ファイルを読み、各パターンの出現回数を集計する。一致がない場合
// match() は null を返すので `?.length ?? 0` で 0 にしている。
function summarize(label, path) {
  const raw = readBytes(path);
  const counts = Object.fromEntries(
    PATTERNS.map((p) => [p.name, raw.match(p.regex)?.length ?? 0]),
  );
  return {
    label,
    path,
    bytes: raw.length,
    counts,
  };
}

function render(summary) {
  const { label, path, bytes, counts } = summary;
  stdout.write(`── ${label}\n`);
  stdout.write(`    file:  ${path}\n`);
  stdout.write(`    bytes: ${bytes}\n`);
  for (const p of PATTERNS) {
    stdout.write(`    ${p.name.padEnd(18)} ${counts[p.name]}\n`);
  }
}

// 【補足】現状 − 基準の差分を表示する。↓（減少）がちらつき改善の方向。
function renderDelta(current, baseline) {
  stdout.write('\n── delta (current − baseline)\n');
  for (const p of PATTERNS) {
    const c = current.counts[p.name];
    const b = baseline.counts[p.name];
    const d = c - b;
    const arrow = d < 0 ? '↓' : d > 0 ? '↑' : '·';
    stdout.write(
      `    ${p.name.padEnd(18)} ${d > 0 ? '+' : ''}${d}  ${arrow}\n`,
    );
  }
  stdout.write(
    '\ntip: lower clearTerminalPair (and lower clearScreen) on "current" wins.\n',
  );
}

// 【補足】環境変数 QWEN_FLICKER_VERBOSE が設定されていれば、各パターンの説明も表示する。
if (process.env.QWEN_FLICKER_VERBOSE) {
  stdout.write('patterns:\n');
  for (const p of PATTERNS) {
    stdout.write(`  ${p.name.padEnd(18)} = ${p.description}\n`);
  }
  stdout.write('\n');
}

const current = summarize('current', argv[2]);
render(current);

if (argv[3]) {
  stdout.write('\n');
  const baseline = summarize('baseline', argv[3]);
  render(baseline);
  renderDelta(current, baseline);
}
