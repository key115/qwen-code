/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OpenTelemetry（OTel）トレーサーの薄いラッパー。
// 任意の非同期処理をスパン（span: 処理区間の計測単位）で囲む withSpan()、手動制御用の
// startSpanWithContext()、OTel 側の例外を呼び出し元へ漏らさない safeSetStatus() などを提供する。
// 主な利用箇所: packages/core/src/core/coreToolScheduler.ts（safeSetStatus）、
// packages/core/src/core/loggingContentGenerator/loggingContentGenerator.ts（API 呼び出しスパンのステータス文言）、
// packages/core/src/telemetry/sdk.ts（createSessionRootContext）、
// packages/core/src/telemetry/daemon-tracing.ts（shouldForceSampled）。
// 【注意】acp-bridge の telemetry.withSpan は daemon-tracing.ts の withDaemonBridgeSpan であり、
// 本ファイルの withSpan とは別物。本ファイルの withSpan/startSpanWithContext は現時点で
// 本番コードからの import は見当たらない（テスト tracer.test.ts で使用）。
// OTel SDK が未初期化ならトレーサーは noop（何もしない実装）になるので、呼び出し側は常に安全に使える。
import {
  trace,
  context,
  ROOT_CONTEXT,
  type Span,
  type Context,
  SpanStatusCode,
  TraceFlags,
} from '@opentelemetry/api';
import { SERVICE_NAME } from './constants.js';
import { deriveTraceId, randomSpanId } from './trace-id-utils.js';
import { createDebugLogger } from '../utils/debugLogger.js';

const tracer = trace.getTracer(SERVICE_NAME);
const debugLogger = createDebugLogger('OTEL_TRACER');
// 【補足】OTel 操作失敗の警告ログを出す最小間隔（30 秒）。連続失敗でログが溢れないようにする。
const TELEMETRY_WARNING_INTERVAL_MS = 30_000;
// 【補足】スパンの ERROR ステータスに付ける固定メッセージ。生の例外文言（機密を含みうる）を
// OTel バックエンドへ送らないため、汎用文言だけを使う。
export const API_CALL_FAILED_SPAN_STATUS_MESSAGE = 'API call failed';
export const API_CALL_ABORTED_SPAN_STATUS_MESSAGE = 'API call aborted';
const OPERATION_FAILED_SPAN_STATUS_MESSAGE = 'Operation failed';
// 【補足】レート制限付き警告のための状態（モジュールスコープのグローバル変数）。
let lastTelemetryWarningMs: number | undefined;
let suppressedTelemetryWarnings = 0;

// 【補足】OTel 操作の失敗をデバッグログへ警告する。30 秒以内の再発は件数だけ数えて抑止し、
// 次に出力するときに「suppressed N similar warning(s)」として抑止件数を添える。
function warnTelemetryOperationFailed(operation: string, error: unknown): void {
  const now = Date.now();
  if (
    lastTelemetryWarningMs !== undefined &&
    now - lastTelemetryWarningMs < TELEMETRY_WARNING_INTERVAL_MS
  ) {
    suppressedTelemetryWarnings += 1;
    return;
  }

  const suppressedSuffix =
    suppressedTelemetryWarnings > 0
      ? `; suppressed ${suppressedTelemetryWarnings} similar warning(s)`
      : '';
  suppressedTelemetryWarnings = 0;
  lastTelemetryWarningMs = now;

  try {
    debugLogger.warn(
      `OTel span ${operation} failed: ${error instanceof Error ? error.message : String(error)}${suppressedSuffix}`,
    );
  } catch {
    // Diagnostics must not mask caller behavior.
    // 診断処理（ログ出力）の失敗が呼び出し元の動作を覆い隠してはならない。
  }
}

// 【補足】span.setStatus を例外安全に呼ぶ。`Parameters<Span['setStatus']>[0]` は
// 「setStatus メソッドの第 1 引数の型」を取り出すユーティリティ型（Java には無い型レベル演算）。
export function safeSetStatus(
  span: Span,
  status: Parameters<Span['setStatus']>[0],
): void {
  try {
    span.setStatus(status);
  } catch (error) {
    warnTelemetryOperationFailed('setStatus', error);
    // OTel errors must not mask caller behavior.
    // OTel のエラーが呼び出し元の動作を覆い隠してはならない。
  }
}

function safeEndSpan(span: Span): void {
  try {
    span.end();
  } catch (error) {
    warnTelemetryOperationFailed('end', error);
    // OTel errors must not mask caller behavior.
    // OTel のエラーが呼び出し元の動作を覆い隠してはならない。
  }
}

// SYNC: keep parent-resolution logic in step with resolveParentContext()
// in telemetry/session-tracing.ts.
// 同期維持: 親コンテキストの解決ロジックは telemetry/session-tracing.ts の
// resolveParentContext() と揃えておくこと。
// 【補足】現在アクティブな OTel コンテキスト（AsyncLocalStorage で非同期処理をまたいで伝播）を親にする。
// アクティブなスパンが無ければ、新しいスパンはトレースのルートになる。
function getParentContext(): Context {
  return context.active();
}

/**
 * Wraps a Span to track whether setStatus has been called by the callback.
 * This prevents withSpan from overwriting an ERROR status that the caller
 * has already set on handled-failure paths (e.g. tool hook denial).
 *
 * 日本語
 * コールバックが setStatus を呼んだかどうかを追跡するために Span をラップする。
 * 呼び出し側が「処理済みの失敗」経路（例: ツールフックによる拒否）で既に設定した ERROR ステータスを
 * withSpan が上書きしてしまうのを防ぐ。
 * 【補足】JavaScript の Proxy（Java の動的プロキシ java.lang.reflect.Proxy に相当）で get を横取りし、
 * setStatus だけ差し替える。他のメソッドは元の span に this を束縛（bind）して返す。
 */
function wrapSpanWithStatusTracking(span: Span): {
  wrappedSpan: Span;
  wasStatusSet: () => boolean;
} {
  let statusSet = false;
  const wrappedSpan = new Proxy(span, {
    get(target, prop, receiver) {
      if (prop === 'setStatus') {
        return (status: Parameters<Span['setStatus']>[0]) => {
          statusSet = true;
          safeSetStatus(target, status);
          return target;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as Span;
  return { wrappedSpan, wasStatusSet: () => statusSet };
}

/**
 * Options for {@link withSpan}.
 *
 * 日本語
 * {@link withSpan} のオプション。
 */
export interface WithSpanOptions {
  /**
   * When true (default), withSpan automatically sets OK status if the
   * callback resolves without having set a status. When false, the caller
   * is responsible for setting a terminal status in every code path.
   * Use false when the callback handles multiple outcomes (success, error,
   * cancellation) and each path sets its own status.
   *
   * 日本語
   * true（既定）の場合、コールバックがステータスを設定せずに正常完了すると withSpan が自動で OK を設定する。
   * false の場合、すべてのコード経路で終端ステータスを設定する責任は呼び出し側にある。
   * コールバックが複数の結末（成功・エラー・キャンセル）を扱い、各経路が自分でステータスを設定する
   * 場合に false を使う。
   */
  autoOkOnSuccess?: boolean;
}

/**
 * Run an async function within a new OTel span.
 * When no parent span is active, the span becomes a trace root with a
 * fresh SDK-generated traceId. When the OTel SDK is not initialized,
 * the tracer is a noop.
 *
 * If the callback sets a status explicitly (e.g. ERROR on a handled failure),
 * withSpan will not overwrite it. Only when no status has been set and the
 * callback resolves without throwing will the span be marked OK (unless
 * autoOkOnSuccess is false). If the callback throws before setting status,
 * the span is marked ERROR with a generic message so raw exception text is
 * not exported to OTel backends.
 *
 * 日本語
 * 非同期関数を新しい OTel スパンの中で実行する。
 * 親スパンがアクティブでない場合、そのスパンは SDK が新規生成した traceId を持つトレースのルートになる。
 * OTel SDK が初期化されていない場合、トレーサーは noop（何もしない）。
 *
 * コールバックが明示的にステータスを設定した場合（例: 処理済みの失敗で ERROR）、withSpan はそれを上書きしない。
 * ステータス未設定かつコールバックが例外なく完了したときだけ、スパンを OK にする（autoOkOnSuccess が
 * false の場合を除く）。ステータス設定前にコールバックが例外を投げた場合は、生の例外文言が OTel バックエンドへ
 * エクスポートされないよう、汎用メッセージ付きの ERROR にする。
 *
 * 【補足】処理の流れ:
 *   1. startActiveSpan でスパンを開始し、そのスパンをアクティブにした状態で fn を実行
 *      （fn 内で作られる子スパンは自動的にこのスパンの子になる）。
 *   2. 成功時: 必要なら OK を設定して結果を返す。
 *   3. 失敗時: 未設定なら ERROR を設定し、例外はそのまま再スロー（握りつぶさない）。
 *   4. finally で必ず span.end()（終わらないスパンはエクスポートされない）。
 * <T> はジェネリクスで、fn の戻り値型がそのまま withSpan の戻り値型になる。
 */
export async function withSpan<T>(
  name: string,
  attributes: Record<string, string | number | boolean>,
  fn: (span: Span) => Promise<T>,
  options?: WithSpanOptions,
): Promise<T> {
  const autoOkOnSuccess = options?.autoOkOnSuccess ?? true;
  const parentCtx = getParentContext();
  return tracer.startActiveSpan(
    name,
    { attributes },
    parentCtx,
    async (span) => {
      const { wrappedSpan, wasStatusSet } = wrapSpanWithStatusTracking(span);
      try {
        const result = await fn(wrappedSpan);
        if (autoOkOnSuccess && !wasStatusSet()) {
          safeSetStatus(span, { code: SpanStatusCode.OK });
        }
        return result;
      } catch (error) {
        if (!wasStatusSet()) {
          safeSetStatus(span, {
            code: SpanStatusCode.ERROR,
            message: OPERATION_FAILED_SPAN_STATUS_MESSAGE,
          });
        }
        throw error;
      } finally {
        safeEndSpan(span);
      }
    },
  );
}

/**
 * Start a span manually, returning the span and a function to run code
 * within that span's context.
 *
 * Unlike withSpan, this helper does not automatically set a terminal status
 * or end the span. Callers must set the final status themselves and call
 * span.end() from a finally block. Use runInContext around any eager work
 * that should be parented to this span, and around async-generator iteration
 * when the span must remain active while the consumer pulls values.
 *
 * Example:
 *
 *   const { span, runInContext } = startSpanWithContext('stream', attrs);
 *   try {
 *     return await runInContext(() => doWork());
 *   } catch (error) {
 *     span.setStatus({ code: SpanStatusCode.ERROR, message: 'failed' });
 *     throw error;
 *   } finally {
 *     span.end();
 *   }
 *
 * For a returned stream, put the try/catch/finally in the returned generator
 * wrapper so the span ends when iteration completes, not when the stream is
 * created.
 *
 * 日本語
 * スパンを手動で開始し、そのスパンと「そのスパンのコンテキスト内でコードを実行する関数」を返す。
 *
 * withSpan と違い、このヘルパーは終端ステータスの自動設定もスパンの終了も行わない。
 * 呼び出し側が自分で最終ステータスを設定し、finally ブロックから span.end() を呼ぶ必要がある。
 * このスパンを親にしたい即時処理や、利用側が値を引き出す間スパンをアクティブに保つ必要がある
 * 非同期ジェネレーター（async generator）の反復処理は runInContext で囲むこと。
 *
 * 例: 上記コード参照。
 *
 * 返すのがストリームの場合は、try/catch/finally を返却するジェネレーターのラッパー内に置くこと。
 * そうすればストリーム生成時ではなく反復完了時にスパンが終了する。
 * 【補足】LLM のストリーミング応答のように「関数が返った後も処理が続く」ケース向け。
 */
export function startSpanWithContext(
  name: string,
  attributes: Record<string, string | number | boolean>,
): {
  span: Span;
  runInContext: <T>(fn: () => T) => T;
} {
  const parentCtx = getParentContext();
  const span = tracer.startSpan(name, { attributes }, parentCtx);
  // 【補足】親コンテキストに新スパンを載せた新しいコンテキストを作る（OTel のコンテキストは不変オブジェクト）。
  // runInContext は context.with でこのコンテキストを一時的にアクティブにして fn を実行する。
  const spanCtx = trace.setSpan(parentCtx, span);
  return {
    span,
    runInContext: <T>(fn: () => T) => context.with(spanCtx, fn),
  };
}

/**
 * Determine whether the synthetic session root should force the SAMPLED flag.
 *
 * This function reads `OTEL_TRACES_SAMPLER` to infer the sampler type.
 * If a sampler is configured programmatically (e.g. via NodeSDK constructor)
 * without setting the env var, this heuristic will not detect it.
 *
 * parentbased_* samplers delegate to localParentNotSampled (default AlwaysOff)
 * when the parent carries TraceFlags.NONE. Since our synthetic root is the
 * parent of all session spans, it MUST carry SAMPLED for most parentbased_*
 * samplers — otherwise zero traces are exported.
 *
 * Note: `parentbased_traceidratio` users expect probabilistic sampling, but
 * because our synthetic root is always present with SAMPLED, the ratio sampler
 * (only consulted for parentless root spans) is never invoked — they
 * effectively get 100% sampling. This is intentional: the alternative
 * (TraceFlags.NONE) would produce zero traces.
 *
 * Exception: `parentbased_always_off` explicitly wants no sampling. Forcing
 * SAMPLED would cause ParentBasedSampler to delegate to localParentSampled
 * (default AlwaysOn), sampling everything — the opposite of the user's intent.
 *
 * For non-parentbased samplers (e.g. `traceidratio`, `always_off`), each span
 * is evaluated independently regardless of parent flags, so we use NONE to
 * let the sampler decide. `always_on` is the exception — it ignores parent
 * flags, so SAMPLED is harmless and keeps the decision matrix explicit.
 *
 * 日本語
 * 合成（synthetic）セッションルートに SAMPLED フラグを強制すべきかどうかを判定する。
 *
 * この関数は `OTEL_TRACES_SAMPLER` 環境変数を読んでサンプラー（sampler）の種類を推測する。
 * 環境変数を設定せずにプログラム上（例: NodeSDK のコンストラクタ）でサンプラーを構成した場合、
 * このヒューリスティックでは検出できない。
 *
 * parentbased_* 系サンプラーは、親が TraceFlags.NONE を持つとき localParentNotSampled
 * （既定は AlwaysOff）に判定を委ねる。合成ルートはセッションの全スパンの親になるため、ほとんどの
 * parentbased_* サンプラーではルートが SAMPLED を持たなければならない。さもないとトレースが 1 件も
 * エクスポートされない。
 *
 * 注意: `parentbased_traceidratio` の利用者は確率的サンプリングを期待するが、合成ルートが常に
 * SAMPLED で存在するため、比率サンプラー（親を持たないルートスパンにのみ使われる）は呼ばれず、
 * 実質 100% サンプリングになる。これは意図的な挙動である。代替案（TraceFlags.NONE）ではトレースが
 * ゼロになってしまうため。
 *
 * 例外: `parentbased_always_off` は明示的にサンプリングしないことを望んでいる。SAMPLED を強制すると
 * ParentBasedSampler が localParentSampled（既定は AlwaysOn）に委ねて全件サンプリングしてしまい、
 * 利用者の意図と正反対になる。
 *
 * parentbased でないサンプラー（例: `traceidratio`、`always_off`）では、各スパンは親のフラグと無関係に
 * 個別評価されるため、NONE にしてサンプラーに判断を任せる。`always_on` は例外で、親フラグを無視する
 * ため SAMPLED でも害はなく、判定表を明示的に保てる。
 *
 * 【補足】判定まとめ: 未設定 / parentbased_*（always_off 以外）→ true、parentbased_always_off → false、
 * always_on → true、それ以外（traceidratio, always_off 等）→ false。
 * 呼び出し元: 本ファイルの createSessionRootContext()、packages/core/src/telemetry/daemon-tracing.ts。
 */
export function shouldForceSampled(): boolean {
  const sampler =
    process.env['OTEL_TRACES_SAMPLER']?.trim().toLowerCase() ?? '';
  if (!sampler || sampler.startsWith('parentbased_')) {
    if (sampler.includes('always_off')) return false;
    return true;
  }
  return sampler === 'always_on';
}

/**
 * @deprecated No longer used for span parenting — each interaction is now a
 * trace root with its own traceId. Retained for backward compatibility
 * and existing tests.
 *
 * 日本語
 * （非推奨: 上の @deprecated タグの訳）スパンの親子付けにはもう使われていない。現在は各インタラクションが独自の traceId を持つ
 * トレースルートになる。後方互換性と既存テストのために残している。
 *
 * 【補足】セッション ID から決定的な traceId（deriveTraceId）を持つ「合成ルートスパン」を作り、
 * ROOT_CONTEXT に載せたコンテキストを返す。wrapSpanContext は実際には記録・エクスポートされない
 * 非記録スパンを作るだけ。packages/core/src/telemetry/sdk.ts の初期化処理では今も
 * setSessionContext(createSessionRootContext(sessionId), ...) として呼ばれ、trace-context.ts の
 * getSessionRootTraceContext() がログ相関用のフォールバック traceId としてこれを参照する。
 */
export function createSessionRootContext(sessionId: string): Context {
  const traceId = deriveTraceId(sessionId);
  const spanId = randomSpanId();
  const rootSpan = trace.wrapSpanContext({
    traceId,
    spanId,
    traceFlags: shouldForceSampled() ? TraceFlags.SAMPLED : TraceFlags.NONE,
    isRemote: false,
  });
  return trace.setSpan(ROOT_CONTEXT, rootSpan);
}
