/**
 * @license
 * Copyright 2025 Google LLC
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
  getToolResponseDisplayText,
  TOOL_SUCCEEDED_OUTPUT,
} from './generateContentResponseUtilities.js';
import type { GenerateContentResponse, Part } from '@google/genai';
import { FinishReason } from '@google/genai';
import { fnCall } from '../test-utils/model-fixtures.js';

// 【補足】このファイルの役割: generateContentResponseUtilities.ts の単体テスト。
// LLM の応答（Gemini SDK 形式の GenerateContentResponse）は「parts」の配列で、各 part はテキスト
// （{ text }）や関数呼び出し（{ functionCall }＝Tool Calling の要求）などを持つ。ここでは
//   - テキストだけを連結して取り出す（getResponseTextFromParts）
//   - 関数呼び出しだけを取り出す／JSON 文字列化する（getFunctionCalls* 系）
//   - テキストと関数呼び出し JSON をまとめた表示用文字列を作る（getStructuredResponse* 系）
//   - ツール実行結果（functionResponse）を UI 表示用テキストにする（getToolResponseDisplayText。
//     packages/cli/src/ui/hooks/useReactToolScheduler.ts や resumeHistoryUtils.ts から使われる）
// が、空入力・混在入力でも期待どおり動くことを検証する。
// 各関数には「応答オブジェクトを受け取る版」と「parts 配列を受け取る版」があり、describe.each で同じケースを両方に流す。

// 【補足】テスト用の part / 応答を組み立てるヘルパー。minimalMockResponse は型を満たすために
// 必須プロパティを undefined 等で埋めた最小の応答、mockResponse は 1 候補（candidate）だけの応答を作る。

const mockTextPart = (text: string): Part => ({ text });
const callPart = (func: { name: string; args: Record<string, unknown> }) =>
  fnCall(func.name, func.args);

const func = { name: 'testFunc', args: { a: 1 } };
const func1 = { name: 'testFunc1', args: { a: 1 } };
const func2 = { name: 'testFunc2', args: { b: 2 } };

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

const mockResponse = (parts: Part[]): GenerateContentResponse =>
  minimalMockResponse([
    {
      content: { parts, role: 'model' },
      index: 0,
      finishReason: FinishReason.STOP,
      safetyRatings: [],
    },
  ]);

describe('generateContentResponseUtilities', () => {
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
          fnCall('testFunc', {}),
          mockTextPart('World'),
        ]),
      ).toBe('Hello World');
    });
    it('should return undefined if only function call parts exist', () => {
      expect(
        getResponseTextFromParts([
          fnCall('testFunc', {}),
          fnCall('anotherFunc', {}),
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
  });

  // The response form and the parts form share these cases.
  // 応答オブジェクト版と parts 版で、以下のケースを共有する。
  // 【補足】describe.each の各行は [名前, 抽出関数]。%s に名前が入るので、同じテスト群が 2 回ずつ実行される。
  describe.each([
    [
      'getFunctionCalls',
      (parts: Part[]) => getFunctionCalls(mockResponse(parts)),
    ],
    ['getFunctionCallsFromParts', getFunctionCallsFromParts],
  ])('%s', (_name, extract) => {
    it('should return undefined for no parts', () => {
      expect(extract([])).toBeUndefined();
    });
    it('should extract a single function call', () => {
      expect(extract([callPart(func)])).toEqual([func]);
    });
    it('should extract multiple function calls', () => {
      expect(extract([callPart(func1), callPart(func2)])).toEqual([
        func1,
        func2,
      ]);
    });
    it('should ignore text parts', () => {
      expect(
        extract([
          mockTextPart('Some text'),
          callPart(func),
          mockTextPart('More text'),
        ]),
      ).toEqual([func]);
    });
    it('should return undefined if only text parts exist', () => {
      expect(
        extract([mockTextPart('Some text'), mockTextPart('More text')]),
      ).toBeUndefined();
    });
  });

  const twoCallsAroundText = () => [
    callPart(func1),
    mockTextPart('text in between'),
    callPart(func2),
  ];

  describe('getFunctionCallsAsJson', () => {
    it('should return JSON string of function calls', () => {
      expect(getFunctionCallsAsJson(mockResponse(twoCallsAroundText()))).toBe(
        JSON.stringify([func1, func2], null, 2),
      );
    });
    it('should return undefined if no function calls', () => {
      const response = mockResponse([mockTextPart('Hello')]);
      expect(getFunctionCallsAsJson(response)).toBeUndefined();
    });
  });

  describe('getFunctionCallsFromPartsAsJson', () => {
    it('should return JSON string of function calls from parts', () => {
      expect(getFunctionCallsFromPartsAsJson(twoCallsAroundText())).toBe(
        JSON.stringify([func1, func2], null, 2),
      );
    });
    it('should return undefined if no function calls in parts', () => {
      const parts = [mockTextPart('Hello')];
      expect(getFunctionCallsFromPartsAsJson(parts)).toBeUndefined();
    });
  });

  // Same cases for both forms; the parts form's titles end in " in parts".
  // 両方の版で同じケースを実行する。parts 版のテスト名は末尾が " in parts" になる。
  // 【補足】期待値の形式: テキストのみ→テキスト、関数呼び出しのみ→整形 JSON、
  // 両方→「テキスト + 改行 + JSON」、どちらも無し→undefined。
  describe.each([
    [
      'getStructuredResponse',
      '',
      (parts: Part[]) => getStructuredResponse(mockResponse(parts)),
    ],
    [
      'getStructuredResponseFromParts',
      ' in parts',
      getStructuredResponseFromParts,
    ],
  ])('%s', (_name, inParts, structured) => {
    it(`should return only text if only text exists${inParts}`, () => {
      expect(structured([mockTextPart('Hello World')])).toBe('Hello World');
    });
    it(`should return only function call JSON if only function calls exist${inParts}`, () => {
      const payloadFunc = { name: 'testFunc', args: { data: 'payload' } };
      expect(structured([callPart(payloadFunc)])).toBe(
        JSON.stringify([payloadFunc], null, 2),
      );
    });
    it(`should return text and function call JSON if both exist${inParts}`, () => {
      const text = 'Consider this data:';
      const dataFunc = { name: 'processData', args: { item: 42 } };
      const expectedJson = JSON.stringify([dataFunc], null, 2);
      expect(structured([mockTextPart(text), callPart(dataFunc)])).toBe(
        `${text}\n${expectedJson}`,
      );
    });
    it(`should return undefined if neither text nor function calls exist${inParts}`, () => {
      expect(structured([])).toBeUndefined();
    });
  });

  // 【補足】ツール実行結果を UI に表示する文字列へ変換する処理のテスト。
  // frPart() は functionResponse（ツールの戻り値）を持つ part を作るヘルパーで、nested にはツールが
  // 返した追加 part（画像などのメディアやテキスト）を入れる。
  // 確認点: 中身の無い成功プレースホルダー文言は表示しない／メディアは <media: MIME型> に置き換える／
  // 端末制御文字や < > を除去して表示崩れ・偽装マークアップを防ぐ。
  describe('getToolResponseDisplayText', () => {
    const frPart = (output: unknown, nested?: Part[]): Part => ({
      functionResponse: {
        id: 'call-1',
        name: 'read_file',
        response: output === undefined ? {} : { output },
        ...(nested ? { parts: nested } : {}),
      },
    });

    it('returns undefined for undefined / empty parts', () => {
      expect(getToolResponseDisplayText(undefined)).toBeUndefined();
      expect(getToolResponseDisplayText([])).toBeUndefined();
    });

    it('returns the full functionResponse output text', () => {
      const parts = [frPart('line1\nline2\nline3')];
      expect(getToolResponseDisplayText(parts)).toBe('line1\nline2\nline3');
    });

    it('skips the non-informative "Tool execution succeeded." placeholder', () => {
      expect(
        getToolResponseDisplayText([frPart(TOOL_SUCCEEDED_OUTPUT)]),
      ).toBeUndefined();
    });

    it('emits <media: mime> placeholders for nested inline/file data', () => {
      const parts = [
        frPart(TOOL_SUCCEEDED_OUTPUT, [
          { inlineData: { mimeType: 'image/png', data: 'AAAA' } },
          { fileData: { mimeType: 'application/pdf', fileUri: 'file:///x' } },
        ]),
      ];
      expect(getToolResponseDisplayText(parts)).toBe(
        '<media: image/png>\n<media: application/pdf>',
      );
    });

    it('sanitizes control chars and angle brackets in media placeholders', () => {
      const parts = [
        frPart(TOOL_SUCCEEDED_OUTPUT, [
          { inlineData: { mimeType: 'image/png\x1b[31m<b>', data: 'AAAA' } },
          { fileData: { fileUri: 'file:///x\x07<script>' } },
        ]),
      ];
      // Control bytes and `<`/`>` are stripped so the placeholder stays
      // well-formed and can't inject terminal codes or forge markup.
      // 制御バイトと `<`/`>` を取り除くことで、プレースホルダーの形が崩れず、
      // 端末のエスケープコード（色変更など）を注入されたり、マークアップを偽装されたりしない。
      // 【補足】'\x1b' (ESC) や '\x07' (BEL) は消えるが、後続の "[31m" は普通の文字なので残る点に注意。
      expect(getToolResponseDisplayText(parts)).toBe(
        '<media: image/png[31mb>\n<media: file:///xscript>',
      );
    });

    it('concatenates output and nested media, keeping nested text', () => {
      const parts = [
        frPart('main output', [
          { text: 'nested note' },
          { inlineData: { mimeType: 'image/jpeg', data: 'BBBB' } },
        ]),
      ];
      expect(getToolResponseDisplayText(parts)).toBe(
        'main output\nnested note\n<media: image/jpeg>',
      );
    });

    it('keeps text from a plain (non-functionResponse) part', () => {
      expect(getToolResponseDisplayText([{ text: 'plain text' }])).toBe(
        'plain text',
      );
    });

    it('returns undefined when nothing is extractable', () => {
      expect(getToolResponseDisplayText([frPart(undefined)])).toBeUndefined();
    });
  });
});
