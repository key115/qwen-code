/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  createModelContent as createSdkModelContent,
  createUserContent as createSdkUserContent,
  FinishReason as SdkFinishReason,
  FunctionCallingConfigMode as SdkFunctionCallingConfigMode,
} from '@google/genai';
import {
  createModelContent,
  createUserContent,
  FinishReason,
  FunctionCallingConfigMode,
} from './genai-compat.js';

// 【補足】このファイルの役割: genai-compat.ts（`@google/genai` SDK の一部を自前で再定義した互換レイヤー）が
// 本物の SDK と同じ値・同じ変換結果・同じ検証エラーを返すことを保証する契約テスト。
// SDK のバージョンアップで値や挙動がずれた場合に、ここで検知する狙い。
// import 時に `as` で別名（createSdkModelContent など）を付け、自前実装と SDK 実装を並べて比較している。

describe('genai compatibility values', () => {
  // 【補足】FinishReason / FunctionCallingConfigMode の定数が SDK の enum 値と一致すること、
  // かつ自前定義が「このサブセットだけ」であること（toEqual はキーの過不足も検出する）を確認する。
  it('matches the SDK values used by core orchestration', () => {
    expect(FinishReason).toEqual({
      STOP: SdkFinishReason.STOP,
      MAX_TOKENS: SdkFinishReason.MAX_TOKENS,
      // Content-filter family the quiet-completion gate keeps fatal.
      // quiet-completion 判定（llm-chat.ts）が致命的（fatal）として扱い続けるコンテンツフィルター系。
      SAFETY: SdkFinishReason.SAFETY,
      RECITATION: SdkFinishReason.RECITATION,
      BLOCKLIST: SdkFinishReason.BLOCKLIST,
      PROHIBITED_CONTENT: SdkFinishReason.PROHIBITED_CONTENT,
      SPII: SdkFinishReason.SPII,
      IMAGE_SAFETY: SdkFinishReason.IMAGE_SAFETY,
      IMAGE_RECITATION: SdkFinishReason.IMAGE_RECITATION,
      IMAGE_PROHIBITED_CONTENT: SdkFinishReason.IMAGE_PROHIBITED_CONTENT,
      IMAGE_OTHER: SdkFinishReason.IMAGE_OTHER,
    });
    expect(FunctionCallingConfigMode).toEqual({
      ANY: SdkFunctionCallingConfigMode.ANY,
      NONE: SdkFunctionCallingConfigMode.NONE,
    });
  });

  // 【補足】文字列・Part オブジェクト・混在配列の 3 形式について、createUserContent / createModelContent が
  // SDK と同じ Content（role と parts）を生成することを確認する。`%j` は値を JSON 表示するプレースホルダー。
  it.each([
    'hello',
    { text: 'hello' },
    ['hello', { inlineData: { mimeType: 'text/plain', data: 'aGVsbG8=' } }],
  ])('matches SDK content conversion for %j', (value) => {
    expect(createUserContent(value)).toEqual(createSdkUserContent(value));
    expect(createModelContent(value)).toEqual(createSdkModelContent(value));
  });

  // 【補足】不正入力（空配列・Content オブジェクト・Part でない要素）に対し、自前実装と SDK が
  // 同じエラーメッセージで例外を投げることを確認する。`as never` は意図的に型チェックを外して不正値を渡すため。
  it.each([
    [[], 'partOrString cannot be an empty array'],
    [{ role: 'user', parts: [] }, 'partOrString must be a Part object'],
    [[{ invalid: true }], 'element in PartUnion must be a Part object'],
  ])('matches SDK validation for %j', (value, message) => {
    expect(() => createUserContent(value as never)).toThrow(message);
    expect(() => createSdkUserContent(value as never)).toThrow(message);
  });
});
