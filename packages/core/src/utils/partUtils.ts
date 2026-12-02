/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Gemini 形式のメッセージ部品（Part / PartListUnion）を扱う汎用ユーティリティ。
// 文字列化（ログ・表示用）、応答テキストの抽出、テキスト部分の変換、プロンプトへのテキスト追記・前置など。
// 【補足】PartListUnion は「文字列 | Part | (文字列 | Part) の配列」のユニオン型で、
// API が様々な形の入力を受け付けるため、各関数の冒頭でまず形を判別している。
// コアの多くの箇所（core/client.ts、CLI のプロンプト処理等）から使われる共通部品。

import type {
  GenerateContentResponse,
  PartListUnion,
  Part,
  PartUnion,
} from '@google/genai';

/**
 * Converts a PartListUnion into a string.
 * If verbose is true, includes summary representations of non-text parts.
 *
 * 日本語
 * PartListUnion を文字列に変換する。
 * verbose が true の場合、テキスト以外の部品も要約表現（例: `[Function Call: name]`）で含める。
 * 【補足】verbose でなければテキスト以外の部品は空文字になる。配列は再帰的に処理して連結する。
 */
export function partToString(
  value: PartListUnion,
  options?: { verbose?: boolean },
): string {
  if (!value) {
    return '';
  }
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((part) => partToString(part, options)).join('');
  }

  // Cast to Part, assuming it might contain project-specific fields
  // プロジェクト固有のフィールドを含むかもしれない前提で Part にキャストする
  const part = value as Part & {
    videoMetadata?: unknown;
    codeExecutionResult?: unknown;
    executableCode?: unknown;
  };

  if (options?.verbose) {
    if (part.videoMetadata !== undefined) {
      return `[Video Metadata]`;
    }
    // `thought` is a boolean flag and the reasoning itself is in `part.text` --
    // that is what `createOpenAIReasoningThoughtPart` builds and what every
    // other consumer reads. Interpolating the flag rendered every thought as
    // the literal `[Thought: true]`, dropping the reasoning entirely, and
    // testing `!== undefined` also caught a part carrying `thought: false`,
    // which is an ordinary part and should render as its own text.
    // `thought` は真偽値のフラグで、推論内容そのものは `part.text` にある。
    // `createOpenAIReasoningThoughtPart` がそう組み立てており、他の利用者も皆そこを読む。
    // フラグを埋め込むと、すべての思考が文字どおり `[Thought: true]` と表示され推論内容が完全に失われていた。
    // また `!== undefined` で判定すると `thought: false` の部品まで拾ってしまうが、それは普通の部品であり
    // 自身のテキストとして表示すべき。
    if (part.thought) {
      return part.text ? `[Thought: ${part.text}]` : `[Thought]`;
    }
    if (part.codeExecutionResult !== undefined) {
      return `[Code Execution Result]`;
    }
    if (part.executableCode !== undefined) {
      return `[Executable Code]`;
    }

    // Standard Part fields
    // 標準の Part フィールド
    if (part.fileData !== undefined) {
      return `[File Data]`;
    }
    if (part.functionCall !== undefined) {
      return `[Function Call: ${part.functionCall.name}]`;
    }
    if (part.functionResponse !== undefined) {
      return `[Function Response: ${part.functionResponse.name}]`;
    }
    if (part.inlineData !== undefined) {
      return `<${part.inlineData.mimeType}>`;
    }
  }

  return part.text ?? '';
}

// 【補足】LLM 応答の最初の候補（candidate）から、思考（thought）以外のテキスト部品を連結して返す。
// 候補やテキストが無ければ null。ツール呼び出し部品は無視される。
export function getResponseText(
  response: GenerateContentResponse,
): string | null {
  if (response.candidates && response.candidates.length > 0) {
    const candidate = response.candidates[0];

    if (
      candidate.content &&
      candidate.content.parts &&
      candidate.content.parts.length > 0
    ) {
      return candidate.content.parts
        .filter((part) => part.text && !part.thought)
        .map((part) => part.text)
        .join('');
    }
  }
  return null;
}

/**
 * Asynchronously maps over a PartListUnion, applying a transformation function
 * to the text content of each text-based part.
 *
 *
 * 日本語
 * PartListUnion を非同期に走査し、テキストを持つ各部品のテキストに変換関数を適用する
 * （1 つのテキストが複数の部品に展開されうるので flatMap）。
 * 【補足】テキスト以外の部品（画像など）は変更せずそのまま通す。部品は順番に（直列に）await する。
 *
 * @param parts The PartListUnion to process.（処理する PartListUnion）
 * @param transform A function that takes a string of text and returns a Promise
 *   resolving to an array of new PartUnions.（テキストを受け取り、新しい PartUnion の配列に解決される Promise を返す関数）
 * @returns A Promise that resolves to a new array of PartUnions with the
 *   transformations applied.（変換適用後の新しい PartUnion 配列に解決される Promise）
 */
export async function flatMapTextParts(
  parts: PartListUnion,
  transform: (text: string) => Promise<PartUnion[]>,
): Promise<PartUnion[]> {
  const result: PartUnion[] = [];
  const partArray = Array.isArray(parts)
    ? parts
    : typeof parts === 'string'
      ? [{ text: parts }]
      : [parts];

  for (const part of partArray) {
    let textToProcess: string | undefined;
    if (typeof part === 'string') {
      textToProcess = part;
    } else if ('text' in part) {
      textToProcess = part.text;
    }

    if (textToProcess !== undefined) {
      const transformedParts = await transform(textToProcess);
      result.push(...transformedParts);
    } else {
      // Pass through non-text parts unmodified.
      // テキスト以外の部品は変更せずに通す。
      result.push(part);
    }
  }
  return result;
}

/**
 * Appends a string of text to the last text part of a prompt, or adds a new
 * text part if the last part is not a text part.
 *
 *
 * 日本語
 * プロンプトの最後のテキスト部品に文字列を追記する。最後の部品がテキストでなければ、新しいテキスト部品を追加する。
 * 【補足】元の配列は変更せず（`[...prompt]` でコピー）、新しい配列を返す（イミュータブルな更新）。
 *
 * @param prompt The prompt to modify.（変更対象のプロンプト）
 * @param textToAppend The text to append to the prompt.（プロンプトに追記するテキスト）
 * @param separator The separator to add between existing text and the new text.（既存テキストと新テキストの間に入れる区切り）
 * @returns The modified prompt.（変更後のプロンプト）
 */
export function appendToLastTextPart(
  prompt: PartUnion[],
  textToAppend: string,
  separator = '\n\n',
): PartUnion[] {
  if (!textToAppend) {
    return prompt;
  }

  if (prompt.length === 0) {
    return [{ text: textToAppend }];
  }

  const newPrompt = [...prompt];
  const lastPart = newPrompt.at(-1);

  if (typeof lastPart === 'string') {
    newPrompt[newPrompt.length - 1] = `${lastPart}${separator}${textToAppend}`;
  } else if (lastPart && 'text' in lastPart) {
    newPrompt[newPrompt.length - 1] = {
      ...lastPart,
      text: `${lastPart.text}${separator}${textToAppend}`,
    };
  } else {
    newPrompt.push({ text: `${separator}${textToAppend}` });
  }

  return newPrompt;
}

/**
 * Prepends text to the first text part of a prompt, or inserts a new text part
 * before non-text content when the prompt has no text parts.
 *
 * 日本語
 * プロンプトの最初のテキスト部品の前にテキストを付け足す。テキスト部品が 1 つも無い場合は、
 * テキスト以外の内容の前に新しいテキスト部品を挿入する。
 * 【補足】こちらも元の配列は変更せず新しい配列を返す。
 */
export function prependToFirstTextPart(
  prompt: PartUnion[],
  textToPrepend: string,
  separator = '\n\n',
): PartUnion[] {
  if (!textToPrepend) {
    return prompt;
  }

  if (prompt.length === 0) {
    return [{ text: textToPrepend }];
  }

  const textPartIndex = prompt.findIndex(
    (part) =>
      typeof part === 'string' ||
      (typeof part === 'object' && part !== null && 'text' in part),
  );

  if (textPartIndex === -1) {
    return [{ text: textToPrepend }, ...prompt];
  }

  const newPrompt = [...prompt];
  const textPart = newPrompt[textPartIndex];

  if (typeof textPart === 'string') {
    newPrompt[textPartIndex] = `${textToPrepend}${separator}${textPart}`;
  } else {
    newPrompt[textPartIndex] = {
      ...textPart,
      text: `${textToPrepend}${separator}${textPart.text ?? ''}`,
    };
  }

  return newPrompt;
}
