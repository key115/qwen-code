// 【補足】このファイルの役割: managed-client-files-bridge.ts の ManagedClientFilesBridge のテスト。
// Managed モード（Java 製の managed-agent コントロールプレーン経由）では WebSocket が無いため、
// ブラウザは次の HTTP だけでローカルフォルダ連携（client files bridge）を行う:
//   1. POST /client-files/register  … 登録。サーバーは「世代番号（generation）」付きのバインディングを作る
//   2. GET  /client-files/status    … バインディングの状態・所有者（connectionId）の確認（ポーリング）
//   3. GET  /client-files/requests/stream … SSE（Server-Sent Events）の下り経路。JSON-RPC リクエストが届く
//   4. POST /client-files/responses … ブラウザ側 MCP サーバーの応答を返す
//   5. POST /client-files/unregister … 登録解除
// ここでは node:http で本物の HTTP サーバー（startPeer = 台本どおり動く偽コントロールプレーン）を立て、
// ブリッジに本物の fetch で通信させる。PeerOptions で異常系（別タブによる乗っ取り、SSE 切断、
// サイズ超過、TTL 切れなど）を再現し、ブリッジの状態遷移（connecting/connected/failed/stopped）を検証する。
// 呼び出し元: useManagedLocalFilesBridge.ts（React フック）がこのブリッジを生成する。
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ManagedClientFilesBridge } from './managed-client-files-bridge.js';
import type { JsonRpcRequest, JsonRpcResponse } from './mcp-server.js';

// 【補足】テストから偽コントロールプレーンを観察・操作するためのハンドル。
interface Peer {
  server: Server;
  baseUrl: string;
  registered: Array<Record<string, unknown>>;
  unregistered: Array<Record<string, unknown>>;
  responses: Array<Record<string, unknown>>;
  /** How many times the SSE downlink was opened. （SSE の下り経路が開かれた回数） */
  streamOpens: number;
  /** Resolves once the browser posts its first response. （ブラウザが最初の応答を POST した時点で解決される Promise） */
  firstResponse: Promise<Record<string, unknown>>;
  /** Push one JSON-RPC request down the SSE downlink. （SSE 下り経路に JSON-RPC リクエストを 1 件流す） */
  push(requestId: string, payload: JsonRpcRequest): void;
}

// 【補足】偽コントロールプレーンの振る舞いを変えるオプション。各テストが異常系を作るのに使う。
interface PeerOptions {
  /** A binding left active by an earlier load, before register runs. （register 前から残っている、以前の読み込みによる有効なバインディング） */
  initialGeneration?: number;
  /** The generation register creates (defaults to 1). （register が作る世代番号（既定 1）） */
  registerGeneration?: number;
  /** Answer the stream route with this status instead of opening SSE. （SSE を開かずにこのステータスで stream ルートに応答する） */
  streamStatus?: number;
  /** End the SSE response cleanly right after opening it (idle timeout). （SSE 応答を開いた直後に正常終了させる（アイドルタイムアウトの再現）） */
  endStream?: boolean;
  /** Force the binding's connection identity to this value, simulating a
   * concurrent tab that replaced this bridge's registration.
   *
   * 日本語
   * バインディングの接続 ID をこの値に強制する。別タブがこのブリッジの登録を
   * 置き換えた状況を再現する。 */
  hijackConnectionId?: string;
  /** Override only the connection identity the STATUS route reports, while the
   * register reply still names this bridge. Simulates a concurrent tab that
   * replaces the binding after register settled, so only the poll-time identity
   * fence (not the reply-time one) can catch it.
   *
   * 日本語
   * STATUS ルートが返す接続 ID だけを上書きする（register の応答はこのブリッジを指したまま）。
   * register 完了後に別タブがバインディングを置き換えた状況を再現し、
   * 応答時ではなくポーリング時の ID チェック（フェンス）だけが検出できるようにする。 */
  statusConnectionId?: string;
  /** Refuse any /responses POST whose responseJson exceeds this many bytes with
   * 400 client_files_payload_too_large, mirroring the relay's requirePayloadSize.
   *
   * 日本語
   * responseJson がこのバイト数を超える /responses POST を 400 client_files_payload_too_large で拒否する。
   * 中継側（Java）の requirePayloadSize を模したもの。 */
  payloadBound?: number;
  /** Refuse every /responses POST with this status + code (production envelope),
   * e.g. a 409 identity-fence refusal, to exercise the non-payload failure path.
   *
   * 日本語
   * すべての /responses POST をこのステータス + code（本番と同じ形式）で拒否する。
   * 例: 409 の ID フェンス拒否。サイズ超過以外の失敗経路を試すため。 */
  responseRefusal?: { status: number; code: string };
  /** Answer the reopen status probe with 500 this many times (after the first
   * downlink has opened) before succeeding, to exercise the transient-probe
   * retry instead of a permanent end.
   *
   * 日本語
   * 最初の下り経路が開いた後の再接続時ステータス確認に、この回数だけ 500 を返してから成功させる。
   * 一時的な失敗で恒久終了せず再試行することを検証するため。 */
  reopenProbeFailures?: number;
}

// 【補足】偽コントロールプレーンを 127.0.0.1 の空きポート（listen(0)）で起動する。
// URL の末尾でルートを判定し、受け取ったリクエストを配列に記録する。
function startPeer(opts: PeerOptions = {}): Promise<Peer> {
  const registered: Array<Record<string, unknown>> = [];
  const unregistered: Array<Record<string, unknown>> = [];
  const responses: Array<Record<string, unknown>> = [];
  const peerState = { streamOpens: 0 };
  let reopenProbeFailuresRemaining = opts.reopenProbeFailures ?? 0;
  let resolveFirst: (value: Record<string, unknown>) => void;
  const firstResponse = new Promise<Record<string, unknown>>((resolve) => {
    resolveFirst = resolve;
  });
  let streamRes: import('node:http').ServerResponse | undefined;
  // Like the real control plane: register creates the binding, then blocks
  // on the Harness discovery that the browser drain must answer.
  // 本物のコントロールプレーンと同様に、register はバインディングを作った後、
  // ブラウザの drain（下り経路の処理）が答えるべき Harness の探索（discovery）完了まで応答をブロックする。
  // 【補足】registerDone は最初の /responses 受信で解決される。異常系オプション指定時は待たずに返す。
  let binding:
    | { generation: number; state: string; connectionId?: string }
    | undefined =
    opts.initialGeneration !== undefined
      ? { generation: opts.initialGeneration, state: 'active' }
      : undefined;
  const registerGeneration = opts.registerGeneration ?? 1;
  let resolveRegister: (() => void) | undefined;
  const registerDone = new Promise<void>((resolve) => {
    resolveRegister = resolve;
  });
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', async () => {
      const parsed = body ? (JSON.parse(body) as Record<string, unknown>) : {};
      const path = req.url ?? '';
      if (path.endsWith('/client-files/register')) {
        registered.push(parsed);
        const connectionId =
          opts.hijackConnectionId ??
          (parsed.connectionId as string | undefined);
        binding = {
          generation: registerGeneration,
          state: 'active',
          connectionId,
        };
        if (
          opts.streamStatus === undefined &&
          opts.hijackConnectionId === undefined &&
          opts.statusConnectionId === undefined
        )
          await registerDone;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            generation: registerGeneration,
            toolCount: 1,
            connectionId,
          }),
        );
        return;
      }
      if (path.endsWith('/client-files/status')) {
        // Transient reopen-probe failures: only after the first downlink has
        // opened, so the initial binding poll is unaffected.
        // 再接続時ステータス確認の一時的失敗: 最初の下り経路が開いた後だけ発生させ、
        // 初回のバインディング確認ポーリングには影響させない。
        if (peerState.streamOpens >= 1 && reopenProbeFailuresRemaining > 0) {
          reopenProbeFailuresRemaining -= 1;
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({ error: { code: 'transient_probe_failure' } }),
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (!binding) {
          res.end('');
          return;
        }
        // Mirror the server's ownership gate: the live generation/identity is
        // echoed only to a caller that proves it already knows the identity.
        // statusConnectionId simulates a concurrent tab having replaced the
        // binding, so the reported identity differs from the caller's.
        //
        // 日本語
        // サーバーの所有者チェックを模す: 有効な世代番号/ID は、その ID を既に知っていると
        // 証明した呼び出し元にだけ返す。statusConnectionId は別タブがバインディングを置き換えた
        // 状況を再現し、報告される ID が呼び出し元のものと異なるようにする。
        const liveConnectionId =
          opts.statusConnectionId !== undefined
            ? opts.statusConnectionId
            : binding.connectionId;
        const owned =
          parsed.connectionId !== undefined &&
          parsed.connectionId === liveConnectionId;
        res.end(
          JSON.stringify(
            owned
              ? {
                  generation: binding.generation,
                  state: binding.state,
                  connectionId: liveConnectionId,
                  owned: true,
                }
              : { state: binding.state, owned: false },
          ),
        );
        return;
      }
      if (path.endsWith('/client-files/unregister')) {
        unregistered.push(parsed);
        // A stale teardown (connection identity no longer current) is a no-op.
        // 古い解除要求（接続 ID がもう最新ではない）は何もしない。
        const stale =
          binding !== undefined &&
          parsed.connectionId !== undefined &&
          parsed.connectionId !== binding.connectionId;
        if (binding && !stale) binding.state = 'closed';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ registered: false }));
        return;
      }
      if (path.endsWith('/client-files/requests/stream')) {
        peerState.streamOpens += 1;
        if (opts.streamStatus !== undefined) {
          res.writeHead(opts.streamStatus, {
            'Content-Type': 'application/json',
          });
          res.end(JSON.stringify({ code: 'client_files_generation_conflict' }));
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-store',
        });
        res.write(': open\n\n');
        streamRes = res;
        // End only the first downlink cleanly; a reopen stays open so the
        // reconnect can be observed and exercised.
        // 正常終了させるのは最初の下り経路だけ。再接続後は開いたままにし、再接続を観察・検証できるようにする。
        if (opts.endStream && peerState.streamOpens === 1) res.end();
        return;
      }
      if (path.endsWith('/client-files/responses')) {
        responses.push(parsed);
        resolveFirst(parsed);
        resolveRegister?.();
        if (opts.responseRefusal) {
          res.writeHead(opts.responseRefusal.status, {
            'Content-Type': 'application/json',
          });
          res.end(
            JSON.stringify({ error: { code: opts.responseRefusal.code } }),
          );
          return;
        }
        const responseJson = parsed.responseJson as string | undefined;
        if (
          opts.payloadBound !== undefined &&
          responseJson !== undefined &&
          // The relay bounds UTF-8 bytes, not UTF-16 code units; a multi-byte
          // payload must be measured the same way here or the fake under-counts.
          // 中継側は UTF-16 のコード単位ではなく UTF-8 のバイト数で制限する。マルチバイトの
          // 内容は同じ方法で測らないと、この偽物は少なく数えてしまう。
          Buffer.byteLength(responseJson, 'utf8') > opts.payloadBound
        ) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          // The production envelope: ApiExceptionHandler wraps the code as
          // {error:{code}}, so the committed case pins the real wire shape.
          // 本番の形式: ApiExceptionHandler は code を {error:{code}} で包むので、
          // このテストケースで実際の通信上の形を固定する。
          res.end(
            JSON.stringify({
              error: { code: 'client_files_payload_too_large' },
            }),
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ settled: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${port}/api/agent/web-shell/v1`,
        registered,
        unregistered,
        responses,
        get streamOpens() {
          return peerState.streamOpens;
        },
        firstResponse,
        // 【補足】SSE の 1 イベント（event: request / data: ...）を書き込む。空行 \n\n がイベントの区切り。
        push(requestId, payload) {
          streamRes?.write(
            `event: request\ndata: ${JSON.stringify({
              requestId,
              payloadJson: JSON.stringify(payload),
            })}\n\n`,
          );
        },
      });
    });
  });
}

describe('ManagedClientFilesBridge', () => {
  const peers: Peer[] = [];
  const bridges: ManagedClientFilesBridge[] = [];

  // 【補足】各テスト後にブリッジを切断し、HTTP サーバーを閉じる（SSE の接続も強制切断）。
  // splice(0) は配列を空にしつつ中身を取り出すイディオム。
  afterEach(async () => {
    await Promise.all(bridges.splice(0).map((bridge) => bridge.disconnect()));
    await Promise.all(
      peers.splice(0).map(
        (peer) =>
          new Promise<void>((resolve) => {
            peer.server.close(() => resolve());
            peer.server.closeAllConnections();
          }),
      ),
    );
  });

  async function peer(opts: PeerOptions = {}) {
    const created = await startPeer(opts);
    peers.push(created);
    return created;
  }

  function bridge(
    peer: Peer,
    server: {
      handle: (m: JsonRpcRequest) => Promise<JsonRpcResponse | undefined>;
    },
  ) {
    const created = new ManagedClientFilesBridge({
      baseUrl: peer.baseUrl,
      sessionId: 'session-1',
      server,
      fetch: (url, init) => fetch(url, init),
    });
    bridges.push(created);
    return created;
  }

  it('registers, answers a downlink request, and posts the response', async () => {
    const p = await peer();
    const handled: JsonRpcRequest[] = [];
    const b = bridge(p, {
      async handle(message) {
        handled.push(message);
        return {
          jsonrpc: '2.0',
          id: message.id ?? null,
          result: { tools: [] },
        };
      },
    });
    void b.connect();
    await vi.waitFor(() => expect(p.registered.length).toBe(1));
    p.push('7', { jsonrpc: '2.0', id: '7', method: 'tools/list' });
    const response = await p.firstResponse;
    expect(response.rpcRequestId).toBe('7');
    expect(response.generation).toBe(1);
    expect(JSON.parse(response.responseJson as string)).toMatchObject({
      id: '7',
      result: { tools: [] },
    });
    expect(handled[0].method).toBe('tools/list');
    await vi.waitFor(() =>
      expect(b.getState()).toMatchObject({ phase: 'connected', generation: 1 }),
    );
  });

  // 【補足】crypto.randomUUID は安全なコンテキスト（HTTPS/localhost）でしか使えない。
  // 一時的に undefined にしても、代替実装で UUID v4 形式の connectionId を生成できることを確認する。
  it('registers a connection id without crypto.randomUUID (non-secure context)', async () => {
    const cryptoObject = globalThis.crypto;
    const descriptor = Object.getOwnPropertyDescriptor(
      cryptoObject,
      'randomUUID',
    );
    Object.defineProperty(cryptoObject, 'randomUUID', {
      value: undefined,
      configurable: true,
    });
    try {
      const p = await peer();
      const b = bridge(p, {
        async handle() {
          return undefined;
        },
      });
      void b.connect();
      await vi.waitFor(() => expect(p.registered.length).toBe(1));
      expect(p.registered[0]!.connectionId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
    } finally {
      if (descriptor) {
        Object.defineProperty(cryptoObject, 'randomUUID', descriptor);
      } else {
        delete (cryptoObject as { randomUUID?: unknown }).randomUUID;
      }
    }
  });

  // 【補足】通知（id なし）には MCP サーバーが応答しないので、ブリッジは errorCode だけを返して
  // 中継側の待ちを解放する。
  it('reports a notification as offline without a response payload', async () => {
    const p = await peer();
    const b = bridge(p, {
      async handle() {
        return undefined;
      },
    });
    void b.connect();
    await vi.waitFor(() => expect(p.registered.length).toBe(1));
    p.push('n-1', { jsonrpc: '2.0', method: 'notifications/initialized' });
    const response = await p.firstResponse;
    expect(response.rpcRequestId).toBe('n-1');
    expect(response.errorCode).toBe('client_files_offline');
    expect(response.responseJson).toBeUndefined();
  });

  it('disconnect unregisters and stops the bridge', async () => {
    const p = await peer();
    const b = bridge(p, {
      async handle() {
        return undefined;
      },
    });
    void b.connect();
    await vi.waitFor(() => expect(p.registered.length).toBe(1));
    await b.disconnect();
    expect(p.unregistered.length).toBe(1);
    expect(b.getState().phase).toBe('stopped');
  });

  it('surfaces a register refusal as a failed state', async () => {
    const p = await peer();
    p.server.removeAllListeners('request');
    p.server.on('request', (_req, res) => {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'client_files_disabled' }));
    });
    const b = bridge(p, {
      async handle() {
        return undefined;
      },
    });
    await b.connect();
    expect(b.getState()).toMatchObject({ phase: 'failed' });
  });

  // 【補足】以前の読み込みで残った世代 1 ではなく、今回の register が作った世代 2 を採用すること。
  it('adopts the generation register creates, not a stale active binding', async () => {
    const p = await peer({ initialGeneration: 1, registerGeneration: 2 });
    const b = bridge(p, {
      async handle(message) {
        return {
          jsonrpc: '2.0',
          id: message.id ?? null,
          result: { tools: [] },
        };
      },
    });
    void b.connect();
    await vi.waitFor(() => expect(p.registered.length).toBe(1));
    p.push('7', { jsonrpc: '2.0', id: '7', method: 'tools/list' });
    const response = await p.firstResponse;
    expect(response.generation).toBe(2);
    await vi.waitFor(() =>
      expect(b.getState()).toMatchObject({ phase: 'connected', generation: 2 }),
    );
  });

  // 【補足】SSE がアイドルタイムアウトで正常終了しても、バインディングが有効なら再接続すること。
  it('reopens the downlink after a clean end while the binding is active', async () => {
    const p = await peer({ endStream: true });
    const b = bridge(p, {
      async handle(message) {
        return {
          jsonrpc: '2.0',
          id: message.id ?? null,
          result: { tools: [] },
        };
      },
    });
    void b.connect();
    await vi.waitFor(() => expect(p.streamOpens).toBeGreaterThanOrEqual(2));
    p.push('7', { jsonrpc: '2.0', id: '7', method: 'tools/list' });
    const response = await p.firstResponse;
    expect(response.rpcRequestId).toBe('7');
    await vi.waitFor(() =>
      expect(b.getState()).toMatchObject({ phase: 'connected', generation: 1 }),
    );
  });

  it('a transient reopen-probe failure retries instead of ending the bridge', async () => {
    // The first downlink ends cleanly and the reopen probe answers 500 once
    // before succeeding. The server keeps the binding active, so the bridge
    // must retry and reopen, not permanently fail on the transient blip.
    // Treating every non-2xx probe as a lost binding turns this red.
    //
    // 日本語
    // 最初の下り経路が正常終了し、再接続時のステータス確認が 1 回だけ 500 を返してから成功する。
    // サーバーはバインディングを有効なままにしているので、ブリッジは一時的な不調で恒久失敗せず、
    // 再試行して再接続しなければならない。2xx 以外をすべて「バインディング喪失」と扱うとこのテストは失敗する。
    const p = await peer({ endStream: true, reopenProbeFailures: 1 });
    const b = bridge(p, {
      async handle(message) {
        return {
          jsonrpc: '2.0',
          id: message.id ?? null,
          result: { tools: [] },
        };
      },
    });
    void b.connect();
    await vi.waitFor(() => expect(p.streamOpens).toBeGreaterThanOrEqual(2));
    p.push('7', { jsonrpc: '2.0', id: '7', method: 'tools/list' });
    const response = await p.firstResponse;
    expect(response.rpcRequestId).toBe('7');
    await vi.waitFor(() =>
      expect(b.getState()).toMatchObject({ phase: 'connected', generation: 1 }),
    );
  });

  // 【補足】SSE が即座に 409 で拒否されても、未処理の Promise 拒否（unhandled rejection）にならず failed になること。
  it('handles a fast stream refusal without an unhandled rejection', async () => {
    const p = await peer({ streamStatus: 409 });
    const b = bridge(p, {
      async handle() {
        return undefined;
      },
    });
    await b.connect();
    expect(b.getState()).toMatchObject({ phase: 'failed' });
  });

  it('does not serve a concurrent tab that replaced its registration', async () => {
    // The binding ends up carrying another tab's connection identity; this
    // bridge must fail rather than drain that tab's requests onto its own
    // directory handle.
    // バインディングが別タブの接続 ID を持つことになる。このブリッジはそのタブ宛てのリクエストを
    // 自分のフォルダで処理せず、失敗しなければならない。
    const p = await peer({ hijackConnectionId: 'other-tab' });
    const handled: JsonRpcRequest[] = [];
    const b = bridge(p, {
      async handle(message) {
        handled.push(message);
        return { jsonrpc: '2.0', id: message.id ?? null, result: {} };
      },
    });
    await b.connect();
    expect(b.getState()).toMatchObject({ phase: 'failed' });
    expect(handled).toEqual([]);
    expect(p.responses).toEqual([]);
    // The poll-time identity fence must refuse the hijacked binding before any
    // downlink opens; the reply-time check alone would also land on `failed`
    // with empty lists, so only the stream count separates the two paths.
    // ポーリング時の ID フェンスは、下り経路を開く前に乗っ取られたバインディングを拒否しなければならない。
    // 応答時のチェックだけでも結果は failed・空リストになるので、2 つの経路を区別できるのは stream の回数だけ。
    expect(p.streamOpens).toBe(0);
  });

  it('the poll-time identity fence refuses a binding replaced after register settled', async () => {
    // The register reply names this bridge, so the reply-time fence passes; but
    // the status poll reports another tab's identity. Only the poll-time
    // connectionId clause in waitForBinding can refuse it. Deleting that clause
    // lets the bridge adopt the foreign generation and open a downlink, so this
    // case (failed + zero stream opens) turns red.
    //
    // 日本語
    // register の応答はこのブリッジを指すので応答時フェンスは通過するが、ステータス確認は別タブの ID を返す。
    // これを拒否できるのは waitForBinding のポーリング時 connectionId 条件だけ。その条件を消すと、
    // ブリッジは他人の世代を採用して下り経路を開いてしまい、このケース（failed かつ stream 0 回）は失敗する。
    const p = await peer({ statusConnectionId: 'other-tab' });
    const handled: JsonRpcRequest[] = [];
    const b = bridge(p, {
      async handle(message) {
        handled.push(message);
        return { jsonrpc: '2.0', id: message.id ?? null, result: {} };
      },
    });
    await b.connect();
    expect(b.getState()).toMatchObject({ phase: 'failed' });
    expect(handled).toEqual([]);
    expect(p.responses).toEqual([]);
    expect(p.streamOpens).toBe(0);
  });

  it('a payload-too-large answer is not silently dropped', async () => {
    // The relay refuses the oversized answer with 400 payload_too_large; the
    // bridge must deliver a small isError result (so the model can page with
    // offset/limit) instead of letting the request expire at its TTL while the
    // panel stays connected. Removing the !posted.ok branch leaves a single
    // refused POST and turns this red.
    //
    // 日本語
    // 中継側は大きすぎる応答を 400 payload_too_large で拒否する。ブリッジは小さな isError 結果を届けて
    // （モデルが offset/limit で分割して読めるように）、パネルが接続中のままリクエストが TTL 切れで
    // 失効するのを防がなければならない。!posted.ok の分岐を消すと拒否された POST が 1 回だけになり失敗する。
    const p = await peer({ payloadBound: 61_440 });
    const b = bridge(p, {
      async handle(message) {
        return {
          jsonrpc: '2.0',
          id: message.id ?? null,
          result: { content: [{ type: 'text', text: 'x'.repeat(200_000) }] },
        };
      },
    });
    void b.connect();
    await vi.waitFor(() => expect(p.registered.length).toBe(1));
    p.push('r1', {
      jsonrpc: '2.0',
      id: 'r1',
      method: 'tools/call',
      params: { name: 'read_file', arguments: { path: 'big.txt' } },
    });
    // The oversized answer is refused; the bridge must re-post a small isError
    // result rather than drop it silently (a single refused POST = red).
    // 大きすぎる応答は拒否される。ブリッジは黙って捨てず、小さな isError 結果を再送しなければならない
    // （拒否された POST が 1 回だけなら失敗）。
    await vi.waitFor(() =>
      expect(p.responses.length).toBeGreaterThanOrEqual(2),
    );
    const bounded = JSON.parse(p.responses[1].responseJson as string) as {
      result?: { isError?: boolean };
    };
    expect(bounded.result?.isError).toBe(true);
  });

  it('a non-payload refused answer surfaces as failed and unregisters', async () => {
    // A 409 identity-fence refusal (not payload_too_large) must be thrown so the
    // bridge enters failed and releases the registration, not stay connected.
    // Replacing the other-refusal throw with a silent return turns this red.
    // 409 の ID フェンス拒否（payload_too_large ではない）は例外として扱い、ブリッジを failed にして
    // 登録を解放しなければならない（接続中のままにしない）。その throw を黙った return に変えると失敗する。
    const p = await peer({
      responseRefusal: {
        status: 409,
        code: 'client_files_generation_conflict',
      },
    });
    const b = bridge(p, {
      async handle(message) {
        return {
          jsonrpc: '2.0',
          id: message.id ?? null,
          result: { content: [{ type: 'text', text: 'ok' }] },
        };
      },
    });
    void b.connect();
    await vi.waitFor(() => expect(p.registered.length).toBe(1));
    p.push('r1', {
      jsonrpc: '2.0',
      id: 'r1',
      method: 'tools/call',
      params: { name: 'read_file', arguments: { path: 'a.txt' } },
    });
    await vi.waitFor(() =>
      expect(b.getState()).toMatchObject({ phase: 'failed' }),
    );
    await vi.waitFor(() =>
      expect(p.unregistered.length).toBeGreaterThanOrEqual(1),
    );
  });

  it('a TTL-settled answer (request_not_found) keeps the registration healthy', async () => {
    // A slow tool call can outlive its request TTL: the relay then refuses the
    // answer with 404 request_not_found. That is not a lost binding — the
    // registration is healthy, so the bridge must stay connected and not
    // unregister. Treating every non-2xx as fatal (the pre-fix behavior) turns
    // this red.
    //
    // 日本語
    // 遅いツール呼び出しはリクエストの TTL（有効期限）を超えることがあり、そのとき中継側は応答を
    // 404 request_not_found で拒否する。これはバインディング喪失ではなく登録は健全なので、ブリッジは
    // 接続を維持し登録解除してはならない。2xx 以外をすべて致命的と扱う（修正前の挙動）と失敗する。
    const p = await peer({
      responseRefusal: {
        status: 404,
        code: 'client_files_request_not_found',
      },
    });
    const b = bridge(p, {
      async handle(message) {
        return { jsonrpc: '2.0', id: message.id ?? null, result: {} };
      },
    });
    void b.connect();
    await vi.waitFor(() => expect(p.registered.length).toBe(1));
    // Answer the discovery so register settles; its answer is refused as
    // TTL-settled but must not tear the registration down.
    // 探索に答えて register を完了させる。その応答は TTL 切れとして拒否されるが、登録を壊してはならない。
    p.push('d1', { jsonrpc: '2.0', id: 'd1', method: 'tools/list' });
    await vi.waitFor(() =>
      expect(b.getState()).toMatchObject({ phase: 'connected' }),
    );
    p.push('r1', {
      jsonrpc: '2.0',
      id: 'r1',
      method: 'tools/call',
      params: { name: 'read_file', arguments: { path: 'a.txt' } },
    });
    // The discovery answer and the tool-call answer are both refused as
    // TTL-settled; neither may tear the registration down.
    // 探索の応答もツール呼び出しの応答も TTL 切れとして拒否されるが、どちらも登録を壊してはならない。
    await vi.waitFor(() =>
      expect(p.responses.length).toBeGreaterThanOrEqual(2),
    );
    expect(b.getState()).toMatchObject({ phase: 'connected' });
    expect(p.unregistered.length).toBe(0);
  });

  it('disconnect during a pending register ends stopped, not failed', async () => {
    const p = await peer();
    const phases: string[] = [];
    const b = bridge(p, {
      async handle() {
        return undefined;
      },
    });
    b.onState((state) => phases.push(state.phase));
    void b.connect();
    // The binding is created and the drain opens, but discovery is never
    // answered, so connect parks awaiting the register promise. Disconnect
    // aborts it: an abort is a clean stop, not a failure.
    // バインディングは作られ drain も開くが、探索には答えないので connect は register の Promise 待ちで止まる。
    // disconnect はそれを中断（abort）する。中断は正常停止であり、失敗ではない。
    await vi.waitFor(() => expect(p.streamOpens).toBeGreaterThanOrEqual(1));
    await b.disconnect();
    expect(phases).not.toContain('failed');
    expect(phases[phases.length - 1]).toBe('stopped');
    expect(b.getState().phase).toBe('stopped');
  });

  it('unregisters the owned binding when the downlink fails after register', async () => {
    const p = await peer({ streamStatus: 409 });
    const b = bridge(p, {
      async handle() {
        return undefined;
      },
    });
    await b.connect();
    expect(b.getState()).toMatchObject({ phase: 'failed' });
    // The register created a live binding; the failure exit must release it
    // exactly once, fenced by this connection's identity.
    // register は有効なバインディングを作った。失敗時の終了処理は、この接続の ID 付きで
    // ちょうど 1 回だけそれを解放しなければならない。
    expect(p.unregistered.length).toBe(1);
    expect(p.unregistered[0].sessionId).toBe('session-1');
    expect(p.unregistered[0].connectionId).toBeTypeOf('string');
  });
});
