/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: update_topic ツール（エージェントが「いま何の作業をしているか」の
// トピック・意図・要約を宣言するツール）の呼び出しを、通常のツール行ではなく見出し風に表示する。
// 呼び出し元: ToolGroupMessage.tsx（isTopicTool(name) が true のとき ToolMessage の代わりに使う）。
// args（モデルが渡したツール引数）から title / strategic_intent / summary を取り出して表示する。
import type React from 'react';
import { useEffect, useId } from 'react';
import { Box, Text } from 'ink';
import {
  UPDATE_TOPIC_TOOL_NAME,
  UPDATE_TOPIC_DISPLAY_NAME,
  TOPIC_PARAM_TITLE,
  TOPIC_PARAM_SUMMARY,
  TOPIC_PARAM_STRATEGIC_INTENT,
} from '@qwen-code/core';
import type { IndividualToolCallDisplay } from '../../types.js';
import { theme } from '../../semantic-colors.js';
import { useOverflowActions } from '../../contexts/OverflowContext.js';
import { useToolActions } from '../../contexts/ToolActionsContext.js';
import { INDENT } from '../../constants/messageLayout.js';

interface TopicMessageProps extends IndividualToolCallDisplay {
  terminalWidth: number;
  availableTerminalHeight?: number;
  isExpandable?: boolean;
}

export const isTopicTool = (name: string): boolean =>
  name === UPDATE_TOPIC_TOOL_NAME || name === UPDATE_TOPIC_DISPLAY_NAME;

export const TopicMessage: React.FC<TopicMessageProps> = ({
  callId,
  args,
  availableTerminalHeight,
  isExpandable = true,
}) => {
  const { isExpanded: isExpandedInContext } = useToolActions();

  // Expansion is active if either:
  // 1. The individual callId is expanded in the ToolActionsContext
  // 2. The entire turn is expanded (Ctrl+O) which sets availableTerminalHeight to undefined
  // ToolActionsContext でこの callId を個別に展開した場合、または Ctrl+O でターン全体を展開して availableTerminalHeight が undefined になった場合に展開表示する。
  const isExpanded =
    (isExpandedInContext ? isExpandedInContext(callId) : false) ||
    availableTerminalHeight === undefined;

  // 【補足】OverflowContext は「隠れた内容がある項目」の ID を集める仕組み。登録された項目があると
  // 画面側で「Ctrl+O で展開」などのヒントを出せる。useId で React が発行する一意な ID を使い、
  // 同じ画面に複数の TopicMessage があっても衝突しないようにしている。
  const overflowActions = useOverflowActions();
  const uniqueId = useId();
  const overflowId = `topic-${uniqueId}`;

  // 【補足】args はモデル由来で型が保証されない（unknown 相当）ため、typeof で文字列か確認してから使う。
  // ?. はオプショナルチェーン。args が undefined なら例外を出さず undefined を返す（Java の null チェック省略形）。
  const rawTitle = args?.[TOPIC_PARAM_TITLE];
  const title = typeof rawTitle === 'string' ? rawTitle : undefined;

  const rawStrategicIntent = args?.[TOPIC_PARAM_STRATEGIC_INTENT];
  const strategicIntent =
    typeof rawStrategicIntent === 'string' ? rawStrategicIntent : undefined;

  const rawSummary = args?.[TOPIC_PARAM_SUMMARY];
  const summary = typeof rawSummary === 'string' ? rawSummary : undefined;

  // Top line intent: prefer strategic_intent, fallback to summary
  // 先頭行に示す意図には strategic_intent を優先し、なければ summary を使う。
  const intent = strategicIntent || summary;

  // Extra summary: only if both exist and are different (or just summary if we want to show it below)
  // 追加の要約は両方の値があって内容が違うときに使う。
  // 要約だけを下に表示する場合もある。
  const hasExtraSummary = !!(
    strategicIntent &&
    summary &&
    strategicIntent !== summary
  );

  useEffect(() => {
    // Only register if there is more content (summary) and it's currently hidden
    // 追加の要約が存在し、現在隠れている場合に限って登録する。
    const hasHiddenContent = isExpandable && hasExtraSummary && !isExpanded;

    if (hasHiddenContent && overflowActions) {
      overflowActions.addOverflowingId(overflowId);
    } else if (overflowActions) {
      overflowActions.removeOverflowingId(overflowId);
    }

    // 【補足】アンマウント時（表示から消えたとき）に登録を解除し、存在しない項目のヒントが残らないようにする。
    return () => {
      overflowActions?.removeOverflowingId(overflowId);
    };
  }, [isExpandable, hasExtraSummary, isExpanded, overflowActions, overflowId]);

  return (
    <Box
      flexDirection="column"
      marginLeft={INDENT.TOOL_HEADER}
    >
      <Box flexDirection="row" flexWrap="wrap">
        <Text color={theme.text.primary} bold wrap="truncate-end">
          {title || 'Topic'}
          {intent && <Text>: </Text>}
        </Text>
        {intent && (
          <Text color={theme.text.response} wrap="wrap">
            {intent}
          </Text>
        )}
      </Box>
      {isExpanded && hasExtraSummary && summary && (
        <Box marginTop={1} marginLeft={0}>
          <Text color={theme.text.response} wrap="wrap">
            {summary}
          </Text>
        </Box>
      )}
    </Box>
  );
};
