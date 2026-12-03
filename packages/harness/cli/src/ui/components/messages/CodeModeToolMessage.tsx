/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useMemo } from 'react';
import { Box, Text } from 'ink';
import {
  CoreToolCallStatus,
  isCodeModeDisplay,
  type CodeModeDisplay,
} from '@qwen-code/core';
import type { ToolMessageProps } from './ToolMessage.js';
import { ToolContainer } from './ToolContainer.js';
import { ToolInfo, ToolStatusIndicator } from './ToolShared.js';
import { ToolResultDisplay } from './ToolResultDisplay.js';
import { CodeModeDisplayView } from './CodeModeDisplay.js';
import { FoldLevel } from '../../constants/messageLayout.js';
import { theme } from '../../semantic-colors.js';
import { Command } from '../../key/keyBindings.js';
import { formatCommand } from '../../key/keybindingUtils.js';
import { useSettings } from '../../contexts/SettingsContext.js';
import { useThemeRevision } from '../../hooks/useThemeRevision.js';
import { colorizeCode } from '../../utils/CodeColorizer.js';
import { stripUnsafeCharacters } from '../../utils/textUtils.js';
import { useI18nService, type UiMessageKey } from '../../i18n/index.js';

// 【補足】このファイルの役割: Code Mode ツール呼び出し 1 件分のメッセージ（見出し行＋本体）を描画する。
// 見出し: 状態アイコン、ツール名、説明・状態ラベル・呼び出し件数（または検索の一致件数）。
// 本体: CodeModeDisplayView による子呼び出し一覧と出力、全展開時は送られた JavaScript ソースの構文強調表示。
// 【補足】Code Mode とは: モデルがツールを 1 つずつ呼ぶ代わりに、JavaScript の非同期関数本体を書いて送り、
// そのスクリプトの中から複数のツールをまとめて呼び出す実行方式（core: packages/harness/core/src/tools/code-mode.ts）。
// スクリプトは長時間かかることがあるため、一定時間で「途中経過（yield）」を返し、モデルは wait ツールで
// cell_id を指定して続きをポーリングする。CodeModeDisplay（core の tools.ts）がその進捗・結果の表示用データ。
// 呼び出し元: ToolGroupMessage.tsx（ツール名が Code Mode の実行ツールまたは wait ツールのとき、通常の ToolMessage の代わりに使う）。

// 【補足】スクリプトの状態 → i18n メッセージキーの対応表。
// `satisfies` は「この型を満たすか検査するが、変数の型は推論結果（より具体的なリテラル型）のまま残す」TypeScript の構文。
// これにより、すべてのスクリプト状態にキーがあることをコンパイル時に保証しつつ、SCRIPT_LABELS.completed などを具体的な値として使える。
// NonNullable<T> は T から null/undefined を除く型、CodeModeDisplay['status'] はプロパティの型を取り出す書き方（インデックスアクセス型）。
const SCRIPT_LABELS = {
  running: 'status.codeMode.stillRunning',
  completed: 'status.codeMode.completed',
  error: 'status.codeMode.failed',
  incomplete: 'status.codeMode.incomplete',
  cancelled: 'status.codeMode.cancelled',
  timeout: 'status.codeMode.timeout',
  limit: 'status.codeMode.limit',
} satisfies Record<NonNullable<CodeModeDisplay['status']>, UiMessageKey>;

// 【補足】ツール呼び出し自体のライフサイクル状態（予約済み→検証中→承認待ち→実行中→成功/失敗/取消）→ メッセージキー。
// Record<K, V> は「K のすべての値をキーに持つオブジェクト」の型なので、状態の追加漏れはコンパイルエラーになる。
const TOOL_LABELS: Record<CoreToolCallStatus, UiMessageKey> = {
  [CoreToolCallStatus.Scheduled]: 'status.codeMode.queued',
  [CoreToolCallStatus.Validating]: 'status.codeMode.preparing',
  [CoreToolCallStatus.AwaitingApproval]: 'status.codeMode.approval',
  [CoreToolCallStatus.Executing]: 'status.codeMode.running',
  [CoreToolCallStatus.Success]: SCRIPT_LABELS.completed,
  [CoreToolCallStatus.Error]: SCRIPT_LABELS.error,
  [CoreToolCallStatus.Cancelled]: SCRIPT_LABELS.cancelled,
};

/** Keep the tool-response lifecycle distinct from a yielded script's state. */
// ツール応答のライフサイクルと、途中で制御を返したスクリプトの状態を区別する。
export const CodeModeToolMessage: React.FC<
  ToolMessageProps & { foldLevel: FoldLevel }
> = ({
  name,
  args,
  description,
  resultDisplay,
  status,
  terminalWidth,
  emphasis = 'medium',
  isFirst,
  borderColor,
  borderDimColor,
  foldLevel,
}) => {
  const { get: t } = useI18nService();
  const display = isCodeModeDisplay(resultDisplay) ? resultDisplay : undefined;
  // 【補足】yielded = ツール応答としては成功で返ったが、スクリプトはまだ実行中（途中経過を返しただけ）という状態。
  // この場合、ラベルはスクリプト側の状態（running）を優先して表示する。
  const scriptStatus = display?.status;
  const yielded = status === CoreToolCallStatus.Success && scriptStatus === 'running';
  // A yielded response is a historical receipt: use a neutral, static marker,
  // not a success marker or an animation that survives later wait completion.
  // 途中で制御を返した応答は過去の受領記録。
  // 成功の印や、後続の待機が終わった後も残るアニメーションを付けず、中立的な静止記号を使う。
  const indicatorStatus = yielded
    ? CoreToolCallStatus.Scheduled
    : scriptStatus === 'cancelled'
      ? CoreToolCallStatus.Cancelled
      : status;
  const label =
    scriptStatus && (scriptStatus !== 'running' || yielded)
      ? SCRIPT_LABELS[scriptStatus]
      : TOOL_LABELS[status];
  // 【補足】shown = 今回の表示に含まれる子呼び出し数、count = スクリプトがこれまでに行った総呼び出し数。
  // 以前のポーリングで表示済みのものは children から省かれるため、両者が違えば「更新分 n 件」を併記する。
  const shown = display?.children.length;
  const count = display?.totalCalls ?? shown;
  const search = display?.toolSearch;
  const headerParts = [description];
  if (search) {
    headerParts.push(
      search.count === 0
        ? t('status.codeMode.noMatches')
        : t(
            search.count === 1
              ? 'status.codeMode.matches.one'
              : 'status.codeMode.matches.many',
            { count: search.count },
          ),
    );
  } else {
    headerParts.push(t(label));
    if (count !== undefined) {
      headerParts.push(
        t(
          count === 1
            ? 'status.codeMode.calls.one'
            : 'status.codeMode.calls.many',
          { count },
        ),
      );
    }
    if (shown !== undefined && shown !== count) {
      headerParts.push(t('status.codeMode.updated', { count: shown }));
    }
  }
  // 【補足】モデルが送ったスクリプトのソース（ツール引数 code）。`?.[...]` は args が undefined でも例外にしないオプショナルチェーン。
  const source = typeof args?.['code'] === 'string' ? args['code'] : undefined;
  const expanded = foldLevel === FoldLevel.FullyExpanded;
  const settings = useSettings();
  const themeRevision = useThemeRevision();
  // Live child updates re-render this message; re-highlighting the script each time is wasted.
  // 子からの更新でこのメッセージは再描画されるが、毎回同じスクリプトの構文強調をやり直す必要はない。
  const highlighted = useMemo(() => {
    // Highlighted nodes capture colors from the current theme.
    // 強調表示したノードは現在のテーマの配色を保持する。
    // 【補足】`void themeRevision;` は値を使わないが、依存配列に入れた themeRevision を「使っている」ことを示すための書き方。
    // テーマが切り替わると themeRevision が変わり、useMemo が再計算されて新しい配色で強調し直される。
    void themeRevision;
    return source && expanded
      ? colorizeCode({
          code: stripUnsafeCharacters(source),
          language: 'javascript',
          maxWidth: terminalWidth - 4,
          settings,
          hideLineNumbers: true,
        })
      : undefined;
  }, [source, expanded, terminalWidth, settings, themeRevision]);

  return (
    <ToolContainer
      terminalWidth={terminalWidth}
      sticky
      stickyProps={{ isFirst, borderColor, borderDimColor }}
      header={
        <>
          <ToolStatusIndicator status={indicatorStatus} />
          <ToolInfo
            name={name}
            status={indicatorStatus}
            description={`· ${headerParts.filter(Boolean).join(' · ')}`}
            emphasis={emphasis}
          />
        </>
      }
    >
      {(resultDisplay || source) && (!search || expanded) ? (
        <Box flexDirection="column">
          {display ? (
            <CodeModeDisplayView
              display={display}
              terminalWidth={terminalWidth - 4}
              foldLevel={foldLevel}
              live={status === CoreToolCallStatus.Executing}
            />
          ) : resultDisplay ? (
            <ToolResultDisplay resultDisplay={resultDisplay} terminalWidth={terminalWidth} />
          ) : null}
          {source ? (
            expanded ? (
              <Box flexDirection="column" marginTop={resultDisplay ? 1 : 0}>
                <Text color={theme.text.secondary}>JavaScript</Text>
                {highlighted}
              </Box>
            ) : (
              <Text color={theme.text.secondary}>
                {t('status.codeMode.expand', { shortcut: formatCommand(Command.SHOW_MORE_LINES) })}
              </Text>
            )
          ) : null}
        </Box>
      ) : null}
    </ToolContainer>
  );
};
