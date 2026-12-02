// 【補足】このファイルの役割: LLM プロバイダー（OpenAI 互換 / Anthropic / Responses API など）への
// 通信で共有される定数とヘルパー関数を集めた「依存のない葉（leaf）モジュール」。
// - リクエストタイムアウト・ストリーミングの無通信（idle）タイムアウト・総寿命上限・リトライ回数
// - 各プロバイダーの既定ベース URL
// 主な利用元: ./provider/default.ts・./provider/dashscope.ts の buildClient()、
// ../anthropicContentGenerator/anthropicContentGenerator.ts、
// ../openaiResponsesContentGenerator/responses-pipeline.ts、../../models/modelsConfig.ts など。
// SDK を import しないので、設定系モジュールからも軽量に import できる点が設計上のポイント。

// 【補足】SDK クライアントに渡す既定のリクエストタイムアウト（ミリ秒）。120000ms = 2 分。
export const DEFAULT_TIMEOUT = 120000;
/**
 * Sentinel request timeout (ms) representing a *disabled* timeout.
 *
 * The OpenAI and Anthropic SDKs treat `timeout: 0` as an immediate abort rather
 * than "no timeout", so a configured `0` (disable — matching the
 * `QWEN_STREAM_IDLE_TIMEOUT_MS=0` convention) is mapped to the maximum JS timer
 * delay (2^31 − 1 ms ≈ 24.8 days). `setTimeout` silently compresses larger
 * delays to 1ms, so this is the effective ceiling.
 *
 * 日本語
 * 「タイムアウト無効」を表す番兵値（sentinel）のリクエストタイムアウト（ミリ秒）。
 *
 * OpenAI / Anthropic の SDK は `timeout: 0` を「タイムアウトなし」ではなく「即時中断」として扱う。
 * そのため設定値 `0`（無効化。`QWEN_STREAM_IDLE_TIMEOUT_MS=0` の慣例に合わせたもの）は、
 * JS タイマーの最大遅延（2^31 − 1 ms ≈ 24.8 日）に変換する。`setTimeout` はこれより大きい値を
 * 黙って 1ms に縮めてしまうため、これが実質的な上限となる。
 * 【補足】`2_147_483_647` の `_` は数値区切り文字（Java の `2_147_483_647` と同じ書き方）。
 */
export const DISABLED_REQUEST_TIMEOUT_MS = 2_147_483_647;

/**
 * Resolve the request timeout (ms) to pass to a provider SDK client.
 *
 * - `undefined` / `null` → {@link DEFAULT_TIMEOUT}
 * - `0` or negative → disabled ({@link DISABLED_REQUEST_TIMEOUT_MS})
 * - otherwise → the configured value
 *
 * 日本語
 * プロバイダー SDK クライアントに渡すリクエストタイムアウト（ms）を決定する。
 *
 * - `undefined` / `null` → {@link DEFAULT_TIMEOUT}（既定値）
 * - `0` または負数 → 無効化（{@link DISABLED_REQUEST_TIMEOUT_MS}）
 * - それ以外 → 設定された値をそのまま使う
 * 【補足】主な呼び出し元: ./provider/default.ts と ./provider/dashscope.ts の buildClient()、
 * ../anthropicContentGenerator/anthropicContentGenerator.ts、
 * ../openaiResponsesContentGenerator/responses-pipeline.ts。
 * 引数型 `number | null | undefined` はユニオン型（Java の Integer で null を許すのに近いが、
 * TS では null と undefined が別の値として区別される）。
 */
export function resolveRequestTimeout(
  timeout: number | null | undefined,
): number {
  if (timeout === undefined || timeout === null) {
    return DEFAULT_TIMEOUT;
  }
  return timeout <= 0 ? DISABLED_REQUEST_TIMEOUT_MS : timeout;
}
// Inactivity (no-chunk) timeout for streaming responses. The SDK `timeout`
// only bounds connect + first response, so a stream that returns 200 then
// goes silent is otherwise unbounded. The 4-minute default gives large-prompt
// ingest and long thinking phases room while staying below
// LoggingContentGenerator's stream-span idle timer, so this watchdog fires first.
//
// 日本語
// ストリーミング応答の無通信（チャンクが届かない）タイムアウト。SDK の `timeout` は
// 接続と最初の応答までしか制限しないため、200 を返した後に沈黙するストリームは、
// これが無いと無期限に待ち続けてしまう。既定の 4 分は、大きなプロンプトの取り込みや
// 長い思考（thinking）フェーズに余裕を持たせつつ、LoggingContentGenerator の
// stream-span 無通信タイマーより短くしてあるので、こちらの監視（watchdog）が先に発火する。
// 【補足】実際の監視処理は ../stream-guards.ts 側で行われる。
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 240000;
// Env override (deployment knob) for the streaming inactivity timeout, so a
// daemon deployment can tune it without code — the same way the QWEN_SERVE_*
// params are set. An explicit ContentGeneratorConfig.streamIdleTimeoutMs still
// takes precedence; a malformed value is ignored (falls back to the default).
//
// 日本語
// ストリーミング無通信タイムアウトを上書きする環境変数名（デプロイ時の調整つまみ）。
// QWEN_SERVE_* パラメータと同様に、デーモン配備でコード変更なしに調整できるようにする。
// ContentGeneratorConfig.streamIdleTimeoutMs が明示されていればそちらが優先され、
// 不正な値は無視される（既定値にフォールバック）。
export const QWEN_STREAM_IDLE_TIMEOUT_MS_ENV = 'QWEN_STREAM_IDLE_TIMEOUT_MS';
// Maximum JS timer delay (~24.8 days). setTimeout silently compresses larger
// delays to 1ms, which would make a watchdog fire almost immediately, so a
// stream-guard timeout above this is treated as invalid.
//
// 日本語
// JS タイマーの最大遅延（約 24.8 日）。setTimeout はこれより大きい値を黙って 1ms に縮め、
// watchdog がほぼ即座に発火してしまうため、これを超えるストリームガードのタイムアウトは
// 不正値として扱う。
export const MAX_STREAM_GUARD_TIMEOUT_MS = 2_147_483_647;

// Total-lifetime cap for a single streaming response, measured from the
// stream's first iteration (when the response wrapper starts consuming it)
// and NOT refreshed by chunk arrival. The idle watchdog above cannot see
// a drip-fed stream — an upstream delivering one tiny chunk per window keeps
// resetting it while the message never completes (issue #8597: CI review runs
// burned 2.5–4.5 h on such a stream and died by the outer kill). 15 minutes
// gives even a slow, oversized single response ample room, and a false trip
// is bounded and visible: a text-only generation cut by the cap resumes via
// the transport-continuation recovery, while a turn that already streamed a
// functionCall (the tool-heavy common case, where continuation is excluded
// and replay needs no prior content) ends in a classified ETIMEDOUT the
// caller sees and can retry — never hours of silence. Note the cap bounds
// ONE attempt — each replay/continuation the recovery earns gets a fresh
// stream (TRANSPORT_STREAM_RETRY_CONFIG), so a pathological upstream's
// wall-clock bound per request is a small multiple of this value, not this
// value alone.
//
// 日本語
// 1 つのストリーミング応答の総寿命の上限。ストリームの最初の反復（応答ラッパーが消費を
// 始めた時点）から計測し、チャンク到着ではリセットされない。上の無通信 watchdog は
// 「少しずつ垂れ流す（drip-fed）」ストリームを検知できない — 上流が各時間枠ごとに小さな
// チャンクを 1 つずつ送ると、メッセージが完了しないままタイマーがリセットされ続ける
// （issue #8597: CI レビュー実行がそのようなストリームで 2.5〜4.5 時間を浪費し、外側の
// kill で終了した）。15 分あれば、遅くて巨大な単一応答でも十分な余裕がある。誤検知が起きても
// 影響は限定的かつ可視的である: テキストのみの生成が上限で切られた場合は transport-continuation
// リカバリで続きから再開され、すでに functionCall をストリームしたターン（ツール多用の一般的な
// ケースで、continuation の対象外かつリプレイに既存内容が不要）は分類済みの ETIMEDOUT で終わり、
// 呼び出し側が確認して再試行できる — 何時間も沈黙することはない。なお上限は「1 回の試行」に
// 対するもの — リカバリが行う各リプレイ/継続は新しいストリームを得る
// （TRANSPORT_STREAM_RETRY_CONFIG）ので、異常な上流に対する 1 リクエストあたりの実時間上限は
// この値単体ではなく、この値の小さな倍数になる。
// 【補足】900000ms = 15 分。
export const DEFAULT_STREAM_MAX_LIFETIME_MS = 900000;
// Env override (deployment knob) for the stream lifetime cap — same
// conventions as QWEN_STREAM_IDLE_TIMEOUT_MS: an explicit
// ContentGeneratorConfig.streamMaxLifetimeMs wins, `0` disables, a malformed
// value falls back to the default with a warning.
//
// 日本語
// ストリーム寿命上限を上書きする環境変数名（デプロイ時の調整つまみ）。
// QWEN_STREAM_IDLE_TIMEOUT_MS と同じ規約: ContentGeneratorConfig.streamMaxLifetimeMs の
// 明示指定が優先、`0` で無効化、不正な値は警告付きで既定値にフォールバックする。
export const QWEN_STREAM_MAX_LIFETIME_MS_ENV = 'QWEN_STREAM_MAX_LIFETIME_MS';
// 【補足】SDK クライアントの既定リトライ回数（config.maxRetries が未指定の場合に使われる）。
export const DEFAULT_MAX_RETRIES = 3;

// 【補足】各プロバイダーの既定ベース URL。いずれも OpenAI 互換の Chat Completions API を提供する。
export const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_DASHSCOPE_BASE_URL =
  'https://dashscope.aliyuncs.com/compatible-mode/v1';
export const DEFAULT_DEEPSEEK_BASE_URL = 'https://api.deepseek.com/v1';
export const DEFAULT_OPEN_ROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
/**
 * Read at call time, not at module load: `.env` files and `settings.env` are
 * applied after this module is imported, and the CLI keeps running in the same
 * process when those files only hold values that are read per request.
 *
 * 日本語
 * モジュール読み込み時ではなく呼び出し時に読む: `.env` ファイルや `settings.env` は
 * このモジュールが import された後に適用されるうえ、それらのファイルがリクエストごとに
 * 読まれる値だけを持つ場合、CLI は同じプロセスのまま動き続けるため。
 * 【補足】DashScope 用のプロキシ URL を環境変数 DASHSCOPE_PROXY_BASE_URL から取得する。
 * 呼び出し元: ./provider/dashscope-detection.ts。`process.env['X']` は Java の System.getenv("X") に相当。
 */
export function getDashscopeProxyBaseUrl(): string | undefined {
  return process.env['DASHSCOPE_PROXY_BASE_URL'];
}

/**
 * Normalize an OpenAI-family baseUrl to the origin the Responses wire dials:
 * the pipeline strips any trailing `/v1` and appends `/v1/responses` itself,
 * so a bare origin, a `/v1`-suffixed URL, and an unset/default URL are the
 * same endpoint. ModelsConfig's credential-reuse comparison imports this so
 * the wire and the credential-carry decision can never drift apart on what
 * "same origin" means. It lives in this dependency-free leaf (not the
 * streaming pipeline module) so config/model modules can import it without
 * dragging the Responses pipeline's SDK imports into their static closure.
 *
 * 日本語
 * OpenAI 系の baseUrl を、Responses API 通信が接続するオリジンに正規化する:
 * パイプラインは末尾の `/v1` を取り除いて自分で `/v1/responses` を付け足すので、
 * 素のオリジン、`/v1` 付き URL、未設定/既定の URL は同じエンドポイントを指す。
 * ModelsConfig の認証情報再利用の比較処理がこれを import するので、通信側と
 * 認証情報の引き継ぎ判定が「同じオリジン」の意味で食い違うことはない。
 * これをストリーミングパイプラインのモジュールではなく、この依存のない葉モジュールに
 * 置いているのは、config/model 系モジュールが Responses パイプラインの SDK import を
 * 静的な依存閉包に引き込まずに import できるようにするため。
 * 【補足】例: `https://api.openai.com/v1/` → `https://api.openai.com`。
 * 1 つ目の replace で末尾の `/v1` または `/v1/` を、2 つ目で残った末尾の `/` を除去する。
 * 呼び出し元: ../../models/modelsConfig.ts、../openaiResponsesContentGenerator/responses-pipeline.ts など。
 */
export function normalizeOpenAiWireBaseUrl(
  baseUrl: string | undefined,
): string {
  return (baseUrl || DEFAULT_OPENAI_BASE_URL)
    .replace(/\/v1\/?$/, '')
    .replace(/\/$/, '');
}
