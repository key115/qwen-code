/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AssistantBlockEvent, StreamEvent } from '../core/query-event.js';
import type { SystemMessage } from '../protocol/transcript/message.js';
import type { NonNullableUsage } from '../protocol/schemas/common.js';

import type { ModelMessage } from '../provider/event/modelCompleteEvent.js';
import type { ModelPartialMessage } from '../provider/aggregate/modelPartialMessage.js';
import type { ModelResponseDelivery } from '../core/model-response-to-query-event.js';

// 【補足】このファイルの役割:
// model-request ディレクトリ（1 回のモデルリクエストの実行・観測・リトライ）で共有する型定義集。
// 実行時のコードは無く、型だけ（TypeScript の型はコンパイル後に消える）。
// 主な利用者: core/model-request-execution.ts（リクエスト実行）、request-scope.ts（観測の配信）、
// credit-usage.ts / core/fork-accounting.ts（完了スナップショットの集計）。

// 【補足】リクエストの発生元を表すラベル（メイン会話、サブエージェントなど）。単なる string の別名。
export type ModelRequestOrigin = string;

/** Passive request observations. No prompt, response body or credentials. （受動的なリクエスト観測記録。プロンプト・応答本文・認証情報は含めない） */
// 【補足】kind の意味: request_started/request_finished=論理リクエストの開始/終了、
// retry_decision/retry_finished=リトライ判断/リトライ終了、physical=実際の HTTP 送信単位の記録、
// queue=サーバー側の待ち行列状態。request_id は今回の試行の ID、initial_request_id は最初の試行の ID。
// at_ms は記録時刻、data は kind ごとの追加情報（自由形式）。
export interface ModelRequestObservation {
  kind:
    | 'request_started'
    | 'request_finished'
    | 'retry_decision'
    | 'retry_finished'
    | 'physical'
    | 'queue';
  request_id: string;
  initial_request_id: string;
  model: string;
  at_ms: number;
  /** The active Provider's attempt position, when available. （分かる場合は、現在のプロバイダーでの試行の番号） */
  attempt?: number;
  data: Record<string, unknown>;
}

// 【補足】観測記録を受け取るコールバックの型（関数型）。Java の関数型インターフェースに相当。
export type ModelRequestObserver = (record: ModelRequestObservation) => void;

// 【補足】正常に完了したモデルリクエスト 1 件のスナップショット。
// ttftMs=最初のトークンまでの時間、durationMs=全体の所要時間、usage=トークン使用量（課金情報含む）、
// thinkingTokens=思考トークン数、finishReason=終了理由（end_turn など）。
export interface ModelRequestCompletedSnapshot {
  requestId: string;
  model: string;
  ttftMs: number;
  durationMs: number;
  usage: NonNullableUsage;
  thinkingTokens: number;
  finishReason: string;
}

// 【補足】論理リクエスト 1 件の最終結果（成功・失敗とも）。
// 「論理リクエスト」とはリトライを含めた 1 回分のモデル呼び出しのまとまりのこと。
export interface ModelRequestFinishedSnapshot {
  requestId: string;
  model: string;
  success: boolean;
  /** Actual inference submissions made for this logical model request. （この論理リクエストのために実際に送信した推論の回数） */
  attemptCount: number;
  /** Runtime retry signals observed for this logical model request. （この論理リクエストで観測された、実行時のリトライ信号の回数） */
  retryCount: number;
  finishReason?: string;
  failureReason?: string;
}

// 【補足】リクエストの診断・計測用コンテキスト。呼び出し側が渡し、実行側が計測値を埋めたり
// コールバック（onCompleted / onFinished / onObservation）で結果を通知したりする。
// loopId=エージェントループの ID、requestIndex=ループ内で何番目のリクエストか、
// isSubagent=サブエージェントからの呼び出しか、userMessageTiming=ユーザー送信から最初の
// モデル呼び出しまでの遅延計測用の情報。
export interface ModelRequestDiagnostic {
  loopId: string;
  requestIndex: number;
  requestMessageCount: number;
  toolSchemaCount: number;
  taskId?: string;
  isSubagent?: boolean;
  querySource?: string;
  userMessageTiming?: {
    submittedAtMs: number;
    /** First logical main-model call; retries retain this owner across request IDs. （最初の論理的なメインモデル呼び出し。リトライでリクエスト ID が変わっても、この持ち主は保持される） */
    firstModelRequestId?: string;
    firstRequestId?: string;
    /** SDK timing keeps its legacy transport-handle-return boundary. （SDK の計測は、従来どおり「通信ハンドルが返った時点」を境界として扱う） */
    firstTransportHandleRequestId?: string;
    latencyMs?: number;
    hookTiming?: { count: number; blockingMs: number };
    extra?: Record<string, unknown>;
    requestExtra?: Record<string, number>;
  };
  onCompleted?: (completion: ModelRequestCompletedSnapshot) => void;
  onFinished?: (result: ModelRequestFinishedSnapshot) => void;
  /** Best-effort observations; throwing must never affect inference or retries. （ベストエフォートの観測。ここで例外が起きても推論やリトライに影響してはならない） */
  onObservation?: ModelRequestObserver;
  isWorkflowAgent?: boolean;
}

// 【補足】リクエスト実行側が呼び出し元へ流すイベントの型: ストリームの部分イベント、
// 確定したアシスタントのブロック、システムメッセージ（進捗・待ち行列状態など）のどれか。
export type ModelRequestRunnerEvent =
  | StreamEvent
  | AssistantBlockEvent
  | SystemMessage;

// 【補足】サーバー側の待ち行列（混雑時の順番待ち）の状態を UI に伝えるシステムメッセージ。
// `SystemMessage & {...}` は交差型（intersection type）で、SystemMessage のプロパティに
// 下記のプロパティを足した型になる（Java でいえばサブクラスでフィールドを追加するイメージ）。
// status: queued=順番待ち中、ready=順番が来た。
export type ModelQueueStatusSystemMessage = SystemMessage & {
  subtype: 'model_queue_status';
  status: 'queued' | 'ready';
  request_id: string;
  request_set_id: string;
  model_key: string;
  queue_type?: string;
  queue_count?: number;
  wait_time_ms?: number;
  queue_wait_elapsed_ms?: number;
  queue_max_wait_ms?: number;
  service_available?: boolean;
};

// 【補足】待ち行列通知を出しすぎないための状態（前回いつ・どの値で通知したか）。
export interface QueueNotificationState {
  emitted: boolean;
  lastEmittedAt: number;
  lastQueueCount?: number;
  lastWaitTimeMs?: number;
}

// 【補足】モデルリクエスト 1 件の最終結果。kind で区別する判別ユニオン:
//   complete    = 応答を最後まで受け取れた（message は完成したメッセージ）
//   interrupted = 途中で終わった（message は途中までの部分メッセージ）。failure.kind は
//                 transport=通信障害、abort=ユーザー中断、refusal=モデルの拒否、terminal=回復不能な失敗。
//                 usageSource はトークン使用量が部分的に分かるか、まったく分からないか。
export type ModelRequestOutcome =
  | {
      kind: 'complete';
      requestId: string;
      message: ModelMessage;
    }
  | {
      kind: 'interrupted';
      requestId: string;
      message: ModelPartialMessage;
      /** 宿主消费边界与模型终态内容分开保存。 （ホスト側が消費済みの境界（どこまで画面等に渡したか）は、モデルの最終状態の内容とは分けて保存する） */
      delivery: ModelResponseDelivery;
      failure: {
        error: unknown;
        kind: 'transport' | 'abort' | 'refusal' | 'terminal';
        usageSource: 'partial' | 'unavailable';
      };
    };
