/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The client side of `qwen serve`'s reverse tool channel: dial `/acp`, ACP
 * `initialize`, `mcp_register { server, sessionId }`, then answer the daemon's
 * `mcp_message` frames.
 *
 * It follows the Web Shell local-files bridge
 * (`packages/web-shell/client/local-files/bridge-client.ts`), whose retry rules
 * were measured, with one deliberate difference: a dropped connection ends the
 * relay instead of reconnecting, so control of this computer never resumes
 * without a fresh approval on it.
 *
 * 日本語
 * `qwen serve` の逆方向ツールチャネル（reverse tool channel）のクライアント側。`/acp` に接続し、
 * ACP の `initialize`、`mcp_register { server, sessionId }` を送ってから、デーモンが送ってくる
 * `mcp_message` フレームに応答する。
 *
 * Web Shell のローカルファイルブリッジ（`packages/web-shell/client/local-files/bridge-client.ts`）に
 * 倣っている（そのリトライ規則は実測に基づく）。ただし意図的な違いが 1 つある: 接続が切れたら
 * 再接続せずにリレーを終了する。これにより、このコンピューターの操作権が、手元での新たな承認なしに
 * 復活することは決してない。
 *
 * 【補足】このファイルの役割: AcpRelay クラスがデーモンとの WebSocket セッションの状態機械を担う。
 * 受信した MCP リクエスト（mcp_message の payload）は options.rpc（mcp-child-relay.ts の
 * McpChildRelay）に渡され、node_repl 子プロセスの応答を mcp_message として返す。
 * runtime.ts の runRelay() で生成・実行される。ACP（Agent Client Protocol）は JSON-RPC ベースのプロトコル。
 */

import { DESKTOP_RELAY_SERVER_NAME } from './constants.js';
import { errorReply, type JsonRpcMessage } from './mcp-child-relay.js';

// 【補足】接続先ワークスペースの指定。kind='id' はワークスペース ID、'cwd' は作業ディレクトリで指定する。
export interface WorkspaceSelector {
  kind: 'id' | 'cwd';
  value: string;
}

// 【補足】WebSocket 実装を抽象化したインターフェース群。本番は runtime.ts の openWsSocket()、
// テスト（acp-relay.test.ts）では偽のソケットを注入する。
export interface RelaySocketHandlers {
  open(): void;
  message(data: string): void;
  close(code: number, reason: string): void;
}

export interface RelaySocket {
  send(data: string): void;
  close(): void;
}

export type OpenRelaySocket = (
  url: string,
  headers: Record<string, string>,
  handlers: RelaySocketHandlers,
) => RelaySocket;

export type AcpRelayPhase = 'connecting' | 'registering' | 'connected';

// 【補足】リレーの終了理由。stopped=自分から停止、closed=接続確立後に正常クローズ、
// failed=接続/初期化/登録の失敗や異常クローズ（code に機械可読な理由）。
export type AcpRelayEnd =
  | { reason: 'stopped' }
  | { reason: 'closed'; detail: string }
  | { reason: 'failed'; code: string; message: string };

export interface AcpRelayOptions {
  daemonUrl: string;
  sessionId: string;
  token?: string;
  workspace?: WorkspaceSelector;
  clientVersion: string;
  rpc: { handle(message: unknown): Promise<JsonRpcMessage | undefined> };
  openSocket: OpenRelaySocket;
  onPhase?: (phase: AcpRelayPhase) => void;
  serverName?: string;
  maxRegisterAttempts?: number;
  initializeTimeoutMs?: number;
  registerTimeoutMs?: number;
}

// 【補足】ACP initialize リクエストの固定 ID。応答フレームをこの ID で識別する。
const INITIALIZE_ID = 'desktop-relay-acp-initialize';
const DEFAULTS = {
  maxRegisterAttempts: 6,
  initializeTimeoutMs: 15_000,
  registerTimeoutMs: 30_000,
};

// 【補足】daemonUrl のパス部分を末尾 `/` 付きのディレクトリとして扱い、その下に path を連結する
// （例: https://h/base + 'acp' → https://h/base/acp）。
function relativeTo(daemonUrl: string, path: string): URL {
  const base = new URL(daemonUrl);
  return new URL(path, `${base.origin}${base.pathname.replace(/\/?$/, '/')}`);
}

/**
 * Same shape as the Web Shell's `buildAcpWsUrl`: the bare `/acp` upgrade binds
 * the primary workspace, and a secondary session needs the qualified route.
 *
 * 日本語
 * Web Shell の `buildAcpWsUrl` と同じ形。修飾なしの `/acp` へのアップグレードはプライマリ
 * ワークスペースに結び付き、セカンダリのセッションには修飾付きのルート
 * （`workspaces/<値>/acp`）が必要。http(s) は ws(s) に置き換える。
 */
export function buildAcpUrl(
  daemonUrl: string,
  workspace?: WorkspaceSelector,
): string {
  const url = relativeTo(
    daemonUrl,
    workspace === undefined
      ? 'acp'
      : `workspaces/${encodeURIComponent(workspace.value)}/acp`,
  );
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

interface InboundFrame {
  type?: unknown;
  id?: unknown;
  server?: unknown;
  payload?: unknown;
  code?: unknown;
  message?: unknown;
  result?: unknown;
  error?: unknown;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorText(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return String(error);
}

// 【補足】状態遷移: connecting（ソケット接続中 → initialize 送信）→ registering（mcp_register 送信、
// 応答待ち）→ connected（mcp_message に応答）。どの段階でも finish() で終了し、run() の Promise が解決する。
export class AcpRelay {
  private readonly options: AcpRelayOptions;
  private readonly serverName: string;
  private socket: RelaySocket | undefined;
  private phase: AcpRelayPhase = 'connecting';
  private registerAttempts = 0;
  private registerRetryInFlight = false;
  private initializeTimer: ReturnType<typeof setTimeout> | undefined;
  private registerTimer: ReturnType<typeof setTimeout> | undefined;
  private ended: AcpRelayEnd | undefined;
  private resolveEnd: ((end: AcpRelayEnd) => void) | undefined;

  constructor(options: AcpRelayOptions) {
    this.options = options;
    this.serverName = options.serverName ?? DESKTOP_RELAY_SERVER_NAME;
  }

  /** Connects, and resolves once the relay has ended with the reason. （接続し、リレーが終了したらその理由で resolve する） */
  run(): Promise<AcpRelayEnd> {
    return new Promise((resolve) => {
      this.resolveEnd = resolve;
      this.setPhase('connecting');
      // A non-browser client may send the bearer as a plain header; the
      // daemon's cross-site check only applies to requests with an Origin.
      // ブラウザ以外のクライアントは Bearer トークンを通常のヘッダーとして送ってよい。
      // デーモンのクロスサイトチェックは Origin 付きのリクエストにしか適用されない。
      const headers: Record<string, string> = {};
      if (this.options.token) {
        headers['authorization'] = `Bearer ${this.options.token}`;
      }
      try {
        this.socket = this.options.openSocket(
          buildAcpUrl(this.options.daemonUrl, this.options.workspace),
          headers,
          {
            open: () => this.sendInitialize(),
            message: (data) => void this.onMessage(data),
            // 【補足】connected 到達後に 1000（正常）/1001（離脱）で閉じた場合だけ closed、
            // それ以外（接続前のクローズや異常コード）は failed として扱う。
            close: (code, reason) =>
              this.finish(
                this.phase !== 'connected' || (code !== 1000 && code !== 1001)
                  ? {
                      reason: 'failed',
                      code: 'connection_failed',
                      message: reason || `code ${code}`,
                    }
                  : { reason: 'closed', detail: reason || `code ${code}` },
              ),
          },
        );
      } catch (error) {
        this.finish({
          reason: 'failed',
          code: 'socket_open_failed',
          message: describe(error),
        });
      }
    });
  }

  /** Withdraws the tools from the session and closes the connection. （セッションからツールを取り下げ、接続を閉じる） */
  stop(): void {
    if (this.ended !== undefined) return;
    this.send({ type: 'mcp_unregister', server: this.serverName });
    this.finish({ reason: 'stopped' });
  }

  private setPhase(phase: AcpRelayPhase): void {
    this.phase = phase;
    this.options.onPhase?.(phase);
  }

  private sendInitialize(): void {
    if (this.ended !== undefined) return;
    this.send({
      jsonrpc: '2.0',
      id: INITIALIZE_ID,
      method: 'initialize',
      params: {
        clientInfo: {
          name: 'qwen-desktop-relay',
          version: this.options.clientVersion,
        },
      },
    });
    // The daemon closes an uninitialized socket after 30 s; give up first so
    // the reason is ours rather than a bare close.
    // デーモンは初期化されないソケットを 30 秒後に閉じる。その前にこちらから諦めることで、
    // 単なるクローズではなく自分たちの理由（initialize_timeout）で終了できる。
    this.initializeTimer = setTimeout(() => {
      this.initializeTimer = undefined;
      this.finish({
        reason: 'failed',
        code: 'initialize_timeout',
        message: 'the daemon did not answer ACP initialize',
      });
    }, this.options.initializeTimeoutMs ?? DEFAULTS.initializeTimeoutMs);
  }

  // 【補足】mcp_register を送り、registerTimeoutMs 以内に mcp_registered が来なければ再試行する。
  private sendRegister(): void {
    if (this.registerTimer) clearTimeout(this.registerTimer);
    this.registerAttempts += 1;
    this.setPhase('registering');
    this.send({
      type: 'mcp_register',
      server: this.serverName,
      sessionId: this.options.sessionId,
    });
    this.registerTimer = setTimeout(() => {
      this.registerTimer = undefined;
      void this.retryRegister('register timeout');
    }, this.options.registerTimeoutMs ?? DEFAULTS.registerTimeoutMs);
  }

  // 【補足】登録の再試行。試行回数が maxRegisterAttempts（既定 6）に達したら register_failed で終了。
  // registerRetryInFlight で再試行の多重実行を防ぐ。
  private async retryRegister(reason: string): Promise<void> {
    if (this.ended !== undefined || this.registerRetryInFlight) return;
    this.registerRetryInFlight = true;
    try {
      const max =
        this.options.maxRegisterAttempts ?? DEFAULTS.maxRegisterAttempts;
      if (this.registerAttempts >= max) {
        this.finish({
          reason: 'failed',
          code: 'register_failed',
          message: `${reason} after ${this.registerAttempts} attempt(s)`,
        });
        return;
      }
      if (this.ended !== undefined || this.phase === 'connected') return;
      this.sendRegister();
    } finally {
      this.registerRetryInFlight = false;
    }
  }

  // 【補足】デーモンからの受信フレームの振り分け。
  // - initialize の応答 → 成功なら登録へ進む、エラーなら終了
  // - mcp_registered → connected へ遷移
  // - mcp_error → コードに応じて再試行/無視/終了
  // - mcp_message → node_repl に転送して応答（answer）
  private async onMessage(data: string): Promise<void> {
    if (this.ended !== undefined) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    if (parsed === null || typeof parsed !== 'object') return;
    const frame = parsed as InboundFrame;

    if (frame.id === INITIALIZE_ID && ('result' in frame || 'error' in frame)) {
      if (this.initializeTimer) clearTimeout(this.initializeTimer);
      this.initializeTimer = undefined;
      if (frame.error !== undefined && frame.error !== null) {
        this.finish({
          reason: 'failed',
          code: 'acp_initialize_failed',
          message: errorText(frame.error),
        });
        return;
      }
      this.sendRegister();
      return;
    }

    switch (frame.type) {
      case 'mcp_registered': {
        if (frame.server !== this.serverName) return;
        if (this.registerTimer) clearTimeout(this.registerTimer);
        this.registerTimer = undefined;
        this.registerAttempts = 0;
        this.setPhase('connected');
        return;
      }
      case 'mcp_error': {
        const message = String(frame.message ?? 'unknown error');
        if (
          frame.code === 'register_failed' ||
          (frame.code === 'rate_limited' && this.phase === 'registering')
        ) {
          if (this.registerTimer) clearTimeout(this.registerTimer);
          this.registerTimer = undefined;
          void this.retryRegister(message);
          return;
        }
        // One shed frame while connected; the registration stays live.
        // 接続中にフレームが 1 つ間引かれただけ。登録は有効なまま。
        if (frame.code === 'rate_limited') return;
        if (frame.code === 'already_registered') {
          // Our own earlier register is still being added at the daemon;
          // wait for its reply, but keep retries within the registration budget.
          // 先に送った自分の登録がデーモン側でまだ追加処理中。その応答を待つが、
          // 再試行は登録の試行回数の範囲内に収める。
          if (this.registerTimer) clearTimeout(this.registerTimer);
          this.registerTimer = setTimeout(() => {
            this.registerTimer = undefined;
            if (this.ended !== undefined || this.phase !== 'registering') {
              return;
            }
            void this.retryRegister(message);
          }, this.options.registerTimeoutMs ?? DEFAULTS.registerTimeoutMs);
          return;
        }
        this.finish({
          reason: 'failed',
          code: String(frame.code ?? 'mcp_error'),
          message,
        });
        return;
      }
      case 'mcp_message':
        await this.answer(frame);
        return;
      default:
        // ACP session traffic this client did not ask for.
        // このクライアントが要求していない ACP セッションのトラフィック（無視する）。
        return;
    }
  }

  // 【補足】mcp_message の処理。frame.id は外側（デーモンとの）フレーム ID、payload.id は内側の
  // JSON-RPC リクエスト ID。payload を rpc.handle() に渡し、結果を同じ外側 id で返信する。
  private async answer(frame: InboundFrame): Promise<void> {
    const id = frame.id;
    const payload = frame.payload;
    if (
      typeof id !== 'string' ||
      payload === null ||
      typeof payload !== 'object'
    ) {
      return;
    }
    if (frame.server !== undefined && frame.server !== this.serverName) return;
    const requestId = (payload as { id?: unknown }).id;
    let reply: JsonRpcMessage | undefined;
    try {
      reply = await this.options.rpc.handle(payload);
    } catch (error) {
      reply = errorReply(
        typeof requestId === 'string' || typeof requestId === 'number'
          ? requestId
          : null,
        -32603,
        describe(error),
      );
    }
    // A cancelled MCP call has no child reply, but the daemon still needs its
    // outer frame settled; otherwise its timeout disconnects the MCP server.
    // キャンセルされた MCP 呼び出しには子プロセスからの応答が無いが、デーモンは外側のフレームを
    // 決着させる必要がある。そうしないとデーモン側のタイムアウトで MCP サーバーが切断されてしまう。
    // 【補足】-32800 は LSP 由来の「Request cancelled」エラーコード。
    if (
      reply === undefined &&
      (typeof requestId === 'string' || typeof requestId === 'number')
    ) {
      reply = errorReply(requestId, -32800, 'Request cancelled');
    }
    // Notifications get no reply, and a reply after the end has nowhere to go.
    // 通知（notification）には応答しない。また終了後の応答には送り先が無い。
    if (reply === undefined || this.ended !== undefined) return;
    this.send({
      type: 'mcp_message',
      id,
      server: this.serverName,
      payload: reply,
    });
  }

  // 【補足】終了処理（冪等）。タイマーを止め、ソケットを閉じ、run() の Promise を解決する。
  private finish(end: AcpRelayEnd): void {
    if (this.ended !== undefined) return;
    this.ended = end;
    if (this.initializeTimer) clearTimeout(this.initializeTimer);
    if (this.registerTimer) clearTimeout(this.registerTimer);
    this.initializeTimer = undefined;
    this.registerTimer = undefined;
    const socket = this.socket;
    this.socket = undefined;
    try {
      socket?.close();
    } catch {
      // Already closing.
      // すでにクローズ中。
    }
    this.resolveEnd?.(end);
  }

  private send(frame: Record<string, unknown>): void {
    try {
      this.socket?.send(JSON.stringify(frame));
    } catch {
      // A send on a closing socket surfaces as its close event.
      // クローズ中のソケットへの送信失敗は、close イベントとして表面化する（ここでは無視）。
    }
  }
}
