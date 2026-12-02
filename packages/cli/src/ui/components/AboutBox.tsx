/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import type { ExtendedSystemInfo } from '../systemInfo.js';
import { getSystemInfoFields } from '../systemInfoFields.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: /about（ステータス表示）の結果を、角丸枠の中に
// 「ラベル | 値」の 2 列表で描画する Ink（ターミナル用 React レンダラー）コンポーネント。
// 表示項目の組み立ては ../systemInfoFields.ts の getSystemInfoFields() に任せ、ここは見た目だけを担う。
// 主な呼び出し元: components/HistoryItemDisplay.tsx（履歴アイテムの systemInfo を描画）、
// components/SettingsDialog.tsx。

// 【補足】`A & { ... }` は交差型（intersection type）。ExtendedSystemInfo の全プロパティに
// 任意の width を加えた型になる（Java でいう「継承して 1 フィールド追加」に近いが、型の合成で表す）。
type AboutBoxProps = ExtendedSystemInfo & {
  width?: number;
};

// 【補足】引数の分割代入 `{ width, ...props }` で width だけ取り出し、残り（システム情報）を props にまとめる。
export const AboutBox: React.FC<AboutBoxProps> = ({ width, ...props }) => {
  const fields = getSystemInfoFields(props);

  // 【補足】'Auth' 行の手前だけ marginTop=1 を入れ、バージョン/実行環境の塊と
  // 認証・モデル情報の塊を視覚的に区切っている。ラベルは翻訳済みなので比較側も t('Auth') を使う。
  return (
    <Box
      borderStyle="round"
      borderColor={theme.border.default}
      flexDirection="column"
      padding={1}
      width={width}
    >
      <Box marginBottom={1}>
        <Text bold color={theme.text.accent}>
          {t('Status')}
        </Text>
      </Box>
      {fields.map((field) => (
        <Box
          key={field.label}
          flexDirection="row"
          marginTop={field.label === t('Auth') ? 1 : 0}
        >
          <Box width="35%">
            <Text bold color={theme.text.link}>
              {field.label}
            </Text>
          </Box>
          <Box>
            <Text color={theme.text.primary}>{field.value}</Text>
          </Box>
        </Box>
      ))}
    </Box>
  );
};
