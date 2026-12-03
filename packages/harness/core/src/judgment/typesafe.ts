/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { JudgmentInputTooLongError } from './types.js';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  Judge,
  JudgeOptions,
  JudgmentRequest,
  JudgmentResult,
  Questions,
} from './types.js';
import type { TypeSafeJudgmentSettings } from './settings.js';
import {
  parseNativeJudgmentResponse,
  validateJudgmentRequest,
} from './validation.js';

// 【補足】このファイルの役割: 判定バックエンド「TypeSafe」用の Judge 実装（TypeSafeJudge）。
// `<baseUrl>/v1/systemone` に state・model・questions を JSON で POST し、応答を validation.ts で検証して返す。
// 自動許可モードの分類器（permissions/permission-modes/auto/auto-classifier.ts の createSessionJudges()）で生成される。
// 再試行の方針:
//   - 通信エラー、または一時的な HTTP エラー（408/429/5xx）のみ再試行（最大 3 回試行: attempt 0,1,2）
//   - 待ち時間は Retry-After ヘッダーがあればそれ（最大 5 秒）、無ければ 500ms, 1000ms の指数バックオフ
//   - sideEffectFree 指定時や中断（abort）時は再試行しない
// 失敗時の例外には requestId（と HTTP ステータス）を付けて、ログで追跡できるようにする。

// 【補足】実際の HTTP 送信を行う関数の型。fetch と同じ (url, init) に加え、操作名・リクエスト ID・タイムアウト等を受け取る。
// 送信処理を注入（DI）式にしているのは、プロキシ設定や共通ロギングを持つ送信関数（auto-classifier.ts では customProviderRequest）を
// 使えるようにし、テストではモックに差し替えられるようにするため。
export type JudgmentRequestFn = (
  url: string,
  init: RequestInit,
  options: {
    operation: string;
    requestId: string;
    requestTimeoutMs: number;
    singleAttempt?: boolean;
  },
) => Promise<Response>;

// 【補足】エラーオブジェクトに requestId（と httpStatus）を後付けする。
// Object.defineProperties で付けたプロパティは既定で列挙不可・書き換え不可になる。
// 凍結済みのオブジェクトなどで付与に失敗しても、元のエラーを優先して握りつぶす。
function addErrorMetadata(
  error: unknown,
  requestId: string,
  httpStatus?: number,
): void {
  if (!error || typeof error !== 'object') return;
  try {
    Object.defineProperties(error, {
      requestId: { value: requestId },
      ...(httpStatus === undefined
        ? {}
        : { httpStatus: { value: httpStatus } }),
    });
  } catch {
    // Preserve the original failure.
    // 元の失敗（エラー）をそのまま保つ。
  }
}

// 【補足】`private readonly settings` のようにコンストラクタ引数にアクセス修飾子を付けると、
// フィールド宣言と代入を自動で行う（TypeScript のパラメータプロパティ）。
export class TypeSafeJudge implements Judge {
  readonly label: string;
  constructor(
    private readonly settings: TypeSafeJudgmentSettings,
    private readonly send: JudgmentRequestFn,
  ) {
    this.label = `typesafe/${settings.model}`;
  }
  // 【補足】判定を 1 回実行する。手順:
  //   1. リクエストを検証（validateJudgmentRequest）。不正ならネットワークに出る前に例外
  //   2. 本文を組み立て、requestId を採番（再試行しても同じ ID を使う）
  //   3. 送信ループ: 通信エラー・一時的 HTTP エラーなら待機して再試行
  //   4. 成功（2xx）なら応答 JSON を検証して JudgmentResult に変換して返す
  async judge<Q extends Questions>(
    request: JudgmentRequest<Q>,
    options: JudgeOptions = {},
  ): Promise<JudgmentResult<Q>> {
    const { signal, sideEffectFree = false } = options;
    signal?.throwIfAborted();
    validateJudgmentRequest(request);
    const body = JSON.stringify({
      state: request.state,
      model: this.settings.model,
      questions: request.questions,
    });
    const requestId = randomUUID();
    // 【補足】終了条件のない for ループ。return（成功）か throw（失敗確定）でのみ抜ける。
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      let response: Response;
      try {
        response = await this.send(
          `${this.settings.baseUrl.replace(/\/+$/, '')}/v1/systemone`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${this.settings.apiKey}`,
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
            body,
            signal,
          },
          {
            operation: 'judgment.typesafe',
            requestId,
            requestTimeoutMs: 10_000,
            ...(sideEffectFree ? { singleAttempt: true } : {}),
          },
        );
      } catch (error) {
        if (signal?.aborted || sideEffectFree || attempt >= 2) {
          addErrorMetadata(error, requestId);
          throw error;
        }
        // 【補足】node:timers/promises の setTimeout を Promise 版 sleep として使う。signal で中断されると即 reject する。
        await delay(500 * 2 ** attempt, undefined, { signal });
        continue;
      }
      if (!response.ok) {
        // TypeSafe's explicit token-limit response. Never infer this from
        // arbitrary error text, authorization failures, or generic HTTP 400s.
        //
        // 日本語
        // TypeSafe が明示的に返すトークン上限超過の応答。任意のエラー文言、認証失敗、
        // 一般的な HTTP 400 からこれを推測してはならない（error_type が明示されたときだけ判定する）。
        // 【補足】400 以外のエラーでは本文を読まずに cancel() し、接続リソースを解放する。
        if (response.status === 400) {
          const error = await response.json().catch(() => undefined);
          if (error?.detail?.error_type === 'max_tokens_exceeded') {
            const tooLong = new JudgmentInputTooLongError();
            addErrorMetadata(tooLong, requestId, response.status);
            throw tooLong;
          }
        } else {
          await response.body?.cancel();
        }
        const transient =
          response.status === 408 ||
          response.status === 429 ||
          response.status >= 500;
        if (!transient || sideEffectFree || attempt >= 2) {
          const error = new Error(
            `TypeSafe judgment request failed (HTTP ${response.status})`,
          );
          addErrorMetadata(error, requestId, response.status);
          throw error;
        }
        // 【補足】Retry-After ヘッダーは「秒数」または「HTTP 日付」のどちらかの形式で来る。
        // 秒数なら × 1000、日付なら現在時刻との差を待ち時間とし、0〜5000ms に収める。
        // どちらでもなければ指数バックオフ（500ms × 2^attempt）にする。
        const retryAfter = response.headers.get('retry-after');
        const seconds = retryAfter === null ? NaN : Number(retryAfter);
        const hint = Number.isFinite(seconds)
          ? seconds * 1000
          : retryAfter
            ? Date.parse(retryAfter) - Date.now()
            : NaN;
        await delay(
          Number.isFinite(hint)
            ? Math.min(5000, Math.max(0, hint))
            : 500 * 2 ** attempt,
          undefined,
          { signal },
        );
        continue;
      }
      try {
        const data: unknown = await response.json();
        signal?.throwIfAborted();
        const result = parseNativeJudgmentResponse(
          data,
          request.questions,
          'TypeSafe',
        );
        return {
          api: 'typesafe',
          provider: 'typesafe',
          model: result.model,
          answers: result.answers as JudgmentResult<Q>['answers'],
          requestId,
          usage: result.usage
            ? {
                inputTokens: result.usage.input_tokens,
                outputTokens: result.usage.output_tokens,
              }
            : undefined,
        };
      } catch (error) {
        addErrorMetadata(error, requestId);
        throw error;
      }
    }
  }
}
