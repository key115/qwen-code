/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shades of Purple Theme — for Highlight.js.
 *
 * 日本語
 * Highlight.js 用の Shades of Purple テーマ。
 * @author Ahmad Awais <https://twitter.com/mrahmadawais/>
 */
// 【補足】このファイルの役割: 組み込みテーマ「Shades Of Purple」（暗い背景向け）の定義。
// Highlight.js 向けに公開されている CSS テーマを、Theme クラスが受け取れるスタイル対応表に書き写したもの。
// theme-manager.ts の ThemeManager コンストラクタで組み込みテーマ一覧（availableThemes）に登録される。
// 【補足】Ink で使われるのは 'hljs' と 'hljs-' で始まるキーの color だけ（theme.ts の _buildColorMap 参照）。
// 背景色・太字・斜体や、'hljs .hljs-highlight' のような CSS の複合セレクタ形式のキーは読み飛ばされる。
import { type ColorsTheme, Theme } from './theme.js';

const shadesOfPurpleColors: ColorsTheme = {
  type: 'dark',
  // Required colors for ColorsTheme interface
  //
  // 日本語
  // ColorsTheme インターフェースで必須の色。
  Background: '#2d2b57', // Main background（メインの背景色）
  Foreground: '#e3dfff', // Default text color (hljs, hljs-subst)（テキストの既定色（hljs、hljs-subst）。）
  LightBlue: '#847ace', // Light blue/purple accent（明るい青〜紫のアクセント）
  AccentBlue: '#a599e9', // Borders, secondary blue（枠線、補助的な青）
  AccentPurple: '#ac65ff', // Comments (main purple)（コメント（主となる紫））
  AccentCyan: '#a1feff', // Names（名前）
  AccentGreen: '#A5FF90', // Strings and many others（文字列ほか多数）
  AccentYellow: '#fad000', // Title, main yellow（タイトル、主となる黄色）
  AccentRed: '#ff628c', // Error/deletion accent（エラー・削除のアクセント）
  AccentYellowDim: '#8B7530',
  AccentRedDim: '#8B3A4A',
  DiffAdded: '#383E45',
  DiffRemoved: '#572244',
  // 【注意: 実装との差異】下の行のコメントは「AccentPurple と同じ」だが、実際の値は #B362FF で
  // AccentPurple（#ac65ff）とは異なる。
  Comment: '#B362FF', // Comment color (same as AccentPurple)（コメントの色（AccentPurple と同じ）。）
  Gray: '#726c86', // Gray color（グレーの色）
  GradientColors: ['#4d21fc', '#847ace', '#ff628c'],
};

// Additional colors from CSS that don't fit in the ColorsTheme interface
//
// 日本語
// ColorsTheme インターフェースに収まらない、CSS 由来の追加色。
// 【補足】ColorsTheme 型の注釈を付けていない普通のオブジェクトなので、任意のキーを持てる。
const additionalColors = {
  AccentYellowAlt: '#f8d000', // Attr yellow (slightly different)（属性用の黄色（わずかに異なる））
  AccentOrange: '#fb9e00', // Keywords, built_in, meta（キーワード、組み込み、メタ情報）
  AccentPink: '#fa658d', // Numbers, literals（数値、リテラル）
  AccentLightPurple: '#c991ff', // For params and properties（引数とプロパティ用）
  AccentDarkPurple: '#6943ff', // For operators（演算子に使う）
  AccentTeal: '#2ee2fa', // For special constructs（特殊な構文用）
};

// 【補足】セマンティックカラー（第 5 引数）は省略しているため、Theme コンストラクタが基本配色から作る。
export const ShadesOfPurple = new Theme(
  'Shades Of Purple',
  'dark',
  {
    // Base styles
    // 基本スタイル
    hljs: {
      display: 'block',
      overflowX: 'auto',
      background: shadesOfPurpleColors.Background,
      color: shadesOfPurpleColors.Foreground,
    },

    // Title elements
    // タイトル要素
    'hljs-title': {
      color: shadesOfPurpleColors.AccentYellow,
      fontWeight: 'normal',
    },

    // Names
    // 名前
    'hljs-name': {
      color: shadesOfPurpleColors.AccentCyan,
      fontWeight: 'normal',
    },

    // Tags
    // タグ
    'hljs-tag': {
      color: shadesOfPurpleColors.Foreground,
    },

    // Attributes
    // 属性（アトリビュート）
    'hljs-attr': {
      color: additionalColors.AccentYellowAlt,
      fontStyle: 'italic',
    },

    // Built-ins, selector tags, sections
    // 組み込み、セレクタのタグ、セクション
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
    // キーワード
    'hljs-keyword': {
      color: additionalColors.AccentOrange,
      fontWeight: 'normal',
    },

    // Default text and substitutions
    // 既定のテキストと置換部分（subst）
    'hljs-subst': {
      color: shadesOfPurpleColors.Foreground,
    },

    // Strings and related elements (all green)
    //
    // 日本語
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
    // メタ要素
    'hljs-meta': {
      color: additionalColors.AccentOrange,
    },
    'hljs-meta-string': {
      color: additionalColors.AccentOrange,
    },

    // Comments
    // コメント
    'hljs-comment': {
      color: shadesOfPurpleColors.AccentPurple,
    },

    // Literals and numbers
    // リテラルと数値
    'hljs-literal': {
      color: additionalColors.AccentPink,
      fontWeight: 'normal',
    },
    'hljs-number': {
      color: additionalColors.AccentPink,
    },

    // Emphasis and strong
    // 強調（斜体）と強い強調（太字）
    'hljs-emphasis': {
      fontStyle: 'italic',
    },
    'hljs-strong': {
      fontWeight: 'bold',
    },

    // Diff-specific classes
    // 差分（diff）表示専用のクラス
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
    //
    // 日本語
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
    // 関数の引数
    'hljs-params': {
      color: additionalColors.AccentLightPurple,
      fontStyle: 'italic',
    },

    // Class definitions
    // クラス定義
    'hljs-class': {
      color: shadesOfPurpleColors.AccentCyan,
      fontWeight: 'bold',
    },

    // Function definitions
    // 関数の定義
    'hljs-function': {
      color: shadesOfPurpleColors.AccentCyan,
    },

    // Object properties
    // オブジェクトのプロパティ
    'hljs-property': {
      color: shadesOfPurpleColors.AccentBlue,
    },

    // Operators
    // 演算子（オペレーター）
    'hljs-operator': {
      color: additionalColors.AccentDarkPurple,
    },

    // Punctuation (if supported by the parser)
    //
    // 日本語
    // 句読記号（パーサーが対応する場合）。
    'hljs-punctuation': {
      color: shadesOfPurpleColors.Gray,
    },

    // CSS ID selectors
    // CSS の ID セレクタ
    'hljs-selector-id': {
      color: shadesOfPurpleColors.AccentYellow,
      fontWeight: 'bold',
    },

    // Character literals
    // 文字リテラル
    'hljs-char': {
      color: shadesOfPurpleColors.AccentGreen,
    },

    // Escape sequences
    // エスケープシーケンス
    'hljs-escape': {
      color: additionalColors.AccentPink,
      fontWeight: 'bold',
    },

    // Meta keywords
    // メタキーワード
    'hljs-meta-keyword': {
      color: additionalColors.AccentOrange,
      fontWeight: 'bold',
    },

    // Built-in names
    // 組み込みの名前
    'hljs-builtin-name': {
      color: additionalColors.AccentTeal,
    },

    // Modules
    // モジュール
    'hljs-module': {
      color: shadesOfPurpleColors.AccentCyan,
    },

    // Namespaces
    // 名前空間（ネームスペース）
    'hljs-namespace': {
      color: shadesOfPurpleColors.LightBlue,
    },

    // Important annotations
    // 重要な注釈
    'hljs-important': {
      color: shadesOfPurpleColors.AccentRed,
      fontWeight: 'bold',
    },

    // Formulas (for LaTeX, etc.)
    // 数式（LaTeX など）
    'hljs-formula': {
      color: shadesOfPurpleColors.AccentCyan,
      fontStyle: 'italic',
    },

    // Language-specific additions
    // Python decorators
    // 言語固有の追加スタイル
    // Python のデコレーター
    'hljs-decorator': {
      color: additionalColors.AccentTeal,
      fontWeight: 'bold',
    },

    // Ruby symbols
    // Ruby のシンボル
    'hljs-symbol.ruby': {
      color: additionalColors.AccentPink,
    },

    // SQL keywords
    // SQL のキーワード
    'hljs-keyword.sql': {
      color: additionalColors.AccentOrange,
      textTransform: 'uppercase',
    },

    // Markdown specific
    // Markdown に固有のもの
    'hljs-section.markdown': {
      color: shadesOfPurpleColors.AccentYellow,
      fontWeight: 'bold',
    },

    // JSON keys
    // JSON のキー
    'hljs-attr.json': {
      color: shadesOfPurpleColors.AccentCyan,
    },

    // XML/HTML specific
    // XML/HTML に固有のもの
    'hljs-tag .hljs-name': {
      color: shadesOfPurpleColors.AccentRed,
    },
    'hljs-tag .hljs-attr': {
      color: additionalColors.AccentYellowAlt,
    },

    // Line highlighting (if line numbers are enabled)
    //
    // 日本語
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
    // 選択範囲のスタイル
    'hljs::selection': {
      background: shadesOfPurpleColors.AccentBlue + '40', // 40 = 25% opacity（16 進の 40 は不透明度 25%）
    },
    'hljs ::-moz-selection': {
      background: shadesOfPurpleColors.AccentBlue + '40',
    },

    // Highlighted lines (for emphasis)
    // 強調表示する行（目立たせる用）
    'hljs .hljs-highlight': {
      background: shadesOfPurpleColors.AccentPurple + '20', // 20 = 12.5% opacity（16 進の 20 は不透明度 12.5%）
      display: 'block',
      width: '100%',
    },
  },
  shadesOfPurpleColors,
);
