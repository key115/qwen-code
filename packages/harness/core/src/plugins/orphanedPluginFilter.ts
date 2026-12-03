/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 以前は「孤立した（インストール記録の無い）プラグインキャッシュを除外する」
// フィルターを持っていたが、現在は中身が空の互換用関数だけが残っている。
// 呼び出し元: plugins/refresh.ts（キャッシュ全消去時に呼ぶ）。呼ばれても何もしない。
export function clearPluginCacheExclusions(): void {
  // Retained while callers are cleaned up in a follow-up change.
  // 呼び出し元を後続の変更で整理し終えるまで、関数だけ残している（現在は何もしない）。
}
