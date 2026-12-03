/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: 現在の端末サイズ（列数 columns・行数 rows）を配るコンテキスト。
// 値は ink/components/App.tsx が Provider で設定し（リサイズ時に更新）、
// ink/components/AlternateScreen.tsx、ink/hooks/use-terminal-viewport.ts、
// src/ui/hooks/useTerminalSize.ts などが読む。null は Provider の外（サイズ不明）を表す。

import { createContext } from 'react';
export type TerminalSize = {
  columns: number;
  rows: number;
};
export const TerminalSizeContext = createContext<TerminalSize | null>(null);
