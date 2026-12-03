/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 汎用のモデル型 Model（core/src/provider/model/model.ts）に、
// Qoder/Qwen サーバー由来のモデルが追加で持つ任意フィールドを重ねた型と、モデルの出所を判定するヘルパーを定義する。
// - isQwenServerModel は core/src/prompts/turn-prompt-resolver.ts（サーバーモデル向けプロンプト選択）、
//   isDirectConnectionModel は cli/src/session/buildSessionModelList.ts（モデル一覧の構築）、
//   isCustomProviderModel は core/src/provider/custom/registry.ts などから使われる。
// - 出所は Model.source で区別する: 'qoder' = 平台（サーバー）提供、それ以外 = カスタムプロバイダーの providerId。

import type { Model } from '../../provider/model/model.js';
import type { ModelStrategy } from './types.js';

/**
 * 服务端模型与宿主注入的直连模型在通用 Model
 * 之上叠加的可选字段。core 不依赖产品包，按结构读取；任何 Model 都可
 * 直接赋给 {@link QoderListedModel}。
 *
 * 日本語
 * サーバー提供モデルとホストが注入した直結（direct connection）モデルが、汎用 Model の上に重ねる任意フィールド。
 * core は製品パッケージに依存しないため構造的に（フィールド名で）読み取る。どの Model も
 * {@link QoderListedModel} にそのまま代入できる（全フィールドが省略可能なため）。
 */
export interface QoderModelFields {
  readonly description?: string;
  readonly descriptionEn?: string;
  readonly isNew?: boolean;
  readonly tags?: readonly string[];
  /** 服务端来源桶（'system' / 'organization' 等）。 （サーバー側の出所区分。'system' / 'organization' など） */
  readonly catalogSource?: string;
  readonly serverScene?: string;
  readonly outerProvider?: string;
  readonly format?: string;
  readonly strategies?: readonly ModelStrategy[];
  readonly icon?: string;
  /** 直连模型的连接材料（不含密钥字段的结构读取面）。 （直結モデルの接続情報。API キー等の秘密フィールドは含めない読み取り用の形） */
  readonly connection?: {
    readonly provider?: string;
    readonly model?: string;
    readonly type?: string;
    readonly url?: string;
    readonly format?: string;
  };
}

// 【補足】`A & B` は交差型（intersection type）。両方の型のフィールドをすべて持つ型になる（Java の多重 interface 実装に近い）。
export type QoderListedModel = Model & QoderModelFields;

/** 直连模型：由平台 provider 列出且带连接材料。 （直結モデル: 平台プロバイダーが列挙し、接続情報を持つもの） */
// 【補足】`'connection' in model` はプロパティの有無を実行時に調べる JS の in 演算子。値が undefined でもキーがあれば true。
export function isDirectConnectionModel(model: Model): boolean {
  return model.source === 'qoder' && 'connection' in model;
}

/** 服务端下发的模型（不含直连模型与 custom provider）。 （サーバーが配信するモデル。直結モデルとカスタムプロバイダーは含まない） */
export function isQwenServerModel(model: Model): boolean {
  return model.source === 'qoder' && !('connection' in model);
}

/** custom provider 模型：source 是 custom provider 的 providerId。 （カスタムプロバイダーのモデル: source がそのプロバイダーの providerId になっている） */
export function isCustomProviderModel(model: Model): boolean {
  return model.source !== 'qoder';
}
