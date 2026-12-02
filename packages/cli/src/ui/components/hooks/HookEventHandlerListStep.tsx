/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: マッチャー非対応のフックイベント（例: UserPromptSubmit や Stop など）の詳細画面。
// イベントの説明ヘッダー（HookEventHeader）の下に、全マッチャーグループを平坦化したフック一覧を表示する。
// - 呼び出し元: HookDetailStep.tsx（supportsMatchers() が false のとき）。
// - フックが 1 件も無いときは「未設定」と settings.json の編集方法を案内する。
import { Box, Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import type { HookEventDisplayInfo } from './types.js';
import { HookEventHeader } from './HookEventHeader.js';
import { HandlerListBody } from './HandlerListBody.js';
import { getAllConfigs } from './matcherGrouping.js';
import { t } from '../../../i18n/index.js';

interface HookEventHandlerListStepProps {
  hook: HookEventDisplayInfo;
  selectedIndex: number;
}

export function HookEventHandlerListStep({
  hook,
  selectedIndex,
}: HookEventHandlerListStepProps): React.JSX.Element {
  // 【補足】マッチャー非対応イベントでは全フックが '*' グループに入るが、念のため全グループを平坦化して扱う。
  // HooksManagementDialog.tsx の selectedConfig 計算も同じ getAllConfigs() を使い、インデックスを一致させている。
  const flatConfigs = getAllConfigs(hook);
  const hasConfigs = flatConfigs.length > 0;

  return (
    <Box flexDirection="column" paddingX={1}>
      <HookEventHeader
        title={hook.event}
        description={hook.description}
        exitCodes={hook.exitCodes}
      />

      {hasConfigs ? (
        <HandlerListBody configs={flatConfigs} selectedIndex={selectedIndex} />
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
