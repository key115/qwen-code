import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { artifact } from './managed-tool-result.test-fixtures';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import { pendingQuestion } from './managed-question.test-fixtures';
import {
  sideQuery,
  sideQueryContext,
} from './managed-side-query.test-fixtures';
import {
  diagnosticContext,
  diagnosticResources,
  diagnosticStats,
  diagnosticTrace,
} from './managed-diagnostics.test-fixtures';

// 【補足】このファイルの役割: createJavaManagedAgentProvider()（java-managed-agent-provider.ts）の総合テスト。
// このプロバイダーは Web Shell の UI（use-managed-*.ts のフック群、ManagedSessionsPage.tsx など）が使う
// ManagedAgentProvider インターフェースを、Java 製マネージドエージェントサーバーの WebShell 用 HTTP ルート
// （/api/agent/web-shell/v1/...）と公開 API（/v1/agents/...）に対応付ける変換層である。
// 各テストは fetch を vi.fn<typeof fetch>() で差し替え、主に次を検証する:
//   - 呼び出すルート URL・HTTP メソッド・本文（sessionId / requestId / idempotencyKey など）
//   - 認証ヘッダー（getHeaders）・Cookie（credentials: 'include'）・中断シグナル（AbortSignal）の受け渡し
//   - サーバー応答の検証（別セッション・別操作の応答は 'identity mismatch' で拒否）
//   - Java 側のセッション状態から UI 用の能力フラグ（canSend / canCancel など）への射影（projection）
//   - SSE（Server-Sent Events）ストリームのイベント変換、承認・質問への回答の非同期操作の追跡
// 各機能（sideQueries, diagnostics, mcpManagement 等）は任意機能のため、`provider.xxx!` の非 null アサーションで呼んでいる。

// 【補足】任意の値を 200 OK の JSON 応答（Response）にするヘルパー。fetch モックの戻り値に使う。
function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('createJavaManagedAgentProvider', () => {
  // 【補足】サイドクエリ（会話本体とは別に投げる補助質問。/btw など）の 6 操作
  // （context / create / list / get / stream / cancel）が、それぞれ session-side-queries/<操作> ルートへ送られることを検証する。
  // stream は SSE の snapshot フレームを返し、afterRevision: 1 を指定すると resultRevision が 1 以下の
  // 古いスナップショット（running）は捨てられ、それより新しい完全なスナップショットだけが届く（再開時の重複防止）。
  // create には呼び出し側の冪等キーがそのまま付き、全リクエストに同じ中断シグナルが渡ることも確認する。
  it('uses the private product side-query routes and resumes full snapshots by revision', async () => {
    const running = {
      ...sideQuery,
      status: 'running',
      resultRevision: 1,
      text: 'partial',
    };
    const frames = [running, running, sideQuery]
      .map((query) => `event: snapshot\ndata: ${JSON.stringify(query)}\n\n`)
      .join('');
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(sideQueryContext))
      .mockResolvedValueOnce(jsonResponse(running))
      .mockResolvedValueOnce(
        jsonResponse({ items: [running], nextCursor: 'older' }),
      )
      .mockResolvedValueOnce(jsonResponse(running))
      .mockResolvedValueOnce(
        new Response(frames, {
          headers: { 'content-type': 'text/event-stream' },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ ...sideQuery, status: 'cancelled' }),
      );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });
    const signal = new AbortController().signal;
    const options = { clientId: 'c', signal };
    const api = provider.sideQueries!;
    expect(await api.context('s1', options)).toEqual(sideQueryContext);
    await api.create(
      's1',
      { kind: 'btw', question: 'question' },
      { ...options, idempotencyKey: 'original-key' },
    );
    await api.list('s1', { ...options, cursor: 'cursor', limit: 20 });
    await api.get('s1', 'q1', options);
    const snapshots = [];
    for await (const snapshot of api.stream('s1', 'q1', {
      ...options,
      afterRevision: 1,
    }))
      snapshots.push(snapshot);
    expect(snapshots).toEqual([sideQuery]);
    await api.cancel('s1', 'q1', options);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(
      ['context', 'create', 'list', 'get', 'stream', 'cancel'].map(
        (route) =>
          `https://product.example/api/agent/web-shell/v1/session-side-queries/${route}`,
      ),
    );
    expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toEqual({
      sessionId: 's1',
      kind: 'btw',
      question: 'question',
      idempotencyKey: 'original-key',
    });
    expect(JSON.parse(String(fetchImpl.mock.calls[4][1]?.body))).toEqual({
      sessionId: 's1',
      queryId: 'q1',
      afterRevision: 1,
    });
    expect(
      fetchImpl.mock.calls.every(([, request]) => request?.signal === signal),
    ).toBe(true);
  });

  // 【補足】診断情報（コンテキスト使用量・統計・リソース・エージェントトレース）が、それぞれ
  // <ルート>/query へ読み取り専用（passive: 状態を変えない）で問い合わせられること、トレースにはページング用の
  // cursor / limit が付くこと、別セッション（foreign）の応答は 'identity mismatch' で拒否されることを検証する。
  // 最後に、closed（終了済み）セッションでも capabilities.diagnostics は true のまま、canSend は false になることを確認する。
  it('reads diagnostics through passive product routes and rejects foreign snapshots', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(diagnosticContext))
      .mockResolvedValueOnce(jsonResponse(diagnosticStats))
      .mockResolvedValueOnce(jsonResponse(diagnosticResources))
      .mockResolvedValueOnce(jsonResponse(diagnosticTrace));
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant:actor',
      fetch: fetchImpl,
    });
    const signal = new AbortController().signal;
    const request = { clientId: 'c', signal };
    await expect(
      provider.diagnostics!.getContextUsage('s1', request),
    ).resolves.toEqual(diagnosticContext);
    await expect(
      provider.diagnostics!.getStatistics('s1', request),
    ).resolves.toEqual(diagnosticStats);
    await expect(
      provider.diagnostics!.getResources('s1', request),
    ).resolves.toEqual(diagnosticResources);
    await expect(
      provider.diagnostics!.listAgentTrace('s1', {
        ...request,
        cursor: 'older',
        limit: 20,
      }),
    ).resolves.toEqual(diagnosticTrace);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(
      [
        'session-context-usage',
        'session-stats',
        'session-resources',
        'session-agent-trace',
      ].map(
        (route) =>
          `https://product.example/api/agent/web-shell/v1/${route}/query`,
      ),
    );
    expect(JSON.parse(String(fetchImpl.mock.calls[3][1]?.body))).toEqual({
      sessionId: 's1',
      cursor: 'older',
      limit: 20,
    });
    expect(
      fetchImpl.mock.calls.every(([, options]) => options?.signal === signal),
    ).toBe(true);
    fetchImpl.mockResolvedValueOnce(
      jsonResponse({ ...diagnosticStats, sessionId: 'foreign' }),
    );
    await expect(
      provider.diagnostics!.getStatistics('s1', request),
    ).rejects.toThrow('identity mismatch');
    fetchImpl.mockResolvedValueOnce(
      jsonResponse({
        sessionId: 's1',
        status: 'closed',
        createdAt: 1,
        updatedAt: 2,
        capabilities: { diagnostics: true, workspaceTurns: false },
      }),
    );
    const summary = await provider.getSession('s1', request);
    expect(summary.capabilities.diagnostics).toBe(true);
    expect(summary.capabilities.canSend).toBe(false);
  });

  // 【補足】サーバーが capabilities.clientFiles を true と広告（advertise）した場合だけ、
  // UI 側の clientFiles 能力（クライアントからのファイル参照機能）が true になることを検証する。
  it('projects the client files capability only when the server advertises it', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant:actor',
      fetch: fetchImpl,
    });
    for (const advertised of [true, false]) {
      fetchImpl.mockResolvedValueOnce(
        jsonResponse({
          sessionId: 's1',
          status: 'closed',
          createdAt: 1,
          updatedAt: 2,
          capabilities: { clientFiles: advertised },
        }),
      );
      const summary = await provider.getSession('s1', { clientId: 'c' });
      expect(summary.capabilities.clientFiles === true).toBe(advertised);
    }
  });

  // 【補足】コンテキスト圧縮（会話履歴を要約してトークンを節約する操作）の送信が sessions/compress へ、
  // 状態照会が operations/query へ送られることを検証する。送信には期待する圧縮リビジョン
  // （expectedCompactionRevision: 楽観的排他制御の版番号）と冪等キーが付く。
  // 応答の operationId や sessionId が要求と違えば 'identity mismatch' で拒否する。
  it('submits and reads a compression operation through the product routes', async () => {
    const operation = {
      operationId: 'compression-1',
      sessionId: 's1',
      type: 'context_compression',
      status: 'running',
      expectedCompactionRevision: 0,
      replayed: false,
    };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => jsonResponse(operation));
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant:actor',
      fetch: fetchImpl,
    });
    const signal = new AbortController().signal;
    await expect(
      provider.contextCompression!.submit(
        's1',
        { expectedCompactionRevision: 0 },
        {
          clientId: 'c',
          idempotencyKey: 'original',
          signal,
        },
      ),
    ).resolves.toEqual(operation);
    const [url, request] = fetchImpl.mock.calls[0];
    expect(url).toBe(
      'https://product.example/api/agent/web-shell/v1/sessions/compress',
    );
    expect(JSON.parse(String(request?.body))).toEqual({
      sessionId: 's1',
      expectedCompactionRevision: 0,
      idempotencyKey: 'original',
      requestId: expect.any(String),
    });
    await expect(
      provider.contextCompression!.query('s1', 'compression-1', {
        clientId: 'c',
        signal,
      }),
    ).resolves.toEqual(operation);
    expect(fetchImpl.mock.calls[1][0]).toBe(
      'https://product.example/api/agent/web-shell/v1/operations/query',
    );
    expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toEqual({
      sessionId: 's1',
      operationId: 'compression-1',
    });
    fetchImpl.mockResolvedValueOnce(
      jsonResponse({ ...operation, operationId: 'other' }),
    );
    await expect(
      provider.contextCompression!.query('s1', 'compression-1', {
        clientId: 'c',
      }),
    ).rejects.toThrow('identity mismatch');
    fetchImpl.mockResolvedValueOnce(
      jsonResponse({ ...operation, sessionId: 'other' }),
    );
    await expect(
      provider.contextCompression!.submit(
        's1',
        { expectedCompactionRevision: 0 },
        {
          clientId: 'c',
          idempotencyKey: 'original',
        },
      ),
    ).rejects.toThrow('identity mismatch');
  });

  // 【補足】セッション要約の compactionRevision と実行中の圧縮操作 ID が UI 用要約に写されること、
  // 圧縮操作が進行中の間は canSend が false になり、新しいターン（Turn: 1 回のユーザー入力〜応答の単位）が
  // 圧縮と競合（race）しないことを検証する。compactionRevision が無い応答では 0 とみなされること、
  // contextCompression 機能はオプション指定なしでも常に提供されることも確認する。
  it('projects compression revision and remote operation without allowing a Turn to race it', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        sessionId: 's1',
        status: 'active',
        title: 'Session',
        createdAt: 1,
        updatedAt: 2,
        workspace: { workspaceId: 'ws', cwdRelative: '.', contextRevision: 1 },
        compactionRevision: 15,
        contextCompressionOperationId: 'op',
        capabilities: { workspaceTurns: true, contextCompression: true },
      }),
    );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant:actor',
      fetch: fetchImpl,
    });
    const session = await provider.getSession('s1', { clientId: 'c' });
    expect(session.compactionRevision).toBe(15);
    expect(session.contextCompressionOperationId).toBe('op');
    expect(session.capabilities.contextCompression).toBe(true);
    expect(session.capabilities.canSend).toBe(false);
    fetchImpl.mockResolvedValue(
      jsonResponse({
        sessionId: 's1',
        status: 'active',
        createdAt: 1,
        updatedAt: 2,
      }),
    );
    expect(
      (await provider.getSession('s1', { clientId: 'c' })).compactionRevision,
    ).toBe(0);
    expect(
      createJavaManagedAgentProvider({ baseUrl: 'https://product.example' })
        .contextCompression,
    ).toBeDefined();
  });

  // 【補足】回復がブロックされたターン（recovery_blocked）を持つセッションは phase 'failed'・canSend false となり、
  // 失敗コードが failure.code に入ることを検証する。キャンセル可否はサーバーの recovery.actions.cancel に従い、
  // recovery 情報が無い（undefined）場合は従来どおりキャンセル可能として扱う（cancel !== false）。
  it.each([undefined, true, false])(
    'keeps a recovery-blocked Turn parked with server cancel permission %s',
    async (cancel) => {
      const provider = createJavaManagedAgentProvider({
        baseUrl: 'https://product.example',
        fetch: vi.fn<typeof fetch>().mockResolvedValue(
          jsonResponse({
            sessionId: 's1',
            title: 'Blocked',
            status: 'active',
            createdAt: 1,
            updatedAt: 2,
            ...(cancel === undefined
              ? {}
              : {
                  recovery: {
                    state: 'awaiting_evidence',
                    reasonCode: 'recovery_evidence_unavailable',
                    turnId: 't1',
                    nextTurnAllowed: false,
                    actions: {
                      recheck: false,
                      cancel,
                      continueInNewSession: true,
                    },
                  },
                }),
            activeTurn: {
              turnId: 't1',
              status: 'recovery_blocked',
              submittedAt: 1,
              errorCode: 'hosted_harness_recovery_blocked',
            },
          }),
        ),
      });
      const summary = await provider.getSession('s1', { clientId: 'client' });
      expect(summary.phase).toBe('failed');
      expect(summary.capabilities.canSend).toBe(false);
      expect(summary.capabilities.canCancel).toBe(cancel !== false);
      expect(summary.failure?.code).toBe('hosted_harness_recovery_blocked');
    },
  );

  // 【補足】名前変更（rename）能力は、ターン実行中（canSend false）かどうかとは無関係に、
  // サーバーが capabilities.rename を true と広告した場合だけ有効になることを検証する。
  it.each([true, false, undefined])(
    'uses the advertised rename capability %s independently of a running Turn',
    async (rename) => {
      const provider = createJavaManagedAgentProvider({
        baseUrl: 'https://product.example',
        fetch: vi.fn<typeof fetch>().mockResolvedValue(
          jsonResponse({
            sessionId: 's1',
            title: 'Running',
            status: 'active',
            createdAt: 1,
            updatedAt: 2,
            activeTurn: { turnId: 't1', status: 'running', submittedAt: 1 },
            capabilities: { rename },
          }),
        ),
      });
      const summary = await provider.getSession('s1', { clientId: 'client' });
      expect(summary.capabilities.canSend).toBe(false);
      expect(summary.capabilities.canRename === true).toBe(rename === true);
    },
  );

  // 【補足】名前変更の結果として、要求した名前ではなくサーバーが確定・保存した名前（Stored name）を返すこと
  // （replayed: true は冪等キーによる再送で前回の結果が返された印）、および応答が別セッションのものだったり
  // title を欠いていたりすると 'rename response is invalid' で拒否することを検証する。
  it('returns the confirmed rename and rejects a different Session or missing title', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ sessionId: 's1', title: 'Stored name', replayed: true }),
      )
      .mockResolvedValueOnce(jsonResponse({ sessionId: 's2', title: 'Other' }))
      .mockResolvedValueOnce(jsonResponse({ sessionId: 's1' }));
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });
    const command = { clientId: 'c', idempotencyKey: 'original' };
    expect(
      await provider.renameSession!('s1', 'Requested name', command),
    ).toEqual({ displayName: 'Stored name' });
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({
      sessionId: 's1',
      title: 'Requested name',
      idempotencyKey: 'original',
    });
    await expect(
      provider.renameSession!('s1', 'Requested name', command),
    ).rejects.toThrow('rename response is invalid');
    await expect(
      provider.renameSession!('s1', 'Requested name', command),
    ).rejects.toThrow('rename response is invalid');
  });

  // 【補足】ツール実行の詳細（入力・出力）を tool-details/get から取得し、空文字の出力も
  // 欠落扱いにせずそのまま返すこと、テナント/操作者ヘッダーと中断シグナルが付くことを検証する。
  it('reads tool details through the authenticated WebShell route and preserves empty output', async () => {
    const details = {
      input: { command: 'true' },
      output: '',
      truncated: false,
    };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse(details));
    const abort = new AbortController();
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant:actor',
      getHeaders: () => ({
        'X-Qwen-Tenant-Id': 'tenant',
        'X-Qwen-Actor-Id': 'actor',
      }),
      fetch: fetchImpl,
    });
    expect(
      await provider.toolDetails!.get('session-1', 'item-1', {
        clientId: 'client',
        signal: abort.signal,
      }),
    ).toEqual(details);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, request] = fetchImpl.mock.calls[0];
    expect(url).toBe(
      'https://product.example/api/agent/web-shell/v1/tool-details/get',
    );
    expect(JSON.parse(String(request?.body))).toEqual({
      sessionId: 'session-1',
      itemId: 'item-1',
    });
    expect(request?.signal).toBe(abort.signal);
    expect(new Headers(request?.headers).get('X-Qwen-Tenant-Id')).toBe(
      'tenant',
    );
    expect(new Headers(request?.headers).get('X-Qwen-Actor-Id')).toBe('actor');
  });

  // 【補足】選択中セッションで使えるスキル一覧を session-skills/query へ POST で取得し、
  // 認証ヘッダー・Cookie・中断シグナルが付くことを検証する。
  it('reads the selected Session Skill catalog with authenticated cancellable requests', async () => {
    const catalog = {
      skills: [{ name: 'review', description: 'Published review.' }],
    };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse(catalog));
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
      getHeaders: () => ({ authorization: 'Bearer scoped' }),
    });
    const abort = new AbortController();
    expect(
      await provider.skills!.list('session-a', {
        clientId: 'client',
        signal: abort.signal,
      }),
    ).toEqual(catalog);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(
      'https://product.example/api/agent/web-shell/v1/session-skills/query',
    );
    expect(init?.method).toBe('POST');
    expect(init?.signal).toBe(abort.signal);
    expect(init?.credentials).toBe('include');
    expect(new Headers(init?.headers).get('authorization')).toBe(
      'Bearer scoped',
    );
    expect(JSON.parse(String(init?.body))).toEqual({ sessionId: 'session-a' });
  });
  // 【補足】選択中セッションの MCP（Model Context Protocol）サーバー一覧を session-mcp/query から取得することを、
  // スキル一覧と同じ観点で検証する。
  it('reads the selected Session MCP catalog with authenticated cancellable requests', async () => {
    const catalog = {
      object: 'agent.mcp_catalog',
      session_id: 'session-a',
      servers: [],
    };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse(catalog));
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
      getHeaders: () => ({ authorization: 'Bearer scoped' }),
    });
    const abort = new AbortController();
    expect(
      await provider.mcp!.list('session-a', {
        clientId: 'client',
        signal: abort.signal,
      }),
    ).toEqual(catalog);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(
      'https://product.example/api/agent/web-shell/v1/session-mcp/query',
    );
    expect(init?.method).toBe('POST');
    expect(init?.signal).toBe(abort.signal);
    expect(init?.credentials).toBe('include');
    expect(new Headers(init?.headers).get('authorization')).toBe(
      'Bearer scoped',
    );
    expect(JSON.parse(String(init?.body))).toEqual({ sessionId: 'session-a' });
  });

  // 【補足】ワークスペース登録（ローカルノード上のディレクトリをワークスペースとして登録する機能）について、
  // create が呼び出し側の冪等キーと新しい requestId を送ること、query / create の応答の operationId や
  // 操作種別（workspace_create 以外）が違えば拒否すること、checkDirectory の応答の nodeId が違えば拒否することを検証する。
  // enableWorkspaceBinding を指定しないプロバイダーでは workspaceBinding 自体が undefined（機能無効）になる。
  it('preserves Workspace registration keys and validates directory and operation identities', async () => {
    const operation = {
      operationId: 'registration-a',
      type: 'workspace_create',
      status: 'running',
      replayed: false,
    };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => jsonResponse(operation));
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant:actor',
      enableWorkspaceBinding: true,
      fetch: fetchImpl,
    });
    const registration = provider.workspaceBinding!.registration!;
    expect(
      await registration.create(
        { nodeId: 'mac', path: '/project', displayName: 'Project' },
        { clientId: 'client', idempotencyKey: 'original' },
      ),
    ).toEqual(operation);
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({
      nodeId: 'mac',
      path: '/project',
      displayName: 'Project',
      idempotencyKey: 'original',
      requestId: expect.any(String),
    });
    expect(
      await registration.query('registration-a', { clientId: 'client' }),
    ).toEqual(operation);
    fetchImpl.mockImplementation(async () =>
      jsonResponse({ ...operation, operationId: 'wrong' }),
    );
    await expect(
      registration.query('registration-a', { clientId: 'client' }),
    ).rejects.toThrow('identity mismatch');
    fetchImpl.mockImplementation(async () =>
      jsonResponse({ ...operation, type: 'cwd_change' }),
    );
    await expect(
      registration.create(
        { nodeId: 'mac', path: '/project', displayName: 'Project' },
        { clientId: 'client', idempotencyKey: 'original' },
      ),
    ).rejects.toThrow('identity mismatch');
    fetchImpl.mockImplementation(async () =>
      jsonResponse({
        nodeId: 'different',
        canonicalPath: '/project',
        platform: 'darwin',
      }),
    );
    await expect(
      registration.checkDirectory(
        { nodeId: 'mac', path: '/project' },
        { clientId: 'client' },
      ),
    ).rejects.toThrow('identity mismatch');
    expect(
      createJavaManagedAgentProvider({ baseUrl: 'https://product.example' })
        .workspaceBinding,
    ).toBeUndefined();
  });

  // 【補足】承認モード（default / auto-edit / yolo など。ツール実行前にユーザー確認を求めるかどうか）の
  // 選択肢照会が session-approval/query、変更が session-approval/change へ送られ、変更時は呼び出し側の
  // requestId と冪等キーをそのまま使うことを検証する。応答に混じった内部フィールド（privateRoute）は
  // UI へ返す値から取り除かれる。approvalChange はオプション無しのプロバイダーでも常に提供される。
  it('uses the WebShell approval contract and preserves the exact request id and idempotency key', async () => {
    const selection = {
      approvalMode: 'default',
      approvalRevision: 0,
      availableApprovalModes: ['default', 'auto-edit', 'yolo'],
      supported: true,
      liveSupported: true,
    };
    const receipt = {
      sessionId: 's',
      approvalMode: 'yolo',
      approvalRevision: 1,
      replayed: true,
    };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ ...selection, privateRoute: 'private' }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ ...receipt, privateRoute: 'private' }),
      );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant:actor',
      fetch: fetchImpl,
    });
    expect(
      await provider.approvalChange!.queryOptions('s', { clientId: 'client' }),
    ).toEqual(selection);
    expect(
      await provider.approvalChange!.submit(
        's',
        { approvalMode: 'yolo', expectedRevision: 0 },
        {
          clientId: 'client',
          idempotencyKey: 'original-key',
          requestId: 'original-request',
        },
      ),
    ).toEqual(receipt);
    expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([
      'https://product.example/api/agent/web-shell/v1/session-approval/query',
      'https://product.example/api/agent/web-shell/v1/session-approval/change',
    ]);
    expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toEqual({
      sessionId: 's',
      approvalMode: 'yolo',
      expectedRevision: 0,
      idempotencyKey: 'original-key',
      requestId: 'original-request',
    });
    expect(
      createJavaManagedAgentProvider({ baseUrl: 'https://product.example' })
        .approvalChange,
    ).toBeDefined();
  });

  // 【補足】保存済みエージェントのセッション要約から、現在有効な承認モード（approvalMode）・作成時の初期モード
  // （initialApprovalMode）・承認リビジョンがそのまま UI 用要約へ写され、能力フラグ（approvalModeChange / actions）も
  // 反映されることを検証する。status は大文字 'ACTIVE' でも受け付けている。
  it('preserves stored-agent effective and initial approval policy from Session summaries', async () => {
    const agentId = `agent_${'a'.repeat(32)}`;
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        sessionId: 's',
        agentId,
        status: 'ACTIVE',
        approvalMode: 'auto-edit',
        initialApprovalMode: 'yolo',
        approvalRevision: 2,
        workspace: { workspaceId: 'workspace', cwdRelative: '.' },
        capabilities: {
          workspaceTurns: true,
          approvalModeChange: true,
          actions: true,
        },
        createdAt: 1,
        updatedAt: 1,
        lastSequence: 0,
      }),
    );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant:actor',
      fetch: fetchImpl,
    });
    expect(
      await provider.getSession('s', { clientId: 'client' }),
    ).toMatchObject({
      agentId,
      approvalMode: 'auto-edit',
      initialApprovalMode: 'yolo',
      approvalRevision: 2,
      capabilities: { canSend: true, approvalModeChange: true, actions: true },
    });
  });

  // 【補足】承認モード選択肢の応答が不正（モードが文字列でない・負のリビジョン・現在モードが選択肢に無い・
  // 未知のモードを含む）なら 'Invalid Session approval options' で拒否することを検証する。%j は値を JSON で表示する書式。
  it.each([
    {
      approvalMode: ['yolo'],
      approvalRevision: 0,
      availableApprovalModes: ['yolo'],
      supported: true,
    },
    {
      approvalMode: 'yolo',
      approvalRevision: -1,
      availableApprovalModes: ['yolo'],
      supported: true,
    },
    {
      approvalMode: 'yolo',
      approvalRevision: 0,
      availableApprovalModes: ['default'],
      supported: true,
    },
    {
      approvalMode: 'yolo',
      approvalRevision: 0,
      availableApprovalModes: ['yolo', 'unknown'],
      supported: true,
    },
  ])('refuses invalid approval options (%j)', async (selection) => {
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant:actor',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(selection)),
    });
    await expect(
      provider.approvalChange!.queryOptions('s', { clientId: 'client' }),
    ).rejects.toThrow('Invalid Session approval options');
  });

  // 【補足】auto モードとセッション単位の権限ルール（allow / ask / deny のパターン一覧）が、
  // 既存の承認 API の照会・変更でそのまま往復（round-trip）できることを検証する。
  it('round-trips Auto and Session rules through the existing approval contract', async () => {
    const permissionRules = {
      allow: ['Read'],
      ask: ['Bash(git push*)'],
      deny: ['Bash(rm *)'],
    };
    const selection = {
      approvalMode: 'auto',
      approvalRevision: 2,
      availableApprovalModes: ['auto', 'default'],
      supported: true,
      permissionRulesSupported: true,
      permissionRules,
    };
    const receipt = {
      sessionId: 's',
      approvalMode: 'auto',
      approvalRevision: 3,
      replayed: false,
      permissionRules,
    };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(selection))
      .mockResolvedValueOnce(jsonResponse(receipt));
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant:actor',
      fetch: fetchImpl,
    });
    expect(
      await provider.approvalChange!.queryOptions('s', { clientId: 'c' }),
    ).toEqual(selection);
    expect(
      await provider.approvalChange!.submit(
        's',
        { approvalMode: 'auto', expectedRevision: 2, permissionRules },
        { clientId: 'c', requestId: 'request', idempotencyKey: 'key' },
      ),
    ).toEqual(receipt);
    expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toMatchObject({
      permissionRules,
    });
  });

  // 【補足】モデル変更の選択肢はサーバーが返したモデル一覧だけを使い、route / provider / credentials といった
  // 内部情報は UI へ返す値から除去すること、変更送信では凍結された（再送でも変わらない）冪等キーと
  // 期待リビジョンをそのまま送ることを検証する。modelChange もオプション無しで常に提供される。
  it('uses only server model choices and preserves the frozen change key and revision', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          models: [
            { modelId: 'published', label: 'Published', route: 'private' },
          ],
          modelSelection: { revision: 0, provider: 'private' },
          supported: true,
          credentials: 'private',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          sessionId: 's',
          modelSelection: {
            modelId: 'published',
            revision: 1,
            route: 'private',
          },
          replayed: true,
        }),
      );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant:actor',
      fetch: fetchImpl,
    });
    expect(
      await provider.modelChange!.queryOptions('s', { clientId: 'client' }),
    ).toEqual({
      models: [{ modelId: 'published', label: 'Published' }],
      modelSelection: { revision: 0 },
      supported: true,
    });
    expect(
      await provider.modelChange!.submit(
        's',
        { modelId: 'published', expectedRevision: 0 },
        { clientId: 'client', idempotencyKey: 'original' },
      ),
    ).toEqual({
      sessionId: 's',
      modelSelection: { modelId: 'published', revision: 1 },
      replayed: true,
    });
    expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toMatchObject({
      sessionId: 's',
      modelId: 'published',
      expectedRevision: 0,
      idempotencyKey: 'original',
    });
    expect(
      createJavaManagedAgentProvider({ baseUrl: 'https://product.example' })
        .modelChange,
    ).toBeDefined();
  });

  // 【補足】モデル選択肢の応答が不正（modelId 重複・label が文字列でない・modelId に改行・負のリビジョン・
  // 一覧が空なのにリビジョン 1・supported が真偽値でない）なら 'Invalid Session model options' で拒否することを検証する。
  it.each([
    {
      models: [
        { modelId: 'A', label: 'A' },
        { modelId: 'A', label: 'Duplicate' },
      ],
      modelSelection: { revision: 0 },
      supported: true,
    },
    {
      models: [{ modelId: 'A', label: 5 }],
      modelSelection: { revision: 0 },
      supported: true,
    },
    {
      models: [{ modelId: 'A\nroute', label: 'A' }],
      modelSelection: { revision: 0 },
      supported: true,
    },
    { models: [], modelSelection: { revision: -1 }, supported: true },
    { models: [], modelSelection: { revision: 1 }, supported: true },
    { models: [], modelSelection: { revision: 0 }, supported: 'true' },
  ])('rejects malformed server model options (%j)', async (response) => {
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant:actor',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(response)),
    });
    await expect(
      provider.modelChange!.queryOptions('s', { clientId: 'client' }),
    ).rejects.toThrow('Invalid Session model options');
  });

  // 【補足】モデル変更（B へ、期待リビジョン 1）の応答が、別セッション・別モデル・リビジョンが進んでいない・
  // リビジョンが整数でない、のいずれかなら元の要求を確認できないとして 'Model change identity mismatch' で拒否することを検証する。
  it.each([
    {
      sessionId: 'other',
      modelSelection: { modelId: 'B', revision: 2 },
      replayed: false,
    },
    {
      sessionId: 's',
      modelSelection: { modelId: 'A', revision: 2 },
      replayed: false,
    },
    {
      sessionId: 's',
      modelSelection: { modelId: 'B', revision: 1 },
      replayed: false,
    },
    {
      sessionId: 's',
      modelSelection: { modelId: 'B', revision: 2.5 },
      replayed: false,
    },
  ])(
    'rejects a change response that cannot confirm the original identity (%j)',
    async (response) => {
      const provider = createJavaManagedAgentProvider({
        baseUrl: 'https://product.example',
        productScope: 'tenant:actor',
        fetch: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(response)),
      });
      await expect(
        provider.modelChange!.submit(
          's',
          { modelId: 'B', expectedRevision: 1 },
          { clientId: 'c', idempotencyKey: 'key' },
        ),
      ).rejects.toThrow('Model change identity mismatch');
    },
  );
  // 【補足】セッション要約の modelContext（直近に観測したモデル ID・入力トークン数・コンテキストウィンドウ長）に
  // 任意の値を入れて getSession し、UI 用に射影された modelContext を返すテスト用ヘルパー。
  async function readModelContext(value: unknown) {
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        jsonResponse({
          sessionId: 's',
          agentId: 'agent-a',
          status: 'active',
          createdAt: 1,
          updatedAt: 1,
          lastSequence: 0,
          modelContext: value,
        }),
      ),
    });
    return (await provider.getSession('s', { clientId: 'client' }))
      .modelContext;
  }

  // 【補足】観測済みの 4 項目（modelId / inputTokens / contextWindowSize / observedAt）だけを公開し、
  // 内部情報（rawResource / budget / route）は落とすこと、inputTokens が 0 でも欠落扱いにしないことを検証する。
  it('publishes only observed model-context fields including zero input tokens', async () => {
    expect(
      await readModelContext({
        modelId: 'actual-pinned-model',
        inputTokens: 0,
        contextWindowSize: 1000,
        observedAt: 12,
        rawResource: 'private',
        budget: { totalTokens: 999999 },
        route: 'private',
      }),
    ).toEqual({
      modelId: 'actual-pinned-model',
      inputTokens: 0,
      contextWindowSize: 1000,
      observedAt: 12,
    });
  });

  // 【補足】modelId や observedAt が欠落・不正（数値の modelId、空白だけ、負・小数・安全な整数の範囲外）なら、
  // 観測そのものを無効として modelContext を undefined にすることを検証する。
  it.each([
    undefined,
    null,
    {},
    { modelId: 42, observedAt: 1 },
    { modelId: ' ', observedAt: 1 },
    { modelId: 'model', observedAt: -1 },
    { modelId: 'model', observedAt: 1.5 },
    { modelId: 'model', observedAt: Number.MAX_SAFE_INTEGER + 1 },
  ])('omits invalid model observations (%j)', async (value) => {
    expect(await readModelContext(value)).toBeUndefined();
  });

  // 【補足】inputTokens / contextWindowSize のうち不正な値（負・0 のウィンドウ・小数・範囲外・文字列）は
  // 推測で補わず個別に省略し、有効な項目だけを残すことを検証する（UI に誤った使用率を表示しないため）。
  it.each([
    {
      inputTokens: -1,
      contextWindowSize: 1000,
      expected: { contextWindowSize: 1000 },
    },
    { inputTokens: 10, contextWindowSize: 0, expected: { inputTokens: 10 } },
    {
      inputTokens: 1.5,
      contextWindowSize: Number.MAX_SAFE_INTEGER + 1,
      expected: {},
    },
    { inputTokens: '10', contextWindowSize: '1000', expected: {} },
  ])(
    'does not invent missing or invalid occupancy (%j)',
    async ({ inputTokens, contextWindowSize, expected }) => {
      expect(
        await readModelContext({
          modelId: 'model',
          observedAt: 12,
          inputTokens,
          contextWindowSize,
        }),
      ).toEqual({ modelId: 'model', observedAt: 12, ...expected });
    },
  );

  // 【補足】バックグラウンドタスク一覧は productScope が無くても読め、キャンセル機能も常に公開されること、
  // 一覧取得が tasks/query へ cursor / limit / 中断シグナル付きで送られることを検証する。
  it('reads tasks without identity scope and exposes cancellation regardless of product scope', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ data: [], hasMore: false }));
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });
    expect(provider.tasks).toBeDefined();
    expect(provider.tasks!.cancel).toBeDefined();
    const abort = new AbortController();
    await provider.tasks!.list('s1', {
      clientId: 'client',
      cursor: 'opaque',
      limit: 50,
      signal: abort.signal,
    });
    expect(String(fetchImpl.mock.calls[0][0])).toContain('/tasks/query');
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({
      sessionId: 's1',
      cursor: 'opaque',
      limit: 50,
    });
    expect(fetchImpl.mock.calls[0][1]?.signal).toBe(abort.signal);
  });

  // 【補足】タスクのキャンセル送信が呼び出し側の冪等キーを保ち、キャンセル操作の照会で応答の taskId や
  // 操作種別（task_cancel 以外）が違えば 'identity mismatch' で拒否することを検証する。
  it('preserves the task cancel key and validates operation identity and type', async () => {
    const operation = {
      operationId: 'op1',
      sessionId: 's1',
      taskId: 'task1',
      type: 'task_cancel',
      status: 'pending',
      replayed: false,
    };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => jsonResponse(operation));
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant:actor',
      fetch: fetchImpl,
    });
    expect(
      await provider.tasks!.cancel!.submit('s1', 'task1', {
        clientId: 'client',
        idempotencyKey: 'original',
      }),
    ).toEqual(operation);
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual(
      expect.objectContaining({
        sessionId: 's1',
        taskId: 'task1',
        idempotencyKey: 'original',
      }),
    );
    expect(
      await provider.tasks!.cancel!.query('s1', 'task1', 'op1', {
        clientId: 'client',
      }),
    ).toEqual(operation);
    fetchImpl.mockImplementation(async () =>
      jsonResponse({ ...operation, taskId: 'different' }),
    );
    await expect(
      provider.tasks!.cancel!.query('s1', 'task1', 'op1', {
        clientId: 'client',
      }),
    ).rejects.toThrow('identity mismatch');
    fetchImpl.mockImplementation(async () =>
      jsonResponse({ ...operation, type: 'cancel' }),
    );
    await expect(
      provider.tasks!.cancel!.query('s1', 'task1', 'op1', {
        clientId: 'client',
      }),
    ).rejects.toThrow('identity mismatch');
  });
  // 【補足】ワークスペースに紐付いた空のセッション（まだターンが無い、lastSequence 0）は phase 'created' のまま、
  // サーバーが workspaceTurns 能力を広告していないので送信もキャンセルもできない状態になることを検証する。
  it('keeps an empty bound session idle and disables execution', async () => {
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant-a:actor-a',
      enableWorkspaceBinding: true,
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        jsonResponse({
          sessionId: 'empty-1',
          agentId: 'agent-model-a',
          status: 'ACTIVE',
          createdAt: 1,
          updatedAt: 1,
          lastSequence: 0,
          workspace: { workspaceId: 'ws-a', cwdRelative: 'services/api' },
        }),
      ),
    });
    expect(
      await provider.getSession('empty-1', { clientId: 'client' }),
    ).toEqual(
      expect.objectContaining({
        phase: 'created',
        agentId: 'agent-model-a',
        workspace: { workspaceId: 'ws-a', cwdRelative: 'services/api' },
        capabilities: { canSend: false, canCancel: false },
      }),
    );
  });

  // 【補足】ワークスペースに紐付いていない空セッションでは、ワークスペース紐付け機能の有効/無効
  // （enableWorkspaceBinding）にかかわらず、最初のメッセージを送信できる（canSend true）ことを検証する。
  // 直前のテスト（紐付き空セッションは送信不可）との対比になっている。
  it.each([false, true])(
    'allows the first message in an unbound empty session (opt-in: %s)',
    async (enableWorkspaceBinding) => {
      const provider = createJavaManagedAgentProvider({
        baseUrl: 'https://product.example',
        productScope: 'tenant-a:actor-a',
        enableWorkspaceBinding,
        fetch: vi.fn<typeof fetch>().mockResolvedValue(
          jsonResponse({
            sessionId: 'empty-1',
            status: 'ACTIVE',
            createdAt: 1,
            updatedAt: 1,
            lastSequence: 0,
          }),
        ),
      });
      expect(
        await provider.getSession('empty-1', { clientId: 'client' }),
      ).toEqual(
        expect.objectContaining({
          phase: 'created',
          capabilities: { canSend: true, canCancel: false },
        }),
      );
    },
  );

  // 【補足】ワークスペース新規作成ボタンの可否（canCreateWorkspace）は、サーバーの capabilities.workspaceCreation が
  // true の場合だけ有効になること、作成要求は workspaces/create へ保存済みの冪等キー（saved-key）と中断シグナル付きで
  // 送られる（再送しても同じコマンドになるよう凍結されている）ことを検証する。
  it.each([true, false, undefined])(
    'uses only the server Workspace creation capability (%s) and freezes the create command',
    async (workspaceCreation) => {
      const workspace = {
        workspaceId: 'created-a',
        displayName: 'A',
        state: 'active',
        canCreateSession: true,
      };
      const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (url) =>
        jsonResponse(
          String(url).endsWith('/workspaces/query')
            ? {
                data: [],
                defaultWorkspace: null,
                hasMore: false,
                capabilities: {
                  workspaceBinding: true,
                  workspaceContext: false,
                  workspaceCreation,
                },
              }
            : workspace,
        ),
      );
      const provider = createJavaManagedAgentProvider({
        baseUrl: 'https://product.example',
        productScope: 'tenant-a:actor-a',
        enableWorkspaceBinding: true,
        fetch: fetchImpl,
      });
      expect(
        (await provider.workspaceBinding!.list({ clientId: 'client' }))
          .canCreateWorkspace,
      ).toBe(workspaceCreation === true);
      const abort = new AbortController();
      expect(
        await provider.workspaceBinding!.createWorkspace!(
          { displayName: 'A' },
          {
            clientId: 'client',
            idempotencyKey: 'saved-key',
            signal: abort.signal,
          },
        ),
      ).toEqual(workspace);
      expect(String(fetchImpl.mock.calls[1][0])).toContain(
        '/workspaces/create',
      );
      expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toEqual({
        displayName: 'A',
        idempotencyKey: 'saved-key',
      });
      expect(fetchImpl.mock.calls[1][1]?.signal).toBe(abort.signal);
    },
  );

  // 【補足】ワークスペース一覧の capabilities.workspaceArtifactLibrary が artifactLibrary フラグに写されること、
  // および成果物ライブラリの一覧取得が workspaces/artifacts/query へ cursor / limit / 中断シグナル付きで送られることを検証する。
  it('wires the workspace artifact reader and maps the page capability flag', async () => {
    const page = { data: [], nextCursor: null, hasMore: false };
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (url) =>
      jsonResponse(
        String(url).endsWith('/workspaces/query')
          ? {
              data: [],
              defaultWorkspace: null,
              hasMore: false,
              capabilities: {
                workspaceBinding: true,
                workspaceContext: false,
                workspaceArtifactLibrary: true,
              },
            }
          : page,
      ),
    );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant-a:actor-a',
      enableWorkspaceBinding: true,
      fetch: fetchImpl,
    });
    expect(
      (await provider.workspaceBinding!.list({ clientId: 'client' }))
        .artifactLibrary,
    ).toBe(true);
    const abort = new AbortController();
    expect(
      await provider.workspaceArtifacts!.listArtifacts('ws-a', {
        clientId: 'client',
        cursor: 'next',
        limit: 50,
        signal: abort.signal,
      }),
    ).toEqual(page);
    expect(String(fetchImpl.mock.calls[1][0])).toContain(
      '/workspaces/artifacts/query',
    );
    expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toEqual({
      workspaceId: 'ws-a',
      cursor: 'next',
      limit: 50,
    });
    expect(fetchImpl.mock.calls[1][1]?.signal).toBe(abort.signal);
  });

  // 【補足】サーバーが workspaceArtifactLibrary を返さない（古いサーバー等）場合は false 扱いになることを検証する。
  it('defaults the artifact library flag to false when the page omits it', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        data: [],
        defaultWorkspace: null,
        hasMore: false,
        capabilities: { workspaceBinding: true, workspaceContext: false },
      }),
    );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant-a:actor-a',
      enableWorkspaceBinding: true,
      fetch: fetchImpl,
    });
    expect(
      (await provider.workspaceBinding!.list({ clientId: 'client' }))
        .artifactLibrary,
    ).toBe(false);
  });

  // 【補足】ワークスペースに紐付いた空セッションの作成（createEmpty）は、応答に turnId が無くても成功し、
  // 要求本文が input: []・managed_ で始まる requestId・冪等キー・workspace 指定を含むことを検証する。
  // 一覧の既定値（作成不可・承認モード選択不可・nextCursor は null → undefined）や、storageKey に agentId が
  // 含まれること、productScope 無しで紐付け機能を有効にすると構築時に例外になることも確認する。
  it('creates a bound empty session without requiring turnId', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input) =>
      jsonResponse(
        String(input).includes('/workspaces/query')
          ? {
              data: [
                {
                  workspaceId: 'ws-a',
                  displayName: 'A',
                  state: 'active',
                  canCreateSession: true,
                },
              ],
              defaultWorkspace: null,
              hasMore: false,
              nextCursor: null,
              capabilities: {
                workspaceBinding: true,
                workspaceContext: false,
              },
            }
          : { sessionId: 'empty-1', status: 'accepted', replayed: false },
      ),
    );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant-a:actor-a',
      agentId: 'agent-a',
      enableWorkspaceBinding: true,
      fetch: fetchImpl,
    });
    const listed = await provider.workspaceBinding!.list({
      clientId: 'client',
    });
    expect(listed.supported).toBe(true);
    expect(listed.canCreateWorkspace).toBe(false);
    expect(listed.supportsApprovalModeSelection).toBe(false);
    expect(listed.nextCursor).toBeUndefined();
    expect(
      await provider.workspaceBinding!.createEmpty(
        {
          agentId: 'agent-a',
          workspaceId: 'ws-a',
          cwdRelative: './docs',
        },
        { clientId: 'client', idempotencyKey: 'key-a' },
      ),
    ).toEqual({ sessionId: 'empty-1' });
    expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toEqual(
      expect.objectContaining({
        requestId: expect.stringMatching(/^managed_/),
        agentId: 'agent-a',
        input: [],
        idempotencyKey: 'key-a',
        workspace: { workspaceId: 'ws-a', cwdRelative: './docs' },
      }),
    );
    expect(provider.storageKey).toContain('agent-a');
    expect(() =>
      createJavaManagedAgentProvider({
        baseUrl: 'https://product.example',
        enableWorkspaceBinding: true,
      }),
    ).toThrow('productScope');
  });

  // 【補足】空セッション作成（createEmpty）と初回入力付き作成（createSession）の両方で、明示指定された
  // メモリストア・モデル・承認モード・worktree（Git の作業ツリー）・拡張 pin・凍結済み冪等キーが
  // そのまま要求本文に入ることを検証する。
  it('preserves explicit memory, model, worktree and extension pins on both creation paths', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async () =>
        jsonResponse({ sessionId: 's', turnId: 't' }),
      );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant:actor',
      enableWorkspaceBinding: true,
      fetch: fetchImpl,
    });
    const request = {
      agentId: 'qwen-code',
      modelId: 'model-b',
      memoryStoreId: 'memstore_personal',
      workspaceId: 'ws',
      cwdRelative: '.',
      approvalMode: 'yolo' as const,
      worktree: { baseRef: 'main' },
      extensionPins: [
        {
          extensionId: 'ext_00000000-0000-0000-0000-000000000001',
          packageRevision: 1,
          packageDigest: 'a'.repeat(64),
        },
      ],
    };
    const command = { clientId: 'client', idempotencyKey: 'frozen-key' };
    await provider.workspaceBinding!.createEmpty(request, command);
    await provider.workspaceBinding!.createSession!(
      { ...request, text: 'First' },
      command,
    );
    for (const [, init] of fetchImpl.mock.calls) {
      expect(JSON.parse(String(init?.body))).toEqual(
        expect.objectContaining({
          agentId: 'qwen-code',
          modelId: 'model-b',
          memoryStoreId: 'memstore_personal',
          approvalMode: 'yolo',
          worktree: request.worktree,
          extensionPins: request.extensionPins,
          idempotencyKey: 'frozen-key',
        }),
      );
    }
  });

  // 【補足】ワークスペース一覧の approvalModeSelection 能力の検出、エージェントごとのセッション作成オプション
  // （session-options/query）の取得、そして両作成経路で明示した承認モードを送ることを検証する。
  // 承認モードを指定しなかった場合は approvalMode キー自体を送らない（サーバー既定に任せる）ことも確認する。
  it('discovers policy selection, reads options and sends explicit policies for both bound creation paths', async () => {
    const options = {
      approvalMode: 'default',
      availableApprovalModes: ['default', 'auto-edit'],
    };
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (url) =>
      jsonResponse(
        String(url).endsWith('/workspaces/query')
          ? {
              data: [],
              defaultWorkspace: null,
              hasMore: false,
              capabilities: {
                workspaceBinding: true,
                workspaceContext: false,
                approvalModeSelection: true,
              },
            }
          : String(url).endsWith('/session-options/query')
            ? options
            : { sessionId: 's', turnId: 't' },
      ),
    );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant:actor',
      enableWorkspaceBinding: true,
      fetch: fetchImpl,
    });
    expect(
      (await provider.workspaceBinding!.list({ clientId: 'client' }))
        .supportsApprovalModeSelection,
    ).toBe(true);
    expect(
      await provider.workspaceBinding!.getSessionOptions!('agent-b', {
        clientId: 'client',
      }),
    ).toEqual(options);
    expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toEqual({
      agentId: 'agent-b',
    });
    const command = { clientId: 'client', idempotencyKey: 'saved-key' };
    const request = {
      agentId: 'agent-b',
      workspaceId: 'ws',
      cwdRelative: '.',
      approvalMode: 'auto-edit' as const,
    };
    await provider.workspaceBinding!.createEmpty(request, command);
    await provider.workspaceBinding!.createSession!(
      { ...request, text: 'Write' },
      command,
    );
    for (const index of [2, 3])
      expect(
        JSON.parse(String(fetchImpl.mock.calls[index][1]?.body)).approvalMode,
      ).toBe('auto-edit');
    await provider.workspaceBinding!.createEmpty(
      { agentId: 'agent-b', workspaceId: 'ws', cwdRelative: '.' },
      command,
    );
    expect(
      JSON.parse(String(fetchImpl.mock.calls[4][1]?.body)),
    ).not.toHaveProperty('approvalMode');
  });

  // 【補足】セッション要約から読み戻した承認モードのうち、UI が扱える 4 種（default / auto-edit / auto / yolo）だけを
  // 公開し、それ以外（plan・未指定・オブジェクト）はプロパティごと省略することを検証する。
  it.each([
    'default',
    'auto-edit',
    'yolo',
    'auto',
    'plan',
    undefined,
    { name: 'default' },
  ])(
    'only publishes supported read-back policy metadata (%j)',
    async (approvalMode) => {
      const provider = createJavaManagedAgentProvider({
        baseUrl: 'https://product.example',
        productScope: 'tenant:actor',
        fetch: vi.fn<typeof fetch>().mockResolvedValue(
          jsonResponse({
            sessionId: 's',
            agentId: 'qwen-code',
            approvalMode,
            status: 'ACTIVE',
            createdAt: 1,
            updatedAt: 1,
            lastSequence: 0,
          }),
        ),
      });
      const summary = await provider.getSession('s', { clientId: 'client' });
      if (
        ['default', 'auto-edit', 'auto', 'yolo'].includes(String(approvalMode))
      )
        expect(summary.approvalMode).toBe(approvalMode);
      else expect(summary).not.toHaveProperty('approvalMode');
    },
  );

  // 【補足】紐付きセッションと最初のターンを 1 回のリクエストで作成し、入力テキストが input_text ブロックに、
  // clientId が metadata に入ること、fetch は 1 回だけであることを検証する。
  it('creates a bound Session and initial Turn in one request with the chosen preset', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ sessionId: 's', turnId: 't' }));
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant:actor',
      enableWorkspaceBinding: true,
      fetch: fetchImpl,
    });
    const command = { clientId: 'client', idempotencyKey: 'frozen-key' };
    await expect(
      provider.workspaceBinding!.createSession!(
        {
          agentId: 'agent-b',
          workspaceId: 'ws-b',
          cwdRelative: 'src',
          text: 'Read README',
        },
        command,
      ),
    ).resolves.toEqual({ sessionId: 's' });
    const request = JSON.parse(fetchImpl.mock.calls[0][1]!.body as string);
    expect(request).toEqual(
      expect.objectContaining({
        agentId: 'agent-b',
        input: [{ type: 'input_text', text: 'Read README' }],
        workspace: { workspaceId: 'ws-b', cwdRelative: 'src' },
        metadata: { clientId: 'client' },
        idempotencyKey: 'frozen-key',
      }),
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  // 【補足】初回入力付き作成の応答に turnId が無い場合、入力が受理（admission）されたか確認できないため
  // 'admission identity' 例外にすることを検証する。
  it('rejects initial-input admission without a Turn identity', async () => {
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant:actor',
      enableWorkspaceBinding: true,
      fetch: vi
        .fn<typeof fetch>()
        .mockResolvedValue(jsonResponse({ sessionId: 's' })),
    });
    await expect(
      provider.workspaceBinding!.createSession!(
        { agentId: 'a', workspaceId: 'w', cwdRelative: '.', text: 'Read' },
        { clientId: 'c', idempotencyKey: 'k' },
      ),
    ).rejects.toThrow('admission identity');
  });

  // 【補足】ホストアプリが text 付きの広いオブジェクトを createEmpty に使い回しても、input は空配列のまま
  // （意図しないターンを開始しない）であることを検証する。
  it('keeps createEmpty empty when a host reuses a wider request object', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ sessionId: 'empty' }));
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant:actor',
      enableWorkspaceBinding: true,
      fetch: fetchImpl,
    });
    const request = {
      agentId: 'a',
      workspaceId: 'w',
      cwdRelative: '.',
      text: 'Extra host field',
    };
    await expect(
      provider.workspaceBinding!.createEmpty(request, {
        clientId: 'c',
        idempotencyKey: 'k',
      }),
    ).resolves.toEqual({ sessionId: 'empty' });
    expect(
      JSON.parse(fetchImpl.mock.calls[0][1]!.body as string).input,
    ).toEqual([]);
  });
  // 【補足】Java のセッション状態（ACTIVE）・実行環境（environment.state: starting）・進行中ターン（IN_PROGRESS）が、
  // UI 用要約の activeTurnId / phase 'agent_running' / runtimeState / runtimeReady false / 送信不可・キャンセル可 に
  // 写されることを検証する。baseUrl のクエリ（token）が storageKey に混入しないこと（秘密情報の保存防止）、
  // 取得先が sessions/get であることも確認する。
  it('maps Java session, environment, and active turn state', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        sessionId: 'session-1',
        title: 'Managed task',
        status: 'ACTIVE',
        createdAt: 10,
        updatedAt: 20,
        activeTurn: {
          turnId: 'turn-1',
          sessionId: 'session-1',
          status: 'IN_PROGRESS',
          submittedAt: 11,
        },
        environment: {
          environmentId: 'python',
          state: 'starting',
        },
        lastSequence: 3,
      }),
    );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example?token=not-stored',
      fetch: fetchImpl,
    });

    const summary = await provider.getSession('session-1', {
      clientId: 'client-1',
    });

    expect(summary).toEqual(
      expect.objectContaining({
        sessionId: 'session-1',
        activeTurnId: 'turn-1',
        phase: 'agent_running',
        runtimeState: 'starting',
        runtimeReady: false,
        capabilities: { canSend: false, canCancel: true },
      }),
    );
    expect(provider.storageKey).not.toContain('token');
    expect(String(fetchImpl.mock.calls[0][0])).toBe(
      'https://product.example/api/agent/web-shell/v1/sessions/get',
    );
  });

  // 【補足】[セッション状態, ターン状態, 期待 phase, canSend, canCancel] の組み合わせ表で、
  // 状態から UI の操作可否への対応付けを検証する。`as const` でタプルの各要素をリテラル型に固定している。
  it.each([
    ['active', 'running', 'agent_running', false, true],
    ['active', 'cancelling', 'cancelling', false, false],
    ['archived', 'completed', 'completed', false, false],
    ['deleting', 'failed', 'failed', false, false],
    // A terminal turn on an ACTIVE session enables the composer again; the
    // only canSend: true row, the state a hardcoded false would delete.
    // ACTIVE なセッション上でターンが終了状態になると入力欄が再び使えるようになる。canSend: true になる唯一の行で、
    // canSend を false に固定するような実装ミスがあればこの状態が失われる（それを検出するための行）。
    ['active', 'completed', 'completed', true, false],
  ] as const)(
    'maps %s/%s to usable controls',
    async (status, turnStatus, phase, canSend, canCancel) => {
      const provider = createJavaManagedAgentProvider({
        baseUrl: 'https://product.example',
        fetch: vi.fn<typeof fetch>().mockResolvedValue(
          jsonResponse({
            sessionId: 'session-1',
            status,
            createdAt: 1,
            updatedAt: 2,
            activeTurn: {
              turnId: 'turn-1',
              status: turnStatus,
              submittedAt: 1,
            },
          }),
        ),
      });
      expect(
        await provider.getSession('session-1', { clientId: 'client-1' }),
      ).toEqual(
        expect.objectContaining({
          phase,
          capabilities: { canSend, canCancel },
        }),
      );
    },
  );

  // 【補足】セッション一覧（sessions/query）に cursor / limit を送り、応答の nextCursor をそのまま返すこと、
  // 一覧の各項目も UI 用要約（能力フラグ付き）に変換されることを検証する。
  it('maps the session list page, sends cursor and limit, and passes through nextCursor', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        data: [
          {
            sessionId: 'list-1',
            status: 'ACTIVE',
            createdAt: 1,
            updatedAt: 2,
            lastSequence: 3,
          },
        ],
        hasMore: true,
        nextCursor: 'cursor-2',
      }),
    );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });

    const page = await provider.listSessions({
      clientId: 'client-1',
      cursor: 'cursor-1',
      limit: 25,
    });

    expect(page.nextCursor).toBe('cursor-2');
    expect(page.sessions).toHaveLength(1);
    expect(page.sessions[0]).toEqual(
      expect.objectContaining({
        sessionId: 'list-1',
        capabilities: expect.objectContaining({ canSend: true }),
      }),
    );
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe(
      'https://product.example/api/agent/web-shell/v1/sessions/query',
    );
    expect(JSON.parse(String(init?.body))).toEqual(
      expect.objectContaining({ cursor: 'cursor-1', limit: 25 }),
    );
  });

  // 【補足】トランスクリプト（会話履歴）取得で、呼び出し側の before カーソルを加工せず cursor として送ること、
  // 応答の olderCursor をそのまま返し、lastEventId には lastSequence（7）ではなく coveredSequence（5: メッセージとして
  // 反映済みの通番）を使うこと、履歴形式が 'items' になることを検証する。
  it('sends the paging cursor verbatim on transcript queries', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        events: [],
        items: [],
        lastSequence: 7,
        coveredSequence: 5,
        hasMore: true,
        olderCursor: 'older-1',
      }),
    );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });

    const transcript = await provider.getTranscript('session-1', {
      clientId: 'client-1',
      before: 'before-1',
      limit: 25,
    });

    expect(transcript.olderCursor).toBe('older-1');
    expect(transcript.lastEventId).toBe(5);
    expect(transcript.history).toBe('items');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe(
      'https://product.example/api/agent/web-shell/v1/transcript/query',
    );
    expect(JSON.parse(String(init?.body))).toEqual(
      expect.objectContaining({
        sessionId: 'session-1',
        cursor: 'before-1',
        limit: 25,
      }),
    );
  });

  // 【補足】coveredSequence が欠落・null・負・小数の場合、最新位置（head）から再開したことにして
  // 抜けを見逃すのではなく、'Invalid message transcript coverage.' で拒否することを検証する。
  // 先頭の `_label` はテスト名の表示専用で、本体では使わない。
  it.each([
    ['missing', undefined],
    ['null', null],
    ['negative', -1],
    ['fractional', 1.5],
  ])(
    'rejects %s message coverage instead of resuming at the head',
    async (_label, coverage) => {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
        jsonResponse({
          events: [],
          items: [],
          lastSequence: 400,
          coveredSequence: coverage,
          hasMore: false,
        }),
      );
      const provider = createJavaManagedAgentProvider({
        baseUrl: 'https://product.example',
        fetch: fetchImpl,
      });
      await expect(
        provider.getTranscript('session-1', {
          clientId: 'client-1',
          limit: 100,
        }),
      ).rejects.toThrow('Invalid message transcript coverage.');
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】個人メモリ（memoryStoreId）は明示的に選択された場合だけ作成要求に含め、
  // 未選択なら memoryStoreId キー自体を送らないことを検証する。
  it('forwards personal memory only when explicitly selected', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async () =>
        jsonResponse({ sessionId: 's', turnId: 't' }),
      );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });
    await provider.createSession(
      { text: 'hello', memoryStoreId: 'memstore_personal' },
      { clientId: 'client', idempotencyKey: 'with-memory' },
    );
    await provider.createSession(
      { text: 'hello' },
      { clientId: 'client', idempotencyKey: 'without-memory' },
    );
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body))).toMatchObject(
      {
        memoryStoreId: 'memstore_personal',
      },
    );
    expect(
      JSON.parse(String(fetchImpl.mock.calls[1]![1]?.body)),
    ).not.toHaveProperty('memoryStoreId');
  });

  // 【補足】セッション作成（sessions/create）・プロンプト送信（turns/submit）・キャンセル（turns/cancel）が
  // それぞれ 1 回ずつ Java サーバーへ送られ、submit / cancel の結果に永続化された操作 ID（operationId）が含まれることを検証する。
  // 作成本文は managed_ 始まりの requestId・冪等キー・既定エージェント 'qwen-code'・input_text を含み、
  // environmentId や admissionProfile といった余計なフィールドを送らないことも確認する。
  it('sends idempotent create, submit, and cancel commands only to Java', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async (input) => {
        const url = String(input);
        return jsonResponse({
          sessionId: 'session-1',
          turnId: url.includes('/sessions/create') ? 'turn-1' : 'turn-2',
          status: 'accepted',
          replayed: false,
          ...(!url.includes('/sessions/create')
            ? {
                operationId: 'op-1',
                admissionStage: 'java_durable',
                deliveryState: 'pending',
              }
            : {}),
        });
      });
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });
    const options = { clientId: 'client-1', idempotencyKey: 'key-1' };

    await provider.createSession({ text: 'hello' }, options);
    await expect(
      provider.submitPrompt('session-1', { text: 'next' }, options),
    ).resolves.toEqual({
      sessionId: 'session-1',
      turnId: 'turn-2',
      operationId: 'op-1',
    });
    await expect(
      provider.cancel('session-1', 'turn-2', options),
    ).resolves.toEqual({
      sessionId: 'session-1',
      turnId: 'turn-2',
      operationId: 'op-1',
    });

    expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([
      'https://product.example/api/agent/web-shell/v1/sessions/create',
      'https://product.example/api/agent/web-shell/v1/turns/submit',
      'https://product.example/api/agent/web-shell/v1/turns/cancel',
    ]);
    const createBody = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body));
    expect(createBody).toEqual(
      expect.objectContaining({
        requestId: expect.stringMatching(/^managed_/),
        idempotencyKey: 'key-1',
        agentId: 'qwen-code',
        input: [{ type: 'input_text', text: 'hello' }],
      }),
    );
    expect(createBody).not.toHaveProperty('environmentId');
    for (const [, init] of fetchImpl.mock.calls)
      expect(JSON.parse(String(init?.body))).not.toHaveProperty(
        'admissionProfile',
      );
  });

  // 【補足】submit / cancel の応答に永続化された操作（operationId 等）が無い場合、受理を確認できないため
  // identity を含むエラーで拒否することを検証する。
  it.each(['submit', 'cancel'] as const)(
    'rejects a %s response without its durable operation',
    async (command) => {
      const provider = createJavaManagedAgentProvider({
        baseUrl: 'https://product.example',
        fetch: vi.fn<typeof fetch>().mockResolvedValue(
          jsonResponse({
            sessionId: 'session-1',
            turnId: 'turn-1',
            status: 'accepted',
            replayed: false,
          }),
        ),
      });
      const options = { clientId: 'client-1', idempotencyKey: 'original-key' };
      const result =
        command === 'submit'
          ? provider.submitPrompt('session-1', { text: 'Continue' }, options)
          : provider.cancel('session-1', 'turn-1', options);
      await expect(result).rejects.toThrow(/identity/);
    },
  );

  // 【補足】入力テキストから自動生成するセッションタイトルで、制御文字が取り除かれることを検証する。
  it('strips control characters from the derived create title', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () =>
      jsonResponse({
        sessionId: 'session-1',
        turnId: 'turn-1',
        status: 'accepted',
        replayed: false,
      }),
    );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });

    // Pasted terminal output carries ANSI escapes, NUL, BEL or DEL; the
    // server refuses C0 control characters in a title with 400
    // invalid_title, so the derivation strips them before posting.
    //
    // 日本語
    // 貼り付けられたターミナル出力には ANSI エスケープ・NUL・BEL・DEL が含まれる。サーバーはタイトル中の
    // C0 制御文字を 400 invalid_title で拒否するため、タイトル導出時に送信前に取り除く。
    // 【補足】実装（titleFor）は制御文字を空白に置き換えてから trim・空白圧縮するため、ESC（\u001b）と BEL（\u0007）だけが消え、後続の '[31m' などは文字として残る。
    await provider.createSession(
      { text: '\u001b[31mERROR\u001b[0m the build failed\u0007' },
      { clientId: 'client-1', idempotencyKey: 'key-1' },
    );

    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe(
      'https://product.example/api/agent/web-shell/v1/sessions/create',
    );
    expect(JSON.parse(String(init?.body)).title).toBe(
      '[31mERROR [0m the build failed',
    );
  });

  // 【補足】ワークスペース紐付きの作成でも、作成時に指定したスキル定義と、プロンプトから導出したタイトル
  // （制御文字除去済み）が送られること、さらにタイトルの長さ上限での切り詰めがサロゲートペアを分断しないことを検証する。
  it('preserves creation Skills and the prompt-derived title for a Workspace-bound create', async () => {
    const skills = [
      {
        name: 'review',
        description: 'Review the current change.',
        body: 'Check the current change for regressions.',
        userInvocable: true,
        disableModelInvocation: false,
      },
    ];
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () =>
      jsonResponse({
        sessionId: 'session-1',
        turnId: 'turn-1',
        status: 'accepted',
        replayed: false,
      }),
    );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
      productScope: 'tenant:actor',
      enableWorkspaceBinding: true,
    });

    // The bound create omitted the title, so the list and header showed a
    // Session-ID prefix while the standard shell shows a prompt-derived title.
    // 以前は紐付き作成でタイトルを省略していたため、一覧やヘッダーにはセッション ID の先頭が表示されていた。
    // 一方、通常のシェルではプロンプトから導出したタイトルが表示される（この差をなくすための検証）。
    await provider.workspaceBinding!.createSession!(
      {
        agentId: 'qwen-code',
        workspaceId: 'ws-default',
        cwdRelative: 'services/api',
        text: '\u001b[31mERROR\u001b[0m the build failed',
        skills,
      },
      { clientId: 'client-1', idempotencyKey: 'key-1' },
    );

    const body = JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body));
    expect(body.title).toBe('[31mERROR [0m the build failed');
    expect(body.skills).toEqual(skills);
    expect(body.idempotencyKey).toBe('key-1');
    expect(body.workspace).toEqual({
      workspaceId: 'ws-default',
      cwdRelative: 'services/api',
    });

    // The cap must slice by code point: a code-unit cut at 77 splits an astral
    // character, sending a title that ends in a lone high surrogate, which no
    // store column keeps, so the server would persist the tail as '?'.
    //
    // 日本語
    // 上限での切り詰めはコードポイント単位で行う必要がある。コードユニット（UTF-16 の 16 ビット単位）で 77 の位置で切ると
    // アストラル文字（BMP 外の文字。ここでは絵文字）が分断され、孤立した上位サロゲートで終わるタイトルが送られてしまう。
    // そのような値はどの格納カラムも保持できず、サーバーは末尾を '?' として保存してしまう。
    // 【補足】Java の String と同様、JS の文字列も UTF-16 なので、絵文字 1 文字は 2 コードユニットになる。
    await provider.workspaceBinding!.createSession!(
      {
        agentId: 'qwen-code',
        workspaceId: 'ws-default',
        cwdRelative: 'services/api',
        text: `${'a'.repeat(76)}\u{1f600}${'b'.repeat(10)}`,
      },
      { clientId: 'client-1', idempotencyKey: 'key-2' },
    );
    const capped = JSON.parse(String(fetchImpl.mock.calls[1]![1]?.body)).title;
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(capped)).toBe(false);
  });

  // 【補足】ブラウザ保存領域の名前空間 storageKey が productScope（テナント・操作者）ごとに異なることを検証する。
  // 同じブラウザで別ユーザーに切り替えても、前のユーザーの保存データを読まないため。
  it('scopes the storageKey by product identity', () => {
    const a = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant:actor-a',
    });
    const b = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant:actor-b',
    });
    expect(a.storageKey).not.toBe(b.storageKey);
    expect(a.storageKey).toContain('tenant:actor-a');
  });

  // 【補足】イベント購読（SSE）の再開位置 lastEventId が、Java 公開 API の afterSequence としてだけ送られること、
  // turn.completed イベントが UI 用の 'completed' イベント（id は sequence）に変換されることを検証する。
  // `for await ... of` は非同期イテレーター（AsyncIterable）を順に消費する構文で、ストリーム終端でループを抜ける。
  it('uses lastEventId only as the Java public sequence cursor', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(
          'id: 9\nevent: turn.completed\ndata: {"sequence":9,"eventId":"evt_9","sessionId":"session-1","turnId":"turn-1","type":"turn.completed","createdAt":9,"data":{},"terminal":true}\n\n',
          { status: 200 },
        ),
      );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });

    const events = [];
    for await (const event of provider.subscribeEvents('session-1', {
      clientId: 'client-1',
      lastEventId: 8,
    })) {
      events.push(event);
    }

    expect(events).toEqual([
      expect.objectContaining({ id: 9, type: 'completed' }),
    ]);
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({
      sessionId: 'session-1',
      afterSequence: 8,
    });
  });

  // 【補足】SSE 接続が確立したことを onEstablished コールバックで 1 回だけ呼び出し元へ通知することを検証する
  // （UI の再接続中表示の解除などに使う）。
  it('forwards stream establishment to the subscribe caller', async () => {
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          new Response(
            'id: 9\nevent: turn.completed\ndata: {"sequence":9,"eventId":"evt_9","sessionId":"session-1","turnId":"turn-1","type":"turn.completed","createdAt":9,"data":{},"terminal":true}\n\n',
            { status: 200 },
          ),
        ),
    });
    const onEstablished = vi.fn();
    const events = [];
    for await (const event of provider.subscribeEvents('session-1', {
      clientId: 'client-1',
      lastEventId: 8,
      onEstablished,
    })) {
      events.push(event);
    }
    expect(onEstablished).toHaveBeenCalledOnce();
    expect(events).toEqual([
      expect.objectContaining({ id: 9, type: 'completed' }),
    ]);
  });

  // 【補足】SSE のコメント行（': keepalive'。CRLF 区切りも含む）を受けるたびに onAlive を呼ぶこと
  // （接続が生きていることの監視に使う）、keep-alive 自体はイベントとして流さないことを検証する。
  it('forwards stream keep-alives to the subscribe caller', async () => {
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          new Response(
            ': keepalive\r\n\r\nid: 9\nevent: turn.completed\ndata: {"sequence":9,"eventId":"evt_9","sessionId":"session-1","turnId":"turn-1","type":"turn.completed","createdAt":9,"data":{},"terminal":true}\n\n: keepalive\n\n',
            { status: 200 },
          ),
        ),
    });
    const onAlive = vi.fn();
    const events = [];
    for await (const event of provider.subscribeEvents('session-1', {
      clientId: 'client-1',
      lastEventId: 8,
      onAlive,
    })) {
      events.push(event);
    }
    expect(onAlive).toHaveBeenCalledTimes(2);
    expect(events).toEqual([
      expect.objectContaining({ id: 9, type: 'completed' }),
    ]);
  });

  // 【補足】サーバーが resync_required（要求位置の再生ができないので再同期が必要）を送ってきたら、
  // 'stream_gap' イベント（id は要求時の lastEventId、data に replayFloorSequence）を 1 つ流してストリームを終了し、
  // 後続のイベント（id 43）は流さないことを検証する。UI 側はこれを受けてスナップショットを読み直す。
  it('turns a resync frame into a stream gap and stops', async () => {
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          new Response(
            'event:agent.session.resync_required\ndata:{"type":"agent.session.resync_required","sessionId":"session-1","replayFloorSequence":40,"snapshotThroughSequence":42,"action":"reload_snapshot"}\n\nid: 43\nevent: turn.completed\ndata: {"sequence":43,"eventId":"evt_43","sessionId":"session-1","turnId":"turn-1","type":"turn.completed","createdAt":43,"data":{},"terminal":true}\n\n',
            { status: 200 },
          ),
        ),
    });

    const events = [];
    for await (const event of provider.subscribeEvents('session-1', {
      clientId: 'client-1',
      lastEventId: 3,
    })) {
      events.push(event);
    }

    expect(events).toEqual([
      expect.objectContaining({
        id: 3,
        type: 'stream_gap',
        sessionId: 'session-1',
        data: expect.objectContaining({ replayFloorSequence: 40 }),
      }),
    ]);
  });

  // 【補足】Java の正規イベント（turn.accepted / item.output_text.delta）だけから成るトランスクリプトが、
  // UI 用イベント（accepted / assistant_delta、id は sequence）に変換され、olderCursor と
  // lastEventId（coveredSequence）が引き継がれることを検証する。
  it('projects a bounded transcript snapshot from canonical Java events', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        items: [],
        events: [
          {
            sequence: 1,
            eventId: 'evt_1',
            sessionId: 'session-1',
            turnId: 'turn-1',
            type: 'turn.accepted',
            createdAt: 1,
            data: { input: [{ type: 'text', text: 'hello' }] },
            terminal: false,
          },
          {
            sequence: 2,
            eventId: 'evt_2',
            sessionId: 'session-1',
            turnId: 'turn-1',
            type: 'item.output_text.delta',
            createdAt: 2,
            data: { text: 'world' },
            terminal: false,
          },
        ],
        olderCursor: 'older-1',
        hasMore: true,
        lastSequence: 4,
        coveredSequence: 4,
      }),
    );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });

    const transcript = await provider.getTranscript('session-1', {
      clientId: 'client-1',
      limit: 100,
    });

    expect(transcript.events).toEqual([
      expect.objectContaining({ id: 1, type: 'accepted' }),
      expect.objectContaining({ id: 2, type: 'assistant_delta' }),
    ]);
    expect(transcript.olderCursor).toBe('older-1');
    expect(transcript.lastEventId).toBe(4);
  });

  // 【補足】永続化されたアイテム（ユーザー入力メッセージ・アシスタント出力メッセージ）から履歴イベントを組み立て
  // （assembledFromItem: true の印付き。id はアイテムの firstSequence）、制御イベント（turn.completed）と
  // 通番順に合成して履歴を復元（hydrate）することを検証する。hasMore false なので olderCursor は無い。
  it('hydrates history from durable items plus control events', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        items: [
          {
            itemId: 'input-1',
            sessionId: 'session-1',
            turnId: 'turn-1',
            type: 'message',
            role: 'user',
            status: 'completed',
            content: [
              {
                partId: 'input-part-1',
                type: 'input_text',
                text: 'hello',
                firstSequence: 1,
                lastSequence: 1,
              },
            ],
            attributes: {},
            firstSequence: 1,
            lastSequence: 1,
            createdAt: 1,
            updatedAt: 1,
          },
          {
            itemId: 'output-1',
            sessionId: 'session-1',
            turnId: 'turn-1',
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [
              {
                partId: 'output-part-1',
                type: 'output_text',
                text: 'world',
                firstSequence: 2,
                lastSequence: 3,
              },
            ],
            attributes: {},
            firstSequence: 2,
            lastSequence: 4,
            createdAt: 2,
            updatedAt: 4,
          },
        ],
        events: [
          {
            sequence: 4,
            eventId: 'evt_4',
            sessionId: 'session-1',
            turnId: 'turn-1',
            type: 'turn.completed',
            createdAt: 4,
            data: {},
            terminal: true,
          },
        ],
        coveredSequence: 4,
        hasMore: false,
        lastSequence: 4,
      }),
    );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });

    const transcript = await provider.getTranscript('session-1', {
      clientId: 'client-1',
    });

    expect(transcript.events).toEqual([
      expect.objectContaining({
        id: 1,
        type: 'accepted',
        assembledFromItem: true,
      }),
      expect.objectContaining({
        id: 2,
        type: 'assistant_delta',
        data: { itemId: 'output-1', text: 'world' },
        assembledFromItem: true,
      }),
      expect.objectContaining({ id: 4, type: 'completed' }),
    ]);
    expect(transcript.olderCursor).toBeUndefined();
    expect(transcript.lastEventId).toBe(4);
  });

  // 【補足】承認待ちアクション（ツール実行の承認要求）について、次を一連で検証する:
  //   1. actions/query の結果から、未決（requested）の permission 種別だけを UI 用の形に変換して返す
  //      （決定済み decided や question 種別は除外。inputPreview は有無どちらでもそのまま引き継ぐ）
  //   2. actions/respond に入力/ポリシーのリビジョン付きの回答を冪等キー付きで送り、受理後は
  //      operations/query で同じ操作の完了を追跡する（回答を再送しない）
  //   3. 冪等キーによる再送（replayed）の結果が failed / cancelled / recovery_blocked なら例外にし、
  //      failureCode をエラーの code に載せる
  it.each([
    undefined,
    { text: '{"input":', truncated: true, byteLength: 9000 },
  ])(
    'lists pending Actions with optional preview %j, sends revisions, and rejects a failed replay',
    async (inputPreview) => {
      const permission = {
        actionId: 'tool_approval_1',
        sessionId: 'session-1',
        kind: 'permission',
        source: { type: 'tool_call' },
        state: 'requested',
        inputRevision: 1,
        policyRevision: 'hosted-tool-approval/1',
        createdAt: 1,
        expiresAt: 600_001,
        options: [
          { id: 'allow', label: 'Allow' },
          { id: 'deny', label: 'Deny' },
        ],
        turnId: 'turn-1',
        functionCallId: 'call-1',
        toolName: 'write_file',
        ...(inputPreview ? { inputPreview } : {}),
      };
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          jsonResponse({
            data: [
              permission,
              { ...permission, actionId: 'tool_approval_2', state: 'decided' },
              {
                ...permission,
                actionId: 'question_1',
                kind: 'question',
                state: 'decided',
                questions: [],
              },
            ],
            hasMore: false,
          }),
        )
        .mockResolvedValueOnce(
          jsonResponse({ operationId: 'op-1', status: 'running' }),
        )
        .mockResolvedValueOnce(
          jsonResponse({
            operationId: 'op-1',
            type: 'action_response',
            status: 'completed',
          }),
        );
      const provider = createJavaManagedAgentProvider({
        baseUrl: 'https://product.example',
        fetch: fetchImpl,
      });

      const pending = await provider.actions!.listPending('session-1', {
        clientId: 'client-1',
      });
      expect(pending).toEqual([
        {
          actionId: 'tool_approval_1',
          sessionId: 'session-1',
          turnId: 'turn-1',
          functionCallId: 'call-1',
          toolName: 'write_file',
          inputRevision: 1,
          policyRevision: 'hosted-tool-approval/1',
          createdAt: 1,
          expiresAt: 600_001,
          ...(inputPreview ? { inputPreview } : {}),
          options: [
            { id: 'allow', label: 'Allow' },
            { id: 'deny', label: 'Deny' },
          ],
        },
      ]);
      expect(String(fetchImpl.mock.calls[0][0])).toBe(
        'https://product.example/api/agent/web-shell/v1/actions/query',
      );

      await provider.actions!.respond(pending[0], 'deny', {
        clientId: 'client-1',
        idempotencyKey: 'tool_approval_1:deny',
      });
      expect(String(fetchImpl.mock.calls[1][0])).toBe(
        'https://product.example/api/agent/web-shell/v1/actions/respond',
      );
      expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toEqual({
        requestId: expect.any(String),
        idempotencyKey: 'tool_approval_1:deny',
        sessionId: 'session-1',
        actionId: 'tool_approval_1',
        response: {
          kind: 'permission',
          inputRevision: 1,
          policyRevision: 'hosted-tool-approval/1',
          optionId: 'deny',
        },
      });
      // The accepted answer is followed on its own operation, not re-sent.
      // 受理された回答は、再送せずにその回答自身の操作（operation）を照会して追跡する。
      expect(String(fetchImpl.mock.calls[2][0])).toBe(
        'https://product.example/api/agent/web-shell/v1/operations/query',
      );
      expect(JSON.parse(String(fetchImpl.mock.calls[2][1]?.body))).toEqual({
        sessionId: 'session-1',
        operationId: 'op-1',
      });

      fetchImpl.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            operationId: 'op-1',
            sessionId: 'session-1',
            type: 'action_response',
            status: 'failed',
            admissionStage: 'java_durable',
            deliveryState: 'blocked',
            failureCode: 'action_delivery_failed',
            replayed: true,
          }),
          { status: 202, headers: { 'content-type': 'application/json' } },
        ),
      );
      await expect(
        provider.actions!.respond(pending[0], 'deny', {
          clientId: 'client-1',
          idempotencyKey: 'tool_approval_1:deny',
        }),
      ).rejects.toThrow('action_delivery_failed');

      // The failure code rides the error so the hook can classify it (an ended
      // Action vs a delivery failure worth retrying).
      // 失敗コードをエラーに載せることで、フック（use-managed-actions.ts 等）が分類できるようにする
      // （アクション自体が終了したのか、再試行する価値のある配送失敗なのか）。
      fetchImpl.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            operationId: 'op-2',
            sessionId: 'session-1',
            type: 'action_response',
            status: 'failed',
            admissionStage: 'java_durable',
            deliveryState: 'confirmed',
            failureCode: 'action_response_delivery_failed',
            replayed: true,
          }),
          { status: 202, headers: { 'content-type': 'application/json' } },
        ),
      );
      await expect(
        provider.actions!.respond(pending[0], 'deny', {
          clientId: 'client-1',
          idempotencyKey: 'tool_approval_1:deny',
        }),
      ).rejects.toMatchObject({ code: 'action_response_delivery_failed' });

      for (const status of ['cancelled', 'recovery_blocked'] as const) {
        fetchImpl.mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              operationId: `op-${status}`,
              sessionId: 'session-1',
              type: 'action_response',
              status,
              admissionStage: 'java_durable',
              deliveryState: 'blocked',
              replayed: true,
            }),
            { status: 202, headers: { 'content-type': 'application/json' } },
          ),
        );
        await expect(
          provider.actions!.respond(pending[0], 'deny', {
            clientId: 'client-1',
            idempotencyKey: 'tool_approval_1:deny',
          }),
        ).rejects.toThrow(`approval answer ${status}`);
      }
    },
  );

  // 【補足】永続化された質問アクション（question 種別）が一覧に変換されて返ること、構造化された回答
  // （質問 ID ごとの選択肢 ID・自由記述）がリビジョン付きで actions/respond に送られることを検証する。
  // 質問に対して承認用の 'allow' を返そうとすると、送信前に 'kind does not match' で拒否する（fetch は増えない）。
  it('lists a durable question and submits its structured answer through the existing operation', async () => {
    const question = pendingQuestion();
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          data: [
            {
              ...question,
              source: { kind: 'tool_call', id: question.functionCallId },
              state: 'requested',
              createdAt: 1,
            },
          ],
          hasMore: false,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          operationId: 'question-response',
          type: 'action_response',
          status: 'completed',
        }),
      );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });
    const pending = await provider.actions!.listPending(question.sessionId, {
      clientId: 'client',
    });
    expect(pending).toEqual([{ ...question, createdAt: 1 }]);
    const response = {
      kind: 'question' as const,
      answers: [
        { questionId: 'q1', optionIds: ['q1o2'] },
        { questionId: 'q2', optionIds: ['q2o1', 'q2o2'], text: 'custom' },
      ],
    };
    await provider.actions!.respond(question, response, {
      clientId: 'client',
      idempotencyKey: 'question:stable-digest',
    });
    expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toEqual({
      requestId: expect.any(String),
      sessionId: question.sessionId,
      actionId: question.actionId,
      idempotencyKey: 'question:stable-digest',
      response: {
        ...response,
        inputRevision: question.inputRevision,
        policyRevision: question.policyRevision,
      },
    });
    await expect(
      provider.actions!.respond(question, 'allow', {
        clientId: 'client',
        idempotencyKey: 'invalid',
      }),
    ).rejects.toThrow('kind does not match');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  // 【補足】承認への回答が受理された後の非同期操作の追跡（ポーリング）を検証するグループ。
  // 偽タイマー（vi.useFakeTimers）でポーリング間隔を早送りし、操作の最終状態に応じた結果・コールバックを確認する。
  // eslint-disable 付きの `const answer = expect(...).rejects...` は、タイマーを進める前に拒否ハンドラを付けておき
  // （未処理の拒否を防ぐ）、進めた後に await するための書き方。
  describe('an accepted approval answer', () => {
    const action = {
      actionId: 'tool_approval_1',
      sessionId: 'session-1',
      turnId: 'turn-1',
      functionCallId: 'call-1',
      toolName: 'write_file',
      inputRevision: 1,
      policyRevision: 'hosted-tool-approval/1',
      expiresAt: 600_001,
      options: [
        { id: 'allow', label: 'Allow' },
        { id: 'deny', label: 'Deny' },
      ],
    };
    // 【補足】指定状態の action_response 操作の応答を作るヘルパー。running のときだけ deliveryState が leased になる。
    // urls は fetch の呼び出し URL から共通の接頭辞を取り除き、呼び出し順を読みやすく比較するためのヘルパー。
    const operation = (status: string, failureCode?: string) =>
      jsonResponse({
        operationId: 'op-1',
        sessionId: 'session-1',
        type: 'action_response',
        status,
        admissionStage: 'java_durable',
        deliveryState: status === 'running' ? 'leased' : 'confirmed',
        ...(failureCode ? { failureCode } : {}),
        replayed: false,
      });
    const urls = (fetchImpl: ReturnType<typeof vi.fn<typeof fetch>>) =>
      fetchImpl.mock.calls.map(([url]) =>
        String(url).replace(
          'https://product.example/api/agent/web-shell/v1',
          '',
        ),
      );

    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    // 【補足】回答の受理後、追跡中の操作が pending → running → failed と進んだら、失敗コード付きの
    // 'approval answer failed (...)' で拒否し、通信は回答 1 回 + 照会のみであることを検証する。
    it('rejects when the operation it was accepted on later fails', async () => {
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(operation('pending'))
        .mockResolvedValueOnce(operation('running'))
        .mockResolvedValueOnce(operation('failed', 'workspace_unavailable'));
      const provider = createJavaManagedAgentProvider({
        baseUrl: 'https://product.example',
        fetch: fetchImpl,
      });

      // eslint-disable-next-line vitest/valid-expect -- awaited via `answer` below, after the fake timers advance (handler attached early so the rejection is not unhandled)
      const answer = expect(
        provider.actions!.respond(action, 'allow', {
          clientId: 'client-1',
          idempotencyKey: 'tool_approval_1:allow',
        }),
      ).rejects.toThrow('approval answer failed (workspace_unavailable)');
      await vi.advanceTimersByTimeAsync(30_000);
      await answer;
      expect(urls(fetchImpl)).toEqual([
        '/actions/respond',
        '/operations/query',
        '/operations/query',
      ]);
    });

    // 【補足】ポーリングの時間予算を過ぎても操作が running のままなら、失敗ではなく「まだ確認できていない」
    // （not confirmed yet）として拒否し、その間に回答を再送していないことを検証する。
    it('reports an answer still unsettled after the polling budget as unconfirmed', async () => {
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockImplementation(async () => operation('running'));
      const provider = createJavaManagedAgentProvider({
        baseUrl: 'https://product.example',
        fetch: fetchImpl,
      });

      // eslint-disable-next-line vitest/valid-expect -- awaited via `answer` below, after the fake timers advance (handler attached early so the rejection is not unhandled)
      const answer = expect(
        provider.actions!.respond(action, 'allow', {
          clientId: 'client-1',
          idempotencyKey: 'tool_approval_1:allow',
        }),
      ).rejects.toThrow('not confirmed yet (operation op-1 is running)');
      await vi.advanceTimersByTimeAsync(60_000);
      await answer;
      const calls = urls(fetchImpl);
      // One answer, then reads of that same operation only.
      // 回答は 1 回だけで、その後は同じ操作の読み取りだけが続く。
      expect(calls[0]).toBe('/actions/respond');
      expect(calls.slice(1).every((url) => url === '/operations/query')).toBe(
        true,
      );
      expect(calls.length).toBeGreaterThan(2);
    });
    // 【補足】受理（admission）時に onAccepted、最終確定（settlement）時に onSettlement が、この順で呼ばれることを検証する。
    // invocationCallOrder は vi.fn の全モック共通の呼び出し通番で、異なるモック間の呼び出し順の比較に使える。
    it('observes accepted admission before a completed response settles', async () => {
      const onAccepted = vi.fn();
      const onSettlement = vi.fn();
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(operation('pending'))
        .mockResolvedValueOnce(operation('completed'));
      const provider = createJavaManagedAgentProvider({
        baseUrl: 'https://product.example',
        fetch: fetchImpl,
      });
      const answer = provider.actions!.respond(action, 'allow', {
        clientId: 'client-1',
        idempotencyKey: 'tool_approval_1:allow',
        onAccepted,
        onSettlement,
      });
      await vi.advanceTimersByTimeAsync(250);
      await answer;
      expect(onAccepted).toHaveBeenCalledWith(
        expect.objectContaining({
          operationId: 'op-1',
          sessionId: 'session-1',
        }),
      );
      expect(onSettlement).toHaveBeenCalledWith(
        expect.objectContaining({
          operationId: 'op-1',
          sessionId: 'session-1',
          status: 'completed',
        }),
      );
      expect(onAccepted.mock.invocationCallOrder[0]).toBeLessThan(
        onSettlement.mock.invocationCallOrder[0],
      );
    });

    // 【補足】操作が失敗した場合でも、拒否する前に onAccepted と（失敗コード付きの）onSettlement で
    // 受理と失敗の証拠を呼び出し元へ渡すことを検証する。
    it('preserves accepted and failed operation evidence before rejecting', async () => {
      const onAccepted = vi.fn();
      const onSettlement = vi.fn();
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(operation('pending'))
        .mockResolvedValueOnce(operation('failed', 'workspace_unavailable'));
      const provider = createJavaManagedAgentProvider({
        baseUrl: 'https://product.example',
        fetch: fetchImpl,
      });
      // eslint-disable-next-line vitest/valid-expect -- attached before advancing timers, then awaited after the operation settles
      const answer = expect(
        provider.actions!.respond(action, 'allow', {
          clientId: 'client-1',
          idempotencyKey: 'tool_approval_1:allow',
          onAccepted,
          onSettlement,
        }),
      ).rejects.toThrow('approval answer failed (workspace_unavailable)');
      await vi.advanceTimersByTimeAsync(250);
      await answer;
      expect(onAccepted).toHaveBeenCalledWith(
        expect.objectContaining({ operationId: 'op-1' }),
      );
      expect(onSettlement).toHaveBeenCalledWith(
        expect.objectContaining({
          operationId: 'op-1',
          status: 'failed',
          failureCode: 'workspace_unavailable',
        }),
      );
      expect(onAccepted.mock.invocationCallOrder[0]).toBeLessThan(
        onSettlement.mock.invocationCallOrder[0],
      );
    });

    // 【補足】回答の応答に operationId が無い場合は受理を確認できないため、コールバックを呼ばずに
    // 'identity mismatch' で拒否し、照会も行わないことを検証する。
    it('does not report admission for a response without operation identity', async () => {
      const onAccepted = vi.fn();
      const onSettlement = vi.fn();
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
        jsonResponse({
          sessionId: 'session-1',
          type: 'action_response',
          status: 'pending',
          admissionStage: 'java_durable',
          deliveryState: 'leased',
          replayed: false,
        }),
      );
      const provider = createJavaManagedAgentProvider({
        baseUrl: 'https://product.example',
        fetch: fetchImpl,
      });
      await expect(
        provider.actions!.respond(action, 'allow', {
          clientId: 'client-1',
          idempotencyKey: 'tool_approval_1:allow',
          onAccepted,
          onSettlement,
        }),
      ).rejects.toThrow('Managed Agent action response identity mismatch');
      expect(onAccepted).not.toHaveBeenCalled();
      expect(onSettlement).not.toHaveBeenCalled();
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    // 【補足】受理後の照会で別の operationId の応答が返ってきた場合、受理通知は済んでいても
    // 確定通知（onSettlement）は出さずに 'identity mismatch' で拒否することを検証する。
    it('rejects a polled operation with mismatched identity without reporting settlement', async () => {
      const onAccepted = vi.fn();
      const onSettlement = vi.fn();
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(operation('pending'))
        .mockResolvedValueOnce(
          jsonResponse({
            operationId: 'op-other',
            sessionId: 'session-1',
            type: 'action_response',
            status: 'completed',
            admissionStage: 'java_durable',
            deliveryState: 'confirmed',
            replayed: false,
          }),
        );
      const provider = createJavaManagedAgentProvider({
        baseUrl: 'https://product.example',
        fetch: fetchImpl,
      });
      // eslint-disable-next-line vitest/valid-expect -- attached before advancing timers, then awaited after the poll rejects
      const answer = expect(
        provider.actions!.respond(action, 'allow', {
          clientId: 'client-1',
          idempotencyKey: 'tool_approval_1:allow',
          onAccepted,
          onSettlement,
        }),
      ).rejects.toThrow('Managed Agent action response identity mismatch');
      await vi.advanceTimersByTimeAsync(250);
      await answer;
      expect(onAccepted).toHaveBeenCalledTimes(1);
      expect(onSettlement).not.toHaveBeenCalled();
    });
  });

  // 【補足】サーバーが capabilities.actions を true とした場合だけ UI の能力に actions: true が付き、
  // false の項目（tasks: false）や広告の無い項目はキーごと現れないことを検証する。
  it('reports the actions capability only when the Session has it', async () => {
    const session = {
      sessionId: 'session-1',
      status: 'ACTIVE',
      createdAt: 1,
      updatedAt: 1,
      lastSequence: 0,
    };
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          jsonResponse({
            ...session,
            capabilities: { actions: true, tasks: false },
          }),
        )
        .mockResolvedValueOnce(jsonResponse(session)),
    });
    expect(
      (await provider.getSession('session-1', { clientId: 'c' })).capabilities,
    ).toEqual({ canSend: true, canCancel: false, actions: true });
    expect(
      (await provider.getSession('session-1', { clientId: 'c' })).capabilities,
    ).toEqual({ canSend: true, canCancel: false });
  });

  // 【補足】端末（terminal）能力は true / null（サーバーが明示的に「不明」を返した状態）をそのまま写し、
  // 広告が無ければキーを付けないことを検証する。
  it('reports the terminal capability from the Session summary', async () => {
    const session = {
      sessionId: 'session-1',
      status: 'ACTIVE',
      createdAt: 1,
      updatedAt: 1,
      lastSequence: 0,
    };
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          jsonResponse({
            ...session,
            capabilities: { terminal: true },
          }),
        )
        .mockResolvedValueOnce(
          jsonResponse({
            ...session,
            capabilities: { terminal: null },
          }),
        )
        .mockResolvedValueOnce(jsonResponse({ ...session, capabilities: {} })),
    });
    const load = () => provider.getSession('session-1', { clientId: 'c' });
    expect((await load()).capabilities).toEqual({
      canSend: true,
      canCancel: false,
      terminal: true,
    });
    expect((await load()).capabilities).toEqual({
      canSend: true,
      canCancel: false,
      terminal: null,
    });
    expect((await load()).capabilities).toEqual({
      canSend: true,
      canCancel: false,
    });
  });

  // 【補足】ワークスペース紐付きセッションでは、サーバーが呼び出し元に新しいターンを許可する
  // （workspaceTurns: true）場合だけ送信可能になることを検証する。
  it('lets a bound Session send only when the service allows its caller', async () => {
    const bound = {
      sessionId: 'bound-1',
      status: 'ACTIVE',
      createdAt: 1,
      updatedAt: 1,
      lastSequence: 3,
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
    };
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          jsonResponse({
            ...bound,
            capabilities: { tasks: true, workspaceTurns: true },
          }),
        )
        .mockResolvedValueOnce(
          jsonResponse({
            ...bound,
            capabilities: { tasks: true, workspaceTurns: false },
          }),
        ),
    });

    expect(
      (await provider.getSession('bound-1', { clientId: 'c' })).capabilities,
    ).toEqual({
      canSend: true,
      canCancel: false,
      workspaceTurns: true,
      tasks: true,
    });
    expect(
      (await provider.getSession('bound-1', { clientId: 'c' })).capabilities,
    ).toEqual({ canSend: false, canCancel: false, tasks: true });
  });

  // 【補足】紐付きセッションで実行中のターンがある場合、workspaceTurns の値にかかわらずキャンセル可能
  // （canCancel true）になることを検証する。
  it.each([true, false])(
    'offers cancel for a running bound Turn when workspaceTurns is %s',
    async (workspaceTurns) => {
      const provider = createJavaManagedAgentProvider({
        baseUrl: 'https://product.example',
        fetch: vi.fn<typeof fetch>().mockResolvedValue(
          jsonResponse({
            sessionId: 'bound-1',
            status: 'ACTIVE',
            createdAt: 1,
            updatedAt: 2,
            lastSequence: 5,
            workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
            activeTurn: {
              turnId: 'turn-2',
              sessionId: 'bound-1',
              status: 'RUNNING',
              submittedAt: 2,
            },
            capabilities: { tasks: true, workspaceTurns },
          }),
        ),
      });
      // The creator may still cancel after the Workspace stops admitting
      // new work, so cancel does not follow workspaceTurns; the server
      // refuses anyone else.
      //
      // 日本語
      // ワークスペースが新しい作業の受け付けを止めた後でも、作成者はキャンセルできる。そのため cancel は
      // workspaceTurns に連動させない。作成者以外からのキャンセルはサーバーが拒否する。
      expect(
        (await provider.getSession('bound-1', { clientId: 'c' })).capabilities,
      ).toEqual({
        canSend: false,
        canCancel: true,
        tasks: true,
        ...(workspaceTurns ? { workspaceTurns: true } : {}),
      });
    },
  );

  // 【補足】シェル（フォアグラウンドシェル）セッションでは、新しい送信の可否が capabilities.foregroundShell に従い、
  // 実行中ターンがあるときは foregroundShell の値にかかわらずキャンセルできることを検証する。
  // foregroundShell 自体は UI の能力オブジェクトには公開されず、canSend の判定にだけ使われる。
  it.each([true, false])(
    'gates fresh Shell sending with foregroundShell=%s while retaining cancellation',
    async (enabled) => {
      const base = {
        sessionId: 'shell-1',
        status: 'ACTIVE',
        createdAt: 1,
        updatedAt: 2,
        lastSequence: 5,
        workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
        capabilities: {
          tasks: true,
          workspaceTurns: true,
          foregroundShell: enabled,
        },
      };
      const provider = createJavaManagedAgentProvider({
        baseUrl: 'https://product.example',
        fetch: vi
          .fn<typeof fetch>()
          .mockResolvedValueOnce(jsonResponse(base))
          .mockResolvedValueOnce(
            jsonResponse({
              ...base,
              activeTurn: {
                turnId: 'turn-1',
                sessionId: 'shell-1',
                status: 'RUNNING',
                submittedAt: 2,
              },
            }),
          ),
      });
      expect(
        (await provider.getSession('shell-1', { clientId: 'c' })).capabilities,
      ).toEqual({
        canSend: enabled,
        canCancel: false,
        workspaceTurns: true,
        tasks: true,
      });
      expect(
        (await provider.getSession('shell-1', { clientId: 'c' })).capabilities,
      ).toEqual({
        canSend: false,
        canCancel: true,
        workspaceTurns: true,
        tasks: true,
      });
    },
  );

  // 【補足】成果物ダウンロードで、呼び出し元の中断シグナルがホスト提供の保存先（saveArtifact）と、
  // その中で開くコンテンツ取得の fetch の両方へ同じものとして渡されることを検証する。
  // fetch モック内の expect で、通信時点のシグナルを直接確認している。
  it('passes download cancellation through the host sink to the content fetch', async () => {
    const abort = new AbortController();
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async (_url, init) => {
        expect(init?.signal).toBe(abort.signal);
        return new Response('hello', {
          status: 200,
          headers: { etag: `"${artifact.sha256}"`, 'content-length': '5' },
        });
      });
    const saveArtifact = vi.fn(async (_artifact, options) => {
      expect(options.signal).toBe(abort.signal);
      const stream = await options.openStream();
      expect(await stream.getReader().read()).toMatchObject({ done: false });
    });
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
      saveArtifact,
    });
    await provider.toolResults!.downloadArtifact(artifact, {
      clientId: 'client',
      signal: abort.signal,
    });
    expect(saveArtifact).toHaveBeenCalledWith(
      artifact,
      expect.objectContaining({
        signal: abort.signal,
        openStream: expect.any(Function),
      }),
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
