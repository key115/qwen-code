/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 端末の横幅が「狭い」かどうかを判定する小さなユーティリティ。
// 80 桁未満を狭い端末とみなし、Composer.tsx・LoadingIndicator.tsx・ShortcutsHelp.tsx・
// shared/MaxSizedBox.tsx などがレイアウトを縦並び・省略表示に切り替える判断に使う。
// 閾値を 1 か所にまとめておくことで、コンポーネントごとに判定がずれるのを防いでいる。

export function isNarrowWidth(width: number): boolean {
  return width < 80;
}
