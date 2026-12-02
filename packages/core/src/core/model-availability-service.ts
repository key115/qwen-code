/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Per-model health ledger ported from the Qoder preview `availability` module
 * (Option B capability port). It remembers, across requests within a session,
 * which models recently failed so the fallback chain can skip an exhausted
 * model instead of re-trying it on every request. Pure state machine: no I/O,
 * no zod, no external dependencies.
 *
 * 日本語
 * Qoder プレビューの `availability` モジュールから移植した（Option B の機能移植）、モデルごとの
 * 健全性台帳（ledger）。セッション内のリクエストをまたいで、どのモデルが最近失敗したかを
 * 記憶し、フォールバックチェーンが枯渇したモデルを毎回再試行せずにスキップできるようにする。
 * 純粋な状態機械: I/O なし、zod なし、外部依存なし。
 */

// 【補足】このファイルの役割: 上記のとおり、モデル（またはフォールバック経路キー）ごとの
// 利用可否状態を保持する。インスタンスは packages/core/src/config/config.ts で遅延生成され
// （`this.modelAvailabilityService ??= new ModelAvailabilityService()`）、
// packages/core/src/core/llm-chat.ts がターン開始時に beginTurn()、フォールバック時に
// markRetryOncePerTurn() / consumeStickyAttempt() を呼ぶ。
// 状態は 2 種類:
//   - terminal: クォータ超過・容量不足など、セッション中は回復しない前提の失敗
//   - sticky_retry: 「1 ターンにつき 1 回だけ再試行してよい」状態。consumed=true になると
//     そのターン中は利用不可、次のターンで consumed=false に戻る。

export type ModelId = string;

type TerminalUnavailabilityReason = 'quota' | 'capacity';
export type TurnUnavailabilityReason = 'retry_once_per_turn';

export type UnavailabilityReason =
  | TerminalUnavailabilityReason
  | TurnUnavailabilityReason
  | 'unknown';

// 【補足】判別可能ユニオン（discriminated union）。status の値で型が絞り込まれ、
// 'sticky_retry' のときだけ consumed プロパティにアクセスできる。Java の sealed interface +
// record の組み合わせに近い。
type HealthState =
  | { status: 'terminal'; reason: TerminalUnavailabilityReason }
  | {
      status: 'sticky_retry';
      reason: TurnUnavailabilityReason;
      consumed: boolean;
    };

export interface ModelAvailabilitySnapshot {
  available: boolean;
  reason?: UnavailabilityReason;
}

export class ModelAvailabilityService {
  private readonly health = new Map<ModelId, HealthState>();
  private lastTurnKey: string | undefined;

  /**
   * Turn-aware reset for hosts without an explicit turn-boundary hook: when the
   * turn key (main uses the user prompt id) changes, re-probe sticky models
   * once. Same-key calls are no-ops, so repeated requests within one turn keep
   * their consumed state.
   *
   * 日本語
   * 明示的なターン境界フックを持たないホスト向けの、ターンを意識したリセット: ターンキー
   * （main ではユーザープロンプト ID を使う）が変わったら、sticky なモデルを 1 回だけ再探査
   * できるようにする。同じキーでの呼び出しは何もしないので、1 ターン内の繰り返しリクエストは
   * consumed 状態を保持する。
   */
  beginTurn(turnKey: string) {
    if (this.lastTurnKey !== turnKey) {
      this.lastTurnKey = turnKey;
      this.resetTurn();
    }
  }

  // 【補足】モデルを恒久的に利用不可（セッション中）とする。markHealthy で解除できる。
  markTerminal(model: ModelId, reason: TerminalUnavailabilityReason) {
    this.setState(model, {
      status: 'terminal',
      reason,
    });
  }

  markHealthy(model: ModelId) {
    this.clearState(model);
  }

  // 【補足】モデルを「ターンにつき 1 回だけ再試行可」の状態にする。
  markRetryOncePerTurn(model: ModelId) {
    const currentState = this.health.get(model);
    // Do not override a terminal failure with a transient one.
    // 恒久的な失敗を一時的な失敗で上書きしない。
    if (currentState?.status === 'terminal') {
      return;
    }

    // Only reset consumption if we are not already in the sticky_retry state.
    // This prevents infinite loops if the model fails repeatedly in the same
    // turn.
    // 既に sticky_retry 状態でない場合に限り消費状態をリセットする。
    // これにより、同じターン内でモデルが繰り返し失敗したときの無限ループを防ぐ。
    let consumed = false;
    if (currentState?.status === 'sticky_retry') {
      consumed = currentState.consumed;
    }

    this.setState(model, {
      status: 'sticky_retry',
      reason: 'retry_once_per_turn',
      consumed,
    });
  }

  // 【補足】このターンの 1 回分の再試行を使い切ったことを記録する（sticky_retry のときのみ）。
  consumeStickyAttempt(model: ModelId) {
    const state = this.health.get(model);
    if (state?.status === 'sticky_retry') {
      this.setState(model, { ...state, consumed: true });
    }
  }

  // 【補足】現在の利用可否を返す。記録なし → 利用可、terminal → 利用不可、
  // sticky_retry かつ consumed → 利用不可、sticky_retry かつ未消費 → 利用可（1 回試せる）。
  snapshot(model: ModelId): ModelAvailabilitySnapshot {
    const state = this.health.get(model);

    if (!state) {
      return { available: true };
    }

    if (state.status === 'terminal') {
      return { available: false, reason: state.reason };
    }

    if (state.status === 'sticky_retry' && state.consumed) {
      return { available: false, reason: state.reason };
    }

    return { available: true };
  }

  // 【補足】全 sticky_retry モデルの consumed を false に戻す（terminal はそのまま）。
  resetTurn() {
    for (const [model, state] of this.health.entries()) {
      if (state.status === 'sticky_retry') {
        this.setState(model, { ...state, consumed: false });
      }
    }
  }

  private setState(model: ModelId, nextState: HealthState) {
    this.health.set(model, nextState);
  }

  private clearState(model: ModelId) {
    this.health.delete(model);
  }
}
