/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * query — one prompt and the tool calls, hooks and continuations it causes.
 *
 * Execution is event driven: a session event bus routes events between the
 * Conversation, Llm and Tool handlers (see ../event-bus/), and query() only
 * listens. It yields the durable messages and runtime events of the query and
 * returns its Terminal. Prediction forks take their own single-response path.
 *
 * 日本語
 * query — 1 つのプロンプトと、それが引き起こすツール呼び出し・フック・継続処理（continuation）の全体。
 *
 * 実行はイベント駆動である。セッションのイベントバス（event bus）が Conversation・Llm・Tool の
 * 各ハンドラー間でイベントを中継し（../event-bus/ を参照）、query() 自身は聞いているだけ。
 * query() はそのクエリで永続化されるメッセージと実行時イベントを yield し、最後に Terminal（終了状態）を返す。
 * 予測用フォーク（prediction fork）は、応答 1 回だけの別経路を使う。
 *
 * 【補足】このファイルの役割: エージェントループの公開入口 query() と、関連する型・関数の再エクスポート。
 * 実際のループ本体は ../event-bus/query/query-stream.ts の createQueryStream() にある。
 * AsyncGenerator<QueryEvent, Terminal> は「for await で QueryEvent を順に受け取り、
 * 最後に return 値として Terminal を返す」非同期ジェネレーター。Java の Iterator を非同期にし、
 * 終了時に結果値も返せるようにしたものと考えるとよい。
 */

import { readAgentSelectionDefaults } from '../agents/agentModelConfig.js';
import type { QueryEvent, Terminal } from './query-event.js';
import type { QueryParams } from './query-params.js';
import { createQueryStream } from '../event-bus/query/query-stream.js';

export { DEFAULT_MAX_TURNS, type QueryParams } from './query-params.js';
export type { TaskTrigger } from './task-trigger.js';
export {
  classifyTaskTerminal,
  PostCompactContextLimitError,
  type TaskTerminalClassification,
  type TaskTerminalReasonDetail,
} from './query-terminal.js';
export {
  createQueryEventBus,
  type QueryEventRuntime,
} from '../event-bus/runtime.js';

/**
 * Usage:
 *   for await (const event of query(options)) {
 *     switch (event.type) {
 *       case 'request_start': ...
 *       case 'stream_event': ...
 *       case 'assistant_block': ...
 *       case 'assistant':
 *       case 'user':
 *       case 'system':
 *       case 'progress':
 *       case 'attachment':
 *         ...
 *     }
 *   }
 *
 * 日本語
 * 使い方: 上の例のように for await で受け取り、event.type で分岐して処理する。
 * request_start はモデル要求の開始、stream_event はストリーミング中の断片、
 * assistant_block は確定したアシスタント応答のブロック、assistant/user/system などは
 * 会話履歴に残るメッセージを表す。
 *
 * 【補足】処理の流れ:
 * 1. compactSelection（会話圧縮用のモデル選択）は compact 用クエリ以外では使えないので例外にする。
 * 2. サブエージェント（task/fork 用途）なら、エージェント定義の既定モデル選択を読む。
 * 3. 計測・帰属用の「初期モデル名」を優先順位つきで決める（fork/side_question は親の選択を優先）。
 * 4. createQueryStream() に処理を委譲し、そのジェネレーターをそのまま返す。
 */
export function query(
  options: QueryParams,
): AsyncGenerator<QueryEvent, Terminal> {
  if (options.compactSelection && options.modelPurpose !== 'compact') {
    throw new Error('compactSelection is only supported for compact queries');
  }
  const agentDefaults =
    options.config &&
    options.isSubagent &&
    (options.modelPurpose === undefined ||
      options.modelPurpose === 'task' ||
      options.modelPurpose === 'fork')
      ? readAgentSelectionDefaults(
          options.config,
          {
            agentId: options.agentId ?? options.promptId,
            agentType: options.agentType,
          },
          options.modelPurpose,
        )
      : undefined;
  // Before selection, use the existing request intent for attribution.
  // Inference and post-selection diagnostics use the Provider's final selection.
  //
  // 日本語
  // モデル選択が確定する前は、既存のリクエスト意図（指定されたモデル）を帰属情報に使う。
  // 推論そのものと選択後の診断情報には、Provider（モデル提供側）が最終的に選んだモデルを使う。
  // 【補足】`a ?? b ?? c` は「最初に null/undefined でない値」を採用する連鎖。最後の '' は全部未指定の場合。
  const initialModel =
    (options.modelPurpose === 'fork' || options.modelPurpose === 'side_question'
      ? options.parentSelection?.model.key
      : undefined) ??
    options.compactSelection?.model.key ??
    options.querySelection?.key ??
    agentDefaults?.key ??
    options.parentSelection?.model.key ??
    options.config?.getModel() ??
    '';
  return createQueryStream(options, initialModel);
}
