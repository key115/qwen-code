/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * SDK control and event projection for the main session's independent Plan
 * Mode state. The legacy `set_permission_mode: plan` adapter also delegates to
 * this module so old and new wire entry points share one transition path.
 */
// メインセッションの独立した Plan Mode 状態を SDK から操作し、
// イベントとして配信する。従来の `set_permission_mode: plan`
// アダプターもここに委譲し、新旧の通信経路で同じ状態遷移を使う。
// 【補足】Plan Mode は「読み取り系ツールだけで調査し、変更は計画として提示して承認を得る」モード。
// 権限モード（default / auto-edit / yolo など）とは独立した状態として管理されている。
// 主な呼び出し元: session/permissionMode.ts、thread-manager/thread-session/handlers/modeHandlers.ts。

import { randomUUID } from 'node:crypto';
import {
  coreEvents,
  CoreEvent,
  isPlanStateBlockedByMode,
  PLAN_MODE_BLOCKED_MESSAGE,
  type Config,
  type PlanStateChangedPayload,
  type SDKPlanModeSnapshot,
} from '@qwen-code/core';

/** Return the authoritative main-session Plan Mode snapshot. */
// メインセッションが保持する正式な Plan Mode のスナップショットを返す。
// 【補足】現状は active フラグだけだが、SDK とのやり取りをオブジェクト形式にしておくことで将来の項目追加に備えている【推測】。
export function buildPlanModeSnapshot(config: Config): SDKPlanModeSnapshot {
  return { active: config.isPlanMode() };
}

/**
 * Enter or leave Plan Mode without changing the underlying permission mode.
 * Repeated requests are idempotent and still return the current snapshot.
 */
// 元の権限モードを変えずに Plan Mode を開始または終了する。
// 同じ要求を繰り返しても状態は変わらず、現在のスナップショットを返す。
// 【補足】開始時のチェック: 設定で Plan 機能が無効なら例外、現在の権限モードが Plan と両立しない
// （isPlanStateBlockedByMode）なら例外。開始時は事前承認済みプロンプトをリセットし、状態変更を通知する
// （notifyPlanStateChanged() が coreEvents の PlanStateChanged を発火し、下のブリッジ経由で SDK に届く）。
export function setSdkPlanMode(
  config: Config,
  active: boolean,
): SDKPlanModeSnapshot {
  if (active) {
    if (!config.isPlanEnabled()) {
      throw new Error('Plan mode is disabled.');
    }
    if (isPlanStateBlockedByMode(config.getPermissionMode())) {
      throw new Error(PLAN_MODE_BLOCKED_MESSAGE);
    }
    if (!config.isPlanMode()) {
      config.planStateManager.enter();
      config.resetPreApprovedPrompts?.();
      config.notifyPlanStateChanged();
    }
    return buildPlanModeSnapshot(config);
  }

  // 【補足】終了要求: Plan Mode 中のときだけ抜けて通知する。既に通常モードなら何もしない（冪等）。
  if (config.isPlanMode()) {
    config.planStateManager.exit();
    config.notifyPlanStateChanged();
  }
  return buildPlanModeSnapshot(config);
}

/**
 * Bridge every main-session Plan transition to the SDK NDJSON event stream.
 * The event carries a full replacement snapshot rather than a delta.
 */
// メインセッションでのすべての Plan 遷移を SDK の NDJSON イベントストリームに伝える。
// イベントには差分の代わりに、全体を置き換えるスナップショットを載せる。
// 【補足】戻り値は購読解除関数。セッション終了時に呼んでリスナーを外す。
// 【推測】現時点ではこのファイル以外からの呼び出しが見当たらない（grep で確認）。
export function installPlanModeEventBridge(deps: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  writeNdjson: (msg: any) => void;
  sessionId: string;
}): () => void {
  const onChanged = ({ active }: PlanStateChangedPayload): void => {
    deps.writeNdjson({
      type: 'system',
      subtype: 'plan_mode_changed',
      plan_mode: { active },
      uuid: randomUUID(),
      session_id: deps.sessionId,
    });
  };

  coreEvents.on(CoreEvent.PlanStateChanged, onChanged);
  return () => {
    coreEvents.off(CoreEvent.PlanStateChanged, onChanged);
  };
}
