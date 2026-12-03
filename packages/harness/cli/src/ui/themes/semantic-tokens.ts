/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「意味ごとの色」（セマンティックカラー、semantic colors）の型と既定値を定義する。
// UI コンポーネントは「青」「赤」のような具体色ではなく text.link や status.error のような
// 用途名で色を参照するので、テーマを切り替えても各コンポーネントを書き換えずに済む。
// 各テーマの Theme インスタンスが semanticColors を持ち（theme.ts の Theme コンストラクターで
// 未指定ならパレットから自動導出）、theme-manager.ts を経由して ui/semantic-colors.ts の theme オブジェクトとして参照される。
import { lightTheme, darkTheme } from './theme.js';

// 【補足】TypeScript の interface は入れ子のオブジェクト構造をそのまま型として書ける
// （Java なら入れ子クラスを作るところ）。`selection?:` の `?` は省略可能なプロパティを表す。
export interface SemanticColors {
  text: {
    primary: string;
    secondary: string;
    link: string;
    accent: string;
    response: string;
  };
  background: {
    primary: string;
    message: string;
    focus: string;
    diff: {
      added: string;
      removed: string;
    };
  };
  border: {
    default: string;
    input: string;
  };
  ui: {
    comment: string;
    symbol: string;
    active: string;
    dark: string;
    focus: string;
    gradient: string[] | undefined;
    /** Optional product palette for interactive emphasis, separate from success. */
    // 操作可能な要素の強調に製品が任意で指定するパレット。
    // 成功を示す配色とは別に扱う。
    selection?: string;
    selectionGradient?: string[];
  };
  status: {
    error: string;
    success: string;
    warning: string;
  };
  agent: {
    red: string;
    blue: string;
    green: string;
    yellow: string;
    purple: string;
    orange: string;
    pink: string;
    cyan: string;
    /** Foreground color for text on agent color badges (should contrast with badge bg). */
    // エージェントの色付きバッジ内の文字色。
    // バッジの背景色とのコントラストが必要。
    badgeText: string;
  };
}

// 【補足】lightTheme（明色の基本パレット）から機械的に作った既定のセマンティックカラー。
// 末尾の `!`（非 null アサーション）は、省略可能な項目だが lightTheme では必ず値があることをコンパイラーに伝えるもの。
export const lightSemanticColors: SemanticColors = {
  text: {
    primary: lightTheme.Foreground,
    secondary: lightTheme.Gray,
    link: lightTheme.AccentBlue,
    accent: lightTheme.AccentPurple,
    response: lightTheme.Foreground,
  },
  background: {
    primary: lightTheme.Background,
    message: lightTheme.MessageBackground!,
    focus: lightTheme.FocusBackground!,
    diff: {
      added: lightTheme.DiffAdded,
      removed: lightTheme.DiffRemoved,
    },
  },
  border: {
    default: lightTheme.DarkGray,
    input: lightTheme.InputBackground!,
  },
  ui: {
    comment: lightTheme.Comment,
    symbol: lightTheme.Gray,
    active: lightTheme.AccentBlue,
    dark: lightTheme.DarkGray,
    focus: lightTheme.AccentGreen,
    gradient: lightTheme.GradientColors,
  },
  status: {
    error: lightTheme.AccentRed,
    success: lightTheme.AccentGreen,
    warning: lightTheme.AccentYellow,
  },
  agent: {
    red: lightTheme.AgentRed!,
    blue: lightTheme.AgentBlue!,
    green: lightTheme.AgentGreen!,
    yellow: lightTheme.AgentYellow!,
    purple: lightTheme.AgentPurple!,
    orange: lightTheme.AgentOrange!,
    pink: lightTheme.AgentPink!,
    cyan: lightTheme.AgentCyan!,
    badgeText: '#FFFFFF',
  },
};

// 【補足】darkTheme（暗色の基本パレット）から作った既定値。lightSemanticColors と同じ構造で、
// バッジ文字色だけ暗い背景向けの配色に合わせて '#000000' にしている。
export const darkSemanticColors: SemanticColors = {
  text: {
    primary: darkTheme.Foreground,
    secondary: darkTheme.Gray,
    link: darkTheme.AccentBlue,
    accent: darkTheme.AccentPurple,
    response: darkTheme.Foreground,
  },
  background: {
    primary: darkTheme.Background,
    message: darkTheme.MessageBackground!,
    focus: darkTheme.FocusBackground!,
    diff: {
      added: darkTheme.DiffAdded,
      removed: darkTheme.DiffRemoved,
    },
  },
  border: {
    default: darkTheme.DarkGray,
    input: darkTheme.InputBackground!,
  },
  ui: {
    comment: darkTheme.Comment,
    symbol: darkTheme.Gray,
    active: darkTheme.AccentBlue,
    dark: darkTheme.DarkGray,
    focus: darkTheme.AccentGreen,
    gradient: darkTheme.GradientColors,
  },
  status: {
    error: darkTheme.AccentRed,
    success: darkTheme.AccentGreen,
    warning: darkTheme.AccentYellow,
  },
  agent: {
    red: darkTheme.AgentRed!,
    blue: darkTheme.AgentBlue!,
    green: darkTheme.AgentGreen!,
    yellow: darkTheme.AgentYellow!,
    purple: darkTheme.AgentPurple!,
    orange: darkTheme.AgentOrange!,
    pink: darkTheme.AgentPink!,
    cyan: darkTheme.AgentCyan!,
    badgeText: '#000000',
  },
};
