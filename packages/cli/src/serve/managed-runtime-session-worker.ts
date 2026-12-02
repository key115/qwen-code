/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed セッション 1 つにつき 1 個の「Runtime ワーカー」子プロセス
// （`qwen managed-runtime-worker`）を起動・認証（attestation）・呼び出し・停止する、ホスト側の管理クラスと、
// それを ExecutionEnvironment（ツール実行環境）として包む createManagedRuntimeEnvironment() を提供する。
// - ツール呼び出しはホスト（このプロセス）で準備・権限確認を行い、実行だけをワーカーへ HTTP（127.0.0.1）で委譲する。
// - 結果が確定できない（outcome unknown）場合はセッションをブロックし、耐久ログ（durable outcome log）で整合性を守る。
// - ワーカーが起動した Shell のプロセスグループは「台帳（ledger）」ファイルに記録され、停止時に掃除（sweep）される
//   （managed-runtime-ledger.ts）。掃除を証明できない場合はエンジンを隔離（quarantine）する。
// 主な呼び出し元: packages/cli/src/llm.tsx の createManagedRuntimeEnvironment 呼び出し。
// 関連: managed-runtime-attestation-worker.ts（ワーカー側の HTTP サーバー）、managed-runtime-attestation-contract.js（ルート定義）。

import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createInterface } from 'node:readline';
import {
  ProcessExitError,
  ProcessRegistry,
  type TrackedChildProcess,
} from '@qwen-code/acp-bridge/processRegistry';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  MANAGED_RUNTIME_TOOL_NAMES,
  ManagedRuntimeOutcomeUnknownError,
  type ExecutionEnvironment,
} from '@qwen-code/qwen-code-core/services/execution-environment.js';
import { LocalExecutionEnvironment } from '@qwen-code/qwen-code-core/services/local-execution-environment.js';
import {
  managedToolDigest,
  managedToolFailureMessage,
  managedToolResponseParts,
} from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import type { ToolResult } from '@qwen-code/qwen-code-core/tools/tools.js';
import type { ToolErrorType } from '@qwen-code/qwen-code-core/tools/tool-error.js';
import { promptIdContext } from '@qwen-code/qwen-code-core/utils/promptIdContext.js';
import {
  isNodeOptionsEnvKey,
  processBootLoaderEnv,
} from '../config/shared-env-keys.js';
import type {
  ManagedRuntimeWorkerBoot,
  ManagedRuntimeWorkerReady,
} from './managed-runtime-attestation-worker.js';
import {
  LedgerSweepRetiredError,
  LedgerSweepUnprovenError,
  MANAGED_RUNTIME_LEDGER_ENV,
  ensureLedgerDirectory,
  processGroupLiveness,
  startLedgerReaper,
  sweepStaleLedgers,
  sweepWorkerLedger,
  type LedgerReaperVerdict,
  type LedgerSweepVerdict,
} from './managed-runtime-ledger.js';
import type {
  ManagedToolReference,
  ManagedToolResultPayload,
} from './managed-runtime-tool-executor.js';

// 【補足】ワーカーが ready 行を stdout に出すまでの待ち時間上限。
const READY_TIMEOUT_MS = 30_000;
/** How long a cancelled call may take to settle before its outcome is unknown. （キャンセルされた呼び出しが確定するまで待つ上限。超えると結果は「不明」になる） */
const CANCEL_SETTLE_TIMEOUT_MS = 15_000;
// 【補足】status / cancel の再試行間隔（ポーリング間隔）。
const STATUS_POLL_MS = 100;
/** How long a broken call waits for its worker's exit to be observed. （接続が切れた呼び出しが、ワーカー終了の検知を待つ時間） */
const EXIT_GRACE_MS = 100;
/** Every request but `execute`, which answers when its call settles. （`execute` 以外の全リクエストのタイムアウト。`execute` は呼び出しが確定した時点で応答するため対象外） */
const CONTROL_REQUEST_TIMEOUT_MS = 10_000;
/** Above the worker's result bound, so no answer it may give is cut off. （ワーカー側の結果サイズ上限より大きくし、正当な応答が切り捨てられないようにする） */
export const MANAGED_RUNTIME_RESPONSE_LIMIT_BYTES = 2 * 1024 * 1024;
// 【補足】ローカル実行時の「能力ダイジェスト（capability digest）」。boot と attest で同じ値を送り、
// ワーカーが想定どおりの能力セットで起動したことを照合するための固定識別子。
const LOCAL_CAPABILITY_DIGEST = `sha256:${createHash('sha256')
  .update('qwen-code/managed-session-runtime/1')
  .digest('hex')}`;
// 【補足】文字列リテラルのユニオン型（Java の enum に近い）。ワーカーの HTTP ルートの論理名。
type RouteKey = 'attest' | 'execute' | 'status' | 'cancel' | 'acknowledge';

// 【補足】起動・認証が済んだワーカー 1 世代（incarnation）の情報。launchWorker() が生成する。
export interface StartedWorker {
  readonly tracked: TrackedChildProcess;
  readonly url: URL;
  readonly boot: ManagedRuntimeWorkerBoot;
  readonly routes: ReadonlyMap<string, string>;
  /** The header in which the worker names its incarnation, in lower case. （ワーカーが自分の世代 ID を返す HTTP ヘッダー名。小文字） */
  readonly incarnationHeader: string;
  /**
   * Aborted once the worker exited: its port may then belong to any process,
   * so nothing is sent there again.
   *
   * 日本語
   * ワーカーが終了すると中断（abort）される。終了後はそのポートを別プロセスが使っている
   * 可能性があるため、以後そこへは何も送らない。
   */
  readonly gone: AbortSignal;
  /** The ledger file this worker keeps its Shell process groups in. （このワーカーが Shell のプロセスグループを記録する台帳ファイル） */
  readonly ledgerPath?: string;
}

/**
 * How the session's workers report to their host an engine that can admit no
 * new Managed sessions: `report` on a stop that could not be proven, `lift`
 * with the same reason once the reaper proves it.
 *
 * 日本語
 * 新しい Managed セッションを受け入れられないエンジン状態（隔離 / quarantine）をホストへ伝える窓口。
 * 停止を証明できなかったときに `report`、刈り取り（reaper）が証明できたら同じ理由で `lift` する。
 * 【補足】実体は createManagedRuntimeEnvironment() で Config の
 * reportManagedEngineQuarantine / clearManagedEngineQuarantine に接続される。
 */
export interface ManagedEngineQuarantineSink {
  report(reason: Error): void;
  lift(reason: Error): void;
}

/** The session-worker's shares of the environment's options. （実行環境オプションのうち、セッションワーカーが使う部分） */
export interface ManagedSessionRuntimeWorkerOptions {
  /** Where each worker incarnation's ledger file lives; set by the host. （ワーカー各世代の台帳ファイルを置くディレクトリ。ホストが設定） */
  readonly ledgerDir?: string;
  readonly quarantine?: ManagedEngineQuarantineSink;
}

interface WorkerResponse {
  readonly status: number;
  readonly body: unknown;
}

/** The worker could not be reached, or answered outside the protocol. （ワーカーに到達できなかった、またはプロトコル外の応答をした） */
class WorkerTransportError extends Error {
  /** Whether the request never reached the worker, so nothing ran. （リクエストがワーカーに届かず、何も実行されていないことが確実か） */
  readonly undelivered: boolean;

  constructor(message: string, options?: ErrorOptions, undelivered?: boolean) {
    super(message, options);
    // 【補足】明示指定が無ければ、原因が ECONNREFUSED（接続拒否 = 誰も待ち受けていない）のときだけ
    // 「未配達」とみなす。それ以外の切断はワーカーが処理を始めた可能性があるため未配達とは言えない。
    this.undelivered =
      undelivered ??
      (options?.cause as NodeJS.ErrnoException | undefined)?.code ===
        'ECONNREFUSED';
  }
}

// Node reads `_` for `-` in option names, so `--inspect_brk` opens one too.
// Node はオプション名の `-` を `_` と同一視するため、`--inspect_brk` でもデバッガが開く。
// 【補足】ワーカーにデバッガ（inspector）を開かせると外部から任意コード実行され得るため、これらのフラグを除去する。
const INSPECT_FLAGS: ReadonlySet<string> = new Set([
  '--inspect',
  '--inspect-brk',
  '--inspect-brk-node',
  '--inspect-wait',
  '--inspect-port',
  '--debug-port',
]);
// An options file would give the worker again what was removed from its
// environment, such as an inspector flag in NODE_OPTIONS.
// オプションファイルを読ませると、環境から取り除いたもの（NODE_OPTIONS 内の inspector フラグなど）を
// ワーカーに再び与えてしまうため、これも除去対象とする。
const OPTIONS_FILE_FLAGS: ReadonlySet<string> = new Set([
  '--env-file',
  '--env-file-if-exists',
  '--experimental-config-file',
  '--experimental-default-config-file',
]);
// These take their value as the next entry unless it follows `=`.
// これらは `=` で値を続けない限り、次の要素を値として取る（例: `--env-file .env`）。
const SEPARATE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--inspect-port',
  '--debug-port',
  '--env-file',
  '--env-file-if-exists',
  '--experimental-config-file',
]);

/** The positions of the options the worker must not start with. （ワーカー起動時に渡してはならないオプションの位置） */
// 【補足】例: ['--inspect-port', '9229', '--max-old-space-size=4096'] → {0, 1}。
// 値を別要素で取るフラグは、その値の位置（++index）も一緒に除外する。
function withheldOptionIndexes(options: readonly string[]): Set<number> {
  const indexes = new Set<number>();
  for (let index = 0; index < options.length; index++) {
    const option = options[index]!;
    if (!option.startsWith('--')) continue;
    const flag = option.split('=', 1)[0]!.replaceAll('_', '-');
    if (!INSPECT_FLAGS.has(flag) && !OPTIONS_FILE_FLAGS.has(flag)) continue;
    indexes.add(index);
    if (SEPARATE_VALUE_FLAGS.has(flag) && !option.includes('=')) {
      indexes.add(++index);
    }
  }
  return indexes;
}

/**
 * The Node options the worker starts with: these without the inspector flags,
 * which would open a debugger, or stop at the first line until one attaches,
 * and without options files.
 *
 * 日本語
 * ワーカーが起動時に使う Node オプション。与えられたものから、デバッガを開いたり
 * 接続されるまで先頭行で停止させたりする inspector フラグと、オプションファイル指定を除いたもの。
 * 【補足】currentCliWorkerLaunch() が process.execArgv に適用する。
 */
export function workerExecArgv(options: readonly string[]): string[] {
  const indexes = withheldOptionIndexes(options);
  return options.filter((_, index) => !indexes.has(index));
}

/**
 * A `NODE_OPTIONS` value without its inspector flags, or the value itself when
 * it holds none. Node splits the value at spaces outside double quotes, where
 * a backslash escapes the next character; every option kept is copied as
 * written, so a quoted path keeps its spacing.
 *
 * 日本語
 * `NODE_OPTIONS` の値から inspector フラグを除いたもの。含まれていなければ値をそのまま返す。
 * Node はダブルクォート外の空白で値を分割し、クォート内ではバックスラッシュが次の 1 文字をエスケープする。
 * 残すオプションは書かれたとおりにコピーするので、クォートされたパスの空白も保たれる。
 * 【補足】処理手順: (1) Node と同じ規則で 1 文字ずつ走査し、解釈後の `option` と原文 `written` を組で集める
 * (2) withheldOptionIndexes() で除外位置を求める (3) 除外が無ければ元の文字列を返し、
 * あれば残りの原文を空白で連結する。
 */
export function nodeOptionsWithoutInspectFlags(value: string): string {
  const entries: Array<{ option: string; written: string }> = [];
  let option = '';
  let written = '';
  let quoted = false;
  const endEntry = (): void => {
    // As in Node, an entry such as `""` names no option.
    // Node と同様、`""` のような要素は何のオプションも表さない（捨てる）。
    if (option !== '') entries.push({ option, written });
    option = '';
    written = '';
  };
  for (let index = 0; index < value.length; index++) {
    const char = value[index]!;
    if (char === ' ' && !quoted) {
      endEntry();
      continue;
    }
    written += char;
    if (char === '"') {
      quoted = !quoted;
    } else if (char === '\\' && quoted && index + 1 < value.length) {
      option += value[++index];
      written += value[index];
    } else {
      option += char;
    }
  }
  endEntry();
  const indexes = withheldOptionIndexes(entries.map((entry) => entry.option));
  if (indexes.size === 0) return value;
  return entries
    .filter((_, index) => !indexes.has(index))
    .map((entry) => entry.written)
    .join(' ');
}

// 【補足】ワーカープロセスの起動方法（コマンド・引数・環境変数）。テストでは差し替え可能。
export interface ManagedRuntimeWorkerLaunch {
  /** The node binary and arguments that start the worker command. （ワーカーコマンドを起動する node 実行ファイルと引数） */
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}

/** The worker command of the CLI this process runs. （このプロセスが動かしている CLI のワーカーコマンド） */
// 【補足】既定の起動方法。同じ node 実行ファイル（process.execPath）・同じ CLI エントリスクリプトで
// `managed-runtime-worker` サブコマンドを起動する。QWEN_CLI_ENTRY があればそれを優先する。
export function currentCliWorkerLaunch(): ManagedRuntimeWorkerLaunch {
  const cliEntry = process.env['QWEN_CLI_ENTRY'] || process.argv[1];
  if (!cliEntry) {
    throw new Error('The Managed Runtime worker needs the CLI entry script.');
  }
  // The worker boots as this process did, with the loader vars its boot
  // scrub removed; the worker scrubs them from its own commands.
  // ワーカーはこのプロセスと同じ条件で起動する。つまり、このプロセスの起動時の除去処理（boot scrub）で
  // 消されたローダー用環境変数を戻して渡す。ワーカーは自分が実行するコマンドからそれらを除去する。
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...Object.fromEntries(processBootLoaderEnv),
  };
  // Node reads inspector flags from NODE_OPTIONS too, where execArgv does not
  // show them, and on Windows under any spelling of its name.
  // Node は NODE_OPTIONS からも inspector フラグを読む（execArgv には現れない）。Windows では
  // 環境変数名の大文字小文字を問わないため、どの綴りのキーも対象にする（isNodeOptionsEnvKey）。
  // 【補足】除去後に空文字になったらキー自体を削除する。
  for (const key of Object.keys(env)) {
    const nodeOptions = env[key];
    if (!isNodeOptionsEnvKey(key) || nodeOptions === undefined) continue;
    const kept = nodeOptionsWithoutInspectFlags(nodeOptions);
    if (kept === nodeOptions) continue;
    if (kept !== '') env[key] = kept;
    else delete env[key];
  }
  return {
    command: process.execPath,
    args: [
      ...workerExecArgv(process.execArgv),
      cliEntry,
      'managed-runtime-worker',
    ],
    env,
  };
}

/**
 * The Runtime worker of one Managed session: `qwen managed-runtime-worker`
 * with boot v1, started on the first call and bound to the session's
 * directory. The session owns it exclusively; its process tree is tracked so
 * closing proves every known process group gone.
 *
 * 日本語
 * Managed セッション 1 つ分の Runtime ワーカー。boot v1 で起動する `qwen managed-runtime-worker` で、
 * 最初の呼び出し時に起動され、セッションのディレクトリに束縛される。セッションが排他的に所有し、
 * プロセスツリーを追跡しているので、close 時には既知のプロセスグループがすべて消えたことを証明できる。
 * 【補足】状態:
 * - registry: 起動した子プロセスの追跡（ProcessRegistry）。close() で一括停止する。
 * - starting: 現在のワーカー世代の起動 Promise。終了・失敗すると undefined に戻り、次の呼び出しで再起動される。
 * - closed: close() 後は新規呼び出しを受け付けない。
 */
export class ManagedSessionRuntimeWorker {
  private readonly registry = new ProcessRegistry();
  private starting?: Promise<StartedWorker>;
  private closed = false;
  /** Every ledger file this session ever named, swept when the worker exits. （このセッションがこれまでに使った全台帳ファイル。ワーカー終了時に掃除する） */
  private readonly ledgerPaths = new Set<string>();

  // 【補足】TypeScript の「パラメータプロパティ」: 引数に private readonly を付けると、
  // Java のようにフィールド宣言と代入を書かなくても同名フィールドになる。
  constructor(
    private readonly sessionId: string,
    private readonly directory: string,
    private readonly launch: () => ManagedRuntimeWorkerLaunch = currentCliWorkerLaunch,
    private readonly cancelSettleTimeoutMs = CANCEL_SETTLE_TIMEOUT_MS,
    private readonly options: ManagedSessionRuntimeWorkerOptions = {},
  ) {}

  /**
   * Runs one call to its settled result. A call the worker refused or could
   * not start resolves `not_started`; a call whose outcome cannot be learned
   * rejects with {@link ManagedRuntimeOutcomeUnknownError}. `callId`, the
   * host's id for the call, names it in the worker's journal too.
   *
   * Journal-free convenience for tests: the dispatched session's calls run
   * through `createManagedRuntimeEnvironment`, which admits and settles
   * durably around this same path. Nobody may dispatch a Managed session's
   * call through this method — nothing it writes proves the call ran.
   *
   * 日本語
   * 1 つの呼び出しを確定結果まで実行する。ワーカーが拒否した、または開始できなかった呼び出しは
   * `not_started` で解決し、結果が分からない呼び出しは {@link ManagedRuntimeOutcomeUnknownError} で
   * reject する。`callId`（ホスト側の呼び出し ID）はワーカーのジャーナルでもその呼び出しを指す名前になる。
   *
   * ジャーナル（耐久記録）を伴わないテスト用の簡易版。実際にディスパッチされるセッションの呼び出しは
   * `createManagedRuntimeEnvironment` を通り、同じ経路の前後で耐久的な受理（admit）と確定（settle）を行う。
   * Managed セッションの呼び出しをこのメソッドでディスパッチしてはならない。ここで書かれるものは
   * 呼び出しが実行されたことを何も証明しないからである。
   */
  async execute(
    toolName: string,
    input: Record<string, unknown>,
    signal: AbortSignal,
    callId: string = randomUUID(),
  ): Promise<ManagedToolResultPayload> {
    signal.throwIfAborted();
    const worker = await this.ensureStarted(signal);
    // A session closed or a call cancelled while the worker started is not
    // sent.
    // ワーカー起動中にセッションが閉じられた、または呼び出しがキャンセルされた場合は送信しない。
    if (worker === undefined) {
      return { executionStatus: 'cancelled', responseParts: [] };
    }
    return this.executeIn(
      worker,
      toolName,
      JSON.parse(JSON.stringify(input)) as Record<string, unknown>,
      signal,
      this.referenceFor(callId, input),
    );
  }

  /**
   * The session's worker, started on its first use. A call cancelled while it
   * starts resolves undefined and is not sent; the worker goes on starting
   * for the session's next call. The caller reads the incarnation for the
   * binding it writes before dispatching.
   *
   * 日本語
   * セッションのワーカー（初回使用時に起動）。起動中にキャンセルされた呼び出しは undefined で解決し
   * 送信されないが、ワーカーはセッションの次の呼び出しのために起動を続ける。呼び出し側は
   * ディスパッチ前に書く束縛（binding）のため、ワーカーの世代（incarnation）を読み取る。
   * 【補足】Promise.race で「起動完了」と「中断シグナル」を競わせる。中断側が勝っても起動処理自体は
   * キャンセルしない（this.starting に残り再利用される）。
   */
  async ensureStarted(signal: AbortSignal): Promise<StartedWorker | undefined> {
    signal.throwIfAborted();
    let stopWatching = () => {};
    const cancelled = new Promise<undefined>((resolve) => {
      const onAbort = () => resolve(undefined);
      signal.addEventListener('abort', onAbort, { once: true });
      stopWatching = () => signal.removeEventListener('abort', onAbort);
    });
    let worker: StartedWorker | undefined;
    try {
      worker = await Promise.race([this.start(), cancelled]);
    } catch (error) {
      if (this.closed) {
        throw new Error('The Managed session is closing.', { cause: error });
      }
      throw error;
    } finally {
      stopWatching();
    }
    // A session closed while the worker started gets no more calls.
    // ワーカー起動中に閉じられたセッションは、以後の呼び出しを受け付けない。
    if (this.closed) throw new Error('The Managed session is closing.');
    if (worker === undefined || signal.aborted) return undefined;
    return worker;
  }

  /**
   * Runs one call on an already started worker, so the binding the caller
   * committed names the very worker the call goes to. A worker that died
   * meanwhile answers undelivered: the call is reported not started instead
   * of being quietly handed to the next generation it has no binding for.
   *
   * 日本語
   * 起動済みのワーカー上で 1 つの呼び出しを実行する。これにより、呼び出し側がコミットした束縛が
   * 実際に呼び出しを送るワーカーそのものを指すことが保証される。その間に死んだワーカーは「未配達」と
   * 応答し、呼び出しは束縛の無い次世代ワーカーに黙って渡されるのではなく、未開始（not started）と報告される。
   * 【補足】処理の流れ:
   * 1. `execute` を送る（タイムアウト無し。giveUp で放棄できる）。中断シグナルが来たら cancel を並行送信する。
   * 2. 200 で settled な結果が返ればそれを返す。4xx はワーカーが実行前に拒否したので not_started。
   * 3. それ以外（接続断・未確定など）は awaitSettlement() で status をポーリングして確定を待つ。
   * 4. 確定できなければ ManagedRuntimeOutcomeUnknownError（結果不明）を投げる。
   */
  async executeIn(
    worker: StartedWorker,
    toolName: string,
    input: Record<string, unknown>,
    signal: AbortSignal,
    reference: ManagedToolReference,
  ): Promise<ManagedToolResultPayload> {
    signal.throwIfAborted();
    let settled = false;
    let cancelling: Promise<void> | undefined;
    // A cancelled call that has not settled by then has an unknown outcome.
    // キャンセルされた呼び出しがこの時点までに確定しなければ、結果は不明とする。
    const giveUp = new AbortController();
    // Ends the cancel retries however the call ended.
    // 呼び出しがどう終わっても、cancel の再試行を終わらせる。
    const ended = new AbortController();
    let giveUpTimer: NodeJS.Timeout | undefined;
    const cancel = () => {
      giveUpTimer = setTimeout(
        () => giveUp.abort(),
        this.cancelSettleTimeoutMs,
      );
      cancelling = (async () => {
        // A cancel can overtake its call: until the worker has recorded the
        // call, it does not know the reference.
        // cancel が本体の呼び出しを追い越すことがある。ワーカーが呼び出しを記録するまでは
        // その参照（reference）を知らないため、state が 'unknown' の間は間隔を空けて再送する。
        while (!ended.signal.aborted && !giveUp.signal.aborted) {
          const answer = await this.request(worker, 'cancel', {
            protocolVersion: 2,
            reference,
          }).catch(() => undefined);
          if (
            (answer?.body as { state?: unknown } | undefined)?.state !==
            'unknown'
          ) {
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, STATUS_POLL_MS));
        }
      })();
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      let response: WorkerResponse | undefined;
      try {
        response = await this.request(
          worker,
          'execute',
          { protocolVersion: 2, reference, toolName, input },
          giveUp.signal,
        );
      } catch (error) {
        if (!(error instanceof WorkerTransportError)) throw error;
        if (error.undelivered) {
          // The worker was gone before the call reached it.
          // 呼び出しが届く前にワーカーが消えていた（何も実行されていない）。
          this.forget(worker);
          settled = true;
          return {
            executionStatus: 'not_started',
            responseParts: [],
            error: { message: 'The Runtime worker was not running.' },
          };
        }
        // A broken connection often means the worker died: let its exit
        // land before asking anything on the port it held.
        // 接続断はワーカーの死を意味することが多い。そのポートに何か問い合わせる前に、
        // 終了の検知が届くのを少し待つ。
        await exitOrTimeout(worker.gone, EXIT_GRACE_MS);
      }
      if (response?.status === 200) {
        const result = settledResult(response.body);
        if (result) {
          settled = true;
          return result;
        }
      } else if (
        response !== undefined &&
        response.status >= 400 &&
        response.status < 500
      ) {
        // The worker refuses a call before it journals or runs it.
        // ワーカーは呼び出しをジャーナルに記録・実行する前に拒否する（だから未開始と言える）。
        settled = true;
        return {
          executionStatus: 'not_started',
          responseParts: [],
          error: { message: refusalMessage(response.body) },
        };
      }
      const result = await this.awaitSettlement(
        worker,
        reference,
        giveUp.signal,
      );
      settled = true;
      return result;
    } finally {
      ended.abort();
      signal.removeEventListener('abort', cancel);
      clearTimeout(giveUpTimer);
      // 【補足】確定しないまま抜ける（例外）場合は、送信中の cancel 再試行の完了を待ってから抜ける。
      if (!settled) await cancelling;
    }
  }

  /** The reference identifying one call, built once and reused wholesale. （1 つの呼び出しを識別する参照。一度だけ作り、丸ごと使い回す） */
  // 【補足】sessionId / promptId / callId と、引数の SHA-256 ダイジェスト（argsDigest）の組。
  // JSON 往復で正規化してからダイジェストを取るので、undefined 等の差でずれない。
  // promptId は AsyncLocalStorage（promptIdContext）から現在のプロンプト ID を取得する。
  referenceFor(
    callId: string,
    params: Record<string, unknown>,
  ): ManagedToolReference {
    const normalized = JSON.parse(JSON.stringify(params)) as Record<
      string,
      unknown
    >;
    return {
      sessionId: this.sessionId,
      promptId: promptIdContext.getStore() ?? 'unknown',
      callId,
      argsDigest: `sha256:${managedToolDigest(normalized)}`,
    };
  }

  /**
   * Tells the worker its caller settled a call durably, so the worker may
   * drop the call's payload. Best-effort: nothing depends on it landing — a
   * worker that never hears it is as correct, and as large, as before. A
   * replaced worker generation answers unknown, which changes nothing either.
   *
   * 日本語
   * 呼び出し側がその呼び出しを耐久的に確定したことをワーカーに伝え、ワーカーが呼び出しのペイロードを
   * 破棄できるようにする。ベストエフォートであり、届くことに依存する処理は無い。届かなかったワーカーも
   * 以前と同じく正しく（その分メモリは大きいまま）動く。置き換わった世代のワーカーは unknown と答えるが、
   * それでも何も変わらない。
   */
  async acknowledge(reference: ManagedToolReference): Promise<void> {
    let worker: StartedWorker | undefined;
    try {
      worker = this.starting !== undefined ? await this.starting : undefined;
    } catch {
      return;
    }
    if (worker === undefined || this.closed) return;
    try {
      await this.request(worker, 'acknowledge', {
        protocolVersion: 2,
        reference,
      });
    } catch {
      // The committed outcome stands; the payload stays with the worker.
      // コミット済みの結果はそのまま有効。ペイロードはワーカーに残るだけ。
    }
  }

  /**
   * Terminates the process tree of every worker the session started and
   * waits until each is gone. Then sweeps every ledger its workers kept:
   * whatever the registry could not name, the ledger does.
   *
   * 日本語
   * セッションが起動したすべてのワーカーのプロセスツリーを終了させ、それぞれが消えるまで待つ。
   * その後、ワーカーが使った全台帳を掃除する。レジストリが把握できなかったもの（Shell が起動した
   * プロセスグループ等）は台帳が把握している。
   * 【補足】失敗は集めて最後に AggregateError でまとめて投げる。dispose() や結果不明時のブロック処理から呼ばれる。
   */
  async close(): Promise<void> {
    this.closed = true;
    // A worker that is starting is in the registry from its spawn on, and a
    // launch that has not spawned yet finds the registry draining.
    // 起動中のワーカーも spawn 時点からレジストリに入っている。まだ spawn していない起動処理は
    // レジストリが停止処理中（draining）であることを見て起動しない。
    const failures: unknown[] = [];
    try {
      await this.registry.shutdown();
    } catch (error) {
      // A worker that had to be killed, as Windows always does, is gone all
      // the same; only a tree that could not be proven gone is a failure.
      // 強制終了が必要だったワーカー（Windows では常にそう）でも消えたことに変わりはない。
      // 失敗とするのは、消えたと証明できなかったツリーだけ（ProcessExitError は除外）。
      const parts = error instanceof AggregateError ? error.errors : [error];
      failures.push(
        ...parts.filter((part) => !(part instanceof ProcessExitError)),
      );
    }
    for (const ledgerPath of [...this.ledgerPaths]) {
      // A path whose unproven sweep already armed a reaper is the reaper's
      // to settle: re-sweeping it here pays a second proof budget over the
      // same groups and re-reports a quarantine that is already counted. But
      // deferring is not proving: close() must reject with the reason that
      // armed the reaper rather than resolve as if the stop were done.
      // 証明できなかった掃除のためにすでに刈り取り（reaper）が起動しているパスは、reaper に任せる。
      // ここで再掃除すると同じグループに対して 2 回目の証明時間を払い、すでに計上済みの隔離を
      // 二重報告してしまう。ただし先送りは証明ではないので、close() は停止完了のように成功するのではなく、
      // reaper を起動した理由で reject しなければならない。
      const armedReason = this.unprovenLedgerPaths.get(ledgerPath);
      if (armedReason !== undefined) {
        failures.push(armedReason);
        continue;
      }
      try {
        await this.sweepLedgerOnce(ledgerPath);
      } catch (error) {
        failures.push(toRuntimeError(error));
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, 'The Runtime worker did not stop.');
    }
  }

  /**
   * Ledger paths whose unproven stop is already reported and being retried,
   * with the reason that armed them: a close() that defers the sweep to the
   * armed reaper must reject with THAT reason rather than resolve as if the
   * stop were proven.
   *
   * 日本語
   * 停止を証明できなかったことがすでに報告され、再試行中の台帳パスと、それを起動した理由。
   * 掃除を起動済み reaper に任せる close() は、停止が証明されたかのように成功せず、その理由で reject する。
   */
  private readonly unprovenLedgerPaths = new Map<string, Error>();

  /**
   * Reports a stop the ledger's sweep could not prove: the engine is
   * quarantined while a reaper keeps retrying, and lifted with the same
   * reason once every group the ledger names is gone. One report per ledger
   * path at a time — the exit hook and close() race each other to it.
   *
   * 日本語
   * 台帳の掃除で証明できなかった停止を報告する。reaper が再試行を続ける間エンジンは隔離され、
   * 台帳が挙げるすべてのグループが消えたら同じ理由で解除される。報告は台帳パスごとに同時に 1 回だけ
   * （終了フックと close() がここへ競合して来るため）。
   * 【補足】startLedgerReaper() の 1 つ目のコールバックが各試行の判定（'proven' / 'unproven' / 'terminal'）、
   * 2 つ目が証明成功時の解除処理。'terminal' は永久に証明できないことを表し、隔離は残り続ける。
   */
  private reportUnproven(ledgerPath: string, reason: Error): void {
    if (this.unprovenLedgerPaths.has(ledgerPath)) return;
    this.unprovenLedgerPaths.set(ledgerPath, reason);
    this.options.quarantine?.report(reason);
    // The groups the last failure named: a sweep that finds the file gone
    // has proven nothing about them, so the lift waits for their own
    // deaths; a retired ledger can never be proven. They accumulate, never
    // replace: a later failure that names fewer groups — a transient read
    // error names none — must not forget the ones earlier failures left
    // outstanding.
    // 直近の失敗が挙げたグループ。ファイルが消えていた掃除はそれらについて何も証明していないので、
    // 解除はそれらのグループ自身の消滅を待つ。退避（retired）された台帳は決して証明できない。
    // これらは置き換えず蓄積する: 後の失敗が挙げるグループが少なくても（一時的な読み取りエラーなら 0 件）、
    // 以前の失敗で未解決のまま残ったグループを忘れてはならない。
    let lastNamed = unprovenGroupsOf(reason);
    let sawRetired = sweepRetiredLedger(reason);
    startLedgerReaper(
      async (): Promise<LedgerReaperVerdict> => {
        let verdict: LedgerSweepVerdict;
        try {
          // No exitWitnessed here: the witness is fresh only at the exit it
          // names, and a retry minutes later must judge by the live table
          // alone — or signal nothing where no table can be read — rather
          // than SIGKILL whatever now answers on a recycled id.
          // ここでは exitWitnessed を指定しない。終了の目撃情報が新鮮なのはその終了時点だけで、
          // 数分後の再試行は現在のプロセス表だけで判断すべき（表が読めなければ何もシグナルしない）。
          // そうしないと、再利用された ID で今応答している無関係なプロセスを SIGKILL しかねない。
          verdict = await sweepWorkerLedger(ledgerPath);
        } catch (error) {
          sawRetired = sawRetired || sweepRetiredLedger(error);
          lastNamed = [...new Set([...lastNamed, ...unprovenGroupsOf(error)])];
          throw error;
        }
        if (verdict === 'proven') return 'proven';
        const alive = lastNamed.filter(
          (pgid) => processGroupLiveness(pgid) !== 'gone',
        );
        if (alive.length === 0) {
          // Nothing was ever named — the file itself was unreadable, or set
          // aside — so an empty probe over a vanished file is no proof: the
          // stop stays unprovable and the quarantine stands.
          // 何も挙げられていなかった（ファイル自体が読めなかった、または退避された）場合、消えたファイルに
          // 対する空の調査は証明にならない。停止は証明不能のまま 'terminal' とし、隔離は維持される。
          return sawRetired || lastNamed.length === 0 ? 'terminal' : 'proven';
        }
        lastNamed = alive;
        return 'unproven';
      },
      () => {
        this.unprovenLedgerPaths.delete(ledgerPath);
        this.options.quarantine?.lift(reason);
      },
    );
  }

  /**
   * Sweeps one ledger exactly once per task: the exit-hook sweep, the
   * close() path and a launch-failure inline sweep all join the one already
   * running, never a second one over it.
   *
   * 日本語
   * 1 つの台帳をタスクごとにちょうど 1 回掃除する。終了フックの掃除、close() 経路、起動失敗時の
   * インライン掃除はいずれも実行中のものに合流し、重ねて 2 回目を走らせない。
   * 【補足】パスをキーに実行中 Promise を共有する「重複排除（single-flight）」パターン。
   */
  private readonly sweepsInFlight = new Map<string, Promise<void>>();

  private async sweepLedgerOnce(ledgerPath: string): Promise<void> {
    const inFlight = this.sweepsInFlight.get(ledgerPath);
    if (inFlight !== undefined) return inFlight;
    const promise = (async () => {
      try {
        await sweepWorkerLedger(ledgerPath, { exitWitnessed: true });
      } catch (error) {
        this.reportUnproven(ledgerPath, toRuntimeError(error));
        throw error;
      }
    })();
    this.sweepsInFlight.set(ledgerPath, promise);
    try {
      await promise;
    } finally {
      if (this.sweepsInFlight.get(ledgerPath) === promise) {
        this.sweepsInFlight.delete(ledgerPath);
      }
    }
  }

  /**
   * Sweeps the ledger of a worker that exited between calls: whatever it
   * left running is no session's future work, so its groups die now.
   *
   * 日本語
   * 呼び出しの合間に終了したワーカーの台帳を掃除する。それが残したプロセスはどのセッションの
   * 今後の作業でもないので、そのグループは今ここで終了させる。
   */
  private async sweepDeadWorkerLedger(worker: StartedWorker): Promise<void> {
    if (!worker.ledgerPath) return;
    await this.sweepLedgerOnce(worker.ledgerPath).catch(() => undefined);
  }

  // 【補足】status ルートを STATUS_POLL_MS 間隔でポーリングし、呼び出しの確定結果を待つ。
  // giveUp が中断されたら最後に 1 回だけ確認し、それでも未確定なら結果不明として例外を投げる。
  private async awaitSettlement(
    worker: StartedWorker,
    reference: ManagedToolReference,
    giveUp: AbortSignal,
  ): Promise<ManagedToolResultPayload> {
    while (true) {
      // A worker that exited cannot answer for the call, and its port may now
      // belong to another process; one being closed is about to.
      // 終了したワーカーは呼び出しについて答えられず、そのポートは別プロセスのものかもしれない。
      // close 中のワーカーもまもなくそうなる。
      if (worker.gone.aborted || this.closed) {
        throw new ManagedRuntimeOutcomeUnknownError(
          'The Runtime worker exited during a tool call.',
        );
      }
      // One last look once the wait is over: the call may just have settled.
      // 待ち時間が尽きたら最後にもう一度だけ確認する（ちょうど確定したところかもしれない）。
      const lastLook = giveUp.aborted;
      let response: WorkerResponse;
      try {
        response = await this.request(worker, 'status', {
          protocolVersion: 2,
          reference,
        });
      } catch (error) {
        throw new ManagedRuntimeOutcomeUnknownError(
          'The Runtime worker stopped answering for a tool call.',
          { cause: error },
        );
      }
      const body = response.body as { state?: unknown } | undefined;
      if (response.status !== 200 || body?.state === 'unknown') {
        throw new ManagedRuntimeOutcomeUnknownError(
          'The Runtime worker does not know how a tool call ended.',
        );
      }
      const result = settledResult(response.body);
      if (result) return result;
      if (lastLook) {
        throw new ManagedRuntimeOutcomeUnknownError(
          'A cancelled Runtime tool call did not settle.',
        );
      }
      await new Promise((resolve) => setTimeout(resolve, STATUS_POLL_MS));
    }
  }

  private start(): Promise<StartedWorker> {
    if (this.closed) {
      return Promise.reject(new Error('The Managed session is closing.'));
    }
    if (this.starting) return this.starting;
    const starting = this.launchWorker();
    this.starting = starting;
    // A worker that failed to start, or exited between calls, is replaced;
    // one that exited with a ledger full of groups is swept, however it died.
    // 起動に失敗した、または呼び出しの合間に終了したワーカーは置き換えられる。グループの残った台帳を
    // 持って終了したワーカーは、どう死んだかに関わらず掃除される。
    // 【補足】starting.then(成功時, 失敗時): 成功時は終了を待って sweepAfterExit()、失敗時は forget() で
    // starting をクリアし、次の呼び出しで再起動させる。
    const forget = () => {
      if (this.starting === starting && !this.closed) this.starting = undefined;
    };
    void starting.then(
      (worker) => worker.tracked.exited.then(() => this.sweepAfterExit(worker)),
      forget,
    );
    return starting;
  }

  /**
   * Fires when a worker's exit is witnessed — start()'s own observation, the
   * dominant between-calls path — and sweeps its ledger exactly once, with
   * its replacement clearing `starting` only on the session's behalf.
   *
   * 日本語
   * ワーカーの終了が検知されたとき（start() 自身の監視で、呼び出しの合間の主要な経路）に発火し、
   * その台帳をちょうど 1 回掃除する。`starting` のクリアは、それがまだこのワーカーを指している場合に
   * 限り、セッションに代わって行う（すでに置き換わっていれば触らない）。
   */
  private sweepAfterExit(worker: StartedWorker): void {
    void this.sweepDeadWorkerLedger(worker);
    void this.starting?.then(
      (current) => {
        if (current === worker && !this.closed) this.starting = undefined;
      },
      // A replacement that failed to start has no exit to witness.
      // 起動に失敗した置き換えワーカーには、検知すべき終了が無い。
      () => undefined,
    );
  }

  /** Stops `worker` and lets the next call start a new one in its place. （`worker` を停止し、次の呼び出しで代わりのワーカーを起動させる） */
  private forget(worker: StartedWorker): void {
    // Replaced at once, not after the termination window: a replacement may
    // already be queued behind a call that met this worker hung. The exit
    // hook owns the ledger sweep alone — the same single-sweep rule as on
    // every witnessed exit.
    // 終了待ちの猶予期間の後ではなく、即座に置き換え可能にする。応答しないワーカーに当たった呼び出しの
    // 後ろに、置き換えワーカーがすでに待っているかもしれないため。台帳の掃除は終了フックだけが担当する
    // （終了を検知したときは常に 1 回だけ掃除する、という同じ規則）。
    void this.starting?.then(
      (current) => {
        if (current === worker && !this.closed) this.starting = undefined;
      },
      () => undefined,
    );
    void worker.tracked.terminate().catch(() => undefined);
  }

  // 【補足】ワーカー 1 世代を起動して認証するまでの手順:
  // 1. boot メッセージ（ランダムなトークン・世代 ID・リース ID 等）を作る
  // 2. 台帳パスを決め、ディレクトリを用意してから spawn（detached で独立プロセスグループにする）
  // 3. stdin に boot JSON を書いて閉じ、stdout の最初の行（ready）を読んで ID 群と URL を照合する
  // 4. attest ルートで認証し、世代 ID とリース ID が一致すれば StartedWorker を返す
  // 途中で失敗したらプロセスを終了させ、台帳を掃除してから例外を再送出する。
  private async launchWorker(): Promise<StartedWorker> {
    const boot: ManagedRuntimeWorkerBoot = {
      type: 'boot',
      version: 1,
      token: randomBytes(32).toString('hex'),
      runtimeInstanceId: this.sessionId,
      runtimeIncarnation: randomUUID(),
      leaseId: randomUUID(),
      epoch: 1,
      provisionRequestId: randomUUID(),
      tenantId: 'local',
      workspaceId: 'local',
      workspaceGeneration: '1',
      workspaceCwd: this.directory,
      capabilityDigest: LOCAL_CAPABILITY_DIGEST,
      isolationClass: 'session',
    };
    // Loaded on first use: the route table brings the worker's HTTP stack.
    // 初回使用時に読み込む（動的 import）。ルート表のモジュールはワーカーの HTTP スタックを丸ごと引き込むため。
    const { MANAGED_RUNTIME_INCARNATION_HEADER, OWNED_MANAGED_RUNTIME_ROUTES } =
      await import('./managed-runtime-attestation-contract.js');
    const routes = new Map<string, string>(
      OWNED_MANAGED_RUNTIME_ROUTES.map((route) => [route.key, route.path]),
    );
    const launch = this.launch();
    const ledgerPath = this.options.ledgerDir
      ? path.join(this.options.ledgerDir, `${boot.runtimeIncarnation}.json`)
      : undefined;
    if (ledgerPath !== undefined) {
      // Fail before spawn: a worker without its ledger cannot be swept.
      // spawn より前に失敗させる。台帳を持たないワーカーは掃除できないため。
      // 【補足】launchedLedgerPaths（モジュール全体の集合）に登録すると、起動時の古い台帳掃除の対象外になる。
      ensureLedgerDirectory(path.dirname(ledgerPath));
      this.ledgerPaths.add(ledgerPath);
      launchedLedgerPaths.add(ledgerPath);
    }
    const reservation = this.registry.reserve();
    let child;
    try {
      child = spawn(launch.command, [...launch.args], {
        cwd: this.directory,
        env:
          ledgerPath === undefined
            ? (launch.env ?? process.env)
            : {
                ...(launch.env ?? process.env),
                [MANAGED_RUNTIME_LEDGER_ENV]: ledgerPath,
              },
        // The IPC channel carries no messages: the worker exits when it closes.
        // IPC チャネルではメッセージを送らない。チャネルが閉じたら（親が死んだら）ワーカーが終了する仕組み。
        // 【補足】stdin=boot 送信、stdout=ready 受信、stderr=親に継承。detached はプロセスグループ単位で kill するため。
        stdio: ['pipe', 'pipe', 'inherit', 'ipc'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch (error) {
      reservation.cancel();
      if (ledgerPath !== undefined) launchedLedgerPaths.delete(ledgerPath);
      throw error;
    }
    const tracked = reservation.attach(child, { ownsProcessTree: true });
    const gone = new AbortController();
    void tracked.exited.then(
      () => gone.abort(),
      () => gone.abort(),
    );
    try {
      child.stdin!.on('error', () => undefined);
      child.stdin!.end(JSON.stringify(boot));
      const ready = await readReady(child.stdout!, tracked);
      if (
        ready.type !== 'ready' ||
        ready.version !== 1 ||
        ready.runtimeInstanceId !== boot.runtimeInstanceId ||
        ready.runtimeIncarnation !== boot.runtimeIncarnation ||
        ready.leaseId !== boot.leaseId ||
        ready.epoch !== boot.epoch ||
        typeof ready.url !== 'string' ||
        !/^http:\/\/127\.0\.0\.1:\d+$/u.test(ready.url)
      ) {
        throw new Error('The Managed Runtime worker is not the one started.');
      }
      const worker = {
        tracked,
        url: new URL(ready.url),
        boot,
        routes,
        incarnationHeader: MANAGED_RUNTIME_INCARNATION_HEADER.toLowerCase(),
        gone: gone.signal,
        ledgerPath,
      };
      const attested = await this.request(worker, 'attest', {
        protocolVersion: 2,
        provisionRequestId: boot.provisionRequestId,
        tenantId: boot.tenantId,
        workspaceId: boot.workspaceId,
        workspaceGeneration: boot.workspaceGeneration,
        workspaceCwd: boot.workspaceCwd,
        capabilityDigest: boot.capabilityDigest,
        isolationClass: boot.isolationClass,
      });
      const identity = attested.body as Record<string, unknown> | undefined;
      if (
        attested.status !== 200 ||
        identity?.['runtimeIncarnation'] !== boot.runtimeIncarnation ||
        identity?.['leaseId'] !== boot.leaseId
      ) {
        throw new Error('The Managed Runtime worker failed attestation.');
      }
      return worker;
    } catch (error) {
      await tracked.terminate().catch(() => undefined);
      if (ledgerPath !== undefined) {
        // The failed worker may have written its ledger already; with the
        // skip-set entry it would stay invisible to every future sweep.
        // 失敗したワーカーがすでに台帳を書いているかもしれない。スキップ集合に残したままだと、
        // 今後のどの掃除からも見えなくなるので外してから掃除する。
        launchedLedgerPaths.delete(ledgerPath);
        void this.sweepLedgerOnce(ledgerPath).catch(() => undefined);
      }
      throw error;
    }
  }

  // 【補足】ワーカーへの HTTP POST 1 回分。Bearer トークンとリース ID / エポックをヘッダーで送り、
  // 応答 JSON を { status, body } で返す。stop（中断シグナル）があればそれで打ち切り、無ければ
  // CONTROL_REQUEST_TIMEOUT_MS でタイムアウトする。ワーカー終了（gone）時も打ち切る。
  private request(
    worker: StartedWorker,
    route: RouteKey,
    body: unknown,
    stop?: AbortSignal,
  ): Promise<WorkerResponse> {
    if (worker.gone.aborted) {
      // Nothing is sent to a port the worker no longer holds.
      // ワーカーがもう保持していないポートには何も送らない（未配達として reject）。
      return Promise.reject(
        new WorkerTransportError('The Runtime worker exited.', undefined, true),
      );
    }
    const payload = Buffer.from(JSON.stringify(body));
    return new Promise((resolve, reject) => {
      const request = http.request(
        {
          host: worker.url.hostname,
          port: worker.url.port,
          path: worker.routes.get(route),
          method: 'POST',
          // A fresh connection per call: a reused socket the worker closed
          // would fail a call the worker never saw.
          // 呼び出しごとに新しい接続を使う。ワーカーが閉じた再利用ソケット（keep-alive）だと、
          // ワーカーが見てもいない呼び出しが失敗してしまうため。
          agent: false,
          headers: {
            Authorization: `Bearer ${worker.boot.token}`,
            'Cache-Control': 'no-store',
            'Content-Type': 'application/json',
            'Content-Length': payload.byteLength,
            'X-Qwen-Managed-Lease-Id': worker.boot.leaseId,
            'X-Qwen-Managed-Lease-Epoch': String(worker.boot.epoch),
          },
        },
        (response) => {
          // Attestation proved who listens on the port; from then on only
          // the worker can name its incarnation, which no request carries.
          // An answer read as a result or a state must name it. A refusal
          // needs not: whoever sent it, the request did not run.
          // attestation でポートの待ち受け元が誰かは証明済み。以後、世代 ID を名乗れるのはワーカーだけで、
          // リクエスト側はそれを送らない。結果や状態として読む応答（200）は世代 ID を名乗らなければならない。
          // 拒否応答は名乗らなくてよい: 誰が返したにせよ、リクエストは実行されていないから。
          // 【補足】ワーカーが死んでポートが別プロセスに再利用された場合に、偽の成功応答を信じないための防御。
          if (
            route !== 'attest' &&
            response.statusCode === 200 &&
            response.headers[worker.incarnationHeader] !==
              worker.boot.runtimeIncarnation
          ) {
            reject(
              new WorkerTransportError(
                'The Runtime worker did not answer as itself.',
              ),
            );
            request.destroy();
            return;
          }
          // 【補足】応答本体を受信しつつサイズ上限を超えたら破棄する（メモリ保護）。
          const chunks: Buffer[] = [];
          let size = 0;
          response.on('data', (chunk: Buffer) => {
            size += chunk.byteLength;
            if (size > MANAGED_RUNTIME_RESPONSE_LIMIT_BYTES) {
              response.destroy(
                new WorkerTransportError(
                  'Runtime worker response is too large.',
                ),
              );
              return;
            }
            chunks.push(chunk);
          });
          response.on('error', (error) =>
            reject(new WorkerTransportError(error.message, { cause: error })),
          );
          response.on('end', () => {
            let parsed: unknown;
            try {
              const text = Buffer.concat(chunks).toString('utf8');
              parsed = text.length > 0 ? JSON.parse(text) : undefined;
            } catch (error) {
              reject(
                new WorkerTransportError(
                  'Runtime worker response is invalid.',
                  {
                    cause: error,
                  },
                ),
              );
              return;
            }
            resolve({ status: response.statusCode ?? 0, body: parsed });
          });
        },
      );
      request.on('error', (error) =>
        reject(new WorkerTransportError(error.message, { cause: error })),
      );
      const exited = () =>
        request.destroy(new WorkerTransportError('The Runtime worker exited.'));
      worker.gone.addEventListener('abort', exited, { once: true });
      request.on('close', () =>
        worker.gone.removeEventListener('abort', exited),
      );
      if (stop) {
        const abandon = () =>
          request.destroy(new WorkerTransportError('Abandoned the request.'));
        if (stop.aborted) abandon();
        else stop.addEventListener('abort', abandon, { once: true });
        request.on('close', () => stop.removeEventListener('abort', abandon));
      } else {
        request.setTimeout(CONTROL_REQUEST_TIMEOUT_MS, () =>
          request.destroy(new WorkerTransportError('The request timed out.')),
        );
      }
      request.end(payload);
    });
  }
}

/** Whether `candidate` is `root` or lies below it. （`candidate` が `root` 自身か、その配下にあるか） */
// 【補足】path.relative の結果が `..` で始まる、または絶対パス（Windows の別ドライブ）なら外側と判定する。
function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(
    path.resolve(root),
    path.resolve(root, candidate),
  );
  return (
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

// 【補足】ワーカー終了（gone の abort）か ms 経過のどちらか早い方で解決する Promise。
function exitOrTimeout(gone: AbortSignal, ms: number): Promise<void> {
  if (gone.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      gone.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    gone.addEventListener('abort', done, { once: true });
  });
}

// 【補足】ワーカーの stdout の最初の 1 行を ready メッセージ（JSON）として読む。
// タイムアウト・JSON 不正・先に終了、のいずれでも reject する。settled フラグで一度だけ確定させる。
function readReady(
  stdout: NodeJS.ReadableStream,
  tracked: TrackedChildProcess,
): Promise<ManagedRuntimeWorkerReady> {
  const lines = createInterface({ input: stdout, crlfDelay: Infinity });
  return new Promise<ManagedRuntimeWorkerReady>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error, ready?: ManagedRuntimeWorkerReady) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(ready!);
    };
    const timer = setTimeout(
      () => finish(new Error('The Managed Runtime worker did not get ready.')),
      READY_TIMEOUT_MS,
    );
    timer.unref();
    lines.on('line', (line) => {
      // Later output is drained so the worker never blocks on its pipe.
      // 以降の出力も読み捨てる。そうしないとパイプが詰まりワーカーが書き込みでブロックするため。
      if (settled) return;
      try {
        finish(undefined, JSON.parse(line) as ManagedRuntimeWorkerReady);
      } catch {
        finish(new Error('The Managed Runtime worker is not ready.'));
      }
    });
    void tracked.exited.then(() =>
      finish(
        new Error('The Managed Runtime worker exited before it was ready.'),
      ),
    );
  });
}

function toRuntimeError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

// 【補足】応答本体が { state: 'settled', result } 形式なら result を、そうでなければ undefined を返す。
function settledResult(body: unknown): ManagedToolResultPayload | undefined {
  const view = body as
    | { state?: unknown; result?: ManagedToolResultPayload }
    | undefined;
  return view?.state === 'settled' && view.result ? view.result : undefined;
}

function refusalMessage(body: unknown): string {
  const error = (body as { error?: unknown } | undefined)?.error;
  return typeof error === 'string'
    ? error
    : 'The Runtime worker refused the tool call.';
}

/** The tool result the host reports for a worker's settled payload. （ワーカーの確定ペイロードからホストが報告するツール結果） */
// 【補足】ワーカー形式（ManagedToolResultPayload）を core の ToolResult（llmContent=モデルに返す内容、
// returnDisplay=画面表示）へ変換する。成功以外は error を付ける。
export function toToolResult(payload: ManagedToolResultPayload): ToolResult {
  const parts = managedToolResponseParts(payload.responseParts);
  const text = parts
    .map((part) => (part as { text?: unknown }).text)
    .filter((value): value is string => typeof value === 'string')
    .join('\n');
  if (payload.executionStatus === 'success') {
    return { llmContent: parts, returnDisplay: text };
  }
  // A call that never ran says so: it is no tool failure, and nothing it
  // would have done took effect.
  // 実行されなかった呼び出しはそう伝える。それはツールの失敗ではなく、行うはずだった処理は何も反映されていない。
  const message = managedToolFailureMessage(payload);
  return {
    llmContent: parts.length > 0 ? parts : message,
    returnDisplay: text || message,
    error: {
      message,
      // The worker's tools report the same error types, such as a timeout.
      // ワーカーのツールも同じエラー種別（タイムアウトなど）を報告するので、そのまま引き継ぐ。
      ...(payload.error?.type
        ? { type: payload.error.type as ToolErrorType }
        : {}),
    },
  };
}

/** The ledgers every worker of this process was ever launched with. （このプロセスのワーカーがこれまでに起動時に渡された全台帳） */
// 【補足】モジュールレベルの状態（プロセス内の全セッションで共有）。古い台帳の掃除で「自分のもの」を除外するのに使う。
const launchedLedgerPaths = new Set<string>();

/** Ledger dirs whose failed startup sweep already has a reaper armed. （起動時掃除が失敗し、すでに reaper が起動済みの台帳ディレクトリ） */
const armedStaleSweeps = new Set<string>();

/**
 * Ledger dirs whose installation-time sweep is already running, so two
 * environments created in the same window share its pass instead of paying
 * a second full directory sweep on the child's single thread.
 *
 * 日本語
 * 実行環境作成時のディレクトリ掃除が実行中の台帳ディレクトリ。同じ時間帯に作られた 2 つの環境が
 * その 1 回の掃除を共有し、子プロセスの単一スレッドで全体掃除を 2 回行わずに済むようにする。
 */
const dirSweepsInFlight = new Map<string, Promise<LedgerSweepVerdict | void>>();

/**
 * The startup-side sweep of a project's ledger directory, run at every
 * environment creation: it judges only ledgers this process never launched
 * (the skip set is live by reference, grown before every spawn), so a
 * sibling child's crash-debris finds one of these sweeps however long this
 * child has been up. Its own workers' ledgers have their own sweeps,
 * however they end. A failure quarantines the engine, and one reaper per
 * directory keeps retrying while its remainders stay unproven.
 *
 * 日本語
 * プロジェクトの台帳ディレクトリに対する起動側の掃除で、実行環境を作るたびに走る。対象はこのプロセスが
 * 起動したことの無い台帳だけ（スキップ集合は参照で共有され、spawn のたびに先に追加される）なので、
 * 兄弟の子プロセスがクラッシュして残した残骸は、この子プロセスがどれだけ長く動いていても、いずれかの掃除で
 * 見つかる。自分のワーカーの台帳は、終わり方に関わらずそれぞれ専用の掃除がある。失敗するとエンジンを隔離し、
 * 未証明の残りがある間はディレクトリごとに 1 つの reaper が再試行を続ける。
 * 【補足】呼び出し元は createManagedRuntimeEnvironment()。戻り値を待たない（バックグラウンド実行）。
 */
function sweepStaleRuntimeLedgers(
  ledgerDir: string,
  quarantine: ManagedEngineQuarantineSink,
): void {
  if (dirSweepsInFlight.has(ledgerDir)) return;
  const options = { skip: launchedLedgerPaths };
  const sweeping = sweepStaleLedgers(ledgerDir, options).catch(
    (error: unknown) => {
      if (armedStaleSweeps.has(ledgerDir)) return;
      armedStaleSweeps.add(ledgerDir);
      const reason = toRuntimeError(error);
      quarantine.report(reason);
      // The lift is pinned to what armed the quarantine. The files the
      // rejection named must each be judged clean by a sweep themselves — a
      // directory-level 'proven' an unrelated ledger earned lifts nothing,
      // and a file gone without a judgement proves nothing either: the groups
      // the failures named answer by liveness instead. A retired ledger can
      // never be proven, so a retirement the rejection carries makes the end
      // terminal — but only after everything else the directory held has been
      // proven, since a provable group keeps its retries. A file any sweep
      // ever judged keeps its proof and never re-enters the liveness ladder
      // (its ids may now answer for another job).
      // The lift is pinned per file: the groups a rejection still names as
      // unproven are attributed to the ledger that named them, because one
      // ledger's later proof is no evidence about another ledger's stop.
      //
      // 日本語
      // 解除は隔離を起動した原因に紐付ける。reject が挙げた各ファイルは、それぞれ自身が掃除によって
      // クリーンと判定されなければならない。無関係な台帳が得たディレクトリ単位の 'proven' では何も解除されず、
      // 判定されないまま消えたファイルも何も証明しない（失敗が挙げたグループは生存確認で答える）。
      // 退避（retired）された台帳は決して証明できないため、reject に退避が含まれていれば終わりは 'terminal'
      // になる。ただしディレクトリ内の他のすべてが証明された後に限る（証明可能なグループは再試行を続ける）。
      // 一度でも掃除で判定されたファイルはその証明を保持し、生存確認の段階には戻らない
      // （そのプロセス ID は今や別のジョブのものかもしれないため）。
      // 解除はファイルごとに紐付ける: reject が未証明として挙げたグループは、それを挙げた台帳に帰属させる。
      // ある台帳の後の証明は、別の台帳の停止についての証拠にならないから。
      let sawRetired = sweepRetiredLedger(error);
      const armedFiles = new Set(workFilesOf(error));
      const namedByFile = new Map<string, Set<number>>();
      const recordNames = (failure: unknown): void => {
        const failures =
          failure instanceof AggregateError ? failure.errors : [failure];
        for (const each of failures) {
          if (
            each instanceof LedgerSweepUnprovenError &&
            each.remaining.length > 0
          ) {
            const named = namedByFile.get(each.workFile) ?? new Set<number>();
            for (const pgid of each.remaining) named.add(pgid);
            namedByFile.set(each.workFile, named);
          }
        }
      };
      recordNames(error);
      const provenFiles = new Set<string>();
      startLedgerReaper(
        async (): Promise<LedgerReaperVerdict> => {
          // The files this pass itself judged clean.
          // この回の掃除自身がクリーンと判定したファイル。
          const judged = new Set<string>();
          try {
            await sweepStaleLedgers(ledgerDir, options, (workFile) => {
              judged.add(workFile);
              provenFiles.add(workFile);
            });
          } catch (retryError) {
            sawRetired = sawRetired || sweepRetiredLedger(retryError);
            // Accumulate, never replace: a failure that names fewer groups —
            // or none, a ledger nobody could read — must not forget the ones
            // earlier failures left outstanding.
            // 置き換えず蓄積する: 挙げるグループが少ない（誰も読めない台帳なら 0 件の）失敗でも、
            // 以前の失敗で未解決のまま残ったグループを忘れてはならない。
            recordNames(retryError);
            for (const workFile of workFilesOf(retryError)) {
              armedFiles.add(workFile);
            }
            throw retryError;
          }
          const vanished: string[] = [];
          for (const workFile of armedFiles) {
            if (provenFiles.has(workFile) || judged.has(workFile)) continue;
            if (!existsSync(workFile)) {
              vanished.push(workFile);
              continue;
            }
            // Present but unjudged on a resolving pass — it landed between
            // the readdir and the judgement; the next tick judges it.
            // 解決しかけた回で、存在するのに未判定のファイル: readdir と判定の間に現れたもの。次の回で判定される。
            return 'unproven';
          }
          // A retirement never reaches this line: the retired ledger was
          // renamed away, so its armed path always fails existsSync above
          // and the end answers through the liveness check below.
          // 退避がこの行に到達することはない: 退避された台帳は別名に変えられているので、起動時に記録した
          // パスは上の existsSync で必ず失敗し、結論は下の生存確認で出る。
          if (vanished.length === 0) return 'proven';
          // A file vanishing without ever being judged proves nothing by
          // itself, so it answers only from the groups its own failures
          // ever named: a sibling ledger's dead groups are no evidence
          // about this one's stop. A file that named nothing — unreadable
          // at every read and deleted from outside the sweep — has no
          // provable stop behind it at all: the fact stays terminal, as
          // the single-ledger reaper holds it.
          // 一度も判定されずに消えたファイルはそれだけでは何も証明しないので、そのファイル自身の失敗が
          // 挙げたグループだけで答える（兄弟台帳のグループが死んでいても、この台帳の停止の証拠にはならない）。
          // 何も挙げなかったファイル（毎回読めず、掃除の外から削除された）には証明可能な停止がそもそも無いので、
          // 単一台帳の reaper と同じく 'terminal' のままとする。
          let namedAlive = 0;
          let unevidenced = false;
          for (const workFile of vanished) {
            const named = namedByFile.get(workFile);
            if (named === undefined) {
              unevidenced = true;
              continue;
            }
            const alive = [...named].filter(
              (pgid) => processGroupLiveness(pgid) !== 'gone',
            );
            namedByFile.set(workFile, new Set(alive));
            namedAlive += alive.length;
          }
          if (namedAlive > 0) return 'unproven';
          return unevidenced || sawRetired ? 'terminal' : 'proven';
        },
        () => {
          armedStaleSweeps.delete(ledgerDir);
          quarantine.lift(reason);
        },
      );
    },
  );
  dirSweepsInFlight.set(ledgerDir, sweeping);
  void sweeping.finally(() => {
    if (dirSweepsInFlight.get(ledgerDir) === sweeping) {
      dirSweepsInFlight.delete(ledgerDir);
    }
  });
}

/** The ledger files a sweep rejection names. （掃除の reject が挙げる台帳ファイル） */
// 【補足】AggregateError（複数エラーの束）なら中身を展開してから調べる。下の 2 関数も同じ形。
function workFilesOf(error: unknown): string[] {
  const failures = error instanceof AggregateError ? error.errors : [error];
  return failures.flatMap((failure) =>
    failure instanceof LedgerSweepUnprovenError ||
    failure instanceof LedgerSweepRetiredError
      ? [failure.workFile]
      : [],
  );
}

/** The group ids a sweep rejection still names as unproven. （掃除の reject が未証明として挙げるプロセスグループ ID） */
function unprovenGroupsOf(error: unknown): number[] {
  const failures = error instanceof AggregateError ? error.errors : [error];
  return [
    ...new Set(
      failures.flatMap((failure) =>
        failure instanceof LedgerSweepUnprovenError
          ? [...failure.remaining]
          : [],
      ),
    ),
  ];
}

/** Whether a sweep rejection set a ledger aside unprovable. （掃除の reject が、台帳を証明不能として退避したか） */
function sweepRetiredLedger(error: unknown): boolean {
  const failures = error instanceof AggregateError ? error.errors : [error];
  return failures.some((failure) => failure instanceof LedgerSweepRetiredError);
}

/**
 * The environment of a Managed session's tools: each call is prepared and
 * permission-checked in this process with the real tool, then runs with its
 * final parameters in the session's Runtime worker. An unknown outcome
 * blocks the session.
 *
 * 日本語
 * Managed セッションのツール実行環境。各呼び出しはこのプロセスで本物のツールを使って準備・権限確認され、
 * 最終パラメータでセッションの Runtime ワーカー上で実行される。結果不明はセッションをブロックする。
 * 【補足】LocalExecutionEnvironment（ローカル実行環境）の `run` フックを差し替えて、実行だけをワーカーに
 * 委譲する「デコレーター」構造。prepare/permission/confirm 等はローカルに委譲し、prepare では Shell の
 * バックグラウンド実行とセッション外ディレクトリを事前に拒否する。
 * 呼び出し元: packages/cli/src/llm.tsx。
 */
export function createManagedRuntimeEnvironment(
  config: Config,
  launch?: () => ManagedRuntimeWorkerLaunch,
): ExecutionEnvironment {
  // The worker is bound to this directory for its lifetime, so the host
  // judges a Shell `directory` against the same one.
  // ワーカーは生存中ずっとこのディレクトリに束縛されるので、ホストも Shell の `directory` を同じものに照らして判定する。
  const sessionDirectory = config.getTargetDir();
  const ledgerDir = path.join(
    config.storage.getProjectTempDir(),
    'managed-runtime',
  );
  const quarantine: ManagedEngineQuarantineSink = {
    report: (reason) => config.reportManagedEngineQuarantine(reason),
    lift: (reason) => config.clearManagedEngineQuarantine(reason),
  };
  // The stale ledgers an earlier child left behind are swept in the
  // background at every environment creation. One sweep cannot gate the
  // admission it runs with: a stop it cannot prove quarantines the engine
  // for every admission AFTER the report — a session just admitted has its
  // own ledger and its own close-time sweep, so it is never untracked work.
  // The sweep is the read side of the directory and runs before any launch,
  // so the owner-only heal runs here too: a session whose admissions are
  // refused never reaches the launch-path heal at all. Only the heal, though:
  // a directory that cannot be created fails the first Runtime call at its
  // launch, never the creation of every Managed session.
  //
  // 日本語
  // 以前の子プロセスが残した古い台帳は、実行環境を作るたびにバックグラウンドで掃除される。1 回の掃除は、
  // 同時に行われる受け入れ（admission）を止められない。証明できない停止はエンジンを隔離するが、それが効くのは
  // 報告「後」の受け入れすべてに対してである。直前に受け入れられたセッションは自前の台帳と close 時の掃除を
  // 持つので、追跡されない作業にはならない。
  // 掃除はディレクトリの読み取り側で、どの起動よりも先に走るので、所有者限定権限の修復（heal）もここで行う。
  // 受け入れを拒否されたセッションは起動経路の修復に到達しないからである。ただし行うのは修復だけ:
  // ディレクトリを作れない場合に失敗するのは最初の Runtime 呼び出しの起動時であり、
  // Managed セッションの作成そのものを毎回失敗させはしない。
  try {
    ensureLedgerDirectory(ledgerDir);
  } catch {
    // The launch path's own ensureLedgerDirectory reports it, per call.
    // 起動経路自身の ensureLedgerDirectory が、呼び出しごとに報告する。
  }
  sweepStaleRuntimeLedgers(ledgerDir, quarantine);
  const worker = new ManagedSessionRuntimeWorker(
    config.getSessionId(),
    sessionDirectory,
    launch,
    CANCEL_SETTLE_TIMEOUT_MS,
    { ledgerDir, quarantine },
  );
  const prepared = new LocalExecutionEnvironment(config, {
    toolNames: MANAGED_RUNTIME_TOOL_NAMES,
    run: async (call, signal) => {
      // The durable outcome writer exists for every recorded Managed
      // session; without one there is nothing to dispatch against.
      // 耐久的な結果記録器（outcome writer）は記録対象の Managed セッションすべてに存在する。
      // 無ければディスパッチの拠り所が無いのでエラーにする。
      const outcomes = config.getManagedRuntimeOutcomes();
      if (!outcomes) {
        throw new Error('This Managed session records no log.');
      }
      const started = await worker.ensureStarted(signal);
      // A call cancelled while the worker started is not sent and commits
      // nothing, including its admission.
      // ワーカー起動中にキャンセルされた呼び出しは送らず、受理（admission）も含め何もコミットしない。
      if (!started) {
        return toToolResult({
          executionStatus: 'cancelled',
          responseParts: [],
        });
      }
      // The parameters as the wire carries them, once, so the intent, the
      // binding and the worker all name the same payload.
      // 通信路で運ばれる形のパラメータを 1 回だけ作り、意図（intent）・束縛・ワーカーがすべて同じペイロードを指すようにする。
      const params = JSON.parse(JSON.stringify(call.params)) as Record<
        string,
        unknown
      >;
      const promptId = promptIdContext.getStore() ?? 'unknown';
      // The durable log keys the call by the scheduler's function-call id —
      // the id the recorded history names — so a restored tool_result can be
      // matched to the model call it answers. The invocation's own id only
      // ever named the preparation inside this environment.
      // 耐久ログは呼び出しをスケジューラーの function-call ID（記録された履歴が使う ID）で識別する。
      // これにより、復元された tool_result を、それが答えるモデルの呼び出しと突き合わせられる。
      // invocation 自身の ID は、この環境内部での準備を指していたにすぎない。
      const callId = call.callId ?? call.id;
      // Admitted before dispatch; an admission that fails never sends.
      // ディスパッチ前に受理（admit）を記録する。受理に失敗したら送信しない。
      // 【補足】workerIncarnation を記録することで、どのワーカー世代に送ったかを後から突き合わせられる。
      await outcomes.admit({
        functionCallId: callId,
        toolName: call.toolName,
        promptId,
        params,
        toolDefinition: prepared.toolDefinition(call.toolName),
        workerIncarnation: started.boot.runtimeIncarnation,
      });
      // Every outcome this call reaches settles through the one guarded
      // path. A settle that failed after its receipt committed left the
      // durable proof the call took effect: what proves a call may never
      // block, and the restore repair settles the checkpoint item from it on
      // the next open. Only a settle whose receipt never landed is an unknown
      // outcome, which blocks. The conversion covers the settle alone: a
      // failure after the commit landed — shaping the result for the model —
      // is an ordinary error, never this block.
      //
      // 日本語
      // この呼び出しが到達するあらゆる結果は、ガード付きの唯一の経路で確定（settle）される。受領記録（receipt）が
      // コミットされた後に失敗した settle は、呼び出しが反映された耐久的な証拠を残している。呼び出しを証明するものは
      // ブロックしてはならず、次回オープン時の復元修復がそこからチェックポイント項目を確定させる。
      // 受領記録が書けなかった settle だけが結果不明であり、ブロックする。この変換は settle だけを対象にする:
      // コミット後の失敗（モデル向けに結果を整形する処理など）は通常のエラーであり、このブロックにはならない。
      const settleCall = async (
        outcome: ManagedToolResultPayload,
      ): Promise<void> => {
        try {
          // Settled before the model continues, then forgotten by the worker.
          // モデルが続行する前に確定し、その後ワーカーに忘れさせる（acknowledge）。
          await outcomes.settle({
            functionCallId: callId,
            executionStatus: outcome.executionStatus,
            payload: outcome,
          });
        } catch (error) {
          if (outcomes.hasCommittedReceipt(callId)) return;
          const blocked = new ManagedRuntimeOutcomeUnknownError(
            'The durable settlement of a Runtime tool call failed.',
            { cause: error },
          );
          config.blockManagedSession(blocked);
          await worker.close().catch(() => undefined);
          throw blocked;
        }
      };
      // Cancelled between the admission and the dispatch: the worker never
      // hears the call, so its outcome is known — cancelled — and settles
      // the same way, without contacting the worker. The payload carries the
      // cancellation so the durable outcome keeps the evidence the live
      // result reports.
      // 受理とディスパッチの間にキャンセルされた場合: ワーカーは呼び出しを知らないので結果は既知（cancelled）であり、
      // ワーカーに接触せず同じ経路で確定させる。ペイロードにキャンセル情報を含め、耐久的な結果にも
      // ライブ結果が報告するのと同じ証拠を残す。
      if (signal.aborted) {
        const payload: ManagedToolResultPayload = {
          executionStatus: 'cancelled',
          responseParts: [],
          error: {
            message: managedToolFailureMessage({
              executionStatus: 'cancelled',
            }),
          },
        };
        await settleCall(payload);
        return toToolResult(payload);
      }
      const reference = worker.referenceFor(callId, params);
      let payload: ManagedToolResultPayload;
      try {
        payload = await worker.executeIn(
          started,
          call.toolName,
          params,
          signal,
          reference,
        );
      } catch (error) {
        if (error instanceof ManagedRuntimeOutcomeUnknownError) {
          // The checkpoint item stays in progress: that is the durable form
          // of the block, which every later open of the log re-applies.
          // チェックポイント項目は進行中のまま残る。それがブロックの耐久的な形であり、
          // 以後ログを開くたびに再適用される。
          config.blockManagedSession(error);
          await worker.close().catch(() => undefined);
        }
        throw error;
      }
      await settleCall(payload);
      // Fire-and-forget: the outcome is committed, and nothing in the turn
      // may wait on the worker hearing the receipt — a wedged boot or
      // worker must never hold a settled result back.
      // 投げっぱなし（fire-and-forget）: 結果はコミット済みで、ターン内の何も、ワーカーが受領を聞くことを
      // 待ってはならない。固まった起動やワーカーが確定済みの結果を引き留めてはならない。
      // 【補足】`void` は Promise を意図的に await しないことを示す（lint の floating promise 警告対策）。
      void worker.acknowledge(reference);
      const result = toToolResult(payload);
      // As Legacy, a read shows no copy of the file it returns.
      // Legacy 実装と同様、ファイル読み取りは返したファイル内容の写しを画面表示しない。
      return call.toolName === ToolNames.READ_FILE && !result.error
        ? { ...result, returnDisplay: '' }
        : result;
    },
  });
  return {
    toolNames: prepared.toolNames,
    prepare: async (request, signal) => {
      const preparation = await prepared.prepare(request, signal);
      // The worker runs foreground Shell only, in the session's directory:
      // refuse before asking what it would refuse. The prepared parameters
      // are the validated ones.
      // ワーカーはフォアグラウンドの Shell だけを、セッションのディレクトリ内でのみ実行する。
      // ワーカーが拒否するものは、問い合わせる前にここで拒否する。準備済みパラメータは検証済みのもの。
      // 【補足】拒否時は prepared.release() で準備を解放してから例外を投げる（リソースリーク防止）。
      if (request.toolName === ToolNames.SHELL) {
        const directory = preparation.params['directory'];
        const refusal =
          preparation.params['is_background'] === true
            ? 'A Managed session runs shell commands in the foreground only.'
            : typeof directory === 'string' &&
                directory !== '' &&
                !isWithin(sessionDirectory, directory)
              ? `A Managed session runs shell commands only in ${sessionDirectory}.`
              : undefined;
        if (refusal) {
          await prepared.release(request.id, signal);
          throw new Error(refusal);
        }
      }
      return preparation;
    },
    permission: (id, signal) => prepared.permission(id, signal),
    confirmation: (id, signal) => prepared.confirmation(id, signal),
    confirm: (id, outcome, payload, signal) =>
      prepared.confirm(id, outcome, payload, signal),
    execute: (id, signal, updateOutput) =>
      prepared.execute(id, signal, updateOutput),
    modificationContent: (toolName, params, signal) =>
      prepared.modificationContent(toolName, params, signal),
    release: (id, signal) => prepared.release(id, signal),
    invalidateReadCache: () => Promise.resolve(),
    // 【補足】破棄時はローカル環境を片付けた後、成否に関わらず（finally）ワーカーを close する。
    dispose: async () => {
      try {
        await prepared.dispose();
      } finally {
        await worker.close();
      }
    },
  };
}
