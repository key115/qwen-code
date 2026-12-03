/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Portions derived from vybestack/llxprt-code (Apache-2.0),
 * Copyright 2025 Vybestack LLC. See NOTICE for attribution details.
 */

// 【補足】このファイルの役割: コンポーネントがキー入力を受け取るための最も基本的なフック。
// 標準入力の解析は KeypressContext（../contexts/KeypressContext.tsx）が一括で行い、
// このフックはそこへハンドラーを購読（subscribe）・解除（unsubscribe）するだけ。
// 主な呼び出し元: auth/AuthDialog.tsx、components/permissions/*.tsx、components/shared/TextInput.tsx など多数。
// 注意: onKeypress を useCallback で安定させないと、描画のたびに購読の解除・再登録が起こる。

import { useEffect } from 'react';
import {
  useKeypressContext,
  type KeypressHandler,
  type Key,
} from '../contexts/KeypressContext.js';

export type { Key };

/**
 * A hook that listens for keypress events from stdin.
 *
 * @param onKeypress - The callback function to execute on each keypress.
 * @param options - Options to control the hook's behavior.
 * @param options.isActive - Whether the hook should be actively listening for input.
 */
// 標準入力からのキー入力を監視するフック。
// onKeypress は各キー入力で呼ぶコールバック。
// options で動作を指定し、options.isActive で入力を監視するかどうかを決める。
export function useKeypress(
  onKeypress: KeypressHandler,
  { isActive }: { isActive: boolean },
) {
  const { subscribe, unsubscribe } = useKeypressContext();

  // 【補足】isActive が false の間は購読しない（非表示のダイアログなどがキー入力を奪わないようにするため）。
  useEffect(() => {
    if (!isActive) {
      return;
    }

    subscribe(onKeypress);
    return () => {
      unsubscribe(onKeypress);
    };
  }, [isActive, onKeypress, subscribe, unsubscribe]);
}
