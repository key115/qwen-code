/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「セマンティックカラー（semantic colors）」の型と、基本配色から作った既定値を定義する。
// セマンティックカラーとは「赤」「青」のような具体的な色ではなく、「エラー表示」「リンク」「枠線」のように
// 用途（意味）で名前を付けた色のこと。UI コンポーネントは ui/semantic-colors.ts 経由でこれを参照するため、
// テーマを切り替えても各コンポーネントのコードを変える必要がない。
// 既定値は theme.ts の lightTheme / darkTheme / ansiTheme（ColorsTheme 型の基本配色）から組み立てる。
// 使用箇所: qwen-dark.ts / qwen-light.ts / ansi.ts / ansi-light.ts が Theme のコンストラクタに渡す。
// 【補足】ansiSemanticColors は packages/cli/src 内では参照されていない（ansi.ts も darkSemanticColors を使う）。
import { lightTheme, darkTheme, ansiTheme } from './theme.js';

// 【補足】TypeScript の interface は型の形だけを定義する（実行時には存在しない）。
// Java と違い、同じ形のオブジェクトリテラルなら implements なしで代入できる（構造的型付け）。
export interface SemanticColors {
  text: {
    primary: string;
    secondary: string;
    link: string;
    accent: string;
    code: string;
  };
  background: {
    primary: string;
    diff: {
      added: string;
      removed: string;
    };
  };
  border: {
    default: string;
    focused: string;
  };
  ui: {
    comment: string;
    symbol: string;
    gradient: string[] | undefined;
  };
  status: {
    error: string;
    success: string;
    warning: string;
    // Dim variants for less intense UI elements
    // 控えめに見せたい UI 要素用の、彩度・明度を落とした色
    errorDim: string;
    warningDim: string;
  };
}

// 【補足】以下 3 つの定数は、基本配色（ColorsTheme）の各色を用途別に割り当てたもの。
// theme.ts の Theme コンストラクタが semanticColors 未指定時に作る既定値とは、ui.comment（Comment か Gray か）
// と ui.symbol（Gray か AccentCyan か）の割り当てが異なる点に注意。
export const lightSemanticColors: SemanticColors = {
  text: {
    primary: lightTheme.Foreground,
    secondary: lightTheme.Gray,
    link: lightTheme.AccentBlue,
    accent: lightTheme.AccentPurple,
    code: lightTheme.LightBlue,
  },
  background: {
    primary: lightTheme.Background,
    diff: {
      added: lightTheme.DiffAdded,
      removed: lightTheme.DiffRemoved,
    },
  },
  border: {
    default: lightTheme.Gray,
    focused: lightTheme.AccentBlue,
  },
  ui: {
    comment: lightTheme.Comment,
    symbol: lightTheme.Gray,
    gradient: lightTheme.GradientColors,
  },
  status: {
    error: lightTheme.AccentRed,
    success: lightTheme.AccentGreen,
    warning: lightTheme.AccentYellow,
    errorDim: lightTheme.AccentRedDim,
    warningDim: lightTheme.AccentYellowDim,
  },
};

export const darkSemanticColors: SemanticColors = {
  text: {
    primary: darkTheme.Foreground,
    secondary: darkTheme.Gray,
    link: darkTheme.AccentBlue,
    accent: darkTheme.AccentPurple,
    code: darkTheme.LightBlue,
  },
  background: {
    primary: darkTheme.Background,
    diff: {
      added: darkTheme.DiffAdded,
      removed: darkTheme.DiffRemoved,
    },
  },
  border: {
    default: darkTheme.Gray,
    focused: darkTheme.AccentBlue,
  },
  ui: {
    comment: darkTheme.Comment,
    symbol: darkTheme.Gray,
    gradient: darkTheme.GradientColors,
  },
  status: {
    error: darkTheme.AccentRed,
    success: darkTheme.AccentGreen,
    warning: darkTheme.AccentYellow,
    errorDim: darkTheme.AccentRedDim,
    warningDim: darkTheme.AccentYellowDim,
  },
};

export const ansiSemanticColors: SemanticColors = {
  text: {
    primary: ansiTheme.Foreground,
    secondary: ansiTheme.Gray,
    link: ansiTheme.AccentBlue,
    accent: ansiTheme.AccentPurple,
    code: ansiTheme.LightBlue,
  },
  background: {
    primary: ansiTheme.Background,
    diff: {
      added: ansiTheme.DiffAdded,
      removed: ansiTheme.DiffRemoved,
    },
  },
  border: {
    default: ansiTheme.Gray,
    focused: ansiTheme.AccentBlue,
  },
  ui: {
    comment: ansiTheme.Comment,
    symbol: ansiTheme.Gray,
    gradient: ansiTheme.GradientColors,
  },
  status: {
    error: ansiTheme.AccentRed,
    success: ansiTheme.AccentGreen,
    warning: ansiTheme.AccentYellow,
    errorDim: ansiTheme.AccentRedDim,
    warningDim: ansiTheme.AccentYellowDim,
  },
};
