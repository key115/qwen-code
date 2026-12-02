/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Daemon SSE event-`type` wire literals shared across the daemon publisher
 * (`acp-bridge`), the SDK validator/reducer, and the browser consumer.
 *
 * Kept in this DEPENDENCY-FREE module (no `import type` from core, unlike
 * `bridgeTypes.ts`) so the SDK can re-export these from `@qwen-code/sdk/daemon`
 * via its build-time devDep on acp-bridge WITHOUT pulling acp-bridge's type
 * graph into the SDK's bundled `.d.ts` — the same lightweight pattern as
 * `mcpTimeouts.ts`.
 *
 * 日本語
 * デーモンの SSE（Server-Sent Events）イベントの `type` 文字列（ワイヤー上のリテラル）を、
 * デーモン側の発行者（`acp-bridge`）、SDK のバリデーター/リデューサー、ブラウザー側の
 * 消費者で共有するための定義。
 *
 * `bridgeTypes.ts` と違い core からの `import type` すら持たない「依存ゼロ」のモジュールに
 * 置いている。これにより SDK は acp-bridge へのビルド時 devDependency 経由で
 * `@qwen-code/sdk/daemon` からこれらを再エクスポートでき、しかも acp-bridge の型グラフを
 * SDK のバンドル済み `.d.ts` に引き込まずに済む。`mcpTimeouts.ts` と同じ軽量パターン。
 * 【補足】このファイルの役割: 上記の共有定数置き場。発行側は bridgeClient.ts /
 * session-control-plane.ts、受信側は packages/sdk-typescript/src/daemon/events.ts と
 * packages/web-shell/client/daemon/midTurnInjectedSidechannel.ts など。
 */

/**
 * Published when the daemon drains queued mid-turn messages into the running
 * turn. The browser consumes it to move those messages out of its pending queue
 * so they aren't resent as the next turn (a transient dedupe signal). Single
 * source of truth: a rename here propagates to every importer, so it can't
 * silently break browser-side dedup. `data: { sessionId, messages: string[] }`.
 *
 * 日本語
 * 実行中ターンの途中で送られてキューに溜まっていたメッセージを、デーモンが実行中の
 * ターンへ流し込んだ（drain した）ときに発行される。ブラウザーはこれを受けて該当
 * メッセージを保留キューから外し、次のターンとして再送しないようにする（一時的な重複排除の
 * シグナル）。唯一の定義元: ここで名前を変えればすべての import 元に伝わるので、ブラウザー側の
 * 重複排除が気付かないうちに壊れることはない。`data: { sessionId, messages: string[] }`。
 * 【補足】bridgeClient.ts で発行される。
 */
export const MID_TURN_MESSAGE_INJECTED_EVENT = 'mid_turn_message_injected';

/**
 * Published when a prompt is accepted into the per-session FIFO queue
 * (i.e. a previous prompt is still running, so this one must wait).
 * The first prompt on an idle session does NOT publish this event —
 * it starts immediately without queueing.
 * `data: { sessionId, promptId, text, queuedAt }`.
 *
 * 日本語
 * プロンプトがセッション単位の FIFO キューに受け付けられたときに発行される
 * （つまり前のプロンプトがまだ実行中で、このプロンプトは待つ必要がある場合）。
 * アイドル状態のセッションへの最初のプロンプトはこのイベントを発行しない —
 * キューに入らず即座に開始されるため。
 * `data: { sessionId, promptId, text, queuedAt }`。
 */
export const PENDING_PROMPT_ADDED_EVENT = 'pending_prompt_added';

/**
 * Published when a queued prompt begins dispatch (reaches the head of the
 * FIFO). `data: { sessionId, promptId, text }`.
 *
 * 日本語
 * キュー待ちのプロンプトの送出（dispatch）が始まったとき（FIFO の先頭に来たとき）に
 * 発行される。`data: { sessionId, promptId, text }`。
 */
export const PENDING_PROMPT_STARTED_EVENT = 'pending_prompt_started';

/**
 * Published when a pending prompt settles (completed normally or
 * explicitly removed). `data: { sessionId, promptId, state:
 * 'completed' | 'removed' }`. Errors during prompt execution still
 * produce `'completed'` — the terminal SSE event (`turn_error`)
 * carries the actual error detail.
 *
 * 日本語
 * 保留中のプロンプトが決着したとき（正常完了、または明示的に削除されたとき）に発行される。
 * `data: { sessionId, promptId, state: 'completed' | 'removed' }`。プロンプト実行中に
 * エラーが起きても `'completed'` になる — 実際のエラー詳細は終端の SSE イベント
 * （`turn_error`）が運ぶ。
 */
export const PENDING_PROMPT_COMPLETED_EVENT = 'pending_prompt_completed';
