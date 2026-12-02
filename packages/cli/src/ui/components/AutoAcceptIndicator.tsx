/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Text } from 'ink';
import { theme } from '../semantic-colors.js';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { t } from '../../i18n/index.js';
import { getApprovalModeIndicatorColor } from './approvalModeVisuals.js';

// 【補足】このファイルの役割: 入力欄付近に現在の承認モード（ApprovalMode）を色付きテキストで表示する。
// 承認モードはツール実行前にユーザー確認を求めるかを決める権限設定で、
// PLAN（計画のみ・変更しない）/ AUTO_EDIT（ファイル編集は自動承認）/ AUTO / YOLO（全自動承認）/
// DEFAULT（毎回確認）がある。Shift+Tab（Windows では Tab）で切り替えられることも併記する。
// 主な呼び出し元: components/Footer.tsx、components/agent-view/AgentFooter.tsx。
// （モード切り替えのキー処理自体は hooks/useAutoAcceptIndicator.ts 側にあり、このファイルは表示のみ。）

interface AutoAcceptIndicatorProps {
  approvalMode: ApprovalMode;
}

export const AutoAcceptIndicator: React.FC<AutoAcceptIndicatorProps> = ({
  approvalMode,
}) => {
  // 【補足】モードごとの色は approvalModeVisuals.ts に集約。色が無いモードでは `??` で空文字にする
  // （`??` は null/undefined のときだけ右辺を使う演算子。Java の Objects.requireNonNullElse に近い）。
  const textColor = getApprovalModeIndicatorColor(approvalMode) ?? '';
  let textContent = '';
  let subText = '';

  // 【補足】Windows の一部端末では Shift+Tab を区別して受け取れないため、案内文を Tab に変えている【推測】。
  const cycleText =
    process.platform === 'win32'
      ? ` ${t('(tab to cycle)')}`
      : ` ${t('(shift + tab to cycle)')}`;

  switch (approvalMode) {
    case ApprovalMode.PLAN:
      textContent = t('plan mode');
      subText = cycleText;
      break;
    case ApprovalMode.AUTO_EDIT:
      textContent = t('auto-accept edits');
      subText = cycleText;
      break;
    case ApprovalMode.AUTO:
      textContent = t('Auto mode');
      subText = cycleText;
      break;
    case ApprovalMode.YOLO:
      textContent = t('YOLO mode');
      subText = cycleText;
      break;
    case ApprovalMode.DEFAULT:
      textContent = `⏸ ${t('Ask permissions')}`;
      subText = cycleText;
      break;
    default:
      break;
  }

  return (
    <Text color={textColor}>
      {textContent}
      {subText && <Text color={theme.text.secondary}>{subText}</Text>}
    </Text>
  );
};
