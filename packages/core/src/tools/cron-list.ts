/**
 * cron_list tool — lists all active cron jobs (in-session and durable).
 *
 * 日本語
 * cron_list ツール ―― 有効な cron ジョブ（セッション内限定と永続（durable）の両方）を一覧表示する。
 */

// 【補足】このファイルの役割: モデルが CronCreate / LoopWakeup で登録したジョブを一覧するツール。
// - 登録: packages/core/src/config/config.ts で isCronEnabled() のときに遅延登録される。
// - データ源: 永続ジョブは packages/core/src/services/cronTasksFile.ts の readCronTasks() でファイルから直接読み、
//   セッション限定ジョブと起床（@wakeup）は packages/core/src/services/cronScheduler.ts の list() から取る。
// - describeGateStatus() はゲート（発火時に走るシェルコマンド）の実行状況の要約文を作る（export されているが
//   本番コードの利用はこのファイル内のみ。Web Shell の ScheduledTasksDialog.tsx には同名の別実装がある）。
// llmContent（モデル向け、詳細）と returnDisplay（ユーザー向け、簡潔）で別々の書式を作る。

import type { ToolInvocation, ToolResult } from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import type { Config } from '../config/config.js';
import { humanReadableCron } from '../utils/cronDisplay.js';
import type {
  CronGateStatus,
  DurableCronTask,
} from '../services/cronTasksFile.js';
import {
  CRON_TASKS_DISPLAY_PATH,
  readCronTasks,
  taskHasLegacyCondition,
} from '../services/cronTasksFile.js';

// 【補足】引数なしのツールなので、パラメータ型は「キーを一切持たないオブジェクト」を表す
// `Record<string, never>`（どのキーの値も never ＝ 存在し得ない）にしている。
export type CronListParams = Record<string, never>;

// 【補足】一覧表示用に、ファイル由来の永続タスクとスケジューラ由来のセッション限定ジョブを
// 共通の形にそろえた内部型。
interface ListedJob {
  id: string;
  cron: string;
  prompt: string;
  recurring: boolean;
  durable: boolean;
  fireAtMs?: number;
  /** Optional display name (durable tasks created via the management UI). （任意の表示名。管理 UI で作られた永続タスクに付く） */
  name?: string;
  /** Absent (session-only jobs) or true = active; false = kept on disk but
   * skipped by the scheduler. Surfaced so the agent can tell a disabled task
   * apart from an active one.
   *
   * 日本語
   * 未設定（セッション限定ジョブ）または true = 有効。false = ディスクには残るがスケジューラが
   * スキップする。エージェントが無効なタスクと有効なタスクを見分けられるよう表に出している。 */
  enabled?: boolean;
  /** The task's gate command and the summary of its recent runs. （タスクのゲートコマンドと、その直近の実行結果の要約） */
  gate?: string;
  gateStatus?: CronGateStatus;
}

// 【補足】60 文字を超えるプロンプトを 57 文字 + '...' に切り詰める（起床ジョブの表示用）。
function truncatePrompt(prompt: string): string {
  return prompt.length > 60 ? prompt.slice(0, 57) + '...' : prompt;
}

// 【補足】ゲートの状態を 1 行の要約にする。未実行なら 'not run yet'。
// 直近の結果と時刻 / 最後の配信以降に何も出力しなかった（quiet）回数 / 最後の配信時刻 / 連続失敗数（とエラー）を
// カンマ区切りで並べる。
/** "quiet ×41, last delivered 2026-10-21T05:05:00.000Z, 0 failures" （出力例: 「quiet が 41 回、最後の配信は…、失敗 0 回」） */
export function describeGateStatus(status: CronGateStatus | undefined): string {
  if (!status) return 'not run yet';
  const parts = [
    `last ${status.lastOutcome} at ${new Date(status.lastAt).toISOString()}`,
    `quiet ×${status.quietSinceDelivery}`,
    status.lastDeliveredAt !== undefined
      ? `last delivered ${new Date(status.lastDeliveredAt).toISOString()}`
      : 'never delivered',
    status.consecutiveFailures > 0
      ? `${status.consecutiveFailures} consecutive failure${status.consecutiveFailures === 1 ? '' : 's'}${status.lastError ? ` (${status.lastError})` : ''}`
      : '0 failures',
  ];
  return parts.join(', ');
}

// 【補足】スケジュールの人間向け表記。'@wakeup' は LoopWakeup が作る一回限りの起床予約を表す
// 特別な疑似 cron 式で、その場合は発火予定時刻（fireAtMs）を ISO 形式で表示する。
function displaySchedule(cron: string, fireAtMs?: number): string {
  if (cron === '@wakeup' && fireAtMs !== undefined) {
    return `wakeup at ${new Date(fireAtMs).toISOString()}`;
  }
  return humanReadableCron(cron);
}

class CronListInvocation extends BaseToolInvocation<
  CronListParams,
  ToolResult
> {
  constructor(
    private config: Config,
    params: CronListParams,
  ) {
    super(params);
  }

  getDescription(): string {
    return '';
  }

  async execute(): Promise<ToolResult> {
    // File-first: durable jobs come straight from the durable tasks file
    // so management works in every mode — headless included — regardless
    // of what the scheduler has loaded.
    // The scheduler contributes only this process's session-only jobs.
    //
    // 日本語
    // ファイル優先: 永続ジョブは永続タスクファイルから直接取得する。これにより、スケジューラが何を
    // 読み込んでいるかに関係なく、どのモード（ヘッドレス含む）でも管理操作が機能する。
    // スケジューラから取るのはこのプロセスのセッション限定ジョブだけ。
    const scheduler = this.config.getCronScheduler();
    // readCronTasks maps a missing file to [] internally, so anything
    // thrown here is a real failure (corrupted file, permissions).
    // Surface it instead of presenting durable jobs as absent.
    //
    // 日本語
    // readCronTasks はファイルが無い場合を内部で [] に変換するので、ここで投げられる例外は
    // 本当の障害（ファイル破損、権限）である。永続ジョブが「無い」ように見せず、エラーとして表に出す。
    let fileTasks: DurableCronTask[];
    try {
      fileTasks = await readCronTasks(this.config.getProjectRoot());
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        llmContent: `Error listing cron jobs: ${message}`,
        returnDisplay: message,
        error: { message },
      };
    }
    // 【補足】スケジューラが現在メモリに持つ永続ジョブを「[所有セッション ID, ジョブ ID]」の JSON 文字列を
    // キーにした Map にする。Map のキーは参照比較なので、配列を直接キーにせず JSON 文字列化している。
    // ファイル側タスクの gateStatus より新しい値をここから引くために使う。
    const live = new Map(
      scheduler
        .list()
        .filter((job) => job.durable)
        .map((job) => [
          JSON.stringify([job.boundSessionId ?? null, job.id]),
          job,
        ]),
    );
    // 【補足】値があるときだけプロパティを持つオブジェクトを返し、スプレッド構文 `...` で合成する
    // （undefined のプロパティを作らないための TypeScript/JavaScript の定番パターン）。
    const gateStatusOf = (status: CronGateStatus | undefined) =>
      status ? { gateStatus: status } : {};
    // 【補足】前半: ファイル由来の永続タスク、後半: スケジューラ由来のセッション限定ジョブ（起床を含む）。
    const jobs: ListedJob[] = [
      ...fileTasks.map((task) => ({
        id: task.id,
        cron: task.cron,
        prompt: task.prompt,
        recurring: task.recurring,
        durable: true,
        ...(task.name ? { name: task.name } : {}),
        // A legacy guarded task (removed isolated mode + precondition) can never
        // fire — the scheduler skips it — so report it disabled here too rather
        // than as an enabled task that silently never runs.
        // 旧形式のガード付きタスク（削除された isolated モード + 前提条件）は決して発火しない ――
        // スケジューラがスキップする ―― ので、黙って実行されない有効タスクとしてではなく、ここでも無効と報告する。
        enabled: task.enabled !== false && !taskHasLegacyCondition(task),
        ...(task.gate ? { gate: task.gate } : {}),
        // The scheduler's in-memory summary is newer than the file's after a
        // quiet fire, which is persisted only with the next slot stamp.
        // quiet な発火（ゲートが何も出力しなかった発火）の後は、スケジューラのメモリ上の要約の方が
        // ファイルより新しい。ファイルへは次のスロット記録時にしか保存されないため。
        ...gateStatusOf(
          live.get(JSON.stringify([task.sessionId ?? null, task.id]))
            ?.gateStatus ?? task.gateStatus,
        ),
      })),
      ...scheduler
        .list()
        .filter((job) => !job.durable)
        .map((job) => ({
          id: job.id,
          cron: job.cronExpr,
          prompt: job.prompt,
          recurring: job.recurring,
          durable: false,
          fireAtMs: job.fireAtMs,
          ...(job.gate ? { gate: job.gate } : {}),
          ...gateStatusOf(job.gateStatus),
        })),
    ];

    if (jobs.length === 0) {
      const result = 'No active cron jobs or loop wakeups.';
      return { llmContent: result, returnDisplay: result };
    }

    const llmLines = jobs.map((job) => {
      const type = job.recurring ? 'recurring' : 'one-shot';
      const durability = job.durable ? 'durable' : 'session-only';
      // A disabled durable task stays on disk but never fires — mark it so the
      // agent doesn't assume it is active.
      // 無効化された永続タスクはディスクに残るが発火しない ―― エージェントが有効だと思い込まないよう印を付ける。
      const status = job.enabled === false ? ', disabled' : '';
      const schedule =
        job.cron === '@wakeup'
          ? displaySchedule(job.cron, job.fireAtMs)
          : job.cron;
      const prompt =
        job.cron === '@wakeup' ? truncatePrompt(job.prompt) : job.prompt;
      const label = job.name ? `${job.name}: ` : '';
      const gate = job.gate
        ? `\n    gate: ${job.gate} — ${describeGateStatus(job.gateStatus)}`
        : '';
      return `${job.id} — ${schedule} (${type}) [${durability}${status}]: ${label}${prompt}${gate}`;
    });
    const llmContent = llmLines.join('\n');

    // 【補足】ユーザー向け表示は 1 ジョブ 1 行の簡潔版（プロンプト本文は出さず、人間向けスケジュール表記と属性のみ）。
    const displayLines = jobs.map(
      (job) =>
        `${job.id} ${displaySchedule(job.cron, job.fireAtMs)} [${job.durable ? 'durable' : 'session-only'}${job.enabled === false ? ', disabled' : ''}${job.gate ? ', gated' : ''}]${job.name ? `: ${job.name}` : ''}`,
    );
    const returnDisplay = displayLines.join('\n');

    return { llmContent, returnDisplay };
  }
}

export class CronListTool extends BaseDeclarativeTool<
  CronListParams,
  ToolResult
> {
  static readonly Name = ToolNames.CRON_LIST;

  constructor(private config: Config) {
    super(
      CronListTool.Name,
      ToolDisplayNames.CRON_LIST,
      'List all cron jobs scheduled via CronCreate (session-only, or ' +
        `durable under ${CRON_TASKS_DISPLAY_PATH}) and pending loop wakeups ` +
        'scheduled via LoopWakeup (always session-only).',
      Kind.Other,
      {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      true, // isOutputMarkdown （出力を Markdown として描画する）
      false, // canUpdateOutput （実行中に出力を逐次更新しない）
      true, // shouldDefer — low-frequency inspection tool （使用頻度の低い確認用ツールなので遅延ロード）
      false, // alwaysLoad （常時ロードはしない）
      'cron list show active scheduled tasks loop jobs wakeups',
    );
  }

  protected createInvocation(
    params: CronListParams,
  ): ToolInvocation<CronListParams, ToolResult> {
    return new CronListInvocation(this.config, params);
  }
}
