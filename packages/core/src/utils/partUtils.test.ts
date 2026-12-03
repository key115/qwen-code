/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  partToString,
  getResponseText,
  flatMapTextParts,
  appendToLastTextPart,
  prependToFirstTextPart,
} from './partUtils.js';
import { createOpenAIReasoningThoughtPart } from './thoughtUtils.js';
import type { GenerateContentResponse, Part, PartUnion } from '@google/genai';

// 【補足】このファイルの役割: partUtils.ts の単体テスト。LLM とのやり取りの単位である Part
// （@google/genai の型。{ text }, { functionCall }, { inlineData } などのいずれかを持つオブジェクト）
// を扱う小さなヘルパー群を検証する:
//   - partToString: Part（文字列・配列・入れ子も可）を文字列化。verbose 指定時はテキスト以外の
//     Part も '[Function Call: 名前]' のような説明文字列にする（ログ・デバッグ表示用）
//   - getResponseText: LLM 応答から最初の候補のテキストだけを連結して取り出す
//   - flatMapTextParts: テキスト Part だけを非同期変換し、結果を平坦化する
//   - appendToLastTextPart / prependToFirstTextPart: プロンプトの末尾/先頭のテキストに追記する
// 【補足】PartUnion は「string または Part」のユニオン型。Java のように共通の基底クラスを持たず、
// どのプロパティを持つかで種類を見分ける（ダックタイピング）。

// 【補足】指定した parts を持つ最小限の LLM 応答（GenerateContentResponse）を組み立てる。
// parts が undefined なら候補（candidates）が空の応答になる。
const mockResponse = (
  parts?: Array<{ text?: string; functionCall?: unknown }>,
): GenerateContentResponse => ({
  candidates: parts
    ? [{ content: { parts: parts as Part[], role: 'model' }, index: 0 }]
    : [],
  promptFeedback: { safetyRatings: [] },
  text: undefined,
  data: undefined,
  functionCalls: undefined,
  executableCode: undefined,
  codeExecutionResult: undefined,
});

describe('partUtils', () => {
  // 【補足】既定（verbose なし）ではテキストだけを取り出し、テキスト以外の Part は空文字列になる。
  describe('partToString (default behavior)', () => {
    // 【補足】型上は渡せない値をあえて渡すため、@ts-expect-error で型エラーを意図的に抑止している。
    it('should return empty string for undefined or null', () => {
      // @ts-expect-error Testing invalid input
      expect(partToString(undefined)).toBe('');
      // @ts-expect-error Testing invalid input
      expect(partToString(null)).toBe('');
    });

    it('should return string input unchanged', () => {
      expect(partToString('hello')).toBe('hello');
    });

    it('should concatenate strings from an array', () => {
      expect(partToString(['a', 'b'])).toBe('ab');
    });

    it('should return text property when provided a text part', () => {
      expect(partToString({ text: 'hi' })).toBe('hi');
    });

    it('should return empty string for non-text parts', () => {
      const part: Part = { inlineData: { mimeType: 'image/png', data: '' } };
      expect(partToString(part)).toBe('');
      const part2: Part = { functionCall: { name: 'test' } };
      expect(partToString(part2)).toBe('');
    });
  });

  // 【補足】verbose: true では、テキスト以外の Part も種類が分かる説明文字列に変換される。
  describe('partToString (verbose)', () => {
    const verboseOptions = { verbose: true };

    it('should return empty string for undefined or null', () => {
      // @ts-expect-error Testing invalid input
      expect(partToString(undefined, verboseOptions)).toBe('');
      // @ts-expect-error Testing invalid input
      expect(partToString(null, verboseOptions)).toBe('');
    });

    it('should return string input unchanged', () => {
      expect(partToString('hello', verboseOptions)).toBe('hello');
    });

    it('should join parts if the value is an array', () => {
      const parts = ['hello', { text: ' world' }];
      expect(partToString(parts, verboseOptions)).toBe('hello world');
    });

    it('should return the text property if the part is an object with text', () => {
      const part: Part = { text: 'hello world' };
      expect(partToString(part, verboseOptions)).toBe('hello world');
    });

    it('should return descriptive string for videoMetadata part', () => {
      const part = { videoMetadata: {} } as Part;
      expect(partToString(part, verboseOptions)).toBe('[Video Metadata]');
    });

    // `Part.thought` is a boolean flag; the reasoning is in `part.text`. The
    // previous expectation was built from `{ thought: 'thinking' }`, a shape
    // that only type-checks through `as unknown as Part` and that the SDK
    // never produces.
    // `Part.thought` は真偽値のフラグで、推論（思考）の内容は `part.text` に入る。以前の期待値は
    // `{ thought: 'thinking' }` という形から作られていたが、これは `as unknown as Part` を通さないと
    // 型チェックを通らず、SDK が実際に生成することもない形だった。
    // 【補足】thought パートはモデルの「思考過程（reasoning）」を表す。
    it('should return the reasoning text for a thought part', () => {
      const part: Part = { thought: true, text: 'thinking' };
      expect(partToString(part, verboseOptions)).toBe('[Thought: thinking]');
    });

    it('should label a thought part that carries no text', () => {
      const part: Part = { thought: true };
      expect(partToString(part, verboseOptions)).toBe('[Thought]');
    });

    it('should render a part flagged thought: false as its own text', () => {
      const part: Part = { thought: false, text: 'ordinary' };
      expect(partToString(part, verboseOptions)).toBe('ordinary');
    });

    it('should render a thought part built by the real constructor', () => {
      const part = createOpenAIReasoningThoughtPart('step one');
      expect(partToString(part, verboseOptions)).toBe('[Thought: step one]');
    });

    // Guard against over-correcting: without verbose, a thought part is still
    // just its text. Passes both before and after.
    // 修正しすぎを防ぐためのテスト: verbose でなければ、thought パートは単にそのテキストになる。
    // 修正の前後どちらでも通る。
    it('should return the plain text for a thought part when not verbose', () => {
      const part: Part = { thought: true, text: 'thinking' };
      expect(partToString(part)).toBe('thinking');
    });

    it('should return descriptive string for codeExecutionResult part', () => {
      const part = { codeExecutionResult: {} } as Part;
      expect(partToString(part, verboseOptions)).toBe(
        '[Code Execution Result]',
      );
    });

    it('should return descriptive string for executableCode part', () => {
      const part = { executableCode: {} } as Part;
      expect(partToString(part, verboseOptions)).toBe('[Executable Code]');
    });

    it('should return descriptive string for fileData part', () => {
      const part = { fileData: {} } as Part;
      expect(partToString(part, verboseOptions)).toBe('[File Data]');
    });

    it('should return descriptive string for functionCall part', () => {
      const part = { functionCall: { name: 'myFunction' } } as Part;
      expect(partToString(part, verboseOptions)).toBe(
        '[Function Call: myFunction]',
      );
    });

    it('should return descriptive string for functionResponse part', () => {
      const part = { functionResponse: { name: 'myFunction' } } as Part;
      expect(partToString(part, verboseOptions)).toBe(
        '[Function Response: myFunction]',
      );
    });

    it('should return descriptive string for inlineData part', () => {
      const part = { inlineData: { mimeType: 'image/png', data: '' } } as Part;
      expect(partToString(part, verboseOptions)).toBe('<image/png>');
    });

    it('should return an empty string for an unknown part type', () => {
      const part: Part = {};
      expect(partToString(part, verboseOptions)).toBe('');
    });

    it('should handle complex nested arrays with various part types', () => {
      const parts = [
        'start ',
        { text: 'middle' },
        [
          { functionCall: { name: 'func1' } },
          ' end',
          { inlineData: { mimeType: 'audio/mp3', data: '' } },
        ],
      ];
      expect(partToString(parts as Part, verboseOptions)).toBe(
        'start middle[Function Call: func1] end<audio/mp3>',
      );
    });
  });

  // 【補足】応答にテキストが 1 つも無い場合は空文字列ではなく null を返す（呼び出し側が「応答なし」を判別できる）。
  describe('getResponseText', () => {
    it('should return null when no candidates exist', () => {
      const response = mockResponse(undefined);
      expect(getResponseText(response)).toBeNull();
    });

    it('should return concatenated text from first candidate', () => {
      const result = mockResponse([{ text: 'a' }, { text: 'b' }]);
      expect(getResponseText(result)).toBe('ab');
    });

    it('should ignore parts without text', () => {
      const result = mockResponse([{ functionCall: {} }, { text: 'hello' }]);
      expect(getResponseText(result)).toBe('hello');
    });

    it('should return null when candidate has no parts', () => {
      const result = mockResponse([]);
      expect(getResponseText(result)).toBeNull();
    });

    it('should return null if the first candidate has no content property', () => {
      const response: GenerateContentResponse = {
        candidates: [
          {
            index: 0,
          },
        ],
        promptFeedback: { safetyRatings: [] },
        text: undefined,
        data: undefined,
        functionCalls: undefined,
        executableCode: undefined,
        codeExecutionResult: undefined,
      };
      expect(getResponseText(response)).toBeNull();
    });
  });

  describe('flatMapTextParts', () => {
    // A simple async transform function that splits a string into character parts.
    // 文字列を 1 文字ずつの Part に分割する、単純な非同期変換関数。
    const splitCharsTransform = async (text: string): Promise<PartUnion[]> =>
      text.split('').map((char) => ({ text: char }));

    it('should return an empty array for empty input', async () => {
      const result = await flatMapTextParts([], splitCharsTransform);
      expect(result).toEqual([]);
    });

    it('should transform a simple string input', async () => {
      const result = await flatMapTextParts('hi', splitCharsTransform);
      expect(result).toEqual([{ text: 'h' }, { text: 'i' }]);
    });

    it('should transform a single text part object', async () => {
      const result = await flatMapTextParts(
        { text: 'cat' },
        splitCharsTransform,
      );
      expect(result).toEqual([{ text: 'c' }, { text: 'a' }, { text: 't' }]);
    });

    it('should transform an array of text parts and flatten the result', async () => {
      // A transform that duplicates the text to test the "flatMap" behavior.
      // "flatMap"（変換結果の配列を平坦化して連結する）の挙動を確かめるため、テキストを複製する変換。
      const duplicateTransform = async (text: string): Promise<PartUnion[]> => [
        { text: `${text}` },
        { text: `${text}` },
      ];
      const parts = [{ text: 'a' }, { text: 'b' }];
      const result = await flatMapTextParts(parts, duplicateTransform);
      expect(result).toEqual([
        { text: 'a' },
        { text: 'a' },
        { text: 'b' },
        { text: 'b' },
      ]);
    });

    it('should pass through non-text parts unmodified', async () => {
      const nonTextPart: Part = { functionCall: { name: 'do_stuff' } };
      const result = await flatMapTextParts(nonTextPart, splitCharsTransform);
      expect(result).toEqual([nonTextPart]);
    });

    it('should handle a mix of text and non-text parts in an array', async () => {
      const nonTextPart: Part = {
        inlineData: { mimeType: 'image/jpeg', data: '' },
      };
      const parts: PartUnion[] = [{ text: 'go' }, nonTextPart, ' stop'];
      const result = await flatMapTextParts(parts, splitCharsTransform);
      expect(result).toEqual([
        { text: 'g' },
        { text: 'o' },
        nonTextPart, // Should be passed through （そのまま素通しされるべき）
        { text: ' ' },
        { text: 's' },
        { text: 't' },
        { text: 'o' },
        { text: 'p' },
      ]);
    });

    it('should handle a transform that returns an empty array', async () => {
      const removeTransform = async (_text: string): Promise<PartUnion[]> => [];
      const parts: PartUnion[] = [
        { text: 'remove' },
        { functionCall: { name: 'keep' } },
      ];
      const result = await flatMapTextParts(parts, removeTransform);
      expect(result).toEqual([{ functionCall: { name: 'keep' } }]);
    });
  });

  // 【補足】プロンプト末尾のテキストに区切り（既定は空行 '\n\n'）を挟んで追記する。末尾がテキスト以外なら
  // 新しいテキスト Part を追加する。
  describe('appendToLastTextPart', () => {
    it('should append to an empty prompt', () => {
      const prompt: PartUnion[] = [];
      const result = appendToLastTextPart(prompt, 'new text');
      expect(result).toEqual([{ text: 'new text' }]);
    });

    it('should append to a prompt with a string as the last part', () => {
      const prompt: PartUnion[] = ['first part'];
      const result = appendToLastTextPart(prompt, 'new text');
      expect(result).toEqual(['first part\n\nnew text']);
    });

    it('should append to a prompt with a text part object as the last part', () => {
      const prompt: PartUnion[] = [{ text: 'first part' }];
      const result = appendToLastTextPart(prompt, 'new text');
      expect(result).toEqual([{ text: 'first part\n\nnew text' }]);
    });

    it('should append a new text part if the last part is not a text part', () => {
      const nonTextPart: Part = { functionCall: { name: 'do_stuff' } };
      const prompt: PartUnion[] = [nonTextPart];
      const result = appendToLastTextPart(prompt, 'new text');
      expect(result).toEqual([nonTextPart, { text: '\n\nnew text' }]);
    });

    it('should not append anything if the text to append is empty', () => {
      const prompt: PartUnion[] = ['first part'];
      const result = appendToLastTextPart(prompt, '');
      expect(result).toEqual(['first part']);
    });

    it('should use a custom separator', () => {
      const prompt: PartUnion[] = ['first part'];
      const result = appendToLastTextPart(prompt, 'new text', '---');
      expect(result).toEqual(['first part---new text']);
    });
  });

  // 【補足】appendToLastTextPart の先頭版。追記する文字列が空なら、元の配列をそのまま（同一参照で）返す。
  // core/client.ts では、IDE のコンテキスト情報をユーザーのリクエストの先頭に付けるのに使われる。
  describe('prependToFirstTextPart', () => {
    it('should prepend to an empty prompt', () => {
      expect(prependToFirstTextPart([], 'new text')).toEqual([
        { text: 'new text' },
      ]);
    });

    it('should prepend to a prompt with a string as the first text part', () => {
      expect(prependToFirstTextPart(['first part'], 'new text')).toEqual([
        'new text\n\nfirst part',
      ]);
    });

    it('should prepend to a prompt with a text part object', () => {
      expect(
        prependToFirstTextPart([{ text: 'first part' }], 'new text'),
      ).toEqual([{ text: 'new text\n\nfirst part' }]);
    });

    it('should insert a new text part before prompts without text parts', () => {
      const nonTextPart: Part = { functionCall: { name: 'do_stuff' } };

      expect(prependToFirstTextPart([nonTextPart], 'new text')).toEqual([
        { text: 'new text' },
        nonTextPart,
      ]);
    });

    it('should not prepend anything if the text to prepend is empty', () => {
      const prompt: PartUnion[] = ['first part'];

      expect(prependToFirstTextPart(prompt, '')).toBe(prompt);
    });

    it('should use a custom separator', () => {
      expect(prependToFirstTextPart(['first part'], 'new text', '---')).toEqual(
        ['new text---first part'],
      );
    });
  });
});
