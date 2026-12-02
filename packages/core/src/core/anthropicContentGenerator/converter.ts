/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  Candidate,
  CallableTool,
  Content,
  ContentListUnion,
  ContentUnion,
  FunctionResponse,
  GenerateContentParameters,
  Part,
  PartUnion,
  Tool,
  ToolListUnion,
} from '@google/genai';
import { FinishReason, GenerateContentResponse } from '@google/genai';
import { buildAnthropicUsageMetadata } from './usage.js';
import type Anthropic from '@anthropic-ai/sdk';
import { safeJsonParse } from '../../utils/safeJsonParse.js';
import {
  convertSchema,
  type SchemaComplianceMode,
} from '../../utils/schemaConverter.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { normalizeMcpToolName } from '../../utils/tool-name-utils.js';
import { isResponsesReasoningSignature } from '../../utils/thoughtUtils.js';
import { trailingReattachPartCount } from '../../services/image-payload-references.js';

// 【補足】このファイルの役割: Gemini 形式（@google/genai の Content/Part）で表現された
// 会話履歴・ツール定義を Anthropic Messages API の形式（messages / system / tools）へ変換し、
// 逆に Anthropic の応答（Message）を Gemini 形式の GenerateContentResponse に戻す変換器。
// - 主な呼び出し元: ./anthropicContentGenerator.ts の AnthropicContentGenerator
//   （buildRequest() で convertLlmRequestToAnthropic() / convertLlmToolsToAnthropic()、
//    非ストリーミング応答で convertAnthropicResponseToLlm()、ストリーミング終了時に
//    mapAnthropicFinishReasonToLlm() 等を呼ぶ）。
// - 扱う主な論点: 思考ブロック（thinking / redacted_thinking）と署名（signature）の整合、
//   tool_use と tool_result の対応付け（ID のサニタイズ、孤立呼び出しの除去）、
//   連続する同一ロールのメッセージの結合、プロンプトキャッシュ（cache_control）の付与位置と TTL。
// - Anthropic API は形式に厳格で、少しでも崩れると HTTP 400 になるため、多数の「修復パス」を
//   決まった順序で適用している（convertLlmRequestToAnthropic() のコメント参照）。
// OpenAI 互換側の同等処理は packages/core/src/core/openaiContentGenerator/converter.ts にある。
type AnthropicMessageParam = Anthropic.MessageParam;
// `scope: 'global'` is sent under the `prompt-caching-scope-2026-01-05` beta
// to extend prompt caching across sessions (rather than the default
// per-session ephemeral scope). The Anthropic SDK types we depend on still
// model `cache_control` as `{ type: 'ephemeral' }` only, so we widen the
// shape here for the fields where we actually attach it (tool params and
// the system text block).
//
// `ttl` is the Anthropic spec's extended-cache-tier field
// (`ttl?: '5m' | '1h'`). Anthropic's current docs describe the 1h tier as
// GA with no beta requirement; `extended-cache-ttl-2025-04-11` is sent
// defensively for older Anthropic-compatible backends that may still gate
// the field on it (see `hasExtendedCacheTtlOnWire` in
// anthropicContentGenerator.ts). Omitting `ttl` means the spec default
// (5m). It composes freely with `scope`: the two are independent and
// Anthropic accepts both on the same cache_control entry.
//
// 日本語
// `scope: 'global'` は `prompt-caching-scope-2026-01-05` ベータの下で送られ、プロンプトキャッシュを
// （既定のセッション単位の ephemeral スコープではなく）セッションをまたいで有効にする。
// 依存している Anthropic SDK の型はまだ `cache_control` を `{ type: 'ephemeral' }` としか
// 定義していないため、実際に付与する箇所（ツールのパラメータと system テキストブロック）向けに
// ここで型を広げている。
//
// `ttl` は Anthropic 仕様の延長キャッシュ枠用フィールド（`ttl?: '5m' | '1h'`）。Anthropic の現行
// ドキュメントでは 1 時間枠は GA（一般提供）でベータ指定は不要だが、まだこのベータでフィールドを
// 制限している可能性のある古い Anthropic 互換バックエンド向けに、`extended-cache-ttl-2025-04-11` を
// 防御的に送っている（anthropicContentGenerator.ts の `hasExtendedCacheTtlOnWire` 参照）。
// `ttl` を省略すると仕様の既定値（5 分）になる。`scope` とは独立しており自由に組み合わせられ、
// Anthropic は同じ cache_control エントリに両方が付いていても受け付ける。
// 【補足】以下の `Anthropic.Tool & { cache_control?: ... }` は交差型で SDK の型に項目を追加している。
type AnthropicCacheControl = {
  type: 'ephemeral';
  scope?: 'global';
  ttl?: '5m' | '1h';
};
type AnthropicToolParam = Anthropic.Tool & {
  cache_control?: AnthropicCacheControl;
};
type AnthropicTextBlockParam = Anthropic.TextBlockParam & {
  cache_control?: AnthropicCacheControl;
};
type AnthropicContentBlockParam = Anthropic.ContentBlockParam;

// 【補足】タグ付きデバッグロガー。アクティブなデバッグログセッションがあるときだけファイルに書き出す（utils/debugLogger.ts）。
const debugLogger = createDebugLogger('AnthropicConverter');

/**
 * Internal token for "how long should a cache anchor live?", resolved from
 * `ContentGeneratorConfig.cacheRetention` (settings.json:
 * `model.generationConfig.cacheRetention`), threaded into the converter
 * per-call alongside `enableCacheControl`/`useGlobalCacheScope`.
 *
 * `'ephemeral'` (default) omits `ttl` on the wire — spec default is 5m.
 * `'1h'` requests the extended cache tier (`ttl: '1h'`) unconditionally --
 * live verification against the Anthropic Messages API found every
 * currently-active model (Haiku 4.5 through Opus 4.8 and Sonnet 5) accepts
 * it, so there is no known model-specific allowlist to gate on. If a future
 * model rejects it, the 400 from Anthropic surfaces directly to the caller
 * rather than being silently masked by an incomplete allowlist.
 *
 * 日本語
 * 「キャッシュアンカーをどれだけ保持するか」を表す内部トークン。
 * `ContentGeneratorConfig.cacheRetention`（settings.json の
 * `model.generationConfig.cacheRetention`）から解決され、呼び出しごとに
 * `enableCacheControl`/`useGlobalCacheScope` と一緒に変換器へ渡される。
 *
 * `'ephemeral'`（既定）は通信上 `ttl` を省略する（仕様の既定は 5 分）。
 * `'1h'` は無条件に延長キャッシュ枠（`ttl: '1h'`）を要求する。Anthropic Messages API に対する
 * 実機検証で、現在稼働中のすべてのモデル（Haiku 4.5 から Opus 4.8、Sonnet 5 まで）が受け付けると
 * 確認できたため、モデル別の許可リストで制限する根拠がない。将来のモデルが拒否した場合は、
 * 不完全な許可リストで黙って隠すのではなく、Anthropic の 400 がそのまま呼び出し側に伝わる。
 */
export type CacheRetention = 'ephemeral' | '1h';

/**
 * Per-anchor override of {@link CacheRetention}. Keys are the three cache
 * anchors this converter places `cache_control` on — the system text
 * block, the last tool definition, and the trailing user message (a
 * single anchor; this converter marks only one trailing user message with
 * cache_control, not a sliding multi-turn window). Missing keys inherit
 * the top-level retention.
 *
 * These render on the wire in a fixed order — `tool` -> `system` ->
 * `user.last` — and Anthropic requires cache entries with a longer TTL to
 * appear before shorter ones. Resolution (see `resolveCacheRetention`)
 * normalizes for this automatically: setting one anchor to `'1h'`
 * promotes every anchor before it on the wire to `'1h'` as well, so any
 * combination of overrides here produces a legal request body.
 *
 * 日本語
 * {@link CacheRetention} のアンカー別上書き。キーはこの変換器が `cache_control` を付ける
 * 3 つのキャッシュアンカー: system テキストブロック、最後のツール定義、末尾のユーザーメッセージ
 * （単一アンカー。この変換器が cache_control を付けるのは末尾のユーザーメッセージ 1 つだけで、
 * 複数ターンにまたがるスライディングウィンドウではない）。存在しないキーはトップレベルの保持期間を引き継ぐ。
 *
 * これらは通信上 `tool` -> `system` -> `user.last` の固定順で並び、Anthropic は TTL の長い
 * キャッシュエントリが短いものより前に来ることを要求する。解決処理（`resolveCacheRetention` 参照）は
 * これを自動で正規化する: あるアンカーを `'1h'` にすると、通信上それより前のアンカーもすべて
 * `'1h'` に引き上げられるため、ここでどんな上書きの組み合わせを指定しても正しいリクエストになる。
 */
export type CacheRetentionByBlock = Partial<
  Record<'system' | 'tool' | 'user.last', CacheRetention>
>;

// 【補足】convertLlmRequestToAnthropic() の挙動を切り替えるオプション群。
// 呼び出し側（anthropicContentGenerator.ts の buildRequest()）が、接続先（本家 API /
// DeepSeek / 各種プロキシ）とモデル世代（4.6+ の adaptive thinking か否か）に応じて組み合わせを決める。
// 大半は「思考ブロックの整形」と「プロンプトキャッシュ」の 2 系統に分かれる。
export interface ConvertLlmRequestToAnthropicOptions {
  /**
   * On every assistant turn, fill in `signature: ''` on any `thinking` block
   * that lacks the required `signature` field. Preserves the original
   * `thinking` text. Common case: cross-provider history where non-Anthropic
   * generators (OpenAI / Gemini / agent-runtime) only set `thought: true`,
   * or `redacted_thinking` blocks that lost their `data` field through the
   * Gemini-Part round trip.
   *
   * 日本語
   * すべての assistant ターンで、必須の `signature` フィールドを持たない `thinking` ブロックに
   * `signature: ''` を補う。元の `thinking` テキストは保持する。典型例: Anthropic 以外のジェネレーター
   * （OpenAI / Gemini / agent-runtime）が `thought: true` しか設定しないプロバイダー横断の履歴や、
   * Gemini Part への往復変換で `data` フィールドを失った `redacted_thinking` ブロック。
   */
  normalizeAssistantThinkingSignature?: boolean;
  /**
   * Same `signature: ''` fill as `normalizeAssistantThinkingSignature`, for
   * the non-DeepSeek, non-4.6 Anthropic-compatible proxy quadrant: strict
   * backends (verified against SGLang v0.5.19, #11772; llama.cpp/vLLM
   * expected to behave the same but untested) reject a `thinking` block
   * that carries no `signature` field at all (HTTP 400, e.g. SGLang
   * `thinking.signature`) while accepting an empty signature. The repaired
   * blocks come from history, so the caller does not gate this on the
   * outgoing `thinking` parameter. The caller gates it off 4.6+ adaptive
   * models (whose unsigned blocks are owned by
   * `dropUnsignedAssistantThinking`) and off native base URLs, so the two
   * passes stay disjoint. Native requests remove unsigned thinking instead.
   * https://github.com/QwenLM/qwen-code/issues/11772
   *
   * 日本語
   * `normalizeAssistantThinkingSignature` と同じ `signature: ''` 補完を、「DeepSeek でも 4.6 系でもない
   * Anthropic 互換プロキシ」の区分に対して行う。厳格なバックエンド（SGLang v0.5.19 で検証済み #11772。
   * llama.cpp/vLLM も同様と見込まれるが未検証）は `signature` フィールドが全くない `thinking` ブロックを
   * 拒否する（HTTP 400、例: SGLang の `thinking.signature`）一方、空の署名は受け付ける。修復対象の
   * ブロックは履歴由来なので、呼び出し側は送信する `thinking` パラメータの有無でこれを制御しない。
   * 呼び出し側は 4.6+ の adaptive モデル（署名なしブロックは `dropUnsignedAssistantThinking` が担当）と
   * 本家 base URL ではこれをオフにするため、2 つのパスは重ならない。本家へのリクエストでは
   * 署名なしの thinking は補完でなく削除される。
   */
  fillUnsignedThinkingSignature?: boolean;
  /**
   * Remove assistant thinking blocks whose opaque signature is missing or
   * empty. Completed turns can safely omit thinking during replay. The active
   * tool loop fails instead because Claude requires all of its thinking blocks
   * to be passed back complete and unmodified.
   *
   * 日本語
   * 不透明な署名（opaque signature）が欠落または空の assistant の thinking ブロックを削除する。
   * 完了済みのターンなら再送時に thinking を省いても安全。実行中のツールループでは失敗させる
   * （Claude はそのループの thinking ブロックをすべて完全・無改変のまま返すことを要求するため）。
   */
  dropUnsignedAssistantThinking?: boolean;
  /**
   * Preserve foreign Responses reasoning summaries as text on adaptive proxies.
   * adaptive プロキシ上で、他プロバイダー（OpenAI Responses API）由来の推論サマリーをテキストとして残す。
   */
  demoteForeignThoughtToText?: boolean;
  /**
   * On assistant turns containing `tool_use` but lacking any thinking block,
   * prepend a synthetic empty thinking block. Required by DeepSeek's
   * anthropic-compatible API when thinking mode is enabled — without this,
   * follow-up requests fail with HTTP 400 ("The content[].thinking in the
   * thinking mode must be passed back to the API.").
   *
   * Pair with `normalizeAssistantThinkingSignature` so that any
   * signature-less `thinking` block already present is normalized (filled
   * with `signature: ''`) before this pass runs. After normalization the
   * block has a valid `signature` and is treated as already-satisfying, so
   * no synthetic block is prepended and the original thinking text is
   * preserved on the wire.
   *
   * Must be gated on the same per-request condition that emits the
   * top-level `thinking` config so disabled-thinking requests don't ship
   * stray thinking blocks. https://github.com/QwenLM/qwen-code/issues/3786
   *
   * 日本語
   * `tool_use` を含むが thinking ブロックを持たない assistant ターンの先頭に、合成した空の thinking
   * ブロックを追加する。thinking モード有効時の DeepSeek の Anthropic 互換 API で必須で、これがないと
   * 後続リクエストが HTTP 400（"The content[].thinking in the thinking mode must be passed back to the API."）
   * で失敗する。
   *
   * `normalizeAssistantThinkingSignature` と組み合わせて使い、既存の署名なし `thinking` ブロックが
   * このパスより前に正規化（`signature: ''` を補完）されるようにする。正規化後のブロックは有効な
   * `signature` を持つので条件を満たしているとみなされ、合成ブロックは追加されず、元の思考テキストが
   * そのまま送られる。
   *
   * トップレベルの `thinking` 設定を出すのと同じリクエスト単位の条件で制御しなければならない。
   * そうしないと thinking 無効のリクエストに余計な thinking ブロックが混ざる。
   */
  injectThinkingOnToolUseTurns?: boolean;
  /**
   * Strip thinking and redacted_thinking blocks from assistant messages.
   * Used to keep DeepSeek requests consistent when thinking mode is off but
   * session history still carries `thought: true` parts (e.g. side-queries
   * spawned with `thinkingConfig.includeThoughts: false`).
   *
   * 日本語
   * assistant メッセージから thinking と redacted_thinking ブロックを取り除く。thinking モードが
   * オフなのにセッション履歴に `thought: true` のパートが残っている場合（例:
   * `thinkingConfig.includeThoughts: false` で起動された副問い合わせ）に、DeepSeek への
   * リクエストの整合性を保つために使う。
   */
  stripAssistantThinking?: boolean;
  /**
   * Ensure every assistant message that carries a `tool_use` block starts
   * with its first contiguous thinking/redacted-thinking run. Anthropic
   * manual extended thinking requires an assistant turn in a tool loop to
   * begin with thinking; adaptive thinking does not. Gate this on the
   * outgoing request's actual `thinking.type === 'enabled'` mode so adaptive
   * histories keep their exact chronological block order.
   *
   * Applies to prior turns as well as the current one -- see
   * `ensureLeadingThinkingOnToolUseAssistantMessages` for why scoping it to
   * the latest message both misses the #3786 shape one turn later and breaks
   * the prompt cache on every request.
   *
   * 日本語
   * `tool_use` ブロックを持つすべての assistant メッセージが、最初の連続した
   * thinking/redacted_thinking の並びで始まるようにする。Anthropic の手動 extended thinking
   * （manual モード）では、ツールループ内の assistant ターンは thinking で始まる必要があるが、
   * adaptive thinking では不要。送信するリクエストの実際の `thinking.type === 'enabled'` で制御し、
   * adaptive の履歴はブロックの時系列順をそのまま保つようにする。
   *
   * 現在のターンだけでなく過去のターンにも適用する。最新メッセージだけに限定すると、1 ターン後に
   * #3786 の形を見逃すうえ、毎リクエストでプロンプトキャッシュが壊れる理由は
   * `ensureLeadingThinkingOnToolUseAssistantMessages` を参照。
   */
  ensureLeadingAssistantThinking?: boolean;
  /**
   * Strip a trailing assistant message that would otherwise be sent as an
   * "assistant-turn prefill" (a request whose final message has
   * `role: 'assistant'`). Anthropic Opus/Sonnet 4.6+ (and every 5.x
   * family — Fable 5, Mythos 5, …) reject prefill outright:
   *
   *   "This model does not support assistant message prefill. The
   *    conversation must end with a user message."
   *
   * Per Anthropic's own migration guidance this is a model-generation
   * change, not a backend quirk — it 400s identically on the native API,
   * Vertex AI, and Bedrock for every 4.6+ model.
   *
   * A trailing assistant message reaches the converter when Gemini history
   * ends on a model turn with no follow-up (e.g. context-window trimming
   * drops the next user turn, or a subagent's transcript is replayed
   * mid-turn). Two cases are handled:
   *   - The trailing assistant message is empty/whitespace-only (a
   *     leftover prefill artifact with no real content) — drop it.
   *   - The trailing assistant message carries real content (text,
   *     tool_use, thinking) — keep it in history but append a synthetic
   *     user turn so the request satisfies "must end with a user message"
   *     without discarding anything the model already said.
   *
   * Only meaningful when the active model requires adaptive thinking
   * (Claude 4.6+); older models accept prefill on every backend, so this
   * should be gated on `modelSupportsAdaptiveThinking()` in the caller.
   *
   * 日本語
   * 「assistant ターンのプリフィル（prefill）」（最後のメッセージが `role: 'assistant'` のリクエスト）
   * として送られてしまう末尾の assistant メッセージを取り除く。Anthropic Opus/Sonnet 4.6+
   * （および 5.x の全ファミリー — Fable 5, Mythos 5, …）はプリフィルを一切拒否する:
   *
   *   "This model does not support assistant message prefill. The
   *    conversation must end with a user message."
   *
   * Anthropic 自身の移行ガイドによれば、これはモデル世代による変更でバックエンドの癖ではない。
   * 4.6+ のすべてのモデルで、本家 API、Vertex AI、Bedrock のいずれでも同じく 400 になる。
   *
   * 末尾が assistant のメッセージが変換器に届くのは、Gemini 履歴が後続のないモデルターンで終わる場合
   * （例: コンテキストウィンドウの切り詰めで次のユーザーターンが落ちた、サブエージェントの
   * トランスクリプトがターン途中で再生された）。次の 2 ケースを扱う:
   *   - 末尾の assistant メッセージが空/空白のみ（実内容のないプリフィルの残骸）— 削除する。
   *   - 末尾の assistant メッセージが実内容（テキスト、tool_use、thinking）を持つ — 履歴には残し、
   *     合成のユーザーターンを追加して、モデルが既に述べた内容を捨てずに
   *     「ユーザーメッセージで終わる」条件を満たす。
   *
   * 現在のモデルが adaptive thinking を必要とする（Claude 4.6+）場合にのみ意味がある。古いモデルは
   * どのバックエンドでもプリフィルを受け付けるため、呼び出し側で `modelSupportsAdaptiveThinking()`
   * により制御すべき。
   */
  stripTrailingAssistantPrefill?: boolean;
  /**
   * Per-call override for `enableCacheControl`. Falls back to the value
   * captured at construction. The generator passes the live
   * `contentGeneratorConfig.enableCacheControl` here so a hot
   * `Config.setModel()` flip is reflected on the next request — otherwise
   * the converter's body-side `cache_control` and the generator's
   * per-request `prompt-caching-scope-2026-01-05` beta header (which reads
   * the live config directly) can disagree.
   *
   * 日本語
   * `enableCacheControl` の呼び出し単位の上書き。未指定なら生成時に取り込んだ値にフォールバックする。
   * ジェネレーターは現在の `contentGeneratorConfig.enableCacheControl` をここに渡すので、
   * `Config.setModel()` による実行中の切り替えが次のリクエストに反映される。そうしないと、変換器が
   * ボディに付ける `cache_control` と、ジェネレーターがリクエストごとに付ける
   * `prompt-caching-scope-2026-01-05` ベータヘッダー（現在の設定を直接読む）が食い違い得る。
   */
  enableCacheControl?: boolean;
  /**
   * When `true`, emit `cache_control: { type: 'ephemeral', scope: 'global' }`
   * on the system text and last tool entry so prefixes cache across
   * sessions; when `false` (or omitted), emit the SDK-standard per-session
   * shape `{ type: 'ephemeral' }`, which is what every caller passes unless
   * the user explicitly opted in (issue #15039). Must be a strict subset of
   * `enableCacheControl` (no scope without a cache_control entry to
   * attach it to) and should mirror the generator's
   * `prompt-caching-scope-2026-01-05` beta-header gate — both ship
   * together or neither, so anthropic-compatible backends without
   * cross-session caching support don't see an unrecognized scope field.
   *
   * 日本語
   * `true` のとき、system テキストと最後のツールに
   * `cache_control: { type: 'ephemeral', scope: 'global' }` を付け、先頭部分をセッション横断で
   * キャッシュさせる。`false`（または省略）のときは SDK 標準のセッション単位の形
   * `{ type: 'ephemeral' }` を付ける。ユーザーが明示的にオプトインしない限り、すべての呼び出し側は
   * こちらを渡す（issue #15039）。`enableCacheControl` の真部分集合でなければならず（付ける先の
   * cache_control がなければ scope もない）、ジェネレーターの `prompt-caching-scope-2026-01-05`
   * ベータヘッダーの判定と一致させるべき。両方そろって送るか、どちらも送らないかにすることで、
   * セッション横断キャッシュ非対応の Anthropic 互換バックエンドに未知の scope フィールドを見せない。
   */
  useGlobalCacheScope?: boolean;
  /**
   * The cross-session-stable prefix of the system prompt (everything the
   * client assembles before appending the managed auto-memory section).
   * When it exactly matches the beginning of the
   * request's system text and a suffix follows, the system prompt is split
   * into two text blocks with one cache breakpoint each, making the stable
   * prefix independently cacheable. No match (subagent prompts, stale
   * prefix) falls back to the single-block layout — fail-open, never worse
   * than before. Only meaningful when `enableCacheControl` is on.
   *
   * 日本語
   * システムプロンプトのうち、セッションをまたいで安定している先頭部分（クライアントが、管理対象の
   * 自動メモリ（auto-memory）セクションを追加する前に組み立てた部分すべて）。これがリクエストの
   * system テキストの先頭と完全一致し、かつ後ろに続きがある場合、システムプロンプトを 2 つの
   * テキストブロックに分け、それぞれにキャッシュブレークポイントを置く。こうして安定した先頭部分を
   * 独立してキャッシュ可能にする。一致しない場合（サブエージェントのプロンプト、古い prefix）は
   * 単一ブロックの配置にフォールバックする — フェイルオープンで、以前より悪くなることはない。
   * `enableCacheControl` が有効なときのみ意味がある。
   */
  staticSystemPrefix?: string;
  /**
   * Default Anthropic `cache_control` retention for every cache anchor
   * (system text, last tool, trailing user message) unless overridden
   * per-anchor by {@link cacheRetentionByBlock}. `'ephemeral'` (default)
   * omits `ttl` on the wire (spec default is 5m); `'1h'` requests the
   * extended cache tier. See {@link CacheRetention}.
   *
   * 日本語
   * すべてのキャッシュアンカー（system テキスト、最後のツール、末尾のユーザーメッセージ）に対する
   * Anthropic `cache_control` の既定保持期間。{@link cacheRetentionByBlock} でアンカー別に上書きされる。
   * `'ephemeral'`（既定）は通信上 `ttl` を省略（仕様の既定は 5 分）、`'1h'` は延長キャッシュ枠を要求する。
   */
  cacheRetention?: CacheRetention;
  /**
   * Per-anchor override of {@link cacheRetention}. See
   * {@link CacheRetentionByBlock}.
   * （{@link cacheRetention} のアンカー別上書き。{@link CacheRetentionByBlock} を参照。）
   */
  cacheRetentionByBlock?: CacheRetentionByBlock;
}

// 【補足】変換器本体。ジェネレーター 1 つにつき 1 インスタンス生成され、複数リクエストで使い回される
// （anthropicContentGenerator.ts のコンストラクタで new される）。
// Gemini → Anthropic: convertLlmRequestToAnthropic()（履歴・system）、convertLlmToolsToAnthropic()（ツール）
// Anthropic → Gemini: convertAnthropicResponseToLlm()（応答）、mapAnthropicFinishReasonToLlm()（終了理由）
export class AnthropicContentConverter {
  private schemaCompliance: SchemaComplianceMode;
  private enableCacheControl: boolean;
  /**
   * Per-request tool ID sanitization state (see {@link resolveToolUseId}).
   * The converter instance is long-lived across requests (constructed once
   * per generator), so this state is reset at the top of every
   * `convertLlmRequestToAnthropic` call rather than at construction.
   *
   * 日本語
   * リクエスト単位のツール ID サニタイズ用の状態（{@link resolveToolUseId} 参照）。
   * 変換器インスタンスは複数リクエストにわたって長生きする（ジェネレーターごとに 1 回生成）ため、
   * この状態は生成時ではなく毎回の `convertLlmRequestToAnthropic` 呼び出しの冒頭でリセットする。
   * 【補足】toolIdMap: 元の ID → Anthropic で許される形式に直した ID、usedToolIds: 衝突回避用の使用済み集合。
   */
  private readonly toolIdMap = new Map<string, string>();
  private readonly usedToolIds = new Set<string>();
  private generatedToolIdCounter = 0;

  constructor(
    // 【補足】_model は現在未使用（先頭の `_` は「意図的に未使用」の慣習で、lint 警告を避ける）。
    _model: string,
    schemaCompliance: SchemaComplianceMode = 'auto',
    enableCacheControl: boolean = true,
  ) {
    this.schemaCompliance = schemaCompliance;
    this.enableCacheControl = enableCacheControl;
  }

  // 【補足】Gemini 形式のリクエストを Anthropic の { system, messages } に変換するメインの入口。
  // 処理順（順序に意味があり、各コメントが理由を説明している）:
  // 1. ツール ID 状態をリセットし、systemInstruction をテキスト化、contents を messages に変換
  // 2. 思考ブロックの除去 / 署名補完 / 空 thinking の注入（オプションに応じて）
  // 3. 連続 assistant の結合 → 孤立した tool_use/tool_result の除去 → 再結合
  // 4. 署名なし thinking の削除 → 末尾プリフィルの除去 → 空テキスト thinking の削除
  // 5. 連続 user の結合、tool_use ターン先頭への thinking 配置
  // 6. 有効なら system と末尾ユーザーメッセージに cache_control を付与
  // 戻り値の system は、キャッシュ有効時はテキストブロック配列、無効時は文字列になる。
  convertLlmRequestToAnthropic(
    request: GenerateContentParameters,
    options: ConvertLlmRequestToAnthropicOptions = {},
  ): {
    system?: AnthropicTextBlockParam[] | string;
    messages: AnthropicMessageParam[];
  } {
    this.resetToolIdState();
    let messages: AnthropicMessageParam[] = [];

    const systemText = this.extractTextFromContentUnion(
      request.config?.systemInstruction,
    );

    this.processContents(
      request.contents,
      messages,
      !!options.demoteForeignThoughtToText,
    );

    if (options.stripAssistantThinking) {
      this.stripThinkingFromAssistantMessages(messages);
    }
    // Normalization runs before injection so non-compliant blocks are seen
    // as already-present (and not duplicated) by the injection pass. The
    // two flags share the same fill: normalize is the DeepSeek path,
    // fillUnsignedThinkingSignature is the non-DeepSeek proxy path.
    // 署名の正規化は注入より先に行う。こうすると注入パスは、仕様を満たさなかったブロックも
    // 「既に存在する」とみなし、重複して追加しない。2 つのフラグは同じ補完処理を共有する:
    // normalize は DeepSeek 用、fillUnsignedThinkingSignature は DeepSeek 以外のプロキシ用。
    if (
      options.normalizeAssistantThinkingSignature ||
      options.fillUnsignedThinkingSignature
    ) {
      this.fillMissingThinkingSignatures(messages);
    }
    if (options.injectThinkingOnToolUseTurns) {
      this.injectEmptyThinkingOnToolUseTurns(messages);
    }

    // Merge consecutive assistant messages and clean orphaned tool calls.
    // When the Gemini history has consecutive model turns (e.g. from
    // streaming chunk-level recording, max_tokens recovery, or adaptive
    // thinking splits), processContent emits one Anthropic message per
    // Content. The Anthropic API requires that tool_use blocks be
    // immediately followed by tool_result blocks in the next message —
    // consecutive assistant messages break this pairing and cause HTTP 400
    // "tool_use ids were found without tool_result blocks immediately
    // after". Mirrors the same functions in the OpenAI converter.
    //
    // 連続する assistant メッセージを結合し、孤立したツール呼び出しを除去する。
    // Gemini 履歴に連続したモデルターンがある場合（例: ストリーミングのチャンク単位の記録、
    // max_tokens からの回復、adaptive thinking による分割）、processContent は Content ごとに
    // 1 つの Anthropic メッセージを出力する。Anthropic API は tool_use ブロックの直後のメッセージに
    // tool_result ブロックが来ることを要求するので、連続した assistant メッセージはこの対応を壊し、
    // HTTP 400 "tool_use ids were found without tool_result blocks immediately after" を引き起こす。
    // OpenAI 変換器の同名関数と同じ処理。
    // 【補足】除去で隣接関係が変わり得るため、結合 → 除去 → 再結合の順に 2 回結合している。
    messages = mergeConsecutiveAssistantMessages(messages);
    messages = cleanOrphanedToolCalls(messages);
    messages = mergeConsecutiveAssistantMessages(messages);
    // Must run BEFORE dropEmptyTextThinkingBlocks: dropUnsignedThinking...
    // throws when an unsigned thinking block belongs to a turn that's part
    // of an unbroken, still-active tool_use/tool_result chain reaching the
    // end of history -- invalid replay that should fail loudly rather
    // than silently continue. An empty-text thinking block with no
    // signature is unsigned by this same definition; if the empty-text
    // guard ran first it would delete the block outright before this
    // check ever saw it, silently swallowing exactly the proxy bug this
    // throw exists to surface (the same pass-ordering hazard raised
    // against the removed PATCH-B heuristic, which retyped instead of
    // deleted but had the identical effect of hiding the block from this
    // check).
    //
    // dropEmptyTextThinkingBlocks より「前」に実行しなければならない: dropUnsignedThinking... は、
    // 署名なし thinking ブロックが、履歴の末尾まで途切れず続いている実行中の tool_use/tool_result
    // チェーンに属するターンにある場合に例外を投げる — これは不正な再送であり、黙って続行するより
    // 大きく失敗すべきだから。署名のない空テキストの thinking ブロックも同じ定義で「署名なし」に当たる。
    // もし空テキストのガードが先に走ると、このチェックが見る前にブロックを丸ごと消してしまい、
    // この例外が表面化させるために存在するまさにそのプロキシのバグを黙って握りつぶすことになる
    // （削除ではなく型の書き換えだったが、このチェックからブロックを隠すという同じ効果を持っていた
    // 削除済みの PATCH-B ヒューリスティックに対して指摘されたのと同じ、パス順序の危険）。
    if (options.dropUnsignedAssistantThinking) {
      messages = this.dropUnsignedThinkingFromAssistantMessages(messages);
    }
    // Must run BEFORE dropEmptyTextThinkingBlocks: that pass computes
    // "the latest assistant message" once and skips stripping an
    // empty-text thinking block only from that index -- if a genuinely
    // empty trailing assistant message (a leftover prefill artifact) gets
    // popped here AFTER dropEmptyTextThinkingBlocks already ran, the
    // message it promotes to "new latest" would have had its own
    // empty-text signed thinking block stripped under the now-stale
    // premise that it wasn't the latest turn, violating manual-mode
    // thinking's leading-thinking requirement if that promoted message
    // also carries a tool_use. Running this first ensures
    // dropEmptyTextThinkingBlocks's one-shot "latest" computation reflects
    // the array's true final shape.
    //
    // dropEmptyTextThinkingBlocks より「前」に実行しなければならない: そのパスは「最新の assistant
    // メッセージ」を 1 回だけ計算し、そのインデックスについてだけ空テキスト thinking の除去を省略する。
    // もし dropEmptyTextThinkingBlocks の実行「後」に、本当に空の末尾 assistant メッセージ（プリフィルの
    // 残骸）をここで取り除くと、繰り上がって「新しい最新」になったメッセージは、最新ではないという
    // 既に古くなった前提のもとで、自身の署名付き空テキスト thinking ブロックを除去されてしまう。
    // そのメッセージが tool_use も持っていれば、manual モード thinking の「先頭は thinking」要件に
    // 違反する。先にこれを実行することで、dropEmptyTextThinkingBlocks の一度きりの「最新」計算が
    // 配列の本当の最終形を反映するようにする。
    if (options.stripTrailingAssistantPrefill) {
      this.stripTrailingAssistantPrefill(messages);
    }
    // Defense-in-depth against an empty-text thinking block surviving into
    // a non-latest turn (see dropEmptyTextThinkingBlocks's doc) -- e.g. one
    // that DOES carry a signature, so dropUnsignedThinkingFromAssistant...
    // above leaves it alone. Skipped for DeepSeek's injectThinkingOnToolUseTurns
    // path: DeepSeek's synthetic thinking placeholder (injected above) is
    // deliberately `{type:'thinking', thinking:'', signature:''}` on every
    // tool-use turn, and DeepSeek doesn't validate a signature the way
    // Anthropic does, so this guard would strip the very placeholder
    // DeepSeek needs.
    //
    // 空テキストの thinking ブロックが最新以外のターンに残ってしまう場合への多層防御
    // （dropEmptyTextThinkingBlocks のドキュメント参照）— 例えば署名を「持っている」ために、
    // 上の dropUnsignedThinkingFromAssistant... が手を付けなかったもの。DeepSeek の
    // injectThinkingOnToolUseTurns 経路ではスキップする: 上で注入した DeepSeek 用の合成 thinking
    // プレースホルダーは、すべての tool-use ターンで意図的に
    // `{type:'thinking', thinking:'', signature:''}` になっており、DeepSeek は Anthropic のように
    // 署名を検証しないので、このガードは DeepSeek が必要とするそのプレースホルダー自体を消してしまう。
    if (!options.injectThinkingOnToolUseTurns) {
      messages = dropEmptyTextThinkingBlocks(messages);
    }
    if (options.stripAssistantThinking) {
      this.stripThinkingFromAssistantMessages(messages);
    }
    messages = mergeConsecutiveUserMessages(messages);
    if (options.ensureLeadingAssistantThinking) {
      ensureLeadingThinkingOnToolUseAssistantMessages(messages);
    }

    // Add cache_control to enable prompt caching (if enabled). Prefer the
    // per-call override when the caller (typically the generator) passes
    // one — that path latches the live config value alongside the
    // per-request beta-header decision so the two stay in sync after
    // `Config.setModel()` mutates `enableCacheControl` mid-session.
    // `useGlobalCacheScope` is independent of (and a strict subset of)
    // `enableCacheControl`: it only controls whether the emitted
    // cache_control carries `scope: 'global'`, not whether the
    // cache_control itself is emitted.
    //
    // プロンプトキャッシュを有効にするため cache_control を付ける（有効時）。呼び出し側（通常は
    // ジェネレーター）が呼び出し単位の上書き値を渡した場合はそれを優先する。その経路では現在の設定値を
    // リクエストごとのベータヘッダー判定と一緒に確定させるので、`Config.setModel()` がセッション途中で
    // `enableCacheControl` を変更しても両者が同期したままになる。
    // `useGlobalCacheScope` は `enableCacheControl` とは独立（かつその真部分集合）で、付与する
    // cache_control に `scope: 'global'` を含めるかだけを制御し、cache_control 自体を付けるかは制御しない。
    // 【補足】`??` は Null 合体演算子。左辺が null/undefined のときだけ右辺を使う（false や 0 はそのまま使う）。
    const enableCacheControl =
      options.enableCacheControl ?? this.enableCacheControl;
    const useGlobalCacheScope = options.useGlobalCacheScope ?? false;
    const cacheRetention = options.cacheRetention ?? 'ephemeral';
    const cacheRetentionByBlock = options.cacheRetentionByBlock ?? {};
    const system = enableCacheControl
      ? this.buildSystemWithCacheControl(
          systemText,
          useGlobalCacheScope,
          options.staticSystemPrefix,
          this.resolveCacheRetention(
            'system',
            cacheRetention,
            cacheRetentionByBlock,
          ),
        )
      : systemText;
    if (enableCacheControl) {
      this.addCacheControlToMessages(
        messages,
        this.resolveCacheRetention(
          'user.last',
          cacheRetention,
          cacheRetentionByBlock,
        ),
        trailingReattachPartCount(request.contents),
      );
    }

    return {
      system,
      messages,
    };
  }

  // 【補足】Gemini 形式のツール定義（functionDeclarations）を Anthropic の tools 配列に変換する。
  // CallableTool（MCP ツール等で `tool()` を呼んで定義を取得するもの）にも対応するため async。
  // 各関数の JSON Schema は convertSchema() で schemaCompliance モードに合わせて整形し、
  // トップレベルの type が文字列でなければ 'object' を補う（Anthropic の input_schema 要件）。
  // 最後のツールにだけ cache_control を付け、ツール定義全体をキャッシュの先頭部分にする。
  async convertLlmToolsToAnthropic(
    llmTools: ToolListUnion,
    options: {
      enableCacheControl?: boolean;
      useGlobalCacheScope?: boolean;
      cacheRetention?: CacheRetention;
      cacheRetentionByBlock?: CacheRetentionByBlock;
    } = {},
  ): Promise<AnthropicToolParam[]> {
    const tools: AnthropicToolParam[] = [];

    for (const tool of llmTools) {
      let actualTool: Tool;

      if ('tool' in tool) {
        actualTool = await (tool as CallableTool).tool();
      } else {
        actualTool = tool as Tool;
      }

      if (!actualTool.functionDeclarations) {
        continue;
      }

      for (const func of actualTool.functionDeclarations) {
        // Skip functions without name or description (required by Anthropic API)
        // name または description のない関数はスキップする（Anthropic API で必須のため）
        if (!func.name || !func.description) continue;

        let inputSchema: Record<string, unknown> | undefined;
        if (func.parametersJsonSchema) {
          inputSchema = {
            ...(func.parametersJsonSchema as Record<string, unknown>),
          };
        } else if (func.parameters) {
          inputSchema = func.parameters as Record<string, unknown>;
        }

        if (!inputSchema) {
          inputSchema = { type: 'object', properties: {} };
        }

        inputSchema = convertSchema(inputSchema, this.schemaCompliance);
        if (typeof inputSchema['type'] !== 'string') {
          inputSchema['type'] = 'object';
        }

        tools.push({
          name: func.name,
          description: func.description,
          input_schema: inputSchema as Anthropic.Tool.InputSchema,
        });
      }
    }

    // Add cache_control to the last tool for prompt caching (if enabled).
    // When `useGlobalCacheScope` is set, attach `scope: 'global'` so
    // identical tool prefixes are cached across sessions — tools tend to
    // be the largest, slowest-changing prefix (often 5K+ tokens), so
    // cross-session reuse is where most of the hit-rate improvement under
    // `prompt-caching-scope-2026-01-05` shows up. By default every baseURL
    // ships the standard per-session shape: the API only accepts a global
    // breakpoint when every preceding block is globally scoped too, and the
    // four-breakpoint-per-request cap rules that out for a real tool list
    // (issue #15039).
    // Per-call overrides mirror the request-shape gates in
    // `convertLlmRequestToAnthropic` so a qwen-oauth-style hot flip of
    // `enableCacheControl` (the only field `Config.handleModelChange()`
    // mutates in place without recreating the generator) doesn't leave
    // the tool body and the beta header out of sync. `baseUrl` isn't
    // hot-mutated — non-qwen-oauth providers recreate the generator on
    // refresh — but the same per-call plumbing covers it for free.
    //
    // プロンプトキャッシュのため、最後のツールに cache_control を付ける（有効時）。
    // `useGlobalCacheScope` が設定されていれば `scope: 'global'` を付け、同一のツール定義の先頭部分を
    // セッション横断でキャッシュさせる — ツール定義は最も大きく変化の遅い先頭部分（しばしば 5K+ トークン）
    // になりがちなので、`prompt-caching-scope-2026-01-05` 下でのヒット率改善の大半はセッション横断の
    // 再利用から得られる。既定ではすべての baseURL で標準のセッション単位の形を送る: API は先行する
    // すべてのブロックも global スコープの場合にしか global ブレークポイントを受け付けず、リクエストあたり
    // 4 ブレークポイントの上限により、実際のツール一覧ではそれが不可能なため（issue #15039）。
    // 呼び出し単位の上書きは `convertLlmRequestToAnthropic` のリクエスト形状の判定と対になっている。
    // これにより qwen-oauth 方式の `enableCacheControl` の実行中切り替え（`Config.handleModelChange()` が
    // ジェネレーターを作り直さずにその場で変更する唯一のフィールド）でも、ツールのボディとベータヘッダーが
    // ずれない。`baseUrl` は実行中に変更されない（qwen-oauth 以外のプロバイダーは更新時にジェネレーターを
    // 作り直す）が、同じ呼び出し単位の仕組みで追加コストなしにカバーされる。
    const enableCacheControl =
      options.enableCacheControl ?? this.enableCacheControl;
    const useGlobalCacheScope = options.useGlobalCacheScope ?? false;
    if (enableCacheControl && tools.length > 0) {
      const lastToolIndex = tools.length - 1;
      const resolvedRetention = this.resolveCacheRetention(
        'tool',
        options.cacheRetention ?? 'ephemeral',
        options.cacheRetentionByBlock ?? {},
      );
      tools[lastToolIndex] = {
        ...tools[lastToolIndex],
        cache_control: {
          type: 'ephemeral',
          ...(useGlobalCacheScope ? { scope: 'global' as const } : {}),
          ...(resolvedRetention === '1h' ? { ttl: '1h' as const } : {}),
        },
      };
    }

    return tools;
  }

  // 【補足】Anthropic の非ストリーミング応答（Message）を Gemini 形式の GenerateContentResponse に変換する。
  // ブロック種別ごとの対応:
  //   text → { text }、tool_use → { functionCall }、thinking → { text, thought: true, thoughtSignature }、
  //   redacted_thinking → 中身のない { text: '', thought: true }（暗号化データは保持しない）。
  // stop_reason は finishReason に、usage は buildAnthropicUsageMetadata()（./usage.ts）で usageMetadata に変換する。
  // 呼び出し元: anthropicContentGenerator.ts の generateContent()、およびストリーミング失敗時の非ストリーミング再試行（フォールバック）。
  // 【補足】`(block as { type?: string })` は型アサーション（Java のキャストに近いが実行時チェックはない）。
  // SDK の型に頼らず typeof で 1 つずつ検証しているのは、互換バックエンドが不完全な応答を返しても落ちないため【推測】。
  convertAnthropicResponseToLlm(
    response: Anthropic.Message,
  ): GenerateContentResponse {
    const llmResponse = new GenerateContentResponse();
    const parts: Part[] = [];

    for (const block of response.content || []) {
      const blockType = String((block as { type?: string })['type'] || '');
      if (blockType === 'text') {
        const text =
          typeof (block as { text?: string }).text === 'string'
            ? (block as { text?: string }).text
            : '';
        if (text) {
          parts.push({ text });
        }
      } else if (blockType === 'tool_use') {
        const toolUse = block as {
          id?: string;
          name?: string;
          input?: unknown;
        };
        parts.push({
          functionCall: {
            id: typeof toolUse.id === 'string' ? toolUse.id : undefined,
            name: typeof toolUse.name === 'string' ? toolUse.name : undefined,
            args: this.safeInputToArgs(toolUse.input),
          },
        });
      } else if (blockType === 'thinking') {
        const thinking =
          typeof (block as { thinking?: string }).thinking === 'string'
            ? (block as { thinking?: string }).thinking
            : '';
        const signature =
          typeof (block as { signature?: string }).signature === 'string'
            ? (block as { signature?: string }).signature
            : '';
        if (thinking || signature) {
          const thoughtPart: Part = {
            text: thinking,
            thought: true,
            thoughtSignature: signature,
          };
          parts.push(thoughtPart);
        }
      } else if (blockType === 'redacted_thinking') {
        parts.push({ text: '', thought: true });
      }
    }

    const candidate: Candidate = {
      content: {
        parts,
        role: 'model' as const,
      },
      index: 0,
      safetyRatings: [],
    };

    const finishReason = this.mapAnthropicFinishReasonToLlm(
      response.stop_reason,
    );
    if (finishReason) {
      candidate.finishReason = finishReason;
    }
    const finishMessage = this.mapAnthropicStopDetailsToFinishMessage(
      (response as Anthropic.Message & { stop_details?: unknown }).stop_details,
    );
    if (finishMessage) {
      candidate.finishMessage = finishMessage;
    }

    llmResponse.candidates = [candidate];
    llmResponse.responseId = response.id;
    llmResponse.createTime = Date.now().toString();
    llmResponse.modelVersion = response.model || undefined;
    llmResponse.promptFeedback = { safetyRatings: [] };

    if (response.usage) {
      llmResponse.usageMetadata = buildAnthropicUsageMetadata({
        inputTokens: response.usage.input_tokens || 0,
        cacheReadTokens: response.usage.cache_read_input_tokens || 0,
        cacheCreationTokens: response.usage.cache_creation_input_tokens || 0,
        outputTokens: response.usage.output_tokens || 0,
        cacheReadTokensReported:
          typeof response.usage.cache_read_input_tokens === 'number',
        cacheCreationTokensReported:
          typeof response.usage.cache_creation_input_tokens === 'number',
      });
    }

    return llmResponse;
  }

  // 【補足】contents（配列または単一要素）を 1 件ずつ processContent() に渡し、messages 配列に追記する。
  // ContentListUnion は「Content[] | Content | string | ...」のようなユニオン型なので、配列かどうかで分岐している。
  private processContents(
    contents: ContentListUnion,
    messages: AnthropicMessageParam[],
    demoteForeignThoughtToText: boolean,
  ): void {
    if (Array.isArray(contents)) {
      for (const content of contents) {
        this.processContent(content, messages, demoteForeignThoughtToText);
      }
    } else if (contents) {
      this.processContent(contents, messages, demoteForeignThoughtToText);
    }
  }

  // 【補足】Gemini の Content 1 件を Anthropic のメッセージ 1 件に変換して messages に push する。
  // - role: Gemini の 'model' → 'assistant'、それ以外 → 'user'
  // - 各 Part の変換: thought 付きテキスト → thinking ブロック（assistant のみ）、通常テキスト → text、
  //   inlineData/fileData → image/document（createMediaBlockFromPart）、functionCall → tool_use（assistant のみ）、
  //   functionResponse → tool_result（user のみ）
  // - 文字列だけの content はユーザーのテキストメッセージとして扱う。
  // 1 つの Part が複数のプロパティを持つ場合もあるため、if を else でつながず順に判定している。
  private processContent(
    content: ContentUnion | PartUnion,
    messages: AnthropicMessageParam[],
    demoteForeignThoughtToText: boolean,
  ): void {
    if (typeof content === 'string') {
      messages.push({
        role: 'user',
        content: [{ type: 'text', text: content }],
      });
      return;
    }

    if (!this.isContentObject(content)) return;
    const parts = content.parts || [];
    const role = content.role === 'model' ? 'assistant' : 'user';
    const contentBlocks: AnthropicContentBlockParam[] = [];

    for (const part of parts) {
      if (typeof part === 'string') {
        contentBlocks.push({ type: 'text', text: part });
        continue;
      }

      if ('text' in part && 'thought' in part && part.thought) {
        if (role === 'assistant') {
          const thinkingBlock: unknown = {
            type: 'thinking',
            thinking: part.text || '',
          };
          let dropThinkingBlock = false;
          if (
            'thoughtSignature' in part &&
            typeof part.thoughtSignature === 'string'
          ) {
            // `thoughtSignature` carries no origin marker, so a Responses-API
            // reasoning replay payload (`{"id":…,"encrypted_content":…}`)
            // reaches here unchanged after a provider switch. It is not an
            // Anthropic signature — forwarding it puts a foreign opaque blob
            // on the wire as `thinking.signature`. Drop the payload instead,
            // mirroring the fallback `responses-converter.ts` already applies
            // in the other direction for an unreplayable signature.
            // https://github.com/QwenLM/qwen-code/issues/9453
            //
            // `thoughtSignature` には出所の目印がないため、プロバイダーを切り替えた後は Responses API の
            // 推論再送ペイロード（`{"id":…,"encrypted_content":…}`）がそのままここに届く。これは
            // Anthropic の署名ではなく、転送すると他社の不透明なデータを `thinking.signature` として
            // 送ってしまう。代わりにペイロードを捨てる。これは `responses-converter.ts` が逆方向で、
            // 再送できない署名に対して既に適用しているフォールバックと対になる処理。
            if (isResponsesReasoningSignature(part.thoughtSignature)) {
              debugLogger.debug(
                'Dropping a Responses reasoning replay payload from thoughtSignature',
              );
              // Adaptive proxies preserve the foreign summary as plain text
              // when `demoteForeignThoughtToText` is enabled. Otherwise leave
              // the block unsigned, without the foreign payload as its
              // signature, so `stripThinkingFromAssistantMessages` removes it under
              // `stripAssistantThinking` and `fillMissingThinkingSignatures`
              // fills `signature: ''` under DeepSeek normalization or on
              // non-4.6 proxy-hosted Claude, while native cleanup drops it.
              //
              // `demoteForeignThoughtToText` が有効な場合、adaptive プロキシでは他社のサマリーを
              // プレーンテキストとして残す。そうでなければ、他社ペイロードを署名に使わず署名なしのまま
              // ブロックを残す。すると `stripAssistantThinking` 下では `stripThinkingFromAssistantMessages`
              // が削除し、DeepSeek 正規化下または 4.6 以外のプロキシ経由 Claude では
              // `fillMissingThinkingSignatures` が `signature: ''` を補い、本家向けの後処理では削除される。
              if (demoteForeignThoughtToText) {
                dropThinkingBlock = true;
                if (part.text) {
                  contentBlocks.push({ type: 'text', text: part.text });
                }
              }
            } else {
              (thinkingBlock as { signature?: string }).signature =
                part.thoughtSignature;
            }
          }
          if (!dropThinkingBlock) {
            contentBlocks.push(thinkingBlock as AnthropicContentBlockParam);
          }
        }
      }

      if ('text' in part && part.text && !('thought' in part && part.thought)) {
        contentBlocks.push({ type: 'text', text: part.text });
      }

      const mediaBlock = this.createMediaBlockFromPart(part);
      if (mediaBlock) {
        contentBlocks.push(mediaBlock);
      }

      if ('functionCall' in part && part.functionCall) {
        if (role === 'assistant') {
          contentBlocks.push({
            type: 'tool_use',
            id: this.resolveToolUseId(part.functionCall.id),
            name: normalizeMcpToolName(part.functionCall.name || ''),
            input: (part.functionCall.args as Record<string, unknown>) || {},
          });
        }
      }

      if (part.functionResponse) {
        const toolResultBlock = this.createToolResultBlock(
          part.functionResponse,
        );
        if (toolResultBlock && role === 'user') {
          contentBlocks.push(toolResultBlock);
        }
      }
    }

    if (contentBlocks.length > 0) {
      // Anthropic requires tool_result to be the first content in a user
      // message replying to a tool_use -- it doesn't scan past a leading
      // non-tool_result block to find the result later in the same
      // message. The source Gemini parts can arrive in any order (e.g. a
      // text part preceding the functionResponse part within the same
      // Content), so move tool_result blocks to the front of a user
      // message whenever any are present. A stable sort preserves the
      // relative order of multiple tool_result blocks against each other.
      //
      // Anthropic は、tool_use に応答する user メッセージでは tool_result が最初のコンテンツで
      // あることを要求する — 先頭の非 tool_result ブロックを読み飛ばして、同じメッセージの後方にある
      // 結果を探すことはしない。元の Gemini パートは任意の順序で届き得る（例: 同じ Content 内で
      // テキストパートが functionResponse パートより前にある）ため、tool_result ブロックが 1 つでも
      // あれば user メッセージの先頭へ移動する。安定ソートなので、複数の tool_result ブロック同士の
      // 相対順序は保たれる。
      // 【補足】Array.prototype.sort は ES2019 以降、仕様上安定ソートが保証されている。
      if (
        role === 'user' &&
        contentBlocks.some((b) => b.type === 'tool_result')
      ) {
        contentBlocks.sort((a, b) => {
          if (a.type === 'tool_result' && b.type !== 'tool_result') return -1;
          if (a.type !== 'tool_result' && b.type === 'tool_result') return 1;
          return 0;
        });
      }
      messages.push({ role, content: contentBlocks });
    }
  }

  // 【補足】Gemini の functionResponse（ツール実行結果）を Anthropic の tool_result ブロックに変換する。
  // - response.response（オブジェクト）はテキスト化（extractFunctionResponseContent）する。
  // - response.parts に画像/PDF 等があれば [text, ...media] のブロック配列にし、なければ文字列のまま。
  // - response.response に 'error' キーがあれば is_error: true を付け、モデルに失敗を伝える。
  // - tool_use_id は resolveToolUseId() で、対応する tool_use と同じサニタイズ済み ID に揃える。
  private createToolResultBlock(
    response: FunctionResponse,
  ): Anthropic.ToolResultBlockParam | null {
    const textContent = this.extractFunctionResponseContent(response.response);

    type ToolResultContent = Anthropic.ToolResultBlockParam['content'];
    const partBlocks: AnthropicContentBlockParam[] = [];

    for (const part of response.parts || []) {
      const block = this.createMediaBlockFromPart(part);
      if (block) {
        partBlocks.push(block);
      }
    }

    let content: ToolResultContent;
    if (partBlocks.length > 0) {
      const blocks: AnthropicContentBlockParam[] = [];
      if (textContent) {
        blocks.push({ type: 'text', text: textContent });
      }
      blocks.push(...partBlocks);
      content = blocks as unknown as ToolResultContent;
    } else {
      content = textContent;
    }

    return {
      type: 'tool_result',
      tool_use_id: this.resolveToolUseId(response.id),
      content,
      ...(response.response &&
      Object.prototype.hasOwnProperty.call(response.response, 'error')
        ? { is_error: true }
        : {}),
    };
  }

  private resetToolIdState(): void {
    this.toolIdMap.clear();
    this.usedToolIds.clear();
    this.generatedToolIdCounter = 0;
  }

  /**
   * Resolve a `functionCall.id` / `functionResponse.id` into a wire-safe
   * `tool_use.id` / `tool_result.tool_use_id`. Anthropic validates both
   * fields against `^[a-zA-Z0-9_-]+$` server-side (HTTP 400 otherwise) and
   * rejects the empty string the same way, since `+` requires at least one
   * character. The Gemini lingua-franca's `id` field has no such
   * constraint -- it can carry another provider's ID scheme, a
   * composite/namespaced ID, or be entirely absent.
   *
   * The same source ID always resolves to the same wire ID within a
   * request (memoized in `toolIdMap`), so a `tool_use`/`tool_result` pair
   * that shares a source ID still links up correctly after sanitization.
   * State is scoped to a single `convertLlmRequestToAnthropic` call
   * (reset via {@link resetToolIdState}), since the converter instance
   * itself is long-lived across requests.
   *
   * 日本語
   * `functionCall.id` / `functionResponse.id` を、通信上安全な `tool_use.id` /
   * `tool_result.tool_use_id` に解決する。Anthropic はサーバー側で両フィールドを
   * `^[a-zA-Z0-9_-]+$` で検証し（違反すると HTTP 400）、`+` は 1 文字以上を要求するため空文字列も
   * 同様に拒否する。共通形式である Gemini の `id` フィールドにはそのような制約がなく、
   * 他プロバイダーの ID 体系や、複合/名前空間付きの ID を持っていたり、全く存在しなかったりする。
   *
   * 1 リクエスト内では、同じ元 ID は常に同じ通信用 ID に解決される（`toolIdMap` でメモ化）ので、
   * 元 ID を共有する `tool_use`/`tool_result` の組はサニタイズ後も正しく対応付けられる。
   * 変換器インスタンス自体はリクエストをまたいで長生きするため、状態は 1 回の
   * `convertLlmRequestToAnthropic` 呼び出しの範囲に限定する（{@link resetToolIdState} でリセット）。
   *
   * 【補足】例: 'call:abc/1' → 'call_abc_1'。ID がない場合は 'tool_0', 'tool_1' ... を生成し、
   * 既に使われた ID と衝突したら '_1', '_2' ... の接尾辞を付けて一意にする（makeUniqueToolUseId）。
   */
  private resolveToolUseId(rawId?: string): string {
    const sourceId = typeof rawId === 'string' ? rawId.trim() : '';
    const existingId = sourceId ? this.toolIdMap.get(sourceId) : undefined;
    if (existingId) {
      return existingId;
    }

    const baseId = sourceId
      ? this.sanitizeToolUseId(sourceId)
      : this.nextGeneratedToolId();
    const uniqueId = this.makeUniqueToolUseId(baseId);

    if (sourceId) {
      this.toolIdMap.set(sourceId, uniqueId);
    }

    return uniqueId;
  }

  private sanitizeToolUseId(id: string): string {
    const cleaned = id.replace(/[^a-zA-Z0-9_-]/g, '_');
    return cleaned || this.nextGeneratedToolId();
  }

  private nextGeneratedToolId(): string {
    const id = `tool_${this.generatedToolIdCounter}`;
    this.generatedToolIdCounter += 1;
    return id;
  }

  private makeUniqueToolUseId(baseId: string): string {
    if (!this.usedToolIds.has(baseId)) {
      this.usedToolIds.add(baseId);
      return baseId;
    }

    let suffix = 1;
    let candidate = `${baseId}_${suffix}`;
    while (this.usedToolIds.has(candidate)) {
      suffix += 1;
      candidate = `${baseId}_${suffix}`;
    }

    this.usedToolIds.add(candidate);
    return candidate;
  }

  // 【補足】Part のメディア（inlineData = base64 埋め込み、fileData = URI 参照）を Anthropic のブロックに変換する。
  // - 対応画像形式（jpeg/png/gif/webp）→ image ブロック、PDF → document ブロック
  // - 非対応の形式は、モデルに存在だけ伝える説明テキストに置き換える（リクエスト自体は失敗させない）。
  // メディアがなければ null を返す。
  private createMediaBlockFromPart(
    part: Part,
  ): AnthropicContentBlockParam | null {
    if (part.inlineData?.mimeType && part.inlineData?.data) {
      if (this.isSupportedAnthropicImageMimeType(part.inlineData.mimeType)) {
        return {
          type: 'image',
          source: {
            type: 'base64',
            media_type: part.inlineData.mimeType as
              | 'image/jpeg'
              | 'image/png'
              | 'image/gif'
              | 'image/webp',
            data: part.inlineData.data,
          },
        };
      }

      if (part.inlineData.mimeType === 'application/pdf') {
        return {
          type: 'document',
          source: {
            type: 'base64',
            media_type: 'application/pdf',
            data: part.inlineData.data,
          },
        };
      }

      const displayName = part.inlineData.displayName
        ? ` (${part.inlineData.displayName})`
        : '';
      return {
        type: 'text',
        text: `Unsupported inline media type: ${part.inlineData.mimeType}${displayName}.`,
      };
    }

    if (part.fileData?.mimeType && part.fileData?.fileUri) {
      const displayName = part.fileData.displayName
        ? ` (${part.fileData.displayName})`
        : '';
      const fileUri = part.fileData.fileUri;

      if (this.isSupportedAnthropicImageMimeType(part.fileData.mimeType)) {
        return {
          type: 'image',
          source: {
            type: 'url',
            url: fileUri,
          },
        } as unknown as AnthropicContentBlockParam;
      }

      if (part.fileData.mimeType === 'application/pdf') {
        return {
          type: 'document',
          source: {
            type: 'url',
            url: fileUri,
          },
        } as unknown as AnthropicContentBlockParam;
      }

      return {
        type: 'text',
        text: `Unsupported file media type: ${part.fileData.mimeType}${displayName}.`,
      };
    }

    return null;
  }

  // 【補足】Anthropic が画像として受け付ける MIME タイプかを判定する型ガード。
  // true のとき mimeType はリテラル型のユニオン（'image/jpeg' | ...）に絞り込まれ、SDK の型に代入できる。
  private isSupportedAnthropicImageMimeType(
    mimeType: string,
  ): mimeType is 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp' {
    return (
      mimeType === 'image/jpeg' ||
      mimeType === 'image/png' ||
      mimeType === 'image/gif' ||
      mimeType === 'image/webp'
    );
  }

  // 【補足】systemInstruction（文字列 / Content / Part 配列など様々な形を取り得る）から
  // テキストだけを再帰的に取り出し、改行で連結する。Anthropic の system は純粋なテキストのため。
  private extractTextFromContentUnion(contentUnion: unknown): string {
    if (typeof contentUnion === 'string') {
      return contentUnion;
    }

    if (Array.isArray(contentUnion)) {
      return contentUnion
        .map((item) => this.extractTextFromContentUnion(item))
        .filter(Boolean)
        .join('\n');
    }

    if (typeof contentUnion === 'object' && contentUnion !== null) {
      if ('parts' in contentUnion) {
        const content = contentUnion as Content;
        return (
          content.parts
            ?.map((part: Part) => {
              if (typeof part === 'string') return part;
              if ('text' in part) return part.text || '';
              return '';
            })
            .filter(Boolean)
            .join('\n') || ''
        );
      }
    }

    return '';
  }

  // 【補足】ツール実行結果（functionResponse.response）をモデルに渡す文字列に変換する。
  // 優先順位: 文字列そのもの → { output: string } の output → { error: string } の error → JSON 文字列化。
  // JSON.stringify は循環参照や BigInt で例外を投げ得るので、その場合は String() にフォールバックする。
  private extractFunctionResponseContent(response: unknown): string {
    if (response === null || response === undefined) {
      return '';
    }

    if (typeof response === 'string') {
      return response;
    }

    if (typeof response === 'object') {
      const responseObject = response as Record<string, unknown>;
      const output = responseObject['output'];
      if (typeof output === 'string') {
        return output;
      }

      const error = responseObject['error'];
      if (typeof error === 'string') {
        return error;
      }
    }

    try {
      const serialized = JSON.stringify(response);
      return serialized ?? String(response);
    } catch {
      return String(response);
    }
  }

  // 【補足】tool_use の input を functionCall.args（オブジェクト）に変換する。互換バックエンドが
  // JSON 文字列で返すこともあるため、文字列なら safeJsonParse（失敗時は {}）で解析する。
  private safeInputToArgs(input: unknown): Record<string, unknown> {
    if (input && typeof input === 'object') {
      return input as Record<string, unknown>;
    }
    if (typeof input === 'string') {
      return safeJsonParse(input, {});
    }
    return {};
  }

  // 【補足】Anthropic の stop_reason を Gemini の FinishReason に対応付ける。
  // tool_use も STOP 扱い（ツール呼び出しの有無は parts 側の functionCall で判断される）。
  // 未知の値は FINISH_REASON_UNSPECIFIED。`Record<string, FinishReason>` は文字列キーのマップ型。
  mapAnthropicFinishReasonToLlm(
    reason?: string | null,
  ): FinishReason | undefined {
    if (!reason) return undefined;
    const mapping: Record<string, FinishReason> = {
      end_turn: FinishReason.STOP,
      stop_sequence: FinishReason.STOP,
      tool_use: FinishReason.STOP,
      max_tokens: FinishReason.MAX_TOKENS,
      content_filter: FinishReason.SAFETY,
      // Anthropic's refusal stop_reason is a provider safety decision; it
      // must land in the content-filter family so downstream gates (e.g.
      // the quiet post-tool-result acceptance in llmChat, #9026) keep
      // it fatal instead of masking it with an "(empty content)" turn.
      // Anthropic の refusal という stop_reason はプロバイダーによる安全上の判断なので、
      // content-filter 系に分類しなければならない。そうすることで下流の判定（例: llmChat における
      // ツール結果後の静かな受け入れ、#9026）がこれを致命的なものとして扱い、
      // "(empty content)" のターンで覆い隠さないようにする。
      refusal: FinishReason.SAFETY,
    };
    return mapping[reason] || FinishReason.FINISH_REASON_UNSPECIFIED;
  }

  // 【補足】stop_details（type: 'refusal' のとき category を持つ）から、ユーザーに表示する
  // 拒否理由のメッセージ（finishMessage）を作る。refusal 以外なら undefined。
  mapAnthropicStopDetailsToFinishMessage(
    stopDetails?: unknown,
  ): string | undefined {
    if (!stopDetails || typeof stopDetails !== 'object') return undefined;
    const details = stopDetails as Record<string, unknown>;
    if (details['type'] !== 'refusal') return undefined;

    const messages: Record<string, string> = {
      cyber: 'Response refused due to cyber-related safety policy.',
      bio: 'Response refused due to biological safety policy.',
      frontier_llm:
        'Response refused due to frontier model development policy.',
      reasoning_extraction:
        'Response refused because it requested hidden reasoning.',
      general_harms: 'Response refused due to a general safety policy.',
    };
    const category = details['category'];
    if (typeof category !== 'string') {
      return 'Response refused due to safety reasons.';
    }
    // `category` is provider text: an own-property check keeps `__proto__` /
    // `constructor` on the unknown-category fallback instead of returning an
    // object that would render as `[object Object]`.
    // `category` はプロバイダー由来のテキストなので、自身のプロパティかを確認する。こうすると
    // `__proto__` / `constructor` のような値でも未知カテゴリのフォールバックになり、
    // `[object Object]` と表示されるオブジェクトを返してしまうことを防げる。
    // 【補足】JS のオブジェクトリテラルはプロトタイプを継承するため、messages['constructor'] は
    // undefined ではなく関数になる。hasOwnProperty でこれを避けている（Java の Map にはない落とし穴）。
    return Object.prototype.hasOwnProperty.call(messages, category)
      ? messages[category]
      : 'Response refused due to safety reasons.';
  }

  // 【補足】値が { role, parts: 配列 } 形式の Content オブジェクトかを判定する型ガード。
  private isContentObject(
    content: unknown,
  ): content is { role: string; parts: Part[] } {
    return (
      typeof content === 'object' &&
      content !== null &&
      'role' in content &&
      'parts' in content &&
      Array.isArray((content as Record<string, unknown>)['parts'])
    );
  }

  /**
   * Resolve the effective {@link CacheRetention} for one cache anchor,
   * normalized so retention is monotonically non-increasing in wire order.
   *
   * Render order is `tools` -> `system` -> `messages`, so this converter's
   * three anchors sit on the wire in exactly that order: `tool` -> `system`
   * -> `user.last`. Anthropic requires "cache entries with longer TTL must
   * appear before shorter TTLs" — an anchor at the spec's 5-minute default
   * (no `ttl`) is a short-TTL entry for this rule's purposes, so a raw
   * per-anchor override like `cacheRetentionByBlock: { system: '1h' }`
   * would otherwise leave the (still 5m-default) `tool` anchor ahead of a
   * 1h `system` anchor on the wire — an ordering violation Anthropic 400s
   * on.
   *
   * Resolving with a scan instead of a straight per-anchor lookup avoids
   * that: `anchor` resolves to `'1h'` if `anchor` itself OR any anchor
   * later on the wire resolves to `'1h'`. That makes every
   * `cacheRetentionByBlock` configuration legal — anchors before a `'1h'`
   * anchor are promoted to `'1h'` too — without adding a new error surface
   * or rejecting any input. `{ tool: '1h' }` alone is unaffected (nothing
   * follows it that needs promoting); `{ system: '1h' }` alone now also
   * promotes `tool` to `'1h'`, which is exactly the "cache my big system
   * prompt for an hour" usage the per-anchor override exists for.
   *
   * 日本語
   * 1 つのキャッシュアンカーについて実効的な {@link CacheRetention} を解決する。通信上の並び順で
   * 保持期間が単調非増加（後ろほど短いか同じ）になるよう正規化する。
   *
   * 描画順は `tools` -> `system` -> `messages` なので、この変換器の 3 つのアンカーは通信上ちょうど
   * `tool` -> `system` -> `user.last` の順に並ぶ。Anthropic は「TTL の長いキャッシュエントリは短いものより
   * 前に置かなければならない」と要求する — 仕様既定の 5 分（`ttl` なし）のアンカーはこの規則上
   * 短い TTL のエントリなので、`cacheRetentionByBlock: { system: '1h' }` のような素朴なアンカー別上書きでは、
   * （既定の 5 分のままの）`tool` アンカーが 1 時間の `system` アンカーより前に並び、Anthropic が 400 を
   * 返す順序違反になってしまう。
   *
   * アンカーごとに単純に引くのではなく走査で解決することでこれを避ける: `anchor` 自身、または通信上
   * それより後ろのいずれかのアンカーが `'1h'` に解決されるなら、`anchor` は `'1h'` になる。これにより、
   * 新たなエラーを増やしたり入力を拒否したりせずに、どの `cacheRetentionByBlock` 設定も正しくなる —
   * `'1h'` のアンカーより前のアンカーも `'1h'` に引き上げられる。`{ tool: '1h' }` 単独なら影響はない
   * （後ろに引き上げが必要なものはない）。`{ system: '1h' }` 単独なら `tool` も `'1h'` に引き上げられる。
   * これはまさに、アンカー別上書きが存在する目的である「大きなシステムプロンプトを 1 時間キャッシュしたい」
   * という使い方そのもの。
   */
  private resolveCacheRetention(
    anchor: 'system' | 'tool' | 'user.last',
    cacheRetention: CacheRetention,
    cacheRetentionByBlock: CacheRetentionByBlock,
  ): CacheRetention {
    const wireOrder: ReadonlyArray<'tool' | 'system' | 'user.last'> = [
      'tool',
      'system',
      'user.last',
    ];
    const anchorIndex = wireOrder.indexOf(anchor);
    for (let i = wireOrder.length - 1; i >= anchorIndex; i--) {
      if ((cacheRetentionByBlock[wireOrder[i]] ?? cacheRetention) === '1h') {
        return '1h';
      }
    }
    return 'ephemeral';
  }

  /**
   * Build system content blocks with cache_control.
   * Anthropic prompt caching requires cache_control on system content.
   * When `useGlobalCacheScope` is set, attach `scope: 'global'` so the
   * system prefix participates in cross-session caching under the
   * `prompt-caching-scope-2026-01-05` beta. Otherwise emit the standard
   * per-session shape, which is what every baseURL ships by default —
   * a global breakpoint is only accepted when every preceding block is
   * globally scoped too, and the tool list cannot satisfy that within
   * Anthropic's four-breakpoint cap (issue #15039).
   *
   * When `staticSystemPrefix` matches the beginning of the system text and
   * a suffix follows (the managed auto-memory section the client appends
   * after the stable prompt), the text is split into two blocks carrying
   * one breakpoint each:
   *   1. the stable prefix — scoped per `useGlobalCacheScope`, so new
   *      sessions reuse it even though their suffix differs;
   *   2. the end of the full system prompt — always the per-session
   *      `{ type: 'ephemeral' }` shape. The suffix can vary across sessions,
   *      so a global-scope entry here would churn cache for zero hits
   *      (same reasoning as `addCacheControlToMessages`). Within a session
   *      it still caches the suffix, and when the suffix changes mid-session
   *      (a memory recall mode switch) the prefix breakpoint keeps the big
   *      block from re-billing.
   * The split only shapes the outgoing request; stored history and
   * non-Anthropic transports keep seeing a single system string.
   *
   * 日本語
   * cache_control 付きの system コンテンツブロックを組み立てる。
   * Anthropic のプロンプトキャッシュでは system コンテンツに cache_control が必要。
   * `useGlobalCacheScope` が設定されていれば `scope: 'global'` を付け、`prompt-caching-scope-2026-01-05`
   * ベータの下で system の先頭部分をセッション横断キャッシュの対象にする。そうでなければ標準の
   * セッション単位の形を送る（既定ではすべての baseURL がこちら）— global ブレークポイントは、
   * 先行するすべてのブロックも global スコープの場合にしか受け付けられず、ツール一覧では Anthropic の
   * 4 ブレークポイント上限内でそれを満たせないため（issue #15039）。
   *
   * `staticSystemPrefix` が system テキストの先頭と一致し、かつ後ろに続き（安定したプロンプトの後に
   * クライアントが追加する、管理対象の自動メモリセクション）がある場合、テキストを 2 ブロックに分割し、
   * それぞれに 1 つずつブレークポイントを置く:
   *   1. 安定した先頭部分 — `useGlobalCacheScope` に従ったスコープ。後続部分が異なっても
   *      新しいセッションがこれを再利用できる。
   *   2. システムプロンプト全体の末尾 — 常にセッション単位の `{ type: 'ephemeral' }` 形。後続部分は
   *      セッションごとに変わり得るので、ここを global スコープにしてもヒットゼロでキャッシュを
   *      入れ替えるだけ（`addCacheControlToMessages` と同じ理屈）。セッション内では後続部分も
   *      キャッシュされ、セッション途中で後続部分が変わっても（メモリ想起モードの切り替え）、先頭部分の
   *      ブレークポイントのおかげで大きなブロックが再課金されない。
   * 分割は送信するリクエストの形にだけ影響し、保存される履歴や Anthropic 以外の通信経路は引き続き
   * 単一の system 文字列を見る。
   */
  private buildSystemWithCacheControl(
    systemText: string,
    useGlobalCacheScope: boolean,
    staticSystemPrefix?: string,
    cacheRetention: CacheRetention = 'ephemeral',
  ): AnthropicTextBlockParam[] | string {
    if (!systemText) {
      return systemText;
    }

    const scopedCacheControl: AnthropicCacheControl = {
      type: 'ephemeral',
      ...(useGlobalCacheScope ? { scope: 'global' as const } : {}),
      ...(cacheRetention === '1h' ? { ttl: '1h' as const } : {}),
    };

    if (
      staticSystemPrefix &&
      systemText.length > staticSystemPrefix.length &&
      systemText.startsWith(staticSystemPrefix)
    ) {
      return [
        {
          type: 'text',
          text: staticSystemPrefix,
          cache_control: scopedCacheControl,
        },
        {
          type: 'text',
          text: systemText.slice(staticSystemPrefix.length),
          // Deliberately never carries `scope: 'global'` (see class doc
          // above — the suffix varies per session, cross-session reuse
          // has ~zero hit rate). `cacheRetention` still applies: the
          // suffix is cached within a session, and a caller that asked
          // for the 1h tier benefits from it surviving longer gaps
          // between turns even on this volatile block.
          // 意図的に `scope: 'global'` は決して付けない（上のドキュメント参照 — 後続部分はセッションごとに
          // 変わり、セッション横断の再利用はヒット率がほぼゼロ）。`cacheRetention` は適用する: 後続部分は
          // セッション内でキャッシュされ、1 時間枠を要求した呼び出し側は、この変動するブロックでも
          // ターン間の長い空白を越えて生き残る恩恵を受ける。
          cache_control: {
            type: 'ephemeral',
            ...(cacheRetention === '1h' ? { ttl: '1h' as const } : {}),
          },
        },
      ];
    }

    return [
      {
        type: 'text',
        text: systemText,
        cache_control: scopedCacheControl,
      },
    ];
  }

  /**
   * Remove thinking and redacted_thinking blocks from assistant messages.
   * Used by DeepSeek when thinking mode is off but session history still
   * has `thought: true` parts — keeps the request body in sync with the
   * absent top-level `thinking` config.
   *
   * If stripping would leave an assistant message with no content blocks
   * (a thinking-only turn, e.g. one cut off by max_tokens before any text
   * or tool_use was emitted), we keep the original blocks. An empty
   * `content: []` is rejected by the Anthropic API, and dropping the
   * message would break the required user/assistant alternation. DeepSeek
   * empirically tolerates the residual `thinking-block + no-thinking-config`
   * shape (verified against api.deepseek.com/anthropic), so leaving it as
   * an unaltered passthrough is the safer fallback.
   *
   * 日本語
   * assistant メッセージから thinking と redacted_thinking ブロックを取り除く。thinking モードが
   * オフなのにセッション履歴に `thought: true` パートがある場合に DeepSeek 向けで使われ、
   * リクエストボディをトップレベルの `thinking` 設定がない状態と整合させる。
   *
   * 除去すると assistant メッセージのコンテンツブロックが空になる場合（thinking だけのターン。
   * 例: テキストや tool_use を出す前に max_tokens で打ち切られたもの）は、元のブロックを残す。
   * 空の `content: []` は Anthropic API に拒否され、メッセージ自体を落とすと必須の user/assistant
   * 交互配置が崩れるため。DeepSeek は「thinking ブロックあり + thinking 設定なし」という残った形を
   * 実際には許容する（api.deepseek.com/anthropic で検証済み）ので、手を加えずそのまま通す方が
   * 安全なフォールバックである。
   * 【補足】このメソッドは引数の配列要素をその場で書き換える（戻り値 void）。
   */
  private stripThinkingFromAssistantMessages(
    messages: AnthropicMessageParam[],
  ): void {
    for (const message of messages) {
      if (message.role !== 'assistant') continue;
      if (!Array.isArray(message.content)) continue;

      const filtered = message.content.filter((block) => {
        const t = (block as { type?: string }).type;
        return t !== 'thinking' && t !== 'redacted_thinking';
      });
      if (filtered.length === 0) continue;
      if (filtered.length !== message.content.length) {
        message.content = filtered;
      }
    }
  }

  /**
   * Fill in `signature: ''` on every assistant `thinking` block that lacks
   * a `signature` field. Preserves the original thinking text. Common cases:
   *
   * - Cross-provider history where the upstream generator (OpenAI / Gemini /
   *   agent-runtime) only set `thought: true` without a signature.
   * - `redacted_thinking` blocks whose `data` field didn't survive the
   *   round-trip through Gemini Part format.
   *
   * DeepSeek empirically accepts empty signatures, so this keeps the wire
   * shape spec-compliant without discarding any preserved thinking text.
   *
   * 日本語
   * `signature` フィールドを持たない assistant の `thinking` ブロックすべてに `signature: ''` を補う。
   * 元の思考テキストは保持する。よくあるケース:
   *
   * - 上流のジェネレーター（OpenAI / Gemini / agent-runtime）が署名なしで `thought: true` だけを
   *   設定した、プロバイダー横断の履歴。
   * - Gemini Part 形式への往復変換で `data` フィールドが失われた `redacted_thinking` ブロック。
   *
   * DeepSeek は空の署名を実際に受け付けるので、保持した思考テキストを捨てずに
   * 通信上の形を仕様準拠に保てる。
   */
  private fillMissingThinkingSignatures(
    messages: AnthropicMessageParam[],
  ): void {
    for (const message of messages) {
      if (message.role !== 'assistant') continue;
      if (!Array.isArray(message.content)) continue;

      let modified = false;
      const normalized = message.content.map((block) => {
        const b = block as { type?: string; signature?: unknown };
        if (b.type === 'thinking' && typeof b.signature !== 'string') {
          modified = true;
          return {
            ...(block as object),
            signature: '',
          } as unknown as AnthropicContentBlockParam;
        }
        return block;
      });
      if (modified) {
        message.content = normalized;
      }
    }
  }

  // 【補足】署名が欠落/空の thinking ブロックを assistant メッセージから削除する（本家 API 向け）。
  // 手順:
  // 1. 末尾から逆に辿り、「tool_result を含む user メッセージ群の直前に tool_use を持つ assistant」が
  //    連続している範囲＝まだ実行中のツールループ（activeToolUseTurns）を特定する。
  // 2. 各 assistant メッセージについて、署名なし thinking を含まなければそのまま、
  //    実行中ツールループに属していれば例外（Claude は進行中ループの thinking を完全な形で要求するため、
  //    黙って削ると 400 や不整合になる）、それ以外は署名なし thinking を除いたものを残す。
  // 3. 除いた結果ブロックが空になったメッセージは丸ごと落とす。
  // 例外メッセージはユーザーに「新しいセッションを開始」するよう促す。
  // 【補足】`||=` は論理 OR 代入（左辺が falsy のときだけ代入）。
  private dropUnsignedThinkingFromAssistantMessages(
    messages: AnthropicMessageParam[],
  ): AnthropicMessageParam[] {
    const cleaned: AnthropicMessageParam[] = [];
    const isUnsignedThinking = (block: AnthropicContentBlockParam) => {
      const value = block as { type?: string; signature?: unknown };
      return (
        value.type === 'thinking' &&
        (typeof value.signature !== 'string' || value.signature.length === 0)
      );
    };
    const hasBlockType = (
      message: AnthropicMessageParam,
      type: 'tool_use' | 'tool_result',
    ) =>
      Array.isArray(message.content) &&
      message.content.some(
        (block) => (block as { type?: string }).type === type,
      );
    const activeToolUseTurns = new Set<number>();
    let cursor = messages.length - 1;
    while (cursor >= 0) {
      let hasToolResult = false;
      while (cursor >= 0 && messages[cursor]?.role === 'user') {
        hasToolResult ||= hasBlockType(messages[cursor], 'tool_result');
        cursor--;
      }
      const assistant = messages[cursor];
      if (
        !hasToolResult ||
        !assistant ||
        assistant.role !== 'assistant' ||
        !hasBlockType(assistant, 'tool_use')
      ) {
        break;
      }
      activeToolUseTurns.add(cursor);
      cursor--;
    }

    for (const [index, message] of messages.entries()) {
      if (message.role !== 'assistant' || !Array.isArray(message.content)) {
        cleaned.push(message);
        continue;
      }

      if (!message.content.some(isUnsignedThinking)) {
        cleaned.push(message);
        continue;
      }

      if (activeToolUseTurns.has(index)) {
        throw new Error(
          'Cannot replay a tool-use turn that is still in progress because a ' +
            'thinking signature is missing. Start a new session to continue.',
        );
      }

      const filtered = message.content.filter(
        (block) => !isUnsignedThinking(block),
      );
      if (filtered.length > 0) {
        cleaned.push({ ...message, content: filtered });
      }
    }

    return cleaned;
  }

  /**
   * DeepSeek's anthropic-compatible API rejects follow-up requests when an
   * assistant turn carrying `tool_use` omits a thinking block while thinking
   * mode is on, returning HTTP 400 ("The content[].thinking in the thinking
   * mode must be passed back to the API."). The model can legitimately
   * return a tool round without thinking content, so prepend a synthetic
   * empty thinking block when one is missing.
   *
   * Live verification against api.deepseek.com/anthropic confirmed the
   * trigger is specific to tool_use turns — plain-text assistant turns
   * without thinking are accepted unchanged. We mirror that boundary here
   * to avoid bloating replay history with synthetic blocks for turns the
   * API already accepts.
   *
   * Should be paired with `fillMissingThinkingSignatures` running first
   * so that signature-less `thinking` blocks become compliant in place
   * (preserving their original text), and this pass then sees them as
   * already-satisfying. https://github.com/QwenLM/qwen-code/issues/3786
   *
   * 日本語
   * DeepSeek の Anthropic 互換 API は、thinking モード有効時に `tool_use` を持つ assistant ターンが
   * thinking ブロックを省略していると、後続リクエストを HTTP 400（"The content[].thinking in the
   * thinking mode must be passed back to the API."）で拒否する。モデルは正当に思考内容なしの
   * ツールラウンドを返すことがあるため、欠けている場合は合成した空の thinking ブロックを先頭に追加する。
   *
   * api.deepseek.com/anthropic での実機検証により、この条件は tool_use ターンに固有だと確認された —
   * thinking のないプレーンテキストの assistant ターンはそのまま受け付けられる。API が既に受け付ける
   * ターンに合成ブロックを足して再送履歴を膨らませないよう、ここでも同じ境界に合わせている。
   *
   * 先に `fillMissingThinkingSignatures` を実行する組み合わせで使うべきで、そうすると署名なしの
   * `thinking` ブロックがその場で仕様準拠になり（元のテキストを保持）、このパスはそれらを
   * 条件を満たすものとみなす。
   */
  private injectEmptyThinkingOnToolUseTurns(
    messages: AnthropicMessageParam[],
  ): void {
    for (const message of messages) {
      if (message.role !== 'assistant') continue;
      if (!Array.isArray(message.content)) continue;

      const blocks = message.content;

      const hasToolUse = blocks.some(
        (block) => (block as { type?: string }).type === 'tool_use',
      );
      if (!hasToolUse) continue;

      const hasThinking = blocks.some((block) => {
        const t = (block as { type?: string }).type;
        return t === 'thinking' || t === 'redacted_thinking';
      });
      if (hasThinking) continue;

      // DeepSeek currently accepts an empty `signature` for synthetic
      // thinking blocks. The `signature` field is an opaque token in the
      // Anthropic spec, so this is a workaround — if DeepSeek tightens
      // validation in the future, we may need to switch to
      // `redacted_thinking` or another approach.
      // DeepSeek は現在、合成 thinking ブロックの空の `signature` を受け付ける。Anthropic 仕様では
      // `signature` は不透明なトークンなので、これは回避策である — 将来 DeepSeek が検証を厳しくしたら、
      // `redacted_thinking` など別の方法に切り替える必要があるかもしれない。
      // 【補足】`as unknown as T` は二段階の型アサーション。SDK の型と互換のないオブジェクトを
      // 強制的に T として扱う（型チェックを意図的に回避している）。
      const emptyThinking = {
        type: 'thinking',
        thinking: '',
        signature: '',
      } as unknown as AnthropicContentBlockParam;
      message.content = [emptyThinking, ...blocks];
    }
  }

  /**
   * Strip a trailing empty-content assistant message, or append a
   * synthetic user turn to satisfy Anthropic's "must end with a user
   * message" requirement (Opus/Sonnet 4.6+, every 5.x family) when the
   * conversation would otherwise end on a non-empty assistant message.
   * See {@link ConvertLlmRequestToAnthropicOptions.stripTrailingAssistantPrefill}.
   *
   * 日本語
   * 末尾の中身が空の assistant メッセージを取り除く。または、会話が空でない assistant メッセージで
   * 終わってしまう場合に、Anthropic の「ユーザーメッセージで終わらなければならない」要件
   * （Opus/Sonnet 4.6+、5.x の全ファミリー）を満たすため合成のユーザーターンを追加する。
   * {@link ConvertLlmRequestToAnthropicOptions.stripTrailingAssistantPrefill} を参照。
   */
  private stripTrailingAssistantPrefill(
    messages: AnthropicMessageParam[],
  ): void {
    // Phase 1: drop genuinely empty trailing assistant messages (no real
    // content — a leftover prefill artifact from history trimming/replay).
    // フェーズ 1: 本当に空の末尾 assistant メッセージを削除する（実内容なし —
    // 履歴の切り詰めや再生で残ったプリフィルの残骸）。
    // 【補足】`!` は非 null アサーション（null/undefined でないとコンパイラに伝える。実行時チェックなし）。
    while (messages.length > 0) {
      const last = messages[messages.length - 1]!;
      if (last.role !== 'assistant') return;
      if (!this.isEmptyAssistantMessage(last)) break;
      messages.pop();
    }

    // Phase 2: a real-content assistant message is still trailing — keep
    // it in history (it may carry tool_use/thinking the model needs to see
    // again) and append a synthetic user turn instead of dropping it.
    // フェーズ 2: 実内容のある assistant メッセージがまだ末尾にある — 履歴には残し（モデルが再び
    // 見る必要のある tool_use/thinking を持っているかもしれない）、削除する代わりに合成の
    // ユーザーターン（'Continue.'）を追加する。
    if (
      messages.length > 0 &&
      messages[messages.length - 1]!.role === 'assistant'
    ) {
      messages.push({
        role: 'user',
        content: [{ type: 'text', text: 'Continue.' }],
      });
    }
  }

  // 【補足】assistant メッセージが「実質的に空」か判定する。空白のみのテキストだけなら空、
  // それ以外のブロック（tool_use, thinking など）が 1 つでもあれば実内容ありとみなす。
  private isEmptyAssistantMessage(message: AnthropicMessageParam): boolean {
    const content = message.content;
    if (!content) return true;
    if (typeof content === 'string') return content.trim().length === 0;
    if (!Array.isArray(content) || content.length === 0) return true;

    for (const block of content) {
      const type = (block as { type?: string }).type;
      if (type === 'text') {
        const text = (block as { text?: string }).text;
        if (typeof text === 'string' && text.trim().length > 0) return false;
      } else {
        // Any non-text block (tool_use, thinking, etc.) is real content.
        // text 以外のブロック（tool_use, thinking など）はすべて実内容とみなす。
        return false;
      }
    }
    return true;
  }

  /**
   * Add cache_control to the last user message's content.
   * This enables prompt caching for the conversation context.
   *
   * Deliberately emits the per-session `{ type: 'ephemeral' }` shape only —
   * no `scope: 'global'`. The last user message changes every turn (it's
   * the live prompt and any tool_result blocks from the immediately prior
   * round), so cross-session reuse here has effectively zero hit rate and
   * paying the global-scope overhead would just churn cache. Under an
   * explicit `forceGlobalCacheScope` opt-in the static system prefix and
   * the last tool (which DO repeat across sessions) carry
   * `scope: 'global'` instead.
   *
   * 日本語
   * 最後のユーザーメッセージのコンテンツに cache_control を付ける。
   * これにより会話コンテキストに対するプロンプトキャッシュが有効になる。
   *
   * 意図的にセッション単位の `{ type: 'ephemeral' }` 形だけを付け、`scope: 'global'` は付けない。
   * 最後のユーザーメッセージは毎ターン変わる（現在のプロンプトや直前のラウンドの tool_result ブロック）
   * ので、ここでのセッション横断再利用のヒット率は実質ゼロで、global スコープのオーバーヘッドを払っても
   * キャッシュを入れ替えるだけになる。明示的な `forceGlobalCacheScope` のオプトイン下では、
   * セッションをまたいで実際に繰り返される静的な system の先頭部分と最後のツールが、
   * 代わりに `scope: 'global'` を持つ。
   * 【補足】volatileTailBlockCount: 末尾にある「保存履歴に残らない一時的なブロック」の数
   * （再添付された画像や自動メモリのカタログ。image-payload-references.ts の trailingReattachPartCount() が算出）。
   */
  private addCacheControlToMessages(
    messages: Anthropic.MessageParam[],
    cacheRetention: CacheRetention = 'ephemeral',
    volatileTailBlockCount = 0,
  ): void {
    // Find the last user message to add cache_control. The Anthropic docs
    // (https://docs.claude.com/en/docs/build-with-claude/prompt-caching)
    // explicitly list both `text` and `tool_result` blocks as cacheable in
    // `messages.content`. In agentic loops the last user message after
    // turn 1 is typically a tool_result-only message, so accepting both
    // types keeps the per-turn breakpoint moving forward as the
    // conversation grows (otherwise the cacheable region collapses back
    // to system+tools and turn-over-turn history never gets cached).
    //
    // cache_control を付ける最後のユーザーメッセージを探す。Anthropic のドキュメント
    // （上記 URL）は `messages.content` 内の `text` と `tool_result` ブロックを両方とも
    // キャッシュ可能と明記している。エージェントループでは 1 ターン目以降の最後のユーザーメッセージは
    // 通常 tool_result だけのメッセージなので、両方の種類を受け入れることで、会話が伸びるにつれて
    // ターンごとのブレークポイントが前へ進み続ける（そうしないとキャッシュ可能な領域が system+tools に
    // 縮み、ターンをまたぐ履歴が一切キャッシュされなくなる）。
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (msg.role === 'user') {
        const content = Array.isArray(msg.content)
          ? msg.content
          : [{ type: 'text' as const, text: msg.content }];

        if (content.length > 0) {
          // Skip the trailing volatile blocks (reattached images, the
          // request-only auto-memory catalog): stored history never reproduces
          // them, so a breakpoint there writes an entry no later request can
          // read back (issue #11627). If the whole message is volatile, use
          // an earlier user message; without one, omit the message breakpoint.
          // 末尾の一時的なブロック（再添付された画像、リクエスト専用の自動メモリカタログ）は飛ばす:
          // 保存される履歴はこれらを再現しないので、そこにブレークポイントを置くと、後のどのリクエストも
          // 読み返せないエントリを書き込むことになる（issue #11627）。メッセージ全体が一時的なものなら
          // それより前のユーザーメッセージを使い、それもなければメッセージ側のブレークポイントは省略する。
          const anchorIndex = content.length - 1 - volatileTailBlockCount;
          if (anchorIndex < 0) {
            volatileTailBlockCount = 0;
            continue;
          }
          const lastContent = content[anchorIndex];
          if (typeof lastContent === 'object' && 'type' in lastContent) {
            const type = lastContent.type;
            // Empty text blocks cannot be cached (per Anthropic docs).
            // 空のテキストブロックはキャッシュできない（Anthropic のドキュメントによる）。
            const isEmptyText =
              type === 'text' &&
              (!('text' in lastContent) || !lastContent.text);
            if ((type === 'text' || type === 'tool_result') && !isEmptyText) {
              lastContent.cache_control = {
                type: 'ephemeral',
                ...(cacheRetention === '1h' ? { ttl: '1h' as const } : {}),
              };
            }
          }
          msg.content = content;
        }
        break;
      }
    }
  }
}

/**
 * Merge consecutive assistant messages into a single message.
 *
 * When the Gemini history has consecutive model turns (e.g. from streaming
 * chunk-level recording, max_tokens recovery, or adaptive thinking splits),
 * processContent emits one Anthropic message per Content. The Anthropic API
 * requires that tool_use blocks be immediately followed by tool_result
 * blocks in the next message — consecutive assistant messages break this
 * pairing and cause HTTP 400 "tool_use ids were found without tool_result
 * blocks immediately after".
 *
 * Concatenates each side's blocks in original order rather than hoisting
 * every thinking block to the front. "Thinking blocks must come first" only
 * holds for classic (non-interleaved) extended thinking; this generator
 * unconditionally enables interleaved-thinking-2025-05-14 whenever
 * `thinking` is set (see buildPerRequestHeaders), and interleaved
 * thinking's entire point is allowing thinking blocks between tool_use
 * blocks in original generation order — hoisting all thinking blocks ahead
 * of both messages' other content destroys that order (e.g. a leading
 * `[text, thinkingX]` merged with `[thinkingY, tool_use]` previously
 * produced `[thinkingX, thinkingY, text, tool_use]`, moving `text` after
 * `thinkingY` even though it chronologically preceded it). The classic
 * single-leading-thinking-block case is unaffected by this change since
 * there is nothing to reorder in that shape either way.
 *
 * Mirrors the same-name function in the OpenAI converter.
 *
 * 日本語
 * 連続する assistant メッセージを 1 つのメッセージに結合する。
 *
 * Gemini 履歴に連続したモデルターンがある場合（例: ストリーミングのチャンク単位の記録、
 * max_tokens からの回復、adaptive thinking による分割）、processContent は Content ごとに
 * Anthropic メッセージを 1 つ出力する。Anthropic API は tool_use ブロックの直後のメッセージに
 * tool_result ブロックが来ることを要求するので、連続した assistant メッセージはこの対応を壊し、
 * HTTP 400 "tool_use ids were found without tool_result blocks immediately after" を引き起こす。
 *
 * すべての thinking ブロックを先頭に引き上げるのではなく、双方のブロックを元の順序のまま連結する。
 * 「thinking ブロックが先頭でなければならない」が成り立つのは従来型（非インターリーブ）の
 * extended thinking だけである。このジェネレーターは `thinking` が設定されていれば無条件に
 * interleaved-thinking-2025-05-14 を有効にしており（buildPerRequestHeaders 参照）、インターリーブ思考の
 * 要点はまさに thinking ブロックを生成順のまま tool_use ブロックの間に置けることにある — 両メッセージの
 * 他のコンテンツより前にすべての thinking ブロックを引き上げるとその順序が壊れる（例: 先頭の
 * `[text, thinkingX]` と `[thinkingY, tool_use]` を結合すると、以前は `[thinkingX, thinkingY, text, tool_use]`
 * になり、時系列では先だった `text` が `thinkingY` の後ろに移動していた）。従来型の「先頭に thinking
 * ブロックが 1 つ」のケースは、どちらにしても並べ替えるものがないので、この変更の影響を受けない。
 *
 * OpenAI 変換器の同名関数と同じ処理。
 * 【補足】結合時、同じ id の tool_use が重複していれば最初の 1 つだけを残す（seenToolUseIds）。
 * 結合は直前の assistant メッセージの content をその場で書き換えて行う。
 */
function mergeConsecutiveAssistantMessages(
  messages: AnthropicMessageParam[],
): AnthropicMessageParam[] {
  const merged: AnthropicMessageParam[] = [];

  for (const message of messages) {
    if (
      message.role === 'assistant' &&
      merged.length > 0 &&
      Array.isArray(message.content)
    ) {
      const lastMessage = merged[merged.length - 1]!;
      if (
        lastMessage.role === 'assistant' &&
        Array.isArray(lastMessage.content)
      ) {
        const lastBlocks = lastMessage.content as AnthropicContentBlockParam[];
        const currentBlocks = message.content as AnthropicContentBlockParam[];

        const seenToolUseIds = new Set<string>();
        const combined: AnthropicContentBlockParam[] = [
          ...lastBlocks,
          ...currentBlocks,
        ].filter((b) => {
          const t = (b as { type?: string }).type;
          if (t === 'tool_use') {
            const id = (b as { id?: string }).id;
            if (id) {
              if (seenToolUseIds.has(id)) return false;
              seenToolUseIds.add(id);
            }
          }
          return true;
        });

        lastMessage.content = combined;
        continue;
      }
    }
    merged.push(message);
  }

  return merged;
}

/**
 * Relocate the first contiguous run of `thinking`/`redacted_thinking`
 * blocks to the front of its content array, for every assistant message
 * that carries a `tool_use` block and doesn't already start with thinking.
 *
 * See {@link ConvertGeminiRequestToAnthropicOptions.ensureLeadingAssistantThinking}
 * for why this is needed: `mergeConsecutiveAssistantMessages`'s straight
 * concatenation -- and, now that reasoning episodes are no longer hoisted
 * to `parts[0]` during history consolidation, an ordinary "say a line,
 * then think, then call a tool" turn -- can leave a leading text block
 * ahead of a later thinking run, which is chronologically correct but
 * invalid on the wire for Anthropic's manual-mode extended thinking. Only
 * the first thinking run moves; every other block -- including any later
 * thinking blocks and their relative order -- is untouched, and nothing is
 * fabricated when the message has no thinking block at all.
 *
 * Applied to EVERY tool_use-bearing assistant message rather than only the
 * most recent one, for two independent reasons:
 *
 *  1. The constraint is not latest-turn-only. #3786 describes the
 *     anthropic-compatible rejection in terms of a PRIOR assistant turn
 *     carrying `tool_use`, and `injectEmptyThinkingOnToolUseTurns`
 *     correspondingly repairs every tool_use turn, not just the last. Under
 *     latest-only scoping a turn normalized while it was current reverts to
 *     the text-leading shape on the very next request, so the defect
 *     surfaces one turn after the turn that produced it.
 *  2. Latest-only scoping makes an assistant turn's serialization depend on
 *     its position in history, so the same turn goes out two different ways
 *     on consecutive requests. `addCacheControlToMessages` puts its
 *     breakpoint on the last user message, so that rewrites the cached
 *     prefix and forces a full re-read on every turn for the life of the
 *     conversation. Normalizing uniformly makes the shape position-
 *     independent and the prefix stable.
 *
 * Gated on `tool_use` because that is the boundary the wire actually
 * enforces (matching this option's documented scope and
 * `injectEmptyThinkingOnToolUseTurns`): a plain-text assistant turn that
 * doesn't lead with thinking is accepted, so reordering one would move
 * blocks for no protocol reason.
 *
 * 日本語
 * `tool_use` ブロックを持ち、まだ thinking で始まっていないすべての assistant メッセージについて、
 * 最初の連続した `thinking`/`redacted_thinking` ブロックの並びを content 配列の先頭へ移動する。
 *
 * 必要な理由は {@link ConvertGeminiRequestToAnthropicOptions.ensureLeadingAssistantThinking} を参照:
 * `mergeConsecutiveAssistantMessages` の単純な連結 — さらに、履歴の統合時に推論エピソードが
 * もう `parts[0]` へ引き上げられなくなったため、普通の「一言述べ、考え、ツールを呼ぶ」ターンも —
 * 先頭のテキストブロックが後ろの thinking の並びより前に来る形を残し得る。これは時系列としては正しいが、
 * Anthropic の manual モード extended thinking では通信上不正になる。移動するのは最初の thinking の
 * 並びだけで、他のブロック（後ろにある thinking ブロックとその相対順序も含む）には触れず、
 * メッセージに thinking ブロックが全くなければ何も作り出さない。
 * 【注意: 実装との差異】上記の {@link ConvertGeminiRequestToAnthropicOptions...} という型名は存在せず、
 * 実際のオプション型は ConvertLlmRequestToAnthropicOptions である（リンク切れ）。
 *
 * 最新のものだけでなく tool_use を持つ「すべての」assistant メッセージに適用する。理由は独立に 2 つある:
 *
 *  1. この制約は最新ターン限定ではない。#3786 は Anthropic 互換の拒否を「`tool_use` を持つ以前の
 *     assistant ターン」の観点で説明しており、`injectEmptyThinkingOnToolUseTurns` もそれに対応して
 *     最後だけでなくすべての tool_use ターンを修復する。最新限定にすると、現役のときに正規化された
 *     ターンが次のリクエストでテキスト先頭の形に戻るので、欠陥はそれを生んだターンの 1 ターン後に表面化する。
 *  2. 最新限定にすると assistant ターンのシリアライズ結果が履歴内の位置に依存し、同じターンが連続する
 *     リクエストで 2 通りの形で送られる。`addCacheControlToMessages` はブレークポイントを最後のユーザー
 *     メッセージに置くので、これはキャッシュ済みの先頭部分を書き換え、会話が続く限り毎ターン全体の
 *     再読み込みを強いる。一律に正規化すれば形が位置に依存しなくなり、先頭部分が安定する。
 *
 * `tool_use` で制御するのは、それが通信上実際に強制される境界だから（このオプションの文書化された範囲や
 * `injectEmptyThinkingOnToolUseTurns` と一致）: thinking で始まらないプレーンテキストの assistant ターンは
 * 受け付けられるので、それを並べ替えるのはプロトコル上の理由なくブロックを動かすことになる。
 */
function ensureLeadingThinkingOnToolUseAssistantMessages(
  messages: AnthropicMessageParam[],
): void {
  const blockType = (b: AnthropicContentBlockParam) =>
    (b as { type?: string }).type;
  const isThinking = (b: AnthropicContentBlockParam) => {
    const t = blockType(b);
    return t === 'thinking' || t === 'redacted_thinking';
  };

  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    if (!Array.isArray(message.content)) continue;

    const blocks = message.content as AnthropicContentBlockParam[];
    if (blocks.length === 0 || isThinking(blocks[0]!)) continue;
    if (!blocks.some((b) => blockType(b) === 'tool_use')) continue;

    const runStart = blocks.findIndex(isThinking);
    if (runStart === -1) continue;

    let runEnd = runStart;
    while (runEnd < blocks.length && isThinking(blocks[runEnd]!)) {
      runEnd++;
    }

    const run = blocks.slice(runStart, runEnd);
    const rest = [...blocks.slice(0, runStart), ...blocks.slice(runEnd)];
    message.content = [...run, ...rest];
  }
}

/**
 * Builds a first-wins predicate for deduplicating tool_result blocks by
 * tool_use_id. Anthropic rejects a message with more than one tool_result
 * for the same tool_use_id ("each `tool_use` block must have a single
 * result" -- HTTP 400); a duplicate can happen when a tool call's result is
 * recorded twice in history (a retried conversion pass, or a history source
 * that double-appends a function response). In the cases observed so far
 * the duplicate blocks are byte-identical, so first-wins vs. last-wins is
 * indistinguishable in practice -- first-wins is chosen only because it
 * requires no lookahead. id-less blocks always pass through unfiltered,
 * preserving prior behavior for blocks Anthropic doesn't validate this way.
 *
 * Two independent call sites need this: `cleanOrphanedToolCalls` (the
 * common case, a duplicate within one message) and
 * `mergeConsecutiveUserMessages` (a duplicate that only becomes
 * co-located after two originally-separate messages are combined).
 *
 * 日本語
 * tool_use_id で tool_result ブロックを重複排除するための「先勝ち（first-wins）」述語を作る。
 * Anthropic は同じ tool_use_id に対する tool_result を複数含むメッセージを拒否する
 * （"each `tool_use` block must have a single result" — HTTP 400）。重複は、ツール呼び出しの結果が
 * 履歴に 2 回記録されたとき（変換パスの再試行や、関数応答を二重に追加する履歴ソース）に起こり得る。
 * これまで観測されたケースでは重複ブロックはバイト単位で同一なので、先勝ちか後勝ちかは実質的に
 * 区別できない — 先勝ちを選んだのは先読みが不要だからにすぎない。id のないブロックは常に
 * フィルタされずに通過し、Anthropic がこの方法で検証しないブロックについて従来の挙動を保つ。
 *
 * 独立した 2 つの呼び出し箇所が必要とする: `cleanOrphanedToolCalls`（よくあるケース、1 メッセージ内の
 * 重複）と `mergeConsecutiveUserMessages`（元は別々だった 2 つのメッセージを結合して初めて同じ場所に
 * 並ぶ重複）。
 * 【補足】戻り値はクロージャ（seen 集合を内部に閉じ込めた関数）。呼ぶたびに独立した状態を持つ。
 */
function makeToolResultDeduper(): (id: string | undefined) => boolean {
  const seen = new Set<string>();
  return (id) => {
    if (!id) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  };
}

/**
 * Remove tool_use blocks that have no matching tool_result in the
 * immediately following user message, and remove tool_result blocks that
 * have no matching tool_use in the immediately preceding assistant message.
 * Also cascade-strips `thinking`/`redacted_thinking` blocks from an
 * assistant turn whenever a `tool_use` is removed from that same turn by
 * this pass AND no other `tool_use` survives in it -- the signature on
 * those blocks was computed over content that included the now-removed
 * `tool_use`, so replaying it produces Anthropic 400 "thinking blocks in
 * the latest assistant message cannot be modified". The model regenerates
 * thinking on its next turn regardless. Scoped to "no surviving tool_use"
 * rather than "any tool_use removed": a turn with `[thinking, tool_use A,
 * tool_use B]` where only B is a genuine orphan still sends A on the wire,
 * and per Anthropic's manual-mode extended-thinking contract the final
 * assistant turn of a thinking-enabled request must begin with a thinking
 * block when any `tool_use` remains in it -- stripping the thinking here
 * would trade one 400 for another.
 *
 * A `tool_use` in the very last message (no message follows it at all) is
 * never condemned as orphaned here -- "no result yet" isn't the same as
 * "no result ever": the tool may simply not have finished executing yet,
 * or this conversion may not be building the completed turn to send to
 * Anthropic at all (token counting, a resumed/replayed session snapshot,
 * a retry issued before tool execution completes, ...). Only a `tool_use`
 * whose subsequent message was actually scanned and found lacking a
 * matching `tool_result` is a genuine orphan.
 *
 * Empty messages produced by the cleanup are dropped entirely. A subsequent
 * mergeConsecutiveAssistantMessages call fixes alternation issues created
 * by a dropped assistant message sandwiched between two other assistant
 * messages; mergeConsecutiveUserMessages (later in the pipeline) does the
 * same when the sandwiching messages are user turns instead.
 *
 * Mirrors the same-name function in the OpenAI converter.
 *
 * 日本語
 * 直後の user メッセージに対応する tool_result がない tool_use ブロックと、直前の assistant メッセージに
 * 対応する tool_use がない tool_result ブロックを取り除く。さらに、このパスで同じターンから `tool_use` が
 * 取り除かれ、かつそのターンに他の `tool_use` が 1 つも残らない場合は、そのターンの
 * `thinking`/`redacted_thinking` ブロックも連鎖的に取り除く — それらのブロックの署名は、今は除去された
 * `tool_use` を含む内容に対して計算されているので、再送すると Anthropic の 400 "thinking blocks in the
 * latest assistant message cannot be modified" になる。いずれにせよモデルは次のターンで thinking を
 * 生成し直す。範囲を「何か tool_use が除去された」ではなく「tool_use が 1 つも残らない」に限定している:
 * `[thinking, tool_use A, tool_use B]` で B だけが本当の孤立なら A は送られ続け、Anthropic の manual モード
 * extended thinking の規約では、thinking 有効リクエストの最後の assistant ターンは `tool_use` が残っている
 * 限り thinking ブロックで始まらなければならない — ここで thinking を取り除くと、ある 400 を別の 400 と
 * 交換するだけになる。
 *
 * 最後のメッセージにある `tool_use`（後ろにメッセージが全くない）は、ここで孤立とはみなさない —
 * 「まだ結果がない」は「決して結果がない」と同じではない: ツールの実行がまだ終わっていないだけかもしれないし、
 * この変換が Anthropic に送る完成したターンを組み立てているのではないかもしれない（トークン数の計測、
 * 再開/再生されたセッションのスナップショット、ツール実行完了前に発行された再試行、…）。後続メッセージを
 * 実際に走査して、対応する `tool_result` がないと分かった `tool_use` だけが本当の孤立である。
 *
 * 後始末で空になったメッセージは丸ごと削除する。続く mergeConsecutiveAssistantMessages の呼び出しが、
 * 他の 2 つの assistant メッセージに挟まれた assistant メッセージが削除されて生じた交互配置の問題を直す。
 * 挟んでいるのが user ターンの場合は、（パイプラインの後段の）mergeConsecutiveUserMessages が同様に直す。
 *
 * OpenAI 変換器の同名関数と同じ処理。
 */
// 【補足】実装の流れ:
// 1. 各 assistant メッセージの tool_use を id ごとに集め、後続の連続する user メッセージを走査して、
//    「tool_result が非 tool_result ブロックより前にある」対応だけを有効（validToolUseBlocks /
//    validToolResultBlocks）として記録する。最後のメッセージの tool_use は無条件に有効扱い。
// 2. 全メッセージを再走査し、有効でない tool_use / tool_result を除外（tool_result は重複も除外）。
// 3. tool_use が除去され 1 つも残らない assistant ターンは thinking も除去し、空になれば捨てる。
// 【補足】WeakSet はオブジェクトの参照そのもの（同一性）で所属を記録する集合。同じ id でも別オブジェクト
// なら区別でき、GC の妨げにもならない。
function cleanOrphanedToolCalls(
  messages: AnthropicMessageParam[],
): AnthropicMessageParam[] {
  const validToolUseBlocks = new WeakSet<object>();
  const validToolResultBlocks = new WeakSet<object>();

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    if (message.role !== 'assistant' || !Array.isArray(message.content)) {
      continue;
    }

    const blocks = message.content as AnthropicContentBlockParam[];
    const toolUseBlocks = new Map<string, AnthropicContentBlockParam>();
    for (const block of blocks) {
      if ((block as { type?: string }).type === 'tool_use') {
        const id = (block as { id?: string }).id;
        if (id && !toolUseBlocks.has(id)) toolUseBlocks.set(id, block);
      }
    }
    if (toolUseBlocks.size === 0) continue;

    // No message follows this assistant turn at all -- these tool_use
    // blocks are unresolved (the tool hasn't finished executing yet, or
    // this conversion isn't building the completed turn for Anthropic at
    // all, e.g. a token-count pass or a mid-tool-call snapshot), not
    // orphaned. Protect them from the filter below. A genuine orphan
    // requires a subsequent message that was actually scanned and found
    // to lack a matching tool_result -- "history ends here" is not that.
    // この assistant ターンの後ろにメッセージが全くない — これらの tool_use ブロックは孤立ではなく
    // 未解決（ツールの実行がまだ終わっていない、あるいはこの変換が Anthropic 向けの完成したターンを
    // 組み立てていない。例: トークン数計測のパスやツール呼び出し途中のスナップショット）。下のフィルターから
    // 保護する。本当の孤立とは、後続メッセージを実際に走査し、対応する tool_result がないと判明したもの —
    // 「履歴がここで終わっている」はそれに当たらない。
    if (i === messages.length - 1) {
      for (const block of toolUseBlocks.values()) {
        validToolUseBlocks.add(block as object);
      }
      continue;
    }

    for (let j = i + 1; j < messages.length; j++) {
      const nextMessage = messages[j];
      if (
        !nextMessage ||
        nextMessage.role !== 'user' ||
        !Array.isArray(nextMessage.content)
      ) {
        break;
      }

      let seenNonToolResult = false;
      for (const block of nextMessage.content as AnthropicContentBlockParam[]) {
        if ((block as { type?: string }).type === 'tool_result') {
          const id = (block as { tool_use_id?: string }).tool_use_id;
          const toolUseBlock = id ? toolUseBlocks.get(id) : undefined;
          if (!seenNonToolResult && toolUseBlock) {
            validToolUseBlocks.add(toolUseBlock as object);
            validToolResultBlocks.add(block as object);
          }
        } else {
          seenNonToolResult = true;
        }
      }
    }
  }

  const cleaned: AnthropicMessageParam[] = [];
  for (const message of messages) {
    if (!Array.isArray(message.content)) {
      cleaned.push(message);
      continue;
    }

    const blocks = message.content as AnthropicContentBlockParam[];
    const hasToolUse = blocks.some(
      (b) => (b as { type?: string }).type === 'tool_use',
    );
    const hasToolResult = blocks.some(
      (b) => (b as { type?: string }).type === 'tool_result',
    );

    if (!hasToolUse && !hasToolResult) {
      cleaned.push(message);
      continue;
    }

    let toolUseRemoved = false;
    const keepToolResult = makeToolResultDeduper();

    const filtered = blocks.filter((b) => {
      const t = (b as { type?: string }).type;
      if (t === 'tool_use') {
        const id = (b as { id?: string }).id;
        const keep = !id || validToolUseBlocks.has(b as object);
        if (!keep) toolUseRemoved = true;
        return keep;
      }
      if (t === 'tool_result') {
        const id = (b as { tool_use_id?: string }).tool_use_id;
        if (!id) return true;
        if (!validToolResultBlocks.has(b as object)) return false;
        return keepToolResult(id);
      }
      return true;
    });

    // A tool_use was stripped from this turn and none survives -- any
    // thinking/redacted_thinking sibling in the same turn is now
    // untrustworthy (see function doc). If a tool_use survives, the
    // thinking sibling is left in place: it's still needed to satisfy
    // Anthropic's manual-mode "final turn must begin with thinking when a
    // tool_use is present" rule, and only cascading on total removal keeps
    // this narrower than a blanket "any removal" rule. tool_use/thinking
    // only ever co-occur on assistant messages, but the role check is
    // defensive.
    //
    // このターンから tool_use が取り除かれ、1 つも残っていない — 同じターンの thinking/redacted_thinking
    // は今や信頼できない（関数のドキュメント参照）。tool_use が残っていれば thinking はそのまま残す:
    // Anthropic の manual モードの「tool_use があるとき最後のターンは thinking で始まらなければならない」
    // 規則を満たすために依然必要であり、全除去のときだけ連鎖させることで、「何か除去されたら」という
    // 一律の規則より範囲を狭く保てる。tool_use/thinking が同居するのは assistant メッセージだけだが、
    // role のチェックは防御的に入れている。
    const survivingToolUse = filtered.some(
      (b) => (b as { type?: string }).type === 'tool_use',
    );
    const finalBlocks =
      toolUseRemoved && !survivingToolUse && message.role === 'assistant'
        ? filtered.filter((b) => {
            const t = (b as { type?: string }).type;
            return t !== 'thinking' && t !== 'redacted_thinking';
          })
        : filtered;

    if (finalBlocks.length > 0) {
      cleaned.push({ ...message, content: finalBlocks });
    } else {
      debugLogger.debug(
        'cleanOrphanedToolCalls: dropping message with only orphaned tool blocks',
      );
    }
  }

  return cleaned;
}

/**
 * Drops any `thinking` block with empty text from a non-latest assistant
 * turn (dropping the whole message if that empties it out). An Anthropic
 * `thinking` block's signature is computed over its own text content; a
 * block with no text at all cannot represent valid signed reasoning
 * regardless of whether a signature is present. This arises when a
 * `redacted_thinking` block -- whose opaque `data` doesn't survive the
 * Gemini-`Part` round trip, see
 * {@link AnthropicContentConverter.convertAnthropicResponseToLlm} --
 * is replayed back through history construction as an empty-text
 * `thinking` block.
 *
 * Scoped to non-latest assistant turns, matching Anthropic's contract that
 * the latest assistant turn's signatures must replay byte-exact: a
 * signed, empty-text `thinking` block is not inherently invalid (see
 * geminiChat.ts's flushThoughtEpisode, which deliberately keeps this same
 * shape as still potentially replayable when it belongs to the ACTIVE
 * turn). This pass drops it only from earlier, non-latest turns, where
 * Anthropic doesn't require prior thinking to survive verbatim -- do not
 * broaden it to the latest turn on the theory that the shape itself is
 * unreplayable; that would delete a legitimately signed episode from an
 * active tool loop.
 *
 * This was originally one guard inside a larger `pruneUntrustworthyThinking`
 * pass that also tried to detect and downgrade a non-latest, thinking-only
 * turn whose `tool_use` had gone stale in an earlier trim (a cross-turn
 * complement to {@link cleanOrphanedToolCalls}'s same-turn cascade). That
 * broader heuristic was removed after review: it could not distinguish "this
 * turn's tool_use was removed by an earlier trim" from "this turn was
 * always thinking-only" (both are structurally identical by the time it
 * ran), it ran before the passes that already handle unsigned thinking
 * correctly (reordering caused them to stop recognizing thinking it had
 * already re-typed as text), its DeepSeek exclusion only covered one of
 * DeepSeek's two thinking modes, and live A/B verification against a real
 * session showed it re-typing a thinking-only turn on the very next
 * request just because a newer assistant turn had been appended --
 * invalidating a cache breakpoint and adding token cost for content that
 * was never actually invalid. Investigation into this codebase's actual
 * compaction (`chatCompressionService` is full-history, not a partial
 * trim that could strand a `tool_use`) and orphan-repair
 * (`repairOrphanedToolUseTurns` already synthesizes an error
 * `tool_result` for a genuine cross-turn orphan before it would reach this
 * pass) did not reproduce the state the broader heuristic existed to
 * clean up. This guard is the one part of that pass that is unconditionally
 * correct regardless of that heuristic's premise, so it's kept on its own.
 *
 * 日本語
 * 最新ではない assistant ターンから、テキストが空の `thinking` ブロックを削除する（それでメッセージが
 * 空になればメッセージごと削除）。Anthropic の `thinking` ブロックの署名はそのテキスト内容に対して
 * 計算されるので、テキストが全くないブロックは、署名の有無にかかわらず正当な署名付き推論を表せない。
 * これは、`redacted_thinking` ブロック — その不透明な `data` は Gemini `Part` への往復変換で失われる。
 * {@link AnthropicContentConverter.convertAnthropicResponseToLlm} 参照 — が、履歴の構築を通じて
 * テキストが空の `thinking` ブロックとして再送されるときに生じる。
 *
 * 範囲を最新以外の assistant ターンに限定しているのは、「最新の assistant ターンの署名はバイト単位で
 * 完全に再送しなければならない」という Anthropic の規約に合わせるため: 署名付きで空テキストの
 * `thinking` ブロックは本質的に不正なわけではない（geminiChat.ts の flushThoughtEpisode 参照。そこでは
 * 実行中のターンに属する場合、この同じ形を再送可能性のあるものとして意図的に残している）。このパスが
 * 削除するのは、Anthropic が以前の thinking の逐語的な保持を要求しない、より前の最新でないターンからだけ
 * である — 形そのものが再送不能だという理屈で最新ターンにまで広げてはならない。そうすると実行中の
 * ツールループから正当に署名されたエピソードを削除してしまう。
 * 【注意: 実装との差異】geminiChat.ts は現在 packages/core/src/core/llm-chat.ts に改名されており、
 * flushThoughtEpisode もそちらにある。
 *
 * これは元々、より大きな `pruneUntrustworthyThinking` パス内のガードの 1 つだった。そのパスは、
 * 以前の切り詰めで `tool_use` が古くなった、最新でない thinking だけのターンを検出して格下げすることも
 * 試みていた（{@link cleanOrphanedToolCalls} の同一ターン内の連鎖を、ターン横断で補うもの）。その広い
 * ヒューリスティックはレビュー後に削除された: 「このターンの tool_use は以前の切り詰めで除去された」と
 * 「このターンは元から thinking だけだった」を区別できず（実行時点では構造的に同一）、署名なし thinking を
 * 既に正しく扱うパスより前に走り（並べ替えにより、それらのパスはテキストに型変更済みの thinking を
 * 認識しなくなった）、DeepSeek の除外は 2 つある thinking モードの片方しかカバーせず、実際のセッションでの
 * A/B 検証では、新しい assistant ターンが追加されたというだけで次のリクエストで thinking だけのターンを
 * 型変更していた — 実際には一度も不正でなかった内容のために、キャッシュブレークポイントを無効にし
 * トークンコストを増やしていた。このコードベースの実際の圧縮処理（`chatCompressionService` は履歴全体を
 * 対象とし、`tool_use` を取り残すような部分的切り詰めではない）と孤立修復（`repairOrphanedToolUseTurns` は、
 * 本当のターン横断の孤立に対し、このパスに届く前にエラーの `tool_result` を合成する）を調べても、
 * 広いヒューリスティックが片付けようとしていた状態は再現しなかった。このガードは、そのヒューリスティックの
 * 前提にかかわらず無条件に正しい唯一の部分なので、単独で残している。
 */
function dropEmptyTextThinkingBlocks(
  messages: AnthropicMessageParam[],
): AnthropicMessageParam[] {
  let latestAssistantIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === 'assistant') {
      latestAssistantIdx = i;
      break;
    }
  }

  const out: AnthropicMessageParam[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role !== 'assistant' || !Array.isArray(msg.content)) {
      out.push(msg);
      continue;
    }
    if (i === latestAssistantIdx) {
      out.push(msg);
      continue;
    }

    const blocks = msg.content as AnthropicContentBlockParam[];
    const filtered = blocks.filter((raw) => {
      const bType = (raw as { type?: string }).type;
      const bThinkingRaw = (raw as { thinking?: unknown }).thinking;
      const bThinking =
        typeof bThinkingRaw === 'string' ? bThinkingRaw : undefined;
      return !(
        bType === 'thinking' &&
        (bThinking === undefined || bThinking.length === 0)
      );
    });

    if (filtered.length === 0) continue;
    out.push({ role: msg.role, content: filtered });
  }
  return out;
}

// 【補足】連続する user メッセージを 1 つに結合する。結合後は tool_result ブロックを先頭に集め
// （Anthropic は tool_result がメッセージの先頭にあることを要求する）、その他のブロックを後ろに並べる。
// cleanOrphanedToolCalls による assistant 削除の結果、user が連続した場合の交互配置もここで直る。
function mergeConsecutiveUserMessages(
  messages: AnthropicMessageParam[],
): AnthropicMessageParam[] {
  const merged: AnthropicMessageParam[] = [];

  for (const message of messages) {
    const lastMessage = merged[merged.length - 1];
    if (
      message.role === 'user' &&
      lastMessage?.role === 'user' &&
      Array.isArray(message.content) &&
      Array.isArray(lastMessage.content)
    ) {
      const combined = [
        ...(lastMessage.content as AnthropicContentBlockParam[]),
        ...(message.content as AnthropicContentBlockParam[]),
      ];
      // Two originally-separate user messages can each carry a valid
      // tool_result for the same tool_use_id (cleanOrphanedToolCalls only
      // dedupes within a single message, before this merge combines
      // several into one). Re-apply the same first-wins dedup here so a
      // cross-message duplicate can't survive the merge and reach the
      // wire as two tool_result blocks for one tool_use_id.
      // 元は別々だった 2 つの user メッセージが、同じ tool_use_id に対する有効な tool_result をそれぞれ
      // 持つことがある（cleanOrphanedToolCalls が重複排除するのは単一メッセージ内だけで、それはこの結合が
      // 複数を 1 つにまとめるより前に行われる）。ここで同じ先勝ちの重複排除を再適用し、メッセージをまたぐ
      // 重複が結合後に残って、1 つの tool_use_id に対する 2 つの tool_result として送られないようにする。
      const keepToolResult = makeToolResultDeduper();
      const toolResults = combined.filter((b) => {
        if ((b as { type?: string }).type !== 'tool_result') return false;
        const id = (b as { tool_use_id?: string }).tool_use_id;
        return keepToolResult(id);
      });
      lastMessage.content = [
        ...toolResults,
        ...combined.filter(
          (b) => (b as { type?: string }).type !== 'tool_result',
        ),
      ];
      continue;
    }
    merged.push(message);
  }

  return merged;
}
