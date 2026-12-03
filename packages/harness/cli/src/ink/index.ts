/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: 自前フォーク版 Ink エンジンの公開 API をまとめた「バレル（barrel）ファイル」。
// packages/harness/cli/tsconfig.json の paths で `"ink": ["./src/ink/index.ts"]` と別名が付いているため、
// UI コード（src/ui/**）の `import { Box, Text } from 'ink'` は npm の ink ではなくこのファイルに解決される。
// Java でいえば、複数パッケージのクラスを 1 つの窓口クラス経由で公開するファサードに近い。
// `export { default as X } from '...'` は他モジュールの default エクスポートを名前 X で再公開する ESM 構文、
// `export type { ... }` は型だけを再公開する（実行時には消える。verbatimModuleSyntax のため型と値を区別する）。

/**
 * Ink Engine — barrel export for GMN.
 *
 * This file re-exports everything that GMN's 200+ application files
 * import from 'ink'. The tsconfig path alias `"ink" → "./src/ink/index.ts"`
 * ensures all existing `import { ... } from 'ink'` statements resolve here
 * with zero code changes.
 */
// GMN 用に Ink エンジンのエクスポートをまとめる。
// GMN の 200 以上のアプリケーションファイルが ink から使うものをすべて再エクスポートする。
// tsconfig のパス別名で ink を ./src/ink/index.ts に対応させるため、既存のインポート文を変更せずにここへ解決できる。

// --- Components ---
// コンポーネント。
export { default as Box } from './components/Box.js';
export type { Props as BoxProps } from './components/Box.js';
export { default as Text } from './components/Text.js';
export type { Props as TextProps } from './components/Text.js';
export { default as Newline } from './components/Newline.js';
export { default as Spacer } from './components/Spacer.js';
export { Ansi } from './components/Ansi.js';

// GMN-specific components (not available in core engine)
// コアエンジンにはない GMN 固有のコンポーネント。
export { StaticRender } from './compat/StaticRender.js';
export { default as Transform } from './compat/Transform.js';

// --- Hooks ---
// フック。
export { default as useInput } from './hooks/use-input.js';
export { default as useApp } from './hooks/use-app.js';
export { default as useStdout } from './compat/use-stdout.js';
export { default as useStdin } from './compat/use-stdin.js';
export { useStdinInternal } from './compat/use-stdin-internal.js';
export { default as InternalStdinContext } from './components/StdinContext.js';
export { default as useIsScreenReaderEnabled } from './compat/use-is-screen-reader-enabled.js';
export { useTerminalViewport } from './hooks/use-terminal-viewport.js';

// --- Measurement ---
// 計測のための処理。
export { default as measureElement } from './measure-element.js';
export {
  AFTER_LAYOUT_PRIORITY,
  useAfterLayout,
} from './hooks/use-after-layout.js';
export { getBoundingBox } from './compat/getBoundingBox.js';

// --- DOM types ---
// DOM の型。
export type { DOMElement, DOMNode } from './dom.js';

// --- Utilities ---
// 補助的な処理。
export {
  default as ResizeObserver,
  ResizeObserverEntry,
} from './compat/ResizeObserver.js';

// --- AppContext (GMN's AppContainer.tsx imports AppContext and AppProps) ---
// AppContext。
// GMN の AppContainer.tsx が AppContext と AppProps をインポートする。
export { default as AppContext } from './components/AppContext.js';
export type { Props as AppProps } from './components/AppContext.js';

// --- Styled text utilities (GMN-specific, from npm ink) ---
// npm の Ink に由来する GMN 固有のスタイル付きテキスト処理。
export {
  StyledLine,
  toStyledCharacters,
  styledCharsWidth,
  wordBreakStyledChars,
  widestLineFromStyledChars,
  wrapStyledChars,
  styledLineToString,
} from './compat/styled-text.js';

// --- Render entry point ---
// 描画の呼び出し口。
// 【補足】render() はアプリ起動時に呼ばれる入口（render.ts）。renderSync / createRoot は root.ts の低レベル API。
export { render } from './render.js';
export type { Instance, GMNRenderOptions as RenderOptions } from './render.js';

// --- Re-export engine internals that advanced GMN code may need ---
// GMN の高度な処理で必要になり得る、エンジン内部の機能を再エクスポートする。
export { renderSync, createRoot } from './root.js';
export type { RenderOptions as CoreRenderOptions } from './root.js';
export { default as inkInstances } from './instances.js';
