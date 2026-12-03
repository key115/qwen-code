/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted Harness の統合テスト用ドライバーが共有する小さなヘルパー。
// ランタイムブローカーの `:release-mount`（ワークスペースのマウント解放）への応答が「正当なもの」かを判定する。
// 主な利用元: hosted-process-crash-driver.ts / hosted-cancellation-driver.ts /
// hosted-shell-output-driver.ts / hosted-broker-reply-loss-driver.ts の中継プロキシ。

/**
 * #13800: the answers a recovery-blocked turn's mount handback may
 * legitimately meet on `:release-mount`. The busy refusal is a turn whose
 * own operation still reads active, which the owed handback retries; the
 * rest are final — the Runtime Session was already evicted, a later
 * acquire superseded the claim, a lifecycle drain frees the mount itself,
 * or a capture never proved its writer stopped.
 *
 * A proxy forwards these with their real status: flattened to 200, a
 * refusal reads as an unconfirmed release, which the daemon re-sends.
 *
 * 日本語
 * #13800: 復旧ブロック中（recovery-blocked）のターンが行うマウント返却（mount handback）が
 * `:release-mount` で受け取ってよい正当な応答の一覧。busy による拒否は、そのターン自身の操作が
 * まだ active と読まれている状態で、返却義務のある handback が再試行する。それ以外は最終的な応答で、
 * Runtime Session がすでに退避（evict）済み、後続の acquire が占有権（claim）を奪った、
 * ライフサイクルのドレイン（drain）がマウント自体を解放する、あるいはキャプチャが書き込み側
 * （writer）の停止を証明できなかった、のいずれかである。
 *
 * プロキシはこれらを実際のステータスのまま転送する。200 に平坦化してしまうと、拒否が
 * 「未確認の解放」と読まれ、デーモンが再送してしまう。
 *
 * 【補足】テスト用プロキシ（hosted-process-crash-driver.ts、hosted-cancellation-driver.ts など）が
 * `:release-mount` への応答を検査するときに使う判定関数。true なら想定内の応答として扱う。
 * - 200: 正常に解放できた。
 * - 503 + runtime_reconciliation_required: ランタイムの整合（reconciliation）待ち。
 * - 409 + 上記 4 種のコード: busy（再試行される）か、最終的に解放不要となったケース。
 * code の型が unknown なのは、JSON をパースした任意の値をそのまま受け取るため（Java の Object に近いが、
 * 比較以外の操作には型の絞り込みが必要）。
 */
export function isLegitimateMountRelease(
  status: number,
  code: unknown,
): boolean {
  if (status === 200) return true;
  if (status === 503) return code === 'runtime_reconciliation_required';
  return (
    status === 409 &&
    (code === 'runtime_session_busy' ||
      code === 'runtime_session_conflict' ||
      code === 'runtime_admission_closed' ||
      code === 'workspace_writer_unproven')
  );
}
