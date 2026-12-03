/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: zod スキーマなどの「作るのが重い値」を遅延生成（lazy initialization）して
// キャッシュするための小さなヘルパー。protocol/schemas/common.ts・control.ts・sdk-message.ts などで
// `export const Foo = lazySchema(() => z.object(...))` の形で使われ、protocol/index.ts から再エクスポートされる。
// モジュール読み込み時にすべてのスキーマを組み立てると起動が遅くなり、スキーマ同士の相互参照で
// 初期化順の問題（循環参照で undefined を参照する等）も起きやすいため、初回呼び出し時まで生成を遅らせる。

// 【補足】factory は最初の呼び出しで 1 回だけ実行され、以降は同じ値を返す（Java のシングルトンの
// 遅延初期化ホルダーに近い）。`cached ??= factory()` は「cached が null/undefined のときだけ代入して、
// その値を返す」という TypeScript/JavaScript の論理 null 代入演算子。
// 注意: factory が undefined を返す場合はキャッシュされず毎回呼ばれる（スキーマ用途では問題にならない）。
export function lazySchema<T>(factory: () => T): () => T {
  let cached: T | undefined;
  return () => (cached ??= factory());
}
