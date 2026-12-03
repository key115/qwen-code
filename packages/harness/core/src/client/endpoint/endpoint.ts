/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 出站（outbound）リクエストの宛先「端点（Endpoint）」を表す型と定数を定義する。
// 端点の種類（EndpointType）・公開範囲（EndpointScope）・出所（EndpointSource）を
// 「ブランド型（branded type）」として区別し、ただの string と取り違えないようにしている。
// 主な利用箇所: endpointResolver.ts（解決結果の型）、pipeline/valve/endpointValve.ts（URL の origin 補完）、
// packages/harness/core/src/provider/impl/customProviderConfig.ts の resolve()（INFERENCE/PUBLIC/CUSTOM_PROVIDER を返す）。

// 【補足】ブランド型の仕組み: `declare const x: unique symbol` は実行時には存在しない型専用シンボル。
// `string & { readonly [x]: '...' }` と交差型にすることで、構造的型付け（structural typing）の
// TypeScript でも Java の別クラスのように「EndpointType と普通の string は互換でない」扱いにできる。
// 値を作るときは `'inference' as EndpointType` のように as で明示的にキャストする。
declare const endpointType: unique symbol;
export type EndpointType = string & {
  readonly [endpointType]: 'EndpointType';
};

// 【補足】推論（LLM 呼び出し）用の端点種別。現状 Custom Provider が解決できる唯一の種別。
export const INFERENCE = 'inference' as EndpointType;

declare const endpointScope: unique symbol;
export type EndpointScope = string & {
  readonly [endpointScope]: 'EndpointScope';
};

// 【補足】公開インターネット上の端点であることを示すスコープ。
export const PUBLIC = 'public' as EndpointScope;

declare const endpointSource: unique symbol;
export type EndpointSource = string & {
  readonly [endpointSource]: 'EndpointSource';
};

// 【補足】端点がユーザー設定の Custom Provider（固定 baseUrl）から来たことを示す出所ラベル。
export const CUSTOM_PROVIDER = 'custom-provider' as EndpointSource;

/** 一个具体端点：解析键、ORIGIN 与归属节点池。 （1 つの具体的な端点：解決キー・ORIGIN・所属ノードプール。） */
export interface Endpoint {
  // 【補足】origin は「スキーム + ホスト + ポート (+ パス接頭辞)」の基底 URL（例: https://api.example.com/v1）。
  // EndpointValve が CustomRequest.setOrigin() に渡し、相対パスと結合して完全な URL になる。
  readonly origin: string;
  readonly type: EndpointType;
  readonly scope: EndpointScope;
}
