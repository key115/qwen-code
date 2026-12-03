/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChildProcess } from 'node:child_process';

// The `qwen serve` spawn/teardown contract shared by cli/_daemon-harness.ts
// and helpers/hosted-harness-process.ts. It imports only Node built-ins, so
// the Hosted helper does not pick up the SDK or core through it.
//
// 日本語
// cli/_daemon-harness.ts と helpers/hosted-harness-process.ts が共有する、`qwen serve` の
// 起動/終了の取り決め。Node の組み込みモジュールしか import しないので、Hosted ヘルパーが
// これを経由して SDK や core を取り込んでしまうことはない。
// 【補足】このファイルの役割: デーモン（qwen serve）の起動完了を検出する正規表現と、
// 猶予付きでデーモンを停止する関数を提供する。

/** The line `qwen serve` prints once its loopback listener is bound. （`qwen serve` がループバックのリスナーをバインドした時点で出力する行。） */
// 【補足】名前付きキャプチャグループ `(?<port>...)` で、待ち受けポート番号を取り出せる。m フラグで行単位にマッチする。
export const LISTENING_LINE_RE =
  /^(?<line>.*listening on http:\/\/127\.0\.0\.1:(?<port>\d+).*)$/m;

const DAEMON_STOP_GRACE_MS = 5_000;

/**
 * Sends SIGTERM, then SIGKILL once the grace period passes, and resolves when
 * the child has exited. Returns at once for a child that has already exited
 * or never spawned.
 *
 * 日本語
 * SIGTERM を送り、猶予期間（5 秒）が過ぎたら SIGKILL を送って、子プロセスが終了したら解決する。
 * すでに終了している子プロセスや、起動しなかった子プロセスに対しては即座に返る。
 * 【補足】'exit' の待ち受けを kill より先に登録しておくことで、終了イベントの取りこぼしを防いでいる。
 */
export async function stopDaemon(child: ChildProcess): Promise<void> {
  if (
    child.pid === undefined ||
    child.exitCode !== null ||
    child.signalCode !== null
  ) {
    return;
  }
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
  });
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), DAEMON_STOP_GRACE_MS);
  try {
    await exited;
  } finally {
    clearTimeout(timer);
  }
}
