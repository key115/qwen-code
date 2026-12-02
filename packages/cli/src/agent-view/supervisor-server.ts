/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Agent View supervisor のソケットサーバー（通信層）。
// Unix ドメインソケット（Windows では名前付きパイプ）で待ち受け、改行区切り JSON（JSON Lines）の
// 要求を 1 接続 1 要求で受け取り、検証（プロトコル版・op 名・認証）してハンドラーに振り分け、応答を 1 行返して切断する。
// attachStream（端末の入出力）と subscribe（イベント購読）だけは接続を張り続ける「ストリーミング操作」。
// - 生成元: ./supervisor-runner.ts の runAgentViewSupervisor()。
// - ハンドラー実装: ./supervisor-process.ts の createAgentViewSupervisorHandler()。
// - クライアント側（要求の組み立て・型定義）: ./supervisor-client.ts。
// shutdown 中に新しい操作を受け付けないための「ゲート」（SupervisorOperationGate）もここにある。
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as path from 'node:path';
import { AGENT_VIEW_PROTOCOL_VERSION } from './protocol.js';
import type {
  AgentViewSupervisorOperation,
  AgentViewSupervisorRequestMap,
  AgentViewSupervisorResponse,
} from './supervisor-client.js';

// 【補足】条件型（conditional type）で、操作ごとのハンドラーメソッドの型を作る。
// 要求パラメーター型が undefined を許す op なら引数を省略可能（params?）、そうでなければ必須にする。
// Java のオーバーロードに近いことを型レベルで表現している。戻り値は同期値でも Promise でもよい。
type AgentViewSupervisorHandlerMethod<Op extends AgentViewSupervisorOperation> =
  undefined extends AgentViewSupervisorRequestMap[Op]
    ? (params?: AgentViewSupervisorRequestMap[Op]) => Promise<unknown> | unknown
    : (params: AgentViewSupervisorRequestMap[Op]) => Promise<unknown> | unknown;

// 【補足】サーバーが呼び出すハンドラーの契約。status/list/shutdown だけ必須で、他は任意（`?`）。
// 未実装の op には not_implemented エラーを返す。subscribe/attachStream はソケット自体を受け取り、
// ハンドラー側で接続を保持してデータを流し続ける。
export interface AgentViewSupervisorHandler {
  status: AgentViewSupervisorHandlerMethod<'status'>;
  list: AgentViewSupervisorHandlerMethod<'list'>;
  shutdown: AgentViewSupervisorHandlerMethod<'shutdown'>;
  subscribe?(
    params: AgentViewSupervisorRequestMap['subscribe'],
    socket: net.Socket,
    requestId: string,
  ): Promise<void> | void;
  dispatch?: AgentViewSupervisorHandlerMethod<'dispatch'>;
  adopt?: AgentViewSupervisorHandlerMethod<'adopt'>;
  workerEvent?: AgentViewSupervisorHandlerMethod<'workerEvent'>;
  workerControl?: AgentViewSupervisorHandlerMethod<'workerControl'>;
  attachStream?(
    params: AgentViewSupervisorRequestMap['attachStream'],
    socket: net.Socket,
    requestId: string,
  ): Promise<void> | void;
  resize?: AgentViewSupervisorHandlerMethod<'resize'>;
  peek?: AgentViewSupervisorHandlerMethod<'peek'>;
  send?: AgentViewSupervisorHandlerMethod<'send'>;
  answer?: AgentViewSupervisorHandlerMethod<'answer'>;
  logs?: AgentViewSupervisorHandlerMethod<'logs'>;
  stop?: AgentViewSupervisorHandlerMethod<'stop'>;
  kill?: AgentViewSupervisorHandlerMethod<'kill'>;
  respawn?: AgentViewSupervisorHandlerMethod<'respawn'>;
  remove?: AgentViewSupervisorHandlerMethod<'remove'>;
  pin?: AgentViewSupervisorHandlerMethod<'pin'>;
  rename?: AgentViewSupervisorHandlerMethod<'rename'>;
}

// 【補足】ワーカーからのサイドバンド操作（workerEvent / workerControl）を認可する関数の型。
// これらは supervisor 共通の authToken ではなく、セッションごとのワーカートークンで認可する
// （実装は supervisor-runner.ts の authorizeSideband）。
export type AgentViewSidebandAuthorizer = (
  op: 'workerEvent' | 'workerControl',
  params: Record<string, unknown> | undefined,
) => boolean | Promise<boolean>;

export interface AgentViewSupervisorServerOptions {
  socketPath: string;
  authToken?: string;
  authorizeSideband?: AgentViewSidebandAuthorizer;
}

export interface AgentViewSupervisorServerHandle {
  socketPath: string;
  listen(): Promise<void>;
  close(): Promise<void>;
}

// 【補足】要求 1 行の上限（1 MiB）。超えたら接続を破棄し、巨大入力によるメモリ枯渇を防ぐ。
// DRAIN_TIMEOUT は shutdown 時に実行中の操作の完了を待つ上限。
const MAX_SUPERVISOR_REQUEST_LINE_BYTES = 1024 * 1024;
const SUPERVISOR_OPERATION_DRAIN_TIMEOUT_MS = 30_000;

// 【補足】ソケットサーバーを生成する（listen はまだしない）。接続ごとの流れ:
// 1. 受信データをバッファに連結し、最初の改行（0x0a）までを 1 行の要求として切り出す。
// 2. socket.pause() で以降の受信を止めてから respondToLine() に処理を渡す（void で await しない＝投げっぱなし）。
// 3. 改行の後ろに残ったバイト（remaining）は、ストリーミング操作で端末入力として使うため引き渡す。
// sockets セットは close() 時に生きている接続をまとめて破棄するために保持する。
export function createAgentViewSupervisorServer(
  handler: AgentViewSupervisorHandler,
  options: AgentViewSupervisorServerOptions,
): AgentViewSupervisorServerHandle {
  const sockets = new Set<net.Socket>();
  const operationGate = new SupervisorOperationGate();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let buffer = Buffer.alloc(0);

    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.byteLength > MAX_SUPERVISOR_REQUEST_LINE_BYTES) {
        socket.destroy();
        return;
      }
      const newline = buffer.indexOf(0x0a);
      if (newline === -1) return;

      const line = buffer.subarray(0, newline).toString('utf8');
      const remaining = buffer.subarray(newline + 1);
      socket.pause();
      void respondToLine(
        line,
        handler,
        socket,
        options.authToken,
        options.authorizeSideband,
        remaining,
        operationGate,
      );
    });
  });

  return {
    socketPath: options.socketPath,
    // 【補足】listen: 古いソケットファイルを片付けてから待ち受けを開始し、Unix ソケットなら
    // パーミッションを 0600（所有者のみ読み書き）にする。chmod に失敗したらサーバーを閉じて失敗扱い（安全側）。
    // 起動後の 'error' は空ハンドラーで受け流し、未処理例外でプロセスが落ちないようにしている。
    async listen() {
      await prepareSocketPath(options.socketPath);
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(options.socketPath, () => {
          server.off('error', reject);
          server.on('error', () => {});
          if (isWindowsPipePath(options.socketPath)) {
            resolve();
            return;
          }
          fs.chmod(options.socketPath, 0o600).then(resolve, (error) => {
            server.close(() => reject(error));
          });
        });
      });
    },
    async close() {
      await new Promise<void>((resolve, reject) => {
        for (const socket of sockets) {
          socket.destroy();
        }
        if (!server.listening) {
          resolve();
          return;
        }
        server.close((error) => (error ? reject(error) : resolve()));
      });
      await removeSocketPath(options.socketPath);
    },
  };
}

// 【補足】1 回分の（非ストリーミング）要求を検証して処理し、応答オブジェクトを返す。検証の順序:
// 1. 形式（オブジェクトで id が文字列か）→ invalid_request
// 2. プロトコル版の互換性 → incompatible_protocol
// 3. op 名が既知か → invalid_request
// 4. 認証（通常 op は authToken、サイドバンド op はワーカートークン）→ unauthorized
// 5. ストリーミング専用 op がここに来たら not_implemented（ストリーム用ソケットが必要）
// 6. ハンドラー呼び出し。例外は internal_error として応答に変換し、呼び出し元へは投げない。
// invoke 引数は実行ラッパーで、サーバーからは SupervisorOperationGate.run が渡される（テストでは省略可）。
export async function handleAgentViewSupervisorRequest(
  request: unknown,
  handler: AgentViewSupervisorHandler,
  authToken?: string,
  authorizeSideband?: AgentViewSidebandAuthorizer,
  invoke: (
    op: AgentViewSupervisorOperation,
    action: () => Promise<unknown> | unknown,
  ) => Promise<unknown> = async (_op, action) => action(),
): Promise<AgentViewSupervisorResponse> {
  if (!isRecord(request) || typeof request['id'] !== 'string') {
    return errorResponse('', 'invalid_request', 'Invalid supervisor request.');
  }
  if (!isCompatibleProtocolRequest(request)) {
    return errorResponse(
      request['id'],
      'incompatible_protocol',
      `Unsupported Agent View protocol version ${String(request['protocolVersion'])}. Expected ${AGENT_VIEW_PROTOCOL_VERSION}.`,
    );
  }

  const op = request['op'];
  if (!isSupervisorOperation(op)) {
    return errorResponse(
      request['id'],
      'invalid_request',
      'Unknown supervisor operation.',
    );
  }
  if (
    !(await isAuthorizedSupervisorRequest(
      request,
      authToken,
      authorizeSideband,
    ))
  ) {
    return errorResponse(
      request['id'],
      'unauthorized',
      'Agent View supervisor authentication failed.',
    );
  }
  if (op === 'attachStream') {
    return errorResponse(
      request['id'],
      'not_implemented',
      'Agent View attachStream requires a streaming socket.',
    );
  }
  if (op === 'subscribe') {
    return errorResponse(
      request['id'],
      'not_implemented',
      'Agent View subscribe requires a streaming socket.',
    );
  }

  try {
    const params = parseSupervisorParams(op, request['params']);
    if (!handler[op]) {
      return errorResponse(
        request['id'],
        'not_implemented',
        `Agent View ${op} is not implemented yet.`,
      );
    }
    const method = handler[op] as
      | ((
          params: Record<string, unknown> | undefined,
        ) => Promise<unknown> | unknown)
      | undefined;
    const result = await invoke(op, () => method?.call(handler, params));
    return {
      id: request['id'],
      ok: true,
      result,
    };
  } catch (error) {
    return errorResponse(
      request['id'],
      'internal_error',
      error instanceof Error ? error.message : 'Supervisor request failed.',
    );
  }
}

interface ParsedRequest {
  id: string;
  protocolVersion?: number;
  authToken?: string;
  op: string;
  params?: Record<string, unknown>;
}

// 【補足】shutdown と通常操作の順序を制御するゲート。状態遷移は running → draining → closed。
// - shutdown 要求: 状態を draining にし、実行中の操作がすべて終わるのを待ってから shutdown 本体を実行する。
//   30 秒以内に終わらなければ待機がタイムアウト例外になり、shutdown 本体は実行されずに失敗する。
//   2 回目以降の shutdown は同じ Promise を返す（重複実行しない）。
//   待機または本体が失敗したら running に戻し、shutdownPromise も消して再試行できるようにする。
// - status / workerEvent / workerControl: draining 中でも通す（ワーカーの終了通知などが届かないと
//   シャットダウン自体が進まないため）。【推測】
// - その他の操作: running 以外なら拒否し、running なら active セットに登録して完了を追跡する。
class SupervisorOperationGate {
  private state: 'running' | 'draining' | 'closed' = 'running';
  private readonly active = new Set<Promise<unknown>>();
  private shutdownPromise: Promise<unknown> | undefined;

  async run(
    op: AgentViewSupervisorOperation,
    action: () => Promise<unknown> | unknown,
  ): Promise<unknown> {
    if (op === 'shutdown') {
      if (this.shutdownPromise) return this.shutdownPromise;
      this.state = 'draining';
      this.shutdownPromise = this.drainAndShutdown(action);
      return this.shutdownPromise;
    }
    if (isDrainSafeOperation(op)) {
      return action();
    }
    if (this.state !== 'running') {
      throw new Error('Agent View supervisor is shutting down.');
    }
    const operation = Promise.resolve().then(action);
    this.active.add(operation);
    try {
      return await operation;
    } finally {
      this.active.delete(operation);
    }
  }

  private async drainAndShutdown(
    action: () => Promise<unknown> | unknown,
  ): Promise<unknown> {
    try {
      await waitForSupervisorOperations(this.active);
      const result = await action();
      this.state = 'closed';
      return result;
    } catch (error) {
      this.state = 'running';
      this.shutdownPromise = undefined;
      throw error;
    }
  }

  // 【補足】新しいストリームを開始してよいか。attachStream は running 中だけ、
  // subscribe（イベント購読）は shutdown 中でも許可する（【推測】終了イベントを受け取れるように）。
  // なお現状の respondToLine() は attachStream のときだけこのメソッドを呼んでいる。
  canStartStream(op: 'attachStream' | 'subscribe'): boolean {
    return this.state === 'running' || op === 'subscribe';
  }
}

// 【補足】実行中の操作すべての決着（成功・失敗を問わない allSettled）と、30 秒のタイムアウトを競わせる。
// タイマーは unref() してプロセス終了を妨げず、finally で必ず解除する。
async function waitForSupervisorOperations(
  active: ReadonlySet<Promise<unknown>>,
): Promise<void> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      Promise.allSettled([...active]).then(() => undefined),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () =>
            reject(
              new Error(
                'Agent View supervisor shutdown timed out while waiting for active operations.',
              ),
            ),
          SUPERVISOR_OPERATION_DRAIN_TIMEOUT_MS,
        );
        timeout.unref?.();
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function isDrainSafeOperation(op: AgentViewSupervisorOperation): boolean {
  return op === 'status' || op === 'workerEvent' || op === 'workerControl';
}

// 【補足】受信した 1 行を処理して応答する。
// - attachStream / subscribe で、かつハンドラーが実装済みなら handleStreamingOp へ（接続は維持）。
// - それ以外は handleAgentViewSupervisorRequest で処理し、応答 JSON を 1 行書いて socket.end() で切断する。
// parseRequestLine が失敗した（undefined）場合は JSON.parse(line) を再度試し、その例外を invalid_json に変換する。
// 応答のシリアライズ失敗（循環参照など）も internal_error に置き換えて必ず 1 行返す。
async function respondToLine(
  line: string,
  handler: AgentViewSupervisorHandler,
  socket: net.Socket,
  authToken: string | undefined,
  authorizeSideband: AgentViewSidebandAuthorizer | undefined,
  remaining: Buffer,
  operationGate: SupervisorOperationGate,
): Promise<void> {
  const request = parseRequestLine(line);
  if (
    request &&
    request.op === 'attachStream' &&
    typeof handler.attachStream === 'function'
  ) {
    if (!operationGate.canStartStream('attachStream')) {
      socket.end(
        `${JSON.stringify(
          errorResponse(
            request.id,
            'internal_error',
            'Agent View supervisor is shutting down.',
          ),
        )}\n`,
      );
      return;
    }
    await handleStreamingOp(
      request,
      socket,
      authToken,
      remaining,
      'attachStream',
      handler.attachStream.bind(handler),
      'Attach stream failed.',
    );
    return;
  }

  if (
    request &&
    request.op === 'subscribe' &&
    typeof handler.subscribe === 'function'
  ) {
    await handleStreamingOp(
      request,
      socket,
      authToken,
      remaining,
      'subscribe',
      handler.subscribe.bind(handler),
      'Subscribe failed.',
    );
    return;
  }

  let response: AgentViewSupervisorResponse;
  try {
    response = await handleAgentViewSupervisorRequest(
      request ?? JSON.parse(line),
      handler,
      authToken,
      authorizeSideband,
      operationGate.run.bind(operationGate),
    );
  } catch {
    response = errorResponse('', 'invalid_json', 'Invalid JSON request.');
  }
  let payload: string;
  try {
    payload = JSON.stringify(response);
  } catch {
    payload = JSON.stringify(
      errorResponse(
        response.id,
        'internal_error',
        'Response serialization failed.',
      ),
    );
  }
  socket.end(`${payload}\n`);
}

// 【補足】ストリーミング操作の共通処理。プロトコル版と authToken を確認した後、
// サーバー側の 'data' リスナーを外してソケットの所有権をハンドラーへ渡す。
// 以後の読み書きはハンドラー（supervisor-process.ts）が直接行う。失敗時だけエラー応答を 1 行返して閉じる。
// 注意: ここでの認証は authToken のみで、サイドバンド用の認可（authorizeSideband）は使わない。
async function handleStreamingOp<Op extends 'attachStream' | 'subscribe'>(
  request: ParsedRequest,
  socket: net.Socket,
  authToken: string | undefined,
  remaining: Buffer,
  op: Op,
  method: (
    params: AgentViewSupervisorRequestMap[Op],
    socket: net.Socket,
    requestId: string,
  ) => Promise<void> | void,
  fallbackErrorMessage: string,
): Promise<void> {
  if (!isCompatibleParsedRequest(request)) {
    socket.end(
      `${JSON.stringify(
        errorResponse(
          request.id,
          'incompatible_protocol',
          `Unsupported Agent View protocol version ${String(request.protocolVersion)}. Expected ${AGENT_VIEW_PROTOCOL_VERSION}.`,
        ),
      )}\n`,
    );
    return;
  }
  if (!isAuthorizedParsedRequest(request, authToken)) {
    socket.end(
      `${JSON.stringify(
        errorResponse(
          request.id,
          'unauthorized',
          'Agent View supervisor authentication failed.',
        ),
      )}\n`,
    );
    return;
  }
  socket.removeAllListeners('data');
  if (remaining.byteLength > 0) {
    // Preserve terminal bytes that arrived in the same packet as the request.
    //
    // 日本語
    // リクエストと同じパケットに届いた端末のバイト列を保持する。
    socket.unshift(remaining);
  }
  // Leave the socket paused; the handler resumes it once its data listener is
  // attached. Resuming here would drop bytes for a handler that awaits first.
  //
  // 日本語
  // ソケットは一時停止したままにし、ハンドラーがデータリスナーを登録してから再開する。
  // ここで再開すると、ハンドラーが最初に await する場合にバイトが失われる。
  try {
    await method(parseSupervisorParams(op, request.params), socket, request.id);
  } catch (error) {
    socket.end(
      `${JSON.stringify(
        errorResponse(
          request.id,
          'internal_error',
          error instanceof Error ? error.message : fallbackErrorMessage,
        ),
      )}\n`,
    );
  }
}

// 【補足】listen 前の準備。ディレクトリを 0700 で作り、既存のソケットファイルがあれば:
// - 接続できる（別の supervisor が稼働中）→ EADDRINUSE で失敗（二重起動を防ぐ）。
// - 接続できない（前回の異常終了の残骸）→ 削除して作り直せるようにする。
// Windows の名前付きパイプはファイルではないので何もしない。
async function prepareSocketPath(socketPath: string): Promise<void> {
  if (isWindowsPipePath(socketPath)) return;
  const socketDir = path.dirname(socketPath);
  await fs.mkdir(socketDir, { recursive: true, mode: 0o700 });
  if (!(await socketPathExists(socketPath))) return;
  if (await canConnect(socketPath)) {
    const error = new Error(
      `Agent View supervisor socket is already in use: ${socketPath}`,
    ) as NodeJS.ErrnoException;
    error.code = 'EADDRINUSE';
    throw error;
  }
  await removeSocketPath(socketPath);
}

async function removeSocketPath(socketPath: string): Promise<void> {
  if (isWindowsPipePath(socketPath)) return;
  try {
    await fs.unlink(socketPath);
  } catch (error) {
    if (!isNodeError(error) || error.code !== 'ENOENT') {
      throw error;
    }
  }
}

function errorResponse(
  id: string,
  code: string,
  message: string,
): AgentViewSupervisorResponse {
  return {
    id,
    ok: false,
    error: { code, message },
  };
}

// 【補足】params がオブジェクトならそのまま、そうでなければ undefined として op ごとの型にキャストする。
// 中身のフィールド検証はここでは行わず、各ハンドラー側に任されている。
function parseSupervisorParams<Op extends AgentViewSupervisorOperation>(
  _op: Op,
  params: unknown,
): AgentViewSupervisorRequestMap[Op] {
  return (
    isRecord(params) ? params : undefined
  ) as AgentViewSupervisorRequestMap[Op];
}

// 【補足】型ガード（`value is ...`）。true を返した分岐では TypeScript が value を
// AgentViewSupervisorOperation として扱う（Java の instanceof 後のキャスト不要に近い）。
function isSupervisorOperation(
  value: unknown,
): value is AgentViewSupervisorOperation {
  return (
    value === 'status' ||
    value === 'list' ||
    value === 'subscribe' ||
    value === 'shutdown' ||
    value === 'dispatch' ||
    value === 'adopt' ||
    value === 'workerEvent' ||
    value === 'workerControl' ||
    value === 'attachStream' ||
    value === 'resize' ||
    value === 'peek' ||
    value === 'send' ||
    value === 'answer' ||
    value === 'logs' ||
    value === 'stop' ||
    value === 'kill' ||
    value === 'respawn' ||
    value === 'remove' ||
    value === 'pin' ||
    value === 'rename'
  );
}

// 【補足】要求行を JSON として解析し、必要なフィールドだけ型を確かめて ParsedRequest に詰め直す。
// 解析できない・id が無い場合は undefined（例外は投げない）。
function parseRequestLine(line: string): ParsedRequest | undefined {
  try {
    const parsed = JSON.parse(line) as unknown;
    if (!isRecord(parsed) || typeof parsed['id'] !== 'string') {
      return undefined;
    }
    return {
      id: parsed['id'],
      ...(typeof parsed['protocolVersion'] === 'number'
        ? { protocolVersion: parsed['protocolVersion'] }
        : {}),
      op: typeof parsed['op'] === 'string' ? parsed['op'] : '',
      ...(typeof parsed['authToken'] === 'string'
        ? { authToken: parsed['authToken'] }
        : {}),
      ...(isRecord(parsed['params']) ? { params: parsed['params'] } : {}),
    };
  } catch {
    return undefined;
  }
}

function isWindowsPipePath(socketPath: string): boolean {
  return socketPath.startsWith('\\\\.\\pipe\\');
}

async function socketPathExists(socketPath: string): Promise<boolean> {
  try {
    // lstat (not stat) so a symlink at a shared-dir path is seen as the link
    // itself rather than its target.
    //
    // 日本語
    // 共有ディレクトリのパスにシンボリックリンクがある場合に、
    // リンク先ではなくリンク自体を検査できるよう lstat を使う。
    await fs.lstat(socketPath);
    return true;
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return false;
    throw error;
  }
}

// 【補足】ソケットに 250ms 以内に接続できるかを試す。settled フラグで connect/error/タイムアウトの
// どれか最初の 1 つだけが結果を決めるようにしている。
async function canConnect(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection(socketPath);
    let settled = false;
    function finish(result: boolean) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.removeAllListeners();
      socket.destroy();
      resolve(result);
    }

    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    const timeout = setTimeout(() => finish(false), 250);
  });
}

// 【補足】protocolVersion が未指定（古いクライアント）か、現在の版と一致すれば互換とみなす。
function isCompatibleProtocolRequest(
  request: Record<string, unknown>,
): boolean {
  return (
    request['protocolVersion'] === undefined ||
    request['protocolVersion'] === AGENT_VIEW_PROTOCOL_VERSION
  );
}

function isCompatibleParsedRequest(request: {
  protocolVersion?: number;
}): boolean {
  return (
    request.protocolVersion === undefined ||
    request.protocolVersion === AGENT_VIEW_PROTOCOL_VERSION
  );
}

async function isAuthorizedSupervisorRequest(
  request: Record<string, unknown>,
  authToken: string | undefined,
  authorizeSideband: AgentViewSidebandAuthorizer | undefined,
): Promise<boolean> {
  // 【補足】サーバーに authToken が設定されていなければ通常 op は全許可、設定されていれば完全一致を要求する。
  const op = request['op'];
  if (isWorkerSidebandOperation(op)) {
    // Fail closed: sideband ops carry prompt text and approval outcomes, so
    // reject them until a per-session token validator is registered.
    //
    // 日本語
    // サイドバンド操作ではプロンプト本文と承認結果を扱うため、
    // セッションごとのトークン検証処理が登録されるまでは、安全のため拒否する。
    if (!authorizeSideband) return false;
    return authorizeSideband(
      op,
      isRecord(request['params']) ? request['params'] : undefined,
    );
  }
  if (!authToken) return true;
  return request['authToken'] === authToken;
}

function isAuthorizedParsedRequest(
  request: { op: string; authToken?: string },
  authToken: string | undefined,
): boolean {
  if (!authToken) return true;
  return request.authToken === authToken;
}

function isWorkerSidebandOperation(
  op: unknown,
): op is 'workerEvent' | 'workerControl' {
  return op === 'workerEvent' || op === 'workerControl';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}
