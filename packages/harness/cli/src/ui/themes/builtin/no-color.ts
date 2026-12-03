/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 色を一切付けないテーマ「NoColor」の定義。
// 環境変数 NO_COLOR が設定されているとき、theme-manager.ts（ThemeManager.getActiveTheme）が
// ユーザーの選択に関係なくこのテーマを返す（NO_COLOR は色出力を止めるための慣習的な環境変数）。
// すべての色を空文字列 '' にしており、Ink は '' を「色指定なし」として端末の既定色で描画する。
// ハイライト表では色の代わりに太字・斜体・下線などの文字装飾だけで区別する。
import { Theme, type ColorsTheme } from '../theme.js';
import type { SemanticColors } from '../semantic-tokens.js';

const noColorColorsTheme: ColorsTheme = {
  type: 'ansi',
  Background: '',
  Foreground: '',
  LightBlue: '',
  AccentBlue: '',
  AccentPurple: '',
  AccentCyan: '',
  AccentGreen: '',
  AccentYellow: '',
  AccentRed: '',
  DiffAdded: '',
  DiffRemoved: '',
  Comment: '',
  Gray: '',
  DarkGray: '',
  InputBackground: '',
  MessageBackground: '',
  FocusBackground: '',
};

const noColorSemanticColors: SemanticColors = {
  text: {
    primary: '',
    secondary: '',
    link: '',
    accent: '',
    response: '',
  },
  background: {
    primary: '',
    message: '',
    focus: '',
    diff: {
      added: '',
      removed: '',
    },
  },
  border: {
    default: '',
    input: '',
  },
  ui: {
    comment: '',
    symbol: '',
    active: '',
    dark: '',
    focus: '',
    gradient: [],
  },
  status: {
    error: '',
    success: '',
    warning: '',
  },
  agent: {
    red: '',
    blue: '',
    green: '',
    yellow: '',
    purple: '',
    orange: '',
    pink: '',
    cyan: '',
    badgeText: '',
  },
};

export const NoColorTheme: Theme = new Theme(
  'NoColor',
  'dark',
  {
    hljs: {
      display: 'block',
      overflowX: 'auto',
      padding: '0.5em',
    },
    'hljs-keyword': {},
    'hljs-literal': {},
    'hljs-symbol': {},
    'hljs-name': {},
    'hljs-link': {
      textDecoration: 'underline',
    },
    'hljs-built_in': {},
    'hljs-type': {},
    'hljs-number': {},
    'hljs-class': {},
    'hljs-string': {},
    'hljs-meta-string': {},
    'hljs-regexp': {},
    'hljs-template-tag': {},
    'hljs-subst': {},
    'hljs-function': {},
    'hljs-title': {},
    'hljs-params': {},
    'hljs-formula': {},
    'hljs-comment': {
      fontStyle: 'italic',
    },
    'hljs-quote': {
      fontStyle: 'italic',
    },
    'hljs-doctag': {},
    'hljs-meta': {},
    'hljs-meta-keyword': {},
    'hljs-tag': {},
    'hljs-variable': {},
    'hljs-template-variable': {},
    'hljs-attr': {},
    'hljs-attribute': {},
    'hljs-builtin-name': {},
    'hljs-section': {},
    'hljs-emphasis': {
      fontStyle: 'italic',
    },
    'hljs-strong': {
      fontWeight: 'bold',
    },
    'hljs-bullet': {},
    'hljs-selector-tag': {},
    'hljs-selector-id': {},
    'hljs-selector-class': {},
    'hljs-selector-attr': {},
    'hljs-selector-pseudo': {},
    'hljs-addition': {
      display: 'inline-block',
      width: '100%',
    },
    'hljs-deletion': {
      display: 'inline-block',
      width: '100%',
    },
  },
  noColorColorsTheme,
  noColorSemanticColors,
);
