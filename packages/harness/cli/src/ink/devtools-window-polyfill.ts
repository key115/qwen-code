/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: React DevTools（ブラウザー用のデバッグツール）を Node.js 上の
// Ink アプリに接続するための下準備（ポリフィル）。react-devtools-core はブラウザー環境を前提に
// しているため、import 前に window / self / WebSocket をグローバルに用意する。
// import するだけで副作用が起きるモジュールなので、次行の eslint-disable で
// 「トップレベルの副作用禁止」ルールをファイル全体で無効化している。
// 読み込み元は ink/devtools.ts で、devtools.ts は reconciler.ts から条件付きで動的 import される。
/* eslint-disable custom-rules/no-top-level-side-effects */
import ws from 'ws';

const customGlobal = globalThis as Record<string, unknown>;

// These globals must exist before importing `react-devtools-core` because
// it references `window`, `self`, and `WebSocket` at module evaluation time.
// react-devtools-core はモジュール評価時に window、self、WebSocket を参照するため、インポート前にこれらのグローバルを用意する。
// 【補足】`||=` は論理和代入。左辺が falsy（未定義など）のときだけ右辺を代入する（既存値は上書きしない）。
customGlobal['WebSocket'] ||= ws;
customGlobal['window'] ||= globalThis;
customGlobal['self'] ||= globalThis;

// Filter out Ink's internal wrapper components from the DevTools tree
// so users only see their own components.
// DevTools のツリーには利用者自身のコンポーネントだけが見えるよう、Ink 内部のラッパーを除外する。
(globalThis as any).__REACT_DEVTOOLS_COMPONENT_FILTERS__ = [
  {
    // ComponentFilterElementType – hide host components
    // ComponentFilterElementType でホストコンポーネントを非表示にする。
    type: 1,
    // ElementTypeHostComponent
    // （要素種別 7 = ホストコンポーネント。Ink では 'ink-box' や 'ink-text' がこれに当たる）
    value: 7,
    isEnabled: true,
  },
  {
    // ComponentFilterDisplayName
    // （表示名（displayName）が value と一致するコンポーネントを隠すフィルター）
    type: 2,
    value: 'InternalApp',
    isEnabled: true,
    isValid: true,
  },
  {
    // ComponentFilterDisplayName
    // （表示名（displayName）が value と一致するコンポーネントを隠すフィルター）
    type: 2,
    value: 'InternalAppContext',
    isEnabled: true,
    isValid: true,
  },
  {
    // ComponentFilterDisplayName
    // （表示名（displayName）が value と一致するコンポーネントを隠すフィルター）
    type: 2,
    value: 'InternalStdoutContext',
    isEnabled: true,
    isValid: true,
  },
  {
    // ComponentFilterDisplayName
    // （表示名（displayName）が value と一致するコンポーネントを隠すフィルター）
    type: 2,
    value: 'InternalStdinContext',
    isEnabled: true,
    isValid: true,
  },
  {
    // ComponentFilterDisplayName
    // （表示名（displayName）が value と一致するコンポーネントを隠すフィルター）
    type: 2,
    value: 'TerminalFocusContext',
    isEnabled: true,
    isValid: true,
  },
];
