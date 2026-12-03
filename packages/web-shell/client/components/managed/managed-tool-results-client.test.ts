import { describe, expect, it, vi } from 'vitest';
import { JavaManagedAgentClient } from './java-managed-agent-client';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import { artifact, result } from './managed-tool-result.test-fixtures';
import type { ManagedArtifactSave } from './managed-tool-result-types';

// 【補足】このファイルの役割: Managed のツール結果・成果物（artifact）取得経路のテスト。
// JavaManagedAgentClient（java-managed-agent-client.ts）の getToolResult / readArtifactRange /
// openArtifactStream と、createJavaManagedAgentProvider（java-managed-agent-provider.ts）の
// toolResults.downloadArtifact を、fetch をモックして検証する。
// 主な観点: 認証ヘッダーをリクエストごとに取り直すこと、ETag（If-Match）と Range による
// 整合性チェック、大きな成果物を Blob に溜めずストリームで保存すること。
// フィクスチャ artifact は 5 バイト（byte_length: 5）の stdout 成果物（managed-tool-result.test-fixtures.ts）。

// 【補足】206 Partial Content の応答を作るヘルパー。既定では成果物の sha256 を ETag に、
// 'bytes 1-3/5'（5 バイト中の 1〜3 バイト目）を Content-Range に設定する。headers で個別に上書きできる。

function rangeResponse(text: string, headers: HeadersInit = {}) {
  return new Response(text, {
    status: 206,
    headers: {
      etag: `"${artifact.sha256}"`,
      'content-range': 'bytes 1-3/5',
      ...headers,
    },
  });
}

describe('Managed result transport', () => {
  // 【補足】メタデータ取得と範囲読み取りの 2 回の fetch で、getHeaders() が毎回呼ばれて最新トークン
  // （2 回目は 'second'）が使われること、baseUrl 末尾スラッシュが正しく結合された URL・
  // credentials・AbortSignal・If-Match・Range ヘッダーが付くことを検証する。
  // トークンをキャッシュしてしまうと、期限切れトークンでリクエストする不具合になるため。
  it('reads metadata and fixed bytes through the product transport with fresh headers', async () => {
    let token = 'first';
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ result, access: { can_read_content: true } }),
        ),
      )
      .mockResolvedValueOnce(rangeResponse('ell'));
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example/gateway/',
      fetch: fetchImpl,
      credentials: 'same-origin',
      getHeaders: async () => ({
        authorization: `Bearer ${token}`,
        'x-tenant': 'tenant-a',
      }),
    });
    const signal = new AbortController().signal;
    expect(
      await client.getToolResult('session-1', 'item-1', signal),
    ).toMatchObject({ result });
    token = 'second';
    expect(
      new TextDecoder().decode(
        await client.readArtifactRange(artifact, 1, 3, signal),
      ),
    ).toBe('ell');
    const [url, request] = fetchImpl.mock.calls[1];
    expect(url).toBe(
      `https://product.example/gateway/v1/agents/sessions/session-1/artifacts/artifact-1/content?revision=${artifact.revision}`,
    );
    expect(request).toMatchObject({
      method: 'GET',
      credentials: 'same-origin',
      signal,
    });
    const headers = new Headers(request?.headers);
    expect(headers.get('authorization')).toBe('Bearer second');
    expect(headers.get('x-tenant')).toBe('tenant-a');
    expect(headers.get('if-match')).toBe(`"${artifact.sha256}"`);
    expect(headers.get('range')).toBe('bytes=1-3');
  });

  // 【補足】要求した範囲（1〜3 バイト目）として不正な応答をすべて拒否することを検証する。
  // 1) 200 で ETag 無し → validator 不一致 2) Content-Range が別範囲 → range 不一致
  // 3) 本文が 2 バイトで不足 → ended（途中終了） 4) 本文が 4 バイトで超過 → exceeds。
  // `as const` は配列をタプル型として固定し、各要素の型（関数と文字列）を正確に推論させるため。
  it.each([
    [() => new Response('hello'), 'validator'],
    [() => rangeResponse('ell', { 'content-range': 'bytes 0-2/5' }), 'range'],
    [() => rangeResponse('el'), 'ended'],
    [() => rangeResponse('ello'), 'exceeds'],
  ] as const)(
    'rejects responses that cannot be the selected byte range',
    async (response, message) => {
      const client = new JavaManagedAgentClient({
        baseUrl: 'https://product.example',
        fetch: vi.fn<typeof fetch>().mockResolvedValue(response()),
      });
      await expect(client.readArtifactRange(artifact, 1, 3)).rejects.toThrow(
        message,
      );
    },
  );

  // 【補足】サーバーが 410（成果物リビジョンの期限切れ）を JSON エラーで返したとき、
  // 単なる Error ではなく status と code を保持したエラーとして投げられることを検証する。
  // UI 側はこの code を見て「期限切れ」表示などを出し分けるため。
  it('preserves authenticated metadata error semantics for expired output', async () => {
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: { code: 'artifact_revision_expired', message: 'expired' },
          }),
          { status: 410 },
        ),
      ),
    });
    await expect(
      client.readArtifactRange(artifact, 0, 5),
    ).rejects.toMatchObject({ status: 410, code: 'artifact_revision_expired' });
  });

  // 【補足】16 MiB の成果物をダウンロードする際に、
  // 1) response.blob() を呼ばず（メモリ上に全体を溜めない）ストリームで保存先（saveArtifact）へ流すこと
  // 2) 生産済みと消費済みの差が常に 3 チャンク（192 KiB）以内＝背圧（backpressure）が効いていること
  // 3) openStream() を呼んだ時点で認証ヘッダーを取り直す（token='new' が使われる）こと
  // を検証する。ReadableStream の pull は読み手が要求したときだけ呼ばれるため、差分で背圧を確認できる。
  it('streams through the host sink without materializing a Blob and refreshes auth at open', async () => {
    const byteCount = 16 * 1024 * 1024;
    let produced = 0;
    let consumed = 0;
    let token = 'old';
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (produced >= byteCount) controller.close();
        else {
          const chunk = new Uint8Array(64 * 1024);
          produced += chunk.byteLength;
          controller.enqueue(chunk);
        }
      },
    });
    const response = new Response(body, {
      headers: {
        etag: `"${artifact.sha256}"`,
        'content-length': String(byteCount),
      },
    });
    const blob = vi.spyOn(response, 'blob');
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response);
    const saveArtifact = vi.fn<ManagedArtifactSave>(
      async (_artifact, options) => {
        token = 'new';
        const stream = await options.openStream();
        await stream.pipeTo(
          new WritableStream<Uint8Array>({
            write(chunk) {
              consumed += chunk.byteLength;
              expect(produced - consumed).toBeLessThanOrEqual(3 * 64 * 1024);
            },
          }),
          { signal: options.signal },
        );
      },
    );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
      getHeaders: () => ({ authorization: `Bearer ${token}` }),
      saveArtifact,
    });
    expect(provider.toolResults?.canDownload).toBe(true);
    await provider.toolResults!.downloadArtifact(
      { ...artifact, byte_length: byteCount },
      { clientId: 'client' },
    );
    expect(consumed).toBe(byteCount);
    expect(blob).not.toHaveBeenCalled();
    expect(
      new Headers(fetchImpl.mock.calls[0][1]?.headers).get('authorization'),
    ).toBe('Bearer new');
  });

  // 【補足】Content-Length は 5 なのに本文が 4 バイトしか来ない場合、ストリームが正常終了（close）せず
  // エラー（'incomplete'）で中断（abort）されることを検証する。
  // 正常 close されると、途中で切れたファイルが完全なファイルとして保存されてしまうため。
  it('fails an incomplete download instead of closing the saved stream successfully', async () => {
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        new Response('hell', {
          headers: { etag: `"${artifact.sha256}"`, 'content-length': '5' },
        }),
      ),
    });
    const close = vi.fn();
    const abort = vi.fn();
    const stream = await client.openArtifactStream(artifact);
    await expect(
      stream.pipeTo(new WritableStream({ close, abort })),
    ).rejects.toThrow('incomplete');
    expect(close).not.toHaveBeenCalled();
    expect(abort).toHaveBeenCalledOnce();
  });
});
