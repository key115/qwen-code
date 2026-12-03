/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: アプリ内部の中立リクエスト（ModelStreamRequest）を、
// OpenAI Responses API（/v1/responses）のストリーミング要求体（ResponseCreateParamsStreaming）へ変換する。
// - 呼び出し元: transport/impl/responsesTransport.ts の stream()（商用版の provider/qoder/qoderResponsesTransport.ts も同系統）。
// - Responses API は会話を「item」の列（message / reasoning / function_call / function_call_output）で表すのが特徴。
//   特に推論（reasoning）item を暗号化内容付きで再送する処理が、このファイルで最も複雑な部分。

import type {
  ResponseCreateParamsStreaming,
  ResponseFunctionCallOutputItemList,
  ResponseInputContent,
  ResponseInputItem,
  ResponseReasoningItem,
  ToolChoiceFunction,
  ToolChoiceOptions,
} from 'openai/resources/responses/responses';
import type {
  ModelInputContentBlock,
  ModelStreamAssistantMessage,
  ModelStreamRequest,
  ModelStreamTool,
  ModelToolChoice,
} from '../../../../modelStreamRequest.js';
import type { ModelReasoningMetadata } from '../../../../event/modelStreamEvent.js';
import {
  ModelImageUtils,
  type ModelImageProjection,
} from '../../../../utils/modelImageUtils.js';
import { ModelThinkingUtils } from '../../../../utils/modelThinkingUtils.js';
import { ModelWireUtils } from '../../../../utils/modelWireUtils.js';

/**
 * buildResponsesStreamReq 的字段映射台账：
 *
 * - model：resolution.model.key 直传；stream：恒 true。store:false +
 *   include:['reasoning.encrypted_content']：无状态全量重放，推理密文随响应
 *   取回，下一轮经 reasoning 项回放（不用 previous_response_id）。
 * - instructions：连续开头的 system 消息以空行拼成文本，沿用顶层指令位。
 * - input：
 *   - 非前缀 system → role:'system' 消息，对话中途的 system 保留原位。
 *   - user → 单个文本收敛为字符串，否则 input_text / input_image 分片；图片经
 *     ModelImageUtils 判定，降级结果落文本分片。
 *   - assistant：按原顺序投影，思考块按 reasoning.id 合并为一条 reasoning 项
 *     （thinking 的元数据 + redacted_thinking 的密文）；无 id 或既无密文又无
 *     可见文本的思考无法回放，跳过；config.reasoning.preserve 为 false 时整体
 *     丢弃。相邻文本块以换行拼为一条 assistant 消息；toolCalls → function_call
 *     （call_id 取调用 id）。
 *   - tool → function_call_output，纯文本拼为字符串，含图片时保留分片；
 *     isError 无 wire 字段。
 * - tools：扁平 function 工具；空表整键不落。tool_choice 仅在有工具时落键，
 *   具名形态 → {type:'function', name}。
 * - 生成参数：temperature / max_output_tokens / top_p 直传；top_k 无 wire 字段，
 *   忽略（对齐旧栈，跨协议共享的偏好不让请求失败）；stop 无 wire 字段，非空
 *   时直接报错（对齐旧栈）。
 * - 思考（仅模型支持思考时落键）：档位经 ModelThinkingUtils.resolveEffort 求解
 *   （显式关闭为 none，enabled 预算推导档位）；非 none 时附 summary:'auto'
 *   取回可见摘要；adaptive 且无档位时只请求摘要。
 * - prompt_cache_key：request.cacheKey 直传，缺省不落键；块级缓存断点无 wire 字段。
 *
 * 日本語
 * buildResponsesStreamReq のフィールド対応表:
 *
 * - model: resolution.model.key をそのまま渡す。stream: 常に true。store:false +
 *   include:['reasoning.encrypted_content']: サーバーに会話を保存させない（ステートレス）方式で毎回全履歴を再送する。
 *   推論の暗号化内容は応答と一緒に受け取り、次のターンで reasoning item として再送する（previous_response_id は使わない）。
 * - instructions: 先頭に連続する system メッセージを空行で連結したテキストを、トップレベルの指示欄に入れる。
 * - input:
 *   - 先頭以外の system → role:'system' のメッセージにし、会話途中の system も元の位置に残す。
 *   - user → テキスト 1 つだけなら文字列にまとめ、それ以外は input_text / input_image の分割形式にする。
 *     画像は ModelImageUtils で判定し、降格結果はテキストの分割要素にする。
 *   - assistant: 元の順序で変換する。思考ブロックは reasoning.id ごとに 1 つの reasoning item へまとめる
 *     （thinking のメタデータ + redacted_thinking の暗号文）。id が無いもの、または暗号文も見えるテキストも無い思考は
 *     再送できないのでスキップする。config.reasoning.preserve が false なら思考は丸ごと捨てる。
 *     隣接するテキストブロックは改行で連結して 1 つの assistant メッセージにする。toolCalls → function_call
 *     （call_id には呼び出し ID を使う）。
 *   - tool → function_call_output。テキストだけなら文字列に連結し、画像を含むなら分割形式のまま残す。
 *     isError に対応するワイヤー上のフィールドは無い。
 * - tools: フラットな function ツール。空ならキーごと省略する。tool_choice はツールがある場合だけ設定し、
 *   特定ツール指定は {type:'function', name} にする。
 * - 生成パラメーター: temperature / max_output_tokens / top_p はそのまま渡す。top_k に対応するフィールドは無いので
 *   無視する（旧実装と同じ。プロトコル共通の設定のせいでリクエストを失敗させない）。stop も対応フィールドが無く、
 *   指定があれば即エラーにする（旧実装と同じ）。
 * - 思考（モデルが思考に対応する場合だけ設定）: 段階は ModelThinkingUtils.resolveEffort で決める
 *   （明示的オフは none、enabled の予算からも段階を推定）。none 以外なら summary:'auto' を付けて見える要約を取得する。
 *   adaptive で段階が無い場合は要約だけを要求する。
 * - prompt_cache_key: request.cacheKey をそのまま渡し、無ければキーを含めない。ブロック単位のキャッシュ区切りに
 *   対応するフィールドは無い。
 *
 * 【注意: 実装との差異】model は key を「そのまま」ではなく ModelWireUtils.modelId() で
 * `<source>/` プレフィックスを剥がした値を送っている。
 */

/** 把协议无关推理入参映射为 OpenAI Responses 流式请求体。 （プロトコル非依存の推論入力を OpenAI Responses のストリーミング要求体へ変換する。） */
// 【補足】処理の流れ:
//   1. stop 指定があれば即エラー（Responses は非対応）。
//   2. 先頭に連続する system メッセージを集めて instructions にする（system 以外が出た時点で打ち切り）。
//   3. 残りのメッセージを buildResponsesInput で item 列に変換し、要求体を作る。
//   4. ツール・サンプリング設定・推論設定を任意で追加する。
export function buildResponsesStreamReq(
  request: ModelStreamRequest,
): ResponseCreateParamsStreaming {
  const { model, config } = request.resolution;
  const { prompt } = request;
  const sampling = config.sampling;
  if (sampling?.stop && sampling.stop.length > 0) {
    throw new Error('OpenAI Responses 协议不支持 stop 参数。');
  }
  const leadingSystem: string[] = [];
  for (const message of prompt.messages) {
    if (message.role !== 'system') break;
    leadingSystem.push(ModelWireUtils.systemText(message.content));
  }
  const req: ResponseCreateParamsStreaming = {
    model: ModelWireUtils.modelId(model),
    ...(leadingSystem.length > 0
      ? { instructions: leadingSystem.join('\n\n') }
      : {}),
    input: buildResponsesInput(request, leadingSystem.length),
    stream: true,
    store: false,
    include: ['reasoning.encrypted_content'],
    ...(request.cacheKey !== undefined
      ? { prompt_cache_key: request.cacheKey }
      : {}),
  };
  const tools = buildResponsesTools(prompt.tools);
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
    req.max_output_tokens = config.context.maxOutputTokens;
  }
  if (sampling?.topP !== undefined) {
    req.top_p = sampling.topP;
  }
  applyReasoning(req, request);
  return req;
}

/** 推理参数只发给支持思考的模型；none 档位不请求摘要。 （推論パラメーターは思考対応モデルにだけ送る。none 段階では要約を要求しない。） */
// 【補足】summary:'auto' を付けると、サーバーが推論内容の要約（reasoning summary）をストリームで返す。
// それが UI の「思考中」表示に使われる（responsesStreamRespFactory.ts で thinking イベントに変換）。
function applyReasoning(
  req: ResponseCreateParamsStreaming,
  request: ModelStreamRequest,
): void {
  const { model, config } = request.resolution;
  if (!model.capabilities.reasoning.supported) {
    return;
  }
  const effort = ModelThinkingUtils.resolveEffort(config);
  if (effort !== undefined) {
    req.reasoning = {
      effort,
      ...(effort !== 'none' ? { summary: 'auto' as const } : {}),
    };
  } else if (config.reasoning?.thinking?.type === 'adaptive') {
    req.reasoning = { summary: 'auto' };
  }
}

// 【補足】先頭の system（instructions に回した分）を除いたメッセージを、Responses の input item 列へ変換する。
function buildResponsesInput(
  request: ModelStreamRequest,
  leadingSystemCount: number,
): ResponseInputItem[] {
  const { model, config } = request.resolution;
  const supportsVision = model.capabilities.vision;
  const preserveThinking = config.reasoning?.preserve !== false;
  const input: ResponseInputItem[] = [];
  for (const message of request.prompt.messages.slice(leadingSystemCount)) {
    switch (message.role) {
      case 'system':
        input.push({
          type: 'message',
          role: 'system',
          content: ModelWireUtils.systemText(message.content),
        });
        break;
      case 'user': {
        const parts = projectInputParts(message.content, supportsVision);
        input.push({
          type: 'message',
          role: 'user',
          content:
            parts.length === 1 && parts[0].type === 'input_text'
              ? parts[0].text
              : parts,
        });
        break;
      }
      case 'assistant':
        input.push(...projectAssistantItems(message, preserveThinking));
        break;
      case 'tool':
        // tool 消息缺 tool_call_id 是无效请求，跳过而不是发出必被拒的报文。
        // tool_call_id の無い tool メッセージは不正なリクエストになるので、必ず拒否される電文を送る代わりにスキップする。
        if (message.toolCallId) {
          input.push({
            type: 'function_call_output',
            call_id: message.toolCallId,
            output: projectToolOutput(message.content, supportsVision),
          });
        }
        break;
      default:
        break;
    }
  }
  return input;
}

/** 用户输入的分片投影；字符串内容落单个文本分片。 （ユーザー入力を分割要素（content part）に変換する。文字列の内容は 1 つのテキスト要素にする。） */
function projectInputParts(
  content: string | readonly ModelInputContentBlock[],
  supportsVision: boolean,
): ResponseInputContent[] {
  if (typeof content === 'string') {
    return [{ type: 'input_text', text: content }];
  }
  const parts: ResponseInputContent[] = [];
  for (const block of content) {
    const image = resolveImage(block, supportsVision);
    if (block.type === 'text') {
      parts.push({ type: 'input_text', text: block.text });
    } else if (image?.type === 'text') {
      parts.push({ type: 'input_text', text: image.text });
    } else if (image) {
      parts.push({
        type: 'input_image',
        image_url: ModelImageUtils.toUrl(image),
        detail: 'auto',
      });
    }
  }
  return parts;
}

/** 工具结果：纯文本拼为字符串，含图片时保留分片。 （ツール結果: テキストだけなら文字列に連結し、画像を含むなら分割要素のまま残す。） */
function projectToolOutput(
  content: string | readonly ModelInputContentBlock[],
  supportsVision: boolean,
): string | ResponseFunctionCallOutputItemList {
  if (typeof content === 'string') {
    return content;
  }
  const parts: ResponseFunctionCallOutputItemList = [];
  for (const block of content) {
    const image = resolveImage(block, supportsVision);
    if (block.type === 'text') {
      parts.push({ type: 'input_text', text: block.text });
    } else if (image?.type === 'text') {
      parts.push({ type: 'input_text', text: image.text });
    } else if (image) {
      parts.push({ type: 'input_image', image_url: ModelImageUtils.toUrl(image) });
    }
  }
  return parts.every((part) => part.type === 'input_text')
    ? parts.map((part) => part.text).join('\n')
    : parts;
}

// 【補足】画像ブロックなら ModelImageUtils で判定した結果を返し、テキストブロックなら undefined を返す。
function resolveImage(
  block: ModelInputContentBlock,
  supportsVision: boolean,
): ModelImageProjection | undefined {
  return block.type === 'image'
    ? ModelImageUtils.resolve(block.source, supportsVision)
    : undefined;
}

/** 可回放的思考记录：同一 reasoning.id 的可见部分与密文合并为一项。 （再送可能な思考レコード: 同じ reasoning.id の見える部分と暗号文を 1 項目にまとめたもの。） */
interface ReasoningDraft {
  readonly id: string;
  thinking: string;
  metadata?: ModelReasoningMetadata;
  encrypted?: string;
}

/** 思考、正文按原顺序投影，toolCalls 追加在末尾。 （思考と本文を元の順序で変換し、toolCalls は末尾に追加する。） */
// 【補足】アルゴリズム:
//   1. content を先頭から走査。テキストは pendingText に溜める。
//   2. 思考ブロック（thinking / redacted_thinking）が来たら reasoning.id で ReasoningDraft を探し、
//      初出なら溜めたテキストを確定（flushText）してから新しい draft を ordered に追加する。
//      同じ id の後続ブロックは既存 draft に合流させる（thinking は文字列を連結、redacted は暗号文を設定）。
//   3. 最後に ordered（テキスト文字列と draft が出現順に並んだ配列）を item に変換し、function_call を末尾に足す。
// 例: [thinking(id=r1), redacted(id=r1), text 'A', text 'B'] → [reasoning(r1, 要約+暗号文), message('A\nB')]
// メタデータのマージ順が thinking と redacted で逆なのは、thinking 側の値を優先させるため。
// `??=` は「左辺が null/undefined のときだけ代入」する演算子（最初に見つかった暗号文を保持）。
function projectAssistantItems(
  message: ModelStreamAssistantMessage,
  preserveThinking: boolean,
): ResponseInputItem[] {
  if (typeof message.content === 'string') {
    return [
      ...(message.content ? [assistantText(message.content)] : []),
      ...projectFunctionCalls(message),
    ];
  }
  const ordered: Array<ReasoningDraft | string> = [];
  const drafts = new Map<string, ReasoningDraft>();
  let pendingText: string[] = [];
  const flushText = () => {
    const text = pendingText.join('\n');
    if (text) ordered.push(text);
    pendingText = [];
  };
  for (const block of message.content) {
    if (block.type === 'text') {
      pendingText.push(block.text);
      continue;
    }
    const id = block.reasoning?.id;
    if (!preserveThinking || !id) continue;
    let draft = drafts.get(id);
    if (!draft) {
      flushText();
      draft = { id, thinking: '' };
      drafts.set(id, draft);
      ordered.push(draft);
    }
    if (block.type === 'thinking') {
      draft.thinking += block.thinking;
      draft.metadata = { ...draft.metadata, ...block.reasoning };
    } else {
      draft.encrypted ??= block.data || undefined;
      draft.metadata = { ...block.reasoning, ...draft.metadata };
    }
  }
  flushText();

  const items: ResponseInputItem[] = [];
  for (const entry of ordered) {
    if (typeof entry === 'string') {
      items.push(assistantText(entry));
      continue;
    }
    const reasoning = projectReasoningItem(entry);
    if (reasoning) items.push(reasoning);
  }
  items.push(...projectFunctionCalls(message));
  return items;
}

/**
 * 摘要优先取元数据里的原始分段，缺省时以可见思考文本兜底；既无密文又无可见
 * 文本的记录不回放。
 *
 * 日本語
 * 要約（summary）はメタデータ内の元の分割を優先し、無ければ見える思考テキストで代用する。
 * 暗号文も見えるテキストも無いレコードは再送しない（undefined を返す）。
 *
 * 【補足】metadata.content（reasoning_text、推論本文）がある場合は思考テキストを要約として重複させない。
 */
function projectReasoningItem(
  draft: ReasoningDraft,
): ResponseReasoningItem | undefined {
  const summary: ResponseReasoningItem.Summary[] = draft.metadata?.summary
    ?.length
    ? draft.metadata.summary.map((part) => ({
        type: 'summary_text',
        text: part.text,
      }))
    : draft.thinking && !draft.metadata?.content?.length
      ? [{ type: 'summary_text', text: draft.thinking }]
      : [];
  const content = draft.metadata?.content?.map(
    (part): ResponseReasoningItem.Content => ({
      type: 'reasoning_text',
      text: part.text,
    }),
  );
  const hasVisible =
    summary.some((part) => part.text) ||
    (content ?? []).some((part) => part.text);
  if (draft.encrypted === undefined && !hasVisible) {
    return undefined;
  }
  return {
    type: 'reasoning',
    id: draft.id,
    summary,
    ...(content?.length ? { content } : {}),
    ...(draft.encrypted !== undefined
      ? { encrypted_content: draft.encrypted }
      : {}),
    ...(draft.metadata?.status ? { status: draft.metadata.status } : {}),
  };
}

function assistantText(text: string): ResponseInputItem {
  return { type: 'message', role: 'assistant', content: text };
}

// 【補足】ツール呼び出しを function_call item に変換する。引数が空文字なら '{}' にして不正な JSON を送らないようにする。
function projectFunctionCalls(
  message: ModelStreamAssistantMessage,
): ResponseInputItem[] {
  return (message.toolCalls ?? []).map((call) => ({
    type: 'function_call',
    call_id: call.id,
    name: call.name,
    arguments: call.arguments || '{}',
  }));
}

/** 工具声明映射为 Responses 扁平 function 工具；wire 的 parameters 必填，
 * 缺省落空对象；description 缺省不落键。 （ツール宣言を Responses のフラットな function ツールに変換する。wire の parameters は必須なので無ければ空オブジェクトのスキーマを入れ、description が無ければキーを省略する。） */
// 【補足】strict:false はスキーマへの厳密準拠モード（Structured Outputs）を使わない指定。
// strict:true だと全プロパティ required などの制約があり、MCP 等の任意スキーマが通らなくなる。
function buildResponsesTools(
  tools: readonly ModelStreamTool[] | undefined,
): NonNullable<ResponseCreateParamsStreaming['tools']> {
  return (tools ?? []).map((tool) => ({
    type: 'function' as const,
    name: tool.name,
    ...(tool.description ? { description: tool.description } : {}),
    parameters: tool.parameters ?? { type: 'object', properties: {} },
    strict: false,
  }));
}

// 【補足】'auto' / 'none' / 'required' はそのまま渡し、特定ツール指定は { type:'function', name } にする。
function projectToolChoice(
  toolChoice: ModelToolChoice,
): ToolChoiceOptions | ToolChoiceFunction {
  return typeof toolChoice === 'string'
    ? toolChoice
    : { type: 'function', name: toolChoice.name };
}
