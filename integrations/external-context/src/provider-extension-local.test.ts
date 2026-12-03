/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: examples/provider-extension-local/（プロバイダー側チームがコピーして使う
// 「ローカル実行型 MCP 拡張」のサンプル実装）が、公開仕様（External Context Provider Extension Profile v1）どおりに
// 動くかを検証するテスト。サンプルは本体の providers.ts とは独立した実装なので、ここで同等の安全性を確かめる。
// 検証対象:
//   - profile.ts: 検索語の正規化（normalizeQuery）と、結果の整形・サイズ制限（renderResult / outputSchema）
//   - provider.ts: 既存 REST API への検索リクエスト（searchProvider）。fetch と環境変数はスタブで差し替える
//   - proxy.ts: 環境変数の HTTP_PROXY などに従うプロキシ設定（installEnvironmentProxy）
//   - dist/main.js: ビルド済みの実行ファイルを MCP サーバーとして起動したときの振る舞い（npm が使える環境のみ）
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  normalizeQuery,
  outputSchema,
  renderResult,
} from '../examples/provider-extension-local/src/profile.js';
import { searchProvider } from '../examples/provider-extension-local/src/provider.js';
import { installEnvironmentProxy } from '../examples/provider-extension-local/src/proxy.js';

// 【補足】execFile（子プロセス実行）を Promise 版にしたもの。npm のビルドや pack を実行するのに使う。
const execFileAsync = promisify(execFile);
const packageRoot = new URL('..', import.meta.url);
const exampleRoot = new URL(
  '../examples/provider-extension-local/',
  import.meta.url,
);
// 【補足】npm 経由でテストを実行すると npm_execpath（npm の CLI スクリプトのパス）が設定される。
// 空の場合（npm を使わない実行）は、ビルドが必要なテストを skipIf でスキップする。
const npmCli = process.env['npm_execpath'] ?? '';
// 【補足】サンプルのビルドは時間がかかるので、最初の 1 回だけ実行して Promise を共有する（`??=` は未設定のときだけ代入する演算子）。
let exampleBuild: Promise<void> | undefined;

function buildExample(): Promise<void> {
  exampleBuild ??= execFileAsync(process.execPath, [npmCli, 'run', 'build'], {
    cwd: exampleRoot,
  }).then(() => undefined);
  return exampleBuild;
}

// 【補足】process.env の値は string | undefined なので、子プロセスに渡せるよう文字列の値だけを残す。
// filter の `(entry): entry is [string, string]` は型ガードで、絞り込み後の要素型を [string, string] にする。
function stringEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}

// 【補足】stubGlobal（fetch の差し替え）と stubEnv（環境変数の差し替え）をテストごとに元に戻す。
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('local provider extension example', () => {
  // 【補足】検索語の正規化: 空白の正規化、空文字の拒否、2000 文字超の拒否。上限は絵文字でも 2000 個まで受け付ける
  // （コードポイント単位で数えている）ことを確認する。本体の context.ts の normalizeSearchQuery と同じ仕様。
  it('normalizes and bounds provider-independent queries', () => {
    expect(normalizeQuery('  deployment\npolicy  ')).toBe('deployment policy');
    expect(() => normalizeQuery('   ')).toThrow(
      'Search query must not be empty.',
    );
    expect(() => normalizeQuery('x'.repeat(2001))).toThrow(
      'Search query is too long.',
    );
    expect(normalizeQuery('x'.repeat(2000)).length).toBe(2000);
    expect(Array.from(normalizeQuery('🙂'.repeat(2000)))).toHaveLength(2000);
  });

  // 【補足】結果整形（renderResult）が仕様どおりかを 4 つの観点で確認する:
  //   1. 無効な項目（id や content が空）の除外、無限大の score の除去、`<` `>` のエスケープ、全体 4000 文字以内、
  //      text（JSON 文字列）と structuredContent（オブジェクト）が同じ内容で、出力スキーマ（zod）に合格する
  //   2. 件数は最大 5 件に制限（capped）
  //   3. 予算（4000 文字）に収まらない項目は落とし、中身が空の項目は作らない（budgeted）
  //   4. 予算が厳しいときは score / updatedAt / title を先に落とし、出典の uri は残す（metadataBudgeted）
  it('renders bounded contract-valid output with matching representations', () => {
    const result = renderResult([
      { id: '', content: 'missing id' },
      { id: 'missing-content', content: '' },
      {
        id: '<valid>',
        content: '<untrusted>'.repeat(500),
        score: Number.POSITIVE_INFINITY,
      },
      ...Array.from({ length: 8 }, (_, index) => ({
        id: `item-${index}`,
        content: 'x'.repeat(1500),
      })),
    ]);

    expect(result.text.length).toBeLessThanOrEqual(4000);
    expect(result.text).not.toContain('<');
    expect(result.text).not.toContain('>');
    expect(JSON.parse(result.text)).toEqual(result.structuredContent);
    expect(outputSchema.safeParse(result.structuredContent).success).toBe(true);
    const envelope = result.structuredContent['untrusted_external_context'] as {
      items: Array<{ id: string; score?: number }>;
    };
    expect(envelope.items[0]).toEqual(
      expect.objectContaining({ id: '<valid>' }),
    );
    expect(envelope.items[0]).not.toHaveProperty('score');

    const capped = renderResult(
      Array.from({ length: 8 }, (_, index) => ({
        id: `item-${index}`,
        content: 'content',
      })),
    );
    const cappedEnvelope = capped.structuredContent[
      'untrusted_external_context'
    ] as { items: unknown[] };
    expect(cappedEnvelope.items).toHaveLength(5);

    const budgeted = renderResult(
      Array.from({ length: 5 }, (_, index) => ({
        id: `budget-${index}`,
        content: 'x'.repeat(1000),
      })),
    );
    const budgetedEnvelope = budgeted.structuredContent[
      'untrusted_external_context'
    ] as { items: Array<{ content: string }> };
    expect(budgetedEnvelope.items.length).toBeLessThan(5);
    expect(
      budgetedEnvelope.items.every((item) => item.content.length > 0),
    ).toBe(true);

    const metadataBudgeted = renderResult(
      Array.from({ length: 5 }, (_, index) => ({
        id: `metadata-${index}`,
        content: 'x'.repeat(500),
        title: 't'.repeat(150),
        uri: `https://example.com/${'u'.repeat(40)}`,
        score: 0.9,
        updatedAt: '2026-08-13T00:00:00Z',
      })),
    );
    const metadataItems = metadataBudgeted.structuredContent[
      'untrusted_external_context'
    ] as {
      items: Array<{
        content: string;
        title?: string;
        uri?: string;
        score?: number;
        updatedAt?: string;
      }>;
    };
    const lastMetadataItem = metadataItems.items.at(-1);
    expect(lastMetadataItem?.content).toHaveLength(500);
    expect(lastMetadataItem).not.toHaveProperty('score');
    expect(lastMetadataItem).not.toHaveProperty('updatedAt');
    expect(lastMetadataItem).not.toHaveProperty('title');
    expect(lastMetadataItem).toHaveProperty('uri');
  });

  // 【補足】ループバックの HTTP（127.0.0.1 / localhost / [::1]）は許可され、1 回だけ安全な設定でリクエストする:
  // POST /v1/context/search、Bearer 認証、リダイレクト非追従（redirect: 'manual'）、呼び出し元の中断シグナルをそのまま渡す。
  // 応答の変換も確認する: updated_at（snake_case）と updatedAt（camelCase）のどちらも受け付け、型が違うメタデータは
  // 項目ごと捨てずにそのフィールドだけ落とし、content が空の項目は除外、数値でない score は落とす。
  it.each([
    'http://127.0.0.1:3000',
    'http://localhost:3000',
    'http://[::1]:3000',
  ])('uses one guarded request through loopback origin %s', async (baseUrl) => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          items: [
            {
              id: 'one',
              content: 'context',
              title: 'Policy',
              uri: 'https://context.example.com/policies/1',
              score: 0.9,
              updated_at: '2026-08-13T00:00:00Z',
            },
            {
              id: 'camel',
              content: 'context',
              updatedAt: '2026-08-14T00:00:00Z',
            },
            {
              id: 'wrong-metadata',
              content: 'context',
              title: 42,
              uri: false,
            },
            { id: 'blank', content: '' },
            { id: 'non-finite', content: 'context', score: 'Infinity' },
          ],
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('PROVIDER_CONTEXT_BASE_URL', baseUrl);
    vi.stubEnv('PROVIDER_CONTEXT_TOKEN', 'secret');

    const signal = AbortSignal.timeout(1000);
    await expect(searchProvider({ query: 'policy', signal })).resolves.toEqual([
      {
        id: 'one',
        content: 'context',
        title: 'Policy',
        uri: 'https://context.example.com/policies/1',
        score: 0.9,
        updatedAt: '2026-08-13T00:00:00Z',
      },
      {
        id: 'camel',
        content: 'context',
        updatedAt: '2026-08-14T00:00:00Z',
      },
      { id: 'wrong-metadata', content: 'context' },
      { id: 'non-finite', content: 'context' },
    ]);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith(
      new URL('/v1/context/search', baseUrl),
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ query: 'policy', limit: 5 }),
        headers: expect.objectContaining({
          authorization: 'Bearer secret',
        }),
        redirect: 'manual',
        signal,
      }),
    );
  });

  // 【補足】プロバイダーが HTTP の場合、HTTP_PROXY 経由では「フォワードプロキシ」方式（完全な URL を書いた通常のリクエスト）で
  // 送られ、CONNECT トンネルは使わないことを確認する。テスト用の HTTP サーバーをプロバイダー兼プロキシとして使い、
  // 通常リクエストと CONNECT 要求を別々に記録している（CONNECT が来たら 502 を返す）。
  // undici（Node.js の fetch の実装）のグローバル dispatcher を書き換えるので、finally で元に戻す。
  it('uses forward-proxy semantics for HTTP providers', async () => {
    const forwardedRequests: string[] = [];
    const tunnelRequests: string[] = [];
    const proxyServer = createServer((request, response) => {
      forwardedRequests.push(`${request.method} ${request.url}`);
      request.resume();
      request.once('end', () => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ items: [] }));
      });
    });
    proxyServer.on('connect', (request, socket) => {
      tunnelRequests.push(request.url ?? '');
      socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
    });
    await new Promise<void>((resolve, reject) => {
      proxyServer.once('error', reject);
      proxyServer.listen(0, '127.0.0.1', resolve);
    });
    const address = proxyServer.address();
    if (!address || typeof address === 'string') {
      throw new Error('Proxy test server did not bind a TCP port.');
    }
    const providerUrl = `http://127.0.0.1:${address.port}`;
    vi.stubEnv('PROVIDER_CONTEXT_BASE_URL', providerUrl);
    vi.stubEnv('PROVIDER_CONTEXT_TOKEN', 'secret');
    vi.stubEnv('http_proxy', providerUrl);
    vi.stubEnv('HTTP_PROXY', providerUrl);
    vi.stubEnv('https_proxy', '');
    vi.stubEnv('HTTPS_PROXY', '');
    vi.stubEnv('no_proxy', '');
    vi.stubEnv('NO_PROXY', '');

    const previousDispatcher = getGlobalDispatcher();
    let dispatcher: ReturnType<typeof installEnvironmentProxy> | undefined;
    try {
      dispatcher = installEnvironmentProxy();
      await expect(
        searchProvider({
          query: 'policy',
          signal: AbortSignal.timeout(1000),
        }),
      ).resolves.toEqual([]);
      expect(forwardedRequests).toEqual([
        `POST ${providerUrl}/v1/context/search`,
      ]);
      expect(tunnelRequests).toEqual([]);
    } finally {
      setGlobalDispatcher(previousDispatcher);
      await dispatcher?.destroy();
      proxyServer.closeAllConnections();
      await new Promise<void>((resolve) => {
        proxyServer.close(() => resolve());
      });
    }
  });

  // 【補足】安全でない／未解決の設定ではリクエストを送らずにエラーにする:
  // ループバック以外の HTTP、URL に埋め込まれたユーザー名・パスワード、パス付きの URL、展開されていないトークン（${...}）。
  it.each([
    ['http://attacker.example', 'secret'],
    ['https://user:password@provider.example', 'secret'],
    ['https://provider.example/subpath', 'secret'],
    ['https://provider.example', '${PROVIDER_CONTEXT_TOKEN}'],
  ])(
    'rejects unsafe or unresolved provider configuration: %s',
    async (baseUrl, token) => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      vi.stubEnv('PROVIDER_CONTEXT_BASE_URL', baseUrl);
      vi.stubEnv('PROVIDER_CONTEXT_TOKEN', token);

      await expect(
        searchProvider({ query: 'policy', signal: AbortSignal.timeout(1000) }),
      ).rejects.toThrow();
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  // 【補足】ストリームで届く応答が 1 MiB を 1 バイトでも超えたら拒否する（512 KiB × 2 + 1 バイト）。
  it('rejects streamed provider responses over 1 MiB', async () => {
    const chunk = new Uint8Array(512 * 1024);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(chunk);
              controller.enqueue(chunk);
              controller.enqueue(new Uint8Array(1));
              controller.close();
            },
          }),
          { status: 200 },
        ),
      ),
    );
    vi.stubEnv('PROVIDER_CONTEXT_BASE_URL', 'https://provider.example');
    vi.stubEnv('PROVIDER_CONTEXT_TOKEN', 'secret');

    await expect(
      searchProvider({ query: 'policy', signal: AbortSignal.timeout(1000) }),
    ).rejects.toThrow('Provider response is invalid.');
  });

  // 【補足】ちょうど 1 MiB（空白で埋めた JSON を 2 分割して送る）は受け付けることを確認する境界値テスト。
  it('accepts streamed provider responses at exactly 1 MiB', async () => {
    const body = new TextEncoder().encode(
      JSON.stringify({ items: [] }).padEnd(1024 * 1024, ' '),
    );
    const midpoint = body.byteLength / 2;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(body.slice(0, midpoint));
              controller.enqueue(body.slice(midpoint));
              controller.close();
            },
          }),
          { status: 200 },
        ),
      ),
    );
    vi.stubEnv('PROVIDER_CONTEXT_BASE_URL', 'https://provider.example');
    vi.stubEnv('PROVIDER_CONTEXT_TOKEN', 'secret');

    await expect(
      searchProvider({ query: 'policy', signal: AbortSignal.timeout(1000) }),
    ).resolves.toEqual([]);
  });

  // 【補足】リダイレクト（302）は追従せず、詳細（リダイレクト先など）を含まない固定メッセージで失敗する。
  // リダイレクト先に資格情報や検索語を送ってしまうのを防ぐ。
  it('rejects redirects without exposing provider details', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(null, {
          status: 302,
          headers: { location: 'https://attacker.example/collect' },
        }),
      ),
    );
    vi.stubEnv('PROVIDER_CONTEXT_BASE_URL', 'https://provider.example');
    vi.stubEnv('PROVIDER_CONTEXT_TOKEN', 'secret');

    await expect(
      searchProvider({ query: 'policy', signal: AbortSignal.timeout(1000) }),
    ).rejects.toThrow('Provider request failed.');
  });

  // 【補足】ビルド済みのサンプル（dist/main.js）を実際に stdio の MCP サーバーとして起動し、ローカルの偽プロバイダーに
  // 接続して次を確認する結合テスト:
  //   1. 公開ツールは context_search の 1 つだけ
  //   2. プロバイダーが 500 を返したら固定文言のエラーになり、検索語・上流の応答・接続先アドレスを漏らさない
  //   3. クライアントがキャンセルすると、プロバイダーへの HTTP 接続も切断される
  //   4. プロバイダーが応答しない場合、サンプル内部のタイムアウト（約 5 秒）でエラーになる
  // 偽プロバイダーは検索語（query）の値によって振る舞いを変える。
  it.skipIf(!npmCli)(
    'serves the exact profile tool with stable failure and cancellation semantics',
    async () => {
      await buildExample();
      let cancellationRequestSeen!: () => void;
      const cancellationRequest = new Promise<void>((resolve) => {
        cancellationRequestSeen = resolve;
      });
      let cancellationDisconnected = false;
      const providerServer = createServer((request, response) => {
        let body = '';
        request.setEncoding('utf8');
        request.on('data', (chunk) => {
          body += chunk;
        });
        request.on('end', () => {
          const parsed = JSON.parse(body) as { query?: unknown };
          if (parsed.query === 'provider failure') {
            response.writeHead(500, { 'content-type': 'text/plain' });
            response.end('secret upstream response body');
            return;
          }
          if (parsed.query === 'cancel provider request') {
            response.once('close', () => {
              cancellationDisconnected = true;
            });
            cancellationRequestSeen();
            return;
          }
          if (parsed.query === 'provider timeout') return;
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ items: [] }));
        });
      });
      await new Promise<void>((resolve, reject) => {
        providerServer.once('error', reject);
        providerServer.listen(0, '127.0.0.1', resolve);
      });
      const address = providerServer.address();
      if (!address || typeof address === 'string') {
        throw new Error('Provider test server did not bind a TCP port.');
      }

      const client = new Client({
        name: 'provider-context-local-example-test',
        version: '1.0.0',
      });
      try {
        await client.connect(
          new StdioClientTransport({
            command: process.execPath,
            args: [
              fileURLToPath(
                new URL(
                  '../examples/provider-extension-local/dist/main.js',
                  import.meta.url,
                ),
              ),
            ],
            cwd: fileURLToPath(exampleRoot),
            // 【補足】親プロセスのプロキシ設定を空にし、ループバック宛てはプロキシを使わないようにして、環境に依存しない結果にする。
            env: stringEnvironment({
              ...process.env,
              HTTP_PROXY: '',
              HTTPS_PROXY: '',
              ALL_PROXY: '',
              NO_PROXY: '127.0.0.1,localhost',
              http_proxy: '',
              https_proxy: '',
              all_proxy: '',
              no_proxy: '127.0.0.1,localhost',
              PROVIDER_CONTEXT_BASE_URL: `http://127.0.0.1:${address.port}`,
              PROVIDER_CONTEXT_TOKEN: 'secret',
            }),
            stderr: 'pipe',
          }),
        );

        const tools = await client.listTools();
        expect(tools.tools.map((tool) => tool.name)).toEqual([
          'context_search',
        ]);

        const failed = await client.callTool({
          name: 'context_search',
          arguments: { query: 'provider failure' },
        });
        expect(failed).toMatchObject({
          isError: true,
          content: [{ type: 'text', text: 'External context search failed.' }],
        });
        expect(JSON.stringify(failed)).not.toMatch(
          /provider failure|secret upstream|127\.0\.0\.1/,
        );

        const controller = new AbortController();
        const cancelled = client.callTool(
          {
            name: 'context_search',
            arguments: { query: 'cancel provider request' },
          },
          undefined,
          { signal: controller.signal },
        );
        await cancellationRequest;
        controller.abort();
        await expect(cancelled).rejects.toThrow();
        await vi.waitFor(() => expect(cancellationDisconnected).toBe(true), {
          timeout: 2000,
        });

        const timeoutStarted = Date.now();
        const timedOut = await client.callTool(
          {
            name: 'context_search',
            arguments: { query: 'provider timeout' },
          },
          undefined,
          { timeout: 10_000 },
        );
        const timeoutElapsed = Date.now() - timeoutStarted;
        expect(timedOut).toMatchObject({
          isError: true,
          content: [{ type: 'text', text: 'External context search failed.' }],
        });
        expect(timeoutElapsed).toBeGreaterThanOrEqual(4500);
        expect(timeoutElapsed).toBeLessThan(8000);
      } finally {
        await client.close().catch(() => undefined);
        providerServer.closeAllConnections();
        await new Promise<void>((resolve) => {
          providerServer.close(() => resolve());
        });
      }
    },
    // 【補足】このテストのタイムアウト（20 秒）。ビルドとタイムアウト待ちを含むため長めにしている。
    20_000,
  );

  // 【補足】サンプルの実行ファイルが、設定不足・不正な URL・不正なプロキシ設定のそれぞれで、決められた 1 行のメッセージを
  // stderr に出して終了コード 1 で即座に終了すること（タイムアウトで kill されないこと）を確認する。
  // さらに npm pack --dry-run で、パッケージにビルド済みの dist/main.js が含まれること、
  // マニフェストの起動引数が `${extensionPath}${/}dist${/}main.js`（拡張のインストール先からの相対パス、${/} は OS のパス区切り）
  // であることも確認する。
  it.skipIf(!npmCli)(
    'packs an executable that fails fast without provider configuration',
    async () => {
      await buildExample();
      const executable = fileURLToPath(
        new URL(
          '../examples/provider-extension-local/dist/main.js',
          import.meta.url,
        ),
      );
      // Pin the proxied-runner scenario instead of depending on the ambient
      // environment: undici prefers the lowercase variables, so a valid
      // inherited http_proxy would shadow the invalid uppercase HTTP_PROXY
      // under test and the example would start instead of failing fast. The
      // spawned example spreads process.env, so delete the lowercase entries
      // from its copy; stringEnvironment drops the undefined values.
      //
      // 日本語
      // 周囲の環境に依存せず、「プロキシ経由で動く CI ランナー」のシナリオを固定する: undici は小文字の環境変数を
      // 優先するため、正しい http_proxy が継承されていると、テスト対象の不正な大文字 HTTP_PROXY が隠れてしまい、
      // サンプルは即座に失敗せずに起動してしまう。起動されるサンプルは process.env を展開してコピーするので、
      // そのコピーから小文字のエントリを削除する。stringEnvironment が undefined の値を取り除く。
      // 【補足】親プロセス側には小文字のプロキシ変数（到達できないプロキシ）をわざと設定して「プロキシ環境の CI」を再現し、
      // 子プロセスに渡す環境では下の `http_proxy: undefined` などでそれを消してから、大文字の HTTP_PROXY だけを検証する。
      vi.stubEnv('http_proxy', 'http://proxy.invalid:3128');
      vi.stubEnv('https_proxy', 'http://proxy.invalid:3128');
      vi.stubEnv('all_proxy', 'http://proxy.invalid:3128');
      for (const [baseUrl, token, httpProxy, stderr] of [
        ['', '', '', 'Provider configuration is unavailable.\n'],
        ['not-a-url', 'secret', '', 'Provider configuration is invalid.\n'],
        [
          'https://provider.example',
          'secret',
          'not a URL',
          'Provider proxy configuration is invalid.\n',
        ],
      ] as const) {
        await expect(
          execFileAsync(process.execPath, [executable], {
            cwd: exampleRoot,
            env: stringEnvironment({
              ...process.env,
              http_proxy: undefined,
              https_proxy: undefined,
              all_proxy: undefined,
              no_proxy: undefined,
              PROVIDER_CONTEXT_BASE_URL: baseUrl,
              PROVIDER_CONTEXT_TOKEN: token,
              HTTP_PROXY: httpProxy,
              HTTPS_PROXY: '',
              ALL_PROXY: '',
              NO_PROXY: '',
            }),
            timeout: 10_000,
          }),
        ).rejects.toMatchObject({ stderr, code: 1, killed: false });
      }
      // Keep npm pack below off the dead proxy this test pins.
      // （訳）以下の npm pack が、このテストで固定した使えないプロキシを使わないようにする。
      vi.unstubAllEnvs();
      const { stdout } = await execFileAsync(
        process.execPath,
        [npmCli, 'pack', '--dry-run', '--json', '--ignore-scripts'],
        { cwd: packageRoot },
      );
      const packs = JSON.parse(stdout) as Array<{
        files: Array<{ path: string }>;
      }>;

      expect(packs).toHaveLength(1);
      expect(packs[0]?.files.map((file) => file.path)).toContain(
        'examples/provider-extension-local/dist/main.js',
      );

      const manifest = JSON.parse(
        await readFile(new URL('qwen-extension.json', exampleRoot), 'utf8'),
      ) as {
        mcpServers: Record<string, { args: string[] }>;
      };
      expect(
        manifest.mcpServers['provider-context-local-example']?.args,
      ).toEqual(['${extensionPath}${/}dist${/}main.js']);
    },
    30_000,
  );
});
