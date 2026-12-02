/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';

// 【補足】このファイルの役割: 新しいバージョンの Qwen Code が利用可能なときなどに、
// 警告色の枠で更新案内メッセージを表示するだけの小さな表示コンポーネント。
// - 呼び出し元: packages/cli/src/ui/layouts/DefaultAppLayout.tsx / ScreenReaderAppLayout.tsx
//   （ダイアログ非表示中かつ uiState.updateInfo があるとき）。
// - updateInfo は packages/cli/src/ui/AppContainer.tsx の状態で、ui/handleAutoUpdate.ts の
//   setUpdateHandler() 経由で設定される（更新チェック結果のメッセージ）。

interface UpdateNotificationProps {
  message: string;
}

// 【補足】React.FC 型注釈を使わず、props の型だけを指定したアロー関数で定義したコンポーネント。
// `=> (...)` は本体が式 1 つの場合の省略形で、JSX をそのまま返す。
export const UpdateNotification = ({ message }: UpdateNotificationProps) => (
  <Box
    borderStyle="round"
    borderColor={theme.status.warning}
    paddingX={1}
    marginY={1}
  >
    <Text color={theme.status.warning}>{message}</Text>
  </Box>
);
