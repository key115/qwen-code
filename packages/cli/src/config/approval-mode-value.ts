/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ApprovalMode,
  APPROVAL_MODES,
} from '@qwen-code/qwen-code-core/config/approval-mode.js';

function formatApprovalModeError(value: string): Error {
  return new Error(
    `Invalid approval mode: ${value}. Valid values are: ${APPROVAL_MODES.join(
      ', ',
    )}`,
  );
}

/**
 * Normalizes an approval-mode spelling exactly the way boot accepts it:
 * trimmed, lowercased, with the legacy `auto_edit`/`autoedit` aliases mapped
 * to AUTO_EDIT. Throws for values boot would reject. Shared with the ACP
 * daemon's reload convergence and the Managed compatibility evaluation, so both
 * agree with boot for every accepted spelling.
 *
 * 日本語
 * 起動時と同じ規則で承認モードの表記をそろえる。
 * 前後の空白を取り、小文字に変え、旧来の `auto_edit` と `autoedit` は AUTO_EDIT に対応付ける。
 * 起動時に拒否する値には例外を送出する。ACP デーモンで再読み込み後の状態をそろえる処理と Managed の互換性検査もこの関数を使い、起動時に受け入れる表記と一致させる。
 */
export function parseApprovalModeValue(value: string): ApprovalMode {
  const normalized = value.trim().toLowerCase();
  const canonical =
    normalized === 'auto_edit' || normalized === 'autoedit'
      ? ApprovalMode.AUTO_EDIT
      : normalized;
  const approvalMode = APPROVAL_MODES.find((mode) => mode === canonical);
  if (approvalMode === undefined) {
    throw formatApprovalModeError(value);
  }
  return approvalMode;
}
