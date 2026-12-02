/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能を有効化/無効化する際の適用範囲（スコープ）を選ばせるステップ。
// - 「User（グローバル）」と「Workspace（プロジェクト固有）」の 2 択をラジオボタンで表示し、
//   選ばれた値を onScopeSelect で親へ返す。mode によりタイトル（Enable/Disable）を切り替える。
// - 旧ステップ型 UI の一部で、現在の本番コードからの参照は見当たらない（steps/index.ts での再エクスポートのみ）。
// - scopeItems の label を getter にしているのは、参照時に t() を評価して現在の言語で表示するため【推測】。
import { Box, Text } from 'ink';
import { RadioButtonSelect } from '../../shared/RadioButtonSelect.js';
import type { Extension } from '@qwen-code/qwen-code-core/extension/extensionManager.js';
import { getExtensionDisplayName } from '@qwen-code/qwen-code-core/extension/i18n.js';
import { theme } from '../../../semantic-colors.js';
import { t, getCurrentLanguage } from '../../../../i18n/index.js';

interface ScopeSelectStepProps {
  selectedExtension: Extension | null;
  mode: 'disable' | 'enable';
  onScopeSelect: (scope: 'user' | 'workspace') => void;
}

export function ScopeSelectStep({
  selectedExtension,
  mode,
  onScopeSelect,
}: ScopeSelectStepProps) {
  const scopeItems = [
    {
      key: 'user',
      get label() {
        return t('User (global)');
      },
      value: 'user' as const,
    },
    {
      key: 'workspace',
      get label() {
        return t('Workspace (project-specific)');
      },
      value: 'workspace' as const,
    },
  ];

  const handleSelect = (value: 'user' | 'workspace') => {
    onScopeSelect(value);
  };

  if (!selectedExtension) {
    return (
      <Box>
        <Text color={theme.status.error}>{t('No extension selected')}</Text>
      </Box>
    );
  }

  const title =
    mode === 'disable'
      ? t('Disable "{{name}}" - Select Scope', {
          name: getExtensionDisplayName(
            selectedExtension,
            getCurrentLanguage(),
          ),
        })
      : t('Enable "{{name}}" - Select Scope', {
          name: getExtensionDisplayName(
            selectedExtension,
            getCurrentLanguage(),
          ),
        });

  return (
    <Box flexDirection="column" gap={1}>
      <Text color={theme.text.primary}>{title}</Text>
      <Box>
        <RadioButtonSelect
          items={scopeItems}
          onSelect={handleSelect}
          showNumbers={false}
        />
      </Box>
    </Box>
  );
}
