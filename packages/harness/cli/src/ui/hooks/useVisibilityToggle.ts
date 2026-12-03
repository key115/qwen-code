/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useRef, useCallback, useEffect } from 'react';
import { persistentState } from '../../utils/persistentState.js';

// 【補足】このファイルの役割: 「フォーカス UI」（補助的な表示を隠した簡潔な画面）と、詳細表示を含む通常の画面の
// 切り替え状態を管理するフック。呼び出し元: ui/AppContainer.tsx の useVisibilityToggle()。
// cleanUiDetailsVisible が true なら詳細を表示する。この値は ui/components/Composer.tsx、MainContent.tsx、
// ui/hooks/useComposerStatus.ts などで表示の切り替えに使われる。
// ユーザーの選択は persistentState の focusUiEnabled に保存され、次回起動時にも引き継がれる。

// 【補足】権限モード（承認の要否など）を切り替えたとき、詳細が隠れていても一時的に表示しておく時間（ミリ秒）。
export const PERMISSION_MODE_REVEAL_DURATION_MS = 1200;
const FOCUS_UI_ENABLED_STATE_KEY = 'focusUiEnabled';

// 【補足】状態の考え方:
// - cleanUiDetailsVisible: 現在、詳細を表示しているか（描画に使う state）。
// - cleanUiDetailsPinnedRef: ユーザーが明示的に「表示」を選んでいるか。一時表示（reveal）と区別するために使う。
// - modeRevealTimeoutRef: 一時表示を終わらせるタイマー。
export function useVisibilityToggle() {
  const [focusUiEnabledByDefault] = useState(
    () => persistentState.get(FOCUS_UI_ENABLED_STATE_KEY) === true,
  );
  const [cleanUiDetailsVisible, setCleanUiDetailsVisibleState] = useState(
    !focusUiEnabledByDefault,
  );
  const modeRevealTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const cleanUiDetailsPinnedRef = useRef(!focusUiEnabledByDefault);

  const clearModeRevealTimeout = useCallback(() => {
    if (modeRevealTimeoutRef.current) {
      clearTimeout(modeRevealTimeoutRef.current);
      modeRevealTimeoutRef.current = null;
    }
  }, []);

  // 【補足】保存するのは「フォーカス UI が有効か」なので、詳細表示の有無とは真偽が逆になる。
  const persistFocusUiPreference = useCallback((isFullUiVisible: boolean) => {
    persistentState.set(FOCUS_UI_ENABLED_STATE_KEY, !isFullUiVisible);
  }, []);

  const setCleanUiDetailsVisible = useCallback(
    (visible: boolean) => {
      clearModeRevealTimeout();
      cleanUiDetailsPinnedRef.current = visible;
      setCleanUiDetailsVisibleState(visible);
      persistFocusUiPreference(visible);
    },
    [clearModeRevealTimeout, persistFocusUiPreference],
  );

  const toggleCleanUiDetailsVisible = useCallback(() => {
    clearModeRevealTimeout();
    setCleanUiDetailsVisibleState((visible) => {
      const nextVisible = !visible;
      cleanUiDetailsPinnedRef.current = nextVisible;
      persistFocusUiPreference(nextVisible);
      return nextVisible;
    });
  }, [clearModeRevealTimeout, persistFocusUiPreference]);

  // 【補足】詳細を一時的に表示し、指定時間後に隠す。ユーザーが表示を固定（pin）しているときは何もしない。
  // 呼び出し元: ui/AppContainer.tsx の handlePermissionModeChangeWithUiReveal（権限モード変更時に現在のモードを見せるため）。
  // タイマー終了時にも pin を再確認し、その間にユーザーが表示を選んでいたら隠さない。
  const revealCleanUiDetailsTemporarily = useCallback(
    (durationMs: number = PERMISSION_MODE_REVEAL_DURATION_MS) => {
      if (cleanUiDetailsPinnedRef.current) {
        return;
      }
      clearModeRevealTimeout();
      setCleanUiDetailsVisibleState(true);
      modeRevealTimeoutRef.current = setTimeout(() => {
        if (!cleanUiDetailsPinnedRef.current) {
          setCleanUiDetailsVisibleState(false);
        }
        modeRevealTimeoutRef.current = null;
      }, durationMs);
    },
    [clearModeRevealTimeout],
  );

  useEffect(() => () => clearModeRevealTimeout(), [clearModeRevealTimeout]);

  return {
    cleanUiDetailsVisible,
    setCleanUiDetailsVisible,
    toggleCleanUiDetailsVisible,
    revealCleanUiDetailsTemporarily,
  };
}
