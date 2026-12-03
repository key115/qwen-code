/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { Ajv } from 'ajv';
import {
  extractAnthropicContent,
  extractLlmContent,
  extractOpenAiContent,
  GenAiOutputAccumulator,
  stringifyGenAiJson,
} from './gen-ai-content.js';

// 【補足】このファイルの役割: gen-ai-content.ts の単体テスト。このモジュールは、プロバイダーごとに形の違う
// LLM のリクエスト/レスポンス（OpenAI 互換・Anthropic・Gemini(@google/genai 形式、コード上は "Llm")）を、
// OpenTelemetry GenAI セマンティック規約の共通 JSON（role + parts 配列）に変換する。
// - 入力側の extract*Content() は gen-ai-request.ts から呼ばれ、スパン属性 gen_ai.input.messages /
//   gen_ai.system_instructions / gen_ai.tool.definitions になる。
// - 出力側の GenAiOutputAccumulator はストリーミングのチャンクを蓄積して gen_ai.output.messages を作る。
// - 最後の describe では、出力が OTel 公式の JSON Schema（test-fixtures/gen-ai/*.json に固定した版）に
//   適合するかを Ajv（JSON Schema バリデーター）で検証する。
// 方針: 形の崩れた入力や上限超過では「一部が誤った値」を出すより属性ごと省略（undefined）する。

// 【補足】test-fixtures/gen-ai/ 配下の JSON Schema ファイルを読み込む。
// import.meta.url は ESM で「このファイル自身の URL」を表す（CommonJS の __dirname の代わり）。
function fixture(name: string): object {
  return JSON.parse(
    readFileSync(
      new URL(`./test-fixtures/gen-ai/${name}`, import.meta.url),
      'utf8',
    ),
  ) as object;
}

// Output-side GenAI message parts and messages.
// 出力側の GenAI メッセージのパーツとメッセージを作るヘルパー群（期待値を短く書くため）。
const text = (content: string) => ({ type: 'text', content });
const reasoning = (content: string) => ({ type: 'reasoning', content });
/** The `read` tool call `call-1`; `arguments` is present only when given. （ID `call-1` の `read` ツール呼び出し。`arguments` は指定したときだけ含める） */
// 【補足】`...(cond && { key: value })` は、条件が真のときだけプロパティを追加する JS のイディオム
// （false をスプレッドしても何も追加されない）。
const readCall = (args?: object) => ({
  type: 'tool_call',
  id: 'call-1',
  name: 'read',
  ...(args !== undefined && { arguments: args }),
});
const readResponse = (response: unknown) => ({
  type: 'tool_call_response',
  id: 'call-1',
  response,
});
const assistantOutput = (parts: object[], finish_reason: string) => ({
  role: 'assistant',
  parts,
  finish_reason,
});

describe('GenAI content conversion', () => {
  // 【補足】Gemini 形式のツール定義だけを変換して結果を取り出す短縮ヘルパーと、OpenAI 形式の入力メッセージ版。
  const geminiToolDefinitions = (...functionDeclarations: object[]) =>
    extractLlmContent({ config: { tools: [{ functionDeclarations }] } })
      .toolDefinitions;
  const openAiInput = (messages: unknown[]) =>
    extractOpenAiContent({ messages }).inputMessages;

  // 【補足】OpenAI 形式の変換: reasoning_content → reasoning パート、refusal → refusal パート、
  // tool_calls の arguments（JSON 文字列）→ オブジェクトに解析した tool_call パート、role 'tool' → tool_call_response。
  // OpenAI ではシステムプロンプトもメッセージの一部なので systemInstructions は undefined のまま。
  it('converts final OpenAI messages and tool definitions', () => {
    const content = extractOpenAiContent({
      messages: [
        { role: 'system', content: 'be helpful' },
        { role: 'user', content: [{ type: 'text', text: 'read a' }] },
        {
          role: 'assistant',
          content: 'calling',
          reasoning_content: 'reasoning',
          refusal: 'refused detail',
          tool_calls: [
            {
              id: 'call-1',
              type: 'function',
              function: { name: 'read', arguments: '{"path":"a"}' },
            },
          ],
        },
        {
          role: 'tool',
          tool_call_id: 'call-1',
          content: '{"output":"ok"}',
        },
      ],
      tools: [
        {
          type: 'function',
          function: {
            name: 'read',
            description: 'Read a file',
            parameters: {
              type: 'object',
              properties: { path: { type: 'string' } },
            },
          },
        },
      ],
    });

    expect(content.inputMessages).toEqual([
      {
        role: 'system',
        parts: [text('be helpful')],
      },
      {
        role: 'user',
        parts: [text('read a')],
      },
      {
        role: 'assistant',
        parts: [
          reasoning('reasoning'),
          text('calling'),
          { type: 'refusal', content: 'refused detail' },
          readCall({ path: 'a' }),
        ],
      },
      {
        role: 'tool',
        parts: [readResponse('{"output":"ok"}')],
      },
    ]);
    expect(content.systemInstructions).toBeUndefined();
    expect(content.toolDefinitions).toEqual([
      {
        type: 'function',
        name: 'read',
        description: 'Read a file',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' } },
        },
      },
    ]);
  });

  // 【補足】Anthropic 形式の変換: system → systemInstructions、thinking → reasoning、tool_use → tool_call。
  // Anthropic ではツール結果が user メッセージ内に入るが、規約に合わせて role 'tool' のメッセージに分離し、
  // 同じメッセージ内の通常テキストは別の user メッセージとして残す。input_schema → parameters。
  it('converts Anthropic system blocks, messages, and tools', () => {
    const content = extractAnthropicContent({
      system: [{ type: 'text', text: 'be helpful' }],
      messages: [
        { role: 'user', content: 'hello' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'reason' },
            {
              type: 'tool_use',
              id: 'call-1',
              name: 'read',
              input: { path: 'a' },
            },
          ],
        },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call-1',
              content: [{ type: 'text', text: 'ok' }],
            },
            { type: 'text', text: 'continue' },
          ],
        },
      ],
      tools: [
        {
          name: 'read',
          description: 'Read',
          input_schema: { type: 'object' },
        },
      ],
    });

    expect(content.systemInstructions).toEqual([text('be helpful')]);
    expect(content.inputMessages?.[1]).toEqual({
      role: 'assistant',
      parts: [reasoning('reason'), readCall({ path: 'a' })],
    });
    expect(content.inputMessages?.slice(2)).toEqual([
      {
        role: 'tool',
        parts: [readResponse([{ type: 'text', text: 'ok' }])],
      },
      {
        role: 'user',
        parts: [text('continue')],
      },
    ]);
    expect(content.toolDefinitions).toEqual([
      {
        type: 'function',
        name: 'read',
        description: 'Read',
        parameters: { type: 'object' },
      },
    ]);
  });

  // 【補足】ファイルや音声などのメディア: data URL（"data:<MIME>;base64,<本体>"、大文字 DATA: も可）は
  // blob パート（MIME 型と base64 本体）に、http(s) URL は uri パートに変換する。modality は document/audio 等の種別。
  it('converts OpenAI-compatible media from the final adapter request', () => {
    const content = extractOpenAiContent({
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'file',
              file: {
                filename: 'document.pdf',
                file_data: 'DATA:application/pdf;base64,cGRm',
              },
            },
            {
              type: 'file',
              file: {
                filename: 'remote.pdf',
                file_data: 'https://example.com/document.pdf',
              },
            },
            {
              type: 'input_audio',
              input_audio: {
                data: 'data:audio/wav;base64,YXVkaW8=',
                format: 'wav',
              },
            },
          ],
        },
      ],
    });

    expect(content.inputMessages).toEqual([
      {
        role: 'user',
        parts: [
          {
            type: 'blob',
            mime_type: 'application/pdf',
            modality: 'document',
            content: 'cGRm',
          },
          {
            type: 'uri',
            mime_type: null,
            modality: 'document',
            uri: 'https://example.com/document.pdf',
          },
          {
            type: 'blob',
            mime_type: 'audio/wav',
            modality: 'audio',
            content: 'YXVkaW8=',
          },
        ],
      },
    ]);
  });

  // 【補足】Gemini 形式: role 'model' → 'assistant'、inlineData → blob。Gemini はスキーマの型を 'STRING' のように
  // 大文字で書くので、標準 JSON Schema の小文字 'string' に変換する。ただし examples の中のデータ値は変えない。
  it('converts Gemini media and lowercases JSON Schema types', () => {
    const content = extractLlmContent({
      contents: [
        {
          role: 'model',
          parts: [
            { text: 'answer' },
            {
              inlineData: {
                mimeType: 'image/png',
                data: 'YWJj',
              },
            },
          ],
        },
      ],
      config: {
        systemInstruction: { parts: [{ text: 'system' }] },
        tools: [
          {
            functionDeclarations: [
              {
                name: 'read',
                parametersJsonSchema: {
                  type: 'object',
                  properties: { path: { type: 'STRING' } },
                  examples: [{ type: 'filesystem-path' }],
                },
              },
            ],
          },
        ],
      },
    });

    expect(content.inputMessages).toEqual([
      {
        role: 'assistant',
        parts: [
          text('answer'),
          {
            type: 'blob',
            mime_type: 'image/png',
            modality: 'image',
            content: 'YWJj',
          },
        ],
      },
    ]);
    expect(content.systemInstructions).toEqual([text('system')]);
    expect(content.toolDefinitions).toEqual([
      {
        type: 'function',
        name: 'read',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' } },
          examples: [{ type: 'filesystem-path' }],
        },
      },
    ]);
  });

  // 【補足】ツール定義の parameters が不正なスキーマ（未知の型・required が配列でない・空の allOf・
  // 不正な正規表現 pattern）なら parameters だけを省き、ツール名は残す。一方、必須の name が無いツールは
  // 識別できないので、定義全体を出さない（undefined）。
  it('omits only invalid optional parameters but rejects missing identity', () => {
    expect(
      geminiToolDefinitions(
        { name: 'read', parameters: { type: 'NOT_A_SCHEMA_TYPE' } },
        {
          name: 'write',
          parametersJsonSchema: {
            type: 'object',
            required: 'path',
          },
        },
        {
          name: 'list',
          parametersJsonSchema: { allOf: [] },
        },
        {
          name: 'search',
          parametersJsonSchema: {
            type: 'object',
            properties: {
              query: { type: 'string', pattern: '[' },
            },
          },
        },
      ),
    ).toEqual([
      { type: 'function', name: 'read' },
      { type: 'function', name: 'write' },
      { type: 'function', name: 'list' },
      { type: 'function', name: 'search' },
    ]);

    expect(
      extractOpenAiContent({
        tools: [
          { type: 'function', function: { description: 'missing name' } },
        ],
      }).toolDefinitions,
    ).toBeUndefined();
  });

  // 【補足】JSON Schema Draft-07 では true（何でも許可）/ false（何も許可しない）もスキーマとして有効なので、そのまま残す。
  it('preserves boolean Draft-07 tool parameter schemas', () => {
    expect(
      geminiToolDefinitions(
        { name: 'allowed', parametersJsonSchema: true },
        { name: 'impossible', parametersJsonSchema: false },
      ),
    ).toEqual([
      { type: 'function', name: 'allowed', parameters: true },
      { type: 'function', name: 'impossible', parameters: false },
    ]);
  });

  // 【補足】role の無いメッセージや null のパートが 1 つでもあれば、メッセージ全体を出さない（一部欠けた履歴を出さない）。
  // 未知のパート型（provider_extension）は汎用パートとしてそのまま残し、content: null は空の parts になる。
  it('rejects incomplete message snapshots and preserves generic parts', () => {
    expect(
      openAiInput([
        { role: 'user', content: 'ok' },
        { content: 'missing role' },
      ]),
    ).toBeUndefined();
    expect(
      openAiInput([
        {
          role: 'user',
          content: [{ type: 'provider_extension', value: 1 }],
        },
      ]),
    ).toEqual([
      {
        role: 'user',
        parts: [{ type: 'provider_extension', value: 1 }],
      },
    ]);
    expect(openAiInput([{ role: 'assistant', content: null }])).toEqual([
      { role: 'assistant', parts: [] },
    ]);
    expect(openAiInput([{ role: 'user', content: [null] }])).toBeUndefined();
  });

  // 【補足】redacted_thinking（暗号化された思考内容）は reasoning に変換できないので、汎用パートとしてそのまま残す。
  it('preserves redacted Anthropic thinking as a generic part', () => {
    expect(
      extractAnthropicContent({
        messages: [
          {
            role: 'assistant',
            content: [{ type: 'redacted_thinking', data: 'ciphertext' }],
          },
        ],
      }).inputMessages,
    ).toEqual([
      {
        role: 'assistant',
        parts: [{ type: 'redacted_thinking', data: 'ciphertext' }],
      },
    ]);
  });
});

// 【補足】stringifyGenAiJson(value, 最大長, オブジェクト必須か) のテスト。上限超過・ルートの型違い・循環参照は undefined。
describe('GenAI JSON writer', () => {
  it('preserves empty arrays and objects at the exact limit', () => {
    expect(stringifyGenAiJson([], 2)).toBe('[]');
    expect(stringifyGenAiJson({}, 2, true)).toBe('{}');
  });

  it('omits oversized, invalid-root, and cyclic values', () => {
    expect(stringifyGenAiJson({ value: 1 }, 3)).toBeUndefined();
    expect(stringifyGenAiJson([], 100, true)).toBeUndefined();
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    expect(stringifyGenAiJson(cyclic, 100)).toBeUndefined();
  });

  // 【補足】"__proto__" のような特殊なキーも普通のキーとして出力し、かつ Object.prototype を汚染しない
  // （プロトタイプ汚染 prototype pollution 攻撃への耐性）ことを確認する。
  it('preserves JSON keys that overlap object prototype accessors', () => {
    const value = JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":"value"}',
    ) as unknown;

    expect(stringifyGenAiJson(value, 1_000)).toBe(
      '{"__proto__":{"polluted":true},"constructor":"value"}',
    );
    expect(
      (Object.prototype as unknown as Record<string, unknown>)['polluted'],
    ).toBeUndefined();
  });

  // 【補足】Date のように toJSON() を持つ値は、JSON.stringify と同じくその戻り値で出力する（空オブジェクトにしない）。
  it('uses nested toJSON values instead of fabricating empty objects', () => {
    expect(
      stringifyGenAiJson(
        {
          timestamp: new Date('2026-07-24T00:00:00.000Z'),
          custom: { toJSON: () => ({ value: 1 }) },
        },
        1_000,
      ),
    ).toBe('{"timestamp":"2026-07-24T00:00:00.000Z","custom":{"value":1}}');
  });
});

describe('GenAI output accumulation', () => {
  // 【補足】GenAiOutputAccumulator(本文を記録するか, 最大文字数)。finalize(成功したか) で JSON 文字列を得る。
  // 以下はプロバイダーごとのストリーミングチャンク/イベントを短く作るヘルパー群。
  const newOutput = () => new GenAiOutputAccumulator(true, 10_000);
  const finalMessages = (output: GenAiOutputAccumulator) =>
    JSON.parse(output.finalize(true)!);
  /** OpenAI stream chunk with a single choice 0; `finish_reason` only when given. （choice 0 だけを持つ OpenAI のストリームチャンク。`finish_reason` は指定時のみ） */
  const openAiDelta = (delta: object, finish_reason?: string) => ({
    choices: [
      {
        index: 0,
        delta,
        ...(finish_reason !== undefined && { finish_reason }),
      },
    ],
  });
  /** Gemini response with a single model candidate 0; `finishReason` only when given. （model の candidate 0 だけを持つ Gemini の応答。`finishReason` は指定時のみ） */
  const llmCandidate = (parts: object[], finishReason?: string) => ({
    candidates: [
      {
        index: 0,
        content: { role: 'model', parts },
        ...(finishReason !== undefined && { finishReason }),
      },
    ],
  });
  const readToolUse = () => ({
    type: 'tool_use',
    id: 'call-1',
    name: 'read',
    input: {},
  });
  // 【補足】Anthropic のストリーミングイベント: content_block_start（ブロック開始）、content_block_delta（差分）、
  // message_delta（stop_reason などメッセージ全体の更新）。
  const blockStart = (index: number, content_block: object) => ({
    type: 'content_block_start',
    index,
    content_block,
  });
  const blockDelta = (index: number, delta: object) => ({
    type: 'content_block_delta',
    index,
    delta,
  });
  const stopReason = (stop_reason: string) => ({
    type: 'message_delta',
    delta: { stop_reason },
  });

  // 【補足】n > 1 で複数の候補（choices）が返る場合、配列内の順序ではなく index の順に並べて出力する。
  it('collects all non-streaming OpenAI choices in index order', () => {
    const output = newOutput();
    output.recordOpenAiResponse({
      choices: [
        {
          index: 1,
          message: { role: 'assistant', content: 'B' },
          finish_reason: 'length',
        },
        {
          index: 0,
          message: { role: 'assistant', content: 'A' },
          finish_reason: 'stop',
        },
      ],
    });

    expect(finalMessages(output)).toEqual([
      assistantOutput([text('A')], 'stop'),
      assistantOutput([text('B')], 'length'),
    ]);
  });

  // 【補足】ストリーミングでも同様。finishReasons も index 順になる。
  it('collects all OpenAI choices in index order', () => {
    const output = newOutput();
    output.recordOpenAiChunk({
      choices: [
        { index: 1, delta: { content: 'B' }, finish_reason: null },
        {
          index: 0,
          delta: { reasoning_content: 'R', content: 'A' },
          finish_reason: null,
        },
      ],
    });
    output.recordOpenAiChunk({
      choices: [
        { index: 1, delta: {}, finish_reason: 'length' },
        { index: 0, delta: {}, finish_reason: 'stop' },
      ],
    });

    expect(output.finishReasons).toEqual(['stop', 'length']);
    expect(finalMessages(output)).toEqual([
      assistantOutput([reasoning('R'), text('A')], 'stop'),
      assistantOutput([text('B')], 'length'),
    ]);
  });

  // 【補足】ストリーミングではツール引数の JSON 文字列が '{"path":' と '"a"}' のように分割されて届くので、
  // 連結してから最後に JSON として解析する。
  it('merges fragmented tool-call arguments', () => {
    const output = newOutput();
    output.recordOpenAiChunk(
      openAiDelta({
        tool_calls: [
          {
            index: 0,
            id: 'call-1',
            function: { name: 'read', arguments: '{"path":' },
          },
        ],
      }),
    );
    output.recordOpenAiChunk(
      openAiDelta(
        { tool_calls: [{ index: 0, function: { arguments: '"a"}' } }] },
        'tool_calls',
      ),
    );
    expect(finalMessages(output)[0].parts).toEqual([readCall({ path: 'a' })]);
  });

  // 【補足】arguments が無いツール呼び出しに、勝手に {} などを補わない。
  it('does not invent missing tool-call arguments', () => {
    const output = newOutput();
    output.recordOpenAiResponse({
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            tool_calls: [
              {
                id: 'call-1',
                type: 'function',
                function: { name: 'read' },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
    });

    expect(finalMessages(output)[0].parts).toEqual([readCall()]);
  });

  // 【補足】Anthropic はブロックの index で差分を結合する（'rea' + 'son' → 'reason'、partial_json の連結）。
  it('merges Anthropic content blocks by block index', () => {
    const output = newOutput();
    for (const event of [
      blockStart(0, { type: 'thinking', thinking: 'rea' }),
      blockDelta(0, { type: 'thinking_delta', thinking: 'son' }),
      blockStart(1, readToolUse()),
      blockDelta(1, { type: 'input_json_delta', partial_json: '{"path":"a"}' }),
      stopReason('tool_use'),
    ]) {
      output.recordAnthropicEvent(event);
    }

    expect(finalMessages(output)).toEqual([
      assistantOutput(
        [reasoning('reason'), readCall({ path: 'a' })],
        'tool_use',
      ),
    ]);
  });

  // 【補足】差分が来なければ、content_block_start に含まれていた input（{}）をそのまま使う。
  it('preserves an empty Anthropic tool input when no deltas follow', () => {
    const output = newOutput();
    output.recordAnthropicEvent(blockStart(0, readToolUse()));
    output.recordAnthropicEvent(stopReason('tool_use'));

    expect(finalMessages(output)[0].parts).toEqual([readCall({})]);
  });

  // 【補足】ping（接続維持用イベント）だけでは応答を観測したことにならず、出力も終了理由も作らない。
  it('does not invent an output candidate for Anthropic keepalive events', () => {
    const output = newOutput();
    output.recordAnthropicEvent({ type: 'ping' });
    expect(output.finalize(false)).toBeUndefined();
    expect(output.finishReasons).toBeUndefined();
  });

  // 【補足】終了理由の無い候補: 失敗（finalize(false)）なら 'error' を補う。成功扱いなのに終了理由が無いのは
  // 途中で途切れた不完全な出力なので、出力全体を省略する。
  it('uses error for unfinished candidates only on failure', () => {
    const failed = newOutput();
    failed.recordLlmResponse(llmCandidate([{ text: 'a' }]));
    expect(JSON.parse(failed.finalize(false)!)[0].finish_reason).toBe('error');
    expect(failed.finishReasons).toEqual(['error']);

    const successful = newOutput();
    successful.recordLlmResponse(llmCandidate([{ text: 'a' }]));
    expect(successful.finalize(true)).toBeUndefined();
  });

  // 【補足】本文の記録が無効（第 1 引数 false）でも、終了理由は集計する（ログやメトリクスで使うため）。
  // 3 つのプロバイダー形式それぞれで、失敗時に 'error' が記録されることを確認する。
  it('tracks non-streaming candidate failures when content capture is off', () => {
    const records: Array<(accumulator: GenAiOutputAccumulator) => void> = [
      (accumulator) =>
        accumulator.recordOpenAiResponse({
          choices: [{ index: 0, message: { role: 'assistant', content: '' } }],
        }),
      (accumulator) => accumulator.recordAnthropicResponse({ content: [] }),
      (accumulator) => accumulator.recordLlmResponse(llmCandidate([])),
    ];

    for (const recordResponse of records) {
      const accumulator = new GenAiOutputAccumulator(false, 10_000);
      recordResponse(accumulator);
      expect(accumulator.finalize(false)).toBeUndefined();
      expect(accumulator.finishReasons).toEqual(['error']);
    }
  });

  // 【補足】Gemini のチャンクは差分として連結する（上書きしない）。thought: true のパートは reasoning として扱う。
  it('accumulates Gemini text chunks without replacing earlier content', () => {
    const output = newOutput();
    output.recordLlmChunk(llmCandidate([{ text: 'think', thought: true }]));
    output.recordLlmChunk(llmCandidate([{ text: 'hel' }]));
    output.recordLlmChunk(llmCandidate([{ text: 'lo' }], 'STOP'));

    expect(finalMessages(output)).toEqual([
      assistantOutput([reasoning('think'), text('hello')], 'STOP'),
    ]);
  });

  // 【補足】choices が空配列で返った場合は "[]" を記録する（上限 1 文字では "[]" も入らないので省略）。
  // 本文が上限を超えた場合は本文を省略するが、終了理由は残る。
  it('preserves explicit zero candidates and drops overflowed content', () => {
    const empty = new GenAiOutputAccumulator(true, 10);
    empty.recordOpenAiResponse({ choices: [] });
    expect(empty.finalize(true)).toBe('[]');

    const tooSmallForEmpty = new GenAiOutputAccumulator(true, 1);
    tooSmallForEmpty.recordOpenAiResponse({ choices: [] });
    expect(tooSmallForEmpty.finalize(true)).toBeUndefined();

    const overflow = new GenAiOutputAccumulator(true, 20);
    overflow.recordOpenAiChunk(
      openAiDelta({ content: 'too much content' }, 'stop'),
    );
    expect(overflow.finishReasons).toEqual(['stop']);
    expect(overflow.finalize(true)).toBeUndefined();
  });

  // 【補足】不正な choice（null）だけを捨てて残りを出すのではなく、出力全体を省略する（部分的に誤った値を出さない方針）。
  it('omits an incomplete full snapshot instead of dropping invalid choices', () => {
    const output = newOutput();
    output.recordOpenAiResponse({
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'valid' },
          finish_reason: 'stop',
        },
        null,
      ],
    });
    expect(output.finalize(true)).toBeUndefined();

    const missing = newOutput();
    missing.recordLlmResponse({});
    expect(missing.finalize(false)).toBeUndefined();
  });

  // 【補足】上限の判定はチャンク数ではなく、最終的に出力される JSON の長さで行う。
  // 1 文字ずつ 100 チャンク届いても、最終 JSON の長さちょうどの上限なら記録でき、1 文字少なければ省略される。
  it('budgets many small fragments by final content rather than chunk count', () => {
    const expected = newOutput();
    for (let index = 0; index < 100; index++) {
      expected.recordOpenAiChunk(openAiDelta({ content: 'a' }));
    }
    expected.recordOpenAiChunk(openAiDelta({}, 'stop'));
    const serialized = expected.finalize(true)!;

    const exact = new GenAiOutputAccumulator(true, serialized.length);
    const oversized = new GenAiOutputAccumulator(true, serialized.length - 1);
    for (let index = 0; index < 100; index++) {
      const chunk = openAiDelta({ content: 'a' });
      exact.recordOpenAiChunk(chunk);
      oversized.recordOpenAiChunk(chunk);
    }
    const finish = openAiDelta({}, 'stop');
    exact.recordOpenAiChunk(finish);
    oversized.recordOpenAiChunk(finish);

    expect(exact.finalize(true)).toBe(serialized);
    expect(oversized.finalize(true)).toBeUndefined();
  });

  // 【補足】空のパートが多数あっても、途中の見積もりで過大に数えて上限ちょうどの応答を誤って捨てないこと。
  it('does not reject an exact-limit response with many small parts', () => {
    const chunk = llmCandidate(
      Array.from({ length: 20 }, () => ({ text: '' })),
      'STOP',
    );
    const expected = newOutput();
    expected.recordLlmChunk(chunk);
    const serialized = expected.finalize(true)!;

    const exact = new GenAiOutputAccumulator(true, serialized.length);
    exact.recordLlmChunk(chunk);
    expect(exact.finalize(true)).toBe(serialized);
  });
});

// 【補足】変換結果が OpenTelemetry 公式の GenAI JSON Schema に適合することを確認する（規約準拠の保証）。
// スキーマはネットワークから取得せず、test-fixtures に固定（pinned）した版を使う。
describe('pinned OpenTelemetry JSON Schemas', () => {
  it('accepts the canonical values emitted by the converters', () => {
    const ajv = new Ajv({ strict: false });
    const input = extractOpenAiContent({
      messages: [{ role: 'user', content: 'hello' }],
    }).inputMessages;
    const system = extractAnthropicContent({
      system: 'system',
    }).systemInstructions;
    const tools = extractOpenAiContent({
      tools: [
        {
          type: 'function',
          function: {
            name: 'read',
            parameters: { type: 'object' },
          },
        },
      ],
    }).toolDefinitions;
    const accumulator = new GenAiOutputAccumulator(true, 10_000);
    accumulator.recordOpenAiResponse({
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'answer' },
          finish_reason: 'stop',
        },
      ],
    });
    const output = JSON.parse(accumulator.finalize(true)!);

    const cases: Array<[string, unknown]> = [
      ['gen-ai-input-messages.json', input],
      ['gen-ai-output-messages.json', output],
      ['gen-ai-system-instructions.json', system],
      ['gen-ai-tool-definitions.json', tools],
      ['gen-ai-tool-call-arguments.json', { path: 'a' }],
      ['gen-ai-tool-call-result.json', { output: 'ok' }],
    ];
    for (const [name, value] of cases) {
      const validate = ajv.compile(fixture(name));
      const valid = validate(value);
      if (!valid) {
        throw new Error(`${name}: ${JSON.stringify(validate.errors)}`);
      }
      expect(valid).toBe(true);
    }
  });
});
