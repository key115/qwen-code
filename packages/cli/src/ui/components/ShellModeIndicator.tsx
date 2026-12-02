/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Text } from 'ink';
import { theme } from '../semantic-colors.js';

// 【補足】このファイルの役割: シェルモード（入力欄で `!` を打って有効化する、入力をそのまま
// シェルコマンドとして実行するモード）が有効なときに表示する小さなインジケーター。
// packages/cli/src/ui/components/Footer.tsx から、シェルモード中（より優先度の高い通知表示が無いとき）に描画される。
// 状態は持たず、色は semantic-colors のテーマから取得するだけの純粋な表示コンポーネント。

// 【補足】React.FC は「props を受け取り JSX を返す関数コンポーネント」の型。
// Java のクラスベース UI と違い、関数そのものがコンポーネントになる。
export const ShellModeIndicator: React.FC = () => (
  <Text color={theme.ui.symbol}>
    shell mode enabled
    <Text color={theme.text.secondary}> (esc to disable)</Text>
  </Text>
);
