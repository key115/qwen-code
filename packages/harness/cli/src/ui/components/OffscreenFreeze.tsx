/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 画面外（端末のスクロールバック）に流れた履歴行の再描画を止める性能最適化用の部品。
// 【補足】なぜ必要か: 通常モードの Ink は履歴全体を毎回描き直そうとするため、会話が長くなると
// 画面に見えていない古い行の React 処理だけで重くなる。そこで画面外の行は「前回の要素をそのまま返す」ことで
// React に差分なしと判断させ、子要素の再計算をスキップさせる。
// 呼び出し元は components/HistoryItemDisplay.tsx と components/AppHeader.tsx（layoutKey に端末幅を渡す）。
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
  // 【補足】上の 'use no memo' は React Compiler に「この関数を自動メモ化しない」と伝えるディレクティブ。
  // ここでは ref の値を描画中に読み書きする意図的な実装なので、自動最適化で挙動が変わらないようにしている。
  // 処理の流れ:
  // 1. useTerminalViewport で、この行が端末の表示範囲内にあるか（isVisible）を調べる。
  // 2. 次のいずれかなら、新しい children をキャッシュに入れ直す（＝通常どおり描画する）:
  //    見えている / 代替画面バッファ（全体を自前で管理するので凍結不要）/ 端末幅が変わった / テーマが変わった。
  // 3. それ以外（画面外で変化なし）は前回の children をそのまま返し、React に再描画を省かせる。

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
