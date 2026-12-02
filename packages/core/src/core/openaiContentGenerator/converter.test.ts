/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { OpenAIContentConverter } from './converter.js';
import { toolCallArgumentsWereIncomplete } from '../incomplete-tool-call-args.js';
import { StreamingToolCallParser } from './streamingToolCallParser.js';
import { TaggedThinkingParser } from './taggedThinkingParser.js';
import type { RequestContext } from './types.js';
import {
  Type,
  FinishReason,
  type GenerateContentResponse,
  type GenerateContentParameters,
  type Content,
  type FunctionCall,
  type Part,
  type Tool,
  type CallableTool,
} from '@google/genai';
import type OpenAI from 'openai';
import {
  InMemoryImagePayloadStore,
  buildReattachParts,
  replaceImagePayloadsInPlace,
  trailingReattachPartCount,
} from '../../services/image-payload-references.js';
import { convertToFunctionResponse } from '../coreToolScheduler.js';
import { getToolCallPreparations } from '../tool-call-preparation.js';
import { isOpenAIReasoningThoughtPart } from '../../utils/thoughtUtils.js';
import { getGenAiUsageProvenance } from '../../telemetry/gen-ai-usage.js';
import { SchemaValidator } from '../../utils/schemaValidator.js';
import { convertGeminiContentsToResponsesInput } from '../openaiResponsesContentGenerator/responses-converter.js';
import type { ResponsesTextPart } from '../../utils/responses-message.js';
import { appendAutoMemoryContext } from '../../memory/request-context.js';
import {
  content,
  fnCall,
  fnResponse,
  modelText,
  userText,
} from '../../test-utils/model-fixtures.js';

// 【補足】このファイルの役割: ./converter.ts の OpenAIContentConverter（Gemini 形式 ⇔ OpenAI
// Chat Completions 形式の変換器）の単体テスト。converter は ./pipeline.ts の
// ContentGenerationPipeline から、送信直前（convertLlmRequestToOpenAI）と受信直後
// （convertOpenAIResponseToLlm / convertOpenAIChunkToLlm）に必ず呼ばれるため、ここの不具合は
// そのまま「履歴が壊れる」「ツール呼び出しが欠ける」「思考テキストが本文に漏れる」といった障害になる。
// 主な検証対象:
// - 思考署名（thought signature）、<think> タグ形式の思考、reasoning_content の扱い
// - ストリーミングのツール呼び出し断片の組み立て、累積型デルタの正規化、打ち切り（length）判定
// - 画像/音声/動画/PDF/ファイル参照の変換、モダリティ無効時のプレースホルダー、ツール結果内メディアの分割
// - ツール呼び出しと結果の対応付け（孤立した呼び出し・結果の修復）、使用量（usage）の変換
// 先頭のヘルパー群はテストを短く書くためのもの（OpenAI 側のメッセージを読むための緩い型など）。

type Message = OpenAI.Chat.ChatCompletionMessageParam;
/** Loose view of an OpenAI content part, for reading converted messages. （変換後メッセージを読むための、OpenAI の content パートの緩い型） */
type WirePart = {
  type: string;
  text?: string;
  image_url?: { url: string; detail?: string };
  input_audio?: { data: string; format: string };
  video_url?: { url: string };
  file?: { filename: string; file_data: string };
};

// 【補足】既定のリクエストコンテキスト。全モダリティ（画像・PDF・音声・動画）を有効にしておき、
// 個別テストで必要に応じて上書きする。RequestContext は ./types.ts で定義され、パイプラインが
// 1 リクエストごとに作って converter に渡す（モデル名、モダリティ、ストリーム用パーサー等を持つ）。
const baseRequestContext = (): RequestContext => ({
  model: 'test-model',
  modalities: { image: true, pdf: true, audio: true, video: true },
  startTime: 0,
});

// 【補足】delta 1 つだけを持つ最小の ChatCompletionChunk を作る。テストに不要なフィールドは省き、
// `as unknown as` で SDK の型へ強制キャストしている。
function openAIStreamChunk(
  delta: Record<string, unknown>,
  finishReason: string | null = null,
): OpenAI.Chat.ChatCompletionChunk {
  return {
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  } as unknown as OpenAI.Chat.ChatCompletionChunk;
}

const partsOf = (response: GenerateContentResponse) =>
  response.candidates?.[0]?.content?.parts;

/** Streams one delta chunk and returns the converted parts. （デルタチャンクを 1 つ流し、変換後の parts を返す） */
const streamParts = (
  ctx: RequestContext,
  delta: Record<string, unknown>,
  finishReason: string | null = null,
) =>
  partsOf(
    OpenAIContentConverter.convertOpenAIChunkToLlm(
      openAIStreamChunk(delta, finishReason),
      ctx,
    ),
  );

/**
 * Streams each step's delta through `ctx`, then expects each step's parts in
 * order; returns the parts.
 *
 * 日本語
 * 各ステップのデルタを `ctx` を通して順に流し、その後各ステップの parts が期待どおりかを
 * 順番に検証する。変換後の parts を返す。
 * 【補足】ctx（RequestContext）にはストリーム中の状態（ツール呼び出しパーサー等）が保持されるため、
 * 同じ ctx を使い回すことで「チャンクをまたいだ状態遷移」を検証できる。
 */
const expectSteps = (
  ctx: RequestContext,
  steps: Array<[Record<string, unknown>, Part[], string?]>,
) => {
  const results = steps.map(([delta, , finishReason = null]) =>
    streamParts(ctx, delta, finishReason),
  );
  steps.forEach(([, expected], i) => expect(results[i]).toEqual(expected));
  return results;
};

const expectThrowType = (act: () => unknown, type: string) =>
  expect(act).toThrowError(expect.objectContaining({ type }));

/** One assertion each for the call's name, args and id. （関数呼び出しの name・args・id をそれぞれ 1 つずつ検証する） */
const expectFnCall = (
  fn: FunctionCall | undefined,
  id: string,
  name: string,
  args: Record<string, unknown>,
) => {
  expect(fn?.name).toBe(name);
  expect(fn?.args).toEqual(args);
  expect(fn?.id).toBe(id);
};

/** One assertion per expected item, in order. （期待値の各要素について、順番に 1 つずつ検証する） */
const expectEach = (actual: unknown[], expected: unknown[]) =>
  expected.forEach((value, index) => expect(actual[index]).toEqual(value));

const thoughtPart = (text: string): Part => ({ text, thought: true });

const inline = (
  mimeType: string,
  data: string,
  displayName?: string,
): Part => ({
  inlineData: {
    mimeType,
    data,
    ...(displayName !== undefined ? { displayName } : {}),
  },
});

const fileRef = (
  mimeType: string,
  fileUri: string,
  displayName?: string,
): Part => ({
  fileData: {
    mimeType,
    fileUri,
    ...(displayName !== undefined ? { displayName } : {}),
  },
});

/** A `functionResponse` part that also carries nested `parts`. （入れ子の `parts`（画像などのメディア）も持つ `functionResponse` パート） */
const fnResult = (
  name: string,
  response: Record<string, unknown>,
  id: string,
  parts: unknown[],
): Part => ({
  functionResponse: { id, name, response, parts: parts as Part[] },
});

/** A model turn calling `name` as `id`, then the user turn answering it. （ツール `name` を `id` で呼び出すモデルのターンと、それに応答するユーザーのターンの組） */
const exchange = (
  id: string,
  name: string,
  response: Record<string, unknown>,
  parts?: unknown[],
  args: Record<string, unknown> = {},
): Content[] => [
  content('model', fnCall(name, args, id)),
  content(
    'user',
    parts
      ? fnResult(name, response, id, parts)
      : fnResponse(name, response, id),
  ),
];

const req = (...contents: Content[]): GenerateContentParameters => ({
  model: 'models/test',
  contents,
});

const byRole = (messages: Message[], role: Message['role']) =>
  messages.filter((m) => m.role === role);
const findRole = (messages: Message[], role: Message['role']) =>
  messages.find((m) => m.role === role);
const wireParts = (message: Message | undefined) =>
  message?.content as WirePart[];
/** The tool message's parts, after checking it exists with array content. （tool メッセージが存在し content が配列であることを確認してから、その parts を返す） */
const toolPartsOf = (messages: Message[]) => {
  const toolMessage = findRole(messages, 'tool');
  expect(toolMessage).toBeDefined();
  expect(Array.isArray(toolMessage?.content)).toBe(true);
  return wireParts(toolMessage);
};
const typesOf = (parts: WirePart[]) => parts.map((p) => p.type);
const partOf = (parts: WirePart[], type: string) =>
  parts.find((p) => p.type === type);
const imageUrlOf = (parts: WirePart[]) =>
  partOf(parts, 'image_url')?.image_url?.url;
const toolReply = (tool_call_id: string) => ({ role: 'tool', tool_call_id });
const textsOf = (parts: WirePart[]) =>
  parts.filter((p) => p.type === 'text').map((p) => p.text);
/** Expects exactly [text containing each fragment, PNG image_url]. （ちょうど [各断片を含む text, PNG の image_url] の 2 要素であることを期待する） */
const expectTextThenPng = (parts: WirePart[], ...fragments: string[]) => {
  expect(parts).toHaveLength(2);
  expect(parts[0].type).toBe('text');
  for (const fragment of fragments) {
    expect(parts[0].text).toContain(fragment);
  }
  expect(parts[1].type).toBe('image_url');
  expect(parts[1].image_url?.url).toContain('data:image/png');
};
/** Ids of an assistant message's tool calls (undefined when it has none). （assistant メッセージのツール呼び出し ID の一覧。呼び出しが無ければ undefined） */
const callIdsOf = (message: Message | undefined) =>
  (
    message as OpenAI.Chat.ChatCompletionAssistantMessageParam | undefined
  )?.tool_calls?.map((toolCall) => toolCall.id);
// 【補足】`(message): message is X => ...` は型ガード（type predicate）。filter の結果の型が
// X[] に絞り込まれるので、後続で tool_call_id を型安全に読める（Java の instanceof 後キャストに近い）。
const toolCallIdsOf = (messages: Message[]) =>
  messages
    .filter(
      (message): message is OpenAI.Chat.ChatCompletionToolMessageParam =>
        message.role === 'tool' && 'tool_call_id' in message,
    )
    .map((message) => message.tool_call_id);

describe('OpenAIContentConverter', () => {
  let converter: typeof OpenAIContentConverter;
  let requestContext: RequestContext;

  beforeEach(() => {
    converter = OpenAIContentConverter;
    requestContext = baseRequestContext();
  });

  const toOpenAI = (
    request: GenerateContentParameters,
    overrides: Partial<RequestContext> = {},
  ) =>
    converter.convertLlmRequestToOpenAI(request, {
      ...requestContext,
      ...overrides,
    });

  /** Converts a request holding `contents`, overriding the default context. （`contents` を持つリクエストを、既定のコンテキストを上書きして変換する） */
  const toMessagesWith = (
    overrides: Partial<RequestContext>,
    ...contents: Content[]
  ) => toOpenAI(req(...contents), overrides);
  const toMessages = (...contents: Content[]) =>
    toMessagesWith({}, ...contents);
  /** Same, with strict OpenAI tool-result media splitting (splitToolMedia). （同上だが、厳格な OpenAI 向けにツール結果内のメディアを分割する（splitToolMedia）設定で変換する） */
  const toSplitMessages = (...contents: Content[]) =>
    toMessagesWith({ splitToolMedia: true }, ...contents);

  // 【補足】自動メモリのカタログ（appendAutoMemoryContext で末尾に足されるテキスト）を追加しても、
  // それより前の部分のシリアライズ結果が 1 バイトも変わらないことを確認する。プロバイダー側の
  // プロンプトキャッシュ（prefix cache）は先頭一致で効くため、前方が変わるとキャッシュが外れて
  // コストと遅延が増える。カタログの内容が変わっても（2 種類で確認）前方は同一であるべき。
  it.each(['user question', 'tool result'] as const)(
    'preserves the serialized prefix before the catalog after a %s',
    (tail) => {
      const history = [
        userText('earlier user turn'),
        ...(tail === 'user question'
          ? [modelText('earlier answer'), userText('current question')]
          : exchange('read-1', 'read_file', { content: 'saved notes' })),
      ];
      const request = {
        ...req(...history),
        config: { systemInstruction: 'stable memory policy' },
      };
      const baseline = JSON.stringify(toOpenAI(request));

      for (const catalog of ['CURRENT_ENTRY', 'UPDATED_LONGER_ENTRY']) {
        const messages = toOpenAI({
          ...request,
          contents: appendAutoMemoryContext(history, catalog),
        });
        const last = messages.at(-1);
        expect(last?.role).toBe('user');
        const parts = wireParts(last);
        expect(Array.isArray(parts)).toBe(true);
        expect(parts.at(-1)).toEqual({ type: 'text', text: catalog });
        expect(JSON.stringify(messages)).not.toContain('"partMetadata"');

        const prefix = messages.slice(0, -1);
        if (parts.length > 1) {
          prefix.push({ ...last!, content: parts.slice(0, -1) } as Message);
        }
        expect(JSON.stringify(prefix)).toBe(baseline);
      }
    },
  );

  // 【補足】非ストリーミング応答（ChatCompletion）を組み立てて Gemini 形式へ変換するヘルパー。
  // choice() は choices[] の 1 要素（assistant メッセージと finish_reason）を作る。
  const toLlm = (
    choices: unknown[],
    extra: Record<string, unknown> = {},
    ctx: RequestContext = requestContext,
  ) =>
    converter.convertOpenAIResponseToLlm(
      {
        object: 'chat.completion',
        id: 'chatcmpl',
        created: 123,
        model: 'test-model',
        choices,
        ...extra,
      } as unknown as OpenAI.Chat.ChatCompletion,
      ctx,
    );
  const choice = (
    message: Record<string, unknown>,
    finish_reason: unknown = 'stop',
  ) => ({
    index: 0,
    message: { role: 'assistant', ...message },
    finish_reason,
    logprobs: null,
  });

  // 【補足】自由形式（Freeform）の exec ツール呼び出しが履歴にあっても、Chat Completions では
  // 通常の function 呼び出し（arguments は JSON 文字列）と tool メッセージとして再エンコードされることを確認する。
  it('re-encodes Freeform exec history as Chat function messages', () => {
    const source = String.raw`text("one\\ntwo");`;
    const messages = toMessages(
      ...exchange('call_exec', 'exec', { output: 'done' }, undefined, {
        source,
      }),
    );

    expect(messages).toEqual([
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_exec',
            type: 'function',
            function: { name: 'exec', arguments: JSON.stringify({ source }) },
          },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'call_exec',
        content: [{ type: 'text', text: 'done' }],
      },
    ]);
  });

  // 【補足】ストリーミング用のコンテキストを作るヘルパー群。
  // - withStreamParser: ツール呼び出しの断片を組み立てる StreamingToolCallParser を持たせる
  // - withTaggedThinking*: 本文中の <think>…</think> タグを思考として扱う設定
  // - withQwen3TaggedThinkingStreamParser: reasoning_content の後に本文へ漏れたタグを除去する Qwen3 向け設定
  const withStreamParser = (
    toolCallParser = new StreamingToolCallParser(),
  ): RequestContext => ({ ...requestContext, toolCallParser });
  const withTaggedThinkingOptions = (): RequestContext => ({
    ...requestContext,
    responseParsingOptions: { taggedThinkingTags: true },
  });
  const withTaggedThinkingStreamParser = (): RequestContext => ({
    ...withStreamParser(),
    responseParsingOptions: { taggedThinkingTags: true },
    taggedThinkingParser: new TaggedThinkingParser(),
  });
  const withQwen3TaggedThinkingStreamParser = (): RequestContext => ({
    ...withStreamParser(),
    model: 'qwen3.8-max',
    responseParsingOptions: {
      contentOnlyThinkingTagLeaks: true,
      taggedThinkingTagsAfterReasoning: true,
    },
  });

  const hasOpenAIToolCalls = (
    message: Message,
  ): message is OpenAI.Chat.ChatCompletionAssistantMessageParam & {
    tool_calls: OpenAI.Chat.ChatCompletionMessageToolCall[];
  } =>
    message.role === 'assistant' &&
    'tool_calls' in message &&
    Array.isArray(message.tool_calls);

  const isOpenAISplitMediaMessage = (message: Message) =>
    message.role === 'user' &&
    Array.isArray(message.content) &&
    message.content.some((part) =>
      ['image_url', 'input_audio', 'video_url', 'file'].includes(
        (part as { type?: string }).type ?? '',
      ),
    );

  // 【補足】思考署名（thought signature）: Gemini 系モデルが思考の継続性のために返す不透明な文字列。
  // OpenAI 互換経路では tool_call の thoughtSignature（直接）か extra_content.google.thought_signature
  // （入れ子）で運ばれる。受信時に取り込み、次のリクエストで同じ関数呼び出しに付けて返送しないと
  // プロバイダーがエラーにすることがあるため、取り込み・返送・並列呼び出し間で混ざらないことを検証する。
  describe('thought signatures', () => {
    it.each([
      ['direct', { thoughtSignature: 'sig-a' }],
      ['nested', { extra_content: { google: { thought_signature: 'sig-a' } } }],
      [
        'identical dual',
        {
          thoughtSignature: 'sig-a',
          extra_content: { google: { thought_signature: 'sig-a' } },
        },
      ],
    ])(
      // 【補足】直接・入れ子・両方同値のいずれの形でも、非ストリーミング応答の署名が
      // Gemini の Part.thoughtSignature に取り込まれることを確認する。
      'captures %s signatures from non-streaming tool calls',
      (_name, extension) => {
        const response = toLlm([
          choice(
            {
              tool_calls: [
                {
                  id: 'call_read',
                  type: 'function',
                  function: { name: 'read_file', arguments: '{"path":"a.ts"}' },
                  ...extension,
                },
              ],
            },
            'tool_calls',
          ),
        ]);

        expect(partsOf(response)).toEqual([
          {
            functionCall: {
              id: 'call_read',
              name: 'read_file',
              args: { path: 'a.ts' },
            },
            thoughtSignature: 'sig-a',
          },
        ]);
      },
    );

    // 【補足】直接と入れ子で値が食い違う場合は、どちらかを推測で選ばず署名なしとして扱う。
    it('does not guess when direct and nested signatures conflict', () => {
      const response = toLlm([
        choice(
          {
            tool_calls: [
              {
                id: 'call_read',
                type: 'function',
                function: { name: 'read_file', arguments: '{}' },
                thoughtSignature: 'sig-direct',
                extra_content: {
                  google: { thought_signature: 'sig-nested' },
                },
              },
            ],
          },
          'tool_calls',
        ),
      ]);

      expect(partsOf(response)).toEqual([
        {
          functionCall: { id: 'call_read', name: 'read_file', args: {} },
        },
      ]);
    });

    // 【補足】履歴を送り返すときは、どちらの形式を期待するプロバイダーでも通るよう、署名を
    // 直接（thoughtSignature）と入れ子（extra_content.google）の両方に付けることを確認する。
    it('replays a signed function call with both OpenAI wire extensions', () => {
      const messages = toMessages(
        content('model', {
          functionCall: { id: 'call_read', name: 'read_file', args: {} },
          thoughtSignature: 'sig-a',
        }),
        content(
          'user',
          fnResponse('read_file', { output: 'done' }, 'call_read'),
        ),
      );

      expect(messages.find(hasOpenAIToolCalls)?.tool_calls).toEqual([
        {
          id: 'call_read',
          type: 'function',
          function: { name: 'read_file', arguments: '{}' },
          thoughtSignature: 'sig-a',
          extra_content: { google: { thought_signature: 'sig-a' } },
        },
      ]);
    });

    // 【補足】ストリーミングで 2 つの並列呼び出し（index 0 と 1）の断片が交互に届いても、
    // 署名がそれぞれ自分の呼び出しに付いたまま、終了時（finish_reason）にまとめて出力されることを確認する。
    it('keeps streaming signatures attached to their own parallel calls', () => {
      const stream = withStreamParser();
      streamParts(stream, {
        tool_calls: [
          {
            index: 0,
            id: 'call_read',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":' },
            thoughtSignature: 'sig-read',
          },
        ],
      });
      streamParts(stream, {
        tool_calls: [
          {
            index: 1,
            id: 'call_glob',
            type: 'function',
            function: { name: 'glob', arguments: '{}' },
            extra_content: {
              google: { thought_signature: 'sig-glob' },
            },
          },
        ],
      });
      streamParts(stream, {
        tool_calls: [{ index: 0, function: { arguments: '"a.ts"}' } }],
      });

      expect(streamParts(stream, {}, 'tool_calls')).toEqual([
        {
          functionCall: {
            id: 'call_read',
            name: 'read_file',
            args: { path: 'a.ts' },
          },
          thoughtSignature: 'sig-read',
        },
        {
          functionCall: { id: 'call_glob', name: 'glob', args: {} },
          thoughtSignature: 'sig-glob',
        },
      ]);
    });

    // 【補足】署名が最後のチャンク（finish_reason と同じデルタ）で遅れて届いても取りこぼさない。
    it('captures a signature delivered on the finish delta', () => {
      const stream = withStreamParser();
      streamParts(stream, {
        tool_calls: [
          {
            index: 0,
            id: 'call_read',
            type: 'function',
            function: { name: 'read_file', arguments: '{}' },
          },
        ],
      });

      expect(
        streamParts(
          stream,
          {
            tool_calls: [{ index: 0, thoughtSignature: 'sig-late' }],
          },
          'tool_calls',
        ),
      ).toEqual([
        {
          functionCall: { id: 'call_read', name: 'read_file', args: {} },
          thoughtSignature: 'sig-late',
        },
      ]);
    });
  });

  // 【補足】ストリームごとに RequestContext に保持されるパーサー状態（ツール呼び出しの組み立て、
  // 思考タグ候補の保留、末尾タグフィルター等）を検証するグループ。特に「思考タグの漏れ（protocol tag
  // leak）」: reasoning_content を持たないモデルが本文に </think> などのタグを漏らすケースで、
  // - 本文末尾の孤立した閉じタグだけなら除去して続行（protocolTagSanitized に記録）
  // - 曖昧なリテラル（コード例など）はそのまま残す
  // - 思考の漏れと判断したら InvalidStreamError（PROTOCOL_TAG_LEAK）を投げ、パイプラインに再試行させる
  // という振り分けが正しく行われることを確認する。
  describe('stream-local parser state', () => {
    /** Sends one chunk (provider model 'test') and returns the converted response. （チャンクを 1 つ送り（プロバイダーのモデル名は 'test'）、変換後のレスポンスを返す） */
    const send = (
      stream: RequestContext,
      delta: Record<string, unknown>,
      finishReason: string | null = null,
    ) =>
      converter.convertOpenAIChunkToLlm(
        {
          ...openAIStreamChunk(delta, finishReason),
          id: 'chunk',
          created: 1,
          model: 'test',
        },
        stream,
      );

    const toolCall = (
      index: number,
      id: string,
      name: string,
      args = '{}',
    ) => ({
      index,
      id,
      function: { name, arguments: args },
    });

    const readCallPart = {
      functionCall: { id: 'call_read', name: 'read_file', args: {} },
    };

    const contentOnlyStream = () => ({
      ...withStreamParser(),
      responseParsingOptions: { contentOnlyThinkingTagLeaks: true },
    });

    // 【補足】'<' '/thi' 'nk>' のようにチャンクをまたいで届く末尾の孤立タグを、確定するまで出力せず
    // 保留し、正常終了（stop）時に除去して sanitized として記録することを確認する。
    it('withholds a split trailing orphan tag until a normal finish', () => {
      const stream = contentOnlyStream();
      const responses = [
        send(stream, { content: 'I need to verify the branch state.\n    <' }),
        send(stream, { content: '/thi' }),
        send(stream, { content: 'nk>\n' }),
      ];
      expect(responses.flatMap((response) => partsOf(response) ?? [])).toEqual([
        { text: 'I need to verify the branch state.' },
      ]);
      expect(partsOf(finishStream(stream, 'stop'))).toEqual([]);
      expect((stream as RequestContext).protocolTagSanitized).toEqual({
        tagName: 'think',
        toolCallCount: 0,
      });
    });

    // 【補足】コードブロック内・インラインコード・インデント付き・<pre>/<textarea> 内・末尾でない
    // タグなど、「説明として書かれた」可能性があるものは除去しない（1 文字ずつ流しても元の文字列に戻る）。
    it.each([
      'Example: `</think>`\n</think>',
      '```xml\n</think>\n```\n</think>',
      '~~~xml\n</thinking>\n~~~\n</thinking>',
      'Example:\n<think>literal\n</think>',
      'Explanation:\n</think>\nMore text.',
      'Pattern to strip:\n\n    </thinking>',
      'Do this:\n\n\t</think>\n',
      'Use:\n<pre>\n</thinking>',
      'Use:\n<textarea>\n</think>',
      'First the closer:\n</thinking>\nthen again:\n</thinking>',
    ])('preserves ambiguous or nonterminal literal text: %s', (text) => {
      const stream = contentOnlyStream();
      const parts = [...text].flatMap(
        (character) => partsOf(send(stream, { content: character })) ?? [],
      );
      parts.push(...(partsOf(finishStream(stream, 'stop')) ?? []));
      expect(parts.map((part) => part.text ?? '').join('')).toBe(text);
    });

    // 【補足】本文末尾の孤立タグの後にツール呼び出しで終わった場合も、タグを除去し
    // sanitized（タグ名 thinking、ツール呼び出し 1 件）として記録する。
    it('suppresses a trailing orphan tag on a tool-call finish', () => {
      const stream = contentOnlyStream();
      send(stream, {
        content: 'I need to verify the branch state.\n    </thinking>',
      });
      send(stream, openCall('call_1', 'run_shell_command', '{}'));
      const last = finishStream(stream, 'tool_calls');
      expect(partsOf(last)?.some((part) => part.functionCall)).toBe(true);
      expect(
        partsOf(last)
          ?.map((part) => part.text ?? '')
          .join(''),
      ).toBe('');
      expectSanitized(stream, 'thinking', 1);
    });

    // 【補足】非ストリーミング応答でも、finish_reason が無い／正常終了なら末尾の孤立タグを除去する（下の 2 件）。
    it('also filters a nonstreaming suffix with no finish reason', () => {
      const response = converter.convertOpenAIResponseToLlm(
        {
          choices: [choice({ content: 'Answer.\n</thinking>' }, null)],
        } as OpenAI.Chat.ChatCompletion,
        contentOnlyStream(),
      );
      expect(partsOf(response)).toEqual([{ text: 'Answer.' }]);
    });

    // 【補足】出力上限（length）やコンテンツフィルターなど正常終了でない場合は、本文が途中で
    // 切れている可能性があるので、閉じタグを「末尾」と断定せずそのまま残す。
    it.each(['length', 'content_filter', 'an_unmapped_reason'])(
      'preserves a closing tag when the provider reports %s',
      (finishReason) => {
        const stream = contentOnlyStream();
        const first = send(stream, { content: 'Answer.\n</think>' });
        const last = finishStream(stream, finishReason);
        expect(
          [...(partsOf(first) ?? []), ...(partsOf(last) ?? [])]
            .map((part) => part.text ?? '')
            .join(''),
        ).toBe('Answer.\n</think>');
        expect((stream as RequestContext).protocolTagSanitized).toBeUndefined();
      },
    );

    it('also filters a normally completed nonstreaming prose suffix', () => {
      const response = converter.convertOpenAIResponseToLlm(
        {
          choices: [choice({ content: 'Answer.\n    </thinking>\n' })],
        } as OpenAI.Chat.ChatCompletion,
        contentOnlyStream(),
      );
      expect(partsOf(response)).toEqual([{ text: 'Answer.' }]);
    });

    it('keeps a nonstreaming suffix when reasoning carried a thinking tag', () => {
      // The reasoning conjunct of `completedNormally` is the only
      // cross-channel guard on this path: `hasThinkingTagInReasoning` is
      // assigned inside `convertOpenAIChunkToLlm` alone, so a non-streaming
      // completion never carries it. Without the conjunct the tagged
      // reasoning channel survives while the content channel is stripped,
      // laundering the leak into clean prose.
      //
      // 日本語
      // `completedNormally` の reasoning 側の条件（論理積の一項）が、この経路で唯一のチャネル横断の
      // ガードである: `hasThinkingTagInReasoning` は `convertOpenAIChunkToLlm` の中でしか代入されないので、
      // 非ストリーミングの応答がそれを持つことは無い。この条件が無いと、タグ付きの reasoning チャネルは
      // 残ったまま content チャネルだけが除去され、漏れが「きれいな本文」に洗浄（launder）されてしまう。
      // 【補足】つまり reasoning にタグがある場合は、本文の閉じタグも思考の一部の可能性があるため除去しない。
      const context = contentOnlyStream();
      const response = converter.convertOpenAIResponseToLlm(
        {
          choices: [
            choice({
              content: 'Answer.\n</thinking>',
              reasoning_content: 'Let me check <thinking>',
            }),
          ],
        } as OpenAI.Chat.ChatCompletion,
        context,
      );
      expect(partsOf(response)).toEqual([
        thoughtPart('Let me check <thinking>'),
        { text: 'Answer.\n</thinking>' },
      ]);
      expect(context.protocolTagSanitized).toBeUndefined();
    });

    // 【補足】改行 CRLF（\r\n）がチャンク境界で分かれても、タグ除去後に '\r' が残らないことを確認する。
    it('holds a CRLF split across chunks without leaving a carriage return', () => {
      const stream = contentOnlyStream();
      const parts = ['Answer.\r', '\n', '</think>'].flatMap(
        (content) => partsOf(send(stream, { content })) ?? [],
      );
      parts.push(...(partsOf(finishStream(stream, 'stop')) ?? []));
      expect(parts.map((part) => part.text ?? '').join('')).toBe('Answer.');
    });

    // 【補足】reasoning_content に開きタグ <think> があり、本文に閉じタグがある（チャネルをまたいだ漏れ）
    // 場合は、同じチャンクでも別チャンクでも PROTOCOL_TAG_LEAK として拒否する。
    it.each([true, false])(
      'retains cross-channel leak rejection with reasoning in the same chunk: %s',
      (sameChunk) => {
        const stream = contentOnlyStream();
        const reasoning_content = 'Let me check<think>';
        if (!sameChunk) send(stream, { reasoning_content });
        expectThrowType(
          () =>
            send(stream, {
              ...(sameChunk ? { reasoning_content } : {}),
              content: 'the result\n</think>\n',
            }),
          'PROTOCOL_TAG_LEAK',
        );
      },
    );

    const emitReasoning = (stream: RequestContext, text = 'Let me check.') =>
      send(stream, { reasoning_content: text });
    /** A plain-parser stream that has already emitted `text` as reasoning. （`text` を reasoning として出力済みの、通常パーサーのストリーム） */
    const afterReasoning = (text?: string) => {
      const stream = withStreamParser();
      emitReasoning(stream, text);
      return stream;
    };

    // 【補足】以下はこのグループ専用の小さなヘルパー:
    // - emitToolCall: 本文とツール呼び出しを同じチャンクで送る
    // - finishStream / finishedCall: 空デルタ + finish_reason で終了させ、完成した関数呼び出しを取り出す
    // - expectHeld: そのチャンクでは何も出力されない（保留された）ことを確認する
    // - expectLeakOn / expectUnsanitizedLeak: PROTOCOL_TAG_LEAK が投げられることを確認する
    // - expectSanitized: 除去して許容した記録（タグ名・ツール呼び出し数）を確認する
    const emitToolCall = (
      stream: RequestContext,
      content: string,
      toolArguments = '{}',
    ) =>
      send(stream, {
        content,
        tool_calls: [toolCall(0, 'call_read', 'read_file', toolArguments)],
      });

    const finishStream = (
      stream: RequestContext,
      finishReason = 'tool_calls',
    ) => send(stream, {}, finishReason);
    const finishedCall = (stream: RequestContext) =>
      partsOf(finishStream(stream))?.find((p: Part) => p.functionCall)
        ?.functionCall;
    const openCall = (id: string, name: string, args: string) => ({
      tool_calls: [
        { ...toolCall(0, id, name, args), type: 'function' as const },
      ],
    });
    const expectHeld = (...responses: GenerateContentResponse[]) =>
      responses.forEach((response) => expect(partsOf(response)).toEqual([]));
    const expectLeakOn = (
      stream: RequestContext,
      delta: Record<string, unknown>,
      finishReason: string | null = null,
    ) =>
      expectThrowType(
        () => send(stream, delta, finishReason),
        'PROTOCOL_TAG_LEAK',
      );

    const expectSanitized = (
      stream: RequestContext,
      tagName: string,
      toolCallCount: number,
    ) =>
      expect((stream as RequestContext).protocolTagSanitized).toEqual({
        tagName,
        toolCallCount,
      });

    const expectUnsanitizedLeak = (
      stream: RequestContext,
      act: () => unknown = () => finishStream(stream),
    ) => {
      expectThrowType(act, 'PROTOCOL_TAG_LEAK');
      expect(stream.protocolTagSanitized).toBeUndefined();
    };

    /** Sends each content chunk, finishing with 'stop' on the last one. （各 content チャンクを送り、最後のチャンクで 'stop' として終了させる） */
    const sendAll = (stream: RequestContext, chunks: string[]) =>
      chunks.flatMap(
        (content, index) =>
          partsOf(
            send(
              stream,
              { content },
              index === chunks.length - 1 ? 'stop' : null,
            ),
          ) ?? [],
      );

    /** Holds each content chunk and the tool-call chunk carrying `tag`, then recovers the call. （各 content チャンクと `tag` を含むツール呼び出しチャンクが保留され、最後に呼び出しが回復されることを確認する） */
    const expectRecovered = (held: string[], tag: string) => {
      const stream = afterReasoning();
      const responses = held.map((content) => send(stream, { content }));
      responses.push(emitToolCall(stream, tag));
      const finish = finishStream(stream);

      expectHeld(...responses);
      expect(partsOf(finish)).toEqual([readCallPart]);
      expectSanitized(stream, 'think', 1);
    };

    it('creates fresh parser instances', () => {
      const ctx1 = new StreamingToolCallParser();
      const ctx2 = new StreamingToolCallParser();

      expect(ctx1).toBeInstanceOf(StreamingToolCallParser);
      expect(ctx2).toBeInstanceOf(StreamingToolCallParser);
      expect(ctx1).not.toBe(ctx2);
    });

    it('preserves the provider model from stream chunks', () => {
      const response = send(withStreamParser(), { content: 'ok' });

      expect(response.modelVersion).toBe('test');
    });

    it('isolates two contexts so writes to one do not leak into the other', () => {
      // Regression for issue #3516: the parser used to be a Converter instance
      // field, so two concurrent streams sharing one Config.contentGenerator
      // overwrote each other's tool-call buffers.
      // issue #3516 の回帰テスト: 以前はパーサーが Converter のインスタンスフィールドだったため、
      // 1 つの Config.contentGenerator を共有する 2 本の並行ストリームが互いのツール呼び出し
      // バッファを上書きしていた。
      // 【補足】現在はパーサーを RequestContext（ストリームごと）に持たせることで分離している。
      const ctx1 = new StreamingToolCallParser();
      const ctx2 = new StreamingToolCallParser();

      ctx1.addChunk(0, '{"a":1}', 'call_A', 'fn_A');
      ctx2.addChunk(0, '{"b":2}', 'call_B', 'fn_B');

      expect(ctx1.getBuffer(0)).toBe('{"a":1}');
      expect(ctx2.getBuffer(0)).toBe('{"b":2}');
      expect(ctx1.getToolCallMeta(0).id).toBe('call_A');
      expect(ctx2.getToolCallMeta(0).id).toBe('call_B');
    });

    const shellCall = (id: string) => [
      { id, name: 'shell', args: { cmd: 'echo hi' }, index: 0 },
    ];

    // 【補足】一部のプロバイダーは完成済みの引数を同じ id で再送してくる。完成した JSON の後の
    // 再送は無視し（'{..}{..}' のように連結しない）、通常の断片化された JSON は連結を続けることを確認する。
    it('ignores replay chunks after an id already has complete JSON args', () => {
      const parser = new StreamingToolCallParser();
      parser.addChunk(0, '{"cmd":"echo hi"}', 'dup_id_0001', 'shell');
      parser.addChunk(0, '{"cmd":"echo hi"}', 'dup_id_0001', 'shell');

      expect(parser.getBuffer(0)).toBe('{"cmd":"echo hi"}');
      expect(parser.getCompletedToolCalls()).toEqual(shellCall('dup_id_0001'));
    });

    it('keeps accumulating normal fragmented JSON before it is complete', () => {
      const parser = new StreamingToolCallParser();
      parser.addChunk(0, '{"cmd"', 'call_fragmented', 'shell');
      parser.addChunk(0, ':"echo hi"}', 'call_fragmented', 'shell');

      expect(parser.getCompletedToolCalls()).toEqual(
        shellCall('call_fragmented'),
      );
    });

    it('demuxes interleaved chunks from two concurrent streams correctly (#3516)', () => {
      // Two subagents share one Config (hence one Converter) and their streams
      // interleave. Pre-fix every chunk fed one shared parser and both calls
      // were corrupted; per-stream contexts keep each stream's chunks apart.
      // 2 つのサブエージェントが 1 つの Config（したがって 1 つの Converter）を共有し、それぞれの
      // ストリームが交互に届く。修正前は全チャンクが共有の 1 パーサーに流れ込み両方の呼び出しが
      // 壊れていたが、ストリームごとのコンテキストで各ストリームのチャンクを分離している。
      const streamA = withStreamParser();
      const streamB = withStreamParser();
      const args = (argsText: string) => ({
        tool_calls: [{ index: 0, function: { arguments: argsText } }],
      });

      send(streamA, openCall('call_A', 'read_file', '{"file_path":"/a'));
      send(streamB, openCall('call_B', 'read_file', '{"file_path":"/b'));
      send(streamA, args('/x.ts"}'));
      send(streamB, args('/y.ts"}'));

      expectFnCall(finishedCall(streamA), 'call_A', 'read_file', {
        file_path: '/a/x.ts',
      });
      expectFnCall(finishedCall(streamB), 'call_B', 'read_file', {
        file_path: '/b/y.ts',
      });
    });

    it('emits no-argument tool calls that stream an empty arguments string', () => {
      // Providers (e.g. llama.cpp-style servers) may finish a no-argument call
      // with `arguments: ""` and no follow-up fragment. Dropping it would make
      // the turn look empty and trigger retries.
      // プロバイダー（llama.cpp 系のサーバーなど）は、引数なしの呼び出しを `arguments: ""` のまま
      // 後続の断片なしで終えることがある。これを捨てるとターンが空に見えて再試行を誘発してしまう。
      const stream = withStreamParser();
      send(stream, openCall('call_noargs', 'list_sessions', ''));

      expectFnCall(finishedCall(stream), 'call_noargs', 'list_sessions', {});
    });

    // 【補足】id も名前も無い空のスロット（phantom slot）が有効な呼び出しと並んで届いても無視し、
    // 有効な呼び出しだけを出力する。
    it('ignores a phantom slot beside a valid tool call', () => {
      const stream = withStreamParser();
      send(stream, {
        tool_calls: [
          toolCall(0, 'call_edit', 'edit'),
          { index: 1, function: {} },
        ],
      });

      const result = finishStream(stream);

      expect(partsOf(result)).toEqual([
        { functionCall: { id: 'call_edit', name: 'edit', args: {} } },
      ]);
      expect(result.candidates?.[0]?.finishReason).toBe(FinishReason.STOP);
    });

    // 【補足】壊れたツール呼び出し（完成した名前付き呼び出しが無いのに tool_calls で終了、
    // 安全な整数範囲を超える index など）は InvalidStreamError（MALFORMED_TOOL_CALL）で拒否し、
    // パイプラインに再試行させることを確認する。
    it.each([
      [
        'rejects a tool-call finish without a completed named call',
        [{ index: 0, function: {} }],
        'tool_calls',
      ],
      [
        'rejects an invalid tool-call index on a stop finish',
        [toolCall(Number.MAX_SAFE_INTEGER + 1, 'call_invalid', 'read_file')],
        'stop',
      ],
      [
        'rejects valid tool calls accompanied by an invalid index',
        [
          toolCall(0, 'call_read', 'read_file'),
          toolCall(Number.MAX_SAFE_INTEGER + 1, 'call_invalid', 'write_file'),
        ],
        'tool_calls',
      ],
    ])('%s', (_title, tool_calls, finishReason) => {
      const stream = withStreamParser();
      send(stream, { tool_calls });

      expectThrowType(
        () => finishStream(stream, finishReason),
        'MALFORMED_TOOL_CALL',
      );
    });

    it('rejects a tool call that never provides a function name', () => {
      const stream = withStreamParser();
      const partial = send(stream, {
        content: 'discard me',
        tool_calls: [
          {
            index: 0,
            id: 'call_without_name',
            function: { arguments: '{"path":"a.ts"}' },
          },
        ],
      });

      expect(partsOf(partial)).toEqual([]);
      expectThrowType(
        () => finishStream(stream, 'stop'),
        'MALFORMED_TOOL_CALL',
      );
    });

    // 【補足】閉じタグの除去による回復は「完全で正常なツール呼び出しで終わった」ときだけ許される。
    // 関数名が空白だけなど不完全なら回復せず漏れとして扱う。
    it('rejects a protocol-tag recovery with a whitespace-only function name', () => {
      const stream = afterReasoning();
      send(stream, {
        content: '</think>',
        tool_calls: [toolCall(0, 'call_blank', '   ')],
      });

      expectUnsanitizedLeak(stream);
    });

    it('rejects the recorded cross-channel thinking-tag leak', () => {
      const stream = withStreamParser();
      const reasoning = emitReasoning(stream, 'Let me check<think>');

      expect(partsOf(reasoning)).toEqual([]);
      expectLeakOn(stream, { content: 'the result\n</think>\n' });
    });

    // 【補足】本文だけで思考を漏らすパターン（入れ子の開きタグ、閉じられない <thinking>、空白だけの
    // ブロック、長い疑わしい接頭辞）は、終了まで出力を保留したうえで PROTOCOL_TAG_LEAK として拒否する。
    it.each([
      [
        'rejects the recorded content-only nested thinking-tag leak',
        ['<think>\n\n', '</think><thi', 'nk>9<think>-3'],
        'tool_calls',
      ],
      [
        // Sanitized production capture: a hybrid-thinking model skipped the
        // reasoning channel and streamed its thinking as literal <thinking>
        // content (no reasoning_content, no tool calls), never closing the tag.
        // 本番環境で採取したもの（機微情報は除去済み）: ハイブリッド思考モデルが reasoning チャネルを
        // 使わず、思考をリテラルの <thinking> として本文に流した（reasoning_content もツール呼び出しも
        // 無く）うえ、タグを閉じなかった。
        'rejects the recorded production unclosed <thinking> content leak (issue #6666)',
        [
          '<thi',
          'nking>\nThe user wants to query the compute resources for ' +
            'project space 10088. Let me check the available APIs.',
        ],
        'stop',
      ],
      [
        'rejects an unclosed whitespace-only block at stream finish',
        [`<thinking>${' '.repeat(128)}`],
        'stop',
      ],
      [
        'fails closed for a long suspicious prefix at stream finish',
        ['<think></think><think>9<think>' + 'x'.repeat(257)],
        'stop',
      ],
    ])('%s', (_title, chunks, finishReason) => {
      const stream = contentOnlyStream();

      expectHeld(...chunks.map((content) => send(stream, { content })));
      expectThrowType(
        () => finishStream(stream, finishReason),
        'PROTOCOL_TAG_LEAK',
      );
    });

    it('holds a long confirmed opening tag until its closing tag arrives', () => {
      const stream = contentOnlyStream();
      const text = `<thinking>${'x'.repeat(200)}</thinking>`;

      const opening = send(stream, {
        content: `<thinking>${'x'.repeat(200)}`,
      });
      const closing = send(stream, { content: '</thinking>' }, 'stop');

      expect(partsOf(opening)).toEqual([]);
      expect(partsOf(closing)).toEqual([{ text }]);
    });

    it.each([
      [
        // Control for the #6666 leak: without contentOnlyThinkingTagLeaks the
        // stream passes through verbatim; the defense is provider-gated, so
        // endpoints whose provider does not opt in remain exposed.
        // #6666 の漏れに対する対照実験: contentOnlyThinkingTagLeaks が無いとストリームはそのまま
        // 素通りする。防御はプロバイダー単位で有効化される（provider-gated）ので、有効化していない
        // プロバイダーのエンドポイントは無防備なままになる。
        'leaks the production <thinking> shape without provider provenance',
        withStreamParser,
        '<thinking>\nThe user wants to query the compute resources.',
        'stop',
      ],
      [
        'preserves a leak-shaped literal without provider provenance',
        withStreamParser,
        '<think>\n\n</think><think>9<think>-3',
        'stop',
      ],
      [
        'releases a long unconfirmed prefix before the stream finishes',
        contentOnlyStream,
        `<think${' '.repeat(257)}`,
        null,
      ],
    ])('%s', (_title, makeStream, text, finishReason) => {
      const response = send(makeStream(), { content: text }, finishReason);

      expect(partsOf(response)).toEqual([{ text }]);
    });

    // 【補足】正しく閉じられたブロックや、釣り合いの取れた入れ子のリテラルは「説明用の文字列」と
    // みなし、思考（thought）に変換せず本文として元どおり出力する（この it.each と次の it.each）。
    it.each([
      ['split literal block', ['<thi', 'nk>literal</think>']],
      ['empty block with a separate finish chunk', ['<think>\n\n</think>', '']],
      [
        'two split valid blocks',
        ['<think>\n\n', '</think><thi', 'nk>literal</think>'],
      ],
      ['long empty block', [`<thinking>${' '.repeat(128)}</thinking>`, '']],
    ])('preserves content-only %s', (_name, chunks) => {
      const parts = sendAll(contentOnlyStream(), chunks);

      expect(parts.map((part) => part.text).join('')).toBe(chunks.join(''));
      expect(parts.every((part) => part.thought !== true)).toBe(true);
    });

    it.each([
      [
        'at the start of the stream',
        ['<think></think><think>outer <think>literal', '</think></think>'],
      ],
      [
        'after visible content',
        [
          'Explanation: ',
          '<think></think><think>outer <think>literal</think></think>',
        ],
      ],
    ])('preserves balanced nested literals %s', (_name, chunks) => {
      const parts = sendAll(contentOnlyStream(), chunks);

      expect(parts.map((part) => part.text).join('')).toBe(chunks.join(''));
    });

    it('rejects an unclosed outer block containing a balanced nested block', () => {
      expectLeakOn(
        contentOnlyStream(),
        { content: '<thinking><thinking>inner</thinking>outer text' },
        'stop',
      );
    });

    it.each([
      '<thinking></thinking><thinking>9<thinking>-3',
      '<think ></think ><think >9<think >-3',
    ])('rejects provider-tag grammar variant %s', (content) => {
      expectLeakOn(contentOnlyStream(), { content }, 'stop');
    });

    it('rejects closing-tag recovery after a tag leaked in reasoning', () => {
      const stream = afterReasoning('Let me check<think>');
      emitToolCall(stream, '</think>');

      expectUnsanitizedLeak(stream);
    });

    // 【補足】reasoning_content を正しく使ったモデルが、本文に閉じタグ 1 つだけを漏らしてから
    // 完全なツール呼び出しで終わった場合は、タグを除去してツール呼び出しを回復する（sanitized）。
    // 以降のいくつかのテストは、この回復が許される条件・許されない条件の境界を確認している。
    it.each([
      ['think', '\n</think>\n\n'],
      ['thinking', ' </thinking> '],
    ] as const)(
      'sanitizes a standalone closing %s tag with complete tool calls',
      (tagName, tag) => {
        const stream = withStreamParser();
        const reasoning = emitReasoning(stream);
        const leakedTag = emitToolCall(stream, tag);
        const finish = finishStream(stream);

        expect(partsOf(reasoning)).toEqual([thoughtPart('Let me check.')]);
        expect(partsOf(leakedTag)).toEqual([]);
        expect(partsOf(finish)).toEqual([readCallPart]);
        expectSanitized(stream, tagName, 1);
      },
    );

    it('sanitizes a standalone closing thinking tag split across chunks', () => {
      expectRecovered(['\n</thi'], 'nk>\n');
    });

    it.each([
      [
        'sanitizes a standalone closing thinking tag with multiple tool calls',
        1,
      ],
      ['recovers complete same-index tool calls with distinct IDs', 0],
    ])('%s', (_title, secondIndex) => {
      const stream = afterReasoning();
      send(stream, {
        content: '</think>',
        tool_calls: [
          toolCall(0, 'call_read', 'read_file'),
          toolCall(secondIndex, 'call_list', 'list_directory'),
        ],
      });
      const finish = finishStream(stream);

      expect(partsOf(finish)).toEqual([
        readCallPart,
        { functionCall: { id: 'call_list', name: 'list_directory', args: {} } },
      ]);
      expectSanitized(stream, 'think', 2);
    });

    // 【補足】同じ index で名前の無い引数が先に届き、後から別の id が名前付きで同じスロットを
    // 上書き（relabel）する場合は、呼び出しの同一性が矛盾しているので回復を拒否する。
    it.each([
      ['complete', '{"path":"old.txt"}', ''],
      ['incomplete', '{"path":"old.txt"', '}'],
    ] as const)(
      'rejects a protocol-tag recovery when a new id relabels %s nameless arguments',
      (_state, oldArguments, newArguments) => {
        const stream = afterReasoning();
        send(stream, {
          content: '</think>',
          tool_calls: [
            { index: 0, id: 'call_old', function: { arguments: oldArguments } },
          ],
        });
        send(stream, {
          tool_calls: [toolCall(0, 'call_new', 'read_file', newArguments)],
        });

        expectUnsanitizedLeak(stream);
      },
    );

    it('buffers leading whitespace before a split standalone closing tag', () => {
      expectRecovered(['\n'], '</think>');
    });

    it.each([
      [
        'buffers long whitespace without treating it as a protocol tag',
        ' '.repeat(129),
      ],
      ['emits trailing whitespace when the stream finishes', ' \n'],
    ])('%s', (_title, whitespace) => {
      const stream = afterReasoning();
      const pending = send(stream, { content: whitespace });
      const finish = finishStream(stream, 'stop');

      expect(partsOf(pending)).toEqual([]);
      expect(partsOf(finish)).toEqual([{ text: whitespace }]);
      expect(stream.pendingThinkingTagCandidate).toBeUndefined();
    });

    // 【補足】累積型デルタ（毎回それまでの全文を送るプロバイダー）で、保留中の閉じタグが
    // そのまま再送されても二重に数えない。タグ名の大文字小文字も区別しない（</THINK> → 'think'）。
    it('ignores an exact cumulative replay of a deferred closing tag', () => {
      const stream = afterReasoning();
      send(stream, { content: '</THINK>' });
      const finish = send(
        stream,
        {
          content: '</THINK>',
          tool_calls: [toolCall(0, 'call_read', 'read_file')],
        },
        'tool_calls',
      );

      expect(partsOf(finish)).toEqual([readCallPart]);
      expectSanitized(stream, 'think', 1);
    });

    it('ignores cumulative replays of an incomplete closing tag', () => {
      expectRecovered(['</thi', '</thi'], '</think>');
    });

    // 【補足】'</thi' のようにタグに見える接頭辞は一旦保留するが、続きが 'ng ...' でタグでないと
    // 分かった時点でまとめて本文として放出する（保留しすぎて文字が消えない）。
    it('releases a split tag-like prefix when it becomes ordinary text', () => {
      const stream = afterReasoning('Explain the syntax.');
      const prefix = send(stream, { content: '</thi' });
      const suffix = send(stream, { content: 'ng is not a tag.' });

      expect(partsOf(prefix)).toEqual([]);
      expect(partsOf(suffix)).toEqual([{ text: '</thing is not a tag.' }]);
      expect(stream.protocolTagSanitized).toBeUndefined();
    });

    // 【補足】閉じタグ候補の後に空白チャンクが大量に続いても、候補テキストに積み増さない
    // （メモリの無制限な増加を防ぐ）。
    it('does not accumulate whitespace after a complete closing tag candidate', () => {
      const stream = afterReasoning();
      emitToolCall(stream, '</think>');

      for (let i = 0; i < 1_000; i++) {
        send(stream, { content: ' ' });
      }

      expect(stream.pendingThinkingTagCandidate).toEqual({
        text: '</think>',
        closingTagName: 'think',
      });
      finishStream(stream);
      expectSanitized(stream, 'think', 1);
    });

    // 【補足】以下の拒否ケース: ツール呼び出しが無い、tool_calls 以外で終わった、閉じタグの後に
    // 本文が続いた、ツール引数が JSON オブジェクトとして不正、いずれも回復せず PROTOCOL_TAG_LEAK とする。
    it('rejects a standalone closing thinking tag without a complete tool call', () => {
      const stream = afterReasoning();
      const leakedTag = send(stream, { content: '</think>' });

      expect(partsOf(leakedTag)).toEqual([]);
      expectUnsanitizedLeak(stream, () => finishStream(stream, 'stop'));
    });

    it.each(['stop', 'length', 'content_filter', 'unknown'])(
      'rejects recovery when the stream finishes with %s',
      (finishReason) => {
        const stream = afterReasoning();
        emitToolCall(stream, '</think>');

        expectUnsanitizedLeak(stream, () => finishStream(stream, finishReason));
      },
    );

    it('rejects visible content after a deferred closing thinking tag', () => {
      const stream = afterReasoning();
      send(stream, { content: '</think>' });

      expectUnsanitizedLeak(stream, () =>
        send(stream, { content: 'unexpected' }),
      );
    });

    it.each(['{"path":', '{bad}', 'null', '[]', '42', '   '])(
      'rejects a standalone closing thinking tag with unsafe tool arguments %s',
      (toolArguments) => {
        const stream = afterReasoning();
        emitToolCall(stream, '</think>', toolArguments);

        expectUnsanitizedLeak(stream);
      },
    );

    it('rejects a closing tag split after a visible line break', () => {
      const stream = afterReasoning('Let me check<think>');
      send(stream, { content: 'the result\n' });
      send(stream, { content: '\n'.repeat(256) });

      expectLeakOn(stream, { content: '</think>\n' });
    });

    // 【補足】既に本文が出力された後の文中のタグ（'Use </think> to close the tag.'）は説明文として
    // そのまま残す。reasoning 側・本文側の両方にタグへの言及があっても、正常終了ならそのまま放出する。
    it('preserves a split literal closing tag after ordinary reasoning', () => {
      const stream = withStreamParser();
      const reasoning = emitReasoning(stream, 'Explain the syntax.');
      const prefix = send(stream, { content: 'Use ' });
      const closingTag = send(stream, {
        content: '</think> to close the tag.',
      });

      expect(partsOf(reasoning)).toEqual([thoughtPart('Explain the syntax.')]);
      expect(partsOf(prefix)).toEqual([{ text: 'Use ' }]);
      expect(partsOf(closingTag)).toEqual([
        { text: '</think> to close the tag.' },
      ]);
    });

    it('releases inline thinking-tag references in both channels', () => {
      const stream = withStreamParser();
      const reasoning = emitReasoning(
        stream,
        'The format may contain <think> tags.',
      );
      const content = send(stream, {
        content: 'Use </think> to close the tag.',
      });
      const finish = finishStream(stream, 'stop');

      expectHeld(reasoning, content);
      expect(partsOf(finish)).toEqual([
        thoughtPart('The format may contain <think> tags.'),
        { text: 'Use </think> to close the tag.' },
      ]);
    });
  });

  // 【補足】リクエスト変換（Gemini の Content[] → OpenAI の messages[]）のテスト群。ツール名の正規化、
  // 画像の再添付領域、ツール結果の文字列化、ツール結果内メディアの埋め込み／分割（splitToolMedia）、
  // 並列ツール呼び出しでの tool メッセージの連続性などを検証する。
  describe('convertLlmRequestToOpenAI', () => {
    /** Converts one `call_1` exchange and checks the tool message leads with the output text. （`call_1` のやり取りを 1 つ変換し、tool メッセージが出力テキストで始まることを確認する） */
    const expectToolMessageParts = (
      name: string,
      output: string,
      media: Part,
    ) => {
      const messages = toMessages(
        ...exchange('call_1', name, { output }, [media]),
      );
      const contentArray = toolPartsOf(messages);
      expect(contentArray).toHaveLength(2);
      expect(contentArray[0].type).toBe('text');
      expect(contentArray[0].text).toBe(output);
      return { messages, media: contentArray[1] };
    };

    // 【補足】古い形式の MCP ツール名（'.' を含む）が履歴に残っていても、OpenAI の関数名規則
    // （英字始まり・英数字と _ - のみ）に合う名前へ正規化してから送ることを確認する。
    it('normalizes legacy dotted MCP names before sending history', () => {
      const messages = toMessages(
        ...exchange(
          'call_legacy_mcp',
          'mcp__zybio__literature.search_pubmed',
          { output: 'ok' },
          undefined,
          { query: 'IVD' },
        ),
      );
      const name =
        messages.find(hasOpenAIToolCalls)?.tool_calls[0]?.function.name;

      expect(name).toMatch(/^[A-Za-z][A-Za-z0-9_-]*$/);
      expect(name).not.toContain('.');
    });

    // DashScope places its cache breakpoint `trailingReattachPartCount`
    // blocks before the end of the last message (#11627), so every part of
    // the reattach region, labels included, must stay exactly one block.
    // DashScope はキャッシュのブレークポイントを、最後のメッセージの末尾から
    // `trailingReattachPartCount` ブロック手前に置く（#11627）。そのため再添付領域の各パートは
    // ラベルも含めて、ワイヤ上でちょうど 1 ブロックずつのままでなければならない。
    // 【補足】画像の再添付（reattach）: 過去の画像本体を参照に置き換えて履歴を軽くし、必要な画像だけを
    // 最後のユーザーメッセージ末尾に付け直す仕組み（../../services/image-payload-references.ts）。
    // パートを結合・分割すると数がずれ、キャッシュ位置がずれてキャッシュヒットしなくなる。
    it('emits one wire block per reattach region part', () => {
      const store = new InMemoryImagePayloadStore();
      const history: Content[] = ['a', 'b'].map((data) =>
        content('user', inline('image/png', data)),
      );
      const replaced = replaceImagePayloadsInPlace(history, store);
      const contents: Content[] = [
        content(
          'user',
          { text: 'what changed?' },
          inline('image/png', 'new-shot'),
          ...buildReattachParts(replaced, 2),
        ),
      ];

      const messages = toMessages(...contents);
      const blocks = messages.at(-1)?.content as Array<{ type: string }>;
      const regionCount = trailingReattachPartCount(contents);

      expect(regionCount).toBe(5);
      expect(blocks.map((block) => block.type)).toEqual([
        'text',
        'image_url',
        'text',
        'text',
        'image_url',
        'text',
        'image_url',
      ]);
      expect(blocks.length - regionCount).toBe(2);
    });

    // 【補足】起動時の <system-reminder> のように複数テキストパートからなるユーザー内容は、
    // 1 つの文字列に結合せず順序どおりの text パート配列として送る。
    it('preserves ordered multi-part startup reminder user content', () => {
      const messages = toSplitMessages(
        content(
          'user',
          { text: '<system-reminder>\ndeferred tools' },
          { text: '<system-reminder>\nstartup context' },
        ),
      );

      expect(messages).toEqual([
        {
          role: 'user',
          content: [
            { type: 'text', text: '<system-reminder>\ndeferred tools' },
            { type: 'text', text: '<system-reminder>\nstartup context' },
          ],
        },
      ]);
    });

    // 【補足】ツール結果（functionResponse.response）からテキストを取り出す規則: output があれば
    // その生文字列、error があればそれを優先、それ以外のオブジェクトは JSON 文字列化する。
    // `it.each<[...]>` のジェネリクス指定は、テーブルの各行の型（タプル型）を明示するためのもの。
    it.each<[string, Record<string, unknown>, string, Partial<RequestContext>]>(
      [
        [
          'should extract raw output from function response objects',
          { output: 'Raw output text' },
          'Raw output text',
          { splitToolMedia: true },
        ],
        [
          'should prioritize error field when present',
          { error: 'Command failed' },
          'Command failed',
          {},
        ],
        [
          'should stringify non-string responses',
          { data: { value: 42 } },
          '{"data":{"value":42}}',
          {},
        ],
      ],
    )('%s', (_title, response, text, overrides) => {
      const parts = toolPartsOf(
        toMessagesWith(overrides, ...exchange('call_1', 'shell', response)),
      );

      expect(parts[0].type).toBe('text');
      expect(parts[0].text).toBe(text);
    });

    /** Media stays embedded next to the output text when splitToolMedia is off. （splitToolMedia が無効のときは、メディアは出力テキストの隣に埋め込まれたままになる） */
    const expectEmbeddedMedia = (
      name: string,
      output: string,
      media: Part,
      expected: Record<string, string>,
    ) => {
      const result = expectToolMessageParts(name, output, media);
      for (const [path, value] of Object.entries(expected)) {
        expect(result.media).toHaveProperty(path, value);
      }
      return result;
    };

    // These also check the tool call id and that no separate user message is
    // created.
    // これらはツール呼び出し ID と、別のユーザーメッセージが作られないことも確認する。
    // 【補足】Gemini の inlineData（base64）/ fileData（URL）を、MIME タイプに応じて OpenAI の
    // image_url / file / input_audio / video_url パートへ変換する対応表を網羅している。
    it.each<[string, string, string, Part, Record<string, string>]>([
      [
        'should convert function responses with inlineData to tool message with embedded image_url',
        'Read',
        'Image content',
        inline('image/png', 'base64encodedimagedata'),
        {
          type: 'image_url',
          'image_url.url': 'data:image/png;base64,base64encodedimagedata',
        },
      ],
      [
        'should convert function responses with fileData to tool message with embedded image_url',
        'Read',
        'File content',
        fileRef('image/jpeg', 'base64imagedata'),
        { type: 'image_url', 'image_url.url': 'base64imagedata' },
      ],
      [
        'should convert PDF inlineData to tool message with embedded input_file',
        'Read',
        'PDF content',
        inline('application/pdf', 'base64pdfdata', 'document.pdf'),
        {
          type: 'file',
          'file.filename': 'document.pdf',
          'file.file_data': 'data:application/pdf;base64,base64pdfdata',
        },
      ],
      [
        'should convert audio parts to tool message with embedded input_audio',
        'Record',
        'Audio recorded',
        inline('audio/wav', 'audiobase64data'),
        {
          type: 'input_audio',
          'input_audio.data': 'data:audio/wav;base64,audiobase64data',
          'input_audio.format': 'wav',
        },
      ],
      [
        'should convert video inlineData to tool message with embedded video_url',
        'Read',
        'Video content',
        inline('video/mp4', 'videobase64data', 'recording.mp4'),
        {
          type: 'video_url',
          'video_url.url': 'data:video/mp4;base64,videobase64data',
        },
      ],
      [
        'should convert image fileData URL to tool message with embedded image_url',
        'Read',
        'Image content',
        fileRef(
          'image/jpeg',
          'https://upload.wikimedia.org/wikipedia/commons/a/a7/Camponotus_flavomarginatus_ant.jpg',
          'ant.jpg',
        ),
        {
          type: 'image_url',
          'image_url.url':
            'https://upload.wikimedia.org/wikipedia/commons/a/a7/Camponotus_flavomarginatus_ant.jpg',
        },
      ],
      [
        'should convert PDF fileData URL to tool message with embedded file',
        'Read',
        'PDF content',
        fileRef(
          'application/pdf',
          'https://assets.anthropic.com/m/1cd9d098ac3e6467/original/Claude-3-Model-Card-October-Addendum.pdf',
          'document.pdf',
        ),
        {
          type: 'file',
          'file.filename': 'document.pdf',
          'file.file_data':
            'https://assets.anthropic.com/m/1cd9d098ac3e6467/original/Claude-3-Model-Card-October-Addendum.pdf',
        },
      ],
      [
        'should convert video fileData URL to tool message with embedded video_url',
        'Read',
        'Video content',
        fileRef(
          'video/mp4',
          'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          'recording.mp4',
        ),
        {
          type: 'video_url',
          'video_url.url': 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        },
      ],
    ])('%s', (_title, name, output, media, expected) => {
      const { messages } = expectEmbeddedMedia(name, output, media, expected);

      expect(findRole(messages, 'tool')).toMatchObject(toolReply('call_1'));
      expect(findRole(messages, 'user')).toBeUndefined();
    });

    /** Parallel `shot_a` / `shot_b` calls, and each one's result with a PNG. （並列の `shot_a` / `shot_b` 呼び出しと、それぞれの PNG 付きの結果） */
    const shotCalls = () =>
      content(
        'model',
        fnCall('shot_a', {}, 'call_a'),
        fnCall('shot_b', {}, 'call_b'),
      );
    const shotA = () =>
      fnResult('shot_a', { output: 'A' }, 'call_a', [
        inline('image/png', 'aaa'),
      ]);
    const shotB = () =>
      fnResult('shot_b', { output: 'B' }, 'call_b', [
        inline('image/png', 'bbb'),
      ]);

    /** Converts one split `call_1` Read result; returns the tool and user messages. （分割モードで `call_1` の Read 結果を 1 つ変換し、tool メッセージと user メッセージを返す） */
    const splitRead = (output: string, parts: Part[]) => {
      const messages = toSplitMessages(
        ...exchange('call_1', 'Read', { output }, parts),
      );
      return {
        toolMessage: findRole(messages, 'tool'),
        userMessage: findRole(messages, 'user'),
      };
    };

    it('should split tool-result media into a follow-up user message when splitToolMedia is enabled (issue #3616)', () => {
      // Same shape as the embedded-image case but with the strict
      // OpenAI-compat opt-in: the tool message stays spec-compliant (string /
      // text-part content only) and the image moves to a follow-up user message.
      // 埋め込み画像のケースと同じ形だが、厳格な OpenAI 互換のオプトインを有効にしている:
      // tool メッセージは仕様準拠のまま（文字列か text パートのみ）で、画像は後続の user メッセージへ移る。
      // 【補足】本家 OpenAI API は tool メッセージに画像パートを許さないため、このモードが必要になる。
      const { toolMessage, userMessage } = splitRead('Image content', [
        inline('image/png', 'base64encodedimagedata'),
      ]);

      expect(toolMessage).toBeDefined();
      expect(typeof toolMessage?.content === 'string').toBe(true);
      expect(toolMessage?.content).toContain('Image content');
      expect(userMessage).toBeDefined();
      const userContent = wireParts(userMessage);
      expect(Array.isArray(userContent)).toBe(true);
      expect(imageUrlOf(userContent)).toBe(
        'data:image/png;base64,base64encodedimagedata',
      );
    });

    it('moves an omni degradation disclosure together with its media part when splitting tool media', () => {
      // The omni pipeline emits a disclosure text Part IMMEDIATELY before each
      // lossy derivative's media Part. When splitToolMedia relocates the media,
      // the disclosure must move WITH it: stranded in the text-only tool
      // message, the model could not attribute it. Ordinary text stays behind.
      // omni パイプラインは、劣化（非可逆変換）させた派生メディアの各パートの「直前」に開示用の
      // テキストパート（【媒体降质】= メディア品質低下の通知）を出す。splitToolMedia がメディアを移動する
      // ときは、その開示もメディアと一緒に移動しなければならない: テキストだけの tool メッセージに
      // 取り残されると、モデルはそれがどのメディアの話か結び付けられない。通常のテキストは元の場所に残る。
      const { toolMessage, userMessage } = splitRead('Image content', [
        { text: 'ordinary tool text' },
        { text: '【媒体降质】photo.png：downsampled to 1568px' },
        inline('image/png', 'base64encodedimagedata'),
      ]);

      expect(toolMessage?.content).toBe('Image content\nordinary tool text');
      const userContent = wireParts(userMessage);
      expect(typesOf(userContent)).toEqual(['text', 'text', 'image_url']);
      expect(userContent[0].text).toBe(
        '(attached media from previous tool call)',
      );
      expect(userContent[1].text).toBe(
        '【媒体降质】photo.png：downsampled to 1568px',
      );
      expect(userContent[2].image_url?.url).toBe(
        'data:image/png;base64,base64encodedimagedata',
      );
    });

    it('moves a bare keyframe timestamp marker together with its frame', () => {
      // Per-frame markers (`<MM:SS>`) carry no 【媒体降质】 prefix (the notice
      // rode once on the first frame's header) but must still migrate WITH
      // their image so each frame keeps its label.
      // フレームごとのマーカー（`<MM:SS>`）には【媒体降质】の接頭辞が付かない（通知は最初のフレームの
      // 見出しに 1 度だけ付く）が、各フレームがラベルを保つよう、やはり画像と一緒に移動しなければならない。
      const { toolMessage, userMessage } = splitRead('frames', [
        { text: '<00:34>' },
        inline('image/jpeg', 'framebytes'),
      ]);

      expect(toolMessage?.content).toBe('frames');
      const userContent = wireParts(userMessage);
      expect(typesOf(userContent)).toEqual(['text', 'text', 'image_url']);
      expect(userContent[1].text).toBe('<00:34>');
    });

    it('gives a disclosure only to the media part directly following it', () => {
      // Two media parts after one disclosure: only the adjacent one owns it;
      // the second must not pull the disclosure past the first
      // (prev-tracking, not "last disclosure seen").
      // 1 つの開示の後にメディアパートが 2 つある場合: 開示を持つのは隣接する 1 つ目だけで、2 つ目が
      // 1 つ目を飛び越えて開示を引き寄せてはならない（「最後に見た開示」ではなく直前パートの追跡で判定）。
      const userContent = wireParts(
        splitRead('two images', [
          { text: '【媒体降质】a.png：lossy' },
          inline('image/png', 'first'),
          inline('image/png', 'second'),
        ]).userMessage,
      );

      expect(typesOf(userContent)).toEqual([
        'text',
        'text',
        'image_url',
        'image_url',
      ]);
      expect(userContent[1].text).toBe('【媒体降质】a.png：lossy');
      expect(userContent[2].image_url?.url).toBe('data:image/png;base64,first');
    });

    it('should keep all tool messages contiguous and merge split media into a single follow-up user message for parallel tool calls (issue #3616)', () => {
      // Two parallel tool calls answered in one user content: the first returns
      // an image, the second text only. Chat Completions requires every `tool`
      // message to be contiguous before any non-tool message, so the
      // synthesised media user message MUST follow BOTH tool messages.
      // 1 つのユーザー内容で応答された 2 つの並列ツール呼び出し: 1 つ目は画像を、2 つ目はテキストだけを
      // 返す。Chat Completions はすべての `tool` メッセージが tool 以外のメッセージより前に連続して
      // 並ぶことを要求するので、合成したメディア用 user メッセージは「両方の」tool メッセージの後に置かなければならない。
      const messages = toSplitMessages(
        content(
          'model',
          fnCall('browser_take_screenshot', {}, 'call_screenshot'),
          fnCall('browser_console_messages', {}, 'call_console'),
        ),
        content(
          'user',
          fnResult(
            'browser_take_screenshot',
            { output: 'Captured screenshot' },
            'call_screenshot',
            [inline('image/png', 'shotbase64')],
          ),
          fnResponse(
            'browser_console_messages',
            { output: 'no console messages' },
            'call_console',
          ),
        ),
      );

      const assistantIdx = messages.findIndex((m) => m.role === 'assistant');
      expect(assistantIdx).toBeGreaterThanOrEqual(0);
      expect(messages[assistantIdx + 1]?.role).toBe('tool');
      expect(messages[assistantIdx + 2]?.role).toBe('tool');
      expect(messages[assistantIdx + 3]?.role).toBe('user');

      // Tool content must be a string or text-typed parts only: OpenAI allows
      // no image_url / input_audio / video_url / file parts on tool messages.
      // tool の content は文字列か text 型パートのみでなければならない: OpenAI は tool メッセージに
      // image_url / input_audio / video_url / file パートを許可しない。
      for (const offset of [1, 2]) {
        const toolContent = messages[assistantIdx + offset].content;
        expect(
          typeof toolContent === 'string' ||
            (Array.isArray(toolContent) &&
              toolContent.every((p) => p.type === 'text')),
        ).toBe(true);
      }

      const userMessages = byRole(messages, 'user');
      expect(userMessages).toHaveLength(1);
      const imageParts = wireParts(userMessages[0]).filter(
        (p) => p.type === 'image_url',
      );
      expect(imageParts).toHaveLength(1);
      expect(imageParts[0].image_url?.url).toBe(
        'data:image/png;base64,shotbase64',
      );
    });

    it('should merge media from multiple media-bearing parallel tool responses into one follow-up user message (issue #3616)', () => {
      // Two separate user messages would still break the contiguity rule:
      // the first would split the tool messages apart.
      // user メッセージを 2 つに分けても連続性の規則に反する: 1 つ目が tool メッセージ同士を引き離してしまう。
      const messages = toSplitMessages(
        shotCalls(),
        content('user', shotA(), shotB()),
      );

      const userMessages = byRole(messages, 'user');
      expect(byRole(messages, 'tool')).toHaveLength(2);
      expect(userMessages).toHaveLength(1);
      expect(
        wireParts(userMessages[0])
          .filter((p) => p.type === 'image_url')
          .map((p) => p.image_url?.url),
      ).toEqual(['data:image/png;base64,aaa', 'data:image/png;base64,bbb']);
    });

    it('should not synthesise a follow-up user message when splitToolMedia is enabled but the response has no media (issue #3616)', () => {
      // Regression guard: a future refactor that always emits the follow-up
      // user message would otherwise regress silently.
      // 回帰防止: 将来のリファクタリングで後続 user メッセージを常に出すようになっても、
      // このテストが無ければ気づかれずに退行してしまう。
      const messages = toSplitMessages(
        ...exchange('c', 'echo', { output: 'plain text result' }),
      );

      expect(byRole(messages, 'tool')).toHaveLength(1);
      expect(byRole(messages, 'user')).toHaveLength(0);
    });

    it('should fall back to a placeholder string when the tool response is media-only (issue #3616)', () => {
      // A null response makes extractFunctionResponseContent return "" (the
      // empty-text branch); with media-only parts the tool message must get the
      // placeholder string rather than an invalid empty array.
      // response が null だと extractFunctionResponseContent は ""（空テキストの分岐）を返す。メディアだけの
      // パートの場合、tool メッセージには不正な空配列ではなくプレースホルダー文字列を入れなければならない。
      const messages = toSplitMessages(
        ...exchange('c', 'shot', null as unknown as Record<string, unknown>, [
          inline('image/png', 'xxx'),
        ]),
      );

      const toolMessage = findRole(messages, 'tool');
      expect(toolMessage).toBeDefined();
      expect(toolMessage?.content).toBe(
        '[media attached in following user message]',
      );
      expect(imageUrlOf(wireParts(findRole(messages, 'user')))).toBe(
        'data:image/png;base64,xxx',
      );
    });

    it('should preserve embedded-media behavior when splitToolMedia is explicitly false (opt-out) on parallel tool calls (issue #3616, #4876)', () => {
      // Since #4876 the default is true (spec-compliant); this covers the
      // opt-out: media stays embedded and no follow-up user message appears.
      // #4876 以降は既定値が true（仕様準拠）なので、ここではオプトアウトを確認する: メディアは
      // 埋め込まれたままで、後続の user メッセージは現れない。
      const messages = toMessagesWith(
        { splitToolMedia: false },
        content('model', fnCall('s1', {}, 'c1'), fnCall('s2', {}, 'c2')),
        content(
          'user',
          fnResult('s1', { output: 'r1' }, 'c1', [inline('image/png', 'aaa')]),
          fnResponse('s2', { output: 'r2' }, 'c2'),
        ),
      );

      const toolMessages = byRole(messages, 'tool');
      expect(toolMessages).toHaveLength(2);
      expect(byRole(messages, 'user')).toHaveLength(0);
      expect(imageUrlOf(wireParts(toolMessages[0]))).toBe(
        'data:image/png;base64,aaa',
      );
    });

    // 【補足】tool の content を文字列にする設定（toolResultContentFormat: 'string'）でも、メディアを
    // 分割しない場合は文字列化するとメディアが失われるので、パート配列のまま送る。
    it('should keep embedded media as content parts when string tool content is requested but splitToolMedia is false', () => {
      const messages = toMessagesWith(
        { splitToolMedia: false, toolResultContentFormat: 'string' },
        ...exchange('c1', 'shot', { output: 'screenshot' }, [
          inline('image/png', 'aaa'),
        ]),
      );

      const toolMessage = findRole(messages, 'tool');
      expect(Array.isArray(toolMessage?.content)).toBe(true);
      const toolContent = wireParts(toolMessage);
      expect(partOf(toolContent, 'text')?.text).toBe('screenshot');
      expect(imageUrlOf(toolContent)).toBe('data:image/png;base64,aaa');
    });

    // 【補足】oss:// は DashScope（Alibaba Cloud）の一時アップロード先 URL。omni モデル向けに
    // 事前アップロードしたメディアは、base64 にせず URL のまま渡す（下の音声も同様）。
    it('should pass oss:// video fileData in a user message through to video_url unchanged (omni upload delivery)', () => {
      const url =
        'oss://dashscope-instant/uploads/model/abc/12345678-video.mp4';
      const messages = toMessages(
        content(
          'user',
          { text: 'Describe this video' },
          fileRef('video/mp4', url, 'video.mp4'),
        ),
      );

      const userMessage = findRole(messages, 'user');
      expect(userMessage).toBeDefined();
      expect(partOf(wireParts(userMessage), 'video_url')?.video_url?.url).toBe(
        url,
      );
    });

    it('should convert oss:// audio fileData to input_audio with the bare URL (omni upload delivery)', () => {
      const url = 'oss://dashscope-instant/uploads/model/abc/12345678-tone.mp3';
      const messages = toMessages(
        content(
          'user',
          { text: 'What is this sound?' },
          fileRef('audio/mpeg', url, 'tone.mp3'),
        ),
      );

      const audioPart = partOf(
        wireParts(findRole(messages, 'user')),
        'input_audio',
      );
      // Bare oss URL — no data: prefix (unlike the inline branch).
      // 素の oss URL — inline の分岐と違い data: 接頭辞は付かない。
      expect(audioPart?.input_audio?.data).toBe(url);
      expect(audioPart?.input_audio?.format).toBe('mp3');
    });

    const audioFormats = [
      ['audio/flac', 'flac'],
      ['audio/ogg', 'ogg'],
      ['audio/mp4', 'm4a'],
    ] as const;
    const userParts = (part: Part) =>
      wireParts(findRole(toMessages(content('user', part)), 'user'));

    // 【補足】flac/ogg/m4a も対応形式として input_audio に変換し、「未対応」テキストに
    // 置き換えない（textify しない）ことを確認する。
    it('should convert flac/ogg/m4a audio fileData instead of textifying', () => {
      for (const [mime, format] of audioFormats) {
        const contentArray = userParts(
          fileRef(mime, 'oss://bucket/key', 'clip'),
        );
        const audioPart = partOf(contentArray, 'input_audio');
        expect(audioPart?.input_audio?.format).toBe(format);
        expect(
          contentArray.some((p) =>
            p.text?.includes('Unsupported file media type'),
          ),
        ).toBe(false);
      }
    });

    it('should convert inline flac/ogg/m4a audio instead of textifying', () => {
      // Mirrors the fileData case: the inline branch shares getAudioFormat,
      // and a regression that re-textifies inline flac/ogg/m4a must not ship
      // green.
      // fileData のケースの鏡写し: inline の分岐も getAudioFormat を共有しており、inline の
      // flac/ogg/m4a を再びテキスト化してしまう退行が、テストが通ったまま出荷されてはならない。
      for (const [mime, format] of audioFormats) {
        const contentArray = userParts(inline(mime, 'YXVkaW8=', 'clip'));
        const audioPart = partOf(contentArray, 'input_audio');
        expect(audioPart?.input_audio?.format).toBe(format);
        expect(audioPart?.input_audio?.data).toBe(
          `data:${mime};base64,YXVkaW8=`,
        );
        expect(
          contentArray.some((p) =>
            p.text?.includes('Unsupported inline media type'),
          ),
        ).toBe(false);
      }
    });

    // 【補足】音声 MIME の正規化（audio/x-wav → audio/wav）と、data URI 形式で送るか（既定）、
    // 素の base64 で送るか（useAudioDataUri: false。本家 OpenAI / SGLang 向け）の切り替えを確認する。
    it('normalizes audio/x-wav and supports audio/aac with Data URI encoding by default', () => {
      const messages = toMessagesWith(
        {},
        content(
          'user',
          inline('audio/x-wav', 'WAVDATA', 'clip.wav'),
          inline('audio/x-aac', 'AACDATA', 'clip.aac'),
        ),
      );
      const audioParts = wireParts(findRole(messages, 'user')).filter(
        (p) => p.type === 'input_audio',
      );
      expect(audioParts).toEqual([
        {
          type: 'input_audio',
          input_audio: {
            data: 'data:audio/wav;base64,WAVDATA',
            format: 'wav',
          },
        },
        {
          type: 'input_audio',
          input_audio: {
            data: 'data:audio/aac;base64,AACDATA',
            format: 'aac',
          },
        },
      ]);
    });

    it('sends raw base64 without data URI prefix when useAudioDataUri is false (standard OpenAI / SGLang)', () => {
      const messages = toMessagesWith(
        { useAudioDataUri: false },
        content(
          'user',
          inline('audio/x-wav', 'data:audio/wav;base64,RAW_WAV', 'clip.wav'),
          inline('audio/mpeg', 'RAW_MP3', 'clip.mp3'),
        ),
      );
      const audioParts = wireParts(findRole(messages, 'user')).filter(
        (p) => p.type === 'input_audio',
      );
      expect(audioParts).toEqual([
        {
          type: 'input_audio',
          input_audio: { data: 'RAW_WAV', format: 'wav' },
        },
        {
          type: 'input_audio',
          input_audio: { data: 'RAW_MP3', format: 'mp3' },
        },
      ]);
    });

    // 【補足】大文字や '; charset=...' 等のパラメータ付き MIME も小文字・パラメータなしに正規化する。
    it('normalizes uppercase and parameterized image, video, and audio MIME types consistently', () => {
      const messages = toMessagesWith(
        {},
        content(
          'user',
          inline('image/JPEG; charset=utf-8', 'IMG', 'photo.jpg'),
          inline('VIDEO/MP4; codecs=avc1', 'VID', 'clip.mp4'),
          inline('audio/x-wav; codecs=1', 'WAV', 'clip.wav'),
        ),
      );
      expect(wireParts(findRole(messages, 'user'))).toEqual([
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,IMG' } },
        { type: 'video_url', video_url: { url: 'data:video/mp4;base64,VID' } },
        {
          type: 'input_audio',
          input_audio: { data: 'data:audio/wav;base64,WAV', format: 'wav' },
        },
      ]);
    });

    // 【補足】zip など送れない MIME タイプは捨てずに「未対応」である旨（MIME とファイル名入り）の
    // テキストブロックに置き換える。モデルが添付の存在自体は把握できるようにするため。
    it.each([
      [
        'should render unsupported inlineData file types as a text block',
        inline('application/zip', 'base64zipdata', 'archive.zip'),
        'Unsupported inline media type',
      ],
      [
        'should render unsupported fileData types as a text block',
        fileRef(
          'application/zip',
          'https://example.com/archive.zip',
          'archive.zip',
        ),
        'Unsupported file media type',
      ],
    ])('%s', (_title, media, notice) => {
      const { media: wire } = expectToolMessageParts(
        'Read',
        'File content',
        media,
      );

      expect(wire.type).toBe('text');
      expect(wire.text).toContain(notice);
      expect(wire.text).toContain('application/zip');
      expect(wire.text).toContain('archive.zip');
    });

    it('should create tool message with text-only content when no media parts', () => {
      const messages = toMessages(
        ...exchange('call_1', 'shell', { output: 'Plain text output' }),
      );
      const contentArray = toolPartsOf(messages);

      expect(contentArray).toHaveLength(1);
      expect(contentArray[0].type).toBe('text');
      expect(contentArray[0].text).toBe('Plain text output');
      expect(findRole(messages, 'user')).toBeUndefined();
    });

    it('should serialize text-only tool content as a string when requested', () => {
      const messages = toMessagesWith(
        { toolResultContentFormat: 'string' },
        ...exchange('call_1', 'shell', { output: 'Plain text output' }),
      );
      const toolMessage = findRole(messages, 'tool');

      expect(toolMessage).toBeDefined();
      expect(toolMessage?.content).toBe('Plain text output');
      expect(findRole(messages, 'user')).toBeUndefined();
    });

    it('should create tool message with empty content for empty function responses', () => {
      const messages = toMessages(
        content(
          'model',
          { text: 'Let me read that file.' },
          fnCall('read_file', { path: 'test.txt' }, 'call_1'),
        ),
        content('user', fnResponse('read_file', { output: '' }, 'call_1')),
      );

      // OpenAI expects every tool call to have a matching response, so an
      // empty result still yields a tool message (after the assistant one).
      // OpenAI はすべてのツール呼び出しに対応する応答を要求するので、結果が空でも
      // （assistant メッセージの後に）tool メッセージを作る。
      expect(messages.length).toBeGreaterThanOrEqual(2);
      const toolMessage = findRole(messages, 'tool');
      expect(toolMessage).toBeDefined();
      expect(toolMessage).toMatchObject({
        ...toolReply('call_1'),
        content: '',
      });
    });

    // 【補足】ここから「孤立（orphan）したツール呼び出し／結果の掃除」のテスト群。OpenAI は
    // 「assistant の tool_calls の直後に、その全 ID に対応する tool メッセージが並ぶ」ことを厳格に
    // 要求し、崩れていると 400 になる。履歴の圧縮や中断で対応が崩れることがあるため、converter は
    // 隣接していない結果・応答の無い呼び出し・重複 ID を落とし、空になった assistant を除去・結合する。
    it('should drop tool responses that are not adjacent to their assistant tool call', () => {
      const messages = toMessages(
        content(
          'model',
          fnCall('read_file', { path: 'a.txt' }, 'call_a'),
          fnCall('grep', { pattern: 'needle' }, 'call_b'),
        ),
        content('user', fnResponse('read_file', { output: 'A' }, 'call_a')),
        userText('history text inserted between tool results'),
        content('model', fnCall('list_files', {}, 'call_c')),
        content(
          'user',
          fnResponse('list_files', { output: 'C' }, 'call_c'),
          fnResponse('grep', { output: 'B' }, 'call_b'),
        ),
      );
      const assistantWithCallA = messages.find((message) =>
        callIdsOf(message)?.includes('call_a'),
      );

      expect(callIdsOf(assistantWithCallA)).toEqual(['call_a']);
      expect(toolCallIdsOf(messages)).toEqual(['call_a', 'call_c']);
    });

    it('should keep assistant text when all tool calls are orphaned', () => {
      const messages = toMessages(
        content(
          'model',
          { text: 'I can answer without the tool.' },
          fnCall('read_file', { path: 'missing.txt' }, 'call_missing'),
        ),
        userText('continue'),
      );
      const assistant = findRole(messages, 'assistant') as
        | OpenAI.Chat.ChatCompletionAssistantMessageParam
        | undefined;

      expect(assistant?.content).toBe('I can answer without the tool.');
      expect('tool_calls' in (assistant ?? {})).toBe(false);
      expect(messages.some((message) => message.role === 'tool')).toBe(false);
    });

    it('should drop assistant-only tool calls when all responses are orphaned', () => {
      const messages = toMessages(
        content(
          'model',
          fnCall('read_file', { path: 'missing.txt' }, 'call_missing'),
        ),
        userText('break adjacency'),
        userText('continue'),
      );

      expect(findRole(messages, 'assistant')).toBeUndefined();
      expect(messages.some((message) => message.role === 'tool')).toBe(false);
    });

    it('should drop later assistant tool calls that reuse a previous surviving id', () => {
      const messages = toMessages(
        ...exchange('dup_id_0001', 'read_file', { output: 'A' }, undefined, {
          file_path: 'a.ts',
        }),
        ...exchange('dup_id_0001', 'read_file', { output: 'B' }, undefined, {
          file_path: 'b.ts',
        }),
      );

      expect(messages.flatMap((message) => callIdsOf(message) ?? [])).toEqual([
        'dup_id_0001',
      ]);
      expect(toolCallIdsOf(messages)).toEqual(['dup_id_0001']);
    });

    it('should drop duplicate tool call IDs within a single assistant message', () => {
      const messages = toMessages(
        content(
          'model',
          fnCall('read_file', { file_path: 'a.ts' }, 'dup_id_0001'),
          fnCall('read_file', { file_path: 'b.ts' }, 'dup_id_0001'),
        ),
        content(
          'user',
          fnResponse('read_file', { output: 'A' }, 'dup_id_0001'),
        ),
      );
      const assistant = messages.find(hasOpenAIToolCalls);

      expect(assistant?.tool_calls).toHaveLength(1);
      expect(assistant?.tool_calls?.[0].id).toBe('dup_id_0001');
      expect(assistant?.tool_calls?.[0].function.arguments).toBe(
        JSON.stringify({ file_path: 'a.ts' }),
      );
    });

    it('should keep only the first adjacent tool response and its split media for a surviving id', () => {
      const messages = toSplitMessages(
        content('model', fnCall('screenshot', {}, 'call_image')),
        content(
          'user',
          ...['first', 'second'].map((data) =>
            fnResult('screenshot', { output: data }, 'call_image', [
              inline('image/png', data),
            ]),
          ),
        ),
      );
      const toolMessages = byRole(messages, 'tool');
      const splitMediaMessages = messages.filter(isOpenAISplitMediaMessage);

      expect(toolMessages).toHaveLength(1);
      expect(toolMessages[0]?.content).toBe('first');
      expect(splitMediaMessages).toHaveLength(1);
      expect(JSON.stringify(splitMediaMessages[0])).toContain('first');
      expect(JSON.stringify(splitMediaMessages[0])).not.toContain('second');
    });

    it('should keep a tool response after an empty-id tool message', () => {
      const messages = toMessages(
        content('model', fnCall('read_file', { path: 'a.txt' }, 'call_a')),
        content(
          'user',
          fnResponse('empty_id', { output: 'no id' }),
          fnResponse('read_file', { output: 'A' }, 'call_a'),
        ),
      );

      expect(toolCallIdsOf(messages)).toEqual(['call_a']);
    });

    it('should clean after merging consecutive assistant turns', () => {
      const messages = toMessages(
        content('model', fnCall('read_file', { path: 'a.txt' }, 'call_a')),
        modelText('A short follow-up.'),
        content('user', fnResponse('read_file', { output: 'A' }, 'call_a')),
      );

      expect(messages[0]).toMatchObject({
        role: 'assistant',
        content: 'A short follow-up.',
      });
      expect(callIdsOf(messages[0])).toEqual(['call_a']);
      expect(messages[1]).toMatchObject(toolReply('call_a'));
    });

    it('should keep split media after all adjacent tool responses across content items', () => {
      const messages = toSplitMessages(
        shotCalls(),
        content('user', shotA()),
        content('user', shotB()),
      );
      const assistantIndex = messages.findIndex(
        (message) => message.role === 'assistant',
      );

      expect(messages[assistantIndex + 1]).toMatchObject(toolReply('call_a'));
      expect(messages[assistantIndex + 2]).toMatchObject(toolReply('call_b'));
      expect(messages[assistantIndex + 3]?.role).toBe('user');
      expect(messages[assistantIndex + 4]?.role).toBe('user');
    });

    it('should not keep split media from orphaned tool responses', () => {
      const messages = toSplitMessages(
        content('model', fnCall('shot_a', {}, 'call_a')),
        content(
          'user',
          fnResult('shot_x', { output: 'X' }, 'call_x', [
            inline('image/png', 'xxx'),
          ]),
        ),
        content('user', fnResponse('shot_a', { output: 'A' }, 'call_a')),
      );

      expect(messages.map((message) => message.role)).toEqual([
        'assistant',
        'tool',
      ]);
      expect(messages[1]).toMatchObject(toolReply('call_a'));
    });

    // 【補足】掃除の結果 assistant メッセージが連続してしまった場合は 1 つに結合する
    // （assistant が 2 つ並ぶ履歴を拒否するプロバイダーがあるため）。
    it('should merge assistant turns created by orphan cleanup', () => {
      const messages = toMessages(
        ...exchange('call_a', 'read_file', { output: 'A' }),
        modelText('Next I will call another tool.'),
        content(
          'user',
          fnResponse('stale_tool', { output: 'stale' }, 'call_orphan'),
        ),
        ...exchange('call_b', 'grep', { output: 'B' }),
      );

      for (let index = 1; index < messages.length; index += 1) {
        expect([messages[index - 1].role, messages[index].role]).not.toEqual([
          'assistant',
          'assistant',
        ]);
      }
      expect(toolCallIdsOf(messages)).toEqual(['call_a', 'call_b']);
    });

    describe('assistant message with reasoning-only content (issue #3421)', () => {
      // Regression for #3421: when a model (e.g. Ollama qwen3.5:9b) returns
      // reasoning but an empty text body, the assistant message must use
      // content: "" instead of null; some OpenAI-compatible providers reject
      // content: null with HTTP 400 when reasoning_content is also present.
      // #3421 の回帰テスト: モデル（例: Ollama の qwen3.5:9b）が推論（reasoning）だけを返し本文が
      // 空のとき、assistant メッセージは content: null ではなく content: "" を使わなければならない。
      // 一部の OpenAI 互換プロバイダーは、reasoning_content があるのに content: null だと HTTP 400 で拒否する。
      const assistantOf = (...contents: Content[]) => {
        const assistantMsg = findRole(toMessages(...contents), 'assistant');
        expect(assistantMsg).toBeDefined();
        return assistantMsg as {
          content: unknown;
          reasoning_content?: string;
        };
      };

      it('should use empty string instead of null for content when assistant has only reasoning parts', () => {
        const assistantMsg = assistantOf(
          userText('Think about this.'),
          // Assistant turn that only produced a thought, no visible text
          // 思考だけを生成し、目に見える本文が無い assistant のターン
          content('model', thoughtPart('I reasoned about it.')),
          userText('What did you conclude?'),
        );

        // Must NOT be null (see the describe comment); reasoning is preserved.
        // null であってはならない（describe のコメント参照）。推論内容は保持される。
        expect(assistantMsg.content).toBe('');
        expect(assistantMsg.reasoning_content).toBe('I reasoned about it.');
      });

      it('should keep reasoning content when orphaned tool calls are removed', () => {
        const assistantMsg = assistantOf(
          content(
            'model',
            thoughtPart('I need to inspect this.'),
            fnCall('read_file', {}, 'call_missing'),
          ),
          userText('break adjacency'),
        );

        expect(assistantMsg.content).toBe('');
        expect(assistantMsg.reasoning_content).toBe('I need to inspect this.');
        expect('tool_calls' in assistantMsg).toBe(false);
      });

      it('should keep content null when assistant has only tool_calls and no reasoning', () => {
        const assistantMsg = assistantOf(
          userText('Call the tool.'),
          ...exchange('call_1', 'some_tool', { output: 'done' }),
        );

        // Tool-call-only messages follow the OpenAI spec: content should be null
        // ツール呼び出しだけのメッセージは OpenAI の仕様どおり content を null にする
        expect(assistantMsg.content).toBeNull();
      });

      it('should use actual text content when assistant has both reasoning and text', () => {
        const assistantMsg = assistantOf(
          userText('Explain.'),
          content('model', thoughtPart('My hidden reasoning.'), {
            text: 'Here is my answer.',
          }),
        );

        expect(assistantMsg.content).toBe('Here is my answer.');
        expect(assistantMsg.reasoning_content).toBe('My hidden reasoning.');
      });
    });
  });

  describe('MCP multi-part tool results (issue #1520)', () => {
    // Regression tests for https://github.com/QwenLM/qwen-code/issues/1520:
    // when an MCP tool returns several content blocks (text + image, or
    // multiple text sections), all content must end up in the tool message,
    // NOT in a separate user message. Inputs mimic the fixed
    // convertToFunctionResponse(): text joined into `response.output`,
    // media placed in `response.parts`.
    // https://github.com/QwenLM/qwen-code/issues/1520 の回帰テスト: MCP ツールが複数のコンテンツブロック
    // （テキスト + 画像、または複数のテキスト節）を返したとき、内容はすべて別の user メッセージではなく
    // tool メッセージに入らなければならない。入力は修正後の convertToFunctionResponse()
    // （../coreToolScheduler.ts）の出力を模している: テキストは `response.output` に結合され、
    // メディアは `response.parts` に置かれる。
    const toolMessageOf = (messages: Message[], id: string) => {
      expect(findRole(messages, 'tool')).toMatchObject(toolReply(id));
      return toolPartsOf(messages);
    };

    it('should include all text content in tool message when function response has joined text', () => {
      const messages = toMessages(
        ...exchange(
          'call_mcp_1',
          'figma_get_code',
          {
            output:
              '<div data-node-id="38:521">...</div>\nSUPER CRITICAL: The generated React+Tailwind code MUST be converted...',
          },
          undefined,
          { nodeId: '38:521' },
        ),
      );

      const toolTexts = textsOf(toolMessageOf(messages, 'call_mcp_1'));
      expect(toolTexts).toHaveLength(1);
      expect(toolTexts[0]).toContain('data-node-id');
      expect(toolTexts[0]).toContain('SUPER CRITICAL');
      expect(byRole(messages, 'user')).toHaveLength(0);
    });

    it('should include text and image in tool message when function response has media parts', () => {
      // convertToFunctionResponse puts media into FunctionResponse.parts,
      // which createToolMessage() picks up.
      // convertToFunctionResponse はメディアを FunctionResponse.parts に入れ、それを
      // createToolMessage() が拾う。
      const messages = toMessages(
        ...exchange(
          'call_mcp_2',
          'figma_get_screenshot',
          {
            output:
              "[Tool 'figma' provided the following image data with mime-type: image/png]",
          },
          [
            inline(
              'image/png',
              'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==',
            ),
          ],
          { nodeId: '38:521' },
        ),
      );

      expectTextThenPng(toolMessageOf(messages, 'call_mcp_2'), 'image data');
      expect(byRole(messages, 'user')).toHaveLength(0);
    });

    it('passes text-only nested parts (e.g. compaction slimmer placeholders) through to the tool message', () => {
      // Compaction slimming replaces inlineData inside functionResponse.parts
      // with `{ text: '[image: image/png]' }` before the side-query.
      // createToolMessage must surface the placeholder, otherwise the summary
      // model gets an empty tool response with no sign an image existed.
      // 履歴圧縮（compaction）の軽量化処理は、要約用の副問い合わせ（side-query）の前に
      // functionResponse.parts 内の inlineData を `{ text: '[image: image/png]' }` に置き換える。
      // createToolMessage はそのプレースホルダーを表に出さなければならない。さもないと要約モデルは、
      // 画像があった形跡すら無い空のツール応答を受け取ることになる。
      const messages = toMessages(
        ...exchange(
          'call_strip',
          'read_file',
          { output: '' },
          [{ text: '[image: image/png]' }],
          { path: '/x.png' },
        ),
      );

      const toolMessage = findRole(messages, 'tool');
      expect(toolMessage).toBeDefined();
      const toolContent = toolMessage?.content;
      // String or array depending on single-part shaping; either way the
      // placeholder must be visible verbatim.
      // 単一パートの整形次第で文字列にも配列にもなるが、どちらでもプレースホルダーがそのまま見えなければならない。
      const flattened =
        typeof toolContent === 'string'
          ? toolContent
          : JSON.stringify(toolContent);
      expect(flattened).toContain('[image: image/png]');
      // Crucially, NO base64 image bytes leaked through.
      // 決定的に重要なのは、base64 の画像バイト列が一切漏れていないこと。
      expect(flattened).not.toContain('data:image/');
    });
  });

  // 【補足】レスポンス変換（主に非ストリーミング）と、使用量（usage）→ Gemini の usageMetadata の
  // 変換を検証する。usage はトークン数の表示・コンテキスト管理・テレメトリに使われるため、
  // 「報告されなかった」と「0 と報告された」を区別する（provenance）ことや、reasoning トークン数を
  // プロバイダーが報告しない場合の推定・上限クランプが重要になる。
  describe('convertOpenAIResponseToLlm', () => {
    const usage = (
      prompt_tokens: number,
      completion_tokens: number,
      total_tokens: number,
      extra: Record<string, unknown> = {},
    ) => ({ prompt_tokens, completion_tokens, total_tokens, ...extra });
    const usageChunk = (
      context: RequestContext,
      chunkUsage: Record<string, unknown>,
    ) =>
      converter.convertOpenAIChunkToLlm(
        {
          object: 'chat.completion.chunk',
          id: 'chunk-usage',
          created: 123,
          model: 'test-model',
          choices: [],
          usage: chunkUsage,
        } as unknown as OpenAI.Chat.ChatCompletionChunk,
        context,
      );
    /** Streams each reasoning_content delta, then a usage-only chunk. （各 reasoning_content デルタを流した後、usage だけのチャンクを流す） */
    const streamReasoningUsage = (
      deltas: string[],
      chunkUsage: Record<string, unknown>,
    ) => {
      const context = withStreamParser();
      for (const reasoning_content of deltas) {
        streamParts(context, { reasoning_content });
      }
      return usageChunk(context, chunkUsage);
    };

    it('should handle empty choices array without crashing', () => {
      const response = toLlm([]);

      expect(response.candidates).toEqual([]);
      expect(response.modelVersion).toBe('test-model');
    });

    // 【補足】finish_reason は大文字小文字を区別せずに Gemini の FinishReason へ対応付け、
    // 文字列でない不正値でも例外にせず FINISH_REASON_UNSPECIFIED にする（次のテスト）。
    it('maps uppercase finish_reason values case-insensitively', () => {
      const stop = toLlm([choice({ content: 'done' }, 'STOP')]);
      const truncated = toLlm([choice({ content: 'cut off' }, 'MAX_TOKENS')]);

      expect(stop.candidates?.[0]?.finishReason).toBe(FinishReason.STOP);
      expect(truncated.candidates?.[0]?.finishReason).toBe(
        FinishReason.MAX_TOKENS,
      );
    });

    it('does not throw on a non-string finish_reason from a malformed gateway', () => {
      const response = toLlm([choice({ content: 'done' }, 42)]);

      expect(response.candidates?.[0]?.finishReason).toBe(
        FinishReason.FINISH_REASON_UNSPECIFIED,
      );
    });

    it.each([
      [
        'omits the input/output breakdown when only total tokens are reported',
        () => toLlm([choice({ content: 'hi' })], { usage: usage(0, 0, 5) }),
      ],
      [
        'omits the streaming input/output breakdown when only total tokens are reported',
        () => usageChunk(withStreamParser(), usage(0, 0, 5)),
      ],
    ])('%s', (_title, convert) => {
      const usageMetadata = convert().usageMetadata;

      expect(usageMetadata?.totalTokenCount).toBe(5);
      expect(usageMetadata?.promptTokenCount).toBeUndefined();
      expect(usageMetadata?.candidatesTokenCount).toBeUndefined();
      expect(getGenAiUsageProvenance(usageMetadata)).toMatchObject({
        cachedInputTokensReported: false,
      });
    });

    it('distinguishes an absent cache field from an explicitly reported zero', () => {
      const convert = (extra: Record<string, unknown> = {}) =>
        toLlm([], {
          id: 'chatcmpl-cache',
          model: 'provider-model',
          usage: usage(3, 1, 4, extra),
        });
      const absent = convert();
      const zero = convert({ prompt_tokens_details: { cached_tokens: 0 } });

      expect(absent.modelVersion).toBe('provider-model');
      expect(
        getGenAiUsageProvenance(absent.usageMetadata)
          ?.cachedInputTokensReported,
      ).toBe(false);
      expect(
        getGenAiUsageProvenance(zero.usageMetadata)?.cachedInputTokensReported,
      ).toBe(true);
    });

    it.each([
      [
        'non-streaming',
        (extra: Record<string, unknown>) =>
          toLlm([], { usage: usage(373, 112, 485, extra) }).usageMetadata,
      ],
      [
        'streaming',
        (extra: Record<string, unknown>) =>
          usageChunk(withStreamParser(), usage(373, 112, 485, extra))
            .usageMetadata,
      ],
    ])(
      'reports prompt_tokens_details.cache_write_tokens as cache creation (%s)',
      (_title, convert) => {
        const usageMetadata = convert({
          prompt_tokens_details: { cache_write_tokens: 256 },
        });

        // The provider's prompt_tokens already includes cache reads and
        // writes, so the aggregate must not be reduced again.
        // プロバイダーの prompt_tokens には既にキャッシュの読み取り・書き込み分が含まれているので、
        // 合計値をさらに差し引いてはならない。
        expect(usageMetadata?.promptTokenCount).toBe(373);
        expect(
          getGenAiUsageProvenance(usageMetadata)?.cacheCreationInputTokens,
        ).toBe(256);
      },
    );

    it.each([
      [
        'non-streaming',
        (extra: Record<string, unknown>) =>
          toLlm([], { usage: usage(373, 112, 485, extra) }).usageMetadata,
      ],
      [
        'streaming',
        (extra: Record<string, unknown>) =>
          usageChunk(withStreamParser(), usage(373, 112, 485, extra))
            .usageMetadata,
      ],
    ])(
      'distinguishes an absent cache write field from an explicitly reported zero (%s)',
      (_title, convert) => {
        const absent = convert({});
        const zero = convert({
          prompt_tokens_details: { cache_write_tokens: 0 },
        });

        expect(
          getGenAiUsageProvenance(absent)?.cacheCreationInputTokens,
        ).toBeUndefined();
        expect(getGenAiUsageProvenance(zero)?.cacheCreationInputTokens).toBe(0);
      },
    );

    // 【補足】プロバイダーが reasoning_tokens を報告しない場合は思考テキストから推定し、
    // completion_tokens を上限としてクランプする。報告がある場合（0 を含む）はその値を優先する。
    // ストリーミングでも同様（累積型デルタは正規化した後の長さで推定する）。
    it.each([
      [
        'estimates missing reasoning tokens from non-streaming content',
        { reasoning_content: '先仔细想' },
        usage(1, 10, 11),
        5,
      ],
      [
        'estimates missing reasoning tokens from non-streaming reasoning field',
        { reasoning: '先仔细想' },
        usage(1, 10, 11),
        5,
      ],
      [
        'clamps estimated non-streaming reasoning tokens to completion tokens',
        { reasoning_content: '想'.repeat(10) },
        usage(1, 3, 4),
        3,
      ],
    ])('%s', (_title, reasoning, responseUsage, expected) => {
      const response = toLlm([choice({ content: 'answer', ...reasoning })], {
        usage: responseUsage,
      });

      expect(response.usageMetadata?.thoughtsTokenCount).toBe(expected);
    });

    it.each([0, 42])(
      'preserves provider reasoning tokens for non-streaming content: %s',
      (reasoningTokens) => {
        const response = toLlm(
          [choice({ content: 'answer', reasoning_content: '先仔细想' })],
          {
            usage: usage(1, 10, 11, {
              completion_tokens_details: { reasoning_tokens: reasoningTokens },
            }),
          },
        );

        expect(response.usageMetadata?.thoughtsTokenCount).toBe(
          reasoningTokens,
        );
      },
    );

    it.each([
      [
        'estimates reasoning tokens past the streaming detection window',
        ['想'.repeat(1024), '想'],
        usage(1, 1200, 1201),
        1128,
      ],
      [
        'estimates reasoning tokens for short streaming content',
        ['先', '仔细想'],
        usage(1, 10, 11),
        5,
      ],
      [
        'estimates normalized cumulative reasoning without a completion count',
        ['先仔细想', '先仔细想再检查'],
        usage(1, 0, 1),
        8,
      ],
      [
        'clamps estimated streaming reasoning tokens to completion tokens',
        ['想'.repeat(10)],
        usage(1, 3, 4),
        3,
      ],
    ])('%s', (_title, deltas, chunkUsage, expected) => {
      const response = streamReasoningUsage(deltas, chunkUsage);

      expect(response.usageMetadata?.thoughtsTokenCount).toBe(expected);
    });

    it.each([0, 42])(
      'preserves provider reasoning tokens for streaming content: %s',
      (reasoningTokens) => {
        const response = streamReasoningUsage(
          ['先仔细想'],
          usage(1, 10, 11, {
            completion_tokens_details: { reasoning_tokens: reasoningTokens },
          }),
        );

        expect(response.usageMetadata?.thoughtsTokenCount).toBe(
          reasoningTokens,
        );
      },
    );
  });

  // 【補足】reasoning_content / reasoning を Gemini の思考パート（thought: true）に変換する処理と、
  // 累積型デルタ（cumulative delta）の正規化を検証する。累積型とは、一部のプロバイダーが各チャンクで
  // 「差分」ではなく「それまでの全文」を送ってくる方式。そのまま連結すると文章が重複するので、
  // 前回までの蓄積の接頭辞に一致すれば差分（suffix）だけを出力する。誤検出で正当な繰り返しを
  // 消さないよう、短い繰り返しは通常の増分として扱い、一致しなくなったら累積モードを抜ける。
  describe('OpenAI -> Gemini reasoning content', () => {
    /** Streams content deltas through one context; returns each chunk's first-part text ('' when none). （content デルタを 1 つのコンテキストに流し、各チャンクの最初のパートのテキストを返す（無ければ ''）） */
    const streamContent = (chunks: string[]) => {
      const ctx = withStreamParser();
      return chunks.map(
        (content) => streamParts(ctx, { content })?.[0]?.text ?? '',
      );
    };
    /** Same for reasoning_content, returning `{ text, thought }` of each chunk's first part. （reasoning_content について同様に行い、各チャンクの最初のパートの `{ text, thought }` を返す） */
    const streamReasoning = (chunks: string[]) => {
      const ctx = withStreamParser();
      return chunks.map((reasoning_content) => {
        const part = streamParts(ctx, { reasoning_content })?.[0];
        return { text: part?.text ?? '', thought: part?.thought ?? false };
      });
    };

    it.each([
      [
        'should convert reasoning_content to a thought part for non-streaming responses',
        () =>
          toLlm([
            choice({
              content: 'final answer',
              reasoning_content: 'chain-of-thought',
            }),
          ]),
        'chain-of-thought',
        'final answer',
      ],
      [
        'should convert reasoning to a thought part for non-streaming responses',
        () =>
          toLlm([
            choice({ content: 'final answer', reasoning: 'chain-of-thought' }),
          ]),
        'chain-of-thought',
        'final answer',
      ],
      [
        'should convert streaming reasoning_content delta to a thought part',
        () =>
          converter.convertOpenAIChunkToLlm(
            openAIStreamChunk(
              { content: 'visible text', reasoning_content: 'thinking...' },
              'stop',
            ),
            withStreamParser(),
          ),
        'thinking...',
        'visible text',
      ],
      [
        'should convert streaming reasoning delta to a thought part',
        () =>
          converter.convertOpenAIChunkToLlm(
            openAIStreamChunk(
              { content: 'visible text', reasoning: 'thinking...' },
              'stop',
            ),
            withStreamParser(),
          ),
        'thinking...',
        'visible text',
      ],
    ])('%s', (_title, convert, thought, text) => {
      const parts = partsOf(convert());

      expect(parts?.[0]).toEqual(
        expect.objectContaining({ thought: true, text: thought }),
      );
      expect(isOpenAIReasoningThoughtPart(parts?.[0] as Part)).toBe(true);
      expect(parts?.[1]).toEqual(expect.objectContaining({ text }));
    });

    it('should not throw when streaming chunk has no delta', () => {
      // Some OpenAI-compatible providers may omit delta entirely.
      // 一部の OpenAI 互換プロバイダーは delta 自体を省略することがある。
      const parts = streamParts(
        withStreamParser(),
        undefined as unknown as Record<string, unknown>,
      );

      expect(parts).toEqual([]);
    });

    it('should normalize cumulative streaming content deltas to suffixes', () => {
      const chunks = [
        'Here',
        'Here is a Flowchart Syntax Reference:',
        'Here is a Flowchart Syntax Reference:\n| `flowchart TD` | Direction |',
        'Here is a Flowchart Syntax Reference:\n| `flowchart TD` | Direction |\n| `A[Text]` | Node |',
      ];
      const emitted = streamContent(chunks);

      expect(emitted).toEqual([
        'Here',
        ' is a Flowchart Syntax Reference:',
        '\n| `flowchart TD` | Direction |',
        '\n| `A[Text]` | Node |',
      ]);
      expect(emitted.join('')).toBe(chunks[chunks.length - 1]);
    });

    it('should ignore repeated cumulative chunks with no new suffix', () => {
      // ≥ CUMULATIVE_DELTA_EXACT_REPEAT_MIN_LENGTH (64) so the exact repeat
      // enters cumulative mode instead of passing as a short legit repeat.
      // CUMULATIVE_DELTA_EXACT_REPEAT_MIN_LENGTH（64）以上の長さなので、完全な繰り返しは短い正当な
      // 繰り返しとして素通りせず、累積モードに入る。
      const content =
        'The following section starts with more than enough text for cumulative-mode detection.';

      expect(streamContent([content, content])).toEqual([content, '']);
    });

    it('should preserve repeated short incremental content chunks', () => {
      expect(streamContent(['ha', 'ha'])).toEqual(['ha', 'ha']);
    });

    it('should normalize cumulative streaming reasoning_content deltas to suffixes', () => {
      const chunks = [
        'Let me think',
        'Let me think about the request carefully.',
        'Let me think about the request carefully.\nFirst, identify the table format.',
      ];
      const emitted = streamReasoning(chunks);

      expect(emitted).toEqual([
        thoughtPart('Let me think'),
        thoughtPart(' about the request carefully.'),
        thoughtPart('\nFirst, identify the table format.'),
      ]);
      expect(emitted.map((e) => e.text).join('')).toBe(
        chunks[chunks.length - 1],
      );
    });

    it('should exit cumulative mode when a chunk does not match prior accumulated text', () => {
      // Chunk 2 enters cumulative mode; chunk 3 is not a prefix extension, so
      // the mode exits and it is appended verbatim (no silent loss).
      // チャンク 2 で累積モードに入る。チャンク 3 は接頭辞の延長ではないので、モードを抜けて
      // そのまま追加される（黙って失われることは無い）。
      expectEach(
        streamContent([
          'Step one is to gather inputs.',
          'Step one is to gather inputs.\nStep two is to validate them.',
          'Brand new unrelated message.',
        ]),
        [
          'Step one is to gather inputs.',
          '\nStep two is to validate them.',
          'Brand new unrelated message.',
        ],
      );
    });

    it('should resume prefix detection cleanly after exiting cumulative mode', () => {
      // After the exit (chunk 3 becomes the fresh baseline), chunk 4
      // prefix-extends it and re-enters cumulative mode: suffix only.
      // モードを抜けた後（チャンク 3 が新しい基準になる）、チャンク 4 はそれを接頭辞として延長するので
      // 再び累積モードに入る: 差分だけが出力される。
      expectEach(
        streamContent([
          'Step one is to gather inputs.',
          'Step one is to gather inputs.\nStep two is to validate them.',
          'Brand new unrelated message.',
          'Brand new unrelated message. And more.',
        ]),
        [
          'Step one is to gather inputs.',
          '\nStep two is to validate them.',
          'Brand new unrelated message.',
          ' And more.',
        ],
      );
    });

    it('should not poison the baseline when short chunks repeat before threshold', () => {
      // The short repeat must not corrupt emittedText (baseline stays 'Hi').
      // 短い繰り返しで emittedText（出力済みテキスト）を壊してはならない（基準は 'Hi' のまま）。
      expectEach(streamContent(['Hi', 'Hi', 'Hi there, how are you today?']), [
        'Hi',
        'Hi',
        ' there, how are you today?',
      ]);
    });

    it('should normalize cumulative reasoning_content deltas across multi-line growth (newline-prefixed suffixes)', () => {
      // Suffixes start with '\n', exercising the slice arithmetic there.
      // 差分が '\n' で始まるので、その位置での slice の計算を検証できる。
      expectEach(
        streamReasoning([
          'Let me reason step by step.',
          'Let me reason step by step.\nFirst: check the inputs.',
          'Let me reason step by step.\nFirst: check the inputs.\nSecond: validate.',
        ]),
        [
          thoughtPart('Let me reason step by step.'),
          thoughtPart('\nFirst: check the inputs.'),
          thoughtPart('\nSecond: validate.'),
        ],
      );
    });

    it('should ignore repeated cumulative reasoning_content chunks with no new suffix', () => {
      // The reasoning channel has its own state, so its exact-repeat entry
      // (≥ 64 chars) is exercised separately; the repeat yields no part.
      // reasoning チャネルは独自の状態を持つので、その完全一致の繰り返しによる累積モード突入
      // （64 文字以上）を別途検証する。繰り返しからはパートが生成されない。
      const reasoning =
        'The reasoning section also starts with more than enough text to pass detection.';

      expectEach(streamReasoning([reasoning, reasoning]), [
        thoughtPart(reasoning),
        { text: '', thought: false },
      ]);
    });

    it('should exit cumulative mode on reasoning_content channel when chunk does not match prior accumulated text', () => {
      // Content-channel exit case, against the reasoning channel's own state.
      // content チャネルの「累積モードを抜ける」ケースを、reasoning チャネル自身の状態に対して行う。
      expectEach(
        streamReasoning([
          'Step one of my reasoning is to gather inputs.',
          'Step one of my reasoning is to gather inputs.\nStep two: validate.',
          'Brand new unrelated reasoning.',
        ]),
        [
          thoughtPart('Step one of my reasoning is to gather inputs.'),
          thoughtPart('\nStep two: validate.'),
          thoughtPart('Brand new unrelated reasoning.'),
        ],
      );
    });

    it('should resume prefix detection on reasoning_content channel after exiting cumulative mode', () => {
      // Content-channel re-entry case, against the reasoning channel's state.
      // content チャネルの「累積モードに再突入する」ケースを、reasoning チャネルの状態に対して行う。
      expectEach(
        streamReasoning([
          'Step one of my reasoning is to gather inputs.',
          'Step one of my reasoning is to gather inputs.\nStep two: validate.',
          'Brand new unrelated reasoning.',
          'Brand new unrelated reasoning. And further reflection.',
        ]),
        [
          thoughtPart('Step one of my reasoning is to gather inputs.'),
          thoughtPart('\nStep two: validate.'),
          thoughtPart('Brand new unrelated reasoning.'),
          thoughtPart(' And further reflection.'),
        ],
      );
    });

    it('should deduplicate interleaved reasoning_content and content channels independently', () => {
      // Cumulative detection in one channel must not bleed into the other.
      // 一方のチャネルでの累積検出が、もう一方のチャネルに影響してはならない。
      expectSteps(withStreamParser(), [
        [
          { reasoning_content: 'Let me think about this carefully.' },
          [thoughtPart('Let me think about this carefully.')],
        ],
        [{ content: 'Here' }, [{ text: 'Here' }]],
        [
          {
            reasoning_content: 'Let me think about this carefully.\nStep two.',
          },
          [thoughtPart('\nStep two.')],
        ],
        [{ content: 'Here is the answer.' }, [{ text: ' is the answer.' }]],
      ]);
    });

    it('should enter cumulative mode on exact 64-char repeat (at threshold)', () => {
      // Exactly the 64-char threshold: the repeat is suppressed and chunk 3
      // emits its suffix. The threshold sits well above realistic legit
      // repeats (a duplicate import line is ~31 chars).
      // ちょうど 64 文字の閾値: 繰り返しは抑制され、チャンク 3 は差分を出力する。閾値は現実的な
      // 正当な繰り返し（重複した import 行は 31 文字程度）よりも十分に大きく設定されている。
      const atThreshold = 'A'.repeat(64);

      expectEach(
        streamContent([atThreshold, atThreshold, atThreshold + ' and more']),
        [atThreshold, '', ' and more'],
      );
    });

    it('should pass through 63-char exact repeat without entering cumulative mode (below threshold)', () => {
      // One short: the repeat passes through; chunk 3 enters cumulative mode.
      // 1 文字足りない: 繰り返しは素通りし、チャンク 3 で累積モードに入る。
      const belowThreshold = 'A'.repeat(63);

      expectEach(
        streamContent([
          belowThreshold,
          belowThreshold,
          belowThreshold + ' extra',
        ]),
        [belowThreshold, belowThreshold, ' extra'],
      );
    });

    it('should preserve legitimate duplicate import-line chunks (regression: silent data loss)', () => {
      // Regression for PR #3896 review (wenshao, 2026-05-13, finding #1):
      // incremental streams emit duplicate import/boilerplate lines, which the
      // exact-repeat threshold must not silently suppress.
      // PR #3896 のレビュー（wenshao, 2026-05-13, 指摘 #1）に対する回帰テスト: 増分型のストリームは
      // 重複した import 行や定型行を出力することがあり、完全一致の繰り返し閾値がそれを黙って抑制してはならない。
      const importLine = "import { foo } from './module';"; // 31 chars （31 文字）
      const emitted = streamContent([importLine, importLine, '\nconst x = 1;']);

      expectEach(emitted, [importLine, importLine, '\nconst x = 1;']);
      expect(emitted.join('')).toBe(importLine + importLine + '\nconst x = 1;');
    });

    it('should pass incremental chunks through verbatim past the detection window cap (none of them overlap)', () => {
      // Past CUMULATIVE_DETECTION_WINDOW_BYTES (1024) the baseline stops
      // growing; non-overlapping chunks must still pass through verbatim
      // rather than short-circuiting once the cap is reached. Unhandled: a
      // later chunk starting with the frozen baseline would still match it,
      // but that needs ≥1024 bytes of exact-prefix coincidence.
      // 100 distinct 20-char chunks = 2000 chars, well past the cap.
      //
      // 日本語
      // CUMULATIVE_DETECTION_WINDOW_BYTES（1024）を超えると基準テキストはそれ以上伸びなくなる。重なりの
      // 無いチャンクは、上限に達したからといって処理を打ち切らず、引き続きそのまま素通りしなければならない。
      // 未対応の点: 凍結された基準テキストで始まる後続チャンクはそれと一致してしまうが、それには
      // 1024 バイト以上の完全な接頭辞の偶然の一致が必要になる。
      // 互いに異なる 20 文字のチャンク 100 個 = 2000 文字で、上限を十分に超える。
      // 【補足】検出窓の上限は、長い応答で比較コストやメモリが際限なく増えるのを防ぐためのもの。
      const incrementalChunks = Array.from(
        { length: 100 },
        (_, i) => `chunk${String(i).padStart(3, '0')}-payload__`,
      );

      expect(streamContent(incrementalChunks)).toEqual(incrementalChunks);
    });

    it('should detect cumulative mode even when the first chunk exceeds the detection window cap', () => {
      // Regression for PR #3896 review: a large (>1024 char) first chunk must
      // not short-circuit prefix detection, or the whole chunk is duplicated.
      // PR #3896 のレビューに対する回帰テスト: 大きな（1024 文字超の）最初のチャンクで接頭辞検出を
      // 打ち切ってはならない。さもないとチャンク全体が重複して出力される。
      const firstChunk = 'A'.repeat(1500); // past CUMULATIVE_DETECTION_WINDOW_BYTES (1024) （上限 1024 を超える）
      const secondChunk = firstChunk + 'B'.repeat(200);
      const thirdChunk = secondChunk + 'C'.repeat(50);

      expectEach(streamContent([firstChunk, secondChunk, thirdChunk]), [
        firstChunk,
        'B'.repeat(200),
        'C'.repeat(50),
      ]);
    });

    it('should not duplicate emitted bytes when an incremental stream transitions into cumulative mode past the window cap', () => {
      // Regression for PR #3896 review (wenshao, 2026-05-13, finding #2):
      // 200 distinct 8-byte chunks (past the 1024-byte cap), then one
      // cumulative replay plus new content. The baseline froze at 1024, so
      // without the separately tracked emittedLength bytes 1024..1600 would be
      // shown twice. Chunks must be distinct, or the short-repeat branch pins
      // emittedText and the cap is never reached.
      //
      // 日本語
      // PR #3896 のレビュー（wenshao, 2026-05-13, 指摘 #2）に対する回帰テスト: 互いに異なる 8 バイトの
      // チャンクを 200 個（1024 バイトの上限を超える）流した後、累積型の再送 + 新しい内容を 1 つ流す。
      // 基準テキストは 1024 で凍結されているので、別途追跡している emittedLength が無ければ
      // 1024〜1600 バイト目が 2 回表示されてしまう。チャンクは互いに異なっていなければならない。
      // さもないと短い繰り返しの分岐が emittedText を固定してしまい、上限に到達しない。
      const incremental = Array.from(
        { length: 200 },
        (_, i) => `c${String(i).padStart(3, '0')}=AB_`, // 8 bytes, distinct per chunk （8 バイト、チャンクごとに異なる）
      );
      const tail = '|CONTINUATION|'; // 14 bytes （14 バイト）
      const cumulativeChunk = incremental.join('') + tail; // 1614 bytes （1614 バイト）

      const emitted = streamContent([...incremental, cumulativeChunk]);
      const incrementalEmitted = emitted.slice(0, -1);
      const cumulativeEmitted = emitted.at(-1);

      expect(incrementalEmitted).toEqual(incremental);
      // Only the new 14-byte tail, not the ~576 bytes between cap and total.
      // 新しい 14 バイトの末尾だけが出力され、上限から合計までの約 576 バイトは出力されない。
      expect(cumulativeEmitted).toBe(tail);
      const userVisible = incrementalEmitted.join('') + cumulativeEmitted;
      expect(userVisible).toBe(cumulativeChunk);
      expect(userVisible.length).toBe(1614);
    });

    it('should suppress cumulative rewind (provider re-sends shorter accumulated string)', () => {
      // 'Hello' after 'Hello World' is a rewind (strict prefix): suppressed.
      // 'Hello World' の後の 'Hello' は巻き戻し（真の接頭辞）なので抑制される。
      expectEach(
        streamContent(['Hello', 'Hello World', 'Hello', 'Hello World!']),
        ['Hello', ' World', '', '!'],
      );
    });

    it('should still call into convertOpenAITextToParts on finish_reason when the cumulative-mode normalized delta is empty', () => {
      // Targets the `normalizedContent || choice.finish_reason` guard: an
      // exact-repeat final chunk normalizes to '' in cumulative mode (set up by
      // the prefix-extension pair) but must still reach the text conversion
      // for finish-time effects such as flushing buffered tagged thinking. The
      // other cumulative cases all use `finish_reason: null`.
      //
      // 日本語
      // `normalizedContent || choice.finish_reason` のガードを狙ったテスト: 累積モード（接頭辞を延長する
      // 2 チャンクで設定）では、完全一致を繰り返す最後のチャンクは '' に正規化されるが、それでも
      // バッファ済みのタグ付き思考を吐き出す（flush）などの終了時の処理のために、テキスト変換まで
      // 到達しなければならない。他の累積ケースはすべて `finish_reason: null` を使っている。
      const ctx = withStreamParser();
      streamParts(ctx, { content: 'Answer: forty-two' });
      streamParts(ctx, { content: 'Answer: forty-two and more.' });
      const finalChunk = converter.convertOpenAIChunkToLlm(
        openAIStreamChunk({ content: 'Answer: forty-two and more.' }, 'stop'),
        ctx,
      );

      // Clean state (no buffered tag): no exception, finishReason propagates,
      // no duplicate text.
      // クリーンな状態（バッファ中のタグが無い）: 例外は無く、finishReason は伝わり、テキストの重複も無い。
      expect(finalChunk.candidates?.[0]?.finishReason).toBe('STOP');
      expect(
        partsOf(finalChunk)
          ?.map((p) => p.text ?? '')
          .join(''),
      ).toBe('');
    });

    it('should handle a single chunk delta with both reasoning_content and content simultaneously', () => {
      const ctx = withStreamParser();
      ctx.responseParsingOptions = { contentOnlyThinkingTagLeaks: true };
      const parts =
        streamParts(ctx, {
          reasoning_content: 'I need to think.',
          content: 'Here is my answer.',
        }) ?? [];

      expect(parts.find((p) => p.thought === true)?.text).toBe(
        'I need to think.',
      );
      expect(parts.find((p) => !p.thought)?.text).toBe('Here is my answer.');
    });
  });

  // 【補足】本文中の <think>/<thinking> タグで思考を返すモデル（MiniMax など）向けの解析を検証する。
  // taggedThinkingTags が有効なときだけタグを思考パートに変換し、無効なら文字列として残す。
  // ストリーミングではチャンクをまたぐタグの分割、reasoning_content との二重出力の抑制、
  // 未閉じブロックの終了時の扱い、Qwen3 向けの「reasoning の後に本文へ出たタグ」の扱いを確認する。
  describe('OpenAI -> Gemini tagged thinking content', () => {
    const responseParts = (
      content: string,
      ctx: RequestContext = withTaggedThinkingOptions(),
    ) => partsOf(toLlm([choice({ content })], {}, ctx));

    it.each<[string, string, Part[]]>([
      [
        'should convert MiniMax <think> content to thought parts for non-streaming responses',
        '<think>internal reasoning</think>final answer',
        [thoughtPart('internal reasoning'), { text: 'final answer' }],
      ],
      [
        'should preserve ordering around <thinking> blocks',
        'before<thinking>hidden</thinking>after',
        [{ text: 'before' }, thoughtPart('hidden'), { text: 'after' }],
      ],
      [
        'should parse multiple tagged thinking blocks case-insensitively',
        '<THINK>a</THINK>visible<Thinking>b</Thinking>',
        [thoughtPart('a'), { text: 'visible' }, thoughtPart('b')],
      ],
      [
        'should preserve incomplete tags as visible text on final non-streaming parse',
        'final answer <thi',
        [{ text: 'final answer <thi' }],
      ],
    ])('%s', (_title, content, expected) => {
      expect(responseParts(content)).toEqual(expected);
    });

    it('should leave tags visible when tagged thinking parsing is disabled', () => {
      const parts = responseParts('<think>visible xml example</think>', {
        ...requestContext,
        responseParsingOptions: { contentOnlyThinkingTagLeaks: true },
      });

      expect(parts).toEqual([{ text: '<think>visible xml example</think>' }]);
    });

    it('should parse streaming tags split across chunks', () => {
      expectSteps(withTaggedThinkingStreamParser(), [
        [{ content: 'pre <thi' }, [{ text: 'pre ' }]],
        [{ content: 'nk>hidden</thi' }, [thoughtPart('hidden')]],
        [{ content: 'nk> visible' }, [{ text: ' visible' }], 'stop'],
      ]);
    });

    // 【補足】reasoning_content とタグ付き本文の両方に同じ思考が来るプロバイダーがあるため、
    // タグ付き思考が現れたら reasoning_content 側は捨てて二重表示を防ぐ。タグが現れるまでは
    // reasoning_content と本文をバッファし、タグが来なければ終了時にまとめて吐き出す（以下数件）。
    it('should suppress reasoning_content when the same streaming chunk has tagged thinking content', () => {
      const parts = streamParts(
        withTaggedThinkingStreamParser(),
        {
          reasoning_content: 'duplicate reasoning channel',
          content: '<think>tagged reasoning</think>final answer',
        },
        'stop',
      );

      expect(parts).toEqual([
        thoughtPart('tagged reasoning'),
        { text: 'final answer' },
      ]);
    });

    it('should suppress late reasoning_content after streaming tagged thinking content', () => {
      expectSteps(withTaggedThinkingStreamParser(), [
        [
          { content: '<think>tagged reasoning</think>' },
          [thoughtPart('tagged reasoning')],
        ],
        [{ reasoning_content: 'late reasoning' }, []],
      ]);
    });

    it('should suppress buffered reasoning_content when later streaming content has tagged thinking', () => {
      expectSteps(withTaggedThinkingStreamParser(), [
        [{ reasoning_content: 'duplicate reasoning channel' }, []],
        [
          { content: '<think>tagged reasoning</think>' },
          [thoughtPart('tagged reasoning')],
        ],
        [{ content: 'final answer' }, [{ text: 'final answer' }], 'stop'],
      ]);
    });

    it('should flush buffered content before later tagged thinking content', () => {
      expectSteps(withTaggedThinkingStreamParser(), [
        [
          {
            reasoning_content: 'duplicate reasoning channel',
            content: 'early visible ',
          },
          [],
        ],
        [
          { content: '<think>tagged reasoning</think>final answer' },
          [
            { text: 'early visible ' },
            thoughtPart('tagged reasoning'),
            { text: 'final answer' },
          ],
        ],
      ]);
    });

    it('should flush buffered content before current content when reasoning flushes on finish', () => {
      expectSteps(withTaggedThinkingStreamParser(), [
        [{ reasoning_content: 'step 1', content: 'hello ' }, []],
        [
          { content: 'world' },
          [thoughtPart('step 1'), { text: 'hello ' }, { text: 'world' }],
          'stop',
        ],
      ]);
    });

    it('should flush buffered reasoning_content when tagged streaming content has no thinking tags', () => {
      const [, finalParts] = expectSteps(withTaggedThinkingStreamParser(), [
        [
          {
            reasoning_content: 'separate reasoning channel',
            content: 'final ',
          },
          [],
        ],
        [
          { content: 'answer' },
          [
            thoughtPart('separate reasoning channel'),
            { text: 'final ' },
            { text: 'answer' },
          ],
          'stop',
        ],
      ]);

      expect(isOpenAIReasoningThoughtPart(finalParts?.[0] as Part)).toBe(true);
    });

    it('should flush reasoning-only chunks when tagged streaming content has no thinking tags', () => {
      expectSteps(withTaggedThinkingStreamParser(), [
        [{ reasoning_content: 'step 1' }, []],
        [{}, [thoughtPart('step 1')], 'stop'],
      ]);
    });

    it('should flush unclosed streaming thinking content on finish', () => {
      const parts = streamParts(
        withTaggedThinkingStreamParser(),
        { content: 'answer <think>still thinking' },
        'stop',
      );

      expect(parts).toEqual([
        { text: 'answer ' },
        thoughtPart('still thinking'),
      ]);
    });

    /** A Qwen3 tagged-thinking stream that has already emitted reasoning 'step 1'. （reasoning 'step 1' を出力済みの、Qwen3 タグ付き思考のストリーム） */
    const qwen3AfterReasoning = () => {
      const context = withQwen3TaggedThinkingStreamParser();
      streamParts(context, { reasoning_content: 'step 1' });
      return context;
    };

    it('should stream ordinary Qwen3 reasoning and content immediately', () => {
      expectSteps(withQwen3TaggedThinkingStreamParser(), [
        [{ reasoning_content: 'step 1' }, [thoughtPart('step 1')]],
        [{ content: 'answer' }, [{ text: 'answer' }]],
      ]);
    });

    it('should parse a balanced Qwen3 thinking block after reasoning', () => {
      expectSteps(qwen3AfterReasoning(), [
        [{ content: '<thi' }, []],
        [
          { content: 'nking>step 2</thinking>answer' },
          [thoughtPart('step 2'), { text: 'answer' }],
          'stop',
        ],
      ]);
    });

    it('should reject an unclosed Qwen3 thinking block after reasoning', () => {
      const context = qwen3AfterReasoning();

      expectThrowType(
        () => streamParts(context, { content: '<thinking>step 2' }, 'stop'),
        'PROTOCOL_TAG_LEAK',
      );
    });

    // 【補足】Qwen3 向け設定では累積型の再送（同じブロックやスナップショットの再送）を抑制する。
    // 一方、通常のタグ付き解析（eager）では短いブロックの繰り返しは正当なものとして残す（最後のテスト）。
    it('should suppress a replayed short Qwen3 thinking block', () => {
      expectSteps(qwen3AfterReasoning(), [
        [{ content: '<think>x</think>' }, [thoughtPart('x')]],
        [{ content: '<think>x</think>' }, []],
      ]);
    });

    it('should suppress a replayed short Qwen3 thinking opener', () => {
      const context = qwen3AfterReasoning();
      streamParts(context, { content: '<think>' });

      expectSteps(context, [
        [{ content: '<think>' }, []],
        [
          { content: 'x</think>answer' },
          [thoughtPart('x'), { text: 'answer' }],
          'stop',
        ],
      ]);
    });

    it('should suppress a replayed Qwen3 snapshot beyond the detection window', () => {
      const context = qwen3AfterReasoning();
      const block = `<thinking>${'x'.repeat(1200)}</thinking>answer`;
      for (let offset = 0; offset < block.length; offset += 100) {
        streamParts(context, { content: block.slice(offset, offset + 100) });
      }

      expectSteps(context, [
        [{ content: block }, []],
        [{ content: block.slice(0, -1) }, []],
        [{ content: `${block}!` }, [{ text: '!' }]],
      ]);
    });

    it('should preserve repeated short blocks for eager tagged parsing', () => {
      expectSteps(withTaggedThinkingStreamParser(), [
        [{ content: '<think>x</think>' }, [thoughtPart('x')]],
        [{ content: '<think>x</think>' }, [thoughtPart('x')]],
      ]);
    });
  });

  // 【補足】ツール定義（Gemini の functionDeclarations / MCP の parametersJsonSchema）を OpenAI の
  // tools 配列へ変換する処理のテスト。送信用（wire）スキーマはゲートウェイ互換のために緩めることが
  // あるが、その安全性はクライアント側での厳密な引数検証（SchemaValidator.compileStrict が通るか）に
  // 依存する。そのため「ローカル検証できるときだけ緩める」「元スキーマは書き換えない」ことを重点的に確認する。
  describe('convertLlmToolsToOpenAI', () => {
    const toolsOf = (...functionDeclarations: unknown[]) =>
      [{ functionDeclarations }] as Tool[];
    const convertDeclarations = (
      declarations: unknown[],
      schemaFormat?: Parameters<typeof converter.convertLlmToolsToOpenAI>[1],
    ) =>
      converter.convertLlmToolsToOpenAI(toolsOf(...declarations), schemaFormat);
    const declarationsOf = async (
      declarations: unknown[],
      schemaFormat?: Parameters<typeof converter.convertLlmToolsToOpenAI>[1],
    ) =>
      (await convertDeclarations(declarations, schemaFormat)).map(
        ({ function: declaration }) => declaration,
      );
    const paramsOf = async (declaration: unknown) =>
      (await convertDeclarations([declaration]))[0]!.function
        .parameters as Record<string, unknown>;
    const schemaTool = (name: string, parametersJsonSchema: unknown) => ({
      name,
      parametersJsonSchema,
    });
    const closedEmpty = () => ({
      type: 'object',
      properties: {},
      additionalProperties: false,
    });
    /** An expected wire declaration: empty description, `parameters` only when given. （期待される送信用の宣言: description は空、`parameters` は指定されたときだけ含む） */
    const decl = (name: string, parameters?: unknown) => ({
      name,
      description: '',
      ...(parameters === undefined ? {} : { parameters }),
    });

    // 【補足】スキーマの厳密コンパイル結果はキャッシュされ、同じツール定義を何度変換しても
    // compileStrict は 1 回しか呼ばれない（リクエストのたびに Ajv コンパイルするコストを避ける）。
    it('compiles a stable tool schema only once', async () => {
      const tools = toolsOf(
        schemaTool('stable', {
          type: 'object',
          properties: { value: { type: 'string', maxLength: 1999 } },
        }),
      );
      const compileStrict = vi.spyOn(SchemaValidator, 'compileStrict');

      try {
        await converter.convertLlmToolsToOpenAI(tools);
        await converter.convertLlmToolsToOpenAI(tools);
        expect(compileStrict).toHaveBeenCalledTimes(1);
      } finally {
        compileStrict.mockRestore();
      }
    });

    // 【補足】uniqueItems は一部のプロバイダーが関数呼び出しスキーマで受け付けないため送信用から除く。
    // ただし元のスキーマオブジェクトは変更しない（最後の expect）。
    it('removes uniqueItems from function-calling wire schemas', async () => {
      const parametersJsonSchema = {
        type: 'object',
        properties: {
          blockedBy: {
            type: 'array',
            uniqueItems: true,
            items: { type: 'string' },
          },
        },
      };

      const result = await convertDeclarations([
        {
          name: 'todo_write',
          description: 'Update the todo list',
          parametersJsonSchema,
        },
      ]);

      expect(result).toEqual([
        {
          type: 'function',
          function: {
            name: 'todo_write',
            description: 'Update the todo list',
            parameters: {
              type: 'object',
              properties: {
                blockedBy: { type: 'array', items: { type: 'string' } },
              },
            },
          },
        },
      ]);
      expect(parametersJsonSchema.properties.blockedBy.uniqueItems).toBe(true);
    });

    // 【補足】「引数を取らない」と宣言したスキーマで、かつローカル検証できるものだけ parameters を
    // 省略する（最初の 5 件）。制約付き・null 許容・引数について何も言っていない・任意の引数を許す・
    // 未対応のドラフト（2019-09）や語彙（prefixItems）・ローカルスキーマ無しは parameters を残す。
    it('only relaxes grammar constraints backed by local validation', async () => {
      const supportedSchema = closedEmpty();
      const unsupportedSchema = {
        $schema: 'https://json-schema.org/draft/2019-09/schema',
        ...closedEmpty(),
      };
      const unsupportedVocabularySchema = {
        type: 'object',
        properties: { tuple: { type: 'array', prefixItems: [closedEmpty()] } },
      };

      const declarations = await declarationsOf([
        schemaTool('supported', supportedSchema),
        schemaTool('open', { type: 'object', properties: {} }),
        schemaTool('draft_2020', {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          ...closedEmpty(),
        }),
        schemaTool('annotated', {
          type: 'object',
          properties: {},
          title: 'NoArgs',
        }),
        schemaTool('closed', { type: 'object', additionalProperties: false }),
        schemaTool('constrained', {
          type: 'object',
          properties: {},
          minProperties: 1,
        }),
        schemaTool('nullable', { type: ['object', 'null'], properties: {} }),
        // Says nothing about its arguments -- not the same claim as an empty
        // argument list, so it keeps `parameters`.
        // 引数について何も述べていない — 空の引数リストとは主張が異なるので、`parameters` を残す。
        schemaTool('unspecified', { type: 'object' }),
        // Explicitly accepts arguments it does not name; also keeps them.
        // 名前の無い引数を明示的に受け付ける。これも parameters を残す。
        schemaTool('permissive', {
          type: 'object',
          properties: {},
          additionalProperties: true,
        }),
        schemaTool('unsupported', unsupportedSchema),
        schemaTool('unsupported_vocabulary', unsupportedVocabularySchema),
        {
          name: 'without_local_schema',
          parameters: { ...closedEmpty(), type: Type.OBJECT },
        },
      ]);

      expect(declarations).toEqual([
        decl('supported'),
        decl('open'),
        decl('draft_2020'),
        decl('annotated'),
        decl('closed'),
        decl('constrained', { type: 'object', minProperties: 1 }),
        decl('nullable', { type: ['object', 'null'] }),
        decl('unspecified', { type: 'object' }),
        decl('permissive', { type: 'object', additionalProperties: true }),
        decl('unsupported', closedEmpty()),
        decl('unsupported_vocabulary', unsupportedVocabularySchema),
        decl('without_local_schema', closedEmpty()),
      ]);
      expect(JSON.stringify(declarations.slice(0, 5))).not.toContain(
        'parameters',
      );
      expect(supportedSchema).toEqual(closedEmpty());
      expect(unsupportedSchema.$schema).toBe(
        'https://json-schema.org/draft/2019-09/schema',
      );
      expect(
        unsupportedVocabularySchema.properties.tuple.prefixItems[0]
          .additionalProperties,
      ).toBe(false);
    });

    // 【補足】OpenAPI 3.0 形式へ変換する際に patternProperties や dependencies の制約は失われる。
    // その場合は「引数なし」と誤認して parameters を省略してはならない。
    it('does not omit constraints lost during OpenAPI 3.0 conversion', async () => {
      const declarations = await declarationsOf(
        [
          schemaTool('patterned', {
            type: 'object',
            properties: {},
            patternProperties: { '^x': { type: 'string' } },
            additionalProperties: false,
          }),
          schemaTool('dependent', {
            type: 'object',
            properties: {},
            dependencies: { a: ['b'] },
          }),
          schemaTool('nullable', { type: ['object', 'null'], properties: {} }),
        ],
        'openapi_30',
      );

      expect(declarations).toEqual([
        decl('patterned', { type: 'object' }),
        decl('dependent', { type: 'object' }),
        decl('nullable', { type: 'object', nullable: true }),
      ]);
    });

    // 【補足】トップレベルに $id を持つスキーマは converter.ts で canValidateLocally=false 扱いになり、
    // 送信用スキーマの制約（maxLength 等）を緩めずに残す。同じ $id のスキーマが 2 つあっても両方とも
    // 正しく変換されることも確認している（Ajv では同じ $id の重複登録が問題になり得るため【推測】）。
    it('keeps grammar constraints for schemas with a top-level $id', async () => {
      const properties = () => ({ value: { type: 'string', maxLength: 1999 } });
      const makeSchema = () => ({
        $id: 'https://qwen-code.test/shared-tool-schema',
        type: 'object',
        properties: properties(),
      });

      const declarations = await declarationsOf([
        schemaTool('first', makeSchema()),
        schemaTool('second', makeSchema()),
      ]);

      expect(declarations).toEqual(
        ['first', 'second'].map((name) =>
          decl(name, { type: 'object', properties: properties() }),
        ),
      );
    });

    it.each([
      [
        'should convert Gemini tools with parameters field',
        {
          name: 'get_weather',
          description: 'Get weather for a location',
          parameters: {
            type: Type.OBJECT,
            properties: { location: { type: Type.STRING } },
            required: ['location'],
          },
        },
        {
          name: 'get_weather',
          description: 'Get weather for a location',
          parameters: {
            type: 'object',
            properties: { location: { type: 'string' } },
            required: ['location'],
          },
        },
      ],
      [
        // MCP tools carry plain JSON schema (not Gemini types).
        // MCP ツールは（Gemini の Type ではなく）素の JSON Schema を持つ。
        'should convert MCP tools with parametersJsonSchema field',
        {
          name: 'read_file',
          description: 'Read a file from disk',
          parametersJsonSchema: {
            type: 'object',
            properties: { path: { type: 'string' } },
            required: ['path'],
          },
        },
        {
          name: 'read_file',
          description: 'Read a file from disk',
          parameters: {
            type: 'object',
            properties: { path: { type: 'string' } },
            required: ['path'],
          },
        },
      ],
    ])('%s', async (_title, declaration, expected) => {
      const result = await convertDeclarations([declaration]);

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({ type: 'function', function: expected });
    });

    // Regression for #7315: the wire schema must not carry
    // additionalProperties:false on levels with optional properties.
    // OpenAI-compatible gateways promote every property to required, forcing
    // mutually exclusive optional fields (Agent working_dir vs isolation)
    // into every call.
    // #7315 の回帰テスト: 任意プロパティを含む階層の送信用スキーマに additionalProperties:false を
    // 付けてはならない。OpenAI 互換ゲートウェイはすべてのプロパティを必須に格上げするので、
    // 互いに排他的な任意フィールド（Agent の working_dir と isolation）が毎回の呼び出しに強制されてしまう。
    it('relaxes additionalProperties:false for schemas with optional fields', async () => {
      const params = await paramsOf({
        name: 'agent',
        description: 'Launch a new agent',
        parametersJsonSchema: {
          $schema: 'http://json-schema.org/draft-07/schema#',
          type: 'object',
          properties: {
            description: { type: 'string' },
            prompt: { type: 'string' },
            working_dir: { type: 'string' },
            isolation: { type: 'string', enum: ['worktree'] },
          },
          required: ['description', 'prompt'],
          additionalProperties: false,
        },
      });

      expect(params['additionalProperties']).toBeUndefined();
      expect(params['$schema']).toBeUndefined();
      // Required stays exactly as authored — optional fields remain optional.
      // required は定義どおりのまま — 任意フィールドは任意のまま残る。
      expect(params['required']).toEqual(['description', 'prompt']);
    });

    // 【補足】第 3 引数 openUndeclaredObjects=true のときは、additionalProperties が省略された
    // オブジェクト（入れ子の items も含む）に additionalProperties: true を明示する。
    it('makes omitted additionalProperties explicit when asked to open undeclared objects', async () => {
      const [mcp, gemini] = await converter.convertLlmToolsToOpenAI(
        toolsOf(
          schemaTool('structured_output', {
            type: 'object',
            properties: {
              docs: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: { category_id: { type: 'string' } },
                },
              },
            },
          }),
          {
            name: 'gemini_shaped',
            parameters: {
              type: Type.OBJECT,
              properties: { path: { type: Type.STRING } },
            },
          },
        ),
        'auto',
        true,
      );
      const mcpParams = mcp!.function.parameters as {
        additionalProperties?: unknown;
        properties: { docs: { items: { additionalProperties?: unknown } } };
      };

      expect(mcpParams.additionalProperties).toBe(true);
      expect(mcpParams.properties.docs.items.additionalProperties).toBe(true);
      expect(
        (gemini!.function.parameters as Record<string, unknown>)[
          'additionalProperties'
        ],
      ).toBe(true);
    });

    it('keeps additionalProperties:false when every property is required', async () => {
      const params = await paramsOf({
        name: 'strict_tool',
        description: 'All fields required',
        parametersJsonSchema: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
          additionalProperties: false,
        },
      });

      expect(params['additionalProperties']).toBe(false);
    });

    // 【補足】CallableTool（tool() を呼んで定義を非同期に取得するツール）も await して変換する。
    it('should handle CallableTool by resolving tool function', async () => {
      const callableTools = [
        {
          tool: async () =>
            toolsOf({
              name: 'dynamic_tool',
              description: 'A dynamically resolved tool',
              parameters: { type: Type.OBJECT, properties: {} },
            })[0],
        },
      ] as CallableTool[];

      const result = await converter.convertLlmToolsToOpenAI(callableTools);

      expect(result).toHaveLength(1);
      expect(result[0].function.name).toBe('dynamic_tool');
    });

    it('should preserve functions without description and skip functions without name', async () => {
      const result = await convertDeclarations([
        { name: 'valid_tool', description: 'A valid tool' },
        { name: 'missing_description' },
        { description: 'Missing name' },
      ]);

      expect(result).toHaveLength(2);
      expect(result[0].function.name).toBe('valid_tool');
      expect(result[0].function.description).toBe('A valid tool');
      expect(result[1].function.name).toBe('missing_description');
      expect(result[1].function.description).toBe('');
    });

    it('should handle tools without functionDeclarations', async () => {
      const emptyTools: Tool[] = [{} as Tool, { functionDeclarations: [] }];

      const result = await converter.convertLlmToolsToOpenAI(emptyTools);

      expect(result).toHaveLength(0);
    });

    it('should handle functions without parameters', async () => {
      const result = await convertDeclarations([
        { name: 'no_params_tool', description: 'A tool without parameters' },
      ]);

      expect(result).toHaveLength(1);
      expect(result[0].function.parameters).toBeUndefined();
    });

    it('should not mutate original parametersJsonSchema', async () => {
      const originalSchema = {
        type: 'object',
        properties: { foo: { type: 'string' } },
      };

      const result = await convertDeclarations([
        {
          name: 'test_tool',
          description: 'Test tool',
          parametersJsonSchema: originalSchema,
        },
      ]);

      expect(result[0].function.parameters).not.toBe(originalSchema);
      expect(result[0].function.parameters).toEqual(originalSchema);
    });
  });

  // 【補足】Gemini 形式のパラメータスキーマ（型名が 'OBJECT' などの大文字、数値制約が文字列のことがある）を
  // OpenAI 向けの JSON Schema（小文字の型名、数値の制約）へ変換する関数のテスト。
  describe('convertLlmToolParametersToOpenAI', () => {
    const convertedProperties = (
      properties: Record<string, unknown>,
      type = 'object',
    ) =>
      converter.convertLlmToolParametersToOpenAI({ type, properties })?.[
        'properties'
      ] as Record<string, unknown> | undefined;

    it('should convert type names to lowercase', () => {
      const result = converter.convertLlmToolParametersToOpenAI({
        type: 'OBJECT',
        properties: {
          count: { type: 'INTEGER' },
          amount: { type: 'NUMBER' },
          name: { type: 'STRING' },
        },
      });

      expect(result).toEqual({
        type: 'object',
        properties: {
          count: { type: 'integer' },
          amount: { type: 'number' },
          name: { type: 'string' },
        },
      });
    });

    it('converts subschemas of properties named after schema keywords', () => {
      // A tool can declare a parameter literally called `maximum` or
      // `minItems`. Those are property NAMES, not constraints, so their
      // subschemas must still be converted like any other property.
      // ツールは `maximum` や `minItems` という名前のパラメータを宣言することがある。それらは制約ではなく
      // プロパティの「名前」なので、そのサブスキーマも他のプロパティと同様に変換しなければならない。
      const properties = convertedProperties(
        {
          maximum: {
            type: 'INTEGER',
            description: 'upper bound',
            minimum: '5',
          },
          minItems: { type: 'STRING' },
          normalProp: { type: 'STRING' },
        },
        'OBJECT',
      );

      expect(properties?.['maximum']).toEqual({
        type: 'integer',
        description: 'upper bound',
        minimum: 5,
      });
      expect(properties?.['minItems']).toEqual({ type: 'string' });
      expect(properties?.['normalProp']).toEqual({ type: 'string' });
    });

    // 【補足】文字列で書かれた数値制約を数値に、長さ制約を整数に変換する。整数として解釈できない
    // 値（'1.5' や空白、'10px'）は切り捨てて誤った制約にしないよう、元の値のまま残す。
    it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
      [
        'should convert string numeric constraints to numbers',
        {
          value: {
            type: 'number',
            minimum: '0',
            maximum: '100',
            multipleOf: '0.5',
          },
        },
        {
          value: { type: 'number', minimum: 0, maximum: 100, multipleOf: 0.5 },
        },
      ],
      [
        'should convert string length constraints to integers',
        {
          text: { type: 'string', minLength: '1', maxLength: '100' },
          items: { type: 'array', minItems: '0', maxItems: '10' },
        },
        {
          text: { type: 'string', minLength: 1, maxLength: 100 },
          items: { type: 'array', minItems: 0, maxItems: 10 },
        },
      ],
      [
        'should not truncate non-integer length constraints',
        {
          text: { type: 'string', minLength: '1.5', maxLength: '   ' },
          items: { type: 'array', minItems: '10px', maxItems: '1.5' },
        },
        {
          text: { type: 'string', minLength: '1.5', maxLength: '   ' },
          items: { type: 'array', minItems: '10px', maxItems: '1.5' },
        },
      ],
    ])('%s', (_title, input, expected) => {
      const properties = convertedProperties(input);

      for (const [name, schema] of Object.entries(expected)) {
        expect(properties?.[name]).toEqual(schema);
      }
    });

    it('should handle nested objects', () => {
      const nested = convertedProperties({
        nested: {
          type: 'object',
          properties: { deep: { type: 'INTEGER', minimum: '0' } },
        },
      })?.['nested'] as { properties?: Record<string, unknown> } | undefined;

      expect(nested?.properties?.['deep']).toEqual({
        type: 'integer',
        minimum: 0,
      });
    });

    it('should handle arrays', () => {
      const result = converter.convertLlmToolParametersToOpenAI({
        type: 'array',
        items: { type: 'INTEGER' },
      });

      expect(result).toEqual({ type: 'array', items: { type: 'integer' } });
    });

    it('should return undefined for null or non-object input', () => {
      expect(
        converter.convertLlmToolParametersToOpenAI(
          null as unknown as Record<string, unknown>,
        ),
      ).toBeNull();
      expect(
        converter.convertLlmToolParametersToOpenAI(
          undefined as unknown as Record<string, unknown>,
        ),
      ).toBeUndefined();
    });

    it('should not mutate the original parameters', () => {
      const original = {
        type: 'OBJECT',
        properties: { count: { type: 'INTEGER' } },
      };
      const originalCopy = JSON.parse(JSON.stringify(original));

      converter.convertLlmToolParametersToOpenAI(original);

      expect(original).toEqual(originalCopy);
    });
  });

  // 【補足】Responses API 形式の履歴（思考 → 説明テキスト → 関数呼び出し、を 2 回繰り返す
  // 「インターリーブ」な assistant ターン）を Chat Completions 形式で再送する場合の変換を検証する。
  // - 思考ごとに assistant メッセージを分け、ツール呼び出しは最後の assistant にまとめて付ける
  //   （tool メッセージが tool_calls を持つ assistant の直後に連続して並ぶ必要があるため）
  // - Responses API 専用の暗号化された思考（encrypted_content）を Chat 側に漏らさない
  // - 入力の request を書き換えず、後で Responses 形式に変換したときの結果も変わらない
  // describe.each で、孤立呼び出しの掃除（cleanOrphanToolCalls）の有効・無効の両方で同じ結果になることを確認する。
  describe.each([true, false])(
    'interleaved assistant replay (clean orphan calls: %s)',
    (cleanOrphanToolCalls) => {
      it.each([
        'one model entry',
        'consecutive model entries',
        'reasoning between calls',
      ])('preserves segments and a complete tool batch for %s', (shape) => {
        const withText = shape !== 'reasoning between calls';
        const episode = (index: number): ResponsesTextPart[] => [
          {
            thought: true,
            text: `R${index}`,
            thoughtSignature: JSON.stringify({
              id: `rs_${index}`,
              encrypted_content: `ciphertext_${index}`,
            }),
          },
          ...(withText
            ? [
                {
                  text: `M${index}`,
                  responsesMessage: {
                    id: `msg_${index}`,
                    phase: 'commentary' as const,
                  },
                },
              ]
            : []),
          {
            functionCall: {
              id: `call_${index}`,
              name: 'read_file',
              args: { path: `${index}.txt` },
            },
          },
        ];
        const request: GenerateContentParameters = {
          model: 'test-model',
          contents: [
            ...(shape === 'consecutive model entries'
              ? [
                  { role: 'model', parts: episode(1) },
                  { role: 'model', parts: episode(2) },
                ]
              : [{ role: 'model', parts: [...episode(1), ...episode(2)] }]),
            {
              role: 'user',
              parts: [1, 2].map((index) => ({
                functionResponse: {
                  id: `call_${index}`,
                  name: 'read_file',
                  response: { output: `result_${index}` },
                },
              })),
            },
          ],
        };
        const original = structuredClone(request);
        const nativeBefore = convertGeminiContentsToResponsesInput(request);
        const messages = converter.convertLlmRequestToOpenAI(
          request,
          requestContext,
          { cleanOrphanToolCalls },
        );
        expect(messages).toMatchObject([
          {
            role: 'assistant',
            reasoning_content: 'R1',
            content: withText ? 'M1' : '',
          },
          {
            role: 'assistant',
            reasoning_content: 'R2',
            content: withText ? 'M2' : '',
            tool_calls: [
              {
                id: 'call_1',
                function: { name: 'read_file', arguments: '{"path":"1.txt"}' },
              },
              {
                id: 'call_2',
                function: { name: 'read_file', arguments: '{"path":"2.txt"}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'call_1' },
          { role: 'tool', tool_call_id: 'call_2' },
        ]);
        expect(messages[0]).not.toHaveProperty('tool_calls');
        expect(JSON.stringify(messages)).not.toContain('ciphertext_');
        expect(request).toEqual(original);
        const nativeAfter = convertGeminiContentsToResponsesInput(request);
        expect(nativeAfter).toEqual(nativeBefore);
        expect(
          nativeAfter.input.filter((item) => item.type === 'reasoning'),
        ).toEqual([
          {
            type: 'reasoning',
            id: 'rs_1',
            encrypted_content: 'ciphertext_1',
            summary: [{ type: 'summary_text', text: 'R1' }],
          },
          {
            type: 'reasoning',
            id: 'rs_2',
            encrypted_content: 'ciphertext_2',
            summary: [{ type: 'summary_text', text: 'R2' }],
          },
        ]);
      });
    },
  );

  // 【補足】連続する assistant メッセージの正規化（結合）を検証する。思考（reasoning）を持つターン同士は
  // 思考と本文の対応を保つため結合しないが、本文だけの連続ターンは 1 つに結合する。
  // ツール呼び出しを挟む場合や、user メッセージで区切られている場合は結合しない。
  describe('normalizeAssistantMessages', () => {
    /** Converts `contents` and expects them merged into a single message. （`contents` を変換し、1 つのメッセージに結合されることを期待する） */
    const mergeAll = (...contents: Content[]) => {
      const messages = toMessages(...contents);
      expect(messages).toHaveLength(1);
      return messages[0];
    };

    it('should preserve reasoning and text order across consecutive assistant turns', () => {
      const messages = toMessages(
        content('model', thoughtPart('First reasoning.'), {
          text: 'First answer.',
        }),
        content('model', thoughtPart('Second reasoning.'), {
          text: 'Second answer.',
        }),
      );

      expect(messages).toEqual([
        {
          role: 'assistant',
          reasoning_content: 'First reasoning.',
          content: 'First answer.',
        },
        {
          role: 'assistant',
          reasoning_content: 'Second reasoning.',
          content: 'Second answer.',
        },
      ]);
    });

    it.each<[string, Content[], string]>([
      [
        'should merge two consecutive assistant messages with string content',
        [modelText('First part'), modelText('Second part')],
        'First partSecond part',
      ],
      [
        'should merge multiple consecutive assistant messages',
        [modelText('Part 1'), modelText('Part 2'), modelText('Part 3')],
        'Part 1Part 2Part 3',
      ],
      [
        'should handle merging when one message has array content and another has string',
        [modelText('Text part'), modelText('Another text')],
        'Text partAnother text',
      ],
      [
        // Empty messages should be filtered out
        // 空のメッセージは除外されるべき
        'should merge empty content correctly',
        [modelText('First'), content('model'), modelText('Second')],
        'FirstSecond',
      ],
    ])('%s', (_title, contents, text) => {
      const merged = mergeAll(...contents);

      expect(merged.role).toBe('assistant');
      expect(merged.content).toBe(text);
    });

    it('should merge tool_calls from consecutive assistant messages', () => {
      const messages = converter.convertLlmRequestToOpenAI(
        req(
          ...exchange('call_1', 'tool_1', { output: 'result_1' }),
          ...exchange('call_2', 'tool_2', { output: 'result_2' }),
        ),
        requestContext,
        { cleanOrphanToolCalls: false },
      );

      expect(messages).toHaveLength(4);
      expect(messages[0].role).toBe('assistant');
      expect(messages[1].role).toBe('tool');
      expect(messages[2].role).toBe('assistant');
      expect(messages[3].role).toBe('tool');
    });

    it('should not merge assistant messages separated by user messages', () => {
      const messages = toMessages(
        modelText('First assistant'),
        userText('User message'),
        modelText('Second assistant'),
      );

      expect(messages).toHaveLength(3);
      expect(messages[0].role).toBe('assistant');
      expect(messages[1].role).toBe('user');
      expect(messages[2].role).toBe('assistant');
    });
  });
});

// 【補足】画像パートの detail（OpenAI の画像解像度ヒント 'low' / 'high'）を、RequestContext の
// imageDetail が設定されたときだけ付け、未設定ならサーバー任せ（detail を付けない）にすることを確認する。
describe('image detail', () => {
  const imagePart = (ctx: RequestContext) => {
    const messages = OpenAIContentConverter.convertLlmRequestToOpenAI(
      req(content('user', inline('image/png', 'aGVsbG8='))),
      ctx,
    );
    return partOf(wireParts(byRole(messages, 'user')[0]), 'image_url');
  };

  it('injects detail when imageDetail is set', () => {
    expect(
      imagePart({ ...baseRequestContext(), imageDetail: 'low' })?.image_url
        ?.detail,
    ).toBe('low');
    expect(
      imagePart({ ...baseRequestContext(), imageDetail: 'high' })?.image_url
        ?.detail,
    ).toBe('high');
  });

  it('omits detail by default (server decides)', () => {
    expect(imagePart(baseRequestContext())?.image_url).not.toHaveProperty(
      'detail',
    );
  });
});

describe('MCP tool result end-to-end through OpenAI converter (issue #1520)', () => {
  // End-to-end regression tests for https://github.com/QwenLM/qwen-code/issues/1520.
  // Simulates transformMcpContentToParts → convertToFunctionResponse → OpenAI
  // converter and verifies multi-part MCP results land in the OpenAI tool
  // message, with no content leaking into user messages.
  //
  // 日本語
  // https://github.com/QwenLM/qwen-code/issues/1520 のエンドツーエンド回帰テスト。
  // transformMcpContentToParts → convertToFunctionResponse → OpenAI converter の流れを模擬し、
  // 複数パートからなる MCP の結果が OpenAI の tool メッセージに入り、user メッセージへ内容が漏れないことを確認する。
  // 【補足】上の 'MCP multi-part tool results' は converter 単体の入力を手書きしているのに対し、
  // こちらは本物の convertToFunctionResponse（../coreToolScheduler.ts）を通している点が異なる。
  /**
   * Wraps what transformMcpContentToParts returned via convertToFunctionResponse,
   * converts the call + result history, and checks there is exactly one tool
   * message (array content) and no user message.
   *
   * 日本語
   * transformMcpContentToParts が返したものを convertToFunctionResponse で包み、呼び出しと結果の
   * 履歴を変換して、tool メッセージがちょうど 1 つ（content は配列）で user メッセージが無いことを確認する。
   */
  const convertMcpResult = (
    toolName: string,
    callId: string,
    args: Record<string, unknown>,
    mcpTransformedParts: Part[],
  ) => {
    const messages = OpenAIContentConverter.convertLlmRequestToOpenAI(
      req(
        content('model', fnCall(toolName, args, callId)),
        content(
          'user',
          ...convertToFunctionResponse(toolName, callId, mcpTransformedParts),
        ),
      ),
      baseRequestContext(),
    );
    const toolMessages = byRole(messages, 'tool');

    expect(toolMessages).toHaveLength(1);
    expect(byRole(messages, 'user')).toHaveLength(0);
    expect(Array.isArray(toolMessages[0].content)).toBe(true);
    return {
      messages,
      toolMsg: toolMessages[0],
      contentArray: wireParts(toolMessages[0]),
    };
  };

  it('should preserve MCP multi-text content in tool message (not leak to user message)', () => {
    // A Figma tool returning code + instructions as two text blocks.
    // コードと指示を 2 つのテキストブロックとして返す Figma ツール。
    const { messages, toolMsg, contentArray } = convertMcpResult(
      'figma_get_code',
      'call_figma_1',
      { nodeId: '38:521' },
      [
        { text: '<div data-node-id="38:521"><h1>Welcome</h1></div>' },
        {
          text: 'SUPER CRITICAL: Convert the React+Tailwind code to match the target stack.',
        },
      ],
    );

    expect(byRole(messages, 'assistant')).toHaveLength(1);
    expect(toolMsg).toMatchObject(toolReply('call_figma_1'));
    const toolTexts = textsOf(contentArray);
    expect(toolTexts).toHaveLength(1);
    expect(toolTexts[0]).toContain('data-node-id');
    expect(toolTexts[0]).toContain('SUPER CRITICAL');
  });

  it('should preserve MCP text+image content in tool message', () => {
    // MCP tool returning a text description + image (e.g. get_screenshot).
    // テキストの説明と画像を返す MCP ツール（例: get_screenshot）。
    const { contentArray } = convertMcpResult(
      'figma_get_screenshot',
      'call_figma_2',
      { nodeId: '38:521' },
      [
        {
          text: "[Tool 'figma' provided the following image data with mime-type: image/png]",
        },
        inline('image/png', 'iVBORw0KGgo='),
      ],
    );

    expectTextThenPng(contentArray, 'image data');
  });

  it('should work correctly when MCP tool returns a single text part', () => {
    // Single text part — the control case that has always worked
    // 単一のテキストパート — 以前から問題なく動いていた対照ケース
    const { contentArray } = convertMcpResult(
      'mcp_tool',
      'call_mcp_single',
      {},
      [{ text: 'Single text response from MCP tool' }],
    );

    const toolTexts = textsOf(contentArray);
    expect(toolTexts).toHaveLength(1);
    expect(toolTexts[0]).toBe('Single text response from MCP tool');
  });

  it('should preserve MCP multi-text + multi-image content in tool message', () => {
    const { toolMsg, contentArray } = convertMcpResult(
      'mcp__pencil__get_screenshot',
      'call_pencil_1',
      { nodeId: 'vHOGa' },
      [
        { text: 'Here is the design mockup:' },
        {
          text: "[Tool 'pencil' provided the following image data with mime-type: image/png]",
        },
        inline('image/png', 'screenshotBase64Data'),
        { text: 'And here are the node details...' },
      ],
    );

    expect(toolMsg).toMatchObject(toolReply('call_pencil_1'));
    // All text joined into one part, then the image.
    // テキストはすべて 1 つのパートに結合され、その後に画像が続く。
    expectTextThenPng(
      contentArray,
      'design mockup',
      'image data',
      'node details',
    );
  });
});

// 【補足】ストリーミング中のツール呼び出しに関する 2 つの機能を検証する:
// 1. ツール準備メタデータ（tool preparation）: 関数名と ID が判明した最初のチャンクで「これから
//    この呼び出しが来る」ことを通知する（../tool-call-preparation.ts の getToolCallPreparations で取り出し、
//    ../turn.ts が ToolCallPreparation イベントにして UI の「ツール準備中」表示などに使う）
// 2. 打ち切り検出: 引数 JSON が閉じていないまま終わった場合、プロバイダーが 'stop' と言っても
//    出力上限による打ち切り（MAX_TOKENS）とみなす。ただし usage（completion_tokens が出力上限の
//    50% 未満）が打ち切りを否定する場合は上書きしない（#12970）。打ち切り判定は下流の
//    スケジューラーが「途中まで修復したファイル書き込みを拒否する」ガードに使う重要な情報。
describe('Truncated tool call detection in streaming', () => {
  const converter = OpenAIContentConverter;

  function createStreamingRequestContext(model = 'test-model'): RequestContext {
    return {
      model,
      modalities: {},
      startTime: 0,
      toolCallParser: new StreamingToolCallParser(),
    };
  }

  /** Sends one chunk carrying a single index-0 tool-call delta. （index 0 のツール呼び出しデルタを 1 つだけ含むチャンクを送る） */
  const sendToolDelta = (
    ctx: RequestContext,
    toolCall: Record<string, unknown>,
  ) =>
    converter.convertOpenAIChunkToLlm(
      openAIStreamChunk({ tool_calls: [{ index: 0, ...toolCall }] }),
      ctx,
    );

  /**
   * Helper: feed streaming chunks then a final chunk with finish_reason,
   * and return the Gemini response for the final chunk.
   *
   * 日本語
   * ヘルパー: ストリーミングのチャンクを流した後、finish_reason 付きの最後のチャンクを流し、
   * 最後のチャンクに対する Gemini 形式のレスポンスを返す。
   */
  function feedToolCallChunks(
    conv: typeof OpenAIContentConverter,
    toolCallChunks: Array<{
      index: number;
      id?: string;
      name?: string;
      arguments: string;
    }>,
    finishReason: string,
    options?: {
      usage?: OpenAI.Chat.ChatCompletionChunk['usage'];
      maxOutputTokens?: number;
      /**
       * Receives the live stream context so a test can inspect state the
       * converter parks on it for the pipeline to settle later.
       *
       * 日本語
       * 生きているストリームのコンテキストを受け取る。converter がパイプラインに後で決着させるために
       * コンテキストへ置いておく状態を、テストが調べられるようにするため。
       */
      captureContext?: (ctx: RequestContext) => void;
    },
  ) {
    // One stream-local context covers every chunk of this simulated stream.
    // この模擬ストリームの全チャンクを、ストリームごとの 1 つのコンテキストで扱う。
    const ctx = createStreamingRequestContext();
    if (options?.maxOutputTokens !== undefined) {
      ctx.maxOutputTokens = options.maxOutputTokens;
    }
    options?.captureContext?.(ctx);

    // Feed argument chunks (no finish_reason yet)
    // 引数のチャンクを流す（まだ finish_reason は無い）
    for (const tc of toolCallChunks) {
      conv.convertOpenAIChunkToLlm(
        {
          object: 'chat.completion.chunk',
          id: 'chunk-stream',
          created: 100,
          model: 'test-model',
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: tc.index,
                    id: tc.id,
                    type: 'function' as const,
                    function: {
                      name: tc.name,
                      arguments: tc.arguments,
                    },
                  },
                ],
              },
              finish_reason: null,
              logprobs: null,
            },
          ],
        } as unknown as OpenAI.Chat.ChatCompletionChunk,
        ctx,
      );
    }

    // Final chunk with finish_reason
    // finish_reason 付きの最後のチャンク
    return conv.convertOpenAIChunkToLlm(
      {
        object: 'chat.completion.chunk',
        id: 'chunk-final',
        created: 101,
        model: 'test-model',
        choices: [
          {
            index: 0,
            delta: {},
            finish_reason: finishReason,
            logprobs: null,
          },
        ],
        usage: options?.usage,
      } as unknown as OpenAI.Chat.ChatCompletionChunk,
      ctx,
    );
  }

  const finish = (ctx: RequestContext, finishReason = 'tool_calls') =>
    converter.convertOpenAIChunkToLlm(openAIStreamChunk({}, finishReason), ctx);

  /**
   * Streams one write_file call (call_1) with `args`, then a final chunk with
   * `finishReason`; returns the Gemini response for the final chunk.
   *
   * 日本語
   * `args` を引数とする write_file 呼び出し（call_1）を 1 つ流し、続いて `finishReason` 付きの
   * 最後のチャンクを流す。最後のチャンクに対する Gemini 形式のレスポンスを返す。
   */
  function feedWriteFileCall(args: string, finishReason: string) {
    const ctx = createStreamingRequestContext();
    sendToolDelta(ctx, {
      id: 'call_1',
      function: { name: 'write_file', arguments: args },
    });
    return finish(ctx, finishReason);
  }

  // 【補足】準備メタデータは名前と ID が揃った最初のチャンクで 1 回だけ出し、関数呼び出し本体
  // （functionCalls）は終了チャンクでまとめて出す。再送された開始チャンクでは重複して出さない。
  it('emits tool preparation metadata before the complete function call', () => {
    const context = createStreamingRequestContext();
    const opener = sendToolDelta(context, {
      id: 'call-1',
      function: { name: 'read_file', arguments: '' },
    });
    const args = sendToolDelta(context, {
      function: { arguments: '{"file_path":"a.sql"}' },
    });
    const finishResponse = finish(context);

    expect(getToolCallPreparations(opener)).toEqual([
      { callId: 'call-1', toolName: 'read_file' },
    ]);
    expect(getToolCallPreparations(args)).toEqual([]);
    expect(getToolCallPreparations(finishResponse)).toEqual([]);
    expect(opener.functionCalls).toBeUndefined();
    expect(finishResponse.functionCalls).toEqual([
      { id: 'call-1', name: 'read_file', args: { file_path: 'a.sql' } },
    ]);
  });

  it('does not duplicate tool preparation metadata for a replayed opener', () => {
    const context = createStreamingRequestContext();
    const opener = {
      id: 'call-1',
      function: { name: 'read_file', arguments: '' },
    };

    const first = sendToolDelta(context, opener);
    const replay = sendToolDelta(context, opener);

    expect(getToolCallPreparations(first)).toEqual([
      { callId: 'call-1', toolName: 'read_file' },
    ]);
    expect(getToolCallPreparations(replay)).toEqual([]);
  });

  // 【補足】すべて index 0 で届くが、ID と名前が別々のチャンクに分かれて届くケース。パーサーは
  // 新しい ID や名前の到来で別の呼び出しとみなして内部 index を振り直し（remap）、ID と名前の両方が
  // 揃った時点でその呼び出しの準備メタデータを出す。
  it('emits preparation after split identity deltas using the remapped parser index', () => {
    const context = createStreamingRequestContext();
    const responses = [
      {
        id: 'call-1',
        function: { name: 'read_file', arguments: '{"file_path":"a.sql"}' },
      },
      { id: 'call-2' },
      { function: { name: 'write_file', arguments: '{"file_path":"b.sql"}' } },
      { function: { name: 'delete_file', arguments: '' } },
      { function: { arguments: '{"file_path":"c.sql"}' } },
      { id: 'call-3' },
    ].map((toolCall) => sendToolDelta(context, toolCall));
    const finishResponse = finish(context);

    // [firstCall, secondCallId, secondCallName, thirdCallName,
    //  thirdCallArguments, thirdCallId]
    // [1 つ目の呼び出し, 2 つ目の ID, 2 つ目の名前, 3 つ目の名前, 3 つ目の引数, 3 つ目の ID] の順
    expectEach(responses.map(getToolCallPreparations), [
      [{ callId: 'call-1', toolName: 'read_file' }],
      [],
      [{ callId: 'call-2', toolName: 'write_file' }],
      [],
      [],
      [{ callId: 'call-3', toolName: 'delete_file' }],
    ]);
    for (const response of responses) {
      expect(response.functionCalls).toBeUndefined();
    }
    expect(finishResponse.functionCalls).toEqual([
      { id: 'call-1', name: 'read_file', args: { file_path: 'a.sql' } },
      { id: 'call-2', name: 'write_file', args: { file_path: 'b.sql' } },
      { id: 'call-3', name: 'delete_file', args: { file_path: 'c.sql' } },
    ]);
  });

  it.each([
    {
      label: 'call ID is missing',
      toolCall: {
        index: 0,
        type: 'function' as const,
        function: { name: 'read_file', arguments: '' },
      },
    },
    {
      label: 'tool name is missing',
      toolCall: {
        index: 0,
        id: 'call-1',
        type: 'function' as const,
        function: { arguments: '' },
      },
    },
  ])('does not emit tool preparation metadata when $label', ({ toolCall }) => {
    const response = sendToolDelta(createStreamingRequestContext(), toolCall);

    expect(getToolCallPreparations(response)).toEqual([]);
  });

  it.each([
    [
      // write_file truncated mid-JSON (no closing brace or content field).
      // JSON の途中で切れた write_file（閉じ括弧も content フィールドも無い）。
      'should override finishReason to MAX_TOKENS when tool call JSON is truncated and provider reports "stop"',
      '{"file_path": "/tmp/test.cpp"',
      'stop',
      FinishReason.MAX_TOKENS,
    ],
    [
      // Truncated mid-string.
      // 文字列の途中で切れている。
      'should override finishReason to MAX_TOKENS when provider reports "tool_calls" but JSON is truncated',
      '{"file_path": "/tmp/test.cpp", "content": "partial content',
      'tool_calls',
      FinishReason.MAX_TOKENS,
    ],
    [
      'should preserve finishReason STOP when tool call JSON is complete',
      '{"file_path": "/tmp/test.cpp", "content": "hello"}',
      'stop',
      FinishReason.STOP,
    ],
    [
      'should preserve finishReason MAX_TOKENS when provider already reports "length"',
      '{"file_path": "/tmp/test.cpp"',
      'length',
      FinishReason.MAX_TOKENS,
    ],
  ])('%s', (_title, args, finishReason, expected) => {
    const result = feedWriteFileCall(args, finishReason);

    expect(result.candidates?.[0]?.finishReason).toBe(expected);
  });

  // 【補足】打ち切られていても、閉じ括弧を補うなどで修復した関数呼び出しは出力する（捨てない）。
  it('should still emit the (repaired) function call even when truncated', () => {
    const result = feedWriteFileCall('{"file_path": "/tmp/test.cpp"', 'stop');

    const call = (partsOf(result) ?? []).find((p: Part) => p.functionCall);
    expect(call).toBeDefined();
    expect(call?.functionCall?.name).toBe('write_file');
    expect(call?.functionCall?.args).toEqual({ file_path: '/tmp/test.cpp' });
  });

  it('should detect truncation with multi-chunk streaming arguments', () => {
    // Arguments arrive in several small chunks like real streaming; the final
    // chunk says "stop" while the JSON is still incomplete.
    // 実際のストリーミングと同様に引数が小さなチャンクに分かれて届き、JSON がまだ不完全なのに
    // 最後のチャンクは "stop" と言っている。
    const ctx = createStreamingRequestContext();
    sendToolDelta(ctx, {
      id: 'call_1',
      type: 'function' as const,
      function: { name: 'write_file', arguments: '{"file_' },
    });
    sendToolDelta(ctx, {
      function: { arguments: 'path": "/tmp/f.txt", "conten' },
    });
    const result = finish(ctx, 'stop');

    expect(result.candidates?.[0]?.finishReason).toBe(FinishReason.MAX_TOKENS);
  });

  it('should not override finishReason when usage disproves truncation (fused tool-call arguments)', () => {
    // Issue #12970: the provider fused two intended read_file calls into one
    // argument bag and the streamed JSON is missing the final closing brace,
    // so the parser flags the call incomplete. Usage (185 completion tokens
    // against an 8192 output budget) proves the response was NOT cut by
    // max_tokens, so the brace-depth heuristic must not rewrite the
    // provider's finish_reason to "length" — downstream that misdiagnosis
    // appends the truncation guidance to the schema-validation error and
    // sends the model into futile identical retries.
    //
    // 日本語
    // Issue #12970: プロバイダーが本来 2 回の read_file 呼び出しのつもりだったものを 1 つの引数の束に
    // 融合し、ストリームされた JSON は最後の閉じ括弧を欠いていたので、パーサーは呼び出しを不完全と判定する。
    // usage（出力予算 8192 に対して completion_tokens は 185）が、応答は max_tokens で切られたのでは「ない」
    // ことを証明しているので、括弧の深さによるヒューリスティックでプロバイダーの finish_reason を "length" に
    // 書き換えてはならない — 下流ではこの誤診断が、スキーマ検証エラーに打ち切り時の案内を付け足し、
    // モデルを同じ内容の無駄な再試行に追い込んでしまう。
    const result = feedToolCallChunks(
      converter,
      [
        {
          index: 0,
          id: 'call_1',
          name: 'read_file',
          arguments:
            '{"file_path": "/tmp/ad01.yml", "limit": {"file_path": "/tmp/node01.yml", "limit": null}',
          // Fused second call's argument bag; missing the final closing brace.
          // 2 つ目の呼び出しの引数の束が融合しており、最後の閉じ括弧が欠けている。
        },
      ],
      'stop',
      {
        usage: {
          prompt_tokens: 252811,
          completion_tokens: 185,
          total_tokens: 252996,
        },
        maxOutputTokens: 8192,
      },
    );

    // The repaired call is still emitted so downstream schema validation can
    // report the real parameter error...
    // 修復した呼び出しは引き続き出力されるので、下流のスキーマ検証が本当のパラメータエラーを報告できる…
    const parts = result.candidates?.[0]?.content?.parts ?? [];
    const fnCall = parts.find((p: Part) => p.functionCall);
    expect(fnCall?.functionCall?.name).toBe('read_file');
    expect(fnCall?.functionCall?.args).toEqual({
      file_path: '/tmp/ad01.yml',
      limit: { file_path: '/tmp/node01.yml', limit: null },
    });
    // ...but without the truncation misdiagnosis: turn.ts only flags
    // wasOutputTruncated on MAX_TOKENS, so STOP here is what keeps the
    // scheduler from appending the max_tokens note to the validation error.
    // …ただし打ち切りの誤診断は無しで: turn.ts は MAX_TOKENS のときだけ wasOutputTruncated を立てるので、
    // ここで STOP のままにすることが、スケジューラーが検証エラーに max_tokens の注記を付け足すのを防ぐ。
    expect(result.candidates?.[0]?.finishReason).toBe(FinishReason.STOP);
    // Withdrawing the diagnosis must not withdraw the data-loss guard: the
    // arguments really did arrive unterminated, so the call is still marked
    // and the scheduler still refuses to let a repaired partial file write
    // through (it just words the refusal by the real cause).
    // 診断を取り下げても、データ損失のガードまで取り下げてはならない: 引数は実際に閉じられないまま
    // 届いたので、呼び出しには引き続き印が付き、スケジューラーは修復された不完全なファイル書き込みを
    // 通さない（拒否の文言を本当の原因に合わせるだけ）。
    expect(toolCallArgumentsWereIncomplete(fnCall!.functionCall!)).toBe(true);
  });

  it('should still override finishReason to MAX_TOKENS when usage corroborates truncation', () => {
    // Genuine truncation (#4964 must not regress): completion_tokens reached
    // the output budget, so the incomplete JSON really was cut by the limit
    // even though the provider reported "stop".
    // 本物の打ち切り（#4964 を退行させてはならない）: completion_tokens が出力予算に達しているので、
    // プロバイダーが "stop" と報告していても、不完全な JSON は実際に上限で切られたものである。
    const result = feedToolCallChunks(
      converter,
      [
        {
          index: 0,
          id: 'call_1',
          name: 'write_file',
          arguments: '{"file_path": "/tmp/test.cpp"',
        },
      ],
      'stop',
      {
        usage: {
          prompt_tokens: 100,
          completion_tokens: 8192,
          total_tokens: 8292,
        },
        maxOutputTokens: 8192,
      },
    );

    expect(result.candidates?.[0]?.finishReason).toBe(FinishReason.MAX_TOKENS);
  });

  it('should keep the legacy override when the output ceiling is unknown', () => {
    // Without a known output budget the usage check is inconclusive; keep
    // inferring truncation from brace depth as before.
    // 出力予算が分からなければ usage による確認は決め手にならないので、従来どおり括弧の深さから
    // 打ち切りを推定し続ける。
    const result = feedToolCallChunks(
      converter,
      [
        {
          index: 0,
          id: 'call_1',
          name: 'write_file',
          arguments: '{"file_path": "/tmp/test.cpp"',
        },
      ],
      'stop',
      {
        usage: {
          prompt_tokens: 100,
          completion_tokens: 185,
          total_tokens: 285,
        },
      },
    );

    expect(result.candidates?.[0]?.finishReason).toBe(FinishReason.MAX_TOKENS);
  });

  it('should trust a provider-reported "length" even when usage is below the ceiling', () => {
    // The usage guard only restrains the client-side inference; an explicit
    // finish_reason from the provider is taken at face value.
    // usage によるガードはクライアント側の推定を抑えるだけで、プロバイダーが明示した
    // finish_reason はそのまま受け入れる。
    const result = feedToolCallChunks(
      converter,
      [
        {
          index: 0,
          id: 'call_1',
          name: 'write_file',
          arguments: '{"file_path": "/tmp/test.cpp"',
        },
      ],
      'length',
      {
        usage: {
          prompt_tokens: 100,
          completion_tokens: 185,
          total_tokens: 285,
        },
        maxOutputTokens: 8192,
      },
    );

    expect(result.candidates?.[0]?.finishReason).toBe(FinishReason.MAX_TOKENS);
  });

  it('should treat zero-filled usage on the finish chunk as inconclusive, not as a disproof', () => {
    // ModelScope zero-fills usage on the finish chunk and sends the real
    // totals on a trailing `choices: []` chunk (see pipeline.test.ts "should
    // handle providers that send zero usage in finish chunk (like
    // modelscope)"). Reading completion_tokens: 0 as proof against truncation
    // would suppress the #4964 override and, with it, the scheduler's
    // reject-file-writes-while-truncated guard — on a response whose tool-call
    // JSON really was cut. Zero means "not counted", not "nothing generated":
    // this branch is only reached when the parser found incomplete JSON.
    //
    // 日本語
    // ModelScope は終了チャンクの usage を 0 で埋め、本当の合計値を後続の `choices: []` のチャンクで送る
    // （pipeline.test.ts の "should handle providers that send zero usage in finish chunk (like
    // modelscope)" を参照）。completion_tokens: 0 を打ち切りの反証と読むと、#4964 の上書きと、それに伴う
    // スケジューラーの「打ち切り中はファイル書き込みを拒否する」ガードが抑止されてしまう — ツール呼び出しの
    // JSON が実際に切れている応答なのに。0 は「何も生成されなかった」ではなく「数えられていない」を意味する:
    // この分岐に到達するのは、パーサーが不完全な JSON を見つけたときだけである。
    const result = feedToolCallChunks(
      converter,
      [
        {
          index: 0,
          id: 'call_1',
          name: 'write_file',
          arguments: '{"file_path": "/tmp/test.cpp"',
        },
      ],
      'stop',
      {
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        maxOutputTokens: 8192,
      },
    );

    expect(result.candidates?.[0]?.finishReason).toBe(FinishReason.MAX_TOKENS);
  });

  it('should treat an explicit null completion_tokens as inconclusive, not as a disproof', () => {
    // `null >= 8192 * 0.5` coerces null to 0 and reads as a disproof, which is
    // the same failure mode as the zero-filled case above. Some OpenAI-compatible
    // gateways type this field as `number | null` (see omni usage-log.ts).
    // `null >= 8192 * 0.5` は null を 0 に型変換して反証と読んでしまい、上の 0 埋めのケースと同じ
    // 失敗モードになる。一部の OpenAI 互換ゲートウェイはこのフィールドを `number | null` 型にしている
    // （omni の usage-log.ts を参照）。
    const result = feedToolCallChunks(
      converter,
      [
        {
          index: 0,
          id: 'call_1',
          name: 'write_file',
          arguments: '{"file_path": "/tmp/test.cpp"',
        },
      ],
      'stop',
      {
        usage: {
          prompt_tokens: 0,
          completion_tokens: null,
          total_tokens: 0,
        } as unknown as OpenAI.Chat.ChatCompletionChunk['usage'],
        maxOutputTokens: 8192,
      },
    );

    expect(result.candidates?.[0]?.finishReason).toBe(FinishReason.MAX_TOKENS);
  });

  it('should attribute consumption exactly at the 50% threshold to truncation', () => {
    // Boundary pin for TRUNCATION_COMPLETION_TOKEN_RATIO_THRESHOLD: the
    // comparison is `>=`, so exactly half the budget is still consistent with
    // a real cut. Goes red if the ratio is raised (0.95) or `>=` becomes `>`.
    // TRUNCATION_COMPLETION_TOKEN_RATIO_THRESHOLD の境界値を固定するテスト: 比較は `>=` なので、
    // ちょうど予算の半分でも本物の打ち切りと矛盾しない。比率を上げたり（0.95）、`>=` を `>` に
    // 変えたりすると失敗する。
    const result = feedToolCallChunks(
      converter,
      [
        {
          index: 0,
          id: 'call_1',
          name: 'write_file',
          arguments: '{"file_path": "/tmp/test.cpp"',
        },
      ],
      'stop',
      {
        usage: {
          prompt_tokens: 100,
          completion_tokens: 4096,
          total_tokens: 4196,
        },
        maxOutputTokens: 8192,
      },
    );

    expect(result.candidates?.[0]?.finishReason).toBe(FinishReason.MAX_TOKENS);
  });

  it('should clear truncation for consumption just under the 50% threshold', () => {
    // Other side of the same boundary: one token below half the budget is
    // decisively not a token-limit cut. Goes red if the ratio is lowered
    // (0.25), which would silently re-admit the #12970 misdiagnosis for
    // responses that ended well below the ceiling.
    // 同じ境界の反対側: 予算の半分より 1 トークン少なければ、決定的にトークン上限による切断ではない。
    // 比率を下げる（0.25）と失敗する。下げると、上限より十分手前で終わった応答に対して #12970 の
    // 誤診断が黙って再び起きてしまうからである。
    const result = feedToolCallChunks(
      converter,
      [
        {
          index: 0,
          id: 'call_1',
          name: 'read_file',
          arguments:
            '{"file_path": "/tmp/ad01.yml", "limit": {"file_path": "/tmp/node01.yml", "limit": null}',
        },
      ],
      'stop',
      {
        usage: {
          prompt_tokens: 100,
          completion_tokens: 4095,
          total_tokens: 4195,
        },
        maxOutputTokens: 8192,
      },
    );

    expect(result.candidates?.[0]?.finishReason).toBe(FinishReason.STOP);
  });

  it('should park the override for the pipeline to settle when the finish chunk carries no usage', () => {
    // The shape the pipeline actually produces: it requests
    // stream_options.include_usage, under which the finish_reason chunk
    // reports no usage and the totals arrive on a later `choices: []` chunk
    // that handleChunkMerging folds into the parked finish response. The
    // converter must keep the conservative override *and* hand over the
    // provider's own reason, or the delayed evidence has nothing to undo.
    //
    // 日本語
    // パイプラインが実際に生み出す形: パイプラインは stream_options.include_usage を要求しており、その下では
    // finish_reason のチャンクは usage を報告せず、合計値は後続の `choices: []` のチャンクで届く。
    // handleChunkMerging（./pipeline.ts）がそれを保留中の終了レスポンスに畳み込む。converter は保守的な
    // 上書き（MAX_TOKENS）を維持し、「かつ」プロバイダー自身の理由を引き渡さなければならない。さもないと
    // 遅れて届いた証拠で取り消す対象が何も無くなる。
    // 【補足】この「保留（park）」は RequestContext.pendingTruncationOverride に置かれ、./pipeline.ts の
    // settleParkedTruncationOverride() が後続の usage を見て、打ち切りが否定されれば元の finishReason（STOP）に戻す。
    let ctx: RequestContext | undefined;
    const result = feedToolCallChunks(
      converter,
      [
        {
          index: 0,
          id: 'call_1',
          name: 'read_file',
          arguments:
            '{"file_path": "/tmp/ad01.yml", "limit": {"file_path": "/tmp/node01.yml", "limit": null}',
        },
      ],
      'stop',
      {
        maxOutputTokens: 8192,
        captureContext: (c) => {
          ctx = c;
        },
      },
    );

    expect(result.candidates?.[0]?.finishReason).toBe(FinishReason.MAX_TOKENS);
    expect(ctx?.pendingTruncationOverride).toEqual({
      finishReason: FinishReason.STOP,
    });
  });

  it('should not park an override that this chunk already decided', () => {
    // Conclusive evidence — in either direction — settles the rewrite here, so
    // nothing may be left for the pipeline to second-guess on a later chunk.
    // 決定的な証拠があれば — 裏付け・反証のどちらの方向でも — 書き換えはここで確定するので、
    // パイプラインが後のチャンクで再判断する余地を何も残してはならない。
    const corroborating: RequestContext[] = [];
    feedToolCallChunks(
      converter,
      [
        {
          index: 0,
          id: 'call_1',
          name: 'write_file',
          arguments: '{"file_path": "/tmp/test.cpp"',
        },
      ],
      'stop',
      {
        usage: {
          prompt_tokens: 100,
          completion_tokens: 8192,
          total_tokens: 8292,
        },
        maxOutputTokens: 8192,
        captureContext: (c) => corroborating.push(c),
      },
    );
    expect(corroborating[0]?.pendingTruncationOverride).toBeUndefined();

    const disproving: RequestContext[] = [];
    feedToolCallChunks(
      converter,
      [
        {
          index: 0,
          id: 'call_1',
          name: 'read_file',
          arguments:
            '{"file_path": "/tmp/ad01.yml", "limit": {"file_path": "/tmp/node01.yml", "limit": null}',
        },
      ],
      'stop',
      {
        usage: {
          prompt_tokens: 252811,
          completion_tokens: 185,
          total_tokens: 252996,
        },
        maxOutputTokens: 8192,
        captureContext: (c) => disproving.push(c),
      },
    );
    expect(disproving[0]?.pendingTruncationOverride).toBeUndefined();
  });
});

// 【補足】逆変換（Gemini → OpenAI、ログ記録用の convertLlmResponseToOpenAI）での finish_reason の
// 対応表を確認する。安全性関連の各種理由はすべて content_filter に、未指定は stop にまとめられる。
describe('mapLlmFinishReasonToOpenAI', () => {
  it.each([
    [FinishReason.STOP, 'stop'],
    [FinishReason.MAX_TOKENS, 'length'],
    [FinishReason.SAFETY, 'content_filter'],
    [FinishReason.RECITATION, 'content_filter'],
    [FinishReason.BLOCKLIST, 'content_filter'],
    [FinishReason.PROHIBITED_CONTENT, 'content_filter'],
    [FinishReason.SPII, 'content_filter'],
    [FinishReason.IMAGE_SAFETY, 'content_filter'],
    [FinishReason.IMAGE_RECITATION, 'content_filter'],
    [FinishReason.IMAGE_PROHIBITED_CONTENT, 'content_filter'],
    [FinishReason.IMAGE_OTHER, 'content_filter'],
    [FinishReason.NO_IMAGE, 'stop'],
    [undefined, 'stop'],
  ])('maps %s to %s', (llmReason, expected) => {
    const response = OpenAIContentConverter.convertLlmResponseToOpenAI(
      {
        candidates: [{ finishReason: llmReason, content: { parts: [] } }],
      } as unknown as GenerateContentResponse,
      baseRequestContext(),
    );
    expect(response.choices[0].finish_reason).toBe(expected);
  });
});

// 【補足】モデルが対応していない入力モダリティ（画像・PDF・動画・音声）のメディアを、送信前に
// 「このモデルは〇〇入力に対応していない」旨のテキストのプレースホルダーへ置き換える処理を検証する。
// modalities が空なら全メディアを置き換える（テキストのみ扱い）。対応しているメディアと通常の
// テキストはそのまま残す。http400-media-wedge.test.ts の劣化再試行もこの経路を再利用している。
describe('modality filtering', () => {
  /** Converts one user turn holding `parts` and returns its content parts. （`parts` を持つ user ターンを 1 つ変換し、その content パートを返す） */
  function userContentParts(
    model: string,
    modalities: RequestContext['modalities'],
    ...parts: Part[]
  ): WirePart[] {
    const userMsg = findRole(
      OpenAIContentConverter.convertLlmRequestToOpenAI(
        { model: 'test-model', contents: [content('user', ...parts)] },
        { model, modalities, startTime: 0 },
      ),
      'user',
    );
    return Array.isArray(userMsg?.content) ? wireParts(userMsg) : [];
  }

  it.each<[string, string, RequestContext['modalities'], Part, string[]]>([
    [
      'replaces image with placeholder when image modality is disabled',
      'deepseek-chat',
      {},
      {
        inlineData: { mimeType: 'image/png', data: 'abc123' },
        displayName: 'screenshot.png',
      } as unknown as Part,
      ['image file', 'does not support image input'],
    ],
    [
      'replaces PDF with placeholder when pdf modality is disabled',
      'test-model',
      { image: true },
      inline('application/pdf', 'pdf-data', 'doc.pdf'),
      ['pdf file', 'does not support PDF input'],
    ],
    [
      'replaces video with placeholder when video modality is disabled',
      'test-model',
      {},
      inline('video/mp4', 'vid-data'),
      ['video file'],
    ],
    [
      'replaces audio with placeholder when audio modality is disabled',
      'test-model',
      {},
      inline('audio/wav', 'audio-data'),
      ['audio file'],
    ],
    [
      'defaults to text-only when no modalities are specified',
      'unknown-model',
      {},
      inline('image/png', 'img-data'),
      ['image file'],
    ],
  ])('%s', (_title, model, modalities, part, fragments) => {
    const parts = userContentParts(model, modalities, part);

    expect(parts).toHaveLength(1);
    expect(parts[0].type).toBe('text');
    for (const fragment of fragments) {
      expect(parts[0].text).toContain(fragment);
    }
  });

  it('keeps BMP image data when image modality is enabled', () => {
    const parts = userContentParts(
      'gpt-4o',
      { image: true },
      inline('image/bmp', 'abc123'),
    );

    expect(parts).toHaveLength(1);
    expect(parts[0].type).toBe('image_url');
    expect(parts[0].image_url?.url).toBe('data:image/bmp;base64,abc123');
  });

  it('keeps PDF when pdf modality is enabled', () => {
    const parts = userContentParts(
      'claude-sonnet',
      { image: true, pdf: true },
      inline('application/pdf', 'pdf-data', 'doc.pdf'),
    );

    expect(parts).toHaveLength(1);
    expect(parts[0].type).toBe('file');
  });

  it('handles mixed content: keeps text + supported media, replaces unsupported', () => {
    const parts = userContentParts(
      'gpt-4o',
      { image: true },
      { text: 'Analyze these files' },
      inline('image/png', 'img-data'),
      inline('video/mp4', 'vid-data'),
    );

    expect(parts).toHaveLength(3);
    expect(parts[0].type).toBe('text');
    expect(parts[0].text).toBe('Analyze these files');
    expect(parts[1].type).toBe('image_url');
    expect(parts[2].type).toBe('text');
    expect(parts[2].text).toContain('video file');
  });
});
