/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: IDE（VS Code 等）内のターミナルで起動されたときに、
// 「エディタと Qwen Code を接続しますか？」と尋ねる確認ダイアログ（ナッジ）を描画する。
// - packages/cli/src/ui/components/DialogManager.tsx から描画される。
// - 結果は AppContainer.tsx の handleIdePromptComplete() に渡り、'yes' なら拡張機能の有無に応じて
//   `/ide enable` または `/ide install` スラッシュコマンドを実行し、'yes' / 'dismiss' のときは
//   設定 ide.hasSeenNudge を true にして以後表示しない。
import type { IdeInfo } from '@qwen-code/qwen-code-core';
import { Box, Text } from 'ink';
import type { RadioSelectItem } from './components/shared/RadioButtonSelect.js';
import { RadioButtonSelect } from './components/shared/RadioButtonSelect.js';
import { useKeypress } from './hooks/useKeypress.js';
import { theme } from './semantic-colors.js';

// 【補足】userSelection: 'yes'（接続する）/ 'no'（今回は接続しない）/ 'dismiss'（今後も尋ねない）。
// isExtensionPreInstalled: IDE 側のコンパニオン拡張がすでに導入済みと推定されるか。
export type IdeIntegrationNudgeResult = {
  userSelection: 'yes' | 'no' | 'dismiss';
  isExtensionPreInstalled: boolean;
};

interface IdeIntegrationNudgeProps {
  ide: IdeInfo;
  onComplete: (result: IdeIntegrationNudgeResult) => void;
}

export function IdeIntegrationNudge({
  ide,
  onComplete,
}: IdeIntegrationNudgeProps) {
  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        onComplete({
          userSelection: 'no',
          isExtensionPreInstalled: false,
        });
      }
    },
    { isActive: true },
  );

  const { displayName: ideName } = ide;
  // 【補足】`!!` は値を boolean に変換するイディオム。SANDBOX 環境変数はサンドボックス（コンテナ）内で
  // 実行中のときに設定される。
  const isInSandbox = !!process.env['SANDBOX'];
  // Assume extension is already installed if the env variables are set.
  // 環境変数が設定されていれば、拡張機能はすでにインストール済みとみなす。
  // 【補足】IDE コンパニオン拡張は統合ターミナルにこれらの環境変数（IDE サーバーのポートとワークスペースパス）を
  // 注入するため、両方が存在すれば拡張が動作していると推定できる。
  const isExtensionPreInstalled =
    !!process.env['QWEN_CODE_IDE_SERVER_PORT'] &&
    !!process.env['QWEN_CODE_IDE_WORKSPACE_PATH'];

  const OPTIONS: Array<RadioSelectItem<IdeIntegrationNudgeResult>> = [
    {
      label: 'Yes',
      value: {
        userSelection: 'yes',
        isExtensionPreInstalled,
      },
      key: 'Yes',
    },
    {
      label: 'No (esc)',
      value: {
        userSelection: 'no',
        isExtensionPreInstalled,
      },
      key: 'No (esc)',
    },
    {
      label: "No, don't ask again",
      value: {
        userSelection: 'dismiss',
        isExtensionPreInstalled,
      },
      key: "No, don't ask again",
    },
  ];

  // 【補足】説明文を状況別に切り替える。
  // 1. サンドボックス内: ホスト側での手動設定が必要である旨を案内。
  // 2. 拡張導入済み: 接続するとファイル参照や diff 表示ができる旨を案内。
  // 3. 未導入: Yes を選ぶと拡張機能をインストールする旨を案内。
  // `ideName ?? 'editor'` の `??`（Null 合体演算子）は null/undefined のときだけ右辺を使う。
  const installText = isInSandbox
    ? `Note: In sandbox environments, IDE integration requires manual setup on the host system. If you select Yes, you'll receive instructions on how to set this up.`
    : isExtensionPreInstalled
      ? `If you select Yes, the CLI will connect to your ${
          ideName ?? 'editor'
        } and have access to your open files and display diffs directly.`
      : `If you select Yes, we'll install an extension that allows the CLI to access your open files and display diffs directly in ${
          ideName ?? 'your editor'
        }.`;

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
          <Text color={theme.status.warning}>{'> '}</Text>
          {`Do you want to connect ${ideName ?? 'your editor'} to Qwen Code?`}
        </Text>
        <Text color={theme.text.secondary}>{installText}</Text>
      </Box>
      <RadioButtonSelect items={OPTIONS} onSelect={onComplete} />
    </Box>
  );
}
