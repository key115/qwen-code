/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useRef } from 'react';
import { useThemeRevision } from '../hooks/useThemeRevision.js';
import { Box } from 'ink';
import { useTerminalViewport } from '../../ink/hooks/use-terminal-viewport.js';
import { useAlternateBuffer } from '../hooks/useAlternateBuffer.js';

type Props = {
  children: React.ReactNode;
  /**
   * Terminal width that drove this subtree's layout. A frozen snapshot is
   * measured at one width; when the width changes the cached geometry is stale,
   * so a new value forces a re-snapshot even while the row is offscreen.
   */
  // 子要素の配置に使った端末幅。
  // 固定した表示内容の寸法はその幅で測ったものなので、幅が変わったら、行が画面外でも測定と保存をやり直す。
  layoutKey: number;
};

/**
 * Keeps the last visible React element mounted after a complete history row
 * moves into native terminal scrollback. Returning the same element reference
 * lets React skip that subtree until the row becomes visible again.
 */
// 確定済みの履歴が端末のスクロールバックに移った後も、最後に表示した React 要素をマウントしたままにする。
// 同じ参照を返すことで、その行が再び見えるまで React が子要素の処理を省ける。
export function OffscreenFreeze({ children, layoutKey }: Props): React.ReactNode {
  'use no memo';

  const themeRevision = useThemeRevision();
  const cachedThemeRevision = useRef(themeRevision);
  const bypassFreeze = useAlternateBuffer();
  const [ref, entry, , measureNow] = useTerminalViewport();
  const cachedChildren = useRef(children);
  const cachedLayoutKey = useRef(layoutKey);
  const isVisible = measureNow() ?? entry.isVisible;
  const layoutChanged = !Object.is(cachedLayoutKey.current, layoutKey);

  if (
    isVisible ||
    bypassFreeze ||
    layoutChanged ||
    cachedThemeRevision.current !== themeRevision
  ) {
    cachedChildren.current = children;
    cachedLayoutKey.current = layoutKey;
    cachedThemeRevision.current = themeRevision;
  }

  return <Box ref={ref}>{cachedChildren.current}</Box>;
}
