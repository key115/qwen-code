/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Content, Part } from '@google/genai';
import { afterEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: llm-content-generator.ts（Google GenAI SDK を使う Gemini / Vertex AI 用の
// ContentGenerator）の「互換性（compat）」テスト。モックの SDK ではなく本物の @google/genai SDK を通し、
// fetch の差し替えやローカル HTTP サーバーを使って、実際に送られるヘッダー・JSON 本文・SSE の解析・
// タイムアウト挙動を検証する。主な観点:
//   1. サードパーティ Gemini プロキシ宛てでの `Authorization: Bearer` 補完と Vertex / 公式との区別
//   2. ゲートウェイが送る SSE 終端マーカー `data: [DONE]` の扱い
//   3. functionResponse.parts の送信スキーマ準拠（非対応キーの除去、動画の別メッセージへの移動など）
//   4. 接続フェーズ / 本文読み込み / ストリーム無通信（inactivity）の各タイムアウトとソケットのクローズ

// 【補足】`vi.hoisted` は vi.mock のファクトリーより先に評価される値を作る仕組み（vi.mock は import より前に
// 巻き上げられるため、通常の変数はファクトリー内から参照できない）。テストごとに差し替える fetch を保持する。
const { runtimeFetchState } = vi.hoisted(() => ({
  runtimeFetchState: {
    overrideFetch: undefined as typeof fetch | undefined,
  },
}));

// 【補足】ランタイム fetch オプション（プロキシ対応の undici fetch など）を組み立てる関数を部分モックし、
// overrideFetch が設定されていればそれを返す。設定がなければ本物の実装を使う（ローカル HTTP サーバーのテスト用）。
vi.mock('../../utils/runtimeFetchOptions.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../utils/runtimeFetchOptions.js')>();
  return {
    ...actual,
    buildRuntimeFetchOptions: (
      sdkType: 'openai' | 'anthropic' | 'gemini',
      proxyUrl?: string,
    ) => {
      if (runtimeFetchState.overrideFetch) {
        return { fetch: runtimeFetchState.overrideFetch };
      }
      return actual.buildRuntimeFetchOptions(sdkType as 'gemini', proxyUrl);
    },
  };
});

import {
  GeminiConnectTimeoutError,
  GeminiRequestTimeoutError,
  LlmContentGenerator,
} from './llm-content-generator.js';
import { StreamInactivityTimeoutError } from '../stream-guards.js';
import { slimCompactionInput } from '../../services/compactionInputSlimming.js';
import { applyOssMediaReplacements } from '../../omni/reactive-degrade.js';

const PROXY_URL = 'https://proxy.example.test';
const OFFICIAL_URL = 'https://generativelanguage.googleapis.com';

// 【補足】テスト用ジェネレーター生成オプション。customHeaders / httpHeaders はコンストラクター時点のヘッダー、
// requestBaseUrl / requestHeaders は個々のリクエスト（generateContent の config.httpOptions）で指定する値。
// baseUrl に null を渡すと baseUrl 未指定（環境変数などから決まる）の状態を作れる。
type GeneratorOptions = {
  apiKey?: string;
  vertexai?: boolean;
  baseUrl?: string | null;
  customHeaders?: Record<string, string>;
  httpHeaders?: Record<string, string>;
  requestBaseUrl?: string;
  requestHeaders?: Record<string, string>;
};

// 【補足】fetch の差し替え・環境変数（vi.stubEnv）・グローバル（vi.stubGlobal）をテストごとに元に戻す。
afterEach(() => {
  runtimeFetchState.overrideFetch = undefined;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function makeGenerator({
  apiKey = 'fallback-key',
  vertexai,
  baseUrl = PROXY_URL,
  customHeaders,
  httpHeaders,
}: GeneratorOptions = {}) {
  return new LlmContentGenerator(
    {
      apiKey,
      vertexai,
      httpOptions: {
        baseUrl: baseUrl ?? undefined,
        headers: { ...httpHeaders, ...customHeaders },
      },
    },
    { model: 'gemini-test', customHeaders },
  );
}

function requestConfig(options: GeneratorOptions) {
  if (!options.requestBaseUrl && !options.requestHeaders) return undefined;
  return {
    httpOptions: {
      baseUrl: options.requestBaseUrl,
      headers: options.requestHeaders,
    },
  };
}

// 【補足】偽の fetch で 1 回 generateContent を実行し、実際に送信されたリクエストヘッダーを取り出すヘルパー。
// fetchMock.mock.calls[0][1] は 1 回目の fetch 呼び出しの第 2 引数（RequestInit）。
async function captureRequestHeaders(
  options: GeneratorOptions,
): Promise<Headers> {
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () =>
    Response.json({
      candidates: [{ content: { parts: [{ text: 'answer' }], role: 'model' } }],
    }),
  );
  runtimeFetchState.overrideFetch = fetchMock;
  await makeGenerator(options).generateContent(
    {
      model: 'gemini-test',
      contents: 'hello',
      config: requestConfig(options),
    },
    'prompt-id',
  );
  return new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
}

// 【補足】認証ヘッダーの経路別の振る舞い。SDK は API キーを `x-goog-api-key` で送るが、サードパーティの
// Gemini 互換プロキシは `Authorization: Bearer` を要求することが多いため、本体は条件付きで Bearer を補う。
// 公式エンドポイント・Vertex（設定または環境変数 GOOGLE_GENAI_USE_VERTEXAI で選択）では補わない。
// また、ユーザーが明示的に x-goog-api-key や Authorization を指定していればそれを尊重し、二重付与しない。
describe('proxy and Vertex authentication routing', () => {
  it('adds Bearer auth from the existing credential on a Gemini proxy', async () => {
    const headers = await captureRequestHeaders({});
    expect(headers.get('authorization')).toBe('Bearer fallback-key');
    expect(headers.get('x-goog-api-key')).toBe('fallback-key');
  });

  it('does not add Bearer auth on the official Gemini route', async () => {
    const headers = await captureRequestHeaders({ baseUrl: OFFICIAL_URL });
    expect(headers.has('authorization')).toBe(false);
  });

  it('does not add Bearer auth when the SDK config selects Vertex', async () => {
    const headers = await captureRequestHeaders({ vertexai: true });
    expect(headers.has('authorization')).toBe(false);
  });

  it('does not add Bearer auth when the SDK environment selects Vertex', async () => {
    vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', 'TRUE');
    const headers = await captureRequestHeaders({ vertexai: undefined });
    expect(headers.has('authorization')).toBe(false);
  });

  it('honors an explicit native proxy key without adding the fallback key', async () => {
    const headers = await captureRequestHeaders({
      customHeaders: { 'X-Goog-Api-Key': 'proxy-key' },
    });
    expect(headers.get('x-goog-api-key')).toBe('proxy-key');
    expect(headers.has('authorization')).toBe(false);
  });

  it('preserves an explicit Authorization header without duplicating it', async () => {
    const headers = await captureRequestHeaders({
      customHeaders: { authorization: 'Bearer proxy-key' },
    });
    expect(headers.get('authorization')).toBe('Bearer proxy-key');
  });

  it('honors a native key supplied only at request level', async () => {
    const headers = await captureRequestHeaders({
      requestHeaders: { 'x-goog-api-key': 'request-key' },
    });
    expect(headers.get('x-goog-api-key')).toBe('request-key');
    expect(headers.has('authorization')).toBe(false);
  });

  it('honors a native key supplied only at SDK-construction level', async () => {
    const headers = await captureRequestHeaders({
      httpHeaders: { 'x-goog-api-key': 'constructor-key' },
    });
    expect(headers.get('x-goog-api-key')).toBe('constructor-key');
    expect(headers.has('authorization')).toBe(false);
  });

  // 【補足】明示指定された x-goog-api-key が資格情報と同じ値でも、「明示された」こと自体で Bearer 補完をやめる。
  it.each(['requestHeaders', 'httpHeaders'])(
    'does not add Bearer for an explicit equal-value native key in %s',
    async (source) => {
      const definition: GeneratorOptions = {
        apiKey: 'cred-key',
        [source]: { 'x-goog-api-key': 'cred-key' },
      };
      const headers = await captureRequestHeaders(definition);
      expect(headers.get('x-goog-api-key')).toBe('cred-key');
      expect(headers.has('authorization')).toBe(false);
    },
  );

  // 【補足】baseUrl をコンストラクターで渡さなくても、環境変数 GOOGLE_GEMINI_BASE_URL のプロキシ宛てなら
  // 実際の宛先 URL で判定して Bearer が付くこと。
  it('uses an ambient Gemini proxy URL for destination-aware auth', async () => {
    vi.stubEnv('GOOGLE_GEMINI_BASE_URL', PROXY_URL);
    const headers = await captureRequestHeaders({ baseUrl: null });
    expect(headers.get('authorization')).toBe('Bearer fallback-key');
    expect(headers.get('x-goog-api-key')).toBe('fallback-key');
  });

  // 【補足】判定はコンストラクターの URL ではなく、リクエスト単位で上書きされた実際の宛先で行われること。
  it('classifies Bearer auth by request destination rather than constructor URL', async () => {
    const official = await captureRequestHeaders({
      requestBaseUrl: OFFICIAL_URL,
    });
    expect(official.has('authorization')).toBe(false);

    const proxy = await captureRequestHeaders({
      baseUrl: OFFICIAL_URL,
      requestBaseUrl: PROXY_URL,
    });
    expect(proxy.get('authorization')).toBe('Bearer fallback-key');
  });
});

// 【補足】指定した文字列片を順に流す SSE（Server-Sent Events, text/event-stream）レスポンスを作るヘルパー。
function sseResponse(chunks: readonly string[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(encoder.encode(chunk));
        }
        controller.close();
      },
    }),
    { headers: { 'Content-Type': 'text/event-stream' } },
  );
}

// 【補足】偽 fetch でストリーミング生成を実行し、受信したテキストを連結して返すヘルパー。
async function readStreamText(
  response: Response,
  options: GeneratorOptions = {},
): Promise<string> {
  runtimeFetchState.overrideFetch = vi
    .fn<typeof fetch>()
    .mockResolvedValue(response);
  const stream = await makeGenerator(options).generateContentStream(
    {
      model: 'gemini-test',
      contents: 'hello',
      config: requestConfig(options),
    },
    'prompt-id',
  );
  let text = '';
  for await (const chunk of stream) {
    for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
      if (part.text) text += part.text;
    }
  }
  return text;
}

const candidate = JSON.stringify({
  candidates: [
    {
      content: { parts: [{ text: 'answer' }], role: 'model' },
      finishReason: 'STOP',
    },
  ],
});
// 【補足】本文の分割方法: 'whole' は 1 塊、'bytes' は 1 文字ずつ（ネットワークで任意位置に分断されても
// SSE パーサーが正しく復元できるかを確かめるため）。
const chunkings: Array<['whole' | 'bytes', (body: string) => string[]]> = [
  ['whole', (body) => [body]],
  ['bytes', (body) => Array.from(body)],
];

// 【補足】OpenAI 互換ゲートウェイが SSE の最後に送る `data: [DONE]`（終端センチネル）の互換処理を検証する。
// 本物の SDK はこれを JSON として解析しようとして SyntaxError になるため、本体の withoutDoneSentinel() が
// サードパーティ宛てのストリームでだけ検出して正常終了させる。
describe('SSE sentinel compatibility', () => {
  // 【補足】区切り文字（\n\n / \r\n\r\n / \r\r）と分割方法の全組み合わせで、本物の SDK パーサーを通しても
  // [DONE] で正常終了し本文 'answer' が得られること。
  it.each(chunkings)(
    'uses the real SDK stream parser with %s chunks',
    async (_label, chunks) => {
      for (const delimiter of ['\n\n', '\r\n\r\n', '\r\r']) {
        const body = `data: ${candidate}${delimiter}data: [DONE]${delimiter}`;
        await expect(readStreamText(sseResponse(chunks(body)))).resolves.toBe(
          'answer',
        );
      }
    },
  );

  // 【補足】完全一致しないマーカー（角括弧なし・余分な文字付き）はセンチネル扱いせず、SDK の SyntaxError のまま。
  it.each(['DONE', '[DONE]x'])(
    'rejects invalid data marker %s',
    async (marker) => {
      await expect(
        readStreamText(sseResponse([`data: ${marker}\n\n`])),
      ).rejects.toThrow(SyntaxError);
    },
  );

  // 【補足】センチネル処理の有効/無効は実際のリクエスト宛先で決まる。公式宛てなら処理しない（SyntaxError）、
  // プロキシ宛てなら処理する（正常終了）。
  it('applies sentinel handling by request destination only', async () => {
    const body = `data: ${candidate}\n\ndata: [DONE]\n\n`;
    await expect(
      readStreamText(sseResponse([body]), {
        baseUrl: PROXY_URL,
        requestBaseUrl: OFFICIAL_URL,
      }),
    ).rejects.toThrow(SyntaxError);
    await expect(
      readStreamText(sseResponse([body]), {
        baseUrl: OFFICIAL_URL,
        requestBaseUrl: PROXY_URL,
      }),
    ).resolves.toBe('answer');
  });

  // 【補足】センチネル受信時に元のレスポンス本文をキャンセルし、サーバーが閉じない接続を残さないこと
  // （ReadableStream の cancel() が呼ばれたかで確認。start() 内で close() していない点に注意）。
  it('cancels the original response body when the sentinel arrives', async () => {
    let cancelled = false;
    const encoder = new TextEncoder();
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`data: ${candidate}\n\n`));
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        },
        cancel() {
          cancelled = true;
        },
      }),
      { headers: { 'Content-Type': 'text/event-stream' } },
    );

    await expect(readStreamText(response)).resolves.toBe('answer');
    expect(cancelled).toBe(true);
  });

  // 【補足】センチネル後の本文キャンセル自体が失敗（接続リセット等）しても、応答は完了済みとして成功扱いにすること。
  // Object.defineProperty で body.cancel を失敗する関数に差し替えている。
  it.each(['terminated', 'ECONNRESET'])(
    'returns a complete answer when body cancellation after the sentinel fails: %s',
    async (message) => {
      const response = new Response(`data: ${candidate}\n\ndata: [DONE]\n\n`, {
        headers: { 'Content-Type': 'text/event-stream' },
      });
      Object.defineProperty(response.body, 'cancel', {
        value: () => Promise.reject(new Error(message)),
      });

      await expect(readStreamText(response)).resolves.toBe('answer');
    },
  );

  // 【補足】本文テキスト中に '[DONE]' という文字列が含まれるだけでは終了扱いしない（ペイロード全体の一致で判定）。
  it('does not end on text that only mentions the sentinel', async () => {
    const body = `data: ${candidate.replace('answer', '[DONE]')}\n\n`;
    await expect(readStreamText(sseResponse([body]))).resolves.toBe('[DONE]');
  });

  // 【補足】'[DONE] trailing' のように後続データがあるものはセンチネルではなく不正データとして SyntaxError。
  it('rejects trailing data after the sentinel', async () => {
    await expect(
      readStreamText(sseResponse(['data: [DONE] trailing\n\n'])),
    ).rejects.toThrow(SyntaxError);
  });

  // 【補足】区切り（空行）なしで EOF に達した不完全なセグメントについては、SDK 本来のエラーを維持すること。
  it('preserves the SDK incomplete-segment error at EOF', async () => {
    await expect(readStreamText(sseResponse(['data: [DONE]']))).rejects.toThrow(
      'Incomplete JSON segment at the end',
    );
  });
});

// 【補足】ローカルの実 HTTP サーバー（node:http）を立てて、SDK が実際にシリアライズした JSON 本文を受信・検査する。
// functionResponse.parts（ツール結果に添付するメディア）が Gemini API のスキーマに準拠しているかを確認する。
describe('real HTTP wire compliance for Gemini functionResponse.parts', () => {
  // 【補足】1x1 ピクセルの PNG 画像の base64 データ（最小の有効な画像として使う）。
  const PNG_1X1 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

  // 【補足】ポート 0（空きポートを OS に割り当てさせる）でローカルサーバーを起動し、受信した URL と JSON 本文を
  // capturedBodies に記録しつつ固定の成功応答を返す。run 終了後は finally で必ずサーバーを閉じる。
  async function withLocalGeminiServer<T>(
    run: (
      baseUrl: string,
      capturedBodies: Array<{ url: string; body: Record<string, unknown> }>,
    ) => Promise<T>,
  ): Promise<T> {
    const capturedBodies: Array<{
      url: string;
      body: Record<string, unknown>;
    }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        capturedBodies.push({
          url: req.url ?? '',
          body: JSON.parse(raw) as Record<string, unknown>,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            candidates: [
              { content: { role: 'model', parts: [{ text: 'ok' }] } },
            ],
          }),
        );
      });
    });

    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;
    try {
      return await run(`http://127.0.0.1:${port}`, capturedBodies);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  }

  // 【補足】送信された contents 内の functionResponse.parts の各要素が、キーをちょうど 1 つ（inlineData か fileData）
  // だけ持ち、その中身も許可されたキー（inlineData: mimeType/data、fileData: fileUri/mimeType）だけであることを検査する。
  // displayName や partMetadata などの内部用フィールドが API に漏れると、リクエストが拒否されうるため。
  function assertFunctionResponsePartsWireSchema(
    body: Record<string, unknown>,
  ) {
    const contents = body['contents'] as Array<{
      parts?: Array<{
        functionResponse?: {
          parts?: Array<Record<string, unknown>>;
        };
      }>;
    }>;
    for (const content of contents) {
      for (const part of content.parts ?? []) {
        const frParts = part.functionResponse?.parts;
        if (!frParts) continue;
        expect(frParts.length).toBeGreaterThan(0);
        for (const frPart of frParts) {
          const keys = Object.keys(frPart);
          expect(keys).toHaveLength(1);
          expect(['inlineData', 'fileData']).toContain(keys[0]);
          if (keys[0] === 'inlineData') {
            const blobKeys = Object.keys(
              frPart['inlineData'] as Record<string, unknown>,
            );
            for (const key of blobKeys) {
              expect(['mimeType', 'data']).toContain(key);
            }
          } else {
            const fileKeys = Object.keys(
              frPart['fileData'] as Record<string, unknown>,
            );
            for (const key of fileKeys) {
              expect(['fileUri', 'mimeType']).toContain(key);
            }
          }
        }
      }
    }
  }

  it.each([false, true])(
    'serializes compliant wire JSON over real HTTP for both Developer API and Vertex (vertexai=%s)',
    async (vertexai) => {
      // 【補足】Gemini 3 未満のモデル（'gemini-test'）で、functionResponse.parts に動画と画像が混在する場合:
      //   - 内部メタデータ（partMetadata / displayName / extraKey）は送信時に除去される
      //   - MIME タイプは小文字に正規化される（'VIDEO/WEBM' → 'video/webm'）
      //   - 動画は functionResponse.parts から外され、response.output に「後続のユーザーメッセージに添付」と
      //     書いたうえで、直後の user メッセージにインライン添付として移される
      //   - 画像は functionResponse.parts に残る
      // Developer API（vertexai=false）と Vertex（true）の両方で同じ結果になることを確認する。
      await withLocalGeminiServer(async (baseUrl, capturedBodies) => {
        const generator = new LlmContentGenerator(
          {
            apiKey: 'local-test-key',
            vertexai,
            httpOptions: { baseUrl },
          },
          { model: 'gemini-test' },
        );

        const contents: Content[] = [
          {
            role: 'user',
            parts: [
              {
                text: 'Reattached summary',
                partMetadata: { 'qwen-code:reattach-boundary': true },
              },
              {
                functionResponse: {
                  id: 'call-mixed',
                  name: 'read_file',
                  response: { output: '' },
                  parts: [
                    {
                      inlineData: {
                        mimeType: 'VIDEO/WEBM',
                        data: 'GkXfo59C',
                        displayName: 'video.webm',
                      },
                    },
                    {
                      inlineData: {
                        mimeType: 'image/png',
                        data: PNG_1X1,
                        displayName: 'shot.png',
                        extraKey: 'must-be-dropped',
                      } as Part['inlineData'],
                      partMetadata: { nested: true },
                    } as Part,
                  ] as NonNullable<
                    NonNullable<Part['functionResponse']>['parts']
                  >,
                },
              },
            ],
          },
        ];

        await generator.generateContent(
          { model: 'gemini-test', contents },
          'wire-test',
        );

        expect(capturedBodies).toHaveLength(1);
        const wireBody = capturedBodies[0]!.body;
        assertFunctionResponsePartsWireSchema(wireBody);

        const sentContents = wireBody['contents'] as Array<{
          role: string;
          parts: Array<{
            text?: string;
            inlineData?: Record<string, unknown>;
            functionResponse?: Record<string, unknown>;
          }>;
        }>;
        const sentFr = sentContents[0]!.parts[1]!.functionResponse!;
        expect(sentFr['response']).toEqual({
          output: 'Attached video/webm (video.webm) in following user message.',
        });
        expect(sentFr['parts']).toEqual([
          { inlineData: { mimeType: 'image/png', data: PNG_1X1 } },
        ]);
        expect(sentContents[1]).toEqual({
          role: 'user',
          parts: [
            { text: 'Attached media from tool output:' },
            { inlineData: { mimeType: 'video/webm', data: 'GkXfo59C' } },
          ],
        });
      });
    },
  );

  it.each([false, true])(
    'keeps nested audio/video inside functionResponse.parts over real HTTP for Gemini 3+ (vertexai=%s)',
    async (vertexai) => {
      // 【補足】Gemini 3 以降のモデルは functionResponse.parts 内の動画・音声に対応するため、
      // 別メッセージへの移動は行わず、MIME タイプの正規化と不要キーの除去だけが行われることを確認する。
      await withLocalGeminiServer(async (baseUrl, capturedBodies) => {
        const generator = new LlmContentGenerator(
          { apiKey: 'local-test-key', vertexai, httpOptions: { baseUrl } },
          { model: 'gemini-3.0-flash' },
        );
        const contents: Content[] = [
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'call-g3',
                  name: 'read_file',
                  response: { output: '' },
                  parts: [
                    {
                      inlineData: {
                        mimeType: 'VIDEO/WEBM',
                        data: 'GkXfo59C',
                        displayName: 'video.webm',
                      },
                    },
                    {
                      inlineData: {
                        mimeType: 'image/png',
                        data: PNG_1X1,
                        displayName: 'shot.png',
                      },
                    },
                  ] as NonNullable<
                    NonNullable<Part['functionResponse']>['parts']
                  >,
                },
              },
            ],
          },
        ];
        await generator.generateContent(
          { model: 'gemini-3.0-flash', contents },
          'wire-test-g3',
        );
        const wireBody = capturedBodies[0]!.body;
        assertFunctionResponsePartsWireSchema(wireBody);
        const sentContents = wireBody['contents'] as Array<{
          parts: Array<{ functionResponse?: Record<string, unknown> }>;
        }>;
        expect(sentContents).toHaveLength(1);
        expect(sentContents[0]!.parts[0]!.functionResponse).toMatchObject({
          response: { output: '' },
          parts: [
            { inlineData: { mimeType: 'video/webm', data: 'GkXfo59C' } },
            { inlineData: { mimeType: 'image/png', data: PNG_1X1 } },
          ],
        });
      });
    },
  );

  it('produces compliant wire JSON for real compactionInputSlimming and reactive-degrade outputs', async () => {
    await withLocalGeminiServer(async (baseUrl, capturedBodies) => {
      const generator = new LlmContentGenerator(
        {
          apiKey: 'local-test-key',
          vertexai: false,
          httpOptions: { baseUrl },
        },
        { model: 'gemini-test' },
      );

      // 【補足】他モジュールが履歴を加工した結果（テキスト Part を functionResponse.parts に入れた状態など）が、
      // 送信時にスキーマ準拠の形へ変換されることを、本物の実装を使って確認する。
      // 1. Real compactionInputSlimming replaces nested image with `{ text }`.
      // 1. 本物の compactionInputSlimming（services/compactionInputSlimming.ts。圧縮入力の軽量化）は、
      //    入れ子の画像を `{ text }` に置き換える。
      const { slimmedHistory } = slimCompactionInput(
        [
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'call-slim',
                  name: 'read_file',
                  response: { output: 'Image overview: 1x1' },
                  parts: [
                    { inlineData: { mimeType: 'image/png', data: PNG_1X1 } },
                  ],
                },
              },
            ],
          },
        ],
        { image: false },
      );

      await generator.generateContent(
        { model: 'gemini-test', contents: slimmedHistory },
        'wire-slim',
      );

      // 2. Real applyOssMediaReplacements inserts a disclosure `{ text }` in functionResponse.parts.
      // 2. 本物の applyOssMediaReplacements（omni/reactive-degrade.ts。メディアの劣化版への差し替え）は、
      //    functionResponse.parts に開示用の `{ text }` を挿入する。
      const degradedHistory: Content[] = [
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call-oss',
                name: 'read_file',
                response: { output: 'ok' },
                parts: [
                  {
                    fileData: {
                      fileUri: 'oss://bucket/orig.jpg',
                      mimeType: 'image/jpeg',
                    },
                  },
                ],
              },
            },
          ],
        },
      ];
      applyOssMediaReplacements(
        degradedHistory,
        new Map([
          [
            'oss://bucket/orig.jpg',
            {
              fileUri: 'oss://bucket/degraded.jpg',
              mimeType: 'image/jpeg',
              disclosureText: '[Image degraded to lower resolution]',
            },
          ],
        ]),
      );

      await generator.generateContent(
        { model: 'gemini-test', contents: degradedHistory },
        'wire-oss',
      );

      // 【補足】どちらも parts 内のテキストは response.output の末尾へ改行区切りで移され、
      // parts にはメディア（fileData）だけが残る（空になれば parts 自体が消える）。
      expect(capturedBodies).toHaveLength(2);
      for (const entry of capturedBodies) {
        assertFunctionResponsePartsWireSchema(entry.body);
      }

      const slimFr = (
        capturedBodies[0]!.body['contents'] as Array<{
          parts: Array<{ functionResponse: Record<string, unknown> }>;
        }>
      )[0]!.parts[0]!.functionResponse;
      expect(slimFr['parts']).toBeUndefined();
      expect(slimFr['response']).toEqual({
        output: 'Image overview: 1x1\n[image: image/png]',
      });

      const ossFr = (
        capturedBodies[1]!.body['contents'] as Array<{
          parts: Array<{ functionResponse: Record<string, unknown> }>;
        }>
      )[0]!.parts[0]!.functionResponse;
      expect(ossFr['parts']).toEqual([
        {
          fileData: {
            fileUri: 'oss://bucket/degraded.jpg',
            mimeType: 'image/jpeg',
          },
        },
      ]);
      expect(ossFr['response']).toEqual({
        output: 'ok\n[Image degraded to lower resolution]',
      });
    });
  });

  // 【補足】任意のハンドラーで応答を制御できるローカルサーバー（遅延応答・応答の途中停止などを再現する）。
  // ハンドラー内で登録したタイマーは終了時に clearTimeout し、closeAllConnections() で残った接続も強制的に閉じる。
  // `server.closeAllConnections?.()` の `?.` は、メソッドが存在しない古い Node.js でも安全に呼ぶためのオプショナル呼び出し。
  async function withRawServer<T>(
    handler: (
      req: http.IncomingMessage,
      res: http.ServerResponse,
      timers: Array<ReturnType<typeof setTimeout>>,
    ) => void,
    run: (baseUrl: string) => Promise<T>,
  ): Promise<T> {
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const server = http.createServer((req, res) => handler(req, res, timers));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    try {
      return await run(`http://127.0.0.1:${port}`);
    } finally {
      timers.forEach(clearTimeout);
      server.closeAllConnections?.();
      await new Promise<void>((res, rej) =>
        server.close((err) => (err ? rej(err) : res())),
      );
    }
  }

  // 【補足】ローカルサーバー宛ての LlmContentGenerator を作る。cg でタイムアウト等の ContentGeneratorConfig を上書きする。
  const localGen = (baseUrl: string, cg: Record<string, unknown> = {}) =>
    new LlmContentGenerator(
      { apiKey: 'local-test-key', vertexai: false, httpOptions: { baseUrl } },
      { model: 'gemini-test', ...cg },
    );

  // 【補足】接続フェーズ（応答ヘッダー到着まで）のタイムアウト: サーバーが 1.5 秒応答しない状態で timeout=200ms を
  // 設定すると、GeminiConnectTimeoutError（code=ETIMEDOUT）で失敗すること。さらに SDK の httpOptions.timeout を
  // 使わないので、SDK がサーバー側タイムアウト用に付ける X-Server-Timeout ヘッダーが送られないことも確認する。
  it('enforces connect-phase timeout (ETIMEDOUT) without synthesizing X-Server-Timeout over real bundled undici', async () => {
    const seenServerTimeouts: Array<string | string[] | undefined> = [];
    await withRawServer(
      (req, res, timers) => {
        seenServerTimeouts.push(req.headers['x-server-timeout']);
        timers.push(
          setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(candidate);
            }
          }, 1_500),
        );
      },
      async (baseUrl) => {
        await expect(
          localGen(baseUrl, { timeout: 200 }).generateContent(
            { model: 'gemini-test', contents: 'hello' },
            'timeout-wire-test',
          ),
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof GeminiConnectTimeoutError &&
            err.code === 'ETIMEDOUT' &&
            err.connectTimeoutMs === 200,
        );
        expect(seenServerTimeouts).toEqual([undefined]);
      },
    );
  });

  // 【補足】非ストリーミング要求で、ヘッダー到着後に本文が途中で止まった場合に GeminiRequestTimeoutError で失敗し、
  // ソケットが閉じられる（サーバー側の 'close' イベントが 1 回発生する）こと。接続を放置するとリソースリークになる。
  it('enforces non-streaming body-phase timeout (ETIMEDOUT) and closes socket when body stalls after headers arrive', async () => {
    let closedCount = 0;
    await withRawServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"candidates":');
        res.on('close', () => {
          closedCount += 1;
        });
      },
      async (baseUrl) => {
        await expect(
          localGen(baseUrl, { timeout: 150 }).generateContent(
            { model: 'gemini-test', contents: 'hello' },
            'stalled-body-wire-test',
          ),
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof GeminiRequestTimeoutError &&
            err.code === 'ETIMEDOUT' &&
            err.timeoutMs === 150,
        );
        await vi.waitFor(() => expect(closedCount).toBe(1), {
          timeout: 2_000,
        });
      },
    );
  });

  // 【補足】ストリーミングでは、ヘッダー到着後は接続タイムアウト（200ms）を超えて続いても中断しないこと。
  // チャンク間隔（450ms）が無通信タイムアウト（streamIdleTimeoutMs=2000）未満なら最後まで受信できる。
  it('does not abort a healthy stream that runs longer than connect timeout once headers arrive', async () => {
    await withRawServer(
      (_req, res, timers) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${candidate}\n\n`);
        timers.push(
          setTimeout(() => {
            if (!res.writableEnded) {
              res.write(`data: ${candidate}\n\n`);
              res.end();
            }
          }, 450),
        );
      },
      async (baseUrl) => {
        const stream = await localGen(baseUrl, {
          timeout: 200,
          streamIdleTimeoutMs: 2_000,
        }).generateContentStream(
          { model: 'gemini-test', contents: 'hello' },
          'long-stream-wire-test',
        );
        const chunks: string[] = [];
        for await (const chunk of stream) {
          if (chunk.text) chunks.push(chunk.text);
        }
        expect(chunks).toEqual(['answer', 'answer']);
      },
    );
  });

  // 【補足】2 つの観点を確認する:
  //   1. 1 チャンク後に無通信が続くと、共通の stream-guards.ts の StreamInactivityTimeoutError
  //      （code=ETIMEDOUT、受信済みチャンク数 1）で失敗すること。
  //   2. 利用側が for await を break で途中終了した場合も、ソケットが閉じられること（close が計 2 回）。
  it('enforces shared stream-guards inactivity timeout and aborts socket on early consumer break', async () => {
    let closedCount = 0;
    await withRawServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${candidate}\n\n`);
        res.on('close', () => {
          closedCount += 1;
        });
      },
      async (baseUrl) => {
        const gen = localGen(baseUrl, {
          timeout: 5_000,
          streamIdleTimeoutMs: 120,
        });
        const stream1 = await gen.generateContentStream(
          { model: 'gemini-test', contents: 'hello' },
          'idle-wire-test',
        );
        const chunks1: string[] = [];
        let caught: unknown;
        try {
          for await (const chunk of stream1) {
            if (chunk.text) chunks1.push(chunk.text);
          }
        } catch (err) {
          caught = err;
        }
        expect(chunks1).toEqual(['answer']);
        expect(caught).toBeInstanceOf(StreamInactivityTimeoutError);
        expect((caught as StreamInactivityTimeoutError).code).toBe('ETIMEDOUT');
        expect((caught as StreamInactivityTimeoutError).chunksReceived).toBe(1);

        const stream2 = await gen.generateContentStream(
          { model: 'gemini-test', contents: 'hello' },
          'break-wire-test',
        );
        const chunks2: string[] = [];
        for await (const chunk of stream2) {
          if (chunk.text) chunks2.push(chunk.text);
          break;
        }
        expect(chunks2).toEqual(['answer']);
        await vi.waitFor(() => expect(closedCount).toBe(2), {
          timeout: 2_000,
        });
      },
    );
  });
});
