/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OpenAI Responses API 形式のリクエスト本文を、Qoder ゲートウェイが受け付ける形に整形する
// prepareQoderResponsesBody() を提供する。呼び出し元は同じディレクトリの inference.ts の stream()。
// やっていること: (1) 計上用 metadata の追加、(2) ゲートウェイが受け付けないフィールドの削除、
// (3) ゲートウェイ側の不具合回避（並列ツール呼び出しの無効化）。

import type { ResponseCreateParamsStreaming } from 'openai/resources/responses/responses';

import type { QoderInferenceBusiness } from '../../api/inference/inference.js';
import { QODER_SESSION_TYPE } from '../../../regions.js';

export interface QoderResponsesBodyOptions {
  readonly business?: QoderInferenceBusiness;
  readonly taskId?: string;
  readonly sourceSessionId?: string;
  readonly contextLength?: number;
}

/**
 * Qoder 网关对 Responses 请求体的裁剪规则：
 * 只保留无状态全量重放所需的字段，剔除网关不接受的采样/缓存/会话字段，
 * 并补上计费场景元数据。协议映射本身复用宿主的 Responses 请求构造器。
 *
 * 日本語
 * Qoder ゲートウェイ向けに Responses リクエスト本文を削り込むルール:
 * ステートレスな全量再送（毎回会話履歴を丸ごと送る方式）に必要なフィールドだけを残し、
 * ゲートウェイが受け付けないサンプリング/キャッシュ/セッション系のフィールドを取り除き、
 * 課金シーン用の metadata を補う。プロトコルの対応付け自体はホスト側の Responses リクエスト構築処理を再利用する。
 *
 * 【補足】具体的に削除・変更するもの:
 * - stream: true / store: false を強制（サーバー側に会話を保存しない）。
 * - prompt_cache_key / prompt_cache_options / temperature / top_p / service_tier / previous_response_id を削除。
 *   previous_response_id を消すのは、store: false でサーバーに前回応答が残らないため。
 * - truncation: 'auto' を削除、include は 'reasoning.encrypted_content' だけ残す、text.verbosity と reasoning.summary を削除。
 * - 入力メッセージ内の prompt_cache_breakpoint を削除。
 */
export function prepareQoderResponsesBody(
  body: ResponseCreateParamsStreaming,
  options: QoderResponsesBodyOptions,
): ResponseCreateParamsStreaming {
  // 【補足】スプレッド構文 `{ ...body }` で浅いコピーを作るので、呼び出し元の body は変更しない。
  // metadata のキーはサーバー側の命名に合わせて snake_case。値がある項目だけを条件付きスプレッドで足している。
  // context_length は正の安全な整数のときだけ文字列化して送る。
  // `as ... & Record<string, unknown>` は、OpenAI 型に無いキーも delete できるようにするための型アサーション。
  const prepared = {
    ...body,
    stream: true,
    store: false,
    metadata: {
      ...body.metadata,
      session_type: QODER_SESSION_TYPE,
      ...(options.taskId !== undefined ? { task_id: options.taskId } : {}),
      ...(options.sourceSessionId !== undefined
        ? { source_session_id: options.sourceSessionId }
        : {}),
      ...(options.business
        ? {
            business_id: options.business.id,
            business_type: options.business.type,
            ...(options.business.sub_task !== undefined
              ? { sub_task: options.business.sub_task }
              : {}),
            ...(options.business.model_key !== undefined
              ? { model_key: options.business.model_key }
              : {}),
          }
        : {}),
      ...(options.contextLength !== undefined &&
      Number.isSafeInteger(options.contextLength) &&
      options.contextLength > 0
        ? { context_length: String(options.contextLength) }
        : {}),
    },
  } as ResponseCreateParamsStreaming & Record<string, unknown>;

  delete prepared['prompt_cache_key'];
  delete prepared['prompt_cache_options'];
  delete prepared['temperature'];
  delete prepared['top_p'];
  delete prepared['service_tier'];
  delete prepared['previous_response_id'];

  // The gateway's auto/router upstream has emitted malformed parallel
  // tool-call ids for the full tool set; sequential calls avoid that shape.
  // ゲートウェイの auto/router 上流が、ツール一式を渡したときに不正な形の並列ツール呼び出し ID を出したことがある。
  // 逐次呼び出しにすればその形にならない。
  if (Array.isArray(prepared.tools) && prepared.tools.length > 0) {
    prepared.parallel_tool_calls = false;
  }

  if (prepared.truncation === 'auto') {
    delete prepared['truncation'];
  }

  if (Array.isArray(prepared.include)) {
    const include = prepared.include.filter(
      (item) => item === 'reasoning.encrypted_content',
    );
    if (include.length > 0) {
      prepared.include = include;
    } else {
      delete prepared['include'];
    }
  }

  if (prepared.text) {
    const text = { ...prepared.text };
    delete (text as { verbosity?: unknown }).verbosity;
    if (Object.keys(text).length > 0) {
      prepared.text = text;
    } else {
      delete prepared['text'];
    }
  }

  if (Array.isArray(prepared.input)) {
    prepared.input = stripPromptCacheBreakpoints(prepared.input);
  }

  if (prepared.reasoning) {
    const reasoning = { ...prepared.reasoning };
    delete reasoning.summary;
    prepared.reasoning = reasoning;
  }

  return prepared;
}

// 【補足】入力メッセージの content / output 配列の各パーツから prompt_cache_breakpoint を取り除く（元配列は変更せずコピーを返す）。
// プロンプトキャッシュの区切り指定は他プロバイダー向けの拡張で、Qoder ゲートウェイは受け付けないため【推測】。
function stripPromptCacheBreakpoints(
  input: ResponseCreateParamsStreaming['input'],
): ResponseCreateParamsStreaming['input'] {
  if (!Array.isArray(input)) {
    return input;
  }
  return input.map((item) => {
    if (!item || typeof item !== 'object') {
      return item;
    }
    const copy = { ...item } as Record<string, unknown>;
    if (Array.isArray(copy['content'])) {
      copy['content'] = copy['content'].map(stripBreakpointPart);
    }
    if (Array.isArray(copy['output'])) {
      copy['output'] = copy['output'].map(stripBreakpointPart);
    }
    return copy as unknown as (typeof input)[number];
  });
}

function stripBreakpointPart(part: unknown): unknown {
  if (!part || typeof part !== 'object') {
    return part;
  }
  const copy = { ...(part as Record<string, unknown>) };
  delete copy['prompt_cache_breakpoint'];
  return copy;
}
