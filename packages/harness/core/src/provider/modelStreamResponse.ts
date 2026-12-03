/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ModelStreamEvent } from './event/modelStreamEvent.js';
import type {
  ModelCompleteEvent,
  ModelMessage,
} from './event/modelCompleteEvent.js';

import type { ModelPartialMessage } from './aggregate/modelPartialMessage.js';

// 【補足】このファイルの役割: ModelProvider.inference()（modelProvider.ts）が返す応答の型
// ModelStreamResponse の定義。実体は modelStreamResponseFactory.ts で生成される。

/**
 * Dual-channel model stream response.
 *
 * - `events`: protocol-neutral block-lifecycle events for incremental
 *   rendering (UI/TUI/SDK consume token and block boundaries in real time).
 * - `completed`: the aggregated outcome, resolved once the stream ends.
 *   Callers that only need the final content `await` this and never touch
 *   the event leg; the underlying stream is still pumped to completion.
 * - `cancel`: best-effort abort of the underlying transport.
 *
 * Both legs share one drive loop: consuming either one feeds the other, and
 * a stream failure surfaces in both (iteration throws; `completed` rejects).
 * The failure is always a ModelInferenceError, or an AbortError when the
 * request was cancelled.
 *
 * 日本語
 * 2 系統（dual-channel）のモデルストリーム応答。
 *
 * - `events`: 逐次描画用の、プロトコル非依存なブロックのライフサイクルイベント
 *   （UI/TUI/SDK がトークンやブロック境界をリアルタイムに受け取る）。
 * - `completed`: ストリーム終了時に解決される、集約済みの最終結果。最終内容だけが
 *   必要な呼び出し側はこれを `await` すればよく、イベント側に触れる必要はない
 *   （その場合も裏のストリームは最後まで読み進められる）。
 * - `cancel`: 下位の通信をベストエフォートで中断する。
 *
 * 2 系統は 1 つの駆動ループを共有する: どちらを消費しても他方へ供給され、ストリームの失敗は
 * 両方に現れる（反復は例外を投げ、`completed` は reject される）。失敗は常に ModelInferenceError か、
 * キャンセル時の AbortError である。
 *
 * 【補足】`AsyncIterable` は `for await (const ev of response.events)` で順に読める非同期の列
 * （Java の Stream/Flow に近い）。partial は途中までの内容（中断時などに使う）を返す。
 * 生成は modelStreamResponseFactory.ts の createModelStreamResponse() が担当する。
 */
export interface ModelStreamResponse {
  readonly events: AsyncIterable<ModelStreamEvent | ModelCompleteEvent>;
  readonly completed: Promise<ModelMessage>;
  readonly partial: Promise<ModelPartialMessage>;
  cancel?(reason?: unknown): void | Promise<void>;
}
