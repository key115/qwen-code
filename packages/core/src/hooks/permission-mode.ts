/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Config が保持する承認モード（ApprovalMode）を、
// フック入力 JSON の `permission_mode` フィールドに載せる PermissionMode へ変換する。
// 呼び出し元: hookEventHandler.ts（共通フック入力の組み立て）、tools/agent/agent.ts、
// agents/background-agent-resume.ts（バックグラウンドエージェント再開時）。

import { ApprovalMode } from '../config/approval-mode.js';
import { PermissionMode } from './types.js';

/**
 * Maps an approval mode, as held by Config or persisted with a background
 * agent, to the permission mode reported in hook input. Unknown or missing
 * values map to {@link PermissionMode.Default}.
 *
 * 日本語
 * Config が保持している、またはバックグラウンドエージェントと一緒に永続化された承認モードを、
 * フック入力で報告する権限モードへ変換する。不明な値や未指定の値は
 * {@link PermissionMode.Default} に対応付ける。
 *
 * 【補足】引数が ApprovalMode 型ではなく `string | undefined` なのは、永続化データから
 * 読み戻した未検証の文字列も受け付けるため。switch の default 節が防御的なフォールバックになる。
 */
export function approvalModeToPermissionMode(
  mode: string | undefined,
): PermissionMode {
  switch (mode) {
    case ApprovalMode.PLAN:
      return PermissionMode.Plan;
    case ApprovalMode.AUTO_EDIT:
      return PermissionMode.AutoEdit;
    case ApprovalMode.AUTO:
      return PermissionMode.Auto;
    case ApprovalMode.YOLO:
      return PermissionMode.Yolo;
    default:
      return PermissionMode.Default;
  }
}
