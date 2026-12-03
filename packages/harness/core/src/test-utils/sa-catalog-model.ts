/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Model } from '../provider/model/model.js';
import type { ListedModelEntryFixture } from './listed-model-entry.js';
import { testListedModel } from './listed-model.js';

// 【補足】このファイルの役割: SA（サービスアカウント / Service Account）プラットフォームの
// モデル一覧（カタログ）に載っている想定のモデルを、テスト用に 1 行で作るヘルパー。
// 実体は listed-model.ts の testListedModel() に price_factor: 0.3 を既定値として渡しているだけ。
// 価格係数つきモデルの扱い（課金表示やモデル選択）を検証するテストから使われる。

/** SA 平台模型夹具：默认带 0.3 价格系数的 system 来源服务端模型。 */
// （上の中国語コメントの訳）SA プラットフォームのモデル用フィクスチャ: 既定で価格係数 0.3 を持つ、
// system 由来のサーバー側モデルを返す。
// 【補足】overrides はスプレッド構文（...）で後から展開されるので、price_factor を含め任意の項目を上書きできる。
export function testServiceAccountCatalogModel(
  key: string,
  overrides: Partial<ListedModelEntryFixture> = {},
): Model {
  return testListedModel(key, { price_factor: 0.3, ...overrides });
}
