/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { GenerateContentParameters } from '@google/genai';
import { createDebugLogger } from '../../utils/debugLogger.js';
import {
  getErrorMessage,
  getErrorStatus,
  getErrorType,
} from '../../utils/errors.js';
import { getRateLimitErrorDetails } from '../../utils/rateLimit.js';
import { getTransportCode } from '../../utils/retryErrorClassification.js';
import {
  redactProxyCredentials,
  redactProxyError,
} from '../../utils/runtimeFetchOptions.js';
import type { ErrorHandler, RequestContext } from './types.js';
import {
  isSubscriptionSessionExpired,
  subscriptionErrorMessage,
} from '../../qwen/subscription-errors.js';
import {
  formatSubscriptionQuotaDisplay,
  subscriptionQuotaDisplay,
} from '../../utils/subscription-quota.js';
import { resolveApiErrorRequestId } from '../../utils/errorParsing.js';
import { AuthType } from '../../utils/auth-type.js';

// 【補足】このファイルの役割: OpenAI 互換 API 呼び出しで発生したエラーを整形・記録して再スローする
// EnhancedErrorHandler を定義する。
// - プロキシ認証情報をエラーから伏せる（redact）
// - Qwen サブスクリプション認証時はゲートウェイの利用枠（quota）メッセージを人が読める形にする
// - タイムアウトを検出したらトラブルシューティングのヒント付きエラーに包み直す
// - デバッグログに診断情報（モデル名、所要時間、ステータス、リクエスト ID など）を出す
// 生成元: ./openaiContentGenerator.ts のコンストラクタ。
// 呼び出し元: ./pipeline.ts の ContentGenerationPipeline.handleError()。

const debugLogger = createDebugLogger('OPENAI_ERROR');
export type { ErrorHandler } from './types.js';

// 【補足】デバッグログに添付する診断情報の形。`?` 付きのプロパティは省略可能
// （値が分からない場合はキー自体を含めない）。transport は 'http' | 'sse' | 'unknown' の
// 文字列リテラルのユニオン型で、Java の enum に近い役割を持つ。
interface ApiErrorDiagnostics {
  model: string;
  durationMs: number;
  errorType: string;
  statusCode?: number;
  providerCode?: string;
  providerMessage?: string;
  requestId?: string;
  transport?: 'http' | 'sse' | 'unknown';
}

// 【補足】コンストラクタ引数に `private` を付けると、同名のフィールド宣言と代入が自動で行われる
// （TS の parameter properties。Java ならフィールド定義＋this.x = x を手書きする部分）。
// shouldSuppressLogging の既定値 `() => false` は「常にログを出す」。
export class EnhancedErrorHandler implements ErrorHandler {
  constructor(
    private shouldSuppressLogging: (
      error: unknown,
      request: GenerateContentParameters,
    ) => boolean = () => false,
    private readonly authType?: AuthType,
  ) {}

  // 【補足】エラー処理の本体。戻り値型 `never` は「必ず例外を投げ、正常に戻らない」ことを表す。
  // 処理手順:
  // 1. プロキシ認証情報を伏せたエラー（redactedError）を作り、HTTP ステータスを取り出す
  // 2. Qwen サブスクリプションで 4xx/5xx の場合、ゲートウェイの詳細（error.error）から
  //    利用枠情報 subscriptionQuota を付与し、メッセージを差し替える
  // 3. cause がサブスクリプションのセッション期限切れなら、専用メッセージのエラーを投げる
  // 4. タイムアウト判定 → ログ出力（抑制条件を満たさなければ）
  // 5. タイムアウトならヒント付きエラーで包み直して投げ、そうでなければ redactedError をそのまま投げる
  handle(
    error: unknown,
    context: RequestContext,
    request: GenerateContentParameters,
  ): never {
    const redactedError = redactProxyError(error);
    const status = getErrorStatus(redactedError);
    let hasSubscriptionGatewayMessage = false;
    if (
      this.authType === AuthType.QWEN_SUBSCRIPTION &&
      status !== undefined &&
      status >= 400 &&
      redactedError instanceof Error &&
      'error' in redactedError &&
      redactedError.error &&
      typeof redactedError.error === 'object'
    ) {
      const detail = redactedError.error as Record<string, unknown>;
      const quota = subscriptionQuotaDisplay(status, detail);
      if (quota) {
        Object.assign(redactedError, {
          subscriptionQuota: {
            ...quota,
            requestId: resolveApiErrorRequestId(redactedError),
          },
        });
      }
      const message =
        formatSubscriptionQuotaDisplay(quota) ?? detail['message'];
      if (typeof message === 'string' && message.trim()) {
        redactedError.message = redactProxyCredentials(message);
        hasSubscriptionGatewayMessage = true;
      }
    }
    // 【補足】ゲートウェイのメッセージが取れた場合は、文言に "timeout" 等が含まれていても
    // タイムアウト扱いにしない（hasSubscriptionGatewayMessage で判定を抑止）。
    const failure =
      redactedError instanceof Error ? redactedError.cause : undefined;
    if (isSubscriptionSessionExpired(failure)) {
      throw Object.assign(new Error(subscriptionErrorMessage(failure)), {
        code: failure.code,
      });
    }
    const isTimeoutError =
      !hasSubscriptionGatewayMessage && this.isTimeoutError(redactedError);
    const errorMessage = this.buildErrorMessage(
      redactedError,
      context,
      isTimeoutError,
    );

    // Allow subclasses to suppress error logging for specific scenarios
    // （特定の状況ではサブクラスがエラーログを抑制できるようにする）
    // 【補足】実際の判定はコンストラクタで受け取ったコールバック経由で、OpenAIContentGenerator の
    // shouldSuppressErrorLogging()（ユーザー起点のキャンセル時に true）が使われる。
    if (!this.shouldSuppressErrorLogging(redactedError, request)) {
      debugLogger.error(
        'OpenAI API Error:',
        errorMessage,
        this.buildDiagnostics(redactedError, context),
      );
    }

    // Provide helpful timeout-specific error message
    // （タイムアウト専用の分かりやすいエラーメッセージを提供する）
    if (isTimeoutError) {
      const timeoutError = new Error(
        `${errorMessage}\n\n${this.getTimeoutTroubleshootingTips()}`,
        { cause: redactedError },
      );
      const status = getErrorStatus(redactedError);
      // The OpenAI SDK throws APIConnectionTimeoutError bare — no code,
      // status, or cause — so the preserved cause alone cannot open the
      // transport retry gate. Stamp the wrapper with a timeout marker when
      // nothing more specific survives.
      //
      // 日本語
      // OpenAI SDK は APIConnectionTimeoutError を素のまま投げる — code も status も cause も
      // 無い — ので、保持した cause だけではトランスポート層のリトライ判定（retry gate）を
      // 通過できない。より具体的な情報が何も残っていない場合は、ラッパーにタイムアウトの
      // 目印（code: 'ETIMEDOUT'）を付ける。
      // 【補足】`...(cond ? { k } : {})` はスプレッド構文で「条件を満たすときだけプロパティを追加する」
      // 慣用句。Object.assign は既存の Error オブジェクトにプロパティを追加して同じオブジェクトを返す。
      const transportCode = getTransportCode(redactedError);
      throw Object.assign(timeoutError, {
        ...(status !== undefined ? { status } : {}),
        ...(status === undefined && transportCode === undefined
          ? { code: 'ETIMEDOUT' }
          : {}),
      });
    }

    throw redactedError;
  }

  // 【補足】コンストラクタで受け取った判定コールバックに委譲する（ErrorHandler インターフェースの一部）。
  shouldSuppressErrorLogging(
    error: unknown,
    request: GenerateContentParameters,
  ): boolean {
    return this.shouldSuppressLogging(error, request);
  }

  // 【補足】エラーメッセージ（小文字化）・code・type からタイムアウトらしさを判定する
  // ヒューリスティック。プロバイダーや SDK によってタイムアウトの表現がまちまちなため、文字列マッチで幅広く拾う。
  private isTimeoutError(error: unknown): boolean {
    if (!error) return false;

    const errorMessage =
      error instanceof Error
        ? error.message.toLowerCase()
        : String(error).toLowerCase();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const errorCode = (error as any)?.code;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const errorType = (error as any)?.type;

    // Check for common timeout indicators
    // （よくあるタイムアウトの兆候を確認する）
    return (
      errorMessage.includes('timeout') ||
      errorMessage.includes('timed out') ||
      errorMessage.includes('connection timeout') ||
      errorMessage.includes('request timeout') ||
      errorMessage.includes('read timeout') ||
      errorMessage.includes('etimedout') ||
      errorMessage.includes('esockettimedout') ||
      errorCode === 'ETIMEDOUT' ||
      errorCode === 'ESOCKETTIMEDOUT' ||
      errorType === 'timeout' ||
      errorMessage.includes('request timed out') ||
      errorMessage.includes('deadline exceeded')
    );
  }

  // 【補足】ユーザー向けのエラーメッセージを作る。タイムアウト時は context.startTime からの
  // 経過秒数を含む定型文、それ以外は元のエラーメッセージ。
  private buildErrorMessage(
    error: unknown,
    context: RequestContext,
    isTimeoutError: boolean,
  ): string {
    const durationSeconds = Math.round((Date.now() - context.startTime) / 1000);

    if (isTimeoutError) {
      return `Request timeout after ${durationSeconds}s. Try reducing input length or increasing timeout in config.`;
    }

    return error instanceof Error ? getErrorMessage(error) : String(error);
  }

  // 【補足】ログ用の診断情報を組み立てる。値が undefined の項目はキーごと省く
  // （条件付きスプレッドで、ログに `statusCode: undefined` のようなノイズを出さない）。
  private buildDiagnostics(
    error: unknown,
    context: RequestContext,
  ): ApiErrorDiagnostics {
    const details = getRateLimitErrorDetails(error);
    const requestId = this.getRequestId(error) ?? details.requestId;
    const statusCode = getErrorStatus(error);
    return {
      model: context.model,
      durationMs: Date.now() - context.startTime,
      errorType: getErrorType(error),
      ...(statusCode !== undefined ? { statusCode } : {}),
      ...(details.providerCode !== undefined
        ? { providerCode: details.providerCode }
        : {}),
      ...(details.providerMessage !== undefined
        ? { providerMessage: details.providerMessage }
        : {}),
      ...(requestId !== undefined ? { requestId } : {}),
      ...(details.transport !== 'unknown'
        ? { transport: details.transport }
        : {}),
    };
  }

  // 【補足】SDK/プロバイダーによって名前が異なるリクエスト ID（requestID / request_id / response_id）を
  // 順に探し、最初に見つかった空でない文字列を返す。障害調査時にプロバイダー側ログと突き合わせるため。
  private getRequestId(error: unknown): string | undefined {
    if (!error || typeof error !== 'object') return undefined;
    const source = error as {
      requestID?: unknown;
      request_id?: unknown;
      response_id?: unknown;
    };
    for (const value of [
      source.requestID,
      source.request_id,
      source.response_id,
    ]) {
      if (typeof value === 'string' && value) {
        return value;
      }
    }
    return undefined;
  }

  // 【補足】タイムアウト時にエラーメッセージ末尾へ付けるトラブルシューティングのヒント（英語の固定文）。
  private getTimeoutTroubleshootingTips(): string {
    const tips = [
      '- Reduce input length or complexity',
      '- Increase timeout in config: contentGenerator.timeout',
      '- Check network connectivity',
    ];
    return `Troubleshooting tips:\n${tips.join('\n')}`;
  }
}
