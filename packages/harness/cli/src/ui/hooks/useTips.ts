/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useState } from 'react';
import { persistentState } from '../../utils/persistentState.js';

// 【補足】このファイルの役割: 起動時のヘッダー（ui/components/AppHeader.tsx）に表示する「使い方のヒント」を、
// インストールごとに最大 10 回まで表示するためのフック。表示回数は persistentState
// （グローバル設定ディレクトリの state.json に保存される永続状態）の tipsShown キーに記録する。
interface UseTipsResult {
  /** Whether tips are still within the per-install impression budget. */
  // インストールごとのヒントの表示回数に、まだ余裕があるかどうか。
  showTips: boolean;
  /**
   * Record one impression. Call this only once the tips are ACTUALLY displayed
   * — counting on mount would burn impressions when the box is suppressed
   * (e.g. a too-narrow terminal). Idempotent within a launch.
   */
  // ヒントの表示を 1 回記録する。
  // ヒントが実際に表示された時だけ呼ぶ。
  // マウント時に数えると、端末の幅不足などで表示欄が抑止された時にも回数を消費してしまう。
  // 1 回の起動中に繰り返し呼んでも、結果は変わらない。
  markShown: () => void;
}

// Module scope, not a per-mount ref: the header can remount within one launch
// (e.g. a `conversationKey` bump on --resume) and a per-mount guard would count
// a second impression each time.
// マウントごとの ref ではなく、モジュール単位で保持する。
// --resume で conversationKey が変わる場合など、1 回の起動中にヘッダーが再マウントされることがあり、マウント単位ではそのたびに表示回数を余分に数えてしまう。
let tipsCountedThisLaunch = false;

/** Reset the per-launch impression flag. Test-only. */
// 起動ごとの表示記録フラグをリセットする。
// テスト専用。
export function _clearTipsShownForTest(): void {
  tipsCountedThisLaunch = false;
}

// 【補足】表示回数は初回描画時に一度だけ読み込む（useState の初期化関数）。
// markShown は 1 回の起動中に 1 回だけ回数を増やす。上限（10 回）に達していれば何もしない。
export function useTips(): UseTipsResult {
  const [tipsCount] = useState(() => persistentState.get('tipsShown') ?? 0);

  const showTips = tipsCount < 10;

  const markShown = useCallback(() => {
    if (!showTips || tipsCountedThisLaunch) return;
    tipsCountedThisLaunch = true;
    persistentState.set('tipsShown', tipsCount + 1);
  }, [tipsCount, showTips]);

  return { showTips, markShown };
}
