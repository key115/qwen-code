/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  isApiError,
  isStructuredError,
  QUOTA_EXHAUSTED_PREFIX,
} from './quotaErrorDetection.js';
import { AuthType } from './auth-type.js';
import { getErrorMessage } from './errors.js';
import { getHeaderValue } from './retryPolicy.js';
import { getRateLimitErrorDetails } from './rateLimit.js';
import {
  formatSubscriptionQuotaDisplay,
  subscriptionQuotaFromError,
  type SubscriptionQuotaTranslator,
} from './subscription-quota.js';

// 【補足】このファイルの役割: LLM プロバイダー API のエラー（構造化エラー・文字列・JSON 文字列など）を、
// ユーザーに見せる 1 行のメッセージ「[API Error: ...]」に整形する。
// - 429（レート制限）なら認証方式に応じた案内文を付ける。
// - DashScope の「同じツール呼び出しの繰り返し」拒否なら /compress を促すヒントを付ける。
// - プロバイダーのリクエスト ID（x-request-id）が分かれば、問い合わせ用に末尾に付ける。
// - すでに整形済みの文字列は二重に包まない（冪等性: idempotency）。
// 主な呼び出し元: packages/cli/src/ui/hooks/use-llm-stream.ts、packages/cli/src/ui/opentui/live-session.ts、
// packages/cli/src/utils/errors.ts、packages/core/src/core/llm-chat.ts。

// 【補足】認証方式ごとのレート制限案内文。`as const` で値をリテラル型（readonly）として固定している。
// 計算プロパティ名 `[AuthType.USE_GEMINI]` は enum の値をキーにするための構文。
const RATE_LIMIT_MESSAGE_BY_AUTH = {
  [AuthType.USE_GEMINI]:
    '\nPlease wait and try again later. To increase your limits, request a quota increase through AI Studio, or switch to another /auth method',
  [AuthType.USE_VERTEX_AI]:
    '\nPlease wait and try again later. To increase your limits, request a quota increase through Vertex, or switch to another /auth method',
  default:
    '\nPossible quota limitations in place or slow response times detected. Please wait and try again later.',
} as const;

// DashScope rejects a request whose history repeats one tool call across
// consecutive rounds (#5019). The rejection is not deterministic, but when it
// happens the same history may be rejected again, so name the way out.
//
// 日本語
// DashScope は、連続するラウンドで同じツール呼び出しを繰り返す履歴を持つリクエストを拒否する（#5019）。
// 拒否は決定的ではないが、一度起きると同じ履歴が再び拒否されうるので、抜け出す方法を案内する。
const REPETITIVE_TOOL_CALLS_MESSAGE =
  /Repetitive tool calls detected in the conversation history/i;

export const REPETITIVE_TOOL_CALLS_HINT =
  '\nThe provider may reject the next request because this session repeats the same tool call. Run /compress to summarize this session, or use qwen --resume <session-id> -p "/compress" if your CLI run has exited. If compression fails, start a new session.';

// 【補足】「[API Error: ...]」の後ろに付きうる既知の案内文の一覧。isAlreadyFormatted で
// 「整形済み＋案内文」の形を見分けるのに使う。
const KNOWN_GUIDANCE_SUFFIXES = [
  ...Object.values(RATE_LIMIT_MESSAGE_BY_AUTH),
  REPETITIVE_TOOL_CALLS_HINT,
];

/** Whether an API error is DashScope's repeated-tool-call rejection. （API エラーが DashScope の「ツール呼び出し繰り返し」による拒否かどうか。） */
export function isRepetitiveToolCallsError(message: string): boolean {
  return REPETITIVE_TOOL_CALLS_MESSAGE.test(message);
}

// 【補足】元のエラーメッセージが繰り返し拒否なら、整形済みテキストの末尾にヒントを付ける。
function withRepetitiveToolCallsHint(text: string, message: string): string {
  return isRepetitiveToolCallsError(message)
    ? text + REPETITIVE_TOOL_CALLS_HINT
    : text;
}

// 【補足】認証方式に応じたレート制限案内文を返す。Qwen サブスクリプションでは
// 案内文を付けない（空文字）。別途クォータ表示（subscription-quota.ts）があるため【推測】。
function getRateLimitMessage(authType?: AuthType): string {
  if (authType === AuthType.QWEN_SUBSCRIPTION) return '';
  if (authType === AuthType.USE_GEMINI) {
    return RATE_LIMIT_MESSAGE_BY_AUTH[AuthType.USE_GEMINI];
  }

  if (authType === AuthType.USE_VERTEX_AI) {
    return RATE_LIMIT_MESSAGE_BY_AUTH[AuthType.USE_VERTEX_AI];
  }

  return RATE_LIMIT_MESSAGE_BY_AUTH.default;
}

const API_ERROR_PREFIX = '[API Error: ';

const REQUEST_ID_HEADER = 'x-request-id';

/**
 * Upper bound on a provider-supplied request id. Real ids are UUIDs; the bound
 * only keeps a misconfigured or hostile `x-request-id` from spilling an
 * arbitrary-length string into the user-facing error line. Same idea as the
 * bounded body excerpt in responses-http-error.ts.
 *
 * 日本語
 * プロバイダーから渡されるリクエスト ID の長さの上限。実際の ID は UUID であり、この上限は
 * 設定ミスや悪意のある `x-request-id` が任意長の文字列をユーザー向けエラー行に流し込むのを
 * 防ぐためだけのもの。responses-http-error.ts でレスポンス本文の抜粋に上限を設けているのと同じ考え方。
 */
const MAX_REQUEST_ID_LENGTH = 128;

/**
 * A resolved id is echoed verbatim onto the user-facing error line, which is
 * written to the terminal, the interactive error item, and JSON output. Fail
 * closed on anything outside a token allowlist so a hostile or compromised
 * gateway cannot smuggle ANSI/OSC escape sequences, newlines, or other
 * control characters onto that line. Mirrors the visible-ASCII
 * `X-Request-Id` policy in
 * docs/design/2026-09-27-managed-agent-session-query.md §4.5.
 *
 * 日本語
 * 解決した ID はユーザー向けエラー行にそのまま表示され、その行はターミナル、対話モードの
 * エラー項目、JSON 出力に書き出される。許可リスト外の文字を含むものは安全側に倒して（fail closed）
 * 捨てる。これにより、悪意のある／侵害されたゲートウェイが ANSI/OSC エスケープシーケンスや改行などの
 * 制御文字をその行に紛れ込ませることを防ぐ。
 * docs/design/2026-09-27-managed-agent-session-query.md §4.5 の「可視 ASCII のみの
 * `X-Request-Id`」方針に合わせている。
 */
const SAFE_REQUEST_ID = /^[A-Za-z0-9._-]+$/;

/**
 * Deepest `error.cause` chain the resolver walks. A gateway error wrapped in
 * a local Error keeps its headers one cause down; the bound mirrors
 * MAX_COLLECT_DEPTH so a cause cycle terminates.
 *
 * 日本語
 * リクエスト ID を探して `error.cause` チェーンをたどる最大の深さ。ローカルの Error に包まれた
 * ゲートウェイのエラーは、ヘッダーを 1 段下の cause に持っている。上限は MAX_COLLECT_DEPTH に合わせており、
 * cause が循環していても処理が終わるようにする。
 */
const MAX_REQUEST_ID_CAUSE_DEPTH = 4;

/** Reads a string field, treating empty and whitespace-only as absent. （文字列フィールドを読む。空文字や空白だけの値は「なし」として扱う。） */
function nonBlank(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * Reads the request id candidate off a single error level (no cause walk),
 * most specific source first. `StructuredError.requestId` and the SDK header
 * keep their original lead so the openai-node bodyless-400 path is unchanged;
 * the body-payload fallback (`getRateLimitErrorDetails`) deliberately ranks
 * last so it never outranks an explicit `.requestId`.
 *
 * 日本語
 * エラーの 1 階層分（cause はたどらない）からリクエスト ID の候補を読む。より具体的な情報源から順に見る。
 * `StructuredError.requestId` と SDK のヘッダーは従来どおり先頭に置き、openai-node の
 * 本文なし 400 エラーの経路の挙動を変えないようにしている。本文ペイロードからの代替手段
 * （`getRateLimitErrorDetails`）は、明示的な `.requestId` より優先されないよう意図的に最後に置く。
 *
 * 【補足】`a ?? b ?? c` は「最初に null/undefined でない値」を返す連鎖（nonBlank が空白を undefined にする）。
 */
function readRequestIdCandidate(error: object): string | undefined {
  const record = error as {
    requestId?: unknown;
    requestID?: unknown;
    request_id?: unknown;
    response_id?: unknown;
    response?: unknown;
  };
  return (
    nonBlank(record.requestId) ??
    nonBlank(getHeaderValue(error, REQUEST_ID_HEADER)) ??
    nonBlank(getHeaderValue(record.response, REQUEST_ID_HEADER)) ??
    nonBlank(record.requestID) ??
    nonBlank(record.request_id) ??
    nonBlank(record.response_id) ??
    nonBlank(getRateLimitErrorDetails(error).requestId)
  );
}

/**
 * Resolves a provider request id for an error, from the shapes one can
 * actually arrive in:
 *
 * 1. `StructuredError.requestId` — already resolved upstream while the
 *    original Error was still whole (turn.ts discards the Error when it
 *    builds the structured value).
 * 2. Response headers — openai-node stamps `x-request-id` onto every APIError
 *    as a real `Headers` instance (no own enumerable properties, so
 *    `getHeaderValue` rather than bracket access); Gaxios-shaped failures
 *    nest the same record under `error.response.headers`.
 * 3. Body spellings and payloads — `requestID` (openai-node's own property),
 *    `request_id`, `response_id`, then the provider payload parsed out of the
 *    message (SSE frames, JSON diagnostics). An `APIConnectionError` arrives
 *    without headers, but on the Anthropic path the id travels in the frame
 *    body, which this fallback recovers.
 * 4. `error.cause`, walked a bounded number of hops.
 *
 * Returns undefined when no usable id is found; an id outside
 * SAFE_REQUEST_ID is dropped rather than sanitized.
 *
 * 日本語
 * エラーからプロバイダーのリクエスト ID を解決する。実際に届きうる次の形を順に見る:
 *
 * 1. `StructuredError.requestId` — 元の Error がまだ完全な状態のうちに上流で解決済みのもの
 *    （turn.ts は構造化した値を作る時点で Error を捨てるため）。
 * 2. レスポンスヘッダー — openai-node はすべての APIError に `x-request-id` を本物の `Headers`
 *    インスタンスとして付ける（自身の列挙可能プロパティを持たないので、ブラケットアクセスではなく
 *    `getHeaderValue` を使う）。Gaxios 形式の失敗は同じ情報を `error.response.headers` の下に持つ。
 * 3. 本文の各種表記とペイロード — `requestID`（openai-node 独自のプロパティ）、`request_id`、
 *    `response_id`、その後メッセージから解析したプロバイダーのペイロード（SSE フレーム、JSON 診断情報）。
 *    `APIConnectionError` はヘッダーなしで届くが、Anthropic 経路では ID がフレーム本文に含まれるので、
 *    この代替手段で回収できる。
 * 4. `error.cause` — 上限付きのホップ数だけたどる。
 *
 * 使える ID が見つからなければ undefined を返す。SAFE_REQUEST_ID に合わない ID は、
 * サニタイズ（無害化）せずに捨てる。
 *
 * 【補足】最初に見つかった候補が安全でなければ、それより深い cause は見ずに undefined を返す
 * （候補なしの階層だけ次の cause へ進む）。
 */
export function resolveApiErrorRequestId(error: unknown): string | undefined {
  for (
    let current: unknown = error, depth = 0;
    typeof current === 'object' && current !== null;
    current = (current as { cause?: unknown }).cause, depth++
  ) {
    if (depth > MAX_REQUEST_ID_CAUSE_DEPTH) return undefined;
    const candidate = readRequestIdCandidate(current);
    if (candidate === undefined) continue;
    return SAFE_REQUEST_ID.test(candidate)
      ? candidate.substring(0, MAX_REQUEST_ID_LENGTH)
      : undefined;
  }
  return undefined;
}

/**
 * Returns true when `value` is already in final user-facing form and must not
 * be re-wrapped by parseAndFormatApiError.
 *
 * Accepts:
 * 1) base format: "[API Error: ...]"
 * 2) "[API Error: ...]" followed by one of the known guidance suffixes (the
 *    429 quota guidance or the repeated-tool-call hint).
 * 3) friendly quota-exhaustion messages ("Quota exhausted: ...") built by
 *    formatQuotaExhaustedMessage — these live here rather than in the
 *    Qwen-OAuth prefix list because they also arrive via the plain-string
 *    path (a StreamContentError whose .message is the formatted text).
 *
 * Used as an idempotency guard: when an upstream caller has already passed an
 * Error through parseAndFormatApiError, stuffed the formatted string into
 * Error.message, and the message reaches us a second time, we should return it
 * unchanged rather than producing "[API Error: [API Error: ...]]".
 *
 * 日本語
 * `value` がすでにユーザー向けの最終形式であり、parseAndFormatApiError で再度包むべきでない
 * 場合に true を返す。
 *
 * 受け付ける形:
 * 1) 基本形式: "[API Error: ...]"
 * 2) "[API Error: ...]" の後に既知の案内文（429 のクォータ案内、またはツール呼び出し繰り返しのヒント）が続くもの
 * 3) formatQuotaExhaustedMessage が作る分かりやすいクォータ枯渇メッセージ（"Quota exhausted: ..."）。
 *    これらは素の文字列の経路（.message が整形済みテキストである StreamContentError）でも
 *    届くため、Qwen-OAuth 用のプレフィックス一覧ではなくここで扱う。
 *
 * 冪等性ガードとして使う: 上流の呼び出し元がすでに Error を parseAndFormatApiError に通し、
 * 整形済み文字列を Error.message に詰め、そのメッセージが 2 回目に届いた場合は、
 * "[API Error: [API Error: ...]]" を作らずにそのまま返すべきである。
 */
function isAlreadyFormatted(value: string): boolean {
  const trimmed = value.trimEnd();

  // Friendly quota-exhaustion messages built by formatQuotaExhaustedMessage
  // are already in final form — surface them verbatim, do not wrap.
  // formatQuotaExhaustedMessage が作るクォータ枯渇メッセージはすでに最終形式なので、包まずそのまま表示する。
  if (trimmed.startsWith(QUOTA_EXHAUSTED_PREFIX)) {
    return true;
  }

  if (!trimmed.startsWith(API_ERROR_PREFIX)) {
    return false;
  }

  if (trimmed.endsWith(']')) {
    return true;
  }

  return KNOWN_GUIDANCE_SUFFIXES.some((suffix) =>
    trimmed.includes(`]${suffix}`),
  );
}

// 【補足】API エラーをユーザー向けの 1 行に整形する公開関数。分岐:
// 1. 認証切れの定型メッセージならそのまま返す。
// 2. 構造化エラー（{ message, status? }）なら、Qwen OAuth の定型メッセージや整形済みはそのまま、
//    それ以外はサブスクリプションのクォータ表示 or メッセージを「[API Error: ...]」で包み、
//    リクエスト ID・429 案内・繰り返しヒントを付ける。
// 3. 文字列なら、中に JSON があれば解析して error.message（入れ子の JSON 文字列も 1 段だけ展開）を取り出す。
// 4. それ以外は「不明なエラー」とする。
// translate はクォータ表示の翻訳関数（UI の多言語化用）。
export function parseAndFormatApiError(
  error: unknown,
  authType?: AuthType,
  translate?: SubscriptionQuotaTranslator,
): string {
  if (
    getErrorMessage(error) ===
    'Your login credentials are no longer valid. Run /auth to sign in again.'
  ) {
    return 'Your login credentials are no longer valid. Run /auth to sign in again.';
  }
  if (isStructuredError(error)) {
    // Qwen OAuth quota errors have their own user-friendly message; don't wrap them
    // Qwen OAuth のクォータエラーには専用の分かりやすいメッセージがあるので、包まない
    if (
      error.message.startsWith('Qwen OAuth quota exceeded:') ||
      error.message.startsWith('Qwen OAuth free tier has been discontinued')
    ) {
      return error.message;
    }

    // If a previous pass through this function already wrapped this message
    // and stuffed it into Error.message, return it unchanged. Avoids the
    // "[API Error: [API Error: ...]]" double-wrap reported in non-interactive
    // mode when a 4xx flows through both the stream handler and handleError.
    //
    // 日本語
    // 以前にこの関数を通過してすでに包まれたメッセージが Error.message に詰め込まれているなら、
    // 変更せずに返す。非対話モードで 4xx がストリームハンドラーと handleError の両方を通ったときに
    // 報告された "[API Error: [API Error: ...]]" という二重包みを避けるため。
    if (isAlreadyFormatted(error.message)) {
      return error.message;
    }

    const message =
      formatSubscriptionQuotaDisplay(
        subscriptionQuotaFromError(error),
        translate,
      ) ?? (error instanceof Error ? getErrorMessage(error) : error.message);
    // The request id goes INSIDE the closing bracket on purpose: the
    // isAlreadyFormatted() idempotency guard below keys off `endsWith(']')`, so
    // a suffix after the bracket would make a second pass re-wrap the line into
    // "[API Error: [API Error: ...]]".
    //
    // 日本語
    // リクエスト ID は意図的に閉じ括弧の「内側」に入れる。下の isAlreadyFormatted() 冪等性ガードは
    // `endsWith(']')` で判定するので、括弧の後ろに付けると 2 回目の通過で行が
    // "[API Error: [API Error: ...]]" に包み直されてしまう。
    // 【補足】isAlreadyFormatted() の定義はこの関数より上にあるが、この関数内では上の構造化エラー経路と
    // 下の素の文字列経路の両方で呼ばれる（2 回目の通過がどちらの経路でも包み直さないようにするため）。
    const requestId = resolveApiErrorRequestId(error);
    // Skip the suffix when the message already embeds this id in one of the
    // two forms that legitimately carry it: the " (request_id: …)" suffix
    // ResponsesHttpError appends on its opaque-body path, or the
    // "request_id":"<id>" pair inside the JSON diagnostic of its parsed-body
    // path. Matching those two rendered forms rather than the bare id keeps a
    // short id that merely appears inside the message text (e.g. "400" in
    // "400 status code (no body)") from silently suppressing the suffix this
    // formatter exists to add.
    //
    // 日本語
    // メッセージがすでにこの ID を、ID を正当に含む 2 つの形式のどちらかで埋め込んでいる場合は
    // 末尾の付加を省く。2 つの形式とは、ResponsesHttpError が本文を解釈できない経路で付ける
    // " (request_id: …)" という末尾と、本文を解析できた経路の JSON 診断情報内の
    // "request_id":"<id>" という組である。素の ID ではなくこの 2 つの表示形式で照合するのは、
    // 短い ID がたまたまメッセージ本文に現れる（例: "400 status code (no body)" 内の "400"）だけで、
    // このフォーマッターが付けるべき末尾が黙って省かれるのを防ぐため。
    const embedsRequestId =
      requestId !== undefined &&
      (message.includes(`(request_id: ${requestId})`) ||
        message.includes(`"request_id":"${requestId}"`));
    let text =
      requestId && !embedsRequestId
        ? `[API Error: ${message} (request_id: ${requestId})]`
        : `[API Error: ${message}]`;
    if (error.status === 429) {
      text += getRateLimitMessage(authType);
    }
    return withRepetitiveToolCallsHint(text, message);
  }

  // The error message might be a string containing a JSON object.
  // エラーメッセージが JSON オブジェクトを含む文字列である可能性がある。
  if (typeof error === 'string') {
    // Same idempotency guard for the plain-string path.
    // 素の文字列の経路でも同じ冪等性ガードを行う。
    if (isAlreadyFormatted(error)) {
      return error;
    }

    const jsonStart = error.indexOf('{');
    if (jsonStart === -1) {
      // Not a JSON error, return as is.
      // JSON のエラーではないので、そのまま（包んで）返す。
      return withRepetitiveToolCallsHint(`[API Error: ${error}]`, error);
    }

    const jsonString = error.substring(jsonStart);

    try {
      const parsedError = JSON.parse(jsonString) as unknown;
      if (isApiError(parsedError)) {
        let finalMessage = parsedError.error.message;
        try {
          // See if the message is a stringified JSON with another error
          // メッセージ自体が、別のエラーを含む JSON 文字列になっていないか確認する
          const nestedError = JSON.parse(finalMessage) as unknown;
          if (isApiError(nestedError)) {
            finalMessage = nestedError.error.message;
          }
        } catch (_e) {
          // It's not a nested JSON error, so we just use the message as is.
          // 入れ子の JSON エラーではないので、メッセージをそのまま使う。
        }
        const statusText = parsedError.error.status
          ? ` (Status: ${parsedError.error.status})`
          : '';
        let text = `[API Error: ${finalMessage}${statusText}]`;
        if (parsedError.error.code === 429) {
          text += getRateLimitMessage(authType);
        }
        return withRepetitiveToolCallsHint(text, finalMessage);
      }
    } catch (_e) {
      // Not a valid JSON, fall through and return the original message.
      // 正しい JSON ではないので、下に抜けて元のメッセージを返す。
    }
    return withRepetitiveToolCallsHint(`[API Error: ${error}]`, error);
  }

  return '[API Error: An unknown error occurred.]';
}
