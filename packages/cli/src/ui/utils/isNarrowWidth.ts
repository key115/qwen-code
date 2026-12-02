/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 端末幅が「狭い」（80 桁未満）かを判定する。狭い場合はフッターや
// ローディング表示などを縦並び・省略表示に切り替える。呼び出し元: packages/cli/src/ui/components/Footer.tsx、
// LoadingIndicator.tsx、ContextSummaryDisplay.tsx、packages/cli/src/ui/opentui/opentui-footer.tsx など。
export function isNarrowWidth(width: number): boolean {
  return width < 80;
}
