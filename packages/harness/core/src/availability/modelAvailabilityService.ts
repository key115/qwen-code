/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデルごとの「利用可否（健康状態）」を記録し、候補リストから
// 最初に使えるモデルを選ぶためのサービス（gemini-cli 由来のフォールバック機構）。
// config/config.ts が 1 インスタンスを保持し（getModelAvailabilityService()）、ターン開始時に
// Config.resetTurn() から resetTurn() が呼ばれる。ポリシーの型は同じディレクトリの modelPolicy.ts。
// 状態は 2 種類:
// - terminal: クォータ超過・容量不足など、セッション中は回復しない失敗（以後スキップ）
// - sticky_retry: 「1 ターンにつき 1 回だけ再試行可」。消費済み（consumed）ならそのターンはスキップ
// 【推測】harness 内では markTerminal() などの書き込み側を呼ぶ本番コードは見当たらず、現状はほぼ休眠している。
export type ModelId = string;

type TerminalUnavailabilityReason = 'quota' | 'capacity';
export type TurnUnavailabilityReason = 'retry_once_per_turn';

export type UnavailabilityReason =
  | TerminalUnavailabilityReason
  | TurnUnavailabilityReason
  | 'unknown';

export type ModelHealthStatus = 'terminal' | 'sticky_retry';

// 【補足】status を判別子にした判別共用体。status ごとに持てるフィールドが異なり、
// `state.status === 'sticky_retry'` と比較した後は consumed に型安全にアクセスできる。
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

export interface ModelSelectionResult {
  selectedModel: ModelId | null;
  attempts?: number;
  skipped: Array<{
    model: ModelId;
    reason: UnavailabilityReason;
  }>;
}

// 【補足】健康状態はモデル ID → HealthState の Map でメモリ上にのみ保持する（永続化しない）。
// エントリが無いモデルは「健康（利用可能）」とみなす。
export class ModelAvailabilityService {
  private readonly health = new Map<ModelId, HealthState>();

  markTerminal(model: ModelId, reason: TerminalUnavailabilityReason) {
    this.setState(model, {
      status: 'terminal',
      reason,
    });
  }

  markHealthy(model: ModelId) {
    this.clearState(model);
  }

  markRetryOncePerTurn(model: ModelId) {
    const currentState = this.health.get(model);
    // Do not override a terminal failure with a transient one.
    // 回復不能な失敗（terminal）を、一時的な失敗で上書きしない。
    if (currentState?.status === 'terminal') {
      return;
    }

    // Only reset consumption if we are not already in the sticky_retry state.
    // This prevents infinite loops if the model fails repeatedly in the same turn.
    // まだ sticky_retry 状態でない場合に限り、消費フラグをリセットする。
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

  consumeStickyAttempt(model: ModelId) {
    const state = this.health.get(model);
    if (state?.status === 'sticky_retry') {
      this.setState(model, { ...state, consumed: true });
    }
  }

  // 【補足】現在の利用可否を返す。terminal は常に不可、sticky_retry は今ターンの試行を消費済みなら不可。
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

  // 【補足】優先順に並んだ候補から最初に利用可能なモデルを返す。スキップしたモデルとその理由も返す。
  // 全滅なら selectedModel は null。
  selectFirstAvailable(models: ModelId[]): ModelSelectionResult {
    const skipped: ModelSelectionResult['skipped'] = [];

    for (const model of models) {
      const snapshot = this.snapshot(model);
      if (snapshot.available) {
        const state = this.health.get(model);
        // A sticky model is being attempted, so note that.
        // sticky（1 ターン 1 回再試行）状態のモデルを試すことになるので、その旨（attempts=1）を記録する。
        const attempts = state?.status === 'sticky_retry' ? 1 : undefined;
        return { selectedModel: model, skipped, attempts };
      } else {
        skipped.push({ model, reason: snapshot.reason ?? 'unknown' });
      }
    }
    return { selectedModel: null, skipped };
  }

  // 【補足】新しいターンの開始時に呼ばれ、sticky_retry の消費フラグを戻して再び 1 回試せるようにする。
  resetTurn() {
    for (const [model, state] of this.health.entries()) {
      if (state.status === 'sticky_retry') {
        this.setState(model, { ...state, consumed: false });
      }
    }
  }

  reset() {
    this.health.clear();
  }

  private setState(model: ModelId, nextState: HealthState) {
    this.health.set(model, nextState);
  }

  private clearState(model: ModelId) {
    this.health.delete(model);
  }
}
