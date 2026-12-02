/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 任意の Promise にタイムアウトを付ける小さなユーティリティ withTimeout() を提供する。
// ブリッジ（ACP 子プロセスとの通信層）で「相手が応答しなくなったら待ち続けない」ために使う。
// 主な呼び出し元:
// - packages/acp-bridge/src/session-control-plane.ts（実行エンジン選択、sessionClose / workspaceChange 拡張メソッド、
//   unstable_setSessionModel によるモデル切り替えなど）
// - packages/acp-bridge/src/channel-transport.ts（チャネルの kill() 待ち）
// タイムアウト時は packages/acp-bridge/src/status.ts の BridgeTimeoutError で reject する。

import { BridgeTimeoutError } from './status.js';

/**
 * Race `p` against a timeout. The timeout REJECTS the returned
 * promise but does NOT abort the underlying operation — `p` keeps
 * running to completion (or its own failure) and its eventual
 * resolution is silently dropped.
 *
 * Stage 1 limitation: for `unstable_setSessionModel` the agent may
 * complete the model switch AFTER we surfaced the timeout to the
 * HTTP caller, leading to drift between caller's perceived model
 * and agent's actual model. Subscribers also see contradictory
 * SSE events (`model_switch_failed` from the timeout, then a late
 * `model_switched` if the agent succeeds). Acceptable for Stage 1
 * because:
 *   1. ACP's `unstable_setSessionModel` doesn't accept a cancel
 *      signal yet (the SDK's `prompt` does, hence `sendPrompt`'s
 *      explicit `cancel` notification on abort).
 *   2. Model switches complete in milliseconds in practice; a
 *      timeout firing means the agent is genuinely wedged, not
 *      just slow, and would have been DOA anyway.
 * Stage 2 will add abort plumbing once ACP exposes a cancel hook
 * for `unstable_setSessionModel`. Tracked in the model-change
 * concurrency notes in `applyModelServiceId`. BSA0C suggested a
 * `modelSwitchTimedOut` flag + `model_switch_late_success`
 * synthetic frame for full observability of the divergent state;
 * recorded as a Stage 2 follow-up so the timeout/late-success
 * handshake is implemented once across both ACP-side cancel and
 * the bridge-side state flag (rather than just papering over the
 * symptom).
 *
 * 日本語
 * `p` とタイムアウトを競争（race）させる。タイムアウトは返り値の Promise を
 * reject するが、元の処理を中断（abort）は**しない** — `p` は完了（または自身の失敗）まで
 * 走り続け、その最終結果は黙って捨てられる。
 *
 * Stage 1 の制限: `unstable_setSessionModel` では、HTTP 呼び出し元にタイムアウトを返した**後で**
 * エージェントがモデル切り替えを完了することがあり、呼び出し元が認識しているモデルと
 * エージェントの実際のモデルがずれる（drift）。購読者も矛盾した SSE イベント
 * （タイムアウトによる `model_switch_failed` の後に、エージェントが成功すれば遅れて `model_switched`）を受け取る。
 * Stage 1 ではこれを許容する。理由:
 *   1. ACP の `unstable_setSessionModel` はまだキャンセルシグナルを受け付けない
 *      （SDK の `prompt` は受け付けるので、`sendPrompt` は中断時に明示的な `cancel` 通知を送っている）。
 *   2. モデル切り替えは実際には数ミリ秒で終わるので、タイムアウトが発火するのは
 *      エージェントが本当に固まっている（wedged）ときであり、単に遅いのではなく、どのみち使い物にならない（DOA）。
 * Stage 2 で、ACP が `unstable_setSessionModel` のキャンセルフックを公開したら中断の配線（abort plumbing）を追加する。
 * `applyModelServiceId` 内のモデル変更並行性に関するメモで追跡している。BSA0C（レビュー指摘）は、
 * 食い違った状態を完全に観測できるよう `modelSwitchTimedOut` フラグと `model_switch_late_success`
 * 合成フレームを提案した。これは Stage 2 のフォローアップとして記録しており、タイムアウト／遅延成功の
 * ハンドシェイクを、ACP 側のキャンセルとブリッジ側の状態フラグの両方にまたがって一度で実装する
 * （症状を取り繕うだけにしないため）。
 *
 * 【補足】引数: p = 待つ対象の Promise、ms = タイムアウト（ミリ秒）、label = タイムアウトエラーに載せる
 * 操作名（診断用）。戻り値は p の結果。ジェネリクス `<T>` は Java の `<T>` と同様に結果型をそのまま引き継ぐ。
 */
export async function withTimeout<T>(
  p: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  // 【補足】reject しかしない Promise。型 `Promise<never>` は「決して値で resolve しない」ことを表すので、
  // Promise.race([p, timeoutP]) の結果型は Promise<T> のままになる。
  const timeoutP = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new BridgeTimeoutError(label, ms)), ms);
  });
  try {
    return await Promise.race([p, timeoutP]);
  } finally {
    // 【補足】p が先に決着してもタイマーを必ず解除する。解除しないとタイマーがイベントループを
    // 生かし続け（プロセス終了を遅らせ）、後から不要な reject が発生する。
    if (timer) clearTimeout(timer);
  }
}
