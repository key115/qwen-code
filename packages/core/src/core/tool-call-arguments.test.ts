/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { parseToolCallArguments } from './tool-call-arguments.js';

// 【補足】このファイルの役割: tool-call-arguments.ts の parseToolCallArguments() を検証するユニットテスト。
// この関数は LLM がストリーミングで送ってきたツール呼び出しの引数（JSON 文字列）を受信完了後に解析する。
// 主な呼び出し元は anthropicContentGenerator/anthropicContentGenerator.ts。
// 戻り値は `{ ok: true, value }` か `{ ok: false, reason }` の判別可能なユニオン型（discriminated union）で、
// 例外を投げずに失敗理由を区別できる（Java なら Result 型や sealed interface に近い）。

describe('parseToolCallArguments', () => {
  // 【補足】正常系: JSON オブジェクトなら ok: true と解析結果を返す。
  it('returns a parsed JSON object', () => {
    expect(parseToolCallArguments('{"path":"a.sql"}')).toEqual({
      ok: true,
      value: { path: 'a.sql' },
    });
  });

  // 【補足】空文字列や途中で切れた JSON（ストリームが途中で終わった場合を想定）は MALFORMED_JSON になること。
  it.each(['', '{"path":'])('classifies malformed JSON: %s', (json) => {
    expect(parseToolCallArguments(json)).toEqual({
      ok: false,
      reason: 'MALFORMED_JSON',
    });
  });

  // 【補足】JSON としては正しくても、ルートがオブジェクト以外（配列・null・数値・真偽値・文字列）なら
  // NON_OBJECT と区別されること。ツール引数は常にキー付きオブジェクトである必要があるため。
  it.each(['[]', 'null', '42', 'true', '"text"'])(
    'classifies a non-object JSON root: %s',
    (json) => {
      expect(parseToolCallArguments(json)).toEqual({
        ok: false,
        reason: 'NON_OBJECT',
      });
    },
  );
});
