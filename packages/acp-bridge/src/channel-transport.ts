/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP チャネル（channel.ts の AcpChannel）の「使用不能」検知と
// 終了処理の共通ヘルパー。
// - terminateChannel: kill() をタイムアウト付きで待ち、失敗したら killSync() で強制終了する。
//   channel-startup.ts（起動失敗・シャットダウン時）や channel-harness.ts から呼ばれる。
// - channelUnavailableReject / raceChannelUnavailable: チャネルが終了（exited）または
//   通信路が失敗（transportFailed）したら BridgeChannelClosedError で処理を打ち切る。
//   session-control-plane.ts のセッション作成・復元や channel-startup.ts の初期化で使われる。
// 【補足】メモリリーク対策が設計の中心: 長寿命 Promise（exited）に毎回 .then() を付けると、
// その反応（reaction）がチャネル終了まで溜まり続けるため、race-long-lived.ts を使って回避する。
import type { AcpChannel } from './channel.js';
import { raceLongLived } from './race-long-lived.js';
import { BridgeChannelClosedError } from './status.js';
import { withTimeout } from './with-timeout.js';

// 【補足】「チャネルが使えなくなった」ことを表す番兵値（sentinel）。`unique symbol` 型は
// TypeScript 固有で、この定数だけを指す一意な型になる（Java の enum 定数を 1 つだけ持つイメージ）。
// 通常の結果値と取り違えないよう、文字列ではなく Symbol を使っている。
const CHANNEL_UNAVAILABLE: unique symbol = Symbol('channel unavailable');

// 【補足】チャネルごとに 1 つだけ作る「使用不能シグナル」Promise のキャッシュ。WeakMap なので
// チャネルオブジェクトが GC されればエントリも自動的に消える（Java の WeakHashMap に相当）。

const unavailableSignals = new WeakMap<
  AcpChannel,
  Promise<typeof CHANNEL_UNAVAILABLE>
>();

// Built once per channel: every reaction on `channel.exited` stays queued
// until the channel exits, so deriving a fresh promise from it per call would
// keep each call's race alive for the channel's lifetime.
//
// 日本語
// チャネルごとに一度だけ構築する。`channel.exited` に付けた反応はチャネルが終了するまで
// キューに残り続けるため、呼び出しのたびに新しい Promise を派生させると、各呼び出しの
// race がチャネルの生存期間中ずっと生き残ってしまう（＝メモリリーク）。
// 【補足】成功・失敗どちらで決着しても CHANNEL_UNAVAILABLE を返す Promise に変換している。
function channelUnavailable(
  channel: AcpChannel,
): Promise<typeof CHANNEL_UNAVAILABLE> {
  const existing = unavailableSignals.get(channel);
  if (existing) return existing;
  const unavailable = channel.transportFailed
    ? Promise.race([channel.exited, channel.transportFailed])
    : channel.exited;
  const mark = (): typeof CHANNEL_UNAVAILABLE => CHANNEL_UNAVAILABLE;
  const signal = unavailable.then(mark, mark);
  unavailableSignals.set(channel, signal);
  return signal;
}

// 【補足】チャネルを終了させる。手順:
// 1. kill() を timeoutMs まで待つ（withTimeout）。
// 2. タイムアウト・失敗したら killSync() で同期的に強制終了し、元のエラーを再 throw する。
// 3. killSync() まで失敗したら、両方のエラーを AggregateError にまとめて throw する。
// context はエラーメッセージに入れる呼び出し場面の説明（例: 'late shutdown'）。
export async function terminateChannel(
  channel: AcpChannel,
  timeoutMs: number,
  context: string,
): Promise<void> {
  try {
    await withTimeout(channel.kill(), timeoutMs, `${context} teardown`);
  } catch (error) {
    try {
      channel.killSync();
    } catch (forceError) {
      throw new AggregateError(
        [error, forceError],
        `ACP channel teardown failed (${context})`,
      );
    }
    throw error;
  }
}

// 【補足】チャネルが終了/通信路失敗したら BridgeChannelClosedError で reject する Promise を返す
// （resolve は決してしない＝戻り値型 Promise<never>）。session-control-plane.ts では
// セッションエントリに保持して長期間使い回す用途（transportClosedReject 等）で使われる。
// 1 回限りの操作との競争には、下の raceChannelUnavailable の方がリークしないので推奨。
export function channelUnavailableReject(
  channel: AcpChannel,
  context: string,
): Promise<never> {
  const unavailable = channel.transportFailed
    ? Promise.race([channel.exited, channel.transportFailed])
    : channel.exited;
  const reject = () => {
    throw new BridgeChannelClosedError(context);
  };
  return unavailable.then(reject, reject);
}

/**
 * Settles like `work` unless the channel exits or its transport fails first,
 * in which case it rejects with `BridgeChannelClosedError(context)`. For
 * per-operation races: unlike racing `channelUnavailableReject(...)`, it
 * leaves nothing on the channel once the operation settles.
 *
 * 日本語
 * チャネルが先に終了するかトランスポートが先に失敗しない限り `work` と同じように決着し、
 * 先にそうなった場合は `BridgeChannelClosedError(context)` で reject する。操作単位の
 * race 用: `channelUnavailableReject(...)` と race する場合と異なり、操作が決着した後に
 * チャネル側へ何も残さない。
 * 【補足】ジェネリクス `<T>` は Java と同じく work の結果型をそのまま返すためのもの。
 */
export async function raceChannelUnavailable<T>(
  channel: AcpChannel,
  work: PromiseLike<T>,
  context: string,
): Promise<T> {
  const result = await raceLongLived(work, channelUnavailable(channel));
  if (result === CHANNEL_UNAVAILABLE) {
    throw new BridgeChannelClosedError(context);
  }
  return result as T;
}
