/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// フォーク（サブエージェントや自動メモリ抽出など、本体の会話から分岐して走る別のエージェント
// 実行）が完了したときに、その中で発生した複数のモデルリクエストの「クレジット（課金単位）」と
// 「課金対象かどうか」を集計する。
// - getForkCompletionBilling: agents/run-agent.ts、agents/run-subagent.ts、
//   services/autoMemoryExtractionService.ts から呼ばれ、サブエージェントの消費クレジットとして使われる。
// - buildForkModelRequestUsage: リクエストごとの成否・リトライ回数・遅延・課金情報を 1 行ずつにまとめる
//   （【推測】テレメトリやレポート出力用。現時点でこのファイル外からの呼び出しは見当たらない）。
// 方針: クレジットはプロバイダーが返した「権威ある値」だけを使い、トークン数や単価から推計しない。
import type { ForkedAgentCompletion } from '../core/fork-accounting.js';
import { runLogger } from '../utils/runLogger.js';

// 【補足】集計結果。credits はクレジット合計（1 件も得られなければ undefined）、
// billable/nonBillable はそれぞれ課金対象・非対象と判定できたリクエスト数
// （どちらとも判定できないリクエストはどちらにも数えない）。
export interface ForkCompletionBilling {
  credits?: number;
  billableRequestCount: number;
  nonBillableRequestCount: number;
  requestDetails: ForkCompletionBillingRequestDetail[];
}

// 【補足】リクエスト 1 件分の課金明細。フィールド名が snake_case なのは、外部へ出力する
// JSON（テレメトリ等）の形式に合わせているためと思われる【推測】。
// original_credits は割引等を適用する前の元のクレジット【推測】。
export interface ForkCompletionBillingRequestDetail {
  request_id: string;
  model: string;
  credits?: number;
  original_credits?: number;
  billable?: boolean;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  thinking_tokens: number;
  total_tokens: number;
}

// 【補足】リクエスト 1 件分の使用状況（課金明細 + 成否・リトライ・遅延）。
// `Partial<Omit<..., 'request_id' | 'model'>>` は「明細から request_id と model を除き、
// 残りを全部省略可能にした型」を継承するという意味。status は成功/失敗/不明の 3 値。
// ttft_ms は Time To First Token（最初のトークンが返るまでの時間）。
export interface ForkModelRequestUsage
  extends Partial<
    Omit<ForkCompletionBillingRequestDetail, 'request_id' | 'model'>
  > {
  request_id: string;
  model: string;
  status: 'success' | 'failed' | 'unknown';
  attempt_count?: number;
  retry_count?: number;
  ttft_ms?: number;
  duration_ms?: number;
  finish_reason?: string;
  failure_reason?: string;
}

// 【補足】有限かつ 0 以上の数値だけを有効なクレジットとみなす型ガード（戻り値型 `value is number`）。
// true を返した後は、呼び出し側で value が number 型として扱える。
function isValidCreditValue(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function formatBillingValue(value: unknown): string {
  return value === undefined ? 'missing' : String(value);
}

// 【補足】デバッグログ用: クレジット値を合計に含めたか、欠落/不正で無視したかを表すラベルを返す。
function getCreditCalculation(
  rawCredits: unknown,
  validCredits: number | undefined,
): 'included' | 'ignored_missing' | 'ignored_invalid' {
  if (validCredits !== undefined) {
    return 'included';
  }
  return rawCredits === undefined ? 'ignored_missing' : 'ignored_invalid';
}

/**
 * Aggregates authoritative billing values returned by one fork completion.
 * Credits and the explicit billable flag both classify a request. Missing
 * values stay missing rather than being derived from tokens or model prices.
 * A request ID is counted at most once.
 *
 * 日本語
 * 1 回のフォーク完了で返された、権威ある（プロバイダー由来の）課金値を集計する。
 * リクエストの分類（課金対象か否か）には、クレジット値と明示的な billable フラグの両方を使う。
 * 欠落している値はトークン数やモデル単価から推計せず、欠落のまま扱う。
 * 同じリクエスト ID は最大 1 回しか数えない。
 *
 * 【補足】処理の流れ:
 *   1. requestId で重複排除する（リトライ等で同じ ID が複数記録され得るため。二重課金を防ぐ）。
 *   2. 各リクエストについて明細を作り、有効なクレジットを合計に加える。
 *      分類: クレジット > 0 または billable=true → 課金対象、
 *            （課金対象でなく）クレジット = 0 または billable=false → 非課金、それ以外 → 未分類。
 *   3. リクエスト単位のクレジットが 1 件も無ければ、totalUsage.credits をフォールバックとして使う。
 *   4. 分類が 1 件も無ければ、totalUsage から 1 件分として分類する。
 *   5. 各段階の判断根拠をデバッグログに出す（課金トラブル調査用）。
 */
export function getForkCompletionBilling(
  completion: Pick<ForkedAgentCompletion, 'modelRequests' | 'totalUsage'>,
): ForkCompletionBilling {
  let credits = 0;
  let hasCredits = false;
  let billableRequestCount = 0;
  let nonBillableRequestCount = 0;
  const requestDetails: ForkCompletionBillingRequestDetail[] = [];
  const seenRequestIds = new Set<string>();
  let duplicateRequestIdCount = 0;

  // 【補足】ログに元の位置を出すため、インデックスを付けてから重複を除く。
  const indexedModelRequests = completion.modelRequests.map(
    (request, requestIndex) => ({ request, requestIndex }),
  );
  const uniqueModelRequests = indexedModelRequests.filter(
    ({ request, requestIndex }) => {
      if (!seenRequestIds.has(request.requestId)) {
        seenRequestIds.add(request.requestId);
        return true;
      }

      duplicateRequestIdCount++;
      runLogger.debug(
        `[ForkCompletionBilling] dedup requestIndex=${requestIndex}, requestId=${request.requestId}, model=${request.model}, credits=${formatBillingValue(request.usage.credits)}, originalCredits=${formatBillingValue(request.usage.original_credits)}, billable=${formatBillingValue(request.usage.billable)}, action=ignored_duplicate_request_id`,
      );
      return false;
    },
  );

  for (const { request, requestIndex } of uniqueModelRequests) {
    const requestCredits = isValidCreditValue(request.usage.credits)
      ? request.usage.credits
      : undefined;
    const requestOriginalCredits = isValidCreditValue(
      request.usage.original_credits,
    )
      ? request.usage.original_credits
      : undefined;
    requestDetails.push({
      request_id: request.requestId,
      model: request.model,
      ...(requestCredits !== undefined ? { credits: requestCredits } : {}),
      ...(requestOriginalCredits !== undefined
        ? { original_credits: requestOriginalCredits }
        : {}),
      ...(typeof request.usage.billable === 'boolean'
        ? { billable: request.usage.billable }
        : {}),
      input_tokens: request.usage.input_tokens,
      output_tokens: request.usage.output_tokens,
      cache_read_tokens: request.usage.cache_read_input_tokens,
      cache_write_tokens: request.usage.cache_creation_input_tokens,
      thinking_tokens: request.thinkingTokens,
      total_tokens:
        request.usage.input_tokens + request.usage.output_tokens,
    });
    // 【補足】total_tokens は入力 + 出力のみ（キャッシュ読み書きや思考トークンは別欄）。
    const creditsBefore = credits;
    if (requestCredits !== undefined) {
      credits += requestCredits;
      hasCredits = true;
    }

    const isBillable =
      (requestCredits !== undefined && requestCredits > 0) ||
      request.usage.billable === true;
    const isNonBillable =
      !isBillable &&
      ((requestCredits !== undefined && requestCredits === 0) ||
        request.usage.billable === false);
    if (isBillable) {
      billableRequestCount++;
    } else if (isNonBillable) {
      nonBillableRequestCount++;
    }

    const billingClassification = isBillable
      ? 'billable'
      : isNonBillable
        ? 'non_billable'
        : 'unclassified';
    runLogger.debug(
      `[ForkCompletionBilling] requestIndex=${requestIndex}, requestId=${request.requestId}, model=${request.model}, credits=${formatBillingValue(request.usage.credits)}, originalCredits=${formatBillingValue(request.usage.original_credits)}, billable=${formatBillingValue(request.usage.billable)}, creditCalculation=${getCreditCalculation(request.usage.credits, requestCredits)}, creditsBefore=${creditsBefore}, creditsAdded=${requestCredits ?? 0}, creditsAfter=${credits}, classification=${billingClassification}`,
    );
  }

  // 【補足】ここからフォールバック処理。リクエスト単位の値が得られなかった場合だけ、
  // フォーク全体の合計使用量（totalUsage）の値を使う。両方を足すと二重計上になるので排他にしている。
  const fallbackCredits = isValidCreditValue(completion.totalUsage.credits)
    ? completion.totalUsage.credits
    : undefined;
  let creditSource = hasCredits ? 'model_requests' : 'missing';
  const totalUsageCreditCalculation = hasCredits
    ? 'not_used_request_credits_available'
    : fallbackCredits !== undefined
      ? 'used_as_fallback'
      : getCreditCalculation(completion.totalUsage.credits, fallbackCredits);
  if (!hasCredits && fallbackCredits !== undefined) {
    credits = fallbackCredits;
    hasCredits = true;
    creditSource = 'total_usage';
  }

  let classificationSource =
    billableRequestCount > 0 || nonBillableRequestCount > 0
      ? 'model_requests'
      : 'missing';
  if (billableRequestCount === 0 && nonBillableRequestCount === 0) {
    const fallbackBillable =
      (fallbackCredits !== undefined && fallbackCredits > 0) ||
      completion.totalUsage.billable === true;
    const fallbackNonBillable =
      !fallbackBillable &&
      ((fallbackCredits !== undefined && fallbackCredits === 0) ||
        completion.totalUsage.billable === false);
    if (fallbackBillable) {
      billableRequestCount = 1;
      classificationSource = 'total_usage';
    } else if (fallbackNonBillable) {
      nonBillableRequestCount = 1;
      classificationSource = 'total_usage';
    }
  }

  runLogger.debug(
    `[ForkCompletionBilling] summary requestCount=${completion.modelRequests.length}, uniqueRequestIdCount=${seenRequestIds.size}, duplicateRequestIdCount=${duplicateRequestIdCount}, totalUsageCredits=${formatBillingValue(completion.totalUsage.credits)}, totalUsageOriginalCredits=${formatBillingValue(completion.totalUsage.original_credits)}, totalUsageBillable=${formatBillingValue(completion.totalUsage.billable)}, totalUsageCreditCalculation=${totalUsageCreditCalculation}, creditSource=${creditSource}, reportedCredits=${hasCredits ? credits : 'missing'}, classificationSource=${classificationSource}, billableRequestCount=${billableRequestCount}, nonBillableRequestCount=${nonBillableRequestCount}`,
  );

  return {
    credits: hasCredits ? credits : undefined,
    billableRequestCount,
    nonBillableRequestCount,
    requestDetails,
  };
}

// 【補足】フォーク内の全モデルリクエストについて、1 リクエスト 1 行の使用状況を作る。
// 情報源は 3 つあり、どれか 1 つにしか現れないリクエストも漏らさないよう ID の和集合を取る:
//   - modelRequests（completed）: 正常に完了したリクエストのスナップショット（遅延・finishReason）
//   - modelRequestResults（result）: 成否・試行回数・リトライ回数・失敗理由
//   - billingDetails（billing）: getForkCompletionBilling が作った課金明細
// status は result があればその成否、無ければ completed があれば 'success'、どちらも無ければ 'unknown'。
// billing の request_id/model は分割代入で捨て（`_` 始まりは未使用変数の慣例）、残りを末尾にマージする。
export function buildForkModelRequestUsage(
  completion: ForkedAgentCompletion,
  billingDetails: readonly ForkCompletionBillingRequestDetail[],
): ForkModelRequestUsage[] {
  const completedById = new Map(
    completion.modelRequests.map((request) => [request.requestId, request]),
  );
  const resultById = new Map(
    completion.modelRequestResults.map((result) => [result.requestId, result]),
  );
  const billingById = new Map(
    billingDetails.map((detail) => [detail.request_id, detail]),
  );
  const requestIds = new Set(completion.modelRequestIds);
  for (const requestId of completedById.keys()) requestIds.add(requestId);
  for (const requestId of resultById.keys()) requestIds.add(requestId);

  return [...requestIds].map((requestId) => {
    const completed = completedById.get(requestId);
    const result = resultById.get(requestId);
    const billing = billingById.get(requestId);
    const {
      request_id: _billingRequestId,
      model: _billingModel,
      ...billingFields
    } = billing ?? { request_id: requestId, model: completion.model };
    const finishReason = result?.finishReason ?? completed?.finishReason;

    return {
      request_id: requestId,
      model:
        completed?.model ?? result?.model ?? billing?.model ?? completion.model,
      status: result
        ? result.success
          ? 'success'
          : 'failed'
        : completed
          ? 'success'
          : 'unknown',
      ...(result
        ? {
            attempt_count: result.attemptCount,
            retry_count: result.retryCount,
          }
        : {}),
      ...(completed
        ? {
            ttft_ms: completed.ttftMs,
            duration_ms: completed.durationMs,
          }
        : {}),
      ...(finishReason ? { finish_reason: finishReason } : {}),
      ...(result?.failureReason
        ? { failure_reason: result.failureReason }
        : {}),
      ...billingFields,
    };
  });
}
