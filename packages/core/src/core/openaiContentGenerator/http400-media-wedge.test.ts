/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Content, GenerateContentResponse } from '@google/genai';
import { OpenAIContentGenerator } from './openaiContentGenerator.js';
import { DefaultOpenAICompatibleProvider } from './provider/default.js';
import type {
  ContentGeneratorConfig,
  InputModalities,
} from '../contentGenerator.js';
import { AuthType } from '../../utils/auth-type.js';
import type { Config } from '../../config/config.js';
import { getErrorStatus } from '../../utils/errors.js';
import { collect, userText } from '../../test-utils/model-fixtures.js';

/**
 * End-to-end repro for #10693: an OpenAI-compatible route that serves
 * text fine but 400s any request carrying an inline media part (the
 * idealab preset family rejecting `image_url` data URLs with
 * "用户没有正确设置模型参数"). A real local HTTP server plays the gateway:
 * bodies containing an inline media part get a 400, everything else gets
 * a valid chat completion. Drives the real OpenAI SDK + pipeline path.
 *
 * Pre-fix behaviour (the bug): the image-bearing request throws the 400
 * straight to the user, exactly one wire request is made, and the only
 * affordance is a retry that resends the identical history — the turn is
 * wedged until the user finds generationConfig.modalities.image=false.
 *
 * 日本語
 * #10693 のエンドツーエンド再現テスト: テキストなら問題なく応答するのに、インラインのメディア
 * パートを含むリクエストには必ず 400 を返す OpenAI 互換ルート（idealab 系プリセットが
 * `image_url` の data URL を「用户没有正确设置模型参数（ユーザーがモデルパラメータを正しく設定して
 * いない）」で拒否するケース）を想定している。実際のローカル HTTP サーバーがゲートウェイ役を演じ、
 * インラインメディアを含む本文には 400、それ以外には正しいチャット補完（chat completion）を返す。
 * 本物の OpenAI SDK とパイプラインの経路を通して動かす。
 *
 * 修正前の挙動（バグ）: 画像付きリクエストは 400 をそのままユーザーへ投げ、ワイヤ上のリクエストは
 * ちょうど 1 回だけ、取れる手段は同じ履歴をそのまま再送する再試行しかない — ユーザーが
 * generationConfig.modalities.image=false という設定に気づくまで、そのターンは詰まった
 * （wedged）状態になる。
 *
 * 【補足】このファイルの役割: 上記バグの修正（./pipeline.ts の executeWithErrorHandling 内、
 * wireRequestHasMediaContent() が true かつ 400 のときに modalities: {} で 1 回だけ再試行し、
 * ./converter.ts のプレースホルダー（"Unsupported image file" 等）経路にメディアを落とす処理）を、
 * モックではなく本物の HTTP 通信で検証する。receivedBodies にサーバーが受けた本文を記録し、
 * 「何回送ったか」「2 回目にメディアが消えてプレースホルダーになったか」を確認する。
 */

const GATEWAY_REJECTION = JSON.stringify({
  error: {
    message: '用户没有正确设置模型参数',
    type: 'invalid_request_error',
    code: 'invalid_parameter',
  },
});

// 1x1 JPEG, base64 — a fully valid, decodable image, like the re-encoded
// JPEG that image-view.ts puts on the wire in the report.
// 1x1 ピクセルの JPEG（base64）— 報告で image-view.ts がワイヤに載せた再エンコード済み JPEG と同様の、
// 完全に有効でデコード可能な画像。
const TINY_JPEG_BASE64 =
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==';

const MODEL = 'qwen3.8-max-dogfooding';
// 【補足】OpenAI 互換のチャットメッセージで、メディアを表す content パートの type 一覧。
// ./pipeline.ts の wireRequestHasMediaContent() が見ている型と同じ。
const WIRE_MEDIA_TYPES = ['image_url', 'input_audio', 'video_url', 'file'];
type WireMediaType = 'image_url' | 'input_audio' | 'video_url' | 'file';

type MediaCase = {
  name: string;
  mimeType: string;
  modalities: InputModalities;
  wireType: WireMediaType;
};

const mediaCase = (
  name: string,
  mimeType: string,
  modalities: InputModalities,
  wireType: WireMediaType,
): MediaCase => ({ name, mimeType, modalities, wireType });

// 【補足】画像・音声・動画・PDF の 4 種類について、Gemini 形式の mimeType、そのメディアを有効に
// するモダリティ設定、OpenAI 形式へ変換後に期待されるパートの type を組にしたテストケース。
const MEDIA_CASES: MediaCase[] = [
  mediaCase('image', 'image/jpeg', { image: true }, 'image_url'),
  mediaCase('audio', 'audio/wav', { audio: true }, 'input_audio'),
  mediaCase('video', 'video/mp4', { video: true }, 'video_url'),
  mediaCase('pdf', 'application/pdf', { pdf: true }, 'file'),
];

let server: Server;
let baseUrl: string;
const receivedBodies: Array<Record<string, unknown>> = [];

// 【補足】リクエスト本文（JSON）の messages[].content 配列にメディア型のパートが 1 つでもあれば true。
// 偽ゲートウェイの 400 判定と、テスト側の「メディアが消えたか」の確認の両方に使う。
function requestHasInlineMedia(body: Record<string, unknown>): boolean {
  const messages = body['messages'];
  if (!Array.isArray(messages)) return false;
  return messages.some((message) => {
    const content = (message as { content?: unknown }).content;
    return (
      Array.isArray(content) &&
      content.some((part) =>
        WIRE_MEDIA_TYPES.includes((part as { type?: unknown }).type as string),
      )
    );
  });
}

/** A chat completion (or chunk) from the fake gateway answering `ok`. （偽ゲートウェイが `ok` と答えるチャット補完（またはストリームのチャンク）を作る） */
function completion(object: string, choice: Record<string, unknown>) {
  return {
    id: 'chatcmpl-test',
    object,
    created: 1,
    model: MODEL,
    choices: [{ index: 0, ...choice, finish_reason: 'stop' }],
  };
}

beforeAll(async () => {
  // Same bootstrap as the app entrypoint: buildClient installs an undici
  // dispatcher, which requires the runtime fetch module to be preloaded.
  // アプリのエントリーポイントと同じ初期化手順: buildClient は undici のディスパッチャーを
  // 組み込むので、ランタイム fetch モジュールを事前に読み込んでおく必要がある。
  // 【補足】以下で偽ゲートウェイを起動する。応答の振り分け:
  // 1. インラインメディアを含む / 'REJECT_ALWAYS_MARKER' を含む → 400（GATEWAY_REJECTION）
  // 2. 'RETRY_429_MARKER' を含む → 429
  // 3. stream: true → SSE（text/event-stream）で 'ok' の 1 チャンク + [DONE]
  // 4. それ以外 → 通常の JSON 応答で 'ok'
  // listen(0) で OS に空きポートを割り当てさせ、そのポートから baseUrl を作る。
  const { preloadRuntimeFetchModule } = await import(
    '../../utils/runtimeFetchOptions.js'
  );
  await preloadRuntimeFetchModule();

  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      receivedBodies.push(body as Record<string, unknown>);
      const serializedBody = JSON.stringify(body);
      const respond = (status: number, contentType: string, text: string) => {
        res.writeHead(status, { 'Content-Type': contentType });
        res.end(text);
      };
      const hasInlineMedia = requestHasInlineMedia(
        body as Record<string, unknown>,
      );
      if (hasInlineMedia || serializedBody.includes('REJECT_ALWAYS_MARKER')) {
        return respond(400, 'application/json', GATEWAY_REJECTION);
      }
      if (serializedBody.includes('RETRY_429_MARKER')) {
        return respond(429, 'application/json', GATEWAY_REJECTION);
      }
      if (body['stream'] === true) {
        const chunk = completion('chat.completion.chunk', {
          delta: { role: 'assistant', content: 'ok' },
        });
        return respond(
          200,
          'text/event-stream',
          `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`,
        );
      }
      respond(
        200,
        'application/json',
        JSON.stringify({
          ...completion('chat.completion', {
            message: { role: 'assistant', content: 'ok' },
          }),
          usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}/v1`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
});

// 【補足】ローカルの偽ゲートウェイを向いた本物の OpenAIContentGenerator を組み立てる。
// maxRetries: 0 で SDK 内部のリトライを止め、receivedBodies の件数がパイプライン自身の
// 再試行回数だけを表すようにしている。cliConfig は必要なメソッドだけを持つ最小スタブで、
// `as unknown as Config` は型チェックを回避するための二段キャスト（Java の強制キャストに近い）。
function createGenerator(modalities?: InputModalities): OpenAIContentGenerator {
  const contentGeneratorConfig: ContentGeneratorConfig = {
    model: MODEL,
    apiKey: 'test-key',
    baseUrl,
    authType: AuthType.USE_OPENAI,
    maxRetries: 0,
    ...(modalities ? { modalities } : {}),
  };
  const cliConfig = {
    getCliVersion: () => '0.0.0-test',
    getProxy: () => undefined,
    getSessionId: () => 'test-session',
  } as unknown as Config;
  const provider = new DefaultOpenAICompatibleProvider(
    contentGeneratorConfig,
    cliConfig,
  );
  return new OpenAIContentGenerator(
    contentGeneratorConfig,
    cliConfig,
    provider,
  );
}

/** Clears the wire log, then sends one non-streaming request. （ワイヤログ（receivedBodies）をクリアしてから、非ストリーミングのリクエストを 1 回送る） */
function generate(
  modalities: InputModalities | undefined,
  contents: Content[],
  promptId: string,
): Promise<GenerateContentResponse> {
  receivedBodies.length = 0;
  const generator = createGenerator(modalities);
  return generator.generateContent({ model: MODEL, contents }, promptId);
}

/** Like `generate`, but returns what the request rejected with. （`generate` と同様だが、リクエストが失敗したときの例外を戻り値として返す） */
async function generateError(
  ...args: Parameters<typeof generate>
): Promise<unknown> {
  try {
    await generate(...args);
  } catch (error) {
    return error;
  }
  return undefined;
}

const hasOkText = (response: GenerateContentResponse) =>
  response.candidates?.[0]?.content?.parts?.some((part) => part.text === 'ok');

// 【補足】テキスト + インラインメディア（inlineData）を含む Gemini 形式の会話履歴を作る。
// text 引数にマーカー文字列を入れると、偽ゲートウェイの応答（常に 400 / 429）を切り替えられる。
function mediaBearingContents(
  media: MediaCase = MEDIA_CASES[0]!,
  text = 'what is in this file?',
): Content[] {
  return [
    {
      role: 'user',
      parts: [
        { text },
        {
          inlineData: {
            mimeType: media.mimeType,
            data: media.name === 'image' ? TINY_JPEG_BASE64 : 'base64data',
            displayName: `${media.name}.bin`,
          },
        },
      ],
    },
  ];
}

// 【補足】converter がメディアの代わりに入れるテキストのプレースホルダー
// （"Unsupported image file" 等）が本文に含まれるかを調べる。
function bodyHasPlaceholder(
  body: Record<string, unknown>,
  placeholder = 'Unsupported image file',
): boolean {
  return JSON.stringify(body).includes(placeholder);
}

function bodyHasPartType(
  body: Record<string, unknown>,
  type: WireMediaType,
): boolean {
  return JSON.stringify(body).includes(`"type":"${type}"`);
}

describe('issue #10693: gateway 400 on media-bearing OpenAI-compatible requests', () => {
  // 【補足】4 種のメディアそれぞれで: 1 回目はメディアのパート付きで送られて 400、2 回目は
  // メディアがプレースホルダーに置き換わって成功し、合計ちょうど 2 回の送信で 'ok' が返ることを確認する。
  // it.each はテーブル駆動テスト（JUnit の @ParameterizedTest 相当）で、'$name' はケースのプロパティで置換される。
  it.each(MEDIA_CASES)(
    'recovers $name by retrying once with the media degraded to a placeholder',
    async (media) => {
      const response = await generate(
        media.modalities,
        mediaBearingContents(media),
        `prompt-10693-${media.name}`,
      );

      expect(hasOkText(response)).toBe(true);
      expect(receivedBodies).toHaveLength(2);
      expect(bodyHasPartType(receivedBodies[0]!, media.wireType)).toBe(true);
      expect(requestHasInlineMedia(receivedBodies[1]!)).toBe(false);
      expect(
        bodyHasPlaceholder(
          receivedBodies[1]!,
          `Unsupported ${media.name} file`,
        ),
      ).toBe(true);
    },
  );

  // 【補足】ストリーミング経路（generateContentStream）でも同じ劣化再試行が働くことを確認する。
  // collect() は非同期イテレーター（AsyncGenerator）を最後まで読んで配列にするテスト用ヘルパー。
  it('recovers the streaming path after the media-bearing request is rejected', async () => {
    receivedBodies.length = 0;
    const generator = createGenerator({ image: true });

    const stream = await generator.generateContentStream(
      { model: MODEL, contents: mediaBearingContents() },
      'prompt-10693-stream',
    );
    const responses: GenerateContentResponse[] = await collect(stream);

    expect(responses.some(hasOkText)).toBe(true);
    expect(receivedBodies).toHaveLength(2);
    expect(requestHasInlineMedia(receivedBodies[0]!)).toBe(true);
    expect(requestHasInlineMedia(receivedBodies[1]!)).toBe(false);
    expect(bodyHasPlaceholder(receivedBodies[1]!)).toBe(true);
  });

  // 【補足】劣化させた再試行も失敗した場合は、再試行側のエラー（同じ 400 や別の 429）がそのまま
  // 表面化し、再試行は 1 回だけ（合計 2 回送信）で無限ループしないことを確認する。
  it.each([
    ['the same 400', 'REJECT_ALWAYS_MARKER', 400],
    ['a different 429', 'RETRY_429_MARKER', 429],
  ] as const)(
    'surfaces %s when the degraded retry fails',
    async (_, marker, status) => {
      const caught = await generateError(
        { image: true },
        mediaBearingContents(MEDIA_CASES[0]!, marker),
        'prompt-10693-retry-failure',
      );

      expect(getErrorStatus(caught)).toBe(status);
      expect(receivedBodies).toHaveLength(2);
      expect(requestHasInlineMedia(receivedBodies[1]!)).toBe(false);
      expect(bodyHasPlaceholder(receivedBodies[1]!)).toBe(true);
    },
  );

  // 【補足】テキストだけのリクエストは通常どおり 1 回の送信で終わる（余計な再試行が無い）ことを確認する。
  it('keeps text-only requests on the single-attempt path', async () => {
    const response = await generate(
      { image: true },
      [{ role: 'user', parts: [{ text: 'plain text turn' }] }],
      'prompt-10693-text',
    );

    expect(hasOkText(response)).toBe(true);
    expect(receivedBodies).toHaveLength(1);
  });

  it('leaves the explicit modality-off placeholder path unchanged', async () => {
    // No modalities set → the converter's existing placeholder path fires
    // on the first attempt; the gateway never sees an image part.
    // モダリティ未設定 → 1 回目の時点で converter の既存のプレースホルダー経路が働くので、
    // ゲートウェイが画像パートを目にすることは無い。
    const response = await generate(
      undefined,
      mediaBearingContents(),
      'prompt-10693-off',
    );

    expect(hasOkText(response)).toBe(true);
    expect(receivedBodies).toHaveLength(1);
    expect(requestHasInlineMedia(receivedBodies[0]!)).toBe(false);
    expect(bodyHasPlaceholder(receivedBodies[0]!)).toBe(true);
  });

  it('surfaces non-media 400s unchanged, without a degradation retry', async () => {
    // No media in this request, so the gateway's 400 cannot be the media
    // shape and must reach the user as before.
    // このリクエストにはメディアが無いので、ゲートウェイの 400 はメディア形式が原因ではあり得ず、
    // 従来どおりユーザーに届かなければならない。
    // 【補足】劣化再試行の条件（wireRequestHasMediaContent）が効いて、送信が 1 回で終わることも確認する。
    const caught = await generateError(
      { image: true },
      [userText('some REJECT_ALWAYS_MARKER request')],
      'prompt-10693-non-media',
    );

    expect(caught).toBeDefined();
    expect(getErrorStatus(caught)).toBe(400);
    expect(receivedBodies).toHaveLength(1);
  });
});
