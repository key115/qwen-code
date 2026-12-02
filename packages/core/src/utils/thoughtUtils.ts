/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { GenerateContentResponse, Part } from '@google/genai';

// 【補足】このファイルの役割: LLM の「思考（thinking / reasoning）」出力を扱うユーティリティ。
//   1. 思考テキストから UI 表示用の要約（太字の件名 + 説明）を取り出す（parseThought / getThoughtSummary）。
//      呼び出し元: packages/core/src/agents/runtime/agent-core.ts、core/turn.ts など。
//   2. OpenAI Responses API 由来の推論 Part に目印を付ける/判定する
//      （packages/core/src/core/openaiResponsesContentGenerator/responses-converter.ts が作成）。
//   3. Part.thoughtSignature に格納された Responses API の推論再送用ペイロード（JSON）を解析・判定する。
//      これにより、別プロバイダー（Anthropic / Gemini）へ送る際に OpenAI 固有の署名を除外できる
//      （packages/core/src/core/llm-chat.ts、anthropicContentGenerator/converter.ts が利用）。

// 【補足】思考の要約。subject は `**件名**` 部分、description はそれ以外の本文。
export type ThoughtSummary = {
  subject: string;
  description: string;
};

const START_DELIMITER = '**';
const END_DELIMITER = '**';
// 【補足】Symbol は一意なプロパティキーを作る仕組み（文字列キーと衝突せず、JSON.stringify にも出ない）。
// OpenAI Responses API の推論 Part であることを示す「隠し目印」として使う。
const OPENAI_REASONING_THOUGHT_MARKER = Symbol('openaiReasoningThought');

// 【補足】Part に目印プロパティ（Symbol キー）を追加した交差型。
type OpenAIReasoningThoughtPart = Part & {
  [OPENAI_REASONING_THOUGHT_MARKER]?: true;
};

// 【補足】OpenAI の推論テキストから thought: true の Part を作り、Object.defineProperty で目印を付ける。
// defineProperty で定義したプロパティは既定で列挙不可（enumerable: false）なので、
// スプレッドや JSON 化ではコピーされない（下の isOpenAIReasoningThoughtPart の注意書きの理由）。
export function createOpenAIReasoningThoughtPart(text: string): Part {
  const part: OpenAIReasoningThoughtPart = { text, thought: true };
  Object.defineProperty(part, OPENAI_REASONING_THOUGHT_MARKER, {
    value: true,
  });
  return part;
}

/**
 * @remarks The marker is stored on the original Part object and does not
 * survive cloning, spreading, or JSON serialization.
 *
 * 日本語
 * 注意: 目印は元の Part オブジェクトに保存されており、複製・スプレッド・JSON シリアライズでは引き継がれない。
 * 【補足】Part が OpenAI Responses API 由来の推論 Part（目印付き）かどうかを判定する。
 */
export function isOpenAIReasoningThoughtPart(part: Part): boolean {
  return Boolean(
    (part as OpenAIReasoningThoughtPart)[OPENAI_REASONING_THOUGHT_MARKER],
  );
}

// 【補足】thoughtSignature に入る JSON の 2 形態（判別可能なユニオン型）:
// 暗号化された推論内容を持つ形、または平文の推論再送であることを示す形。
export type ResponsesReasoningSignaturePayload =
  | { id: string; encrypted_content: string }
  | { id: string; plaintext: true };

/**
 * Parses the OpenAI Responses reasoning-replay payload that
 * `openaiResponsesContentGenerator` stashes in the shared
 * `Part.thoughtSignature` field: either `JSON.stringify({ id, encrypted_content })`
 * (encrypted replay) or `JSON.stringify({ id, plaintext: true })` (verified
 * plaintext replay on endpoints without encrypted reasoning blobs).
 *
 * Shared by `isResponsesReasoningSignature` and `responses-converter.ts` so
 * foreign-wire recognition and Responses replay decoding never drift.
 * See https://github.com/QwenLM/qwen-code/issues/9453
 *
 * 日本語
 * `openaiResponsesContentGenerator` が共有フィールド `Part.thoughtSignature` に格納する、
 * OpenAI Responses API の推論再送（reasoning replay）ペイロードを解析する。形式は
 * `JSON.stringify({ id, encrypted_content })`（暗号化された推論の再送）または
 * `JSON.stringify({ id, plaintext: true })`（暗号化推論データを持たないエンドポイントでの、検証済み平文の再送）。
 *
 * `isResponsesReasoningSignature` と `responses-converter.ts` の両方で共有し、他プロバイダー向け通信での
 * 識別と Responses の再送デコードが食い違わないようにしている。
 * https://github.com/QwenLM/qwen-code/issues/9453 を参照。
 *
 * 【補足】文字列でない、`{` で始まらない、JSON として不正、id が文字列でない、のいずれかなら undefined。
 * `'id' in payload` は in 演算子による型の絞り込み（narrowing）で、以降 payload.id にアクセスできる。
 */
export function parseResponsesReasoningSignature(
  signature: unknown,
): ResponsesReasoningSignaturePayload | undefined {
  if (typeof signature !== 'string') return undefined;
  if (!signature.trimStart().startsWith('{')) return undefined;
  try {
    const payload: unknown = JSON.parse(signature);
    if (
      payload === null ||
      typeof payload !== 'object' ||
      !('id' in payload) ||
      typeof payload.id !== 'string'
    ) {
      return undefined;
    }
    if (
      'encrypted_content' in payload &&
      typeof payload.encrypted_content === 'string'
    ) {
      return { id: payload.id, encrypted_content: payload.encrypted_content };
    }
    if ('plaintext' in payload && payload.plaintext === true) {
      return { id: payload.id, plaintext: true };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Recognizes the OpenAI Responses reasoning-replay payload stashed in
 * `Part.thoughtSignature`. A native Anthropic `thinking.signature` or Gemini
 * `thoughtSignature` is an opaque token that never takes this JSON shape, so
 * recognizing the payload keeps it off foreign wires without risking native
 * signatures.
 *
 * 日本語
 * `Part.thoughtSignature` に格納された OpenAI Responses の推論再送ペイロードかどうかを識別する。
 * Anthropic ネイティブの `thinking.signature` や Gemini の `thoughtSignature` は不透明なトークンで、
 * この JSON 形式になることはない。そのためペイロードを識別することで、ネイティブの署名を誤って
 * 除外する危険なしに、OpenAI 用ペイロードを他プロバイダーへの通信に載せないようにできる。
 */
export function isResponsesReasoningSignature(signature: unknown): boolean {
  return parseResponsesReasoningSignature(signature) !== undefined;
}

/**
 * Parses a raw thought string into a structured ThoughtSummary object.
 *
 * Thoughts are expected to have a bold "subject" part enclosed in double
 * asterisks (e.g., **Subject**). The rest of the string is considered
 * the description. This function only parses the first valid subject found.
 *
 * @param rawText The raw text of the thought.
 * @returns A ThoughtSummary object. If no valid subject is found, the entire
 * string is treated as the description.
 *
 * 日本語
 * 生の思考文字列を構造化された ThoughtSummary オブジェクトに解析する。
 *
 * 思考には、二重アスタリスクで囲まれた太字の「件名」部分（例: **Subject**）があることを想定している。
 * 残りの文字列は説明とみなす。この関数は最初に見つかった有効な件名だけを解析する。
 *
 * rawText: 思考の生テキスト
 * 戻り値: ThoughtSummary オブジェクト。有効な件名が見つからなければ文字列全体を説明として扱う。
 *
 * 【補足】例: "前置き **Analyzing code** 本文" → subject: "Analyzing code", description: "前置き  本文" を trim したもの。
 * UI のスピナー横に「いま何を考えているか」の件名を表示するために使われる。
 */
export function parseThought(rawText: string): ThoughtSummary {
  const startIndex = rawText.indexOf(START_DELIMITER);
  if (startIndex === -1) {
    // No start delimiter found, the whole text is the description.
    // 開始区切りが無いので、テキスト全体が説明となる。
    return { subject: '', description: rawText };
  }

  const endIndex = rawText.indexOf(
    END_DELIMITER,
    startIndex + START_DELIMITER.length,
  );
  if (endIndex === -1) {
    // Start delimiter found but no end delimiter, so it's not a valid subject.
    // Treat the entire string as the description.
    // 開始区切りはあるが終了区切りが無いので、有効な件名ではない。文字列全体を説明として扱う。
    return { subject: '', description: rawText };
  }

  const subject = rawText
    .substring(startIndex + START_DELIMITER.length, endIndex)
    .trim();

  // The description is everything before the start delimiter and after the end delimiter.
  // 説明は、開始区切りより前と終了区切りより後のすべてを連結したもの。
  const description = (
    rawText.substring(0, startIndex) +
    rawText.substring(endIndex + END_DELIMITER.length)
  ).trim();

  return { subject, description };
}

/** The text of a response's thought parts, joined as the model sent it. （応答のうち思考 Part のテキストを、モデルが送った順にそのまま連結したもの。最初の候補（candidates[0]）のみ対象） */
export function getThoughtText(response: GenerateContentResponse): string {
  return (response.candidates?.[0]?.content?.parts ?? [])
    .filter((part) => part.thought)
    .map((part) => part.text ?? '')
    .join('');
}

/** `thoughtText` is the response's `getThoughtText`, when already read. （`thoughtText` は、既に読み取り済みの場合の、その応答の `getThoughtText` の結果） */
// 【補足】思考の要約を返す（思考が無ければ null）。OpenAI Responses の推論 Part を含む場合は、
// `**件名**` 形式を前提としないため件名を空にして全文を説明とする。引数の既定値に関数呼び出しを書けるのは
// TS/JS の特徴（呼び出し時に毎回評価される）。
export function getThoughtSummary(
  response: GenerateContentResponse,
  thoughtText = getThoughtText(response),
): ThoughtSummary | null {
  if (!thoughtText) {
    return null;
  }

  const parts = response.candidates?.[0]?.content?.parts ?? [];
  if (
    parts.some((part) => part.thought && isOpenAIReasoningThoughtPart(part))
  ) {
    return { subject: '', description: thoughtText };
  }

  return parseThought(thoughtText);
}
