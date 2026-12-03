/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「セッションがデーモン上に存在しない」ことを示す HTTP ステータスの判定。
// DaemonSessionProvider.tsx の接続状態更新（ハートビートやイベントストリームのエラー処理）から使われ、
// UI はこの判定結果で「セッションが見つかりません」という空状態（empty state）を表示する。
// 【補足】`as const` により配列は readonly [404, 410] というリテラル型のタプルになる
// （Java の final 配列より強く、要素の値まで型として固定される）。
export const MISSING_SESSION_HTTP_STATUSES = [404, 410] as const;

const MISSING_SESSION_HTTP_STATUS_SET = new Set<number>(
  MISSING_SESSION_HTTP_STATUSES,
);

// 【補足】404（Not Found）/ 410（Gone）ならセッション消失とみなす。undefined は false。
export function isMissingSessionHttpStatus(
  status: number | undefined,
): boolean {
  return status !== undefined && MISSING_SESSION_HTTP_STATUS_SET.has(status);
}

/**
 * Preserve 404/410 after heartbeat detects a missing session so a later
 * status-less transport retry cannot hide the missing-session empty state.
 *
 * 日本語
 * ハートビートでセッション消失を検出した後は 404/410 を保持し続ける。こうすることで、
 * 後続のステータスを伴わないトランスポート再試行（ネットワークエラー等）が、
 * 「セッションが存在しない」空状態の表示を上書きして隠してしまうのを防ぐ。
 * 【補足】つまり current が 404/410 で next がそれ以外（undefined や 5xx 等）なら current を返す。
 * DaemonSessionProvider.tsx の接続エラー状態更新（errorStatus の算出）から呼ばれる。
 */
export function resolveConnectionErrorStatus(
  nextStatus: number | undefined,
  currentStatus: number | undefined,
): number | undefined {
  if (
    isMissingSessionHttpStatus(currentStatus) &&
    !isMissingSessionHttpStatus(nextStatus)
  ) {
    return currentStatus;
  }
  return nextStatus;
}
