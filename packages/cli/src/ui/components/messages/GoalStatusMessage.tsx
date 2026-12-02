/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /goal（エージェントに達成条件＝ゴールを与えて自律的に繰り返させる機能）の
// 状態をカード形式で履歴に表示するコンポーネント。2 種類の入力形式に対応する:
//   - 旧形式（legacy）: 履歴アイテム type === 'goal_status'（kind / condition / iterations など）
//   - 新形式（V2）    : 履歴アイテム type === 'goal_state'（core の GoalSnapshotV2 と変更理由 cause）
// 表示内容（タイトル・アイコン・色など）の決定は ../../utils/goal-card-view.ts の
// describeGoalCard() / describeLegacyGoalCard() に委譲し、ここは Ink での描画だけを担う。
// 呼び出し元: packages/cli/src/ui/components/HistoryItemDisplay.tsx。
import React from 'react';
import { Box, Text } from 'ink';
import type { GoalSnapshotV2, GoalStateCause } from '@qwen-code/qwen-code-core';
import { theme } from '../../semantic-colors.js';
import { sanitizeTerminalText } from '../../utils/textUtils.js';
import { ICON } from '../../constants.js';
import {
  describeGoalCard,
  describeLegacyGoalCard,
  type GoalCardColor,
} from '../../utils/goal-card-view.js';
import type { GoalStatusKind } from '../../types.js';

// 【補足】旧形式の props。`snapshot?: never` のように「相手側の形式のプロパティを never 型」にしておくと、
// 下のユニオン型 GoalStatusMessageProps で両形式のプロパティを混在させた呼び出しがコンパイルエラーになる
// （TypeScript で排他的な props を表現する定番パターン。Java のオーバーロードに近い役割）。
interface LegacyGoalStatusMessageProps {
  kind: GoalStatusKind;
  condition: string;
  iterations?: number;
  durationMs?: number;
  lastReason?: string;
  snapshot?: never;
  cause?: never;
}

// 【補足】新形式（V2）の props。こちらは旧形式側のプロパティを never にしている。
interface GoalStateMessageProps {
  snapshot: GoalSnapshotV2;
  cause?: GoalStateCause;
  kind?: never;
  condition?: never;
  iterations?: never;
  durationMs?: never;
  lastReason?: never;
}

type GoalStatusMessageProps =
  | LegacyGoalStatusMessageProps
  | GoalStateMessageProps;

/** The theme colour of each palette slot a card view names. （カードビューが指定するパレット枠名を、実際のテーマ色に対応付ける） */
export function goalCardThemeColor(color: GoalCardColor): string {
  switch (color) {
    case 'secondary':
      return theme.text.secondary;
    case 'accent':
      return theme.text.accent;
    case 'warning':
      return theme.status.warning;
    case 'error':
      return theme.status.error;
    case 'success':
      return theme.status.success;
    default: {
      // 【補足】網羅性チェック（exhaustiveness check）。GoalCardColor に新しい値が追加され case が漏れると、
      // ここで never 型への代入がコンパイルエラーになり、修正漏れに気付ける。
      const exhaustive: never = color;
      throw new Error(`Unexpected goal card colour: ${String(exhaustive)}`);
    }
  }
}

const GoalStateCard: React.FC<GoalStateMessageProps> = ({
  snapshot,
  cause,
}) => {
  const view = describeGoalCard(snapshot, cause);
  if (view.state === 'hidden') {
    // A Goal is on the record but its status is one this build cannot word.
    // ゴールは記録されているが、その状態がこのビルドでは文言化できないもの（未知の状態）である。
    // 【補足】ゴールがあるのに表示できないのは想定外なので例外を投げ、ゴールが無い場合は何も描画しない。
    if (snapshot.goal) throw new Error('Unexpected Goal status');
    return null;
  }
  if (view.state === 'cleared') {
    return (
      <Box flexDirection="row">
        <Box width={2} flexShrink={0}>
          <Text color={theme.text.secondary}>{ICON.CIRCLE_EMPTY}</Text>
        </Box>
        <Text color={theme.text.secondary}>Goal cleared</Text>
      </Box>
    );
  }
  const color = goalCardThemeColor(view.color);
  // This renderer writes straight to the terminal, so the reason is
  // sanitized here: a pause reason can embed a raw provider error.
  // この描画はターミナルへ直接書き込むので、理由テキストをここで無害化（サニタイズ）する。
  // 一時停止の理由には、プロバイダー（LLM API）の生のエラーメッセージが含まれることがあるため。
  const reason =
    view.reason === undefined
      ? undefined
      : sanitizeTerminalText(view.reason).trim();

  return (
    <Box flexDirection="row">
      <Box width={2} flexShrink={0}>
        <Text color={color}>{view.icon}</Text>
      </Box>
      <Box flexGrow={1} flexDirection="column">
        <Text color={color}>
          {view.title}
          {view.subtitle ? (
            <Text color={theme.text.secondary}> · {view.subtitle}</Text>
          ) : null}
        </Text>
        <Box flexDirection="row">
          <Box flexShrink={0} marginRight={1}>
            <Text color={theme.text.secondary}>Goal:</Text>
          </Box>
          <Box flexGrow={1}>
            <Text wrap="wrap">{view.objective}</Text>
          </Box>
        </Box>
        {reason ? (
          <Text color={theme.text.secondary} wrap="wrap">
            Reason: {reason}
          </Text>
        ) : null}
      </Box>
    </Box>
  );
};

const GoalStatusMessageInternal: React.FC<GoalStatusMessageProps> = (props) => {
  // 【補足】snapshot があれば新形式としてカードを描画。無ければ旧形式として describeLegacyGoalCard で表示内容を作る。
  // 旧形式の 'checking'（判定中）状態は専用の薄い色のレイアウトで表示する。
  if (props.snapshot) return <GoalStateCard {...props} />;
  const { kind, condition, iterations, durationMs, lastReason } = props;
  const view = describeLegacyGoalCard({
    kind,
    condition,
    iterations,
    durationMs,
    lastReason,
  });
  if (view.state === 'hidden') {
    throw new Error(`Unexpected goal status kind: ${kind}`);
  }
  if (view.state === 'checking') {
    return (
      <Box flexDirection="row">
        <Box width={2} flexShrink={0}>
          <Text color={theme.text.secondary}>{ICON.CIRCLE_EMPTY}</Text>
        </Box>
        <Box flexGrow={1} flexDirection="column">
          <Text color={theme.text.secondary}>{view.title}</Text>
          <Text color={theme.text.secondary} wrap="wrap">
            Goal: {view.condition}
          </Text>
          {view.judgeReason ? (
            <Text color={theme.text.secondary} wrap="wrap">
              Judge: {view.judgeReason}
            </Text>
          ) : null}
        </Box>
      </Box>
    );
  }

  const color = goalCardThemeColor(view.color);
  return (
    <Box flexDirection="row">
      <Box width={2} flexShrink={0}>
        <Text color={color}>{view.icon}</Text>
      </Box>
      <Box flexGrow={1} flexDirection="column">
        <Text color={color}>
          {view.title}
          {view.subtitle ? (
            <Text color={theme.text.secondary}> · {view.subtitle}</Text>
          ) : null}
        </Text>
        <Box flexDirection="row">
          <Box flexShrink={0} marginRight={1}>
            <Text color={theme.text.secondary}>Goal:</Text>
          </Box>
          <Box flexGrow={1}>
            <Text wrap="wrap">{view.condition}</Text>
          </Box>
        </Box>
        {view.lastCheck ? (
          <Text color={theme.text.secondary} wrap="wrap">
            Last check: {view.lastCheck}
          </Text>
        ) : null}
      </Box>
    </Box>
  );
};

export const GoalStatusMessage = React.memo(GoalStatusMessageInternal);
