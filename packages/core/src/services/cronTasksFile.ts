/**
 * File I/O for durable cron tasks. Reads/writes the per-project tasks file
 * under the user's runtime dir (`~/.qwen/tmp/<project-hash>/`), NOT the
 * working tree — durable tasks are the user's own automation against a
 * project, not project-shared config, so they live alongside the other
 * per-project-private runtime state (checkpoints, shell history) and never
 * become a committed/pulled prompt-injection surface.
 * Session-only tasks never touch this module.
 *
 * 日本語
 * 永続（durable）cron タスクのファイル入出力。プロジェクトごとのタスクファイルを、作業ツリーでは
 * なくユーザーの実行時ディレクトリ（`~/.qwen/tmp/<project-hash>/`）配下で読み書きする ――
 * 永続タスクはユーザー自身がプロジェクトに対して設定する自動化であり、プロジェクトで共有する
 * 設定ではない。そのため他のプロジェクト固有・非公開の実行時状態（チェックポイント、シェル履歴）と
 * 同じ場所に置き、コミットされたり pull されたりしてプロンプトインジェクションの入口になることがない。
 * セッション限定のタスクはこのモジュールに一切触れない。
 */

// 【補足】このファイルの役割（追加説明）:
// - タスクファイル `scheduled_tasks.json`（DurableCronTask の JSON 配列）の型定義・検証・読み書き。
// - updateCronTasks(): プロセス内ミューテックス + プロセス間ロックファイル（`<file>.lock`）で
//   直列化した read-modify-write。packages/core/src/services/cronScheduler.ts、
//   packages/cli/src/serve/routes/scheduled-tasks.ts（デーモンの REST ルート）などから呼ばれる。
// - 削除の墓標（tombstone）`<file>.deletions`: 削除されたタスク ID ごとに世代番号を記録し、
//   別プロセスが「消費済みワンショットタスクの復元」を行う際に、その間に削除されていないかを
//   検証できるようにする（isCronTaskDeletionObservationIntact）。
// - 実行履歴（runs）のリングバッファ操作、ゲート（gate）関連のフィールド操作。
// 読み取り側は「壊れたファイルを空として扱わない（fail closed）」方針で一貫している。

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Mutex } from 'async-mutex';

import { atomicWriteJSON } from '../utils/atomicFileWrite.js';
import { getProjectHash } from '../utils/paths.js';
import { Storage } from '../config/storage.js';

// Shared with the daemon's session-creation cap (standalone-sessions.ts uses
// this constant for its `modelServiceId`) so a model service id accepted for a
// session is always schedulable, and vice versa.
//
// 日本語
// デーモンのセッション作成時の上限と共有している（standalone-sessions.ts は `modelServiceId` に
// この定数を使う）。これにより、セッションで受け付けられたモデルサービス ID は必ずスケジュール可能になり、
// その逆も成り立つ。
export const MAX_CRON_TASK_ROUTING_ID_LENGTH = 256;

// 【補足】ルーティング用 ID（modelServiceId / groupId）の妥当性検査。空でなく、上限以下の長さで、
// 制御文字（コード 0〜31 と 127）を含まない文字列なら true。
// 戻り値型 `value is string` は型述語（type predicate）で、true のとき呼び出し側で value が
// string 型に絞り込まれる（Java の instanceof パターンマッチに近い役割）。
export function isValidCronTaskRoutingId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_CRON_TASK_ROUTING_ID_LENGTH &&
    !Array.from(value).some((character) => {
      const code = character.charCodeAt(0);
      return code <= 31 || code === 127;
    })
  );
}

/**
 * One entry in a recurring task's bounded run history — a record that the
 * task actually fired, surfaced by the Web Shell scheduled-tasks page. Only
 * recurring tasks accrue these: a one-shot is removed from disk the moment it
 * fires, so there is no surviving entry to attach history to.
 *
 * 日本語
 * 繰り返しタスクの、上限付き実行履歴の 1 エントリ ―― タスクが実際に発火したことの記録で、
 * Web Shell のスケジュールタスク画面に表示される。これが溜まるのは繰り返しタスクだけ:
 * ワンショットは発火した瞬間にディスクから削除されるので、履歴を付ける対象のエントリが残らない。
 */
export interface CronTaskRun {
  /** Fire time (epoch ms), minute-aligned like `lastFiredAt`. （発火時刻（エポックミリ秒）。`lastFiredAt` と同様に分単位に揃えられている） */
  at: number;
  /**
   * How the run was delivered:
   *  - `'scheduled'` — fired on time by the running scheduler tick.
   *  - `'catch-up'` — a recurring fire that came due while no session owned
   *    the schedule, delivered late when a session took over.
   *  - `'manual'` — triggered by the user via the management UI's "run now",
   *    not by the scheduler.
   * Absent is treated as `'scheduled'` by consumers. Typed loosely (any
   * string is accepted on read) so a future kind can't fail validation on an
   * older reader.
   *
   * 日本語
   * 実行がどのように届けられたか:
   *  - `'scheduled'` ―― 稼働中のスケジューラーの tick で時間どおりに発火した。
   *  - `'catch-up'` ―― どのセッションもスケジュールを所有していない間に期限が来た繰り返し発火で、
   *    セッションが引き継いだときに遅れて届けられた。
   *  - `'manual'` ―― スケジューラーではなく、管理 UI の「今すぐ実行」でユーザーが起動した。
   * 値が無い場合、利用側は `'scheduled'` として扱う。型は緩く扱う（読み込み時は任意の文字列を
   * 受け付ける）ので、将来追加される種類が古い読み手で検証エラーになることはない。
   */
  kind?: 'scheduled' | 'catch-up' | 'manual';
  /** Correlates an in-flight dispatch with this exact run entry. Older entries
   * without it retain timestamp-selection compatibility.
   * （進行中のディスパッチをこの実行エントリと正確に対応付ける ID。これを持たない古いエントリは、
   * タイムスタンプで選択する従来方式との互換性を保つ） */
  runId?: string;
  /**
   * Id of the session that owned the schedule when this fire ran — the session
   * whose transcript contains the run. Lets a management UI link a run back to
   * the conversation it happened in. Absent on tool-created history or when no
   * owner id was known.
   *
   * 日本語
   * この発火が実行されたときにスケジュールを所有していたセッションの ID ―― その実行が記録された
   * トランスクリプトを持つセッション。管理 UI が実行をそれが起きた会話へリンクできるようにする。
   * ツールが作成した履歴や、所有者 ID が不明だった場合は存在しない。
   */
  sessionId?: string;
  /** The daemon could not create the fresh session requested for this run.
   * Absent means the dispatch did not fail (or predates this field).
   * （この実行のために要求された新規セッションを、デーモンが作成できなかった。
   * 値が無い場合は、ディスパッチが失敗しなかった（またはこのフィールド導入前の記録）ことを意味する） */
  sessionDispatchFailed?: boolean;
  /**
   * How the task's gate (see {@link DurableCronTask.gate}) decided this fire.
   * Quiet fires are never booked as runs — a one-minute gate would flush the
   * ring in twenty minutes — so a present value is always one that reached a
   * session: the prompt with the gate's output, or a failure/blocked notice.
   *
   * 日本語
   * タスクのゲート（{@link DurableCronTask.gate} 参照）がこの発火をどう判定したか。
   * quiet の発火は実行として記録しない ―― 1 分間隔のゲートだと 20 分でリングが流れてしまうため。
   * したがって値がある場合は必ずセッションに届いたもの: ゲート出力付きのプロンプト、
   * または失敗／ブロックの通知。
   */
  gate?: CronGateRunOutcome;
  /**
   * READ-ONLY backward-compatibility field. A pre-removal version stamped this
   * on a fire whose precondition withheld the prompt (it was booked as a run
   * but nothing executed). The isolated/precondition machinery is gone, so this
   * is never written anymore — but stored history still carries it, and dropping
   * it would misreport a deliberately-skipped fire as an ordinary successful
   * run. Preserved through read/validation/passthrough so the UI keeps its
   * "skipped" marker on legacy entries. Absent = a real dispatched run.
   *
   * 日本語
   * 後方互換のための読み取り専用フィールド。削除前の旧バージョンは、前提条件（precondition）によって
   * プロンプトが保留された発火にこれを付けていた（実行としては記録されたが何も実行されていない）。
   * isolated/precondition の仕組みはもう無いので書き込まれることはないが、保存済みの履歴には残っており、
   * これを捨てると意図的にスキップされた発火を通常の成功実行として誤報告してしまう。
   * 読み込み・検証・受け渡しを通して保持し、UI が旧エントリに「スキップ」表示を出し続けられるようにする。
   * 値が無い = 実際にディスパッチされた実行。
   */
  withheld?: boolean;
}

/** Cap on a task's on-disk run history. A ring, newest kept — this bounds the
 * per-task growth of the tasks file (every fire already rewrites it to stamp
 * `lastFiredAt`, so appending a capped run adds no extra write, only bytes).
 * （タスクごとのディスク上の実行履歴の上限。新しいものを残すリング構造 ―― これでタスクファイルの
 * タスク単位の肥大化を抑える（発火のたびに `lastFiredAt` を書くためにファイルは既に書き直されているので、
 * 上限付きの実行記録を追加しても余分な書き込みは発生せず、増えるのはバイト数だけ）） */
export const MAX_TASK_RUNS = 20;

export const MAX_CHANNEL_DELIVERY_NAME_LENGTH = 2048;
export const MAX_CHANNEL_DELIVERY_TARGET_ID_LENGTH = 2048;

// 【補足】タスクの実行結果をどこへ届けるか。現状はチャネル（チャット連携の channel。ユーザー宛て
// または チャット宛て）のみ。isValidDelivery() で余分なキーが無いことまで厳密に検証される。
export interface CronTaskDelivery {
  kind: 'channel';
  target: {
    channelName: string;
    type: 'user' | 'chat';
    id: string;
  };
}

/** A gate outcome that reached a session (quiet fires reach nothing). （セッションに届いたゲート結果。quiet の発火は何にも届かない） */
export type CronGateRunOutcome = 'delivered' | 'failed' | 'blocked';

// 【補足】文字列リテラルのユニオン型。Java の enum の代わりによく使われる TypeScript の書き方。
export type CronGateOutcome = 'quiet' | CronGateRunOutcome;

/**
 * Running summary of a task's gate, kept on the job and persisted for
 * durable tasks so a management UI can show "quiet ×41 · last delivered
 * 13:05 · 0 failures" without reading the run ring.
 *
 * 日本語
 * タスクのゲートの集計サマリー。ジョブ上に保持され、永続タスクでは保存もされるので、管理 UI は
 * 実行リングを読まずに「quiet ×41 · 最終配信 13:05 · 失敗 0」のように表示できる。
 */
export interface CronGateStatus {
  /** Fire time (epoch ms) of the most recent gate run. （直近のゲート実行の発火時刻（エポックミリ秒）） */
  lastAt: number;
  lastOutcome: CronGateOutcome;
  /** Quiet fires since the last delivery (reset when the gate delivers). （最後の配信以降の quiet 発火回数。ゲートが配信するとリセット） */
  quietSinceDelivery: number;
  /** Epoch ms of the last fire whose output reached a session. （出力がセッションに届いた最後の発火のエポックミリ秒） */
  lastDeliveredAt?: number;
  /**
   * Failed and blocked fires since the last quiet or delivered one. A notice
   * goes out when the streak starts and when it changes (failed to blocked
   * or back, another reason to block); the rest are counted here so
   * `cron_list` and the task card can still show them.
   *
   * 日本語
   * 最後の quiet／配信以降の、失敗およびブロックされた発火の回数。通知は連続失敗が始まったときと
   * 変化したとき（failed から blocked へ、またはその逆、別の理由でのブロック）に送られる。
   * それ以外はここで数えるだけにして、`cron_list` やタスクカードで表示できるようにする。
   */
  consecutiveFailures: number;
  /** One line describing the most recent failure; cleared on success. （直近の失敗を説明する 1 行。成功するとクリアされる） */
  lastError?: string;
}

// 【補足】タスクファイルに保存される 1 タスクの形。必須は id/cron（5 フィールドの cron 式）/prompt
// （発火時にモデルへ渡す指示）/recurring（繰り返しか一回限りか）/createdAt/lastFiredAt。
// それ以外は管理 UI・セッション束縛・ゲート等のために後から追加された省略可能フィールドで、
// 古いファイルとの互換のため「無い場合の既定値」が各フィールドの説明に定められている。
export interface DurableCronTask {
  id: string;
  cron: string;
  prompt: string;
  recurring: boolean;
  createdAt: number;
  lastFiredAt: number | null;
  /**
   * Optional display name, shown in management UIs (the Web Shell
   * scheduled-tasks page). Absent on tool-created tasks — consumers fall
   * back to the prompt. Never used for scheduling.
   *
   * 日本語
   * 省略可能な表示名。管理 UI（Web Shell のスケジュールタスク画面）に表示される。ツールが作成した
   * タスクには無く、利用側はプロンプトで代用する。スケジューリングには一切使われない。
   */
  name?: string;
  /**
   * Whether the task is active. Absent or `true` = scheduled; `false` =
   * kept on disk but skipped by the scheduler — a reversible "off" switch
   * for the management UI. Absent defaults to enabled so tool-created
   * tasks (which never write this field) keep firing.
   *
   * 日本語
   * タスクが有効かどうか。無い場合または `true` = スケジュール対象。`false` = ディスクには残すが
   * スケジューラーはスキップする ―― 管理 UI 用の元に戻せる「オフ」スイッチ。無い場合の既定は有効なので、
   * （このフィールドを決して書かない）ツール作成のタスクは発火し続ける。
   */
  enabled?: boolean;
  /**
   * Set when a task was disabled BY archiving its bound session (not by the
   * user's own off-switch). Only such tasks are re-enabled when the session is
   * unarchived, so a task the user deliberately disabled stays disabled across
   * an archive/unarchive cycle. Cleared on re-enable.
   *
   * 日本語
   * （ユーザー自身のオフスイッチではなく）束縛先セッションのアーカイブによって無効化されたときに設定される。
   * セッションのアーカイブ解除時に再有効化されるのはこのようなタスクだけなので、ユーザーが意図的に
   * 無効にしたタスクはアーカイブ／解除を経ても無効のまま残る。再有効化時にクリアされる。
   */
  disabledByArchive?: boolean;
  /**
   * Id of the session this task is bound to. The task fires only inside that
   * session, so its transcript is the task's run history. Absent on unbound
   * tool-created and legacy tasks, which use the shared durable owner.
   *
   * 日本語
   * このタスクが束縛されているセッションの ID。タスクはそのセッション内でのみ発火するので、
   * そのトランスクリプトがタスクの実行履歴になる。束縛されていないツール作成タスクや旧タスクには無く、
   * それらは共有の永続オーナー（ロックを持つセッション）を使う。
   */
  sessionId?: string;
  /** False when the caller, rather than the task, owns the bound session.
   * Absent means task-owned for backward compatibility.
   * （束縛先セッションを、タスクではなく呼び出し側が所有している場合は false。
   * 後方互換のため、無い場合はタスク所有とみなす） */
  sessionOwnedByTask?: boolean;
  /** Where executions run. Absent defaults to the historical behavior:
   * every fire reuses the task's bound session.
   * （実行をどこで行うか。無い場合は従来の動作: 毎回の発火でタスクの束縛先セッションを再利用する。
   * 'per_run' は発火ごとに新しいセッションを作る） */
  sessionMode?: 'persistent' | 'per_run';
  /** Model service selected for each fresh per-run session. Absent uses the
   * workspace default.
   * （per-run で毎回作る新規セッションに選択するモデルサービス。無い場合はワークスペースの既定） */
  modelServiceId?: string;
  /** Named session group assigned to each fresh per-run session. （per-run で毎回作る新規セッションに割り当てる名前付きセッショングループ） */
  groupId?: string;
  delivery?: CronTaskDelivery;
  /**
   * Bounded, newest-last history of recent fires (capped at MAX_TASK_RUNS).
   * Absent on tool-created tasks and on any task that has not fired yet.
   * Appended at the scheduler's persist sites via {@link appendCronRun}.
   *
   * 日本語
   * 最近の発火の、上限付きで新しいものが末尾の履歴（上限 MAX_TASK_RUNS）。
   * ツール作成のタスクや、まだ一度も発火していないタスクには無い。
   * スケジューラーの永続化箇所で {@link appendCronRun} を通じて追加される。
   */
  runs?: CronTaskRun[];
  /**
   * Shell command the scheduler runs at each fire, outside the model. Empty
   * stdout and exit 0 skip the fire; output delivers the fire with the output
   * attached; a non-zero exit or timeout is reported when the gate starts
   * failing, not at every fire. See
   * `docs/design/2026-10-21-scheduled-task-gate.md`. Always written together
   * with {@link DurableCronTask.condition} through {@link withTaskGate}.
   *
   * 日本語
   * スケジューラーが各発火時にモデルの外で実行するシェルコマンド。stdout が空で終了コード 0 なら
   * 発火をスキップし、出力があれば出力を添えて発火を届け、非 0 終了やタイムアウトはゲートが失敗し
   * 始めたときに報告する（毎回の発火ごとではない）。
   * `docs/design/2026-10-21-scheduled-task-gate.md` を参照。常に {@link withTaskGate} を通じて
   * {@link DurableCronTask.condition} と一緒に書き込まれる。
   */
  gate?: string;
  // 【補足】ゲートの集計状態（CronGateStatus）。発火のたびにスケジューラーが更新・保存する。
  gateStatus?: CronGateStatus;
  /**
   * Downgrade fuse for `gate`. Older binaries ignore `gate` and would fire a
   * gated task unconditionally; they do, however, fail closed on a non-empty
   * `condition` (the removed isolated-mode precondition). The writer mirrors
   * the gate here so an older reader withholds the task instead of running it
   * every slot. This version never reads it except in
   * {@link taskHasLegacyCondition}, which ignores it when `gate` is present.
   *
   * 日本語
   * `gate` のためのダウングレード用ヒューズ。古いバイナリは `gate` を無視するため、ゲート付きタスクを
   * 無条件に発火させてしまう。しかし古いバイナリは、空でない `condition`（削除された isolated モードの
   * 前提条件）があると安全側に倒して実行しない。そこで書き込み側はゲートをここにも複製し、古い読み手が
   * 毎スロット実行するのではなくタスクを保留するようにする。このバージョンでは
   * {@link taskHasLegacyCondition} 以外でこれを読むことはなく、そこでも `gate` があれば無視する。
   */
  condition?: string;
}

/**
 * Sets or clears a task's gate. The downgrade fuse must move with the gate:
 * a gate without the fuse runs unconditionally on an older binary, and a fuse
 * without the gate makes this version treat the task as a legacy precondition
 * and never fire it. Returns a fresh task.
 *
 * 日本語
 * タスクのゲートを設定またはクリアする。ダウングレード用ヒューズはゲートと一緒に動かなければならない:
 * ヒューズの無いゲートは古いバイナリでは無条件に実行され、ゲートの無いヒューズはこのバージョンで
 * タスクを旧前提条件として扱われ、決して発火しなくなる。新しいタスクオブジェクトを返す（元は変更しない）。
 * 【補足】`const { gate: _gate, condition: _condition, ...rest } = task;` は分割代入で gate と condition を
 * 取り除いた残り（rest）を得るイディオム。`_` 付きの名前は「未使用」を示す慣習。
 */
export function withTaskGate(
  task: DurableCronTask,
  gate: string | undefined,
): DurableCronTask {
  const { gate: _gate, condition: _condition, ...rest } = task;
  return gate ? { ...rest, gate, condition: gate } : rest;
}

/** How a per-run fire's fresh-session dispatch ended: the session the run
 * actually executes in, and whether creating a fresh one failed first.
 * （per-run 発火の新規セッションへのディスパッチがどう終わったか: 実行が実際に行われるセッションと、
 * 新規セッションの作成が先に失敗したかどうか） */
export interface CronRunSessionOutcome {
  sessionId?: string;
  dispatchFailed?: boolean;
}

/**
 * Stamps a fresh-session dispatch outcome onto the run recorded at `firedAt`.
 * Returns the task unchanged when no such run exists (one-shots are deleted on
 * fire, and a run whose write has not landed yet has nothing to annotate).
 *
 * 日本語
 * 新規セッションへのディスパッチ結果を、`firedAt` に記録された実行に書き込む。
 * そのような実行が存在しなければタスクをそのまま返す（ワンショットは発火時に削除されるし、
 * 書き込みがまだ反映されていない実行には注記する対象がない）。
 * 【補足】runId が指定されていれば時刻と runId の両方で一致を探す。イミュータブルに更新し、
 * 新しい runs 配列を持つ新しいタスクオブジェクトを返す。
 */
export function annotateCronRunSession(
  task: DurableCronTask,
  firedAt: number,
  outcome: CronRunSessionOutcome,
  runId?: string,
): DurableCronTask {
  const index =
    task.runs?.findIndex(
      (run) =>
        run.at === firedAt && (runId === undefined || run.runId === runId),
    ) ?? -1;
  if (index < 0 || !task.runs) return task;
  const run: CronTaskRun = { ...task.runs[index]! };
  delete run.sessionId;
  delete run.sessionDispatchFailed;
  if (outcome.sessionId) run.sessionId = outcome.sessionId;
  if (outcome.dispatchFailed) run.sessionDispatchFailed = true;
  const runs = [...task.runs];
  runs[index] = run;
  return { ...task, runs };
}

/**
 * Appends a run record to a task's bounded history ring (newest last), capping
 * at {@link MAX_TASK_RUNS} by dropping the oldest. Pure — returns a fresh
 * array and treats an absent/foreign `runs` as empty, so it is safe on a task
 * that predates the field. Shared by every scheduler persist site so the cap
 * is enforced in exactly one place.
 *
 * 日本語
 * タスクの上限付き履歴リング（新しいものが末尾）に実行記録を追加し、{@link MAX_TASK_RUNS} を
 * 超えたら最古のものを捨てる。純粋関数 ―― 新しい配列を返し、`runs` が無い／配列でない場合は空として
 * 扱うので、このフィールドより前のタスクにも安全に使える。上限が 1 か所だけで強制されるよう、
 * スケジューラーのすべての永続化箇所で共有している。
 */
export function appendCronRun(
  runs: CronTaskRun[] | undefined,
  entry: CronTaskRun,
): CronTaskRun[] {
  const base = Array.isArray(runs) ? runs : [];
  // In time order: a gated fire is booked when its gate settles, under its
  // own slot, which can be older than a manual run booked meanwhile.
  // 時刻順に挿入する: ゲート付きの発火はゲートの結果が確定した時点で自分のスロット時刻で記録されるため、
  // その間に記録された手動実行より古いことがある。そのため末尾から遡って挿入位置を探す。
  let at = base.length;
  while (at > 0 && base[at - 1]!.at > entry.at) at--;
  const next = [...base.slice(0, at), entry, ...base.slice(at)];
  return next.length > MAX_TASK_RUNS
    ? next.slice(next.length - MAX_TASK_RUNS)
    : next;
}

/**
 * True for a task written by a pre-removal version as an `isolated` task with a
 * `condition` precondition. The field is no longer part of {@link
 * DurableCronTask} (validation accepts it as an unknown key), so it is read off
 * the raw object. A blank/absent condition is not a gate.
 *
 * The isolated run mode and its preconditions were removed; such a task can no
 * longer be evaluated. Every consumer — the scheduler, the REST list view, and
 * the manual `/run` endpoint — uses this to FAIL CLOSED (skip / block / reject)
 * so a removed safety gate ("only run when X") can never silently degrade into
 * "always run" on any path. The user re-creates the task if they still want it.
 *
 * A task with a `gate` is not legacy: its `condition` is the downgrade fuse
 * written by {@link withTaskGate} for older readers, and this version runs
 * the gate instead.
 *
 * 日本語
 * 削除前の旧バージョンが、`condition` 前提条件付きの `isolated` タスクとして書き込んだタスクなら true。
 * このフィールドはもう {@link DurableCronTask} の一部ではない（検証では未知のキーとして受け入れる）ので、
 * 生のオブジェクトから読む。空／無い condition はゲートではない。
 *
 * isolated 実行モードとその前提条件は削除されたため、そのようなタスクはもう評価できない。
 * すべての利用側 ―― スケジューラー、REST の一覧表示、手動の `/run` エンドポイント ―― はこれを使って
 * 安全側に倒し（FAIL CLOSED: スキップ／ブロック／拒否）、削除された安全ゲート（「X のときだけ実行」）が
 * どの経路でも黙って「常に実行」に劣化しないようにする。まだ必要ならユーザーがタスクを作り直す。
 *
 * `gate` を持つタスクは旧タスクではない: その `condition` は古い読み手のために {@link withTaskGate} が
 * 書いたダウングレード用ヒューズであり、このバージョンは代わりにゲートを実行する。
 * 【補足】`task as unknown as Record<string, unknown>` は、型定義に無いプロパティを読むための
 * 二段階キャスト（一度 unknown を経由しないと TypeScript が直接のキャストを許さない）。
 */
export function taskHasLegacyCondition(task: DurableCronTask): boolean {
  if (typeof task.gate === 'string' && task.gate.length > 0) return false;
  const condition = (task as unknown as Record<string, unknown>)['condition'];
  return typeof condition === 'string' && condition.length > 0;
}

// 【補足】ゲート結果として許される文字列の集合（検証用）。
const GATE_OUTCOMES: ReadonlySet<string> = new Set([
  'quiet',
  'delivered',
  'failed',
  'blocked',
]);

// 【補足】保存された gateStatus の形を検証する型ガード。不正なら isValidTask() 全体が false になる。
function isValidGateStatus(value: unknown): value is CronGateStatus {
  if (typeof value !== 'object' || value === null) return false;
  const status = value as Record<string, unknown>;
  return (
    isFiniteTimestamp(status['lastAt']) &&
    typeof status['lastOutcome'] === 'string' &&
    GATE_OUTCOMES.has(status['lastOutcome']) &&
    typeof status['quietSinceDelivery'] === 'number' &&
    typeof status['consecutiveFailures'] === 'number' &&
    (status['lastDeliveredAt'] === undefined ||
      isFiniteTimestamp(status['lastDeliveredAt'])) &&
    (status['lastError'] === undefined ||
      typeof status['lastError'] === 'string')
  );
}

/**
 * True for a task written by a pre-removal version with `runMode: 'isolated'`
 * (with or without a precondition). The field is no longer part of {@link
 * DurableCronTask}, so it is read off the raw object.
 *
 * Unlike a legacy precondition (which is a safety gate → fail closed), a bare
 * isolated task has no gate: it can still run, just no longer in a fresh
 * per-run session — it now accumulates history in its bound session. So the
 * scheduler still fires it, but logs a one-time notice so an operator who
 * relied on the clean-slate isolation is not left wondering why runs now differ.
 *
 * 日本語
 * 削除前の旧バージョンが `runMode: 'isolated'`（前提条件の有無は問わない）で書き込んだタスクなら true。
 * このフィールドはもう {@link DurableCronTask} の一部ではないので、生のオブジェクトから読む。
 *
 * 旧前提条件（安全ゲートなので安全側に倒す）と違い、前提条件の無い isolated タスクにはゲートが無い:
 * まだ実行はできるが、もう実行ごとの新規セッションでは動かず、束縛先セッションに履歴を蓄積していく。
 * そのためスケジューラーは発火させ続けるが、一度だけ通知をログに出し、まっさらな分離環境に
 * 依存していた運用者が、なぜ実行結果が変わったのか戸惑わないようにする。
 */
export function taskHasLegacyRunMode(task: DurableCronTask): boolean {
  return (task as unknown as Record<string, unknown>)['runMode'] === 'isolated';
}

/**
 * Generates an 8-character base36 id for a durable task. Shared by the
 * scheduler (`CronScheduler`) and the daemon's scheduled-tasks route so
 * route-created and tool-created tasks use one id scheme — changing it here
 * changes it everywhere. Math.random is fine: ids only need to be unique
 * within a <50-entry file, not unpredictable.
 *
 * 日本語
 * 永続タスク用の 8 文字の base36 ID を生成する。スケジューラー（`CronScheduler`）とデーモンの
 * scheduled-tasks ルートで共有しているので、ルート作成とツール作成のタスクは同じ ID 方式を使う ――
 * ここを変えればすべての場所で変わる。Math.random で十分: ID は 50 件未満のファイル内で一意であれば
 * よく、予測不可能である必要はない。
 */
export function generateCronTaskId(): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let id = '';
  for (let i = 0; i < 8; i++) {
    id += chars[Math.floor(Math.random() * chars.length)];
  }
  return id;
}

const TASKS_FILENAME = 'scheduled_tasks.json';

/** Generic label for the tasks file, for user-facing messages and tool
 * descriptions. The real path is per-project (hashed); this template
 * communicates the location without leaking the hash.
 * （ユーザー向けメッセージやツール説明で使う、タスクファイルの汎用的な表記。実際のパスは
 * プロジェクトごと（ハッシュ化）だが、このテンプレートはハッシュを漏らさずに場所を伝える） */
export const CRON_TASKS_DISPLAY_PATH = `~/.qwen/tmp/<project-hash>/${TASKS_FILENAME}`;

// Cross-process write-lock tuning for updateCronTasks. Updates hold the
// lock for single-digit milliseconds, so anything older than STALE_MS is
// a crashed holder and safe to steal.
//
// 日本語
// updateCronTasks のプロセス間書き込みロックの調整値。更新がロックを保持するのは数ミリ秒程度なので、
// STALE_MS より古いロックはクラッシュした保持者のものであり、奪っても安全。
// 【補足】RETRY = 再試行間隔、STALE = 古いとみなす経過時間、TIMEOUT = 取得を諦めるまでの時間（いずれも ms）。
const UPDATE_LOCK_RETRY_MS = 15;
const UPDATE_LOCK_STALE_MS = 2_000;
const UPDATE_LOCK_TIMEOUT_MS = 3_000;

// Distinguishes the rename-aside targets of concurrent stale-lock clears
// within this process; cross-process uniqueness comes from the PID.
//
// 日本語
// このプロセス内で同時に行われる古いロック片付けの退避先ファイル名を区別するための連番。
// プロセス間での一意性は PID によって確保される。
let updateStaleSeq = 0;

// In-process serialization: a per-file mutex so concurrent calls from this
// session never interleave (and never contend on the file lock). One entry
// per project root, never evicted — bounded by the number of project roots
// a single process touches, which in CLI usage is one. Not a leak worth a
// cleanup hook at this lifetime.
//
// 日本語
// プロセス内の直列化: ファイルごとのミューテックスにより、このセッションからの同時呼び出しが
// 交互に入り混じることはない（ファイルロックで競合することもない）。プロジェクトルートごとに 1 エントリで、
// 追い出しはしない ―― 単一プロセスが触るプロジェクトルートの数で上限が決まり、CLI での利用では 1 つ。
// この寿命では、後始末フックを用意するほどのリークではない。
// 【補足】Node.js はシングルスレッドだが、await を挟む非同期処理は交互に実行されうるため、
// async-mutex の Mutex で read-modify-write 全体を排他する（Java の synchronized に近い目的）。
const updateMutexes = new Map<string, Mutex>();

// Per-task tombstones are durable because scheduled-task routes run in the
// daemon while the scheduler that may restore a consumed one-shot runs in an
// ACP child. Both files are read and written under the task-file lock below.
//
// 日本語
// タスクごとの墓標（tombstone）を永続化しているのは、スケジュールタスクのルートはデーモンで動き、
// 消費済みのワンショットを復元しうるスケジューラーは ACP 子プロセスで動くため（プロセスが別なので
// メモリ上では共有できない）。両ファイルとも、下のタスクファイル用ロックの下で読み書きされる。
// 【補足】MAX_TASK_DELETION_GENERATIONS は墓標として保持する ID 数の上限。超えたら古い順に追い出し、
// 追い出した世代番号を evictedThrough に記録する。
const MAX_TASK_DELETION_GENERATIONS = 10_000;

// 【補足】削除履歴ファイル全体のメタ情報:
//   - incarnation: ファイルの「世代 ID」（UUID）。ファイルが作り直されると変わる。null は未作成。
//   - watermark: これまでに払い出した最大の削除世代番号（削除のたびに +1）。
//   - evictedThrough: 上限超過で追い出した墓標のうち最大の世代番号。
//   - historyLost: 壊れたファイルを作り直したなどで、過去の履歴が失われたことを示す。
export interface CronTaskDeletionHistory {
  incarnation: string | null;
  watermark: number;
  evictedThrough: number;
  historyLost: boolean;
}

// 【補足】ある時点で観測した「ID ごとの削除世代番号」と履歴メタ情報のスナップショット。
// 復元前に再観測した結果と比較し、途中で削除が起きていないかを判定するのに使う。
export interface CronTaskDeletionObservation {
  generations: ReadonlyMap<string, number>;
  history: CronTaskDeletionHistory;
}

/**
 * Verifies that none of the observed deletion guard keys changed since
 * `before`, and that no deletion history newer than `before` was lost via
 * sidecar corruption rebuild, eviction, or removal.
 *
 * 日本語
 * 観測した削除ガードキーのどれもが `before` 以降に変化しておらず、かつ `before` より新しい削除履歴が、
 * サイドカーファイルの破損による再構築・追い出し・削除によって失われていないことを検証する。
 * 【補足】判定手順:
 *   1. どちらかの観測が無い → false（不明なら安全側に倒して復元しない）
 *   2. before 時点でファイル未作成なら after で historyLost でないこと、作成済みなら incarnation が同一であること
 *   3. before の watermark より新しい世代が追い出されていないこと
 *   4. 対象 ID の世代番号が変わっていないこと（変わっていれば途中で削除された）
 * 呼び出し元: cronScheduler.ts（消費済みワンショットの復元）、packages/cli/src/serve/routes/scheduled-tasks.ts。
 */
export function isCronTaskDeletionObservationIntact(
  before: CronTaskDeletionObservation | undefined,
  after: CronTaskDeletionObservation | undefined,
  ids: Iterable<string>,
): boolean {
  if (!before || !after) return false;
  if (before.history.incarnation === null) {
    if (after.history.historyLost) return false;
  } else if (after.history.incarnation !== before.history.incarnation) {
    return false;
  }
  if (after.history.evictedThrough > before.history.watermark) {
    return false;
  }
  for (const id of ids) {
    if (after.generations.get(id) !== before.generations.get(id)) {
      return false;
    }
  }
  return true;
}

// 【補足】`<tasksFile>.deletions` に保存される JSON の形（バージョン 3）。
// entries は [ID, 世代番号] の配列で、Map を挿入順のまま直列化したもの。
interface CronTaskDeletionGenerations {
  version: 3;
  incarnation: string;
  watermark: number;
  evictedThrough: number;
  historyLost: boolean;
  entries: Array<[string, number]>;
}

// 【補足】メモリ上で扱う削除状態。generations は挿入順を保つ Map（JavaScript の Map は
// Java の LinkedHashMap のように挿入順を保持する）で、先頭が最古として追い出しに使われる。
interface CronTaskDeletionState {
  incarnation: string | null;
  generations: Map<string, number>;
  watermark: number;
  evictedThrough: number;
  historyLost: boolean;
}

// 【補足】ファイルパスごとのミューテックスを取得（無ければ作成）する。
function getUpdateMutex(filePath: string): Mutex {
  let mutex = updateMutexes.get(filePath);
  if (!mutex) {
    mutex = new Mutex();
    updateMutexes.set(filePath, mutex);
  }
  return mutex;
}

// 【補足】`<tasksFile>.deletions` を読み込んで厳密に検証する。ファイルが無ければ空の状態
// （incarnation: null）を返し、形式が不正なら例外を投げる。バージョン 2 の旧形式は
// incarnation を 'v2' 固定として読み替える。各エントリの世代番号が 1 以上の安全な整数で、
// ID が重複せず、watermark 以下であることまで確認する。
async function readTaskDeletionGenerations(
  filePath: string,
): Promise<CronTaskDeletionState> {
  const statePath = `${filePath}.deletions`;
  let raw: string;
  try {
    raw = await fs.readFile(statePath, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        incarnation: null,
        generations: new Map(),
        watermark: 0,
        evictedThrough: 0,
        historyLost: false,
      };
    }
    throw error;
  }

  const parsedRaw: unknown = JSON.parse(raw);
  if (typeof parsedRaw !== 'object' || parsedRaw === null) {
    throw new Error(`Invalid scheduled-task deletion state: ${statePath}`);
  }
  const parsed = parsedRaw as {
    version?: unknown;
    incarnation?: unknown;
    watermark?: unknown;
    evictedThrough?: unknown;
    historyLost?: unknown;
    entries?: unknown;
  };
  if (
    (parsed.version !== 2 && parsed.version !== 3) ||
    !Number.isSafeInteger(parsed.watermark) ||
    (parsed.watermark as number) < 0 ||
    !Array.isArray(parsed.entries)
  ) {
    throw new Error(`Invalid scheduled-task deletion state: ${statePath}`);
  }
  const watermark = parsed.watermark as number;
  let incarnation: string;
  let evictedThrough: number;
  let historyLost: boolean;
  if (parsed.version === 2) {
    incarnation = 'v2';
    evictedThrough = 0;
    historyLost = false;
  } else {
    if (
      typeof parsed.incarnation !== 'string' ||
      parsed.incarnation.length === 0 ||
      !Number.isSafeInteger(parsed.evictedThrough) ||
      (parsed.evictedThrough as number) < 0 ||
      (parsed.evictedThrough as number) > watermark ||
      typeof parsed.historyLost !== 'boolean'
    ) {
      throw new Error(`Invalid scheduled-task deletion state: ${statePath}`);
    }
    incarnation = parsed.incarnation;
    evictedThrough = parsed.evictedThrough as number;
    historyLost = parsed.historyLost;
  }
  const generations = new Map<string, number>();
  let maximumGeneration = 0;
  for (const entry of parsed.entries) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      typeof entry[0] !== 'string' ||
      !Number.isSafeInteger(entry[1]) ||
      entry[1] < 1 ||
      generations.has(entry[0])
    ) {
      throw new Error(`Invalid scheduled-task deletion state: ${statePath}`);
    }
    generations.set(entry[0], entry[1]);
    maximumGeneration = Math.max(maximumGeneration, entry[1]);
  }
  if (watermark < maximumGeneration) {
    throw new Error(`Invalid scheduled-task deletion state: ${statePath}`);
  }
  return { incarnation, generations, watermark, evictedThrough, historyLost };
}

/**
 * Best-effort variant of {@link readTaskDeletionGenerations} for
 * updateCronTasks: a torn or stale sidecar (the atomic write's in-place
 * fallback can leave one after a crash) must not fail the tasks write it
 * rides on. Returns undefined for "state unknown" — observers then skip
 * recording (a cross-process restore declines rather than resurrecting a
 * deleted task), while a deletion write rebuilds the file from empty.
 *
 * 日本語
 * updateCronTasks 用の、{@link readTaskDeletionGenerations} のベストエフォート版: 途中で切れた／古い
 * サイドカー（アトミック書き込みのその場書き込みフォールバックがクラッシュ後に残しうる）のせいで、
 * それに付随するタスクファイルの書き込みまで失敗させてはならない。「状態不明」の場合は undefined を返す ――
 * 観測側は記録をスキップし（プロセス間の復元は削除済みタスクを復活させるのではなく辞退する）、
 * 削除の書き込み側はファイルを空から作り直す。
 */
async function readTaskDeletionGenerationsOrUnknown(
  filePath: string,
): Promise<CronTaskDeletionState | undefined> {
  try {
    return await readTaskDeletionGenerations(filePath);
  } catch (error) {
    // eslint-disable-next-line no-console -- operator-facing remediation breadcrumb for a corrupt sidecar
    console.warn(
      `Ignoring unreadable scheduled-task deletion state at ${filePath}.deletions ` +
        `(${error instanceof Error ? error.message : String(error)}) — task ` +
        'updates proceed without it; delete the file to rebuild it.',
    );
    return undefined;
  }
}

// 【補足】削除状態をバージョン 3 形式でアトミックに書き込む。incarnation が未設定なら新しい UUID を
// 割り当て、呼び出し元の状態オブジェクトにも反映する（副作用あり）。
async function writeTaskDeletionGenerations(
  filePath: string,
  deletionState: CronTaskDeletionState,
  assertCanCommit?: () => void,
): Promise<void> {
  const incarnation = deletionState.incarnation ?? randomUUID();
  deletionState.incarnation = incarnation;
  const state: CronTaskDeletionGenerations = {
    version: 3,
    incarnation,
    watermark: deletionState.watermark,
    evictedThrough: deletionState.evictedThrough,
    historyLost: deletionState.historyLost,
    entries: [...deletionState.generations],
  };
  await atomicWriteJSON(`${filePath}.deletions`, state, {
    noFollow: true,
    assertCanCommit,
  });
}

export function getCronFilePath(projectRoot: string): string {
  // Per-project-private, under the user runtime dir — keyed by a hash of
  // the project root (same scheme as checkpoints/shell-history), so the
  // file is never in the working tree.
  //
  // 日本語
  // プロジェクトごとに非公開で、ユーザーの実行時ディレクトリ配下に置く ―― プロジェクトルートの
  // ハッシュをキーにする（チェックポイントやシェル履歴と同じ方式）ので、ファイルが作業ツリー内に
  // 置かれることはない。
  return path.join(
    Storage.getGlobalTempDir(),
    getProjectHash(projectRoot),
    TASKS_FILENAME,
  );
}

// 【補足】タスクファイルを読み込んで検証済みのタスク配列を返す。ファイルが無ければ空配列。
// JSON 不正・配列でない・不正なエントリを含む場合は例外を投げる（空扱いしない）。
// 呼び出し元: cronScheduler.ts（読み込み・リロード）、tools/cron-list.ts、tools/cron-delete.ts、
// packages/cli/src/serve/core-runtime.ts など。
export async function readCronTasks(
  projectRoot: string,
): Promise<DurableCronTask[]> {
  const filePath = getCronFilePath(projectRoot);
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }

  // A file that exists but doesn't parse is corruption, not an empty
  // schedule: returning [] here would let a reload reconcile every loaded
  // durable job away, and let the next read-modify-write replace the
  // user's (recoverable) file with a valid-but-empty one. Throw instead —
  // the scheduler keeps its current view on read failure, and
  // updateCronTasks refuses to write through it.
  //
  // 日本語
  // 存在するのにパースできないファイルは「空のスケジュール」ではなく破損である: ここで [] を返すと、
  // リロード時に読み込み済みの永続ジョブがすべて照合で消され、次の read-modify-write でユーザーの
  // （復旧可能な）ファイルが、正しいが空のファイルで置き換えられてしまう。代わりに例外を投げる ――
  // スケジューラーは読み込み失敗時に現在のビューを保持し、updateCronTasks はそれを通した書き込みを拒否する。
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(
      `Malformed JSON in ${filePath} — fix or delete the file; refusing to treat it as an empty schedule.`,
    );
  }

  if (!Array.isArray(parsed)) {
    throw new Error(
      `Expected a JSON array in ${filePath} — fix or delete the file; refusing to treat it as an empty schedule.`,
    );
  }
  // Tolerate routing fields stranded on a non-per-run task (a version
  // downgrade, a hand edit): they are inert without per-run dispatch, so strip
  // them rather than fail the whole file — the same normalization the PATCH
  // route applies on write. The stripped view reaches the next write through
  // updateCronTasks, so the file self-heals on the next real mutation.
  //
  // 日本語
  // per-run でないタスクに取り残されたルーティング用フィールド（バージョンのダウングレードや手編集による）は
  // 許容する: per-run ディスパッチが無ければ何の効果もないので、ファイル全体を失敗にするのではなく取り除く ――
  // PATCH ルートが書き込み時に行うのと同じ正規化。取り除いた後のビューが updateCronTasks を通じて次の
  // 書き込みに渡るので、次に実際の変更があったときにファイルは自己修復される。
  const normalized = parsed.map((entry) => {
    if (typeof entry !== 'object' || entry === null) return entry;
    const record = entry as Record<string, unknown>;
    if (
      (record['modelServiceId'] !== undefined ||
        record['groupId'] !== undefined) &&
      record['sessionMode'] !== 'per_run'
    ) {
      const copy = { ...record };
      delete copy['modelServiceId'];
      delete copy['groupId'];
      return copy;
    }
    return entry;
  });
  for (const [index, task] of normalized.entries()) {
    if (!isValidTask(task)) {
      throw new Error(
        `Invalid task entry at index ${index} in ${filePath} — fix or delete the entry; refusing to drop it from the schedule.`,
      );
    }
  }
  return normalized;
}

// 【補足】タスク配列をアトミックに書き込む（一時ファイルに書いてから rename する方式【推測】:
// utils/atomicFileWrite.ts の atomicWriteJSON）。assertCanCommit は、書き込み直前に「まだ書いてよいか」
// （例: packages/cli/src/serve/routes/scheduled-tasks.ts が渡す target.assertGenerationOpen ――
// ワークスペースランタイムの世代がまだ閉じていないか）を確認するためのコールバックで、ダメなら例外で中止させる。
export async function writeCronTasks(
  projectRoot: string,
  tasks: DurableCronTask[],
  options: { assertCanCommit?: () => void } = {},
): Promise<void> {
  const filePath = getCronFilePath(projectRoot);
  options.assertCanCommit?.();
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  // noFollow: this file lives inside the project working tree, so a cloned
  // or hand-edited repo could pre-place it as a symlink. Following it would
  // let any durable write clobber an arbitrary target outside the repo — the
  // same project-controlled-symlink threat the credential write sites guard
  // against (see the noFollow docs in atomicFileWrite.ts). Replace the link
  // with a regular file instead of writing through it.
  //
  // 日本語
  // noFollow: このファイルはプロジェクトの作業ツリー内にあるので、クローンや手編集されたリポジトリが
  // あらかじめシンボリックリンクとして置いておく可能性がある。それをたどると、永続書き込みのたびに
  // リポジトリ外の任意のファイルを上書きできてしまう ―― 認証情報の書き込み箇所が防いでいるのと同じ
  // 「プロジェクトが制御するシンボリックリンク」の脅威（atomicFileWrite.ts の noFollow の説明を参照）。
  // リンクをたどって書き込むのではなく、リンクを通常ファイルで置き換える。
  // 【注意: 実装との差異】getCronFilePath() が返すパスは作業ツリー内ではなく
  // ~/.qwen/tmp/<project-hash>/ 配下（ファイル冒頭の説明どおり）なので、「作業ツリー内にある」という記述は
  // ファイルの置き場所を移す前の名残と考えられる。ただし noFollow 自体は防御として引き続き有効。
  await atomicWriteJSON(filePath, tasks, {
    noFollow: true,
    assertCanCommit: options.assertCanCommit,
  });
}

/**
 * Acquires `<tasksFile>.lock` via exclusive create, retrying until the
 * holder releases it. Locks older than UPDATE_LOCK_STALE_MS belong to a
 * crashed holder and are stolen. Returns a release function.
 *
 * 日本語
 * 排他的作成で `<tasksFile>.lock` を取得し、保持者が解放するまで再試行する。UPDATE_LOCK_STALE_MS より
 * 古いロックはクラッシュした保持者のものなので奪う。解放用の関数を返す。
 * 【補足】cronTasksLock.ts（スケジューラーの所有権ロック、PID 生存で判定）とは別物で、こちらは
 * 短時間の書き込み用ロックなので mtime（更新時刻）の古さで判定する。UPDATE_LOCK_TIMEOUT_MS を超えると例外。
 * `for (;;)` は無限ループ（Java の while (true) と同じ）。
 */
async function acquireUpdateLock(
  filePath: string,
): Promise<() => Promise<void>> {
  const lockPath = `${filePath}.lock`;
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + UPDATE_LOCK_TIMEOUT_MS;

  for (;;) {
    if (Date.now() > deadline) {
      throw new Error(
        `Timed out waiting for scheduled-tasks lock (${lockPath})`,
      );
    }

    try {
      await fs.writeFile(lockPath, String(process.pid), { flag: 'wx' });
      return async () => {
        await fs.unlink(lockPath).catch(() => {});
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }

    try {
      const stat = await fs.stat(lockPath);
      if (Date.now() - stat.mtimeMs > UPDATE_LOCK_STALE_MS) {
        // Don't unlink in place: between the stat and the unlink another
        // contender can clear the stale lock and create a fresh one, and
        // unlinking would then destroy a live holder's lock — two writers
        // inside the read-modify-write. Rename aside (atomic, one winner),
        // verify what was actually moved — rename preserves mtime — and
        // put back a fresh lock via link(), which fails on EEXIST instead
        // of clobbering an even newer one (same pattern as cronTasksLock).
        //
        // 日本語
        // その場で unlink しない: stat と unlink の間に別の競合者が古いロックを片付けて新しいロックを
        // 作っている可能性があり、その場合 unlink すると生きている保持者のロックを壊してしまう ――
        // read-modify-write の中に書き手が 2 人いる状態になる。代わりに脇へ rename し（アトミックで勝者は 1 人）、
        // 実際に移動したものを検証して（rename は mtime を保持する）、新しいロックだったら link() で戻す。
        // link() はさらに新しいロックを上書きせず EEXIST で失敗する（cronTasksLock と同じパターン）。
        const stalePath = `${lockPath}.stale.${process.pid}.${updateStaleSeq++}`;
        try {
          await fs.rename(lockPath, stalePath);
        } catch {
          continue; // another contender cleared it — retry the create （別の競合者が片付けた ―― 作成をやり直す）
        }
        const moved = await fs.stat(stalePath).catch(() => null);
        if (moved && Date.now() - moved.mtimeMs <= UPDATE_LOCK_STALE_MS) {
          await fs.link(stalePath, lockPath).catch(() => {});
        }
        await fs.unlink(stalePath).catch(() => {});
        continue;
      }
    } catch {
      continue; // lock vanished — retry the create （ロックが消えた ―― 作成をやり直す）
    }

    await new Promise((resolve) => setTimeout(resolve, UPDATE_LOCK_RETRY_MS));
  }
}

// 【補足】タスク ID 単位の墓標キーを作る。通常はタスク ID そのものだが、他種のキー
// （'session:' で始まるセッション単位のキー、cronScheduler.ts が JSON.stringify([sessionId, id]) で作る
// '[' で始まるジョブキー、既に 'legacy:' 付きのもの）と
// 衝突しうる ID は `legacy:"<JSON 文字列>"` の形に包む。
export function cronTaskLegacyDeletionId(taskId: string): string {
  // Keep bare ids disjoint from owner/session and already tagged guards.
  // 素の ID が、所有者／セッション用や既にタグ付けされたガードキーと重ならないようにする。
  return taskId.startsWith('[') ||
    taskId.startsWith('session:') ||
    taskId.startsWith('legacy:')
    ? `legacy:${JSON.stringify(taskId)}`
    : taskId;
}

// 【補足】セッション単位の墓標キー（`session:<id>`）を作る。UUID 形式の ID は小文字に正規化し、
// 大文字小文字の違いで別キーにならないようにする。
export function cronTaskSessionDeletionId(sessionId: string): string {
  const canonicalId =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      sessionId,
    )
      ? sessionId.toLowerCase()
      : sessionId;
  return `session:${canonicalId}`;
}

/**
 * Applies `mutate` to the on-disk task list in a single read-modify-write
 * cycle. Cycles are serialized — by a mutex within this process, guarded
 * by `<tasksFile>.lock` across processes — so concurrent updates from
 * other sessions sharing the cwd can't clobber each other.
 *
 * Returning the input array unchanged signals a no-op: the write is
 * skipped, so other sessions' file watchers don't reload for nothing.
 *
 * 日本語
 * ディスク上のタスク一覧に、1 回の read-modify-write サイクルで `mutate` を適用する。サイクルは
 * 直列化される ―― プロセス内はミューテックスで、プロセス間は `<tasksFile>.lock` で守られる ――
 * ので、同じ cwd を共有する他のセッションからの同時更新が互いを上書きすることはない。
 *
 * 入力配列をそのまま（同一参照で）返すと「何もしない」の合図になる: 書き込みがスキップされるので、
 * 他のセッションのファイル監視が無駄にリロードしない。
 *
 * 【補足】処理手順:
 *   1. プロセス内ミューテックス → プロセス間ロックの順に取得
 *   2. タスクファイルを読み込む（壊れていれば例外で中止）
 *   3. observeDeletionIds があれば削除世代を読み、onDeletionGenerations で呼び出し元に渡す
 *   4. mutate でタスク配列を変換
 *   5. deletionIds があれば各 ID の世代番号を進め、上限超過分を追い出して `.deletions` を書く
 *   6. 配列が変わっていればタスクファイルを書く
 *   7. finally でロックを解放
 * options のコールバック（関数）形式は、mutate の結果やロック下で読んだ内容に応じて ID を決めるためのもの。
 */
export async function updateCronTasks(
  projectRoot: string,
  mutate: (tasks: DurableCronTask[]) => DurableCronTask[],
  options: {
    assertCanCommit?: () => void;
    deletionIds?: readonly string[] | (() => readonly string[]);
    observeDeletionIds?:
      | readonly string[]
      | ((tasks: readonly DurableCronTask[]) => readonly string[]);
    onDeletionGenerations?: (
      generations: ReadonlyMap<string, number>,
      history: CronTaskDeletionHistory,
    ) => void;
  } = {},
): Promise<void> {
  const filePath = getCronFilePath(projectRoot);
  return getUpdateMutex(filePath).runExclusive(async () => {
    const release = await acquireUpdateLock(filePath);
    try {
      const tasks = await readCronTasks(projectRoot);
      const observedIds = new Set(
        typeof options.observeDeletionIds === 'function'
          ? options.observeDeletionIds(tasks)
          : (options.observeDeletionIds ?? []),
      );
      let deletionState: CronTaskDeletionState | undefined;
      // Loaded lazily, at most once per update: an unreadable sidecar is
      // reported a single time and remembered as "unknown" (undefined).
      // 遅延読み込みで、1 回の更新につき最大 1 回だけ読む: 読めないサイドカーは一度だけ報告され、
      // 「不明」（undefined）として記憶される。
      let deletionStateUnknown = false;
      const loadDeletionState = async () => {
        if (deletionState === undefined && !deletionStateUnknown) {
          const state = await readTaskDeletionGenerationsOrUnknown(filePath);
          if (state === undefined) {
            deletionStateUnknown = true;
          } else {
            deletionState = state;
          }
        }
        return deletionState;
      };
      if (observedIds.size > 0) {
        const observedDeletionState = await loadDeletionState();
        if (observedDeletionState !== undefined) {
          options.onDeletionGenerations?.(
            new Map(
              [...observedIds].map((id) => [
                id,
                observedDeletionState.generations.get(id) ?? 0,
              ]),
            ),
            {
              incarnation: observedDeletionState.incarnation,
              watermark: observedDeletionState.watermark,
              evictedThrough: observedDeletionState.evictedThrough,
              historyLost: observedDeletionState.historyLost,
            },
          );
        }
        // Unreadable sidecar: skip the observation entirely so consumers
        // decline a restore instead of recording a fabricated "never
        // deleted" generation.
        // サイドカーが読めない場合: 観測自体をスキップする。これにより利用側は、でっち上げの
        // 「一度も削除されていない」世代を記録する代わりに、復元を辞退する。
      }
      const next = mutate(tasks);
      const deletionIds =
        typeof options.deletionIds === 'function'
          ? options.deletionIds()
          : options.deletionIds;
      if (deletionIds?.length) {
        // An unreadable sidecar is rebuilt with a fresh incarnation and
        // historyLost: true so any pre-corruption observation (including an
        // ENOENT generation-0 observation) declines restoration.
        // 読めないサイドカーは、新しい incarnation と historyLost: true で作り直す。これにより、破損前の
        // どの観測（ファイルが無かったときの世代 0 の観測も含む）も復元を辞退するようになる。
        const loaded = await loadDeletionState();
        deletionState = loaded ?? {
          incarnation: randomUUID(),
          generations: new Map(),
          watermark: 0,
          evictedThrough: 0,
          historyLost: true,
        };
        if (deletionState.incarnation === null) {
          deletionState.incarnation = randomUUID();
        }
        for (const id of new Set(deletionIds)) {
          if (deletionState.watermark === Number.MAX_SAFE_INTEGER) {
            throw new Error(
              `Scheduled-task deletion generation overflow for ${id}`,
            );
          }
          // 【補足】delete してから set し直すことで、その ID を Map の末尾（最新）へ移動させる。
          deletionState.watermark += 1;
          deletionState.generations.delete(id);
          deletionState.generations.set(id, deletionState.watermark);
        }
        // 【補足】上限を超えたら挿入順で最古の墓標から追い出し、その世代番号を evictedThrough に記録する。
        while (deletionState.generations.size > MAX_TASK_DELETION_GENERATIONS) {
          const oldestEntry = deletionState.generations.entries().next().value;
          if (oldestEntry === undefined) break;
          const [oldestKey, oldestGeneration] = oldestEntry;
          deletionState.evictedThrough = Math.max(
            deletionState.evictedThrough,
            oldestGeneration,
          );
          deletionState.generations.delete(oldestKey);
        }
        await writeTaskDeletionGenerations(
          filePath,
          deletionState,
          options.assertCanCommit,
        );
      }
      // 【補足】参照が同じなら変更なしとみなして書かない（内容比較ではなく参照比較）。
      if (next !== tasks) {
        await writeCronTasks(projectRoot, next, options);
      }
    } finally {
      await release();
    }
  });
}

// 【補足】タスクを 1 件追加する。同じ ID が既にあれば例外。cronScheduler.ts から呼ばれる。
export async function addCronTask(
  projectRoot: string,
  task: DurableCronTask,
): Promise<void> {
  await updateCronTasks(projectRoot, (tasks) => {
    if (tasks.some((candidate) => candidate.id === task.id)) {
      throw new Error(`scheduled task id already exists: ${task.id}`);
    }
    return [...tasks, task];
  });
}

/** Returns the number of tasks actually removed. （実際に削除したタスクの件数を返す） */
// 【補足】tombstoneOnly が true のときはタスクを消さずに墓標（削除世代）だけを記録する。
// 呼び出し元: tools/cron-delete.ts。
export async function removeCronTasks(
  projectRoot: string,
  ids: string[],
  options?: { tombstoneOnly?: boolean },
): Promise<number> {
  const idSet = new Set(ids);
  // Avoid creating the tasks directory for a project with no task file. When
  // the file exists, even a miss records the delete tombstone so an in-flight
  // cross-process restore cannot resurrect the task.
  // タスクファイルの無いプロジェクトでタスク用ディレクトリを作ってしまうのを避ける。ファイルが存在する
  // 場合は、該当タスクが無くても削除の墓標を記録する。これにより、進行中のプロセス間の復元がタスクを
  // 復活させることはできない。
  try {
    await fs.access(getCronFilePath(projectRoot));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  let removed = 0;
  await updateCronTasks(
    projectRoot,
    (tasks) => {
      if (options?.tombstoneOnly) return tasks;
      const remaining = tasks.filter((t) => !idSet.has(t.id));
      removed = tasks.length - remaining.length;
      return removed === 0 ? tasks : remaining;
    },
    { deletionIds: ids.map(cronTaskLegacyDeletionId) },
  );
  return removed;
}

// Finite, not just number: JSON like -1e999 parses to -Infinity, and a
// non-finite timestamp poisons downstream date math — new Date(...)
// .toISOString() throws mid-load, and age/expiry comparisons go
// degenerate. Rejecting the entry routes it through the same
// fix-or-delete contract as any other corrupt field.
//
// 日本語
// 単なる number ではなく有限値であること: -1e999 のような JSON は -Infinity にパースされ、有限でない
// タイムスタンプは後段の日付計算を壊す ―― new Date(...).toISOString() が読み込み途中で例外を投げ、
// 経過時間・期限の比較もおかしくなる。そのエントリを拒否すれば、他の壊れたフィールドと同じ
// 「修正するか削除せよ」という扱いに乗せられる。
function isFiniteTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Validates the optional run-history ring. Each entry needs a finite `at`
 * timestamp; `kind` is optional and accepted as any string (forward-compat
 * with kinds a newer writer may add). A present-but-malformed `runs` routes
 * through the same fix-or-delete contract as any other corrupt field.
 * （省略可能な実行履歴リングを検証する。各エントリには有限の `at` タイムスタンプが必要。`kind` は省略可能で
 * 任意の文字列を受け付ける（新しい書き手が追加しうる種類への前方互換）。存在するが不正な `runs` は、
 * 他の壊れたフィールドと同じ「修正するか削除せよ」扱いになる） */
function isValidRuns(value: unknown): value is CronTaskRun[] {
  if (!Array.isArray(value)) return false;
  return value.every((entry) => {
    if (typeof entry !== 'object' || entry === null) return false;
    const run = entry as Record<string, unknown>;
    return (
      isFiniteTimestamp(run['at']) &&
      (run['runId'] === undefined || typeof run['runId'] === 'string') &&
      (run['kind'] === undefined || typeof run['kind'] === 'string') &&
      (run['sessionId'] === undefined ||
        typeof run['sessionId'] === 'string') &&
      (run['sessionDispatchFailed'] === undefined ||
        typeof run['sessionDispatchFailed'] === 'boolean') &&
      (run['gate'] === undefined ||
        (typeof run['gate'] === 'string' && GATE_OUTCOMES.has(run['gate']))) &&
      // Read-only legacy compat: validate so a stored `withheld` marker isn't
      // rejected on read (it is never written anymore).
      // 読み取り専用の旧互換: 保存済みの `withheld` マーカーが読み込み時に拒否されないよう検証する
      // （もう書き込まれることはない）。
      (run['withheld'] === undefined || typeof run['withheld'] === 'boolean')
    );
  });
}

// 【補足】delivery の厳密な検証。kind は 'channel' のみ、target の各値は空白だけでなく上限以下の長さで、
// 想定外のキーがあれば不正とする（未知のフィールドを黙って受け入れない）。
function isValidDelivery(value: unknown): value is CronTaskDelivery {
  if (typeof value !== 'object' || value === null) return false;
  const delivery = value as Record<string, unknown>;
  const rawTarget = delivery['target'];
  if (
    delivery['kind'] !== 'channel' ||
    typeof rawTarget !== 'object' ||
    rawTarget === null ||
    !Object.keys(delivery).every((key) => key === 'kind' || key === 'target')
  ) {
    return false;
  }
  const target = rawTarget as Record<string, unknown>;
  return (
    typeof target['channelName'] === 'string' &&
    target['channelName'].trim().length > 0 &&
    target['channelName'].length <= MAX_CHANNEL_DELIVERY_NAME_LENGTH &&
    (target['type'] === 'user' || target['type'] === 'chat') &&
    typeof target['id'] === 'string' &&
    target['id'].trim().length > 0 &&
    target['id'].length <= MAX_CHANNEL_DELIVERY_TARGET_ID_LENGTH &&
    Object.keys(target).every(
      (key) => key === 'channelName' || key === 'type' || key === 'id',
    )
  );
}

// 【補足】1 タスクの形を検証する型ガード。必須フィールドの型と、省略可能フィールドが
// 「無い」か「正しい型」であることを確認する。readCronTasks() から呼ばれ、1 件でも false なら
// ファイル全体の読み込みが例外になる。
function isValidTask(value: unknown): value is DurableCronTask {
  if (typeof value !== 'object' || value === null) return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj['id'] === 'string' &&
    typeof obj['cron'] === 'string' &&
    typeof obj['prompt'] === 'string' &&
    typeof obj['recurring'] === 'boolean' &&
    isFiniteTimestamp(obj['createdAt']) &&
    (obj['lastFiredAt'] === null || isFiniteTimestamp(obj['lastFiredAt'])) &&
    // Optional fields (added for the management UI): absent is valid and
    // means "unnamed" / "enabled". Present-but-wrong-type routes through
    // the same fix-or-delete contract as any other corrupt field rather
    // than being silently coerced or dropped.
    // 省略可能フィールド（管理 UI 用に追加）: 無いのは正当で「名前なし」／「有効」を意味する。
    // 存在するが型が違う場合は、黙って変換したり捨てたりせず、他の壊れたフィールドと同じ
    // 「修正するか削除せよ」扱いにする。
    (obj['name'] === undefined || typeof obj['name'] === 'string') &&
    (obj['enabled'] === undefined || typeof obj['enabled'] === 'boolean') &&
    (obj['disabledByArchive'] === undefined ||
      typeof obj['disabledByArchive'] === 'boolean') &&
    // A bound sessionId must be a NON-EMPTY string: an empty string would pass
    // a bare `typeof` check but the scheduler's truthy `task.sessionId` guard
    // would treat it as unbound, so a "bound" task would silently run unbound.
    // 束縛先 sessionId は空でない文字列でなければならない: 空文字列は単純な `typeof` チェックは通るが、
    // スケジューラーの真偽値判定 `task.sessionId` のガードでは未束縛扱いになるため、「束縛された」
    // タスクが黙って未束縛として実行されてしまう。
    (obj['sessionId'] === undefined ||
      (typeof obj['sessionId'] === 'string' && obj['sessionId'].length > 0)) &&
    (obj['sessionOwnedByTask'] === undefined ||
      typeof obj['sessionOwnedByTask'] === 'boolean') &&
    (obj['sessionMode'] === undefined ||
      obj['sessionMode'] === 'persistent' ||
      obj['sessionMode'] === 'per_run') &&
    (obj['modelServiceId'] === undefined ||
      isValidCronTaskRoutingId(obj['modelServiceId'])) &&
    (obj['groupId'] === undefined ||
      isValidCronTaskRoutingId(obj['groupId'])) &&
    (obj['delivery'] === undefined || isValidDelivery(obj['delivery'])) &&
    (obj['runs'] === undefined || isValidRuns(obj['runs'])) &&
    // A gate is a command: an empty string would be run as nothing and
    // deliver on every slot, so it fails validation like any corrupt field.
    // ゲートはコマンドである: 空文字列は何もしないものとして実行され、毎スロットで配信してしまうので、
    // 他の壊れたフィールドと同様に検証で不合格にする。
    (obj['gate'] === undefined ||
      (typeof obj['gate'] === 'string' && obj['gate'].length > 0)) &&
    (obj['gateStatus'] === undefined || isValidGateStatus(obj['gateStatus']))
  );
}
