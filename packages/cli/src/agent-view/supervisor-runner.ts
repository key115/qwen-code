/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Agent View の supervisor（ワーカーセッションを束ねて管理する常駐プロセス）の
// 「起動・接続」と「サーバー側の実行ループ」をまとめたモジュール。
// - クライアント側: ensureAgentViewSupervisor() は既存 supervisor に接続し、いなければ
//   自分自身（qwen CLI）を --internal-agent-view-supervisor 付きで detached 起動して準備完了を待つ。
//   connectExistingAgentViewSupervisor() は起動はせず、既存のものにだけ接続する。
//   主な呼び出し元: ./managed-detach.ts（ensureAgentViewSupervisor → 'adopt' RPC）。
// - サーバー側: runAgentViewSupervisor() が Unix ドメインソケットのサーバー（./supervisor-server.ts）を立て、
//   要求処理を ./supervisor-process.ts のハンドラーに委譲し、SIGTERM/SIGINT か shutdown 要求まで待機する。
// - 通信は ./supervisor-client.ts の RPC ヘルパー経由。認証トークンは ./supervisor-store.ts のファイルで共有する。
// 【補足】このリポジトリ内（テスト以外）では、INTERNAL_AGENT_VIEW_SUPERVISOR_ARG を解釈して
// runAgentViewSupervisor() を呼ぶ箇所は見当たらない（git grep で確認）。【推測】起動側の振り分けは別変更で追加される前提。
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import {
  attachAgentViewSupervisorTerminal,
  callAgentViewSupervisor,
  requestAgentViewSupervisor,
  subscribeAgentViewSupervisor,
} from './supervisor-client.js';
import { AGENT_VIEW_PROTOCOL_VERSION } from './protocol.js';
import type {
  AgentViewSupervisorAdoptParams,
  AgentViewSupervisorEvent,
  AgentViewSupervisorResponse,
  AgentViewSupervisorSubscription,
} from './supervisor-client.js';
import {
  createAgentViewSupervisorHandler,
  getAgentViewSupervisorSocketPath,
  requireValidWorkerToken,
} from './supervisor-process.js';
import type { AgentViewSupervisorHibernationPolicy } from './supervisor-process.js';
import { createAgentViewSupervisorServer } from './supervisor-server.js';
import type { AgentViewSidebandAuthorizer } from './supervisor-server.js';
import {
  getAgentViewStorePaths,
  readAgentViewSupervisor,
  writeAgentViewSupervisor,
} from './supervisor-store.js';
import { buildCurrentQwenCliArgv } from './current-cli-argv.js';

// 【補足】supervisor を子プロセスとして起動するときに渡す内部用フラグ（ユーザー向けではない）。
export const INTERNAL_AGENT_VIEW_SUPERVISOR_ARG =
  '--internal-agent-view-supervisor';

// 【補足】タイミング系の定数。
// - READY_RETRIES × READY_DELAY_MS = 600 × 50ms = 最大約 30 秒、起動完了（status 応答）を待つ。
// - MAINTENANCE_INTERVAL_MS: アイドル状態のワーカーを休止（hibernation）させる定期処理の間隔。
// - LONG_..._TIMEOUT_MS: dispatch/send など時間のかかる RPC のタイムアウト。
// - SHUTDOWN_TIMEOUT_MS: shutdown はワーカー停止を待つため、さらに長く取る。
const SUPERVISOR_READY_RETRIES = 600;
const SUPERVISOR_READY_DELAY_MS = 50;
const SUPERVISOR_MAINTENANCE_INTERVAL_MS = 5000;
const LONG_AGENT_VIEW_OPERATION_TIMEOUT_MS = 30_000;
const AGENT_VIEW_SHUTDOWN_TIMEOUT_MS = 60_000;

// 【補足】supervisor へのクライアントハンドル。各メソッドは同名の RPC 操作（op）に対応し、
// ソケットパスと認証トークンを内部に保持したまま呼べる（Java でいえばリモートサービスのプロキシ）。
// 戻り値は Promise<unknown> で、応答の型検証は呼び出し側に任される。
// startedProcess は「このハンドル作成時に自分で起動した」場合だけ設定される。
export interface AgentViewSupervisorClientHandle {
  socketPath: string;
  startedProcess?: ChildProcess;
  status(): Promise<unknown>;
  list(cwd?: string): Promise<unknown>;
  subscribe(
    onEvent: (event: AgentViewSupervisorEvent) => void,
    onError?: (error: Error) => void,
  ): AgentViewSupervisorSubscription;
  dispatch(prompt: string, cwd: string): Promise<unknown>;
  adopt(params: AgentViewSupervisorAdoptParams): Promise<unknown>;
  attach(sessionId: string): Promise<unknown>;
  peek(sessionId: string): Promise<unknown>;
  send(sessionId: string, text: string): Promise<unknown>;
  answer(sessionId: string, text: string): Promise<unknown>;
  logs(sessionId: string): Promise<unknown>;
  stop(sessionId: string): Promise<unknown>;
  kill(sessionId: string): Promise<unknown>;
  respawn(sessionId?: string): Promise<unknown>;
  remove(sessionId: string): Promise<unknown>;
  pin(sessionId: string, pinned?: boolean): Promise<unknown>;
  rename(sessionId: string, displayName: string): Promise<unknown>;
  shutdown(keepWorkers?: boolean): Promise<unknown>;
}

// 【補足】globalDir はストア（~/.qwen 相当）の場所の差し替え用、spawnProcess は子プロセス起動の差し替え用。
// どちらも主にテストで使う依存性注入（DI）の口。
export interface EnsureAgentViewSupervisorOptions {
  globalDir?: string;
  spawnProcess?: (args: readonly string[]) => ChildProcess;
}

export interface RunAgentViewSupervisorOptions {
  globalDir?: string;
  hibernationPolicy?: AgentViewSupervisorHibernationPolicy;
  maintenanceIntervalMs?: number;
}

// 【補足】supervisor が動いていることを保証してハンドルを返す。手順:
// 1. まずロックなしで status を問い合わせ、応答があればそのまま接続する（高速経路）。
// 2. 応答がなければ起動ロック（ディレクトリ作成による排他）を取り、ロック内で再確認する
//    （ダブルチェックロッキング。複数の qwen が同時に起動しようとしても 1 つだけが spawn する）。
// 3. それでもいなければ子プロセスを起動し、unref() で親の終了を妨げないようにしてから準備完了を待つ。
// `...(cond ? { k: v } : {})` は「条件を満たすときだけプロパティを足す」TypeScript/JS の定型句で、
// 値が無いときに `globalDir: undefined` というキー自体を作らないための書き方
// （このパッケージの tsconfig では exactOptionalPropertyTypes は有効ではない。【推測】受け側で「キーの有無」を区別しても安全にするため）。
export async function ensureAgentViewSupervisor(
  options: EnsureAgentViewSupervisorOptions = {},
): Promise<AgentViewSupervisorClientHandle> {
  const socketPath = getAgentViewSupervisorSocketPath({
    ...(options.globalDir ? { globalDir: options.globalDir } : {}),
  });
  if (await canReachSupervisor(socketPath, options)) {
    return createSupervisorHandle(
      socketPath,
      undefined,
      await readSupervisorAuthToken(options),
    );
  }

  return withSupervisorStartLock(options, socketPath, async () => {
    if (await canReachSupervisor(socketPath, options)) {
      return createSupervisorHandle(
        socketPath,
        undefined,
        await readSupervisorAuthToken(options),
      );
    }
    const startedProcess = (options.spawnProcess ?? defaultSpawnSupervisor)([
      INTERNAL_AGENT_VIEW_SUPERVISOR_ARG,
    ]);
    startedProcess.unref?.();
    await waitForSpawnedSupervisorReady(startedProcess, socketPath, options);
    return createSupervisorHandle(
      socketPath,
      startedProcess,
      await readSupervisorAuthToken(options),
    );
  });
}

// 【補足】起動はせず、既に動いている supervisor にだけ接続する。いなければ undefined。
export async function connectExistingAgentViewSupervisor(
  options: EnsureAgentViewSupervisorOptions = {},
): Promise<AgentViewSupervisorClientHandle | undefined> {
  const socketPath = getAgentViewSupervisorSocketPath({
    ...(options.globalDir ? { globalDir: options.globalDir } : {}),
  });
  if (!(await canReachSupervisor(socketPath, options))) {
    return undefined;
  }
  return createSupervisorHandle(
    socketPath,
    undefined,
    await readSupervisorAuthToken(options),
  );
}

// 【補足】supervisor プロセス本体のメイン処理（サーバー側）。手順:
// 1. 起動ごとにランダムな認証トークン（UUID）を生成する。クライアントは supervisor-store のファイルから読む。
// 2. 要求処理ハンドラー（supervisor-process.ts）とソケットサーバー（supervisor-server.ts）を作る。
// 3. listen 後に pid・ソケットパス・トークン・プロトコル版をストアへ書き出し、クライアントが発見できるようにする。
// 4. 終了条件（SIGTERM / SIGINT / shutdown 要求）まで Promise で待機し、最後にサーバーを閉じる。
export async function runAgentViewSupervisor(
  options: RunAgentViewSupervisorOptions = {},
): Promise<void> {
  const socketPath = getAgentViewSupervisorSocketPath({
    ...(options.globalDir ? { globalDir: options.globalDir } : {}),
  });
  const authToken = randomUUID();
  const startedAt = new Date().toISOString();
  // 【補足】closeServer はサーバー生成前にハンドラーから参照されるため、いったん何もしない関数で初期化し、
  // サーバー生成後に差し替える。onShutdown は応答を返し終えてから閉じるよう setImmediate で次のイベントループに回す。
  let closeRequested = false;
  let closeServer = (): Promise<void> => Promise.resolve();
  const handler = createAgentViewSupervisorHandler({
    ...(options.globalDir ? { globalDir: options.globalDir } : {}),
    ...(options.hibernationPolicy
      ? { hibernationPolicy: options.hibernationPolicy }
      : {}),
    onShutdown: () => {
      closeRequested = true;
      setImmediate(() => {
        void closeServer().catch(() => {});
      });
    },
  });
  // 【補足】サイドバンド（ワーカーから supervisor への通知）用の認可関数。
  // supervisor 全体の authToken ではなく、セッションごとのワーカートークンを requireValidWorkerToken で検証する。
  // sessionId がない・検証で例外が出た場合は false（拒否）にする fail-closed な実装。
  const authorizeSideband: AgentViewSidebandAuthorizer = async (
    _op,
    params,
  ) => {
    const sessionId = params?.['sessionId'];
    if (typeof sessionId !== 'string' || sessionId.length === 0) return false;
    try {
      await requireValidWorkerToken(
        sessionId,
        params,
        options.globalDir ? { globalDir: options.globalDir } : {},
      );
      return true;
    } catch {
      return false;
    }
  };
  const server = createAgentViewSupervisorServer(handler, {
    socketPath,
    authToken,
    authorizeSideband,
  });
  // 【補足】`??=` は「未設定（null/undefined）のときだけ代入」。close() を何度呼ばれても実際に閉じるのは 1 回で、
  // 2 回目以降は同じ Promise を返す（冪等化）。
  let serverClosePromise: Promise<void> | undefined;
  closeServer = () => (serverClosePromise ??= server.close());

  await server.listen();
  await writeAgentViewSupervisor(
    {
      schemaVersion: 1,
      pid: process.pid,
      socketPath,
      authToken,
      startedAt,
      updatedAt: new Date().toISOString(),
      protocolVersion: AGENT_VIEW_PROTOCOL_VERSION,
    },
    options,
  );
  // 【補足】ここでプロセスが常駐する。3 つのタイマー/リスナーで終了を待つ:
  // - maintenanceInterval: 定期的にアイドルワーカーの休止処理を回す（失敗は握りつぶす）。
  // - onSigterm/onSigint: シグナル受信でタイマーを止め、サーバーを閉じてから resolve。
  // - closeInterval: 25ms ごとに closeRequested（shutdown RPC で立つ）を確認し、立っていれば resolve。
  //   シグナルハンドラーはこのとき外す（once 登録だが未発火のまま残るため）。
  await new Promise<void>((resolve) => {
    const maintenanceInterval = setInterval(() => {
      void handler.tickIdleHibernation().catch(() => {});
    }, options.maintenanceIntervalMs ?? SUPERVISOR_MAINTENANCE_INTERVAL_MS);
    const onSigterm = () => {
      clearInterval(maintenanceInterval);
      clearInterval(closeInterval);
      void closeServer()
        .catch(() => {})
        .finally(resolve);
    };
    const onSigint = () => {
      clearInterval(maintenanceInterval);
      clearInterval(closeInterval);
      void closeServer()
        .catch(() => {})
        .finally(resolve);
    };
    const closeInterval = setInterval(() => {
      if (closeRequested) {
        clearInterval(maintenanceInterval);
        clearInterval(closeInterval);
        process.off('SIGTERM', onSigterm);
        process.off('SIGINT', onSigint);
        resolve();
      }
    }, 25);
    process.once('SIGTERM', onSigterm);
    process.once('SIGINT', onSigint);
  });
  await closeServer().catch(() => {});
}

// 【補足】ソケットパスと認証トークンを閉じ込めたクライアントハンドルを組み立てる。
// 各メソッドは callAgentViewSupervisor（1 往復の RPC）を op 名付きで呼ぶだけの薄いラッパー。
// attach は端末ストリーム、subscribe はイベント購読で、どちらも接続を張り続ける別ヘルパーを使う。
function createSupervisorHandle(
  socketPath: string,
  startedProcess?: ChildProcess,
  authToken?: string,
): AgentViewSupervisorClientHandle {
  const authOptions = authToken ? { authToken } : undefined;
  return {
    socketPath,
    ...(startedProcess ? { startedProcess } : {}),
    status: () =>
      callAgentViewSupervisor(socketPath, 'status', undefined, authOptions),
    list: (cwd?: string) =>
      callAgentViewSupervisor(
        socketPath,
        'list',
        cwd ? { cwd } : undefined,
        authOptions,
      ),
    subscribe: (onEvent, onError) =>
      subscribeAgentViewSupervisor(socketPath, onEvent, {
        ...authOptions,
        ...(onError ? { onError } : {}),
      }),
    dispatch: (prompt: string, cwd: string) =>
      callAgentViewSupervisor(
        socketPath,
        'dispatch',
        { prompt, cwd },
        {
          ...authOptions,
          timeoutMs: LONG_AGENT_VIEW_OPERATION_TIMEOUT_MS,
        },
      ),
    adopt: (params) =>
      callAgentViewSupervisor(socketPath, 'adopt', params, {
        ...authOptions,
        timeoutMs: LONG_AGENT_VIEW_OPERATION_TIMEOUT_MS,
      }),
    attach: (sessionId: string) =>
      attachAgentViewSupervisorTerminal(socketPath, sessionId, authOptions),
    peek: (sessionId: string) =>
      callAgentViewSupervisor(socketPath, 'peek', { sessionId }, authOptions),
    send: (sessionId: string, text: string) =>
      callAgentViewSupervisor(
        socketPath,
        'send',
        { sessionId, text },
        {
          ...authOptions,
          timeoutMs: LONG_AGENT_VIEW_OPERATION_TIMEOUT_MS,
        },
      ),
    answer: (sessionId: string, text: string) =>
      callAgentViewSupervisor(
        socketPath,
        'answer',
        { sessionId, text },
        {
          ...authOptions,
          timeoutMs: LONG_AGENT_VIEW_OPERATION_TIMEOUT_MS,
        },
      ),
    logs: (sessionId: string) =>
      callAgentViewSupervisor(socketPath, 'logs', { sessionId }, authOptions),
    stop: (sessionId: string) =>
      callAgentViewSupervisor(socketPath, 'stop', { sessionId }, authOptions),
    kill: (sessionId: string) =>
      callAgentViewSupervisor(socketPath, 'kill', { sessionId }, authOptions),
    respawn: (sessionId?: string) =>
      callAgentViewSupervisor(
        socketPath,
        'respawn',
        sessionId ? { sessionId } : { all: true },
        {
          ...authOptions,
          timeoutMs: LONG_AGENT_VIEW_OPERATION_TIMEOUT_MS,
        },
      ),
    remove: (sessionId: string) =>
      callAgentViewSupervisor(socketPath, 'remove', { sessionId }, authOptions),
    pin: (sessionId: string, pinned?: boolean) =>
      callAgentViewSupervisor(
        socketPath,
        'pin',
        pinned === undefined ? { sessionId } : { sessionId, pinned },
        authOptions,
      ),
    rename: (sessionId: string, displayName: string) =>
      callAgentViewSupervisor(
        socketPath,
        'rename',
        {
          sessionId,
          displayName,
        },
        authOptions,
      ),
    shutdown: (keepWorkers?: boolean) =>
      callAgentViewSupervisor(
        socketPath,
        'shutdown',
        keepWorkers === undefined ? undefined : { keepWorkers },
        {
          ...authOptions,
          timeoutMs: AGENT_VIEW_SHUTDOWN_TIMEOUT_MS,
        },
      ),
  };
}

// 【補足】起動した子プロセスの準備完了を待つ。Promise.race で次の 2 つを競わせる:
// - waitForSupervisor: ソケットに status が通るまでポーリング。
// - startupFailure: 子プロセスが error/exit したら即座に reject（30 秒待たずに失敗を返す）。
// finally で AbortController を abort してポーリングを止め、イベントリスナーを外す（リーク防止）。
// `new Promise<never>` は「resolve しない（失敗専用）」ことを型で表している。
async function waitForSpawnedSupervisorReady(
  startedProcess: ChildProcess,
  socketPath: string,
  options: EnsureAgentViewSupervisorOptions,
): Promise<void> {
  const waitAbort = new AbortController();
  let cleanup = () => {};
  const startupFailure = new Promise<never>((_, reject) => {
    const fail = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      fail(new Error(formatSupervisorStartupExit(code, signal)));
    };
    cleanup = () => {
      startedProcess.off?.('error', fail);
      startedProcess.off?.('exit', onExit);
    };
    startedProcess.once?.('error', fail);
    startedProcess.once?.('exit', onExit);
  });

  try {
    await Promise.race([
      waitForSupervisor(socketPath, options, waitAbort.signal),
      startupFailure,
    ]);
  } finally {
    waitAbort.abort();
    cleanup();
  }
}

function formatSupervisorStartupExit(
  code: number | null,
  signal: NodeJS.Signals | null,
): string {
  if (signal) {
    return `Agent View supervisor exited before becoming ready with signal ${signal}.`;
  }
  return `Agent View supervisor exited before becoming ready with code ${code ?? 'unknown'}.`;
}

// 【補足】supervisor 起動の排他制御。mkdir が原子的に成功/EEXIST になる性質をロックとして使う。
// - ロック取得成功: startSupervisor() を実行し、finally でロックディレクトリを消す。
// - 既にロックがある: 他プロセスが起動中とみなし、準備完了を待って接続する。
// - 待っても応答しない: 前回のプロセスが異常終了して残った古いロック（stale lock）と判断して削除し、
//   1 回だけ（allowStaleLockCleanup=false で再帰）取り直す。無限再帰を防ぐための引数。
async function withSupervisorStartLock(
  options: EnsureAgentViewSupervisorOptions,
  socketPath: string,
  startSupervisor: () => Promise<AgentViewSupervisorClientHandle>,
  allowStaleLockCleanup = true,
): Promise<AgentViewSupervisorClientHandle> {
  const lockPath = getSupervisorStartLockPath(options);
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  try {
    await fs.mkdir(lockPath);
  } catch (error) {
    if (!isAlreadyExistsError(error)) throw error;
    try {
      await waitForSupervisor(socketPath, options);
      return createSupervisorHandle(
        socketPath,
        undefined,
        await readSupervisorAuthToken(options),
      );
    } catch (waitError) {
      if (!allowStaleLockCleanup) throw waitError;
      await fs.rm(lockPath, { recursive: true, force: true });
      return withSupervisorStartLock(
        options,
        socketPath,
        startSupervisor,
        false,
      );
    }
  }

  try {
    return await startSupervisor();
  } finally {
    await fs.rm(lockPath, { recursive: true, force: true });
  }
}

function getSupervisorStartLockPath(
  options: EnsureAgentViewSupervisorOptions,
): string {
  return path.join(
    getAgentViewStorePaths({
      ...(options.globalDir ? { globalDir: options.globalDir } : {}),
    }).daemonDir,
    'supervisor.lock',
  );
}

function isAlreadyExistsError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'EEXIST';
}

// 【補足】250ms のタイムアウトで status RPC を 1 回送り、ok 応答なら到達可能とみなす。
// ソケットが無い・接続拒否・認証失敗などはすべて false（例外を外に出さない）。
async function canReachSupervisor(
  socketPath: string,
  options: EnsureAgentViewSupervisorOptions,
): Promise<boolean> {
  try {
    const response = await requestStatus(
      socketPath,
      250,
      await readSupervisorAuthToken(options),
    );
    return response.ok;
  } catch {
    return false;
  }
}

// 【補足】期限（約 30 秒）まで 50ms 間隔で到達確認を繰り返す。中断シグナル（AbortSignal）が立てば
// キャンセルとして例外にする（await の前後で確認し、競合に負けた側のループを早く止める）。
async function waitForSupervisor(
  socketPath: string,
  options: EnsureAgentViewSupervisorOptions,
  signal?: AbortSignal,
): Promise<void> {
  const deadlineMs =
    Date.now() + SUPERVISOR_READY_RETRIES * SUPERVISOR_READY_DELAY_MS;
  while (Date.now() < deadlineMs) {
    if (signal?.aborted) {
      throw new Error('Agent View supervisor startup was cancelled.');
    }
    if (await canReachSupervisor(socketPath, options)) return;
    if (signal?.aborted) {
      throw new Error('Agent View supervisor startup was cancelled.');
    }
    await delay(SUPERVISOR_READY_DELAY_MS);
  }
  throw new Error('Agent View supervisor did not become ready.');
}

function requestStatus(
  socketPath: string,
  timeoutMs: number,
  authToken: string | undefined,
): Promise<AgentViewSupervisorResponse> {
  return requestAgentViewSupervisor(
    socketPath,
    {
      id: randomUUID(),
      op: 'status',
    },
    { timeoutMs, ...(authToken ? { authToken } : {}) },
  );
}

// 【補足】supervisor が起動時に書き出した記録ファイル（supervisor-store.ts）から認証トークンを読む。
// ファイルが無ければ undefined（`?.` で安全に参照）。
async function readSupervisorAuthToken(
  options: EnsureAgentViewSupervisorOptions,
): Promise<string | undefined> {
  return (
    await readAgentViewSupervisor({
      ...(options.globalDir ? { globalDir: options.globalDir } : {}),
    })
  )?.authToken;
}

// 【補足】現在の qwen CLI と同じ起動方法（node + エントリ）で supervisor を起動する。
// detached: true で親とは別プロセスグループにし、stdio: 'ignore' で端末と切り離して常駐させる。
// QWEN_CODE_NO_RELAUNCH=1 は、子プロセス側で再起動（メモリ設定などのための relaunch）をさせないための指定。
function defaultSpawnSupervisor(args: readonly string[]): ChildProcess {
  const argv = buildCurrentQwenCliArgv(args);
  return spawn(argv[0]!, argv.slice(1), {
    detached: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      QWEN_CODE_NO_RELAUNCH: '1',
    },
  });
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}
