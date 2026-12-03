/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 組み込みのダークテーマ「Tokyo Night」を定義する。
// 構成:
//  - palette: Tokyo Night 配色の元の色見本（名前付きの色）。以下の定義はすべてここから色を選ぶ。
//  - tokyoNightColors: palette の色を ColorsTheme の各役割に割り当てた基本パレット。
//    UI の意味的な色は Theme のコンストラクターがここから自動で導出する（第 5 引数を渡していないため）。
//  - new Theme(...) の第 3 引数: highlight.js のクラス名（hljs-keyword など）→ CSS スタイルの対応表。
//    コードブロックのシンタックスハイライトに使う。Ink（端末描画）では color 以外のプロパティ
//    （fontStyle、background など）は無視される（theme.ts の _buildColorMap() を参照）。
// 登録先: ui/themes/theme-manager.ts の availableThemes。

import { type ColorsTheme, Theme } from '../../theme.js';
import { interpolateColor } from '../../color-utils.js';

const palette = {
  bg: '#1a1b26',
  bg_dark: '#16161e',
  bg_dark1: '#0C0E14',
  bg_highlight: '#292e42',
  blue: '#7aa2f7',
  blue0: '#3d59a1',
  blue1: '#2ac3de',
  blue2: '#0db9d7',
  blue5: '#89ddff',
  blue6: '#b4f9f8',
  blue7: '#394b70',
  comment: '#565f89',
  cyan: '#7dcfff',
  fg: '#c0caf5',
  fg_dark: '#a9b1d6',
  fg_gutter: '#3b4261',
  green: '#9ece6a',
  green1: '#73daca',
  green2: '#41a6b5',
  magenta: '#bb9af7',
  magenta2: '#ff007c',
  orange: '#ff9e64',
  purple: '#9d7cd8',
  red: '#f7768e',
  red1: '#db4b4b',
  teal: '#1abc9c',
  yellow: '#e0af68',
  diff: {
    add: '#243e4a',
    change: '#1f2231',
    delete: '#4a272f',
  },
};

// 【補足】役割名と palette の色名は一致しないことがある（例: AccentBlue に magenta、AccentPurple に blue）。
// 役割名は UI 上の用途を表す名前であり、実際の色味とは独立している。
const tokyoNightColors: ColorsTheme = {
  type: 'dark',
  Background: palette.bg,
  Foreground: palette.fg,
  LightBlue: palette.purple,
  AccentBlue: palette.magenta,
  AccentPurple: palette.blue,
  AccentCyan: palette.cyan,
  AccentGreen: palette.teal,
  AccentYellow: palette.yellow,
  AccentRed: palette.red1,
  DiffAdded: palette.diff.add,
  DiffRemoved: palette.diff.delete,
  Comment: palette.comment,
  Gray: palette.fg_dark,
  DarkGray: palette.fg_gutter,
  FocusColor: palette.blue,
  GradientColors: [palette.blue, palette.magenta, palette.cyan],
};

export const TokyoNight: Theme = new Theme(
  'Tokyo Night',
  'dark',
  {
    hljs: {
      display: 'block',
      overflowX: 'auto',
      padding: '0.5em',
      background: palette.bg,
      color: palette.fg,
    },
    'hljs-addition': { background: palette.diff.add },
    'hljs-attr': { color: palette.green1 },
    'hljs-attribute': { color: palette.green1 },
    'hljs-brace': { color: palette.fg_dark },
    'hljs-built_in': { color: palette.blue1 },
    'hljs-builtin-symbol': { color: palette.blue1 },
    'hljs-bullet': {
      color: palette.orange,
      fontWeight: 'bold',
    },
    'hljs-char': { color: palette.green },
    'hljs-char-escape': { color: palette.magenta },
    'hljs-character': { color: palette.green },
    'hljs-class': { color: palette.blue1 },
    'hljs-class-title': { color: palette.blue1 },
    'hljs-code': { color: palette.green },
    'hljs-comment': {
      color: palette.comment,
      fontStyle: 'italic',
    },
    'hljs-computation-expression': { color: palette.cyan },
    'hljs-deletion': { background: palette.diff.delete },
    'hljs-doctag': { color: palette.yellow },
    'hljs-emphasis': { fontStyle: 'italic' },
    'hljs-function': { color: palette.blue },
    'hljs-function-dispatch': { color: palette.blue },
    'hljs-keyword': {
      color: palette.magenta,
      fontStyle: 'italic',
    },
    'hljs-label': { color: palette.blue },
    'hljs-link': { color: palette.teal },
    'hljs-literal': { color: palette.orange },
    'hljs-message-name': { color: palette.blue },
    'hljs-meta': { color: palette.cyan },
    'hljs-meta-prompt': { color: palette.fg_dark },
    'hljs-name': { color: palette.magenta },
    'hljs-named-character': { color: palette.blue1 },
    'hljs-number': { color: palette.orange },
    'hljs-operator': { color: palette.blue5 },
    'hljs-params': { color: palette.yellow },
    'hljs-property': { color: palette.green1 },
    'hljs-punctuation': { color: palette.fg_dark },
    'hljs-quote': {
      color: palette.comment,
      fontStyle: 'italic',
    },
    'hljs-regex': { color: palette.blue6 },
    'hljs-regexp': { color: palette.blue6 },
    'hljs-rest_arg': {
      color: interpolateColor(palette.yellow, palette.fg, 0.8),
    },
    'hljs-section': {
      color: palette.blue,
      fontWeight: 'bold',
    },
    'hljs-selector-attr': { color: palette.cyan },
    'hljs-selector-class': { color: palette.green1 },
    'hljs-selector-id': { color: palette.green1 },
    'hljs-selector-pseudo': { color: palette.cyan },
    'hljs-selector-tag': { color: palette.magenta },
    'hljs-string': { color: palette.green },
    'hljs-strong': { fontWeight: 'bold' },
    'hljs-subst': { color: palette.blue5 },
    'hljs-symbol': { color: palette.magenta },
    'hljs-tag': { color: palette.blue1 },
    'hljs-template-tag': { color: palette.blue5 },
    'hljs-template-variable': { color: palette.fg },
    'hljs-title': { color: palette.blue },
    'hljs-title-class': { color: palette.blue1 },
    'hljs-title-class-inherited': { color: palette.blue1 },
    'hljs-title-function': { color: palette.blue },
    'hljs-title-function-invoke': { color: palette.blue },
    'hljs-type': { color: palette.blue1 },
    'hljs-variable': { color: palette.fg },
    'hljs-variable-constant': { color: palette.orange },
    'hljs-variable-language': { color: palette.red },
  },
  tokyoNightColors,
);
