/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The rule set and trusted directories the attachment channel matches paths
 * against.
 *
 * An `@` reference reads a file without being a tool call — there is no
 * toolUseId and nothing to prompt about — so the generators consult the rules
 * directly instead of `checkPermission`. The context they consult comes from
 * here: an explicit snapshot wins when the caller pins one, otherwise it is
 * derived live from the permission module, because rules change inside a
 * session (session grants, remembered approvals) and a stale snapshot would
 * miss the change.
 *
 * 日本語
 * 添付チャネル（attachment channel）がパスを照合する際に使うルールセットと信頼済みディレクトリ。
 *
 * `@` 参照はツール呼び出しを経ずにファイルを読む。toolUseId も無く、ユーザーへ確認を求める
 * 対象もないため、ジェネレーターは `checkPermission` ではなくルールを直接参照する。
 * その参照先のコンテキストをここで作る。呼び出し側が明示的なスナップショットを固定していれば
 * それを優先し、なければ権限モジュールからその場で導出する。セッション中にルールは変化する
 * （セッション内の許可や「記憶された承認」など）ため、古いスナップショットだと変更を取りこぼすからだ。
 */

// 【補足】このファイルの役割: 添付生成時（@ファイル参照、メモリファイル読み込み等）のパス権限判定用
// コンテキスト（PathPermissionContext）を組み立てる小さなヘルパー。
// 主な呼び出し元: attachments/generators/file-generators.ts, attachments/generators/memory-generators.ts,
// compression-v2/post-compact-finalize.ts の pathPermissionContextOf() 呼び出し。

import type { PathPermissionContext } from '../tools/tool-checkers/checker-reasons.js';
import type { SessionPermissionManager as PermissionManager } from '../permissions/manager/session-permission-manager.js';

/** What an attachment context offers the guard. （添付コンテキストがパスガードに提供する情報） */
export interface PathPermissionSource {
  permissionPaths?: PathPermissionContext;
  permission?: PermissionManager;
}

// 【補足】PathPermissionContext を返す。どちらの情報源も無ければ undefined（＝判定材料なし）。
// 手順:
// 1. ctx.permissionPaths（固定スナップショット）があればそれを使う（`??` は null/undefined のときだけ右辺を評価）
// 2. 無ければ SessionPermissionManager から現在の rules / additionalDirectories を取得
// 3. 管理者が配布する管理ルール（managed rules）があれば globalRules として上乗せする
//    （スナップショット固定時でも managed rules は常に最新を反映する点に注意）
export function pathPermissionContextOf(
  ctx: PathPermissionSource,
): PathPermissionContext | undefined {
  const permission = ctx.permission;
  const local =
    ctx.permissionPaths ??
    (permission
      ? {
          rules: permission.getRules(),
          additionalDirectories: permission.getAdditionalDirectories(),
        }
      : undefined);
  if (!local) return undefined;
  const managedRules = permission?.getManagedRules();
  return managedRules
    ? {
        ...local,
        globalRules: managedRules,
      }
    : local;
}
