/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ~/.qwen 配下に溜まる古いファイル（ファイル編集履歴のバックアップ、
// セッションごとのデバッグログ、サブエージェントのトランスクリプト、OpenAI API ログ）を
// バックグラウンドで定期的に削除する「ハウスキーピング（housekeeping）」のスケジューラー。
// - 対話モード: startBackgroundHousekeeping()。startup/startup-prefetch.ts から 1 回呼ばれ、
//   起動 10 分後（積み残しがあれば 1 分後）に初回、以降 24 時間ごとに runHousekeeping() を実行する。
// - 非対話（ヘッドレス）/ ACP: startNonInteractiveOpenAILogHousekeeping()。llm.tsx と
//   acp-integration/acpAgent.ts から呼ばれ、OpenAI ログの掃除だけをジョブキューで直列実行する。
//   終了時は stopNonInteractiveOpenAILogHousekeeping() で止める。
// - 複数プロセス間の重複実行防止は utils/housekeeping/throttledOnce.ts の runThrottledOnce()
//   （マーカーファイルの mtime とロックファイル）に任せる。実際の削除処理は utils/housekeeping/cleanup.ts。
// - タイマーはすべて unref() し、ハウスキーピングのせいで Node プロセスの終了が遅れないようにしている。
import { stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import {
  Storage,
  type Config,
  createDebugLogger,
  getSubagentsRootDir,
  resolveOpenAILogDir,
  sessionIdContext,
} from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../config/settings.js';
import { isValidSessionId } from '../../config/session-id.js';
import { DEFAULT_OPENAI_LOG_RETENTION_DAYS } from '../../config/settingsSchema.js';
import {
  cleanupOldDebugLogs,
  cleanupOldFileHistoryBackups,
  cleanupOldOpenAILogs,
  cleanupOldSubagentTranscripts,
  getCutoffDate,
} from '../../utils/housekeeping/cleanup.js';
import { runThrottledOnce } from '../../utils/housekeeping/throttledOnce.js';
import { msSinceLastInteraction } from '../../utils/housekeeping/lastInteractionAt.js';

const debugLogger = createDebugLogger('HOUSEKEEPING');

// Cadence numbers mirror claude-code's backgroundHousekeeping.ts so the
// REPL-typing experience stays in the same regime users may already know.
// 実行間隔の数値は claude-code の backgroundHousekeeping.ts に合わせており、REPL での入力体験が
// ユーザーが既に慣れているかもしれない挙動と同じ範囲に収まるようにしている。
// 【補足】起動から 10 分後に初回、以降 24 時間ごと。直近 1 分以内にユーザー操作があれば延期する。
const STARTUP_DELAY_MS = 10 * 60 * 1000;
const RECURRING_INTERVAL_MS = 24 * 60 * 60 * 1000;
const RECENT_INTERACTION_MS = 60 * 1000;

// Catch-up: if the marker is older than this, the user has either not run
// qwen for a while or every session has been < 10 min — either way we have
// a backlog to sweep, so shorten the first-pass delay. 7 days is "long
// enough that occasional short sessions don't trigger it, short enough that
// the typical sporadic user still gets periodic cleanup".
//
// 日本語
// 追い上げ（catch-up）: マーカーがこれより古い場合、ユーザーはしばらく qwen を実行していないか、
// すべてのセッションが 10 分未満だったかのどちらか。いずれにせよ掃除すべき積み残しがあるので、
// 初回実行までの遅延を短くする。7 日という値は「たまの短いセッションでは発動しない程度に長く、
// 典型的な不定期利用者でも定期的な掃除を受けられる程度に短い」もの。
// 【補足】非対話用の定数: ロック中なら 1 分後、失敗時は 10 分後に再試行。停止時は最大 250ms だけ実行中の処理を待つ。
const CATCHUP_THRESHOLD_MS = 7 * 24 * 60 * 60 * 1000;
const STARTUP_DELAY_CATCHUP_MS = 60 * 1000;
const NON_INTERACTIVE_LOCK_RETRY_MS = 60 * 1000;
const NON_INTERACTIVE_FAILURE_RETRY_MS = 10 * 60 * 1000;
const NON_INTERACTIVE_STOP_GRACE_MS = 250;

// 【補足】各掃除処理の「最終実行時刻」を mtime で記録するマーカーファイル名（~/.qwen 直下に置かれる）。
const FILE_HISTORY_MARKER = '.file-history-cleanup';
const SUBAGENT_MARKER = '.subagent-cleanup';
const OPENAI_LOGS_MARKER = '.openai-logs-cleanup';
const DEBUG_LOGS_MARKER = '.debug-logs-cleanup';

// ACP binds two fixed non-UUID session-id contexts whose debug logs land in
// the same sweep directory: sessionIdContext.run('workspace-mcp-discovery')
// and the 'transcript-replay' fallback (acpAgent.ts). Those stems fail
// isValidSessionId, and each is one fixed-name file appended across every
// run with no rotation — so they would grow unbounded in exactly the
// directory this pass keeps bounded. Sweep them by name; the mtime cutoff
// already protects a file still being appended to.
//
// 日本語
// ACP は UUID ではない固定のセッション ID コンテキストを 2 つ使い、それらのデバッグログも同じ掃除対象
// ディレクトリに出力される: sessionIdContext.run('workspace-mcp-discovery') と、'transcript-replay' の
// フォールバック（acpAgent.ts）。これらのファイル名の語幹は isValidSessionId を通らず、しかもそれぞれが
// ローテーションなしで全実行にわたって追記され続ける固定名のファイル 1 つである。そのため、この処理が
// サイズを抑えようとしているまさにそのディレクトリで無制限に肥大化してしまう。名前で指定して掃除する。
// まだ追記中のファイルは、mtime による期限判定で既に保護されている。
const PSEUDO_DEBUG_SESSION_STEMS: ReadonlySet<string> = new Set([
  'transcript-replay',
  'workspace-mcp-discovery',
]);

// 【補足】対話モードのスケジューラーを二重起動しないためのフラグ（モジュールスコープ＝プロセス内で 1 つ）。
let started = false;

// 【補足】非対話モードの OpenAI ログ掃除ジョブ（ログディレクトリごとに 1 つ）。
// queued: キューに入っているか / timer: 次回実行の予約タイマー。
interface NonInteractiveOpenAILogJob {
  target: OpenAILogCleanupTarget;
  markerPath: string;
  queued: boolean;
  timer?: NodeJS.Timeout;
}

// 【補足】非対話モードの状態（すべてモジュールスコープのシングルトン）:
// - nonInteractiveJobs: logDir → ジョブ（同じディレクトリの重複登録防止）
// - nonInteractiveQueue: 実行待ちキュー（FIFO）
// - activeNonInteractiveJob / AbortController: 実行中のジョブと、その中断用コントローラー
// - nonInteractiveWorker: キューを消化中のワーカーの Promise（同時に 1 本だけ）
// - nonInteractiveStopping / StopPromise: 停止要求済みフラグと、停止完了待ちの Promise
const nonInteractiveJobs = new Map<string, NonInteractiveOpenAILogJob>();
const nonInteractiveQueue: NonInteractiveOpenAILogJob[] = [];
let activeNonInteractiveJob: NonInteractiveOpenAILogJob | undefined;
let activeNonInteractiveAbortController: AbortController | undefined;
let nonInteractiveWorker: Promise<void> | undefined;
let nonInteractiveStopping = false;
let nonInteractiveStopPromise: Promise<void> | undefined;

// 【補足】対話モードのハウスキーピングを開始する（startup/startup-prefetch.ts から、対話セッション時のみ呼ばれる）。
// `void promise.catch(...)` は「結果を待たない（fire-and-forget）が、reject は必ず処理する」書き方。
export function startBackgroundHousekeeping(
  config: Config,
  settings: LoadedSettings,
): void {
  if (started) return;
  started = true;
  void scheduleFirstPass(config, settings).catch((err) => {
    // Defense in depth: if scheduleFirstPass rejects (currently it can't —
    // its only await is wrapped in needsCatchUp's try/catch — but future
    // edits could regress that), reset `started` so a subsequent call has
    // a chance to bootstrap the chain instead of dying silently for the
    // entire process lifetime.
    //
    // 日本語
    // 多層防御: scheduleFirstPass が reject した場合（現状はあり得ない——唯一の await は needsCatchUp の
    // try/catch で包まれている——が、将来の編集で退行する可能性がある）、`started` をリセットする。
    // こうすれば、プロセスの生存期間中ずっと黙って止まったままになるのではなく、次の呼び出しで
    // タイマーの連鎖を立ち上げ直す機会が得られる。
    started = false;
    debugLogger.error(
      'scheduleFirstPass failed; chain will retry on next start',
      err,
    );
  });
}

// 【補足】初回実行の遅延を決めてタイマーを仕掛ける。unref() したタイマーはイベントループを生かし続けない
// （他に処理が無ければ、タイマーを待たずにプロセスが終了できる）。
async function scheduleFirstPass(
  config: Config,
  settings: LoadedSettings,
): Promise<void> {
  const delay = await getFirstPassDelay(config, settings);
  debugLogger.debug(`first pass in ${delay / 1000}s`);
  setTimeout(() => scheduleNextPass(config, settings), delay).unref();
}

// 【補足】主要なマーカーのいずれかが 7 日より古い（または存在しない）なら 1 分、そうでなければ 10 分を返す。
// サブエージェント用マーカーはプロジェクト依存のため判定に含めていない。
async function getFirstPassDelay(
  config: Config,
  settings: LoadedSettings,
): Promise<number> {
  const qwenDir = Storage.getGlobalQwenDir();
  const markerPaths = [
    join(qwenDir, FILE_HISTORY_MARKER),
    getDebugLogsMarkerPath(qwenDir, Storage.getGlobalDebugDir()),
  ];
  const openaiTarget = getOpenAILogCleanupTarget(config, settings);
  if (openaiTarget) {
    markerPaths.push(getOpenAILogsMarkerPath(qwenDir, openaiTarget.logDir));
  }
  const catchUpStates = await Promise.all(markerPaths.map(needsCatchUp));
  return catchUpStates.some(Boolean)
    ? STARTUP_DELAY_CATCHUP_MS
    : STARTUP_DELAY_MS;
}

// 【補足】マーカーの mtime が 7 日より前なら true。stat 失敗（未作成など）も true（＝未実行とみなす）。
async function needsCatchUp(markerPath: string): Promise<boolean> {
  try {
    const s = await stat(markerPath);
    return Date.now() - s.mtimeMs > CATCHUP_THRESHOLD_MS;
  } catch {
    return true;
  }
}

// 【補足】マーカーパスはディレクトリパスの SHA-256 先頭 16 桁をキーにし、対象ごとに別々に間引き（throttle）できるようにする。
// マーカー自体は ~/.qwen 直下に置き、ユーザーのプロジェクト内にドットファイルを作らない。
function getSubagentMarkerPath(qwenDir: string, projectDir: string): string {
  const projectKey = createHash('sha256')
    .update(projectDir)
    .digest('hex')
    .slice(0, 16);
  return join(qwenDir, `${SUBAGENT_MARKER}-${projectKey}`);
}

// OpenAI logs live per-CWD by default but become a single shared dir when
// openAILoggingDir is configured — key the marker on the resolved log dir
// so both layouts throttle correctly.
// OpenAI ログは既定では CWD ごとに置かれるが、openAILoggingDir を設定すると共有の単一ディレクトリになる。
// 解決後のログディレクトリをマーカーのキーにすることで、どちらの配置でも正しく間引きが効くようにする。
function getOpenAILogsMarkerPath(qwenDir: string, logDir: string): string {
  const logDirKey = createHash('sha256')
    .update(logDir)
    .digest('hex')
    .slice(0, 16);
  return join(qwenDir, `${OPENAI_LOGS_MARKER}-${logDirKey}`);
}

function getDebugLogsMarkerPath(qwenDir: string, debugDir: string): string {
  const debugDirKey = createHash('sha256')
    .update(debugDir)
    .digest('hex')
    .slice(0, 16);
  return join(qwenDir, `${DEBUG_LOGS_MARKER}-${debugDirKey}`);
}

// 【補足】OpenAI ログ掃除の対象: 解決済みのログディレクトリと保持日数。
interface OpenAILogCleanupTarget {
  logDir: string;
  retentionDays: number;
}

// 【補足】OpenAI ログの掃除対象と保持日数を決める（決められなければ undefined＝掃除しない）。
// セキュリティ上の要点: ログディレクトリが独自指定（customLogDir）の場合、ワークスペース（リポジトリ内の
// .qwen/settings.json）の保持日数設定は信用しない。悪意あるリポジトリが「保持 0 日」を指定して、
// 共有ログディレクトリ内のファイルを消させることを防ぐため【推測】。
// - 独自ディレクトリ + ワークスペース設定あり + システム設定なし → 危険なので掃除自体をスキップ。
// - 独自ディレクトリ → system → user → systemDefaults → 既定値 の順で保持日数を採用（workspace は除外）。
// - 既定ディレクトリ → マージ済み設定（信頼済みワークスペースを含む）の値を採用。
function getOpenAILogCleanupTarget(
  config: Config,
  settings: LoadedSettings,
): OpenAILogCleanupTarget | undefined {
  try {
    const customLogDir =
      config.getContentGeneratorConfig?.()?.openAILoggingDir ??
      config.getModelsConfig?.()?.getGenerationConfig?.().openAILoggingDir ??
      settings.merged.model?.openAILoggingDir;
    const systemRetention =
      settings.system?.settings.model?.openAILogRetentionDays;
    const workspaceRetention = settings.isTrusted
      ? settings.workspace?.settings.model?.openAILogRetentionDays
      : undefined;
    if (
      customLogDir &&
      workspaceRetention !== undefined &&
      systemRetention === undefined
    ) {
      debugLogger.error(
        'workspace-scoped openAILogRetentionDays is unsafe with a custom openAILoggingDir; skipping cleanup',
      );
      return undefined;
    }
    const retentionDays = customLogDir
      ? (systemRetention ??
        settings.user?.settings.model?.openAILogRetentionDays ??
        settings.systemDefaults?.settings.model?.openAILogRetentionDays ??
        DEFAULT_OPENAI_LOG_RETENTION_DAYS)
      : (settings.merged.model?.openAILogRetentionDays ??
        DEFAULT_OPENAI_LOG_RETENTION_DAYS);
    return {
      logDir: resolveOpenAILogDir(customLogDir, config.getWorkingDir()),
      retentionDays,
    };
  } catch (err) {
    debugLogger.error(
      'failed to resolve OpenAI log cleanup target; skipping',
      err,
    );
    return undefined;
  }
}

// 【補足】非対話（ヘッドレス / ACP）モードで OpenAI ログの掃除ジョブを登録する。
// 呼び出し元: llm.tsx、acp-integration/acpAgent.ts（セッション生成のたびに呼ばれ得るので、同じ logDir は 1 回だけ登録）。
// sessionIdContext.exit(): AsyncLocalStorage のセッション ID コンテキストから抜けた状態でコールバックを実行する。
// プロセス全体のハウスキーピングに特定セッションの ID が伝播しない（そのセッションのログに混ざらない）ようにするため。
export function startNonInteractiveOpenAILogHousekeeping(
  config: Config,
  settings: LoadedSettings,
): void {
  if (nonInteractiveStopping) return;

  sessionIdContext.exit(() => {
    try {
      const target = getOpenAILogCleanupTarget(config, settings);
      if (!target || nonInteractiveJobs.has(target.logDir)) return;

      const markerPath = getOpenAILogsMarkerPath(
        Storage.getGlobalQwenDir(),
        target.logDir,
      );
      const job: NonInteractiveOpenAILogJob = {
        target,
        markerPath,
        queued: false,
      };
      nonInteractiveJobs.set(target.logDir, job);
      enqueueNonInteractiveJob(job);
    } catch (err) {
      debugLogger.error(
        'failed to start non-interactive OpenAI log cleanup; skipping',
        err,
      );
    }
  });
}

// 【補足】非対話モードのハウスキーピングを停止する（llm.tsx の終了処理から呼ばれる）。
// 予約タイマーとキューを破棄し、実行中の掃除を AbortController で中断し、ワーカーの終了を最大 250ms 待つ。
// 何度呼ばれても同じ Promise を返す（冪等）。
export function stopNonInteractiveOpenAILogHousekeeping(): Promise<void> {
  if (nonInteractiveStopPromise) return nonInteractiveStopPromise;

  nonInteractiveStopping = true;
  for (const job of nonInteractiveJobs.values()) {
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = undefined;
    }
    job.queued = false;
  }
  nonInteractiveQueue.length = 0;
  activeNonInteractiveAbortController?.abort();

  nonInteractiveStopPromise = waitForNonInteractiveWorkerToStop();
  return nonInteractiveStopPromise;
}

// 【補足】ジョブをキューに積み、ワーカーを起動する。停止中・キュー済み・実行中のジョブは積まない。
function enqueueNonInteractiveJob(job: NonInteractiveOpenAILogJob): void {
  if (nonInteractiveStopping || job.queued || activeNonInteractiveJob === job) {
    return;
  }

  job.queued = true;
  nonInteractiveQueue.push(job);
  startNonInteractiveWorker();
}

// 【補足】キュー消化ワーカーを最大 1 本だけ起動する。終了時（finally）にキューが残っていれば再起動する。
function startNonInteractiveWorker(): void {
  if (nonInteractiveWorker || nonInteractiveStopping) return;

  nonInteractiveWorker = drainNonInteractiveQueue()
    .catch((err) => {
      debugLogger.error('non-interactive OpenAI log worker failed', err);
    })
    .finally(() => {
      nonInteractiveWorker = undefined;
      if (nonInteractiveQueue.length > 0 && !nonInteractiveStopping) {
        startNonInteractiveWorker();
      }
    });
}

// 【補足】キューからジョブを 1 つずつ取り出して直列実行する。結果に応じて次回を予約する:
// - completed: 24 時間後 / fresh（最近誰かが実行済み）: 残り時間後（1 分〜24 時間に丸める）
// - locked（他プロセスが実行中）: 1 分後 / incomplete（中断など）: 予約しない / 例外: 10 分後
async function drainNonInteractiveQueue(): Promise<void> {
  while (!nonInteractiveStopping) {
    const job = nonInteractiveQueue.shift();
    if (!job) return;

    job.queued = false;
    activeNonInteractiveJob = job;
    const abortController = new AbortController();
    activeNonInteractiveAbortController = abortController;

    // No sessionIdContext.exit here: every path into this drain — the
    // start-side kick, the .finally re-kick, and the retry timers — already
    // runs context-free because startNonInteractiveOpenAILogHousekeeping
    // exits the context around enqueue and the worker start, and timers
    // registered inside that scope inherit it. A second wrapper here was
    // unreachable defensive code no test could pin (recorded in #9930's
    // round-4 review); the single tested choke point is the start-side
    // sessionIdContext.exit in startNonInteractiveOpenAILogHousekeeping. Any
    // NEW way into this drain must enter through that exited scope, or it
    // will start propagating a session id into process-scoped housekeeping.
    //
    // 日本語
    // ここでは sessionIdContext.exit を使わない: このキュー消化への入り口——開始側からの起動、.finally での
    // 再起動、再試行タイマー——はすべて既にコンテキストの外で動いている。startNonInteractiveOpenAILogHousekeeping
    // がキュー投入とワーカー起動をコンテキストから抜けた状態で行い、そのスコープ内で登録されたタイマーも
    // その状態を引き継ぐからである。ここに 2 つ目のラッパーを置くのは、どのテストでも固定できない到達不能な
    // 防御コードだった（#9930 のレビュー第 4 ラウンドで記録）。テストされた唯一の関所は、
    // startNonInteractiveOpenAILogHousekeeping での開始側の sessionIdContext.exit である。このキュー消化への
    // 「新しい」入り口を作る場合は、必ずそのコンテキストを抜けたスコープを通すこと。さもないと、
    // プロセス単位のハウスキーピングにセッション ID が伝播し始めてしまう。
    try {
      const result = await runOpenAILogCleanup(
        job.target,
        job.markerPath,
        abortController.signal,
      );
      if (nonInteractiveStopping) continue;

      switch (result.status) {
        case 'completed':
          scheduleNonInteractiveJob(job, RECURRING_INTERVAL_MS);
          break;
        case 'fresh':
          scheduleNonInteractiveJob(
            job,
            Math.min(
              RECURRING_INTERVAL_MS,
              Math.max(NON_INTERACTIVE_LOCK_RETRY_MS, result.retryAfterMs),
            ),
          );
          break;
        case 'locked':
          scheduleNonInteractiveJob(job, NON_INTERACTIVE_LOCK_RETRY_MS);
          break;
        case 'incomplete':
          break;
        default:
          break;
      }
    } catch (err) {
      debugLogger.error(
        `non-interactive OpenAI log cleanup failed for ${job.target.logDir}`,
        err,
      );
      if (!nonInteractiveStopping) {
        scheduleNonInteractiveJob(job, NON_INTERACTIVE_FAILURE_RETRY_MS);
      }
    } finally {
      activeNonInteractiveJob = undefined;
      activeNonInteractiveAbortController = undefined;
    }
  }
}

// 【補足】OpenAI ログの掃除を runThrottledOnce で包んで実行する（24 時間に 1 回・マシン内で排他）。
// タスクが false を返すと「未完了」扱いになり、マーカーが更新されず次回また実行される。
async function runOpenAILogCleanup(
  target: OpenAILogCleanupTarget,
  markerPath: string,
  signal?: AbortSignal,
) {
  return runThrottledOnce(
    {
      name: 'openai-logs-cleanup',
      markerPath,
      lockPath: markerPath + '.lock',
    },
    async () => {
      const r = await cleanupOldOpenAILogs({
        logDir: target.logDir,
        cutoffDate: getCutoffDate(target.retentionDays),
        signal,
      });
      debugLogger.debug(
        `openai-logs: removed=${r.removed} errors=${r.errors} completed=${r.completed}`,
      );
      return r.completed ? undefined : false;
    },
  );
}

// 【補足】delayMs 後にジョブを再投入するタイマーを仕掛ける（unref でプロセス終了を妨げない）。
function scheduleNonInteractiveJob(
  job: NonInteractiveOpenAILogJob,
  delayMs: number,
): void {
  if (nonInteractiveStopping) return;

  job.timer = setTimeout(() => {
    job.timer = undefined;
    enqueueNonInteractiveJob(job);
  }, delayMs);
  job.timer.unref();
}

// 【補足】Promise.race で「ワーカー終了」と「250ms 経過」の早い方を待つ（タイムアウト付き待機の定番パターン）。
// 掃除の完了を待って CLI の終了が遅れないよう、猶予は短くしている。
async function waitForNonInteractiveWorkerToStop(): Promise<void> {
  const worker = nonInteractiveWorker;
  if (!worker) {
    nonInteractiveJobs.clear();
    return;
  }

  let timeout: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      worker,
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, NON_INTERACTIVE_STOP_GRACE_MS);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
    nonInteractiveJobs.clear();
  }
}

// 【補足】対話モードの 1 回分の実行。ユーザーが直近 1 分以内に操作していれば、入力の邪魔をしないよう
// 10 分延期する。実行後は 24 時間後に次回を予約する（setTimeout の連鎖で定期実行を実現）。
async function runPass(
  config: Config,
  settings: LoadedSettings,
): Promise<void> {
  if (msSinceLastInteraction() < RECENT_INTERACTION_MS) {
    debugLogger.debug('user active, deferring 10 min');
    setTimeout(
      () => scheduleNextPass(config, settings),
      STARTUP_DELAY_MS,
    ).unref();
    return;
  }
  // Defend the timer chain: if anything in runHousekeeping rejects
  // (eager throws from injected dependencies, ENOSPC/EACCES escaping
  // throttledOnce's writeFile/tryAcquire, etc.), the next pass still
  // gets scheduled so the chain doesn't die permanently. Individual
  // cleaners are already best-effort internally; this catches anything
  // that escapes them.
  //
  // 日本語
  // タイマーの連鎖を守る: runHousekeeping 内の何かが reject しても（注入された依存からの即時の例外、
  // throttledOnce の writeFile/tryAcquire から漏れた ENOSPC/EACCES など）、次回の実行は必ず予約され、
  // 連鎖が永久に途切れないようにする。個々の掃除処理は内部で既にベストエフォートになっており、
  // ここではそこから漏れたものを受け止める。
  try {
    await runHousekeeping(config, settings);
  } catch (err) {
    debugLogger.error('housekeeping pass failed; will retry next cycle', err);
  }
  setTimeout(
    () => scheduleNextPass(config, settings),
    RECURRING_INTERVAL_MS,
  ).unref();
}

// Wrap runPass invocations with a top-level catch so the timer's promise is
// never returned unhandled. runPass already try/catches runHousekeeping, but
// any unexpected throw outside that boundary (e.g., msSinceLastInteraction
// throwing from a corrupted module state) would otherwise become an
// unhandled rejection — and crash the REPL under Node's default
// `--unhandled-rejections=throw`. Mirrors the .catch() defense in
// startBackgroundHousekeeping → scheduleFirstPass.
//
// 日本語
// runPass の呼び出しを最上位の catch で包み、タイマーの Promise が未処理のまま放置されないようにする。
// runPass は既に runHousekeeping を try/catch しているが、その境界の外で想定外の例外が起きると
// （例: 壊れたモジュール状態から msSinceLastInteraction が例外を投げる）、未処理の reject になり、
// Node の既定の `--unhandled-rejections=throw` のもとでは REPL がクラッシュしてしまう。
// startBackgroundHousekeeping → scheduleFirstPass にある .catch() による防御と同じ考え方。
function scheduleNextPass(config: Config, settings: LoadedSettings): void {
  void runPass(config, settings).catch((err) => {
    debugLogger.error('runPass rejected unexpectedly', err);
  });
}

// Serial pipeline of cleanup tasks. Future cleaners (image cache, paste
// store) get added here as additional runThrottledOnce calls — no
// other plumbing needed.
// 掃除タスクの直列パイプライン。将来の掃除処理（画像キャッシュ、貼り付けストアなど）は、ここに
// runThrottledOnce の呼び出しを追加するだけでよく、他の配線は不要。
// 【補足】実行順: ファイル編集履歴 → デバッグログ → サブエージェントのトランスクリプト → OpenAI ログ。
// 保持期間は general.cleanupPeriodDays（既定 30 日）。OpenAI ログだけは独自の保持日数を使う。
async function runHousekeeping(
  config: Config,
  settings: LoadedSettings,
): Promise<void> {
  const days = settings.merged.general?.cleanupPeriodDays ?? 30;
  const cutoff = getCutoffDate(days);
  // Lazy read: after /clear the sessionId changes, and we want the *current*
  // session's dir whitelisted, not whichever one was active at scheduler boot.
  //
  // If /clear fires DURING this pass (between this read and the rm calls),
  // the previously-current session becomes a normal orphan: its dir is
  // already protected for this pass via excludeSessionIds, and it will be
  // swept on a future cycle once its mtime ages past cutoff. The newly
  // active session uses a brand-new sessionId/dir, so it's never aliased
  // against any sweep target. Not a bug — slightly conservative is fine.
  //
  // 日本語
  // 遅延読み込み: /clear の後はセッション ID が変わるので、スケジューラー起動時に有効だったセッションではなく
  // 「現在の」セッションのディレクトリを除外リスト（ホワイトリスト）に入れたい。
  //
  // この実行の途中（この読み取りと rm 呼び出しの間）で /clear が起きた場合、それまでの現在のセッションは
  // 通常の孤立したセッションになる: そのディレクトリは excludeSessionIds によりこの実行では既に保護されており、
  // mtime が期限を過ぎた後の将来のサイクルで掃除される。新しく有効になったセッションはまったく新しい
  // セッション ID とディレクトリを使うので、掃除対象と取り違えられることはない。バグではない——少し保守的
  // なのは問題ない。
  const currentSessionId = config.getSessionId();
  const qwenDir = Storage.getGlobalQwenDir();

  await runThrottledOnce(
    {
      name: 'file-history-cleanup',
      markerPath: join(qwenDir, FILE_HISTORY_MARKER),
      lockPath: join(qwenDir, FILE_HISTORY_MARKER + '.lock'),
    },
    async () => {
      const r = await cleanupOldFileHistoryBackups({
        cutoffDate: cutoff,
        excludeSessionIds: new Set([currentSessionId]),
      });
      debugLogger.debug(
        `file-history: removed=${r.removed} errors=${r.errors}`,
      );
    },
  );

  // Session debug logs (`~/.qwen/debug/<sessionId>.txt`) accumulate one file
  // per session whenever QWEN_DEBUG_LOG_FILE is enabled. Sweep alongside
  // file-history using the same cutoff; the sweeper skips the `latest` symlink
  // and the size-rotated `daemon/` subdir. Runs unconditionally so residue
  // from earlier debugging sessions is cleaned even when logging is now off.
  // Interactive sessions only: the sole caller startBackgroundHousekeeping is
  // gated on config.isInteractive(), so headless/ACP/serve processes never
  // sweep (and per-workspace runtime dirs are never resolved here). The
  // shared ~/.qwen/debug backlog is self-healing — the next interactive run
  // in the same runtime dir sweeps it. Non-interactive coverage is a
  // recorded follow-up (the #8860 → #8893 precedent).
  //
  // 日本語
  // セッションのデバッグログ（`~/.qwen/debug/<sessionId>.txt`）は、QWEN_DEBUG_LOG_FILE が有効な限り
  // セッションごとに 1 ファイルずつ溜まっていく。ファイル編集履歴と同じ期限で一緒に掃除する。掃除処理は
  // `latest` シンボリックリンクと、サイズでローテーションされる `daemon/` サブディレクトリはスキップする。
  // 現在ログ出力が無効でも以前のデバッグセッションの残骸が掃除されるよう、無条件に実行する。
  // 対話セッションのみ: 唯一の呼び出し元 startBackgroundHousekeeping は config.isInteractive() で
  // ゲートされているので、ヘッドレス／ACP／serve のプロセスは掃除しない（ワークスペースごとの実行時
  // ディレクトリもここでは解決されない）。共有の ~/.qwen/debug の積み残しは自己回復する——同じ実行時
  // ディレクトリでの次の対話実行が掃除する。非対話モードへの対応は記録済みの今後の課題（#8860 → #8893 の前例）。
  // 【補足】isValidSessionId に PSEUDO_DEBUG_SESSION_STEMS を加え、固定名の擬似セッションログも掃除対象にする。
  const debugLogsMarkerPath = getDebugLogsMarkerPath(
    qwenDir,
    Storage.getGlobalDebugDir(),
  );
  await runThrottledOnce(
    {
      name: 'debug-logs-cleanup',
      markerPath: debugLogsMarkerPath,
      lockPath: debugLogsMarkerPath + '.lock',
    },
    async () => {
      const r = await cleanupOldDebugLogs({
        cutoffDate: cutoff,
        excludeSessionIds: new Set([currentSessionId]),
        isValidSessionId: (v) =>
          isValidSessionId(v) || PSEUDO_DEBUG_SESSION_STEMS.has(v),
      });
      debugLogger.debug(`debug-logs: removed=${r.removed} errors=${r.errors}`);
    },
  );

  // Subagent transcripts live per-project under <projectDir>/subagents/.
  // Throttle per-project without writing marker dotfiles into the user's
  // checkout. Guard the access: real Config always exposes storage; the
  // optional chain keeps housekeeping best-effort if a caller doesn't.
  // サブエージェントのトランスクリプトはプロジェクトごとに <projectDir>/subagents/ に置かれる。
  // ユーザーのチェックアウトにマーカーのドットファイルを書かずに、プロジェクト単位で間引く。
  // アクセスはガードする: 本物の Config は常に storage を公開しているが、そうでない呼び出し側でも
  // オプショナルチェーンによりハウスキーピングをベストエフォートに保つ。
  const projectDir = config.storage?.getProjectDir?.();
  if (projectDir) {
    const markerPath = getSubagentMarkerPath(qwenDir, projectDir);
    await runThrottledOnce(
      {
        name: 'subagent-cleanup',
        markerPath,
        lockPath: markerPath + '.lock',
      },
      async () => {
        const r = await cleanupOldSubagentTranscripts({
          cutoffDate: cutoff,
          excludeSessionIds: new Set([currentSessionId]),
          subagentsRoot: getSubagentsRootDir(projectDir),
        });
        debugLogger.debug(`subagents: removed=${r.removed} errors=${r.errors}`);
      },
    );
  }

  // Sweeps even when enableOpenAILogging is currently off, so residue from
  // earlier debugging sessions still gets cleaned up. The cutoff uses its
  // own retention setting: these logs grow far faster than file-history
  // backups (one JSON file per API call), so sharing cleanupPeriodDays'
  // 30-day default would retain tens of GB for heavy users.
  //
  // 日本語
  // enableOpenAILogging が現在オフでも掃除するので、以前のデバッグセッションの残骸も片付けられる。
  // 期限は独自の保持日数設定を使う: これらのログはファイル編集履歴のバックアップよりはるかに速く増える
  // （API 呼び出し 1 回ごとに JSON ファイル 1 つ）ため、cleanupPeriodDays の既定 30 日を共有すると、
  // ヘビーユーザーでは数十 GB が残ってしまう。
  const openaiTarget = getOpenAILogCleanupTarget(config, settings);
  if (openaiTarget) {
    await runOpenAILogCleanup(
      openaiTarget,
      getOpenAILogsMarkerPath(qwenDir, openaiTarget.logDir),
    );
  }
}

// Test-only exports — individual underscore-prefixed names matching the
// `_resetForTesting` / `_xxxForTesting` convention used elsewhere in the
// codebase (see lastInteractionAt.ts:_resetForTesting and the 8+ other
// callsites for the pattern).
// テスト専用のエクスポート。名前はコードベースの他の箇所で使われている `_resetForTesting` /
// `_xxxForTesting` の慣習（lastInteractionAt.ts:_resetForTesting や他 8 箇所以上を参照）に合わせ、
// アンダースコアで始まる個別の名前にしている。
// 【補足】モジュールスコープの状態（started や非対話キュー）をテスト間でリセットするために必要。
export function _resetForTesting(): void {
  started = false;
}
export async function _resetNonInteractiveForTesting(): Promise<void> {
  nonInteractiveStopping = true;
  for (const job of nonInteractiveJobs.values()) {
    if (job.timer) clearTimeout(job.timer);
  }
  nonInteractiveQueue.length = 0;
  activeNonInteractiveAbortController?.abort();
  await nonInteractiveWorker;

  nonInteractiveJobs.clear();
  activeNonInteractiveJob = undefined;
  activeNonInteractiveAbortController = undefined;
  nonInteractiveWorker = undefined;
  nonInteractiveStopping = false;
  nonInteractiveStopPromise = undefined;
}
export const _needsCatchUpForTesting = needsCatchUp;
export const _getFirstPassDelayForTesting = getFirstPassDelay;
export const _runHousekeepingForTesting = runHousekeeping;
export const _runPassForTesting = runPass;
export const _FILE_HISTORY_MARKER_FOR_TESTING = FILE_HISTORY_MARKER;
export const _getDebugLogsMarkerPathForTesting = getDebugLogsMarkerPath;
export const _getSubagentMarkerPathForTesting = getSubagentMarkerPath;
export const _getOpenAILogsMarkerPathForTesting = getOpenAILogsMarkerPath;
