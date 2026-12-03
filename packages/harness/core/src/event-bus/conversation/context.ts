/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// ConversationHandler（conversation-handler.ts）が、分割された各処理ファイル
// （submit.ts / model-settled.ts / tools-settled.ts / presentation.ts）に渡す
// 「操作の窓口」インターフェース ConversationContext を定義する。
// 実体は conversation-handler.ts の context() メソッドで毎回組み立てられる。
// 各処理ファイルはバスやストアを直接触らず、このコンテキスト経由で
// 出力（emit）・次のモデル要求（request）・終了（finish）などを行う。

import type { HookCoordinatorAdapter } from '../../core/hook-coordinator-types.js';
import type { Message } from '../../protocol/transcript/message.js';
import type { ToolExecutionSummary } from '../../tool-executor/index.js';
import type { QueryEvent, Terminal } from '../../core/query-event.js';
import type { RequestReason, ToolCancelReason } from '../events.js';
import type { QueryState, ToolContinuation } from '../state.js';

export interface FinishOptions {
  /** query() rethrows this after QueryEnd. （query() が QueryEnd の後にこのエラーを再スローする） */
  thrownError?: unknown;
}

// 【補足】各メンバーの意味:
// - state: このクエリの状態（QueryState）。書き込めるのは Conversation 側だけ。
// - emit: 利用者（UI / SDK）向けの出力イベントを query.output として流す（制御フローには影響しない）。
// - finish: 終了理由（Terminal）を確定して後片付けし、query.finished を発行する。
// - terminalBase: Terminal に共通で入れるターン数・使用量（usage）・経過時間を作る。
// - cancelTools: 実行中のツールに tool.cancel を送る。
// - checkpointTurn: キャッシュ安全なスナップショット（onCacheSafeSnapshot）を保存する。
// - fireStopFailure: 失敗時の Stop 系フックを安全に（例外を漏らさず）起動する。
// - toolSummary: 現在のラウンドのツール実行結果の要約を返す。
export interface ConversationContext {
  readonly state: QueryState;
  readonly hookCoordinator?: HookCoordinatorAdapter;
  emit(event: QueryEvent): void;
  /** Checks maxTurns, opens a round and publishes llm.request. （maxTurns を確認し、新しいラウンドを開いて llm.request を発行する） */
  request(reason: RequestReason, cause?: unknown): Promise<void>;
  finish(terminal: Terminal, options?: FinishOptions): Promise<void>;
  terminalBase(
    numTurns: number,
  ): Pick<Terminal, 'numTurns' | 'usage' | 'durationMs'>;
  cancelTools(reason: ToolCancelReason): void;
  /** Continue on tool.settled; the summary is in round.toolSummary. （tool.settled を受けたときの続きの処理を予約する。結果の要約は round.toolSummary にある） */
  afterTools(continuation: ToolContinuation): void;
  checkpointTurn(trailing?: Message[]): void;
  fireStopFailure(
    error: Parameters<HookCoordinatorAdapter['fireStopFailure']>[0],
    options: Parameters<HookCoordinatorAdapter['fireStopFailure']>[1],
    model?: string,
  ): Promise<void>;
  toolSummary(): ToolExecutionSummary;
}
