/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * CronCreate tool — schedules a recurring or one-shot prompt via cron expression.
 * （CronCreate ツール — cron 式で、定期または 1 回だけ実行するプロンプトをスケジュールする）
 */

// 【補足】このファイルの役割: モデルが「5 分ごとに状態を確認して」のような依頼を受けたとき、
// 指定時刻にプロンプトを自動投入する cron ジョブを登録するツール。
// - 実際の保存・発火は config.getCronManager() の CronManager（cron/cronManager.ts）が担う。
//   発火時刻になるとプロンプトがキューに積まれ、新しいターンとして実行される。
// - durable=true ならディスクに保存され再起動後も残る。false ならセッション終了で消える。
// - 定期ジョブは既定 7 日で自動失効（permanent / expiresDays で変更可）。maxTurns/maxCredits で上限も設定できる。
// 削除は tools/cron-delete.ts の CronDelete ツール。

import { DEFAULT_DEFERRED_HINTS } from '../codemode/types.js';
import { CRON_CREATE_TOOL_NAME, CRON_CREATE_DISPLAY_NAME } from './tool-names.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolInvocation,
  type ToolResult,
  type CronCreateResultDisplay,
} from './tools.js';
import {
  parseCronExpression,
  cronToHuman,
  nextCronRunMs,
} from '../cron/index.js';
import type { Config } from '../config/config.js';
import { getCustomContextFromContext } from '../utils/sessionIdContext.js';

// ---------------------------------------------------------------------------
// Constants
// （このツールで使う定数）
// ---------------------------------------------------------------------------

// 【補足】MAX_JOBS: 同時に登録できるジョブ数の上限。DEFAULT_MAX_AGE_DAYS: 定期ジョブの既定の自動失効日数
// （ここでは説明文の表示に使い、実際の既定失効は CronManager 側で適用される【推測】）。
const MAX_JOBS = 50;
const DEFAULT_MAX_AGE_DAYS = 7;

// ---------------------------------------------------------------------------
// Parameters
// （引数定義。各項目の意味はツールクラスの JSON スキーマの description を参照）
// ---------------------------------------------------------------------------

export interface CronCreateToolParams {
  cron: string;
  prompt: string;
  recurring?: boolean;
  durable?: boolean;
  permanent?: boolean;
  expiresDays?: number;
  maxTurns?: number;
  maxCredits?: number;
}

// 【補足】中身が空の拡張インターフェース。結果型に独自の名前を付けるためだけのもので、lint の警告を抑止している。
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface CronCreateToolResult extends ToolResult {}

// ---------------------------------------------------------------------------
// Invocation
// （ツール 1 回分の実行処理）
// ---------------------------------------------------------------------------

class CronCreateToolInvocation extends BaseToolInvocation<
  CronCreateToolParams,
  CronCreateToolResult
> {
  constructor(
    private readonly config: Config,
    params: CronCreateToolParams,
    _toolName?: string,
    _toolDisplayName?: string,
  ) {
    super(params, _toolName, _toolDisplayName);
  }

  override getDescription(): string {
    return `Scheduling cron job: "${this.params.cron}" — ${this.params.prompt}`;
  }

  // 【補足】実行の流れ:
  //   1. 引数を分割代入し、未指定の recurring=true / durable=false / permanent=false を既定値にする。
  //   2. maxTurns・maxCredits・cron 式・次回発火時刻の有無・ジョブ数上限を検証（不正ならモデルへエラーを返す）。
  //   3. CronManager.addTask() で登録し、スケジューラを（未起動なら）起動する。
  //   4. 保存先・失効・上限をまとめた確認文をモデルへ返し、UI 用には構造化表示データを返す。
  async execute(_signal: AbortSignal): Promise<CronCreateToolResult> {
    const { cron, prompt, recurring = true, durable = false, permanent = false, expiresDays, maxTurns, maxCredits } = this.params;
    const cronManager = this.config.getCronManager();

    // 【補足】expiresDays 指定時のみ失効時刻（エポックミリ秒）を計算。permanent なら失効なし。
    const expiresAt =
      expiresDays !== undefined && !permanent
        ? Date.now() + expiresDays * 24 * 60 * 60 * 1000
        : undefined;

    // Rejected rather than silently dropped. A ceiling of zero or less would
    // retire the task before its first fire, and a model that asked for one has
    // misunderstood something the reply should correct.
    // 黙って無視せずエラーとして拒否する。0 以下の上限はタスクを初回発火前に終了させてしまうし、
    // そのような値を求めたモデルは何かを誤解しているので、返答でそれを正すべきだから。
    // 【補足】`as const` は配列をタプル（各要素の型が固定された読み取り専用配列）として扱わせる指定。
    for (const [name, value] of [
      ['maxTurns', maxTurns],
      ['maxCredits', maxCredits],
    ] as const) {
      if (value === undefined) continue;
      if (!Number.isFinite(value) || value <= 0) {
        return {
          llmContent: `Error: ${name} must be a positive number, got ${value}. Omit it for no limit.`,
          returnDisplay: `${name} must be a positive number.`,
          error: {
            message: `${name} must be a positive number, got ${value}.`,
          },
        };
      }
    }

    // Validate cron expression
    // cron 式を検証する（5 フィールド: 分 時 日 月 曜日）
    if (!parseCronExpression(cron)) {
      return {
        llmContent: `Error: Invalid cron expression '${cron}'. Expected 5 fields: M H DoM Mon DoW.`,
        returnDisplay: `Invalid cron expression '${cron}'.`,
        error: {
          message: `Invalid cron expression '${cron}'.`,
        },
      };
    }

    // Validate next fire time exists
    // 次回の発火時刻が存在するか検証する（例: 2 月 30 日のように一致する日付がない式を弾く）
    if (nextCronRunMs(cron, Date.now()) === null) {
      return {
        llmContent: `Error: Cron expression '${cron}' does not match any calendar date in the next year.`,
        returnDisplay: `Cron expression '${cron}' has no upcoming match.`,
        error: {
          message: `Cron expression '${cron}' does not match any calendar date in the next year.`,
        },
      };
    }

    // Check task count limit
    // 登録済みタスク数の上限を確認する
    const tasks = await cronManager.listTasks();
    if (tasks.length >= MAX_JOBS) {
      return {
        llmContent: `Error: Too many scheduled jobs (max ${MAX_JOBS}). Cancel one first.`,
        returnDisplay: `Too many scheduled jobs (max ${MAX_JOBS}).`,
        error: {
          message: `Too many scheduled jobs (max ${MAX_JOBS}). Cancel one first.`,
        },
      };
    }

    // Create the task. A durable one is stamped with this session's fingerprint
    // by the manager, so other sessions in the same workspace never auto-fire it.
    // タスクを作成する。永続（durable）タスクにはマネージャーがこのセッションの指紋（fingerprint）を
    // 刻むので、同じワークスペースの別セッションが勝手に発火させることはない。
    const id = await cronManager.addTask(cron, prompt, recurring, durable, {
      permanent,
      expiresAt,
      ...(maxTurns !== undefined ? { maxTurns } : {}),
      ...(maxCredits !== undefined ? { maxCredits } : {}),
      // Persisted so every fired turn keeps the identity of the turn that
      // created the schedule.
      // 永続化しておくことで、発火したどのターンも、スケジュールを作成したターンの識別情報を保つ。
      customContext: getCustomContextFromContext(),
    });
    const humanSchedule = cronToHuman(cron);

    // Lazily start this session's cron scheduler on first task creation. The
    // manager already knows which session it belongs to, so the ownership gate
    // cannot end up filtering by somebody else's id.
    // 最初のタスク作成時に、このセッションの cron スケジューラを遅延起動する。マネージャーは
    // 自分がどのセッションに属するかを既に知っているので、所有者チェックが他人の ID で
    // フィルタしてしまうことはない。
    cronManager.ensureStarted();

    const where = durable
      ? 'Persisted to disk (survives restarts)'
      : 'Session-only (dies when this session ends)';

    const expiryNote = permanent
      ? 'Permanent — will NOT auto-expire.'
      : expiresDays !== undefined
        ? `Auto-expires after ${expiresDays} days.`
        : `Auto-expires after ${DEFAULT_MAX_AGE_DAYS} days.`;

    // Echoed so the model sees the ceiling it asked for take effect, and so a
    // ceiling it forgot to mention is visibly absent rather than ambiguous.
    // 指定した上限が有効になったことをモデルに見せ、指定し忘れた上限は曖昧にせず
    // 「無い」と明確に分かるよう、確認文に復唱する。
    const limits: string[] = [];
    if (maxTurns !== undefined) limits.push(`${maxTurns} turns`);
    if (maxCredits !== undefined) limits.push(`${maxCredits} credits`);
    const limitNote =
      limits.length > 0 ? ` Stops after ${limits.join(' or ')}.` : '';

    const resultMessage = recurring
      ? `Scheduled recurring job ${id} (${humanSchedule}). ${where}. ${expiryNote}${limitNote} Use CronDelete to cancel.`
      : `Scheduled one-shot task ${id} (${humanSchedule}). ${where}. It will fire once then auto-delete.`;

    return {
      llmContent: resultMessage,
      returnDisplay: {
        cronResultType: 'create',
        id,
        cron,
        humanSchedule,
        prompt,
        recurring,
        durable,
      } satisfies CronCreateResultDisplay,
      data: { id, humanSchedule, recurring, durable },
    };
  }
}

// ---------------------------------------------------------------------------
// Tool class
// （ツール本体のクラス。説明文と JSON スキーマがモデルへ渡され、引数の書き方を教える）
// ---------------------------------------------------------------------------

export class CronCreateTool extends BaseDeclarativeTool<
  CronCreateToolParams,
  CronCreateToolResult
> {
  override get exposureHints() {
    return DEFAULT_DEFERRED_HINTS;
  }
  static readonly Name = CRON_CREATE_TOOL_NAME;

  constructor(private readonly config: Config) {
    super(
      CronCreateTool.Name,
      CRON_CREATE_DISPLAY_NAME,
      `Schedule a recurring or one-shot prompt using a cron expression. The prompt will be enqueued at each fire time. Recurring jobs auto-expire after ${DEFAULT_MAX_AGE_DAYS} days unless cancelled earlier.`,
      Kind.Execute,
      {
        type: 'object',
        properties: {
          cron: {
            type: 'string',
            description:
              'Standard 5-field cron expression in local time: "M H DoM Mon DoW" (e.g. "*/5 * * * *" = every 5 minutes, "30 14 28 2 *" = Feb 28 at 2:30pm local once).',
          },
          prompt: {
            type: 'string',
            description: 'The prompt to enqueue at each fire time.',
          },
          recurring: {
            type: 'boolean',
            description: `true (default) = fire on every cron match until deleted or auto-expired after ${DEFAULT_MAX_AGE_DAYS} days. false = fire once at the next match, then auto-delete.`,
          },
          durable: {
            type: 'boolean',
            description:
              'true = persist to disk and survive restarts. false (default) = in-memory only, dies when this session ends.',
          },
          permanent: {
            type: 'boolean',
            description:
              'true = exempt from 7-day auto-expiry (use for critical recurring monitors). false (default) = auto-expires after 7 days. Only applies to recurring tasks.',
          },
          expiresDays: {
            type: 'number',
            description:
              'Custom auto-expiry in days from now (e.g. 30 = expire after 30 days). Overrides the 7-day default. Ignored when permanent is true. Only applies to recurring tasks.',
          },
          maxTurns: {
            type: 'number',
            description:
              'Stop the task after this many fires. Counted over the task\'s whole life, not per session, so a restart does not reset it. Omit for no limit. Set this whenever the user asks for a bounded number of runs ("check five times", "run it twice an hour for a day").',
          },
          maxCredits: {
            type: 'number',
            description:
              'Stop the task once it has spent this many credits in total. Checked after each turn is metered, so one expensive turn can finish slightly over. Omit for no limit. Set this when the user caps the spend rather than the count ("stop after 50 credits", "don\'t let it burn more than a few credits").',
          },
        },
        required: ['cron', 'prompt'],
      },
      false, // isOutputMarkdown （出力を Markdown として描画しない）
      false, // canUpdateOutput （実行中に出力を逐次更新しない）
    );
  }

  protected override validateToolParamValues(
    params: CronCreateToolParams,
  ): string | null {
    if (!params.cron || params.cron.trim() === '') {
      return "The 'cron' parameter cannot be empty.";
    }
    if (!params.prompt || params.prompt.trim() === '') {
      return "The 'prompt' parameter cannot be empty.";
    }
    // 【補足】【注意: 実装との差異】execute() では recurring 未指定を true（定期）として扱うが、ここでは
    // `!params.recurring` が未指定（undefined）でも真になるため、recurring を省略して permanent=true を
    // 指定すると「定期タスク専用」エラーで拒否される。一方 expiresDays 側は `=== false` で判定している。
    if (params.permanent && !params.recurring) {
      return "'permanent' only applies to recurring tasks.";
    }
    if (params.expiresDays !== undefined) {
      if (!Number.isFinite(params.expiresDays) || params.expiresDays <= 0) {
        return "'expiresDays' must be a positive number of days.";
      }
      if (params.recurring === false) {
        return "'expiresDays' only applies to recurring tasks.";
      }
    }
    return null;
  }

  protected createInvocation(
    params: CronCreateToolParams,
    _toolName?: string,
    _toolDisplayName?: string,
  ): ToolInvocation<CronCreateToolParams, CronCreateToolResult> {
    return new CronCreateToolInvocation(this.config, params, _toolName, _toolDisplayName);
  }
}
