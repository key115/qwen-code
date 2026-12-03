/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { DefaultSessionTranscriptStore } from '../domain/impl/writer/default-session-transcript-store.js';

/**
 * Creates the process-scoped {@link SessionTranscriptStore} singleton.
 *
 * The store is intentionally created through a factory so tests can substitute
 * in-memory file systems and state readers.
 *
 * 日本語
 * プロセス単位の SessionTranscriptStore シングルトンを生成する。
 *
 * テストでインメモリのファイルシステムや状態リーダーに差し替えられるよう、意図的にファクトリー経由で生成する。
 *
 * 【補足】このファイルの役割: ストア生成の窓口。呼び出し元は sessions/index.ts で、そこで 1 回だけ呼ばれ
 * モジュールレベルの定数として保持されることで「シングルトン」になる（この関数自体は呼ぶたびに新しいインスタンスを返す）。
 */
export function createSessionTranscriptStore(): DefaultSessionTranscriptStore {
  return new DefaultSessionTranscriptStore();
}
