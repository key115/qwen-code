/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: カスタムプロバイダー（ユーザーが設定したモデルサービス）用クライアントが持つ
// API ファサード（窓口）の型。現状は推論（inference）API だけを束ねる。
// 実装は client/impl/custom.ts の CustomApiImpl、保持者は client/customClientImpl.ts の CustomClientImpl.api。
import type { CustomInferenceApi } from './inference/inference.js';

/** The custom-provider API facade owned by one client instance. （1 つのクライアントインスタンスが所有する、カスタムプロバイダー用 API のファサード） */
export interface CustomApi {
  /** The inference API facade for chat/responses/messages protocols. （chat / responses / messages 各プロトコル向けの推論 API ファサード） */
  readonly inference: CustomInferenceApi;
}
