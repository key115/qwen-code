/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ChatCompletionAssistantMessageParam,
  ChatCompletionContentPart,
  ChatCompletionContentPartText,
  ChatCompletionCreateParamsStreaming,
  ChatCompletionMessageParam,
  ChatCompletionToolChoiceOption,
  ChatCompletionToolMessageParam,
} from 'openai/resources/chat/completions';
import type {
  ModelCacheControl,
  ModelInputContentBlock,
  ModelStreamAssistantMessage,
  ModelStreamRequest,
  ModelStreamSystemContent,
  ModelStreamTool,
  ModelToolChoice,
} from '../../../../modelStreamRequest.js';
import { ModelImageUtils } from '../../../../utils/modelImageUtils.js';
import { ModelThinkingUtils } from '../../../../utils/modelThinkingUtils.js';
import { ModelWireUtils } from '../../../../utils/modelWireUtils.js';

// 【補足】このファイルの役割: プロトコル非依存の推論リクエスト（ModelStreamRequest、../../../../modelStreamRequest.ts）を、
// OpenAI Chat Completions API（`POST /chat/completions`、stream: true）のリクエスト本文へ変換する。
// 呼び出し元: transport/impl/chatCompletionsTransport.ts（OpenAI 互換プロトコルの送信処理）。
// DashScope（Qwen）や DeepSeek などの OpenAI 互換サーバー向けに、非標準の拡張フィールド
// （top_k、enable_thinking、thinking_budget、reasoning_content、cache_control 等）も出力する。
// 変換規則の全体像は下の中国語の対応表（とその日本語訳）を参照。

/**
 * buildChatCompletionsStreamReq 的字段映射台账：
 *
 * - model：resolution.model.key 直传；stream 恒 true；stream_options.include_usage
 *   恒 true（usage 靠尾帧回传）。
 * - messages：system 消息保持原顺序（OpenAI 无顶层 system），字符串透传，
 *   非空块数组逐块保留，不因缓存断点移动而拼接。
 *   - user：字符串透传，块数组保留 text / image_url 分片；图片经
 *     ModelImageUtils 判定，非视觉模型与不支持的媒体类型降级为占位文本。
 *   - assistant：文本块以换行拼接（对齐旧栈），思考文本落 reasoning_content
 *     （DeepSeek/Qwen 系兼容扩展），config.reasoning.preserve 为 false 时不回放；
 *     toolCalls → tool_calls，有工具调用且无正文时 content 落 null。
 *   - tool：tool_call_id 回填；字符串固定投影为一个文本分片，数组逐块保留，
 *     无有效分片时保留空字符串兼容表示（SDK 类型
 *     只声明文本分片，图片分片沿旧栈透传给兼容服务端）。isError 无 wire 字段。
 * - tools：type:function + function 包裹；空表整键不落。tool_choice 仅在有工具
 *   时落键，具名形态 → {type:'function', function:{name}}。
 * - 生成参数：config.maxOutputTokens → max_tokens；sampling 的 temperature / stop /
 *   top_p 直传；top_k 是兼容扩展，同样直传。缺省整键不落。
 * - 思考（仅模型支持思考时落键，不由预算推导档位）：显式关闭 →
 *   reasoning_effort:'none' + enable_thinking:false；
 *   reasoning.effort → reasoning_effort；thinking enabled →
 *   enable_thinking:true + thinking_budget；reasoning.preserve → preserve_thinking。
 * - cache_control：块断点投影到对应分片，工具整体断点投影到最后一片，
 *   只发 {type:'ephemeral'}，不影响正文形态；
 *   是否携带断点由 provider 按模型能力决定，assistant 文本拼接后不保留断点。
 *
 * 日本語（上の中国語コメントの訳）
 * buildChatCompletionsStreamReq のフィールド対応表:
 *
 * - model: resolution.model.key をそのまま渡す。stream は常に true。stream_options.include_usage も
 *   常に true（トークン使用量（usage）は最後のフレームで返ってくるため）。
 * - messages: system メッセージは元の順序を保つ（OpenAI にはトップレベルの system 欄が無い）。文字列はそのまま、
 *   空でないブロック配列はブロックごとに保持し、キャッシュ区切り点の移動のために連結したりしない。
 *   - user: 文字列はそのまま。ブロック配列は text / image_url の分片（part）として保持する。画像は
 *     ModelImageUtils で判定し、視覚非対応モデルや非対応のメディア型はプレースホルダー文字列に格下げする。
 *   - assistant: テキストブロックは改行で連結（旧実装に合わせる）。思考テキストは reasoning_content に入れる
 *     （DeepSeek/Qwen 系の互換拡張）。config.reasoning.preserve が false なら再送しない。
 *     toolCalls → tool_calls。ツール呼び出しがあり本文が無いときは content を null にする。
 *   - tool: tool_call_id を埋める。文字列は 1 つのテキスト分片に固定で変換し、配列はブロックごとに保持。
 *     有効な分片が無ければ空文字列で互換表現を残す（SDK の型はテキスト分片しか宣言していないが、画像分片も
 *     旧実装どおり互換サーバーへそのまま渡す）。isError に対応する通信上のフィールドは無い。
 * - tools: type:function + function で包む。空ならキーごと出さない。tool_choice はツールがあるときだけ出し、
 *   名前付きの形は {type:'function', function:{name}} に変換する。
 * - 生成パラメータ: config.maxOutputTokens → max_tokens。sampling の temperature / stop / top_p はそのまま。
 *   top_k は互換拡張で、同様にそのまま渡す。未指定ならキーごと出さない。
 * - 思考（モデルが思考に対応するときだけキーを出す。予算から強度段階を推定しない）: 明示的に無効 →
 *   reasoning_effort:'none' + enable_thinking:false。
 *   reasoning.effort → reasoning_effort。thinking が enabled →
 *   enable_thinking:true + thinking_budget。reasoning.preserve → preserve_thinking。
 * - cache_control: ブロックの区切り点は対応する分片へ、ツール結果全体の区切り点は最後の分片へ反映する。
 *   出すのは {type:'ephemeral'} だけで、本文の形は変えない。
 *   区切り点を付けるかどうかはプロバイダーがモデル能力で決める。assistant テキストは連結後に区切り点を保持しない。
 */

/** OpenAI 兼容服务端（DashScope / DeepSeek 等）认可的非标准顶层字段。 （OpenAI 互換サーバー（DashScope / DeepSeek 等）が受け付ける非標準のトップレベルフィールド） */
// 【補足】openai SDK の公式型を extends して、互換拡張フィールドを型安全に追加している。
interface ChatCompletionsCompatParams
  extends ChatCompletionCreateParamsStreaming {
  top_k?: number;
  enable_thinking?: boolean;
  thinking_budget?: number;
  preserve_thinking?: boolean;
}

/** assistant 历史的思考文本回放字段，同属兼容扩展。 （assistant 履歴の思考テキストを再送するフィールド。これも互換拡張） */
// 【補足】`A & {...}` は交差型（intersection type）で、A のすべてのフィールドに reasoning_content を加えた型になる。
type ChatCompletionsAssistantMessage = ChatCompletionAssistantMessageParam & {
  reasoning_content?: string;
};

/** 把协议无关推理入参映射为 OpenAI Chat Completions 流式请求体。 （プロトコル非依存の推論入力を、OpenAI Chat Completions のストリーミング用リクエスト本文に変換する） */
// 【補足】値が undefined の項目はキー自体を付けない（`if (... !== undefined)` で個別に代入）。
// キーを出さなければサーバー既定値が使われるため、意図しない値の送信を避けられる。
export function buildChatCompletionsStreamReq(
  request: ModelStreamRequest,
): ChatCompletionCreateParamsStreaming {
  const { model, config } = request.resolution;
  const { prompt } = request;
  const sampling = config.sampling;
  const req: ChatCompletionsCompatParams = {
    model: ModelWireUtils.modelId(model),
    messages: buildChatCompletionsMessages(request),
    stream: true,
    stream_options: { include_usage: true },
  };
  const tools = buildChatCompletionsTools(prompt.tools);
  if (tools.length > 0) {
    req.tools = tools;
    if (prompt.toolChoice !== undefined) {
      req.tool_choice = projectToolChoice(prompt.toolChoice);
    }
  }
  if (sampling?.temperature !== undefined) {
    req.temperature = sampling.temperature;
  }
  if (config.context?.maxOutputTokens !== undefined) {
    req.max_tokens = config.context.maxOutputTokens;
  }
  if (sampling?.stop && sampling.stop.length > 0) {
    req.stop = [...sampling.stop];
  }
  if (sampling?.topP !== undefined) {
    req.top_p = sampling.topP;
  }
  if (sampling?.topK !== undefined) {
    req.top_k = sampling.topK;
  }
  applyThinking(req, request);
  return req;
}

/** 思考参数只发给支持思考的模型；关闭优先于档位与预算。 （思考パラメータは思考対応モデルにだけ送る。「無効」は強度段階や予算より優先する） */
function applyThinking(
  req: ChatCompletionsCompatParams,
  request: ModelStreamRequest,
): void {
  const { model, config } = request.resolution;
  if (!model.capabilities.reasoning.supported) {
    return;
  }
  const reasoning = config.reasoning;
  if (ModelThinkingUtils.isDisabled(config)) {
    req.reasoning_effort = 'none';
    req.enable_thinking = false;
  } else {
    if (reasoning?.effort !== undefined) {
      req.reasoning_effort = reasoning.effort;
    }
    if (reasoning?.thinking?.type === 'enabled') {
      req.enable_thinking = true;
      req.thinking_budget = reasoning.thinking.budgetTokens;
    }
  }
  if (reasoning?.preserve !== undefined) {
    req.preserve_thinking = reasoning.preserve;
  }
}

/** 消息投影：system 前置为 system 消息，其余按角色逐条投影。 （メッセージ変換: system は system メッセージに、それ以外も role ごとに 1 件ずつ変換する） */
// 【補足】preserveThinking は preserve が明示的に false のときだけ false（未指定なら思考を再送する）。
function buildChatCompletionsMessages(
  request: ModelStreamRequest,
): ChatCompletionMessageParam[] {
  const { model, config } = request.resolution;
  const { prompt } = request;
  const supportsVision = model.capabilities.vision;
  const preserveThinking = config.reasoning?.preserve !== false;
  const messages: ChatCompletionMessageParam[] = [];
  for (const message of prompt.messages) {
    switch (message.role) {
      case 'system':
        messages.push({
          role: 'system',
          content: projectSystemContent(message.content),
        });
        break;
      case 'user': {
        messages.push({
          role: 'user',
          content:
            typeof message.content === 'string'
              ? message.content
              : projectInputParts(message.content, supportsVision),
        });
        break;
      }
      case 'assistant':
        messages.push(projectAssistantMessage(message, preserveThinking));
        break;
      case 'tool':
        // tool 消息缺 tool_call_id 是无效请求，跳过而不是发出必被拒的报文。
        // （tool_call_id の無い tool メッセージは不正なリクエストになるので、必ず拒否される電文を送る代わりにスキップする）
        if (message.toolCallId) {
          messages.push({
            role: 'tool',
            tool_call_id: message.toolCallId,
            content: projectToolContent(
              message.content,
              supportsVision,
              message.cacheControl,
            ),
          });
        }
        break;
      default:
        break;
    }
  }
  return messages;
}

// 【補足】system 内容の変換。文字列はそのまま、空配列は空文字列、ブロック配列はテキスト分片の配列にする
// （画像は system に含まれない前提なので supportsVision=false で変換し、テキスト分片型として扱う）。
function projectSystemContent(
  content: ModelStreamSystemContent,
): string | ChatCompletionContentPartText[] {
  if (typeof content === 'string') return content;
  if (content.length === 0) return '';
  return projectInputParts(content, false) as ChatCompletionContentPartText[];
}

/** 兼容扩展：OpenAI 无该字段，DashScope 等按 Anthropic 形态识别；TTL 不投影。 （互換拡張: OpenAI 本家にはこのフィールドが無く、DashScope などが Anthropic と同じ形で解釈する。TTL は反映しない） */
function projectCacheControl(cacheControl: ModelCacheControl | undefined): {
  cache_control?: { type: 'ephemeral' };
} {
  return cacheControl ? { cache_control: { type: 'ephemeral' } } : {};
}

/** 用户输入与工具结果共用的分片投影；字符串内容落单个文本分片。 （ユーザー入力とツール結果で共通の分片変換。文字列は 1 つのテキスト分片にする） */
// 【補足】画像は ModelImageUtils.resolve() が「画像として送る / 代替テキストにする / 捨てる（null）」を判定する。
function projectInputParts(
  content: string | readonly ModelInputContentBlock[],
  supportsVision: boolean,
): ChatCompletionContentPart[] {
  if (typeof content === 'string') {
    return [{ type: 'text', text: content }];
  }
  const parts: ChatCompletionContentPart[] = [];
  for (const block of content) {
    const cacheControl = projectCacheControl(block.cacheControl);
    if (block.type === 'text') {
      parts.push({ type: 'text', text: block.text, ...cacheControl });
      continue;
    }
    const image = ModelImageUtils.resolve(block.source, supportsVision);
    if (!image) continue;
    parts.push(
      image.type === 'text'
        ? { type: 'text', text: image.text, ...cacheControl }
        : {
            type: 'image_url',
            image_url: { url: ModelImageUtils.toUrl(image) },
            ...cacheControl,
          },
    );
  }
  return parts;
}

// 【補足】ツール結果（tool メッセージ）の content を作る。
function projectToolContent(
  content: string | readonly ModelInputContentBlock[],
  supportsVision: boolean,
  cacheControl: ModelCacheControl | undefined,
): ChatCompletionToolMessageParam['content'] {
  const parts = projectInputParts(content, supportsVision);
  // 此协议沿用内容分片上的缓存扩展，将整体断点投影到最后一片。
  // （このプロトコルは内容分片上のキャッシュ拡張を使うので、結果全体の区切り点を最後の分片に付ける）
  if (cacheControl && parts.length > 0) {
    const last = parts.length - 1;
    parts[last] = { ...parts[last], ...projectCacheControl(cacheControl) };
  }
  // 工具断点依赖分片扩展：无断点时也保持同样的分片，避免改写历史前缀。
  // （ツールの区切り点は分片拡張に依存する。区切り点が無いときも同じ分片形式を保ち、履歴のプレフィックスを書き換えない
  //   ＝ 形式が変わるとサーバー側のプロンプトキャッシュが一致しなくなるため）
  return parts.length > 0 ? (parts as ChatCompletionContentPartText[]) : '';
}

/** 正文、思考与工具调用分别落 content / reasoning_content / tool_calls。 （本文・思考・ツール呼び出しを、それぞれ content / reasoning_content / tool_calls に入れる） */
function projectAssistantMessage(
  message: ModelStreamAssistantMessage,
  preserveThinking: boolean,
): ChatCompletionsAssistantMessage {
  const texts: string[] = [];
  let reasoningContent = '';
  if (typeof message.content === 'string') {
    texts.push(message.content);
  } else {
    for (const block of message.content) {
      if (block.type === 'text') {
        texts.push(block.text);
      } else if (block.type === 'thinking' && preserveThinking) {
        reasoningContent += block.thinking;
      }
      // redacted_thinking 是其他协议的密文，Chat Completions 无回放位。
      // （redacted_thinking は他プロトコル（Anthropic）の暗号化された思考で、Chat Completions には再送する場所が無い）
    }
  }
  const text = texts.join('\n');
  const toolCalls = message.toolCalls ?? [];
  return {
    role: 'assistant',
    content: text.length === 0 && toolCalls.length > 0 ? null : text,
    ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
    ...(toolCalls.length > 0
      ? {
          tool_calls: toolCalls.map((call) => ({
            id: call.id,
            type: 'function' as const,
            function: { name: call.name, arguments: call.arguments },
          })),
        }
      : {}),
  };
}

/** 工具声明包装为 OpenAI wire 形状；description/parameters 缺省不落键。 （ツール宣言を OpenAI の通信形式に包む。description/parameters が無ければキーを出さない） */
function buildChatCompletionsTools(
  tools: readonly ModelStreamTool[] | undefined,
): NonNullable<ChatCompletionCreateParamsStreaming['tools']> {
  return (tools ?? []).map((tool) => ({
    type: 'function' as const,
    function: {
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      ...(tool.parameters ? { parameters: tool.parameters } : {}),
    },
  }));
}

// 【補足】'auto' / 'none' / 'required' はそのまま、{ name } は特定関数の強制指定形式に変換する。
function projectToolChoice(
  toolChoice: ModelToolChoice,
): ChatCompletionToolChoiceOption {
  return typeof toolChoice === 'string'
    ? toolChoice
    : { type: 'function', function: { name: toolChoice.name } };
}
