/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Cron core module — pure SDK layer for scheduling prompts.
 *
 * Public API:
 *   - cron-parser: parseCronExpression, computeNextCronRun, cronToHuman
 *   - cron-tasks: file-store CRUD, SessionCronTaskStore, jitter helpers,
 *     missed-task detection
 *   - cron-scheduler: createCronScheduler factory + lifecycle
 *   - cron-fire-registry: the per-session parked-fire registry and prompt-cache
 *     clock, owned by CronManager
 *   - cronManager: the per-session scheduler, wakeup timer and task
 *     store. `Config` owns one; reach it via `config.getCronManager()`.
 *
 * There is deliberately no module-level lifecycle entry point here. Everything
 * that used to be one (`ensureSchedulerStarted`, `scheduleWakeup`,
 * `getSessionOwnerInfo`, the session task store) named no session and therefore
 * picked whichever session happened to get there first — see the header of
 * cronManager.ts.
 *
 * Note: CronCreate/Delete/List *tools* are registered separately via the
 * tool registry (see `src/tools/cron-create.ts` etc.) and intentionally
 * NOT re-exported from this barrel — they depend on the full tool
 *
 * 日本語
 * Cron コアモジュール — プロンプトを定期実行（スケジュール）するための純粋な SDK 層。
 *
 * 公開 API:
 *   - cron-parser: parseCronExpression, computeNextCronRun, cronToHuman（cron 式の解析・次回実行時刻・人間向け説明）
 *   - cron-tasks: ファイルストアの CRUD、SessionCronTaskStore、ジッター（jitter）ヘルパー、
 *     実行し損ねたタスク（missed task）の検出
 *   - cron-scheduler: createCronScheduler ファクトリとそのライフサイクル
 *   - cron-fire-registry: セッション単位の「保留中の発火（parked fire）」レジストリと
 *     プロンプトキャッシュ用の時計。CronManager が所有する
 *   - cronManager: セッション単位のスケジューラ、wakeup タイマー、タスクストア。
 *     `Config` が 1 つ持っており、`config.getCronManager()` で取得する。
 *
 * ここには意図的にモジュールレベルのライフサイクル入口を置いていない。以前そうだったもの
 * （`ensureSchedulerStarted`, `scheduleWakeup`, `getSessionOwnerInfo`, セッションのタスクストア）は
 * どのセッションかを指定しなかったため、たまたま先に到達したセッションを使ってしまっていた
 * — 詳細は cronManager.ts の冒頭コメントを参照。
 *
 * 注意: CronCreate/Delete/List の *ツール* はツールレジストリ経由で別途登録され
 * （`src/tools/cron-create.ts` などを参照）、このバレル（barrel: 再エクスポート専用ファイル）
 * からは意図的に再エクスポートしない。ツールは完全なツール基盤に依存しており、純粋な SDK より
 * 一段上の層に属するため。
 *
 * 【補足】このファイルの役割: cron ディレクトリの公開窓口（Java のパッケージの public API を
 * まとめたファサードに近い）。外部からは `./cron/index.js` を import すれば必要な関数・型が揃う。
 * `export { type X }` は型だけの再エクスポートで、コンパイル後の JS には残らない。
 * infrastructure which is a layer above pure SDK.
 */

export {
  type CronFields,
  parseCronExpression,
  computeNextCronRun,
  cronToHuman,
} from './cron-parser.js';

export {
  type CronTask,
  type CronJitterConfig,
  DEFAULT_CRON_JITTER_CONFIG,
  SessionCronTaskStore,
  getCronFilePath,
  readCronTasks,
  writeCronTasks,
  hasCronTasksSync,
  countCronTasksSync,
  buildCronTask,
  appendCronTask,
  applyCronTaskUpdate,
  removeCronTasks,
  claimCronTask,
  markCronTasksFired,
  updateCronTaskExpiry,
  updateCronTask,
  addCronTaskCredits,
  nextCronRunMs,
  jitteredNextCronRunMs,
  oneShotJitteredNextCronRunMs,
  findMissedTasks,
} from './cron-tasks.js';

export {
  type CronScheduler,
  type CronSchedulerOptions,
  createCronScheduler,
  isRecurringTaskAged,
  buildMissedTaskNotification,
} from './cron-scheduler.js';

export {
  type CronFireSink,
  type PendingCronFire,
  CronFireRegistry,
} from './cron-fire-registry.js';

export {
  type CronOwnerFingerprint,
  type EnsureCronSchedulerOptions,
  type LoopStatus,
  type ScheduleWakeupResult,
  type CronManagerHost,
  CronManager,
  buildOwnerFingerprint,
} from './cronManager.js';

export {
  registerUserActivityClock,
  readUserActivityClock,
} from './user-activity-clock.js';
