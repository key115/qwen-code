/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Box, Text } from 'ink';
import type React from 'react';
import { useEffect } from 'react';
import { theme } from '../semantic-colors.js';
import type { RadioSelectItem } from './shared/RadioButtonSelect.js';
import { RadioButtonSelect } from './shared/RadioButtonSelect.js';
import { useKeypress } from '../hooks/useKeypress.js';
import * as process from 'node:process';
import * as path from 'node:path';
import { relaunchApp } from '../../utils/processUtils.js';

// 【補足】このファイルの役割: フォルダ信頼（Folder Trust）機能の確認ダイアログ。
// 信頼されていないフォルダでは、プロジェクト内の設定・コマンド等による意図しない実行を防ぐため機能が制限される。
// 起動時に現在のフォルダを「信頼する / 親フォルダごと信頼する / 信頼しない」から選ばせる。
// 選択結果は hooks/useFolderTrust.ts が保存し、信頼状態が変わって再起動が必要なら isRestarting を立てる。
// isRestarting になると、このダイアログが relaunchApp()（utils/processUtils.ts）でアプリを再起動する。
// 主な呼び出し元: components/DialogManager.tsx（onSelect は uiActions.handleFolderTrustSelect）。

// 【補足】TypeScript の文字列 enum。値（'trust_folder' 等）は設定ファイルへの保存などにそのまま使える。
export enum FolderTrustChoice {
  TRUST_FOLDER = 'trust_folder',
  TRUST_PARENT = 'trust_parent',
  DO_NOT_TRUST = 'do_not_trust',
}

interface FolderTrustDialogProps {
  onSelect: (choice: FolderTrustChoice) => void;
  isRestarting?: boolean;
}

export const FolderTrustDialog: React.FC<FolderTrustDialogProps> = ({
  onSelect,
  isRestarting,
}) => {
  // 【補足】isRestarting になったら 250ms 待ってから再起動する。待つのは「再起動中...」の表示を
  // 一度描画させるためと思われる【推測】。relaunchApp は終了時クリーンアップを行った後に
  // プロセスを置き換え（execve）るか、親プロセスに再起動を依頼して終了する。
  useEffect(() => {
    const doRelaunch = async () => {
      if (isRestarting) {
        setTimeout(async () => {
          await relaunchApp();
        }, 250);
      }
    };
    doRelaunch();
  }, [isRestarting]);

  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        onSelect(FolderTrustChoice.DO_NOT_TRUST);
      }
    },
    { isActive: !isRestarting },
  );

  // 【補足】ラベル表示用に、カレントディレクトリ名とその親ディレクトリ名だけを取り出す。
  const dirName = path.basename(process.cwd());
  const parentFolder = path.basename(path.dirname(process.cwd()));

  const options: Array<RadioSelectItem<FolderTrustChoice>> = [
    {
      label: `Trust folder (${dirName})`,
      value: FolderTrustChoice.TRUST_FOLDER,
      key: `Trust folder (${dirName})`,
    },
    {
      label: `Trust parent folder (${parentFolder})`,
      value: FolderTrustChoice.TRUST_PARENT,
      key: `Trust parent folder (${parentFolder})`,
    },
    {
      label: "Don't trust (esc)",
      value: FolderTrustChoice.DO_NOT_TRUST,
      key: "Don't trust (esc)",
    },
  ];

  return (
    <Box flexDirection="column">
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={theme.status.warning}
        padding={1}
        width="100%"
        marginLeft={1}
      >
        <Box flexDirection="column" marginBottom={1}>
          <Text bold color={theme.text.primary}>
            Do you trust this folder?
          </Text>
          <Text color={theme.text.primary}>
            Trusting a folder allows Qwen Code to execute commands it suggests.
            This is a security feature to prevent accidental execution in
            untrusted directories.
          </Text>
        </Box>

        <RadioButtonSelect
          items={options}
          onSelect={onSelect}
          isFocused={!isRestarting}
        />
      </Box>
      {isRestarting && (
        <Box marginLeft={1} marginTop={1}>
          <Text color={theme.status.warning}>
            Qwen Code is restarting to apply the trust changes...
          </Text>
        </Box>
      )}
    </Box>
  );
};
