/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: auth / models / inference の 3 つの API をまとめた QoderApi 型を定義し、
// 各 API の型を再エクスポート（`export *`）する入口。QoderClient.api の型として使われる。

import type { QoderAuthApi } from './auth/auth.js';
import type { QoderInferenceApi } from './inference/inference.js';
import type { QoderModelsApi } from './models/models.js';

/** The single public facade for Qoder account and gateway capabilities. （Qoder のアカウント機能とゲートウェイ機能をまとめた唯一の公開ファサード。） */
export interface QoderApi {
  readonly auth: QoderAuthApi;
  readonly models: QoderModelsApi;
  readonly inference: QoderInferenceApi;
}

export * from './auth/auth.js';
export * from './inference/inference.js';
export * from './models/models.js';
