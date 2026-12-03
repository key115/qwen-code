/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: providers.ts のプロバイダーアダプター（外部の検索・記憶サービスとの HTTP 通信部）の単体テスト。
//   - GenericHttpSearchV1Adapter: 既存の知識ベース/RAG サービス向けの単純な検索 API（POST /v1/context/search）
//   - Mem0PlatformV3Adapter: Mem0 Platform（クラウド版 Mem0）の V3 API。検索と書き込み（remember）
//   - Mem0CompatibleAdapter: プリセット（mem0-presets.ts）で API 形式を切り替える Mem0 互換サーバー向け
//     （Mem0 v2 / Platform V3 / OSS REST / Aliyun PolarDB）
//   - createMemoryWriter(): 設定から書き込み可能なアダプターを作る（書き込み非対応なら undefined）
// モックの fetch ではなく、127.0.0.1 の空きポートに本物の HTTP サーバー（startServer）を立てて通信させ、
// 受け取ったリクエスト（パス・ヘッダー・本文）と、応答をどう解釈するかを検証する。
// 共通の方針: 検索先・保存先のスコープは設定で固定してリクエストに埋め込み、モデル由来の値では変えない。
// 書き込みは非冪等なのでリトライせず、結果が確定できなければ unknown にする。
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { renderExternalContext } from './context.js';
import {
  createMemoryWriter,
  GenericHttpSearchV1Adapter,
  Mem0CompatibleAdapter,
  Mem0PlatformV3Adapter,
} from './providers.js';
import type { Mem0CompatibleProviderConfig, Mem0PresetId } from './types.js';

// 【補足】各テストで起動した HTTP サーバーを閉じる関数の一覧。afterEach でまとめて閉じる。
const closeServers: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(closeServers.splice(0).map((close) => close()));
});

// 【補足】Generic HTTP Search V1 の検証。Bearer 認証で { query, limit } だけを送り、{ items: [...] } を受け取る契約。
describe('GenericHttpSearchV1Adapter', () => {
  // 【補足】送信本文が query と limit だけ（tenant や filter などの範囲指定を含まない）であること、認証・Accept ヘッダーを確認する。
  // 応答の変換規則も確認する:
  //   - content がない項目は捨てる
  //   - メタデータ（title / uri / updated_at / score）の型が不正でも、項目自体は捨てずにそのフィールドだけ落とす
  //   - score: null は score なしとして扱う、updated_at（snake_case）は updatedAt に変換する
  //   - アダプター段階では長さを切り詰めない（切り詰めは context.ts の renderExternalContext() の役割）
  it('sends only query and limit without discarding content for bad metadata', async () => {
    let requestBody: unknown;
    let authorization: string | undefined;
    let accept: string | undefined;
    const baseUrl = await startServer(async (request, response) => {
      requestBody = JSON.parse(await readBody(request));
      authorization = request.headers.authorization;
      accept = request.headers.accept;
      json(response, {
        items: [
          {
            id: 'valid',
            content: 'repository policy',
            title: 'Policy',
            score: 0.82,
            updated_at: '2026-07-23T00:00:00Z',
          },
          { id: 'invalid-without-content' },
          {
            id: 'invalid-score',
            content: 'bad',
            title: 42,
            uri: false,
            updated_at: [],
            score: 'high',
          },
          { id: 'nullable-score', content: 'real', score: null },
          {
            id: 'large',
            content: 'x'.repeat(150_000),
            title: 't'.repeat(3000),
            uri: `https://example.com/${'u'.repeat(5000)}`,
          },
          { id: 'i'.repeat(2000), content: 'oversized id' },
        ],
      });
    });
    const adapter = new GenericHttpSearchV1Adapter({
      type: 'generic-http-search-v1',
      baseUrl,
      tokenEnv: 'TOKEN',
      token: 'credential',
    });

    const items = await adapter.search({
      query: 'deployment',
      limit: 5,
      signal: AbortSignal.timeout(1000),
    });

    expect(requestBody).toEqual({ query: 'deployment', limit: 5 });
    expect(authorization).toBe('Bearer credential');
    expect(accept).toBe('application/json');
    expect(JSON.stringify(requestBody)).not.toMatch(
      /tenant|repository|namespace|filter/i,
    );
    expect(items.slice(0, 3)).toEqual([
      {
        id: 'valid',
        content: 'repository policy',
        title: 'Policy',
        score: 0.82,
        updatedAt: '2026-07-23T00:00:00Z',
      },
      { id: 'invalid-score', content: 'bad' },
      { id: 'nullable-score', content: 'real' },
    ]);
    expect(items[3]).toMatchObject({ id: 'large' });
    expect(items[3]?.content).toHaveLength(150_000);
    expect(items[3]?.title).toHaveLength(3000);
    expect(items[3]?.uri).toHaveLength(5020);
    expect(items[4]?.id).toHaveLength(2000);
  });

  // 【補足】件数上限（limit）は無効な項目を除いた「後」に適用する。先に 5 件で切ると、無効な 5 件で枠が埋まり有効な結果が消えてしまう。
  it('filters invalid entries before applying the result limit', async () => {
    const baseUrl = await startServer((_request, response) => {
      json(response, {
        items: [
          ...Array.from({ length: 5 }, (_, index) => ({
            id: `invalid-${index}`,
          })),
          { id: 'valid', content: 'repository policy' },
        ],
      });
    });

    await expect(searchGeneric(baseUrl)).resolves.toEqual([
      { id: 'valid', content: 'repository policy' },
    ]);
  });

  // 【補足】URL の安全性検査（http-client.ts の validateProviderBaseUrl）がアダプター生成時に行われることを確認する:
  // ループバック以外の HTTP、ユーザー情報入りの URL、パス付きの URL はコンストラクターで例外になる。
  it('requires HTTPS except for explicit loopback HTTP', () => {
    const config = {
      type: 'generic-http-search-v1' as const,
      tokenEnv: 'TOKEN',
      token: 'credential',
    };
    expect(
      () =>
        new GenericHttpSearchV1Adapter({
          ...config,
          baseUrl: 'http://context.example.com',
        }),
    ).toThrow('Provider URL must use HTTPS or loopback HTTP.');
    expect(
      () =>
        new GenericHttpSearchV1Adapter({
          ...config,
          baseUrl: 'https://user:password@context.example.com',
        }),
    ).toThrow('Provider URL must not contain credentials');
    expect(
      () =>
        new GenericHttpSearchV1Adapter({
          ...config,
          baseUrl: 'https://context.example.com/safe-prefix',
        }),
    ).toThrow('Provider URL must not contain credentials, path');
  });

  // 【補足】リダイレクトは追従せず、不正な応答として扱う。
  it('rejects redirects', async () => {
    const baseUrl = await startServer((_request, response) => {
      response.writeHead(302, { location: 'https://other.example.com' });
      response.end();
    });

    await expect(searchGeneric(baseUrl)).rejects.toThrow(
      'External context provider returned an invalid response.',
    );
  });

  // 【補足】content-length ヘッダーで 1 MiB 超を宣言された応答は、本文を読む前に拒否する。
  it('rejects a declared response larger than 1 MiB', async () => {
    const baseUrl = await startServer((_request, response) => {
      response.writeHead(200, {
        'content-length': String(1024 * 1024 + 1),
        'content-type': 'application/json',
      });
      response.end('{}');
    });

    await expect(searchGeneric(baseUrl)).rejects.toThrow(
      'External context provider returned an invalid response.',
    );
  });

  // 【補足】content-length がなくても、実際に受信した量が 1 MiB を超えた時点で拒否する（2 回に分けて書き込み、合計 1 MiB + 1 バイト）。
  it('rejects a streamed response larger than 1 MiB', async () => {
    const baseUrl = await startServer((_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.write('x'.repeat(512 * 1024));
      response.end('x'.repeat(512 * 1024 + 1));
    });

    await expect(searchGeneric(baseUrl)).rejects.toThrow(
      'External context provider returned an invalid response.',
    );
  });

  // 【補足】429（レート制限）や 500 でも自動リトライはしない（リクエスト数 1）。エラーメッセージは固定文言で、上流の詳細は含めない。
  it.each([429, 500])('rejects HTTP %s without retrying', async (status) => {
    let requestCount = 0;
    const baseUrl = await startServer((_request, response) => {
      requestCount += 1;
      response.writeHead(status);
      response.end('upstream detail');
    });
    const adapter = new GenericHttpSearchV1Adapter({
      type: 'generic-http-search-v1',
      baseUrl,
      tokenEnv: 'TOKEN',
      token: 'credential',
    });

    await expect(
      adapter.search({
        query: 'query',
        limit: 5,
        signal: AbortSignal.timeout(1000),
      }),
    ).rejects.toThrow('External context provider rejected the request.');
    expect(requestCount).toBe(1);
  });

  // 【補足】壊れた JSON は「不正な応答」エラーになる。
  it('rejects invalid JSON', async () => {
    const invalidUrl = await startServer((_request, response) => {
      response.end('{');
    });
    const adapter = new GenericHttpSearchV1Adapter({
      type: 'generic-http-search-v1',
      baseUrl: invalidUrl,
      tokenEnv: 'TOKEN',
      token: 'credential',
    });

    await expect(
      adapter.search({
        query: 'query',
        limit: 5,
        signal: AbortSignal.timeout(1000),
      }),
    ).rejects.toThrow(
      'External context provider returned an invalid response.',
    );
  });

  // 【補足】JSON としては正しくても、items 配列を持たないなど期待した形（エンベロープ）でなければ拒否する。
  it('rejects a valid JSON response with an invalid envelope', async () => {
    const baseUrl = await startServer((_request, response) => {
      json(response, {});
    });

    await expect(searchGeneric(baseUrl)).rejects.toThrow(
      'External context provider returned an invalid response.',
    );
  });

  // 【補足】不正な UTF-8 バイト列（0xc3 0x28）を含む応答も「不正な応答」エラーになる。
  it('rejects invalid UTF-8 as a provider response error', async () => {
    const invalidUrl = await startServer((_request, response) => {
      response.end(Buffer.from([0xc3, 0x28]));
    });
    const adapter = new GenericHttpSearchV1Adapter({
      type: 'generic-http-search-v1',
      baseUrl: invalidUrl,
      tokenEnv: 'TOKEN',
      token: 'credential',
    });

    await expect(
      adapter.search({
        query: 'query',
        limit: 5,
        signal: AbortSignal.timeout(1000),
      }),
    ).rejects.toThrow(
      'External context provider returned an invalid response.',
    );
  });

  // 【補足】サーバーの応答（200ms 後）より先に中断シグナル（10ms のタイムアウト）が発火した場合、
  // 「リクエストが完了しなかった」という固定メッセージのエラーになる。タイムアウトかキャンセルかなどの細かい分類は外部に公開しない。
  it('reports an interrupted request without a public error taxonomy', async () => {
    const delayedUrl = await startServer(
      async (_request, response) =>
        new Promise<void>((resolve) => {
          setTimeout(() => {
            json(response, { items: [] });
            resolve();
          }, 200);
        }),
    );
    const adapter = new GenericHttpSearchV1Adapter({
      type: 'generic-http-search-v1',
      baseUrl: delayedUrl,
      tokenEnv: 'TOKEN',
      token: 'credential',
    });

    await expect(
      adapter.search({
        query: 'query',
        limit: 5,
        signal: AbortSignal.timeout(10),
      }),
    ).rejects.toThrow('External context provider request did not complete.');
  });
});

// 【補足】Mem0 Platform V3 アダプターの検証（検索と書き込み）。eventId は非同期書き込みの受付 ID（UUID 形式）の例。
describe('Mem0PlatformV3Adapter', () => {
  const eventId = '123e4567-e89b-12d3-a456-426614174000';

  // 【補足】書き込み可能なアダプターは Mem0 の場合だけ作られ、Generic HTTP では undefined になる（書き込みツールが登録されない）。
  it('creates a writer only for the Mem0 provider', () => {
    expect(
      createMemoryWriter({
        type: 'mem0-platform-v3',
        apiKeyEnv: 'MEM0_API_KEY',
        apiKey: 'project-key',
        appId: 'fixed-repository',
      }),
    ).toBeInstanceOf(Mem0PlatformV3Adapter);
    expect(
      createMemoryWriter({
        type: 'generic-http-search-v1',
        baseUrl: 'https://context.example.com',
        tokenEnv: 'TOKEN',
        token: 'credential',
      }),
    ).toBeUndefined();
  });

  // 【補足】テスト用に接続先 URL を差し込める（第 2 引数）が、その場合も URL 検査を行い、プロジェクトキーを危険な宛先に送らない。
  it('validates an injected test origin before sending a project key', () => {
    const config = {
      type: 'mem0-platform-v3' as const,
      apiKeyEnv: 'MEM0_API_KEY',
      apiKey: 'project-key',
      appId: 'fixed-repository',
    };
    expect(
      () =>
        new Mem0PlatformV3Adapter(
          config,
          new URL('http://context.example.com'),
        ),
    ).toThrow('Provider URL must use HTTPS or loopback HTTP.');
    expect(
      () =>
        new Mem0PlatformV3Adapter(
          config,
          new URL('https://context.example.com/prefix'),
        ),
    ).toThrow('Provider URL must not contain credentials, path');
  });

  // 【補足】検索リクエストの形を確認する: パス /v3/memories/search/、`Token <キー>` 形式の認証、
  // filters.app_id は設定の値で固定、top_k は呼び出し側の limit（99）に関わらず 5 固定、閾値 0.1、rerank 無効。
  // 応答の memory フィールドは共通形式の content に変換される。
  it('binds app_id and fixed V3 search options in the adapter', async () => {
    let requestBody: unknown;
    let requestPath: string | undefined;
    let authorization: string | undefined;
    let accept: string | undefined;
    const baseUrl = await startServer(async (request, response) => {
      requestPath = request.url;
      requestBody = JSON.parse(await readBody(request));
      authorization = request.headers.authorization;
      accept = request.headers.accept;
      json(response, {
        results: [
          {
            id: 'memory-1',
            memory: 'repository policy',
            score: 0.9,
          },
        ],
      });
    });
    const adapter = mem0Adapter(baseUrl);

    const items = await adapter.search({
      query: 'deployment',
      limit: 99,
      signal: AbortSignal.timeout(1000),
    });

    expect(requestPath).toBe('/v3/memories/search/');
    expect(authorization).toBe('Token project-key');
    expect(accept).toBe('application/json');
    expect(requestBody).toEqual({
      query: 'deployment',
      filters: { app_id: 'fixed-repository' },
      top_k: 5,
      threshold: 0.1,
      rerank: false,
    });
    expect(items).toEqual([
      { id: 'memory-1', content: 'repository policy', score: 0.9 },
    ]);
  });

  // 【補足】書き込みリクエストの形を確認する: パス /v3/memories/add/、内容はそのまま（前後の空白・改行・絵文字を保持）、
  // app_id は設定で固定、infer: false（Mem0 側の LLM による要約・抽出をさせない）。
  // PENDING + event_id の応答は accepted（非同期で受付済み、保存完了は未確認）になる。
  it('sends one exact direct-import write with fixed provider binding', async () => {
    const content = '  Keep 🙂 this\nexactly.  ';
    let requestCount = 0;
    let requestBody: unknown;
    let requestPath: string | undefined;
    let authorization: string | undefined;
    const baseUrl = await startServer(async (request, response) => {
      requestCount += 1;
      requestPath = request.url;
      authorization = request.headers.authorization;
      requestBody = JSON.parse(await readBody(request));
      json(response, { status: 'PENDING', event_id: eventId });
    });

    await expect(
      mem0Adapter(baseUrl).remember({
        content,
        signal: AbortSignal.timeout(1000),
      }),
    ).resolves.toEqual({
      status: 'accepted',
      providerOperationId: eventId,
    });
    expect(requestCount).toBe(1);
    expect(requestPath).toBe('/v3/memories/add/');
    expect(authorization).toBe('Token project-key');
    expect(requestBody).toEqual({
      messages: [{ role: 'user', content }],
      app_id: 'fixed-repository',
      infer: false,
    });
  });

  // 【補足】同じ内容を 2 回書き込んでも、アダプター側で重複排除（キャッシュ）せず、毎回リクエストを送ることを確認する。
  // 承認された書き込みを黙って捨てないため。
  it('does not deduplicate repeated approved content', async () => {
    let requestCount = 0;
    const baseUrl = await startServer((_request, response) => {
      requestCount += 1;
      json(response, { status: 'PENDING', event_id: eventId });
    });
    const adapter = mem0Adapter(baseUrl);
    const remember = () =>
      adapter.remember({
        content: 'repository policy',
        signal: AbortSignal.timeout(1000),
      });

    await expect(remember()).resolves.toMatchObject({
      status: 'accepted',
    });
    await expect(remember()).resolves.toMatchObject({
      status: 'accepted',
    });
    expect(requestCount).toBe(2);
  });

  // 【補足】書き込み応答の解釈規則（保守的に判定する）:
  //   - SUCCEEDED → stored（event_id が UUID 形式なら providerOperationId として添える）
  //   - PENDING で event_id がない／UUID 形式でない、SUCCEEDED でも event_id が不正、未知の status、空オブジェクト、配列 → unknown
  it.each([
    [{ status: 'SUCCEEDED' }, { status: 'stored' }],
    [
      { status: 'SUCCEEDED', event_id: eventId },
      { status: 'stored', providerOperationId: eventId },
    ],
    [{ status: 'PENDING' }, { status: 'unknown' }],
    [{ status: 'PENDING', event_id: 'not-a-uuid' }, { status: 'unknown' }],
    [{ status: 'SUCCEEDED', event_id: 'not-a-uuid' }, { status: 'unknown' }],
    [{ status: 'UNKNOWN', event_id: eventId }, { status: 'unknown' }],
    [{}, { status: 'unknown' }],
    [[], { status: 'unknown' }],
  ])('maps Mem0 write response %#', async (responseBody, expected) => {
    const baseUrl = await startServer((_request, response) => {
      json(response, responseBody);
    });

    await expect(
      mem0Adapter(baseUrl).remember({
        content: 'repository policy',
        signal: AbortSignal.timeout(1000),
      }),
    ).resolves.toEqual(expected);
  });

  // 【補足】Mem0 が明示的に FAILED を返した場合は failed（確実に保存されていない）。プロバイダーのメッセージは結果に含めない。
  it('maps an explicit Mem0 failure to a stable failed result', async () => {
    const baseUrl = await startServer((_request, response) => {
      json(response, {
        status: 'FAILED',
        message: 'provider details must stay private',
      });
    });

    await expect(
      mem0Adapter(baseUrl).remember({
        content: 'repository policy',
        signal: AbortSignal.timeout(1000),
      }),
    ).resolves.toEqual({ status: 'failed' });
  });

  // 【補足】400 / 401 / 403 / 404 は「リクエストが拒否された」と確定できるので failed。リトライはしない。
  it.each([400, 401, 403, 404])(
    'returns failed for definitive HTTP %s rejections',
    async (status) => {
      let requestCount = 0;
      const baseUrl = await startServer((_request, response) => {
        requestCount += 1;
        response.writeHead(status);
        response.end('private upstream detail');
      });

      await expect(
        mem0Adapter(baseUrl).remember({
          content: 'repository policy',
          signal: AbortSignal.timeout(1000),
        }),
      ).resolves.toEqual({ status: 'failed' });
      expect(requestCount).toBe(1);
    },
  );

  // 【補足】302 / 408 / 429 / 500 は、サーバー側で保存されたかどうか分からないので unknown。リトライもしない。
  it.each([302, 408, 429, 500])(
    'returns unknown for HTTP %s without retrying',
    async (status) => {
      let requestCount = 0;
      const baseUrl = await startServer((_request, response) => {
        requestCount += 1;
        response.writeHead(status, {
          location: 'https://other.example.com',
        });
        response.end('private upstream detail');
      });

      await expect(
        mem0Adapter(baseUrl).remember({
          content: 'repository policy',
          signal: AbortSignal.timeout(1000),
        }),
      ).resolves.toEqual({ status: 'unknown' });
      expect(requestCount).toBe(1);
    },
  );

  // 【補足】応答が壊れた JSON・宣言サイズ超過・接続の切断・タイムアウト（最後のケースだけシグナルを 10ms にする）の場合も、
  // 保存された可能性を否定できないので unknown にする。
  // `Parameters<typeof startServer>[0]` は「startServer の第 1 引数の型」を取り出す TS の型演算。
  it('returns unknown for malformed, oversized, interrupted, and timed-out responses', async () => {
    const handlers: Array<Parameters<typeof startServer>[0]> = [
      (_request, response) => response.end('{'),
      (_request, response) => {
        response.setHeader('content-length', String(1024 * 1024 + 1));
        response.end('{}');
      },
      (_request, response) => response.destroy(),
      async (_request, response) => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        json(response, { status: 'SUCCEEDED' });
      },
    ];

    for (const [index, handler] of handlers.entries()) {
      const baseUrl = await startServer(handler);
      await expect(
        mem0Adapter(baseUrl).remember({
          content: 'repository policy',
          signal: AbortSignal.timeout(
            index === handlers.length - 1 ? 10 : 1000,
          ),
        }),
      ).resolves.toEqual({ status: 'unknown' });
    }
  });

  // 【補足】ドキュメントにない形式（トップレベルが配列）の検索応答は、推測で解釈せず拒否する。
  it('rejects an undocumented top-level array response', async () => {
    const baseUrl = await startServer((_request, response) => {
      json(response, [{ id: 'memory-1', memory: 'repository policy' }]);
    });

    await expect(
      mem0Adapter(baseUrl).search({
        query: 'deployment',
        limit: 5,
        signal: AbortSignal.timeout(1000),
      }),
    ).rejects.toThrow(
      'External context provider returned an invalid response.',
    );
  });

  // 【補足】Mem0 と Generic HTTP で同じ内容の結果が返った場合、整形後のモデル向け文字列が完全に一致することを確認する。
  // プロバイダーの違いがモデルから見えないよう、共通形式に正規化されていることの検証。
  it('normalizes Mem0 and Generic HTTP results to the same context', async () => {
    const genericUrl = await startServer((_request, response) => {
      json(response, {
        items: [{ id: 'one', content: 'same content', score: 0.75 }],
      });
    });
    const mem0Url = await startServer((_request, response) => {
      json(response, {
        results: [{ id: 'one', memory: 'same content', score: 0.75 }],
      });
    });
    const generic = new GenericHttpSearchV1Adapter({
      type: 'generic-http-search-v1',
      baseUrl: genericUrl,
      tokenEnv: 'TOKEN',
      token: 'credential',
    });
    const mem0 = mem0Adapter(mem0Url);

    const [genericItems, mem0Items] = await Promise.all([
      generic.search({
        query: 'same',
        limit: 5,
        signal: AbortSignal.timeout(1000),
      }),
      mem0.search({
        query: 'same',
        limit: 5,
        signal: AbortSignal.timeout(1000),
      }),
    ]);
    expect(renderExternalContext(genericItems)).toBe(
      renderExternalContext(mem0Items),
    );
  });
});

// 【補足】プリセット方式の Mem0 互換アダプターの検証。プリセットごとにパス・認証ヘッダー・本文の形が異なる。
describe('Mem0CompatibleAdapter', () => {
  // 【補足】直接インポート（infer: false での保存）に対応したプリセットなら書き込み可能なアダプターが作られる。
  it('creates a writer for a versioned Mem0 preset', () => {
    expect(
      createMemoryWriter(
        mem0CompatibleConfig(
          'https://mem0.example.com',
          'aliyun-polardb-mysql-2026-08',
          { userId: 'fixed-user' },
        ),
      ),
    ).toBeInstanceOf(Mem0CompatibleAdapter);
  });

  // 【補足】コンストラクターでの設定検証: ループバック以外の HTTP は allowInsecureHttp なしでは拒否（設定方法をメッセージで案内）、
  // basePath に `..` や空白を含むものは拒否、URL にユーザー情報があれば拒否、プリセットが要求しないスコープ（appId）なら拒否。
  it('validates endpoint authority, basePath, and preset scope', () => {
    const config = mem0CompatibleConfig(
      'http://192.0.2.1:8080',
      'aliyun-polardb-mysql-2026-08',
      { userId: 'fixed-user' },
    );
    expect(() => new Mem0CompatibleAdapter(config)).toThrow(
      'Provider URL must use HTTPS or loopback HTTP; set "allowInsecureHttp": true',
    );
    expect(
      () =>
        new Mem0CompatibleAdapter({
          ...config,
          endpoint: { ...config.endpoint, allowInsecureHttp: true },
        }),
    ).not.toThrow();
    expect(
      () =>
        new Mem0CompatibleAdapter({
          ...config,
          endpoint: {
            origin: 'https://mem0.example.com',
            basePath: '/../other',
          },
        }),
    ).toThrow('External context Mem0 base path is invalid.');
    expect(
      () =>
        new Mem0CompatibleAdapter({
          ...config,
          endpoint: {
            origin: 'https://mem0.example.com',
            basePath: '/memory service',
          },
        }),
    ).toThrow('External context Mem0 base path is invalid.');
    expect(
      () =>
        new Mem0CompatibleAdapter({
          ...config,
          endpoint: {
            origin: 'https://key@mem0.example.com',
            basePath: '',
          },
        }),
    ).toThrow('Provider URL must not contain credentials');
    expect(
      () =>
        new Mem0CompatibleAdapter({
          ...config,
          scope: { appId: 'unused' },
        }),
    ).toThrow('External context Mem0 scope is invalid.');
  });

  // 【補足】プリセットごとの検索リクエストの形を表形式で確認する（basePath '/proxy' の下に各パスが付く）:
  //   - mem0-v2: /v2/memories/search、limit、agent_id はトップレベル、user_id は filters 内、Token 認証
  //   - mem0-platform-v3: /v3/memories/search/、top_k / threshold / rerank、app_id は filters 内
  //   - mem0-oss-rest-2026-08: /search、X-API-Key ヘッダーで認証、user_id と agent_id は filters 内、応答は content フィールド
  //   - aliyun-polardb-mysql-2026-08: /v2/memories/search、top_k、agent_id はトップレベル
  // いずれも limit 99 を渡しても上限 5 で送られ、応答中の不正な項目（{}）は除外されることを確認する。
  it.each([
    {
      preset: 'mem0-v2' as const,
      scope: { userId: 'fixed-user', agentId: 'fixed-agent' },
      path: '/proxy/v2/memories/search',
      authorization: 'Token project-key',
      apiKey: undefined,
      responseItem: { id: 'memory-1', memory: 'polardb memory' },
      expectedBody: {
        query: 'deployment',
        limit: 5,
        agent_id: 'fixed-agent',
        filters: { user_id: 'fixed-user' },
      },
      expectedContent: 'polardb memory',
    },
    {
      preset: 'mem0-platform-v3' as const,
      scope: { appId: 'fixed-app' },
      path: '/proxy/v3/memories/search/',
      authorization: 'Token project-key',
      apiKey: undefined,
      responseItem: { id: 'memory-1', memory: 'platform memory' },
      expectedBody: {
        query: 'deployment',
        top_k: 5,
        threshold: 0.1,
        rerank: false,
        filters: { app_id: 'fixed-app' },
      },
      expectedContent: 'platform memory',
    },
    {
      preset: 'mem0-oss-rest-2026-08' as const,
      scope: { userId: 'fixed-user', agentId: 'fixed-agent' },
      path: '/proxy/search',
      authorization: undefined,
      apiKey: 'project-key',
      responseItem: { id: 'memory-1', content: 'oss memory' },
      expectedBody: {
        query: 'deployment',
        top_k: 5,
        filters: { user_id: 'fixed-user', agent_id: 'fixed-agent' },
      },
      expectedContent: 'oss memory',
    },
    {
      preset: 'aliyun-polardb-mysql-2026-08' as const,
      scope: { userId: 'fixed-user', agentId: 'fixed-agent' },
      path: '/proxy/v2/memories/search',
      authorization: 'Token project-key',
      apiKey: undefined,
      responseItem: { id: 'memory-1', memory: 'polardb memory' },
      expectedBody: {
        query: 'deployment',
        top_k: 5,
        agent_id: 'fixed-agent',
        filters: { user_id: 'fixed-user' },
      },
      expectedContent: 'polardb memory',
    },
  ])(
    'maps the $preset search contract',
    async ({
      preset,
      scope,
      path,
      authorization,
      apiKey,
      responseItem,
      expectedBody,
      expectedContent,
    }) => {
      let requestBody: unknown;
      let requestPath: string | undefined;
      let requestAuthorization: string | undefined;
      let requestApiKey: string | string[] | undefined;
      const origin = await startServer(async (request, response) => {
        requestPath = request.url;
        requestBody = JSON.parse(await readBody(request));
        requestAuthorization = request.headers.authorization;
        requestApiKey = request.headers['x-api-key'];
        json(response, { results: [responseItem, {}, responseItem] });
      });

      const items = await new Mem0CompatibleAdapter(
        mem0CompatibleConfig(origin, preset, scope, '/proxy'),
      ).search({
        query: 'deployment',
        limit: 99,
        signal: AbortSignal.timeout(1000),
      });

      expect(requestPath).toBe(path);
      expect(requestAuthorization).toBe(authorization);
      expect(requestApiKey).toBe(apiKey);
      expect(requestBody).toEqual(expectedBody);
      expect(items).toEqual([
        { id: 'memory-1', content: expectedContent },
        { id: 'memory-1', content: expectedContent },
      ]);
    },
  );

  // 【補足】直接インポートで保存した記憶を検索したとき、一部のサーバー（mem0-v2）は保存内容を
  // `[{"role":"user","content":...}]` という JSON 文字列で包んで返す。その場合だけ元の文字列に戻す（unwrap）ことを確認する。
  // 戻すのは「infer: false で、role が user の 1 件のメッセージ」に完全一致する場合に限り、
  // infer: true のもの・assistant のメッセージ・普通のテキストは手を加えずにそのまま返す（無関係な JSON を誤ってデコードしない）。
  it.each([
    {
      preset: 'mem0-v2' as const,
      scope: { userId: 'fixed-user' },
      unwrap: true,
    },
    {
      preset: 'aliyun-polardb-mysql-2026-08' as const,
      scope: { userId: 'fixed-user' },
      unwrap: false,
    },
    {
      preset: 'mem0-platform-v3' as const,
      scope: { appId: 'fixed-app' },
      unwrap: false,
    },
  ])(
    'preserves direct-import text for $preset without decoding unrelated JSON',
    async ({ preset, scope, unwrap }) => {
      const content =
        '  Keep 🙂 this\nexactly. [{"role":"user","content":"literal JSON"}]  ';
      const wrapped = JSON.stringify([
        { role: 'user', content, created_at: null, timestamp: null },
      ]);
      const unrelated = JSON.stringify([
        { role: 'assistant', content: 'not our direct import' },
      ]);
      const origin = await startServer(async (request, response) => {
        await readBody(request);
        json(response, {
          results: [
            { id: 'imported', memory: wrapped, infer: false, score: 0.9 },
            { id: 'literal-json', memory: wrapped, infer: true },
            { id: 'other-message', memory: unrelated, infer: false },
            { id: 'plain', memory: 'older plain text', infer: false },
          ],
        });
      });
      const items = await new Mem0CompatibleAdapter(
        mem0CompatibleConfig(origin, preset, scope),
      ).search({
        query: 'deployment',
        limit: 5,
        signal: AbortSignal.timeout(1000),
      });
      expect(items).toEqual([
        { id: 'imported', content: unwrap ? content : wrapped, score: 0.9 },
        { id: 'literal-json', content: wrapped },
        { id: 'other-message', content: unrelated },
        { id: 'plain', content: 'older plain text' },
      ]);
    },
  );

  // 【補足】OSS REST と PolarDB の直接インポート書き込みの形を確認する: パス・認証方式の違い、
  // 本文は messages + user_id + agent_id + infer: false。応答の results[0].id と event: 'ADD' から stored と判定する。
  it.each([
    {
      preset: 'mem0-oss-rest-2026-08' as const,
      path: '/memories',
      scope: { userId: 'fixed-user', agentId: 'fixed-agent' },
      authorization: undefined,
      apiKey: 'project-key',
    },
    {
      preset: 'aliyun-polardb-mysql-2026-08' as const,
      path: '/v1/memories',
      scope: { userId: 'fixed-user', agentId: 'fixed-agent' },
      authorization: 'Token project-key',
      apiKey: undefined,
    },
  ])(
    'maps the $preset direct-import contract conservatively',
    async ({ preset, path, scope, authorization, apiKey }) => {
      const content = '  Keep 🙂 this\nexactly.  ';
      let requestCount = 0;
      let requestBody: unknown;
      let requestPath: string | undefined;
      let requestAuthorization: string | undefined;
      let requestApiKey: string | string[] | undefined;
      const origin = await startServer(async (request, response) => {
        requestCount += 1;
        requestPath = request.url;
        requestBody = JSON.parse(await readBody(request));
        requestAuthorization = request.headers.authorization;
        requestApiKey = request.headers['x-api-key'];
        json(response, { results: [{ id: 'memory-1', event: 'ADD' }] });
      });

      await expect(
        new Mem0CompatibleAdapter(
          mem0CompatibleConfig(origin, preset, scope),
        ).remember({ content, signal: AbortSignal.timeout(1000) }),
      ).resolves.toEqual({
        status: 'stored',
        providerOperationId: 'memory-1',
      });
      expect(requestCount).toBe(1);
      expect(requestPath).toBe(path);
      expect(requestAuthorization).toBe(authorization);
      expect(requestApiKey).toBe(apiKey);
      expect(requestBody).toEqual({
        messages: [{ role: 'user', content }],
        user_id: 'fixed-user',
        agent_id: 'fixed-agent',
        infer: false,
      });
    },
  );

  // 【補足】Platform V3 プリセットでは、PENDING + event_id の応答は accepted（非同期受付のみ）として扱う。
  it('keeps Platform V3 event responses asynchronous', async () => {
    const eventId = '123e4567-e89b-12d3-a456-426614174000';
    const origin = await startServer((_request, response) => {
      json(response, { status: 'PENDING', event_id: eventId });
    });

    await expect(
      new Mem0CompatibleAdapter(
        mem0CompatibleConfig(origin, 'mem0-platform-v3', {
          appId: 'fixed-app',
        }),
      ).remember({
        content: 'repository policy',
        signal: AbortSignal.timeout(1000),
      }),
    ).resolves.toEqual({
      status: 'accepted',
      providerOperationId: eventId,
    });
  });

  // 【補足】直接インポートの応答に event_id しかなく、記憶の id がない場合は「保存された証拠」にならないので unknown。
  it('does not treat a direct-import event_id as proof of storage', async () => {
    const origin = await startServer((_request, response) => {
      json(response, { results: [{ event_id: 'event-1' }] });
    });

    await expect(
      new Mem0CompatibleAdapter(
        mem0CompatibleConfig(origin, 'aliyun-polardb-mysql-2026-08', {
          userId: 'fixed-user',
        }),
      ).remember({
        content: 'repository policy',
        signal: AbortSignal.timeout(1000),
      }),
    ).resolves.toEqual({ status: 'unknown' });
  });

  // 【補足】直接インポートが 500 で失敗した場合、保存されたか不明なので unknown で、再送はしない。
  it('does not retry an ambiguous direct-import failure', async () => {
    let requestCount = 0;
    const origin = await startServer((_request, response) => {
      requestCount += 1;
      response.writeHead(500);
      response.end('private upstream detail');
    });

    await expect(
      new Mem0CompatibleAdapter(
        mem0CompatibleConfig(origin, 'mem0-oss-rest-2026-08', {
          userId: 'fixed-user',
        }),
      ).remember({
        content: 'repository policy',
        signal: AbortSignal.timeout(1000),
      }),
    ).resolves.toEqual({ status: 'unknown' });
    expect(requestCount).toBe(1);
  });
});

// 【補足】プリセット方式の Mem0 設定を作るヘルパー。credential は環境変数から解決済みの資格情報を表す。
// `Mem0CompatibleProviderConfig['scope']` は型のプロパティ型を取り出すインデックスアクセス型。
function mem0CompatibleConfig(
  origin: string,
  preset: Mem0PresetId,
  scope: Mem0CompatibleProviderConfig['scope'],
  basePath = '',
): Mem0CompatibleProviderConfig {
  return {
    type: 'mem0',
    preset,
    endpoint: { origin, basePath },
    credentialEnv: 'MEM0_API_KEY',
    credential: 'project-key',
    scope,
  };
}

// 【補足】テスト用 HTTP サーバーを接続先にした Mem0 Platform V3 アダプターを作るヘルパー。
function mem0Adapter(baseUrl: string) {
  return new Mem0PlatformV3Adapter(
    {
      type: 'mem0-platform-v3',
      apiKeyEnv: 'MEM0_API_KEY',
      apiKey: 'project-key',
      appId: 'fixed-repository',
    },
    new URL(baseUrl),
  );
}

// 【補足】Generic HTTP アダプターで 1 回検索するだけのヘルパー（応答のエラー処理を確かめるテストで使う）。
async function searchGeneric(baseUrl: string) {
  const adapter = new GenericHttpSearchV1Adapter({
    type: 'generic-http-search-v1',
    baseUrl,
    tokenEnv: 'TOKEN',
    token: 'credential',
  });
  return adapter.search({
    query: 'query',
    limit: 5,
    signal: AbortSignal.timeout(1000),
  });
}

// 【補足】127.0.0.1 の空きポートで HTTP サーバーを起動し、その URL（http://127.0.0.1:<port>）を返すヘルパー。
// handler が同期でも非同期でも扱えるよう Promise.resolve で包み、例外時は接続を破棄する
// （`void` は「この Promise の完了を待たない」ことを明示し、lint の未処理 Promise 警告を避ける書き方）。
async function startServer(
  handler: (
    request: IncomingMessage,
    response: ServerResponse,
  ) => void | Promise<void>,
): Promise<string> {
  const server = createServer((request, response) => {
    void Promise.resolve(handler(request, response)).catch(() => {
      response.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError);
      resolve();
    });
  });
  closeServers.push(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

// 【補足】リクエスト本文を最後まで読み、UTF-8 文字列として返すヘルパー。
async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

// 【補足】JSON 応答を返すヘルパー。
function json(response: ServerResponse, body: unknown): void {
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify(body));
}
