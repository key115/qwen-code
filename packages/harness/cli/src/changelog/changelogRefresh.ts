/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { runLogger, type UiLocale } from '@qwen-code/core';
import { getUiLocale, onUiLocaleChange } from '../ui/i18n/uiLocaleState.js';
import { onUpdateSuccess } from '../utils/updateEventEmitter.js';
import { fetchChangelogForLocale, getChangelogUrl } from './changelogFetch.js';

// 【補足】このファイルの役割: TUI 起動中、変更履歴（changelog / リリースノート）を
// バックグラウンドで取得・更新し続ける仕組みを開始する。ui/App.tsx の useEffect から
// startChangelogRefresh() が呼ばれ、戻り値の停止関数はアンマウント時の後始末に使われる。
// 取得結果はプロセス全体のキャッシュ（changelogFetch.ts）に入り、useChangelog.ts で参照される。

/**
 * Keep the TUI's changelog aligned with its locale: fetch it for the locale
 * the UI renders in (and again whenever that changes), and refresh it after
 * each successful CLI update. Returns a function that stops following.
 */
// TUI の表示言語で変更履歴を取得し、
// 言語が変わるたびに取得し直す。CLI が更新に成功した
// ときにも更新する。購読を終了する関数を返す。
export function startChangelogRefresh(
  getUrl: typeof getChangelogUrl = getChangelogUrl,
): () => void {
  let stopUpdateRefresh: (() => void) | undefined;

  // 【補足】follow(locale): その言語の変更履歴を非同期で取得し（失敗はログのみ、
  // Promise の .catch() で握りつぶして未処理の rejection を防ぐ）、
  // 前の言語用の「更新成功時の再取得」購読を解除してから新しい言語で購読し直す。
  // 第 3 引数 true（force）は fetchChangelog ではなく refreshChangelog を使う強制再取得。
  const follow = (locale: UiLocale) => {
    fetchChangelogForLocale(locale, getUrl).catch((error) => {
      runLogger.warn('Background changelog fetch failed:', error);
    });
    stopUpdateRefresh?.();
    stopUpdateRefresh = onUpdateSuccess(() => {
      fetchChangelogForLocale(locale, getUrl, true).catch((error) => {
        runLogger.warn(
          'Background changelog refresh after update failed:',
          error,
        );
      });
    });
  };

  const stopLocale = onUiLocaleChange(follow);
  const current = getUiLocale();
  if (current) follow(current);

  return () => {
    stopLocale();
    stopUpdateRefresh?.();
    stopUpdateRefresh = undefined;
  };
}
