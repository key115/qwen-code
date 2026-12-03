import { describe, expect, it, vi } from 'vitest';
import { JavaManagedAgentClient } from './java-managed-agent-client.js';

// 【補足】このファイルの役割: JavaManagedAgentClient.clientFilesTransport()
// （java-managed-agent-client.ts）の単体テスト。このトランスポートは
// java-managed-agent-provider.ts から local-files/managed-client-files-bridge.js
// （ブラウザ側のローカルファイルを Java コントロールプレーンへ橋渡しする仕組み）に渡され、
// `/client-files/*` エンドポイントへの fetch に使われる。
// 検証内容: (1) ベース URL が `<baseUrl>/api/agent/web-shell/v1` になること、
// (2) 認証ヘッダーが呼び出しごとに getHeaders() から取り直されること（トークン更新への追従）、
// (3) 呼び出し側が渡したヘッダーが保持され、content-type が既定で JSON になること。
// fetch は vi.fn() で差し替え、実ネットワークには出ない。

describe('JavaManagedAgentClient.clientFilesTransport', () => {
  // 【補足】ベース URL の組み立てと、認証ヘッダーが呼び出し単位で解決されることを検証する。
  // 認証トークンは期限切れで差し替わり得るため、構築時に一度だけ取得してキャッシュすると
  // 古いトークンで送信してしまう。それを防ぐ実装になっているかを 2 回の fetch で確かめる。
  it('builds the WebShell base and resolves auth headers per call', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ registered: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    // A fresh credential on every resolution: a single fetch could not tell
    // per-call resolution from a header cached at construction, so issue a
    // different token per call and fetch twice.
    //
    // 日本語
    // 解決のたびに新しい資格情報を返す。fetch 1 回だけでは「呼び出しごとの解決」と
    // 「構築時にキャッシュしたヘッダー」を区別できないため、呼び出しごとに異なるトークンを
    // 発行して 2 回 fetch する。
    let issued = 0;
    const client = new JavaManagedAgentClient({
      baseUrl: 'http://control-plane.test',
      fetch: fetchImpl as unknown as typeof fetch,
      getHeaders: async () => ({ Authorization: `Bearer token-${++issued}` }),
    });
    const transport = client.clientFilesTransport();
    expect(transport.baseUrl).toBe(
      'http://control-plane.test/api/agent/web-shell/v1',
    );
    const response = await transport.fetch(
      `${transport.baseUrl}/client-files/register`,
      { method: 'POST', body: '{"sessionId":"s"}' },
    );
    expect(response.ok).toBe(true);
    await transport.fetch(`${transport.baseUrl}/client-files/status`, {
      method: 'POST',
      body: '{"sessionId":"s"}',
    });
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe(
      'http://control-plane.test/api/agent/web-shell/v1/client-files/register',
    );
    expect(new Headers(calls[0].init?.headers).get('authorization')).toBe(
      'Bearer token-1',
    );
    expect(new Headers(calls[1].init?.headers).get('authorization')).toBe(
      'Bearer token-2',
    );
    // 【補足】呼び出し側が content-type を指定しなくても application/json が既定で付く。
    expect(new Headers(calls[0].init?.headers).get('content-type')).toBe(
      'application/json',
    );
  });

  // 【補足】呼び出し側が init.headers で渡した独自ヘッダー（X-Custom）が、
  // getHeaders() 由来の Authorization と併存して送られることを検証する
  // （実装は Headers に set で上書き合成している）。
  it('preserves caller-supplied headers', async () => {
    const fetchImpl = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response('{}', { status: 200 }),
    );
    const client = new JavaManagedAgentClient({
      baseUrl: 'http://control-plane.test',
      fetch: fetchImpl as unknown as typeof fetch,
      getHeaders: async () => ({ Authorization: 'Bearer t' }),
    });
    const transport = client.clientFilesTransport();
    await transport.fetch(`${transport.baseUrl}/client-files/responses`, {
      method: 'POST',
      headers: { 'X-Custom': 'yes' },
      body: '{}',
    });
    const headers = new Headers(fetchImpl.mock.calls[0][1]?.headers);
    expect(headers.get('x-custom')).toBe('yes');
    expect(headers.get('authorization')).toBe('Bearer t');
  });
});
