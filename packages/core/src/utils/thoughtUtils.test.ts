/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import type { GenerateContentResponse, Part } from '@google/genai';
import {
  createOpenAIReasoningThoughtPart,
  getThoughtSummary,
  isResponsesReasoningSignature,
  parseResponsesReasoningSignature,
  parseThought,
} from './thoughtUtils.js';

// 【補足】このファイルの役割: thoughtUtils.ts（LLM の「思考（thinking / reasoning）」出力を扱うユーティリティ）の
// 単体テスト。検証対象は 3 つ:
//   - parseThought: 思考テキスト "**件名** 本文" を { subject, description } に分解（UI の思考表示用）
//   - getThoughtSummary: 応答の thought Part から要約を取り出す。OpenAI 推論由来の Part は分解しない
//   - isResponsesReasoningSignature: thoughtSignature に入った OpenAI Responses API の推論再送用 JSON を
//     見分ける（他プロバイダーへ送る際に除去するため）

// 【補足】指定した Part 配列を 1 候補として持つ最小限の LLM 応答オブジェクトを作るヘルパー。
function responseWithParts(parts: Part[]): GenerateContentResponse {
  return {
    candidates: [
      {
        content: {
          role: 'model',
          parts,
        },
      },
    ],
  } as GenerateContentResponse;
}

// 【補足】it.each にオブジェクト配列を渡し、テスト名の $name に各ケースの name を埋め込んでいる。
// 最初の **...** だけを件名とし、残りを本文にする。閉じていない・空の ** などの崩れた入力も確認する。
describe('parseThought', () => {
  it.each([
    {
      name: 'a standard thought with subject and description',
      rawText: '**Subject:** This is the description.',
      expected: {
        subject: 'Subject:',
        description: 'This is the description.',
      },
    },
    {
      name: 'leading and trailing whitespace in the raw string',
      rawText: '  **Subject** description with spaces   ',
      expected: { subject: 'Subject', description: 'description with spaces' },
    },
    {
      name: 'whitespace surrounding the subject content',
      rawText: '** Subject  **',
      expected: { subject: 'Subject', description: '' },
    },
    {
      name: 'a thought with only a subject',
      rawText: '**Only Subject**',
      expected: { subject: 'Only Subject', description: '' },
    },
    {
      name: 'a thought with only a description (no subject)',
      rawText: 'This is just a description.',
      expected: { subject: '', description: 'This is just a description.' },
    },
    {
      name: 'an empty string input',
      rawText: '',
      expected: { subject: '', description: '' },
    },
    {
      name: 'newlines within the subject and description',
      rawText:
        '**Multi-line\nSubject**\nHere is a description\nspread across lines.',
      expected: {
        subject: 'Multi-line\nSubject',
        description: 'Here is a description\nspread across lines.',
      },
    },
    {
      name: 'only the first subject if multiple are present',
      rawText: '**First** some text **Second**',
      expected: { subject: 'First', description: 'some text **Second**' },
    },
    {
      name: 'text before and after the subject',
      rawText: 'Prefix text **Subject** Suffix text.',
      expected: {
        subject: 'Subject',
        description: 'Prefix text  Suffix text.',
      },
    },
    {
      name: 'an unclosed subject tag',
      rawText: 'Text with **an unclosed subject',
      expected: { subject: '', description: 'Text with **an unclosed subject' },
    },
    {
      name: 'an empty subject tag',
      rawText: 'A thought with **** in the middle.',
      expected: { subject: '', description: 'A thought with  in the middle.' },
    },
  ])('should correctly parse $name', ({ rawText, expected }) => {
    expect(parseThought(rawText)).toEqual(expected);
  });
});

// 【補足】OpenAI の推論テキストは独自の書式を持たないため、'**' を件名と解釈せず本文のまま残す
// （目印付き Part は createOpenAIReasoningThoughtPart で作る）。思考 Part が無い・空なら null。
describe('getThoughtSummary', () => {
  it('should preserve OpenAI reasoning thought parts as raw descriptions', () => {
    const response = responseWithParts([
      createOpenAIReasoningThoughtPart('**Analyzing the request**'),
    ]);

    expect(getThoughtSummary(response)).toEqual({
      subject: '',
      description: '**Analyzing the request**',
    });
  });

  it('should parse unmarked thought parts as structured thoughts', () => {
    const response = responseWithParts([
      { thought: true, text: '**Only Subject**' },
    ]);

    expect(getThoughtSummary(response)).toEqual({
      subject: 'Only Subject',
      description: '',
    });
  });

  it('should return null when there are no thought parts', () => {
    const response = responseWithParts([{ text: 'final answer' }]);

    expect(getThoughtSummary(response)).toBeNull();
  });

  it('should return null when thought parts contain no text', () => {
    const response = responseWithParts([{ thought: true, text: '' }]);

    expect(getThoughtSummary(response)).toBeNull();
  });
});

// 【補足】OpenAI Responses API では、前ターンの推論内容（暗号化済み encrypted_content、または
// plaintext: true）を次のリクエストで送り返す必要があり、その情報を Part.thoughtSignature に
// JSON 文字列として格納している。Gemini など他のプロバイダーの thoughtSignature（不透明なトークン）と
// 区別するための判定で、誤判定すると他プロバイダーに不正なデータを送ったり、必要な署名を落としたりする。
describe('isResponsesReasoningSignature', () => {
  const replayPayload = JSON.stringify({
    id: 'rs_68c6c0c9ff5c8191a29b2e78c1a40c83',
    encrypted_content: 'gAAAAABvcmVhc29uaW5nLXJlcGxheS1wYXlsb2Fk',
  });

  it('recognizes a Responses reasoning replay payload', () => {
    expect(isResponsesReasoningSignature(replayPayload)).toBe(true);
    expect(parseResponsesReasoningSignature(replayPayload)).toEqual({
      id: 'rs_68c6c0c9ff5c8191a29b2e78c1a40c83',
      encrypted_content: 'gAAAAABvcmVhc29uaW5nLXJlcGxheS1wYXlsb2Fk',
    });
    const plaintextPayload = JSON.stringify({
      id: 'rs_plain_1',
      plaintext: true,
    });
    expect(isResponsesReasoningSignature(plaintextPayload)).toBe(true);
    expect(parseResponsesReasoningSignature(plaintextPayload)).toEqual({
      id: 'rs_plain_1',
      plaintext: true,
    });
  });

  it('recognizes a payload with leading whitespace', () => {
    // The `startsWith('{')` pre-check must tolerate leading whitespace the
    // same way `JSON.parse` itself does, so a payload preceded by a newline
    // or spaces is still recognized (and dropped off a foreign wire) rather
    // than forwarded unchanged.
    //
    // 日本語
    // `startsWith('{')` による事前チェックは、`JSON.parse` 自体と同じように先頭の空白を許容しなければ
    // ならない。そうすれば改行や空白が前に付いたペイロードも認識され、そのまま転送されずに
    // 他プロバイダー向けの通信から除去される。
    expect(isResponsesReasoningSignature(`\n  ${replayPayload}`)).toBe(true);
  });

  it('rejects a non-string id', () => {
    const nonStringId = JSON.stringify({
      id: 123,
      encrypted_content: 'gAAAAABvcmVhc29uaW5nLXJlcGxheS1wYXlsb2Fk',
    });
    expect(isResponsesReasoningSignature(nonStringId)).toBe(false);
  });

  it('rejects non-string input without throwing', () => {
    // The SDK types thoughtSignature as string, but the value crosses untyped
    // boundaries — persisted-history restore performs no Part shape validation —
    // so treat a non-string as a native opaque token rather than throwing.
    //
    // 日本語
    // SDK の型定義では thoughtSignature は string だが、実際の値は型のない境界をまたいでくる
    // （保存済み履歴の復元では Part の形を検証しない）。そのため文字列以外が来ても例外にせず、
    // プロバイダー固有の不透明なトークンとして扱う。
    expect(isResponsesReasoningSignature(undefined)).toBe(false);
    expect(isResponsesReasoningSignature(null)).toBe(false);
    expect(isResponsesReasoningSignature(1)).toBe(false);
    expect(isResponsesReasoningSignature(true)).toBe(false);
    expect(isResponsesReasoningSignature({})).toBe(false);
  });

  it('rejects a non-object parsed payload', () => {
    expect(isResponsesReasoningSignature('"just a string"')).toBe(false);
    expect(isResponsesReasoningSignature('123')).toBe(false);
  });

  it('rejects an object missing the replay shape', () => {
    expect(isResponsesReasoningSignature('{}')).toBe(false);
    expect(isResponsesReasoningSignature(JSON.stringify({ id: 'rs_1' }))).toBe(
      false,
    );
    expect(
      isResponsesReasoningSignature(JSON.stringify({ encrypted_content: 'x' })),
    ).toBe(false);
  });
});
