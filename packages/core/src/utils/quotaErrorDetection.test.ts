/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  isQwenQuotaExceededError,
  isProQuotaExceededError,
  isGenericQuotaExceededError,
  isApiError,
  isStructuredError,
  isQuotaExhaustedError,
  formatQuotaExhaustedMessage,
  type ApiError,
} from './quotaErrorDetection.js';

// 【補足】このファイルの役割: quotaErrorDetection.ts のクォータ（利用枠）エラー判定関数群の単体テスト。
// 判定対象は大きく 2 種類ある:
//   1. 一時的なレート制限（429 だが数秒〜数分待てば通る）→ リトライしてよい
//   2. 枠を使い切った恒久的なエラー（リセット時刻まで回復しない）→ リトライせず即失敗（fast-fail）すべき
// 判定を誤ると、2 を 1 と誤認した場合はリトライ予算を使い切るまでセッションが無言で固まり、
// 1 を 2 と誤認した場合は待てば通るリクエストを即座に失敗させてしまう。
// 本番での利用箇所: packages/core/src/utils/retry.ts（retryWithBackoff 内のリトライ可否判断）、
// packages/core/src/core/llm-chat.ts、packages/cli/src/services/mod-model.ts。
// どのテストも「どの文言・ステータスの組み合わせなら true / false になるべきか」を境界条件として固定している。

describe('quotaErrorDetection', () => {
  // 【補足】Qwen OAuth 無料枠の枯渇エラー判定。条件は「status=429 かつ code='insufficient_quota'
  // かつメッセージに 'Free allocated quota exceeded'」の 3 つすべて。どれか 1 つでも欠けたら false になることを
  // 個別の it で確認している（同時実行数超過の 429 や有料アカウントの枠超過と区別するため）。
  describe('isQwenQuotaExceededError', () => {
    it('should detect the Qwen insufficient_quota error', () => {
      const error = {
        status: 429,
        code: 'insufficient_quota',
        message: 'Free allocated quota exceeded.',
      };
      expect(isQwenQuotaExceededError(error)).toBe(true);
    });

    it('should not match when status is not 429', () => {
      const error = {
        status: 400,
        code: 'insufficient_quota',
        message: 'Free allocated quota exceeded.',
      };
      expect(isQwenQuotaExceededError(error)).toBe(false);
    });

    it('should not match temporary throttling (concurrency 429)', () => {
      const error = {
        status: 429,
        code: 'rate_limit_exceeded',
        message: 'Rate limit exceeded',
      };
      expect(isQwenQuotaExceededError(error)).toBe(false);
    });

    it('should not match paid account quota exceeded', () => {
      const error = {
        status: 429,
        code: 'insufficient_quota',
        message: 'You exceeded your current quota.',
      };
      expect(isQwenQuotaExceededError(error)).toBe(false);
    });

    // 【補足】Error オブジェクトには status/code プロパティがないので、メッセージに文字列が含まれていても
    // 一致しない（構造化されたエラー応答だけを対象にしている）ことを確認する。
    it('should not match plain Error objects', () => {
      const error = new Error('insufficient_quota');
      expect(isQwenQuotaExceededError(error)).toBe(false);
    });

    it('should not match string errors', () => {
      expect(isQwenQuotaExceededError('insufficient_quota')).toBe(false);
    });

    it('should not match null or undefined', () => {
      expect(isQwenQuotaExceededError(null)).toBe(false);
      expect(isQwenQuotaExceededError(undefined)).toBe(false);
    });
  });

  // 【補足】Gemini 由来（上流 gemini-cli）の判定関数。"Quota exceeded for quota metric 'Gemini" と
  // "Pro Requests'" の両方を含む場合のみ Pro モデルの枠超過とみなす。
  describe('isProQuotaExceededError', () => {
    it('should detect Gemini Pro quota exceeded error', () => {
      const error = new Error(
        "Quota exceeded for quota metric 'Gemini 2.5 Pro Requests'",
      );
      expect(isProQuotaExceededError(error)).toBe(true);
    });

    it('should detect Gemini preview Pro quota exceeded error', () => {
      const error = new Error(
        "Quota exceeded for quota metric 'Gemini 2.5-preview Pro Requests'",
      );
      expect(isProQuotaExceededError(error)).toBe(true);
    });

    it('should not detect non-Pro quota errors', () => {
      const error = new Error(
        "Quota exceeded for quota metric 'Gemini 1.5 Flash Requests'",
      );
      expect(isProQuotaExceededError(error)).toBe(false);
    });
  });

  // 【補足】モデル種別を問わず "Quota exceeded for quota metric" を含めば枠超過とみなす汎用判定。
  describe('isGenericQuotaExceededError', () => {
    it('should detect generic quota exceeded error', () => {
      const error = new Error('Quota exceeded for quota metric');
      expect(isGenericQuotaExceededError(error)).toBe(true);
    });

    it('should not detect non-quota errors', () => {
      const error = new Error('Network error');
      expect(isGenericQuotaExceededError(error)).toBe(false);
    });
  });

  // 【補足】リセット時刻付きの恒久的なクォータ枯渇エラーの判定（retry.ts で fast-fail の判断に使われる）。
  // 判定は小文字化したメッセージに対する 3 条件の AND:
  //   (a) 'quota' を含む
  //   (b) 'exhausted' または 'exceeded' を含む
  //   (c) 'will reset' または 'reset at' を含む
  // 前半の it は true になる様々な入力形状（Error + status、文字列、ApiError 形式）、
  // 後半の it は 3 条件のうち 1 つだけ欠けたケースが false になることを個別に固定している。
  describe('isQuotaExhaustedError', () => {
    // 【補足】Bailian（阿里雲百煉）の token-plan エラー。OpenAI SDK 経由だとメッセージ先頭に "429 " が付き、
    // Object.assign でエラーオブジェクトに status プロパティを足して SDK のエラー形状を再現している。
    it('detects the Bailian token-plan quota-exhaustion error', () => {
      const error = Object.assign(
        new Error(
          '429 Your token-plan 1-week quota has been exhausted. The quota will reset at 07-27 09:25:00 UTC.',
        ),
        { status: 429 },
      );
      expect(isQuotaExhaustedError(error)).toBe(true);
    });

    it('detects a plain-string quota-exhaustion message', () => {
      expect(
        isQuotaExhaustedError(
          'Your token-plan quota has been exceeded. It will reset at 2026-07-27.',
        ),
      ).toBe(true);
    });

    it('detects a reset-time message without the word "will"', () => {
      expect(
        isQuotaExhaustedError(
          new Error('Your quota is exhausted. Reset at 2026-08-01 00:00 UTC.'),
        ),
      ).toBe(true);
    });

    // 【補足】`{ error: { code, message, status, details } }` 形式（ApiError）でも、ネストされた message を
    // 取り出して判定・整形できることを確認する。
    it('detects an ApiError-shaped quota-exhaustion message', () => {
      const error: ApiError = {
        error: {
          code: 429,
          message:
            'Your quota has been exhausted. It will reset at 2026-07-28.',
          status: 'RESOURCE_EXHAUSTED',
          details: [],
        },
      };
      expect(isQuotaExhaustedError(error)).toBe(true);
      expect(formatQuotaExhaustedMessage(error)).toContain(
        'Your quota has been exhausted. It will reset at 2026-07-28.',
      );
    });

    // 【補足】リセット時刻がない一般的なレート制限は一時的なもの（待てば回復する）なので false。
    // ここで true になるとリトライすべきエラーを即失敗させてしまう。
    it('does not match transient throttling without a reset time', () => {
      expect(
        isQuotaExhaustedError(
          new Error('Rate limit exceeded. Please retry later.'),
        ),
      ).toBe(false);
    });

    it('does not match a 429 that only says quota without a reset time', () => {
      expect(isQuotaExhaustedError(new Error('Your quota is exhausted.'))).toBe(
        false,
      );
    });

    it('does not match quota + reset time without exhausted/exceeded', () => {
      // Pins the (exhausted || exceeded) clause: an OpenAI-style TPM body
      // "Rate limit reached … Your quota will reset at …" must stay false.
      // （exhausted || exceeded）条件を固定するテスト: OpenAI 形式の TPM（1 分あたりトークン数）制限の本文
      // "Rate limit reached … Your quota will reset at …" は false のままでなければならない。
      // 【補足】これは数秒後に解除される一時的な制限なので、恒久的な枯渇と誤認すると困る。
      expect(
        isQuotaExhaustedError(
          new Error(
            'Rate limit reached for gpt-4. Your quota will reset at 12:00:05Z.',
          ),
        ),
      ).toBe(false);
    });

    it('does not match exhausted + reset time without quota', () => {
      // Pins the quota clause.
      // 'quota' を含むという条件を固定するテスト（'quota' がなければ枯渇+リセット時刻があっても false）。
      expect(
        isQuotaExhaustedError(
          new Error('Resources exhausted. Will reset at 2026-08-01.'),
        ),
      ).toBe(false);
    });

    it('does not match unrelated errors', () => {
      expect(isQuotaExhaustedError(new Error('Network timeout'))).toBe(false);
      expect(isQuotaExhaustedError(null)).toBe(false);
      expect(isQuotaExhaustedError(undefined)).toBe(false);
    });
  });

  // 【補足】ユーザー向けメッセージの整形。結果は必ず 'Quota exhausted: '（QUOTA_EXHAUSTED_PREFIX）で始まり、
  // errorParsing.ts の parseAndFormatApiError はこの接頭辞を見て "[API Error: …]" で二重に包まずに表示する。
  // 末尾には「リセット後に再試行するか別の API キー/認証方式に切り替えて」というヒントが付く。
  describe('formatQuotaExhaustedMessage', () => {
    // 【補足】OpenAI SDK が付ける先頭の "429 " を取り除きつつ、プロバイダー原文のリセット時刻は残すことを確認する。
    it('strips the leading HTTP-status prefix and keeps the reset time', () => {
      const error = Object.assign(
        new Error(
          '429 Your token-plan 1-week quota has been exhausted. The quota will reset at 07-27 09:25:00 UTC.',
        ),
        { status: 429 },
      );
      const message = formatQuotaExhaustedMessage(error);
      expect(message.startsWith('Quota exhausted: ')).toBe(true);
      expect(message).not.toContain('429 Your');
      expect(message).toContain('will reset at 07-27 09:25:00 UTC');
      expect(message).toContain('switch to another API key');
    });

    // 【補足】数値 42 のようにメッセージを取り出せない入力でも、既定文言 'quota has been exhausted' で
    // メッセージを組み立てる（例外を投げない）ことを確認する。
    it('falls back when no message can be extracted', () => {
      const message = formatQuotaExhaustedMessage(42);
      expect(message.startsWith('Quota exhausted: ')).toBe(true);
      expect(message).toContain('quota has been exhausted');
    });

    it('unwraps a JSON error body to surface the nested message', () => {
      // openai-compatible providers emit 429 bodies as JSON; the friendly
      // message must show the human-readable text, not raw JSON.
      // OpenAI 互換プロバイダーは 429 の本文を JSON で返す。分かりやすいメッセージには生の JSON ではなく、
      // 人が読めるテキスト（JSON 内の error.message）を表示しなければならない。
      const error = new Error(
        '{"error":{"code":"429","message":"Your token-plan 1-week quota has been exhausted. The quota will reset at 07-27 09:25:00 UTC.","status":"RESOURCE_EXHAUSTED","details":[]}}',
      );
      const message = formatQuotaExhaustedMessage(error);
      expect(message).toContain(
        'Your token-plan 1-week quota has been exhausted. The quota will reset at 07-27 09:25:00 UTC.',
      );
      expect(message).not.toContain('{"error"');
    });

    // 【補足】冪等性（idempotent）の確認: 整形済みメッセージを Error に包んで再度渡しても、
    // 'Quota exhausted: Quota exhausted: …' のように二重に接頭辞が付かない。
    // エラーが複数の層（retry.ts → llm-chat.ts）で再スローされる際に二重整形されるのを防ぐため。
    it('is idempotent — does not double-wrap its own output', () => {
      const first = formatQuotaExhaustedMessage(
        new Error(
          'Your quota has been exhausted. It will reset at 2026-07-28.',
        ),
      );
      const second = formatQuotaExhaustedMessage(new Error(first));
      expect(second).toBe(first);
    });
  });

  // 【補足】型ガード（type guard: 戻り値型が `error is ApiError` の関数）のテスト。
  // isApiError は `{ error: { message } }` 形式、isStructuredError は `{ message: string }` 形式かを判定する。
  describe('type guards', () => {
    describe('isApiError', () => {
      it('should detect valid API error', () => {
        const error: ApiError = {
          error: {
            code: 429,
            message: 'test error',
            status: 'RESOURCE_EXHAUSTED',
            details: [],
          },
        };
        expect(isApiError(error)).toBe(true);
      });

      it('should not detect invalid API error', () => {
        const error = { message: 'test error' };
        expect(isApiError(error)).toBe(false);
      });
    });

    describe('isStructuredError', () => {
      it('should detect valid structured error', () => {
        const error = { message: 'test error', status: 429 };
        expect(isStructuredError(error)).toBe(true);
      });

      it('should not detect invalid structured error', () => {
        const error = { code: 429 };
        expect(isStructuredError(error)).toBe(false);
      });
    });
  });
});
