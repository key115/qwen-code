/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: modelStreamRequest.ts で定義された「LLM へ送るリクエストのメッセージ内容型」の型レベル契約テスト。
// 実行時の値ではなく TypeScript の型の互換関係だけを検証する（expectTypeOf は vitest の型テスト用 API で、
// 型が合わなければ型チェック〔tsc / vitest typecheck〕の段階で失敗する。Java にはない「型そのもののテスト」）。
// 検証している契約:
// - system / user / assistant / tool 結果の 4 種類の content は、文字列でも読み取り専用のテキストブロック配列でもよい。
// - 画像ブロックは user と tool 結果のみ可、system と assistant には不可。
// - 思考（thinking）ブロックは assistant のみ可。ツール呼び出し（tool_use）は content ではなく別フィールドで表す。
// これらの型は transport/impl/*-factory（OpenAI Chat Completions / Anthropic Messages / Gemini / Responses 各形式への変換）で使われる。
import { describe, expectTypeOf, it } from 'vitest';
import type {
  ModelRedactedThinkingBlock,
  ModelTextBlock,
  ModelThinkingBlock,
  ModelToolUseBlock,
} from './event/modelCompleteEvent.js';
import type {
  ModelImageBlock,
  ModelStreamAssistantContent,
  ModelStreamRequest,
  ModelStreamSystemContent,
  ModelStreamToolResultContent,
  ModelStreamUserContent,
} from './modelStreamRequest.js';

// 【補足】Object.freeze した readonly 配列でも content として受け入れられることを確かめるためのテストデータ。
const textBlocks: readonly ModelTextBlock[] = Object.freeze([
  { type: 'text', text: 'first' },
  { type: 'text', text: 'second' },
]);

// 各协议的请求映射见 transport/impl/*-factory 旁的工厂单测。
// 各プロトコル（API 形式）へのリクエスト変換の検証は、transport/impl/*-factory の隣にあるファクトリーのユニットテストを参照。
// 【補足】describe/it の名前は中国語の文字列リテラル（変更不可）。訳: 「ModelStreamRequest のコンテンツ契約」。
describe('ModelStreamRequest 内容契约', () => {
  // 【補足】訳: 「4 種類の content はいずれも文字列と読み取り専用テキストブロック配列の両方を受け付ける」。
  // toExtend<T>() は「左の型が T に代入可能か」、toEqualTypeOf<T>() は「完全に同じ型か」を検査する。
  // 最終行は、ModelStreamRequest の messages 配列要素のうち role: 'system' のもの（Extract で絞り込み）の content 型が
  // ModelStreamSystemContent と一致することを確認している（Extract はユニオン型から条件に合う型だけを取り出す型ユーティリティ）。
  it('四种 content 都兼容字符串和只读文本块数组', () => {
    expectTypeOf<string>().toExtend<ModelStreamSystemContent>();
    expectTypeOf<string>().toExtend<ModelStreamUserContent>();
    expectTypeOf<string>().toExtend<ModelStreamAssistantContent>();
    expectTypeOf<string>().toExtend<ModelStreamToolResultContent>();
    expectTypeOf(textBlocks).toExtend<ModelStreamSystemContent>();
    expectTypeOf(textBlocks).toExtend<ModelStreamUserContent>();
    expectTypeOf(textBlocks).toExtend<ModelStreamAssistantContent>();
    expectTypeOf(textBlocks).toExtend<ModelStreamToolResultContent>();
    expectTypeOf<Extract<ModelStreamRequest['prompt']['messages'][number], { role: 'system' }>['content']>().toEqualTypeOf<ModelStreamSystemContent>();
  });

  // 【補足】訳: 「user/tool は画像を許可し、system/assistant は画像を許可しない」。
  // .not.toExtend は「代入できない」ことの検査。最後の行で user と tool 結果の content 型が完全に同一であることも確認している。
  it('user/tool 允许图片，system/assistant 不允许图片', () => {
    expectTypeOf<
      readonly ModelImageBlock[]
    >().toExtend<ModelStreamUserContent>();
    expectTypeOf<
      readonly ModelImageBlock[]
    >().toExtend<ModelStreamToolResultContent>();
    expectTypeOf<
      readonly ModelImageBlock[]
    >().not.toExtend<ModelStreamSystemContent>();
    expectTypeOf<
      readonly ModelImageBlock[]
    >().not.toExtend<ModelStreamAssistantContent>();
    expectTypeOf<ModelStreamUserContent>().toEqualTypeOf<ModelStreamToolResultContent>();
  });

  // 【補足】訳: 「思考ブロックを許すのは assistant のみ。ツール呼び出しは content に入れない」。
  // RedactedThinking は、プロバイダーが中身を秘匿した思考ブロック（Anthropic の redacted_thinking 相当）。
  it('只有 assistant 允许思考块，工具调用不进入 content', () => {
    type ReasoningContent = ReadonlyArray<
      ModelThinkingBlock | ModelRedactedThinkingBlock
    >;
    expectTypeOf<ReasoningContent>().toExtend<ModelStreamAssistantContent>();
    expectTypeOf<ReasoningContent>().not.toExtend<ModelStreamSystemContent>();
    expectTypeOf<ReasoningContent>().not.toExtend<ModelStreamUserContent>();
    expectTypeOf<ReasoningContent>().not.toExtend<ModelStreamToolResultContent>();
    expectTypeOf<
      readonly ModelToolUseBlock[]
    >().not.toExtend<ModelStreamAssistantContent>();
  });
});
