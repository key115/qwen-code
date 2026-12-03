/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 一般的なツール呼び出し 1 件（Read、Write、MCP ツールなど）を表示する標準コンポーネント。
// 見出し行（状態アイコン + ツール名 + 説明）と、実行結果（ToolResultDisplay）または
// MCP の進捗バーを ToolContainer に載せて描画する。
// 呼び出し元: ToolGroupMessage.tsx（シェルやワークフローなど専用表示のないツールはここに来る）。
import type React from 'react';
import type { IndividualToolCallDisplay } from '../../types.js';
import { ToolResultDisplay } from './ToolResultDisplay.js';
import {
  ToolStatusIndicator,
  ToolInfo,
  TrailingIndicator,
  McpProgressIndicator,
  type TextEmphasis,
} from './ToolShared.js';
import { type Config, CoreToolCallStatus, Kind } from '@qwen-code/core';
import { SUBAGENT_MAX_LINES } from '../../constants.js';
import { ToolContainer } from './ToolContainer.js';

export type { TextEmphasis };

// 【補足】IndividualToolCallDisplay（ui/types.ts）を継承し、名前・状態・結果などツール 1 件分の情報に
// 表示用の設定（幅・強調度・枠線の色など）を加えた props。
// emphasis は見出しの強調度で、'high' のとき末尾に TrailingIndicator を付ける。
export interface ToolMessageProps extends IndividualToolCallDisplay {
  availableTerminalHeight?: number;
  terminalWidth: number;
  emphasis?: TextEmphasis;
  renderOutputAsMarkdown?: boolean;
  isFirst: boolean;
  borderColor: string;
  borderDimColor: boolean;
  activeShellId?: number | null;
  executionId?: number;
  config?: Config;
  /** Maximum lines of output to show (truncation). Undefined = no limit. */
  // 表示する出力の最大行数。
  // undefined なら制限しない。
  maxOutputLines?: number;
}

export const ToolMessage: React.FC<ToolMessageProps> = ({
  name,
  description,
  resultDisplay,
  status,
  kind,
  availableTerminalHeight,
  terminalWidth,
  emphasis = 'medium',
  renderOutputAsMarkdown = true,
  isFirst,
  borderColor,
  borderDimColor,
  activeShellId: _activeShellId,
  executionId: _executionId,
  config: _config,
  progressMessage,
  originalRequestName,
  progress,
  progressTotal,
  maxOutputLines,
}) => {
  // 【補足】実行中かつ進捗値があるときだけ進捗バーを出し、結果文字列が空でなければ結果を出す。
  const showProgress =
    status === CoreToolCallStatus.Executing && progress !== undefined;
  const showResult = resultDisplay !== undefined && resultDisplay !== '';

  const header = (
    <>
      <ToolStatusIndicator status={status} />
      <ToolInfo
        name={name}
        status={status}
        description={description}
        emphasis={emphasis}
        progressMessage={progressMessage}
        originalRequestName={originalRequestName}
      />
      {emphasis === 'high' && <TrailingIndicator />}
    </>
  );

  // 【補足】最大行数の決め方: 明示指定があればそれを使う。なければサブエージェント（Kind.Agent）で
  // 高さ制限がある場合だけ SUBAGENT_MAX_LINES に制限する。サブエージェントは出力が長くなりがちなので、
  // 末尾（最新）側を残すよう overflowDirection を 'bottom' にしている。
  // 【注意: 実装との差異】下の英語コメントは「この <>」と書いているが、現在は直接 <> を返さず ToolContainer を返している。
  // ToolContainer 自身がフラグメントを返すので、趣旨（Box で包まない）は ToolContainer 側で守られている。
  return (
    // It is crucial we don't replace this <> with a Box because otherwise the
    // sticky header inside it would be sticky to that box rather than to the
    // parent component of this ToolMessage.
    // このフラグメントを Box に置き換えると、中の固定見出しが ToolMessage の親ではなくその Box に固定されるため、フラグメントのままにする必要がある。
    <ToolContainer
      header={header}
      terminalWidth={terminalWidth}
      sticky
      stickyProps={{ isFirst, borderColor, borderDimColor }}
    >
      {showProgress || showResult ? (
        <>
          {showProgress && (
            <McpProgressIndicator
              progress={progress}
              total={progressTotal}
              message={progressMessage}
              barWidth={20}
            />
          )}
          {showResult && (
            <ToolResultDisplay
              resultDisplay={resultDisplay}
              availableTerminalHeight={availableTerminalHeight}
              terminalWidth={terminalWidth}
              renderOutputAsMarkdown={renderOutputAsMarkdown}
              hasFocus={false}
              maxLines={
                maxOutputLines !== undefined
                  ? maxOutputLines
                  : kind === Kind.Agent && availableTerminalHeight !== undefined
                    ? SUBAGENT_MAX_LINES
                    : undefined
              }
              overflowDirection={kind === Kind.Agent ? 'bottom' : 'top'}
            />
          )}
        </>
      ) : null}
    </ToolContainer>
  );
};
