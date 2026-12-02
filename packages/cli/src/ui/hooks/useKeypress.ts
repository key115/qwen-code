/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef } from 'react';
import type { KeypressHandler, Key } from '../contexts/KeypressContext.js';
import { useKeypressContext } from '../contexts/KeypressContext.js';
import { useContextMenu } from '../context-menu/ContextMenuContext.js';

// 【補足】このファイルの役割: stdin からのキー入力イベントを購読する、UI 全体で最も多用される基本フック。
// 実際の stdin 読み取りとキーシーケンスの解析は ui/contexts/KeypressContext.tsx が一元的に行い、
// このフックは購読（subscribe）／解除（unsubscribe）を React のライフサイクルに結びつけるだけ。
// 主な呼び出し元: ui/components/shared/TextInput.tsx、ScrollableList.tsx、各種ダイアログ、useFocus.ts など多数。
export type { Key };

/**
 * A hook that listens for keypress events from stdin.
 *
 * 日本語
 * stdin からのキー入力イベントを監視するフック。
 *
 * @param onKeypress - The callback function to execute on each keypress.（キー入力のたびに実行するコールバック関数）
 * @param options - Options to control the hook's behavior.（フックの動作を制御するオプション）
 * @param options.isActive - Whether the hook should be actively listening for input.（入力を実際に監視するかどうか）
 */
export function useKeypress(
  onKeypress: KeypressHandler,
  { isActive }: { isActive: boolean },
) {
  const { subscribe, unsubscribe } = useKeypressContext();
  const { menu, isMenuOpen } = useContextMenu();
  const onKeypressRef = useRef(onKeypress);

  onKeypressRef.current = (key) => {
    // A right-click and key can share one stdin chunk. Until the menu renders,
    // existing subscribers still hold the previous view's focus and callbacks.
    //
    // 日本語
    // 右クリックとキー入力が 1 つの stdin チャンクに同居することがある。コンテキストメニューが描画されるまでは、
    // 既存の購読者がまだ前の画面のフォーカスとコールバックを保持しているので、その間のキー入力は捨てる。
    if (menu === null && isMenuOpen()) return;
    onKeypress(key);
  };

  // 【補足】handleKeypress は依存なしの useCallback なので参照が変わらない。購読は isActive の変化時だけやり直し、
  // 実際の処理は毎レンダリングで差し替わる onKeypressRef.current に委譲する（最新のクロージャを使うための定番パターン）。
  const handleKeypress = useCallback<KeypressHandler>((key) => {
    onKeypressRef.current(key);
  }, []);

  useEffect(() => {
    if (!isActive) {
      return;
    }

    subscribe(handleKeypress);
    return () => {
      unsubscribe(handleKeypress);
    };
  }, [isActive, handleKeypress, subscribe, unsubscribe]);
}
