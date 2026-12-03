/**
 * 4c — the reverse-channel client for the local-files bridge.
 *
 * Owns one `/acp` WebSocket for the lifetime of a granted directory: ACP
 * `initialize`, then `mcp_register { server, sessionId }`, then answering the
 * daemon's `mcp_message` frames from {@link LocalFilesMcpServer}.
 *
 * Three behaviours here are not optional, because each was measured rather than
 * assumed (see `docs/design/2026-09-03-client-filesystem-bridge.md` §3):
 *
 *  - Registration needs a LIVE ACP channel. A preheated child can be reaped
 *    before we ask, and the daemon answers `register_failed`; the daemon's own
 *    CDP path retries 20x250ms for the same reason, so we re-warm and retry.
 *  - Closing the socket is the teardown signal: the daemon removes the
 *    server itself, so a reconnect must register again from scratch.
 *  - Session scope is what keeps these tools out of sibling sessions, so the
 *    `sessionId` is part of every register frame.
 *
 * Framework-free on purpose (no React, no DOM globals beyond the injected
 * socket and lock manager) so the whole state machine runs in a node test.
 *
 * 日本語
 * 4c — ローカルファイルブリッジの逆方向チャネル（reverse channel）クライアント。
 *
 * 許可されたディレクトリが有効な間、`/acp` の WebSocket を 1 本保持する: まず ACP の
 * `initialize`、次に `mcp_register { server, sessionId }`、その後はデーモンから届く
 * `mcp_message` フレームに {@link LocalFilesMcpServer} を使って応答する。
 *
 * 以下 3 つの振る舞いは省略できない。どれも推測ではなく実測に基づく
 * （`docs/design/2026-09-03-client-filesystem-bridge.md` §3 を参照）:
 *
 *  - 登録には「生きている」ACP チャネルが必要。事前起動（preheat）された子プロセスは
 *    登録前に回収（reap）されることがあり、その場合デーモンは `register_failed` を返す。
 *    デーモン自身の CDP 経路も同じ理由で 250ms 間隔 20 回のリトライをしているので、
 *    こちらも再ウォームアップ（re-warm）してから再試行する。
 *  - ソケットを閉じることが後片付けの合図: デーモンが自分でサーバー登録を削除するので、
 *    再接続時は最初から登録し直す必要がある。
 *  - セッションスコープによって、これらのツールが兄弟セッションに漏れないようにしている。
 *    そのため登録フレームには毎回 `sessionId` を含める。
 *
 * 意図的にフレームワーク非依存（React も、注入されるソケットとロックマネージャ以外の
 * DOM グローバルも使わない）にしてあるので、状態機械全体を Node のテストで動かせる。
 *
 * 【補足】このファイルの役割:
 * useLocalFilesBridge.ts のフックが `new LocalFilesBridge({...})` で生成し、start()/stop() を制御する。
 * 状態遷移の概略:
 *   idle → connecting（ソケット接続・initialize 送信）→ registering（mcp_register 送信）
 *   → connected（mcp_registered 受信。以後 mcp_message に応答）
 *   切断時は reconnecting（指数バックオフ）→ connecting …、上限超過や致命的エラーで failed、
 *   別タブがロックを持っていれば held-elsewhere、stop() で stopped。
 * 状態は onState コールバックで UI（LocalFilesPanel 等）に通知される。
 * 同じブラウザの複数タブで同時にブリッジを張らないよう、Web Locks API（navigator.locks）で排他する。
 */

import {
  findDaemonAvailability,
  type DaemonAvailability,
} from '../daemon/availability.js';

import {
  LOCAL_FILES_SERVER_NAME,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from './mcp-server.js';

/**
 * The RPC surface the bridge drives. {@link LocalFilesMcpServer} satisfies it;
 * declared structurally so the state machine is testable without a filesystem.
 *
 * 日本語
 * ブリッジが呼び出す RPC の窓口。{@link LocalFilesMcpServer} がこれを満たす。
 * ファイルシステム無しで状態機械をテストできるよう、構造的に宣言している。
 */
export interface LocalFilesRpcServer {
  handle(message: JsonRpcRequest): Promise<JsonRpcResponse | undefined>;
}

// 【補足】ACP initialize で名乗るクライアント名。
export const LOCAL_FILES_CLIENT_NAME = 'qwen-web-shell-local-files';
/** Cross-tab ownership: one bridge per browser profile, not one per tab. */
// （上の JSDoc の訳）タブをまたいだ所有権: ブリッジはタブごとではなくブラウザプロファイルごとに 1 つ。
// 【補足】navigator.locks で使うロック名。同じ名前のロックは同一オリジンの全タブで共有される。
export const LOCAL_FILES_LOCK_NAME = 'qwen-local-files-bridge';

// 【補足】ブラウザの WebSocket はカスタムヘッダー（Authorization）を付けられないので、
// 認証トークンを WebSocket サブプロトコル（Sec-WebSocket-Protocol）に埋め込んで送る。
// INITIALIZE_ID は initialize リクエストの JSON-RPC id で、応答の識別に使う。
const WS_BEARER_SUBPROTOCOL_PREFIX = 'qwen-bearer.';
const WS_AUTH_SUBPROTOCOL = 'qwen-ws';
const ACP_PATH = 'acp';
const INITIALIZE_ID = 'local-files-acp-initialize';

// 【補足】ブリッジの状態。phase で判別する判別可能ユニオン（discriminated union）で、
// phase ごとに持つ追加情報（attempt, toolCount, code など）が異なる。UI はこれをそのまま表示に使う。
export type LocalFilesBridgeState =
  | { phase: 'idle' }
  | { phase: 'held-elsewhere' }
  | { phase: 'connecting'; attempt: number }
  | { phase: 'registering'; attempt: number }
  | { phase: 'connected'; toolCount: number }
  | { phase: 'reconnecting'; attempt: number; reason: string }
  | { phase: 'stopped' }
  | { phase: 'failed'; code: string; message: string };

// 【補足】WebSocket のイベントハンドラ群。本物の WebSocket（onopen 等）をこの形に包むことで、
// テストでは偽のソケットからイベントを任意のタイミングで発火できる。
export interface WebSocketHandlers {
  open(): void;
  message(data: unknown): void;
  error(): void;
  close(code: number, reason: string): void;
}

/** The slice of a WebSocket this client drives. */
// （上の JSDoc の訳）このクライアントが使う WebSocket の機能の一部分。
export interface WebSocketLike {
  send(data: string): void;
  close(): void;
  setHandlers(handlers: WebSocketHandlers): void;
}

// 【補足】ソケットを開くファクトリ関数の型。本番は openBrowserSocket、テストは偽物を渡す。
export type OpenSocket = (url: string, protocols: string[]) => WebSocketLike;

/** `navigator.locks`, narrowed to the one call we make. */
// （上の JSDoc の訳）`navigator.locks` を、実際に使う 1 つの呼び出しだけに絞った型。
// 【補足】request() はロックを取得するとコールバックを呼び、コールバックが返す Promise が
// 解決するまでロックを保持する。ifAvailable: true だと、取れない場合は待たずに lock=null でコールバックが呼ばれる。
export interface LockManagerLike {
  request(
    name: string,
    options: { ifAvailable: boolean },
    callback: (lock: unknown) => Promise<void>,
  ): Promise<unknown>;
}

// 【補足】ブリッジの設定。必須は baseUrl（デーモン URL）・sessionId（ツールを公開するセッション）・
// server（MCP 応答役）・openSocket。それ以外はテストで差し替えるための注入点（delay, locks,
// availability）やリトライ回数・タイムアウトの上書き。
export interface LocalFilesBridgeOptions {
  baseUrl: string;
  sessionId: string;
  server: LocalFilesRpcServer;
  openSocket: OpenSocket;
  token?: string;
  availability?: DaemonAvailability;
  serverName?: string;
  clientInfo?: { name: string; version: string };
  /** Re-warm the ACP child before retrying a failed registration. */
  // （上の JSDoc の訳）失敗した登録を再試行する前に、ACP の子プロセスを再ウォームアップする。
  rewarm?: () => Promise<void>;
  locks?: LockManagerLike | null;
  maxRegisterAttempts?: number;
  maxReconnectAttempts?: number;
  reconnectBaseDelayMs?: number;
  initializeTimeoutMs?: number;
  registerTimeoutMs?: number;
  delay?: (ms: number) => Promise<void>;
  onState?: (state: LocalFilesBridgeState) => void;
  /**
   * The session's workspace when it is not the primary one: routes the socket
   * to the mount that owns the session. Omit for the primary workspace.
   *
   * 日本語
   * セッションのワークスペースがプライマリでない場合に指定する: そのセッションを所有する
   * マウントへソケットを振り向ける。プライマリワークスペースなら省略する。
   */
  workspaceSelector?: AcpWorkspaceSelector;
}

/**
 * Owner-lock acquisition shape, shared with the hook's disconnect
 * arbitration: one ifAvailable attempt cannot tell a peer's lock from this
 * context's own release still settling.
 *
 * 日本語
 * 所有ロック取得の形（試行回数と間隔）。フックの切断調停（disconnect arbitration）と共有する:
 * ifAvailable の 1 回の試行だけでは、他のタブのロックなのか、このコンテキスト自身の
 * 解放がまだ完了していないだけなのかを区別できないため。
 */
export const DEFAULT_LOCK_ATTEMPTS = 3;
export const DEFAULT_LOCK_RETRY_DELAY_MS = 100;

/**
 * Bounded ifAvailable acquisition of the owner lock, shared by the bridge's
 * start() and the hook's disconnect arbitration so the decline/retry
 * semantics (a conformant manager declines by invoking the callback with
 * null, Web Locks 4.1) live in one place. Resolves true when the callback
 * ran (or the wait was cancelled after a grant), false when every attempt
 * was declined; a rejecting manager rejects, for the caller to policy.
 *
 * 日本語
 * 所有ロックを ifAvailable で回数制限付きで取得する。ブリッジの start() とフックの切断調停の
 * 両方が使うので、辞退/再試行の意味論（仕様準拠のマネージャは、取得できないとき
 * コールバックを null で呼ぶ — Web Locks 4.1）が 1 か所にまとまる。
 * コールバックが実行された（または許可後に待機がキャンセルされた）とき true、すべての試行が
 * 辞退されたとき false で解決する。マネージャ自体が reject した場合は reject し、扱いは呼び出し側に任せる。
 *
 * 【補足】settled フラグで「ロックを取れたか」を記録する。run() は Promise を返し、それが解決するまで
 * ロックが保持される（ブリッジの場合は stop() されるまで）。
 */
export async function withOwnerLock(opts: {
  locks: LockManagerLike;
  delay: (ms: number) => Promise<void>;
  cancelled: () => boolean;
  run: () => Promise<void>;
}): Promise<boolean> {
  for (let attempt = 0; attempt < DEFAULT_LOCK_ATTEMPTS; attempt++) {
    if (attempt > 0) await opts.delay(DEFAULT_LOCK_RETRY_DELAY_MS);
    if (opts.cancelled()) return false;
    let settled = false;
    await opts.locks.request(
      LOCAL_FILES_LOCK_NAME,
      { ifAvailable: true },
      async (lock) => {
        if (lock === null || lock === undefined) return;
        if (opts.cancelled()) {
          settled = true;
          return;
        }
        settled = true;
        await opts.run();
      },
    );
    if (settled) return true;
  }
  return false;
}

// 【補足】既定値: 登録は最大 6 回、再接続は最大 8 回（基準 500ms の指数バックオフ）、
// initialize の応答待ち 15 秒、登録の応答待ち 30 秒。
const DEFAULTS = {
  maxRegisterAttempts: 6,
  maxReconnectAttempts: 8,
  reconnectBaseDelayMs: 500,
  initializeTimeoutMs: 15_000,
  registerTimeoutMs: 30_000,
};

/** Mirrors the bearer-subprotocol scheme the daemon's WS upgrade accepts. */
// （上の JSDoc の訳）デーモンの WebSocket アップグレードが受け付ける bearer サブプロトコル方式に合わせる。
// 【補足】トークンを UTF-8 → base64url（+ → -, / → _, 末尾の = を除去）に変換して
// "qwen-bearer.<encoded>" にする。サブプロトコルに使えない文字を避けるための変換。
export function bearerSubprotocols(token: string | undefined): string[] {
  if (!token) return [];
  const bytes = new TextEncoder().encode(token);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  const encoded = btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  // The marker protocol is offered alongside the bearer one so the server
  // always has a non-secret protocol to echo back.
  // 日本語
  // 目印用のプロトコル（qwen-ws）を bearer のものと一緒に提示するので、サーバーは常に
  // 秘密を含まないプロトコルを応答で返せる（トークンをレスポンスヘッダーに載せずに済む）。
  return [WS_AUTH_SUBPROTOCOL, `${WS_BEARER_SUBPROTOCOL_PREFIX}${encoded}`];
}

/** Identifies the workspace a session belongs to, for the qualified route. */
// （上の JSDoc の訳）セッションが属するワークスペースを識別する（ワークスペース指定付きのルート用）。
// 【補足】kind は value がワークスペース ID か作業ディレクトリ（cwd）かを表す。
export interface AcpWorkspaceSelector {
  kind: 'id' | 'cwd';
  value: string;
}

/**
 * Mirrors `TerminalPanel.buildWsUrl`: keep any base path, swap the scheme.
 *
 * The bare `/acp` upgrade binds the PRIMARY mount, so a session owned by a
 * secondary runtime would fail registration there; with a selector the URL
 * takes the workspace-qualified shape the daemon resolves per runtime (the
 * same route the voice stream uses).
 *
 * 日本語
 * `TerminalPanel.buildWsUrl` と同じ方式: ベースパスは保持し、スキームだけを差し替える。
 *
 * 素の `/acp` アップグレードはプライマリのマウントに結びつくので、セカンダリのランタイムが
 * 所有するセッションはそこでは登録に失敗する。selector があれば、デーモンがランタイムごとに
 * 解決するワークスペース指定付きの URL 形式にする（音声ストリームと同じルート）。
 *
 * 【補足】例: baseUrl="https://host/qwen" → "wss://host/qwen/acp"、
 * selector={kind:'id', value:'w1'} → "wss://host/qwen/workspaces/w1/acp"。
 */
export function buildAcpWsUrl(
  baseUrl: string,
  selector?: AcpWorkspaceSelector,
): string {
  const base = new URL(baseUrl);
  const path =
    selector === undefined
      ? ACP_PATH
      : `workspaces/${encodeURIComponent(selector.value)}/${ACP_PATH}`;
  const url = new URL(
    path,
    `${base.origin}${base.pathname.replace(/\/?$/, '/')}`,
  );
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

// 【補足】本番用の待機関数。unref() は Node.js 環境（テスト）でこのタイマーがプロセス終了を
// 妨げないようにするためのもの（ブラウザには無いので `?.` で呼ぶ）。
function realDelay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * Production socket adapter: the only place a real `WebSocket` is touched.
 *
 * `setHandlers` MUST be called in the same synchronous block as this factory
 * (`connect()` does). A real socket starts connecting at construction, and an
 * `open` delivered before the handlers land would be dropped — leaving the
 * bridge stuck in `connecting` with no initialize sent and no timeout armed,
 * because the timeout is armed by `sendInitialize`.
 *
 * 日本語
 * 本番用のソケットアダプタ: 本物の `WebSocket` に触れる唯一の場所。
 *
 * `setHandlers` はこのファクトリと同じ同期ブロック内で呼ばなければならない（`connect()` はそうしている）。
 * 本物のソケットは生成と同時に接続を始めるので、ハンドラ設定前に `open` が届くと取りこぼされ、
 * initialize も送られずタイムアウトも設定されないまま `connecting` で固まってしまう
 * （タイムアウトは `sendInitialize` で設定されるため）。
 * 【補足】JavaScript はシングルスレッドのイベントループなので、同じ同期処理の中で
 * ハンドラを設定すれば、open イベントのコールバックがそれより先に実行されることはない。
 */
export function openBrowserSocket(
  url: string,
  protocols: string[],
): WebSocketLike {
  const ws = new WebSocket(url, protocols);
  let handlers: WebSocketHandlers | undefined;
  ws.onopen = () => handlers?.open();
  ws.onerror = () => handlers?.error();
  ws.onclose = (event) => handlers?.close(event.code, event.reason);
  ws.onmessage = (event) => handlers?.message(event.data);
  return {
    send: (data) => ws.send(data),
    close: () => ws.close(),
    setHandlers(next) {
      handlers = next;
    },
  };
}

// 【補足】デーモンから届くフレーム。ACP の JSON-RPC 応答（id/result/error）と、
// MCP ブリッジ用の制御フレーム（type: mcp_registered / mcp_error / mcp_message）が同じソケットに混在する。
// 外部入力なので全フィールドを unknown にして、使う前に型を確認する。
interface InboundFrame {
  type?: unknown;
  id?: unknown;
  server?: unknown;
  payload?: unknown;
  toolCount?: unknown;
  code?: unknown;
  message?: unknown;
  jsonrpc?: unknown;
  result?: unknown;
  error?: unknown;
  method?: unknown;
}

// 【補足】ブリッジの状態機械本体。主なフィールド:
// - socket: 現在のソケット。古いソケットからの遅延イベントを無視するため、ハンドラ内で
//   `this.socket !== socket` を比較する（このパターンが随所に出てくる）。
// - availability: デーモンの可用性監視。利用不可の間は接続を待ち、不可になったらソケットを閉じる。
// - resumeController: 可用性待ちを stop() で中断するための AbortController。
// - stopped / running: 停止済みか、start() の実行中か。
// - registerAttempts / reconnectAttempts: 連続失敗回数（成功でリセット）。
export class LocalFilesBridge {
  private readonly options: LocalFilesBridgeOptions;
  private readonly serverName: string;
  private readonly delay: (ms: number) => Promise<void>;
  private socket: WebSocketLike | undefined;
  private availability: DaemonAvailability | undefined;
  private resumeController = new AbortController();
  private unsubscribeAvailability: (() => void) | undefined;
  private state: LocalFilesBridgeState = { phase: 'idle' };
  private stopped = false;
  private running = false;
  private registerAttempts = 0;
  private reconnectAttempts = 0;
  private initializeTimer: ReturnType<typeof setTimeout> | undefined;
  private registerTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * Single-flight for retryRegister: the timeout timer, a late
   * `register_failed` and a `rate_limited` shed can each spawn a continuation
   * while one is parked in rewarm; without this guard both send a register
   * and one logical failure consumes two of the six attempts.
   *
   * 日本語
   * retryRegister の多重実行防止（single-flight）: タイムアウトのタイマー、遅れて届いた
   * `register_failed`、`rate_limited` による切り捨て（shed）のそれぞれが、再ウォームアップで
   * 待機中の継続処理がある間に別の継続処理を起こしうる。このガードが無いと両方が register を送り、
   * 論理的には 1 回の失敗で 6 回の試行枠のうち 2 回を消費してしまう。
   */
  private registerRetryInFlight = false;
  /** Resolves the run loop so the cross-tab lock is released. */
  // （上の JSDoc の訳）run ループの Promise を解決し、タブ間ロックを解放させる関数。
  private releaseRun: (() => void) | undefined;

  constructor(options: LocalFilesBridgeOptions) {
    this.options = options;
    this.serverName = options.serverName ?? LOCAL_FILES_SERVER_NAME;
    this.delay = options.delay ?? realDelay;
  }

  getState(): LocalFilesBridgeState {
    return this.state;
  }

  /**
   * Acquire the cross-tab lock and run until stopped. Resolves when the bridge
   * is done (stopped, failed, or another tab owns it).
   *
   * Calling `start()` on a bridge that is already running is a no-op; to
   * restart (a different session, a re-granted directory) call `stop()` first.
   *
   * 日本語
   * タブ間ロックを取得し、停止されるまで動き続ける。ブリッジが終わったとき
   * （停止・失敗・別のタブが所有している）に解決する。
   *
   * 既に動いているブリッジで `start()` を呼んでも何もしない。再起動したい場合
   * （別のセッション、許可し直したディレクトリ）は先に `stop()` を呼ぶ。
   *
   * 【補足】処理の流れ:
   * 1. 可用性監視を購読し、デーモンが利用不可になったらソケットを閉じる（→ 再接続経路へ）。
   * 2. locks があれば withOwnerLock() でロックを取得して run() を実行（取れなければ held-elsewhere）。
   * 3. run() は stop()/失敗で releaseRun が呼ばれるまで解決しない＝その間ロックを保持し続ける。
   * 4. finally で購読を解除し running を戻す。
   */
  async start(): Promise<void> {
    // A second start() would run a second loop and overwrite releaseRun,
    // orphaning the first promise — which a re-run React effect would hit.
    // 日本語
    // 2 回目の start() は 2 本目のループを走らせて releaseRun を上書きし、最初の Promise を
    // 置き去りにしてしまう — React の effect が再実行されるとこれが起きる。
    if (this.running) return;
    this.running = true;
    this.stopped = false;
    this.resumeController = new AbortController();
    this.availability =
      this.options.availability ??
      findDaemonAvailability(this.options.baseUrl, this.options.token);
    this.unsubscribeAvailability = this.availability?.subscribe(() => {
      if (this.availability?.getSnapshot() !== 'available')
        this.socket?.close();
    });
    try {
      const locks = this.options.locks;
      if (!locks) {
        await this.run();
        return;
      }
      // A same-tab replacement stops the old bridge and starts this one in
      // the same task, while the old lock release is still settling; a single
      // ifAvailable attempt would misread that as another tab and park here
      // forever, so withOwnerLock retries a few times before concluding
      // held-elsewhere.
      // 日本語
      // 同じタブ内での置き換えは、古いブリッジを止めて新しいブリッジを同じタスク内で開始するので、
      // 古いロックの解放がまだ完了していない。ifAvailable の 1 回だけの試行ではそれを別タブと誤解して
      // ここで永遠に止まってしまうため、withOwnerLock は held-elsewhere と結論づける前に数回再試行する。
      const owned = await withOwnerLock({
        locks,
        delay: (ms) => this.delay(ms),
        cancelled: () => this.stopped,
        run: () => this.run(),
      });
      if (!owned && !this.stopped) this.setState({ phase: 'held-elsewhere' });
    } catch (err) {
      // A sandboxed iframe can reject navigator.locks.request outright
      // (SecurityError); without a catch that is an unhandled rejection and
      // the UI parks in connecting forever. fail() also tears down, so a
      // throw escaping after connect() opened a socket cannot leave it open
      // behind the failed status.
      // 日本語
      // サンドボックス化された iframe では navigator.locks.request が即座に reject されることがある
      // （SecurityError）。catch が無いと未処理の reject になり、UI は connecting のまま止まる。
      // fail() は後片付けもするので、connect() がソケットを開いた後に例外が漏れても、
      // failed 状態の裏でソケットが開きっぱなしになることはない。
      this.fail('start_failed', err);
    } finally {
      this.unsubscribeAvailability?.();
      this.unsubscribeAvailability = undefined;
      this.running = false;
    }
  }

  // 【補足】外部（useLocalFilesBridge.ts）から呼ばれる停止処理。状態を stopped にしてから後片付けする。
  stop(): void {
    if (this.stopped) return;
    this.setState({ phase: 'stopped' });
    this.teardown();
  }

  /**
   * Release the socket, timers and cross-tab lock WITHOUT touching the state:
   * a failure path states its reason first and then tears down, and a `stop()`
   * here would overwrite that reason with `stopped`.
   *
   * 日本語
   * 状態には触れずに、ソケット・タイマー・タブ間ロックを解放する: 失敗経路は先に理由を状態に
   * 書いてから後片付けするので、ここで `stop()` を呼ぶとその理由が `stopped` で上書きされてしまう。
   * 【補足】abort() で可用性待ちを中断し、releaseRun() で run() の Promise を解決してロックを手放す。
   */
  private teardown(): void {
    this.stopped = true;
    this.resumeController.abort();
    this.unsubscribeAvailability?.();
    this.unsubscribeAvailability = undefined;
    this.clearTimers();
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
    const release = this.releaseRun;
    this.releaseRun = undefined;
    release?.();
  }

  // 【補足】状態を更新し、onState コールバックで UI に通知する。
  private setState(next: LocalFilesBridgeState): void {
    this.state = next;
    this.options.onState?.(next);
  }

  private clearTimers(): void {
    if (this.initializeTimer) clearTimeout(this.initializeTimer);
    if (this.registerTimer) clearTimeout(this.registerTimer);
    this.initializeTimer = undefined;
    this.registerTimer = undefined;
  }

  // 【補足】releaseRun が呼ばれるまで解決しない Promise を作り、その中で接続を開始する。
  // この Promise がロックのコールバックの戻り値になるので、解決＝ロック解放となる。
  private async run(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.releaseRun = resolve;
      // A stop() that landed between the lock grant and this point must not
      // orphan the promise: the lock callback would never settle and the
      // cross-tab lock would stay held until a page reload.
      // 日本語
      // ロック取得からここまでの間に stop() が来ていた場合、Promise を置き去りにしてはいけない:
      // ロックのコールバックが永遠に完了せず、タブ間ロックがページをリロードするまで保持されてしまう。
      if (this.stopped) {
        this.releaseRun = undefined;
        resolve();
        return;
      }
      void this.connect();
    });
  }

  // 【補足】1 回分の接続処理。手順:
  // 1. デーモンが 'available' になるまで待つ（stop() で中断されたら抜ける）。
  // 2. 登録試行回数をリセットし、WebSocket を開く（URL はワークスペース指定を反映、認証はサブプロトコル）。
  // 3. ハンドラを同期的に設定。open で initialize を送り、以降はメッセージ・切断を処理する。
  private async connect(): Promise<void> {
    if (this.stopped) return;
    const attempt = this.reconnectAttempts + 1;
    if (this.state.phase === 'idle' || this.state.phase === 'stopped') {
      this.setState({ phase: 'connecting', attempt });
    }
    try {
      if (this.availability) {
        do {
          await this.availability.waitUntilAvailable(
            this.resumeController.signal,
          );
          if (this.stopped) return;
        } while (this.availability.getSnapshot() !== 'available');
      }
    } catch {
      return;
    }
    if (this.stopped) return;
    if (this.state.phase !== 'connecting') {
      this.setState({ phase: 'connecting', attempt });
    }
    this.registerAttempts = 0;
    let socket: WebSocketLike;
    try {
      socket = this.options.openSocket(
        buildAcpWsUrl(this.options.baseUrl, this.options.workspaceSelector),
        bearerSubprotocols(this.options.token),
      );
    } catch (err) {
      this.fail('socket_open_failed', err);
      return;
    }
    this.socket = socket;
    socket.setHandlers({
      open: () => {
        // A stale open from a recycled socket must not initialize (or arm
        // timers over) the socket that replaced it.
        // 日本語
        // 置き換え済みの古いソケットから遅れて届いた open で、後継ソケットを initialize したり
        // タイマーを設定したりしてはいけない。
        if (this.socket !== socket) return;
        this.sendInitialize();
      },
      message: (data) => {
        if (this.socket !== socket) return;
        void this.onMessage(data);
      },
      error: () => {
        // The close event follows and carries the reason we act on.
        // この後に close イベントが続き、対処に使う理由はそちらに含まれる。
      },
      close: (code, reason) => {
        // A recycled socket's late close (the daemon's uninitialized-socket
        // timer) must not detach the healthy replacement.
        // 日本語
        // 置き換え済みのソケットから遅れて届く close（デーモン側の「未初期化ソケット」タイマーによるもの）で、
        // 健全な後継ソケットを切り離してはいけない。
        if (this.socket !== socket) return;
        void this.onClose(code, reason);
      },
    });
  }

  // 【補足】ACP の initialize リクエストを送り、応答待ちのタイムアウトを設定する。
  // 応答は onMessage() で INITIALIZE_ID を見て処理され、成功なら sendRegister() へ進む。
  private sendInitialize(): void {
    const clientInfo = this.options.clientInfo ?? {
      name: LOCAL_FILES_CLIENT_NAME,
      version: '1.0.0',
    };
    this.send({
      jsonrpc: '2.0',
      id: INITIALIZE_ID,
      method: 'initialize',
      params: { clientInfo },
    });
    this.initializeTimer = setTimeout(() => {
      this.initializeTimer = undefined;
      // The daemon closes an uninitialized socket after 30s; give up on it
      // first so the user sees a reason instead of a silent hang, and so the
      // still-open socket is not leaked under the replacement.
      // 日本語
      // デーモンは未初期化のソケットを 30 秒で閉じる。それより先にこちらから見切りをつけることで、
      // ユーザーには黙ったままのハングではなく理由が表示され、まだ開いているソケットが
      // 後継ソケットの裏で漏れることもない。
      this.recycleSocket('initialize timeout');
    }, this.options.initializeTimeoutMs ?? DEFAULTS.initializeTimeoutMs);
  }

  // 【補足】mcp_register フレームを送り、デーモンにこのブラウザを MCP サーバーとして登録させる。
  // sessionId を含めることで、ツールがそのセッションにだけ公開される。
  // 応答が来なければ registerTimeoutMs 後に retryRegister() する。
  private sendRegister(): void {
    // A retry path can re-arm while a previous timer is still live; never
    // orphan the old handle or it fires into an already-settled sequence.
    // 日本語
    // 再試行経路では前のタイマーがまだ生きているうちに再設定することがある。古いハンドルを
    // 置き去りにすると、既に決着済みの処理に向けて発火してしまう。
    if (this.registerTimer) clearTimeout(this.registerTimer);
    const attempt = this.registerAttempts + 1;
    this.registerAttempts = attempt;
    this.setState({ phase: 'registering', attempt });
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

  // 【補足】登録失敗時の再試行。試行回数が上限に達していれば failed で終了。
  // そうでなければ rewarm()（ACP 子プロセスの再起動）を待ってから再度 sendRegister() する。
  // await の間に状況が変わりうるので、再開後に stopped / connected / ソケット差し替えを確認している。
  private async retryRegister(reason: string): Promise<void> {
    if (this.stopped || this.registerRetryInFlight) return;
    this.registerRetryInFlight = true;
    try {
      const socketAtEntry = this.socket;
      const max =
        this.options.maxRegisterAttempts ?? DEFAULTS.maxRegisterAttempts;
      if (this.registerAttempts >= max) {
        this.setState({
          phase: 'failed',
          code: 'register_failed',
          message: `${reason} after ${this.registerAttempts} attempt(s)`,
        });
        this.teardown();
        return;
      }
      // The usual cause is a cold or reaped ACP child; re-warm before retrying
      // instead of hammering a daemon that cannot answer yet.
      // 日本語
      // よくある原因は、起動前または回収済みの ACP 子プロセス。まだ応答できないデーモンを
      // 叩き続けるのではなく、再ウォームアップしてから再試行する。
      try {
        await this.options.rewarm?.();
      } catch {
        // A failed re-warm is not fatal: the retry may still find a live child.
        // 再ウォームアップの失敗は致命的ではない: 再試行時には生きた子プロセスが見つかるかもしれない。
      }
      if (this.stopped) return;
      // The ack can arrive while the re-warm is in flight; registering again
      // would be answered already_registered and fail the bridge terminally.
      // 日本語
      // 再ウォームアップ中に登録完了（ack）が届くことがある。そこで再登録すると
      // already_registered が返り、ブリッジが回復不能な失敗になってしまう。
      if (this.state.phase === 'connected') return;
      // The socket that started this continuation is gone (dropped during the
      // re-warm): the replacement must answer initialize before it may
      // register, so abandon this continuation instead of jumping its queue.
      // 日本語
      // この継続処理を始めたソケットが（再ウォームアップ中に切断されて）無くなっている:
      // 後継ソケットは initialize に応答してからでないと登録できないので、順番を飛ばさず
      // この継続処理は放棄する。
      if (this.socket !== socketAtEntry) return;
      this.sendRegister();
    } finally {
      this.registerRetryInFlight = false;
    }
  }

  // 【補足】受信フレームの処理。文字列以外（Blob/ArrayBuffer）は文字列に変換し、JSON として解析する。
  // 振り分け:
  // - id が INITIALIZE_ID の応答 → initialize の成否を判定し、成功なら登録へ
  // - mcp_registered → 登録成功（connected へ）
  // - mcp_error → コードに応じて再試行・待機・失敗
  // - mcp_message → MCP の JSON-RPC 要求として answerRpc() で応答
  // - それ以外（ACP のセッション通知など）→ 無視
  private async onMessage(data: unknown): Promise<void> {
    const text = typeof data === 'string' ? data : await stringifyData(data);
    if (text === undefined) return;
    let frame: InboundFrame;
    try {
      frame = JSON.parse(text) as InboundFrame;
    } catch {
      return;
    }
    // A frame can arrive during the close handshake after stop(); dispatching
    // it would let a dead bridge overwrite its replacement's status through
    // the shared onState callback.
    // 日本語
    // stop() の後でも、クローズハンドシェイク中にフレームが届くことがある。それを処理すると、
    // 停止済みのブリッジが共有の onState コールバック経由で後継ブリッジの状態を上書きしてしまう。
    if (this.stopped) return;

    // ACP initialize reply.
    // ACP の initialize への応答。
    if (frame.id === INITIALIZE_ID && ('result' in frame || 'error' in frame)) {
      if (this.initializeTimer) {
        clearTimeout(this.initializeTimer);
        this.initializeTimer = undefined;
      }
      if (frame.error !== undefined && frame.error !== null) {
        this.fail(
          'acp_initialize_failed',
          typeof frame.error === 'object' && frame.error !== null
            ? (frame.error as { message?: unknown }).message
            : frame.error,
        );
        return;
      }
      this.sendRegister();
      return;
    }

    switch (frame.type) {
      case 'mcp_registered': {
        if (frame.server !== this.serverName) return;
        if (this.registerTimer) {
          clearTimeout(this.registerTimer);
          this.registerTimer = undefined;
        }
        // Reset the reconnect streak only once the bridge is actually USABLE.
        // Resetting on `open` instead would let a daemon that accepts sockets
        // and then drops them retry at the base delay forever, never reaching
        // the reconnect budget.
        // 日本語
        // 再接続の連続失敗回数は、ブリッジが実際に「使える」状態になって初めてリセットする。
        // `open` でリセットすると、ソケットを受け付けてはすぐ切断するデーモンに対して
        // 基準の待ち時間で永遠に再試行し続け、再接続の上限に到達しなくなる。
        this.reconnectAttempts = 0;
        // Same for the register budget: it bounds CONSECUTIVE failures, so a
        // bridge that has been healthy for hours keeps its full retry budget
        // for the next daemon-side removal.
        // 日本語
        // 登録の試行回数も同様: これは「連続した」失敗を制限するものなので、何時間も健全だった
        // ブリッジは、次にデーモン側で登録が削除されたときに再試行枠をすべて使える。
        this.registerAttempts = 0;
        this.setState({
          phase: 'connected',
          toolCount: typeof frame.toolCount === 'number' ? frame.toolCount : 0,
        });
        return;
      }
      case 'mcp_error': {
        const message = String(frame.message ?? 'unknown error');
        if (frame.code === 'register_failed') {
          if (this.registerTimer) {
            clearTimeout(this.registerTimer);
            this.registerTimer = undefined;
          }
          void this.retryRegister(message);
          return;
        }
        if (frame.code === 'already_registered') {
          // Only this bridge's own earlier frame on this connection can
          // produce the code (the registrar is per-connection and the
          // cross-tab lock blocks a peer bridge): that attempt's add is
          // still in flight at the daemon, whose deadline far exceeds our
          // register timeout. Wait that attempt out instead of failing on
          // our duplicate; the re-arm must not consume the attempt budget
          // while the in-flight add is alive.
          // 日本語
          // このコードを生じうるのは、この接続上でこのブリッジ自身が以前送ったフレームだけ
          // （登録管理は接続ごとで、タブ間ロックが他のブリッジを締め出している）: その試行の
          // 追加処理がデーモン側でまだ進行中であり、そちらの期限はこちらの登録タイムアウトよりずっと長い。
          // 重複送信を理由に失敗とせず、その試行の結果を待つ。追加処理が生きている間の再設定で
          // 試行枠を消費してはいけない。
          if (this.registerTimer) {
            clearTimeout(this.registerTimer);
            this.registerTimer = undefined;
          }
          this.registerTimer = setTimeout(() => {
            this.registerTimer = undefined;
            if (this.stopped || this.state.phase !== 'registering') return;
            // Probe again without a re-warm (the daemon already holds our
            // name; only its ack is missing) and without consuming the
            // consecutive-failure budget: the in-flight add's own deadline is
            // an order of magnitude above this window, and its eventual
            // register_failed is what ends the wait.
            // 日本語
            // 再ウォームアップなしでもう一度問い合わせる（デーモンは既にこの名前を保持しており、
            // 足りないのは ack だけ）。連続失敗の枠も消費しない: 進行中の追加処理自体の期限は
            // この待ち時間より 1 桁長く、最終的にそれが返す register_failed が待機を終わらせる。
            // 【補足】sendRegister() が registerAttempts を +1 するので、先に -1 して相殺している。
            this.registerAttempts = Math.max(0, this.registerAttempts - 1);
            this.sendRegister();
          }, this.options.registerTimeoutMs ?? DEFAULTS.registerTimeoutMs);
          return;
        }
        if (frame.code === 'rate_limited') {
          // The daemon shed this one frame to keep service up; the connection
          // and the registration stay live. While registering, join the
          // retry budget; while connected, the agent-side request fails
          // through the registrar's own timeout. Terminating the bridge here
          // would turn a single shed frame into a session-level outage of
          // every tool until a manual reconnect.
          // 日本語
          // デーモンはサービス維持のためにこのフレーム 1 つだけを切り捨てた（shed）。接続と登録は
          // 生きている。登録中なら再試行枠に合流し、接続済みなら、エージェント側の要求は
          // 登録管理側のタイムアウトで失敗する。ここでブリッジを終了させると、1 つのフレームの
          // 切り捨てが、手動で再接続するまで全ツールが使えないセッション単位の障害に化けてしまう。
          if (this.state.phase === 'registering') {
            void this.retryRegister(message);
          }
          return;
        }
        this.fail(String(frame.code ?? 'mcp_error'), message);
        return;
      }
      case 'mcp_message': {
        await this.answerRpc(frame);
        return;
      }
      default:
        // ACP session traffic we did not ask for; ignore it.
        // 要求していない ACP のセッション通信。無視する。
        return;
    }
  }

  // 【補足】mcp_message の payload（MCP の JSON-RPC 要求）を LocalFilesMcpServer.handle() に渡し、
  // 応答を同じ id・server 名の mcp_message フレームに包んで送り返す。
  // id はデーモン側の対応表（correlation table）で要求と応答を結びつけるためのもの。
  // handle() が例外を投げた場合は JSON-RPC の -32603（Internal error）として返す。
  private async answerRpc(frame: InboundFrame): Promise<void> {
    const id = frame.id;
    const payload = frame.payload;
    if (
      typeof id !== 'string' ||
      payload === null ||
      typeof payload !== 'object'
    ) {
      return;
    }
    // One connection may host several client-side servers; answering a frame
    // addressed to another one would reply with the wrong catalogue.
    // 日本語
    // 1 本の接続に複数のクライアント側サーバーが載ることがある。別のサーバー宛てのフレームに
    // 応答すると、間違ったツール一覧で答えてしまう。
    if (frame.server !== undefined && frame.server !== this.serverName) return;
    const socket = this.socket;
    let reply: JsonRpcResponse | undefined;
    try {
      reply = await this.options.server.handle(payload as JsonRpcRequest);
    } catch (err) {
      const requestId = (payload as { id?: unknown }).id;
      reply = {
        jsonrpc: '2.0',
        id:
          typeof requestId === 'string' || typeof requestId === 'number'
            ? requestId
            : null,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
    // Notifications get no reply; sending one would confuse the daemon's
    // correlation table.
    // 日本語
    // 通知には応答しない。応答を送るとデーモン側の対応表（correlation table）を混乱させる。
    if (reply === undefined) return;
    // A disconnect (or a recycle) landed while the tool ran: the reply has
    // nowhere honest to go, and answering on a replaced socket would mix
    // two connections' traffic.
    // 日本語
    // ツール実行中に切断（または再生成）が起きた: その応答には正当な送り先が無く、
    // 置き換え後のソケットで応答すると 2 本の接続の通信が混ざってしまう。
    if (this.stopped || this.socket !== socket) return;
    this.send({
      type: 'mcp_message',
      id,
      server: this.serverName,
      payload: reply,
    });
  }

  // 【補足】ソケットが閉じたときの処理。自分で閉じた（teardown/recycle で socket を先に
  // undefined にした）場合は何もせず、予期しない切断なら再接続をスケジュールする。
  private async onClose(code: number, reason: string): Promise<void> {
    this.clearTimers();
    const wasSocket = this.socket;
    this.socket = undefined;
    if (this.stopped) return;
    // Already detached: this is the close event answering our own teardown or
    // recycle, not a dropped connection.
    // 日本語
    // 既に切り離し済み: これは自分自身の後片付けや再生成に対する close イベントであり、
    // 接続が切れたわけではない。
    if (wasSocket === undefined) return;
    await this.scheduleReconnect(code, reason);
  }

  /**
   * Drop a socket that is still open but useless (an initialize that never
   * answered) and reconnect. Detaching before `close()` is what keeps the
   * resulting close event from being handled a second time.
   *
   * 日本語
   * まだ開いているが役に立たないソケット（initialize に応答が無いもの）を捨てて再接続する。
   * `close()` の前に切り離しておくことで、その結果として届く close イベントが
   * 二重に処理されないようにしている。
   */
  private recycleSocket(reason: string): void {
    const socket = this.socket;
    this.socket = undefined;
    this.clearTimers();
    socket?.close();
    if (this.stopped) return;
    void this.scheduleReconnect(0, reason);
  }

  // 【補足】再接続の段取り。
  // 1. 可用性監視があればヘルスチェックし、デーモン自体が落ちているなら回数を数えずに
  //    reconnecting(attempt 0) にして connect()（その中で復旧を待つ）。
  // 2. デーモンは生きているのに切れた場合は回数を数え、上限超過なら failed で終了。
  // 3. それ以外は指数バックオフ（500ms, 1s, 2s, …、最大 15 秒）待ってから connect()。
  private async scheduleReconnect(code: number, reason: string): Promise<void> {
    if (this.availability) {
      await this.availability.check();
      if (this.stopped) return;
      if (this.availability.getSnapshot() !== 'available') {
        this.reconnectAttempts = 0;
        this.setState({ phase: 'reconnecting', attempt: 0, reason });
        await this.connect();
        return;
      }
    }
    this.reconnectAttempts += 1;
    const max =
      this.options.maxReconnectAttempts ?? DEFAULTS.maxReconnectAttempts;
    if (this.reconnectAttempts > max) {
      this.setState({
        phase: 'failed',
        code: 'disconnected',
        message: `lost the daemon connection after ${max} reconnect attempt(s) (last: ${reason || `code ${code}`})`,
      });
      this.teardown();
      return;
    }
    const base =
      this.options.reconnectBaseDelayMs ?? DEFAULTS.reconnectBaseDelayMs;
    const backoff = Math.min(base * 2 ** (this.reconnectAttempts - 1), 15_000);
    this.setState({
      phase: 'reconnecting',
      attempt: this.reconnectAttempts,
      reason: reason || `code ${code}`,
    });
    await this.delay(backoff);
    await this.connect();
  }

  // 【補足】致命的エラー: failed 状態（コードとメッセージ付き）にして後片付けする。停止済みなら何もしない。
  private fail(code: string, cause: unknown): void {
    if (this.stopped) return;
    this.setState({
      phase: 'failed',
      code,
      message: cause instanceof Error ? cause.message : String(cause ?? code),
    });
    this.teardown();
  }

  private send(frame: Record<string, unknown>): void {
    try {
      this.socket?.send(JSON.stringify(frame));
    } catch {
      // A send on a closing socket surfaces as the close event, which already
      // drives the reconnect path.
      // 日本語
      // 閉じかけのソケットへの送信失敗は close イベントとして表面化し、それが既に再接続経路を動かす。
    }
  }
}

// 【補足】WebSocket のメッセージデータ（Blob / ArrayBuffer / TypedArray）を文字列に変換する。
// それ以外の型なら undefined（そのフレームは無視される）。
async function stringifyData(data: unknown): Promise<string | undefined> {
  if (typeof Blob !== 'undefined' && data instanceof Blob) return data.text();
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );
  }
  return undefined;
}
