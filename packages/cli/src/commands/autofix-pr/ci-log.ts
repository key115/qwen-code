/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen autofix-pr ci-log`: save the tail of each failed job's log to a file
// the fix agent reads, instead of a log large enough to be cut down to a
// preview in the shell tool's output.
// qwen autofix-pr ci-log は、失敗した各ジョブのログの末尾を修正エージェントが読めるファイルに保存する。
// 長いログがシェルツールの出力でプレビューに切り詰められるのを避ける。

// 【補足】このファイルの役割: `qwen autofix-pr ci-log <pr> <run-id>` サブコマンド。
// /autofix-pr スキルが snapshot で ci_failed イベント（runId 付き）を受け取ったときに呼ぶ。
// 処理: 監視状態の検証 → gh api でジョブ一覧を取得 → 失敗ジョブごとにログ取得・末尾抽出（tailJob）→
// `<監視ルート（resolveWatchRoot）>/.qwen/tmp/autofix-pr-<pr>-ci-<runId>.log` にアトミック書き込み →
// 標準出力に `{"path": ..., "jobs": [...]}` の JSON を 1 行出す（スキルはこの path を修正エージェントに渡す）。
// 親コマンド autofix-pr.ts で withRefusals() に包まれて登録される。

import type { CommandModule } from 'yargs';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import { ensureAuthenticated, gh, setGhHost } from '../review/lib/gh.js';
import {
  assertWatching,
  NO_FOLLOW,
  TASK_OPTION,
  taskArg,
  assertPositiveInteger,
  autofixPrPaths,
  resolveWatchRoot,
  requireState,
} from './state.js';
import { assertNoFixInFlight } from './fix.js';
import { AutofixPrRefusal } from './refusal.js';

// 【補足】GitHub Actions のジョブの conclusion のうち「失敗」とみなす値。cancelled や skipped は含めない。
const FAILED_JOB_CONCLUSIONS = new Set(['failure', 'timed_out']);

/**
 * The lines the log file keeps of one job's log: its last `limit` lines up
 * to its last `##[error]` line, each prefixed with the job's name. A job's
 * log runs on through the post-job cleanup steps; the failure is at the end
 * of the step that failed.
 */
// ジョブごとに最後の ##[error] 行までの末尾 limit 行を残し、各行の先頭にジョブ名を付ける。
// ログはジョブ後の後処理まで続くが、失敗の情報は失敗したステップの末尾にある。
// 【補足】具体例: limit=3、ログが [a, b, ##[error]x, c, d]（c, d は後処理）の場合
// → later=2 で [a, b, ##[error]x] に切り詰め、dropped=0 → 結果は "job\ta", "job\tb", "job\t##[error]x",
//   "job\t… 2 later lines omitted"。各行にタブ区切りでジョブ名を付けるので、複数ジョブを 1 ファイルに並べても区別できる。
// findLastIndex は ES2023 の配列メソッド（末尾から条件に合う要素の位置を探す）。
export function tailJob(name: string, log: string, limit: number): string[] {
  const parts: string[] = [];
  let lines = log.split('\n').filter((line) => line !== '');
  const lastError = lines.findLastIndex((line) => line.includes('##[error]'));
  const later = lastError === -1 ? 0 : lines.length - lastError - 1;
  if (later > 0) lines = lines.slice(0, lastError + 1);
  const dropped = lines.length - limit;
  if (dropped > 0) parts.push(`${name}\t… ${dropped} earlier lines omitted`);
  // One push per line: spreading a long tail into `push` overflows the
  // argument limit (about 110k lines).
  // 長い末尾をまとめて push に展開すると約11万行で引数数の上限を超えるため、1行ずつ追加する。
  for (const line of lines.slice(-limit)) parts.push(`${name}\t${line}`);
  if (later > 0) parts.push(`${name}\t… ${later} later lines omitted`);
  return parts;
}

/**
 * One job's log. `gh run view --log-failed` (and `--job`) refuses any run
 * still in progress, while `snapshot` reports a failed job as soon as it
 * fails; the REST endpoint serves a finished job's log either way.
 */
// ジョブ1件のログ。
// snapshot はジョブが失敗するとすぐに報告するが、gh run view --log-failed は --job を使っても実行全体が進行中だと拒否する。
// REST のエンドポイントなら実行全体の状態にかかわらず、完了したジョブのログを取得できる。
function jobLog(repo: string, jobId: number): string {
  const path = `repos/${repo}/actions/jobs/${jobId}/logs`;
  let log: string;
  try {
    // Newer gh refuses to print a response with terminal escape sequences
    // without this flag; older gh has neither the check nor the flag.
    // 新しい gh はこのフラグなしでは端末のエスケープシーケンスを含む応答を表示しない。
    // 古い gh にはその検査もフラグもない。
    log = gh('api', '--allow-escape-sequences', path);
  } catch (err) {
    // 【補足】--allow-escape-sequences を知らない古い gh は "unknown flag" で失敗するので、
    // その場合に限りフラグなしで再実行する。他のエラー（404 など）はそのまま呼び出し元へ投げる。
    // `err as { stderr?: unknown }` は型アサーション（Java のキャストに近いが実行時検査はしない）。
    if (
      !String((err as { stderr?: unknown }).stderr).includes('unknown flag')
    ) {
      throw err;
    }
    log = gh('api', path);
  }
  return stripVTControlCharacters(log);
}

/** How long `ci-log` spends downloading, inside the shell tool's ten
 * minutes: the jobs left after it are listed, their logs not read. */
// シェルツールの制限時間10分のうち、ci-log がダウンロードに使う時間。
// 時間が過ぎた後のジョブは一覧には載せるがログを読まない。
const CI_LOG_BUDGET_MS = 8 * 60_000;

// 【補足】ci-log の本体。前提条件の検証順序:
// 1. --lines と run id が正の整数か（assertPositiveInteger）
// 2. この PR の監視状態ファイルが存在するか（requireState、なければ not_prepared の拒否）
// 3. このセッション・タスクが監視を担当しているか（assertWatching）
// 4. 修正エージェントが作業中でないか（fix.ts の assertNoFixInFlight、作業中なら fix_in_flight の拒否）
// 5. gh の接続先ホスト設定と認証確認
// その後、ジョブ一覧取得とログのダウンロードを CI_LOG_BUDGET_MS の時間予算内で行う。
// gh() は review/lib/gh.ts のラッパーで、gh CLI を同期実行（execFileSync 系）し一時エラーは再試行する。
export function runCiLog(
  prNumber: number,
  runId: number,
  limit: number,
  task?: string,
): void {
  // `slice(-0)` and `slice(NaN)` both keep the whole log.
  // slice(-0) も slice(NaN) もログ全体を残す。
  assertPositiveInteger(limit, '--lines');
  assertPositiveInteger(runId, 'run id');
  const root = resolveWatchRoot(prNumber);
  const paths = autofixPrPaths(root, prNumber);
  const state = requireState(paths.statePath, prNumber);
  assertWatching(state, task);
  assertNoFixInFlight(paths, prNumber);
  setGhHost(state.host);
  ensureAuthenticated();
  // From the start: listing the jobs of a large run takes its time too.
  // 大規模な実行ではジョブの列挙にも時間がかかるため、最初から計時する。
  const deadline = Date.now() + CI_LOG_BUDGET_MS;
  const repo = `${state.owner}/${state.repo}`;
  // Only finished failures: a job still running may yet pass, and its log is
  // not complete.
  // 完了して失敗したジョブだけを扱う。
  // 進行中のものはまだ成功する可能性があり、ログも完成していない。
  const failed = gh(
    'api',
    '--paginate',
    // Pages of 30, gh's own: GitHub answers a page of 100 jobs of a large
    // re-run run with a 502 after ten seconds, every time.
    // gh の既定と同じ30件でページを区切る。
    // 大きな再実行のジョブを1ページ100件で求めると、GitHub は毎回10秒後に 502 を返す。
    `repos/${repo}/actions/runs/${runId}/jobs?per_page=30`,
    '--jq',
    '.jobs[] | select(.status == "completed") | {id, name, conclusion}',
  )
    .split('\n')
    .filter((line) => line !== '')
    .map(
      (line) =>
        JSON.parse(line) as { id: number; name: string; conclusion: string },
    )
    .filter((job) => FAILED_JOB_CONCLUSIONS.has(job.conclusion));
  if (failed.length === 0) {
    // An empty file would read as "the log says nothing".
    // 空ファイルを作ると「ログに何も記録されていない」と読まれてしまう。
    throw new AutofixPrRefusal(
      'no_failed_job',
      `run ${runId} has no finished job that failed or timed out: its failed jobs are still running, or it failed before any job started.`,
    );
  }
  // Each log is cut to the lines kept as soon as it arrives: a run's many
  // large logs are not all held at once.
  // 各ログは受信した時点で残す行に絞る。
  // 1回の実行に含まれる大量の長いログを同時にすべて保持しない。
  const parts: string[] = [];
  for (const job of failed) {
    let log: string;
    if (Date.now() > deadline) {
      log = 'log unavailable: ci-log ran out of time; the jobs above were read';
    } else {
      // One log that cannot be read must not cost the others.
      // 1件のログを取得できなくても他のログは残す。
      try {
        log = jobLog(repo, job.id);
      } catch (err) {
        const reason = String(
          (err as { stderr?: unknown }).stderr || (err as Error).message,
        )
          .trim()
          .split('\n')[0];
        log = `log unavailable: ${reason}`;
      }
    }
    for (const line of tailJob(job.name, log, limit)) parts.push(line);
  }
  const text = `${parts.join('\n')}\n`;
  const jobs = failed.map((job) => job.name);
  const path = join(
    root,
    '.qwen',
    'tmp',
    `autofix-pr-${prNumber}-ci-${runId}.log`,
  );
  // 【補足】一時ファイルに書いてからリネームするアトミック書き込み（途中で読まれても壊れた内容にならない）。
  // NO_FOLLOW はシンボリックリンクをたどらず置き換える指定（state.ts）。PR のコードが仕込んだリンク経由で
  // .qwen/tmp の外へ書き込まされるのを防ぐセキュリティ対策。
  atomicWriteFileSync(path, text, NO_FOLLOW);
  writeStdoutLine(JSON.stringify({ path, jobs }));
}

export const ciLogCommand: CommandModule = {
  command: 'ci-log <pr> <run-id>',
  describe:
    "Save the tail of a GitHub Actions run's failed job logs to a file and print its path",
  builder: (yargs) =>
    yargs
      .positional('pr', {
        type: 'number',
        demandOption: true,
        describe: 'PR number prepared with `qwen autofix-pr prepare`',
      })
      .positional('run-id', {
        type: 'number',
        demandOption: true,
        describe: 'Workflow run id (the `runId` of a `ci_failed` event)',
      })
      .option('lines', {
        type: 'number',
        default: 200,
        describe: 'Lines to keep from the end of each failed job',
      })
      .option('task', TASK_OPTION),
  handler: (argv) => {
    runCiLog(
      Number(argv['pr']),
      Number(argv['run-id']),
      Number(argv['lines']),
      taskArg(argv),
    );
  },
};
