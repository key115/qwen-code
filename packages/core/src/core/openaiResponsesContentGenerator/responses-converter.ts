/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { GenerateContentResponse, FinishReason } from '@google/genai';
import type {
  GenerateContentParameters,
  Part,
  Content,
  Candidate,
} from '@google/genai';
import type {
  ResponsesSSEEvent,
  ResponsesApiOutputItem,
  ResponsesApiOutputFunctionCall,
  ResponsesApiOutputReasoningSummary,
  ResponsesApiUsage,
  ResponsesApiInputItem,
  ResponsesApiMessageItem,
  ResponsesApiFunctionCallItem,
  ResponsesApiTool,
  ResponsesApiContentPart,
  ResponsesApiImagePart,
  ResponsesApiAudioPart,
  ResponsesApiVideoPart,
} from './types.js';
import type { InputModalities } from '../contentGenerator.js';
import { sanitizeMimeForPlaceholder } from '../../services/compactionInputSlimming.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { safeJsonParse } from '../../utils/safeJsonParse.js';
import { setGenAiUsageProvenance } from '../../telemetry/gen-ai-usage.js';
import {
  createOpenAIReasoningThoughtPart,
  parseResponsesReasoningSignature,
  type ResponsesReasoningSignaturePayload,
} from '../../utils/thoughtUtils.js';
import {
  normalizeMediaMimeType,
  resolveAudioMimeAndFormat,
  stripBase64DataUriPrefix,
} from '../../utils/media-mime.js';
import { ToolNames } from '../../tools/tool-names.js';
import { REATTACH_BOUNDARY_METADATA } from '../../services/image-payload-references.js';
import type { ResponsesCacheBoundary } from './prompt-caching.js';
import {
  getResponsesMessage,
  type ResponsesMessageMetadata,
  type ResponsesTextPart,
} from '../../utils/responses-message.js';
import { followingCallGroup } from './responses-reasoning-rejection.js';
import {
  OPENAI_RESPONSES_DIALECT,
  type ResponsesWireDialect,
} from './responses-dialect.js';

const debugLogger = createDebugLogger('RESPONSES_CONVERTER');

// 【補足】このファイルの役割: Gemini 形式（@google/genai の Content / Part / Tool）と
// OpenAI Responses API 形式（input アイテム、SSE イベント）の相互変換を行う。
// 主な公開関数（normalizeResponsesParameters 以外は responses-pipeline.ts から呼ばれる）:
// - convertGeminiContentsToResponsesInput: 会話履歴（Content[]）→ Responses の input アイテム配列
// - convertGeminiToolsToResponsesTools: ツール宣言 → Responses の tools
//   （パラメータスキーマの正規化に、このファイル内で normalizeResponsesParameters を使う）
// - cleanOrphanedFunctionCalls: 対応する結果の無い function_call などを除去
// - convertResponsesEventToGemini + ResponsesStreamState: SSE イベント → GenerateContentResponse
// 送信形式のベンダー差異は responses-dialect.ts の ResponsesWireDialect（能力フラグ）で吸収する。

// 【補足】Responses API の input_image として受け付ける画像 MIME タイプ（小文字の完全一致）。
const SUPPORTED_RESPONSE_IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
]);

const SUPPORTED_RESPONSE_VIDEO_MIME_TYPES = new Set([
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-msvideo',
  'video/avi',
  'video/mpeg',
  'video/x-matroska',
  'video/mkv',
  'video/x-flv',
  'video/3gpp',
  'video/x-m4v',
]);

// 【補足】入力変換のオプション。modalities: モデルが受け付ける入力種別（画像・音声・動画など）。
// 非対応の種別はテキストのプレースホルダーに置き換えられる。imageDetail: input_image の detail 指定。
export interface ResponsesInputConversionOptions {
  modalities?: InputModalities;
  imageDetail?: 'low' | 'high' | 'auto';
  /**
   * Declarative wire capabilities for the target Responses endpoint.
   * Defaults to `OPENAI_RESPONSES_DIALECT` (strict OpenAI Responses spec).
   *
   * 日本語
   * 対象 Responses エンドポイントの宣言的な送信能力。
   * デフォルトは `OPENAI_RESPONSES_DIALECT`（厳格な OpenAI Responses 仕様）。
   */
  dialect?: ResponsesWireDialect;
}

// Keep image MIME matching strict (exact lowercase allowlist) to preserve
// upstream's Responses image MIME allowlist contract.
// 画像 MIME の照合は厳格（小文字の完全一致の許可リスト）に保ち、上流の Responses 画像 MIME
// 許可リストの約束を守る。
// 【補足】戻り値型 `mimeType is string` は型ガード（type guard）。true を返した後の分岐では
// コンパイラが mimeType を string（undefined ではない）として扱う。
function isSupportedResponseImageMime(
  mimeType: string | undefined,
): mimeType is string {
  return (
    mimeType !== undefined && SUPPORTED_RESPONSE_IMAGE_MIME_TYPES.has(mimeType)
  );
}

function resolveResponseVideoMime(
  mimeType: string | undefined,
): string | undefined {
  const normalized = normalizeMediaMimeType(mimeType);
  return normalized && SUPPORTED_RESPONSE_VIDEO_MIME_TYPES.has(normalized)
    ? normalized
    : undefined;
}

// 【補足】fileData の URI として送信できるか。http(s) と data: URI は常に可。
// oss://（Alibaba Cloud OSS）は方言がリソース解決ヘッダーに対応している場合のみ可。
function isSupportedResponsesFileUri(
  uri: string | undefined,
  dialect: ResponsesWireDialect,
): uri is string {
  if (!uri) return false;
  const trimmed = uri.trim();
  if (trimmed.startsWith('oss://')) {
    return dialect.supportsOssResourceResolveHeader;
  }
  return (
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('data:')
  );
}

function buildResponsesImagePart(
  imageUrl: string,
  imageDetail?: 'low' | 'high' | 'auto',
): ResponsesApiImagePart {
  return imageDetail
    ? { type: 'input_image', image_url: imageUrl, detail: imageDetail }
    : { type: 'input_image', image_url: imageUrl };
}

type ResponsesMediaModality = 'image' | 'audio' | 'video';

// 【補足】判別可能なユニオン型（discriminated union）。`ok` の値で成功/失敗を区別し、
// 失敗時は reason で「モデルがその種別に非対応」か「MIME/形式が非対応」かを区別する。
// Java なら Result 型や sealed interface で表すものに相当。
type ResponsesMediaConversionResult =
  | {
      ok: true;
      part:
        | ResponsesApiImagePart
        | ResponsesApiAudioPart
        | ResponsesApiVideoPart;
    }
  | {
      ok: false;
      reason: 'unsupported_modality';
      modality: ResponsesMediaModality;
    }
  | {
      ok: false;
      reason: 'unsupported_mime';
    };

// 【補足】Gemini のインラインデータ（base64 埋め込みのメディア）を Responses の入力パートに変換する。
// 画像 → input_image（data: URI）、音声 → input_audio（方言に応じて raw base64 か data: URI）、
// 動画 → input_video（方言が対応している場合のみ）。いずれにも当たらなければ unsupported_mime。
function convertInlineDataToResponsesPart(
  inlineData: NonNullable<Part['inlineData']>,
  options?: ResponsesInputConversionOptions,
): ResponsesMediaConversionResult {
  const mimeType = inlineData.mimeType;
  const rawData = inlineData.data ?? '';
  // Avoid rawData.trim() on potentially multi-MB base64 payloads: .trim()
  // allocates a full string copy, while !/\S/.test(rawData) stops on the first
  // non-whitespace character in O(1) with zero allocation.
  // 数 MB になりうる base64 ペイロードに rawData.trim() を使わない: .trim() は文字列全体の
  // コピーを確保するが、!/\S/.test(rawData) は最初の非空白文字で止まり、確保もゼロで済む。
  if (rawData.length === 0 || !/\S/.test(rawData)) {
    return { ok: false, reason: 'unsupported_mime' };
  }
  const dialect = options?.dialect ?? OPENAI_RESPONSES_DIALECT;

  if (isSupportedResponseImageMime(mimeType)) {
    if (options?.modalities && !options.modalities.image) {
      return { ok: false, reason: 'unsupported_modality', modality: 'image' };
    }
    const url = rawData.startsWith('data:')
      ? rawData
      : `data:${mimeType};base64,${rawData}`;
    return {
      ok: true,
      part: buildResponsesImagePart(url, options?.imageDetail),
    };
  }

  const audio = resolveAudioMimeAndFormat(mimeType);
  if (audio) {
    if (options?.modalities && !options.modalities.audio) {
      return { ok: false, reason: 'unsupported_modality', modality: 'audio' };
    }
    if (!dialect.inlineAudioFormats.has(audio.format)) {
      return { ok: false, reason: 'unsupported_mime' };
    }
    let data: string;
    if (dialect.inlineAudioEncoding === 'data_uri') {
      data = rawData.startsWith('data:')
        ? rawData
        : `data:${audio.mimeType};base64,${rawData}`;
    } else {
      data = stripBase64DataUriPrefix(rawData);
    }
    return {
      ok: true,
      part: {
        type: 'input_audio',
        format: audio.format,
        data,
      },
    };
  }

  const videoMime = resolveResponseVideoMime(mimeType);
  if (videoMime) {
    if (options?.modalities && !options.modalities.video) {
      return { ok: false, reason: 'unsupported_modality', modality: 'video' };
    }
    if (!dialect.supportsInputVideo) {
      return { ok: false, reason: 'unsupported_mime' };
    }
    const videoUrl = rawData.startsWith('data:')
      ? rawData
      : `data:${videoMime};base64,${rawData}`;
    return {
      ok: true,
      part: {
        type: 'input_video',
        video_url: videoUrl,
      },
    };
  }

  return { ok: false, reason: 'unsupported_mime' };
}

// 【補足】Gemini の fileData（URI 参照のメディア）を Responses の入力パートに変換する。
// インライン版と同じ判定順（画像 → 音声 → 動画）だが、URI をそのまま image_url / audio_url /
// video_url に使う。音声のファイル参照は方言が supportsFileAudio の場合のみ許可される。
function convertFileDataToResponsesPart(
  fileData: NonNullable<Part['fileData']>,
  options?: ResponsesInputConversionOptions,
): ResponsesMediaConversionResult {
  const dialect = options?.dialect ?? OPENAI_RESPONSES_DIALECT;
  if (!isSupportedResponsesFileUri(fileData.fileUri, dialect)) {
    return { ok: false, reason: 'unsupported_mime' };
  }
  const uri = fileData.fileUri.trim();
  const mimeType = fileData.mimeType;

  if (isSupportedResponseImageMime(mimeType)) {
    if (options?.modalities && !options.modalities.image) {
      return { ok: false, reason: 'unsupported_modality', modality: 'image' };
    }
    return {
      ok: true,
      part: buildResponsesImagePart(uri, options?.imageDetail),
    };
  }

  const audio = resolveAudioMimeAndFormat(mimeType);
  if (audio) {
    if (options?.modalities && !options.modalities.audio) {
      return { ok: false, reason: 'unsupported_modality', modality: 'audio' };
    }
    if (
      !dialect.supportsFileAudio ||
      !dialect.inlineAudioFormats.has(audio.format)
    ) {
      return { ok: false, reason: 'unsupported_mime' };
    }
    if (uri.startsWith('data:')) {
      const data =
        dialect.inlineAudioEncoding === 'data_uri'
          ? uri
          : stripBase64DataUriPrefix(uri);
      return {
        ok: true,
        part: { type: 'input_audio', format: audio.format, data },
      };
    }
    return {
      ok: true,
      part: { type: 'input_audio', format: audio.format, audio_url: uri },
    };
  }

  const videoMime = resolveResponseVideoMime(mimeType);
  if (videoMime) {
    if (options?.modalities && !options.modalities.video) {
      return { ok: false, reason: 'unsupported_modality', modality: 'video' };
    }
    if (!dialect.supportsInputVideo) {
      return { ok: false, reason: 'unsupported_mime' };
    }
    return {
      ok: true,
      part: {
        type: 'input_video',
        video_url: uri,
      },
    };
  }

  return { ok: false, reason: 'unsupported_mime' };
}

function placeholderMimeType(mimeType: string | undefined): string {
  const sanitized = mimeType ? sanitizeMimeForPlaceholder(mimeType) : '';
  return sanitized || 'unknown mime type';
}

// 【補足】モデルが非対応の入力種別（例: 画像非対応モデルへの画像）を、モデル向けの説明テキスト
// （input_text）に置き換える。リクエスト自体が 400 で失敗するのを避け、モデルにユーザーへ
// 「処理できない」と伝えさせるため。文字列リテラルはプロンプトの一部なので変更しないこと。
function unsupportedModalityPlaceholder(
  modality: ResponsesMediaModality,
  displayName: string | undefined,
  mimeType: string | undefined,
  model: string,
): ResponsesApiContentPart {
  const label = placeholderMimeType(displayName || mimeType);
  debugLogger.warn(
    `Model '${model}' does not support ${modality} input. Replacing with text placeholder: ${label}`,
  );
  return {
    type: 'input_text',
    text: `[Unsupported ${modality} file: "${label}". This model does not support ${modality} input. The read_file tool cannot process this type of file either. To handle this file, try using skills if applicable, or any tools installed at system wide, or let the user know you cannot process this type of file.]`,
  };
}

/**
 * Known OpenAI Responses API error codes that carry a well-defined HTTP
 * status. Mid-stream `error` / `response.failed` frames arrive after a 200 OK,
 * so unless the thrown error is stamped with a `.status`/`.code` it classifies
 * as `unknown` and misses every retry / rate-limit / model-fallback gate (see
 * utils/retryErrorClassification.ts and utils/rateLimit.ts) — the same failure
 * at connection time carries `.status` (responses-pipeline.ts) and is retried.
 *
 * 日本語
 * 明確な HTTP ステータスに対応する、既知の OpenAI Responses API エラーコード。ストリーム途中の
 * `error` / `response.failed` フレームは 200 OK の後に届くため、投げるエラーに `.status` / `.code`
 * を付けないと `unknown` に分類され、リトライ・レート制限・モデルフォールバックのどの判定にも
 * 掛からない（utils/retryErrorClassification.ts と utils/rateLimit.ts を参照）。接続時の同じ失敗は
 * `.status` を持ち（responses-pipeline.ts）、再試行される。
 */
const RESPONSES_ERROR_CODE_TO_STATUS: Record<string, number> = {
  server_error: 500,
  rate_limit_exceeded: 429,
};

interface ResponsesStreamError extends Error {
  status?: number;
  code?: string;
  type?: string;
}

// 【補足】ストリーム途中のエラーフレームから、code / type / status を付与した Error を作る。
// Java のように専用の例外クラスを作るのではなく、Error に追加プロパティを付ける TypeScript らしい書き方。
function makeResponsesStreamError(
  message: string,
  code?: string,
  type?: string,
): ResponsesStreamError {
  const err: ResponsesStreamError = new Error(message);
  err.type = type ?? code;
  if (code) {
    err.code = code;
    const status = RESPONSES_ERROR_CODE_TO_STATUS[code];
    if (status !== undefined) err.status = status;
  }
  return err;
}

function encodeReasoningSignature(
  payload: ResponsesReasoningSignaturePayload,
): string {
  return JSON.stringify(payload);
}

/**
 * Tracks accumulated state for a single streaming response from the
 * Responses API. A new instance should be created per response stream.
 *
 * 日本語
 * Responses API からの 1 つのストリーミング応答について、蓄積された状態を追跡する。
 * 応答ストリームごとに新しいインスタンスを作ること。
 * 【補足】主な状態: responseId（response.created で受け取る ID）、出力インデックスごとのメッセージ
 * メタデータ、推論アイテムの ID、推論アイテムごとに採用した推論チャネル。
 * 生成場所: responses-pipeline.ts のストリーム処理。
 */
export class ResponsesStreamState {
  responseId: string | null = null;
  private messages = new Map<number, ResponsesMessageMetadata>();
  private reasoningItemIds = new Map<number, string>();
  private reasoningChannels = new Map<
    string,
    'reasoning_text' | 'summary_text'
  >();

  // 【補足】output_index と推論アイテム ID の対応を記録する（後続のデルタが item_id を持たない場合の照合用）。
  registerReasoningItem(outputIndex: number, id?: string): void {
    if (id) {
      this.reasoningItemIds.set(outputIndex, id);
    }
  }

  private reasoningKey(data: {
    output_index?: number;
    item_id?: string;
  }): string {
    if (data.item_id) return `id:${data.item_id}`;
    if (data.output_index !== undefined) {
      const knownId = this.reasoningItemIds.get(data.output_index);
      return knownId ? `id:${knownId}` : `idx:${data.output_index}`;
    }
    return 'default';
  }

  /**
   * Claims a single reasoning stream channel (`reasoning_text` or
   * `summary_text`) per reasoning output item. Returns `false` if the other
   * channel already streamed for the same item so dual-channel proxies never
   * double-count reasoning text.
   *
   * 日本語
   * 推論出力アイテムごとに、推論ストリームのチャネル（`reasoning_text` または `summary_text`）を
   * 1 つだけ確保する。同じアイテムで既にもう一方のチャネルがストリームされていれば `false` を返し、
   * 両方のチャネルを流すプロキシで推論テキストを二重計上しないようにする。
   */
  claimReasoningChannel(
    data: { output_index?: number; item_id?: string },
    channel: 'reasoning_text' | 'summary_text',
  ): boolean {
    const key = this.reasoningKey(data);
    const existing = this.reasoningChannels.get(key);
    if (existing && existing !== channel) {
      return false;
    }
    this.reasoningChannels.set(key, channel);
    return true;
  }

  // 【補足】アイテム ID 優先、無ければ出力インデックスで、既に採用された推論チャネルを引く。
  getReasoningChannel(
    outputIndex: number,
    itemId?: string,
  ): 'reasoning_text' | 'summary_text' | undefined {
    if (itemId) {
      const byId = this.reasoningChannels.get(`id:${itemId}`);
      if (byId) return byId;
    }
    return this.reasoningChannels.get(`idx:${outputIndex}`);
  }

  /**
   * Resolve the streamed reasoning channel for a completing reasoning item.
   * Consumes the unkeyed `'default'` slot at most once (binding it to this
   * item) so an earlier delta that omitted `item_id`/`output_index` cannot
   * falsely mark a later reasoning item as already streamed.
   *
   * 日本語
   * 完了しつつある推論アイテムについて、ストリームされた推論チャネルを解決する。キーの無い
   * `'default'` スロットは最大 1 回だけ消費し（このアイテムに紐付ける）、`item_id` / `output_index`
   * を省いた以前のデルタが、後の推論アイテムを「既にストリーム済み」と誤って印付けしないようにする。
   */
  consumeReasoningChannel(
    outputIndex: number,
    itemId?: string,
  ): 'reasoning_text' | 'summary_text' | undefined {
    const keyed = this.getReasoningChannel(outputIndex, itemId);
    if (keyed) {
      this.reasoningChannels.delete('default');
      return keyed;
    }
    const fallback = this.reasoningChannels.get('default');
    if (fallback) {
      this.reasoningChannels.delete('default');
      this.reasoningChannels.set(
        itemId ? `id:${itemId}` : `idx:${outputIndex}`,
        fallback,
      );
      return fallback;
    }
    return undefined;
  }

  // 【補足】出力インデックスごとの message アイテムのメタデータ（id と phase）を記録・更新する。
  // phase は 'commentary'（途中の説明）/ 'final_answer'（最終回答）のみ採用する。
  // このメタデータはテキストパートに responsesMessage として付き、次ターンの再送時に
  // convertGeminiContentsToResponsesInput() がメッセージ単位の区切りと phase の復元に使う。
  updateMessage(index: number, item: { id: string; phase?: string }): void {
    const metadata = this.messages.get(index) ?? { id: item.id };
    if (item.phase === 'commentary' || item.phase === 'final_answer') {
      metadata.phase = item.phase;
    }
    this.messages.set(index, metadata);
  }

  // 【補足】テキストデルタから Part を作る。output_item.added を取りこぼしていても、
  // デルタの item_id からメッセージメタデータを補完する。
  textPart(data: {
    delta: string;
    output_index?: number;
    item_id?: string;
  }): Part {
    if (
      data.output_index !== undefined &&
      data.item_id &&
      !this.messages.has(data.output_index)
    ) {
      this.updateMessage(data.output_index, { id: data.item_id });
    }
    const metadata =
      data.output_index === undefined
        ? undefined
        : this.messages.get(data.output_index);
    const part: ResponsesTextPart = { text: data.delta };
    if (metadata) part.responsesMessage = metadata;
    return part;
  }
  // 【補足】出力インデックスごとの関数呼び出しバッファ。id は call_id（ツール結果と対応付ける ID）、
  // args は function_call_arguments.delta で届く JSON 文字列の断片を連結したもの。
  private funcCallArgs: Map<
    number,
    { id: string; name: string; args: string }
  > = new Map();

  getFunctionCallBuffer(
    outputIndex: number,
  ): { id: string; name: string; args: string } | undefined {
    return this.funcCallArgs.get(outputIndex);
  }

  initFunctionCall(
    outputIndex: number,
    _id: string,
    callId: string,
    name: string,
  ): void {
    this.funcCallArgs.set(outputIndex, { id: callId, name, args: '' });
  }

  appendFunctionCallArgs(outputIndex: number, delta: string): void {
    const buf = this.funcCallArgs.get(outputIndex);
    if (buf) buf.args += delta;
  }
}

/**
 * Converts Responses API SSE events into GenerateContentResponse objects
 * matching the shape produced by the Chat Completions converter, so the
 * downstream Turn / GeminiClient pipeline works unchanged.
 *
 * 日本語
 * Responses API の SSE イベントを、Chat Completions 側の converter が生成するのと同じ形の
 * GenerateContentResponse オブジェクトに変換する。これにより下流の Turn / GeminiClient の
 * パイプラインは変更なしで動作する。
 * 【補足】戻り値 null は「このイベントは利用側へ何も出力しない（状態更新のみ）」を意味する。
 * 主なイベントの扱い:
 *   - response.created / output_item.added: ID・関数呼び出し・メッセージ・推論アイテムを登録
 *   - output_text.delta / refusal.delta: テキストパート
 *   - reasoning_text.delta / reasoning_summary_text.delta: 思考パート（thought: true）
 *   - function_call_arguments.delta: 引数を蓄積（出力しない）
 *   - output_item.done: 完成した関数呼び出しや推論署名（thoughtSignature）を出力
 *   - response.completed / incomplete: 終了理由と使用量（usage）を持つ最終レスポンス
 *   - response.failed / error: 例外を投げる（リトライ判定用の status 付き）
 */
export function convertResponsesEventToGemini(
  event: ResponsesSSEEvent,
  model: string,
  state: ResponsesStreamState,
): GenerateContentResponse | null {
  switch (event.event) {
    case 'response.created': {
      const raw = event.data as Record<string, unknown>;
      const envelope = (raw['response'] ?? raw) as { id?: string };
      if (envelope.id) {
        state.responseId = envelope.id;
      }
      return null;
    }

    case 'response.in_progress':
      return null;

    case 'response.output_item.added': {
      const data = event.data as {
        output_index: number;
        item: ResponsesApiOutputItem;
      };
      if (data.item.type === 'function_call') {
        const fc = data.item as ResponsesApiOutputFunctionCall;
        state.initFunctionCall(data.output_index, fc.id, fc.call_id, fc.name);
      } else if (data.item.type === 'message') {
        state.updateMessage(data.output_index, data.item);
      } else if (data.item.type === 'reasoning') {
        state.registerReasoningItem(data.output_index, data.item.id);
      }
      return null;
    }

    case 'response.output_text.delta': {
      const data = event.data as {
        delta: string;
        output_index?: number;
        item_id?: string;
      };
      return makeChunkResponse(model, state, [state.textPart(data)]);
    }

    case 'response.refusal.delta': {
      // A model refusal streams as refusal.delta frames rather than
      // output_text.delta. Surface it as ordinary text (mirroring
      // output_text.delta) so the user sees the refusal instead of geminiChat
      // throwing InvalidStreamError('...empty response text.') and retrying
      // the full prompt transientMaxRetries times.
      // モデルの拒否（refusal）は output_text.delta ではなく refusal.delta フレームでストリームされる。
      // （output_text.delta と同様に）通常のテキストとして表に出し、ユーザーに拒否内容が見えるようにする。
      // そうしないと geminiChat が InvalidStreamError('...empty response text.') を投げ、プロンプト全体を
      // transientMaxRetries 回再試行してしまう。
      const data = event.data as {
        delta: string;
        output_index?: number;
        item_id?: string;
      };
      return makeChunkResponse(model, state, [state.textPart(data)]);
    }

    case 'response.refusal.done':
      // The full refusal already streamed via refusal.delta frames; the done
      // frame is terminal only, exactly as output_text.done is treated.
      // 拒否の全文は既に refusal.delta フレームで流れている。done フレームは output_text.done と
      // 全く同じく終端を示すだけのものとして扱う。
      return null;

    case 'response.reasoning_text.delta': {
      const data = event.data as {
        delta: string;
        output_index?: number;
        item_id?: string;
      };
      if (!state.claimReasoningChannel(data, 'reasoning_text')) {
        return null;
      }
      return makeChunkResponse(model, state, [
        createOpenAIReasoningThoughtPart(data.delta),
      ]);
    }

    case 'response.reasoning_summary_text.delta': {
      const data = event.data as {
        delta: string;
        output_index?: number;
        item_id?: string;
      };
      if (!state.claimReasoningChannel(data, 'summary_text')) {
        return null;
      }
      return makeChunkResponse(model, state, [
        { text: data.delta, thought: true },
      ]);
    }

    case 'response.function_call_arguments.delta': {
      const data = event.data as { output_index: number; delta: string };
      state.appendFunctionCallArgs(data.output_index, data.delta);
      return null;
    }

    case 'response.output_item.done': {
      const data = event.data as {
        output_index: number;
        item: ResponsesApiOutputItem;
      };
      if (data.item.type === 'message') {
        state.updateMessage(data.output_index, data.item);
        return null;
      }
      // 【補足】custom_tool_call（JSON ではなく自由形式の入力を受け取るツール呼び出し）は、
      // 入力文字列を { source: ... } という引数に包んで通常の functionCall として出力する。
      if (data.item.type === 'custom_tool_call') {
        return makeChunkResponse(model, state, [
          {
            functionCall: {
              id: data.item.call_id,
              name: data.item.name,
              args: { source: data.item.input },
            },
          },
        ]);
      }
      if (data.item.type === 'function_call') {
        const fc = data.item as ResponsesApiOutputFunctionCall;
        const buf = state.getFunctionCallBuffer(data.output_index);
        // Prefer the locally accumulated delta buffer (matches the id/name
        // captured at output_item.added), but fall back to the done item's
        // own fields — the spec guarantees `arguments` is the complete final
        // JSON string here — so a missed/reordered output_item.added on a
        // non-compliant proxy doesn't silently drop the whole tool call.
        // ローカルに蓄積したデルタのバッファ（output_item.added で捉えた id / name と一致する）を優先するが、
        // done アイテム自身のフィールドにもフォールバックする — 仕様上ここでの `arguments` は完全な最終
        // JSON 文字列であることが保証されている — ので、仕様に従わないプロキシで output_item.added を
        // 取りこぼしたり順序が入れ替わったりしても、ツール呼び出し全体が黙って失われることはない。
        const id = buf?.id ?? fc.call_id;
        const name = buf?.name ?? fc.name;
        // `||` not `??`: initFunctionCall seeds buf.args to '', so a buffer
        // that received output_item.added but no function_call_arguments.delta
        // events (e.g. a non-compliant proxy that only sends output_item.done
        // with the complete arguments) must still fall through to fc.arguments
        // -- an empty string is not nullish and would otherwise short-circuit
        // this fallback, sending an empty-args tool call to the model.
        // `??` ではなく `||` を使う: initFunctionCall は buf.args を '' で初期化するので、
        // output_item.added は受け取ったが function_call_arguments.delta イベントを受け取っていない
        // バッファ（例: 完全な引数付きの output_item.done だけを送る非準拠プロキシ）でも fc.arguments に
        // フォールバックしなければならない。空文字列は nullish ではないので、`??` だとこのフォールバックが
        // 短絡され、引数が空のツール呼び出しがモデルに送られてしまう。
        // 【補足】`??` は null/undefined のときだけ右辺、`||` は空文字列・0・false でも右辺を使う。
        const rawArgs = buf?.args || fc.arguments;
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(rawArgs) as Record<string, unknown>;
        } catch {
          // The accumulated delta buffer can be corrupt or truncated (a
          // non-compliant proxy) while the done item still carries the
          // complete authoritative `arguments` string — prefer that when it
          // differs, so a valid final payload isn't shadowed by a broken
          // buffer. Otherwise repair the string we have with the same
          // jsonrepair fallback every sibling wire applies (safeJsonParse,
          // streamingToolCallParser.getCompletedToolCalls, the Chat converter).
          // 蓄積したデルタバッファが壊れていたり切れていたりしても（非準拠プロキシ）、done アイテムが
          // 完全で正式な `arguments` 文字列を持っていることがある — それが異なる場合はそちらを優先し、
          // 壊れたバッファが正しい最終ペイロードを覆い隠さないようにする。そうでなければ、手元の文字列を
          // 兄弟のワイヤー実装がすべて適用している同じ jsonrepair フォールバック（safeJsonParse、
          // streamingToolCallParser.getCompletedToolCalls、Chat converter）で修復する。
          const authoritative =
            fc.arguments && fc.arguments !== rawArgs ? fc.arguments : rawArgs;
          args = safeJsonParse(authoritative, {}) as Record<string, unknown>;
        }
        // Tool arguments are always JSON objects; a polluted buffer or proxy
        // payload can parse/repair to an array/null/primitive, which would
        // otherwise flow through the cast into functionCall.args and break the
        // Record-spreading consumers downstream (geminiChat, sessionService).
        // Collapse anything else to {}, matching the sibling's guard.
        // ツール引数は常に JSON オブジェクトである。汚れたバッファやプロキシのペイロードは解析・修復の
        // 結果、配列・null・プリミティブになりうる。そうなると型キャストを素通りして functionCall.args に
        // 流れ込み、下流でレコードを展開する利用側（geminiChat, sessionService）を壊してしまう。
        // 兄弟実装のガードに合わせて、それ以外はすべて {} に潰す。
        if (typeof args !== 'object' || args === null || Array.isArray(args)) {
          // A delta buffer that *parsed* cleanly to a non-object (array/null/
          // primitive) never entered the catch branch, so the done item's
          // authoritative `arguments` string was never consulted. Try it here
          // too — the same fallback the catch branch applies — so a complete
          // valid payload on this same event isn't discarded, dispatching the
          // tool with {} when correct args were available.
          // デルタバッファがオブジェクト以外（配列・null・プリミティブ）に「正常に解析できてしまった」場合は
          // catch 分岐に入らないので、done アイテムの正式な `arguments` 文字列は参照されていない。ここでも
          // それを試し（catch 分岐と同じフォールバック）、同じイベント上の完全で正しいペイロードを捨てて
          // 正しい引数があったのに {} でツールを実行してしまう、ということが無いようにする。
          const authoritative =
            fc.arguments && fc.arguments !== rawArgs
              ? safeJsonParse<unknown>(fc.arguments, undefined)
              : undefined;
          args =
            authoritative &&
            typeof authoritative === 'object' &&
            !Array.isArray(authoritative)
              ? (authoritative as Record<string, unknown>)
              : {};
        }
        return makeChunkResponse(model, state, [
          {
            functionCall: {
              id,
              name,
              args,
            },
          },
        ]);
      }
      if (data.item.type === 'reasoning') {
        const reasoningItem = data.item as ResponsesApiOutputReasoningSummary;
        const encryptedContent = reasoningItem.encrypted_content;
        if (encryptedContent) {
          // NOTE: a single turn can contain multiple reasoning output items
          // (e.g. one per parallel function call), each emitted here as its own
          // signature-only chunk. llm-chat.ts's thought-episode consolidation
          // concatenates thoughtSignature chunks until one parses as a complete
          // Responses signature, so the items' encrypted_content folds into the
          // surviving episode in emission order.
          // 注意: 1 つのターンに複数の推論出力アイテムが含まれることがある（例: 並列の関数呼び出しごとに
          // 1 つ）。それぞれがここで署名だけのチャンクとして出力される。llm-chat.ts の思考エピソード統合処理は、
          // 完全な Responses 署名として解析できるまで thoughtSignature チャンクを連結するので、各アイテムの
          // encrypted_content は出力順に、残るエピソードへ畳み込まれる。
          // 【補足】encrypted_content はサーバーが暗号化した推論内容。次ターンでそのまま再送すると、
          // サーバーが推論の文脈を復元できる（クライアントは中身を読めない）。
          return makeChunkResponse(model, state, [
            {
              thought: true,
              thoughtSignature: encodeReasoningSignature({
                id: reasoningItem.id,
                encrypted_content: encryptedContent,
              }),
            },
          ]);
        }
        // Some OpenAI-compatible Responses endpoints return plaintext
        // reasoning items without encrypted_content: `{ type: 'reasoning', id,
        // status: 'completed', summary: [], content: [{ type: 'reasoning_text',
        // text }] }`. Capture the server item id whenever plaintext reasoning
        // content was returned or streamed via `response.reasoning_text.delta`
        // (never for OpenAI `summary_text`-only items without
        // encrypted_content).
        // 一部の OpenAI 互換 Responses エンドポイントは、encrypted_content の無い平文の推論アイテム
        // `{ type: 'reasoning', id, status: 'completed', summary: [], content: [{ type: 'reasoning_text',
        // text }] }` を返す。平文の推論内容が返された場合、または `response.reasoning_text.delta` で
        // ストリームされた場合は、常にサーバーのアイテム ID を捕捉する（encrypted_content の無い
        // OpenAI の `summary_text` だけのアイテムでは決して捕捉しない）。
        // 【補足】既に reasoning_text デルタで本文を流していれば署名だけのパートを、そうでなければ
        // content の本文を連結した思考パートに署名を付けて出力する（二重表示の防止）。
        const streamedChannel = state.consumeReasoningChannel(
          data.output_index,
          reasoningItem.id,
        );
        const alreadyStreamed = streamedChannel === 'reasoning_text';
        const plaintextChunks = Array.isArray(reasoningItem.content)
          ? reasoningItem.content
              .filter(
                (entry) =>
                  entry?.type === 'reasoning_text' &&
                  typeof entry.text === 'string' &&
                  entry.text.length > 0,
              )
              .map((entry) => entry.text)
          : [];
        if (
          reasoningItem.id &&
          (plaintextChunks.length > 0 || streamedChannel === 'reasoning_text')
        ) {
          const thoughtSignature = encodeReasoningSignature({
            id: reasoningItem.id,
            plaintext: true,
          });
          const part: Part = alreadyStreamed
            ? { thought: true, thoughtSignature }
            : Object.assign(
                createOpenAIReasoningThoughtPart(plaintextChunks.join('')),
                { thoughtSignature },
              );
          return makeChunkResponse(model, state, [part]);
        }
        return null;
      }
      return null;
    }

    case 'response.completed': {
      const raw = event.data as Record<string, unknown>;
      const output = (
        (raw['response'] ?? raw) as { output?: ResponsesApiOutputItem[] }
      ).output;
      output?.forEach((item, index) => {
        if (item.type === 'message') state.updateMessage(index, item);
      });
      const envelope = (raw['response'] ?? raw) as {
        id?: string;
        usage?: ResponsesApiUsage;
      };
      if (envelope.id) state.responseId = envelope.id;
      return makeFinalResponse(model, state, envelope.usage, 'stop');
    }

    case 'response.failed': {
      const raw = event.data as Record<string, unknown>;
      const envelope = (raw['response'] ?? raw) as {
        error?: { code?: string; message?: string; type?: string };
      };
      const errMsg = envelope.error
        ? `${envelope.error.code}: ${envelope.error.message}`
        : 'Response failed';
      throw makeResponsesStreamError(
        `Responses API failed: ${errMsg}`,
        envelope.error?.code,
        envelope.error?.type,
      );
    }

    case 'response.incomplete': {
      // The envelope carries the same Response shape as response.completed
      // (usage, incomplete_details.reason) — extract it instead of discarding
      // token accounting and misreporting every incomplete reason as MAX_TOKENS.
      // エンベロープは response.completed と同じ Response の形（usage、incomplete_details.reason）を
      // 持つ。トークン集計を捨てたり、あらゆる未完了の理由を MAX_TOKENS と誤報告したりせず、それを取り出す。
      const raw = event.data as Record<string, unknown>;
      const envelope = (raw['response'] ?? raw) as {
        id?: string;
        usage?: ResponsesApiUsage;
        incomplete_details?: { reason?: string };
        output?: ResponsesApiOutputItem[];
      };
      envelope.output?.forEach((item, index) => {
        if (item.type === 'message') state.updateMessage(index, item);
      });
      if (envelope.id) state.responseId = envelope.id;
      return makeFinalResponse(
        model,
        state,
        envelope.usage,
        envelope.incomplete_details?.reason ?? 'max_output_tokens',
      );
    }

    case 'error': {
      const data = event.data as {
        message?: string;
        code?: string;
        error?: { message?: string; code?: string; type?: string };
      };
      const code = data.error?.code ?? data.code;
      const message = data.error?.message ?? data.message;
      const detail =
        [code, message].filter(Boolean).join(': ') ||
        data.error?.type ||
        'Unknown error';
      throw makeResponsesStreamError(
        `Responses API error: ${detail}`,
        code,
        data.error?.type,
      );
    }

    default:
      return null;
  }
}

// 【補足】Part 配列から Gemini 形式の GenerateContentResponse（候補 1 件、role: 'model'）を組み立てる。
// finishReason を渡した場合のみ Gemini の FinishReason に変換して設定する。
function makeChunkResponse(
  model: string,
  state: ResponsesStreamState,
  parts: Part[],
  finishReason?: string,
): GenerateContentResponse {
  const candidate: Candidate = {
    content: { parts, role: 'model' as const },
    index: 0,
    safetyRatings: [],
  };
  if (finishReason) {
    candidate.finishReason = mapFinishReason(finishReason);
  }

  const resp = new GenerateContentResponse();
  resp.candidates = [candidate];
  resp.responseId = state.responseId ?? undefined;
  resp.modelVersion = model;
  resp.createTime = Date.now().toString();
  resp.promptFeedback = { safetyRatings: [] };
  return resp;
}

// 【補足】ストリーム最後のレスポンス（パート無し + 終了理由 + トークン使用量 usageMetadata）を作る。
// Responses の usage（input_tokens 等）を Gemini の usageMetadata（promptTokenCount 等）に写像する。
function makeFinalResponse(
  model: string,
  state: ResponsesStreamState,
  usage: ResponsesApiUsage | undefined,
  finishReason: string,
): GenerateContentResponse {
  const resp = makeChunkResponse(model, state, [], finishReason);

  if (usage) {
    resp.usageMetadata = {
      promptTokenCount: usage.input_tokens,
      candidatesTokenCount: usage.output_tokens,
      totalTokenCount: usage.total_tokens,
      thoughtsTokenCount: usage.output_tokens_details?.reasoning_tokens ?? 0,
      cachedContentTokenCount: usage.input_tokens_details?.cached_tokens ?? 0,
    };
    // cachedContentTokenCount is always materialized (`?? 0`), so without
    // provenance the logging layer's absent-vs-zero fallback
    // (loggingContentGenerator.usageSpanMetadata) would report a provider
    // cache measurement on every turn even when none was sent. Mirror the
    // Chat converter: record whether cached_tokens was actually present.
    // cachedContentTokenCount は常に値が入る（`?? 0`）ので、由来（provenance）が無いと、ロギング層の
    // 「欠落とゼロの区別」のフォールバック（loggingContentGenerator.usageSpanMetadata）が、何も送られて
    // いないターンでもプロバイダーのキャッシュ計測があったと報告してしまう。Chat converter と同様に、
    // cached_tokens が実際に存在したかを記録する。
    setGenAiUsageProvenance(resp.usageMetadata, {
      cachedInputTokensReported:
        typeof usage.input_tokens_details?.cached_tokens === 'number',
    });
  }

  return resp;
}

// 【補足】Responses の終了理由（文字列）を Gemini の FinishReason 列挙値に変換する。未知の理由は STOP 扱い。
function mapFinishReason(reason: string): FinishReason {
  const mapping: Record<string, FinishReason> = {
    stop: FinishReason.STOP,
    length: FinishReason.MAX_TOKENS,
    content_filter: FinishReason.SAFETY,
    max_output_tokens: FinishReason.MAX_TOKENS,
  };
  return mapping[reason] ?? FinishReason.STOP;
}

// ── Input conversion: Gemini Content[] → Responses API input items ─────
// ── 入力変換: Gemini の Content[] → Responses API の input アイテム ─────

// 【補足】Gemini 形式の会話履歴を Responses API の input アイテム配列に変換する。
// 引数: freeformExec = exec ツールを自由形式の custom_tool_call として送るか、
//       options = モダリティ・画像 detail・方言。
// 戻り値: instructions（システム指示を連結した文字列）、input（アイテム配列）、
//        cacheBoundary（プロンプトキャッシュの安定接頭辞の終端。prompt-caching.ts が使う）。
// 変換規則の概要:
//   - role 'model' → 'assistant'、それ以外 → 'user'
//   - text / 画像などのパートは 1 つの message アイテムにまとめる
//   - functionCall → function_call（または custom_tool_call）、functionResponse → function_call_output
//   - thought パート（思考）→ 署名の種類に応じて reasoning アイテムまたは通常メッセージ
//   - ツール結果に付いた音声・動画などのメディアは、そのターン末尾の user メッセージへ移す
// 呼び出し元: responses-pipeline.ts のリクエスト構築処理。
export function convertGeminiContentsToResponsesInput(
  request: GenerateContentParameters,
  freeformExec = false,
  options?: ResponsesInputConversionOptions,
): {
  instructions: string | undefined;
  input: ResponsesApiInputItem[];
  cacheBoundary?: ResponsesCacheBoundary;
} {
  let instructions: string | undefined;
  let cacheBoundary: ResponsesCacheBoundary | undefined;
  const items: ResponsesApiInputItem[] = [];
  let callIdCounter = 0;
  const customCallIds = new Set<string>();

  // 【補足】systemInstruction は文字列または { parts } 形式のどちらもありうるので、両方を文字列に正規化する。
  if (request.config?.systemInstruction) {
    const si = request.config.systemInstruction;
    if (typeof si === 'string') {
      instructions = si;
    } else if (
      typeof si === 'object' &&
      'parts' in si &&
      Array.isArray(si.parts)
    ) {
      instructions = si.parts
        .map((p: Part) => (typeof p === 'string' ? p : (p.text ?? '')))
        .join('\n');
    }
  }

  const contents = request.contents;
  if (!contents) return { instructions, input: items };

  const contentArray: Content[] = Array.isArray(contents)
    ? (contents as Content[])
    : typeof contents === 'string'
      ? [{ role: 'user', parts: [{ text: contents }] }]
      : [contents as Content];

  for (const content of contentArray) {
    if (typeof content === 'string') {
      items.push({
        type: 'message',
        role: 'user',
        content,
      } as ResponsesApiMessageItem);
      continue;
    }

    const role = content.role === 'model' ? 'assistant' : 'user';
    const parts = content.parts ?? [];

    // Text and image parts within one turn accumulate here and are flushed
    // as a single 'message' item with a multi-part content array, rather
    // than one 'message' item per part -- the Responses API treats separate
    // message items as separate turns, so a {text, inlineData} pair (e.g.
    // "What is in this image?" + the image) would otherwise become two
    // consecutive user turns the model may not associate with each other.
    // Flushed before any function_call/function_call_output/reasoning item
    // so relative ordering within the turn is preserved.
    //
    // 日本語
    // 1 つのターン内のテキストと画像のパートはここに蓄積し、パートごとに 'message' アイテムを
    // 1 つずつ作るのではなく、複数パートの content 配列を持つ 1 つの 'message' アイテムとして
    // 吐き出す。Responses API は別々の message アイテムを別々のターンとして扱うため、そうしないと
    // {text, inlineData} の組（例: 「この画像には何が写っている？」+ 画像）が連続する 2 つの user
    // ターンになり、モデルが両者を関連付けないおそれがある。ターン内の相対順序を保つため、
    // function_call / function_call_output / reasoning アイテムの前には必ず吐き出す。
    let pendingContentParts: ResponsesApiContentPart[] = [];
    let pendingMessage: ResponsesMessageMetadata | undefined;
    // Media attached to tool results (functionResponse.parts) is staged here
    // and flushed as one follow-up user message after all tool outputs in this
    // turn, so tool-returned images aren't silently dropped. Mirrors the Chat
    // converter's split-tool-media follow-up.
    // ツール結果に付いたメディア（functionResponse.parts）はここに溜めておき、このターンの
    // すべてのツール出力の後に、1 つの後続 user メッセージとして吐き出す。これによりツールが返した
    // 画像が黙って失われない。Chat converter の split-tool-media の後続メッセージと同じ方式。
    const pendingToolMediaParts: ResponsesApiContentPart[] = [];
    // 【補足】蓄積したパートを message アイテムとして items に追加するクロージャ（外側の変数を捕捉する関数）。
    // テキスト 1 つだけなら文字列、それ以外は配列で送る。assistant の場合は phase も引き継ぐ。
    const flushPendingMessage = () => {
      if (pendingContentParts.length === 0) return;
      const content: string | ResponsesApiContentPart[] =
        pendingContentParts.length === 1 &&
        pendingContentParts[0]!.type === 'input_text'
          ? pendingContentParts[0]!.text
          : pendingContentParts;
      items.push({
        type: 'message',
        role,
        content,
        ...(role === 'assistant' && pendingMessage?.phase
          ? { phase: pendingMessage.phase }
          : {}),
      } as ResponsesApiMessageItem);
      pendingContentParts = [];
      pendingMessage = undefined;
    };

    for (const part of parts) {
      if (typeof part === 'string') {
        if (pendingMessage) flushPendingMessage();
        pendingContentParts.push({ type: 'input_text', text: part });
        continue;
      }

      // 【補足】画像の再添付などリクエスト限定の内容が始まる目印（REATTACH_BOUNDARY_METADATA）を持つ
      // 最初の user パートを見つけたら、その直前をプロンプトキャッシュの安定接頭辞の終端として記録する。
      if (
        role === 'user' &&
        part.partMetadata?.[REATTACH_BOUNDARY_METADATA] === true &&
        !cacheBoundary
      ) {
        cacheBoundary = pendingContentParts.length
          ? {
              itemIndex: items.length,
              contentIndex: pendingContentParts.length - 1,
            }
          : { itemIndex: items.length - 1 };
      }

      if ('thought' in part && part.thought) {
        flushPendingMessage();
        // Prior-turn reasoning replays in three distinct modes:
        // 1. OpenAI encrypted reasoning (`{ id, encrypted_content }`) -> replay
        //    as an encrypted `reasoning` item.
        // 2. Verified plaintext reasoning (`{ id, plaintext: true }`, from
        //    OpenAI-compatible Responses endpoints without encrypted_content)
        //    -> replay as a plaintext `reasoning` item with the exact server
        //    `id` and `reasoning_text` content.
        // 3. Missing or foreign signature (older history, OpenAI without
        //    encrypted_content, or cross-provider Gemini/Anthropic history) ->
        //    fall back to a plain assistant message rather than fabricating a
        //    synthetic `reasoning` item that OpenAI `/v1/responses` (`store:
        //    false`) would reject with HTTP 400.
        //
        // 日本語
        // 前のターンの推論は、3 つの異なるモードで再送される:
        // 1. OpenAI の暗号化推論（`{ id, encrypted_content }`）→ 暗号化された `reasoning` アイテムとして再送。
        // 2. 検証済みの平文推論（`{ id, plaintext: true }`。encrypted_content を持たない OpenAI 互換
        //    Responses エンドポイント由来）→ サーバーの `id` そのままと `reasoning_text` の内容を持つ
        //    平文の `reasoning` アイテムとして再送（方言が supportsPlaintextReasoningReplay の場合のみ）。
        // 3. 署名が無い・他所のもの（古い履歴、encrypted_content の無い OpenAI、他プロバイダーの
        //    Gemini / Anthropic の履歴）→ OpenAI の `/v1/responses`（`store: false`）が HTTP 400 で拒否する
        //    合成の `reasoning` アイテムを捏造せず、通常の assistant メッセージにフォールバックする。
        // 【補足】user ロールの thought パートは送らずに捨てる。
        if (role === 'assistant') {
          const payload = parseResponsesReasoningSignature(
            part.thoughtSignature,
          );
          if (payload && 'encrypted_content' in payload) {
            items.push({
              type: 'reasoning',
              id: payload.id,
              encrypted_content: payload.encrypted_content,
              summary: part.text
                ? [{ type: 'summary_text', text: part.text }]
                : [],
            });
          } else if (
            payload &&
            'plaintext' in payload &&
            (options?.dialect ?? OPENAI_RESPONSES_DIALECT)
              .supportsPlaintextReasoningReplay
          ) {
            if (part.text) {
              items.push({
                type: 'reasoning',
                id: payload.id,
                status: 'completed',
                summary: [],
                content: [{ type: 'reasoning_text', text: part.text }],
              });
            }
          } else if (part.text) {
            debugLogger.warn(
              'Dropping unreplayable reasoning signature; preserving summary text as a plain message',
            );
            items.push({
              type: 'message',
              role: 'assistant',
              content: part.text,
            } as ResponsesApiMessageItem);
          }
        }
        continue;
      }

      // 【補足】テキストパート。assistant の場合は元の message アイテムの id / phase が変わる境目で
      // 区切り、サーバーが返したメッセージ単位を再現する。
      if ('text' in part && part.text) {
        const metadata =
          role === 'assistant' ? getResponsesMessage(part) : undefined;
        if (
          pendingMessage?.id !== metadata?.id ||
          pendingMessage?.phase !== metadata?.phase
        ) {
          flushPendingMessage();
        }
        pendingMessage = metadata;
        pendingContentParts.push({ type: 'input_text', text: part.text });
      }

      // 【補足】関数呼び出し。call_id が無い履歴には一意な ID を合成する。freeformExec が有効で
      // exec ツールなら、引数の source 文字列を input とする custom_tool_call として送る。
      if ('functionCall' in part && part.functionCall) {
        flushPendingMessage();
        const callId =
          part.functionCall.id || `call_${Date.now()}_${callIdCounter++}`;
        const fc = part.functionCall;
        if (freeformExec && fc.name === ToolNames.EXEC) {
          customCallIds.add(callId);
          items.push({
            type: 'custom_tool_call',
            call_id: callId,
            name: fc.name,
            input:
              typeof fc.args?.['source'] === 'string'
                ? fc.args['source']
                : JSON.stringify(fc.args ?? {}),
          });
        } else {
          items.push({
            type: 'function_call',
            call_id: callId,
            name: fc.name ?? '',
            arguments: JSON.stringify(fc.args ?? {}),
          } as ResponsesApiFunctionCallItem);
        }
      }

      if ('functionResponse' in part && part.functionResponse) {
        flushPendingMessage();
        const fr = part.functionResponse;
        const responseRecord = fr.response as
          | Record<string, unknown>
          | null
          | undefined;
        let output: string;
        if (typeof fr.response === 'string') {
          output = fr.response;
        } else if (typeof responseRecord?.['output'] === 'string') {
          // Unwrap the { output } envelope coreToolScheduler wraps tool
          // results in (and { error } for failures), matching the sibling
          // Chat Completions converter -- sending the raw JSON envelope
          // instead double-encodes and quote-escapes tool output that is
          // itself JSON, and costs extra tokens on every turn.
          // coreToolScheduler がツール結果を包む { output } エンベロープ（失敗時は { error }）を剥がす。
          // 兄弟の Chat Completions converter と同じ挙動。生の JSON エンベロープをそのまま送ると、
          // それ自体が JSON であるツール出力を二重にエンコードして引用符をエスケープしてしまい、
          // 毎ターン余分なトークンを消費する。
          output = responseRecord['output'] as string;
        } else if (typeof responseRecord?.['error'] === 'string') {
          output = responseRecord['error'] as string;
        } else {
          output = JSON.stringify(fr.response ?? {});
        }
        // A tool can return media (e.g. read_file on an image, audio, or video)
        // in functionResponse.parts alongside its textual output. Keep
        // `input_image` inline inside `function_call_output.output`, and
        // promote `input_audio` / `input_video` (as well as images on
        // string-only `custom_tool_call_output`) to a trailing `user` message
        // with a concise pointer in the tool output.
        // ツールはテキスト出力と一緒に、functionResponse.parts にメディアを返すことがある（例: 画像・
        // 音声・動画に対する read_file）。`input_image` は `function_call_output.output` の中にインラインで
        // 残し、`input_audio` / `input_video`（および文字列しか受け付けない `custom_tool_call_output` 上の
        // 画像）は末尾の `user` メッセージへ移したうえで、ツール出力には短い案内文を入れる。
        const inlineToolImages: ResponsesApiContentPart[] = [];
        const promotedMediaNotes: string[] = [];
        const isCustomToolOutput =
          freeformExec &&
          (fr.name === ToolNames.EXEC || customCallIds.has(fr.id ?? ''));
        const promoteMediaPart = (
          mediaPart:
            | ResponsesApiImagePart
            | ResponsesApiAudioPart
            | ResponsesApiVideoPart,
        ): void => {
          if (mediaPart.type === 'input_image' && !isCustomToolOutput) {
            inlineToolImages.push(mediaPart);
            return;
          }
          pendingToolMediaParts.push(mediaPart);
          if (mediaPart.type === 'input_image') {
            promotedMediaNotes.push(
              '[Attached image media in following user message]',
            );
          } else if (mediaPart.type === 'input_audio') {
            promotedMediaNotes.push(
              '[Attached audio media in following user message]',
            );
          } else if (mediaPart.type === 'input_video') {
            promotedMediaNotes.push(
              '[Attached video media in following user message]',
            );
          }
        };

        for (const frPart of fr.parts ?? []) {
          if (
            'text' in frPart &&
            typeof (frPart as { text?: unknown }).text === 'string' &&
            (frPart as { text: string }).text.length > 0
          ) {
            const text = (frPart as { text: string }).text;
            output += (output ? '\n' : '') + text;
          } else if (frPart.inlineData) {
            const converted = convertInlineDataToResponsesPart(
              frPart.inlineData,
              options,
            );
            if (converted.ok) {
              promoteMediaPart(converted.part);
            } else if (converted.reason === 'unsupported_modality') {
              pendingToolMediaParts.push(
                unsupportedModalityPlaceholder(
                  converted.modality,
                  frPart.inlineData.displayName,
                  frPart.inlineData.mimeType,
                  request.model,
                ),
              );
            } else {
              const placeholderMime = placeholderMimeType(
                frPart.inlineData.mimeType,
              );
              debugLogger.warn(
                `Dropping unsupported tool-result inline media type: ${placeholderMime}`,
              );
              pendingToolMediaParts.push({
                type: 'input_text',
                text: `[Unsupported tool-result media type: ${placeholderMime}]`,
              });
            }
          } else if (frPart.fileData) {
            const converted = convertFileDataToResponsesPart(
              frPart.fileData,
              options,
            );
            if (converted.ok) {
              promoteMediaPart(converted.part);
            } else if (converted.reason === 'unsupported_modality') {
              pendingToolMediaParts.push(
                unsupportedModalityPlaceholder(
                  converted.modality,
                  frPart.fileData.displayName,
                  frPart.fileData.mimeType,
                  request.model,
                ),
              );
            } else {
              const placeholderMime = placeholderMimeType(
                frPart.fileData.mimeType,
              );
              debugLogger.warn(
                `Dropping unsupported tool-result file reference: ${placeholderMime}`,
              );
              pendingToolMediaParts.push({
                type: 'input_text',
                text: `[Unsupported tool-result file reference: ${placeholderMime}]`,
              });
            }
          }
        }

        if (promotedMediaNotes.length > 0) {
          const noteText = promotedMediaNotes.join('\n');
          output += (output ? '\n' : '') + noteText;
        }

        // 【補足】出力アイテムの種類を決める: custom_tool_call の結果は文字列のみの custom_tool_call_output、
        // インライン画像があれば [テキスト, 画像...] の配列を output に持つ function_call_output、
        // それ以外は文字列 output の function_call_output。
        // 【補足】fr.id が無い場合に合成した call_id は対応する function_call 側の ID と一致しないため、
        // 後段の cleanOrphanedFunctionCalls で孤立ペアとして除去されうる【推測】。
        const callId = fr.id || `call_${Date.now()}_${callIdCounter++}`;
        if (isCustomToolOutput) {
          items.push({
            type: 'custom_tool_call_output',
            call_id: callId,
            output,
          });
        } else if (inlineToolImages.length > 0) {
          const outputParts: ResponsesApiContentPart[] = [];
          if (output) {
            outputParts.push({ type: 'input_text', text: output });
          }
          outputParts.push(...inlineToolImages);
          items.push({
            type: 'function_call_output',
            call_id: callId,
            output: outputParts,
          });
        } else {
          items.push({
            type: 'function_call_output',
            call_id: callId,
            output,
          });
        }
      }

      // 【補足】user のメディアパート（インライン / ファイル参照）。変換できれば保留中のメッセージに加え、
      // できなければ理由に応じた説明テキストに置き換える。assistant 側のメディアは送らない。
      if ('inlineData' in part && part.inlineData && role === 'user') {
        const converted = convertInlineDataToResponsesPart(
          part.inlineData,
          options,
        );
        if (converted.ok) {
          pendingContentParts.push(converted.part);
        } else if (converted.reason === 'unsupported_modality') {
          pendingContentParts.push(
            unsupportedModalityPlaceholder(
              converted.modality,
              part.inlineData.displayName,
              part.inlineData.mimeType,
              request.model,
            ),
          );
        } else {
          // No input_file part type is wired up for this generator yet
          // (unlike the sibling Chat Completions converter, which sends
          // PDFs as a file part) -- rather than silently dropping the
          // attachment with zero diagnostic, tell the model it was there
          // but isn't supported so a "summarize my PDF" prompt gets an
          // explanation instead of "I don't see a document".
          // このジェネレーターには input_file パート型がまだ組み込まれていない（PDF をファイルパートとして
          // 送る兄弟の Chat Completions converter とは異なる）。診断情報も無しに添付を黙って捨てるのではなく、
          // 添付はあったが非対応であることをモデルに伝え、「PDF を要約して」というプロンプトに
          // 「ドキュメントが見当たりません」ではなく説明が返るようにする。
          pendingContentParts.push({
            type: 'input_text',
            text: `[Unsupported inline media type: ${placeholderMimeType(part.inlineData.mimeType)}]`,
          });
        }
      }

      if ('fileData' in part && part.fileData && role === 'user') {
        const converted = convertFileDataToResponsesPart(
          part.fileData,
          options,
        );
        if (converted.ok) {
          pendingContentParts.push(converted.part);
        } else if (converted.reason === 'unsupported_modality') {
          pendingContentParts.push(
            unsupportedModalityPlaceholder(
              converted.modality,
              part.fileData.displayName,
              part.fileData.mimeType,
              request.model,
            ),
          );
        } else {
          pendingContentParts.push({
            type: 'input_text',
            text: `[Unsupported file reference: ${placeholderMimeType(part.fileData.mimeType)}]`,
          });
        }
      }
    }
    flushPendingMessage();
    if (pendingToolMediaParts.length > 0) {
      // Emitted after all function_call_output items in this turn so tool
      // outputs stay grouped; the model still sees tool-returned images.
      // このターンのすべての function_call_output アイテムの後に出力し、ツール出力がまとまったままに
      // なるようにする。モデルはツールが返した画像を引き続き見ることができる。
      items.push({
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: '(attached media from previous tool call)',
          },
          ...pendingToolMediaParts,
        ],
      } as ResponsesApiMessageItem);
    }
  }

  return { instructions, input: items, cacheBoundary };
}

/**
 * Remove any function/custom tool call or output whose `call_id` has
 * no matching counterpart in the input array. This prevents the Responses
 * API from rejecting the request over a broken call/output pair.
 *
 * Root cause: server-side truncation or context budget trimming can break a
 * function_call / function_call_output pair in either direction — keeping
 * the call while dropping the output, or vice versa. This safety net ensures
 * the wire request is always structurally valid regardless of upstream
 * trimming bugs.
 *
 * A reasoning item heads the call group (`function_call` or
 * `custom_tool_call`) that follows it, so the
 * reasoning and that group are one unit (#11665): the reasoning stays iff at
 * least one call in its group survives the pair cleanup, and goes with the
 * group when none do. Dropping every orphaned call while keeping the group's
 * reasoning would send reasoning without its required following item;
 * keeping the reasoning while only some of its calls survive is what the
 * surviving calls still need.
 *
 * 日本語
 * `call_id` に対応する相手が input 配列内に無い、関数 / カスタムツールの呼び出しまたは出力を
 * すべて取り除く。これにより、呼び出し / 出力のペアが壊れていることを理由に Responses API が
 * リクエストを拒否するのを防ぐ。
 *
 * 根本原因: サーバー側の切り詰めやコンテキスト予算による削減で、function_call /
 * function_call_output のペアがどちら向きにも壊れうる — 呼び出しを残して出力を落とす、または
 * その逆。この安全網は、上流の削減処理にバグがあっても送信リクエストが常に構造的に正しいことを保証する。
 *
 * reasoning アイテムは、その後に続く呼び出しグループ（`function_call` または `custom_tool_call`）の
 * 先頭にあたるので、reasoning とそのグループは 1 つの単位になる（#11665）: ペアの掃除の後でグループ内の
 * 呼び出しが少なくとも 1 つ残れば reasoning も残り、1 つも残らなければグループと一緒に消える。
 * 孤立した呼び出しをすべて落としつつグループの reasoning を残すと、必須の後続アイテムが無い reasoning を
 * 送ることになる。一部の呼び出しだけが残る場合に reasoning を残すのは、残った呼び出しにそれが必要だから。
 * 【補足】照合キーは `${type}:${call_id}` 形式で、function_call と custom_tool_call の ID 空間を区別する
 * （呼び出し側は `${type}_output:...` で対応する出力を探す）。
 */
export function cleanOrphanedFunctionCalls(
  items: ResponsesApiInputItem[],
): ResponsesApiInputItem[] {
  const callIds = new Set<string>();
  const outputCallIds = new Set<string>();
  for (const item of items) {
    if (typeof item !== 'object' || item === null || !('type' in item)) {
      continue;
    }
    if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      callIds.add(`${item.type}:${item.call_id}`);
    } else if (
      item.type === 'function_call_output' ||
      item.type === 'custom_tool_call_output'
    ) {
      outputCallIds.add(`${item.type}:${item.call_id}`);
    }
  }
  const kept: ResponsesApiInputItem[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (typeof item !== 'object' || item === null || !('type' in item)) {
      kept.push(item);
      continue;
    }
    if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      if (outputCallIds.has(`${item.type}_output:${item.call_id}`)) {
        kept.push(item);
      }
      continue;
    }
    if (item.type === 'function_call_output') {
      if (callIds.has(`function_call:${item.call_id}`)) {
        kept.push(item);
      }
      continue;
    }
    if (item.type === 'custom_tool_call_output') {
      if (callIds.has(`custom_tool_call:${item.call_id}`)) {
        kept.push(item);
      }
      continue;
    }
    if (item.type === 'reasoning') {
      const unitCalls = followingCallGroup(items, i);
      if (
        unitCalls.length > 0 &&
        !unitCalls.some((call) =>
          outputCallIds.has(`${call.type}_output:${call.callId}`),
        )
      ) {
        // The group is gone, so its whole head goes: the maximal run of
        // consecutive reasoning items immediately preceding the call run.
        // Each was pushed with an empty run of its own, because the scan
        // breaks on the next reasoning item.
        // グループが消えたので、その先頭部分全体を消す: 呼び出しの並びの直前にある、連続した
        // reasoning アイテムの最大の並び。それぞれは（走査が次の reasoning アイテムで止まるため）
        // 自分自身の呼び出しの並びが空の状態で kept に積まれている。
        // 【補足】つまり、既に kept の末尾に積まれた reasoning を pop して取り除き、今回の reasoning も積まない。
        while (kept.length > 0) {
          const tail = kept[kept.length - 1];
          if (
            typeof tail !== 'object' ||
            tail === null ||
            !('type' in tail) ||
            tail.type !== 'reasoning'
          ) {
            break;
          }
          kept.pop();
        }
        continue;
      }
      kept.push(item);
      continue;
    }
    kept.push(item);
  }
  return kept;
}

// 【補足】Gemini のツール宣言（functionDeclarations）を Responses API の tools 配列に変換する。
// freeformExec が有効なら exec ツールは JSON 引数ではなく生の JavaScript ソースを受け取る
// custom ツール（format: text）として宣言する。ツールが 1 つも無ければ undefined を返す。
export function convertGeminiToolsToResponsesTools(
  request: GenerateContentParameters,
  freeformExec = false,
): ResponsesApiTool[] | undefined {
  const tools = request.config?.tools;
  if (!tools || !Array.isArray(tools)) return undefined;

  const result: ResponsesApiTool[] = [];
  for (const tool of tools) {
    if (typeof tool !== 'object' || tool === null) continue;
    const funcDecls =
      'functionDeclarations' in tool ? tool.functionDeclarations : undefined;
    if (!Array.isArray(funcDecls)) continue;

    for (const func of funcDecls) {
      if (!func.name) continue;
      if (freeformExec && func.name === ToolNames.EXEC) {
        result.push({
          type: 'custom',
          name: func.name,
          description: `${func.description ?? ''}\nPass raw JavaScript source as the tool input, without JSON wrapping or Markdown fences.`,
          format: { type: 'text' },
        });
        continue;
      }
      result.push({
        type: 'function',
        name: func.name,
        description: func.description,
        parameters: normalizeResponsesParameters(
          // Prefer parametersJsonSchema (raw JSON Schema, e.g. MCP/extension
          // tools) and fall back to parameters, matching the Chat and
          // Anthropic sibling wires — @google/genai allows both fields at
          // once, and preferring `parameters` here would send a different,
          // potentially lossier schema than the siblings for identical config.
          // parametersJsonSchema（生の JSON Schema。例: MCP / 拡張機能のツール）を優先し、無ければ
          // parameters にフォールバックする。Chat と Anthropic の兄弟ワイヤーと同じ — @google/genai は
          // 両フィールドを同時に許すので、ここで `parameters` を優先すると、同じ設定でも兄弟実装とは
          // 異なる（情報が欠けうる）スキーマを送ってしまう。
          (func.parametersJsonSchema ?? func.parameters) as
            | Record<string, unknown>
            | undefined,
        ),
      });
    }
  }

  return result.length > 0 ? result : undefined;
}

/**
 * Normalize a function-tool `parameters` JSON Schema for the OpenAI /responses
 * wire. When routed through Azure/litellm, strict function-schema validation
 * rejects `{"type":"object"}` without a `properties` key:
 *
 *   Invalid schema for function '<name>': In context=(), object schema
 *   missing properties.
 *
 * MCP servers legally declare zero-arg tools as `{"type":"object"}`. This
 * helper patches such schemas (including nested object schemas) to include
 * `properties: {}` so Azure accepts them. Well-formed schemas pass through
 * unchanged.
 *
 * Explicitly preserve JSON Schema's default openness for patched nested
 * objects. Whether a Responses backend interpreted the implicit default as
 * closed in #12889 remains unverified. Keep the existing root-object patch
 * and any explicit additionalProperties constraint unchanged.
 *
 * 日本語
 * 関数ツールの `parameters` JSON Schema を OpenAI /responses の送信形式向けに正規化する。
 * Azure / litellm を経由すると、厳格な関数スキーマ検証が `properties` キーの無い
 * `{"type":"object"}` を拒否する:
 *
 *   Invalid schema for function '<name>': In context=(), object schema
 *   missing properties.
 *
 * MCP サーバーは引数なしツールを `{"type":"object"}` と宣言するのが正当である。このヘルパーは
 * そうしたスキーマ（入れ子のオブジェクトスキーマを含む）に `properties: {}` を補い、Azure が
 * 受け付けるようにする。正しい形のスキーマはそのまま通す。
 *
 * 補った入れ子のオブジェクトについては、JSON Schema のデフォルトの開放性（追加プロパティ可）を
 * 明示的に保つ。#12889 で Responses バックエンドが暗黙のデフォルトを閉じたものとして解釈したかは
 * 未検証のまま。既存のルートオブジェクトへの補完と、明示された additionalProperties の制約は変更しない。
 * 【補足】入れ子の場合のみ additionalProperties: true を付け、ルートには付けない（実装の isRoot 判定）。
 */
export function normalizeResponsesParameters(
  schema: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (schema === undefined) return undefined;
  if (schema === null || typeof schema !== 'object') return schema;
  return normalizeResponsesSchemaNode(schema, true) as Record<string, unknown>;
}

// 【補足】スキーマを再帰的にたどる（properties の各値、items、anyOf / oneOf / allOf）。
// 元のオブジェクトは変更せず、浅いコピー（out）を書き換えて返す。
function normalizeResponsesSchemaNode(node: unknown, isRoot = false): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => normalizeResponsesSchemaNode(item));
  }
  if (!node || typeof node !== 'object') return node;

  const out: Record<string, unknown> = {
    ...(node as Record<string, unknown>),
  };

  if (out['properties'] && typeof out['properties'] === 'object') {
    const props = out['properties'] as Record<string, unknown>;
    const nextProps: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(props)) {
      nextProps[k] = normalizeResponsesSchemaNode(v);
    }
    out['properties'] = nextProps;
  }
  if (out['items']) {
    out['items'] = normalizeResponsesSchemaNode(out['items']);
  }
  for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
    const v = out[key];
    if (Array.isArray(v)) {
      out[key] = v.map((item) => normalizeResponsesSchemaNode(item));
    }
  }

  if (out['type'] === 'object' && out['properties'] === undefined) {
    out['properties'] = {};
    if (!isRoot && out['additionalProperties'] === undefined) {
      out['additionalProperties'] = true;
    }
  }

  return out;
}
