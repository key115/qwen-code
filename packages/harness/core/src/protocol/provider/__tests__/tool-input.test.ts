/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  parseToolInput,
  hasUnparsedToolInput,
  toolInputFailureMessage,
} from '../tool-input.js';

// 【補足】このファイルの役割: packages/harness/core/src/protocol/provider/tool-input.ts の
// 「厳格なツール入力解析」を検証するテスト。LLM がツール呼び出し（tool_use）の引数として返した
// JSON 文字列を parseToolInput でオブジェクト化する際、壊れた JSON を勝手に修復（repair）せず、
// 予約キー `__qwen_unparsed_tool_input` 付きの「失敗マーカー」として残すことを確かめる。
// 失敗マーカーはツール実行時に toolInputFailureMessage でモデル向けエラー文に変換されるため、
// ここが崩れると、欠けた引数のままツールが実行されたり、モデルに原因が伝わらなかったりする。

describe('strict tool input', () => {
  // 【補足】途中で切れた JSON、キーに引用符がない、シングルクォート、末尾カンマ、
  // エスケープされていない制御文字（NUL）はいずれも JSON として不正。寛容なパーサーなら補完できる形もあるが、
  // 推測で引数を作ると意図しない操作を実行しかねないので、必ず失敗扱いにする。
  // JSON.parse(JSON.stringify(input)) を挟むのは、失敗マーカーが JSON シリアライズ（会話履歴への保存など）を
  // 経ても失われないことを確かめるため。
  it.each(['{"a":', '{a: 1}', "{'a':1}", '{"a":1,}', '{"a":"\u0000"}'])(
    'never repairs %s',
    (raw) => {
      const input = parseToolInput(raw);
      expect(hasUnparsedToolInput(JSON.parse(JSON.stringify(input)))).toBe(
        true,
      );
      expect(toolInputFailureMessage(input)).toContain('JSON_PARSE');
    },
  );
  // 【補足】JSON としては正しいがオブジェクトでない値（null・配列・数値・真偽値・文字列）は、
  // 「JSON が壊れている」（JSON_PARSE）とは区別し、INVALID_TOOL_PARAMS（形が違う）として報告する。
  // モデルが自分の誤りを正しく理解して再試行できるよう、エラー種別を分けている。
  it.each(['null', '[]', '1', 'true', '"text"'])(
    'distinguishes invalid root shape %s',
    (raw) => {
      expect(toolInputFailureMessage(parseToolInput(raw))).toContain(
        'INVALID_TOOL_PARAMS',
      );
    },
  );
  // 【補足】正常系: 前後の空白は許容し、JSON テキスト上の `\u0000`（エスケープされた NUL。TS の文字列リテラルでは `'\\u0000'` と書く）や日本語・中国語などの
  // Unicode はそのまま値として保持する。空白だけの入力は「引数なし」とみなして {} を返す。
  it('keeps valid objects, escaped NUL, Unicode and empty inputs', () => {
    expect(parseToolInput(' {"text":"中文\\u0000"} ')).toEqual({
      text: '中文\0',
    });
    expect(parseToolInput(' \n')).toEqual({});
  });
  // 【補足】2 つの境界条件を確認する:
  // 1. 巨大な不正入力（1 万文字）でも、証拠として保持する raw は先頭 2048 文字に切り詰められ、
  //    メモリや会話履歴を圧迫しない（シリアライズ後でも 2200 文字未満）。
  // 2. 予約キーの値が null で他のキーが混ざっていても、キーが存在する限り失敗扱いになる。
  //    モデルが予約キーを含む引数を送って検査をすり抜けることを防ぐため。
  it('bounds malformed evidence and rejects even a malformed reserved marker', () => {
    const input = parseToolInput('x'.repeat(10_000));
    expect(JSON.stringify(input).length).toBeLessThan(2200);
    expect(
      toolInputFailureMessage({ __qwen_unparsed_tool_input: null, other: 1 }),
    ).toContain('JSON_PARSE');
  });
});
