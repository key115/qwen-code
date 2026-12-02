/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - `/arena start` で開く「モデル選択」ダイアログ。Arena で競わせるモデルを複数選ばせる。
// - 呼び出し元: ../DialogManager.tsx（uiState.activeArenaDialog === 'start'）。確定すると
//   onConfirm 経由で uiActions.handleArenaModelsSelected() に `authType:modelId` 形式の配列を渡す
//   （ink 版では入力欄にコマンドを埋めるだけで送信はしない。ui/opentui/dialogs-arena.tsx の説明参照）。
// - Space で選択切り替え、Enter で確定、Esc で閉じる（MultiSelect と useKeypress）。

import type React from 'react';
import { useMemo, useState } from 'react';
import { Box, Text } from 'ink';
import Link from 'ink-link';
import { AuthType } from '@qwen-code/qwen-code-core';
import { useConfig } from '../../contexts/ConfigContext.js';
import { theme } from '../../semantic-colors.js';
import { useKeypress } from '../../hooks/useKeypress.js';
import { MultiSelect } from '../shared/MultiSelect.js';
import { t } from '../../../i18n/index.js';

interface ArenaStartDialogProps {
  onClose: () => void;
  onConfirm: (selectedModels: string[]) => void;
}

// 【補足】モデルが 2 つしか無いときに案内する、modelProviders 設定のドキュメント URL。
const MODEL_PROVIDERS_DOCUMENTATION_URL =
  'https://qwenlm.github.io/qwen-code-docs/en/users/configuration/settings/#modelproviders';

export function ArenaStartDialog({
  onClose,
  onConfirm,
}: ArenaStartDialogProps): React.JSX.Element {
  const config = useConfig();
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);

  // 【補足】選択肢の生成: 設定済みの全モデルから、ランタイム専用モデルと画像専用モデルを除外する。
  // 値は `authType:modelId` 形式（同じ ID でも認証方式が違えば別のモデルとして扱う）。
  // qwen-oauth のモデルは Arena 非対応のため、表示はするが disabled（選択不可）にする。
  const modelItems = useMemo(() => {
    const allModels = config.getAllConfiguredModels();
    const selectableModels = allModels.filter(
      (model) => !model.isRuntimeModel && !model.imageOnly,
    );

    return selectableModels.map((model) => {
      const token = `${model.authType}:${model.id}`;
      const isQwenOauth = model.authType === AuthType.QWEN_OAUTH;
      return {
        key: token,
        value: token,
        label: `[${model.authType}] ${model.label}`,
        disabled: isQwenOauth,
      };
    });
  }, [config]);
  // 【補足】案内表示の条件: 選択可能なモデルが 2 未満なら「最低 2 つ必要」の警告、
  // ちょうど 2 つならドキュメント URL を示して追加を促すヒントを出す。
  const hasDisabledQwenOauth = modelItems.some((item) => item.disabled);
  const selectableModelCount = modelItems.filter(
    (item) => !item.disabled,
  ).length;
  const needsMoreModels = selectableModelCount < 2;
  const shouldShowMoreModelsHint =
    selectableModelCount >= 2 && selectableModelCount < 3;

  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        onClose();
      }
    },
    { isActive: true },
  );

  // 【補足】確定時の検証。2 つ未満ならエラーメッセージを出してダイアログを開いたままにする。
  const handleConfirm = (values: string[]) => {
    if (values.length < 2) {
      setErrorMessage(
        t('Please select at least 2 models to start an Arena session.'),
      );
      return;
    }

    setErrorMessage(null);
    onConfirm(values);
  };

  return (
    <Box
      borderStyle="round"
      borderColor={theme.border.default}
      flexDirection="column"
      padding={1}
      width="100%"
    >
      <Text bold>{t('Select Models')}</Text>

      {modelItems.length === 0 ? (
        <Box marginTop={1} flexDirection="column">
          <Text color={theme.status.warning}>
            {t('No models available. Please configure models first.')}
          </Text>
        </Box>
      ) : (
        <Box marginTop={1}>
          <MultiSelect
            items={modelItems}
            initialIndex={0}
            selectedKeys={selectedKeys}
            onSelectedKeysChange={setSelectedKeys}
            onConfirm={handleConfirm}
            showNumbers
            showScrollArrows
            maxItemsToShow={10}
          />
        </Box>
      )}

      {errorMessage && (
        <Box marginTop={1}>
          <Text color={theme.status.error}>{errorMessage}</Text>
        </Box>
      )}

      {(hasDisabledQwenOauth || needsMoreModels) && (
        <Box marginTop={1} flexDirection="column">
          {hasDisabledQwenOauth && (
            <Text color={theme.status.warning}>
              {t('Note: qwen-oauth models are not supported in Arena.')}
            </Text>
          )}
          {needsMoreModels && (
            <>
              <Text color={theme.status.warning}>
                {t('Arena requires at least 2 models. To add more:')}
              </Text>
              <Text color={theme.status.warning}>
                {t(
                  '  - Run /auth to set up a Coding Plan (includes multiple models)',
                )}
              </Text>
              <Text color={theme.status.warning}>
                {t('  - Or configure modelProviders in settings.json')}
              </Text>
            </>
          )}
        </Box>
      )}

      {shouldShowMoreModelsHint && (
        <>
          <Box marginTop={1}>
            <Text color={theme.text.secondary}>
              {t('Configure more models with the modelProviders guide:')}
            </Text>
          </Box>
          <Box marginTop={0}>
            <Link url={MODEL_PROVIDERS_DOCUMENTATION_URL} fallback={false}>
              <Text color={theme.text.secondary} underline>
                {MODEL_PROVIDERS_DOCUMENTATION_URL}
              </Text>
            </Link>
          </Box>
        </>
      )}

      <Box marginTop={1} flexDirection="column">
        <Text color={theme.text.secondary}>
          {t('Space to toggle, Enter to confirm, Esc to cancel')}
        </Text>
      </Box>
    </Box>
  );
}
