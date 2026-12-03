/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: SDK の HTTP クライアント `DaemonClient`
// （packages/sdk-typescript/src/daemon/DaemonClient.ts）の単体テスト。
// `qwen serve` で起動するデーモン（常駐 HTTP サーバー）を実際には立てず、
// `fetch` を差し替えたモック（下の `recordingFetch()`）で「送ったリクエスト」を記録し、
// 1. 正しい URL / HTTP メソッド / ヘッダー（Bearer 認証・X-Qwen-Client-Id）/ JSON ボディを組み立てるか
// 2. レスポンス（2xx / 4xx / 5xx / SSE）を正しく解釈・例外化（DaemonHttpError）するか
// 3. タイムアウト・中断（AbortSignal）・機能確認（capabilities の pre-flight）が契約どおりか
// をメソッドごとに検証する。デーモンのルートは packages/cli/src/serve/ 側【推測】、
// 利用側は web-shell や DaemonSessionClient.ts など。Java でいえば MockWebServer を使わず
// HTTP クライアントのインターフェースをモックして呼び出し内容を検証する JUnit テストに近い。
// 【補足】vitest の `describe`/`it` は JUnit の @Nested クラス / @Test メソッドに相当する。
// `it.each([...])` はパラメータ化テスト（@ParameterizedTest）で、`%s` に各値が入る。

import { describe, it, expect, vi, afterEach } from 'vitest';
import { DaemonSessionClient } from '../../src/daemon/DaemonSessionClient.js';
import {
  DaemonClient,
  DaemonHttpError,
  DaemonPendingPromptLimitError,
  abortTimeout,
  composeAbortSignals,
  isStaleBranchPointError,
  normalizePendingPromptLimit,
  type RestoreSessionRequest,
} from '../../src/daemon/DaemonClient.js';
import type { DaemonTransport } from '../../src/daemon/DaemonTransport.js';
import type { DaemonSessionAgentsStatus } from '../../src/daemon/index.js';
import type { RestoreWorktreeSessionRequest } from '../../src/index.js';
import { negotiateTransport } from '../../src/daemon/negotiateTransport.js';
import { AcpHttpTransport } from '../../src/daemon/AcpHttpTransport.js';
import {
  DaemonCapabilityMissingError,
  DAEMON_REASONING_SELECTIONS,
  isDaemonContentHash,
  requireWorkspaceCwd,
} from '../../src/daemon/types.js';
import type {
  BranchSessionRequest,
  DaemonCapabilities,
  DaemonSessionCatalogResult,
  DaemonSessionSummary,
  DaemonSessionLiveStateBatchResult,
  GoalControlRequest,
  GoalSnapshotV2,
  GoalStateResponse,
  DaemonSessionContextStatus,
  DaemonSessionLspStatus,
  DaemonSessionResourcesStatus,
  DaemonSessionOrganizationResult,
  DaemonSessionSupportedCommandsStatus,
  DaemonSessionTaskRuntimeStatus,
  DaemonSessionTasksStatus,
  DaemonWorkspaceEnvStatus,
  DaemonWorkspaceMcpStatus,
  DaemonWorkspacePreflightStatus,
  DaemonWorkspaceProvidersStatus,
  DaemonWorkspaceSessionInfo,
  DaemonWorkspaceSkillsStatus,
} from '../../src/daemon/types.js';

// 【補足】Goal（セッションの長期目標）機能のテストで使う、デーモンが返す
// スナップショット（v2 形式）の固定データ。
const GOAL_SNAPSHOT: GoalSnapshotV2 = {
  v: 2,
  activity: 'running',
  goal: {
    goalId: 'goal-1',
    revision: 3,
    objective: 'ship it',
    status: 'active',
    evidenceCursor: { recordId: 'record-1' },
    turnCount: 2,
    activeTimeMs: 4000,
    createdAt: 1000,
    updatedAt: 2000,
  },
};
// 【補足】テスト用レスポンス生成ヘルパー群。`Response` は Web 標準 fetch API のクラスで、
// Node.js 18+ ではグローバルに存在する（Java の HttpResponse を手で組み立てるイメージ）。
// jsonResponse: JSON ボディ + content-type を付けたレスポンスを作る。

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
// 【補足】任意のテキストボディ（JSON でないエラー本文など）を返すレスポンスを作る。

function textResponse(
  status: number,
  body: string,
  headers: Record<string, string> = {},
): Response {
  return new Response(body, { status, headers });
}
// 【補足】SSE（Server-Sent Events、`text/event-stream`）のレスポンスを作る。
// `frames` 文字列を 1 回で流してストリームを閉じる＝「イベントを送り終えて接続終了」を再現する。

function sseResponse(frames: string): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(frames));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}
// 【補足】キープアライブ（`: keepalive` コメント行）だけ送って閉じない SSE レスポンス。
// 「接続は確立したがイベントがまだ来ない」状態を再現し、中断やタイムアウトの検証に使う。

function pendingSseResponse(): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(': keepalive\n\n'));
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

// 【補足】モック fetch が記録する 1 リクエスト分の情報（URL・メソッド・小文字化したヘッダー・
// 文字列ボディ・中断シグナル）。テストはこれを見て送信内容を検証する。
interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  signal?: AbortSignal | null;
}

// 【補足】このファイルの中心となるテスト用 fetch モック。
// 1. 呼ばれるたびに URL / method / headers / body / signal を `CapturedRequest` にして `calls` に積む
// 2. 応答は引数 `reply` 関数に任せる（URL を見て返す内容を変えることもできる）
// 3. `DaemonClient({ fetch })` に渡すと、クライアントの全 HTTP 通信がここを通る
// `vi.fn()` で包んでいるので呼び出し回数のアサーションにも使える。
// `as unknown as typeof globalThis.fetch` は型を無理やり合わせる二段キャスト（Java の強制キャストに近い）。
function recordingFetch(
  reply: (req: CapturedRequest) => Response | Promise<Response>,
): { fetch: typeof globalThis.fetch; calls: CapturedRequest[] } {
  const calls: CapturedRequest[] = [];
  const fetchImpl = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = init?.method ?? 'GET';
      const headers: Record<string, string> = {};
      if (init?.headers) {
        const h = new Headers(init.headers);
        h.forEach((v, k) => (headers[k.toLowerCase()] = v));
      }
      const body = typeof init?.body === 'string' ? init.body : null;
      const captured: CapturedRequest = {
        url,
        method,
        headers,
        body,
        signal: init?.signal ?? null,
      };
      calls.push(captured);
      return reply(captured);
    },
  ) as unknown as typeof globalThis.fetch;
  return { fetch: fetchImpl, calls };
}

// 【補足】worktree（Git の作業ツリーを分けた隔離セッション）のスナップショット復元
// `restoreWorktreeSession()` のテスト。送り先ルート・ボディのフィールド名変換（workspaceCwd → cwd）・
// ワークスペース指定方法の制約を確認する。
describe('worktree snapshot restore', () => {
  // 【補足】ID 中のスラッシュが %2F にエンコードされ、workspaceCwd が `cwd` に変換されて送られることを確認。
  it('uses the snapshot-restore route and workspace-scoped restore fields', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(200, {
        sessionId: 'id/with/slash',
        workspaceCwd: '/work/secondary',
        attached: false,
        callbackReplay: [],
        state: {},
      }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await client.restoreWorktreeSession(
      'id/with/slash',
      {
        workspaceCwd: '/work/secondary',
        historyPageSize: 41,
        approvalMode: 'yolo',
        sourceType: 'fixture',
        sourceId: 'fixture-1',
      } satisfies RestoreWorktreeSessionRequest,
      'local-client',
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(
      'http://daemon/session/id%2Fwith%2Fslash/worktree-restore',
    );
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.headers['x-qwen-client-id']).toBe('local-client');
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      cwd: '/work/secondary',
      approvalMode: 'yolo',
      historyPageSize: 41,
      sourceType: 'fixture',
      sourceId: 'fixture-1',
    });
  });

  // 【補足】引数なし（主ワークスペース所有）の復元では空ボディ `{}` を送る従来動作を維持しているか。
  it('keeps legacy empty-body normalization for a primary-owned restore', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(200, {
        sessionId: 's-1',
        workspaceCwd: '/primary',
        attached: false,
        restoreState: {},
      }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await client.restoreWorktreeSession('s-1');
    expect(JSON.parse(calls[0]!.body!)).toEqual({});
  });

  // 【補足】`workspaceByCwd()` 経由なら cwd が自動で付くが、cwd でない ID 文字列での指定は
  // 送信前に拒否する（どのワークスペースか曖昧なまま復元させない）ことを確認。
  it('makes scope explicit through a workspace client but refuses id-only selectors', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(200, {
        sessionId: 's-1',
        workspaceCwd: '/work/secondary',
        attached: false,
        state: {},
      }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await client
      .workspaceByCwd('/work/secondary')
      .restoreWorktreeSession('s-1', { historyPageSize: 77 }, 'client-1');
    expect(calls[0]!.url).toBe('http://daemon/session/s-1/worktree-restore');
    expect(calls[0]!.headers['x-qwen-client-id']).toBe('client-1');
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      cwd: '/work/secondary',
      historyPageSize: 77,
    });

    await expect(
      client.workspaceByCwd('secondary-id').restoreWorktreeSession('s-1'),
    ).rejects.toThrow('registered workspace cwd');
    expect(calls).toHaveLength(1);
  });

  // 【補足】`DaemonSessionClient.restoreWorktree()` が、リプレイ用スナップショット・イベント ID・
  // エポックなど復元後に必要な情報をすべて保持したセッションクライアントを返すか確認。
  // `consumeReplaySnapshot()` は一度取り出すと中身を空にする（二重リプレイ防止）ことも見ている。
  it('returns a replay-ready session client after ordinary restore', async () => {
    const compactedReplay = [{ id: 1, v: 1, type: 'session_update', data: {} }];
    const liveJournal = [{ id: 27, v: 1, type: 'session_update', data: {} }];
    const lifecycleReplay = [
      { id: 26, v: 1, type: 'session_update', data: {} },
    ];
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(200, {
        sessionId: 's-1',
        workspaceCwd: '/work/secondary',
        state: { mode: 'replay-ready' },
        lastEventId: 27,
        eventEpoch: 'epoch-restore',
        compactedReplay,
        liveJournal,
        lifecycleReplay,
        lifecycleReplayIncomplete: true,
        historyHasMore: true,
        historyAnchorRecordId: 'anchor-restore-1',
        replayProjectionWatermark: 17,
        replayDegraded: true,
        worktree: {
          slug: 'recovered',
          path: '/work/secondary/.qwen/worktrees/recovered',
          branch: '',
        },
      }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const restored = await DaemonSessionClient.restoreWorktree(
      client,
      's-1',
      {
        workspaceCwd: '/work/secondary',
      },
      'restore-client',
    );
    expect(restored).toBeInstanceOf(DaemonSessionClient);
    expect(restored.workspaceCwd).toBe('/work/secondary');
    expect(restored.worktree?.branch).toBe('');
    expect(restored.state).toEqual({ mode: 'replay-ready' });
    expect(restored.replaySnapshot).toEqual({
      compactedReplay,
      liveJournal,
      lifecycleReplay,
      lifecycleReplayIncomplete: true,
    });
    expect(restored.lastEventId).toBe(27);
    expect(restored.eventEpoch).toBe('epoch-restore');
    expect(restored.historyHasMore).toBe(true);
    expect(restored.historyAnchorRecordId).toBe('anchor-restore-1');
    expect(restored.replayProjectionWatermark).toBe(17);
    expect(restored.replayDegraded).toBe(true);
    expect(restored.consumeReplaySnapshot().compactedReplay).toEqual(
      compactedReplay,
    );
    expect(restored.replaySnapshot.compactedReplay).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('http://daemon/session/s-1/worktree-restore');
    expect(calls[0]!.headers['x-qwen-client-id']).toBe('restore-client');
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      cwd: '/work/secondary',
    });
  });
});

// 【補足】ここから `DaemonClient` 本体のメソッド別テスト（ファイルの大半）。
describe('DaemonClient', () => {
  // 【補足】MCP App（MCP サーバーが提供する UI アプリ）のツール呼び出しの期限テスト。
  // デーモン側ブリッジ（bridge）が 300 秒で期限切れ応答を返すので、クライアント側の外側タイムアウトは
  // それより長くないと、ブリッジの構造化エラーを受け取る前にクライアントが先に中断してしまう。
  // `vi.useFakeTimers()` で時計を偽物にし、`advanceTimersByTimeAsync` で時間を早送りしている。
  describe('MCP App request deadlines', () => {
    afterEach(() => vi.useRealTimers());
    const input = {
      serverName: 'demo',
      resourceUri: 'ui://app',
      name: 'slow',
      arguments: {},
    };

    // 【補足】300 秒経過時点ではまだ中断されず、300.05 秒でブリッジの 504 が届いて DaemonHttpError になり、
    // タイマーが残っていない（後片付け済み）ことを確認。
    it('allows the bridge deadline response to arrive before the outer timeout', async () => {
      vi.useFakeTimers();
      const { fetch, calls } = recordingFetch(
        ({ signal }) =>
          new Promise<Response>((resolve, reject) => {
            const timer = setTimeout(
              () =>
                resolve(
                  jsonResponse(504, {
                    error: 'bridge_timeout',
                    message: 'App bridge deadline',
                  }),
                ),
              300_050,
            );
            signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                reject(signal.reason);
              },
              { once: true },
            );
          }),
      );
      const client = new DaemonClient({ baseUrl: 'http://fixture', fetch });
      const result = client
        .callMcpAppTool('session', input, 'client')
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(calls[0].signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(50);
      expect(await result).toBeInstanceOf(DaemonHttpError);
      expect(vi.getTimerCount()).toBe(0);
    });

    // 【補足】止まった（応答しない）呼び出しが、期限切れ（TimeoutError）でも呼び出し側の中断（AbortError）でも
    // 正しく中断され、タイマーが残らないことをパラメータ化して確認。
    it.each(['deadline', 'caller'] as const)(
      'cleans up a stalled App call after %s cancellation',
      async (mode) => {
        vi.useFakeTimers();
        const { fetch, calls } = recordingFetch(
          ({ signal }) =>
            new Promise<Response>((_resolve, reject) => {
              signal?.addEventListener('abort', () => reject(signal.reason), {
                once: true,
              });
            }),
        );
        const client = new DaemonClient({ baseUrl: 'http://fixture', fetch });
        const controller = new AbortController();
        const result = client
          .callMcpAppTool('session', input, 'client', controller.signal)
          .catch((error: unknown) => error);
        if (mode === 'deadline') {
          await vi.advanceTimersByTimeAsync(305_000);
          expect(calls[0].signal?.aborted).toBe(false);
          await vi.advanceTimersByTimeAsync(5_000);
        } else controller.abort();
        expect(await result).toMatchObject({
          name: mode === 'deadline' ? 'TimeoutError' : 'AbortError',
        });
        expect(calls[0].signal?.aborted).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
      },
    );
  });
  // 【補足】ACP トランスポート設定時でも MCP App 呼び出しは認証付き REST（直接 fetch）で送られ、
  // Bearer トークンとクライアント ID が付き、呼び出し側の中断が伝わることを確認。
  it('calls MCP App tools through authenticated REST with bound client identity', async () => {
    const raw = { content: [], _meta: { token: 'private-test' } };
    const { fetch, calls } = recordingFetch(() => jsonResponse(200, raw));
    const transportFetch = vi.fn();
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      token: 'token-1',
      fetch,
      transport: {
        type: 'acp-http',
        supportsReplay: true,
        connected: true,
        fetch: transportFetch,
        async *subscribeEvents() {},
        dispose() {},
      },
    });
    const controller = new AbortController();
    const input = {
      serverName: 'tableau',
      resourceUri: 'ui://app',
      name: 'get-embed-token',
      arguments: {},
    };
    await expect(
      client.callMcpAppTool('with/slash', input, 'client-1', controller.signal),
    ).resolves.toEqual(raw);
    expect(transportFetch).not.toHaveBeenCalled();
    expect(calls[0]).toMatchObject({
      url: 'http://daemon/session/with%2Fslash/mcp-app/tools/call',
      method: 'POST',
      headers: {
        authorization: 'Bearer token-1',
        'x-qwen-client-id': 'client-1',
      },
      body: JSON.stringify(input),
    });
    controller.abort();
    expect(calls[0].signal?.aborted).toBe(true);
  });

  // 【補足】中断されたターン（プロンプト処理）を再開する `continueSession` のテスト。
  describe('continueSession', () => {
    // 【補足】再開要求が REST で、クライアント ID とリプレイ用アンカーを付けて送られるか。
    it('admits continuation over REST with identity and replay anchors', async () => {
      const body = {
        accepted: true,
        interruption: 'interrupted_prompt',
        promptId: 'continue-1',
        lastEventId: 17,
        eventEpoch: 'epoch-1',
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, body));
      const transportFetch = vi.fn();
      const transport: DaemonTransport = {
        type: 'acp-http',
        supportsReplay: true,
        connected: true,
        fetch: transportFetch,
        async *subscribeEvents() {},
        dispose() {},
      };
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        token: 'token-1',
        fetch,
        transport,
      });

      await expect(
        client.continueSession('with/slash', { clientId: 'client-1' }),
      ).resolves.toEqual(body);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        url: 'http://daemon/session/with%2Fslash/continue',
        method: 'POST',
        body: null,
        headers: {
          authorization: 'Bearer token-1',
          'x-qwen-client-id': 'client-1',
        },
      });
      expect(transportFetch).not.toHaveBeenCalled();

      await client.continueSession('with/slash', {
        clientId: 'client-1',
        confirmCancellation: 'legacy-daemon',
      });
      expect(calls[1]?.body).toBe(
        JSON.stringify({ confirmCancellation: 'legacy-daemon' }),
      );
    });

    // 【補足】「再開すべきものがない」応答はエラーにせず返し、拒否エラーはリトライせずそのまま投げるか。
    it('returns clean no-ops and preserves rejection errors without retry', async () => {
      const { fetch, calls } = recordingFetch(() =>
        calls.length === 1
          ? jsonResponse(200, { accepted: false, interruption: 'none' })
          : jsonResponse(409, { code: 'session_busy', error: 'Turn active' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(client.continueSession('s-1')).resolves.toEqual({
        accepted: false,
        interruption: 'none',
      });
      await expect(client.continueSession('s-1')).rejects.toMatchObject({
        status: 409,
        body: { code: 'session_busy', error: 'Turn active' },
      });
      expect(calls).toHaveLength(2);
    });

    // 【補足】既に中断済みの AbortSignal を渡したら、そもそもリクエストを送らないか。
    it('does not submit an already aborted continuation', async () => {
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, {}));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.continueSession('s-1', { signal: AbortSignal.abort() }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(calls).toHaveLength(0);
    });
  });

  // 【補足】デーモン再起動で中断されたセッションを一覧・一括再開する機能（restart recovery）のテスト。
  // 特にタイムアウトの決め方（デーモンが告知する復元予算 × セッション数）が重要な検証対象。
  describe('restart recovery', () => {
    // 【補足】中断セッション一覧を ACP トランスポートではなく REST で読むか。
    it('reads the interrupted-session batch over REST', async () => {
      const body = {
        workspaces: [
          {
            workspace: 'workspace-a',
            workspaceId: 'workspace-id',
            cwd: '/work/a',
            v: 1 as const,
            items: [
              {
                sessionId: 'session-1',
                lastActivityAt: '2026-11-17T09:12:31.000Z',
                interruption: 'daemon_shutdown',
              },
            ],
            truncated: false,
          },
        ],
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, body));
      const transportFetch = vi.fn();
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        token: 'token-1',
        fetch,
        transport: { fetch: transportFetch } as unknown as DaemonTransport,
      });

      await expect(
        client.getRestartRecoveries({
          workspaces: ['workspace-a'],
          sinceMs: 3_600_000,
        }),
      ).resolves.toEqual(body);
      expect(transportFetch).not.toHaveBeenCalled();
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        url: 'http://daemon/sessions/recovery',
        method: 'POST',
        headers: {
          authorization: 'Bearer token-1',
          'content-type': 'application/json',
        },
      });
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        workspaces: ['workspace-a'],
        sinceMs: 3_600_000,
      });
    });

    // 【補足】選択したセッション群の一括再開も REST で送るか。
    it('continues the selected batch over REST', async () => {
      const body = {
        results: [
          {
            workspace: 'workspace-a',
            sessionId: 'session-1',
            status: 'accepted',
            kind: 'interrupted_prompt',
            promptId: 'continue-1',
            lastEventId: 17,
            eventEpoch: 'epoch-1',
          },
          {
            workspace: 'workspace-a',
            sessionId: 'session-2',
            status: 'confirmation_required',
            kind: 'interrupted_turn',
            code: 'tool_turn',
          },
        ],
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, body));
      const transportFetch = vi.fn();
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        transport: { fetch: transportFetch } as unknown as DaemonTransport,
      });

      await expect(
        client.continueRestartRecoveries({
          sessions: [
            { workspace: 'workspace-a', sessionId: 'session-1' },
            { workspace: 'workspace-a', sessionId: 'session-2' },
          ],
          confirmToolTurn: false,
        }),
      ).resolves.toEqual(body);
      expect(transportFetch).not.toHaveBeenCalled();
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        url: 'http://daemon/sessions/recovery/continue',
        method: 'POST',
      });
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        sessions: [
          { workspace: 'workspace-a', sessionId: 'session-1' },
          { workspace: 'workspace-a', sessionId: 'session-2' },
        ],
        confirmToolTurn: false,
      });
    });

    // 【補足】一括再開のタイムアウトは汎用の 30 秒ではなく、capabilities の
    // `limits.sessionRestoreTimeoutMs` から導出した値になるか（45 秒かかっても中断されない）。
    it('sizes a continuation from the advertised restore budget instead of the generic deadline', async () => {
      vi.useFakeTimers();
      try {
        let signal: AbortSignal | undefined;
        const body = {
          results: [
            {
              workspace: 'workspace-a',
              sessionId: 'session-1',
              status: 'accepted' as const,
              kind: 'interrupted_prompt' as const,
              promptId: 'continue-1',
            },
          ],
        };
        const fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.endsWith('/capabilities')) {
            return Promise.resolve(
              jsonResponse(200, {
                v: 1,
                mode: 'http-bridge',
                features: [],
                modelServices: [],
                limits: { sessionRestoreTimeoutMs: 60_000 },
              }),
            );
          }
          signal = init?.signal ?? undefined;
          return new Promise<Response>((resolve, reject) => {
            const timer = setTimeout(
              () => resolve(jsonResponse(200, body)),
              45_000,
            );
            signal?.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(signal?.reason);
            });
          });
        }) as unknown as typeof globalThis.fetch;
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
        await client.capabilities();

        const outcome = client.continueRestartRecoveries({
          sessions: [
            { workspace: 'workspace-a', sessionId: 'session-1' },
            { workspace: 'workspace-a', sessionId: 'session-2' },
          ],
        });
        await vi.advanceTimersByTimeAsync(30_000);
        expect(signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(15_000);
        await expect(outcome).resolves.toEqual(body);
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】予算はメンバー（セッション）数に比例して伸びる: 2 セッション分の導出予算が尽きるまで
    // 中断せず、その瞬間に TimeoutError になる境界値テスト。
    it('does not abort at one budget and times out only after two derived budgets', async () => {
      vi.useFakeTimers();
      try {
        let signal: AbortSignal | undefined;
        const fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.endsWith('/capabilities')) {
            return Promise.resolve(
              jsonResponse(200, {
                v: 1,
                mode: 'http-bridge',
                features: [],
                modelServices: [],
                limits: { sessionRestoreTimeoutMs: 60_000 },
              }),
            );
          }
          signal = init?.signal ?? undefined;
          return new Promise<Response>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal?.reason), {
              once: true,
            });
          });
        }) as unknown as typeof globalThis.fetch;
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
        await client.capabilities();

        const outcome = client
          .continueRestartRecoveries({
            sessions: [
              { workspace: 'workspace-a', sessionId: 'session-1' },
              { workspace: 'workspace-a', sessionId: 'session-2' },
            ],
          })
          .catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(99_999);
        expect(signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(40_000);
        expect(signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(await outcome).toMatchObject({ name: 'TimeoutError' });
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】明示的に `fetchTimeoutMs: 0`（期限なし）を指定した場合は導出予算で上書きしないか。
    it('preserves an explicit zero deadline over the derived member budget', async () => {
      vi.useFakeTimers();
      try {
        const { fetch, calls } = recordingFetch(
          () =>
            new Promise<Response>((resolve) => {
              setTimeout(
                () => resolve(jsonResponse(200, { workspaces: [] })),
                45_000,
              );
            }),
        );
        const client = new DaemonClient({
          baseUrl: 'http://daemon',
          fetch,
          fetchTimeoutMs: 30_000,
        });
        const outcome = client.getRestartRecoveries(
          { workspaces: Array.from({ length: 20 }, (_, i) => `ws-${i}`) },
          { timeoutMs: 0 },
        );
        await vi.advanceTimersByTimeAsync(30_000);
        expect(calls[0]?.signal?.aborted ?? false).toBe(false);
        await vi.advanceTimersByTimeAsync(15_000);
        await expect(outcome).resolves.toEqual({ workspaces: [] });
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】クライアント全体のタイムアウトを明示した場合は、それをセッション数で掛け算せずそのまま使うか。
    it('lets an explicit global timeout win instead of multiplying the member count', async () => {
      vi.useFakeTimers();
      try {
        const { fetch, calls } = recordingFetch(({ signal }) => {
          return new Promise<Response>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), {
              once: true,
            });
          });
        });
        const client = new DaemonClient({
          baseUrl: 'http://daemon',
          fetch,
          fetchTimeoutMs: 1_000,
        });
        const outcome = client
          .getRestartRecoveries({
            workspaces: Array.from({ length: 20 }, (_, i) => `ws-${i}`),
          })
          .catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(999);
        expect(calls[0]?.signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(await outcome).toMatchObject({ name: 'TimeoutError' });
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】呼び出しごとのタイムアウト指定はセッション数と無関係にそのまま効くか。
    it('honors a per-call timeout independently of the member count', async () => {
      vi.useFakeTimers();
      try {
        const { fetch, calls } = recordingFetch(({ signal }) => {
          return new Promise<Response>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), {
              once: true,
            });
          });
        });
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
        const outcome = client
          .getRestartRecoveries(
            {
              workspaces: Array.from({ length: 20 }, (_, i) => `ws-${i}`),
            },
            { timeoutMs: 5_000 },
          )
          .catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(4_999);
        expect(calls[0]?.signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(await outcome).toMatchObject({ name: 'TimeoutError' });
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】ワークスペース単位のエラー結果は結果に残し、ルート自体の拒否は例外として返すか。
    it('preserves a per-workspace error and a route rejection', async () => {
      const member = {
        workspaces: [
          {
            workspace: 'workspace-a',
            error: {
              code: 'untrusted_workspace',
              message: 'Workspace is not trusted.',
              status: 403,
            },
          },
        ],
      };
      const { fetch, calls } = recordingFetch(() =>
        calls.length === 1
          ? jsonResponse(200, member)
          : jsonResponse(404, { error: 'Not found' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.getRestartRecoveries({ workspaces: ['workspace-a'] }),
      ).resolves.toEqual(member);
      await expect(
        client.getRestartRecoveries({ workspaces: ['workspace-a'] }),
      ).rejects.toMatchObject({ status: 404 });
      expect(calls).toHaveLength(2);
    });
  });

  // 【補足】Goal（セッションの目標）スナップショットの取得・制御のテスト。
  describe('session Goal lifecycle', () => {
    // 【補足】読み取りと制御操作がクライアント ID 付きで正しいルートに送られるか。
    it('reads and controls the authoritative snapshot with client identity', async () => {
      const response: GoalStateResponse = { snapshot: GOAL_SNAPSHOT };
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, response),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const request: GoalControlRequest = {
        action: 'pause',
        expectedGoalId: 'goal-1',
        expectedRevision: 3,
      };

      await expect(
        client.sessionGoal('session/1', 'client-1'),
      ).resolves.toEqual(response);
      await expect(
        client.sessionGoalControl('session/1', request, 'client-1'),
      ).resolves.toEqual(response);

      expect(calls.map(({ url, method }) => ({ url, method }))).toEqual([
        { url: 'http://daemon/session/session%2F1/goal', method: 'GET' },
        { url: 'http://daemon/session/session%2F1/goal', method: 'POST' },
      ]);
      expect(calls.map((call) => call.headers['x-qwen-client-id'])).toEqual([
        'client-1',
        'client-1',
      ]);
      expect(JSON.parse(calls[1]!.body!)).toEqual(request);
    });

    // 【補足】Goal の競合（revision 不一致など）時、デーモンのボディを DaemonHttpError に保持して呼び出し側に渡すか。
    it('preserves a Goal conflict body through DaemonHttpError', async () => {
      const conflict = {
        error: 'Goal revision is stale',
        code: 'goal_conflict',
        current: GOAL_SNAPSHOT,
      };
      const { fetch } = recordingFetch(() => jsonResponse(409, conflict));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const error = await client
        .sessionGoalControl('s-1', {
          action: 'pause',
          expectedGoalId: 'goal-1',
          expectedRevision: 2,
        })
        .catch((reason: unknown) => reason);

      expect(error).toBeInstanceOf(DaemonHttpError);
      expect(error).toMatchObject({ status: 409, body: conflict });
    });
  });

  // 【補足】1 セッションあたりの保留プロンプト上限（pending prompt limit）の正規化関数のテスト。
  // 未指定は 5、null / 0 / Infinity は「上限なし」、負数・小数・NaN は不正値として例外。
  describe('normalizePendingPromptLimit', () => {
    it('defaults undefined to 5', () => {
      expect(normalizePendingPromptLimit(undefined)).toBe(5);
    });

    it.each([[null], [0], [Infinity]])('disables cap for %s', (value) => {
      expect(normalizePendingPromptLimit(value)).toBe(Infinity);
    });

    it('passes through positive integers', () => {
      expect(normalizePendingPromptLimit(7)).toBe(7);
    });

    it.each([[-1], [1.5], [Number.NaN]])('throws for %s', (value) => {
      expect(() => normalizePendingPromptLimit(value)).toThrow(
        /bad maxPendingPromptsPerSession/,
      );
    });
  });

  // 【補足】デーモン死活確認 `/health` のテスト。
  describe('health', () => {
    it('GETs /health and returns the body', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { status: 'ok' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const res = await client.health();
      expect(res).toEqual({ status: 'ok' });
      expect(calls[0]?.url).toBe('http://daemon/health');
      expect(calls[0]?.method).toBe('GET');
    });

    it('throws DaemonHttpError on non-2xx', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(503, { error: 'down' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(client.health()).rejects.toBeInstanceOf(DaemonHttpError);
    });
  });

  // 【補足】チャンネル（Slack 等の外部連携）への同期通知ルートのテスト。
  describe('channel notify', () => {
    const notification = {
      text: 'service unavailable',
      delivery: {
        kind: 'channel' as const,
        target: {
          channelName: 'dingtalk',
          type: 'user' as const,
          id: 'user-1',
        },
      },
    };

    it('POSTs a synchronous notification to the primary workspace', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { delivered: true, deliveryId: 'delivery-1' }),
      );
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        token: 'secret',
        fetch,
      });

      await expect(client.notify(notification)).resolves.toEqual({
        delivered: true,
        deliveryId: 'delivery-1',
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        url: 'http://daemon/workspace/notify',
        method: 'POST',
        body: JSON.stringify(notification),
      });
      expect(calls[0]?.headers.authorization).toBe('Bearer secret');
    });

    it('POSTs to the exact workspace-qualified notification route', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { delivered: true, deliveryId: 'delivery-2' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await client.workspaceByCwd('/work/secondary').notify(notification);

      expect(calls[0]).toMatchObject({
        url: 'http://daemon/workspaces/%2Fwork%2Fsecondary/notify',
        method: 'POST',
        body: JSON.stringify(notification),
      });
    });

    it('surfaces channel delivery HTTP failures', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(503, {
          error: 'Channel worker is not running.',
          code: 'channel_worker_unavailable',
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(client.notify(notification)).rejects.toMatchObject({
        status: 503,
        body: { code: 'channel_worker_unavailable' },
      });
    });
  });

  // 【補足】デーモン状態 `/daemon/status` のテスト。detail パラメータの有無を確認する。
  describe('daemonStatus', () => {
    it('GETs /daemon/status without a detail param by default', async () => {
      const body = { v: 1, detail: 'summary', status: 'ok', issues: [] };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, body));
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        token: 'secret',
        fetch,
      });
      const res = await client.daemonStatus();
      expect(res).toEqual(body);
      expect(calls[0]?.url).toBe('http://daemon/daemon/status');
      expect(calls[0]?.method).toBe('GET');
      expect(calls[0]?.headers['authorization']).toBe('Bearer secret');
    });

    it('GETs /daemon/status?detail=full when asked for full detail', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { v: 1, detail: 'full' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.daemonStatus('full');
      expect(calls[0]?.url).toBe('http://daemon/daemon/status?detail=full');
    });

    it('throws DaemonHttpError on non-2xx', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(500, { error: 'Failed to build daemon status' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(client.daemonStatus()).rejects.toBeInstanceOf(
        DaemonHttpError,
      );
    });
  });

  // 【補足】ワークスペース内セッション検索 `searchWorkspaceSessions` のテスト。
  describe('searchWorkspaceSessions', () => {
    it('GETs the sessions search route with q and optional maxResults', async () => {
      const body = {
        results: [
          {
            session: { sessionId: 'abc', workspaceCwd: '/work/a' },
            snippet: '...qdrant pipeline...',
          },
        ],
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, body));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const res = await client.searchWorkspaceSessions('/work/a', 'qdrant', {
        maxResults: 10,
      });

      expect(res).toEqual(body);
      expect(calls[0]?.url).toBe(
        `http://daemon/workspace/${encodeURIComponent('/work/a')}/sessions/search?q=qdrant&maxResults=10`,
      );
      expect(calls[0]?.method).toBe('GET');
    });

    it('omits maxResults when not provided and forwards the abort signal', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { results: [] }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const controller = new AbortController();

      await client.searchWorkspaceSessions('/work/a', 'qdrant', {
        signal: controller.signal,
      });

      expect(calls[0]?.url).toBe(
        `http://daemon/workspace/${encodeURIComponent('/work/a')}/sessions/search?q=qdrant`,
      );
      // The client composes the caller signal with its timeout signal.
      // クライアントは呼び出し側のシグナルと自前のタイムアウト用シグナルを合成する
      // （そのため渡したシグナルと同一オブジェクトにはならない）。
      const seen = calls[0]?.signal;
      expect(seen).toBeInstanceOf(AbortSignal);
      expect(seen?.aborted).toBe(false);
      controller.abort();
      expect(seen?.aborted).toBe(true);
    });

    it('throws DaemonHttpError on non-2xx (e.g. older daemon 404)', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(404, { error: 'Not found' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.searchWorkspaceSessions('/work/a', 'qdrant'),
      ).rejects.toBeInstanceOf(DaemonHttpError);
    });
  });

  // 【補足】UI のブランド情報（ロゴ・名称など）を返す `/brand` のテスト。
  describe('brand', () => {
    it('GETs /brand with the bearer header and returns the body', async () => {
      const brand = {
        name: 'QiuQiu Code',
        logoDataUri: 'data:image/svg+xml,%3Csvg%2F%3E',
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, brand));
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        token: 'secret-token',
        fetch,
      });

      await expect(client.brand()).resolves.toEqual(brand);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe('http://daemon/brand');
      expect(calls[0]?.method).toBe('GET');
      expect(calls[0]?.headers['authorization']).toBe('Bearer secret-token');
    });

    it('rejects on a daemon too old to have the route', async () => {
      // Callers swallow this and fall back to their built-in brand, so it must
      // reject rather than resolve `{}` — resolving would report "no brand
      // configured" for a daemon that was never successfully asked.
      //
      // 日本語
      // 呼び出し側はこのエラーを握りつぶして組み込みのブランドにフォールバックする。だから
      // `{}` で resolve せず reject しなければならない。resolve すると、一度も正常に問い合わせできて
      // いないデーモンについて「ブランド未設定」と誤って報告してしまう。
      const { fetch } = recordingFetch(() => jsonResponse(404, {}));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(client.brand()).rejects.toBeInstanceOf(DaemonHttpError);
    });
  });

  // 【補足】デーモンの機能告知 `/capabilities` のテスト。features タグ・limits・プロトコルバージョン等を返す。
  describe('capabilities', () => {
    it('GETs /capabilities and returns the v1 envelope', async () => {
      const envelope = {
        v: 1 as const,
        protocolVersions: {
          current: 'v1',
          supported: ['v1'],
        },
        mode: 'http-bridge' as const,
        features: ['health', 'capabilities', 'workspace_skill_settings_toggle'],
        modelServices: [],
        workspaceCwd: '/work/bound',
      };
      const { fetch } = recordingFetch(() => jsonResponse(200, envelope));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const caps = await client.capabilities();
      expect(caps).toEqual(envelope);
      expect(caps.features).toContain('workspace_skill_settings_toggle');
      // #3803 §02: clients use `workspaceCwd` to pre-flight check +
      // omit `cwd` from `POST /session` (route falls back).
      //
      // 日本語
      // #3803 §02: クライアントは `workspaceCwd` で事前チェックを行い、
      // `POST /session` から `cwd` を省略できる（省略時はルート側が既定ワークスペースにフォールバックする）。
      expect(caps.workspaceCwd).toBe('/work/bound');
    });

    // 【補足】protocolVersions を持たない古い v1 応答も受け付けるか（後方互換）。
    it('accepts old v1 envelopes without protocolVersions', async () => {
      const envelope: DaemonCapabilities = {
        v: 1,
        mode: 'http-bridge',
        features: ['health', 'capabilities'],
        modelServices: [],
        workspaceCwd: '/work/bound',
      };
      const { fetch } = recordingFetch(() => jsonResponse(200, envelope));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(client.capabilities()).resolves.toEqual(envelope);
    });

    // 【補足】マルチワークスペース関連のメタデータを落とさず保持するか。
    it('preserves multi-workspace capabilities metadata', async () => {
      const envelope: DaemonCapabilities = {
        v: 1,
        mode: 'http-bridge',
        features: ['health', 'capabilities', 'multi_workspace_sessions'],
        limits: {
          maxPendingPromptsPerSession: 5,
          maxSessionsPerWorkspace: 20,
          maxTotalSessions: null,
        },
        modelServices: [],
        workspaceCwd: '/work/primary',
        workspaces: [
          {
            id: 'primary-id',
            cwd: '/work/primary',
            primary: true,
            trusted: true,
          },
          {
            id: 'secondary-id',
            cwd: '/work/secondary',
            primary: false,
            trusted: true,
            kind: 'live',
          },
        ],
      };
      const { fetch } = recordingFetch(() => jsonResponse(200, envelope));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(client.capabilities()).resolves.toEqual(envelope);
    });
  });

  // 【補足】「最後のユーザー質問時刻」でのセッション並び替え（sortBy）のテスト。
  // 古いデーモンは未知パラメータを 400 で拒否するので、機能タグを確認してから送る必要がある。
  describe('question-time sorting', () => {
    // 【補足】機能タグ確認後、従来ルート・ワークスペース修飾ルート・一括カタログの全てに sortBy が渡るか。
    it('forwards sorting to legacy, qualified and batch routes after capability discovery', async () => {
      const { fetch, calls } = recordingFetch(({ url }) =>
        jsonResponse(
          200,
          url.endsWith('/capabilities')
            ? {
                features: [
                  'session_last_user_prompt_sort',
                  'standalone_sessions_v1',
                ],
              }
            : { sessions: [], workspaces: [] },
        ),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const options = { sortBy: 'lastUserPromptAt' as const };
      await client.listWorkspaceSessionsPage('/a', options);
      await client.workspaceByCwd('/a').listWorkspaceSessionsPage(options);
      await client.listStandaloneSessionsPage(options);
      await client.listSessionsCatalog({ workspaces: 'all', options });
      expect(
        calls.filter(({ url }) => url.includes('/sessions?')),
      ).toHaveLength(3);
      expect(
        calls
          .filter(({ url }) => url.includes('/sessions?'))
          .every(
            ({ url }) =>
              new URL(url).searchParams.get('sortBy') === 'lastUserPromptAt',
          ),
      ).toBe(true);
      expect(
        calls.filter(({ url }) => url.endsWith('/capabilities')),
      ).toHaveLength(2);
      expect(JSON.parse(String(calls.at(-1)?.body)).options.sortBy).toBe(
        'lastUserPromptAt',
      );
    });
    // 【補足】機能がない古いデーモンには、本リクエストを送る前に DaemonCapabilityMissingError で止めるか。
    it('rejects unsupported sorting before sending a request to an older daemon', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { features: [] }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.listWorkspaceSessionsPage('/a', { sortBy: 'lastUserPromptAt' }),
      ).rejects.toBeInstanceOf(DaemonCapabilityMissingError);
      expect(calls).toHaveLength(1);
    });
    // 【補足】既定値の並び順指定でさえ古いデーモンは拒否するので、同様に事前拒否するか。
    it('rejects the default sort value too, because older daemons reject the parameter', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { features: [] }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const options = { sortBy: 'updatedAt' as const };
      await expect(
        client.listWorkspaceSessionsPage('/a', options),
      ).rejects.toBeInstanceOf(DaemonCapabilityMissingError);
      await expect(
        client.workspaceByCwd('/a').listWorkspaceSessionsPage(options),
      ).rejects.toBeInstanceOf(DaemonCapabilityMissingError);
      await expect(
        client.listStandaloneSessionsPage(options),
      ).rejects.toBeInstanceOf(DaemonCapabilityMissingError);
      await expect(
        client.listSessionsCatalog({ workspaces: 'all', options }),
      ).rejects.toBeInstanceOf(DaemonCapabilityMissingError);
      expect(calls.map(({ url }) => url)).toEqual([
        'http://daemon/capabilities',
      ]);
    });
  });

  // 【補足】capabilities の取得結果を短時間キャッシュして再利用する仕組みのテスト。
  // 一覧取得のたびに `/capabilities` を叩くと無駄なので、60 秒間は共有する。ただし
  // 失敗結果や古い結果を再利用しない、クライアント間で共有しない、dispose 後は使わない、などの境界を確認する。
  describe('source capability preflight reuse', () => {
    const feature = 'session_source_metadata';
    afterEach(() => vi.restoreAllMocks());

    // 【補足】逐次でも並行でも、異なる一覧系呼び出しで `/capabilities` 取得が 1 回だけになるか。
    it.each([false, true])(
      'shares discovery across legacy and qualified lists (concurrent: %s)',
      async (concurrent) => {
        const { fetch, calls } = recordingFetch(({ url }) =>
          jsonResponse(
            200,
            url.endsWith('/capabilities')
              ? { features: [feature] }
              : { sessions: [] },
          ),
        );
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
        const queries = [
          () =>
            client.listWorkspaceSessionsPage('/a', { sourceType: 'default' }),
          () =>
            client
              .workspaceByCwd('/a')
              .listWorkspaceSessionsPage({ sourceType: 'channel' }),
          () =>
            client
              .workspaceById('b')
              .listWorkspaceSessionsPage({ sourceId: 'external' }),
          () =>
            client.listWorkspaceSessionsPage('/b', {
              sourceType: 'default',
              cursor: 'next',
            }),
        ];
        if (concurrent) await Promise.all(queries.map((query) => query()));
        else for (const query of queries) await query();
        expect(
          calls.filter(({ url }) => url.endsWith('/capabilities')),
        ).toHaveLength(1);
        expect(
          calls.filter(({ url }) => url.includes('/sessions?')),
        ).toHaveLength(4);
      },
    );

    // 【補足】`Date.now` をモックし、60 秒未満は再利用・60 秒ちょうどで再取得することを確認。
    it('reuses an initialization read and refreshes on demand at 60 seconds', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { features: [feature] }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const initial = client.capabilities();
      await client.requireCapability(feature);
      const caps = await initial;
      caps.features.length = 0;
      now.mockReturnValue(60_999);
      await client.requireCapability(feature);
      expect(calls).toHaveLength(1);
      now.mockReturnValue(61_000);
      await client.requireCapability(feature);
      expect(calls).toHaveLength(2);
    });

    // 【補足】明示的な再取得の途中なら、前のスナップショットを使わず新しい結果を待つか。
    it('waits for an explicit refresh instead of using the previous snapshot', async () => {
      let resolve!: (value: Response) => void;
      const pending = new Promise<Response>((done) => {
        resolve = done;
      });
      const { fetch, calls } = recordingFetch(() =>
        calls.length === 1
          ? jsonResponse(200, { features: [feature] })
          : pending,
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.capabilities();
      const refresh = client.capabilities();
      const check = client
        .requireCapability(feature)
        .catch((error: unknown) => error);
      resolve(jsonResponse(200, { features: [] }));
      await refresh;
      expect(await check).toBeInstanceOf(DaemonCapabilityMissingError);
      await expect(client.requireCapability(feature)).rejects.toBeInstanceOf(
        DaemonCapabilityMissingError,
      );
      expect(calls).toHaveLength(2);
    });

    // 【補足】追い越された古い取得結果（成功でも 503 失敗でも）がキャッシュに戻らないか。
    it.each([200, 503])(
      'does not restore an obsolete snapshot or failure (status: %s)',
      async (status) => {
        let resolve!: (value: Response) => void;
        const pending = new Promise<Response>((done) => {
          resolve = done;
        });
        const { fetch, calls } = recordingFetch(() =>
          calls.length === 1 ? pending : jsonResponse(200, { features: [] }),
        );
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
        const initial = client.capabilities();
        const initialOutcome = initial.catch((error: unknown) => error);
        const check = client
          .requireCapability(feature)
          .catch((error: unknown) => error);
        await client.capabilities();
        resolve(jsonResponse(status, { features: [feature] }));
        expect(await initialOutcome).toMatchObject(
          status === 200 ? { features: [feature] } : { status: 503 },
        );
        expect(await check).toBeInstanceOf(DaemonCapabilityMissingError);
        await expect(client.requireCapability(feature)).rejects.toBeInstanceOf(
          DaemonCapabilityMissingError,
        );
        expect(calls).toHaveLength(2);
      },
    );

    // 【補足】同時に発生したチェックは失敗した 1 リクエストを共有し、次回のチェックで再試行するか。
    it('shares a failed request and retries on the next check', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(calls.length === 1 ? 503 : 200, { features: [feature] }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const outcomes = await Promise.allSettled([
        client.requireCapability(feature),
        client.requireCapability(feature),
      ]);
      expect(
        outcomes.every(
          (result) =>
            result.status === 'rejected' &&
            result.reason instanceof DaemonHttpError,
        ),
      ).toBe(true);
      expect(calls).toHaveLength(1);
      await client.requireCapability(feature);
      expect(calls).toHaveLength(2);
    });

    // 【補足】キャッシュはクライアントインスタンスごとに分離され、ソース以外の機能チェックは常に最新を取るか。
    it('keeps clients isolated and non-source capability checks fresh', async () => {
      let features = [feature, 'workspace_memory_forget_scope'];
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { features }),
      );
      const first = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const second = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        token: 'other',
      });
      await first.requireCapability(feature);
      features = [];
      await expect(second.requireCapability(feature)).rejects.toBeInstanceOf(
        DaemonCapabilityMissingError,
      );
      await expect(
        first.forgetWorkspaceMemory('example', { scope: 'project' }),
      ).rejects.toBeInstanceOf(DaemonCapabilityMissingError);
      expect(calls).toHaveLength(3);
      expect(calls.every(({ url }) => url.endsWith('/capabilities'))).toBe(
        true,
      );
    });

    // 【補足】dispose（破棄）後は遅れて届いた応答もキャッシュせず、DaemonTransportClosedError で拒否するか。
    it('does not reuse discovery after disposal, including a late response', async () => {
      let resolve!: (value: Response) => void;
      const pending = new Promise<Response>((done) => {
        resolve = done;
      });
      const { fetch, calls } = recordingFetch(() => pending);
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const initial = client.capabilities();
      client.dispose();
      resolve(jsonResponse(200, { features: [feature] }));
      await initial;
      await expect(client.requireCapability(feature)).rejects.toMatchObject({
        name: 'DaemonTransportClosedError',
      });
      expect(calls).toHaveLength(1);
    });
  });

  // 【補足】セッションの成果物（artifacts。保存された HTML など）の取得・一覧・追加・削除のテスト。
  describe('session artifacts', () => {
    // 【補足】ID がエンコードされ、認証ヘッダー付きで保存 HTML を読むか。
    it('reads saved HTML with encoded identities and daemon authentication', async () => {
      const { fetch, calls } = recordingFetch(() =>
        textResponse(200, '<h1>Saved</h1>'),
      );
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        token: 'secret',
        fetch,
      });
      await expect(
        client.readSessionArtifactContent('session/1', 'artifact/1', {
          clientId: 'client-1',
        }),
      ).resolves.toBe('<h1>Saved</h1>');
      expect(calls[0]).toMatchObject({
        url: 'http://daemon/session/session%2F1/artifacts/artifact%2F1/content',
        method: 'GET',
        headers: {
          authorization: 'Bearer secret',
          'x-qwen-client-id': 'client-1',
        },
      });
    });

    // 【補足】保存 HTML が無い場合にフォールバックの別リクエストを送らずエラーにするか。
    it('surfaces missing saved HTML without a fallback request', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(404, { error: 'artifact_snapshot_unavailable' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.readSessionArtifactContent('s', 'a'),
      ).rejects.toBeInstanceOf(DaemonHttpError);
      expect(calls).toHaveLength(1);
    });

    // 【補足】セッション ID をエンコードして一覧取得するか。
    it('lists session artifacts with an encoded session id', async () => {
      const envelope = {
        v: 1 as const,
        sessionId: 'session/1',
        artifacts: [],
        generatedAt: '2026-07-01T00:00:00.000Z',
        limits: { maxArtifacts: 200 },
      };
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, envelope),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.listSessionArtifacts('session/1', 'client-1'),
      ).resolves.toEqual(envelope);
      expect(calls[0]).toMatchObject({
        url: 'http://daemon/session/session%2F1/artifacts',
        method: 'GET',
        headers: {
          'x-qwen-client-id': 'client-1',
        },
        body: null,
      });
    });

    // 【補足】追加時にクライアント ID と JSON ボディを送るか。
    it('adds session artifacts with client identity and JSON body', async () => {
      const result = {
        v: 1 as const,
        sessionId: 'session/1',
        changes: [
          {
            action: 'created' as const,
            artifactId: 'artifact-1',
          },
        ],
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, result));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const artifact = {
        title: 'Client report',
        url: 'https://example.com/report',
      };

      await expect(
        client.addSessionArtifact('session/1', artifact, 'client-1'),
      ).resolves.toEqual(result);
      expect(calls[0]).toMatchObject({
        url: 'http://daemon/session/session%2F1/artifacts',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-qwen-client-id': 'client-1',
        },
        body: JSON.stringify(artifact),
      });
    });

    // 【補足】削除時に ID のエンコードとクライアント ID 付与を行うか。
    it('removes session artifacts with encoded ids and client identity', async () => {
      const result = {
        v: 1 as const,
        sessionId: 'session/1',
        changes: [
          {
            action: 'removed' as const,
            artifactId: 'artifact/1',
          },
        ],
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, result));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.removeSessionArtifact('session/1', 'artifact/1', 'client-1'),
      ).resolves.toEqual(result);
      expect(calls[0]).toMatchObject({
        url: 'http://daemon/session/session%2F1/artifacts/artifact%2F1',
        method: 'DELETE',
        headers: {
          'x-qwen-client-id': 'client-1',
        },
        body: null,
      });
    });
  });

  // 【補足】ワークスペース内ファイル操作（読み取り・stat・一覧・glob・アップロード・書き込み・編集）のテスト。
  // baseUrl が相対パス（Web Shell が同一オリジンで使う形）でも URL を正しく組み立てられるかも確認する。
  describe('workspace file helpers', () => {
    // 【補足】ファイル内容ハッシュ（楽観ロック用）の形式判定がデーモン側の正規表現と一致するか。
    it('validates daemon content hashes with the daemon regex', () => {
      expect(isDaemonContentHash(`sha256:${'a'.repeat(64)}`)).toBe(true);
      expect(isDaemonContentHash(`sha256:${'A'.repeat(64)}`)).toBe(false);
      expect(isDaemonContentHash(`sha256:${'a'.repeat(63)}`)).toBe(false);
      expect(isDaemonContentHash('md5:' + 'a'.repeat(64))).toBe(false);
      expect(isDaemonContentHash(undefined)).toBe(false);
    });

    // 【補足】テキスト読み取りでクエリパラメータとクライアント ID を送るか。
    it('reads text files with query params and client identity', async () => {
      const payload = {
        kind: 'file',
        path: 'src/a.ts',
        content: 'export {}\n',
        encoding: 'utf-8',
        bom: false,
        lineEnding: 'lf',
        sizeBytes: 10,
        returnedBytes: 10,
        truncated: false,
        hash: 'sha256:' + 'a'.repeat(64),
        matchedIgnore: null,
        originalLineCount: null,
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, payload));
      const client = new DaemonClient({ baseUrl: 'http://daemon/', fetch });
      await expect(
        client.readWorkspaceFile('src/a.ts', { line: 2, limit: 3 }, 'client-1'),
      ).resolves.toEqual(payload);
      expect(calls[0]?.method).toBe('GET');
      expect(calls[0]?.url).toBe(
        'http://daemon/file?path=src%2Fa.ts&line=2&limit=3',
      );
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    });

    // 【補足】続きを読むためのカーソル（cursor）を転送するか。
    it('forwards a workspace text cursor', async () => {
      const payload = {
        kind: 'file',
        path: 'src/a.ts',
        content: 'next\n',
        encoding: 'utf-8',
        bom: false,
        lineEnding: 'lf',
        sizeBytes: 20,
        returnedBytes: 5,
        truncated: true,
        matchedIgnore: null,
        originalLineCount: null,
        nextCursor: null,
        hasMore: false,
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, payload));
      const client = new DaemonClient({ baseUrl: 'http://daemon/', fetch });

      await expect(
        client.readWorkspaceFile('src/a.ts', {
          limit: 3,
          cursor: 'cursor 1',
        }),
      ).resolves.toEqual(payload);
      expect(calls[0]?.url).toBe(
        'http://daemon/file?path=src%2Fa.ts&limit=3&cursor=cursor+1',
      );
    });

    // 【補足】バイナリ読み取りは base64 文字列のペイロードとして返すか。
    it('reads raw bytes as base64 payloads', async () => {
      const payload = {
        kind: 'file_bytes',
        path: 'bin.dat',
        offset: 4,
        sizeBytes: 9,
        returnedBytes: 2,
        truncated: true,
        contentBase64: Buffer.from([5, 6]).toString('base64'),
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, payload));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.readWorkspaceFileBytes('bin.dat', {
          offset: 4,
          maxBytes: 2,
        }),
      ).resolves.toEqual(payload);
      expect(calls[0]?.url).toBe(
        'http://daemon/file/bytes?path=bin.dat&offset=4&maxBytes=2',
      );
    });

    // 【補足】相対 baseUrl でもバイナリ読み取りの URL を組み立てられるか。
    it('reads raw bytes with a relative base URL', async () => {
      const payload = {
        kind: 'file_bytes' as const,
        path: 'reports/report.pdf',
        offset: 0,
        sizeBytes: 2,
        returnedBytes: 2,
        truncated: false,
        contentBase64: Buffer.from([1, 2]).toString('base64'),
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, payload));
      const client = new DaemonClient({ baseUrl: '/daemon', fetch });

      await expect(
        client.readWorkspaceFileBytes('reports/report.pdf', {
          offset: 0,
          maxBytes: 2,
        }),
      ).resolves.toEqual(payload);
      expect(calls[0]?.url).toBe(
        '/daemon/file/bytes?path=reports%2Freport.pdf&offset=0&maxBytes=2',
      );
    });

    // 【補足】相対 baseUrl でもテキスト読み取りの URL を組み立てられるか。
    it('reads text files with a relative base URL', async () => {
      const payload = {
        kind: 'file',
        path: 'src/a.ts',
        content: 'export {}\n',
        encoding: 'utf-8',
        bom: false,
        lineEnding: 'lf',
        sizeBytes: 10,
        returnedBytes: 10,
        truncated: false,
        hash: 'sha256:' + 'a'.repeat(64),
        matchedIgnore: null,
        originalLineCount: null,
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, payload));
      const client = new DaemonClient({ baseUrl: '/daemon', fetch });

      await expect(
        client.readWorkspaceFile('src/a.ts', { line: 2, limit: 3 }),
      ).resolves.toEqual(payload);
      expect(calls[0]?.url).toBe('/daemon/file?path=src%2Fa.ts&line=2&limit=3');

      // maxBytes is the one GET /file option no test pinned on either base URL:
      // deleting its branch left the whole suite green.
      //
      // 日本語
      // maxBytes は GET /file のオプションのうち、どちらの baseUrl でもテストで固定されていなかった唯一のもの:
      // その分岐を消してもスイート全体が緑のままだった（だからここで固定する）。
      await expect(
        client.readWorkspaceFile('src/a.ts', {
          maxBytes: 100,
          line: 2,
          limit: 3,
        }),
      ).resolves.toEqual(payload);
      expect(calls[1]?.url).toBe(
        '/daemon/file?path=src%2Fa.ts&maxBytes=100&line=2&limit=3',
      );
    });

    // 【補足】相対 baseUrl での stat。
    it('stats files with a relative base URL', async () => {
      const payload = { kind: 'stat', path: 'src/a.ts', sizeBytes: 10 };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, payload));
      const client = new DaemonClient({ baseUrl: '/daemon', fetch });

      await expect(client.fileStat('src/a.ts')).resolves.toEqual(payload);
      expect(calls[0]?.url).toBe('/daemon/stat?path=src%2Fa.ts');
    });

    // 【補足】相対 baseUrl でのディレクトリ一覧。
    it('lists directories with a relative base URL', async () => {
      const payload = { kind: 'list', path: 'src', entries: [] };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, payload));
      const client = new DaemonClient({ baseUrl: '/daemon', fetch });

      await expect(client.dirList('src')).resolves.toEqual(payload);
      expect(calls[0]?.url).toBe('/daemon/list?path=src');
    });

    // 【補足】相対 baseUrl でのパス候補（補完用）取得。
    it('suggests workspace paths with a relative base URL', async () => {
      const payload = { suggestions: [] };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, payload));
      const client = new DaemonClient({ baseUrl: '/daemon', fetch });

      await expect(
        client.workspacePathSuggestions('/home/user'),
      ).resolves.toEqual(payload);
      expect(calls[0]?.url).toBe(
        '/daemon/workspace-path-suggestions?prefix=%2Fhome%2Fuser',
      );
    });

    // 【補足】相対 baseUrl での glob 検索。
    it('globs with a relative base URL', async () => {
      const payload = { matches: [] };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, payload));
      const client = new DaemonClient({ baseUrl: '/daemon', fetch });

      await expect(client.glob('**/*.ts')).resolves.toEqual(payload);
      expect(calls[0]?.url).toBe('/daemon/glob?pattern=**%2F*.ts');
    });

    // 【補足】相対 baseUrl でのファイルアップロード。
    it('uploads files with a relative base URL', async () => {
      const payload = {
        kind: 'file_upload' as const,
        path: 'bin.dat',
        sizeBytes: 2,
        hash: 'sha256:' + 'a'.repeat(64),
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, payload));
      const client = new DaemonClient({ baseUrl: '/daemon', fetch });

      await expect(
        client.uploadWorkspaceFile({
          path: 'bin.dat',
          data: new Uint8Array([1, 2]),
        }),
      ).resolves.toEqual(payload);
      expect(calls[0]?.method).toBe('POST');
      expect(calls[0]?.url).toBe('/daemon/file/upload?path=bin.dat');
    });

    // 【補足】書き込み・編集が JSON ボディとクライアント ID で送られるか。
    it('writes and edits files with JSON bodies and client identity', async () => {
      const writeResult = {
        kind: 'file_write',
        path: 'a.txt',
        mode: 'replace',
        created: false,
        sizeBytes: 3,
        hash: 'sha256:' + 'b'.repeat(64),
        encoding: 'utf-8',
        bom: false,
        lineEnding: 'lf',
        matchedIgnore: null,
      };
      const editResult = {
        kind: 'file_edit',
        path: 'a.txt',
        replacements: 1,
        sizeBytes: 4,
        hash: 'sha256:' + 'c'.repeat(64),
        encoding: 'utf-8',
        bom: false,
        lineEnding: 'lf',
        matchedIgnore: null,
      };
      const { fetch, calls } = recordingFetch((req) => {
        if (req.url.endsWith('/file/write')) {
          return jsonResponse(200, writeResult);
        }
        if (req.url.endsWith('/file/edit')) {
          return jsonResponse(200, editResult);
        }
        return jsonResponse(500, { error: 'unexpected' });
      });
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.writeWorkspaceFile(
          {
            path: 'a.txt',
            content: 'new',
            mode: 'replace',
            expectedHash: `sha256:${'a'.repeat(64)}`,
          },
          'client-1',
        ),
      ).resolves.toEqual(writeResult);
      await expect(
        client.editWorkspaceFile(
          {
            path: 'a.txt',
            oldText: 'new',
            newText: 'next',
            expectedHash: `sha256:${'b'.repeat(64)}`,
          },
          'client-1',
        ),
      ).resolves.toEqual(editResult);
      expect(calls[0]).toMatchObject({
        method: 'POST',
        url: 'http://daemon/file/write',
        body: JSON.stringify({
          path: 'a.txt',
          content: 'new',
          mode: 'replace',
          expectedHash: `sha256:${'a'.repeat(64)}`,
        }),
      });
      expect(calls[0]?.headers['content-type']).toBe('application/json');
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
      expect(calls[1]).toMatchObject({
        method: 'POST',
        url: 'http://daemon/file/edit',
      });
    });

    // 【補足】ハッシュ不一致（他者が先に書き換えた）時の構造化エラーボディを保持するか。
    it('preserves structured error bodies for hash conflicts', async () => {
      const body = {
        errorKind: 'hash_mismatch',
        error: 'expected stale, found current',
        status: 409,
      };
      const { fetch } = recordingFetch(() => jsonResponse(409, body));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const err = await client
        .writeWorkspaceFile({
          path: 'a.txt',
          content: 'new',
          mode: 'replace',
          expectedHash: `sha256:${'a'.repeat(64)}`,
        })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(DaemonHttpError);
      expect((err as DaemonHttpError).status).toBe(409);
      expect((err as DaemonHttpError).body).toEqual(body);
    });
  });

  // 【補足】ワークスペース設定 1 項目の書き込み（scope/key/value）のテスト。
  describe('setWorkspaceSetting', () => {
    // 【補足】ボディの形とクライアント ID の転送を確認。
    it('POSTs the scope/key/value body and forwards the client id', async () => {
      const result = { key: 'general.language', value: 'zh-CN', scope: 'user' };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, result));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.setWorkspaceSetting('user', 'general.language', 'zh-CN', {
          clientId: 'client-9',
        }),
      ).resolves.toEqual(result);

      expect(calls[0]?.method).toBe('POST');
      expect(calls[0]?.url).toBe('http://daemon/workspace/settings');
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        scope: 'user',
        key: 'general.language',
        value: 'zh-CN',
      });
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-9');
    });

    // 【補足】非 2xx 応答を DaemonHttpError に変換するか。
    it('propagates a non-2xx response as a DaemonHttpError', async () => {
      const body = { error: 'invalid scope', code: 'invalid_scope' };
      const { fetch } = recordingFetch(() => jsonResponse(400, body));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const err = await client
        .setWorkspaceSetting('workspace', 'ui.theme', 'Qwen Dark')
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(DaemonHttpError);
      expect((err as DaemonHttpError).status).toBe(400);
      expect((err as DaemonHttpError).body).toEqual(body);
    });
  });

  // 【補足】Vision ブリッジ（画像入力の中継）設定 2 項目を 1 回でまとめて書くルートのテスト。
  describe('setVisionBridgeSettings', () => {
    // 【補足】2 つの設定をワークスペース修飾ルートに 1 リクエストで送るか。
    it('POSTs both settings through the qualified workspace route', async () => {
      const result = {
        key: 'visionBridgeTimeoutMs',
        scope: 'workspace',
        value: 60_000,
        requiresRestart: true,
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, result));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client
          .workspaceByCwd('/work/secondary')
          .setVisionBridgeSettings('qwen-vl', 60_000),
      ).resolves.toEqual(result);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        method: 'POST',
        url: 'http://daemon/workspaces/%2Fwork%2Fsecondary/settings/vision-bridge',
        body: '{"model":"qwen-vl","timeoutMs":60000}',
      });
    });

    // 【補足】一括ルートが無い古いデーモンでも、個別書き込みへ勝手に分割しない（中途半端な状態を防ぐ）か。
    it('surfaces a missing batch route without falling back to separate writes', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(404, { error: 'Not found' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client
          .workspaceById('secondary')
          .setVisionBridgeSettings('qwen-vl', 60_000),
      ).rejects.toMatchObject({ status: 404 });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe(
        'http://daemon/workspaces/secondary/settings/vision-bridge',
      );
    });
  });

  // 【補足】モデル設定の読み込み・更新のテスト。
  describe('model configuration', () => {
    // 【補足】設定済みモデルを読み、ウィンドウ（コンテキスト長等）のリセットを null で PATCH するか。
    it('loads configured models and patches a window reset as null', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { updated: true, requiresRestart: true }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.modelConfigurations();
      await expect(
        client.updateModelContextWindow('model-key', null),
      ).resolves.toEqual({ updated: true, requiresRestart: true });
      expect(calls[0]?.url).toBe('http://daemon/workspace/models');
      expect(calls[0]?.method).toBe('GET');
      expect(calls[1]?.method).toBe('PATCH');
      expect(JSON.parse(calls[1]!.body!)).toEqual({
        key: 'model-key',
        contextWindowSize: null,
      });
    });
    // 【補足】競合時は保存済みのように見せずエラーにするか。
    it('surfaces conflicts without reporting a saved window', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(409, { error: 'Model configuration changed' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.updateModelContextWindow('stale-key', 100),
      ).rejects.toMatchObject({ status: 409 });
    });
  });

  // 【補足】モデル削除 `deleteModel` とプロバイダー変更系の完了待ちのテスト。
  describe('deleteModel', () => {
    // 【補足】DELETE を送り、ランタイム同期状態（未指定/適用済み/保留/失敗）をそのまま受け取るか。
    it.each([undefined, 'applied', 'deferred', 'failed'] as const)(
      'DELETEs /workspace/models and accepts runtime sync status %s',
      async (runtimeSync) => {
        const result = {
          removed: true,
          clearedActiveModel: true,
          requiresRestart: false,
          ...(runtimeSync ? { runtimeSync: { status: runtimeSync } } : {}),
        };
        const { fetch, calls } = recordingFetch(() =>
          jsonResponse(200, result),
        );
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

        await expect(
          client.deleteModel(
            {
              authType: 'openai',
              modelId: 'gpt-4o',
              baseUrl: 'https://api.openai.com',
            },
            { clientId: 'client-42' },
          ),
        ).resolves.toEqual(result);

        expect(calls[0]?.method).toBe('DELETE');
        expect(calls[0]?.url).toBe('http://daemon/workspace/models');
        expect(JSON.parse(calls[0]!.body!)).toEqual({
          authType: 'openai',
          modelId: 'gpt-4o',
          baseUrl: 'https://api.openai.com',
        });
        expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-42');
      },
    );

    // 【補足】非 2xx を DaemonHttpError にするか。
    it('propagates a non-2xx response as a DaemonHttpError', async () => {
      const body = { error: 'model not found', code: 'model_not_found' };
      const { fetch } = recordingFetch(() => jsonResponse(404, body));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const err = await client
        .deleteModel({ authType: 'openai', modelId: 'missing' })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(DaemonHttpError);
      expect((err as DaemonHttpError).status).toBe(404);
      expect((err as DaemonHttpError).body).toEqual(body);
    });

    // 【補足】既定では削除パイプライン全体の完了を待つ（汎用タイムアウトで途中中断しない）か。
    it('waits for the complete delete pipeline by default', async () => {
      vi.useFakeTimers();
      try {
        const result = {
          removed: true,
          clearedActiveModel: false,
          requiresRestart: false,
          runtimeSync: { status: 'failed' as const },
        };
        const { fetch } = recordingFetch(
          (req) =>
            new Promise<Response>((resolve, reject) => {
              req.signal?.addEventListener(
                'abort',
                () => reject(req.signal?.reason),
                { once: true },
              );
              setTimeout(() => resolve(jsonResponse(200, result)), 55_000);
            }),
        );
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
        let settled = false;
        const deletion = client
          .deleteModel({ authType: 'openai', modelId: 'gpt-4o' })
          .finally(() => {
            settled = true;
          });

        await vi.advanceTimersByTimeAsync(50_000);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(deletion).resolves.toEqual(result);
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】既定ではプロバイダーのインストールパイプライン完了まで待つか。
    it('waits for the complete provider-install pipeline by default', async () => {
      vi.useFakeTimers();
      try {
        const result = {
          v: 1 as const,
          providerId: 'openai',
          providerLabel: 'OpenAI',
          authType: 'openai',
          message: 'saved',
          runtimeSync: { status: 'failed' as const },
        };
        const { fetch } = recordingFetch(
          (req) =>
            new Promise<Response>((resolve, reject) => {
              req.signal?.addEventListener(
                'abort',
                () => reject(req.signal?.reason),
                { once: true },
              );
              setTimeout(() => resolve(jsonResponse(200, result)), 55_000);
            }),
        );
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
        let settled = false;
        const installation = client
          .installAuthProvider({ providerId: 'openai', apiKey: 'key' })
          .finally(() => {
            settled = true;
          });

        await vi.advanceTimersByTimeAsync(50_000);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(installation).resolves.toEqual(result);
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】明示的なタイムアウト指定がプロバイダー変更系で尊重されるか（パラメータ化）。
    it.each([
      ['delete', 10, true],
      ['delete', 0, false],
      ['install', 10, true],
      ['install', 0, false],
    ] as const)(
      'honors an explicit %s provider mutation timeout of %sms',
      async (operation, fetchTimeoutMs, shouldAbort) => {
        vi.useFakeTimers();
        try {
          let signal: AbortSignal | undefined;
          const fetch = vi.fn(
            (_input: RequestInfo | URL, init?: RequestInit) =>
              new Promise<Response>((_resolve, reject) => {
                signal = init?.signal ?? undefined;
                signal?.addEventListener(
                  'abort',
                  () => reject(signal?.reason),
                  {
                    once: true,
                  },
                );
              }),
          );
          const client = new DaemonClient({
            baseUrl: 'http://daemon',
            fetch,
            fetchTimeoutMs,
          });
          const mutation = (
            operation === 'delete'
              ? client.deleteModel({
                  authType: 'openai',
                  modelId: 'gpt-4o',
                })
              : client.installAuthProvider({
                  providerId: 'openai',
                  apiKey: 'key',
                })
          ).catch((error: unknown) => error);

          await vi.advanceTimersByTimeAsync(10);
          expect(signal?.aborted ?? false).toBe(shouldAbort);
          if (shouldAbort) {
            await expect(mutation).resolves.toBeInstanceOf(Error);
          }
        } finally {
          vi.useRealTimers();
        }
      },
    );
  });

  // 【補足】読み取り系の状態ルート（MCP・ツール・スキル・Git・GitHub・環境・プレフライト等）と、
  // その周辺の Git 操作ルートのテスト。多くは「正しい URL に GET し、応答をそのまま返す」ことを確認する。
  // ACP トランスポート（acp-http / acp-ws）が設定されていても、これらは REST で送られる点も重要。
  describe('read-only status routes', () => {
    // 【補足】各ワークスペース状態ルートに GET し、ペイロードを加工せず返すかを一括確認。
    it('GETs workspace status routes and returns payloads unchanged', async () => {
      const mcp: DaemonWorkspaceMcpStatus = {
        v: 1,
        workspaceCwd: '/work/a',
        initialized: true,
        discoveryState: 'completed',
        servers: [
          {
            kind: 'mcp_server',
            status: 'ok',
            name: 'docs',
            mcpStatus: 'connected',
            transport: 'stdio',
            disabled: false,
          },
        ],
      };
      const skills: DaemonWorkspaceSkillsStatus = {
        v: 1,
        workspaceCwd: '/work/a',
        initialized: true,
        skills: [
          {
            kind: 'skill',
            status: 'ok',
            name: 'review',
            description: 'Review code',
            level: 'project',
            modelInvocable: true,
          },
        ],
      };
      const providers: DaemonWorkspaceProvidersStatus = {
        v: 1,
        workspaceCwd: '/work/a',
        initialized: true,
        current: { authType: 'qwen', modelId: 'qwen3(qwen)' },
        providers: [
          {
            kind: 'model_provider',
            status: 'ok',
            authType: 'qwen',
            current: true,
            models: [
              {
                modelId: 'qwen3(qwen)',
                baseModelId: 'qwen3',
                name: 'Qwen 3',
                description: null,
                contextLimit: 4096,
                isCurrent: true,
                isRuntime: false,
              },
            ],
          },
        ],
      };
      const preheat = {
        ready: true,
        channelLive: true,
        durationMs: 12,
      };
      const acpStatus = { channelLive: true };
      const runtimeStatus = {
        v: 1 as const,
        workspaceCwd: '/work/a',
        state: 'idle' as const,
        runtimeLive: true,
        runtimeEpoch: 1,
      };
      const { fetch, calls } = recordingFetch((req) => {
        if (req.url.endsWith('/workspace/mcp')) return jsonResponse(200, mcp);
        if (req.url.endsWith('/workspace/skills')) {
          return jsonResponse(200, skills);
        }
        if (req.url.endsWith('/workspace/acp/preheat?timeoutMs=1234')) {
          return jsonResponse(200, preheat);
        }
        if (req.url.endsWith('/workspace/acp/status')) {
          return jsonResponse(200, acpStatus);
        }
        if (
          req.url.endsWith('/workspace/runtime/ensure') ||
          req.url.endsWith('/workspace/runtime/status')
        ) {
          return jsonResponse(200, runtimeStatus);
        }
        if (req.url.endsWith('/workspace/providers')) {
          return jsonResponse(200, providers);
        }
        return jsonResponse(500, { error: `unexpected ${req.url}` });
      });
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(client.workspaceMcp()).resolves.toEqual(mcp);
      await expect(client.workspaceSkills()).resolves.toEqual(skills);
      await expect(client.workspaceAcpPreheat(1234)).resolves.toEqual(preheat);
      await expect(client.workspaceAcpStatus()).resolves.toEqual(acpStatus);
      await expect(client.ensureWorkspaceRuntime()).resolves.toEqual(
        runtimeStatus,
      );
      await expect(client.workspaceRuntimeStatus()).resolves.toEqual(
        runtimeStatus,
      );
      await expect(client.workspaceProviders()).resolves.toEqual(providers);
      expect(calls.map((c) => [c.method, c.url])).toEqual([
        ['GET', 'http://daemon/workspace/mcp'],
        ['GET', 'http://daemon/workspace/skills'],
        ['POST', 'http://daemon/workspace/acp/preheat?timeoutMs=1234'],
        ['GET', 'http://daemon/workspace/acp/status'],
        ['POST', 'http://daemon/workspace/runtime/ensure'],
        ['GET', 'http://daemon/workspace/runtime/status'],
        ['GET', 'http://daemon/workspace/providers'],
      ]);
    });

    // 【補足】ACP トランスポート利用時でも、ワークスペース制御系ルートは REST（直接 fetch）を使うか。
    it.each(['acp-http', 'acp-ws'] as const)(
      'uses REST for ACP workspace control routes with %s',
      async (transportType) => {
        const preheat = {
          ready: true,
          channelLive: true,
          durationMs: 12,
        };
        const acpStatus = { channelLive: true };
        const { fetch: restFetch, calls } = recordingFetch((req) =>
          req.url.endsWith('/workspace/acp/preheat?timeoutMs=1234')
            ? jsonResponse(200, preheat)
            : jsonResponse(200, acpStatus),
        );
        const transportFetch = vi.fn(async () =>
          jsonResponse(404, { error: 'ACP transport route not found' }),
        );
        const transport: DaemonTransport = {
          type: transportType,
          supportsReplay: transportType === 'acp-http',
          connected: true,
          restFetch,
          fetch: transportFetch,
          async *subscribeEvents() {},
          dispose() {},
        };
        const client = new DaemonClient({
          baseUrl: 'http://daemon',
          token: 'secret',
          transport,
        });

        await expect(client.workspaceAcpPreheat(1234)).resolves.toEqual(
          preheat,
        );
        await expect(client.workspaceAcpStatus()).resolves.toEqual(acpStatus);
        expect(calls.map((call) => [call.method, call.url])).toEqual([
          ['POST', 'http://daemon/workspace/acp/preheat?timeoutMs=1234'],
          ['GET', 'http://daemon/workspace/acp/status'],
        ]);
        expect(
          calls.every(
            (call) => call.headers['authorization'] === 'Bearer secret',
          ),
        ).toBe(true);
        expect(transportFetch).not.toHaveBeenCalled();
      },
    );

    // 【補足】主ワークスペースとワークスペース修飾の両ランタイムルートが REST を使うか。
    it.each(['acp-http', 'acp-ws'] as const)(
      'uses REST for primary and qualified runtime routes with %s',
      async (transportType) => {
        const runtimeStatus = {
          v: 1 as const,
          workspaceCwd: '/work/secondary',
          state: 'idle' as const,
          runtimeLive: true,
          runtimeEpoch: 2,
        };
        const skillsStatus = {
          v: 1 as const,
          workspaceCwd: '/work/secondary',
          initialized: true,
          runtimeEpoch: 2,
          skills: [],
        };
        const { fetch: restFetch, calls } = recordingFetch((request) =>
          jsonResponse(
            200,
            request.url.includes('/skills') ? skillsStatus : runtimeStatus,
          ),
        );
        const transportFetch = vi.fn(async () =>
          jsonResponse(404, { error: 'ACP transport route not found' }),
        );
        const transport: DaemonTransport = {
          type: transportType,
          supportsReplay: transportType === 'acp-http',
          connected: true,
          restFetch,
          fetch: transportFetch,
          async *subscribeEvents() {},
          dispose() {},
        };
        const client = new DaemonClient({
          baseUrl: 'http://daemon',
          token: 'secret',
          transport,
        });
        const workspace = client.workspaceByCwd('/work/secondary');

        await expect(client.ensureWorkspaceRuntime()).resolves.toEqual(
          runtimeStatus,
        );
        await expect(client.workspaceRuntimeStatus()).resolves.toEqual(
          runtimeStatus,
        );
        await expect(workspace.ensureRuntime()).resolves.toEqual(runtimeStatus);
        await expect(workspace.runtimeStatus()).resolves.toEqual(runtimeStatus);
        await expect(client.workspaceConfigSkills()).resolves.toEqual(
          skillsStatus,
        );
        await expect(client.workspaceRuntimeSkills()).resolves.toEqual(
          skillsStatus,
        );
        await expect(workspace.workspaceConfigSkills()).resolves.toEqual(
          skillsStatus,
        );
        await expect(workspace.workspaceRuntimeSkills()).resolves.toEqual(
          skillsStatus,
        );

        expect(calls.map((call) => [call.method, call.url])).toEqual([
          ['POST', 'http://daemon/workspace/runtime/ensure'],
          ['GET', 'http://daemon/workspace/runtime/status'],
          [
            'POST',
            'http://daemon/workspaces/%2Fwork%2Fsecondary/runtime/ensure',
          ],
          [
            'GET',
            'http://daemon/workspaces/%2Fwork%2Fsecondary/runtime/status',
          ],
          ['GET', 'http://daemon/workspace/config/skills'],
          ['GET', 'http://daemon/workspace/runtime/skills'],
          ['GET', 'http://daemon/workspaces/%2Fwork%2Fsecondary/config/skills'],
          [
            'GET',
            'http://daemon/workspaces/%2Fwork%2Fsecondary/runtime/skills',
          ],
        ]);
        expect(
          calls.every(
            (call) => call.headers['authorization'] === 'Bearer secret',
          ),
        ).toBe(true);
        expect(transportFetch).not.toHaveBeenCalled();
      },
    );

    // 【補足】MCP 設定の再読み込みが主・修飾どちらのルートでも REST で送られるか。
    it('reloads primary and workspace-qualified MCP settings over REST', async () => {
      const result = { accepted: true };
      const { fetch, calls } = recordingFetch(() => jsonResponse(202, result));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(client.reloadWorkspaceMcp()).resolves.toEqual(result);
      await expect(
        client.workspaceById('workspace/id').reloadWorkspaceMcp(),
      ).resolves.toEqual(result);
      await expect(
        client.reloadWorkspaceMcp({ forceReconnectWhich: ['docs'] }),
      ).resolves.toEqual(result);
      expect(calls.map((c) => [c.method, c.url])).toEqual([
        ['POST', 'http://daemon/workspace/mcp/reload'],
        ['POST', 'http://daemon/workspaces/workspace%2Fid/mcp/reload'],
        ['POST', 'http://daemon/workspace/mcp/reload'],
      ]);
      expect(calls.map((call) => call.body)).toEqual([
        '{}',
        '{}',
        '{"forceReconnectWhich":["docs"]}',
      ]);
    });

    // 【補足】ワークスペース単位の MCP 設定・ランタイムのルートを使うか。
    it('uses the workspace-scoped MCP config and runtime REST routes', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { activation: 'reconciling' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const workspace = client.workspaceByCwd('/work/secondary');

      await client.setUserMcpServer('docs', { command: 'node' });
      await client.setUserMcpServerEnabled('docs', false);
      await client.removeUserMcpServer('docs');
      await workspace.setMcpServer('docs', { command: 'node' });
      await workspace.setMcpServerEnabled('docs', true);
      await workspace.removeMcpServer('docs');
      await workspace.mcpConfig();
      await workspace.runtimeMcp();
      await workspace.runtimeMcpTools('docs');
      await workspace.runtimeMcpResources('docs');
      await workspace.reloadRuntimeMcp({ forceReconnectWhich: ['docs'] });
      await workspace.restartRuntimeMcpServer('docs');
      await workspace.manageRuntimeMcpServer('docs', 'authenticate');

      expect(calls.map((call) => [call.method, call.url, call.body])).toEqual([
        [
          'PUT',
          'http://daemon/workspace/config/mcp/servers/docs',
          '{"scope":"user","config":{"command":"node"}}',
        ],
        ['POST', 'http://daemon/workspace/config/mcp/docs/disable', '{}'],
        [
          'DELETE',
          'http://daemon/workspace/config/mcp/servers/docs?scope=user',
          null,
        ],
        [
          'PUT',
          'http://daemon/workspaces/%2Fwork%2Fsecondary/config/mcp/servers/docs',
          '{"scope":"workspace","config":{"command":"node"}}',
        ],
        [
          'POST',
          'http://daemon/workspaces/%2Fwork%2Fsecondary/config/mcp/docs/enable',
          '{}',
        ],
        [
          'DELETE',
          'http://daemon/workspaces/%2Fwork%2Fsecondary/config/mcp/servers/docs?scope=workspace',
          null,
        ],
        [
          'GET',
          'http://daemon/workspaces/%2Fwork%2Fsecondary/config/mcp/servers',
          null,
        ],
        [
          'GET',
          'http://daemon/workspaces/%2Fwork%2Fsecondary/runtime/mcp',
          null,
        ],
        [
          'GET',
          'http://daemon/workspaces/%2Fwork%2Fsecondary/runtime/mcp/docs/tools',
          null,
        ],
        [
          'GET',
          'http://daemon/workspaces/%2Fwork%2Fsecondary/runtime/mcp/docs/resources',
          null,
        ],
        [
          'POST',
          'http://daemon/workspaces/%2Fwork%2Fsecondary/runtime/mcp/reload',
          '{"forceReconnectWhich":["docs"]}',
        ],
        [
          'POST',
          'http://daemon/workspaces/%2Fwork%2Fsecondary/runtime/mcp/docs/restart',
          '{}',
        ],
        [
          'POST',
          'http://daemon/workspaces/%2Fwork%2Fsecondary/runtime/mcp/docs/authenticate',
          '{}',
        ],
      ]);
    });

    // 【補足】デーモンが動くホスト側でワークスペースを（エディタ等で）開かせる要求。
    it('asks the daemon host to open the workspace locally', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          kind: 'workspace-local-open',
          opened: true,
          target: 'folder',
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.workspaceByCwd('/work/secondary').openLocally(),
      ).resolves.toBeUndefined();

      expect(calls.map((call) => [call.method, call.url])).toEqual([
        ['POST', 'http://daemon/workspaces/%2Fwork%2Fsecondary/open'],
      ]);
      expect(calls.map((call) => call.body)).toEqual(['{}']);
    });

    // 【補足】デーモンのホスト側でワークスペースのターミナルを開かせる要求。
    it('asks the daemon host to open a terminal in the workspace', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          kind: 'workspace-local-open',
          opened: true,
          target: 'terminal',
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.workspaceByCwd('/work/secondary').openTerminalLocally(),
      ).resolves.toBeUndefined();

      expect(calls.map((call) => [call.method, call.url])).toEqual([
        ['POST', 'http://daemon/workspaces/%2Fwork%2Fsecondary/open'],
      ]);
      expect(calls.map((call) => call.body)).toEqual(['{"target":"terminal"}']);
    });

    // 【補足】Git 状態を主・修飾ルートの両方で REST から読むか。
    it('reads primary and workspace-qualified Git status over REST', async () => {
      const primary = {
        v: 1 as const,
        workspaceCwd: '/work/main',
        branch: 'main',
      };
      const secondary = {
        v: 1 as const,
        workspaceCwd: '/work/secondary',
        branch: 'feature/web-shell',
      };
      const { fetch, calls } = recordingFetch((req) =>
        jsonResponse(
          200,
          req.url.endsWith('/workspace/git') ? primary : secondary,
        ),
      );
      const transportFetch = vi.fn(async () =>
        jsonResponse(500, { error: 'transport should not be used' }),
      );
      const transport: DaemonTransport = {
        type: 'acp-http',
        supportsReplay: true,
        connected: true,
        restFetch: vi.fn(async () => {
          throw new Error('transport REST fetch must not override opts.fetch');
        }) as unknown as typeof globalThis.fetch,
        fetch: transportFetch,
        async *subscribeEvents() {},
        dispose() {},
      };
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        transport,
      });

      await expect(client.workspaceGit()).resolves.toEqual(primary);
      await expect(
        client.workspaceByCwd('/work/secondary').workspaceGit(),
      ).resolves.toEqual(secondary);
      expect(calls.map((call) => [call.method, call.url])).toEqual([
        ['GET', 'http://daemon/workspace/git'],
        ['GET', 'http://daemon/workspaces/%2Fwork%2Fsecondary/git'],
      ]);
      expect(transportFetch).not.toHaveBeenCalled();
    });

    // 【補足】Git の無視（ignored）パス問い合わせが、選択ワークスペースとセッションの cwd に対して行われるか。
    it('queries ignored paths against the selected workspace and session cwd', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { v: 1, ignoredPaths: ['helper.log'] }),
      );
      const transportFetch = vi.fn(async () =>
        jsonResponse(500, { error: 'wrong transport' }),
      );
      const transport: DaemonTransport = {
        type: 'acp-http',
        supportsReplay: true,
        connected: true,
        fetch: transportFetch,
        async *subscribeEvents() {},
        dispose() {},
      };
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        transport,
      });
      const response = await client
        .workspaceByCwd('/work/secondary')
        .workspaceGitIgnoredPaths(
          ['helper.log', 'source.ts'],
          '/work/secondary/tree',
          'session-1',
        );
      expect(response.ignoredPaths).toEqual(['helper.log']);
      expect(response.v).toBe(1);
      expect(transportFetch).not.toHaveBeenCalled();
      expect(calls).toHaveLength(1);
      expect(calls[0]?.method).toBe('POST');
      expect(calls[0]?.url).toBe(
        'http://daemon/workspaces/%2Fwork%2Fsecondary/git/check-ignore?cwd=%2Fwork%2Fsecondary%2Ftree&sessionId=session-1',
      );
      expect(JSON.parse(calls[0]?.body as string)).toEqual({
        paths: ['helper.log', 'source.ts'],
      });
    });

    // 【補足】Git 状態のクエリ文字列を cwd / wait オプションから組み立てるか。
    it('builds Git status query strings from cwd/wait options', async () => {
      const status = {
        v: 1 as const,
        workspaceCwd: '/work/main',
        branch: 'main',
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, status));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await client.workspaceGit({ wait: true });
      await client
        .workspaceByCwd('/work/secondary')
        .workspaceGit({ cwd: '/work/secondary/wt-1' });
      await client
        .workspaceByCwd('/work/secondary')
        .workspaceGit({ cwd: '/work/secondary/wt-1', wait: true });

      expect(calls.map((call) => [call.method, call.url])).toEqual([
        ['GET', 'http://daemon/workspace/git?wait=1'],
        [
          'GET',
          'http://daemon/workspaces/%2Fwork%2Fsecondary/git?cwd=%2Fwork%2Fsecondary%2Fwt-1',
        ],
        [
          'GET',
          'http://daemon/workspaces/%2Fwork%2Fsecondary/git?cwd=%2Fwork%2Fsecondary%2Fwt-1&wait=1',
        ],
      ]);
    });

    // 【補足】差分一覧とファイル単位の差分ハンク（リネーム時の oldPath 含む）を読むか。
    it('reads Git diff list and per-file hunks (incl. rename oldPath) over REST', async () => {
      const diffList = {
        v: 1 as const,
        workspaceCwd: '/work/main',
        available: true,
        filesCount: 1,
        linesAdded: 2,
        linesRemoved: 1,
        files: [
          {
            path: 'src/new.ts',
            oldPath: 'src/old.ts',
            added: 2,
            removed: 1,
            isBinary: false,
            isUntracked: false,
            isDeleted: false,
            truncated: false,
          },
        ],
        hiddenCount: 0,
      };
      const hunks = {
        v: 1 as const,
        workspaceCwd: '/work/main',
        path: 'src/new.ts',
        available: true,
        hunks: [
          {
            oldStart: 1,
            oldLines: 1,
            newStart: 1,
            newLines: 1,
            lines: ['-a', '+b'],
          },
        ],
      };
      const { fetch, calls } = recordingFetch((req) =>
        jsonResponse(200, req.url.includes('/diff/file') ? hunks : diffList),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(client.workspaceGitDiff()).resolves.toEqual(diffList);
      // Without oldPath: no &oldPath= query segment.
      // oldPath なし: クエリに &oldPath= を付けない。
      await expect(client.workspaceGitDiffFile('src/new.ts')).resolves.toEqual(
        hunks,
      );
      // With oldPath: urlEncoded into the query for rename detection.
      // oldPath あり: リネーム検出のため URL エンコードしてクエリに含める。
      await expect(
        client.workspaceGitDiffFile('src/new.ts', 'src/old.ts'),
      ).resolves.toEqual(hunks);
      // Workspace-qualified variant routes through /workspaces/:cwd/git/diff/file.
      // ワークスペース修飾版は /workspaces/:cwd/git/diff/file を経由する。
      await expect(
        client.workspaceByCwd('/work/secondary').workspaceGitDiffFile('a.ts'),
      ).resolves.toEqual(hunks);
      expect(calls.map((call) => [call.method, call.url])).toEqual([
        ['GET', 'http://daemon/workspace/git/diff'],
        ['GET', 'http://daemon/workspace/git/diff/file?path=src%2Fnew.ts'],
        [
          'GET',
          'http://daemon/workspace/git/diff/file?path=src%2Fnew.ts&oldPath=src%2Fold.ts',
        ],
        [
          'GET',
          'http://daemon/workspaces/%2Fwork%2Fsecondary/git/diff/file?path=a.ts',
        ],
      ]);
    });

    // 【補足】diff / log / コミット詳細の URL に cwd クエリを付けるか。
    it('appends cwd query parameter to git diff, log, and commit-detail URLs', async () => {
      const ok = { v: 1 as const, workspaceCwd: '/w', available: true };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, ok));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const ws = client.workspaceByCwd('/work/main');
      const cwd = '/worktrees/feature-x';

      await ws.workspaceGitDiff(cwd);
      await ws.workspaceGitDiffFile('src/a.ts', undefined, cwd);
      await ws.workspaceGitDiffFile('src/a.ts', 'src/old.ts', cwd);
      await ws.workspaceGitLog(50, 0, cwd);
      await ws.workspaceGitLog(50, 0, cwd, undefined, {
        all: true,
        search: 'fix',
        sessionId: 'session-worktree',
      });
      await ws.workspaceGitCommitDetail('abc123', cwd);

      expect(calls.map((c) => c.url)).toEqual([
        'http://daemon/workspaces/%2Fwork%2Fmain/git/diff?cwd=%2Fworktrees%2Ffeature-x',
        'http://daemon/workspaces/%2Fwork%2Fmain/git/diff/file?path=src%2Fa.ts&cwd=%2Fworktrees%2Ffeature-x',
        'http://daemon/workspaces/%2Fwork%2Fmain/git/diff/file?path=src%2Fa.ts&oldPath=src%2Fold.ts&cwd=%2Fworktrees%2Ffeature-x',
        'http://daemon/workspaces/%2Fwork%2Fmain/git/log?limit=50&skip=0&cwd=%2Fworktrees%2Ffeature-x',
        'http://daemon/workspaces/%2Fwork%2Fmain/git/log?limit=50&skip=0&cwd=%2Fworktrees%2Ffeature-x&all=1&search=fix&sessionId=session-worktree',
        'http://daemon/workspaces/%2Fwork%2Fmain/git/log/commit?sha=abc123&cwd=%2Fworktrees%2Ffeature-x',
      ]);
    });

    // 【補足】excludeRefs を exclude クエリとして両クライアントで転送するか。
    it('forwards excludeRefs as the exclude query parameter on both clients', async () => {
      const ok = { v: 1 as const, workspaceCwd: '/w', available: true };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, ok));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await client.workspaceGitLog(50, 0, 'base..HEAD', {
        excludeRefs: ['abc123', 'def456'],
      });
      await client
        .workspaceByCwd('/work/main')
        .workspaceGitLog(50, 0, '/wt', 'base..HEAD', {
          excludeRefs: ['abc123', 'def456'],
          sessionId: 's1',
        });

      expect(calls.map((c) => c.url)).toEqual([
        'http://daemon/workspace/git/log?limit=50&skip=0&range=base..HEAD&exclude=abc123%2Cdef456',
        'http://daemon/workspaces/%2Fwork%2Fmain/git/log?limit=50&skip=0&cwd=%2Fwt&range=base..HEAD&exclude=abc123%2Cdef456&sessionId=s1',
      ]);
    });

    // 【補足】ワークスペース修飾の GitHub プルリクエスト一覧を REST で読むか。
    it('reads workspace-qualified GitHub pull requests over REST', async () => {
      const list = {
        v: 1 as const,
        workspaceCwd: '/work/secondary',
        available: true,
        pullRequests: [
          {
            number: 42,
            title: 'Add a thing',
            url: 'https://github.com/o/r/pull/42',
            author: 'octocat',
            headRefName: 'feat/thing',
            state: 'open' as const,
            reviewDecision: 'approved' as const,
            checks: 'passing' as const,
            updatedAt: 1_800_000_000,
          },
        ],
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, list));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.workspaceByCwd('/work/secondary').workspaceGitHubPullRequests(),
      ).resolves.toEqual(list);
      expect(calls.map((call) => [call.method, call.url])).toEqual([
        ['GET', 'http://daemon/workspaces/%2Fwork%2Fsecondary/github/prs'],
      ]);
    });

    // 【補足】PR の変更ファイル一覧を cwd と sessionId 付きで取得するか。
    it('fetches a PR file list over REST with cwd and sessionId', async () => {
      const files = {
        v: 1 as const,
        workspaceCwd: '/work/secondary',
        available: true,
        files: [{ path: 'src/a.ts', additions: 10, deletions: 2 }],
        hiddenCount: 0,
        additions: 10,
        deletions: 2,
        headSha: 'abc1234',
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, files));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client
          .workspaceByCwd('/work/secondary')
          .workspaceGitHubPullRequestFiles(42, '/work/secondary', 'sess-1'),
      ).resolves.toEqual(files);
      expect(calls.map((call) => [call.method, call.url])).toEqual([
        [
          'GET',
          'http://daemon/workspaces/%2Fwork%2Fsecondary/github/prs/42/files?cwd=%2Fwork%2Fsecondary&sessionId=sess-1',
        ],
      ]);
    });

    // 【補足】セッションに紐付いた PR のリポジトリ（owner/repo）をクエリで渡すか。
    it('forwards the bound PR repo slug as a query parameter', async () => {
      const files = {
        v: 1 as const,
        workspaceCwd: '/work/secondary',
        available: true,
        files: [],
        hiddenCount: 0,
        additions: 0,
        deletions: 0,
        headSha: '',
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, files));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await client
        .workspaceByCwd('/work/secondary')
        .workspaceGitHubPullRequestFiles(
          42,
          '/work/secondary',
          'sess-1',
          'o/r',
        );

      expect(calls.map((call) => [call.method, call.url])).toEqual([
        [
          'GET',
          'http://daemon/workspaces/%2Fwork%2Fsecondary/github/prs/42/files?cwd=%2Fwork%2Fsecondary&sessionId=sess-1&repo=o%2Fr',
        ],
      ]);
    });

    // 【補足】repo が空文字なら送らず、ルート側にローカル（cwd の Git）で PR を解決させるか。
    it('omits an empty repo slug so the route resolves the PR locally', async () => {
      // An empty repo means "not supplied"; forwarding `repo=` would hand the
      // route a supplied-but-empty value it must reject with 400.
      //
      // 日本語
      // 空の repo は「指定なし」を意味する。`repo=` を送ると、ルートは「指定されたが空」という値を受け取り、
      // 400 で拒否しなければならなくなる。
      const files = {
        v: 1 as const,
        workspaceCwd: '/work/secondary',
        available: true,
        files: [],
        hiddenCount: 0,
        additions: 0,
        deletions: 0,
        headSha: '',
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, files));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await client
        .workspaceByCwd('/work/secondary')
        .workspaceGitHubPullRequestFiles(42, '/work/secondary', 'sess-1', '');

      expect(calls.map((call) => [call.method, call.url])).toEqual([
        [
          'GET',
          'http://daemon/workspaces/%2Fwork%2Fsecondary/github/prs/42/files?cwd=%2Fwork%2Fsecondary&sessionId=sess-1',
        ],
      ]);
    });

    // 【補足】Git の変更系操作（commit・worktree 削除など）と GitHub 作成系メソッドの送り先を確認。
    it('routes the git mutation and GitHub create methods over REST', async () => {
      const ok = { v: 1 as const, workspaceCwd: '/work/secondary' };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, ok));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const ws = client.workspaceByCwd('/work/secondary');

      await ws.workspaceGitBranches();
      await ws.workspaceGitCheckout('feat/thing');
      await ws.workspaceGitCreateBranch('feat/new', 'main');
      await ws.workspaceGitPush({ setUpstream: true, force: false });
      await ws.workspaceGitPull({ rebase: true });
      await ws.workspaceGitCommit('fix: thing', { all: true });
      await ws.workspaceGitHubCreatePullRequest({
        title: 'Add a thing',
        body: 'body text',
        base: 'main',
      });
      await ws.workspaceGitHubDefaultBranch();
      await ws.workspaceGitWorktrees();
      await ws.workspaceGitWorktreeStatus('/work/secondary/.qwen/wt');
      await ws.workspaceGitRemoveWorktree('/work/secondary/.qwen/wt', {
        force: true,
      });

      const base = 'http://daemon/workspaces/%2Fwork%2Fsecondary';
      expect(calls.map((c) => [c.method, c.url])).toEqual([
        ['GET', `${base}/git/branches`],
        ['POST', `${base}/git/checkout`],
        ['POST', `${base}/git/branch`],
        ['POST', `${base}/git/push`],
        ['POST', `${base}/git/pull`],
        ['POST', `${base}/git/commit`],
        ['POST', `${base}/github/prs/create`],
        ['GET', `${base}/github/default-branch`],
        ['GET', `${base}/git/worktrees`],
        [
          'GET',
          `${base}/git/worktrees/status?path=%2Fwork%2Fsecondary%2F.qwen%2Fwt`,
        ],
        ['POST', `${base}/git/worktrees/remove`],
      ]);
      // The destructive one carries the path it was asked for and the force
      // flag the second click adds.
      //
      // 日本語
      // 破壊的な操作（worktree 削除）は、要求されたパスと、2 回目のクリック（確認）で付く force フラグを運ぶ。
      expect(JSON.parse(calls[10]!.body!)).toEqual({
        path: '/work/secondary/.qwen/wt',
        force: true,
      });
      expect(JSON.parse(calls[1]!.body!)).toEqual({ ref: 'feat/thing' });
      expect(JSON.parse(calls[2]!.body!)).toEqual({
        name: 'feat/new',
        startPoint: 'main',
      });
      expect(JSON.parse(calls[3]!.body!)).toEqual({
        setUpstream: true,
        force: false,
      });
      expect(JSON.parse(calls[4]!.body!)).toEqual({ rebase: true });
      expect(JSON.parse(calls[5]!.body!)).toEqual({
        message: 'fix: thing',
        all: true,
      });
      expect(JSON.parse(calls[6]!.body!)).toEqual({
        title: 'Add a thing',
        body: 'body text',
        base: 'main',
      });
    });

    // 【補足】Git リモート（remote）の一覧・追加・削除の送り先を確認。
    it('routes the git remotes methods over REST', async () => {
      const remotes = {
        v: 1 as const,
        workspaceCwd: '/work/secondary',
        available: true,
        remotes: [
          {
            name: 'origin',
            fetchUrl: 'https://example.com/o/r.git',
            pushUrl: 'https://example.com/o/r.git',
          },
        ],
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, remotes));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const ws = client.workspaceByCwd('/work/secondary');

      await ws.workspaceGitRemotes();
      await ws.workspaceGitRemoteAdd('origin', 'https://example.com/o/r.git');
      await ws.workspaceGitRemoteRemove('origin');

      const base = 'http://daemon/workspaces/%2Fwork%2Fsecondary';
      expect(calls.map((c) => [c.method, c.url])).toEqual([
        ['GET', `${base}/git/remotes`],
        ['POST', `${base}/git/remote`],
        ['POST', `${base}/git/remote/remove`],
      ]);
      expect(JSON.parse(calls[1]!.body!)).toEqual({
        name: 'origin',
        url: 'https://example.com/o/r.git',
      });
      expect(JSON.parse(calls[2]!.body!)).toEqual({ name: 'origin' });
    });

    // 【補足】リモート削除で呼び出しごとのタイムアウトが効くか。
    it('applies an explicit per-call timeout on git remote remove', async () => {
      // The third argument reaches fetchWithTimeout: a 5ms per-call
      // budget aborts a stalling request fast, while the client-wide
      // default (30s) would still be pending at the barrier. The fetch
      // double honors the abort signal the way real fetch does.
      //
      // 日本語
      // 第 3 引数は fetchWithTimeout に届く: 呼び出しごとの 5ms 予算は止まったリクエストを素早く中断するが、
      // クライアント全体の既定値（30 秒）だとバリア（確認時点）でもまだ保留中のはず。
      // fetch のテストダブルは本物の fetch と同じように中断シグナルに従う。
      const fetch = vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(init.signal?.reason ?? new Error('aborted')),
            );
          }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const ws = client.workspaceByCwd('/work/secondary');

      const outcome = await Promise.race([
        ws.workspaceGitRemoteRemove('origin', undefined, 5).then(
          () => 'resolved',
          () => 'aborted',
        ),
        new Promise<string>((resolve) =>
          setTimeout(() => resolve('pending'), 1_000),
        ),
      ]);
      expect(outcome).toBe('aborted');
    });

    // 【補足】リモート追加でも呼び出しごとのタイムアウトが効くか。
    it('applies an explicit per-call timeout on git remote add', async () => {
      const fetch = vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(init.signal?.reason ?? new Error('aborted')),
            );
          }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const ws = client.workspaceByCwd('/work/secondary');

      const outcome = await Promise.race([
        ws
          .workspaceGitRemoteAdd(
            'origin',
            'https://example.com/o/r.git',
            undefined,
            5,
          )
          .then(
            () => 'resolved',
            () => 'aborted',
          ),
        new Promise<string>((resolve) =>
          setTimeout(() => resolve('pending'), 1_000),
        ),
      ]);
      expect(outcome).toBe('aborted');
    });

    // 【補足】Git リモート系メソッドが cwd をクエリで渡すか。
    it('passes cwd as a query parameter on the git remotes methods', async () => {
      const ok = { v: 1 as const, workspaceCwd: '/work/secondary' };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, ok));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const ws = client.workspaceByCwd('/work/secondary');
      const cwd = '/work/secondary/packages/app';

      await ws.workspaceGitRemotes(cwd);
      await ws.workspaceGitRemoteAdd('origin', 'https://x/o.git', cwd);
      await ws.workspaceGitRemoteRemove('origin', cwd);

      const base = 'http://daemon/workspaces/%2Fwork%2Fsecondary';
      const enc = encodeURIComponent(cwd);
      expect(calls.map((c) => [c.method, c.url])).toEqual([
        ['GET', `${base}/git/remotes?cwd=${enc}`],
        ['POST', `${base}/git/remote?cwd=${enc}`],
        ['POST', `${base}/git/remote/remove?cwd=${enc}`],
      ]);
    });

    // 【補足】Git 変更系メソッドが cwd をクエリで渡すか。
    it('passes cwd as a query parameter on git mutation methods', async () => {
      const ok = { v: 1 as const, workspaceCwd: '/work/secondary' };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, ok));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const ws = client.workspaceByCwd('/work/secondary');
      const cwd = '/work/secondary/packages/app';

      await ws.workspaceGitBranches(cwd);
      await ws.workspaceGitCheckout('feat/thing', cwd);
      await ws.workspaceGitCreateBranch('feat/new', 'main', cwd);
      await ws.workspaceGitPush({ setUpstream: true }, cwd);
      await ws.workspaceGitPull({ rebase: true }, cwd);
      await ws.workspaceGitCommit('fix: thing', { all: true }, cwd);
      await ws.workspaceGitHubCreatePullRequest({ title: 'Add thing' }, cwd);

      const base = 'http://daemon/workspaces/%2Fwork%2Fsecondary';
      const enc = encodeURIComponent(cwd);
      expect(calls.map((c) => [c.method, c.url])).toEqual([
        ['GET', `${base}/git/branches?cwd=${enc}`],
        ['POST', `${base}/git/checkout?cwd=${enc}`],
        ['POST', `${base}/git/branch?cwd=${enc}`],
        ['POST', `${base}/git/push?cwd=${enc}`],
        ['POST', `${base}/git/pull?cwd=${enc}`],
        ['POST', `${base}/git/commit?cwd=${enc}`],
        ['POST', `${base}/github/prs/create?cwd=${enc}`],
      ]);
    });

    // 【補足】管理対象 worktree の cwd を使う場合、sessionId もクエリに付けて紐付けるか。
    it('binds a managed worktree cwd to its session id', async () => {
      const ok = { v: 1 as const, workspaceCwd: '/work/secondary' };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, ok));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const ws = client.workspaceByCwd('/work/secondary');
      const cwd = '/repo/.qwen/worktrees/branch-a';
      const sessionId = 'session-a';

      await ws.workspaceGit({ cwd, sessionId });
      await ws.workspaceGitDiff(cwd, sessionId);
      await ws.workspaceGitCommit('fix: thing', { all: true }, cwd, sessionId);

      expect(calls.map((call) => call.url)).toEqual([
        `http://daemon/workspaces/%2Fwork%2Fsecondary/git?cwd=${encodeURIComponent(cwd)}&sessionId=session-a`,
        `http://daemon/workspaces/%2Fwork%2Fsecondary/git/diff?cwd=${encodeURIComponent(cwd)}&sessionId=session-a`,
        `http://daemon/workspaces/%2Fwork%2Fsecondary/git/commit?cwd=${encodeURIComponent(cwd)}&sessionId=session-a`,
      ]);
    });

    // 【補足】git pull は時間がかかるので、呼び出しごとのタイムアウトでクライアント既定値より長く待てるか。
    it('lets workspaceGitPull outsize the client default fetch timeout', async () => {
      let resolveResponse: ((value: Response) => void) | undefined;
      const slowFetch = vi.fn(
        (_input: RequestInfo | URL, init?: { signal?: AbortSignal | null }) =>
          new Promise<Response>((resolve, reject) => {
            resolveResponse = resolve;
            init?.signal?.addEventListener('abort', () => {
              reject(
                init.signal!.reason ??
                  new DOMException('aborted', 'AbortError'),
              );
            });
          }),
      );
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch: slowFetch as unknown as typeof globalThis.fetch,
        fetchTimeoutMs: 1,
      });

      // The stash/force flows chain several git commands server-side; the
      // per-call timeout must override the 1ms client budget and the option
      // must stay out of the JSON body sent to the route.
      //
      // 日本語
      // stash / force の流れではサーバー側で複数の git コマンドを連鎖実行する。呼び出しごとのタイムアウトは
      // クライアントの 1ms 予算を上書きしなければならず、このオプションはルートに送る JSON ボディに
      // 含めてはならない（クライアント内部の設定値なので）。
      const inflight = client.workspaceGitPull({ stash: true }, 1_000);
      setTimeout(() => {
        resolveResponse?.(jsonResponse(200, { success: true, output: '' }));
      }, 5);

      await expect(inflight).resolves.toEqual({ success: true, output: '' });
      const call = slowFetch.mock.calls[0]!;
      expect(JSON.parse(String((call[1] as RequestInit).body))).toEqual({
        stash: true,
      });
    });

    // 【補足】ワークスペース修飾ルートでも pull のタイムアウトが転送されるか。
    it('forwards the per-call pull timeout on the workspace-qualified route', async () => {
      let resolveResponse: ((value: Response) => void) | undefined;
      const slowFetch = vi.fn(
        (_input: RequestInfo | URL, init?: { signal?: AbortSignal | null }) =>
          new Promise<Response>((resolve, reject) => {
            resolveResponse = resolve;
            init?.signal?.addEventListener('abort', () => {
              reject(
                init.signal!.reason ??
                  new DOMException('aborted', 'AbortError'),
              );
            });
          }),
      );
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch: slowFetch as unknown as typeof globalThis.fetch,
        fetchTimeoutMs: 1,
      });
      const cwd = '/work/secondary/packages/app';

      const inflight = client
        .workspaceByCwd('/work/secondary')
        .workspaceGitPull({ force: true }, cwd, undefined, 1_000);
      setTimeout(() => {
        resolveResponse?.(jsonResponse(200, { success: true, output: '' }));
      }, 5);

      await expect(inflight).resolves.toEqual({ success: true, output: '' });
      const call = slowFetch.mock.calls[0]!;
      expect(String(call[0])).toBe(
        `http://daemon/workspaces/%2Fwork%2Fsecondary/git/pull?cwd=${encodeURIComponent(cwd)}`,
      );
    });

    // 【補足】checkout の競合解決オプションを両ルートでボディに入れるか。
    it('sends checkout resolution options in the body on both routes', async () => {
      const ok = {
        branch: 'feat/thing',
        detached: false,
        stashSha: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0',
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, ok));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.workspaceGitCheckout('feat/thing', { stash: true }),
      ).resolves.toEqual(ok);
      await client
        .workspaceByCwd('/work/secondary')
        .workspaceGitCheckout('feat/thing', '/work/secondary', 'session-a', {
          force: true,
        });

      expect(String(calls[0]!.url)).toBe(
        'http://daemon/workspace/git/checkout',
      );
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        ref: 'feat/thing',
        stash: true,
      });
      expect(String(calls[1]!.url)).toBe(
        'http://daemon/workspaces/%2Fwork%2Fsecondary/git/checkout?cwd=%2Fwork%2Fsecondary&sessionId=session-a',
      );
      expect(JSON.parse(calls[1]!.body!)).toEqual({
        ref: 'feat/thing',
        force: true,
      });
    });

    // 【補足】checkout もクライアント既定タイムアウトより長く待てるか。
    it('lets workspaceGitCheckout outsize the client default fetch timeout', async () => {
      let resolveResponse: ((value: Response) => void) | undefined;
      const slowFetch = vi.fn(
        (_input: RequestInfo | URL, init?: { signal?: AbortSignal | null }) =>
          new Promise<Response>((resolve, reject) => {
            resolveResponse = resolve;
            init?.signal?.addEventListener('abort', () => {
              reject(
                init.signal!.reason ??
                  new DOMException('aborted', 'AbortError'),
              );
            });
          }),
      );
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch: slowFetch as unknown as typeof globalThis.fetch,
        fetchTimeoutMs: 1,
      });

      const inflight = client.workspaceGitCheckout(
        'feat/thing',
        { stash: true },
        1_000,
      );
      setTimeout(() => {
        resolveResponse?.(
          jsonResponse(200, { branch: 'feat/thing', detached: false }),
        );
      }, 5);

      await expect(inflight).resolves.toEqual({
        branch: 'feat/thing',
        detached: false,
      });
      const call = slowFetch.mock.calls[0]!;
      expect(JSON.parse(String((call[1] as RequestInit).body))).toEqual({
        ref: 'feat/thing',
        stash: true,
      });
    });

    // 【補足】ワークスペース修飾ルートでも checkout のタイムアウトが転送されるか。
    it('forwards the per-call checkout timeout on the workspace-qualified route', async () => {
      let resolveResponse: ((value: Response) => void) | undefined;
      const slowFetch = vi.fn(
        (_input: RequestInfo | URL, init?: { signal?: AbortSignal | null }) =>
          new Promise<Response>((resolve, reject) => {
            resolveResponse = resolve;
            init?.signal?.addEventListener('abort', () => {
              reject(
                init.signal!.reason ??
                  new DOMException('aborted', 'AbortError'),
              );
            });
          }),
      );
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch: slowFetch as unknown as typeof globalThis.fetch,
        fetchTimeoutMs: 1,
      });
      const cwd = '/work/secondary/packages/app';

      const inflight = client
        .workspaceByCwd('/work/secondary')
        .workspaceGitCheckout(
          'feat/thing',
          cwd,
          undefined,
          { force: true },
          1_000,
        );
      setTimeout(() => {
        resolveResponse?.(
          jsonResponse(200, { branch: 'feat/thing', detached: false }),
        );
      }, 5);

      await expect(inflight).resolves.toEqual({
        branch: 'feat/thing',
        detached: false,
      });
      const call = slowFetch.mock.calls[0]!;
      expect(String(call[0])).toBe(
        `http://daemon/workspaces/%2Fwork%2Fsecondary/git/checkout?cwd=${encodeURIComponent(cwd)}`,
      );
    });

    // 【補足】ACP の事前起動（preheat）はクライアント既定タイムアウトより長く待てるか。
    it('lets ACP preheat wait longer than the client default timeout', async () => {
      let resolveResponse: ((value: Response) => void) | undefined;
      const slowFetch = vi.fn(
        (_input: RequestInfo | URL, init?: { signal?: AbortSignal | null }) =>
          new Promise<Response>((resolve, reject) => {
            resolveResponse = resolve;
            init?.signal?.addEventListener('abort', () => {
              reject(
                init.signal!.reason ??
                  new DOMException('aborted', 'AbortError'),
              );
            });
          }),
      );
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch: slowFetch as unknown as typeof globalThis.fetch,
        fetchTimeoutMs: 1,
      });

      const inflight = client.workspaceAcpPreheat(50);
      setTimeout(() => {
        resolveResponse?.(
          jsonResponse(200, {
            ready: true,
            channelLive: true,
            durationMs: 5,
          }),
        );
      }, 5);

      await expect(inflight).resolves.toMatchObject({
        ready: true,
        channelLive: true,
      });
    });

    // 【補足】ランタイム確保（ensure runtime）のタイムアウトが「サーバー期限 + クライアント余裕（headroom）」か。
    // クライアントがサーバーより先に諦めると、サーバーの構造化エラーを受け取れなくなるため。
    it.each([
      ['primary', (client: DaemonClient) => client.ensureWorkspaceRuntime()],
      [
        'qualified',
        (client: DaemonClient) =>
          client.workspaceByCwd('/work/secondary').ensureRuntime(),
      ],
    ] as const)(
      'gives %s runtime ensure the server deadline plus client headroom',
      async (_label, ensureRuntime) => {
        vi.useFakeTimers();
        try {
          let requestSignal: AbortSignal | null | undefined;
          const slowFetch = vi.fn(
            (
              _input: RequestInfo | URL,
              init?: { signal?: AbortSignal | null },
            ) =>
              new Promise<Response>((_resolve, reject) => {
                requestSignal = init?.signal;
                init?.signal?.addEventListener('abort', () => {
                  reject(
                    init.signal!.reason ??
                      new DOMException('aborted', 'AbortError'),
                  );
                });
              }),
          );
          const client = new DaemonClient({
            baseUrl: 'http://daemon',
            fetch: slowFetch as unknown as typeof globalThis.fetch,
            fetchTimeoutMs: 1,
          });

          const outcome = ensureRuntime(client).catch(
            (error: unknown) => error,
          );
          await vi.advanceTimersByTimeAsync(61_999);
          expect(requestSignal?.aborted).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
          expect(await outcome).toMatchObject({ name: 'TimeoutError' });
        } finally {
          vi.useRealTimers();
        }
      },
    );

    // 【補足】`/workspace/preflight`（起動前チェック結果）をそのまま返すか。
    it('GETs /workspace/preflight and returns the preflight envelope unchanged', async () => {
      const preflight: DaemonWorkspacePreflightStatus = {
        v: 1,
        workspaceCwd: '/work/a',
        initialized: true,
        acpChannelLive: false,
        cells: [
          {
            kind: 'node_version',
            status: 'ok',
            locality: 'daemon',
            detail: { version: '22.4.0', required: '>=22' },
          },
          {
            kind: 'auth',
            status: 'not_started',
            locality: 'acp',
            hint: 'spawn a session to populate',
          },
        ],
      };
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, preflight),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(client.workspacePreflight()).resolves.toEqual(preflight);
      expect(calls.map((c) => [c.method, c.url])).toEqual([
        ['GET', 'http://daemon/workspace/preflight'],
      ]);
    });

    // 【補足】`/workspace/env`（環境情報）をそのまま返すか。
    it('GETs /workspace/env and returns the env envelope unchanged', async () => {
      const env: DaemonWorkspaceEnvStatus = {
        v: 1,
        workspaceCwd: '/work/a',
        initialized: true,
        acpChannelLive: false,
        cells: [
          { kind: 'runtime', name: 'node', status: 'ok', value: '22.4.0' },
          {
            kind: 'env_var',
            name: 'OPENAI_API_KEY',
            status: 'ok',
            present: true,
          },
        ],
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, env));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(client.workspaceEnv()).resolves.toEqual(env);
      expect(calls.map((c) => [c.method, c.url])).toEqual([
        ['GET', 'http://daemon/workspace/env'],
      ]);
    });

    // 【補足】MCP サーバー名を URL エンコードしてツール一覧を取得するか。
    it('GETs /workspace/mcp/:server/tools with URL encoding', async () => {
      const toolsStatus = {
        v: 1,
        serverName: 'my server',
        tools: [{ name: 'tool-a', description: 'A tool' }],
      };
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, toolsStatus),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(client.workspaceMcpTools('my server')).resolves.toEqual(
        toolsStatus,
      );
      expect(calls.map((c) => [c.method, c.url])).toEqual([
        ['GET', 'http://daemon/workspace/mcp/my%20server/tools'],
      ]);
    });

    // 【補足】MCP サーバー名を URL エンコードしてリソース一覧を取得するか。
    it('GETs /workspace/mcp/:server/resources with URL encoding', async () => {
      const resourcesStatus = {
        v: 1,
        serverName: 'my server',
        resources: [{ uri: 'file:///intro.md', name: 'Intro' }],
      };
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, resourcesStatus),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(client.workspaceMcpResources('my server')).resolves.toEqual(
        resourcesStatus,
      );
      expect(calls.map((c) => [c.method, c.url])).toEqual([
        ['GET', 'http://daemon/workspace/mcp/my%20server/resources'],
      ]);
    });

    // 【補足】`/workspace/tools`（利用可能ツール一覧）を取得するか。
    it('GETs /workspace/tools and returns the tools envelope', async () => {
      const toolsStatus = {
        v: 1,
        workspaceCwd: '/work/a',
        initialized: true,
        acpChannelLive: false,
        tools: [{ name: 'Bash', enabled: true }],
      };
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, toolsStatus),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(client.workspaceTools()).resolves.toEqual(toolsStatus);
      expect(calls.map((c) => [c.method, c.url])).toEqual([
        ['GET', 'http://daemon/workspace/tools'],
      ]);
    });

    // 【補足】保存済みワークフロー定義を ID エンコード付きで取得するか。
    it('GETs a saved workflow definition with encoded ids', async () => {
      const status = {
        v: 1 as const,
        sessionId: 'with/slash',
        name: 'deep review',
        workflow: {
          v: 1 as const,
          sessionId: 'with/slash',
          name: 'deep review',
          source: 'project' as const,
          scriptPath: '/work/a/.qwen/workflows/deep review.js',
          script: 'export const meta = { name: "deep review" }',
          meta: null,
          metaError: 'missing description',
        },
      };
      const { fetch, calls } = recordingFetch((req) =>
        req.url.endsWith('/session/with%2Fslash/saved-workflows/deep%20review')
          ? jsonResponse(200, status)
          : jsonResponse(500, { error: `unexpected ${req.url}` }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.sessionSavedWorkflow('with/slash', 'deep review', 'client-1'),
      ).resolves.toEqual(status);
      expect(calls.map((c) => [c.method, c.url])).toEqual([
        [
          'GET',
          'http://daemon/session/with%2Fslash/saved-workflows/deep%20review',
        ],
      ]);
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    });

    // 【補足】セッション単位の状態ルート（context・LSP・tasks 等）がセッション ID をエンコードして呼ぶか。
    it('GETs session status routes with encoded session ids', async () => {
      const context: DaemonSessionContextStatus = {
        v: 1,
        sessionId: 'with/slash',
        workspaceCwd: '/work/a',
        state: { models: { currentModelId: 'qwen3' } },
      };
      const supportedCommands: DaemonSessionSupportedCommandsStatus = {
        v: 1,
        sessionId: 'with/slash',
        availableCommands: [
          {
            name: 'init',
            description: 'Initialize',
            input: null,
          },
        ],
        availableSkills: ['review'],
      };
      const tasks: DaemonSessionTasksStatus = {
        v: 1,
        sessionId: 'with/slash',
        now: 1_700_000_000_000,
        tasks: [],
      };
      const runtime: DaemonSessionTaskRuntimeStatus = {
        v: 1,
        sessionId: 'with/slash',
        taskId: 'bg_1',
        runtime: {
          memoryBytes: 2048,
          outputBytes: 4096,
          outputModifiedAt: 1_700_000_000_000,
          outputTail: 'ready',
          outputTailTruncated: false,
        },
      };
      const lsp: DaemonSessionLspStatus = {
        v: 1,
        sessionId: 'with/slash',
        workspaceCwd: '/work/a',
        enabled: true,
        configuredServers: 1,
        readyServers: 1,
        failedServers: 0,
        inProgressServers: 0,
        notStartedServers: 0,
        servers: [
          {
            name: 'typescript',
            status: 'READY',
            languages: ['typescript'],
            transport: 'stdio',
            command: 'typescript-language-server',
          },
        ],
      };
      const resources: DaemonSessionResourcesStatus = {
        v: 1,
        sessionId: 'with/slash',
        workspaceCwd: '/work/a',
        skills: {
          v: 1,
          workspaceCwd: '/work/a',
          initialized: true,
          skills: [],
        },
        mcp: {
          v: 1,
          workspaceCwd: '/work/a',
          initialized: true,
          servers: [],
        },
      };
      const { fetch, calls } = recordingFetch((req) => {
        if (req.url.endsWith('/session/with%2Fslash/context')) {
          return jsonResponse(200, context);
        }
        if (req.url.endsWith('/session/with%2Fslash/supported-commands')) {
          return jsonResponse(200, supportedCommands);
        }
        if (req.url.endsWith('/session/with%2Fslash/tasks')) {
          return jsonResponse(200, tasks);
        }
        if (
          req.url.endsWith('/session/with%2Fslash/tasks?includeWorkflows=true')
        ) {
          return jsonResponse(200, tasks);
        }
        if (req.url.endsWith('/session/with%2Fslash/tasks/bg_1/runtime')) {
          return jsonResponse(200, runtime);
        }
        if (req.url.endsWith('/session/with%2Fslash/lsp')) {
          return jsonResponse(200, lsp);
        }
        if (req.url.endsWith('/session/with%2Fslash/resources')) {
          return jsonResponse(200, resources);
        }
        return jsonResponse(500, { error: `unexpected ${req.url}` });
      });
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.sessionContext('with/slash', 'client-1'),
      ).resolves.toEqual(context);
      await expect(
        client.sessionSupportedCommands('with/slash', 'client-1'),
      ).resolves.toEqual(supportedCommands);
      await expect(
        client.sessionTasks('with/slash', 'client-1'),
      ).resolves.toEqual(tasks);
      await expect(
        client.sessionTaskRuntime('with/slash', 'bg_1', 'client-1'),
      ).resolves.toEqual(runtime);
      await expect(
        client.sessionWorkflowTasks('with/slash', 'client-1'),
      ).resolves.toEqual(tasks);
      await expect(
        client.sessionLspStatus('with/slash', 'client-1'),
      ).resolves.toEqual(lsp);
      await expect(
        client.sessionResources('with/slash', 'client-1'),
      ).resolves.toEqual(resources);
      expect(calls.map((c) => [c.method, c.url])).toEqual([
        ['GET', 'http://daemon/session/with%2Fslash/context'],
        ['GET', 'http://daemon/session/with%2Fslash/supported-commands'],
        ['GET', 'http://daemon/session/with%2Fslash/tasks'],
        ['GET', 'http://daemon/session/with%2Fslash/tasks/bg_1/runtime'],
        [
          'GET',
          'http://daemon/session/with%2Fslash/tasks?includeWorkflows=true',
        ],
        ['GET', 'http://daemon/session/with%2Fslash/lsp'],
        ['GET', 'http://daemon/session/with%2Fslash/resources'],
      ]);
      expect(calls.map((c) => c.headers['x-qwen-client-id'])).toEqual([
        'client-1',
        'client-1',
        'client-1',
        'client-1',
        'client-1',
        'client-1',
        'client-1',
      ]);
    });

    // 【補足】セッションのエージェント一覧・トレース・添付ファイル取得で、クライアント ID と中断が伝わるか。
    it('GETs session agents, trace, and attachments with identity and cancellation', async () => {
      const controller = new AbortController();
      const { signal } = controller;
      const agents: DaemonSessionAgentsStatus = {
        v: 1,
        sessionId: 'with/slash',
        now: 0,
        tasks: [],
      };
      const { fetch, calls } = recordingFetch((req) => {
        if (req.url.endsWith('/agents')) {
          return jsonResponse(200, agents);
        }
        if (req.url.includes('/agent-trace')) {
          return jsonResponse(200, {
            v: 1,
            sessionId: 'with/slash',
            nodes: [],
            rootAgentIds: [],
            warnings: [],
          });
        }
        return jsonResponse(200, { attachments: [] });
      });
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.sessionAgents('with/slash', 'client-1', signal),
      ).resolves.toMatchObject({ sessionId: 'with/slash', tasks: [] });
      await expect(
        client.sessionAgentTrace('with/slash', {
          rootAgentId: 'root-1',
          clientId: 'client-1',
          signal,
        }),
      ).resolves.toMatchObject({ sessionId: 'with/slash', nodes: [] });
      await expect(
        client.listSessionAttachments('with/slash', {
          clientId: 'client-1',
          signal,
        }),
      ).resolves.toEqual([]);
      expect(calls.map((call) => call.url)).toEqual([
        'http://daemon/session/with%2Fslash/agents',
        'http://daemon/session/with%2Fslash/agent-trace?rootAgentId=root-1',
        'http://daemon/session/with%2Fslash/attachments',
      ]);
      controller.abort();
      expect(calls.every((call) => call.signal?.aborted)).toBe(true);
      expect(
        calls.every((call) => call.headers['x-qwen-client-id'] === 'client-1'),
      ).toBe(true);

      const relativeClient = new DaemonClient({ baseUrl: '/proxy', fetch });
      await relativeClient.sessionAgentTrace('with/slash', {
        rootAgentId: 'root-1',
      });
      expect(calls.at(-1)?.url).toBe(
        '/proxy/session/with%2Fslash/agent-trace?rootAgentId=root-1',
      );
    });
  });

  // 【補足】`workspaceProviders()`（モデルプロバイダー一覧）の「実行中リクエストの重複排除（in-flight dedup）」のテスト。
  // 同時に複数の呼び出し元が同じ情報を要求したとき、HTTP リクエストを 1 本にまとめて Promise を共有する。
  // `deferredJson()` は応答タイミングをテスト側から制御できる遅延 Promise（Java の CompletableFuture に相当）。
  describe('workspaceProviders in-flight dedup', () => {
    const providersBody: DaemonWorkspaceProvidersStatus = {
      v: 1,
      workspaceCwd: '/work/a',
      initialized: true,
      providers: [],
    };

    function deferredJson() {
      let resolveBody!: (body: unknown) => void;
      let rejectWith!: (reason?: unknown) => void;
      const response = new Promise<Response>((resolve, reject) => {
        resolveBody = (body) => resolve(jsonResponse(200, body));
        rejectWith = reject;
      });
      return {
        response,
        resolveBody,
        rejectWith,
      };
    }

    // 【補足】ルートクライアントからの同時呼び出しが 1 リクエストを共有するか。
    it('shares one request between concurrent root callers', async () => {
      const deferred = deferredJson();
      const { fetch, calls } = recordingFetch(() => deferred.response);
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const first = client.workspaceProviders();
      const second = client.workspaceProviders();
      expect(calls.map((call) => call.url)).toEqual([
        'http://daemon/workspace/providers',
      ]);

      deferred.resolveBody(providersBody);
      await expect(first).resolves.toEqual(providersBody);
      await expect(second).resolves.toEqual(providersBody);
      expect(calls).toHaveLength(1);
    });

    // 【補足】ワークスペース修飾クライアントからの同時呼び出しも 1 リクエストを共有するか。
    it('shares one request between concurrent workspace-scoped callers', async () => {
      const deferred = deferredJson();
      const { fetch, calls } = recordingFetch(() => deferred.response);
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const first = client.workspaceByCwd('/repo/a').workspaceProviders();
      const second = client.workspaceByCwd('/repo/a').workspaceProviders();
      expect(calls.map((call) => call.url)).toEqual([
        'http://daemon/workspaces/%2Frepo%2Fa/providers',
      ]);

      deferred.resolveBody(providersBody);
      await expect(first).resolves.toEqual(providersBody);
      await expect(second).resolves.toEqual(providersBody);
      expect(calls).toHaveLength(1);
    });

    // 【補足】失敗時のエラーに自分のルート名（ラベル）を含めるか。
    it('reports its own route label when the read fails', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(500, { error: 'boom' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(client.workspaceProviders()).rejects.toThrow(
        'GET /workspace/providers',
      );
      await expect(
        client.workspaceByCwd('/repo/a').workspaceProviders(),
      ).rejects.toThrow('GET /workspaces/:workspace/providers');
    });

    // 【補足】dispose をまたいで実行中リクエストを共有しないか。
    it('does not share an in-flight read across disposal', async () => {
      const never = new Promise<Response>(() => {});
      const { fetch, calls } = recordingFetch(() => never);
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      void client.workspaceProviders();
      client.dispose();
      await expect(client.workspaceProviders()).rejects.toMatchObject({
        name: 'DaemonTransportClosedError',
      });
      expect(calls).toHaveLength(1);
    });

    // 【補足】タイムアウト無効時は重複排除しない（永久に終わらない Promise を共有し続けないため）。
    it('skips dedup when the fetch timeout is disabled', async () => {
      const never = new Promise<Response>(() => {});
      const { fetch, calls } = recordingFetch(() => never);
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        fetchTimeoutMs: 0,
      });

      void client.workspaceProviders();
      void client.workspaceProviders();
      expect(calls).toHaveLength(2);
    });

    // 【補足】共有 Promise が完了した後の呼び出しは新しいリクエストを送るか（キャッシュではない）。
    it('issues a fresh request once the shared promise settles', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, providersBody),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await client.workspaceProviders();
      await client.workspaceProviders();
      expect(calls).toHaveLength(2);
    });

    // 【補足】ルートとワークスペース修飾の読み取りを同一視しないか。
    it('never aliases root and workspace-scoped reads', async () => {
      const { fetch, calls } = recordingFetch((req) =>
        jsonResponse(200, { ...providersBody, workspaceCwd: req.url }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const [root, scoped] = await Promise.all([
        client.workspaceProviders(),
        client.workspaceByCwd('/repo/a').workspaceProviders(),
      ]);
      expect(calls.map((call) => call.url)).toEqual([
        'http://daemon/workspace/providers',
        'http://daemon/workspaces/%2Frepo%2Fa/providers',
      ]);
      expect(root.workspaceCwd).toBe('http://daemon/workspace/providers');
      expect(scoped.workspaceCwd).toBe(
        'http://daemon/workspaces/%2Frepo%2Fa/providers',
      );
    });

    // 【補足】失敗は同時呼び出し全員に伝わり、その後は回復するか。
    it('propagates a rejection to every concurrent caller and recovers', async () => {
      const deferred = deferredJson();
      const { fetch, calls } = recordingFetch(() =>
        calls.length === 1
          ? deferred.response
          : jsonResponse(200, providersBody),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const first = client.workspaceProviders();
      const second = client.workspaceProviders();
      deferred.rejectWith(new Error('boom'));

      await expect(first).rejects.toThrow('boom');
      await expect(second).rejects.toThrow('boom');
      // The failed entry must be cleared so the next call is not poisoned.
      // 失敗したエントリは消しておかなければならない。そうしないと次の呼び出しまで失敗に汚染される。
      await expect(client.workspaceProviders()).resolves.toEqual(providersBody);
      expect(calls).toHaveLength(2);
    });
  });

  // 【補足】セッションのエクスポート（HTML 等）のテスト。添付ファイルのメタデータ解析も確認する。
  describe('exportSession', () => {
    // 【補足】既定の HTML エクスポートを GET し、添付メタデータを解析するか。
    it('GETs the default HTML export and parses attachment metadata', async () => {
      const { fetch, calls } = recordingFetch(() =>
        textResponse(200, '<html>export</html>', {
          'content-type': 'text/html; charset=utf-8',
          'content-disposition':
            'attachment; filename="qwen-code-export-2026.html"',
        }),
      );
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        token: 'secret',
        fetch,
      });
      const exportClient = client as DaemonClient & {
        exportSession(
          sessionId: string,
          opts?: { format?: 'html' },
        ): Promise<{
          content: string;
          filename: string;
          mimeType: string;
          format: string;
        }>;
      };

      const result = await exportClient.exportSession('with/slash');

      expect(result).toEqual({
        content: '<html>export</html>',
        filename: 'qwen-code-export-2026.html',
        mimeType: 'text/html; charset=utf-8',
        format: 'html',
      });
      expect(calls[0]).toMatchObject({
        url: 'http://daemon/session/with%2Fslash/export',
        method: 'GET',
        headers: { authorization: 'Bearer secret' },
      });
    });

    // 【補足】要求したエクスポート形式を渡すか。
    it('passes the requested export format', async () => {
      const { fetch, calls } = recordingFetch(() =>
        textResponse(200, '# export', {
          'content-type': 'text/markdown; charset=utf-8',
          'content-disposition': 'attachment; filename="session.md"',
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const exportClient = client as DaemonClient & {
        exportSession(
          sessionId: string,
          opts: { format: 'md' },
        ): Promise<{ format: string }>;
      };

      await exportClient.exportSession('s-1', { format: 'md' });

      expect(calls[0]?.url).toBe('http://daemon/session/s-1/export?format=md');
    });

    // 【補足】非 2xx を DaemonHttpError にするか。
    it('throws DaemonHttpError on non-2xx', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(400, {
          error: 'Invalid export format',
          code: 'invalid_export_format',
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const exportClient = client as DaemonClient & {
        exportSession(sessionId: string): Promise<unknown>;
      };

      await expect(exportClient.exportSession('s-1')).rejects.toBeInstanceOf(
        DaemonHttpError,
      );
    });

    // 【補足】ACP トランスポートがあっても、ファイル的な応答なので直接 REST で取得するか。
    it('uses direct REST fetch even when an ACP transport is configured', async () => {
      const { fetch, calls } = recordingFetch(() =>
        textResponse(200, '{}', {
          'content-type': 'application/json',
          'content-disposition': 'attachment; filename="session.json"',
        }),
      );
      const transportFetch = vi.fn(async () =>
        jsonResponse(500, { error: 'transport should not be used' }),
      );
      const transport: DaemonTransport = {
        type: 'acp-http',
        supportsReplay: true,
        connected: true,
        fetch: transportFetch,
        async *subscribeEvents() {},
        dispose() {},
      };
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        transport,
      });
      const exportClient = client as DaemonClient & {
        exportSession(
          sessionId: string,
          opts: { format: 'json' },
        ): Promise<{ content: string }>;
      };

      await expect(
        exportClient.exportSession('s-1', { format: 'json' }),
      ).resolves.toMatchObject({ content: '{}' });
      expect(transportFetch).not.toHaveBeenCalled();
      expect(calls[0]?.url).toBe(
        'http://daemon/session/s-1/export?format=json',
      );
    });
  });

  // 【補足】セッションのトランスクリプト（会話履歴）のページ取得のテスト。
  describe('getSessionTranscriptPage', () => {
    // 【補足】直接 REST でページ単位のトランスクリプトを取得するか。
    it('GETs a paged transcript over direct REST', async () => {
      const body = {
        v: 1,
        sessionId: 'with/slash',
        events: [
          {
            v: 1,
            type: 'session_update',
            data: { sessionUpdate: 'user_message_chunk' },
          },
        ],
        nextCursor: 'next',
        hasMore: true,
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, body));
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        token: 'secret',
        fetch,
      });

      await expect(
        client.getSessionTranscriptPage('with/slash', {
          compactedReplayMode: 'summary',
          cursor: 'cur 1',
          limit: 2,
          clientId: 'client-1',
        }),
      ).resolves.toEqual(body);

      expect(calls[0]).toMatchObject({
        url: 'http://daemon/session/with%2Fslash/transcript?compactedReplayMode=summary&cursor=cur+1&limit=2',
        method: 'GET',
        headers: {
          authorization: 'Bearer secret',
          'x-qwen-client-id': 'client-1',
        },
        signal: expect.any(AbortSignal),
      });
    });

    // 【補足】後ろ向き（古い方向）へのページングをクエリにエンコードするか。
    it('encodes backward transcript pagination', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          v: 1,
          sessionId: 'with/slash',
          events: [],
          hasMore: false,
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await client.getSessionTranscriptPage('with/slash', {
        direction: 'backward',
        limit: 2,
      });

      expect(calls[0]?.url).toBe(
        'http://daemon/session/with%2Fslash/transcript?direction=backward&limit=2',
      );
    });

    // 【補足】「このレコードより前」という境界をエンコードするか。
    it('encodes a before-record transcript boundary', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          v: 1,
          sessionId: 'with/slash',
          events: [],
          hasMore: false,
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await client.getSessionTranscriptPage('with/slash', {
        beforeRecordId: 'record/1',
        limit: 2,
      });

      expect(calls[0]?.url).toBe(
        'http://daemon/session/with%2Fslash/transcript?beforeRecordId=record%2F1&limit=2',
      );
    });

    // 【補足】スナップショットに固定したターンアンカーをエンコードするか。
    it('encodes a snapshot-bound transcript turn anchor', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          v: 1,
          sessionId: 's-1',
          events: [],
          hasMore: false,
          targetRecordId: 'record/1',
          hasOlder: true,
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await client.getSessionTranscriptPage('s-1', {
        atRecordId: 'record/1',
        snapshot: 'snap 1',
        limit: 2,
      });

      expect(calls[0]?.url).toBe(
        'http://daemon/session/s-1/transcript?atRecordId=record%2F1&snapshot=snap+1&limit=2',
      );
    });

    // 【補足】ACP トランスポートがあっても直接 REST を使うか。
    it('uses direct REST fetch even when an ACP transport is configured', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          v: 1,
          sessionId: 's-1',
          events: [],
          hasMore: false,
        }),
      );
      const transportFetch = vi.fn(async () =>
        jsonResponse(500, { error: 'transport should not be used' }),
      );
      const transport: DaemonTransport = {
        type: 'acp-http',
        supportsReplay: true,
        connected: true,
        fetch: transportFetch,
        async *subscribeEvents() {},
        dispose() {},
      };
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        transport,
      });

      await expect(client.getSessionTranscriptPage('s-1')).resolves.toEqual({
        v: 1,
        sessionId: 's-1',
        events: [],
        hasMore: false,
      });
      expect(transportFetch).not.toHaveBeenCalled();
      expect(calls[0]?.url).toBe('http://daemon/session/s-1/transcript');
    });

    // 【補足】非 2xx を DaemonHttpError にするか。
    it('throws DaemonHttpError on non-2xx transcript responses', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(400, {
          error: 'Invalid transcript limit',
          code: 'invalid_transcript_limit',
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.getSessionTranscriptPage('s-1', { limit: 501 }),
      ).rejects.toBeInstanceOf(DaemonHttpError);
    });
  });

  // 【補足】ターン索引（各ターンの軽量メタデータ）のページ取得のテスト。
  describe('getSessionTurnIndexPage', () => {
    // 【補足】疎な（sparse）メタデータページを直接 REST で取得するか。
    it('GETs a sparse metadata page over direct REST', async () => {
      const body = {
        v: 1 as const,
        sessionId: 'with/slash',
        snapshot: 'snap 1',
        totalTurns: 1,
        start: 0,
        turns: [
          { ordinal: 0, turnId: 'u1', kind: 'prompt' as const, label: 'hi' },
        ],
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, body));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.getSessionTurnIndexPage('with/slash', {
          snapshot: 'snap 1',
          start: 0,
          limit: 2,
          clientId: 'client-1',
        }),
      ).resolves.toEqual(body);

      expect(calls[0]?.url).toBe(
        'http://daemon/session/with%2Fslash/turn-index?snapshot=snap+1&start=0&limit=2',
      );
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    });
  });

  // 【補足】サブエージェント（親ツール呼び出しから起動された子エージェント）のセッション解決のテスト。
  describe('resolveSubagentSession', () => {
    // 【補足】エンコードした親ツール呼び出し ID から詳細セッションを解決するか。
    it('resolves an encoded parent tool call to a detail session', async () => {
      const body = {
        sessionId: 'subagent.virtual',
        taskId: 'general-purpose-agent-1',
        title: 'agent: research',
        status: 'completed',
        durationMs: 1_250,
        totalTokens: 42,
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, body));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.resolveSubagentSession('with/slash', 'agent/1', 'client-1'),
      ).resolves.toEqual(body);

      expect(calls[0]).toMatchObject({
        method: 'GET',
        url: 'http://daemon/session/with%2Fslash/subagents/agent%2F1',
      });
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    });

    // 【補足】親ツール呼び出し経由でサブエージェントを取り消せるか。
    it('cancels a subagent through its parent tool call', async () => {
      const body = { cancelled: true };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, body));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.cancelSubagentSession('with/slash', 'agent/1', 'client-1'),
      ).resolves.toEqual(body);

      expect(calls[0]).toMatchObject({
        method: 'POST',
        url: 'http://daemon/session/with%2Fslash/subagents/agent%2F1/cancel',
      });
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    });
  });

  // 【補足】セッションの巻き戻し（rewind）系呼び出しがどのトランスポートを使うかのテスト。
  describe('session rewind transport', () => {
    // 【補足】REST 専用の rewind 呼び出しは、ネゴシエーション済みの素の fetch を再利用するか。
    it('reuses the negotiated native fetch for REST-only rewind calls', async () => {
      const negotiatedFetch = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith('/capabilities')) {
          return jsonResponse(200, { transports: ['acp-http'] });
        }
        if (url.endsWith('/rewind/snapshots')) {
          return jsonResponse(200, { snapshots: [] });
        }
        return jsonResponse(200, {
          rewound: true,
          targetTurnIndex: 0,
          filesChanged: [],
          filesFailed: [],
        });
      }) as unknown as typeof globalThis.fetch;
      const globalFetch = vi
        .spyOn(globalThis, 'fetch')
        .mockRejectedValue(new Error('global fetch must not handle rewind'));

      try {
        const transport = await negotiateTransport('http://daemon', 'secret', {
          fetchFn: negotiatedFetch,
        });
        const client = new DaemonClient({
          baseUrl: 'http://daemon',
          token: 'secret',
          transport,
        });

        await expect(client.getRewindSnapshots('s-1')).resolves.toEqual({
          snapshots: [],
        });
        await expect(
          client.rewindSession('s-1', 'prompt-1'),
        ).resolves.toMatchObject({ rewound: true });

        expect(negotiatedFetch).toHaveBeenCalledTimes(3);
        expect(globalFetch).not.toHaveBeenCalled();
      } finally {
        globalFetch.mockRestore();
      }
    });

    // 【補足】所有者を意識した REST で、認証・クライアント ID・タイムアウト・真偽値ボディを付けて送るか。
    it('forces owner-aware REST with auth, client id, timeout, and boolean body', async () => {
      const { fetch, calls } = recordingFetch((req) => {
        if (req.url.endsWith('/rewind/snapshots')) {
          return jsonResponse(200, { snapshots: [] });
        }
        return jsonResponse(200, {
          rewound: true,
          targetTurnIndex: 0,
          filesChanged: [],
          filesFailed: [],
        });
      });
      const transportFetch = vi.fn(async () => {
        throw new Error('ACP transport must not handle rewind');
      });
      const transport: DaemonTransport = {
        type: 'acp-http',
        supportsReplay: true,
        connected: true,
        fetch: transportFetch,
        async *subscribeEvents() {},
        dispose() {},
      };
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        token: 'secret',
        fetch,
        transport,
        fetchTimeoutMs: 1234,
      });

      await expect(client.getRewindSnapshots('with/slash')).resolves.toEqual({
        snapshots: [],
      });
      await expect(
        client.rewindSession('with/slash', 'prompt-1', {
          clientId: 'client-1',
          rewindFiles: false,
        }),
      ).resolves.toMatchObject({ rewound: true });

      expect(transportFetch).not.toHaveBeenCalled();
      expect(calls).toHaveLength(2);
      expect(calls[0]).toMatchObject({
        url: 'http://daemon/session/with%2Fslash/rewind/snapshots',
        method: 'GET',
        headers: { authorization: 'Bearer secret' },
        signal: expect.any(AbortSignal),
      });
      expect(calls[1]).toMatchObject({
        url: 'http://daemon/session/with%2Fslash/rewind',
        method: 'POST',
        headers: {
          authorization: 'Bearer secret',
          'content-type': 'application/json',
          'x-qwen-client-id': 'client-1',
        },
        signal: expect.any(AbortSignal),
      });
      expect(JSON.parse(calls[1]!.body!)).toEqual({
        promptId: 'prompt-1',
        rewindFiles: false,
      });
    });

    // 【補足】シェル実行は設定済みトランスポートのまま送るか（REST に強制しない）。
    it('keeps shell on the configured transport', async () => {
      const nativeFetch = vi.fn(async () => {
        throw new Error('native REST fetch must not handle ACP shell');
      }) as unknown as typeof globalThis.fetch;
      const transportFetch = vi.fn(async () =>
        jsonResponse(200, { exitCode: 0, output: '/work/b', aborted: false }),
      );
      const transport: DaemonTransport = {
        type: 'acp-http',
        supportsReplay: true,
        connected: true,
        fetch: transportFetch,
        async *subscribeEvents() {},
        dispose() {},
      };
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        token: 'secret',
        fetch: nativeFetch,
        transport,
      });

      await expect(
        client.shellCommand('session-b', 'pwd', { clientId: 'client-b' }),
      ).resolves.toMatchObject({ output: '/work/b' });
      expect(nativeFetch).not.toHaveBeenCalled();
      expect(transportFetch).toHaveBeenCalledOnce();
      expect(transportFetch).toHaveBeenCalledWith(
        'http://daemon/session/session-b/shell',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ command: 'pwd' }),
          headers: expect.objectContaining({
            Authorization: 'Bearer secret',
            'X-Qwen-Client-Id': 'client-b',
          }),
        }),
      );
    });
  });

  // 【補足】Bearer トークン認証ヘッダーの付与テスト。
  describe('bearer auth', () => {
    // 【補足】token 指定時に Authorization: Bearer を付けるか。
    it('attaches Authorization: Bearer when token is set', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { status: 'ok' }),
      );
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        token: 'secret',
        fetch,
      });
      await client.health();
      expect(calls[0]?.headers['authorization']).toBe('Bearer secret');
    });

    // 【補足】token が無ければ Authorization ヘッダー自体を付けないか。
    it('omits Authorization when no token', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { status: 'ok' }),
      );
      // Defensive: an inherited test-runner export of QWEN_SERVER_TOKEN
      // would otherwise activate the PR 27 env fallback and turn this
      // assertion into a false positive ("got Bearer <leaked-value>"
      // instead of the expected `undefined`). Snapshot + restore in a
      // try/finally so the rest of the suite sees the same env state.
      //
      // 日本語
      // 防御策: テストランナーから QWEN_SERVER_TOKEN が環境変数として継承されていると、
      // PR 27 の環境変数フォールバックが働いてしまい、このアサーションが誤った結果になる
      // （期待値 `undefined` ではなく "Bearer <漏れた値>" になる）。try/finally で退避・復元し、
      // スイートの他のテストが同じ環境変数状態を見られるようにする。
      const ORIGINAL = process.env['QWEN_SERVER_TOKEN'];
      delete process.env['QWEN_SERVER_TOKEN'];
      try {
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
        await client.health();
        expect(calls[0]?.headers['authorization']).toBeUndefined();
      } finally {
        if (ORIGINAL === undefined) delete process.env['QWEN_SERVER_TOKEN'];
        else process.env['QWEN_SERVER_TOKEN'] = ORIGINAL;
      }
    });

    // 【補足】明示トークンが無いとき環境変数 QWEN_SERVER_TOKEN を使うフォールバックのテスト。
    // `process.env` はプロセス全体で共有される（Java の System.getenv と違い書き換え可能）ため、
    // 各テストで退避・復元して他のテストに影響しないようにしている。
    describe('QWEN_SERVER_TOKEN env fallback (PR 27 / #4175 v0.16-alpha)', () => {
      const ORIGINAL = process.env['QWEN_SERVER_TOKEN'];
      afterEach(() => {
        if (ORIGINAL === undefined) delete process.env['QWEN_SERVER_TOKEN'];
        else process.env['QWEN_SERVER_TOKEN'] = ORIGINAL;
      });

      // 【補足】明示トークンなしなら環境変数の値を使うか。
      it('uses QWEN_SERVER_TOKEN when no explicit token is passed', async () => {
        process.env['QWEN_SERVER_TOKEN'] = 'env-token-abc';
        const { fetch, calls } = recordingFetch(() =>
          jsonResponse(200, { status: 'ok' }),
        );
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
        await client.health();
        expect(calls[0]?.headers['authorization']).toBe('Bearer env-token-abc');
      });

      // 【補足】明示した opts.token が環境変数より優先されるか。
      it('explicit opts.token wins over env', async () => {
        process.env['QWEN_SERVER_TOKEN'] = 'env-token-loses';
        const { fetch, calls } = recordingFetch(() =>
          jsonResponse(200, { status: 'ok' }),
        );
        const client = new DaemonClient({
          baseUrl: 'http://daemon',
          token: 'explicit-wins',
          fetch,
        });
        await client.health();
        expect(calls[0]?.headers['authorization']).toBe('Bearer explicit-wins');
      });

      // 【補足】空文字・空白だけの環境変数は「未設定」と同じ扱いか。
      it('treats empty / whitespace-only env var as unset', async () => {
        // A stale `export QWEN_SERVER_TOKEN=""` would otherwise let the
        // Authorization header through as `Bearer ` (no token), which
        // the daemon rejects but is confusing to debug. PR 27 collapses
        // empty / whitespace-only onto the same "unset" branch as
        // truly-unset; verify both shapes here.
        //
        // 日本語
        // 古い `export QWEN_SERVER_TOKEN=""` が残っていると、Authorization ヘッダーが `Bearer `（トークンなし）
        // として送られてしまう。デーモンは拒否するが、原因が分かりにくい。PR 27 では空文字・空白のみを
        // 本当に未設定の場合と同じ分岐にまとめた。ここでは両方の形を検証する。
        process.env['QWEN_SERVER_TOKEN'] = '   ';
        const { fetch, calls } = recordingFetch(() =>
          jsonResponse(200, { status: 'ok' }),
        );
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
        await client.health();
        expect(calls[0]?.headers['authorization']).toBeUndefined();
      });

      // 【補足】環境変数の前後の空白を取り除くか。
      it('strips leading/trailing whitespace from env var', async () => {
        // Matches the daemon-side `--token` trim behavior — handy for
        // `export QWEN_SERVER_TOKEN="$(cat token.txt)"` where `cat`
        // produces a trailing newline that would otherwise corrupt
        // the Authorization header value.
        //
        // 日本語
        // デーモン側の `--token` の trim 動作に合わせている。`export QWEN_SERVER_TOKEN="$(cat token.txt)"`
        // のように `cat` が末尾改行を付ける場合、そのままだと Authorization ヘッダーの値が壊れるので便利。
        process.env['QWEN_SERVER_TOKEN'] = '  trimmed-value  \n';
        const { fetch, calls } = recordingFetch(() =>
          jsonResponse(200, { status: 'ok' }),
        );
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
        await client.health();
        expect(calls[0]?.headers['authorization']).toBe('Bearer trimmed-value');
      });
    });
  });

  // 【補足】セッション作成（または既存へのアタッチ）`createOrAttachSession` のテスト。
  // 起動時設定（モデル・推論強度 reasoning effort）の事前機能確認と結果検証、sessionId 指定、
  // cwd / sessionScope / modelServiceId などボディ組み立ての互換性を確認する。
  describe('createOrAttachSession', () => {
    const startupConfig = {
      modelServiceId: 'gpt-5.4(openai)',
      reasoningEffort: 'high' as const,
    };
    const startupConfigApplied = {
      ...startupConfig,
      effectiveReasoning: { state: 'enabled', effort: 'high' },
    };

    // 【補足】SDK が受け付ける推論強度の各値について、送信と結果（effectiveReasoning）の確認が通るか。
    it.each(DAEMON_REASONING_SELECTIONS)(
      'accepts and confirms the SDK reasoning selection %s',
      async (reasoningEffort) => {
        const applied = {
          ...startupConfig,
          reasoningEffort,
          effectiveReasoning:
            reasoningEffort === 'none'
              ? { state: 'disabled' }
              : reasoningEffort === 'default'
                ? { state: 'provider-default' }
                : { state: 'enabled', effort: reasoningEffort },
        };
        const { fetch } = recordingFetch((request) =>
          request.url.endsWith('/capabilities')
            ? jsonResponse(200, { v: 1, features: ['session_startup_config'] })
            : jsonResponse(200, {
                sessionId: 'new',
                modelApplied: true,
                startupConfigApplied: applied,
              }),
        );
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
        expect(
          (
            await client.createOrAttachSession({
              startupConfig: { ...startupConfig, reasoningEffort },
            })
          ).startupConfigApplied,
        ).toEqual(applied);
      },
    );

    // 【補足】トグルのみの既定値は受理し、`none` 要求なのに推論が有効で返ってきたら拒否するか。
    it('accepts a toggle-only default and rejects enabled reasoning for a none request', async () => {
      for (const reasoningEffort of ['default', 'none'] as const) {
        const { fetch } = recordingFetch((request) =>
          request.url.endsWith('/capabilities')
            ? jsonResponse(200, { v: 1, features: ['session_startup_config'] })
            : jsonResponse(200, {
                sessionId: 'new',
                modelApplied: true,
                startupConfigApplied: {
                  ...startupConfig,
                  reasoningEffort,
                  effectiveReasoning: { state: 'enabled' },
                },
              }),
        );
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
        const create = client.createOrAttachSession({
          startupConfig: { ...startupConfig, reasoningEffort },
        });
        if (reasoningEffort === 'none')
          await expect(create).rejects.toThrow('did not confirm');
        else
          await expect(create).resolves.toMatchObject({
            startupConfigApplied: { effectiveReasoning: { state: 'enabled' } },
          });
      }
    });

    // 【補足】起動時設定を事前確認してから送り、デーモンの適用結果を読むか。
    it('preflights and serializes startup configuration and reads its confirmation', async () => {
      const { fetch, calls } = recordingFetch((request) =>
        request.url.endsWith('/capabilities')
          ? jsonResponse(200, {
              v: 1,
              mode: 'serve',
              features: ['session_startup_config'],
            })
          : jsonResponse(200, {
              sessionId: 'new',
              attached: false,
              modelApplied: true,
              startupConfigApplied,
            }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      expect(
        (await client.createOrAttachSession({ startupConfig }))
          .startupConfigApplied,
      ).toEqual(startupConfigApplied);
      expect(JSON.parse(calls[1]!.body!)).toEqual({ startupConfig });
    });

    // 【補足】モデルのみ指定のとき、推論強度を勝手に補完して送らないか。
    it('serializes model-only startup without inventing a reasoning selection', async () => {
      const modelOnly = { modelServiceId: 'gpt-4.1(openai)' };
      const { fetch, calls } = recordingFetch((request) =>
        request.url.endsWith('/capabilities')
          ? jsonResponse(200, { v: 1, features: ['session_startup_config'] })
          : jsonResponse(200, {
              sessionId: 'new',
              modelApplied: true,
              startupConfigApplied: modelOnly,
            }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const created = await client.createOrAttachSession({
        startupConfig: modelOnly,
      });
      expect(created.startupConfigApplied).toEqual(modelOnly);
      expect(
        JSON.parse(calls.find((call) => call.method === 'POST')!.body!),
      ).toEqual({ startupConfig: modelOnly });
    });

    // 【補足】起動時設定の機能がないデーモンでは、セッションを作らずにエラーにするか。
    it('does not create when the daemon lacks startup capability', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { v: 1, features: [] }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.createOrAttachSession({ startupConfig }),
      ).rejects.toBeInstanceOf(DaemonCapabilityMissingError);
      expect(calls.every((call) => call.method === 'GET')).toBe(true);
    });

    // 【補足】デーモンが適用を確認しない／不正な値を返した結果は拒否するか（パラメータ化）。
    it.each([
      {},
      {
        modelApplied: true,
        startupConfigApplied: { ...startupConfigApplied, modelServiceId: ' ' },
      },
      {
        modelApplied: true,
        startupConfigApplied: { ...startupConfigApplied, modelServiceId: 123 },
      },
      {
        modelApplied: true,
        startupConfigApplied: {
          ...startupConfigApplied,
          effectiveReasoning: { state: 'enabled', effort: 'medium' },
        },
      },
      {
        modelApplied: true,
        startupConfigApplied: {
          ...startupConfigApplied,
          effectiveReasoning: { state: 'provider-default' },
        },
      },
      { modelApplied: false, startupConfigApplied },
      {
        modelApplied: true,
        startupConfigApplied: {
          ...startupConfigApplied,
          reasoningEffort: 'low',
        },
      },
      {
        modelApplied: true,
        startupConfigApplied: {
          ...startupConfigApplied,
          effectiveReasoning: { state: 'disabled' },
        },
      },
    ])('rejects unconfirmed startup result %j', async (result) => {
      const { fetch } = recordingFetch((request) =>
        request.url.endsWith('/capabilities')
          ? jsonResponse(200, { v: 1, features: ['session_startup_config'] })
          : jsonResponse(200, { sessionId: 'new', ...result }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.createOrAttachSession({ startupConfig }),
      ).rejects.toThrow('did not confirm');
    });

    // 【補足】矛盾する起動時設定は、通信する前に拒否するか。
    it('rejects startup conflicts before any transport call', async () => {
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, {}));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      // The local rejection carries the daemon's stable code, so one
      // code-based catch covers both sides of the transport.
      //
      // 日本語
      // ローカルで拒否するエラーもデーモンと同じ安定したコードを持つので、コードによる catch 1 つで
      // トランスポートの両側（ローカル拒否とサーバー拒否）を扱える。
      await expect(
        client.createOrAttachSession({ startupConfig, sessionScope: 'single' }),
      ).rejects.toMatchObject({
        code: 'invalid_startup_config',
        message: expect.stringContaining('Invalid startupConfig'),
      });
      await expect(
        client.createOrAttachSession({
          startupConfig,
          modelServiceId: 'legacy',
        }),
      ).rejects.toMatchObject({
        code: 'invalid_startup_config',
        message: expect.stringContaining('Invalid startupConfig'),
      });
      expect(calls).toEqual([]);
    });

    // 【補足】sessionId 指定は作成前に機能確認し、ボディに含め、応答の ID と一致するか検証するか。
    it('gates sessionId before mutation, serializes it, and verifies the response', async () => {
      const requested = '550E8400-E29B-41D4-A716-446655440000';
      const { fetch, calls } = recordingFetch((request) =>
        request.url.endsWith('/capabilities')
          ? jsonResponse(200, {
              v: 1,
              mode: 'http-bridge',
              features: ['session_id_override'],
            })
          : jsonResponse(200, {
              sessionId: requested.toLowerCase(),
              workspaceCwd: '/work/a',
              attached: false,
            }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const session = await client.createOrAttachSession({
        workspaceCwd: '/work/a',
        sessionId: requested,
      });

      expect(session.sessionId).toBe(requested.toLowerCase());
      expect(calls.map((call) => call.url)).toEqual([
        'http://daemon/capabilities',
        'http://daemon/session',
      ]);
      expect(JSON.parse(calls[1]!.body!)).toMatchObject({
        sessionId: requested,
      });
    });

    // 【補足】session_id_override 機能がなければ作成（状態変更）をしないか。
    it('does not mutate when session_id_override is unavailable', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          v: 1,
          mode: 'http-bridge',
          features: ['session_create'],
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.createOrAttachSession({
          sessionId: '550e8400-e29b-41d4-a716-446655440000',
        }),
      ).rejects.toMatchObject({
        name: 'DaemonCapabilityMissingError',
        capability: 'session_id_override',
      });
      expect(calls.map((call) => call.url)).toEqual([
        'http://daemon/capabilities',
      ]);
    });

    // 【補足】壊れた capabilities 応答は「機能なし」として扱うか。
    it('treats a malformed capabilities envelope as missing capability', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          v: 1,
          mode: 'http-bridge',
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.createOrAttachSession({
          sessionId: '550e8400-e29b-41d4-a716-446655440000',
        }),
      ).rejects.toMatchObject({
        name: 'DaemonCapabilityMissingError',
        capability: 'session_id_override',
      });
      expect(calls.map((call) => call.url)).toEqual([
        'http://daemon/capabilities',
      ]);
    });

    // 【補足】デーモンが別の sessionId を返したらプロトコルエラーにするか。
    it('throws a protocol error when the daemon returns a different sessionId', async () => {
      const { fetch } = recordingFetch((request) =>
        request.url.endsWith('/capabilities')
          ? jsonResponse(200, {
              v: 1,
              mode: 'http-bridge',
              features: ['session_id_override'],
            })
          : jsonResponse(200, {
              sessionId: '550e8400-e29b-41d4-a716-446655440999',
              workspaceCwd: '/work/a',
              attached: false,
            }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.createOrAttachSession({
          sessionId: '550e8400-e29b-41d4-a716-446655440000',
        }),
      ).rejects.toMatchObject({
        name: 'DaemonSessionIdProtocolError',
        requestedSessionId: '550e8400-e29b-41d4-a716-446655440000',
        actualSessionId: '550e8400-e29b-41d4-a716-446655440999',
      });
    });

    // 【補足】cwd をボディに入れて POST するか。
    it('POSTs cwd in the body', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: false,
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const session = await client.createOrAttachSession({
        workspaceCwd: '/work/a',
      });
      expect(session.sessionId).toBe('s-1');
      expect(calls[0]?.method).toBe('POST');
      expect(calls[0]?.url).toBe('http://daemon/session');
      expect(JSON.parse(calls[0]!.body!)).toEqual({ cwd: '/work/a' });
    });

    // 【補足】workspaceCwd 未指定なら cwd キー自体を送らないか（サーバー側フォールバックのため）。
    it('omits cwd when workspaceCwd is not provided (#3803 §02)', async () => {
      // Per #3803 §02 the daemon route falls back to its bound
      // workspace when `cwd` is absent. The SDK relies on
      // JSON.stringify stripping `undefined` values, so an
      // omitted `workspaceCwd` ends up as "no `cwd` key" on the
      // wire — exactly the fallback shape the server expects.
      //
      // 日本語
      // #3803 §02 により、`cwd` が無い場合デーモンのルートはバインド済みワークスペースにフォールバックする。
      // SDK は JSON.stringify が `undefined` の値を取り除くことに頼っているので、`workspaceCwd` を
      // 省略するとワイヤー上では「`cwd` キーなし」になる。これはまさにサーバーが期待するフォールバックの形。
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/bound',
          attached: false,
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.createOrAttachSession({});
      expect(JSON.parse(calls[0]!.body!)).toEqual({});
    });

    // 【補足】空文字の workspaceCwd はそのまま送り、サーバーに 400 を出させるか（バグを隠さない）。
    it('forwards empty-string workspaceCwd verbatim so the server can 400 it', async () => {
      // `workspaceCwd: ""` is a likely client-side bug shape. A
      // truthy-guard SDK would silently drop the field and let the
      // server's fallback bind the session — masking the bug. We
      // forward it verbatim so the server's
      // `cwd must be an absolute path when provided` 400 surfaces.
      //
      // 日本語
      // `workspaceCwd: ""` はクライアント側のバグでありがちな形。真偽値判定でガードする SDK だと
      // このフィールドを黙って落とし、サーバーのフォールバックがセッションをバインドしてしまう＝バグが隠れる。
      // だからそのまま転送し、サーバーの `cwd must be an absolute path when provided` 400 を表面化させる。
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(400, { error: 'bad cwd' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.createOrAttachSession({ workspaceCwd: '' }),
      ).rejects.toMatchObject({ status: 400 });
      expect(JSON.parse(calls[0]!.body!)).toEqual({ cwd: '' });
    });

    // 【補足】modelServiceId 指定時に転送するか。
    it('forwards modelServiceId when supplied', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: false,
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.createOrAttachSession({
        workspaceCwd: '/work/a',
        modelServiceId: 'qwen-prod',
      });
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        cwd: '/work/a',
        modelServiceId: 'qwen-prod',
      });
    });

    // 【補足】セッションのソース（作成元）メタデータを転送するか。
    it('forwards session source metadata when supplied', async () => {
      const { fetch, calls } = recordingFetch((request) =>
        request.url.endsWith('/capabilities')
          ? jsonResponse(200, {
              v: 1,
              mode: 'http-bridge',
              features: ['session_source_metadata'],
              modelServices: [],
            })
          : jsonResponse(200, {
              sessionId: 's-1',
              workspaceCwd: '/work/a',
              attached: false,
              sourceType: 'scheduled_task',
              sourceId: 'task-123',
            }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const session = await client.createOrAttachSession({
        workspaceCwd: '/work/a',
        sourceType: 'scheduled_task',
        sourceId: 'task-123',
      });

      expect(session).toMatchObject({
        sourceType: 'scheduled_task',
        sourceId: 'task-123',
      });
      expect(calls[0]?.url).toBe('http://daemon/capabilities');
      expect(JSON.parse(calls[1]!.body!)).toEqual({
        cwd: '/work/a',
        sourceType: 'scheduled_task',
        sourceId: 'task-123',
      });
    });

    // 【補足】古いデーモンには作成前にソースメタデータを拒否するか。
    it('rejects source metadata before creating against an old daemon', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          v: 1,
          mode: 'http-bridge',
          features: ['session_create'],
          modelServices: [],
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.createOrAttachSession({ sourceType: 'scheduled_task' }),
      ).rejects.toMatchObject({
        name: 'DaemonCapabilityMissingError',
        capability: 'session_source_metadata',
      });
      expect(calls.map((call) => call.url)).toEqual([
        'http://daemon/capabilities',
      ]);
    });

    // 【補足】クライアント ID はボディではなくヘッダーで送るか。
    it('sends client identity in a header, not the request body', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: 'client-1',
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const session = await client.createOrAttachSession(
        { workspaceCwd: '/work/a' },
        'client-1',
      );
      expect(session.clientId).toBe('client-1');
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
      expect(JSON.parse(calls[0]!.body!)).toEqual({ cwd: '/work/a' });
    });

    // 【補足】sessionScope 指定時に転送するか。
    it('forwards sessionScope when supplied (#4175 PR 5)', async () => {
      // Per-request scope override: clients pre-flight
      // `caps.features.session_scope_override` and pass `'single'` /
      // `'thread'` here when they want to override the daemon-wide
      // default. Symmetric SDK shape with `modelServiceId`.
      //
      // 日本語
      // リクエスト単位のスコープ上書き: クライアントは `caps.features.session_scope_override` を事前確認し、
      // デーモン全体の既定を上書きしたいときにここへ `'single'` / `'thread'` を渡す。
      // SDK の形は `modelServiceId` と対称にしている。
      for (const sessionScope of ['single', 'thread'] as const) {
        const { fetch, calls } = recordingFetch(() =>
          jsonResponse(200, {
            sessionId: 's-1',
            workspaceCwd: '/work/a',
            attached: false,
          }),
        );
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
        await client.createOrAttachSession({
          workspaceCwd: '/work/a',
          sessionScope,
        });
        expect(JSON.parse(calls[0]!.body!)).toEqual({
          cwd: '/work/a',
          sessionScope,
        });
      }
    });

    // 【補足】sessionScope が無ければボディにキー自体を出さないか（後方互換）。
    it('omits sessionScope from the body when the field is absent', async () => {
      // Backward-compat: a caller that doesn't set the field must not
      // surface a `sessionScope` key on the wire — old daemons reading
      // an unknown body key is fine, but the omitted-key shape is what
      // we tested before #4175 PR 5 and what every existing caller
      // observes.
      //
      // 日本語
      // 後方互換: フィールドを設定しない呼び出し元では、ワイヤーに `sessionScope` キーを出してはならない。
      // 古いデーモンが未知のボディキーを読むこと自体は問題ないが、キーを省略した形こそ #4175 PR 5 以前に
      // テストしていた形であり、既存の全呼び出し元が観測している形だから。
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: false,
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.createOrAttachSession({ workspaceCwd: '/work/a' });
      const body = JSON.parse(calls[0]!.body!) as Record<string, unknown>;
      expect(body).not.toHaveProperty('sessionScope');
    });

    // 【補足】400 応答で例外を投げるか。
    it('throws on 400', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(400, { error: 'bad cwd' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.createOrAttachSession({ workspaceCwd: 'relative' }),
      ).rejects.toMatchObject({ status: 400 });
    });
  });

  // 【補足】ACP 子プロセスの起動を伴うセッション操作（作成・worktree リセット・復元）のタイムアウト決定ロジックのテスト。
  // 汎用の 30 秒では子プロセス起動が終わる前にクライアントが中断してしまうため、
  // capabilities の `limits.sessionRestoreTimeoutMs` + 余裕（headroom）を使う。その優先順位・下限・
  // 上限（JavaScript のタイマー上限 MAX_TIMER_DELAY_MS ≒ 24.8 日）の扱いを境界値で確認する。
  describe('session operation deadlines', () => {
    it.each([
      [
        'create',
        (client: DaemonClient) =>
          client.createOrAttachSession({ workspaceCwd: '/work/a' }),
      ],
      [
        'worktree reset',
        (client: DaemonClient) => client.resetWorktreeSession('s-1'),
      ],
    ])(
      'holds a %s open for the advertised session budget, not the request deadline',
      async (_name, start) => {
        // Both routes answer only after an ACP child handshake, which the
        // daemon bounds by its initialize budget. That budget is advertised
        // through `limits.sessionRestoreTimeoutMs`; the generic 30s request
        // deadline aborted a create the daemon was still completing.
        //
        // 日本語
        // どちらのルートも ACP 子プロセスとのハンドシェイク後に応答し、デーモンはそれを initialize 予算で
        // 制限している。その予算は `limits.sessionRestoreTimeoutMs` で告知される。汎用の 30 秒リクエスト期限だと、
        // デーモンがまだ完了処理中の作成をクライアントが中断してしまっていた。
        vi.useFakeTimers();
        try {
          let signal: AbortSignal | undefined;
          const fetch = vi.fn(
            (input: RequestInfo | URL, init?: RequestInit) => {
              const url = String(input);
              if (url.endsWith('/capabilities')) {
                return Promise.resolve(
                  jsonResponse(200, {
                    v: 1,
                    mode: 'http-bridge',
                    features: [],
                    modelServices: [],
                    limits: { sessionRestoreTimeoutMs: 80_000 },
                  }),
                );
              }
              return new Promise<Response>((_resolve, reject) => {
                signal = init?.signal ?? undefined;
                signal?.addEventListener(
                  'abort',
                  () => reject(signal?.reason),
                  {
                    once: true,
                  },
                );
              });
            },
          ) as unknown as typeof globalThis.fetch;
          const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
          await client.capabilities();

          const outcome = start(client).catch((error: unknown) => error);
          await vi.advanceTimersByTimeAsync(89_999);
          expect(signal?.aborted).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
          expect(await outcome).toMatchObject({ name: 'TimeoutError' });
        } finally {
          vi.useRealTimers();
        }
      },
    );

    // 【補足】クライアント全体のタイムアウトを明示した場合は、告知された予算より優先されるか。
    it('lets an explicit global timeout win over the advertised session budget', async () => {
      // Precedence, not just the derived branch: an operator who configured a
      // 20s client deadline must not silently get the daemon's 90s budget.
      //
      // 日本語
      // 導出された分岐だけでなく優先順位も確認する: 20 秒のクライアント期限を設定した運用者が、
      // 黙ってデーモンの 90 秒予算に置き換えられてはならない。
      vi.useFakeTimers();
      try {
        let signal: AbortSignal | undefined;
        const fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.endsWith('/capabilities')) {
            return Promise.resolve(
              jsonResponse(200, {
                v: 1,
                mode: 'http-bridge',
                features: [],
                modelServices: [],
                limits: { sessionRestoreTimeoutMs: 80_000 },
              }),
            );
          }
          return new Promise<Response>((_resolve, reject) => {
            signal = init?.signal ?? undefined;
            signal?.addEventListener('abort', () => reject(signal?.reason), {
              once: true,
            });
          });
        }) as unknown as typeof globalThis.fetch;
        const client = new DaemonClient({
          baseUrl: 'http://daemon',
          fetch,
          fetchTimeoutMs: 20_000,
        });
        await client.capabilities();

        const outcome = client
          .createOrAttachSession({ workspaceCwd: '/work/a' })
          .catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(19_999);
        expect(signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(await outcome).toMatchObject({ name: 'TimeoutError' });
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】予算が告知されていない場合は復元の既定値にフォールバックするか。
    it('falls back to the restore default when no budget was advertised', async () => {
      // Clients that create before reading capabilities (qwen-live, the VS
      // Code companion) have no advertised value to size from.
      //
      // 日本語
      // capabilities を読む前にセッションを作るクライアント（qwen-live、VS Code コンパニオン）には、
      // 予算を決めるための告知値が無い。
      vi.useFakeTimers();
      try {
        let signal: AbortSignal | undefined;
        const fetch = vi.fn(
          (_input: RequestInfo | URL, init?: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
              signal = init?.signal ?? undefined;
              signal?.addEventListener('abort', () => reject(signal?.reason), {
                once: true,
              });
            }),
        ) as unknown as typeof globalThis.fetch;
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

        const outcome = client
          .createOrAttachSession({ workspaceCwd: '/work/a' })
          .catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(69_999);
        expect(signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(await outcome).toMatchObject({ name: 'TimeoutError' });
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】復元予算が短くても、生成（spawn）系の期限が汎用リクエスト期限を下回らないか（下限 floor）。
    it.each([
      [
        'create',
        (client: DaemonClient) =>
          client.createOrAttachSession({ workspaceCwd: '/work/a' }),
      ],
      [
        'worktree reset',
        (client: DaemonClient) => client.resetWorktreeSession('s-1'),
      ],
    ])(
      'never lets a short restore budget pull a %s under the request deadline',
      async (_name, start) => {
        // `--session-restore-timeout-ms` is an operator knob for restore, and it
        // may sit far below the spawn cost `--initialize-timeout-ms` allows.
        // Sized from it alone, a spawn aborted at 5s + 10s headroom = 15s, which
        // is under the 30s generic request deadline it replaced.
        //
        // 日本語
        // `--session-restore-timeout-ms` は復元用の運用者向け設定（knob）で、`--initialize-timeout-ms` が
        // 許す生成コストよりずっと低く設定されていることがある。それだけを元に決めると、生成は
        // 5 秒 + 余裕 10 秒 = 15 秒で中断され、置き換え前の汎用 30 秒期限より短くなってしまう。
        vi.useFakeTimers();
        try {
          let signal: AbortSignal | undefined;
          const fetch = vi.fn(
            (input: RequestInfo | URL, init?: RequestInit) => {
              const url = String(input);
              if (url.endsWith('/capabilities')) {
                return Promise.resolve(
                  jsonResponse(200, {
                    v: 1,
                    mode: 'http-bridge',
                    features: [],
                    modelServices: [],
                    limits: { sessionRestoreTimeoutMs: 5_000 },
                  }),
                );
              }
              return new Promise<Response>((_resolve, reject) => {
                signal = init?.signal ?? undefined;
                signal?.addEventListener(
                  'abort',
                  () => reject(signal?.reason),
                  { once: true },
                );
              });
            },
          ) as unknown as typeof globalThis.fetch;
          const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
          await client.capabilities();

          const outcome = start(client).catch((error: unknown) => error);
          await vi.advanceTimersByTimeAsync(29_999);
          expect(signal?.aborted).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
          expect(await outcome).toMatchObject({ name: 'TimeoutError' });
        } finally {
          vi.useRealTimers();
        }
      },
    );

    // 【補足】告知予算がタイマー上限を超える場合でも、期限なしにならず上限で頭打ち（clamp）されるか。
    it.each([
      [
        'create',
        (client: DaemonClient) =>
          client.createOrAttachSession({ workspaceCwd: '/work/a' }),
      ],
      [
        'worktree reset',
        (client: DaemonClient) => client.resetWorktreeSession('s-1'),
      ],
    ])(
      'bounds a %s whose advertised budget overflows the timer ceiling',
      async (_name, start) => {
        // `--session-restore-timeout-ms` accepts up to `MAX_TIMER_DELAY_MS`, and
        // the derived deadline adds headroom on top, so a legal maximum
        // overflows the ceiling. That overflow reported `0`, which
        // `fetchWithTimeout` reads as "no deadline": the spawn armed no timer
        // and attached no AbortSignal, so a stalled daemon held the create or
        // worktree reset for the process lifetime (#14588 R1-4). It now clamps
        // to the ceiling instead.
        //
        // 日本語
        // `--session-restore-timeout-ms` は `MAX_TIMER_DELAY_MS` まで受け付け、導出期限はさらに余裕を足すので、
        // 合法な最大値だと上限を超える。以前はこのオーバーフローが `0` を返し、`fetchWithTimeout` はそれを
        // 「期限なし」と解釈していた: 生成はタイマーを設定せず AbortSignal も付けないため、止まったデーモンが
        // プロセスが終わるまで作成や worktree リセットを抱え続けた（#14588 R1-4）。現在は上限に clamp する。
        vi.useFakeTimers();
        try {
          let signal: AbortSignal | undefined;
          const fetch = vi.fn(
            (input: RequestInfo | URL, init?: RequestInit) => {
              const url = String(input);
              if (url.endsWith('/capabilities')) {
                return Promise.resolve(
                  jsonResponse(200, {
                    v: 1,
                    mode: 'http-bridge',
                    features: [],
                    modelServices: [],
                    limits: { sessionRestoreTimeoutMs: 2_147_483_647 },
                  }),
                );
              }
              return new Promise<Response>((_resolve, reject) => {
                signal = init?.signal ?? undefined;
                signal?.addEventListener(
                  'abort',
                  () => reject(signal?.reason),
                  { once: true },
                );
              });
            },
          ) as unknown as typeof globalThis.fetch;
          const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
          await client.capabilities();

          const outcome = start(client).catch((error: unknown) => error);
          // Clamped to the ceiling, so a deadline is armed at all — the whole
          // point of the fix: before it, `signal` stayed undefined forever.
          // 上限に clamp されるので、とにかく期限が設定される。これが修正の要点: 修正前は `signal` が永遠に undefined だった。
          expect(signal).toBeDefined();
          // One millisecond short of the ceiling it must still be live. The
          // advances sum to exactly `MAX_TIMER_DELAY_MS`, so the timer fires on
          // the final tick: flooring the clamp at 30s (or an off-by-one
          // `MAX_TIMER_DELAY_MS - 1`) aborts earlier and reds this line.
          //
          // 日本語
          // 上限の 1ms 手前ではまだ生きていなければならない。進めた時間の合計がちょうど `MAX_TIMER_DELAY_MS` なので、
          // タイマーは最後の tick で発火する。clamp の下限を 30 秒にしたり、`MAX_TIMER_DELAY_MS - 1` のような
          // off-by-one があると、より早く中断されてこの行が赤（失敗）になる。
          await vi.advanceTimersByTimeAsync(2_147_483_647 - 1);
          expect(signal?.aborted).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
          expect(await outcome).toMatchObject({ name: 'TimeoutError' });
        } finally {
          vi.useRealTimers();
        }
      },
    );

    // 【補足】明示的な `fetchTimeoutMs: 0` は生成ルートでも期限なしのまま維持されるか。
    it('keeps an explicit fetchTimeoutMs: 0 unbounded on the spawn routes', async () => {
      // The doc on `resolveSessionSpawnTimeoutMs` promises an explicit deadline
      // is returned verbatim, and `0` there asks for no deadline. The clamp
      // above is only for a *derived* `0`, so this pins the override that a
      // careless change would sweep away (#14588 R1-3).
      //
      // 日本語
      // `resolveSessionSpawnTimeoutMs` のドキュメントは、明示した期限はそのまま返すと約束しており、そこでの
      // `0` は「期限なし」を意味する。上の clamp は *導出された* `0` だけが対象なので、不注意な変更で
      // 消されかねない上書き動作をここで固定する（#14588 R1-3）。
      vi.useFakeTimers();
      try {
        let signal: AbortSignal | undefined;
        const fetchMock = vi.fn(
          (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            if (url.endsWith('/capabilities')) {
              return Promise.resolve(
                jsonResponse(200, {
                  v: 1,
                  mode: 'http-bridge',
                  features: [],
                  modelServices: [],
                  limits: { sessionRestoreTimeoutMs: 2_147_483_647 },
                }),
              );
            }
            return new Promise<Response>(() => {
              signal = init?.signal ?? undefined;
            });
          },
        );
        const client = new DaemonClient({
          baseUrl: 'http://daemon',
          fetch: fetchMock as unknown as typeof globalThis.fetch,
          fetchTimeoutMs: 0,
        });
        await client.capabilities();

        void client
          .createOrAttachSession({ workspaceCwd: '/work/a' })
          .catch(() => {});
        // `signal` is assigned only once the spawn request reaches the wire, so
        // asserting it is undefined proves the deadline is absent *and* nothing
        // else: a later change that drops the request before the wire (a
        // validation throw, an added capability preflight, a transport that
        // stops forwarding `init`) leaves `signal` undefined too and keeps this
        // case green, silently turning an explicit `0` into the 24.8-day
        // deadline R3-2 warns about. Pin the request first, then the deadline.
        // `advanceTimersByTimeAsync` also drains the microtask chain inside the
        // fire-and-forget create, so this waits for the request to reach the
        // wire rather than racing it.
        //
        // 日本語
        // `signal` は生成リクエストがワイヤーに届いて初めて代入される。だから undefined であることを確認しても、
        // それだけでは「期限が無い」ことの証明にならない: ワイヤーに届く前にリクエストを落とす後の変更
        // （検証での throw、追加された機能 pre-flight、`init` を転送しなくなったトランスポート）でも `signal` は
        // undefined のままでこのケースは緑になり、明示の `0` が R3-2 の警告する 24.8 日の期限に黙って変わってしまう。
        // だから先にリクエストの到達を固定し、次に期限を確認する。
        // `advanceTimersByTimeAsync` は投げっぱなし（fire-and-forget）の作成内部のマイクロタスク連鎖も消化するので、
        // リクエストがワイヤーに届くのを競合せずに待てる。
        await vi.advanceTimersByTimeAsync(100);
        const spawnCalls = fetchMock.mock.calls.filter(
          ([input]) => !String(input).endsWith('/capabilities'),
        );
        expect(spawnCalls.length).toBeGreaterThan(0);
        expect(spawnCalls[0]?.[1]?.signal).toBeUndefined();
        expect(signal).toBeUndefined();
        await vi.advanceTimersByTimeAsync(2_147_483_647);
        expect(spawnCalls.length).toBeGreaterThan(0);
        expect(signal).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】復元ルートでは、低い予算設定に下限を適用しない（下限は生成ルート専用）か。
    it('keeps a low restore pin unfloored on the restore route', async () => {
      // The floor above is deliberately spawn-only: restore keeps the
      // advertised budget as-is, so 5000 + 10s headroom still aborts at 15s.
      //
      // 日本語
      // 上の下限は意図的に生成専用: 復元は告知予算をそのまま使うので、5000 + 余裕 10 秒 = 15 秒で中断される。
      vi.useFakeTimers();
      try {
        let signal: AbortSignal | undefined;
        const fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.endsWith('/capabilities')) {
            return Promise.resolve(
              jsonResponse(200, {
                v: 1,
                mode: 'http-bridge',
                features: [],
                modelServices: [],
                limits: { sessionRestoreTimeoutMs: 5_000 },
              }),
            );
          }
          return new Promise<Response>((_resolve, reject) => {
            signal = init?.signal ?? undefined;
            signal?.addEventListener('abort', () => reject(signal?.reason), {
              once: true,
            });
          });
        }) as unknown as typeof globalThis.fetch;
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
        await client.capabilities();

        const outcome = client
          .loadSession('s-1')
          .catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(14_999);
        expect(signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(signal?.aborted).toBe(true);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(await outcome).toMatchObject({ name: 'TimeoutError' });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // 【補足】プロンプト送信 `prompt` のテスト。エージェントへのメッセージ送信の中核。
  // 1 セッションの保留プロンプト数をローカルでも数えて上限を守ること（スロットの確保と解放）、
  // 202 受理後に SSE でターン完了を待つ流れ、中断・エラー時のスロット解放漏れがないことを確認する。
  describe('prompt', () => {
    // 【補足】プロンプトのボディを POST し、エージェントの応答を返すか。
    it('POSTs the prompt body and returns the agent response', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { stopReason: 'end_turn' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const res = await client.prompt('s-1', {
        prompt: [{ type: 'text', text: 'hi' }],
      });
      expect(res.stopReason).toBe('end_turn');
      expect(calls[0]?.url).toBe('http://daemon/session/s-1/prompt');
      expect(calls[0]?.method).toBe('POST');
      const body = JSON.parse(calls[0]!.body!);
      expect(body.prompt).toEqual([{ type: 'text', text: 'hi' }]);
    });

    // 【補足】sessionId を URL エンコードするか。
    it('url-encodes the sessionId', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { stopReason: 'end_turn' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.prompt('with/slash', {
        prompt: [{ type: 'text', text: 'x' }],
      });
      expect(calls[0]?.url).toBe('http://daemon/session/with%2Fslash/prompt');
    });

    // 【補足】プロンプトにクライアント ID ヘッダーを付けるか。
    it('sends client identity header on prompts', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { stopReason: 'end_turn' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.prompt(
        's-1',
        { prompt: [{ type: 'text', text: 'hi' }] },
        undefined,
        'client-1',
      );
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    });

    // 【補足】呼び出し側の AbortSignal が fetch まで伝わるか。
    it('forwards a caller AbortSignal through to fetch (A-UsQ)', async () => {
      // The bridge already supports per-prompt cancellation via the
      // signal arg on `sendPrompt`; the SDK had the parameter wired
      // but no test, so a regression that dropped it on the floor
      // would silently leave callers unable to cancel.
      //
      // 日本語
      // ブリッジは `sendPrompt` の signal 引数によるプロンプト単位の取り消しを既にサポートしている。
      // SDK もパラメータは配線済みだったがテストが無く、それを落とす退行が起きても
      // 呼び出し側が黙って取り消せなくなるだけで気付けなかった。
      const fetch = vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener('abort', () =>
              rej(new DOMException('aborted', 'AbortError')),
            );
          }),
      ) as unknown as typeof globalThis.fetch;
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort(), 30);
      await expect(
        client.prompt(
          's-1',
          { prompt: [{ type: 'text', text: 'hi' }] },
          ctrl.signal,
        ),
      ).rejects.toThrow();
    });

    // 【補足】保留プロンプト上限に達したら、送信せずローカルで DaemonPendingPromptLimitError にするか。
    it('rejects locally when a session reaches the pending prompt cap', async () => {
      const { fetch, calls } = recordingFetch((req) => {
        if (req.url.endsWith('/session/s-1/prompt')) {
          return jsonResponse(202, { promptId: 'p-1', lastEventId: 0 });
        }
        if (req.url.endsWith('/session/s-1/events')) {
          return pendingSseResponse();
        }
        if (req.url.endsWith('/session/s-1/cancel')) {
          return new Response(null, { status: 204 });
        }
        return jsonResponse(500, { error: `unexpected ${req.url}` });
      });
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        maxPendingPromptsPerSession: 1,
      });
      const ctrl = new AbortController();
      const first = client
        .prompt(
          's-1',
          { prompt: [{ type: 'text', text: 'first' }] },
          ctrl.signal,
        )
        .catch((err: unknown) => err);

      await vi.waitFor(() => {
        expect(calls.filter((c) => c.url.endsWith('/events'))).toHaveLength(1);
      });
      const secondCtrl = new AbortController();
      const second = client
        .prompt(
          's-1',
          { prompt: [{ type: 'text', text: 'second' }] },
          secondCtrl.signal,
        )
        .catch((err: unknown) => err);
      try {
        const secondResult = await Promise.race<unknown>([
          second,
          new Promise((resolve) => setTimeout(() => resolve('timed-out'), 50)),
        ]);
        expect(secondResult).toBeInstanceOf(DaemonPendingPromptLimitError);
        expect((secondResult as Error).message).toContain('"s-1"');
        expect(calls.filter((c) => c.url.endsWith('/prompt'))).toHaveLength(1);
      } finally {
        ctrl.abort();
        secondCtrl.abort();
        await first;
        await second;
      }
    });

    // 【補足】サーバーの「キュー満杯」応答も同じ上限エラーに変換するか。
    it('maps server prompt queue full responses to the pending prompt limit error', async () => {
      const { fetch } = recordingFetch((req) => {
        if (req.url.endsWith('/session/s-1/prompt')) {
          return jsonResponse(503, {
            code: 'prompt_queue_full',
            error: 'queue full',
            sessionId: 's-1',
            limit: 5,
            pendingCount: 5,
          });
        }
        return jsonResponse(500, { error: `unexpected ${req.url}` });
      });
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        maxPendingPromptsPerSession: 0,
      });

      const result = await client
        .prompt('s-1', { prompt: [{ type: 'text', text: 'hi' }] })
        .catch((err: unknown) => err);

      expect(result).toBeInstanceOf(DaemonPendingPromptLimitError);
      expect(result).toMatchObject({
        sessionId: 's-1',
        limit: 5,
        pendingCount: 5,
      });
    });

    // 【補足】非ブロッキング（応答を待たない）プロンプトでも同様に変換するか。
    it('maps server prompt queue full responses on non-blocking prompts', async () => {
      const { fetch } = recordingFetch((req) => {
        if (req.url.endsWith('/session/s-1/prompt')) {
          return jsonResponse(503, {
            code: 'prompt_queue_full',
            error: 'queue full',
            sessionId: 's-1',
            limit: 7,
            pendingCount: 7,
          });
        }
        return jsonResponse(500, { error: `unexpected ${req.url}` });
      });
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
      });

      const result = await client
        .promptNonBlocking('s-1', {
          prompt: [{ type: 'text', text: 'hi' }],
        })
        .catch((err: unknown) => err);

      expect(result).toBeInstanceOf(DaemonPendingPromptLimitError);
      expect(result).toMatchObject({
        sessionId: 's-1',
        limit: 7,
        pendingCount: 7,
      });
    });

    // 【補足】リソースを固定（pin）したプロンプトはスナップショット機能を確認してから送り、受理内容を検証するか。
    it('requires snapshot capability before posting a pinned prompt and verifies its receipt', async () => {
      const digest = 'a'.repeat(64);
      const body = {
        prompt: [{ type: 'text' as const, text: 'hi' }],
        pinSkills: true,
        expectedSkillDigest: digest,
      };
      const { fetch, calls } = recordingFetch((req) =>
        req.url.endsWith('/capabilities')
          ? jsonResponse(200, { features: [] })
          : jsonResponse(500, { error: 'unexpected prompt' }),
      );
      await expect(
        new DaemonClient({ baseUrl: 'http://daemon', fetch }).promptNonBlocking(
          's-1',
          body,
        ),
      ).rejects.toBeInstanceOf(DaemonCapabilityMissingError);
      expect(calls).toHaveLength(1);

      let admittedDigest = digest;
      const { fetch: supported } = recordingFetch((req) =>
        req.url.endsWith('/capabilities')
          ? jsonResponse(200, { features: ['turn_skill_file_snapshot'] })
          : jsonResponse(202, {
              promptId: 'p-1',
              lastEventId: 1,
              skillDigest: admittedDigest,
            }),
      );
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch: supported,
      });
      await expect(
        client.promptNonBlocking('s-1', body),
      ).resolves.toMatchObject({
        promptId: 'p-1',
        skillDigest: digest,
      });
      admittedDigest = 'b'.repeat(64);
      await expect(client.promptNonBlocking('s-1', body)).rejects.toThrow(
        'did not confirm',
      );
    });

    // 【補足】固定プロンプトの受理応答に、使えるイベントカーソルとプロンプト ID が必須か。
    it('requires a usable event cursor and prompt identity in a pinned acceptance', async () => {
      for (const receipt of [
        { lastEventId: 0 },
        { promptId: 'p', lastEventId: -1 },
      ]) {
        const { fetch } = recordingFetch((req) =>
          req.url.endsWith('/capabilities')
            ? jsonResponse(200, { features: ['turn_skill_file_snapshot'] })
            : jsonResponse(202, { ...receipt, skillDigest: 'a'.repeat(64) }),
        );
        await expect(
          new DaemonClient({
            baseUrl: 'http://daemon',
            fetch,
          }).promptNonBlocking('s', {
            pinSkills: true,
            prompt: [{ type: 'text', text: 'test' }],
          }),
        ).rejects.toThrow('usable pinned prompt receipt');
      }
    });

    // 【補足】矛盾したリソース固定は、古いデーモンに接続する前に拒否するか。
    it('rejects inconsistent resource pinning before contacting a legacy daemon', async () => {
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, {}));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const prompt = [{ type: 'text' as const, text: 'test' }];
      for (const options of [
        { expectedSkillDigest: 'a'.repeat(64) },
        { pinExtensions: true, expectedExtensionGeneration: 1 },
        { pinSkills: true, pinExtensions: true },
        { pinSkills: true, expectedExtensionGeneration: 1 },
        { pinSkills: true, expectedSkillDigest: 'invalid' },
        {
          pinSkills: true,
          pinExtensions: true,
          expectedExtensionGeneration: -1,
        },
      ]) {
        await expect(
          client.promptNonBlocking('s-1', { prompt, ...options }),
        ).rejects.toThrow();
        await expect(
          client.prompt('s-1', { prompt, ...options }),
        ).rejects.toThrow();
      }
      expect(calls).toHaveLength(0);
    });

    // 【補足】ネイティブスキルのセッション効果機能を事前確認し、受理内容を検証するか。
    it('checks native skill session effects capability before sending and verifies its receipt', async () => {
      const body = {
        prompt: [{ type: 'text' as const, text: 'guarded' }],
        pinSkills: true,
        requireSessionSkillEffects: true,
      };
      let capable = false;
      const { fetch, calls } = recordingFetch((req) =>
        req.url.endsWith('/capabilities')
          ? jsonResponse(200, {
              features: capable
                ? [
                    'turn_skill_session_effects_check',
                    'turn_skill_file_snapshot',
                  ]
                : ['turn_skill_file_snapshot'],
            })
          : jsonResponse(202, {
              promptId: 'p-1',
              lastEventId: 0,
              skillDigest: 'a'.repeat(64),
            }),
      );
      const client = () =>
        new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client().promptNonBlocking('s-1', body),
      ).rejects.toBeInstanceOf(DaemonCapabilityMissingError);
      expect(calls).toHaveLength(1);
      capable = true;
      await expect(client().promptNonBlocking('s-1', body)).rejects.toThrow(
        'did not confirm the requested skill session effects',
      );
      expect(
        calls.filter((call) => call.url.endsWith('/session/s-1/prompt')),
      ).toHaveLength(1);
    });

    // 【補足】非ブロッキングプロンプトで不正クライアント ID 応答を適切なエラーに変換するか。
    it('maps invalid client id responses on non-blocking prompts', async () => {
      const { fetch, calls } = recordingFetch((req) => {
        if (req.url.endsWith('/session/s-1/prompt')) {
          return jsonResponse(400, {
            code: 'invalid_client_id',
            error: 'unknown client',
            sessionId: 's-1',
            clientId: 'client-stale',
          });
        }
        return jsonResponse(500, { error: `unexpected ${req.url}` });
      });
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
      });

      const result = await client
        .promptNonBlocking(
          's-1',
          {
            prompt: [{ type: 'text', text: 'hi' }],
          },
          undefined,
          'client-stale',
        )
        .catch((err: unknown) => err);

      expect(result).toBeInstanceOf(DaemonHttpError);
      expect(result).toMatchObject({
        status: 400,
        body: {
          code: 'invalid_client_id',
          sessionId: 's-1',
          clientId: 'client-stale',
        },
      });
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-stale');
    });

    // 【補足】ブロッキングプロンプトで不正クライアント ID 応答のあと、ローカルのスロットを解放するか。
    it('releases the local prompt slot after invalid client id responses on blocking prompts', async () => {
      let promptRequests = 0;
      const { fetch, calls } = recordingFetch((req) => {
        if (req.url.endsWith('/session/s-1/prompt')) {
          promptRequests += 1;
          if (promptRequests === 1) {
            return jsonResponse(400, {
              code: 'invalid_client_id',
              error: 'unknown client',
              sessionId: 's-1',
              clientId: 'client-stale',
            });
          }
          return jsonResponse(202, {
            promptId: `p-${promptRequests}`,
            lastEventId: 0,
          });
        }
        if (req.url.endsWith('/session/s-1/events')) {
          return sseResponse(
            `id: 1\nevent: turn_complete\ndata: {"id":1,"v":1,"type":"turn_complete","data":{"promptId":"p-${promptRequests}","stopReason":"end_turn"}}\n\n`,
          );
        }
        return jsonResponse(500, { error: `unexpected ${req.url}` });
      });
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        maxPendingPromptsPerSession: 1,
      });

      const result = await client
        .prompt(
          's-1',
          {
            prompt: [{ type: 'text', text: 'hi' }],
          },
          undefined,
          'client-stale',
        )
        .catch((err: unknown) => err);

      expect(result).toBeInstanceOf(DaemonHttpError);
      expect(result).toMatchObject({
        status: 400,
        body: {
          code: 'invalid_client_id',
          sessionId: 's-1',
          clientId: 'client-stale',
        },
      });
      await expect(
        client.prompt('s-1', {
          prompt: [{ type: 'text', text: 'after stale client' }],
        }),
      ).resolves.toEqual({ stopReason: 'end_turn' });
      expect(calls.filter((c) => c.url.endsWith('/prompt'))).toHaveLength(2);
    });

    // 【補足】既に中断済みのシグナルならスロットを確保しないか。
    it('does not reserve a local prompt slot for a pre-aborted signal', async () => {
      const { fetch, calls } = recordingFetch((req) => {
        if (req.url.endsWith('/session/s-1/prompt')) {
          return jsonResponse(202, { promptId: 'p-1', lastEventId: 0 });
        }
        if (req.url.endsWith('/session/s-1/events')) {
          return pendingSseResponse();
        }
        if (req.url.endsWith('/session/s-1/cancel')) {
          return new Response(null, { status: 204 });
        }
        return jsonResponse(500, { error: `unexpected ${req.url}` });
      });
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        maxPendingPromptsPerSession: 1,
      });
      const aborted = new AbortController();
      aborted.abort();

      await expect(
        client.prompt(
          's-1',
          { prompt: [{ type: 'text', text: 'pre-aborted' }] },
          aborted.signal,
        ),
      ).rejects.toThrow();
      expect(calls.filter((c) => c.url.endsWith('/prompt'))).toHaveLength(0);

      const activeAbort = new AbortController();
      const active = client
        .prompt(
          's-1',
          { prompt: [{ type: 'text', text: 'active' }] },
          activeAbort.signal,
        )
        .catch((err: unknown) => err);
      await vi.waitFor(() => {
        expect(calls.filter((c) => c.url.endsWith('/events'))).toHaveLength(1);
      });
      expect(calls.filter((c) => c.url.endsWith('/prompt'))).toHaveLength(1);

      activeAbort.abort();
      await active;
    });

    // 【補足】ターン完了でローカルの保留スロットを解放するか。
    it('releases the local pending prompt slot after turn completion', async () => {
      let nextPromptId = 0;
      const { fetch, calls } = recordingFetch((req) => {
        if (req.url.endsWith('/session/s-1/prompt')) {
          nextPromptId += 1;
          return jsonResponse(202, {
            promptId: `p-${nextPromptId}`,
            lastEventId: 0,
          });
        }
        if (req.url.endsWith('/session/s-1/events')) {
          const promptId = `p-${nextPromptId}`;
          return sseResponse(
            `id: 1\nevent: turn_complete\ndata: {"id":1,"v":1,"type":"turn_complete","data":{"promptId":"${promptId}","stopReason":"end_turn"}}\n\n`,
          );
        }
        return jsonResponse(500, { error: `unexpected ${req.url}` });
      });
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        maxPendingPromptsPerSession: 1,
      });

      await expect(
        client.prompt('s-1', { prompt: [{ type: 'text', text: 'first' }] }),
      ).resolves.toEqual({ stopReason: 'end_turn' });
      await expect(
        client.prompt('s-1', { prompt: [{ type: 'text', text: 'second' }] }),
      ).resolves.toEqual({ stopReason: 'end_turn' });
      expect(calls.filter((c) => c.url.endsWith('/prompt'))).toHaveLength(2);
    });

    // 【補足】202 応答のイベントエポック（eventEpoch）を完了待ち SSE 購読に渡すか。
    it('passes the 202 envelope eventEpoch to the turn-completion subscription (DAEMON-001)', async () => {
      // A daemon restart between the 202 accept and the follow-up
      // subscription must surface as an epoch mismatch, so the cursor
      // and the epoch from the same envelope have to travel together.
      //
      // 日本語
      // 202 受理から後続の購読までの間にデーモンが再起動した場合は、エポック不一致として表面化させなければならない。
      // そのためカーソルと、同じ応答から得たエポックは必ずセットで運ぶ。
      const { fetch, calls } = recordingFetch((req) => {
        if (req.url.endsWith('/session/s-1/prompt')) {
          return jsonResponse(202, {
            promptId: 'p-1',
            lastEventId: 5,
            eventEpoch: 'epoch-202',
          });
        }
        if (req.url.endsWith('/session/s-1/events')) {
          return sseResponse(
            'id: 6\nevent: turn_complete\ndata: {"id":6,"v":1,"type":"turn_complete","data":{"promptId":"p-1","stopReason":"end_turn"}}\n\n',
          );
        }
        return jsonResponse(500, { error: `unexpected ${req.url}` });
      });
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.prompt('s-1', { prompt: [{ type: 'text', text: 'hi' }] }),
      ).resolves.toEqual({ stopReason: 'end_turn' });

      const eventsCall = calls.find((c) => c.url.endsWith('/events'));
      expect(eventsCall?.headers['last-event-id']).toBe('5');
      expect(eventsCall?.headers['x-qwen-event-epoch']).toBe('epoch-202');
    });

    // 【補足】古いデーモンで eventEpoch が無ければエポックヘッダーを付けないか。
    it('omits the epoch header when the 202 envelope has no eventEpoch (older daemon)', async () => {
      const { fetch, calls } = recordingFetch((req) => {
        if (req.url.endsWith('/session/s-1/prompt')) {
          return jsonResponse(202, { promptId: 'p-1', lastEventId: 5 });
        }
        if (req.url.endsWith('/session/s-1/events')) {
          return sseResponse(
            'id: 6\nevent: turn_complete\ndata: {"id":6,"v":1,"type":"turn_complete","data":{"promptId":"p-1","stopReason":"end_turn"}}\n\n',
          );
        }
        return jsonResponse(500, { error: `unexpected ${req.url}` });
      });
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.prompt('s-1', { prompt: [{ type: 'text', text: 'hi' }] }),
      ).resolves.toEqual({ stopReason: 'end_turn' });

      const eventsCall = calls.find((c) => c.url.endsWith('/events'));
      expect(eventsCall?.headers['last-event-id']).toBe('5');
      expect(eventsCall?.headers['x-qwen-event-epoch']).toBeUndefined();
    });

    // 【補足】turn_error イベントでもスロットを解放するか。
    it('releases the local pending prompt slot after turn_error', async () => {
      let nextPromptId = 0;
      const { fetch, calls } = recordingFetch((req) => {
        if (req.url.endsWith('/session/s-1/prompt')) {
          nextPromptId += 1;
          return jsonResponse(202, {
            promptId: `p-${nextPromptId}`,
            lastEventId: 0,
          });
        }
        if (req.url.endsWith('/session/s-1/events')) {
          const promptId = `p-${nextPromptId}`;
          const eventType = promptId === 'p-1' ? 'turn_error' : 'turn_complete';
          const data =
            promptId === 'p-1'
              ? { promptId, message: 'failed', code: 'turn_failed' }
              : { promptId, stopReason: 'end_turn' };
          return sseResponse(
            `id: 1\nevent: ${eventType}\ndata: ${JSON.stringify({
              id: 1,
              v: 1,
              type: eventType,
              data,
            })}\n\n`,
          );
        }
        return jsonResponse(500, { error: `unexpected ${req.url}` });
      });
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        maxPendingPromptsPerSession: 1,
      });

      await expect(
        client.prompt('s-1', { prompt: [{ type: 'text', text: 'first' }] }),
      ).rejects.toThrow('failed');
      await expect(
        client.prompt('s-1', { prompt: [{ type: 'text', text: 'second' }] }),
      ).resolves.toEqual({ stopReason: 'end_turn' });
      expect(calls.filter((c) => c.url.endsWith('/prompt'))).toHaveLength(2);
    });

    // 【補足】SSE が終了した場合もスロットを解放するか。
    it('releases the local pending prompt slot when SSE ends', async () => {
      let nextPromptId = 0;
      const { fetch, calls } = recordingFetch((req) => {
        if (req.url.endsWith('/session/s-1/prompt')) {
          nextPromptId += 1;
          return jsonResponse(202, {
            promptId: `p-${nextPromptId}`,
            lastEventId: 0,
          });
        }
        if (req.url.endsWith('/session/s-1/events')) {
          if (nextPromptId === 1) return sseResponse('');
          return sseResponse(
            'id: 1\nevent: turn_complete\ndata: {"id":1,"v":1,"type":"turn_complete","data":{"promptId":"p-2","stopReason":"end_turn"}}\n\n',
          );
        }
        return jsonResponse(500, { error: `unexpected ${req.url}` });
      });
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        maxPendingPromptsPerSession: 1,
      });

      await expect(
        client.prompt('s-1', { prompt: [{ type: 'text', text: 'first' }] }),
      ).rejects.toThrow('SSE stream ended');
      await expect(
        client.prompt('s-1', { prompt: [{ type: 'text', text: 'second' }] }),
      ).resolves.toEqual({ stopReason: 'end_turn' });
      expect(calls.filter((c) => c.url.endsWith('/prompt'))).toHaveLength(2);
    });

    // 【補足】SSE が呼び出し側の理由で reject した場合、受理済みターンを取り消すか（パラメータ化）。
    it.each([
      { reason: 'caller stopped', expected: 'interrupted' },
      { reason: undefined, expected: 'interrupted' },
      { reason: new Error('caller stopped'), expected: 'interrupted' },
    ])(
      'cancels an accepted turn when SSE rejects the caller reason ($expected)',
      async ({ reason, expected }) => {
        const { fetch, calls } = recordingFetch((req) => {
          if (req.url.endsWith('/prompt'))
            return jsonResponse(202, { promptId: 'p-1', lastEventId: 0 });
          if (req.url.endsWith('/events'))
            return new Promise<Response>((_resolve, reject) => {
              req.signal!.addEventListener(
                'abort',
                () => reject(req.signal!.reason),
                { once: true },
              );
            });
          if (req.url.endsWith('/cancel'))
            return new Response(null, { status: 204 });
          return jsonResponse(500, { error: 'unexpected request' });
        });
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
        const controller = new AbortController();
        const result = client
          .prompt(
            's-1',
            { prompt: [{ type: 'text', text: 'work' }] },
            controller.signal,
          )
          .catch((error: unknown) => error);
        await vi.waitFor(() =>
          expect(calls.some((call) => call.url.endsWith('/events'))).toBe(true),
        );
        controller.abort(reason);
        const error = await result;
        expect(error).toBeInstanceOf(Error);
        if (!(reason instanceof Error))
          expect(error).toMatchObject({ name: 'AbortError' });
        else expect(error).toBe(reason);
        await vi.waitFor(() =>
          expect(
            calls.filter((call) => call.url.endsWith('/cancel')),
          ).toHaveLength(1),
        );
        expect(
          JSON.parse(calls.find((call) => call.url.endsWith('/cancel'))!.body!),
        ).toEqual({ _meta: { 'qwen.cancelReason': expected } });
      },
    );

    // 【補足】接続済み SSE のボディが中断されたら受理済みターンを取り消すか。
    it('cancels an accepted turn when an already connected SSE body is aborted', async () => {
      let reading = false;
      const { fetch, calls } = recordingFetch((req) => {
        if (req.url.endsWith('/prompt'))
          return jsonResponse(202, { promptId: 'p-1', lastEventId: 0 });
        if (req.url.endsWith('/events'))
          return new Response(
            new ReadableStream<Uint8Array>({
              start(stream) {
                stream.enqueue(new TextEncoder().encode(': connected\n\n'));
              },
              pull() {
                reading = true;
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } },
          );
        if (req.url.endsWith('/cancel'))
          return new Response(null, { status: 204 });
        return jsonResponse(500, { error: 'unexpected request' });
      });
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const controller = new AbortController();
      const result = client
        .prompt(
          's-1',
          { prompt: [{ type: 'text', text: 'work' }] },
          controller.signal,
        )
        .catch((error: unknown) => error);
      await vi.waitFor(() => expect(reading).toBe(true));
      controller.abort('caller stopped');
      expect(await result).toMatchObject({ name: 'AbortError' });
      await vi.waitFor(() =>
        expect(
          calls.filter((call) => call.url.endsWith('/cancel')),
        ).toHaveLength(1),
      );
      expect(
        JSON.parse(calls.find((call) => call.url.endsWith('/cancel'))!.body!),
      ).toEqual({ _meta: { 'qwen.cancelReason': 'interrupted' } });
    });

    // 【補足】呼び出し側の中断後にスロットを解放するか。
    it('releases the local pending prompt slot after caller abort', async () => {
      let nextPromptId = 0;
      const { fetch, calls } = recordingFetch((req) => {
        if (req.url.endsWith('/session/s-1/prompt')) {
          nextPromptId += 1;
          return jsonResponse(202, {
            promptId: `p-${nextPromptId}`,
            lastEventId: 0,
          });
        }
        if (req.url.endsWith('/session/s-1/events')) {
          if (nextPromptId === 1) return pendingSseResponse();
          return sseResponse(
            'id: 1\nevent: turn_complete\ndata: {"id":1,"v":1,"type":"turn_complete","data":{"promptId":"p-2","stopReason":"end_turn"}}\n\n',
          );
        }
        if (req.url.endsWith('/session/s-1/cancel')) {
          return new Response(null, { status: 204 });
        }
        return jsonResponse(500, { error: `unexpected ${req.url}` });
      });
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        maxPendingPromptsPerSession: 1,
      });
      const ctrl = new AbortController();
      const first = client.prompt(
        's-1',
        { prompt: [{ type: 'text', text: 'first' }] },
        ctrl.signal,
      );
      await vi.waitFor(() => {
        expect(calls.filter((c) => c.url.endsWith('/events'))).toHaveLength(1);
      });

      ctrl.abort();
      await expect(first).rejects.toThrow();
      await expect(
        client.prompt('s-1', { prompt: [{ type: 'text', text: 'second' }] }),
      ).resolves.toEqual({ stopReason: 'end_turn' });
      expect(calls.filter((c) => c.url.endsWith('/prompt'))).toHaveLength(2);
    });
  });

  // 【補足】既存セッションの読み込み（load、履歴リプレイ付き）と再開（resume）のテスト。
  // ボディの組み立てに加え、復元タイムアウトの決め方（呼び出し単位 > クライアント全体 > 告知予算 > 既定 70 秒）を確認する。
  describe('loadSession / resumeSession', () => {
    // 【補足】`/session/:id/load` に任意の cwd を付けて POST するか。
    it('POSTs /session/:id/load with optional cwd', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: false,
          state: { configOptions: [] },
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const session = await client.loadSession('s-1', {
        workspaceCwd: '/work/a',
        liveReplayMode: 'summary',
        compactedReplayMode: 'summary',
        timeoutMs: 0,
      });

      expect(session.state).toEqual({ configOptions: [] });
      expect(calls[0]?.url).toBe('http://daemon/session/s-1/load');
      expect(calls[0]?.method).toBe('POST');
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        cwd: '/work/a',
        liveReplayMode: 'summary',
        compactedReplayMode: 'summary',
      });
      expect(calls[0]?.signal).toBeNull();
    });

    // 【補足】復元要求にクライアント ID ヘッダーを付けるか。
    it('sends client identity headers on restore requests', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: 'client-1',
          state: {},
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.loadSession('s-1', {}, 'client-1');
      await client.resumeSession('s-1', {}, 'client-1');

      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
      expect(calls[1]?.headers['x-qwen-client-id']).toBe('client-1');
    });

    // 【補足】`/session/:id/resume` で cwd が無ければ省略するか。
    it('POSTs /session/:id/resume and omits cwd when absent', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/bound',
          attached: false,
          state: {},
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.resumeSession('with/slash');

      expect(calls[0]?.url).toBe('http://daemon/session/with%2Fslash/resume');
      expect(JSON.parse(calls[0]!.body!)).toEqual({});
    });

    // 【補足】resume のボディから load 専用のリプレイ用フィールドを除くか。
    it('omits load-only replay fields from the resume wire body', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/w',
          attached: false,
          state: {},
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      // Untyped (plain-JS) callers can still pass the load-shaped request;
      // the wire builder keeps dropping the load-only fields on resume.
      //
      // 日本語
      // 型の無い（素の JS の）呼び出し元は今でも load 形式のリクエストを渡せる。
      // ワイヤー用ビルダーは resume では load 専用フィールドを落とし続ける。
      await client.resumeSession('s-1', {
        workspaceCwd: '/w',
        historyPageSize: 100,
        liveReplayMode: 'summary',
        compactedReplayMode: 'summary',
      } as RestoreSessionRequest);

      expect(calls[0]?.url).toBe('http://daemon/session/s-1/resume');
      expect(JSON.parse(calls[0]!.body!)).toEqual({ cwd: '/w' });
    });

    // 【補足】ソース機能がないデーモンには、復元時のソースメタデータを送らないか。
    it.each(['load', 'resume'] as const)(
      'omits restore source metadata over %s when the daemon lacks the capability',
      async (action) => {
        const { fetch, calls } = recordingFetch((request) =>
          request.url.endsWith('/capabilities')
            ? jsonResponse(200, {
                v: 1,
                mode: 'http-bridge',
                features: ['session_restore'],
                modelServices: [],
              })
            : jsonResponse(200, {
                sessionId: 's-1',
                workspaceCwd: '/work/a',
                attached: false,
                state: {},
              }),
        );
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

        if (action === 'load') {
          await client.loadSession('s-1', {
            workspaceCwd: '/work/a',
            sourceType: 'channel',
            sourceId: 'dingtalk-main',
          });
        } else {
          await client.resumeSession('s-1', {
            workspaceCwd: '/work/a',
            sourceType: 'channel',
            sourceId: 'dingtalk-main',
          });
        }

        expect(calls.map((call) => call.url)).toEqual([
          'http://daemon/capabilities',
          `http://daemon/session/s-1/${action}`,
        ]);
        expect(JSON.parse(calls[1]!.body!)).toEqual({ cwd: '/work/a' });
      },
    );

    // 【補足】ソース機能の確認自体が失敗したら、安全側に倒して（fail closed）失敗させるか。
    it.each(['load', 'resume'] as const)(
      'fails %s closed when source capability probing fails',
      async (action) => {
        const { fetch, calls } = recordingFetch((request) =>
          request.url.endsWith('/capabilities')
            ? jsonResponse(500, { error: 'capabilities unavailable' })
            : jsonResponse(200, {
                sessionId: 's-1',
                workspaceCwd: '/work/a',
                attached: false,
                state: {},
              }),
        );
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

        const restore =
          action === 'load'
            ? client.loadSession('s-1', {
                sourceType: 'channel',
                sourceId: 'dingtalk-main',
              })
            : client.resumeSession('s-1', {
                sourceType: 'channel',
                sourceId: 'dingtalk-main',
              });

        await expect(restore).rejects.toMatchObject({
          status: 500,
        });
        expect(calls.map((call) => call.url)).toEqual([
          'http://daemon/capabilities',
        ]);
      },
    );

    // 【補足】復元失敗を DaemonHttpError にするか。
    it('throws DaemonHttpError on restore failures', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(404, { error: 'missing' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(client.loadSession('missing')).rejects.toMatchObject({
        status: 404,
      });
    });

    // 【補足】復元は汎用 30 秒ではなく 70 秒（デーモン予算 60 秒 + 余裕 10 秒）を使うか。
    it('uses a 70s restore timeout instead of the generic 30s default', async () => {
      vi.useFakeTimers();
      try {
        let signal: AbortSignal | undefined;
        const fetch = vi.fn(
          (_input: RequestInfo | URL, init?: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
              signal = init?.signal ?? undefined;
              signal?.addEventListener('abort', () => reject(signal?.reason), {
                once: true,
              });
            }),
        ) as unknown as typeof globalThis.fetch;
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
        const restore = client.loadSession('slow-session');
        const outcome = restore.catch((error: unknown) => error);
        // Pin the exact boundary, not a range. The default is the 60s daemon
        // budget plus 10s of headroom; collapsing it onto the server budget
        // would make the client abort race the daemon's own deadline and cost
        // the caller the structured retryable 504 this exists to deliver.
        //
        // 日本語
        // 範囲ではなく境界値そのものを固定する。既定値はデーモン予算 60 秒 + 余裕 10 秒。サーバー予算と同じにすると、
        // クライアントの中断がデーモン自身の期限と競合し、この仕組みが届けるはずの構造化された
        // リトライ可能な 504 を呼び出し側が受け取れなくなる。
        await vi.advanceTimersByTimeAsync(69_999);
        expect(signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(await outcome).toMatchObject({ name: 'TimeoutError' });
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】呼び出し単位のタイムアウトに負数・小数・NaN を渡したら拒否するか。
    it.each([-1, 1.5, Number.NaN])(
      'rejects a per-request restore timeout of %s',
      async (timeoutMs) => {
        const fetch = vi.fn() as unknown as typeof globalThis.fetch;
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
        await expect(
          client.loadSession('slow-session', { timeoutMs }),
        ).rejects.toThrow(TypeError);
        expect(fetch).not.toHaveBeenCalled();
      },
    );

    // 【補足】タイマー上限を超える呼び出し単位のタイムアウトは「クライアントタイマーなし」として扱うか。
    it('disables the client timer for a per-request timeout past the ceiling', async () => {
      // Not a rejection: an over-ceiling delay is treated as "no client timer",
      // matching the derived-capability path. The hazard being defended is
      // `setTimeout` compressing such a delay to about a millisecond, which
      // would abort the restore immediately with a spurious TimeoutError.
      //
      // 日本語
      // 拒否ではない: 上限超えの遅延は、導出した機能値の経路と同じく「クライアントタイマーなし」として扱う。
      // 防いでいる危険は、`setTimeout` がそのような遅延を約 1ms に縮めてしまうこと。そうなると復元が直ちに
      // 偽の TimeoutError で中断される。
      vi.useFakeTimers();
      try {
        let signal: AbortSignal | undefined;
        const fetch = vi.fn(
          (_input: RequestInfo | URL, init?: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
              signal = init?.signal ?? undefined;
              signal?.addEventListener('abort', () => reject(signal?.reason), {
                once: true,
              });
            }),
        ) as unknown as typeof globalThis.fetch;
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
        const outcome = client
          .loadSession('slow-session', { timeoutMs: 2_147_483_648 })
          .catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(0);
        expect(fetch).toHaveBeenCalledOnce();
        // No abort signal is attached at all — the request is left to the
        // daemon's own deadline rather than a client timer that would fire in
        // about a millisecond.
        //
        // 日本語
        // 中断シグナルを一切付けない。約 1ms で発火してしまうクライアントタイマーではなく、
        // デーモン自身の期限に任せる。
        expect(signal).toBeUndefined();
        await vi.advanceTimersByTimeAsync(300_000);
        void outcome;
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】呼び出し単位のタイムアウトがクライアント全体の明示値より優先されるか。
    it('honors per-request timeout before an explicit global timeout', async () => {
      vi.useFakeTimers();
      try {
        let signal: AbortSignal | undefined;
        const fetch = vi.fn(
          (_input: RequestInfo | URL, init?: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
              signal = init?.signal ?? undefined;
              signal?.addEventListener('abort', () => reject(signal?.reason), {
                once: true,
              });
            }),
        ) as unknown as typeof globalThis.fetch;
        const client = new DaemonClient({
          baseUrl: 'http://daemon',
          fetch,
          fetchTimeoutMs: 20_000,
        });
        const restore = client.resumeSession('slow-session', {
          timeoutMs: 25_000,
        });
        const outcome = restore.catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(await outcome).toMatchObject({ name: 'TimeoutError' });
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】呼び出し単位の指定がなければクライアント全体の明示値を使うか。
    it('uses an explicit global timeout when the request has no override', async () => {
      vi.useFakeTimers();
      try {
        let signal: AbortSignal | undefined;
        const fetch = vi.fn(
          (_input: RequestInfo | URL, init?: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
              signal = init?.signal ?? undefined;
              signal?.addEventListener('abort', () => reject(signal?.reason), {
                once: true,
              });
            }),
        ) as unknown as typeof globalThis.fetch;
        const client = new DaemonClient({
          baseUrl: 'http://daemon',
          fetch,
          fetchTimeoutMs: 20_000,
        });
        const restore = client.loadSession('slow-session');
        const outcome = restore.catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(await outcome).toMatchObject({ name: 'TimeoutError' });
        expect(signal?.aborted).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】REST / ACP-HTTP / ACP-WS いずれのトランスポートでもタイムアウトした復元を中断するか。
    it.each(['rest', 'acp-http', 'acp-ws'] as const)(
      'aborts a timed-out restore over %s transport',
      async (transportType) => {
        vi.useFakeTimers();
        try {
          let observedSignal: AbortSignal | undefined;
          const transport: DaemonTransport = {
            type: transportType,
            supportsReplay: transportType !== 'acp-ws',
            connected: true,
            fetch: vi.fn(
              (_url: string, init: RequestInit) =>
                new Promise<Response>((_resolve, reject) => {
                  observedSignal = init.signal ?? undefined;
                  observedSignal?.addEventListener(
                    'abort',
                    () => reject(observedSignal?.reason),
                    { once: true },
                  );
                }),
            ),
            async *subscribeEvents() {},
            dispose() {},
          };
          const client = new DaemonClient({
            baseUrl: 'http://daemon',
            transport,
          });
          const restore = client.loadSession('slow-session', {
            timeoutMs: 5_000,
          });
          const outcome = restore.catch((error: unknown) => error);

          await vi.advanceTimersByTimeAsync(5_000);

          expect(await outcome).toMatchObject({ name: 'TimeoutError' });
          expect(observedSignal?.aborted).toBe(true);
        } finally {
          vi.useRealTimers();
        }
      },
    );

    // 【補足】告知された復元予算をキャッシュし、暗黙の capabilities 取得は行わないか。
    it('caches the advertised restore budget without implicit capability fetches', async () => {
      vi.useFakeTimers();
      try {
        let restoreSignal: AbortSignal | undefined;
        const fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.endsWith('/capabilities')) {
            return Promise.resolve(
              jsonResponse(200, {
                v: 1,
                mode: 'http-bridge',
                features: [],
                modelServices: [],
                limits: { sessionRestoreTimeoutMs: 80_000 },
              }),
            );
          }
          return new Promise<Response>((_resolve, reject) => {
            restoreSignal = init?.signal ?? undefined;
            restoreSignal?.addEventListener(
              'abort',
              () => reject(restoreSignal?.reason),
              { once: true },
            );
          });
        }) as unknown as typeof globalThis.fetch;
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
        await client.capabilities();
        const restore = client.loadSession('slow-session');
        const outcome = restore.catch((error: unknown) => error);
        expect(fetch).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(89_999);
        expect(restoreSignal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(await outcome).toMatchObject({ name: 'TimeoutError' });
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】新しい取得が 200（空）や 503 でも、直近の成功した復元予算を保持するか。
    it.each([200, 503])(
      'keeps the latest successful restore budget when newer discovery returns %s',
      async (newerStatus) => {
        vi.useFakeTimers();
        try {
          let restoreSignal: AbortSignal | undefined;
          let resolveOlder!: (response: Response) => void;
          let discoveryCalls = 0;
          const fetch = vi.fn(
            (input: RequestInfo | URL, init?: RequestInit) => {
              const url = String(input);
              if (url.endsWith('/capabilities')) {
                if (++discoveryCalls === 1)
                  return new Promise<Response>((resolve) => {
                    resolveOlder = resolve;
                  });
                return Promise.resolve(
                  jsonResponse(newerStatus, {
                    v: 1,
                    features: [],
                    limits: { sessionRestoreTimeoutMs: 120_000 },
                  }),
                );
              }
              return new Promise<Response>((_resolve, reject) => {
                restoreSignal = init?.signal ?? undefined;
                restoreSignal?.addEventListener(
                  'abort',
                  () => reject(restoreSignal?.reason),
                  { once: true },
                );
              });
            },
          ) as unknown as typeof globalThis.fetch;
          const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
          const older = client.capabilities();
          await client.capabilities().catch(() => undefined);
          resolveOlder(
            jsonResponse(200, {
              v: 1,
              features: [],
              limits: { sessionRestoreTimeoutMs: 80_000 },
            }),
          );
          await older;
          const restore = client.loadSession('slow-session');
          const outcome = restore.catch((error: unknown) => error);
          expect(fetch).toHaveBeenCalledTimes(3);
          await vi.advanceTimersByTimeAsync(
            newerStatus === 200 ? 129_999 : 89_999,
          );
          expect(restoreSignal?.aborted).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
          expect(await outcome).toMatchObject({ name: 'TimeoutError' });
        } finally {
          vi.useRealTimers();
        }
      },
    );

    // 【補足】クライアント全体の明示タイムアウトが告知予算より優先されるか。
    it('lets an explicit global timeout win over the advertised budget', async () => {
      // Precedence, not just each branch in isolation: reordering the last two
      // branches to prefer the advertised budget would silently stretch a
      // caller's configured 20s SLA to 90s with every other test still green.
      //
      // 日本語
      // 各分岐単独ではなく優先順位を確認する: 最後の 2 分岐の順序を入れ替えて告知予算を優先するようにすると、
      // 呼び出し側が設定した 20 秒の SLA が黙って 90 秒に伸び、しかも他のテストは全部緑のままになる。
      vi.useFakeTimers();
      try {
        let restoreSignal: AbortSignal | undefined;
        const fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.endsWith('/capabilities')) {
            return Promise.resolve(
              jsonResponse(200, {
                v: 1,
                mode: 'http-bridge',
                features: [],
                modelServices: [],
                limits: { sessionRestoreTimeoutMs: 80_000 },
              }),
            );
          }
          return new Promise<Response>((_resolve, reject) => {
            restoreSignal = init?.signal ?? undefined;
            restoreSignal?.addEventListener(
              'abort',
              () => reject(restoreSignal?.reason),
              { once: true },
            );
          });
        }) as unknown as typeof globalThis.fetch;
        const client = new DaemonClient({
          baseUrl: 'http://daemon',
          fetch,
          fetchTimeoutMs: 20_000,
        });
        await client.capabilities();

        const outcome = client
          .loadSession('slow-session')
          .catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(19_999);
        expect(restoreSignal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(await outcome).toMatchObject({ name: 'TimeoutError' });
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】導出した復元タイマーが JavaScript の上限を超える場合はタイマーを無効にするか。
    it('disables a derived restore timer beyond the JavaScript ceiling', async () => {
      const { fetch, calls } = recordingFetch((req) =>
        req.url.endsWith('/capabilities')
          ? jsonResponse(200, {
              v: 1,
              mode: 'http-bridge',
              features: [],
              modelServices: [],
              limits: { sessionRestoreTimeoutMs: 2_147_483_647 },
            })
          : jsonResponse(200, {
              sessionId: 's-1',
              workspaceCwd: '/work/a',
              attached: false,
              state: {},
            }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.capabilities();
      await client.loadSession('s-1');

      expect(calls).toHaveLength(2);
      expect(calls[1]?.signal).toBeNull();
    });
  });

  // 【補足】セッションの分岐（branch。会話を途中から枝分かれさせる）のテスト。
  describe('branchSession', () => {
    // 【補足】v1 の「最新状態からの分岐」がすぐ使える形で返るか。
    it('keeps the v1 latest-state branch immediately usable', async () => {
      const reply = {
        sessionId: 'branch-live',
        workspaceCwd: '/work/a',
        attached: false,
        clientId: 'branch-client',
        state: {},
        displayName: 'Live branch',
        forkedFrom: {
          sessionId: 'source-1',
          displayName: 'Source session',
        },
      };
      const { fetch, calls } = recordingFetch((req) =>
        req.url.endsWith('/branch')
          ? jsonResponse(201, reply)
          : jsonResponse(200, { stopReason: 'end_turn' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const request: BranchSessionRequest = { name: 'Live branch' };

      const branch = await client.branchSession('source-1', request);
      await client.prompt(
        branch.sessionId,
        { prompt: [{ type: 'text', text: 'continue' }] },
        undefined,
        branch.clientId,
      );

      expect(branch).toEqual(reply);
      expect(calls[1]?.url).toBe('http://daemon/session/branch-live/prompt');
      expect(calls[1]?.headers['x-qwen-client-id']).toBe('branch-client');
    });

    // 【補足】過去のチェックポイントからの分岐をエンコード済みルートに POST するか。
    it('posts the historical checkpoint to the encoded session route', async () => {
      const reply = {
        sessionId: 'branch-1',
        displayName: 'Historical branch',
        forkedFrom: {
          sessionId: 'source/1',
          displayName: 'Source session',
        },
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(201, reply));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.branchSession(
          'source/1',
          {
            name: 'Historical branch',
            atRecordId: 'checkpoint-1',
          },
          'client-1',
        ),
      ).resolves.toEqual(reply);

      expect(calls[0]?.url).toBe('http://daemon/session/source%2F1/branch');
      expect(calls[0]?.method).toBe('POST');
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        name: 'Historical branch',
        atRecordId: 'checkpoint-1',
      });
    });

    // 【補足】過去からの分岐で worktree 隔離指定を送るか。
    it('posts worktree isolation for a historical branch', async () => {
      const reply = {
        sessionId: 'branch-worktree',
        workspaceCwd: '/work/a',
        currentCwd: '/repo/.qwen/worktrees/branch-worktree',
        attached: false,
        clientId: 'branch-client',
        state: {},
        displayName: 'Worktree branch',
        forkedFrom: {
          sessionId: 'source-1',
          displayName: 'Source session',
        },
        worktree: {
          slug: 'branch-worktree',
          path: '/repo/.qwen/worktrees/branch-worktree',
          branch: 'worktree-branch-worktree',
        },
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(201, reply));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const result = await client.branchSession('source-1', {
        name: 'Worktree branch',
        atRecordId: 'checkpoint-1',
        worktree: {},
      });

      expect(result).toEqual(reply);
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        name: 'Worktree branch',
        atRecordId: 'checkpoint-1',
        worktree: {},
      });
    });

    // 【補足】分岐専用の期限で分岐要求を中断するか。
    it('aborts a branch request after the branch-specific deadline', async () => {
      vi.useFakeTimers();
      let requestSignal: AbortSignal | null | undefined;
      const fetch = vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            requestSignal = init?.signal;
            requestSignal?.addEventListener(
              'abort',
              () => reject(requestSignal?.reason),
              { once: true },
            );
          }),
      ) as unknown as typeof globalThis.fetch;
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        fetchTimeoutMs: 600_000,
      });

      try {
        const branch = client.branchSession('source-1');
        await vi.advanceTimersByTimeAsync(119_999);
        expect(requestSignal?.aborted ?? false).toBe(false);
        await Promise.all([
          expect(branch).rejects.toBeDefined(),
          vi.advanceTimersByTimeAsync(1),
        ]);
        expect(requestSignal?.aborted ?? false).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // 【補足】「分岐点が古い（stale）」エラーかどうかを判定する型ガード関数のテスト。
  describe('isStaleBranchPointError', () => {
    // 【補足】デーモンの stale-branch エラー契約に合うものを受け入れるか。
    it('accepts the daemon stale-branch contract', () => {
      expect(
        isStaleBranchPointError(
          new DaemonHttpError(
            409,
            { code: 'branch_point_invalid' },
            'Conflict',
          ),
        ),
      ).toBe(true);
    });

    // 【補足】似ているが契約に合わないエラーは拒否するか。
    it('rejects lookalike errors', () => {
      expect(
        isStaleBranchPointError(
          new DaemonHttpError(409, { code: 'session_busy' }, 'Conflict'),
        ),
      ).toBe(false);
      expect(
        isStaleBranchPointError(
          new DaemonHttpError(404, { code: 'branch_point_invalid' }, 'Missing'),
        ),
      ).toBe(false);
      expect(isStaleBranchPointError(new Error('branch_point_invalid'))).toBe(
        false,
      );
      expect(isStaleBranchPointError(undefined)).toBe(false);
    });
  });

  // 【補足】サイドタスク（本筋とは別の補助セッション）作成のテスト。
  describe('createSideTaskSession', () => {
    // 【補足】専用エンドポイントを使うか。
    it('uses the dedicated side-task endpoint', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(201, {
          sessionId: 'side-1',
          workspaceCwd: '/work/a',
          attached: false,
          state: {},
          displayName: 'Side task',
          parentSessionId: 'main-1',
          sourceType: 'side_task',
          sourceId: 'main-1',
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await client.createSideTaskSession(
        'main-1',
        {
          name: 'Side task',
        },
        'side-task-client',
      );

      expect(calls[0]?.url).toBe('http://daemon/session/main-1/side-task');
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('side-task-client');
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        name: 'Side task',
      });
    });
  });

  // 【補足】サブセッションへのメッセージ送信のテスト。
  describe('sendToSubSession', () => {
    // 【補足】呼び出し元セッションの sub-sessions ルートに送るか。
    it('posts the send to the sub-sessions route of the caller', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(202, { sessionId: 'kid', workspaceCwd: '/work/b' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const result = await client.sendToSubSession(
        'main-1',
        { prompt: 'look', workspace: '/work/b', targetSessionId: 'kid' },
        'client-1',
      );

      expect(result).toEqual({ sessionId: 'kid', workspaceCwd: '/work/b' });
      expect(calls[0]?.url).toBe('http://daemon/session/main-1/sub-sessions');
      expect(calls[0]?.method).toBe('POST');
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        prompt: 'look',
        workspace: '/work/b',
        targetSessionId: 'kid',
      });
    });

    // 【補足】送信結果の報告を tasks ルートに問い合わせるか。
    it('asks the tasks route for the sends it reports back', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          v: 1,
          sessionId: 'main-1',
          now: 1,
          tasks: [],
          subSessions: [],
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await client.sessionTasks('main-1', undefined, {
        includeSubSessions: true,
      });

      expect(calls[0]?.url).toBe(
        'http://daemon/session/main-1/tasks?includeSubSessions=true',
      );
    });
  });

  // 【補足】実行中ターンの取り消し `cancel` のテスト。
  describe('cancel', () => {
    // 【補足】`/cancel` に POST し、204（ボディなし）を許容するか。
    it('POSTs /cancel and tolerates 204', async () => {
      const { fetch, calls } = recordingFetch(
        () => new Response(null, { status: 204 }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.cancel('s-1');
      expect(calls[0]?.url).toBe('http://daemon/session/s-1/cancel');
      expect(calls[0]?.method).toBe('POST');
      expect(calls[0]?.body).toBe('{}');
    });

    // 【補足】取り消しにクライアント ID ヘッダーを付けるか。
    it('sends client identity header on cancel', async () => {
      const { fetch, calls } = recordingFetch(
        () => new Response(null, { status: 204 }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.cancel('s-1', 'client-1');
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    });

    // 【補足】404 で例外を投げるか。
    it('throws on 404', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(404, { error: 'unknown', sessionId: 's-1' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(client.cancel('s-1')).rejects.toMatchObject({
        status: 404,
      });
    });
  });

  // 【補足】ハートビート（クライアント生存通知）のテスト。
  describe('heartbeat', () => {
    // 【補足】空の JSON ボディで POST し、結果を返すか。
    it('POSTs /heartbeat with an empty JSON body and returns the result', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          sessionId: 's-1',
          lastSeenAt: 1_700_000_000_000,
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const result = await client.heartbeat('s-1');
      expect(result).toEqual({
        sessionId: 's-1',
        lastSeenAt: 1_700_000_000_000,
      });
      expect(calls[0]?.url).toBe('http://daemon/session/s-1/heartbeat');
      expect(calls[0]?.method).toBe('POST');
      expect(calls[0]?.body).toBe('{}');
    });

    // 【補足】クライアント ID ヘッダーを付けるか。
    it('sends the client identity header when provided', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          sessionId: 's-1',
          clientId: 'client-1',
          lastSeenAt: 1_700_000_000_001,
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const result = await client.heartbeat('s-1', 'client-1');
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
      expect(result.clientId).toBe('client-1');
    });

    // 【補足】未知セッションの 404 を DaemonHttpError にするか。
    it('throws DaemonHttpError on 404 (unknown session)', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(404, { error: 'unknown', sessionId: 's-1' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(client.heartbeat('s-1')).rejects.toMatchObject({
        status: 404,
      });
    });

    // 【補足】不正クライアント ID の 400 を DaemonHttpError にするか。
    it('throws DaemonHttpError on 400 invalid_client_id', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(400, {
          error: 'unknown client',
          code: 'invalid_client_id',
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(client.heartbeat('s-1', 'forged')).rejects.toMatchObject({
        status: 400,
      });
    });
  });

  // 【補足】ツール実行の許可要求（permission）への応答のテスト。
  // 複数クライアントが同時に応答しうるので、404 は「他のクライアントが先に応答した（競争に負けた）」として false を返す。
  describe('respondToPermission', () => {
    // 【補足】200 で true を返すか。
    it('returns true on 200', async () => {
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, {}));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const accepted = await client.respondToPermission('req-1', {
        outcome: { outcome: 'selected', optionId: 'allow' },
      });
      expect(accepted).toBe(true);
      expect(calls[0]?.url).toBe('http://daemon/permission/req-1');
    });

    // 【補足】許可の投票にクライアント ID ヘッダーを付けるか。
    it('sends client identity header on permission votes', async () => {
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, {}));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.respondToPermission(
        'req-1',
        { outcome: { outcome: 'cancelled' } },
        'client-1',
      );
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    });

    // 【補足】404（競争に負けた）で false を返すか。
    it('returns false on 404 (lost the race)', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(404, { error: 'unknown', requestId: 'req-1' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const accepted = await client.respondToPermission('req-1', {
        outcome: { outcome: 'cancelled' },
      });
      expect(accepted).toBe(false);
    });

    // 【補足】400（不正な outcome）で例外を投げるか。
    it('throws on 400 (malformed outcome)', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(400, { error: 'bad outcome' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.respondToPermission('req-1', {
          outcome: { outcome: 'cancelled' },
        }),
      ).rejects.toMatchObject({ status: 400 });
    });

    // 【補足】セッション単位の許可投票ルートに POST するか。
    it('POSTs session-scoped permission votes', async () => {
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, {}));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const accepted = await client.respondToSessionPermission(
        's-1',
        'req/1',
        { outcome: { outcome: 'cancelled' } },
        'client-1',
      );
      expect(accepted).toBe(true);
      expect(calls[0]?.url).toBe(
        'http://daemon/session/s-1/permission/req%2F1',
      );
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    });

    // 【補足】セッション単位でも 404 は false か。
    it('returns false on session-scoped permission 404', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(404, { error: 'missing' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.respondToSessionPermission('s-1', 'missing', {
          outcome: { outcome: 'cancelled' },
        }),
      ).resolves.toBe(false);
    });

    // 【補足】200 / 404 以外は例外を投げるか。
    it('respondToSessionPermission throws on non-200/non-404 responses', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(400, {
          error: 'bad option',
          code: 'invalid_option_id',
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.respondToSessionPermission('s-1', 'req-1', {
          outcome: { outcome: 'cancelled' },
        }),
      ).rejects.toMatchObject({
        status: 400,
        body: { error: 'bad option', code: 'invalid_option_id' },
      });
    });
  });

  // 【補足】セッション終了 `closeSession`（DELETE）のテスト。
  describe('closeSession', () => {
    // 【補足】DELETE を送り、204 で void を返すか。
    it('sends DELETE to /session/:id and returns void on 204', async () => {
      const { fetch, calls } = recordingFetch(
        () => new Response(null, { status: 204 }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.closeSession('s-1');
      expect(calls[0]?.url).toBe('http://daemon/session/s-1');
      expect(calls[0]?.method).toBe('DELETE');
    });

    // 【補足】404 は既に消えているだけなので成功扱い（冪等）か。
    it('returns void on 404 (idempotent — session already gone)', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(404, { error: 'not found' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(client.closeSession('s-1')).resolves.toBeUndefined();
    });

    // 【補足】クライアント ID ヘッダーを付けるか。
    it('sends client identity header', async () => {
      const { fetch, calls } = recordingFetch(
        () => new Response(null, { status: 204 }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.closeSession('s-1', 'client-1');
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    });

    // 【補足】500 で例外を投げるか。
    it('throws on 500', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(500, { error: 'boom' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(client.closeSession('s-1')).rejects.toMatchObject({
        status: 500,
      });
    });
  });

  // 【補足】セッションデータの一括削除のテスト。
  describe('deleteSessionsData', () => {
    // 【補足】sessionIds をボディに入れて POST し、結果を返すか。
    it('POSTs to /sessions/delete with sessionIds in body and returns result', async () => {
      const result = {
        removed: ['s-1', 's-2'],
        notFound: ['s-3'],
        errors: [],
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, result));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const res = await client.deleteSessionsData(['s-1', 's-2', 's-3']);
      expect(res).toEqual(result);
      expect(calls[0]?.url).toBe('http://daemon/sessions/delete');
      expect(calls[0]?.method).toBe('POST');
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        sessionIds: ['s-1', 's-2', 's-3'],
      });
    });

    // 【補足】クライアント ID ヘッダーを付けるか。
    it('sends client identity header', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { removed: [], notFound: [], errors: [] }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.deleteSessionsData(['s-1'], 'client-1');
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    });

    // 【補足】Content-Type: application/json を付けるか。
    it('sends Content-Type application/json', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { removed: [], notFound: [], errors: [] }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.deleteSessionsData(['s-1']);
      expect(calls[0]?.headers['content-type']).toBe('application/json');
    });

    // 【補足】非 2xx を DaemonHttpError にするか。
    it('throws DaemonHttpError on non-2xx', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(500, { error: 'boom' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(client.deleteSessionsData(['s-1'])).rejects.toBeInstanceOf(
        DaemonHttpError,
      );
    });
  });

  // 【補足】セッションデータのアーカイブ／アーカイブ解除のテスト。
  describe('archiveSessionsData / unarchiveSessionsData', () => {
    // 【補足】アーカイブ要求を POST し結果を返すか。
    it('POSTs to /sessions/archive with sessionIds in body and returns result', async () => {
      const result = {
        archived: ['s-1'],
        alreadyArchived: ['s-2'],
        resolvedConflicts: [],
        notFound: [],
        errors: [],
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, result));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const res = await client.archiveSessionsData(['s-1', 's-2']);
      expect(res).toEqual(result);
      expect(calls[0]?.url).toBe('http://daemon/sessions/archive');
      expect(calls[0]?.method).toBe('POST');
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        sessionIds: ['s-1', 's-2'],
      });
    });

    // 【補足】アーカイブ解除要求を POST し結果を返すか。
    it('POSTs to /sessions/unarchive with sessionIds in body and returns result', async () => {
      const result = {
        unarchived: ['s-1'],
        alreadyActive: ['s-2'],
        resolvedConflicts: [],
        notFound: [],
        errors: [],
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, result));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const res = await client.unarchiveSessionsData(
        ['s-1', 's-2'],
        'client-1',
      );
      expect(res).toEqual(result);
      expect(calls[0]?.url).toBe('http://daemon/sessions/unarchive');
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        sessionIds: ['s-1', 's-2'],
      });
    });

    // 【補足】競合修復の明示指定を送れ、既存のクライアント ID 引数のオーバーロードを壊さないか。
    it('sends explicit conflict repair without changing the client-id overload', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          archived: ['s-1'],
          alreadyArchived: [],
          resolvedConflicts: ['s-1'],
          notFound: [],
          errors: [],
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await client.archiveSessionsData(
        ['s-1'],
        { resolveConflicts: true, requireIdle: true },
        'client-1',
      );

      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        sessionIds: ['s-1'],
        resolveConflicts: true,
        requireIdle: true,
      });
    });
  });

  // 【補足】セッションメタデータ更新（PATCH）のテスト。PR 紐付け情報の検証も含む。
  describe('updateSessionMetadata', () => {
    // 【補足】PATCH を送り、実際に反映されたメタデータを返すか。
    it('sends PATCH to /session/:id/metadata and returns effective metadata', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          sessionId: 's-1',
          displayName: 'My Session',
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const result = await client.updateSessionMetadata('s-1', {
        displayName: 'My Session',
      });
      expect(calls[0]?.url).toBe('http://daemon/session/s-1/metadata');
      expect(calls[0]?.method).toBe('PATCH');
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        displayName: 'My Session',
      });
      expect(result).toEqual({ displayName: 'My Session' });
    });

    // 【補足】クライアント ID ヘッダーを付けるか。
    it('sends client identity header', async () => {
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, {}));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.updateSessionMetadata(
        's-1',
        { displayName: 'test' },
        'client-1',
      );
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    });

    // 【補足】404 で例外を投げるか。
    it('throws on 404', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(404, { error: 'not found' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.updateSessionMetadata('s-1', { displayName: 'test' }),
      ).rejects.toMatchObject({ status: 404 });
    });

    // 【補足】PR の紐付けを送り、返された prs 一覧を解析するか。
    it('sends a pr binding and parses the returned prs list', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          sessionId: 's-1',
          prs: [{ number: 9517, url: 'https://github.com/o/r/pull/9517' }],
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const result = await client.updateSessionMetadata('s-1', {
        pr: { number: 9517, url: 'https://github.com/o/r/pull/9517' },
      });
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        pr: { number: 9517, url: 'https://github.com/o/r/pull/9517' },
      });
      expect(result.prs).toEqual([
        { number: 9517, url: 'https://github.com/o/r/pull/9517' },
      ]);
    });

    // 【補足】形式チェックに通らない prs 要素を取り除くか。
    it('drops prs entries that fail the shape gate', async () => {
      // A buggy or hostile daemon response must not surface a javascript:
      // url or a non-integer number downstream (the tooltip renders these
      // as links).
      //
      // 日本語
      // バグのある、あるいは悪意あるデーモン応答が、javascript: の URL や整数でない番号を下流に
      // 流してはならない（ツールチップはこれらをリンクとして描画するため）。
      const { fetch } = recordingFetch(() =>
        jsonResponse(200, {
          sessionId: 's-1',
          prs: [
            { number: 1, url: 'javascript:alert(1)' },
            { number: 1.5, url: 'https://github.com/o/r/pull/1' },
            { number: 9517, url: 'https://github.com/o/r/pull/9517' },
          ],
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const result = await client.updateSessionMetadata('s-1', {
        pr: { number: 9517, url: 'https://github.com/o/r/pull/9517' },
      });
      expect(result.prs).toEqual([
        { number: 9517, url: 'https://github.com/o/r/pull/9517' },
      ]);
    });
  });

  // 【補足】セッションイベントの SSE 購読 `subscribeEvents` のテスト。
  // `for await (... of ...)` は非同期イテレーター（AsyncIterable）を 1 件ずつ取り出す構文で、
  // Java の Iterator をブロッキングせずに回すイメージ。再接続用の Last-Event-ID やエポックの扱いを確認する。
  describe('subscribeEvents', () => {
    // 【補足】`/events` に GET し、解析済みフレームを順に返すか。
    it('GETs /events and yields parsed frames', async () => {
      const { fetch, calls } = recordingFetch(() =>
        sseResponse(
          'id: 1\nevent: session_update\ndata: {"id":1,"v":1,"type":"session_update","data":"a"}\n\n' +
            'id: 2\nevent: session_update\ndata: {"id":2,"v":1,"type":"session_update","data":"b"}\n\n',
        ),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const events = [];
      for await (const e of client.subscribeEvents('s-1')) events.push(e);
      expect(events.map((e) => e.id)).toEqual([1, 2]);
      expect(calls[0]?.url).toBe('http://daemon/session/s-1/events');
      expect(calls[0]?.headers['accept']).toBe('text/event-stream');
    });

    // 【補足】再接続位置 Last-Event-ID ヘッダーを転送するか。
    it('forwards Last-Event-ID', async () => {
      const { fetch, calls } = recordingFetch(() => sseResponse(''));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      // Drain immediately — empty stream.
      // すぐに読み切る（空のストリーム）。
      for await (const _ of client.subscribeEvents('s-1', {
        lastEventId: 42,
      })) {
        /* unreachable */
        // （空ストリームなのでループ本体には到達しない）
      }
      expect(calls[0]?.headers['last-event-id']).toBe('42');
    });

    // 【補足】カーソルと一緒にエポックを送り、応答のエポックを onEpoch コールバックで通知するか。
    it('forwards epoch with the cursor and reports the response epoch via onEpoch (DAEMON-001)', async () => {
      const { fetch, calls } = recordingFetch(() => {
        const res = sseResponse('');
        res.headers.set('x-qwen-event-epoch', 'epoch-new');
        return res;
      });
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const seen: string[] = [];
      for await (const _ of client.subscribeEvents('s-1', {
        lastEventId: 42,
        epoch: 'epoch-old',
        onEpoch: (e) => seen.push(e),
      })) {
        /* unreachable */
        // （到達しない）
      }
      expect(calls[0]?.headers['last-event-id']).toBe('42');
      expect(calls[0]?.headers['x-qwen-event-epoch']).toBe('epoch-old');
      expect(seen).toEqual(['epoch-new']);
    });

    // 【補足】イベント取得で非 2xx なら DaemonHttpError を投げるか。
    it('throws DaemonHttpError when the daemon returns a non-2xx for events', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(404, { error: 'unknown', sessionId: 'missing' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const iter = client.subscribeEvents('missing');
      await expect(iter.next()).rejects.toMatchObject({ status: 404 });
    });

    // 【補足】maxQueued 指定時に ?maxQueued=N を付けるか。
    it('appends ?maxQueued=N when SubscribeOptions.maxQueued is set', async () => {
      const { fetch, calls } = recordingFetch(() => sseResponse(''));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      for await (const _ of client.subscribeEvents('s-1', {
        maxQueued: 512,
      })) {
        /* unreachable */
        // （到達しない）
      }
      expect(calls[0]?.url).toBe(
        'http://daemon/session/s-1/events?maxQueued=512',
      );
    });

    // 【補足】maxQueued 未指定ならクエリ文字列を付けないか。
    it('omits the query string when maxQueued is undefined', async () => {
      const { fetch, calls } = recordingFetch(() => sseResponse(''));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      for await (const _ of client.subscribeEvents('s-1', {
        lastEventId: 7,
      })) {
        /* unreachable */
        // （到達しない）
      }
      // Bare events URL — no `?` introduced when the caller didn't ask.
      // 素のイベント URL: 呼び出し側が指定しなかったときは `?` を付けない。
      expect(calls[0]?.url).toBe('http://daemon/session/s-1/events');
      expect(calls[0]?.headers['last-event-id']).toBe('7');
    });

    // 【補足】サーバーの 400 invalid_max_queued をそのまま伝えるか。
    it('propagates a server 400 invalid_max_queued unchanged', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(400, {
          error: '`maxQueued` must be in [16, 2048]',
          code: 'invalid_max_queued',
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const iter = client.subscribeEvents('s-1', { maxQueued: 9999 });
      await expect(iter.next()).rejects.toMatchObject({
        status: 400,
        body: { code: 'invalid_max_queued' },
      });
    });
  });

  // 【補足】複数ワークスペースのセッション一覧を 1 リクエストでまとめて読む `listSessionsCatalog` のテスト。
  // 古いデーモンでも勝手に個別リクエストへ分割（fan-out）しないことが重要。
  describe('listSessionsCatalog', () => {
    // 【補足】独立したページ・グループを、認証付きの素の REST 1 リクエストで読むか。
    it('reads independent pages and groups in one authenticated native REST request', async () => {
      const reply: DaemonSessionCatalogResult = {
        workspaces: [
          {
            workspace: 'workspace-a',
            workspaceId: 'workspace-a',
            cwd: '/work/a',
            sessions: [{ sessionId: 'session-a', workspaceCwd: '/work/a' }],
            nextCursor: 'next-a',
            liveMergeFailed: true,
            groups: { groups: [], colorOptions: ['blue'] },
          },
          {
            workspace: '/work/b',
            workspaceId: 'workspace-b',
            cwd: '/work/b',
            sessions: [],
            nextCursor: 'next-b',
            truncated: true,
          },
          {
            workspace: 'missing',
            error: {
              status: 404,
              code: 'workspace_not_found',
              message: 'Workspace is not registered with this daemon.',
            },
          },
        ],
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, reply));
      const transportFetch = vi.fn();
      const transport: DaemonTransport = {
        type: 'acp-http',
        supportsReplay: true,
        connected: true,
        fetch: transportFetch,
        async *subscribeEvents() {},
        dispose() {},
      };
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        token: 'secret',
        fetch,
        transport,
      });

      await expect(
        client.listSessionsCatalog({
          workspaces: [
            { workspace: 'workspace-a', cursor: 'cursor-a' },
            { workspace: '/work/b', cursor: 'cursor-b' },
            { workspace: 'missing' },
          ],
          options: {
            pageSize: 100,
            archiveState: 'archived',
            view: 'organized',
            group: 'pinned',
            sourceType: 'channel',
            sourceId: 'channel-a',
          },
          includeGroups: true,
        }),
      ).resolves.toEqual(reply);

      expect(transportFetch).not.toHaveBeenCalled();
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        url: 'http://daemon/sessions/catalog',
        method: 'POST',
        headers: {
          authorization: 'Bearer secret',
          'content-type': 'application/json',
        },
      });
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        workspaces: [
          { workspace: 'workspace-a', cursor: 'cursor-a' },
          { workspace: '/work/b', cursor: 'cursor-b' },
          { workspace: 'missing' },
        ],
        options: {
          size: 100,
          archiveState: 'archived',
          view: 'organized',
          group: 'pinned',
          sourceType: 'channel',
          sourceId: 'channel-a',
        },
        includeGroups: true,
      });
    });

    // 【補足】呼び出し側の中断・タイムアウトで一括取得を取り消し、トランスポート用オプションをボディに含めないか。
    it.each(['caller', 'timeout'] as const)(
      'cancels a batch through %s without serializing transport options',
      async (mode) => {
        vi.useFakeTimers();
        const controller = new AbortController();
        let signal: AbortSignal | undefined;
        let finish: ((response: Response) => void) | undefined;
        let body: unknown;
        const fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
          signal = init?.signal ?? undefined;
          body = JSON.parse(String(init?.body));
          return new Promise<Response>((resolve, reject) => {
            finish = resolve;
            signal?.addEventListener('abort', () => reject(signal?.reason), {
              once: true,
            });
          });
        });
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
        const pending = client.listSessionsCatalog(
          { workspaces: 'all' },
          {
            signal: controller.signal,
            timeoutMs: mode === 'timeout' ? 10 : 1000,
          },
        );
        const outcome = pending.then(
          () => 'resolved',
          () => 'aborted',
        );
        try {
          if (mode === 'caller') controller.abort();
          await vi.advanceTimersByTimeAsync(20);
          expect(signal?.aborted).toBe(true);
          expect(await outcome).toBe('aborted');
          expect(body).toEqual({ workspaces: 'all' });
        } finally {
          finish?.(jsonResponse(200, { workspaces: [] }));
          await outcome;
          vi.useRealTimers();
        }
      },
    );

    // 【補足】全ワークスペース指定時の既定値はデーモン側に任せる（クライアントで補完しない）か。
    it('leaves all-workspace defaults to the daemon', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { workspaces: [] }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.listSessionsCatalog({ workspaces: 'all' });
      expect(calls).toHaveLength(1);
      expect(JSON.parse(calls[0]!.body!)).toEqual({ workspaces: 'all' });
    });

    // 【補足】親セッション絞り込みや不正なページサイズを、サーバー側検証のためにそのまま送るか。
    it('preserves parent filters and invalid page sizes for server validation', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(400, {
          code: 'invalid_session_catalog_request',
          error: 'size must be between 1 and 100',
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.listSessionsCatalog({
          workspaces: [{ workspace: '/work/a' }],
          options: { pageSize: 101, parentSessionId: 'parent' },
        }),
      ).rejects.toMatchObject({
        status: 400,
        body: { code: 'invalid_session_catalog_request' },
      });
      expect(JSON.parse(calls[0]!.body!).options).toEqual({
        size: 101,
        parentSessionId: 'parent',
      });
    });

    // 【補足】古いデーモンのエラーはそのまま返し、自動で個別取得に分割しないか。
    it('surfaces older-daemon errors without automatic fan-out', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(404, { error: 'Not found' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.listSessionsCatalog({ workspaces: 'all' }),
      ).rejects.toMatchObject({ status: 404 });
      expect(calls).toHaveLength(1);
    });
  });

  // 【補足】ワークスペース内セッション一覧のテスト。ページング・アーカイブ状態・親セッション・
  // liveOnly・並び順・ソース絞り込み・グループ管理などクエリ組み立てを確認する。
  describe('listWorkspaceSessions', () => {
    // 【補足】スコープ付きワークスペースの集計セッション情報を取得するか。
    it('gets aggregate session info for a scoped workspace', async () => {
      const reply: DaemonWorkspaceSessionInfo = {
        active: 4,
        archived: 2,
        total: 6,
        live: 1,
        expensive: true,
        cost: 'disk_scan',
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, reply));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.workspaceById('workspace/id').getWorkspaceSessionInfo(),
      ).resolves.toEqual(reply);

      expect(calls.map((call) => call.url)).toEqual([
        'http://daemon/workspaces/workspace%2Fid/session-info',
      ]);
    });

    // 【補足】各種サマリー取得 API で、任意項目「最後のユーザープロンプト時刻」を保持するか。
    it('preserves optional last user prompt time across summary read APIs', async () => {
      const summary: DaemonSessionSummary = {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        lastUserPromptAt: '2026-01-02T00:00:00.000Z',
        updatedAt: '2026-01-03T00:00:00.000Z',
      };
      const legacy: DaemonSessionSummary = {
        sessionId: 's-legacy',
        workspaceCwd: '/work/a',
        updatedAt: summary.updatedAt,
      };
      const sessions = [summary, legacy];
      const { fetch } = recordingFetch(({ url }) => {
        if (url.endsWith('/sessions/catalog')) {
          return jsonResponse(200, {
            workspaces: [{ workspace: '/work/a', sessions }],
          });
        }
        return jsonResponse(
          200,
          url.endsWith('/status') ? summary : { sessions },
        );
      });
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const listed = await client.listWorkspaceSessions('/work/a');
      expect(listed).toEqual(sessions);
      expect(
        (await client.workspaceByCwd('/work/a').listWorkspaceSessionsPage())
          .sessions,
      ).toEqual(sessions);
      expect(
        (await client.listSessionsCatalog({ workspaces: 'all' })).workspaces[0],
      ).toEqual({ workspace: '/work/a', sessions });
      expect(await client.sessionStatus('s-1')).toEqual(summary);
      expect(listed[1]).not.toHaveProperty('lastUserPromptAt');
    });

    // 【補足】`/workspace/:id/sessions` に GET し、配列を返すか。
    it('GETs /workspace/:id/sessions and returns the array', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          sessions: [
            { sessionId: 's-1', workspaceCwd: '/work/a' },
            { sessionId: 's-2', workspaceCwd: '/work/a' },
          ],
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const sessions = await client.listWorkspaceSessions('/work/a');
      expect(sessions).toHaveLength(2);
      // The cwd must be URL-encoded so the slashes don't collide with the
      // route segments.
      //
      // 日本語
      // cwd は URL エンコードしなければならない。そうしないとパス中のスラッシュがルートの区切りと衝突する。
      expect(calls[0]?.url).toBe(
        'http://daemon/workspace/%2Fwork%2Fa/sessions?size=20',
      );
    });

    // 【補足】指定ページサイズを使い、続きのページを自動で辿らないか。
    it('uses the requested page size without following pagination', async () => {
      const { fetch, calls } = recordingFetch((request) => {
        if (request.url.includes('cursor=next-page')) {
          return jsonResponse(200, {
            sessions: [{ sessionId: 's-2', workspaceCwd: '/work/a' }],
          });
        }
        return jsonResponse(200, {
          sessions: [{ sessionId: 's-1', workspaceCwd: '/work/a' }],
          nextCursor: 'next-page',
        });
      });
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const sessions = await client.listWorkspaceSessions('/work/a', {
        pageSize: 50,
      });
      expect(sessions.map((session) => session.sessionId)).toEqual(['s-1']);
      expect(calls.map((call) => call.url)).toEqual([
        'http://daemon/workspace/%2Fwork%2Fa/sessions?size=50',
      ]);
    });

    // 【補足】アーカイブ済み一覧では archiveState を付けるか。
    it('passes archiveState when listing archived sessions', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          sessions: [
            {
              sessionId: 's-archived',
              workspaceCwd: '/work/a',
              isArchived: true,
            },
          ],
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const sessions = await client.listWorkspaceSessions('/work/a', {
        archiveState: 'archived',
      });
      expect(sessions[0]?.isArchived).toBe(true);
      expect(calls[0]?.url).toBe(
        'http://daemon/workspace/%2Fwork%2Fa/sessions?size=20&archiveState=archived',
      );
    });

    // 【補足】非 2xx（相対パス指定による 400 など）で例外を投げるか。
    it('throws on non-2xx (e.g. 400 from a relative path)', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(400, { error: 'must be absolute' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.listWorkspaceSessions('relative'),
      ).rejects.toMatchObject({ status: 400 });
    });

    // 【補足】整理ビュー（organized view）用にページ封筒（envelope）形式を返すか。
    it('returns the session list page envelope for organized views', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          sessions: [
            {
              sessionId: 's-1',
              workspaceCwd: '/work/a',
              isPinned: true,
              groupId: 'g-1',
            },
          ],
          nextCursor: 'next',
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const page = await client.listWorkspaceSessionsPage('/work/a', {
        view: 'organized',
        group: 'g-1',
        pageSize: 50,
        cursor: 'cur',
      });

      expect(page.nextCursor).toBe('next');
      expect(page.sessions[0]).toMatchObject({
        sessionId: 's-1',
        isPinned: true,
        groupId: 'g-1',
      });
      expect(calls[0]?.url).toBe(
        'http://daemon/workspace/%2Fwork%2Fa/sessions?size=50&cursor=cur&view=organized&group=g-1',
      );
    });

    // 【補足】parentSessionId をクエリに含めるか。
    it('serializes parentSessionId into the sessions query', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          sessions: [
            {
              sessionId: 's-child',
              workspaceCwd: '/work/a',
              parentSessionId: 'P',
            },
          ],
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const page = await client.listWorkspaceSessionsPage('/work/a', {
        parentSessionId: 'P',
      });

      expect(page.sessions[0]).toMatchObject({
        sessionId: 's-child',
        parentSessionId: 'P',
      });
      expect(calls[0]?.url).toBe(
        'http://daemon/workspace/%2Fwork%2Fa/sessions?size=20&parentSessionId=P',
      );
    });

    // 【補足】WorkspaceDaemonClient でも parentSessionId をクエリに含めるか。
    it('WorkspaceDaemonClient serializes parentSessionId into the sessions query', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          sessions: [
            {
              sessionId: 's-child',
              workspaceCwd: '/work/a',
              parentSessionId: 'P',
            },
          ],
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const page = await client
        .workspaceByCwd('/work/a')
        .listWorkspaceSessionsPage({ parentSessionId: 'P' });

      expect(page.sessions[0]).toMatchObject({
        sessionId: 's-child',
        parentSessionId: 'P',
      });
      expect(calls[0]?.url).toBe(
        'http://daemon/workspaces/%2Fwork%2Fa/sessions?size=20&parentSessionId=P',
      );
    });

    // 【補足】liveOnly を両方のクライアントでクエリに含めるか。
    it('serializes liveOnly into both workspace session-list clients', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          sessions: [{ sessionId: 's-live', workspaceCwd: '/work/a' }],
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await client.listWorkspaceSessionsPage('/work/a', { liveOnly: true });
      await client
        .workspaceByCwd('/work/a')
        .listWorkspaceSessionsPage({ liveOnly: true });

      expect(calls.map((call) => call.url)).toEqual([
        'http://daemon/workspace/%2Fwork%2Fa/sessions?size=20&liveOnly=1',
        'http://daemon/workspaces/%2Fwork%2Fa/sessions?size=20&liveOnly=1',
      ]);
    });

    // 【補足】ACP トランスポート設定時でも liveOnly 付き一覧は素の REST で送るか。
    it('routes liveOnly through native REST when an ACP transport is configured', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { sessions: [] }),
      );
      const transport = new AcpHttpTransport('http://daemon', undefined, fetch);
      const transportFetch = vi
        .spyOn(transport, 'fetch')
        .mockRejectedValue(new Error('ACP transport must not serve liveOnly'));
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        transport,
      });

      await client.listWorkspaceSessionsPage('/work/a', {
        pageSize: 100,
        liveOnly: true,
      });
      await client
        .workspaceByCwd('/work/a')
        .listWorkspaceSessionsPage({ pageSize: 100, liveOnly: true });

      expect(transportFetch).not.toHaveBeenCalled();
      expect(calls.map((call) => call.url)).toEqual([
        'http://daemon/workspace/%2Fwork%2Fa/sessions?size=100&liveOnly=1',
        'http://daemon/workspaces/%2Fwork%2Fa/sessions?size=100&liveOnly=1',
      ]);
    });

    // 【補足】ACP トランスポート設定時でも sortBy 付き一覧は素の REST で送るか。
    it('routes sortBy through native REST when an ACP transport is configured', async () => {
      const { fetch, calls } = recordingFetch((request) =>
        request.url.endsWith('/capabilities')
          ? jsonResponse(200, {
              v: 1,
              mode: 'http-bridge',
              features: ['session_last_user_prompt_sort'],
              modelServices: [],
            })
          : jsonResponse(200, { sessions: [] }),
      );
      const transport = new AcpHttpTransport('http://daemon', undefined, fetch);
      const transportFetch = vi
        .spyOn(transport, 'fetch')
        .mockImplementation(async (url, init) => {
          if (new URL(url).pathname.endsWith('/sessions')) {
            throw new Error('ACP transport must not serve sortBy');
          }
          return await fetch(url, init);
        });
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        transport,
      });

      await client.listWorkspaceSessionsPage('/work/a', {
        pageSize: 100,
        sortBy: 'lastUserPromptAt',
      });
      await client.workspaceByCwd('/work/a').listWorkspaceSessionsPage({
        pageSize: 100,
        sortBy: 'lastUserPromptAt',
      });

      expect(
        transportFetch.mock.calls.map(([url]) => new URL(url).pathname),
      ).toEqual(['/capabilities']);
      expect(
        calls
          .filter((call) => call.url.includes('/sessions?'))
          .map((call) => call.url),
      ).toEqual([
        'http://daemon/workspace/%2Fwork%2Fa/sessions?size=100&sortBy=lastUserPromptAt',
        'http://daemon/workspaces/%2Fwork%2Fa/sessions?size=100&sortBy=lastUserPromptAt',
      ]);
    });

    // 【補足】ソース絞り込みを両方のクライアントでクエリに含めるか。
    it('serializes source filters into both workspace session-list clients', async () => {
      const { fetch, calls } = recordingFetch((request) =>
        request.url.endsWith('/capabilities')
          ? jsonResponse(200, {
              v: 1,
              mode: 'http-bridge',
              features: ['session_source_metadata'],
              modelServices: [],
            })
          : jsonResponse(200, {
              sessions: [
                {
                  sessionId: 's-source',
                  workspaceCwd: '/work/a',
                  sourceType: 'scheduled_task',
                  sourceId: 'task-123',
                },
              ],
            }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const options = {
        sourceType: 'scheduled_task',
        sourceId: 'task-123',
      };

      await client.listWorkspaceSessionsPage('/work/a', options);
      await client.workspaceByCwd('/work/a').listWorkspaceSessionsPage(options);

      expect(calls.map((call) => call.url)).toEqual([
        'http://daemon/capabilities',
        'http://daemon/workspace/%2Fwork%2Fa/sessions?size=20&sourceType=scheduled_task&sourceId=task-123',
        'http://daemon/workspaces/%2Fwork%2Fa/sessions?size=20&sourceType=scheduled_task&sourceId=task-123',
      ]);
    });

    // 【補足】古いデーモンには一覧取得前にソース絞り込みを拒否するか。
    it('rejects source filtering before listing against an old daemon', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          v: 1,
          mode: 'http-bridge',
          features: ['session_list'],
          modelServices: [],
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.listWorkspaceSessionsPage('/work/a', {
          sourceType: 'scheduled_task',
        }),
      ).rejects.toMatchObject({
        name: 'DaemonCapabilityMissingError',
        capability: 'session_source_metadata',
      });
      expect(calls.map((call) => call.url)).toEqual([
        'http://daemon/capabilities',
      ]);
    });

    // 【補足】セッショングループの作成・変更とセッション整理操作を正しいルートに送るか。
    it('manages session groups and session organization', async () => {
      const { fetch, calls } = recordingFetch((request) => {
        if (
          request.url.endsWith('/workspace/%2Fwork%2Fa/session-groups') &&
          request.method === 'GET'
        ) {
          return jsonResponse(200, {
            groups: [],
            colorOptions: [
              'red',
              'orange',
              'yellow',
              'green',
              'blue',
              'purple',
            ],
          });
        }
        if (
          request.url.endsWith('/workspace/%2Fwork%2Fa/session-groups') &&
          request.method === 'POST'
        ) {
          return jsonResponse(201, {
            group: {
              id: 'g-1',
              name: 'Frontend',
              color: '#12abef',
              order: 0,
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
          });
        }
        if (
          request.url.endsWith('/workspace/%2Fwork%2Fa/session-groups/g-1') &&
          request.method === 'PATCH'
        ) {
          return jsonResponse(200, {
            group: {
              id: 'g-1',
              name: 'UI',
              color: '#fedcba',
              order: 1,
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-02T00:00:00.000Z',
            },
          });
        }
        if (
          request.url.endsWith('/workspace/%2Fwork%2Fa/session-groups/g-1') &&
          request.method === 'DELETE'
        ) {
          return jsonResponse(200, { deleted: true });
        }
        return jsonResponse(200, {
          sessionId: 's-1',
          isPinned: true,
          groupId: 'g-1',
        });
      });
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const catalog = await client.listSessionGroups('/work/a');
      const group = await client.createSessionGroup('/work/a', {
        name: 'Frontend',
        color: '#12abef',
      });
      const updated = await client.updateSessionGroup('/work/a', group.id, {
        name: 'UI',
        color: '#fedcba',
        order: 1,
      });
      const deleted = await client.deleteSessionGroup('/work/a', group.id);
      const organization = await client.updateSessionOrganization('s-1', {
        isPinned: true,
        groupId: group.id,
      });

      expect(catalog.colorOptions).toContain('purple');
      expect(group.id).toBe('g-1');
      expect(updated).toMatchObject({
        id: 'g-1',
        name: 'UI',
        color: '#fedcba',
      });
      expect(deleted).toEqual({ deleted: true });
      expect(organization).toEqual({
        sessionId: 's-1',
        isPinned: true,
        groupId: 'g-1',
      });
      expect(calls[0]?.method).toBe('GET');
      expect(calls[1]?.method).toBe('POST');
      expect(JSON.parse(calls[1]!.body!)).toEqual({
        name: 'Frontend',
        color: '#12abef',
      });
      expect(calls[2]?.url).toBe(
        'http://daemon/workspace/%2Fwork%2Fa/session-groups/g-1',
      );
      expect(calls[2]?.method).toBe('PATCH');
      expect(JSON.parse(calls[2]!.body!)).toEqual({
        name: 'UI',
        color: '#fedcba',
        order: 1,
      });
      expect(calls[3]?.method).toBe('DELETE');
      expect(calls[4]?.url).toBe('http://daemon/session/s-1/organization');
      expect(calls[4]?.method).toBe('PATCH');
      expect(JSON.parse(calls[4]!.body!)).toEqual({
        isPinned: true,
        groupId: 'g-1',
      });
    });
  });

  // 【補足】複数ワークスペースのライブ状態（実行中か・許可待ちか等）を一括取得するテスト。
  describe('batch session live-state', () => {
    // 【補足】混在したワークスペースのスナップショットを、認証付き REST 1 リクエストで読むか。
    it('reads mixed workspace snapshots in one authenticated native REST request', async () => {
      const reply: DaemonSessionLiveStateBatchResult = {
        workspaces: [
          {
            workspace: 'workspace-a',
            workspaceId: 'workspace-a',
            cwd: '/work/a',
            v: 1,
            catalogVersion: { generation: 'gen-a', revision: 3 },
            sessions: [
              {
                sessionId: 'session-a',
                clientCount: 1,
                hasActivePrompt: true,
                isWaitingForPermission: false,
                isWaitingForUserQuestion: false,
              },
            ],
          },
          {
            workspace: '/work/b',
            workspaceId: 'workspace-b',
            cwd: '/work/b',
            v: 1,
            catalogVersion: { generation: 'gen-b', revision: 0 },
            sessions: [],
          },
          {
            workspace: 'missing',
            error: {
              code: 'workspace_not_found',
              message: 'Workspace is not registered with this daemon.',
              status: 404,
            },
          },
        ],
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, reply));
      const transportFetch = vi.fn();
      const transport: DaemonTransport = {
        type: 'acp-http',
        supportsReplay: true,
        connected: true,
        fetch: transportFetch,
        async *subscribeEvents() {},
        dispose() {},
      };
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        token: 'secret',
        fetch,
        transport,
      });

      await expect(
        client.getSessionsLiveState({
          workspaces: ['workspace-a', '/work/b', 'missing'],
        }),
      ).resolves.toEqual(reply);

      expect(transportFetch).not.toHaveBeenCalled();
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        url: 'http://daemon/sessions/live-state',
        method: 'POST',
        headers: {
          authorization: 'Bearer secret',
          'content-type': 'application/json',
        },
      });
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        workspaces: ['workspace-a', '/work/b', 'missing'],
      });
    });

    // 【補足】呼び出し側の中断・タイムアウトで一括取得を取り消し、トランスポート用オプションをボディに含めないか。
    it.each(['caller', 'timeout'] as const)(
      'cancels a batch through %s without serializing transport options',
      async (mode) => {
        vi.useFakeTimers();
        const controller = new AbortController();
        let signal: AbortSignal | undefined;
        let finish: ((response: Response) => void) | undefined;
        let body: unknown;
        const fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
          signal = init?.signal ?? undefined;
          body = JSON.parse(String(init?.body));
          return new Promise<Response>((resolve, reject) => {
            finish = resolve;
            signal?.addEventListener('abort', () => reject(signal?.reason), {
              once: true,
            });
          });
        });
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
        const pending = client.getSessionsLiveState(
          { workspaces: ['workspace-a'] },
          {
            signal: controller.signal,
            timeoutMs: mode === 'timeout' ? 10 : 1000,
          },
        );
        const outcome = pending.then(
          () => 'resolved',
          () => 'aborted',
        );
        try {
          if (mode === 'caller') controller.abort();
          await vi.advanceTimersByTimeAsync(20);
          expect(signal?.aborted).toBe(true);
          expect(await outcome).toBe('aborted');
          expect(body).toEqual({ workspaces: ['workspace-a'] });
        } finally {
          finish?.(jsonResponse(200, { workspaces: [] }));
          await outcome;
          vi.useRealTimers();
        }
      },
    );

    // 【補足】古いデーモンのエラーはそのまま返し、自動で個別取得に分割しないか。
    it('surfaces an older daemon error without automatic fan-out', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(404, { error: 'Not found' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.getSessionsLiveState({ workspaces: ['workspace-a'] }),
      ).rejects.toMatchObject({ status: 404 });
      expect(calls).toHaveLength(1);
    });
  });

  // 【補足】1 ワークスペースのセッションライブ状態スナップショット取得のテスト。
  // UI のセッション一覧で「実行中」「許可待ち」バッジ等を表示するために使う。
  describe('session live-state', () => {
    const liveStateBody = {
      v: 1,
      catalogVersion: {
        generation: '7eca3164-bce1-4f50-94d8-c842c480f213',
        revision: 17,
      },
      sessions: [
        {
          sessionId: 'session-123',
          clientCount: 1,
          hasActivePrompt: true,
          isWaitingForPermission: false,
          isWaitingForUserQuestion: false,
        },
      ],
    };

    // 【補足】トップレベルクライアントで cwd をエンコードして GET するか。
    it('GETs the live-state snapshot with an encoded cwd (top-level)', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, liveStateBody),
      );
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        token: 'secret',
        fetch,
      });

      await expect(
        client.getWorkspaceSessionLiveState('/work/a'),
      ).resolves.toEqual(liveStateBody);

      // Exactly one HTTP request: no capability pre-flight.
      // HTTP リクエストはちょうど 1 回: 機能の事前確認（pre-flight）はしない。
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        url: 'http://daemon/workspaces/%2Fwork%2Fa/sessions/live-state',
        method: 'GET',
        headers: { authorization: 'Bearer secret' },
      });
    });

    // 【補足】スコープ付きクライアントでも cwd をエンコードして GET するか。
    it('GETs the live-state snapshot with an encoded cwd (scoped client)', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, liveStateBody),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.workspaceByCwd('/work/a').getSessionLiveState(),
      ).resolves.toEqual(liveStateBody);

      // Exactly one HTTP request: no capability pre-flight.
      // HTTP リクエストはちょうど 1 回: 機能の事前確認（pre-flight）はしない。
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe(
        'http://daemon/workspaces/%2Fwork%2Fa/sessions/live-state',
      );
      expect(calls[0]?.method).toBe('GET');
    });

    // 【補足】ACP トランスポートがあっても直接 REST を使うか。
    it('uses direct REST fetch even when an ACP transport is configured', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, liveStateBody),
      );
      const transportFetch = vi.fn(async () =>
        jsonResponse(500, { error: 'transport should not be used' }),
      );
      const transport: DaemonTransport = {
        type: 'acp-http',
        supportsReplay: true,
        connected: true,
        fetch: transportFetch,
        async *subscribeEvents() {},
        dispose() {},
      };
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        transport,
      });

      await expect(
        client.getWorkspaceSessionLiveState('/work/a'),
      ).resolves.toEqual(liveStateBody);
      await expect(
        client.workspaceByCwd('/work/a').getSessionLiveState(),
      ).resolves.toEqual(liveStateBody);

      expect(transportFetch).not.toHaveBeenCalled();
      expect(calls).toHaveLength(2);
      for (const call of calls) {
        expect(call.url).toBe(
          'http://daemon/workspaces/%2Fwork%2Fa/sessions/live-state',
        );
      }
    });

    // 【補足】空のライブランタイムスナップショットを変更せず返すか。
    it('returns an empty live runtime snapshot unchanged', async () => {
      const empty = {
        v: 1,
        catalogVersion: { generation: 'gen-1', revision: 0 },
        sessions: [],
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, empty));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.workspaceByCwd('/work/a').getSessionLiveState(),
      ).resolves.toEqual(empty);
      expect(calls).toHaveLength(1);
    });

    // 【補足】非 2xx を DaemonHttpError にするか。
    it('throws DaemonHttpError on non-2xx live-state responses', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(403, {
          error: 'workspace is not trusted',
          code: 'untrusted_workspace',
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.getWorkspaceSessionLiveState('/work/a'),
      ).rejects.toBeInstanceOf(DaemonHttpError);
    });
  });

  // 【補足】セッションのモデル切り替え `setSessionModel` のテスト。
  describe('setSessionModel', () => {
    // 【補足】modelId をボディで POST し、エージェント応答を返すか。
    it('POSTs the modelId in the body and returns the agent response', async () => {
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, {}));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const result = await client.setSessionModel('s-1', 'qwen3-coder');
      expect(result).toEqual({});
      expect(calls[0]?.url).toBe('http://daemon/session/s-1/model');
      expect(calls[0]?.method).toBe('POST');
      expect(JSON.parse(calls[0]!.body!)).toEqual({ modelId: 'qwen3-coder' });
    });

    // 【補足】モデル切り替えにクライアント ID ヘッダーを付けるか。
    it('sends client identity header on model switches', async () => {
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, {}));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.setSessionModel('s-1', 'qwen3-coder', 'client-1');
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    });

    // 【補足】未知セッションの 404 で例外を投げるか。
    it('throws on 404 (unknown session)', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(404, { error: 'unknown', sessionId: 's-1' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.setSessionModel('s-1', 'qwen3-coder'),
      ).rejects.toMatchObject({ status: 404 });
    });

    // 【補足】汎用 5xx 失敗では JSON-RPC のエラー詳細（data.details / data.message）をメッセージに出すか。
    it('surfaces JSON-RPC details for generic 5xx failures', async () => {
      const body = {
        error: 'Internal error',
        code: -32603,
        data: { details: 'Missing credentials' },
      };
      const { fetch } = recordingFetch(() => jsonResponse(500, body));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const error = await client
        .setSessionModel('s-1', 'qwen3-coder')
        .catch((reason: unknown) => reason);

      expect(error).toBeInstanceOf(DaemonHttpError);
      expect(error).toMatchObject({
        status: 500,
        body,
        message: 'POST /session/:id/model: Missing credentials',
      });
    });

    // 【補足】エラー本文の形ごとに、どの文字列がメッセージになるかをパラメータ化して確認。
    it.each([
      {
        name: 'provider message',
        status: 500,
        body: {
          error: 'Internal error',
          code: -32603,
          data: { message: 'Provider is throttled' },
        },
        expected: 'Provider is throttled',
      },
      {
        name: 'details wins over message',
        status: 500,
        body: {
          error: 'Internal error',
          code: -32603,
          data: {
            details: 'Missing credentials',
            message: 'Provider is throttled',
          },
        },
        expected: 'Missing credentials',
      },
      {
        name: 'string data',
        status: 500,
        body: {
          error: 'Internal error',
          code: -32603,
          data: 'Agent stopped',
        },
        expected: 'Agent stopped',
      },
      {
        name: 'empty string data',
        status: 500,
        body: {
          error: 'Internal error',
          code: -32603,
          data: '',
        },
        expected: 'Internal error',
      },
      {
        name: 'empty details',
        status: 500,
        body: {
          error: 'Internal error',
          code: -32603,
          data: { details: '' },
        },
        expected: 'Internal error',
      },
      {
        name: 'empty details falls back to message',
        status: 500,
        body: {
          error: 'Internal error',
          code: -32603,
          data: { details: '', message: 'Provider is throttled' },
        },
        expected: 'Provider is throttled',
      },
      {
        name: 'empty message field',
        status: 500,
        body: {
          error: 'Internal error',
          code: -32603,
          data: { message: '' },
        },
        expected: 'Internal error',
      },
      {
        name: 'non-string details',
        status: 500,
        body: {
          error: 'Internal error',
          code: -32603,
          data: { details: { reason: 'private' } },
        },
        expected: 'Internal error',
      },
      {
        name: 'specific top-level error',
        status: 500,
        body: {
          error: 'Model is unavailable',
          code: -32603,
          data: { details: 'private provider response' },
        },
        expected: 'Model is unavailable',
      },
      {
        name: 'non-JSON-RPC code',
        status: 500,
        body: {
          error: 'Internal error',
          code: 'internal_error',
          data: { details: 'private provider response' },
        },
        expected: 'Internal error',
      },
      {
        name: 'non-internal numeric code',
        status: 500,
        body: {
          error: 'Internal error',
          code: -32000,
          data: { details: 'Server is draining' },
        },
        expected: 'Server is draining',
      },
      {
        name: 'null data',
        status: 500,
        body: {
          error: 'Internal error',
          code: -32603,
          data: null,
        },
        expected: 'Internal error',
      },
      {
        name: 'client error',
        status: 400,
        body: {
          error: 'Internal error',
          code: -32603,
          data: { details: 'private provider response' },
        },
        expected: 'Internal error',
      },
    ])('formats $name safely', async ({ status, body, expected }) => {
      const { fetch } = recordingFetch(() => jsonResponse(status, body));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.setSessionModel('s-1', 'qwen3-coder'),
      ).rejects.toMatchObject({
        status,
        body,
        message: `POST /session/:id/model: ${expected}`,
      });
    });
  });

  // 【補足】ターンの評価（rating。良い/悪いのフィードバック）送信のテスト。
  describe('rateSessionTurn', () => {
    // 【補足】promptId と rating を POST し、記録結果を返すか。
    it('POSTs promptId and rating and returns the recorded answer', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { recorded: true }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const result = await client.rateSessionTurn('s-1', 'prompt-1', 'up');
      expect(result).toEqual({ recorded: true });
      expect(calls[0]?.url).toBe('http://daemon/session/s-1/feedback');
      expect(calls[0]?.method).toBe('POST');
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        promptId: 'prompt-1',
        rating: 'up',
      });
    });

    // 【補足】クライアント ID ヘッダーを付けるか。
    it('sends the client identity header', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { recorded: false }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const result = await client.rateSessionTurn(
        's-1',
        'prompt-1',
        'down',
        'client-1',
      );
      expect(result).toEqual({ recorded: false });
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        promptId: 'prompt-1',
        rating: 'down',
      });
    });

    // 【補足】未知セッションの 404 で例外を投げるか。
    it('throws on 404 (unknown session)', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(404, { error: 'unknown', sessionId: 's-1' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.rateSessionTurn('s-1', 'prompt-1', 'up'),
      ).rejects.toMatchObject({ status: 404 });
    });

    // 【補足】失敗時にルート名（ラベル）をエラーに含めるか。
    it('surfaces the route label on failure', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(400, { error: "`rating` must be 'up' or 'down'" }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.rateSessionTurn('s-1', 'prompt-1', 'up'),
      ).rejects.toMatchObject({
        status: 400,
        message: expect.stringContaining('POST /session/:id/feedback'),
      });
    });
  });

  // 【補足】セッション設定オプション（推論強度・ワークフローモード等）変更のテスト。
  describe('setSessionConfigOption', () => {
    // 【補足】Workflow モードの永続化指定だけを正規化するか（トランスポート別）。
    it.each(['acp-http', 'acp-ws'] as const)(
      'normalizes only Workflow mode persistence on %s',
      async (type) => {
        let response: { configOptions: unknown[]; persisted?: boolean } = {
          configOptions: [{ id: 'workflow_mode', currentValue: 'off' }],
        };
        const client = new DaemonClient({
          baseUrl: 'http://daemon',
          transport: {
            type,
            supportsReplay: false,
            connected: true,
            fetch: async () => jsonResponse(200, response),
            async *subscribeEvents() {},
            dispose() {},
          },
        });
        await expect(
          client.setSessionConfigOption('s-1', 'workflow_mode', 'off'),
        ).resolves.toEqual({
          ...response,
          persisted: true,
        });
        response = { configOptions: [], persisted: false };
        await expect(
          client.setSessionConfigOption('s-1', 'reasoning_effort', 'none'),
        ).resolves.toEqual(response);
        await expect(
          client.setSessionConfigOption('s-1', 'workflow_mode', 'off'),
        ).resolves.toEqual(response);
      },
    );

    // 【補足】厳密な推論強度指定を、任意の永続化フラグ付きで POST するか。
    it('POSTs a strict reasoning selection with optional persistence', async () => {
      const response = { configOptions: [], persisted: true };
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, response),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.setSessionConfigOption('s-1', 'reasoning_effort', 'none', {
          clientId: 'client-1',
          persist: true,
        }),
      ).resolves.toEqual(response);

      expect(calls[0]?.url).toBe('http://daemon/session/s-1/config-option');
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        configId: 'reasoning_effort',
        value: 'none',
        persist: true,
      });
    });
  });

  // 【補足】承認モード（approval mode。ツール実行を毎回確認するか自動許可か）変更のテスト。
  describe('setSessionApprovalMode (#4175 Wave 4 PR 17)', () => {
    // 【補足】Plan ワークフロー状態の明示値を実行許可と一緒に送るか。
    it.each([true, false])(
      'forwards explicit Plan workflow state %s alongside execution permission',
      async (planMode) => {
        const { fetch, calls } = recordingFetch(() =>
          jsonResponse(200, {
            sessionId: 's-1',
            mode: planMode ? 'plan' : 'yolo',
            ...(planMode ? { planExecutionMode: 'yolo' } : {}),
            previous: 'default',
            persisted: false,
          }),
        );
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
        const result = await client.setSessionApprovalMode('s-1', 'yolo', {
          planMode,
        });
        expect(JSON.parse(calls[0]!.body!)).toEqual({ mode: 'yolo', planMode });
        expect(result.planExecutionMode).toBe(planMode ? 'yolo' : undefined);
      },
    );

    // 【補足】モードを POST し、型付き結果を返すか。
    it('POSTs the mode and returns the typed result', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          sessionId: 's-1',
          mode: 'yolo',
          previous: 'default',
          persisted: false,
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const result = await client.setSessionApprovalMode('s-1', 'yolo');
      expect(result).toEqual({
        sessionId: 's-1',
        mode: 'yolo',
        previous: 'default',
        persisted: false,
      });
      expect(calls[0]?.url).toBe('http://daemon/session/s-1/approval-mode');
      expect(calls[0]?.method).toBe('POST');
      expect(JSON.parse(calls[0]!.body!)).toEqual({ mode: 'yolo' });
    });

    // 【補足】要求時は persist:true をボディに含めるか。
    it('forwards persist:true in the body when requested', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          sessionId: 's-1',
          mode: 'auto-edit',
          previous: 'default',
          persisted: true,
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const result = await client.setSessionApprovalMode('s-1', 'auto-edit', {
        persist: true,
      });
      expect(result.persisted).toBe(true);
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        mode: 'auto-edit',
        persist: true,
      });
    });

    // 【補足】persist が未指定/false ならフィールド自体を省くか。
    it('omits persist field when persist is undefined or false', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          sessionId: 's-1',
          mode: 'yolo',
          previous: 'default',
          persisted: false,
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.setSessionApprovalMode('s-1', 'yolo', { persist: false });
      expect(JSON.parse(calls[0]!.body!)).toEqual({ mode: 'yolo' });
    });

    // 【補足】X-Qwen-Client-Id を付けるか。
    it('sends X-Qwen-Client-Id when supplied', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          sessionId: 's-1',
          mode: 'plan',
          previous: 'default',
          persisted: false,
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.setSessionApprovalMode('s-1', 'plan', {
        clientId: 'client-1',
      });
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    });

    // 【補足】ワークスペース信頼（trust）ゲートによる 403 で例外を投げるか。
    it('throws on 403 trust-gate rejection', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(403, {
          error: 'untrusted folder',
          code: 'trust_gate',
          errorKind: 'auth_env_error',
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.setSessionApprovalMode('s-1', 'yolo'),
      ).rejects.toMatchObject({ status: 403 });
    });
  });

  // 【補足】ユーザーの表示言語（ロケール）設定のテスト。セッションが無くても変更できる。
  describe('setUserLanguage (#10234)', () => {
    // 【補足】ACP トランスポートがあっても、セッション不要のロケール変更は REST で送るか。
    it('uses REST for sessionless locale changes even with an ACP transport', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          language: 'en',
          outputLanguage: null,
          refresh: { runtimes: 0, sessions: 0, failed: 0 },
        }),
      );
      const transportFetch = vi
        .fn()
        .mockRejectedValue(new Error('No ACP mapping'));
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        transport: { fetch: transportFetch } as unknown as DaemonTransport,
      });
      await client.setUserLanguage('en');
      await client.workspaceByCwd('/secondary').setUiLanguage('en');
      expect(calls.map((call) => call.url)).toEqual([
        'http://daemon/language',
        'http://daemon/workspaces/%2Fsecondary/language',
      ]);
      expect(transportFetch).not.toHaveBeenCalled();
    });

    // 【補足】セッションなしで、選択したワークスペースに UI 言語を書き込むか。
    it('writes UI language to the selected workspace without a session', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          language: 'zh',
          outputLanguage: null,
          refresh: { runtimes: 0, sessions: 0, failed: 0 },
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client
        .workspaceByCwd('/secondary project')
        .setUiLanguage('zh', 'client-1');
      expect(calls[0]?.url).toBe(
        'http://daemon/workspaces/%2Fsecondary%20project/language',
      );
      expect(calls[0]?.method).toBe('POST');
      expect(JSON.parse(calls[0]!.body!)).toEqual({ language: 'zh' });
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    });

    // 【補足】セッション不要の `/language` ルートに POST し、型付き結果を返すか。
    it('POSTs to the sessionless /language route and returns the typed result', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          language: 'zh',
          outputLanguage: 'Chinese',
          refresh: { runtimes: 1, sessions: 2, failed: 0 },
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const result = await client.setUserLanguage('zh', {
        syncOutputLanguage: true,
      });
      expect(result).toEqual({
        language: 'zh',
        outputLanguage: 'Chinese',
        refresh: { runtimes: 1, sessions: 2, failed: 0 },
      });
      expect(calls[0]?.url).toBe('http://daemon/language');
      expect(calls[0]?.method).toBe('POST');
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        language: 'zh',
        syncOutputLanguage: true,
      });
    });

    // 【補足】syncOutputLanguage の既定を false にし、クライアント ID を転送するか。
    it('defaults syncOutputLanguage to false and forwards the client id', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          language: 'en',
          outputLanguage: null,
          refresh: { runtimes: 0, sessions: 0, failed: 0 },
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.setUserLanguage('en', { clientId: 'client-1' });
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        language: 'en',
        syncOutputLanguage: false,
      });
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    });

    // 【補足】古いデーモンの 404 を DaemonHttpError にするか。
    it('throws DaemonHttpError when an older daemon returns 404', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(404, { error: 'Not Found' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(client.setUserLanguage('zh')).rejects.toMatchObject({
        status: 404,
      });
    });
  });

  // 【補足】セッションの「mod 行」問い合わせ（UI 拡張行への質問）のテスト。
  describe('askSessionModRow', () => {
    // 【補足】どのトランスポート設定でも REST で POST するか。
    it.each(['rest', 'acp-http', 'acp-ws'] as const)(
      'POSTs the row over REST with a %s client',
      async (type) => {
        const answer = {
          status: 'answered',
          props: { text: '你好', isFirstOfReply: true },
        };
        const { fetch, calls } = recordingFetch(() =>
          jsonResponse(200, answer),
        );
        const client = new DaemonClient({
          baseUrl: 'http://daemon',
          ...(type === 'rest'
            ? { fetch }
            : {
                transport: {
                  type,
                  supportsReplay: true,
                  connected: true,
                  restFetch: fetch,
                  fetch: async () =>
                    jsonResponse(404, { error: 'No ACP mapping' }),
                  async *subscribeEvents() {},
                  dispose() {},
                },
              }),
        });
        const row = {
          component: 'AssistantMessage',
          props: { text: 'Hello', isFirstOfReply: true },
        };
        const signal = new AbortController().signal;
        await expect(
          client.askSessionModRow('s/1', row, { clientId: 'client-1', signal }),
        ).resolves.toEqual(answer);
        expect(calls[0]?.url).toBe('http://daemon/session/s%2F1/mod-row');
        expect(calls[0]?.method).toBe('POST');
        expect(JSON.parse(calls[0]!.body as string)).toEqual(row);
        expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
        expect(calls[0]?.signal).toBe(signal);
      },
    );
  });

  // 【補足】セッションの要約（recap）生成のテスト。
  describe('recapSession (#4175 follow-up)', () => {
    // 【補足】空ボディで POST し、型付き要約を返すか。
    it('POSTs an empty body and returns the typed recap', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          sessionId: 's-1',
          recap:
            'Debugging the auth retry race. Next: add deterministic timing.',
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const result = await client.recapSession('s-1');
      expect(result).toEqual({
        sessionId: 's-1',
        recap: 'Debugging the auth retry race. Next: add deterministic timing.',
      });
      expect(calls[0]?.url).toBe('http://daemon/session/s-1/recap');
      expect(calls[0]?.method).toBe('POST');
      expect(calls[0]?.body).toBe('{}');
    });

    // 【補足】ベストエフォートの失敗時の recap:null をそのまま返すか。
    it('returns recap:null verbatim when the daemon reports best-effort failure', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(200, { sessionId: 's-1', recap: null }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const result = await client.recapSession('s-1');
      expect(result.recap).toBeNull();
    });

    // 【補足】セッション ID を URL エンコードするか。
    it('URL-encodes the session id', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { sessionId: 's/1', recap: 'x' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.recapSession('s/1');
      expect(calls[0]?.url).toBe('http://daemon/session/s%2F1/recap');
    });

    // 【補足】X-Qwen-Client-Id を転送するか。
    it('forwards X-Qwen-Client-Id when supplied', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { sessionId: 's-1', recap: 'x' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.recapSession('s-1', { clientId: 'client-1' });
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    });

    // 【補足】AbortSignal を転送し、途中で取り消せるか。
    it('forwards the AbortSignal so callers can cancel mid-flight', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { sessionId: 's-1', recap: 'x' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const ctrl = new AbortController();
      await client.recapSession('s-1', { signal: ctrl.signal });
      expect(calls[0]?.signal).toBe(ctrl.signal);
    });

    // 【補足】未知セッションの 404 で例外を投げるか。
    it('throws on 404 when session is unknown', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(404, {
          error: 'session not found',
          code: 'session_not_found',
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(client.recapSession('s-1')).rejects.toMatchObject({
        status: 404,
      });
    });
  });

  // 【補足】セッション内容の生成（SSE でストリーミングされる生成イベント）のテスト。
  describe('generateSessionContent', () => {
    // 【補足】プロンプトを POST し、生成イベントを順に返すか。
    it('POSTs the prompt and yields generation SSE events', async () => {
      const frames = [
        'event: started\ndata: {"v":1,"type":"started","requestId":"r-1","model":"fast","modelSource":"fast"}\n\n',
        'event: thinking\ndata: {"v":1,"type":"thinking","requestId":"r-1"}\n\n',
        'event: delta\ndata: {"v":1,"type":"delta","requestId":"r-1","seq":0,"text":"translated"}\n\n',
        'event: done\ndata: {"v":1,"type":"done","requestId":"r-1","model":"fast","modelSource":"fast","inputTokens":8,"outputTokens":2}\n\n',
      ].join('');
      const { fetch, calls } = recordingFetch(() => sseResponse(frames));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const events = [];
      for await (const event of client.generateSessionContent(
        's/1',
        'Translate this',
        { clientId: 'client-1' },
      )) {
        events.push(event);
      }

      expect(events).toEqual([
        {
          v: 1,
          type: 'started',
          requestId: 'r-1',
          model: 'fast',
          modelSource: 'fast',
        },
        {
          v: 1,
          type: 'thinking',
          requestId: 'r-1',
        },
        {
          v: 1,
          type: 'delta',
          requestId: 'r-1',
          seq: 0,
          text: 'translated',
        },
        {
          v: 1,
          type: 'done',
          requestId: 'r-1',
          model: 'fast',
          modelSource: 'fast',
          inputTokens: 8,
          outputTokens: 2,
        },
      ]);
      expect(calls[0]?.url).toBe('http://daemon/session/s%2F1/generate');
      expect(calls[0]?.method).toBe('POST');
      expect(calls[0]?.headers.accept).toBe('text/event-stream');
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
      expect(JSON.parse(calls[0]?.body as string)).toEqual({
        prompt: 'Translate this',
      });
    });

    // 【補足】不正な形の生成イベントを型付き API に出さないか。
    it('does not expose malformed generation events through the typed API', async () => {
      const frames = [
        'event: delta\ndata: {"v":1,"type":"delta","requestId":"r-1","seq":"0","text":"invalid"}\n\n',
        'event: done\ndata: {"v":1,"type":"done","requestId":"r-1","modelSource":"fast"}\n\n',
        'event: error\ndata: {"v":1,"type":"error","code":"failed","message":"Generation failed"}\n\n',
      ].join('');
      const { fetch } = recordingFetch(() => sseResponse(frames));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const events = [];
      for await (const event of client.generateSessionContent('s-1', 'test')) {
        events.push(event);
      }

      expect(events).toEqual([
        {
          v: 1,
          type: 'error',
          code: 'failed',
          message: 'Generation failed',
        },
      ]);
    });
  });

  // 【補足】ターン実行中の追加メッセージ（mid-turn message）キュー投入のテスト。
  // Web Shell で、エージェントが動いている最中に入力したメッセージを次の区切りで流し込む仕組み。
  describe('enqueueMidTurnMessage (web-shell mid-turn drain)', () => {
    // 【補足】メッセージを POST し、accepted:true を返すか。
    it('POSTs the message and returns accepted:true', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { accepted: true, messageId: 'mid-1' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const result = await client.enqueueMidTurnMessage(
        's-1',
        'also check tests',
        { messageId: 'client-mid-1', eventDetailMode: 'summary' },
      );
      expect(result).toEqual({ accepted: true, messageId: 'mid-1' });
      expect(calls[0]?.url).toBe('http://daemon/session/s-1/mid-turn-message');
      expect(calls[0]?.method).toBe('POST');
      expect(JSON.parse(calls[0]?.body as string)).toEqual({
        eventDetailMode: 'summary',
        message: 'also check tests',
        messageId: 'client-mid-1',
      });
    });

    // 【補足】デーモンが受け入れを拒否した場合の accepted:false をそのまま返すか。
    it('returns accepted:false verbatim when the daemon rejects admission', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(200, { accepted: false }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const result = await client.enqueueMidTurnMessage('s-1', 'late');
      expect(result.accepted).toBe(false);
    });

    // 【補足】アイドル（ターン未実行）による拒否理由をそのまま返すか。
    it('returns the idle rejection reason verbatim', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(200, { accepted: false, reason: 'session_idle' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const result = await client.enqueueMidTurnMessage('s-1', 'late');
      expect(result).toEqual({ accepted: false, reason: 'session_idle' });
    });

    // 【補足】画像などメディアのコンテンツブロックをボディに含めるか。
    it('includes media content blocks in the POST body when provided', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { accepted: true, messageId: 'mid-1' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.enqueueMidTurnMessage('s-1', 'see this', {
        messageId: 'client-mid-1',
        content: [{ type: 'image', data: 'aW1n', mimeType: 'image/png' }],
      });
      expect(JSON.parse(calls[0]?.body as string)).toEqual({
        message: 'see this',
        messageId: 'client-mid-1',
        content: [{ type: 'image', data: 'aW1n', mimeType: 'image/png' }],
      });
    });

    // 【補足】メディアが無ければ content フィールドを省くか。
    it('omits the content field when no media blocks are attached', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { accepted: true }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.enqueueMidTurnMessage('s-1', 'plain', { content: [] });
      expect(JSON.parse(calls[0]?.body as string)).toEqual({
        message: 'plain',
      });
    });

    // 【補足】ID エンコード・クライアント ID 転送・中断シグナルの伝搬を確認。
    it('URL-encodes the session id, forwards client id, and propagates the abort signal', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { accepted: true }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const ctrl = new AbortController();
      await client.enqueueMidTurnMessage('s/1', 'hi', {
        clientId: 'client-1',
        signal: ctrl.signal,
      });
      expect(calls[0]?.url).toBe(
        'http://daemon/session/s%2F1/mid-turn-message',
      );
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
      // `fetchWithTimeout` composes the caller signal with its timeout
      // controller, so the forwarded signal is not identical to `ctrl.signal`,
      // but aborting the caller's signal must still propagate to the request
      // (this is what cancels a late mid-turn push at turn settle).
      //
      // 日本語
      // `fetchWithTimeout` は呼び出し側のシグナルを自前のタイムアウト用コントローラーと合成するので、
      // 転送されるシグナルは `ctrl.signal` と同一ではない。それでも呼び出し側のシグナルを中断すれば
      // リクエストに伝わらなければならない（これがターン終了時に遅れた mid-turn 投入を取り消す仕組み）。
      const forwarded = calls[0]?.signal;
      expect(forwarded).toBeDefined();
      expect(forwarded?.aborted).toBe(false);
      ctrl.abort();
      expect(forwarded?.aborted).toBe(true);
    });

    // 【補足】応答しないデーモンでも永久に待たず、タイムアウトで失敗するか。
    it('times out a hung daemon instead of hanging forever', async () => {
      // Regression guard for the `fetchWithTimeout` switch: a daemon that never
      // responds must reject (not wedge the void-ed caller in actions.ts). The
      // mock honours the abort signal like a real fetch, so the timeout's abort
      // settles it; before the switch this would hang on `transport.fetch`.
      //
      // 日本語
      // `fetchWithTimeout` への切り替えに対する退行防止: 一切応答しないデーモンでも reject しなければならない
      // （actions.ts で void 扱いにされた呼び出し元を止めたままにしない）。モックは本物の fetch のように中断シグナルに
      // 従うので、タイムアウトによる中断で決着する。切り替え前は `transport.fetch` で止まったままだった。
      const fetch = ((_url: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        })) as unknown as typeof globalThis.fetch;
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        fetchTimeoutMs: 20,
      });
      await expect(
        client.enqueueMidTurnMessage('s-1', 'hi'),
      ).rejects.toBeDefined();
    });

    // 【補足】未知セッションの 404 で例外を投げるか。
    it('throws on 404 when the session is unknown', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(404, {
          error: 'session not found',
          code: 'session_not_found',
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.enqueueMidTurnMessage('s-1', 'hi'),
      ).rejects.toMatchObject({ status: 404 });
    });
  });

  // 【補足】キュー中の mid-turn メッセージ一覧取得のテスト。
  describe('getMidTurnMessages', () => {
    // 【補足】エンコードしたセッションのスナップショットを、クライアント ID とシグナル付きで GET するか。
    it('GETs the encoded session snapshot with client identity and signal', async () => {
      const snapshot = {
        messages: [{ messageId: 'mid-1', text: 'shared message' }],
        settledMessageIds: ['mid-2'],
        promotedMessageIds: ['mid-3'],
      };
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, snapshot),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const ctrl = new AbortController();

      await expect(
        client.getMidTurnMessages('s/1', {
          clientId: 'client-1',
          signal: ctrl.signal,
        }),
      ).resolves.toEqual(snapshot);
      expect(calls[0]?.url).toBe(
        'http://daemon/session/s%2F1/mid-turn-messages',
      );
      expect(calls[0]?.method).toBe('GET');
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
      const forwarded = calls[0]?.signal;
      expect(forwarded?.aborted).toBe(false);
      ctrl.abort();
      expect(forwarded?.aborted).toBe(true);
    });
  });

  // 【補足】キュー中の mid-turn メッセージ削除のテスト。
  describe('removeMidTurnMessage', () => {
    // 【補足】エンコードしたメッセージ ID を、クライアント ID 付きで DELETE するか。
    it('DELETEs the encoded message id with client identity', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { removed: true }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.removeMidTurnMessage('s/1', 'mid/1', {
          clientId: 'client-1',
        }),
      ).resolves.toEqual({ removed: true });
      expect(calls[0]?.url).toBe(
        'http://daemon/session/s%2F1/mid-turn-messages/mid%2F1',
      );
      expect(calls[0]?.method).toBe('DELETE');
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    });
  });

  // 【補足】キュー中の mid-turn メッセージを即時送信するテスト。
  describe('sendMidTurnMessagesNow', () => {
    // 【補足】エンコードしたセッションにクライアント ID 付きで POST するか。
    it('POSTs to the encoded session with client identity', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { requested: true }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.sendMidTurnMessagesNow('s/1', { clientId: 'client-1' }),
      ).resolves.toEqual({ requested: true });
      expect(calls[0]?.url).toBe(
        'http://daemon/session/s%2F1/mid-turn-messages/send-now',
      );
      expect(calls[0]?.method).toBe('POST');
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
      expect(calls[0]?.headers['content-type']).toBe('application/json');
      expect(calls[0]?.body).toBe('{}');
    });

    // 【補足】ルートが無い古いデーモンはエラーとして表面化するか。
    it('surfaces an older daemon without the route as an error', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(404, { error: 'not found' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(client.sendMidTurnMessagesNow('s1')).rejects.toThrow();
    });
  });

  // 【補足】ワークスペースのツール有効/無効切り替えのテスト。
  describe('setWorkspaceToolEnabled (#4175 Wave 4 PR 17)', () => {
    // 【補足】enabled フラグを POST し、ツール名を URL エンコードするか。
    it('POSTs the enabled flag and URL-encodes the tool name', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { toolName: 'Bash', enabled: false }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const result = await client.setWorkspaceToolEnabled('Bash', false);
      expect(result).toEqual({ toolName: 'Bash', enabled: false });
      expect(calls[0]?.url).toBe('http://daemon/workspace/tools/Bash/enable');
      expect(calls[0]?.method).toBe('POST');
      expect(JSON.parse(calls[0]!.body!)).toEqual({ enabled: false });
    });

    // 【補足】`mcp__server__tool` のような二重アンダースコア付き MCP ツール名のエンコード確認。
    it('encodes MCP-qualified tool names with double underscores', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          toolName: 'mcp__github__create_issue',
          enabled: false,
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.setWorkspaceToolEnabled('mcp__github__create_issue', false);
      // `encodeURIComponent` does NOT encode `_`, so the path stays
      // readable; the assertion pins this so a well-meaning future
      // refactor that double-encodes accidentally is caught.
      //
      // 日本語
      // `encodeURIComponent` は `_` をエンコードしないので、パスは読みやすいまま。善意の将来の
      // リファクタリングでうっかり二重エンコードしてしまったら気付けるよう、ここで固定している。
      expect(calls[0]?.url).toBe(
        'http://daemon/workspace/tools/mcp__github__create_issue/enable',
      );
    });

    // 【補足】X-Qwen-Client-Id を転送するか。
    it('forwards X-Qwen-Client-Id when supplied', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { toolName: 'Bash', enabled: false }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.setWorkspaceToolEnabled('Bash', false, {
        clientId: 'client-1',
      });
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    });

    // 【補足】デーモンがルートを厳格にゲートしている場合の 401 で例外を投げるか。
    it('throws on 401 when daemon strict-gates the route', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(401, { error: 'token required', code: 'token_required' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.setWorkspaceToolEnabled('Bash', false),
      ).rejects.toMatchObject({ status: 401 });
    });
  });

  // 【補足】ワークスペースのスキル（Skill）1 件の有効/無効切り替えのテスト。
  describe('setWorkspaceSkillEnabled', () => {
    const response = {
      skillName: 'review/strict',
      enabled: false,
      changed: true,
      activation: 'applied',
      sessionsRefreshed: 2,
      sessionsFailed: 0,
    };

    // 【補足】フラグ・クライアント ID・URL エンコードしたスキル名を送るか。
    it('POSTs the flag, client id, and URL-encoded skill name', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, response),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.setWorkspaceSkillEnabled('review/strict', false, {
          clientId: 'client-1',
        }),
      ).resolves.toEqual(response);
      expect(calls[0]).toMatchObject({
        url: 'http://daemon/workspace/skills/review%2Fstrict/enable',
        method: 'POST',
        body: JSON.stringify({ enabled: false }),
      });
      expect(calls[0]?.headers['content-type']).toBe('application/json');
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    });

    // 【補足】ワークスペース修飾版ヘルパーでも同じことができるか。
    it('supports the workspace-qualified helper', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, response),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await client
        .workspaceByCwd('/tmp/work space')
        .setWorkspaceSkillEnabled('review/strict', false, {
          clientId: 'client-2',
        });

      expect(calls[0]).toMatchObject({
        url: 'http://daemon/workspaces/%2Ftmp%2Fwork%20space/skills/review%2Fstrict/enable',
        method: 'POST',
        body: JSON.stringify({ enabled: false }),
      });
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-2');
    });

    // 【補足】デーモンの構造化エラーをそのまま通すか。
    it('passes structured daemon errors through', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(409, {
          error: 'Skill review is locked',
          code: 'skill_not_toggleable',
          reason: 'locked',
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.setWorkspaceSkillEnabled('review', true),
      ).rejects.toMatchObject({
        status: 409,
        body: expect.objectContaining({ code: 'skill_not_toggleable' }),
      });
    });
  });

  // 【補足】ユーザー単位のスキル有効化設定のテスト。
  describe('setUserSkillsActivation', () => {
    // 【補足】ACP トランスポートがあっても REST を使うか。
    it('uses REST when the client has an ACP transport', async () => {
      const response = {
        scope: 'user',
        state: 'enabled',
        propagation: 'queued',
        results: [{ skillName: 'pdf', changed: true }],
      };
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, response),
      );
      const transportFetch = vi.fn(async () =>
        jsonResponse(404, { error: 'No ACP mapping' }),
      );
      const transport: DaemonTransport = {
        type: 'acp-http',
        supportsReplay: true,
        connected: true,
        fetch: transportFetch,
        async *subscribeEvents() {},
        dispose() {},
      };
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        transport,
      });

      await expect(
        client.setUserSkillsActivation(['pdf'], { state: 'enabled' }),
      ).resolves.toEqual(response);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        url: 'http://daemon/skills/activation',
        method: 'PUT',
      });
      expect(transportFetch).not.toHaveBeenCalled();
    });

    // 【補足】事前の読み取りなしで PUT 1 回だけを送るか（パラメータ化）。
    it.each([
      { state: 'enabled' },
      { state: 'disabled' },
      { state: 'disabled', mode: 'default' },
    ] as const)(
      'sends one PUT with no preliminary read for %j',
      async (activation) => {
        const response = {
          scope: 'user',
          ...activation,
          propagation: 'queued',
          results: [{ skillName: 'rust:pdf', changed: true }],
        };
        const { fetch, calls } = recordingFetch(() =>
          jsonResponse(200, response),
        );
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
        await expect(
          client.setUserSkillsActivation(['rust:pdf'], activation, {
            clientId: 'client-1',
          }),
        ).resolves.toEqual(response);
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({
          url: 'http://daemon/skills/activation',
          method: 'PUT',
          body: JSON.stringify({ skillNames: ['rust:pdf'], ...activation }),
          headers: {
            'content-type': 'application/json',
            'x-qwen-client-id': 'client-1',
          },
        });
      },
    );
  });

  // 【補足】ワークスペースの複数スキル一括有効/無効のテスト。
  describe('setWorkspaceSkillsEnabled', () => {
    const response = {
      enabled: false,
      activation: 'applied',
      sessionsRefreshed: 2,
      sessionsFailed: 0,
      results: [
        {
          skillName: 'review',
          enabled: false,
          changed: true,
        },
      ],
      errors: [],
    };

    // 【補足】スキル名一覧・フラグ・クライアント ID を POST するか。
    it('POSTs the Skill names, flag, and client id', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, response),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.setWorkspaceSkillsEnabled(['review', 'deploy'], false, {
          clientId: 'client-1',
        }),
      ).resolves.toEqual(response);
      expect(calls[0]).toMatchObject({
        url: 'http://daemon/workspace/skills/enable',
        method: 'POST',
        body: JSON.stringify({
          skillNames: ['review', 'deploy'],
          enabled: false,
        }),
      });
      expect(calls[0]?.headers['content-type']).toBe('application/json');
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    });

    // 【補足】ワークスペース修飾版ヘルパーでも同じことができるか。
    it('supports the workspace-qualified helper', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, response),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await client
        .workspaceByCwd('/tmp/work space')
        .setWorkspaceSkillsEnabled(['review', 'deploy'], false, {
          clientId: 'client-2',
        });

      expect(calls[0]).toMatchObject({
        url: 'http://daemon/workspaces/%2Ftmp%2Fwork%20space/skills/enable',
        method: 'POST',
        body: JSON.stringify({
          skillNames: ['review', 'deploy'],
          enabled: false,
        }),
      });
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-2');
    });

    // 【補足】enabled:true を主・修飾の両ヘルパーで変更せず送るか。
    it('POSTs enabled:true unchanged on the primary and qualified helpers', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, response),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await client.setWorkspaceSkillsEnabled(['review', 'deploy'], true);
      await client
        .workspaceByCwd('/tmp/work space')
        .setWorkspaceSkillsEnabled(['review', 'deploy'], true);

      expect(calls[0]).toMatchObject({
        url: 'http://daemon/workspace/skills/enable',
        method: 'POST',
        body: JSON.stringify({
          skillNames: ['review', 'deploy'],
          enabled: true,
        }),
      });
      expect(calls[1]).toMatchObject({
        url: 'http://daemon/workspaces/%2Ftmp%2Fwork%20space/skills/enable',
        method: 'POST',
        body: JSON.stringify({
          skillNames: ['review', 'deploy'],
          enabled: true,
        }),
      });
    });

    // 【補足】リクエストレベルのエラーをそのまま通すか。
    it('passes request-level errors through', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(400, {
          error: '`skillNames` must be a non-empty string array (max 100)',
          code: 'invalid_skill_names',
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.setWorkspaceSkillsEnabled([], false),
      ).rejects.toMatchObject({
        status: 400,
        body: expect.objectContaining({ code: 'invalid_skill_names' }),
      });
    });
  });

  // 【補足】スキル / 拡張機能（Extension）設定変更後、実行中セッションへ明示的に再読み込みさせる操作のテスト。
  // `cases` 配列で主/修飾 × Skill/Extension の 4 通りを同じテストに流す（テーブル駆動テスト）。
  describe('explicit session refresh', () => {
    const skillResult = {
      sessionsRefreshed: 1,
      sessionsFailed: 0,
      configsRefreshed: 2,
      configsFailed: 0,
      reason: 'all',
    };
    const cases = [
      {
        name: 'primary Skill',
        path: '/workspace/skills/refresh',
        invoke: (client: DaemonClient, sessionIds?: string[]) =>
          client.refreshWorkspaceSkills({ sessionIds }, 'client-1'),
        result: skillResult,
      },
      {
        name: 'qualified Skill',
        path: '/workspaces/%2Ftmp%2Fwork%20space/skills/refresh',
        invoke: (client: DaemonClient, sessionIds?: string[]) =>
          client
            .workspaceByCwd('/tmp/work space')
            .refreshSkillRuntime({ sessionIds }, 'client-1'),
        result: skillResult,
      },
      {
        name: 'primary Extension',
        path: '/workspace/extensions/refresh',
        invoke: (client: DaemonClient, sessionIds?: string[]) =>
          client.refreshExtensions('client-1', { sessionIds }),
        result: { refreshed: 1, failed: 0 },
      },
      {
        name: 'qualified Extension',
        path: '/workspaces/%2Ftmp%2Fwork%20space/extensions/refresh',
        invoke: (client: DaemonClient, sessionIds?: string[]) =>
          client
            .workspaceByCwd('/tmp/work space')
            .refreshExtensionRuntime('client-1', { sessionIds }),
        result: { accepted: true, operationId: 'op-refresh' },
      },
    ];

    // 【補足】対象セッションを選んだ再読み込みを REST で送るか。
    it.each(cases)(
      'sends a selected $name refresh over REST',
      async (target) => {
        const { fetch, calls } = recordingFetch(() =>
          jsonResponse(200, target.result),
        );
        const transportFetch = vi.fn(async () =>
          jsonResponse(200, { features: ['workspace_session_refresh'] }),
        );
        const client = new DaemonClient({
          baseUrl: 'http://daemon',
          token: 'token-1',
          fetch,
          transport: {
            type: 'acp-http',
            supportsReplay: true,
            connected: true,
            fetch: transportFetch,
            async *subscribeEvents() {},
            dispose() {},
          },
        });
        const sessionIds = ['with/slash', 'session-2', 'with/slash'];

        await expect(target.invoke(client, sessionIds)).resolves.toEqual(
          target.result,
        );
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({
          url: `http://daemon${target.path}`,
          method: 'POST',
          headers: {
            authorization: 'Bearer token-1',
            'x-qwen-client-id': 'client-1',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ sessionIds }),
        });
        expect(transportFetch).toHaveBeenCalledOnce();
        expect(transportFetch).toHaveBeenCalledWith(
          'http://daemon/capabilities',
          expect.objectContaining({
            headers: { Authorization: 'Bearer token-1' },
          }),
        );
      },
    );

    // 【補足】空の選択（対象なし）をそのまま送るか。
    it.each(cases)('preserves an empty selection for $name', async (target) => {
      const { fetch, calls } = recordingFetch((req) =>
        req.url.endsWith('/capabilities')
          ? jsonResponse(200, { features: ['workspace_session_refresh'] })
          : jsonResponse(200, target.result),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await target.invoke(client, []);
      expect(calls.map((call) => [call.method, call.body])).toEqual([
        ['GET', null],
        ['POST', JSON.stringify({ sessionIds: [] })],
      ]);
    });

    // 【補足】選択的再読み込みに未対応のデーモンでは拒否するか。
    it.each(cases)(
      'rejects unsupported selected $name refreshes',
      async (target) => {
        const { fetch, calls } = recordingFetch(() =>
          jsonResponse(200, { features: [] }),
        );
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

        await expect(target.invoke(client, [])).rejects.toMatchObject({
          name: 'DaemonCapabilityMissingError',
          capability: 'workspace_session_refresh',
        });
        expect(calls.map((call) => [call.method, call.url])).toEqual([
          ['GET', 'http://daemon/capabilities'],
        ]);
      },
    );

    // 【補足】全体再読み込みでも機能確認をするか。
    it.each(cases.slice(0, 2))(
      'checks the capability for a full $name refresh',
      async (target) => {
        const { fetch, calls } = recordingFetch((req) =>
          req.url.endsWith('/capabilities')
            ? jsonResponse(200, { features: ['workspace_session_refresh'] })
            : jsonResponse(200, skillResult),
        );
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

        await target.invoke(client);
        expect(calls.map((call) => [call.method, call.body])).toEqual([
          ['GET', null],
          ['POST', '{}'],
        ]);
      },
    );

    // 【補足】拡張機能の全体再読み込みは機能確認なしで従来どおり動くか（互換性）。
    it('keeps full Extension refreshes compatible without a capability probe', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { refreshed: 2, failed: 0 }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await client.refreshExtensions('client-1');
      await client
        .workspaceById('workspace/id')
        .refreshExtensionRuntime('client-2', {});
      await client.refreshExtensions('client-3', { sessionIds: undefined });
      await client
        .workspaceById('workspace/id')
        .refreshExtensionRuntime('client-4', { sessionIds: undefined });
      expect(calls.map((call) => [call.method, call.url, call.body])).toEqual([
        ['POST', 'http://daemon/workspace/extensions/refresh', '{}'],
        [
          'POST',
          'http://daemon/workspaces/workspace%2Fid/extensions/refresh',
          '{}',
        ],
        ['POST', 'http://daemon/workspace/extensions/refresh', '{}'],
        [
          'POST',
          'http://daemon/workspaces/workspace%2Fid/extensions/refresh',
          '{}',
        ],
      ]);
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
      expect(calls[1]?.headers['x-qwen-client-id']).toBe('client-2');
    });
  });

  // 【補足】ワークスペースのスキル管理（設定変更・アップロード・削除）のテスト。
  describe('workspace Skill management', () => {
    // 【補足】設定変更を単一ルートまたは修飾ルートの持ち主に振り分けるか。
    it('routes config mutations to their singular or qualified owner', async () => {
      const response = { skillName: 'demo-skill', activation: 'reconciling' };
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, response),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const workspace = client.workspaceByCwd('/tmp/work space');
      const globalRequest = {
        name: 'demo-skill',
        scope: 'global' as const,
        source: { type: 'folder' as const, path: '/tmp/demo-skill' },
      };
      const workspaceRequest = {
        ...globalRequest,
        scope: 'workspace' as const,
      };

      await client.installWorkspaceConfigSkill(globalRequest);
      await client.deleteWorkspaceConfigSkill('demo-skill', 'global');
      await workspace.installWorkspaceConfigSkill(workspaceRequest);
      await workspace.deleteWorkspaceConfigSkill('demo-skill', 'workspace');
      await workspace.setWorkspaceConfigSkillEnabled('demo-skill', false, {
        clientId: 'client-1',
      });

      expect(calls.map((call) => [call.method, call.url])).toEqual([
        ['POST', 'http://daemon/workspace/config/skills/install'],
        [
          'DELETE',
          'http://daemon/workspace/config/skills/demo-skill?scope=global',
        ],
        [
          'POST',
          'http://daemon/workspaces/%2Ftmp%2Fwork%20space/config/skills/install',
        ],
        [
          'DELETE',
          'http://daemon/workspaces/%2Ftmp%2Fwork%20space/config/skills/demo-skill?scope=workspace',
        ],
        [
          'POST',
          'http://daemon/workspaces/%2Ftmp%2Fwork%20space/config/skills/demo-skill/enable',
        ],
      ]);
      expect(calls.at(-1)?.headers['x-qwen-client-id']).toBe('client-1');
    });

    // 【補足】スキルパッケージをアップロードするか。
    it('uploads a Skill package', async () => {
      const response = {
        skillName: 'demo-skill',
        scope: 'workspace',
        installedPath: '/workspace/.qwen/skills/demo-skill/SKILL.md',
      };
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, response),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const request = {
        name: 'demo-skill',
        scope: 'workspace' as const,
        source: {
          type: 'folder' as const,
          path: '/Users/example/skills/demo-skill',
        },
      };

      await expect(client.installWorkspaceSkill(request)).resolves.toEqual(
        response,
      );
      expect(calls[0]).toMatchObject({
        url: 'http://daemon/workspace/skills/install',
        method: 'POST',
        body: JSON.stringify(request),
      });
    });

    // 【補足】グローバルスキルを削除するか。
    it('deletes a global Skill', async () => {
      const response = {
        skillName: 'demo-skill',
        scope: 'global',
        deleted: true,
      };
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, response),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.deleteWorkspaceSkill('demo-skill', 'global'),
      ).resolves.toEqual(response);
      expect(calls[0]).toMatchObject({
        url: 'http://daemon/workspace/skills/demo-skill?scope=global',
        method: 'DELETE',
      });
    });
  });

  // 【補足】ワークスペース初期化（QWEN.md 生成等）のテスト。
  describe('initWorkspace (#4175 Wave 4 PR 17)', () => {
    // 【補足】force 省略時は空ボディで POST するか。
    it('POSTs an empty body when force is omitted', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { path: '/work/QWEN.md', action: 'created' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const result = await client.initWorkspace();
      expect(result).toEqual({ path: '/work/QWEN.md', action: 'created' });
      expect(calls[0]?.url).toBe('http://daemon/workspace/init');
      expect(calls[0]?.method).toBe('POST');
      expect(JSON.parse(calls[0]!.body!)).toEqual({});
    });

    // 【補足】force:true をボディで転送するか。
    it('forwards force:true in the body', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { path: '/work/QWEN.md', action: 'overwrote' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const result = await client.initWorkspace({ force: true });
      expect(result.action).toBe('overwrote');
      expect(JSON.parse(calls[0]!.body!)).toEqual({ force: true });
    });

    // 【補足】force:false なら省略して既定の空ボディにするか。
    it('omits force when explicitly false (default-empty body)', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { path: '/work/QWEN.md', action: 'created' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.initWorkspace({ force: false });
      expect(JSON.parse(calls[0]!.body!)).toEqual({});
    });

    // 【補足】409 競合（既に存在）で例外を投げるか。
    it('throws on 409 conflict', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(409, {
          error: 'file exists',
          code: 'workspace_init_conflict',
          path: '/work/QWEN.md',
          existingSize: 1234,
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(client.initWorkspace()).rejects.toMatchObject({
        status: 409,
      });
    });
  });

  // 【補足】ワークスペース信頼（trust。そのフォルダのコードを信頼して実行してよいか）のテスト。
  describe('workspaceTrust', () => {
    const trustStatus = {
      v: 1,
      workspaceCwd: '/work',
      folderTrustEnabled: true,
      effective: { state: 'trusted', source: 'file' },
      explicitTrustLevel: 'TRUST_FOLDER',
      requiresDaemonRestartForChanges: true,
    };

    // 【補足】`GET /workspace/trust` を呼ぶか。
    it('calls GET /workspace/trust', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, trustStatus),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const result = await client.workspaceTrust();

      expect(result).toEqual(trustStatus);
      expect(calls[0]?.url).toBe('http://daemon/workspace/trust');
      expect(calls[0]?.method).toBe('GET');
    });

    // 【補足】v2 の信頼状態を要求しつつ、v1 応答へのフォールバックも壊さないか。
    it('requests v2 trust status without breaking v1 fallback responses', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, trustStatus),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const result = await client.workspaceTrust({ statusVersion: 2 });

      expect(result).toEqual(trustStatus);
      expect(calls[0]?.url).toBe(
        'http://daemon/workspace/trust?statusVersion=2',
      );
    });

    // 【補足】希望する状態と理由を POST するか。
    it('requestWorkspaceTrustChange posts desired state and reason', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(202, {
          accepted: true,
          desiredState: 'untrusted',
          requiresOperatorAction: true,
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const result = await client.requestWorkspaceTrustChange(
        { desiredState: 'untrusted', reason: 'remote user request' },
        'client-1',
      );

      expect(result).toEqual({
        accepted: true,
        desiredState: 'untrusted',
        requiresOperatorAction: true,
      });
      expect(calls[0]?.url).toBe('http://daemon/workspace/trust/request');
      expect(calls[0]?.method).toBe('POST');
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        desiredState: 'untrusted',
        reason: 'remote user request',
      });
    });

    // 【補足】`/workspace/trust/grant` に POST するか。
    it('grantWorkspaceTrust posts to /workspace/trust/grant', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, trustStatus),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const result = await client.grantWorkspaceTrust({ clientId: 'client-1' });

      expect(result).toEqual(trustStatus);
      expect(calls[0]?.url).toBe('http://daemon/workspace/trust/grant');
      expect(calls[0]?.method).toBe('POST');
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    });

    // 【補足】ワークスペース修飾版は修飾ルートを使うか。
    it('workspace-scoped grantWorkspaceTrust targets the qualified route', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, trustStatus),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const result = await client
        .workspaceByCwd('/work/secondary')
        .grantWorkspaceTrust();

      expect(result).toEqual(trustStatus);
      expect(calls[0]?.url).toBe(
        'http://daemon/workspaces/%2Fwork%2Fsecondary/trust/grant',
      );
      expect(calls[0]?.method).toBe('POST');
    });
  });

  // 【補足】ワークスペースの権限ルール（allow/deny 等）の読み書きテスト。
  describe('workspacePermissions', () => {
    const permissionsStatus = {
      v: 1,
      user: {
        path: '/home/.qwen/settings.json',
        rules: { allow: ['Bash(git status)'], ask: [], deny: [] },
      },
      workspace: {
        path: '/work/.qwen/settings.json',
        rules: { allow: [], ask: ['Bash(npm *)'], deny: ['Read(.env)'] },
      },
      merged: {
        allow: ['Bash(git status)'],
        ask: ['Bash(npm *)'],
        deny: ['Read(.env)'],
      },
      isTrusted: true,
    };

    // 【補足】`GET /workspace/permissions` を呼ぶか。
    it('calls GET /workspace/permissions', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, permissionsStatus),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const result = await client.workspacePermissions();

      expect(result).toEqual(permissionsStatus);
      expect(calls[0]?.url).toBe('http://daemon/workspace/permissions');
      expect(calls[0]?.method).toBe('GET');
    });

    // 【補足】scope・ruleType・rules を POST するか。
    it('posts scope ruleType and rules when setting permissions', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, permissionsStatus),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await client.setWorkspacePermissionRules('workspace', 'deny', [
        'Read(.env)',
      ]);

      expect(calls[0]?.url).toBe('http://daemon/workspace/permissions');
      expect(calls[0]?.method).toBe('POST');
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        scope: 'workspace',
        ruleType: 'deny',
        rules: ['Read(.env)'],
      });
    });

    // 【補足】ルール追加はスコープ内の既存ルールと重複排除するか。
    it('addWorkspacePermissionRule deduplicates against scope-local rules', async () => {
      const { fetch, calls } = recordingFetch((req) => {
        if (req.method === 'GET') return jsonResponse(200, permissionsStatus);
        return jsonResponse(200, permissionsStatus);
      });
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const result = await client.addWorkspacePermissionRule(
        'workspace',
        'deny',
        ' Read(.env) ',
      );

      expect(result).toEqual(permissionsStatus);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.method).toBe('GET');
    });

    // 【補足】存在しないルールの削除は何もしない（no-op）か。
    it('removeWorkspacePermissionRule preserves missing rule as no-op', async () => {
      const { fetch, calls } = recordingFetch((req) => {
        if (req.method === 'GET') return jsonResponse(200, permissionsStatus);
        return jsonResponse(200, permissionsStatus);
      });
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const result = await client.removeWorkspacePermissionRule(
        'workspace',
        'deny',
        'Bash(rm *)',
      );

      expect(result).toEqual(permissionsStatus);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.method).toBe('GET');
    });
  });

  // 【補足】GitHub 連携セットアップのテスト。
  describe('setupGithub', () => {
    // 【補足】同意（consent）を POST するか。
    it('posts consent to /workspace/setup-github', async () => {
      const body = {
        kind: 'github_setup',
        workspaceCwd: '/work',
        gitRepoRoot: '/work',
        releaseTag: 'v1.2.3',
        readmeUrl: 'https://github.com/QwenLM/qwen-code-action',
        workflows: [],
        gitignore: { path: '.gitignore', status: 'unchanged' },
        warnings: [],
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, body));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const result = await client.setupGithub({ consent: true });

      expect(result).toEqual(body);
      expect(calls[0]?.url).toBe('http://daemon/workspace/setup-github');
      expect(calls[0]?.method).toBe('POST');
      expect(JSON.parse(calls[0]!.body!)).toEqual({ consent: true });
    });

    // 【補足】クライアント ID を転送するか。
    it('forwards client id', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          kind: 'github_setup',
          workspaceCwd: '/work',
          gitRepoRoot: '/work',
          releaseTag: 'v1.2.3',
          readmeUrl: 'https://github.com/QwenLM/qwen-code-action',
          workflows: [],
          gitignore: { path: '.gitignore', status: 'unchanged' },
          warnings: [],
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await client.setupGithub({ consent: true }, 'client-1');

      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    });

    // 【補足】セットアップ失敗を DaemonHttpError にするか。
    it('throws DaemonHttpError for setup failures', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(502, {
          code: 'github_release_lookup_failed',
          error: 'Unable to look up release',
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.setupGithub({ consent: true }),
      ).rejects.toBeInstanceOf(DaemonHttpError);
    });

    // 【補足】クライアント既定タイムアウトより長く実行できるか。
    it('allows setup-github to run longer than the client default timeout', async () => {
      const body = {
        kind: 'github_setup',
        workspaceCwd: '/work',
        gitRepoRoot: '/work',
        releaseTag: 'v1.2.3',
        readmeUrl: 'https://github.com/QwenLM/qwen-code-action',
        workflows: [],
        gitignore: { path: '.gitignore', status: 'unchanged' },
        warnings: [],
      };
      const fetch = vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(
                init.signal!.reason ??
                  new DOMException('aborted', 'AbortError'),
              );
            });
            setTimeout(() => resolve(jsonResponse(200, body)), 20);
          }),
      ) as unknown as typeof globalThis.fetch;
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        fetchTimeoutMs: 1,
      });

      await expect(client.setupGithub({ consent: true })).resolves.toEqual(
        body,
      );
    });
  });

  // 【補足】MCP 再起動のタイムアウトが「サーバー期限 300 秒 + クライアント余裕」で連動していることの確認。
  // 定数は acp-bridge パッケージで共有されており、片方だけ変えるとクライアントが先に諦める事故になるため。
  describe('MCP restart timeout coupling (#4330)', () => {
    it('SDK default timeout equals server deadline + client headroom', async () => {
      const { MCP_RESTART_SERVER_DEADLINE_MS, MCP_RESTART_CLIENT_HEADROOM_MS } =
        await import('@qwen-code/acp-bridge/mcpTimeouts');
      const expected =
        MCP_RESTART_SERVER_DEADLINE_MS + MCP_RESTART_CLIENT_HEADROOM_MS;
      expect(expected).toBe(330_000);
      expect(MCP_RESTART_SERVER_DEADLINE_MS).toBe(300_000);
      expect(MCP_RESTART_CLIENT_HEADROOM_MS).toBeGreaterThanOrEqual(10_000);
    });
  });

  // 【補足】チャンネルワーカー（外部チャットサービス連携プロセス）の再読み込みテスト。
  describe('reloadChannelWorker', () => {
    // 【補足】空ボディで POST し、型付き結果を返すか。
    it('POSTs /workspace/channel/reload with an empty body and returns the typed result', async () => {
      const worker = {
        enabled: true,
        state: 'running',
        channels: ['telegram'],
        pid: 4321,
        restartCount: 1,
      };
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { reloaded: true, worker }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const result = await client.reloadChannelWorker();
      expect(result).toEqual({ reloaded: true, worker });
      expect(calls[0]?.url).toBe('http://daemon/workspace/channel/reload');
      expect(calls[0]?.method).toBe('POST');
      expect(calls[0]?.body).toBe('{}');
    });

    // 【補足】クライアント ID ヘッダーを転送するか。
    it('forwards the client id header', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          reloaded: true,
          worker: { enabled: true, state: 'running', channels: [] },
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.reloadChannelWorker({ clientId: 'client-9' });
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-9');
    });

    // 【補足】非 2xx（チャンネル機能が無効など）で reject するか。
    it('rejects on a non-2xx response (channels not enabled)', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(409, {
          error: 'no channel worker',
          code: 'channel_worker_not_enabled',
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(client.reloadChannelWorker()).rejects.toMatchObject({
        status: 409,
      });
    });
  });

  // 【補足】チャンネルワーカーのランタイム制御（状態取得・選択変更・停止）のテスト。
  describe('channel worker runtime control', () => {
    const state = {
      enabled: true,
      selection: { mode: 'names' as const, names: ['telegram'] },
      transition: 'idle' as const,
      workers: [
        {
          enabled: true,
          state: 'running',
          channels: ['telegram'],
          workspaceId: 'primary',
          workspaceCwd: '/work',
          primary: true,
        },
      ],
    };

    // 【補足】現在のマネージャー状態をクライアント ID 付きで GET するか。
    it('GETs the current manager state with client identity', async () => {
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, state));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.getChannelWorkerControl({ clientId: 'client-7' }),
      ).resolves.toEqual(state);
      expect(calls[0]).toMatchObject({
        url: 'http://daemon/workspace/channel',
        method: 'GET',
      });
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-7');
    });

    // 【補足】選択を PUT し、置き換えのメタデータを返すか。
    it('PUTs the selection and returns replacement metadata', async () => {
      const result = {
        changed: true,
        replaced: true,
        partial: false,
        state,
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, result));
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        token: 'secret',
        fetch,
      });

      await expect(
        client.setChannelWorkerSelection(
          { mode: 'names', names: ['telegram'] },
          { clientId: 'client-8' },
        ),
      ).resolves.toEqual(result);
      expect(calls[0]).toMatchObject({
        url: 'http://daemon/workspace/channel',
        method: 'PUT',
        body: JSON.stringify({
          selection: { mode: 'names', names: ['telegram'] },
        }),
      });
      expect(calls[0]?.headers).toMatchObject({
        authorization: 'Bearer secret',
        'content-type': 'application/json',
        'x-qwen-client-id': 'client-8',
      });
    });

    // 【補足】502 応答の構造化された起動失敗ボディを保持するか。
    it('preserves structured startup failure bodies on 502 responses', async () => {
      const body = {
        error: 'Channel worker exited before ready.',
        code: 'channel_worker_start_failed',
        rolledBack: true,
        state: {
          enabled: false,
          selection: null,
          transition: 'idle',
          workers: [],
        },
        startupFailures: [
          {
            workspaceCwd: '/work',
            channel: 'telegram',
            phase: 'connect',
            code: 'ECONNREFUSED',
            message: 'connection refused',
          },
        ],
      };
      const { fetch } = recordingFetch(() => jsonResponse(502, body));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const error = await client
        .setChannelWorkerSelection({ mode: 'all' })
        .catch((value: unknown) => value);

      expect(error).toBeInstanceOf(DaemonHttpError);
      expect((error as DaemonHttpError).status).toBe(502);
      expect((error as DaemonHttpError).body).toEqual(body);
    });

    // 【補足】DELETE は冪等で、HTTP 失敗を対応する例外に変換するか。
    it('DELETEs idempotently and maps HTTP failures', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          changed: true,
          state: {
            enabled: false,
            selection: null,
            transition: 'idle',
            workers: [],
          },
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(client.stopChannelWorker()).resolves.toMatchObject({
        changed: true,
      });
      expect(calls[0]).toMatchObject({
        url: 'http://daemon/workspace/channel',
        method: 'DELETE',
        body: null,
      });

      const failing = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch: recordingFetch(() =>
          jsonResponse(500, {
            error: 'stop failed',
            code: 'channel_worker_stop_failed',
          }),
        ).fetch,
      });
      await expect(failing.stopChannelWorker()).rejects.toMatchObject({
        status: 500,
      });
    });

    // 【補足】ライフサイクル変更系が汎用タイムアウトより長く待てるか。
    it('allows lifecycle mutations to outlive the generic fetch timeout', async () => {
      const fetch = vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(
                init.signal!.reason ??
                  new DOMException('aborted', 'AbortError'),
              );
            });
            setTimeout(() => {
              const method = init?.method;
              resolve(
                jsonResponse(
                  200,
                  method === 'POST'
                    ? { reloaded: true, worker: state.workers[0] }
                    : method === 'PUT'
                      ? {
                          changed: true,
                          replaced: false,
                          partial: false,
                          state,
                        }
                      : {
                          changed: true,
                          state: {
                            enabled: false,
                            selection: null,
                            transition: 'idle',
                            workers: [],
                          },
                        },
                ),
              );
            }, 20);
          }),
      ) as unknown as typeof globalThis.fetch;
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        fetchTimeoutMs: 1,
      });

      await expect(
        Promise.all([
          client.reloadChannelWorker(),
          client.setChannelWorkerSelection({ mode: 'all' }),
          client.stopChannelWorker(),
        ]),
      ).resolves.toHaveLength(3);
    });

    // 【補足】チャンネル制御の予算が timeoutMs 指定に応じて保たれるか（パラメータ化）。
    it.each([
      ['legacy', undefined, 2_130_000],
      ['legacy', 12, 12],
      ['legacy', 0, 0],
      ['workspace', undefined, 2_130_000],
      ['workspace', 12, 12],
      ['workspace', 0, 0],
    ] as const)(
      'preserves the %s channel-control budget with timeoutMs=%s',
      async (scope, timeoutMs, expectedBudgetMs) => {
        vi.useFakeTimers();
        try {
          let finish: ((response: Response) => void) | undefined;
          const { fetch, calls } = recordingFetch(
            (req) =>
              new Promise<Response>((resolve, reject) => {
                finish = resolve;
                req.signal?.addEventListener(
                  'abort',
                  () => reject(req.signal?.reason),
                  { once: true },
                );
              }),
          );
          const client = new DaemonClient({
            baseUrl: 'http://daemon',
            fetch,
            fetchTimeoutMs: 1,
          });
          const request =
            scope === 'legacy'
              ? client.stopChannelWorker({ timeoutMs })
              : client
                  .workspaceByCwd('/work/secondary')
                  .stopWorkspaceChannel('bot', { timeoutMs });
          const result = request.catch((error: unknown) => error);

          await vi.advanceTimersByTimeAsync(0);
          expect(calls).toHaveLength(1);
          if (expectedBudgetMs === 0) {
            await vi.advanceTimersByTimeAsync(2_130_000);
            expect(calls[0]?.signal?.aborted ?? false).toBe(false);
            finish!(jsonResponse(200, { changed: true }));
            await expect(result).resolves.toEqual({ changed: true });
          } else {
            await vi.advanceTimersByTimeAsync(expectedBudgetMs - 1);
            expect(calls[0]?.signal?.aborted).toBe(false);
            await vi.advanceTimersByTimeAsync(1);
            expect(calls[0]?.signal?.aborted).toBe(true);
            await expect(result).resolves.toBe(calls[0]?.signal?.reason);
          }
        } finally {
          vi.useRealTimers();
        }
      },
    );
  });

  // 【補足】MCP サーバー 1 件の再起動 `restartMcpServer` のテスト。タイムアウト上書きの挙動が中心。
  describe('restartMcpServer (#4175 Wave 4 PR 17)', () => {
    // 【補足】空ボディで POST し、成功時の型付き結果を返すか。
    it('POSTs an empty body and returns the typed result on success', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          serverName: 'docs',
          restarted: true,
          durationMs: 1234,
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const result = await client.restartMcpServer('docs');
      expect(result).toEqual({
        serverName: 'docs',
        restarted: true,
        durationMs: 1234,
      });
      expect(calls[0]?.url).toBe('http://daemon/workspace/mcp/docs/restart');
      expect(calls[0]?.method).toBe('POST');
      expect(JSON.parse(calls[0]!.body!)).toEqual({});
    });

    // 【補足】ソフトスキップ（再起動不要等）の判別共用体（discriminated union）の形をそのまま返すか。
    it('returns the soft-skip discriminated shape unchanged', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(200, {
          serverName: 'docs',
          restarted: false,
          skipped: true,
          reason: 'in_flight',
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const result = await client.restartMcpServer('docs');
      expect(result).toEqual({
        serverName: 'docs',
        restarted: false,
        skipped: true,
        reason: 'in_flight',
      });
    });

    // 【補足】サーバー名を URL エンコードするか。
    it('URL-encodes the server name', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          serverName: 'foo bar',
          restarted: true,
          durationMs: 0,
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.restartMcpServer('foo bar');
      expect(calls[0]?.url).toBe(
        'http://daemon/workspace/mcp/foo%20bar/restart',
      );
    });

    // 【補足】X-Qwen-Client-Id を転送するか。
    it('forwards X-Qwen-Client-Id when supplied', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          serverName: 'docs',
          restarted: true,
          durationMs: 0,
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.restartMcpServer('docs', { clientId: 'client-1' });
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    });

    // 【補足】entryIndex を転送し、プールのエントリ結果を返すか。
    it('forwards entryIndex and returns pool entry results', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          serverName: 'docs',
          entries: [
            { entryIndex: 3, restarted: true, durationMs: 42 },
            { entryIndex: 4, restarted: false, reason: 'in_flight' },
          ],
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const result = await client.restartMcpServer('docs', { entryIndex: 3 });
      expect(calls[0]?.url).toBe(
        'http://daemon/workspace/mcp/docs/restart?entryIndex=3',
      );
      expect('entries' in result).toBe(true);
      if (!('entries' in result)) throw new Error('expected entry results');
      expect(result.entries).toEqual([
        { entryIndex: 3, restarted: true, durationMs: 42 },
        { entryIndex: 4, restarted: false, reason: 'in_flight' },
      ]);
    });

    // 【補足】ワイルドカードの entryIndex を変更せず転送するか。
    it('forwards wildcard entryIndex unchanged', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          serverName: 'docs',
          entries: [],
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await client.restartMcpServer('docs', { entryIndex: '*' });

      expect(calls[0]?.url).toBe(
        'http://daemon/workspace/mcp/docs/restart?entryIndex=*',
      );
    });

    // 【補足】未知のサーバーの 404 で例外を投げるか。
    it('throws on 404 when the daemon reports an unknown server', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(404, { error: 'no such server' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(client.restartMcpServer('ghost')).rejects.toMatchObject({
        status: 404,
      });
    });

    // 【補足】クライアント既定タイムアウトより遅い応答でも、既定の再起動用上書きで生き残るか。
    it('survives a slow daemon response longer than the client default timeout (#4282 fold-in 5 P2-3)', async () => {
      // The daemon-side restart waits up to 300s for stdio MCP
      // discovery. The client-wide `fetchTimeoutMs` defaults to 30s,
      // so without the per-call override, a valid 60s+ restart would
      // be aborted client-side while the daemon kept working.
      // Simulate a 1.2s response with the default 1s `fetchTimeoutMs`
      // — without the override the call would timeout; with it the
      // call resolves successfully.
      //
      // #4297 fold-in 2 (copilot, wenshao C2): the stub must
      // observe `init.signal` so a regression that removes the
      // per-call override (and thus the 1s default fires) actually
      // rejects the in-flight promise. The previous version resolved
      // the response unconditionally and the test passed even when
      // the abort signal had already fired — false-negative coverage.
      //
      // 日本語
      // デーモン側の再起動は stdio MCP のディスカバリを最大 300 秒待つ。クライアント全体の
      // `fetchTimeoutMs` の既定は 30 秒なので、呼び出し単位の上書きが無いと、正当な 60 秒以上の再起動が
      // デーモンは処理中なのにクライアント側で中断されてしまう。
      // ここでは既定の `fetchTimeoutMs` を 1 秒にして 1.2 秒の応答をシミュレートする。上書きが無ければ
      // タイムアウトし、あれば正常に resolve する。
      //
      // #4297 fold-in 2（copilot, wenshao C2）: スタブは `init.signal` を監視しなければならない。そうすれば
      // 呼び出し単位の上書きを消す退行（その結果 1 秒の既定値が発火する）で実行中の Promise が実際に reject される。
      // 以前の版は無条件に応答を resolve していたので、中断シグナルが既に発火していてもテストが通っていた
      // ＝偽陰性のカバレッジだった。
      let resolveResponse: ((v: Response) => void) | undefined;
      let rejectResponse: ((reason: unknown) => void) | undefined;
      const slowFetch = vi.fn(
        (_input: RequestInfo | URL, init?: { signal?: AbortSignal | null }) =>
          new Promise<Response>((resolve, reject) => {
            resolveResponse = resolve;
            rejectResponse = reject;
            init?.signal?.addEventListener('abort', () => {
              reject(
                init.signal!.reason ??
                  new DOMException('aborted', 'AbortError'),
              );
            });
          }),
      );
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch: slowFetch as unknown as typeof globalThis.fetch,
        fetchTimeoutMs: 1_000,
      });
      const inflight = client.restartMcpServer('docs');
      // Resolve the promise after the client default would have timed
      // out — proving the per-call override extends the budget. The
      // abort listener above guarantees that if the override is ever
      // removed, this resolve never fires (the abort rejects first).
      //
      // 日本語
      // クライアントの既定値ならタイムアウトしていたはずの時点の後で Promise を resolve する
      // ＝呼び出し単位の上書きが予算を延ばしている証明。上の abort リスナーにより、上書きが消された場合は
      // この resolve は決して発火しない（中断の reject が先に起きる）。
      void rejectResponse;
      setTimeout(() => {
        resolveResponse?.(
          jsonResponse(200, {
            serverName: 'docs',
            restarted: true,
            durationMs: 1200,
          }),
        );
      }, 1_200);
      await expect(inflight).resolves.toMatchObject({
        serverName: 'docs',
        restarted: true,
      });
    });

    // 【補足】呼び出し側が指定した `timeoutMs` 上書きを尊重するか。
    it('honors a caller-provided `timeoutMs` override (#4282 fold-in 5 P2-3)', async () => {
      // When the caller sets a tighter cap, the per-call override
      // wins over the 5-minute default. Verify by passing a 50ms
      // budget against a stub that rejects only when its
      // `init.signal` aborts — proving the abort actually fired
      // rather than relying on a sleep racing the timeout.
      //
      // 日本語
      // 呼び出し側がより厳しい上限を設定した場合、呼び出し単位の上書きが 5 分の既定値に勝つ。50ms の予算を、
      // `init.signal` が中断されたときだけ reject するスタブに対して渡して検証する。タイムアウトとスリープの
      // 競争に頼らず、中断が実際に発火したことを証明できる。
      const slowFetch = vi.fn(
        (_input: RequestInfo | URL, init?: { signal?: AbortSignal | null }) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(
                init.signal!.reason ??
                  new DOMException('aborted', 'AbortError'),
              );
            });
          }),
      );
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch: slowFetch as unknown as typeof globalThis.fetch,
      });
      await expect(
        client.restartMcpServer('docs', { timeoutMs: 50 }),
      ).rejects.toThrow();
    });

    // 【補足】`timeoutMs: 0` を「タイムアウト無効」として扱うか。
    it('honors `timeoutMs: 0` as "disable the timeout" (#4297 fold-in 2 C1)', async () => {
      // The JSDoc on `restartMcpServer` documents `0` as "disable
      // the timeout entirely". Use a 1ms client-wide default so a
      // regression that ignores the 0 override would abort almost
      // immediately. The slow stub resolves after 50ms — well past
      // the 1ms default but only because 0 disables the timer.
      //
      // #4297 fold-in 4 (wenshao critical, addresses #3260810242):
      // the stub must observe `init.signal` and reject on abort.
      // Without the listener, a regression where the override is
      // ignored fires the AbortController at 1ms but the stub never
      // sees it — the promise stays pending until the 50ms
      // `resolveResponse` wins, leaving the test green and the
      // "0 disables timeout" contract unprotected. Mirrors the
      // listener pattern in the two sibling tests above.
      //
      // 日本語
      // `restartMcpServer` の JSDoc は `0` を「タイムアウトを完全に無効化」と説明している。クライアント全体の
      // 既定値を 1ms にして、0 の上書きを無視する退行ならほぼ即座に中断されるようにする。遅いスタブは
      // 50ms 後に resolve する。1ms の既定値をはるかに超えるが、0 がタイマーを無効にしているから通る。
      //
      // #4297 fold-in 4（wenshao critical、#3260810242 への対応）: スタブは `init.signal` を監視し中断で
      // reject しなければならない。リスナーが無いと、上書きが無視される退行で AbortController が 1ms で発火しても
      // スタブはそれに気付かず、Promise は 50ms 後の `resolveResponse` が勝つまで保留のままになる。
      // するとテストは緑のままで「0 でタイムアウト無効」の契約が守られない。上の 2 つの兄弟テストと同じリスナーの形にしている。
      let resolveResponse: ((v: Response) => void) | undefined;
      const slowFetch = vi.fn(
        (_input: RequestInfo | URL, init?: { signal?: AbortSignal | null }) =>
          new Promise<Response>((resolve, reject) => {
            resolveResponse = resolve;
            init?.signal?.addEventListener('abort', () => {
              reject(
                init.signal!.reason ??
                  new DOMException('aborted', 'AbortError'),
              );
            });
          }),
      );
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch: slowFetch as unknown as typeof globalThis.fetch,
        fetchTimeoutMs: 1,
      });
      const inflight = client.restartMcpServer('docs', { timeoutMs: 0 });
      setTimeout(() => {
        resolveResponse?.(
          jsonResponse(200, {
            serverName: 'docs',
            restarted: true,
            durationMs: 50,
          }),
        );
      }, 50);
      await expect(inflight).resolves.toMatchObject({
        serverName: 'docs',
        restarted: true,
      });
    });
  });

  // 【補足】拡張機能（extension）の操作系（詳細取得・アーカイブアップロード・操作状態・対話応答）のテスト。
  describe('extension operations', () => {
    // 【補足】フル状態のエンドポイントを変えずに、拡張機能のサマリーを読み込むか。
    it('loads extension summaries without changing the full status endpoint', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { extensions: [] }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.workspaceExtensionSummaries();
      await client.workspaceExtensions();
      expect(calls.map((call) => call.url)).toEqual([
        'http://daemon/workspace/extensions/summary',
        'http://daemon/workspace/extensions',
      ]);
      expect(calls.every((call) => call.method === 'GET')).toBe(true);
    });

    // 【補足】対象を絞った詳細取得で拡張機能名をエンコードするか。
    it('encodes the extension name in a targeted details request', async () => {
      const entry = { name: '@scope/demo', details: { skills: ['review'] } };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, entry));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.workspaceExtensionDetails('@scope/demo'),
      ).resolves.toEqual(entry);
      expect(calls[0]?.url).toBe(
        'http://daemon/workspace/extensions/%40scope%2Fdemo/details',
      );
      expect(calls[0]?.method).toBe('GET');
    });

    // 【補足】デーモン側ローカルの拡張機能パス（POSIX / Windows 形式）をそのまま送るか。
    it.each(['/tmp/demo-extension', 'C:\\demo-extension'])(
      'sends daemon-local extension path %s unchanged',
      async (source) => {
        const { fetch, calls } = recordingFetch(() =>
          jsonResponse(202, {
            accepted: true,
            operationId: 'op-local',
          }),
        );
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

        await expect(
          client.installExtension({ source, consent: true }, 'client-1'),
        ).resolves.toEqual({ accepted: true, operationId: 'op-local' });

        expect(calls[0]?.url).toBe(
          'http://daemon/workspace/extensions/install',
        );
        expect(calls[0]?.method).toBe('POST');
        expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
        expect(JSON.parse(calls[0]!.body!)).toEqual({
          source,
          consent: true,
        });
      },
    );

    // 【補足】拡張機能アーカイブをバイナリボディで POST するか。
    it('POSTs an extension archive as a binary body', async () => {
      let capturedUrl = '';
      let capturedInit: RequestInit | undefined;
      const fetch = vi.fn(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          capturedUrl = String(input);
          capturedInit = init;
          return jsonResponse(202, {
            accepted: true,
            operationId: 'op-upload',
          });
        },
      ) as unknown as typeof globalThis.fetch;
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const archive = new Blob(['archive-content']);

      await expect(
        client.installExtensionArchive(
          { archive, filename: 'demo archive.tar.gz', consent: true },
          'client-1',
        ),
      ).resolves.toEqual({ accepted: true, operationId: 'op-upload' });

      expect(capturedUrl).toBe(
        'http://daemon/workspace/extensions/install-archive?filename=demo+archive.tar.gz&consent=true',
      );
      expect(capturedInit?.method).toBe('POST');
      expect(new Headers(capturedInit?.headers).get('content-type')).toBe(
        'application/octet-stream',
      );
      expect(new Headers(capturedInit?.headers).get('x-qwen-client-id')).toBe(
        'client-1',
      );
      expect(capturedInit?.body).toBe(archive);
    });

    // 【補足】アーカイブのアップロードが汎用タイムアウトより長く待てるか。
    it('allows extension archive uploads to outlive the generic fetch timeout', async () => {
      const fetch = vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(init.signal?.reason);
            });
            setTimeout(
              () =>
                resolve(
                  jsonResponse(202, {
                    accepted: true,
                    operationId: 'op-upload',
                  }),
                ),
              20,
            );
          }),
      ) as unknown as typeof globalThis.fetch;
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        fetchTimeoutMs: 1,
      });

      await expect(
        client.installExtensionArchive({
          archive: new Blob(['archive']),
          filename: 'demo.zip',
          consent: true,
        }),
      ).resolves.toEqual({ accepted: true, operationId: 'op-upload' });
    });

    // 【補足】実行中の拡張機能操作一覧を GET するか。
    it('GETs active extension operations', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { v: 1, operations: [] }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(client.activeExtensionOperations()).resolves.toEqual({
        v: 1,
        operations: [],
      });
      expect(calls[0]?.url).toBe(
        'http://daemon/workspace/extensions/operations',
      );
      expect(calls[0]?.method).toBe('GET');
    });

    // 【補足】ID 指定で拡張機能操作の状態を GET するか。
    it('GETs an extension operation status by id', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          v: 1,
          operationId: 'op/1',
          operation: 'install',
          status: 'succeeded',
          createdAt: 1,
          updatedAt: 2,
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const result = await client.extensionOperationStatus('op/1');

      expect(calls[0]?.url).toBe(
        'http://daemon/workspace/extensions/operations/op%2F1',
      );
      expect(calls[0]?.method).toBe('GET');
      expect(result).toMatchObject({
        operationId: 'op/1',
        status: 'succeeded',
      });
    });

    // 【補足】エンコードした ID で、拡張機能の対話（インタラクション）応答を POST するか。
    it('POSTs an extension interaction response with encoded ids', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { accepted: true }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const result = await client.respondToExtensionInteraction(
        'op/1',
        'interaction/1',
        { cancelled: true },
        'client-1',
      );

      expect(calls[0]?.url).toBe(
        'http://daemon/workspace/extensions/operations/op%2F1/interactions/interaction%2F1',
      );
      expect(calls[0]?.method).toBe('POST');
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
      expect(calls[0]?.body).toBe(JSON.stringify({ cancelled: true }));
      expect(result).toEqual({ accepted: true });
    });

    // 【補足】操作の回復と対話応答を REST で送るか。
    it('routes extension operation recovery and interaction responses through REST', async () => {
      const { fetch, calls } = recordingFetch((req) =>
        req.method === 'GET'
          ? jsonResponse(200, { v: 1, operations: [] })
          : jsonResponse(200, { accepted: true }),
      );
      const transportFetch = vi.fn(async () =>
        jsonResponse(500, { error: 'transport should not be used' }),
      );
      const transport: DaemonTransport = {
        type: 'acp-http',
        supportsReplay: true,
        connected: true,
        fetch: transportFetch,
        async *subscribeEvents() {},
        dispose() {},
      };
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        transport,
      });

      await client.activeExtensionOperations();
      await client.respondToExtensionInteraction(
        'op-1',
        'interaction-1',
        { cancelled: true },
        'client-1',
      );

      expect(calls.map((call) => call.method)).toEqual(['GET', 'POST']);
      expect(transportFetch).not.toHaveBeenCalled();
    });
  });

  // 【補足】拡張機能管理 v2（非同期操作をポーリングで完了待ちする方式）のテスト。
  // ポーリングの中断・期限・タイマー上限を超える値の分割（chunk）・リスナーの後始末を確認する。
  describe('extension management v2', () => {
    // 【補足】ポーリングで完了したら、操作を取り消さずに結果を返すか。
    it('waits for an operation without cancelling it when polling completes', async () => {
      let polls = 0;
      const { fetch } = recordingFetch(() => {
        polls += 1;
        return jsonResponse(200, {
          v: 1,
          operationId: 'op-1',
          operation: 'install',
          status: polls === 1 ? 'running' : 'succeeded',
          createdAt: 1,
          updatedAt: 2,
        });
      });
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const result = await client.waitForExtensionOperation(
        { accepted: true, operationId: 'op-1' },
        { pollIntervalMs: 0, timeoutMs: 100 },
      );

      expect(result.status).toBe('succeeded');
      expect(polls).toBe(2);
    });

    // 【補足】`AbortSignal.any` が無い環境のフォールバック実装で、ポーリング完了後に abort リスナーを外すか（メモリリーク防止）。
    it('disposes fallback abort listeners after a settled poll', async () => {
      const anyDescriptor = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
      Object.defineProperty(AbortSignal, 'any', {
        configurable: true,
        value: undefined,
      });
      const controller = new AbortController();
      const removeEventListener = vi.spyOn(
        controller.signal,
        'removeEventListener',
      );
      const { fetch } = recordingFetch(() =>
        jsonResponse(200, {
          v: 1,
          operationId: 'op-1',
          operation: 'install',
          status: 'succeeded',
          createdAt: 1,
          updatedAt: 2,
        }),
      );
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        fetchTimeoutMs: 0,
      });

      try {
        await client.waitForExtensionOperation(
          { accepted: true, operationId: 'op-1' },
          { timeoutMs: 100, signal: controller.signal },
        );
        expect(removeEventListener).toHaveBeenCalledWith(
          'abort',
          expect.any(Function),
        );
        expect(removeEventListener).toHaveBeenCalledTimes(1);
        expect(controller.signal.aborted).toBe(false);
      } finally {
        if (anyDescriptor) {
          Object.defineProperty(AbortSignal, 'any', anyDescriptor);
        } else {
          delete (AbortSignal as { any?: unknown }).any;
        }
      }
    });

    // 【補足】ポーリングがタイムアウトしても、受理済みの操作自体は取り消さないか。
    it('times out polling without cancelling the accepted operation', async () => {
      let polls = 0;
      const { fetch } = recordingFetch(() => {
        polls += 1;
        return jsonResponse(200, {
          v: 1,
          operationId: 'op-1',
          operation: 'install',
          status: 'running',
          createdAt: 1,
          updatedAt: 2,
        });
      });
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.waitForExtensionOperation(
          { accepted: true, operationId: 'op-1' },
          { timeoutMs: 0 },
        ),
      ).rejects.toThrow('server operation was not cancelled');
      expect(polls).toBe(0);
    });

    // 【補足】操作の期限切れで実行中のポーリングリクエストを中断するか。
    it('aborts an in-flight poll when the operation deadline expires', async () => {
      let pollSignal: AbortSignal | null | undefined;
      const { fetch } = recordingFetch(
        (request) =>
          new Promise<Response>(() => {
            pollSignal = request.signal;
          }),
      );
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        fetchTimeoutMs: 0,
      });

      await expect(
        client.waitForExtensionOperation(
          { accepted: true, operationId: 'op-1' },
          { timeoutMs: 10 },
        ),
      ).rejects.toThrow('server operation was not cancelled');
      expect(pollSignal?.aborted).toBe(true);
    });

    // 【補足】呼び出し側の中断で実行中のポーリングリクエストを中断するか。
    it('aborts an in-flight poll when the caller aborts', async () => {
      let pollSignal: AbortSignal | null | undefined;
      const { fetch } = recordingFetch(
        (request) =>
          new Promise<Response>((_resolve, reject) => {
            pollSignal = request.signal;
            request.signal?.addEventListener(
              'abort',
              () => reject(request.signal?.reason),
              { once: true },
            );
          }),
      );
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        fetchTimeoutMs: 0,
      });
      const controller = new AbortController();
      const reason = new Error('navigation cancelled');

      const waiting = client.waitForExtensionOperation(
        { accepted: true, operationId: 'op-1' },
        { signal: controller.signal },
      );
      await vi.waitFor(() => expect(pollSignal).toBeDefined());
      controller.abort(reason);

      await expect(waiting).rejects.toBe(reason);
      expect(pollSignal?.aborted).toBe(true);
    });

    // 【補足】無制限の操作タイムアウトをサポートするか。
    it('supports an unbounded operation timeout', async () => {
      let pollSignal: AbortSignal | null | undefined;
      const { fetch } = recordingFetch(
        (request) =>
          new Promise<Response>((_resolve, reject) => {
            pollSignal = request.signal;
            request.signal?.addEventListener(
              'abort',
              () => reject(request.signal?.reason),
              { once: true },
            );
          }),
      );
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        fetchTimeoutMs: 0,
      });
      const controller = new AbortController();
      const reason = new Error('stop unbounded wait');
      const outcome = client
        .waitForExtensionOperation(
          { accepted: true, operationId: 'op-1' },
          { timeoutMs: Number.POSITIVE_INFINITY, signal: controller.signal },
        )
        .catch((error: unknown) => error);

      try {
        await vi.waitFor(() => expect(pollSignal).toBeDefined());
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(pollSignal?.aborted).toBe(false);
        controller.abort(reason);
        await expect(outcome).resolves.toBe(reason);
      } finally {
        controller.abort(reason);
      }
    });

    // 【補足】タイマー上限を超える操作タイムアウトを、複数のタイマーに分割して扱うか。
    it('chunks operation timeouts larger than the maximum timer delay', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(0);
      let pollSignal: AbortSignal | null | undefined;
      const { fetch } = recordingFetch(
        (request) =>
          new Promise<Response>((_resolve, reject) => {
            pollSignal = request.signal;
            request.signal?.addEventListener(
              'abort',
              () => reject(request.signal?.reason),
              { once: true },
            );
          }),
      );
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        fetchTimeoutMs: 0,
      });
      const maximumTimerDelayMs = 2_147_483_647;
      const outcome = client
        .waitForExtensionOperation(
          { accepted: true, operationId: 'op-1' },
          { timeoutMs: maximumTimerDelayMs + 100 },
        )
        .catch((error: unknown) => error);

      try {
        await vi.advanceTimersByTimeAsync(maximumTimerDelayMs);
        expect(pollSignal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(99);
        expect(pollSignal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await expect(outcome).resolves.toMatchObject({
          message: expect.stringContaining(
            'server operation was not cancelled',
          ),
        });
        expect(pollSignal?.aborted).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】タイマー上限を超えるポーリング間隔を上限で頭打ちにするか。
    it('caps polling intervals larger than the maximum timer delay', async () => {
      vi.useFakeTimers();
      let polls = 0;
      const { fetch } = recordingFetch(() => {
        polls += 1;
        return jsonResponse(200, {
          v: 1,
          operationId: 'op-1',
          operation: 'install',
          status: polls === 1 ? 'running' : 'succeeded',
          createdAt: 1,
          updatedAt: 2,
        });
      });
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const maximumTimerDelayMs = 2_147_483_647;
      const waiting = client.waitForExtensionOperation(
        { accepted: true, operationId: 'op-1' },
        {
          pollIntervalMs: maximumTimerDelayMs + 100,
          timeoutMs: Number.POSITIVE_INFINITY,
        },
      );

      try {
        await vi.advanceTimersByTimeAsync(maximumTimerDelayMs);
        await expect(waiting).resolves.toMatchObject({ status: 'succeeded' });
        expect(polls).toBe(2);
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】グローバルな拡張機能メソッドを `/extensions/*` に送るか。
    it('routes global extension methods through /extensions/*', async () => {
      const { fetch, calls } = recordingFetch((req) => {
        if (req.url === 'http://daemon/extensions') {
          return jsonResponse(200, { v: 1, generation: 1, extensions: [] });
        }
        if (req.url.includes('/operations/')) {
          return jsonResponse(200, {
            v: 1,
            operationId: 'op-1',
            operation: 'install',
            status: 'succeeded',
            createdAt: 1,
            updatedAt: 2,
          });
        }
        return jsonResponse(202, { accepted: true, operationId: 'op-2' });
      });
      const transportFetch = vi.fn(async () =>
        jsonResponse(500, { error: 'transport should not be used' }),
      );
      const transport: DaemonTransport = {
        type: 'acp-http',
        supportsReplay: true,
        connected: true,
        fetch: transportFetch,
        async *subscribeEvents() {},
        dispose() {},
      };
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        transport,
      });

      await client.extensionCatalog();
      await client.installUserExtension(
        {
          source: 'owner/repo',
          consent: true,
          activation: { scope: 'user' },
        },
        'client-1',
      );
      await client.checkUserExtensionUpdates('client-1');
      await client.updateUserExtension('a'.repeat(64), 'client-1');
      await client.uninstallUserExtension('a'.repeat(64), 'client-1');
      await client.setExtensionDefaultActivation(
        'a'.repeat(64),
        'disabled',
        'client-1',
      );
      await client.setExtensionDefaultActivations(
        ['demo-a', 'demo-b'],
        'enabled',
        'client-1',
      );
      await client.extensionOperation('op-1');

      expect(calls.map((c) => [c.method, c.url])).toEqual([
        ['GET', 'http://daemon/extensions'],
        ['POST', 'http://daemon/extensions/install'],
        ['POST', 'http://daemon/extensions/check-updates'],
        ['POST', `http://daemon/extensions/${'a'.repeat(64)}/update`],
        ['DELETE', `http://daemon/extensions/${'a'.repeat(64)}`],
        ['PUT', `http://daemon/extensions/${'a'.repeat(64)}/activation`],
        ['PUT', 'http://daemon/extensions/activation'],
        ['GET', 'http://daemon/extensions/operations/op-1'],
      ]);
      expect(calls[6]?.body).toBe(
        JSON.stringify({
          extensionNames: ['demo-a', 'demo-b'],
          state: 'enabled',
        }),
      );
      expect(transportFetch).not.toHaveBeenCalled();
    });

    // 【補足】V2 で存在しない拡張機能のアンインストールを冪等な成功として扱うか。
    it('treats a missing V2 extension uninstall as idempotent success', async () => {
      const { fetch } = recordingFetch(
        () => new Response(null, { status: 204 }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.uninstallUserExtension('a'.repeat(64)),
      ).resolves.toBeUndefined();
    });

    // 【補足】ワークスペースの拡張機能状態と有効化を REST で送るか。
    it('routes workspace extension state and activation over REST', async () => {
      const status = {
        v: 1,
        workspaceId: 'ws-a',
        workspaceCwd: '/work/a',
        trusted: true,
        desiredGeneration: 1,
        appliedGeneration: 1,
        extensions: [],
      };
      const resourceState = {
        v: 1,
        workspaceId: 'ws-a',
        workspaceCwd: '/work/a',
        extensionId: 'a'.repeat(64),
        name: 'demo-a',
        skills: [],
      };
      const { fetch, calls } = recordingFetch((req) => {
        if (req.url.endsWith('/extensions')) return jsonResponse(200, status);
        if (req.method === 'GET' && req.url.endsWith('/state')) {
          return jsonResponse(200, resourceState);
        }
        return jsonResponse(202, { accepted: true, operationId: 'op-2' });
      });
      const transportFetch = vi.fn(async () =>
        jsonResponse(500, { error: 'transport should not be used' }),
      );
      const transport: DaemonTransport = {
        type: 'acp-http',
        supportsReplay: true,
        connected: true,
        fetch: transportFetch,
        async *subscribeEvents() {},
        dispose() {},
      };
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        transport,
      });
      const ws = client.workspaceByCwd('/work/a');

      await expect(ws.workspaceExtensions()).resolves.toEqual(status);
      await ws.setExtensionActivation('a'.repeat(64), 'enabled', 'client-1');
      await ws.setExtensionActivations(
        ['demo-a', 'demo-b'],
        'inherit',
        'client-1',
      );
      await ws.clearExtensionActivation('a'.repeat(64), 'client-1');
      await ws.refreshExtensionRuntime('client-1');
      await expect(ws.extensionState('a'.repeat(64))).resolves.toEqual(
        resourceState,
      );
      const update = {
        skills: [
          { name: 'review', state: 'disabled' as const },
          { name: 'plan', state: 'enabled' as const },
        ],
      };
      await expect(
        ws.setExtensionState('a'.repeat(64), update, 'client-1'),
      ).resolves.toEqual({
        accepted: true,
        operationId: 'op-2',
      });

      expect(calls.map((c) => [c.method, c.url])).toEqual([
        ['GET', 'http://daemon/workspaces/%2Fwork%2Fa/extensions'],
        [
          'PUT',
          `http://daemon/workspaces/%2Fwork%2Fa/extensions/${'a'.repeat(64)}/activation`,
        ],
        ['PUT', 'http://daemon/workspaces/%2Fwork%2Fa/extensions/activation'],
        [
          'DELETE',
          `http://daemon/workspaces/%2Fwork%2Fa/extensions/${'a'.repeat(64)}/activation`,
        ],
        ['POST', 'http://daemon/workspaces/%2Fwork%2Fa/extensions/refresh'],
        [
          'GET',
          `http://daemon/workspaces/%2Fwork%2Fa/extensions/${'a'.repeat(64)}/state`,
        ],
        [
          'PUT',
          `http://daemon/workspaces/%2Fwork%2Fa/extensions/${'a'.repeat(64)}/state`,
        ],
      ]);
      expect(calls[2]?.body).toBe(
        JSON.stringify({
          extensionNames: ['demo-a', 'demo-b'],
          state: 'inherit',
        }),
      );
      expect(transportFetch).not.toHaveBeenCalled();
      expect(calls[6]?.body).toBe(JSON.stringify(update));
    });
  });

  // 【補足】エラー応答の変換（DaemonHttpError 化）のテスト。
  describe('error coercion', () => {
    // 【補足】応答が JSON でない場合はテキスト本文をエラー内容に使うか。
    it('falls back to text body when the response is not JSON', async () => {
      const { fetch } = recordingFetch(
        () =>
          new Response('plaintext error from upstream', {
            status: 502,
            headers: { 'content-type': 'text/plain' },
          }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const err = await client.health().then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(DaemonHttpError);
      expect((err as DaemonHttpError).status).toBe(502);
      expect((err as DaemonHttpError).body).toBe(
        'plaintext error from upstream',
      );
    });

    // 【補足】respondToPermission が 5xx で例外を投げるか。
    it('respondToPermission throws on 5xx', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(503, { error: 'agent crashed' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.respondToPermission('req-1', {
          outcome: { outcome: 'cancelled' },
        }),
      ).rejects.toMatchObject({ status: 503 });
    });
  });

  // 【補足】SSE 購読の異常系テスト。ボディなし・content-type 不正・接続タイムアウトを確認する。
  describe('subscribeEvents edge cases', () => {
    // 【補足】応答ボディが null なら例外を投げるか。
    it('throws when the response body is null', async () => {
      const { fetch } = recordingFetch(
        () =>
          new Response(null, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const iter = client.subscribeEvents('s-1');
      await expect(iter.next()).rejects.toThrow(/No SSE body/);
    });

    // 【補足】content-type が text/event-stream でなければ DaemonHttpError を投げるか。
    it('throws DaemonHttpError when content-type is not text/event-stream', async () => {
      // E.g. a misconfigured proxy returns 200 + JSON instead of SSE.
      // Without the content-type guard the parser would silently produce
      // zero events.
      //
      // 日本語
      // 例: 設定を誤ったプロキシが SSE ではなく 200 + JSON を返す場合。
      // content-type のガードが無いと、パーサーは黙ってイベント 0 件を返してしまう。
      const { fetch } = recordingFetch(
        () =>
          new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const iter = client.subscribeEvents('s-1');
      await expect(iter.next()).rejects.toMatchObject({
        status: 200,
      });
    });

    // 【補足】fetchTimeoutMs は接続フェーズだけに適用され、応答しない fetch を中断するか。
    it('applies fetchTimeoutMs to the connect phase only — never-resolving fetch aborts (A-UsS)', async () => {
      // The CONNECT phase (request → headers received) must respect
      // `fetchTimeoutMs`; the SSE body itself must NOT be timed out.
      // Verify the timer fires when headers never arrive.
      //
      // 日本語
      // 接続フェーズ（リクエスト送信 → ヘッダー受信）は `fetchTimeoutMs` を守らなければならないが、
      // SSE のボディ自体（長時間続くイベントストリーム）はタイムアウトさせてはならない。
      // ヘッダーが届かないときにタイマーが発火することを確認する。
      const fetch = vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener('abort', () =>
              rej(new DOMException('aborted', 'AbortError')),
            );
          }),
      ) as unknown as typeof globalThis.fetch;
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        fetchTimeoutMs: 50,
      });
      const before = Date.now();
      const iter = client.subscribeEvents('s-1');
      await expect(iter.next()).rejects.toThrow();
      const elapsed = Date.now() - before;
      // Generous bound — just confirms the timer fired.
      // 余裕を持った上限: タイマーが発火したことを確認するだけ。
      expect(elapsed).toBeLessThan(2000);
    });

    // 【補足】ヘッダーがすぐ届いたら接続タイムアウトのタイマーを解除するか。
    it('clears the connect-timeout when headers arrive promptly (A-UsS)', async () => {
      // A fast-resolving fetch must NOT leave the timer pending,
      // otherwise vitest would see a dangling handle that keeps the
      // event loop alive past the test (flake on slow CI).
      //
      // 日本語
      // すぐ resolve する fetch でタイマーを保留のまま残してはならない。残すと vitest から見て
      // テスト終了後もイベントループを生かし続けるハンドルがぶら下がり、遅い CI で不安定（flaky）になる。
      const { fetch } = recordingFetch(() => sseResponse(''));
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        fetchTimeoutMs: 60_000, // long; if we don't clear it, the test would hang （長い値。解除しないとテストがハングする）
      });
      const iter = client.subscribeEvents('s-1');
      const first = await iter.next();
      expect(first.done).toBe(true);
      // We reach this line in < a second; the 60s timer was cleared.
      // この行には 1 秒未満で到達する。つまり 60 秒のタイマーは解除されている。
    });
  });

  // 【補足】セッション単位エンドポイントの URL エンコードのテスト（ID 中の `/` でルートが壊れないか）。
  describe('URL encoding of session-scoped endpoints', () => {
    // 【補足】cancel がスラッシュを含む sessionId をエンコードするか。
    it('cancel encodes a slash-bearing sessionId', async () => {
      const { fetch, calls } = recordingFetch(
        () => new Response(null, { status: 204 }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.cancel('weird/id');
      expect(calls[0]?.url).toBe('http://daemon/session/weird%2Fid/cancel');
    });

    // 【補足】respondToPermission がスラッシュを含む requestId をエンコードするか。
    it('respondToPermission encodes a slash-bearing requestId', async () => {
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, {}));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.respondToPermission('weird/req', {
        outcome: { outcome: 'cancelled' },
      });
      expect(calls[0]?.url).toBe('http://daemon/permission/weird%2Freq');
    });
  });

  // 【補足】baseUrl の正規化のテスト。
  describe('baseUrl normalization', () => {
    // 【補足】末尾スラッシュを取り除き、`//` の重複した URL を作らないか。
    it('strips trailing slashes', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { status: 'ok' }),
      );
      const client = new DaemonClient({
        baseUrl: 'http://daemon/////',
        fetch,
      });
      await client.health();
      expect(calls[0]?.url).toBe('http://daemon/health');
    });
  });

  // 【補足】タイムアウト付き fetch の内部ヘルパー群（fetchWithTimeout / composeAbortSignals / abortTimeout）のテスト。
  // ここは偽タイマーではなく実時間で、短いタイムアウトが本当に発火するかを見る。
  describe('fetchWithTimeout', () => {
    // 【補足】設定したタイムアウトが発火したら、下層の fetch を中断するか。
    it('aborts the underlying fetch when the configured timeout fires', async () => {
      // Fetch that *never* resolves on its own — only abort can end it.
      // This is what the polyfill paths (`abortTimeout` /
      // `composeAbortSignals`) need to actually exercise; the rest of
      // the suite uses synchronous-resolving fakes that never trigger
      // the timeout machinery.
      //
      // 日本語
      // 自力では決して resolve しない fetch。終わらせられるのは中断（abort）だけ。
      // ポリフィル（互換実装）の経路（`abortTimeout` / `composeAbortSignals`）を実際に動かすにはこれが必要。
      // スイートの他のテストは同期的に resolve する偽物を使っており、タイムアウトの仕組みが一度も動かない。
      const fetch = vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener('abort', () =>
              rej(new DOMException('aborted', 'AbortError')),
            );
          }),
      ) as unknown as typeof globalThis.fetch;
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        fetchTimeoutMs: 50,
      });
      const before = Date.now();
      await expect(client.health()).rejects.toThrow();
      const elapsed = Date.now() - before;
      // Generous upper bound — we just want to know the timer fired
      // (not that the test runner waited the full default 5s).
      //
      // 日本語
      // 余裕を持った上限: タイマーが発火したことだけ分かればよい
      // （テストランナーが既定の 5 秒をまるまる待ったのではないことを確認する）。
      expect(elapsed).toBeLessThan(2000);
    });

    // 【補足】ヘッダー受信後にボディが止まった場合も中断するか。
    it('aborts when the response BODY stalls after headers (BRN1o)', async () => {
      // Pre-fix bug: `fetchWithTimeout` cleared the timer the moment
      // `fetch` resolved (i.e. headers received). If the body then
      // stalled (proxy half-buffered, daemon hung mid-write), the
      // subsequent `await res.json()` had no deadline and could hang
      // indefinitely. Now the body-read happens INSIDE the timer
      // scope (via the `consume` callback), so this test exercises
      // the timer firing during body consumption.
      //
      // 日本語
      // 修正前のバグ: `fetchWithTimeout` は `fetch` が resolve した瞬間（＝ヘッダー受信時）にタイマーを
      // 解除していた。その後ボディが止まると（プロキシが中途半端にバッファ、デーモンが書き込み途中でハング）、
      // 続く `await res.json()` には期限が無く、無期限にハングしうる。現在はボディの読み取りをタイマーの
      // スコープ内（`consume` コールバック経由）で行うので、このテストはボディ消費中のタイマー発火を検証する。
      const fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        // Build a Response whose body never delivers data and never
        // closes on its own — the only way `res.json()` ever
        // returns is if the timer aborts via the composed signal.
        // Wire the abort to `controller.error(...)` (NOT
        // `body.cancel()` — that throws on a locked stream once
        // `res.json()` has started reading) so the in-flight read
        // rejects naturally.
        //
        // 日本語
        // データを一切流さず、自分からは閉じないボディを持つ Response を作る。`res.json()` が返る唯一の方法は、
        // 合成したシグナル経由でタイマーが中断すること。中断は `controller.error(...)` に繋ぐ
        // （`body.cancel()` ではない。`res.json()` が読み取りを始めた後はストリームがロックされていて例外になる）。
        // こうすれば実行中の読み取りが自然に reject される。
        const body = new ReadableStream({
          start(controller) {
            init?.signal?.addEventListener('abort', () => {
              try {
                controller.error(
                  new DOMException('The operation timed out', 'TimeoutError'),
                );
              } catch {
                /* stream already errored / closed */
                // （ストリームは既にエラー済み / クローズ済み）
              }
            });
          },
        });
        return Promise.resolve(
          new Response(body, {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
      }) as unknown as typeof globalThis.fetch;
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        fetchTimeoutMs: 80,
      });
      const before = Date.now();
      await expect(client.health()).rejects.toThrow();
      const elapsed = Date.now() - before;
      // Pre-fix: this would hang for the test's outer timeout (5s+).
      // Post-fix: the timer fires ~80ms in, body read rejects.
      //
      // 日本語
      // 修正前: テストの外側タイムアウト（5 秒以上）までハングしていた。
      // 修正後: 約 80ms でタイマーが発火し、ボディの読み取りが reject される。
      expect(elapsed).toBeLessThan(2000);
    });

    // 【補足】`composeAbortSignals`（複数シグナルの合成）が、ネイティブ `AbortSignal.any` の有無に関わらず最初の中断を伝えるか。
    it('composeAbortSignals forwards the first abort, with or without native AbortSignal.any', async () => {
      // Direct-unit test on the helper — `subscribeEvents` bypasses
      // `fetchWithTimeout` entirely (it calls `_fetch` directly with
      // the caller's signal), so testing through subscribeEvents
      // never exercises the polyfill. Calling `composeAbortSignals`
      // here covers it on all Node versions: native (`>=20.3`) and
      // polyfill (`18.0`–`20.2`) take the same input shape.
      //
      // 日本語
      // ヘルパーを直接テストする。`subscribeEvents` は `fetchWithTimeout` を完全に迂回する（呼び出し側の
      // シグナルで `_fetch` を直接呼ぶ）ので、subscribeEvents 経由のテストではポリフィルが一度も動かない。
      // ここで `composeAbortSignals` を呼べば全 Node バージョンをカバーできる: ネイティブ（`>=20.3`）も
      // ポリフィル（`18.0`–`20.2`）も同じ入力形式を受け取る。
      const a = new AbortController();
      const b = new AbortController();
      const composed = composeAbortSignals([a.signal, b.signal]);
      expect(composed.aborted).toBe(false);
      a.abort(new DOMException('first', 'AbortError'));
      // The composed signal should follow whichever input fires first.
      // Allow a microtask for native AbortSignal.any propagation.
      //
      // 日本語
      // 合成シグナルは、入力のうち最初に発火したものに追従するはず。
      // ネイティブの AbortSignal.any の伝搬のためにマイクロタスク 1 回分待つ。
      await Promise.resolve();
      expect(composed.aborted).toBe(true);
    });

    // 【補足】入力のどれかが既に中断済みなら、合成シグナルも即座に中断状態か。
    it('composeAbortSignals fires immediately if any input is already aborted', () => {
      const a = new AbortController();
      a.abort();
      const b = new AbortController();
      const composed = composeAbortSignals([a.signal, b.signal]);
      expect(composed.aborted).toBe(true);
    });

    // 【補足】`abortTimeout` が指定時間後に発火するか。
    it('abortTimeout fires after the configured delay', async () => {
      const t0 = Date.now();
      const sig = abortTimeout(40);
      await new Promise<void>((resolve) =>
        sig.addEventListener('abort', () => resolve(), { once: true }),
      );
      const elapsed = Date.now() - t0;
      // Generous tolerance — just checking the timer fires.
      // 余裕を持った許容幅: タイマーが発火することだけを確認する。
      expect(elapsed).toBeGreaterThanOrEqual(30);
      expect(elapsed).toBeLessThan(2000);
    });
  });

  // 【補足】capabilities から `workspaceCwd` を取り出し、無ければ分かりやすい例外を投げるヘルパーのテスト。
  describe('requireWorkspaceCwd', () => {
    // Helper: build a `DaemonCapabilities`-shaped envelope without
    // having to spell out the unrelated fields on every call.
    //
    // 日本語
    // ヘルパー: 無関係なフィールドを毎回書かずに `DaemonCapabilities` 形の封筒を作る。
    // `Partial<T>` は T の全プロパティを省略可能にした型（Java にはない構造的型の機能）。
    const caps = (overrides: Partial<DaemonCapabilities>): DaemonCapabilities =>
      ({
        v: 1,
        mode: 'http-bridge',
        features: [],
        modelServices: [],
        ...overrides,
      }) as DaemonCapabilities;

    // 【補足】workspaceCwd があればそれを返すか。
    it('returns the workspaceCwd when populated', () => {
      expect(requireWorkspaceCwd(caps({ workspaceCwd: '/work/bound' }))).toBe(
        '/work/bound',
      );
    });

    // 【補足】フィールドが undefined（§02 以前の古いデーモン）なら DaemonCapabilityMissingError を投げるか。
    it('throws DaemonCapabilityMissingError when the field is undefined (pre-§02 daemon)', () => {
      // Pre-§02 daemons emit v=1 envelopes without `workspaceCwd`.
      // The helper exists so SDK consumers get an actionable error
      // instead of a downstream `Cannot read properties of undefined`.
      //
      // 日本語
      // §02 以前のデーモンは `workspaceCwd` の無い v=1 封筒を出す。このヘルパーは、SDK 利用者が
      // 下流で `Cannot read properties of undefined` を受け取る代わりに、対処可能なエラーを得られるようにするためにある。
      expect(() => requireWorkspaceCwd(caps({}))).toThrow(
        DaemonCapabilityMissingError,
      );
      const err = (() => {
        try {
          requireWorkspaceCwd(caps({}));
          return null;
        } catch (e) {
          return e;
        }
      })();
      expect(err).toBeInstanceOf(DaemonCapabilityMissingError);
      expect((err as DaemonCapabilityMissingError).capability).toBe(
        'workspaceCwd',
      );
      expect((err as DaemonCapabilityMissingError).message).toMatch(
        /predates the feature|workspaceCwd/,
      );
    });

    // 【補足】空文字も「無い」として扱うか（防御的）。
    it('treats empty-string as missing (defensive)', () => {
      // A daemon that erroneously sends `workspaceCwd: ""` would
      // otherwise satisfy `typeof === 'string'` while still being
      // useless to consumers. Treat it like a missing field so the
      // call site lands in the same error branch.
      //
      // 日本語
      // 誤って `workspaceCwd: ""` を送るデーモンは、`typeof === 'string'` は満たすのに利用者には役に立たない。
      // 欠落と同じ扱いにして、呼び出し箇所が同じエラー分岐に入るようにする。
      expect(() => requireWorkspaceCwd(caps({ workspaceCwd: '' }))).toThrow(
        DaemonCapabilityMissingError,
      );
    });
  });

  // 【補足】ワークスペース権限ヘルパー（読み取り → 重複確認 → 書き込み、という合成操作）のテスト。
  // 追加・削除は内部で GET してから POST するので、途中失敗時に POST しないことも確認する。
  describe('workspace permissions helpers', () => {
    const permissionsStatus = {
      v: 1 as const,
      user: {
        rules: {
          allow: ['ShellTool(git status)'],
          ask: [],
          deny: [],
        },
      },
      workspace: {
        rules: {
          allow: ['ShellTool(npm test)'],
          ask: [],
          deny: ['ReadFileTool(**/.env)'],
        },
      },
      merged: {
        allow: ['ShellTool(git status)', 'ShellTool(npm test)'],
        ask: [],
        deny: ['ReadFileTool(**/.env)'],
      },
      isTrusted: true,
    };

    // 【補足】`GET /workspace/permissions` を呼ぶか。
    it('workspacePermissions calls GET /workspace/permissions', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, permissionsStatus),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.workspacePermissions({ clientId: 'client-1' }),
      ).resolves.toEqual(permissionsStatus);

      expect(calls[0]).toMatchObject({
        method: 'GET',
        url: 'http://daemon/workspace/permissions',
      });
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    });

    // 【補足】scope・ruleType・rules を POST するか。
    it('setWorkspacePermissionRules posts scope ruleType and rules', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, permissionsStatus),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.setWorkspacePermissionRules(
          'workspace',
          'deny',
          ['ReadFileTool(**/.env)'],
          { clientId: 'client-2' },
        ),
      ).resolves.toEqual(permissionsStatus);

      expect(calls[0]).toMatchObject({
        method: 'POST',
        url: 'http://daemon/workspace/permissions',
      });
      expect(calls[0]?.headers['content-type']).toContain('application/json');
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-2');
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        scope: 'workspace',
        ruleType: 'deny',
        rules: ['ReadFileTool(**/.env)'],
      });
    });

    // 【補足】既にあるルールの追加は重複として POST しないか。
    it('addWorkspacePermissionRule deduplicates against scope-local rules', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, permissionsStatus),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.addWorkspacePermissionRule(
          'workspace',
          'allow',
          ' ShellTool(npm test) ',
        ),
      ).resolves.toEqual(permissionsStatus);

      expect(calls).toHaveLength(1);
      expect(calls[0]?.method).toBe('GET');
    });

    // 【補足】無いルールの削除は何もしないか。
    it('removeWorkspacePermissionRule preserves missing rule as no-op', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, permissionsStatus),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.removeWorkspacePermissionRule(
          'workspace',
          'ask',
          'ShellTool(yarn test)',
        ),
      ).resolves.toEqual(permissionsStatus);

      expect(calls).toHaveLength(1);
      expect(calls[0]?.method).toBe('GET');
    });

    // 【補足】削除で GET が失敗したら POST せずエラーを伝えるか。
    it('removeWorkspacePermissionRule propagates GET failures without POSTing', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(500, { error: 'failed to load permissions' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.removeWorkspacePermissionRule(
          'workspace',
          'deny',
          'ReadFileTool(**/.env)',
        ),
      ).rejects.toBeInstanceOf(DaemonHttpError);

      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        method: 'GET',
        url: 'http://daemon/workspace/permissions',
      });
    });

    // 【補足】ルールが無ければ追加の POST を送るか。
    it('addWorkspacePermissionRule POSTs when rule is absent', async () => {
      const updatedStatus = {
        ...permissionsStatus,
        workspace: {
          ...permissionsStatus.workspace,
          rules: {
            ...permissionsStatus.workspace.rules,
            allow: ['ShellTool(npm test)', 'ShellTool(npm run build)'],
          },
        },
      };
      const { fetch, calls } = recordingFetch((req) => {
        if (req.method === 'GET') return jsonResponse(200, permissionsStatus);
        return jsonResponse(200, updatedStatus);
      });
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.addWorkspacePermissionRule(
          'workspace',
          'allow',
          'ShellTool(npm run build)',
        ),
      ).resolves.toEqual(updatedStatus);

      expect(calls).toHaveLength(2);
      expect(calls[1]).toMatchObject({
        method: 'POST',
        url: 'http://daemon/workspace/permissions',
      });
      expect(JSON.parse(calls[1]!.body!)).toEqual({
        scope: 'workspace',
        ruleType: 'allow',
        rules: ['ShellTool(npm test)', 'ShellTool(npm run build)'],
      });
    });

    // 【補足】追加で GET が失敗したら POST せずエラーを伝えるか。
    it('addWorkspacePermissionRule propagates GET failures without POSTing', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(500, { error: 'failed to load permissions' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.addWorkspacePermissionRule(
          'workspace',
          'allow',
          'ShellTool(npm run build)',
        ),
      ).rejects.toBeInstanceOf(DaemonHttpError);

      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        method: 'GET',
        url: 'http://daemon/workspace/permissions',
      });
    });

    // 【補足】GET 後の POST 失敗をエラーとして伝えるか。
    it('addWorkspacePermissionRule propagates POST failures after GET', async () => {
      const { fetch, calls } = recordingFetch((req) => {
        if (req.method === 'GET') return jsonResponse(200, permissionsStatus);
        return jsonResponse(500, { error: 'failed to update permissions' });
      });
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.addWorkspacePermissionRule(
          'workspace',
          'allow',
          'ShellTool(npm run build)',
        ),
      ).rejects.toBeInstanceOf(DaemonHttpError);

      expect(calls).toHaveLength(2);
      expect(calls[1]).toMatchObject({
        method: 'POST',
        url: 'http://daemon/workspace/permissions',
      });
    });

    // 【補足】ルールがあれば削除の POST を送るか。
    it('removeWorkspacePermissionRule POSTs when rule exists', async () => {
      const updatedStatus = {
        ...permissionsStatus,
        workspace: {
          ...permissionsStatus.workspace,
          rules: {
            ...permissionsStatus.workspace.rules,
            deny: [],
          },
        },
      };
      const { fetch, calls } = recordingFetch((req) => {
        if (req.method === 'GET') return jsonResponse(200, permissionsStatus);
        return jsonResponse(200, updatedStatus);
      });
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.removeWorkspacePermissionRule(
          'workspace',
          'deny',
          'ReadFileTool(**/.env)',
        ),
      ).resolves.toEqual(updatedStatus);

      expect(calls).toHaveLength(2);
      expect(calls[1]).toMatchObject({
        method: 'POST',
        url: 'http://daemon/workspace/permissions',
      });
      expect(JSON.parse(calls[1]!.body!)).toEqual({
        scope: 'workspace',
        ruleType: 'deny',
        rules: [],
      });
    });

    // 【補足】削除の POST 失敗をエラーとして伝えるか。
    it('removeWorkspacePermissionRule propagates POST failures after GET', async () => {
      const { fetch, calls } = recordingFetch((req) => {
        if (req.method === 'GET') return jsonResponse(200, permissionsStatus);
        return jsonResponse(500, { error: 'failed to update permissions' });
      });
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.removeWorkspacePermissionRule(
          'workspace',
          'deny',
          'ReadFileTool(**/.env)',
        ),
      ).rejects.toBeInstanceOf(DaemonHttpError);

      expect(calls).toHaveLength(2);
      expect(calls[1]).toMatchObject({
        method: 'POST',
        url: 'http://daemon/workspace/permissions',
      });
    });
  });

  // 【補足】ワークスペースのメモリ（QWEN.md 等の長期記憶）とエージェント定義（サブエージェント）関連ヘルパーのテスト。
  // remember / forget / dream（記憶の整理）は非同期タスクとして受理され、taskId で進捗を取得する。
  // scope（user / project）指定は機能タグで確認してから送る点が重要（古いデーモンは scope を無視して両方を消しうる）。
  describe('workspace memory + agents helpers (issue #4175 PR 16)', () => {
    // 【補足】`/workspace/memory` に GET し、スナップショットを解析するか。
    it('GETs /workspace/memory and parses the snapshot', async () => {
      const snapshot = {
        v: 1,
        workspaceCwd: '/work/a',
        initialized: true,
        files: [
          {
            kind: 'memory_file' as const,
            path: '/work/a/QWEN.md',
            scope: 'workspace' as const,
            bytes: 42,
          },
        ],
        totalBytes: 42,
        fileCount: 1,
        ruleCount: 0,
      };
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, snapshot),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(client.workspaceMemory()).resolves.toEqual(snapshot);
      expect(calls[0]).toMatchObject({
        method: 'GET',
        url: 'http://daemon/workspace/memory',
      });
    });

    // 【補足】ワークスペース修飾のメモリ読み取りで content=true を転送するか。
    it('forwards content=true on workspace-qualified memory reads', async () => {
      const snapshot = {
        v: 1,
        workspaceCwd: '/work/b',
        initialized: true,
        files: [
          {
            kind: 'memory_file' as const,
            path: '/work/b/QWEN.md',
            scope: 'workspace' as const,
            bytes: 12,
            content: '# Secondary\n',
          },
        ],
        totalBytes: 12,
        fileCount: 1,
        ruleCount: 0,
      };
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, snapshot),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.workspaceByCwd('/work/b').workspaceMemory({
          includeContent: true,
        }),
      ).resolves.toEqual(snapshot);
      expect(calls[0]).toMatchObject({
        method: 'GET',
        url: 'http://daemon/workspaces/%2Fwork%2Fb/memory?content=true',
      });
      await client.workspaceByCwd('/work/b').workspaceMemory();
      expect(calls[1]).toMatchObject({
        method: 'GET',
        url: 'http://daemon/workspaces/%2Fwork%2Fb/memory',
      });
    });

    // 【補足】メモリ書き込みを POST し、X-Qwen-Client-Id を転送するか。
    it('POSTs /workspace/memory and forwards X-Qwen-Client-Id', async () => {
      const reply = {
        ok: true,
        filePath: '/work/QWEN.md',
        bytesWritten: 17,
        mode: 'append',
        changed: true,
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, reply));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const result = await client.writeWorkspaceMemory(
        { scope: 'workspace', mode: 'append', content: '- entry' },
        'client-7',
      );
      expect(result).toEqual(reply);
      expect(calls[0]?.method).toBe('POST');
      expect(calls[0]?.url).toBe('http://daemon/workspace/memory');
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-7');
      const body = JSON.parse(calls[0]!.body!);
      expect(body).toEqual({
        scope: 'workspace',
        mode: 'append',
        content: '- entry',
      });
    });

    // 【補足】メモリ書き込みの非 2xx を DaemonHttpError にするか。
    it('throws DaemonHttpError on non-2xx workspace memory writes', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(401, { error: 'token required', code: 'token_required' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.writeWorkspaceMemory({
          scope: 'workspace',
          mode: 'append',
          content: 'x',
        }),
      ).rejects.toBeInstanceOf(DaemonHttpError);
    });

    // 【補足】remember を POST し、コンテキストモードとクライアント ID を転送するか。
    it('POSTs /workspace/memory/remember and forwards context mode/client id', async () => {
      const reply = {
        taskId: 'remember-1',
        status: 'queued' as const,
        contextMode: 'clean' as const,
        createdAt: '2026-06-26T00:00:00.000Z',
        updatedAt: '2026-06-26T00:00:00.000Z',
      };
      const { fetch, calls } = recordingFetch((request) =>
        request.url.endsWith('/capabilities')
          ? jsonResponse(200, {
              v: 1,
              mode: 'http-bridge',
              features: ['workspace_memory_remember_project_scope'],
            })
          : jsonResponse(202, reply),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.rememberWorkspaceMemory('remember this', {
          contextMode: 'clean',
          scope: 'project',
          clientId: 'client-7',
        }),
      ).resolves.toEqual(reply);

      expect(calls.map((call) => call.url)).toEqual([
        'http://daemon/capabilities',
        'http://daemon/workspace/memory/remember',
      ]);
      expect(calls[1]?.method).toBe('POST');
      expect(calls[1]?.headers['x-qwen-client-id']).toBe('client-7');
      expect(JSON.parse(calls[1]!.body!)).toEqual({
        content: 'remember this',
        contextMode: 'clean',
        scope: 'project',
      });
    });

    // 【補足】scope 機能のないデーモンには、スコープ付き remember を拒否するか。
    it('refuses a scoped remember when the daemon lacks the scope capability', async () => {
      // Pre-PR daemons silently ignore `scope` and auto-route the write; the
      // SDK must fail loudly instead of degrading.
      //
      // 日本語
      // PR 以前のデーモンは `scope` を黙って無視し、書き込みを自動振り分けする。
      // SDK は性能を落として続行するのではなく、はっきり失敗しなければならない。
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          v: 1,
          mode: 'http-bridge',
          features: ['workspace_memory_remember'],
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.rememberWorkspaceMemory('remember this', { scope: 'user' }),
      ).rejects.toMatchObject({
        name: 'DaemonCapabilityMissingError',
        capability: 'workspace_memory_remember_user_scope',
      });
      expect(calls.map((call) => call.url)).toEqual([
        'http://daemon/capabilities',
      ]);
    });

    // 【補足】user スコープの remember ボディに user タグを入れるか。
    it('sends a user-scoped remember body with the user scope tag', async () => {
      // The project arm of the pre-flight ternary is covered by the success
      // test above and the user arm by the refusal test above it, but the
      // body spread that carries the scope to the daemon has only ever been
      // asserted for 'project' — a spread hardcoded to it would still pass.
      //
      // 日本語
      // pre-flight の三項演算子の project 側は上の成功テストで、user 側はその上の拒否テストでカバーされている。
      // しかし scope をデーモンに運ぶボディのスプレッド（`...`）は 'project' でしか確認されていなかった。
      // 'project' 固定のスプレッドでも通ってしまう。
      const reply = {
        taskId: 'remember-2',
        status: 'queued' as const,
        contextMode: 'workspace' as const,
        createdAt: '2026-06-26T00:00:00.000Z',
        updatedAt: '2026-06-26T00:00:00.000Z',
      };
      const { fetch, calls } = recordingFetch((request) =>
        request.url.endsWith('/capabilities')
          ? jsonResponse(200, {
              v: 1,
              mode: 'http-bridge',
              features: ['workspace_memory_remember_user_scope'],
            })
          : jsonResponse(202, reply),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.rememberWorkspaceMemory('remember this', { scope: 'user' }),
      ).resolves.toEqual(reply);

      expect(calls.map((call) => call.url)).toEqual([
        'http://daemon/capabilities',
        'http://daemon/workspace/memory/remember',
      ]);
      expect(JSON.parse(calls[1]!.body!)).toEqual({
        content: 'remember this',
        contextMode: 'workspace',
        scope: 'user',
      });
    });

    // 【補足】scope 未指定なら remember ボディに scope キーを出さないか。
    it('omits the scope key from the remember body when no scope is supplied', async () => {
      // Scope absence is the switch that selects server-side automatic
      // classification; a client-side default would silently convert it into
      // forced routing, so the omission needs its own exact-body pin.
      //
      // 日本語
      // scope が無いことこそが、サーバー側の自動分類を選ぶスイッチになっている。クライアント側で既定値を
      // 入れると黙って強制振り分けに変わってしまうので、省略時のボディを正確に固定するテストが別途必要。
      const reply = {
        taskId: 'remember-2',
        status: 'queued' as const,
        contextMode: 'workspace' as const,
        createdAt: '2026-06-26T00:00:00.000Z',
        updatedAt: '2026-06-26T00:00:00.000Z',
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(202, reply));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.rememberWorkspaceMemory('remember this'),
      ).resolves.toEqual(reply);

      expect(calls[0]?.method).toBe('POST');
      expect(calls[0]?.url).toBe('http://daemon/workspace/memory/remember');
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        content: 'remember this',
        contextMode: 'workspace',
      });
    });

    // 【補足】remember タスクの状態を taskId で GET するか。
    it('GETs /workspace/memory/remember/:taskId', async () => {
      const reply = {
        taskId: 'remember/a b',
        status: 'completed' as const,
        contextMode: 'workspace' as const,
        createdAt: '2026-06-26T00:00:00.000Z',
        updatedAt: '2026-06-26T00:00:01.000Z',
        result: {
          summary: 'saved',
          filesTouched: ['/mem/MEMORY.md'],
          touchedScopes: ['project' as const],
        },
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, reply));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.getWorkspaceMemoryRememberTask('remember/a b', {
          clientId: 'client-7',
        }),
      ).resolves.toEqual(reply);
      expect(calls[0]).toMatchObject({
        method: 'GET',
        url: 'http://daemon/workspace/memory/remember/remember%2Fa%20b',
      });
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-7');
    });

    // 【補足】forget を POST し、scope とクライアント ID を転送するか。
    it('POSTs /workspace/memory/forget and forwards scope and client id', async () => {
      const reply = {
        taskId: 'forget-1',
        status: 'queued' as const,
        createdAt: '2026-07-03T00:00:00.000Z',
        updatedAt: '2026-07-03T00:00:00.000Z',
      };
      const { fetch, calls } = recordingFetch((request) =>
        request.url.endsWith('/capabilities')
          ? jsonResponse(200, {
              v: 1,
              mode: 'http-bridge',
              features: ['workspace_memory_forget_scope'],
            })
          : jsonResponse(202, reply),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.forgetWorkspaceMemory('old preference', {
          scope: 'user',
          clientId: 'client-7',
        }),
      ).resolves.toEqual(reply);

      expect(calls.map((call) => call.url)).toEqual([
        'http://daemon/capabilities',
        'http://daemon/workspace/memory/forget',
      ]);
      expect(calls[1]?.method).toBe('POST');
      expect(calls[1]?.headers['x-qwen-client-id']).toBe('client-7');
      expect(JSON.parse(calls[1]!.body!)).toEqual({
        query: 'old preference',
        scope: 'user',
      });
    });

    // 【補足】scope 機能のないデーモンには、スコープ付き forget を拒否するか。
    it('refuses a scoped forget when the daemon lacks the scope capability', async () => {
      // Without the pre-flight an old daemon would run an UNSCOPED forget
      // that can delete entries from both stores.
      //
      // 日本語
      // pre-flight が無いと、古いデーモンはスコープ無しの forget を実行し、両方のストアからエントリを削除しうる。
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          v: 1,
          mode: 'http-bridge',
          features: ['workspace_memory_forget'],
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.forgetWorkspaceMemory('old preference', { scope: 'user' }),
      ).rejects.toMatchObject({
        name: 'DaemonCapabilityMissingError',
        capability: 'workspace_memory_forget_scope',
      });
      expect(calls.map((call) => call.url)).toEqual([
        'http://daemon/capabilities',
      ]);
    });

    // 【補足】project スコープの forget ボディを送るか。
    it('sends a project-scoped forget body', async () => {
      // Forget is the destructive half, and its body spread has only been
      // asserted carrying 'user'. One tag gates both scopes, so nothing else
      // in this file would notice a spread that always sent 'user'.
      //
      // 日本語
      // forget は破壊的な方の操作で、そのボディのスプレッドは 'user' を運ぶ形でしか確認されていなかった。
      // 1 つのタグで両方のスコープをゲートしているので、常に 'user' を送るスプレッドになっても
      // このファイルの他の箇所では誰も気付かない。
      const reply = {
        taskId: 'forget-3',
        status: 'queued' as const,
        createdAt: '2026-07-03T00:00:00.000Z',
        updatedAt: '2026-07-03T00:00:00.000Z',
      };
      const { fetch, calls } = recordingFetch((request) =>
        request.url.endsWith('/capabilities')
          ? jsonResponse(200, {
              v: 1,
              mode: 'http-bridge',
              features: ['workspace_memory_forget_scope'],
            })
          : jsonResponse(202, reply),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.forgetWorkspaceMemory('stale project note', {
          scope: 'project',
        }),
      ).resolves.toEqual(reply);

      expect(calls.map((call) => call.url)).toEqual([
        'http://daemon/capabilities',
        'http://daemon/workspace/memory/forget',
      ]);
      expect(JSON.parse(calls[1]!.body!)).toEqual({
        query: 'stale project note',
        scope: 'project',
      });
    });

    // 【補足】project スコープの forget も、機能がなければ拒否するか。
    it('refuses a project-scoped forget when the daemon lacks the scope capability', async () => {
      // The gate is `if (opts.scope)`, not a scope-specific branch, so a
      // project-scoped call must be refused on exactly the same terms as the
      // user-scoped twin above — an old daemon would run the unscoped forget
      // and delete from both stores.
      //
      // 日本語
      // ゲートは `if (opts.scope)` であってスコープ別の分岐ではないので、project スコープの呼び出しも
      // 上の user スコープの双子テストとまったく同じ条件で拒否されなければならない。古いデーモンは
      // スコープ無しの forget を実行し、両方のストアから削除してしまうから。
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          v: 1,
          mode: 'http-bridge',
          features: ['workspace_memory_forget'],
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.forgetWorkspaceMemory('stale project note', {
          scope: 'project',
        }),
      ).rejects.toMatchObject({
        name: 'DaemonCapabilityMissingError',
        capability: 'workspace_memory_forget_scope',
      });
      expect(calls.map((call) => call.url)).toEqual([
        'http://daemon/capabilities',
      ]);
    });

    // 【補足】scope 未指定なら forget ボディに scope キーを出さないか。
    it('omits the scope key from the forget body when no scope is supplied', async () => {
      const reply = {
        taskId: 'forget-2',
        status: 'queued' as const,
        createdAt: '2026-07-03T00:00:00.000Z',
        updatedAt: '2026-07-03T00:00:00.000Z',
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(202, reply));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.forgetWorkspaceMemory('old preference'),
      ).resolves.toEqual(reply);

      expect(calls[0]?.method).toBe('POST');
      expect(calls[0]?.url).toBe('http://daemon/workspace/memory/forget');
      expect(JSON.parse(calls[0]!.body!)).toEqual({ query: 'old preference' });
    });

    // 【補足】forget タスクの状態を taskId で GET するか。
    it('GETs /workspace/memory/forget/:taskId', async () => {
      const reply = {
        taskId: 'forget/a b',
        status: 'completed' as const,
        createdAt: '2026-07-03T00:00:00.000Z',
        updatedAt: '2026-07-03T00:00:01.000Z',
        result: {
          summary: 'forgot',
          removedEntries: [],
          touchedTopics: ['project' as const],
          touchedScopes: ['project' as const],
        },
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, reply));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.getWorkspaceMemoryForgetTask('forget/a b', {
          clientId: 'client-7',
        }),
      ).resolves.toEqual(reply);
      expect(calls[0]).toMatchObject({
        method: 'GET',
        url: 'http://daemon/workspace/memory/forget/forget%2Fa%20b',
      });
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-7');
    });

    // 【補足】dream（記憶の整理）を POST し、クライアント ID を転送するか。
    it('POSTs /workspace/memory/dream and forwards client id', async () => {
      const reply = {
        taskId: 'dream-1',
        status: 'queued' as const,
        createdAt: '2026-07-03T00:00:00.000Z',
        updatedAt: '2026-07-03T00:00:00.000Z',
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(202, reply));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.dreamWorkspaceMemory({ clientId: 'client-7' }),
      ).resolves.toEqual(reply);

      expect(calls[0]?.method).toBe('POST');
      expect(calls[0]?.url).toBe('http://daemon/workspace/memory/dream');
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-7');
      expect(JSON.parse(calls[0]!.body!)).toEqual({});
    });

    // 【補足】dream タスクの状態を taskId で GET するか。
    it('GETs /workspace/memory/dream/:taskId', async () => {
      const reply = {
        taskId: 'dream/a b',
        status: 'completed' as const,
        createdAt: '2026-07-03T00:00:00.000Z',
        updatedAt: '2026-07-03T00:00:01.000Z',
        result: {
          summary: 'dreamed',
          touchedTopics: ['project' as const],
          dedupedEntries: 1,
        },
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, reply));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.getWorkspaceMemoryDreamTask('dream/a b', {
          clientId: 'client-7',
        }),
      ).resolves.toEqual(reply);
      expect(calls[0]).toMatchObject({
        method: 'GET',
        url: 'http://daemon/workspace/memory/dream/dream%2Fa%20b',
      });
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-7');
    });

    // 【補足】エージェント定義の一覧と詳細を GET するか。
    it('GETs /workspace/agents (list) and /workspace/agents/:id (detail)', async () => {
      const list = {
        v: 1,
        workspaceCwd: '/work/a',
        agents: [
          {
            kind: 'agent' as const,
            name: 'reviewer',
            description: 'reviews code',
            level: 'project' as const,
            isBuiltin: false,
            hasTools: false,
          },
        ],
      };
      const detail = {
        kind: 'agent' as const,
        name: 'reviewer',
        description: 'reviews code',
        level: 'project' as const,
        isBuiltin: false,
        hasTools: false,
        systemPrompt: 'you are a reviewer',
      };
      const { fetch, calls } = recordingFetch((req) => {
        if (req.url.endsWith('/workspace/agents'))
          return jsonResponse(200, list);
        if (req.url.endsWith('/workspace/agents/reviewer')) {
          return jsonResponse(200, detail);
        }
        return jsonResponse(500, { error: `unexpected ${req.url}` });
      });
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(client.listWorkspaceAgents()).resolves.toEqual(list);
      await expect(client.getWorkspaceAgent('reviewer')).resolves.toEqual(
        detail,
      );
      expect(calls.map((c) => [c.method, c.url])).toEqual([
        ['GET', 'http://daemon/workspace/agents'],
        ['GET', 'http://daemon/workspace/agents/reviewer'],
      ]);
    });

    // 【補足】agentType のパスセグメントをエンコードするか。
    it('encodes the agentType path segment', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(404, { error: 'not found', code: 'agent_not_found' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.getWorkspaceAgent('with/slash'),
      ).rejects.toBeInstanceOf(DaemonHttpError);
      expect(calls[0]?.url).toBe('http://daemon/workspace/agents/with%2Fslash');
    });

    // 【補足】getWorkspaceAgent が任意の scope クエリを転送するか。
    it('getWorkspaceAgent forwards the optional scope query', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          name: 'reviewer',
          description: 'user reviewer',
          level: 'user',
          systemPrompt: 'review globally',
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await client.getWorkspaceAgent('reviewer', { scope: 'global' });

      expect(calls[0]?.url).toBe(
        'http://daemon/workspace/agents/reviewer?scope=global',
      );
    });

    // 【補足】ステートレスなワークスペース生成（エージェント定義の自動生成）をセッション封筒付きでストリーミングするか。
    it('streams stateless workspace generation with the session envelope', async () => {
      const { fetch } = recordingFetch(() =>
        sseResponse(
          `data: ${JSON.stringify({ v: 1, type: 'started', requestId: 'request-1', model: 'qwen-plus', modelSource: 'fast' })}\n\n` +
            `data: ${JSON.stringify({ v: 1, type: 'delta', requestId: 'request-1', seq: 0, text: 'hello' })}\n\n` +
            `data: ${JSON.stringify({ v: 1, type: 'done', requestId: 'request-1', model: 'qwen-plus', modelSource: 'fast' })}\n\n`,
        ),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const events = [];

      for await (const event of client.generateWorkspaceContent('say hello')) {
        events.push(event);
      }

      expect(events).toEqual([
        {
          v: 1,
          type: 'started',
          requestId: 'request-1',
          model: 'qwen-plus',
          modelSource: 'fast',
        },
        {
          v: 1,
          type: 'delta',
          requestId: 'request-1',
          seq: 0,
          text: 'hello',
        },
        {
          v: 1,
          type: 'done',
          requestId: 'request-1',
          model: 'qwen-plus',
          modelSource: 'fast',
        },
      ]);
    });

    // 【補足】構造化されたエージェント生成の互換性を保つか。
    it('keeps structured workspace agent generation compatible', async () => {
      const generated = {
        name: 'generated-agent',
        description: 'generated description',
        systemPrompt: 'generated prompt',
      };
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, generated),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.generateWorkspaceAgent('generate an agent'),
      ).resolves.toEqual(generated);
      expect(calls[0]?.url).toBe('http://daemon/workspace/agents/generate');
      expect(calls[0]?.body).toBe(
        JSON.stringify({ description: 'generate an agent' }),
      );
    });

    // 【補足】createWorkspaceAgent がボディをクライアント ID 付きで POST するか。
    it('createWorkspaceAgent POSTs the body with the client id', async () => {
      const reply = {
        ok: true,
        agent: {
          kind: 'agent' as const,
          name: 'tester',
          description: 'tests',
          level: 'project' as const,
          isBuiltin: false,
          hasTools: false,
          systemPrompt: 'run tests',
        },
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(201, reply));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const out = await client.createWorkspaceAgent(
        {
          name: 'tester',
          description: 'tests',
          systemPrompt: 'run tests',
          scope: 'workspace',
        },
        'client-1',
      );
      expect(out).toEqual(reply);
      expect(calls[0]?.method).toBe('POST');
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    });

    // 【補足】updateWorkspaceAgent が任意の scope クエリを転送するか。
    it('updateWorkspaceAgent forwards the optional scope query', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          ok: true,
          agent: {
            kind: 'agent',
            name: 'x',
            description: 'd',
            level: 'user',
            isBuiltin: false,
            hasTools: false,
            systemPrompt: 'p',
          },
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.updateWorkspaceAgent(
        'x',
        { description: 'd' },
        { scope: 'global' },
      );
      expect(calls[0]?.url).toBe(
        'http://daemon/workspace/agents/x?scope=global',
      );
    });

    // 【補足】updateWorkspaceAgent がデーモンの `changed` フラグを型付き結果に出すか。
    it('updateWorkspaceAgent surfaces the daemon `changed` flag on the typed result', async () => {
      // The route emits `changed: false` on no-op updates so adapters
      // can suppress redundant cache invalidation. The SDK type
      // exposes the field as optional so typed callers can branch.
      //
      // 日本語
      // ルートは変更なしの更新で `changed: false` を返し、アダプターが不要なキャッシュ無効化を省けるようにしている。
      // SDK の型はこのフィールドを省略可能として公開しているので、型付きの呼び出し元は分岐できる。
      const { fetch } = recordingFetch(() =>
        jsonResponse(200, {
          ok: true,
          agent: {
            kind: 'agent',
            name: 'x',
            description: 'd',
            level: 'project',
            isBuiltin: false,
            hasTools: false,
            systemPrompt: 'p',
          },
          changed: false,
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const result = await client.updateWorkspaceAgent('x', {
        description: 'd',
      });
      expect(result.changed).toBe(false);
      expect(result.ok).toBe(true);
      expect(result.agent.name).toBe('x');
    });

    // 【補足】deleteWorkspaceAgent は 204 を成功とし、構造化された 404 だけを握りつぶすか。
    it('deleteWorkspaceAgent treats 204 as success and only swallows structured 404', async () => {
      // 204 → resolves silently
      // 204 → 何も言わずに resolve
      {
        const { fetch } = recordingFetch(
          () => new Response(null, { status: 204 }),
        );
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
        await expect(client.deleteWorkspaceAgent('x')).resolves.toBeUndefined();
      }
      // 404 with `code: agent_not_found` → idempotent success
      // `code: agent_not_found` 付きの 404 → 冪等な成功
      {
        const { fetch } = recordingFetch(() =>
          jsonResponse(404, { error: 'not found', code: 'agent_not_found' }),
        );
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
        await expect(client.deleteWorkspaceAgent('x')).resolves.toBeUndefined();
      }
      // 404 WITHOUT structured code (proxy / older daemon / wrong route) → throws
      // 構造化コード無しの 404（プロキシ / 古いデーモン / ルート違い）→ 例外を投げる
      {
        const { fetch } = recordingFetch(
          () =>
            new Response('Not Found', {
              status: 404,
              headers: { 'content-type': 'text/plain' },
            }),
        );
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
        await expect(client.deleteWorkspaceAgent('x')).rejects.toBeInstanceOf(
          DaemonHttpError,
        );
      }
    });

    // 【補足】ワークスペース修飾リクエストに glob の上限と取り消しを渡すか。
    it('passes glob limits and cancellation to workspace-qualified requests', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { matches: [] }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const controller = new AbortController();

      await client.workspaceByCwd('/tmp/work space').glob('**/*readme*', {
        maxResults: 50,
        signal: controller.signal,
      });

      expect(calls[0]?.url).toBe(
        'http://daemon/workspaces/%2Ftmp%2Fwork%20space/glob?pattern=**%2F*readme*&maxResults=50',
      );
      expect(calls[0]?.signal?.aborted).toBe(false);
      controller.abort();
      expect(calls[0]?.signal?.aborted).toBe(true);
    });

    // 【補足】モデルプロバイダーの再読み込みを、エンコードしたワークスペース修飾の変更操作で送るか。
    it('reloads model providers through an encoded workspace-qualified mutation', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { status: 'applied' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client
          .workspaceByCwd('/tmp/work space')
          .reloadModelProviders({ clientId: 'client-1' }),
      ).resolves.toEqual({ status: 'applied' });
      expect(calls[0]?.url).toBe(
        'http://daemon/workspaces/%2Ftmp%2Fwork%20space/models/reload',
      );
      expect(calls[0]?.method).toBe('POST');
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    });

    // 【補足】workspaceById / workspaceByCwd がワークスペース修飾のエージェントルートを呼ぶか。
    it('workspaceById and workspaceByCwd call workspace-qualified agents routes', async () => {
      const list = {
        v: 1,
        workspaceCwd: '/work/a',
        agents: [],
      };
      const detail = {
        kind: 'agent' as const,
        name: 'reviewer',
        description: 'reviews code',
        level: 'project' as const,
        isBuiltin: false,
        hasTools: false,
        systemPrompt: 'you are a reviewer',
      };
      const mutation = { ok: true, agent: detail };
      const { fetch, calls } = recordingFetch((req) => {
        if (req.method === 'DELETE') return new Response(null, { status: 204 });
        if (req.url.includes('/agents/reviewer')) {
          return req.method === 'GET'
            ? jsonResponse(200, detail)
            : jsonResponse(200, mutation);
        }
        if (req.url.endsWith('/agents')) {
          return req.method === 'POST'
            ? jsonResponse(201, mutation)
            : jsonResponse(200, list);
        }
        return jsonResponse(500, { error: `unexpected ${req.url}` });
      });
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const byId = client.workspaceById('workspace/id');
      const byCwd = client.workspaceByCwd('/tmp/work space');

      await expect(byId.listWorkspaceAgents()).resolves.toEqual(list);
      await expect(
        byCwd.createWorkspaceAgent(
          {
            name: 'reviewer',
            description: 'reviews code',
            systemPrompt: 'you are a reviewer',
          },
          'client-1',
        ),
      ).resolves.toEqual(mutation);
      await expect(byId.getWorkspaceAgent('reviewer')).resolves.toEqual(detail);
      await expect(
        byId.updateWorkspaceAgent(
          'reviewer',
          { description: 'new description' },
          { scope: 'project', clientId: 'client-2' },
        ),
      ).resolves.toEqual(mutation);
      await expect(
        byId.deleteWorkspaceAgent('reviewer', {
          scope: 'workspace',
          clientId: 'client-3',
        }),
      ).resolves.toBeUndefined();

      expect(calls.map((c) => [c.method, c.url])).toEqual([
        ['GET', 'http://daemon/workspaces/workspace%2Fid/agents'],
        ['POST', 'http://daemon/workspaces/%2Ftmp%2Fwork%20space/agents'],
        ['GET', 'http://daemon/workspaces/workspace%2Fid/agents/reviewer'],
        [
          'POST',
          'http://daemon/workspaces/workspace%2Fid/agents/reviewer?scope=project',
        ],
        [
          'DELETE',
          'http://daemon/workspaces/workspace%2Fid/agents/reviewer?scope=workspace',
        ],
      ]);
      expect(JSON.parse(calls[1]!.body!)).toMatchObject({
        name: 'reviewer',
        scope: 'workspace',
      });
      expect(calls[1]?.headers['x-qwen-client-id']).toBe('client-1');
      expect(calls[3]?.headers['x-qwen-client-id']).toBe('client-2');
      expect(calls[4]?.headers['x-qwen-client-id']).toBe('client-3');
    });

    // 【補足】ワークスペース修飾の deleteWorkspaceAgent でも、構造化 404 の冪等処理を保つか。
    it('workspace-qualified deleteWorkspaceAgent preserves idempotent structured 404 handling', async () => {
      {
        const { fetch } = recordingFetch(() =>
          jsonResponse(404, { error: 'not found', code: 'agent_not_found' }),
        );
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
        await expect(
          client.workspaceById('workspace-id').deleteWorkspaceAgent('x'),
        ).resolves.toBeUndefined();
      }
      {
        const { fetch } = recordingFetch(
          () =>
            new Response('Not Found', {
              status: 404,
              headers: { 'content-type': 'text/plain' },
            }),
        );
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
        await expect(
          client.workspaceById('workspace-id').deleteWorkspaceAgent('x'),
        ).rejects.toBeInstanceOf(DaemonHttpError);
      }
    });

    // 【補足】workspaceById の破壊的セッション操作（削除・アーカイブ等）が修飾ルートを使うか。
    it('workspaceById destructive session helpers use workspace-qualified routes', async () => {
      const replies: Record<string, unknown> = {
        '/sessions/delete': { removed: ['s-1'], notFound: [], errors: [] },
        '/sessions/archive': {
          archived: ['s-1'],
          alreadyArchived: [],
          resolvedConflicts: [],
          notFound: [],
          errors: [],
        },
        '/sessions/unarchive': {
          unarchived: ['s-1'],
          alreadyActive: [],
          resolvedConflicts: [],
          notFound: [],
          errors: [],
        },
      };
      const { fetch, calls } = recordingFetch((req) => {
        const url = new URL(req.url);
        const suffix = url.pathname.replace('/workspaces/workspace-id', '');
        return jsonResponse(200, replies[suffix] ?? { unexpected: suffix });
      });
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const workspace = client.workspaceById('workspace-id');

      await expect(
        workspace.deleteSessionsData(['s-1'], 'client-1'),
      ).resolves.toEqual(replies['/sessions/delete']);
      await expect(
        workspace.archiveSessionsData(
          ['s-1'],
          { resolveConflicts: true, requireIdle: true },
          'client-2',
        ),
      ).resolves.toEqual(replies['/sessions/archive']);
      await expect(
        workspace.unarchiveSessionsData(['s-1'], 'client-3'),
      ).resolves.toEqual(replies['/sessions/unarchive']);

      expect(calls.map((c) => [c.method, c.url])).toEqual([
        ['POST', 'http://daemon/workspaces/workspace-id/sessions/delete'],
        ['POST', 'http://daemon/workspaces/workspace-id/sessions/archive'],
        ['POST', 'http://daemon/workspaces/workspace-id/sessions/unarchive'],
      ]);
      expect(calls.map((c) => c.headers['x-qwen-client-id'])).toEqual([
        'client-1',
        'client-2',
        'client-3',
      ]);
      expect(calls.map((call) => JSON.parse(call.body!))).toEqual([
        { sessionIds: ['s-1'] },
        {
          sessionIds: ['s-1'],
          resolveConflicts: true,
          requireIdle: true,
        },
        { sessionIds: ['s-1'] },
      ]);
    });

    // 【補足】ワークスペースのメタデータ更新が、エンコード済みの直接 REST とクライアント ID を使うか。
    it('workspace metadata update uses encoded direct REST and client identity', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          sessionId: 'session/1',
          displayName: 'Renamed',
        }),
      );
      const transportFetch = vi.fn(async () =>
        jsonResponse(404, { error: 'transport route not mapped' }),
      );
      const transport: DaemonTransport = {
        type: 'acp-http',
        supportsReplay: true,
        connected: true,
        fetch: transportFetch,
        async *subscribeEvents() {},
        dispose() {},
      };
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        transport,
      });

      await expect(
        client
          .workspaceByCwd('/tmp/work space')
          .updateSessionMetadata(
            'session/1',
            { displayName: 'Renamed' },
            'client-1',
          ),
      ).resolves.toEqual({
        sessionId: 'session/1',
        displayName: 'Renamed',
      });

      expect(transportFetch).not.toHaveBeenCalled();
      expect(calls[0]).toMatchObject({
        method: 'PATCH',
        url: 'http://daemon/workspaces/%2Ftmp%2Fwork%20space/session/session%2F1/metadata',
        headers: { 'x-qwen-client-id': 'client-1' },
      });
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        displayName: 'Renamed',
      });
    });

    // 【補足】ワークスペースのトランスクリプトページングが直接 REST に強制されるか。
    it('workspace transcript paging forces direct REST transport', async () => {
      const body = {
        v: 1 as const,
        sessionId: 'session/1',
        events: [],
        nextCursor: 'next',
        hasMore: true,
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, body));
      const transportFetch = vi.fn(async () => {
        throw new Error('replaceable transport must not be used');
      });
      const transport: DaemonTransport = {
        type: 'acp-http',
        supportsReplay: true,
        connected: true,
        fetch: transportFetch,
        async *subscribeEvents() {},
        dispose() {},
      };
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        transport,
      });

      await expect(
        client
          .workspaceById('workspace/id')
          .getSessionTranscriptPage('session/1', {
            cursor: 'cur 1',
            limit: 500,
            clientId: 'client-1',
          }),
      ).resolves.toEqual(body);

      expect(transportFetch).not.toHaveBeenCalled();
      expect(calls[0]).toMatchObject({
        method: 'GET',
        url: 'http://daemon/workspaces/workspace%2Fid/session/session%2F1/transcript?cursor=cur+1&limit=500',
      });
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    });

    // 【補足】ACP トランスポートがあっても、選択したワークスペースの一覧を REST で取得するか（id / cwd 指定）。
    it.each(['id', 'cwd'] as const)(
      'lists the selected workspace over REST with an ACP transport (%s)',
      async (selector) => {
        const body = {
          kind: 'list',
          path: 'src',
          entries: [],
          truncated: false,
        };
        const { fetch, calls } = recordingFetch(() => jsonResponse(200, body));
        const transportFetch = vi.fn(async () => {
          throw new Error('must use workspace REST');
        });
        const client = new DaemonClient({
          baseUrl: 'http://daemon',
          token: 'list-token',
          fetch,
          transport: {
            type: 'acp-http',
            supportsReplay: true,
            connected: true,
            fetch: transportFetch,
            async *subscribeEvents() {},
            dispose() {},
          },
        });
        const workspace =
          selector === 'id'
            ? client.workspaceById('workspace/id')
            : client.workspaceByCwd('/tmp/work space');
        await expect(workspace.dirList('src')).resolves.toEqual(body);
        expect(transportFetch).not.toHaveBeenCalled();
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({
          method: 'GET',
          url: `http://daemon/workspaces/${selector === 'id' ? 'workspace%2Fid' : '%2Ftmp%2Fwork%20space'}/list?path=src`,
          headers: { authorization: 'Bearer list-token' },
        });
      },
    );

    // 【補足】ワークスペース一覧が拒否されても、主ワークスペースのディレクトリにフォールバックしないか。
    it('does not fall back to the primary directory when workspace listing is rejected', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(403, {
          error: 'Workspace is not trusted.',
          code: 'untrusted_workspace',
        }),
      );
      const transportFetch = vi.fn(async () => {
        throw new Error('must use workspace REST');
      });
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        transport: {
          type: 'acp-http',
          supportsReplay: true,
          connected: true,
          fetch: transportFetch,
          async *subscribeEvents() {},
          dispose() {},
        },
      });
      await expect(
        client.workspaceById('removed-owner').dirList('.'),
      ).rejects.toThrow();
      expect(transportFetch).not.toHaveBeenCalled();
      expect(calls.map((call) => call.url)).toEqual([
        'http://daemon/workspaces/removed-owner/list?path=.',
      ]);
    });

    // 【補足】ターンの全ツール呼び出しを、ページングなしのエンコード済み REST で読むか。
    it('reads complete turn calls through encoded workspace REST without pagination', async () => {
      const body = {
        v: 1,
        sessionId: 'session/1',
        turnId: 'record 1',
        events: [],
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, body));
      const transportFetch = vi.fn(async () => {
        throw new Error('must use REST');
      });
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        transport: {
          type: 'acp-http',
          supportsReplay: true,
          connected: true,
          fetch: transportFetch,
          async *subscribeEvents() {},
          dispose() {},
        },
      });
      await expect(
        client
          .workspaceById('workspace/id')
          .getSessionToolCalls('session/1', 'record 1'),
      ).resolves.toEqual(body);
      expect(transportFetch).not.toHaveBeenCalled();
      expect(calls[0]?.url).toBe(
        'http://daemon/workspaces/workspace%2Fid/session/session%2F1/tool-calls?turnId=record+1',
      );
    });

    // 【補足】ワークスペースのターン索引ページングが直接 REST に強制されるか。
    it('workspace turn-index paging forces direct REST transport', async () => {
      const body = {
        v: 1 as const,
        sessionId: 'session/1',
        snapshot: 'snap',
        totalTurns: 0,
        start: 0,
        turns: [],
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, body));
      const transportFetch = vi.fn(async () => {
        throw new Error('replaceable transport must not be used');
      });
      const transport: DaemonTransport = {
        type: 'acp-http',
        supportsReplay: true,
        connected: true,
        fetch: transportFetch,
        async *subscribeEvents() {},
        dispose() {},
      };
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        transport,
      });

      await expect(
        client
          .workspaceById('workspace/id')
          .getSessionTurnIndexPage('session/1', { limit: 500 }),
      ).resolves.toEqual(body);

      expect(transportFetch).not.toHaveBeenCalled();
      expect(calls[0]?.url).toBe(
        'http://daemon/workspaces/workspace%2Fid/session/session%2F1/turn-index?limit=500',
      );
    });

    // 【補足】ワークスペースのエクスポートがエンコード済みの素の REST を使い、添付メタデータを解析するか。
    it('workspace export uses encoded native REST and parses attachment metadata', async () => {
      const { fetch, calls } = recordingFetch(() =>
        textResponse(200, '# secondary export', {
          'content-type': 'text/markdown; charset=utf-8',
          'content-disposition': 'attachment; filename="secondary.md"',
        }),
      );
      const transportFetch = vi.fn(async () => {
        throw new Error('replaceable transport must not be used');
      });
      const transport: DaemonTransport = {
        type: 'acp-http',
        supportsReplay: true,
        connected: true,
        fetch: transportFetch,
        async *subscribeEvents() {},
        dispose() {},
      };
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        token: 'secret',
        fetch,
        transport,
      });

      await expect(
        client.workspaceByCwd('/tmp/work space').exportSession('session/1', {
          format: 'md',
          clientId: 'client-1',
        }),
      ).resolves.toEqual({
        content: '# secondary export',
        filename: 'secondary.md',
        mimeType: 'text/markdown; charset=utf-8',
        format: 'md',
      });

      expect(transportFetch).not.toHaveBeenCalled();
      expect(calls[0]).toMatchObject({
        method: 'GET',
        url: 'http://daemon/workspaces/%2Ftmp%2Fwork%20space/session/session%2F1/export?format=md',
        headers: {
          authorization: 'Bearer secret',
          'x-qwen-client-id': 'client-1',
        },
      });
    });

    // 【補足】ワークスペースのエクスポートの非 2xx を DaemonHttpError にするか。
    it('workspace export throws DaemonHttpError on non-2xx responses', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(403, {
          error: 'Workspace is not trusted.',
          code: 'untrusted_workspace',
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.workspaceById('workspace-id').exportSession('session-1'),
      ).rejects.toBeInstanceOf(DaemonHttpError);
    });

    // 【補足】アーカイブ済みセッションのエクスポートも同様に動くか。
    it('archived workspace export uses encoded native REST and parses attachment metadata', async () => {
      const { fetch, calls } = recordingFetch(() =>
        textResponse(200, '# archived export', {
          'content-type': 'text/markdown; charset=utf-8',
          'content-disposition': 'attachment; filename="archived.md"',
        }),
      );
      const transportFetch = vi.fn(async () => {
        throw new Error('replaceable transport must not be used');
      });
      const transport: DaemonTransport = {
        type: 'acp-http',
        supportsReplay: true,
        connected: true,
        fetch: transportFetch,
        async *subscribeEvents() {},
        dispose() {},
      };
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        token: 'secret',
        fetch,
        transport,
      });

      await expect(
        client
          .workspaceByCwd('/tmp/work space')
          .exportArchivedSession('session/1', {
            format: 'md',
            clientId: 'client-1',
          }),
      ).resolves.toEqual({
        content: '# archived export',
        filename: 'archived.md',
        mimeType: 'text/markdown; charset=utf-8',
        format: 'md',
      });

      expect(transportFetch).not.toHaveBeenCalled();
      expect(calls[0]).toMatchObject({
        method: 'GET',
        url: 'http://daemon/workspaces/%2Ftmp%2Fwork%20space/session/session%2F1/archive/export?format=md',
        headers: {
          authorization: 'Bearer secret',
          'x-qwen-client-id': 'client-1',
        },
      });
    });

    // 【補足】アーカイブ済みエクスポートの既定形式は html で、HTTP エラーを表面化するか。
    it('archived workspace export defaults to html and surfaces HTTP errors', async () => {
      const success = recordingFetch(() =>
        textResponse(200, '<html>archived</html>', {
          'content-type': 'text/html; charset=utf-8',
        }),
      );
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch: success.fetch,
      });

      await expect(
        client.workspaceById('workspace/id').exportArchivedSession('s/1'),
      ).resolves.toMatchObject({ format: 'html' });
      expect(success.calls[0]?.url).toBe(
        'http://daemon/workspaces/workspace%2Fid/session/s%2F1/archive/export',
      );

      const failure = recordingFetch(() =>
        jsonResponse(409, {
          error: 'Session is active.',
          code: 'session_not_archived',
        }),
      );
      const failingClient = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch: failure.fetch,
      });
      await expect(
        failingClient
          .workspaceById('workspace-id')
          .exportArchivedSession('session-1'),
      ).rejects.toBeInstanceOf(DaemonHttpError);
    });

    // 【補足】workspaceByCwd の deleteSessionGroup が修飾グループルートを使うか。
    it('workspaceByCwd deleteSessionGroup uses workspace-qualified group route', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { deleted: true }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.workspaceByCwd('/tmp/work space').deleteSessionGroup('group/1'),
      ).resolves.toEqual({ deleted: true });

      expect(calls[0]?.method).toBe('DELETE');
      expect(calls[0]?.url).toBe(
        'http://daemon/workspaces/%2Ftmp%2Fwork%20space/session-groups/group%2F1',
      );
    });

    // 【補足】workspaceById がセッション整理を修飾ルートで更新するか。
    it('workspaceById updates session organization on the workspace-qualified route', async () => {
      const reply: DaemonSessionOrganizationResult = {
        sessionId: 'session/1',
        isPinned: true,
        groupId: 'group/1',
        color: 'purple',
        updatedAt: '2026-07-11T00:00:00.000Z',
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, reply));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const result: DaemonSessionOrganizationResult = await client
        .workspaceById('workspace/id')
        .updateSessionOrganization(
          'session/1',
          { isPinned: true, groupId: 'group/1', color: 'purple' },
          'client-1',
        );

      expect(result).toEqual(reply);
      expect(calls[0]?.method).toBe('PATCH');
      expect(calls[0]?.url).toBe(
        'http://daemon/workspaces/workspace%2Fid/session/session%2F1/organization',
      );
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        isPinned: true,
        groupId: 'group/1',
        color: 'purple',
      });
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    });

    // 【補足】workspaceByCwd がセッション整理更新でセレクター（cwd）をエンコードするか。
    it('workspaceByCwd encodes the selector when updating session organization', async () => {
      const reply: DaemonSessionOrganizationResult = {
        sessionId: 'session-1',
        isPinned: false,
        groupId: null,
        updatedAt: '2026-07-11T00:00:00.000Z',
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, reply));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      const result: DaemonSessionOrganizationResult = await client
        .workspaceByCwd('/tmp/work space')
        .updateSessionOrganization('session-1', { isPinned: false });

      expect(result).toEqual(reply);
      expect(calls[0]?.url).toBe(
        'http://daemon/workspaces/%2Ftmp%2Fwork%20space/session/session-1/organization',
      );
    });

    // 【補足】ID または cwd でワークスペースを登録解除し、任意の force ボディを送るか。
    it('removes a workspace by id or cwd with an optional force body', async () => {
      const result = {
        removed: true as const,
        workspaceId: 'workspace/id',
        workspaceCwd: '/tmp/work space',
        forced: true,
        persistedRegistrationRemoved: true,
        activity: {
          sessions: 1,
          activePrompts: 0,
          pendingSessionStarts: 0,
          acpConnections: 0,
          memoryTasks: 0,
          channelWorkers: 0,
        },
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, result));
      const transportFetch = vi.fn(async () =>
        jsonResponse(404, { error: 'transport route not mapped' }),
      );
      const transport: DaemonTransport = {
        type: 'acp-http',
        supportsReplay: true,
        connected: true,
        fetch: transportFetch,
        async *subscribeEvents() {},
        dispose() {},
      };
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        transport,
      });

      await expect(
        client.workspaceById('workspace/id').remove({ force: true }),
      ).resolves.toEqual(result);
      await expect(
        client.workspaceByCwd('/tmp/work space').remove(),
      ).resolves.toEqual(result);

      expect(calls.map((call) => [call.method, call.url, call.body])).toEqual([
        [
          'DELETE',
          'http://daemon/workspaces/workspace%2Fid',
          JSON.stringify({ force: true }),
        ],
        ['DELETE', 'http://daemon/workspaces/%2Ftmp%2Fwork%20space', null],
      ]);
      expect(transportFetch).not.toHaveBeenCalled();
    });
  });

  // 【補足】実行時に MCP サーバーを追加する API のテスト。
  describe('addRuntimeMcpServer (T2.8 #4514)', () => {
    // 【補足】JSON ボディで POST し、型付き結果を返すか。
    it('POSTs /workspace/mcp/servers with JSON body and returns the typed result', async () => {
      const result = {
        name: 'my-server',
        transport: 'stdio',
        replaced: false,
        shadowedSettings: false,
        toolCount: 3,
        originatorClientId: 'client-1',
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, result));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const res = await client.addRuntimeMcpServer({
        name: 'my-server',
        config: { command: 'node', args: ['server.js'] },
      });
      expect(res).toEqual(result);
      expect(calls[0]?.url).toBe('http://daemon/workspace/mcp/servers');
      expect(calls[0]?.method).toBe('POST');
      expect(calls[0]?.headers['content-type']).toBe('application/json');
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        name: 'my-server',
        config: { command: 'node', args: ['server.js'] },
      });
    });

    // 【補足】非 2xx を DaemonHttpError にするか。
    it('throws DaemonHttpError on non-2xx', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(400, { error: 'invalid config' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.addRuntimeMcpServer({
          name: 'bad',
          config: { command: '' },
        }),
      ).rejects.toMatchObject({ status: 400 });
    });
  });

  // 【補足】実行時に MCP サーバーを削除する API のテスト。
  describe('removeRuntimeMcpServer (T2.8 #4514)', () => {
    // 【補足】サーバー名を URL エンコードして DELETE するか。
    it('DELETEs /workspace/mcp/servers/:name with URL-encoded name', async () => {
      const result = {
        name: 'my server',
        removed: true,
        wasShadowingSettings: false,
        originatorClientId: 'client-1',
      };
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, result));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const res = await client.removeRuntimeMcpServer('my server');
      expect(res).toEqual(result);
      expect(calls[0]?.url).toBe(
        'http://daemon/workspace/mcp/servers/my%20server',
      );
      expect(calls[0]?.method).toBe('DELETE');
    });

    // 【補足】非 2xx を DaemonHttpError にするか。
    it('throws DaemonHttpError on non-2xx', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(500, { error: 'internal' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.removeRuntimeMcpServer('ghost'),
      ).rejects.toMatchObject({ status: 500 });
    });
  });

  // PR #4255 fold-in 10 #3 — device-flow HTTP method coverage. The
  // round-8 reviewer flagged that `startDeviceFlow` /
  // `getDeviceFlow` / `cancelDeviceFlow` / `getAuthStatus` plus the
  // `client.auth` lazy getter had zero unit tests; this block
  // exercises route paths, method codes, signal forwarding (fold-in
  // 7 #6), and the `failOnError` → `DaemonHttpError` mapping.
  //
  // 日本語
  // PR #4255 fold-in 10 #3 — デバイスフロー（device flow。別端末でコードを入力して OAuth 認証する方式）の
  // HTTP メソッドのカバレッジ。第 8 ラウンドのレビュアーが、`startDeviceFlow` / `getDeviceFlow` /
  // `cancelDeviceFlow` / `getAuthStatus` と `client.auth` の遅延ゲッターに単体テストが 1 つも無いと指摘した。
  // このブロックでは、ルートのパス・メソッド・シグナル転送（fold-in 7 #6）、および `failOnError` →
  // `DaemonHttpError` の対応を確認する。
  describe('device-flow methods (fold-in 10 #3)', () => {
    // 【補足】デバイスフロー開始で POST し、ボディとクライアント ID ヘッダーを転送するか。
    it('startDeviceFlow POSTs /workspace/auth/device-flow + forwards body / clientId header', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(201, {
          deviceFlowId: 'flow-A',
          providerId: 'qwen-oauth',
          status: 'pending',
          userCode: 'USER-1',
          verificationUri: 'https://idp.example/verify',
          expiresAt: 1_700_000_000_000,
          intervalMs: 5_000,
          attached: false,
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const res = await client.startDeviceFlow({
        providerId: 'qwen-oauth',
        clientId: 'sdk-X',
      });
      expect(res.deviceFlowId).toBe('flow-A');
      expect(res.attached).toBe(false);
      const call = calls[0];
      expect(call?.url).toBe('http://daemon/workspace/auth/device-flow');
      expect(call?.method).toBe('POST');
      expect(call?.headers['x-qwen-client-id']).toBe('sdk-X');
      expect(JSON.parse(call?.body ?? '{}')).toEqual({
        providerId: 'qwen-oauth',
      });
    });

    // 【補足】200（既存フローの引き継ぎ）と 201（新規）を同じに扱うか。
    it('startDeviceFlow accepts 200 (take-over branch) and 201 (fresh) identically', async () => {
      const body = {
        deviceFlowId: 'flow-A',
        providerId: 'qwen-oauth',
        status: 'pending',
        userCode: 'USER-1',
        verificationUri: 'https://idp.example/verify',
        expiresAt: 1_700_000_000_000,
        intervalMs: 5_000,
        attached: true,
      };
      for (const status of [200, 201]) {
        const { fetch } = recordingFetch(() => jsonResponse(status, body));
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
        await expect(
          client.startDeviceFlow({ providerId: 'qwen-oauth' }),
        ).resolves.toMatchObject({ attached: true });
      }
    });

    // 【補足】非 2xx（例: 502 upstream_error）を DaemonHttpError にするか。
    it('startDeviceFlow throws DaemonHttpError on non-2xx (e.g. 502 upstream_error)', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(502, { error: 'upstream', code: 'upstream_error' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.startDeviceFlow({ providerId: 'qwen-oauth' }),
      ).rejects.toBeInstanceOf(DaemonHttpError);
    });

    // 【補足】ID を URL エンコードしてフロー状態を GET するか。
    it('getDeviceFlow GETs /workspace/auth/device-flow/:id with URL-encoded id', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          deviceFlowId: 'flow with space',
          providerId: 'qwen-oauth',
          status: 'authorized',
          createdAt: 1_700_000_000_000,
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const res = await client.getDeviceFlow('flow with space');
      expect(res.status).toBe('authorized');
      // RFC 3986 / encodeURIComponent — `' '` → `%20`.
      // RFC 3986 / encodeURIComponent により、`' '`（空白）は `%20` にエンコードされる。
      expect(calls[0]?.url).toBe(
        'http://daemon/workspace/auth/device-flow/flow%20with%20space',
      );
      expect(calls[0]?.method).toBe('GET');
    });

    // 【補足】opts.signal を fetch まで転送するか。
    it('getDeviceFlow forwards opts.signal into fetch (fold-in 7 #6)', async () => {
      const ctrl = new AbortController();
      let observedSignal: AbortSignal | undefined;
      const fetchImpl = vi.fn(
        async (_input: RequestInfo | URL, init?: RequestInit) => {
          observedSignal = init?.signal ?? undefined;
          return jsonResponse(200, {
            deviceFlowId: 'flow-A',
            providerId: 'qwen-oauth',
            status: 'pending',
            createdAt: 1_700_000_000_000,
          });
        },
      ) as unknown as typeof globalThis.fetch;
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch: fetchImpl,
      });
      await client.getDeviceFlow('flow-A', { signal: ctrl.signal });
      // The fetched signal is COMPOSED with the per-request timeout
      // controller (composeAbortSignals), so we can't assert
      // identity. Instead verify that aborting the caller's signal
      // propagates to fetch's signal.
      //
      // 日本語
      // fetch に渡るシグナルはリクエスト単位のタイムアウト用コントローラーと合成されている（composeAbortSignals）ので、
      // 同一性は確認できない。代わりに、呼び出し側のシグナルを中断すると fetch のシグナルに伝わることを確認する。
      expect(observedSignal).toBeDefined();
      expect(observedSignal!.aborted).toBe(false);
      ctrl.abort(new Error('caller-cancel'));
      expect(observedSignal!.aborted).toBe(true);
    });

    // 【補足】存在しない / 破棄済みの ID の 404 を DaemonHttpError(404) にするか。
    it('getDeviceFlow throws DaemonHttpError(404) on missing/evicted id', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(404, {
          error: 'not found',
          code: 'device_flow_not_found',
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const err = await client
        .getDeviceFlow('nonexistent')
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(DaemonHttpError);
      expect((err as DaemonHttpError).status).toBe(404);
    });

    // 【補足】DELETE を送り、204 で resolve するか。
    it('cancelDeviceFlow DELETEs /workspace/auth/device-flow/:id and resolves on 204', async () => {
      const { fetch, calls } = recordingFetch(
        () =>
          new Response(null, {
            status: 204,
          }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.cancelDeviceFlow('flow-A', { clientId: 'sdk-Y' }),
      ).resolves.toBeUndefined();
      expect(calls[0]?.method).toBe('DELETE');
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('sdk-Y');
    });

    // 【補足】404 は冪等として握りつぶすか（closeSession と同じ契約）。
    it('cancelDeviceFlow swallows 404 idempotently (matches closeSession contract)', async () => {
      // Per `cancelDeviceFlow`'s JSDoc + the daemon's DELETE route:
      // both 204 (terminal-grace no-op) and 404 (unknown / evicted)
      // resolve to undefined so retries from a SDK that's lost track
      // are safe. Non-404/204 statuses are the only error envelope.
      //
      // 日本語
      // `cancelDeviceFlow` の JSDoc とデーモンの DELETE ルートより: 204（終了猶予中の no-op）も
      // 404（未知 / 破棄済み）も undefined で resolve するので、状態を見失った SDK からのリトライも安全。
      // エラー封筒になるのは 404 / 204 以外のステータスだけ。
      const { fetch } = recordingFetch(() =>
        jsonResponse(404, {
          error: 'not found',
          code: 'device_flow_not_found',
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(client.cancelDeviceFlow('nope')).resolves.toBeUndefined();
    });

    // 【補足】204 / 404 以外（例: 500）は DaemonHttpError にするか。
    it('cancelDeviceFlow throws DaemonHttpError on non-204/404 (e.g. 500)', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(500, { error: 'daemon exploded' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(client.cancelDeviceFlow('flow-A')).rejects.toBeInstanceOf(
        DaemonHttpError,
      );
    });

    // 【補足】認証状態を GET し、スナップショットを返すか。
    it('getAuthStatus GETs /workspace/auth/status and returns the snapshot', async () => {
      const snapshot = {
        v: 1 as const,
        workspaceCwd: '/work/bound',
        providers: [],
        pendingDeviceFlows: [],
        supportedDeviceFlowProviders: ['qwen-oauth' as const],
      };
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, snapshot),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const res = await client.getAuthStatus();
      expect(res).toEqual(snapshot);
      expect(calls[0]?.url).toBe('http://daemon/workspace/auth/status');
      expect(calls[0]?.method).toBe('GET');
    });

    // 【補足】`client.auth` は初回アクセス時に生成され、以後はキャッシュされる遅延（lazy）インスタンスか。
    it('client.auth is a lazy DaemonAuthFlow instance (constructed on first access, then cached)', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(200, { status: 'ok' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const a = client.auth;
      const b = client.auth;
      // Same instance on subsequent reads — singleton allocation.
      // 以降の読み取りでも同じインスタンス: シングルトンとして一度だけ割り当てる。
      expect(a).toBe(b);
    });
  });

  // 【補足】ワークスペース登録情報の永続化（並び順・メタデータ・表示名）のテスト。
  describe('workspace registration persistence', () => {
    // 【補足】共有ワークスペースの並び順を REST で読み書きし、失敗を伝えるか。
    it('reads and saves shared workspace order through REST and propagates failures', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { cwds: ['/b', '/a'] }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(client.getWorkspaceOrder()).resolves.toEqual({
        cwds: ['/b', '/a'],
      });
      await expect(client.setWorkspaceOrder(['/b', '/a'])).resolves.toEqual({
        cwds: ['/b', '/a'],
      });
      expect(calls.map((call) => [call.method, call.url, call.body])).toEqual([
        ['GET', 'http://daemon/workspace-order', null],
        [
          'POST',
          'http://daemon/workspace-order',
          JSON.stringify({ cwds: ['/b', '/a'] }),
        ],
      ]);
      const failed = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch: async () => jsonResponse(500, { error: 'disk full' }),
      });
      await expect(failed.setWorkspaceOrder(['/a'])).rejects.toBeInstanceOf(
        DaemonHttpError,
      );
    });

    // 【補足】ワークスペースのメタデータを直接 REST で更新・クリアするか。
    it('updates and clears workspace metadata through direct REST', async () => {
      const { fetch, calls } = recordingFetch((req) =>
        jsonResponse(200, {
          id: 'workspace-id',
          cwd: '/tmp/work space',
          ...(JSON.parse(req.body!)['displayName'] === null
            ? {}
            : { displayName: 'Payments' }),
          primary: false,
          trusted: true,
        }),
      );
      const transportFetch = vi.fn(async () =>
        jsonResponse(404, { error: 'transport route not mapped' }),
      );
      const transport: DaemonTransport = {
        type: 'acp-http',
        supportsReplay: true,
        connected: true,
        fetch: transportFetch,
        async *subscribeEvents() {},
        dispose() {},
      };
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetch,
        transport,
      });

      await expect(
        client.updateWorkspace('workspace/id', { displayName: 'Payments' }),
      ).resolves.toMatchObject({ displayName: 'Payments' });
      await expect(
        client.updateWorkspace('/tmp/work space', { displayName: null }),
      ).resolves.not.toHaveProperty('displayName');

      expect(calls.map((call) => [call.method, call.url, call.body])).toEqual([
        [
          'PATCH',
          'http://daemon/workspaces/workspace%2Fid',
          JSON.stringify({ displayName: 'Payments' }),
        ],
        [
          'PATCH',
          'http://daemon/workspaces/%2Ftmp%2Fwork%20space',
          JSON.stringify({ displayName: null }),
        ],
      ]);
      expect(transportFetch).not.toHaveBeenCalled();
    });

    // 【補足】永続化と表示名のオプションを転送するか。
    it('forwards persistence and display name options', async () => {
      const response = {
        id: 'workspace-id',
        cwd: '/work/secondary',
        displayName: 'Payments',
        primary: false,
        trusted: true,
        persisted: true,
      };
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(201, response),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.addWorkspace('/work/secondary', {
          persist: true,
          displayName: 'Payments',
        }),
      ).resolves.toEqual(response);
      expect(calls[0]?.url).toBe('http://daemon/workspaces');
      expect(calls[0]?.method).toBe('POST');
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        cwd: '/work/secondary',
        persist: true,
        displayName: 'Payments',
      });
    });

    // 【補足】既定では従来の一時的（ephemeral）登録のリクエスト形を保つか。
    it('keeps the existing ephemeral request shape by default', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(201, {
          id: 'workspace-id',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.addWorkspace('/work/secondary');
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        cwd: '/work/secondary',
      });
    });

    // 【補足】永続化を有効にせず表示名だけを転送するか。
    it('forwards a display name without enabling persistence', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(201, {
          id: 'workspace-id',
          cwd: '/work/secondary',
          displayName: 'Local workspace',
          primary: false,
          trusted: true,
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await client.addWorkspace('/work/secondary', {
        displayName: 'Local workspace',
      });
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        cwd: '/work/secondary',
        displayName: 'Local workspace',
      });
    });
  });

  // 【補足】ワークスペースのチャンネル（DingTalk 等の外部チャット連携）インスタンス管理のテスト。
  // CRUD・起動停止などのライフサイクル・ペアリング（利用者の承認）のルートを確認する。
  describe('workspace channel management', () => {
    const snapshot = {
      revision: 'r1',
      instances: {
        bot: {
          name: 'bot',
          config: { type: 'dingtalk', clientId: 'client-id' },
          secrets: { clientSecret: { present: true, source: 'literal' } },
          startsWithServe: false,
          runtime: { state: 'stopped' },
        },
      },
    };
    const mutation = { snapshot, instance: snapshot.instances.bot };

    // 【補足】主ワークスペースのエンコード済みルートで CRUD・ライフサイクル・ペアリングを行うか。
    it('uses encoded primary routes for CRUD, lifecycle, and pairing', async () => {
      const { fetch, calls } = recordingFetch((request) =>
        jsonResponse(
          200,
          request.url.endsWith('/pairing-requests')
            ? { requests: [] }
            : mutation,
        ),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await client.workspaceChannelTypes();
      await client.workspaceChannels({ clientId: 'reader' });
      await client.upsertWorkspaceChannel(
        'bot/name',
        {
          expectedRevision: 'r1',
          config: { type: 'dingtalk' },
        },
        { clientId: 'writer' },
      );
      await client.deleteWorkspaceChannel('bot/name', {
        expectedRevision: 'r1',
      });
      await client.setWorkspaceChannelStartup('bot/name', {
        expectedRevision: 'r1',
        enabled: true,
      });
      await client.startWorkspaceChannel('bot/name');
      await client.stopWorkspaceChannel('bot/name');
      await client.restartWorkspaceChannel('bot/name');
      await client.workspaceChannelPairingRequests('bot/name');
      await client.approveWorkspaceChannelPairing('bot/name', {
        code: 'ABCDEFGH',
      });
      await client.workspaceChannelPairingApprovals('bot/name');
      await client.revokeWorkspaceChannelPairingApproval('bot/name', {
        senderId: 'sender/1',
      });

      expect(calls.map(({ method, url }) => [method, url])).toEqual([
        ['GET', 'http://daemon/workspace/channel-types'],
        ['GET', 'http://daemon/workspace/channels'],
        ['PUT', 'http://daemon/workspace/channels/bot%2Fname'],
        ['DELETE', 'http://daemon/workspace/channels/bot%2Fname'],
        ['PUT', 'http://daemon/workspace/channels/bot%2Fname/startup'],
        ['POST', 'http://daemon/workspace/channels/bot%2Fname/start'],
        ['POST', 'http://daemon/workspace/channels/bot%2Fname/stop'],
        ['POST', 'http://daemon/workspace/channels/bot%2Fname/restart'],
        ['GET', 'http://daemon/workspace/channels/bot%2Fname/pairing-requests'],
        [
          'POST',
          'http://daemon/workspace/channels/bot%2Fname/pairing-requests/approve',
        ],
        [
          'GET',
          'http://daemon/workspace/channels/bot%2Fname/pairing-approvals',
        ],
        [
          'DELETE',
          'http://daemon/workspace/channels/bot%2Fname/pairing-approvals',
        ],
      ]);
      expect(calls[1]?.headers['x-qwen-client-id']).toBe('reader');
      expect(calls[2]?.headers['x-qwen-client-id']).toBe('writer');
      expect(JSON.parse(calls[11]!.body!)).toEqual({ senderId: 'sender/1' });
    });

    // 【補足】ワークスペース修飾の正確なルートを使うか。
    it('uses the exact qualified workspace routes', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, snapshot),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const workspace = client.workspaceByCwd('/tmp/work space');

      await workspace.workspaceChannelTypes();
      await workspace.workspaceChannels({ clientId: 'reader' });
      await workspace.startWorkspaceChannel('bot', { clientId: 'writer' });
      await workspace.upsertWorkspaceChannel('bot', {
        expectedRevision: 'r1',
        config: { type: 'dingtalk' },
      });
      await workspace.workspaceChannelPairingRequests('bot');
      await workspace.workspaceChannelPairingApprovals('bot');
      await workspace.revokeWorkspaceChannelPairingApproval('bot', {
        senderId: 'sender-1',
      });

      expect(calls.map(({ method, url }) => [method, url])).toEqual([
        ['GET', 'http://daemon/workspaces/%2Ftmp%2Fwork%20space/channel-types'],
        ['GET', 'http://daemon/workspaces/%2Ftmp%2Fwork%20space/channels'],
        [
          'POST',
          'http://daemon/workspaces/%2Ftmp%2Fwork%20space/channels/bot/start',
        ],
        ['PUT', 'http://daemon/workspaces/%2Ftmp%2Fwork%20space/channels/bot'],
        [
          'GET',
          'http://daemon/workspaces/%2Ftmp%2Fwork%20space/channels/bot/pairing-requests',
        ],
        [
          'GET',
          'http://daemon/workspaces/%2Ftmp%2Fwork%20space/channels/bot/pairing-approvals',
        ],
        [
          'DELETE',
          'http://daemon/workspaces/%2Ftmp%2Fwork%20space/channels/bot/pairing-approvals',
        ],
      ]);
      expect(calls[1]?.headers['x-qwen-client-id']).toBe('reader');
      expect(calls[2]?.headers['x-qwen-client-id']).toBe('writer');
      expect(JSON.parse(calls[6]!.body!)).toEqual({
        senderId: 'sender-1',
      });
    });

    // 【補足】グループのペアリング承認を取り消す際にグループ ID を送るか。
    it('sends a group ID when revoking a group pairing approval', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { revoked: 'group-1', senderIds: [], groupIds: [] }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await client.revokeWorkspaceChannelPairingApproval('bot', {
        groupId: 'group-1',
      });

      expect(JSON.parse(calls[0]!.body!)).toEqual({ groupId: 'group-1' });
    });

    // 【補足】チャンネルのイベントジャーナルを、名前ごとに 1 パラメータで要求するか。
    it('requests the Channel event journal with one parameter per name', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { events: [], truncated: false }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await client.workspaceChannelEvents({
        limit: 5,
        types: ['inbound', 'poll'],
        channels: ['bot', 'a,b'],
        since: '2026-11-02T00:00:00.000Z',
      });
      await client
        .workspaceByCwd('/tmp/work space')
        .workspaceChannelEvents({ channels: ['bot'] });

      expect(calls.map(({ method, url }) => [method, url])).toEqual([
        [
          'GET',
          'http://daemon/workspace/channels/events?limit=5&type=inbound%2Cpoll&channel=bot&channel=a%2Cb&since=2026-11-02T00%3A00%3A00.000Z',
        ],
        [
          'GET',
          'http://daemon/workspaces/%2Ftmp%2Fwork%20space/channels/events?channel=bot',
        ],
      ]);
    });
  });

  // 【補足】セッション内ワークフロータスクの操作（開始・停止など）のテスト。
  describe('sessionWorkflowTaskAction', () => {
    // 【補足】run-script 呼び出しの開始入力を送るか。
    it('sends the start input of a run-script call', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, {
          changed: true,
          status: 'running',
          taskId: 'wf_compiled1',
        }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await expect(
        client.sessionWorkflowTaskAction(
          's/1',
          'definition-7',
          'run-script',
          'client-9',
          {
            script: 'return 1',
            args: { question: 'which tables grew?' },
            sourceRef: { id: 'definition-7', revision: 'rev-3' },
          },
        ),
      ).resolves.toEqual({
        changed: true,
        status: 'running',
        taskId: 'wf_compiled1',
      });

      expect(calls[0]?.url).toBe(
        'http://daemon/session/s%2F1/tasks/definition-7/workflow-action',
      );
      expect(JSON.parse(calls[0]!.body!)).toEqual({
        action: 'run-script',
        script: 'return 1',
        args: { question: 'which tables grew?' },
        sourceRef: { id: 'definition-7', revision: 'rev-3' },
      });
      expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-9');
    });

    // A daemon that predates start input must see exactly the body it knows.
    // 開始入力より前の世代のデーモンには、それが知っているボディそのものを見せなければならない。
    // 【補足】開始入力が無ければ action だけを送るか。
    it('sends the action alone when there is no start input', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { changed: true, status: 'running' }),
      );
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

      await client.sessionWorkflowTaskAction('s-1', 'wf-1', 'rerun');
      await client.sessionWorkflowTaskAction(
        's-1',
        'deep-review',
        'run-saved',
        undefined,
        {},
      );

      expect(JSON.parse(calls[0]!.body!)).toEqual({ action: 'rerun' });
      expect(JSON.parse(calls[1]!.body!)).toEqual({ action: 'run-saved' });
    });
  });
});

// 【補足】ワークスペースランタイム停止のテスト。停止は実行中の処理を中断する破壊的操作なので、
// 確認トークン等を送り、失敗（503）してもリトライしないことが重要。
describe('workspace runtime stop', () => {
  // 【補足】選択したワークスペースを正確に使い、破壊的な POST を再試行しないか。
  it('uses the exact selected workspace and never retries a destructive POST', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { workspaces: [] }))
      .mockResolvedValueOnce(
        jsonResponse(503, { code: 'workspace_runtime_stop_in_progress' }),
      );
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      token: 'secret',
      fetch,
    });
    await client.runtimeStopOptions();
    const confirmation = {
      confirmInterruptions: true as const,
      expectedChannelId: 'child',
      expectedRuntimeEpoch: 1,
      expectedStopToken: 'receipt',
      expectedSessionIds: ['s1'],
    };
    await expect(
      client.workspaceById('workspace/id').stopRuntime(confirmation),
    ).rejects.toBeInstanceOf(DaemonHttpError);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(String(fetch.mock.calls[0][0])).toBe(
      'http://daemon/workspaces/runtime-stop-options',
    );
    expect(String(fetch.mock.calls[1][0])).toBe(
      'http://daemon/workspaces/workspace%2Fid/runtime/stop',
    );
    expect(fetch.mock.calls[1][1]).toMatchObject({
      method: 'POST',
      body: JSON.stringify(confirmation),
    });
  });
});

// 【補足】メッセージグループ（会話の一部）の削除のテスト。
describe('message group deletion', () => {
  // 【補足】所有者を意識した REST を使い、セッション ID をエンコードし、スナップショットとクライアント ID を送るか。
  it('uses owner-aware REST, encodes session ids, and sends snapshot and client identity', async () => {
    const { fetch, calls } = recordingFetch((req) =>
      req.method === 'GET'
        ? jsonResponse(200, {
            snapshot: 'v1',
            groups: [{ id: 'group', recordIds: ['group'] }],
          })
        : jsonResponse(200, {
            deletedGroupIds: ['group'],
            deletedPromptIds: ['prompt'],
          }),
    );
    const transportFetch = vi.fn();
    const transport: DaemonTransport = {
      type: 'acp-http',
      supportsReplay: true,
      connected: true,
      fetch: transportFetch,
      async *subscribeEvents() {},
      dispose() {},
    };
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      token: 'secret',
      fetch,
      transport,
    });
    await expect(client.getMessageGroups('with/slash')).resolves.toMatchObject({
      snapshot: 'v1',
    });
    await expect(
      client.deleteMessageGroups('with/slash', 'v1', ['group'], 'client-1'),
    ).resolves.toEqual({
      deletedGroupIds: ['group'],
      deletedPromptIds: ['prompt'],
    });
    expect(transportFetch).not.toHaveBeenCalled();
    expect(calls[0]!.url).toBe(
      'http://daemon/session/with%2Fslash/message-groups',
    );
    expect(calls[1]!.url).toBe(
      'http://daemon/session/with%2Fslash/messages/delete',
    );
    expect(calls[1]!.headers['x-qwen-client-id']).toBe('client-1');
    expect(JSON.parse(calls[1]!.body!)).toEqual({
      snapshot: 'v1',
      groupIds: ['group'],
    });
  });
});
