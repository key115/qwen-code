/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Custom Provider 用 API のファサード（窓口）実装 CustomApiImpl を定義する。
// 1 つのクライアントが持つ出站パイプライン（Pipeline）を受け取り、プロトコル別の推論 API 群
// （inference.chatCompletions / responses / messages / gemini）へ配る。
// 生成元: packages/harness/core/src/client/customClientImpl.ts の CustomClientImpl コンストラクター。
// 利用側: packages/harness/core/src/provider/transport/impl/*Transport.ts が client.api.inference.* を呼ぶ。
import type { CustomApi } from '../api/custom.js';
import type { CustomInferenceApi } from '../api/inference/inference.js';
import type { Pipeline } from '../pipeline/pipeline.js';
import { CustomInferenceApiImpl } from './inference/inference.js';

/** The custom-provider API facade owned by one client instance. （1 つのクライアントインスタンスが所有する Custom Provider API のファサード。） */
export class CustomApiImpl implements CustomApi {
  readonly inference: CustomInferenceApi;

  constructor(pipeline: Pipeline) {
    this.inference = new CustomInferenceApiImpl(pipeline);
  }
}
