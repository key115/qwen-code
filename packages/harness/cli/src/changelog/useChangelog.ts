/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useSyncExternalStore } from 'react';
import type { UiLocale } from '@qwen-code/core';
import {
  fetchChangelogForLocale,
  getChangelogSnapshot,
  subscribeChangelog,
  getChangelogUrl,
  type ChangelogSnapshot,
} from './changelogFetch.js';
import { useI18nService } from '../ui/i18n/I18nServiceContext.js';

// 【補足】このファイルの役割: 変更履歴を表示する React コンポーネント
// （changelog/releaseNotesDialog.tsx）向けのカスタムフック。
// useSyncExternalStore は React 外部のストア（ここでは changelogFetch.ts のキャッシュ）を
// 購読し、値が変わると再描画させる React 標準フック。第 3 引数はサーバー描画用の取得関数。
// useEffect で言語（locale）が変わるたびに取得を開始する（失敗は無視）。
// useCallback は locale が変わらない限り同じ関数を再利用し、無駄な再購読を避ける。

/** Subscribe to the process-wide changelog snapshot. */
// プロセス全体で共有する変更履歴のスナップショットを購読する。
export function useChangelog(
  localeOverride?: UiLocale,
  getUrl: typeof getChangelogUrl = getChangelogUrl,
): ChangelogSnapshot {
  const { locale: contextLocale } = useI18nService();
  const locale = localeOverride ?? contextLocale;
  const getSnapshot = useCallback(() => getChangelogSnapshot(locale), [locale]);
  const snapshot = useSyncExternalStore(
    subscribeChangelog,
    getSnapshot,
    getSnapshot,
  );

  useEffect(() => {
    fetchChangelogForLocale(locale, getUrl).catch(() => {});
  }, [locale, getUrl]);

  return snapshot;
}
