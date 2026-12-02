/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: フック管理ダイアログ（`/hooks`）の最初の画面。表示対象の全フックイベント
// （constants.ts の DISPLAY_HOOK_EVENTS の順）を一覧にし、各イベントに設定されたフック件数と短い説明を表示する。
// - 呼び出し元: HooksManagementDialog.tsx（HOOKS_LIST ステップ）。カーソル移動や Enter の処理は親が行う。
// - このメニューは読み取り専用で、フックの追加・変更は settings.json を直接編集するよう案内する。
import { Box, Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';
import type { HookEventDisplayInfo } from './types.js';
import { t } from '../../../i18n/index.js';

// 【補足】1 イベント分のフック件数（全マッチャーグループの configs の合計）を数える。reduce は Java の Stream#reduce に相当。
function configCountFor(hook: HookEventDisplayInfo): number {
  return hook.matcherGroups.reduce(
    (sum, group) => sum + group.configs.length,
    0,
  );
}

// 【補足】hooksReloadable はフックシステムが動作中（config.getHookSystem() が存在）かどうか。
// true のときだけ「再度開くと再読み込みされる」「一部設定は再起動が必要」という注意書きを出す。
interface HooksListStepProps {
  hooks: HookEventDisplayInfo[];
  selectedIndex: number;
  hooksReloadable: boolean;
}

export function HooksListStep({
  hooks,
  selectedIndex,
  hooksReloadable,
}: HooksListStepProps): React.JSX.Element {
  const { columns: terminalWidth } = useTerminalSize();

  // 【補足】イベント名の列幅は端末幅の 25% を基準に、最小 20・最大 35 桁に収める。
  const hookNameWidth = Math.min(
    35,
    Math.max(20, Math.floor(terminalWidth * 0.25)),
  );

  if (hooks.length === 0) {
    return (
      <Box flexDirection="column" paddingX={1}>
        <Text color={theme.text.secondary}>{t('No hook events found.')}</Text>
      </Box>
    );
  }

  const totalConfigured = hooks.reduce(
    (sum, hook) => sum + configCountFor(hook),
    0,
  );

  const hooksConfiguredText =
    totalConfigured === 1
      ? t('{{count}} hook configured', { count: String(totalConfigured) })
      : t('{{count}} hooks configured', { count: String(totalConfigured) });

  return (
    <Box flexDirection="column" paddingX={1}>
      <Box marginBottom={1}>
        <Text bold color={theme.text.primary}>
          {t('Hooks')}
        </Text>
        <Text color={theme.text.secondary}>{` · ${hooksConfiguredText}`}</Text>
      </Box>

      <Box marginBottom={1} flexDirection="column">
        <Text color={theme.text.secondary}>
          {t(
            'This menu is read-only. To add or modify hooks, edit settings.json directly or ask Qwen Code.',
          )}
        </Text>
        {hooksReloadable && (
          <>
            <Text color={theme.text.secondary}>
              {t('Reopen this menu to reload hook definitions.')}
            </Text>
            <Text color={theme.text.secondary}>
              {t('Hook controls and HTTP security settings require a restart.')}
            </Text>
          </>
        )}
      </Box>

      {hooks.map((hook, index) => {
        const isSelected = index === selectedIndex;
        const configCount = configCountFor(hook);
        // 【補足】番号を右揃えにするため、最大件数の桁数に合わせて padStart で左側を空白埋めする。
        const maxDigits = String(hooks.length).length;
        const paddedIndex = String(index + 1).padStart(maxDigits);

        return (
          <Box key={hook.event}>
            <Box minWidth={2}>
              <Text color={isSelected ? theme.text.accent : theme.text.primary}>
                {isSelected ? '❯' : ' '}
              </Text>
            </Box>
            <Box width={hookNameWidth}>
              <Text
                color={isSelected ? theme.text.accent : theme.text.primary}
                bold={isSelected}
              >
                {paddedIndex}. {hook.event}
                {configCount > 0 && (
                  <Text color={theme.status.success}> ({configCount})</Text>
                )}
              </Text>
            </Box>
            <Text color={theme.text.secondary}>{hook.shortDescription}</Text>
          </Box>
        );
      })}

      <Box marginTop={1}>
        <Text color={theme.text.secondary}>
          {t('Enter to select · Esc to cancel')}
        </Text>
      </Box>
    </Box>
  );
}
