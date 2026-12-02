/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Box, Text } from 'ink';
import type React from 'react';
import { TrustLevel } from '../../config/trustedFolders.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { useTrustModify } from '../hooks/useTrustModify.js';
import { theme } from '../semantic-colors.js';
import { RadioButtonSelect } from './shared/RadioButtonSelect.js';
import { relaunchApp } from '../../utils/processUtils.js';
import { type UseHistoryManagerReturn } from '../hooks/useHistoryManager.js';

// 【補足】このファイルの役割: `/trust` コマンドで開く「フォルダー信頼レベル変更」ダイアログ。
// 現在の作業ディレクトリ（cwd）を「このフォルダーを信頼 / 親フォルダーを信頼 / 信頼しない」から選ばせる。
// 信頼されていないワークスペースでは、ワークスペース設定・MCP サーバー・自動承認などの機能が制限される
// （セキュリティ境界）。
// - 開く: packages/cli/src/ui/commands/trustCommand.ts（dialog: 'trust'）→ uiState.isTrustDialogOpen。
// - 描画: packages/cli/src/ui/components/DialogManager.tsx。
// - ロジック: packages/cli/src/ui/hooks/useTrustModify.ts（現在の信頼レベル取得、変更、保存）。
//   保存先は config/trustedFolders.ts が管理する信頼済みフォルダー設定ファイル。
// - 初回起動時に表示される別ダイアログは FolderTrustDialog.tsx（こちらは既存設定の変更用）。

// 【補足】props: onExit = ダイアログを閉じる、addItem = 履歴に警告・エラーメッセージを追加する関数。
// `UseHistoryManagerReturn['addItem']` はインデックスアクセス型で、既存の型から特定プロパティの型だけを取り出す。
interface TrustDialogProps {
  onExit: () => void;
  addItem: UseHistoryManagerReturn['addItem'];
}

// 【補足】ラジオボタンの選択肢。value / key は TrustLevel 列挙値（'TRUST_FOLDER' 等の文字列）。
const TRUST_LEVEL_ITEMS = [
  {
    label: 'Trust this folder',
    value: TrustLevel.TRUST_FOLDER,
    key: TrustLevel.TRUST_FOLDER,
  },
  {
    label: 'Trust parent folder',
    value: TrustLevel.TRUST_PARENT,
    key: TrustLevel.TRUST_PARENT,
  },
  {
    label: "Don't trust",
    value: TrustLevel.DO_NOT_TRUST,
    key: TrustLevel.DO_NOT_TRUST,
  },
];

export function TrustDialog({
  onExit,
  addItem,
}: TrustDialogProps): React.JSX.Element {
  const {
    cwd,
    currentTrustLevel,
    isInheritedTrustFromParent,
    isInheritedTrustFromIde,
    needsRestart,
    updateTrustLevel,
    commitTrustLevelChange,
  } = useTrustModify(onExit, addItem);

  // 【補足】useTrustModify() の主な戻り値:
  // - isInheritedTrustFromParent / isInheritedTrustFromIde: 親フォルダーや接続中 IDE のワークスペースから
  //   信頼を継承しているか（注意書きの表示に使う）。
  // - updateTrustLevel: 選択時に呼ぶ。実効的な信頼状態（信頼 ⇔ 非信頼）が変わらなければ即保存して閉じ、
  //   変わる場合は保存を保留して needsRestart = true にする（設定・ツール等の再読み込みに再起動が必要なため）。
  // - commitTrustLevelChange: 保留中の変更を保存し、成功なら true を返す。

  // 【補足】キー操作: Esc で閉じる。再起動が必要な状態で 'r' を押すと、保留中の変更を保存してから
  // relaunchApp() で CLI を再起動する（保存に失敗した場合は再起動しない）。
  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        onExit();
      }
      if (needsRestart && key.name === 'r') {
        if (commitTrustLevelChange()) {
          relaunchApp();
          onExit();
        }
      }
    },
    { isActive: true },
  );

  // 【補足】現在の信頼レベルに対応する選択肢を初期選択にする。未設定（見つからない）なら先頭。
  const index = TRUST_LEVEL_ITEMS.findIndex(
    (item) => item.value === currentTrustLevel,
  );
  const initialIndex = index === -1 ? 0 : index;

  // 【補足】`<>...</>` は Fragment（余分な要素を作らずに複数の要素をまとめて返す構文）。
  return (
    <>
      <Box
        borderStyle="round"
        borderColor={theme.border.default}
        flexDirection="column"
        padding={1}
      >
        <Box flexDirection="column" paddingBottom={1}>
          <Text bold>{'> '}Modify Trust Level</Text>
          <Box marginTop={1} />
          <Text>Folder: {cwd}</Text>
          <Text>
            Current Level: <Text bold>{currentTrustLevel || 'Not Set'}</Text>
          </Text>
          {isInheritedTrustFromParent && (
            <Text color={theme.text.secondary}>
              Note: This folder currently inherits trust from a parent folder. A
              more-specific trust rule here can override that decision.
            </Text>
          )}
          {isInheritedTrustFromIde && (
            <Text color={theme.text.secondary}>
              Note: This folder behaves as a trusted folder because the
              connected IDE workspace is trusted. It will remain trusted even if
              you set a different trust level here.
            </Text>
          )}
        </Box>

        <RadioButtonSelect
          items={TRUST_LEVEL_ITEMS}
          onSelect={updateTrustLevel}
          isFocused={true}
          initialIndex={initialIndex}
        />
        <Box marginTop={1}>
          <Text color={theme.text.secondary}>(Use Enter to select)</Text>
        </Box>
      </Box>
      {needsRestart && (
        <Box marginLeft={1} marginTop={1}>
          <Text color={theme.status.warning}>
            To apply the trust changes, Qwen Code must be restarted. Press
            &apos;r&apos; to restart CLI now.
          </Text>
        </Box>
      )}
    </>
  );
}
