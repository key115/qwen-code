/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import { RadioButtonSelect } from './shared/RadioButtonSelect.js';
import { useKeypress, type Key } from '../hooks/useKeypress.js';
import { t } from '../../i18n/index.js';
import type {
  ProviderUpdateEntry,
  UpdateChoice,
} from '../hooks/useProviderUpdates.js';

// 【補足】このファイルの役割: 組み込みプロバイダー（built-in provider）のモデル定義が
// 新バージョンで更新されたときに、差分（追加・削除されたモデル）を表示し、
// 「すべて更新 / このバージョンをスキップ / 後で通知」をユーザーに選ばせるプロンプト。
// 呼び出し元: packages/cli/src/ui/components/DialogManager.tsx。
// 更新の検出と選択結果の適用は ../hooks/useProviderUpdates.js 側が担当し、
// このコンポーネントは onConfirm で選択（UpdateChoice）を返すだけ。

// 【補足】entries は更新があったプロバイダーごとの差分情報の配列。
interface ProviderUpdatePromptProps {
  entries: ProviderUpdateEntry[];
  onConfirm: (choice: UpdateChoice) => void;
}

// 【補足】1 プロバイダー分の差分表示。追加モデルは緑の「+」、削除モデルは赤の「-」で表示し、
// モデルの増減がない場合はパラメーター（コンテキストウィンドウ長や機能）のみ更新された旨を表示する。
const ProviderDiffSection = ({ entry }: { entry: ProviderUpdateEntry }) => {
  const { providerLabel, diff } = entry;
  const hasModelChanges = diff.added.length > 0 || diff.removed.length > 0;

  return (
    <Box flexDirection="column">
      <Text bold color={theme.text.secondary}>
        {providerLabel}
      </Text>
      {hasModelChanges ? (
        <Box flexDirection="column">
          {diff.added.map((model) => (
            <Text key={model} color={theme.status.success}>
              {'  + '}
              {model}
            </Text>
          ))}
          {diff.removed.map((model) => (
            <Text key={model} color={theme.status.error}>
              {'  - '}
              {model}
            </Text>
          ))}
        </Box>
      ) : (
        <Text color={theme.text.secondary}>
          {'  '}
          {t('Model parameters updated (context window, capabilities, etc.)')}
        </Text>
      )}
    </Box>
  );
};

export const ProviderUpdatePrompt = ({
  entries,
  onConfirm,
}: ProviderUpdatePromptProps) => {
  // 【補足】Esc キーは「後で通知（later）」と同じ扱いにする。useCallback で関数を固定し、
  // useKeypress の購読が毎レンダリングで張り直されないようにしている。
  const handleKeypress = useCallback(
    (key: Key) => {
      if (key.name === 'escape') {
        onConfirm('later');
      }
    },
    [onConfirm],
  );
  useKeypress(handleKeypress, { isActive: true });

  // 【補足】現在選択中のモデルが削除対象に含まれるプロバイダーがあれば、警告文を出すために探す。
  const affectedEntry = entries.find((e) => e.diff.currentModelAffected);

  // 【補足】1 件ならプロバイダー名入りのタイトル、複数件なら汎用タイトル。
  // `entries[0]!` の `!` は非 null アサーション（TypeScript に「undefined ではない」と伝える。実行時の検査はない）。
  const title =
    entries.length === 1
      ? t('Built-in Provider Update · {{provider}}', {
          provider: entries[0]!.providerLabel,
        })
      : t('Built-in Provider Updates');

  return (
    <Box
      borderStyle="round"
      borderColor={theme.border.default}
      flexDirection="column"
      paddingY={1}
      paddingX={2}
    >
      <Text bold>{title}</Text>

      <Box flexDirection="column" marginTop={1} gap={1}>
        {entries.map((entry) => (
          <ProviderDiffSection key={entry.providerLabel} entry={entry} />
        ))}
      </Box>

      <Box flexDirection="column" marginTop={1}>
        {affectedEntry && (
          <Text color={theme.status.warning}>
            {t(
              'Note: Your selected model is being removed. Please choose a new one with /model.',
            )}
          </Text>
        )}
        <Text color={theme.text.secondary}>
          {t('Tips: Your credentials will not be modified.')}
        </Text>
      </Box>

      <Box marginTop={1}>
        <RadioButtonSelect
          items={[
            {
              label: t('Update all'),
              value: 'update' as UpdateChoice,
              key: 'update',
            },
            {
              label: t('Skip this version'),
              value: 'skip' as UpdateChoice,
              key: 'skip',
            },
            {
              label: t('Remind me later (esc)'),
              value: 'later' as UpdateChoice,
              key: 'later',
            },
          ]}
          onSelect={onConfirm}
        />
      </Box>
    </Box>
  );
};
