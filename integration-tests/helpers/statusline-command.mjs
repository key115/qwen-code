/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: ステータスライン（statusline）の「command」設定で実行される
// テスト用のダミーコマンド。integration-tests/interactive/statusline-parity.test.ts が
// settings.json の statusLine.command に `exec node <このファイル> <log> <control>` を設定し、
// CLI（TUI）が描画のたびに本スクリプトを子プロセスとして起動する。
// 処理の流れ:
//   1. 標準入力（stdin）から CLI が渡す JSON（セッション ID・作業ディレクトリ・トークン数など）を全部読む
//   2. control ファイルから現在のフェーズ（'A' / 'B'）を読む（テストが途中で書き換えてコマンド再実行を検出する）
//   3. 自プロセスの PID と起動時刻をログ（JSONL）に追記する（テスト側 sameCommand() が
//      後でプロセスの生存確認・PID 再利用との区別に使う）
//   4. 3 行をステータスラインとして stdout に出力する
import { appendFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import process from 'node:process';

// 【補足】argv[0] は node、argv[1] はこのスクリプトなので、slice(2) で実引数（ログパス・制御ファイルパス）を取り出す。
// 配列の分割代入（destructuring）で 2 つの変数に受ける。
const [log, control] = process.argv.slice(2);
let raw = '';
// 【補足】トップレベル await（ESM のみ可能）と for await...of で stdin ストリームを EOF まで読み切る。
// Java の InputStream を最後まで読むのに相当する。
for await (const chunk of process.stdin) raw += chunk;
const input = JSON.parse(raw);
const { phase } = JSON.parse(readFileSync(control, 'utf8'));
// 【補足】`ps -o lstart=` で自プロセスの起動時刻を取得する。PID は再利用されうるため、
// PID と起動時刻の組で「同じプロセスか」を識別する（statusline-parity.test.ts の sameCommand() と対になる）。
const started = execFileSync(
  'ps',
  ['-p', String(process.pid), '-o', 'lstart='],
  {
    encoding: 'utf8',
  },
).trim();
appendFileSync(
  log,
  JSON.stringify({ pid: process.pid, started, input }) + '\n',
);
// 【補足】出力する 3 行の意図:
//   1 行目: 24 ビット色（truecolor, RGB 197,37,83 = 0xc52553）の ANSI エスケープ付き文字列。
//           テストは各セルの前景色がこの RGB になっているかで色の保持を検証する。
//   2 行目: stdin で受け取ったトークン数（context_window.total_input/output_tokens）を埋め込み、
//           CLI が正しい入力 JSON を渡しているかを画面上で確認できるようにする。
//   3 行目: 'STATUS_MUST_CLIP' は表示されてはいけない行。ステータスラインが 2 行までに
//           切り詰められる（clip される）ことをテストが検証するための目印。
process.stdout.write(
  `\x1b[38;2;197;37;83mSTATUS_COLOR_${phase}\x1b[0m\n` +
    `STATUS_SECOND_${phase} in=${input.context_window.total_input_tokens} out=${input.context_window.total_output_tokens}\n` +
    'STATUS_MUST_CLIP\n',
);
