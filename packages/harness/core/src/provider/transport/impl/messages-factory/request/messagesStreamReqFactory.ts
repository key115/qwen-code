/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: アプリ内部の中立リクエスト（ModelStreamRequest）を、
// Anthropic Messages API（Claude 系）のストリーミング要求体（MessageCreateParamsStreaming）へ変換する。
// - 呼び出し元: transport/impl/messagesTransport.ts の stream()。
// - Anthropic 固有の要件（max_tokens 必須、ロールは user/assistant のみ、同じロールの連続禁止、
//   空テキストブロック禁止、プロンプトキャッシュ用 cache_control、思考ブロックの署名付き再送）への対応がここに集まっている。

import type {
  CacheControlEphemeral,
  ContentBlockParam,
  ImageBlockParam,
  MessageCreateParamsStreaming,
  MessageParam,
  TextBlockParam,
  ThinkingConfigParam,
  Tool,
  ToolChoice,
  ToolResultBlockParam,
} from '@anthropic-ai/sdk/resources/messages/messages';
import type {
  ModelCacheControl,
  ModelInputContentBlock,
  ModelStreamAssistantMessage,
  ModelStreamRequest,
  ModelStreamSystemContent,
  ModelStreamTool,
  ModelStreamToolResultMessage,
  ModelToolChoice,
} from '../../../../modelStreamRequest.js';
import type {
  ModelThinkingConfig,
  ReasoningEffortLevel,
} from '../../../../model/model.js';
import { ModelImageUtils } from '../../../../utils/modelImageUtils.js';
import { ModelThinkingUtils } from '../../../../utils/modelThinkingUtils.js';
import { ModelWireUtils } from '../../../../utils/modelWireUtils.js';
import { parseToolInput } from '../../../../../protocol/provider/tool-input.js';

/**
 * buildMessagesStreamReq 的字段映射台账：
 *
 * - model：resolution.model.key 直传；stream：恒 true。
 * - max_tokens：Anthropic wire 必填。取 config.maxOutputTokens ??
 *   model.limits.maxOutputTokens；两者均缺省时落 8192 兜底。
 * - system：prompt.system 字符串直传，块数组投成文本块并保留 cache_control；
 *   历史开头的 system 消息并入 system，对话中途的 system 消息跳过（wire 只
 *   接受 user/assistant，旧栈在此处抛错，本处降级为跳过）。
 * - messages：
 *   - user：文本 / 图片块，图片经 ModelImageUtils 判定，base64 → base64 源，
 *     URL → url 源，降级结果落文本块。
 *   - assistant：按原顺序回放 thinking（签名缺省落 ''，对齐旧栈）/
 *     redacted_thinking / 文本块，config.reasoning.preserve 为 false 时丢弃思考；
 *     toolCalls 随后投成 tool_use，arguments 经 parseToolInput 解析。
 *   - tool：投成 user 消息里的 tool_result，isError → is_error。
 *   - 连续同角色消息合并（tool_result 与后续 user 输入同属 user 角色），空内容
 *     消息跳过；空文本块不发送（wire 拒收空文本块）。
 *   - cacheControl → cache_control，ttl 只透传 wire 认可的 '5m' / '1h'。
 * - tools：中立声明映射为 Anthropic 形状（input_schema 承载 JSON Schema）；
 *   空表整键不落。tool_choice 仅在有工具时落键：required → any，具名 → tool。
 * - 生成参数（config.sampling）：stop → stop_sequences；temperature / top_p / top_k 直传。
 * - 思考（仅模型支持思考时落键）：显式关闭 → thinking:{type:'disabled'}；
 *   enabled → {type:'enabled', budget_tokens}；adaptive → {type:'adaptive'}；
 *   reasoning.effort（非 none）→ output_config.effort，不由预算推导档位。
 *
 * 日本語
 * buildMessagesStreamReq のフィールド対応表:
 *
 * - model: resolution.model.key をそのまま渡す。stream: 常に true。
 * - max_tokens: Anthropic のワイヤー形式では必須。config.maxOutputTokens ?? model.limits.maxOutputTokens を使い、
 *   両方とも無ければ 8192 を既定値にする。
 * - system: prompt.system が文字列ならそのまま渡し、ブロック配列ならテキストブロックに変換して cache_control を保持する。
 *   履歴の先頭にある system メッセージは system に統合し、会話の途中にある system メッセージはスキップする
 *   （ワイヤー形式は user/assistant しか受け付けない。旧実装はここで例外を投げていたが、本実装はスキップに降格した）。
 * - messages:
 *   - user: テキスト / 画像ブロック。画像は ModelImageUtils で判定し、base64 → base64 ソース、
 *     URL → url ソース、降格結果はテキストブロックにする。
 *   - assistant: thinking（署名が無ければ '' にする。旧実装と同じ）/ redacted_thinking / テキストブロックを
 *     元の順序で再送する。config.reasoning.preserve が false なら思考は捨てる。
 *     その後に toolCalls を tool_use として追加し、arguments は parseToolInput でパースする。
 *   - tool: user メッセージ内の tool_result に変換し、isError → is_error とする。
 *   - 同じロールが連続するメッセージは結合する（tool_result とその後の user 入力はどちらも user ロール）。
 *     内容が空のメッセージはスキップし、空のテキストブロックも送らない（ワイヤー形式が空テキストブロックを拒否するため）。
 *   - cacheControl → cache_control。ttl はワイヤー形式が認める '5m' / '1h' だけを通す。
 * - tools: 中立形式の宣言を Anthropic 形式へ変換する（input_schema に JSON Schema を入れる）。
 *   空ならキーごと省略する。tool_choice はツールがある場合だけ設定する: required → any、特定ツール名 → tool。
 * - 生成パラメーター（config.sampling）: stop → stop_sequences。temperature / top_p / top_k はそのまま渡す。
 * - 思考（モデルが思考に対応する場合だけ設定）: 明示的にオフ → thinking:{type:'disabled'}、
 *   enabled → {type:'enabled', budget_tokens}、adaptive → {type:'adaptive'}、
 *   reasoning.effort（none 以外）→ output_config.effort。予算から段階を推定することはしない。
 *
 * 【注意: 実装との差異】model は key を「そのまま」ではなく ModelWireUtils.modelId() で
 * `<source>/` プレフィックスを剥がした値を送っている。また max_tokens の参照先は
 * config.maxOutputTokens ではなく config.context.maxOutputTokens。
 */

/** Anthropic wire 必填 max_tokens 的兜底值；待 Model 契约扩展后移除。 （Anthropic のワイヤー形式で必須の max_tokens の既定値。Model の契約（型）が拡張されたら削除予定。） */
const DEFAULT_MAX_TOKENS = 8192;

/** SDK 的 effort 尚未收录 xhigh，档位按中立值域原样透传给服务端校验。 （SDK の effort 型にはまだ xhigh が無いので、中立形式の段階をそのまま渡し、検証はサーバーに任せる。） */
// 【補足】SDK の型から output_config を除き（Omit）、独自の output_config を交差（&）させて差し替えた型。
// 組み立て中はこの型を使い、最後に `as MessageCreateParamsStreaming` で SDK の型へ戻している。
type MessagesStreamParams = Omit<MessageCreateParamsStreaming, 'output_config'> & {
  output_config?: { effort?: Exclude<ReasoningEffortLevel, 'none'> };
};

type MessagesRole = MessageParam['role'];

/** 把协议无关推理入参映射为 Anthropic Messages 流式请求体。 （プロトコル非依存の推論入力を Anthropic Messages のストリーミング要求体へ変換する。） */
// 【補足】処理の流れ: ①メッセージ列と system を変換（buildMessagesParamList）→ ②必須項目で要求体を作成 →
// ③ツール・サンプリング設定を任意で追加 → ④思考設定を追加（applyThinking）。
export function buildMessagesStreamReq(
  request: ModelStreamRequest,
): MessageCreateParamsStreaming {
  const { model, config } = request.resolution;
  const { prompt } = request;
  const sampling = config.sampling;
  const { system, messages } = buildMessagesParamList(request);
  const req: MessagesStreamParams = {
    model: ModelWireUtils.modelId(model),
    max_tokens:
      config.context?.maxOutputTokens ??
      model.limits.maxOutputTokens ??
      DEFAULT_MAX_TOKENS,
    messages,
    stream: true,
  };
  if (system !== undefined) {
    req.system = system;
  }
  const tools = buildMessagesTools(prompt.tools);
  if (tools.length > 0) {
    req.tools = tools;
    if (prompt.toolChoice !== undefined) {
      req.tool_choice = projectToolChoice(prompt.toolChoice);
    }
  }
  if (sampling?.temperature !== undefined) {
    req.temperature = sampling.temperature;
  }
  if (sampling?.stop && sampling.stop.length > 0) {
    req.stop_sequences = [...sampling.stop];
  }
  if (sampling?.topP !== undefined) {
    req.top_p = sampling.topP;
  }
  if (sampling?.topK !== undefined) {
    req.top_k = sampling.topK;
  }
  applyThinking(req, request);
  return req as MessageCreateParamsStreaming;
}

/** 思考参数只发给支持思考的模型；关闭优先于档位与思考模式。 （思考パラメーターは思考対応モデルにだけ送る。オフ指定は段階・思考モードより優先する。） */
// 【補足】引数 req を直接書き換える（戻り値なし）。思考非対応モデルに thinking を送ると API エラーになるため最初に除外する。
function applyThinking(
  req: MessagesStreamParams,
  request: ModelStreamRequest,
): void {
  const { model, config } = request.resolution;
  if (!model.capabilities.reasoning.supported) {
    return;
  }
  if (ModelThinkingUtils.isDisabled(config)) {
    req.thinking = { type: 'disabled' };
    return;
  }
  const thinking = projectThinkingConfig(config.reasoning?.thinking);
  if (thinking) {
    req.thinking = thinking;
  }
  const effort = config.reasoning?.effort;
  if (effort !== undefined && effort !== 'none') {
    req.output_config = { effort };
  }
}

// 【補足】中立形式の thinking 設定を Anthropic の ThinkingConfigParam へ変換する。
// 'adaptive' はモデル自身が思考量を決めるモード。disabled や未指定は undefined（キーを送らない）。
function projectThinkingConfig(
  thinking: ModelThinkingConfig | undefined,
): ThinkingConfigParam | undefined {
  switch (thinking?.type) {
    case 'enabled':
      return { type: 'enabled', budget_tokens: thinking.budgetTokens };
    case 'adaptive':
      return { type: 'adaptive' };
    default:
      return undefined;
  }
}

/** 消息投影：开头的 system 消息并入 system，其余按角色投影后合并同角色。 （メッセージ変換: 先頭の system メッセージは system に統合し、残りはロールごとに変換してから同じロールを結合する。） */
function buildMessagesParamList(request: ModelStreamRequest): {
  system: MessageCreateParamsStreaming['system'];
  messages: MessageParam[];
} {
  const { model, config } = request.resolution;
  const supportsVision = model.capabilities.vision;
  const preserveThinking = config.reasoning?.preserve !== false;
  const leadingSystem: ModelStreamSystemContent[] = [];
  const messages: Array<{ role: MessagesRole; content: ContentBlockParam[] }> =
    [];
  // 【補足】Anthropic は user と assistant が交互に並ぶことを要求する。直前と同じロールなら
  // 新しいメッセージを作らず直前メッセージの content に追加する。
  // 例: [tool_result(user), 新しいユーザー入力(user)] → 1 つの user メッセージにまとめる。
  // `messages.at(-1)` は配列の最後の要素（Java の list.get(list.size()-1)）。
  const pushMerged = (role: MessagesRole, content: ContentBlockParam[]) => {
    if (content.length === 0) return;
    const previous = messages.at(-1);
    if (previous?.role === role) previous.content.push(...content);
    else messages.push({ role, content });
  };

  for (const message of request.prompt.messages) {
    switch (message.role) {
      case 'system':
        if (messages.length === 0) {
          leadingSystem.push(message.content);
        }
        break;
      case 'user':
        pushMerged('user', projectInputBlocks(message.content, supportsVision));
        break;
      case 'assistant':
        pushMerged(
          'assistant',
          projectAssistantBlocks(message, preserveThinking),
        );
        break;
      case 'tool':
        // tool 消息缺 tool_call_id 是无效请求，跳过而不是发出必被拒的报文。
        // tool_call_id の無い tool メッセージは不正なリクエストになるので、必ず拒否される電文を送る代わりにスキップする。
        if (message.toolCallId) {
          pushMerged('user', [projectToolResult(message, supportsVision)]);
        }
        break;
      default:
        break;
    }
  }
  return {
    system: mergeSystem(leadingSystem),
    messages,
  };
}

/** 纯字符串 systemPrompt 且无历史 system 时保持字符串形态，其余收敛为块数组。 （system が文字列 1 つだけならそのまま文字列で送り、それ以外はブロック配列にまとめる。） */
// 【補足】ブロック配列にすると各ブロックに cache_control（プロンプトキャッシュの区切り）を付けられる。
// 空になった場合は undefined を返し、要求体に system キーを含めない。
function mergeSystem(
  leadingSystem: ModelStreamSystemContent[],
): MessageCreateParamsStreaming['system'] {
  const [first] = leadingSystem;
  if (leadingSystem.length === 1 && typeof first === 'string') {
    return first;
  }
  const blocks = leadingSystem.flatMap(projectSystemBlocks);
  return blocks.length > 0 ? blocks : undefined;
}

function projectSystemBlocks(
  content: ModelStreamSystemContent,
): TextBlockParam[] {
  if (typeof content === 'string') {
    return content ? [{ type: 'text', text: content }] : [];
  }
  return content
    .filter((block) => block.text)
    .map((block) => projectTextBlock(block.text, block.cacheControl));
}

/** 用户输入与工具结果共用的块投影；字符串内容落单个文本块。 （ユーザー入力とツール結果で共用するブロック変換。文字列の内容は 1 つのテキストブロックにする。） */
function projectInputBlocks(
  content: string | readonly ModelInputContentBlock[],
  supportsVision: boolean,
): Array<TextBlockParam | ImageBlockParam> {
  if (typeof content === 'string') {
    return content ? [{ type: 'text', text: content }] : [];
  }
  const blocks: Array<TextBlockParam | ImageBlockParam> = [];
  for (const block of content) {
    if (block.type === 'text') {
      if (block.text) {
        blocks.push(projectTextBlock(block.text, block.cacheControl));
      }
      continue;
    }
    const image = ModelImageUtils.resolve(block.source, supportsVision);
    if (!image) continue;
    const cacheControl = projectCacheControl(block.cacheControl);
    if (image.type === 'text') {
      blocks.push(projectTextBlock(image.text, block.cacheControl));
    } else {
      blocks.push({
        type: 'image',
        source:
          image.type === 'base64'
            ? { type: 'base64', media_type: image.mediaType, data: image.data }
            : { type: 'url', url: image.url },
        ...(cacheControl ? { cache_control: cacheControl } : {}),
      });
    }
  }
  return blocks;
}

/** 思考与正文按原顺序回放，toolCalls 追加在末尾。 （思考と本文は元の順序で再送し、toolCalls は末尾に追加する。） */
// 【補足】Anthropic では、ツール呼び出しを含む assistant の思考ブロックを署名付きで再送しないと
// 次のリクエストがエラーになることがあるため、preserveThinking が既定で true になっている。
function projectAssistantBlocks(
  message: ModelStreamAssistantMessage,
  preserveThinking: boolean,
): ContentBlockParam[] {
  const blocks: ContentBlockParam[] = [];
  if (typeof message.content === 'string') {
    if (message.content) {
      blocks.push({ type: 'text', text: message.content });
    }
  } else {
    for (const block of message.content) {
      switch (block.type) {
        case 'text':
          if (block.text) {
            blocks.push(projectTextBlock(block.text, block.cacheControl));
          }
          break;
        case 'thinking':
          // 部分兼容服务端只给可见思考不给签名，空签名同样可被回放（对齐旧栈）。
          // 一部の互換サーバーは見える思考内容だけを返し署名を返さない。空の署名でも再送できるようにする（旧実装と同じ）。
          if (preserveThinking && (block.thinking || block.signature)) {
            blocks.push({
              type: 'thinking',
              thinking: block.thinking,
              signature: block.signature ?? '',
            });
          }
          break;
        case 'redacted_thinking':
          if (preserveThinking && block.data) {
            blocks.push({ type: 'redacted_thinking', data: block.data });
          }
          break;
        default:
          break;
      }
    }
  }
  for (const call of message.toolCalls ?? []) {
    blocks.push({
      type: 'tool_use',
      id: call.id,
      name: call.name,
      input: parseToolInput(call.arguments),
    });
  }
  return blocks;
}

/** 工具正文保留字符串／数组形态，结果整体的缓存断点放在外层 tool_result。 （ツール結果の本文は文字列/配列の形をそのまま保ち、結果全体のキャッシュ区切りは外側の tool_result に付ける。） */
// 【補足】tool_use_id で、どの tool_use（assistant 側のツール呼び出し）に対する結果かを紐付ける。
function projectToolResult(
  message: ModelStreamToolResultMessage,
  supportsVision: boolean,
): ToolResultBlockParam {
  const content =
    typeof message.content === 'string'
      ? message.content
      : projectInputBlocks(message.content, supportsVision);
  const cacheControl = projectCacheControl(message.cacheControl);
  return {
    type: 'tool_result',
    tool_use_id: message.toolCallId,
    content,
    ...(cacheControl ? { cache_control: cacheControl } : {}),
    ...(message.isError ? { is_error: true } : {}),
  };
}

function projectTextBlock(
  text: string,
  cacheControl: ModelCacheControl | undefined,
): TextBlockParam {
  const projected = projectCacheControl(cacheControl);
  return {
    type: 'text',
    text,
    ...(projected ? { cache_control: projected } : {}),
  };
}

// 【補足】中立形式のキャッシュ指定を Anthropic の cache_control（type: 'ephemeral'）へ変換する。
// cache_control を付けた位置までのプロンプトがサーバー側でキャッシュされ、次回以降の入力トークン料金と遅延が下がる。
// 未知の ttl は送らず、サーバー既定（5 分）に任せる。
function projectCacheControl(
  cacheControl: ModelCacheControl | undefined,
): CacheControlEphemeral | undefined {
  if (!cacheControl) return undefined;
  const { ttl } = cacheControl;
  return ttl === '5m' || ttl === '1h'
    ? { type: 'ephemeral', ttl }
    : { type: 'ephemeral' };
}

/** 工具声明映射为 Anthropic 形状；description 缺省不落键。 （ツール宣言を Anthropic の形に変換する。description が無ければキー自体を省略する。） */
function buildMessagesTools(
  tools: readonly ModelStreamTool[] | undefined,
): Tool[] {
  return (tools ?? []).map((tool) => ({
    name: tool.name,
    ...(tool.description ? { description: tool.description } : {}),
    input_schema: {
      // JSON Schema 整体透传，wire 的 type:object 缺省兜底。
      // JSON Schema は丸ごとそのまま渡す。ワイヤー形式で必須の type:'object' は既定値として先に置き、
      // parameters 側に type があれば後のスプレッドで上書きされる。
      type: 'object' as const,
      ...(tool.parameters ?? {}),
    },
  }));
}

// 【補足】ツール選択方針の変換: { name } → { type:'tool', name }（指定ツールを強制）、
// 'required' → { type:'any' }（いずれかのツールを強制）、'auto' / 'none' → 同名の type をそのまま使う。
function projectToolChoice(toolChoice: ModelToolChoice): ToolChoice {
  if (typeof toolChoice !== 'string') {
    return { type: 'tool', name: toolChoice.name };
  }
  return toolChoice === 'required' ? { type: 'any' } : { type: toolChoice };
}
