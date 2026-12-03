/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: アプリ内部の中立リクエスト（ModelStreamRequest）を、
// Google Gemini の generateContent API 用のリクエスト（@google/genai の GenerateContentParameters）へ変換する。
// - 呼び出し元: transport/impl/geminiTransport.ts の stream()。
// - 会話履歴・システムプロンプト・ツール定義・生成パラメーター・思考（thinking）設定をすべてここで詰め替える。
// - Gemini はロール名（'model'）、ツール結果の形式（functionResponse）、JSON Schema の対応範囲などが
//   OpenAI/Anthropic と異なるため、その差分吸収がこのファイルの主な仕事。

import {
  FunctionCallingConfigMode,
  type Content,
  type FunctionDeclaration,
  type GenerateContentConfig,
  type GenerateContentParameters,
  type Part,
} from '@google/genai';
import type {
  ModelInputContentBlock,
  ModelStreamMessage,
  ModelStreamRequest,
  ModelStreamTool,
  ModelToolChoice,
} from '../../../../modelStreamRequest.js';
import { ModelImageUtils } from '../../../../utils/modelImageUtils.js';
import { ModelThinkingUtils } from '../../../../utils/modelThinkingUtils.js';
import { ModelWireUtils } from '../../../../utils/modelWireUtils.js';

/**
 * 把协议无关推理入参映射为 Gemini `generateContent` 请求。
 *
 * - system 消息合并为 `systemInstruction`；user/assistant/tool 分别投影为
 *   `contents` 里的 user/model 角色，工具结果用 `functionResponse` 回填。
 * - assistant 历史里的 toolCalls 转 `functionCall`；Gemini 没有调用 id，回填
 *   `functionResponse.name` 时按同一份历史里的 id→name 表还原。
 * - tools 转 `functionDeclarations`；toolChoice 映射
 *   AUTO/ANY/NONE，具名策略追加 allowedFunctionNames。
 * - 生成参数落 `generationConfig`；思考只发支持思考的模型，关闭用
 *   thinkingBudget=0，档位/预算映射为对应 token budget。
 *
 * 日本語
 * プロトコルに依存しない推論入力を Gemini `generateContent` リクエストへ変換する。
 *
 * - system メッセージは `systemInstruction` にまとめる。user/assistant/tool はそれぞれ
 *   `contents` 内の user/model ロールへ変換し、ツール結果は `functionResponse` として返す。
 * - assistant 履歴内の toolCalls は `functionCall` に変換する。Gemini にはツール呼び出し ID が無いので、
 *   `functionResponse.name` を埋めるときは同じ履歴から作った id→name 表で関数名を復元する。
 * - tools は `functionDeclarations` に変換する。toolChoice は AUTO/ANY/NONE に対応させ、
 *   特定ツール指定の場合は allowedFunctionNames を追加する。
 * - 生成パラメーターは `generationConfig`（SDK 上は config）に入れる。思考設定は思考対応モデルにだけ送り、
 *   オフは thinkingBudget=0、段階/予算は対応するトークン予算に変換する。
 *
 * 【補足】処理の流れ:
 *   1. messages を順に走査し、role ごとに contents / systemTexts へ振り分ける。
 *      assistant を処理する時点で toolNameById にツール ID→名前を登録し、後続の tool メッセージで参照する。
 *   2. サンプリング設定（temperature 等）・最大出力トークン・ツール定義・ツール選択を config に詰める。
 *   3. システムプロンプトと思考設定を追加し、config が空なら省略して返す。
 */
export function buildGeminiStreamReq(
  request: ModelStreamRequest,
): GenerateContentParameters {
  const { model, config } = request.resolution;
  const { prompt } = request;
  const contents: Content[] = [];
  const systemTexts: string[] = [];
  const toolNameById = new Map<string, string>();

  for (const message of prompt.messages) {
    switch (message.role) {
      case 'system':
        systemTexts.push(ModelWireUtils.systemText(message.content));
        break;
      case 'user':
        contents.push({
          role: 'user',
          parts: projectInputParts(message.content, model.capabilities.vision),
        });
        break;
      case 'assistant':
        contents.push(
          projectAssistantMessage(message, model.capabilities.vision, toolNameById),
        );
        break;
      case 'tool': {
        // 【補足】対応する assistant の functionCall が履歴に無い（名前を復元できない）ツール結果は、
        // Gemini に送ると不整合エラーになるため送らずに捨てる。
        const name = toolNameById.get(message.toolCallId) ?? '';
        if (!name) break;
        contents.push({
          role: 'user',
          parts: [
            {
              functionResponse: {
                name,
                response: projectToolResponse(message.content, message.isError),
              },
            },
          ],
        });
        break;
      }
      default:
        break;
    }
  }

  const tools = buildGeminiTools(prompt.tools);
  const generationConfig: GenerateContentConfig = {};
  if (config.sampling?.temperature !== undefined) {
    generationConfig.temperature = config.sampling.temperature;
  }
  if (config.sampling?.topP !== undefined) {
    generationConfig.topP = config.sampling.topP;
  }
  if (config.sampling?.topK !== undefined) {
    generationConfig.topK = config.sampling.topK;
  }
  if (config.sampling?.stop && config.sampling.stop.length > 0) {
    generationConfig.stopSequences = [...config.sampling.stop];
  }
  if (config.context?.maxOutputTokens !== undefined) {
    generationConfig.maxOutputTokens = config.context.maxOutputTokens;
  }
  if (tools.length > 0) {
    generationConfig.tools = [{ functionDeclarations: tools }];
    if (prompt.toolChoice !== undefined) {
      generationConfig.toolConfig = {
        functionCallingConfig: projectToolChoice(prompt.toolChoice),
      };
    }
  }
  // 【補足】複数の system メッセージは改行で連結して 1 つの systemInstruction にする。
  const systemInstruction =
    systemTexts.length > 0
      ? { role: 'user', parts: [{ text: systemTexts.join('\n') }] }
      : undefined;
  if (systemInstruction) {
    generationConfig.systemInstruction = systemInstruction;
  }
  const thinkingConfig = buildThinkingConfig(request);
  if (thinkingConfig) {
    generationConfig.thinkingConfig = thinkingConfig;
  }

  return {
    model: ModelWireUtils.modelId(model),
    contents,
    ...(Object.keys(generationConfig).length > 0
      ? { config: generationConfig }
      : {}),
  };
}

// 【補足】user メッセージ（文字列またはテキスト/画像ブロック配列）を Gemini の Part 配列へ変換する。
// 画像は ModelImageUtils.resolve で判定し、base64 → inlineData、URL → fileData、降格時はテキストにする。
function projectInputParts(
  content: string | readonly ModelInputContentBlock[],
  supportsVision: boolean,
): Part[] {
  if (typeof content === 'string') return [{ text: content }];
  const parts: Part[] = [];
  for (const block of content) {
    if (block.type === 'text') {
      parts.push({ text: block.text });
      continue;
    }
    const image = ModelImageUtils.resolve(block.source, supportsVision);
    if (!image) continue;
    if (image.type === 'text') {
      parts.push({ text: image.text });
    } else if (image.type === 'base64') {
      parts.push({
        inlineData: { mimeType: image.mediaType, data: image.data },
      });
    } else {
      parts.push({ fileData: { fileUri: image.url } });
    }
  }
  return parts;
}

// 【補足】assistant の履歴メッセージを role='model' の Content に変換する。
// - thinking ブロックは `thought: true` 付きのテキスト Part として再送する。thoughtSignature（署名）は
//   Gemini が思考内容の正当性を検証するためのもので、あれば必ず一緒に返す必要がある。
// - ツール呼び出しは functionCall Part にし、同時に toolNameById へ ID→名前を登録する（副作用）。
// `Extract<Union, {role:'assistant'}>` はユニオン型から role が 'assistant' のものだけを取り出す型。
function projectAssistantMessage(
  message: Extract<ModelStreamMessage, { role: 'assistant' }>,
  supportsVision: boolean,
  toolNameById: Map<string, string>,
): Content {
  const parts: Part[] = [];
  if (typeof message.content === 'string') {
    if (message.content) parts.push({ text: message.content });
  } else {
    for (const block of message.content) {
      if (block.type === 'text') {
        parts.push({ text: block.text });
      } else if (block.type === 'thinking') {
        parts.push({
          text: block.thinking,
          thought: true,
          ...(block.signature !== undefined
            ? { thoughtSignature: block.signature }
            : {}),
        });
      }
      // redacted_thinking 是其他协议的密文，Gemini 无回放位。
      // redacted_thinking は他プロトコル（Anthropic）の暗号化された思考内容で、Gemini には再送する場所が無い。
    }
  }
  for (const call of message.toolCalls ?? []) {
    toolNameById.set(call.id, call.name);
    parts.push({
      functionCall: { name: call.name, args: parseArguments(call.arguments) },
      ...(call.thoughtSignature !== undefined
        ? { thoughtSignature: call.thoughtSignature }
        : {}),
    });
  }
  // 视觉能力只影响新输入；历史里的图片按原样保留，因此这里传 true。
  // 視覚能力は新しい入力にだけ影響し、履歴内の画像はそのまま残す。そのためここでは true を渡す。
  // 【注意: 実装との差異】実際には何も渡しておらず、supportsVision を `void` で「未使用」と明示しているだけ。
  // また assistant の画像ブロックはこの関数では Part に変換されない（text / thinking とツール呼び出しのみ）。
  void supportsVision;
  return { role: 'model', parts };
}

// 【補足】ツール引数は内部では JSON 文字列で保持しているが、Gemini の functionCall.args は
// オブジェクトを要求するのでパースする。不正な JSON やオブジェクト以外（配列・数値等）は空オブジェクトにする。
function parseArguments(argumentsText: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(argumentsText || '{}');
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

// 【補足】ツール実行結果を functionResponse.response 用のオブジェクトにする。
// 画像の結果は Gemini の functionResponse に載せられないため '[image result omitted]' に置き換え、
// エラーなら { error }、成功なら { result } というキーで包む。
function projectToolResponse(
  content: string | readonly ModelInputContentBlock[],
  isError: boolean | undefined,
): Record<string, unknown> {
  const text =
    typeof content === 'string'
      ? content
      : content
          .map((block) =>
            block.type === 'text' ? block.text : '[image result omitted]',
          )
          .join('\n');
  return isError ? { error: text } : { result: text };
}

// 【補足】ツール定義（名前・説明・JSON Schema 形式の引数定義）を Gemini の FunctionDeclaration へ変換する。
function buildGeminiTools(
  tools: readonly ModelStreamTool[] | undefined,
): FunctionDeclaration[] {
  return (tools ?? []).map((tool) => ({
    name: tool.name,
    ...(tool.description ? { description: tool.description } : {}),
    ...(tool.parameters
      ? {
          parameters: sanitizeGeminiSchema(
            tool.parameters,
          ) as FunctionDeclaration['parameters'],
        }
      : {}),
  }));
}

/**
 * Gemini's function-declaration schema is an OpenAPI subset: keywords such as
 * `additionalProperties` and `$schema` are rejected with HTTP 400. Strip the
 * unsupported keywords recursively; property names are preserved as-is.
 *
 * 日本語
 * Gemini の関数宣言スキーマは OpenAPI のサブセットで、`additionalProperties` や `$schema` などの
 * キーワードがあると HTTP 400 で拒否される。非対応キーワードを再帰的に取り除く。プロパティ名はそのまま残す。
 *
 * 【補足】MCP サーバーなど外部由来のツール定義は完全な JSON Schema を使うことが多いため、
 * これを除去しないと Gemini モデルではツール付きリクエストが全て失敗する。
 */
const UNSUPPORTED_SCHEMA_KEYWORDS = new Set([
  'additionalProperties',
  '$schema',
  '$id',
  '$defs',
  'definitions',
  'examples',
]);

function sanitizeGeminiSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeGeminiSchema);
  if (typeof value !== 'object' || value === null) return value;
  const record = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (UNSUPPORTED_SCHEMA_KEYWORDS.has(key)) continue;
    // Property names are user data, not schema keywords: keep them even when
    // they collide with a keyword we strip elsewhere.
    //
    // 日本語
    // プロパティ名はユーザーデータでありスキーマのキーワードではない。除去対象のキーワードと
    // 同じ名前（例: `examples` という名前の引数）でも残す。値（各プロパティのスキーマ）だけ再帰的に処理する。
    if (key === 'properties' && typeof entry === 'object' && entry !== null) {
      result[key] = Object.fromEntries(
        Object.entries(entry as Record<string, unknown>).map(
          ([name, schema]) => [name, sanitizeGeminiSchema(schema)],
        ),
      );
      continue;
    }
    result[key] = sanitizeGeminiSchema(entry);
  }
  return result;
}

// 【補足】ツール選択方針の対応:
//   'none' → NONE（ツールを呼ばせない）、'required' → ANY（必ずどれかを呼ばせる）、
//   { name } → ANY + allowedFunctionNames（指定ツールを必ず呼ばせる）、それ以外（'auto'）→ AUTO（モデルに任せる）。
// 戻り値型の `NonNullable<...>` は undefined / null を除いた型。SDK の深い型からネスト部分を取り出している。
function projectToolChoice(
  toolChoice: ModelToolChoice,
): NonNullable<
  NonNullable<GenerateContentConfig['toolConfig']>['functionCallingConfig']
> {
  if (toolChoice === 'none') {
    return { mode: FunctionCallingConfigMode.NONE };
  }
  if (toolChoice === 'required') {
    return { mode: FunctionCallingConfigMode.ANY };
  }
  if (typeof toolChoice === 'object') {
    return {
      mode: FunctionCallingConfigMode.ANY,
      allowedFunctionNames: [toolChoice.name],
    };
  }
  return { mode: FunctionCallingConfigMode.AUTO };
}

/** 档位 → thinkingBudget；Gemini 只认预算，按与旧栈一致的分段反推。 （段階 → thinkingBudget の対応表。Gemini は予算（トークン数）しか受け付けないため、旧実装と同じ区分けで逆算する。） */
// 【補足】`as const` を付けると各値が number ではなくリテラル型（1024 など）になり、オブジェクトも readonly になる。
// 値は modelThinkingUtils.ts の effortFromBudget() の境界値と対応している。
const EFFORT_BUDGETS = {
  low: 1_024,
  medium: 8_192,
  high: 24_576,
  xhigh: 49_152,
  max: 65_536,
} as const;

// 【補足】Gemini の thinkingConfig を決める。優先順位:
//   1. モデルが思考非対応 → 何も送らない（undefined）。
//   2. 設定で思考オフ → thinkingBudget=0（思考しない）、思考内容も返させない。
//   3. thinking.budgetTokens の明示指定 → その予算をそのまま使う。
//   4. effort（段階）指定 → EFFORT_BUDGETS で予算に変換。
//   5. 指定なし → 予算はサーバー既定に任せ、思考内容（includeThoughts）だけ返してもらう。
function buildThinkingConfig(
  request: ModelStreamRequest,
): GenerateContentConfig['thinkingConfig'] | undefined {
  const { model, config } = request.resolution;
  if (!model.capabilities.reasoning.supported) return undefined;
  if (ModelThinkingUtils.isDisabled(config)) {
    return { thinkingBudget: 0, includeThoughts: false };
  }
  const thinking = config.reasoning?.thinking;
  const budget = thinking?.type === 'enabled' ? thinking.budgetTokens : undefined;
  if (budget !== undefined) {
    return { thinkingBudget: budget, includeThoughts: true };
  }
  const effort = config.reasoning?.effort;
  if (effort && effort !== 'none') {
    return { thinkingBudget: EFFORT_BUDGETS[effort], includeThoughts: true };
  }
  return { includeThoughts: true };
}
