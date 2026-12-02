/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Automatic collection of agent-prepared Batch tasks while an interactive
// session is open (and once at startup, which covers tasks submitted before
// the terminal was closed). Deterministic: it reads the local task records,
// polls the provider over plain HTTP and runs the same `collectTask` the CLI
// runs — no model call, so waiting costs nothing. Retries are never
// automatic: they bill again, so the notice only says how.
// 対話セッションを開いている間、エージェントが用意した Batch タスクの結果を自動で回収する。
// 起動時にも一度実行し、端末を閉じる前に送った分を拾う。
// ローカルの記録を読み、通常の HTTP でプロバイダーへ問い合わせ、CLI と同じ collectTask を実行する。
// モデルを呼び出さないので待機に料金はかからない。
// 再試行は再び課金されるため自動化せず、通知には方法だけを示す。

// 【補足】このファイルの役割: 対話セッション中にバックグラウンドで Batch タスク（/batch-api でエージェントが
// 用意した DashScope Batch API ジョブ）の結果を回収する仕組み。
// - 呼び出し元: packages/cli/src/startup/startup-prefetch.ts が startBatchAutoCollect() を起動時に呼ぶ。
// - 実際の回収処理は batch-workflow.ts の collectTask()（`qwen batch collect` と同じ処理）に委ねる。
// - タスク記録の読み書きは batch-task.ts の BatchTaskStore、HTTP は batch-client.ts。
// - 流れ: tick() で記録を走査 → 未回収かつこのプロジェクトのタスクを抽出 → 確認時刻に達したものを collectTask →
//   結果を 1 行の通知にまとめて notify() → 次回までの待ち時間を返す。
import fs from 'node:fs';
import path from 'node:path';
import type { BatchEndpoint } from './batch.js';
import {
  BatchTaskStore,
  batchHomeDir,
  isAmbiguous,
  type BatchTask,
} from './batch-task.js';
import {
  collectTask,
  type CollectSummary,
  type WorkflowApi,
} from './batch-workflow.js';
import { isWithinRoot } from '../config/path-comparison.js';

// 【補足】collector の依存をまとめたオプション。log / env / api / now は任意（`?:`）で、省略時は既定値を使う。
// 本番（startup-prefetch.ts）は projectRoot / notify / resolveEndpoint / log だけを渡す。
// 【推測】env / api / now は、テストでモック（偽の API や固定時刻）を差し込めるようにするため（依存性注入の簡易版）。
export interface BatchAutoCollectOptions {
  /** Project root of this session; only its tasks are collected. */
  // このセッションのプロジェクトルート。
  // 回収するのはそのプロジェクトのタスクだけ。
  projectRoot: string;
  /** Shows one line in the session (an info notice). */
  // セッションに情報通知を1行表示する。
  notify: (message: string) => void;
  /** Resolved on each pass that has a task due; throwing postpones polling
   * (and says so once). */
  // 確認時刻に達したタスクがある走査ごとに解決する。
  // 例外が出たらポーリングを延期し、その旨を一度だけ伝える。
  resolveEndpoint: () => BatchEndpoint;
  log?: (message: string) => void;
  env?: Record<string, string | undefined>;
  api?: WorkflowApi;
  now?: () => number;
}

// Local scans are cheap (a directory read); provider polls back off per task
// because a batch can queue for hours.
// ローカルの走査はディレクトリを読むだけなので負荷が小さい。
// バッチが何時間も待機することがあるため、プロバイダーへの問い合わせ間隔はタスクごとに延ばす。
const IDLE_SCAN_MS = 60_000;
const FIRST_POLL_DELAY_MS = 60_000;
const MAX_POLL_DELAY_MS = 5 * 60_000;
const MAX_LISTED = 3;

export interface BatchAutoCollector {
  /** One pass; resolves to the delay before the next pass. */
  // 1回分を処理し、次の処理までの待ち時間を返す。
  tick(): Promise<number>;
}

const realPath = (p: string) => {
  let resolved: string;
  try {
    resolved = fs.realpathSync.native(p);
  } catch {
    resolved = path.resolve(p);
  }
  // Windows paths compare case-insensitively (`c:\` vs `C:\`).
  // Windows のパスはドライブ文字などの大文字・小文字を区別せずに比較する。
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};

/** The task belongs to this session: its root is the session root or below
 * it (the agent's shell may have run `qwen batch run` from a subdirectory). */
// タスクのルートがセッションのルートと同じかその下なら、このセッションのタスクとして扱う。
// エージェントのシェルがサブディレクトリから qwen batch run を実行した場合も含む。
const belongsTo = (sessionRoot: string, taskRoot: string) =>
  isWithinRoot(realPath(taskRoot), realPath(sessionRoot));

// 【補足】まだ回収が必要なタスクか判定する。いずれかの試行（attempt）が「送信結果が不明（ambiguous）」か、
// 「作成済み（created）でバッチ ID があり未回収」なら開いている（open）とみなす。
const isOpen = (task: BatchTask) =>
  task.attempts.some(
    (attempt) =>
      isAmbiguous(attempt) ||
      (attempt.submitState === 'created' &&
        attempt.batchId !== undefined &&
        !attempt.collected),
  );

const list = (names: string[]) =>
  names.slice(0, MAX_LISTED).join(', ') +
  (names.length > MAX_LISTED ? ` and ${names.length - MAX_LISTED} more` : '');

/** One notice line for what a collect changed, or undefined if nothing did. */
// 回収による変化を通知する1行を作る。
// 変化がなければ undefined。
export function describeCollect(summary: CollectSummary): string | undefined {
  if (summary.settled === 0 && summary.delivered.length === 0) {
    return undefined;
  }
  const parts = [
    `Batch task ${summary.taskId}: ${summary.delivered.length} result(s) delivered` +
      (summary.delivered.length > 0
        ? ` (${list(summary.delivered.map((item) => item.target))})`
        : ''),
  ];
  if (summary.failed.length > 0) {
    parts.push(
      `${summary.failed.length} failed (${summary.failed[0].lastError ?? 'see collect'})` +
        ` — retry with: qwen batch retry ${summary.taskId}`,
    );
  }
  if (summary.held.length > 0) {
    parts.push(
      `${summary.held.length} held (${summary.held[0].heldReason ?? 'see collect'})` +
        ` — resolve, then: qwen batch collect ${summary.taskId}`,
    );
  }
  if (summary.awaiting > 0) {
    parts.push(`${summary.awaiting} still waiting on the provider`);
  }
  if (summary.jobErrors.length > 0) {
    parts.push(`provider: ${summary.jobErrors[0]}`);
  }
  return parts.join('; ') + '.';
}

// 【補足】collector 本体を生成するファクトリー関数。内部状態（Map / Set / let 変数）はクロージャーに閉じ込められ、
// 返すオブジェクトは tick() だけを公開する（Java でいう private フィールドを持つクラスの代わり）。
// - records: BatchTaskStore.list() のキャッシュ（更新時刻とサイズのスタンプが変わらなければ記録を読み直さない）
// - nextPollAt / pollDelay: タスクごとの次回問い合わせ時刻と現在の間隔（指数バックオフ）
// - warnedAmbiguous / warnedFailure / warnedNoEndpoint: 同じ警告を何度も出さないための記録
export function createBatchAutoCollector(
  options: BatchAutoCollectOptions,
): BatchAutoCollector {
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const env = options.env ?? process.env;
  const store = new BatchTaskStore(batchHomeDir(env));
  const records = new Map<string, { stamp: string; task: BatchTask }>();
  const nextPollAt = new Map<string, number>();
  const pollDelay = new Map<string, number>();
  // One-time warnings: a submission that cannot be reconciled, and a
  // session that cannot reach the Batch API at all.
  // 照合できない送信と、Batch API 自体に到達できないセッションに対して、一度ずつ警告する。
  const warnedAmbiguous = new Set<string>();
  // Consecutive failed passes per task, and tasks already told why they are
  // not being collected (a switched endpoint or key, or repeated failures).
  // タスクごとの連続失敗回数と、回収できない理由（エンドポイント・キーの切り替えや繰り返す失敗）をすでに知らせたタスクを記録する。
  const failures = new Map<string, number>();
  const warnedFailure = new Set<string>();
  let warnedNoEndpoint = false;
  let nextResolveAt = 0;

  // 【補足】指数バックオフ（exponential backoff）。初回は FIRST_POLL_DELAY_MS/2 * 2 = 60 秒、以降 2 倍ずつ伸ばし、
  // 上限 MAX_POLL_DELAY_MS（5 分）で頭打ちにする。
  const backOff = (id: string) => {
    const delay = Math.min(
      (pollDelay.get(id) ?? FIRST_POLL_DELAY_MS / 2) * 2,
      MAX_POLL_DELAY_MS,
    );
    pollDelay.set(id, delay);
    nextPollAt.set(id, now() + delay);
  };

  const warnIfAmbiguous = (taskId: string) => {
    if (warnedAmbiguous.has(taskId)) return;
    let task: BatchTask;
    try {
      task = store.load(taskId);
    } catch {
      return;
    }
    if (!task.attempts.some(isAmbiguous)) return;
    warnedAmbiguous.add(taskId);
    options.notify(
      `Batch task ${taskId} has a submission that could not be matched to a provider batch — it may exist and be billing. ` +
        `Check with: qwen batch collect ${taskId}`,
    );
  };

  // 【補足】1 タスクを collectTask() で回収し、変化があれば通知する。out は捨て、err はログへ流す。
  // `...(options.api ? { api: options.api } : {})` は api が指定されたときだけプロパティを追加するスプレッド構文。
  const collectOne = async (ep: BatchEndpoint, task: BatchTask) => {
    let summary: CollectSummary | undefined;
    try {
      summary = await collectTask(
        {
          ep,
          cwd: task.projectRoot,
          env,
          out: () => {},
          err: (line) => log(`batch auto-collect: ${line}`),
          ...(options.api ? { api: options.api } : {}),
        },
        task.id,
      );
    } catch (error) {
      // A partial collect still reports what it delivered.
      // 一部しか回収できなくても、実際に渡せた結果を報告する。
      summary = (error as { summary?: CollectSummary }).summary;
      if (!summary) throw error;
      const partial = describeCollect(summary);
      // One that delivered nothing has nothing to report: keep throwing so the
      // pass counts as a failure and the user is told once it repeats.
      // 何も渡せていなければ報告する成果はない。
      // 例外を伝えてその回を失敗に数え、繰り返したときは利用者へ通知する。
      if (!partial) throw error;
      log(`batch auto-collect: ${task.id}: ${String(error)}`);
      options.notify(partial);
      return;
    }
    const notice = describeCollect(summary);
    if (notice) options.notify(notice);
  };

  // 【補足】1 回の走査。戻り値は次の tick までの待ち時間（ミリ秒）。手順:
  //   1. ローカルのタスク記録を読み、開いていて、このプロジェクト配下のタスクに絞る。
  //   2. 手動で照合された警告済みタスクを再びポーリング対象に戻す。
  //   3. 確認時刻に達したタスクがあればエンドポイント（API キー・リージョン）を解決し、順に collectOne する。
  //   4. 失敗はタスクごとに数え、キー切り替えや 3 回連続失敗のときだけ一度通知する。
  //   5. 最も早い次回確認時刻から待ち時間を計算する（1 秒〜IDLE_SCAN_MS の範囲に収める）。
  const tick = async (): Promise<number> => {
    let tasks: BatchTask[];
    try {
      tasks = store
        // A record this build cannot parse is never collected, so it is worth
        // a line — logged rather than notified, because from here an archived
        // or hand-edited record is indistinguishable from a paid batch, and
        // `qwen batch list` is the surface that names it to the user.
        // このビルドで解析できない記録は回収対象にならないので、ログに1行記録する。
        // 保管済み・手編集の記録と課金済みのバッチをここでは区別できず、利用者向けには qwen batch list が該当の記録を示すため、ここでは通知を出さない。
        .list(records, (detail) =>
          log(`batch auto-collect: unreadable task record ${detail}`),
        )
        .filter(
          (task) =>
            isOpen(task) && belongsTo(options.projectRoot, task.projectRoot),
        );
    } catch (error) {
      log(`batch auto-collect: cannot read task records: ${String(error)}`);
      return IDLE_SCAN_MS;
    }
    // A task reconciled by hand since its warning is polled again.
    // 警告後に手動で照合できたタスクは再びポーリングする。
    for (const task of tasks) {
      if (warnedAmbiguous.has(task.id) && !task.attempts.some(isAmbiguous)) {
        warnedAmbiguous.delete(task.id);
      }
    }
    const due = tasks.filter(
      (task) =>
        (nextPollAt.get(task.id) ?? 0) <= now() &&
        // Already told the user to reconcile by hand; polling it would only
        // page through the provider's batch list every few minutes.
        // 手動での照合をすでに案内した場合は再度ポーリングしない。
        // 続けても数分おきにプロバイダーのバッチ一覧をたどるだけになる。
        !warnedAmbiguous.has(task.id),
    );
    if (due.length > 0 && now() >= nextResolveAt) {
      let ep: BatchEndpoint | undefined;
      try {
        // Resolved per pass, not cached: the user may switch keys or
        // regions mid-session.
        // セッション中にキーやリージョンが切り替わるため、キャッシュせず走査ごとに解決する。
        ep = options.resolveEndpoint();
      } catch (error) {
        nextResolveAt = now() + MAX_POLL_DELAY_MS;
        if (!warnedNoEndpoint) {
          warnedNoEndpoint = true;
          options.notify(
            `${tasks.length} /batch-api task(s) of this project cannot be collected automatically: ` +
              `${error instanceof Error ? error.message : String(error)}`,
          );
        }
        log(`batch auto-collect: no endpoint: ${String(error)}`);
      }
      if (ep) {
        for (const task of due) {
          // A task pinned to another endpoint or key is refused like any
          // other failure and simply backs off until the session switches.
          // Only a pass whose reconcile really ran and found nothing may
          // warn "may be billing" — not a lock held by a `run` still
          // submitting, not a transient network error.
          // 別のエンドポイントやキーに固定されたタスクも他の失敗と同様に拒否し、セッションの設定が戻るまで確認間隔を延ばす。
          // 「課金中の可能性あり」と警告できるのは実際に照合しても見つからなかった場合だけ。
          // まだ送信中の run がロックを保持する場合や一時的なネットワーク障害は含めない。
          let reconciled = true;
          try {
            await collectOne(ep, task);
            failures.delete(task.id);
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            const failed = (failures.get(task.id) ?? 0) + 1;
            failures.set(task.id, failed);
            // A switched endpoint or key lasts until the user switches back,
            // and three failed passes in a row are not a blip: say it once,
            // rather than leave the user waiting for a notice that cannot come.
            // キーやエンドポイントの切り替えは戻すまで続くし、3回連続の失敗は一時的な揺らぎともいえない。
            // 届かない通知をいつまでも待たせないよう、一度だけ理由を伝える。
            if (
              (/was submitted (to|with)/.test(message) || failed >= 3) &&
              !warnedFailure.has(task.id)
            ) {
              warnedFailure.add(task.id);
              options.notify(
                `Batch task ${task.id} cannot be collected automatically: ${message}`,
              );
            }
            reconciled = /has no submitted batch/.test(message);
            log(`batch auto-collect: ${task.id}: ${message}`);
          }
          if (reconciled) warnIfAmbiguous(task.id);
          backOff(task.id);
        }
      }
    }

    // Only future polls of tasks still being polled shorten the wait; a
    // stale timestamp (a warned task, a pass with no endpoint) must not.
    // 次の走査までの待ち時間を縮めるのは、継続してポーリングするタスクの将来の実行時刻だけ。
    // 警告済みのタスクやエンドポイントのない走査に残った過去の時刻は使わない。
    const upcoming = tasks
      .filter((task) => !warnedAmbiguous.has(task.id))
      .map((task) => nextPollAt.get(task.id))
      .filter((at): at is number => at !== undefined && at > now());
    const soonest =
      upcoming.length > 0 ? Math.min(...upcoming) - now() : IDLE_SCAN_MS;
    return Math.max(1_000, Math.min(IDLE_SCAN_MS, soonest));
  };

  return { tick };
}

/**
 * Start the collector for the life of the process on unref'd timers: first
 * pass immediately (startup catch-up), then as `tick` asks. Never keeps the
 * process alive and never throws into the caller.
 */
// プロセスの生存中、unref したタイマーで結果を回収する。
// 起動直後に未回収分を確認し、以降は tick が返す間隔で実行する。
// この処理だけでプロセスを生存させず、例外を呼び出し側に伝えない。
export function startBatchAutoCollect(options: BatchAutoCollectOptions): void {
  // 【補足】setTimeout の再帰呼び出しで定期実行する（setInterval と違い、前回の tick 完了後に次を予約するので重ならない）。
  // `.unref?.()` はタイマーがイベントループを生かし続けないようにする Node.js の機能で、`?.` は unref が無い環境でも
  // 安全に呼ぶためのオプショナルチェーン。`void run()` は Promise を意図的に待たないことを明示する書き方。
  const collector = createBatchAutoCollector(options);
  const run = async () => {
    let delay = IDLE_SCAN_MS;
    try {
      delay = await collector.tick();
    } catch (error) {
      options.log?.(`batch auto-collect: ${String(error)}`);
    }
    setTimeout(() => void run(), delay).unref?.();
  };
  void run();
}
