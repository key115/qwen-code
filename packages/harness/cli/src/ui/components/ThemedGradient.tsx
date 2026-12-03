/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 現在のテーマ（配色設定）に応じて、文字をグラデーションで表示する <Text> の代替コンポーネント。
// Header.tsx（起動時のロゴ）や StatsDisplay.tsx（終了時サマリーの見出し）から使われる。
// テーマの ui.gradient の色数で表示を切り替える: 2 色以上 → グラデーション、1 色 → その単色、未定義/空 → アクセント色。
import type React from 'react';
import { Text, type TextProps } from 'ink';
import Gradient from './InkGradient.js';
import { theme } from '../semantic-colors.js';

export const ThemedGradient: React.FC<TextProps> = ({ children, ...props }) => {
  const gradient = theme.ui.gradient;

  // 【補足】グラデーションは最低 2 色ないと作れないため、2 色以上のときだけ Gradient で包む。
  // `{ children, ...props }` は残余プロパティ（rest）の分割代入で、children 以外の Text 用 props（bold 等）をまとめて引き継ぐ。
  if (gradient && gradient.length >= 2) {
    return (
      <Gradient colors={gradient}>
        <Text {...props}>{children}</Text>
      </Gradient>
    );
  }

  if (gradient && gradient.length === 1) {
    return (
      <Text color={gradient[0]} {...props}>
        {children}
      </Text>
    );
  }

  // Fallback to accent color if no gradient
  // グラデーションがなければアクセント色を使う。
  return (
    <Text color={theme.text.accent} {...props}>
      {children}
    </Text>
  );
};
