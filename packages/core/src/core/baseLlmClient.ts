/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  Content,
  GenerateContentConfig,
  GenerateContentResponseUsageMetadata,
  Part,
  EmbedContentParameters,
  FunctionDeclaration,
  Tool,
  Schema,
} from '@google/genai';
import { FunctionCallingConfigMode } from './genai-compat.js';
import type { Config } from '../config/config.js';
import type {
  ContentGenerator,
  ContentGeneratorConfig,
  PromptCacheSharingParameters,
} from './contentGenerator.js';
import { AuthType, createContentGenerator } from './contentGenerator.js';
import type { ResolvedModelConfig } from '../models/types.js';
import { buildAgentContentGeneratorConfig } from '../models/content-generator-config.js';
import { QWEN_OAUTH_TOKEN_PLACEHOLDER } from '../qwen/oauth-config.js';
import {
  buildModelIdContext,
  resolveModelId,
  type ResolvedModelId,
} from '../utils/modelId.js';
import { reportError } from '../utils/errorReporting.js';
import { getErrorMessage } from '../utils/errors.js';
import { retryWithBackoff, isUnattendedMode } from '../utils/retry.js';
import { subagentNameContext } from '../utils/subagentNameContext.js';
import { ApiRetryEvent } from '../telemetry/types.js';
import { logApiRetry } from '../telemetry/loggers.js';
import { getFunctionCalls } from '../utils/generateContentResponseUtilities.js';
import { getResponseText } from '../utils/partUtils.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import type { RuntimeContentGeneratorView } from '../agents/runtime/agent-context.js';
import {
  resolveSlimmingConfig,
  slimCompactionInput,
} from '../services/compactionInputSlimming.js';
import {
  CHARS_PER_TOKEN,
  estimateContentTokens,
} from '../services/tokenEstimation.js';
import {
  defaultOutputCeiling,
  hasExplicitOutputLimit,
  parsePositiveIntegerEnvValue,
  tokenLimit,
} from './tokenLimits.js';

const DEFAULT_MAX_ATTEMPTS = 7;

const debugLogger = createDebugLogger('BASE_LLM_CLIENT');

function splitModelBaseUrl(model: string): { model: string; baseUrl?: string } {
  const idx = model.indexOf('\0');
  if (idx < 0) return { model };
  const modelPart = model.slice(0, idx);
  if (!modelPart) return { model: modelPart };
  return {
    model: modelPart,
    baseUrl: model.slice(idx + 1) || undefined,
  };
}

/**
 * Estimate the tokens a `systemInstruction` occupies on the wire. It travels
 * with the request but is not part of `contents`, so a room term that measures
 * only `contents` over-budgets by exactly this much (#13208). Callers pass a
 * bare string, a `Part`, a `Part[]` or a `Content`, so normalize by shape
 * before reusing the `contents` estimator.
 *
 * 日本語
 * systemInstruction が送信時に占めるトークン数を見積もります。要求に含まれても contents の一部ではないため、contents だけで残りを計算すると、その分だけ出力予算が過大になります（#13208）。
 * 呼び出し元は文字列、Part、Part[]、Content のいずれかを渡します。形式を揃えてから contents 用の推定処理を再利用します。
 */
function estimateSystemInstructionTokens(
  systemInstruction: GenerateContentConfig['systemInstruction'],
): number {
  if (!systemInstruction) return 0;
  const value = systemInstruction as Content | Part | Part[] | string;
  if (typeof value === 'string') {
    return Math.ceil(value.length / CHARS_PER_TOKEN);
  }
  // Same shape-narrowing order `appendSystemInstruction` uses: a bare `Part`
  // has every field optional, so `'parts' in value` alone cannot tell it apart
  // from a `Content` — the array check on `.parts` is what decides.
  //
  // 日本語
  // appendSystemInstruction と同じ順で形式を判定します。
  // Part のフィールドはすべて任意なので、'parts' in value だけでは Content と区別できません。
  // .parts が配列かどうかで判定します。
  let parts: Part[];
  if (Array.isArray(value)) {
    parts = value;
  } else if (
    typeof value === 'object' &&
    'parts' in value &&
    Array.isArray(value.parts)
  ) {
    parts = value.parts;
  } else {
    parts = [value as Part];
  }
  return estimateContentTokens([{ role: 'user', parts }]);
}

/**
 * Estimate the tokens a `tools` payload occupies on the wire. `generateJson`
 * sends the `respond_in_schema` declaration whose `parameters` is the
 * caller's whole schema — an arbitrarily large object — so a room term that
 * prices only `contents` and `systemInstruction` exact-fits the window and
 * leaves zero slack for the declaration riding along on the same request,
 * which is the unretried 400 the budget exists to prevent (#13208). The wire
 * form of a declaration is JSON whichever provider format it is translated
 * to, so charge its serialized size at the same ratio as the other terms.
 *
 * 日本語
 * tools のペイロードが送信時に占めるトークン数を見積もります。generateJson が送る respond_in_schema の宣言では、parameters が呼び出し元のスキーマ全体を持ち、大きさに上限はありません。
 * contents と systemInstruction だけを見積もって上限まで使うと、同じ要求で送る宣言の余裕がなくなります。このとき再試行されない400応答になるのを、予算計算で防ぎます（#13208）。
 * どのプロバイダー向けの形式に変換しても、送信する宣言は JSON です。シリアライズしたサイズを、他の項目と同じ比率で見積もります。
 */
function estimateToolTokens(tools: Tool[] | undefined): number {
  if (!tools || tools.length === 0) return 0;
  return Math.ceil(JSON.stringify(tools).length / CHARS_PER_TOKEN);
}

/**
 * Estimate the tokens a caller-supplied `responseJsonSchema` occupies on the
 * wire. `openaiContentGenerator/pipeline.ts` sends it as
 * `response_format.json_schema` beside the prompt, and `goals/goal-verifier.ts`
 * reaches the text route with one and no `maxOutputTokens` of its own — so a
 * room term that skips it exact-fits the window while the request carrying that
 * budget overshoots it by the schema's size (#13208).
 *
 * 日本語
 * 呼び出し元から渡された responseJsonSchema が送信時に占めるトークン数を見積もります。openaiContentGenerator/pipeline.ts はプロンプトと並べて response_format.json_schema として送ります。goals/goal-verifier.ts は独自の maxOutputTokens を指定せず、このスキーマを持つテキスト生成経路を使います。
 * スキーマを除いた残りで予算を組むと、その予算を付けた要求はスキーマのサイズ分だけウィンドウを超過します（#13208）。
 */
function estimateResponseSchemaTokens(schema: unknown): number {
  if (schema === undefined) return 0;
  return Math.ceil(JSON.stringify(schema).length / CHARS_PER_TOKEN);
}

/**
 * Give a request an output budget that fits the window it is actually going
 * to, so `prompt + max_tokens <= window` holds (#13208) for the prompt terms
 * this layer can measure: `contents`, `systemInstruction`, `tools`, and a
 * caller-supplied `responseJsonSchema` — in JSON mode the `respond_in_schema`
 * declaration carries the caller's whole schema and is priced by the caller
 * passing it through.
 *
 * Side queries reach the provider through `generateJson`/`generateText` and
 * never enter `llm-chat.ts`, so the main turn's `clampOutputTokensToWindow`
 * never runs on them: with no budget the wires that apply a ceiling fall back
 * to `defaultOutputCeiling(model)`, which has no window term, and a large
 * prompt overflows. That helper is deliberately not reused here either — it
 * floors at MIN_CLAMPED_OUTPUT_TOKENS (4K), a floor that can itself exceed a
 * tight window, which is exactly the invariant this path must keep. This
 * budget adds the missing window term; it is not a second output-ceiling
 * policy, and it stays out of the way when the window is not what binds.
 *
 * A caller-supplied `maxOutputTokens` passes through untouched (early return,
 * so the prompt is not even measured): compaction budgets its own against the
 * receiving window (`computeCompactionOutputBudget`, #7960) and re-clamping it
 * here would shrink it against a window it is not going to. The rest pass
 * fixed per-purpose constants — 60–4096, from `sessionTitle`,
 * `toolUseSummary`, `sessionRecap`, `permissions/classifier` and
 * `vision-bridge-service` — which are not window-budgeted,
 * so the invariant above is not established for those call sites.
 *
 * An explicit user ceiling — `samplingParams.max_tokens`, else
 * `QWEN_CODE_MAX_OUTPUT_TOKENS` — *replaces* `defaultOutputCeiling` as the
 * term the room is compared against instead of intersecting it. That is the
 * precedence the main turn already applies (`llm-chat.ts`
 * `explicitOutputCeiling`), the one both providers apply when the request
 * carries no output limit of its own
 * (`openaiContentGenerator/provider/default.ts` `applyOutputTokenLimit`,
 * `anthropicContentGenerator.ts` `buildSamplingParameters`), and the one
 * `docs/users/configuration/settings.md` documents ("Takes precedence over the
 * model-limit default but is overridden by `samplingParams.max_tokens`").
 * Intersecting would silently cut an operator limit set above the auto ceiling
 * — 100 000 down to 64 000, or to `DEFAULT_OUTPUT_TOKEN_LIMIT` for a
 * self-hosted id — on side queries only, and `generateText` reports no
 * `finishReason`, so the truncated page extract or recap would be stored as
 * complete. When the room is below that ceiling the emitted budget is the room
 * alone; above it nothing is emitted, so the ceiling-applying providers
 * (`openaiContentGenerator/provider/default.ts`, `anthropicContentGenerator.ts`)
 * apply the operator's value themselves as they did before, while the two wires
 * that read no ceiling stay uncapped — which is also what they did before, and
 * the point of not emitting.
 *
 * `resolvedContextWindowSize` is the window of the model the request is
 * actually sent to, resolved by `resolveForModel` against that target (its
 * registry-declared window, else the catalog/curated one). It is preferred
 * over `contentGeneratorConfig.contextWindowSize`, which on a per-model route
 * is inherited from `{ ...parentConfig }` and therefore describes the
 * *session* model whenever the target's registry entry declares no window of
 * its own — the default for a same-provider fast model, which is where side
 * queries go unless the caller pins one.
 *
 * Call after `resolveForModel` so `model` is the resolved target and
 * `contents` is the slimmed payload actually sent. Caveats:
 *
 * - On either `createRuntimeViewForModel` fallback — the target generator
 *   failed to build, or the target is not registered — the session generator
 *   sends the request, so `resolvedContextWindowSize` is `undefined` and the
 *   session config supplies the window while `model` stays the resolved
 *   target: the ceiling can then describe a different model than the window
 *   does. That mismatch is inherent to the fallback (the target's own config
 *   could not be built); the budget still never exceeds the window the request
 *   is actually handed. It can however emit nothing there while the sending
 *   wire applies its *own* fallback ceiling, which `anthropicContentGenerator`
 *   derives from the session id (`this.contentGeneratorConfig.model`) rather
 *   than the target id used here — so if that ceiling is the larger of the two
 *   and the room sits between them, the request still overflows the window
 *   exactly as it did before this budget existed. Closing that needs the
 *   receiving wire's ceiling, which this layer cannot see.
 * - For a target in neither the catalog nor the curated tables the window term
 *   falls back to `DEFAULT_TOKEN_LIMIT` (200 000) and does not bind. That
 *   fabrication is pre-existing and shared with the main turn
 *   (`tokenLimit`), not something this budget introduces.
 *
 * 日本語
 * 実際の送信先のウィンドウに収まる出力予算を設定します（#13208）。ここで見積もれるのは contents、systemInstruction、tools、呼び出し元の responseJsonSchema です。入力と出力の合計について prompt + max_tokens <= window を満たします。JSON モードでは respond_in_schema の宣言に呼び出し元のスキーマ全体が入るため、呼び出し元が宣言を渡して見積もりに含めます。
 * 補助クエリは generateJson または generateText から直接プロバイダーへ届き、llm-chat.ts のメインターン用 clampOutputTokensToWindow は通りません。出力上限を指定しないと、上限を適用するプロバイダーはウィンドウを考慮しない defaultOutputCeiling(model) を使うため、入力が大きい場合に超過します。メインターン用の関数は MIN_CLAMPED_OUTPUT_TOKENS（4K）を下限にし、その下限自体が狭いウィンドウを超える場合があるので再利用しません。ここではウィンドウによる制約を足し、ウィンドウが制約にならない場合は要求をそのまま通します。
 * 呼び出し元の maxOutputTokens は、そのまま通します。早期に返すので、入力のトークン数も見積もりません。圧縮は受信側のウィンドウで独自に予算を計算します（computeCompactionOutputBudget、#7960）。ここで再制限すると、実際には送らない先のウィンドウに合わせて要求を縮めることになります。それ以外では sessionTitle、toolUseSummary、sessionRecap、permissions/classifier、vision-bridge-service から用途別の定数（60〜4096）を渡します。ウィンドウに応じて求める値ではないため、上の制約を保証する対象外です。
 * 明示的な上限は samplingParams.max_tokens を優先し、なければ QWEN_CODE_MAX_OUTPUT_TOKENS を使います。この値を defaultOutputCeiling の代わりに残りと比較します。llm-chat.ts の explicitOutputCeiling におけるメインターン、openaiContentGenerator/provider/default.ts の applyOutputTokenLimit、anthropicContentGenerator.ts の buildSamplingParameters で独自の上限がない要求を扱うとき、および docs/users/configuration/settings.md に記載の優先順位と同じです。
 * 両方の上限を組み合わせてしまうと、自動上限を超える運用者の指定が補助クエリでだけ暗黙に制限されます。例として100_000が64_000になり、自前のエンドポイントの ID では DEFAULT_OUTPUT_TOKEN_LIMIT が使われます。generateText は finishReason を伝えないため、切り詰めたページの抽出や要約が完全な結果として保存されます。残りが上限より小さければ、残りの値だけを送信します。残りが上限以上なら何も設定せず、上限を適用する2つのプロバイダーが従来どおり運用者の値を使います。上限を参照しない2系統も従来どおり制限しません。
 * resolvedContextWindowSize は実際に送信する対象モデルのウィンドウです。resolveForModel は対象モデルのレジストリにある値か、カタログまたは個別の対応表から求めます。contentGeneratorConfig.contextWindowSize より優先します。モデル別の経路では { ...parentConfig } から値を継承し、対象モデルのレジストリ項目が指定していなければ、セッションモデルのウィンドウが残るためです。呼び出し元が固定しない補助クエリの、同じプロバイダーの高速モデルではこの状態が既定です。
 * resolveForModel の後に呼び出します。model には解決済みの対象、contents には縮小済みで実際に送る内容を渡します。
 * - createRuntimeViewForModel で対象のジェネレーターを構築できない場合、または対象が未登録の場合は、セッションのジェネレーターが送信します。resolvedContextWindowSize は undefined となり、ウィンドウをセッション設定から取得し、model には対象モデルが残ります。対象の設定を構築できなかったため、ウィンドウと出力上限が異なるモデルを表す場合があります。予算は渡されたウィンドウを超えませんが、上限を設定しないと送信側のフォールバック上限が適用されることがあります。anthropicContentGenerator はここで使う対象 ID ではなく、セッション ID（this.contentGeneratorConfig.model）からその上限を求めます。セッション側の上限が大きく、残りが両方の上限の間にあると、従来と同じようにウィンドウを超える可能性があります。対処にはこの層から参照できない、送信する側の上限が必要です。
 * - カタログにも個別の対応表にも対象がなければ、ウィンドウは DEFAULT_TOKEN_LIMIT（200_000）にフォールバックし、この項目は制約になりません。メインターンでも従来から tokenLimit が使う既定値です。
 */
function budgetOutputTokensForWindow(
  requestConfig: GenerateContentConfig,
  contents: Content[],
  model: string,
  contentGeneratorConfig: ContentGeneratorConfig | undefined,
  resolvedContextWindowSize: number | undefined,
  imageTokenEstimate: number,
  tools?: Tool[],
): GenerateContentConfig {
  if (requestConfig.maxOutputTokens !== undefined) return requestConfig;

  // The env override is an operator ceiling, not a licence to emit above the
  // model's own output maximum. Two wires apply no output clamp of their own —
  // Gemini/Vertex, and OpenAI Responses, which assigns `max_output_tokens`
  // straight off the request — while the sibling chat wire does clamp
  // (`openaiContentGenerator/provider/default.ts` applyOutputTokenLimit, "cap at
  // model limit to avoid API errors"). On those two an over-limit budget reaches
  // the server as-is and comes back a plain 400, which `utils/retry.ts` does not
  // retry, so a side query that succeeded before it was budgeted now fails.
  // Gate on `hasExplicitOutputLimit` rather than clamping to `tokenLimit(model,
  // 'output')`: an id in neither table resolves to `DEFAULT_OUTPUT_TOKEN_LIMIT`,
  // and catalog-only limits must not clamp a user's endpoint-specific override.
  //
  // 日本語
  // 環境変数は運用者が決める出力上限ですが、モデル自身の最大出力を超えてはいけません。
  // Gemini や Vertex、および OpenAI Responses の2系統では、
  // 送信時に出力トークン数を切り詰めません。OpenAI Responses は
  // 要求の値をそのまま max_output_tokens に設定します。
  // 一方、チャットの経路（openaiContentGenerator/provider/default.ts の applyOutputTokenLimit）は、
  // API エラーを避けるためモデルの上限まで切り詰めます。
  // 上限を超える値をそのまま送る2系統では、サーバーが400を返し、
  // utils/retry.ts は再試行しないので、予算計算を加える前に成功していた補助クエリが失敗します。
  // hasExplicitOutputLimit を切り詰めの条件にします。
  // tokenLimit(model, 'output') だけを使うと、どちらの対応表にもない ID は DEFAULT_OUTPUT_TOKEN_LIMIT に解決されます。
  // カタログ由来の上限だけで、ユーザーのエンドポイント固有の上書きを制限しないようにします。
  const envCeiling = parsePositiveIntegerEnvValue(
    process.env['QWEN_CODE_MAX_OUTPUT_TOKENS'],
  );
  const explicitCeiling =
    contentGeneratorConfig?.samplingParams?.max_tokens ??
    (envCeiling === undefined
      ? undefined
      : Math.min(
          envCeiling,
          hasExplicitOutputLimit(model)
            ? tokenLimit(model, 'output')
            : Number.POSITIVE_INFINITY,
        ));
  // `<= 0` means "not configured", the reading `config.ts` gives this same
  // field: a cleared or mis-merged settings value must not become the window
  // term and cancel every governed side query's budget.
  //
  // 日本語
  // <= 0 は未設定を表し、config.ts がこのフィールドを扱う場合と同じです。
  // 消去された値や誤ってマージされた値をウィンドウと見なして、
  // 対象となるすべての補助クエリの予算を無効にしないようにします。
  const declaredWindow = [
    resolvedContextWindowSize,
    contentGeneratorConfig?.contextWindowSize,
  ].find((v): v is number => typeof v === 'number' && v > 0);
  const room =
    (declaredWindow ?? tokenLimit(model, 'input')) -
    // The operator's resolved estimate, not `DEFAULT_IMAGE_TOKEN_ESTIMATE`:
    // every other estimator on the send path uses it, and pricing a kept image
    // low here over-states the room, which is the 400 this budget exists to
    // prevent.
    //
    // 日本語
    // DEFAULT_IMAGE_TOKEN_ESTIMATE の代わりに、運用者の設定から解決した推定値を使います。
    // 送信経路のほかの推定処理でも同じ値を使います。
    // 残した画像をここだけ少なく見積もると、ウィンドウの残りを過大に計算して400が返ります。
    // この予算計算でその超過を防ぎます。
    estimateContentTokens(contents, imageTokenEstimate) -
    estimateSystemInstructionTokens(requestConfig.systemInstruction) -
    estimateToolTokens(tools) -
    estimateResponseSchemaTokens(requestConfig.responseJsonSchema);

  // A window the measured prompt all but fills is not this layer's to paper
  // over: `max_tokens: 12` would send a request that can only answer with a
  // stub and report it as a normal success — `generateText` returns no
  // `finishReason`, so `tools/web-fetch.ts` would store that body as the page
  // extract. Leave it uncapped and let a validating backend reject it loudly,
  // as it did before side queries were budgeted. 256 is the smallest budget
  // that can still carry an answer, and it has to sit below the 3 192 the
  // tight-window case pins: `MIN_CLAMPED_OUTPUT_TOKENS` (4 000) is a floor that
  // can itself exceed a tight window, which is what this path must not do.
  //
  // 日本語
  // 計測した入力でウィンドウがほぼ埋まる場合は、ここで極端に小さい上限を付けません。
  // max_tokens: 12 を送ると、短い断片しか返らない要求を
  // 通常の成功として報告します。generateText は finishReason を返さないため、
  // tools/web-fetch.ts は断片をページの抽出結果として保存します。
  // 出力上限を指定せず、検証するバックエンドが明示的に拒否するようにします。
  // 補助クエリが予算を使う前と同じ挙動です。回答を返せる最小の予算は256で、
  // 狭いウィンドウを検証する3_192より小さい必要があります。
  // MIN_CLAMPED_OUTPUT_TOKENS の4_000は下限なので、
  // 狭いウィンドウを超える可能性があります。この経路ではその下限を使いません。
  if (room < 256) return requestConfig;

  const ceiling = explicitCeiling ?? defaultOutputCeiling(model);
  // Only the window term is this layer's business: when it does not bind,
  // leave the request alone so each wire keeps applying whatever output limit
  // it applied before side queries were budgeted. Two wires apply none at all —
  // Gemini/Vertex (`llm-content-generator.ts`) and OpenAI Responses
  // (`responses-pipeline.ts`) — so always emitting one would cap them at
  // `defaultOutputCeiling` (8 192 for `gemini-2.5-pro`, via the
  // `[/^gemini-/, LIMITS['8k']]` row) and silently truncate side-query output
  // that used to be uncapped.
  //
  // The ceiling has to stay inside this comparison: with an operator ceiling
  // below the room (env 2 000, room 3 000) an auto-ceiling test would emit
  // 3 000 and displace that value, since the ceiling-applying providers read
  // the override only when the request carries no output limit of its own.
  //
  // 日本語
  // この層が扱うのはウィンドウによる制約です。ウィンドウが制約にならなければ、
  // 要求を変更せず、各送信方式が従来どおり出力上限を適用できるようにします。
  // Gemini や Vertex（llm-content-generator.ts）と
  // OpenAI Responses（responses-pipeline.ts）の2系統は、
  // もともと出力上限を設定しません。常にこちらから設定すると、
  // gemini-2.5-pro では [/^gemini-/, LIMITS['8k']] の行の
  // defaultOutputCeiling により8_192になり、
  // 以前は制限のなかった補助クエリの出力を通知なく切り詰めます。
  //
  // 運用者の値は、ここで残りと比較するときの上限に含める必要があります。
  // たとえば環境変数が2_000で残りが3_000なら、自動の上限と比較してしまうと
  // 3_000を送信し、運用者の値を上書きします。
  // 各プロバイダーは、要求に固有の上限がない場合だけ上書き値を読むためです。
  if (room >= ceiling) return requestConfig;

  // Reasoning is paid out of the same budget. The manual Anthropic route clamps
  // `budget_tokens` to `max_tokens - 1` and drops thinking below 1 024, so an
  // unpaired cap goes out as e.g. `max_tokens: 25 536` beside
  // `budget_tokens: 25 535` — one visible token, `generateJson` returns `{}`,
  // and `/insight` drops the session without a word; where no manual clamp runs
  // the same pair is simply invalid (`budget_tokens >= max_tokens`). Cap
  // thinking at half the room through the request-local knob
  // `anthropicContentGenerator.buildThinkingConfig` documents for this case and
  // `chatCompressionService` already ships for its own bounded request — no
  // other generator reads `thinkingConfig.thinkingBudget`. Below ~2 048 of room
  // that 1 024 floor leaves no visible output, so leave the request uncapped
  // and loud rather than silently discarding the reasoning the caller asked
  // for.
  //
  // 日本語
  // 推論も同じ予算を使います。Anthropic の手動推論設定を使う経路は、
  // budget_tokens を max_tokens - 1 に制限し、1_024未満では思考を無効にします。
  // 組で設定しないと、たとえば max_tokens: 25_536 と
  // budget_tokens: 25_535 が送られます。可視出力が1トークンだけになり、
  // generateJson は {} を返して、/insight はセッションを通知なく省きます。
  // 手動で切り詰めない経路では budget_tokens >= max_tokens の組が無効です。
  // リクエスト固有の設定で、推論の予算を残りの半分に制限します。
  // この設定は anthropicContentGenerator.buildThinkingConfig に記載があり、
  // chatCompressionService も独自の上限付きの要求に含めています。
  // thinkingConfig.thinkingBudget を読むのはこのジェネレーターだけです。
  // 残りが約2_048を下回ると、推論の下限1_024を適用した上で出力を確保できません。
  // 要求した推論を暗黙に無効にせず、出力上限を付けないまま明示的に失敗させます。
  const thinking = requestConfig.thinkingConfig;
  if (!thinking || thinking.includeThoughts === false) {
    return { ...requestConfig, maxOutputTokens: room };
  }
  const thinkingBudget = Math.min(
    thinking.thinkingBudget ?? room,
    Math.floor(room / 2),
  );
  if (thinkingBudget < 1024) return requestConfig;

  return {
    ...requestConfig,
    maxOutputTokens: room,
    thinkingConfig: { ...thinking, thinkingBudget },
  };
}

/**
 * The pair of generator and retry-authType to use for a request targeting
 * a specific model. When the requested model differs from the main session
 * model, both fields are resolved against that model's provider so that
 * per-model `extra_body` / `samplingParams` / reasoning settings — and
 * provider-specific retry/quota behaviour — do not leak from the main
 * session.
 *
 * 日本語
 * 特定のモデルを対象とする要求で使う、ジェネレーターと再試行用 authType の組です。
 * メインセッションと別のモデルを要求した場合は、両方とも対象のモデルのプロバイダーから解決します。モデル固有の extra_body、samplingParams、推論設定、プロバイダーごとの再試行やクォータの処理にメインセッションの設定が混ざらないようにします。
 */
export interface ResolvedGeneratorForModel {
  contentGenerator: ContentGenerator;
  contentGeneratorConfig: ContentGeneratorConfig;
  retryAuthType: string | undefined;
  retryErrorCodes?: readonly number[];
  model: string;
  /**
   * Context window of the model this request is actually sent to, resolved
   * against that target: its registry-declared `contextWindowSize`, else
   * `tokenLimit(target, 'input')`. `undefined` when the request falls back to
   * the session generator, whose `contentGeneratorConfig.contextWindowSize`
   * then describes the window the request is handed.
   *
   * 日本語
   * 実際の送信先のモデルのコンテキストウィンドウです。対象モデルがレジストリで宣言した contextWindowSize を使い、なければ tokenLimit(target, 'input') を使います。
   * セッションのジェネレーターへフォールバックする場合は undefined です。この場合、セッションの contentGeneratorConfig.contextWindowSize が要求のウィンドウを示します。
   */
  contextWindowSize?: number;
}

/**
 * Options for the generateText utility function.
 *
 * 日本語
 * generateText のオプションです。
 */
export interface GenerateTextOptions {
  /** The input prompt or history. （入力プロンプトまたは履歴です。） */
  contents: Content[];
  /** The specific model to use for this task. （このタスクで使う具体的なモデルです。） */
  model: string;
  /**
   * Task-specific system instructions. Passed through to the underlying
   * content generator without the llmClient main-prompt fallback or
   * user-memory wrapping that `getCustomSystemPrompt` applies.
   *
   * 日本語
   * タスク固有のシステム指示です。
   * LlmClient のメインプロンプトへのフォールバックや、getCustomSystemPrompt によるユーザーメモリーの付加を行わず、コンテンツジェネレーターに渡します。
   */
  systemInstruction?: GenerateContentConfig['systemInstruction'];
  /**
   * Overrides for generation configuration (e.g., temperature, thinkingConfig,
   * or cache-prefix-preserving tool declarations).
   *
   * 日本語
   * 生成設定の上書きです。たとえば temperature、thinkingConfig、キャッシュの接頭辞を保つツール宣言を指定できます。
   */
  config?: Omit<GenerateContentConfig, 'systemInstruction' | 'abortSignal'>;
  /** Signal for cancellation. （キャンセル用のシグナルです。） */
  abortSignal: AbortSignal;
  /**
   * A unique ID for the prompt, used for logging/telemetry correlation.
   *
   * 日本語
   * プロンプトの一意な ID です。ログとテレメトリーを対応づけるために使います。
   */
  promptId?: string;
  /**
   * The maximum number of attempts for the request.
   *
   * 日本語
   * リクエストの最大試行回数です。
   */
  maxAttempts?: number;
  /**
   * Stream the response instead of awaiting the whole non-streaming body.
   * Defaults to `false` (unchanged non-streaming behavior). Opt in to keep the
   * HTTP connection alive against BFF gateways whose `proxy_read_timeout` would
   * otherwise kill a slow inference before the first byte arrives. The streamed
   * deltas are collected into the same `{ text, usage }` result.
   *
   * 日本語
   * 非ストリーミングの応答本文を待たず、ストリーミングで受信します。
   * false が既定で、従来どおり非ストリーミングで動きます。有効にすると HTTP 接続を維持し、BFF ゲートウェイの proxy_read_timeout により、遅い推論が最初のバイトの受信前に切断されるのを防ぎます。ストリーミングの差分は、従来と同じ { text, usage } の結果にまとめます。
   */
  stream?: boolean;
  /**
   * Let the OpenAI adapter mark the unchanged history prefix for cache reuse.
   * This is only for requests ending in a non-reusable trailing directive;
   * the adapter deliberately excludes the final message from cache marking.
   *
   * 日本語
   * OpenAI アダプターが、変更のない履歴の接頭辞にキャッシュ再利用の印を付けられるようにします。
   * 再利用できない指示を末尾に追加する要求でだけ使います。アダプターは最後のメッセージには意図的に印を付けません。
   */
  promptCacheSharing?: boolean;
  /**
   * When true, throw instead of silently falling back to the main generator if
   * a distinct generator for `model` can't be created (model not registered, or
   * generator creation fails — e.g. a missing cross-provider credential). The
   * vision bridge sets this so image payloads are never routed at the text-only
   * primary while a notice names a different vision endpoint; it fails the
   * conversion closed instead.
   *
   * 日本語
   * true の場合、model 用の別ジェネレーターを作れなければ例外を投げます。対象の登録がない場合や、別プロバイダーの認証情報がなく構築に失敗する場合などです。
   * 画像を別のエンドポイントへ送るという通知が出ていても、テキスト専用の主ジェネレーターには画像を渡さないよう、画像を扱う橋渡しでこの設定を有効にします。その場合は変換を明示的に失敗させます。
   */
  failClosed?: boolean;
  /**
   * Use endpoint-bound credentials and cached OAuth only, with one model
   * attempt even when the session enables automatic retries.
   *
   * 日本語
   * エンドポイントに紐づく認証情報とキャッシュ済みの OAuth だけを使います。
   * セッションで自動再試行が有効でも、モデルへの試行は1回です。
   */
  isolatedRequest?: boolean;
}

interface ModelRoutingOptions {
  failClosed?: boolean;
  isolatedRoute?: boolean;
}

/**
 * Result of a generateText call.
 *
 * 日本語
 * generateText の結果です。
 */
export interface GenerateTextResult {
  text: string;
  usage: GenerateContentResponseUsageMetadata | undefined;
  /** Whether the response contained a function call. No call is executed here. （応答に関数呼び出しが含まれたかを示します。ここでは実行しません。） */
  hadToolCall?: boolean;
}

/**
 * Best-effort JSON-object extraction from a model's text response. Used as a
 * fallback when the model emits plain-text JSON instead of calling the
 * registered tool. Strips a leading ```json / ``` fence, then takes the
 * substring from the first `{` to the matching last `}` and JSON-parses it.
 * Returns the parsed object on success, or `null` if nothing usable is found.
 *
 * 日本語
 * モデルのテキスト応答から、取得できる場合に JSON オブジェクトを取り出します。
 * 登録済みのツールを呼ばず、プレーンテキストの JSON を返した場合に使うフォールバックです。先頭の JSON 用または言語指定なしのコードフェンスを除去し、最初の { から対応する最後の } までを JSON として解析します。成功時はオブジェクトを、利用できる内容がない場合は null を返します。
 */
function parseLooseJsonObject(text: string): Record<string, unknown> | null {
  let s = text.trim();
  if (s.startsWith('```')) {
    s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
  }
  const firstStructuredChar = s.search(/[[{]/);
  if (firstStructuredChar !== -1 && s[firstStructuredChar] === '[') {
    return null;
  }
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first === -1 || last === -1 || last <= first) return null;
  try {
    const parsed = JSON.parse(s.slice(first, last + 1));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Options for the generateJson utility function.
 *
 * 日本語
 * generateJson のオプションです。
 */
export interface GenerateJsonOptions {
  /** The input prompt or history. （入力プロンプトまたは履歴です。） */
  contents: Content[];
  /** The required JSON schema for the output. （出力に必要な JSON スキーマです。） */
  schema: Record<string, unknown>;
  /** The specific model to use for this task. （このタスクで使う具体的なモデルです。） */
  model: string;
  /**
   * Task-specific system instructions.
   * If omitted, no system instruction is sent.
   *
   * 日本語
   * タスク固有のシステム指示です。
   * 省略するとシステム指示を送信しません。
   */
  systemInstruction?: string | Part | Part[] | Content;
  /**
   * Overrides for generation configuration (e.g., temperature).
   *
   * 日本語
   * temperature など、生成設定の上書きです。
   */
  config?: Omit<
    GenerateContentConfig,
    | 'systemInstruction'
    | 'responseJsonSchema'
    | 'responseMimeType'
    | 'tools'
    | 'abortSignal'
  >;
  /** Signal for cancellation. （キャンセル用のシグナルです。） */
  abortSignal: AbortSignal;
  /**
   * A unique ID for the prompt, used for logging/telemetry correlation.
   *
   * 日本語
   * プロンプトの一意な ID です。ログとテレメトリーを対応づけるために使います。
   */
  promptId?: string;
  /**
   * The maximum number of attempts for the request.
   *
   * 日本語
   * リクエストの最大試行回数です。
   */
  maxAttempts?: number;
  boundedRetries?: boolean;
}

/**
 * A client dedicated to stateless, utility-focused LLM calls.
 *
 * 日本語
 * 状態を持たない補助的な LLM 呼び出し用のクライアントです。
 */
export class BaseLlmClient {
  /**
   * Cache of per-model ContentGenerators keyed by model ID. Avoids rebuilding
   * the generator (SDK instantiation, config resolution) on every side query.
   * Cleared via {@link clearPerModelGeneratorCache} when the session resets.
   *
   * 日本語
   * モデル ID をキーに、モデル別の ContentGenerator をキャッシュします。
   * 補助クエリごとに SDK を作成し、設定を解決する処理を繰り返さずに済みます。セッションのリセット時は clearPerModelGeneratorCache で消去します。
   */
  private readonly perModelGeneratorCache = new Map<
    string,
    Promise<RuntimeContentGeneratorView>
  >();

  constructor(
    private readonly contentGenerator: ContentGenerator,
    private readonly config: Config,
  ) {}

  private getCurrentContentGenerator(): ContentGenerator {
    return this.config.getContentGenerator?.() ?? this.contentGenerator;
  }

  async generateJson(
    options: GenerateJsonOptions,
  ): Promise<Record<string, unknown>> {
    const {
      contents,
      schema,
      model,
      abortSignal,
      systemInstruction,
      promptId,
      maxAttempts,
    } = options;

    const requestConfig: GenerateContentConfig = {
      abortSignal,
      ...options.config,
      ...(systemInstruction && { systemInstruction }),
    };

    // Convert schema to function declaration
    //
    // 日本語
    // スキーマを関数宣言に変換します。
    const functionDeclaration: FunctionDeclaration = {
      name: 'respond_in_schema',
      description: 'Provide the response in provided schema',
      parameters: schema as Schema,
    };

    const tools: Tool[] = [
      {
        functionDeclarations: [functionDeclaration],
      },
    ];

    const {
      contentGenerator,
      contentGeneratorConfig,
      retryAuthType,
      retryErrorCodes,
      model: requestModel,
      contextWindowSize: resolvedContextWindowSize,
    } = await this.resolveForModel(model);
    const requestContents = slimCompactionInput(
      contents,
      contentGeneratorConfig.modalities,
    ).slimmedHistory;
    const budgetedConfig = budgetOutputTokensForWindow(
      requestConfig,
      requestContents,
      requestModel,
      contentGeneratorConfig,
      resolvedContextWindowSize,
      resolveSlimmingConfig(this.config.getChatCompression?.())
        .imageTokenEstimate,
      tools,
    );

    try {
      const apiCall = () =>
        contentGenerator.generateContent(
          {
            model: requestModel,
            config: {
              ...budgetedConfig,
              tools,
              // Force the model to call the respond_in_schema tool rather
              // than free-texting. Without this, Anthropic-native and
              // some OpenAI-compat providers default to tool_choice=auto
              // and may skip the tool call entirely — especially
              // adaptive-thinking models that consume the tiny output
              // budget on thinking before producing any tool_use.
              //
              // 日本語
              // モデルに自由なテキストを返させず、respond_in_schema ツールを呼ばせます。
              // この指定がなければ、Anthropic ネイティブや一部の OpenAI 互換プロバイダーは
              // tool_choice=auto を既定で使い、
              // ツール呼び出しを省く場合があります。
              // 特に適応的思考のモデルは、わずかな出力予算を先に思考に使い、
              // tool_use を生成できないことがあります。
              toolConfig: {
                functionCallingConfig: { mode: FunctionCallingConfigMode.ANY },
              },
            },
            contents: requestContents,
          },
          promptId ?? '',
        );

      const result = await retryWithBackoff(apiCall, {
        maxAttempts: maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
        authType: retryAuthType,
        extraRetryErrorCodes: retryErrorCodes,
        persistentMode: options.boundedRetries ? false : isUnattendedMode(),
        signal: abortSignal,
        heartbeatFn: (info) => {
          process.stderr.write(
            `[qwen-code] Waiting for API capacity... attempt ${info.attempt}, retry in ${Math.ceil(info.remainingMs / 1000)}s\n`,
          );
        },
        onRetry: (info) => {
          logApiRetry(
            this.config,
            new ApiRetryEvent({
              model: requestModel,
              promptId,
              attemptNumber: info.attempt,
              error: info.error,
              statusCode: info.errorStatus,
              retryDelayMs: info.delayMs,
              subagentName: subagentNameContext.getStore(),
            }),
          );
        },
      });

      const functionCalls = getFunctionCalls(result);
      if (functionCalls && functionCalls.length > 0) {
        const functionCall = functionCalls.find(
          (call) => call.name === 'respond_in_schema',
        );
        if (functionCall && functionCall.args) {
          return functionCall.args as Record<string, unknown>;
        }
      }

      const text = getResponseText(result);
      if (text) {
        const parsed = parseLooseJsonObject(text);
        if (parsed) return parsed;
      }
      return {};
    } catch (error) {
      if (abortSignal.aborted) {
        throw error;
      }

      // Avoid double reporting for the empty response case handled above
      //
      // 日本語
      // 上で処理した空の応答を二重に報告しないようにします。
      if (
        error instanceof Error &&
        error.message === 'API returned an empty response for generateJson.'
      ) {
        throw error;
      }

      await reportError(
        error,
        'Error generating JSON content via API.',
        contents,
        'generateJson-api',
      );
      throw new Error(
        `Failed to generate JSON content${promptId ? ` (${promptId})` : ''}: ${getErrorMessage(error)}`,
        { cause: error },
      );
    }
  }

  /**
   * Free-form text generation primitive used by `runSideQuery` text mode.
   *
   * Distinct from `LlmClient.generateContent`: this calls the underlying
   * `ContentGenerator` directly, so the caller's `systemInstruction` is sent
   * through verbatim — no `getCustomSystemPrompt` wrapping (which would append
   * user memory) and no main-session-prompt fallback when omitted. Side queries
   * need that contract; the main turn does not.
   *
   * 日本語
   * runSideQuery のテキストモードが使う、自由形式のテキスト生成処理です。
   * LlmClient.generateContent と異なり ContentGenerator を直接呼ぶので、呼び出し元の systemInstruction がそのまま送られます。getCustomSystemPrompt によるユーザーメモリーの追記や、指示がない場合のメインセッションへのフォールバックは行いません。補助クエリではこの挙動が必要です。
   */
  async generateText(
    options: GenerateTextOptions,
  ): Promise<GenerateTextResult> {
    const {
      contents,
      model,
      abortSignal,
      systemInstruction,
      promptId,
      maxAttempts,
      stream,
      isolatedRequest,
    } = options;

    const requestConfig: GenerateContentConfig = {
      abortSignal,
      ...options.config,
      ...(systemInstruction && { systemInstruction }),
    };

    if (isolatedRequest) abortSignal.throwIfAborted();
    const {
      contentGenerator,
      contentGeneratorConfig,
      retryAuthType,
      retryErrorCodes,
      model: requestModel,
      contextWindowSize: resolvedContextWindowSize,
    } = await this.resolveForModel(model, {
      failClosed: options.failClosed,
      isolatedRoute: isolatedRequest,
    });
    // An already-started shared OAuth refresh may outlive this request.
    //
    // 日本語
    // すでに始まった共有の OAuth 更新は、この要求の終了後も続く場合があります。
    if (isolatedRequest) abortSignal.throwIfAborted();
    const requestContents = slimCompactionInput(
      contents,
      contentGeneratorConfig.modalities,
    ).slimmedHistory;
    const budgetedConfig = budgetOutputTokensForWindow(
      requestConfig,
      requestContents,
      requestModel,
      contentGeneratorConfig,
      resolvedContextWindowSize,
      resolveSlimmingConfig(this.config.getChatCompression?.())
        .imageTokenEstimate,
    );

    try {
      const request: PromptCacheSharingParameters = {
        model: requestModel,
        config: budgetedConfig,
        contents: requestContents,
        ...(options.promptCacheSharing && { promptCacheSharing: true }),
      };

      // Both branches resolve to the same `{ text, usage }` shape so a single
      // retryWithBackoff governs the whole request (a mid-stream failure retries
      // the entire call — side queries are idempotent). Streaming keeps the HTTP
      // connection alive so a slow inference can't be killed by a gateway's
      // `proxy_read_timeout`; non-streaming is the unchanged default.
      //
      // 日本語
      // 両方の経路は同じ { text, usage } の形式で解決します。
      // そのため1つの retryWithBackoff で要求全体を再試行できます。
      // 補助クエリは冪等なので、ストリーミング途中のエラーでは呼び出し全体をやり直します。
      // ストリーミングは HTTP 接続を保ち、遅い推論がゲートウェイの proxy_read_timeout で打ち切られるのを防ぎます。
      // 既定では従来どおり非ストリーミングです。
      const apiCall: () => Promise<GenerateTextResult> = stream
        ? async () => {
            const responseStream = await contentGenerator.generateContentStream(
              request,
              promptId ?? '',
            );
            // Chunks are deltas, not cumulative snapshots, so concatenate.
            // getResponseText already drops thought parts; usageMetadata rides
            // the final chunk (last one wins), matching the non-streaming read.
            //
            // 日本語
            // チャンクは累積したスナップショットではなく差分なので、順番に連結します。
            // getResponseText は思考の parts を除外済みです。
            // usageMetadata は最終チャンクに載るため最後の値を使い、非ストリーミングの読み取りと挙動を揃えます。
            let text = '';
            let usage: GenerateContentResponseUsageMetadata | undefined;
            let hadToolCall = false;
            for await (const chunk of responseStream) {
              text += getResponseText(chunk) ?? '';
              hadToolCall ||= (getFunctionCalls(chunk)?.length ?? 0) > 0;
              if (chunk.usageMetadata) {
                usage = chunk.usageMetadata;
              }
            }
            return { text, usage, hadToolCall };
          }
        : async () => {
            const result = await contentGenerator.generateContent(
              request,
              promptId ?? '',
            );
            return {
              text: getResponseText(result) ?? '',
              usage: result.usageMetadata,
              hadToolCall: (getFunctionCalls(result)?.length ?? 0) > 0,
            };
          };

      const result = await retryWithBackoff(apiCall, {
        maxAttempts: maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
        ...(isolatedRequest && { singleAttempt: true }),
        authType: retryAuthType,
        extraRetryErrorCodes: retryErrorCodes,
        persistentMode: isUnattendedMode(),
        signal: abortSignal,
        heartbeatFn: (info) => {
          process.stderr.write(
            `[qwen-code] Waiting for API capacity... attempt ${info.attempt}, retry in ${Math.ceil(info.remainingMs / 1000)}s\n`,
          );
        },
        onRetry: (info) => {
          logApiRetry(
            this.config,
            new ApiRetryEvent({
              model: requestModel,
              promptId,
              attemptNumber: info.attempt,
              error: info.error,
              statusCode: info.errorStatus,
              retryDelayMs: info.delayMs,
              subagentName: subagentNameContext.getStore(),
            }),
          );
        },
      });

      return {
        text: result.text.trim(),
        usage: result.usage,
        hadToolCall: result.hadToolCall,
      };
    } catch (error) {
      if (abortSignal.aborted) {
        throw error;
      }

      await reportError(
        error,
        // Mark streaming failures so an oncall can tell a mid-stream error
        // apart from the original non-streaming gateway timeout (#5861).
        //
        // 日本語
        // ストリーミング中の失敗に印を付け、運用担当が
        // 元の非ストリーミングのゲートウェイタイムアウトと区別できるようにします（#5861）。
        `Error generating text content via API${stream ? ' [streaming]' : ''}.`,
        contents,
        'generateText-api',
      );
      throw new Error(
        `Failed to generate text content${promptId ? ` (${promptId})` : ''}: ${getErrorMessage(error)}`,
        { cause: error },
      );
    }
  }

  async generateEmbedding(texts: string[]): Promise<number[][]> {
    if (!texts || texts.length === 0) {
      return [];
    }
    const embedModelParams: EmbedContentParameters = {
      model: this.config.getEmbeddingModel(),
      contents: texts,
    };

    const embedContentResponse =
      await this.contentGenerator.embedContent(embedModelParams);
    if (
      !embedContentResponse.embeddings ||
      embedContentResponse.embeddings.length === 0
    ) {
      throw new Error('No embeddings found in API response.');
    }

    if (embedContentResponse.embeddings.length !== texts.length) {
      throw new Error(
        `API returned a mismatched number of embeddings. Expected ${texts.length}, got ${embedContentResponse.embeddings.length}.`,
      );
    }

    return embedContentResponse.embeddings.map((embedding, index) => {
      const values = embedding.values;
      if (!values || values.length === 0) {
        throw new Error(
          `API returned an empty embedding for input text at index ${index}: "${texts[index]}"`,
        );
      }
      return values;
    });
  }

  /**
   * Resolve the ContentGenerator and retry authType for a request targeting
   * a specific model.
   *
   * When the requested model matches the main session model, returns the
   * constructor-injected generator and the main session's authType. When it
   * differs (e.g. a fast model on a different provider), constructs and caches
   * a per-model generator with that provider's auth, baseUrl, sampling, and
   * extra_body settings — and reports the target provider as the retry
   * authType so quota detection and provider-specific retry logic line up.
   *
   * Falls back to the main generator when the target model is not registered
   * or generator creation fails (e.g. tests without full auth setup).
   *
   * 日本語
   * 特定のモデルを対象とするリクエストの ContentGenerator と、再試行用の authType を解決します。
   * 要求したモデルがメインセッションと同じなら、コンストラクターで渡されたジェネレーターとセッションの authType を返します。別のプロバイダーの高速モデルなど、メインと異なる場合は、そのプロバイダーの認証、baseUrl、サンプリング、extra_body の設定でモデル固有のジェネレーターを作成・キャッシュします。クォータの判定とプロバイダー固有の再試行処理が一致するよう、対象のプロバイダーを再試行用の authType として返します。
   * 対象モデルが未登録の場合や、認証設定が揃わないテストなどで構築に失敗した場合は、メインのジェネレーターへフォールバックします。
   */
  async resolveForModel(
    model: string,
    opts?: ModelRoutingOptions,
  ): Promise<ResolvedGeneratorForModel> {
    const requested = splitModelBaseUrl(model);
    const selector = this.resolveModelSelector(requested.model);
    const requestModel =
      selector?.modelId ?? this.config.getModel() ?? requested.model;
    const mainModel = this.config.getModel() ?? requested.model;
    const mainGeneratorConfig = this.config.getContentGeneratorConfig();
    const mainAuthType = mainGeneratorConfig?.authType;
    const mainBaseUrl = mainGeneratorConfig?.baseUrl;
    const mainRetryErrorCodes = mainGeneratorConfig?.retryErrorCodes;
    const matchesMainBaseUrl =
      requested.baseUrl === undefined || requested.baseUrl === mainBaseUrl;

    if (
      requestModel === mainModel &&
      (!selector?.authType || selector.authType === mainAuthType) &&
      matchesMainBaseUrl
    ) {
      // The default URL can be shared by an implicit row and an explicit one.
      //
      // 日本語
      // 暗黙の設定行と、明示した設定行が同じ既定 URL を使う場合があります。
      const pinnedModel =
        opts?.isolatedRoute && requested.baseUrl !== undefined
          ? this.resolveModelAcrossAuthTypes(
              requested.model,
              selector,
              requested.baseUrl,
            )
          : undefined;
      const matchesRegistryPin =
        !pinnedModel ||
        (pinnedModel.registryBaseUrl ?? null) ===
          ('reasoningRouteBaseUrl' in mainGeneratorConfig
            ? mainGeneratorConfig.reasoningRouteBaseUrl
            : this.config.getCurrentModelRegistryBaseUrl?.());
      if (matchesRegistryPin) {
        return {
          contentGenerator: this.getCurrentContentGenerator(),
          contentGeneratorConfig: mainGeneratorConfig,
          retryAuthType: mainAuthType,
          retryErrorCodes: mainRetryErrorCodes,
          model: requestModel,
        };
      }
    }

    const { contentGenerator, contentGeneratorConfig } =
      await this.createRuntimeViewForModel(
        requested.model,
        selector,
        requested.baseUrl,
        opts,
      );
    const resolvedModel = this.resolveModelAcrossAuthTypes(
      requested.model,
      selector,
      requested.baseUrl,
    );
    const retryAuthType =
      resolvedModel?.authType ?? mainAuthType ?? AuthType.USE_OPENAI;
    const retryErrorCodes =
      resolvedModel?.generationConfig?.retryErrorCodes ?? mainRetryErrorCodes;
    const targetModel = resolvedModel?.id ?? requestModel;
    // `contentGeneratorConfig` is built from `{ ...parentConfig }` and
    // `applyResolvedModelConfig` overwrites `contextWindowSize` only when the
    // registry declares one, so for a same-provider target it carries the
    // *session* model's window. Resolve the window against the target instead.
    // The session value stays authoritative only on the fallback route, where
    // the session generator really is the one sending the request — detected
    // by identity, since that fallback hands back the very object
    // `mainGeneratorConfig` was read from.
    //
    // 日本語
    // contentGeneratorConfig は { ...parentConfig } から構築します。
    // applyResolvedModelConfig が contextWindowSize を上書きするのは、
    // レジストリに明示的な指定がある場合だけです。
    // 同じプロバイダーの別モデルではセッションモデルの値が残るため、対象モデルのウィンドウを解決します。
    // セッションの値を使うのは、実際にセッションのジェネレーターが送信するフォールバック経路だけです。
    // フォールバックは、mainGeneratorConfig の読み取り元と
    // 同じオブジェクトを返します。
    // その同一性でフォールバックを判定します。
    const fellBackToSessionGenerator =
      contentGeneratorConfig === mainGeneratorConfig;

    return {
      contentGenerator,
      contentGeneratorConfig,
      retryAuthType,
      retryErrorCodes,
      model: targetModel,
      contextWindowSize: fellBackToSessionGenerator
        ? undefined
        : (resolvedModel?.generationConfig?.contextWindowSize ??
          tokenLimit(targetModel, 'input')),
    };
  }

  /**
   * Drop cached per-model ContentGenerators. Called on session reset so that
   * the next side query picks up updated provider settings.
   *
   * 日本語
   * モデル別の ContentGenerator のキャッシュを消去します。
   * セッションのリセット時に呼び出し、次の補助クエリで更新済みのプロバイダー設定を使用します。
   */
  clearPerModelGeneratorCache(): void {
    this.perModelGeneratorCache.clear();
  }

  /**
   * Resolve a model across all authTypes. Handles the case where the target
   * model is registered under a different authType than the main model
   * (e.g. main=QWEN_OAUTH, fast=USE_ANTHROPIC).
   *
   * 日本語
   * すべての authType を横断してモデルを解決します。
   * たとえばメインが QWEN_OAUTH で高速モデルが USE_ANTHROPIC のように、対象モデルがメインと異なる authType に登録されている場合にも対応します。
   */
  private resolveModelAcrossAuthTypes(
    model: string,
    selector: ResolvedModelId | undefined,
    modelBaseUrl?: string,
  ): ResolvedModelConfig | undefined {
    const modelsConfig = this.config.getModelsConfig?.();
    if (!modelsConfig) return undefined;
    if (!selector) return undefined;
    const modelId = selector.modelId;
    const getResolvedModel = (authType: AuthType) =>
      modelBaseUrl === undefined
        ? modelsConfig.getResolvedModel(authType, modelId)
        : modelsConfig.getResolvedModel(authType, modelId, modelBaseUrl);

    if (selector.authType) {
      return getResolvedModel(selector.authType);
    }

    const allAuthTypes: AuthType[] = [
      AuthType.QWEN_OAUTH,
      AuthType.USE_OPENAI,
      AuthType.USE_VERTEX_AI,
      AuthType.USE_ANTHROPIC,
      AuthType.USE_GEMINI,
    ];

    const mainAuthType = this.config.getContentGeneratorConfig()?.authType;
    if (mainAuthType) {
      const resolved = getResolvedModel(mainAuthType);
      if (resolved) return resolved;
    }

    for (const authType of allAuthTypes) {
      if (authType === mainAuthType) continue;
      const resolved = getResolvedModel(authType);
      if (resolved) return resolved;
    }

    return undefined;
  }

  private async createRuntimeViewForModel(
    model: string,
    selector: ResolvedModelId | undefined,
    modelBaseUrl?: string,
    opts?: ModelRoutingOptions,
  ): Promise<RuntimeContentGeneratorView> {
    const { isolatedRoute = false } = opts ?? {};
    const failClosed = opts?.failClosed || isolatedRoute;
    const routeKey = selector
      ? modelBaseUrl === undefined
        ? `${selector.authType ?? ''}:${selector.modelId}`
        : `${selector.authType ?? ''}:${selector.modelId}\0${modelBaseUrl}`
      : model;
    const cacheKey = isolatedRoute ? `isolated\0${routeKey}` : routeKey;
    const cached = this.perModelGeneratorCache.get(cacheKey);
    const normalizeGeneratorError = (err: unknown) =>
      err instanceof Error
        ? err
        : new Error(
            `Failed to create content generator for model "${model}": ${String(err)}`,
          );
    const fallbackAfterGeneratorError = (
      err: unknown,
    ): RuntimeContentGeneratorView => {
      if (failClosed) throw normalizeGeneratorError(err);
      debugLogger.warn(
        `Failed to create content generator for model "${model}", falling back to main generator.`,
        err instanceof Error ? err.message : String(err),
      );
      return {
        contentGenerator: this.getCurrentContentGenerator(),
        contentGeneratorConfig: this.config.getContentGeneratorConfig(),
      };
    };
    if (cached) return cached.catch(fallbackAfterGeneratorError);

    const resolvedModel = this.resolveModelAcrossAuthTypes(
      model,
      selector,
      modelBaseUrl,
    );

    if (!resolvedModel) {
      // failClosed callers (vision bridge) must NOT silently run on the main
      // generator — that would send image payloads to the text-only primary.
      //
      // 日本語
      // 画像を扱う橋渡しなど failClosed を使う呼び出し元は、メインのジェネレーターに黙って切り替えません。
      // 画像のペイロードがテキスト専用の主ジェネレーターへ送られるのを防ぎます。
      if (failClosed) {
        const baseUrlMessage =
          modelBaseUrl === undefined ? '' : ` at baseUrl "${modelBaseUrl}"`;
        throw new Error(
          `Model "${model}"${baseUrlMessage} is not registered across any auth type; ` +
            `refusing to fall back to the main generator.`,
        );
      }
      debugLogger.warn(
        `Model "${model}" not found in registry across all authTypes, falling back to main generator.`,
      );
      // Do not cache the fallback: getCurrentContentGenerator() reads the
      // runtime view from AsyncLocalStorage, which can differ between calls
      // (e.g. inside a subagent vs. on the main session). Caching here would
      // pin the first-call view's generator under this selector key.
      //
      // 日本語
      // フォールバックはキャッシュしません。getCurrentContentGenerator() は、
      // 呼び出しごとに異なる場合があるランタイムビューを AsyncLocalStorage から読み取ります。
      // たとえばサブエージェントとメインセッションでは異なる値を返します。
      // キャッシュすると最初のビューのジェネレーターが、この指定のキーに固定されてしまいます。
      return {
        contentGenerator: this.getCurrentContentGenerator(),
        contentGeneratorConfig: this.config.getContentGeneratorConfig(),
      };
    }

    if (isolatedRoute && resolvedModel.visionOnly) {
      throw new Error(
        `Vision-only model '${resolvedModel.id}' cannot be used for a text completion`,
      );
    }
    const generatorPromise = Promise.resolve()
      .then(async () => {
        const targetModel = resolvedModel.id ?? selector?.modelId ?? model;
        const targetConfig = buildAgentContentGeneratorConfig(
          this.config,
          targetModel,
          {
            authType: resolvedModel.authType,
            apiKey: resolvedModel.envKey
              ? (process.env[resolvedModel.envKey] ?? undefined)
              : undefined,
            baseUrl: resolvedModel.baseUrl,
            ...(isolatedRoute && {
              isolatedRoute,
              registryBaseUrl: resolvedModel.registryBaseUrl ?? null,
            }),
          },
        );
        if (resolvedModel.capabilities?.vision) {
          targetConfig.modalities = {
            ...targetConfig.modalities,
            image: true,
          };
        }
        if (isolatedRoute && resolvedModel.authType === AuthType.QWEN_OAUTH) {
          targetConfig.apiKey = QWEN_OAUTH_TOKEN_PLACEHOLDER;
        }
        return {
          contentGenerator: isolatedRoute
            ? await createContentGenerator(targetConfig, this.config, true)
            : await createContentGenerator(targetConfig, this.config),
          contentGeneratorConfig: targetConfig,
        };
      })
      .catch((err: unknown) => {
        if (this.perModelGeneratorCache.get(cacheKey) === generatorPromise) {
          this.perModelGeneratorCache.delete(cacheKey);
        }
        throw normalizeGeneratorError(err);
      });

    this.perModelGeneratorCache.set(cacheKey, generatorPromise);
    return generatorPromise.catch(fallbackAfterGeneratorError);
  }

  private resolveModelSelector(model: string): ResolvedModelId | undefined {
    return resolveModelId(model, buildModelIdContext(this.config));
  }
}
