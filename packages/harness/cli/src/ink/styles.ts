/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: Ink の Box / Text に渡す style プロパティの型定義（Styles, TextStyles, Color）と、
// その値をレイアウトエンジン（Yoga 互換の LayoutNode）の設定メソッド呼び出しへ変換する関数 styles() を提供する。
// 【補足】主な利用箇所:
// - packages/harness/cli/src/ink/reconciler.ts（React のプロップ更新時に applyStyles として default export を呼ぶ）
// - packages/harness/cli/src/ink/dom.ts（DOM ノードに style / textStyles を保持する）
// - components/Box.tsx, components/Text.tsx（プロップの型として Styles / Color を使う）
// 【補足】CSS の Flexbox とほぼ同じ語彙だが、単位は px ではなく端末の「セル（文字）」数。
// 色やテキスト装飾（TextStyles）はレイアウトに影響しないので、ここでは扱わず描画側（render-node-to-output.ts 等）で使う。
import {
  LayoutAlign,
  LayoutDisplay,
  LayoutEdge,
  LayoutFlexDirection,
  LayoutGutter,
  LayoutJustify,
  type LayoutNode,
  LayoutOverflow,
  LayoutPositionType,
  LayoutWrap,
} from './layout/node.js';
import type { BorderStyle, BorderTextOptions } from './render-border.js';

// 【補足】以下はテンプレートリテラル型（template literal type）。文字列の「形」を型で制約できる TypeScript 固有の機能で、
// 例えば RGBColor は 'rgb(255,0,0)' のような文字列だけを受け付ける（Java の String より厳密にコンパイル時検査される）。
// AnsiColor は 16 色パレットの名前を列挙した文字列リテラルのユニオン型（Java の enum に近い役割）。
export type RGBColor = `rgb(${number},${number},${number})`;
export type HexColor = `#${string}`;
export type Ansi256Color = `ansi256(${number})`;
export type AnsiColor =
  | 'ansi:black'
  | 'ansi:red'
  | 'ansi:green'
  | 'ansi:yellow'
  | 'ansi:blue'
  | 'ansi:magenta'
  | 'ansi:cyan'
  | 'ansi:white'
  | 'ansi:blackBright'
  | 'ansi:redBright'
  | 'ansi:greenBright'
  | 'ansi:yellowBright'
  | 'ansi:blueBright'
  | 'ansi:magentaBright'
  | 'ansi:cyanBright'
  | 'ansi:whiteBright';

/** Raw color value - not a theme key */
// テーマのキーではなく、色そのものを表す値。
export type Color = RGBColor | HexColor | Ansi256Color | AnsiColor;

/**
 * Structured text styling properties.
 * Used to style text without relying on ANSI string transforms.
 * Colors are raw values - theme resolution happens at the component layer.
 */
// テキストスタイルを構造化したプロパティ。
// ANSI 文字列の変換に頼らずスタイルを指定できる。
// 色は直接の値を受け取り、テーマによる色の解決はコンポーネント側で行う。
export type TextStyles = {
  readonly color?: Color;
  readonly backgroundColor?: Color;
  readonly dim?: boolean;
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly underline?: boolean;
  readonly strikethrough?: boolean;
  readonly inverse?: boolean;
};

// 【補足】Box などのレイアウト用スタイル。すべて readonly かつ省略可能（`?:`）なプロパティ。
// 「キーが存在するか（'x' in style）」と「値が undefined か」を区別して扱う点に注意（下の apply* 関数を参照）。
// reconciler からは差分（変更されたキーだけ）が渡されることがあるため、キーの有無で「変更あり」を判定している。
export type Styles = {
  // 【補足】textWrap: テキストが幅に収まらないときの扱い。'wrap' は折り返し、'truncate-*' は省略記号付きで切り詰める。
  // 実際の処理は packages/harness/cli/src/ink/wrap-text.ts の wrapText() が行う。
  readonly textWrap?:
    | 'wrap'
    | 'wrap-trim'
    | 'end'
    | 'middle'
    | 'truncate-end'
    | 'truncate'
    | 'truncate-middle'
    | 'truncate-start';

  // 【補足】position と top/bottom/left/right: 'absolute' にすると通常のフロー外に置き、親を基準に配置する。
  // 位置は数値（セル数）か '50%' のようなパーセント文字列で指定する。
  readonly position?: 'absolute' | 'relative';
  readonly top?: number | `${number}%`;
  readonly bottom?: number | `${number}%`;
  readonly left?: number | `${number}%`;
  readonly right?: number | `${number}%`;

  /**
   * Size of the gap between an element's columns.
   */
  // 要素内の列と列の間隔。
  readonly columnGap?: number;

  /**
   * Size of the gap between element's rows.
   */
  // 要素内の行どうしの間隔。
  readonly rowGap?: number;

  /**
   * Size of the gap between an element's columns and rows. Shorthand for `columnGap` and `rowGap`.
   */
  // 要素内の列と行の間隔。
  // columnGap と rowGap をまとめて指定する。
  readonly gap?: number;

  /**
   * Margin on all sides. Equivalent to setting `marginTop`, `marginBottom`, `marginLeft` and `marginRight`.
   */
  // 四辺の外側の余白。
  // marginTop、marginBottom、marginLeft、marginRight をまとめて指定する。
  readonly margin?: number;

  /**
   * Horizontal margin. Equivalent to setting `marginLeft` and `marginRight`.
   */
  // 左右の外側の余白。
  // marginLeft と marginRight をまとめて指定する。
  readonly marginX?: number;

  /**
   * Vertical margin. Equivalent to setting `marginTop` and `marginBottom`.
   */
  // 上下の外側の余白。
  // marginTop と marginBottom をまとめて指定する。
  readonly marginY?: number;

  /**
   * Top margin.
   */
  // 上側の外側の余白。
  readonly marginTop?: number;

  /**
   * Bottom margin.
   */
  // 下側の外側の余白。
  readonly marginBottom?: number;

  /**
   * Left margin.
   */
  // 左側のマージン。
  readonly marginLeft?: number;

  /**
   * Right margin.
   */
  // 右側の外側の余白。
  readonly marginRight?: number;

  /**
   * Padding on all sides. Equivalent to setting `paddingTop`, `paddingBottom`, `paddingLeft` and `paddingRight`.
   */
  // 四辺の内側の余白。
  // paddingTop、paddingBottom、paddingLeft、paddingRight をまとめて指定する。
  readonly padding?: number;

  /**
   * Horizontal padding. Equivalent to setting `paddingLeft` and `paddingRight`.
   */
  // 左右の内側の余白。
  // paddingLeft と paddingRight をまとめて指定する。
  readonly paddingX?: number;

  /**
   * Vertical padding. Equivalent to setting `paddingTop` and `paddingBottom`.
   */
  // 上下の内側の余白。
  // paddingTop と paddingBottom をまとめて指定する。
  readonly paddingY?: number;

  /**
   * Top padding.
   */
  // 上側の内側の余白。
  readonly paddingTop?: number;

  /**
   * Bottom padding.
   */
  // 下側の内側の余白。
  readonly paddingBottom?: number;

  /**
   * Left padding.
   */
  // 左側の内側の余白。
  readonly paddingLeft?: number;

  /**
   * Right padding.
   */
  // 右側の内側の余白。
  readonly paddingRight?: number;

  /**
   * This property defines the ability for a flex item to grow if necessary.
   * See [flex-grow](https://css-tricks.com/almanac/properties/f/flex-grow/).
   */
  // 必要に応じてフレックス項目がどれだけ伸びるかを指定する。
  // 詳しくは flex-grow を参照。
  readonly flexGrow?: number;

  /**
   * It specifies the “flex shrink factor”, which determines how much the flex item will shrink relative to the rest of the flex items in the flex container when there isn’t enough space on the row.
   * See [flex-shrink](https://css-tricks.com/almanac/properties/f/flex-shrink/).
   */
  // 行の空きが足りないとき、他のフレックス項目に対してこの項目をどの程度縮めるかを決める縮小係数。
  // 詳しくは flex-shrink を参照。
  readonly flexShrink?: number;

  /**
   * It establishes the main-axis, thus defining the direction flex items are placed in the flex container.
   * See [flex-direction](https://css-tricks.com/almanac/properties/f/flex-direction/).
   */
  // 主軸を定め、フレックスコンテナ内に項目を並べる向きを指定する。
  // 詳しくは flex-direction を参照。
  readonly flexDirection?: 'row' | 'column' | 'row-reverse' | 'column-reverse';

  /**
   * It specifies the initial size of the flex item, before any available space is distributed according to the flex factors.
   * See [flex-basis](https://css-tricks.com/almanac/properties/f/flex-basis/).
   */
  // 伸縮係数に従って空き領域を配分する前の、フレックス項目の初期サイズを指定する。
  // 詳しくは flex-basis を参照。
  readonly flexBasis?: number | string;

  /**
   * It defines whether the flex items are forced in a single line or can be flowed into multiple lines. If set to multiple lines, it also defines the cross-axis which determines the direction new lines are stacked in.
   * See [flex-wrap](https://css-tricks.com/almanac/properties/f/flex-wrap/).
   */
  // フレックス項目を一列に保つか複数行に折り返すかを指定する。
  // 折り返す場合は交差軸も定め、新しい行が積み重なる向きを決める。
  // 詳しくは flex-wrap を参照。
  readonly flexWrap?: 'nowrap' | 'wrap' | 'wrap-reverse';

  /**
   * The align-items property defines the default behavior for how items are laid out along the cross axis (perpendicular to the main axis).
   * See [align-items](https://css-tricks.com/almanac/properties/a/align-items/).
   */
  // align-items は、主軸に直交する交差軸に沿って項目を配置する既定の方法を指定する。
  readonly alignItems?: 'flex-start' | 'center' | 'flex-end' | 'stretch';

  /**
   * It makes possible to override the align-items value for specific flex items.
   * See [align-self](https://css-tricks.com/almanac/properties/a/align-self/).
   */
  // 個々のフレックス項目について align-items の指定を上書きできる。
  // 詳しくは align-self を参照。
  readonly alignSelf?: 'flex-start' | 'center' | 'flex-end' | 'auto';

  /**
   * It defines the alignment along the main axis.
   * See [justify-content](https://css-tricks.com/almanac/properties/j/justify-content/).
   */
  // 主軸に沿った配置を指定する。
  // 詳しくは justify-content を参照。
  readonly justifyContent?:
    | 'flex-start'
    | 'flex-end'
    | 'space-between'
    | 'space-around'
    | 'space-evenly'
    | 'center';

  /**
   * Width of the element in spaces.
   * You can also set it in percent, which will calculate the width based on the width of parent element.
   */
  // 要素の幅（空白文字の個数）。
  readonly width?: number | string;

  /**
   * Height of the element in lines (rows).
   * You can also set it in percent, which will calculate the height based on the height of parent element.
   */
  // 行数で指定する要素の高さ。
  // パーセントで指定すると親要素の高さを基に計算する。
  readonly height?: number | string;

  /**
   * Sets a minimum width of the element.
   */
  // 要素の最小幅を指定する。
  readonly minWidth?: number | string;

  /**
   * Sets a minimum height of the element.
   */
  // 要素の最小の高さを指定する。
  readonly minHeight?: number | string;

  /**
   * Sets a maximum width of the element.
   */
  // 要素の最大幅を指定する。
  readonly maxWidth?: number | string;

  /**
   * Sets a maximum height of the element.
   */
  // 要素の最大の高さを指定する。
  readonly maxHeight?: number | string;

  /**
   * Set this property to `none` to hide the element.
   */
  // none を指定すると要素を非表示にする。
  readonly display?: 'flex' | 'none';

  /**
   * Add a border with a specified style.
   * If `borderStyle` is `undefined` (which it is by default), no border will be added.
   */
  // 指定したスタイルで枠線を付ける。
  // borderStyle が既定の undefined なら枠線を描かない。
  readonly borderStyle?: BorderStyle;

  /**
   * Determines whether top border is visible.
   *
   * @default true
   */
  // 上の枠線を表示するかを指定する。
  // 既定は true。
  readonly borderTop?: boolean;

  /**
   * Determines whether bottom border is visible.
   *
   * @default true
   */
  // 下の枠線を表示するかを指定する。
  // 既定は true。
  readonly borderBottom?: boolean;

  /**
   * Determines whether left border is visible.
   *
   * @default true
   */
  // 左の枠線を表示するかを指定する。
  // 既定は true。
  readonly borderLeft?: boolean;

  /**
   * Determines whether right border is visible.
   *
   * @default true
   */
  // 右の枠線を表示するかを指定する。
  // 既定は true。
  readonly borderRight?: boolean;

  /**
   * Change border color.
   * Shorthand for setting `borderTopColor`, `borderRightColor`, `borderBottomColor` and `borderLeftColor`.
   */
  // 枠線の色。
  // borderTopColor、borderRightColor、borderBottomColor、borderLeftColor をまとめて指定する。
  readonly borderColor?: Color;

  /**
   * Change top border color.
   * Accepts raw color values (rgb, hex, ansi).
   */
  // 色の値を直接指定できる（RGB、16 進数、ANSI）。
  readonly borderTopColor?: Color;

  /**
   * Change bottom border color.
   * Accepts raw color values (rgb, hex, ansi).
   */
  // 色の値を直接指定できる（RGB、16 進数、ANSI）。
  readonly borderBottomColor?: Color;

  /**
   * Change left border color.
   * Accepts raw color values (rgb, hex, ansi).
   */
  // 色の値を直接指定できる（RGB、16 進数、ANSI）。
  readonly borderLeftColor?: Color;

  /**
   * Change right border color.
   * Accepts raw color values (rgb, hex, ansi).
   */
  // 色の値を直接指定できる（RGB、16 進数、ANSI）。
  readonly borderRightColor?: Color;

  /**
   * Dim the border color.
   * Shorthand for setting `borderTopDimColor`, `borderBottomDimColor`, `borderLeftDimColor` and `borderRightDimColor`.
   *
   * @default false
   */
  // 枠線の色を暗くする。
  // borderTopDimColor、borderBottomDimColor、borderLeftDimColor、borderRightDimColor をまとめて指定する。
  // 既定は false。
  readonly borderDimColor?: boolean;

  /**
   * Dim the top border color.
   *
   * @default false
   */
  // 上の枠線の色を暗くする。
  // 既定は false。
  readonly borderTopDimColor?: boolean;

  /**
   * Dim the bottom border color.
   *
   * @default false
   */
  // 下の枠線の色を暗くする。
  // 既定は false。
  readonly borderBottomDimColor?: boolean;

  /**
   * Dim the left border color.
   *
   * @default false
   */
  // 左の枠線の色を暗くする。
  // 既定は false。
  readonly borderLeftDimColor?: boolean;

  /**
   * Dim the right border color.
   *
   * @default false
   */
  // 右の枠線の色を暗くする。
  // 既定は false。
  readonly borderRightDimColor?: boolean;

  /**
   * Add text within the border. Only applies to top or bottom borders.
   */
  // 枠線内にテキストを加える。
  // 上下の枠線だけに適用する。
  readonly borderText?: BorderTextOptions;

  /**
   * Background color for the box. Fills the interior with background-colored
   * spaces and is inherited by child text nodes as their default background.
   */
  // ボックスの背景色。
  // 内部を背景色付きの空白で塗りつぶし、子のテキストノードも既定の背景色として引き継ぐ。
  readonly backgroundColor?: Color;

  /**
   * Fill the box's interior (padding included) with spaces before
   * rendering children, so nothing behind it shows through. Like
   * `backgroundColor` but without emitting any SGR — the terminal's
   * default background is used. Useful for absolute-positioned overlays
   * where Box padding/gaps would otherwise be transparent.
   */
  // 子要素を描く前に、内側の余白も含めてボックスの内部を空白で埋め、背後を透かさない。
  // backgroundColor と同様だが SGR は出力せず、端末の既定の背景色を使う。
  // 絶対配置で重ねたボックスの余白や間隔から後ろが見えるときに使う。
  readonly opaque?: boolean;

  /**
   * Behavior for an element's overflow in both directions.
   * 'scroll' constrains the container's size (children do not expand it)
   * and enables scrollTop-based virtualized scrolling at render time.
   *
   * @default 'visible'
   */
  // 要素から内容が縦または横にはみ出す場合の扱い。
  // scroll はコンテナの大きさを制限し、子要素による拡張を抑えて、描画時に scrollTop に基づく仮想スクロールを有効にする。
  // 既定は visible。
  readonly overflow?: 'visible' | 'hidden' | 'scroll';

  /**
   * Behavior for an element's overflow in horizontal direction.
   *
   * @default 'visible'
   */
  // 横方向にはみ出した内容の扱い。
  // 既定は visible。
  readonly overflowX?: 'visible' | 'hidden' | 'scroll';

  /**
   * Behavior for an element's overflow in vertical direction.
   *
   * @default 'visible'
   */
  // 縦方向にはみ出した内容の扱い。
  // 既定は visible。
  readonly overflowY?: 'visible' | 'hidden' | 'scroll';

  /**
   * Exclude this box's cells from text selection in fullscreen mode.
   * Cells inside this region are skipped by both the selection highlight
   * and the copied text — useful for fencing off gutters (line numbers,
   * diff sigils) so click-drag over a diff yields clean copyable code.
   * Only affects alt-screen text selection; no-op otherwise.
   *
   * `'from-left-edge'` extends the exclusion from column 0 to the box's
   * right edge for every row it occupies — this covers any upstream
   * indentation (tool message prefix, tree lines) so a multi-row drag
   * doesn't pick up leading whitespace from middle rows.
   */
  // 全画面モードで、このボックス内のセルを選択の強調表示とコピー対象から外す。
  // 行番号や差分記号の欄を除けば、差分をドラッグしてコードだけをコピーできる。
  // 代替画面のテキスト選択時だけ有効。
  // from-left-edge はボックスが占める各行で第 0 列からボックスの右端までを除外し、ツールメッセージの接頭辞やツリーの線が作る字下げを含め、複数行選択時に途中の行頭の空白が混じるのを防ぐ。
  readonly noSelect?: boolean | 'from-left-edge';
};

// 【補足】ここから下は Styles の各グループを LayoutNode の setter 呼び出しに変換する内部関数群。
// どれも「style にキーが存在するときだけ」設定するので、差分適用（一部のキーだけ変更）でも他の設定を壊さない。
const applyPositionStyles = (node: LayoutNode, style: Styles): void => {
  if ('position' in style) {
    node.setPositionType(
      style.position === 'absolute'
        ? LayoutPositionType.Absolute
        : LayoutPositionType.Relative,
    );
  }
  if ('top' in style) applyPositionEdge(node, 'top', style.top);
  if ('bottom' in style) applyPositionEdge(node, 'bottom', style.bottom);
  if ('left' in style) applyPositionEdge(node, 'left', style.left);
  if ('right' in style) applyPositionEdge(node, 'right', style.right);
};

// 【補足】位置の 1 辺を設定する。文字列は '50%' のようなパーセント指定とみなし parseInt で数値化する。
// undefined の場合は NaN を設定する。Yoga では NaN が「未指定（auto）」を意味する。
function applyPositionEdge(
  node: LayoutNode,
  edge: 'top' | 'bottom' | 'left' | 'right',
  v: number | `${number}%` | undefined,
): void {
  if (typeof v === 'string') {
    node.setPositionPercent(edge, Number.parseInt(v, 10));
  } else if (typeof v === 'number') {
    node.setPosition(edge, v);
  } else {
    node.setPosition(edge, Number.NaN);
  }
}

const applyOverflowStyles = (node: LayoutNode, style: Styles): void => {
  // Yoga's Overflow controls whether children expand the container.
  // 'hidden' and 'scroll' both prevent expansion; 'scroll' additionally
  // signals that the renderer should apply scrollTop translation.
  // overflowX/Y are render-time concerns; for layout we use the union.
  // Yoga の Overflow は子要素によってコンテナが広がるかを決める。
  // hidden と scroll はどちらも拡張を防ぎ、scroll は描画側に scrollTop に応じた移動も要求する。
  // overflowX と overflowY は描画時に扱い、レイアウトには両方向を合わせた設定を使う。
  const y = style.overflowY ?? style.overflow;
  const x = style.overflowX ?? style.overflow;
  if (y === 'scroll' || x === 'scroll') {
    node.setOverflow(LayoutOverflow.Scroll);
  } else if (y === 'hidden' || x === 'hidden') {
    node.setOverflow(LayoutOverflow.Hidden);
  } else if (
    'overflow' in style ||
    'overflowX' in style ||
    'overflowY' in style
  ) {
    node.setOverflow(LayoutOverflow.Visible);
  }
};

// 【補足】marginLeft / marginRight は LayoutEdge.Start / End（書字方向に依存する論理的な辺）に設定している。
// 一方 padding は Left / Right（物理的な辺）を使う。左から右に書く端末環境では結果は同じ【推測: 上流 Ink の実装を踏襲】。
// 個別の辺で `||` を使っているのは、0 や undefined をすべて 0 として扱うため（?? は null/undefined だけを置き換える）。
const applyMarginStyles = (node: LayoutNode, style: Styles): void => {
  if ('margin' in style) {
    node.setMargin(LayoutEdge.All, style.margin ?? 0);
  }

  if ('marginX' in style) {
    node.setMargin(LayoutEdge.Horizontal, style.marginX ?? 0);
  }

  if ('marginY' in style) {
    node.setMargin(LayoutEdge.Vertical, style.marginY ?? 0);
  }

  if ('marginLeft' in style) {
    node.setMargin(LayoutEdge.Start, style.marginLeft || 0);
  }

  if ('marginRight' in style) {
    node.setMargin(LayoutEdge.End, style.marginRight || 0);
  }

  if ('marginTop' in style) {
    node.setMargin(LayoutEdge.Top, style.marginTop || 0);
  }

  if ('marginBottom' in style) {
    node.setMargin(LayoutEdge.Bottom, style.marginBottom || 0);
  }
};

const applyPaddingStyles = (node: LayoutNode, style: Styles): void => {
  if ('padding' in style) {
    node.setPadding(LayoutEdge.All, style.padding ?? 0);
  }

  if ('paddingX' in style) {
    node.setPadding(LayoutEdge.Horizontal, style.paddingX ?? 0);
  }

  if ('paddingY' in style) {
    node.setPadding(LayoutEdge.Vertical, style.paddingY ?? 0);
  }

  if ('paddingLeft' in style) {
    node.setPadding(LayoutEdge.Left, style.paddingLeft || 0);
  }

  if ('paddingRight' in style) {
    node.setPadding(LayoutEdge.Right, style.paddingRight || 0);
  }

  if ('paddingTop' in style) {
    node.setPadding(LayoutEdge.Top, style.paddingTop || 0);
  }

  if ('paddingBottom' in style) {
    node.setPadding(LayoutEdge.Bottom, style.paddingBottom || 0);
  }
};

// 【補足】Flexbox 関連のプロパティを設定する。文字列で受け取った値を LayoutFlexDirection 等の定数に対応付ける。
// flexShrink は数値以外（undefined）が来たら CSS の既定値と同じ 1 に戻す。
const applyFlexStyles = (node: LayoutNode, style: Styles): void => {
  if ('flexGrow' in style) {
    node.setFlexGrow(style.flexGrow ?? 0);
  }

  if ('flexShrink' in style) {
    node.setFlexShrink(
      typeof style.flexShrink === 'number' ? style.flexShrink : 1,
    );
  }

  if ('flexWrap' in style) {
    if (style.flexWrap === 'nowrap') {
      node.setFlexWrap(LayoutWrap.NoWrap);
    }

    if (style.flexWrap === 'wrap') {
      node.setFlexWrap(LayoutWrap.Wrap);
    }

    if (style.flexWrap === 'wrap-reverse') {
      node.setFlexWrap(LayoutWrap.WrapReverse);
    }
  }

  if ('flexDirection' in style) {
    if (style.flexDirection === 'row') {
      node.setFlexDirection(LayoutFlexDirection.Row);
    }

    if (style.flexDirection === 'row-reverse') {
      node.setFlexDirection(LayoutFlexDirection.RowReverse);
    }

    if (style.flexDirection === 'column') {
      node.setFlexDirection(LayoutFlexDirection.Column);
    }

    if (style.flexDirection === 'column-reverse') {
      node.setFlexDirection(LayoutFlexDirection.ColumnReverse);
    }
  }

  if ('flexBasis' in style) {
    if (typeof style.flexBasis === 'number') {
      node.setFlexBasis(style.flexBasis);
    } else if (typeof style.flexBasis === 'string') {
      node.setFlexBasisPercent(Number.parseInt(style.flexBasis, 10));
    } else {
      node.setFlexBasis(Number.NaN);
    }
  }

  if ('alignItems' in style) {
    if (style.alignItems === 'stretch' || !style.alignItems) {
      node.setAlignItems(LayoutAlign.Stretch);
    }

    if (style.alignItems === 'flex-start') {
      node.setAlignItems(LayoutAlign.FlexStart);
    }

    if (style.alignItems === 'center') {
      node.setAlignItems(LayoutAlign.Center);
    }

    if (style.alignItems === 'flex-end') {
      node.setAlignItems(LayoutAlign.FlexEnd);
    }
  }

  if ('alignSelf' in style) {
    if (style.alignSelf === 'auto' || !style.alignSelf) {
      node.setAlignSelf(LayoutAlign.Auto);
    }

    if (style.alignSelf === 'flex-start') {
      node.setAlignSelf(LayoutAlign.FlexStart);
    }

    if (style.alignSelf === 'center') {
      node.setAlignSelf(LayoutAlign.Center);
    }

    if (style.alignSelf === 'flex-end') {
      node.setAlignSelf(LayoutAlign.FlexEnd);
    }
  }

  if ('justifyContent' in style) {
    if (style.justifyContent === 'flex-start' || !style.justifyContent) {
      node.setJustifyContent(LayoutJustify.FlexStart);
    }

    if (style.justifyContent === 'center') {
      node.setJustifyContent(LayoutJustify.Center);
    }

    if (style.justifyContent === 'flex-end') {
      node.setJustifyContent(LayoutJustify.FlexEnd);
    }

    if (style.justifyContent === 'space-between') {
      node.setJustifyContent(LayoutJustify.SpaceBetween);
    }

    if (style.justifyContent === 'space-around') {
      node.setJustifyContent(LayoutJustify.SpaceAround);
    }

    if (style.justifyContent === 'space-evenly') {
      node.setJustifyContent(LayoutJustify.SpaceEvenly);
    }
  }
};

// 【補足】幅・高さ・最小/最大サイズを設定する。数値はセル数、文字列はパーセント指定として扱う。
// width / height が undefined の場合は auto（内容に合わせる）に戻す。
const applyDimensionStyles = (node: LayoutNode, style: Styles): void => {
  if ('width' in style) {
    if (typeof style.width === 'number') {
      node.setWidth(style.width);
    } else if (typeof style.width === 'string') {
      node.setWidthPercent(Number.parseInt(style.width, 10));
    } else {
      node.setWidthAuto();
    }
  }

  if ('height' in style) {
    if (typeof style.height === 'number') {
      node.setHeight(style.height);
    } else if (typeof style.height === 'string') {
      node.setHeightPercent(Number.parseInt(style.height, 10));
    } else {
      node.setHeightAuto();
    }
  }

  if ('minWidth' in style) {
    if (typeof style.minWidth === 'string') {
      node.setMinWidthPercent(Number.parseInt(style.minWidth, 10));
    } else {
      // undefined means unset (NaN for Yoga), never a 0 constraint.
      // undefined は未指定（Yoga では NaN）を表す。上限や下限の 0 として扱わない。
      node.setMinWidth(style.minWidth ?? Number.NaN);
    }
  }

  if ('minHeight' in style) {
    if (typeof style.minHeight === 'string') {
      node.setMinHeightPercent(Number.parseInt(style.minHeight, 10));
    } else {
      // undefined means unset (NaN for Yoga), never a 0 constraint.
      // undefined は未指定（Yoga では NaN）を表す。上限や下限の 0 として扱わない。
      node.setMinHeight(style.minHeight ?? Number.NaN);
    }
  }

  if ('maxWidth' in style) {
    if (typeof style.maxWidth === 'string') {
      node.setMaxWidthPercent(Number.parseInt(style.maxWidth, 10));
    } else {
      // undefined means unset (NaN for Yoga), never a 0 constraint.
      // undefined は未指定（Yoga では NaN）を表す。上限や下限の 0 として扱わない。
      node.setMaxWidth(style.maxWidth ?? Number.NaN);
    }
  }

  if ('maxHeight' in style) {
    if (typeof style.maxHeight === 'string') {
      node.setMaxHeightPercent(Number.parseInt(style.maxHeight, 10));
    } else {
      // undefined means unset (NaN for Yoga), never a 0 constraint.
      // undefined は未指定（Yoga では NaN）を表す。上限や下限の 0 として扱わない。
      node.setMaxHeight(style.maxHeight ?? Number.NaN);
    }
  }
};

const applyDisplayStyles = (node: LayoutNode, style: Styles): void => {
  if ('display' in style) {
    node.setDisplay(
      style.display === 'flex' ? LayoutDisplay.Flex : LayoutDisplay.None,
    );
  }
};

// 【補足】枠線はレイアウト上 1 セル分の幅を占めるので、ここで各辺の枠線幅（0 か 1）を設定する。
// 枠線の文字や色そのものは packages/harness/cli/src/ink/render-border.ts が描画する。
const applyBorderStyles = (
  node: LayoutNode,
  style: Styles,
  resolvedStyle?: Styles,
): void => {
  // resolvedStyle is the full current style (already set on the DOM node).
  // style may be a diff with only changed properties. For border side props,
  // we need the resolved value because `borderStyle` in a diff may not include
  // unchanged border side values (e.g. borderTop stays false but isn't in the diff).
  // resolvedStyle は DOM ノードに設定済みの現在のスタイル全体。
  // style は変更項目だけの差分の場合がある。
  // たとえば borderTop が false のままなら borderStyle の差分に出ないため、個々の辺には解決済みの値を使う。
  const resolved = resolvedStyle ?? style;

  if ('borderStyle' in style) {
    const borderWidth = style.borderStyle ? 1 : 0;

    node.setBorder(
      LayoutEdge.Top,
      resolved.borderTop !== false ? borderWidth : 0,
    );
    node.setBorder(
      LayoutEdge.Bottom,
      resolved.borderBottom !== false ? borderWidth : 0,
    );
    node.setBorder(
      LayoutEdge.Left,
      resolved.borderLeft !== false ? borderWidth : 0,
    );
    node.setBorder(
      LayoutEdge.Right,
      resolved.borderRight !== false ? borderWidth : 0,
    );
  } else {
    // Handle individual border property changes (when only borderX changes without borderStyle).
    // Skip undefined values — they mean the prop was removed or never set,
    // not that a border should be enabled.
    // borderStyle を変えずに特定の辺のプロパティだけを更新した場合を扱う。
    // undefined は削除または未設定を表し、枠線を有効にする指定ではないため読み飛ばす。
    if ('borderTop' in style && style.borderTop !== undefined) {
      node.setBorder(LayoutEdge.Top, style.borderTop === false ? 0 : 1);
    }
    if ('borderBottom' in style && style.borderBottom !== undefined) {
      node.setBorder(LayoutEdge.Bottom, style.borderBottom === false ? 0 : 1);
    }
    if ('borderLeft' in style && style.borderLeft !== undefined) {
      node.setBorder(LayoutEdge.Left, style.borderLeft === false ? 0 : 1);
    }
    if ('borderRight' in style && style.borderRight !== undefined) {
      node.setBorder(LayoutEdge.Right, style.borderRight === false ? 0 : 1);
    }
  }
};

const applyGapStyles = (node: LayoutNode, style: Styles): void => {
  if ('gap' in style) {
    node.setGap(LayoutGutter.All, style.gap ?? 0);
  }

  if ('columnGap' in style) {
    node.setGap(LayoutGutter.Column, style.columnGap ?? 0);
  }

  if ('rowGap' in style) {
    node.setGap(LayoutGutter.Row, style.rowGap ?? 0);
  }
};

// 【補足】エントリポイント。reconciler.ts から次の 2 通りで呼ばれる:
// 1. applyProp() で style プロップ全体を適用する（resolvedStyle なし）。
// 2. commitUpdate で差分だけを適用する（第 3 引数に新しい style 全体を resolvedStyle として渡す）。
// 適用順は固定で、後のグループが前のグループの設定を上書きすることはない（扱うプロパティが重ならないため）。
const styles = (
  node: LayoutNode,
  style: Styles = {},
  resolvedStyle?: Styles,
): void => {
  applyPositionStyles(node, style);
  applyOverflowStyles(node, style);
  applyMarginStyles(node, style);
  applyPaddingStyles(node, style);
  applyFlexStyles(node, style);
  applyDimensionStyles(node, style);
  applyDisplayStyles(node, style);
  applyBorderStyles(node, style, resolvedStyle);
  applyGapStyles(node, style);
};

export default styles;
