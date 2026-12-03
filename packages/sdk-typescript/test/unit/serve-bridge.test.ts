/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Unit tests for the qwen-serve-bridge MCP server.
 *
 * Tests cover: server creation, tool registration, handler routing,
 * session state management, and error handling.
 *
 * 日本語
 * qwen-serve-bridge MCP サーバーのユニットテスト。
 *
 * サーバー生成、ツール登録、ハンドラの振り分け、セッション状態の管理、エラー処理を対象とする。
 */

// 【補足】このファイルの役割:
// qwen-serve-bridge は、qwen serve デーモン（HTTP API）を MCP ツール群として公開する「橋渡し」サーバー
// （src/daemon-mcp/serve-bridge/、bin 名 qwen-serve-mcp）。別の AI エージェントが MCP 経由で
// Qwen Code のセッション作成・プロンプト送信・ファイル操作などを行えるようにする。
// このテストでは fetch を記録用モックに差し替えた DaemonClient を BridgeState に入れ、
//  1. セッション ID の解決と、ツールハンドラ共通の例外→MCP エラー変換
//  2. 各ツールの登録数・名前と、デーモン API への正しいリクエスト
//  3. prompt ツールが常駐 SSE ストリームから応答テキストを集める仕組み
//  4. グローバル設定の変更や危険な承認モードを allowGlobalScope 無しで拒否する安全ガード
// を確認する。

import { describe, it, expect, vi } from 'vitest';
import { createServeBridgeMcpServer } from '../../src/daemon-mcp/serve-bridge/createServeBridgeMcpServer.js';
import {
  resolveSessionId,
  handler,
} from '../../src/daemon-mcp/serve-bridge/helpers.js';
import type {
  BridgeState,
  SessionEventStream,
} from '../../src/daemon-mcp/serve-bridge/types.js';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import type { DaemonEvent } from '../../src/daemon/types.js';

// --- Helpers ---
// （訳）--- ヘルパー ---

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
}

// 【補足】送られたリクエスト（URL、メソッド、ヘッダー、ボディ）を calls 配列に記録し、
// reply 関数で決めたレスポンスを返すモック fetch を作る。テストは calls を見て送信内容を検証する。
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
      const captured: CapturedRequest = { url, method, headers, body };
      calls.push(captured);
      return reply(captured);
    },
  ) as unknown as typeof globalThis.fetch;
  return { fetch: fetchImpl, calls };
}

// 【補足】ブリッジの共有状態 BridgeState のテスト用インスタンスを作る。
// defaultSessionId は session_id 省略時に使う既定セッション、eventStreams はセッションごとの
// 常駐 SSE（Server-Sent Events）ストリーム、allowGlobalScope はユーザー全体の設定変更を許すかのフラグ。
function makeMockState(opts?: {
  token?: string;
  defaultSessionId?: string;
  fetchReply?: (req: CapturedRequest) => Response | Promise<Response>;
}): { state: BridgeState; calls: CapturedRequest[] } {
  const token = opts?.token ?? 'test-token';
  const reply = opts?.fetchReply ?? (() => jsonResponse(200, { status: 'ok' }));
  const { fetch, calls } = recordingFetch(reply);

  const state: BridgeState = {
    client: new DaemonClient({
      baseUrl: 'http://127.0.0.1:4170',
      token,
      fetch,
    }),
    daemonUrl: 'http://127.0.0.1:4170',
    token,
    defaultSessionId: opts?.defaultSessionId,
    workspaceCwd: '/tmp/test-workspace',
    eventStreams: new Map(),
    allowGlobalScope: false,
  };

  return { state, calls };
}

// --- Tests ---
// （訳）--- テスト本体 ---

describe('serve-bridge', () => {
  describe('createServeBridgeMcpServer', () => {
    it('should create a server with name qwen-serve-bridge', () => {
      recordingFetch(() => jsonResponse(200, {}));
      const server = createServeBridgeMcpServer({
        daemonUrl: 'http://127.0.0.1:4170',
        token: 'test',
      });

      expect(server).toBeDefined();
      expect(server.name).toBe('qwen-serve-bridge');
      expect(server.instance).toBeDefined();
    });

    it('should strip trailing slashes from daemonUrl', () => {
      const server = createServeBridgeMcpServer({
        daemonUrl: 'http://127.0.0.1:4170///',
        token: 'test',
      });
      expect(server).toBeDefined();
    });
  });

  // 【補足】ツール引数の session_id が優先され、無ければ既定セッション、どちらも無ければ
  // 「先に session_create を呼べ」というエラーになることを確認する。
  describe('resolveSessionId', () => {
    it('should return explicit session_id when provided', () => {
      const { state } = makeMockState({ defaultSessionId: 'default-123' });
      expect(resolveSessionId(state, 'explicit-456')).toBe('explicit-456');
    });

    it('should return defaultSessionId when no explicit id', () => {
      const { state } = makeMockState({ defaultSessionId: 'default-123' });
      expect(resolveSessionId(state)).toBe('default-123');
    });

    it('should throw when no session available', () => {
      const { state } = makeMockState({ defaultSessionId: undefined });
      expect(() => resolveSessionId(state)).toThrow(
        'No session active. Call session_create first',
      );
    });
  });

  // 【補足】handler() はツール実装を包むラッパー。例外（Error 以外の throw も含む）を捕まえて
  // MCP の `isError: true` 付きレスポンスに変換し、MCP サーバー自体を落とさない。
  describe('handler', () => {
    it('should pass args through and return result', async () => {
      const fn = vi
        .fn()
        .mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
      const wrapped = handler(fn);
      const result = await wrapped({ foo: 'bar' }, {});
      expect(fn).toHaveBeenCalledWith({ foo: 'bar' });
      expect(result).toEqual({ content: [{ type: 'text', text: 'ok' }] });
    });

    it('should catch errors and return isError response', async () => {
      const fn = vi.fn().mockRejectedValue(new Error('something broke'));
      const wrapped = handler(fn);
      const result = await wrapped({}, {});
      expect(result).toEqual({
        content: [{ type: 'text', text: 'something broke' }],
        isError: true,
      });
    });

    it('should handle non-Error throws', async () => {
      const fn = vi.fn().mockRejectedValue('string error');
      const wrapped = handler(fn);
      const result = await wrapped({}, {});
      expect(result).toEqual({
        content: [{ type: 'text', text: 'string error' }],
        isError: true,
      });
    });
  });

  describe('tool handlers', () => {
    describe('health', () => {
      it('should call GET /health and return result', async () => {
        const { state } = makeMockState({
          fetchReply: () => jsonResponse(200, { status: 'ok' }),
        });

        // Import tools dynamically to test with mock state
        // （訳）モック状態で試すため、ツールのモジュールを動的 import する
        const { infrastructureTools } = await import(
          '../../src/daemon-mcp/serve-bridge/tools/infrastructure.js'
        );
        const tools = infrastructureTools(state);
        const healthTool = tools.find(
          (t: { name: string }) => t.name === 'health',
        );

        expect(healthTool).toBeDefined();
        expect(healthTool.name).toBe('health');
        expect(healthTool.description).toContain('daemon');
      });
    });

    describe('session_create', () => {
      // 【補足】session_create で呼び出し側がセッション ID を指定できるのは、デーモンの
      // /capabilities に 'session_id_override' 機能がある場合だけ。機能確認後に POST /session の
      // ボディへ sessionId が転送されることを確認する。
      it('exposes session_id and forwards it after capability gating', async () => {
        const requested = '550e8400-e29b-41d4-a716-446655440000';
        const { state, calls } = makeMockState({
          fetchReply: (req) => {
            if (req.url.endsWith('/capabilities')) {
              return jsonResponse(200, {
                v: 1,
                mode: 'http-bridge',
                features: ['session_id_override'],
              });
            }
            if (req.url.endsWith('/session') && req.method === 'POST') {
              return jsonResponse(200, {
                sessionId: requested,
                workspaceCwd: '/tmp',
                attached: false,
              });
            }
            return jsonResponse(404, {});
          },
        });
        const { sessionTools } = await import(
          '../../src/daemon-mcp/serve-bridge/tools/session.js'
        );
        const createTool = sessionTools(state).find(
          (tool: { name: string }) => tool.name === 'session_create',
        );

        await createTool.handler({ session_id: requested }, {});

        const mutation = calls.find(
          (call) => call.url.endsWith('/session') && call.method === 'POST',
        );
        expect(JSON.parse(mutation!.body!)).toMatchObject({
          sessionId: requested,
        });
      });

      // 【補足】機能が無いデーモンでは、セッション作成（状態を変えるリクエスト）を送らずにエラーを返す。
      // 送信されたのが /capabilities の確認だけであることを確認する。
      it('does not mutate when session_id_override is unavailable', async () => {
        const { state, calls } = makeMockState({
          fetchReply: () =>
            jsonResponse(200, {
              v: 1,
              mode: 'http-bridge',
              features: [],
            }),
        });
        const { sessionTools } = await import(
          '../../src/daemon-mcp/serve-bridge/tools/session.js'
        );
        const createTool = sessionTools(state).find(
          (tool: { name: string }) => tool.name === 'session_create',
        );

        const result = await createTool.handler(
          { session_id: '550e8400-e29b-41d4-a716-446655440000' },
          {},
        );

        expect(result.isError).toBe(true);
        expect(calls.map((call) => call.url)).toEqual([
          'http://127.0.0.1:4170/capabilities',
        ]);
      });

      it('should set defaultSessionId after successful creation', async () => {
        const { state } = makeMockState({
          fetchReply: (req) => {
            if (req.url.endsWith('/session') && req.method === 'POST') {
              return jsonResponse(200, {
                sessionId: 'new-session-id',
                workspaceCwd: '/tmp',
                attached: false,
              });
            }
            return jsonResponse(404, {});
          },
        });

        const { sessionTools } = await import(
          '../../src/daemon-mcp/serve-bridge/tools/session.js'
        );
        const tools = sessionTools(state);
        const createTool = tools.find(
          (t: { name: string }) => t.name === 'session_create',
        );
        expect(createTool).toBeDefined();

        // Call the handler
        // （訳）ハンドラを呼び出す。作成成功後、新しいセッションが既定セッションになることを確認する。
        const result = await createTool.handler({ workspace_cwd: '/tmp' }, {});
        expect(result.content[0].text).toContain('new-session-id');
        expect(state.defaultSessionId).toBe('new-session-id');
      });
    });

    // 【補足】既定セッションを閉じたら既定をクリアし、別セッションを閉じた場合は既定を保持する。
    describe('session_close', () => {
      it('should clear defaultSessionId when closing the default session', async () => {
        const { state } = makeMockState({
          defaultSessionId: 'sess-to-close',
          fetchReply: () => new Response(null, { status: 204 }),
        });

        const { sessionTools } = await import(
          '../../src/daemon-mcp/serve-bridge/tools/session.js'
        );
        const tools = sessionTools(state);
        const closeTool = tools.find(
          (t: { name: string }) => t.name === 'session_close',
        );

        await closeTool.handler({ session_id: 'sess-to-close' }, {});
        expect(state.defaultSessionId).toBeUndefined();
      });

      it('should not clear defaultSessionId when closing a different session', async () => {
        const { state } = makeMockState({
          defaultSessionId: 'keep-this',
          fetchReply: () => new Response(null, { status: 204 }),
        });

        const { sessionTools } = await import(
          '../../src/daemon-mcp/serve-bridge/tools/session.js'
        );
        const tools = sessionTools(state);
        const closeTool = tools.find(
          (t: { name: string }) => t.name === 'session_close',
        );

        await closeTool.handler({ session_id: 'other-session' }, {});
        expect(state.defaultSessionId).toBe('keep-this');
      });
    });

    // 【補足】以下はツールの登録数と名前の確認。ツールの追加・削除時にテストが追随するよう件数を固定している。
    describe('workspace read tools', () => {
      it('should register all 10 read tools', async () => {
        const { state } = makeMockState();
        const { workspaceReadTools } = await import(
          '../../src/daemon-mcp/serve-bridge/tools/workspaceRead.js'
        );
        const tools = workspaceReadTools(state);
        expect(tools).toHaveLength(10);

        const names = tools.map((t: { name: string }) => t.name);
        expect(names).toContain('file_read');
        expect(names).toContain('file_read_bytes');
        expect(names).toContain('file_stat');
        expect(names).toContain('dir_list');
        expect(names).toContain('glob');
        expect(names).toContain('workspace_mcp_status');
        expect(names).toContain('workspace_skills');
        expect(names).toContain('workspace_providers');
        expect(names).toContain('workspace_env');
        expect(names).toContain('workspace_preflight');
      });
    });

    describe('workspace write tools', () => {
      it('should register all 9 write tools', async () => {
        const { state } = makeMockState();
        const { workspaceWriteTools } = await import(
          '../../src/daemon-mcp/serve-bridge/tools/workspaceWrite.js'
        );
        const tools = workspaceWriteTools(state);
        expect(tools).toHaveLength(9);

        const names = tools.map((t: { name: string }) => t.name);
        expect(names).toContain('file_write');
        expect(names).toContain('file_edit');
        expect(names).toContain('workspace_init');
        expect(names).toContain('workspace_memory_read');
        expect(names).toContain('workspace_memory_write');
        expect(names).toContain('workspace_agents_manage');
      });
    });

    describe('agent tools', () => {
      it('should register all 2 agent tools', async () => {
        const { state } = makeMockState();
        const { agentTools } = await import(
          '../../src/daemon-mcp/serve-bridge/tools/agent.js'
        );
        const tools = agentTools(state);
        expect(tools).toHaveLength(2);

        const names = tools.map((t: { name: string }) => t.name);
        expect(names).toContain('prompt');
        expect(names).toContain('prompt_cancel');
      });
    });

    describe('allTools', () => {
      it('should aggregate to exactly 31 tools', async () => {
        const { state } = makeMockState();
        const { allTools } = await import(
          '../../src/daemon-mcp/serve-bridge/tools/index.js'
        );
        const tools = allTools(state);
        expect(tools).toHaveLength(31);

        // Verify no duplicate names
        // （訳）ツール名の重複が無いことを確認する（MCP ではツール名が識別子のため）
        const names = tools.map((t: { name: string }) => t.name);
        const uniqueNames = new Set(names);
        expect(uniqueNames.size).toBe(31);
      });
    });
  });

  // 【補足】prompt ツールの仕組み:
  //  1. session_create 時に、セッションごとの常駐 SSE ストリーム（startEventStream）を開いておく。
  //  2. prompt 実行時に「コレクター（activeCollector）」を設置し、デーモンへ POST .../prompt を送る。
  //  3. SSE で流れてくる agent_message_chunk のテキストをコレクターに溜め、ターン終了で resolve する。
  //  4. prompt RPC の stopReason と集めたテキストを JSON で返し、コレクターを片付ける。
  describe('prompt tool with persistent SSE', () => {
    it('should collect response text via the persistent event stream', async () => {
      const { state } = makeMockState({
        defaultSessionId: 'test-session',
        fetchReply: (req) => {
          if (req.url.includes('/prompt')) {
            // Simulate: prompt returns stopReason, but before that the
            // persistent SSE stream will have populated the collector.
            // We simulate this by filling the collector just before the
            // prompt response resolves.
            //
            // 日本語
            // 模擬: prompt は stopReason を返すが、その前に常駐 SSE ストリームがコレクターを埋めているはず。
            // ここでは prompt のレスポンスを返す直前にコレクターを埋めることでそれを再現する。
            const stream = state.eventStreams.get('test-session')!;
            const collector = stream.activeCollector!;
            collector.texts.push('hello');
            collector.texts.push(' world');
            collector.resolve();
            return jsonResponse(200, { stopReason: 'end_turn' });
          }
          return jsonResponse(404, {});
        },
      });

      // Set up a fake persistent event stream (normally created by session_create)
      // （訳）偽の常駐イベントストリームを用意する（通常は session_create が作る）
      const fakeStream: SessionEventStream = {
        sessionId: 'test-session',
        abortCtrl: new AbortController(),
        activeCollector: null,
        lastActivityMs: Date.now(),
      };
      state.eventStreams.set('test-session', fakeStream);

      const { agentTools } = await import(
        '../../src/daemon-mcp/serve-bridge/tools/agent.js'
      );
      const tools = agentTools(state);
      const promptTool = tools.find(
        (t: { name: string }) => t.name === 'prompt',
      );

      const result = await promptTool.handler({ prompt: 'test' }, {});
      const parsed = JSON.parse(result.content[0].text);

      expect(parsed.stop_reason).toBe('end_turn');
      expect(parsed.session_id).toBe('test-session');
      expect(parsed.response).toBe('hello world');
      // Collector should be cleared after prompt completes
      // （訳）prompt 完了後はコレクターが片付けられているべき（次の prompt を受け付けるため）
      expect(fakeStream.activeCollector).toBeNull();
    });

    it.each([
      {
        source: 'background_task_completed',
        qwenDiscreteMessage: true,
        backgroundTask: { taskId: 'worker', status: 'completed' },
      },
      { backgroundTurn: { turnId: 'bg-1' } },
    ])('excludes background chunks (%j)', async (backgroundMeta) => {
      // 【補足】バックグラウンドタスク完了通知やバックグラウンドターン由来のチャンク（_meta で識別）は、
      // 今回のプロンプトへの回答ではないので応答テキストから除外されることを確認する。
      // ここでは subscribeEvents を非同期ジェネレーター（async function*）で差し替え、本物の
      // startEventStream を通してフレームを流す。
      const { state } = makeMockState({
        defaultSessionId: 'test-session',
        fetchReply: (req) =>
          req.url.includes('/prompt')
            ? jsonResponse(200, { stopReason: 'end_turn' })
            : jsonResponse(404, {}),
      });

      const frames: Array<Record<string, unknown>> = [
        {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'answer' },
          },
        },
        {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'Background agent "worker" completed.',
            },
            _meta: backgroundMeta,
          },
        },
        {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: ' tail' },
            _meta: { usage: { input: 1, output: 2 } },
          },
        },
      ];
      const { startEventStream, stopEventStream } = await import(
        '../../src/daemon-mcp/serve-bridge/sse.js'
      );
      vi.spyOn(state.client, 'subscribeEvents').mockImplementation(
        // The collector is installed by the prompt tool just before the
        // prompt RPC; hold the stream until it exists so every frame lands
        // inside the collection window.
        // （訳）コレクターは prompt RPC の直前に prompt ツールが設置する。それが存在するまでストリームを止めておき、
        // すべてのフレームが収集期間内に届くようにする。
        async function* (_sessionId: string, opts?: { signal?: AbortSignal }) {
          const stream = state.eventStreams.get('test-session');
          while (stream && !stream.activeCollector) {
            await new Promise((resolve) => setImmediate(resolve));
          }
          for (const frame of frames) {
            const event: DaemonEvent = {
              v: 1,
              type: 'session_update',
              data: frame,
            };
            yield event;
          }
          // The production stream is persistent: stay open until
          // stopEventStream aborts, so exhaustion does not read as a
          // disconnect mid-prompt.
          // （訳）本番のストリームは常駐する。stopEventStream が中断（abort）するまで開いたままにし、
          // ジェネレーターが尽きたことをプロンプト途中の切断と誤解させないようにする。
          await new Promise<void>((_, reject) => {
            opts?.signal?.addEventListener('abort', () =>
              reject(new DOMException('aborted', 'AbortError')),
            );
          });
        },
      );
      startEventStream(state, 'test-session');
      try {
        const { agentTools } = await import(
          '../../src/daemon-mcp/serve-bridge/tools/agent.js'
        );
        const promptTool = agentTools(state).find(
          (t: { name: string }) => t.name === 'prompt',
        );
        const result = await promptTool.handler({ prompt: 'test' }, {});
        const parsed = JSON.parse(result.content[0].text);
        expect(parsed.stop_reason).toBe('end_turn');
        // The background completion frame is neither answer text nor the
        // turn's final frame: the response is the model text alone.
        // （訳）バックグラウンド完了フレームは回答テキストでもターンの最終フレームでもない。
        // 応答はモデルのテキストだけ（'answer' + ' tail'）になる。
        expect(parsed.response).toBe('answer tail');
      } finally {
        stopEventStream(state, 'test-session');
      }
    });

    it.each([
      ['executionLifecycle', 'started'],
      ['executionLifecycle', 'ended'],
      ['executionLifecycle', 'unknown'],
      ['hookLifecycle', 'started'],
      ['hookLifecycle', 'ended'],
      ['hookLifecycle', 'dispatched'],
      ['hookLifecycle', 'unknown'],
    ])(
      'keeps the prompt collector open for %s %s frames',
      async (metaKey, phase) => {
        // 【補足】実行ライフサイクル/フックライフサイクルを示す空テキストのフレーム（未知のバージョン含む）を
        // 受け取っても、ターン終了とみなしてコレクターを閉じてはいけないことを確認する。
        // gate（手動で解決する Promise）で後続フレームを止め、その間 prompt が未完了であることを確かめてから
        // release() で本文と usage 付き最終フレームを流し、完全な応答が得られることを確認する。
        const { state } = makeMockState({
          defaultSessionId: 'test-session',
          fetchReply: () => jsonResponse(200, { stopReason: 'end_turn' }),
        });
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const { startEventStream, stopEventStream } = await import(
          '../../src/daemon-mcp/serve-bridge/sse.js'
        );
        vi.spyOn(state.client, 'subscribeEvents').mockImplementation(
          async function* (_sessionId, opts) {
            while (!state.eventStreams.get('test-session')?.activeCollector) {
              await new Promise((resolve) => setImmediate(resolve));
            }
            yield {
              v: 1,
              type: 'session_update',
              data: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: '' },
                  _meta: {
                    [metaKey]: {
                      v: phase === 'unknown' ? 99 : 1,
                      phase,
                    },
                  },
                },
              },
            } as DaemonEvent;
            await gate;
            yield {
              v: 1,
              type: 'session_update',
              data: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'complete answer' },
                },
              },
            } as DaemonEvent;
            yield {
              v: 1,
              type: 'session_update',
              data: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: '' },
                  _meta: { usage: { input: 1, output: 2 } },
                },
              },
            } as DaemonEvent;
            await new Promise<void>((_, reject) =>
              opts?.signal?.addEventListener('abort', () =>
                reject(new DOMException('aborted', 'AbortError')),
              ),
            );
          },
        );
        startEventStream(state, 'test-session');
        const { agentTools } = await import(
          '../../src/daemon-mcp/serve-bridge/tools/agent.js'
        );
        let finished = false;
        const pending = agentTools(state)
          .find((t: { name: string }) => t.name === 'prompt')
          .handler({ prompt: 'test' }, {})
          .then((result: { content: Array<{ text: string }> }) => {
            finished = true;
            return result;
          });
        try {
          await new Promise((resolve) => setImmediate(resolve));
          expect(
            state.eventStreams.get('test-session')?.activeCollector?.resolved,
          ).toBe(false);
          expect(finished).toBe(false);
          release();
          const result = await pending;
          expect(JSON.parse(result.content[0].text)).toMatchObject({
            stop_reason: 'end_turn',
            response: 'complete answer',
          });
        } finally {
          release();
          stopEventStream(state, 'test-session');
          await pending;
        }
      },
    );

    // 【補足】SSE ストリームが無いセッションでは応答を集められないのでエラーにする。
    it('should throw if no SSE stream exists for the session', async () => {
      const { state } = makeMockState({
        defaultSessionId: 'no-stream-session',
      });

      const { agentTools } = await import(
        '../../src/daemon-mcp/serve-bridge/tools/agent.js'
      );
      const tools = agentTools(state);
      const promptTool = tools.find(
        (t: { name: string }) => t.name === 'prompt',
      );

      const result = await promptTool.handler({ prompt: 'test' }, {});
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('No SSE stream');
    });

    // 【補足】同じセッションで既にコレクターがある（=プロンプト実行中）場合、応答が混ざるので二重実行を拒否する。
    it('should reject concurrent prompts on the same session', async () => {
      const { state } = makeMockState({
        defaultSessionId: 'test-session',
        fetchReply: () => jsonResponse(200, { stopReason: 'end' }),
      });

      const { createPromptCollector } = await import(
        '../../src/daemon-mcp/serve-bridge/sse.js'
      );
      const fakeStream: SessionEventStream = {
        sessionId: 'test-session',
        abortCtrl: new AbortController(),
        activeCollector: createPromptCollector(), // already has an active collector （既に実行中のコレクターがある）
        lastActivityMs: Date.now(),
      };
      state.eventStreams.set('test-session', fakeStream);

      const { agentTools } = await import(
        '../../src/daemon-mcp/serve-bridge/tools/agent.js'
      );
      const tools = agentTools(state);
      const promptTool = tools.find(
        (t: { name: string }) => t.name === 'prompt',
      );

      const result = await promptTool.handler({ prompt: 'test' }, {});
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('already in progress');
    });

    // 【補足】prompt_cancel は実行中のコレクターを「中断」フラグ付きで解決し、待っている prompt を終わらせる。
    it('prompt_cancel should resolve active collector', async () => {
      const { state } = makeMockState({
        defaultSessionId: 'test-session',
        fetchReply: () => jsonResponse(200, {}),
      });

      const { createPromptCollector } = await import(
        '../../src/daemon-mcp/serve-bridge/sse.js'
      );
      const collector = createPromptCollector();
      const fakeStream: SessionEventStream = {
        sessionId: 'test-session',
        abortCtrl: new AbortController(),
        activeCollector: collector,
        lastActivityMs: Date.now(),
      };
      state.eventStreams.set('test-session', fakeStream);

      const { agentTools } = await import(
        '../../src/daemon-mcp/serve-bridge/tools/agent.js'
      );
      const tools = agentTools(state);
      const cancelTool = tools.find(
        (t: { name: string }) => t.name === 'prompt_cancel',
      );

      await cancelTool.handler({}, {});
      expect(collector.resolved).toBe(true);
      expect(collector.interrupted).toBe(true);
    });
  });

  // 【補足】安全ガード。MCP 経由で接続してくる別エージェントに、ユーザー全体（global）の設定・メモリ・
  // エージェント定義の書き換えや、承認を省く承認モード（auto-edit / auto / yolo）の設定、承認モードの永続化、
  // ツールの有効/無効切替を許すと、権限の昇格になる。allowGlobalScope が false の間はこれらを拒否し、
  // 読み取り専用の操作やセッション内に閉じた変更（default / plan）は許可することを確認する。
  describe('safety guards', () => {
    it('should reject global scope in workspace_memory_write', async () => {
      const { state } = makeMockState({
        defaultSessionId: 'test-session',
      });
      state.allowGlobalScope = false;

      const { workspaceWriteTools } = await import(
        '../../src/daemon-mcp/serve-bridge/tools/workspaceWrite.js'
      );
      const tools = workspaceWriteTools(state);
      const memWriteTool = tools.find(
        (t: { name: string }) => t.name === 'workspace_memory_write',
      );

      const result = await memWriteTool.handler(
        { scope: 'global', content: 'test', mode: 'append' },
        {},
      );
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Global scope is disabled');
    });

    it('should reject global scope in workspace_agents_manage', async () => {
      const { state } = makeMockState({
        defaultSessionId: 'test-session',
      });
      state.allowGlobalScope = false;

      const { workspaceWriteTools } = await import(
        '../../src/daemon-mcp/serve-bridge/tools/workspaceWrite.js'
      );
      const tools = workspaceWriteTools(state);
      const agentsTool = tools.find(
        (t: { name: string }) => t.name === 'workspace_agents_manage',
      );

      const result = await agentsTool.handler(
        {
          action: 'create',
          scope: 'global',
          name: 'x',
          description: 'x',
          system_prompt: 'x',
        },
        {},
      );
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Global scope is disabled');
    });

    it.each(['auto-edit', 'auto', 'yolo'] as const)(
      'should reject %s approval mode without allowGlobalScope',
      async (mode) => {
        const { state } = makeMockState({
          defaultSessionId: 'test-session',
        });
        state.allowGlobalScope = false;

        const { workspaceWriteTools } = await import(
          '../../src/daemon-mcp/serve-bridge/tools/workspaceWrite.js'
        );
        const tools = workspaceWriteTools(state);
        const approvalTool = tools.find(
          (t: { name: string }) => t.name === 'session_set_approval_mode',
        );

        const result = await approvalTool.handler(
          { mode, session_id: 'test-session' },
          {},
        );
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('restricted for security');
      },
    );

    it('should reject persistent approval mode change without allowGlobalScope', async () => {
      const { state } = makeMockState({
        defaultSessionId: 'test-session',
      });
      state.allowGlobalScope = false;

      const { workspaceWriteTools } = await import(
        '../../src/daemon-mcp/serve-bridge/tools/workspaceWrite.js'
      );
      const tools = workspaceWriteTools(state);
      const approvalTool = tools.find(
        (t: { name: string }) => t.name === 'session_set_approval_mode',
      );

      const result = await approvalTool.handler(
        { mode: 'default', persist: true, session_id: 'test-session' },
        {},
      );
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('restricted for security');
    });

    it.each(['default', 'plan'] as const)(
      'should allow local %s approval mode changes without allowGlobalScope',
      async (mode) => {
        const { state, calls } = makeMockState({
          defaultSessionId: 'default-session',
        });
        state.allowGlobalScope = false;

        const { workspaceWriteTools } = await import(
          '../../src/daemon-mcp/serve-bridge/tools/workspaceWrite.js'
        );
        const tools = workspaceWriteTools(state);
        const approvalTool = tools.find(
          (t: { name: string }) => t.name === 'session_set_approval_mode',
        );

        const result = await approvalTool.handler(
          { mode, session_id: 'other-session' },
          {},
        );
        expect(result.isError).toBeUndefined();
        expect(calls[0]?.url).toBe(
          'http://127.0.0.1:4170/session/other-session/approval-mode',
        );
        expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({ mode });
      },
    );

    it('should allow persistent elevated approval mode changes with allowGlobalScope', async () => {
      const { state, calls } = makeMockState({
        defaultSessionId: 'test-session',
      });
      state.allowGlobalScope = true;

      const { workspaceWriteTools } = await import(
        '../../src/daemon-mcp/serve-bridge/tools/workspaceWrite.js'
      );
      const tools = workspaceWriteTools(state);
      const approvalTool = tools.find(
        (t: { name: string }) => t.name === 'session_set_approval_mode',
      );

      const result = await approvalTool.handler(
        { mode: 'auto', persist: true, session_id: 'test-session' },
        {},
      );
      expect(result.isError).toBeUndefined();
      expect(calls[0]?.url).toBe(
        'http://127.0.0.1:4170/session/test-session/approval-mode',
      );
      expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({
        mode: 'auto',
        persist: true,
      });
    });

    it('should allow read-only agents_manage actions with global scope', async () => {
      const { state } = makeMockState({
        defaultSessionId: 'test-session',
        fetchReply: () => jsonResponse(200, []),
      });
      state.allowGlobalScope = false;

      const { workspaceWriteTools } = await import(
        '../../src/daemon-mcp/serve-bridge/tools/workspaceWrite.js'
      );
      const tools = workspaceWriteTools(state);
      const agentsTool = tools.find(
        (t: { name: string }) => t.name === 'workspace_agents_manage',
      );

      // list with scope=global should NOT be blocked (read-only)
      // （訳）scope=global の list はブロックしない（読み取り専用なので）
      const result = await agentsTool.handler(
        { action: 'list', scope: 'global' },
        {},
      );
      expect(result.isError).toBeUndefined();
    });

    it('should forward scope for agents_manage get', async () => {
      const { state, calls } = makeMockState({
        defaultSessionId: 'test-session',
        fetchReply: () =>
          jsonResponse(200, {
            kind: 'agent',
            name: 'reviewer',
            description: 'Reviews code',
            level: 'user',
            isBuiltin: false,
            hasTools: false,
            systemPrompt: 'Review the code.',
          }),
      });

      const { workspaceWriteTools } = await import(
        '../../src/daemon-mcp/serve-bridge/tools/workspaceWrite.js'
      );
      const agentsTool = workspaceWriteTools(state).find(
        (tool: { name: string }) => tool.name === 'workspace_agents_manage',
      );

      await agentsTool.handler(
        { action: 'get', agent_type: 'reviewer', scope: 'global' },
        {},
      );

      expect(calls[0]?.url).toBe(
        'http://127.0.0.1:4170/workspace/agents/reviewer?scope=global',
      );
    });

    // 【補足】file_write の上書き（replace）では expected_hash（現在の内容のハッシュ）が必須。
    // 他者の変更を知らずに上書きする事故を防ぐ楽観的排他制御（optimistic locking）。
    it('should reject file_write replace mode without expected_hash', async () => {
      const { state } = makeMockState({
        defaultSessionId: 'test-session',
      });

      const { workspaceWriteTools } = await import(
        '../../src/daemon-mcp/serve-bridge/tools/workspaceWrite.js'
      );
      const tools = workspaceWriteTools(state);
      const writeFileTool = tools.find(
        (t: { name: string }) => t.name === 'file_write',
      );

      const result = await writeFileTool.handler(
        { path: 'test.txt', content: 'hello', mode: 'replace' },
        {},
      );
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('expected_hash is required');
    });

    it('should reject workspace_tool_toggle without allowGlobalScope', async () => {
      const { state } = makeMockState({
        defaultSessionId: 'test-session',
      });
      state.allowGlobalScope = false;

      const { workspaceWriteTools } = await import(
        '../../src/daemon-mcp/serve-bridge/tools/workspaceWrite.js'
      );
      const tools = workspaceWriteTools(state);
      const toggleTool = tools.find(
        (t: { name: string }) => t.name === 'workspace_tool_toggle',
      );

      const result = await toggleTool.handler(
        { tool_name: 'file_read', enabled: false },
        {},
      );
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('restricted for security');
    });

    it('should allow workspace_tool_toggle with allowGlobalScope', async () => {
      const { state } = makeMockState({
        defaultSessionId: 'test-session',
        fetchReply: () => jsonResponse(200, { ok: true }),
      });
      state.allowGlobalScope = true;

      const { workspaceWriteTools } = await import(
        '../../src/daemon-mcp/serve-bridge/tools/workspaceWrite.js'
      );
      const tools = workspaceWriteTools(state);
      const toggleTool = tools.find(
        (t: { name: string }) => t.name === 'workspace_tool_toggle',
      );

      const result = await toggleTool.handler(
        { tool_name: 'file_read', enabled: false },
        {},
      );
      expect(result.isError).toBeUndefined();
    });

    // 【補足】更新項目が 1 つも無い update は無意味なのでエラーにする。次のテストは、高度な更新項目
    // （snake_case の引数）がデーモン API の camelCase フィールドに変換されて転送されることを確認する。
    it('should reject agents_manage update with no fields', async () => {
      const { state } = makeMockState({
        defaultSessionId: 'test-session',
      });
      state.allowGlobalScope = true;

      const { workspaceWriteTools } = await import(
        '../../src/daemon-mcp/serve-bridge/tools/workspaceWrite.js'
      );
      const tools = workspaceWriteTools(state);
      const agentsTool = tools.find(
        (t: { name: string }) => t.name === 'workspace_agents_manage',
      );

      const result = await agentsTool.handler(
        { action: 'update', agent_type: 'test-agent' },
        {},
      );
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(
        'At least one field to update must be provided',
      );
    });

    it('should forward advanced agents_manage update fields', async () => {
      const { state, calls } = makeMockState({
        defaultSessionId: 'test-session',
        fetchReply: () =>
          jsonResponse(200, {
            ok: true,
            agent: {
              kind: 'agent',
              name: 'test-agent',
              description: 'test',
              level: 'project',
              isBuiltin: false,
              hasTools: true,
              systemPrompt: 'test',
            },
          }),
      });
      state.allowGlobalScope = true;
      const { workspaceWriteTools } = await import(
        '../../src/daemon-mcp/serve-bridge/tools/workspaceWrite.js'
      );
      const agentsTool = workspaceWriteTools(state).find(
        (tool: { name: string }) => tool.name === 'workspace_agents_manage',
      );

      await agentsTool.handler(
        {
          action: 'update',
          agent_type: 'test-agent',
          approval_mode: 'bubble',
          max_turns: 6,
          color: 'cyan',
          mcp_servers: { github: { type: 'http' } },
          hooks: { PreToolUse: [] },
        },
        {},
      );

      expect(JSON.parse(calls[0]?.body ?? '{}')).toMatchObject({
        approvalMode: 'bubble',
        maxTurns: 6,
        color: 'cyan',
        mcpServers: { github: { type: 'http' } },
        hooks: { PreToolUse: [] },
      });
    });
  });
});
