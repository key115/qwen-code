/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Web Shell の daemon クライアントが使う時間関連の小さなユーティリティ集。
// - 再接続待ち時間の計算（指数バックオフ + ジッター）と、AbortSignal で中断できる待機 delay()
// - 「受動的に観測しているセッション」でアシスタント出力ブロックを一定時間後に閉じるタイマー
// 主な呼び出し元は daemon/session/DaemonSessionProvider.tsx（再接続ループ・イベントポンプ）。
// withActionTimeout は utils/action-timeout.ts から再エクスポートしており、
// daemon/workspace/actions.ts などがここ経由で import する。
import type { DaemonTranscriptStore } from '@qwen-code/sdk/daemon';
// 【補足】`export { X } from '...'` は再エクスポート構文。Java には無い書き方で、
// 別モジュールの公開シンボルをこのモジュールの公開 API としてそのまま流す。
export { withActionTimeout } from '../utils/action-timeout.js';

// 【補足】React の useRef() が返す `{ current }` と同じ形のタイマー保持用オブジェクト。
// ReturnType<typeof setTimeout> は「setTimeout の戻り値の型」で、ブラウザでは number、
// Node.js では Timeout オブジェクトになる差を吸収するための書き方。
export interface TimerRef {
  current: ReturnType<typeof setTimeout> | undefined;
}

// 【補足】再接続の待ち時間（ミリ秒）を計算する。
// 1. reconnectDelayMs が不正（NaN/Infinity/0 以下）なら基準値 1 秒を使う。
// 2. 上限 max は基準値以上に補正する（不正なら基準値そのもの）。
// 3. 試行回数 attempt に応じて base * 2^(attempt-1) の指数バックオフ（exponential backoff）。
// 4. 上限でキャップした後、0.8〜1.2 倍のジッター（jitter）を掛け、多数のクライアントが
//    同時に再接続して daemon に負荷が集中するのを避ける。最終値は 1〜max に収める。
// 例: base=1000, max=30000 なら attempt=1→約1秒, 2→約2秒, 3→約4秒 …, 上限 30 秒。
export function getReconnectDelayMs(
  attempt: number,
  reconnectDelayMs: number,
  maxReconnectDelayMs: number,
): number {
  const base =
    Number.isFinite(reconnectDelayMs) && reconnectDelayMs > 0
      ? reconnectDelayMs
      : 1_000;
  const max =
    Number.isFinite(maxReconnectDelayMs) && maxReconnectDelayMs > 0
      ? Math.max(base, maxReconnectDelayMs)
      : base;
  const exponential = base * 2 ** Math.max(0, attempt - 1);
  const capped = Math.min(exponential, max);
  const jitter = 0.8 + Math.random() * 0.4;
  return Math.min(max, Math.max(1, Math.round(capped * jitter)));
}

// 【補足】delayMs だけ待つ Promise を返す。中断シグナル（AbortSignal）が abort されたら
// その時点で（reject ではなく）resolve して早期に待機を終える。呼び出し側は待機後に
// signal.aborted や状態の変化を自分で確認する前提（DaemonSessionProvider の再接続ループ）。
// finish() はタイマー満了・abort のどちらで呼ばれてもタイマーとリスナーを両方片付ける。
export function delay(delayMs: number, signal: AbortSignal): Promise<void> {
  if (delayMs <= 0) return Promise.resolve();
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(finish, delayMs);
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    }
    signal.addEventListener('abort', finish, { once: true });
  });
}

// 【補足】schedulePassiveAssistantDone で予約したタイマーがあれば取り消す。
// 新しいイベントが届いた・ターン完了を受信した等で「自動終了」が不要になったときに呼ばれる。
export function clearPassiveAssistantDoneTimer(timerRef: TimerRef): void {
  if (timerRef.current === undefined) return;
  clearTimeout(timerRef.current);
  timerRef.current = undefined;
}

// 【補足】一定時間（既定 80ms）イベントが来なければ、表示中のアシスタント出力ブロックを
// `assistant.done` で閉じるタイマーを予約する。履歴の再生（replay）中や、他クライアントが
// 実行中のセッションを受動的に観測（passive observer）している場合のように、明示的な
// 終了イベントを受け取れないことがあるケースで、ストリーミング表示が開きっぱなしになるのを防ぐ。
// - 予約し直すたびに前のタイマーを取り消す（デバウンス動作）。
// - 発火時にアクティブなブロックが無ければ何もしない。
// - onDone は発火後の追加処理（例: プロンプト状態の調整）を呼び出し元が差し込むためのフック。
// DaemonSessionProvider.tsx では観測者モードで 'passive_observer', 3000ms として使われる。
export function schedulePassiveAssistantDone(
  store: DaemonTranscriptStore,
  timerRef: TimerRef,
  reason: string = 'replay',
  delayMs: number = 80,
  onDone?: () => void,
): void {
  clearPassiveAssistantDoneTimer(timerRef);
  timerRef.current = setTimeout(() => {
    timerRef.current = undefined;
    if (!store.getSnapshot().activeAssistantBlockId) return;
    store.dispatch({ type: 'assistant.done', reason });
    onDone?.();
  }, delayMs);
}
