import { it, expect, vi } from 'vitest';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import { JavaManagedAgentClient } from './java-managed-agent-client';
import { artifact } from './managed-tool-result.test-fixtures';
// 【補足】このファイルの役割: ツール結果の成果物（artifact）を取得する通信層、すなわち
// JavaManagedAgentClient の readArtifactRange()（Range 指定の部分取得）/ openArtifactStream()（ストリーム取得）
// （java-managed-agent-client.ts の artifactContent()）と、プロバイダーの toolResults.downloadArtifact() を検証する。
// 一部のテストは node:http で 127.0.0.1 の任意ポート（listen(0)）に本物の HTTP サーバーを立て、
// 実際の fetch の挙動（429 → Retry-After 待ち → 再試行、中断時の TCP 切断）を確認する。
// 残りは fetch を vi.fn で差し替え、再試行回数や送信ヘッダーを確認する。
// artifact は managed-tool-result.test-fixtures.ts の成果物雛形（sha256 = revision、byte_length 等）。

// 【補足】1 回目に 429（Retry-After: 1 秒）、2 回目に 206 Partial Content を返す実サーバーで、
// クライアントが 1 回だけ待って再試行し、範囲データ 'hello' を受け取れることを検証する。
// ETag は sha256 と一致させてある（不一致だと別内容とみなして拒否される）。第 3 引数 5000 はテストのタイムアウト（ms）。
it('recovers a bounded range after real HTTP 429 Retry-After', async () => {
  let requests = 0;
  const server = createServer((request, response) => {
    requests++;
    if (requests === 1) {
      response.writeHead(429, {
        'content-type': 'application/json',
        'retry-after': '1',
      });
      response.end(
        JSON.stringify({
          error: { code: 'artifact_read_limit', message: 'busy' },
        }),
      );
      return;
    }
    response.writeHead(206, {
      etag: '"' + artifact.sha256 + '"',
      'content-range': 'bytes 0-4/5',
      'content-length': '5',
    });
    response.end('hello');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('address');
  const client = new JavaManagedAgentClient({
    baseUrl: `http://127.0.0.1:${address.port}`,
  });
  try {
    let value: Uint8Array | undefined;
    let failure: unknown;
    try {
      value = await client.readArtifactRange(artifact, 0, 5);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeUndefined();
    expect(new TextDecoder().decode(value)).toBe('hello');
    expect(requests).toBe(2);
  } finally {
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  }
}, 5000);

// 【補足】ヘッダーと最初の 2 バイトだけ送って応答を開いたままにするサーバーで、
// 読み取り途中に AbortController.abort() すると reader.read() が AbortError で失敗し、
// さらにサーバー側の接続も閉じられる（＝通信が本当に止まる）ことを検証する。
// 30ms 待つのは、切断がサーバーの close イベントとして届くのを待つため。
it('aborts an already open real HTTP artifact download stream', async () => {
  let disconnected = false;
  const server = createServer((request, response) => {
    response.on('close', () => {
      disconnected = true;
    });
    response.writeHead(200, {
      etag: '"' + artifact.sha256 + '"',
      'content-length': '5',
    });
    response.write('he');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('address');
  try {
    const controller = new AbortController();
    const client = new JavaManagedAgentClient({
      baseUrl: `http://127.0.0.1:${address.port}`,
    });
    const stream = await client.openArtifactStream(artifact, controller.signal);
    const reader = stream.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('he');
    controller.abort();
    await expect(reader.read()).rejects.toMatchObject({ name: 'AbortError' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(disconnected).toBe(true);
  } finally {
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  }
});

// 【補足】429 / 503 では 1 回だけ再試行し（合計 2 回）、2 回目も 1 回目と同一の URL・ヘッダー
// （Range: bytes=0-4 と If-Match による版固定）で送ることを検証する。
// 再試行で別の範囲や別の版を取ってしまうと、内容が混ざる恐れがあるため。
it.each([429, 503])(
  'retries %s only once with the identical fixed-revision range',
  async (status) => {
    const seen: Array<{ url: string; headers: Array<[string, string]> }> = [];
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async (url, init) => {
        seen.push({
          url: String(url),
          headers: [...new Headers(init?.headers)],
        });
        return new Response(
          JSON.stringify({ error: { code: 'busy', message: 'busy' } }),
          { status, headers: { 'retry-after': '0' } },
        );
      });
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });
    await expect(
      client.readArtifactRange(artifact, 0, 5),
    ).rejects.toMatchObject({ status });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(seen[1]).toEqual(seen[0]);
    expect(Object.fromEntries(seen[0].headers)).toMatchObject({
      range: 'bytes=0-4',
      'if-match': expect.any(String),
    });
  },
);
// 【補足】Retry-After の待機中（5 秒）に中断されたら、待ちを打ち切って AbortError で終わり、
// 2 回目のリクエストを送らないことを検証する。
it('aborts the Retry-After wait without issuing a second request', async () => {
  const abort = new AbortController();
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      new Response('{}', { status: 503, headers: { 'retry-after': '5' } }),
    );
  const client = new JavaManagedAgentClient({
    baseUrl: 'https://product.example',
    fetch: fetchImpl,
  });
  const pending = client.readArtifactRange(artifact, 0, 5, abort.signal);
  await new Promise((resolve) => setTimeout(resolve, 10));
  abort.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

// 【補足】プロバイダー経由のダウンロードで、保存先（sink: saveArtifact の偽実装）が最初のチャンクを
// 受け取った直後に中断した場合、全量を読まずに止まり、サーバー側の接続も閉じられることを検証する。
// 本番では saveArtifact に managed-artifact-download.ts の browserArtifactSave() が使われる。
it('stops a provider download after the sink aborts its first chunk', async () => {
  let closed = false;
  const server = createServer((_request, response) => {
    response.on('close', () => {
      closed = true;
    });
    response.writeHead(200, {
      etag: `"${artifact.sha256}"`,
      'content-length': '5',
    });
    response.write('he');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('address');
  const abort = new AbortController();
  let consumed = 0;
  try {
    const provider = createJavaManagedAgentProvider({
      baseUrl: `http://127.0.0.1:${address.port}`,
      saveArtifact: async (_artifact, options) => {
        const stream = await options.openStream();
        const reader = stream.getReader();
        consumed += (await reader.read()).value!.byteLength;
        abort.abort();
        await expect(reader.read()).rejects.toMatchObject({
          name: 'AbortError',
        });
      },
    });
    await provider.toolResults!.downloadArtifact(artifact, {
      clientId: 'client',
      signal: abort.signal,
    });
    expect(consumed).toBeLessThan(artifact.byte_length);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(closed).toBe(true);
  } finally {
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  }
}, 5000);

// 【補足】Retry-After が待機の上限（5 秒）を超える 60 秒の場合、早めに再試行したりせず
// 1 回目のエラー（429）をそのまま返すことを検証する。サーバーの指示より早い再試行は負荷を悪化させるため。
it('does not retry earlier than a Retry-After beyond its wait budget', async () => {
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      new Response('{}', { status: 429, headers: { 'retry-after': '60' } }),
    );
  const client = new JavaManagedAgentClient({
    baseUrl: 'https://product.example',
    fetch: fetchImpl,
  });
  await expect(client.readArtifactRange(artifact, 0, 5)).rejects.toMatchObject({
    status: 429,
  });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});
