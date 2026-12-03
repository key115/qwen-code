/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  getResponseTextFromParts,
  getFunctionCalls,
  getFunctionCallsFromParts,
  getFunctionCallsAsJson,
  getFunctionCallsFromPartsAsJson,
  getStructuredResponse,
  getStructuredResponseFromParts,
  getCitations,
  convertToFunctionResponse,
} from './generateContentResponseUtilities.js';
import {
  FinishReason,
  type GenerateContentResponse,
  type Part,
  type SafetyRating,
  type CitationMetadata,
  type PartListUnion,
} from '@google/genai';
import { testListedModel } from '../test-utils/listed-model.js';

// 【補足】このファイルの役割: generateContentResponseUtilities.ts の単体テスト。
// このユーティリティは @google/genai 形式（Gemini API 由来のデータ構造。Qwen Code でも内部共通形式として使う）の
// LLM 応答・メッセージ部品（Part）を扱う:
//   - convertToFunctionResponse: ツールの実行結果（llmContent）を、モデルへ返す functionResponse Part に変換する。
//     Tool Calling の「ツール結果をモデルに戻す」部分で、tool-executor/streaming/pre-execution-gate.ts などから使われる
//   - getResponseText* / getFunctionCalls* / getStructuredResponse*: 応答からテキストや関数呼び出しを取り出す
//   - getCitations: 応答の引用元（citationMetadata）を表示用文字列にする
// Part は { text } / { inlineData }（base64 の画像など）/ { fileData }（URI 参照）/ { functionCall } /
// { functionResponse } のいずれかを持つオブジェクト（Java でいえば 1 つだけ値が入るユニオン的な DTO）。

// 【補足】DEFAULT_MODEL は「ツール結果に画像を入れ子にできない（マルチモーダル functionResponse 非対応）」モデル、
// PREVIEW_MODEL は対応しうるモデルとして使い分けている【推測】（対応判定は config/models.ts の
// supportsMultimodalFunctionResponse() で、モデル一覧の capabilities.vision を見る）。テスト名に残る "Gemini 3" は元実装（Gemini CLI）の名残で、
// 現在は qwen-vl が対応側の代わりになっている。
const DEFAULT_MODEL = testListedModel('qwen-max');
const PREVIEW_MODEL = testListedModel('qwen-vl');

// 【補足】以下はテスト用の Part / 応答オブジェクトを作るヘルパー。mockResponse は候補（candidate）1 件の
// 典型的な応答を作り、minimalMockResponse は candidates を任意に指定したいとき（空配列や undefined など）に使う。
const mockTextPart = (text: string): Part => ({ text });
const mockFunctionCallPart = (
  name: string,
  args?: Record<string, unknown>,
): Part => ({
  functionCall: { name, args: args ?? {} },
});

const mockResponse = (
  parts: Part[],
  finishReason: FinishReason = FinishReason.STOP,
  safetyRatings: SafetyRating[] = [],
  citationMetadata?: CitationMetadata,
): GenerateContentResponse => ({
  candidates: [
    {
      content: {
        parts,
        role: 'model',
      },
      index: 0,
      finishReason,
      safetyRatings,
      citationMetadata,
    },
  ],
  promptFeedback: {
    safetyRatings: [],
  },
  text: undefined,
  data: undefined,
  functionCalls: undefined,
  executableCode: undefined,
  codeExecutionResult: undefined,
});

const minimalMockResponse = (
  candidates: GenerateContentResponse['candidates'],
): GenerateContentResponse => ({
  candidates,
  promptFeedback: { safetyRatings: [] },
  text: undefined,
  data: undefined,
  functionCalls: undefined,
  executableCode: undefined,
  codeExecutionResult: undefined,
});

describe('generateContentResponseUtilities', () => {
  // 【補足】convertToFunctionResponse の変換ルール:
  //   1. 文字列 → { output: 文字列 } の functionResponse 1 件
  //   2. テキスト Part は改行で連結して output に入れる
  //   3. fileData はモデルに関係なく functionResponse の「兄弟（sibling）」として後ろに並べる
  //   4. inlineData は対応モデルなら functionResponse.parts に入れ子、非対応なら兄弟として並べる
  //   5. テキストがなくバイナリだけなら output に 'Binary content provided (N item(s)).' を入れる
  //   6. 既に functionResponse の Part が来たら、その response を保ち id/name だけ今回の呼び出しに差し替える
  //   7. それ以外（functionCall など）の Part は無視する
  // id（callId）は、どの functionCall に対する結果かをモデルが対応付けるために必須。
  describe('convertToFunctionResponse', () => {
    const toolName = 'testTool';
    const callId = 'call1';

    it('should handle simple string llmContent', () => {
      const llmContent = 'Simple text output';
      const result = convertToFunctionResponse(
        toolName,
        callId,
        llmContent,
        DEFAULT_MODEL,
      );
      expect(result).toEqual([
        {
          functionResponse: {
            name: toolName,
            id: callId,
            response: { output: 'Simple text output' },
          },
        },
      ]);
    });

    it('should handle llmContent as a single Part with text', () => {
      const llmContent: Part = { text: 'Text from Part object' };
      const result = convertToFunctionResponse(
        toolName,
        callId,
        llmContent,
        DEFAULT_MODEL,
      );
      expect(result).toEqual([
        {
          functionResponse: {
            name: toolName,
            id: callId,
            response: { output: 'Text from Part object' },
          },
        },
      ]);
    });

    it('should handle llmContent as a PartListUnion array with a single text Part', () => {
      const llmContent: PartListUnion = [{ text: 'Text from array' }];
      const result = convertToFunctionResponse(
        toolName,
        callId,
        llmContent,
        DEFAULT_MODEL,
      );
      expect(result).toEqual([
        {
          functionResponse: {
            name: toolName,
            id: callId,
            response: { output: 'Text from array' },
          },
        },
      ]);
    });

    it('should handle llmContent as a PartListUnion array with multiple Parts', () => {
      const llmContent: PartListUnion = [{ text: 'part1' }, { text: 'part2' }];
      const result = convertToFunctionResponse(
        toolName,
        callId,
        llmContent,
        DEFAULT_MODEL,
      );
      expect(result).toEqual([
        {
          functionResponse: {
            name: toolName,
            id: callId,
            response: { output: 'part1\npart2' },
          },
        },
      ]);
    });

    it('should handle llmContent with fileData for Gemini 3 model (should be siblings)', () => {
      const llmContent: Part = {
        fileData: { mimeType: 'application/pdf', fileUri: 'gs://...' },
      };
      const result = convertToFunctionResponse(
        toolName,
        callId,
        llmContent,
        PREVIEW_MODEL,
      );
      expect(result).toEqual([
        {
          functionResponse: {
            name: toolName,
            id: callId,
            response: { output: 'Binary content provided (1 item(s)).' },
          },
        },
        llmContent,
      ]);
    });

    // skip: 现存失败
    // （skip: 既存の失敗。現状では失敗するためスキップしている）
    // 【補足】PREVIEW_MODEL（qwen-vl）が supportsMultimodalFunctionResponse() で対応と判定されないため、
    // 入れ子（parts）にならず失敗していると思われる【推測】。下の 2 件の it.skip も同じ理由。
    it.skip('should handle llmContent with inlineData for Gemini 3 model (should be nested)', () => {
      const llmContent: Part = {
        inlineData: { mimeType: 'image/png', data: 'base64...' },
      };
      const result = convertToFunctionResponse(
        toolName,
        callId,
        llmContent,
        PREVIEW_MODEL,
      );
      expect(result).toEqual([
        {
          functionResponse: {
            name: toolName,
            id: callId,
            response: { output: 'Binary content provided (1 item(s)).' },
            parts: [llmContent],
          },
        },
      ]);
    });

    it('should handle llmContent with fileData for non-Gemini 3 models', () => {
      const llmContent: Part = {
        fileData: { mimeType: 'application/pdf', fileUri: 'gs://...' },
      };
      const result = convertToFunctionResponse(
        toolName,
        callId,
        llmContent,
        DEFAULT_MODEL,
      );
      expect(result).toEqual([
        {
          functionResponse: {
            name: toolName,
            id: callId,
            response: { output: 'Binary content provided (1 item(s)).' },
          },
        },
        llmContent,
      ]);
    });

    // 【補足】ツールが自前で functionResponse を組み立てて返した場合（パススルー）、その response の中身
    // （flags や isError など）は保ちつつ、id/name は外側の呼び出し（callId / toolName）に置き換えられること。
    it('should preserve existing functionResponse metadata', () => {
      const innerId = 'inner-call-id';
      const innerName = 'inner-tool-name';
      const responseMetadata = {
        flags: ['flag1'],
        isError: false,
        customData: { key: 'value' },
      };
      const input: Part = {
        functionResponse: {
          id: innerId,
          name: innerName,
          response: responseMetadata,
        },
      };

      const result = convertToFunctionResponse(
        toolName,
        callId,
        input,
        DEFAULT_MODEL,
      );

      expect(result).toHaveLength(1);
      expect(result[0].functionResponse).toEqual({
        id: callId,
        name: toolName,
        response: responseMetadata,
      });
    });

    // skip: 现存失败
    // （skip: 既存の失敗。現状では失敗するためスキップしている）
    it.skip('should handle llmContent as an array of multiple Parts (text and inlineData)', () => {
      const llmContent: PartListUnion = [
        { text: 'Some textual description' },
        { inlineData: { mimeType: 'image/jpeg', data: 'base64data...' } },
        { text: 'Another text part' },
      ];
      const result = convertToFunctionResponse(
        toolName,
        callId,
        llmContent,
        PREVIEW_MODEL,
      );
      expect(result).toEqual([
        {
          functionResponse: {
            name: toolName,
            id: callId,
            response: {
              output: 'Some textual description\nAnother text part',
            },
            parts: [
              {
                inlineData: { mimeType: 'image/jpeg', data: 'base64data...' },
              },
            ],
          },
        },
      ]);
    });

    // skip: 现存失败
    // （skip: 既存の失敗。現状では失敗するためスキップしている）
    it.skip('should handle llmContent as an array with a single inlineData Part', () => {
      const llmContent: PartListUnion = [
        { inlineData: { mimeType: 'image/gif', data: 'gifdata...' } },
      ];
      const result = convertToFunctionResponse(
        toolName,
        callId,
        llmContent,
        PREVIEW_MODEL,
      );
      expect(result).toEqual([
        {
          functionResponse: {
            name: toolName,
            id: callId,
            response: { output: 'Binary content provided (1 item(s)).' },
            parts: llmContent,
          },
        },
      ]);
    });

    it('should handle llmContent as a generic Part (not text, inlineData, or fileData)', () => {
      const llmContent: Part = { functionCall: { name: 'test', args: {} } };
      const result = convertToFunctionResponse(
        toolName,
        callId,
        llmContent,
        PREVIEW_MODEL,
      );
      expect(result).toEqual([
        {
          functionResponse: {
            name: toolName,
            id: callId,
            response: {},
          },
        },
      ]);
    });

    it('should handle empty string llmContent', () => {
      const llmContent = '';
      const result = convertToFunctionResponse(
        toolName,
        callId,
        llmContent,
        PREVIEW_MODEL,
      );
      expect(result).toEqual([
        {
          functionResponse: {
            name: toolName,
            id: callId,
            response: { output: '' },
          },
        },
      ]);
    });

    it('should handle llmContent as an empty array', () => {
      const llmContent: PartListUnion = [];
      const result = convertToFunctionResponse(
        toolName,
        callId,
        llmContent,
        PREVIEW_MODEL,
      );
      expect(result).toEqual([
        {
          functionResponse: {
            name: toolName,
            id: callId,
            response: {},
          },
        },
      ]);
    });

    it('should handle llmContent as a Part with undefined inlineData/fileData/text', () => {
      const llmContent: Part = {}; // An empty part object （中身が空の Part オブジェクト）
      const result = convertToFunctionResponse(
        toolName,
        callId,
        llmContent,
        PREVIEW_MODEL,
      );
      expect(result).toEqual([
        {
          functionResponse: {
            name: toolName,
            id: callId,
            response: {},
          },
        },
      ]);
    });
  });

  // 【補足】getCitations は先頭候補の citationMetadata から、タイトルがあれば '(タイトル) URI'、なければ URI だけの
  // 文字列配列を作る。URI のない引用は除外する。応答の末尾に引用元を表示する用途。
  describe('getCitations', () => {
    it('should return empty array for no candidates', () => {
      expect(getCitations(minimalMockResponse(undefined))).toEqual([]);
    });

    it('should return empty array if no citationMetadata', () => {
      const response = mockResponse([mockTextPart('Hello')]);
      expect(getCitations(response)).toEqual([]);
    });

    it('should return citations with title and uri', () => {
      const citationMetadata: CitationMetadata = {
        citations: [
          {
            startIndex: 0,
            endIndex: 10,
            uri: 'https://example.com',
            title: 'Example Title',
          },
        ],
      };
      const response = mockResponse(
        [mockTextPart('Hello')],
        undefined,
        undefined,
        citationMetadata,
      );
      expect(getCitations(response)).toEqual([
        '(Example Title) https://example.com',
      ]);
    });

    it('should return citations with uri only if no title', () => {
      const citationMetadata: CitationMetadata = {
        citations: [
          {
            startIndex: 0,
            endIndex: 10,
            uri: 'https://example.com',
          },
        ],
      };
      const response = mockResponse(
        [mockTextPart('Hello')],
        undefined,
        undefined,
        citationMetadata,
      );
      expect(getCitations(response)).toEqual(['https://example.com']);
    });

    it('should filter out citations without uri', () => {
      const citationMetadata: CitationMetadata = {
        citations: [
          {
            startIndex: 0,
            endIndex: 10,
            title: 'No URI',
          },
          {
            startIndex: 10,
            endIndex: 20,
            uri: 'https://valid.com',
          },
        ],
      };
      const response = mockResponse(
        [mockTextPart('Hello')],
        undefined,
        undefined,
        citationMetadata,
      );
      expect(getCitations(response)).toEqual(['https://valid.com']);
    });
  });

  // 【補足】ここから下は「応答から中身を取り出す」系。xxxFromParts は Part 配列を直接、
  // xxx（FromParts なし）は GenerateContentResponse の先頭候補から取り出す版。
  // 該当なしは空文字や空配列ではなく undefined を返す点を各テストで確認している。
  describe('getResponseTextFromParts', () => {
    it('should return undefined for no parts', () => {
      expect(getResponseTextFromParts([])).toBeUndefined();
    });
    it('should extract text from a single text part', () => {
      expect(getResponseTextFromParts([mockTextPart('Hello')])).toBe('Hello');
    });
    it('should concatenate text from multiple text parts', () => {
      expect(
        getResponseTextFromParts([
          mockTextPart('Hello '),
          mockTextPart('World'),
        ]),
      ).toBe('Hello World');
    });
    it('should ignore function call parts', () => {
      expect(
        getResponseTextFromParts([
          mockTextPart('Hello '),
          mockFunctionCallPart('testFunc'),
          mockTextPart('World'),
        ]),
      ).toBe('Hello World');
    });
    it('should return undefined if only function call parts exist', () => {
      expect(
        getResponseTextFromParts([
          mockFunctionCallPart('testFunc'),
          mockFunctionCallPart('anotherFunc'),
        ]),
      ).toBeUndefined();
    });
  });

  describe('getFunctionCalls', () => {
    it('should return undefined for no candidates', () => {
      expect(getFunctionCalls(minimalMockResponse(undefined))).toBeUndefined();
    });
    it('should return undefined for empty candidates array', () => {
      expect(getFunctionCalls(minimalMockResponse([]))).toBeUndefined();
    });
    it('should return undefined for no parts', () => {
      const response = mockResponse([]);
      expect(getFunctionCalls(response)).toBeUndefined();
    });
    it('should extract a single function call', () => {
      const func = { name: 'testFunc', args: { a: 1 } };
      const response = mockResponse([
        mockFunctionCallPart(func.name, func.args),
      ]);
      expect(getFunctionCalls(response)).toEqual([func]);
    });
    it('should extract multiple function calls', () => {
      const func1 = { name: 'testFunc1', args: { a: 1 } };
      const func2 = { name: 'testFunc2', args: { b: 2 } };
      const response = mockResponse([
        mockFunctionCallPart(func1.name, func1.args),
        mockFunctionCallPart(func2.name, func2.args),
      ]);
      expect(getFunctionCalls(response)).toEqual([func1, func2]);
    });
    it('should ignore text parts', () => {
      const func = { name: 'testFunc', args: { a: 1 } };
      const response = mockResponse([
        mockTextPart('Some text'),
        mockFunctionCallPart(func.name, func.args),
        mockTextPart('More text'),
      ]);
      expect(getFunctionCalls(response)).toEqual([func]);
    });
    it('should return undefined if only text parts exist', () => {
      const response = mockResponse([
        mockTextPart('Some text'),
        mockTextPart('More text'),
      ]);
      expect(getFunctionCalls(response)).toBeUndefined();
    });
  });

  describe('getFunctionCallsFromParts', () => {
    it('should return undefined for no parts', () => {
      expect(getFunctionCallsFromParts([])).toBeUndefined();
    });
    it('should extract a single function call', () => {
      const func = { name: 'testFunc', args: { a: 1 } };
      expect(
        getFunctionCallsFromParts([mockFunctionCallPart(func.name, func.args)]),
      ).toEqual([func]);
    });
    it('should extract multiple function calls', () => {
      const func1 = { name: 'testFunc1', args: { a: 1 } };
      const func2 = { name: 'testFunc2', args: { b: 2 } };
      expect(
        getFunctionCallsFromParts([
          mockFunctionCallPart(func1.name, func1.args),
          mockFunctionCallPart(func2.name, func2.args),
        ]),
      ).toEqual([func1, func2]);
    });
    it('should ignore text parts', () => {
      const func = { name: 'testFunc', args: { a: 1 } };
      expect(
        getFunctionCallsFromParts([
          mockTextPart('Some text'),
          mockFunctionCallPart(func.name, func.args),
          mockTextPart('More text'),
        ]),
      ).toEqual([func]);
    });
    it('should return undefined if only text parts exist', () => {
      expect(
        getFunctionCallsFromParts([
          mockTextPart('Some text'),
          mockTextPart('More text'),
        ]),
      ).toBeUndefined();
    });
  });

  describe('getFunctionCallsAsJson', () => {
    it('should return JSON string of function calls', () => {
      const func1 = { name: 'testFunc1', args: { a: 1 } };
      const func2 = { name: 'testFunc2', args: { b: 2 } };
      const response = mockResponse([
        mockFunctionCallPart(func1.name, func1.args),
        mockTextPart('text in between'),
        mockFunctionCallPart(func2.name, func2.args),
      ]);
      const expectedJson = JSON.stringify([func1, func2], null, 2);
      expect(getFunctionCallsAsJson(response)).toBe(expectedJson);
    });
    it('should return undefined if no function calls', () => {
      const response = mockResponse([mockTextPart('Hello')]);
      expect(getFunctionCallsAsJson(response)).toBeUndefined();
    });
  });

  describe('getFunctionCallsFromPartsAsJson', () => {
    it('should return JSON string of function calls from parts', () => {
      const func1 = { name: 'testFunc1', args: { a: 1 } };
      const func2 = { name: 'testFunc2', args: { b: 2 } };
      const parts = [
        mockFunctionCallPart(func1.name, func1.args),
        mockTextPart('text in between'),
        mockFunctionCallPart(func2.name, func2.args),
      ];
      const expectedJson = JSON.stringify([func1, func2], null, 2);
      expect(getFunctionCallsFromPartsAsJson(parts)).toBe(expectedJson);
    });
    it('should return undefined if no function calls in parts', () => {
      const parts = [mockTextPart('Hello')];
      expect(getFunctionCallsFromPartsAsJson(parts)).toBeUndefined();
    });
  });

  // 【補足】getStructuredResponse はテキストと関数呼び出し（JSON 文字列化）を改行でつないだ 1 つの文字列にする。
  // 片方だけならその片方、どちらもなければ undefined。
  describe('getStructuredResponse', () => {
    it('should return only text if only text exists', () => {
      const response = mockResponse([mockTextPart('Hello World')]);
      expect(getStructuredResponse(response)).toBe('Hello World');
    });
    it('should return only function call JSON if only function calls exist', () => {
      const func = { name: 'testFunc', args: { data: 'payload' } };
      const response = mockResponse([
        mockFunctionCallPart(func.name, func.args),
      ]);
      const expectedJson = JSON.stringify([func], null, 2);
      expect(getStructuredResponse(response)).toBe(expectedJson);
    });
    it('should return text and function call JSON if both exist', () => {
      const text = 'Consider this data:';
      const func = { name: 'processData', args: { item: 42 } };
      const response = mockResponse([
        mockTextPart(text),
        mockFunctionCallPart(func.name, func.args),
      ]);
      const expectedJson = JSON.stringify([func], null, 2);
      expect(getStructuredResponse(response)).toBe(`${text}\n${expectedJson}`);
    });
    it('should return undefined if neither text nor function calls exist', () => {
      const response = mockResponse([]);
      expect(getStructuredResponse(response)).toBeUndefined();
    });
  });

  describe('getStructuredResponseFromParts', () => {
    it('should return only text if only text exists in parts', () => {
      const parts = [mockTextPart('Hello World')];
      expect(getStructuredResponseFromParts(parts)).toBe('Hello World');
    });
    it('should return only function call JSON if only function calls exist in parts', () => {
      const func = { name: 'testFunc', args: { data: 'payload' } };
      const parts = [mockFunctionCallPart(func.name, func.args)];
      const expectedJson = JSON.stringify([func], null, 2);
      expect(getStructuredResponseFromParts(parts)).toBe(expectedJson);
    });
    it('should return text and function call JSON if both exist in parts', () => {
      const text = 'Consider this data:';
      const func = { name: 'processData', args: { item: 42 } };
      const parts = [
        mockTextPart(text),
        mockFunctionCallPart(func.name, func.args),
      ];
      const expectedJson = JSON.stringify([func], null, 2);
      expect(getStructuredResponseFromParts(parts)).toBe(
        `${text}\n${expectedJson}`,
      );
    });
    it('should return undefined if neither text nor function calls exist in parts', () => {
      const parts: Part[] = [];
      expect(getStructuredResponseFromParts(parts)).toBeUndefined();
    });
  });
});
