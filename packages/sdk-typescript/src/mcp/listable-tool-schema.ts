/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { toJSONSchema, z, type ZodObject, type ZodRawShape } from 'zod';

// 【補足】このファイルの役割: SDK 利用者が tool() に渡した Zod スキーマ（{ a: z.number(), ... } という
// フィールドの集まり = ZodRawShape）を、MCP の tools/list（ツール一覧の問い合わせ）で
// JSON Schema として出力できる形に整える。
// 問題: Zod には z.date() や z.custom() のように JSON Schema で表現できない型があり、
// 既定の変換ではそこで例外になる → CLI 側がツール一覧を取得できず、ツールが LLM に見えなくなる。
// 対策: 一覧用の JSON Schema 生成だけ「表現できない型は制約なし（{}）」として出力し、
// 実際の引数検証（parse）は元のスキーマのまま厳密に行う。
// 呼び出し元: src/mcp/createSdkMcpServer.ts と src/daemon-mcp/createSdkMcpServer.ts の registerTool() 部分。

// 【補足】Zod v4 のスキーマオブジェクトは内部情報を `_zod` プロパティに持つ（v3 は `_def`）。
// その有無で v4 かどうかを判定する。`'_zod' in field` は JS のプロパティ存在チェック。

function isZodV4Field(field: unknown): boolean {
  return typeof field === 'object' && field !== null && '_zod' in field;
}

function isZodV4Shape(schema: ZodRawShape): boolean {
  return Object.values(schema).every(isZodV4Field);
}

// 【補足】戻り値は「元の shape そのまま（v3 等）」か「z.object() で包んだ ZodObject（v4）」のどちらか。
// McpServer.registerTool() の inputSchema はどちらの形も受け付ける。
export function makeListableToolSchema<Schema extends ZodRawShape>(
  schema: Schema,
): Schema | ZodObject<Schema> {
  // Only Zod 4 (classic and Mini) fields expose `_zod`. Everything else — Zod
  // v3 fields, and shapes this helper does not recognise — goes back untouched
  // so MCP's own zod-compat layer keeps handling it, as it did before this
  // helper knew about schema flavours at all.
  //
  // 日本語
  // `_zod` を持つのは Zod 4（classic 版と Mini 版）のフィールドだけ。それ以外 — Zod v3 のフィールドや、
  // このヘルパーが知らない形の shape — は何も手を加えずに返し、MCP SDK 自身の zod 互換レイヤーに
  // 処理させる。つまり、このヘルパーがスキーマの種類を区別するようになる前と同じ扱いにする。
  if (!isZodV4Shape(schema)) {
    return schema;
  }

  const objectSchema = z.object(schema);
  const listableSchema = z.object(schema);

  // Keep runtime validation unchanged while allowing discovery to represent
  // unrepresentable fields as unconstrained JSON Schema nodes.
  //
  // 日本語
  // 実行時の入力検証（runtime validation）は変えずに、ツール一覧（discovery）では
  // JSON Schema で表現できないフィールドを「制約なし」のノードとして出せるようにする。
  //
  // 【補足】仕組み:
  // 1. 同じ shape から ZodObject を 2 つ作る。objectSchema は変換の元ネタ、listableSchema が返す本体。
  // 2. listableSchema の内部フック `_zod.toJSONSchema` を差し替え、JSON Schema 生成時だけ
  //    objectSchema を unrepresentable: 'any'（表現不能な型は {} = 何でも可）で変換させる。
  //    同じオブジェクトを使うと差し替えたフック自身を再帰的に呼んでしまうため、別インスタンスを使う【推測】。
  // 3. target: 'draft-07' は MCP クライアントが一般的に扱える JSON Schema の版、io: 'input' は
  //    「入力側の型」（.default() 等で変換される前の型）で出力する指定。
  // 4. `$schema` キーは不要なので削除する。
  // parse（検証）は listableSchema 本来の処理のままなので、引数の厳密なチェックは維持される。
  listableSchema._zod.toJSONSchema = () => {
    const jsonSchema = toJSONSchema(objectSchema, {
      target: 'draft-07',
      io: 'input',
      unrepresentable: 'any',
    });
    delete jsonSchema.$schema;
    return jsonSchema;
  };

  return listableSchema;
}
