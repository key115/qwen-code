/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP 子プロセス（エージェント本体）との通信路 AcpChannel の上に、
// ACP SDK の ClientSideConnection（JSON-RPC の「クライアント側」接続）を組み立てる。
// ここでの「クライアント」はブリッジ（デーモン）側、「エージェント」は子プロセス側を指す。
// 主な機能:
// - createHarnessConnection(): 接続を作る入口。channel-harness.ts の createConnection として使われる。
// - 子プロセスから届く要求（権限確認・ファイル読み書き・ターミナル操作等）を、同時実行数と
//   推定バイト数で制限し（AcpInboundHandlerAdmission）、エラーをログ安全な形に変換する
//   （秘密情報や巨大ペイロードがログ・応答に漏れないようにする）。
// - 子プロセスへの送信（prompt 等）を transportGuard で予約・解放する Proxy で包む。
// - forwardPrompt(): session-control-plane.ts から呼ばれ、prompt が実際に書き込まれる直前に
//   「まだ書いてよいか」を検査できるようにする（中断やセッション終了と競合しないため）。
// transportGuard はデーモンが起動する上限付き子プロセス（spawnChannel.ts）にのみ存在する。
import { inspect } from 'node:util';
import {
  ClientSideConnection,
  RequestError,
  type Client,
  type PromptRequest,
  type PromptResponse,
  type Stream,
} from '@agentclientprotocol/sdk';
import type { AcpChannel, AcpChannelTransportGuard } from './channel.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】子プロセスへ返す JSON-RPC エラーのうち、ログ出力しても安全な形に絞ったもの。
// toResult() は ACP SDK が応答フレームを作る際に呼ぶメソッドで、ここでオーバーライドして:
// 1. Node.js の inspect.custom を定義し、console.log 等でエラーを表示しても code だけが出て
//    ペイロード（data）は「省略」と表示されるようにする。
// 2. 応答を送る前に transportGuard.reservePreparedResponse で送信用の容量を予約する。
class LogSafeAcpRequestError extends RequestError {
  constructor(
    code: number,
    message: string,
    data: unknown,
    private readonly reservePreparedResponse?: (value: unknown) => void,
  ) {
    super(code, message, data);
  }

  override toResult<T>() {
    const result = super.toResult<T>();
    if ('error' in result) {
      Object.defineProperty(result.error, inspect.custom, {
        configurable: true,
        value: () => ({ code: result.error.code, payloadOmitted: true }),
      });
      try {
        this.reservePreparedResponse?.(result.error);
      } catch {
        // The guard already retired the transport. The ACP SDK does not await
        // its message dispatcher, so throwing from toResult would be unhandled.
        //
        // 日本語
        // ガードは既に通信路を退役（retire）させている。ACP SDK はメッセージ振り分け処理を
        // await しないため、toResult から例外を投げると未処理の Promise 拒否（unhandled rejection）になる。
      }
    }
    return result;
  }
}

// 【補足】ログ安全なエラーに残す文字列の最大長。巨大なエラーメッセージで通信路やログが
// 膨らむのを防ぐ。超えた分は切り詰めて末尾に「…」を付ける。
const MAX_LOG_SAFE_ACP_ERROR_DETAILS_CHARS = 1_024;
const MAX_LOG_SAFE_ACP_ERROR_KIND_CHARS = 128;
const MAX_LOG_SAFE_ACP_ERROR_HINT_CHARS = 512;

// 【補足】RequestError 以外の想定外エラーから message だけを取り出し、長さ制限を掛けて
// `{ details }` として返す。スタックトレースや他のプロパティは捨てる。
function logSafeAcpErrorDetails(
  error: unknown,
): { details: string } | undefined {
  const details =
    error instanceof Error
      ? error.message
      : isRecord(error) && typeof error['message'] === 'string'
        ? error['message']
        : undefined;
  if (!details) return undefined;
  return {
    details:
      details.length <= MAX_LOG_SAFE_ACP_ERROR_DETAILS_CHARS
        ? details
        : `${details.slice(0, MAX_LOG_SAFE_ACP_ERROR_DETAILS_CHARS)}…`,
  };
}

function boundedAcpErrorString(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : `${value.slice(0, maxChars)}…`;
}

// 【補足】JSON-RPC エラーコードを固定の定型メッセージに置き換える。元の message には
// パスや内部情報が含まれ得るため、子プロセスへはコード由来の文言だけを返す。
// -32700〜-32603 は JSON-RPC 2.0 標準、-32000 / -32002 は ACP 定義のコード。
function logSafeRequestErrorMessage(code: number): string {
  switch (code) {
    case -32700:
      return 'Parse error';
    case -32600:
      return 'Invalid request';
    case -32601:
      return 'Method not found';
    case -32602:
      return 'Invalid params';
    case -32603:
      return 'Internal error';
    case -32000:
      return 'Authentication required';
    case -32002:
      return 'Resource not found';
    default:
      return 'ACP client request failed';
  }
}

// 【補足】RequestError の data から、許可したフィールド（errorKind / status / hint）だけを
// 長さ制限付きで抜き出す（ホワイトリスト方式）。errorKind が無ければ data 自体を捨てる。
// `...(cond ? { x } : {})` はスプレッド構文で「条件を満たす時だけプロパティを足す」TypeScript/JS の定番パターン。
function logSafeRequestErrorData(data: unknown): unknown {
  if (!isRecord(data) || typeof data['errorKind'] !== 'string') {
    return undefined;
  }
  const status = data['status'];
  const hint = data['hint'];
  return {
    errorKind: boundedAcpErrorString(
      data['errorKind'],
      MAX_LOG_SAFE_ACP_ERROR_KIND_CHARS,
    ),
    ...(typeof status === 'number' && Number.isFinite(status)
      ? { status }
      : {}),
    ...(typeof hint === 'string'
      ? {
          hint: boundedAcpErrorString(hint, MAX_LOG_SAFE_ACP_ERROR_HINT_CHARS),
        }
      : {}),
  };
}

// 【補足】子プロセスからの受信要求を処理中の数・推定バイト数が上限を超えた時のエラー。
// 発生すると transportGuard.fail() で通信路自体が失敗扱いになる（子プロセスの暴走対策）。
class AcpInboundHandlerLimitError extends Error {
  readonly code = 'acp_handler_limit_exceeded';

  constructor(
    readonly maxActiveHandlers: number,
    readonly maxActiveHandlerBytes: number,
    readonly requiredBytes: number,
    readonly availableBytes: number,
  ) {
    super('ACP inbound handler capacity exceeded');
    this.name = 'AcpInboundHandlerLimitError';
  }
}

// 【補足】要求パラメータを JSON 化した場合のおおよそのバイト数を見積もる（実際に
// JSON.stringify はしない）。再帰ではなく明示的なスタックで走査するので深いネストでも
// スタックオーバーフローしない。上限 limitBytes を超えた時点、または循環参照（WeakSet で検出）を
// 見つけた時点で limitBytes + 1 を返して打ち切る（＝「上限超過」の合図）。
// 数値は 24 バイトと保守的に見積もっている。最小値は 1。
function estimateAcpHandlerBytes(value: unknown, limitBytes: number): number {
  let bytes = 0;
  const stack: unknown[] = [value];
  const seen = new WeakSet<object>();
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === null) {
      bytes += 4;
    } else if (typeof current === 'string') {
      bytes += Buffer.byteLength(current) + 2;
    } else if (typeof current === 'number') {
      bytes += 24;
    } else if (typeof current === 'boolean') {
      bytes += 5;
    } else if (Array.isArray(current)) {
      if (seen.has(current)) return limitBytes + 1;
      seen.add(current);
      bytes += 2 + Math.max(0, current.length - 1);
      if (bytes + current.length > limitBytes) return limitBytes + 1;
      for (let index = current.length - 1; index >= 0; index--) {
        stack.push(current[index]);
      }
    } else if (isRecord(current)) {
      if (seen.has(current)) return limitBytes + 1;
      seen.add(current);
      const entries = Object.entries(current);
      bytes += 2 + Math.max(0, entries.length - 1);
      for (const [key, entryValue] of entries) {
        bytes += Buffer.byteLength(key) + 3;
        stack.push(entryValue);
      }
    } else {
      bytes += 4;
    }
    if (bytes > limitBytes) return limitBytes + 1;
  }
  return Math.max(1, bytes);
}

// 【補足】子プロセスからの受信要求ハンドラの「入場制御（admission control）」。
// 同時実行中のハンドラ数と、それらの推定バイト数合計を数え、上限（guard.maxActiveHandlers /
// guard.maxActiveHandlerBytes）を超える要求は実行せず通信路ごと失敗させる。
// `constructor(private readonly guard: ...)` は TypeScript のパラメータプロパティで、
// Java でいうフィールド宣言＋コンストラクタ代入を一行で書く省略記法。
class AcpInboundHandlerAdmission {
  private activeHandlers = 0;
  private activeBytes = 0;

  constructor(private readonly guard: AcpChannelTransportGuard) {}

  // 【補足】1 件の要求を入場させて operation を実行する。必要バイト数は
  // 封筒（envelope、JSON-RPC の外枠）分の最大 2KB ＋ params の推定サイズ。
  // 実行後は finally で必ず数とバイト数を戻す（例外時も枠が漏れないように）。
  async run<T>(params: unknown, operation: () => Promise<T>): Promise<T> {
    const envelopeBytes = Math.min(2_048, this.guard.maxActiveHandlerBytes);
    const requiredBytes =
      envelopeBytes +
      estimateAcpHandlerBytes(
        params,
        Math.max(0, this.guard.maxActiveHandlerBytes - envelopeBytes),
      );
    const availableBytes = Math.max(
      0,
      this.guard.maxActiveHandlerBytes - this.activeBytes,
    );
    if (
      this.activeHandlers >= this.guard.maxActiveHandlers ||
      requiredBytes > availableBytes
    ) {
      const error = new AcpInboundHandlerLimitError(
        this.guard.maxActiveHandlers,
        this.guard.maxActiveHandlerBytes,
        requiredBytes,
        availableBytes,
      );
      this.guard.fail(error);
      throw error;
    }
    this.activeHandlers++;
    this.activeBytes += requiredBytes;
    try {
      return await operation();
    } finally {
      this.activeHandlers--;
      this.activeBytes -= requiredBytes;
    }
  }
}

// 【補足】operation が投げたあらゆる例外を LogSafeAcpRequestError に変換して投げ直す。
// RequestError ならコードを保ちつつ message/data を安全化し、それ以外は -32603（Internal error）
// として message だけを details に残す。
async function withLogSafeAcpError<T>(
  operation: () => Promise<T>,
  reservePreparedResponse?: (value: unknown) => void,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof RequestError) {
      const code = Number.isFinite(error.code) ? error.code : -32603;
      throw new LogSafeAcpRequestError(
        code,
        logSafeRequestErrorMessage(code),
        logSafeRequestErrorData(error.data),
        reservePreparedResponse,
      );
    }
    throw new LogSafeAcpRequestError(
      -32603,
      'Internal error',
      logSafeAcpErrorDetails(error),
      reservePreparedResponse,
    );
  }
}

// 【補足】ブリッジ側の ACP Client 実装（子プロセスからの要求を処理するハンドラ群）を包み、
// 各ハンドラに「入場制御（admission）」と「ログ安全なエラー変換」を掛けたものを返す。
// - runNotification: 応答を返さない通知（sessionUpdate 等）用。
// - runRequest: 応答を返す要求用。成功時は結果を送る前に reservePreparedResponse で送信容量を予約する。
// オプショナルなメソッド（writeTextFile 等）は元の client が実装している時だけ包み、
// 未実装なら undefined のまま（ACP SDK が「Method not found」を返す）。
// `client.writeTextFile!(...)` の `!` は非 null アサーション（直前の三項演算子で存在確認済み）。
function createLogSafeAcpClient(
  client: Client,
  transportGuard: AcpChannelTransportGuard,
): Client {
  const admission = new AcpInboundHandlerAdmission(transportGuard);
  const runNotification = <T>(params: unknown, operation: () => Promise<T>) =>
    withLogSafeAcpError(() => admission.run(params, operation));
  const runRequest = <T>(params: unknown, operation: () => Promise<T>) =>
    withLogSafeAcpError(
      () =>
        admission.run(params, async () => {
          const result = await operation();
          transportGuard.reservePreparedResponse(result ?? null);
          return result;
        }),
      transportGuard.reservePreparedResponse,
    );
  return {
    requestPermission: (params) =>
      runRequest(params, () => client.requestPermission(params)),
    sessionUpdate: (params) =>
      runNotification(params, () => client.sessionUpdate(params)),
    writeTextFile: client.writeTextFile
      ? (params) => runRequest(params, () => client.writeTextFile!(params))
      : undefined,
    readTextFile: client.readTextFile
      ? (params) => runRequest(params, () => client.readTextFile!(params))
      : undefined,
    createTerminal: client.createTerminal
      ? (params) => runRequest(params, () => client.createTerminal!(params))
      : undefined,
    terminalOutput: client.terminalOutput
      ? (params) => runRequest(params, () => client.terminalOutput!(params))
      : undefined,
    releaseTerminal: client.releaseTerminal
      ? (params) =>
          runRequest(
            params,
            async () => (await client.releaseTerminal!(params)) ?? {},
          )
      : undefined,
    waitForTerminalExit: client.waitForTerminalExit
      ? (params) =>
          runRequest(params, () => client.waitForTerminalExit!(params))
      : undefined,
    killTerminal: client.killTerminal
      ? (params) =>
          runRequest(
            params,
            async () => (await client.killTerminal!(params)) ?? {},
          )
      : undefined,
    extMethod: client.extMethod
      ? (method, params) =>
          runRequest(params, () => client.extMethod!(method, params))
      : undefined,
    extNotification: client.extNotification
      ? (method, params) =>
          runNotification(params, () => client.extNotification!(method, params))
      : undefined,
  };
}

// 【補足】ブリッジから子プロセスへ要求を送る ClientSideConnection のメソッドのうち、
// 送信前に transportGuard.reserveOutboundOperation で枠を予約すべきもの。
const OUTBOUND_GUARDED_CONNECTION_METHODS = new Set<PropertyKey>([
  'initialize',
  'newSession',
  'loadSession',
  'unstable_forkSession',
  'unstable_listSessions',
  'unstable_resumeSession',
  'setSessionMode',
  'unstable_setSessionModel',
  'setSessionConfigOption',
  'authenticate',
  'prompt',
  'cancel',
  'extMethod',
  'extNotification',
]);

// 【補足】ES の Proxy で ClientSideConnection を包み、上のメソッド呼び出しを横取りする
// （Java の動的プロキシ java.lang.reflect.Proxy に近い）。
// 呼び出しごとに 1. 送信枠を予約 → 2. 元メソッドを実行 → 3. 完了（成功・失敗問わず）で枠を解放。
// 予約が上限超過で失敗すると例外が投げられ、メソッドは実行されない。
// ラッパー関数は wrappers マップにキャッシュし、同じプロパティには同じ関数を返す。
function createOutboundGuardedConnection(
  connection: ClientSideConnection,
  transportGuard: AcpChannelTransportGuard,
): ClientSideConnection {
  const wrappers = new Map<
    PropertyKey,
    (...args: unknown[]) => Promise<unknown>
  >();
  return new Proxy(connection, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (
        typeof value !== 'function' ||
        !OUTBOUND_GUARDED_CONNECTION_METHODS.has(property)
      ) {
        return value;
      }
      let wrapper = wrappers.get(property);
      if (!wrapper) {
        wrapper = async (...args: unknown[]) => {
          const release = transportGuard.reserveOutboundOperation(args);
          try {
            return await Reflect.apply(value, target, args);
          } finally {
            release();
          }
        };
        wrappers.set(property, wrapper);
      }
      return wrapper;
    },
  });
}

// 【補足】prompt 送信の「書き込みタイミング」に介入するためのフック群。
// - signal: 中断シグナル（AbortSignal）。書き込み前に中断されたら送信しない。
// - assertCanWrite(): 実際に書き込む直前に呼ばれ、送ってはいけない状態なら例外を投げる。
// - onWriteStarted(): 書き込み開始時（＝ここから先は取り消せない）に呼ばれる。
// - onWritten(): 書き込み完了時に呼ばれる。
// 呼び出し元 session-control-plane.ts では、中断済み・セッション終了中なら assertCanWrite で拒否する。
interface PromptDispatch {
  signal?: AbortSignal;
  assertCanWrite(): void;
  onWriteStarted(): void;
  onWritten(): void;
}

// 【補足】送信待ちの prompt リクエストオブジェクト → フック群 の対応表。
// WeakMap なのでキー（リクエストオブジェクト）が不要になれば GC で自動的に消える。
// 下の observePromptWrites() が送信フレームの params からこの表を引き、該当 prompt を識別する。
const pendingPromptWrites = new WeakMap<
  object,
  PromptDispatch & { reject: (error: unknown) => void }
>();

// 【補足】子プロセスへ ACP の session/prompt を送り、その応答（PromptResponse）を待つ。
// dispatch が無ければ単に connection.prompt() を呼ぶだけ。ある場合の流れ:
// 1. 既に中断済みなら即座に reject。
// 2. writeFailure という「書き込み失敗時だけ reject される Promise」を作り、中断時もこれを reject する。
// 3. pendingPromptWrites に登録し、observePromptWrites() が実際の書き込み直前に assertCanWrite を呼べるようにする。
// 4. prompt 応答と writeFailure の早い方（Promise.race）を返す。
// 呼び出し元: packages/acp-bridge/src/session-control-plane.ts（プロンプト送信処理）。
export function forwardPrompt(
  connection: ClientSideConnection,
  request: PromptRequest,
  dispatch?: PromptDispatch,
): Promise<PromptResponse> {
  if (!dispatch) return connection.prompt(request);
  const { signal } = dispatch;
  if (signal?.aborted) return Promise.reject(signal.reason);

  let rejectWrite!: (error: unknown) => void;
  const writeFailure = new Promise<never>((_, reject) => {
    rejectWrite = reject;
  });
  const onAbort = () => rejectWrite(signal?.reason);
  const detachAbortListener = () =>
    signal?.removeEventListener('abort', onAbort);
  pendingPromptWrites.set(request, {
    ...dispatch,
    onWritten() {
      detachAbortListener();
      if (!signal?.aborted) dispatch.onWritten();
    },
    reject: rejectWrite,
  });
  signal?.addEventListener('abort', onAbort, { once: true });
  // Retain the fence until the SDK's own operation settles, even if the
  // caller stops waiting while the request is still in the SDK's write queue.
  //
  // 日本語
  // 呼び出し側が待つのをやめた（中断で race が先に終わった）後でも、リクエストがまだ SDK の
  // 書き込みキューに残っている間はフェンス（登録）を保持し、SDK 自身の処理が決着するまで消さない。
  // 【補足】そうしないと、キューに残った prompt がフェンス無しで後から書き込まれてしまう。
  const prompt = connection.prompt(request).finally(() => {
    pendingPromptWrites.delete(request);
  });
  return Promise.race([prompt, writeFailure]).finally(detachAbortListener);
}

// 【補足】条件型（conditional type）と infer で、Stream の readable が流す要素型を取り出す。
// Java にはない型レベルの計算で、「ReadableStream<X> なら X」を意味する。
type AcpMessage =
  Stream['readable'] extends ReadableStream<infer Message> ? Message : never;

// 【補足】AcpChannel の Stream（Web Streams API の readable/writable の組）を包み、
// 送信（writable）側で prompt 要求フレームの書き込みを監視する。
// - readable 側: 元の reader から 1 件ずつそのまま流す（highWaterMark: 0 で先読みしない）。
//   inbound コントローラーを保持し、書き込み拒否時に「偽の応答」を受信側に差し込めるようにしている。
// - writable 側: 送信メッセージの params が pendingPromptWrites に登録済みなら、
//   中断確認と assertCanWrite() を行い、拒否なら子プロセスへ送らずに
//   `{ stopReason: 'cancelled' }` の応答を自前で受信側へ流して SDK の待機を終わらせる。
function observePromptWrites(stream: Stream): Stream {
  const reader = stream.readable.getReader();
  let inbound: ReadableStreamDefaultController<AcpMessage> | undefined;
  return {
    readable: new ReadableStream<AcpMessage>(
      {
        start(controller) {
          inbound = controller;
        },
        async pull(controller) {
          try {
            const read = await reader.read();
            if (!inbound) return;
            if (read.done) {
              inbound = undefined;
              controller.close();
            } else {
              controller.enqueue(read.value);
            }
          } catch (error) {
            if (!inbound) return;
            inbound = undefined;
            controller.error(error);
          } finally {
            if (!inbound) reader.releaseLock();
          }
        },
        async cancel(reason) {
          inbound = undefined;
          try {
            await reader.cancel(reason);
          } finally {
            reader.releaseLock();
          }
        },
      },
      { highWaterMark: 0 },
    ),
    writable: new WritableStream({
      async write(message) {
        // The ACP SDK retains the prompt request object as JSON-RPC params.
        // （ACP SDK は prompt リクエストオブジェクトをそのまま JSON-RPC の params として保持している）
        // 【補足】そのため同一オブジェクト参照をキーに WeakMap から引ける（コピーされない前提に依存）。
        const params = 'params' in message ? message.params : undefined;
        const observer =
          typeof params === 'object' && params !== null
            ? pendingPromptWrites.get(params)
            : undefined;
        if (observer && 'id' in message) {
          try {
            observer.signal?.throwIfAborted();
            observer.assertCanWrite();
          } catch (error) {
            observer.reject(error);
            // Retire the SDK's pending response without sending a frame to
            // ACP. A fulfilled response avoids an SDK rejection while it
            // still awaits completion of its queued write.
            //
            // 日本語
            // ACP へはフレームを送らずに、SDK 側の保留中の応答待ちを片付ける。SDK はキューに
            // 入れた書き込みの完了をまだ待っているので、（エラーではなく）成功応答で終わらせる方が
            // SDK 内部での reject を避けられる。
            inbound?.enqueue({
              jsonrpc: '2.0',
              id: message.id,
              result: { stopReason: 'cancelled' },
            });
            return;
          }
        }
        try {
          const writer = stream.writable.getWriter();
          try {
            observer?.onWriteStarted();
            await writer.write(message);
          } finally {
            writer.releaseLock();
          }
        } catch (error) {
          observer?.reject(error);
          throw error;
        }
        observer?.onWritten();
      },
      close: () => stream.writable.close(),
      abort: (reason) => stream.writable.abort(reason),
    }),
  };
}

// 【補足】AcpChannel と Client 実装から ClientSideConnection を作る入口。
// transportGuard がある（デーモン管理の上限付き子プロセス）場合のみ、受信側の
// 入場制御・ログ安全化と、送信側の Proxy による枠予約を掛ける。どちらの場合も
// prompt 書き込み監視（observePromptWrites）は常に挟む。
// 呼び出し元: channel-harness.ts の createChannelHarness() が返すオブジェクトの createConnection として公開される。
export function createHarnessConnection(
  client: Client,
  channel: AcpChannel,
): ClientSideConnection {
  const rawConnection = new ClientSideConnection(
    () =>
      channel.transportGuard
        ? createLogSafeAcpClient(client, channel.transportGuard)
        : client,
    observePromptWrites(channel.stream),
  );
  return channel.transportGuard
    ? createOutboundGuardedConnection(rawConnection, channel.transportGuard)
    : rawConnection;
}
