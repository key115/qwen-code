/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shades of Purple Theme — for Highlight.js.
 * @author Ahmad Awais <https://twitter.com/mrahmadawais/>
 */
// Highlight.js 向けの Shades of Purple テーマ。
// 【補足】このファイルの役割: 組み込みのダークテーマ「Shades Of Purple」（Shades of Purple 配色）を定義する。
// 構成は 2 つ:
//  1. shadesOfPurpleColors: テーマの基本パレット（ColorsTheme）。UI の文字色・枠線・差分表示などの意味的な色
//     （semantic colors）は、Theme のコンストラクターがこのパレットから自動で導出する。
//  2. new Theme(...) の第 3 引数: highlight.js のクラス名（hljs-keyword など）→ CSS スタイルの対応表。
//     コードブロックのシンタックスハイライトに使う。Ink（端末描画）では color 以外のプロパティ
//     （fontStyle、background など）は無視される（theme.ts の _buildColorMap() を参照）。
// 登録先: ui/themes/theme-manager.ts の availableThemes。ユーザーは /theme などでテーマ名 'Shades Of Purple' を選べる。
import { type ColorsTheme, Theme } from '../../theme.js';
import { interpolateColor } from '../../color-utils.js';

const shadesOfPurpleColors: ColorsTheme = {
  type: 'dark',
  // Required colors for ColorsTheme interface
  // ColorsTheme インターフェースで必須の色。
  Background: '#1e1e3f', // Main background in the VSCode terminal.（VS Code の端末で使う主な背景色。）
  Foreground: '#e3dfff', // Default text color (hljs, hljs-subst)（テキストの既定色（hljs、hljs-subst）。）
  LightBlue: '#847ace', // Light blue/purple accent（明るい青紫のアクセント。）
  AccentBlue: '#a599e9', // Borders, secondary blue（枠線に使う補助色の青。）
  AccentPurple: '#ac65ff', // Comments (main purple)（コメントに使う主な紫。）
  AccentCyan: '#a1feff', // Names（名前。）
  AccentGreen: '#A5FF90', // Strings and many others（文字列のほか、多くの要素に使う色。）
  AccentYellow: '#fad000', // Title, main yellow（タイトルに使う主な黄色。）
  AccentRed: '#ff628c', // Error/deletion accent（エラーと削除のアクセント色。）
  DiffAdded: '#383E45',
  DiffRemoved: '#572244',
  Comment: '#B362FF', // Comment color (same as AccentPurple)（コメントの色（AccentPurple と同じ）。）
  Gray: '#726c86', // Gray color（灰色のテキストに使う色。）
  // 【補足】DarkGray は Gray と背景色を 50% ずつ混ぜた中間色（interpolateColor の第 3 引数が混合率）。
  // 目立たせたくない枠線などに使われる。
  DarkGray: interpolateColor('#726c86', '#2d2b57', 0.5),
  GradientColors: ['#4d21fc', '#847ace', '#ff628c'],
};

// Additional colors from CSS that don't fit in the ColorsTheme interface
// ColorsTheme インターフェースに収まらない、CSS 由来の追加色。
const additionalColors = {
  AccentYellowAlt: '#f8d000', // Attr yellow (slightly different)（属性に使う、少し色味の異なる黄色。）
  AccentOrange: '#fb9e00', // Keywords, built_in, meta（キーワード、組み込み要素（built_in）、メタ要素。）
  AccentPink: '#fa658d', // Numbers, literals（数値とリテラル。）
  AccentLightPurple: '#c991ff', // For params and properties（引数とプロパティに使う色。）
  AccentDarkPurple: '#6943ff', // For operators（演算子に使う色。）
  AccentTeal: '#2ee2fa', // For special constructs（特殊な構文に使う色。）
};

// 【補足】Theme の引数は順に（テーマ名, 種類 'dark', hljs クラス→スタイルの対応表, 基本パレット）。
// 意味的な色（第 5 引数 semanticColors）を省略しているので、shadesOfPurpleColors から自動で導出される。
export const ShadesOfPurple = new Theme(
  'Shades Of Purple',
  'dark',
  {
    // Base styles
    // 基本スタイル。
    hljs: {
      display: 'block',
      overflowX: 'auto',
      background: shadesOfPurpleColors.Background,
      color: shadesOfPurpleColors.Foreground,
    },

    // Title elements
    // タイトル要素。
    'hljs-title': {
      color: shadesOfPurpleColors.AccentYellow,
      fontWeight: 'normal',
    },

    // Names
    // 名前。
    'hljs-name': {
      color: shadesOfPurpleColors.AccentCyan,
      fontWeight: 'normal',
    },

    // Tags
    // タグ。
    'hljs-tag': {
      color: shadesOfPurpleColors.Foreground,
    },

    // Attributes
    // 属性（attribute）の色。
    'hljs-attr': {
      color: additionalColors.AccentYellowAlt,
      fontStyle: 'italic',
    },

    // Built-ins, selector tags, sections
    // 組み込み要素、セレクターのタグ、セクション。
    'hljs-built_in': {
      color: additionalColors.AccentOrange,
    },
    'hljs-selector-tag': {
      color: additionalColors.AccentOrange,
      fontWeight: 'normal',
    },
    'hljs-section': {
      color: additionalColors.AccentOrange,
    },

    // Keywords
    // キーワード。
    'hljs-keyword': {
      color: additionalColors.AccentOrange,
      fontWeight: 'normal',
    },

    // Default text and substitutions
    // 既定のテキストと置換部分。
    'hljs-subst': {
      color: shadesOfPurpleColors.Foreground,
    },

    // Strings and related elements (all green)
    // 文字列と関連要素はすべて緑。
    'hljs-string': {
      color: shadesOfPurpleColors.AccentGreen,
    },
    'hljs-attribute': {
      color: shadesOfPurpleColors.AccentGreen,
    },
    'hljs-symbol': {
      color: shadesOfPurpleColors.AccentGreen,
    },
    'hljs-bullet': {
      color: shadesOfPurpleColors.AccentGreen,
    },
    'hljs-addition': {
      color: shadesOfPurpleColors.AccentGreen,
    },
    'hljs-code': {
      color: shadesOfPurpleColors.AccentGreen,
    },
    'hljs-regexp': {
      color: shadesOfPurpleColors.AccentGreen,
    },
    'hljs-selector-class': {
      color: shadesOfPurpleColors.AccentGreen,
    },
    'hljs-selector-attr': {
      color: shadesOfPurpleColors.AccentGreen,
    },
    'hljs-selector-pseudo': {
      color: shadesOfPurpleColors.AccentGreen,
    },
    'hljs-template-tag': {
      color: shadesOfPurpleColors.AccentGreen,
    },
    'hljs-quote': {
      color: shadesOfPurpleColors.AccentGreen,
    },
    'hljs-deletion': {
      color: shadesOfPurpleColors.AccentRed,
    },

    // Meta elements
    // メタ要素。
    'hljs-meta': {
      color: additionalColors.AccentOrange,
    },
    'hljs-meta-string': {
      color: additionalColors.AccentOrange,
    },

    // Comments
    // コメント。
    'hljs-comment': {
      color: shadesOfPurpleColors.AccentPurple,
    },

    // Literals and numbers
    // リテラルと数値。
    'hljs-literal': {
      color: additionalColors.AccentPink,
      fontWeight: 'normal',
    },
    'hljs-number': {
      color: additionalColors.AccentPink,
    },

    // Emphasis and strong
    // 強調と強い強調。
    'hljs-emphasis': {
      fontStyle: 'italic',
    },
    'hljs-strong': {
      fontWeight: 'bold',
    },

    // Diff-specific classes
    // 差分表示専用のクラス。
    'hljs-diff': {
      color: shadesOfPurpleColors.Foreground,
    },
    'hljs-meta.hljs-diff': {
      color: shadesOfPurpleColors.AccentBlue,
    },
    'hljs-ln': {
      color: shadesOfPurpleColors.Gray,
    },

    // Additional elements that might be needed
    // 必要に応じて使う追加の要素。
    'hljs-type': {
      color: shadesOfPurpleColors.AccentYellow,
      fontWeight: 'normal',
    },
    'hljs-variable': {
      color: shadesOfPurpleColors.AccentYellow,
    },
    'hljs-template-variable': {
      color: shadesOfPurpleColors.AccentGreen,
    },
    'hljs-function .hljs-keyword': {
      color: additionalColors.AccentOrange,
    },
    'hljs-link': {
      color: shadesOfPurpleColors.LightBlue,
    },
    'hljs-doctag': {
      fontWeight: 'bold',
    },

    // Function parameters
    // 関数の仮引数。
    'hljs-params': {
      color: additionalColors.AccentLightPurple,
      fontStyle: 'italic',
    },

    // Class definitions
    // クラス定義。
    'hljs-class': {
      color: shadesOfPurpleColors.AccentCyan,
      fontWeight: 'bold',
    },

    // Function definitions
    // 関数定義の色。
    'hljs-function': {
      color: shadesOfPurpleColors.AccentCyan,
    },

    // Object properties
    // オブジェクトのプロパティ。
    'hljs-property': {
      color: shadesOfPurpleColors.AccentBlue,
    },

    // Operators
    // 演算子の色。
    'hljs-operator': {
      color: additionalColors.AccentDarkPurple,
    },

    // Punctuation (if supported by the parser)
    // 句読記号（パーサーが対応する場合）。
    'hljs-punctuation': {
      color: shadesOfPurpleColors.Gray,
    },

    // CSS ID selectors
    // CSS の ID セレクター。
    'hljs-selector-id': {
      color: shadesOfPurpleColors.AccentYellow,
      fontWeight: 'bold',
    },

    // Character literals
    // 文字リテラル。
    'hljs-char': {
      color: shadesOfPurpleColors.AccentGreen,
    },

    // Escape sequences
    // エスケープシーケンス。
    'hljs-escape': {
      color: additionalColors.AccentPink,
      fontWeight: 'bold',
    },

    // Meta keywords
    // メタキーワード。
    'hljs-meta-keyword': {
      color: additionalColors.AccentOrange,
      fontWeight: 'bold',
    },

    // Built-in names
    // 組み込みの名前。
    'hljs-builtin-name': {
      color: additionalColors.AccentTeal,
    },

    // Modules
    // モジュール。
    'hljs-module': {
      color: shadesOfPurpleColors.AccentCyan,
    },

    // Namespaces
    // 名前空間の色。
    'hljs-namespace': {
      color: shadesOfPurpleColors.LightBlue,
    },

    // Important annotations
    // 重要な注釈。
    'hljs-important': {
      color: shadesOfPurpleColors.AccentRed,
      fontWeight: 'bold',
    },

    // Formulas (for LaTeX, etc.)
    // LaTeX などの数式。
    'hljs-formula': {
      color: shadesOfPurpleColors.AccentCyan,
      fontStyle: 'italic',
    },

    // Language-specific additions
    // Python decorators
    // 言語固有の追加要素。
    // ここでは Python のデコレーター。
    'hljs-decorator': {
      color: additionalColors.AccentTeal,
      fontWeight: 'bold',
    },

    // Ruby symbols
    // Ruby のシンボル。
    'hljs-symbol.ruby': {
      color: additionalColors.AccentPink,
    },

    // SQL keywords
    // SQL のキーワード。
    'hljs-keyword.sql': {
      color: additionalColors.AccentOrange,
      textTransform: 'uppercase',
    },

    // Markdown specific
    // Markdown 固有の要素。
    'hljs-section.markdown': {
      color: shadesOfPurpleColors.AccentYellow,
      fontWeight: 'bold',
    },

    // JSON keys
    // JSON のキー。
    'hljs-attr.json': {
      color: shadesOfPurpleColors.AccentCyan,
    },

    // XML/HTML specific
    // XML/HTML 固有の要素。
    'hljs-tag .hljs-name': {
      color: shadesOfPurpleColors.AccentRed,
    },
    'hljs-tag .hljs-attr': {
      color: additionalColors.AccentYellowAlt,
    },

    // Line highlighting (if line numbers are enabled)
    // 行番号が有効な場合の行の強調表示。
    'hljs.hljs-line-numbers': {
      borderRight: `1px solid ${shadesOfPurpleColors.Gray}`,
    },
    'hljs.hljs-line-numbers .hljs-ln-numbers': {
      color: shadesOfPurpleColors.Gray,
      paddingRight: '1em',
    },
    'hljs.hljs-line-numbers .hljs-ln-code': {
      paddingLeft: '1em',
    },

    // Selection styling
    // 選択範囲のスタイル。
    'hljs::selection': {
      background: shadesOfPurpleColors.AccentBlue + '40', // 40 = 25% opacity（40 は不透明度 25% に相当する。）
    },
    'hljs ::-moz-selection': {
      background: shadesOfPurpleColors.AccentBlue + '40',
    },

    // Highlighted lines (for emphasis)
    // 強調したい行の表示。
    'hljs .hljs-highlight': {
      background: shadesOfPurpleColors.AccentPurple + '20', // 20 = 12.5% opacity（20 は不透明度 12.5% に相当する。）
      display: 'block',
      width: '100%',
    },
  },
  shadesOfPurpleColors,
);
