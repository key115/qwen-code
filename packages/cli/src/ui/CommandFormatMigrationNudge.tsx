/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 旧形式（TOML）のカスタムコマンドファイルが見つかったときに、
// Markdown 形式への移行を提案する確認ダイアログ（ナッジ: nudge）を描画する Ink コンポーネント。
// - 表示条件は packages/cli/src/ui/hooks/useCommandMigration.ts が判定し、
//   packages/cli/src/ui/components/DialogManager.tsx から描画される。
// - ユーザーの選択結果は onComplete 経由で AppContainer.tsx の handleCommandMigrationComplete() に渡り、
//   'yes' のときワークスペース／ユーザー両方のコマンドディレクトリで migrateTomlCommands() が実行される。
// 【補足】Ink は React のコンポーネントモデルでターミナル UI を描画するライブラリ。<Box> は Flexbox レイアウト、
// <Text> は文字列表示を担う（ブラウザの div/span に相当）。
import { Box, Text } from 'ink';
import type { RadioSelectItem } from './components/shared/RadioButtonSelect.js';
import { RadioButtonSelect } from './components/shared/RadioButtonSelect.js';
import { useKeypress } from './hooks/useKeypress.js';
import { theme } from './semantic-colors.js';
import { t } from '../i18n/index.js';

// 【補足】ダイアログの結果型。'yes' | 'no' は文字列リテラルのユニオン型で、Java の enum に近い役割を
// 型レベルだけで表現する（実行時には単なる文字列）。
export type CommandMigrationNudgeResult = {
  userSelection: 'yes' | 'no';
};

interface CommandFormatMigrationNudgeProps {
  tomlFiles: string[];
  onComplete: (result: CommandMigrationNudgeResult) => void;
}

// 【補足】tomlFiles: 検出された TOML コマンドファイルのパス一覧（表示用）。
// onComplete: ユーザーが選択（または Esc）したときに 1 回呼ばれるコールバック。
export function CommandFormatMigrationNudge({
  tomlFiles,
  onComplete,
}: CommandFormatMigrationNudgeProps) {
  // 【補足】Esc キーは「No」と同じ扱いにする。isActive: true なのでこのダイアログ表示中は常にキー入力を監視する。
  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        onComplete({
          userSelection: 'no',
        });
      }
    },
    { isActive: true },
  );

  const OPTIONS: Array<RadioSelectItem<CommandMigrationNudgeResult>> = [
    {
      label: t('Yes'),
      value: {
        userSelection: 'yes',
      },
      key: 'Yes',
    },
    {
      label: t('No (esc)'),
      value: {
        userSelection: 'no',
      },
      key: 'No (esc)',
    },
  ];

  // 【補足】ファイル一覧の表示を最大 3 行に抑える。3 件以下なら全件、4 件以上なら先頭 2 件と
  // 「... and N more」の 1 行を表示する（例: 5 件なら 2 件 + "... and 3 more"）。
  const count = tomlFiles.length;
  const fileList =
    count <= 3
      ? tomlFiles.map((f) => `  • ${f}`).join('\n')
      : `  • ${tomlFiles.slice(0, 2).join('\n  • ')}\n  • ${t('... and {{count}} more', { count: String(count - 2) })}`;

  // 【補足】RadioButtonSelect で選択すると、選ばれた項目の value（CommandMigrationNudgeResult）が
  // そのまま onComplete に渡される。
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.status.warning}
      padding={1}
      width="100%"
      marginLeft={1}
    >
      <Box marginBottom={1} flexDirection="column">
        <Text>
          <Text color={theme.status.warning}>{'⚠  '}</Text>
          <Text bold>{t('Command Format Migration')}</Text>
        </Text>
        <Text color={theme.text.secondary}>
          {count > 1
            ? t('Found {{count}} TOML command files:', { count: String(count) })
            : t('Found {{count}} TOML command file:', { count: String(count) })}
        </Text>
        <Text color={theme.text.secondary}>{fileList}</Text>
        <Text>{''}</Text>
        <Text color={theme.text.secondary}>
          {t(
            'The TOML format is deprecated. Would you like to migrate them to Markdown format?',
          )}
        </Text>
        <Text color={theme.text.secondary}>
          {t('(Backups will be created and original files will be preserved)')}
        </Text>
      </Box>
      <RadioButtonSelect items={OPTIONS} onSelect={onComplete} />
    </Box>
  );
}
