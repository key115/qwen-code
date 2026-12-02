/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ToolInvocation, ToolResult } from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import { ToolDisplayNames, ToolNames } from './tool-names.js';
import type { Config } from '../config/config.js';
import type { PermissionDecision } from '../permissions/types.js';
import {
  WAKEUP_MAX_SECONDS,
  WAKEUP_MIN_SECONDS,
  clampWakeupSeconds,
} from '../services/cronScheduler.js';
import { getErrorMessage } from '../utils/errors.js';
import { todoWorkChainContext } from '../utils/promptIdContext.js';

// 【補足】このファイルの役割: 自己ペース型の `/loop`（LLM が自分で次の起床時刻を決めて作業を
// 繰り返す仕組み）のための LLM 向けツール `LoopWakeup` の実装。
// LLM がターンの終わりにこのツールを呼ぶと、指定秒数後に continuation prompt（続きのプロンプト）が
// キューに入り、エージェントが再び起動する。呼ばなければループは終わる。
// 実際の予約はセッション内のスケジューラー（../services/cronScheduler.ts の scheduleWakeup()）が行い、
// 永続化されない一回限り（one-shot）の予約である。
// 登録: packages/core/src/config/config.ts で new LoopWakeupTool(this) として遅延登録される。

// 【補足】ツール引数。delaySeconds は起床までの秒数（[60, 3600] に丸め込まれる）、
// prompt は起床時に投入するプロンプト、reason はユーザーに表示する遅延理由（任意）。
export interface LoopWakeupParams {
  delaySeconds: number;
  prompt: string;
  reason?: string;
}

// 【補足】要求された秒数を表示用に整形する。NaN や Infinity は "s" を付けずにそのまま文字列化する。
function formatRequested(delaySeconds: number): string {
  return Number.isFinite(delaySeconds) ? `${delaySeconds}s` : `${delaySeconds}`;
}

class LoopWakeupInvocation extends BaseToolInvocation<
  LoopWakeupParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: LoopWakeupParams,
  ) {
    super(params);
  }

  // 【補足】確認ダイアログ等に出す説明。丸め込み後の秒数と要求値が異なる場合は両方を示す。
  getDescription(): string {
    const clamped = clampWakeupSeconds(this.params.delaySeconds);
    const roundedDelaySeconds = Number.isFinite(this.params.delaySeconds)
      ? Math.round(this.params.delaySeconds)
      : this.params.delaySeconds;
    const prefix =
      clamped === roundedDelaySeconds
        ? `${clamped}s`
        : `${clamped}s (requested ${formatRequested(this.params.delaySeconds)})`;
    return `${prefix}: ${this.params.prompt}`;
  }

  /**
   * Scheduling future model input is side-effectful: the continuation runs
   * against the agent with full tool access at fire time. Returning 'ask'
   * (never 'allow') keeps it out of AUTO mode's L4 short-circuit so the
   * classifier still vets it — same reasoning as CronCreate.
   *
   * 日本語
   * 将来のモデル入力を予約することは副作用を伴う: 続きのプロンプトは、発火時点で
   * 全ツールにアクセスできるエージェントに対して実行される。'ask' を返す（'allow' は決して返さない）
   * ことで AUTO モードの L4 ショートカット（自動許可）に入らないようにし、分類器（classifier）が
   * 引き続き審査するようにする — CronCreate と同じ理由。
   */
  override async getDefaultPermission(): Promise<PermissionDecision> {
    return 'ask';
  }

  // 【補足】実行本体。空プロンプトやスケジューラー無効化（トークン上限到達）時はエラー結果を返す。
  // 正常時は scheduler.scheduleWakeup() で予約し、ID・予定時刻・丸め込みの有無・置き換えた予約などを
  // LLM 向けの複数行テキストにまとめて返す。
  // todoWorkChainContext.getStore() で現在の TODO 作業チェーン ID（AsyncLocalStorage 経由で
  // 暗黙に引き継がれる値）を取り出し、起床後の作業も同じチェーンに紐づける。
  async execute(): Promise<ToolResult> {
    const prompt = this.params.prompt.trim();
    if (!prompt) {
      const message = 'Loop wakeup prompt must not be empty.';
      return {
        llmContent: message,
        returnDisplay: message,
        error: { message },
      };
    }

    try {
      const scheduler = this.config.getCronScheduler();
      if (scheduler.disabled) {
        const message =
          'Loop wakeups are disabled for the rest of this session ' +
          '(token limit reached). Restart the session to re-enable.';
        return {
          llmContent: message,
          returnDisplay: message,
          error: { message },
        };
      }
      const { id, scheduledFor, clampedDelaySeconds, wasClamped, replacedId } =
        scheduler.scheduleWakeup(
          this.params.delaySeconds,
          prompt,
          todoWorkChainContext.getStore(),
        );
      const reason = this.params.reason?.trim();

      // 【補足】null を混ぜた配列を filter(Boolean) で除去してから改行で連結する、条件付き行の組み立てパターン。
      const llmContent = [
        `Scheduled loop wakeup ${id}.`,
        replacedId ? `Replaced pending wakeup ${replacedId}.` : null,
        `Scheduled for: ${scheduledFor} (in ${clampedDelaySeconds}s).`,
        wasClamped
          ? `Requested ${formatRequested(this.params.delaySeconds)} was clamped to the [${WAKEUP_MIN_SECONDS}, ${WAKEUP_MAX_SECONDS}] s range.`
          : null,
        reason ? `Reason: ${reason}.` : null,
        'Session-only one-shot; not persisted. Call LoopWakeup again before ' +
          'ending the turn to keep the loop alive; omit it to end the loop.',
      ]
        .filter(Boolean)
        .join('\n');
      const returnDisplay = `Loop wakeup ${id} scheduled for ${scheduledFor}${
        reason ? ` — ${reason}` : ''
      }`;

      return { llmContent, returnDisplay };
    } catch (error) {
      const message = getErrorMessage(error);
      return {
        llmContent: `Error scheduling loop wakeup: ${message}`,
        returnDisplay: message,
        error: { message },
      };
    }
  }
}

// 【補足】LoopWakeup ツールの宣言。説明文とパラメータ説明は LLM へのプロンプトとして働き、
// 遅延の選び方（外部状態のポーリングならプロンプトキャッシュの約 5 分以内に収まる 60〜270 秒、
// バックグラウンドタスクの通知待ちなら 1200〜1800 秒の保険）を指示している。
export class LoopWakeupTool extends BaseDeclarativeTool<
  LoopWakeupParams,
  ToolResult
> {
  static readonly Name = ToolNames.LOOP_WAKEUP;

  constructor(private readonly config: Config) {
    super(
      LoopWakeupTool.Name,
      ToolDisplayNames.LOOP_WAKEUP,
      'Schedule when to resume work in a self-paced loop iteration (always pass the `prompt` arg). Call this before ending the turn to keep the loop alive; omit the call to end the loop. Session-only and one-shot — it does not persist or recur. A self-paced wakeup chain may run for at most 24h. When a background task you started will wake you on its own — a backgrounded agent or a Monitor sends a terminal `<task-notification>` on exit, failure, cancellation, or monitor auto-stop — keep this wakeup as a long fallback heartbeat rather than a poll; see `delaySeconds`.',
      Kind.Other,
      {
        type: 'object',
        properties: {
          delaySeconds: {
            type: 'number',
            description: `Seconds from now to wake up. Clamped to [${WAKEUP_MIN_SECONDS}, ${WAKEUP_MAX_SECONDS}]. Use 60-270s only when actively polling external state that nothing else reports (a CI run, a remote queue) — staying inside the ~5-min prompt-cache window. When a background task you started will wake you via a \`<task-notification>\` once it finishes, that is the real wake signal — use 1200-1800s here as a fallback for when it never arrives (the task hangs, a Monitor auto-stops on idle or max-events, or another agent owns it). With no specific signal to watch, default to 1200s+.`,
          },
          prompt: {
            type: 'string',
            maxLength: 10000,
            description:
              'Continuation prompt to enqueue when the wakeup fires. Prefix with `/loop` so the next firing re-invokes the loop skill, e.g. `/loop check the deploy`.',
          },
          reason: {
            type: 'string',
            description:
              'One short sentence explaining the chosen delay. Shown to the user. Be specific.',
          },
        },
        required: ['delaySeconds', 'prompt'],
        additionalProperties: false,
      },
      true, // isOutputMarkdown （出力を Markdown として表示する）
      false, // canUpdateOutput （実行中に出力を逐次更新しない）
      true, // shouldDefer — scheduling is infrequent （遅延読み込み — 予約はまれにしか使わないため）
      false, // alwaysLoad （常時ロードはしない）
      'loop wakeup continuation follow-up self-pace',
    );
  }

  protected createInvocation(
    params: LoopWakeupParams,
  ): ToolInvocation<LoopWakeupParams, ToolResult> {
    return new LoopWakeupInvocation(this.config, params);
  }

  /**
   * Forward the continuation prompt and cadence to the AUTO classifier —
   * it is enqueued and executed against the agent at fire time, so it
   * needs the same scrutiny as a direct command (mirrors CronCreate).
   *
   * 日本語
   * 続きのプロンプトと間隔を AUTO モードの分類器に渡す — このプロンプトはキューに入り、
   * 発火時にエージェントに対して実行されるので、直接のコマンドと同じ審査が必要（CronCreate と同様）。
   * 【補足】delaySeconds は丸め込み後の実効値を渡し、分類器が実際の挙動に基づいて判断できるようにしている。
   */
  override toAutoClassifierInput(
    params: LoopWakeupParams,
  ): Record<string, unknown> {
    return {
      delaySeconds: clampWakeupSeconds(params.delaySeconds),
      prompt: params.prompt,
      reason: params.reason ?? '',
    };
  }
}
