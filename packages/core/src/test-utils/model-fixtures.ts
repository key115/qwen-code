/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Builders for the model-facing shapes core tests build most often:
// conversation content, function-call and function-response parts,
// streamed response chunks, and the streams that carry them.
//
// Each builder emits exactly the keys its arguments name, in the key order
// the hand-written literals use, and nothing else: an omitted optional
// argument means an absent key, never `undefined`. A test that needs an
// unusual shape (extra fields, missing `content`, a candidate without
// `role`) should keep its literal; that shape is usually the point.
//
// 日本語
// core のテストで頻繁に組み立てる「モデル向けのデータ形状」のビルダー集:
// 会話コンテンツ（Content）、関数呼び出し（functionCall）と関数応答（functionResponse）のパーツ、
// ストリーミング応答のチャンク、そしてそれらを流すストリーム。
//
// 各ビルダーは引数で指定したキーだけを、手書きのリテラルと同じキー順で出力し、それ以外は出さない。
// 省略したオプション引数は「キー自体が無い」ことを意味し、`undefined` 値のキーにはならない。
// 変わった形（余分なフィールド、`content` が無い、`role` の無い候補など）が必要なテストは
// リテラルのまま書くべき。たいていその形自体がテストの要点だから。
//
// 【補足】このファイルの役割: LLM との通信で使う @google/genai の型（Content, Part, GenerateContentResponse）を
// テストで簡潔に作るためのヘルパー。Qwen Code は内部的に Gemini API 互換の形式で会話履歴を扱うため、
// 「ユーザー発言」「モデル発言」「Tool Calling（モデルが関数呼び出しを要求する functionCall）」
// 「ツール実行結果を返す functionResponse」をこの形で表現する。
// 主な利用元: packages/core/src/permissions/classifier.test.ts、autoMode.test.ts など。
// 例: content('model', fnCall('read_file', { path: 'a.txt' }, 'call-1'))
//   → { role: 'model', parts: [{ functionCall: { id: 'call-1', name: 'read_file', args: { path: 'a.txt' } } }] }

import type {
  Content,
  GenerateContentResponse,
  GenerateContentResponseUsageMetadata,
  Part,
} from '@google/genai';

/** `{ role, parts }` with the given parts. （指定したパーツを持つ `{ role, parts }` を作る。...parts は可変長引数） */
export function content(role: 'user' | 'model', ...parts: Part[]): Content {
  return { role, parts };
}

/** A user turn holding one text part. （テキストパーツを 1 つ持つユーザーのターン） */
export function userText(text: string): Content {
  return { role: 'user', parts: [{ text }] };
}

/** A model turn holding one text part. （テキストパーツを 1 つ持つモデルのターン） */
export function modelText(text: string): Content {
  return { role: 'model', parts: [{ text }] };
}

/** A `functionCall` part: `{ functionCall: { id?, name, args? } }`. （モデルによるツール呼び出し要求を表す `functionCall` パーツ） */
// 【補足】`...(cond ? { id } : {})` は「条件を満たすときだけキーを追加する」イディオム。
// これで id や args を省略したとき、`id: undefined` ではなくキー自体が存在しない形になる（toEqual の厳密比較に影響）。
export function fnCall(
  name: string,
  args?: Record<string, unknown>,
  id?: string,
): Part {
  return {
    functionCall: {
      ...(id !== undefined ? { id } : {}),
      name,
      ...(args !== undefined ? { args } : {}),
    },
  };
}

/** A `functionResponse` part: `{ functionResponse: { id?, name, response } }`. （ツール実行結果をモデルへ返す `functionResponse` パーツ） */
export function fnResponse(
  name: string,
  response: Record<string, unknown>,
  id?: string,
): Part {
  return {
    functionResponse: {
      ...(id !== undefined ? { id } : {}),
      name,
      response,
    },
  };
}

/**
 * One streamed response chunk: a single model candidate carrying `parts`,
 * with `finishReason` and top-level `usageMetadata` only when given.
 *
 * 日本語
 * ストリーミング応答の 1 チャンク。`parts` を持つモデル候補（candidate）を 1 つだけ含み、
 * `finishReason`（生成終了理由、例: 'STOP'）とトップレベルの `usageMetadata`（トークン使用量）は指定時のみ付く。
 */
export function modelChunk(
  // unknown[] rather than Part[]: tests pass provider-specific or deliberately
  // malformed parts through this builder.
  // Part[] ではなく unknown[] にしているのは、テストがプロバイダー固有のパーツや
  // わざと不正な形のパーツをこのビルダー経由で渡すため。
  parts: unknown[],
  finishReason?: string,
  usageMetadata?: GenerateContentResponseUsageMetadata,
): GenerateContentResponse {
  return {
    candidates: [
      {
        content: { role: 'model', parts },
        ...(finishReason !== undefined ? { finishReason } : {}),
      },
    ],
    ...(usageMetadata !== undefined ? { usageMetadata } : {}),
  } as unknown as GenerateContentResponse;
}

/** An async generator that yields `items` in order and completes. （`items` を順に yield して完了する非同期ジェネレーター） */
// 【補足】LLM のストリーミング応答（AsyncGenerator）を模擬するのに使う。`async function*` は非同期ジェネレーター関数で、
// 呼び出し側は `for await (const x of streamOf(a, b))` で 1 つずつ受け取れる（Java の Iterator の非同期版に近い）。
// 即時実行 `(async function* () {...})()` でジェネレーターオブジェクトを生成して返している。
export function streamOf<T>(...items: T[]): AsyncGenerator<T> {
  return (async function* () {
    yield* items;
  })();
}

/** Consume an async iterable to completion, discarding what it yields. （非同期イテラブルを最後まで消費し、値は捨てる。副作用だけ起こしたいときに使う） */
export async function drain(iterable: AsyncIterable<unknown>): Promise<void> {
  for await (const _ of iterable) {
    // consume
    // （消費するだけ）
  }
}

/** Collect everything an async iterable yields, in order. （非同期イテラブルが yield した値をすべて順に配列へ集める） */
export async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of iterable) items.push(item);
  return items;
}
