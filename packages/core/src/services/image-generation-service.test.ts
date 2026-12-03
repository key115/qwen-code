/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// packages/core/src/services/image-generation-service.ts のユニットテスト。
// generateImage() は画像生成 API（DashScope の multimodal-generation 形式、または
// MiniMax の image_generation 形式）に POST し、返ってきた画像 URL から PNG を
// ダウンロードしてバイト列として返す。画像生成ツール packages/core/src/tools/image-gen.ts
// から使われる。fetch は引数 fetchFn で差し替え（依存性注入）、DNS 解決などの
// ネットワークポリシー判定（resolveNetworkTarget）はモックにしている。
// 主な検証観点: リクエスト形式、プロバイダー別スキーマ、SSRF（内部アドレスへの
// アクセス）対策、PNG 検証とサイズ上限、署名付き URL を漏らさないこと、リダイレクト上限。

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  generateImage,
  normalizeImageGenerationBaseUrl,
} from './image-generation-service.js';
import type { ImageGenerationRequest } from './image-generation-service.js';

const networkPolicyMocks = vi.hoisted(() => ({
  resolveNetworkTarget: vi.fn(),
}));

vi.mock('../extension/network-policy.js', () => networkPolicyMocks);

// 【補足】PNG ファイル先頭の 8 バイトのシグネチャ（マジックナンバー）。実装は
// ダウンロード結果がこれで始まるかで「本当に PNG か」を判定する。
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);
const CDN_IMAGE = 'https://cdn.example.com/image.png';

// 【補足】既定では resolveNetworkTarget は「どの URL も安全」として素通しする。
// ブロック対象アドレスの検証をしたいテストだけが mockRejectedValueOnce で上書きする。
beforeEach(() => {
  networkPolicyMocks.resolveNetworkTarget.mockImplementation(
    async (value: string | URL) => ({
      url: value instanceof URL ? value : new URL(value),
    }),
  );
});

// 【補足】以下は fetch の戻り値として使うレスポンスの生成ヘルパー。Response は
// Node.js 18+ に組み込まれた Web 標準の Fetch API のクラス。
/** A 200 JSON response without a content-type header. （content-type ヘッダー無しの 200 JSON レスポンス） */
const bare = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200 });
/** A JSON response with an `application/json` content-type. （content-type が `application/json` の JSON レスポンス） */
const typed = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
/** A 200 download response with an `image/png` content-type. （content-type が `image/png` の 200 ダウンロードレスポンス） */
const pngResponse = (bytes: BodyInit = PNG_BYTES) =>
  new Response(bytes, {
    status: 200,
    headers: { 'content-type': 'image/png' },
  });
// 【補足】Location ヘッダー付きの 302 リダイレクトレスポンス。
const redirect = (location: string) =>
  new Response(null, { status: 302, headers: { location } });

/** A DashScope multimodal-generation result naming one image URL. （画像 URL を 1 つ含む DashScope multimodal-generation の結果） */
// 【補足】`...(cond ? {...} : {})` は条件付きでプロパティを追加するイディオム。
// requestId が無ければ request_id キー自体を出さない。
const dashscope = (image: string, requestId?: string) => ({
  ...(requestId !== undefined ? { request_id: requestId } : {}),
  output: { choices: [{ message: { content: [{ image }] } }] },
});

/** A fetch mock answering each call in turn (an Error rejects). （呼ばれるたびに順番に応答する fetch モック。Error の場合は reject する） */
// 【補足】典型的には 1 番目が生成 API への POST の応答、2 番目以降が画像
// ダウンロード（リダイレクト含む）の応答になる。
function fetchSeq(...answers: Array<Response | Error>) {
  const fetchFn = vi.fn<typeof fetch>();
  for (const answer of answers) {
    if (answer instanceof Error) fetchFn.mockRejectedValueOnce(answer);
    else fetchFn.mockResolvedValueOnce(answer);
  }
  return fetchFn;
}

/** generateImage against the DashScope defaults, with `over` applied. （DashScope 向けの既定値に `over` を上書きして generateImage を呼ぶ） */
const run = (
  fetchFn: typeof fetch,
  over: Partial<ImageGenerationRequest> = {},
) =>
  generateImage({
    baseUrl: 'https://images.example.com/api/v1',
    apiKey: 'secret',
    model: 'qwen-image-2.0',
    prompt: 'poster',
    signal: new AbortController().signal,
    fetchFn,
    ...over,
  });

// 【補足】設定された画像生成エンドポイント URL の正規化と検証。HTTPS 以外や
// URL に認証情報（user:pass@）を含むものは undefined（= 使用不可）にする。
// API キーを平文 HTTP で送ったり URL 経由で漏らしたりしないため。
describe('normalizeImageGenerationBaseUrl', () => {
  it('accepts a user-configured HTTPS endpoint', () => {
    expect(
      normalizeImageGenerationBaseUrl('https://images.example.com/api/v1/'),
    ).toBe('https://images.example.com/api/v1');
  });

  it('accepts a full multimodal generation endpoint', () => {
    const endpoint =
      'https://gateway.example.com/api/v1/services/aigc/multimodal-generation/generation';
    expect(normalizeImageGenerationBaseUrl(endpoint)).toBe(endpoint);
  });

  it('removes repeated trailing slashes from the configured endpoint', () => {
    expect(
      normalizeImageGenerationBaseUrl('https://images.example.com/api/v1///'),
    ).toBe('https://images.example.com/api/v1');
  });

  it('rejects unsafe or malformed endpoints', () => {
    expect(
      normalizeImageGenerationBaseUrl('http://images.example.com/api/v1'),
    ).toBeUndefined();
    expect(
      normalizeImageGenerationBaseUrl(
        'https://user:secret@images.example.com/api/v1',
      ),
    ).toBeUndefined();
  });
});

describe('generateImage', () => {
  // 【補足】基本の成功パス（DashScope）。確認内容:
  // 1) baseUrl に /services/aigc/multimodal-generation/generation が付いた URL へ POST
  // 2) Bearer 認証ヘッダーと JSON ボディ（model, messages, parameters）の形
  // 3) 2 回目の fetch（画像ダウンロード）には API キーを付けず Accept: image/png だけ送る
  //    （CDN などの第三者に API キーを渡さないため）
  it('returns verified image bytes from a synchronous image endpoint', async () => {
    const fetchFn = fetchSeq(
      typed(
        dashscope('https://cdn.example.com/generated/image.png', 'request-1'),
      ),
      pngResponse(),
    );

    const result = await run(fetchFn, {
      prompt: 'A Qwen Code poster',
      size: '1536*864',
    });

    expect(result).toEqual({
      bytes: Buffer.from(PNG_BYTES),
      mimeType: 'image/png',
      requestId: 'request-1',
    });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(fetchFn.mock.calls[0]?.[0]).toBe(
      'https://images.example.com/api/v1/services/aigc/multimodal-generation/generation',
    );
    const requestInit = fetchFn.mock.calls[0]?.[1];
    expect(requestInit?.method).toBe('POST');
    expect(requestInit?.headers).toEqual({
      Authorization: 'Bearer secret',
      'Content-Type': 'application/json',
    });
    expect(fetchFn.mock.calls[1]?.[1]?.headers).toEqual({
      Accept: 'image/png',
    });
    expect(JSON.parse(String(requestInit?.body))).toEqual({
      model: 'qwen-image-2.0',
      input: {
        messages: [{ role: 'user', content: [{ text: 'A Qwen Code poster' }] }],
      },
      parameters: {
        n: 1,
        prompt_extend: true,
        size: '1536*864',
        watermark: false,
      },
    });
  });

  // 【補足】baseUrl のホストが MiniMax（api.minimax.io など）なら MiniMax 形式の
  // リクエストを組み立てる。size '1024*1024' は width/height に分解される。
  it('uses the MiniMax image generation schema for regional base URLs', async () => {
    const fetchFn = fetchSeq(
      typed({
        base_resp: { request_id: 'request-3', status_code: 0 },
        data: { image_urls: ['https://cdn.example.com/generated/mm.png'] },
        metadata: { success_count: 1, failed_count: 0 },
      }),
      pngResponse(),
    );

    const result = await run(fetchFn, {
      baseUrl: 'https://api.minimax.io/v1',
      model: 'image-01',
      prompt: 'A product card',
      size: '1024*1024',
    });

    expect(result).toEqual({
      bytes: Buffer.from(PNG_BYTES),
      mimeType: 'image/png',
      requestId: 'request-3',
    });
    expect(fetchFn.mock.calls[0]?.[0]).toBe(
      'https://api.minimax.io/v1/image_generation',
    );
    expect(JSON.parse(String(fetchFn.mock.calls[0]?.[1]?.body))).toEqual({
      model: 'image-01',
      prompt: 'A product card',
      n: 1,
      prompt_optimizer: true,
      response_format: 'url',
      width: 1024,
      height: 1024,
    });
  });

  it('accepts a full MiniMax image generation endpoint', async () => {
    const fetchFn = fetchSeq(
      bare({
        data: { image_urls: ['https://cdn.example.com/generated/mm.png'] },
      }),
      new Response(PNG_BYTES, { status: 200 }),
    );

    await run(fetchFn, {
      baseUrl: 'https://api.minimaxi.com/v1/image_generation',
      model: 'image-01-live',
    });

    expect(fetchFn.mock.calls[0]?.[0]).toBe(
      'https://api.minimaxi.com/v1/image_generation',
    );
  });

  // 【補足】結果が data: URL（base64 埋め込み）なら、追加の fetch をせずに
  // その場でデコードする（fetch は 1 回だけ）。
  it('decodes MiniMax base64 image responses without downloading', async () => {
    const base64Png = Buffer.from(PNG_BYTES).toString('base64');
    const fetchFn = fetchSeq(
      bare({ data: { image_urls: [`data:image/png;base64,${base64Png}`] } }),
    );

    const result = await run(fetchFn, {
      baseUrl: 'https://api.minimaxi.com/v1',
      model: 'image-01',
    });

    expect(result.bytes).toEqual(Buffer.from(PNG_BYTES));
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  // 【補足】MiniMax は HTTP 200 のままボディの base_resp.status_code でエラーを返す
  // ことがある。HTTP ステータスだけで成功と判断しないことを確認する。
  it('surfaces MiniMax application errors returned with HTTP 200', async () => {
    const fetchFn = fetchSeq(
      bare({
        base_resp: { status_code: 1008, status_msg: 'insufficient balance' },
      }),
    );

    await expect(
      run(fetchFn, { baseUrl: 'https://api.minimax.io/v1', model: 'image-01' }),
    ).rejects.toThrow('Image generation failed (1008: insufficient balance).');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  // 【補足】DNS リバインディング対策。resolveNetworkTarget が検証済みの IP を返す
  // lookup 関数を返した場合、ダウンロード時の fetch に dispatcher（undici の接続設定）
  // を渡し、検証時と同じ IP に接続を固定（pin）する。検証後に DNS の答えが内部
  // アドレスへ変わっても、そこへ接続しないようにするため。
  it('pins the validated result hostname for the download connection', async () => {
    const lookup = vi.fn();
    networkPolicyMocks.resolveNetworkTarget.mockResolvedValueOnce({
      url: new URL('https://cdn.example.com/generated/image.png'),
      lookup,
    });
    const fetchFn = fetchSeq(
      bare(dashscope('https://cdn.example.com/generated/image.png')),
      new Response(PNG_BYTES, { status: 200 }),
    );

    await run(fetchFn);

    expect(fetchFn.mock.calls[1]?.[1]).toEqual(
      expect.objectContaining({ dispatcher: expect.anything() }),
    );
  });

  it('reports throttling without attempting a download', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      typed(
        {
          code: 'Throttling',
          message: 'Requests rate limit exceeded',
          request_id: 'request-2',
        },
        429,
      ),
    );

    await expect(run(fetchFn)).rejects.toThrow(/rate limit/i);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  // 【補足】SSRF（サーバー側リクエストフォージェリ）対策。API の応答に含まれる画像 URL が
  // HTTP やループバックアドレスなら、ダウンロードせずに拒否する（fetch は 1 回だけ）。
  it('rejects an unsafe result URL before downloading it', async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(typed(dashscope('http://127.0.0.1/private.png')));

    await expect(run(fetchFn)).rejects.toThrow(/safe public HTTPS/i);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  // 【補足】ホスト名は一見安全でも、DNS 解決結果がクラウドのメタデータサーバー
  // （169.254.169.254）などのブロック対象なら拒否する。
  it('rejects a result hostname that resolves to a blocked address', async () => {
    networkPolicyMocks.resolveNetworkTarget.mockRejectedValueOnce(
      new Error('host resolved to 169.254.169.254'),
    );
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        typed(dashscope('https://images.example.com/private.png')),
      );

    await expect(run(fetchFn)).rejects.toThrow(/safe public HTTPS/i);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  // 【補足】ダウンロード内容の検証を表駆動で確認する（[テスト名, 応答の生成関数, 期待エラー]）。
  // PNG でない・シグネチャが途中までしか一致しない・Content-Length が上限
  // （10 MiB）を超える、のいずれも拒否する。
  it.each<[string, () => Response, RegExp]>([
    [
      'rejects a download that is not a PNG image',
      () =>
        new Response('not an image', {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        }),
      /valid PNG/i,
    ],
    [
      'rejects a download with only a partial PNG signature',
      () => pngResponse(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0])),
      /valid PNG/i,
    ],
    [
      'rejects an image response above the download byte limit',
      () =>
        new Response(null, {
          status: 200,
          headers: {
            'content-length': String(10 * 1024 * 1024 + 1),
            'content-type': 'image/png',
          },
        }),
      /byte limit/i,
    ],
  ])('%s', async (_title, download, error) => {
    const fetchFn = fetchSeq(typed(dashscope(CDN_IMAGE)), download());

    await expect(run(fetchFn)).rejects.toThrow(error);
  });

  // 【補足】署名付き URL（クエリに一時的な認証情報を含む）は、エラーメッセージ経由で
  // ログやモデルへの出力に漏れてはならない。fetch 失敗時・ストリーム読み取り失敗時の
  // どちらでも、固定の汎用メッセージに置き換えられることを確認する。
  const signedUrl = `${CDN_IMAGE}?signature=temporary-secret`;

  /** The download failure is reported without the signed URL. （ダウンロード失敗が署名付き URL を含まずに報告されることを確認する） */
  async function expectSignedUrlHidden(download: Response | Error) {
    const request = run(fetchSeq(typed(dashscope(signedUrl)), download));

    await expect(request).rejects.toThrow(
      'Generated image download failed before completion.',
    );
    await expect(request).rejects.not.toThrow(signedUrl);
  }

  it('does not expose a signed result URL when its download fails', () =>
    expectSignedUrlHidden(new Error(`Failed to fetch ${signedUrl}`)));

  it('does not expose a signed result URL when its response stream fails', () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error(`Failed to read ${signedUrl}`));
      },
    });
    return expectSignedUrlHidden(new Response(body, { status: 200 }));
  });
});

describe('generateImage redirect handling', () => {
  const dashscopeResult = () =>
    bare(dashscope('https://api.example.com/image.png'));

  it('follows a valid 302 → 200 redirect chain and returns the PNG', async () => {
    const fetchFn = fetchSeq(
      dashscopeResult(),
      redirect('https://cdn.example.com/final.png'),
      pngResponse(),
    );

    const result = await run(fetchFn);

    expect(result.bytes).toEqual(Buffer.from(PNG_BYTES));
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  // 【補足】リダイレクトは実装側で手動で辿り（各ホップで安全性を再検証するため）、
  // 回数上限を超えたらエラーにする。無限リダイレクトのループを防ぐ。
  it('rejects when redirects exceed the maximum allowed', async () => {
    const fetchFn = fetchSeq(
      dashscopeResult(),
      // MAX_DOWNLOAD_REDIRECTS + 1 consecutive redirects
      // MAX_DOWNLOAD_REDIRECTS + 1 回連続のリダイレクト
      ...Array.from({ length: 4 }, () =>
        redirect('https://cdn.example.com/next.png'),
      ),
    );

    await expect(run(fetchFn)).rejects.toThrow(/exceeded.*redirects/i);
  });
});

// 【補足】プロキシ等が返す HTML のエラーページでも JSON 解析で落ちず、
// HTTP ステータスを含むエラーメッセージになることを確認する。
describe('generateImage error body handling', () => {
  it('reports HTTP status when the error body is not JSON', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('<html><body>502 Bad Gateway</body></html>', {
        status: 502,
        headers: { 'content-type': 'text/html' },
      }),
    );

    await expect(run(fetchFn)).rejects.toThrow(/HTTP 502/);
  });
});
