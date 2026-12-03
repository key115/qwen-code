/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * CronManager — the cron and one-shot-wakeup state of exactly one session.
 *
 * This used to be `scheduler-manager.ts`, a pile of module-level `let`s: one
 * scheduler, one set of wakeup slots, one owner fingerprint, two registered
 * providers. That is correct while a process hosts one session, which is what
 * the CLI did. A daemon that runs several sessions in one process turns every
 * one of those slots into a cross-session write: the second session's
 * `ensureSchedulerStarted` is a no-op because `started` is already true, so it
 * never gets a scheduler of its own and its tasks are filtered by the *first*
 * session's id; its ScheduleWakeup overwrites the first session's pending timer;
 * its `/crontab` lists and deletes the other session's in-memory tasks.
 *
 * So the state moved here, and `Config` holds one instance per session
 * (`Config.getCronManager()`). Every caller reaches it through the Config it
 * already has — the tools are constructed with one, the agent loop carries one,
 * the TUI reads one from ConfigContext. Nothing in this module is reachable
 * without naming a session first, which is the point: the compiler now rejects
 * an un-threaded call site instead of silently picking somebody else's state.
 *
 * Two things stay process-level, both deliberately:
 * - **The exit handler.** One `process.on('exit')` is installed for the whole
 *   process and stops every live manager; see {@link trackManager}. Installing
 *   one per manager would leak a listener per session.
 * - **The presence clocks** in `user-activity-clock.ts` and **the per-task
 *   fire counter** in `cron-fire-registry.ts`. Presence belongs to the person at
 *   the keyboard rather than to a session, and the counter is keyed by task id,
 *   which is unique.
 *
 * The fire registry and the prompt-cache clock are per session and live on this
 * class; `cron-fire-registry.ts` explains what a process-wide copy of either
 * one gets wrong.
 *
 * 日本語
 * CronManager — ちょうど 1 つのセッションが持つ、cron と 1 回限りの wakeup の状態。
 *
 * 以前は `scheduler-manager.ts` で、モジュールレベルの `let` の寄せ集めだった: スケジューラ 1 つ、
 * wakeup 用のスロット 1 組、所有者の指紋 1 つ、登録された provider 2 つ。1 プロセスが 1 セッション
 * だけを持つ間はそれで正しく、CLI はまさにそうだった。しかし 1 プロセスで複数セッションを動かす
 * デーモンでは、それらのスロットすべてがセッションをまたいだ書き込みになる: 2 つ目のセッションの
 * `ensureSchedulerStarted` は `started` がすでに true なので何もせず、自分のスケジューラを持てない
 * まま、そのタスクは *最初の* セッションの ID でフィルタされる。その ScheduleWakeup は最初の
 * セッションの保留タイマーを上書きし、その `/crontab` は別セッションのメモリ上タスクを一覧・削除する。
 *
 * そこで状態をここに移し、`Config` がセッションごとに 1 インスタンスを持つようにした
 * （`Config.getCronManager()`）。呼び出し側はすべて、すでに持っている Config 経由でここに到達する —
 * ツールは Config を受け取って生成され、エージェントループも 1 つ持ち、TUI は ConfigContext から
 * 読む。このモジュールのどれも、先にセッションを指定しなければ到達できない。それが狙いで、
 * セッションを受け渡し忘れた呼び出し箇所は、黙って他人の状態を使う代わりにコンパイラが拒否する。
 *
 * 2 つのものは、どちらも意図的にプロセスレベルのままにしている:
 * - **終了ハンドラー。** `process.on('exit')` をプロセス全体で 1 つだけ登録し、生きている
 *   マネージャーをすべて停止する。{@link trackManager} を参照。マネージャーごとに登録すると、
 *   セッションごとにリスナーが 1 つずつ漏れる。
 * - `user-activity-clock.ts` の **在席クロック** と、`cron-fire-registry.ts` の **タスクごとの
 *   発火カウンター**。在席はセッションではなくキーボードの前の人に属し、カウンターは一意な
 *   タスク ID をキーにしている。
 *
 * 発火レジストリとプロンプトキャッシュの時計はセッション単位で、このクラスに置かれる。
 * どちらかをプロセス全体で 1 つにすると何がまずいかは `cron-fire-registry.ts` が説明している。
 *
 * 【注意: 実装との差異】現在の `cron-fire-registry.ts` には「タスクごとの発火カウンター」も
 * 「プロンプトキャッシュの時計」も存在せず、CronFireRegistry は本クラスが 1 つ持つセッション単位の
 * 保留発火リストだけである（コメントが古い設計を残している【推測】）。
 *
 * 【補足】このファイルの役割: セッション単位の Cron 機能の窓口（ファサード）。主な責務:
 *   1. スケジューラ（cron-scheduler.ts）の起動・停止と、発火時にプロンプトをメッセージキュー
 *      （services/messageQueueManager.ts の enqueuePendingNotification）へ積む処理。
 *   2. タスクの追加・一覧・更新・削除（セッションストアとファイルストアの振り分け）。
 *   3. ScheduleWakeup ツール（tools/schedule-wakeup.ts）用の 1 回限りタイマー（動的ループ）。
 *   4. /loop の予算（最大ターン数・最大クレジット）の管理と、上限到達時の停止通知。
 *   5. loop.md の内容をプロンプトに展開するセンチネル（目印文字列）処理。
 * 生成元は config/config.ts（`config.getCronManager()`）。TUI の AppContainer.tsx は
 * setIsLoadingProvider() で「エージェント処理中か」を伝える。
 */

import { randomUUID } from 'node:crypto';

import { enqueuePendingNotification } from '../services/messageQueueManager.js';
import { coreEvents } from '../utils/events.js';
import { CONFIG_DIR } from '../utils/paths.js';
import { runLogger } from '../utils/runLogger.js';
import { MAX_LOOP_MD_BYTES, readLoopMd } from '../skills/bundled/loop-md.js';
import {
  CronFireRegistry,
  type PendingCronFire,
} from './cron-fire-registry.js';
import {
  buildMissedTaskNotification,
  type CronScheduler,
  createCronScheduler,
} from './cron-scheduler.js';
import {
  type CronTask,
  addCronTaskCredits,
  appendCronTask,
  applyCronTaskUpdate,
  buildCronTask,
  claimCronTask,
  readCronTasks,
  removeCronTasks,
  SessionCronTaskStore,
  updateCronTask,
  updateCronTaskExpiry,
} from './cron-tasks.js';
import { readUserActivityClock } from './user-activity-clock.js';

// ---------------------------------------------------------------------------
// Process-level helpers
// （日本語）プロセスレベルのヘルパー
// ---------------------------------------------------------------------------

/**
 * Process-start timestamp (epoch ms). Used in owner fingerprints to guard
 * against PID reuse after reboot. Computed per call rather than at module load
 * so it stays correct across a test suite that fakes the clock.
 *
 * 日本語
 * プロセスの開始時刻（epoch ミリ秒）。所有者の指紋に含め、再起動後の PID 再利用による誤判定を
 * 防ぐ。モジュール読み込み時ではなく呼び出しのたびに計算するので、時計を偽装（fake timers）する
 * テストスイートでも正しい値になる。
 */
function getProcessStartMs(): number {
  // process.uptime() gives seconds since Node start → derive start epoch.
  // process.uptime() は Node 起動からの秒数を返す → そこから開始時刻（epoch）を逆算する。
  return Date.now() - Math.round(process.uptime() * 1000);
}

/** Identity of the session that created a durable task. （永続タスクを作成したセッションの識別情報） */
export interface CronOwnerFingerprint {
  sessionId: string;
  pid: number;
  procStart: number;
}

/**
 * Build the owner fingerprint for a task created by `sessionId` in this process.
 * Pure — the caller names the session rather than relying on scheduler start
 * order, which is not guaranteed: CronCreate can run before any AppContainer
 * effect, and headless has no AppContainer at all.
 *
 * 日本語
 * このプロセスで `sessionId` が作成したタスク用の、所有者の指紋を作る。
 * 純粋関数 — スケジューラの起動順に頼らず、呼び出し側がセッションを指定する。起動順は保証
 * されないため: CronCreate はどの AppContainer の effect よりも先に動きうるし、headless には
 * そもそも AppContainer が無い。
 */
export function buildOwnerFingerprint(
  sessionId: string,
): CronOwnerFingerprint {
  return { sessionId, pid: process.pid, procStart: getProcessStartMs() };
}

/**
 * Live managers, so the single process-exit handler can stop all of them.
 *
 * Reference-counted by membership: the handler is installed when the first
 * manager starts and never removed, because `process.on('exit')` cannot be
 * un-installed reliably enough to be worth the churn, and an empty set makes it
 * a no-op.
 *
 * 日本語
 * 生きているマネージャーの集合。プロセス終了時のハンドラー 1 つで全部を停止できるようにする。
 *
 * 集合への所属で参照カウントする: ハンドラーは最初のマネージャーが起動したときに登録し、削除は
 * しない。`process.on('exit')` は手間に見合うほど確実には登録解除できず、集合が空なら何もしない
 * だけだからである。
 */
const liveManagers = new Set<CronManager>();
let exitHandlerInstalled = false;

// 【補足】マネージャーを集合に登録し、初回だけ終了ハンドラーを登録する。ensureStarted() から呼ばれ、
// stop() で集合から外される。`[...liveManagers]` とコピーしてから回すのは、stop() が反復中に
// 集合から自分を削除するため。
function trackManager(manager: CronManager): void {
  liveManagers.add(manager);
  if (exitHandlerInstalled) return;
  exitHandlerInstalled = true;
  process.on('exit', () => {
    for (const live of [...liveManagers]) {
      live.stop();
    }
  });
}

/**
 * Credits at a precision that suits the magnitude.
 *
 * A fractional cost has to stay distinguishable from no cost, so small values
 * keep their decimals; large ones do not need them.
 *
 * 日本語
 * 大きさに応じた精度でクレジットを表示する。
 *
 * 端数のコストは「コスト無し」と区別できなければならないので、小さい値は小数を残す。大きい値には
 * 小数は不要。【補足】例: 123.4 → "123"、12.34 → "12.3"、0.123 → "0.12"。
 */
function formatCredits(credits: number): string {
  if (credits >= 100) return String(Math.round(credits));
  if (credits >= 10) return credits.toFixed(1);
  return credits.toFixed(2);
}

// Sentinel detection (strip from prompt on ingestion, track via flags instead).
// Non-global for .test() — a /g regex keeps lastIndex state across calls and
// silently skips matches on the next invocation.
// 日本語
// センチネル（sentinel: 目印の文字列）の検出。取り込み時にプロンプトから取り除き、代わりにフラグで
// 状態を追跡する。.test() 用には g（global）フラグを付けない — /g 付きの正規表現は lastIndex の状態を
// 呼び出しをまたいで保持し、次の呼び出しで一致を黙って読み飛ばしてしまうため。
// 【補足】`_TEST` は有無の判定用、`_STRIP` は replace で全部消す用（こちらは g 付きで直後の改行も消す）。
const LOOP_MD_SENTINEL_TEST = /<<loop\.md(?:-dynamic)?>>/;
const AUTONOMOUS_SENTINEL_TEST = /<<autonomous-loop(?:-dynamic)?>>/;
const LOOP_MD_SENTINEL_STRIP = /<<loop\.md(?:-dynamic)?>>[\n]?/g;
const AUTONOMOUS_SENTINEL_STRIP = /<<autonomous-loop(?:-dynamic)?>>[\n]?/g;

// Sentinel markers used in /loop prompts
// /loop のプロンプトで使うセンチネルの目印
// 【補足】loop.md 系はファイル内容を注入する目印、autonomous 系は注入しない自律ループの目印。
// -dynamic 付きは ScheduleWakeup による動的間隔のループで使われる【推測】。
const SENTINEL_LOOP_MD = '<<loop.md>>';
const SENTINEL_LOOP_MD_DYNAMIC = '<<loop.md-dynamic>>';
const SENTINEL_AUTO = '<<autonomous-loop>>';
const SENTINEL_AUTO_DYNAMIC = '<<autonomous-loop-dynamic>>';

/**
 * Fallback prompt when the wakeup was armed with a pure autonomous sentinel
 * (strips to empty). Mirrors the autonomous tick semantics: re-run the loop
 * instructions established earlier in the conversation.
 *
 * 日本語
 * wakeup が純粋な autonomous センチネルだけで設定された（取り除くと空になる）場合の代替プロンプト。
 * autonomous の tick の意味に合わせる: 会話の前の方で確立されたループ指示を再実行させる。
 */
const AUTONOMOUS_TICK_PROMPT =
  'Autonomous loop tick (dynamic pacing): run the autonomous check using the loop instructions established earlier in this conversation. If you cannot find them, treat this as a no-op tick and end the loop by calling ScheduleWakeup with stop: true.';

// 【補足】ここで付ける "[Running scheduled task (" は
// cron-fire-registry.ts の SCHEDULED_PROMPT_MARKER と一致し、ターン開始時に発火を claim する
// 突き合わせキーになる。この文字列を変えると発火のコスト計上が壊れる。
/** Prefix a prompt with a timestamp for LLM context (CC behavior: transcript time markers). （LLM の文脈用にプロンプトの先頭へタイムスタンプを付ける。CC の挙動: トランスクリプトの時刻マーカー） */
function withTimestamp(prompt: string): string {
  const timeStr = new Intl.DateTimeFormat('en-US', {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  }).format(new Date());
  return `[Running scheduled task (${timeStr})]\n${prompt}`;
}

// 【補足】ScheduleWakeup の遅延は 1 分〜1 時間に丸め込む（clamp）。`60_000` の `_` は桁区切り。
const WAKEUP_MIN_DELAY_MS = 60_000; // 1 minute （最小は 1 分）
const WAKEUP_MAX_DELAY_MS = 3_600_000; // 1 hour （最大は 1 時間）

// 【補足】scheduleWakeup() の戻り値。
export interface ScheduleWakeupResult {
  /** Epoch ms timestamp when the next wakeup will fire. （次の wakeup が発火する時刻（epoch ミリ秒）） */
  scheduledAt: number;
  /** Actual delay used after clamping to the manager's bounds (ms). （マネージャーの範囲に丸め込んだ後、実際に使った遅延（ミリ秒）） */
  actualDelay: number;
  /** True if the requested delay was outside [60, 3600] seconds. （要求された遅延が [60, 3600] 秒の範囲外だった場合に true） */
  wasClamped: boolean;
}

// 【補足】getLoopStatus() の戻り値。ステータスバーや /loops 表示で使う。
export interface LoopStatus {
  /** Whether a one-shot wakeup timer is armed. （1 回限りの wakeup タイマーが設定されているか） */
  pendingWakeup: boolean;
  /** Epoch ms of the next scheduled fire (cron or wakeup), or null. （次に予定されている発火（cron か wakeup）の時刻（epoch ミリ秒）。無ければ null） */
  nextFireMs: number | null;
}

/**
 * What the manager needs from its owner. Deliberately not `Config`: the cron
 * modules sit below the config layer, and a narrow read-only contract keeps the
 * dependency one-directional.
 *
 * 日本語
 * マネージャーが所有者に求めるもの。意図的に `Config` そのものにはしていない: cron のモジュールは
 * config 層より下にあり、狭い読み取り専用の契約にすることで依存を一方向に保つ。
 */
export interface CronManagerHost {
  /**
   * The session this manager belongs to, read live.
   *
   * Live rather than captured at construction so session rotations (/resume,
   * /clear, fork) are picked up without restarting the scheduler. The old
   * module-level design could only promise this through an externally
   * registered provider, and every path that did not register one — headless,
   * daemon — silently froze on the id the scheduler started with.
   *
   * 日本語
   * このマネージャーが属するセッション。毎回その場で読む。
   *
   * 生成時に取り込まず毎回読むのは、セッションの切り替え（/resume, /clear, fork）をスケジューラの
   * 再起動なしで反映するため。旧来のモジュールレベルの設計では、外部から登録する provider を通じて
   * しかこれを保証できず、登録しなかった経路（headless、デーモン）はすべて、スケジューラ起動時の
   * ID のまま黙って固まっていた。
   */
  getSessionId(): string;
}

export interface EnsureCronSchedulerOptions {
  /**
   * Working directory holding `.qwen/scheduled_tasks.json`. Defaults to cwd.
   * Supplying it also detaches the session task store, which is what a caller
   * driving somebody else's workspace wants.
   *
   * 日本語
   * `.qwen/scheduled_tasks.json` を含む作業ディレクトリ。デフォルトは cwd。
   * これを指定するとセッションタスクストアも切り離される。他人のワークスペースを操作する
   * 呼び出し側はそれを望む。
   */
  dir?: string;
}

/**
 * The cron and wakeup state of one session.
 *
 * Constructed by `Config`; reached through `config.getCronManager()`.
 *
 * 日本語
 * 1 セッション分の cron と wakeup の状態。
 *
 * `Config` が生成し、`config.getCronManager()` で取得する。
 */
export class CronManager {
  /** This session's non-durable tasks. Shared with the scheduler and /crontab. （このセッションの非永続タスク。スケジューラと /crontab で共有する） */
  readonly tasks: SessionCronTaskStore;

  /**
   * This session's parked fires and prompt-cache clock. Both describe one
   * conversation rather than the process, so both are released along with the
   * Config that owns this manager.
   *
   * 日本語
   * このセッションの保留中の発火と、プロンプトキャッシュの時計。どちらもプロセスではなく 1 つの会話を
   * 表すので、このマネージャーを所有する Config と一緒に解放される。
   * 【注意: 実装との差異】実際の CronFireRegistry が持つのは保留中の発火だけで、
   * プロンプトキャッシュの時計に相当する状態は見当たらない。
   */
  private readonly fires = new CronFireRegistry();

  private scheduler: CronScheduler | null = null;
  private started = false;

  /**
   * Defers fires while this session's agent is busy.
   *
   * Read at fire time rather than captured at start: the TUI installs its
   * provider from an effect, and the scheduler can already be running by then
   * (CronCreate starts it lazily, from a tool call). Capturing once meant a
   * provider registered after the start was ignored for the rest of the process.
   *
   * 日本語
   * このセッションのエージェントが処理中の間、発火を延期させるための関数。
   *
   * 起動時に取り込まず、発火時に読む: TUI は effect の中で provider を登録するが、その時点で
   * スケジューラがすでに動いていることがある（CronCreate がツール呼び出しから遅延起動するため）。
   * 一度だけ取り込む方式だと、起動後に登録された provider がプロセスが終わるまで無視されていた。
   */
  private isLoadingProvider: (() => boolean) | null = null;

  // ── One-shot wakeup state (ScheduleWakeup tool) ──────────────────────────
  // （日本語）1 回限りの wakeup の状態（ScheduleWakeup ツール用）
  // 【補足】動的ループは「1 回限りのタイマーを毎 tick ごとにモデルが張り直す」ことで続く。
  // 以下はその 1 つの保留タイマーと、発火時に使うプロンプト・フラグ・予算。

  private wakeupTimer: ReturnType<typeof setTimeout> | null = null;
  private wakeupPrompt: string | null = null;
  private wakeupCustomContext?: Readonly<Record<string, string>>;
  private wakeupScheduledAt: number | null = null;
  /** When true, the next wakeup fire should inject loop.md content. （true の場合、次の wakeup 発火で loop.md の内容を注入する） */
  private wakeupInjectLoopMd = false;
  /** When true, the wakeup came from autonomous mode (no file injection). （true の場合、その wakeup は autonomous モード由来（ファイル注入なし）） */
  private wakeupAutonomous = false;

  /**
   * Identity of the current dynamic loop, not of one wakeup.
   *
   * A dynamic loop is a chain of one-shot timers: the model re-arms after every
   * tick. Minting a fresh id per arm would make each tick look like a separate
   * task in the warehouse, so the id is held across re-arms and only released
   * when the loop actually ends.
   *
   * 日本語
   * 1 回の wakeup ではなく、現在の動的ループの識別子。
   *
   * 動的ループは 1 回限りタイマーの連鎖である: モデルが tick のたびに張り直す。張り直すたびに新しい
   * ID を発行すると、各 tick が集計上（warehouse）別々のタスクに見えてしまうので、ID は張り直しを
   * またいで保持し、ループが本当に終わったときにだけ解放する。
   */
  private wakeupLoopId: string | null = null;
  /**
   * Ceilings for the current dynamic loop, and what it has spent against them.
   *
   * A separate track from CronTask because a wakeup is not one: it lives in
   * these fields, so the scheduler's budget gate cannot see it. Without this,
   * `/loop --max-credits 50` on a dynamic loop would be silently ignored, which
   * is worse than rejecting the flag — the user would believe a cap was in place.
   *
   * Sticky across reschedules on purpose. The model calls ScheduleWakeup again
   * on every tick to set the next delay, and a ceiling that reset on each call
   * would never be reached.
   *
   * 日本語
   * 現在の動的ループの上限と、それに対して消費した量。
   *
   * CronTask とは別枠にしているのは、wakeup は CronTask ではないから: これらのフィールドに存在し、
   * スケジューラの予算チェックからは見えない。これが無いと、動的ループでの
   * `/loop --max-credits 50` が黙って無視される。それはフラグを拒否するより悪い — ユーザーは上限が
   * 効いていると信じてしまう。
   *
   * 再スケジュールをまたいで意図的に保持（sticky）する。モデルは毎 tick 次の遅延を設定するために
   * ScheduleWakeup を再度呼ぶので、呼ぶたびにリセットされる上限には永遠に到達しない。
   */
  private wakeupMaxTurns: number | null = null;
  private wakeupMaxCredits: number | null = null;
  private wakeupTurnsUsed = 0;
  private wakeupCreditsUsed = 0;

  /** loop.md content hash, for first-fire vs reminder injection. （loop.md の内容のハッシュ。初回の全文注入かリマインダーかの判定に使う） */
  private lastLoopMdHash: string | null = null;

  /**
   * When this session's user last submitted a prompt.
   *
   * Per session because it exists to tell a loop someone is watching from one
   * they forgot to stop. Shared across sessions, typing in one made every other
   * session's abandoned loop look attended.
   *
   * 日本語
   * このセッションのユーザーが最後にプロンプトを送信した時刻。
   *
   * セッション単位なのは、これが「誰かが見ているループ」と「止め忘れたループ」を見分けるために
   * 存在するから。セッション間で共有すると、1 つのセッションで入力しただけで、他のすべての
   * セッションの放置されたループが見守られているように見えてしまう。
   */
  private lastUserActivityAt: number | undefined;

  constructor(
    private readonly host: CronManagerHost,
    taskStore: SessionCronTaskStore = new SessionCronTaskStore(),
  ) {
    // The store is injectable so a test can seed or inspect it directly;
    // production takes the default and reaches it through `this.tasks`.
    // ストアを注入可能にしているのは、テストが直接中身を仕込んだり調べたりできるようにするため。
    // 本番ではデフォルトを使い、`this.tasks` 経由でアクセスする。
    this.tasks = taskStore;
  }

  // ---------------------------------------------------------------------------
  // Ownership
  // （日本語）所有権（このマネージャーがどのセッションのものか）
  // ---------------------------------------------------------------------------

  /**
   * The session this manager belongs to, read live from the owning Config.
   *
   * What the ownership comparison in /crontab needs; cheaper than minting a
   * fingerprint object on every render.
   *
   * 日本語
   * このマネージャーが属するセッション。所有者の Config からその場で読む。
   *
   * /crontab の所有権の比較に必要なもの。描画のたびに指紋オブジェクトを作るより安い。
   */
  getSessionId(): string {
    return this.host.getSessionId();
  }

  /**
   * This session's fingerprint, stamped on the durable tasks it creates and
   * compared against `createdBySessionId` by the ownership gate.
   *
   * 日本語
   * このセッションの指紋。このセッションが作る永続タスクに記録され、所有権チェックで
   * `createdBySessionId` と比較される。
   */
  getOwnerFingerprint(): CronOwnerFingerprint {
    return buildOwnerFingerprint(this.host.getSessionId());
  }

  // ---------------------------------------------------------------------------
  // Session activity
  // （日本語）セッションのアクティビティ（ユーザー操作の記録）
  // ---------------------------------------------------------------------------

  /**
   * Records that this session's user just submitted a prompt. Called from the
   * agent loop for interactive turns only — a scheduled fire is not user
   * activity, and counting it would make every loop look attended.
   *
   * The coarse signal, and the fallback rather than the primary one: see
   * `getUserIdleDurationMs`.
   *
   * 日本語
   * このセッションのユーザーがプロンプトを送信したことを記録する。エージェントループから、
   * 対話的なターンについてのみ呼ばれる — スケジュール発火はユーザー操作ではなく、それを数えると
   * すべてのループが見守られているように見えてしまう。
   *
   * 粗いシグナルであり、主ではなくフォールバックの方である: `getUserIdleDurationMs` を参照。
   * 【補足】実際の呼び出し元は cron-turn.ts の CronTurn.prepare()。
   */
  markUserActivity(now: number = Date.now()): void {
    this.lastUserActivityAt = now;
  }

  /**
   * Milliseconds since this session's user was last present, or undefined when it
   * has never seen one at all (a pure headless scheduled run).
   *
   * Prefers the host keyboard clock and falls back to this session's submission
   * clock. The later of the two is not taken: the host clock, when present, is
   * strictly better informed, and mixing them would let a stale submission time
   * mask real inactivity. Only the fallback is per session — a physical keyboard
   * belongs to the process, so the injected clock stays shared.
   *
   * 日本語
   * このセッションのユーザーが最後に在席してからのミリ秒数。一度も在席を観測していない
   * （純粋な headless のスケジュール実行）なら undefined。
   *
   * ホストのキーボードクロックを優先し、無ければこのセッションの送信時刻クロックにフォールバック
   * する。2 つのうち新しい方を採るわけではない: ホストのクロックがあるならそちらが厳密に正確で、
   * 混ぜると古い送信時刻が本当の非アクティブ状態を覆い隠しかねない。セッション単位なのは
   * フォールバックだけ — 物理キーボードはプロセスに属するので、注入されたクロックは共有のまま。
   * 【補足】`??` は左辺が null/undefined のときだけ右辺を使う（Java の Optional.orElse に近い）。
   * 【補足】リポジトリ内ではテスト以外の呼び出し元は見当たらない（公開 API として用意されている）。
   */
  getUserIdleDurationMs(now: number = Date.now()): number | undefined {
    const at = readUserActivityClock() ?? this.lastUserActivityAt;
    if (at === undefined) return undefined;
    return Math.max(0, now - at);
  }

  // ---------------------------------------------------------------------------
  // Fire registry
  // （日本語）発火レジストリ
  // ---------------------------------------------------------------------------

  // 【補足】cron-turn.ts の CronTurn.prepare() がターン開始時に呼ぶ。
  /** Claims the fires this session parked that `promptText` actually carries. （このセッションが保留した発火のうち、`promptText` に実際に含まれているものを claim する） */
  claimPendingFires(promptText: string): PendingCronFire[] {
    return this.fires.claimPendingFires(promptText);
  }

  // ---------------------------------------------------------------------------
  // Scheduler lifecycle
  // （日本語）スケジューラのライフサイクル
  // ---------------------------------------------------------------------------

  /**
   * Tell the scheduler when this session's agent is busy, so fires defer to the
   * next tick instead of landing mid-turn.
   *
   * Pass null to clear. Replaces the old module-level
   * `registerIsLoadingProvider`, which every session in the process overwrote.
   *
   * 日本語
   * このセッションのエージェントが処理中かどうかをスケジューラに伝え、発火がターンの途中に
   * 割り込まず次の tick に延期されるようにする。
   *
   * null を渡すと解除。旧来のモジュールレベルの `registerIsLoadingProvider`（プロセス内の全セッションが
   * 上書きし合っていた）を置き換える。
   * 【補足】packages/harness/cli/src/ui/AppContainer.tsx が登録・解除する。
   */
  setIsLoadingProvider(fn: (() => boolean) | null): void {
    this.isLoadingProvider = fn;
  }

  /**
   * Start the scheduler. Idempotent — calling again after the first is a no-op.
   * （日本語）スケジューラを起動する。冪等（idempotent）— 2 回目以降の呼び出しは何もしない。
   *
   * 【補足】ここで createCronScheduler() に各コールバックを渡す。発火時の流れ:
   *   1. スケジューラが発火を決める → fireContext.registerFire() で発火を保留（cron-fire-registry.ts）
   *   2. onFireTask でセンチネルを展開し、withTimestamp() でマーカーを付け、
   *      enqueuePendingNotification() でこのセッション宛てにメッセージキューへ積む
   *   3. 後でエージェントループがキューを取り出してターンを実行し、CronTurn が発火を claim する
   * onFireTask を渡しているので、通常の発火で onFire は呼ばれない（onMissed も渡しているため
   * missed 通知でも onFire は使われない）。onFire はスケジューラ API の必須項目として残っている。
   */
  ensureStarted(options?: EnsureCronSchedulerOptions): void {
    if (this.started) return;
    this.started = true;

    runLogger.debug('[CronManager] Starting cron scheduler');

    this.scheduler = createCronScheduler({
      onFire: (prompt: string) => {
        // 【補足】コールバック自体は同期関数なので、非同期処理（loop.md 読み込み）は即時実行の
        // async アロー関数 `(async () => {...})()` に包み、`void` で Promise を待たないことを明示する。
        void (async () => {
          const expanded = await this.expandSentinel(prompt);
          runLogger.debug(
            `[CronManager] Cron fired, enqueueing prompt: ${expanded.slice(0, 80)}...`,
          );
          enqueuePendingNotification({
            prompt: withTimestamp(expanded),
            commandMode: 'task-notification',
            priority: 'later',
            // Ownership stamp, read live so a rotated session still stamps
            // correctly. Every queue consumer filters on this field; without it a
            // fire is drained by whichever session is idle, or by none under ACP.
            // 日本語: 所有者の印。セッションが切り替わっても正しく付くよう、その場で読む。キューの
            // 利用側はすべてこのフィールドで絞り込む。無いと、発火はたまたま暇なセッションに
            // 取り出されるか、ACP ではどのセッションにも取り出されない。
            sessionId: this.host.getSessionId(),
          });
        })();
      },
      onFireTask: (task) => {
        void (async () => {
          const expanded = await this.expandSentinel(task.prompt);
          runLogger.debug(
            `[CronManager] Cron fired, enqueueing prompt: ${expanded.slice(0, 80)}...`,
          );
          enqueuePendingNotification({
            prompt: withTimestamp(expanded),
            commandMode: 'task-notification',
            priority: 'later',
            sessionId: this.host.getSessionId(),
            ...(task.customContext !== undefined
              ? { customContext: task.customContext }
              : {}),
          });
          // Emit TurnComplete-adjacent event so CLI layer can react (e.g. show a
          // toast). Reuses user-feedback for lightweight observability.
          // 日本語: TurnComplete に近いイベントを出し、CLI 層が反応できるようにする（例: トースト表示）。
          // 軽量な観測手段として user-feedback を再利用している。
          const timeStr = new Intl.DateTimeFormat('en-US', {
            month: 'short',
            day: 'numeric',
            hour: 'numeric',
            minute: 'numeric',
          }).format(new Date());
          coreEvents.emitFeedback(
            'info',
            `Scheduled task triggered (${timeStr})`,
          );
        })();
      },
      onMissed: (missed) => {
        // 【補足】停止中に予定時刻を過ぎた 1 回限りのタスクを、まとめて 1 通の確認通知として積む。
        // 発火の保留（registerFire）はしないので、このターンのコストはどのタスクにも計上されない。
        const customContext = missed.find(
          (task) => task.customContext !== undefined,
        )?.customContext;
        enqueuePendingNotification({
          prompt: buildMissedTaskNotification(missed),
          commandMode: 'task-notification',
          priority: 'later',
          sessionId: this.host.getSessionId(),
          ...(customContext !== undefined ? { customContext } : {}),
        });
        const timeStr = new Intl.DateTimeFormat('en-US', {
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: 'numeric',
        }).format(new Date());
        coreEvents.emitFeedback(
          'info',
          `Scheduled task triggered (${timeStr})`,
        );
      },
      isLoading: () => this.isLoadingProvider?.() ?? false,
      // The registry describes this conversation rather than the process: a
      // shared one let one session's turn claim the fires another session's
      // scheduler had parked. Composed here rather than handed over as the
      // registry itself, so the scheduler has one seam and cannot reach the
      // claim side that belongs to the agent loop.
      // 日本語: レジストリはプロセスではなくこの会話を表す。共有にすると、あるセッションのターンが、
      // 別セッションのスケジューラが保留した発火を claim できてしまっていた。レジストリそのものを
      // 渡さずここで包んで渡すのは、スケジューラの接点を 1 つに絞り、エージェントループに属する
      // claim 側に手が届かないようにするため。
      fireContext: {
        registerFire: (fire) => this.fires.registerFire(fire),
      },
      dir: options?.dir,
      // A caller that points the scheduler at somebody else's workspace has no
      // business firing that workspace's in-memory tasks — which do not exist
      // there anyway. Preserves the old `dir !== undefined` bypass.
      // 日本語: スケジューラを他人のワークスペースに向ける呼び出し側には、そのワークスペースの
      // メモリ上タスクを発火させる筋合いは無い — そもそもそこには存在しない。旧来の
      // `dir !== undefined` による回避と同じ挙動を保つ。
      ...(options?.dir === undefined ? { sessionTasks: this.tasks } : {}),
      // Ownership gate. Session-only tasks live in this manager's own store and
      // always fire. File-backed (durable) tasks fire only when this session
      // created them; foreign-owned and legacy no-owner tasks are skipped and
      // surfaced as 'unclaimed' in /crontab for explicit claiming.
      // 日本語: 所有権のゲート。セッション専用タスクはこのマネージャー自身のストアにあり、常に発火する。
      // ファイル保存（永続）タスクは、このセッションが作成したものだけが発火する。他者所有や所有者
      // 無しの旧形式のタスクはスキップされ、/crontab に 'unclaimed' として表示されて明示的な claim を待つ。
      // 【補足】セッション ID が空（取得できない）場合は判定できないので全部発火させる。
      filter: (t, isSession) => {
        if (isSession) return true;
        const me = this.host.getSessionId();
        if (!me) return true;
        return t.createdBySessionId === me;
      },
      // Told to both audiences on purpose. The user needs to know their schedule
      // stopped and why, or a silent stop looks like a bug; the model needs it in
      // the conversation, or it will keep reasoning as though the loop is running.
      // 日本語: 意図的に両方の相手に伝える。ユーザーには、スケジュールが止まったことと理由を知らせる
      // 必要がある（黙って止まるとバグに見える）。モデルには会話の中で伝える必要がある（さもないと
      // ループが動いている前提で考え続ける）。
      onBudgetExhausted: (task, verdict) => {
        if (!verdict) return;
        const spent =
          verdict.reason === 'max-turns'
            ? `${verdict.reached} of ${verdict.limit} turns`
            : `${formatCredits(verdict.reached)} of ${verdict.limit} credits`;
        const summary = `Scheduled task ${task.id} stopped: it used ${spent}.`;

        coreEvents.emitFeedback('info', summary);
        enqueuePendingNotification({
          prompt:
            `${summary} The task has been removed and will not fire again. ` +
            `Do not recreate it unless the user asks; report the stop instead, and ` +
            `mention that a new limit can be set with /loop --max-turns or ` +
            `--max-credits.`,
          commandMode: 'task-notification',
          priority: 'later',
          sessionId: this.host.getSessionId(),
          ...(task.customContext !== undefined
            ? { customContext: task.customContext }
            : {}),
        });
      },
    });

    this.scheduler.start();
    trackManager(this);
  }

  /**
   * Stop the scheduler and release its watcher and interval.
   * Safe to call when it was never started, and safe to call twice.
   *
   * 日本語
   * スケジューラを停止し、ファイル監視とインターバルタイマーを解放する。
   * 一度も起動していなくても、2 回呼んでも安全。
   * 【補足】wakeup タイマーはここでは止めない（cancelWakeup() が別にある）。
   */
  stop(): void {
    liveManagers.delete(this);
    if (this.scheduler) {
      runLogger.debug('[CronManager] Stopping cron scheduler');
      this.scheduler.stop();
      this.scheduler = null;
    }
    this.started = false;
  }

  isStarted(): boolean {
    return this.started;
  }

  /** Epoch ms of the next scheduled cron fire, or null if nothing is scheduled. （次の cron 発火予定時刻（epoch ミリ秒）。予定が無ければ null） */
  getNextFireTime(): number | null {
    return this.scheduler?.getNextFireTime() ?? null;
  }

  /** Snapshot for the status bar and /loops. （ステータスバーと /loops 用のスナップショット） */
  // 【補足】cron と wakeup のうち早い方を次回発火時刻とする。
  getLoopStatus(): LoopStatus {
    const cronNext = this.getNextFireTime();
    const wakeupNext = this.wakeupScheduledAt;

    let nextFireMs: number | null = null;
    if (cronNext !== null && wakeupNext !== null) {
      nextFireMs = Math.min(cronNext, wakeupNext);
    } else {
      nextFireMs = cronNext ?? wakeupNext;
    }

    return {
      pendingWakeup: this.wakeupTimer !== null,
      nextFireMs,
    };
  }

  // ---------------------------------------------------------------------------
  // Task store — this session's in-memory tasks plus the shared file store
  // （日本語）タスクストア — このセッションのメモリ上タスクと、共有のファイルストア
  // ---------------------------------------------------------------------------

  /** This session's non-durable tasks. Never written to disk. （このセッションの非永続タスク。ディスクには書かれない） */
  getSessionTasks(): CronTask[] {
    return this.tasks.getAll();
  }

  /** Drop this session's non-durable tasks, e.g. when the session ends. （このセッションの非永続タスクを捨てる。例: セッション終了時） */
  clearSessionTasks(): void {
    this.tasks.clear();
  }

  /**
   * Create a task. When `durable` is false it is held in this session's memory
   * only — it fires on schedule here but is never written to disk and dies with
   * the session.
   *
   * Returns the generated id. The caller is responsible for having already
   * validated the cron string.
   *
   * 日本語
   * タスクを作成する。`durable` が false ならこのセッションのメモリにだけ保持される — ここで
   * スケジュールどおり発火するが、ディスクには書かれず、セッションと共に消える。
   *
   * 生成した ID を返す。cron 文字列の検証は呼び出し側が事前に済ませておく責任がある。
   * 【補足】呼び出し元は CronCreate ツール（src/tools/cron-create.ts）や /loop など【推測】。
   * サブエージェントが作ったタスク（agentId あり）は常に非永続として扱われる想定。
   */
  async addTask(
    cron: string,
    prompt: string,
    recurring: boolean,
    durable: boolean,
    opts?: {
      dir?: string;
      agentId?: string;
      permanent?: boolean;
      expiresAt?: number;
      maxTurns?: number;
      maxCredits?: number;
      customContext?: Readonly<Record<string, string>>;
    },
  ): Promise<string> {
    const task = buildCronTask(cron, prompt, recurring, {
      ...(opts?.permanent !== undefined ? { permanent: opts.permanent } : {}),
      ...(opts?.expiresAt !== undefined ? { expiresAt: opts.expiresAt } : {}),
      ...(opts?.maxTurns !== undefined ? { maxTurns: opts.maxTurns } : {}),
      ...(opts?.maxCredits !== undefined ? { maxCredits: opts.maxCredits } : {}),
      ...(opts?.customContext !== undefined
        ? { customContext: opts.customContext }
        : {}),
      // Only a durable task can be seen by another session, so only a durable
      // task needs to say who made it.
      // 日本語: 他のセッションから見えるのは永続タスクだけなので、作成者を名乗る必要があるのも
      // 永続タスクだけ。
      ...(durable ? { owner: this.getOwnerFingerprint() } : {}),
    });

    if (!durable) {
      this.tasks.add({
        ...task,
        ...(opts?.agentId ? { agentId: opts.agentId } : {}),
      });
      return task.id;
    }

    await appendCronTask(task, opts?.dir);
    return task.id;
  }

  /**
   * File-backed tasks plus this session's in-memory ones, the latter marked
   * `durable: false` so callers can tell them apart.
   *
   * Merges the session store only when `dir` is omitted — a caller pointing at
   * somebody else's workspace has no session store to merge with.
   *
   * 日本語
   * ファイル保存のタスクに、このセッションのメモリ上タスクを加えたもの。後者は呼び出し側が
   * 区別できるよう `durable: false` の印が付く。
   *
   * セッションストアを合流させるのは `dir` が省略されたときだけ — 他人のワークスペースを
   * 指す呼び出し側には、合流させるセッションストアが無い。
   * 【補足】`false as const` は型を boolean ではなくリテラル型 false に固定する書き方。
   */
  async listTasks(dir?: string): Promise<CronTask[]> {
    const fileTasks = await readCronTasks(dir);
    if (dir !== undefined) return fileTasks;
    const session = this.tasks
      .getAll()
      .map((t) => ({ ...t, durable: false as const }));
    return [...fileTasks, ...session];
  }

  /**
   * Remove tasks by id from this session's store and the file store.
   *
   * The session store goes first and, when it accounts for every id, the file
   * round-trip is skipped entirely.
   *
   * 日本語
   * ID を指定して、このセッションのストアとファイルストアからタスクを削除する。
   *
   * セッションストアを先に処理し、そこですべての ID が見つかればファイルの読み書きは丸ごと省く。
   */
  async removeTasks(ids: string[], dir?: string): Promise<void> {
    if (ids.length === 0) return;
    if (dir === undefined && this.tasks.remove(ids) === ids.length) return;
    await removeCronTasks(ids, dir);
  }

  // 【補足】セッション側に見つかればメモリ上で更新し、無ければファイルを更新する。
  /** Update fields on a task, in this session's store or in the file. （タスクのフィールドを更新する。対象はこのセッションのストアかファイル） */
  async updateTask(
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
    const sessionTask = this.tasks.find(id);
    if (sessionTask) {
      applyCronTaskUpdate(sessionTask, update);
      return true;
    }
    return updateCronTask(id, update, dir);
  }

  // 【補足】ファイル側の処理は cron-tasks.ts の updateCronTaskExpiry と同じルール。
  /** Update expiry on a task, in this session's store or in the file. （タスクの有効期限を更新する。対象はこのセッションのストアかファイル） */
  async updateTaskExpiry(
    id: string,
    update: { expiresAt?: number; permanent?: boolean },
    dir?: string,
  ): Promise<boolean> {
    const sessionTask = this.tasks.find(id);
    if (sessionTask) {
      if (update.permanent !== undefined) {
        sessionTask.permanent = update.permanent || undefined;
      }
      sessionTask.expiresAt = update.expiresAt;
      return true;
    }
    return updateCronTaskExpiry(id, update, dir);
  }

  /** Re-bind a durable task to this session (explicit claim from /crontab). （永続タスクをこのセッションに結び付け直す。/crontab からの明示的な claim） */
  claimTask(id: string, dir?: string): Promise<boolean> {
    return claimCronTask(id, this.getOwnerFingerprint(), dir);
  }

  /**
   * Charge a completed run against the task's allowance.
   *
   * Session tasks are counted in memory. Their total dies with the session,
   * which is the same deal as the task itself; a user watching a session task
   * run still wants to know what it is spending.
   *
   * 日本語
   * 完了した実行を、タスクの予算に計上する。
   *
   * セッションタスクはメモリ上で数える。その合計はセッションと共に消えるが、それはタスク自体と
   * 同じ扱いである。セッションタスクの実行を見ているユーザーも、何を消費しているかは知りたい。
   * 【補足】cron-turn.ts の CronTurn.finish() からターン終了時に呼ばれる。
   */
  async addTaskCredits(
    id: string,
    credits: number,
    dir?: string,
  ): Promise<void> {
    if (!Number.isFinite(credits) || credits <= 0) return;
    // Session store first, and without the file write queue: nothing here
    // touches the file, so there is nothing to serialise against.
    // セッションストアを先に、しかもファイル書き込みキューを通さずに処理する: ここでは
    // ファイルに触れないので、直列化する相手が無い。
    const sessionTask = this.tasks.find(id);
    if (sessionTask) {
      sessionTask.creditsUsed = (sessionTask.creditsUsed ?? 0) + credits;
      return;
    }
    await addCronTaskCredits(id, credits, dir);
  }

  // ---------------------------------------------------------------------------
  // One-shot wakeup (ScheduleWakeup tool)
  // （日本語）1 回限りの wakeup（ScheduleWakeup ツール）
  // ---------------------------------------------------------------------------

  /**
   * Schedule a one-shot wakeup after `delayMs`. Fires once then auto-clears;
   * calling again replaces the previous timer.
   *
   * Semantics: calling = continue the loop; not calling = end the loop.
   *
   * 日本語
   * `delayMs` 後に 1 回限りの wakeup を予約する。1 回発火したら自動で消える。再度呼ぶと前の
   * タイマーを置き換える。
   *
   * 意味論: 呼ぶ = ループを続ける。呼ばない = ループを終える。
   *
   * 【補足】packages/harness/core/src/tools/schedule-wakeup.ts から呼ばれる。手順:
   *   1. 遅延を 1 分〜1 時間に丸め込む。
   *   2. 既存のタイマーを（ループ ID は残したまま）消し、ループ ID が無ければ発行する。
   *   3. 予算の上限は初回に指定された値を保持する（`??=` は左辺が null/undefined のときだけ代入）。
   *   4. センチネルを取り除いたプロンプトとフラグを保存し、setTimeout で fireWakeup() を予約する。
   */
  scheduleWakeup(
    delayMs: number,
    prompt: string,
    reason?: string,
    budget?: { maxTurns?: number; maxCredits?: number },
    customContext?: Readonly<Record<string, string>>,
  ): ScheduleWakeupResult {
    const actualDelay = Math.max(
      WAKEUP_MIN_DELAY_MS,
      Math.min(WAKEUP_MAX_DELAY_MS, delayMs),
    );
    const wasClamped = actualDelay !== delayMs;

    // Clear the timer without ending the loop: re-arming is how a dynamic loop
    // continues, so the loop identity must survive it.
    // 日本語: ループを終わらせずにタイマーだけを消す。張り直しは動的ループが続く方法なので、
    // ループの識別子はそれをまたいで残らなければならない。
    this.clearWakeupTimer();
    if (!this.wakeupLoopId) this.wakeupLoopId = randomUUID().slice(0, 8);

    // Ceilings are sticky. The model re-arms on every tick, and only the first
    // arm carries the flags the user typed; taking the latest value each time
    // would let a later arm without them silently remove the cap.
    // 日本語: 上限は保持（sticky）される。モデルは tick のたびに張り直すが、ユーザーが入力したフラグを
    // 持つのは最初の張り直しだけ。毎回最新の値を採ると、フラグ無しの後の張り直しで上限が黙って
    // 外れてしまう。
    if (budget?.maxTurns !== undefined && budget.maxTurns > 0) {
      this.wakeupMaxTurns ??= budget.maxTurns;
    }
    if (budget?.maxCredits !== undefined && budget.maxCredits > 0) {
      this.wakeupMaxCredits ??= budget.maxCredits;
    }

    // Strip sentinel markers from prompt on ingestion — track via flags instead.
    // This ensures the stored prompt is always clean for display, and the two
    // sentinel families keep their distinct semantics (loop.md injects the file;
    // autonomous never does).
    // 日本語: 取り込み時にプロンプトからセンチネルの目印を取り除き、代わりにフラグで追跡する。
    // これにより保存されたプロンプトは表示用に常にきれいで、2 系統のセンチネルはそれぞれの意味を
    // 保つ（loop.md はファイルを注入する。autonomous は決して注入しない）。
    const hasLoopMdSentinel = LOOP_MD_SENTINEL_TEST.test(prompt);
    const hasAutoSentinel = AUTONOMOUS_SENTINEL_TEST.test(prompt);
    const cleanPrompt = prompt
      .replace(LOOP_MD_SENTINEL_STRIP, '')
      .replace(AUTONOMOUS_SENTINEL_STRIP, '')
      .trim();
    this.wakeupInjectLoopMd = hasLoopMdSentinel;
    this.wakeupAutonomous = hasAutoSentinel;

    const scheduledAt = Date.now() + actualDelay;
    this.wakeupPrompt = cleanPrompt;
    this.wakeupCustomContext =
      customContext === undefined
        ? undefined
        : Object.freeze({ ...customContext });
    this.wakeupScheduledAt = scheduledAt;

    // 【補足】タイマー発火時: 保存していた状態をローカル変数に退避してからフィールドをクリアし、
    // fireWakeup() に渡す。先にクリアするのは、fireWakeup() 内（の非同期処理中）に新しい
    // scheduleWakeup() が呼ばれても、古い状態と混ざらないようにするため【推測】。
    this.wakeupTimer = setTimeout(() => {
      this.wakeupTimer = null;
      const p = this.wakeupPrompt;
      const wakeupCustomContext = this.wakeupCustomContext;
      const injectLoopMd = this.wakeupInjectLoopMd;
      const autonomous = this.wakeupAutonomous;
      this.wakeupPrompt = null;
      this.wakeupCustomContext = undefined;
      this.wakeupScheduledAt = null;
      this.wakeupInjectLoopMd = false;
      this.wakeupAutonomous = false;
      void this.fireWakeup(
        p,
        injectLoopMd,
        autonomous,
        `Loop wakeup fired${reason ? `: ${reason}` : ''}`,
        reason,
        wakeupCustomContext,
      );
    }, actualDelay);
    // 【補足】unref() したタイマーは、それだけでは Node.js プロセスの終了を妨げない。
    this.wakeupTimer.unref?.();

    return { scheduledAt, actualDelay, wasClamped };
  }

  // 【補足】タイマーがあって消した場合に true を返す。
  /** Tears down the pending timer and its prompt state, leaving the loop identity. （保留中のタイマーとそのプロンプト状態を片付ける。ループの識別子は残す） */
  private clearWakeupTimer(): boolean {
    if (!this.wakeupTimer) return false;
    clearTimeout(this.wakeupTimer);
    this.wakeupTimer = null;
    this.wakeupPrompt = null;
    this.wakeupCustomContext = undefined;
    this.wakeupScheduledAt = null;
    this.wakeupInjectLoopMd = false;
    this.wakeupAutonomous = false;
    return true;
  }

  /**
   * Cancel a pending wakeup. Returns true if one was cancelled.
   *
   * This is the loop actually ending (the model called `stop: true`, or the tool
   * tore it down), so the loop identity is released here — unlike the
   * internal re-arm path, which keeps it.
   *
   * 日本語
   * 保留中の wakeup を取り消す。取り消した場合は true を返す。
   *
   * これはループが本当に終わる場合（モデルが `stop: true` を指定した、またはツールが片付けた）
   * なので、ループの識別子はここで解放する — 識別子を残す内部の張り直し経路とは異なる。
   */
  cancelWakeup(): boolean {
    const cancelled = this.clearWakeupTimer();
    this.wakeupLoopId = null;
    // The allowance belongs to the loop, not to the session. Leaving the spend
    // behind would have the next loop start already partly spent, and leaving
    // the ceiling behind would apply it to a loop nobody capped.
    // 日本語: 予算はセッションではなくループに属する。消費量を残すと次のループが最初から一部消費済みで
    // 始まり、上限を残すと誰も上限を設定していないループにそれが適用されてしまう。
    this.wakeupMaxTurns = null;
    this.wakeupMaxCredits = null;
    this.wakeupTurnsUsed = 0;
    this.wakeupCreditsUsed = 0;
    return cancelled;
  }

  /** The pending wakeup's scheduled epoch ms, or null. （保留中の wakeup の予定時刻（epoch ミリ秒）。無ければ null） */
  getPendingWakeupTime(): number | null {
    return this.wakeupScheduledAt;
  }

  /** Details about the pending wakeup, or null if none. （保留中の wakeup の詳細。無ければ null） */
  getWakeupDetails(): { scheduledAt: number; prompt: string } | null {
    // wakeupPrompt may be '' (pure-sentinel wakeup) — only null means "no wakeup".
    // 日本語: wakeupPrompt は ''（純粋なセンチネルだけの wakeup）でありうる — 「wakeup 無し」を
    // 表すのは null だけ。
    if (!this.wakeupScheduledAt || this.wakeupPrompt === null) return null;
    return { scheduledAt: this.wakeupScheduledAt, prompt: this.wakeupPrompt };
  }

  /**
   * Update the pending wakeup's prompt and/or reschedule with a new delay.
   * Returns the new scheduled time, or null if no wakeup was pending.
   *
   * 日本語
   * 保留中の wakeup のプロンプトを更新し、かつ／または新しい遅延で再スケジュールする。
   * 新しい予定時刻を返す。保留中の wakeup が無ければ null。
   * 【補足】再スケジュール経路では fireWakeup() に reason と customContext を渡しておらず、
   * scheduleWakeup() 経由の発火とは通知文や引き継ぐ識別情報が異なる点に注意。
   */
  updateWakeup(opts: {
    prompt?: string;
    delaySeconds?: number;
  }): number | null {
    if (!this.wakeupTimer || this.wakeupPrompt === null) return null;

    if (opts.prompt !== undefined) {
      this.wakeupPrompt = opts.prompt;
    }

    if (opts.delaySeconds !== undefined) {
      // Reschedule: cancel old timer, set new one with same callback logic
      // 日本語: 再スケジュール: 古いタイマーを取り消し、同じコールバック処理で新しいタイマーを張る。
      const requestedDelay = opts.delaySeconds * 1000;
      const newDelay = Math.max(
        WAKEUP_MIN_DELAY_MS,
        Math.min(WAKEUP_MAX_DELAY_MS, requestedDelay),
      );
      clearTimeout(this.wakeupTimer);
      this.wakeupScheduledAt = Date.now() + newDelay;

      this.wakeupTimer = setTimeout(() => {
        this.wakeupTimer = null;
        const p = this.wakeupPrompt;
        const injectLoopMd = this.wakeupInjectLoopMd;
        const autonomous = this.wakeupAutonomous;
        this.wakeupPrompt = null;
        this.wakeupScheduledAt = null;
        this.wakeupInjectLoopMd = false;
        this.wakeupAutonomous = false;
        void this.fireWakeup(
          p,
          injectLoopMd,
          autonomous,
          'Loop wakeup fired (rescheduled)',
        );
      }, newDelay);
      this.wakeupTimer.unref?.();
    }

    return this.wakeupScheduledAt;
  }

  /**
   * Charge a completed turn against the dynamic loop's allowance.
   *
   * Called from the same place that charges a CronTask, so a dynamic loop and a
   * fixed one are metered by one code path rather than two that can drift.
   *
   * 日本語
   * 完了したターンを、動的ループの予算に計上する。
   *
   * CronTask を計上するのと同じ場所（cron-turn.ts の CronTurn.finish()）から呼ばれるので、
   * 動的ループと固定ループは、ずれうる 2 つの経路ではなく 1 つのコード経路で計測される。
   * 【補足】クレジット上限が設定されていないループでは何も記録しない。
   */
  addWakeupCredits(credits: number): void {
    if (!Number.isFinite(credits) || credits <= 0) return;
    if (this.wakeupMaxCredits === null) return;
    this.wakeupCreditsUsed += credits;
  }

  /**
   * Why the dynamic loop should stop, as the sentence to show, or null to
   * continue.
   *
   * Turns are checked before credits for the same reason as the CronTask gate: a
   * loop that hit both reports the limit the user more likely set deliberately.
   *
   * 日本語
   * 動的ループを止めるべき理由を、表示する文として返す。続けてよければ null。
   *
   * CronTask の予算チェックと同じ理由で、ターン数をクレジットより先に確認する: 両方に達した
   * ループは、ユーザーが意図的に設定した可能性が高い方の上限を報告する。
   */
  private checkWakeupBudget(): string | null {
    if (this.wakeupMaxTurns !== null && this.wakeupTurnsUsed >= this.wakeupMaxTurns) {
      return `Loop stopped: it used ${this.wakeupTurnsUsed} of ${this.wakeupMaxTurns} turns.`;
    }
    if (
      this.wakeupMaxCredits !== null &&
      this.wakeupCreditsUsed >= this.wakeupMaxCredits
    ) {
      return `Loop stopped: it used ${formatCredits(this.wakeupCreditsUsed)} of ${this.wakeupMaxCredits} credits.`;
    }
    return null;
  }

  /**
   * Shared fire logic for wakeup timers (initial schedule and reschedule).
   * Resolves the final prompt from the stored clean prompt + sentinel flags,
   * then enqueues it as a task notification.
   *
   * 日本語
   * wakeup タイマー（初回の予約と再スケジュール）で共有する発火処理。
   * 保存されたきれいなプロンプトとセンチネルのフラグから最終的なプロンプトを決め、
   * タスク通知としてキューに積む。
   * 【補足】手順: 1. loop.md 注入 → 2. 空なら代替プロンプト → 3. 予算チェック（超過なら停止通知）
   * → 4. ターン数を加算し発火を保留（parkWakeupFire）→ 5. タイムスタンプ付きでキューへ積む。
   * cron 発火（priority: 'later'）と違い、wakeup は 'next' で積まれる。
   */
  private async fireWakeup(
    p: string | null,
    injectLoopMd: boolean,
    autonomous: boolean,
    feedbackText: string,
    reason?: string,
    customContext?: Readonly<Record<string, string>>,
  ): Promise<void> {
    let finalPrompt = p || '';

    if (injectLoopMd) {
      const loopMd = await readLoopMd();
      if (loopMd) {
        const content = loopMd.truncated
          ? `> WARNING: loop.md was truncated to ${MAX_LOOP_MD_BYTES} bytes.\n\n${loopMd.content}`
          : loopMd.content;
        finalPrompt = finalPrompt
          ? `## Loop tasks (from loop.md)\n\n${content}\n\n---\n\n${finalPrompt}`
          : `## Loop tasks (from loop.md)\n\n${content}`;
      }
    }

    // Pure-sentinel prompts strip to '' — fall back so the wakeup still fires
    // instead of being silently dropped (the loop must never die unannounced).
    // 日本語: センチネルだけのプロンプトは取り除くと '' になる — wakeup が黙って捨てられず発火するよう
    // 代替を用意する（ループが予告なく死ぬことがあってはならない）。
    if (!finalPrompt) {
      if (autonomous) {
        finalPrompt = AUTONOMOUS_TICK_PROMPT;
      } else if (injectLoopMd) {
        // loop.md mode but the file is gone — tell the model so it can stop cleanly.
        // 日本語: loop.md モードなのにファイルが無い — モデルに伝えて、きれいに停止できるようにする。
        finalPrompt =
          `Loop tick: the ${CONFIG_DIR}/loop.md task file was scheduled for this loop but no longer exists. End the loop by calling ScheduleWakeup with stop: true, or ask the user how to proceed.`;
      } else {
        runLogger.debug(
          '[ScheduleWakeup] Wakeup skipped: empty prompt and no sentinel flags',
        );
        return;
      }
    }

    runLogger.debug(`[ScheduleWakeup] Firing wakeup: ${reason ?? 'no reason'}`);

    // Budget gate, before the wakeup is enqueued. Checked here rather than at
    // schedule time because credits only become known after a turn has run, and
    // this is the last point where the loop can be stopped without paying again.
    // 日本語: 予算チェック。wakeup をキューに積む前に行う。予約時ではなくここで確認するのは、
    // クレジットはターンを実行した後にしか分からず、ここが再び支払わずにループを止められる最後の
    // 地点だからである。
    const spent = this.checkWakeupBudget();
    if (spent) {
      this.cancelWakeup();
      coreEvents.emitFeedback('info', spent);
      enqueuePendingNotification({
        prompt:
          `${spent} The dynamic loop has been cancelled and will not wake again. ` +
          `Do not reschedule it unless the user asks; report the stop instead, and ` +
          `mention that a new limit can be set with /loop --max-turns or ` +
          `--max-credits.`,
        commandMode: 'task-notification',
        priority: 'next',
        sessionId: this.host.getSessionId(),
        ...(customContext !== undefined ? { customContext } : {}),
      });
      return;
    }

    this.wakeupTurnsUsed += 1;
    this.parkWakeupFire();
    enqueuePendingNotification({
      prompt: withTimestamp(finalPrompt),
      commandMode: 'task-notification',
      priority: 'next',
      sessionId: this.host.getSessionId(),
      ...(customContext !== undefined ? { customContext } : {}),
    });
    coreEvents.emitFeedback('info', feedbackText);
  }

  /**
   * Parks one dynamic wakeup fire so the agent loop can claim and charge it.
   * （日本語）動的 wakeup の発火を 1 回分保留し、エージェントループが claim して計上できるようにする。
   * 【補足】taskId にはループ ID を使い、isWakeup: true で cron タスクと区別する。
   */
  private parkWakeupFire(): void {
    const loopId = this.wakeupLoopId;
    if (!loopId) return;
    this.fires.registerFire({ taskId: loopId, isWakeup: true });
  }

  // ---------------------------------------------------------------------------
  // Sentinel expansion (loop.md injection)
  // （日本語）センチネルの展開（loop.md の注入）
  // ---------------------------------------------------------------------------

  /**
   * Expand sentinel markers in a fired prompt.
   *
   * - `<<loop.md>>` / `<<loop.md-dynamic>>` → inject loop.md content (full on
   *   first fire or edit, reminder on subsequent unchanged fires).
   * - `<<autonomous-loop>>` / `<<autonomous-loop-dynamic>>` → strip sentinel
   *   (autonomous mode has no file injection).
   *
   * "First fire" is per session: the hash that decides between full content and
   * reminder belongs to whichever conversation is about to receive it, so a
   * second session in the same process must not inherit the first one's.
   *
   * 日本語
   * 発火したプロンプト内のセンチネルの目印を展開する。
   *
   * - `<<loop.md>>` / `<<loop.md-dynamic>>` → loop.md の内容を注入する（初回の発火やファイル編集後は
   *   全文、内容が変わらない以降の発火ではリマインダー文）。
   * - `<<autonomous-loop>>` / `<<autonomous-loop-dynamic>>` → センチネルを取り除く
   *   （autonomous モードにファイル注入は無い）。
   *
   * 「初回の発火」はセッション単位: 全文かリマインダーかを決めるハッシュは、それを受け取ろうと
   * している会話に属するので、同じプロセスの 2 つ目のセッションが 1 つ目のものを引き継いでは
   * ならない。
   * 【補足】リマインダーにするのは、全文は会話履歴（キャッシュされたプロンプトの前半部分）に
   * すでにあるため。毎回全文を入れるとトークンを無駄に消費する。
   */
  async expandSentinel(prompt: string): Promise<string> {
    // Quick check: does the prompt contain any sentinel?
    // 簡易チェック: プロンプトにセンチネルが含まれているか？
    const hasLoopMdSentinel =
      prompt.includes(SENTINEL_LOOP_MD) ||
      prompt.includes(SENTINEL_LOOP_MD_DYNAMIC);
    const hasAutoSentinel =
      prompt.includes(SENTINEL_AUTO) ||
      prompt.includes(SENTINEL_AUTO_DYNAMIC);

    if (!hasLoopMdSentinel && !hasAutoSentinel) return prompt;

    let result = prompt;

    // Expand loop.md sentinels
    // loop.md のセンチネルを展開する
    if (hasLoopMdSentinel) {
      const loopMd = await readLoopMd();
      if (loopMd) {
        const isFirstOrChanged = this.lastLoopMdHash !== loopMd.contentHash;
        this.lastLoopMdHash = loopMd.contentHash;

        let injection: string;
        if (isFirstOrChanged) {
          // Full content injection
          // 全文を注入する
          const truncWarning = loopMd.truncated
            ? `> WARNING: loop.md was truncated to ${MAX_LOOP_MD_BYTES} bytes. Keep the task list concise.\n\n`
            : '';
          injection =
            `## Loop tasks (from loop.md)\n\n` +
            truncWarning +
            `The user configured a loop-tasks file. Work through the tasks defined below; these are the instructions for this tick and every subsequent tick (the reminder on later fires refers back to this message).\n\n---\n\n${loopMd.content}\n\n---`;
        } else {
          // Reminder on subsequent unchanged fires
          // 内容が変わらない以降の発火ではリマインダー
          injection =
            'Reminder: continue working through the loop.md tasks from the first fire (the full content is in the cached message-prefix above). Refer back to those instructions.';
        }

        result = result
          .replace(SENTINEL_LOOP_MD, injection)
          .replace(SENTINEL_LOOP_MD_DYNAMIC, injection);
      } else {
        // No loop.md file found — strip sentinels silently
        // loop.md ファイルが見つからない — 黙ってセンチネルを取り除く
        result = result
          .replace(SENTINEL_LOOP_MD, '')
          .replace(SENTINEL_LOOP_MD_DYNAMIC, '');
      }
    }

    // Strip autonomous sentinels (they don't inject file content)
    // autonomous のセンチネルを取り除く（これらはファイル内容を注入しない）
    if (hasAutoSentinel) {
      result = result
        .replace(SENTINEL_AUTO, '')
        .replace(SENTINEL_AUTO_DYNAMIC, '');
    }

    return result.trim();
  }
}
