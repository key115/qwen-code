/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The circuit breaker behind Auto mode.
 *
 * Auto mode answers its own prompts, so a refused call produces no dialog;
 * without a counter the model can retry it until the turn budget is gone.
 * Two counters catch the two shapes: a tight retry loop (`maxConsecutive`)
 * and a session refused constantly (`maxTotal`).
 *
 * Session-scoped and mutable: it is a fact about what happened, not a rule.
 * The module supplies the factory and arithmetic; `AutoClassifier` owns which
 * tracker belongs to which session/agent.
 *
 * 日本語
 * auto モードの裏にあるサーキットブレーカー（circuit breaker: 異常が続いたら回路を遮断する仕組み）。
 *
 * auto モードは確認プロンプトに自分で答えるので、拒否された呼び出しがあってもダイアログは出ない。
 * カウンタが無いと、モデルはターンの予算（turn budget）を使い切るまで同じ呼び出しを再試行しかねない。
 * 2 つのカウンタで 2 種類の症状を捕まえる: 短い間隔での再試行ループ（`maxConsecutive`）と、
 * セッション全体で拒否され続けている状態（`maxTotal`）。
 *
 * セッション単位で、変更可能（mutable）な状態。これは「何が起きたか」という事実であって、ルールではない。
 * このモジュールはファクトリと計算だけを提供し、どのトラッカーがどのセッション/エージェントに
 * 属するかは `AutoClassifier` が管理する。
 *
 * 【補足】このファイルの役割: 拒否回数カウンタとしきい値判定。auto-classifier-view.ts の
 * AutoClassifierView が createDenialTracker() で保持し、ブレーカーが作動（tripped）すると
 * その回だけ判定をユーザーへの確認（ask）に戻し、カウンタをリセットする。
 */

export interface DenialLimits {
  /** Consecutive denials before tripping. A single allow resets the count. （作動までの連続拒否回数。1 回でも許可されればリセット） */
  readonly maxConsecutive: number;
  /** Denials in the whole session before tripping. Never resets. （作動までのセッション全体の拒否回数。リセットされない） */
  readonly maxTotal: number;
}

export interface DenialCounters {
  consecutiveDenials: number;
  totalDenials: number;
}

// 【補足】判別可能なユニオン型（discriminated union）。tripped が true のときだけ reason と message を持つ。
// `if (r.tripped)` で分岐すると、TypeScript が自動で型を絞り込む。
export type CircuitBreakerResult =
  | { tripped: false }
  | {
      tripped: true;
      reason: 'maxConsecutive' | 'maxTotal';
      message: string;
    };

export interface DenialTracker {
  recordDenial(): void;
  /** Resets the consecutive count. The session total stands. （連続回数だけをリセットし、セッション合計はそのまま） */
  recordAllow(): void;
  checkCircuitBreaker(): CircuitBreakerResult;
  getCounters(): Readonly<DenialCounters>;
  reset(): void;
}

// 【補足】既定値: 3 回連続、またはセッション合計 20 回の拒否で作動する。
export const DEFAULT_DENIAL_LIMITS: Readonly<DenialLimits> = {
  maxConsecutive: 3,
  maxTotal: 20,
} as const;

export function createDenialTracker(
  limits: DenialLimits = DEFAULT_DENIAL_LIMITS,
): DenialTracker {
  const counters: DenialCounters = {
    consecutiveDenials: 0,
    totalDenials: 0,
  };

  return {
    recordDenial(): void {
      counters.consecutiveDenials++;
      counters.totalDenials++;
    },

    recordAllow(): void {
      counters.consecutiveDenials = 0;
    },

    // 【補足】連続回数の判定を先に行う（ループの方が早く検出したい症状のため）。
    checkCircuitBreaker(): CircuitBreakerResult {
      if (counters.consecutiveDenials >= limits.maxConsecutive) {
        return {
          tripped: true,
          reason: 'maxConsecutive',
          message:
            `${counters.consecutiveDenials} consecutive tool calls were denied. ` +
            `The agent may be stuck in a loop. Consider changing the permission ` +
            `mode or adding allow rules for the tools being used.`,
        };
      }

      if (counters.totalDenials >= limits.maxTotal) {
        return {
          tripped: true,
          reason: 'maxTotal',
          message:
            `${counters.totalDenials} total tool calls have been denied in this session. ` +
            `This exceeds the maximum of ${limits.maxTotal}. Consider reviewing ` +
            `your permission configuration.`,
        };
      }

      return { tripped: false };
    },

    getCounters(): Readonly<DenialCounters> {
      return { ...counters };
    },

    reset(): void {
      counters.consecutiveDenials = 0;
      counters.totalDenials = 0;
    },
  };
}
