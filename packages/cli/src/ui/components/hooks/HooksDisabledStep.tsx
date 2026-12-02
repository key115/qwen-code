/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 設定 `disableAllHooks` によりフック機能全体が無効になっているときに、
// `/hooks` ダイアログが一覧の代わりに表示する案内画面。
// - 呼び出し元: HooksManagementDialog.tsx（config.getDisableAllHooks() が true なら最初のステップがこれになる）。
// - 設定済みフックの件数、無効時の影響（フック不実行・StatusLine 非表示・検証なしでツール実行）、再有効化の方法を表示する。
import { Box, Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import { t } from '../../../i18n/index.js';

interface HooksDisabledStepProps {
  configuredHooksCount: number;
}

export function HooksDisabledStep({
  configuredHooksCount,
}: HooksDisabledStepProps): React.JSX.Element {
  // Note: The i18n t() function expects string parameters (Record<string, string>).
  // Pluralization is handled manually by selecting the appropriate translation key
  // based on the count, since the i18n system doesn't support ICU MessageFormat.
  // 日本語: 注意: i18n の t() 関数は文字列のパラメーター（Record<string, string>）を前提としている。
  // この i18n システムは ICU MessageFormat に対応していないため、複数形の扱いは件数に応じて
  // 適切な翻訳キーを選ぶことで手動で行っている。
  // 【補足】そのため count は String() で文字列に変換して渡している。
  const hooksText =
    configuredHooksCount === 1
      ? t('{{count}} configured hook', { count: String(configuredHooksCount) })
      : t('{{count}} configured hooks', {
          count: String(configuredHooksCount),
        });

  // 【補足】以下の JSX 内コメントの訳:
  // - Title（タイトル）/ Main message（メインメッセージ）/ Explanation（無効時の影響の説明）/
  //   How to re-enable（再有効化の方法）/ Footer hint（フッターの操作ヒント）
  // - 箇条書きの注記: 箇条書きの記号に中黒（·）を使っている。これは他の CLI コンポーネントと一貫している。
  //   デザインシステムが発展したら、共通定数への切り出しや BulletList コンポーネントの利用を検討すること。
  return (
    <Box flexDirection="column" paddingX={1}>
      {/* Title */}
      <Box marginBottom={1}>
        <Text bold color={theme.status.warning}>
          {t('Hook Configuration - Disabled')}
        </Text>
      </Box>

      {/* Main message */}
      <Box marginBottom={1}>
        <Text color={theme.text.primary}>
          {t(
            'All hooks are currently disabled. You have {{count}} that are not running.',
            {
              count: hooksText,
            },
          )}
        </Text>
      </Box>

      {/* Explanation */}
      <Box flexDirection="column" marginBottom={1}>
        <Text bold color={theme.text.primary}>
          {t('When hooks are disabled:')}
        </Text>
        {/* Note: Using middle dot (·) as bullet character. This is consistent with
            other CLI components. If a design system evolves, consider extracting
            to a shared constant or using a BulletList component. */}
        <Box>
          <Text color={theme.text.secondary}>
            {`  · ${t('No hook commands will execute')}`}
          </Text>
        </Box>
        <Box>
          <Text color={theme.text.secondary}>
            {`  · ${t('StatusLine will not be displayed')}`}
          </Text>
        </Box>
        <Box>
          <Text color={theme.text.secondary}>
            {`  · ${t('Tool operations will proceed without hook validation')}`}
          </Text>
        </Box>
      </Box>

      {/* How to re-enable */}
      <Box marginBottom={1}>
        <Text color={theme.text.secondary}>
          {t(
            'To re-enable hooks, remove "disableAllHooks" from settings.json or ask Qwen Code.',
          )}
        </Text>
      </Box>

      {/* Footer hint */}
      <Box marginTop={1}>
        <Text color={theme.text.secondary}>{t('Esc to close')}</Text>
      </Box>
    </Box>
  );
}
