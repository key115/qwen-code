/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionManager } from '../domain/interface/manager/session-manager.js';
import type { SessionTranscriptStore } from '../domain/interface/writer/session-transcript-store.js';
import { StandardSessionManager } from '../domain/impl/manager/standard-session-manager.js';
import { FileSystemSessionReader } from '../infra/reader/file-system-reader.js';

// 【補足】このファイルの役割: 既定の SessionManager（StandardSessionManager）を組み立てる。
// 読み込みはファイルシステムベースの FileSystemSessionReader、書き込みは渡されたストアを使う。
// 呼び出し元: sessions/index.ts（プロセス単一の sessionManager を生成）。

// 【補足】store を渡すと、rename / fork などの書き込みでそのストア（共有ライター）を使う。
// index.ts ではプロセス共通の sessionTranscriptStore を渡し、同じファイルへの書き込み口を一本化している。
export interface CreateSessionManagerOptions {
  readonly store?: SessionTranscriptStore;
}

/**
 * Creates the default {@link SessionManager} implementation.
 *
 * 日本語
 * 既定の SessionManager 実装を生成する。
 */
export function createSessionManager(
  options: CreateSessionManagerOptions = {},
): SessionManager {
  return new StandardSessionManager({
    repository: new FileSystemSessionReader(),
    store: options.store,
  });
}
