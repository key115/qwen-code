/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import type { Readable } from 'node:stream';
import { MAX_STATUS_BYTES, parseBwrapStatus } from './bwrap-status.js';

// 【補足】このファイルの役割: bwrap を起動して見張る「リレー」プロセスのエントリースクリプト（モジュールではなく単独実行される）。
// bwrap-execution.ts の executeBwrap() が `node bwrap-relay.js <parentPid> <statusPath> <payloadEnvPath> <inputBridge> <bwrap> ...args`
// の形で起動する。ビルド時は sandboxBwrapRelay.js としてバンドルされる（sandbox-execution.ts の sandboxAsset() 参照）。
// 処理の流れ:
// 1. 親プロセス（qwen 本体）の PID を確認し、親が消えたら自分も終了する（孤児化防止）。
// 2. 状態記録ファイル（statusPath）を O_EXCL | O_NOFOLLOW で新規作成する（既存ファイルやシンボリックリンクへのすり替えを防ぐ）。
// 3. 実行対象用の環境変数を JSON ファイルから読み、すぐに削除する（秘密値をディスクに残さない）。
// 4. bwrap を --json-status-fd 3 付きで起動し、fd 3 から届く JSON 状態行を集める。
// 5. 終了時に parseBwrapStatus() で「実行対象が確かに実行され終了したか」を判定し、状態ファイルに書いて終了コードを中継する。
// 親側では sandbox-execution.ts の finalize() がこの状態ファイルを読み、confirmed/unconfirmed/interrupted を決める。

// 【補足】process.argv の [0] は node、[1] はこのスクリプトなので slice(2) で実引数だけを取り出し、配列の分割代入で受け取る。
// 起動直後に親 PID が一致しなければ（既に親が死んで再親付けされた等）即終了し、以降も 100ms ごとに監視する。
// unref() はこのタイマーだけではイベントループを生かし続けないようにする指定。
const [parentPid, statusPath, payloadEnvPath, inputBridge, bwrap, ...args] =
  process.argv.slice(2);
if (process.ppid !== Number(parentPid)) process.exit(1);
const parentWatch = setInterval(() => {
  if (process.ppid !== Number(parentPid)) process.exit(1);
}, 100);
parentWatch.unref();
// 【補足】O_CREAT|O_EXCL: 既存ファイルがあれば失敗（すり替え防止）。O_NOFOLLOW: シンボリックリンクを辿らない。
const fd = openSync(
  statusPath,
  constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    constants.O_NOFOLLOW,
  0o600,
);
const envFd = openSync(
  payloadEnvPath,
  constants.O_RDONLY | constants.O_NOFOLLOW,
);
let parsedEnv: unknown;
try {
  parsedEnv = JSON.parse(readFileSync(envFd, 'utf8'));
} finally {
  closeSync(envFd);
  unlinkSync(payloadEnvPath);
}
// 【補足】環境変数は「文字列 → 文字列」のオブジェクトでなければならない。形式不正なら即終了（安全側に倒す）。
if (!parsedEnv || typeof parsedEnv !== 'object' || Array.isArray(parsedEnv))
  process.exit(1);
const env = Object.fromEntries(
  Object.entries(parsedEnv).map(([key, value]) => {
    if (typeof value !== 'string') process.exit(1);
    return [key, value];
  }),
);
// 【補足】fd 0（stdin）の種類を調べ、bwrap にそのまま継承させてよいか判定する。
// ソケット・文字デバイス（端末や /dev/null）・匿名パイプならそのまま共有できる。
// fstat 上 FIFO と判定された場合（匿名パイプと名前付きパイプの両方が該当）は、/proc/self/fd/0 のリンク先が
// 'pipe:' で始まる（＝匿名パイプ）ときだけ共有する。通常ファイルのリダイレクト等も共有しない。
// 共有できない場合は inputBridge（ネイティブ補助バイナリ）経由で stdin を中継する。それも無ければ起動を諦め、
// 「未実行（payloadExitObserved: false）」を記録して終了コード 125 で終わる。
const input = fstatSync(0);
let shareInput = input.isSocket() || input.isCharacterDevice();
if (input.isFIFO()) {
  try {
    shareInput = readlinkSync('/proc/self/fd/0').startsWith('pipe:');
  } catch {
    shareInput = false;
  }
}
if (!shareInput && !inputBridge) {
  writeFileSync(
    fd,
    JSON.stringify({ state: 'unconfirmed', payloadExitObserved: false }),
  );
  closeSync(fd);
  process.stderr.write(
    'Host-backed stdin requires the Linux x64/arm64 input helper.\n',
  );
  process.exit(125);
}
// Initialize Node's shared output descriptors before bwrap restores blocking
// mode; lazy initialization after spawn would race and re-enable O_NONBLOCK.
//
// 日本語
// bwrap がブロッキングモードに戻す前に、Node の共有出力記述子を初期化します。
// 起動後に遅延初期化すると競合し、O_NONBLOCK が再び有効になります。
void process.stdout;
void process.stderr;
// 【補足】bwrap の --json-status-fd 3 は、子プロセスの PID や終了コードを JSON 行で fd 3 に書き出させるオプション。
// stdio の 4 番目（index 3）を 'pipe' にしてリレーが読み取る。stdin/stdout/stderr は親から継承（inherit）する。
const backendArgs = ['--json-status-fd', '3', ...args];
const child = spawn(
  shareInput ? bwrap : inputBridge,
  shareInput ? backendArgs : ['--relay-stdin', bwrap, ...backendArgs],
  {
    stdio: ['inherit', 'inherit', 'inherit', 'pipe'],
    env,
  },
);
let wire = '';
let bytes = 0;
let failed = false;
// A backend or input-helper spawn error proves the payload never ran. A status-stream
// transport error or a wire overflow can happen after the payload has
// executed, so those must stay unattested (PR #12067 review, round 2).
//
// 日本語
// バックエンドまたは入力ヘルパーの起動エラーは、実行対象が一度も動かなかった証拠です。
// 状態ストリームの通信エラーやデータ量の上限超過は、実行対象が
// 動いた後にも発生し得るので、実行有無の確認済みとして扱いません（PR #12067 の第2回レビュー）。
let spawnFailed = false;
// 【補足】状態ストリームは MAX_STATUS_BYTES（16KB）までしか蓄積しない。超えたら failed とし、確認不能扱いにする。
const statusStream = child.stdio[3] as Readable;
statusStream.on('data', (chunk: Buffer) => {
  bytes += chunk.length;
  if (bytes <= MAX_STATUS_BYTES) wire += chunk.toString('utf8');
  else failed = true;
});
statusStream.on('error', () => {
  failed = true;
});
child.on('error', () => {
  failed = true;
  spawnFailed = true;
});
child.on('close', (code, signal) => {
  clearInterval(parentWatch);
  // A spawn failure of the backend or input helper means the payload never ran —
  // attest that explicitly so the finalizer can clean up instead of
  // retaining the dirs for inspection. Every other failure mode leaves the
  // field absent: absence of evidence is not evidence of absence.
  //
  // 日本語
  // バックエンドか入力ヘルパーの起動に失敗した場合、実行対象は動いていません。
  // その事実を明示し、終了処理が調査用にディレクトリを保持せず
  // 片付けられるようにします。他の失敗時はフィールドを省略します。
  // 実行の証拠がないだけでは、未実行とは判断できません。
  // 【補足】状態の決定: シグナルで終了 → interrupted、起動失敗 → 未実行と明示、その他の通信失敗 → 不明、
  // 正常に読めた場合 → parseBwrapStatus() で判定。最後に自分も同じシグナルで終了するか同じ終了コードで終わり、
  // 親（qwen 本体）から見てリレーが透過的に見えるようにする。
  const status = signal
    ? { state: 'interrupted' }
    : failed
      ? spawnFailed
        ? { state: 'unconfirmed', payloadExitObserved: false }
        : { state: 'unconfirmed' }
      : parseBwrapStatus(wire, code);
  writeFileSync(fd, JSON.stringify(status));
  closeSync(fd);
  if (signal) process.kill(process.pid, signal);
  else process.exitCode = code ?? 1;
});
