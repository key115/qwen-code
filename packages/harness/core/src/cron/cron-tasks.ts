/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Scheduled prompts, stored in a project's `CONFIG_DIR/scheduled_tasks.json`.
 *
 * Tasks come in two flavors:
 *   - One-shot (recurring: false/undefined) — fire once, then auto-delete.
 *   - Recurring (recurring: true) — fire on schedule, reschedule from now,
 *     persist until explicitly deleted or auto-expire after
 *     a configurable limit (DEFAULT_CRON_JITTER_CONFIG.recurringMaxAgeMs).
 *
 * File format:
 *   { "tasks": [{ id, cron, prompt, createdAt, recurring?, permanent? }] }
 *
 * 日本語
 * スケジュールされたプロンプト。プロジェクトの `CONFIG_DIR/scheduled_tasks.json` に保存される。
 *
 * タスクには 2 種類ある:
 *   - 1 回限り（one-shot。recurring: false/undefined）— 1 回発火したら自動で削除される。
 *   - 繰り返し（recurring: true）— スケジュールどおりに発火し、現在時刻から次回を再計算する。
 *     明示的に削除されるか、設定可能な上限（DEFAULT_CRON_JITTER_CONFIG.recurringMaxAgeMs）を
 *     過ぎて自動失効するまで残る。
 *
 * ファイル形式:
 *   { "tasks": [{ id, cron, prompt, createdAt, recurring?, permanent? }] }
 *
 * 【補足】このファイルの役割: Cron タスクのデータ型（CronTask）と、その保存・読み書き・
 * 次回発火時刻の計算をまとめたモジュール。
 *   - 保存先は 2 つ: ファイル（永続タスク。ワークスペースの .qwen/scheduled_tasks.json）と、
 *     メモリ（SessionCronTaskStore。セッション終了で消える非永続タスク）。
 *   - ファイル更新はすべて queueFileMutation() で直列化し、同時書き込みによる更新消失を防ぐ。
 *   - ジッター（jitter）関数で、多数のタスクが同時刻に一斉発火するのを避ける。
 * 主な利用者: cron-scheduler.ts（発火判定）、cronManager.ts（タスク追加・削除・更新の窓口）、
 * src/tools/cron-*.ts（CronCreate/Delete/List ツール）。
 */

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { CONFIG_DIR } from '../utils/paths.js';
import { parseCustomContext } from '../utils/sessionIdContext.js';
import { computeNextCronRun, parseCronExpression } from './cron-parser.js';

// 【補足】1 件のスケジュールタスク。`?` の付いた項目は省略可能（JSON に無くてもよい）。
// 実行時だけのフラグ（durable, agentId）はファイルには書かれない（writeCronTasksUnqueued 参照）。
export type CronTask = {
  id: string;
  /** 5-field cron string (local time) — validated on write, re-validated on read. （5 フィールドの cron 文字列（ローカル時刻）。書き込み時に検証し、読み込み時にも再検証する） */
  cron: string;
  /** Prompt to enqueue when the task fires. （タスクが発火したときにキューへ積むプロンプト） */
  prompt: string;
  /** Opaque per-turn identity captured when the task was created. （タスク作成時に取り込んだ、ターンごとの識別情報（中身は解釈しない）） */
  customContext?: Readonly<Record<string, string>>;
  /** Epoch ms when the task was created. Anchor for missed-task detection. （タスクの作成時刻（epoch ミリ秒）。実行し損ねたタスクの検出の起点になる） */
  createdAt: number;
  /**
   * Epoch ms of the most recent fire. Written back by the scheduler after
   * each recurring fire so next-fire computation survives process restarts.
   *
   * 日本語
   * 最後に発火した時刻（epoch ミリ秒）。繰り返しタスクが発火するたびにスケジューラが書き戻し、
   * プロセスを再起動しても次回発火時刻の計算が引き継がれるようにする。
   */
  lastFiredAt?: number;
  /**
   * Lifetime fire count, incremented on the same write that stamps
   * `lastFiredAt`. The scheduler's in-process counter restarts at 1 with every
   * process, so a durable task that has fired for weeks looks brand new to it;
   * this is the only place the real total survives. Absent on a task that has
   * never fired, and on session tasks, which cannot outlive their process.
   *
   * 日本語
   * 通算の発火回数。`lastFiredAt` を記録するのと同じ書き込みで加算される。スケジューラの
   * プロセス内カウンターはプロセスごとに 1 から数え直すので、何週間も発火してきた永続タスクも
   * 新品に見えてしまう。本当の合計が残るのはここだけである。一度も発火していないタスクと、
   * プロセスより長生きできないセッションタスクでは存在しない。
   */
  fireCount?: number;
  /**
   * Lifetime credits this task's runs have cost.
   *
   * Absent until a metered turn has completed. Absent is not zero: a task whose
   * turns were never metered has an unknown cost, which is a different claim from
   * having cost nothing.
   *
   * 日本語
   * このタスクの実行で消費した通算クレジット（コスト）。
   *
   * 計測されたターンが完了するまでは存在しない。「存在しない」は「0」ではない: 一度も計測
   * されていないタスクのコストは「不明」であり、「何もかからなかった」とは別の主張である。
   */
  creditsUsed?: number;
  /**
   * Stop after this many fires. Absent means no limit.
   *
   * Counted against {@link fireCount}, the lifetime total that survives restarts,
   * so a task cannot win a fresh allowance by being reloaded.
   *
   * 日本語
   * この回数だけ発火したら停止する。存在しなければ無制限。
   *
   * 再起動をまたいで残る通算回数 {@link fireCount} と比較するので、再読み込みされることで
   * 予算をリセットしてもらうことはできない。
   */
  maxTurns?: number;
  /**
   * Stop once {@link creditsUsed} reaches this. Absent means no limit.
   *
   * Checked after a turn is metered, so a single expensive turn can finish
   * slightly over the line. Stopping mid-turn to hold an exact ceiling would
   * discard work already paid for.
   *
   * 日本語
   * {@link creditsUsed} がこの値に達したら停止する。存在しなければ無制限。
   *
   * ターンの計測後にチェックするので、高価なターン 1 回で少し上限を超えて終わることがある。
   * ちょうどの上限を守るためにターンの途中で止めると、すでに支払った作業を捨てることになる。
   */
  maxCredits?: number;
  /** When true, the task reschedules after firing instead of being deleted. （true の場合、タスクは発火後に削除されず、次回が再スケジュールされる） */
  recurring?: boolean;
  /**
   * When true, the task is exempt from recurringMaxAgeMs auto-expiry.
   * System escape hatch for built-in tasks — not settable via user-facing tools.
   *
   * 日本語
   * true の場合、そのタスクは recurringMaxAgeMs による自動失効の対象外になる。
   * 組み込みタスク用のシステム側の抜け道であり、ユーザー向けツールからは設定できない。
   */
  permanent?: boolean;
  /**
   * Epoch ms when this task should auto-expire. Takes precedence over the
   * global recurringMaxAgeMs when set. Persisted to disk for durable tasks.
   * - undefined: use global default (7 days from creation)
   * - set: expire at this specific time
   * Ignored when `permanent` is true.
   *
   * 日本語
   * このタスクが自動失効する時刻（epoch ミリ秒）。設定されていれば全体の recurringMaxAgeMs より
   * 優先される。永続タスクではディスクに保存される。
   * - undefined: 全体のデフォルトを使う（作成から 7 日）
   * - 設定あり: この時刻に失効する
   * `permanent` が true のときは無視される。
   */
  expiresAt?: number;
  /**
   * Session that created this task. Persisted for durable tasks so the
   * scheduler can enforce session ownership: only the creating session
   * auto-fires a durable task; other sessions must claim it explicitly
   * via /crontab. Tasks without this field (legacy) are treated as
   * unclaimed — never auto-fired.
   *
   * 日本語
   * このタスクを作成したセッション。永続タスクでは保存され、スケジューラがセッションの所有権を
   * 強制できるようにする: 永続タスクを自動発火するのは作成したセッションだけで、他のセッションは
   * /crontab から明示的に引き取る（claim する）必要がある。このフィールドが無いタスク（旧形式）は
   * 「所有者無し」として扱われ、自動発火されない。
   */
  createdBySessionId?: string;
  /** PID of the creating process — used to display owner liveness in /crontab. （作成したプロセスの PID。/crontab で所有者が生きているかの表示に使う） */
  createdByPid?: number;
  /** Epoch ms start time of the creating process — guards against PID reuse. （作成したプロセスの開始時刻（epoch ミリ秒）。PID の再利用による誤判定を防ぐ） */
  createdByProcStart?: number;
  /**
   * Runtime-only flag controlling task persistence behavior.
   * - undefined: file-backed task (persisted to
   *   CONFIG_DIR/scheduled_tasks.json)
   * - true: durable task (written to disk, survives restarts)
   * - false: non-durable task (in-memory only, dies with the session)
   *
   * writeCronTasks strips this field so the on-disk shape stays clean.
   *
   * 日本語
   * 実行時だけのフラグで、タスクの永続化の振る舞いを制御する。
   * - undefined: ファイル保存のタスク（CONFIG_DIR/scheduled_tasks.json に保存）
   * - true: 永続タスク（ディスクに書かれ、再起動後も残る）
   * - false: 非永続タスク（メモリ上のみ。セッションと共に消える）
   *
   * writeCronTasks はこのフィールドを取り除き、ディスク上の形をきれいに保つ。
   */
  durable?: boolean;
  /**
   * Runtime-only. When set, the task was created by an in-process sub-agent.
   * The scheduler routes fires to that agent's queue instead of the main loop.
   * Never written to disk (agent crons are always session-only).
   *
   * 日本語
   * 実行時のみ。設定されている場合、そのタスクはプロセス内のサブエージェントが作成したもの。
   * スケジューラは発火をメインループではなく、そのエージェントのキューに回す。
   * ディスクには決して書かれない（エージェントの cron は常にセッション専用）。
   */
  agentId?: string;
};

// 【補足】JSON ファイル全体の形と、プロジェクトルートからの相対パス（.qwen/scheduled_tasks.json）。
type CronFile = { tasks: CronTask[] };

const CRON_FILE_REL = join(CONFIG_DIR, 'scheduled_tasks.json');

// ---------------------------------------------------------------------------
// Session-scoped in-memory task store (non-durable tasks)
// （日本語）セッション単位のメモリ上タスクストア（非永続タスク）
// ---------------------------------------------------------------------------

/**
 * In-memory store for the non-durable tasks of one session.
 *
 * Instance state rather than module state on purpose. A process can host several
 * sessions, and a module-level array would let one session fire, list, edit and
 * delete another session's tasks — and one session's teardown would empty the
 * store for all of them. Owned by `CronManager`
 * (see cronManager.ts), of which `Config` holds exactly one per session.
 *
 * 日本語
 * 1 セッション分の非永続タスクを保持するメモリ上のストア。
 *
 * モジュールの状態ではなく、意図的にインスタンスの状態にしている。1 プロセスが複数セッションを
 * 持つことがあり、モジュールレベルの配列だと、あるセッションが別セッションのタスクを発火・一覧・
 * 編集・削除できてしまう — さらに、1 セッションの終了処理でストアが全セッション分空になってしまう。
 * 所有者は `CronManager`（cronManager.ts 参照）で、`Config` はセッションごとにちょうど 1 つ持つ。
 */
export class SessionCronTaskStore {
  private tasks: CronTask[] = [];

  /** Add a session-scoped task. Never written to disk. （セッション単位のタスクを追加する。ディスクには決して書かれない） */
  add(task: CronTask): void {
    this.tasks.push(task);
  }

  /**
   * The live task objects, not copies.
   *
   * The scheduler stamps `lastFiredAt` and `fireCount` in place on a recurring
   * session task, and /crontab renders these same objects — handing out copies
   * would leave the panel showing a task that never appears to run.
   *
   * 日本語
   * コピーではなく、生きているタスクオブジェクトそのものを返す。
   *
   * スケジューラは繰り返しのセッションタスクの `lastFiredAt` と `fireCount` をその場で書き換え、
   * /crontab もまさにこれらのオブジェクトを表示する — コピーを渡すと、パネルには一度も実行
   * されていないように見えるタスクが表示されてしまう。
   */
  getAll(): CronTask[] {
    return this.tasks;
  }

  find(id: string): CronTask | undefined {
    return this.tasks.find((t) => t.id === id);
  }

  /** Remove tasks by id. Returns how many were actually present. （ID でタスクを削除する。実際に存在した件数を返す） */
  remove(ids: string[]): number {
    const idSet = new Set(ids);
    const before = this.tasks.length;
    this.tasks = this.tasks.filter((t) => !idSet.has(t.id));
    return before - this.tasks.length;
  }

  /** Drop every task, e.g. when the owning session ends. （すべてのタスクを捨てる。例: 所有者のセッションが終了したとき） */
  clear(): void {
    this.tasks = [];
  }
}

// ---------------------------------------------------------------------------
// File path helpers
// （日本語）ファイルパスのヘルパー
// ---------------------------------------------------------------------------

/**
 * Path to the cron file. `dir` defaults to cwd — pass it explicitly from
 * contexts that don't have a known project root.
 *
 * 日本語
 * cron ファイルのパス。`dir` のデフォルトは cwd — 既知のプロジェクトルートを持たない文脈からは
 * 明示的に渡すこと。
 */
export function getCronFilePath(dir?: string): string {
  return join(dir ?? process.cwd(), CRON_FILE_REL);
}

// ---------------------------------------------------------------------------
// Safe JSON parsing
// （日本語）安全な JSON パース（失敗しても例外を投げず null を返す）
// ---------------------------------------------------------------------------

function safeParseJSON(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Task CRUD
// （日本語）タスクの CRUD（作成・読み取り・更新・削除）
// ---------------------------------------------------------------------------

/**
 * Read and parse the configured scheduled_tasks.json. Returns an empty task
 * list if the file is missing, empty, or malformed. Tasks with invalid cron
 * strings are silently dropped so a single bad entry never blocks the whole
 * file.
 *
 * 日本語
 * 設定された scheduled_tasks.json を読み込んで解析する。ファイルが無い・空・壊れている場合は
 * 空のタスク一覧を返す。cron 文字列が不正なタスクは黙って捨てるので、1 件の不正なエントリが
 * ファイル全体を使えなくすることはない。
 *
 * 【補足】ファイルは手で編集されうる「信用できない入力」として扱い、型を 1 項目ずつ確認して
 * 新しいオブジェクトを組み立て直している。`...(条件 ? { key: 値 } : {})` は「条件を満たすときだけ
 * そのプロパティを追加する」スプレッド構文の定番パターン。未知のフィールドはここで落ちる。
 */
export async function readCronTasks(dir?: string): Promise<CronTask[]> {
  let raw: string;
  try {
    raw = await readFile(getCronFilePath(dir), { encoding: 'utf-8' });
  } catch {
    return [];
  }

  const parsed = safeParseJSON(raw);
  if (!parsed || typeof parsed !== 'object') return [];
  const file = parsed as Partial<CronFile>;
  if (!Array.isArray(file.tasks)) return [];

  const out: CronTask[] = [];
  for (const t of file.tasks) {
    if (
      !t ||
      typeof t.id !== 'string' ||
      typeof t.cron !== 'string' ||
      typeof t.prompt !== 'string' ||
      typeof t.createdAt !== 'number'
    ) {
      continue;
    }
    if (!parseCronExpression(t.cron)) {
      continue;
    }
    const customContext = parseCustomContext(t.customContext);
    out.push({
      id: t.id,
      cron: t.cron,
      prompt: t.prompt,
      createdAt: t.createdAt,
      ...(customContext !== undefined ? { customContext } : {}),
      ...(typeof t.lastFiredAt === 'number'
        ? { lastFiredAt: t.lastFiredAt }
        : {}),
      // Lifetime fire count. Dropping it here would reset the total on every
      // 通算の発火回数。ここで落とすと再読み込みのたびに合計がリセットされてしまう。それこそが
      // 永続化カウンターが防ぐために存在する失敗である。
      // reload, which is the exact failure the persisted counter exists to avoid.
      ...(typeof t.fireCount === 'number' && t.fireCount >= 0
        ? { fireCount: t.fireCount }
        : {}),
      // Lifetime cost and the two ceilings. Rebuilt field by field for the same
      // reason as fireCount: anything this literal omits is dropped on the next
      // write, and a limit that forgets itself stops limiting anything.
      // 通算コストと 2 つの上限。fireCount と同じ理由で 1 項目ずつ組み立て直す: このオブジェクト
      // リテラルが省いたものは次の書き込みで消えてしまい、自分を忘れた上限は何も制限しなくなる。
      ...(typeof t.creditsUsed === 'number' &&
      Number.isFinite(t.creditsUsed) &&
      t.creditsUsed >= 0
        ? { creditsUsed: t.creditsUsed }
        : {}),
      ...(typeof t.maxTurns === 'number' &&
      Number.isFinite(t.maxTurns) &&
      t.maxTurns > 0
        ? { maxTurns: t.maxTurns }
        : {}),
      ...(typeof t.maxCredits === 'number' &&
      Number.isFinite(t.maxCredits) &&
      t.maxCredits > 0
        ? { maxCredits: t.maxCredits }
        : {}),
      ...(t.recurring ? { recurring: true } : {}),
      ...(t.permanent ? { permanent: true } : {}),
      ...(typeof t.expiresAt === 'number'
        ? { expiresAt: t.expiresAt }
        : {}),
      // Ownership fingerprint (session-scope isolation)
      // 所有者の指紋（fingerprint）。セッション単位の分離に使う
      ...(typeof t.createdBySessionId === 'string'
        ? { createdBySessionId: t.createdBySessionId }
        : {}),
      ...(typeof t.createdByPid === 'number'
        ? { createdByPid: t.createdByPid }
        : {}),
      ...(typeof t.createdByProcStart === 'number'
        ? { createdByProcStart: t.createdByProcStart }
        : {}),
    });
  }
  return out;
}

/**
 * Sync check for whether the cron file has any valid tasks. Used by
 * the scheduler start() to decide whether to auto-enable. One file read.
 *
 * 日本語
 * cron ファイルに有効なタスクがあるかを同期的に確認する。スケジューラの start() が自動で
 * 有効化するかを決めるのに使う。ファイル読み込みは 1 回。
 * 【補足】実装は「tasks 配列が空でないか」だけを見ており、各タスクの cron の妥当性までは確認しない。
 */
export function hasCronTasksSync(dir?: string): boolean {
  let raw: string;
  try {
    raw = readFileSync(getCronFilePath(dir), 'utf-8');
  } catch {
    return false;
  }
  const parsed = safeParseJSON(raw);
  if (!parsed || typeof parsed !== 'object') return false;
  const tasks = (parsed as Partial<CronFile>).tasks;
  return Array.isArray(tasks) && tasks.length > 0;
}

/**
 * Returns the number of valid persisted cron tasks on disk.
 * Used for startup notifications. Returns 0 on any error.
 *
 * 日本語
 * ディスク上に保存された有効な cron タスクの件数を返す。起動時の通知に使う。
 * エラー時は 0 を返す。
 * 【補足】hasCronTasksSync と同様、実装は配列の長さを数えるだけで個々のタスクは検証しない。
 */
export function countCronTasksSync(dir?: string): number {
  let raw: string;
  try {
    raw = readFileSync(getCronFilePath(dir), 'utf-8');
  } catch {
    return 0;
  }
  const parsed = safeParseJSON(raw);
  if (!parsed || typeof parsed !== 'object') return 0;
  const tasks = (parsed as Partial<CronFile>).tasks;
  return Array.isArray(tasks) ? tasks.length : 0;
}

/**
 * Serialises every read-modify-write against the task file.
 *
 * Callers mutate by reading the whole file, changing a task, and writing the
 * whole file back. Two of those interleaving lose one of the two changes, and a
 * write landing while another is mid-flight can leave the file unparseable.
 * That was tolerable while the only writer was the fire stamp; recording a run
 * adds a second writer on a different clock — the fire stamps when the schedule
 * fires, the run record when the turn that served it finishes — so the two
 * genuinely overlap.
 *
 * 日本語
 * タスクファイルに対するすべての「読み込み → 変更 → 書き込み」を直列化する。
 *
 * 呼び出し側は、ファイル全体を読み、タスクを変更し、ファイル全体を書き戻すことで更新する。
 * これが 2 つ交互に進むと片方の変更が失われ、別の書き込みの途中に書き込みが入るとファイルが
 * 解析不能になりうる。書き手が発火時刻の記録だけだった間は許容できたが、実行の記録は別の
 * タイミングで書く 2 人目の書き手になる — 発火記録はスケジュールが発火したとき、実行記録は
 * それを処理したターンが終わったとき — ので、両者は実際に重なる。
 *
 * 【補足】Promise を数珠つなぎにした簡易ミューテックス（Java の synchronized や単一スレッドの
 * Executor に相当）。新しい処理は「直前の処理の完了」に then でつながれるので、順番に 1 つずつ
 * 実行される。モジュールスコープなので同一プロセス内の全セッションで共有される（別プロセス間の
 * 排他は行わない）。
 */
let writeChain: Promise<unknown> = Promise.resolve();

/**
 * Run `op` after every previously queued file mutation has settled.
 *
 * A rejection is contained: the chain continues so one failed write cannot
 * wedge every later one, while the caller still sees its own error.
 *
 * 日本語
 * それまでにキューに入ったファイル変更がすべて完了（成功・失敗問わず）してから `op` を実行する。
 *
 * 失敗（reject）は封じ込められる: 1 回の書き込み失敗が後続すべてを詰まらせないようチェーンは
 * 続行し、一方で呼び出し側は自分のエラーをそのまま受け取る。
 * 【補足】`then(op, op)` は成功時も失敗時も op を実行する。chain 側には catch 済みの Promise を
 * 保存し、呼び出し側には元の result を返すので、エラーは呼び出し元にだけ伝わる。
 */
function queueFileMutation<T>(op: () => Promise<T>): Promise<T> {
  const result = writeChain.then(op, op);
  writeChain = result.catch(() => undefined);
  return result;
}

/**
 * Overwrite the configured scheduled_tasks.json with the given tasks. Creates
 * the project config directory if missing. An empty task list writes an empty
 * file instead of deleting it, so the file watcher sees a change event when the
 * last task is removed.
 *
 * 日本語
 * 設定された scheduled_tasks.json を与えられたタスクで上書きする。プロジェクトの設定
 * ディレクトリが無ければ作成する。タスク一覧が空でもファイルは削除せず空の一覧を書く。
 * そうすることで、最後のタスクが削除されたときにファイル監視（file watcher）が変更イベントを受け取れる。
 */
export async function writeCronTasks(
  tasks: CronTask[],
  dir?: string,
): Promise<void> {
  await queueFileMutation(() => writeCronTasksUnqueued(tasks, dir));
}

/**
 * The write itself, without taking a place in the queue.
 *
 * For callers already running inside {@link queueFileMutation}: going through
 * the public entry point from there would wait on a chain that cannot advance
 * until the current operation finishes, which is a deadlock.
 *
 * 日本語
 * キューに並ばずに行う書き込み本体。
 *
 * すでに {@link queueFileMutation} の中で実行中の呼び出し側向け: そこから公開の入口を経由すると、
 * 現在の処理が終わるまで進まないチェーンを待つことになり、デッドロックする。
 */
async function writeCronTasksUnqueued(
  tasks: CronTask[],
  dir?: string,
): Promise<void> {
  const root = dir ?? process.cwd();
  await mkdir(join(root, CONFIG_DIR), { recursive: true });
  // Strip the runtime-only `durable` and `agentId` flags
  // 実行時だけのフラグ `durable` と `agentId` を取り除く
  // 【補足】分割代入で 2 つを取り出し（`_` 始まりの名前は未使用の意図）、残り（...rest）だけを保存する。
  const body: CronFile = {
    tasks: tasks.map(({ durable: _durable, agentId: _agentId, ...rest }) => rest),
  };
  await writeFile(
    getCronFilePath(root),
    JSON.stringify(body, null, 2) + '\n',
    'utf-8',
  );
}

/**
 * Add what a completed run cost to a task's lifetime total.
 *
 * Called when the turn that executed a fired prompt ends, which is the first
 * moment the cost is known. The fire itself is counted separately by
 * {@link markCronTasksFired}, so a task that fires but never completes a turn
 * shows the fire and no cost — the honest reading of that state.
 *
 * File store only. A session task's spend is recorded in memory by
 * `CronManager.addTaskCredits`, which tries its own store first and falls
 * through to here.
 *
 * 日本語
 * 完了した実行のコストを、タスクの通算コストに加算する。
 *
 * 発火したプロンプトを実行したターンが終わったとき — コストが初めて分かる時点 — に呼ばれる。
 * 発火そのものは {@link markCronTasksFired} が別に数えるので、発火したがターンが完了しなかった
 * タスクは「発火あり・コスト無し」と表示される — その状態の正直な読み方である。
 *
 * ファイルストアのみ。セッションタスクの消費は `CronManager.addTaskCredits` がメモリ上で記録し、
 * 自分のストアを先に試してから、ここへ回ってくる。
 */
export async function addCronTaskCredits(
  id: string,
  credits: number,
  dir?: string,
): Promise<void> {
  if (!Number.isFinite(credits) || credits <= 0) return;

  await queueFileMutation(async () => {
    const tasks = await readCronTasks(dir);
    const task = tasks.find((t) => t.id === id);
    if (!task) return;
    task.creditsUsed = (task.creditsUsed ?? 0) + credits;
    await writeCronTasksUnqueued(tasks, dir);
  });
}

/**
 * Why a task has stopped, or null while it may still run.
 *
 * Returned rather than acted on so the caller decides what to say and to whom;
 * the same verdict drives the scheduler's stop, the panel's label, and the
 * message the model is told.
 *
 * 日本語
 * タスクが停止した理由。まだ実行してよい間は null。
 *
 * ここで処理まで行わずに返すだけにしているのは、何を誰に伝えるかを呼び出し側が決めるため。
 * 同じ判定結果が、スケジューラの停止、パネルのラベル、モデルに伝えるメッセージを動かす。
 * 【補足】`reason` の値で形が決まる判別可能ユニオン（discriminated union）。
 * `if (v?.reason === 'max-turns')` のように分岐すると、TS がそれぞれの型に絞り込んでくれる。
 */
export type CronBudgetVerdict =
  | { reason: 'max-turns'; limit: number; reached: number }
  | { reason: 'max-credits'; limit: number; reached: number }
  | null;

/**
 * Whether a task has spent its allowance.
 *
 * Turns are checked before credits so a task that hit both reports the one the
 * user is more likely to have set deliberately. Both compare with `>=`: the limit
 * is a ceiling to arrive at, not one to exceed.
 *
 * 日本語
 * タスクが予算を使い切ったかどうか。
 *
 * ターン数をクレジットより先に確認するので、両方に達したタスクは、ユーザーが意図的に設定した
 * 可能性が高い方を報告する。どちらも `>=` で比較する: 上限は「到達する」天井であり、「超える」
 * ものではない。
 * 【補足】cron-scheduler.ts の check() が発火の直前に呼ぶ。null 以外なら発火せずタスクを削除する。
 */
export function checkCronBudget(task: CronTask): CronBudgetVerdict {
  const fires = task.fireCount ?? 0;
  if (task.maxTurns !== undefined && fires >= task.maxTurns) {
    return { reason: 'max-turns', limit: task.maxTurns, reached: fires };
  }
  const credits = task.creditsUsed ?? 0;
  if (task.maxCredits !== undefined && credits >= task.maxCredits) {
    return { reason: 'max-credits', limit: task.maxCredits, reached: credits };
  }
  return null;
}

/**
 * Shape a task without deciding where it lives.
 *
 * Split out of the old `addCronTask` because "session store or file store" is a
 * per-session decision, and the session store belongs to whoever owns the
 * session. `CronManager.addTask` calls this and then routes the result;
 * the caller is responsible for having already validated the cron string.
 *
 * 日本語
 * 保存先を決めずに、タスクの形だけを作る。
 *
 * 旧 `addCronTask` から分離したのは、「セッションストアかファイルストアか」がセッションごとの
 * 判断で、セッションストアはそのセッションの所有者に属するからである。`CronManager.addTask` が
 * これを呼んでから結果を振り分ける。cron 文字列の検証は呼び出し側が事前に済ませておく責任がある。
 */
export function buildCronTask(
  cron: string,
  prompt: string,
  recurring: boolean,
  opts?: {
    permanent?: boolean;
    expiresAt?: number;
    /** Creating session identity — persisted on durable tasks for ownership. （作成したセッションの識別情報。所有権のため永続タスクに保存される） */
    owner?: { sessionId: string; pid: number; procStart: number };
    /** Stop after this many fires. （この回数だけ発火したら停止する） */
    maxTurns?: number;
    /** Stop once this many credits have been spent. （この量のクレジットを消費したら停止する） */
    maxCredits?: number;
    /** Identity snapshot inherited by each fired turn. （発火した各ターンが引き継ぐ識別情報のスナップショット） */
    customContext?: Readonly<Record<string, string>>;
  },
): CronTask {
  // Short ID — 8 hex chars is plenty for typical task counts
  // 短い ID — 通常のタスク数なら 16 進 8 文字で十分
  // 【補足】8 文字の 16 進数は jitterFrac() でジッター量の計算にも使われる。
  const task: CronTask = {
    id: randomUUID().slice(0, 8),
    cron,
    prompt,
    createdAt: Date.now(),
    ...(recurring ? { recurring: true } : {}),
    ...(opts?.permanent ? { permanent: true } : {}),
    ...(opts?.expiresAt !== undefined && !opts?.permanent ? { expiresAt: opts.expiresAt } : {}),
    ...(opts?.maxTurns !== undefined && opts.maxTurns > 0
      ? { maxTurns: opts.maxTurns }
      : {}),
    ...(opts?.maxCredits !== undefined && opts.maxCredits > 0
      ? { maxCredits: opts.maxCredits }
      : {}),
    ...(opts?.customContext !== undefined
      ? { customContext: Object.freeze({ ...opts.customContext }) }
      : {}),
  };
  // Durable tasks carry the creator fingerprint so other sessions in the
  // same workspace never auto-fire them (feedback: cross-session injection).
  // 永続タスクには作成者の指紋を持たせ、同じワークスペースの他のセッションが決して自動発火
  // しないようにする（フィードバック: セッションをまたいだ注入）。
  if (opts?.owner) {
    task.createdBySessionId = opts.owner.sessionId;
    task.createdByPid = opts.owner.pid;
    task.createdByProcStart = opts.owner.procStart;
  }
  return task;
}

/** Append an already-shaped task to the file store. （形を作り終えたタスクをファイルストアに追加する） */
export async function appendCronTask(
  task: CronTask,
  dir?: string,
): Promise<void> {
  await queueFileMutation(async () => {
    const tasks = await readCronTasks(dir);
    tasks.push(task);
    await writeCronTasksUnqueued(tasks, dir);
  });
}

/**
 * Re-bind a durable task to a new owning session (explicit claim from
 * /crontab). Returns false when the task id is not found in the file store.
 *
 * 日本語
 * 永続タスクを新しい所有者セッションに結び付け直す（/crontab からの明示的な claim）。
 * ファイルストアにそのタスク ID が無ければ false を返す。
 */
export async function claimCronTask(
  id: string,
  owner: { sessionId: string; pid: number; procStart: number },
  dir?: string,
): Promise<boolean> {
  return queueFileMutation(async () => {
    const tasks = await readCronTasks(dir);
    const task = tasks.find((t) => t.id === id);
    if (!task) return false;
    task.createdBySessionId = owner.sessionId;
    task.createdByPid = owner.pid;
    task.createdByProcStart = owner.procStart;
    await writeCronTasksUnqueued(tasks, dir);
    return true;
  });
}

/**
 * Remove file-backed tasks by id. No-op if none match (e.g. another session
 * raced us).
 *
 * File store only — `CronManager.removeTasks` sweeps its own session
 * store first and skips this entirely when every id was accounted for there.
 *
 * 日本語
 * ファイル保存のタスクを ID で削除する。一致するものが無ければ何もしない（例: 別のセッションが
 * 先に削除した）。
 *
 * ファイルストアのみ — `CronManager.removeTasks` は先に自分のセッションストアを掃除し、
 * すべての ID がそこで見つかればこれを呼ばない。
 */
export async function removeCronTasks(
  ids: string[],
  dir?: string,
): Promise<void> {
  if (ids.length === 0) return;
  const idSet = new Set(ids);
  await queueFileMutation(async () => {
    const tasks = await readCronTasks(dir);
    const remaining = tasks.filter((t) => !idSet.has(t.id));
    if (remaining.length === tasks.length) return;
    await writeCronTasksUnqueued(remaining, dir);
  });
}

/**
 * Stamp `lastFiredAt` on the given recurring tasks and write back. Batched
 * so N fires in one scheduler tick = one read-modify-write. Only touches
 * file-backed tasks — session tasks die with the process.
 *
 * Also advances `fireCount`. It rides on this write rather than getting one of
 * its own: the lifetime total is worth nothing if it costs an extra disk write
 * per fire.
 *
 * 日本語
 * 指定した繰り返しタスクに `lastFiredAt` を記録して書き戻す。スケジューラの 1 tick で N 件
 * 発火しても「読み込み → 変更 → 書き込み」が 1 回で済むようにまとめている。ファイル保存の
 * タスクにしか触れない — セッションタスクはプロセスと共に消える。
 *
 * `fireCount` も進める。専用の書き込みを持たずにこの書き込みに相乗りする: 発火ごとに余分な
 * ディスク書き込みが必要になるなら、通算回数に価値は無い。
 */
export async function markCronTasksFired(
  ids: string[],
  firedAt: number,
  dir?: string,
): Promise<void> {
  if (ids.length === 0) return;
  const idSet = new Set(ids);
  // The read and the write are one queued operation. Queueing only the write
  // would still let a concurrent mutation read the same tasks and overwrite this
  // one's stamps — serialised writes are not the same as an atomic update.
  // 読み込みと書き込みを 1 つのキュー操作にする。書き込みだけをキューに入れても、並行する変更が
  // 同じタスクを読んでこちらの記録を上書きできてしまう — 書き込みの直列化はアトミックな更新とは違う。
  await queueFileMutation(async () => {
    const tasks = await readCronTasks(dir);
    let changed = false;
    for (const t of tasks) {
      if (idSet.has(t.id)) {
        t.lastFiredAt = firedAt;
        t.fireCount = (t.fireCount ?? 0) + 1;
        changed = true;
      }
    }
    if (!changed) return;
    await writeCronTasksUnqueued(tasks, dir);
  });
}

/**
 * Update expiry settings for a file-backed task.
 * - `expiresAt: number` → set explicit expiry timestamp
 * - `expiresAt: undefined` + `permanent: true` → make permanent
 * - `expiresAt: undefined` + `permanent: false` → revert to default 7d expiry
 *
 * File store only — `CronManager.updateTaskExpiry` applies the same
 * update to a session task in memory when it has one.
 *
 * 日本語
 * ファイル保存のタスクの有効期限設定を更新する。
 * - `expiresAt: number` → 明示的な失効時刻を設定
 * - `expiresAt: undefined` ＋ `permanent: true` → 無期限にする
 * - `expiresAt: undefined` ＋ `permanent: false` → デフォルトの 7 日失効に戻す
 *
 * ファイルストアのみ — `CronManager.updateTaskExpiry` は、セッションタスクがあれば同じ更新を
 * メモリ上で適用する。
 * 【補足】`update.permanent || undefined` は false を undefined に変え、JSON にキーを残さないための書き方。
 */
export async function updateCronTaskExpiry(
  id: string,
  update: { expiresAt?: number; permanent?: boolean },
  dir?: string,
): Promise<boolean> {
  return queueFileMutation(async () => {
    const tasks = await readCronTasks(dir);
    const task = tasks.find((t) => t.id === id);
    if (!task) return false;
    if (update.permanent !== undefined) {
      task.permanent = update.permanent || undefined;
    }
    task.expiresAt = update.expiresAt;
    await writeCronTasksUnqueued(tasks, dir);
    return true;
  });
}

/**
 * The field-update rules for a task, shared by the file store and the session
 * store so the two cannot drift.
 *
 * `expiresAt` uses key-presence semantics: passing `expiresAt: undefined`
 * explicitly clears the field (e.g. when switching a task to permanent),
 * while omitting the key leaves it untouched.
 *
 * 日本語
 * タスクのフィールド更新ルール。ファイルストアとセッションストアで共有し、両者の挙動が
 * ずれないようにする。
 *
 * `expiresAt` は「キーの有無」で意味が変わる: `expiresAt: undefined` を明示的に渡すとフィールドを
 * 消す（例: タスクを無期限に切り替えるとき）。キー自体を省くと変更しない。
 * 【補足】`'expiresAt' in update` はキーの存在を調べる演算子。値が undefined でもキーがあれば true。
 */
export function applyCronTaskUpdate(
  task: CronTask,
  update: {
    cron?: string;
    prompt?: string;
    expiresAt?: number;
    permanent?: boolean;
    maxTurns?: number;
    maxCredits?: number;
  },
): void {
  if (update.cron !== undefined) task.cron = update.cron;
  if (update.prompt !== undefined) task.prompt = update.prompt;
  if (update.permanent !== undefined) task.permanent = update.permanent || undefined;
  if ('expiresAt' in update) task.expiresAt = update.expiresAt;
  // Key presence clears, as with expiresAt: passing the key explicitly
  // undefined removes the ceiling, while omitting it leaves it alone. A limit
  // has to be removable, or a typo in the panel would be permanent.
  // expiresAt と同じく、キーの存在で消去する: キーを明示的に undefined で渡すと上限を取り除き、
  // 省くと変更しない。上限は取り除けなければならない。さもないとパネルでの打ち間違いが永久に残る。
  if ('maxTurns' in update) task.maxTurns = update.maxTurns;
  if ('maxCredits' in update) task.maxCredits = update.maxCredits;
}

/**
 * Update arbitrary fields (cron, prompt, expiresAt, permanent, ceilings) on a
 * file-backed task.
 *
 * File store only — `CronManager.updateTask` tries its own store first
 * and applies {@link applyCronTaskUpdate} in memory when the task is there.
 *
 * 日本語
 * ファイル保存のタスクの任意のフィールド（cron, prompt, expiresAt, permanent, 上限）を更新する。
 *
 * ファイルストアのみ — `CronManager.updateTask` は先に自分のストアを試し、タスクがそこにあれば
 * メモリ上で {@link applyCronTaskUpdate} を適用する。
 */
export async function updateCronTask(
  id: string,
  update: {
    cron?: string;
    prompt?: string;
    expiresAt?: number;
    permanent?: boolean;
    maxTurns?: number;
    maxCredits?: number;
  },
  dir?: string,
): Promise<boolean> {
  return queueFileMutation(async () => {
    const tasks = await readCronTasks(dir);
    const task = tasks.find((t) => t.id === id);
    if (!task) return false;
    applyCronTaskUpdate(task, update);
    await writeCronTasksUnqueued(tasks, dir);
    return true;
  });
}

// ---------------------------------------------------------------------------
// Fire-time computation & jitter
// ---------------------------------------------------------------------------
// （日本語）発火時刻の計算とジッター（jitter）

/**
 * Next fire time in epoch ms for a cron string, strictly after `fromMs`.
 * Returns null if invalid or no match in the next 366 days.
 *
 * @param cron - A 5-field cron expression (e.g. "0 9 * * *")
 * @param fromMs - Epoch timestamp from which to find the next fire time (exclusive)
 * @returns Next fire time in epoch ms, or null if cron is invalid or unreachable
 *
 * 日本語
 * cron 文字列に対し、`fromMs` より厳密に後の次回発火時刻（epoch ミリ秒）を返す。
 * 不正な場合や、今後 366 日以内に一致が無い場合は null。
 * 【補足】@param cron は 5 フィールドの cron 式（例: "0 9 * * *"）、@param fromMs は探索の起点
 * （この時刻自体は含まない）、@returns は次回発火時刻または null。
 */
export function nextCronRunMs(cron: string, fromMs: number): number | null {
  const fields = parseCronExpression(cron);
  if (!fields) return null;
  const next = computeNextCronRun(fields, new Date(fromMs));
  return next ? next.getTime() : null;
}

/**
 * Cron scheduler tuning knobs for jitter and load balancing.
 * Defaults preserve pre-config behavior; callers may override for fleet-wide tuning.
 *
 * Jitter serves two purposes:
 * - Recurring tasks: spread fire times to avoid thundering herd
 * - One-shot tasks: fire slightly early on aligned minutes to spread system load
 *
 * 日本語
 * ジッターと負荷分散のための cron スケジューラの調整つまみ。
 * デフォルトは設定導入前の挙動を保つ。呼び出し側は全体（fleet-wide）の調整のために上書きできる。
 *
 * ジッターには 2 つの目的がある:
 * - 繰り返しタスク: 発火時刻を散らし、一斉アクセス（thundering herd）を避ける
 * - 1 回限りのタスク: キリのよい分（例: 0 分や 30 分）では少し早めに発火させ、システム負荷を分散する
 */
export type CronJitterConfig = {
  /** Recurring-task forward delay as a fraction of the interval between fires. （繰り返しタスクを後ろへずらす量。発火間隔に対する割合） */
  recurringFrac: number;
  /** Upper bound on recurring forward delay regardless of interval length. （間隔の長さに関わらない、繰り返しタスクの遅延の上限） */
  recurringCapMs: number;
  /** One-shot backward lead: maximum ms a task may fire early. （1 回限りタスクの前倒し: 早めてよい最大ミリ秒） */
  oneShotMaxMs: number;
  /** One-shot backward lead: minimum ms a task fires early. （1 回限りタスクの前倒し: 最低限早めるミリ秒） */
  oneShotFloorMs: number;
  /** Jitter fires landing on minutes where `minute % N === 0`. （`minute % N === 0` となる分に当たる発火だけをジッター対象にする） */
  oneShotMinuteMod: number;
  /** Recurring tasks auto-expire this many ms after creation (0 = unlimited). （繰り返しタスクは作成からこのミリ秒後に自動失効する（0 = 無制限）） */
  recurringMaxAgeMs: number;
};

// ─── Jitter timing constants ────────────────────────────────────────────────
// （日本語）ジッターのタイミング定数
const MS_PER_MINUTE = 60 * 1000;
const MS_PER_DAY = 24 * 60 * MS_PER_MINUTE;

/** Recurring tasks auto-expire after 7 days of inactivity. （繰り返しタスクは 7 日間の非アクティブ後に自動失効する。【注意: 実装との差異】実際の判定（cron-scheduler.ts の isRecurringTaskAged）は非アクティブ期間ではなく作成時刻（createdAt）からの経過時間で行う） */
const DEFAULT_RECURRING_MAX_AGE_MS = 7 * MS_PER_DAY;
/** Max forward delay for recurring tasks: 15 minutes. （繰り返しタスクの最大遅延: 15 分） */
const DEFAULT_RECURRING_CAP_MS = 15 * MS_PER_MINUTE;
/** Max early-fire window for one-shot tasks: 90 seconds. （1 回限りタスクを早めて発火できる最大幅: 90 秒） */
const DEFAULT_ONESHOT_MAX_MS = 90 * 1000;

// 【補足】デフォルト値: 繰り返しは「発火間隔の 10%（最大 15 分）」だけ後ろへずらし、
// 1 回限りは 30 分単位の時刻（:00, :30）に当たるときだけ「0〜90 秒」早める。
export const DEFAULT_CRON_JITTER_CONFIG: CronJitterConfig = {
  recurringFrac: 0.1,
  recurringCapMs: DEFAULT_RECURRING_CAP_MS,
  oneShotMaxMs: DEFAULT_ONESHOT_MAX_MS,
  oneShotFloorMs: 0,
  oneShotMinuteMod: 30,
  recurringMaxAgeMs: DEFAULT_RECURRING_MAX_AGE_MS,
};

/**
 * taskId is an 8-hex-char UUID slice → parse as u32 → [0, 1).
 * Stable across restarts, uniformly distributed.
 *
 * 日本語
 * taskId は UUID の先頭 16 進 8 文字 → 符号なし 32bit 整数として解析 → [0, 1) の値に変換する。
 * 再起動しても同じ値になり、一様に分布する。
 * 【補足】例: "80000000" → 0x80000000 / 2^32 = 0.5。ID が 16 進でなければ NaN になるので 0 にする。
 */
function jitterFrac(taskId: string): number {
  const frac = parseInt(taskId.slice(0, 8), 16) / 0x1_0000_0000;
  return Number.isFinite(frac) ? frac : 0;
}

/**
 * Same as nextCronRunMs, plus a deterministic per-task delay to avoid a
 * thundering herd when many sessions schedule the same cron string.
 *
 * Only used for recurring tasks. One-shot tasks use oneShotJitteredNextCronRunMs.
 *
 * 日本語
 * nextCronRunMs と同じだが、タスクごとに決まった遅延を加える。多数のセッションが同じ cron 文字列を
 * スケジュールしたときの一斉アクセス（thundering herd）を避けるため。
 *
 * 繰り返しタスク専用。1 回限りのタスクは oneShotJitteredNextCronRunMs を使う。
 * 【補足】計算例: "0 * * * *"（毎時）で jitterFrac=0.5 なら、次回 t1 と次々回 t2 の間隔 60 分の
 * 10% × 0.5 = 3 分遅らせる。上限は recurringCapMs（15 分）。
 */
export function jitteredNextCronRunMs(
  cron: string,
  fromMs: number,
  taskId: string,
  cfg: CronJitterConfig = DEFAULT_CRON_JITTER_CONFIG,
): number | null {
  const t1 = nextCronRunMs(cron, fromMs);
  if (t1 === null) return null;
  const t2 = nextCronRunMs(cron, t1);
  // No second match → nothing to proportion against, fire on t1.
  // 2 回目の一致が無い → 比率を掛ける基準が無いので t1 に発火する。
  if (t2 === null) return t1;
  const jitter = Math.min(
    jitterFrac(taskId) * cfg.recurringFrac * (t2 - t1),
    cfg.recurringCapMs,
  );
  return t1 + jitter;
}

/**
 * Same as nextCronRunMs, minus a deterministic per-task lead time when the
 * fire time lands on a minute boundary matching oneShotMinuteMod.
 *
 * One-shot tasks are user-pinned ("remind me at 3pm") so delaying them breaks
 * the contract — but firing slightly early is invisible and spreads the spike.
 *
 * 日本語
 * nextCronRunMs と同じだが、発火時刻が oneShotMinuteMod の倍数の分ちょうどに当たる場合は、
 * タスクごとに決まった時間だけ早める。
 *
 * 1 回限りのタスクはユーザーが時刻を指定したもの（「午後 3 時に知らせて」）なので、遅らせると
 * 約束を破ることになる — しかし少し早めるだけなら気付かれず、負荷の集中を分散できる。
 * 【補足】`Math.max(t1 - lead, fromMs)` で、早めた結果が起点より前（過去）にならないようにしている。
 */
export function oneShotJitteredNextCronRunMs(
  cron: string,
  fromMs: number,
  taskId: string,
  cfg: CronJitterConfig = DEFAULT_CRON_JITTER_CONFIG,
): number | null {
  const t1 = nextCronRunMs(cron, fromMs);
  if (t1 === null) return null;
  if (new Date(t1).getMinutes() % cfg.oneShotMinuteMod !== 0) return t1;
  const lead =
    cfg.oneShotFloorMs +
    jitterFrac(taskId) * (cfg.oneShotMaxMs - cfg.oneShotFloorMs);
  return Math.max(t1 - lead, fromMs);
}

/**
 * A task is "missed" when its next scheduled run (computed from createdAt or
 * lastFiredAt) is in the past. Surfaced to the user at startup.
 *
 * 日本語
 * 次回の予定実行時刻（createdAt または lastFiredAt から計算）が過去になっているタスクを
 * 「実行し損ねた（missed）」とみなす。起動時にユーザーへ知らせる。
 * 【補足】cron-scheduler.ts の load(true) が呼び、その中で 1 回限りのタスクだけに絞られる。
 */
export function findMissedTasks(tasks: CronTask[], nowMs: number): CronTask[] {
  return tasks.filter(t => {
    const anchor = t.lastFiredAt ?? t.createdAt;
    const next = nextCronRunMs(t.cron, anchor);
    return next !== null && next < nowMs;
  });
}
