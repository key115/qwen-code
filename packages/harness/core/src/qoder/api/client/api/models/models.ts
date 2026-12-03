/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qoder アカウントで利用可能なモデル一覧を取得する API（QoderClient.api.models）の型定義。
// 実装は impl/models/models.ts、呼び出し元は model-resolver.ts（client.api.models.list()）。

import type { QoderModelCatalogEntry } from '../../../model-catalog.js';

export interface QoderModelsListOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

/** Qoder account model catalog (`categories=qcode`). （Qoder アカウントのモデルカタログ。`categories=qcode` で絞り込んだもの。） */
export interface QoderModelsApi {
  list(options?: QoderModelsListOptions): Promise<QoderModelCatalogEntry[]>;
}
