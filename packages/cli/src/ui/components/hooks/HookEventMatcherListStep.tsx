/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: マッチャー対応のフックイベント（例: PreToolUse / PostToolUse など、ツール名や
// エージェント種別などで対象を絞れるイベント）の詳細画面。マッチャー（'*' や 'Bash' などの絞り込み条件）ごとのグループ一覧を表示する。
// - 呼び出し元: HookDetailStep.tsx（supportsMatchers() が true のとき）。
// - 各行は「番号. [設定元ラベル] マッチャー」と、右側にそのグループのフック件数を表示する。
//   Enter で HookMatcherDetailStep.tsx（グループ内のフック一覧）へ進む（キー処理は HooksManagementDialog.tsx）。
import { Box, Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';
import type { HookEventDisplayInfo } from './types.js';
import { HookEventHeader } from './HookEventHeader.js';
import { formatSourceLabels } from './sourceLabels.js';
import { t } from '../../../i18n/index.js';

interface HookEventMatcherListStepProps {
  hook: HookEventDisplayInfo;
  selectedIndex: number;
}

export function HookEventMatcherListStep({
  hook,
  selectedIndex,
}: HookEventMatcherListStepProps): React.JSX.Element {
  const { columns: terminalWidth } = useTerminalSize();
  // 【補足】左側（マッチャー名の列）は端末幅の 60% に固定し、右側の件数表示をそろえる。
  const leftWidth = Math.floor(terminalWidth * 0.6);
  const hasMatchers = hook.matcherGroups.length > 0;

  return (
    <Box flexDirection="column" paddingX={1}>
      <HookEventHeader
        title={`${hook.event} - ${t('Matchers')}`}
        description={hook.description}
        exitCodes={hook.exitCodes}
      />

      {hasMatchers ? (
        <>
          {hook.matcherGroups.map((group, index) => {
            const isSelected = index === selectedIndex;
            const sourceLabel = formatSourceLabels(group.configs);
            const count = group.configs.length;
            const countLabel =
              count === 1
                ? t('{{count}} hook', { count: String(count) })
                : t('{{count}} hooks', { count: String(count) });
            const rowText = `${index + 1}. [${sourceLabel}] ${group.matcher}`;

            return (
              <Box key={`${group.matcher}-${index}`}>
                <Box minWidth={2}>
                  <Text
                    color={isSelected ? theme.text.accent : theme.text.primary}
                  >
                    {isSelected ? '❯' : ' '}
                  </Text>
                </Box>
                <Box width={leftWidth}>
                  <Text
                    color={isSelected ? theme.text.accent : theme.text.primary}
                    bold={isSelected}
                    wrap="wrap"
                  >
                    {rowText}
                  </Text>
                </Box>
                <Text color={theme.text.secondary}>{countLabel}</Text>
              </Box>
            );
          })}
          <Box marginTop={1}>
            <Text color={theme.text.secondary}>
              {t('Enter to select · Esc to go back')}
            </Text>
          </Box>
        </>
      ) : (
        <>
          <Box>
            <Text color={theme.text.secondary}>
              {t('No hooks configured for this event.')}
            </Text>
          </Box>
          <Box marginTop={1}>
            <Text color={theme.text.secondary}>
              {t('To add hooks, edit settings.json directly or ask Qwen.')}
            </Text>
          </Box>
          <Box marginTop={1}>
            <Text color={theme.text.secondary}>{t('Esc to go back')}</Text>
          </Box>
        </>
      )}
    </Box>
  );
}
