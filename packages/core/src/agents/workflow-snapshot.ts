/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * 終了済みのワークフロー実行を永続化したスナップショットです。WorkflowRunRegistry はメモリ上にあり、CLI プロセスの終了とともに失われます。終了状態に達した時点で <projectDir>/workflows/<runId>.json にスナップショットを書き、再起動後も /workflows に最近の履歴を表示できるようにします。再開用のジャーナルはエージェントごとの結果をキャッシュするもので、スナップショットは実行全体の概要です。
 * @fileoverview Persisted snapshots of completed workflow runs. The
 * `WorkflowRunRegistry` is in-memory and dies with the CLI process; a
 * snapshot written to `<projectDir>/workflows/<runId>.json` on terminal
 * transition lets `/workflows` show a "recent" history that survives a
 * restart. This is independent of the resume journal (which is per-agent,
 * for caching): a snapshot is the whole-run summary.
 */

import {
  isWorkflowSourceRef,
  MAX_WORKFLOW_CALL_TRACES,
  type WorkflowSourceRef,
  type WorkflowCallTrace,
} from './workflow-correlation.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Config } from '../config/config.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { deleteInlineWorkflowScript } from './runtime/workflow-saved.js';
import type { WorkflowMeta } from './runtime/workflow-sandbox.js';
import {
  isActiveWorkflowStatus,
  isWorkflowRunPersistenceActive,
  isTerminalWorkflowStatus,
  type WorkflowDispatchTrace,
  type WorkflowEvent,
  type WorkflowPhaseVisit,
  type WorkflowRunStartMode,
  type WorkflowTask,
  type WorkflowTerminalStatus,
} from './workflow-run-registry.js';
import {
  isWorkflowSizeWarning,
  type WorkflowSizeWarning,
} from './runtime/workflow-size.js';
import {
  buildWorkflowResultPreview,
  isWorkflowResultPreview,
  type WorkflowResultPreview,
} from './workflow-result-preview.js';

const debugLogger = createDebugLogger('WORKFLOW_SNAPSHOT');

/** Cap on snapshots retained on disk; oldest are pruned on write. （ディスクに保持するスナップショットの上限です。書き込み時に古いものから整理します。） */
export const MAX_RETAINED_SNAPSHOTS = 30;

/**
 * A temp file a snapshot write left behind. `atomicWriteFile` renames its
 * temp into place and unlinks it on failure, so one survives only a process
 * that died mid-write. Matched as the exact suffix that function appends to
 * a snapshot name this module wrote, so the sweep below cannot reach a file
 * this module did not create.
 *
 * 日本語
 * スナップショットの書き込みで残った一時ファイルです。atomicWriteFile は一時ファイルを移動し、失敗時に取り除くため、残るのは書き込み中にプロセスが終了した場合だけです。このモジュールが作ったスナップショット名に、その関数が付ける正確な接尾辞で照合します。後続の整理処理は、このモジュールが作っていないファイルを対象にしません。
 */
const SNAPSHOT_TEMP_FILE = /^wf_[0-9a-f]+\.json\.[0-9a-f]+\.tmp$/;

/**
 * How long a snapshot temp file is left alone. Anything younger may belong
 * to a write in flight -- in this process or another CLI sharing the project.
 *
 * 日本語
 * スナップショットの一時ファイルをそのままにしておく時間です。これより新しいものは、このプロセスまたは同じプロジェクトを使う別の CLI が、まだ書き込み中の可能性があります。
 */
const SNAPSHOT_TEMP_GRACE_MS = 60 * 60 * 1000;

/**
 * Characters of serialized `args` a snapshot keeps. A run launched with more
 * records `argsOmitted` instead: the value cannot be carried into a retry,
 * and saying so beats a retry that silently runs without it.
 *
 * 日本語
 * スナップショットが保存する、シリアライズ済み args の文字数です。それを超える引数で起動した実行は、代わりに argsOmitted を記録します。再試行に値を渡せないことを明示し、引数を気付かずに欠いた再試行を防ぎます。
 */
export const MAX_SNAPSHOT_ARGS_CHARS = 256 * 1024;

/** JSON-serializable projection of a terminal workflow run. （終了したワークフロー実行を、JSON にシリアライズできる形に変換したものです。） */
export interface WorkflowSnapshot {
  sourceRef?: WorkflowSourceRef;
  workflowCalls?: WorkflowCallTrace[];
  workflowCallsTruncated?: boolean;
  runId: string;
  /** Tool call that launched the run. Absent on legacy snapshots. （実行を起動したツール呼び出しです。以前のスナップショットにはありません。） */
  toolUseId?: string;
  /** Chat that owns the dispatch transcripts, including project-wide history. （各エージェントの会話記録を所有するチャットです。プロジェクト全体の履歴も含みます。） */
  parentSessionId?: string;
  /** Human-readable fallback when a workflow has no exported meta block. （ワークフローが meta ブロックをエクスポートしていない場合の、人が読める表示名です。） */
  description?: string;
  /** Saved workflow definition name. Absent for inline and legacy runs. （保存済みワークフローの定義名です。インラインで実行した場合や以前の実行にはありません。） */
  workflowName?: string;
  /** Prior run used by retry or rerun. Absent on legacy snapshots. （再試行または再実行に使った以前の実行です。以前のスナップショットにはありません。） */
  sourceRunId?: string;
  /** How this run was started from sourceRunId. （sourceRunId から今回の実行を開始した方法です。） */
  startMode?: WorkflowRunStartMode;
  /**
   * The `args` the run was launched with, so a run can be retried after the
   * process that ran it is gone. Absent when the run had none, when they were
   * too large to keep (then `argsOmitted`), and on older snapshots.
   *
   * 日本語
   * 実行の起動時に渡された args です。元のプロセスの終了後も再試行に使います。元から引数がない場合、大きすぎて保存できない場合（argsOmitted を記録）、以前のスナップショットでは、このフィールドがありません。
   */
  args?: unknown;
  /** The run had `args` this snapshot could not keep. （この実行に、スナップショットでは保存できなかった args があったことを示します。） */
  argsOmitted?: true;
  /**
   * The run's `args` are recorded as they were, `undefined` included. Absent
   * only on a snapshot written before args were kept, where "no `args`
   * field" cannot be told from "the run had none".
   *
   * 日本語
   * undefined を含め、実行の args が元のとおり記録されていることを示します。引数の保存を始める前のスナップショットにだけありません。その場合、args フィールドがないことと、実行に引数がなかったことを区別できません。
   */
  argsRecorded?: true;
  meta: WorkflowMeta | null;
  status: WorkflowTerminalStatus;
  script: string;
  scriptPath?: string;
  phases: string[];
  /** Absent on snapshots written before workflow graph tracing existed. （ワークフローの実行グラフの記録を導入する前のスナップショットにはありません。） */
  phaseVisits?: WorkflowPhaseVisit[];
  /** Absent on snapshots written before workflow graph tracing existed. （ワークフローの実行グラフの記録を導入する前のスナップショットにはありません。） */
  dispatches?: WorkflowDispatchTrace[];
  agentsDispatched: number;
  agentsCompleted: number;
  /** Absent on snapshots written before resume respawns were counted. （再開時の再起動を数える前のスナップショットにはありません。） */
  agentsRespawned?: number;
  /** Absent when the run never crossed a size threshold, and on older snapshots. （実行の規模が一度も閾値を超えなかった場合と、以前のスナップショットにはありません。） */
  sizeWarning?: WorkflowSizeWarning;
  tokensSpent: number;
  tokenBudgetTotal: number | null;
  /** `perPhaseTokens` flattened to `[phaseOrNull, tokens]` pairs. （perPhaseTokens を [phaseOrNull, tokens] の組に展開します。） */
  perPhaseTokens: Array<[string | null, number]>;
  recentLogs: string[];
  /** Absent on snapshots written before runtime event tracing existed. （実行時イベントの記録を導入する前のスナップショットにはありません。） */
  events?: WorkflowEvent[];
  startTime: number;
  endTime?: number;
  result?: unknown;
  /**
   * How a completed run's result read when it settled. `result` is plain
   * JSON and loses Error, Map, Set, and cyclic values; this does not. Absent
   * on runs that did not complete and on older snapshots.
   *
   * 日本語
   * 完了した実行の結果を、完了時の表示にしたものです。result は通常の JSON のため Error、Map、Set、循環する値を失いますが、この表示は保持します。成功して完了しなかった実行や、以前のスナップショットにはありません。
   */
  resultPreview?: WorkflowResultPreview;
  error?: string;
}

/** Project a (terminal) registry entry into a serializable snapshot. （終了済みのレジストリ項目を、シリアライズできるスナップショットへ変換します。） */
export function toSnapshot(task: WorkflowTask): WorkflowSnapshot {
  if (!isTerminalWorkflowStatus(task.status)) {
    throw new Error(`Cannot snapshot active workflow ${task.runId}.`);
  }
  return {
    runId: task.runId,
    ...(task.sourceRef ? { sourceRef: { ...task.sourceRef } } : {}),
    ...(task.workflowCalls
      ? { workflowCalls: task.workflowCalls.map((call) => ({ ...call })) }
      : {}),
    ...(task.workflowCallsTruncated ? { workflowCallsTruncated: true } : {}),
    ...(task.toolUseId ? { toolUseId: task.toolUseId } : {}),
    ...(task.parentSessionId ? { parentSessionId: task.parentSessionId } : {}),
    description: task.description,
    ...(task.workflowName ? { workflowName: task.workflowName } : {}),
    sourceRunId: task.sourceRunId,
    startMode: task.startMode,
    ...snapshotArgs(task.args),
    meta: task.meta,
    status: task.status,
    script: task.script ?? '',
    scriptPath: task.scriptPath,
    phases: [...task.phases],
    phaseVisits: task.phaseVisits.map((visit) => ({ ...visit })),
    dispatches: task.dispatches.map((dispatch) => ({
      ...dispatch,
      dependsOn: [...dispatch.dependsOn],
    })),
    agentsDispatched: task.agentsDispatched,
    agentsCompleted: task.agentsCompleted,
    agentsRespawned: task.agentsRespawned ?? 0,
    ...(task.sizeWarning ? { sizeWarning: { ...task.sizeWarning } } : {}),
    tokensSpent: task.tokensSpent,
    tokenBudgetTotal: task.tokenBudgetTotal,
    perPhaseTokens: Array.from(task.perPhaseTokens.entries()),
    recentLogs: [...task.recentLogs],
    events: task.events.map((event) => ({ ...event })),
    startTime: task.startTime,
    endTime: task.endTime,
    result: safeResult(task.result),
    ...(task.status === 'completed'
      ? { resultPreview: buildWorkflowResultPreview(task.result) }
      : {}),
    error: task.error,
  };
}

/**
 * `args` as a snapshot keeps them: the value when it serializes within
 * {@link MAX_SNAPSHOT_ARGS_CHARS}, otherwise only the fact that there were
 * some.
 *
 * 日本語
 * スナップショットでの args の表現です。シリアライズして MAX_SNAPSHOT_ARGS_CHARS の範囲に収まれば値を保存し、超えれば引数があった事実だけを記録します。
 */
export function snapshotArgs(
  args: unknown,
): Pick<WorkflowSnapshot, 'args' | 'argsOmitted' | 'argsRecorded'> {
  // A run with no args says so, rather than looking like a snapshot from
  // before args were kept: a retry reuses the journal, whose key chain is
  // rooted in a hash of the args, so restarting with the wrong ones replays
  // nothing and re-dispatches every agent under the old run id.
  //
  // 日本語
  // 実行に引数がなかった場合は、その事実を明示します。以前の、引数の記録がないスナップショットと区別するためです。
  // 再試行で再利用するジャーナルは、
  // 引数のハッシュを元に一連のキーを作ります。異なる引数で再開すると何も再生されず、
  // 以前の実行 ID のまま、全てのエージェントを起動し直します。
  if (args === undefined) return { argsRecorded: true };
  let json: string | undefined;
  try {
    json = JSON.stringify(args);
  } catch {
    return { argsOmitted: true };
  }
  if (json === undefined || json.length > MAX_SNAPSHOT_ARGS_CHARS) {
    return { argsOmitted: true };
  }
  return { args: JSON.parse(json) as unknown, argsRecorded: true };
}

/**
 * Why a run cannot be started again from what its history kept of its `args`,
 * or `undefined` when it can.
 *
 * A retry reuses the run's journal, whose key chain is rooted in a hash of
 * the args, so starting one with the wrong args replays nothing and
 * re-dispatches every agent under the old run id -- worse than refusing.
 *
 * - `omitted`: the args were too large for the snapshot to keep.
 * - `unrecorded`: the snapshot predates {@link snapshotArgs}, so it cannot
 *   say whether the run had args at all.
 *
 * The daemon refuses these, and the task projection reports the same answer
 * to clients, so a client never offers an action the daemon will refuse.
 *
 * 日本語
 * 履歴に残った args で実行を再開できない理由を返します。再開できる場合は undefined です。
 * ジャーナルを再利用する再試行では、引数のハッシュが一連のキーの基になります。誤った引数で始めると何も再生されず、以前の実行 ID でエージェント全件を再実行するため、開始を拒否します。
 * omitted は引数が大きすぎてスナップショットに残せなかった場合です。unrecorded は snapshotArgs より前のスナップショットで、元々引数があったか確認できない場合です。
 * デーモンはこれらを拒否し、タスクの表示もクライアントに同じ結果を返します。デーモンが拒否する操作を、クライアントが提示しないようにします。
 */
export function snapshotArgsUnavailable(
  snapshot: Pick<WorkflowSnapshot, 'args' | 'argsOmitted' | 'argsRecorded'>,
): 'omitted' | 'unrecorded' | undefined {
  if (snapshot.argsOmitted) return 'omitted';
  if (snapshot.argsRecorded !== true && snapshot.args === undefined) {
    return 'unrecorded';
  }
  return undefined;
}

/** A non-JSON-serializable result is replaced with a placeholder string. （JSON にシリアライズできない結果は、代替の文字列に置き換えます。） */
function safeResult(result: unknown): unknown {
  if (result === undefined) return undefined;
  try {
    JSON.stringify(result);
    return result;
  } catch {
    return `(non-JSON-serializable ${typeof result})`;
  }
}

/**
 * Write a run snapshot to `<projectDir>/workflows/<runId>.json`, then prune
 * the oldest snapshots beyond `MAX_RETAINED_SNAPSHOTS`. Best-effort: a write
 * failure is logged, not thrown (persistence is a convenience, not a
 * correctness requirement). Returns true when the snapshot file was written,
 * so the caller can tell persistence apart from a swallowed failure.
 *
 * 日本語
 * 実行のスナップショットを <projectDir>/workflows/<runId>.json に書き込み、MAX_RETAINED_SNAPSHOTS を超えた分を古い順に削除します。保存は可能な範囲で行い、書き込みに失敗したらログに残します。保存の失敗で実行結果は変わりません。スナップショットファイルを書き込んだ場合だけ true を返すため、呼び出し元は保存できた場合とログに留めた失敗を区別できます。
 */
export async function writeWorkflowSnapshot(
  config: Config,
  task: WorkflowTask,
): Promise<boolean> {
  const storage = config.storage;
  if (!storage) return false;
  try {
    // Project BEFORE the first await: the caller captures this at
    // settlement, but in-flight dispatches keep mutating the live
    // entry across the fs awaits below — a post-await projection
    // froze the snapshot at an fs-timing-dependent point mid-drain.
    //
    // 日本語
    // 最初の await より前に、スナップショット用のデータを作ります。
    // 呼び出し元は実行の完了時に取得しますが、動作中のエージェントは、
    // 後続のファイル操作の await をまたいで現在の項目を更新し続けます。
    // await の後で保存用のデータを作ると、ファイル操作のタイミングで記録する時点が変わります。
    const snapshot = toSnapshot(task);
    return await persistWorkflowSnapshot(config, snapshot);
  } catch (e) {
    debugLogger.warn(`writeWorkflowSnapshot failed for ${task.runId}: ${e}`);
    return false;
  }
}

/**
 * Write an already-projected snapshot and prune, with the same best-effort
 * contract as {@link writeWorkflowSnapshot}. For a caller that has no live
 * entry to project: a run whose process exited before it settled.
 *
 * 日本語
 * 変換済みのスナップショットを書いてから整理します。writeWorkflowSnapshot と同じく、可能な範囲で行います。プロセスが完了前に終了して、変換元となる実行中の項目が存在しない場合のための処理です。
 */
export async function persistWorkflowSnapshot(
  config: Config,
  snapshot: WorkflowSnapshot,
): Promise<boolean> {
  const storage = config.storage;
  if (!storage) return false;
  try {
    const dir = storage.getWorkflowRunsDir();
    await fs.mkdir(dir, { recursive: true });
    // Temp-and-rename, so the file on disk is either the whole previous
    // snapshot or the whole new one. A snapshot carries the run's script and
    // up to 256 KiB of args, which is long enough to be interrupted, and two
    // processes can claim one interrupted run at once; a torn file fails
    // validation on read, which drops the run from history entirely -- the
    // one outcome the history is there to prevent. `noFollow` refuses to
    // write through a symlink planted at the path, which `readWorkflowSnapshot`
    // already refuses to read through, and the mode matches the run's journal
    // and persisted script.
    //
    // 日本語
    // 一時ファイルに書いてから名前を変更するため、ディスクには以前のスナップショット全体か
    // 新しいスナップショット全体のどちらかが存在します。スナップショットにはスクリプトと
    // 最大 256 KiB の引数があり、書き込み途中で中断する余地があります。
    // 二つのプロセスが同じ中断済みの実行を同時に引き取ることもあります。
    // 書きかけのファイルは読み込み検証に失敗し、履歴から実行ごと消えてしまいます。
    // その事態を防ぐための保存です。noFollow は
    // シンボリックリンクをたどる書き込みを拒否し、readWorkflowSnapshot も
    // そのようなリンクからの読み込みを拒否します。ファイルのモードは
    // 実行のジャーナルと保存済みスクリプトにそろえます。
    await atomicWriteFile(
      storage.getWorkflowRunSnapshotPath(snapshot.runId),
      JSON.stringify(snapshot, null, 2),
      { encoding: 'utf8', mode: 0o600, forceMode: true, noFollow: true },
    );
    await pruneSnapshots(config, dir);
    return true;
  } catch (e) {
    debugLogger.warn(
      `persistWorkflowSnapshot failed for ${snapshot.runId}: ${e}`,
    );
    return false;
  }
}

/**
 * The persisted snapshot of one run, or `undefined` when there is none, it
 * cannot be read, or it is not a snapshot. For a caller that has a run id and
 * no registry entry to ask — a resume after a restart — and needs what the run
 * recorded about itself.
 *
 * 日本語
 * 一件の実行の保存済みスナップショットです。存在しない、読み込めない、または正しいスナップショットでない場合は undefined を返します。再起動後の再開など、実行 ID はあってもレジストリに問い合わせる項目がなく、その実行が記録した情報を必要とする呼び出し元が使います。
 */
export async function readWorkflowSnapshot(
  config: Config,
  runId: string,
): Promise<WorkflowSnapshot | undefined> {
  const storage = config.storage;
  if (!storage) return undefined;
  try {
    const file = storage.getWorkflowRunSnapshotPath(runId);
    // The two checks the checkpoint reader makes, for the same reasons: the
    // path is named by an id from outside the process, and what the file
    // holds is now started as a run rather than only displayed. A symlink
    // planted at the path would be read through to wherever it points, and
    // a file that names another run would answer for this one.
    //
    // 日本語
    // チェックポイントを読む処理と同じ理由で、同じ二つの検査を行います。
    // パスはプロセス外から受け取った ID で指定され、
    // ファイルの内容は表示だけでなく、実行を開始するためにも使います。
    // 安全でないリンクは拒否し、ファイル内の実行 ID が要求したものと一致することを確認します。
    if ((await fs.lstat(file)).isSymbolicLink()) return undefined;
    const parsed: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
    return isWorkflowSnapshot(parsed) && parsed.runId === runId
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Load all persisted snapshots, newest-first by `startTime`. Tolerates a
 * missing directory and skips unparseable files.
 *
 * 日本語
 * 保存済みスナップショットを全て、startTime が新しい順に読み込みます。ディレクトリがなくても処理でき、解析不能なファイルは飛ばします。
 */
export async function listWorkflowSnapshots(
  config: Config,
): Promise<WorkflowSnapshot[]> {
  const storage = config.storage;
  if (!storage) return [];
  const dir = storage.getWorkflowRunsDir();
  let files: string[];
  try {
    files = (await fs.readdir(dir)).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  const snapshots: WorkflowSnapshot[] = [];
  for (const file of files) {
    try {
      const raw = await fs.readFile(`${dir}/${file}`, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (!isWorkflowSnapshot(parsed)) {
        debugLogger.warn(`skipping invalid workflow snapshot ${file}`);
        continue;
      }
      snapshots.push(parsed);
    } catch (e) {
      debugLogger.warn(`skipping unparseable snapshot ${file}: ${e}`);
    }
  }
  snapshots.sort((a, b) => (b.startTime ?? 0) - (a.startTime ?? 0));
  return snapshots;
}

/**
 * Delete one persisted run summary, resume journal, and generated inline
 * script. The run id must be well-formed because every target is derived from
 * it below the project runs dir.
 * Returns true when the safe target is absent after this call.
 *
 * 日本語
 * 保存済みの概要、再開用ジャーナル、生成したインラインスクリプトを一件分削除します。プロジェクトの実行用ディレクトリの下で全ての対象を実行 ID から求めるため、ID が正しい形式である必要があります。呼び出し後、安全に削除できる対象が存在しなければ true を返します。
 */
export async function deleteWorkflowSnapshot(
  config: Config,
  runId: string,
): Promise<boolean> {
  const storage = config.storage;
  if (!storage || !/^wf_[0-9a-f]+$/.test(runId)) return false;
  try {
    await fs.rm(path.dirname(storage.getWorkflowRunJournalPath(runId)), {
      recursive: true,
      force: true,
    });
  } catch (error) {
    debugLogger.warn(`delete workflow journal failed for ${runId}: ${error}`);
    return false;
  }
  if (!(await deleteInlineWorkflowScript(config, runId))) return false;
  try {
    await fs.unlink(storage.getWorkflowRunSnapshotPath(runId));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      debugLogger.warn(`deleteWorkflowSnapshot failed for ${runId}: ${error}`);
      return false;
    }
  }
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === 'string')
  );
}

export function isWorkflowMeta(value: unknown): value is WorkflowMeta | null {
  if (value === null) return true;
  if (!isRecord(value)) return false;
  if (
    typeof value['name'] !== 'string' ||
    typeof value['description'] !== 'string' ||
    !isOptionalString(value['whenToUse'])
  ) {
    return false;
  }
  const phases = value['phases'];
  return (
    phases === undefined ||
    (Array.isArray(phases) &&
      phases.every(
        (phase) =>
          isRecord(phase) &&
          typeof phase['title'] === 'string' &&
          isOptionalString(phase['detail']) &&
          isOptionalString(phase['model']),
      ))
  );
}

function isWorkflowPhaseVisit(value: unknown): value is WorkflowPhaseVisit {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    isFiniteNumber(value['index']) &&
    typeof value['title'] === 'string' &&
    isFiniteNumber(value['startedAt']) &&
    (value['endedAt'] === undefined || isFiniteNumber(value['endedAt']))
  );
}

function isWorkflowDispatch(value: unknown): value is WorkflowDispatchTrace {
  if (!isRecord(value)) return false;
  const status = value['status'];
  return (
    typeof value['id'] === 'string' &&
    (value['phaseVisitId'] === null ||
      typeof value['phaseVisitId'] === 'string') &&
    typeof value['label'] === 'string' &&
    typeof value['prompt'] === 'string' &&
    isOptionalString(value['subagentId']) &&
    isOptionalString(value['stepId']) &&
    isOptionalString(value['workflowCallId']) &&
    (status === 'queued' ||
      status === 'running' ||
      status === 'completed' ||
      status === 'failed' ||
      status === 'cancelled' ||
      status === 'cached') &&
    isStringArray(value['dependsOn']) &&
    isFiniteNumber(value['queuedAt']) &&
    (value['startedAt'] === undefined || isFiniteNumber(value['startedAt'])) &&
    (value['endedAt'] === undefined || isFiniteNumber(value['endedAt'])) &&
    isOptionalString(value['error'])
  );
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  const allowed = new Set(keys);
  return Object.keys(value).every((key) => allowed.has(key));
}

function isWorkflowEvent(value: unknown): value is WorkflowEvent {
  if (
    !isRecord(value) ||
    typeof value['id'] !== 'string' ||
    !isFiniteNumber(value['at']) ||
    typeof value['type'] !== 'string'
  ) {
    return false;
  }
  const base = ['id', 'type', 'at'];
  switch (value['type']) {
    case 'phase-started':
      return (
        hasOnlyKeys(value, [...base, 'phaseVisitId', 'title']) &&
        typeof value['phaseVisitId'] === 'string' &&
        typeof value['title'] === 'string'
      );
    case 'phase-completed':
      return (
        hasOnlyKeys(value, [...base, 'phaseVisitId']) &&
        typeof value['phaseVisitId'] === 'string'
      );
    case 'dispatch-queued':
    case 'dispatch-started':
    case 'dispatch-completed':
    case 'dispatch-cancelled':
    case 'dispatch-cached':
      return (
        hasOnlyKeys(value, [...base, 'dispatchId']) &&
        typeof value['dispatchId'] === 'string'
      );
    case 'dispatch-failed':
      return (
        hasOnlyKeys(value, [...base, 'dispatchId', 'error']) &&
        typeof value['dispatchId'] === 'string' &&
        typeof value['error'] === 'string'
      );
    case 'log':
      return (
        hasOnlyKeys(value, [...base, 'message']) &&
        typeof value['message'] === 'string'
      );
    case 'approval-requested':
    case 'approval-settled':
      return (
        hasOnlyKeys(value, [...base, 'name', 'dispatchId']) &&
        typeof value['name'] === 'string' &&
        isOptionalString(value['dispatchId'])
      );
    case 'workflow-completed':
    case 'workflow-cancelled':
      return hasOnlyKeys(value, base);
    case 'workflow-failed':
      return (
        hasOnlyKeys(value, [...base, 'error']) &&
        typeof value['error'] === 'string'
      );
    default:
      return false;
  }
}

function isWorkflowCall(value: unknown): value is WorkflowCallTrace {
  if (!isRecord(value)) return false;
  const status = value['status'];
  return (
    typeof value['id'] === 'string' &&
    isOptionalString(value['stepId']) &&
    isOptionalString(value['workflowName']) &&
    (status === 'running' ||
      status === 'completed' ||
      status === 'failed' ||
      status === 'cancelled') &&
    isFiniteNumber(value['startedAt']) &&
    (value['endedAt'] === undefined || isFiniteNumber(value['endedAt'])) &&
    isOptionalString(value['error'])
  );
}

function isWorkflowSnapshot(value: unknown): value is WorkflowSnapshot {
  if (!isRecord(value)) return false;
  const status = value['status'];
  const workflowCalls = value['workflowCalls'];
  const phaseVisits = value['phaseVisits'];
  const dispatches = value['dispatches'];
  const events = value['events'];
  const perPhaseTokens = value['perPhaseTokens'];
  return (
    (value['sourceRef'] === undefined ||
      isWorkflowSourceRef(value['sourceRef'])) &&
    (workflowCalls === undefined ||
      (Array.isArray(workflowCalls) &&
        workflowCalls.length <= MAX_WORKFLOW_CALL_TRACES &&
        workflowCalls.every(isWorkflowCall))) &&
    (value['workflowCallsTruncated'] === undefined ||
      typeof value['workflowCallsTruncated'] === 'boolean') &&
    typeof value['runId'] === 'string' &&
    value['runId'].length > 0 &&
    isOptionalString(value['toolUseId']) &&
    isOptionalString(value['parentSessionId']) &&
    isOptionalString(value['description']) &&
    isOptionalString(value['workflowName']) &&
    isOptionalString(value['sourceRunId']) &&
    (value['startMode'] === undefined ||
      value['startMode'] === 'retry' ||
      value['startMode'] === 'rerun') &&
    (value['argsOmitted'] === undefined || value['argsOmitted'] === true) &&
    (value['argsRecorded'] === undefined || value['argsRecorded'] === true) &&
    isWorkflowMeta(value['meta']) &&
    (status === 'completed' || status === 'failed' || status === 'cancelled') &&
    typeof value['script'] === 'string' &&
    isOptionalString(value['scriptPath']) &&
    isStringArray(value['phases']) &&
    (phaseVisits === undefined ||
      (Array.isArray(phaseVisits) &&
        phaseVisits.every(isWorkflowPhaseVisit))) &&
    (dispatches === undefined ||
      (Array.isArray(dispatches) && dispatches.every(isWorkflowDispatch))) &&
    (events === undefined ||
      (Array.isArray(events) && events.every(isWorkflowEvent))) &&
    isFiniteNumber(value['agentsDispatched']) &&
    isFiniteNumber(value['agentsCompleted']) &&
    (value['agentsRespawned'] === undefined ||
      isFiniteNumber(value['agentsRespawned'])) &&
    (value['sizeWarning'] === undefined ||
      isWorkflowSizeWarning(value['sizeWarning'])) &&
    isFiniteNumber(value['tokensSpent']) &&
    (value['tokenBudgetTotal'] === null ||
      isFiniteNumber(value['tokenBudgetTotal'])) &&
    Array.isArray(perPhaseTokens) &&
    perPhaseTokens.every(
      (entry) =>
        Array.isArray(entry) &&
        entry.length === 2 &&
        (entry[0] === null || typeof entry[0] === 'string') &&
        isFiniteNumber(entry[1]),
    ) &&
    isStringArray(value['recentLogs']) &&
    isFiniteNumber(value['startTime']) &&
    (value['endTime'] === undefined || isFiniteNumber(value['endTime'])) &&
    (value['resultPreview'] === undefined ||
      isWorkflowResultPreview(value['resultPreview'])) &&
    isOptionalString(value['error'])
  );
}

/**
 * Remove temp files left by snapshot writes that never reached their rename.
 * A snapshot name and its temp differ by suffix, so neither the listing nor
 * the pruning below can mistake one for the other; this only keeps them from
 * accumulating.
 *
 * 日本語
 * 名前を変更する前に中断したスナップショットの書き込みが残した一時ファイルを取り除きます。スナップショット自体と一時ファイルは接尾辞が異なるため、一覧取得と後続の整理では見間違えません。ここでの処理は、一時ファイルの蓄積を防ぎます。
 */
async function sweepSnapshotTempFiles(
  dir: string,
  entries: readonly string[],
): Promise<void> {
  const cutoff = Date.now() - SNAPSHOT_TEMP_GRACE_MS;
  await Promise.all(
    entries
      .filter((entry) => SNAPSHOT_TEMP_FILE.test(entry))
      .map(async (entry) => {
        try {
          if ((await fs.stat(`${dir}/${entry}`)).mtimeMs >= cutoff) return;
          await fs.unlink(`${dir}/${entry}`);
        } catch (e) {
          debugLogger.warn(`snapshot temp sweep failed for ${entry}: ${e}`);
        }
      }),
  );
}

/** Remove the oldest snapshots beyond the retention cap. （保持上限を超えた分の古いスナップショットを削除します。） */
async function pruneSnapshots(config: Config, dir: string): Promise<void> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return;
  }
  // Before the retention check, not after it: a project under the cap would
  // otherwise keep every temp file a crash ever left in this directory.
  //
  // 日本語
  // この処理は保持件数の検査より前に行います。
  // 後にすると、上限未満のプロジェクトではクラッシュ時の一時ファイルが全て残り続けます。
  await sweepSnapshotTempFiles(dir, entries);
  const candidates = entries.filter((f) => f.endsWith('.json'));
  if (candidates.length <= MAX_RETAINED_SNAPSHOTS) return;
  // Only well-formed snapshots count toward the cap. `listWorkflowSnapshots`
  // filters `.json` too, but then skips whatever `isWorkflowSnapshot` rejects,
  // so a malformed file never reaches the user's history. Counting it here
  // would push the project over the cap and evict a real run in its place —
  // oldest-mtime-first, so the newest malformed file survives while a
  // legitimate snapshot is silently lost. Such a file is left on disk: prune
  // is best-effort and only ever removes what this module wrote.
  //
  // 日本語
  // 保持件数には正しい形式のスナップショットだけを数えます。
  // listWorkflowSnapshots も .json に絞りますが、次に isWorkflowSnapshot が拒否したものを除きます。
  // 形式が不正なファイルは、ユーザーの履歴には表示されません。
  // ここで数えると、プロジェクトが上限を超え、代わりに正常な実行が削除されます。
  // 更新時刻が古い順なので、最新の不正なファイルが残り、
  // 正常なスナップショットは通知なしに失われます。そのようなファイルはディスクに残します。
  // 整理は可能な範囲で行い、このモジュールが書いたものだけを削除します。
  const settled = await Promise.all(
    candidates.map(async (f) => {
      try {
        const parsed: unknown = JSON.parse(
          await fs.readFile(`${dir}/${f}`, 'utf8'),
        );
        return isWorkflowSnapshot(parsed) ? f : undefined;
      } catch (e) {
        debugLogger.warn(`prune skipped unreadable snapshot ${f}: ${e}`);
        return undefined;
      }
    }),
  );
  const files = settled.filter((f): f is string => f !== undefined);
  if (files.length <= MAX_RETAINED_SNAPSHOTS) return;
  // Sort by mtime ascending (oldest first) and unlink the overflow.
  //
  // 日本語
  // 更新時刻の昇順で古い順に並べ、上限を超えた分を削除します。
  const stats = await Promise.all(
    files.map(async (f) => {
      try {
        const s = await fs.stat(`${dir}/${f}`);
        return { f, mtime: s.mtimeMs };
      } catch {
        return { f, mtime: 0 };
      }
    }),
  );
  stats.sort((a, b) => a.mtime - b.mtime);
  const toPrune = stats.slice(0, stats.length - MAX_RETAINED_SNAPSHOTS);
  const registry = config.getWorkflowRunRegistry?.();
  const protectedRunIds = new Set([
    ...(registry?.list() ?? [])
      .filter((entry) => isActiveWorkflowStatus(entry.status))
      .map((entry) => entry.runId),
    ...(registry?.listStartingRunIds() ?? []),
  ]);
  await Promise.all(
    toPrune.map((s) => {
      // Each run also has a sibling `<runId>/journal.jsonl` directory (the
      // resume journal). Removing only the `<runId>.json` snapshot would leave
      // those journal dirs to grow without bound, so prune both together.
      //
      // 日本語
      // 各実行には、再開用ジャーナルの <runId>/journal.jsonl を含む隣接ディレクトリもあります。
      // <runId>.json のスナップショットだけを削除すると、
      // ジャーナルのディレクトリが増え続けるため、一緒に整理します。
      const runId = s.f.replace(/\.json$/, '');
      // ...but gate the recursive delete on a well-formed run id. The list is a
      // plain `.json` glob, so a file named `...json` yields `runId = ".."` and
      // `fs.rm(`${dir}/..`, {recursive,force})` would delete the runs dir's
      // PARENT; `notarun.json` would delete a sibling `notarun/`. A malicious
      // repo could ship such a file and trip it once pruning kicks in. Only the
      // generated `wf_<hex>` shape (mirrors workflow.ts's resumeFromRunId guard)
      // may drive `fs.rm`. The `.json` unlink stays unconditional — it removes
      // exactly that one file, never a directory.
      //
      // 日本語
      // 再帰的な削除は、正しい形式の実行 ID に限ります。
      // スクリプト側の workflow.ts の resumeFromRunId と同様に、生成時の wf_<hex> の形式を判定します。
      // fs.rm の対象にできるのはその形式だけです。.json の削除処理は独立しており、
      // 対象のファイル一件だけを削除します。ディレクトリは対象にしません。
      const isRunDir = /^wf_[0-9a-f]+$/.test(runId);
      const deleteArtifacts =
        isRunDir &&
        !protectedRunIds.has(runId) &&
        !isWorkflowRunPersistenceActive(config, runId);
      return Promise.all([
        fs
          .unlink(`${dir}/${s.f}`)
          .catch((e) =>
            debugLogger.warn(`prune unlink failed for ${s.f}: ${e}`),
          ),
        ...(deleteArtifacts
          ? [
              fs
                .rm(
                  path.dirname(config.storage.getWorkflowRunJournalPath(runId)),
                  { recursive: true, force: true },
                )
                .catch((e) =>
                  debugLogger.warn(
                    `prune journal dir failed for ${runId}: ${e}`,
                  ),
                ),
              deleteInlineWorkflowScript(config, runId),
            ]
          : []),
      ]);
    }),
  );
}
