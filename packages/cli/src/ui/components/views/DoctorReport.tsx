/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /doctor コマンド（ui/commands/doctorCommand.ts）の診断結果
// （履歴アイテム type 'doctor'）を枠付きのレポートとして描画する Ink コンポーネント。
// - components/HistoryItemDisplay.tsx から checks（各診断項目）と summary（pass/warn/fail 件数）を受け取る。
// - 診断項目をカテゴリごとにまとめ、状態アイコン（✓ / ⚠ / ✗）・項目名・メッセージ・詳細を表示し、最後に件数集計を出す。
import type React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import type { DoctorCheckResult, DoctorCheckStatus } from '../../types.js';
import { t } from '../../../i18n/index.js';

// 【補足】width は省略可能。HistoryItemDisplay から端末幅に応じた枠幅が渡される。
interface DoctorReportProps {
  checks: DoctorCheckResult[];
  summary: { pass: number; warn: number; fail: number };
  width?: number;
}

// 【補足】Record<K, V> は「キー K の全値に対して V を持つオブジェクト」型。DoctorCheckStatus の
// 全ステータスにアイコンを定義しないとコンパイルエラーになるため、定義漏れを防げる（Java の EnumMap に近い）。
const STATUS_ICONS: Record<DoctorCheckStatus, string> = {
  pass: '\u2713', // checkmark （チェックマーク）
  warn: '\u26A0', // warning triangle （警告の三角形）
  fail: '\u2717', // X mark （× 印）
};

// 【補足】診断ステータスに対応するテーマ色を返す（pass=成功色、warn=警告色、fail=エラー色）。

function getStatusColor(status: DoctorCheckStatus): string {
  switch (status) {
    case 'pass':
      return theme.status.success;
    case 'warn':
      return theme.status.warning;
    case 'fail':
      return theme.status.error;
    default:
      return theme.text.primary;
  }
}

/**
 * Group checks by category, preserving insertion order.
 *
 * 日本語
 * 診断項目をカテゴリごとにグループ化する。挿入順（最初に出現した順）は保持される。
 * 【補足】JavaScript の Map はキーの挿入順を保証する（Java の LinkedHashMap に相当）。
 */
function groupByCategory(
  checks: DoctorCheckResult[],
): Map<string, DoctorCheckResult[]> {
  const groups = new Map<string, DoctorCheckResult[]>();
  for (const check of checks) {
    const group = groups.get(check.category);
    if (group) {
      group.push(check);
    } else {
      groups.set(check.category, [check]);
    }
  }
  return groups;
}

export const DoctorReport: React.FC<DoctorReportProps> = ({
  checks,
  summary,
  width,
}) => {
  const groups = groupByCategory(checks);
  const categoryEntries = Array.from(groups.entries());

  // Compute the widest check name so the message column aligns consistently.
  // メッセージ列の位置を揃えるため、最も長い項目名から列幅を計算する（最小 20 文字）。
  const nameColWidth = Math.max(20, ...checks.map((c) => c.name.length + 2));

  return (
    <Box
      borderStyle="round"
      borderColor={theme.border.default}
      flexDirection="column"
      paddingY={1}
      paddingX={2}
      width={width}
    >
      <Text bold color={theme.text.accent}>
        {t('Doctor Report')}
      </Text>
      <Box height={1} />

      {categoryEntries.map(([category, items], groupIdx) => (
        <Box
          key={category}
          flexDirection="column"
          marginTop={groupIdx > 0 ? 1 : 0}
        >
          <Text bold color={theme.text.link}>
            {category}
          </Text>
          {items.map((check) => (
            <Box key={`${category}-${check.name}`} flexDirection="column">
              <Box flexDirection="row">
                <Text color={getStatusColor(check.status)}>
                  {'  '}
                  {STATUS_ICONS[check.status]}{' '}
                </Text>
                <Box width={nameColWidth}>
                  <Text color={theme.text.primary}>{check.name}</Text>
                </Box>
                <Text dimColor>{check.message}</Text>
              </Box>
              {check.detail && (
                <Box marginLeft={6}>
                  <Text dimColor>
                    {'-> '}
                    {check.detail}
                  </Text>
                </Box>
              )}
            </Box>
          ))}
        </Box>
      ))}

      <Box marginTop={1}>
        <Text dimColor>{'-- '}</Text>
        <Text color={theme.status.success}>
          {summary.pass} {t('passed')}
        </Text>
        <Text dimColor>{', '}</Text>
        <Text color={theme.status.warning}>
          {summary.warn} {t('warnings')}
        </Text>
        <Text dimColor>{', '}</Text>
        <Text color={theme.status.error}>
          {summary.fail} {t('failures')}
        </Text>
      </Box>
    </Box>
  );
};
