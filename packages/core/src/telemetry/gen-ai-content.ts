/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OpenTelemetry の GenAI セマンティック規約（semantic conventions）に従い、
// 各プロバイダー形式（OpenAI 互換 / Anthropic / Gemini = @google/genai 形式。コード上は "Llm" と呼ぶ）の
// リクエスト・レスポンスを、共通の「正規化パート（canonical part）」JSON に変換する。
// - 入力側: extractOpenAiContent / extractAnthropicContent / extractLlmContent が
//   gen-ai-request.ts の reportXxxRequest() → GenAiExchangeController.beginRequest() から呼ばれ、
//   スパン属性 gen_ai.input.messages / gen_ai.system_instructions / gen_ai.tool.definitions になる。
// - 出力側: GenAiOutputAccumulator が非ストリーミング応答やストリーミングのチャンクを蓄積し、
//   finalize() で gen_ai.output.messages 用の JSON 文字列を返す（GenAiExchangeController が保持）。
// - detailed-span-attributes.ts も extractLlmContent / stringifyGenAiJson を再利用する。
// - 設計方針: 想定外の形のデータや上限（maxLength）超過は「部分的に誤った値」を出すより、
//   属性ごと省略（undefined を返す）する。プロンプト本文は機密を含みうるため、記録するかどうかは
//   呼び出し側（loggingContentGenerator.ts の captureContent 判定）が決める。
import { createDebugLogger } from '../utils/debugLogger.js';

// 【補足】JSON として表現可能な値の型。ユニオン型（|）と再帰的な型定義で JSON の構造をそのまま表す
// （Java なら sealed interface の階層で表現するところを、TypeScript では型の組み合わせで書ける）。
type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];
export interface JsonObject {
  [key: string]: JsonValue;
}

// 【補足】リクエストから抽出した、スパン属性に載せる 3 種類の内容。各フィールドが undefined のときは
// 「リクエストに該当キーが無い」か「変換に失敗した」ことを意味し、対応する属性は付与されない。
export interface GenAiContentAttributes {
  inputMessages?: JsonObject[];
  systemInstructions?: JsonObject[];
  toolDefinitions?: JsonObject[];
}

// 【補足】OTel GenAI 規約のメッセージパート。type は 'text' / 'reasoning' / 'tool_call' /
// 'tool_call_response' / 'blob' / 'uri' / 'file' / 'refusal' / 'audio' など。
// JsonObject を継承しているので、type 以外に任意の JSON フィールド（content, mime_type 等）を持てる。
interface CanonicalPart extends JsonObject {
  type: string;
}

// 【補足】パート変換の結果。role が付くのは tool_result のように「このパートはメッセージ本来の
// ロールではなく tool ロールに属する」場合で、messages() はこれを見てメッセージを分割する。
interface PartWithRole {
  part: CanonicalPart;
  role?: string;
}

// 【補足】ストリーミング中に組み立て途中のパート。
// - text / reasoning / refusal: content に断片を連結していく。
// - tool_call: id / name を保持し、arguments に JSON 文字列の断片を連結していく。
// - それ以外（完成済みパート）: value にそのまま保持する。
// - argumentsFromStart: Anthropic の content_block_start で input が初期値として与えられた印。
//   最初の input_json_delta が届いた時点で初期値を捨て、差分の連結に切り替える。
interface StreamPart {
  type: string;
  content?: string;
  id?: string;
  name?: string;
  arguments?: string;
  argumentsFromStart?: boolean;
  value?: CanonicalPart;
}

// 【補足】1 つの応答候補（OpenAI の choice / Gemini の candidate。Anthropic は常に 1 候補）。
// parts は Map なので挿入順が保たれ、finalize() でその順に出力される。
// キーの例: 'text'、'tool:0'（OpenAI のツール呼び出し index）、'block:1'（Anthropic の content block index）、
// 'part:0:text'（Gemini のチャンク内パート位置 + type）、'part:0'（完成メッセージ）。
interface StreamCandidate {
  role: string;
  parts: Map<string, StreamPart>;
  finishReason?: string;
}

// 【補足】JSON Schema draft-07 で有効な type 名。Gemini の Type 列挙（'STRING' などの大文字）を
// 小文字に正規化したうえで、この集合に含まれるかを normalizeSchema() で検証する。
const DRAFT_07_TYPES = new Set([
  'array',
  'boolean',
  'integer',
  'null',
  'number',
  'object',
  'string',
]);
const debugLogger = createDebugLogger('GEN_AI_CONTENT');

// 【補足】unknown をプレーンなオブジェクト（null・配列を除く）として扱えるなら Record にして返す。
// 外部 API の応答は型が保証されないため、このファイルでは常にこうした実行時チェックを経由して読む。
function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

// 【補足】任意の値を JSON 互換の値へ変換する。変換できなければ undefined（＝その属性は記録しない）。
// - NaN / Infinity、関数、symbol、bigint などは失敗扱い。配列やオブジェクトの中に 1 つでも失敗があれば全体が失敗。
// - toJSON() を持つ値（Date など）は JSON.stringify と同様にその結果を使う。
// - オブジェクト内の undefined プロパティは JSON.stringify と同様にスキップする。
// - seen は「現在の再帰経路上にあるオブジェクト」。finally で外すので、同じオブジェクトが兄弟として
//   複数回現れるのは許容し、真の循環参照だけを検出して失敗にする。
// - Object.defineProperty を使うのは、'__proto__' のようなキーを通常代入するとプロトタイプが
//   書き換わってしまうのを避け、必ず自分自身のプロパティとして定義するため【推測】。
function jsonValue(
  value: unknown,
  seen: Set<object> = new Set(),
): JsonValue | undefined {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value !== 'object') return undefined;
  if (seen.has(value)) return undefined;
  seen.add(value);
  try {
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === 'function') {
      return jsonValue(toJSON.call(value), seen);
    }
    if (Array.isArray(value)) {
      const result: JsonValue[] = [];
      for (const item of value) {
        const converted = jsonValue(item, seen);
        if (converted === undefined) return undefined;
        result.push(converted);
      }
      return result;
    }
    const result: JsonObject = {};
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      const converted = jsonValue(item, seen);
      if (converted === undefined) return undefined;
      Object.defineProperty(result, key, {
        value: converted,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return result;
  } finally {
    seen.delete(value);
  }
}

// 【補足】MIME タイプから OTel のモダリティ（image / video / audio / document）を決める。
// 判定できない MIME タイプでは undefined を返し、呼び出し側（geminiPart）はそのパートを変換失敗とする。
function modality(mimeType: string | undefined): string | undefined {
  if (mimeType?.startsWith('image/')) return 'image';
  if (mimeType?.startsWith('video/')) return 'video';
  if (mimeType?.startsWith('audio/')) return 'audio';
  if (mimeType?.startsWith('text/') || mimeType?.startsWith('application/')) {
    return 'document';
  }
  return undefined;
}

function isDataUri(value: string): boolean {
  return /^data:/i.test(value);
}

// 【補足】data URI（例: "data:image/png;base64,iVBOR..."）を blob パートに変換する。
// base64 指定の無い data URI（URL エンコードされた生データ）は扱わず undefined を返す。
// 呼び出し側は「data URI なのに blob にできなかった」場合、そのパート全体を変換失敗とする。
// uri.slice(5, ...) の 5 は先頭の "data:" の文字数。
function dataUriBlob(
  uri: string,
  contentModality: string,
  fallbackMimeType: string | null,
): CanonicalPart | undefined {
  if (!isDataUri(uri)) return undefined;
  const separator = uri.indexOf(',');
  if (separator < 0) return undefined;
  const metadata = uri.slice(5, separator);
  const metadataParts = metadata.split(';');
  if (!metadataParts.slice(1).some((part) => part.toLowerCase() === 'base64')) {
    return undefined;
  }
  const mimeType = metadataParts[0] || fallbackMimeType;
  return {
    type: 'blob',
    mime_type: mimeType,
    modality: contentModality,
    content: uri.slice(separator + 1),
  };
}

function uriPart(
  uri: string,
  contentModality: string,
  mimeType: string | null = null,
): CanonicalPart {
  return {
    type: 'uri',
    mime_type: mimeType,
    modality: contentModality,
    uri,
  };
}

// 【補足】ツール呼び出しの引数を構造化する。OpenAI では arguments が JSON 文字列なのでパースを試み、
// 壊れた JSON（ストリーミングが途中で切れた等）の場合は文字列のまま記録する。
function parseArguments(value: unknown): JsonValue | undefined {
  if (typeof value !== 'string') return jsonValue(value);
  try {
    return jsonValue(JSON.parse(value));
  } catch {
    return value;
  }
}

// 【補足】既知の変換規則が無いパートを、type を保ったまま JSON 化して透過的に記録する
// （例: Anthropic の redacted_thinking、プロバイダー独自のパート）。type が無ければ変換失敗。
function genericPart(
  value: Record<string, unknown>,
): CanonicalPart | undefined {
  const type = string(value['type']);
  if (!type) return undefined;
  const converted = jsonValue(value);
  if (!converted || Array.isArray(converted) || typeof converted !== 'object') {
    return undefined;
  }
  return { ...converted, type };
}

// 【補足】OpenAI 互換形式（Chat Completions。一部 Responses API の input_text / output_text も）の
// コンテンツパートを正規化パートに変換する。主な対応:
// - 文字列 / text 系 → text、reasoning / thinking 系（DeepSeek・Qwen 等の拡張）→ reasoning
// - image_url / video_url → data URI なら blob、それ以外は uri
// - input_audio → blob（format が mp3 なら MIME は audio/mpeg）
// - file → file_id があれば file、file_data が data URI なら blob、スキーム付き URI なら uri、
//   それ以外は生の base64 とみなして blob
// - tool_result / tool_call_response → role: 'tool' 付きの tool_call_response
// 変換できない場合は undefined（呼び出し側でメッセージ全体を失敗扱いにする）。
function openAiPart(value: unknown): PartWithRole | undefined {
  if (typeof value === 'string') {
    return { part: { type: 'text', content: value } };
  }
  const item = record(value);
  if (!item) return undefined;
  const type = string(item['type']);
  if (type === 'text' || type === 'input_text' || type === 'output_text') {
    const content = string(item['text']) ?? string(item['content']);
    return content === undefined
      ? undefined
      : { part: { type: 'text', content } };
  }
  if (
    type === 'reasoning' ||
    type === 'thinking' ||
    type === 'reasoning_content'
  ) {
    const content = string(item['text']) ?? string(item['content']);
    return content === undefined
      ? undefined
      : { part: { type: 'reasoning', content } };
  }
  if (type === 'image_url') {
    const image = record(item['image_url']);
    const uri = string(image?.['url']) ?? string(item['image_url']);
    if (!uri) return undefined;
    const blob = dataUriBlob(uri, 'image', null);
    if (isDataUri(uri) && !blob) return undefined;
    return {
      part: blob ?? uriPart(uri, 'image'),
    };
  }
  if (type === 'video_url') {
    const video = record(item['video_url']);
    const uri = string(video?.['url']) ?? string(item['video_url']);
    if (!uri) return undefined;
    const blob = dataUriBlob(uri, 'video', null);
    if (isDataUri(uri) && !blob) return undefined;
    return {
      part: blob ?? uriPart(uri, 'video'),
    };
  }
  if (type === 'input_audio') {
    const audio = record(item['input_audio']);
    const content = string(audio?.['data']);
    if (content === undefined) return undefined;
    const format = string(audio?.['format']);
    const mimeType =
      format === 'mp3' ? 'audio/mpeg' : format ? `audio/${format}` : null;
    const blob = dataUriBlob(content, 'audio', mimeType);
    if (isDataUri(content) && !blob) return undefined;
    return {
      part: blob ?? {
        type: 'blob',
        mime_type: mimeType,
        modality: 'audio',
        content,
      },
    };
  }
  if (type === 'file') {
    const file = record(item['file']);
    const fileId = string(file?.['file_id']) ?? string(item['file_id']);
    if (fileId) {
      return {
        part: {
          type: 'file',
          mime_type: null,
          modality: 'document',
          file_id: fileId,
        },
      };
    }
    const fileData = string(file?.['file_data']) ?? string(item['file_data']);
    if (!fileData) return undefined;
    const blob = dataUriBlob(fileData, 'document', null);
    if (blob) return { part: blob };
    if (isDataUri(fileData)) return undefined;
    if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(fileData)) {
      return { part: uriPart(fileData, 'document') };
    }
    return {
      part: {
        type: 'blob',
        mime_type: null,
        modality: 'document',
        content: fileData,
      },
    };
  }
  if (type === 'tool_result' || type === 'tool_call_response') {
    const response = jsonValue(item['response'] ?? item['content']);
    if (response === undefined) return undefined;
    return {
      role: 'tool',
      part: {
        type: 'tool_call_response',
        ...(string(item['tool_call_id']) || string(item['id'])
          ? { id: string(item['tool_call_id']) ?? string(item['id'])! }
          : {}),
        response,
      },
    };
  }
  const part = genericPart(item);
  return part ? { part } : undefined;
}

// 【補足】Anthropic Messages API の content block を正規化パートに変換する。
// thinking → reasoning、tool_use → tool_call（input が引数）、tool_result → role: 'tool' 付きの
// tool_call_response、image / document は source.type が base64 なら blob、url なら uri。
// redacted_thinking（暗号化された思考内容）は中身を解釈できないので genericPart でそのまま記録する。
function anthropicPart(value: unknown): PartWithRole | undefined {
  if (typeof value === 'string') {
    return { part: { type: 'text', content: value } };
  }
  const item = record(value);
  if (!item) return undefined;
  const type = string(item['type']);
  if (type === 'text') {
    const content = string(item['text']);
    return content === undefined
      ? undefined
      : { part: { type: 'text', content } };
  }
  if (type === 'thinking') {
    const content = string(item['thinking']) ?? string(item['text']);
    return content === undefined
      ? undefined
      : { part: { type: 'reasoning', content } };
  }
  if (type === 'redacted_thinking') {
    const part = genericPart(item);
    return part ? { part } : undefined;
  }
  if (type === 'tool_use') {
    const name = string(item['name']);
    if (!name) return undefined;
    const argumentsValue = jsonValue(item['input']);
    return {
      part: {
        type: 'tool_call',
        ...(string(item['id']) ? { id: string(item['id'])! } : {}),
        name,
        ...(argumentsValue !== undefined ? { arguments: argumentsValue } : {}),
      },
    };
  }
  if (type === 'tool_result') {
    const response = jsonValue(item['content']);
    if (response === undefined) return undefined;
    return {
      role: 'tool',
      part: {
        type: 'tool_call_response',
        ...(string(item['tool_use_id'])
          ? { id: string(item['tool_use_id'])! }
          : {}),
        response,
      },
    };
  }
  if (type === 'image' || type === 'document') {
    const source = record(item['source']);
    const sourceType = string(source?.['type']);
    const mimeType = string(source?.['media_type']);
    const data = string(source?.['data']);
    if (sourceType === 'base64' && data !== undefined) {
      return {
        part: {
          type: 'blob',
          mime_type: mimeType ?? null,
          modality: type === 'image' ? 'image' : 'document',
          content: data,
        },
      };
    }
    const uri = string(source?.['url']);
    if (uri) {
      return {
        part: {
          type: 'uri',
          mime_type: mimeType ?? null,
          modality: type === 'image' ? 'image' : 'document',
          uri,
        },
      };
    }
  }
  const part = genericPart(item);
  return part ? { part } : undefined;
}

// 【補足】Gemini（@google/genai の Part 型）を正規化パートに変換する。
// text（thought: true なら reasoning）、functionCall → tool_call、functionResponse → tool_call_response、
// inlineData → blob、fileData → uri。MIME タイプからモダリティを決められないものや、
// どの既知フィールドも持たず明示的な type も無いパートは変換失敗（undefined）とする。
function geminiPart(value: unknown): PartWithRole | undefined {
  if (typeof value === 'string') {
    return { part: { type: 'text', content: value } };
  }
  const item = record(value);
  if (!item) return undefined;
  const text = string(item['text']);
  if (text !== undefined) {
    return {
      part: {
        type: item['thought'] === true ? 'reasoning' : 'text',
        content: text,
      },
    };
  }
  const call = record(item['functionCall']);
  if (call) {
    const name = string(call['name']);
    if (!name) return undefined;
    const argumentsValue = jsonValue(call['args']);
    return {
      part: {
        type: 'tool_call',
        ...(string(call['id']) ? { id: string(call['id'])! } : {}),
        name,
        ...(argumentsValue !== undefined ? { arguments: argumentsValue } : {}),
      },
    };
  }
  const response = record(item['functionResponse']);
  if (response) {
    const responseValue = jsonValue(response['response']);
    if (responseValue === undefined) return undefined;
    return {
      role: 'tool',
      part: {
        type: 'tool_call_response',
        ...(string(response['id']) ? { id: string(response['id'])! } : {}),
        response: responseValue,
      },
    };
  }
  const inlineData = record(item['inlineData']);
  if (inlineData) {
    const content = string(inlineData['data']);
    if (content === undefined) return undefined;
    const mimeType = string(inlineData['mimeType']);
    const contentModality = modality(mimeType);
    if (!contentModality) return undefined;
    return {
      part: {
        type: 'blob',
        mime_type: mimeType ?? null,
        modality: contentModality,
        content,
      },
    };
  }
  const fileData = record(item['fileData']);
  if (fileData) {
    const uri = string(fileData['fileUri']);
    if (!uri) return undefined;
    const mimeType = string(fileData['mimeType']);
    const contentModality = modality(mimeType);
    if (!contentModality) return undefined;
    return {
      part: {
        type: 'uri',
        mime_type: mimeType ?? null,
        modality: contentModality,
        uri,
      },
    };
  }
  const explicitType = string(item['type']);
  const part = explicitType ? genericPart(item) : undefined;
  return part ? { part } : undefined;
}

// 【補足】プロバイダー形式のメッセージ配列を正規化メッセージ（{ role, parts, name? }）の配列に変換する。
// convertPart はプロバイダー別のパート変換関数、roleMap はロール名の正規化
// （OpenAI の 'function' → 'tool'、Gemini の 'model' → 'assistant' など）。処理の流れ:
//   1. 文字列のメッセージは user のテキストメッセージとみなす。role が無いメッセージは失敗。
//   2. content（OpenAI / Anthropic）または parts（Gemini）を配列にそろえる。
//   3. メッセージ直下の reasoning_content 等（OpenAI 互換の拡張）を先頭の reasoning パートにする。
//   4. 各パートを変換し、パートが別ロール（tool）を要求したら flush() してメッセージを分割する。
//      例: Anthropic の user メッセージに tool_result と text が混在 → tool と user の 2 メッセージになる。
//   5. refusal / audio / tool_calls（OpenAI のアシスタント側ツール呼び出し）を追加する。
//   6. role が 'tool' でパートが全て text なら tool_call_response に置き換える
//      （OpenAI の tool メッセージは content が単なる文字列のため）。
//   7. 1 件も出力しなかったメッセージも parts: [] で出力し、メッセージ数を保つ。
// どこか 1 か所でも変換に失敗したら全体を undefined にする（不完全な会話履歴を記録しないため）。
function messages(
  values: unknown,
  convertPart: (value: unknown) => PartWithRole | undefined,
  roleMap: (role: string) => string,
): JsonObject[] | undefined {
  const items = Array.isArray(values) ? values : [values];
  const result: JsonObject[] = [];
  for (const value of items) {
    if (typeof value === 'string') {
      result.push({
        role: 'user',
        parts: [{ type: 'text', content: value }],
      });
      continue;
    }
    const message = record(value);
    const rawRole = string(message?.['role']);
    if (!message || !rawRole) return undefined;
    const role = roleMap(rawRole);
    const content = message['content'] ?? message['parts'];
    const rawParts =
      content === undefined || content === null
        ? []
        : Array.isArray(content)
          ? content
          : [content];
    let currentRole = role;
    let currentParts: CanonicalPart[] = [];
    let emitted = false;
    // 【補足】溜めたパートを 1 つのメッセージとして result に確定させるクロージャ。
    const flush = () => {
      if (currentParts.length === 0) return;
      result.push({
        role: currentRole,
        parts: currentParts,
        ...(string(message['name']) ? { name: string(message['name'])! } : {}),
      });
      currentParts = [];
      emitted = true;
    };
    const reasoning =
      string(message['reasoning_content']) ??
      string(message['reasoning']) ??
      string(message['thinking']);
    if (reasoning !== undefined) {
      currentParts.push({ type: 'reasoning', content: reasoning });
    }
    for (const rawPart of rawParts) {
      const converted = convertPart(rawPart);
      if (!converted) return undefined;
      const nextRole = converted.role ?? role;
      if (currentParts.length > 0 && nextRole !== currentRole) flush();
      currentRole = nextRole;
      currentParts.push(converted.part);
    }
    const refusal = string(message['refusal']);
    if (refusal !== undefined) {
      currentParts.push({ type: 'refusal', content: refusal });
    }
    const audio = record(message['audio']);
    if (audio) {
      const converted = record(jsonValue(audio));
      if (!converted) return undefined;
      currentParts.push({ ...converted, type: 'audio' });
    }
    if (Array.isArray(message['tool_calls'])) {
      if (currentParts.length > 0 && currentRole !== role) flush();
      currentRole = role;
      for (const value of message['tool_calls']) {
        const toolCall = record(value);
        const fn = record(toolCall?.['function']);
        const name = string(fn?.['name']);
        if (!toolCall || !fn || !name) return undefined;
        const argumentsValue = parseArguments(fn['arguments']);
        currentParts.push({
          type: 'tool_call',
          ...(string(toolCall['id']) ? { id: string(toolCall['id'])! } : {}),
          name,
          ...(argumentsValue !== undefined
            ? { arguments: argumentsValue }
            : {}),
        });
      }
    }
    if (
      role === 'tool' &&
      currentParts.length > 0 &&
      currentParts.every((part) => part.type === 'text')
    ) {
      currentParts = currentParts.map((part) => ({
        type: 'tool_call_response',
        ...(string(message['tool_call_id'])
          ? { id: string(message['tool_call_id'])! }
          : {}),
        response: part['content'] ?? null,
      }));
    }
    flush();
    if (!emitted) {
      result.push({
        role,
        parts: [],
        ...(string(message['name']) ? { name: string(message['name'])! } : {}),
      });
    }
  }
  return result;
}

// 【補足】システム指示（Anthropic の system、Gemini の config.systemInstruction）をパート配列に変換する。
// 文字列・単一パート・パート配列・{ parts: [...] } のいずれも受け付ける。
// ロール付きパート（tool_result 等）はシステム指示として不正なので失敗にする。
function systemParts(
  value: unknown,
  convertPart: (value: unknown) => PartWithRole | undefined,
): JsonObject[] | undefined {
  if (value === undefined || value === null) return undefined;
  const content = record(value)?.['parts'] ?? value;
  const values = Array.isArray(content) ? content : [content];
  const result: JsonObject[] = [];
  for (const item of values) {
    const part = convertPart(item);
    if (!part || part.role) return undefined;
    result.push(part.part);
  }
  return result;
}

// 【補足】キーの順序に依存しない比較用の正準文字列を作る（{a:1,b:2} と {b:2,a:1} が同じ文字列になる）。
// JSON Schema の enum に重複が無いか（hasUniqueValues）を判定するために使う。
function jsonIdentity(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map(jsonIdentity).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${jsonIdentity(value[key]!)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function hasUniqueValues(values: JsonValue[]): boolean {
  return new Set(values.map(jsonIdentity)).size === values.length;
}

function isValidRegex(value: string): boolean {
  try {
    new RegExp(value, 'u');
    return true;
  } catch {
    return false;
  }
}

// 【補足】JSON Schema の $id / $ref / $schema 用の URI 検証。空白・制御文字や不正な % エスケープを拒否し、
// URL として解析できるかを見る。allowReference が true なら相対参照（"#/definitions/x" 等）も許すため、
// ダミーのベース URL（example.invalid）を基準に解決する。
function isValidUri(value: string, allowReference: boolean): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  if (/%(?![0-9A-Fa-f]{2})/.test(value)) return false;
  try {
    new URL(value, allowReference ? 'https://example.invalid/' : undefined);
    return true;
  } catch {
    return false;
  }
}

// 【補足】ツールの parameters スキーマを JSON Schema draft-07 として検証・正規化する。
// - Gemini の大文字 type（'OBJECT' 等）を小文字に直す（converted は jsonValue が作った新しいコピーなので、
//   visit() がその場で書き換えても元のリクエストオブジェクトには影響しない）。
// - 各キーワードの型・値の妥当性を再帰的に検査し、1 か所でも不正なら undefined を返す。
//   その場合 definition() の parameters は undefined となり、compactUndefined() で取り除かれる
//   （ツール定義の name / description は残る）。
// 【推測】不正なスキーマを gen_ai.tool.definitions に出すと、トレースを受け取る下流側の検証で
// 属性全体が拒否されうるため、厳密に draft-07 準拠のものだけを残している。
function normalizeSchema(value: unknown): JsonValue | undefined {
  const converted = jsonValue(value);
  if (converted === undefined) return undefined;
  // 【補足】スキーマとして有効なのは boolean（true / false スキーマ）かオブジェクト。
  function visitSchema(schema: JsonValue): boolean {
    return (
      typeof schema === 'boolean' ||
      (schema !== null &&
        !Array.isArray(schema) &&
        typeof schema === 'object' &&
        visit(schema))
    );
  }
  function visit(item: JsonObject): boolean {
    const schemaType = item['type'];
    if (typeof schemaType === 'string') {
      const lower = schemaType.toLowerCase();
      if (!DRAFT_07_TYPES.has(lower)) return false;
      item['type'] = lower;
    } else if (Array.isArray(schemaType)) {
      if (schemaType.length === 0) return false;
      const normalized: string[] = [];
      for (const entry of schemaType) {
        if (typeof entry !== 'string') return false;
        const lower = entry.toLowerCase();
        if (!DRAFT_07_TYPES.has(lower)) return false;
        normalized.push(lower);
      }
      if (new Set(normalized).size !== normalized.length) return false;
      item['type'] = normalized;
    } else if (schemaType !== undefined) {
      return false;
    }

    for (const key of [
      '$comment',
      'title',
      'description',
      'format',
      'contentMediaType',
      'contentEncoding',
    ]) {
      if (item[key] !== undefined && typeof item[key] !== 'string')
        return false;
    }
    for (const key of ['readOnly', 'uniqueItems']) {
      if (item[key] !== undefined && typeof item[key] !== 'boolean') {
        return false;
      }
    }
    if (
      (item['$id'] !== undefined &&
        (typeof item['$id'] !== 'string' || !isValidUri(item['$id'], true))) ||
      (item['$ref'] !== undefined &&
        (typeof item['$ref'] !== 'string' ||
          !isValidUri(item['$ref'], true))) ||
      (item['$schema'] !== undefined &&
        (typeof item['$schema'] !== 'string' ||
          !isValidUri(item['$schema'], false))) ||
      (item['pattern'] !== undefined &&
        (typeof item['pattern'] !== 'string' || !isValidRegex(item['pattern'])))
    ) {
      return false;
    }
    if (item['examples'] !== undefined && !Array.isArray(item['examples'])) {
      return false;
    }
    for (const key of [
      'maximum',
      'exclusiveMaximum',
      'minimum',
      'exclusiveMinimum',
    ]) {
      if (item[key] !== undefined && typeof item[key] !== 'number')
        return false;
    }
    if (
      item['multipleOf'] !== undefined &&
      (typeof item['multipleOf'] !== 'number' || item['multipleOf'] <= 0)
    ) {
      return false;
    }
    for (const key of [
      'maxLength',
      'minLength',
      'maxItems',
      'minItems',
      'maxProperties',
      'minProperties',
    ]) {
      const count = item[key];
      if (
        count !== undefined &&
        (typeof count !== 'number' || !Number.isInteger(count) || count < 0)
      ) {
        return false;
      }
    }

    const required = item['required'];
    if (
      required !== undefined &&
      (!Array.isArray(required) ||
        !required.every((entry) => typeof entry === 'string') ||
        new Set(required).size !== required.length)
    ) {
      return false;
    }
    const enumValues = item['enum'];
    if (
      enumValues !== undefined &&
      (!Array.isArray(enumValues) ||
        enumValues.length === 0 ||
        !hasUniqueValues(enumValues))
    ) {
      return false;
    }

    for (const key of ['properties', 'patternProperties', 'definitions']) {
      const map = item[key];
      if (map === undefined) continue;
      if (!map || Array.isArray(map) || typeof map !== 'object') return false;
      if (
        key === 'patternProperties' &&
        !Object.keys(map).every(isValidRegex)
      ) {
        return false;
      }
      for (const schema of Object.values(map)) {
        if (!visitSchema(schema)) return false;
      }
    }

    for (const key of [
      'additionalProperties',
      'additionalItems',
      'contains',
      'propertyNames',
      'not',
      'if',
      'then',
      'else',
    ]) {
      const schema = item[key];
      if (schema !== undefined && !visitSchema(schema)) return false;
    }

    const items = item['items'];
    if (items !== undefined) {
      const schemas = Array.isArray(items) ? items : [items];
      if (schemas.length === 0 || !schemas.every(visitSchema)) return false;
    }

    for (const key of ['allOf', 'anyOf', 'oneOf']) {
      const schemas = item[key];
      if (schemas === undefined) continue;
      if (
        !Array.isArray(schemas) ||
        schemas.length === 0 ||
        !schemas.every(visitSchema)
      ) {
        return false;
      }
    }

    const dependencies = item['dependencies'];
    if (dependencies !== undefined) {
      if (
        !dependencies ||
        Array.isArray(dependencies) ||
        typeof dependencies !== 'object'
      ) {
        return false;
      }
      for (const dependency of Object.values(dependencies)) {
        if (Array.isArray(dependency)) {
          if (
            !dependency.every((entry) => typeof entry === 'string') ||
            new Set(dependency).size !== dependency.length
          ) {
            return false;
          }
        } else if (!visitSchema(dependency)) {
          return false;
        }
      }
    }
    return true;
  }
  return visitSchema(converted) ? converted : undefined;
}

// 【補足】ツール定義 1 件を { type, name, description?, parameters? } に組み立てる。type と name は必須。
function definition(
  type: unknown,
  name: unknown,
  description: unknown,
  parameters: unknown,
): JsonObject | undefined {
  if (typeof type !== 'string' || !type || typeof name !== 'string' || !name) {
    return undefined;
  }
  return {
    type,
    name,
    ...(typeof description === 'string' ? { description } : {}),
    ...(parameters !== undefined
      ? { parameters: normalizeSchema(parameters) }
      : {}),
  };
}

// 【補足】値が undefined のキー（スキーマ正規化に失敗した parameters など）を取り除く。
function compactUndefined(value: JsonObject): JsonObject {
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== undefined),
  ) as JsonObject;
}

// 【補足】OpenAI の tools 配列。type: 'function' は function.{name, description, parameters} を使い、
// それ以外（プロバイダー組み込みツール等）は type と name だけを記録する。
function openAiTools(value: unknown): JsonObject[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const result: JsonObject[] = [];
  for (const item of value) {
    const tool = record(item);
    if (!tool) return undefined;
    const type = string(tool['type']);
    const fn = record(tool['function']);
    const entry =
      type === 'function' && fn
        ? definition(
            'function',
            fn['name'],
            fn['description'],
            fn['parameters'],
          )
        : definition(type, tool['name'], undefined, undefined);
    if (!entry) return undefined;
    result.push(compactUndefined(entry));
  }
  return result;
}

// 【補足】Anthropic の tools 配列。スキーマは input_schema に入っている。
function anthropicTools(value: unknown): JsonObject[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const result: JsonObject[] = [];
  for (const item of value) {
    const tool = record(item);
    const entry = tool
      ? definition(
          'function',
          tool['name'],
          tool['description'],
          tool['input_schema'],
        )
      : undefined;
    if (!entry) return undefined;
    result.push(compactUndefined(entry));
  }
  return result;
}

// 【補足】Gemini の tools は [{ functionDeclarations: [...] }, ...] という入れ子構造なので平坦化する。
// functionDeclarations を持たないツール（googleSearch 等）が混ざっていれば全体を失敗にする。
// parameters と parametersJsonSchema の両方が指定されている場合はどちらが有効か曖昧なので、
// スキーマは記録しない（parameters を undefined にする）。
function llmTools(value: unknown): JsonObject[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const result: JsonObject[] = [];
  for (const wrapper of value) {
    const declarations = record(wrapper)?.['functionDeclarations'];
    if (!Array.isArray(declarations)) return undefined;
    for (const item of declarations) {
      const tool = record(item);
      const hasParameters = tool ? Object.hasOwn(tool, 'parameters') : false;
      const hasJsonSchema = tool
        ? Object.hasOwn(tool, 'parametersJsonSchema')
        : false;
      const parameters =
        hasParameters && hasJsonSchema
          ? undefined
          : hasJsonSchema
            ? tool?.['parametersJsonSchema']
            : tool?.['parameters'];
      const entry = tool
        ? definition('function', tool['name'], tool['description'], parameters)
        : undefined;
      if (!entry) return undefined;
      result.push(compactUndefined(entry));
    }
  }
  return result;
}

// 【補足】以下 3 つの extractXxxContent は、プロバイダー別リクエスト本文から入力メッセージ・
// システム指示・ツール定義を抽出する公開関数。gen-ai-request.ts の reportXxxRequest() が
// GenAiExchangeController.beginRequest() に渡し、captureContent が有効なときだけ呼ばれる。
// Object.hasOwn でキーの有無を確認し、キーが無ければ undefined（属性を付けない）にする。
// OpenAI 形式ではシステム指示は messages 内の system ロールとして入るため、systemInstructions は抽出しない。
export function extractOpenAiContent(request: object): GenAiContentAttributes {
  const value = request as Record<string, unknown>;
  return {
    inputMessages: Object.hasOwn(value, 'messages')
      ? messages(value['messages'], openAiPart, (role) =>
          role === 'function' ? 'tool' : role,
        )
      : undefined,
    toolDefinitions: Object.hasOwn(value, 'tools')
      ? openAiTools(value['tools'])
      : undefined,
  };
}

export function extractAnthropicContent(
  request: object,
): GenAiContentAttributes {
  const value = request as Record<string, unknown>;
  return {
    inputMessages: Object.hasOwn(value, 'messages')
      ? messages(value['messages'], anthropicPart, (role) => role)
      : undefined,
    systemInstructions: Object.hasOwn(value, 'system')
      ? systemParts(value['system'], anthropicPart)
      : undefined,
    toolDefinitions: Object.hasOwn(value, 'tools')
      ? anthropicTools(value['tools'])
      : undefined,
  };
}

// 【補足】Gemini（@google/genai の GenerateContentParameters）形式。システム指示とツールは config の下にある。
// llm-content-generator.ts 経由のリクエストのほか、detailed-span-attributes.ts からも呼ばれる。
export function extractLlmContent(request: object): GenAiContentAttributes {
  const value = request as Record<string, unknown>;
  const config = record(value['config']);
  return {
    inputMessages: Object.hasOwn(value, 'contents')
      ? messages(value['contents'], geminiPart, (role) =>
          role === 'model' ? 'assistant' : role,
        )
      : undefined,
    systemInstructions:
      config && Object.hasOwn(config, 'systemInstruction')
        ? systemParts(config['systemInstruction'], geminiPart)
        : undefined,
    toolDefinitions:
      config && Object.hasOwn(config, 'tools')
        ? llmTools(config['tools'])
        : undefined,
  };
}

// 【補足】値を JSON 文字列にしてスパン属性値として返す。長さが maxLength
// （設定 getTelemetrySensitiveSpanAttributeMaxLength() の値）を超えたら、途中で切り詰めた不正な JSON を
// 出すのではなく undefined を返して属性ごと省略する。requireObject が true ならオブジェクト以外（null・配列・プリミティブ）を拒否する。
export function stringifyGenAiJson(
  value: unknown,
  maxLength: number,
  requireObject = false,
): string | undefined {
  const converted = jsonValue(value);
  if (
    converted === undefined ||
    (requireObject &&
      (converted === null ||
        Array.isArray(converted) ||
        typeof converted !== 'object'))
  ) {
    return undefined;
  }
  try {
    const serialized = JSON.stringify(converted);
    return serialized.length <= maxLength ? serialized : undefined;
  } catch {
    return undefined;
  }
}

// 【補足】モデル応答（gen_ai.output.messages）を蓄積するクラス。1 回の API 試行（attempt）ごとに
// gen-ai-request.ts の GenAiExchangeController.newOutput() で生成され、recordXxx() で応答やチャンクを受け取り、
// finalize() で最終的な JSON 文字列を返す。
// - enabled（captureContent）が false でも finish reason は集計する（本文は記録しないが終了理由は記録する）。
// - overflow: 変換失敗や上限超過で本文の記録を断念した状態。以後パートは蓄積しない。
// - observedResponse: 一度でも応答を観測したか。観測していなければ出力属性は付けない。
// - explicitEmpty: choices / candidates が空配列で返ってきた。この場合は "[]" を記録する。
// - estimatedLength: 出力 JSON の推定長。初期値 2 は外側の "[]" の分。
// 【補足】TypeScript のコンストラクタ引数に private readonly を付けると、Java でいう
// 「フィールド宣言 + コンストラクタでの代入」を 1 行で書ける（パラメータプロパティ）。
export class GenAiOutputAccumulator {
  private candidates = new Map<number, StreamCandidate>();
  private overflow = false;
  private observedResponse = false;
  private explicitEmpty = false;
  private estimatedLength = 2;

  constructor(
    private readonly enabled: boolean,
    private readonly maxLength: number,
  ) {}

  // 【補足】候補 index 昇順の finish reason 一覧（例: ['stop'] / ['tool_calls']）。
  // GenAiExchangeController.finalize() 経由で loggingContentGenerator.ts に返され、ログ・スパンに使われる。
  get finishReasons(): string[] | undefined {
    const values = [...this.candidates.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, candidate]) => candidate.finishReason)
      .filter((value): value is string => value !== undefined);
    return values.length > 0 ? values : undefined;
  }

  // 【補足】OpenAI 互換の非ストリーミング応答（choices[].message）を記録する。
  // 候補の index は choice.index（安全な整数のときのみ）を優先し、無ければ配列内の位置を使う。
  recordOpenAiResponse(response: object): void {
    const choices = (response as Record<string, unknown>)['choices'];
    if (!Array.isArray(choices)) return;
    this.observedResponse = true;
    this.explicitEmpty = choices.length === 0;
    for (const [position, rawChoice] of choices.entries()) {
      const choice = record(rawChoice);
      if (!choice) {
        if (this.enabled) this.markOverflow();
        continue;
      }
      const index =
        typeof choice['index'] === 'number' &&
        Number.isSafeInteger(choice['index'])
          ? choice['index']
          : position;
      const candidate = this.candidate(index);
      const message = record(choice['message']);
      if (message && this.enabled) {
        const converted = messages([message], openAiPart, () => 'assistant');
        if (converted?.[0]) this.setComplete(index, converted[0]);
        else this.markOverflow();
      } else if (this.enabled) {
        this.markOverflow();
      }
      const finishReason = string(choice['finish_reason']);
      if (finishReason) candidate.finishReason = finishReason;
    }
  }

  // 【補足】OpenAI 互換のストリーミングチャンク（choices[].delta）を記録する。
  // - reasoning / content / refusal の断片はそれぞれ同名キーのパートに連結する。
  // - tool_calls の断片は tool_calls[].index ごとに 'tool:N' キーへ集約し、最初のチャンクで来る id / name と、
  //   以降のチャンクで少しずつ届く function.arguments（JSON 文字列の断片）を連結する。
  // - 追加するたびに reserve() で推定長を予約し、上限を超えたら overflow にして記録をやめる。
  // pipeline.ts（openaiContentGenerator）が reportOpenAiChunk() 経由で各チャンクごとに呼ぶ。
  recordOpenAiChunk(chunk: object): void {
    const choices = (chunk as Record<string, unknown>)['choices'];
    if (!Array.isArray(choices)) return;
    this.observedResponse = true;
    if (choices.length === 0 && this.candidates.size === 0) {
      this.explicitEmpty = true;
    }
    for (const [position, rawChoice] of choices.entries()) {
      const choice = record(rawChoice);
      if (!choice) {
        if (this.enabled) this.markOverflow();
        continue;
      }
      const index =
        typeof choice['index'] === 'number' &&
        Number.isSafeInteger(choice['index'])
          ? choice['index']
          : position;
      const candidate = this.candidate(index);
      const delta = record(choice['delta']);
      const reasoning =
        string(delta?.['reasoning_content']) ??
        string(delta?.['reasoning']) ??
        string(delta?.['thinking']);
      if (reasoning !== undefined) {
        this.append(candidate, 'reasoning', 'reasoning', reasoning);
      }
      const content = string(delta?.['content']);
      if (content !== undefined) {
        this.append(candidate, 'text', 'text', content);
      }
      const refusal = string(delta?.['refusal']);
      if (refusal !== undefined) {
        this.append(candidate, 'refusal', 'refusal', refusal);
      }
      const audio = record(delta?.['audio']);
      if (audio) {
        const converted = record(jsonValue(audio));
        if (converted) {
          this.setValue(candidate, 'audio', {
            ...converted,
            type: 'audio',
          });
        } else {
          this.markOverflow();
        }
      }
      const toolCalls = delta?.['tool_calls'];
      if (Array.isArray(toolCalls)) {
        for (const [toolPosition, rawToolCall] of toolCalls.entries()) {
          const toolCall = record(rawToolCall);
          if (!toolCall) {
            this.markOverflow();
            continue;
          }
          const toolIndex =
            typeof toolCall['index'] === 'number' &&
            Number.isSafeInteger(toolCall['index'])
              ? toolCall['index']
              : toolPosition;
          const key = `tool:${toolIndex}`;
          const fn = record(toolCall['function']);
          const existing = candidate.parts.get(key);
          const part = existing ?? {
            type: 'tool_call' as const,
          };
          if (
            !existing &&
            !this.reserve(JSON.stringify({ type: 'tool_call' }).length)
          ) {
            continue;
          }
          const id = string(toolCall['id']);
          if (
            id !== undefined &&
            id !== part.id &&
            !this.reserve(id.length - (part.id?.length ?? 0))
          ) {
            continue;
          }
          const name = string(fn?.['name']);
          if (
            name !== undefined &&
            name !== part.name &&
            !this.reserve(name.length - (part.name?.length ?? 0))
          ) {
            continue;
          }
          part.id = id ?? part.id;
          part.name = name ?? part.name;
          const argumentsFragment = string(fn?.['arguments']);
          if (argumentsFragment !== undefined) {
            const next = (part.arguments ?? '') + argumentsFragment;
            if (!this.reserve(argumentsFragment.length)) continue;
            part.arguments = next;
          }
          candidate.parts.set(key, part);
        }
      }
      const finishReason = string(choice['finish_reason']);
      if (finishReason) candidate.finishReason = finishReason;
    }
  }

  // 【補足】Anthropic の非ストリーミング応答。候補は常に 1 つ（index 0）で、stop_reason が finish reason。
  recordAnthropicResponse(response: object): void {
    this.observedResponse = true;
    const value = response as Record<string, unknown>;
    const candidate = this.candidate(0);
    const content = value['content'];
    if (Array.isArray(content) && this.enabled) {
      const parts: CanonicalPart[] = [];
      for (const item of content) {
        const converted = anthropicPart(item);
        if (!converted || converted.role) {
          this.markOverflow();
          break;
        }
        parts.push(converted.part);
      }
      if (!this.overflow) {
        this.setComplete(0, { role: 'assistant', parts });
      }
    } else if (this.enabled) {
      this.markOverflow();
    }
    const finishReason = string(value['stop_reason']);
    if (finishReason) candidate.finishReason = finishReason;
  }

  // 【補足】Anthropic のストリーミング（SSE）イベントを記録する。処理するのは message_start /
  // content_block_start / content_block_delta / message_delta のみで、content_block_stop・message_stop・ping は無視。
  // - ここでの index は「content block の番号」で、候補番号ではない（候補は常に 0）。'block:N' キーに対応付ける。
  // - tool_use ブロックは content_block_start で id / name / 初期 input を受け取り、input_json_delta の
  //   partial_json を連結して引数を組み立てる（初期 input は最初の delta で置き換える。argumentsFromStart 参照）。
  // - signature_delta は思考ブロックの署名で本文ではないため記録しない。
  // - message_delta の stop_reason が finish reason になる。
  recordAnthropicEvent(event: object): void {
    const value = event as Record<string, unknown>;
    const type = string(value['type']);
    if (
      type !== 'message_start' &&
      type !== 'content_block_start' &&
      type !== 'content_block_delta' &&
      type !== 'message_delta'
    ) {
      return;
    }
    this.observedResponse = true;
    const index =
      typeof value['index'] === 'number' && Number.isSafeInteger(value['index'])
        ? value['index']
        : 0;
    const candidate = this.candidate(0);
    if (type === 'content_block_start') {
      const block = record(value['content_block']);
      const blockType = string(block?.['type']);
      if (blockType === 'text') {
        this.append(
          candidate,
          `block:${index}`,
          'text',
          string(block?.['text']),
        );
      } else if (blockType === 'thinking') {
        this.append(
          candidate,
          `block:${index}`,
          'reasoning',
          string(block?.['thinking']) ?? string(block?.['data']),
        );
      } else if (blockType === 'redacted_thinking' && block) {
        const converted = anthropicPart(block);
        if (converted && !converted.role) {
          this.setValue(candidate, `block:${index}`, converted.part);
        } else {
          this.markOverflow();
        }
      } else if (blockType === 'tool_use') {
        if (!this.reserve(JSON.stringify({ type: 'tool_call' }).length)) return;
        const id = string(block?.['id']);
        const name = string(block?.['name']);
        if (!this.reserve((id?.length ?? 0) + (name?.length ?? 0))) return;
        const hasInput = block ? Object.hasOwn(block, 'input') : false;
        const input = hasInput ? jsonValue(block?.['input']) : undefined;
        if (hasInput && input === undefined) {
          this.markOverflow();
          return;
        }
        const initialArguments =
          input === undefined ? undefined : JSON.stringify(input);
        if (
          initialArguments !== undefined &&
          !this.reserve(initialArguments.length)
        ) {
          return;
        }
        candidate.parts.set(`block:${index}`, {
          type: 'tool_call',
          id,
          name,
          arguments: initialArguments,
          argumentsFromStart: initialArguments !== undefined,
        });
      } else if (blockType && block) {
        const converted = anthropicPart(block);
        if (converted && !converted.role) {
          this.setValue(candidate, `block:${index}`, converted.part);
        } else {
          this.markOverflow();
        }
      }
    } else if (type === 'content_block_delta') {
      const delta = record(value['delta']);
      const deltaType = string(delta?.['type']);
      if (deltaType === 'text_delta') {
        this.append(
          candidate,
          `block:${index}`,
          'text',
          string(delta?.['text']),
        );
      } else if (
        deltaType === 'thinking_delta' ||
        deltaType === 'signature_delta'
      ) {
        if (deltaType === 'thinking_delta') {
          this.append(
            candidate,
            `block:${index}`,
            'reasoning',
            string(delta?.['thinking']),
          );
        }
      } else if (deltaType === 'input_json_delta') {
        const part = candidate.parts.get(`block:${index}`);
        const fragment = string(delta?.['partial_json']);
        if (part?.type === 'tool_call' && fragment !== undefined) {
          const replacedLength = part.argumentsFromStart
            ? (part.arguments?.length ?? 0)
            : 0;
          if (this.reserve(fragment.length - replacedLength)) {
            if (part.argumentsFromStart) {
              part.arguments = '';
              part.argumentsFromStart = false;
            }
            part.arguments = (part.arguments ?? '') + fragment;
          }
        }
      }
    } else if (type === 'message_delta') {
      const delta = record(value['delta']);
      const finishReason = string(delta?.['stop_reason']);
      if (finishReason) candidate.finishReason = finishReason;
    }
  }

  // 【補足】Gemini 形式の非ストリーミング応答（candidates[].content）。content が無い候補は
  // 空パートの assistant メッセージとして記録する（安全フィルタで本文が無い場合など【推測】）。
  recordLlmResponse(response: object): void {
    const candidates = (response as Record<string, unknown>)['candidates'];
    if (!Array.isArray(candidates)) return;
    this.observedResponse = true;
    this.explicitEmpty = candidates.length === 0;
    for (const [position, rawCandidate] of candidates.entries()) {
      const candidate = record(rawCandidate);
      if (!candidate) {
        if (this.enabled) this.markOverflow();
        continue;
      }
      const index =
        typeof candidate['index'] === 'number' &&
        Number.isSafeInteger(candidate['index'])
          ? candidate['index']
          : position;
      const outputCandidate = this.candidate(index);
      const content = record(candidate['content']);
      if (content && this.enabled) {
        const converted = messages([content], geminiPart, (role) =>
          role === 'model' ? 'assistant' : role,
        );
        if (converted?.[0]) this.setComplete(index, converted[0]);
        else this.markOverflow();
      } else if (this.enabled) {
        this.setComplete(index, { role: 'assistant', parts: [] });
      }
      const finishReason = string(candidate['finishReason']);
      if (finishReason) outputCandidate.finishReason = finishReason;
    }
  }

  // 【補足】Gemini 形式のストリーミングチャンク。チャンク内のパート位置と type を組み合わせたキー
  // （例: 'part:0:text'）に text / reasoning を連結し、それ以外のパート（関数呼び出し等）は値として置く。
  // 通常は各チャンクの parts[0] にテキスト断片が入るため、同じキーに連結されて 1 つのテキストになる。
  recordLlmChunk(chunk: object): void {
    const candidates = (chunk as Record<string, unknown>)['candidates'];
    if (!Array.isArray(candidates)) return;
    this.observedResponse = true;
    if (candidates.length === 0 && this.candidates.size === 0) {
      this.explicitEmpty = true;
    }
    for (const [position, rawCandidate] of candidates.entries()) {
      const value = record(rawCandidate);
      if (!value) {
        if (this.enabled) this.markOverflow();
        continue;
      }
      const index =
        typeof value['index'] === 'number' &&
        Number.isSafeInteger(value['index'])
          ? value['index']
          : position;
      const candidate = this.candidate(index);
      const content = record(value['content']);
      const role = string(content?.['role']);
      if (role) candidate.role = role === 'model' ? 'assistant' : role;
      const parts = content?.['parts'];
      if (Array.isArray(parts) && this.enabled && !this.overflow) {
        for (const [partIndex, rawPart] of parts.entries()) {
          const converted = geminiPart(rawPart);
          if (!converted || converted.role) {
            this.markOverflow();
            break;
          }
          const part = converted.part;
          const type = string(part['type']);
          const key = `part:${partIndex}:${type ?? 'unknown'}`;
          if (type === 'text' || type === 'reasoning') {
            this.append(candidate, key, type, string(part['content']) ?? '');
          } else {
            this.setValue(candidate, key, part);
          }
        }
      }
      const finishReason = string(value['finishReason']);
      if (finishReason) candidate.finishReason = finishReason;
    }
  }

  // 【補足】蓄積した内容から gen_ai.output.messages の JSON 文字列を作る。
  // - success が false（エラー・キャンセル）なら、finish reason の無い候補に 'error' を設定する。
  // - 無効 / overflow / 応答未観測なら undefined（属性なし）。
  // - finish reason の無い候補が 1 つでもあれば、途中で途切れた不完全な出力とみなして全体を省略する。
  // - tool_call の引数文字列はここで初めて parseArguments() で JSON として解釈する。
  finalize(success: boolean): string | undefined {
    if (!success) {
      for (const candidate of this.candidates.values()) {
        candidate.finishReason ??= 'error';
      }
    }
    if (!this.enabled || this.overflow || !this.observedResponse) {
      return undefined;
    }
    if (this.explicitEmpty && this.candidates.size === 0) {
      return stringifyGenAiJson([], this.maxLength);
    }
    const output: JsonObject[] = [];
    for (const [, candidate] of [...this.candidates.entries()].sort(
      ([left], [right]) => left - right,
    )) {
      const finishReason = candidate.finishReason;
      if (!finishReason) {
        debugLogger.debug(
          'Omitting GenAI output messages because a candidate has no finish reason',
        );
        return undefined;
      }
      const parts: CanonicalPart[] = [];
      for (const part of candidate.parts.values()) {
        if (part.value) {
          parts.push(part.value);
          continue;
        }
        if (part.type === 'tool_call') {
          if (!part.name) return undefined;
          const argumentsValue =
            part.arguments === undefined
              ? undefined
              : parseArguments(part.arguments);
          parts.push({
            type: 'tool_call',
            ...(part.id ? { id: part.id } : {}),
            name: part.name,
            ...(argumentsValue !== undefined
              ? { arguments: argumentsValue }
              : {}),
          });
        } else {
          parts.push({
            type: part.type,
            content: part.content ?? '',
          });
        }
      }
      output.push({
        role: candidate.role,
        parts,
        finish_reason: finishReason,
      });
    }
    return stringifyGenAiJson(output, this.maxLength);
  }

  // 【補足】変換中に例外が出たとき、gen-ai-request.ts の GenAiExchangeController.record() から呼ばれ、
  // 蓄積中の本文を破棄する（finish reason は残る）。
  discardContent(): void {
    this.markOverflow();
  }

  // 【補足】index の候補を取得し、無ければ新規作成する（get-or-create）。
  private candidate(index: number): StreamCandidate {
    let candidate = this.candidates.get(index);
    if (!candidate) {
      candidate = { role: 'assistant', parts: new Map() };
      this.candidates.set(index, candidate);
    }
    return candidate;
  }

  // 【補足】非ストリーミング応答で得た完成済みメッセージを、ストリーミングと同じ StreamPart 形式に
  // 戻して格納する（finalize() の処理をストリーミング / 非ストリーミングで共通化するため）。
  // tool_call の引数は一旦 JSON 文字列に戻し、finalize() で再びパースされる。
  // 最後にメッセージ全体のシリアライズ長を検査し、上限超過なら overflow にする。
  private setComplete(index: number, message: JsonObject): void {
    const candidate = this.candidate(index);
    candidate.role = string(message['role']) ?? 'assistant';
    candidate.parts.clear();
    const parts = message['parts'];
    if (!Array.isArray(parts)) {
      this.markOverflow();
      return;
    }
    for (const [partIndex, value] of parts.entries()) {
      const part = record(value);
      const type = string(part?.['type']);
      if (!part || !type) {
        this.markOverflow();
        return;
      }
      if (type === 'text' || type === 'reasoning') {
        candidate.parts.set(`part:${partIndex}`, {
          type,
          content: string(part['content']) ?? '',
        });
      } else if (type === 'tool_call') {
        candidate.parts.set(`part:${partIndex}`, {
          type: 'tool_call',
          id: string(part['id']),
          name: string(part['name']),
          arguments:
            part['arguments'] === undefined
              ? undefined
              : JSON.stringify(part['arguments']),
        });
      } else {
        candidate.parts.set(`part:${partIndex}`, {
          type,
          value: part as CanonicalPart,
        });
      }
    }
    const serialized = stringifyGenAiJson(message, this.maxLength);
    if (serialized === undefined) this.markOverflow();
  }

  // 【補足】テキスト系の断片を key のパートに連結する。既存パートと type が食い違うのは想定外の
  // ストリームなので overflow にする。新規パートなら {"type":..,"content":""} の分の長さも予約する。
  private append(
    candidate: StreamCandidate,
    key: string,
    type: 'text' | 'reasoning' | 'refusal',
    fragment: string | undefined,
  ): void {
    if (fragment === undefined || !this.enabled || this.overflow) return;
    const part = candidate.parts.get(key);
    if (part && part.type !== type) {
      this.markOverflow();
      return;
    }
    const newPartLength = part
      ? 0
      : JSON.stringify({ type, content: '' }).length;
    if (!this.reserve(fragment.length + newPartLength)) return;
    if (part) {
      part.content = (part.content ?? '') + fragment;
    } else {
      candidate.parts.set(key, { type, content: fragment });
    }
  }

  // 【補足】完成済みパートを key に置く。同じ key の既存値を置き換える場合は差分の長さだけ予約する。
  private setValue(
    candidate: StreamCandidate,
    key: string,
    value: CanonicalPart,
  ): void {
    const previous = candidate.parts.get(key)?.value;
    const previousLength = previous ? JSON.stringify(previous).length : 0;
    if (this.reserve(JSON.stringify(value).length - previousLength)) {
      candidate.parts.set(key, { type: value.type, value });
    }
  }

  private reserve(length: number): boolean {
    if (!this.enabled || this.overflow) return false;
    // This is a cheap lower-bound memory guard. finalize() applies the exact
    // compact-JSON length limit, including string escaping.
    //
    // 日本語
    // これは低コストな「下限見積もり」によるメモリ保護である。正確な（空白なし JSON の）長さ制限は、
    // 文字列のエスケープも含めて finalize() で適用する。
    // 【補足】ストリーミングで巨大な応答を無制限にメモリへ溜め込まないよう、追加のたびに推定長を加算し、
    // 上限を超えた時点で overflow にして以後の蓄積を止める。
    this.estimatedLength += length;
    if (this.estimatedLength <= this.maxLength) return true;
    this.markOverflow();
    return false;
  }

  // 【補足】本文の記録を断念し、蓄積済みパートを破棄してメモリを解放する（finishReason は保持する）。
  private markOverflow(): void {
    this.overflow = true;
    for (const candidate of this.candidates.values()) candidate.parts.clear();
  }
}
