/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * ScheduleWakeup tool — one-shot timer for dynamic-pacing /loop mode.
 *
 * Semantics: calling this tool = continue the loop (fire again after delay).
 * NOT calling = end the loop (agent decides to stop).
 *
 * Unlike CronCreate (which schedules recurring cron expressions), this tool
 * sets a single countdown timer that fires once and auto-clears. It does NOT
 * interact with the cron file or the 7-day expiry mechanism.
 *
 * 日本語
 * ScheduleWakeup ツール — /loop の動的ペース（dynamic-pacing）モード用のワンショットタイマー。
 *
 * 意味づけ: このツールを呼ぶ＝ループを続ける（指定秒数後にもう一度起動する）。
 * 呼ばない＝ループを終える（エージェントが止めると判断した）。
 *
 * CronCreate（cron 式で繰り返し実行を登録する）とは異なり、このツールは 1 回だけ発火して自動的に消える
 * カウントダウンタイマーを設定する。cron ファイルや 7 日間の有効期限の仕組みには関与しない。
 *
 * 【補足】このファイルの役割と流れ:
 *   1. モデルが /loop スキル実行中に、ターンを終える前にこのツールを呼ぶ
 *   2. config.getCronManager() で得たセッション専用の CronManager に scheduleWakeup() で登録
 *   3. 指定秒数後、CronManager が `prompt` を新しいユーザー入力のように投入し、次のターンが始まる
 *   4. `stop: true` で呼ぶと保留中のタイマーを取り消し、ループを終了する
 * ツールの構成は他ツールと同じ「BaseDeclarativeTool（ツール定義・スキーマ・検証）＋
 * BaseToolInvocation（1 回分の実行）」の 2 クラス構成（tools.ts 参照）。
 */

import { MODEL_ONLY_HINTS } from '../codemode/types.js';
import { SCHEDULE_WAKEUP_TOOL_NAME, SCHEDULE_WAKEUP_DISPLAY_NAME } from './tool-names.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolInvocation,
  type ToolResult,
} from './tools.js';
import type { Config } from '../config/config.js';
import { getCustomContextFromContext } from '../utils/sessionIdContext.js';

// ---------------------------------------------------------------------------
// Parameters
// （パラメータ定義）
// ---------------------------------------------------------------------------

export interface ScheduleWakeupToolParams {
  /** Seconds from now to wake up. Clamped to [60, 3600] by the cron manager. （今から何秒後に起動するか。CronManager により 60〜3600 秒の範囲に丸められる。） */
  delaySeconds?: number;
  /** One short sentence explaining the chosen delay. Shown to the user. Be specific. （その待ち時間を選んだ理由を短い 1 文で。ユーザーに表示されるので具体的に。） */
  reason?: string;
  // 【補足】maxTurns: このループで起動する最大回数。maxCredits: ループ全体で消費してよいクレジットの上限。
  // どちらも「スティッキー」で、ループ最初の呼び出しで指定すれば以降省略しても維持される（スキーマの説明文参照）。
  maxTurns?: number;
  maxCredits?: number;
  /**
   * The /loop input to fire on wake-up. Pass the same /loop input verbatim
   * each turn so the next firing re-enters the skill and continues the loop.
   * For autonomous /loop (no user prompt), pass the literal sentinel
   * `<<autonomous-loop-dynamic>>` instead.
   *
   * 日本語
   * 起動時に投入する /loop の入力。次回の発火で同じスキルに再突入してループを続けられるよう、
   * 毎ターン同じ /loop 入力をそのまま渡すこと。
   * 自律型の /loop（ユーザーのプロンプトがない場合）では、代わりに固定の目印文字列（sentinel）
   * `<<autonomous-loop-dynamic>>` を渡す。
   */
  prompt?: string;
  /**
   * Set to true to end the loop: cancels any pending wakeup. No other
   * fields are needed. Stopping is the loop's normal ending.
   *
   * 日本語
   * true にするとループを終了する: 保留中のウェイクアップを取り消す。他のフィールドは不要。
   * 停止はループの正常な終わり方である。
   */
  stop?: boolean;
}

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface ScheduleWakeupToolResult extends ToolResult {}

// ---------------------------------------------------------------------------
// Invocation
// （1 回分のツール実行を表すクラス）
// ---------------------------------------------------------------------------

class ScheduleWakeupToolInvocation extends BaseToolInvocation<
  ScheduleWakeupToolParams,
  ScheduleWakeupToolResult
> {
  constructor(
    private readonly config: Config,
    params: ScheduleWakeupToolParams,
    _toolName?: string,
    _toolDisplayName?: string,
  ) {
    super(params, _toolName, _toolDisplayName);
  }

  override getDescription(): string {
    if (this.params.stop) {
      return 'Stopping the loop';
    }
    return `Scheduling wakeup in ${this.params.delaySeconds}s: ${this.params.reason}`;
  }

  // 【補足】ツール本体。stop なら取り消し、そうでなければタイマーを登録して結果メッセージを返す。
  // 戻り値の llmContent はモデルに返す内容、returnDisplay は UI に表示する内容、data は構造化データ。
  async execute(_signal: AbortSignal): Promise<ScheduleWakeupToolResult> {
    const { delaySeconds, reason, prompt, stop, maxTurns, maxCredits } = this.params;
    // This session's own timer. Two sessions in one process each get a loop of
    // their own; arming one no longer replaces the other's pending wakeup.
    // このセッション専用のタイマー。1 つのプロセス内に 2 つのセッションがあっても、それぞれが独自のループを持つ。
    // 一方でタイマーを設定しても、もう一方の保留中ウェイクアップを置き換えることはない。
    const cronManager = this.config.getCronManager();

    if (stop) {
      const cancelled = cronManager.cancelWakeup();
      const stopMessage = cancelled
        ? 'Loop stopped — pending wakeup cancelled.'
        : 'Loop stopped — no pending wakeup to cancel.';
      return {
        llmContent: stopMessage,
        returnDisplay: stopMessage,
        data: { stopped: true, hadPendingWakeup: cancelled },
      };
    }

    // 【補足】`delaySeconds!` / `prompt!` の `!` は非 null アサーション（non-null assertion）。
    // validateToolParamValues() で stop でない場合は必ず値があると検証済みなので、型上の undefined を除外している。
    // `...(cond ? { maxTurns } : {})` は、値が指定されたときだけプロパティを含めるための条件付きスプレッド。
    // getCustomContextFromContext() は現在の非同期コンテキストに紐づくセッション固有情報を取り出し、
    // 発火時に同じコンテキストで実行できるよう一緒に保存する【推測】。
    const result = cronManager.scheduleWakeup(
      delaySeconds! * 1000,
      prompt!,
      reason,
      {
        ...(maxTurns !== undefined ? { maxTurns } : {}),
        ...(maxCredits !== undefined ? { maxCredits } : {}),
      },
      getCustomContextFromContext(),
    );

    const clampNote = result.wasClamped
      ? ` (clamped to ${Math.round(result.actualDelay / 1000)}s from your requested value)`
      : '';

    // 【補足】toTimeString() は "14:05:30 GMT+0900 (...)" 形式なので、先頭 8 文字で HH:MM:SS を取り出している。
    const nextTime = new Date(result.scheduledAt).toTimeString().slice(0, 8);
    const resultMessage = `Next wakeup scheduled for ${nextTime} (in ${Math.round(result.actualDelay / 1000)}s${clampNote}).`;

    return {
      llmContent: resultMessage,
      returnDisplay: resultMessage,
      data: {
        scheduledAt: result.scheduledAt,
        actualDelay: result.actualDelay,
        wasClamped: result.wasClamped,
      },
    };
  }
}

// ---------------------------------------------------------------------------
// Tool class
// （ツール定義クラス: 名前・説明・パラメータスキーマ・検証を持つ）
// ---------------------------------------------------------------------------

export class ScheduleWakeupTool extends BaseDeclarativeTool<
  ScheduleWakeupToolParams,
  ScheduleWakeupToolResult
> {
  // 【補足】MODEL_ONLY_HINTS: このツールはモデルにだけ宣言され、Code Mode のスクリプトからは
  // 呼べないことを示すヒント（codemode/types.ts 参照）。ループ制御はモデル自身の判断で行うべきものだから。
  override get exposureHints() {
    return MODEL_ONLY_HINTS;
  }
  static readonly Name = SCHEDULE_WAKEUP_TOOL_NAME;

  constructor(private readonly config: Config) {
    // 【補足】第 3 引数の説明文はモデル向けの利用ガイド。要点: コンテキストキャッシュ（プロンプトキャッシュ）は
    // 5 分で失効するため、270 秒未満なら温かいキャッシュで再開でき、300 秒超は毎回キャッシュミスになる。
    // 300〜1200 秒はキャッシュミスの割に待ち時間が短く非効率なので避け、待つなら 1200 秒以上にせよ、という指示。
    super(
      ScheduleWakeupTool.Name,
      SCHEDULE_WAKEUP_DISPLAY_NAME,
      'Schedule when to resume work in /loop dynamic mode (always pass the `prompt` arg). Call before ending the turn to keep the loop alive; call with `stop: true` to end it. Delay guidance: the context cache expires after 5 minutes, so a delay under ~270s resumes on a warm cache while anything past 300s pays a full cache miss. Avoid the 300–1200s band — it pays that miss without waiting long enough to be worth it. Either stay under 270s when the watched state changes that fast, or commit to 1200s+ so one cache miss buys a much longer wait. For idle ticks with no specific signal to watch, default to 1200–1800s.',
      Kind.Execute,
      {
        type: 'object',
        properties: {
          delaySeconds: {
            type: 'number',
            description:
              'Seconds from now to wake up. Clamped to [60, 3600] by the cron manager. Required unless stop is true.',
          },
          reason: {
            type: 'string',
            description:
              'One short sentence explaining the chosen delay. Shown to the user. Be specific. Required unless stop is true.',
          },
          maxTurns: {
            type: 'number',
            description:
              'Stop the loop after this many wakeups. Sticky: pass it on the first call of a loop and it holds for the rest, so omitting it later does not remove the cap. Omit for no limit.',
          },
          maxCredits: {
            type: 'number',
            description:
              'Stop the loop once it has spent this many credits in total. Sticky in the same way as maxTurns. Omit for no limit.',
          },
          prompt: {
            type: 'string',
            description:
              'The /loop input to fire on wake-up. Pass the same /loop input verbatim each turn so the next firing re-enters the skill and continues the loop. For autonomous /loop (no user prompt), pass the literal sentinel `<<autonomous-loop-dynamic>>` instead. Required unless stop is true.',
          },
          stop: {
            type: 'boolean',
            description:
              'Set to true to end the loop (cancels any pending wakeup). No other fields needed.',
          },
        },
        required: [],
      },
      false, // isOutputMarkdown （出力を Markdown として描画しない）
      false, // canUpdateOutput （実行中に出力を逐次更新しない）
    );
  }

  // 【補足】JSON スキーマでは required: [] として全項目を任意にし、「stop でなければ delaySeconds/reason/prompt 必須」
  // という条件付き必須をここでコードとして検証している。エラー文字列を返すとモデルにそのまま返却される。
  protected override validateToolParamValues(
    params: ScheduleWakeupToolParams,
  ): string | null {
    if (params.stop === true) {
      return null; // stop: true needs no other fields （stop: true なら他のフィールドは不要）
    }
    if (typeof params.delaySeconds !== 'number' || !Number.isFinite(params.delaySeconds)) {
      return "The 'delaySeconds' parameter must be a finite number (or pass stop: true to end the loop).";
    }
    if (!params.reason || params.reason.trim() === '') {
      return "The 'reason' parameter cannot be empty.";
    }
    if (!params.prompt || params.prompt.trim() === '') {
      return "The 'prompt' parameter cannot be empty.";
    }
    return null;
  }

  protected createInvocation(
    params: ScheduleWakeupToolParams,
    _toolName?: string,
    _toolDisplayName?: string,
  ): ToolInvocation<ScheduleWakeupToolParams, ScheduleWakeupToolResult> {
    return new ScheduleWakeupToolInvocation(this.config, params, _toolName, _toolDisplayName);
  }
}
