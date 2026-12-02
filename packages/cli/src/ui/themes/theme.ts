/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: テーマ機能の中核となる型とクラスを定義する。
// - ColorsTheme: テーマの基本配色（背景・前景・アクセント色など 16 前後の色）の型。
// - CustomTheme: ユーザーが settings（ui.customThemes）や JSON ファイルで定義するカスタムテーマの型。
// - Theme: 1 つのテーマを表すクラス。コードのシンタックスハイライト用の色（highlight.js のクラス名 → 色）と、
//   UI 部品用のセマンティックカラー（semantic-tokens.ts の SemanticColors）を保持する。
// - createCustomTheme() / validateCustomTheme(): カスタムテーマ設定から Theme を作る／検証する。
// 主な利用元: 各テーマ定義ファイル（qwen-dark.ts など）、theme-manager.ts、
// ui/utils/CodeColorizer.tsx（getInkColor() でコードを色付け）。
// 【補足】`import type` は型情報だけを読み込む構文で、コンパイル後の JavaScript からは消える。
// ここでは React の CSSProperties 型（CSS のスタイル指定）を、テーマのスタイル表の型として流用している。
import type { CSSProperties } from 'react';
import type { SemanticColors } from './semantic-tokens.js';
import { resolveColor } from './color-utils.js';

// 【補足】テーマの種類。'ansi' はターミナルの 16 色パレットに依存するテーマ、'custom' はユーザー定義テーマ。
export type ThemeType = 'light' | 'dark' | 'ansi' | 'custom';

// 【補足】テーマの基本配色。各テーマファイル（ayu.ts など）はこの型の定数を 1 つ持ち、Theme に渡す。
// 値は 16 進カラーコード（'#rrggbb' / '#rgb'）か色名（'blue' など）で、color-utils.ts の resolveColor() で解決される。
// `GradientColors?:` の `?` は省略可能なプロパティ（値は undefined になりうる）を表す。
export interface ColorsTheme {
  type: ThemeType;
  Background: string;
  Foreground: string;
  LightBlue: string;
  AccentBlue: string;
  AccentPurple: string;
  AccentCyan: string;
  AccentGreen: string;
  AccentYellow: string;
  AccentRed: string;
  // Dim variants for less intense UI elements
  // 控えめに見せたい UI 要素用の、彩度・明度を落とした色
  AccentYellowDim: string;
  AccentRedDim: string;
  DiffAdded: string;
  DiffRemoved: string;
  Comment: string;
  Gray: string;
  GradientColors?: string[];
}

// 【補足】ユーザー定義のカスタムテーマの形式。新しい形式（text / background / border / ui / status の
// 入れ子構造＝セマンティックカラーと同じ構造）と、旧形式（ColorsTheme と同じ平坦なキー）の両方を受け付ける。
// 両方指定された場合は新形式が優先される（createCustomTheme() 参照）。
export interface CustomTheme {
  type: 'custom';
  name: string;

  text?: {
    primary?: string;
    secondary?: string;
    link?: string;
    accent?: string;
    code?: string;
  };
  background?: {
    primary?: string;
    diff?: {
      added?: string;
      removed?: string;
    };
  };
  border?: {
    default?: string;
    focused?: string;
  };
  ui?: {
    comment?: string;
    symbol?: string;
    gradient?: string[];
  };
  status?: {
    error?: string;
    success?: string;
    warning?: string;
    errorDim?: string;
    warningDim?: string;
  };

  // Legacy properties (all optional)
  // 旧形式のプロパティ（すべて省略可能）
  Background?: string;
  Foreground?: string;
  LightBlue?: string;
  AccentBlue?: string;
  AccentPurple?: string;
  AccentCyan?: string;
  AccentGreen?: string;
  AccentYellow?: string;
  AccentRed?: string;
  AccentYellowDim?: string;
  AccentRedDim?: string;
  DiffAdded?: string;
  DiffRemoved?: string;
  Comment?: string;
  Gray?: string;
  GradientColors?: string[];
}

// 【補足】以下の lightTheme / darkTheme / ansiTheme は共通の基本配色。
// default-light.ts / default.ts のテーマや、semantic-tokens.ts の既定セマンティックカラーの元になる。
// lightTheme / darkTheme の Foreground が空文字列なのは「ターミナルの既定の文字色を使う」ことを意味する（Ink は空の色指定を無視する）。
export const lightTheme: ColorsTheme = {
  type: 'light',
  Background: '#FAFAFA',
  Foreground: '',
  LightBlue: '#89BDCD',
  AccentBlue: '#3B82F6',
  AccentPurple: '#8B5CF6',
  AccentCyan: '#06B6D4',
  AccentGreen: '#3CA84B',
  AccentYellow: '#D5A40A',
  AccentRed: '#DD4C4C',
  AccentYellowDim: '#8B7000',
  AccentRedDim: '#993333',
  DiffAdded: '#C6EAD8',
  DiffRemoved: '#FFCCCC',
  Comment: '#008000',
  Gray: '#97a0b0',
  GradientColors: ['#4796E4', '#847ACE', '#C3677F'],
};

export const darkTheme: ColorsTheme = {
  type: 'dark',
  Background: '#1E1E2E',
  Foreground: '',
  LightBlue: '#ADD8E6',
  AccentBlue: '#89B4FA',
  AccentPurple: '#CBA6F7',
  AccentCyan: '#89DCEB',
  AccentGreen: '#A6E3A1',
  AccentYellow: '#F9E2AF',
  AccentRed: '#F38BA8',
  AccentYellowDim: '#8B7530',
  AccentRedDim: '#8B3A4A',
  DiffAdded: '#28350B',
  DiffRemoved: '#430000',
  Comment: '#6C7086',
  Gray: '#6C7086',
  GradientColors: ['#4796E4', '#847ACE', '#C3677F'],
};

export const ansiTheme: ColorsTheme = {
  type: 'ansi',
  Background: 'black',
  Foreground: 'white',
  LightBlue: 'blue',
  AccentBlue: 'blue',
  AccentPurple: 'magenta',
  AccentCyan: 'cyan',
  AccentGreen: 'green',
  AccentYellow: 'yellow',
  AccentRed: 'red',
  AccentYellowDim: 'yellow',
  AccentRedDim: 'red',
  DiffAdded: 'green',
  DiffRemoved: 'red',
  Comment: 'gray',
  Gray: 'gray',
};

// 【補足】1 つのテーマを表すクラス。生成後は変更されない（readonly プロパティと Object.freeze による）。
export class Theme {
  /**
   * The default foreground color for text when no specific highlight rule applies.
   * This is an Ink-compatible color string (hex or name).
   *
   * 日本語
   * 個別の強調表示規則が適用されないテキストの既定の前景色。Ink で使える色文字列（16 進表記または色名）。
   */
  readonly defaultColor: string;
  /**
   * Stores the mapping from highlight.js class names (e.g., 'hljs-keyword')
   * to Ink-compatible color strings (hex or name).
   *
   * 日本語
   * highlight.js のクラス名（hljs-keyword など）と Ink の色文字列（16 進表記または色名）の対応を保持する。
   */
  protected readonly _colorMap: Readonly<Record<string, string>>;
  // 【補足】UI 部品（テキスト、枠線、ステータス表示など）の用途別の色。ui/semantic-colors.ts 経由で参照される。
  readonly semanticColors: SemanticColors;

  /**
   * Creates a new Theme instance.
   *
   * 日本語
   * 新しい Theme インスタンスを作成する。
   * 【補足】コンストラクタ引数に `readonly name: string` のように修飾子を付けると、同名のプロパティが自動で
   * 宣言・代入される（TypeScript のパラメータプロパティ。Java ならフィールド宣言と this.name = name に相当）。
   * semanticColors を省略した場合は、colors（基本配色）から既定の割り当てを作る（`??` は左辺が
   * null/undefined のときだけ右辺を使う演算子）。
   * @param name The name of the theme.（テーマの名前）
   * @param rawMappings The raw CSSProperties mappings from a react-syntax-highlighter theme object.（react-syntax-highlighter のテーマオブジェクト形式の、クラス名 → CSS スタイルの対応表）
   */
  constructor(
    readonly name: string,
    readonly type: ThemeType,
    rawMappings: Record<string, CSSProperties>,
    readonly colors: ColorsTheme,
    semanticColors?: SemanticColors,
  ) {
    this.semanticColors = semanticColors ?? {
      text: {
        primary: this.colors.Foreground,
        secondary: this.colors.Gray,
        link: this.colors.AccentBlue,
        accent: this.colors.AccentPurple,
        code: this.colors.LightBlue,
      },
      background: {
        primary: this.colors.Background,
        diff: {
          added: this.colors.DiffAdded,
          removed: this.colors.DiffRemoved,
        },
      },
      border: {
        default: this.colors.Gray,
        focused: this.colors.AccentBlue,
      },
      ui: {
        comment: this.colors.Gray,
        symbol: this.colors.AccentCyan,
        gradient: this.colors.GradientColors,
      },
      status: {
        error: this.colors.AccentRed,
        success: this.colors.AccentGreen,
        warning: this.colors.AccentYellow,
        errorDim: this.colors.AccentRedDim,
        warningDim: this.colors.AccentYellowDim,
      },
    };
    this._colorMap = Object.freeze(this._buildColorMap(rawMappings)); // Build and freeze the map（対応表を作成し、変更できないようにする。）

    // Determine the default foreground color
    //
    // 日本語
    // 既定の前景色を決める。
    const rawDefaultColor = rawMappings['hljs']?.color;
    this.defaultColor =
      (rawDefaultColor ? Theme._resolveColor(rawDefaultColor) : undefined) ??
      ''; // Default to empty string if not found or resolvable（色が見つからないか解決できない場合は空文字列を使う。）
  }

  /**
   * Gets the Ink-compatible color string for a given highlight.js class name.
   *
   * 日本語
   * highlight.js のクラス名に対応する、Ink で使える色文字列を取得する。
   * 【補足】ui/utils/CodeColorizer.tsx がコードブロックの各トークンを色付けする際に呼ぶ。
   * 対応がなければ undefined を返し、呼び出し側は defaultColor にフォールバックする。
   * @param hljsClass The highlight.js class name (e.g., 'hljs-keyword', 'hljs-string').（highlight.js のクラス名）
   * @returns The corresponding Ink color string (hex or name) if it exists.（対応する Ink の色文字列。存在する場合のみ）
   */
  getInkColor(hljsClass: string): string | undefined {
    return this._colorMap[hljsClass];
  }

  /**
   * Resolves a CSS color value (name or hex) into an Ink-compatible color string.
   *
   * 日本語
   * CSS の色値（色名または 16 進表記）を Ink で使える色文字列に変換する。
   * 【補足】実体は color-utils.ts の resolveColor() への委譲。
   * @param colorValue The raw color string (e.g., 'blue', '#ff0000', 'darkkhaki').（変換前の色文字列）
   * @returns An Ink-compatible color string (hex or name), or undefined if not resolvable.（Ink 用の色文字列。解決できなければ undefined）
   */
  private static _resolveColor(colorValue: string): string | undefined {
    return resolveColor(colorValue);
  }

  /**
   * Builds the internal map from highlight.js class names to Ink-compatible color strings.
   * This method is protected and primarily intended for use by the constructor.
   *
   * 日本語
   * highlight.js のクラス名から Ink 用の色文字列への内部対応表を作る。
   * protected メソッドで、主にコンストラクタから使うことを想定している。
   * 【補足】例: { 'hljs-keyword': { color: 'darkkhaki', fontWeight: 'bold' }, 'hljs .x': {...} }
   *   → { 'hljs-keyword': '#bdb76b' }（color 以外は捨て、hljs / hljs- 以外のキーも捨てる）。
   * `for (const key in obj)` はオブジェクトの列挙可能なキーを順に取り出す構文。
   * @param hljsTheme The raw CSSProperties mappings from a react-syntax-highlighter theme object.（react-syntax-highlighter のテーマ形式の対応表）
   * @returns An Ink-compatible theme map (Record<string, string>).（Ink 用の対応表）
   */
  protected _buildColorMap(
    hljsTheme: Record<string, CSSProperties>,
  ): Record<string, string> {
    const inkTheme: Record<string, string> = {};
    for (const key in hljsTheme) {
      // Ensure the key starts with 'hljs-' or is 'hljs' for the base style
      //
      // 日本語
      // キーが hljs- で始まるか、基本スタイルを示す hljs であることを確認する。
      if (!key.startsWith('hljs-') && key !== 'hljs') {
        continue; // Skip keys not related to highlighting classes（強調表示クラスと無関係なキーは読み飛ばす。）
      }

      const style = hljsTheme[key];
      if (style?.color) {
        const resolvedColor = Theme._resolveColor(style.color);
        if (resolvedColor !== undefined) {
          // Use the original key from the hljsTheme (e.g., 'hljs-keyword')
          //
          // 日本語
          // hljs-keyword など、hljsTheme から得た元のキーを使う。
          inkTheme[key] = resolvedColor;
        }
        // If color is not resolvable, it's omitted from the map,
        // this enables falling back to the default foreground color.
        //
        // 日本語
        // 色を解決できない場合は対応表に含めない。
        // これにより、既定の前景色へフォールバックできるようになる。
      }
      // We currently only care about the 'color' property for Ink rendering.
      // Other properties like background, fontStyle, etc., are ignored.
      //
      // 日本語
      // 現状、Ink での描画に必要なのは color プロパティだけである。
      // background や fontStyle などの他のプロパティは無視する。
    }
    return inkTheme;
  }
}

/**
 * Creates a Theme instance from a custom theme configuration.
 *
 * 日本語
 * カスタムテーマの設定から Theme インスタンスを作成する。
 * 【補足】処理の流れ:
 *   1. 新形式（text.primary など）→ 旧形式（Foreground など）→ 空文字列、の優先順で ColorsTheme を組み立てる。
 *   2. その配色から highlight.js 用のスタイル対応表（rawMappings）を生成する。
 *   3. 新形式の値を優先しつつ、足りない部分を配色から補ってセマンティックカラーを作る。
 *   4. 以上を渡して Theme を生成する。
 * 呼び出し元: theme-manager.ts の ThemeManager.loadCustomThemes() / loadThemeFromFile()。
 * @param customTheme The custom theme configuration.（カスタムテーマの設定）
 * @returns A new Theme instance.（新しい Theme インスタンス）
 */
export function createCustomTheme(customTheme: CustomTheme): Theme {
  const colors: ColorsTheme = {
    type: 'custom',
    Background: customTheme.background?.primary ?? customTheme.Background ?? '',
    Foreground: customTheme.text?.primary ?? customTheme.Foreground ?? '',
    LightBlue: customTheme.text?.code ?? customTheme.LightBlue ?? '',
    AccentBlue: customTheme.text?.link ?? customTheme.AccentBlue ?? '',
    AccentPurple: customTheme.text?.accent ?? customTheme.AccentPurple ?? '',
    // 【補足】AccentCyan にも新形式では text.link を割り当てている（シアン専用の新形式キーは無い）。
    AccentCyan: customTheme.text?.link ?? customTheme.AccentCyan ?? '',
    AccentGreen: customTheme.status?.success ?? customTheme.AccentGreen ?? '',
    AccentYellow: customTheme.status?.warning ?? customTheme.AccentYellow ?? '',
    AccentRed: customTheme.status?.error ?? customTheme.AccentRed ?? '',
    AccentYellowDim:
      customTheme.status?.warningDim ?? customTheme.AccentYellowDim ?? '',
    AccentRedDim:
      customTheme.status?.errorDim ?? customTheme.AccentRedDim ?? '',
    DiffAdded:
      customTheme.background?.diff?.added ?? customTheme.DiffAdded ?? '',
    DiffRemoved:
      customTheme.background?.diff?.removed ?? customTheme.DiffRemoved ?? '',
    Comment: customTheme.ui?.comment ?? customTheme.Comment ?? '',
    Gray: customTheme.text?.secondary ?? customTheme.Gray ?? '',
    GradientColors: customTheme.ui?.gradient ?? customTheme.GradientColors,
  };

  // Generate CSS properties mappings based on the custom theme colors
  //
  // 日本語
  // カスタムテーマの配色から CSS プロパティの対応表を作成する。
  const rawMappings: Record<string, CSSProperties> = {
    hljs: {
      display: 'block',
      overflowX: 'auto',
      padding: '0.5em',
      background: colors.Background,
      color: colors.Foreground,
    },
    'hljs-keyword': {
      color: colors.AccentBlue,
    },
    'hljs-literal': {
      color: colors.AccentBlue,
    },
    'hljs-symbol': {
      color: colors.AccentBlue,
    },
    'hljs-name': {
      color: colors.AccentBlue,
    },
    'hljs-link': {
      color: colors.AccentBlue,
      textDecoration: 'underline',
    },
    'hljs-built_in': {
      color: colors.AccentCyan,
    },
    'hljs-type': {
      color: colors.AccentCyan,
    },
    'hljs-number': {
      color: colors.AccentGreen,
    },
    'hljs-class': {
      color: colors.AccentGreen,
    },
    'hljs-string': {
      color: colors.AccentYellow,
    },
    'hljs-meta-string': {
      color: colors.AccentYellow,
    },
    'hljs-regexp': {
      color: colors.AccentRed,
    },
    'hljs-template-tag': {
      color: colors.AccentRed,
    },
    'hljs-subst': {
      color: colors.Foreground,
    },
    'hljs-function': {
      color: colors.Foreground,
    },
    'hljs-title': {
      color: colors.Foreground,
    },
    'hljs-params': {
      color: colors.Foreground,
    },
    'hljs-formula': {
      color: colors.Foreground,
    },
    'hljs-comment': {
      color: colors.Comment,
      fontStyle: 'italic',
    },
    'hljs-quote': {
      color: colors.Comment,
      fontStyle: 'italic',
    },
    'hljs-doctag': {
      color: colors.Comment,
    },
    'hljs-meta': {
      color: colors.Gray,
    },
    'hljs-meta-keyword': {
      color: colors.Gray,
    },
    'hljs-tag': {
      color: colors.Gray,
    },
    'hljs-variable': {
      color: colors.AccentPurple,
    },
    'hljs-template-variable': {
      color: colors.AccentPurple,
    },
    'hljs-attr': {
      color: colors.LightBlue,
    },
    'hljs-attribute': {
      color: colors.LightBlue,
    },
    'hljs-builtin-name': {
      color: colors.LightBlue,
    },
    'hljs-section': {
      color: colors.AccentYellow,
    },
    'hljs-emphasis': {
      fontStyle: 'italic',
    },
    'hljs-strong': {
      fontWeight: 'bold',
    },
    'hljs-bullet': {
      color: colors.AccentYellow,
    },
    'hljs-selector-tag': {
      color: colors.AccentYellow,
    },
    'hljs-selector-id': {
      color: colors.AccentYellow,
    },
    'hljs-selector-class': {
      color: colors.AccentYellow,
    },
    'hljs-selector-attr': {
      color: colors.AccentYellow,
    },
    'hljs-selector-pseudo': {
      color: colors.AccentYellow,
    },
    'hljs-addition': {
      backgroundColor: colors.AccentGreen,
      display: 'inline-block',
      width: '100%',
    },
    'hljs-deletion': {
      backgroundColor: colors.AccentRed,
      display: 'inline-block',
      width: '100%',
    },
  };

  // 【補足】Theme コンストラクタの既定割り当てとは異なり、ui.symbol の既定値は Gray（コンストラクタでは AccentCyan）、
  // ui.comment は Comment（コンストラクタでは Gray）になる。
  const semanticColors: SemanticColors = {
    text: {
      primary: customTheme.text?.primary ?? colors.Foreground,
      secondary: customTheme.text?.secondary ?? colors.Gray,
      link: customTheme.text?.link ?? colors.AccentBlue,
      accent: customTheme.text?.accent ?? colors.AccentPurple,
      code: customTheme.text?.code ?? colors.LightBlue,
    },
    background: {
      primary: customTheme.background?.primary ?? colors.Background,
      diff: {
        added: customTheme.background?.diff?.added ?? colors.DiffAdded,
        removed: customTheme.background?.diff?.removed ?? colors.DiffRemoved,
      },
    },
    border: {
      default: customTheme.border?.default ?? colors.Gray,
      focused: customTheme.border?.focused ?? colors.AccentBlue,
    },
    ui: {
      comment: customTheme.ui?.comment ?? colors.Comment,
      symbol: customTheme.ui?.symbol ?? colors.Gray,
      gradient: customTheme.ui?.gradient ?? colors.GradientColors,
    },
    status: {
      error: customTheme.status?.error ?? colors.AccentRed,
      success: customTheme.status?.success ?? colors.AccentGreen,
      warning: customTheme.status?.warning ?? colors.AccentYellow,
      errorDim: customTheme.status?.errorDim ?? colors.AccentRedDim,
      warningDim: customTheme.status?.warningDim ?? colors.AccentYellowDim,
    },
  };

  return new Theme(
    customTheme.name,
    'custom',
    rawMappings,
    colors,
    semanticColors,
  );
}

/**
 * Validates a custom theme configuration.
 *
 * 日本語
 * カスタムテーマの設定を検証する。
 * 【補足】現状は名前だけを検証し、色の値（isValidColor など）は検証しない。戻り値の型には warning があるが、
 * この実装では設定されない（呼び出し側の theme-manager.ts は warning があればログに出す）。
 * `Partial<CustomTheme>` は CustomTheme の全プロパティを省略可能にした型（TypeScript のユーティリティ型）。
 * @param customTheme The custom theme to validate.（検証するカスタムテーマ）
 * @returns An object with isValid boolean and error message if invalid.（isValid の真偽値と、無効な場合のエラーメッセージを持つオブジェクト）
 */
export function validateCustomTheme(customTheme: Partial<CustomTheme>): {
  isValid: boolean;
  error?: string;
  warning?: string;
} {
  // Since all fields are optional, we only need to validate the name.
  //
  // 日本語
  // すべてのフィールドが省略可能なので、名前だけを検証すればよい。
  if (customTheme.name && !isValidThemeName(customTheme.name)) {
    return {
      isValid: false,
      error: `Invalid theme name: ${customTheme.name}`,
    };
  }

  return {
    isValid: true,
  };
}

/**
 * Checks if a theme name is valid.
 *
 * 日本語
 * テーマ名が有効かどうかを判定する。
 * @param name The theme name to validate.（検証するテーマ名）
 * @returns True if the theme name is valid.（有効なら true）
 */
function isValidThemeName(name: string): boolean {
  // Theme name should be non-empty and not contain invalid characters
  //
  // 日本語
  // テーマ名は空にできず、無効な文字を含んではならない。
  // 【注意: 実装との差異】コメントは「無効な文字を含まない」ことを求めているが、実装は前後の空白を除いた
  // 長さが 1〜50 文字であることしか確認しておらず、文字種のチェックはしていない。
  return name.trim().length > 0 && name.trim().length <= 50;
}
