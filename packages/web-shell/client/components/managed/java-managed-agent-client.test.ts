import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isJavaAgentResyncRequired,
  JavaManagedAgentClient,
  SKIP_ON_CORRUPT,
} from './java-managed-agent-client';
import type { JavaManagedAgentHttpError } from './java-managed-agent-client';
import { projectJavaAgentEvent } from './java-managed-agent-event-projector';
import {
  corruptFrame as corrupt,
  validEventFrame as valid,
} from './managed-agent-sse.test-fixtures';

// 【補足】このファイルの役割: JavaManagedAgentClient（java-managed-agent-client.ts）の単体テスト。
// このクライアントは Java 製 managed-agent-server の WebShell API（/api/agent/web-shell/v1/...）を
// 呼ぶ HTTP クライアントで、java-managed-agent-provider.ts から生成・利用される。
// 前半は各 API メソッドが「正しい URL・POST・JSON ボディ・認証ヘッダー・credentials: 'include'・
// AbortSignal（中断シグナル）」で fetch するかを、fetch を vi.fn() に差し替えて検証する。
// 後半は streamEvents()（SSE: Server-Sent Events を自前パースする非同期ジェネレーター）の
// 堅牢性テストで、破損フレームのスキップ／再同期（resync）規則、ハートビート、途中切断の扱いを網羅する。
// corrupt(n, name?) / valid(n) は managed-agent-sse.test-fixtures.ts の SSE フレーム生成ヘルパー。

// 【補足】JSON 応答（Response オブジェクト）を作るテスト用ヘルパー。status 省略時は 200。
function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

// 【補足】vi.stubGlobal() で差し替えたグローバル（fetch など）を各テスト後に元へ戻す。
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('JavaManagedAgentClient', () => {
  // 【補足】セッション単位のファイル API（一覧・読込・アップロード）が、sessionId と相対パス等だけを送り、
  // 呼び出し側が選んだ workspaceId / cwd を混ぜないことを検証する（作業場所の解決はサーバー側の責務）。
  // アップロードはボディが生バイトなので、パラメーターは URL のクエリ文字列で渡される。
  it('sends Session file locators without a caller-selected Workspace or cwd', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => jsonResponse({}));
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });
    await client.queryWorkspaceFiles({
      sessionId: 'session-a',
      directory: '.',
    });
    await client.readWorkspaceFile({
      sessionId: 'session-a',
      path: 'file.txt',
      expectedScopeRevision: 'scope',
    });
    await client.uploadWorkspaceFile(
      {
        sessionId: 'session-a',
        path: 'file.txt',
        expectedScopeRevision: 'scope',
        uploadId: 'upload-id',
      },
      new Blob(['text']),
    );
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({
      sessionId: 'session-a',
      directory: '.',
    });
    expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toEqual({
      sessionId: 'session-a',
      path: 'file.txt',
      expectedScopeRevision: 'scope',
    });
    expect(
      Object.fromEntries(
        new URL(String(fetchImpl.mock.calls[2][0])).searchParams,
      ),
    ).toEqual({
      sessionId: 'session-a',
      path: 'file.txt',
      expectedScopeRevision: 'scope',
      uploadId: 'upload-id',
    });
  });

  // 【補足】ワークスペースの成果物（artifact）一覧取得が、ベース URL のパス（/gateway）を保ったまま
  // POST /workspaces/artifacts/query を呼び、認証ヘッダーと AbortSignal を引き継ぐこと、
  // 省略可能な cursor / limit を指定しなければボディに含めないことを検証する。
  it('queries workspace artifacts through the authenticated WebShell POST', async () => {
    const page = { data: [], nextCursor: null, hasMore: false };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => jsonResponse(page));
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example/gateway',
      getHeaders: () => ({ authorization: 'Bearer scoped' }),
      fetch: fetchImpl,
    });
    const signal = new AbortController().signal;
    expect(
      await client.listWorkspaceArtifacts(
        { workspaceId: 'ws-1', cursor: 'next', limit: 50 },
        signal,
      ),
    ).toEqual(page);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(
      'https://product.example/gateway/api/agent/web-shell/v1/workspaces/artifacts/query',
    );
    expect(init?.method).toBe('POST');
    expect(init?.signal).toBe(signal);
    expect(new Headers(init?.headers).get('authorization')).toBe(
      'Bearer scoped',
    );
    expect(JSON.parse(String(init?.body))).toEqual({
      workspaceId: 'ws-1',
      cursor: 'next',
      limit: 50,
    });
    await client.listWorkspaceArtifacts({ workspaceId: 'ws-1' });
    expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toEqual({
      workspaceId: 'ws-1',
    });
  });

  // 【補足】サーバーのエラー封筒 { error: { code, message } } が、status と code を持つ型付きエラー
  // （JavaManagedAgentHttpError）として reject されることを検証する。
  it('maps workspace artifact refusals to typed HTTP errors', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        jsonResponse(
          { error: { code: 'workspace_not_found', message: 'gone' } },
          404,
        ),
      );
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });
    await expect(
      client.listWorkspaceArtifacts({ workspaceId: 'ws-1' }),
    ).rejects.toMatchObject({
      status: 404,
      code: 'workspace_not_found',
    });
  });

  // 【補足】ターミナル（WebSocket）接続用の短命チケットを発行する API の呼び出し形を検証する。
  // WebSocket はカスタムヘッダーを付けられないため、認証済み POST で先にチケットを得る設計と【推測】される。
  it('mints a terminal ticket through the authenticated WebShell POST', async () => {
    const result = { ticket: 'eyJ_abc-123', expiresInSeconds: 30 };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse(result));
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example/gateway',
      getHeaders: () => ({ authorization: 'Bearer scoped' }),
      fetch: fetchImpl,
    });
    const signal = new AbortController().signal;
    expect(await client.terminalTicket('s1', 't1', signal)).toEqual(result);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(
      'https://product.example/gateway/api/agent/web-shell/v1/sessions/terminal-ticket',
    );
    expect(init?.method).toBe('POST');
    expect(init?.credentials).toBe('include');
    expect(init?.signal).toBe(signal);
    expect(new Headers(init?.headers).get('authorization')).toBe(
      'Bearer scoped',
    );
    expect(JSON.parse(String(init?.body))).toEqual({
      sessionId: 's1',
      terminalId: 't1',
    });
  });

  // 【補足】ベース URL のスキームに応じて https→wss / http→ws に変換し、セッション ID をパスに、
  // terminalId と replay=1（接続時に過去出力を再送させる指定）をクエリに付けることを検証する。
  it('builds terminal WebSocket URLs with the Session path, terminal ID and replay', () => {
    const secure = new JavaManagedAgentClient({
      baseUrl: 'https://product.example/gateway',
    });
    expect(secure.terminalWebSocketUrl('s-1', 't-1')).toBe(
      'wss://product.example/gateway/api/agent/web-shell/v1/sessions/s-1/terminal?terminalId=t-1&replay=1',
    );
    const insecure = new JavaManagedAgentClient({
      baseUrl: 'http://localhost:8080',
    });
    expect(insecure.terminalWebSocketUrl('s-1', 't-1')).toBe(
      'ws://localhost:8080/api/agent/web-shell/v1/sessions/s-1/terminal?terminalId=t-1&replay=1',
    );
  });

  // 【補足】バイナリ（0x00, 0xFF 等を含む）を Blob のまま送り、content-type が getHeaders() の
  // application/json ではなく application/octet-stream に上書きされること、非 ASCII のファイル名もクエリで
  // 往復できること、同じ uploadId でアップロード状態を問い合わせられることを検証する。
  it('uploads raw bytes to the authenticated Workspace route and queries the same upload ID', async () => {
    const result = {
      scopeRevision: 'scope',
      uploadId: 'upload-id',
      path: 'folder/你好.pdf',
      sizeBytes: 4,
      sha256: 'a'.repeat(64),
    };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => jsonResponse(result));
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example/gateway',
      getHeaders: () => ({
        authorization: 'Bearer scoped',
        'content-type': 'application/json',
      }),
      fetch: fetchImpl,
    });
    const request = {
      workspaceId: 'workspace',
      cwdRelative: 'src',
      path: result.path,
      expectedScopeRevision: 'scope',
      uploadId: result.uploadId,
    };
    const data = new Blob([new Uint8Array([0, 255, 128, 1])]);
    const signal = new AbortController().signal;
    expect(await client.uploadWorkspaceFile(request, data, signal)).toEqual(
      result,
    );
    const [url, init] = fetchImpl.mock.calls[0];
    const parsed = new URL(String(url));
    expect(parsed.pathname).toBe(
      '/gateway/api/agent/web-shell/v1/workspaces/files/upload',
    );
    expect(Object.fromEntries(parsed.searchParams)).toEqual(request);
    expect(init?.body).toBe(data);
    expect(init?.signal).toBe(signal);
    expect(init?.credentials).toBe('include');
    expect(new Headers(init?.headers).get('content-type')).toBe(
      'application/octet-stream',
    );
    expect(new Headers(init?.headers).get('authorization')).toBe(
      'Bearer scoped',
    );
    await client.queryWorkspaceFileUpload(result.uploadId, signal);
    expect(fetchImpl.mock.calls[1][0]).toBe(
      'https://product.example/gateway/api/agent/web-shell/v1/workspaces/files/uploads/query',
    );
    expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toEqual({
      uploadId: result.uploadId,
    });
  });

  // 【補足】セッション名変更で、冪等キー（idempotencyKey: 再送しても二重実行されないための識別子）が
  // 呼び出し側から渡されたまま送られ、AbortSignal も引き継がれることを検証する。
  it('renames through the authenticated WebShell POST using the original key and signal', async () => {
    const result = { sessionId: 's1', title: 'Confirmed', replayed: false };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse(result));
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example/gateway',
      getHeaders: () => ({ authorization: 'Bearer scoped' }),
      fetch: fetchImpl,
    });
    const abort = new AbortController();
    const request = {
      sessionId: 's1',
      title: 'Confirmed',
      idempotencyKey: 'original',
    };
    expect(await client.renameSession(request, abort.signal)).toEqual(result);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(
      'https://product.example/gateway/api/agent/web-shell/v1/sessions/rename',
    );
    expect(init?.method).toBe('POST');
    expect(init?.credentials).toBe('include');
    expect(init?.signal).toBe(abort.signal);
    expect(new Headers(init?.headers).get('authorization')).toBe(
      'Bearer scoped',
    );
    expect(JSON.parse(String(init?.body))).toEqual(request);
  });

  // 【補足】名前変更が 202（受理のみ・未確定）や 403（拒否）で返った場合、成功扱いにせず reject すること。
  // 202 はクライアント側で session_rename_unconfirmed という独自コードのエラーに変換される。
  it('does not treat an accepted or refused rename as confirmed', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ sessionId: 's1', title: 'Unconfirmed' }, 202),
      )
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error: {
              code: 'session_operation_forbidden',
              message: 'Forbidden',
            },
          },
          403,
        ),
      );
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });
    const request = {
      sessionId: 's1',
      title: 'Name',
      idempotencyKey: 'original',
    };
    await expect(client.renameSession(request)).rejects.toMatchObject({
      status: 202,
      code: 'session_rename_unconfirmed',
    });
    await expect(client.renameSession(request)).rejects.toMatchObject({
      status: 403,
      code: 'session_operation_forbidden',
    });
  });

  // 【補足】ワークスペース登録フロー（ランタイムノード一覧 → ディレクトリ確認 → 登録 → 操作状態取得）の
  // 4 つの API が、認証情報をボディに入れず Authorization ヘッダーでのみ送ることを検証する。
  it('uses authorized Workspace registration POST routes without putting credentials in request bodies', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => jsonResponse({}));
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example/gateway',
      getHeaders: () => ({ authorization: 'Bearer short-lived' }),
      credentials: 'include',
      fetch: fetchImpl,
    });
    const abort = new AbortController();
    await client.listRuntimeNodes(abort.signal);
    await client.checkWorkspaceDirectory(
      { nodeId: 'mac', path: '/project' },
      abort.signal,
    );
    await client.registerWorkspace(
      {
        nodeId: 'mac',
        path: '/project',
        displayName: 'Project',
        idempotencyKey: 'original',
      },
      abort.signal,
    );
    await client.getWorkspaceOperation('operation-a', abort.signal);
    expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([
      'https://product.example/gateway/api/agent/web-shell/v1/runtime-nodes/query',
      'https://product.example/gateway/api/agent/web-shell/v1/workspaces/check-directory',
      'https://product.example/gateway/api/agent/web-shell/v1/workspaces/register',
      'https://product.example/gateway/api/agent/web-shell/v1/workspaces/operations/get',
    ]);
    expect(
      fetchImpl.mock.calls.map(([, init]) => JSON.parse(String(init?.body))),
    ).toEqual([
      {},
      { nodeId: 'mac', path: '/project' },
      {
        nodeId: 'mac',
        path: '/project',
        displayName: 'Project',
        idempotencyKey: 'original',
      },
      { operationId: 'operation-a' },
    ]);
    for (const [, request] of fetchImpl.mock.calls) {
      expect(request?.method).toBe('POST');
      expect(request?.credentials).toBe('include');
      expect(request?.signal).toBe(abort.signal);
      expect(new Headers(request?.headers).get('authorization')).toBe(
        'Bearer short-lived',
      );
    }
  });

  // 【補足】セッションのモデル一覧取得と変更 API の URL・ボディ・共通ヘッダー・中断可能性を検証する。
  // 変更リクエストの expectedRevision は楽観的ロック（他者の変更と衝突したら失敗させる）用の値。
  it('queries and changes Session models using authenticated cancellable POSTs', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => jsonResponse({}));
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
      getHeaders: () => ({ 'x-tenant': 'tenant-a' }),
    });
    const abort = new AbortController();
    await client.getSessionModels('session-a', abort.signal);
    const request = {
      sessionId: 'session-a',
      modelId: 'published',
      expectedRevision: 2,
      idempotencyKey: 'frozen',
    };
    await client.changeModel(request, abort.signal);
    expect(
      fetchImpl.mock.calls.map(([url, init]) => [
        url,
        JSON.parse(String(init?.body)),
      ]),
    ).toEqual([
      [
        'https://product.example/api/agent/web-shell/v1/session-models/query',
        { sessionId: 'session-a' },
      ],
      [
        'https://product.example/api/agent/web-shell/v1/session-models/change',
        request,
      ],
    ]);
    for (const [, init] of fetchImpl.mock.calls) {
      expect(init?.method).toBe('POST');
      expect(init?.credentials).toBe('include');
      expect(init?.signal).toBe(abort.signal);
      expect(new Headers(init?.headers).get('x-tenant')).toBe('tenant-a');
    }
  });
  // 【補足】選択したエージェント（agentId）に対して有効なセッションオプション（承認モード等）を
  // 取得する API の呼び出し形を検証する。
  it('queries effective Session options for the selected Agent with authenticated headers', async () => {
    const options = {
      approvalMode: 'default',
      availableApprovalModes: ['default', 'auto-edit'],
    };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse(options));
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
      getHeaders: () => ({ 'x-tenant': 'tenant-a' }),
    });
    const abort = new AbortController();
    expect(
      await client.getSessionOptions('model-specific-agent', abort.signal),
    ).toEqual(options);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(
      'https://product.example/api/agent/web-shell/v1/session-options/query',
    );
    expect(JSON.parse(String(init?.body))).toEqual({
      agentId: 'model-specific-agent',
    });
    expect(init?.method).toBe('POST');
    expect(init?.credentials).toBe('include');
    expect(init?.signal).toBe(abort.signal);
    expect(new Headers(init?.headers).get('x-tenant')).toBe('tenant-a');
  });
  // 【補足】ワークスペース作成で、表示名と冪等キーが（再送時も同じ値で）そのまま送られることを検証する。
  it('creates a Workspace with the frozen name and key through the authenticated POST route', async () => {
    const workspace = {
      workspaceId: 'created-a',
      displayName: 'A',
      state: 'active',
      canCreateSession: true,
    };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse(workspace));
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
      getHeaders: () => ({ 'x-tenant': 'tenant-a' }),
    });
    const abort = new AbortController();
    const request = { displayName: 'A', idempotencyKey: 'saved-key' };
    expect(await client.createWorkspace(request, abort.signal)).toEqual(
      workspace,
    );
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(
      'https://product.example/api/agent/web-shell/v1/workspaces/create',
    );
    expect(init?.method).toBe('POST');
    expect(init?.credentials).toBe('include');
    expect(init?.signal).toBe(abort.signal);
    expect(new Headers(init?.headers).get('x-tenant')).toBe('tenant-a');
    expect(JSON.parse(String(init?.body))).toEqual(request);
  });
  // 【補足】タスク関連の 4 API（一覧・取得・イベント一覧・キャンセル）が、すべて POST・共通ヘッダー・
  // credentials・AbortSignal 付きで、それぞれ正しいパスへ送られることを検証する。
  it('uses all existing task POST routes with headers, credentials and cancellation', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async () =>
        jsonResponse({ data: [], hasMore: false, nextCursor: 'floor' }),
      );
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
      getHeaders: () => ({ 'x-tenant': 'tenant' }),
    });
    const abort = new AbortController();
    await client.listTasks(
      { sessionId: 's1', cursor: 'page', limit: 50 },
      abort.signal,
    );
    await client.getTask({ sessionId: 's1', taskId: 'task1' }, abort.signal);
    await client.listTaskEvents(
      { sessionId: 's1', taskId: 'task1', after: 'checkpoint', limit: 50 },
      abort.signal,
    );
    await client.cancelTask(
      {
        sessionId: 's1',
        taskId: 'task1',
        idempotencyKey: 'saved',
        requestId: 'trace',
      },
      abort.signal,
    );
    expect(
      fetchImpl.mock.calls.map(([url]) => String(url).split('/v1')[1]),
    ).toEqual([
      '/tasks/query',
      '/tasks/get',
      '/tasks/events/query',
      '/tasks/cancel',
    ]);
    for (const [, init] of fetchImpl.mock.calls) {
      expect(init?.method).toBe('POST');
      expect(init?.credentials).toBe('include');
      expect(init?.signal).toBe(abort.signal);
      expect(new Headers(init?.headers).get('x-tenant')).toBe('tenant');
    }
    expect(JSON.parse(String(fetchImpl.mock.calls[2][1]?.body))).toEqual({
      sessionId: 's1',
      taskId: 'task1',
      after: 'checkpoint',
      limit: 50,
    });
  });
  // 【補足】fetch を注入しない場合はグローバルの fetch を使うが、`this` が globalThis でないと
  // ブラウザが "Illegal invocation" を投げる。メソッドとして切り出しても globalThis に束縛（bind）
  // されていることを、this をチェックするスタブで検証する（Java には無い JS 特有の this 問題）。
  it('binds the default browser fetch to the global object', async () => {
    const fetchImpl = vi.fn(function (this: unknown) {
      if (this !== globalThis) throw new TypeError('Illegal invocation');
      return Promise.resolve(jsonResponse({ data: [], hasMore: false }));
    });
    vi.stubGlobal('fetch', fetchImpl);
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
    });

    await client.listSessions({ limit: 20 });

    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  // 【補足】ベース URL 末尾のスラッシュが正規化され（二重スラッシュにならない）、Cookie 等を送る
  // credentials: 'include' と認証ヘッダーが付くことを検証する。
  it('uses the private gateway with product credentials and headers', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ data: [], hasMore: false }));
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example/',
      fetch: fetchImpl,
      getHeaders: () => ({ authorization: 'Bearer short-lived' }),
    });

    await client.listSessions({ limit: 20 });

    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(
      'https://product.example/api/agent/web-shell/v1/sessions/query',
    );
    expect(init?.credentials).toBe('include');
    expect(new Headers(init?.headers).get('authorization')).toBe(
      'Bearer short-lived',
    );
    expect(JSON.parse(String(init?.body))).toEqual({ limit: 20 });
  });

  // 【補足】SSE の 1 フレームが 2 つの読み取りチャンクに分断され、改行が CRLF で、先頭に
  // `: keepalive`（コメント行＝ハートビート）がある状況でも、正しく 1 イベントだけ復元されることを検証する。
  // afterSequence は「この通番より後から再生してほしい」という再開位置の指定。
  it('parses chunked CRLF SSE frames and ignores heartbeats', async () => {
    const encoder = new TextEncoder();
    const chunks = [
      ': keepalive\r\n\r\nid: 7\r\nevent: item.output_text.delta\r\ndata: {"sequence":7,"eventId":"evt_7",',
      '"sessionId":"session-1","turnId":"turn-1","type":"item.output_text.delta","createdAt":7,"data":{"text":"hi"},"terminal":false}\r\n\r\n',
    ];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        chunks.forEach((chunk) => controller.enqueue(encoder.encode(chunk)));
        controller.close();
      },
    });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(body, { status: 200 }));
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });

    const events = [];
    for await (const event of client.streamEvents({
      sessionId: 'session-1',
      afterSequence: 6,
    })) {
      events.push(event);
    }

    expect(events).toEqual([
      expect.objectContaining({ sequence: 7, data: { text: 'hi' } }),
    ]);
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({
      sessionId: 'session-1',
      afterSequence: 6,
    });
  });

  // 【補足】onOpen コールバックは「応答が返った時点」で呼ばれ、イベントが 1 件も来なくても発火すること、
  // fetch 自体が失敗した場合は呼ばれないことを検証する。接続状態の表示（接続中/接続済み）に使われる。
  it('reports the stream as open once the response arrives, and not when it fails', async () => {
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        new Response(new ReadableStream<Uint8Array>({ start() {} }), {
          status: 200,
        }),
      ),
    });
    const onOpen = vi.fn();
    const iterator = client.streamEvents(
      { sessionId: 'session-1', afterSequence: 6 },
      undefined,
      onOpen,
    );
    // The stream idles without a single frame, yet the open signal fires:
    // establishment is what a silent-but-healthy connection reports. The
    // generator stays parked on the idle stream when the test is done.
    //
    // 日本語
    // ストリームはフレームを 1 つも送らずアイドルだが、open シグナルは発火する。
    // 「確立した」ことこそが、静かだが健全な接続が報告すべき内容だから。
    // テスト終了時、ジェネレーターはアイドルなストリーム上で待機したままになる。
    // 【補足】iterator.next() を await しないのは、データが来ないため永遠に解決しないから。
    void iterator.next();
    await vi.waitFor(() => expect(onOpen).toHaveBeenCalledOnce());

    const failing = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: vi
        .fn<typeof fetch>()
        .mockRejectedValue(new TypeError('Failed to fetch')),
    });
    const onOpenFailure = vi.fn();
    await expect(
      failing
        .streamEvents({ sessionId: 'session-1' }, undefined, onOpenFailure)
        .next(),
    ).rejects.toThrow('Failed to fetch');
    expect(onOpenFailure).not.toHaveBeenCalled();
  });

  // 【補足】onAlive は完結したハートビートごとに呼ばれ（ここでは 2 回）、ストリーム末尾の
  // 不完全な断片（`: keepal`）では呼ばれないことを検証する。接続の生存監視（無通信タイムアウト判定）に使われる。
  it('reports each complete heartbeat to onAlive, and not a trailing fragment', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const encoder = new TextEncoder();
    const chunks = [
      ': keepalive\r\n\r\n',
      'id: 7\r\nevent: item.output_text.delta\r\ndata: {"sequence":7,"eventId":"evt_7","sessionId":"session-1","turnId":"turn-1","type":"item.output_text.delta","createdAt":7,"data":{"text":"hi"},"terminal":false}\r\n\r\n',
      ': keepalive\r\n\r\n',
      // A leftover partial frame at end of stream is a mid-frame
      // disconnect, never a complete heartbeat: it is not reported.
      //
      // 日本語
      // ストリーム終端に残った不完全なフレームはフレーム途中での切断であり、
      // 完結したハートビートではない。したがって報告されない。
      ': keepal',
    ];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        chunks.forEach((chunk) => controller.enqueue(encoder.encode(chunk)));
        controller.close();
      },
    });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(body, { status: 200 }));
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });
    const onAlive = vi.fn();

    const events = [];
    for await (const event of client.streamEvents(
      { sessionId: 'session-1', afterSequence: 6 },
      undefined,
      undefined,
      onAlive,
    )) {
      events.push(event);
    }

    expect(events).toEqual([
      expect.objectContaining({ sequence: 7, data: { text: 'hi' } }),
    ]);
    expect(onAlive).toHaveBeenCalledTimes(2);
  });

  // 【補足】サーバーが「再生可能範囲を過ぎたのでスナップショットを読み直せ」という
  // agent.session.resync_required フレーム（id 行なし、sequence なし）を送った場合、それがそのまま返り、
  // 型ガード isJavaAgentResyncRequired() で判別できることを検証する。
  it('decodes the resync frame that ends an expired stream', async () => {
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          new Response(
            'event:agent.session.resync_required\ndata:{"type":"agent.session.resync_required","sessionId":"session-1","replayFloorSequence":40,"snapshotThroughSequence":42,"action":"reload_snapshot"}\n\n',
            { status: 200 },
          ),
        ),
    });

    const frames = [];
    for await (const frame of client.streamEvents({
      sessionId: 'session-1',
      afterSequence: 3,
    })) {
      frames.push(frame);
    }

    expect(frames).toEqual([
      {
        type: 'agent.session.resync_required',
        sessionId: 'session-1',
        replayFloorSequence: 40,
        snapshotThroughSequence: 42,
        action: 'reload_snapshot',
      },
    ]);
    expect(isJavaAgentResyncRequired(frames[0]!)).toBe(true);
  });

  // 【補足】ここからは破損フレームの扱い。差分テキスト（item.output_text.delta）の破損 1 件は
  // スキップして後続を配信し、警告を 1 回だけ出すことを検証する（差分は後でスナップショットから再構成できるため）。
  it('skips one corrupt frame and delivers the frames behind it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          // The persisted frame at sequence 2 has a truncated JSON payload.
          // 通番 2 の永続化フレームは JSON ペイロードが途中で切れている。
          'id: 2\r\nevent: item.output_text.delta\r\ndata: {"sequence":2,"eventId":"evt_2"\r\n\r\n' +
            'id: 3\r\nevent: item.output_text.delta\r\ndata: {"sequence":3,"eventId":"evt_3","sessionId":"session-1","turnId":"turn-1","type":"item.output_text.delta","createdAt":3,"data":{"text":"after"},"terminal":false}\r\n\r\n',
          { status: 200 },
        ),
      ),
    });

    const events = [];
    for await (const event of client.streamEvents({
      sessionId: 'session-1',
      afterSequence: 1,
    })) {
      events.push(event);
    }

    expect(events).toEqual([
      expect.objectContaining({ sequence: 3, data: { text: 'after' } }),
    ]);
    expect(warn).toHaveBeenCalledOnce();
  });

  // 【補足】破損が連続して上限（MAX_CONSECUTIVE_CORRUPT_FRAMES = 3）を超えた（4 件目）ら、
  // 中断せずに resync フレームを 1 件返し、その後の正常フレームは引き続き配信することを検証する。
  it('resyncs past a run of only corrupt frames instead of aborting', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        // The valid frame behind the corrupt run disables the end-of-stream
        // fallback, so only the budget trip can produce the first frame.
        //
        // 日本語
        // 破損の連続の後ろにある正常フレームが「終端時のフォールバック（何も配信できなかったら resync）」を
        // 無効化するので、最初のフレームを生み出せるのは許容回数（budget）超過だけになる。
        new Response(
          corrupt(2) + corrupt(3) + corrupt(4) + corrupt(5) + valid(6),
          { status: 200 },
        ),
      ),
    });

    const frames = [];
    for await (const frame of client.streamEvents({
      sessionId: 'session-1',
      afterSequence: 1,
    })) {
      frames.push(frame);
    }

    expect(frames).toHaveLength(2);
    expect(isJavaAgentResyncRequired(frames[0]!)).toBe(true);
    expect(frames[1]).toEqual(expect.objectContaining({ sequence: 6 }));
    // Rate-limited skip warning for the first frame, plus the resync warning.
    // 最初のフレームに対するレート制限付きのスキップ警告と、resync の警告の 2 回。
    expect(warn).toHaveBeenCalledTimes(2);
  });

  // 【補足】許容回数内の破損スキップしか起きずに接続が終わった場合、終端で resync を返すことを検証する。
  it('resyncs when a connection delivers nothing but skipped corrupt frames', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        // Two corrupt frames stay under the resync budget, but nothing valid
        // was delivered before the stream ended: retrying the same cursor
        // would replay them identically, so the stream ends with a resync.
        //
        // 日本語
        // 破損 2 件は resync の許容回数内だが、ストリーム終了までに正常なものが 1 件も配信されなかった。
        // 同じカーソルで再試行しても同じフレームが再生されるだけなので、ストリームは resync で終わる。
        new Response(corrupt(2) + corrupt(3), { status: 200 }),
      ),
    });

    const frames = [];
    for await (const frame of client.streamEvents({
      sessionId: 'session-1',
      afterSequence: 1,
    })) {
      frames.push(frame);
    }

    expect(frames).toHaveLength(1);
    expect(isJavaAgentResyncRequired(frames[0]!)).toBe(true);
  });

  // 【補足】破損 1 件だけでも、それ以外に何も配信されなければ終端で resync することを検証する。
  it('resyncs when a connection delivers nothing but a single skipped frame', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        // One skip is already one too many: nothing valid was delivered, so
        // retrying the same cursor replays this frame identically. The stream
        // ends normally here, so without the resync the hook reconnects every
        // 3s forever with a frozen transcript and no visible error.
        //
        // 日本語
        // スキップ 1 件ですでに多すぎる。正常なものが何も配信されていないので、同じカーソルで再試行すると
        // このフレームがまったく同じに再生される。ここではストリームは正常終了するため、resync が無ければ
        // フック（use-managed-session 等）は 3 秒ごとに永遠に再接続し続け、トランスクリプトは固まったまま
        // エラーも見えない状態になる。
        new Response(corrupt(2), { status: 200 }),
      ),
    });

    const frames = [];
    for await (const frame of client.streamEvents({
      sessionId: 'session-1',
      afterSequence: 1,
    })) {
      frames.push(frame);
    }

    expect(frames).toHaveLength(1);
    expect(isJavaAgentResyncRequired(frames[0]!)).toBe(true);
    // The skip warning plus the end-of-stream resync warning: a resync from
    // the fail-closed name check would log once instead, so this pins which
    // guard produced the frame.
    //
    // 日本語
    // スキップ警告と、終端時の resync 警告の 2 回。もしイベント名によるフェイルクローズド判定から
    // resync したなら警告は 1 回になるので、この回数でどのガードがフレームを生んだかを固定している。
    expect(warn).toHaveBeenCalledTimes(2);
  });

  // 【補足】承認などの action.updated が破損した場合は、スキップではなく即座に resync することを検証する。
  it('resyncs on a corrupt action update frame instead of skipping it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          // A skipped action update leaves a pending approval unreachable.
          // The valid frame behind it disables the end-of-stream fallback,
          // so only the name-based resync can produce the first frame.
          //
          // 日本語
          // action の更新をスキップすると、保留中の承認に到達できなくなる。
          // 後ろの正常フレームが終端時のフォールバックを無効化するので、最初のフレームを生み出せるのは
          // イベント名に基づく resync だけになる。
          'id: 2\r\nevent: action.updated\r\ndata: {"sequence":2,"eventId":"evt_2"\r\n\r\n' +
            valid(3),
          { status: 200 },
        ),
      ),
    });

    const frames = [];
    for await (const frame of client.streamEvents({
      sessionId: 'session-1',
      afterSequence: 1,
    })) {
      frames.push(frame);
    }

    expect(frames).toHaveLength(2);
    expect(isJavaAgentResyncRequired(frames[0]!)).toBe(true);
    expect(frames[1]).toEqual(expect.objectContaining({ sequence: 3 }));
  });

  // 【補足】スキップすると UI が壊れる重要イベント（ターン境界・ツール状態・stream.reconciled 等）は、
  // 破損時にすべて resync されることをパラメータ化テスト（it.each）で検証する。
  it.each([
    'stream.reconciled',
    'turn.accepted',
    'turn.completed',
    'turn.failed',
    'turn.cancelled',
    'item.tool_call.updated',
    'item.tool_result.updated',
  ])('resyncs on a corrupt %s frame instead of skipping it', async (name) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          new Response(corrupt(2, name) + valid(3), { status: 200 }),
        ),
    });

    const frames = [];
    for await (const frame of client.streamEvents({
      sessionId: 'session-1',
      afterSequence: 1,
    })) {
      frames.push(frame);
    }

    expect(frames).toHaveLength(2);
    expect(isJavaAgentResyncRequired(frames[0]!)).toBe(true);
    expect(frames[1]).toEqual(expect.objectContaining({ sequence: 3 }));
  });

  // 【補足】逆に、SKIP_ON_CORRUPT に列挙された差分系イベントだけは破損してもスキップされ、
  // 後続フレームが配信されることを検証する。[...set] はスプレッド構文で Set を配列化している。
  it.each([...SKIP_ON_CORRUPT])(
    'skips a corrupt %s frame and delivers what is behind it',
    async (name) => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const client = new JavaManagedAgentClient({
        baseUrl: 'https://product.example',
        fetch: vi
          .fn<typeof fetch>()
          .mockResolvedValue(
            new Response(corrupt(2, name) + valid(3), { status: 200 }),
          ),
      });

      const frames = [];
      for await (const frame of client.streamEvents({
        sessionId: 'session-1',
        afterSequence: 1,
      })) {
        frames.push(frame);
      }

      expect(frames).toEqual([expect.objectContaining({ sequence: 3 })]);
    },
  );

  // 【補足】未知のイベント名の破損フレームも resync する（フェイルクローズド: 分からないものは安全側に倒す）。
  it('resyncs on a corrupt frame with an unknown event name', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        new Response(corrupt(2, 'item.brand.new') + valid(3), {
          status: 200,
        }),
      ),
    });

    const frames = [];
    for await (const frame of client.streamEvents({
      sessionId: 'session-1',
      afterSequence: 1,
    })) {
      frames.push(frame);
    }

    expect(frames).toHaveLength(2);
    expect(isJavaAgentResyncRequired(frames[0]!)).toBe(true);
    expect(frames[1]).toEqual(expect.objectContaining({ sequence: 3 }));
  });

  // 【補足】event: 行自体が無い破損フレームも、名前不明として resync されることを検証する。
  it('resyncs on a corrupt frame with no event name at all', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          new Response(
            'id: 2\r\ndata: {"sequence":2,"eventId":"evt_2"\r\n\r\n' + valid(3),
            { status: 200 },
          ),
        ),
    });

    const frames = [];
    for await (const frame of client.streamEvents({
      sessionId: 'session-1',
      afterSequence: 1,
    })) {
      frames.push(frame);
    }

    expect(frames).toHaveLength(2);
    expect(isJavaAgentResyncRequired(frames[0]!)).toBe(true);
    expect(frames[1]).toEqual(expect.objectContaining({ sequence: 3 }));
  });

  // 【補足】スキップ許可リスト（SKIP_ON_CORRUPT）の各イベント名が、projectJavaAgentEvent() で
  // 実際に UI イベントへ射影されることを確認する。射影されない名前を許可リストに入れる誤りを防ぐ。
  it('only allows skipping names that project to a UI event', () => {
    for (const name of SKIP_ON_CORRUPT) {
      expect(
        projectJavaAgentEvent({
          sequence: 2,
          eventId: 'evt_2',
          sessionId: 'session-1',
          turnId: 'turn-1',
          type: name,
          createdAt: 2,
          data: {},
          terminal: false,
        }),
      ).toBeDefined();
    }
  });

  // 【補足】連続破損のカウントが、ネットワーク読み取りのチャンク境界をまたいでも引き継がれることを検証する。
  it('accumulates the corrupt budget across read chunks', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const encoder = new TextEncoder();
    const chunks = [
      corrupt(2) + corrupt(3),
      corrupt(4) + corrupt(5) + valid(6),
    ];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        chunks.forEach((chunk) => controller.enqueue(encoder.encode(chunk)));
        controller.close();
      },
    });
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(body, { status: 200 })),
    });

    const frames = [];
    for await (const frame of client.streamEvents({
      sessionId: 'session-1',
      afterSequence: 1,
    })) {
      frames.push(frame);
    }

    // The corrupt run straddles two reads: the fourth corrupt frame still
    // trips the budget.
    //
    // 日本語
    // 破損の連続が 2 回の読み取りにまたがっていても、4 件目の破損でやはり許容回数を超える。
    expect(frames).toHaveLength(2);
    expect(isJavaAgentResyncRequired(frames[0]!)).toBe(true);
    expect(frames[1]).toEqual(expect.objectContaining({ sequence: 6 }));
  });

  // 【補足】連続 3 件までは許容され、間に正常フレームが来ると連続カウントが 0 に戻ることを検証する。
  it('tolerates three consecutive corrupt frames when a valid frame resets the count', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        // A run of exactly three consecutive corrupt frames (4-6) stays under
        // the budget, and the valid frame at 3 resets an earlier count.
        //
        // 日本語
        // ちょうど 3 件連続の破損（4〜6）は許容回数内に収まり、通番 3 の正常フレームがそれ以前のカウントをリセットする。
        new Response(
          corrupt(2) +
            valid(3) +
            corrupt(4) +
            corrupt(5) +
            corrupt(6) +
            valid(7),
          { status: 200 },
        ),
      ),
    });

    const events = [];
    for await (const event of client.streamEvents({
      sessionId: 'session-1',
      afterSequence: 1,
    })) {
      events.push(event);
    }

    expect(events).toEqual([
      expect.objectContaining({ sequence: 3 }),
      expect.objectContaining({ sequence: 7 }),
    ]);
    // Skip warnings are rate-limited: only the first skip logs.
    // スキップ警告はレート制限されている。ログに出るのは最初のスキップだけ。
    expect(warn).toHaveBeenCalledTimes(1);
  });

  // 【補足】破損と正常が交互に 20 件ずつ来る場合、正常 20 件は配信され、スキップ警告は初回のみ
  // （以降は SKIP_LOG_EVERY = 50 件ごと）に抑えられることを検証する。ログの洪水を防ぐため。
  it('rate-limits skip warnings when corruption alternates with valid frames', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let stream = '';
    for (let index = 2; index <= 41; index += 1) {
      stream += index % 2 === 0 ? corrupt(index) : valid(index);
    }
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(stream, { status: 200 })),
    });

    const events = [];
    for await (const event of client.streamEvents({
      sessionId: 'session-1',
      afterSequence: 1,
    })) {
      events.push(event);
    }

    expect(events).toHaveLength(20);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  // 【補足】最後のフレームが空行で終わらずに接続が切れた場合、破損ではなく「途中切断」として
  // 専用メッセージ（closed mid-frame）で 1 回だけ警告し、破損の許容回数を消費しないことを検証する。
  it('logs a mid-frame close distinctly and spares the budget', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          'id: 2\r\nevent: item.output_text.delta\r\ndata: {"sequence":2,"eventId":"evt_2","sessionId":"session-1","turnId":"turn-1","type":"item.output_text.delta","createdAt":2,"data":{},"terminal":true}\r\n\r\n' +
            // Truncated final frame without the terminating blank line.
            // 終端の空行が無い、途中で切れた最後のフレーム。
            'id: 3\r\nevent: item.output_text.delta\r\ndata: {"sequence":3,"ev',
          { status: 200 },
        ),
      ),
    });

    const events = [];
    for await (const event of client.streamEvents({
      sessionId: 'session-1',
      afterSequence: 1,
    })) {
      events.push(event);
    }

    expect(events).toEqual([expect.objectContaining({ sequence: 2 })]);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('closed mid-frame'),
    );
  });

  // 【補足】data: 行に到達する前に切断された末尾フレームも、途中切断として警告されることを検証する。
  it('warns when the stream closes before the trailing frame even reaches its data line', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          valid(2) +
            // The tear lands before the data: line: no payload at all.
            // 切断は data: 行より前で起きている。ペイロードはまったく無い。
            'id: 3\r\nevent: item.output_text.delta\r\n',
          { status: 200 },
        ),
      ),
    });

    const events = [];
    for await (const event of client.streamEvents({
      sessionId: 'session-1',
      afterSequence: 1,
    })) {
      events.push(event);
    }

    expect(events).toEqual([expect.objectContaining({ sequence: 2 })]);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('closed mid-frame'),
    );
  });

  // 【補足】破損 3 件 + 末尾の途中切断で、途中切断が 4 件目として数えられない（許容回数超過の resync は起きない）
  // こと、ただし何も配信されていないので終端フォールバックの resync が 1 件返ることを検証する。
  it('charges the budget for corrupt frames but not for a mid-frame close', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          // Three corrupt frames stay under the budget; the torn tail must
          // not take the fourth slot. With nothing delivered at all, the end
          // of the stream still surfaces the loss.
          //
          // 日本語
          // 破損 3 件は許容回数内。途中で切れた末尾が 4 つ目の枠を取ってはならない。
          // それでも何も配信されていないので、ストリーム終端で欠落が表面化する（resync になる）。
          corrupt(2) +
            corrupt(3) +
            corrupt(4) +
            'id: 5\r\nevent: item.output_text.delta\r\ndata: {"sequence":5,"ev',
          { status: 200 },
        ),
      ),
    });

    const frames = [];
    for await (const frame of client.streamEvents({
      sessionId: 'session-1',
      afterSequence: 1,
    })) {
      frames.push(frame);
    }

    expect(frames).toHaveLength(1);
    expect(isJavaAgentResyncRequired(frames[0]!)).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('closed mid-frame'),
    );
  });

  // 【補足】ストリーム途中で id/event 行だけあって data 行の無いフレームは、ハートビートではなく
  // 破損として扱われる（スキップ + 警告）ことを検証する。
  it('counts a mid-stream frame without a data line as corrupt', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          // A complete frame with id/event lines but no data line is
          // malformed server output, not a heartbeat.
          //
          // 日本語
          // id/event 行はあるが data 行が無い完結フレームは、ハートビートではなくサーバー出力の不正。
          'id: 2\r\nevent: item.output_text.delta\r\n\r\n' + valid(3),
          { status: 200 },
        ),
      ),
    });

    const events = [];
    for await (const event of client.streamEvents({
      sessionId: 'session-1',
      afterSequence: 1,
    })) {
      events.push(event);
    }

    expect(events).toEqual([expect.objectContaining({ sequence: 3 })]);
    expect(warn).toHaveBeenCalledOnce();
  });

  // 【補足】data 行無しフレームも破損の連続カウントに含まれ、4 件で resync になることを検証する。
  it('charges the budget for mid-stream frames without a data line', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const noData = (sequence: number) =>
      `id: ${sequence}\r\nevent: item.output_text.delta\r\n\r\n`;
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        // Four no-data frames trip the budget; the valid frame behind them
        // disables the end-of-stream fallback.
        //
        // 日本語
        // data 行無しフレーム 4 件で許容回数を超える。後ろの正常フレームが終端時のフォールバックを無効化する。
        new Response(noData(2) + noData(3) + noData(4) + noData(5) + valid(6), {
          status: 200,
        }),
      ),
    });

    const frames = [];
    for await (const frame of client.streamEvents({
      sessionId: 'session-1',
      afterSequence: 1,
    })) {
      frames.push(frame);
    }

    expect(frames).toHaveLength(2);
    expect(isJavaAgentResyncRequired(frames[0]!)).toBe(true);
    expect(frames[1]).toEqual(expect.objectContaining({ sequence: 6 }));
  });

  // 【補足】ハートビート（`: keepalive`）が何件来ても破損とはみなされず、警告も出ないことを検証する。
  it('does not count heartbeats toward the corrupt-frame budget', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          new Response(
            ': keepalive\r\n\r\n'.repeat(5) +
              'id: 2\r\nevent: item.output_text.delta\r\ndata: {"sequence":2,"eventId":"evt_2","sessionId":"session-1","turnId":"turn-1","type":"item.output_text.delta","createdAt":2,"data":{},"terminal":false}\r\n\r\n',
            { status: 200 },
          ),
        ),
    });

    const events = [];
    for await (const event of client.streamEvents({
      sessionId: 'session-1',
      afterSequence: 1,
    })) {
      events.push(event);
    }

    expect(events).toEqual([expect.objectContaining({ sequence: 2 })]);
    expect(warn).not.toHaveBeenCalled();
  });

  // 【補足】逆に、破損の間にハートビートが挟まっても連続カウントがリセットされない
  // （ハートビートで許容回数を「薄める」ことができない）ことを検証する。
  it('does not let heartbeats dilute the corrupt-frame budget', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const heartbeat = ': keepalive\r\n\r\n';
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          // The valid frame behind the corrupt run disables the
          // end-of-stream fallback, so only the budget trip can produce the
          // first frame.
          //
          // 日本語
          // 破損の連続の後ろにある正常フレームが終端時のフォールバックを無効化するので、
          // 最初のフレームを生み出せるのは許容回数の超過だけになる。
          corrupt(2) +
            heartbeat +
            corrupt(3) +
            heartbeat +
            corrupt(4) +
            heartbeat +
            corrupt(5) +
            valid(6),
          { status: 200 },
        ),
      ),
    });

    const frames = [];
    for await (const frame of client.streamEvents({
      sessionId: 'session-1',
      afterSequence: 1,
    })) {
      frames.push(frame);
    }

    expect(frames).toHaveLength(2);
    expect(isJavaAgentResyncRequired(frames[0]!)).toBe(true);
    expect(frames[1]).toEqual(expect.objectContaining({ sequence: 6 }));
  });

  // 【補足】JSON としては正しくても、文字列の type を持つオブジェクトでない data（null / [] / {}）は
  // 壊れた JSON と同様に破損として扱われることを検証する。
  it('counts data frames without a string event type as corrupt', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          // Valid JSON, but none of these is an event object (the schema
          // requires a string `type`): as corrupt as broken JSON.
          //
          // 日本語
          // いずれも有効な JSON だが、イベントオブジェクトではない（スキーマは文字列の `type` を必須とする）。
          // したがって壊れた JSON と同じく破損扱い。
          'id: 2\r\nevent: item.output_text.delta\r\ndata: null\r\n\r\n' +
            valid(3) +
            'id: 4\r\nevent: item.output_text.delta\r\ndata: []\r\n\r\n' +
            valid(5) +
            'id: 6\r\nevent: item.output_text.delta\r\ndata: {}\r\n\r\n' +
            valid(7),
          { status: 200 },
        ),
      ),
    });

    const events = [];
    for await (const event of client.streamEvents({
      sessionId: 'session-1',
      afterSequence: 1,
    })) {
      events.push(event);
    }

    expect(events).toEqual([
      expect.objectContaining({ sequence: 3 }),
      expect.objectContaining({ sequence: 5 }),
      expect.objectContaining({ sequence: 7 }),
    ]);
    // Rate-limited: only the first skip logs.
    // レート制限: ログに出るのは最初のスキップだけ。
    expect(warn).toHaveBeenCalledTimes(1);
  });

  // 【補足】resync_required フレーム自体が破損していても、名前がスキップ許可リストに無いので
  // フェイルクローズドで resync として扱われる（再同期要求を取りこぼさない）ことを検証する。
  it('treats a corrupt id-less resync frame as a resync request', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          'event:agent.session.resync_required\r\ndata:{"type":"agent.session.resync_required","sessionId":"sess\r\n\r\n' +
            // The valid frame behind it disables the end-of-stream fallback,
            // so only the fail-closed resync rule can produce the first
            // frame.
            //
            // 日本語
            // 後ろの正常フレームが終端時のフォールバックを無効化するので、最初のフレームを生み出せるのは
            // フェイルクローズドの resync 規則だけになる。
            valid(4),
          { status: 200 },
        ),
      ),
    });

    const frames = [];
    for await (const frame of client.streamEvents({
      sessionId: 'session-1',
      afterSequence: 3,
    })) {
      frames.push(frame);
    }

    expect(frames).toHaveLength(2);
    expect(isJavaAgentResyncRequired(frames[0]!)).toBe(true);
    expect(frames[1]).toEqual(expect.objectContaining({ sequence: 4 }));
  });

  // 【補足】Java サーバーの安定したエラー封筒（code / message / request_id）が、JavaManagedAgentHttpError の
  // status / code / message / requestId（snake_case → camelCase）に写されることを検証する。
  // 409 の agent_api_idempotency_conflict は「同じ冪等キーで異なる内容を送った」ことを表す。
  it('maps the stable Java error envelope', async () => {
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        jsonResponse(
          {
            error: {
              code: 'agent_api_idempotency_conflict',
              message: 'conflict',
              request_id: 'request-409',
            },
          },
          409,
        ),
      ),
    });

    await expect(
      client.createSession({
        requestId: 'r1',
        idempotencyKey: 'key-1',
        agentId: 'dataworks_data_agent',
        input: [{ type: 'input_text', text: 'hello' }],
      }),
    ).rejects.toEqual(
      expect.objectContaining<Partial<JavaManagedAgentHttpError>>({
        status: 409,
        code: 'agent_api_idempotency_conflict',
        message: 'conflict',
        requestId: 'request-409',
      }),
    );
  });

  // 【補足】ターンのキャンセル要求で、turnId と idempotencyKey が欠けずにそのまま送られることを検証する。
  it('sends the cancel-critical fields verbatim', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        sessionId: 's1',
        turnId: 'p1',
        status: 'accepted',
        replayed: false,
        operationId: 'cancel-1',
        admissionStage: 'java_durable',
        deliveryState: 'pending',
      }),
    );
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });

    await client.cancelTurn({
      requestId: 'rid-1',
      idempotencyKey: 'key-cancel',
      sessionId: 's1',
      turnId: 'p1',
    });

    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe(
      'https://product.example/api/agent/web-shell/v1/turns/cancel',
    );
    // A dropped turnId or idempotencyKey cancels nothing and dedupe-breaks.
    // turnId や idempotencyKey が落ちると、何もキャンセルされず、重複排除（dedupe）も壊れる。
    expect(JSON.parse(String(init?.body))).toEqual({
      requestId: 'rid-1',
      idempotencyKey: 'key-cancel',
      sessionId: 's1',
      turnId: 'p1',
    });
  });

  // 【補足】最近のトランスクリプトアイテムを 1 ページだけ取得し、サーバー署名付きの不透明（opaque）な
  // カーソル文字列を解釈・加工せずそのまま送ることを検証する（fetch は 1 回だけ）。
  it('loads one recent Item page and passes its opaque older cursor verbatim', async () => {
    const page = {
      items: [{ id: 'recent-item' }],
      nextCursor: 'signed-backward.cursor',
      hasMore: true,
      snapshotThroughSequence: 120,
    };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse(page));
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });
    const signal = new AbortController().signal;
    expect(
      await client.getRecentTranscriptItems(
        { sessionId: 's1', cursor: 'signed-backward.cursor', limit: 2 },
        signal,
      ),
    ).toEqual(page);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe(
      'https://product.example/api/agent/web-shell/v1/transcript/items/query',
    );
    expect(JSON.parse(String(init?.body))).toEqual({
      sessionId: 's1',
      cursor: 'signed-backward.cursor',
      limit: 2,
    });
    expect(init?.signal).toBe(signal);
  });

  // 【補足】カーソル期限切れ（409 cursor_expired）は、自動で全履歴を取り直したりせず、
  // そのままエラーとして呼び出し側に返す（fetch は 1 回だけ）ことを検証する。
  it('surfaces an expired recent Item cursor without draining or replaying history', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: { code: 'cursor_expired', message: 'Expired' },
        }),
        {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        },
      ),
    );
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });
    await expect(
      client.getRecentTranscriptItems({
        sessionId: 's1',
        cursor: 'expired',
        limit: 2,
      }),
    ).rejects.toMatchObject({ code: 'cursor_expired', status: 409 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  // 【補足】セッション取得・トランスクリプト取得・ターン送信（プロンプト投入）の 3 API が、
  // 正しい URL へリクエスト内容をそのまま送ることを検証する。
  it('sends getSession, transcript and submit surfaces verbatim', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => jsonResponse({}));
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });

    await client.getSession('s1');
    await client.getTranscript({
      sessionId: 's1',
      cursor: 'before-1',
      limit: 50,
    });
    await client.submitTurn({
      requestId: 'rid-2',
      idempotencyKey: 'key-submit',
      sessionId: 's1',
      input: [{ type: 'input_text', text: 'go' }],
    });

    const getCall = fetchImpl.mock.calls[0]!;
    const txCall = fetchImpl.mock.calls[1]!;
    const submitCall = fetchImpl.mock.calls[2]!;
    expect(String(getCall[0])).toBe(
      'https://product.example/api/agent/web-shell/v1/sessions/get',
    );
    expect(JSON.parse(String(getCall[1]?.body))).toEqual({ sessionId: 's1' });
    expect(String(txCall[0])).toBe(
      'https://product.example/api/agent/web-shell/v1/transcript/query',
    );
    expect(JSON.parse(String(txCall[1]?.body))).toEqual({
      sessionId: 's1',
      cursor: 'before-1',
      limit: 50,
    });
    expect(String(submitCall[0])).toBe(
      'https://product.example/api/agent/web-shell/v1/turns/submit',
    );
    expect(JSON.parse(String(submitCall[1]?.body))).toEqual({
      requestId: 'rid-2',
      idempotencyKey: 'key-submit',
      sessionId: 's1',
      input: [{ type: 'input_text', text: 'go' }],
    });
  });

  // 【補足】ゲートウェイが HTML の 502 を返した場合でも、JSON パースの SyntaxError を漏らさず、
  // http_502 という安定コードと x-request-id ヘッダー由来の requestId を持つエラーにすることを検証する。
  it('falls back to the stable http error code for a non-JSON gateway error', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('<html>bad gateway</html>', {
        status: 502,
        headers: {
          'content-type': 'text/html',
          'x-request-id': 'gateway-request-502',
        },
      }),
    );
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });

    // A gateway's HTML 502 must not escape as a raw SyntaxError.
    // ゲートウェイの HTML による 502 が、生の SyntaxError として外に漏れてはならない。
    await expect(client.getSession('s1')).rejects.toEqual(
      expect.objectContaining<Partial<JavaManagedAgentHttpError>>({
        status: 502,
        code: 'http_502',
        requestId: 'gateway-request-502',
      }),
    );
  });

  // 【補足】SSE の応答にボディが無い場合、agent_api_stream_unavailable エラーで reject することを検証する。
  // 非同期ジェネレーターは最初の next() 呼び出しで初めて本体が実行されるため、next() の結果を検証している。
  it('rejects a null event-stream body as unavailable', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 200 }));
    const client = new JavaManagedAgentClient({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });

    await expect(
      client.streamEvents({ sessionId: 's1' }).next(),
    ).rejects.toEqual(
      expect.objectContaining<Partial<JavaManagedAgentHttpError>>({
        code: 'agent_api_stream_unavailable',
      }),
    );
  });
});
