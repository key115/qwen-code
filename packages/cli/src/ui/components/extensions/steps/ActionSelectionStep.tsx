/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 選択中の拡張機能に対して実行できる操作（詳細表示・更新・有効化/無効化・
// アンインストール）をラジオボタン一覧で表示し、選ばれた操作を onActionSelect で親へ通知する。
// - 拡張機能の状態（更新があるか・有効か）に応じて表示する操作を切り替える。
// - 旧ステップ型 UI の一部で、現在は steps/ActionSelectionStep.test.tsx からのみ参照されている
//   （本番の操作一覧は views/PluginDetailView.tsx / views/ExtensionActionsView.tsx 側）。
import { useState, useMemo } from 'react';
import { Box } from 'ink';
import { RadioButtonSelect } from '../../shared/RadioButtonSelect.js';
import { type Extension } from '@qwen-code/qwen-code-core';
import { t } from '../../../../i18n/index.js';
import { type ExtensionAction } from '../types.js';

interface ActionSelectionStepProps {
  selectedExtension: Extension | null;
  hasUpdateAvailable: boolean;
  onNavigateToStep: (step: string) => void;
  onActionSelect: (action: ExtensionAction) => void;
}

export const ActionSelectionStep = ({
  selectedExtension,
  hasUpdateAvailable,
  onActionSelect,
}: ActionSelectionStepProps) => {
  const [selectedAction, setSelectedAction] = useState<ExtensionAction | null>(
    null,
  );

  const isActive = selectedExtension?.isActive ?? false;

  // Build action list based on extension state
  // 拡張機能の状態に基づいて操作一覧を組み立てる。
  // 【補足】`...(条件 ? [要素] : [])` はスプレッド構文で、条件が真のときだけ要素を配列に差し込む定番パターン。
  // label を getter（`get label()`）にしているのは、参照されるたびに t() を評価して
  // 現在の UI 言語で文字列を返すため【推測】。`'view' as const` は値をリテラル型に固定し ExtensionAction 型に合わせる。
  // useMemo は依存値（hasUpdateAvailable, isActive）が変わったときだけ配列を作り直すメモ化フック。
  const actions = useMemo(() => {
    const allActions = [
      {
        key: 'view',
        get label() {
          return t('View Details');
        },
        value: 'view' as const,
      },
      ...(hasUpdateAvailable
        ? [
            {
              key: 'update',
              get label() {
                return t('Update Extension');
              },
              value: 'update' as const,
            },
          ]
        : []),
      ...(isActive
        ? [
            {
              key: 'disable',
              get label() {
                return t('Disable Extension');
              },
              value: 'disable' as const,
            },
          ]
        : [
            {
              key: 'enable',
              get label() {
                return t('Enable Extension');
              },
              value: 'enable' as const,
            },
          ]),
      {
        key: 'uninstall',
        get label() {
          return t('Uninstall Extension');
        },
        value: 'uninstall' as const,
      },
    ];
    return allActions;
  }, [hasUpdateAvailable, isActive]);

  const handleActionSelect = (value: ExtensionAction) => {
    setSelectedAction(value);
    onActionSelect(value);
  };

  const selectedIndex = selectedAction
    ? actions.findIndex((action) => action.value === selectedAction)
    : 0;

  return (
    <Box flexDirection="column">
      <RadioButtonSelect
        items={actions}
        initialIndex={selectedIndex}
        onSelect={handleActionSelect}
        showNumbers={false}
      />
    </Box>
  );
};
