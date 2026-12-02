/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: リトライに関わるエラーを「種別（kind）」と「診断（diagnosis）」に分類する。
// - kind: エラーの形（HTTP ステータス、SSE ストリーム内のプロバイダーエラー、通信障害、中断など）
// - diagnosis: 'retryable'（再試行すべき）/ 'fail-fast'（即失敗させるべき）/ 'unknown'
// 分類結果はログ出力・リトライ判定・モデルのフォールバック判定に使われる。
// 主な呼び出し元: packages/core/src/utils/retry.ts（retryWithBackoff と defaultShouldRetry）、
// packages/core/src/core/llm-chat.ts（ストリームのリトライ判定、isFallbackEligible、toRetryDiagnostics）。
// 分類の優先順位（classifyRetryError 内の if の順）: 中断 → Qwen OAuth クォータ → 割当クォータ枯渇 →
// Responses API のリトライ指示 → レート制限 → 通信障害 → HTTP ステータス → 恒久的なプロバイダーコード →
// リクエスト ID 付きのステータス無しエラー → 未分類。
import { AuthType } from './auth-type.js';
import { isAbortError } from './errors.js';
import { isQwenQuotaExceededError } from './quotaErrorDetection.js';
import { getRateLimitErrorDetails, isRateLimitError } from './rateLimit.js';
import { ResponsesHttpError } from './responses-http-error.js';

// 【補足】エラーの種別。文字列リテラルのユニオン型で、Java の enum に近い役割。
// - 'http': HTTP ステータス付きのエラー
// - 'sse-provider': SSE（Server-Sent Events）の生フレームがメッセージに残ったプロバイダーエラー
// - 'provider': ステータス無しのプロバイダーエラー
// - 'transport': ソケット切断・DNS 失敗などの通信レベルの障害
// - 'abort': ユーザーや呼び出し元による中断
// - 'provider-business': クォータ枯渇など、プロバイダーの業務上の拒否
// - 'unknown': どれにも当てはまらない未分類のエラー
export type RetryErrorKind =
  | 'http'
  | 'sse-provider'
  | 'provider'
  | 'transport'
  | 'abort'
  | 'provider-business'
  | 'unknown';

export type RetryErrorDiagnosis = 'retryable' | 'fail-fast' | 'unknown';

// 【補足】分類に使う追加情報。authType は認証方式（Qwen OAuth 判定用）、
// extraRetryErrorCodes は設定で追加されたリトライ対象ステータス。
export interface RetryErrorClassificationContext {
  authType?: AuthType | string;
  extraRetryErrorCodes?: readonly number[];
}

// 【補足】分類結果。reason は分類の理由を表す固定識別子（RETRY_DIAGNOSTIC_REASONS のいずれか）。
// providerCode / providerMessage / requestId はプロバイダーから来た任意文字列なので、表示には使わない。
export interface RetryErrorClassification {
  kind: RetryErrorKind;
  diagnosis: RetryErrorDiagnosis;
  reason: string;
  statusCode?: number;
  providerCode?: string;
  providerMessage?: string;
  requestId?: string;
  transportCode?: string;
}

/**
 * Allowlisted scalar subset of a classification that is safe to show to users
 * and CI logs. `kind` and `reason` are fixed identifier strings, `transportCode`
 * comes from a vetted code set, and `statusCode` is numeric. `providerCode`,
 * `requestId`, and `providerMessage` are arbitrary upstream strings and must
 * never be displayed verbatim, so they are intentionally absent here.
 *
 * 日本語
 * 分類結果のうち、ユーザーや CI ログに表示しても安全な、許可済みのスカラー値の部分集合。
 * `kind` と `reason` は固定の識別子文字列、`transportCode` は検証済みのコード集合から来たもの、
 * `statusCode` は数値である。`providerCode`・`requestId`・`providerMessage` は上流から来る任意の
 * 文字列で、決してそのまま表示してはならないため、ここには意図的に含めていない。
 */
export interface RetryDiagnostics {
  kind: RetryErrorKind;
  reason: string;
  transportCode?: string;
  statusCode?: number;
}

/**
 * Closed allowlist of every `reason` literal classifyRetryError can produce.
 * Displayed values must be fixed identifiers, so the public exporter below
 * fails closed on anything else: a branch that ever passed interpolated or
 * upstream text degrades to 'unclassified' instead of reaching stderr. Adding
 * a new reason literal requires adding it here (and in the unit corpus).
 *
 * 日本語
 * classifyRetryError が生成し得る `reason` リテラルをすべて列挙した、閉じた許可リスト。
 * 表示する値は固定識別子でなければならないので、下の公開用エクスポーターはそれ以外の値に対して
 * 安全側に倒す（fail closed）: もしある分岐が文字列補間や上流のテキストを渡したとしても、stderr に
 * 届く代わりに 'unclassified' に格下げされる。新しい reason リテラルを追加する場合は、ここ
 * （と単体テストのコーパス）にも追加する必要がある。
 */
export const RETRY_DIAGNOSTIC_REASONS: ReadonlySet<string> = new Set([
  'aborted',
  'allocated-quota-exceeded',
  'auth-error',
  'capacity-overload',
  'client-error',
  'empty-body-4xx',
  'http-status',
  'network-error',
  'permanent-provider-code',
  'qwen-oauth-free-tier-quota',
  'rate-limit',
  'responses-http-retry-policy',
  'server-error',
  'transport-error',
  'unclassified',
  'upstream-error-without-status',
]);

// 【補足】RetryErrorKind の全値を実行時にも検査できるよう Set にしたもの（型は実行時に消えるため）。
const RETRY_ERROR_KINDS: ReadonlySet<string> = new Set([
  'http',
  'sse-provider',
  'provider',
  'transport',
  'abort',
  'provider-business',
  'unknown',
]);

// 【補足】100〜599 の整数かを判定する型ガード。
function isHttpStatusCode(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 100 &&
    value <= 599
  );
}

/**
 * Allowlisted display projection of a classification, enforced at the export
 * boundary rather than trusted from producers: `reason` must be a known fixed
 * identifier, `transportCode` a vetted transport code, and `statusCode` a real
 * HTTP status. Anything else degrades to 'unclassified' or is omitted, so
 * provider-controlled or interpolated strings cannot reach user-visible output
 * even if a future classification branch stops using literals.
 *
 * 日本語
 * 分類結果を表示用に許可リストで射影したもの。生成側を信用するのではなく、エクスポートの境界で
 * 強制する: `reason` は既知の固定識別子、`transportCode` は検証済みの通信コード、`statusCode` は
 * 実在する HTTP ステータスでなければならない。それ以外は 'unclassified' に格下げするか省略するので、
 * 将来ある分類分岐がリテラルを使わなくなっても、プロバイダーが制御できる文字列や補間された文字列が
 * ユーザーに見える出力に届くことはない。
 * 【補足】呼び出し元: packages/core/src/core/llm-chat.ts（リトライイベントの retryDiagnostics）。
 */
export function toRetryDiagnostics(
  classification: RetryErrorClassification,
): RetryDiagnostics {
  const kind: RetryErrorKind = RETRY_ERROR_KINDS.has(classification.kind)
    ? classification.kind
    : 'unknown';
  const reason = RETRY_DIAGNOSTIC_REASONS.has(classification.reason)
    ? classification.reason
    : 'unclassified';
  const transportCode =
    classification.transportCode !== undefined &&
    TRANSPORT_ERROR_CODES.has(classification.transportCode)
      ? classification.transportCode
      : undefined;
  const statusCode = isHttpStatusCode(classification.statusCode)
    ? classification.statusCode
    : undefined;
  return {
    kind,
    reason,
    ...(transportCode !== undefined ? { transportCode } : {}),
    ...(statusCode !== undefined ? { statusCode } : {}),
  };
}

/**
 * Classifies retry-related failures.
 *
 * The result is primarily diagnostic — it labels the observed error shape for
 * logging. It also drives control: `isRetryableUpstreamError` below turns a
 * `'retryable'` diagnosis into the retry verdict for every error an HTTP status
 * cannot decide, and both retry gates end there; a `'fail-fast'` diagnosis keeps
 * a permanent error (e.g. allocated-quota exhaustion surfacing as HTTP 429) out
 * of the unbounded persistent loop; and `isFallbackEligible` reads the status
 * recorded here to decide model fallback.
 *
 * 日本語
 * リトライに関わる失敗を分類する。
 *
 * 結果は主に診断用で、観測したエラーの形をログ用にラベル付けする。ただし制御にも使われる:
 * 下の `isRetryableUpstreamError` は、HTTP ステータスでは判断できないすべてのエラーについて
 * `'retryable'` の診断をリトライ判定に変換し、両方のリトライゲートがそこに行き着く。`'fail-fast'` の
 * 診断は恒久的なエラー（例: HTTP 429 として現れる割当クォータの枯渇）を上限なしの永続ループから
 * 締め出す。そして `isFallbackEligible` はここで記録したステータスを読んでモデルのフォールバックを決める。
 */
export function classifyRetryError(
  error: unknown,
  context: RetryErrorClassificationContext = {},
): RetryErrorClassification {
  // 【補足】中断（AbortError / CanceledError）は最優先で 'abort' として返す。
  if (isRetryAbortError(error)) {
    return {
      kind: 'abort',
      diagnosis: 'fail-fast',
      reason: 'aborted',
    };
  }

  // 【補足】rateLimit.ts の getRateLimitErrorDetails でステータス・プロバイダーコード等を抽出し、
  // 取れなかった項目はエラーオブジェクト自体のプロパティ（getProviderFields）で補う。
  const details = getRateLimitErrorDetails(error);
  const statusCode = details.statusCode;
  const providerFields = getProviderFields(error);
  const providerCode = details.providerCode ?? providerFields.providerCode;
  const providerMessage =
    details.providerMessage ?? providerFields.providerMessage;
  // `||`, not `??`: an empty string is not an identifier. The SDK stamps
  // `requestID` from `headers.get('x-request-id')`, which yields '' for a
  // header that is present but empty, and a request id now decides a retry
  // verdict below — so '' must fall through the same way undefined does.
  //
  // 日本語
  // `??` ではなく `||` を使う: 空文字列は識別子ではない。SDK は `requestID` を
  // `headers.get('x-request-id')` から設定するので、ヘッダーが存在しても空なら '' になる。そして
  // リクエスト ID は下でリトライ判定を左右するので、'' も undefined と同じように素通りさせる必要がある。
  const requestId = details.requestId || providerFields.requestId;
  // 【補足】分類結果に共通で付ける項目。値があるものだけをオブジェクトに含める。
  const common = {
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(providerCode !== undefined ? { providerCode } : {}),
    ...(providerMessage !== undefined ? { providerMessage } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
  };

  // 【補足】Qwen OAuth の無料枠終了によるクォータ超過は業務上の拒否なので即失敗。
  if (
    context.authType === AuthType.QWEN_OAUTH &&
    isQwenQuotaExceededError(error)
  ) {
    return {
      kind: 'provider-business',
      diagnosis: 'fail-fast',
      reason: 'qwen-oauth-free-tier-quota',
      ...common,
    };
  }

  // 【補足】DashScope の Throttling.AllocationQuota（割当クォータ枯渇）は HTTP 429 で来るが恒久的なので即失敗。
  if (isAllocatedQuotaExceeded(providerCode)) {
    return {
      kind: 'provider-business',
      diagnosis: 'fail-fast',
      reason: 'allocated-quota-exceeded',
      ...common,
    };
  }

  // 【補足】Responses API のエラーで、サーバーが x-should-retry ヘッダーを付けたか 408/409 の場合は、
  // ResponsesHttpError.shouldRetry() の判定をそのまま採用する。
  if (
    error instanceof ResponsesHttpError &&
    (error.headers.has('x-should-retry') ||
      statusCode === 408 ||
      statusCode === 409)
  ) {
    return {
      kind: 'http',
      diagnosis: error.shouldRetry(context.extraRetryErrorCodes)
        ? 'retryable'
        : 'fail-fast',
      reason: 'responses-http-retry-policy',
      ...common,
    };
  }

  // 【補足】レート制限（429 や 503、プロバイダーのレート制限コード）は再試行可能。
  // kind は SSE 由来か、ステータスの有無で振り分ける（ネストした三項演算子）。
  if (isRateLimitError(error, context.extraRetryErrorCodes)) {
    const kind: RetryErrorKind =
      details.transport === 'sse'
        ? 'sse-provider'
        : statusCode !== undefined
          ? 'http'
          : 'provider';
    return {
      kind,
      diagnosis: 'retryable',
      reason: 'rate-limit',
      ...common,
    };
  }

  // Check transport-level codes before the HTTP status block, but only when the
  // status is itself transient (5xx) or absent. An error can carry both an HTTP
  // status and a transport cause (e.g. an SDK error with status 500 whose
  // `cause` is ECONNRESET); the socket-level failure is the more fundamental
  // classification, so it wins, with the HTTP status reported as secondary
  // context. A definitive 4xx status (auth/client error) stays authoritative —
  // a transient socket code must not relabel a permanent failure as retryable.
  // The one exception is a provider-body-less 4xx carrying the network-failure
  // message marker, relabeled in the 4xx block below.
  //
  // 日本語
  // HTTP ステータスの判定ブロックより前に通信レベルのコードを確認する。ただしステータス自体が
  // 一時的なもの（5xx）か、ステータスが無い場合に限る。エラーは HTTP ステータスと通信上の原因の
  // 両方を持ち得る（例: ステータス 500 で `cause` が ECONNRESET の SDK エラー）。ソケットレベルの障害の
  // ほうがより根本的な分類なのでそちらを優先し、HTTP ステータスは副次的な情報として報告する。
  // 確定的な 4xx ステータス（認証/クライアントエラー）は優先される — 一時的なソケットコードによって
  // 恒久的な失敗を再試行可能に付け替えてはならない。唯一の例外は、プロバイダーの本文が無く
  // ネットワーク障害のメッセージマーカーを持つ 4xx で、これは下の 4xx ブロックで付け替える。
  const transportCode = getTransportCode(error);
  if (
    transportCode !== undefined &&
    (statusCode === undefined || statusCode >= 500)
  ) {
    return {
      kind: 'transport',
      diagnosis: 'retryable',
      reason: 'transport-error',
      transportCode,
      ...(statusCode !== undefined ? { statusCode } : {}),
    };
  }

  // 【補足】ここから HTTP ステータスによる分類: 529 → 再試行、401/403 → 即失敗、
  // 4xx → 原則即失敗（ネットワーク障害の包み込みと本文無し 4xx は例外的に再試行）、5xx → 再試行。
  if (statusCode !== undefined) {
    const kind: RetryErrorKind =
      details.transport === 'sse' ? 'sse-provider' : 'http';

    if (statusCode === 529) {
      // 529 stays retryable for existing consumers. Model fallback is decided
      // separately by status code after same-model retries are exhausted.
      // 529 は既存の利用側のため再試行可能のままにする。モデルのフォールバックは、
      // 同一モデルでの再試行を使い切った後に、ステータスコードで別途判断される。
      return {
        kind,
        diagnosis: 'retryable',
        reason: 'capacity-overload',
        ...common,
      };
    }

    if (statusCode === 401 || statusCode === 403) {
      return {
        kind,
        diagnosis: 'fail-fast',
        reason: 'auth-error',
        ...common,
      };
    }

    if (statusCode >= 400 && statusCode < 500) {
      // A 4xx that is actually a wrapped low-level network failure (e.g.
      // "400 network error ... EOF" when the peer closed mid-request) is
      // transient, not a permanent client error. There is no provider error
      // body in that case, and no manual retry (Ctrl+Y) in channel/daemon
      // paths, so classify it retryable so the bounded auto-retry applies.
      // Genuine client 4xx (which carry provider fields) stay fail-fast.
      // `transportCode` is deliberately left unset: populating it would admit
      // these 4xx-wrapped failures into the transportCode-keyed stream
      // replay/continuation gates.
      //
      // 日本語
      // 実は低レベルのネットワーク障害を包んだだけの 4xx（例: 相手がリクエスト途中で接続を閉じたときの
      // "400 network error ... EOF"）は一時的なもので、恒久的なクライアントエラーではない。この場合
      // プロバイダーのエラー本文は無く、チャネル/デーモンの経路では手動の再試行（Ctrl+Y）もできないので、
      // 再試行可能に分類して上限付きの自動リトライを適用させる。本物のクライアント 4xx
      // （プロバイダーの項目を持つもの）は即失敗のまま。`transportCode` は意図的に設定しない:
      // 設定すると、こうした 4xx で包まれた失敗が transportCode をキーにしたストリームの
      // 再送/継続ゲートに入り込んでしまう。
      if (
        providerCode === undefined &&
        providerMessage === undefined &&
        hasNetworkFailureCause(error)
      ) {
        return {
          kind: 'transport',
          diagnosis: 'retryable',
          reason: 'network-error',
          ...common,
        };
      }

      // A bodyless 4xx (400/404/409/422 ...) whose provider body is genuinely
      // empty surfaces as the OpenAI SDK's "<status> status code (no body)": the
      // upstream answered a well-formed request with a 4xx whose body the client
      // could not read, so there is no provider `code`/`type`/`message` to act
      // on. Such a response is transient and spurious — the gateway occasionally
      // answers with an empty body — and re-sending the identical request succeeds
      // on the next try, which is exactly the retry the user observes fixing the
      // "status code (no body)" error. Classify it retryable so the bounded
      // auto-retry ladder applies, but do not populate `transportCode` on purpose:
      // admitting these into the transportCode-keyed stream
      // replay/continuation gates (as the network-error branch above pins) would
      // relabel a permanent fail-fast into a persistent loop.
      //
      // The OpenAI SDK stamps `x-request-id` onto bodyless errors too, which sets
      // `providerMessage` to the marker text itself rather than a real provider
      // body. A request id plus a genuine provider code/type still fails fast; a
      // marker-only message does not, so it falls through to the retryable path.
      //
      // 日本語
      // 本文の無い 4xx（400/404/409/422 ...）で、プロバイダーの本文が本当に空のものは、OpenAI SDK の
      // "<status> status code (no body)" として現れる: 上流は正しい形式のリクエストに対して、クライアントが
      // 読めない本文付きの 4xx を返したので、判断材料となるプロバイダーの `code`/`type`/`message` が無い。
      // こうした応答は一時的で偶発的なもの（ゲートウェイがたまに空の本文で応答する）で、同一のリクエストを
      // 再送すると次の試行で成功する。これはまさに、ユーザーが "status code (no body)" エラーを解消できると
      // 観察している再試行である。上限付きの自動リトライが適用されるよう再試行可能に分類するが、
      // `transportCode` は意図的に設定しない: transportCode をキーにしたストリームの再送/継続ゲートに
      // 入れると（上のネットワークエラー分岐が固定しているとおり）、恒久的な即失敗が永続ループに付け替わってしまう。
      //
      // OpenAI SDK は本文の無いエラーにも `x-request-id` を付けるので、`providerMessage` には本物の
      // プロバイダー本文ではなくマーカーの文字列そのものが入る。リクエスト ID に加えて本物のプロバイダーの
      // code/type があれば即失敗のままだが、マーカーだけのメッセージなら再試行可能な経路へ進む。
      if (
        providerCode === undefined &&
        providerFields.providerType === undefined &&
        details.providerType === undefined &&
        (providerMessage === undefined ||
          EMPTY_BODY_MESSAGE_RE.test(providerMessage)) &&
        isEmptyBodyError(error)
      ) {
        return {
          kind,
          diagnosis: 'retryable',
          reason: 'empty-body-4xx',
          ...common,
        };
      }

      return {
        kind,
        diagnosis: 'fail-fast',
        reason: 'client-error',
        ...common,
      };
    }

    if (statusCode >= 500 && statusCode < 600) {
      return {
        kind,
        diagnosis: 'retryable',
        reason: 'server-error',
        ...common,
      };
    }

    return {
      kind,
      diagnosis: 'unknown',
      reason: 'http-status',
      ...common,
    };
  }

  // Mirrors the transport-mapping branches above, which label by
  // `details.transport`. That field records whether raw SSE framing survived
  // into `.message`, not whether the error came out of a stream: the SDK strips
  // the framing from a mid-stream APIError, so the canonical gateway error
  // frame is labelled 'provider' and only a body pasted into the message reads
  // 'sse-provider'.
  //
  // 日本語
  // 上の通信マッピングの分岐（`details.transport` でラベル付けする）と対応させている。このフィールドは、
  // エラーがストリームから来たかどうかではなく、SSE の生フレームが `.message` に残っていたかどうかを
  // 記録する: SDK はストリーム途中の APIError からフレームを取り除くので、正規のゲートウェイエラー
  // フレームは 'provider' とラベル付けされ、本文がメッセージに貼り付けられたものだけが 'sse-provider' になる。
  const statuslessKind: RetryErrorKind =
    details.transport === 'sse' ? 'sse-provider' : 'provider';

  // With no status left to read, permanence has to come off the provider body:
  // a moderation rejection necessarily arrives after the 200, and a gateway can
  // relay a credential, billing or malformed-request rejection the same way.
  // Nothing above can fail fast on them, and re-sending the identical request
  // can never succeed.
  //
  // `.type` is read from both sources `code` is read from, because a body can
  // carry a specific `code` beside a class-naming `type` and either may be the
  // permanent one. On the object route `getProviderFields` reads the instance
  // property — that is where the SDK puts `invalid_request_error`, with `code`
  // null. On the message-scraped route the two arrive separately too:
  // `details.providerCode` is the collapsed `code ?? type`, so a sibling `code`
  // hides the `type` unless `details.providerType` is consulted as well.
  //
  // 日本語
  // 読み取れるステータスが残っていないので、恒久的かどうかはプロバイダーの本文から判断するしかない:
  // モデレーション（内容審査）による拒否は必然的に 200 の後に届き、ゲートウェイは認証情報・課金・
  // 不正なリクエストによる拒否も同じように中継し得る。上のどの分岐もこれらを即失敗にできず、
  // 同一のリクエストを再送しても決して成功しない。
  //
  // `.type` は `code` を読むのと同じ両方の情報源から読む。本文が具体的な `code` とクラス名を表す
  // `type` を併せ持ち、どちらが恒久的なものかは分からないからである。オブジェクト経由では
  // `getProviderFields` がインスタンスのプロパティを読む — SDK が `invalid_request_error` を置くのは
  // そこで、`code` は null になる。メッセージから抽出する経路でも 2 つは別々に届く:
  // `details.providerCode` は `code ?? type` に畳み込まれた値なので、隣に `code` があると `type` が
  // 隠れてしまう。そのため `details.providerType` も併せて確認する。
  if (
    isPermanentProviderCode(providerCode) ||
    isPermanentProviderCode(providerFields.providerType) ||
    isPermanentProviderCode(details.providerType)
  ) {
    return {
      kind: statuslessKind,
      diagnosis: 'fail-fast',
      reason: 'permanent-provider-code',
      ...common,
    };
  }

  // An upstream error body that carries the provider's own request id but no
  // HTTP status. The OpenAI SDK builds exactly this shape when a gateway pushes
  // `{"error": {...}}` into an already-200 SSE stream —
  // `new APIError(undefined, data.error, undefined, response.headers)` — so the
  // status never reaches us, and a server-side failure (observed in the wild as
  // `code: 'KeyError'`, `message: "'id'"`) would otherwise fall through to
  // 'unknown' and kill the turn on the first attempt while a socket cut above
  // is retried. The id can equally arrive inside a provider JSON body embedded
  // in the message.
  //
  // Only a request id opens this gate, and only for a code the list above does
  // not already know as permanent. Local failures carry a string `code` but no
  // request id (`MISSING_API_KEY`, `invalid_config`, MCP's numeric JSON-RPC
  // codes), so they stay unclassified and are not retried. An unrecognised
  // upstream code stays retryable on purpose: the next gateway bug should not
  // have to be taught to this file before it stops killing turns.
  //
  // 日本語
  // プロバイダー自身のリクエスト ID を持つが HTTP ステータスの無い上流のエラー本文。OpenAI SDK は、
  // ゲートウェイが既に 200 になった SSE ストリームに `{"error": {...}}` を流し込んだとき、まさにこの形
  // （`new APIError(undefined, data.error, undefined, response.headers)`）を作る。そのためステータスは
  // こちらに届かず、サーバー側の失敗（実際に `code: 'KeyError'`, `message: "'id'"` として観測された）が
  // 'unknown' へ素通りし、上のソケット切断は再試行されるのに、こちらは最初の試行でターンを終わらせて
  // しまう。ID はメッセージに埋め込まれたプロバイダーの JSON 本文の中から届くこともある。
  //
  // このゲートを開けるのはリクエスト ID だけで、しかも上のリストが恒久的と認識していないコードに限る。
  // ローカルの失敗は文字列の `code` を持つがリクエスト ID は持たない（`MISSING_API_KEY`、`invalid_config`、
  // MCP の数値の JSON-RPC コード）ので、未分類のままで再試行されない。未知の上流コードを再試行可能に
  // しているのは意図的: 次のゲートウェイのバグが、このファイルに教え込まれるまでターンを殺し続ける、
  // ということがないようにするため。
  if (requestId !== undefined) {
    return {
      kind: statuslessKind,
      diagnosis: 'retryable',
      reason: 'upstream-error-without-status',
      ...common,
    };
  }

  // 【補足】どの条件にも当たらなければ未分類（diagnosis も 'unknown'）。
  return {
    kind: 'unknown',
    diagnosis: 'unknown',
    reason: 'unclassified',
    ...common,
  };
}

// 【補足】AbortError に加え、axios 系の CanceledError も中断として扱う。
function isRetryAbortError(error: unknown): boolean {
  if (isAbortError(error)) {
    return true;
  }

  return error instanceof Error && error.name === 'CanceledError';
}

// SDKs wrap socket-level failures a couple of cause levels deep — e.g. the
// OpenAI SDK surfaces a pre-header reset as APIConnectionError ->
// TypeError('fetch failed') -> cause { code: 'ECONNRESET' }. Walk the cause
// chain so those still reach the transport classification. The bound keeps a
// malformed or circular chain from an unbounded traversal.
//
// 日本語
// SDK はソケットレベルの障害を数段の cause の奥に包む — 例えば OpenAI SDK はヘッダー受信前の
// 接続リセットを APIConnectionError -> TypeError('fetch failed') -> cause { code: 'ECONNRESET' } として
// 表に出す。cause の連鎖を辿って、そうした障害も通信障害の分類に届くようにする。深さの上限は、
// 不正な形や循環した連鎖を無限に辿らないためのもの。
const MAX_TRANSPORT_CAUSE_DEPTH = 4;

// 【補足】エラー（とその cause 連鎖）から通信エラーコード（ECONNRESET 等）を探して返す。無ければ undefined。
export function getTransportCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth <= MAX_TRANSPORT_CAUSE_DEPTH; depth++) {
    if (typeof current !== 'object' || current === null) {
      return undefined;
    }
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && isTransportCode(code)) {
      return code;
    }
    current = current instanceof Error ? current.cause : undefined;
  }
  return undefined;
}

function isTransportCode(code: string): boolean {
  return TRANSPORT_ERROR_CODES.has(code);
}

// A peer closing the connection mid-request surfaces as a low-level network
// failure that some clients/proxies wrap in a 4xx status. Unlike a genuine
// client error there is no provider error body, so detect the demonstrated
// wrapper shape by its message marker, walking the cause chain (SDKs nest
// the failing request a level or two down). Transport codes are deliberately
// not admitted here: a 4xx carrying a socket code stays fail-fast, as the
// transport block above pins.
//
// 日本語
// 相手がリクエスト途中で接続を閉じると低レベルのネットワーク障害として現れ、一部のクライアント/
// プロキシはそれを 4xx ステータスで包む。本物のクライアントエラーと違ってプロバイダーのエラー本文が
// 無いので、実際に確認された包み方をメッセージのマーカーで検出し、cause の連鎖も辿る（SDK は
// 失敗したリクエストを 1〜2 段下に入れ子にする）。通信コードは意図的にここでは認めない:
// ソケットコードを持つ 4xx は、上の通信ブロックが固定しているとおり即失敗のまま。
const NETWORK_FAILURE_MESSAGE_RE = /network error for request /i;

export function hasNetworkFailureCause(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth <= MAX_TRANSPORT_CAUSE_DEPTH; depth++) {
    if (typeof current !== 'object' || current === null) return false;
    const message = (current as { message?: unknown }).message;
    if (
      typeof message === 'string' &&
      NETWORK_FAILURE_MESSAGE_RE.test(message)
    ) {
      return true;
    }
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}

// A 4xx whose provider body is empty surfaces as the OpenAI SDK's
// "<status> status code (no body)": the gateway returned an HTTP 4xx with no
// body the client can read, so there is no provider `code`/`type`/`message`
// to act on. Such a response is transient and spurious — the upstream
// occasionally answers a well-formed request with an empty body — and re-
// sending the identical request succeeds on the next try. Detect it by the
// marker, walking the SDK's cause chain (SDKs nest the failing request a level
// or two down), the same way `hasNetworkFailureCause` detects its marker.
//
// 日本語
// プロバイダーの本文が空の 4xx は OpenAI SDK の "<status> status code (no body)" として現れる:
// ゲートウェイはクライアントが読める本文の無い HTTP 4xx を返したので、判断材料となるプロバイダーの
// `code`/`type`/`message` が無い。こうした応答は一時的で偶発的なもの（上流がたまに正しい形式の
// リクエストに空の本文で応答する）で、同一のリクエストを再送すると次の試行で成功する。
// `hasNetworkFailureCause` がマーカーを検出するのと同じやり方で、SDK の cause 連鎖を辿りながら
// （SDK は失敗したリクエストを 1〜2 段下に入れ子にする）マーカーで検出する。
const EMPTY_BODY_MESSAGE_RE = /status code \(no body\)/i;

export function isEmptyBodyError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth <= MAX_TRANSPORT_CAUSE_DEPTH; depth++) {
    if (typeof current !== 'object' || current === null) return false;
    const message = (current as { message?: unknown }).message;
    if (typeof message === 'string' && EMPTY_BODY_MESSAGE_RE.test(message)) {
      return true;
    }
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}

// 【補足】通信障害とみなすエラーコード。E で始まるものは Node.js のソケット/DNS エラー、
// UND_ERR_ で始まるものは Node.js 組み込み fetch の実装である undici のタイムアウト/ソケットエラー。
const TRANSPORT_ERROR_CODES = new Set([
  'EAI_AGAIN',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
]);

// 【補足】DashScope（Alibaba Cloud）の割当クォータ枯渇コードかを判定する。
function isAllocatedQuotaExceeded(providerCode?: string): boolean {
  return providerCode === 'Throttling.AllocationQuota';
}

// Provider codes meaning "re-sending this exact request can never succeed":
// content moderation, credentials/billing, a malformed request, and a payload
// refused for its size. Moderation necessarily happens after the provider has
// already sent 200, so there is no HTTP status to fail fast on, and a gateway
// can relay the others the same way. The oversized-payload codes belong here
// for the same reason: their recovery is compaction, and re-sending the
// identical payload cannot reach it.
//
// Separators are optional and case is ignored because one rejection reaches
// this classifier in several spellings (`data_inspection_failed`,
// `DataInspectionFailed`, `ResponseDataInspectionFailed`). The anchors are
// deliberate: under-matching costs a wasted retry ladder, over-matching costs a
// transient failure that is never retried — the bug this branch exists to fix —
// so open-ended sub-code qualifiers such as `InvalidParameter.Range` are left
// out on purpose.
//
// The credential, entitlement, missing-model and billing spellings are `type`
// values the Anthropic SDK maps to 401/403/404 (400 for billing), every one of
// which the HTTP-status branch above already fails fast on. A gateway relaying
// one into an already-200 stream loses the status, and this list is what keeps
// the verdict the same instead of spending the ladder on it. The union's
// transient members stay out on purpose: `api_error`, `timeout_error` and
// OpenAI's `server_error` remain retryable through the request-id branch
// below, while `rate_limit_error` and `overloaded_error` are caught earlier by
// the rate-limit arm and its Retry-After-aware delay.
//
// 日本語
// 「この全く同じリクエストを再送しても決して成功しない」ことを意味するプロバイダーコード:
// コンテンツのモデレーション、認証情報/課金、不正なリクエスト、サイズを理由に拒否されたペイロード。
// モデレーションは必然的にプロバイダーが 200 を送った後に起こるので、即失敗の根拠となる HTTP
// ステータスが無く、ゲートウェイは他のものも同じように中継し得る。サイズ超過のコードも同じ理由で
// ここに含める: その回復手段は圧縮（compaction）であり、同一のペイロードを再送しても回復できない。
//
// 区切り文字を任意とし大文字小文字を無視するのは、1 つの拒否がいくつもの綴り
// （`data_inspection_failed`、`DataInspectionFailed`、`ResponseDataInspectionFailed`）でこの分類器に
// 届くからである。先頭・末尾のアンカーは意図的: 一致が少なすぎると無駄なリトライ段階を消費するだけだが、
// 一致が多すぎると一時的な失敗が決して再試行されなくなる — まさにこの分岐が修正するために存在するバグ —
// ので、`InvalidParameter.Range` のような上限の無いサブコードの修飾は意図的に除外している。
//
// 認証情報・権限・モデル不在・課金の綴りは、Anthropic SDK が 401/403/404（課金は 400）に対応付ける
// `type` の値で、いずれも上の HTTP ステータス分岐がすでに即失敗にしている。ゲートウェイがそれを既に
// 200 になったストリームに中継するとステータスが失われるので、このリストがリトライ段階を浪費せず
// 同じ判定を保つ役目を担う。ユニオンのうち一時的なメンバーは意図的に除外している: `api_error`、
// `timeout_error`、OpenAI の `server_error` は下のリクエスト ID 分岐で再試行可能のままで、
// `rate_limit_error` と `overloaded_error` はそれより前のレート制限の分岐と、その Retry-After を考慮した
// 待機で処理される。
const PERMANENT_PROVIDER_CODE_PATTERN =
  /^(?:response[_-]?data[_-]?inspection[_-]?failed|data[_-]?inspection[_-]?failed|content[_-]?filter|invalid[_-]?api[_-]?key|arrearage|insufficient[_-]?quota|model[._-]?access[_-]?denied|invalid[_-]?request[_-]?error|authentication[_-]?error|permission[_-]?error|not[_-]?found[_-]?error|billing[_-]?error|invalid[_-]?parameter(?:[_-]?error)?|context[_-]?length[_-]?exceeded|request[_-]?too[_-]?large)$/i;

function isPermanentProviderCode(providerCode?: string): boolean {
  return (
    providerCode !== undefined &&
    PERMANENT_PROVIDER_CODE_PATTERN.test(providerCode)
  );
}

interface ProviderFields {
  providerCode?: string;
  providerType?: string;
  providerMessage?: string;
  requestId?: string;
}

// 【補足】エラーオブジェクト自体のプロパティ（code / type / message / request_id 等）から
// プロバイダー由来の項目を抽出する。SDK ごとに名前の綴りが違うため複数の候補を見る。
function getProviderFields(error: unknown): ProviderFields {
  if (typeof error !== 'object' || error === null) {
    return {};
  }

  const source = error as {
    code?: unknown;
    type?: unknown;
    message?: unknown;
    request_id?: unknown;
    requestId?: unknown;
    requestID?: unknown;
  };
  const rawCode =
    typeof source.code === 'string' || typeof source.code === 'number'
      ? String(source.code)
      : undefined;
  // A numeric `code` in the HTTP status range is just the HTTP status echoed
  // back (e.g. `{ status: 429, code: 429 }`); reporting it as a provider code
  // would be redundant and misleading, so drop it — `statusCode` already
  // carries that information.
  //
  // 日本語
  // HTTP ステータスの範囲にある数値の `code` は、HTTP ステータスがそのまま繰り返されているだけ
  // （例: `{ status: 429, code: 429 }`）である。それをプロバイダーコードとして報告すると冗長で
  // 誤解を招くので捨てる — その情報は `statusCode` がすでに持っている。
  // 【補足】'ERR_' で始まる code（Node.js 内部エラーの ERR_INVALID_ARG_TYPE など）もプロバイダーコードではないので除外する。
  const isHttpStatusEcho =
    typeof source.code === 'number' && source.code >= 100 && source.code < 600;
  const providerCode =
    (error instanceof Error && rawCode?.startsWith('ERR_')) || isHttpStatusEcho
      ? undefined
      : rawCode;
  // `requestID` is the OpenAI SDK's spelling — it stamps the response's
  // `x-request-id` header onto every APIError, including the status-less ones
  // built from a mid-stream error event. That header can be present and empty,
  // and this value now decides a retry verdict, so '' counts as absent.
  //
  // 日本語
  // `requestID` は OpenAI SDK の綴り — SDK は応答の `x-request-id` ヘッダーを、ストリーム途中の
  // エラーイベントから作られるステータス無しのものも含め、すべての APIError に付ける。このヘッダーは
  // 存在しても空のことがあり、この値は今やリトライ判定を左右するので、'' は「無い」として扱う。
  const requestId = firstNonEmptyString(
    source.request_id,
    source.requestId,
    source.requestID,
  );
  // 【補足】message は、素のオブジェクトの場合か、プロバイダーコード/リクエスト ID がある Error の場合だけ
  // プロバイダーのメッセージとして扱う（普通の Error の message をプロバイダー由来と誤認しないため）。
  const providerMessage =
    typeof source.message === 'string' &&
    (!(error instanceof Error) ||
      providerCode !== undefined ||
      requestId !== undefined)
      ? source.message
      : undefined;
  // `.type` is where the OpenAI SDK puts `invalid_request_error` — for that
  // body it sets `code` to null — so permanence cannot be read off `code`
  // alone. Kept out of the classification struct: it feeds the permanence
  // guard only, and `providerCode` is compared by exact equality elsewhere.
  //
  // 日本語
  // `.type` は OpenAI SDK が `invalid_request_error` を置く場所 — その本文では `code` を null にする —
  // ので、恒久的かどうかを `code` だけから読み取ることはできない。分類結果の構造体には含めない:
  // これは恒久性の判定にだけ使い、`providerCode` は他の場所で完全一致で比較されるため。
  const providerType = firstNonEmptyString(source.type);

  return {
    ...(providerCode !== undefined ? { providerCode } : {}),
    ...(providerType !== undefined ? { providerType } : {}),
    ...(providerMessage !== undefined ? { providerMessage } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
  };
}

// 【補足】モデルのフォールバック（別モデルへの切り替え）対象となる容量系ステータス。
const FALLBACK_ELIGIBLE_STATUS_CODES = new Set([429, 503, 529]);

/**
 * Determines whether a classified error is eligible for model fallback.
 *
 * The PR scope is intentionally narrow: fallback only applies to the explicit
 * capacity statuses documented for the feature (429/503/529), after same-model
 * retries are exhausted.
 *
 * 日本語
 * 分類済みのエラーがモデルのフォールバック対象かを判定する。
 *
 * PR の範囲は意図的に狭くしている: フォールバックは、機能として文書化された明示的な容量系
 * ステータス（429/503/529）に対してだけ、同一モデルでの再試行を使い切った後に適用される。
 * 【補足】呼び出し元: packages/core/src/core/llm-chat.ts。通信障害・即失敗・不明の診断は対象外。
 */
export function isFallbackEligible(
  classification: RetryErrorClassification,
): boolean {
  return (
    classification.kind !== 'transport' &&
    classification.statusCode !== undefined &&
    FALLBACK_ELIGIBLE_STATUS_CODES.has(classification.statusCode) &&
    classification.diagnosis !== 'fail-fast' &&
    classification.diagnosis !== 'unknown'
  );
}

/**
 * The retry verdict for everything a caller does not already short-circuit on
 * an HTTP status of its own: HTTP 429/503 and provider rate-limit codes,
 * transport failures, 5xx and 529, and status-less upstream bodies the provider
 * traced with a request id.
 *
 * The rate-limit term is not the redundancy it looks like, but neither is it
 * what keeps throttling retryable: `classifyRetryError` runs the same
 * `isRateLimitError` with the same `extraRetryErrorCodes`, so a throttle this
 * term matches already classifies `'retryable'` without it — deleting the term
 * left the retry, classification and send-loop suites green apart from the one
 * case below. Its only measurable effect is on an error a branch above the
 * rate-limit one already owns: DashScope's allocated-quota exhaustion, which
 * surfaces as HTTP 429 and classifies `fail-fast`. There the term keeps this
 * verdict retryable, so `retryWithBackoff`'s persistent loop bounds the attempt
 * count with its own fail-fast check (3 attempts) rather than stopping at the
 * first. LlmChat's inline predicate short-circuits on its own `status === 429`
 * line, so none of this applies on that path.
 *
 * Both gates end here so the status-less policy is written once. Kept in this
 * module rather than in `retry.ts` because the package barrel re-exports that
 * file, and this policy is not public API.
 *
 * 日本語
 * 呼び出し元が自前の HTTP ステータス判定で先に結論を出していないすべてのエラーに対するリトライ判定:
 * HTTP 429/503 とプロバイダーのレート制限コード、通信障害、5xx と 529、そしてプロバイダーが
 * リクエスト ID で追跡したステータス無しの上流エラー本文が対象。
 *
 * レート制限の条件は見た目ほど冗長ではないが、スロットリングを再試行可能に保っているのもこれではない:
 * `classifyRetryError` は同じ `extraRetryErrorCodes` で同じ `isRateLimitError` を実行するので、この条件に
 * 一致するスロットリングは、条件が無くてもすでに `'retryable'` に分類される — 条件を削除しても、
 * リトライ・分類・送信ループのテストスイートは下の 1 ケースを除いて成功したままだった。唯一測定可能な
 * 効果は、レート制限より上の分岐がすでに担当しているエラーに対するもの: DashScope の割当クォータ枯渇で、
 * これは HTTP 429 として現れ `fail-fast` に分類される。そこではこの条件によって判定が再試行可能のまま
 * 保たれるので、`retryWithBackoff` の永続ループは最初の失敗で止まらず、自前の即失敗チェックで試行回数を
 * 制限する（3 回）。LlmChat のインラインの判定関数は自前の `status === 429` の行で先に結論を出すので、
 * その経路にはこのことは当てはまらない。
 *
 * 両方のゲートがここに行き着くので、ステータス無しエラーの方針は 1 か所に書かれる。`retry.ts` ではなく
 * このモジュールに置いているのは、パッケージのバレル（index.ts）がそのファイルを再エクスポートしており、
 * この方針は公開 API ではないため。
 * 【補足】呼び出し元: packages/core/src/utils/retry.ts の defaultShouldRetry() と、
 * packages/core/src/core/llm-chat.ts の retryWithBackoff 呼び出し時の shouldRetryOnError。
 */
export function isRetryableUpstreamError(
  error: unknown,
  extraRetryErrorCodes?: readonly number[],
): boolean {
  return (
    isRateLimitError(error, extraRetryErrorCodes) ||
    classifyRetryError(error, { extraRetryErrorCodes }).diagnosis ===
      'retryable'
  );
}

// 【補足】引数のうち最初の「空でない文字列」を返す。無ければ undefined。
function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value) {
      return value;
    }
  }
  return undefined;
}
