/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 複数のツール呼び出し（読み取り/検索/一覧など「折りたたみ可能」なもの）を
// 1 行の要約（例: 「Read 3 files, searched 2 patterns」）にまとめて表示するコンパクト表示コンポーネント。
// 行頭にグループ全体のステータスアイコン、右端に実行中ツールの経過時間、必要なら 2 行目に
// 実行中ツールのヒント（⎿ …）を出す。
// 主な呼び出し元: packages/cli/src/ui/components/messages/ToolGroupMessage.tsx
//   （CompactToolGroupDisplay の描画、estimateCompactToolGroupHeight による高さ見積もり、getOverallStatus）。
// 要約文の生成ロジック本体は ../../utils/tool-group-summary.ts にある（ここでは再エクスポートもしている）。
import type React from 'react';
import {
  buildToolSummary,
  getActiveToolHint,
} from '../../utils/tool-group-summary.js';
export {
  buildToolSummary,
  isCollapsibleTool,
} from '../../utils/tool-group-summary.js';
import { Box, Text } from 'ink';
import stringWidth from 'string-width';
import wrapAnsi from 'wrap-ansi';
import type { IndividualToolCallDisplay } from '../../types.js';
import { ToolCallStatus } from '../../types.js';
import type { AnsiOutputDisplay } from '@qwen-code/qwen-code-core';
import {
  STATUS_INDICATOR_WIDTH,
  ToolStatusIndicator,
} from '../shared/ToolStatusIndicator.js';
import { ToolElapsedTime } from '../shared/ToolElapsedTime.js';
import { formatDuration } from '../../utils/formatters.js';

interface CompactToolGroupDisplayProps {
  toolCalls: IndividualToolCallDisplay[];
  contentWidth: number;
}

// 【補足】経過時間表示の左マージン（1 列）と、実行中に経過時間用として予約する最大幅の目安ラベル。
// 高さ見積もりで要約テキストの折り返し幅を計算する際に使う（実際の表示は ToolElapsedTime が行う）。
const ELAPSED_TIME_MARGIN_LEFT = 1;
const EXECUTING_ELAPSED_TIME_RESERVED_LABEL = '99h 59m 59s';

// Priority: Confirming > Executing > Error > Canceled > Pending > Success
// 優先順位: 確認待ち > 実行中 > エラー > キャンセル > 保留 > 成功
// 【補足】グループ内の 1 件でも上位の状態があれば、それをグループ全体の状態とする。
// ユーザーの操作が必要な「確認待ち」を最優先で目立たせるための順序。
export function getOverallStatus(
  toolCalls: IndividualToolCallDisplay[],
): ToolCallStatus {
  if (toolCalls.some((t) => t.status === ToolCallStatus.Confirming))
    return ToolCallStatus.Confirming;
  if (toolCalls.some((t) => t.status === ToolCallStatus.Executing))
    return ToolCallStatus.Executing;
  if (toolCalls.some((t) => t.status === ToolCallStatus.Error))
    return ToolCallStatus.Error;
  if (toolCalls.some((t) => t.status === ToolCallStatus.Canceled))
    return ToolCallStatus.Canceled;
  if (toolCalls.some((t) => t.status === ToolCallStatus.Pending))
    return ToolCallStatus.Pending;
  return ToolCallStatus.Success;
}

// Active tool priority: Confirming > Executing > last in array
// 「アクティブなツール」の優先順位: 確認待ち > 実行中 > 配列の最後の要素
// 【補足】ステータスアイコンのツール名や経過時間はこのツールのものを表示する。
function getActiveTool(
  toolCalls: IndividualToolCallDisplay[],
): IndividualToolCallDisplay {
  return (
    toolCalls.find((t) => t.status === ToolCallStatus.Confirming) ??
    toolCalls.find((t) => t.status === ToolCallStatus.Executing) ??
    toolCalls[toolCalls.length - 1]
  );
}

// 【補足】シェルツールの結果表示（AnsiOutputDisplay）にタイムアウト値が含まれていれば取り出す。
// resultDisplay は string やオブジェクトなど複数の型を取りうるユニオン型のため、
// typeof と `'ansiOutput' in display`（in 演算子による型の絞り込み＝型ガード）で判定している。
function getShellTimeoutMs(
  tool: IndividualToolCallDisplay,
): number | undefined {
  const display = tool.resultDisplay;
  if (
    typeof display === 'object' &&
    display !== null &&
    'ansiOutput' in display
  ) {
    return (display as AnsiOutputDisplay).timeoutMs;
  }
  return undefined;
}

// 【補足】まだ終わっていない（実行中・保留・確認待ち）グループかどうか。要約末尾の「…」表示に使う。
function isToolGroupActive(status: ToolCallStatus): boolean {
  return (
    status === ToolCallStatus.Executing ||
    status === ToolCallStatus.Pending ||
    status === ToolCallStatus.Confirming
  );
}

// 【補足】実行中のときだけ、経過時間表示が占める幅（列数）を返す。
// タイムアウト付きのシェルなら「(経過 · timeout 上限)」形式になるので、上限値で最大幅を見積もる。
// stringWidth は全角文字などの表示幅を考慮した文字幅計算。
function getElapsedTimeReservedWidth(
  tool: IndividualToolCallDisplay,
  status: ToolCallStatus,
): number {
  if (status !== ToolCallStatus.Executing) return 0;

  const timeoutMs = getShellTimeoutMs(tool);
  let label = EXECUTING_ELAPSED_TIME_RESERVED_LABEL;
  if (timeoutMs != null && timeoutMs > 0) {
    const maxElapsedStr = formatDuration(timeoutMs, {
      hideTrailingZeros: true,
    });
    label = `(${maxElapsedStr} · timeout ${maxElapsedStr})`;
  }

  return ELAPSED_TIME_MARGIN_LEFT + stringWidth(label);
}

// 【補足】実際に描画せずに、このコンパクト表示が何行になるかを見積もる。
// ToolGroupMessage.tsx が限られたターミナル高さの配分（高さ予算）を計算するために使う。
// 手順: 1) 要約文を作る 2) ステータスアイコン幅と経過時間幅を除いた幅で wrapAnsi により折り返す
//       3) 折り返し後の行数 + ヒント行（あれば 1 行）を返す。
export function estimateCompactToolGroupHeight(
  toolCalls: IndividualToolCallDisplay[],
  contentWidth: number,
): number {
  if (toolCalls.length === 0) return 0;

  const overallStatus = getOverallStatus(toolCalls);
  const activeTool = getActiveTool(toolCalls);
  const isActive = isToolGroupActive(overallStatus);
  const summary = `${buildToolSummary(toolCalls, isActive)}${isActive ? '…' : ''}`;
  const hint = getActiveToolHint(toolCalls);
  const summaryWidth = Math.max(
    1,
    contentWidth -
      STATUS_INDICATOR_WIDTH -
      getElapsedTimeReservedWidth(activeTool, overallStatus),
  );
  const wrappedSummary = wrapAnsi(summary, summaryWidth, {
    hard: true,
    trim: false,
  });

  return Math.max(1, wrappedSummary.split('\n').length) + (hint ? 1 : 0);
}

// 【補足】React.FC<Props> は「Props を受け取り JSX を返す関数コンポーネント」の型。
// ツール呼び出しが 0 件なら何も描画しない（null を返す）。
export const CompactToolGroupDisplay: React.FC<
  CompactToolGroupDisplayProps
> = ({ toolCalls, contentWidth }) => {
  if (toolCalls.length === 0) return null;

  const overallStatus = getOverallStatus(toolCalls);
  const activeTool = getActiveTool(toolCalls);
  const isActive = isToolGroupActive(overallStatus);
  const hint = getActiveToolHint(toolCalls);

  return (
    <Box flexDirection="column" width={contentWidth} gap={0}>
      <Box flexDirection="row">
        <ToolStatusIndicator status={overallStatus} name={activeTool.name} />
        <Box flexGrow={1}>
          <Text wrap="wrap" bold>
            {buildToolSummary(toolCalls, isActive)}
            {isActive && <Text key="ellipsis">…</Text>}
          </Text>
        </Box>
        <ToolElapsedTime
          status={overallStatus}
          executionStartTime={activeTool.executionStartTime}
          timeoutMs={getShellTimeoutMs(activeTool)}
        />
      </Box>
      {hint && (
        <Box paddingLeft={STATUS_INDICATOR_WIDTH}>
          <Text dimColor wrap="truncate-end">
            ⎿ {hint}
          </Text>
        </Box>
      )}
    </Box>
  );
};
