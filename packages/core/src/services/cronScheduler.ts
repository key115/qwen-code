/**
 * Cron scheduler with optional durable (file-backed) task support.
 * In-memory jobs live and die with the process. Durable jobs persist
 * under the user runtime dir (~/.qwen/tmp/<project-hash>/) and survive
 * restarts.
 *
 * 日本語
 * 永続（ファイル保存）タスクに任意で対応する cron スケジューラー。
 * メモリ上のジョブはプロセスと運命を共にする。永続ジョブはユーザーの実行時ディレクトリ
 * （~/.qwen/tmp/<project-hash>/）配下に保存され、再起動後も生き残る。
 */

// 【補足】このファイルの役割（追加説明）:
// cron_create / cron_list / cron_delete ツール（packages/core/src/tools/cron-*.ts）、/loop の
// 自己ペース起床（tools/loop-wakeup.ts）、デーモンのスケジュールタスク機能を支える中核クラス CronScheduler。
// - 生成: packages/core/src/config/config.ts の Config.getCronScheduler()（セッションごとに 1 つ）。
// - 発火の受け手: start(onFire) で渡されるコールバック。CLI の対話 UI
//   （packages/cli/src/ui/hooks/use-llm-stream.ts）や ACP セッション
//   （packages/cli/src/acp-integration/session/Session.ts）が、発火したジョブの prompt を
//   ユーザー入力のようにモデルへ送る。
// - 主要な仕組み:
//   1. 1 秒ごとの tick() で、cron 式が現在の分に一致するジョブを発火（ジッター付き）
//   2. 永続タスクはタスクファイル（cronTasksFile.ts）に保存し、プロジェクト単位のロック
//      （cronTasksLock.ts）を持つセッションだけが発火させる。ロックの無いセッションは定期的に取得を試みる
//   3. ファイル監視（fs.watch）で他プロセスによる変更を検知してリロード
//   4. 所有者不在の間に期限が来たタスクは、引き継ぎ時に missed / catch-up / final として補填発火
//   5. ゲート（cron-gate.ts）付きタスクは、発火時にシェルコマンドを実行して届けるかどうかを決める
// 非同期処理の競合（停止後に続行する継続処理、書き込み中のリロード等）を防ぐためのガード用フィールドが多い。

import { closeFileWatcher } from '../utils/file-watcher-cleanup.js';
import * as fsSync from 'node:fs';
import * as path from 'node:path';

import { matches, nextFireTime, parseCron } from '../utils/cronParser.js';
import { humanReadableCron } from '../utils/cronDisplay.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { ToolNames } from '../tools/tool-names.js';
import type {
  CronGateRunOutcome,
  CronGateStatus,
  CronRunSessionOutcome,
  CronTaskDeletionHistory,
  CronTaskDeletionObservation,
  CronTaskDelivery,
  DurableCronTask,
} from './cronTasksFile.js';
import {
  addCronTask,
  annotateCronRunSession,
  cronTaskSessionDeletionId,
  cronTaskLegacyDeletionId,
  isCronTaskDeletionObservationIntact,
  CRON_TASKS_DISPLAY_PATH,
  appendCronRun,
  generateCronTaskId,
  getCronFilePath,
  readCronTasks,
  taskHasLegacyCondition,
  taskHasLegacyRunMode,
  updateCronTasks,
  withTaskGate,
} from './cronTasksFile.js';
import {
  buildGateBlockedNotice,
  buildGatedFirePrompt,
  buildGateFailureNotice,
  type CronGateResult,
  type CronGateRunner,
} from './cron-gate.js';
import { getErrorMessage } from '../utils/errors.js';
import { tryAcquireLock, releaseLock } from './cronTasksLock.js';

const debugLogger = createDebugLogger('CRON_SCHEDULER');

/** Max jobs the scheduler keeps in its in-memory map. Also the durable-task
 * load cap and the daemon route's per-file create cap — exported so all three
 * share one source of truth.
 * （スケジューラーがメモリ上のマップに保持するジョブの最大数。永続タスクの読み込み上限であり、
 * デーモンのルートでのファイルごとの作成上限でもある ―― 3 つが単一の定義を共有するよう export している） */
export const MAX_JOBS = 50;
export const DEFAULT_RECURRING_MAX_AGE_DAYS = 7;
// Recurring jobs auto-expire this long after creation by default (claw-code
// parity: covers "check my PRs every hour this week" while bounding how long
// a forgotten schedule keeps firing). Age is evaluated at fire time — an
// aged job fires one final time, then is deleted. Overridable per scheduler
// instance (see the constructor); Infinity disables expiry.
//
// 日本語
// 繰り返しジョブは、既定では作成からこの期間が経つと自動的に期限切れになる（claw-code と同等:
// 「今週は毎時 PR を確認して」をカバーしつつ、忘れられたスケジュールが発火し続ける期間に上限を設ける）。
// 経過時間は発火時に評価される ―― 期限を過ぎたジョブは最後に一度だけ発火し、その後削除される。
// スケジューラーのインスタンスごとに上書き可能（コンストラクタ参照）。Infinity で期限切れを無効化。
const DEFAULT_RECURRING_MAX_AGE_MS =
  DEFAULT_RECURRING_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;

/** Single owner of the recurring-expiry contract, shared with the config
 * layer: `0` and `Infinity` both disable expiry, positive values pass
 * through, and negative or NaN input falls back to `fallback`.
 * Unit-agnostic — the config layer normalizes days, the scheduler
 * constructor milliseconds.
 * （繰り返しジョブの期限切れ規約を一手に担う関数で、設定層と共有する: `0` と `Infinity` はどちらも
 * 期限切れを無効化し、正の値はそのまま通し、負の値や NaN は `fallback` に戻す。
 * 単位には依存しない ―― 設定層は日数を、スケジューラーのコンストラクタはミリ秒を正規化する）
 * 【補足】NaN は `value > 0` が false になるので fallback に落ちる。 */
export function normalizeRecurringMaxAge(
  value: number,
  fallback: number,
): number {
  if (value === 0) return Infinity;
  return value > 0 ? value : fallback;
}
// Recurring: up to 10% of period, capped at 15 minutes.
// 繰り返し: 周期の最大 10%、上限 15 分。
const MAX_RECURRING_JITTER_MS = 15 * 60 * 1000;
// One-shot: up to 90s early for jobs landing on :00 or :30.
// ワンショット: :00 または :30 に当たるジョブは最大 90 秒早める。
const MAX_ONESHOT_JITTER_MS = 90 * 1000;
// 【補足】ロック非保持時に所有権の取得を試みる間隔（5 秒）と、ファイル変更通知をまとめる待ち時間（300ms）。
const LOCK_PROBE_INTERVAL_MS = 5000;
const FILE_DEBOUNCE_MS = 300;
// Loop wakeups (self-paced /loop) align with Claude Code's ScheduleWakeup:
// the requested delay is clamped to [60, 3600] seconds, with a 1200s default
// heartbeat for non-finite input. Unlike cron jobs the fire time is exact
// (second resolution, not minute-rounded) and lives in a separate map — not
// subject to MAX_JOBS, never durable.
//
// 日本語
// ループの起床（自己ペースの /loop）は Claude Code の ScheduleWakeup に合わせている: 要求された
// 遅延は [60, 3600] 秒に丸め込まれ、有限でない入力には 1200 秒の既定ハートビートを使う。cron ジョブと
// 違い発火時刻は正確（分に丸めず秒単位）で、別のマップに保持される ―― MAX_JOBS の対象外で、決して永続化されない。
// 【補足】WAKEUP_CHAIN_MAX_AGE_MS は起床の連鎖全体に許す最大期間（24 時間）。
export const WAKEUP_MIN_SECONDS = 60;
export const WAKEUP_MAX_SECONDS = 3600;
const WAKEUP_DEFAULT_SECONDS = 1200;
const WAKEUP_CHAIN_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// 【補足】スケジューラーがメモリ上で扱うジョブ。永続タスク（DurableCronTask）から変換されたものと、
// セッション限定のものの両方を表す。onFire コールバックにはこの形で渡される。
//   - expiresAt: 繰り返しジョブの期限（作成時刻 + recurringMaxAgeMs）
//   - fireAtMs: 発火予定時刻（ワンショットや起床で使う）
//   - jitterMs: 発火時刻のずらし量（正なら遅らせ、負なら早める）
export interface CronJob {
  id: string;
  cronExpr: string;
  prompt: string;
  recurring: boolean;
  createdAt: number;
  expiresAt: number;
  fireAtMs?: number;
  lastFiredAt?: number;
  jitterMs: number;
  /** Persisted under ~/.qwen (per-project) — survives restarts. （~/.qwen 配下（プロジェクト単位）に保存され、再起動後も残る） */
  durable?: boolean;
  /**
   * Id of the session this durable task is bound to. When set, the task fires
   * ONLY in that session (independent of the per-project durable lock), so its
   * transcript is the task's run history; the lock owner never fires it. When
   * absent, the task uses the shared model: only the lock owner fires it.
   *
   * 日本語
   * この永続タスクが束縛されているセッションの ID。設定されている場合、タスクはそのセッションでのみ
   * 発火する（プロジェクト単位の永続ロックとは無関係）ので、そのトランスクリプトがタスクの実行履歴になる。
   * ロック所有者はこれを発火させない。無い場合は共有モデルを使う: ロック所有者だけが発火させる。
   */
  boundSessionId?: string;
  /** Whether a daemon-backed consumer should execute this fire in the bound
   * task session or dispatch it into a fresh child session.
   * （デーモン側の利用者が、この発火を束縛先のタスクセッションで実行するか、新しい子セッションに
   * ディスパッチするか） */
  sessionMode?: 'persistent' | 'per_run';
  /** Model service selected for a fresh per-run session. （per-run の新規セッション用に選択されたモデルサービス） */
  modelServiceId?: string;
  /** Named group assigned to a fresh per-run session. （per-run の新規セッションに割り当てる名前付きグループ） */
  groupId?: string;
  /** Human-readable task label used to name a fresh per-run session. （per-run の新規セッションの命名に使う、人間が読めるタスク名） */
  name?: string;
  /**
   * On a gated fire only: the task's own prompt, while `prompt` carries the
   * text the gate delivered (its output, or a failure notice). A fresh
   * per-run session is titled from this, as a manual run's is.
   *
   * 日本語
   * ゲート付きの発火でのみ設定される: タスク本来のプロンプト。このとき `prompt` には、ゲートが届けた
   * テキスト（その出力、または失敗通知）が入っている。per-run の新規セッションは、手動実行と同様に
   * これを基にタイトルが付けられる。
   */
  taskPrompt?: string;
  delivery?: CronTaskDelivery;
  /** Identifies one natural fire across persistence and session annotation. （永続化とセッション注記をまたいで、1 回の自然発火を識別する ID） */
  runId?: string;
  /** One-shot that was due while no owning session ran — fired late. （所有セッションが動いていない間に期限が来たワンショット ―― 遅れて発火した） */
  missed?: boolean;
  // 【補足】TODO 作業の連鎖 ID。発火したプロンプトを特定の TODO 作業の流れに紐付けるために
  // 利用側が使う【推測】。
  todoWorkChainId?: string;
  /**
   * Shell command the scheduler runs at each fire, outside the model: silence
   * skips the fire, output delivers it with the output attached. See
   * `cron-gate.ts`.
   *
   * 日本語
   * スケジューラーが各発火時にモデルの外で実行するシェルコマンド: 無出力なら発火をスキップし、
   * 出力があればその出力を添えて届ける。`cron-gate.ts` を参照。
   */
  gate?: string;
  gateStatus?: CronGateStatus;
  /**
   * In-memory only: `cron_create` confirmed this gate with the user or the
   * classifier in this process, so a default-mode session may run it
   * unattended. Never persisted — a reloaded task relies on rules or mode.
   *
   * 日本語
   * メモリ上のみ: このプロセス内で `cron_create` がユーザーまたは分類器にこのゲートを確認済みなので、
   * 既定モードのセッションでも無人で実行してよい。決して保存されない ―― 再読み込みされたタスクは
   * ルールまたはモードに頼る。
   */
  gateApproved?: boolean;
}

/**
 * A second-resolution, session-only one-shot wakeup used by self-paced
 * `/loop` (loop_wakeup). Kept separate from cron jobs: never persisted,
 * never counted against MAX_JOBS, fired at an exact ms (not minute-rounded).
 *
 * 日本語
 * 自己ペースの `/loop`（loop_wakeup）が使う、秒単位・セッション限定のワンショット起床。cron ジョブとは
 * 別に保持する: 決して保存されず、MAX_JOBS にも数えられず、正確なミリ秒時刻で発火する（分に丸めない）。
 */
interface SessionWakeup {
  id: string;
  fireAtMs: number;
  prompt: string;
  createdAt: number;
  todoWorkChainId?: string;
}

/**
 * Catch-up work detected at owner load/takeover, queued until an onFire
 * channel exists. The kind decides what delivery does afterwards:
 * 'missed' (one-shots, batched into a single confirm-first notification)
 * and 'final' (aged-out recurring, fired raw one last time) remove their
 * tasks from disk; 'catch-up' (overdue recurring, fired raw) persists the
 * lastFiredAt stamp instead — the task stays scheduled.
 *
 * 日本語
 * 所有者としての読み込み時／引き継ぎ時に検出した補填（catch-up）作業で、onFire の受け口ができるまで
 * キューに溜めておく。種類によって配信後の処理が決まる:
 * 'missed'（ワンショット。確認を先に求める 1 つの通知にまとめられる）と 'final'（期限切れの繰り返しジョブ。
 * 最後に一度そのまま発火する）はタスクをディスクから削除する。'catch-up'（期限超過の繰り返しジョブ。
 * そのまま発火する）は代わりに lastFiredAt の記録を保存する ―― タスクはスケジュールされたまま残る。
 */
type PendingFire =
  | { kind: 'missed'; tasks: DurableCronTask[] }
  | { kind: 'catch-up'; ids: string[] }
  | { kind: 'final'; jobs: CronJob[] };

/**
 * Deterministic hash from a string ID, returned as a positive integer.
 *
 * 日本語
 * 文字列 ID から決定的に求めたハッシュを正の整数で返す。
 * 【補足】Java の String.hashCode() と同じ 31 倍法。`| 0` で 32 ビット整数に切り詰めている。
 * 同じ ID なら毎回同じジッターになるようにするため（再起動しても発火時刻がぶれない）。
 */
function hashId(id: string): number {
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = (hash * 31 + id.charCodeAt(i)) | 0;
  }
  return Math.abs(hash);
}

/**
 * Derives a deterministic jitter offset from a job ID and its cron period.
 * Recurring jobs: up to 10% of period, capped at 15 minutes (added after fire time).
 * One-shot jobs landing on :00 or :30: up to 90s early (subtracted before fire time).
 * Other one-shot jobs: 0 jitter.
 *
 * 日本語
 * ジョブ ID と cron の周期から決定的なジッター（発火時刻のずらし量）を導出する。
 * 繰り返しジョブ: 周期の最大 10%、上限 15 分（発火時刻の後ろに加算）。
 * :00 または :30 に当たるワンショット: 最大 90 秒早める（発火時刻から減算）。
 * その他のワンショット: ジッター 0。
 * 【補足】多数のセッション／ユーザーが同じ「毎時 0 分」に一斉に LLM API を叩くのを分散させる目的【推測】。
 */
function computeJitter(
  id: string,
  cronExpr: string,
  recurring: boolean,
): number {
  const hash = hashId(id);

  if (recurring) {
    // Estimate period by computing two consecutive fire times
    // 連続する 2 つの発火時刻を求めて周期を推定する
    const now = new Date();
    try {
      const first = nextFireTime(cronExpr, now);
      const second = nextFireTime(cronExpr, first);
      const periodMs = second.getTime() - first.getTime();
      const tenPercent = periodMs * 0.1;
      const maxJitter = Math.min(tenPercent, MAX_RECURRING_JITTER_MS);
      return hash % Math.max(1, Math.floor(maxJitter));
    } catch {
      return 0;
    }
  }

  // One-shot: apply up to 90s early jitter only when the fire time lands
  // on :00 or :30 — the wall-clock marks humans round to. Checked on the
  // computed fire time rather than the raw minute field, so lists, steps,
  // and ranges that land on those marks are covered too (claw-code parity).
  //
  // 日本語
  // ワンショット: 発火時刻が :00 または :30 ―― 人が丸めがちな時刻 ―― に当たる場合だけ、最大 90 秒
  // 早めるジッターを適用する。cron の分フィールドそのものではなく計算後の発火時刻で判定するので、
  // それらの時刻に当たるリスト・ステップ・範囲指定もカバーされる（claw-code と同等）。
  try {
    const next = nextFireTime(cronExpr, new Date());
    if (next.getMinutes() % 30 === 0) {
      // Negative jitter = fire early
      // 負のジッター = 早めに発火
      return -(hash % MAX_ONESHOT_JITTER_MS);
    }
  } catch {
    // fall through
    // 何もせず下へ進む
  }

  return 0;
}

// 【補足】ジッター量を分単位に切り上げたもの。tick がスロット（発火すべき分）を見つけられる時間幅に使う。
function cronJitterWindowMinutes(jitterMs: number): number {
  return Math.ceil(Math.abs(jitterMs) / 60_000);
}

// 【補足】あるスロットの分（slotMinuteMs）が、現在の tick からジッター幅の範囲内に見えるかどうか。
function isCronSlotVisibleToTick(
  slotMinuteMs: number,
  currentMs: number,
  jitterMs: number,
): boolean {
  const currentMinute = new Date(currentMs);
  currentMinute.setSeconds(0, 0);
  return (
    Math.abs(currentMinute.getTime() - slotMinuteMs) <=
    cronJitterWindowMinutes(jitterMs) * 60_000
  );
}

// Single id scheme, shared with the daemon's scheduled-tasks route via
// cronTasksFile so route-created and tool-created durable tasks are
// indistinguishable on disk.
// 単一の ID 方式。cronTasksFile を介してデーモンの scheduled-tasks ルートと共有しているので、
// ルート作成とツール作成の永続タスクはディスク上で区別がつかない。
const generateId = generateCronTaskId;

// 【補足】起床の遅延秒数を [WAKEUP_MIN_SECONDS, WAKEUP_MAX_SECONDS] に丸め込む。NaN/Infinity は既定値。
// packages/core/src/tools/loop-wakeup.ts と packages/cli/src/serve/hosted-loop-session.ts からも使われる。
export function clampWakeupSeconds(delaySeconds: number): number {
  if (!Number.isFinite(delaySeconds)) return WAKEUP_DEFAULT_SECONDS;
  return Math.min(
    WAKEUP_MAX_SECONDS,
    Math.max(WAKEUP_MIN_SECONDS, Math.round(delaySeconds)),
  );
}

/**
 * Maps a wakeup onto the minimal CronJob shape onFire consumers read (they
 * only use `prompt`). cronExpr `@wakeup` marks its origin.
 *
 * 日本語
 * 起床を、onFire の利用側が読む最小限の CronJob の形に変換する（利用側は `prompt` しか使わない）。
 * cronExpr の `@wakeup` が起床由来であることを示す。
 */
function wakeupToJob(wakeup: SessionWakeup): CronJob {
  return {
    id: wakeup.id,
    cronExpr: '@wakeup',
    prompt: wakeup.prompt,
    recurring: false,
    createdAt: wakeup.createdAt,
    expiresAt: Infinity,
    fireAtMs: wakeup.fireAtMs,
    jitterMs: 0,
    todoWorkChainId: wakeup.todoWorkChainId,
  };
}

// 【補足】表示用にプロンプトを 60 文字以内（超える場合は 57 文字 + '...'）に切り詰める。
function truncatePrompt(prompt: string): string {
  return prompt.length > 60 ? prompt.slice(0, 57) + '...' : prompt;
}

// 【補足】永続タスクのマップ上のキー。同じタスク ID でも束縛先セッションが違えば別タスクとして扱うため、
// [sessionId, id] の JSON 文字列をキーにする（例: '[null,"abc12345"]'）。
function durableTaskKey(id: string, sessionId?: string | null): string {
  return JSON.stringify([sessionId ?? null, id]);
}

// 【補足】ジョブの jobs マップ上のキー。永続ジョブは durableTaskKey、セッション限定ジョブは ID そのもの。
function runtimeJobKey(job: CronJob): string {
  return job.durable ? durableTaskKey(job.id, job.boundSessionId) : job.id;
}

export class CronScheduler {
  // All jobs — session-only and durable — live in this one map.
  // すべてのジョブ ―― セッション限定も永続も ―― はこの 1 つのマップに入る。
  private jobs = new Map<string, CronJob>();
  // Loop wakeups live separately: second-resolution, never durable, never
  // counted against MAX_JOBS. Delivered through the same onFire as cron.
  // ループの起床は別に保持する: 秒単位で、決して永続化されず、MAX_JOBS にも数えない。
  // cron と同じ onFire を通じて届けられる。
  private wakeups = new Map<string, SessionWakeup>();
  // Start of the self-paced wakeup chain — a session-level 24h budget that
  // spans the whole session. Deliberately NOT reset when a wakeup fires or
  // is cancelled: re-arm leaves at most one pending wakeup, so resetting on
  // an empty map would restart the clock every fire and let a continuous
  // loop escape the cap. Reset only by stop()/destroy() (a new session).
  //
  // 日本語
  // 自己ペースの起床連鎖の開始時刻 ―― セッション全体にまたがる、セッション単位の 24 時間の予算。
  // 起床が発火・キャンセルされてもあえてリセットしない: 再設定では保留中の起床は最大 1 つしか残らないので、
  // マップが空になったときにリセットすると発火のたびに時計が再スタートし、連続するループが上限を
  // すり抜けてしまう。リセットするのは stop()/destroy()（新しいセッション）のときだけ。
  private wakeupChainStartedAt: number | null = null;
  // Set once disable() runs (the session's token-limit breaker). Permanent
  // for this scheduler's lifetime — distinct from a stopped-but-restartable
  // timer, so LoopWakeup can reject wakeups that would never fire.
  // disable()（セッションのトークン上限ブレーカー）が実行されたら一度だけ設定される。このスケジューラーの
  // 寿命の間ずっと有効 ―― 停止しても再開可能なタイマーとは区別され、LoopWakeup は決して発火しない
  // 起床を拒否できる。
  private _disabled = false;
  // 【補足】tick 用の setInterval タイマーと、start() で登録される発火コールバック。
  // `ReturnType<typeof setInterval>` は Node とブラウザで戻り値型が違うのを吸収する書き方。
  private timer: ReturnType<typeof setInterval> | null = null;
  private onFire: ((job: CronJob) => void) | null = null;
  // Guard a consumer installs when it cannot execute certain durable jobs. A
  // headless run can't expand a `.qwen/loop.md` sentinel, so it marks such
  // durable jobs skippable here: they are then neither fired NOR have their
  // persisted fired-state advanced (lastFiredAt stamp / one-shot removal),
  // leaving the tick for the owning interactive session instead of silently
  // consuming it for work the consumer never ran. Session-only jobs and durable
  // jobs in a consumer that can run them are unaffected (predicate unset/false).
  //
  // 日本語
  // 特定の永続ジョブを実行できない利用側が設定するガード。ヘッドレス実行は `.qwen/loop.md` の
  // センチネルを展開できないので、そのような永続ジョブをここでスキップ対象にする: すると発火もされず、
  // 保存済みの発火状態（lastFiredAt の記録／ワンショットの削除）も進められない。これにより、利用側が
  // 実行していない作業のために tick を黙って消費せず、所有する対話セッションに残しておける。
  // セッション限定ジョブや、実行できる利用側での永続ジョブには影響しない（述語が未設定か false）。
  private skipDurableFire: ((job: CronJob) => boolean) | null = null;

  // --- Durable (file-backed) support ---
  // --- 永続（ファイル保存）対応 ---
  private durableEnabled = false;
  // Bumped by stop(). Async durable work captures the value before each
  // await and bails if it changed — a continuation that resumes after
  // stop() must not install state (or keep a lock) that stop() already
  // cleaned up or can no longer see.
  // stop() で増やされる。非同期の永続処理は各 await の前にこの値を控えておき、変わっていたら中断する ――
  // stop() の後に再開した継続処理が、stop() が既に片付けた（あるいはもう見えない）状態を設定したり、
  // ロックを持ち続けたりしてはならない。
  // 【補足】世代番号（generation）によるキャンセル検知は、AbortController を使わない軽量な
  // 「古い非同期処理を無効化する」パターン。
  private durableGeneration = 0;
  private sessionId: string | null = null;
  // Distinguishes this scheduler's lock from one written by another
  // scheduler instance with the same pid+sessionId (session reload) —
  // adopting such a lock means owning a file whose unlink is in flight.
  // このスケジューラーのロックを、同じ pid+sessionId を持つ別のスケジューラーインスタンス
  // （セッションのリロード）が書いたロックと区別する ―― そのようなロックを採用すると、削除処理が
  // 進行中のファイルを所有することになってしまう。
  private readonly lockId = generateId();
  // Release from a previous stop() that may not have landed yet. A new
  // acquire must wait it out so it can't grab the doomed lock file.
  // 以前の stop() による、まだ完了していないかもしれない解放処理。新しい取得はその完了を待たなければ
  // ならない（消される運命のロックファイルを掴まないように）。
  private pendingRelease: Promise<void> | null = null;
  // 【補足】このセッションがプロジェクト単位の永続ロックを所有しているか（＝未束縛の永続タスクを発火させる担当か）。
  private isOwner = false;
  // Durable ids whose on-disk removal hasn't landed yet — a reload that
  // reads the file before the write completes must not resurrect them.
  // ディスク上の削除がまだ反映されていない永続 ID ―― 書き込み完了前にファイルを読むリロードが、
  // それらを復活させてはならない。
  private pendingRemoval = new Set<string>();
  // Durable ids whose initial on-disk write hasn't landed yet — a reload
  // that reads the file before the write completes must not reconcile
  // the live job away (or clear its pendingRemoval guard) as if it had
  // been deleted on disk.
  // 最初のディスク書き込みがまだ反映されていない永続 ID ―― 書き込み完了前にファイルを読むリロードが、
  // ディスク上で削除されたかのように生きているジョブを照合で消し去ったり、その pendingRemoval ガードを
  // 解除したりしてはならない。
  private pendingAdd = new Set<string>();
  // Durable one-shots this continuously-running scheduler loaded while it was
  // eligible to fire them. Cleared on stop so a later enable still treats
  // genuinely overdue work as missed.
  // この継続稼働中のスケジューラーが、発火させる資格を持っている間に読み込んだ永続ワンショット。
  // stop 時にクリアされるので、後で再有効化したときも本当に期限切れの作業は missed として扱われる。
  private armedDurableOneShots = new Set<string>();
  // Exact persisted snapshots for active per-run one-shots. The tick removes
  // such a task before its async fresh-session dispatch finishes; retain the
  // original so a rejected dispatch can put the unexecuted task back without
  // dropping route-only fields such as session ownership.
  // 実行中の per-run ワンショットの、保存されていたままの正確なスナップショット。tick はそのような
  // タスクを、新規セッションへの非同期ディスパッチが終わる前に削除してしまう。元の内容を保持しておけば、
  // ディスパッチが拒否されたときに、セッション所有権のようなルート専用フィールドを失わずに
  // 未実行のタスクを元に戻せる。
  private restorablePerRunOneShots = new Map<
    string,
    { task: DurableCronTask; index: number; runId?: string }
  >();
  // 【補足】発火により消費済み（ディスクから削除済み）の per-run ワンショットのキー集合。
  private consumedPerRunOneShots = new Set<string>();
  // The durable deletion observation recorded by the task-file mutation that
  // removed each consumed one-shot.
  // 消費済みの各ワンショットを削除したタスクファイル変更が記録した、永続的な削除の観測結果
  // （復元時に isCronTaskDeletionObservationIntact で比較する）。
  private consumedPerRunRemovalGenerations = new Map<
    string,
    CronTaskDeletionObservation
  >();
  // Ids of legacy tasks (a pre-removal `isolated` task with a `condition`
  // precondition) already reported as skipped, so the fail-closed remediation
  // breadcrumb is logged once per task rather than on every file reload.
  // スキップしたことを既に報告済みの旧タスク（`condition` 前提条件付きの、削除前の `isolated` タスク）の ID。
  // 安全側に倒した旨の対処案内を、ファイルのリロードのたびではなくタスクごとに 1 回だけログに出すため。
  private warnedLegacyConditionIds = new Set<string>();
  // Ids of bare `runMode: 'isolated'` legacy tasks already warned about — they
  // still run (no safety gate), so this is a one-time behavior-change notice.
  // 既に警告済みの、前提条件なし `runMode: 'isolated'` 旧タスクの ID ―― これらは引き続き実行される
  // （安全ゲートが無いため）ので、これは一度だけの動作変更の通知。
  private warnedLegacyRunModeIds = new Set<string>();
  // Durable ids whose lastFiredAt persist is in flight after a fire — the tick
  // (on-time) OR a catch-up delivery. A reload racing that async write reads the
  // stale disk stamp, so it must not re-detect and re-fire the same slot. Only
  // populated once a fire has actually been stamped/delivered, so a catch-up that
  // was merely buffered and then dropped never enters it and still re-detects.
  //
  // REF-COUNTED per id (not a plain Set): the same task can have two persists in
  // flight at once (it fired again before the first write landed). Clearing on
  // the FIRST settle would drop the guard while the second write is still
  // pending; the count keeps it until the LAST in-flight persist for that id
  // settles.
  //
  // LIMITATION: this guard is INSTANCE-scoped in-memory state. It protects
  // against a reload racing a persist WITHIN one scheduler. It does NOT survive
  // a new scheduler instance (daemon restart, keepalive revive, session reload):
  // a fresh instance starts with an empty map, so if the previous instance died
  // with a persist still in flight, the new one reads the stale on-disk stamp
  // and can re-fire that slot once. Fully closing that narrow cross-instance
  // window would need a durable stamp (in the tasks file or a lock file); it's
  // accepted here as a sub-second restart-timing edge.
  //
  // 日本語
  // 発火後の lastFiredAt の保存が進行中の永続 ID ―― tick（定刻）による発火でも、補填配信でもよい。
  // その非同期書き込みと競合するリロードは、ディスク上の古い記録を読むことになるので、同じスロットを
  // 再検出して再発火してはならない。実際に記録／配信された発火だけがここに入るので、バッファされただけで
  // 捨てられた補填は入らず、引き続き再検出される。
  //
  // ID ごとの参照カウント（単純な Set ではない）: 同じタスクが同時に 2 つの保存を進行中にすることがある
  // （最初の書き込みが反映される前に再度発火した場合）。最初の完了でクリアすると、2 つ目の書き込みが
  // まだ保留中なのにガードが外れてしまう。カウントを使えば、その ID の最後の進行中の保存が完了するまで保持される。
  //
  // 制限事項: このガードはインスタンス単位のメモリ上の状態。1 つのスケジューラー内で、リロードが保存と
  // 競合するのは防げる。新しいスケジューラーインスタンス（デーモン再起動、keepalive による復帰、
  // セッションのリロード）をまたいでは残らない: 新しいインスタンスは空のマップで始まるので、前のインスタンスが
  // 保存の進行中に死んだ場合、新しい方はディスク上の古い記録を読み、そのスロットを一度だけ再発火しうる。
  // このインスタンス間の狭い隙間を完全に塞ぐには永続的な記録（タスクファイルかロックファイル内）が必要で、
  // ここでは 1 秒未満の再起動タイミングの端のケースとして許容している。
  private firePersistPending = new Map<string, number>();

  // 【補足】firePersistPending の参照カウントを増やす／減らす（0 になったら削除）。
  private markFirePersistPending(ids: Iterable<string>): void {
    for (const id of ids) {
      this.firePersistPending.set(
        id,
        (this.firePersistPending.get(id) ?? 0) + 1,
      );
    }
  }

  private clearFirePersistPending(ids: Iterable<string>): void {
    for (const id of ids) {
      const next = (this.firePersistPending.get(id) ?? 0) - 1;
      if (next > 0) this.firePersistPending.set(id, next);
      else this.firePersistPending.delete(id);
    }
  }
  // 【補足】タスクファイルの変更監視、ロック取得の定期プローブ、ファイル変更通知のデバウンス用タイマー。
  private fileWatcher: fsSync.FSWatcher | null = null;
  private lockProbeTimer: ReturnType<typeof setInterval> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  // Test-only auto-fire timers (QWEN_CODE_TEST_CRON_FAST). Each timer
  // fires its job via forceFireJob after a short delay so integration
  // tests don't wait for the wall-clock minute boundary. Cleared on
  // stop()/destroy() so a session teardown never leaks a pending fire.
  // テスト専用の自動発火タイマー（QWEN_CODE_TEST_CRON_FAST）。各タイマーは短い遅延の後に
  // forceFireJob でジョブを発火させるので、結合テストが壁時計の分の境目を待たずに済む。
  // stop()/destroy() でクリアされるので、セッションの終了処理で保留中の発火が漏れることはない。
  private testFireTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // Catch-up work detected before start() installed onFire — flushed
  // through onFire as soon as it exists.
  // start() が onFire を設定する前に検出された補填作業 ―― onFire ができ次第、それを通して吐き出される。
  private pendingFires: PendingFire[] = [];
  // Fire-and-forget writes (tick persists, delivered missed-fire
  // removals), chained so stop() can hold the lock until they land — a
  // successor reading the file pre-write would re-run the same work.
  // 結果を待たない書き込み（tick による保存、配信済みの missed 発火の削除）を数珠つなぎにしたもの。
  // stop() がそれらの完了までロックを保持できるようにする ―― 書き込み前のファイルを読んだ後継者は、
  // 同じ作業を再実行してしまうため。
  // 【補足】`this.pendingPersist = this.pendingPersist.then(...)` の形で Promise を連結し、書き込みを
  // 順番に実行させる（簡易的な非同期キュー）。
  private pendingPersist: Promise<void> = Promise.resolve();

  /** Age after which recurring jobs expire, evaluated at fire time.
   * Infinity = never expire. Guarded in the constructor.
   * （繰り返しジョブが期限切れになる経過時間。発火時に評価する。Infinity = 期限切れなし。
   * コンストラクタで値を検査済み） */
  private readonly recurringMaxAgeMs: number;

  /** `projectRoot` anchors durable storage; without it only session-only
   * jobs work. Production constructs via `Config.getCronScheduler()`,
   * which always supplies it (and the configured `recurringMaxAgeMs`).
   * `normalizeRecurringMaxAge` owns the expiry contract for both this
   * constructor and the config layer: `0` and `Infinity` both mean
   * "never expire" — so a direct caller passing `0` gets disabled
   * expiry, not the default — while negative or NaN input falls back to
   * the 7-day default rather than expiring everything at birth.
   * （`projectRoot` は永続ストレージの基準。無い場合はセッション限定ジョブだけが動く。本番では
   * `Config.getCronScheduler()` 経由で生成され、常にこれ（と設定された `recurringMaxAgeMs`）が渡される。
   * `normalizeRecurringMaxAge` がこのコンストラクタと設定層の両方の期限切れ規約を担う: `0` と `Infinity` は
   * どちらも「期限切れなし」を意味する ―― したがって直接 `0` を渡した呼び出し側は既定値ではなく期限切れ無効に
   * なる ―― 一方、負の値や NaN は生成直後にすべてを期限切れにするのではなく、7 日の既定値に戻る）
   * 【補足】options.runGate はゲート実行関数（cron-gate.ts の createCronGateRunner() の戻り値）。 */
  constructor(
    private readonly projectRoot: string | null = null,
    recurringMaxAgeMs: number = DEFAULT_RECURRING_MAX_AGE_MS,
    options: { runGate?: CronGateRunner } = {},
  ) {
    this.recurringMaxAgeMs = normalizeRecurringMaxAge(
      recurringMaxAgeMs,
      DEFAULT_RECURRING_MAX_AGE_MS,
    );
    this.runGate = options.runGate ?? null;
  }

  /**
   * Runs a job's gate command (installed by `Config.getCronScheduler()`).
   * Without one, every gated fire is blocked: a gate that cannot be
   * evaluated must never degrade into "always fire".
   *
   * 日本語
   * ジョブのゲートコマンドを実行する関数（`Config.getCronScheduler()` が設定する）。
   * これが無い場合、ゲート付きの発火はすべてブロックされる: 評価できないゲートが「常に発火」に
   * 劣化することがあってはならない。
   */
  private readonly runGate: CronGateRunner | null;

  /** Gate runs in flight, by job id. A slot that matches while its gate is
   * still running is consumed without a second run; delete(), stop() and a
   * disk reload that drops the job abort the controller so a late result
   * delivers nothing. The job rides along for `sessionSize`: a one-shot or
   * final fire leaves the map before its gate runs.
   * （実行中のゲート（ジョブ ID ごと）。ゲートがまだ実行中のときに一致したスロットは、2 回目の実行をせずに
   * 消費される。delete()、stop()、およびジョブを落とすディスクからのリロードはコントローラを中断させるので、
   * 遅れて来た結果は何も届けない。ジョブも一緒に保持しているのは `sessionSize` のため: ワンショットや
   * final の発火は、ゲートが実行される前にマップから外れてしまう） */
  private readonly gatesInFlight = new Map<
    string,
    { controller: AbortController; job: CronJob }
  >();

  /** See {@link setGateSkippedListener}. （{@link setGateSkippedListener} を参照） */
  private gateSkippedListener: (() => void) | null = null;

  /** Gates confirmed for tasks not loaded yet, by task id. See
   * {@link approveGate}.
   * （まだ読み込まれていないタスクについて確認済みのゲート（タスク ID ごと）。{@link approveGate} を参照） */
  private readonly pendingGateApprovals = new Map<string, string>();

  /**
   * Creates a new session-only cron job. Returns the created job.
   * Throws if the max job limit is reached.
   *
   * 日本語
   * セッション限定の新しい cron ジョブを作成し、作成したジョブを返す。
   * ジョブ数の上限に達している場合は例外を投げる。
   * 【補足】呼び出し元: packages/core/src/tools/cron-create.ts（durable でない場合）。
   * createDurable() も内部でこれを使ってジョブを組み立てる。
   */
  create(
    cronExpr: string,
    prompt: string,
    recurring: boolean,
    gate?: string,
  ): CronJob {
    if (this.jobs.size >= MAX_JOBS) {
      throw new Error(
        `Maximum number of cron jobs (${MAX_JOBS}) reached. Delete some jobs first.`,
      );
    }

    const id = generateId();
    const now = Date.now();
    const jitterMs = computeJitter(id, cronExpr, recurring);

    const job: CronJob = {
      id,
      cronExpr,
      prompt,
      recurring,
      createdAt: now,
      expiresAt: recurring ? now + this.recurringMaxAgeMs : Infinity,
      // Prevent the scheduler from firing during the creation minute
      // 作成したその分の間にスケジューラーが発火させないようにする（その分の先頭を発火済みとみなす）
      lastFiredAt: now - (now % 60_000),
      jitterMs,
      ...(gate ? { gate } : {}),
    };

    this.jobs.set(id, job);

    // Test seam: when QWEN_CODE_TEST_CRON_FAST is set, schedule an
    // auto-fire for newly created session-only jobs so integration tests
    // don't wait up to 60s for the wall-clock minute boundary. The timer
    // fires once after the configured delay (default 5s), then the normal
    // tick takes over for subsequent fires of recurring jobs. Timers are
    // tracked in testFireTimers and cleared on stop()/destroy().
    //
    // 日本語
    // テスト用の差し込み口: QWEN_CODE_TEST_CRON_FAST が設定されている場合、新しく作成したセッション限定
    // ジョブの自動発火を予約し、結合テストが壁時計の分の境目まで最大 60 秒待たなくて済むようにする。
    // タイマーは設定された遅延（既定 5 秒）の後に一度だけ発火し、繰り返しジョブのその後の発火は通常の
    // tick が引き継ぐ。タイマーは testFireTimers で追跡し、stop()/destroy() でクリアする。
    if (process.env['QWEN_CODE_TEST_CRON_FAST'] === '1' && !job.durable) {
      const delayMs =
        Number(process.env['QWEN_CODE_TEST_CRON_DELAY_MS']) || 5000;
      const timer = setTimeout(() => {
        this.testFireTimers.delete(id);
        this.forceFireJob(id);
      }, delayMs);
      timer.unref();
      this.testFireTimers.set(id, timer);
      debugLogger.debug(
        `Test seam: auto-fire scheduled for job ${id} in ${delayMs}ms`,
      );
    }

    return job;
  }

  /**
   * Schedules a second-resolution, session-only one-shot wakeup for
   * self-paced `/loop`. Clamps `delaySeconds` to [60, 3600]; non-finite
   * input falls back to the default heartbeat. The fire time is exact (not
   * minute-rounded) and is not subject to MAX_JOBS. Returns the scheduling
   * outcome for the model (mirrors ScheduleWakeup's output).
   *
   * 日本語
   * 自己ペースの `/loop` 用に、秒単位でセッション限定のワンショット起床を予約する。`delaySeconds` は
   * [60, 3600] に丸め込み、有限でない入力は既定のハートビートに戻す。発火時刻は正確（分に丸めない）で、
   * MAX_JOBS の対象外。モデル向けに予約結果を返す（ScheduleWakeup の出力に合わせている）。
   * 【補足】保留中の起床は常に最大 1 つ: 新しく予約すると既存のものは置き換えられ、replacedId で通知される。
   * 呼び出し元: packages/core/src/tools/loop-wakeup.ts。
   */
  scheduleWakeup(
    delaySeconds: number,
    prompt: string,
    todoWorkChainId?: string,
  ): {
    id: string;
    scheduledFor: string;
    clampedDelaySeconds: number;
    wasClamped: boolean;
    replacedId: string | null;
  } {
    // Enforce the disabled invariant at the layer that owns it: a disabled
    // scheduler never fires, so a wakeup scheduled here would be a silent
    // zombie. LoopWakeup pre-checks `disabled` for a friendly message; this
    // guards any other caller.
    // 無効化の不変条件を、それを所有する層で強制する: 無効化されたスケジューラーは決して発火しないので、
    // ここで予約した起床は黙ったゾンビになってしまう。LoopWakeup は親切なメッセージのために事前に
    // `disabled` を確認するが、これはそれ以外の呼び出し元に対するガード。
    if (this._disabled) {
      throw new Error(
        'Cannot schedule a loop wakeup: the scheduler is disabled for this ' +
          'session. Restart the session to re-enable.',
      );
    }
    const clampedDelaySeconds = clampWakeupSeconds(delaySeconds);
    const roundedDelaySeconds = Number.isFinite(delaySeconds)
      ? Math.round(delaySeconds)
      : delaySeconds;
    const wasClamped =
      !Number.isFinite(delaySeconds) ||
      roundedDelaySeconds < WAKEUP_MIN_SECONDS ||
      roundedDelaySeconds > WAKEUP_MAX_SECONDS;
    const id = generateId();
    const now = Date.now();
    const fireAtMs = now + clampedDelaySeconds * 1000;
    const replacedWakeup = this.wakeups.values().next().value ?? null;
    const replacedId = replacedWakeup?.id ?? null;
    if (this.wakeupChainStartedAt === null) {
      this.wakeupChainStartedAt = now;
    }
    // Drop any prior pending wakeup before the budget check: a rejected
    // re-arm must leave nothing behind, or the stale wakeup (its fireAtMs now
    // in the past) would fire one iteration past the 24h limit it enforces.
    // 予算チェックの前に保留中の起床を捨てる: 拒否された再設定は何も残してはならない。さもないと
    // 古い起床（fireAtMs が既に過去）が、まさに強制しようとしている 24 時間の上限を 1 回分超えて発火してしまう。
    this.wakeups.clear();
    if (fireAtMs > this.wakeupChainStartedAt + WAKEUP_CHAIN_MAX_AGE_MS) {
      throw new Error(
        'Loop wakeup chain exceeded the 24h session limit. ' +
          'Omit LoopWakeup to end this loop, or start a new session.',
      );
    }
    if (replacedId) {
      debugLogger.debug(`Replacing pending wakeup ${replacedId}`);
    }
    this.wakeups.set(id, {
      id,
      fireAtMs,
      prompt,
      createdAt: now,
      todoWorkChainId,
    });
    debugLogger.debug(
      `Wakeup ${id} scheduled for ${new Date(fireAtMs).toISOString()} ` +
        `(delay=${clampedDelaySeconds}s)`,
    );
    return {
      id,
      scheduledFor: new Date(fireAtMs).toISOString(),
      clampedDelaySeconds,
      wasClamped,
      replacedId,
    };
  }

  /** Cancels a single pending wakeup. Returns true if it existed. （保留中の起床を 1 つキャンセルする。存在していれば true を返す） */
  cancelWakeup(id: string): boolean {
    const deleted = this.wakeups.delete(id);
    if (deleted) {
      debugLogger.debug(`Cancelled wakeup ${id}`);
    }
    return deleted;
  }

  /**
   * Cancels every pending wakeup; returns how many were cancelled. The
   * primitive behind a future loop-scoped "cancel all wakeups on abort".
   *
   * 日本語
   * 保留中の起床をすべてキャンセルし、キャンセルした数を返す。将来のループ単位の
   * 「中断時にすべての起床をキャンセル」を支える基本操作。
   * 【補足】packages/cli/src/ui/hooks/use-llm-stream.ts から呼ばれている。
   */
  cancelAllWakeups(): number {
    const count = this.wakeups.size;
    this.wakeups.clear();
    if (count > 0) debugLogger.debug(`Cancelled ${count} wakeup(s)`);
    return count;
  }

  /**
   * Creates a durable cron job: registered like any other job, and
   * persisted under ~/.qwen (per-project) so it survives restarts.
   * Throws if the job can't be persisted.
   *
   * 日本語
   * 永続 cron ジョブを作成する: 他のジョブと同様に登録し、さらに ~/.qwen 配下（プロジェクト単位）に
   * 保存して再起動後も残るようにする。保存できなければ例外を投げる。
   * 【補足】処理の流れ: create() でジョブを組み立て → 同じキーの既存ジョブがあれば元に戻して例外 →
   * キーを永続用（durableTaskKey）に付け替え → pendingAdd で書き込み中のリロードから守りつつ
   * addCronTask() でファイルに追加 → 失敗したらメモリからも消して例外を再送出。
   */
  async createDurable(
    cronExpr: string,
    prompt: string,
    recurring: boolean,
    gate?: string,
  ): Promise<CronJob> {
    if (!this.projectRoot) {
      throw new Error('Durable cron jobs require a project root.');
    }
    // create() installs synchronously, so preserve the incumbent reference.
    // create() は同期的にマップへ登録するので、既存（incumbent）の参照を控えておく。
    const previousJobs = new Map(this.jobs);
    const job = this.create(cronExpr, prompt, recurring, gate);
    const sessionIncumbent = previousJobs.get(job.id);
    if (sessionIncumbent) {
      this.jobs.set(job.id, sessionIncumbent);
      throw new Error(`scheduled task id already exists: ${job.id}`);
    }
    job.durable = true;
    const key = runtimeJobKey(job);
    const incumbent = previousJobs.get(key);
    if (incumbent) {
      this.jobs.delete(job.id);
      this.jobs.set(key, incumbent);
      throw new Error(`scheduled task id already exists: ${job.id}`);
    }
    this.jobs.delete(job.id);
    this.jobs.set(key, job);
    this.pendingAdd.add(key);
    try {
      await addCronTask(this.projectRoot, jobToDurableTask(job));
      if (
        !job.recurring &&
        this.durableEnabled &&
        this.#shouldFireDurable(job)
      ) {
        this.armedDurableOneShots.add(runtimeJobKey(job));
      }
    } catch (error) {
      this.jobs.delete(runtimeJobKey(job));
      throw error;
    } finally {
      this.pendingAdd.delete(runtimeJobKey(job));
    }
    return job;
  }

  // 【補足】`#` で始まるメソッドは JavaScript のプライベートメンバー（ECMAScript の真の private。
  // TypeScript の `private` 修飾子はコンパイル時のみのチェック）。
  // タスク ID と期待する束縛セッションから、jobs マップのキーとジョブを引く。永続ジョブを優先し、
  // 未束縛（expectedSessionId が null）の場合だけセッション限定ジョブにフォールバックする。
  #runtimeEntry(
    id: string,
    expectedSessionId: string | null,
  ): [string, CronJob | undefined] {
    const key = durableTaskKey(id, expectedSessionId);
    const durable = this.jobs.get(key);
    if (durable) return [key, durable];
    if (expectedSessionId !== null) return [key, undefined];
    const sessionJob = this.jobs.get(id);
    return sessionJob && !sessionJob.durable
      ? [id, sessionJob]
      : [key, undefined];
  }

  /**
   * Deletes a job by ID. Durable jobs are also removed from disk, unless
   * runtimeOnly is used by a caller whose file observation did not contain
   * this job; in that case durable runtime entries are left for watcher
   * reconciliation instead of risking a newly installed task. The caller
   * persists separate deletion intent. The removal is
   * awaited — reporting success while the on-disk entry could
   * survive would let the task resurface in another session or after a
   * restart. On write failure the job is restored and the error rethrown.
   * Returns false for a missing job or a runtimeOnly durable candidate, even
   * when a runtime entry exists.
   *
   * 日本語
   * ID でジョブを削除する。永続ジョブはディスクからも削除する。ただし、ファイルの観測にこのジョブが
   * 含まれていなかった呼び出し元が runtimeOnly を使う場合は例外: そのときは新しく登録されたタスクを
   * 消してしまう危険を冒さず、永続ジョブのメモリ上のエントリはファイル監視による照合に任せる。
   * 削除の意図は呼び出し元が別途保存する。削除は await される ―― ディスク上のエントリが残りうるのに
   * 成功を報告すると、タスクが別のセッションや再起動後に復活してしまう。書き込みに失敗したらジョブを
   * 元に戻し、エラーを再送出する。ジョブが無い場合や runtimeOnly の永続候補の場合は、メモリ上の
   * エントリが存在していても false を返す。
   * 【補足】該当ジョブが無く未束縛の場合は、同じ ID の起床（wakeup）のキャンセルも試みる。
   * 呼び出し元: packages/core/src/tools/cron-delete.ts、デーモンのルートなど。
   */
  async delete(
    id: string,
    expectedTaskSessionId: string | null = null,
    options?: { runtimeOnly?: boolean },
  ): Promise<boolean> {
    const [key, job] = this.#runtimeEntry(id, expectedTaskSessionId);
    // A zero-match file observation must not cancel a newly installed durable.
    // 一致ゼロのファイル観測が、新しく登録された永続ジョブをキャンセルしてはならない。
    if (options?.runtimeOnly && job?.durable) return false;
    // A gate still running for this job must deliver nothing afterwards:
    // delete takes effect immediately (safe-delete design).
    // このジョブでまだ実行中のゲートは、その後何も届けてはならない: 削除は即座に効く（安全な削除の設計）。
    this.abortGate(key);
    this.pendingGateApprovals.delete(key);
    if (!job) {
      this.restorablePerRunOneShots.delete(key);
      this.consumedPerRunOneShots.delete(key);
      this.consumedPerRunRemovalGenerations.delete(key);
      return typeof expectedTaskSessionId === 'string'
        ? false
        : this.cancelWakeup(id);
    }

    this.jobs.delete(key);
    if (job.durable && this.projectRoot && !options?.runtimeOnly) {
      this.pendingRemoval.add(key);
      try {
        await updateCronTasks(
          this.projectRoot,
          (tasks) =>
            tasks.filter(
              (task) =>
                task.id !== id ||
                (task.sessionId ?? null) !== (job.boundSessionId ?? null),
            ),
          { deletionIds: [key] },
        );
      } catch (error) {
        this.pendingRemoval.delete(key);
        this.jobs.set(key, job);
        throw error;
      }
    }
    this.restorablePerRunOneShots.delete(key);
    this.consumedPerRunOneShots.delete(key);
    this.consumedPerRunRemovalGenerations.delete(key);
    this.armedDurableOneShots.delete(key);
    return true;
  }

  /** Cancel a session-only cron without selecting a durable or wakeup sibling. （同じ ID の永続ジョブや起床を巻き込まずに、セッション限定の cron だけをキャンセルする） */
  cancelSessionCron(id: string): boolean {
    this.abortGate(id);
    this.pendingGateApprovals.delete(id);
    const job = this.jobs.get(id);
    if (!job || job.durable) return false;
    return this.jobs.delete(id);
  }

  /**
   * Returns all active jobs.
   *
   * 日本語
   * 有効なジョブをすべて返す（起床も CronJob の形に変換して含める）。
   */
  list(): CronJob[] {
    return [
      ...this.jobs.values(),
      ...[...this.wakeups.values()].map(wakeupToJob),
    ];
  }

  /**
   * Returns the number of active jobs and wakeups.
   *
   * 日本語
   * 有効なジョブと起床の数を返す。
   * 【補足】`get size()` はゲッター（プロパティのように `scheduler.size` で読める）。
   */
  get size(): number {
    return this.jobs.size + this.wakeups.size;
  }

  /**
   * Returns the number of session-only (non-durable) jobs. Headless mode
   * keys its hold-open loop on this: durable jobs outlive the process by
   * design and never fire without lock ownership, so they must not pin it.
   *
   * 日本語
   * セッション限定（永続でない）ジョブの数を返す。ヘッドレスモードは、プロセスを開いたまま待つループの
   * 判定にこれを使う: 永続ジョブは設計上プロセスより長生きし、ロックを所有しないと発火しないので、
   * プロセスを引き止めてはならない。
   */
  get sessionSize(): number {
    // Pending wakeups count: a self-paced loop must hold the headless
    // process open until its wakeup fires (and re-arms), mirroring CC's
    // "call to keep alive / omit to end".
    // 保留中の起床も数える: 自己ペースのループは、起床が発火する（そして再設定される）まで
    // ヘッドレスプロセスを開いておかなければならない。CC の「呼べば生かす／呼ばなければ終わる」に合わせている。
    let count = this.wakeups.size;
    for (const job of this.jobs.values()) {
      if (!job.durable) count++;
    }
    // A session-only one-shot or final fire leaves the map before its gate
    // runs; until that gate settles the fire is still this session's work.
    // セッション限定のワンショットや final の発火は、ゲートが実行される前にマップから外れる。
    // そのゲートの結果が確定するまでは、その発火はまだこのセッションの仕事である。
    for (const { job } of this.gatesInFlight.values()) {
      if (!job.durable && !this.jobs.has(runtimeJobKey(job))) count++;
    }
    return count;
  }

  /**
   * Whether any gate is still running, durable jobs included. A started gate
   * is a fire this process has already consumed — a durable catch-up's stamp
   * is on disk before its gate decides — so headless mode waits for it even
   * though durable jobs otherwise never pin the process.
   * Scoped reads also retain shared/unbound and session-only gates, which may
   * belong to this controller rather than to another bound session.
   *
   * 日本語
   * 永続ジョブも含め、実行中のゲートがあるかどうか。開始したゲートは、このプロセスが既に消費した発火である
   * ―― 永続の補填発火の記録は、ゲートが判定する前にディスクに書かれている ―― ので、永続ジョブは本来
   * プロセスを引き止めないが、ヘッドレスモードはこれを待つ。
   * セッションを指定した問い合わせでも、共有／未束縛のゲートとセッション限定のゲートは対象に含める。
   * それらは他の束縛先セッションではなく、このコントローラのものである可能性があるため。
   */
  hasGatesInFlight(ownerSessionId?: string): boolean {
    if (ownerSessionId === undefined) {
      return this.gatesInFlight.size > 0;
    }
    for (const { job } of this.gatesInFlight.values()) {
      if (job.boundSessionId === ownerSessionId) return true;
      if (job.boundSessionId !== undefined) continue;
      if (job.durable && ownerSessionId !== this.sessionId) continue;
      if (this.sessionId !== null && ownerSessionId !== this.sessionId) {
        continue;
      }
      return true;
    }
    return false;
  }

  /**
   * Enables durable cron support. Loads tasks from disk and watches the
   * tasks file in every session — durable tasks are project-level, so
   * cron_list/cron_delete must see them regardless of which session owns
   * the lock. The lock only gates firing.
   *
   * 日本語
   * 永続 cron 対応を有効にする。どのセッションでもディスクからタスクを読み込み、タスクファイルを監視する ――
   * 永続タスクはプロジェクト単位なので、どのセッションがロックを所有していても cron_list/cron_delete から
   * 見えなければならない。ロックが制御するのは発火だけ。
   * 【補足】処理手順:
   *   1. 前回 stop() の解放処理が残っていれば完了を待つ
   *   2. ロック取得を試みる（成否で isOwner が決まる）
   *   3. ファイル監視を開始してから初回読み込み（所有者なら missed/catch-up 処理も行う）
   *   4. 所有者でなければ LOCK_PROBE_INTERVAL_MS ごとに取得を試み、取れたら missed 処理付きで再読み込み
   * 各 await の後で durableGeneration を確認し、途中で stop() されていたら後始末して抜ける。
   * 呼び出し元: packages/cli/src/ui/hooks/use-llm-stream.ts（対話 UI）、
   * packages/cli/src/acp-integration/session/Session.ts（ACP）、packages/cli/src/nonInteractiveCli.ts（ヘッドレス）。
   */
  async enableDurable(sessionId: string): Promise<void> {
    if (this.durableEnabled) return;
    const projectRoot = this.projectRoot;
    if (!projectRoot) return;
    this.durableEnabled = true;

    this.sessionId = sessionId;
    const generation = this.durableGeneration;

    try {
      if (this.pendingRelease) {
        await this.pendingRelease;
        this.pendingRelease = null;
        if (generation !== this.durableGeneration) return;
      }

      const acquired = await tryAcquireLock(
        projectRoot,
        sessionId,
        this.lockId,
      );
      if (generation !== this.durableGeneration) {
        // stop() ran during the acquire — it saw isOwner=false and couldn't
        // release this lock, so hand it back here.
        // 取得中に stop() が実行された ―― stop() は isOwner=false を見たのでこのロックを解放できなかった。
        // ここで返却する。
        this.releaseLateAcquisition(acquired, projectRoot, sessionId);
        return;
      }
      this.isOwner = acquired;

      // Watch before the initial load: a task another session persists
      // between the load's file read and watcher registration would emit no
      // event we'd see, leaving it dormant on disk until the next change or
      // restart. Registering first means any such write triggers a reload,
      // and the watcher's 300ms debounce serializes that reload after this
      // initial load rather than racing it. stop() closes the watcher, so a
      // generation change during the load below is still cleaned up.
      //
      // 日本語
      // 初回読み込みの前に監視を始める: 読み込みのファイル読み取りから監視登録までの間に別のセッションが
      // 保存したタスクは、こちらが受け取るイベントを発生させず、次の変更か再起動までディスク上で眠ったままに
      // なってしまう。先に登録しておけば、そのような書き込みはリロードを引き起こし、監視の 300ms デバウンスに
      // よってそのリロードはこの初回読み込みと競合せず、その後に直列化される。stop() は監視を閉じるので、
      // 下の読み込み中に世代が変わっても後始末される。
      this.startFileWatcher(projectRoot);

      // Missed one-shots and overdue-recurring catch-ups are handled by
      // the owner alone — a non-owner load must not fire (or delete)
      // tasks the live owner is managing.
      // 期限切れのワンショット（missed）と期限超過の繰り返しジョブの補填（catch-up）は所有者だけが扱う ――
      // 所有者でない読み込みが、生きている所有者が管理しているタスクを発火（や削除）させてはならない。
      await this.loadFileTasks(this.isOwner);
      if (generation !== this.durableGeneration) {
        // stop() ran during the load (releasing the lock and closing the
        // watcher) — bail before installing the takeover probe.
        // 読み込み中に stop() が実行された（ロックを解放し監視を閉じた）―― 引き継ぎ用プローブを設定する前に抜ける。
        return;
      }

      if (!this.isOwner) {
        // Probe periodically to take over if the owner dies.
        // unref() so this timer doesn't prevent process exit in headless mode.
        // 所有者が死んだら引き継げるよう、定期的にプローブする。
        // unref() により、このタイマーがヘッドレスモードでのプロセス終了を妨げないようにする。
        this.lockProbeTimer = setInterval(() => {
          void tryAcquireLock(projectRoot, sessionId, this.lockId)
            .then((acquired) => {
              if (generation !== this.durableGeneration) {
                // stop() ran while this probe was in flight.
                // このプローブの実行中に stop() が実行された。
                this.releaseLateAcquisition(acquired, projectRoot, sessionId);
                return;
              }
              if (acquired && !this.isOwner) {
                this.isOwner = true;
                if (this.lockProbeTimer) {
                  clearInterval(this.lockProbeTimer);
                  this.lockProbeTimer = null;
                }
                // Already loaded and watching — reload once with missed-task
                // handling for one-shots that went stale while no owner ran.
                // Separate promise from the outer .catch chain, so guard its
                // own rejection — an unhandled one crashes Node >=22.
                // 既に読み込み済みで監視中 ―― 所有者不在の間に古くなったワンショットのために、missed 処理付きで
                // 一度だけ再読み込みする。外側の .catch の連鎖とは別の Promise なので、それ自身の reject を
                // 捕まえる ―― 未処理の reject は Node 22 以降でプロセスをクラッシュさせる。
                void this.loadFileTasks(true).catch((err) => {
                  debugLogger.warn(`Cron takeover reload failed: ${err}`);
                });
              }
            })
            .catch((err) => {
              // tryAcquireLock rethrows non-EEXIST errors (EACCES/EIO on
              // the lock path); without this handler a transient blip
              // becomes an unhandled rejection and crashes the process.
              // The next probe interval retries.
              // tryAcquireLock は EEXIST 以外のエラー（ロックパスでの EACCES/EIO）を再送出する。この
              // ハンドラが無いと一時的な不具合が未処理の reject になり、プロセスがクラッシュする。
              // 次のプローブ間隔で再試行される。
              debugLogger.warn(`Cron lock probe failed: ${err}`);
            });
        }, LOCK_PROBE_INTERVAL_MS);
        this.lockProbeTimer.unref();
      }
    } catch (error) {
      // Failed setup must not leave durable mode half-on: the guard at
      // the top would turn every later enableDurable() into a no-op for
      // the session's lifetime. Skip if stop() already reset the state
      // (a newer enable may own it by now).
      // 設定に失敗したら永続モードを中途半端にオンのまま残してはならない: 冒頭のガードによって、
      // セッションの寿命の間、以降の enableDurable() がすべて何もしなくなってしまう。stop() が既に
      // 状態をリセットしていればスキップする（今ではより新しい enable が所有しているかもしれない）。
      if (generation === this.durableGeneration) {
        if (this.isOwner) {
          this.pendingRelease = releaseLock(
            projectRoot,
            sessionId,
            this.lockId,
          );
          this.isOwner = false;
        }
        this.durableEnabled = false;
        this.sessionId = null;
      }
      throw error;
    }
  }

  /**
   * Hands back a lock acquired by an await that resumed after stop() —
   * unless a newer enableDurable() for the same session is already active
   * on this scheduler, in which case the lock is exactly the one it owns
   * (acquisition is idempotent per pid+sessionId+lockId) and releasing
   * would pull it out from under it.
   *
   * 日本語
   * stop() の後に再開した await が取得したロックを返却する ―― ただし、同じセッションに対するより新しい
   * enableDurable() がこのスケジューラーで既に有効な場合を除く。その場合、そのロックはまさにそちらが
   * 所有しているもの（取得は pid+sessionId+lockId ごとに冪等）であり、解放すると足元から引き抜いてしまう。
   */
  private releaseLateAcquisition(
    acquired: boolean,
    projectRoot: string,
    sessionId: string,
  ): void {
    if (!acquired) return;
    if (this.durableEnabled && this.sessionId === sessionId) return;
    this.pendingRelease = releaseLock(projectRoot, sessionId, this.lockId);
  }

  // 【補足】タスクファイルを読み込み、メモリ上の jobs と照合（reconcile）する中心処理。
  // handleMissed が true（所有者として読み込む場合）なら、所有者不在の間に期限が来たタスクの
  // 補填発火（missed / catch-up / final）も検出する。enableDurable()、引き継ぎ時、ファイル変更時に呼ばれる。
  private async loadFileTasks(handleMissed: boolean): Promise<void> {
    const projectRoot = this.projectRoot;
    if (!projectRoot) return;
    const generation = this.durableGeneration;
    let read: DurableCronTask[];
    try {
      read = await readCronTasks(projectRoot);
    } catch {
      // readCronTasks maps only a missing file to []; anything thrown
      // here is a real read failure (EACCES/EIO/...) or a corrupted file
      // (malformed JSON throws rather than reading as empty). Treating
      // either as an empty schedule would wipe every loaded durable job
      // and clear pendingRemoval guards whose removals are still in
      // flight; keep the current view and let a later reload retry.
      //
      // Breadcrumb: keeping the prior view means an edit that hasn't loaded
      // yet — a just-disabled or just-deleted durable task — keeps firing
      // until a later reload succeeds. Rare (needs a read failure exactly
      // between the write and this reload), but otherwise silent.
      //
      // 日本語
      // readCronTasks が [] にするのはファイルが無い場合だけ。ここで投げられるものは本物の読み込み失敗
      // （EACCES/EIO など）か、壊れたファイル（不正な JSON は空として読まずに例外を投げる）である。
      // どちらかを空のスケジュールとして扱うと、読み込み済みの永続ジョブがすべて消え、削除がまだ進行中の
      // pendingRemoval ガードもクリアされてしまう。現在のビューを保持し、後のリロードで再試行させる。
      //
      // 手がかり: 以前のビューを保持するということは、まだ読み込まれていない編集 ―― 無効化・削除された
      // ばかりの永続タスク ―― が、後のリロードが成功するまで発火し続けることを意味する。まれ（書き込みと
      // このリロードのちょうど間で読み込みに失敗する必要がある）だが、そうでなければ気づかれない。
      if (this.jobs.size > 0) {
        // eslint-disable-next-line no-console -- operator-facing breadcrumb for a silent scheduler/disk divergence
        console.warn(
          'CronScheduler: durable tasks reload failed; keeping the previous ' +
            'schedule (a just-disabled or -deleted task may keep firing until ' +
            'the next successful reload).',
        );
      }
      return;
    }
    if (generation !== this.durableGeneration) {
      // stop() ran during the read. Bail before any side effects:
      // buffering a missed fire now would plant a ghost that a later
      // start() flushes — delivering (and deleting) work this session
      // already disowned.
      // 読み込み中に stop() が実行された。副作用を起こす前に抜ける: ここで missed 発火をバッファすると、
      // 後の start() が吐き出す幽霊を仕込むことになる ―― このセッションが既に手放した作業を配信
      // （して削除）してしまう。
      return;
    }
    // Entries whose cron no longer parses (hand-edited or corrupted
    // file) are skipped but left on disk: installing one would make the
    // tick's matches() throw from the interval, while dropping it from
    // the file would discard what the user wrote over a typo.
    //
    // Disabled tasks (enabled === false) are skipped the same way — the
    // management UI's off switch must stop firing without losing the
    // task's config. Treating them as absent here is what makes the
    // toggle effective: the reconcile below deletes any live job whose id
    // is no longer in this filtered set, so toggling off removes the job,
    // and toggling on reinstalls it on the next watcher reload. Absent
    // `enabled` counts as enabled, so tool-created tasks keep firing.
    // Legacy safety gate — FAIL CLOSED. A task written by an older version as
    // `runMode: 'isolated'` with a `condition` precondition only fired when the
    // guard evaluated YES. That mode is gone, and `durableTaskToJob` no longer
    // carries `condition`, so such a task would now fire inline and
    // UNCONDITIONALLY — silently changing a safety gate ("only run if X") into
    // "always run", with no user edit. Skip these entirely (left on disk, like
    // an unparseable-cron entry) so the removal can never turn a guarded task
    // into a runaway one; the user re-creates it if they still want it.
    //
    // 日本語
    // cron 式がもう解析できないエントリ（手編集や破損したファイル）はスキップするがディスクには残す:
    // 登録すると tick の matches() がインターバル内で例外を投げてしまい、ファイルから消すとタイプミス
    // 1 つでユーザーが書いたものを捨ててしまうため。
    //
    // 無効化されたタスク（enabled === false）も同様にスキップする ―― 管理 UI のオフスイッチは、タスクの
    // 設定を失わずに発火を止めなければならない。ここでそれらを「存在しない」と扱うことがトグルを効かせる
    // 仕組み: 下の照合処理は、この絞り込み後の集合に ID が無くなった生きているジョブを削除するので、オフにすると
    // ジョブが消え、オンにすると次の監視リロードで再登録される。`enabled` が無い場合は有効とみなすので、
    // ツール作成のタスクは発火し続ける。
    // 旧安全ゲート ―― 安全側に倒す（FAIL CLOSED）。旧バージョンが `condition` 前提条件付きの
    // `runMode: 'isolated'` として書いたタスクは、ガードが YES と評価したときだけ発火していた。そのモードは
    // もう無く、`durableTaskToJob` は `condition` を引き継がないので、そのようなタスクは今やインラインで
    // 無条件に発火してしまう ―― ユーザーが何も編集していないのに、安全ゲート（「X のときだけ実行」）が
    // 「常に実行」に黙って変わってしまう。これらは完全にスキップし（解析できない cron のエントリと同様に
    // ディスクには残す）、機能の削除によって保護されていたタスクが暴走するタスクに変わることが決して
    // ないようにする。まだ必要ならユーザーが作り直す。
    const tasks = read.filter((t) => {
      if (!hasParseableCron(t) || t.enabled === false) return false;
      if (taskHasLegacyCondition(t)) {
        if (!this.warnedLegacyConditionIds.has(t.id)) {
          this.warnedLegacyConditionIds.add(t.id);
          // eslint-disable-next-line no-console -- operator-facing remediation breadcrumb for a silently-disabled task
          console.warn(
            `CronScheduler: scheduled task ${t.id} carries a legacy precondition ` +
              `(isolated run mode was removed) and will NOT fire — recreate it if ` +
              `you still want it to run.`,
          );
        }
        return false;
      }
      // A bare `runMode: 'isolated'` task (no precondition) has no safety gate,
      // so it still fires — but no longer in a fresh per-run session; it now
      // accumulates history in its bound session. It runs, but warn once so an
      // operator who relied on the clean slate knows why runs now differ.
      // 前提条件の無い `runMode: 'isolated'` タスクには安全ゲートが無いので発火は続ける ―― ただし実行ごとの
      // 新規セッションではなく、束縛先セッションに履歴を蓄積するようになる。実行はするが一度だけ警告し、
      // まっさらな環境に頼っていた運用者が、なぜ実行結果が変わったのか分かるようにする。
      if (taskHasLegacyRunMode(t) && !this.warnedLegacyRunModeIds.has(t.id)) {
        this.warnedLegacyRunModeIds.add(t.id);
        // eslint-disable-next-line no-console -- operator-facing behavior-change breadcrumb
        console.warn(
          `CronScheduler: scheduled task ${t.id} was created with the removed ` +
            `'isolated' run mode; it now runs in its bound session (history ` +
            `accumulates across runs). Recreate it and call create_sub_session ` +
            `from the prompt for per-run isolation.`,
        );
      }
      return true;
    });

    const now = Date.now();
    const missedOneShots: DurableCronTask[] = [];
    const catchUpIds: string[] = [];
    const finalTasks: DurableCronTask[] = [];
    // Detect missed / catch-up work for the tasks THIS session is responsible
    // for — a scoped pass that now runs regardless of lock ownership. A task
    // bound to this session is caught up here even when another session holds
    // the lock; an unbound task is caught up only when this session IS the lock
    // owner (`handleMissed`); a task bound to another session is that session's
    // responsibility and skipped.
    //
    // 日本語
    // このセッションが責任を持つタスクについて missed / catch-up の作業を検出する ―― 今ではロック所有の
    // 有無にかかわらず実行される、範囲を絞った処理。このセッションに束縛されたタスクは、他のセッションが
    // ロックを持っていてもここで補填される。未束縛のタスクは、このセッションがロック所有者である場合
    // （`handleMissed`）だけ補填される。他のセッションに束縛されたタスクはそのセッションの責任なのでスキップする。
    // 【補足】判定: anchor（繰り返しは lastFiredAt か createdAt、ワンショットは createdAt）から次の発火時刻を求め、
    // それが現在より過去なら期限超過（overdue）。ワンショット → missed、作成から recurringMaxAgeMs 以上
    // 経過した（max age 超過の）繰り返し → final、それ以外の繰り返し → catch-up。
    {
      for (const t of tasks) {
        const key = durableTaskKey(t.id, t.sessionId);
        // A task whose on-disk removal is already in flight (deleted via
        // cron_delete, or a just-delivered fire) is gone, not missed.
        // ディスク上の削除が既に進行中のタスク（cron_delete で削除されたか、配信されたばかりの発火）は
        // 消えたのであって、missed ではない。
        if (this.pendingRemoval.has(key)) continue;
        const responsibleForMissed =
          typeof t.sessionId === 'string' && t.sessionId.length > 0
            ? t.sessionId === this.sessionId
            : handleMissed;
        if (!responsibleForMissed) continue;
        // A task that already fired this session — on-time via the tick OR as a
        // catch-up — but whose lastFiredAt persist hasn't landed yet must not be
        // re-detected: any reload racing that async write (e.g. a foreign write
        // — another task's manual run, a rename, an unarchive — tripping the
        // watcher) would otherwise read the stale disk lastFiredAt and fire the
        // same slot a second time. (A catch-up merely buffered then dropped is
        // NOT in this set, so it still re-detects from disk — intended recovery.)
        // このセッションで既に発火した ―― tick による定刻発火でも補填発火でも ―― が、lastFiredAt の保存が
        // まだ反映されていないタスクは、再検出してはならない: その非同期書き込みと競合するリロード（例えば
        // 外部の書き込み ―― 別タスクの手動実行、名前変更、アーカイブ解除 ―― が監視を作動させた場合）は、
        // そうしないとディスク上の古い lastFiredAt を読み、同じスロットを 2 回発火させてしまう。
        // （バッファされただけで捨てられた補填はこの集合に入っていないので、ディスクから再検出される ―― 意図した回復動作。）
        if (this.firePersistPending.has(key)) continue;
        const jitter = computeJitter(t.id, t.cron, t.recurring);
        const anchor = t.recurring
          ? (t.lastFiredAt ?? t.createdAt)
          : t.createdAt;
        const nextFire = computeNextFireMs(t.cron, anchor, jitter);
        if (nextFire === null || nextFire >= now) continue;
        // A live scheduler may reload after another one-shot rewrites the shared
        // tasks file but before this armed job's next 1s tick. Leave that brief
        // handoff to the tick, but recover it as missed once the slot is stale.
        // 稼働中のスケジューラーは、別のワンショットが共有タスクファイルを書き換えた後、この準備済みジョブの
        // 次の 1 秒 tick より前にリロードすることがある。その短い引き渡しは tick に任せ、スロットが古くなって
        // から missed として回収する。
        if (
          !t.recurring &&
          this.timer !== null &&
          this.armedDurableOneShots.has(key) &&
          isCronSlotVisibleToTick(nextFire - jitter, now, jitter)
        )
          continue;
        if (!t.recurring) {
          // Missed one-shots are delivered as one batched confirm-first
          // notification: the task file is project-controlled, and
          // executing a prompt read from it would bypass the approval
          // gate cron_create runs at scheduling time. Wrapping at
          // delivery covers every consumer — interactive, headless, and
          // ACP enqueue whatever `prompt` holds.
          // missed のワンショットは、確認を先に求める 1 つのまとまった通知として配信する: タスクファイルは
          // プロジェクトが制御しうるもので、そこから読んだプロンプトを実行すると、cron_create がスケジュール時に
          // 行う承認ゲートを迂回してしまう。配信時に包めば、すべての利用側をカバーできる ―― 対話、ヘッドレス、
          // ACP はいずれも `prompt` に入っているものをそのままキューに入れるため。
          missedOneShots.push(t);
        } else if (now - t.createdAt >= this.recurringMaxAgeMs) {
          // Aged out while overdue — fires raw one final time, then is
          // deleted (same contract as an aged fire from the tick loop).
          // Warn with the creation time: a lowered recurringMaxAgeMs
          // (settings change or a dropped env override) retroactively
          // expires long-lived tasks here, and once deleted they cannot
          // be recovered — this log is the only breadcrumb. console
          // rather than debugLogger: debug file logging is usually off
          // in the daemon deployments where this matters, and the
          // deletion is irreversible.
          //
          // 日本語
          // 期限超過のまま期限切れ（max age 超過）になった ―― 最後に一度そのまま発火し、その後削除される
          // （tick ループでの期限切れ発火と同じ規約）。作成時刻を添えて警告する: recurringMaxAgeMs を下げると
          // （設定変更や環境変数による上書きの削除）、長期間のタスクがここで遡って期限切れになり、削除されると
          // 復旧できない ―― このログが唯一の手がかりになる。debugLogger ではなく console を使うのは、
          // これが問題になるデーモン環境ではデバッグのファイルログは通常オフであり、削除は取り消せないため。
          // eslint-disable-next-line no-console -- operator-facing breadcrumb for an unrecoverable deletion
          console.warn(
            `Durable cron task ${t.id} (created ${new Date(
              t.createdAt,
            ).toISOString()}) is past the recurring max age at load; ` +
              'it will fire one final time and be deleted.',
          );
          finalTasks.push(t);
        } else {
          // Overdue recurring — fire raw once now and resume the normal
          // schedule (claw-code parity: "check my PRs every 30m"
          // restarted after lunch checks promptly instead of waiting
          // for the next aligned window).
          // 期限超過の繰り返し ―― 今すぐそのまま一度発火させ、通常のスケジュールを再開する（claw-code と同等:
          // 「30 分ごとに PR を確認」を昼食後に再開したら、次の区切りの時刻を待たずにすぐ確認する）。
          catchUpIds.push(key);
        }
      }
      // The install loop below skips these via pendingRemoval. The
      // on-disk removal is deferred to delivery (fireOrBuffer / the
      // start() flush): removing at detection would lose the task
      // outright if stop() dropped the buffered fire before any onFire
      // existed.
      // 下の登録ループは pendingRemoval によってこれらをスキップする。ディスク上の削除は配信時
      // （fireOrBuffer / start() での吐き出し）まで遅らせる: 検出時に削除すると、onFire ができる前に
      // stop() がバッファされた発火を捨てた場合、タスクをまるごと失ってしまう。
      for (const t of [...missedOneShots, ...finalTasks]) {
        const key = durableTaskKey(t.id, t.sessionId);
        this.pendingRemoval.add(key);
        this.armedDurableOneShots.delete(key);
        // A prior non-owner load may have installed this task as a
        // live job — drop it, or the now-owning tick could fire it a
        // second time before the on-disk removal propagates back
        // through the watcher reload.
        // 以前の所有者でない読み込みが、このタスクを生きたジョブとして登録しているかもしれない ―― それを
        // 落とす。さもないと、ディスク上の削除が監視リロードを通じて戻ってくる前に、今や所有者となった
        // tick が 2 回目の発火をさせてしまう。
        this.jobs.delete(key);
      }
    }

    // Reconcile disk state into the job map. lastFiredAt is carried
    // forward from the in-memory entry — an in-flight persist may not
    // have landed yet, and regressing it would double-fire.
    // ディスクの状態をジョブマップに照合する。lastFiredAt はメモリ上のエントリから引き継ぐ ――
    // 進行中の保存がまだ反映されていないかもしれず、値を巻き戻すと二重発火してしまう。
    const diskIds = new Set(
      tasks.map((task) => durableTaskKey(task.id, task.sessionId)),
    );
    // Jobs mid-createDurable are on their way to disk — treat them as
    // present so this reload doesn't delete the live job it can't see yet.
    // createDurable の途中のジョブはディスクへ書き込まれる途中 ―― 存在するものとして扱い、このリロードが
    // まだ見えない生きたジョブを削除しないようにする。
    for (const id of this.pendingAdd) diskIds.add(id);
    for (const id of this.restorablePerRunOneShots.keys()) {
      if (!diskIds.has(id) && !this.consumedPerRunOneShots.has(id)) {
        this.restorablePerRunOneShots.delete(id);
      }
    }
    for (const job of this.jobs.values()) {
      const key = runtimeJobKey(job);
      if (job.durable && !diskIds.has(key)) {
        this.jobs.delete(key);
        this.armedDurableOneShots.delete(key);
        // Disabled or deleted through the file (another session, the
        // daemon's task controls): the running gate is cancelled like
        // delete() cancels it, not left to finish and be dropped.
        // ファイル経由で（別セッションやデーモンのタスク操作によって）無効化・削除された: 実行中のゲートは、
        // 完了させてから捨てるのではなく、delete() と同様にキャンセルする。
        this.abortGate(key);
      }
    }
    for (const id of this.pendingRemoval) {
      if (!diskIds.has(id)) this.pendingRemoval.delete(id);
    }
    // Cap durable installs against a DURABLE-ONLY budget, not the combined
    // job map. Session-only jobs (cron_create with durable:false) must not
    // crowd out durable tasks the daemon route already accepted onto disk —
    // otherwise a create that returned 201 would silently never load/fire in a
    // session that happens to hold session-only jobs. This matches the route's
    // MAX_SCHEDULED_TASKS (also MAX_JOBS), so a successful create is loadable.
    // A hand-edited/force-committed file with hundreds of durable entries is
    // still bounded here (only brand-new ids count; updates don't grow it).
    //
    // 日本語
    // 永続ジョブの登録数は、ジョブマップ全体ではなく「永続ジョブだけ」の予算で上限を設ける。セッション限定
    // ジョブ（durable:false の cron_create）が、デーモンのルートが既にディスクへ受け入れた永続タスクを
    // 押し出してはならない ―― さもないと、201 を返した作成が、たまたまセッション限定ジョブを持つセッションでは
    // 黙って読み込まれず発火もしなくなる。これはルートの MAX_SCHEDULED_TASKS（これも MAX_JOBS）と一致するので、
    // 成功した作成は読み込み可能。手編集や強制コミットで数百の永続エントリを持つファイルも、ここで上限が
    // かかる（数えるのは新規 ID だけで、更新では増えない）。
    let durableJobCount = 0;
    for (const j of this.jobs.values()) if (j.durable) durableJobCount++;
    for (const task of tasks) {
      const key = durableTaskKey(task.id, task.sessionId);
      if (this.pendingRemoval.has(key)) continue;
      const existing = this.jobs.get(key);
      if (!existing && durableJobCount >= MAX_JOBS) {
        debugLogger.warn(
          `Durable task ${task.id} skipped — durable cap (${MAX_JOBS}) reached.`,
        );
        continue;
      }
      // The command changed under a running gate: its result would describe
      // a gate the task no longer has.
      // 実行中のゲートのコマンドが変更された: その結果は、タスクがもう持っていないゲートについてのものになる。
      if (existing?.gate && existing.gate !== task.gate) {
        this.abortGate(key);
      }
      const job = durableTaskToJob(task, this.recurringMaxAgeMs, existing);
      // 【補足】読み込み前に approveGate() で承認されていたゲートなら、内容が一致する場合のみ承認済みにする。
      // 実行中のゲートがあれば、その対象ジョブを新しいオブジェクトに差し替え、runId と承認状態を引き継ぐ。
      // per-run ワンショットは、ディスパッチ失敗時に復元できるよう元のタスクとファイル内の位置を控えておく。
      const approvedGate = this.pendingGateApprovals.get(key);
      if (approvedGate !== undefined) {
        this.pendingGateApprovals.delete(key);
        if (approvedGate === job.gate) job.gateApproved = true;
      }
      if (existing?.lastFiredAt !== undefined) {
        job.lastFiredAt = Math.max(existing.lastFiredAt, job.lastFiredAt ?? 0);
      }
      const inFlight = this.gatesInFlight.get(key);
      if (inFlight && inFlight.job === existing) {
        job.runId = inFlight.job.runId;
        job.gateApproved = inFlight.job.gateApproved;
        inFlight.job = job;
      }
      this.jobs.set(key, job);
      if (!task.recurring && task.sessionMode === 'per_run') {
        this.restorablePerRunOneShots.set(key, {
          task,
          runId:
            existing?.runId ?? this.restorablePerRunOneShots.get(key)?.runId,
          index: read.findIndex(
            (candidate) =>
              candidate.id === task.id &&
              (candidate.sessionId ?? null) === (task.sessionId ?? null),
          ),
        });
      } else {
        this.restorablePerRunOneShots.delete(key);
        this.consumedPerRunOneShots.delete(key);
      }
      if (!task.recurring && this.#shouldFireDurable(job)) {
        this.armedDurableOneShots.add(key);
      } else {
        this.armedDurableOneShots.delete(key);
      }
      if (!existing) durableJobCount++;
    }

    const nowMinuteMs = now - (now % 60_000);
    // Stamp catch-up jobs with the current minute before delivery so the
    // tick loop can't fire a matched minute at or before the catch-up
    // (processJob skips slots <= lastFiredAt). The stamp is persisted at
    // delivery; until then it's memory-only, so a dropped buffer just
    // means a later enable re-detects the catch-up from disk.
    // 配信前に、補填ジョブに現在の分を記録しておき、tick ループが補填以前の一致した分を発火させない
    // ようにする（processJob は lastFiredAt 以下のスロットをスキップする）。この記録は配信時に保存される。
    // それまではメモリ上だけなので、バッファが捨てられても、後の enable がディスクから補填を再検出するだけで済む。
    if (catchUpIds.length > 0) {
      for (const id of catchUpIds) {
        const job = this.jobs.get(id);
        if (job) job.lastFiredAt = nowMinuteMs;
      }
    }

    if (missedOneShots.length > 0) {
      this.fireOrBuffer({ kind: 'missed', tasks: missedOneShots });
    }
    if (catchUpIds.length > 0) {
      this.fireOrBuffer({ kind: 'catch-up', ids: catchUpIds });
    }
    if (finalTasks.length > 0) {
      // A final job is rebuilt from the task record, so the lastFiredAt it
      // carries is the *previous* fire (or null). Stamp this one the way
      // catch-up does: CronFire documents lastFiredAt as the minute of this
      // fire, and the consumer renders it as "Triggered at" — or, left
      // undefined, falls back to its own clock at delivery, which a buffered
      // fire makes arbitrarily late.
      // final ジョブはタスクの記録から作り直されるので、持っている lastFiredAt は「前回の」発火（または null）。
      // 補填と同じようにこの発火を記録する: CronFire は lastFiredAt をこの発火の分として説明しており、
      // 利用側はそれを「Triggered at」として表示する ―― 未定義のままだと配信時の自分の時計にフォールバック
      // するが、バッファされた発火ではそれがいくらでも遅くなりうる。
      this.fireOrBuffer({
        kind: 'final',
        jobs: finalTasks.map((t) => {
          const job = durableTaskToJob(t, this.recurringMaxAgeMs);
          job.lastFiredAt = nowMinuteMs;
          return job;
        }),
      });
    }
  }

  /**
   * Delivers catch-up work through the normal onFire channel, or holds
   * it until start() installs one. Delivery is what removes a missed or
   * final task from disk (and what persists a catch-up stamp) — a
   * buffered fire leaves disk state untouched, so a stop() that drops
   * the buffer loses nothing.
   *
   * 日本語
   * 補填作業を通常の onFire の経路で配信するか、start() がそれを設定するまで保持する。missed や final の
   * タスクをディスクから削除する（そして補填の記録を保存する）のは配信である ―― バッファされた発火は
   * ディスクの状態に触れないので、バッファを捨てる stop() があっても何も失われない。
   */
  private fireOrBuffer(pending: PendingFire): void {
    if (this.onFire) {
      this.deliverPending(pending, this.onFire);
    } else {
      this.pendingFires.push(pending);
    }
  }

  // 【補足】PendingFire の種類ごとに配信処理を行う。switch の default で `never` 型に代入しているのは
  // 網羅性チェック（exhaustiveness check）: ユニオンに新しい種類が増えて case を書き忘れると
  // コンパイルエラーになる（Java の sealed + switch パターンマッチの網羅性チェックに相当）。
  private deliverPending(
    pending: PendingFire,
    onFire: (job: CronJob) => void,
  ): void {
    switch (pending.kind) {
      case 'missed': {
        // One batched notification for every one-shot missed in this
        // load (claw-code parity) — one model turn and one confirmation
        // flow instead of N separate prompts. The carrier job exists to
        // satisfy the onFire shape; consumers only read prompt/missed.
        // Same skip as catch-up/final: partition out durable one-shots
        // this consumer can't run (e.g. a loop.md sentinel in a headless
        // run). They are not notified and, critically, left on disk (not
        // in removeMissedFromDisk) so the owning interactive session still
        // surfaces and runs them instead of losing the task permanently.
        //
        // 日本語
        // このロードで missed となったすべてのワンショットについて、まとめて 1 つの通知にする（claw-code と同等）
        // ―― N 個の別々のプロンプトではなく、1 回のモデルターンと 1 回の確認フローで済む。運び役（carrier）の
        // ジョブは onFire の形を満たすためだけに存在し、利用側は prompt/missed しか読まない。
        // catch-up/final と同じスキップ: この利用側が実行できない永続ワンショット（例えばヘッドレス実行での
        // loop.md センチネル）は分けて除外する。それらは通知されず、そして決定的に重要なことに、ディスクに残される
        // （removeMissedFromDisk に入れない）ので、所有する対話セッションが引き続き表示・実行でき、タスクを
        // 永久に失うことがない。
        const skipped: DurableCronTask[] = [];
        const runnable = pending.tasks.filter((t) => {
          const job = durableTaskToJob(t, this.recurringMaxAgeMs);
          // `job.durable &&` mirrors catch-up/final/tick — durableTaskToJob always
          // sets durable, so it's a no-op today, but keeps the four skip sites
          // identical so a future non-durable carrier can't be silently dropped.
          // `job.durable &&` は catch-up/final/tick に合わせたもの ―― durableTaskToJob は常に durable を
          // 設定するので今は何の効果もないが、4 つのスキップ箇所を同一に保ち、将来の永続でない運び役が
          // 黙って落とされないようにしている。
          if (job.durable && this.skipDurableFire?.(job)) {
            debugLogger.debug(
              `Skipping durable job ${t.id} (missed): consumer cannot run it`,
            );
            skipped.push(t);
            return false;
          }
          return true;
        });
        // A skipped sentinel stays on disk (not in removeMissedFromDisk) for its
        // interactive owner — so drop its pendingRemoval guard too. Left set, it
        // would sit out of BOTH the job map and disk reconciliation forever;
        // cleared, the next loadFileTasks re-installs it (the intended
        // "defer to the owning session" path).
        // スキップしたセンチネルは対話の所有者のためにディスクに残す（removeMissedFromDisk に入れない）――
        // なので、その pendingRemoval ガードも外す。設定したままだと、ジョブマップとディスク照合の両方から
        // 永久に外れてしまう。クリアすれば、次の loadFileTasks が再登録する（意図した「所有セッションに任せる」経路）。
        for (const task of skipped) {
          this.pendingRemoval.delete(durableTaskKey(task.id, task.sessionId));
        }
        if (runnable.length > 0) {
          // The carrier is SYNTHETIC: its prompt is a notification about every
          // task in `runnable`, not the command of any one of them.
          // 運び役は合成されたもの: その prompt は `runnable` 内のすべてのタスクについての通知であり、
          // どれか 1 つのタスクの命令ではない。
          const carrier = durableTaskToJob(
            runnable[0]!,
            this.recurringMaxAgeMs,
          );
          onFire({
            ...carrier,
            prompt: buildMissedCronNotification(runnable),
            missed: true,
            delivery: undefined,
          });
          this.removeMissedFromDisk(runnable);
        }
        break;
      }
      case 'catch-up': {
        const fired: string[] = [];
        for (const id of pending.ids) {
          const job = this.jobs.get(id);
          if (!job) continue; // deleted while buffered （バッファ中に削除された）
          if (job.durable && !this.#shouldFireDurable(job)) continue;
          // Same skip as the tick loop (job.durable && …): a durable job this
          // consumer can't run is not fired and not stamped (left out of
          // persistCatchUpStamps), so its overdue schedule survives for the
          // owning session.
          // tick ループと同じスキップ（job.durable && …）: この利用側が実行できない永続ジョブは発火も記録も
          // されない（persistCatchUpStamps から外れる）ので、期限超過のスケジュールは所有セッションのために残る。
          if (job.durable && this.skipDurableFire?.(job)) {
            debugLogger.debug(
              `Skipping durable job ${job.id} (catch-up): consumer cannot run it`,
            );
            continue;
          }
          this.fire(job, onFire, 'catch-up');
          fired.push(id);
        }
        this.persistCatchUpStamps(fired);
        break;
      }
      case 'final': {
        const fired: Array<Pick<DurableCronTask, 'id' | 'sessionId'>> = [];
        for (const job of pending.jobs) {
          if (job.durable && !this.#shouldFireDurable(job)) {
            this.pendingRemoval.delete(runtimeJobKey(job));
            continue;
          }
          // Same skip as the tick loop (job.durable && …): a skipped durable
          // job is left on disk (not in removeMissedFromDisk) so the owning
          // session still gets its one final fire + delete.
          // tick ループと同じスキップ（job.durable && …）: スキップした永続ジョブはディスクに残す
          // （removeMissedFromDisk に入れない）ので、所有セッションが最後の 1 回の発火と削除を引き続き行える。
          if (job.durable && this.skipDurableFire?.(job)) {
            debugLogger.debug(
              `Skipping durable job ${job.id} (final): consumer cannot run it`,
            );
            // Same limbo as the missed branch: a skipped final task stays on
            // disk, so clear its pendingRemoval guard rather than strand it.
            // missed の分岐と同じ宙ぶらりん状態: スキップした final タスクはディスクに残るので、取り残さないよう
            // pendingRemoval ガードを外す。
            this.pendingRemoval.delete(runtimeJobKey(job));
            continue;
          }
          this.fire(job, onFire);
          fired.push({ id: job.id, sessionId: job.boundSessionId });
        }
        this.removeMissedFromDisk(fired);
        break;
      }
      default: {
        // Forces a TS error if PendingFire gains a variant this switch
        // doesn't handle.
        // PendingFire にこの switch が扱わない種類が増えたら、TypeScript のエラーを強制的に発生させる。
        const _exhaustive: never = pending;
        return _exhaustive;
      }
    }
  }

  /**
   * Persists the in-memory lastFiredAt stamps of just-delivered catch-up
   * fires so a restart doesn't replay them.
   *
   * 日本語
   * 配信したばかりの補填発火の、メモリ上の lastFiredAt の記録を保存し、再起動で再実行されないようにする。
   */
  private persistCatchUpStamps(ids: string[]): void {
    if (!this.projectRoot || ids.length === 0) return;
    const stamps = new Map<string, number>();
    const runIds = new Map<string, string>();
    // A gated catch-up has not reached a session yet: its stamp persists
    // now, its run is booked by the settlement — as 'catch-up', and only
    // when the gate delivers — the way a gated tick fire is.
    // ゲート付きの補填はまだセッションに届いていない: 記録は今保存するが、実行の記録は結果確定時に行う
    // ―― 'catch-up' として、しかもゲートが配信したときだけ ―― ゲート付きの tick 発火と同じやり方。
    const gated = new Set<string>();
    for (const id of ids) {
      const job = this.jobs.get(id);
      if (job?.lastFiredAt !== undefined) stamps.set(id, job.lastFiredAt);
      if (job?.runId) runIds.set(id, job.runId);
      if (job?.gate) gated.add(id);
    }
    if (stamps.size === 0) return;
    // Guard the just-delivered ids against re-detection by any reload that
    // races this async write (which still reads the stale disk lastFiredAt).
    // Cleared once the write lands, after which the disk anchor is current.
    // 配信したばかりの ID を、この非同期書き込みと競合するリロード（まだディスク上の古い lastFiredAt を読む）
    // による再検出から守る。書き込みが反映されたら解除する。その後はディスク上の基準時刻が最新になっている。
    const guarded = [...stamps.keys()];
    this.markFirePersistPending(guarded);
    this.trackPersist(
      updateCronTasks(this.projectRoot, (tasks) => {
        let changed = false;
        const next = tasks.map((t) => {
          const key = durableTaskKey(t.id, t.sessionId);
          const stamp = stamps.get(key);
          // Never regress lastFiredAt (`>=`, not just `===`): a NEWER stamp may
          // have landed after this catch-up was delivered — mainly a manual
          // POST /run in the daemon process writing lastFiredAt=now while this
          // bound session's async catch-up persist is still in flight (a
          // cross-process race firePersistPending can't see). Overwriting it with
          // the older catch-up minute would re-open the manually-covered slots.
          // Mirrors the tick persist's guard.
          // lastFiredAt を決して巻き戻さない（`===` だけでなく `>=`）: この補填が配信された後に、より新しい記録が
          // 反映されているかもしれない ―― 主にデーモンプロセスでの手動 POST /run が lastFiredAt=now を書き、
          // その間この束縛セッションの非同期補填保存がまだ進行中という場合（firePersistPending からは見えない
          // プロセス間の競合）。それを古い補填の分で上書きすると、手動実行で済んだスロットが再び開いてしまう。
          // tick の保存のガードと同じ。
          if (stamp === undefined) return t;
          if (gated.has(key)) {
            if ((t.lastFiredAt ?? 0) >= stamp) return t;
            changed = true;
            return { ...t, lastFiredAt: stamp };
          }
          const runId = runIds.get(key);
          const alreadyRecorded =
            runId !== undefined &&
            t.runs?.some((run) => run.at === stamp && run.runId === runId);
          if (alreadyRecorded && (t.lastFiredAt ?? 0) >= stamp) return t;
          changed = true;
          if (alreadyRecorded) return { ...t, lastFiredAt: stamp };
          // Late fire (overdue while no session owned the schedule) — record it
          // as 'catch-up' so the history distinguishes it from an on-time fire.
          // 遅れた発火（スケジュールを所有するセッションが無い間に期限超過した）―― 'catch-up' として記録し、
          // 履歴上で定刻の発火と区別できるようにする。
          return {
            ...t,
            lastFiredAt: Math.max(stamp, t.lastFiredAt ?? 0),
            runs: appendCronRun(t.runs, {
              at: stamp,
              kind: 'catch-up',
              runId,
              ...(t.sessionMode !== 'per_run' && this.sessionId
                ? { sessionId: this.sessionId }
                : {}),
            }),
          };
        });
        return changed ? next : tasks;
      }).finally(() => {
        this.clearFirePersistPending(guarded);
      }),
    );
  }

  /** Launches the on-disk removal of missed/final tasks just delivered. （配信したばかりの missed/final タスクの、ディスクからの削除を開始する） */
  private removeMissedFromDisk(
    delivered: Array<Pick<DurableCronTask, 'id' | 'sessionId'>>,
  ): void {
    if (!this.projectRoot || delivered.length === 0) return;
    const selected = delivered.map(
      (task) => [task.id, task.sessionId] as const,
    );
    this.trackPersist(
      updateCronTasks(this.projectRoot, (tasks) =>
        tasks.filter(
          (task) =>
            !selected.some(
              ([id, sessionId]) =>
                task.id === id &&
                (task.sessionId ?? null) === (sessionId ?? null),
            ),
        ),
      ),
    );
  }

  /**
   * Chains a background write into pendingPersist so stop() releases the
   * lock only after it lands. Failures are logged but not retried — same
   * best-effort contract as a fire-and-forget persist; the fire was
   * already delivered, so a failed stamp degrades to at-least-once.
   *
   * 日本語
   * バックグラウンドの書き込みを pendingPersist に連結し、stop() がそれの完了後にだけロックを解放するようにする。
   * 失敗はログに出すが再試行はしない ―― 結果を待たない保存と同じベストエフォートの規約。発火は既に配信済み
   * なので、記録に失敗しても「少なくとも 1 回（at-least-once）」の配信に劣化するだけ。
   */
  private trackPersist(write: Promise<unknown>): void {
    const settled = write.then(
      () => {},
      (err) => {
        debugLogger.warn(
          `Durable cron persist failed — disk state is stale and the task may fire again in a later session: ${err}`,
        );
      },
    );
    this.pendingPersist = this.pendingPersist.then(() => settled);
  }

  // 【補足】タスクファイルのあるディレクトリを fs.watch で監視し、変更があれば FILE_DEBOUNCE_MS 後に
  // loadFileTasks(false) で再読み込みする（短時間に連続する通知を 1 回にまとめるデバウンス）。
  // persistent: false で、監視がプロセスの終了を妨げないようにしている。
  private startFileWatcher(projectRoot: string): void {
    if (this.fileWatcher) return;
    const filePath = getCronFilePath(projectRoot);
    const dir = path.dirname(filePath);
    const fileName = path.basename(filePath);

    // Watch the directory instead of the file — the file may not exist yet.
    // When it's created or modified, we reload. Non-owners reload too, so
    // their view tracks tasks the owner fires/removes.
    // ファイルではなくディレクトリを監視する ―― ファイルがまだ存在しないかもしれないため。
    // 作成・変更されたらリロードする。所有者でないセッションもリロードするので、そのビューは所有者が
    // 発火・削除したタスクに追随する。
    try {
      fsSync.mkdirSync(dir, { recursive: true });
      this.fileWatcher = fsSync.watch(
        dir,
        { persistent: false },
        (_event, filename) => {
          if (filename && filename !== fileName) return;
          if (this.debounceTimer) clearTimeout(this.debounceTimer);
          this.debounceTimer = setTimeout(() => {
            void this.loadFileTasks(false);
          }, FILE_DEBOUNCE_MS);
          this.debounceTimer.unref();
        },
      );
      this.fileWatcher.on('error', (err) => {
        debugLogger.warn(
          `Tasks-file watcher error — durable task changes from other sessions may not be picked up until restart: ${err}`,
        );
      });
    } catch {
      // Directory doesn't exist or can't be watched — fine
      // ディレクトリが存在しないか監視できない ―― 問題ない
    }
  }

  /**
   * Installs a predicate marking durable jobs the active consumer cannot run
   * (see the `skipDurableFire` field). Such jobs are skipped before any fire or
   * persist, so their durable schedule is left intact for an owning session that
   * can run them. Set before `start()` so a buffered catch-up flush also honors
   * it. A no-op for session-only jobs.
   *
   * 日本語
   * 現在の利用側が実行できない永続ジョブを判定する述語を設定する（`skipDurableFire` フィールド参照）。
   * そのようなジョブは発火・保存の前にスキップされるので、永続スケジュールは、それを実行できる所有セッションの
   * ためにそのまま残る。バッファされた補填の吐き出しでもこれが守られるよう、`start()` の前に設定すること。
   * セッション限定ジョブには何の影響もない。
   */
  setSkipDurableFire(predicate: (job: CronJob) => boolean): void {
    this.skipDurableFire = predicate;
  }

  /**
   * Installs a listener called after a gate settles without delivering a
   * fire: a quiet gate, a failure or block that neither opens nor changes
   * its streak, a result dropped because the job is gone, or a gate
   * cancelled by delete()
   * or a disk reload (not by stop()). Such a settlement reaches no consumer,
   * so a headless run re-checks its hold-open from here — a one-shot or
   * final fire whose gate stays quiet, or a durable catch-up whose task is
   * deleted mid-gate, would otherwise pin the process with no work left.
   * Replaces any previous listener; null removes.
   *
   * 日本語
   * ゲートが発火を配信せずに結果確定したときに呼ばれるリスナーを設定する: quiet のゲート、連続失敗を開始も
   * 変化もさせない失敗やブロック、ジョブが消えていたために捨てられた結果、delete() やディスクのリロード
   * （stop() ではない）によってキャンセルされたゲート。このような結果確定はどの利用側にも届かないので、
   * ヘッドレス実行はここからプロセスを開いておくかどうかを再確認する ―― そうしないと、ゲートが quiet のままの
   * ワンショットや final の発火、ゲートの途中でタスクが削除された永続の補填が、仕事が残っていないのに
   * プロセスを引き止めてしまう。既存のリスナーは置き換えられ、null で削除される。
   */
  setGateSkippedListener(listener: (() => void) | null): void {
    this.gateSkippedListener = listener;
  }

  /** Removes a durable task from disk whether or not this scheduler has
   * loaded it yet, as for a task another component just wrote.
   * （このスケジューラーが既に読み込んでいるかどうかにかかわらず、永続タスクをディスクから削除する。
   * 別のコンポーネントが書いたばかりのタスクなどに使う） */
  async removeDurable(
    id: string,
    expectedTaskSessionId: string | null = null,
  ): Promise<void> {
    const [, job] = this.#runtimeEntry(id, expectedTaskSessionId);
    const deleted = await this.delete(id, expectedTaskSessionId);
    // A wakeup or session-only deletion is not the durable file commit.
    // 起床やセッション限定ジョブの削除は、永続ファイルへの確定にはならない（なので別途ファイルから消す）。
    if (this.projectRoot && !(deleted && job?.durable === true)) {
      const key = durableTaskKey(id, expectedTaskSessionId);
      await updateCronTasks(
        this.projectRoot,
        (tasks) =>
          tasks.filter(
            (task) =>
              task.id !== id ||
              (task.sessionId ?? null) !== expectedTaskSessionId,
          ),
        { deletionIds: [key] },
      );
    }
  }

  /**
   * Records that `cron_create` confirmed `gate` in this process for a task
   * another component writes to disk (the daemon's current-session creator),
   * so this scheduler's job for it may run the gate unattended, like a job it
   * created itself. Applies at once when the job is loaded, otherwise on the
   * reload that installs it, and only while the task's gate is that command.
   *
   * 日本語
   * 別のコンポーネント（デーモンの現在セッション用作成処理）がディスクに書き込むタスクについて、このプロセス内で
   * `cron_create` が `gate` を確認済みであることを記録する。これにより、そのタスクに対するこのスケジューラーの
   * ジョブは、自分で作成したジョブと同様にゲートを無人で実行できる。ジョブが読み込み済みなら即座に、
   * そうでなければそれを登録するリロード時に適用され、タスクのゲートがそのコマンドである間だけ有効。
   */
  approveGate(
    id: string,
    gate: string,
    expectedTaskSessionId: string | null = null,
  ): void {
    const [key, job] = this.#runtimeEntry(id, expectedTaskSessionId);
    if (!job) {
      this.pendingGateApprovals.set(key, gate);
      return;
    }
    if (job.gate === gate) job.gateApproved = true;
  }

  /**
   * Immediately fires a job by ID, bypassing the cron schedule check.
   * Sets lastFiredAt to prevent the normal tick from re-firing the same
   * minute slot. Returns true if the job existed and was fired, false
   * otherwise. Primarily a test seam (see QWEN_CODE_TEST_CRON_FAST in
   * create()); also useful for manual debug triggers.
   *
   * 日本語
   * cron のスケジュール判定を飛ばして、ID 指定のジョブを即座に発火させる。lastFiredAt を設定し、通常の tick が
   * 同じ分のスロットで再発火しないようにする。ジョブが存在して発火させたら true、そうでなければ false を返す。
   * 主にテスト用の差し込み口（create() の QWEN_CODE_TEST_CRON_FAST 参照）で、手動のデバッグ起動にも使える。
   */
  forceFireJob(
    id: string,
    expectedTaskSessionId: string | null = null,
  ): boolean {
    const [, job] = this.#runtimeEntry(id, expectedTaskSessionId);
    if (!job || !this.onFire) return false;
    job.lastFiredAt = Date.now();
    debugLogger.debug(`forceFireJob: firing ${id} (${job.cronExpr})`);
    this.fire(job, this.onFire);
    return true;
  }

  /**
   * Delivers a fire: straight to the consumer, or through the job's gate
   * first. Every fire kind except the missed-task carrier (whose prompt is a
   * notice, not the task's command) comes through here.
   *
   * 日本語
   * 発火を配信する: 利用側へ直接、またはまずジョブのゲートを通して。missed タスクの運び役（その prompt は通知で
   * あってタスクの命令ではない）以外のすべての種類の発火がここを通る。
   * 【補足】ゲート付きの場合の流れ:
   *   1. AbortController を作って gatesInFlight に登録し、runGate() を非同期に開始（await しない）
   *   2. 結果確定時、自分がまだ最新の実行で中断もされていなければ settleGate() で記録・配信
   *   3. 配信されなかった場合は gateSkippedListener に通知
   * runGate が無い（シェルを実行できないセッション）なら常に blocked 扱い。
   */
  private fire(
    job: CronJob,
    onFire: (job: CronJob) => void,
    kind: 'scheduled' | 'catch-up' = 'scheduled',
  ): void {
    job.runId = job.durable ? generateId() : undefined;
    const restorable = this.restorablePerRunOneShots.get(runtimeJobKey(job));
    if (restorable) restorable.runId = job.runId;
    if (!job.gate) {
      onFire(job);
      return;
    }
    // The slot the fire belongs to (minute-aligned like `lastFiredAt`), not
    // the wall clock: the run record and the status share one timestamp.
    // 壁時計ではなく、発火が属するスロット（`lastFiredAt` と同様に分単位に揃えたもの）を使う:
    // 実行記録とステータスが同じタイムスタンプを共有する。
    const firedAt = new Date(job.lastFiredAt ?? Date.now());
    // One-shots and final fires were removed from the map before this call;
    // they deliver even though the job is gone. A recurring job that is gone
    // when the gate settles was deleted or disabled meanwhile and delivers
    // nothing.
    // ワンショットと final の発火は、この呼び出しの前にマップから削除されている。ジョブが消えていても配信する。
    // ゲートの結果確定時に消えている繰り返しジョブは、その間に削除か無効化されたのであり、何も配信しない。
    const expectLive = this.jobs.get(runtimeJobKey(job)) === job;
    const ac = new AbortController();
    this.gatesInFlight.set(runtimeJobKey(job), { controller: ac, job });
    const run: Promise<CronGateResult> = this.runGate
      ? this.runGate(job.gate, {
          signal: ac.signal,
          approvedInProcess: job.gateApproved === true,
        })
      : Promise.resolve({
          kind: 'blocked',
          reason: 'this session cannot run shell commands',
        });
    void run
      .catch(
        (error: unknown): CronGateResult => ({
          kind: 'failed',
          detail: `could not start: ${getErrorMessage(error)}`,
          stderr: '',
          durationMs: 0,
        }),
      )
      .then((result) => {
        // Superseded (delete/stop/reload aborted it, or a restart replaced it):
        // deliver nothing. A delete or reload may have cancelled the last
        // running gate while nothing else is due, so the settlement is still
        // reported; stop() has already dropped the consumer and needs none.
        // 置き換えられた（delete/stop/reload が中断した、または再実行が置き換えた）: 何も配信しない。
        // delete やリロードが、他に期限の来ているものが無い状態で最後の実行中ゲートをキャンセルした可能性が
        // あるので、結果確定はそれでも報告する。stop() は既に利用側を外しているので報告は不要。
        const current =
          this.gatesInFlight.get(runtimeJobKey(job))?.controller === ac;
        if (current) this.gatesInFlight.delete(runtimeJobKey(job));
        if (!current || ac.signal.aborted) {
          if (this.onFire) this.gateSkippedListener?.();
          return;
        }
        // The consumer current now, not the one the fire started with: ACP
        // installs a fresh callback through start() after every turn while
        // the timer keeps running, and a gate mid-run must not lose its
        // output to that. Only stop() — which aborts the gate — ends the
        // subscription.
        // 発火開始時の利用側ではなく、今の利用側を使う: ACP はタイマーが動き続ける間、ターンのたびに start() で
        // 新しいコールバックを設定するので、実行中のゲートがそのせいで出力を失ってはならない。購読を終わらせるのは
        // stop()（ゲートを中断する）だけ。
        const consumer = this.onFire;
        const live = this.jobs.get(runtimeJobKey(job));
        let delivered = false;
        if (!consumer) {
          debugLogger.debug(`gate for ${job.id} settled with no consumer`);
        } else if (expectLive && !live) {
          debugLogger.debug(
            `gate for ${job.id} settled after the job was removed; dropped`,
          );
        } else {
          delivered = this.settleGate(
            live ?? job,
            consumer,
            result,
            firedAt,
            kind,
          );
        }
        if (!delivered) this.gateSkippedListener?.();
      });
  }

  /** Records the outcome and delivers the fire when there is one. Returns
   * whether a fire reached the consumer.
   * （結果を記録し、配信すべき発火があれば配信する。発火が利用側に届いたかどうかを返す）
   * 【補足】gateStatus を更新（連続失敗数・quiet 回数・最終配信時刻・最終エラー）し、結果の種類に応じて
   * cron-gate.ts の関数でプロンプト／通知テキストを組み立てる。失敗・ブロックの通知は「報告すべき」
   * （連続の開始か、種類・理由の変化）ときだけ送る。 */
  private settleGate(
    job: CronJob,
    onFire: (job: CronJob) => void,
    result: CronGateResult,
    firedAt: Date,
    kind: 'scheduled' | 'catch-up',
  ): boolean {
    const previous = job.gateStatus;
    const outcome: CronGateStatus['lastOutcome'] =
      result.kind === 'output' ? 'delivered' : result.kind;
    const failing = result.kind === 'failed' || result.kind === 'blocked';
    const streak = failing ? (previous?.consecutiveFailures ?? 0) + 1 : 0;
    const at = firedAt.getTime();
    job.gateStatus = {
      lastAt: at,
      lastOutcome: outcome,
      quietSinceDelivery:
        outcome === 'delivered'
          ? 0
          : (previous?.quietSinceDelivery ?? 0) + (outcome === 'quiet' ? 1 : 0),
      ...(outcome === 'delivered'
        ? { lastDeliveredAt: at }
        : previous?.lastDeliveredAt !== undefined
          ? { lastDeliveredAt: previous.lastDeliveredAt }
          : {}),
      consecutiveFailures: streak,
      ...(result.kind === 'failed'
        ? { lastError: result.detail }
        : result.kind === 'blocked'
          ? { lastError: result.reason }
          : {}),
    };
    debugLogger.debug(`gate for ${job.id}: ${outcome} (streak ${streak})`);

    // A notice opens a streak, and again whenever it changes: from blocked to
    // failed or back, or to another reason the gate is blocked for. The
    // blocked notice promises silence only until the gate runs, and only a
    // gate blocked as not approved is told the rule to add.
    // 通知は連続の始まりに出し、さらにそれが変化するたびに出す: blocked から failed へ（またはその逆）、
    // あるいはゲートがブロックされる別の理由へ。ブロック通知が沈黙を約束するのはゲートが実行されるまでで、
    // 追加すべきルールを伝えられるのは「承認されていない」としてブロックされたゲートだけ。
    const reportable =
      streak === 1 ||
      previous?.lastOutcome !== outcome ||
      (result.kind === 'blocked' && previous?.lastError !== result.reason);
    let text: string | null = null;
    if (result.kind === 'output') {
      text = buildGatedFirePrompt(job, result, at);
    } else if (result.kind === 'failed' && reportable) {
      text = buildGateFailureNotice(job, result);
    } else if (result.kind === 'blocked' && reportable) {
      text = buildGateBlockedNotice(job, result);
    }
    // The run record is written before the consumer sees the fire, so an ACP
    // per-run dispatch that annotates it (annotateRunSession awaits
    // pendingPersist) finds the entry. Only a fire that reaches a session is
    // booked: a counted failure every slot would flush the 20-entry ring. A
    // quiet fire that ends a failure streak is stored at once too: a restart
    // before the next tick persist would reload the streak and count the
    // next failure into it, unreported.
    //
    // 日本語
    // 実行記録は利用側が発火を見る前に書き込む。これにより、それに注記する ACP の per-run ディスパッチ
    // （annotateRunSession は pendingPersist を待つ）がエントリを見つけられる。記録するのはセッションに届いた
    // 発火だけ: 毎スロットの失敗を数えて記録すると 20 件のリングが流れてしまう。連続失敗を終わらせる quiet の
    // 発火もすぐに保存する: 次の tick の保存前に再起動すると、連続失敗が再読み込みされ、次の失敗がそこに
    // 数えられて報告されなくなってしまう。
    if (
      job.durable &&
      (outcome !== 'quiet' || (previous?.consecutiveFailures ?? 0) > 0)
    ) {
      // The fire's own slot, not the live job's: a later slot, or a manual
      // run stamped while the gate ran, has moved `lastFiredAt` on since.
      // 生きているジョブのではなく、その発火自身のスロットを使う: 後のスロットや、ゲート実行中に記録された
      // 手動実行によって、`lastFiredAt` はその後進んでいる可能性がある。
      this.persistGateOutcome(
        job,
        text !== null ? (outcome as CronGateRunOutcome) : undefined,
        at,
        kind,
      );
    }
    if (text === null) return false;
    // The consumer annotates the run by this stamp (a per-run session).
    // 利用側はこの時刻で実行に注記する（per-run セッション）。
    onFire({ ...job, lastFiredAt: at, prompt: text, taskPrompt: job.prompt });
    return true;
  }

  /** Stores the gate status summary and, for a fire that reached a session,
   * books it in the task's run ring. Other quiet fires come through neither
   * path; their summary rides along with the next tick persist.
   * （ゲートのステータスサマリーを保存し、セッションに届いた発火であればタスクの実行リングに記録する。
   * それ以外の quiet の発火はどちらの経路も通らず、そのサマリーは次の tick の保存に便乗する） */
  private persistGateOutcome(
    job: CronJob,
    run: CronGateRunOutcome | undefined,
    at: number,
    kind: 'scheduled' | 'catch-up',
  ): void {
    if (!this.projectRoot) return;
    const status = job.gateStatus;
    const runId = job.runId;
    this.trackPersist(
      updateCronTasks(this.projectRoot, (tasks) =>
        tasks.map((t) =>
          t.id !== job.id ||
          (t.sessionId ?? null) !== (job.boundSessionId ?? null)
            ? t
            : {
                ...t,
                // Only onto the command that produced it: a PATCH that
                // replaced the gate (and dropped its status) before this
                // session reloaded the task must not inherit the old
                // command's streak. The run itself still happened.
                // それを生み出したコマンドにだけ反映する: このセッションがタスクを再読み込みする前に PATCH が
                // ゲートを置き換えた（そしてステータスを捨てた）場合、古いコマンドの連続失敗を引き継いでは
                // ならない。実行自体は起きたので実行記録は残す。
                ...(status && t.gate === job.gate
                  ? { gateStatus: status }
                  : {}),
                ...(run
                  ? {
                      runs: appendCronRun(t.runs, {
                        at,
                        kind,
                        gate: run,
                        ...(runId ? { runId } : {}),
                        ...(t.sessionMode !== 'per_run' && this.sessionId
                          ? { sessionId: this.sessionId }
                          : {}),
                      }),
                    }
                  : {}),
              },
        ),
      ),
    );
  }

  // 【補足】実行中のゲートがあれば管理表から外して中断（abort）する。中断されたゲートの結果は捨てられる。
  private abortGate(id: string): void {
    const inFlight = this.gatesInFlight.get(id);
    if (!inFlight) return;
    this.gatesInFlight.delete(id);
    inFlight.controller.abort();
  }

  /** Attributes an already-persisted per-run fire to the session it ran in,
   * and/or marks its fresh-session creation as failed.
   * （既に保存された per-run 発火を、それが実行されたセッションに紐付ける。かつ／または、新規セッションの
   * 作成が失敗したことを記録する）
   * 【補足】セッションが決まった（ディスパッチ成功）消費済みワンショットは、もう復元不要なので保持情報を捨てる。 */
  async annotateRunSession(
    taskId: string,
    firedAt: number,
    outcome: CronRunSessionOutcome,
    expectedTaskSessionId: string | null,
    runId?: string,
  ): Promise<void> {
    const key = durableTaskKey(taskId, expectedTaskSessionId);
    const snapshot = this.restorablePerRunOneShots.get(key);
    if (
      outcome.sessionId &&
      this.consumedPerRunOneShots.has(key) &&
      (!snapshot || (snapshot.task.sessionId ?? null) === expectedTaskSessionId)
    ) {
      this.consumedPerRunOneShots.delete(key);
      this.restorablePerRunOneShots.delete(key);
      this.consumedPerRunRemovalGenerations.delete(key);
    }
    if (!this.projectRoot) return;
    // The onFire callback runs before tick() queues its run-history write.
    // Yield once, then wait for that write so the entry exists before editing it.
    // onFire コールバックは、tick() が実行履歴の書き込みをキューに入れる前に実行される。
    // 一度制御を譲り（マイクロタスク 1 回分）、その書き込みを待って、編集前にエントリが存在するようにする。
    await Promise.resolve();
    await this.pendingPersist;
    await updateCronTasks(this.projectRoot, (tasks) =>
      tasks.map((task) =>
        task.id === taskId && (task.sessionId ?? null) === expectedTaskSessionId
          ? annotateCronRunSession(task, firedAt, outcome, runId)
          : task,
      ),
    );
  }

  /** Pauses and records a durable per-run one-shot that never dispatched. （一度もディスパッチされなかった永続の per-run ワンショットを、一時停止状態で記録する） */
  // 【補足】tick は発火時にワンショットをディスクから削除するが、新規セッションの作成に失敗すると実行されないまま
  // 消えてしまう。そこで保持しておいたスナップショットを、enabled: false・sessionDispatchFailed 付きの実行記録で
  // ディスクに戻す。ただし削除後に別の経路（ユーザーの削除操作など）で削除されていたら復活させない
  // （isCronTaskDeletionObservationIntact で削除世代を比較）。戻したら true。
  async restoreConsumedOneShot(
    taskId: string,
    expectedTaskSessionId: string | null,
  ): Promise<boolean> {
    const projectRoot = this.projectRoot;
    const key = durableTaskKey(taskId, expectedTaskSessionId);
    const snapshot = this.restorablePerRunOneShots.get(key);
    const firedAt = snapshot?.task.lastFiredAt;
    if (
      !projectRoot ||
      !snapshot ||
      (snapshot.task.sessionId ?? null) !== expectedTaskSessionId ||
      firedAt == null ||
      !this.consumedPerRunOneShots.has(key)
    ) {
      return false;
    }

    // onFire runs before tick() queues the removal write. Let tick finish, then
    // wait for that write so the restore cannot be deleted immediately after
    // it lands.
    // onFire は、tick() が削除の書き込みをキューに入れる前に実行される。tick を終わらせてから、その書き込みを
    // 待つ。こうすれば、復元が反映された直後にその削除で消されることがない。
    await Promise.resolve();
    await this.pendingPersist;
    const removalGeneration = this.consumedPerRunRemovalGenerations.get(key);
    if (
      !this.consumedPerRunOneShots.has(key) ||
      removalGeneration === undefined
    ) {
      this.restorablePerRunOneShots.delete(key);
      this.consumedPerRunOneShots.delete(key);
      this.consumedPerRunRemovalGenerations.delete(key);
      // This consumed snapshot cannot be restored once its removal guard is lost.
      // 削除ガードが失われたら、この消費済みスナップショットは復元できない。
      return false;
    }
    this.armedDurableOneShots.delete(key);
    let restoreObservation: CronTaskDeletionObservation | undefined;
    let restored = false;
    try {
      await updateCronTasks(
        projectRoot,
        (tasks) => {
          if (
            !isCronTaskDeletionObservationIntact(
              removalGeneration,
              restoreObservation,
              removalGeneration.generations.keys(),
            )
          ) {
            return tasks;
          }
          const existing = tasks.findIndex(
            (task) =>
              task.id === taskId &&
              (task.sessionId ?? null) === expectedTaskSessionId,
          );
          const current = tasks[existing] ?? snapshot.task;
          const failed: DurableCronTask = {
            ...current,
            enabled: false,
            lastFiredAt: firedAt,
            runs: appendCronRun(current.runs, {
              at: firedAt,
              kind: 'scheduled',
              runId: snapshot.runId,
              sessionDispatchFailed: true,
            }),
          };
          restored = true;
          if (existing !== -1) {
            return tasks.map((task, index) =>
              index === existing ? failed : task,
            );
          }
          const next = [...tasks];
          next.splice(Math.min(snapshot.index, next.length), 0, failed);
          return next;
        },
        {
          observeDeletionIds: [...removalGeneration.generations.keys()],
          onDeletionGenerations: (generations, history) => {
            restoreObservation = { generations, history };
          },
        },
      );
    } catch (error) {
      // Symmetric with the !restored exit: release the consumed snapshot so
      // the retained state can't pin the reload GC for the rest of this
      // process's life. The re-fire guard (pendingRemoval) stays.
      // !restored での終了と対称: 消費済みスナップショットを解放し、保持した状態がこのプロセスの残りの寿命の間
      // リロード時の掃除（GC）を妨げないようにする。再発火ガード（pendingRemoval）は残す。
      this.restorablePerRunOneShots.delete(key);
      this.consumedPerRunOneShots.delete(key);
      this.consumedPerRunRemovalGenerations.delete(key);
      // eslint-disable-next-line no-console -- operator-facing breadcrumb for a silently destroyed one-shot
      console.warn(
        `CronScheduler: could not restore scheduled one-shot task ${taskId} ` +
          `after its run failed to dispatch — the task may be gone from ` +
          `disk with no recorded run.`,
      );
      throw error;
    }
    if (!restored) {
      this.restorablePerRunOneShots.delete(key);
      this.consumedPerRunOneShots.delete(key);
      this.consumedPerRunRemovalGenerations.delete(key);
      return false;
    }
    this.pendingRemoval.delete(key);
    this.jobs.delete(key);
    this.consumedPerRunOneShots.delete(key);
    this.consumedPerRunRemovalGenerations.delete(key);
    return true;
  }

  /**
   * Starts the scheduler tick. Calls `onFire` when a job is due.
   * Only fires when called — does not auto-fire missed intervals.
   *
   * 日本語
   * スケジューラーの tick を開始する。ジョブの期限が来たら `onFire` を呼ぶ。
   * 呼ばれたときにしか発火しない ―― 逃した間隔を自動で発火させることはない。
   * 【補足】バッファされていた補填作業（pendingFires）をまず配信してから、1 秒間隔の setInterval を開始する。
   * 既に動いている場合はコールバックの差し替えだけ行う（ACP はターンごとに呼び直す）。
   * 【注意: 実装との差異】「逃した間隔を自動で発火させない」とあるが、永続タスクについては
   * loadFileTasks() が検出した missed / catch-up / final の補填発火をここで配信する。
   */
  start(onFire: (job: CronJob) => void): void {
    this.onFire = onFire;
    for (const pending of this.pendingFires.splice(0)) {
      this.deliverPending(pending, onFire);
    }
    if (this.timer) return; // already running （既に動いている）

    // Deliberately not unref()'d, unlike lockProbeTimer/debounceTimer: in
    // headless mode this interval is the only live handle holding the
    // process open between fires (the cron hold-open in nonInteractiveCli
    // awaits a promise, which pins nothing by itself). Every exit path
    // goes through stop(), which clears it.
    // lockProbeTimer/debounceTimer と違い、あえて unref() しない: ヘッドレスモードでは、発火と発火の間
    // プロセスを開いたままにしている生きたハンドルはこのインターバルだけ（nonInteractiveCli の cron 待機は
    // Promise を await しているが、それ自体は何もプロセスを引き止めない）。すべての終了経路は stop() を通り、
    // そこでクリアされる。
    this.timer = setInterval(() => {
      this.tick();
    }, 1000);
  }

  /**
   * Stops the scheduler and relinquishes durable participation: the lock
   * is released so another session can take over, and a later
   * `enableDurable()` re-acquires from scratch (a re-enable under a new
   * sessionId must not be blocked by this session's own old lock).
   * Does not clear cron jobs — they remain queryable. Pending wakeups are
   * cleared because they are session-scoped and meaningless without a timer.
   *
   * 日本語
   * スケジューラーを停止し、永続処理への参加をやめる: 別のセッションが引き継げるようロックを解放し、後の
   * `enableDurable()` は一から取得し直す（新しい sessionId での再有効化が、このセッション自身の古いロックに
   * 妨げられてはならない）。cron ジョブはクリアしない ―― 引き続き問い合わせ可能。保留中の起床はクリアする。
   * セッション単位のものであり、タイマー無しでは意味がないため。
   * 【補足】ロック解放は pendingPersist（進行中の書き込み）の完了後に行い、その Promise を pendingRelease に
   * 保持する。次の enableDurable() はそれを待ってから取得する。
   */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.lockProbeTimer) {
      clearInterval(this.lockProbeTimer);
      this.lockProbeTimer = null;
    }
    if (this.fileWatcher) {
      void closeFileWatcher(this.fileWatcher);
      this.fileWatcher = null;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    // Clear any pending test-seam auto-fire timers so a torn-down
    // scheduler never leaks a late forceFireJob call.
    // テスト用差し込み口の保留中の自動発火タイマーをクリアし、破棄されたスケジューラーが遅れて
    // forceFireJob を呼んでしまうことがないようにする。
    for (const timer of this.testFireTimers.values()) clearTimeout(timer);
    this.testFireTimers.clear();
    if (this.wakeups.size > 0) {
      debugLogger.debug(`stop() discarding ${this.wakeups.size} wakeup(s)`);
      this.wakeups.clear();
    }
    this.wakeupChainStartedAt = null;
    this.onFire = null;
    this.armedDurableOneShots.clear();
    for (const { controller } of this.gatesInFlight.values()) {
      controller.abort();
    }
    this.gatesInFlight.clear();
    // Pending confirmations survive: a turn cancelled between cron_create
    // and the reload that installs its task stops and re-enables the
    // scheduler, and the user's confirmation must still reach that task.
    // 保留中の確認（pendingGateApprovals）は残す: cron_create と、そのタスクを登録するリロードの間で
    // キャンセルされたターンはスケジューラーを停止・再有効化するが、ユーザーの確認はそのタスクに
    // 引き続き届かなければならない。

    if (this.durableEnabled) {
      // Invalidate in-flight durable continuations (see durableGeneration).
      // 進行中の永続処理の継続を無効化する（durableGeneration 参照）。
      this.durableGeneration++;
      if (this.isOwner && this.projectRoot && this.sessionId) {
        // Release only after in-flight fire persists land (see
        // pendingPersist); sessionId may be reassigned by a re-enable
        // before the chain runs, so capture it now.
        // 進行中の発火の保存が反映された後でだけ解放する（pendingPersist 参照）。連結処理が実行される前に
        // 再有効化によって sessionId が再割り当てされうるので、今の値を控えておく。
        const projectRoot = this.projectRoot;
        const sessionId = this.sessionId;
        this.pendingRelease = this.pendingPersist.then(() =>
          releaseLock(projectRoot, sessionId, this.lockId),
        );
      }
      this.isOwner = false;
      this.durableEnabled = false;
      // Dropped buffered fires were never delivered: missed and final
      // tasks are still on disk — un-guard their ids so a later load
      // sees them again. Dropped catch-up stamps are memory-only; a
      // later enable re-detects the catch-up from disk.
      // 捨てられたバッファ済みの発火は配信されなかった: missed と final のタスクはまだディスク上にある ――
      // 後の読み込みで再び見えるよう、それらの ID のガードを外す。捨てられた補填の記録はメモリ上だけなので、
      // 後の enable がディスクから補填を再検出する。
      for (const pending of this.pendingFires) {
        if (pending.kind === 'missed') {
          for (const task of pending.tasks) {
            this.pendingRemoval.delete(durableTaskKey(task.id, task.sessionId));
          }
        } else if (pending.kind === 'final') {
          for (const job of pending.jobs) {
            this.pendingRemoval.delete(runtimeJobKey(job));
          }
        }
      }
      this.pendingFires.length = 0;
    }
  }

  /**
   * True while durable (file-backed) support is active — this session is
   * either firing durable tasks (owner) or probing to take over.
   *
   * 日本語
   * 永続（ファイル保存）対応が有効な間は true ―― このセッションは永続タスクを発火させている（所有者）か、
   * 引き継ぎのためにプローブしているかのどちらか。
   */
  get durableActive(): boolean {
    return this.durableEnabled;
  }

  /**
   * True when the tick loop has — or may acquire — work: any in-memory
   * job, or durable mode active (the file watcher and lock takeover can
   * install fireable tasks at any time, even while the map is empty).
   *
   * 日本語
   * tick ループに仕事がある（または得る可能性がある）とき true: メモリ上に何らかのジョブがあるか、
   * 永続モードが有効（マップが空でも、ファイル監視やロックの引き継ぎによって、発火可能なタスクがいつでも
   * 登録されうる）。
   */
  get hasPendingWork(): boolean {
    return this.jobs.size > 0 || this.wakeups.size > 0 || this.durableEnabled;
  }

  /**
   * Returns true if the scheduler is running.
   *
   * 日本語
   * スケジューラーが動いている（tick のタイマーが設定されている）なら true を返す。
   */
  get running(): boolean {
    return this.timer !== null;
  }

  /**
   * True once disable() has run. Distinct from `!running`: a fresh scheduler
   * is stopped but not disabled, and starts on first pending work. Used by
   * LoopWakeup to reject wakeups that would never fire (vs. ones that will
   * fire once the post-prompt hook starts the tick).
   *
   * 日本語
   * disable() が実行されたら true。`!running` とは別物: 新しいスケジューラーは停止しているが無効化されては
   * おらず、最初の保留中の仕事で開始する。LoopWakeup が、決して発火しない起床を拒否するのに使う
   * （プロンプト後のフックが tick を開始すれば発火する起床とは区別する）。
   */
  get disabled(): boolean {
    return this._disabled;
  }

  /**
   * Permanently disables the scheduler for this session: stops the tick and
   * marks it disabled so LoopWakeup rejects new wakeups. Only the token-limit
   * breaker calls this; cleared only by a new session (a fresh instance).
   *
   * 日本語
   * このセッションでスケジューラーを恒久的に無効化する: tick を止め、無効化済みとして印を付けるので、
   * LoopWakeup は新しい起床を拒否する。これを呼ぶのはトークン上限ブレーカーだけ。解除されるのは新しい
   * セッション（新しいインスタンス）によってのみ。
   */
  disable(): void {
    this._disabled = true;
    this.stop();
  }

  /**
   * Whether THIS session should fire a given durable job:
   *  - A session-bound task (`boundSessionId` set) fires only in its own
   *    session, independent of the per-project lock — so each task's fires
   *    land in its dedicated transcript and no two sessions race it.
   *  - An unbound task fires only in the lock owner (the legacy shared model).
   * A task bound to a *different* session is never fired here.
   *
   * 日本語
   * このセッションが、与えられた永続ジョブを発火させるべきかどうか:
   *  - セッションに束縛されたタスク（`boundSessionId` が設定済み）は、プロジェクト単位のロックとは無関係に、
   *    自分のセッションでのみ発火する ―― 各タスクの発火は専用のトランスクリプトに入り、2 つのセッションが
   *    それを奪い合うことはない。
   *  - 未束縛のタスクはロック所有者でのみ発火する（従来の共有モデル）。
   * *別の*セッションに束縛されたタスクは、ここで発火することはない。
   */
  #shouldFireDurable(job: CronJob): boolean {
    if (job.boundSessionId !== undefined) {
      return job.boundSessionId === this.sessionId;
    }
    return this.isOwner;
  }

  /**
   * Manual tick — checks all jobs against the current time and fires those
   * that are due. Exported for testing.
   *
   * 日本語
   * 手動の tick ―― すべてのジョブを現在時刻と照らし合わせ、期限の来たものを発火させる。テストのために公開している。
   * 【補足】処理の流れ:
   *   1. 各ジョブについて、発火担当か・スキップ対象かを確認し、processJob() で発火判定
   *   2. 発火した永続ジョブを集計: ワンショットと期限切れは removedIds（削除対象）、繰り返しは firedAt（記録対象）
   *   3. 永続の変更を 1 回の updateCronTasks で書き込む（削除と lastFiredAt 更新・実行履歴の追記）。
   *      per-run ワンショットの削除時は、後で復元判定に使う削除世代も観測して記録する
   *   4. 期限の来た起床（wakeup）を発火させて削除
   * 通常は start() の setInterval から 1 秒ごとに呼ばれる。
   */
  tick(now?: Date): void {
    // Wakeups live in a separate map; check both or self-paced loops stop firing.
    // 起床は別のマップにある。両方を確認しないと自己ペースのループが発火しなくなる。
    if (this.jobs.size === 0 && this.wakeups.size === 0) return;
    const currentDate = now ?? new Date();
    const currentMs = currentDate.getTime();

    const firedAt = new Map<string, number>(); // durable recurring fires （永続の繰り返しジョブの発火）
    const firedRunIds = new Map<string, string>();
    const removedIds: string[] = []; // durable one-shot fires / expiries （永続ワンショットの発火／期限切れ）
    const removedOneShotSessionIds = new Map<string, string | null>();
    // Gated recurring fires book their run when the gate settles, not here;
    // the tick persist only moves their stamp and the status summary, kept
    // with the command it describes.
    // ゲート付きの繰り返し発火は、ここではなくゲートの結果確定時に実行を記録する。tick の保存が動かすのは
    // その記録時刻とステータスサマリーだけで、サマリーはそれが説明するコマンドと一緒に保持する。
    const gated = new Map<
      string,
      { gate: string; status: CronGateStatus | undefined }
    >();

    for (const job of this.jobs.values()) {
      // Durable jobs fire under one of two models (see #shouldFireDurable):
      // a session-bound task fires only in its own session; an unbound task
      // fires only in the per-project lock owner. Anything else is skipped so
      // a persisted job never fires uncoordinated in the wrong session.
      // 永続ジョブは 2 つのモデルのどちらかで発火する（#shouldFireDurable 参照）: セッションに束縛された
      // タスクは自分のセッションでのみ、未束縛のタスクはプロジェクト単位のロック所有者でのみ発火する。
      // それ以外はスキップし、保存されたジョブが調整なしに間違ったセッションで発火することがないようにする。
      if (job.durable && !this.#shouldFireDurable(job)) continue;
      // A durable job this consumer can't run (e.g. a loop.md sentinel in a
      // headless run) is skipped BEFORE processJob stamps lastFiredAt — firing
      // it here would persist the stamp while the work is skipped downstream,
      // silently consuming the tick. Leave it for the owning session.
      // この利用側が実行できない永続ジョブ（例えばヘッドレス実行での loop.md センチネル）は、processJob が
      // lastFiredAt を記録する前にスキップする ―― ここで発火させると、下流で作業がスキップされるのに記録だけが
      // 保存され、tick を黙って消費してしまう。所有セッションに任せる。
      if (job.durable && this.skipDurableFire?.(job)) {
        debugLogger.debug(
          `Skipping durable job ${job.id} (tick): consumer cannot run it`,
        );
        continue;
      }

      const result = this.processJob(job, currentDate, currentMs);
      if (!job.durable || result === 'none') continue;

      const key = runtimeJobKey(job);
      if (job.runId) firedRunIds.set(key, job.runId);
      if (result === 'fired-final' || !job.recurring) {
        removedIds.push(key);
        if (!job.recurring && job.sessionMode === 'per_run') {
          removedOneShotSessionIds.set(key, job.boundSessionId ?? null);
        }
      } else {
        firedAt.set(key, job.lastFiredAt!);
        if (job.gate) {
          gated.set(key, { gate: job.gate, status: job.gateStatus });
        }
      }
    }

    // Persist durable changes in one write so the lastFiredAt update and
    // the removals can't clobber each other's read-modify-write cycle.
    // 永続の変更を 1 回の書き込みで保存し、lastFiredAt の更新と削除が互いの read-modify-write を
    // 上書きし合わないようにする。
    if (this.projectRoot && (firedAt.size > 0 || removedIds.length > 0)) {
      for (const id of removedIds) {
        this.pendingRemoval.add(id);
        this.armedDurableOneShots.delete(id);
      }
      const removed = new Set(removedIds);
      const removedByFire = new Set<string>();
      let removalGenerations: ReadonlyMap<string, number> = new Map();
      let removalHistory: CronTaskDeletionHistory | undefined;
      // Guard the just-fired recurring ids against re-detection by a reload that
      // races this async write (removed one-shots are already covered by
      // pendingRemoval). Cleared when the write lands. Symmetric to the
      // catch-up persist — see firePersistPending.
      // 発火したばかりの繰り返しジョブの ID を、この非同期書き込みと競合するリロードによる再検出から守る
      // （削除されたワンショットは pendingRemoval で既にカバーされている）。書き込みが反映されたら解除する。
      // 補填の保存と対称 ―― firePersistPending を参照。
      const guarded = [...firedAt.keys()];
      this.markFirePersistPending(guarded);
      // 【補足】書き込みの際に観測した削除世代を、消費済みの per-run ワンショットごとに控えておく
      // （タスク単位キー・旧 ID キー・セッション単位キーの世代番号）。restoreConsumedOneShot() で、
      // 復元前に別経路で削除されていないかを判定するのに使う。
      const recordRemovalGenerations = () => {
        if (!removalHistory) return;
        for (const key of removedByFire) {
          const owner = removedOneShotSessionIds.get(key);
          const generation = removalGenerations.get(key);
          if (
            generation !== undefined &&
            this.consumedPerRunOneShots.has(key)
          ) {
            const observed = new Map([[key, generation]]);
            const snapshot = this.restorablePerRunOneShots.get(key);
            if (!snapshot) continue;
            const deletionId = cronTaskLegacyDeletionId(snapshot.task.id);
            observed.set(deletionId, removalGenerations.get(deletionId)!);
            if (owner) {
              const deletionId = cronTaskSessionDeletionId(owner);
              const sessionGeneration = removalGenerations.get(deletionId);
              if (sessionGeneration === undefined) continue;
              observed.set(deletionId, sessionGeneration);
            }
            this.consumedPerRunRemovalGenerations.set(key, {
              generations: observed,
              history: removalHistory,
            });
          }
        }
      };
      this.trackPersist(
        updateCronTasks(
          this.projectRoot,
          (tasks) =>
            tasks
              .filter((t) => {
                const key = durableTaskKey(t.id, t.sessionId);
                if (!removed.has(key)) return true;
                removedByFire.add(key);
                const snapshot = this.restorablePerRunOneShots.get(key);
                if (snapshot) {
                  snapshot.task = {
                    ...t,
                    lastFiredAt: snapshot.task.lastFiredAt,
                  };
                }
                return false;
              })
              // A recurring fire also appends a bounded run record. One-shots
              // were routed to removedIds above and filtered out here, so they
              // never accrue history — they're deleted the moment they fire.
              // 繰り返しの発火は上限付きの実行記録も追加する。ワンショットは上で removedIds に回され、ここで
              // 除外されているので、履歴は溜まらない ―― 発火した瞬間に削除される。
              .map((t) => {
                const key = durableTaskKey(t.id, t.sessionId);
                const stamp = firedAt.get(key);
                // Never regress lastFiredAt: a concurrent writer (a manual
                // POST /run, or a catch-up persist) may have stamped a NEWER value
                // between this tick's read and write; overwriting it with the older
                // tick slot could re-open an already-covered slot. Mirrors the
                // catch-up persist's equality guard.
                // lastFiredAt を決して巻き戻さない: 並行する書き手（手動の POST /run や補填の保存）が、この tick の
                // 読み込みと書き込みの間に、より新しい値を記録したかもしれない。それを古い tick のスロットで
                // 上書きすると、既に済んだスロットを再び開いてしまう可能性がある。補填の保存の比較ガードと同じ。
                if (stamp === undefined) return t;
                const gate = gated.get(key);
                if (gate) {
                  if ((t.lastFiredAt ?? 0) >= stamp) return t;
                  // A PATCH may have replaced the command (and dropped its
                  // status) since this session loaded the job: the old
                  // command's summary must not come back onto the new one.
                  // このセッションがジョブを読み込んだ後に、PATCH がコマンドを置き換えた（そしてステータスを
                  // 捨てた）かもしれない: 古いコマンドのサマリーを新しいコマンドに戻してはならない。
                  return {
                    ...t,
                    lastFiredAt: stamp,
                    ...(gate.status && t.gate === gate.gate
                      ? { gateStatus: gate.status }
                      : {}),
                  };
                }
                const runId = firedRunIds.get(key);
                const alreadyRecorded =
                  runId !== undefined &&
                  t.runs?.some(
                    (run) => run.at === stamp && run.runId === runId,
                  );
                if (alreadyRecorded) {
                  return (t.lastFiredAt ?? 0) < stamp
                    ? { ...t, lastFiredAt: stamp }
                    : t;
                }
                return {
                  ...t,
                  // A newer manual stamp must not suppress this natural fire's
                  // history, and the history write must not regress that stamp.
                  // より新しい手動の記録が、この自然発火の履歴を抑え込んではならず、履歴の書き込みが
                  // その記録を巻き戻してもならない。
                  lastFiredAt: Math.max(stamp, t.lastFiredAt ?? 0),
                  runs: appendCronRun(t.runs, {
                    at: stamp,
                    kind: 'scheduled',
                    runId,
                    // The owner session that ran this fire — links the run back
                    // to its transcript. Set whenever a durable fire persists.
                    // この発火を実行した所有セッション ―― 実行をそのトランスクリプトへ紐付ける。
                    // 永続の発火が保存されるときは常に設定される。
                    ...(t.sessionMode !== 'per_run' && this.sessionId
                      ? { sessionId: this.sessionId }
                      : {}),
                  }),
                };
              }),
          {
            observeDeletionIds: (tasks) => [
              ...removedIds,
              ...tasks.flatMap((task) => {
                const owner = removedOneShotSessionIds.get(
                  durableTaskKey(task.id, task.sessionId),
                );
                if (owner === undefined || (task.sessionId ?? null) !== owner) {
                  return [];
                }
                return [
                  cronTaskLegacyDeletionId(task.id),
                  durableTaskKey(task.id, owner),
                  ...(owner ? [cronTaskSessionDeletionId(owner)] : []),
                ];
              }),
            ],
            onDeletionGenerations: (generations, history) => {
              removalGenerations = generations;
              removalHistory = history;
            },
          },
        )
          .then(recordRemovalGenerations, (error) => {
            recordRemovalGenerations();
            throw error;
          })
          .finally(() => {
            this.clearFirePersistPending(guarded);
          }),
      );
    }

    // Fire due wakeups (second-resolution, one-shot). Delivered through the
    // same onFire channel as cron jobs so interactive, headless, and ACP
    // consumers handle them identically, then removed immediately.
    // 期限の来た起床（秒単位のワンショット）を発火させる。cron ジョブと同じ onFire の経路で配信するので、
    // 対話・ヘッドレス・ACP の利用側は同じように扱える。その後すぐに削除する。
    for (const wakeup of this.wakeups.values()) {
      if (wakeup.fireAtMs > currentMs) continue;
      this.wakeups.delete(wakeup.id);
      debugLogger.debug(`Firing wakeup ${wakeup.id}`);
      if (this.onFire) this.onFire(wakeupToJob(wakeup));
    }
  }

  /**
   * Processes a single job. Returns 'fired' if the job fired,
   * 'fired-final' if it fired one last time and was removed (aged out),
   * and 'none' otherwise.
   *
   * 日本語
   * 1 つのジョブを処理する。ジョブが発火したら 'fired'、最後に一度発火して削除された（期限切れ）なら
   * 'fired-final'、それ以外は 'none' を返す。
   * 【補足】発火判定: 現在の分の前後 ±ジッター幅（分）の範囲で cron 式に一致する分を探し、
   * 「その分 + jitterMs」を現在時刻が過ぎている最も新しいものを採用する。それが lastFiredAt 以下なら発火済み。
   * 戻り値型 `'fired' | 'fired-final' | 'none'` は文字列リテラルのユニオン。
   */
  private processJob(
    job: CronJob,
    currentDate: Date,
    currentMs: number,
  ): 'fired' | 'fired-final' | 'none' {
    const windowMinutes = cronJitterWindowMinutes(job.jitterMs);

    const nowMinuteStart = new Date(currentDate);
    nowMinuteStart.setSeconds(0, 0);
    const nowMinuteMs = nowMinuteStart.getTime();

    let matchedMinuteMs: number | null = null;

    for (let offset = -windowMinutes; offset <= windowMinutes; offset++) {
      const candidateMs = nowMinuteMs + offset * 60_000;
      const candidateDate = new Date(candidateMs);
      if (!matches(job.cronExpr, candidateDate)) continue;

      const fireTimeMs = candidateMs + job.jitterMs;
      if (currentMs >= fireTimeMs) {
        if (matchedMinuteMs === null || candidateMs > matchedMinuteMs) {
          matchedMinuteMs = candidateMs;
        }
      }
    }

    if (matchedMinuteMs === null) return 'none';

    // >= rather than ===: a catch-up fire stamps the current minute,
    // which can sit after an already-matched older slot — slots at or
    // before the stamp must never (re-)fire.
    // === ではなく >=: 補填の発火は現在の分を記録するので、既に一致した古いスロットより後になることがある ――
    // 記録時刻以前のスロットは決して（再）発火させてはならない。
    if (job.lastFiredAt !== undefined && job.lastFiredAt >= matchedMinuteMs) {
      return 'none';
    }

    job.lastFiredAt = matchedMinuteMs;

    // The previous gate run has not settled: it covers this slot. Consuming
    // the slot (stamped above) rather than deferring it keeps a slow probe
    // from firing twice in a row the moment it returns.
    // 前回のゲート実行がまだ確定していない: それがこのスロットもカバーする。スロットを後回しにせず
    // （上で記録して）消費することで、遅いプローブが戻ってきた瞬間に 2 回続けて発火するのを防ぐ。
    if (job.gate && this.gatesInFlight.has(runtimeJobKey(job))) {
      debugLogger.debug(`gate for ${job.id} still running; slot consumed`);
      return 'none';
    }

    // Expiry is evaluated at fire time (claw-code parity): an aged
    // recurring job fires one final time, then is deleted. A hard cliff
    // at expiresAt would silently swallow the job's pending window —
    // and contradict the cron_create description, which promises the
    // final fire.
    // 期限切れは発火時に評価する（claw-code と同等）: 期限を過ぎた繰り返しジョブは最後に一度発火し、その後削除される。
    // expiresAt で急に打ち切ると、ジョブの保留中の時間枠を黙って飲み込んでしまう ―― そして最後の発火を
    // 約束している cron_create の説明とも矛盾する。
    const expired = job.recurring && currentMs >= job.expiresAt;

    if (!job.recurring || expired) {
      this.jobs.delete(runtimeJobKey(job));
    }

    // 【補足】per-run の永続ワンショットは、ディスパッチ失敗時に復元できるよう「消費済み」として記録し、
    // スナップショットの lastFiredAt をこの発火のスロットに更新しておく。
    if (!job.recurring && job.durable && job.sessionMode === 'per_run') {
      const key = runtimeJobKey(job);
      this.consumedPerRunOneShots.add(key);
      const snapshot = this.restorablePerRunOneShots.get(key);
      if (snapshot) {
        snapshot.task = { ...snapshot.task, lastFiredAt: matchedMinuteMs };
      }
    }

    if (this.onFire) {
      this.fire(job, this.onFire);
    }

    return expired ? 'fired-final' : 'fired';
  }

  /**
   * Returns a human-readable summary of active session-only jobs for
   * display on session exit. Durable jobs are not included since they
   * persist. Returns null if there are no session-only jobs.
   *
   * 日本語
   * セッション終了時に表示するための、有効なセッション限定ジョブの人間向けサマリーを返す。永続ジョブは
   * 保存されているので含めない。セッション限定ジョブ（と起床）が無ければ null を返す。
   */
  getExitSummary(): string | null {
    const sessionJobs = [...this.jobs.values()].filter((job) => !job.durable);
    const wakeups = [...this.wakeups.values()];
    if (sessionJobs.length === 0 && wakeups.length === 0) return null;

    const count = sessionJobs.length + wakeups.length;
    const lines = [
      `Session ending. ${count} active loop${count === 1 ? '' : 's'} cancelled:`,
    ];
    for (const job of sessionJobs) {
      const schedule = humanReadableCron(job.cronExpr);
      lines.push(`  - [${job.id}] ${schedule}: ${truncatePrompt(job.prompt)}`);
    }
    for (const wakeup of wakeups) {
      lines.push(
        `  - [${wakeup.id}] wakeup at ${new Date(
          wakeup.fireAtMs,
        ).toISOString()}: ${truncatePrompt(wakeup.prompt)}`,
      );
    }
    return lines.join('\n');
  }

  /**
   * Clears all jobs and stops the scheduler.
   *
   * 日本語
   * すべてのジョブをクリアし、スケジューラーを停止する。
   */
  destroy(): void {
    this.stop();
    this.jobs.clear();
    this.wakeups.clear();
    this.wakeupChainStartedAt = null;
    this.pendingRemoval.clear();
    this.pendingAdd.clear();
  }
}

/**
 * Wraps missed one-shot prompts in a single confirmation notice for the
 * model (mirrors claw-code's buildMissedTaskNotification, including the
 * batching). The task file is project-controlled, so a prompt read from
 * it must not execute without the user confirming — delivering it raw
 * would bypass the approval gate cron_create runs at scheduling time.
 *
 * 日本語
 * missed となったワンショットのプロンプトを、モデル向けの 1 つの確認通知に包む（claw-code の
 * buildMissedTaskNotification に合わせており、まとめ方も同じ）。タスクファイルはプロジェクトが制御しうる
 * ものなので、そこから読んだプロンプトをユーザーの確認なしに実行してはならない ―― そのまま配信すると、
 * cron_create がスケジュール時に行う承認ゲートを迂回してしまう。
 */
export function buildMissedCronNotification(missed: DurableCronTask[]): string {
  const plural = missed.length > 1;
  const header =
    `The following one-shot scheduled task${plural ? 's were' : ' was'} missed while Qwen Code was not running. ` +
    `${plural ? 'They have' : 'It has'} been removed from ${CRON_TASKS_DISPLAY_PATH} and will not fire again.\n\n` +
    `Do NOT execute ${plural ? 'these prompts' : 'this prompt'} yet. ` +
    `First ask the user whether to run ${plural ? 'each one' : 'it'} now ` +
    `(use the ${ToolNames.ASK_USER_QUESTION} tool if available). ` +
    'Only execute if the user confirms.';

  const blocks = missed.map((task) => {
    const meta = `[${humanReadableCron(task.cron)}, created ${new Date(task.createdAt).toLocaleString()}]`;
    // Use a fence one longer than any backtick run in the prompt so a
    // prompt containing ``` cannot close the fence early and un-wrap the
    // trailing text (CommonMark fence-matching rule).
    // プロンプト内のバッククォートの最長連続よりも 1 つ長いフェンスを使い、``` を含むプロンプトがフェンスを
    // 早く閉じて後続のテキストを包みから出してしまわないようにする（CommonMark のフェンス対応規則）。
    const longestRun = (task.prompt.match(/`+/g) ?? []).reduce(
      (max, run) => Math.max(max, run.length),
      0,
    );
    const fence = '`'.repeat(Math.max(3, longestRun + 1));
    return `${meta}\n${fence}\n${task.prompt}\n${fence}`;
  });

  return `${header}\n\n${blocks.join('\n\n')}`;
}

// 【補足】タスクの cron 式が解析できるかどうか（例外を投げなければ true）。
function hasParseableCron(task: DurableCronTask): boolean {
  try {
    parseCron(task.cron);
    return true;
  } catch {
    return false;
  }
}

// 【補足】ディスク上のタスク（DurableCronTask）をメモリ上のジョブ（CronJob）に変換する。existing があれば
// （リロード時の既存ジョブ）、ジッター・ゲートの状態・ゲート承認を引き継ぐ。省略可能なフィールドは
// `...(cond ? { key: value } : {})` の形で「値があるときだけプロパティを足す」書き方をしている。
// delivery は束縛セッションがあるタスクにだけ引き継ぐ。
function durableTaskToJob(
  task: DurableCronTask,
  recurringMaxAgeMs: number,
  existing?: CronJob,
): CronJob {
  // Jitter is deterministic per (id, cron, recurring) but costly to
  // compute for sparse crons — carry it forward across reloads.
  // ジッターは (id, cron, recurring) ごとに決定的だが、まばらな cron では計算コストが高い ――
  // リロードをまたいで引き継ぐ。
  const jitterMs =
    existing &&
    existing.cronExpr === task.cron &&
    existing.recurring === task.recurring
      ? existing.jitterMs
      : computeJitter(task.id, task.cron, task.recurring);
  const gateStatus = gateStatusAfterReload(task, existing);
  return {
    id: task.id,
    cronExpr: task.cron,
    prompt: task.prompt,
    recurring: task.recurring,
    createdAt: task.createdAt,
    expiresAt: task.recurring ? task.createdAt + recurringMaxAgeMs : Infinity,
    lastFiredAt: task.lastFiredAt ?? undefined,
    jitterMs,
    durable: true,
    ...(task.sessionId ? { boundSessionId: task.sessionId } : {}),
    ...(task.sessionMode ? { sessionMode: task.sessionMode } : {}),
    ...(task.modelServiceId ? { modelServiceId: task.modelServiceId } : {}),
    ...(task.groupId ? { groupId: task.groupId } : {}),
    ...(task.name ? { name: task.name } : {}),
    ...(task.delivery && task.sessionId ? { delivery: task.delivery } : {}),
    ...(task.gate ? { gate: task.gate } : {}),
    // The in-memory summary may be newer than the file's: a quiet settle
    // (other than one ending a failure streak) is persisted only with the
    // next tick, and a reload can land in between.
    // メモリ上のサマリーはファイルのものより新しいことがある: quiet の結果確定（連続失敗を終わらせるもの以外）は
    // 次の tick でしか保存されず、その間にリロードが入りうる。
    ...(gateStatus ? { gateStatus } : {}),
    ...(existing?.gateApproved && existing.gate === task.gate
      ? { gateApproved: true }
      : {}),
  };
}

// 【補足】リロード時のゲート状態を決める。同じゲートコマンドのメモリ上の状態とファイルの状態のうち、
// lastAt が新しい方を採用する。ゲートが変わっていればファイル側（新しいコマンドの状態）を使う。
function gateStatusAfterReload(
  task: DurableCronTask,
  existing?: CronJob,
): CronGateStatus | undefined {
  const fromFile = task.gateStatus;
  // A summary of another command says nothing about this one: a replaced
  // gate starts its own failure streak, so its first failure is reported.
  // 別のコマンドのサマリーはこのコマンドについて何も語らない: 置き換えられたゲートは自分の連続失敗を
  // 一から始めるので、最初の失敗が報告される。
  const inMemory =
    existing && existing.gate === task.gate ? existing.gateStatus : undefined;
  if (!inMemory) return fromFile;
  if (!fromFile || inMemory.lastAt >= fromFile.lastAt) return inMemory;
  return fromFile;
}

// 【補足】メモリ上のジョブを保存用のタスクに変換する（durableTaskToJob の逆方向）。ゲートは
// withTaskGate() を通して condition（ダウングレード用ヒューズ）と一緒に設定する。createDurable() から使う。
function jobToDurableTask(job: CronJob): DurableCronTask {
  return withTaskGate(
    {
      id: job.id,
      cron: job.cronExpr,
      prompt: job.prompt,
      recurring: job.recurring,
      createdAt: job.createdAt,
      lastFiredAt: job.lastFiredAt ?? null,
      ...(job.boundSessionId ? { sessionId: job.boundSessionId } : {}),
      ...(job.sessionMode ? { sessionMode: job.sessionMode } : {}),
      ...(job.name ? { name: job.name } : {}),
      ...(job.delivery ? { delivery: job.delivery } : {}),
      ...(job.gateStatus ? { gateStatus: job.gateStatus } : {}),
    },
    job.gate,
  );
}

/**
 * Computes the next fire time for a cron expression after `afterMs`,
 * accounting for jitter. Returns null if no match in the next year.
 *
 * 日本語
 * ジッターを考慮して、`afterMs` より後の cron 式の次の発火時刻を計算する。向こう 1 年以内に一致が
 * 無ければ null を返す。
 */
function computeNextFireMs(
  cronExpr: string,
  afterMs: number,
  jitterMs: number,
): number | null {
  try {
    const afterDate = new Date(afterMs);
    const next = nextFireTime(cronExpr, afterDate);
    return next.getTime() + jitterMs;
  } catch {
    return null;
  }
}

/**
 * The effective next fire time (epoch ms) the tick will ACTUALLY produce for a
 * durable task — the same authority the scheduler's catch-up detection uses —
 * so a UI countdown lines up with the real fire instead of the bare cron
 * boundary. The tick fires a boundary slot at `slot + jitterMs` (see
 * {@link processJob}); bare `nextFireTime` omits that jitter and would read up
 * to the jitter window (≤15 min for recurring) early. Anchored on the last fire
 * (recurring) / creation (one-shot), not on `now`, so a slot pending only its
 * jitter isn't skipped to the following period. Returns null when the cron
 * can't be projected. Callers should treat a disabled task as "no next fire".
 *
 * 日本語
 * 永続タスクについて tick が実際に生み出す、実効的な次の発火時刻（エポックミリ秒）―― スケジューラーの補填検出が
 * 使うのと同じ基準 ―― なので、UI のカウントダウンは cron の素の境界ではなく、実際の発火に一致する。tick は
 * 境界のスロットを `slot + jitterMs` で発火させる（{@link processJob} 参照）。素の `nextFireTime` はその
 * ジッターを含まないので、ジッター幅（繰り返しでは最大 15 分）だけ早く読めてしまう。`now` ではなく、
 * 最後の発火（繰り返し）／作成時刻（ワンショット）を基準にするので、ジッター待ちだけが残っているスロットが
 * 次の周期まで飛ばされることはない。cron を予測できない場合は null を返す。呼び出し側は、無効化された
 * タスクを「次の発火なし」として扱うこと。
 * 【補足】呼び出し元: packages/cli/src/serve/routes/scheduled-tasks.ts（REST の応答に次回発火時刻を載せる）。
 */
// Memoize the (expensive, up to three minute-stepping cron scans) computation:
// deterministic per (id, cron, recurring, anchor), and the route recomputes it
// per task on every GET/POST/PATCH/run response. A sparse cron (yearly, leap-day)
// costs hundreds of ms per scan, so an un-memoized 50-task list could stall the
// event loop for seconds. A task re-keys only when its anchor advances (a fire)
// or its schedule is edited, so steady-state GETs are all cache hits.
//
// 日本語
// （高コストな、最大 3 回の分単位で進む cron 走査を伴う）計算をメモ化する: (id, cron, recurring, anchor) ごとに
// 決定的であり、ルートは GET/POST/PATCH/run の応答のたびにタスクごとに再計算する。まばらな cron（年 1 回、
// うるう日）は 1 回の走査に数百 ms かかるので、メモ化しないと 50 タスクの一覧でイベントループが数秒止まりうる。
// タスクのキーが変わるのは基準時刻が進んだとき（発火）かスケジュールが編集されたときだけなので、
// 定常状態の GET はすべてキャッシュヒットになる。
// 【補足】キャッシュキーの `\x00`（NUL 文字）は、各要素の区切りとして値の中に現れない文字を使うため。
const nextDurableFireCache = new Map<string, number | null>();
const NEXT_DURABLE_FIRE_CACHE_MAX = 512;

export function nextDurableFireMs(
  task: Pick<
    DurableCronTask,
    'id' | 'cron' | 'recurring' | 'lastFiredAt' | 'createdAt'
  >,
): number | null {
  const anchor = task.recurring
    ? (task.lastFiredAt ?? task.createdAt)
    : task.createdAt;
  const key = `${task.id}\x00${task.cron}\x00${task.recurring ? 1 : 0}\x00${anchor}`;
  const cached = nextDurableFireCache.get(key);
  if (cached !== undefined) return cached;
  const jitter = computeJitter(task.id, task.cron, task.recurring);
  const result = computeNextFireMs(task.cron, anchor, jitter);
  // Clear wholesale on overflow (re-warms on the next request) rather than track
  // LRU — the working set is the current task list, well under the cap.
  // あふれたら LRU を管理するのではなく丸ごとクリアする（次のリクエストで再び温まる）―― 作業集合は現在の
  // タスク一覧であり、上限を大きく下回る。
  if (nextDurableFireCache.size >= NEXT_DURABLE_FIRE_CACHE_MAX) {
    nextDurableFireCache.clear();
  }
  nextDurableFireCache.set(key, result);
  return result;
}

/**
 * Next effective fire time (epoch ms) for an in-memory {@link CronJob}
 * (including `@wakeup` one-shots, which carry an exact `fireAtMs`).
 *
 * 日本語
 * メモリ上の {@link CronJob} の実効的な次の発火時刻（エポックミリ秒）（正確な `fireAtMs` を持つ
 * `@wakeup` のワンショットも含む）。
 * 【補足】nextDurableFireMs と同じキャッシュを共有するが、キーに jitterMs も含めて区別している。
 */
export function nextCronJobFireMs(
  job: Pick<
    CronJob,
    | 'id'
    | 'cronExpr'
    | 'recurring'
    | 'createdAt'
    | 'lastFiredAt'
    | 'jitterMs'
    | 'fireAtMs'
  >,
): number | null {
  if (job.fireAtMs !== undefined) {
    return Number.isFinite(job.fireAtMs) ? job.fireAtMs : null;
  }
  const anchor = job.recurring
    ? (job.lastFiredAt ?? job.createdAt)
    : job.createdAt;
  const key = `${job.id}\x00${job.cronExpr}\x00${job.recurring ? 1 : 0}\x00${anchor}\x00${job.jitterMs}`;
  const cached = nextDurableFireCache.get(key);
  if (cached !== undefined) return cached;
  const result = computeNextFireMs(job.cronExpr, anchor, job.jitterMs);
  if (nextDurableFireCache.size >= NEXT_DURABLE_FIRE_CACHE_MAX) {
    nextDurableFireCache.clear();
  }
  nextDurableFireCache.set(key, result);
  return result;
}
