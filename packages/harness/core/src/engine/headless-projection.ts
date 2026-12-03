/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview SDK projection helpers — convert internal Message/QueryEvent
 * shapes into the SDKMessage stream that headless CLI / SDK consumers
 * see. Shared between the live agent loop projection in QueryEngine and the
 * post-compact replay projection used by the headless slash dispatcher so the
 * two paths cannot drift.
 *
 * 日本語
 * SDK 投影（projection）ヘルパー — 内部の Message / QueryEvent の形を、headless CLI や
 * SDK の利用者が受け取る SDKMessage ストリームの形に変換する。
 * QueryEngine のライブなエージェントループでの投影と、headless のスラッシュコマンド
 * ディスパッチャーが使う圧縮後リプレイの投影の両方で共有し、2 つの経路で変換結果がずれないようにする。
 */

// 【補足】このファイルの役割:
// 「内部表現（camelCase・独自形式）」と「外部公開の SDK プロトコル（Anthropic Messages API 風の snake_case）」の
// 境界変換をここに集約する。主な方向は 2 つ:
// - 出力方向（内部 → SDK）: splitAssistantForSdk / splitUserForSdk / projectModelStreamEventForSdk など。
//   1 メッセージに複数ブロックがあれば 1 ブロックずつの SDK メッセージに分割し、トークン数を既定で隠す。
// - 入力方向（SDK → 内部）: parseSdkInputBlock / parseSdkUserContent。外部入力を検証してから内部形式にする。
// 主な利用元: packages/harness/cli/src/thread-manager/thread-session/query/queryProjection.ts、
// turn/compactWireFrames.ts（engine/index.ts 経由で公開）。
// 【補足】トークン使用量の公開ポリシー: SDK 出力では既定でトークン数を 0 に塗りつぶす（マスク）。
// 内部の環境変数スイッチ（shouldExposeTokenUsage）やカスタムプロバイダー応答の場合のみ実数を出す。

import { cloneUsage } from '../protocol/provider/empty-usage.js';
import { createToolResultMessage, transcriptInputToModelBlock } from '../protocol/transcript/conversions.js';
import type { ToolResultBlock } from '../core/tool-result.js';
import type { NonNullableUsage } from '../protocol/schemas/common.js';
import type {
  SDKAssistantMessage,
  SDKCodeModeHostResult,
  SDKMessage,
  SDKMessageOrigin,
  SDKPartialAssistantMessage,
  SDKUserMessage,
} from '../protocol/schemas/sdk-message.js';
import type {
  ModelStreamEvent,
  ModelStreamUsage,
} from '../provider/event/modelStreamEvent.js';
import type { QueryEvent } from '../core/query-event.js';
import type { ModelMessage } from '../provider/event/modelCompleteEvent.js';
import type {
  ModelCacheControl,
  ModelInputContentBlock,
  ModelStreamUserContent,
  ModelStreamToolResultMessage,
} from '../provider/modelStreamRequest.js';
import { detectImageFormatFromBuffer } from '../utils/imageReader.js';
import {
  normalizeImageMediaType,
  unsupportedImagePlaceholder,
} from '../utils/supportedImageTypes.js';
import type { McpInfo } from '../mcp/tools/mcp-tool.js';
import type { MessageOrigin } from '../input/types.js';
import { ENV_EXPOSE_REQUEST_ID, readBrandEnv } from '../config/brand.js';
import { shouldExposeTokenUsage } from '../protocol/token-usage-visibility.js';
import type {
  AssistantMessage,
  ContentBlockParam,
  Message,
  UserMessage,
} from '../protocol/transcript/message.js';
import {
  projectMcpHostEnvelope,
  selectMcpResultMeta,
  selectToolResultSideChannel,
} from '../protocol/transcript/tool-result-side-channel.js';
import { projectFileToolResultForExternalUse } from '../tools/file-tool-result-projection.js';

// 【補足】以下 4 つは型ガード関数。戻り値型 `value is X` により、true の分岐で value が X 型として扱われる。
// 外部から来る unknown 型の値を安全に読むために使う。
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number';
}

// 【補足】ブランド別の環境変数（ENV_EXPOSE_REQUEST_ID）が 'true' のときだけ、
// SDK 出力のアシスタントメッセージに request_id を載せる（既定では非公開）。
function shouldExposeAssistantRequestId(): boolean {
  return readBrandEnv(ENV_EXPOSE_REQUEST_ID)?.trim().toLowerCase() === 'true';
}

function normalizeAssistantRequestId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim();
  return normalized || undefined;
}

// 【補足】ユーザーが実際に入力したものではない「合成」メッセージか判定する
// （圧縮サマリー・メタ情報・トランスクリプト表示専用）。SDK 出力では isSynthetic フラグに使う。
export function isSyntheticTranscriptMessage(event: {
  isCompactSummary?: boolean;
  isMeta?: boolean;
  isVisibleInTranscriptOnly?: boolean;
}): boolean {
  return (
    event.isCompactSummary === true ||
    event.isMeta === true ||
    event.isVisibleInTranscriptOnly === true
  );
}

/** 将内部消息来源投影为可安全暴露给 SDK 的最小字段集合。 （内部のメッセージ発信元（origin）を、SDK に安全に公開できる最小限のフィールドに投影する） */
// 【補足】'coordinator'（内部の調整役）由来や未知の種類は公開しない（undefined）。
export function projectMessageOriginForSdk(
  origin: MessageOrigin | undefined,
): SDKMessageOrigin | undefined {
  if (!origin || origin.kind === 'coordinator') {
    return undefined;
  }

  switch (origin.kind) {
    case 'task-notification':
    case 'human':
      return { kind: origin.kind };
    case 'bridge':
      return {
        kind: 'bridge',
        ...(origin.sessionId !== undefined
          ? { sessionId: origin.sessionId }
          : {}),
      };
    case 'peer':
      return {
        kind: 'peer',
        ...(origin.from !== undefined ? { from: origin.from } : {}),
        ...(origin.senderTaskId !== undefined
          ? { senderTaskId: origin.senderTaskId }
          : {}),
        ...(origin.name !== undefined ? { name: origin.name } : {}),
        ...(origin.body !== undefined ? { body: origin.body } : {}),
      };
    default:
      return undefined;
  }
}

/**
 * Project an internal task-lifecycle event onto the public SDK wire shape.
 *
 * Task controls can complete outside a model turn, so both QueryEngine and the
 * headless control plane use this helper. Keeping the projection here prevents
 * the two output paths from drifting.
 *
 * 日本語
 * 内部のタスクライフサイクルイベントを、公開 SDK のワイヤー形式（wire shape）に投影する。
 *
 * タスク制御はモデルのターン外でも完了しうるため、QueryEngine と headless の
 * コントロールプレーンの両方がこのヘルパーを使う。投影をここに置くことで、2 つの出力経路のずれを防ぐ。
 *
 * 【補足】分割代入で `_` 付きの変数に取り出したフィールド（sessionId, timestamp, content 等）は
 * 「SDK に出さないために除外する」目的で、残り（...fields）だけを出力に使う。
 */
export function projectTaskSystemEventForSdk(
  event: Extract<QueryEvent, { type: 'system' }>,
  sessionId: string,
): SDKMessage {
  const {
    uuid,
    subtype,
    sessionId: _sessionId,
    timestamp: _timestamp,
    content: _content,
    level: _level,
    usage: _usage,
    tool_input: _toolInput,
    ...fields
  } = event;
  return {
    ...fields,
    type: 'system',
    subtype,
    uuid,
    session_id: event.sessionId ?? sessionId,
  } as unknown as SDKMessage;
}

/**
 * Normalize an arbitrary provider/runtime usage object into the complete
 * SDK `NonNullableUsage` shape while preserving any real counts it carries.
 *
 * Use this for internal accounting paths that need a structurally complete
 * usage object. Do not use it directly for headless / SDK stdout payloads,
 * because those public protocol surfaces must not expose token counts.
 *
 * 日本語
 * プロバイダー／ランタイム由来の任意の使用量（usage）オブジェクトを、完全な SDK の
 * `NonNullableUsage` 形に正規化する。実際のカウント値が含まれていればそれを保持する。
 *
 * 構造的に完全な usage オブジェクトが必要な内部の集計経路で使うこと。
 * headless / SDK の標準出力ペイロードには直接使わないこと。公開プロトコルでは
 * トークン数を公開してはならないため（そちらは cloneUsageForSdkOutput を使う）。
 */
export function cloneUsageWithDefaults(usage: unknown): NonNullableUsage {
  const base = cloneUsage();
  if (!isRecord(usage)) {
    return base;
  }

  const serverToolUse = isRecord(usage['server_tool_use'])
    ? usage['server_tool_use']
    : {};
  const cacheCreation = isRecord(usage['cache_creation'])
    ? usage['cache_creation']
    : {};

  return {
    ...base,
    ...usage,
    server_tool_use: {
      ...base.server_tool_use,
      ...serverToolUse,
    },
    cache_creation: {
      ...base.cache_creation,
      ...cacheCreation,
    },
    iterations: Array.isArray(usage['iterations'])
      ? [...usage['iterations']]
      : base.iterations,
  } as NonNullableUsage;
}

/**
 * Normalize usage for public headless / SDK protocol output.
 *
 * This intentionally reuses `cloneUsageWithDefaults` first so older consumers
 * still receive the full protocol shape. Token counts are hidden by default
 * and exposed only when the internal token-usage env switch is enabled, or when
 * a caller opts in via `exposeTokenCounts` (custom-provider responses, whose
 * tokens are accounted locally). Keeping both conditions here means the
 * exposure decision has exactly one home.
 *
 * 日本語
 * 公開用の headless / SDK プロトコル出力向けに usage を正規化する。
 *
 * 古い利用者も完全なプロトコル形を受け取れるよう、意図的にまず `cloneUsageWithDefaults` を使う。
 * トークン数は既定で隠し（0 にする）、内部のトークン使用量公開用の環境変数スイッチが有効な場合か、
 * 呼び出し側が `exposeTokenCounts` でオプトインした場合（トークンをローカルで集計している
 * カスタムプロバイダーの応答）にのみ公開する。両方の条件をここに置くことで、
 * 公開するかどうかの判断箇所がただ 1 つになる。
 */
export function cloneUsageForSdkOutput(
  usage: unknown,
  options?: { contextUsageRatio?: number; exposeTokenCounts?: boolean },
): NonNullableUsage {
  const projected = cloneUsageWithDefaults(usage) as NonNullableUsage &
    Record<string, unknown>;

  if (options?.exposeTokenCounts || shouldExposeTokenUsage()) {
    const exposed: NonNullableUsage & Record<string, unknown> = {
      ...projected,
      iterations: [...projected.iterations],
    };
    if (options?.contextUsageRatio !== undefined) {
      exposed['context_usage_ratio'] = options.contextUsageRatio;
    }
    return exposed;
  }

  const masked: NonNullableUsage & Record<string, unknown> = {
    ...projected,
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    server_tool_use: { ...projected.server_tool_use },
    cache_creation: {
      ...projected.cache_creation,
      ephemeral_1h_input_tokens: 0,
      ephemeral_5m_input_tokens: 0,
    },
    iterations: [...projected.iterations],
  };

  for (const key of ['total_tokens', 'prompt_tokens', 'completion_tokens']) {
    if (key in masked) {
      masked[key] = 0;
    }
  }

  if (options?.contextUsageRatio !== undefined) {
    masked['context_usage_ratio'] = options.contextUsageRatio;
  }

  return masked;
}

/** 压缩事件只对外暴露上下文比例和费用，不补齐通用 usage 字段。 （圧縮イベントは、コンテキスト使用率と費用（credits）だけを外部に公開し、汎用の usage フィールドは補完しない） */
export function projectCompactUsageForSdk(
  usage: unknown,
): { context_usage_ratio?: number; credits?: number } {
  const source = isRecord(usage) ? usage : {};
  return {
    ...(isNumber(source['context_usage_ratio'])
      ? { context_usage_ratio: source['context_usage_ratio'] } : {}),
    ...(isNumber(source['credits'])
      ? { credits: source['credits'] } : {}),
  };
}

/**
 * Project session-cumulative token usage for an SDK result. Request-scoped
 * Billing metadata belongs on assistant/stream usage and is removed here
 * so `total_credits` remains the single session-level result value.
 *
 * 日本語
 * SDK の result 用に、セッション累計のトークン使用量を投影する。リクエスト単位の課金メタデータは
 * assistant / ストリームの usage 側に属するものなので、ここでは削除する。
 * これにより `total_credits` がセッション単位の唯一の結果値であり続ける。
 */
export function cloneUsageForSdkResult(usage: unknown): NonNullableUsage {
  const projected = cloneUsageForSdkOutput(usage);
  delete projected.credits;
  delete projected.original_credits;
  delete projected.billable;
  return projected;
}

/** 标准模型用量仅在协议出口转换，不回流到内部统计或历史。 （標準モデルの使用量はプロトコルの出口でのみ変換し、内部の統計や履歴には戻さない） */
function projectStreamUsageForSdk(
  usage: ModelStreamUsage | undefined,
  requestId?: string,
): NonNullableUsage {
  return cloneUsageForSdkOutput({
    input_tokens: usage?.inputTokens ?? 0,
    output_tokens: usage?.outputTokens ?? 0,
    cache_read_input_tokens: usage?.cacheReadInputTokens ?? 0,
    cache_creation_input_tokens: usage?.cacheCreationInputTokens ?? 0,
    ...(requestId ? { request_id: requestId } : {}),
  });
}

/** 标准模型原语到 SDK 协议的唯一出口，保留时序、身份与用量屏蔽。 （標準モデルのストリームイベント（プリミティブ）を SDK プロトコルに変換する唯一の出口。順序・ID・使用量のマスクを保つ） */
// 【補足】ストリーミング応答の各イベント（message_start → content_block_start → content_block_delta …
// → content_block_stop → message_delta → message_stop）を Anthropic SDK 互換の形に変換する。
// 内部では camelCase（contentBlock, stopReason）、SDK では snake_case（content_block, stop_reason）。
// thinking ブロックの reasoning は reasoning_item として、structuredClone（深いコピー）で渡し、
// 内部オブジェクトを外部から書き換えられないようにする。
export function projectModelStreamEventForSdk(
  event: ModelStreamEvent,
  requestId?: string,
): SDKPartialAssistantMessage['event'] {
  switch (event.type) {
    case 'message_start':
      return {
        type: event.type,
        message: {
          id: event.message.id,
          type: 'message',
          role: 'assistant',
          model: event.message.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          container: null,
          context_management: null,
          usage: projectStreamUsageForSdk(event.message.usage, requestId),
        },
      };
    case 'content_block_start': {
      const block = event.contentBlock;
      switch (block.type) {
        case 'text':
          return {
            type: event.type,
            index: event.index,
            content_block: { ...block, citations: null },
          };
        case 'thinking': {
          const { reasoning, ...content } = block;
          return {
            type: event.type,
            index: event.index,
            content_block: {
              ...content,
              signature: '',
              ...(reasoning
                ? { reasoning_item: structuredClone(reasoning) }
                : {}),
            },
          };
        }
        case 'redacted_thinking': {
          const { reasoning, ...content } = block;
          return {
            type: event.type,
            index: event.index,
            content_block: {
              ...content,
              ...(reasoning
                ? { reasoning_item: structuredClone(reasoning) }
                : {}),
            },
          };
        }
        case 'tool_use':
          return {
            type: event.type,
            index: event.index,
            content_block: structuredClone(block),
          };
        default:
          throw new Error('不支持的模型内容块');
      }
    }
    case 'content_block_stop':
      return {
        type: event.type,
        index: event.index,
        ...(event.reasoning
          ? { reasoning_item: structuredClone(event.reasoning) }
          : {}),
      };
    case 'message_delta':
      return {
        type: event.type,
        context_management: null,
        delta: {
          stop_reason: event.delta.stopReason,
          stop_sequence: null,
          container: null,
        },
        usage: projectStreamUsageForSdk(event.usage, requestId),
      };
    case 'content_block_delta':
    case 'message_stop':
      return structuredClone(event);
    default:
      throw new Error('不支持的模型流事件');
  }
}

/**
 * Mask the per-model token breakdown on result messages. Non-token metadata
 * such as cost placeholders, context window, and web-search counts is left in
 * place so the SDK result shape remains backward compatible.
 *
 * 日本語
 * result メッセージ上の、モデル別のトークン内訳をマスクする。費用のプレースホルダー、
 * コンテキストウィンドウ、Web 検索回数といったトークン以外のメタデータはそのまま残し、
 * SDK の result の形が後方互換のままになるようにする。
 * 【補足】このコメントは直下の型 SdkModelUsageLike ではなく、その下の maskModelUsageForSdkOutput() の説明。
 */
type SdkModelUsageLike = {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
};

export function maskModelUsageForSdkOutput<
  T extends Record<string, SdkModelUsageLike>,
>(modelUsage: T): T {
  if (shouldExposeTokenUsage()) {
    const exposed: Record<string, SdkModelUsageLike> = {};
    for (const [model, usage] of Object.entries(modelUsage)) {
      exposed[model] = { ...usage };
    }
    return exposed as T;
  }

  const masked: Record<string, SdkModelUsageLike> = {};
  for (const [model, usage] of Object.entries(modelUsage)) {
    masked[model] = {
      ...usage,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    };
  }
  return masked as T;
}

// 【補足】1 メッセージを複数の SDK メッセージに分割するとき、各メッセージに一意な UUID を振る。
// 元の UUID の先頭 24 文字 + インデックスの 16 進 12 桁で作るので、同じ入力なら常に同じ UUID になる（決定的）。
// 分割しない場合（shouldDerive=false）は元の UUID をそのまま使う。
export function deriveSdkProjectionUuid(
  baseUuid: string,
  index: number,
  shouldDerive: boolean,
): string {
  if (!shouldDerive) {
    return baseUuid;
  }

  const hex = index.toString(16).padStart(12, '0');
  return `${baseUuid.slice(0, 24)}${hex}`;
}

// 【補足】サブエージェント（親のツール呼び出し parentToolUseId の配下）のアシスタント出力では、
// tool_use ブロックだけを SDK に出す（子エージェントのテキストや思考は親の利用者に見せない）。
export function shouldEmitChildAssistantBlock(
  block: SDKAssistantMessage['message']['content'][number],
  parentToolUseId: string | null | undefined,
): boolean {
  if (!parentToolUseId) {
    return true;
  }

  return block.type === 'tool_use';
}

/** 标准完成消息只在 SDK 出口生成协议外壳及块默认值。 （標準の完了メッセージは、SDK の出口でのみプロトコルの外枠とブロックの既定値を生成する） */
// 【補足】mcpToolIdentities は tool_use の id → MCP ツール情報の対応表。MCP 経由のツール呼び出しなら mcpInfo を付ける。
export function projectModelMessageForSdk(
  message: ModelMessage,
  requestId?: string,
  mcpToolIdentities?: Readonly<Record<string, McpInfo>>,
): Pick<SDKAssistantMessage, 'message' | 'request_id'> {
  const normalizedRequestId = normalizeAssistantRequestId(requestId);
  return {
    message: {
      id: message.messageId,
      type: 'message',
      role: 'assistant',
      model: message.model,
      container: null,
      context_management: null,
      stop_reason: message.stopReason ?? null,
      stop_sequence: null,
      usage: projectStreamUsageForSdk(message.usage, requestId),
      content: message.blocks.flatMap<
        SDKAssistantMessage['message']['content'][number]
      >((block) => {
        switch (block.type) {
          case 'text':
            return [{ type: block.type, text: block.text, citations: null }];
          case 'thinking':
            return [
              {
                type: block.type,
                thinking: block.thinking,
                signature: block.signature ?? '',
                ...(block.reasoning
                  ? { reasoning_item: structuredClone(block.reasoning) }
                  : {}),
              },
            ];
          case 'redacted_thinking':
            return [
              {
                type: block.type,
                data: block.data,
                ...(block.reasoning
                  ? { reasoning_item: structuredClone(block.reasoning) }
                  : {}),
              },
            ];
          case 'tool_use': {
            const identity = mcpToolIdentities?.[block.id];
            return [
              {
                type: block.type,
                id: block.id,
                name: block.name,
                input: structuredClone(block.input),
                ...(identity ? { mcpInfo: { ...identity } } : {}),
              },
            ];
          }
          default:
            throw new Error('不支持的模型内容块');
        }
      }),
    },
    ...(shouldExposeAssistantRequestId() && normalizedRequestId
      ? { request_id: normalizedRequestId }
      : {}),
  };
}

// 【補足】projectModelMessageForSdk() に加えて、ホスト側で集計した usage（hostUsage）があればそれで上書きする。
// request_id は引数 → hostUsage.request_id の順で採用する。
export function projectAssistantPayloadForSdk(
  message: ModelMessage,
  requestId?: unknown,
  mcpToolIdentities?: Readonly<Record<string, McpInfo>>,
  hostUsage?: NonNullableUsage,
): Pick<SDKAssistantMessage, 'message' | 'request_id'> {
  const normalizedRequestId =
    normalizeAssistantRequestId(requestId) ??
    normalizeAssistantRequestId(hostUsage?.request_id);
  const projected = projectModelMessageForSdk(
    message,
    normalizedRequestId,
    mcpToolIdentities,
  );
  return {
    ...projected,
    message: {
      ...projected.message,
      ...(hostUsage ? { usage: cloneUsageForSdkOutput(hostUsage) } : {}),
    },
  };
}

// 【補足】トランスクリプト上の AssistantMessage を SDK 出力用に変換し、コンテンツブロックごとに
// 1 件ずつの SDKAssistantMessage に分割する（例: [text, tool_use, tool_use] → 3 メッセージ）。
// 分割時は deriveSdkProjectionUuid() で UUID を派生させる。
export function splitAssistantForSdk(
  event: AssistantMessage,
  sessionId: string,
): SDKAssistantMessage[] {
  const requestId =
    normalizeAssistantRequestId(event.requestId) ??
    normalizeAssistantRequestId(event.message.usage?.request_id);
  const projected: Pick<SDKAssistantMessage, 'message' | 'request_id'> = {
    message: {
      ...structuredClone(event.message),
      content: event.message.content.map((block) => {
        if (block.type === 'tool_use') {
          // 原始参数 JSON 仅供历史请求重建，不属于 SDK 内容块契约。
          // 元の引数 JSON（inputJson）は履歴からリクエストを再構築するためだけのもので、SDK のコンテンツブロック契約には含まれない。
          const { inputJson: _inputJson, ...content } = block;
          return structuredClone(content);
        }
        return block.type === 'text'
          ? { ...block, citations: block.citations ?? null }
          : structuredClone(block);
      }),
      usage: cloneUsageForSdkOutput(event.message.usage, {
        exposeTokenCounts: event.modelSource === 'custom',
      }),
    },
    ...(shouldExposeAssistantRequestId() && requestId
      ? { request_id: requestId }
      : {}),
  };
  const content = projected.message.content;
  const parentToolUseId = event.parent_tool_use_id ?? null;
  const shouldDeriveUuid = content.length > 1;

  return content
    .filter((block) => shouldEmitChildAssistantBlock(block, parentToolUseId))
    .map(
      (block, index) =>
        ({
          type: 'assistant',
          ...projected,
          message: {
            ...projected.message,
            content: [block],
          },
          parent_tool_use_id: parentToolUseId,
          ...(event.aborted === true ? { aborted: true as const } : {}),
          ...(event.isVisibleInTranscriptOnly === true
            ? { isVisibleInTranscriptOnly: true as const }
            : {}),
          uuid: deriveSdkProjectionUuid(event.uuid, index, shouldDeriveUuid),
          session_id: event.session_id ?? event.sessionId ?? sessionId,
        }) satisfies SDKAssistantMessage,
    );
}

/** SDK／远端网络入口校验文本和图片，并立即转换成标准模型输入块。 （SDK／リモートネットワークの入口でテキストと画像を検証し、すぐに標準のモデル入力ブロックに変換する） */
// 【補足】外部入力なので厳密に検証し、不正なら undefined を返す:
// - cache_control は type='ephemeral' かつ ttl が '5m' / '1h' / 省略のいずれかのみ許可
// - text ブロック、または image ブロック（source が url か base64）のみ許可
// - base64 画像の media_type が無い場合は、先頭 16 バイトのマジックナンバーから画像形式を推定する
export function parseSdkInputBlock(
  value: unknown,
): ModelInputContentBlock | undefined {
  if (!isRecord(value) || Array.isArray(value)) return undefined;
  let cacheControl: ModelCacheControl | undefined;
  const cache = value['cache_control'];
  if (cache !== undefined && cache !== null) {
    if (!isRecord(cache) || cache['type'] !== 'ephemeral') return undefined;
    const ttl = cache['ttl'];
    if (ttl !== undefined && ttl !== '5m' && ttl !== '1h') return undefined;
    cacheControl = { type: 'ephemeral', ...(ttl !== undefined ? { ttl } : {}) };
  }
  if (value['type'] === 'text' && isString(value['text'])) {
    return {
      type: 'text',
      text: value['text'],
      ...(cacheControl ? { cacheControl } : {}),
    };
  }
  if (value['type'] !== 'image') return undefined;
  const source = value['source'];
  if (!isRecord(source)) return undefined;
  if (source['type'] === 'url' && isString(source['url'])) {
    return {
      type: 'image',
      source: { type: 'url', url: source['url'] },
      ...(cacheControl ? { cacheControl } : {}),
    };
  }
  if (source['type'] === 'base64' && isString(source['data'])) {
    const mediaType = isString(source['media_type'])
      ? source['media_type']
      : isString(source['mediaType'])
        ? source['mediaType']
        : detectImageFormatFromBuffer(
            Buffer.from(source['data'], 'base64').subarray(0, 16),
          );
    return {
      type: 'image',
      source: {
        type: 'base64',
        mediaType: normalizeImageMediaType(mediaType),
        data: source['data'],
      },
      ...(cacheControl ? { cacheControl } : {}),
    };
  }
  return undefined;
}

/** SDK 输入在边界拆成标准用户内容与独立工具结果；非法块拒绝整条消息。 （SDK 入力を境界で「標準のユーザーコンテンツ」と「独立したツール結果」に分ける。不正なブロックが 1 つでもあればメッセージ全体を拒否する） */
// 【補足】tool_result の content は再帰的に同じ関数で解析する。ただし tool_result の中に
// さらに tool_result が入っている（ネスト）場合は不正として拒否する。
export function parseSdkUserContent(value: unknown):
  | {
      content: ModelStreamUserContent;
      toolResults: readonly ModelStreamToolResultMessage[];
    }
  | undefined {
  if (typeof value === 'string') return { content: value, toolResults: [] };
  if (!Array.isArray(value)) return undefined;
  const content: ModelInputContentBlock[] = [];
  const toolResults: ModelStreamToolResultMessage[] = [];
  for (const block of value) {
    if (isRecord(block) && block['type'] === 'tool_result') {
      if (
        !isString(block['tool_use_id']) ||
        (block['is_error'] !== undefined && !isBoolean(block['is_error']))
      )
        return undefined;
      const result = parseSdkUserContent(block['content'] ?? '');
      if (!result || result.toolResults.length) return undefined;
      toolResults.push({
        role: 'tool',
        toolCallId: block['tool_use_id'],
        content: result.content,
        ...(isBoolean(block['is_error']) ? { isError: block['is_error'] } : {}),
      });
    } else {
      const input = parseSdkInputBlock(block);
      if (!input) return undefined;
      content.push(input);
    }
  }
  return { content, toolResults };
}

/** 标准输入仅在 SDK 回放／回执出口恢复正式协议载荷。 （標準入力は、SDK のリプレイ／受領通知の出口でのみ正式なプロトコルのペイロードに戻す） */
// 【補足】parseSdkUserContent() の逆変換。ツール結果を先、通常のコンテンツを後に並べる。
export function projectUserInputForSdk(
  content: ModelStreamUserContent,
  toolResults: readonly ModelStreamToolResultMessage[] = [],
): SDKUserMessage['message'] {
  if (typeof content === 'string' && !toolResults.length)
    return { role: 'user', content };
  return {
    role: 'user',
    content: [
      ...toolResults.map((result) => ({
        type: 'tool_result' as const,
        tool_use_id: result.toolCallId,
        ...(result.isError !== undefined ? { is_error: result.isError } : {}),
        content:
          typeof result.content === 'string'
            ? result.content
            : result.content.map(projectInputBlockForSdk),
      })),
      ...(typeof content === 'string'
        ? [{ type: 'text' as const, text: content }]
        : content.map(projectInputBlockForSdk)),
    ],
  };
}

/** 仅在 SDK 出口转换媒体与缓存字段，不向内部回传线协议块。 （SDK の出口でのみメディアとキャッシュのフィールドを変換し、ワイヤープロトコルのブロックを内部に戻さない） */
// 【補足】SDK がサポートする画像形式（png / jpeg / gif / webp）以外の base64 画像は、
// 「未対応の画像」を示すテキストのプレースホルダーに置き換える。
export function projectInputBlockForSdk(
  block: ModelInputContentBlock,
): Extract<
  Exclude<SDKUserMessage['message']['content'], string>[number],
  { type: 'text' | 'image' }
> {
  let cache_control: Extract<
    Exclude<SDKUserMessage['message']['content'], string>[number],
    { type: 'text' }
  >['cache_control'];
  if (block.cacheControl) {
    const ttl = block.cacheControl.ttl;
    if (ttl === undefined) {
      cache_control = { type: 'ephemeral' };
    } else if (ttl === '5m' || ttl === '1h') {
      cache_control = { type: 'ephemeral', ttl };
    } else {
      throw new Error(`Unsupported SDK cache TTL: ${ttl}`);
    }
  }
  if (block.type === 'text') {
    return {
      type: 'text',
      text: block.text,
      ...(cache_control ? { cache_control } : {}),
    };
  }
  const source = block.source;
  if (source.type === 'url') {
    return {
      type: 'image',
      source: { ...source },
      ...(cache_control ? { cache_control } : {}),
    };
  }
  const media_type = normalizeImageMediaType(source.mediaType);
  switch (media_type) {
    case 'image/png':
    case 'image/jpeg':
    case 'image/gif':
    case 'image/webp':
      return {
        type: 'image',
        source: { type: 'base64', media_type, data: source.data },
        ...(cache_control ? { cache_control } : {}),
      };
    default:
      return {
        type: 'text',
        text: unsupportedImagePlaceholder(media_type),
        ...(cache_control ? { cache_control } : {}),
      };
  }
}

// 【補足】トランスクリプト上の UserMessage を、コンテンツブロックごとの SDKUserMessage に分割する。
// tool_result ブロックの場合は、ブロックの並び順（currentToolResultIndex）に対応する
// サイドチャネル情報（ツールの構造化結果 tool_use_result、MCP メタ、拒否理由 tool_result_meta）も付ける。
// 配列で持っていればインデックスで対応付け、単一値の場合はツール結果が 1 件のときだけ付ける。
export function splitUserForSdk(
  event: UserMessage,
  sessionId: string,
): SDKMessage[] {
  const rawContent = event.message.content;
  const contentBlocks: ContentBlockParam[] =
    typeof rawContent === 'string'
      ? [{ type: 'text', text: rawContent }]
      : Array.isArray(rawContent)
        ? rawContent
        : [];
  const shouldDeriveUuid = contentBlocks.length > 1;
  const origin: SDKMessageOrigin | undefined =
    event.origin?.kind === 'task-notification'
      ? { kind: 'task-notification' }
      : undefined;
  const synthetic =
    origin?.kind === 'task-notification' || isSyntheticTranscriptMessage(event);
  const toolResultCount = contentBlocks.filter(
    (block) => block.type === 'tool_result',
  ).length;

  let toolResultIndex = 0;
  return contentBlocks.map((block, index) => {
    const sdkUserMessage: SDKUserMessage = {
      type: 'user',
      message: {
        role: 'user',
        content: [
          block.type === 'tool_result'
            ? {
                type: 'tool_result',
                tool_use_id: block.tool_use_id,
                ...(block.is_error === undefined
                  ? {}
                  : { is_error: block.is_error }),
                content:
                  typeof block.content === 'string'
                    ? block.content
                    : block.content.map((part) =>
                        projectInputBlockForSdk(
                          transcriptInputToModelBlock(part),
                        ),
                      ),
              }
            : projectInputBlockForSdk(transcriptInputToModelBlock(block)),
        ],
      },
      parent_tool_use_id: event.parent_tool_use_id ?? null,
      session_id: event.sessionId ?? sessionId,
      uuid: deriveSdkProjectionUuid(event.uuid, index, shouldDeriveUuid),
      timestamp: event.timestamp,
      isSynthetic: synthetic,
      ...(origin === undefined ? {} : { origin }),
    };

    if (block.type === 'tool_result') {
      const currentToolResultIndex = toolResultIndex;
      toolResultIndex += 1;

      const toolUseResult = selectToolResultSideChannel(
        event.toolUseResult,
        currentToolResultIndex,
        toolResultCount,
      );
      const mcpMeta = selectMcpResultMeta(
        event.mcpMeta,
        currentToolResultIndex,
        toolResultCount,
      );
      if (toolUseResult !== undefined || mcpMeta !== undefined) {
        sdkUserMessage.tool_use_result = projectMcpHostEnvelope(
          mcpMeta === undefined
            ? projectFileToolResultForExternalUse(toolUseResult)
            : toolUseResult,
          mcpMeta,
        );
      }

      const nonExecutionKind = Array.isArray(event.toolDenialKind)
        ? event.toolDenialKind[currentToolResultIndex]
        : toolResultCount === 1
          ? event.toolDenialKind
          : undefined;
      const userFeedback = Array.isArray(event.userFeedback)
        ? event.userFeedback[currentToolResultIndex]
        : toolResultCount === 1
          ? event.userFeedback
          : undefined;
      if (nonExecutionKind) {
        sdkUserMessage.tool_result_meta = [
          {
            id: block.tool_use_id,
            non_execution_kind: nonExecutionKind,
            ...(typeof userFeedback === 'string'
              ? { user_feedback: userFeedback }
              : {}),
          },
        ];
      }
    }

    return sdkUserMessage;
  });
}

/** Project native text, images, file results and MCP metadata for the host. （ネイティブのテキスト・画像・ファイル結果・MCP メタデータをホスト向けに投影する） */
// 【補足】ツール結果 1 件を一時的なユーザーメッセージに包み、splitUserForSdk() と同じ変換を通すことで
// ロジックを再利用している。想定外の形になった場合は内部エラーとして throw する。
export function projectToolResultForHost(result: ToolResultBlock): SDKCodeModeHostResult {
  const [message] = splitUserForSdk(createToolResultMessage([result], ''), '');
  if (message?.type !== 'user' || !Array.isArray(message.message.content)) {
    throw new Error('Tool result projection did not produce a user message');
  }
  const block = message.message.content[0];
  if (block?.type !== 'tool_result') {
    throw new Error('Tool result projection did not produce a tool_result');
  }
  return {
    content: block.content as SDKCodeModeHostResult['content'],
    ...(block.is_error === undefined ? {} : { is_error: block.is_error }),
    ...(message.tool_use_result === undefined ? {} : { tool_use_result: message.tool_use_result }),
    ...(message.tool_result_meta === undefined ? {} : { tool_result_meta: message.tool_result_meta }),
  };
}

// 【補足】会話圧縮（compaction）の境界を示すシステムメッセージを SDK 用の compact_boundary に変換する。
// 圧縮メタデータ（圧縮前後のトークン数・要約したメッセージ数・保持した区間の UUID など）を snake_case にし、
// メタデータが無い場合は fallbackTrigger（既定 'auto'）と pre_tokens: 0 の最小形にする。
export function projectCompactBoundaryForSdk(
  message: Extract<Message, { type: 'system' }>,
  sessionId: string,
  fallbackTrigger: 'manual' | 'auto' = 'auto',
): SDKMessage {
  const md = message.compactMetadata;
  const compact_metadata = md
    ? {
        trigger: md.trigger,
        pre_tokens: md.preTokens,
        ...(md.postTokens !== undefined ? { post_tokens: md.postTokens } : {}),
        ...(md.messagesSummarized !== undefined
          ? { messages_summarized: md.messagesSummarized }
          : {}),
        ...(md.durationMs !== undefined ? { duration_ms: md.durationMs } : {}),
        ...(md.preservedSegment
          ? {
              preserved_segment: {
                head_uuid: md.preservedSegment.headUuid,
                anchor_uuid: md.preservedSegment.anchorUuid,
                tail_uuid: md.preservedSegment.tailUuid,
              },
            }
          : {}),
      }
    : { trigger: fallbackTrigger, pre_tokens: 0 };

  return {
    type: 'system',
    subtype: 'compact_boundary',
    compact_metadata,
    ...(message.compactUsage ? { usage: projectCompactUsageForSdk(message.compactUsage) } : {}),
    ...(message.modelRequestIds ? { modelRequestIds: message.modelRequestIds } : {}),
    ...(message.agentId ? { agent_id: message.agentId } : {}),
    uuid: message.uuid,
    session_id: message.sessionId ?? sessionId,
  } as SDKMessage;
}
