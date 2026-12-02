/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能管理ダイアログ上部のタブ見出し行を描画する表示専用コンポーネント。
// - アクティブなタブは背景色付き・太字で強調し、末尾に「(Tab / ←→ to switch)」の操作ヒントを表示する。
// - 状態は持たず、キー入力も処理しない（切替処理は ExtensionsManagerDialog.tsx の useKeypress が担当）。
// - 呼び出し元: ExtensionsManagerDialog.tsx（`<TabBar tabs={TABS} activeTab={activeTab} canSwitch={!tabLocked} />`）。
import { Box, Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import { t } from '../../../i18n/index.js';
import {
  EXTENSIONS_TABS,
  type ExtensionsTab,
  type ExtensionsTabDef,
} from './types.js';

interface TabBarProps {
  tabs: ExtensionsTabDef[];
  activeTab: ExtensionsTab;
  /** When false, the "tab to cycle" hint is dimmed to signal it is locked. （false のとき、「タブ切替」ヒントを薄く表示してロック中であることを示す） */
  canSwitch: boolean;
}

// Literal t() calls keep the labels extractable for translation.
// t() を文字列リテラルで直接呼ぶことで、ラベルを翻訳用に抽出できるようにしている。
// 【補足】ExtensionsTabDef.label（英語の既定名）は使わず、タブ ID から翻訳済みラベルを求めている。
function tabLabel(id: ExtensionsTab): string {
  switch (id) {
    case EXTENSIONS_TABS.DISCOVER:
      return t('Discover');
    case EXTENSIONS_TABS.INSTALLED:
      return t('Installed');
    case EXTENSIONS_TABS.SOURCES:
      return t('Sources');
    default:
      return id;
  }
}

export const TabBar = ({ tabs, activeTab, canSwitch }: TabBarProps) => (
  <Box>
    {tabs.map((tab) => {
      const isActive = tab.id === activeTab;
      return (
        <Box key={tab.id} marginRight={2}>
          {isActive ? (
            <Text
              bold
              backgroundColor={theme.text.accent}
              color={theme.background.primary}
            >
              {` ${tabLabel(tab.id)} `}
            </Text>
          ) : (
            <Text color={theme.text.secondary}>{` ${tabLabel(tab.id)} `}</Text>
          )}
        </Box>
      );
    })}
    <Text color={theme.text.secondary} dimColor={!canSwitch}>
      {t('(Tab / ←→ to switch)')}
    </Text>
  </Box>
);
