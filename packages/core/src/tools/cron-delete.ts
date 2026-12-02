/**
 * cron_delete tool — deletes a cron job by ID (in-session or durable).
 *
 * 日本語
 * cron_delete ツール ―― ID を指定して cron ジョブ（セッション内限定、または永続（durable））を削除する。
 */

// 【補足】このファイルの役割: モデルが CronCreate / LoopWakeup で登録した定期実行ジョブや起床予約を
// キャンセルするためのツール。
// - 登録: packages/core/src/config/config.ts で isCronEnabled() のときに遅延登録される。
// - 実処理: packages/core/src/services/cronScheduler.ts の CronScheduler（delete() / removeDurable()）と
//   packages/core/src/services/cronTasksFile.ts（永続タスクファイルの読み書き）に委譲する。
// - 関連ツール: cron-create.ts（作成）、cron-list.ts（一覧）。
// 永続ジョブは「どのセッションに束縛（bound）されているか」で区別されるため、同じ ID が複数の所有者に
// 存在しうる点に注意（その場合は曖昧としてエラーにする）。

import type { ToolInvocation, ToolResult } from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import type { Config } from '../config/config.js';
import { getErrorMessage } from '../utils/errors.js';
import {
  CRON_TASKS_DISPLAY_PATH,
  readCronTasks,
  removeCronTasks,
  type DurableCronTask,
} from '../services/cronTasksFile.js';

export interface CronDeleteParams {
  id: string;
}

class CronDeleteInvocation extends BaseToolInvocation<
  CronDeleteParams,
  ToolResult
> {
  constructor(
    private config: Config,
    params: CronDeleteParams,
  ) {
    super(params);
  }

  getDescription(): string {
    return this.params.id;
  }

  // 【補足】削除の流れ:
  //   1. 永続タスクファイルを読み、同じ ID のタスク（matches）を探す
  //      - 読めなかった場合: メモリ上に同 ID の永続ジョブがあれば所有者が不明なので例外を再送出。
  //        なければセッション限定ジョブ/起床として scheduler.delete() を試す
  //   2. matches が 2 件以上 → 所有セッションが曖昧なのでエラーを返す
  //   3. matches が 1 件 → その所有セッションを指定して removeDurable()（ファイルからも削除）
  //   4. 0 件で未削除 → runtimeOnly でメモリ上のジョブだけ削除し、ファイルには墓標（tombstone）だけを残す
  // ファイル書き込み失敗時はスケジューラ側がジョブを復元するので、「キャンセルした」とは報告しない。
  async execute(): Promise<ToolResult> {
    const scheduler = this.config.getCronScheduler();
    let deleted = false;
    try {
      let matches: DurableCronTask[];
      try {
        matches = (await readCronTasks(this.config.getProjectRoot())).filter(
          (task) => task.id === this.params.id,
        );
      } catch (error) {
        // Never resolve a default unbound durable while ownership is unreadable.
        // 所有者情報が読めない間は、既定の未束縛（unbound）永続ジョブとして解決してはならない。
        if (
          scheduler
            .list()
            .some((job) => job.id === this.params.id && job.durable === true)
        )
          throw error;
        deleted = await scheduler.delete(this.params.id);
        if (!deleted) throw error;
        matches = [];
      }
      if (matches.length > 1) {
        const message = `Job ${this.params.id} is ambiguous across session owners; use owner-qualified scheduled-task management.`;
        return {
          llmContent: message,
          returnDisplay: message,
          error: { message },
        };
      }
      if (matches.length === 1) {
        // 【補足】`matches[0]!` の `!` は非 null アサーション（null/undefined でないとコンパイラに伝える）。
        // sessionId が無い（未束縛）タスクは `?? null` で null を渡す。
        await scheduler.removeDurable(
          this.params.id,
          matches[0]!.sessionId ?? null,
        );
        deleted = true;
      } else if (!deleted) {
        // Without a stable file snapshot, never reselect a newly written durable.
        // 安定したファイルのスナップショットが無い状態で、新しく書き込まれた永続ジョブを選び直してはならない。
        // 【補足】runtimeOnly: true ならメモリ上のセッション限定ジョブ/起床だけを消す。
        // tombstoneOnly はタスクを消さずに削除意図（墓標）だけファイルに残し、他プロセスとの競合に備える。
        deleted = await scheduler.delete(this.params.id, undefined, {
          runtimeOnly: true,
        });
        await removeCronTasks(this.config.getProjectRoot(), [this.params.id], {
          tombstoneOnly: true,
        });
      }
    } catch (error) {
      // Durable removal failed to persist — the job is restored, so don't
      // claim it was cancelled.
      // 永続ジョブの削除がディスクに保存できなかった ―― ジョブは復元されているので、
      // キャンセルできたとは報告しない。
      const message = `Failed to cancel job ${this.params.id}: ${getErrorMessage(error)}`;
      return {
        llmContent: message,
        returnDisplay: message,
        error: { message },
      };
    }

    if (deleted) {
      const llmContent = `Cancelled job ${this.params.id}.`;
      const returnDisplay = `Cancelled ${this.params.id}`;
      return { llmContent, returnDisplay };
    } else {
      const result = `Job ${this.params.id} not found.`;
      return {
        llmContent: result,
        returnDisplay: result,
        error: { message: result },
      };
    }
  }
}

// 【補足】ツール定義。引数は削除対象の id のみ。super() の後半の位置引数は行末コメントのとおり
// （isOutputMarkdown / canUpdateOutput / shouldDefer / alwaysLoad / 検索ヒント）。
// shouldDefer: true は、モデルへの初期ツール宣言には含めず、ツール検索で必要時に読み込む遅延ツール扱いにする指定。
export class CronDeleteTool extends BaseDeclarativeTool<
  CronDeleteParams,
  ToolResult
> {
  static readonly Name = ToolNames.CRON_DELETE;

  constructor(private config: Config) {
    super(
      CronDeleteTool.Name,
      ToolDisplayNames.CRON_DELETE,
      'Stop or cancel a cron job previously scheduled with CronCreate, or a pending ' +
        'loop wakeup scheduled with LoopWakeup. Removes cron jobs from the ' +
        `in-memory session store or from ${CRON_TASKS_DISPLAY_PATH} ` +
        '(durable jobs).',
      Kind.Other,
      {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: 'Job ID returned by CronCreate or LoopWakeup.',
          },
        },
        required: ['id'],
        additionalProperties: false,
      },
      true, // isOutputMarkdown （出力を Markdown として描画する）
      false, // canUpdateOutput （実行中に出力を逐次更新しない）
      true, // shouldDefer — only needed after CronCreate/CronList （CronCreate/CronList の後でしか必要にならない）
      false, // alwaysLoad （常時ロードはしない）
      'cron delete cancel remove stop clear scheduled task loop wakeup',
    );
  }

  protected createInvocation(
    params: CronDeleteParams,
  ): ToolInvocation<CronDeleteParams, ToolResult> {
    return new CronDeleteInvocation(this.config, params);
  }
}
