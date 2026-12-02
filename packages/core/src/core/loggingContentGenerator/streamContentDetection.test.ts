/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: streamContentDetection.ts の hasUserVisibleContent() の単体テスト。
// この述語は loggingContentGenerator.ts のストリームラッパーが TTFT（最初のトークンまでの時間）
// を記録するチャンクを決めるのに使うため、「どのチャンクを“ユーザーに見える出力”と数えるか」を
// Part の種類ごと（text / functionCall / inlineData / executableCode / thought / ツール呼び出し準備）
// と、欠損・不正な形のチャンクごとに網羅的に固定している。
// 誤判定すると TTFT が早すぎ（メタデータだけのチャンクで発火）たり遅すぎたりして計測値が狂う。
import { describe, expect, it } from 'vitest';
import { GenerateContentResponse } from '@google/genai';
import { setToolCallPreparations } from '../tool-call-preparation.js';
import { hasUserVisibleContent } from './streamContentDetection.js';

// 【補足】テスト用ヘルパー: 指定した parts を candidates[0].content に持つ応答チャンクを作る。
// parts を unknown[] で受けて `as never` で型チェックを外しているのは、null や文字列など
// 本来の Part 型に合わない値も渡して防御的な処理を検証するため（Java のキャストより緩い、
// コンパイル時だけの型の抜け道）。
function chunkWithParts(parts: unknown[]): GenerateContentResponse {
  const r = new GenerateContentResponse();
  r.candidates = [
    {
      content: { role: 'model', parts: parts as never },
    },
  ];
  return r;
}

describe('hasUserVisibleContent', () => {
  it('returns true for non-empty text part', () => {
    expect(hasUserVisibleContent(chunkWithParts([{ text: 'hi' }]))).toBe(true);
  });

  it('returns false for empty text part', () => {
    expect(hasUserVisibleContent(chunkWithParts([{ text: '' }]))).toBe(false);
  });

  it('returns true for functionCall part', () => {
    expect(
      hasUserVisibleContent(
        chunkWithParts([{ functionCall: { name: 'read', args: {} } }]),
      ),
    ).toBe(true);
  });

  // 【補足】parts が無くても、ツール呼び出しの「準備」が付いていれば見える出力とみなす。
  // OpenAI/Anthropic は引数が揃うまで functionCall を出さないため、準備で TTFT を計る仕様の確認。
  it('returns true for a tool-call preparation without parts', () => {
    const r = new GenerateContentResponse();
    setToolCallPreparations(r, [{ callId: 'call_1', toolName: 'read_file' }]);
    expect(hasUserVisibleContent(r)).toBe(true);
  });

  it('returns true for inlineData part', () => {
    expect(
      hasUserVisibleContent(
        chunkWithParts([
          { inlineData: { mimeType: 'image/png', data: 'abc' } },
        ]),
      ),
    ).toBe(true);
  });

  it('returns true for executableCode part', () => {
    expect(
      hasUserVisibleContent(
        chunkWithParts([
          { executableCode: { language: 'PYTHON', code: 'print(1)' } },
        ]),
      ),
    ).toBe(true);
  });

  it('returns true for thought / reasoning part with thought: true', () => {
    expect(hasUserVisibleContent(chunkWithParts([{ thought: true }]))).toBe(
      true,
    );
  });

  it('returns false for thought: false (explicit non-thought part)', () => {
    // Codebase convention: `thought` is a boolean flag where false means
    // "explicitly not a thought." A part with only `thought: false` and no
    // other content must not trigger TTFT.
    // コードベースの慣例: `thought` は真偽値フラグで、false は「明示的に思考ではない」を意味する。
    // `thought: false` だけで他に内容を持たない Part は TTFT を発火させてはならない。
    expect(hasUserVisibleContent(chunkWithParts([{ thought: false }]))).toBe(
      false,
    );
  });

  it('returns false for thought: undefined / missing (default non-thought)', () => {
    // A bare object without the `thought` key is the common case for non-thinking
    // chunks; must not match the thought branch.
    // `thought` キーを持たない素のオブジェクトは、思考なしチャンクでよくあるケース。
    // thought の分岐に一致してはならない。
    expect(hasUserVisibleContent(chunkWithParts([{}]))).toBe(false);
  });

  it('returns true when thought: true coexists with empty text', () => {
    // First Anthropic <thinking> chunk often arrives as { text: '', thought: true }.
    // Per design doc D1, "thought / reasoning content" is user-visible — TTFT fires.
    // Anthropic の <thinking> の最初のチャンクは { text: '', thought: true } で届くことが多い。
    // 設計ドキュメント D1 により「思考 / 推論の内容」はユーザーに見えるものとして扱い、TTFT を発火させる。
    expect(
      hasUserVisibleContent(chunkWithParts([{ text: '', thought: true }])),
    ).toBe(true);
  });

  it('returns true when any part is user-visible (mixed)', () => {
    expect(
      hasUserVisibleContent(chunkWithParts([{ text: '' }, { text: 'hi' }])),
    ).toBe(true);
  });

  // 【補足】ここから下は、candidates / content / parts が欠けている・空の場合に
  // 例外を出さず false を返す（オプショナルチェーン `?.` による安全なアクセス）ことの確認。
  it('returns false for empty parts array', () => {
    expect(hasUserVisibleContent(chunkWithParts([]))).toBe(false);
  });

  it('returns false when candidates is missing', () => {
    const r = new GenerateContentResponse();
    expect(hasUserVisibleContent(r)).toBe(false);
  });

  it('returns false when content is missing', () => {
    const r = new GenerateContentResponse();
    r.candidates = [{}];
    expect(hasUserVisibleContent(r)).toBe(false);
  });

  it('returns false when parts is undefined', () => {
    const r = new GenerateContentResponse();
    r.candidates = [{ content: { role: 'model' } }];
    expect(hasUserVisibleContent(r)).toBe(false);
  });

  // 【補足】ストリーム最後の usageMetadata（トークン集計）だけのチャンクで TTFT が発火しないことを確認する。
  it('returns false for usage-only / role-only chunks', () => {
    const r = new GenerateContentResponse();
    r.candidates = [{ content: { role: 'model', parts: [] } }];
    r.usageMetadata = { totalTokenCount: 42 };
    expect(hasUserVisibleContent(r)).toBe(false);
  });

  // 【補足】null / undefined / プリミティブが parts に混ざっても落ちず、無視されることの確認。
  it('handles parts that are non-objects defensively', () => {
    expect(
      hasUserVisibleContent(
        chunkWithParts([null, undefined, 'string', 42, { text: 'real' }]),
      ),
    ).toBe(true);
    expect(hasUserVisibleContent(chunkWithParts([null, undefined, 'x']))).toBe(
      false,
    );
  });
});
