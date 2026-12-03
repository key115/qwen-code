/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ModelInferenceError } from '../modelInferenceError.js';
import type { QoderInferenceBusiness } from '../../qoder/api/client/api/inference/inference.js';
import type { ModelStreamRequest } from '../modelStreamRequest.js';

// 【補足】このファイルの役割: Qoder 公式プロバイダー向けに、汎用の ModelStreamRequest（../modelStreamRequest.ts）へ
// 課金・統計の帰属情報（セッション ID、リクエスト ID、タスク ID、business）を追加した拡張型と、
// 推論開始前にその情報を固定化するスナップショット関数を定義する。
// 呼び出し元: qoderProvider.ts の inference()。送信は qoderResponsesTransport.ts が行う。

/** The open API consumes a subset of the runtime's existing Qoder context. （公開 API は、ランタイムに既にある Qoder コンテキストの一部だけを使う） */
export interface QoderRequestContext {
  readonly identity: {
    readonly sessionId?: string;
    readonly sourceSessionId?: string;
    readonly requestSetId?: string;
    readonly requestId?: string;
  };
  readonly taskRouting?: {
    readonly taskId?: string;
    readonly policyTaskId?: string;
    readonly omitTaskId?: boolean;
  };
  readonly business?: QoderInferenceBusiness;
}

export interface QoderModelStreamRequest extends ModelStreamRequest {
  /** Standalone utility requests can have no parent execution or business. （単独のユーティリティ的なリクエストでは、親の実行や business が無いこともある） */
  readonly qoder?: QoderRequestContext;
}

/**
 * Snapshot only the consumed attribution fields before inference starts.
 * No account state, global context lookup, or new business ID is introduced.
 *
 * 日本語
 * 推論開始前に、使用する帰属フィールドだけをスナップショット（複製して固定）する。
 * アカウント状態の参照、グローバルなコンテキスト検索、新しい business ID の発行は一切行わない。
 *
 * 【補足】Object.freeze で凍結したコピーを作るのは、推論中（リトライを含む）に呼び出し元が元のオブジェクトを
 * 書き換えても送信内容が変わらないようにするため。business があるのに id / type が空なら、送信前に
 * invalid_request の ModelInferenceError を投げる（phase は出力前なので before_output）。
 * `request as QoderModelStreamRequest` は型アサーション（実行時チェックの無いキャスト）。
 */
export function snapshotQoderModelRequest(
  request: ModelStreamRequest,
): QoderModelStreamRequest {
  const context = (request as QoderModelStreamRequest).qoder;
  if (!context) return { ...request };
  const business = context.business;
  if (business && (!business.id?.trim() || !business.type?.trim())) {
    throw new ModelInferenceError(
      'Qoder business attribution requires a non-empty id and type',
      { kind: 'invalid_request', phase: 'before_output' },
    );
  }
  return {
    ...request,
    qoder: Object.freeze({
      identity: Object.freeze({ ...context.identity }),
      ...(context.taskRouting
        ? { taskRouting: Object.freeze({ ...context.taskRouting }) }
        : {}),
      ...(business
        ? {
            business: Object.freeze({
              id: business.id,
              type: business.type,
              ...(business.sub_task !== undefined
                ? { sub_task: business.sub_task }
                : {}),
              ...(business.model_key !== undefined
                ? { model_key: business.model_key }
                : {}),
            }),
          }
        : {}),
    }),
  };
}
