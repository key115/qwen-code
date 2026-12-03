/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Content } from '@google/genai';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/config.js';
import { BaseLlmClient } from '../core/baseLlmClient.js';
import {
  AuthType,
  type ContentGeneratorConfig,
} from '../core/contentGenerator.js';
import type { LlmChat } from '../core/llm-chat.js';
import { OpenAIContentGenerator } from '../core/openaiContentGenerator/openaiContentGenerator.js';
import { DefaultOpenAICompatibleProvider } from '../core/openaiContentGenerator/provider/default.js';
import { CompressionStatus } from '../core/turn.js';
import { preloadRuntimeFetchModule } from '../utils/runtimeFetchOptions.js';
import {
  COMPACT_MAX_OUTPUT_TOKENS,
  ChatCompressionService,
  MIN_COMPACTION_OUTPUT_TOKENS,
} from './chatCompressionService.js';

// 【補足】このファイルの役割: ChatCompressionService（会話履歴の圧縮＝要約）の「実 HTTP/SSE 結合テスト」。
// 圧縮とは、履歴がコンテキストウィンドウに近づいたとき、LLM に過去の会話を <state_snapshot> 形式で要約させ、
// 履歴をその要約に置き換えてトークン数を減らす処理（/compress コマンドや自動圧縮から呼ばれる）。
// 通常の単体テストはコンテンツ生成器をモックするが、ここではモックを使わず:
//   1. node:http でローカルに OpenAI 互換の偽ゲートウェイ（Chat Completions API）を立てる
//   2. 本物の OpenAIContentGenerator + DefaultOpenAICompatibleProvider + BaseLlmClient を組み立て、そこへ実際に HTTP 送信させる
//   3. ゲートウェイは受け取ったリクエスト本文（JSON）を記録し、SSE（Server-Sent Events）形式のストリーミング応答を返す
// こうすることで、「実際にネットワークへ出ていく JSON（wire format）」の中身（max_tokens、enable_thinking、
// messages）と、SSE の解析〜圧縮結果までを端から端まで検証できる。
// 主な検証観点: 思考（thought）パートの除去、出力トークン予算の頭打ち（clamp）と 1 回だけのリトライ、
// 出力切り詰め時の失敗判定、thinking 必須モデルへの 400 エラーからの学習とリトライ。

// 【補足】偽ゲートウェイが受け取った 1 リクエスト分の記録（パスと、JSON として解析した本文）。
interface CapturedRequest {
  url: string;
  body: Record<string, unknown>;
}

// 【補足】各テストが用意する応答ロジック。attemptIndex は何回目のリクエストか（0 始まり）で、
// 「1 回目は失敗させ、2 回目は成功させる」といったリトライのシナリオ作りに使う。
type ServerHandler = (
  req: CapturedRequest,
  res: http.ServerResponse,
  attemptIndex: number,
) => void;

// 【補足】SSE 形式でストリーミング応答を書き出す。OpenAI 互換 API のストリーミングは
// `data: <JSON>\n\n` を 1 イベントとして繰り返し、最後に `data: [DONE]` で終わる。それを再現している。
function writeSse(
  res: http.ServerResponse,
  chunks: Array<Record<string, unknown>>,
): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  for (const chunk of chunks) {
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

// 【補足】ストリーミングの 1 チャンク（chat.completion.chunk）を作る。delta に本文差分（content）や
// 推論テキスト（reasoning_content）を入れ、finish_reason で終了理由を示す。
// 'stop' は正常終了、'length' は max_tokens（出力上限）に達して途中で打ち切られたことを意味する。
function sseDeltaChunk(
  model: string,
  delta: Record<string, unknown>,
  finishReason: string | null = null,
): Record<string, unknown> {
  return {
    id: 'chatcmpl-real-http',
    object: 'chat.completion.chunk',
    created: 1_700_000_000,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

// 【補足】最後に送るトークン使用量（usage）だけのチャンク。choices は空。
// 圧縮サービスは completion_tokens（または reasoning_tokens）が出力予算に達したかで「途中切れ」を判定するため、
// 各テストはここの値で状況を作り分ける。
function sseUsageChunk(
  model: string,
  usage: Record<string, unknown>,
): Record<string, unknown> {
  return {
    id: 'chatcmpl-real-http',
    object: 'chat.completion.chunk',
    created: 1_700_000_000,
    model,
    choices: [],
    usage,
  };
}

// 【補足】圧縮対象の会話（LlmChat）は軽量な偽物で十分なので、履歴を返すだけのスタブを作る。
// `as unknown as LlmChat` は、必要なメソッドだけを持つオブジェクトを型チェックをすり抜けて LlmChat として扱うための二段キャスト。
function createFakeChat(history: Content[]): LlmChat {
  return {
    getHistory: vi.fn((_curated?: boolean) => history),
    getHistoryShallow: vi.fn((_curated?: boolean) => history),
    setHistory: vi.fn(),
    getTools: vi.fn(() => []),
    getSystemInstruction: vi.fn(() => undefined),
    getGenerationConfig: vi.fn(() => ({})),
    recordHistory: vi.fn(),
  } as unknown as LlmChat;
}

// 【補足】テストごとに立てた HTTP サーバーを servers に記録し、afterEach ですべて close する（ポートの解放とリーク防止）。
// beforeAll の preloadRuntimeFetchModule() は、HTTP 通信に使う undici モジュールを事前に非同期で読み込む処理。
// 生成器の構築は同期的に undici を使うため、先に読み込んでおかないと例外になる。
describe('ChatCompressionService real local HTTP/SSE integration', () => {
  const servers: http.Server[] = [];

  beforeAll(async () => {
    await preloadRuntimeFetchModule();
  });

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop()!;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // 【補足】偽ゲートウェイを起動し、ベース URL と受信リクエストの記録配列を返す。
  // 手順: (1) リクエスト本文を data イベントで集め、end で連結して JSON 解析 (2) 記録に追加
  // (3) テストの handler に応答を任せる。listen(0) で OS に空きポートを選ばせ、127.0.0.1 のみで待ち受ける。
  async function startMockGateway(handler: ServerHandler): Promise<{
    baseUrl: string;
    requests: CapturedRequest[];
  }> {
    const requests: CapturedRequest[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const captured: CapturedRequest = {
          url: req.url ?? '',
          body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
        };
        const attemptIndex = requests.length;
        requests.push(captured);
        handler(captured, res, attemptIndex);
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve()),
    );
    const { port } = server.address() as AddressInfo;
    return { baseUrl: `http://127.0.0.1:${port}/v1`, requests };
  }

  // 【補足】本物の生成器スタックを組み立てる。Config は圧縮処理と生成器が参照するゲッターだけを持つ偽物で、
  // それ以外（OpenAIContentGenerator、DefaultOpenAICompatibleProvider、BaseLlmClient）は本番と同じクラスを使う。
  // runtime オブジェクト経由で後から生成器を差し込むのは、Config と生成器が互いを参照し合う（循環依存）ため。
  // getMaxRetries: 0 にしてネットワーク層の自動リトライを止め、リクエスト回数の検証を圧縮サービス自身のリトライだけに限定する。
  // extraBody はユーザー設定の extra_body（プロバイダー固有の追加パラメーター、例: enable_thinking）を模す。
  function createRealRuntime(params: {
    baseUrl: string;
    model: string;
    contextWindowSize: number;
    extraBody?: Record<string, unknown>;
  }): { config: Config; service: ChatCompressionService } {
    const contentGeneratorConfig: ContentGeneratorConfig = {
      model: params.model,
      apiKey: 'test-local-key',
      baseUrl: params.baseUrl,
      authType: AuthType.USE_OPENAI,
      contextWindowSize: params.contextWindowSize,
      ...(params.extraBody ? { extra_body: params.extraBody } : {}),
    };

    const runtime: {
      baseLlmClient?: BaseLlmClient;
      generator?: OpenAIContentGenerator;
    } = {};
    const debugLogger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };

    const config = {
      getModel: () => params.model,
      getContentGeneratorConfig: () => contentGeneratorConfig,
      getContentGenerator: () => runtime.generator!,
      getBaseLlmClient: () => runtime.baseLlmClient!,
      getDebugLogger: () => debugLogger,
      getSessionId: () => 'real-http-compression-session',
      getProxy: () => undefined,
      getUsageStatisticsEnabled: () => false,
      getChatCompression: () => ({}),
      getHookSystem: () => undefined,
      getOutputLanguage: () => 'en',
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getCliVersion: () => '0.0.0-test',
      getWorkingDir: () => process.cwd(),
      getTargetDir: () => process.cwd(),
      getEnableOpenAILogging: () => false,
      getOpenAILoggingDir: () => undefined,
      getTimeout: () => 30_000,
      getMaxRetries: () => 0,
      isOmniEnabled: () => false,
      getCompactionModel: () => undefined,
      getModelRegistry: () => undefined,
    } as unknown as Config;

    const provider = new DefaultOpenAICompatibleProvider(
      contentGeneratorConfig,
      config,
    );
    runtime.generator = new OpenAIContentGenerator(
      contentGeneratorConfig,
      config,
      provider,
    );
    runtime.baseLlmClient = new BaseLlmClient(runtime.generator, config);

    return { config, service: new ChatCompressionService() };
  }

  // 【補足】圧縮リクエストの送信内容を検証する:
  //   - 履歴中の思考（thought: true）パート（16,000 文字×12 個）と、署名が空の思考は送信しない
  //     （要約には不要で、トークンを大量に消費するため）
  //   - 設定で enable_thinking: true でも、圧縮用のリクエストでは false に切り替える（要約に思考は不要）
  //   - max_tokens は COMPACT_MAX_OUTPUT_TOKENS（圧縮用の出力上限）
  //   - 可視テキスト（'visible reply 0'）は残す
  // 結果として圧縮は成功し、新しい履歴のトークン数は大きく減る。
  it('strips unsigned thoughts and flips extra_body.enable_thinking over real HTTP/SSE', async () => {
    const model = 'custom-reasoning-gateway-model';
    const { baseUrl, requests } = await startMockGateway((_req, res) => {
      writeSse(res, [
        sseDeltaChunk(
          model,
          {
            role: 'assistant',
            content:
              '<state_snapshot><overall_goal>port parser cleanly</overall_goal></state_snapshot>',
          },
          'stop',
        ),
        sseUsageChunk(model, {
          prompt_tokens: 4_200,
          completion_tokens: 420,
          total_tokens: 4_620,
        }),
      ]);
    });

    const { config, service } = createRealRuntime({
      baseUrl,
      model,
      contextWindowSize: 65_536,
      extraBody: { enable_thinking: true },
    });

    const history: Content[] = [
      { role: 'user', parts: [{ text: 'original request: port the parser' }] },
    ];
    for (let i = 0; i < 12; i++) {
      history.push({
        role: 'model',
        parts: [
          { text: 'x'.repeat(16_000), thought: true },
          { text: `visible reply ${i}` },
        ],
      });
      history.push({ role: 'user', parts: [{ text: `follow up ${i}` }] });
    }
    history.push({
      role: 'model',
      parts: [
        { text: 'empty-sig thought', thought: true, thoughtSignature: '' },
      ],
    });
    history.push({ role: 'user', parts: [{ text: 'final check' }] });
    history.push({ role: 'model', parts: [{ text: 'done' }] });

    const result = await service.compress(createFakeChat(history), {
      promptId: 'real-http-p1',
      force: true,
      config,
      consecutiveFailures: 0,
      originalTokenCount: 55_000,
      signal: new AbortController().signal,
    });

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(requests).toHaveLength(1);
    const wire = requests[0]!.body;
    expect(wire['stream']).toBe(true);
    expect(wire['enable_thinking']).toBe(false);
    expect(wire['max_tokens']).toBe(COMPACT_MAX_OUTPUT_TOKENS);
    const serializedMessages = JSON.stringify(wire['messages']);
    expect(serializedMessages).not.toContain('x'.repeat(100));
    expect(serializedMessages).not.toContain('empty-sig thought');
    expect(serializedMessages).toContain('visible reply 0');
    expect(result.info.newTokenCount).toBeLessThan(10_000);
  });

  // 【補足】出力予算の頭打ち（clamp）とリトライの検証。入力が大きい（約 54,000 トークン）と、
  // ウィンドウ（65,536）の残りに収めるため max_tokens が COMPACT_MAX_OUTPUT_TOKENS より小さく削られる。
  // シナリオ:
  //   1. 1 回目: <analysis>（要約前の思考メモ）の途中で予算を使い切り 'length' で終わる → 要約として使えない
  //   2. 圧縮サービスは入力（ツール結果など）を縮めて、より大きな出力予算で 1 回だけ再送する
  //   3. 2 回目: 完全な <state_snapshot> を返し、成功
  // 2 回目は max_tokens が増え、messages が小さくなっていることを確認する。
  // これが無いと、毎回同じ頭打ちの予算で失敗し続け、/compress が永久に成功しない。
  it('retries once with reduced input over real HTTP/SSE when a clamped budget exhausts inside <analysis>', async () => {
    const model = 'custom-clamped-gateway-model';
    const { baseUrl, requests } = await startMockGateway((req, res, idx) => {
      const maxTokens = Number(req.body['max_tokens']);
      if (idx === 0) {
        writeSse(res, [
          sseDeltaChunk(
            model,
            {
              role: 'assistant',
              content:
                '<analysis>exhausted clamped budget before writing snapshot',
            },
            'length',
          ),
          sseUsageChunk(model, {
            prompt_tokens: 54_000,
            completion_tokens: maxTokens,
            total_tokens: 54_000 + maxTokens,
          }),
        ]);
        return;
      }
      writeSse(res, [
        sseDeltaChunk(
          model,
          {
            role: 'assistant',
            content:
              '<state_snapshot><overall_goal>recovered via real HTTP retry</overall_goal></state_snapshot>',
          },
          'stop',
        ),
        sseUsageChunk(model, {
          prompt_tokens: 18_000,
          completion_tokens: 550,
          total_tokens: 18_550,
        }),
      ]);
    });

    const { config, service } = createRealRuntime({
      baseUrl,
      model,
      contextWindowSize: 65_536,
    });

    const history: Content[] = [
      { role: 'user', parts: [{ text: 'investigate build failure' }] },
    ];
    for (let i = 0; i < 12; i++) {
      history.push({
        role: 'model',
        parts: [{ functionCall: { id: `c${i}`, name: 'run', args: {} } }],
      });
      history.push({
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: `c${i}`,
              name: 'run',
              response: { output: `tool-${i}-` + 'z'.repeat(17_500) },
            },
          },
        ],
      });
    }
    history.push({ role: 'model', parts: [{ text: 'analysis complete' }] });

    const result = await service.compress(createFakeChat(history), {
      promptId: 'real-http-p2',
      force: true,
      config,
      consecutiveFailures: 0,
      originalTokenCount: 54_000,
      signal: new AbortController().signal,
    });

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(requests).toHaveLength(2);
    const firstBudget = Number(requests[0]!.body['max_tokens']);
    const secondBudget = Number(requests[1]!.body['max_tokens']);
    expect(firstBudget).toBeGreaterThanOrEqual(MIN_COMPACTION_OUTPUT_TOKENS);
    expect(firstBudget).toBeLessThan(COMPACT_MAX_OUTPUT_TOKENS);
    expect(secondBudget).toBeGreaterThan(firstBudget);
    expect(JSON.stringify(requests[1]!.body['messages']).length).toBeLessThan(
      JSON.stringify(requests[0]!.body['messages']).length,
    );
    expect(JSON.stringify(result.newHistory)).toContain(
      'recovered via real HTTP retry',
    );
  });

  // 【補足】上と同じリトライが、<state_snapshot> を書き始めた途中で切れた場合にも働くことを確認する。
  // 途中までの要約は不完全なので採用せず、入力を縮めて再送する。
  it('retries once over real HTTP/SSE when the clamped budget is cut inside a started <state_snapshot>', async () => {
    const model = 'custom-partial-snapshot-model';
    const { baseUrl, requests } = await startMockGateway((req, res, idx) => {
      const maxTokens = Number(req.body['max_tokens']);
      if (idx === 0) {
        writeSse(res, [
          sseDeltaChunk(
            model,
            {
              role: 'assistant',
              content:
                '<state_snapshot><overall_goal>port the parser</overall_goal><current_task>fix the',
            },
            'length',
          ),
          sseUsageChunk(model, {
            prompt_tokens: 54_000,
            completion_tokens: maxTokens,
            total_tokens: 54_000 + maxTokens,
          }),
        ]);
        return;
      }
      writeSse(res, [
        sseDeltaChunk(
          model,
          {
            role: 'assistant',
            content:
              '<state_snapshot><overall_goal>recovered after partial-snapshot retry</overall_goal></state_snapshot>',
          },
          'stop',
        ),
        sseUsageChunk(model, {
          prompt_tokens: 18_000,
          completion_tokens: 550,
          total_tokens: 18_550,
        }),
      ]);
    });

    const { config, service } = createRealRuntime({
      baseUrl,
      model,
      contextWindowSize: 65_536,
    });

    const history: Content[] = [
      { role: 'user', parts: [{ text: 'investigate build failure' }] },
    ];
    for (let i = 0; i < 12; i++) {
      history.push({
        role: 'model',
        parts: [{ functionCall: { id: `c${i}`, name: 'run', args: {} } }],
      });
      history.push({
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: `c${i}`,
              name: 'run',
              response: { output: `tool-${i}-` + 'z'.repeat(17_500) },
            },
          },
        ],
      });
    }
    history.push({ role: 'model', parts: [{ text: 'analysis complete' }] });

    const result = await service.compress(createFakeChat(history), {
      promptId: 'real-http-p5',
      force: true,
      config,
      consecutiveFailures: 0,
      originalTokenCount: 54_000,
      signal: new AbortController().signal,
    });

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(requests).toHaveLength(2);
    const firstBudget = Number(requests[0]!.body['max_tokens']);
    const secondBudget = Number(requests[1]!.body['max_tokens']);
    expect(firstBudget).toBeLessThan(COMPACT_MAX_OUTPUT_TOKENS);
    expect(secondBudget).toBeGreaterThan(firstBudget);
    expect(JSON.stringify(result.newHistory)).toContain(
      'recovered after partial-snapshot retry',
    );
  });

  // 【補足】タグを使わない普通の文章の途中で切れた場合も同様にリトライする。
  // 判定は応答の「形」（タグの有無）ではなく、報告された出力トークン消費量が予算に達したかどうかで行うため。
  it('retries once over real HTTP/SSE when the clamped budget cuts plain prose (no shape predicate)', async () => {
    const model = 'custom-prose-cut-model';
    const { baseUrl, requests } = await startMockGateway((req, res, idx) => {
      const maxTokens = Number(req.body['max_tokens']);
      if (idx === 0) {
        writeSse(res, [
          sseDeltaChunk(
            model,
            {
              role: 'assistant',
              content:
                'Summary of work so far: the user asked to port the parser and I',
            },
            'length',
          ),
          sseUsageChunk(model, {
            prompt_tokens: 54_000,
            completion_tokens: maxTokens,
            total_tokens: 54_000 + maxTokens,
          }),
        ]);
        return;
      }
      writeSse(res, [
        sseDeltaChunk(
          model,
          {
            role: 'assistant',
            content:
              '<state_snapshot><overall_goal>recovered prose cut over HTTP</overall_goal></state_snapshot>',
          },
          'stop',
        ),
        sseUsageChunk(model, {
          prompt_tokens: 18_000,
          completion_tokens: 550,
          total_tokens: 18_550,
        }),
      ]);
    });

    const { config, service } = createRealRuntime({
      baseUrl,
      model,
      contextWindowSize: 65_536,
    });

    const history: Content[] = [
      { role: 'user', parts: [{ text: 'investigate build failure' }] },
    ];
    for (let i = 0; i < 12; i++) {
      history.push({
        role: 'model',
        parts: [{ functionCall: { id: `c${i}`, name: 'run', args: {} } }],
      });
      history.push({
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: `c${i}`,
              name: 'run',
              response: { output: `tool-${i}-` + 'z'.repeat(17_500) },
            },
          },
        ],
      });
    }
    history.push({ role: 'model', parts: [{ text: 'analysis complete' }] });

    const result = await service.compress(createFakeChat(history), {
      promptId: 'real-http-p6',
      force: true,
      config,
      consecutiveFailures: 0,
      originalTokenCount: 54_000,
      signal: new AbortController().signal,
    });

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(requests).toHaveLength(2);
    expect(Number(requests[1]!.body['max_tokens'])).toBeGreaterThan(
      Number(requests[0]!.body['max_tokens']),
    );
    expect(JSON.stringify(result.newHistory)).toContain(
      'recovered prose cut over HTTP',
    );
  });

  // 【補足】推論（reasoning_content）だけで予算を使い切り、本文が 1 文字も無いケース。
  // 入力が小さく縮小リトライも行われず（リクエストは 1 回だけ）、
  // COMPRESSION_FAILED_OUTPUT_TRUNCATED（出力切り詰めによる失敗）を返し、履歴は置き換えない（newHistory は null）。
  it('reports OUTPUT_TRUNCATED over real HTTP/SSE when budget is exhausted in reasoning_content alone', async () => {
    const model = 'custom-reasoning-exhaust-model';
    const { baseUrl, requests } = await startMockGateway((req, res) => {
      const maxTokens = Number(req.body['max_tokens']);
      writeSse(res, [
        sseDeltaChunk(
          model,
          {
            role: 'assistant',
            reasoning_content: 'thinking until hitting output limit...',
          },
          'length',
        ),
        sseUsageChunk(model, {
          prompt_tokens: 10_000,
          completion_tokens: maxTokens,
          total_tokens: 10_000 + maxTokens,
          completion_tokens_details: { reasoning_tokens: maxTokens },
        }),
      ]);
    });

    const { config, service } = createRealRuntime({
      baseUrl,
      model,
      contextWindowSize: 65_536,
    });

    const result = await service.compress(
      createFakeChat([
        { role: 'user', parts: [{ text: 'fix the bug' }] },
        { role: 'model', parts: [{ text: 'investigating' }] },
      ]),
      {
        promptId: 'real-http-p3',
        force: true,
        config,
        consecutiveFailures: 0,
        originalTokenCount: 10_000,
        signal: new AbortController().signal,
      },
    );

    expect(requests).toHaveLength(1);
    expect(result.newHistory).toBeNull();
    expect(result.info.compressionStatus).toBe(
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
    );
  });

  // 【補足】thinking を無効化できないモデル（enable_thinking: false を送ると 400 エラーを返す）への対応。
  // 1 回目は圧縮用に enable_thinking: false を送り 400 で拒否される → そのモデルは thinking 必須だと学習し、
  // 2 回目は enable_thinking: true で再送して成功する。ゲートウェイは enable_thinking の値だけで応答を切り替えている。
  it('learns required thinking on HTTP 400 and retries streaming compression to success over real HTTP/SSE', async () => {
    const model = 'custom-mandatory-thinking-model';
    const { baseUrl, requests } = await startMockGateway((req, res) => {
      if (req.body['enable_thinking'] === false) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              message: 'enable_thinking must be true for this model',
              type: 'invalid_request_error',
            },
          }),
        );
        return;
      }
      writeSse(res, [
        sseDeltaChunk(
          model,
          {
            role: 'assistant',
            content:
              '<state_snapshot><overall_goal>succeeded after required-thinking retry</overall_goal></state_snapshot>',
          },
          'stop',
        ),
        sseUsageChunk(model, {
          prompt_tokens: 2_000,
          completion_tokens: 300,
          total_tokens: 2_300,
        }),
      ]);
    });

    const { config, service } = createRealRuntime({
      baseUrl,
      model,
      contextWindowSize: 65_536,
      extraBody: { enable_thinking: true },
    });

    const result = await service.compress(
      createFakeChat([
        { role: 'user', parts: [{ text: 'summarize this session' }] },
        { role: 'model', parts: [{ text: 'all tasks completed' }] },
      ]),
      {
        promptId: 'real-http-p4',
        force: true,
        config,
        consecutiveFailures: 0,
        originalTokenCount: 2_000,
        signal: new AbortController().signal,
      },
    );

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(requests).toHaveLength(2);
    expect(requests[0]!.body['enable_thinking']).toBe(false);
    expect(requests[1]!.body['enable_thinking']).toBe(true);
    expect(JSON.stringify(result.newHistory)).toContain(
      'succeeded after required-thinking retry',
    );
  });

  // 【補足】usage に completion_tokens が無く、reasoning_tokens だけが予算と同じ値で報告されるゲートウェイのケース。
  // 本文は空でないが finish_reason='length' で途中切れなので、要約として採用せず OUTPUT_TRUNCATED で失敗させる。
  // completion_tokens の欠落を「消費 0」と誤読して、途中で切れた要約を採用してしまうのを防ぐ確認。
  it('drops non-empty prose cut at budget over real HTTP/SSE when usage omits completion_tokens and reports reasoning_tokens', async () => {
    const model = 'custom-reasoning-only-usage-model';
    const { baseUrl, requests } = await startMockGateway((req, res) => {
      const maxTokens = Number(req.body['max_tokens']);
      writeSse(res, [
        sseDeltaChunk(
          model,
          {
            role: 'assistant',
            content:
              'Summary of work so far: the user asked to port the parser and I',
          },
          'length',
        ),
        sseUsageChunk(model, {
          prompt_tokens: 10_000,
          completion_tokens_details: { reasoning_tokens: maxTokens },
        }),
      ]);
    });

    const { config, service } = createRealRuntime({
      baseUrl,
      model,
      contextWindowSize: 65_536,
    });

    const result = await service.compress(
      createFakeChat([
        { role: 'user', parts: [{ text: 'fix the bug' }] },
        { role: 'model', parts: [{ text: 'investigating' }] },
      ]),
      {
        promptId: 'real-http-p7',
        force: true,
        config,
        consecutiveFailures: 0,
        originalTokenCount: 10_000,
        signal: new AbortController().signal,
      },
    );

    expect(requests).toHaveLength(1);
    expect(result.newHistory).toBeNull();
    expect(result.info.compressionStatus).toBe(
      CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
    );
  });
});
