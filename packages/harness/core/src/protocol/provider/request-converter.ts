/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 请求历史准备：展开宿主上下文，生成并校验标准 ModelStreamMessage。
 * 工具配对、图片能力限制和缓存断点直接处理标准请求消息；协议映射由 Transport 负责。
 *
 * 日本語
 * リクエスト履歴の準備: ホスト側のコンテキストを展開し、標準形式の ModelStreamMessage を生成・検証する。
 * ツール呼び出しと結果の対応付け、画像対応可否による制限、キャッシュ区切り（cache breakpoint）は
 * 標準リクエストメッセージに対して直接処理する。各プロバイダー固有のプロトコルへの変換は Transport 層の担当。
 *
 * 【補足】このファイルの役割: 会話記録（transcript。Anthropic 形式の Message 配列）を、LLM に送る直前の
 * プロバイダー非依存な ModelStreamMessage 配列に変換する。エントリポイントは normalizeMessagesForAPI()
 * （../../event-bus/llm/request-preparation-helpers.ts や ../../event-bus/conversation/conversation-handler.ts
 * から ../index.ts 経由で呼ばれる）。主な処理:
 * - 添付（attachment）メッセージを本文に展開、拒否応答（refusal）の整理
 * - user / assistant メッセージの形式変換（tool_result は role:'tool' に分離）
 * - tool_use と tool_result の対応修復（欠けた結果の補完、重複 ID の改名、孤立結果の削除）
 * - 画像の制限（非対応モデルではテキストに置換、枚数・サイズ上限）
 * - prompt cache 用の区切り付与
 * これらを怠ると、プロバイダーが 400 エラーでリクエスト全体を拒否し、セッションが進めなくなる。
 */

import type {
  ModelImageBlock,
  ModelStreamAssistantMessage,
  ModelStreamToolResultMessage,
  ModelStreamToolResultContent,
  ModelInputContentBlock,
  ModelStreamMessage,
  ModelStreamTextBlock,
  ModelStreamToolCall,
} from '../../provider/modelStreamRequest.js';
import type {
  ModelThinkingBlock,
  ModelRedactedThinkingBlock,
} from '../../provider/event/modelCompleteEvent.js';
import { sanitizeToolName } from '../../utils/tool-name-utils.js';
import { transcriptInputToModelBlock } from '../transcript/conversions.js';
import { runLogger } from '../../utils/runLogger.js';
import {
  ENV_MAX_REQUEST_IMAGES,
  positiveIntegerFromEnv,
} from '../../config/brand.js';
import { addCacheBreakpoints } from '../../prompts/cache-control.js';
import { normalizeAttachmentForAPI } from '../../attachments/normalize.js';
import { restoreAttachment } from '../../attachments/transcript-conversion.js';
import type {
  Message,
  ContentBlockParam as RuntimeContentBlockParam,
} from '../transcript/message.js';
import { API_IMAGE_MAX_BASE64_SIZE } from '../../utils/constants.js';
import { EXIT_PLAN_MODE_TOOL_NAME } from '../../tools/definitions/base-declarations.js';
import { isRecord } from '../../utils/markdownUtils.js';
import { hasUnparsedToolInput } from './tool-input.js';
import { projectRefusalContext } from './refusal-context.js';
import {
  isSupportedImageMediaType,
  normalizeImageMediaType,
  unsupportedImagePlaceholder,
} from '../../utils/supportedImageTypes.js';

// ---------------------------------------------------------------------------
// Vision capability gating
// （画像入力（vision）対応可否による制御）
// ---------------------------------------------------------------------------

/**
 * Replacement text for history images that cannot be sent to the target model.
 *
 * Images already recorded in the transcript (pasted by the user, or returned by
 * an image tool read) stay in the durable history forever, but the active model
 * can change mid-session via `/model`. Emitting an `image_url` part to a model
 * without vision capability makes the provider reject the whole request
 * ("Unexpected item type in content."), which is not retryable and leaves the
 * session permanently stuck. Downgrading to text keeps the turn valid and tells
 * the model why the image is unavailable.
 *
 * 日本語
 * 送信先モデルに送れない履歴中の画像を置き換えるテキスト。
 *
 * 会話記録にすでに入っている画像（ユーザーが貼り付けたもの、画像を読むツールが返したもの）は永続履歴に
 * ずっと残るが、使用中のモデルはセッション途中で `/model` により変わりうる。画像入力に対応しないモデルへ
 * `image_url` 部品を送ると、プロバイダーはリクエスト全体を拒否する（"Unexpected item type in content."）。
 * これは再試行しても直らず、セッションが永久に先へ進めなくなる。テキストに格下げすればターンは有効なまま、
 * 画像が使えない理由もモデルに伝えられる。
 */
export const NON_VISION_IMAGE_PLACEHOLDER =
  '[Image omitted: the current model does not support image input. ' +
  'Ask the user to switch to a vision-capable model if the image content is needed.]';

/** Options for {@link convertMessages}. （{@link convertMessages} のオプション。） */
export interface ConvertMessagesOptions {
  /**
   * Whether the target model accepts image input. Defaults to `true` so
   * existing callers keep the previous pass-through behaviour; the remote
   * request builder passes the same `is_vl` value it declares in
   * `model_config`, keeping payload and declared capability consistent.
   *
   * 日本語
   * 送信先モデルが画像入力を受け付けるか。既定は `true` で、既存の呼び出し側はこれまでどおり画像を
   * そのまま通す。リモートのリクエスト構築側は `model_config` で宣言するのと同じ `is_vl` の値を渡すので、
   * 実際の送信内容と宣言した能力が食い違わない。
   */
  supportsVision?: boolean;
  /** Images allowed in one request before older ones are trimmed. （1 リクエストで許可する画像の枚数。超えた分は古いものから削られる。） */
  maxRequestImages?: number;
}

// ---------------------------------------------------------------------------
// Message history sanitization — tool_use / tool_result pairing repair
// （メッセージ履歴の健全化 — tool_use / tool_result の対応関係の修復）
// ---------------------------------------------------------------------------

// 【補足】結果が欠けていたツール呼び出しに補う、合成のエラー結果テキスト（ストリーム途中切断などで発生）。
const SYNTHETIC_TOOL_RESULT_PLACEHOLDER =
  'Error: tool execution was interrupted (stream truncated)';

/**
 * 单次遍历修复标准工具调用及紧随其后的独立工具结果。
 * 跨轮复用的调用 ID 生成唯一后缀，同轮重复调用和孤立结果仅保留首个匹配。
 * 缺失结果补为中断错误消息，不修改用户正文或创建虚构用户轮次。
 *
 * 日本語
 * 標準形式のツール呼び出しと、その直後に続く個々のツール結果を、1 回の走査で修復する。
 * ターンをまたいで再利用された呼び出し ID には一意なサフィックスを付け、同一ターン内の重複呼び出しと
 * 孤立した結果は最初に一致したものだけを残す。欠けている結果は「中断」エラーメッセージで補い、
 * ユーザーの本文を変更したり架空のユーザーターンを作ったりはしない。
 *
 * 【補足】OpenAI 互換 API などは「assistant の tool_calls の各 ID に対し、直後に同じ ID の tool メッセージが
 * ちょうど 1 つずつある」ことを要求し、崩れていると 400 エラーになる。処理の流れ:
 * 1. assistant 以外の位置に現れた tool メッセージ（孤立結果）は警告して捨てる
 * 2. assistant の toolCalls を走査し、同一ターン内の重複 ID は捨て、過去ターンで使われた ID は
 *    `<id>_dup2` のように改名する（emittedIds: 元の ID → 送信用 ID）
 * 3. 直後に続く tool メッセージを読み、対応する呼び出しがある最初の 1 件だけ残す（ID も改名に合わせる）
 * 4. 結果が来なかった呼び出しには SYNTHETIC_TOOL_RESULT_PLACEHOLDER のエラー結果を先に挿入し、
 *    その後に実際の結果を並べる
 * 5. 最後に ID 改名の件数をまとめて 1 回だけ警告ログに出す
 */
export function ensureToolResultPairing(
  messages: readonly ModelStreamMessage[],
): ModelStreamMessage[] {
  const result: ModelStreamMessage[] = [];
  const allSeenToolUseIds = new Set<string>();
  const rewriteStates = new Map<string, ToolUseIdRewriteState>();

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role === 'tool') {
      runLogger.warn(
        `[RequestConverter] Orphan tool_result '${msg.toolCallId}' found; stripping it`,
      );
      continue;
    }
    if (msg.role !== 'assistant') {
      result.push(msg);
      continue;
    }

    // 只按本轮收到的 ID 配对；跨轮重写不会改变后续结果的查找键。
    // このターンで受け取った ID だけで対応付ける。ターンをまたぐ改名をしても、後続の結果を探すキー
    // （元の ID）は変わらない。
    const emittedIds = new Map<string, string>();
    const toolCalls: ModelStreamToolCall[] = [];
    for (const call of msg.toolCalls ?? []) {
      if (emittedIds.has(call.id)) {
        runLogger.warn(
          `[RequestConverter] Duplicate tool_use ID '${call.id}' within one assistant turn; stripping later occurrence`,
        );
        continue;
      }
      const id = allSeenToolUseIds.has(call.id)
        ? makeUniqueToolUseId(call.id, rewriteStates, allSeenToolUseIds)
        : call.id;
      emittedIds.set(call.id, id);
      allSeenToolUseIds.add(id);
      toolCalls.push(id === call.id ? call : { ...call, id });
    }
    result.push(msg.toolCalls ? { ...msg, toolCalls } : msg);

    const completed = new Set<string>();
    const toolResults: ModelStreamToolResultMessage[] = [];
    while (messages[i + 1]?.role === 'tool') {
      const next = messages[++i];
      if (next.role !== 'tool') break;
      const id = emittedIds.get(next.toolCallId);
      if (id === undefined || completed.has(next.toolCallId)) {
        runLogger.warn(
          `[RequestConverter] Orphan or duplicate tool_result '${next.toolCallId}' found; stripping it`,
        );
        continue;
      }
      completed.add(next.toolCallId);
      toolResults.push(
        id === next.toolCallId ? next : { ...next, toolCallId: id },
      );
    }
    // 缺失结果先补齐，保持缓存前缀和既有中断事实的顺序。
    // 欠けている結果を先に補う。キャッシュの先頭部分と、既存の「中断」という事実の順序を保つため。
    for (const [arrivedId, id] of emittedIds) {
      if (!completed.has(arrivedId)) {
        result.push({
          role: 'tool',
          toolCallId: id,
          content: [{ type: 'text', text: SYNTHETIC_TOOL_RESULT_PLACEHOLDER }],
          isError: true,
        });
      }
    }
    result.push(...toolResults);
  }
  logToolUseIdRewrites(rewriteStates);
  return result;
}

/** Per-base-id bookkeeping for {@link makeUniqueToolUseId}. （{@link makeUniqueToolUseId} が元 ID ごとに持つ管理情報。） */
interface ToolUseIdRewriteState {
  /** How many times this base id was rewritten; feeds the aggregated WARN. （この元 ID が改名された回数。まとめて出す WARN ログに使う。） */
  count: number;
  /**
   * Suffix to probe first on the next rewrite. Tracked separately from `count`
   * because a collision can advance it by more than 1.
   *
   * 日本語
   * 次の改名で最初に試すサフィックス番号。衝突があると 2 以上進むことがあるので、`count` とは別に管理する。
   */
  nextSuffix: number;
}

/**
 * Build an id that is not present in `usedIds` by suffixing the original id,
 * probing upwards from where this base id's last rewrite stopped.
 *
 * The result depends only on the history prefix already walked, so repeated
 * conversions of a growing history keep an identical prefix, preserving
 * provider prompt caching. Owning `rewriteStates` here — rather than returning
 * the next suffix for the caller to store — keeps the cursor advancing past
 * collision ranges instead of rescanning them on every rewrite.
 *
 * 日本語
 * 元の ID にサフィックスを付けて、`usedIds` に存在しない ID を作る。探索はこの元 ID の前回の改名で
 * 止まった位置から上に向かって行う。
 *
 * 結果はそれまでに走査した履歴の先頭部分だけで決まるので、伸びていく履歴を繰り返し変換しても先頭部分は
 * 同一のままになり、プロバイダーの prompt cache が保たれる。`rewriteStates` をこの関数自身が更新する
 * （次のサフィックスを返して呼び出し側に保存させるのではなく）ことで、カーソルが衝突範囲を越えて進み、
 * 改名のたびに同じ範囲を走査し直さずに済む。
 * 【補足】例: 'call_1' が 2 回目に現れたら 'call_1_dup2'、3 回目なら 'call_1_dup3'。
 */
function makeUniqueToolUseId(
  originalId: string,
  rewriteStates: Map<string, ToolUseIdRewriteState>,
  usedIds: Set<string>,
): string {
  const state = rewriteStates.get(originalId);
  let suffix = state?.nextSuffix ?? 2;
  let candidate = `${originalId}_dup${suffix}`;
  while (usedIds.has(candidate)) {
    candidate = `${originalId}_dup${++suffix}`;
  }

  if (state) {
    state.count++;
    state.nextSuffix = suffix + 1;
  } else {
    rewriteStates.set(originalId, { count: 1, nextSuffix: suffix + 1 });
  }
  return candidate;
}

/**
 * Emit a single aggregated WARN per conversion instead of one line per rewritten
 * block: a long session with reused upstream ids otherwise floods the run log
 * with thousands of identical warnings.
 *
 * 日本語
 * 改名したブロックごとに 1 行ずつではなく、変換 1 回につき集計した WARN を 1 行だけ出す。
 * そうしないと、上流が ID を使い回す長いセッションでは、同じ警告が何千行も実行ログにあふれる。
 * 【補足】内訳は最大 5 件まで表示し、それ以上は '…' で省略する。
 */
function logToolUseIdRewrites(
  rewriteStates: Map<string, ToolUseIdRewriteState>,
): void {
  if (rewriteStates.size === 0) return;

  const MAX_BREAKDOWN = 5;
  let total = 0;
  const breakdown: string[] = [];
  for (const [id, { count }] of rewriteStates) {
    total += count;
    if (breakdown.length < MAX_BREAKDOWN) breakdown.push(`${id} x${count}`);
  }
  const elided = rewriteStates.size > MAX_BREAKDOWN ? ', …' : '';

  runLogger.warn(
    `[RequestConverter] Rewrote ${total} tool_use id(s) reused across turns to keep tool history intact ` +
      `(${breakdown.join(', ')}${elided}); ` +
      `upstream should return globally unique tool_call ids`,
  );
}

// ---------------------------------------------------------------------------
// Content block conversion
// （コンテンツブロックの変換）
// ---------------------------------------------------------------------------

function textBlock(text: string): ModelStreamTextBlock {
  return { type: 'text', text };
}

// 【補足】画像の形式がプロバイダー非対応なら、その MIME タイプを返す（対応していれば null）。
// 1. base64 埋め込みなら mediaType をそのまま判定
// 2. URL が data URI（'data:image/xxx;base64,...'）なら、その MIME タイプを判定
// 3. 通常の URL なら、パスが '.svg' で終わるかで SVG（非対応）を判定。URL として解析できなければ
//    クエリ（?）とフラグメント（#）を除いた文字列で判定する
function unsupportedImageSourceMediaType(
  source: ModelImageBlock['source'],
): string | null {
  if (source.type === 'base64') {
    return isSupportedImageMediaType(source.mediaType)
      ? null
      : source.mediaType;
  }

  const dataMediaType = /^data:([^;,]+)/i.exec(source.url)?.[1];
  if (
    dataMediaType?.toLowerCase().startsWith('image/') &&
    !isSupportedImageMediaType(dataMediaType)
  ) {
    return dataMediaType;
  }

  try {
    return new URL(source.url).pathname.toLowerCase().endsWith('.svg')
      ? 'image/svg+xml'
      : null;
  } catch {
    return source.url.toLowerCase().split(/[?#]/, 1)[0].endsWith('.svg')
      ? 'image/svg+xml'
      : null;
  }
}

const MISSING_IMAGE_PAYLOAD_PLACEHOLDER =
  '[Image omitted: image data is missing from the transcript.]';

/** 历史 base64 图片块可能只留下 path 而缺少 data，不能送达上游。 （履歴中の base64 画像ブロックは path だけ残って data が欠けていることがあり、そのままでは上流に送れない。） */
function hasUsableImageSource(source: ModelImageBlock['source']): boolean {
  if (source.type !== 'base64') return true;
  return (
    typeof source.mediaType === 'string' &&
    source.mediaType.length > 0 &&
    typeof source.data === 'string' &&
    source.data.length > 0
  );
}

/** 图片不受支持时保留文本说明及原缓存标记；支持的图片保留标准源结构。 （画像が送れない場合は説明テキストに置き換え、元のキャッシュ指定（cacheControl）は残す。送れる画像は標準のソース構造のまま残す。） */
// 【補足】判定順: データ欠損 → 「画像データなし」の文言、非対応形式 → 形式名入りの文言、
// モデルが画像非対応 → NON_VISION_IMAGE_PLACEHOLDER。送れる base64 画像は MIME タイプを正規化する
// （小文字化、'png' → 'image/png' の補完、'image/jpg' → 'image/jpeg' の統一）。
function convertImageBlock(
  block: ModelImageBlock,
  supportsVision: boolean,
): ModelInputContentBlock {
  if (!hasUsableImageSource(block.source)) {
    return {
      type: 'text',
      text: MISSING_IMAGE_PAYLOAD_PLACEHOLDER,
      ...(block.cacheControl ? { cacheControl: block.cacheControl } : {}),
    };
  }
  const unsupportedMediaType = unsupportedImageSourceMediaType(block.source);
  if (unsupportedMediaType || !supportsVision) {
    return {
      type: 'text',
      text: unsupportedMediaType
        ? unsupportedImagePlaceholder(unsupportedMediaType)
        : NON_VISION_IMAGE_PLACEHOLDER,
      ...(block.cacheControl ? { cacheControl: block.cacheControl } : {}),
    };
  }
  return block.source.type === 'base64'
    ? {
        ...block,
        source: {
          ...block.source,
          mediaType: normalizeImageMediaType(block.source.mediaType),
        },
      }
    : block;
}

/** 附件正文进入 user 消息前统一为内容块；工具结果单独保留来源形态。 （添付の本文は user メッセージに入れる前に内容ブロックの配列へ統一する。ツール結果は別途、元の形のまま保持する。） */
function projectInputContent(
  content: ModelStreamToolResultContent,
): ModelInputContentBlock[] {
  if (typeof content === 'string') return content ? [textBlock(content)] : [];
  return [...content];
}

// ---------------------------------------------------------------------------
// User message conversion
// （ユーザーメッセージの変換）
// ---------------------------------------------------------------------------

/**
 * Convert an Anthropic user message to provider messages.
 *
 * A single Anthropic user message containing both tool_result and text/image
 * blocks is split into multiple messages:
 *   tool results → role:tool messages (emitted first)
 *   text/images  → role:user message  (emitted second)
 *
 * This preserves the OpenAI ordering: assistant(tool_calls) → tool(results) → user(text).
 *
 * 日本語
 * Anthropic 形式の user メッセージを、プロバイダー向けメッセージに変換する。
 *
 * tool_result とテキスト/画像ブロックの両方を含む 1 つの Anthropic の user メッセージは、複数に分割される:
 *   ツール結果      → role:tool メッセージ（先に出力）
 *   テキスト/画像   → role:user メッセージ（後に出力）
 *
 * これにより OpenAI の順序 assistant(tool_calls) → tool(結果) → user(テキスト) が保たれる。
 * 【補足】Anthropic 形式ではツール結果も user メッセージの中のブロックだが、OpenAI 形式では独立した
 * role:'tool' メッセージになる、という形式差を吸収している。
 */
function convertUserMessage(
  content: string | readonly RuntimeContentBlockParam[],
): ModelStreamMessage[] {
  if (typeof content === 'string') {
    return content ? [{ role: 'user', content: [textBlock(content)] }] : [];
  }
  const tools: ModelStreamToolResultMessage[] = [];
  const blocks: ModelInputContentBlock[] = [];
  for (const block of content) {
    if (block.type === 'tool_result') {
      tools.push({
        role: 'tool',
        toolCallId: block.tool_use_id,
        content:
          typeof block.content === 'string'
            ? block.content
            : block.content.map(transcriptInputToModelBlock),
        ...(block.is_error ? { isError: true } : {}),
      });
    } else {
      blocks.push(transcriptInputToModelBlock(block));
    }
  }
  return [
    ...tools,
    ...(blocks.length ? [{ role: 'user' as const, content: blocks }] : []),
  ];
}

// ---------------------------------------------------------------------------
// Assistant message conversion
// （アシスタントメッセージの変換）
// ---------------------------------------------------------------------------

/**
 * Convert an Anthropic assistant message to a provider assistant message.
 *
 * Text, thinking and redacted_thinking blocks keep their original order; each
 * tool_use becomes a tool call carried separately on `toolCalls`.
 *
 * 日本語
 * Anthropic 形式の assistant メッセージを、プロバイダー向けの assistant メッセージに変換する。
 *
 * text・thinking・redacted_thinking ブロックは元の順序を保ち、各 tool_use は `toolCalls` に別途載せる
 * ツール呼び出しになる。
 *
 * 【補足】differentProvider = その応答を生成したプロバイダーと今回の送信先が異なるか。
 * 思考（thinking）ブロックの署名（signature）はプロバイダー固有で、別のプロバイダーに送ると検証エラーになるため:
 * - 同じプロバイダー: thinking をそのまま（署名・推論アイテム付き）送る
 * - 別プロバイダー  : thinking は普通のテキストに変換、redacted_thinking（暗号化された思考）は捨てる
 */
function convertAssistantMessage(
  msg: Extract<Message, { type: 'assistant' }>,
  differentProvider: boolean,
): ModelStreamAssistantMessage {
  const content: Array<
    ModelStreamTextBlock | ModelThinkingBlock | ModelRedactedThinkingBlock
  > = [];
  const toolCalls: ModelStreamToolCall[] = [];
  for (const block of msg.message.content) {
    switch (block.type) {
      case 'text':
        if (block.text) content.push(textBlock(block.text));
        break;
      case 'thinking':
        if (differentProvider) {
          if (block.thinking) content.push(textBlock(block.thinking));
        } else {
          content.push({
            type: 'thinking',
            thinking: block.thinking,
            ...(block.signature ? { signature: block.signature } : {}),
            ...(block.reasoning_item
              ? { reasoning: structuredClone(block.reasoning_item) }
              : {}),
          });
        }
        break;
      case 'redacted_thinking':
        if (!differentProvider && block.data)
          content.push({
            type: 'redacted_thinking',
            data: block.data,
            ...(block.reasoning_item
              ? { reasoning: structuredClone(block.reasoning_item) }
              : {}),
          });
        break;
      case 'tool_use':
        // 【補足】ツール名はプロバイダーが許す文字に整え、引数は再送可能な JSON 文字列にする
        // （replayableToolArguments 参照）。Gemini の thought signature（思考の署名。プロバイダー固有の不透明データ）があれば呼び出しと一緒に送り返す。
        toolCalls.push({
          id: block.id,
          name: sanitizeToolName(block.name),
          arguments: replayableToolArguments(
            block.inputJson,
            block.input,
            block.name,
          ),
          ...(block.thoughtSignature !== undefined
            ? { thoughtSignature: block.thoughtSignature }
            : {}),
        });
        break;
      default:
        break;
    }
  }
  return {
    role: 'assistant',
    content,
    ...(toolCalls.length ? { toolCalls } : {}),
  };
}

// ---------------------------------------------------------------------------
// normalizeMessagesForAPI — unified Message[] → MessageParam[] pipeline
// （normalizeMessagesForAPI — Message[] → MessageParam[] の統一パイプライン）
// ---------------------------------------------------------------------------

/** Placeholder for non-trailing assistant messages with empty content. （末尾以外にある、内容が空の assistant メッセージに入れるプレースホルダー。） */
const NO_CONTENT_MESSAGE = '[No message content]';

export interface NormalizeMessagesForAPIOptions {
  /** Effective model key that will receive the projected history. （変換後の履歴を受け取る、実際に使うモデルのキー。） */
  // 【補足】このファイル内では targetModel は参照されていない（呼び出し側の情報として受け取るのみ）。
  targetModel?: string;
  /** 仅端侧直连设置；用于隔离不同 provider 的 reasoning。 （クライアントから直接接続するカスタムプロバイダーのときだけ設定する。プロバイダーごとの reasoning（思考）を分離するために使う。） */
  targetCustomProviderId?: string;
}

/**
 * Transforms runtime `Message[]` into API-ready `MessageParam[]`.
 *
 * This is the single entry point for all Message → API conversions. It runs a
 * unified pipeline:
 *
 *   Step 0  — Raw history preparation:
 *             · move attachments back to the previous assistant/tool_result boundary
 *             · build precise strip targets from prior API media errors
 *   Step 1  — Filter + convert runtime Message types:
 *             · user/assistant pass through (isVirtual skipped)
 *             · system → dropped (local_command now stored as user type)
 *             · attachment → expanded via normalizeAttachmentForAPI()
 *             · progress / tool_use_summary / tombstone → dropped
 *   Step 2  — Merge adjacent same-role fragments
 *   Step 3  — Sanitize thinking blocks:
 *             · remove orphaned thinking-only assistant messages
 *             · strip trailing thinking from last assistant
 *   Step 4  — Remove whitespace-only assistant messages
 *   Step 5  — Ensure non-empty content on non-trailing assistant messages
 *   Step 6  — Fold internal <system-reminder> siblings into tool_result content
 *   Step 7  — Strip internal metadata (_assistantMessageId tracking field)
 *   Step 8  — Replace unsupported image blocks with text placeholders
 *   Step 9  — Validate images are within API size limits
 *   Step 10 — Sanitize error tool_results (strip non-text from is_error blocks)
 *
 * Does not mutate the input array.
 *
 * 日本語
 * 実行時の `Message[]` を、API にそのまま送れる `MessageParam[]` に変換する。
 *
 * Message → API の変換はすべてこの 1 か所を入口とし、次の統一パイプラインを実行する:
 *
 *   Step 0  — 生の履歴の準備:
 *             · 添付を直前の assistant / tool_result の境界へ移動する
 *             · 過去の API メディアエラーから、メディアを除去すべき対象を正確に特定する
 *   Step 1  — 実行時 Message 種別の絞り込みと変換:
 *             · user / assistant はそのまま通す（isVirtual は除外）
 *             · system → 捨てる（local_command は現在 user 種別で保存される）
 *             · attachment → normalizeAttachmentForAPI() で展開
 *             · progress / tool_use_summary / tombstone → 捨てる
 *   Step 2  — 隣接する同じ role の断片を結合
 *   Step 3  — thinking ブロックの健全化:
 *             · thinking だけの孤立した assistant メッセージを除去
 *             · 最後の assistant の末尾にある thinking を除去
 *   Step 4  — 空白だけの assistant メッセージを除去
 *   Step 5  — 末尾以外の assistant メッセージの内容が空にならないようにする
 *   Step 6  — 内部の <system-reminder> 兄弟ブロックを tool_result の内容に畳み込む
 *   Step 7  — 内部メタデータ（_assistantMessageId 追跡用フィールド）を除去
 *   Step 8  — 非対応の画像ブロックをテキストのプレースホルダーに置換
 *   Step 9  — 画像が API のサイズ上限内か検証
 *   Step 10 — エラーの tool_result を健全化（is_error のブロックからテキスト以外を除去）
 *
 * 入力配列は変更しない。
 *
 * 【補足】現在の実装上の対応（Step 番号は歴史的な名残で、関数単位とは 1 対 1 ではない）:
 * 0. 圧縮済みセッション（compact summary あり）なら、領域ごとに分けて再帰的に正規化してから結合
 * 1. projectRefusalContext() で拒否応答を整理 → reorderRawAttachmentsForAPI() で添付を移動
 * 2. buildRawStripTargets() で API エラーの原因となったメディアの除去対象を特定
 * 3. 仮想メッセージ・API エラーマーカーを除外し、mergeAssistantFragments() で同一 ID の assistant を結合
 * 4. filterAndConvert(): 種別ごとの変換、thinking の整理、空 assistant の補完（Step 1・3〜5 相当）
 * 5. mergeUserMessages(): 連続する user / tool を整理し <system-reminder> を tool 結果へ畳み込む（Step 2・6）
 * 6. sanitizeImages(): 非対応画像の置換（Step 8。ここでは vision=true 扱いで形式チェックのみ）
 * 7. validateImagesForAPI(): サイズ上限超過なら例外（Step 9）
 * 8. sanitizeErrorToolResults(): エラー結果からテキスト以外を除去（Step 10）
 * この後、送信直前に convertMessages()（../../core/model-request-execution.ts から呼ばれる）が
 * ツール対応の修復・vision 判定・画像枚数制限・キャッシュ区切りを行う。
 *
 * @param messages - Runtime Message[] (the full conversation history)（実行時の Message 配列。会話履歴全体）
 * @param options - Target-aware projection options（送信先に応じた変換オプション）
 * @returns Clean alternating user/assistant MessageParam[] ready for API dispatch（API 送信可能な、user/assistant が整った配列）
 */
export function normalizeMessagesForAPI(
  messages: readonly Message[],
  options: NormalizeMessagesForAPIOptions = {},
): ModelStreamMessage[] {
  // A compacted session prefix is a separate user-context region. Normalize
  // each region before merging users so the ordinary attachment/tool folding
  // rules cannot move announcements into a retained historical tool result.
  // 圧縮（compact）済みセッションの先頭部分は、独立したユーザー文脈の領域である。user の結合を行う前に
  // 領域ごとに正規化することで、通常の添付移動 / tool 畳み込みの規則が、告知文を保持された過去の
  // ツール結果の中へ移してしまわないようにする。
  // 【補足】領域の分け方:
  // - prefix  : 圧縮プレフィックス（要約以外）
  // - recovery: 圧縮後に復元したファイル内容の添付（post_compact_restored_files）
  // - body    : それ以外。要約メッセージの位置 at で前後に分ける
  // 送信順は [要約より前の body + prefix] → [recovery] → [要約以降の body]。各領域は
  // isCompactionPrefix を外して再帰呼び出しし（再びこの分岐に入らないように）、最後に user を結合する。
  const compactSummary = messages.find(
    (m) => m.isCompactSummary && m.isCompactionPrefix,
  );
  if (compactSummary) {
    const prefix = messages.filter(
      (m) => m.isCompactionPrefix && !m.isCompactSummary,
    );
    const recovery = messages.filter(
      (m) =>
        m.type === 'attachment' &&
        m.attachment.type === 'post_compact_restored_files',
    );
    const body = messages.filter(
      (m) => !prefix.includes(m) && !recovery.includes(m),
    );
    const at = body.indexOf(compactSummary);
    const unmark = (m: Message): Message => ({
      ...m,
      isCompactionPrefix: undefined,
    });
    return mergeUserMessages([
      ...normalizeMessagesForAPI(
        [...body.slice(0, at), ...prefix].map(unmark),
        options,
      ),
      ...normalizeMessagesForAPI(recovery.map(unmark), options),
      ...normalizeMessagesForAPI(body.slice(at).map(unmark), options),
    ]);
  }
  const reordered = reorderRawAttachmentsForAPI(
    projectRefusalContext(messages),
  );
  const stripTargets = buildRawStripTargets(reordered);
  const prepared = mergeAssistantFragments(
    reordered.filter(
      (msg) =>
        !msg.isVirtual &&
        !isRawApiErrorMarkerMessage(msg) &&
        (msg.type === 'user' ||
          msg.type === 'assistant' ||
          msg.type === 'attachment'),
    ),
  );
  const projected = filterAndConvert(
    prepared,
    stripTargets,
    options.targetCustomProviderId,
  );
  const normalized = mergeUserMessages(projected);
  const sanitized = sanitizeImages(normalized, true);
  validateImagesForAPI(sanitized);
  return sanitizeErrorToolResults(sanitized);
}

// ---------------------------------------------------------------------------
// Step 1: Filter + convert runtime Message types
// （Step 1: 実行時 Message 種別の絞り込みと変換）
// ---------------------------------------------------------------------------

/**
 * Runtime-only fields on tool_use inputs that must be stripped before
 * sending back to the API. These are injected by the UI/harness (e.g.,
 * Edit and WriteFile tools' "user modified" flow) but are not part of the
 * tool's API schema.
 *
 * 日本語
 * tool_use の入力に含まれる実行時専用のフィールドで、API へ送り返す前に除去しなければならないもの。
 * UI / ハーネスが注入する（例: Edit や WriteFile ツールの「ユーザーが内容を修正した」フロー）が、
 * ツールの API スキーマには含まれない。
 */
const SYNTHETIC_TOOL_INPUT_FIELDS = new Set([
  'modified_by_user',
  'ai_proposed_content',
]);

/** Pre-computed per-tool strip sets (avoids allocation per tool_use block). （ツールごとの除去対象を事前に計算した集合。tool_use ブロックごとにオブジェクトを作らずに済む。） */
// 【補足】ExitPlanMode ツールは、計画本文や承認結果などの実行時情報が入力に追記されるため、
// 共通の除去対象に加えてそれらも取り除く。
const EXIT_PLAN_MODE_KEYS_TO_STRIP = new Set<string>([
  ...SYNTHETIC_TOOL_INPUT_FIELDS,
  'plan',
  'planFilePath',
  'plan_filename',
  'approved',
  'permissionMode',
  'feedback',
  'planWasEdited',
]);

/**
 * Strip runtime-only synthetic fields from a tool_use input object and
 * normalize legacy/session-only keys that are not part of the current public
 * tool schema.
 *
 * Returns the original object when no stripping is needed (fast path).
 *
 * 日本語
 * tool_use の入力オブジェクトから実行時専用の合成フィールドを取り除き、現在の公開ツールスキーマに無い
 * 旧形式 / セッション専用のキーも正規化する。
 *
 * 除去が不要なら元のオブジェクトをそのまま返す（高速パス）。
 */
function normalizeToolInputForAPI(
  toolName: string | undefined,
  input: Record<string, unknown>,
): Record<string, unknown> {
  const keysToStrip =
    toolName === EXIT_PLAN_MODE_TOOL_NAME
      ? EXIT_PLAN_MODE_KEYS_TO_STRIP
      : SYNTHETIC_TOOL_INPUT_FIELDS;

  if (!Object.keys(input).some((k) => keysToStrip.has(k))) {
    return input;
  }
  return Object.fromEntries(
    Object.entries(input).filter(([k]) => !keysToStrip.has(k)),
  );
}

/** Replay only valid object JSON; retain malformed-input evidence without replaying broken bytes. （有効なオブジェクト JSON だけをそのまま再送する。壊れた入力は、壊れたバイト列を再送せずに「壊れていた」痕跡だけ残す。） */
// 【補足】モデルが生成した元の引数文字列（inputJson）が、解析済み（hasUnparsedToolInput でない）かつ
// JSON オブジェクトとして正しければ、そのまま使う（元の文字列を使うと prompt cache が一致しやすい）。
// そうでなければ、解析済みの input から実行時専用フィールドを除いて JSON.stringify し直す。
function replayableToolArguments(
  inputJson: string | undefined,
  input: Record<string, unknown> | undefined,
  toolName: string | undefined,
): string {
  if (
    inputJson !== undefined &&
    inputJson !== '' &&
    !hasUnparsedToolInput(input ?? {})
  ) {
    try {
      if (isRecord(JSON.parse(inputJson))) return inputJson;
    } catch {
      // Incomplete historical arguments must not poison every future request.
      // 履歴中の不完全な引数が、以降のすべてのリクエストを壊してはならない。
    }
  }
  return JSON.stringify(normalizeToolInputForAPI(toolName, input ?? {}));
}

/**
 * Filters runtime Message[] to API-relevant types and converts each to
 * InternalMessageParam format.
 *
 * 日本語
 * 実行時の Message[] を API に関係する種別に絞り込み、それぞれを InternalMessageParam 形式に変換する。
 *
 * 【補足】種別ごとの処理:
 * - user: 文字列なら text ブロックに揃え、除去対象のメディアを取り除いてから convertUserMessage()
 * - assistant:
 *   1. 送信先がカスタムプロバイダーで、生成元が別プロバイダーなら differentProvider=true
 *   2. 変換後、ツール呼び出しが無く「空白テキストだけ」または「thinking だけ（同じ message.id の別断片にも
 *      見える内容が無い）」なら捨てる
 *   3. 履歴の最後のメッセージなら、末尾の thinking を削る
 *   4. 内容もツール呼び出しも空で、最後でもなければ NO_CONTENT_MESSAGE を入れる
 *      （空の assistant を送ると API エラーになるため。最後だけは空を許す）
 * - attachment: restoreAttachment() で復元し normalizeAttachmentForAPI() で user メッセージに展開
 * - それ以外（system / progress 等）: 捨てる
 * 【注意: 実装との差異】戻り値は InternalMessageParam ではなく ModelStreamMessage[]。
 */
function filterAndConvert(
  messages: readonly Message[],
  stripTargets: ReadonlyMap<string, Set<string>>,
  targetCustomProviderId?: string,
): ModelStreamMessage[] {
  const result: ModelStreamMessage[] = [];
  const assistantIdsWithVisibleContent = new Set(
    messages.flatMap((message) =>
      message.type === 'assistant' &&
      message.message.content.some(
        (block) =>
          block.type === 'tool_use' ||
          (block.type === 'text' && block.text.trim()),
      )
        ? [message.message.id]
        : [],
    ),
  );
  for (const [index, msg] of messages.entries()) {
    switch (msg.type) {
      case 'user': {
        const content = maybeStripRawTargetContent(
          msg,
          normalizeUserContent(msg.message.content),
          stripTargets,
        );
        if (content) result.push(...convertUserMessage(content));
        break;
      }
      case 'assistant': {
        const differentProvider =
          targetCustomProviderId !== undefined &&
          (msg.modelSource !== 'custom' ||
            msg.customProviderId !== targetCustomProviderId);
        let projected = convertAssistantMessage(msg, differentProvider);
        if (typeof projected.content !== 'string' && projected.content.length) {
          const blocks = projected.content;
          // 先隔离 provider 元数据，切换后仍可见的 reasoning 文本不能作为思考孤片删除。
          // 先にプロバイダーのメタデータを分離しておく。プロバイダー切り替え後もテキストとして見える
          // reasoning は、思考だけの断片として削除してはならない。
          if (
            !projected.toolCalls?.length &&
            (blocks.every(
              (block) => block.type === 'text' && !block.text.trim(),
            ) ||
              (blocks.every(
                (block) =>
                  block.type === 'thinking' ||
                  block.type === 'redacted_thinking',
              ) &&
                !assistantIdsWithVisibleContent.has(msg.message.id)))
          )
            break;
          if (index === messages.length - 1) {
            let end = blocks.length;
            while (
              end > 0 &&
              (blocks[end - 1].type === 'thinking' ||
                blocks[end - 1].type === 'redacted_thinking')
            )
              end--;
            if (end !== blocks.length)
              projected = { ...projected, content: blocks.slice(0, end) };
          }
        }
        result.push(
          !projected.content.length &&
            !projected.toolCalls?.length &&
            index !== messages.length - 1
            ? { ...projected, content: [textBlock(NO_CONTENT_MESSAGE)] }
            : projected,
        );
        break;
      }
      case 'attachment': {
        const attachment = restoreAttachment(msg.attachment);
        for (const expanded of attachment
          ? normalizeAttachmentForAPI(attachment)
          : []) {
          const content = maybeStripRawTargetContent(
            msg,
            projectInputContent(expanded.content),
            stripTargets,
          );
          if (content) result.push({ role: 'user', content });
        }
        break;
      }
      default:
        break;
    }
  }
  return result;
}

/**
 * Normalizes user message content to `ContentBlockParam[]`.
 * （user メッセージの内容を `ContentBlockParam[]` に正規化する。文字列なら text ブロック 1 つにする。）
 */
function normalizeUserContent(
  content: string | RuntimeContentBlockParam[],
): RuntimeContentBlockParam[] {
  if (!content) return [];
  if (typeof content === 'string') {
    return [{ type: 'text', text: content }];
  }
  return content;
}

// 【補足】このメッセージ（uuid）が除去対象なら、指定種別（例: 'image'）のブロックを取り除く。
// 全ブロックが消えた場合は undefined を返し、呼び出し側はメッセージ自体を出力しない。
function maybeStripRawTargetContent<T extends { type: string }>(
  msg: Message,
  content: readonly T[],
  stripTargets: ReadonlyMap<string, Set<string>>,
): readonly T[] | undefined {
  const typesToStrip = stripTargets.get(msg.uuid);
  if (!typesToStrip) return content;

  const filtered = content.filter(
    (block: { type: string }) => !typesToStrip.has(block.type),
  );

  return filtered.length > 0 ? filtered : undefined;
}

// ---------------------------------------------------------------------------
// Step 2: Merge adjacent same-role messages
// （Step 2: 隣接する同じ role のメッセージを結合）
// ---------------------------------------------------------------------------

/**
 * Returns true if a content array contains at least one tool_result block.
 * Shared predicate used by merge and pairing-repair passes.
 *
 * 日本語
 * 内容配列に tool_result ブロックが 1 つ以上あれば true を返す。結合処理と対応修復処理で共有する判定関数。
 *
 * 【注意: 実装との差異】このコメントは削除済みの別関数の説明が残ったもので、直下の
 * mergeAssistantFragments() の説明ではない。実際の処理: 同じ message.id を持つ assistant メッセージの
 * 断片（ストリーミングで分割保存されたもの）を 1 つに結合する。後ろから遡って探し、間にある
 * tool_result を含む user メッセージと、ID の異なる assistant は飛ばす。それ以外の user に当たったら打ち切る。
 */
function mergeAssistantFragments(messages: readonly Message[]): Message[] {
  const result: Message[] = [];
  for (const msg of messages) {
    if (msg.type !== 'assistant') {
      result.push(msg);
      continue;
    }
    let merged = false;
    for (let index = result.length - 1; index >= 0; index--) {
      const prior = result[index];
      if (prior.type === 'assistant') {
        if (prior.message.id === msg.message.id) {
          result[index] = {
            ...prior,
            message: {
              ...prior.message,
              content: [...prior.message.content, ...msg.message.content],
            },
          };
          merged = true;
          break;
        }
        continue;
      }
      if (
        prior.type === 'user' &&
        Array.isArray(prior.message.content) &&
        prior.message.content.some((block) => block.type === 'tool_result')
      )
        continue;
      break;
    }
    if (!merged) result.push(msg);
  }
  return result;
}

/**
 * Merge two user content block arrays: join at the text seam and hoist
 * tool_results to the front. Shared by both InternalMessageParam and
 * plain MessageParam merge passes.
 *
 * 日本語
 * 2 つの user 内容ブロック配列を結合する: テキストの継ぎ目をつなぎ、tool_result を先頭へ移動する。
 * InternalMessageParam と通常の MessageParam の両方の結合処理で共有する。
 * 【注意: 実装との差異】このコメントに対応する関数は存在しない（削除済み関数の説明が残っている）。
 */

/**
 * Merges consecutive user messages and assistant fragments.
 *
 * User merge: adjacent user messages are merged with joinTextAtSeam + hoistToolResults.
 *
 * Assistant merge: walks backward from the tail of `result`, skipping
 * tool_result user messages and different-ID assistants, to find an
 * assistant with the same `_assistantMessageId`. This supports concurrent
 * agent (teammates) scenarios where streaming content blocks from multiple
 * API responses with different message IDs can be interleaved with
 * tool_result user messages.
 *
 * 日本語
 * 連続する user メッセージと assistant の断片を結合する。
 *
 * user の結合: 隣接する user メッセージは joinTextAtSeam + hoistToolResults で結合する。
 *
 * assistant の結合: `result` の末尾から後ろ向きにたどり、tool_result の user メッセージと ID の異なる
 * assistant を飛ばして、同じ `_assistantMessageId` を持つ assistant を探す。これは並行エージェント
 * （チームメイト）の状況に対応するためで、異なる message ID を持つ複数の API 応答のストリーミング
 * ブロックが、tool_result の user メッセージと交互に並ぶことがある。
 *
 * 【注意: 実装との差異】現在の mergeUserMessages() は assistant を結合しない（assistant の結合は
 * mergeAssistantFragments() が Message 段階で行う）。また hoistToolResults という関数も存在しない。
 * 実際の処理:
 * 1. assistant が来るまでの間、role:'tool' は tools に、role:'user' の内容は joinTextAtSeam で content に溜める
 * 2. assistant が来たら（または最後に）flush: tools があれば、content 中の '<system-reminder>' で始まる
 *    テキストを最後の tool 結果に畳み込む（smooshIntoToolResult）
 * 3. tools を先に、残った content を 1 つの user メッセージとして後に出力する
 * つまり「ツール結果 → ユーザー発言」の順に並べ替え、連続する user を 1 つにまとめる。
 */
function mergeUserMessages(
  messages: readonly ModelStreamMessage[],
): ModelStreamMessage[] {
  const result: ModelStreamMessage[] = [];
  let tools: ModelStreamToolResultMessage[] = [];
  let content: ModelInputContentBlock[] = [];
  const flush = () => {
    const reminders = tools.length
      ? content.filter(
          (block) =>
            block.type === 'text' && block.text.startsWith('<system-reminder>'),
        )
      : [];
    if (reminders.length) {
      const texts = reminders.flatMap((block) =>
        block.type === 'text' ? [block.text.trim()] : [],
      );
      tools[tools.length - 1] = smooshIntoToolResult(
        tools[tools.length - 1],
        texts,
      );
      const removed = new Set(reminders);
      content = content.filter((block) => !removed.has(block));
    }
    result.push(...tools);
    if (content.length) result.push({ role: 'user', content });
    tools = [];
    content = [];
  };
  for (const message of messages) {
    if (message.role === 'tool') {
      tools.push(message);
    } else if (message.role === 'user') {
      const blocks =
        typeof message.content === 'string'
          ? [textBlock(message.content)]
          : message.content;
      content = joinTextAtSeam(content, blocks);
    } else {
      flush();
      result.push(message);
    }
  }
  flush();
  return result;
}

/**
 * Concatenate two content block arrays, appending `\n` to a's last text block
 * when the seam is text-text. The API concatenates adjacent text blocks in a
 * user message without a separator, so two queued prompts `"2 + 2"` +
 * `"3 + 3"` would otherwise reach the model as `"2 + 23 + 3"`.
 *
 * Blocks stay separate; the `\n` is appended to `a`'s last text block so
 * that content classifiers keying on `b`'s prefix (e.g.
 * `startsWith('<system-reminder>')`) are unaffected.
 *
 * 日本語
 * 2 つの内容ブロック配列を連結する。継ぎ目がテキスト同士なら、a の最後のテキストブロックに `\n` を付け足す。
 * API は user メッセージ内の隣接テキストブロックを区切りなしで連結するので、キューに溜まった 2 つの
 * プロンプト `"2 + 2"` と `"3 + 3"` がモデルには `"2 + 23 + 3"` と届いてしまうため。
 *
 * ブロック自体は分けたままにし、`\n` は `a` 側の最後のテキストブロックに付ける。こうすると `b` の先頭で
 * 判定する内容分類（例: `startsWith('<system-reminder>')`）に影響しない。
 */
function joinTextAtSeam(
  a: readonly ModelInputContentBlock[],
  b: readonly ModelInputContentBlock[],
): ModelInputContentBlock[] {
  const lastA = a.at(-1);
  const firstB = b[0];
  if (lastA?.type === 'text' && firstB?.type === 'text') {
    return [...a.slice(0, -1), { ...lastA, text: lastA.text + '\n' }, ...b];
  }
  return [...a, ...b];
}

/**
 * Hoists tool_result blocks to the front of a content array.
 * （内容配列の中の tool_result ブロックを先頭へ移動する。）
 * 【注意: 実装との差異】対応する関数は存在しない（削除済み関数の説明が残っている）。
 */

/**
 * Fold internal `<system-reminder>` text siblings into the last tool_result in
 * the same user turn. When left as a sibling, convertMessages() would split the
 * tool_result to role:tool and the reminder to role:user, teaching the provider
 * an artificial user turn after tool output.
 *
 * 日本語
 * 同じ user ターン内にある内部用の `<system-reminder>` テキスト（兄弟ブロック）を、最後の tool_result に
 * 畳み込む。兄弟のまま残すと、tool_result は role:tool に、リマインダーは role:user に分割され、ツール出力の
 * 後に人工的なユーザーターンがあるかのようにプロバイダー（モデル）に学習させてしまう。
 *
 * 【補足】tool 結果の content が文字列ならリマインダーを '\n\n' で連結した文字列に、配列なら
 * テキストブロックを末尾に追加し、隣り合うテキストは '\n\n' で 1 つにまとめる（空テキストは捨てる）。
 */

function smooshIntoToolResult(
  toolResult: ModelStreamToolResultMessage,
  texts: readonly string[],
): ModelStreamToolResultMessage {
  const existing = toolResult.content;
  if (typeof existing === 'string') {
    return {
      ...toolResult,
      content: [existing.trim(), ...texts].filter(Boolean).join('\n\n'),
    };
  }
  const content: ModelInputContentBlock[] = [];
  for (const block of [...existing, ...texts.map(textBlock)]) {
    if (block.type !== 'text') {
      content.push(block);
      continue;
    }
    const text = block.text.trim();
    if (!text) continue;
    const previous = content.at(-1);
    if (previous?.type === 'text') {
      content[content.length - 1] = {
        ...previous,
        text: `${previous.text}\n\n${text}`,
      };
    } else {
      content.push({ ...block, text });
    }
  }
  return { ...toolResult, content };
}

// ---------------------------------------------------------------------------
// Step 3: Sanitize thinking blocks
// （Step 3: thinking ブロックの健全化）
// ---------------------------------------------------------------------------

/**
 * Sanitizes thinking blocks in two passes:
 * 1. Remove thinking-only assistants only when no same message.id assistant
 *    carries non-thinking content.
 * 2. Strip trailing thinking blocks from the last assistant message.
 *
 * 日本語
 * thinking ブロックを 2 段階で健全化する:
 * 1. 同じ message.id の assistant に thinking 以外の内容が無い場合に限り、thinking だけの assistant を除去する。
 * 2. 最後の assistant メッセージの末尾にある thinking ブロックを除去する。
 * 【補足】独立した関数はもう無く、この処理は filterAndConvert() の assistant 分岐に組み込まれている。
 */

// ---------------------------------------------------------------------------
// Strip internal metadata
// （内部メタデータの除去。現在は独立した処理なし）
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Step 9: Sanitize error tool_results
// （エラーの tool_result の健全化。normalizeMessagesForAPI の JSDoc では Step 10）
// ---------------------------------------------------------------------------

/**
 * Strips non-text content from `is_error: true` tool_result blocks.
 * （`is_error: true` の tool_result ブロックからテキスト以外の内容を取り除く。）
 * 【補足】残ったテキストは '\n\n' で 1 つのテキストブロックにまとめる。エラー結果に画像等が混ざると
 * 一部のプロバイダーが拒否するため【推測】。
 */
function sanitizeErrorToolResults(
  messages: readonly ModelStreamMessage[],
): ModelStreamMessage[] {
  return messages.map((message) => {
    if (
      message.role !== 'tool' ||
      !message.isError ||
      typeof message.content === 'string' ||
      message.content.every((block) => block.type === 'text')
    )
      return message;
    const texts = message.content.flatMap((block) =>
      block.type === 'text' ? [block.text] : [],
    );
    return {
      ...message,
      content: texts.length ? [textBlock(texts.join('\n\n'))] : [],
    };
  });
}

// ---------------------------------------------------------------------------
// Step 8: Sanitize unsupported images for API
// （Step 8: API が受け付けない画像の健全化）
// ---------------------------------------------------------------------------

// 【補足】user / tool メッセージ内の全画像ブロックを convertImageBlock() に通す（送れない画像はテキストに置換）。
function sanitizeImages(
  messages: readonly ModelStreamMessage[],
  supportsVision: boolean,
): ModelStreamMessage[] {
  return messages.map((message) => {
    if (
      (message.role !== 'user' && message.role !== 'tool') ||
      typeof message.content === 'string'
    )
      return message;
    return {
      ...message,
      content: message.content.map((block) =>
        block.type === 'image'
          ? convertImageBlock(block, supportsVision)
          : block,
      ),
    };
  });
}

// ---------------------------------------------------------------------------
// Step 9: Validate images for API
// （Step 9: 画像が API の制限内かを検証）
// ---------------------------------------------------------------------------

/**
 * Validates that all base64-encoded images in user messages are within the
 * API size limit, including images nested inside tool_result content. Throws
 * an error listing all oversized images.
 *
 * 日本語
 * user メッセージ内（tool_result の内容に入れ子になっているものを含む）の base64 画像がすべて
 * API のサイズ上限内かを検証する。上限を超える画像があれば、それらを列挙したエラーを投げる。
 * 【補足】送ってから 400 エラーになるより、送信前に分かりやすいメッセージで失敗させるため。
 * 例外メッセージ例: "Image(s) exceed API size limit (5MB): image[3]: 7.2MB"
 */
function validateImagesForAPI(messages: readonly ModelStreamMessage[]): void {
  const oversized: string[] = [];
  let imageIndex = 0;
  for (const message of messages) {
    if (
      (message.role !== 'user' && message.role !== 'tool') ||
      typeof message.content === 'string'
    )
      continue;
    for (const block of message.content) {
      if (block.type !== 'image') continue;
      imageIndex++;
      if (
        block.source.type === 'base64' &&
        typeof block.source.data === 'string' &&
        block.source.data.length > API_IMAGE_MAX_BASE64_SIZE
      ) {
        const sizeMB = (block.source.data.length / (1024 * 1024)).toFixed(1);
        oversized.push(`image[${imageIndex}]: ${sizeMB}MB`);
      }
    }
  }
  if (oversized.length > 0) {
    const limitMB = (API_IMAGE_MAX_BASE64_SIZE / (1024 * 1024)).toFixed(0);
    throw new Error(
      `Image(s) exceed API size limit (${limitMB}MB): ${oversized.join(', ')}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Phase 4: filter whitespace-only assistant messages
// （Phase 4: 空白だけの assistant メッセージの除去）
// ---------------------------------------------------------------------------

/**
 * Remove assistant messages whose every content block is pure whitespace text.
 *
 * These arise when a stream is cancelled after emitting only whitespace (e.g.
 * `\n\n`). Sending them to the API can trigger a 400 error.
 *
 * After removal, adjacent user messages that may have been separated by the
 * removed message are re-merged.
 *
 * 日本語
 * 全ブロックが空白だけのテキストである assistant メッセージを除去する。
 *
 * これは、ストリームが空白（例: `\n\n`）だけを出した後にキャンセルされたときに生じる。
 * API に送ると 400 エラーになることがある。
 *
 * 除去後、そのメッセージで隔てられていた隣接 user メッセージを結合し直す。
 * 【補足】独立した関数はもう無く、除去は filterAndConvert()、再結合は mergeUserMessages() が担う。
 */

// ---------------------------------------------------------------------------
// Phase 5: ensure non-empty assistant content
// （Phase 5: assistant の内容が空にならないようにする）
// ---------------------------------------------------------------------------

/**
 * Insert a placeholder text block into assistant messages with empty content
 * arrays, except for the very last assistant message (which may be empty for
 * prefill purposes).
 *
 * 日本語
 * 内容配列が空の assistant メッセージにプレースホルダーのテキストブロックを入れる。ただし最後の
 * assistant メッセージは除く（prefill = 応答の書き出しを事前に与える用途で空の場合があるため）。
 * 【補足】これも filterAndConvert() 内で NO_CONTENT_MESSAGE を入れる処理として実装されている。
 */

// ---------------------------------------------------------------------------
// Main entry point
// （メインのエントリポイント）
// ---------------------------------------------------------------------------

// 【補足】画像枚数制限の設定:
// - DEFAULT_MAX_REQUEST_IMAGES: 1 リクエストに含められる画像の既定上限（環境変数 ENV_MAX_REQUEST_IMAGES で変更可）
// - REQUEST_IMAGE_HEADROOM_RATIO: 上限を超えたとき、上限ぴったりではなく 40% 余裕を空けて削る比率
//   （例: 上限 50 → 30 枚まで削る）。毎ターン少しずつ削ると履歴の先頭が毎回変わり prompt cache が
//   効かなくなるので、まとめて削って次に上限に達するまでの間は同じ先頭を保つ狙い【推測】。
// - REMOVED_IMAGE_PLACEHOLDER: 削除した画像の代わりに入れる文言
const DEFAULT_MAX_REQUEST_IMAGES = 50;
const REQUEST_IMAGE_HEADROOM_RATIO = 0.4;
const REMOVED_IMAGE_PLACEHOLDER = '[media removed: request limit]';

// 【補足】画像上限枚数を環境変数（正の整数）または既定値から返す。
// ../../core/model-request-execution.ts が convertMessages() の maxRequestImages に渡す。
export function getMaxRequestImages(): number {
  return positiveIntegerFromEnv(
    ENV_MAX_REQUEST_IMAGES,
    DEFAULT_MAX_REQUEST_IMAGES,
  );
}

// 【補足】履歴中の画像が上限を超えたら古い順に削る。2 パス構成:
// 1. 数えるパス: 先頭から画像を数え、上限を超えるたびに「trimTarget 枚まで減らす」として削除数を加算
// 2. 削るパス: 先頭（古い方）から削除数ぶんの画像を取り除く。tool メッセージでは位置に
//    プレースホルダーを残し、内容が空になったメッセージにもプレースホルダーを入れる（空メッセージは API エラーのため）
// 削らない場合も配列のコピーを返す（呼び出し側が入力を共有しないように）。
function limitImagesForAPI(
  messages: readonly ModelStreamMessage[],
  maxRequestImages: number,
): ModelStreamMessage[] {
  const trimTarget =
    maxRequestImages -
    Math.floor(maxRequestImages * REQUEST_IMAGE_HEADROOM_RATIO);
  let retainedImages = 0;
  let imagesToRemove = 0;
  for (const message of messages) {
    if (
      (message.role !== 'user' && message.role !== 'tool') ||
      typeof message.content === 'string'
    ) continue;
    for (const block of message.content) {
      if (block.type !== 'image') continue;
      retainedImages++;
      if (retainedImages > maxRequestImages) {
        imagesToRemove += retainedImages - trimTarget;
        retainedImages = trimTarget;
      }
    }
  }
  if (imagesToRemove === 0) return [...messages];

  runLogger.log('[RequestConverter] Trimmed request history images', {
    original: retainedImages + imagesToRemove,
    removed: imagesToRemove,
    retained: retainedImages,
  });

  return messages.map((message): ModelStreamMessage => {
    if (
      imagesToRemove === 0 ||
      (message.role !== 'user' && message.role !== 'tool') ||
      typeof message.content === 'string'
    ) return message;

    const content: ModelInputContentBlock[] = [];
    for (const block of message.content) {
      if (imagesToRemove > 0 && block.type === 'image') {
        imagesToRemove--;
        if (message.role === 'tool') {
          content.push({ type: 'text', text: REMOVED_IMAGE_PLACEHOLDER });
        }
      } else {
        content.push(block);
      }
    }
    return {
      ...message,
      content: content.length > 0
        ? content
        : [{ type: 'text', text: REMOVED_IMAGE_PLACEHOLDER }],
    };
  });
}

/**
 * 准备标准请求消息：修复工具配对、按视觉能力处理图片、限制合并后的历史图片并注入缓存断点。
 * skipCacheWrite 仅标记倒数第二条消息；不转换消息协议或修改输入。
 *
 * 日本語
 * 標準リクエストメッセージを準備する: ツール対応を修復し、vision 能力に応じて画像を処理し、
 * 結合後の履歴の画像枚数を制限し、キャッシュ区切りを挿入する。
 * skipCacheWrite のときは最後から 2 番目のメッセージだけに区切りを付ける。メッセージのプロトコル変換や
 * 入力の変更は行わない。
 *
 * 【補足】../../core/model-request-execution.ts の送信処理から、normalizeMessagesForAPI() の結果に対して呼ばれる。
 * キャッシュ区切り（cache breakpoint）はプロバイダーに「ここまでを prompt cache に保存してよい」と伝える目印
 * （../../prompts/cache-control.ts の addCacheBreakpoints）。
 */
export function convertMessages(
  messages: readonly ModelStreamMessage[],
  skipCacheWrite = false,
  options?: ConvertMessagesOptions,
): ModelStreamMessage[] {
  const supportsVision = options?.supportsVision ?? true;
  const sanitized = sanitizeImages(ensureToolResultPairing(messages), supportsVision);
  // Forks may join separately normalized prefixes and suffixes, so limit only
  // the final conversation and inject cache breakpoints after trimming.
  // fork（サブエージェントの分岐）は別々に正規化された前半と後半をつなぐことがあるので、画像の制限は
  // 最終的な会話に対してだけ行い、キャッシュ区切りは削った後に挿入する。
  const limited = supportsVision
    ? limitImagesForAPI(
        sanitized,
        options?.maxRequestImages ?? DEFAULT_MAX_REQUEST_IMAGES,
      )
    : sanitized;
  return addCacheBreakpoints(limited, skipCacheWrite);
}

// ---------------------------------------------------------------------------
// Step 0: Raw history preparation
// （Step 0: 生の履歴の準備）
// ---------------------------------------------------------------------------

// 【補足】SYNTHETIC_MODEL: モデルではなくハーネス自身が合成したメッセージ（API エラー表示など）の model 名。
// ../transcript/conversions.ts が設定し、../../services/sessionResumeData.ts が判別に使う。
// API_ERROR_MESSAGE_PREFIX: 旧形式の API エラーメッセージ（user 種別で保存されていた）の先頭文字列。
export const SYNTHETIC_MODEL = '<synthetic>';
const API_ERROR_MESSAGE_PREFIX = '[API Error';

/**
 * Moves attachments toward the preceding assistant or tool-result boundary.
 * Transcript order remains append-only (`user -> attachments`), while the
 * provider sees contextual attachments before the current user prompt.
 *
 * 日本語
 * 添付を、直前の assistant または tool-result の境界の方へ移動する。会話記録の順序は追記のみ
 * （`user -> attachments`）のままにしつつ、プロバイダーには現在のユーザープロンプトより前に
 * 文脈用の添付が見えるようにする。
 *
 * 【補足】例（記録順 → 送信順）:
 *   [assistant, user「質問」, attachment(ファイル内容)]
 *   → [assistant, attachment(ファイル内容), user「質問」]
 * 実装: 末尾から逆向きに走査し、添付は保留リストに溜め、境界（assistant か tool_result 始まりの user）に
 * 着いたら保留中の添付を境界の直後（逆順配列では直前）に吐き出す。最後に配列を反転して元の向きに戻す。
 */
function reorderRawAttachmentsForAPI(messages: readonly Message[]): Message[] {
  if (!messages.some((m) => m.type === 'attachment')) {
    return [...messages];
  }

  const result: Message[] = [];
  const pendingAttachments: Message[] = [];

  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message) continue;

    if (message.type === 'attachment') {
      pendingAttachments.push(message);
      continue;
    }

    if (
      isRawAttachmentStoppingPoint(message) &&
      pendingAttachments.length > 0
    ) {
      result.push(...pendingAttachments);
      result.push(message);
      pendingAttachments.length = 0;
      continue;
    }

    result.push(message);
  }

  result.push(...pendingAttachments);
  result.reverse();
  return result;
}

// 【補足】添付の移動を止める境界: assistant メッセージ、または先頭ブロックが tool_result の user メッセージ。
function isRawAttachmentStoppingPoint(message: Message): boolean {
  if (message.type === 'assistant') return true;
  if (message.type !== 'user') return false;
  const content = message.message.content;
  return Array.isArray(content) && content[0]?.type === 'tool_result';
}

// 【補足】API エラーを記録したマーカーメッセージか（新形式: SYNTHETIC_MODEL の assistant、
// 旧形式: '[API Error' で始まる isMeta な user）。これらはモデルに送らない（normalizeMessagesForAPI で除外）。
function isRawApiErrorMarkerMessage(message: Message): boolean {
  return (
    isSyntheticApiErrorMessage(message) || isLegacyApiErrorUserMessage(message)
  );
}

function isSyntheticApiErrorMessage(message: Message): boolean {
  return (
    message.type === 'assistant' &&
    message.isApiErrorMessage === true &&
    message.message.model === SYNTHETIC_MODEL
  );
}

function isLegacyApiErrorUserMessage(message: Message): boolean {
  if (message.type !== 'user' || message.isMeta !== true) return false;
  const text = getFirstUserText(message);
  return text?.trim().startsWith(API_ERROR_MESSAGE_PREFIX) === true;
}

/**
 * Build a targeted raw-message strip map. Synthetic API error messages only
 * strip media from the nearest preceding meta user / attachment message; the
 * scan stops at assistants and normal user messages.
 *
 * 日本語
 * 生メッセージに対する、狙いを絞った除去対象マップを作る。合成の API エラーメッセージは、直前で最も近い
 * meta user / attachment メッセージからだけメディアを取り除く。走査は assistant と通常の user メッセージで止まる。
 *
 * 【補足】目的: 「画像が大きすぎる」などの API エラーが起きた原因の画像を履歴に残したままだと、
 * 以降のリクエストが毎回同じエラーで失敗してしまう。そこでエラーメッセージの直前にある添付から
 * 該当種別（'image'）のブロックを除去対象として登録する。
 * 戻り値: Map<メッセージの uuid, 除去するブロック種別の集合>（maybeStripRawTargetContent が使う）。
 * 連続する複数のエラーマーカーは飛ばして遡る。
 */
function buildRawStripTargets(
  messages: readonly Message[],
): Map<string, Set<string>> {
  const targets = new Map<string, Set<string>>();

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg) continue;

    const blockTypesToStrip = getRawApiErrorStripTypes(msg);
    if (!blockTypesToStrip) continue;

    for (let j = i - 1; j >= 0; j--) {
      const candidate = messages[j];
      if (!candidate) continue;

      if (
        candidate.type === 'attachment' ||
        (candidate.type === 'user' && candidate.isMeta === true)
      ) {
        addRawStripTarget(targets, candidate.uuid, blockTypesToStrip);
        break;
      }

      if (isRawApiErrorMarkerMessage(candidate)) {
        continue;
      }

      break;
    }
  }

  return targets;
}

function addRawStripTarget(
  targets: Map<string, Set<string>>,
  uuid: string,
  blockTypes: Set<string>,
): void {
  const existing = targets.get(uuid);
  if (existing) {
    for (const type of blockTypes) existing.add(type);
    return;
  }
  targets.set(uuid, new Set(blockTypes));
}

// 【補足】以下は API エラーメッセージの本文を取り出して、除去すべきブロック種別を決めるヘルパー:
// - getRawApiErrorText: 新形式 / 旧形式のエラーメッセージから先頭テキストを取得
// - unwrapApiErrorText: '[API Error: 本文]' の外枠を外して本文だけにする
// - blockTypesForApiErrorText: 本文の先頭が既知のエラー文言なら、除去すべき種別を返す
function getRawApiErrorStripTypes(message: Message): Set<string> | undefined {
  const errorText = getRawApiErrorText(message);
  return errorText ? blockTypesForApiErrorText(errorText) : undefined;
}

function getRawApiErrorText(message: Message): string | undefined {
  if (isSyntheticApiErrorMessage(message)) {
    return unwrapApiErrorText(getFirstAssistantText(message));
  }
  if (isLegacyApiErrorUserMessage(message)) {
    return unwrapApiErrorText(getFirstUserText(message));
  }
  return undefined;
}

function getFirstAssistantText(message: Message): string | undefined {
  if (message.type !== 'assistant') return undefined;
  const block = message.message.content[0];
  return block?.type === 'text' ? block.text : undefined;
}

function getFirstUserText(message: Message): string | undefined {
  if (message.type !== 'user') return undefined;
  const content = message.message.content;
  if (typeof content === 'string') return content;
  const block = content[0];
  return block?.type === 'text' ? block.text : undefined;
}

function unwrapApiErrorText(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const trimmed = text.trim();
  const match = trimmed.match(/^\[API Error:\s*([\s\S]*)\]$/);
  return (match?.[1] ?? trimmed).trim();
}

// 【補足】エラー文言の先頭 → 除去するブロック種別の対応表。現状は画像サイズ超過・リクエスト過大のとき画像を除去。
const ERROR_PREFIX_TO_BLOCK_TYPES: ReadonlyArray<
  [string, ReadonlySet<string>]
> = [
  ['Image was too large.', new Set(['image'])],
  ['Request too large (', new Set(['image'])],
];

function blockTypesForApiErrorText(text: string): Set<string> | undefined {
  for (const [prefix, types] of ERROR_PREFIX_TO_BLOCK_TYPES) {
    if (text.startsWith(prefix)) {
      return new Set(types);
    }
  }
  return undefined;
}
