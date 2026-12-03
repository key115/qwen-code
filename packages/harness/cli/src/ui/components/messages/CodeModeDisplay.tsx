/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import {
  CoreToolCallStatus,
  isFailedScriptStatus,
  type CodeModeChildDisplay,
  type CodeModeDisplay,
} from '@qwen-code/core';
import { DenseToolMessage } from './DenseToolMessage.js';
import { ToolResultDisplay } from './ToolResultDisplay.js';
import { FoldLevel } from '../../constants/messageLayout.js';
import { projectToolCallDisplay } from '../../utils/toolDisplayProjection.js';
import { theme } from '../../semantic-colors.js';
import { TOOL_OUTPUT_COMPACT_MAX_LINES } from '../../utils/toolLayoutUtils.js';
import type { IndividualToolCallDisplay } from '../../types.js';
import { useI18nService } from '../../i18n/index.js';
import { sanitizeForDisplay } from '../../utils/textUtils.js';

// 【補足】このファイルの役割: Code Mode スクリプトの中身（子ツール呼び出しの一覧、ツール検索の候補、
// スクリプトの出力/エラー要約）を描画する CodeModeDisplayView を提供する。
// 【補足】Code Mode とは: モデルがツールを 1 つずつ呼ぶ代わりに、JavaScript の非同期関数本体を書いて送り、
// そのスクリプトの中から複数のツールをまとめて呼び出す実行方式（core: packages/harness/core/src/tools/code-mode.ts）。
// スクリプトは長時間かかることがあるため、一定時間で「途中経過（yield）」を返し、モデルは wait ツールで
// cell_id を指定して続きをポーリングする。CodeModeDisplay（core の tools.ts）がその進捗・結果の表示用データ。
// 呼び出し元: CodeModeToolMessage.tsx（ツール行の本体部分）と ToolResultDisplay.tsx（結果表示が CodeModeDisplay の場合）。

interface CodeModeDisplayViewProps {
  display: CodeModeDisplay;
  terminalWidth: number;
  foldLevel?: FoldLevel;
  live?: boolean;
}

const isFailed = (status: CoreToolCallStatus) =>
  status === CoreToolCallStatus.Error ||
  status === CoreToolCallStatus.Cancelled;

// The hidden-lines label takes one of the maxLines rows.
// 非表示の行数を示すラベルも、maxLines のうち 1 行を使う。
const COLLAPSED_OUTPUT_LINES = TOOL_OUTPUT_COMPACT_MAX_LINES + 1;

// 【補足】Code Mode の子呼び出し 1 件を、通常のツール呼び出し表示用の形（IndividualToolCallDisplay）に変換する。
// こうすることで、子呼び出しも通常ツールと同じ DenseToolMessage（1 行の簡易表示）で描画できる。
// 説明文には「引数が省略された」「注意書き」を括弧書きで追記する。
// live=false（すでに確定した過去の表示）なら実行中のアニメーションを止めるため状態を Scheduled に置き換える。
function projectChild(
  child: CodeModeChildDisplay,
  live: boolean,
): IndividualToolCallDisplay {
  const tool = projectToolCallDisplay({
    toolUse: { id: child.callId, name: child.name, input: child.args },
    runtime: {
      // Historical poll receipts retain their state without running animations.
      // 過去のポーリングの受領記録は状態を維持し、アニメーションを動かさない。
      status:
        !live && child.status === CoreToolCallStatus.Executing
          ? CoreToolCallStatus.Scheduled
          : child.status,
    },
  });
  return {
    ...tool,
    description: [
      tool.description,
      child.argsTruncated ? '[arguments truncated]' : undefined,
      child.notice ? `(${child.notice})` : undefined,
    ]
      .filter(Boolean)
      .join(' '),
    // Only failed calls carry an error, and it explains them better than their display.
    // エラーを持つのは失敗した呼び出しだけで、失敗理由は通常の表示よりそのエラーの方がよく伝わる。
    resultDisplay: child.error ?? child.resultDisplay,
  };
}

/** Script child calls as compact tool rows; failures start expanded. */
// スクリプトの子呼び出しを簡易なツール行として表示し、失敗したものは最初から展開する。
export const CodeModeDisplayView: React.FC<CodeModeDisplayViewProps> = ({
  display,
  terminalWidth,
  foldLevel = FoldLevel.GroupExpandedToolCollapsed,
  live = false,
}) => {
  const { get: t } = useI18nService();
  // 【補足】スクリプト自体が失敗したか全展開モードなら、出力要約を行数制限なしで表示する。
  // ツール検索の候補一覧は全展開モードのときだけ表示する。
  // t() は i18n（多言語化）のメッセージキーを現在の言語の文言に変換する関数。
  const scriptFailed =
    display.status !== undefined && isFailedScriptStatus(display.status);
  const outputExpanded = scriptFailed || foldLevel === FoldLevel.FullyExpanded;
  const search =
    foldLevel === FoldLevel.FullyExpanded ? display.toolSearch : undefined;
  return (
    <Box flexDirection="column">
      {display.children.map((child) => {
        const tool = projectChild(child, live);
        return (
          <DenseToolMessage
            key={tool.callId}
            {...tool}
            terminalWidth={terminalWidth}
            foldLevel={
              isFailed(tool.status) ? FoldLevel.FullyExpanded : foldLevel
            }
          />
        );
      })}
      {search && search.count > 0 && (
        <Box flexDirection="column">
          <Text color={theme.text.secondary}>
            {t('status.codeMode.candidates')}
          </Text>
          {search.matches.map((match) => (
            <Text key={match.name}>
              {sanitizeForDisplay(match.name)} {sanitizeForDisplay(match.input)}
              {match.about && (
                <Text color={theme.text.secondary}> · {sanitizeForDisplay(match.about)}</Text>
              )}
            </Text>
          ))}
          {search.matches.length < search.count && (
            <Text color={theme.text.secondary}>
              {t('status.codeMode.omitted', { count: search.count - search.matches.length })}
            </Text>
          )}
        </Box>
      )}
      {display.summary ? (
        <Box
          flexDirection="column"
          marginTop={display.children.length > 0 ? 1 : 0}
        >
          <Text color={theme.text.secondary}>{t('status.codeMode.output')}</Text>
          <ToolResultDisplay
            resultDisplay={display.summary}
            terminalWidth={terminalWidth}
            renderOutputAsMarkdown={false}
            maxLines={outputExpanded ? undefined : COLLAPSED_OUTPUT_LINES}
            overflowDirection="bottom"
          />
        </Box>
      ) : null}
    </Box>
  );
};
