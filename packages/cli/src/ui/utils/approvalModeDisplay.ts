/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 承認モード（ApprovalMode。ツール実行時にユーザー確認をどこまで
// 求めるかの設定）を、UI 表示用の名前・説明文に変換する。文字列は i18n の t() で翻訳される。
// 主な呼び出し元: packages/cli/src/ui/components/ApprovalModeDialog.tsx（モード選択ダイアログ）、
// packages/cli/src/ui/commands/approvalModeCommand.ts（/approval-mode コマンド）、
// packages/cli/src/ui/opentui/opentui-footer.tsx・dialogs-modes.tsx（OpenTUI 版の表示）。
import { ApprovalMode } from '@qwen-code/qwen-code-core';
import { t } from '../../i18n/index.js';

// 【補足】モードの短い表示名を返す。PLAN=計画のみ、DEFAULT=都度確認、AUTO_EDIT=編集のみ自動承認、
// AUTO=分類器で安全なものを自動承認、YOLO=すべて自動承認。
// default 節は列挙値が将来増えた場合の保険で、モードの値（文字列）をそのまま返す。
export function formatApprovalModeName(mode: ApprovalMode): string {
  switch (mode) {
    case ApprovalMode.PLAN:
      return t('plan mode');
    case ApprovalMode.DEFAULT:
      return t('Ask permissions');
    case ApprovalMode.AUTO_EDIT:
      return t('auto-accept edits');
    case ApprovalMode.AUTO:
      return t('Auto mode');
    case ApprovalMode.YOLO:
      return t('YOLO mode');
    default:
      return mode;
  }
}

// 【補足】モードの説明文（そのモードで何が自動承認されるか）を返す。
export function formatApprovalModeDescription(mode: ApprovalMode): string {
  switch (mode) {
    case ApprovalMode.PLAN:
      return t('Analyze only, do not modify files or execute commands');
    case ApprovalMode.DEFAULT:
      return t('Require approval for file edits or shell commands');
    case ApprovalMode.AUTO_EDIT:
      return t('Automatically approve file edits');
    case ApprovalMode.AUTO:
      return t('Use classifier to automatically approve safe tool calls');
    case ApprovalMode.YOLO:
      return t('Automatically approve all tools');
    default:
      return mode;
  }
}
