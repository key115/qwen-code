/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: エラー処理の共通ユーティリティ集。
// - 型ガード（isNodeError, isAbortError）でエラーの種類を判定する。
// - getErrorMessage / getErrorStatus / getErrorType で任意の throw 値から表示文字列・HTTP ステータス・
//   種別を取り出す（JS では Error 以外の値も throw できるので、unknown 型で受けて安全に扱う）。
// - FatalError 系のクラスは CLI の終了コードを持つ致命的エラー。packages/cli/src/cli.ts で捕捉され、
//   exitCode でプロセスを終了する。
// getErrorMessage はコードベース全体で広く使われ、その結果は LLM へのツール結果（llmContent）にも流れる。

// 【補足】Google の HTTP クライアント Gaxios が投げるエラーの最小限の形（toFriendlyError で使う）。
interface GaxiosError {
  response?: {
    data?: unknown;
  };
}

// 【補足】文字列化したエラーメッセージの最大長。SDK がレスポンス本文全体をメッセージに詰めた場合などに、
// 表示や LLM コンテキストが肥大化しないよう切り詰める。
const MAX_STRINGIFIED_ERROR_MESSAGE_LENGTH = 1000;

// 【補足】型ガード（戻り値型 `error is X`）: true を返した分岐では error が NodeJS.ErrnoException
// （code: 'ENOENT' などを持つ Node のシステムエラー）として扱える。Java の instanceof + キャストを 1 つにしたもの。
export function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

/**
 * Returns the `ERR_MODULE_NOT_FOUND` error in `error`'s cause chain, if any.
 * A lazily imported bundle chunk fails this way when a background update
 * replaced `dist` under the running process.
 *
 * 日本語
 * `error` の cause チェーン中に `ERR_MODULE_NOT_FOUND` エラーがあればそれを返す。
 * 実行中のプロセスの下でバックグラウンド更新が `dist` を置き換えた場合、遅延 import される
 * バンドルのチャンク（chunk）の読み込みがこの形で失敗する。
 */
export function getModuleNotFoundError(
  error: unknown,
): NodeJS.ErrnoException | undefined {
  let current = error;

  while (current instanceof Error) {
    if (
      'code' in current &&
      (current as NodeJS.ErrnoException).code === 'ERR_MODULE_NOT_FOUND'
    ) {
      return current as NodeJS.ErrnoException;
    }
    current = current.cause;
  }

  return undefined;
}

/**
 * Turns a missing lazily loaded chunk into an instruction to restart, keeping
 * the original error as `cause`. Any other error is returned unchanged.
 *
 * @param feature what the chunk provides, completing "to use …". （そのチャンクが提供する機能。"to use …" の … に入る語句。）
 *
 * 日本語
 * 遅延読み込みのチャンクが見つからないエラーを、再起動を促すエラーに変換する（元のエラーは
 * `cause` として保持）。それ以外のエラーはそのまま返す。
 * 【補足】呼び出し元: packages/core/src/core/contentGenerator.ts（プロバイダー SDK の動的 import 失敗時）、
 * packages/core/src/tools/mcp-client.ts。
 */
export function wrapLazyModuleLoadError(
  error: unknown,
  feature: string,
): unknown {
  const moduleNotFoundError = getModuleNotFoundError(error);
  if (!moduleNotFoundError) {
    return error;
  }

  return new Error(
    `Qwen Code was updated in the background and needs to be restarted.\n` +
      `Please exit and restart Qwen Code to use ${feature}.`,
    { cause: moduleNotFoundError },
  );
}

/**
 * Check if the error is an abort error (user cancellation). Handles
 * DOMException-style AbortError, Node.js abort errors, and the provider SDKs'
 * `APIUserAbortError` (matched by class name).
 *
 * 日本語
 * エラーが中断エラー（ユーザーによるキャンセル）かどうかを判定する。DOMException 形式の
 * AbortError、Node.js の中断エラー、プロバイダー SDK の `APIUserAbortError`（クラス名で照合）に対応する。
 * 【補足】AbortController.abort() で中断された処理が投げるエラーを、通常の API エラーと区別して
 * 「ユーザーがキャンセルした」扱いにするために使う。
 */
export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }

  // Check for AbortError by name (standard DOMException and custom AbortError)
  // 名前で AbortError を判定する（標準の DOMException と独自の AbortError）
  if (error instanceof Error && error.name === 'AbortError') {
    return true;
  }

  // Check for Node.js abort error code
  // Node.js の中断エラーコードを判定する
  if (isNodeError(error) && error.code === 'ABORT_ERR') {
    return true;
  }

  // A user cancel on a provider SDK path surfaces as `APIUserAbortError`. That
  // class does not set `.name` (it stays 'Error') and carries no ABORT_ERR
  // code, so the checks above miss it — leaving user cancels logged as
  // api_errors and classified 'unknown' rather than 'abort'. Both SDKs this
  // package depends on (`openai`, `@anthropic-ai/sdk`) are Stainless-generated
  // and share this class name, so one check covers both. Match on the class
  // name — as `getErrorType` below already does for SDK errors — so this
  // provider-agnostic util needs no SDK import. The CLI bundle preserves class
  // names (esbuild `keepNames: true` in esbuild.config.js); other bundles that
  // minify without keepNames (e.g. vscode-ide-companion) do not, but they don't
  // drive provider SDK requests, so the match holds where it runs.
  //
  // 日本語
  // プロバイダー SDK 経路でのユーザーキャンセルは `APIUserAbortError` として現れる。このクラスは
  // `.name` を設定せず（'Error' のまま）、ABORT_ERR コードも持たないため、上の判定では検出できない。
  // その結果ユーザーのキャンセルが api_error として記録され、'abort' ではなく 'unknown' に分類されていた。
  // このパッケージが依存する 2 つの SDK（`openai`, `@anthropic-ai/sdk`）はどちらも Stainless による
  // 自動生成で同じクラス名を共有しているので、1 つの判定で両方に対応できる。下の `getErrorType` が
  // SDK エラーに対してすでにそうしているように、クラス名で照合することで、このプロバイダー非依存の
  // ユーティリティは SDK を import せずに済む。CLI のバンドルはクラス名を保持する
  // （esbuild.config.js の esbuild `keepNames: true`）。keepNames なしで圧縮（minify）する他のバンドル
  // （例: vscode-ide-companion）ではクラス名が失われるが、そこではプロバイダー SDK のリクエストを
  // 行わないので、実際に動く場所ではこの照合が成り立つ。
  if (
    error instanceof Error &&
    error.constructor?.name === 'APIUserAbortError'
  ) {
    return true;
  }

  return false;
}

/**
 * Best-effort one-line description of an error's `cause`, used to surface the
 * underlying syscall behind opaque wrappers like undici's `TypeError: fetch
 * failed` (whose own message carries nothing). Returns `undefined` when there
 * is no useful detail.
 *
 * Handles three shapes:
 *   - `AggregateError` (undici retries multiple addresses, e.g. IPv6 `::1` then
 *     IPv4 `127.0.0.1`): its own `message` is empty, so unwrap `.errors[]`.
 *   - a plain `Error` with a Node `code` (e.g. `ECONNREFUSED`) but possibly an
 *     empty message — prefer `code`, combine with message when both add signal.
 *   - nested `.cause` chains: walk through opaque wrappers to the deepest code.
 *   - any other value — stringify.
 *
 * 日本語
 * エラーの `cause` をベストエフォートで 1 行に説明する。undici の `TypeError: fetch failed`
 * （それ自体のメッセージには何の情報もない）のような不透明なラッパーの裏にある、実際のシステムコール
 * の失敗を表に出すために使う。有用な詳細がなければ `undefined` を返す。
 *
 * 次の 3 つの形を扱う:
 *   - `AggregateError`（undici は複数のアドレスを順に試す。例: IPv6 `::1` の次に IPv4 `127.0.0.1`）:
 *     自身の `message` は空なので `.errors[]` を展開する。
 *   - Node の `code`（例: `ECONNREFUSED`）を持つがメッセージは空かもしれない通常の `Error` —
 *     `code` を優先し、両方が有用な情報を持つときは組み合わせる。
 *   - 入れ子の `.cause` チェーン: 不透明なラッパーを通り抜けて最も深いコードまでたどる。
 *   - その他の値 — 文字列化する。
 * 【注意: 実装との差異】「3 つの形」と書かれているが、列挙されている項目は 4 つある。
 *
 * 【補足】まず describeCodedCause で「code を持つ最も深いエラー」を探し、見つからなければ
 * describeCauseFallback（AggregateError の展開または単一エラーの説明）に頼る。
 */
function describeErrorCause(cause: unknown): string | undefined {
  if (cause == null) return undefined;
  return (
    describeCodedCause(cause, 0, new Set<object>()) ??
    describeCauseFallback(cause)
  );
}

// 【補足】code が見つからなかった場合の説明。AggregateError なら内部エラーそれぞれを説明し、
// 重複を Set で除いて "; " で連結する。それ以外は単一エラーとして説明する。
function describeCauseFallback(cause: unknown): string | undefined {
  if (cause instanceof AggregateError && Array.isArray(cause.errors)) {
    const inner = cause.errors
      .map((error) => describeSingleError(error))
      .filter((detail): detail is string => Boolean(detail));
    if (inner.length > 0) {
      return [...new Set(inner)].join('; ');
    }
  }
  return describeSingleError(cause);
}

// 【補足】cause チェーンを再帰的にたどり、文字列の `code`（ECONNREFUSED など）を持つ最も深いエラーの
// 説明を返す。深さ 8 の上限と visited（訪問済み集合）で、循環参照や過度に深いチェーンでも必ず終了する。
// 1. AggregateError なら各内部エラーを再帰的に調べ、見つかったものを連結して返す。
// 2. さらに深い cause に code があればそちらを優先する。
// 3. 自身が code を持てば自身を説明し、なければ undefined。
function describeCodedCause(
  cause: unknown,
  depth: number,
  visited: Set<object>,
): string | undefined {
  if (
    cause == null ||
    depth >= 8 ||
    typeof cause !== 'object' ||
    visited.has(cause)
  ) {
    return undefined;
  }

  visited.add(cause);

  if (cause instanceof AggregateError && Array.isArray(cause.errors)) {
    const inner = cause.errors
      .map((error) => describeCodedCause(error, depth + 1, visited))
      .filter((detail): detail is string => Boolean(detail));
    if (inner.length > 0) {
      return [...new Set(inner)].join('; ');
    }
  }

  const nested = describeCodedCause(
    (cause as { cause?: unknown }).cause,
    depth + 1,
    visited,
  );
  if (nested) {
    return nested;
  }

  const code = (cause as { code?: unknown }).code;
  return typeof code === 'string' && code
    ? describeSingleError(cause)
    : undefined;
}

// 【補足】1 つのエラー値を "CODE: message" 形式の 1 行にする（メッセージがすでにコードを含むなら
// メッセージのみ）。Error、プレーンオブジェクト、その他（String() で文字列化。"[object Object]" は無意味なので除外）に対応。
function describeSingleError(err: unknown): string | undefined {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    const codeStr = typeof code === 'string' ? code : undefined;
    const msg = err.message?.trim();
    if (msg && codeStr && !msg.includes(codeStr)) {
      return `${codeStr}: ${msg}`;
    }
    return msg || codeStr || (err.name !== 'Error' ? err.name : undefined);
  }
  if (err && typeof err === 'object' && !Array.isArray(err)) {
    const rec = err as Record<string, unknown>;
    const code = rec['code'];
    const codeStr =
      typeof code === 'string' && code
        ? code
        : typeof code === 'number'
          ? String(code)
          : undefined;
    const message = rec['message'];
    const msg =
      typeof message === 'string' && message.trim()
        ? message.trim()
        : undefined;
    if (msg && codeStr && !msg.includes(codeStr)) {
      return `${codeStr}: ${msg}`;
    }
    return msg || codeStr;
  }
  const str = String(err);
  return str && str !== '[object Object]' ? str : undefined;
}

function truncateStringifiedErrorMessage(message: string): string {
  if (message.length <= MAX_STRINGIFIED_ERROR_MESSAGE_LENGTH) {
    return message;
  }
  return `${message.slice(0, MAX_STRINGIFIED_ERROR_MESSAGE_LENGTH - 3)}...`;
}

// 【補足】任意の throw 値から表示用のメッセージを取り出す、最も広く使われる関数。
// 1. Error: message に cause の説明を "(cause: ...)" として付け、上限長で切り詰める。
// 2. message を持つオブジェクト: 同様に cause を付ける。message がなければ JSON.stringify
//    （循環参照などで失敗したら describeSingleError）。
// 3. それ以外: String() で文字列化（toString が例外を投げる値にも備えて try/catch）。
export function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    const detail = describeErrorCause(error.cause);
    if (detail && detail !== error.message) {
      return truncateStringifiedErrorMessage(
        `${error.message} (cause: ${detail})`,
      );
    }
    // Capped like every other branch. Returning `error.message` raw made the
    // limit depend on details of the error that have nothing to do with how
    // long it is: the same string was capped as `{ message }` or once a
    // distinct `cause` was attached, and uncapped only for a bare `Error`.
    // That is the shape a provider SDK throws when it packs a whole response
    // body into the message, and the result flows straight into `llmContent`.
    //
    // 日本語
    // 他のすべての分岐と同様に上限を適用する。`error.message` をそのまま返していた頃は、
    // 上限が掛かるかどうかが長さと無関係なエラーの細部に左右されていた。同じ文字列でも
    // `{ message }` の形や、別の `cause` が付いた場合は切り詰められ、素の `Error` のときだけ
    // 切り詰められなかった。しかしそれこそ、プロバイダー SDK がレスポンス本文全体をメッセージに
    // 詰めて投げるときの形であり、その結果は `llmContent` にそのまま流れ込む。
    return truncateStringifiedErrorMessage(error.message);
  }
  if (error !== null && typeof error === 'object' && !Array.isArray(error)) {
    const { message, cause } = error as {
      message?: unknown;
      cause?: unknown;
    };
    if (typeof message === 'string' && message.trim()) {
      const detail = describeErrorCause(cause);
      const result =
        detail && detail !== message
          ? `${message} (cause: ${detail})`
          : message;
      return truncateStringifiedErrorMessage(result);
    }
    try {
      const serialized = JSON.stringify(error);
      return serialized
        ? truncateStringifiedErrorMessage(serialized)
        : String(error);
    } catch {
      const detail = describeSingleError(error);
      return detail ? truncateStringifiedErrorMessage(detail) : String(error);
    }
  }
  try {
    return String(error);
  } catch {
    return 'Failed to get error details';
  }
}

/**
 * Extracts the HTTP status code from an error object.
 *
 * Checks the following properties in order of priority:
 * 1. `error.status` - OpenAI, Anthropic, Gemini SDK errors
 * 2. `error.statusCode` - Some HTTP client libraries
 * 3. `error.response.status` - Axios-style errors
 * 4. `error.error.code` - Nested error objects
 * 5. `HTTP_STATUS/NNN` pattern in `error.message` - SSE-embedded streaming
 *    errors where the SDK never sees a real HTTP status because the stream
 *    opened with 200 OK and the provider signaled the error mid-stream.
 *    DashScope uses `:HTTP_STATUS/429` as an SSE comment on throttling.
 *
 * @returns The HTTP status code (100-599), or undefined if not found. （HTTP ステータスコード（100-599）。見つからなければ undefined。）
 *
 * 日本語
 * エラーオブジェクトから HTTP ステータスコードを取り出す。
 *
 * 次のプロパティを優先順に確認する:
 * 1. `error.status` - OpenAI、Anthropic、Gemini の SDK エラー
 * 2. `error.statusCode` - 一部の HTTP クライアントライブラリ
 * 3. `error.response.status` - Axios 形式のエラー
 * 4. `error.error.code` - 入れ子のエラーオブジェクト
 * 5. `error.message` 内の `HTTP_STATUS/NNN` パターン - SSE に埋め込まれたストリーミングエラー。
 *    ストリームが 200 OK で開始し、プロバイダーがストリームの途中でエラーを通知したため、
 *    SDK が本当の HTTP ステータスを受け取れないケース。DashScope はスロットリング時に
 *    `:HTTP_STATUS/429` を SSE のコメントとして送る。
 *
 * 【補足】リトライ判定（429 / 5xx の識別）などで使われる【推測】。
 */
export function getErrorStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }

  const err = error as {
    status?: unknown;
    statusCode?: unknown;
    response?: { status?: unknown };
    error?: { code?: unknown };
    message?: unknown;
  };

  const value =
    err.status ?? err.statusCode ?? err.response?.status ?? err.error?.code;

  if (typeof value === 'number' && value >= 100 && value <= 599) {
    return value;
  }

  if (typeof err.message === 'string') {
    const match = err.message.match(/HTTP_STATUS\/(\d{3})\b/);
    if (match) {
      const parsed = Number(match[1]);
      if (parsed >= 100 && parsed <= 599) {
        return parsed;
      }
    }
  }

  return undefined;
}

/**
 * Extracts a descriptive error type string from an error object.
 *
 * Uses the error's constructor name (e.g. "APIConnectionError",
 * "APIConnectionTimeoutError") which is more specific than the generic
 * `.type` field. Falls back to `.type` for SDK errors that set it,
 * then to `error.name`, then "unknown".
 *
 * For network errors, appends the cause code (e.g. "ECONNREFUSED")
 * when available.
 *
 * @returns A string identifying the error type. （エラー種別を識別する文字列。）
 *
 * 日本語
 * エラーオブジェクトから説明的なエラー種別の文字列を取り出す。
 *
 * エラーのコンストラクタ名（例: "APIConnectionError", "APIConnectionTimeoutError"）を使う。
 * これは汎用的な `.type` フィールドより具体的である。それがなければ `.type` を設定する SDK エラーでは
 * `.type`、次に `error.name`、最後に "unknown" にフォールバックする。
 *
 * ネットワークエラーでは、取得できれば cause のコード（例: "ECONNREFUSED"）を末尾に付ける
 * （例: "APIConnectionError:ECONNREFUSED"）。
 * 【補足】テレメトリーやログでのエラー分類に使われる（packages/core/src/core/loggingContentGenerator/
 * loggingContentGenerator.ts、packages/core/src/telemetry/session-tracing.ts、packages/cli/src/nonInteractiveCli.ts など）。
 */
export function getErrorType(error: unknown): string {
  if (typeof error !== 'object' || error === null) {
    return 'unknown';
  }

  // Prefer the constructor name — SDK subclasses like APIConnectionError,
  // RateLimitError etc. have meaningful names.
  // コンストラクタ名を優先する。APIConnectionError や RateLimitError などの SDK のサブクラスは意味のある名前を持つ。
  const constructorName =
    error instanceof Error && error.constructor.name !== 'Error'
      ? error.constructor.name
      : undefined;

  // .type is set by OpenAI SDK (e.g. "invalid_request_error")
  // .type は OpenAI SDK が設定する（例: "invalid_request_error"）
  const sdkType = (error as { type?: string }).type;

  const baseType =
    constructorName ??
    sdkType ??
    (error instanceof Error ? error.name : 'unknown');

  // For network errors, append the cause code (e.g. ECONNREFUSED, ETIMEDOUT)
  // ネットワークエラーの場合、cause のコード（例: ECONNREFUSED, ETIMEDOUT）を末尾に付ける
  const cause = error instanceof Error ? error.cause : undefined;
  const causeCode =
    cause && typeof cause === 'object' && 'code' in cause
      ? (cause as { code?: string }).code
      : undefined;

  return causeCode ? `${baseType}:${causeCode}` : baseType;
}

// 【補足】CLI を特定の終了コードで終了させる致命的エラーの基底クラス。
// `readonly exitCode: number` はコンストラクタ引数に修飾子を付けた「パラメータプロパティ」で、
// 同名の readonly フィールドの宣言と代入を兼ねる（Java の final フィールド + コンストラクタ代入に相当）。
// packages/cli/src/cli.ts で instanceof FatalError として捕捉され、メッセージ表示後に exitCode で終了する。
// 以下のサブクラスは終了コードの値で失敗の種類を区別する（41: 認証、42: 入力、44: サンドボックス、
// 52: 設定、53: ターン数上限、54: ツール実行、55: 予算超過、130: キャンセル）。
export class FatalError extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
  ) {
    super(message);
  }
}

export class FatalAuthenticationError extends FatalError {
  constructor(message: string) {
    super(message, 41);
  }
}
export class FatalInputError extends FatalError {
  constructor(message: string) {
    super(message, 42);
  }
}
export class FatalSandboxError extends FatalError {
  constructor(message: string) {
    super(message, 44);
  }
}
export class FatalConfigError extends FatalError {
  constructor(message: string) {
    super(message, 52);
  }
}
export class FatalTurnLimitedError extends FatalError {
  constructor(message: string) {
    super(message, 53);
  }
}
export class FatalToolExecutionError extends FatalError {
  constructor(message: string) {
    super(message, 54);
  }
}
/**
 * Raised when a headless / unattended run exceeds a configured budget
 * (`--max-wall-time`, `--max-tool-calls`). Distinct exit code from
 * `FatalTurnLimitedError` (53) so CI scripts can branch on
 * "run exhausted its budget" vs. "run hit the turn cap." See issue
 * QwenLM/qwen-code#4103.
 *
 * 日本語
 * ヘッドレス／無人実行が設定された予算（`--max-wall-time`, `--max-tool-calls`）を超えたときに投げる。
 * `FatalTurnLimitedError`（53）とは異なる終了コードにしているので、CI スクリプトは
 * 「実行が予算を使い切った」と「実行がターン数上限に達した」を分岐できる。
 * issue QwenLM/qwen-code#4103 を参照。
 */
export class FatalBudgetExceededError extends FatalError {
  constructor(message: string) {
    super(message, 55);
  }
}
export class FatalCancellationError extends FatalError {
  constructor(message: string) {
    super(message, 130); // Standard exit code for SIGINT （SIGINT（Ctrl+C）の標準的な終了コード）
  }
}

// 【補足】HTTP ステータスを `status` フィールドに持つエラー。getErrorStatus() で status として読める。
// toFriendlyError が Gaxios のレスポンスからこれらに変換する。
export class ForbiddenError extends Error {
  readonly status = 403;
}
export class UnauthorizedError extends Error {
  readonly status = 401;
}
export class BadRequestError extends Error {
  readonly status = 400;
}

interface ResponseData {
  error?: {
    code?: number;
    message?: string;
  };
}

// 【補足】Gaxios 形式のエラー（response を持つ）のレスポンス本文に { error: { code, message } } があれば、
// code 400/401/403 をそれぞれ BadRequestError / UnauthorizedError / ForbiddenError に変換する。
// それ以外の値はそのまま返す。主に Google 系 API の呼び出しで使われていた名残【推測】。
export function toFriendlyError(error: unknown): unknown {
  if (error && typeof error === 'object' && 'response' in error) {
    const gaxiosError = error as GaxiosError;
    const data = parseResponseData(gaxiosError);
    if (data.error && data.error.message && data.error.code) {
      switch (data.error.code) {
        case 400:
          return new BadRequestError(data.error.message);
        case 401:
          return new UnauthorizedError(data.error.message);
        case 403:
          // It's import to pass the message here since it might
          // explain the cause like "the cloud project you're
          // using doesn't have code assist enabled".
          // ここでメッセージを渡すことが重要（原文の "import" は "important" の誤記）。メッセージが
          // 「使用中のクラウドプロジェクトで Code Assist が有効になっていない」のように原因を説明している場合があるため。
          return new ForbiddenError(data.error.message);
        default:
      }
    }
  }
  return error;
}

function parseResponseData(error: GaxiosError): ResponseData {
  // Inexplicably, Gaxios sometimes doesn't JSONify the response data.
  // なぜか Gaxios はレスポンスデータを JSON 化しないことがある（そのため文字列なら自前で JSON.parse する）。
  if (typeof error.response?.data === 'string') {
    return JSON.parse(error.response?.data) as ResponseData;
  }
  return error.response?.data as ResponseData;
}
