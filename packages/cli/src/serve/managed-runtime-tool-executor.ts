/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Runtime Worker（ホストされた Session 用のツール実行プロセス）で、
// モデルのツール呼び出し（read_file / write_file / edit / glob / run_shell_command / todo_write /
// web_fetch / 自動化ゲート / MCP）を実際に実行する ManagedToolExecutor を定義する。
// - 呼び出しは callId ごとのジャーナル（メモリ内）で冪等に管理され、HTTP ルート
//   （managed-runtime-tool-routes.ts=v2、managed-runtime-tool-v3-routes.ts=v3、
//   managed-runtime-tool-v4-routes.ts=計測付き v4）から execute/status/cancel/acknowledge される。
// - ファイル系ツールと glob はパスを realpath で解決し、Session ディレクトリ外・兄弟 Session の領域への
//   アクセスを拒否する（承認なし＝YOLO で動くため、境界はここで強制する）。
// - v3 ではシェル出力を永続キャプチャとして公開し、バックグラウンド Shell / Monitor 監視を cgroup
//   ユニットで監督されたプロセスとして起動する。
// - 退役（retirement）時は sealAdmission() で新規受付を封印し、getDrainObservation() で排出状況を報告する。
// 生成元: managed-context-worker.ts、managed-csi-file-worker.ts、managed-runtime-attestation-worker.ts。

import { ManagedExtensionExecutionUnknownError } from './managed-extension-error.js';
import path from 'node:path';
import type { RetainedFileHistoryStorage } from '@qwen-code/qwen-code-core/services/fileHistoryService.js';
import { promises as fs } from 'node:fs';
import type { ShellRawCaptureSink } from '@qwen-code/qwen-code-core/services/shellExecutionService.js';
import { lstat, readlink, realpath } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import {
  checkHostedGlobPattern,
  HOSTED_GLOB_TOO_COMPLEX,
} from './hosted-glob-pattern.js';
import { ManagedRuntimeFileHistory } from './managed-runtime-file-history.js';
import type { RawFileHistoryOperation } from './hosted-file-history-protocol.js';
import {
  MANAGED_WORKSPACE_CONTEXT_FILES,
  MANAGED_WORKSPACE_CONTEXT_FILE_CHARS,
  type ManagedWorkspaceContextFile,
} from './managed-runtime-provider-protocol.js';
import { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { ReadFileTool } from '@qwen-code/qwen-code-core/tools/read-file.js';
import { WriteFileTool } from '@qwen-code/qwen-code-core/tools/write-file.js';
import { EditTool } from '@qwen-code/qwen-code-core/tools/edit.js';
import { GlobTool } from '@qwen-code/qwen-code-core/tools/glob.js';
import { WebFetchTool } from '@qwen-code/qwen-code-core/tools/web-fetch.js';
import { ShellTool } from '@qwen-code/qwen-code-core/tools/shell.js';
import { TodoWriteTool } from '@qwen-code/qwen-code-core/tools/todoWrite.js';
import {
  ManagedAutomationGateTool,
  type ManagedAutomationGateExecution,
} from './managed-automation-gate-tool.js';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import type { ShellToolInvocation } from '@qwen-code/qwen-code-core/tools/shell.js';
import type { ToolResultEnvelope } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import type {
  ManagedToolMeasurements,
  ManagedFileMeasurement,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-measurements.js';
import { getDiffStat } from '@qwen-code/qwen-code-core/tools/diffOptions.js';
import type { LocalShellCaptureRequest } from '@qwen-code/qwen-code-core/managed-runtime/managed-shell-result-session.js';
import type { LocalShellResultCapture } from '@qwen-code/qwen-code-core/managed-runtime/local-shell-result-capture.js';
import type { ToolResultExpectedIdentity } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result-store.js';
import { MANAGED_TOOL_RESULT_PROTOCOL } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  registerSessionProjectDir,
  sessionIdContext,
} from '@qwen-code/qwen-code-core/utils/sessionIdContext.js';
import {
  CLOSE_SWEEP_TIMEOUT_MS,
  GROUP_EXIT_EVIDENCE_TIMEOUT_MS,
  type ManagedRuntimeLedger,
  type ProcessLiveness,
  signalProcessGroup,
} from './managed-runtime-ledger.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { getShellConfiguration } from '@qwen-code/qwen-code-core/utils/shell-utils.js';
import { isShellResultDisplay } from '@qwen-code/qwen-code-core/utils/shell-result.js';
import { getShellContextEnvVars } from '@qwen-code/qwen-code-core/services/shellContextEnv.js';
import type {
  AnyDeclarativeTool,
  AnyToolInvocation,
  ToolResult,
} from '@qwen-code/qwen-code-core/tools/tools.js';
import { MANAGED_RUNTIME_TOOL_RESULT_BODY_LIMIT_BYTES } from './managed-runtime-attestation-contract.js';
import type { ManagedHookRuntime } from './managed-hook-runtime.js';
import { MANAGED_MCP_TOOL } from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-protocol.js';
import type { ManagedMcpOperationView } from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-protocol.js';
import {
  type ManagedMcpRuntime,
  ManagedMcpError,
  parseManagedMcpControl,
} from './managed-mcp-runtime.js';
import {
  MANAGED_CSI_ACK_LIMIT_BYTES,
  ManagedCsiAckRequestError,
  parseManagedCsiAcknowledgement,
  parseManagedCsiAckRequest,
  parseManagedCsiAckResponse,
  parseManagedCsiCaptureIdentity,
  type ManagedCsiAckRequest,
  type ManagedCsiAckResponse,
  type ManagedCsiBoot,
  type ManagedCsiPodIdentity,
} from './managed-csi-envelope.js';
import {
  HookCommandIsolationUnavailableError,
  type HookCommandIsolationUnavailableReason,
  type ManagedChildRunProcess,
  type ManagedChildRunSupervisor,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-supervisor.js';
import { ManagedBackgroundShellRegistry } from './managed-background-shell-registry.js';
import { ManagedMonitorRegistry } from './managed-monitor-registry.js';
import { ManagedMonitorWatcher } from './managed-monitor-watcher.js';
import {
  WorkerBackgroundCaptureSink,
  WorkerMonitorPolicy,
} from './managed-background-delivery.js';

const debugLogger = createDebugLogger('MANAGED_TOOL_EXECUTOR');

export class ManagedMcpToolUnknownError extends Error {}

const ISOLATION_REFUSAL_CLAUSES: Record<
  HookCommandIsolationUnavailableReason,
  string
> = {
  platform: 'this Runtime does not run Linux with cgroup v2',
  root_missing: 'no delegated cgroup v2 root is configured on this Runtime',
  root_shape:
    'the delegated root on this Runtime is not a cgroup v2 domain directory',
  root_unreadable:
    'the delegated cgroup v2 root on this Runtime is missing or unreadable',
  unit_name_invalid: 'its cgroup unit name is not valid on this Runtime',
  unit_name_taken:
    'a cgroup unit with the same name already exists on this Runtime',
  unit_not_empty:
    'another unit still holds processes under that name on this Runtime',
  membership_unproven:
    'the process never proved its cgroup membership on this Runtime',
};

/** The recorded refusal carries the discriminator; the message names it. */
// 記録される拒否は判別子（type）を持ち、メッセージがその内容を説明する。
function isolationRefusal(
  tool: 'Background Shell' | 'Monitor watch',
  cause: HookCommandIsolationUnavailableError,
): { message: string; type?: string } {
  const { reason } = cause;
  if (reason === undefined)
    return {
      message: `${tool} requires a delegated Linux cgroup v2 directory on this Runtime.`,
    };
  return {
    message: `${tool} requires a delegated Linux cgroup v2 directory: ${ISOLATION_REFUSAL_CLAUSES[reason]}.`,
    type: `managed_isolation_${reason}`,
  };
}

/**
 * Byte budget for reading one project instruction file. The reply is capped in
 * characters, but `fs.readFile` materialises the whole file first: a sparse
 * 400 Mi `AGENTS.md` costs no disk and still allocates. Reading only the prefix
 * that can yield that many UTF-16 code units bounds the allocation too; four
 * bytes per unit keeps astral content at the full character cap.
 *
 * 日本語
 * プロジェクト指示ファイル 1 つを読み込むときのバイト予算。応答は文字数で上限が決まるが、
 * `fs.readFile` はまずファイル全体をメモリに展開する。スパースな 400 MiB の `AGENTS.md` はディスクを
 * 消費しなくてもメモリは確保されてしまう。その文字数（UTF-16 コード単位数）を満たし得る先頭部分だけを
 * 読めばメモリ確保量も抑えられる。1 単位あたり 4 バイトとすることで、アストラル文字（サロゲートペアで
 * 表される文字）を含む内容でも文字数上限いっぱいまで読める。
 */
const MANAGED_WORKSPACE_CONTEXT_FILE_BYTES =
  MANAGED_WORKSPACE_CONTEXT_FILE_CHARS * 4;

/** Reads at most {@link MANAGED_WORKSPACE_CONTEXT_FILE_BYTES} bytes of a file. */
// ファイルの先頭から最大 MANAGED_WORKSPACE_CONTEXT_FILE_BYTES バイトだけを読む。
async function readContextFilePrefix(file: string): Promise<string> {
  const handle = await fs.open(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(MANAGED_WORKSPACE_CONTEXT_FILE_BYTES);
    const { bytesRead } = await handle.read(
      buffer,
      0,
      MANAGED_WORKSPACE_CONTEXT_FILE_BYTES,
      0,
    );
    return buffer.toString('utf8', 0, bytesRead);
  } finally {
    await handle.close();
  }
}

// 【補足】ツール呼び出しを一意に識別する参照。callId がジャーナルのキーで、argsDigest は入力引数の
// SHA-256（v3 では入力から再計算して一致を検証する）。
export interface ManagedToolReference {
  readonly sessionId: string;
  readonly promptId: string;
  readonly callId: string;
  readonly argsDigest: string;
}

// 【補足】ジャーナルエントリの状態。文字列リテラルのユニオン型で、Java の enum 相当として使っている。
// 通常は prepared → executing → (cancel_requested) → settled → acknowledged と進み、
// 結果を証明できない場合は unknown になる。
export type ManagedToolExecutionState =
  | 'prepared'
  | 'executing'
  | 'cancel_requested'
  | 'settled'
  | 'acknowledged'
  | 'unknown';

export interface ManagedToolResultPayload {
  readonly executionStatus: 'not_started' | 'success' | 'error' | 'cancelled';
  readonly responseParts: unknown[];
  readonly error?: { readonly message: string; readonly type?: string };
}

export interface ManagedToolInvocationView {
  readonly state: ManagedToolExecutionState;
  readonly lastSequence: number;
  readonly result?: ManagedToolResultPayload;
}

/** The reference identifies a different call than the recorded invocation. */
// 参照（reference）が、記録済みの呼び出しとは別の呼び出しを指している（ID の衝突）。
// 【補足】code はルート側（managed-runtime-tool-routes.ts 等）で 409 応答のエラーコードとしてそのまま返される。
export class ManagedToolConflictError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'managed_runtime_identity_conflict'
      | 'managed_runtime_provider_operation_failed'
      | 'managed_runtime_owner_hold_pending'
      | 'managed_runtime_release_timeout'
      | 'managed_tool_result_conflict' = 'managed_runtime_identity_conflict',
  ) {
    super(message);
  }
}

export class ManagedToolInvalidError extends Error {}

/** The call's Session has no verified directory to run in. */
// 呼び出しの Session に、実行に使える検証済みディレクトリが無い。
export class ManagedToolUnavailableError extends Error {
  readonly code = 'managed_context_unavailable';
}

/** The admitted tools, keyed by name, over one configuration. */
// 受け入れ済み（admitted）のツール群。1 つの設定（Config）の上に名前をキーとして構築される。
// 【補足】createManagedToolSet() が生成し、ManagedToolSetResolver を通じて呼び出しごとに executor へ渡される。
export interface ManagedToolSet {
  readonly extensionAssets?: true;
  readonly runShell?: (
    input: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    capture?: ShellRawCaptureSink,
  ) => Promise<ToolResult>;
  readonly retainedFileHistory?: RetainedFileHistoryStorage;
  readonly fileHistory?: ManagedRuntimeFileHistory;
  /**
   * The session the tools run as. A shell they start sees it as
   * QWEN_CODE_SESSION_ID, with that session's project directory.
   *
   * 日本語
   * ツールが実行される Session。ツールが起動するシェルからは QWEN_CODE_SESSION_ID として見え、
   * その Session のプロジェクトディレクトリが対応付けられる。
   */
  readonly sessionId: string;
  readonly directory?: string;
  /**
   * The mount root the Workspace-wide reads are confined to (the Session
   * directory can be a subdirectory of it). Resolve its realpath before
   * comparing it with a resolved file path.
   *
   * 日本語
   * Workspace 全体を対象とする読み取りを閉じ込める範囲となるマウントルート（Session ディレクトリは
   * その下位ディレクトリであり得る）。解決済みのファイルパスと比較する前に、realpath を解決すること。
   */
  readonly workspaceRoot?: string;
  readonly tools: ReadonlyMap<string, AnyDeclarativeTool>;
  /**
   * Whether a shell `directory` lies inside the tools' workspace. Calls run
   * without approval, so the executor enforces this boundary itself.
   *
   * 日本語
   * シェルの `directory` 引数がツールのワークスペース内にあるかどうか。呼び出しは承認なしで実行される
   * ため、この境界は executor 自身が強制する。
   */
  readonly admitsDirectory: (directory: string) => boolean;
  readonly isActive?: () => boolean;
}

/**
 * The tools a new invocation runs with, or undefined when its Session has no
 * verified directory. It is asked once per invocation, before it is journaled.
 *
 * 日本語
 * 新しい呼び出しが使うツール群。Session に検証済みディレクトリが無ければ undefined。
 * 呼び出しごとに、ジャーナルに記録する前に 1 回だけ問い合わせる。
 * 【補足】実装は managed-context-worker.ts や managed-csi-file-worker.ts で ManagedToolExecutor の
 * コンストラクタ第 1 引数として渡される（Session のバインディングからマウント上のディレクトリを解決する）。
 */
export type ManagedToolSetResolver = (
  reference: ManagedToolReference,
  invocation?: {
    readonly toolName: string;
    readonly input: Readonly<Record<string, unknown>>;
  },
) => Promise<ManagedToolSet | undefined>;

const ADMITTED_TOOL_NAMES: ReadonlySet<string> = new Set([
  ReadFileTool.Name,
  WriteFileTool.Name,
  EditTool.Name,
  ShellTool.Name,
  GlobTool.Name,
  // `todo_write` is declared by `files/3` and `shell/1`. It writes no
  // Workspace file: the task list is the Worker's own bookkeeping.
  //
  // 日本語
  // `todo_write` は `files/3` と `shell/1` で宣言される。Workspace のファイルには何も書かない。
  // タスクリストは Worker 自身の管理情報である。
  TodoWriteTool.Name,
  WebFetchTool.Name,
  // The managed automation gate probe: the Harness's own execution, never
  // a model's (docs/design/2026-10-22-managed-automation-gate.md).
  //
  // 日本語
  // 管理された自動化ゲート（automation gate）のプローブ。モデルではなく Harness 自身が行う実行
  // （docs/design/2026-10-22-managed-automation-gate.md）。
  ManagedAutomationGateTool.Name,
]);

/** Live background Shells one Session may hold, by the H3 design contract. */
// H3 設計の契約による、1 つの Session が同時に保持できる生存中のバックグラウンド Shell の上限。
const MANAGED_BACKGROUND_MAX_SHELLS = 8;
/** Live Monitor watches one Session may hold, by the H3 design contract. */
// H3 設計の契約による、1 つの Session が同時に保持できる生存中の Monitor 監視の上限。
const MANAGED_MONITOR_MAX_WATCHES = 4;
// The bounded capture publishes asynchronously; the pipe feeding it must
// slow down instead of queueing unboundedly. Sixteen MiB covers a store
// writing several seconds slower than the process produces, and resume
// re-arms well before the drain fully empties so a steady producer never
// stalls against the floor.
//
// 日本語
// 上限付きのキャプチャは非同期に公開（publish）されるため、それに供給するパイプは無制限にキューを
// 溜めるのではなく速度を落とさなければならない。16 MiB あればストアの書き込みがプロセスの出力より
// 数秒遅れても吸収でき、また再開（resume）は排出が完全に空になるよりずっと前に再開されるため、
// 一定の速度で出力し続けるプロセスが下限に当たって止まることはない。
// 【補足】溜まったバイト数が PAUSE（16 MiB）以上で stdout/stderr を pause し、RESUME（4 MiB）以下に
// 下がったら resume する（ヒステリシス付きのバックプレッシャー制御）。
const MANAGED_BACKGROUND_OUTPUT_PAUSE_BYTES = 16 * 1024 * 1024;
const MANAGED_BACKGROUND_OUTPUT_RESUME_BYTES = 4 * 1024 * 1024;

// 【補足】1 回のツール呼び出しの記録。version は 2（汎用ツール）か 3（シェル結果キャプチャ）。
// controller（AbortController）は cancel() で abort され、実行中のツールに中断シグナルを伝える。
// promise は run() の完了を表し、同じ呼び出しの再送（join）や close() がこれを待つ。
interface JournalEntry {
  readonly version: 2 | 3;
  readonly reference: ManagedToolReference;
  readonly toolName: string;
  /**
   * Dropped with the result on acknowledgement: the caller that settled the
   * call durably owns the payload from then on, so the journal keeps only the
   * fact that proves a repeat is a repeat.
   *
   * 日本語
   * acknowledge（受領通知）時に結果と一緒に破棄される。呼び出しを確定させた呼び出し元が以降は
   * ペイロードを永続的に保持するため、ジャーナルは「再送が再送であること」を証明する情報だけを残す。
   */
  input?: Record<string, unknown>;
  inputJson?: string;
  state: ManagedToolExecutionState;
  lastSequence: number;
  result?: ManagedToolResultPayload;
  measurements?: ManagedToolMeasurements;
  readonly measure?: true;
  v3Result?: ToolResultEnvelope;
  readonly v3Capture?: LocalShellCaptureRequest['capture'];
  readonly captureSink?: ManagedShellCaptureSink;
  readonly capturePublisher?: ManagedShellCapturePublisher;
  acknowledgement?: ToolResultAcknowledgement;
  readonly controller: AbortController;
  promise?: Promise<void>;
}

export interface ToolResultAcknowledgement {
  readonly executionCallId: string;
  readonly manifest: ManagedSessionDurableRef | null;
  readonly deliveryStatus: 'committed' | 'blocked';
  readonly historyRevision: number | null;
}

export interface ManagedToolV3View {
  readonly state: ManagedToolExecutionState | 'unknown';
  readonly lastSequence?: number;
  readonly result?: ToolResultEnvelope;
}

export interface ManagedWorkerDrainObservation {
  readonly state: 'DRAINING';
  readonly workState: 'PENDING' | 'QUIESCENT' | 'BLOCKED';
  readonly pendingStarts: number;
  readonly pendingInvocations: number;
  readonly blockers: readonly string[];
}

export type ManagedShellCaptureSink = Pick<
  LocalShellResultCapture,
  keyof LocalShellResultCapture
> & {
  /**
   * Marks the capture's end as a platform-requested stop (#13856 A8): the
   * finalize then carries `stopRequested`, and the record projects
   * `cancelled`/`stop_requested` instead of a bare exit.
   *
   * 日本語
   * キャプチャの終了をプラットフォームが要求した停止として印を付ける（#13856 A8）。これにより
   * finalize は `stopRequested` を持ち、記録は単なる終了ではなく `cancelled`/`stop_requested` として
   * 表現される。
   */
  setStopRequested(): void;
};

export interface ManagedShellCapturePublisher {
  readonly hasInstalledPublication?: boolean;
  prepare(request: LocalShellCaptureRequest): Promise<{
    identity: ToolResultExpectedIdentity;
    sink: ManagedShellCaptureSink;
    publisher?: ManagedShellCapturePublisher;
  }>;
  accept?(
    identity: ToolResultExpectedIdentity,
    envelope: ToolResultEnvelope,
  ): Promise<ToolResultAcknowledgement>;
  finish?(
    identity: ToolResultExpectedIdentity,
    result: ToolResultEnvelope,
  ): Promise<void>;
  /** Releases a prepared run that never started, so no terminal will retire it. */
  // 開始されなかった準備済み（prepared）の実行を解放する。そうしないと、それを片付ける終端処理が来ない。
  discardWorkerRun?(executionCallId: string): void;
  /**
   * Whether this lane's retirement is proven by the publisher itself rather
   * than by an acknowledgement naming the worker's own manifest. The external
   * worker holds no control-plane credential: the Broker is its publication's
   * producer and acknowledges the worker's sequences out of band, so no ACK
   * ever arrives here and requiring one would refuse every close.
   *
   * 日本語
   * このレーンの退役（retirement）が、Worker 自身の manifest を名指しする acknowledge ではなく
   * パブリッシャー自身によって証明されるかどうか。外部 Worker はコントロールプレーンの資格情報を
   * 持たない。Broker がその公開の生産者（producer）であり、Worker のシーケンスを帯域外で受領するため、
   * ここに ACK が届くことはなく、ACK を必須にするとすべての close が拒否されてしまう。
   */
  readonly retiresOnDrainProof?: boolean;
}

/**
 * Executes the admitted ordinary tools for one Managed Runtime worker and
 * journals every invocation so `status` and `cancel` can answer by the
 * original reference. Each new invocation runs with the tools that the
 * resolver answers for it. The journal is in-memory by construction: the worker
 * process is the Runtime generation, so a restart is a new generation, never
 * a continuation of this state.
 *
 * 日本語
 * 1 つの Managed Runtime Worker のために、受け入れ済みの通常ツールを実行し、すべての呼び出しを
 * ジャーナル（journal）に記録する。これにより `status` と `cancel` が元の参照（reference）で応答できる。
 * 新しい呼び出しはそれぞれ、リゾルバー（resolver）がその呼び出し用に返したツール群で実行される。
 * ジャーナルは設計上メモリ内のみである。Worker プロセスが Runtime の世代（generation）そのもので
 * あるため、再起動は新しい世代であり、この状態の続きには決してならない。
 *
 * 【補足】主な責務と流れ:
 * 1. 受付（admission）: execute()/executeV3() は trackStart() で開始中の処理を追跡し、Session の状態
 *    （閉鎖済み・プロバイダー占有・履歴制御中など）や退役の封印（sealAdmission）を確認する。
 * 2. ジャーナル: callId をキーに JournalEntry を entries に登録し、prepared → executing →
 *    (cancel_requested) → settled → acknowledged と状態遷移させる。結果が不明なら 'unknown'。
 * 3. 実行: run() がファイル系ツールのパス閉じ込め（containment）検証、Shell のプロセスグループ記録
 *    （ledger）、計測（measurements）を行い、結果を ManagedToolResultPayload に変換する。
 * 4. v3: シェル結果を capturePublisher 経由で永続キャプチャとして公開し、受領証（receipt）で確定する。
 *    バックグラウンド Shell と Monitor は cgroup 単位で監督されるプロセスとして起動する。
 * 5. 終了: close()/retireSsh()/stopBackgroundSession() で実行中のプロセスを止め、停止を証明する。
 * 生成元: managed-context-worker.ts（v2 boot）、managed-csi-file-worker.ts、
 * managed-runtime-attestation-worker.ts（v1 boot、forWorkspace()）。HTTP ルートは
 * managed-runtime-tool-routes.ts（v2）、managed-runtime-tool-v3-routes.ts、managed-runtime-tool-v4-routes.ts。
 */
export class ManagedToolExecutor {
  private readonly entries = new Map<string, JournalEntry>();
  private readonly backgroundRegistry: ManagedBackgroundShellRegistry;
  private readonly monitorRegistry: ManagedMonitorRegistry;
  private readonly monitorWatcher: ManagedMonitorWatcher | undefined;
  private readonly mcpCalls = new Map<
    string,
    {
      reference: ManagedToolReference;
      input: Record<string, unknown>;
      inputJson: string;
      refusal?: ManagedToolResultPayload;
    }
  >();
  private readonly providerSessions = new Set<string>();
  private readonly closedSessions = new Set<string>();
  private provider?: {
    hasActiveSession(sessionId: string): boolean;
    getDrainInspection(): { pendingInvocations: number; hasActivity: boolean };
    close(): Promise<void>;
  };
  private closing = false;
  private csiClosing: Promise<void> | undefined;
  private retirementId?: string;
  private providerWasUsed = false;
  private extensionLifecycle?: {
    readonly mode: 'linux-cgroup' | 'developer-process-group';
    readonly drain: () => Promise<void>;
  };

  attachExtensionLifecycle(
    value: NonNullable<ManagedToolExecutor['extensionLifecycle']>,
  ): void {
    if (this.extensionLifecycle)
      throw new Error('Extension lifecycle is already attached.');
    this.extensionLifecycle = value;
  }
  private capturePreparationStarted = false;
  private historyControlOutcomeUnknown = false;
  private ledgerIntegrityFailed = false;
  private readonly pendingStarts = new Set<Promise<unknown>>();
  private startFailureObserved = false;
  private readonly fileHistories = new Map<string, ManagedRuntimeFileHistory>();
  private readonly historyControls = new Set<string>();

  get isAdmissionOpen(): boolean {
    return !this.closing && this.retirementId === undefined;
  }

  get isAdmissionSealed(): boolean {
    return this.retirementId !== undefined;
  }

  // 【補足】退役（retirement）のために新規受付を封印する。retirementId は UUID 形式でなければならず、
  // 既に別の ID で封印済みなら衝突エラー。MCP と Hook のランタイムにも封印を伝播する。
  sealAdmission(retirementId: string): void {
    if (
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(
        retirementId,
      )
    )
      throw new ManagedToolInvalidError('Retirement identity is invalid.');
    if (this.retirementId !== undefined && this.retirementId !== retirementId)
      throw new ManagedToolConflictError('Retirement identity conflicts.');
    this.retirementId = retirementId;
    this.mcp?.sealAdmission();
    this.hooks?.sealAdmission();
  }

  // 【補足】退役中の Worker の排出（drain）状況を報告する。保留中の開始処理・実行中の呼び出しの数と、
  // 退役を妨げる要因（blockers: 結果不明、キャプチャ未完了、Shell のライフサイクル未証明など）を集め、
  // workState を PENDING / QUIESCENT / BLOCKED のいずれかで返す。
  getDrainObservation(retirementId: string): ManagedWorkerDrainObservation {
    if (this.retirementId === undefined || this.retirementId !== retirementId)
      throw new ManagedToolConflictError('Retirement identity conflicts.');
    const blockers = new Set<string>();
    if (this.closing) blockers.add('shutdown_started');
    if (this.capturePreparationStarted)
      blockers.add('capture_preparation_unqualified');
    if (this.capturePublisher?.hasInstalledPublication)
      blockers.add('publication_lifecycle_unqualified');
    if (this.historyControlOutcomeUnknown)
      blockers.add('history_control_outcome_unknown');
    let pendingInvocations = 0;
    for (const entry of this.entries.values()) {
      if (entry.toolName === ShellTool.Name)
        blockers.add('shell_lifecycle_unqualified');
      if (entry.state === 'unknown') blockers.add('execution_outcome_unknown');
      // An acknowledged call is settled and its outcome durably committed by
      // the caller: it holds neither pending work nor a result to check.
      //
      // 日本語
      // acknowledge 済みの呼び出しは確定済みで、その結果は呼び出し元が永続的にコミットしている。
      // 保留中の作業も確認すべき結果も持たない。
      else if (entry.state === 'acknowledged') continue;
      else if (entry.state !== 'settled') pendingInvocations++;
      else if (entry.version === 2 && !entry.result)
        blockers.add('execution_result_missing');
      else if (entry.version === 3) {
        const result = entry.v3Result;
        if (!result) blockers.add('execution_result_missing');
        else if (result.executionStatus !== 'not_started') {
          if (result.capture?.captureStatus !== 'complete')
            blockers.add('capture_incomplete');
          if (
            !entry.capturePublisher?.retiresOnDrainProof &&
            (result.capture?.deliveryStatus !== 'committed' ||
              entry.acknowledgement?.deliveryStatus !== 'committed')
          )
            blockers.add('capture_uncommitted');
        }
      }
    }
    const provider = this.provider?.getDrainInspection();
    if (this.providerWasUsed || provider?.hasActivity)
      blockers.add('provider_lifecycle_unqualified');
    pendingInvocations += provider?.pendingInvocations ?? 0;
    const mcp = this.mcp?.getDrainInspection();
    if (this.mcpCalls.size > 0 || mcp?.hasActivity)
      blockers.add('mcp_lifecycle_unqualified');
    pendingInvocations += mcp?.pendingInvocations ?? 0;
    const hooks = this.hooks?.getDrainInspection();
    if (hooks?.hasActivity) blockers.add('hook_lifecycle_unqualified');
    pendingInvocations += hooks?.pendingInvocations ?? 0;
    const pendingStarts =
      this.pendingStarts.size +
      (mcp?.pendingStarts ?? 0) +
      (hooks?.pendingStarts ?? 0);
    return {
      state: 'DRAINING',
      workState:
        blockers.size > 0
          ? 'BLOCKED'
          : pendingStarts > 0 || pendingInvocations > 0
            ? 'PENDING'
            : 'QUIESCENT',
      pendingStarts,
      pendingInvocations,
      blockers: [...blockers].sort(),
    };
  }

  async csiRetirementInventory(retirementId: string, sessionId: string) {
    this.sealAdmission(retirementId);
    const joined = await Promise.allSettled([
      ...this.pendingStarts,
      ...[...this.entries.values()].flatMap((entry) =>
        entry.promise ? [entry.promise] : [],
      ),
      ...[...this.fileHistories.values()].map((history) =>
        history.history.drain(),
      ),
    ]);
    const drain = this.getDrainObservation(retirementId);
    const blockers = new Set(drain.blockers);
    if (
      this.startFailureObserved ||
      joined.some((result) => result.status === 'rejected')
    )
      blockers.add('executor_join_failed');
    if (
      this.capturePublisher ||
      this.mcp ||
      this.hooks ||
      this.backgroundSupervisor ||
      this.options.ledger
    )
      blockers.add('configured_secondary_activity');
    if (
      this.backgroundRegistry.hasActivity ||
      this.monitorRegistry.hasActivity ||
      this.mcpCalls.size ||
      this.providerSessions.size ||
      this.closedSessions.size
    )
      blockers.add('secondary_activity_present');
    if (this.historyControls.size) blockers.add('history_control_pending');
    const entries = [...this.entries.values()]
      .sort((a, b) => a.reference.callId.localeCompare(b.reference.callId))
      .map((entry) => {
        if (
          entry.reference.sessionId !== sessionId ||
          entry.version !== 2 ||
          !['read_file', 'write_file', 'edit'].includes(entry.toolName) ||
          entry.state !== 'settled' ||
          !entry.result ||
          entry.input === undefined ||
          entry.inputJson === undefined
        )
          blockers.add('unsupported_file_entry');
        return {
          version: entry.version,
          reference: structuredClone(entry.reference),
          toolName: entry.toolName,
          input: structuredClone(entry.input ?? null),
          inputJson: entry.inputJson ?? null,
          state: entry.state,
          lastSequence: entry.lastSequence,
          result: structuredClone(entry.result ?? null),
          v3Result: structuredClone(entry.v3Result ?? null),
          v3Capture: structuredClone(entry.v3Capture ?? null),
          acknowledgement: structuredClone(entry.acknowledgement ?? null),
          aborted: entry.controller.signal.aborted,
        };
      });
    const histories = [...this.fileHistories.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, history]) => ({
        sessionId: id,
        directory: history.directory,
        state: history.state(),
      }));
    if (histories.some((history) => history.sessionId !== sessionId))
      blockers.add('unrelated_file_history');
    const result = {
      ...drain,
      workState: blockers.size ? ('BLOCKED' as const) : drain.workState,
      blockers: [...blockers].sort(),
      entries,
      histories,
      historyControls: [...this.historyControls].sort(),
      secondary: {
        captureConfigured: this.capturePublisher !== undefined,
        mcpConfigured: this.mcp !== undefined,
        hooksConfigured: this.hooks !== undefined,
        supervisorConfigured: this.backgroundSupervisor !== undefined,
        ledgerConfigured: this.options.ledger !== undefined,
        providerUsed: this.providerWasUsed,
        providerSessions: [...this.providerSessions].sort(),
        closedSessions: [...this.closedSessions].sort(),
        mcpCalls: this.mcpCalls.size,
        backgroundActivity: this.backgroundRegistry.hasActivity,
        monitorActivity: this.monitorRegistry.hasActivity,
      },
    };
    if (
      entries.length > 4096 ||
      Buffer.byteLength(JSON.stringify(result)) > 32 * 1024 * 1024
    )
      throw new ManagedToolUnavailableError(
        'CSI executor inventory exceeds its bound.',
      );
    return result;
  }

  closeCsiFiles(retirementId: string, sessionId: string): Promise<void> {
    this.sealAdmission(retirementId);
    this.csiClosing ??= (async () => {
      const inventory = await this.csiRetirementInventory(
        retirementId,
        sessionId,
      );
      if (inventory.workState !== 'QUIESCENT')
        throw new ManagedToolUnavailableError(
          'Original CSI executor is blocked.',
        );
      this.closing = true;
      await Promise.all([
        ...this.pendingStarts,
        ...[...this.entries.values()].flatMap((entry) =>
          entry.promise ? [entry.promise] : [],
        ),
        ...[...this.fileHistories.values()].map((history) =>
          history.history.drain(),
        ),
        this.backgroundRegistry.stopAll(5_000),
        this.monitorRegistry.stopAll(5_000),
      ]);
      if (
        this.pendingStarts.size ||
        this.historyControls.size ||
        this.startFailureObserved
      )
        throw new ManagedToolUnavailableError(
          'Original CSI executor did not close.',
        );
    })();
    return this.csiClosing;
  }

  controlFileHistory(
    ownerSessionId: string,
    sessionId: string,
    operation: RawFileHistoryOperation,
  ): Promise<unknown> {
    if (this.isAdmissionSealed) {
      const history = this.fileHistories.get(sessionId);
      if (operation.action !== 'snapshot')
        return Promise.reject(
          new ManagedToolUnavailableError(
            'Managed Runtime admission is sealed.',
          ),
        );
      if (!history || history.ownerSessionId !== ownerSessionId)
        return Promise.reject(
          new ManagedToolConflictError(
            'File history is not bound to this Workspace.',
          ),
        );
      if (this.hasActiveSession(sessionId))
        return Promise.reject(
          new ManagedToolConflictError(
            'File history requires an idle Runtime Session.',
          ),
        );
      return Promise.resolve(history.state());
    }
    return this.trackStart(() =>
      this.controlFileHistoryAdmitted(ownerSessionId, sessionId, operation),
    );
  }

  private async controlFileHistoryAdmitted(
    ownerSessionId: string,
    sessionId: string,
    operation: RawFileHistoryOperation,
  ): Promise<unknown> {
    this.assertLegacySession(sessionId);
    if (
      this.closing ||
      this.hasActiveToolSession(sessionId, true) ||
      (operation.action === 'rewind' &&
        this.hooks?.hasHolds(sessionId) === true) ||
      [...this.entries.values()].some(
        (entry) =>
          entry.reference.sessionId === sessionId && entry.state === 'unknown',
      )
    )
      throw new ManagedToolConflictError(
        'File history requires an idle Runtime Session.',
      );
    this.historyControls.add(sessionId);
    this.mcp?.setFileHistoryActive(sessionId, true);
    let mutationStarted = false;
    try {
      const tools = await this.toolsFor({
        sessionId,
        promptId: sessionId,
        callId: 'history',
        argsDigest: '',
      });
      if (
        !this.isAdmissionOpen ||
        !tools?.directory ||
        tools.isActive?.() === false
      )
        throw new ManagedToolUnavailableError(
          'File history Workspace is unavailable.',
        );
      const existingHistory = this.fileHistories.get(sessionId);
      let history = tools.fileHistory ?? existingHistory;
      if (tools.retainedFileHistory && !tools.fileHistory)
        throw new ManagedToolConflictError(
          'Retained file history requires its original composition.',
        );
      if (
        tools.fileHistory &&
        (tools.fileHistory.ownerSessionId !== ownerSessionId ||
          tools.fileHistory.directory !== tools.directory ||
          (existingHistory && existingHistory !== tools.fileHistory))
      )
        throw new ManagedToolConflictError('File history binding conflicts.');
      if (operation.action === 'bind') {
        if (!history) {
          history = new ManagedRuntimeFileHistory(
            ownerSessionId,
            tools.directory,
            operation.state,
            tools.retainedFileHistory,
          );
          await history.ready();
          if (!this.isAdmissionOpen)
            throw new ManagedToolUnavailableError(
              'Managed Runtime admission is sealed.',
            );
          this.fileHistories.set(sessionId, history);
        } else if (
          history.ownerSessionId !== ownerSessionId ||
          history.directory !== tools.directory ||
          !isDeepStrictEqual(
            history.state(),
            operation.state ?? { ownerSessionId, snapshots: [], files: {} },
          )
        ) {
          throw new ManagedToolConflictError('File history binding conflicts.');
        }
      }
      if (
        !history ||
        history.ownerSessionId !== ownerSessionId ||
        history.directory !== tools.directory
      )
        throw new ManagedToolConflictError(
          'File history is not bound to this Workspace.',
        );
      this.fileHistories.set(sessionId, history);
      if (operation.action === 'prepare') {
        mutationStarted = true;
        await history.prepare(operation.promptId, operation.paths);
      }
      if (operation.action === 'rewind') {
        mutationStarted = true;
        const result = await history.rewind(operation.promptId);
        if (result.filesFailed.length > 0)
          this.historyControlOutcomeUnknown = true;
        return result;
      }
      await history.ready();
      return history.state();
    } catch (error) {
      if (mutationStarted) this.historyControlOutcomeUnknown = true;
      throw error;
    } finally {
      this.historyControls.delete(sessionId);
      this.mcp?.setFileHistoryActive(sessionId, false);
    }
  }

  /**
   * Reads the Session's project instruction files outside the execution
   * ledger: they are the harness's own context, not a model tool call, so
   * they reserve no execution and leave nothing to recover. A missing,
   * unreadable or out-of-Workspace file is simply absent from the result.
   *
   * 日本語
   * Session のプロジェクト指示ファイルを実行台帳（execution ledger）の外で読み込む。これらはモデルの
   * ツール呼び出しではなく Harness 自身のコンテキストなので、実行を予約せず、回復すべきものも残さない。
   * 存在しない・読めない・Workspace 外のファイルは、単に結果に含まれない。
   * 【補足】呼び出し元は managed-runtime-provider-worker.ts（システム指示に注入するための AGENTS.md /
   * QWEN.md 等の読み込み）。対象ファイル名は MANAGED_WORKSPACE_CONTEXT_FILES で定義される。
   */
  async readWorkspaceContext(
    sessionId: string,
  ): Promise<{ files: ManagedWorkspaceContextFile[] }> {
    return this.trackStart(() => this.readWorkspaceContextAdmitted(sessionId));
  }

  async admitsProjectSkillPath(
    sessionId: string,
    realPath: string,
    directory: string,
  ): Promise<boolean> {
    return (
      this.isAdmissionOpen &&
      !this.closedSessions.has(sessionId) &&
      !(await this.ownsAnotherSessionDir?.(sessionId, realPath, directory))
    );
  }

  private async readWorkspaceContextAdmitted(
    sessionId: string,
  ): Promise<{ files: ManagedWorkspaceContextFile[] }> {
    // Not `assertLegacySession`: this control reserves nothing in the
    // execution ledger, and the Harness issues it from inside `acquire()`, so
    // the Session is already claimed by the time it arrives. Only a released
    // Session refuses.
    //
    // 日本語
    // `assertLegacySession` は使わない。この制御は実行台帳に何も予約せず、Harness は `acquire()` の内側から
    // これを発行するので、届いた時点で Session は既に占有されている。拒否するのは解放済みの Session だけ。
    if (this.closedSessions.has(sessionId))
      throw new ManagedToolUnavailableError(
        'Workspace context is unavailable.',
      );
    const tools = await this.toolsFor({
      sessionId,
      promptId: sessionId,
      callId: 'workspace-context',
      argsDigest: '',
    });
    if (
      !this.isAdmissionOpen ||
      !tools?.directory ||
      tools.isActive?.() === false
    )
      throw new ManagedToolUnavailableError(
        'Workspace context is unavailable.',
      );
    // Confine to the Session directory, not the whole mount: a symlink to a
    // sibling Session's instruction file stays inside the mount root but
    // must not be promoted into this Session's system instruction. A
    // directory that stops resolving answers the declared error: a raw
    // ENOENT would carry the runtime host's absolute path to the Broker as a
    // 409 provider failure.
    //
    // 日本語
    // マウント全体ではなく Session ディレクトリに閉じ込める。兄弟 Session の指示ファイルへのシンボリック
    // リンクはマウントルート内に収まるが、この Session のシステム指示に昇格させてはならない。
    // 解決できなくなったディレクトリには宣言済みのエラーで応答する。生の ENOENT だと Runtime ホストの
    // 絶対パスが 409 のプロバイダー失敗として Broker に渡ってしまう。
    let boundary: string;
    try {
      boundary = await fs.realpath(tools.directory);
    } catch {
      throw new ManagedToolUnavailableError(
        'Workspace context is unavailable.',
      );
    }
    const files: ManagedWorkspaceContextFile[] = [];
    const seen = new Set<string>();
    for (const name of MANAGED_WORKSPACE_CONTEXT_FILES) {
      let text: string;
      try {
        // A symlink planted in the Workspace (git preserves them) must not
        // promote a host file into the system instruction.
        //
        // 日本語
        // Workspace 内に仕込まれたシンボリックリンク（git はシンボリックリンクを保持する）によって、
        // ホスト上のファイルをシステム指示に昇格させてはならない。
        const real = await fs.realpath(path.join(tools.directory, name));
        const rel = path.relative(boundary, real);
        if (
          rel === '..' ||
          rel.startsWith(`..${path.sep}`) ||
          path.isAbsolute(rel)
        )
          continue;
        // Staying inside the boundary is not ownership: a Session bound at the
        // mount root (a Workspace selection without `cwd_relative`) has every
        // sibling inside it, so the same arm the file tools consult judges this
        // read too. Same three arguments as those call sites.
        //
        // 日本語
        // 境界内に収まっていることは所有を意味しない。マウントルートに束縛された Session（`cwd_relative` の
        // 無い Workspace 選択）は兄弟をすべて内側に含むため、ファイルツールが参照するのと同じ判定でこの
        // 読み込みも判断する。引数もそれらの呼び出し箇所と同じ 3 つ。
        if (await this.ownsAnotherSessionDir?.(tools.sessionId, real, boundary))
          continue;
        // One physical file under both names (`AGENTS.md -> QWEN.md`) is
        // injected once, as core's memory loader does (#9597).
        //
        // 日本語
        // 同じ物理ファイルが 2 つの名前で存在する場合（`AGENTS.md -> QWEN.md`）は、core のメモリローダーと
        // 同様に 1 回だけ注入する（#9597）。
        if (seen.has(real)) continue;
        seen.add(real);
        // Gate on the type before opening: `fs.readFile` on a FIFO blocks in
        // open(2) forever, pinning one libuv threadpool thread per attachment
        // until unrelated reads in this worker stall, while every other
        // unreadable candidate here is simply absent from the result.
        //
        // 日本語
        // 開く前に種類で判定する。FIFO に対する `fs.readFile` は open(2) で永久にブロックし、添付ごとに libuv の
        // スレッドプールのスレッドを 1 つ占有して、この Worker の無関係な読み込みまで停滞させる。一方、
        // ここで読めない他の候補は単に結果に含まれないだけである。
        const stat = await fs.stat(real);
        if (!stat.isFile()) continue;
        // The character cap bounds the reply, not the allocation: read only
        // what can fill it.
        //
        // 日本語
        // 文字数上限は応答を制限するがメモリ確保量は制限しない。上限を満たせる分だけを読む。
        text =
          stat.size > MANAGED_WORKSPACE_CONTEXT_FILE_BYTES
            ? await readContextFilePrefix(real)
            : await fs.readFile(real, 'utf8');
      } catch {
        continue;
      }
      if (text.length > MANAGED_WORKSPACE_CONTEXT_FILE_CHARS) {
        const note =
          '\n[Truncated: the file exceeds the Hosted context limit.]';
        text = text.slice(
          0,
          MANAGED_WORKSPACE_CONTEXT_FILE_CHARS - note.length,
        );
        // Cut on a code-point boundary: the Java Broker's writer sends a lone
        // surrogate as '?'.
        //
        // 日本語
        // コードポイントの境界で切る。Java の Broker の書き込み処理は単独のサロゲートを '?' として送ってしまう。
        if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
        text += note;
      }
      files.push({ name, text });
    }
    return { files };
  }

  constructor(
    private readonly toolsFor: ManagedToolSetResolver,
    private readonly capturePublisher?: ManagedShellCapturePublisher,
    private readonly mcp?: ManagedMcpRuntime,
    private readonly hooks?: ManagedHookRuntime,
    /**
     * True when a realpath lands inside ANOTHER installed Session's
     * directory. The file-tool boundary is the Session directory for that
     * case (a sibling Session's files are never this Session's business);
     * anywhere else inside the mount — a linked dependency's real location
     * — keeps the pre-containment behavior of reading through the symlink.
     * `ownDirectory` is the caller's canonical Session directory: a sibling
     * bound exactly at the mount root delimits no private area and never
     * vets, while a caller bound there holds none either, so its targets —
     * however spelled — are judged against every non-root sibling.
     *
     * 日本語
     * realpath が「別の」インストール済み Session のディレクトリ内に着地したときに true。その場合、
     * ファイルツールの境界は Session ディレクトリとなる（兄弟 Session のファイルはこの Session の関知
     * するところではない）。マウント内のそれ以外の場所（リンクされた依存関係の実体の場所など）は、
     * 閉じ込め導入前と同様にシンボリックリンク経由で読める。
     * `ownDirectory` は呼び出し元の正規化済み Session ディレクトリ。ちょうどマウントルートに束縛された
     * 兄弟は私的な領域を区切らないので判定に使われない。一方、そこに束縛された呼び出し元も私的領域を
     * 持たないため、その対象は（どう表記されていても）ルート以外のすべての兄弟に対して判定される。
     */
    private readonly ownsAnotherSessionDir?: (
      sessionId: string,
      realPath: string,
      ownDirectory: string,
    ) => Promise<boolean>,
    private readonly backgroundSupervisor?: ManagedChildRunSupervisor,
    backgroundRegistry?: ManagedBackgroundShellRegistry,
    monitorRegistry?: ManagedMonitorRegistry,
    private readonly options: {
      /** The worker's own ledger, when its launcher requires physical stop proof. */
      // Worker 自身の台帳（ledger）。起動元（launcher）が物理的な停止の証明を要求する場合に渡される。
      readonly ledger?: ManagedRuntimeLedger;
      readonly groupEvidenceTimeoutMs?: number;
      readonly sshForegroundOnly?: boolean;
    } = {},
  ) {
    this.backgroundRegistry =
      backgroundRegistry ?? new ManagedBackgroundShellRegistry();
    this.monitorRegistry = monitorRegistry ?? new ManagedMonitorRegistry();
    this.monitorWatcher = backgroundSupervisor
      ? new ManagedMonitorWatcher(backgroundSupervisor)
      : undefined;
  }

  static forWorkspace(
    workspaceCwd: string,
    runtimeInstanceId: string,
    options?: {
      readonly ledger?: ManagedRuntimeLedger;
      readonly groupEvidenceTimeoutMs?: number;
    },
  ) {
    // Boot v1 configures its one directory at startup, as it always has.
    // Boot v1 は従来どおり、起動時に 1 つのディレクトリを構成する。
    const tools = createManagedToolSet(workspaceCwd, runtimeInstanceId);
    return new ManagedToolExecutor(
      async () => tools,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      options,
    );
  }

  hasTool(toolName: string): boolean {
    return (
      ADMITTED_TOOL_NAMES.has(toolName) ||
      (toolName === MANAGED_MCP_TOOL && this.mcp !== undefined)
    );
  }

  attachProvider(provider: NonNullable<ManagedToolExecutor['provider']>): void {
    this.provider = provider;
  }

  claimProviderSession(sessionId: string): void {
    if (
      !this.isAdmissionOpen ||
      this.historyControls.has(sessionId) ||
      this.fileHistories.has(sessionId) ||
      this.closedSessions.has(sessionId) ||
      [...this.entries.values()].some(
        (entry) => entry.reference.sessionId === sessionId,
      ) ||
      [...this.mcpCalls.values()].some(
        (entry) => entry.reference.sessionId === sessionId,
      )
    ) {
      throw new ManagedToolConflictError('Managed Runtime Session conflicts.');
    }
    this.providerWasUsed = true;
    this.providerSessions.add(sessionId);
  }

  unclaimProviderSession(sessionId: string): void {
    this.providerSessions.delete(sessionId);
  }

  closeSessionAdmission(sessionId: string): void {
    if (this.hasActiveSession(sessionId)) {
      // The dedicated code names the one condition a Hook release may absorb
      // as a fence — this Session still owns unfinished work of any kind;
      // both class defaults stay catch-alls other refusals share.
      //
      // 日本語
      // この専用コードは、Hook の解放がフェンスとして吸収してよい唯一の条件（この Session がまだ何らかの
      // 未完了の作業を所有している）を表す。クラスの 2 つのデフォルトコードは、他の拒否と共有する
      // 包括的なコードのままとする。
      throw new ManagedToolConflictError(
        'Managed Runtime Session still owns unfinished work.',
        'managed_runtime_owner_hold_pending',
      );
    }
    this.closedSessions.add(sessionId);
    if (this.retirementId === undefined) this.fileHistories.delete(sessionId);
  }

  private assertLegacySession(sessionId: string): void {
    if (
      this.historyControls.has(sessionId) ||
      this.providerSessions.has(sessionId) ||
      this.closedSessions.has(sessionId)
    ) {
      throw new ManagedToolConflictError('Managed Runtime protocol conflicts.');
    }
  }

  // 【補足】v2 のツール実行入口（managed-runtime-tool-routes.ts の execute ルートや v4 ルートから呼ばれる）。
  // trackStart() で開始中の処理として追跡したうえで executeAdmitted() に委ねる。measure が true なら計測値を記録する。
  execute(
    reference: ManagedToolReference,
    toolName: string,
    input: Record<string, unknown>,
    measure?: true,
  ): Promise<ManagedToolResultPayload> {
    return this.trackStart(() =>
      this.executeAdmitted(reference, toolName, input, measure),
    );
  }

  // 【補足】v2 実行の本体。処理の流れ:
  // 1. SSH 専用 Runtime ではバックグラウンド/Monitor の Shell を拒否。Session の状態と closing を確認。
  // 2. MCP ツール（MANAGED_MCP_TOOL）なら mcpCalls で冪等管理しつつ ManagedMcpRuntime に委譲する。
  // 3. 既存のジャーナルエントリがあれば同一呼び出しかを確認して join()（結果を待って返す）。
  // 4. 無ければ toolsFor() でツール群を解決し、バックグラウンド Shell を拒否したうえで
  //    JournalEntry を登録し、run() を開始して join() する。
  private async executeAdmitted(
    reference: ManagedToolReference,
    toolName: string,
    input: Record<string, unknown>,
    measure?: true,
  ): Promise<ManagedToolResultPayload> {
    if (
      this.options.sshForegroundOnly &&
      toolName === ShellTool.Name &&
      (input['is_background'] === true || input['is_monitor'] === true)
    ) {
      throw new ManagedToolConflictError(
        'SSH Runtime admits foreground Shell only.',
      );
    }
    this.assertLegacySession(reference.sessionId);
    if (this.closing) {
      throw new ManagedToolUnavailableError(
        'Managed Runtime worker is closing.',
      );
    }
    if (toolName === MANAGED_MCP_TOOL && this.mcp) {
      const existing = this.mcpCalls.get(reference.callId);
      const inputJson = JSON.stringify(input);
      if (
        this.entries.has(reference.callId) ||
        (existing &&
          (!sameReference(existing.reference, reference) ||
            existing.inputJson !== inputJson))
      )
        throw new ManagedToolConflictError(
          'Managed MCP invocation identity conflicts.',
        );
      if (existing?.refusal) return existing.refusal;
      if (!existing) {
        this.assertAdmissionOpen();
        const tools =
          input['managedExtension'] === undefined
            ? await this.toolsFor(reference)
            : await this.toolsFor(reference, { toolName, input });
        this.assertLegacySession(reference.sessionId);
        if (!this.isAdmissionOpen || !tools || tools.isActive?.() === false)
          throw new ManagedToolUnavailableError(
            'Managed MCP Session is unavailable.',
          );
        if (this.mcpCalls.has(reference.callId))
          return this.execute(reference, toolName, input, measure);
        const control = parseManagedMcpControl(input);
        if (
          control.kind !== 'mcp-invoke' ||
          control.request.kind !== 'tool_call' ||
          control.operationId !== reference.callId
        )
          throw new ManagedToolInvalidError(
            'Managed MCP tool input is invalid.',
          );
        this.mcpCalls.set(reference.callId, {
          reference,
          input: structuredClone(input),
          inputJson,
        });
      }
      let result: ManagedMcpOperationView;
      try {
        result = await this.mcp.invokeTool(reference.sessionId, input);
      } catch (error) {
        if (!(error instanceof ManagedMcpError)) throw error;
        const refusal: ManagedToolResultPayload = {
          executionStatus: 'not_started',
          responseParts: [],
          error: { type: error.code, message: error.code },
        };
        this.mcpCalls.get(reference.callId)!.refusal = refusal;
        return refusal;
      }
      if (result.state !== 'settled')
        throw new ManagedMcpToolUnknownError(
          'Managed MCP execution outcome is unknown.',
        );
      return mcpPayload(result);
    }
    if (this.mcpCalls.has(reference.callId))
      throw new ManagedToolConflictError('Managed Runtime protocol conflicts.');
    let inputJson: string;
    try {
      inputJson = JSON.stringify(input);
    } catch {
      throw new ManagedToolInvalidError(
        'Managed Runtime tool request is invalid.',
      );
    }
    const existing = this.entries.get(reference.callId);
    if (existing) {
      if (existing.version !== 2 || existing.measure !== measure) {
        throw new ManagedToolConflictError(
          'Managed Runtime protocol conflicts.',
        );
      }
      return join(existing, reference, toolName, inputJson);
    }
    this.assertAdmissionOpen();
    const tools =
      input['managedExtension'] === undefined
        ? await this.toolsFor(reference)
        : await this.toolsFor(reference, { toolName, input });
    this.assertLegacySession(reference.sessionId);
    // A concurrent execute of the same call may have journaled it meanwhile.
    // 同じ呼び出しの並行する execute が、その間にジャーナルへ記録している可能性がある。
    // 【補足】toolsFor() の await 中に別リクエストが同じ callId を登録し得るため、再確認して合流（join）する。
    const joined = this.entries.get(reference.callId);
    if (joined) {
      if (joined.version !== 2 || joined.measure !== measure) {
        throw new ManagedToolConflictError(
          'Managed Runtime protocol conflicts.',
        );
      }
      return join(joined, reference, toolName, inputJson);
    }
    if (!this.isAdmissionOpen) {
      throw new ManagedToolUnavailableError(
        'Managed Runtime worker is closing.',
      );
    }
    if (tools === undefined || tools.isActive?.() === false) {
      throw new ManagedToolUnavailableError(
        'Managed context directory is unavailable.',
      );
    }
    const tool = tools.tools.get(toolName);
    if (!tool) {
      throw new ManagedToolConflictError(
        `Managed Runtime does not admit tool ${toolName}.`,
      );
    }
    if (toolName === ShellTool.Name) {
      let isBackground = false;
      try {
        const params = structuredClone(input);
        // Admission must see the same normalized parameters as build().
        // 受付判定は build() と同じ正規化済みパラメータを見なければならない。
        isBackground =
          tool.validateToolParams(params) === null &&
          params['is_background'] === true;
      } catch {
        // Let run() journal parameter failures through its normal error path.
        // パラメータの失敗は run() に任せ、通常のエラー経路でジャーナルに記録させる。
      }
      if (isBackground) {
        throw new ManagedToolConflictError(
          'Managed Runtime does not admit background shell execution.',
        );
      }
    }
    const entry: JournalEntry = {
      version: 2,
      measure,
      reference,
      toolName,
      input,
      inputJson,
      state: 'prepared',
      lastSequence: 0,
      controller: new AbortController(),
    };
    this.entries.set(reference.callId, entry);
    entry.promise = this.run(entry, tool, tools, tools.directory);
    return join(entry, reference, toolName, inputJson);
  }

  executeV3(
    request: LocalShellCaptureRequest & {
      readonly toolName: string;
      readonly input: Record<string, unknown>;
      readonly measure?: true;
    },
  ): Promise<ManagedToolV3View> {
    return this.trackStart(() => this.executeV3Admitted(request));
  }

  // 【補足】v3 実行の本体。argsDigest と入力のダイジェストの一致を検証し、既存エントリがあれば同一性を
  // 確認して合流する。新規なら toolsFor() → 種類に応じて Monitor（executeV3Monitor）/
  // バックグラウンド Shell（executeV3Background）/ フォアグラウンド Shell に振り分ける。
  // フォアグラウンドでは capturePublisher.prepare() でキャプチャの sink を準備してから run() を開始し、
  // パブリッシャーが finish を持たない場合は実行完了まで待ってから状態を返す。
  private async executeV3Admitted(
    request: LocalShellCaptureRequest & {
      readonly toolName: string;
      readonly input: Record<string, unknown>;
      readonly measure?: true;
    },
  ): Promise<ManagedToolV3View> {
    if (this.closing) {
      throw new ManagedToolUnavailableError(
        'Managed Runtime worker is closing.',
      );
    }
    const { reference, capture, toolName, input } = request;
    if (
      this.options.sshForegroundOnly &&
      (toolName !== ShellTool.Name ||
        input['is_background'] === true ||
        input['is_monitor'] === true ||
        capture.background === true ||
        capture.monitoring === true)
    ) {
      throw new ManagedToolConflictError(
        'SSH Runtime admits foreground Shell capture only.',
      );
    }
    this.assertLegacySession(reference.sessionId);
    let inputJson: string;
    let inputDigest: string;
    try {
      inputJson = JSON.stringify(input);
      inputDigest = managedToolDigest(input);
    } catch {
      throw new ManagedToolInvalidError(
        'Managed Runtime tool request is invalid.',
      );
    }
    if (reference.argsDigest.replace(/^sha256:/, '') !== inputDigest) {
      throw new ManagedToolConflictError(
        'Managed Runtime invocation digest conflicts.',
      );
    }
    const existing = this.entries.get(reference.callId);
    if (existing) {
      if (
        existing.version !== 3 ||
        existing.measure !== request.measure ||
        !sameReference(existing.reference, reference) ||
        existing.toolName !== toolName ||
        !sameCapture(existing.v3Capture, capture)
      ) {
        throw new ManagedToolConflictError(
          'Managed Runtime invocation identity conflicts.',
        );
      }
      if (!existing.capturePublisher?.finish) await existing.promise;
      return v3View(existing);
    }
    this.assertAdmissionOpen();
    if (
      !this.capturePublisher ||
      (toolName !== ShellTool.Name && toolName !== 'monitor')
    ) {
      throw new ManagedToolUnavailableError(
        'Tool v3 capture is not available.',
      );
    }
    const tools =
      input['managedExtension'] === undefined
        ? await this.toolsFor(reference)
        : await this.toolsFor(reference, { toolName, input });
    this.assertLegacySession(reference.sessionId);
    const joined = this.entries.get(reference.callId);
    if (joined) return this.executeV3(request);
    if (!this.isAdmissionOpen || !tools || tools.isActive?.() === false) {
      throw new ManagedToolUnavailableError(
        'Managed context directory is unavailable.',
      );
    }
    // The native Monitor wire shape names its own tool: it needs no Shell
    // tool instance — the monitor admission owns its validation.
    //
    // 日本語
    // ネイティブの Monitor ワイヤー形式は自分自身のツール名を持つ。Shell ツールのインスタンスは不要で、
    // 検証は Monitor の受付処理が担う。
    if (toolName === 'monitor') {
      return this.executeV3Monitor(request, tools, structuredClone(input));
    }
    const normalized = structuredClone(input);
    delete normalized['managedExtension'];
    if (
      input['managedExtension'] !== undefined &&
      (normalized['is_background'] === true ||
        normalized['is_monitor'] === true)
    )
      throw new ManagedToolConflictError(
        'Extension Shell requires a foreground invocation.',
      );
    // The background and monitor families reject long waits' shell-side
    // policies such as the foreground sleep guard — they exist exactly so
    // that a wait is durable rather than blocked. Validate with their own
    // admission instead of the foreground Shell tool's parameters.
    //
    // 日本語
    // バックグラウンド系と Monitor 系は、フォアグラウンドの sleep ガードのような「長い待ち」を禁じる
    // シェル側ポリシーを適用しない。これらは待ちをブロックではなく永続的なものにするために存在する。
    // フォアグラウンド Shell ツールのパラメータではなく、それぞれ専用の受付処理で検証する。
    if (normalized['is_background'] === true) {
      return this.executeV3Background(request, tools, normalized);
    }
    if (normalized['is_monitor'] === true) {
      return this.executeV3Monitor(request, tools, normalized);
    }
    const tool = tools.tools.get(toolName);
    if (!tool)
      throw new ManagedToolUnavailableError('Foreground Shell is unavailable.');
    let prepared: Awaited<ReturnType<ManagedShellCapturePublisher['prepare']>>;
    try {
      this.capturePreparationStarted = true;
      prepared = await this.capturePublisher.prepare({ reference, capture });
    } catch (cause) {
      throw new ManagedToolUnavailableError(
        cause instanceof Error ? cause.message : String(cause),
      );
    }
    if (this.entries.has(reference.callId)) return this.executeV3(request);
    this.assertLegacySession(reference.sessionId);
    if (!this.isAdmissionOpen || tools.isActive?.() === false) {
      throw new ManagedToolUnavailableError(
        'Managed Runtime worker is no longer active.',
      );
    }
    const entry: JournalEntry = {
      version: 3,
      measure: request.measure,
      reference,
      toolName,
      input,
      inputJson,
      v3Capture: capture,
      captureSink: prepared.sink,
      capturePublisher: prepared.publisher ?? this.capturePublisher,
      state: 'prepared',
      lastSequence: 0,
      controller: new AbortController(),
    };
    this.entries.set(reference.callId, entry);
    entry.promise = this.run(entry, tool, tools);
    if (!entry.capturePublisher?.finish) await entry.promise;
    return v3View(entry);
  }

  /**
   * H3 background Shell (v3): admission shares the foreground parameter and
   * directory gates, the supervised process starts under its named cgroup
   * unit, and the call settles with the durable handle while the registry
   * keeps the Runtime hold. A refusal before any effect settles as an
   * ordinary error result; it is never a transport error.
   *
   * 日本語
   * H3 バックグラウンド Shell（v3）: 受付はフォアグラウンドと同じパラメータ・ディレクトリの関門を共有し、
   * 監督下のプロセスは名前付きの cgroup ユニットの下で起動する。呼び出しは永続的なハンドルで確定し、
   * レジストリが Runtime の保持（hold）を持ち続ける。副作用の発生前の拒否は通常のエラー結果として
   * 確定し、トランスポートエラーには決してならない。
   * 【補足】backgroundSupervisor（ManagedChildRunSupervisor）が無い環境では not_started
   * （managed_isolation_root_missing）で確定する。出力は capturePublisher.prepare() で得た sink に流し、
   * MANAGED_BACKGROUND_OUTPUT_* の閾値でバックプレッシャーを掛ける。
   */
  private async executeV3Background(
    request: LocalShellCaptureRequest & {
      readonly toolName: string;
      readonly input: Record<string, unknown>;
      readonly measure?: true;
    },
    tools: ManagedToolSet,
    normalized: Record<string, unknown>,
  ): Promise<ManagedToolV3View> {
    const { reference, capture, input } = request;
    // The dispatch journal leads every effect: a repeat of this callId joins
    // it exactly like the foreground path, before any process exists.
    //
    // 日本語
    // ディスパッチのジャーナル記録はあらゆる副作用に先行する。この callId の再送は、フォアグラウンドの
    // 経路と全く同じく、プロセスが存在する前にジャーナルの既存エントリに合流する。
    if (this.entries.has(reference.callId)) return this.executeV3(request);
    const entry: JournalEntry = {
      version: 3,
      measure: request.measure,
      reference,
      toolName: request.toolName,
      input,
      inputJson: JSON.stringify(input),
      v3Capture: capture,
      state: 'prepared',
      lastSequence: 0,
      controller: new AbortController(),
    };
    this.entries.set(reference.callId, entry);
    let executionDurationMs: number | null = null;
    const settle = (result: ToolResultEnvelope): ManagedToolV3View => {
      if (entry.measure)
        entry.measurements = {
          protocol: 'managed-tool-measurements/1',
          executionDurationMs,
          executionOutcome: result.executionStatus,
          file: null,
        };
      entry.v3Result = result;
      entry.state = 'settled';
      entry.lastSequence = 1;
      this.entries.set(reference.callId, entry);
      return v3View(entry);
    };
    if (!this.backgroundSupervisor) {
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error: {
          message:
            'Background Shell requires a delegated Linux cgroup v2 root on this Runtime.',
          type: 'managed_isolation_root_missing',
        },
      });
    }
    let directory: string;
    const requestedDirectory = normalized['directory'];
    if (typeof requestedDirectory === 'string' && requestedDirectory !== '') {
      if (!tools.admitsDirectory(requestedDirectory)) {
        return settle({
          executionStatus: 'not_started',
          responseParts: [],
          capture: null,
          error: {
            message: `Directory '${requestedDirectory}' is not within any of the registered workspace directories.`,
          },
        });
      }
      directory = requestedDirectory;
    } else if (tools.directory !== undefined) {
      directory = tools.directory;
    } else {
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error: {
          message: 'Managed Runtime Session has no workspace directory.',
        },
      });
    }
    const command = normalized['command'];
    if (typeof command !== 'string' || !command.trim()) {
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error: { message: 'Hosted Shell requires a nonempty command.' },
      });
    }
    if (
      this.backgroundRegistry.countBySession(reference.sessionId) >=
      MANAGED_BACKGROUND_MAX_SHELLS
    ) {
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error: {
          message: `Session already runs ${MANAGED_BACKGROUND_MAX_SHELLS} background Shells.`,
        },
      });
    }
    let prepared: Awaited<ReturnType<ManagedShellCapturePublisher['prepare']>>;
    try {
      prepared = await this.capturePublisher!.prepare({
        reference,
        capture: { ...capture, background: true },
      });
    } catch (cause) {
      // A refusal before any effect settles as an ordinary result, never a
      // transport error: parking the entry here would hold the Session's
      // Runtime forever and wedge its close.
      //
      // 日本語
      // 副作用前の拒否は通常の結果として確定させ、トランスポートエラーにはしない。ここでエントリを
      // 保留のまま残すと、Session の Runtime を永久に保持し、その close を行き詰まらせてしまう。
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error: {
          message: `Background Shell capture could not be prepared: ${cause instanceof Error ? cause.message : String(cause)}`,
        },
      });
    }
    if (this.closing || tools.isActive?.() === false) {
      (prepared.publisher ?? this.capturePublisher)?.discardWorkerRun?.(
        capture.executionCallId,
      );
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error: {
          message: 'Managed Runtime worker is no longer active.',
        },
      });
    }
    const sink = prepared.sink;
    const publisher = prepared.publisher ?? this.capturePublisher!;
    const unitName = `qwen-bg-${reference.callId.replace(/[^a-zA-Z0-9._-]/g, '-')}`;
    const shellConfig = getShellConfiguration();
    let process: ManagedChildRunProcess | undefined;
    let bufferedBytes = 0;
    let paused = false;
    const applyPause = (next: boolean) => {
      paused = next;
      const child = process?.child;
      if (!child) return;
      for (const stream of [child.stdout, child.stderr]) {
        if (!stream) continue;
        if (next) {
          if (!stream.isPaused()) stream.pause();
        } else if (stream.isPaused()) {
          stream.resume();
        }
      }
    };
    const launchStarted = entry.measure ? performance.now() : undefined;
    try {
      process = await this.backgroundSupervisor.start({
        unitName,
        executable: shellConfig.executable,
        args: [...shellConfig.argsPrefix, command],
        env: backgroundEnv(tools.sessionId),
        cwd: directory,
        onOutput: (stream, chunk) => {
          bufferedBytes += chunk.byteLength;
          // flushStdio resumes the paused pipes when the launcher exits;
          // re-assert the pause behind every delivered chunk so a writer
          // that outlives its launcher never balloons the queue (R5 G5).
          //
          // 日本語
          // 起動プロセス（launcher）の終了時に flushStdio が一時停止中のパイプを再開してしまう。そのため
          // チャンクが届くたびに一時停止を再適用し、launcher より長生きする書き込み側がキューを膨らませない
          // ようにする（R5 G5）。
          if (paused) applyPause(true);
          const written = sink.write(stream, chunk);
          void written.then(
            () => {
              bufferedBytes -= chunk.byteLength;
              if (
                paused &&
                bufferedBytes <= MANAGED_BACKGROUND_OUTPUT_RESUME_BYTES
              )
                applyPause(false);
            },
            () => {
              bufferedBytes -= chunk.byteLength;
              if (
                paused &&
                bufferedBytes <= MANAGED_BACKGROUND_OUTPUT_RESUME_BYTES
              )
                applyPause(false);
            },
          );
          if (!paused && bufferedBytes >= MANAGED_BACKGROUND_OUTPUT_PAUSE_BYTES)
            applyPause(true);
        },
      });
      executionDurationMs = Math.max(
        0,
        Math.floor(
          launchStarted === undefined ? 0 : performance.now() - launchStarted,
        ),
      );
    } catch (cause) {
      executionDurationMs = Math.max(
        0,
        Math.floor(
          launchStarted === undefined ? 0 : performance.now() - launchStarted,
        ),
      );
      publisher.discardWorkerRun?.(capture.executionCallId);
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error:
          cause instanceof HookCommandIsolationUnavailableError
            ? isolationRefusal('Background Shell', cause)
            : {
                message: `Background Shell could not start: ${cause instanceof Error ? cause.message : String(cause)}`,
              },
      });
    }
    sink.setStarted(process.child.pid ?? 0);
    if (paused) applyPause(true);
    this.backgroundRegistry.register({
      unitName,
      sessionId: reference.sessionId,
      process,
      sink,
      publisher,
      identity: prepared.identity,
    });
    return settle({
      executionStatus: 'success',
      responseParts: [
        {
          text: `Background shell started under unit ${unitName}. It keeps running after this result and holds its Runtime until it exits; read its status and output through the task surface.`,
        },
      ],
      // The handle owns no capture: the live output streams through the
      // child_run record's output manifest instead, and the exit facts
      // settle there, with the same physical evidence.
      //
      // 日本語
      // このハンドルはキャプチャを所有しない。生の出力は child_run 記録の出力 manifest を通じて流れ、
      // 終了の事実もそこで同じ物理的証拠とともに確定する。
      capture: {
        captureStatus: 'detached',
        captureReason: null,
        manifest: null,
        previewTruncated: false,
        deliveryStatus: 'pending',
      },
    });
  }

  /**
   * H3 Monitor watch (v3): the mirror of the background Shell admission —
   * journaled first, the supervised watch spawns under its own cgroup
   * unit inside the Session's four-watch quota, its stdout rides the same
   * bounded capture family, and the call settles with its durable handle
   * while the registry keeps the Runtime hold. Refusals before any effect
   * settle as ordinary error results, never as transport errors.
   *
   * 日本語
   * H3 Monitor 監視（v3）: バックグラウンド Shell の受付と対になる処理。まずジャーナルに記録し、監督下の
   * 監視プロセスは Session ごとの 4 監視の上限内で専用の cgroup ユニットの下に起動する。その stdout は
   * 同じ上限付きキャプチャ系統に流れ、呼び出しは永続的なハンドルで確定し、レジストリが Runtime の
   * 保持を持ち続ける。副作用前の拒否は通常のエラー結果として確定し、トランスポートエラーにはならない。
   */
  private async executeV3Monitor(
    request: LocalShellCaptureRequest & {
      readonly toolName: string;
      readonly input: Record<string, unknown>;
      readonly measure?: true;
    },
    tools: ManagedToolSet,
    normalized: Record<string, unknown>,
  ): Promise<ManagedToolV3View> {
    const { reference, capture, input } = request;
    if (this.entries.has(reference.callId)) return this.executeV3(request);
    const entry: JournalEntry = {
      version: 3,
      measure: request.measure,
      reference,
      toolName: request.toolName,
      input,
      inputJson: JSON.stringify(input),
      v3Capture: capture,
      state: 'prepared',
      lastSequence: 0,
      controller: new AbortController(),
    };
    this.entries.set(reference.callId, entry);
    let executionDurationMs: number | null = null;
    const settle = (result: ToolResultEnvelope): ManagedToolV3View => {
      if (entry.measure)
        entry.measurements = {
          protocol: 'managed-tool-measurements/1',
          executionDurationMs,
          executionOutcome: result.executionStatus,
          file: null,
        };
      entry.v3Result = result;
      entry.state = 'settled';
      entry.lastSequence = 1;
      this.entries.set(reference.callId, entry);
      return v3View(entry);
    };
    if (this.monitorWatcher === undefined) {
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error: {
          message:
            'Monitor watch requires a delegated Linux cgroup v2 root on this Runtime.',
          type: 'managed_isolation_root_missing',
        },
      });
    }
    const command = normalized['command'];
    if (typeof command !== 'string' || !command.trim()) {
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error: { message: 'Monitor watch requires a nonempty command.' },
      });
    }
    if (this.capturePublisher === undefined) {
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error: { message: 'Monitor watch capture is unavailable.' },
      });
    }
    if (
      this.monitorRegistry.countBySession(reference.sessionId) >=
      MANAGED_MONITOR_MAX_WATCHES
    ) {
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error: {
          message: `Session already runs ${MANAGED_MONITOR_MAX_WATCHES} Monitor watches.`,
        },
      });
    }
    // Directory admission before any side effect: a refused watch is a
    // plain not_started answer, never an attached capture abandoned by the
    // refusal.
    //
    // 日本語
    // 副作用の前にディレクトリの受付判定を行う。拒否された監視は単なる not_started の応答であり、
    // 拒否によって放棄された（接続済みの）キャプチャが残ることはない。
    let directory = tools.directory;
    if (
      typeof normalized['directory'] === 'string' &&
      normalized['directory'] !== ''
    ) {
      if (!tools.admitsDirectory(normalized['directory'])) {
        return settle({
          executionStatus: 'not_started',
          responseParts: [],
          capture: null,
          error: {
            message: `Directory '${normalized['directory']}' is not within any of the registered workspace directories.`,
          },
        });
      }
      directory = normalized['directory'];
    }
    let prepared: Awaited<ReturnType<ManagedShellCapturePublisher['prepare']>>;
    try {
      prepared = await this.capturePublisher.prepare({
        reference,
        capture: { ...capture, background: true, monitoring: true },
      });
    } catch (cause) {
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error: {
          message: `Monitor watch capture could not be prepared: ${cause instanceof Error ? cause.message : String(cause)}`,
        },
      });
    }
    if (this.closing || tools.isActive?.() === false) {
      // The composite capturePublisher does not forward discardWorkerRun;
      // prepared.publisher is the registry that owns the prepared run.
      //
      // 日本語
      // 複合（composite）の capturePublisher は discardWorkerRun を転送しない。
      // prepared.publisher が準備済み実行を所有するレジストリである。
      (prepared.publisher ?? this.capturePublisher)?.discardWorkerRun?.(
        capture.executionCallId,
      );
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error: {
          message: 'Managed Runtime worker is no longer active.',
        },
      });
    }
    const sink = prepared.sink;
    const publisher = prepared.publisher ?? this.capturePublisher;
    const unitName = `qwen-mon-${reference.callId.replace(/[^a-zA-Z0-9._-]/g, '-')}`;
    // Phase 3b: when the worker owns the capture, it also owns the Monitor
    // policy (line split, debounce, idle timeout, maxEvents). The sink routes
    // stdout to the policy itself; a quota or idle stop terminates the unit,
    // whose exit then settles the record through the terminal delivery entry.
    //
    // 日本語
    // Phase 3b: Worker がキャプチャを所有する場合、Monitor のポリシー（行分割、デバウンス、アイドル
    // タイムアウト、maxEvents）も Worker が所有する。sink が stdout を直接ポリシーへ流し、上限超過や
    // アイドルによる停止はユニットを終了させ、その終了が終端配送エントリを通じて記録を確定させる。
    if (sink instanceof WorkerBackgroundCaptureSink) {
      const description =
        typeof normalized['description'] === 'string' &&
        normalized['description'].trim()
          ? normalized['description']
          : typeof normalized['command'] === 'string'
            ? normalized['command']
            : capture.executionCallId;
      sink.attachMonitorPolicy(
        new WorkerMonitorPolicy(
          sink.run,
          {
            monitorId: capture.executionCallId,
            executionCallId: capture.executionCallId,
            description,
            maxEvents: Math.min(
              Math.max((normalized['max_events'] as number) ?? 1_000, 1),
              10_000,
            ),
            idleTimeoutMs: Math.min(
              Math.max((normalized['idle_timeout_ms'] as number) ?? 300_000, 1),
              600_000,
            ),
            debounceMs: 1_000,
            startSequence: 0,
          },
          async () => {
            const receipt = await this.monitorRegistry.terminate(
              unitName,
              5_000,
            );
            return receipt?.evidence != null;
          },
        ),
      );
    }
    let watchHandle: Awaited<ReturnType<ManagedMonitorWatcher['start']>>;
    let bufferedBytes = 0;
    let paused = false;
    const applyPause = (next: boolean) => {
      paused = next;
      const child = watchHandle?.process?.child;
      if (!child) return;
      for (const stream of [child.stdout, child.stderr]) {
        if (!stream) continue;
        if (next) {
          if (!stream.isPaused()) stream.pause();
        } else if (stream.isPaused()) {
          stream.resume();
        }
      }
    };
    const acceptChunk = (stream: 'stdout' | 'stderr', chunk: Buffer) => {
      bufferedBytes += chunk.byteLength;
      // The launcher-exit flushStdio resumes the paused pipe; re-assert
      // the pause behind every delivered chunk, like the Shell path.
      //
      // 日本語
      // launcher 終了時の flushStdio が一時停止中のパイプを再開してしまうので、Shell の経路と同様に
      // チャンクが届くたびに一時停止を再適用する。
      if (paused) applyPause(true);
      const written = sink.write(stream, chunk);
      const release = () => {
        bufferedBytes -= chunk.byteLength;
        if (paused && bufferedBytes <= MANAGED_BACKGROUND_OUTPUT_RESUME_BYTES)
          applyPause(false);
      };
      void written.then(release, release);
      if (!paused && bufferedBytes >= MANAGED_BACKGROUND_OUTPUT_PAUSE_BYTES)
        applyPause(true);
    };
    const launchStarted = entry.measure ? performance.now() : undefined;
    try {
      watchHandle = await this.monitorWatcher.start(
        { command },
        (_observationLine) => {
          // Observations ride the remote executor and the hosted fan-out;
          // the durable capture below never goes through a line.
          //
          // 日本語
          // 観測（observation）はリモート executor とホスト側のファンアウトを経由する。下の永続キャプチャは
          // 行単位の処理を一切通らない。
        },
        () => undefined,
        { unitName, cwd: directory, onChunk: acceptChunk },
      );
      executionDurationMs = Math.max(
        0,
        Math.floor(
          launchStarted === undefined ? 0 : performance.now() - launchStarted,
        ),
      );
    } catch (cause) {
      executionDurationMs = Math.max(
        0,
        Math.floor(
          launchStarted === undefined ? 0 : performance.now() - launchStarted,
        ),
      );
      publisher.discardWorkerRun?.(capture.executionCallId);
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error:
          cause instanceof HookCommandIsolationUnavailableError
            ? isolationRefusal('Monitor watch', cause)
            : {
                message: `Monitor watch could not start: ${cause instanceof Error ? cause.message : String(cause)}`,
              },
      });
    }
    const watchProcess = watchHandle.process;
    if (watchProcess === undefined) {
      publisher.discardWorkerRun?.(capture.executionCallId);
      return settle({
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
        error: { message: 'Monitor watch reported no supervised unit.' },
      });
    }
    sink.setStarted(watchProcess.child.pid ?? 0);
    if (paused) applyPause(true);
    this.monitorRegistry.register({
      unitName,
      sessionId: reference.sessionId,
      process: watchProcess,
      sink,
      publisher,
      identity: prepared.identity,
    });
    return settle({
      executionStatus: 'success',
      responseParts: [
        {
          text: `Monitor watch started under unit ${unitName}. It keeps running after this result and holds its Runtime until it exits; read its status and output through the task surface.`,
        },
      ],
      capture: {
        captureStatus: 'detached',
        captureReason: null,
        manifest: null,
        previewTruncated: false,
        deliveryStatus: 'pending',
      },
    });
  }

  statusV3(reference: ManagedToolReference): ManagedToolV3View {
    const entry = this.entries.get(reference.callId);
    if (!entry) return { state: 'unknown' };
    if (entry.version !== 3 || !sameReference(entry.reference, reference)) {
      throw new ManagedToolConflictError('Managed Runtime protocol conflicts.');
    }
    return v3View(entry);
  }

  measurements(
    reference: ManagedToolReference,
  ): ManagedToolMeasurements | null {
    const entry = this.entries.get(reference.callId);
    if (!entry || !sameReference(entry.reference, reference)) return null;
    return entry.measurements ? structuredClone(entry.measurements) : null;
  }

  cancelV3(reference: ManagedToolReference): ManagedToolV3View {
    const entry = this.entries.get(reference.callId);
    if (!entry) return { state: 'unknown' };
    if (entry.version !== 3 || !sameReference(entry.reference, reference)) {
      throw new ManagedToolConflictError('Managed Runtime protocol conflicts.');
    }
    if (entry.state === 'prepared') {
      entry.v3Result = {
        executionStatus: 'not_started',
        responseParts: [],
        capture: null,
      };
      entry.state = 'settled';
      entry.lastSequence++;
    } else if (entry.state === 'executing') {
      entry.state = 'cancel_requested';
      entry.lastSequence++;
      entry.controller.abort();
    }
    return v3View(entry);
  }

  // 【補足】v3 の受領通知。確定済み（settled）の結果について、受領証の executionCallId と manifest が
  // 実際のキャプチャと一致することを確認してから acknowledged に進める（不一致は
  // managed_tool_result_conflict の 409）。
  acknowledgeV3(
    reference: ManagedToolReference,
    receipt: ToolResultAcknowledgement,
  ): ManagedToolV3View {
    const entry = this.entries.get(reference.callId);
    if (!entry) return { state: 'unknown' };
    if (entry.version !== 3 || !sameReference(entry.reference, reference)) {
      throw new ManagedToolConflictError('Managed Runtime protocol conflicts.');
    }
    if (!entry.v3Result || entry.state !== 'settled') {
      throw new ManagedToolConflictError(
        'Tool result has not settled.',
        'managed_tool_result_conflict',
      );
    }
    const actual = entry.v3Result.capture;
    if (receipt.executionCallId !== entry.v3Capture?.executionCallId) {
      throw new ManagedToolConflictError(
        'Tool result receipt conflicts.',
        'managed_tool_result_conflict',
      );
    }
    // A result that owns no managed capture (a background start handle)
    // acknowledges exactly with a null manifest.
    //
    // 日本語
    // 管理されたキャプチャを持たない結果（バックグラウンド起動のハンドル）は、manifest が null の
    // 受領証でのみ acknowledge できる。
    if (
      actual === null
        ? receipt.manifest !== null
        : JSON.stringify(receipt.manifest) !== JSON.stringify(actual.manifest)
    ) {
      throw new ManagedToolConflictError(
        'Tool result receipt conflicts.',
        'managed_tool_result_conflict',
      );
    }
    if (
      actual !== null &&
      receipt.deliveryStatus === 'committed' &&
      (actual.captureStatus !== 'complete' ||
        !Number.isSafeInteger(receipt.historyRevision) ||
        (receipt.historyRevision ?? 0) < 1)
    ) {
      throw new ManagedToolConflictError(
        'Tool result receipt conflicts.',
        'managed_tool_result_conflict',
      );
    }
    if (
      receipt.deliveryStatus === 'blocked' &&
      receipt.historyRevision !== null
    ) {
      throw new ManagedToolConflictError(
        'Tool result receipt conflicts.',
        'managed_tool_result_conflict',
      );
    }
    if (
      entry.acknowledgement &&
      JSON.stringify(entry.acknowledgement) !== JSON.stringify(receipt)
    ) {
      throw new ManagedToolConflictError(
        'Tool result was acknowledged differently.',
        'managed_tool_result_conflict',
      );
    }
    entry.acknowledgement = receipt;
    entry.v3Result = {
      ...entry.v3Result,
      capture:
        actual === null
          ? null
          : {
              captureStatus: actual.captureStatus,
              captureReason: actual.captureReason,
              manifest: actual.manifest,
              previewTruncated: actual.previewTruncated,
              deliveryStatus: receipt.deliveryStatus,
            },
    };
    return v3View(entry);
  }

  acknowledgeOriginalCsi(
    request: ManagedCsiAckRequest,
    boot: ManagedCsiBoot,
    pod: ManagedCsiPodIdentity,
  ): { response: ManagedCsiAckResponse; json: string } {
    const parsed = parseManagedCsiAckRequest(request, boot, pod);
    const entry = this.entries.get(parsed.reference.callId);
    if (
      this.retirementId !== parsed.retirementId ||
      !entry ||
      entry.version !== 3 ||
      !sameReference(entry.reference, parsed.reference) ||
      entry.state !== 'settled' ||
      !entry.v3Result ||
      !['success', 'error', 'cancelled'].includes(
        entry.v3Result.executionStatus,
      ) ||
      entry.v3Result.capture?.captureStatus !== 'complete' ||
      entry.v3Result.capture.deliveryStatus === 'blocked' ||
      !entry.v3Capture ||
      !entry.captureSink
    )
      throw new ManagedCsiAckRequestError(409);
    try {
      const identity = parseManagedCsiCaptureIdentity(
        entry.captureSink.identity,
      );
      if (
        identity.tenantId !== boot.context.tenantId ||
        identity.tenantId !== entry.v3Capture.tenantId ||
        identity.sessionId !== entry.v3Capture.sessionId ||
        identity.turnId !== entry.v3Capture.turnId ||
        identity.executionCallId !== entry.v3Capture.executionCallId ||
        identity.bindingGeneration !== entry.v3Capture.bindingGeneration ||
        identity.callId !== entry.reference.callId ||
        identity.invocationDigest !== entry.reference.argsDigest
      )
        throw new Error();
      const actual = parseManagedCsiAcknowledgement({
        executionCallId: entry.v3Capture.executionCallId,
        manifest: entry.v3Result.capture.manifest,
        deliveryStatus: 'committed',
        historyRevision: parsed.acknowledgement.historyRevision,
      });
      if (
        !isDeepStrictEqual(actual, parsed.acknowledgement) ||
        (entry.acknowledgement &&
          !isDeepStrictEqual(
            parseManagedCsiAcknowledgement(entry.acknowledgement),
            parsed.acknowledgement,
          ))
      )
        throw new Error();
      const response = parseManagedCsiAckResponse(
        { ...parsed, state: 'ACKNOWLEDGED', captureIdentity: identity },
        boot,
        pod,
      );
      const json = JSON.stringify(response);
      if (Buffer.byteLength(json, 'utf8') > MANAGED_CSI_ACK_LIMIT_BYTES)
        throw new Error();
      if (entry.acknowledgement) {
        if (entry.v3Result.capture.deliveryStatus !== 'committed')
          throw new Error();
      } else {
        // Generic v3 retains its original order-sensitive first ACK contract.
        // 汎用の v3 は、元の「順序に依存する最初の ACK」の契約を維持する。
        this.acknowledgeV3(entry.reference, {
          ...parsed.acknowledgement,
          manifest: entry.v3Result.capture.manifest,
        });
      }
      return { response, json };
    } catch {
      throw new ManagedCsiAckRequestError(409);
    }
  }

  /** Read-only lookup; never creates or advances an invocation. */
  // 読み取り専用の参照。呼び出しを新たに作ったり進めたりはしない。
  isSessionConfigurationIdle(sessionId: string): boolean {
    return (
      !this.closing &&
      !this.retirementId &&
      this.pendingStarts.size === 0 &&
      !this.historyControls.has(sessionId) &&
      this.hooks?.hasHolds(sessionId) !== true &&
      this.mcp?.hasPendingWork(sessionId) !== true &&
      this.provider?.hasActiveSession(sessionId) !== true &&
      !this.backgroundRegistry.hasHolds(sessionId) &&
      !this.monitorRegistry.hasHolds(sessionId) &&
      ![...this.entries.values()].some(
        (entry) =>
          entry.reference.sessionId === sessionId &&
          !['settled', 'acknowledged'].includes(entry.state),
      )
    );
  }

  hasActiveSession(sessionId: string): boolean {
    return (
      this.hooks?.hasHolds(sessionId) === true ||
      this.hasActiveToolSession(sessionId)
    );
  }

  private hasActiveToolSession(
    sessionId: string,
    fileHistory = false,
  ): boolean {
    if (this.historyControls.has(sessionId)) return true;
    return (
      (fileHistory
        ? this.mcp?.hasPendingWork(sessionId)
        : this.mcp?.hasHolds(sessionId)) === true ||
      this.provider?.hasActiveSession(sessionId) === true ||
      this.backgroundRegistry.hasHolds(sessionId) ||
      this.monitorRegistry.hasHolds(sessionId) ||
      [...this.entries.values()].some(
        (entry) =>
          entry.reference.sessionId === sessionId &&
          entry.state !== 'settled' &&
          entry.state !== 'acknowledged' &&
          entry.state !== 'unknown',
      )
    );
  }

  /** Read-only lookup; never creates or advances an invocation. */
  // 読み取り専用の参照。呼び出しを新たに作ったり進めたりはしない。
  status(reference: ManagedToolReference): ManagedToolInvocationView | null {
    const mcp = this.mcpCalls.get(reference.callId);
    if (mcp && this.mcp) {
      if (!sameReference(mcp.reference, reference)) return null;
      if (mcp.refusal)
        return { state: 'settled', lastSequence: 1, result: mcp.refusal };
      return mcpView(this.mcp.toolStatus(reference.sessionId, mcp.input));
    }
    const entry = this.entries.get(reference.callId);
    if (entry && entry.version !== 2) {
      throw new ManagedToolConflictError('Managed Runtime protocol conflicts.');
    }
    if (!entry || !sameReference(entry.reference, reference)) {
      return null;
    }
    return view(entry);
  }

  cancel(reference: ManagedToolReference): ManagedToolInvocationView | null {
    const mcp = this.mcpCalls.get(reference.callId);
    if (mcp && this.mcp) {
      if (!sameReference(mcp.reference, reference)) return null;
      if (mcp.refusal)
        return { state: 'settled', lastSequence: 1, result: mcp.refusal };
      this.mcp.cancelTool(reference.sessionId, mcp.input);
      return mcpView(this.mcp.toolStatus(reference.sessionId, mcp.input));
    }
    const entry = this.entries.get(reference.callId);
    if (entry && entry.version !== 2) {
      throw new ManagedToolConflictError('Managed Runtime protocol conflicts.');
    }
    if (!entry || !sameReference(entry.reference, reference)) {
      return null;
    }
    if (entry.state === 'prepared') {
      // Never started; settle as cancelled without touching the tool.
      // まだ開始していない。ツールに触れずに cancelled として確定させる。
      entry.result = {
        executionStatus: 'cancelled',
        responseParts: [],
      };
      entry.state = 'settled';
      entry.lastSequence += 1;
      return view(entry);
    }
    if (entry.state === 'executing') {
      entry.state = 'cancel_requested';
      entry.lastSequence += 1;
      entry.controller.abort();
    }
    return view(entry);
  }

  /**
   * The caller committed the call's outcome in its own durable store: drop
   * the payload this journal holds for it. Only a settled call may be
   * forgotten — an in-flight one's payload is not the caller's yet — and an
   * acknowledged call stays acknowledged. Afterwards `execute` of the same
   * reference no longer matches the entry, so a repeat is refused as an
   * identity conflict.
   *
   * 日本語
   * 呼び出し元が、呼び出しの結果を自身の永続ストアにコミットした。このジャーナルが保持している
   * ペイロードを破棄する。忘れてよいのは確定済み（settled）の呼び出しだけで（実行中の呼び出しの
   * ペイロードはまだ呼び出し元のものではない）、acknowledge 済みの呼び出しは acknowledge 済みのまま。
   * その後、同じ参照での `execute` はもはやエントリと一致しないため、再送は ID 衝突として拒否される。
   */
  acknowledge(
    reference: ManagedToolReference,
  ): ManagedToolInvocationView | null {
    const entry = this.entries.get(reference.callId);
    if (entry && entry.version !== 2) {
      throw new ManagedToolConflictError('Managed Runtime protocol conflicts.');
    }
    if (!entry || !sameReference(entry.reference, reference)) {
      return null;
    }
    if (entry.state !== 'settled') {
      if (entry.state === 'acknowledged') return view(entry);
      throw new ManagedToolConflictError(
        'Managed Runtime tool call has not settled.',
      );
    }
    entry.input = undefined;
    entry.inputJson = undefined;
    entry.result = undefined;
    entry.measurements = undefined;
    entry.state = 'acknowledged';
    entry.lastSequence += 1;
    return view(entry);
  }

  // 【補足】Worker の終了処理。新規受付を止め（closing）、MCP/Hook を閉じ、実行中の呼び出しを abort し、
  // 開始中の処理・実行中の promise・バックグラウンド Shell・Monitor の停止をすべて待つ
  // （Promise.allSettled なので一部が失敗しても全体は待ち切る）。台帳があれば残ったプロセスグループを掃除する。
  async close(): Promise<void> {
    this.closing = true;
    await Promise.all([this.mcp?.close(), this.hooks?.close()]);
    for (const entry of this.entries.values()) {
      if (entry.state === 'executing' || entry.state === 'cancel_requested') {
        entry.controller.abort();
      }
    }
    await Promise.allSettled([
      ...this.pendingStarts,
      ...[...this.entries.values()].flatMap((entry) =>
        entry.promise ? [entry.promise] : [],
      ),
      this.provider?.close(),
      this.backgroundRegistry.stopAll(5_000),
      this.monitorRegistry.stopAll(5_000),
    ]);
    if (this.options.ledger) {
      // Leave nothing behind: what a call's own cancellation did not stop,
      // SIGKILL does, and only a proven-empty ledger is deleted. An unproven
      // group keeps the ledger truth on disk for the host's sweep to judge —
      // and a bookkeeping filesystem failure keeps it too, contained, never
      // a reason to make the shutdown itself reject.
      //
      // 日本語
      // 何も残さない。呼び出し自身の取り消しで止まらなかったものは SIGKILL で止め、空であることが証明された
      // 台帳だけを削除する。証明できないプロセスグループは、ホストのスイープ（sweep）が判断できるよう台帳の
      // 事実をディスクに残す。台帳管理のファイルシステム障害でも同様に残し、その影響は閉じ込め、
      // シャットダウン自体を reject させる理由にはしない。
      try {
        const remaining = await this.options.ledger.killOutstanding();
        if (remaining.length === 0) {
          this.options.ledger.complete();
        } else {
          debugLogger.warn(
            `Managed Runtime worker could not prove ${
              remaining.length
            } Shell process group(s) stopped: ${remaining
              .map((group) => group.pgid)
              .join(', ')}`,
          );
        }
      } catch (error) {
        debugLogger.warn(
          `Managed Runtime worker could not sweep its ledger on close: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }

  async retireSsh(retirementId: string): Promise<void> {
    this.sealAdmission(retirementId);
    const ledger = this.options.ledger;
    if (
      !ledger ||
      ledger.hasIntegrityFailure ||
      this.ledgerIntegrityFailed ||
      this.historyControlOutcomeUnknown
    )
      throw new ManagedToolUnavailableError(
        'Runtime ledger integrity is unverified.',
      );
    if (
      this.pendingStarts.size > 0 ||
      this.historyControls.size > 0 ||
      this.providerWasUsed ||
      (!this.extensionLifecycle &&
        (this.mcpCalls.size > 0 ||
          this.mcp?.getDrainInspection().hasActivity ||
          this.hooks?.getDrainInspection().hasActivity)) ||
      (this.extensionLifecycle &&
        (this.mcp?.hasUnsettledExtensionOperations() ||
          this.hooks?.hasUnsettledExtensionOperations())) ||
      [...this.entries.values()].some((entry) =>
        entry.version === 3
          ? entry.state !== 'settled' ||
            (!entry.capturePublisher?.retiresOnDrainProof &&
              entry.acknowledgement?.deliveryStatus !== 'committed')
          : entry.state !== 'acknowledged',
      )
    ) {
      throw new ManagedToolUnavailableError(
        'Original Runtime work is not settled and acknowledged.',
      );
    }
    await Promise.all([
      this.mcp?.close(),
      this.hooks?.close(),
      this.provider?.close(),
      this.backgroundRegistry.stopAll(5_000),
      this.monitorRegistry.stopAll(5_000),
    ]);
    await this.extensionLifecycle?.drain();
    const remaining = await ledger.killOutstanding();
    if (
      ledger.hasIntegrityFailure ||
      this.ledgerIntegrityFailed ||
      remaining.length > 0 ||
      !ledger.complete()
    )
      throw new ManagedToolUnavailableError(
        'Original Shell process groups are not proven stopped.',
      );
    this.closing = true;
  }

  /**
   * Ordered close of one Session's background Shells and Monitor watches,
   * bounded per drain. The activation release gate calls this before
   * refusing, so a close that can prove its stops never wedges on holds
   * that ended.
   *
   * 日本語
   * 1 つの Session のバックグラウンド Shell と Monitor 監視を、排出ごとに時間制限付きで順序立てて閉じる。
   * アクティベーション解放ゲートが拒否する前にこれを呼ぶので、停止を証明できる close が、既に終わった
   * 保持のせいで行き詰まることはない。
   */
  async stopBackgroundSession(sessionId: string): Promise<void> {
    await Promise.all([
      this.backgroundRegistry.stopSession(sessionId, 5_000),
      this.monitorRegistry.stopSession(sessionId, 5_000),
    ]);
  }

  // 【補足】開始中の非同期処理を pendingStarts に登録し、完了（成功/失敗）時に取り除く。
  // 排出状況の報告や retireSsh() が「開始途中の処理が残っていないか」を判定するのに使う。
  private trackStart<T>(action: () => Promise<T>): Promise<T> {
    if (this.closing) {
      return Promise.reject(
        new ManagedToolUnavailableError('Managed Runtime worker is closing.'),
      );
    }
    const pending = action();
    this.pendingStarts.add(pending);
    void pending.then(
      () => this.pendingStarts.delete(pending),
      () => {
        this.startFailureObserved = true;
        this.pendingStarts.delete(pending);
      },
    );
    return pending;
  }

  private assertAdmissionOpen(): void {
    if (!this.isAdmissionOpen)
      throw new ManagedToolUnavailableError(
        'Managed Runtime admission is sealed.',
      );
  }

  private static isCancelRequested(entry: JournalEntry): boolean {
    // Read across a method boundary: cancel() can move the entry to
    // cancel_requested while this invocation is parked in the tool.
    //
    // 日本語
    // メソッドの境界をまたいで読む。この呼び出しがツール内で待機している間に、cancel() がエントリを
    // cancel_requested に移すことがある。
    return entry.state === 'cancel_requested';
  }

  // 【補足】1 回のツール呼び出しを実際に実行する中心処理。
  // 1. ファイル系ツール: file_path を Session ディレクトリ基準で解決し、realpath による境界判定と
  //    兄弟 Session の所有判定を行う（境界外なら固定メッセージのエラー）。
  // 2. glob: パターンと検索パスを検証し、検索結果も境界内かを確認したうえで相対パスに書き換える。
  // 3. Shell/ゲート: 台帳があればプロセスグループ（pgid）を記録し、取り消し時や SSH では停止を証明する。
  // 4. 結果を toPayload() で ManagedToolResultPayload に変換し、計測値を記録して settled にする。
  //    1 MiB を超える応答はエラー結果に置き換える。結果を証明できない場合は unknown にする。
  private async run(
    entry: JournalEntry,
    tool: AnyDeclarativeTool,
    tools: ManagedToolSet,
    directory?: string,
  ): Promise<void> {
    const { sessionId } = tools;
    entry.state = 'executing';
    entry.lastSequence += 1;
    let payload: ManagedToolResultPayload;
    /** The Shell's process-group leader, when this call is one with a ledger. */
    // この呼び出しが台帳付きの Shell である場合の、Shell のプロセスグループリーダー（pgid）。
    let shellPgid: number | undefined;
    let invocationStarted = false;
    let executionStartedAt: number | undefined;
    let executionDurationMs: number | null = null;
    let fileMeasurement: ManagedFileMeasurement | null = null;
    let nativeFileSucceeded = false;
    let physicalOutcome:
      | ManagedToolMeasurements['executionOutcome']
      | undefined;
    try {
      // Runs start only from a fresh journal entry, which still carries its
      // input; only an acknowledged entry loses it, and nothing runs that.
      //
      // 日本語
      // 実行は新しいジャーナルエントリからしか始まらず、それはまだ入力を保持している。入力を失うのは
      // acknowledge 済みのエントリだけで、それが実行されることはない。
      const params = structuredClone(entry.input!);
      delete params['managedExtension'];
      let fileInvocation: AnyToolInvocation | undefined;
      if (
        directory &&
        entry.toolName !== ShellTool.Name &&
        // Glob declares no `file_path`, so a stray one — schema confusion with
        // the file tools that share the turn, or a hook that stamps the key on
        // every call it sees — must not refuse the search: the tool never reads
        // it, and glob's own pattern/output containment below covers every path
        // it does consume.
        //
        // 日本語
        // Glob は `file_path` を宣言しないので、紛れ込んだもの（同じターンのファイルツールとのスキーマ混同や、
        // 見たすべての呼び出しにそのキーを付ける Hook など）で検索を拒否してはならない。ツールはそれを
        // 読まず、Glob が実際に使うパスはすべて下の pattern/出力の閉じ込め処理が対象にする。
        entry.toolName !== GlobTool.Name &&
        typeof params['file_path'] === 'string'
      ) {
        // Only a relative input needs resolving, and `path.resolve` hands an
        // absolute one back unchanged — so the containment below judges every
        // spelling a producer can send, not just the Harness's normalized one.
        //
        // 日本語
        // 解決が必要なのは相対パスの入力だけで、`path.resolve` は絶対パスをそのまま返す。そのため下の
        // 閉じ込め判定は、Harness の正規化済みの表記だけでなく、生産者が送り得るあらゆる表記を判定する。
        params['file_path'] = path.resolve(
          directory,
          params['file_path'].trim(),
        );
        // Validation unescapes file_path. Check and record the path this
        // invocation consumes without applying that normalization twice.
        // Validation mutates `params` before it can fail, and the tool's own
        // text quotes the resolved host path — so a build failure is held
        // until the boundary below has answered: an out-of-boundary target
        // must get the sanitized refusal, not the tool's diagnosis of it.
        //
        // 日本語
        // 検証処理は file_path のエスケープを解除する。この呼び出しが実際に使うパスを、その正規化を二重に
        // 適用せずに確認・記録する。検証は失敗し得る前に `params` を書き換え、ツール自身のメッセージは解決済みの
        // ホストパスを引用する。そのため build の失敗は下の境界判定が答えるまで保留する。境界外の対象には、
        // ツールによる診断ではなく、サニタイズされた拒否メッセージを返さなければならない。
        let buildError: unknown;
        try {
          fileInvocation = sessionIdContext.run(sessionId, () =>
            tool.build(params),
          );
        } catch (error) {
          buildError = error;
        }
        // The glob admission makes an in-context symlink enumerable, so the
        // lexical resolve is no longer sufficient: realpath the result and
        // refuse anything that lands outside the boundary. A create's leaf
        // does not exist yet, so resolve the deepest ancestor that does —
        // a genuinely absent path stays lexical and keeps the tool's own
        // not-found answer rather than a traversal accusation.
        // Retained storage owns no-follow admission through the original
        // root descriptor; ambient realpaths cannot authenticate that root.
        //
        // 日本語
        // Glob の受付は文脈内のシンボリックリンクを列挙可能にするので、字句的な resolve だけでは不十分。
        // 結果を realpath で解決し、境界外に着地するものは拒否する。新規作成の末端はまだ存在しないので、
        // 存在する最も深い祖先を解決する。本当に存在しないパスは字句的なまま残り、パストラバーサルとして
        // 咎められるのではなくツール自身の not-found 応答になる。
        // 保持ストレージ（retained storage）は元のルートのディスクリプタを通じてシンボリックリンクを辿らない
        // 受付を自前で行う。周囲の realpath ではそのルートを認証できない。
        const realTarget = tools.retainedFileHistory
          ? (params['file_path'] as string)
          : await realpathDeepestExisting(params['file_path'] as string);
        const realDirectory = tools.retainedFileHistory
          ? directory
          : await realpathDeepestExisting(directory);
        const relative = path.relative(realDirectory, realTarget);
        let outOfBoundary = false;
        if (
          relative === '..' ||
          relative.startsWith(`..${path.sep}`) ||
          path.isAbsolute(relative)
        ) {
          // The boundary is the Session directory only when the target lands
          // in ANOTHER installed Session's directory; anywhere else inside
          // the mount — a linked dependency's real location — stays
          // reachable, the behavior /1 Sessions had before containment.
          //
          // 日本語
          // 境界が Session ディレクトリになるのは、対象が「別の」インストール済み Session のディレクトリに
          // 着地する場合だけ。マウント内のそれ以外の場所（リンクされた依存関係の実体の場所など）は、
          // 閉じ込め導入前に /1 Session が持っていた挙動のとおり到達可能なままとする。
          const workspaceRoot = tools.workspaceRoot;
          outOfBoundary =
            tools.retainedFileHistory !== undefined ||
            workspaceRoot === undefined ||
            escapesSession(
              path.relative(
                await realpathDeepestExisting(workspaceRoot),
                realTarget,
              ),
            );
        }
        outOfBoundary ||= Boolean(
          await this.ownsAnotherSessionDir?.(
            tools.sessionId,
            realTarget,
            realDirectory,
          ),
        );
        if (outOfBoundary) {
          // A non-escaping target is judged too: a Session bound at the
          // mount root holds no private directory, so even a target spelled
          // inside it can belong to a sibling. The callback answers false
          // for any other caller's own-directory target before consulting a
          // single binding.
          //
          // 日本語
          // 境界から出ない対象も判定する。マウントルートに束縛された Session は私的なディレクトリを持たない
          // ので、その内側と表記された対象でも兄弟のものであり得る。このコールバックは、他の呼び出し元の
          // 自ディレクトリ内の対象に対しては、束縛を 1 つも参照する前に false を返す。
          throw new Error(
            `Path '${entry.input!['file_path'] as string}' is not within the Session working directory.`,
          );
        }
        if (buildError !== undefined) throw buildError;
      }
      if (entry.toolName === GlobTool.Name) {
        // Glob's own validation admits external paths, so the executor pins
        // the search to the Session's installed context: the workspace-wide
        // includeDirectories would otherwise reach sibling Sessions' files.
        //
        // 日本語
        // Glob 自身の検証は外部パスを受け入れてしまうので、executor が検索を Session のインストール済み
        // コンテキストに固定する。そうしないと、ワークスペース全体の includeDirectories が兄弟 Session の
        // ファイルに届いてしまう。
        const root = tools.directory;
        if (root === undefined)
          throw new ManagedToolUnavailableError(
            'Managed context directory is unavailable.',
          );
        // `pattern` is a second search root, and glob searches every brace
        // alternative: the same check as the harness refuses absolute/`..`
        // shapes and patterns too large to search before anything expands
        // them. The walk is contained regardless (`containmentRoot`).
        //
        // 日本語
        // `pattern` は 2 つ目の検索ルートであり、glob はブレース展開のすべての候補を検索する。Harness と
        // 同じ検査で、絶対パスや `..` の形、検索するには大きすぎるパターンを、何かが展開する前に拒否する。
        // いずれにせよ走査自体は閉じ込められている（`containmentRoot`）。
        const pattern =
          typeof params['pattern'] === 'string' ? params['pattern'] : '';
        const check = checkHostedGlobPattern(pattern);
        if (check === 'too-complex') throw new Error(HOSTED_GLOB_TOO_COMPLEX);
        if (check === 'escapes') {
          throw new Error(
            'Glob pattern must stay within the Session working directory.',
          );
        }
        // Validation unescapes `path`, and `unescapePath` is not idempotent
        // for a real name that contains a backslash — so build first and
        // certify the spelling the walk consumes, exactly as the file arm
        // above does. Re-normalizing here instead would judge one string and
        // search another. A build failure is held for the same reason the
        // file arm holds one.
        //
        // 日本語
        // 検証は `path` のエスケープを解除し、`unescapePath` はバックスラッシュを含む実在の名前に対して
        // 冪等ではない。そのため先に build し、走査が実際に使う表記を検証する（上のファイル系の分岐と同じ）。
        // ここで再正規化すると、判定する文字列と検索する文字列が別物になってしまう。build の失敗は
        // ファイル系の分岐と同じ理由で保留する。
        let globBuildError: unknown;
        try {
          fileInvocation = sessionIdContext.run(sessionId, () =>
            tool.build(params),
          );
        } catch (error) {
          globBuildError = error;
        }
        const requested =
          typeof params['path'] === 'string' ? params['path'].trim() : '';
        const resolved =
          requested === '' || requested === '.'
            ? root
            : path.resolve(root, requested);
        // Containment compares realpaths: a lexical compare cannot see a
        // symlink inside the Session context that leaves it.
        //
        // 日本語
        // 閉じ込め判定は realpath 同士で比較する。字句的な比較では、Session コンテキスト内から外へ出る
        // シンボリックリンクを検出できない。
        const realRoot = await realpathDeepestExisting(root);
        const realResolved = await realpathDeepestExisting(resolved);
        // The ownership arm belongs on the input as well as the output. A
        // Session bound at the mount root holds the whole mount as its
        // containment root, so the escape test alone admits a search over a
        // sibling's private estate and answers, per pattern, whether that
        // sibling holds a match — while the same caller's `read_file` of the
        // path is refused.
        //
        // 日本語
        // 所有権の判定は出力だけでなく入力にも必要。マウントルートに束縛された Session はマウント全体を
        // 閉じ込めルートとして持つので、脱出判定だけでは兄弟の私的領域の検索を許してしまい、パターンごとに
        // その兄弟にマッチがあるかを答えてしまう（同じ呼び出し元の `read_file` ではそのパスは拒否されるのに）。
        if (
          escapesSession(path.relative(realRoot, realResolved)) ||
          (await this.ownsAnotherSessionDir?.(
            tools.sessionId,
            realResolved,
            realRoot,
          ))
        ) {
          throw new Error(
            `Path '${requested}' is not within the Session working directory.`,
          );
        }
        if (globBuildError !== undefined) throw globBuildError;
        params['path'] = resolved;
      }
      if (
        entry.toolName === ShellTool.Name &&
        typeof params['directory'] === 'string' &&
        params['directory'] !== '' &&
        !tools.admitsDirectory(params['directory'])
      ) {
        throw new Error(
          `Directory '${params['directory']}' is not within any of the registered workspace directories.`,
        );
      }
      const invoke = async () => {
        try {
          this.assertAdmissionOpen();
          return await sessionIdContext.run(sessionId, () => {
            const invocation = fileInvocation ?? tool.build(params);
            invocationStarted = true;
            if (entry.measure) executionStartedAt = performance.now();
            if (entry.toolName === ShellTool.Name && tools.runShell)
              return tools.runShell(
                params,
                entry.controller.signal,
                entry.captureSink,
              );
            const ledger = this.options.ledger;
            const trackGroup = (pid: number) => {
              if (!ledger) return;
              // Before any settle step of this call can run, the group is
              // durable for the host's sweeps: the pid leads the group.
              //
              // 日本語
              // この呼び出しの確定処理が走る前に、プロセスグループをホストのスイープ用に永続化しておく。
              // pid がグループのリーダー（pgid）である。
              shellPgid = pid;
              try {
                ledger.addGroup({
                  pgid: pid,
                  callId: entry.reference.callId,
                  startedAt: Date.now(),
                });
              } catch (error) {
                this.ledgerIntegrityFailed = true;
                // A group that could not get into the ledger must not
                // outlive the failure: stop it first, then let the call
                // fail loudly instead of settling an outcome nothing
                // recorded.
                //
                // 日本語
                // 台帳に記録できなかったプロセスグループを、失敗後も生かしておいてはならない。まず停止させ、
                // 何も記録されていない結果を確定させるのではなく、呼び出しを明示的に失敗させる。
                signalProcessGroup(pid, 'SIGKILL');
                void ledger.waitForGroupExit(pid, CLOSE_SWEEP_TIMEOUT_MS);
                throw error;
              }
            };
            if (
              entry.toolName === ShellTool.Name &&
              (ledger || entry.captureSink)
            ) {
              return (invocation as ShellToolInvocation).execute(
                entry.controller.signal,
                undefined,
                undefined,
                trackGroup,
                undefined,
                undefined,
                entry.captureSink,
              );
            }
            // A gate probe's command is a Shell's too: the same group
            // tracking stops what it leaves behind.
            //
            // 日本語
            // ゲートプローブのコマンドも Shell のコマンドである。同じグループ追跡で、残したものを止める。
            if (entry.toolName === ManagedAutomationGateTool.Name && ledger) {
              return (
                invocation as unknown as ManagedAutomationGateExecution
              ).execute(
                entry.controller.signal,
                undefined,
                undefined,
                trackGroup,
              );
            }
            return invocation.execute(entry.controller.signal);
          });
        } finally {
          if (executionStartedAt !== undefined)
            executionDurationMs = Math.max(
              0,
              Math.floor(performance.now() - executionStartedAt),
            );
        }
      };
      const registeredHistory =
        tools.extensionAssets === true &&
        [ReadFileTool.Name, GlobTool.Name].includes(entry.toolName)
          ? undefined
          : this.fileHistories.get(entry.reference.sessionId);
      const history = tools.fileHistory ?? registeredHistory;
      const mutating = [WriteFileTool.Name, EditTool.Name].includes(
        entry.toolName,
      );
      if (
        (history &&
          (history.directory !== tools.directory ||
            (tools.fileHistory &&
              history.ownerSessionId !== entry.reference.sessionId) ||
            (registeredHistory && registeredHistory !== history))) ||
        (mutating && tools.retainedFileHistory && !tools.fileHistory)
      )
        throw new ManagedToolConflictError('File history binding conflicts.');
      let result: ToolResult;
      if (history && mutating) {
        let outcome: { result: ToolResult } | { error: unknown };
        let invoked = false;
        try {
          const file = path
            .relative(history.directory, params['file_path'] as string)
            .split(path.sep)
            .join('/');
          outcome = await history.execute(file, async () => {
            invoked = true;
            try {
              return { result: await invoke() };
            } catch (error) {
              return { error };
            }
          });
        } catch (error) {
          if (!invoked) throw error;
          // A post-execution history failure cannot prove the file outcome.
          // 実行後の履歴（file history）の失敗では、ファイル操作の結果を証明できない。
          entry.state = 'unknown';
          entry.lastSequence++;
          return;
        }
        if ('error' in outcome) throw outcome.error;
        result = outcome.result;
      } else {
        result = await invoke();
      }
      physicalOutcome = ManagedToolExecutor.isCancelRequested(entry)
        ? 'cancelled'
        : result.error
          ? 'error'
          : 'success';
      if (
        entry.toolName === ShellTool.Name &&
        isShellResultDisplay(result.returnDisplay)
      ) {
        const outcome = result.returnDisplay.outcome;
        physicalOutcome =
          outcome === 'completed'
            ? 'success'
            : outcome === 'cancelled'
              ? 'cancelled'
              : 'error';
      }
      nativeFileSucceeded =
        !result.error &&
        [ReadFileTool.Name, WriteFileTool.Name, EditTool.Name].includes(
          entry.toolName,
        );
      if (entry.measure && nativeFileSucceeded) {
        if (entry.toolName === ReadFileTool.Name)
          fileMeasurement = {
            operation: 'read',
            status: 'measured',
            modelLinesAdded: null,
            modelLinesRemoved: null,
            appliedLinesAdded: null,
            appliedLinesRemoved: null,
          };
        if ([WriteFileTool.Name, EditTool.Name].includes(entry.toolName)) {
          const display = result.returnDisplay;
          const diff =
            display &&
            typeof display === 'object' &&
            'originalContent' in display &&
            'newContent' in display &&
            'diffStat' in display
              ? display
              : undefined;
          const applied =
            diff &&
            !diff.originalContentTruncated &&
            !diff.newContentTruncated &&
            typeof diff.newContent === 'string' &&
            (typeof diff.originalContent === 'string' ||
              diff.originalContent === null)
              ? getDiffStat(
                  '',
                  diff.originalContent ?? '',
                  diff.newContent,
                  diff.newContent,
                )
              : undefined;
          fileMeasurement = {
            operation: entry.toolName === EditTool.Name ? 'edit' : 'write',
            status: applied
              ? applied.model_added_lines === 0 &&
                applied.model_removed_lines === 0
                ? 'unchanged'
                : 'measured'
              : 'unmeasured',
            modelLinesAdded: diff?.diffStat?.model_added_lines ?? null,
            modelLinesRemoved: diff?.diffStat?.model_removed_lines ?? null,
            appliedLinesAdded: applied?.model_added_lines ?? null,
            appliedLinesRemoved: applied?.model_removed_lines ?? null,
          };
        }
      }
      if (entry.toolName === GlobTool.Name) {
        const root = tools.directory;
        if (root === undefined)
          throw new ManagedToolUnavailableError(
            'Managed context directory is unavailable.',
          );
        // Contain the OUTPUT, over glob's full collected set — not the
        // display slice: the header's count certifies every collected hit,
        // and a Session's own recent files systematically fill the slice,
        // so containing only `resultFilePaths` would certify a count drawn
        // from outside the boundary. Each hit is judged by its lexical path
        // plus its parent's realpath: realpathing the hit itself would
        // punish an ordinary outward symlink that is merely listed, while
        // the parent arm still refuses a file reached *through* a
        // symlinked directory.
        //
        // 日本語
        // 表示用のスライスではなく、glob が収集した全件に対して「出力」を閉じ込め判定する。ヘッダーの件数は
        // 収集したすべてのヒットを保証するものであり、Session 自身の最近のファイルが表示スライスを
        // 系統的に埋めるため、`resultFilePaths` だけを判定すると境界外から数えた件数を保証してしまう。
        // 各ヒットは字句的なパスと親ディレクトリの realpath で判定する。ヒット自体を realpath で解決すると、
        // 単に列挙されただけの普通の外向きシンボリックリンクまで罰することになる。一方、親の判定によって
        // シンボリックリンクのディレクトリ「経由で」到達したファイルは引き続き拒否される。
        const resultPaths =
          (result as { collectedFilePaths?: unknown }).collectedFilePaths ??
          (result as { resultFilePaths?: unknown }).resultFilePaths;
        if (Array.isArray(resultPaths)) {
          const realRoot = await realpathDeepestExisting(root);
          for (const hit of resultPaths) {
            if (typeof hit !== 'string') continue;
            const effective = path.join(
              await realpathDeepestExisting(path.dirname(hit)),
              path.basename(hit),
            );
            const relative = path.relative(realRoot, effective);
            if (
              escapesSession(relative) ||
              (await this.ownsAnotherSessionDir?.(
                tools.sessionId,
                effective,
                realRoot,
              ))
            ) {
              // The sibling-ownership arm carries the same message: it names
              // no hit, and a root-bound caller's effective boundary excludes
              // sibling estates even though they sit inside its own root.
              //
              // 日本語
              // 兄弟の所有権の判定も同じメッセージにする。ヒットを名指しせず、ルートに束縛された呼び出し元の
              // 実効的な境界は、自分のルート内にある兄弟の領域を除外する。
              throw new Error(
                'Glob results must stay within the Session working directory.',
              );
            }
          }
        }
        result = relativizeGlobResult(result, root);
      }
      // #15076: core turns a `todo_write` filesystem failure into a
      // success-shaped result whose text embeds the absolute runtime path,
      // which sits outside the Workspace the glob rewrite anchors on. Scrub
      // the runtime root itself before the result is durably committed.
      //
      // 日本語
      // #15076: core は `todo_write` のファイルシステム障害を、Runtime の絶対パスを本文に含む成功形の結果に
      // 変換する。そのパスは glob の書き換えが基準とする Workspace の外にある。結果が永続的にコミット
      // される前に、Runtime ルート自体を除去する。
      if (entry.toolName === TodoWriteTool.Name) {
        result = relativizeRuntimeResult(result);
      }
      payload = toPayload(result, ManagedToolExecutor.isCancelRequested(entry));
    } catch (error) {
      if (error instanceof ManagedExtensionExecutionUnknownError) {
        entry.state = 'unknown';
        entry.lastSequence++;
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      payload = {
        executionStatus:
          !invocationStarted &&
          this.isAdmissionSealed &&
          error instanceof ManagedToolUnavailableError
            ? 'not_started'
            : ManagedToolExecutor.isCancelRequested(entry)
              ? 'cancelled'
              : 'error',
        responseParts: [],
        error: {
          // A refused or failed glob reaches the model and the durable record
          // the same way its results do, so it is rewritten the same way. A
          // `todo_write` that throws carries the same runtime-root text.
          //
          // 日本語
          // 拒否・失敗した glob も結果と同じ経路でモデルと永続記録に届くので、同じように書き換える。
          // 例外を投げた `todo_write` も同じ Runtime ルートのテキストを含む。
          message:
            entry.toolName === GlobTool.Name && tools.directory !== undefined
              ? relativizeGlobText(message, tools.directory)
              : entry.toolName === TodoWriteTool.Name
                ? relativizeRuntimeText(message)
                : message,
        },
      };
    }
    if (entry.measure)
      entry.measurements = {
        protocol: 'managed-tool-measurements/1',
        executionDurationMs,
        executionOutcome: nativeFileSucceeded
          ? 'success'
          : !invocationStarted
            ? 'not_started'
            : (physicalOutcome ?? payload.executionStatus),
        file: fileMeasurement,
      };
    if (
      shellPgid !== undefined &&
      (entry.controller.signal.aborted || this.options.sshForegroundOnly) &&
      this.options.ledger
    ) {
      // SSH foreground completion also owns children left in this group by
      // an exited leader. Prove this call's group gone before settlement can
      // release Workspace ownership; failure keeps the outcome unknown.
      //
      // 日本語
      // SSH のフォアグラウンド完了は、終了したリーダーがこのグループに残した子プロセスも所有する。
      // 確定によって Workspace の所有権を解放できるようになる前に、この呼び出しのグループが消えたことを
      // 証明する。失敗した場合、結果は unknown のままとする。
      let state: ProcessLiveness = 'denied';
      try {
        const budget =
          this.options.groupEvidenceTimeoutMs ?? GROUP_EXIT_EVIDENCE_TIMEOUT_MS;
        state = this.options.sshForegroundOnly
          ? await this.options.ledger.stopGroup(shellPgid, budget)
          : await this.options.ledger.waitForGroupExit(shellPgid, budget);
      } catch (error) {
        debugLogger.warn(
          `Managed Runtime group-exit evidence failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      if (
        state !== 'gone' ||
        (this.options.sshForegroundOnly &&
          (this.options.ledger.hasIntegrityFailure ||
            this.ledgerIntegrityFailed))
      ) {
        if (this.options.sshForegroundOnly) this.ledgerIntegrityFailed = true;
        entry.state = 'unknown';
        entry.lastSequence++;
        return;
      }
    }
    if (entry.version === 3) {
      try {
        entry.v3Result = await entry.captureSink!.finalize(
          payload.executionStatus,
          payload.responseParts,
          payload.error,
        );
        if (
          Buffer.byteLength(
            JSON.stringify({
              protocolVersion: 3,
              toolResult: MANAGED_TOOL_RESULT_PROTOCOL,
              state: 'settled',
              lastSequence: entry.lastSequence + 1,
              result: entry.v3Result,
            }),
          ) > MANAGED_RUNTIME_TOOL_RESULT_BODY_LIMIT_BYTES
        ) {
          entry.v3Result = {
            ...entry.v3Result,
            responseParts: [],
            error: { message: 'Managed Runtime tool preview exceeds 1 MiB.' },
          };
        }
        if (entry.v3Result.capture) {
          if (entry.capturePublisher!.finish) {
            await entry.capturePublisher!.finish(
              entry.captureSink!.identity,
              entry.v3Result,
            );
          } else if (entry.capturePublisher!.accept) {
            const receipt = await entry.capturePublisher!.accept(
              entry.captureSink!.identity,
              entry.v3Result,
            );
            entry.v3Result = {
              ...entry.v3Result,
              capture: {
                ...entry.v3Result.capture,
                deliveryStatus: receipt.deliveryStatus,
              },
            };
            entry.acknowledgement = {
              executionCallId: receipt.executionCallId,
              manifest: receipt.manifest,
              deliveryStatus: receipt.deliveryStatus,
              historyRevision: receipt.historyRevision,
            };
          }
        }
      } catch {
        entry.state = 'unknown';
        entry.lastSequence++;
        return;
      }
      entry.state = 'settled';
      entry.lastSequence++;
      return;
    }
    entry.result = payload;
    entry.state = 'settled';
    entry.lastSequence += 1;
    // Status is the largest envelope because it also carries the sequence.
    // status は sequence も含むため最大のエンベロープになる（そのサイズで上限を判定する）。
    if (
      Buffer.byteLength(
        JSON.stringify({ protocolVersion: 2, ...view(entry) }),
      ) > MANAGED_RUNTIME_TOOL_RESULT_BODY_LIMIT_BYTES
    ) {
      entry.result = {
        executionStatus:
          payload.executionStatus === 'cancelled' ? 'cancelled' : 'error',
        responseParts: [],
        error: { message: 'Managed Runtime tool result exceeds 1 MiB.' },
      };
    }
  }
}

function backgroundEnv(sessionId: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    // The session context every managed command in this Runtime receives,
    // resolved for this call's session: the worker serves many, no session
    // context runs on the v3 path, and the process-global slot only ever
    // reflects the first session created in this process.
    //
    // 日本語
    // この Runtime のすべての管理コマンドが受け取る Session コンテキスト（環境変数）を、この呼び出しの
    // Session について解決したもの。Worker は多数の Session を扱い、v3 の経路では Session コンテキストが
    // 実行されておらず、プロセス全体のスロットはこのプロセスで最初に作られた Session しか反映しない。
    ...sessionIdContext.run(sessionId, getShellContextEnvVars),
  };
  for (const key of [
    'PATH',
    'HOME',
    'LANG',
    'LC_ALL',
    'TMPDIR',
    'USER',
    'SHELL',
  ]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function mcpView(view: ManagedMcpOperationView): ManagedToolInvocationView {
  return {
    state:
      view.state === 'running'
        ? 'executing'
        : view.state === 'outcome_unknown'
          ? 'unknown'
          : 'settled',
    lastSequence: view.state === 'running' ? 1 : 2,
    ...(view.state === 'settled' ? { result: mcpPayload(view) } : {}),
  };
}

function mcpPayload(view: ManagedMcpOperationView): ManagedToolResultPayload {
  const response = view.response;
  return {
    executionStatus: view.error
      ? ['managed_mcp_remote_error', 'managed_mcp_output_limit'].includes(
          view.error.code,
        )
        ? 'error'
        : 'not_started'
      : response?.['isError'] === true
        ? 'error'
        : 'success',
    responseParts: response ? [{ text: JSON.stringify(response) }] : [],
    ...(view.error
      ? { error: { type: view.error.code, message: view.error.code } }
      : {}),
  };
}

function v3View(entry: JournalEntry): ManagedToolV3View {
  return {
    state: entry.state,
    lastSequence: entry.lastSequence,
    ...(entry.state === 'settled' ? { result: entry.v3Result } : {}),
  };
}

/**
 * The admitted tools over a configuration whose working directory and
 * workspace are `directory`, as they are when it is built. They run as
 * `sessionId`, whose project directory is registered for their shells.
 *
 * 日本語
 * 作成時点の `directory` を作業ディレクトリかつワークスペースとする設定（Config）上の、受け入れ済み
 * ツール群。ツールは `sessionId` として実行され、そのプロジェクトディレクトリがシェル用に登録される。
 * 【補足】呼び出し元: managed-context-worker.ts、ManagedToolExecutor.forWorkspace()、テスト補助。
 * 承認モードは YOLO（承認なし）なので、パス境界の強制は executor の run() 側で行う。
 */
export function createManagedToolSet(
  directory: string,
  sessionId: string,
  workspaceRoot: string = directory,
): ManagedToolSet {
  const config = new Config({
    sessionId,
    targetDir: directory,
    cwd: directory,
    includeDirectories: [workspaceRoot],
    model: 'managed-runtime-worker',
    debugMode: false,
    usageStatisticsEnabled: false,
    approvalMode: ApprovalMode.YOLO,
    fileCheckpointingEnabled: false,
    // The worker has no conversation history to justify cached read elision.
    // Worker には会話履歴が無いので、キャッシュによる再読み込み省略を正当化できない。
    fileReadCacheDisabled: true,
    // The Worker opts in to its registered `todo_write` tool explicitly.
    // Core defaults this off and the operator-facing path gates
    // registration on it; leaving it at the default while registering the
    // tool would give a managed Session a tool the same setting hides
    // elsewhere.
    //
    // 日本語
    // Worker は登録した `todo_write` ツールを明示的に有効化する。core のデフォルトは無効で、
    // オペレーター向けの経路はこの設定で登録を制御する。デフォルトのままツールを登録すると、同じ設定が
    // 他所では隠しているツールを管理 Session に与えてしまうことになる。
    todoWriteEnabled: true,
    // These tools have no record_artifact and their results carry no artifact
    // metadata to the host. Off, a Shell call also no longer parses its
    // command only to decide on the record_artifact reminder.
    //
    // 日本語
    // これらのツールには record_artifact が無く、結果はホストにアーティファクトのメタデータを運ばない。
    // 無効にしておけば、Shell 呼び出しが record_artifact のリマインダー判定のためだけにコマンドを
    // 解析することもなくなる。
    artifactRecordingSupported: false,
  });
  registerSessionProjectDir(sessionId, config.storage.getProjectDir());
  return {
    sessionId,
    directory,
    workspaceRoot,
    admitsDirectory: (candidate) =>
      config.getWorkspaceContext().isPathWithinWorkspace(candidate),
    tools: new Map(
      [
        new ReadFileTool(config),
        new WriteFileTool(config),
        new EditTool(config),
        new WebFetchTool(config, 'managed'),
        // The walk never leaves the Session, whatever the pattern spells.
        // パターンがどう書かれていても、走査は Session の外に出ない。
        new GlobTool(config, {
          containmentRoot: directory,
          executionTimeoutMs: 5_000,
        }),
        new ShellTool(config),
        new TodoWriteTool(config),
        new ManagedAutomationGateTool(config),
      ].map((tool): [string, AnyDeclarativeTool] => [tool.name, tool]),
    ),
  };
}

async function join(
  entry: JournalEntry,
  reference: ManagedToolReference,
  toolName: string,
  inputJson: string,
): Promise<ManagedToolResultPayload> {
  if (!sameInvocation(entry, reference, toolName, inputJson)) {
    throw new ManagedToolConflictError(
      'Managed Runtime invocation identity conflicts.',
    );
  }
  await entry.promise;
  if (entry.state === 'unknown')
    throw new ManagedMcpToolUnknownError(
      'Managed Runtime tool outcome is unknown.',
    );
  return entry.result!;
}

function view(entry: JournalEntry): ManagedToolInvocationView {
  return {
    state: entry.state,
    lastSequence: entry.lastSequence,
    ...(entry.state === 'settled' ? { result: entry.result } : {}),
  };
}

function sameReference(
  left: ManagedToolReference,
  right: ManagedToolReference,
): boolean {
  return (
    left.sessionId === right.sessionId &&
    left.promptId === right.promptId &&
    left.callId === right.callId &&
    left.argsDigest === right.argsDigest
  );
}

function sameCapture(
  left: LocalShellCaptureRequest['capture'] | undefined,
  right: LocalShellCaptureRequest['capture'],
): boolean {
  return (
    left?.tenantId === right.tenantId &&
    left.sessionId === right.sessionId &&
    left.turnId === right.turnId &&
    left.executionCallId === right.executionCallId &&
    left.bindingGeneration === right.bindingGeneration &&
    left.capturePolicy === right.capturePolicy
  );
}

function sameInvocation(
  entry: JournalEntry,
  reference: ManagedToolReference,
  toolName: string,
  inputJson: string,
): boolean {
  // An acknowledged entry holds no encoded input, so it matches nothing: a
  // repeat of its reference is a conflict, as the design refuses re-dispatch.
  //
  // 日本語
  // acknowledge 済みのエントリはエンコード済み入力を持たないので何にも一致しない。設計が再ディスパッチを
  // 拒否するとおり、その参照の再送は衝突となる。
  return (
    entry.inputJson !== undefined &&
    sameReference(entry.reference, reference) &&
    entry.toolName === toolName &&
    entry.inputJson === inputJson
  );
}

/**
 * Glob results list absolute paths, but a Hosted model must not see the
 * Runtime host's physical layout: every path under the Session's installed
 * context becomes Workspace-relative, and the root itself becomes ".".
 *
 * 日本語
 * Glob の結果は絶対パスを列挙するが、ホストされたモデルに Runtime ホストの物理配置を見せてはならない。
 * Session のインストール済みコンテキスト配下のパスはすべて Workspace 相対になり、ルート自体は "." になる。
 */
export function relativizeGlobText(text: string, directory: string): string {
  return relativizeRootedText(text, path.resolve(directory));
}

/**
 * #15076: strip the Worker's runtime root, which sits outside the Workspace.
 * Core reports a `todo_write` filesystem failure inside a success-shaped
 * result, so the Workspace-rooted glob rewrite cannot reach that path.
 *
 * 日本語
 * #15076: Workspace の外にある Worker の Runtime ルートを除去する。core は `todo_write` のファイル
 * システム障害を成功形の結果の中で報告するため、Workspace 基準の glob 書き換えではそのパスに届かない。
 */
export function relativizeRuntimeText(text: string): string {
  return relativizeRootedText(text, path.resolve(Storage.getRuntimeBaseDir()));
}

/** The runtime root rides both of `todo_write`'s model-facing channels. */
// Runtime ルートは `todo_write` のモデル向けの 2 つのチャネル（llmContent と error.message）の両方に現れる。
function relativizeRuntimeResult(result: ToolResult): ToolResult {
  const next: ToolResult = { ...result };
  if (typeof next.llmContent === 'string') {
    next.llmContent = relativizeRuntimeText(next.llmContent);
  }
  if (typeof next.error?.message === 'string') {
    next.error = {
      ...next.error,
      message: relativizeRuntimeText(next.error.message),
    };
  }
  return next;
}

/** Strip an absolute root from model-facing text, at path-token boundaries. */
// モデル向けテキストから、パストークンの境界にある絶対ルートを取り除く。
function relativizeRootedText(text: string, root: string): string {
  // A Session installed at the filesystem root is its own boundary: every
  // absolute path legitimately starts with it, so there is nothing to strip
  // and a one-character prefix would only eat separators (the echoed pattern
  // included).
  //
  // 日本語
  // ファイルシステムのルートにインストールされた Session は、それ自体が境界である。すべての絶対パスが
  // 正当にそれで始まるので除去するものは無く、1 文字の接頭辞では区切り文字を食べてしまうだけである
  // （エコーされたパターンも含めて）。
  if (root === path.sep) return text;
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  const escape = (value: string) =>
    value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // ponytail: strip the root only where it begins a path token. An unanchored
  // split/join also ate the separators of a nested directory whose name
  // repeats the root, fusing two real paths into one that does not exist.
  //
  // 日本語
  // ponytail: ルートはパストークンの先頭にある場合だけ除去する。アンカー無しの split/join では、
  // ルートと同じ名前を繰り返す入れ子ディレクトリの区切り文字まで食べてしまい、2 つの実在パスを
  // 存在しない 1 つのパスに融合させていた。
  // 【補足】`(?<!...)` は否定後読み（negative lookbehind）。直前が単語文字・`.`・`/`・`\`・`-` でない位置だけに一致する。
  const tokenPrefix = new RegExp(`(?<![\\w./\\\\-])${escape(prefix)}`, 'g');
  // The bare-root rewrite needs the same leading boundary: without it a hit
  // whose text merely ends with the root string is truncated mid-token.
  //
  // 日本語
  // ルートだけの書き換え（"." への置換）にも同じ先頭境界が必要。無いと、テキストがたまたまルート
  // 文字列で終わるだけのヒットがトークンの途中で切り詰められる。
  const bareRoot = new RegExp(
    `(?<![\\w./\\-])${escape(root)}(?![/\\w.-])`,
    'g',
  );
  return text.replace(tokenPrefix, '').replace(bareRoot, '.');
}

/** Both of glob's model-facing channels carry paths, so both are rewritten. */
// glob のモデル向けの 2 つのチャネルはどちらもパスを含むので、両方を書き換える。
function relativizeGlobResult(
  result: ToolResult,
  directory: string,
): ToolResult {
  const next: ToolResult = { ...result };
  if (typeof next.llmContent === 'string') {
    next.llmContent = relativizeGlobText(next.llmContent, directory);
  }
  if (typeof next.error?.message === 'string') {
    next.error = {
      ...next.error,
      message: relativizeGlobText(next.error.message, directory),
    };
  }
  return next;
}

/** The relative-shape test every containment check shares. */
// すべての閉じ込め判定が共有する、相対パスの形のテスト（`..` で始まる・絶対パスなら外に出ている）。
function escapesSession(relative: string): boolean {
  return (
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  );
}

/**
 * A create's leaf does not exist yet, so a bare realpath cannot see a symlink
 * mid-path (`peek/pwned.txt` through `peek -> ../web`): resolve the deepest
 * ancestor that does exist and re-attach the lexical tail below it. A dangling
 * link is resolved to its intended target before any tail is re-attached. A path
 * with no symlink in its ancestry keeps its lexical value, so the tool keeps
 * its own not-found answer rather than being accused as traversal; any
 * non-ENOENT failure to resolve is not something containment may assume away.
 *
 * 日本語
 * 新規作成の末端はまだ存在しないので、単純な realpath では途中のシンボリックリンク（`peek -> ../web`
 * 経由の `peek/pwned.txt`）を検出できない。存在する最も深い祖先を解決し、その下に字句的な残りを付け直す。
 * 壊れたリンク（dangling link）は、残りを付け直す前に本来の参照先へ解決する。祖先にシンボリックリンクの
 * 無いパスは字句的な値のまま残るので、ツールはトラバーサルと咎められることなく自身の not-found 応答を
 * 返せる。ENOENT 以外の解決失敗は、閉じ込め判定が無視してよいものではない（例外にする）。
 * 【補足】呼び出し元: 本ファイルの run()、managed-context-worker.ts、managed-external-storage.ts。
 */
export async function realpathDeepestExisting(
  candidate: string,
): Promise<string> {
  let resolved = candidate;
  const tail: string[] = [];
  try {
    for (;;) {
      try {
        return path.join(await realpath(resolved), ...tail);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
      }
      // A dangling link exists even though realpath cannot resolve its leaf.
      // realpath が末端を解決できなくても、壊れたリンク自体は存在する。
      try {
        if ((await lstat(resolved)).isSymbolicLink()) {
          resolved = path.resolve(
            await realpath(path.dirname(resolved)),
            await readlink(resolved),
          );
          continue;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
      }
      const parent = path.dirname(resolved);
      if (parent === resolved) return path.join(resolved, ...tail);
      tail.unshift(path.basename(resolved));
      resolved = parent;
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    throw new Error(`Path could not be resolved (${code ?? 'unknown error'}).`);
  }
}

// 【補足】core の ToolResult を、HTTP で返す ManagedToolResultPayload に変換する。
// llmContent が文字列なら text パート 1 つに、配列ならそのまま responseParts にする。
function toPayload(
  result: ToolResult,
  cancelRequested: boolean,
): ManagedToolResultPayload {
  const content = result.llmContent;
  const responseParts =
    typeof content === 'string'
      ? [{ type: 'text', text: content }]
      : Array.isArray(content)
        ? content
        : [];
  const toolError = result.error;
  // A cancel the Runtime honored ends the invocation, whether the tool
  // surfaces the abort as an error or as a polite early result.
  //
  // 日本語
  // Runtime が受け入れた取り消しは、ツールが中断をエラーとして返しても、穏当な早期結果として返しても、
  // 呼び出しを終わらせる（cancelled として扱う）。
  if (cancelRequested) {
    return {
      executionStatus: 'cancelled',
      responseParts,
      ...(toolError
        ? {
            error: {
              message: toolError.message,
              ...(toolError.type ? { type: toolError.type } : {}),
            },
          }
        : {}),
    };
  }
  if (toolError) {
    return {
      executionStatus: 'error',
      responseParts,
      error: {
        message: toolError.message,
        ...(toolError.type ? { type: toolError.type } : {}),
      },
    };
  }
  return { executionStatus: 'success', responseParts };
}
