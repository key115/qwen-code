/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 組み込みテーマ「ANSI」（暗い背景向け）の定義。
// 16 進カラーコードではなく、主に Ink の色名（'blue'、'cyan' など＝ターミナルの ANSI 16 色）を使うため、
// 実際の色はユーザーのターミナルのパレット設定に従う。24bit カラー非対応の端末でも崩れにくい。
// コードのシンタックスハイライト用の対応表は、元の配色（16 進コード）を近い ANSI 色に置き換えたもの。
// theme-manager.ts の ThemeManager が組み込みテーマ一覧に登録する。
import { type ColorsTheme, Theme } from './theme.js';
import { darkSemanticColors } from './semantic-tokens.js';

// 【補足】ColorsTheme は theme.ts で定義された基本配色の型。UI の各要素の色の元になる。
const ansiColors: ColorsTheme = {
  type: 'dark',
  Background: 'black',
  Foreground: 'white',
  LightBlue: 'bluebright',
  AccentBlue: 'blue',
  AccentPurple: 'magenta',
  AccentCyan: 'cyan',
  AccentGreen: 'green',
  AccentYellow: 'yellow',
  AccentRed: 'red',
  AccentYellowDim: 'yellow',
  AccentRedDim: 'red',
  DiffAdded: '#003300',
  DiffRemoved: '#4D0000',
  Comment: 'gray',
  Gray: 'gray',
  GradientColors: ['cyan', 'green'],
};

// 【補足】Theme コンストラクタの引数: (表示名, 種類, highlight.js クラス名 → CSS スタイルの対応表,
// 基本配色, セマンティックカラー)。対応表のうち Ink の描画で使われるのは color だけ（theme.ts の _buildColorMap 参照）。
// 【補足】セマンティックカラーには ANSI 色名ではなく darkSemanticColors（16 進コードの dark 配色）を渡している。
export const ANSI: Theme = new Theme(
  'ANSI',
  'dark', // Consistent with its color palette base（基にした配色に合わせて dark とする）
  {
    hljs: {
      display: 'block',
      overflowX: 'auto',
      padding: '0.5em',
      background: 'black', // Mapped from #1E1E1E（元の色 #1E1E1E を ANSI 色に置き換え）
      color: 'white', // Mapped from #DCDCDC（元の色 #DCDCDC を ANSI 色に置き換え）
    },
    'hljs-keyword': {
      color: 'blue', // Mapped from #569CD6（元の色 #569CD6 を ANSI 色に置き換え）
    },
    'hljs-literal': {
      color: 'blue', // Mapped from #569CD6（元の色 #569CD6 を ANSI 色に置き換え）
    },
    'hljs-symbol': {
      color: 'blue', // Mapped from #569CD6（元の色 #569CD6 を ANSI 色に置き換え）
    },
    'hljs-name': {
      color: 'blue', // Mapped from #569CD6（元の色 #569CD6 を ANSI 色に置き換え）
    },
    'hljs-link': {
      color: 'blue', // Mapped from #569CD6（元の色 #569CD6 を ANSI 色に置き換え）
      // textDecoration is ignored by Theme class
      //
      // 日本語
      // Theme クラスは textDecoration を使わない。
    },
    'hljs-built_in': {
      color: 'cyan', // Mapped from #4EC9B0（元の色 #4EC9B0 を ANSI 色に置き換え）
    },
    'hljs-type': {
      color: 'cyan', // Mapped from #4EC9B0（元の色 #4EC9B0 を ANSI 色に置き換え）
    },
    'hljs-number': {
      color: 'green', // Mapped from #B8D7A3（元の色 #B8D7A3 を ANSI 色に置き換え）
    },
    'hljs-class': {
      color: 'green', // Mapped from #B8D7A3（元の色 #B8D7A3 を ANSI 色に置き換え）
    },
    'hljs-string': {
      color: 'yellow', // Mapped from #D69D85（元の色 #D69D85 を ANSI 色に置き換え）
    },
    'hljs-meta-string': {
      color: 'yellow', // Mapped from #D69D85（元の色 #D69D85 を ANSI 色に置き換え）
    },
    'hljs-regexp': {
      color: 'red', // Mapped from #9A5334（元の色 #9A5334 を ANSI 色に置き換え）
    },
    'hljs-template-tag': {
      color: 'red', // Mapped from #9A5334（元の色 #9A5334 を ANSI 色に置き換え）
    },
    'hljs-subst': {
      color: 'white', // Mapped from #DCDCDC（元の色 #DCDCDC を ANSI 色に置き換え）
    },
    'hljs-function': {
      color: 'white', // Mapped from #DCDCDC（元の色 #DCDCDC を ANSI 色に置き換え）
    },
    'hljs-title': {
      color: 'white', // Mapped from #DCDCDC（元の色 #DCDCDC を ANSI 色に置き換え）
    },
    'hljs-params': {
      color: 'white', // Mapped from #DCDCDC（元の色 #DCDCDC を ANSI 色に置き換え）
    },
    'hljs-formula': {
      color: 'white', // Mapped from #DCDCDC（元の色 #DCDCDC を ANSI 色に置き換え）
    },
    'hljs-comment': {
      color: 'green', // Mapped from #57A64A（元の色 #57A64A を ANSI 色に置き換え）
      // fontStyle is ignored by Theme class
      //
      // 日本語
      // Theme クラスは fontStyle を使わない。
    },
    'hljs-quote': {
      color: 'green', // Mapped from #57A64A（元の色 #57A64A を ANSI 色に置き換え）
      // fontStyle is ignored by Theme class
      //
      // 日本語
      // Theme クラスは fontStyle を使わない。
    },
    'hljs-doctag': {
      color: 'green', // Mapped from #608B4E（元の色 #608B4E を ANSI 色に置き換え）
    },
    'hljs-meta': {
      color: 'gray', // Mapped from #9B9B9B（元の色 #9B9B9B を ANSI 色に置き換え）
    },
    'hljs-meta-keyword': {
      color: 'gray', // Mapped from #9B9B9B（元の色 #9B9B9B を ANSI 色に置き換え）
    },
    'hljs-tag': {
      color: 'gray', // Mapped from #9B9B9B（元の色 #9B9B9B を ANSI 色に置き換え）
    },
    'hljs-variable': {
      color: 'magenta', // Mapped from #BD63C5（元の色 #BD63C5 を ANSI 色に置き換え）
    },
    'hljs-template-variable': {
      color: 'magenta', // Mapped from #BD63C5（元の色 #BD63C5 を ANSI 色に置き換え）
    },
    'hljs-attr': {
      color: 'bluebright', // Mapped from #9CDCFE（元の色 #9CDCFE を ANSI 色に置き換え）
    },
    'hljs-attribute': {
      color: 'bluebright', // Mapped from #9CDCFE（元の色 #9CDCFE を ANSI 色に置き換え）
    },
    'hljs-builtin-name': {
      color: 'bluebright', // Mapped from #9CDCFE（元の色 #9CDCFE を ANSI 色に置き換え）
    },
    'hljs-section': {
      color: 'yellow', // Mapped from gold（元の色 gold を ANSI 色に置き換え）
    },
    'hljs-emphasis': {
      // fontStyle is ignored by Theme class
      //
      // 日本語
      // Theme クラスは fontStyle を使わない。
    },
    'hljs-strong': {
      // fontWeight is ignored by Theme class
      //
      // 日本語
      // Theme クラスは fontWeight を使わない。
    },
    'hljs-bullet': {
      color: 'yellow', // Mapped from #D7BA7D（元の色 #D7BA7D を ANSI 色に置き換え）
    },
    'hljs-selector-tag': {
      color: 'yellow', // Mapped from #D7BA7D（元の色 #D7BA7D を ANSI 色に置き換え）
    },
    'hljs-selector-id': {
      color: 'yellow', // Mapped from #D7BA7D（元の色 #D7BA7D を ANSI 色に置き換え）
    },
    'hljs-selector-class': {
      color: 'yellow', // Mapped from #D7BA7D（元の色 #D7BA7D を ANSI 色に置き換え）
    },
    'hljs-selector-attr': {
      color: 'yellow', // Mapped from #D7BA7D（元の色 #D7BA7D を ANSI 色に置き換え）
    },
    'hljs-selector-pseudo': {
      color: 'yellow', // Mapped from #D7BA7D（元の色 #D7BA7D を ANSI 色に置き換え）
    },
  },
  ansiColors,
  darkSemanticColors,
);
