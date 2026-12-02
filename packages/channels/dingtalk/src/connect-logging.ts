/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The SDK's getEndpoint() console.log()s the resolved config (clientSecret)
// and the gateway response, ungated by its own debug flag. Silence rather
// than redact: a key allowlist stays open to future SDK logs. The async
// connect scope below is the Legacy channel's; the managed adapter owns its
// endpoint discovery instead and never logs, so it uses only the synchronous
// frame scope (#17173 R11). Both still share one depth counter.
//
// 日本語
// SDK（dingtalk-stream）の getEndpoint() は、解決済み設定（clientSecret を含む）と
// ゲートウェイの応答を、SDK 自身の debug フラグに関係なく console.log() で出力してしまう。
// ここでは伏せ字化（redact）ではなく出力そのものを止める。キーの許可リスト方式だと、
// 将来 SDK が追加するログを取りこぼす（漏れが開いたままになる）ためである。
// 下の非同期の connect スコープは Legacy チャネル（DingtalkAdapter.ts）用。
// managed アダプターは自前でエンドポイント探索を行いログも出さないので、
// 同期のフレーム用スコープだけを使う（#17173 R11）。両者は同じ深さカウンターを共有する。
//
// 【補足】このファイルの役割: DingTalk Stream SDK が機密情報（clientSecret、ユーザー本文、
// sessionWebhook など）を console.log に垂れ流すのを、呼び出しの間だけ console.log を
// 空関数に差し替えることで抑止するユーティリティ。
// - withConnectLoggingSuppressed: DingtalkAdapter.ts の connect 処理で
//   `client.connect = () => withConnectLoggingSuppressed(sdkConnect)` として使われる。
// - withConsoleLogSuppressedSync: managed-dingtalk-deps.ts で SDK の onDownStream を
//   ラップする際に使われる。
// console.log はプロセス全体で共有されるグローバルなので、重なり合う呼び出しでも
// 正しく復元できるよう「深さカウンター（参照カウント）」で管理している。

/* eslint-disable no-console -- swapping console.log out is the whole job here */
let connectLogDepth = 0;
// 【補足】connectLogDepth: 現在抑止中のスコープ数。0→1 で console.log を退避・無効化し、
// 1→0 で元に戻す。unsuppressedConsoleLog は退避した本来の console.log（抑止中以外は undefined）。
let unsuppressedConsoleLog: typeof console.log | undefined;

// Connects can overlap — a manager replacement starts while another is still
// in flight, and either may settle first — so only the depth 1→0 transition
// restores, to what the 0→1 transition saved. An inner scope restoring its own
// capture would put the no-op back and leave logging off process-wide.
//
// 日本語
// connect は重なり得る（マネージャーの差し替えが、別の connect の実行中に始まり、
// どちらが先に完了するかは決まらない）。そのため、0→1 の遷移で退避したものを
// 深さが 1→0 になる遷移でのみ復元する。内側のスコープが自分で取得した値を復元すると、
// 空関数（no-op）を戻してしまい、プロセス全体でログが出なくなる。
//
// 【補足】ジェネリクス <T> は Java のジェネリックメソッドと同様で、connect が返す
// Promise<T> の T をそのまま呼び出し元へ返す。try/finally により、connect が例外で
// 失敗（reject）した場合でも必ずカウンターを減らして復元する。
export async function withConnectLoggingSuppressed<T>(
  connect: () => Promise<T>,
): Promise<T> {
  if (connectLogDepth++ === 0) {
    unsuppressedConsoleLog = console.log;
    console.log = () => {};
  }
  try {
    return await connect();
  } finally {
    if (--connectLogDepth === 0 && unsuppressedConsoleLog) {
      console.log = unsuppressedConsoleLog;
      unsuppressedConsoleLog = undefined;
    }
  }
}

// The SDK's onDownStream() console.log()s every raw frame (user text, sender
// id, the sessionWebhook capability). Suppress it through the SAME depth
// counter as connect: a synchronous save/restore here would race an in-flight
// connect's suppression and could restore logging mid-getEndpoint.
//
// 日本語
// SDK の onDownStream() は受信した生フレームすべて（ユーザーの本文、送信者 ID、
// sessionWebhook という返信用の権限情報）を console.log() する。これを connect と
// 「同じ」深さカウンターで抑止する。ここで同期的に退避/復元を独立して行うと、
// 実行中の connect の抑止と競合し、getEndpoint の途中でログ出力を復活させかねない。
//
// 【補足】fn は同期関数なので、finally は fn の戻り直後に実行される。
// 呼び出し元は managed-dingtalk-deps.ts（SDK の internals.onDownStream のラップ）。
export function withConsoleLogSuppressedSync<T>(fn: () => T): T {
  if (connectLogDepth++ === 0) {
    unsuppressedConsoleLog = console.log;
    console.log = () => {};
  }
  try {
    return fn();
  } finally {
    if (--connectLogDepth === 0 && unsuppressedConsoleLog) {
      console.log = unsuppressedConsoleLog;
      unsuppressedConsoleLog = undefined;
    }
  }
}
/* eslint-enable no-console */
