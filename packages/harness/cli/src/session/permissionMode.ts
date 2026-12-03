/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Translates between PermissionMode/PlanStateManager and the SDK wire format used in
 * `external_metadata.permission_mode` / `available_permission_modes`.
 *
 * Core permission-mode values map directly. The legacy `plan` wire value maps
 * to independent PlanStateManager state and never reaches Config.setPermissionMode.
 */
// PermissionMode / PlanStateManager と、SDK が `external_metadata.permission_mode`
// および `available_permission_modes` に使う通信形式を相互に変換する。
// コアの権限モードはそのまま対応する。従来の通信値 `plan` は独立した
// PlanStateManager の状態に対応し、Config.setPermissionMode には渡さない。

// 【補足】このファイルの役割（上記の補足）: 「権限モード（permission mode）」は、エージェントが
// ファイル編集やコマンド実行の前にユーザー承認を求めるかどうかを決める設定
// （default=都度確認、acceptEdits=編集は自動承認、auto=自動判定、yolo/bypassPermissions=確認なし 等）。
// 「plan（計画モード）」は以前は権限モードの 1 つだったが、現在は PlanStateManager が持つ
// 独立した状態になっており、SDK の通信値としてだけ互換のために残っている。
// 主な呼び出し元:
//   - thread-manager/thread-session/handlers/modeHandlers.ts（SDK の set_permission_mode 要求）
//   - thread-manager/thread-session/handlers/initializeHandlers.ts（セッション作成時のモード指定）
//   - config/config.ts（起動時の --permission-mode が plan かの判定）
//   - packages/harness/cli/daemon-host.ts（permissionModeIdToSdk を製品側デーモンへ再公開）

import {
  ENV_RUNNING_ENV,
  isPlanStateBlockedByMode,
  PLAN_MODE_BLOCKED_MESSAGE,
  type Config,
  type PermissionMode,
} from '@qwen-code/core';
// 【補足】SDK の通信（wire）上で使う権限モード名の型。内部の PermissionMode とは別の語彙。
export type SdkPermissionMode =
  | 'default'
  | 'acceptEdits'
  | 'plan'
  | 'bypassPermissions'
  | 'dontAsk'
  | 'auto';
import { setSdkPlanMode } from '../utils/planModeControlProtocol.js';

/** Wire values that correspond to a real `PermissionMode`. */
// 実際の `PermissionMode` に対応する通信上の値。
const CORE_SDK_MODES = new Set<string>([
  'default',
  'acceptEdits',
  'bypassPermissions',
  'dontAsk',
  'auto',
]);

/**
 * Values accepted on the SDK wire.
 *
 * Deliberately not the internal `PermissionMode` union. `bypassPermissions` is
 * what SDK clients have always sent and what they still send; internally that
 * mode is now called `yolo`. The two vocabularies are related by the table below
 * and nothing else — casting one to the other would compile and be wrong.
 *
 * `plan` remains a compatibility value even though it is represented internally
 * by PlanStateManager rather than PermissionMode.
 */
// SDK の通信で受け付ける値。
// 内部の `PermissionMode` 共用体とは区別する。
// SDK クライアントが以前から送っている `bypassPermissions` は、
// 現在の内部名では `yolo` に当たる。両者の対応は下表で
// のみ定義する。直接キャストすればコンパイルは通っても値を誤る。
// `plan` は内部では PermissionMode から独立した PlanStateManager で
// 表現するが、互換性のため通信値として引き続き受け付ける。
const SDK_WIRE_MODES = new Set<string>([...CORE_SDK_MODES, 'plan']);

/** The one mode whose wire name differs from its internal name. */
// 通信上の名前が内部名と異なる唯一のモード。
const WIRE_TO_INTERNAL: Readonly<Record<string, PermissionMode>> = {
  bypassPermissions: 'yolo',
};
// 【補足】上の表の逆引き（内部名 → 通信名）。
const INTERNAL_TO_WIRE: Readonly<Record<string, SdkPermissionMode>> = {
  yolo: 'bypassPermissions',
};

/**
 * Maps an internal permission-mode id (the vocabulary ACP advertises) to the
 * SDK wire format string. Returns undefined for ids outside both vocabularies,
 * leaving validation to the caller that owns the error surface.
 */
// 内部の権限モード ID（ACP が公開する名前）を SDK の通信形式の
// 文字列に変換する。どちらの体系にもない ID には undefined を
// 返し、エラーを表示する呼び出し側に検証を委ねる。
export function permissionModeIdToSdk(
  modeId: string,
): SdkPermissionMode | undefined {
  // 【補足】名前が異なるもの（yolo）だけ変換し、他は同名のまま CORE_SDK_MODES で検査する。
  // 'plan' は CORE_SDK_MODES に含まれないので undefined になる。
  const wire = INTERNAL_TO_WIRE[modeId] ?? modeId;
  return CORE_SDK_MODES.has(wire) ? (wire as SdkPermissionMode) : undefined;
}

/**
 * Maps a PermissionMode to the SDK wire format string.
 * Falls back to 'default' for modes not supported over the wire.
 */
// PermissionMode を SDK の通信形式の文字列に変換する。
// 通信で未対応のモードには 'default' を使う。
export function permissionModeToSdk(mode: PermissionMode): SdkPermissionMode {
  return permissionModeIdToSdk(mode) ?? 'default';
}

/**
 * Maps a remote/SDK permission mode string back to a PermissionMode value.
 * Returns undefined for unrecognized values.
 */
// リモートまたは SDK の権限モード文字列を PermissionMode の値に戻す。
// 認識できない値には undefined を返す。
export function mapSdkPermissionMode(
  value: unknown,
): PermissionMode | undefined {
  if (typeof value !== 'string') return undefined;
  if (!CORE_SDK_MODES.has(value)) return undefined;
  return WIRE_TO_INTERNAL[value] ?? (value as PermissionMode);
}

/** Parse a compatibility value from the SDK wire, including `plan`. */
// `plan` を含む SDK の通信上の互換値を解析する。
export function parseSdkPermissionMode(
  value: unknown,
): SdkPermissionMode | undefined {
  if (typeof value !== 'string') return undefined;
  return SDK_WIRE_MODES.has(value) ? (value as SdkPermissionMode) : undefined;
}

/**
 * Whether raw user input (--permission-mode, settings, agent frontmatter) asks
 * for plan. Plan is not a permission mode — it is an independent work state
 * owned by PlanStateManager — but users write it in the same field, so the
 * request has to be recognised here and routed to the plan domain.
 */
// ユーザーの入力（--permission-mode、設定、エージェントの
// フロントマター）が plan を要求しているかを判定する。plan は
// PlanStateManager が管理する独立した作業状態だが、ユーザーは権限モードと
// 同じフィールドに書くため、ここで識別して計画状態の処理に渡す。
export function isPlanModeRequest(value: string | undefined): boolean {
  if (!value) return false;
  // 【補足】大文字小文字や記号を無視して比較する（例: "Plan"、"plan " も plan とみなす）。
  return value.toLowerCase().replace(/[^a-z0-9]/g, '') === 'plan';
}

/** Return the current SDK-visible mode, projecting independent plan state. */
// 独立した計画状態も考慮して、SDK に公開する現在のモードを返す。
export function getSdkPermissionMode(config: Config): SdkPermissionMode {
  return config.planStateManager?.isActive === true
    ? 'plan'
    : permissionModeToSdk(config.getPermissionMode());
}

/**
 * Apply an SDK wire mode to the internal permission-mode/plan-state model.
 *
 * Returns the core permission mode when one was applied. `plan` returns
 * undefined because entering plan does not change Config.permissionMode.
 */
// SDK の通信上のモードを内部の権限モードと計画状態に反映する。
// コアの権限モードを適用した場合はその値を返す。`plan` への移行では
// Config.permissionMode が変わらないため undefined を返す。
export function applySdkPermissionMode(
  config: Config,
  mode: SdkPermissionMode,
): PermissionMode | undefined {
  if (mode === 'plan') {
    setSdkPlanMode(config, true);
    return undefined;
  }

  const permissionMode = mapSdkPermissionMode(mode);
  if (permissionMode === undefined) {
    throw new Error(`unknown permission_mode: ${mode}`);
  }

  // Validate and apply the core mode before leaving plan. setPermissionMode
  // may reject privileged modes; keeping plan active until it succeeds avoids
  // a half-applied transition on failure.
  // 計画状態を終了する前にコアのモードを検証して適用する。
  // setPermissionMode が特権モードを拒否し得るので、成功するまで計画状態を維持し、
  // 移行が中途半端に終わるのを防ぐ。
  // 【補足】setPermissionMode が例外を投げればここで処理が終わり、計画状態はそのまま残る。
  const wasPlanActive = config.planStateManager?.isActive === true;
  config.setPermissionMode(permissionMode, { trigger: 'remote' });
  if (wasPlanActive && config.planStateManager.isActive) {
    setSdkPlanMode(config, false);
  }
  return permissionMode;
}

/**
 * Apply a permission-only transition for the new independent Plan contract.
 * Legacy callers must continue to use applySdkPermissionMode().
 */
// 計画状態を独立させた新しい仕様に従い、権限だけを切り替える。
// 従来の呼び出し元は引き続き applySdkPermissionMode() を使う。
// 【補足】applySdkPermissionMode() との違い: 'plan' は受け付けず（mapSdkPermissionMode が
// undefined を返すため例外）、計画状態も解除しない。計画中に計画と両立しないモード
// （isPlanStateBlockedByMode が true）へ切り替えようとした場合は拒否する。
// 呼び出し元: modeHandlers.ts（独立した Plan 仕様に対応したクライアントの場合）。
export function applyIndependentPermissionMode(
  config: Config,
  mode: SdkPermissionMode,
): PermissionMode {
  const permissionMode = mapSdkPermissionMode(mode);
  if (permissionMode === undefined) {
    throw new Error(`unknown permission_mode: ${mode}`);
  }
  if (
    config.planStateManager.isActive &&
    isPlanStateBlockedByMode(permissionMode)
  ) {
    throw new Error(PLAN_MODE_BLOCKED_MESSAGE);
  }
  config.setPermissionMode(permissionMode, { trigger: 'remote' });
  return permissionMode;
}

/** Enter or exit independent Plan state without changing Permission. */
// 権限を変えずに、独立した計画状態の開始と終了を切り替える。
export function applyIndependentPlanMode(
  config: Config,
  active: boolean,
): void {
  setSdkPlanMode(config, active);
}

/**
 * Validate a creation-time Permission + Plan pair before applying either
 * field, so invalid combinations do not leave a half-applied state.
 */
// 作成時は権限と計画の組み合わせを検証してから両方を適用し、
// 不正な組み合わせで片方だけが反映されるのを防ぐ。
export function applyIndependentSessionMode(
  config: Config,
  input: { permissionMode?: unknown; planMode?: unknown },
): void {
  // 【補足】処理は 3 段階: (1) 各入力の形式を検証 → (2) 変更後の組み合わせ（未指定は現在値）を
  // 検証（計画が無効化されていないか、計画と両立しない権限モードでないか）→ (3) 両方を適用。
  // すべての検証を適用前に済ませることで、例外時に何も変わっていない状態を保証する。
  // 呼び出し元: initializeHandlers.ts（セッション初期化時）。
  const hasPermissionMode = input.permissionMode !== undefined;
  const hasPlanMode = input.planMode !== undefined;
  let permissionMode: PermissionMode | undefined;
  let planMode: boolean | undefined;

  if (hasPermissionMode) {
    permissionMode = mapSdkPermissionMode(input.permissionMode);
    if (permissionMode === undefined) {
      throw new Error(`unknown permission_mode: ${String(input.permissionMode)}`);
    }
  }
  if (hasPlanMode) {
    if (typeof input.planMode !== 'boolean') {
      throw new Error('planMode must be a boolean');
    }
    planMode = input.planMode;
  }

  const targetPermissionMode = permissionMode ?? config.getPermissionMode();
  const targetPlanMode = planMode ?? config.planStateManager.isActive;
  if (targetPlanMode) {
    if (!config.isPlanEnabled()) {
      throw new Error('Plan mode is disabled.');
    }
    if (isPlanStateBlockedByMode(targetPermissionMode)) {
      throw new Error(PLAN_MODE_BLOCKED_MESSAGE);
    }
  }

  if (permissionMode !== undefined) {
    config.setPermissionMode(permissionMode, { trigger: 'remote' });
  }
  if (planMode !== undefined) {
    applyIndependentPlanMode(config, planMode);
  }
}

/**
 * Compute the set of permission modes a remote/SDK client may present.
 * This intentionally mirrors the safe user-addressable modes:
 *   default → acceptEdits → auto.
 * In cloud, `bypassPermissions` is additionally advertised before auto.
 *
 * `plan` is deliberately not advertised as a permission mode, but remains
 * accepted on inbound SDK control requests for compatibility.
 */
// リモートまたは SDK のクライアントが表示できる権限モードを求める。
// ユーザーが安全に選択できるモードを default → acceptEdits
// → auto の順に並べる。
// クラウドでは auto の前に `bypassPermissions` も公開する。
// `plan` は権限モードとして公開しないが、互換性のため、
// SDK からの制御要求では引き続き受け付ける。
// 【注意: 実装との差異】上の英語コメントは「クラウドでは auto の前に bypassPermissions を追加」と
// 読めるが、実装では bypassPermissions を一覧の先頭（default より前）に入れている。
// 結果の順序は cloud なら bypassPermissions → default → acceptEdits → auto となる。
// 環境変数 ENV_RUNNING_ENV の値が 'cloud' かどうかで判定している。
export function computeAvailablePermissionModes(
  config?: Config,
): SdkPermissionMode[] {
  const modes: SdkPermissionMode[] = [];
  if (process.env[ENV_RUNNING_ENV] === 'cloud') {
    modes.push('bypassPermissions');
  }
  modes.push('default');
  modes.push('acceptEdits');
  modes.push('auto');
  // `config` retained for parity with future gating; plan is an independent
  // state, so it is excluded from the selectable permission-mode list.
  // 将来の条件判定に備えて `config` を残す。
  // 計画は独立した状態なので、選択可能な権限モードの一覧からは除外する。
  void config;
  return modes;
}

/**
 * Parse an over-the-wire array of permission mode strings. Drops non-string
 * entries and values outside the SDK set. Returns undefined for non-arrays.
 */
// 通信で受け取った権限モード文字列の配列を解析する。
// 文字列以外や SDK が扱わない値は除き、配列以外には undefined を返す。
export function parseSdkPermissionModeArray(
  value: unknown,
): SdkPermissionMode[] | undefined {
  if (!Array.isArray(value)) return undefined;
  // 【補足】こちらは SDK_WIRE_MODES（'plan' を含む）で判定する点が CORE_SDK_MODES と異なる。
  const out: SdkPermissionMode[] = [];
  for (const entry of value) {
    if (typeof entry === 'string' && SDK_WIRE_MODES.has(entry)) {
      out.push(entry as SdkPermissionMode);
    }
  }
  return out;
}
