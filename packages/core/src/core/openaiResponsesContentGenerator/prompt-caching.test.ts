/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./prompt-caching.ts の applyResponsesPromptCaching() のテスト。
// OpenAI Responses API のリクエストで、会話の「安定した接頭辞（stable prefix）」の終端付近の input_text
// ブロックに prompt_cache_breakpoint（明示的なプロンプトキャッシュの目印）を付ける処理を検証する。
// 主な観点: 目印の位置（連続するツール結果の末尾のみ、画像再添付やメモリ目録より前）、ターンが進んでも
// 過去の目印位置と接頭辞のバイト列が変わらないこと（キャッシュヒットの前提）、非対応・無効設定では
// リクエストをそのまま返すこと、呼び出し側が指定した設定を尊重すること。
// 本番での呼び出し元: responses-pipeline.ts のリクエスト構築処理。
import { describe, expect, it } from 'vitest';
import type { Content } from '@google/genai';
import type { ContentGeneratorConfig } from '../contentGenerator.js';
import type { ResponsesApiRequest, ResponsesApiInputItem } from './types.js';
import { applyResponsesPromptCaching } from './prompt-caching.js';
import { convertGeminiContentsToResponsesInput } from './responses-converter.js';
import { appendAutoMemoryContext } from '../../memory/request-context.js';
import { REATTACH_BOUNDARY_METADATA } from '../../services/image-payload-references.js';
import {
  content,
  fnCall,
  fnResponse,
  userText,
} from '../../test-utils/model-fixtures.js';

// 【補足】付与されるブレークポイントの値。`as const` でリテラル型 'explicit' に固定する（string に広がらない）。
// config のモデル 'gpt-6.1-sol' は明示キャッシュ対応モデルとして扱われる架空の名前。
const marker = { mode: 'explicit' as const };
const config: ContentGeneratorConfig = { model: 'gpt-6.1-sol' };

// 【補足】共通の準備・検証ヘルパー。手順:
// 1. Gemini 形式の contents に自動メモリの目録（'memory catalog'）を付け、Responses API の input に変換する
//    （convertGeminiContentsToResponsesInput は cacheBoundary＝安定接頭辞の終端も返す）。
// 2. それを元にリクエストを作り、applyResponsesPromptCaching を適用する。
// 3. 不変条件を検証: 入力 contents とリクエストは変更されない、instructions と prompt_cache_key は同じ、
//    そしてブレークポイント以外の意味的な内容（文字列 → input_text 配列の正規化を考慮）は同一。
// 戻り値の request（適用前）と result（適用後）を各テストでさらに検証する。
function prepare(
  contents: Content[],
  overrides: Partial<ContentGeneratorConfig> = {},
  options?: ResponsesApiRequest['prompt_cache_options'],
) {
  const original = structuredClone(contents);
  const converted = convertGeminiContentsToResponsesInput({
    model: config.model,
    contents: appendAutoMemoryContext(contents, 'memory catalog'),
  });
  const request: ResponsesApiRequest = {
    model: overrides.model ?? config.model,
    input: converted.input,
    instructions: 'Preserve all safety and permission instructions.',
    prompt_cache_key: 'unchanged-key',
    ...(options ? { prompt_cache_options: options } : {}),
  };
  const before = structuredClone(request);
  const result = applyResponsesPromptCaching(
    request,
    { ...config, ...overrides },
    converted.cacheBoundary,
  );
  expect(contents).toEqual(original);
  expect(request).toEqual(before);
  expect(result.instructions).toBe(request.instructions);
  expect(result.prompt_cache_key).toBe(request.prompt_cache_key);
  const semanticInput = (input: ResponsesApiInputItem[]) =>
    JSON.parse(
      JSON.stringify(
        input.map((item) => {
          if (item.type === 'message' && typeof item.content === 'string') {
            return {
              ...item,
              content: [{ type: 'input_text', text: item.content }],
            };
          }
          if (
            item.type === 'function_call_output' &&
            typeof item.output === 'string'
          ) {
            return {
              ...item,
              output: [{ type: 'input_text', text: item.output }],
            };
          }
          return item;
        }),
        (key, value) => (key === 'prompt_cache_breakpoint' ? undefined : value),
      ),
    );
  expect(semanticInput(result.input)).toEqual(semanticInput(request.input));
  return { request, result };
}

// 【補足】model のツール呼び出し + user のツール結果 からなる 1 往復分の履歴を作る。
function toolTurn(id: string): Content[] {
  return [
    content('model', fnCall('read_file', { path: id }, id)),
    content('user', fnResponse('read_file', { output: `result ${id}` }, id)),
  ];
}

// 【補足】input 項目からブロック配列（message の content / ツール結果の output）を取り出す。文字列なら []。
function blocks(item: ResponsesApiInputItem) {
  const value =
    item.type === 'message'
      ? item.content
      : item.type === 'function_call_output'
        ? item.output
        : undefined;
  return Array.isArray(value) ? value : [];
}

// 【補足】リクエスト中でブレークポイントが付いたブロックの位置（項目番号・ブロック番号）を列挙する。
function breakpoints(request: ResponsesApiRequest) {
  return request.input.flatMap((item, itemIndex) =>
    blocks(item).flatMap((block, contentIndex) =>
      block.type === 'input_text' && block.prompt_cache_breakpoint
        ? [{ itemIndex, contentIndex }]
        : [],
    ),
  );
}

describe('Responses stable prefix caching', () => {
  // 【補足】並列ツール呼び出しの結果が 2 件連続する場合、途中（a）ではなく最後（b）にだけ目印を付ける。
  // 末尾のメモリ目録（volatile＝毎回変わりうる部分）には付けない。
  it('marks only the end of a consecutive group of tool outputs', () => {
    const { result } = prepare([
      userText('read both files'),
      content(
        'model',
        fnCall('read_file', {}, 'a'),
        fnCall('read_file', {}, 'b'),
      ),
      content(
        'user',
        fnResponse('read_file', { output: 'A' }, 'a'),
        fnResponse('read_file', { error: 'B failed' }, 'b'),
      ),
    ]);
    expect(result.input.slice(-3)).toEqual([
      {
        type: 'function_call_output',
        call_id: 'a',
        output: [{ type: 'input_text', text: 'A' }],
      },
      {
        type: 'function_call_output',
        call_id: 'b',
        output: [
          {
            type: 'input_text',
            text: 'B failed',
            prompt_cache_breakpoint: marker,
          },
        ],
      },
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'memory catalog' }],
      },
    ]);
    expect(breakpoints(result)).toHaveLength(2);
  });

  // 【補足】6 ターン分ツール往復を追加しながら、毎回「前回の最後の目印位置が今回も含まれる」こと
  // （目印は最大 3 個で古いものから入れ替わる）と、目印を除いた接頭辞の直列化結果が変わらないことを確認する。
  // 接頭辞が 1 バイトでも変わるとサーバー側のキャッシュがヒットしなくなるため重要。
  it('retains matching old endpoints and stable text-block shapes as markers rotate', () => {
    const history = [userText('Read files')];
    let previous: ResponsesApiRequest | undefined;
    for (let turn = 0; turn < 6; turn++) {
      history.push(...toolTurn(`file-${turn}`));
      const { result } = prepare(history);
      const endpoints = breakpoints(result);
      expect(endpoints).toHaveLength(Math.min(turn + 2, 3));
      if (previous) {
        const oldEndpoint = breakpoints(previous).at(-1)!;
        expect(endpoints).toContainEqual(oldEndpoint);
        // Ignoring cache metadata, the serialized stable prefix is unchanged.
        // キャッシュ用メタデータを無視すれば、直列化された安定接頭辞は変わらない。
        const strip = (value: unknown) =>
          JSON.parse(
            JSON.stringify(value, (key, entry) =>
              key === 'prompt_cache_breakpoint' ? undefined : entry,
            ),
          );
        expect(strip(result.input.slice(0, previous.input.length - 1))).toEqual(
          strip(previous.input.slice(0, -1)),
        );
      }
      previous = result;
    }
    expect(blocks(previous!.input[2]!)[0]).toEqual({
      type: 'input_text',
      text: 'result file-0',
    });
  });

  // 【補足】画像の再添付領域（REATTACH_BOUNDARY_METADATA の目印以降）とメモリ目録はリクエストごとに変わるため、
  // その手前（'stable question'）に目印を付ける。内部用メタデータが送信内容に漏れないことも確認する。
  it('anchors before the whole volatile image region and catalog', () => {
    const converted = convertGeminiContentsToResponsesInput({
      model: config.model,
      contents: appendAutoMemoryContext(
        [
          content(
            'user',
            { text: 'stable question' },
            {
              text: 'reattached images',
              partMetadata: { [REATTACH_BOUNDARY_METADATA]: true },
            },
            { inlineData: { mimeType: 'image/png', data: 'AA==' } },
          ),
        ],
        'memory catalog',
      ),
    });
    const result = applyResponsesPromptCaching(
      { model: config.model, input: converted.input },
      config,
      converted.cacheBoundary,
    );
    expect(breakpoints(result)).toEqual([{ itemIndex: 0, contentIndex: 0 }]);
    expect(blocks(result.input[0]!)).toHaveLength(4);
    expect(JSON.stringify(result)).not.toContain(REATTACH_BOUNDARY_METADATA);
  });

  // 【補足】ツールが返した画像や推論（reasoning）項目を含む場合も、項目の種類・順序を変えずに目印を付ける。
  it('keeps tool-returned images and reasoning in their original order', () => {
    const imageResult = fnResponse(
      'read_file',
      { output: 'image result' },
      'img',
    );
    imageResult.functionResponse!.parts = [
      { inlineData: { mimeType: 'image/png', data: 'AA==' } },
    ];
    const { request, result } = prepare([
      userText('Inspect image'),
      content(
        'model',
        { thought: true, text: 'reasoning summary' },
        fnCall('read_file', {}, 'img'),
      ),
      content('user', imageResult),
    ]);
    expect(result.input.map((item) => item.type)).toEqual(
      request.input.map((item) => item.type),
    );
    expect(result.input.at(-1)).toEqual({
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: 'memory catalog' }],
    });
    expect(result.input[1]).toEqual(request.input[1]);
    expect(breakpoints(result).at(-1)?.itemIndex).toBe(3);
  });

  // 【補足】適用しないケース: 非対応モデル、OpenAI 以外のモデル、明示的な無効化、オプトインの無い
  // 非公式ホスト、api.openai.com を装ったホスト名（.evil.test）。いずれも同一オブジェクトを返す（toBe）。
  it.each([
    { model: 'gpt-5.5' },
    { model: 'qwen3-coder-plus', enableCacheControl: true },
    { enableCacheControl: false },
    { baseUrl: 'https://proxy.example/v1' },
    { baseUrl: 'https://api.openai.com.evil.test/v1' },
  ])(
    'leaves unsupported or disabled configurations untouched: %j',
    (overrides) => {
      const { request, result } = prepare(
        [userText('hello'), ...toolTurn('a')],
        overrides,
      );
      expect(result).toBe(request);
    },
  );

  // 【補足】適用するケース: プロキシの明示オプトイン、公式ホスト、日付付きの対応モデル名。
  // 適用時は prompt_cache_options に { mode: 'implicit' } が補われる。
  it.each([
    { baseUrl: 'https://proxy.example/v1', enableCacheControl: true },
    { baseUrl: 'https://api.openai.com/v1' },
    { model: 'gpt-5.6-2026-08-01' },
  ])('supports declared cache capability: %j', (overrides) => {
    const { result } = prepare(
      [userText('hello'), ...toolTurn('a')],
      overrides,
    );
    expect(breakpoints(result)).toHaveLength(2);
    expect(result.prompt_cache_options).toEqual({ mode: 'implicit' });
  });

  // 【補足】呼び出し側が prompt_cache_options（implicit + TTL）を指定していればプロキシでもオプトインとみなし、
  // 指定された TTL はそのまま保つ。
  it('honors proxy opt-in through existing request options without changing the TTL', () => {
    const options = { mode: 'implicit' as const, ttl: '12h' as const };
    const { result } = prepare(
      [userText('hello')],
      { baseUrl: 'https://proxy.example/v1' },
      options,
    );
    expect(breakpoints(result)).toHaveLength(1);
    expect(result.prompt_cache_options).toEqual(options);
  });

  // 【補足】呼び出し側が explicit モードを指定していれば、自動付与はせずリクエストを変更しない。
  it('preserves caller-owned explicit-only mode', () => {
    const { request, result } = prepare(
      [userText('hello')],
      {},
      { mode: 'explicit', ttl: '30m' },
    );
    expect(result).toBe(request);
  });

  // 【補足】呼び出し側が既にブレークポイントを付けていれば、それを尊重して何もしない。
  it('preserves existing caller breakpoints', () => {
    const request: ResponsesApiRequest = {
      model: config.model,
      input: [
        {
          type: 'message',
          role: 'developer',
          content: [
            {
              type: 'input_text',
              text: 'caller policy',
              prompt_cache_breakpoint: { mode: 'explicit', ttl: '12h' },
            },
          ],
        },
      ],
    };
    expect(applyResponsesPromptCaching(request, config, { itemIndex: 0 })).toBe(
      request,
    );
  });

  // 【補足】テキスト + 画像のツール結果では、テキストブロックにだけ目印を付け、画像ブロックはそのまま。
  // 元のリクエストのオブジェクトは変更されない（コピーして書き換える）ことも確認する。
  it('keeps existing multimodal output blocks intact', () => {
    const request: ResponsesApiRequest = {
      model: config.model,
      input: [
        {
          type: 'function_call_output',
          call_id: 'image-call',
          output: [
            { type: 'input_text', text: 'image description' },
            { type: 'input_image', image_url: 'data:image/png;base64,AA==' },
          ],
        },
      ],
    };
    const result = applyResponsesPromptCaching(request, config, {
      itemIndex: 0,
    });
    expect(blocks(result.input[0]!)).toEqual([
      {
        type: 'input_text',
        text: 'image description',
        prompt_cache_breakpoint: marker,
      },
      { type: 'input_image', image_url: 'data:image/png;base64,AA==' },
    ]);
    expect(request.input[0]).toEqual({
      type: 'function_call_output',
      call_id: 'image-call',
      output: [
        { type: 'input_text', text: 'image description' },
        { type: 'input_image', image_url: 'data:image/png;base64,AA==' },
      ],
    });
  });

  // 【補足】境界が無い場合、および空の会話では、目印も prompt_cache_options も付けない。
  it('leaves requests without a volatile tail or a stable boundary unchanged', () => {
    const request: ResponsesApiRequest = { model: config.model, input: [] };
    expect(applyResponsesPromptCaching(request, config, undefined)).toBe(
      request,
    );
    const { result } = prepare([]);
    expect(result.prompt_cache_options).toBeUndefined();
    expect(breakpoints(result)).toEqual([]);
  });

  // 【補足】function_call_output と custom_tool_call_output が混在する連続グループでは、境界がグループの
  // 途中（ここでは文字列出力のため対象ブロックも無い）を指しても目印を付けずにそのまま返す。
  it('does not mark the middle of a mixed function/custom tool-output group', () => {
    const request: ResponsesApiRequest = {
      model: config.model,
      input: [
        { type: 'function_call_output', call_id: 'a', output: 'A' },
        { type: 'custom_tool_call_output', call_id: 'b', output: 'B' },
      ],
    };
    expect(applyResponsesPromptCaching(request, config, { itemIndex: 1 })).toBe(
      request,
    );
  });
});
