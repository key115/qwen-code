/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import { SCREEN_READER_USER_PREFIX } from '../../textConstants.js';
import { PrefixedMessage } from './PrefixedMessage.js';
import { useConfig } from '../../contexts/ConfigContext.js';

// 【補足】このファイルの役割: 「ステアリングヒント（steering hint）」を会話履歴に表示するコンポーネント。
// ステアリングヒント = エージェントが作業中に、ユーザーが割り込みで送る方針修正の指示。
// AppContainer.tsx の handleHintSubmit() が injectionService.addInjection(..., 'user_steering') で
// 実行中のエージェントに指示を差し込み、同時に type:'hint' の履歴項目を追加する。それをここで描画する。
// 呼び出し元: HistoryItemDisplay.tsx。通常のユーザー発言と区別するため 💡 と斜体・アクセント色で表示する。

interface HintMessageProps {
  text: string;
}

export const HintMessage: React.FC<HintMessageProps> = ({ text }) => {
  const prefix = '💡 ';
  // 【補足】JS の length は UTF-16 単位の長さ。絵文字 💡 はサロゲートペアで 2、空白と合わせて 3 になる。
  const prefixWidth = prefix.length;
  const config = useConfig();
  // 【補足】背景色付きでメッセージを表示するかどうかのユーザー設定。
  const useBackgroundColor = config.getUseBackgroundColor();

  return (
    <PrefixedMessage
      prefix={
        <Text color={theme.text.accent} aria-label={SCREEN_READER_USER_PREFIX}>
          {prefix}
        </Text>
      }
      prefixWidth={prefixWidth}
      background={{ baseColor: theme.background.message }}
      useBackgroundColor={useBackgroundColor}
    >
      <Text wrap="wrap" italic color={theme.text.accent}>
        {`Steering Hint: ${text}`}
      </Text>
    </PrefixedMessage>
  );
};
