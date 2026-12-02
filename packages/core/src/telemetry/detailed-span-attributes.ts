/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Span } from '@opentelemetry/api';
import type { Config } from '../config/config.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { isTelemetrySdkInitialized } from './sdk.js';
import { DEFAULT_SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH } from './constants.js';
import { extractLlmContent, stringifyGenAiJson } from './gen-ai-content.js';

// 【補足】このファイルの役割: プロンプト本文・モデル応答・ツール引数/結果といった「機微な（sensitive）」内容を、
// OpenTelemetry GenAI セマンティック規約の属性（gen_ai.input.messages、gen_ai.output.messages、
// gen_ai.tool.call.arguments など）としてスパンに書き込むヘルパー群。
// - テレメトリ SDK が初期化済みかつ設定 includeSensitiveSpanAttributes が true のときだけ書き込む
//   （既定は無効。個人情報や機密コードが外部の収集基盤に送られるのを防ぐため）。
// - 長さは設定 sensitiveSpanAttributeMaxLength（constants.ts）で制限し、超えたら切り詰める。
// 主な利用元: packages/cli/src/acp-integration/session/Session.ts（AgentOutputMessageCapture など）、
// packages/core/src/core/client.ts（telemetry/index.ts 経由で再エクスポート）。@deprecated の関数は旧 API との互換用。

const SHORT_TRUNCATION_SUFFIX = '...[TRUNCATED]';
const debugLogger = createDebugLogger('GEN_AI_CONTENT');

// 【補足】機微な属性を書き込んでよいか（SDK 初期化済み かつ 設定で有効）。
export function areSensitiveSpanAttributesEnabled(config: Config): boolean {
  return (
    isTelemetrySdkInitialized() &&
    config.getTelemetryIncludeSensitiveSpanAttributes()
  );
}

// 【補足】content を maxSize 文字以内に切り詰める。originalLength は「元の本来の長さ」で、content が
// すでに上流で切られている場合に元の長さを伝えるためのもの。戻り値の truncated で切り詰めの有無を返す。
// 分岐:
//  1. 元も現在も上限内 → そのまま（truncated: false）
//  2. 上流ですでに切られているが現在は上限内 → そのまま（truncated: true）
//  3. 上限超過 → 末尾に説明付きのサフィックスを付けて上限ちょうどに収める。
//     サフィックス自体が上限以上なら短いサフィックス '...[TRUNCATED]' を使い、それも入らなければそれ自体を切る。
// 引数が不正（負数・非整数・矛盾）なら TypeError。
export function truncateContent(
  content: string,
  maxSize: number = DEFAULT_SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH,
  originalLength: number = content.length,
): { content: string; truncated: boolean } {
  if (!Number.isSafeInteger(maxSize) || maxSize < 1) {
    throw new TypeError(
      `maxSize must be a positive safe integer, got ${String(maxSize)}`,
    );
  }
  if (!Number.isSafeInteger(originalLength) || originalLength < 0) {
    throw new TypeError(
      `originalLength must be a non-negative safe integer, got ${String(
        originalLength,
      )}`,
    );
  }
  if (originalLength < content.length) {
    throw new TypeError(
      `originalLength must be greater than or equal to content length, got ${originalLength} for content length ${content.length}`,
    );
  }

  if (originalLength <= maxSize && content.length <= maxSize) {
    return { content, truncated: false };
  }
  if (originalLength > content.length && content.length <= maxSize) {
    return { content, truncated: true };
  }
  const suffix = `\n\n[TRUNCATED - Content exceeds configured limit of ${maxSize} characters]`;
  if (suffix.length >= maxSize) {
    if (SHORT_TRUNCATION_SUFFIX.length >= maxSize) {
      return {
        content: SHORT_TRUNCATION_SUFFIX.slice(0, maxSize),
        truncated: true,
      };
    }
    return {
      content:
        content.slice(0, maxSize - SHORT_TRUNCATION_SUFFIX.length) +
        SHORT_TRUNCATION_SUFFIX,
      truncated: true,
    };
  }
  return {
    content: content.slice(0, maxSize - suffix.length) + suffix,
    truncated: true,
  };
}

function getMaxContentSize(config: Config): number {
  return config.getTelemetrySensitiveSpanAttributeMaxLength();
}

// 【補足】接頭辞（例: '[USER PROMPT]\n'）を付けてから切り詰める。originalLength は接頭辞を含まない本文の長さ。
function truncatePrefixedContent(
  prefix: string,
  content: string,
  maxSize: number,
): { content: string; truncated: boolean; originalLength: number } {
  const prefixedContent = `${prefix}${content}`;
  const result = truncateContent(prefixedContent, maxSize);
  return {
    ...result,
    originalLength: content.length,
  };
}

// --- Interaction Span: User Prompt ---
// --- Interaction スパン: ユーザープロンプト ---

// 【補足】ユーザーのプロンプトを GenAI 規約の gen_ai.input.messages（role: user）として記録する。空白のみなら何もしない。
export function addAgentInputMessageAttributes(
  config: Config,
  span: Span,
  promptText: string,
): void {
  if (
    !areSensitiveSpanAttributesEnabled(config) ||
    promptText.trim().length === 0
  ) {
    return;
  }
  writeJsonAttribute(config, span, 'gen_ai.input.messages', [
    {
      role: 'user',
      parts: [{ type: 'text', content: promptText }],
    },
  ]);
}

// 【補足】エージェントの最終応答テキストを gen_ai.output.messages（role: assistant + finish_reason）として記録する。
// 終了理由が正規化できない（未指定）場合は書き込まない。
export function addAgentOutputMessageAttributes(
  config: Config,
  span: Span,
  responseText: string,
  finishReason: string,
): void {
  if (
    !areSensitiveSpanAttributesEnabled(config) ||
    responseText.trim().length === 0
  ) {
    return;
  }
  const reason = normalizeAgentFinishReason(finishReason);
  if (!reason) return;
  writeJsonAttribute(config, span, 'gen_ai.output.messages', [
    {
      role: 'assistant',
      parts: [{ type: 'text', content: responseText }],
      finish_reason: reason,
    },
  ]);
}

// 【補足】プロバイダー固有の終了理由（Gemini の 'MAX_TOKENS'、OpenAI の 'tool_calls' 等）を、GenAI 規約の
// 語彙（stop / length / tool_call / content_filter）に正規化する。未知の値は小文字化してそのまま返す。
function normalizeAgentFinishReason(
  finishReason: string | undefined,
): string | undefined {
  const reason = finishReason?.trim().toLowerCase();
  if (!reason || reason === 'finish_reason_unspecified') return undefined;
  if (reason === 'stop') return 'stop';
  if (reason === 'max_tokens') return 'length';
  if (
    reason === 'tool_calls' ||
    reason === 'function_call' ||
    reason === 'tool_call'
  ) {
    return 'tool_call';
  }
  if (
    reason === 'safety' ||
    reason === 'recitation' ||
    reason === 'language' ||
    reason === 'blocklist' ||
    reason === 'prohibited_content' ||
    reason === 'spii' ||
    reason === 'image_safety' ||
    reason === 'image_prohibited_content' ||
    reason === 'image_recitation' ||
    reason === 'image_other'
  ) {
    return 'content_filter';
  }
  return reason;
}

// 【補足】ストリーミング応答のテキストを蓄積し、最終応答をスパン属性として書き込むための状態保持クラス。
// Session.ts がプロンプト処理ごとに生成し、次の順で呼ぶ:
//   beginResponse() → appendText()（チャンクごと）/ observeFinishReason() → [リトライ時 restartAttempt()]
//   → commitResponse(hasToolCalls) → writeToSpan(span)
// 上限長を超えたら overflow として記録自体を諦める（【推測】途中で切れた応答を「最終応答」として出さないため）。
// ツール呼び出しを含む応答は最終応答ではないのでコミットしない。
export class AgentOutputMessageCapture {
  private readonly enabled: boolean;
  private readonly maxLength: number;
  private responseText = '';
  private finishReason: string | undefined;
  private overflow = false;
  private committed: { responseText: string; finishReason: string } | undefined;

  constructor(private readonly config: Config) {
    this.enabled = areSensitiveSpanAttributesEnabled(config);
    this.maxLength = this.enabled
      ? config.getTelemetrySensitiveSpanAttributeMaxLength()
      : 0;
  }

  beginResponse(): void {
    if (!this.enabled) return;
    this.clearResponse();
    this.committed = undefined;
  }

  appendText(text: string): void {
    if (!this.enabled || !text || this.overflow) return;
    const remaining = this.maxLength - this.responseText.length;
    if (text.length > remaining) {
      this.responseText = '';
      this.overflow = true;
      this.committed = undefined;
      return;
    }
    this.responseText += text;
  }

  observeFinishReason(finishReason: string | undefined): void {
    if (!this.enabled) return;
    const normalized = normalizeAgentFinishReason(finishReason);
    if (normalized) this.finishReason = normalized;
  }

  // 【補足】リトライ時に呼ぶ。preserveText が false なら蓄積テキストも捨て、true なら終了理由だけリセットする。
  restartAttempt(preserveText: boolean): void {
    if (!this.enabled) return;
    if (!preserveText) {
      this.clearResponse();
    } else {
      this.finishReason = undefined;
    }
    this.committed = undefined;
  }

  commitResponse(hasToolCalls: boolean): void {
    if (
      !this.enabled ||
      hasToolCalls ||
      this.overflow ||
      this.responseText.trim().length === 0 ||
      !this.finishReason
    ) {
      this.committed = undefined;
      return;
    }
    this.committed = {
      responseText: this.responseText,
      finishReason: this.finishReason,
    };
  }

  writeToSpan(span: Span | undefined): void {
    if (!span || !this.committed) return;
    addAgentOutputMessageAttributes(
      this.config,
      span,
      this.committed.responseText,
      this.committed.finishReason,
    );
  }

  private clearResponse(): void {
    this.responseText = '';
    this.finishReason = undefined;
    this.overflow = false;
  }
}

// 【補足】ユーザープロンプトを独自属性 new_context（'[USER PROMPT]\n' 接頭辞付き）として記録する。
// 切り詰めた場合は new_context_truncated / new_context_original_length も付ける。
// `...(truncated && {...})` は truncated が false のとき `...false` となり何も展開されないイディオム。
export function addUserPromptAttributes(
  config: Config,
  span: Span,
  promptText: string,
): void {
  if (!areSensitiveSpanAttributesEnabled(config) || !promptText) return;

  const { content, truncated, originalLength } = truncatePrefixedContent(
    `[USER PROMPT]\n`,
    promptText,
    getMaxContentSize(config),
  );
  span.setAttributes({
    new_context: content,
    ...(truncated && {
      new_context_truncated: true,
      new_context_original_length: originalLength,
    }),
  });
}

/**
 * @deprecated Provider-final requests are captured by the GenAI exchange.
 * （非推奨: プロバイダーへ最終的に送るリクエストは GenAI exchange 側で記録される。）
 * 【補足】システムプロンプトを gen_ai.system_instructions として記録する旧 API。
 */
export function addSystemPromptAttributes(
  config: Config,
  span: Span,
  systemInstruction: unknown,
): void {
  if (!areSensitiveSpanAttributesEnabled(config)) return;
  const parts = extractLlmContent({
    config: { systemInstruction },
  }).systemInstructions;
  if (parts !== undefined) {
    writeJsonAttribute(config, span, 'gen_ai.system_instructions', parts);
  }
}

/**
 * @deprecated Provider-final requests are captured by the GenAI exchange.
 * （非推奨: プロバイダーへ最終的に送るリクエストは GenAI exchange 側で記録される。）
 * 【補足】ツール定義を gen_ai.tool.definitions として記録する旧 API。要素がすべて functionDeclarations を
 * 持つ形ならそのまま、そうでなければ 1 つの functionDeclarations に包んでから抽出する。
 */
export function addToolSchemaAttributes(
  config: Config,
  span: Span,
  tools: unknown[] | undefined,
): void {
  if (!areSensitiveSpanAttributesEnabled(config) || tools === undefined) return;
  const providerTools = tools.every(
    (tool) =>
      typeof tool === 'object' &&
      tool !== null &&
      Object.hasOwn(tool, 'functionDeclarations'),
  )
    ? tools
    : [{ functionDeclarations: tools }];
  const definitions = extractLlmContent({
    config: { tools: providerTools },
  }).toolDefinitions;
  if (definitions !== undefined) {
    writeJsonAttribute(config, span, 'gen_ai.tool.definitions', definitions);
  }
}

/**
 * @deprecated Provider responses are captured by the GenAI exchange.
 * This compatibility helper writes nothing without an explicit finish reason.
 * （非推奨: プロバイダーの応答は GenAI exchange 側で記録される。
 * この互換用ヘルパーは、明示的な終了理由が無ければ何も書き込まない。）
 * 【補足】第 4 引数は旧シグネチャでは元の長さ（number）、新しい使い方では終了理由（string）を受け付ける。
 */
export function addModelOutputAttributes(
  config: Config,
  span: Span,
  responseText: string | undefined,
  originalLengthOrFinishReason?: number | string,
  finishReason?: string,
): void {
  if (!areSensitiveSpanAttributesEnabled(config) || responseText === undefined)
    return;
  const reason =
    typeof originalLengthOrFinishReason === 'string'
      ? originalLengthOrFinishReason
      : finishReason;
  if (!reason) return;
  addAgentOutputMessageAttributes(config, span, responseText, reason);
}

/**
 * @deprecated Use addToolArgumentsAttributes with the final invocation params.
 * Only JSON object strings produce a standard arguments attribute.
 * （非推奨: 最終的な呼び出しパラメータで addToolArgumentsAttributes を使うこと。
 * JSON オブジェクトの文字列だけが標準の arguments 属性になる。JSON として解析できなければ何もしない。）
 */
export function addToolInputAttributes(
  config: Config,
  span: Span,
  _toolName: string,
  toolInput: string,
): void {
  let value: unknown;
  try {
    value = JSON.parse(toolInput);
  } catch {
    return;
  }
  addToolArgumentsAttributes(config, span, value);
}

/**
 * @deprecated Use addToolCallResultAttributes with the final FunctionResponse.
 * Only JSON object strings produce a standard result attribute.
 * （非推奨: 最終的な FunctionResponse で addToolCallResultAttributes を使うこと。
 * JSON オブジェクトの文字列だけが標準の result 属性になる。）
 */
export function addToolResultAttributes(
  config: Config,
  span: Span,
  _toolName: string,
  toolResult: string,
): void {
  let value: unknown;
  try {
    value = JSON.parse(toolResult);
  } catch {
    return;
  }
  addToolCallResultAttributes(config, span, value);
}

// 【補足】ツール呼び出しの引数を gen_ai.tool.call.arguments として記録する（オブジェクトのみ、requireObject=true）。
export function addToolArgumentsAttributes(
  config: Config,
  span: Span,
  argumentsValue: unknown,
): void {
  if (!areSensitiveSpanAttributesEnabled(config)) return;
  writeJsonAttribute(
    config,
    span,
    'gen_ai.tool.call.arguments',
    argumentsValue,
    true,
  );
}

// 【補足】ツール実行結果を gen_ai.tool.call.result として記録する（オブジェクトのみ）。
export function addToolCallResultAttributes(
  config: Config,
  span: Span,
  result: unknown,
): void {
  if (!areSensitiveSpanAttributesEnabled(config)) return;
  writeJsonAttribute(config, span, 'gen_ai.tool.call.result', result, true);
}

/**
 * @deprecated Sensitive GenAI attributes no longer use process-global state.
 * （非推奨: 機微な GenAI 属性はもはやプロセスグローバルな状態を使わない。）
 */
export function clearDetailedSpanState(): void {
  // Compatibility no-op.
  // 互換性のための何もしない関数。
}

// 【補足】value を上限長付きで JSON 文字列化し、スパン属性 key として設定する共通処理。
// シリアライズ失敗・属性設定失敗はデバッグログに残すだけで例外を外に出さない。
function writeJsonAttribute(
  config: Config,
  span: Span,
  key: string,
  value: unknown,
  requireObject = false,
): void {
  let serialized: string | undefined;
  try {
    serialized = stringifyGenAiJson(
      value,
      getMaxContentSize(config),
      requireObject,
    );
  } catch {
    debugLogger.debug(`Failed to serialize ${key} span attribute`);
    return;
  }
  if (serialized === undefined) return;
  try {
    span.setAttribute(key, serialized);
  } catch {
    debugLogger.debug(`Failed to set ${key} span attribute`);
  }
}
