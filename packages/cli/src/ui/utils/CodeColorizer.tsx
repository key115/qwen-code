/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { Text, Box } from 'ink';
import type {
  Root,
  Element,
  Text as HastText,
  ElementContent,
  RootContent,
} from 'hast';
import { themeManager } from '../themes/theme-manager.js';
import type { Theme } from '../themes/theme.js';
import {
  MaxSizedBox,
  MINIMUM_MAX_HEIGHT,
} from '../components/shared/MaxSizedBox.js';
import type { LoadedSettings } from '../../config/settings.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core';
import {
  getLowlightInstance,
  isLowlightCoolingDown,
  loadLowlight,
  type Lowlight,
} from './lowlightLoader.js';

// 【補足】このファイルの役割: コードブロックを構文強調（シンタックスハイライト）して Ink の
// <Text> 要素として描画する。強調には lowlight（highlight.js を HAST（HTML の抽象構文木）で
// 返すライブラリ）を使い、HAST ノードを再帰的にたどってテーマの色を割り当てる。
// 主な呼び出し元:
// - packages/cli/src/ui/utils/MarkdownDisplay.tsx（Markdown 内の ``` コードブロック）
// - packages/cli/src/ui/components/messages/DiffRenderer.tsx（差分表示の各行、colorizeLine）
// - packages/cli/src/ui/components/ThemeDialog.tsx（テーマのプレビュー）
// 関連: ./lowlightLoader.js（lowlight の遅延読み込みと失敗時のクールダウン）、
// ../themes/theme-manager.js（現在のテーマ）、../components/shared/MaxSizedBox.js（高さ・幅の制限）。
const debugLogger = createDebugLogger('CODE_COLORIZER');

// Regex for structural box-drawing characters that are strong indicators of
// ASCII art/diagrams. These characters (│ ├ └ ┌ ┐ ┘ ┬ ┴ ┼) almost never
// appear in real code — their presence is a reliable signal of diagram content.
//
// 日本語
// ASCII アートや図を強く示す、構造的な罫線文字の正規表現。これらの文字（│ ├ └ ┌ ┐ ┘ ┬ ┴ ┼）は
// 実際のコードにはほとんど現れないため、含まれていれば図の内容だと判断してよい。
const STRUCTURAL_BOX_RE = /[│├└┌┐┘┬┴┼]/;

// Regex for detecting high ratio of CJK characters (for Chinese text blocks).
// 中国語テキストのブロックを見分けるため、CJK（漢字）文字の比率の高さを検出する正規表現。
// 【補足】`g` フラグ付きなので String.prototype.match() で全一致を配列として得られる。
// 範囲は漢字のみで、ひらがな・カタカナは含まない。
const CJK_RE = /[\u4E00-\u9FFF\u3400-\u4DBF]/g; // CJK Unified + Extension A （CJK 統合漢字と拡張 A）

/**
 * Heuristic: detect lines that are unlikely to be real code and would confuse
 * `lowlight.highlightAuto()`. Box-drawing characters in unlabeled code blocks
 * (e.g., ASCII art timelines, diagrams) can trigger unexpected language
 * grammars and produce anomalous HAST trees that crash the renderer.
 *
 * Detection strategy:
 * 1. Any structural box-drawing char (│ ├ └ ┌ etc.) → almost certainly a diagram
 * 2. High CJK ratio (>30%) → Chinese text block that confuses auto-detection
 *
 * Returns `true` if the line should skip `highlightAuto` and render as plain text.
 *
 * 日本語
 * 経験則（ヒューリスティック）: 実際のコードではなさそうで、`lowlight.highlightAuto()` を混乱させる
 * 行を検出する。言語指定のないコードブロック内の罫線文字（ASCII アートの年表や図など）は、
 * 想定外の言語文法を発動させ、レンダラーをクラッシュさせる異常な HAST ツリーを生むことがある。
 *
 * 検出方針:
 * 1. 構造的な罫線文字（│ ├ └ ┌ など）を含む → ほぼ確実に図
 * 2. CJK 文字の比率が高い（30% 超）→ 自動判定を混乱させる中国語テキストのブロック
 *
 * その行で `highlightAuto` を使わずプレーンテキストとして描画すべきなら `true` を返す。
 * 【補足】このファイル内の highlightAndRenderLine() から、言語指定が無い場合にだけ使われる。
 */
export function looksLikeDiagramOrArt(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0) return false;

  // Strategy 1: Structural box-drawing characters are a strong signal.
  // These characters (│ ├ └ ┌ ┐ ┘ ┬ ┴ ┼) almost never appear in real code.
  //
  // 日本語
  // 方針 1: 構造的な罫線文字は強い手がかり。これらの文字は実際のコードにはほとんど現れない。
  if (STRUCTURAL_BOX_RE.test(trimmed)) {
    return true;
  }

  // Strategy 2: High CJK ratio indicates a Chinese text block.
  // 方針 2: CJK 文字の比率が高ければ中国語テキストのブロックとみなす。
  // 【補足】分母は空白を除いた文字数。`|| []` は一致なしで match() が null を返す場合への備え。
  const cjkMatches = trimmed.match(CJK_RE) || [];
  const totalChars = trimmed.replace(/\s/g, '').length;
  if (totalChars > 0 && cjkMatches.length / totalChars > 0.3) {
    return true;
  }

  return false;
}

// Lowlight is heavy (~1.5 MB bundled, ~36–60 ms V8 parse). It's loaded lazily
// from `./lowlightLoader.js` via dynamic import so it lives in a separate
// esbuild chunk that's only parsed once a code block actually needs
// highlighting. To avoid leaving code blocks committed to ink's append-only
// <Static> region as plain text for the rest of the session, AppContainer
// fires `loadLowlight()` from a mount effect — in steady state the import
// is already resolved by the time any colorize call lands. The fallback
// below still handles the brief window before resolution and any
// permanent-failure path (latched inside lowlightLoader).
//
// 日本語
// lowlight は重い（バンドル後約 1.5 MB、V8 での構文解析に約 36〜60 ms）。そのため `./lowlightLoader.js`
// から動的 import で遅延読み込みし、実際に構文強調が必要になったときにだけ解析される別の
// esbuild チャンクに置いている。ink の追記専用 <Static> 領域にコードブロックがプレーンテキストのまま
// 確定し、セッション中ずっと残るのを避けるため、AppContainer はマウント時の effect で
// `loadLowlight()` を起動する。通常は、色付け処理が呼ばれる頃には import が完了している。
// 下のフォールバック処理は、完了前の短い時間帯と、恒久的な失敗（lowlightLoader 内で状態を固定）の
// 場合に対応する。
// 【補足】<Static> は一度描画した内容を再描画しない Ink の領域なので、そこに入った後で lowlight が
// 読み込まれても色は付かない。だから起動直後に先回りして読み込む。

// 【補足】HAST ノード 1 つを React ノードに変換する再帰関数。
// - text ノード: 継承した色（なければテーマ既定色）で <Text> を返す。
// - element ノード: className（例: 'hljs-keyword'）からテーマの色を探し、子へ渡すだけ。
// - root ノード: 子を順に描画する。子が無ければ null（呼び出し側が生テキストに切り替える）。
// 引数 node の型はユニオン型で、`node.type` の比較によって TypeScript が各分岐で型を絞り込む。
function renderHastNode(
  node: Root | Element | HastText | RootContent,
  theme: Theme,
  inheritedColor: string | undefined,
): React.ReactNode {
  if (node.type === 'text') {
    // Use the color passed down from parent element, or the theme's default.
    //
    // 日本語
    // 親要素から受け継いだ色、またはテーマの既定色を使う。
    const color = inheritedColor || theme.defaultColor;
    return <Text color={color}>{node.value}</Text>;
  }

  // Handle Element Nodes: Determine color and pass it down, don't wrap
  //
  // 日本語
  // 要素ノードでは色を決めて子に渡すだけで、別の要素で囲まない。
  if (node.type === 'element') {
    const nodeClasses: string[] =
      (node.properties?.['className'] as string[]) || [];
    let elementColor: string | undefined = undefined;

    // Find color defined specifically for this element's class
    //
    // 日本語
    // この要素のクラスに対して明示された色を探す。
    // 【補足】クラスは末尾から探し、最初に色が見つかったものを採用する（後ろのクラスほど優先）。
    for (let i = nodeClasses.length - 1; i >= 0; i--) {
      const color = theme.getInkColor(nodeClasses[i]);
      if (color) {
        elementColor = color;
        break;
      }
    }

    // Determine the color to pass down: Use this element's specific color
    // if found; otherwise, continue passing down the already inherited color.
    //
    // 日本語
    // 子に渡す色を決める。この要素固有の色が見つかればそれを使い、無ければ既に受け継いだ色をそのまま渡す。
    const colorToPassDown = elementColor || inheritedColor;

    // Recursively render children, passing the determined color down
    // Ensure child type matches expected HAST structure (ElementContent is common)
    //
    // 日本語
    // 決めた色を渡しながら子を再帰的に描画する。
    // 子の型が想定どおりの HAST 構造（一般的には ElementContent）に合うようにする。
    const children = node.children?.map(
      (child: ElementContent, index: number) => (
        <React.Fragment key={index}>
          {renderHastNode(child, theme, colorToPassDown)}
        </React.Fragment>
      ),
    );

    // Element nodes now only group children; color is applied by Text nodes.
    // Use a React Fragment to avoid adding unnecessary elements.
    //
    // 日本語
    // 要素ノードは子をまとめるだけになり、色は Text ノード側で付ける。
    // 不要な要素を増やさないよう React Fragment を使う。
    // 【補足】Ink では <Text> の中に <Box> を入れられないなどの制約があるため、ラッパー要素を作らない
    // ほうが安全【推測】。
    return <React.Fragment>{children}</React.Fragment>;
  }

  // Handle Root Node: Start recursion with initially inherited color
  //
  // 日本語
  // ルートノードでは、最初に受け継いだ色を使って再帰を始める。
  if (node.type === 'root') {
    // Check if children array is empty - this happens when lowlight can't detect language – fall back to plain text
    //
    // 日本語
    // 子配列が空かを調べる。lowlight が言語を判定できないとこの状態になるので、プレーンテキストに切り替える。
    if (!node.children || node.children.length === 0) {
      return null;
    }

    // Pass down the initial inheritedColor (likely undefined from the top call)
    // Ensure child type matches expected HAST structure (RootContent is common)
    //
    // 日本語
    // 最初に受け継いだ inheritedColor（最上位の呼び出しからなら通常 undefined）を子に渡す。
    // 子の型が想定どおりの HAST 構造（一般的には RootContent）に合うようにする。
    return node.children?.map((child: RootContent, index: number) => (
      <React.Fragment key={index}>
        {renderHastNode(child, theme, inheritedColor)}
      </React.Fragment>
    ));
  }

  // Handle unknown or unsupported node types
  //
  // 日本語
  // 未知または未対応のノード型を扱う。
  return null;
}

/**
 * Fires the lazy `loadLowlight()` once if the instance isn't ready yet and
 * we aren't inside the loader's failure cooldown. Returns the current
 * instance (which may still be `null` if the load is in flight or cooling
 * down). Centralising this here lets callers kick the load off-the-hot-path
 * — `colorizeCode` fires once per block, not once per rendered line, which
 * matters in the failure case: when the load is permanently broken, the
 * loader rejects synchronously and a per-line trigger would emit hundreds
 * of duplicate debug-log entries per code block.
 *
 * 日本語
 * lowlight のインスタンスがまだ用意できておらず、ローダーの失敗後クールダウン中でもなければ、
 * 遅延読み込み `loadLowlight()` を 1 回起動する。現在のインスタンスを返す（読み込み中やクールダウン中は
 * まだ `null` のことがある）。この処理をここに集約することで、呼び出し側は読み込み開始を頻繁に
 * 通る経路（ホットパス）から外せる。`colorizeCode` は描画する行ごとではなくブロックごとに 1 回だけ
 * 起動する。これは失敗時に重要で、読み込みが恒久的に壊れているとローダーは同期的に reject するため、
 * 行ごとに起動するとコードブロック 1 つにつき数百件の重複したデバッグログが出てしまう。
 * 【補足】`void promise.catch(...)` は「結果を待たない（fire-and-forget）」ことを明示する書き方。
 * catch を付けないと未処理の Promise 拒否（unhandled rejection）になる。
 */
function ensureLowlightLoading(): Lowlight | null {
  const ll = getLowlightInstance();
  if (ll) return ll;
  if (!isLowlightCoolingDown()) {
    void loadLowlight().catch((err) => {
      debugLogger.error('[CodeColorizer] failed to load lowlight:', err);
    });
  }
  return null;
}

// 【補足】1 行を構文強調して React ノードを返す。強調できない場合はいずれも元の文字列 line を返す
// （文字列も有効な React ノード）。言語指定が無いか lowlight 未登録の言語なら highlightAuto()
// で自動判定し、登録済みなら highlight(language, line) を使う。
// 【補足】行単位で強調するため、複数行にまたがる構文（ブロックコメントや複数行文字列など）は
// 正しく色付けされないことがある【推測】。
function highlightAndRenderLine(
  line: string,
  language: string | null,
  theme: Theme,
  lowlight: Lowlight | null,
): React.ReactNode {
  // Until lowlight resolves (or after a permanent failure), fall back to a
  // plain-text rendering of the line. The next React render of the
  // surrounding subtree will pick up the highlighted version on success.
  //
  // 日本語
  // lowlight の読み込みが完了するまで（または恒久的に失敗した後）は、行をプレーンテキストで描画する。
  // 読み込みに成功すれば、周囲のサブツリーが次に React で再描画されたときに強調版が使われる。
  if (!lowlight) {
    return line;
  }

  // When language is unspecified (null), skip highlightAuto for lines that
  // look like diagrams or ASCII art. Box-drawing + CJK + arrow characters
  // can confuse lowlight's auto-detection, producing anomalous HAST trees
  // that crash the renderer during React commit phase (Yoga layout).
  //
  // 日本語
  // 言語が未指定（null）の場合、図や ASCII アートに見える行では highlightAuto を使わない。
  // 罫線・CJK・矢印の文字は lowlight の自動判定を混乱させ、異常な HAST ツリーを生み、
  // React のコミットフェーズ（Yoga レイアウト計算中）にレンダラーをクラッシュさせることがある。
  if (!language && looksLikeDiagramOrArt(line)) {
    return line;
  }

  try {
    const getHighlightedLine = () =>
      !language || !lowlight.registered(language)
        ? lowlight.highlightAuto(line)
        : lowlight.highlight(language, line);

    const renderedNode = renderHastNode(getHighlightedLine(), theme, undefined);

    return renderedNode !== null ? renderedNode : line;
  } catch (_error) {
    return line;
  }
}

// 【補足】1 行だけを色付けする公開関数。行番号や高さ制限の枠は付けない。
// packages/cli/src/ui/components/messages/DiffRenderer.tsx が差分の各行に使う。
// theme 省略時は現在有効なテーマを使う。
export function colorizeLine(
  line: string,
  language: string | null,
  theme?: Theme,
): React.ReactNode {
  const activeTheme = theme || themeManager.getActiveTheme();
  return highlightAndRenderLine(
    line,
    language,
    activeTheme,
    ensureLowlightLoading(),
  );
}

/**
 * Renders syntax-highlighted code for Ink applications using a selected theme.
 *
 * @param code The code string to highlight.
 * @param language The language identifier (e.g., 'javascript', 'css', 'html')
 * @param availableHeight Optional cap on rendered rows (older lines are clipped).
 * @param maxWidth Optional cap on rendered width.
 * @param options Presentation overrides:
 *   - `theme` — theme to use (defaults to the active theme)
 *   - `settings` — loaded settings (drives showLineNumbers)
 *   - `tabWidth` — spaces per tab, default 4
 *   - `startLineNumber` — the number shown for the first line, default 1. Lets a
 *     code block that was split across streaming commits (see splitFencedMarkdown)
 *     continue its gutter numbering instead of restarting at 1.
 * @returns A React.ReactNode containing Ink <Text> elements for the highlighted code.
 *
 * 日本語
 * 選択したテーマを使い、Ink アプリケーション向けに構文強調したコードを描画する。
 * （各タグの訳）
 * - code: 強調するコード文字列。
 * - language: 言語識別子（例: 'javascript'、'css'、'html'）。
 * - availableHeight: 描画する行数の上限（任意）。超えた分は古い行（上側）が切り取られる。
 * - maxWidth: 描画幅の上限（任意）。
 * - options: 表示の上書き設定。
 *   - `theme` — 使用するテーマ（既定は現在有効なテーマ）
 *   - `settings` — 読み込み済み設定（showLineNumbers の判定に使う）
 *   - `tabWidth` — タブ 1 つあたりの空白数。既定は 4
 *   - `startLineNumber` — 先頭行に表示する番号。既定は 1。ストリーミング中の確定処理
 *     （splitFencedMarkdown 参照）で分割されたコードブロックが、1 からやり直さずに行番号を
 *     続けられるようにする。
 * - 戻り値: 強調されたコードの Ink <Text> 要素を含む React.ReactNode。
 * 【補足】【注意: 実装との差異】この JSDoc は内容的には下の colorizeCode() 関数の説明だが、
 * 直後にある ColorizeCodeOptions インターフェースに付いている（エディタのホバー表示もそちらに出る）。
 */
export interface ColorizeCodeOptions {
  theme?: Theme;
  settings?: LoadedSettings;
  tabWidth?: number;
  startLineNumber?: number;
}

export function colorizeCode(
  code: string,
  language: string | null,
  availableHeight?: number,
  maxWidth?: number,
  options: ColorizeCodeOptions = {},
): React.ReactNode {
  // 【補足】分割代入でオプションを取り出し、未指定なら既定値（tabWidth=4、startLineNumber=1）を使う。
  // 前処理として末尾の改行 1 つを取り除き、タブを空白に展開する（端末での幅計算を安定させるため）。
  // 行番号表示は設定 ui.showLineNumbers に従い、未設定なら表示する（`??` は null/undefined のときだけ右辺）。
  const { theme, settings, tabWidth = 4, startLineNumber = 1 } = options;
  const firstLineNumber = Math.max(1, Math.trunc(startLineNumber));
  const codeToHighlight = code
    .replace(/\n$/, '')
    .replace(/\t/g, ' '.repeat(tabWidth));
  const activeTheme = theme || themeManager.getActiveTheme();
  const showLineNumbers = settings?.merged.ui?.showLineNumbers ?? true;
  // Resolve the loader state once per block, not once per line. Triggers the
  // lazy import on first use; subsequent renders pick up the highlighted
  // output once the chunk lands. Hoisting this out of the per-line render
  // loop also collapses duplicate failure logs to one per block.
  //
  // 日本語
  // ローダーの状態は行ごとではなくブロックごとに 1 回だけ解決する。初回利用時に遅延 import を起動し、
  // チャンクの読み込み後の描画では強調済みの出力が使われる。行ごとの描画ループの外に出すことで、
  // 失敗ログの重複もブロックごとに 1 件にまとまる。
  const lowlight = ensureLowlightLoading();

  try {
    // Render the HAST tree using the adapted theme
    // Apply the theme's default foreground color to the top-level Text element
    //
    // 日本語
    // 適用したテーマで HAST ツリーを描画する。
    // 最上位の Text 要素にはテーマの既定の文字色を適用する。
    let lines = codeToHighlight.split('\n');
    // Pad to the widest gutter number, accounting for a non-1 start offset.
    // 開始番号が 1 以外の場合も考慮し、最も桁数の多い行番号の幅に合わせて左を埋める。
    const padWidth = String(lines.length + firstLineNumber - 1).length;

    let hiddenLinesCount = 0;

    // Optimization to avoid highlighting lines that cannot possibly be displayed.
    //
    // 日本語
    // 表示される可能性のない行の構文強調を省くための最適化。
    // 【補足】高さ上限を超える場合は先頭側の行を捨て、末尾（最新）の行だけを残す。捨てた行数は
    // hiddenLinesCount として MaxSizedBox に渡され、「… N 行省略」のような表示と行番号の補正に使われる。
    if (availableHeight !== undefined) {
      availableHeight = Math.max(availableHeight, MINIMUM_MAX_HEIGHT);
      if (lines.length > availableHeight) {
        const sliceIndex = lines.length - availableHeight;
        hiddenLinesCount = sliceIndex;
        lines = lines.slice(sliceIndex);
      }
    }

    return (
      <MaxSizedBox
        maxHeight={availableHeight}
        maxWidth={maxWidth}
        additionalHiddenLinesCount={hiddenLinesCount}
        overflowDirection="top"
      >
        {lines.map((line, index) => {
          const contentToRender = highlightAndRenderLine(
            line,
            language,
            activeTheme,
            lowlight,
          );

          return (
            <Box key={index}>
              {showLineNumbers && (
                <Text color={activeTheme.colors.Gray} selectable={false}>
                  {`${String(
                    index + firstLineNumber + hiddenLinesCount,
                  ).padStart(padWidth, ' ')} `}
                </Text>
              )}
              <Text color={activeTheme.defaultColor} wrap="wrap">
                {contentToRender}
              </Text>
            </Box>
          );
        })}
      </MaxSizedBox>
    );
  } catch (error) {
    debugLogger.error(
      `[colorizeCode] Error highlighting code for language "${language}":`,
      error,
    );
    // Fall back to plain text with default color on error
    // Also display line numbers in fallback
    //
    // 日本語
    // エラー時は既定色のプレーンテキストに切り替える。
    // フォールバック時も行番号を表示する。
    // 【注意: 実装との差異】下のコードでは本文の行を Gray（灰色）で、行番号を既定色で描画しており、
    // 「既定色のプレーンテキスト」という説明とは色の割り当てが逆になっている（通常経路では行番号が Gray）。
    const lines = codeToHighlight.split('\n');
    const padWidth = String(lines.length + firstLineNumber - 1).length;
    return (
      <MaxSizedBox
        maxHeight={availableHeight}
        maxWidth={maxWidth}
        overflowDirection="top"
      >
        {lines.map((line, index) => (
          <Box key={index}>
            {showLineNumbers && (
              <Text color={activeTheme.defaultColor} selectable={false}>
                {`${String(index + firstLineNumber).padStart(padWidth, ' ')} `}
              </Text>
            )}
            <Text color={activeTheme.colors.Gray}>{line}</Text>
          </Box>
        ))}
      </MaxSizedBox>
    );
  }
}
