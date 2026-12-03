/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  TurnRunStartInput,
  TurnHookModule,
  TurnRunEndInput,
} from '../core/turn-hooks.js';
import type { TaskTrigger } from '../core/task-trigger.js';
import type { PendingCronFire } from './cron-fire-registry.js';
import type { CronManager } from './cronManager.js';

// 【補足】このファイルの役割: 1 ターン（1 回の query）の開始・終了に Cron の処理を差し込むフック
// モジュール。packages/harness/core/src/config/config.ts で `new CronTurn(() => this.getCronManager())`
// として生成され、turnHookModule がターンフック（core/turn-hooks.ts）に登録される。
//   - 開始時（turn.run.start）: プロンプトに含まれる「スケジュール実行マーカー」の数だけ、
//     CronManager に保留されている発火（fire）を受け取り（claim）、ターンの発生源（trigger）を決める。
//     人間による入力とみなせるターンなら「ユーザー操作あり」を記録する。
//   - 終了時（turn.run.end）: そのターンで消費したクレジット（コスト）を、受け取った発火の数で
//     割って、各タスク／wakeup の予算に計上する。

// 【補足】`Pick<CronManager, 'a' | 'b'>` は CronManager から指定メソッドだけを抜き出した型。
// 必要最小限の依存に絞ることで、テストではこの 4 メソッドだけをモックすればよくなる。
type CronTurnManager = Pick<
  CronManager,
  | 'claimPendingFires'
  | 'markUserActivity'
  | 'addTaskCredits'
  | 'addWakeupCredits'
>;

// 【補足】（下の中国語コメントの訳）query ごとに独立して「受け取った発火の記録」を保持し、
// 同期のライフサイクルフックを通じて Cron の業務処理に接続する。
/** 每次 query 独立持有领取记录，通过同步生命周期 hook 接入 Cron 业务。 */
export class CronTurn {
  // 【補足】prepare() で受け取った発火を finish() まで覚えておくためのフィールド。
  private claimedFires: readonly PendingCronFire[] = [];

  readonly turnHookModule: TurnHookModule = {
    id: 'cron',
    register: (on) => {
      // 【補足】`on(段階名, ハンドラー)` で各段階に登録する。ハンドラーは next() を呼んで後続へ
      // 処理を渡す（ミドルウェアチェーン）。run.start では next() の結果に trigger を上書きして返す。
      on('turn.run.start', (_context, input, next) => {
        const trigger = this.prepare(input);
        return { ...next(), trigger };
      });
      on('turn.step.result', (_context, _input, next) => next());
      on('turn.run.end', (_context, input, next) => {
        this.finish(input);
        return next();
      });
    },
  };

  // 【補足】getCronManager は関数として受け取る。CronManager は Config 側で遅延生成される
  // ことがあるため、生成時点ではなく使う時点で取得する【推測】。
  // `private readonly x` を引数に書くと、その名前のフィールド宣言と代入を兼ねる（TS 固有の省略記法）。
  constructor(
    private readonly getCronManager: () => CronTurnManager | undefined,
  ) {}

  /** Called after execution setup, before task_started, for main and child turns. （実行準備の後、task_started の前に、メインターン・子ターンの両方で呼ばれる） */
  // 【補足】trigger の決定順: サブエージェント → ワークフロー → スケジュール発火 → 入力側の指定
  // → 'unknown'。ネストした三項演算子はこの優先順位の if-else と同じ。
  private prepare(input: TurnRunStartInput): TaskTrigger {
    this.claimedFires =
      this.getCronManager()?.claimPendingFires(input.promptText) ?? [];
    const scheduled = this.claimedFires.length > 0;
    const trigger = input.isSubagent
      ? 'subagent'
      : input.isWorkflow
        ? 'workflow'
        : scheduled
          ? 'scheduled'
          : (input.trigger ?? 'unknown');
    // Source labels do not prove human presence; workflow turns can be human too.
    // 発生源ラベルは人間がいる証拠にはならない。ワークフローのターンも人間が起こしたものでありうる。
    // 【補足】そのため「スケジュール発火でも、サブエージェントでも、リモートワーカーでもない」
    // ターンだけを人間の操作として markUserActivity() に記録する。これがアイドル判定に使われる。
    if (!scheduled && !input.isSubagent && !input.isRemoteWorker) {
      this.getCronManager()?.markUserActivity();
    }
    return trigger;
  }

  /** Called once after task_ended, at the same boundary as credit accounting. （task_ended の後、クレジット計上と同じタイミングで 1 回だけ呼ばれる） */
  private finish(params: TurnRunEndInput): void {
    const claimedCronFires = this.claimedFires;
    if (claimedCronFires.length === 0) return;
    const cronManager = this.getCronManager();
    if (!cronManager) return;
    // The turn's cost, split across the fires that shared it. A task's own
    // history has no second chance to divide, so it stores the share.
    // そのターンのコストを、ターンを共有した発火の数で分割する。タスク自身の履歴には後から
    // 割り直す機会がないので、分割後の取り分を保存する。
    // 【補足】例: 1 ターンに 2 つのタスクのプロンプトがまとめて入っていてコストが 10 なら各 5。
    const creditsPerFire =
      params.statistics.totalCredits > 0
        ? params.statistics.totalCredits / claimedCronFires.length
        : undefined;
    if (creditsPerFire === undefined) return;
    // Charge the run against whichever allowance governs it. A dynamic wakeup
    // is not a CronTask - it lives in the session's cron manager - so it has
    // its own track, but both are charged from this one place so the two
    // cannot drift apart. Both tracks are per session: charging through
    // anything shared would let one session's turn spend another's budget.
    // その実行を、それを管理する予算枠（allowance）に計上する。動的 wakeup は CronTask では
    // なく（セッションの cron manager 内に存在する）ので別枠だが、両者をこの 1 か所から計上する
    // ことで、2 つの枠の扱いがずれないようにしている。どちらの枠もセッション単位であり、
    // 共有のものを経由して計上すると、あるセッションのターンが別セッションの予算を使えてしまう。
    for (const claimed of claimedCronFires) {
      if (claimed.isWakeup) {
        cronManager.addWakeupCredits(creditsPerFire);
      } else if (claimed.taskId !== undefined) {
        // 【補足】addTaskCredits は非同期（タスクファイルの更新）。`void` は Promise を待たない
        // ことを明示する書き方（fire-and-forget）。失敗は catch で握りつぶす。
        void cronManager.addTaskCredits(claimed.taskId, creditsPerFire).catch(() => {
          // Suppress - accounting the user reads must not fail a turn.
          // 握りつぶす — ユーザーが読む会計情報のために、ターン自体を失敗させてはならない。
        });
      }
    }
  }
}
