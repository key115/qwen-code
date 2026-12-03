/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DAEMON_REASONING_SELECTIONS } from './types.js';

import type {
  DaemonSession,
  ReasoningSelection,
  SessionStartupConfig,
} from './types.js';

// 【補足】このファイルの役割:
// セッション作成時の「起動設定（startupConfig）」= 使うモデルサービス（modelServiceId）と
// 推論強度（reasoningEffort: none/default/low/medium/high/xhigh/max）を扱う。
// - validateStartupConfigRequest(): 送信前にリクエストの形をチェック（不正ならデーモンへ送らずに例外）
// - assertStartupConfigApplied(): デーモンが返したセッションで、要求どおりに適用されたかを確認
// 呼び出し元: daemon/DaemonClient.ts のセッション作成系メソッド
// （送信前に validate…、応答受信後に assert… を呼ぶ）。

// 【補足】'none'（推論オフ）と 'default'（プロバイダー任せ）を除いた、具体的な推論強度の一覧。
// 実際に「有効（enabled）」になったときの effort 値として妥当かの判定に使う。
const REASONING_EFFORTS = DAEMON_REASONING_SELECTIONS.filter(
  (selection) => selection !== 'none' && selection !== 'default',
);

/**
 * Pre-transport rejection of a malformed `startupConfig`. Stays a
 * `TypeError` (an argument-shape violation) while carrying the daemon's
 * stable `code`, so one `code`-based catch covers both this local
 * rejection and the daemon's `400 invalid_startup_config` response.
 * Where that daemon response carries the code depends on the transport:
 * REST puts it at `body.code`, while the ACP transports synthesize the
 * error body as `{ error, data }` with the code at `body.data.errorKind`.
 *
 * 日本語
 * 通信（transport）を行う前に、不正な `startupConfig` を拒否するための例外。
 * 引数の形の誤りなので `TypeError` のままにしつつ、デーモンと同じ安定した `code` を持たせている。
 * これにより、`code` を見る 1 つの catch で、このローカル拒否とデーモンの
 * `400 invalid_startup_config` 応答の両方を扱える。
 * デーモン応答のどこに code が入るかは transport によって異なる:
 * REST では `body.code`、ACP 系 transport ではエラー本文を `{ error, data }` として合成し、
 * code は `body.data.errorKind` に入る。
 * 【補足】`as const` を付けると code の型が string ではなくリテラル型
 * 'invalid_startup_config' になり、利用側で値による絞り込みができる。
 */
export class DaemonStartupConfigError extends TypeError {
  readonly code = 'invalid_startup_config' as const;
}

// 【補足】値が既知の推論選択肢（DAEMON_REASONING_SELECTIONS のいずれか）かを判定する型ガード。
function isSelection(value: unknown): value is ReasoningSelection {
  return (
    typeof value === 'string' &&
    (DAEMON_REASONING_SELECTIONS as readonly string[]).includes(value)
  );
}

// 【補足】セッション作成リクエストの startupConfig を送信前に検証する。
// startupConfig が無ければ何もしない。次のいずれかに当てはまれば DaemonStartupConfigError を投げる:
//   - オブジェクトでない / 配列 / modelServiceId・reasoningEffort 以外のキーがある
//   - modelServiceId が空白のみ、または 256 文字超
//   - reasoningEffort が既知の値でない
//   - 旧形式のトップレベル modelServiceId と併用している（どちらを使うか曖昧になるため）
//   - sessionScope が 'single'（【推測】単一共有セッションでは起動時設定を個別に適用できないため）
export function validateStartupConfigRequest(request: {
  startupConfig?: SessionStartupConfig;
  modelServiceId?: string;
  sessionScope?: string;
}): void {
  const config = request.startupConfig;
  if (config === undefined) return;
  if (
    config === null ||
    typeof config !== 'object' ||
    Array.isArray(config) ||
    Object.keys(config).some(
      (key) => key !== 'modelServiceId' && key !== 'reasoningEffort',
    ) ||
    typeof config.modelServiceId !== 'string' ||
    !config.modelServiceId.trim() ||
    config.modelServiceId.length > 256 ||
    (config.reasoningEffort !== undefined &&
      !isSelection(config.reasoningEffort)) ||
    request.modelServiceId !== undefined ||
    request.sessionScope === 'single'
  ) {
    throw new DaemonStartupConfigError(
      'Invalid startupConfig: provide modelServiceId (1-256 characters) and an optional valid reasoningEffort without legacy modelServiceId or single session scope.',
    );
  }
}

// 【補足】デーモンが作成（または返却）したセッションが、要求した起動設定を確実に適用したかを確認する。
// 確認できなければ Error を投げる（黙って別モデル・別推論強度で動くのを防ぐため）。チェック内容:
//   1. modelApplied が true で、startupConfigApplied に空でない modelServiceId がある
//   2. 適用された reasoningEffort が要求値と一致する
//   3. effectiveReasoning（実際に効いている推論状態）が妥当な形である
//   4. 'none' を要求したなら実際に disabled になっている
//   5. 具体的な強度（low など）を要求したなら enabled かつ effort が一致している
// 'default' を要求した場合は、どの effective 状態でも（形が妥当なら）許容する。
export function assertStartupConfigApplied(
  session: DaemonSession,
  requested: SessionStartupConfig | undefined,
): void {
  if (!requested) return;
  const applied = session.startupConfigApplied;
  const effective = applied?.effectiveReasoning;
  const effectiveValid =
    effective &&
    (effective.state === 'disabled' ||
      effective.state === 'provider-default' ||
      (effective.state === 'enabled' &&
        (effective.effort === undefined ||
          REASONING_EFFORTS.includes(effective.effort))));
  if (
    session.modelApplied !== true ||
    !applied ||
    typeof applied.modelServiceId !== 'string' ||
    !applied.modelServiceId.trim() ||
    applied.reasoningEffort !== requested.reasoningEffort ||
    ((requested.reasoningEffort !== undefined || effective !== undefined) &&
      !effectiveValid) ||
    (requested.reasoningEffort === 'none' && effective?.state !== 'disabled') ||
    (requested.reasoningEffort !== undefined &&
      requested.reasoningEffort !== 'default' &&
      requested.reasoningEffort !== 'none' &&
      (effective?.state !== 'enabled' ||
        effective.effort !== requested.reasoningEffort))
  ) {
    throw new Error(
      'The daemon did not confirm the requested session startup configuration.',
    );
  }
}
