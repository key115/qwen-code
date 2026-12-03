/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useSyncExternalStore } from 'react';
import { themeManager } from '../themes/theme-manager.js';

// 【補足】このファイルの役割: テーマ（配色）が変わるたびに増える番号（revision）を返すフック。
// themeManager（ui/themes/theme-manager.ts）は色のキャッシュを破棄するたびに revision を 1 増やし、購読者に通知する。
// useSyncExternalStore は React 外部のストアを購読する標準フックで、getSnapshot の値が変わるとコンポーネントを再描画する。
// 多くの描画コンポーネント（App.tsx、MarkdownDisplay.tsx、DiffRenderer.tsx など）が呼び出し、テーマ変更時に色を描き直す。
// 戻り値を useMemo の依存値に使えば、テーマ変更時だけ色計算をやり直せる。
export function useThemeRevision(): number {
  return useSyncExternalStore(
    themeManager.subscribe,
    themeManager.getSnapshot,
    themeManager.getSnapshot,
  );
}
