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
import { parseLandlockStatus } from './landlock-status.js';
import { MAX_STATUS_BYTES } from './sandbox-status.js';

// 【補足】このファイルの役割: Landlock ランナー（qwen-landlock-run）を起動して見張る「リレー」プロセスのエントリースクリプト。
// landlock-execution.ts の executeLandlock() が `node landlock-relay.js <parentPid> <statusPath> <payloadEnvPath> <inputBridge> <runner> ...args`
// で起動する。処理内容は bwrap-relay.ts とほぼ同一で、違いは起動するバックエンドと状態の解析関数
// （landlock-status.ts の parseLandlockStatus）のみ。
// 流れ: 親 PID の監視 → 状態ファイルを O_EXCL で作成 → 環境変数ファイルを読んで削除 → stdin の共有可否判定 →
// ランナー起動（fd 3 で状態を受信）→ 終了時に状態を判定してファイルに記録し、終了コード／シグナルを中継する。

// 【補足】argv[0]=node, argv[1]=このスクリプトなので slice(2) 以降が実引数。親が消えたら（ppid が変わったら）即終了する。
const [parentPid, statusPath, payloadEnvPath, inputBridge, runner, ...args] =
  process.argv.slice(2);
if (process.ppid !== Number(parentPid)) process.exit(1);
const parentWatch = setInterval(() => {
  if (process.ppid !== Number(parentPid)) process.exit(1);
}, 100);
parentWatch.unref();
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
if (!parsedEnv || typeof parsedEnv !== 'object' || Array.isArray(parsedEnv))
  process.exit(1);
const env = Object.fromEntries(
  Object.entries(parsedEnv).map(([key, value]) => {
    if (typeof value !== 'string') process.exit(1);
    return [key, value];
  }),
);
// 【補足】stdin をランナーに直接継承できるか判定する（ソケット・端末等の文字デバイス・匿名パイプなら可）。
// 不可なら入力ブリッジ（--relay-stdin）経由で中継し、それも無ければ「未実行」を記録して 125 で終了する。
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
// Initialize Node's shared output descriptors before the helper restores blocking
// mode; lazy initialization after spawn would race and re-enable O_NONBLOCK.
//
// 日本語
// ヘルパーがブロッキングモードに戻す前に、Node の共有出力記述子を初期化します。
// 起動後に遅延初期化すると競合し、O_NONBLOCK が再び有効になります。
void process.stdout;
void process.stderr;
const child = spawn(
  shareInput ? runner : inputBridge,
  shareInput ? args : ['--relay-stdin', runner, ...args],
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
// 【補足】fd 3 の状態ストリームを MAX_STATUS_BYTES まで蓄積する。超過やストリームエラーは「不明」扱い。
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
  // 【補足】シグナル終了 → interrupted、起動失敗 → 未実行を明示、その他の失敗 → 不明、正常 → parseLandlockStatus で判定。
  // 最後に同じシグナル／終了コードで自分も終わり、親から見てリレーを透過的にする。
  const status = signal
    ? { state: 'interrupted' }
    : failed
      ? spawnFailed
        ? { state: 'unconfirmed', payloadExitObserved: false }
        : { state: 'unconfirmed' }
      : parseLandlockStatus(wire, code);
  writeFileSync(fd, JSON.stringify(status));
  closeSync(fd);
  if (signal) process.kill(process.pid, signal);
  else process.exitCode = code ?? 1;
});
