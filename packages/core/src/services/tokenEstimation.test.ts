/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import type { Content } from '@google/genai';
import {
  estimateContentTokens,
  estimateContextTextTokens,
  estimatePromptTokens,
  getUsageOutputTokenCountForPromptEstimate,
} from './tokenEstimation.js';

// 【補足】このファイルの役割: tokenEstimation.ts のトークン数見積り関数の単体テスト。
// これらの関数は API を呼ばずに「文字数からトークン数をざっくり見積もる」ためのもので、
// packages/core/src/core/client.ts（送信前の自動圧縮判定・出力トークン上限の調整）や
// chatCompressionService.ts（圧縮サイズ見積り）から使われる。
// 見積りが少なすぎるとコンテキストウィンドウ超過（API の 400 エラー）を招くため、
// 計算式そのもの（文字数/4、CJK は 1 文字 1.5 トークン、conservative 時の 1.5 倍など）を
// 具体的な数値で固定している。

// 【補足】テスト用のヘルパー。テキスト 1 つだけを持つユーザーメッセージ（Content）を作る。

const textContent = (text: string): Content => ({
  role: 'user',
  parts: [{ text }],
});

// 【補足】/context 表示用の見積り（ASCII は 4 文字で 1 トークン、非 ASCII は 1 文字 1.5 トークン）の検証。
describe('estimateContextTextTokens', () => {
  it('uses the shared ASCII and CJK context-reporting heuristic', () => {
    // 【補足】'abcdefgh' = 8/4 = 2、'中文' = 2*1.5 = 3、'abcd中' = 4/4 + 1.5 = 2.5 → 切り上げて 3。
    expect(estimateContextTextTokens('abcdefgh')).toBe(2);
    expect(estimateContextTextTokens('中文')).toBe(3);
    expect(estimateContextTextTokens('abcd中')).toBe(3);
  });

  it('returns zero for empty text', () => {
    expect(estimateContextTextTokens('')).toBe(0);
  });
});

// 【補足】送信前の圧縮判定に使う「文字数/4」見積りの検証。テキスト・画像（inlineData）・
// ツール呼び出し（functionCall）・ツール結果（functionResponse）の各パーツ種別を網羅する。
describe('estimateContentTokens', () => {
  it('returns 0 for empty array', () => {
    expect(estimateContentTokens([])).toBe(0);
  });

  it('estimates plain text at ~chars/4', () => {
    // "hello world" = 11 chars → ceil(11/4) = 3
    // "hello world" は 11 文字 → ceil(11/4) = 3
    expect(estimateContentTokens([textContent('hello world')])).toBe(3);
  });

  it('sums tokens across multiple messages', () => {
    // 【補足】メッセージごとではなく全体の文字数を合計してから 4 で割る（4 + 8 = 12 → 3）。
    const a = textContent('aaaa'); // 4/4 = 1
    const b = textContent('bbbbbbbb'); // 8/4 = 2
    expect(estimateContentTokens([a, b])).toBe(3);
  });

  it('estimates inlineData via imageTokenEstimate', () => {
    const c: Content = {
      role: 'user',
      parts: [{ inlineData: { mimeType: 'image/png', data: 'xxx' } }],
    };
    // estimateContentChars uses imageTokenEstimate * TOKEN_TO_CHAR_RATIO (4)
    // for inlineData, so estimateContentTokens divides back by 4 → 1600
    // estimateContentChars は inlineData を「imageTokenEstimate × TOKEN_TO_CHAR_RATIO（4）」文字として
    // 数えるので、estimateContentTokens が 4 で割り戻すと 1600 になる。
    // 【補足】画像のバイト列（data）の長さは無関係で、1 枚あたり固定値で数えることを確認している。
    expect(estimateContentTokens([c], 1600)).toBe(1600);
  });

  // 【補足】functionCall（モデルからのツール呼び出し要求）も JSON 化して数えられ、0 にならないことを確認。
  it('estimates functionCall (json-dense) contributes some positive count', () => {
    const c: Content = {
      role: 'model',
      parts: [{ functionCall: { name: 'foo', args: { a: 1, b: 2 } } }],
    };
    const result = estimateContentTokens([c]);
    expect(result).toBeGreaterThan(0);
  });

  it('estimates functionResponse (nested parts) contributes some positive count', () => {
    // functionResponse takes a distinct branch in estimateContentChars
    // (nested parts walk + json-stringify fallback). Tool-heavy
    // conversations are where context grows fastest, so locking coverage
    // here protects the trigger from undercounting. (review #4168 R3.5)
    // functionResponse は estimateContentChars 内で別の分岐を通る（入れ子の parts を辿り、
    // だめなら JSON 文字列化して数える）。ツールを多用する会話ほどコンテキストが速く増えるので、
    // ここをテストで押さえておくと、圧縮トリガーが過少に数えるのを防げる。（レビュー #4168 R3.5）
    const c: Content = {
      role: 'user',
      parts: [
        {
          functionResponse: {
            name: 'tool',
            response: { result: 'data'.repeat(100) },
          },
        },
      ],
    };
    const result = estimateContentTokens([c]);
    expect(result).toBeGreaterThan(0);
  });
});

// 【補足】自動圧縮判定・出力上限調整に使う「実効プロンプトトークン数」の検証。
// 前回 API が返した実数（lastPromptTokenCount）があればそれを基準に差分だけ見積もり、
// 無ければ履歴全体を見積もる、という 2 経路を確認する。
describe('estimatePromptTokens', () => {
  const history: Content[] = [
    textContent('older message a'),
    textContent('older message b'),
  ];
  const user = textContent('current user message');

  // 【補足】実数がある場合、history は見積りに使わない（前回プロンプトに既に含まれているため）。
  it('uses lastPromptTokenCount + user-message estimate when count > 0', () => {
    const userEst = estimateContentTokens([user]);
    expect(estimatePromptTokens(history, user, 5000)).toBe(5000 + userEst);
  });

  // 【補足】第 4 引数 lastOutputTokenCount（前回のモデル応答＝候補トークン数）も加算されること。
  // 前回応答は実数報告後に履歴へ追加されるため、足さないと過少見積りになる。
  it('includes the previous turn candidate tokens in the steady-state estimate', () => {
    const userEst = estimateContentTokens([user]);
    expect(estimatePromptTokens(history, user, 5000, 1200)).toBe(
      5000 + 1200 + userEst,
    );
  });

  // 【補足】第 5 引数 imageTokenEstimate の位置が変わっていないこと（呼び出し側の互換性）を確認。
  // 画像 1 枚を 1600 トークンとして数える。
  it('keeps custom image-token estimates as the fifth argument', () => {
    const imageUser: Content = {
      role: 'user',
      parts: [{ inlineData: { mimeType: 'image/png', data: 'xxx' } }],
    };

    expect(estimatePromptTokens(history, imageUser, 5000, 1200, 1600)).toBe(
      5000 + 1200 + 1600,
    );
  });

  // 【補足】初回送信など実数が 0 のときは history + 新規メッセージ全体を見積もる経路になる。
  it('falls back to full estimate when lastPromptTokenCount is 0', () => {
    const fullEst = estimateContentTokens([...history, user]);
    expect(estimatePromptTokens(history, user, 0)).toBe(fullEst);
  });

  // 【補足】第 6 引数 conservative=true は、出力トークン上限をウィンドウ内に収める（clamp）呼び出し側向け。
  // 新規コンテンツ分だけを 1.5 倍（CONSERVATIVE_NEW_CONTENT_SAFETY_FACTOR）にして安全側に倒す。
  describe('conservative mode (window-clamp callers)', () => {
    // 【補足】省略時は従来どおりの非 conservative 計算になる（既存の呼び出し元の挙動を変えない）ことを確認。
    it('defaults to non-conservative (identical to the 5-arg call) when omitted', () => {
      const userEst = estimateContentTokens([user]);
      expect(estimatePromptTokens(history, user, 5000, 1200)).toBe(
        estimatePromptTokens(history, user, 5000, 1200, undefined, false),
      );
      expect(
        estimatePromptTokens(history, user, 5000, 1200, undefined, false),
      ).toBe(5000 + 1200 + userEst);
    });

    // 【補足】1.5 倍は新規メッセージ分にだけ掛かり、API が返した実数（5000 + 1200）には掛からないこと。
    // 実数部分まで膨らませると、出力に使えるトークン予算を不必要に削ってしまう。
    it('inflates only the new-content term by 1.5x (ceil), not the API-authoritative running total', () => {
      const userEst = estimateContentTokens([user]);
      const conservativeEst = Math.ceil(userEst * 1.5);
      expect(
        estimatePromptTokens(history, user, 5000, 1200, undefined, true),
      ).toBe(5000 + 1200 + conservativeEst);
    });

    it('reproduces the real-world 2026-07-28 window-overflow scenario: a large CJK-heavy tool result under-counted by char/4 without conservative mode, corrected with it', () => {
      // Mirrors the KAT-Coder-V2.5-Dev / Nex-N2-mini real failures: several
      // parallel read_file results returning CJK-dense design docs pushed
      // the true prompt to ~35,619 tokens while char/4 (which does not
      // account for CJK density) estimated a smaller figure from
      // lastPromptTokenCount + this turn's new content alone, causing
      // maxOutputTokens to be clamped too loosely and
      // `prompt + max_tokens` to exceed the window by ~1 token in
      // production (see Research/Discovery_QwenCode-MainTurnOutputClamp-
      // SeparateBug_20260728.md in the ArgoStack repo).
      //
      // 日本語
      // KAT-Coder-V2.5-Dev / Nex-N2-mini で実際に起きた失敗を再現する: 並列の read_file が
      // CJK の多い設計ドキュメントを返し、実際のプロンプトは約 35,619 トークンになった。
      // 一方、文字数/4（CJK の密度を考慮しない）は lastPromptTokenCount + 今回の新規コンテンツだけから
      // それより小さい値を見積もったため、maxOutputTokens の上限調整が緩すぎて、本番で
      // `prompt + max_tokens` がウィンドウを約 1 トークン超過した
      // （ArgoStack リポジトリの Research/Discovery_QwenCode-MainTurnOutputClamp-SeparateBug_20260728.md 参照）。
      const cjkToolResult: Content = {
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: 'read_file',
              // A realistic stand-in for a CJK-dense design doc chunk.
              // CJK の多い設計ドキュメントの一部を模した現実的な代用データ。
              response: { output: '设计文档章节内容。'.repeat(2000) },
            },
          },
        ],
      };
      const lastPromptTokenCount = 25_000;
      const nonConservative = estimatePromptTokens(
        [],
        cjkToolResult,
        lastPromptTokenCount,
        0,
      );
      const conservative = estimatePromptTokens(
        [],
        cjkToolResult,
        lastPromptTokenCount,
        0,
        undefined,
        true,
      );
      // Conservative mode must produce a strictly larger (safer, smaller
      // effective output budget) estimate for the same inputs.
      // 同じ入力に対して、conservative モードは厳密に大きい（＝安全側で、実効的な出力予算が小さくなる）
      // 見積りを返さなければならない。
      expect(conservative).toBeGreaterThan(nonConservative);
      expect(conservative).toBe(
        lastPromptTokenCount +
          Math.ceil(estimateContentTokens([cjkToolResult]) * 1.5),
      );
    });
  });
});

// 【補足】API の usage メタデータから「前回応答の出力トークン数」を導く関数の検証。
// プロバイダーによって thoughtsTokenCount（推論トークン）が candidatesTokenCount に
// 含まれる場合と含まれない場合があるため、重複・未計上のどちらも起きないかを各ケースで確認する。
describe('getUsageOutputTokenCountForPromptEstimate', () => {
  // 【補足】totalTokenCount があれば total - prompt = 180 - 100 = 80 を最優先で使う（内訳の曖昧さを回避）。
  it('uses totalTokenCount when available to avoid candidate/thought overlap ambiguity', () => {
    expect(
      getUsageOutputTokenCountForPromptEstimate({
        promptTokenCount: 100,
        totalTokenCount: 180,
        candidatesTokenCount: 70,
        thoughtsTokenCount: 50,
      }),
    ).toBe(80);
  });

  // 【補足】candidates(150) > thoughts(120) なら thoughts は candidates に含まれているとみなし 150 のみ。
  it('does not double-count thoughts that appear included in candidates', () => {
    expect(
      getUsageOutputTokenCountForPromptEstimate({
        promptTokenCount: 100,
        candidatesTokenCount: 150,
        thoughtsTokenCount: 120,
      }),
    ).toBe(150);
  });

  // 【補足】candidates(50) < thoughts(120) なら別々に数えられているとみなし 50 + 120 = 170。
  it('adds thoughts when they exceed candidates and are likely disjoint', () => {
    expect(
      getUsageOutputTokenCountForPromptEstimate({
        promptTokenCount: 100,
        candidatesTokenCount: 50,
        thoughtsTokenCount: 120,
      }),
    ).toBe(170);
  });

  // 【補足】同数（80 と 80）は重複の証拠にならないので加算して 160（過少見積りを避ける側に倒す）。
  it('adds equal candidate and thought counts because equality does not prove overlap', () => {
    expect(
      getUsageOutputTokenCountForPromptEstimate({
        promptTokenCount: 100,
        candidatesTokenCount: 80,
        thoughtsTokenCount: 80,
      }),
    ).toBe(160);
  });

  // 【補足】異常な負の値は 0 として扱い、見積りが減らないようにする。
  it('clamps negative disjoint output token counts to zero', () => {
    expect(
      getUsageOutputTokenCountForPromptEstimate({
        promptTokenCount: 100,
        candidatesTokenCount: -10,
        thoughtsTokenCount: -5,
      }),
    ).toBe(0);
  });
});
