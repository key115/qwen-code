/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type OpenAI from 'openai';
import { FinishReason } from '@google/genai';
import type { ErrorHandler, PipelineConfig } from './types.js';
import { ContentGenerationPipeline } from './pipeline.js';
import { toolCallArgumentsWereIncomplete } from '../incomplete-tool-call-args.js';
import type { Config } from '../../config/config.js';
import type { AuthType, ContentGeneratorConfig } from '../contentGenerator.js';
import type { OpenAICompatibleProvider } from './provider/index.js';

// 【補足】このファイルの役割: ./pipeline.ts（ContentGenerationPipeline）と ./converter.ts
// （OpenAIContentConverter）の両方を本物のまま動かし、「ツール呼び出し引数が途中で切れている＝
// max_tokens による打ち切り」という推定（finish_reason の上書き）が、後から届く usage
// （completion_tokens）によって正しく確定・撤回されるかを検証する結合テスト。
// 関連: converter.ts の pendingTruncationOverride 設定（保留）、pipeline.ts の
// settleParkedTruncationOverride（確定）、../incomplete-tool-call-args.ts の「引数不完全」マーカー。
// このマーカーはツールスケジューラー側で、不完全な引数によるファイル書き込みを拒否するガードに使われる。

// 【補足】vi.mock はファイル先頭へ巻き上げ（hoist）られ、import より先に適用される。
// openai SDK とテレメトリ送信をモックし、ネットワークやログ出力が発生しないようにしている。
vi.mock('openai');
vi.mock('../../telemetry/loggers.js', () => ({
  logProtocolTagSanitized: vi.fn(),
}));
vi.mock('../../telemetry/gen-ai-request.js', () => ({
  reportOpenAiRequest: vi.fn(),
  reportOpenAiResponse: vi.fn(),
  reportOpenAiChunk: vi.fn(),
}));

/**
 * The park/settle handshake has two ends that each own half of one contract:
 * the converter decides a rewrite is suspected and parks the provider's own
 * reason, and the pipeline settles it once the delayed usage totals land.
 * `converter.test.ts` drives the real converter against a hand-written
 * expectation of what the pipeline will do; `pipeline.test.ts` drives the real
 * pipeline against a stubbed converter that hand-writes the park. Each side can
 * therefore stay green while the seam between them breaks — which is how the
 * R1-1 guard shipped inert. These cases run both ends for real.
 *
 * The stream shape is the reference protocol's, not the convenient one: under
 * `stream_options.include_usage` the chunk carrying `finish_reason` reports no
 * usage, and the totals arrive on a later `choices: []` chunk.
 *
 * 日本語
 * 保留/確定（park/settle）のハンドシェイクには 2 つの端があり、それぞれが 1 つの契約の半分ずつを担う:
 * コンバーターは書き換え（切り詰めの疑い）を判断してプロバイダー自身の終了理由を保留（park）し、
 * パイプラインは遅れて届く usage の合計値が揃った時点でそれを確定（settle）させる。
 * `converter.test.ts` は本物のコンバーターを「パイプラインがこう動くはず」という手書きの期待値に対して
 * 動かし、`pipeline.test.ts` は本物のパイプラインを、保留を手書きしたスタブのコンバーターに対して動かす。
 * そのため両側がそれぞれ green のままで、その間の継ぎ目（seam）が壊れることがあり得る —
 * R1-1 のガードが機能しないまま出荷されたのはまさにこの経緯である。ここのケースは両端を本物で動かす。
 *
 * ストリームの形は都合の良いものではなく、参照プロトコルどおりのもの:
 * `stream_options.include_usage` の下では `finish_reason` を持つチャンクは usage を報告せず、
 * 合計値は後続の `choices: []` チャンクで届く。
 */
describe('ContentGenerationPipeline + real converter: truncation override settlement', () => {
  let pipeline: ContentGenerationPipeline;
  let mockClient: OpenAI;
  let createMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();

    createMock = vi.fn();
    mockClient = {
      chat: { completions: { create: createMock } },
    } as unknown as OpenAI;

    const provider = {
      buildClient: vi.fn().mockReturnValue(mockClient),
      buildRequest: vi.fn().mockImplementation((req) => req),
      buildHeaders: vi.fn().mockReturnValue({}),
      getDefaultGenerationConfig: vi.fn().mockReturnValue({}),
    } as unknown as OpenAICompatibleProvider;

    const errorHandler = {
      handle: vi.fn().mockImplementation((error: unknown) => {
        throw error;
      }),
      shouldSuppressErrorLogging: vi.fn().mockReturnValue(false),
    } as unknown as ErrorHandler;

    const contentGeneratorConfig = {
      model: 'test-model',
      authType: 'openai' as AuthType,
      baseUrl: 'https://api.openai.com/v1',
    } as ContentGeneratorConfig;

    const config: PipelineConfig = {
      cliConfig: {} as Config,
      provider,
      contentGeneratorConfig,
      errorHandler,
    };
    pipeline = new ContentGenerationPipeline(config);
  });

  /** Fused `write_file` arguments missing the final closing brace, then a
   * finish chunk with no usage, then the trailing totals.
   * （日本語訳: 最後の閉じ括弧が欠けた、融合した `write_file` の引数、続いて usage の無い終了チャンク、
   * 最後に後続の合計値チャンクを流す。）
   * 【補足】3 チャンク構成: (1) 終端していない引数 JSON（'"content":"first half' で途切れる）、
   * (2) finish_reason 'stop'（プロバイダーは正常終了と申告）、(3) choices が空で usage だけを持つチャンク。
   * completionTokens で「出力トークンを使い切ったか」を切り替え、打ち切り判定の両方向を試す。 */
  function arrangeRealStream(completionTokens: number) {
    createMock.mockResolvedValue({
      async *[Symbol.asyncIterator]() {
        yield {
          id: 'chunk-args',
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_1',
                    type: 'function',
                    function: {
                      name: 'write_file',
                      arguments:
                        '{"file_path":"/tmp/a.txt","content":"first half',
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        } as unknown as OpenAI.Chat.ChatCompletionChunk;
        yield {
          id: 'chunk-finish',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        } as unknown as OpenAI.Chat.ChatCompletionChunk;
        yield {
          id: 'chunk-usage',
          choices: [],
          usage: {
            prompt_tokens: 100,
            completion_tokens: completionTokens,
            total_tokens: 100 + completionTokens,
          },
        } as unknown as OpenAI.Chat.ChatCompletionChunk;
      },
    });
  }

  // 【補足】maxOutputTokens=8192 でストリームを実行して全レスポンスを集め、finishReason を持つ
  // （＝利用側に配信された終了）レスポンスを返す。保留された上書きは配信前に確定されるので、
  // ここで見える finishReason は確定後の値になる。
  async function yieldedFinishResponse() {
    const generator = await pipeline.executeStream(
      {
        model: 'test-model',
        contents: [{ parts: [{ text: 'Hello' }], role: 'user' }],
        config: { maxOutputTokens: 8192 },
      },
      'prompt-id',
    );
    const responses = [];
    for await (const response of generator) {
      responses.push(response);
    }
    const finish = responses.find(
      (response) => response.candidates?.[0]?.finishReason !== undefined,
    );
    if (!finish) throw new Error('no finish response was yielded');
    return finish;
  }

  // 【補足】出力トークンが上限よりずっと少ない場合: 打ち切り診断（MAX_TOKENS）は撤回されて元の STOP に戻るが、
  // 引数が不完全だった事実はマーカーとして残り、ファイル書き込みを拒否するガードは有効なままであることを検証する。
  it('withdraws the max_tokens diagnosis but keeps the incomplete-write guard armed', async () => {
    // 185 of 8192 is not a token-limit cut, so #12970's misdiagnosis must go.
    // 8192 中 185 はトークン上限による切断ではないので、#12970 の誤診断は取り除かれなければならない。
    arrangeRealStream(185);

    const response = await yieldedFinishResponse();

    expect(response.candidates?.[0]?.finishReason).toBe(FinishReason.STOP);
    expect(response.usageMetadata?.candidatesTokenCount).toBe(185);

    const fnCall = response.candidates?.[0]?.content?.parts?.find(
      (part) => part.functionCall,
    )?.functionCall;
    expect(fnCall?.name).toBe('write_file');
    // The arguments really did arrive unterminated and were repaired, so the
    // scheduler must still refuse to let this write execute — with wording that
    // names the real cause instead of max_tokens.
    // 引数は実際に終端されないまま届き修復されたので、スケジューラーは引き続きこの書き込みの実行を
    // 拒否しなければならない — ただし max_tokens ではなく本当の原因を示す文言で。
    expect(toolCallArgumentsWereIncomplete(fnCall!)).toBe(true);
  });

  // 【補足】出力トークンを上限まで使い切った場合: 打ち切りの推定が裏付けられ、MAX_TOKENS への上書きが維持される
  // ことを検証する（逆方向の回帰防止）。
  it('keeps the override when the delayed totals corroborate a real cut', async () => {
    // #4964 must not regress: the same stream shape with the budget consumed.
    // #4964 を再発させてはならない: 同じストリームの形で、出力トークンの予算を使い切った場合。
    arrangeRealStream(8192);

    const response = await yieldedFinishResponse();

    expect(response.candidates?.[0]?.finishReason).toBe(
      FinishReason.MAX_TOKENS,
    );
    const fnCall = response.candidates?.[0]?.content?.parts?.find(
      (part) => part.functionCall,
    )?.functionCall;
    expect(fnCall?.name).toBe('write_file');
    // MAX_TOKENS already sets wasOutputTruncated downstream, so the guard is
    // armed without the marker; the marker is the disproof path's key.
    // MAX_TOKENS の場合は下流ですでに wasOutputTruncated が設定されるので、マーカーが無くてもガードは
    // 有効になる。マーカーは「打ち切りが否定された」経路のためのものである。
    expect(toolCallArgumentsWereIncomplete(fnCall!)).toBe(false);
  });
});
