/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Agent View 監視デーモン（supervisor）と通信するクライアント側。
// 通信路は net.createConnection(socketPath) によるローカルソケット（IPC）で、プロトコルは
// 「1 行 = 1 つの JSON（改行区切り JSON, NDJSON）」の要求/応答方式。
// 提供する機能:
//   - requestAgentViewSupervisor / callAgentViewSupervisor: 1 回きりの要求→応答（RPC）
//   - subscribeAgentViewSupervisor: 変更通知（'changed' イベント）の購読
//   - attachAgentViewSupervisorTerminal: セッションの端末にアタッチし、手元の stdin/stdout と双方向中継
// 主な呼び出し元: supervisor-runner.ts（クライアントハンドルの各メソッド）、
// worker-sideband.ts（ワーカーから supervisor へのイベント通知）。サーバー側は supervisor-server.ts。
import type { Readable, Writable } from 'node:stream';
import * as net from 'node:net';
import { AGENT_VIEW_PROTOCOL_VERSION } from './protocol.js';
import type {
  AgentViewSessionSnapshot,
  AgentViewWorkerControlEvent,
  AgentViewWorkerEvent,
} from './protocol.js';
import { bridgeAgentViewTerminal } from './terminal-bridge.js';
import type { AgentViewTerminalBytes } from './terminal-bridge.js';

// 【補足】supervisor が受け付ける操作（op）の一覧。文字列リテラルのユニオン型。
export type AgentViewSupervisorOperation =
  | 'status'
  | 'list'
  | 'subscribe'
  | 'shutdown'
  | 'dispatch'
  | 'adopt'
  | 'workerEvent'
  | 'workerControl'
  | 'attachStream'
  | 'resize'
  | 'peek'
  | 'send'
  | 'answer'
  | 'logs'
  | 'stop'
  | 'kill'
  | 'respawn'
  | 'remove'
  | 'pin'
  | 'rename';

// 【補足】ソケットに書き込む要求 1 行分の形。id で応答と対応付け、protocolVersion で
// クライアントとデーモンのバージョン不一致を検出し、authToken で認証する。
export interface AgentViewSupervisorRequest {
  id: string;
  protocolVersion?: number;
  authToken?: string;
  op: AgentViewSupervisorOperation;
  params?: Record<string, unknown>;
}

export type AgentViewSupervisorResponse =
  | {
      id: string;
      ok: true;
      result: unknown;
    }
  | {
      id: string;
      ok: false;
      error: {
        code: string;
        message: string;
      };
    };

export interface AgentViewSupervisorClientOptions {
  timeoutMs?: number;
  authToken?: string;
}

export interface AgentViewSupervisorSubscriptionOptions
  extends AgentViewSupervisorClientOptions {
  onError?: (error: Error) => void;
}

export interface AgentViewSupervisorAdoptParams
  extends Record<string, unknown> {
  sessionId: string;
  projectCwd: string;
  activeCwd: string;
  approvalMode?: string;
  sandbox?: string;
  terminal: {
    columns: number;
    rows: number;
  };
}

// 【補足】op ごとのパラメータ型と応答型の対応表（RequestMap / ResponseMap）。
// callAgentViewSupervisor の型引数 Op からこの表を引くことで、
// `callAgentViewSupervisor(path, 'resize', {...})` のように op に応じた引数・戻り値の型が
// コンパイル時にチェックされる（Java ならオーバーロードを op の数だけ書くところ）。
export interface AgentViewSupervisorRequestMap {
  status: undefined;
  list: { cwd?: string } | undefined;
  subscribe: undefined;
  shutdown: { keepWorkers?: boolean } | undefined;
  dispatch: { prompt: string; cwd: string };
  adopt: AgentViewSupervisorAdoptParams;
  workerEvent: AgentViewWorkerEvent & { token?: string };
  workerControl: { sessionId: string; token?: string };
  attachStream: { sessionId: string };
  resize: { sessionId: string; columns: number; rows: number };
  peek: { sessionId: string };
  send: { sessionId: string; text: string };
  answer: { sessionId: string; text: string };
  logs: { sessionId: string };
  stop: { sessionId: string };
  kill: { sessionId: string };
  respawn: { sessionId: string } | { all: true };
  remove: { sessionId: string };
  pin: { sessionId: string; pinned?: boolean };
  rename: { sessionId: string; displayName: string };
}

export interface AgentViewSupervisorResponseMap {
  status: unknown;
  list: AgentViewSessionSnapshot[];
  subscribe: { subscribed: true };
  shutdown: unknown;
  dispatch: unknown;
  adopt: unknown;
  workerEvent: unknown;
  workerControl: {
    sessionId: string;
    events: AgentViewWorkerControlEvent[];
  };
  attachStream: unknown;
  resize: unknown;
  peek: unknown;
  send: unknown;
  answer: unknown;
  logs: unknown;
  stop: unknown;
  kill: unknown;
  respawn: unknown;
  remove: unknown;
  pin: unknown;
  rename: unknown;
}

// 【補足】条件型（conditional type）で可変長引数の形を決める。
// params の型が undefined を許す op（status など）なら params を省略可能に、
// そうでなければ必須にする。結果はラベル付きタプル型で、`...args` に展開して使う。
type AgentViewSupervisorCallArgs<Op extends AgentViewSupervisorOperation> =
  undefined extends AgentViewSupervisorRequestMap[Op]
    ? [
        params?: AgentViewSupervisorRequestMap[Op],
        options?: AgentViewSupervisorClientOptions,
      ]
    : [
        params: AgentViewSupervisorRequestMap[Op],
        options?: AgentViewSupervisorClientOptions,
      ];

export interface AgentViewSupervisorAttachOptions {
  stdin?: Readable | AsyncIterable<AgentViewTerminalBytes>;
  stdout?: Writable;
  rawMode?: boolean;
  timeoutMs?: number;
  authToken?: string;
}

export interface AgentViewSupervisorSubscription {
  dispose(): void;
}

// 【補足】購読者へ送られる通知。中身は「何か変わった」ことと時刻だけで、
// 受け取った側が 'list' を呼び直して最新状態を取得する設計【推測】。
export interface AgentViewSupervisorEvent {
  type: 'changed';
  at: string;
}

export class AgentViewSupervisorClientError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = 'AgentViewSupervisorClientError';
  }
}

// 【補足】ソケットに接続して要求を 1 行送り、最初の 1 行の応答を受け取って接続を閉じる低レベル関数。
// - 既定 5 秒でタイムアウト（エラーコード 'timeout'）
// - 応答前に切断されたら 'closed' エラー
// - settled フラグで、タイムアウト・エラー・応答のどれが先でも 1 回だけ resolve/reject する
// 応答の ok:false はここでは例外にせずそのまま返す（例外化は callAgentViewSupervisor の役目）。
export async function requestAgentViewSupervisor(
  socketPath: string,
  request: AgentViewSupervisorRequest,
  options: AgentViewSupervisorClientOptions = {},
): Promise<AgentViewSupervisorResponse> {
  const timeoutMs = options.timeoutMs ?? 5000;
  const requestWithProtocol = {
    ...request,
    protocolVersion: request.protocolVersion ?? AGENT_VIEW_PROTOCOL_VERSION,
  };
  if (options.authToken && requestWithProtocol.authToken === undefined) {
    requestWithProtocol.authToken = options.authToken;
  }

  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let buffer = '';
    let settled = false;

    const timeout = setTimeout(() => {
      finish(
        undefined,
        new AgentViewSupervisorClientError(
          'Timed out waiting for Agent View supervisor response.',
          'timeout',
        ),
      );
      socket.destroy();
    }, timeoutMs);

    const finish = (
      response: AgentViewSupervisorResponse | undefined,
      error?: Error,
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.removeAllListeners();
      if (error) {
        reject(error);
      } else {
        resolve(response as AgentViewSupervisorResponse);
      }
    };

    socket.setEncoding('utf8');
    socket.on('connect', () => {
      socket.write(`${JSON.stringify(requestWithProtocol)}\n`);
    });
    // 【補足】TCP/ソケットのデータは任意の位置で分割されて届くので、
    // 改行が来るまでバッファーに貯めてから 1 行として解析する。
    socket.on('data', (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;

      const line = buffer.slice(0, newline);
      try {
        finish(parseSupervisorResponse(line));
      } catch (error) {
        finish(undefined, error as Error);
      } finally {
        socket.end();
      }
    });
    socket.on('error', (error) => finish(undefined, error));
    socket.on('end', () => {
      finish(
        undefined,
        new AgentViewSupervisorClientError(
          'Agent View supervisor closed before sending a response.',
          'closed',
        ),
      );
    });
  });
}

// 【補足】型安全な RPC 呼び出し。ジェネリクス Op に応じて引数・戻り値の型が決まる。
// ok:false の応答は AgentViewSupervisorClientError（code 付き）として throw する。
export async function callAgentViewSupervisor<
  Op extends AgentViewSupervisorOperation,
>(
  socketPath: string,
  op: Op,
  ...args: AgentViewSupervisorCallArgs<Op>
): Promise<AgentViewSupervisorResponseMap[Op]> {
  const params = args[0] as Record<string, unknown> | undefined;
  const options = args[1];
  const response = await requestAgentViewSupervisor(
    socketPath,
    {
      id: createRequestId(),
      op,
      ...(params ? { params } : {}),
    },
    options,
  );
  if (response.ok) return response.result as AgentViewSupervisorResponseMap[Op];
  throw new AgentViewSupervisorClientError(
    response.error.message,
    response.error.code,
  );
}

// 【補足】セッションの端末にアタッチする。手順:
//   1. 'attachStream' 要求を送り、最初の 1 行（JSON 応答）を待つ（既定 30 秒）
//   2. 応答以降のソケット上のバイト列は PTY の生の出力ストリームになる。
//      応答と同じチャンクに含まれていた余り（leftover）を先に stdout へ書き出す
//   3. stdin を raw モード（キー入力を 1 文字ずつ、Ctrl+C 等も含めそのまま送る）にする
//   4. bridgeAgentViewTerminal（terminal-bridge.ts）で stdin→ソケット、ソケット→stdout を中継。
//      端末サイズ変更は別接続の 'resize' RPC で通知する
//   5. 終了時に raw モードを戻し、ソケットを破棄する（try/finally で必ず実行）
// 呼び出し元: supervisor-runner.ts のクライアントハンドルの attach。
export async function attachAgentViewSupervisorTerminal(
  socketPath: string,
  sessionId: string,
  options: AgentViewSupervisorAttachOptions = {},
): Promise<unknown> {
  const socket = net.createConnection(socketPath);
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const request: AgentViewSupervisorRequest = {
    id: createRequestId(),
    protocolVersion: AGENT_VIEW_PROTOCOL_VERSION,
    ...(options.authToken ? { authToken: options.authToken } : {}),
    op: 'attachStream',
    params: { sessionId },
  };
  try {
    const { response, leftover } = await openAttachStream(socket, request, {
      timeoutMs: options.timeoutMs ?? 30_000,
    });
    if (!response.ok) {
      throw new AgentViewSupervisorClientError(
        response.error.message,
        response.error.code,
      );
    }

    // 【補足】ソケットが閉じたら中断シグナル（AbortSignal）でブリッジを終了させる。
    // error リスナーを空で付けるのは、未処理の 'error' イベントでプロセスが落ちるのを防ぐため
    // （Node.js の EventEmitter は error リスナーが無いと例外を投げる）。
    const controller = new AbortController();
    socket.once('close', () => controller.abort());
    socket.on('error', () => {});

    if (leftover.length > 0) {
      socket.pause();
      await writeToWritable(stdout, leftover);
    }

    const restoreRawMode = setRawMode(stdin, options.rawMode ?? true);
    try {
      return await bridgeAgentViewTerminal({
        stdin,
        stdout,
        pty: {
          write(data) {
            socket.write(data);
          },
          onData(callback) {
            socket.on('data', callback);
            socket.resume();
            return {
              dispose: () => {
                socket.off('data', callback);
              },
            };
          },
          pause() {
            socket.pause();
          },
          resume() {
            socket.resume();
          },
          resize: (size) => {
            void callAgentViewSupervisor(
              socketPath,
              'resize',
              {
                sessionId,
                columns: size.columns,
                rows: size.rows,
              },
              options.authToken ? { authToken: options.authToken } : undefined,
            ).catch(() => {});
          },
        },
        detachSignal: controller.signal,
        onResize: createResizeSource(stdout),
      });
    } finally {
      restoreRawMode();
    }
  } finally {
    socket.destroy();
  }
}

// 【補足】変更通知の購読。接続を張りっぱなしにし、
//   1. 最初の 1 行はハンドシェイク応答（ok でなければエラー通知して切断）
//   2. 以降の各行は {type:'changed', at} イベントとして onEvent に渡す
// エラー・切断は onError に 1 回だけ通知する（dispose 後は通知しない）。
// 戻り値の dispose() で購読を解除する。呼び出し元: supervisor-runner.ts の subscribe。
export function subscribeAgentViewSupervisor(
  socketPath: string,
  onEvent: (event: AgentViewSupervisorEvent) => void,
  options: AgentViewSupervisorSubscriptionOptions = {},
): AgentViewSupervisorSubscription {
  const socket = net.createConnection(socketPath);
  let buffer = '';
  let subscribed = false;
  let disposed = false;
  let errorNotified = false;
  const request: AgentViewSupervisorRequest = {
    id: createRequestId(),
    protocolVersion: AGENT_VIEW_PROTOCOL_VERSION,
    ...(options.authToken ? { authToken: options.authToken } : {}),
    op: 'subscribe',
  };

  const handshakeTimeout = setTimeout(() => {
    notifySubscriptionError(
      new AgentViewSupervisorClientError(
        'Timed out waiting for Agent View subscription handshake.',
        'timeout',
      ),
    );
    socket.destroy();
  }, options.timeoutMs ?? 5000);

  socket.setEncoding('utf8');
  socket.on('connect', () => {
    socket.write(`${JSON.stringify(request)}\n`);
  });
  socket.on('data', (chunk) => {
    buffer += chunk;
    while (true) {
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line) continue;

      if (!subscribed) {
        let response: AgentViewSupervisorResponse;
        try {
          response = parseSupervisorResponse(line);
        } catch (parseError) {
          notifySubscriptionError(
            new AgentViewSupervisorClientError(
              `Invalid subscription response: ${parseError instanceof Error ? parseError.message : String(parseError)}`,
              'invalid_response',
            ),
          );
          socket.destroy();
          return;
        }
        if (!response.ok) {
          notifySubscriptionError(
            new AgentViewSupervisorClientError(
              response.error.message,
              response.error.code,
            ),
          );
          socket.destroy();
          return;
        }
        subscribed = true;
        clearTimeout(handshakeTimeout);
        continue;
      }

      let event: AgentViewSupervisorEvent | undefined;
      try {
        event = parseSupervisorEvent(line);
      } catch {
        continue;
      }
      if (event) {
        try {
          onEvent(event);
        } catch {
          // Keep malformed subscribers from crashing the socket reader.
          //
          // 日本語
          // 購読者のコールバック（onEvent）が例外を投げても、ソケットの読み取り処理が落ちないようにする。
        }
      }
    }
  });
  socket.on('error', (error) => notifySubscriptionError(error));
  socket.on('close', () => {
    clearTimeout(handshakeTimeout);
    notifySubscriptionError(
      new AgentViewSupervisorClientError(
        'Agent View supervisor subscription closed.',
        'closed',
      ),
    );
  });

  return {
    dispose() {
      disposed = true;
      clearTimeout(handshakeTimeout);
      socket.destroy();
    },
  };

  function notifySubscriptionError(error: Error): void {
    if (disposed || errorNotified) return;
    errorNotified = true;
    options.onError?.(error);
  }
}

// 【補足】要求 ID。現在時刻 + 乱数の 16 進表記で、接続内の対応付けに足りる一意性を確保する。
function createRequestId(): string {
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

// 【補足】アタッチ要求のハンドシェイク部分。テキストではなく Buffer のまま受け取り、
// 最初の改行（バイト値 10 = '\n'）までを JSON 応答、残りを leftover（端末出力の先頭）として返す。
// 端末出力は任意のバイト列なので、文字列化せずバイトのまま扱う必要がある。
// finish でリスナーを外すのは、以後のデータを bridge 側の onData に引き渡すため。
function openAttachStream(
  socket: net.Socket,
  request: AgentViewSupervisorRequest,
  options: AgentViewSupervisorClientOptions = {},
): Promise<{ response: AgentViewSupervisorResponse; leftover: Buffer }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let settled = false;
    const timeout = setTimeout(() => {
      finishWithError(
        new AgentViewSupervisorClientError(
          'Timed out waiting for Agent View attach response.',
          'timeout',
        ),
      );
      socket.destroy();
    }, options.timeoutMs ?? 30_000);
    timeout.unref?.();
    const finish = (
      result: { response: AgentViewSupervisorResponse; leftover: Buffer },
      error?: Error,
    ) => {
      if (settled) return;
      settled = true;
      socket.off('connect', onConnect);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('end', onEnd);
      clearTimeout(timeout);
      if (error) {
        reject(error);
      } else {
        resolve(result);
      }
    };
    const onConnect = () => {
      socket.write(`${JSON.stringify(request)}\n`);
    };
    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      const buffer = Buffer.concat(chunks);
      const newline = buffer.indexOf(10);
      if (newline === -1) return;
      try {
        finish({
          response: parseSupervisorResponse(
            buffer.subarray(0, newline).toString('utf8'),
          ),
          leftover: buffer.subarray(newline + 1),
        });
      } catch (error) {
        finishWithError(error as Error);
      }
    };
    const onError = (error: Error) => {
      finishWithError(error);
    };
    const onEnd = () => {
      finishWithError(
        new AgentViewSupervisorClientError(
          'Agent View supervisor closed before attach handshake.',
          'closed',
        ),
      );
    };
    const finishWithError = (error: Error) => {
      finish(
        {
          response: {
            id: request.id,
            ok: false,
            error: { code: 'error', message: error.message },
          },
          leftover: Buffer.alloc(0),
        },
        error,
      );
    };
    socket.on('connect', onConnect);
    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('end', onEnd);
  });
}

// 【補足】stdin が TTY なら raw モードにし、元に戻す関数を返す。
// TTY でない（パイプやテスト）場合は何もしない関数を返す。
function setRawMode(
  stdin: Readable | AsyncIterable<AgentViewTerminalBytes>,
  enabled: boolean,
): () => void {
  const maybeTty = stdin as {
    isTTY?: boolean;
    setRawMode?: (raw: boolean) => void;
  };
  if (
    !enabled ||
    !maybeTty.isTTY ||
    typeof maybeTty.setRawMode !== 'function'
  ) {
    return () => {};
  }
  maybeTty.setRawMode(true);
  return () => maybeTty.setRawMode?.(false);
}

// 【補足】stdout（TTY）の 'resize' イベントを購読し、端末サイズを callback に渡す関数を作る。
// 登録直後にも 1 回現在サイズを通知し、アタッチ開始時点のサイズをワーカーに合わせる。
function createResizeSource(stdout: Writable):
  | ((callback: (size: { columns: number; rows: number }) => void) => {
      dispose(): void;
    })
  | undefined {
  const maybeTty = stdout as {
    columns?: number;
    rows?: number;
    on?: (event: 'resize', listener: () => void) => void;
    off?: (event: 'resize', listener: () => void) => void;
  };
  if (typeof maybeTty.on !== 'function' || typeof maybeTty.off !== 'function') {
    return undefined;
  }
  return (callback) => {
    const emitSize = () => {
      const columns = maybeTty.columns;
      const rows = maybeTty.rows;
      if (Number.isInteger(columns) && Number.isInteger(rows)) {
        callback({ columns: columns as number, rows: rows as number });
      }
    };
    maybeTty.on?.('resize', emitSize);
    emitSize();
    return {
      dispose: () => {
        maybeTty.off?.('resize', emitSize);
      },
    };
  };
}

function writeToWritable(stdout: Writable, data: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    stdout.write(data, (error?: Error | null) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

// 【補足】応答 1 行を手書きで検証し、ok:true / ok:false の判別可能ユニオンに変換する。
// 形が不正なら 'invalid_response' エラー。JSON.parse 自体の失敗は SyntaxError がそのまま投げられる。
function parseSupervisorResponse(line: string): AgentViewSupervisorResponse {
  const parsed = JSON.parse(line) as unknown;
  if (!isRecord(parsed) || typeof parsed['id'] !== 'string') {
    throw new AgentViewSupervisorClientError(
      'Invalid Agent View supervisor response.',
      'invalid_response',
    );
  }

  if (parsed['ok'] === true) {
    return {
      id: parsed['id'],
      ok: true,
      result: parsed['result'],
    };
  }

  if (
    parsed['ok'] === false &&
    isRecord(parsed['error']) &&
    typeof parsed['error']['code'] === 'string' &&
    typeof parsed['error']['message'] === 'string'
  ) {
    return {
      id: parsed['id'],
      ok: false,
      error: {
        code: parsed['error']['code'],
        message: parsed['error']['message'],
      },
    };
  }

  throw new AgentViewSupervisorClientError(
    'Invalid Agent View supervisor response.',
    'invalid_response',
  );
}

function parseSupervisorEvent(
  line: string,
): AgentViewSupervisorEvent | undefined {
  const parsed = JSON.parse(line) as unknown;
  if (!isRecord(parsed) || parsed['type'] !== 'changed') return undefined;
  const at = typeof parsed['at'] === 'string' ? parsed['at'] : undefined;
  if (!at) return undefined;
  return { type: 'changed', at };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
