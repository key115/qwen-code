/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionWriterStateSnapshot } from '../../domain/impl/writer/session-writer-state.js';

// 【補足】このファイルの役割: 既存の transcript ファイルから「書き込み側（writer）の状態」を
// 復元する読み取り口のインターフェース。実装は file-system-state-reader.ts の
// FileSystemSessionWriterStateReader。default-session-transcript-store.ts が使い、
// テストでは偽実装に差し替えられる。
// load(): ファイルパスとセッション ID を受け取り、既存メッセージ UUID・最後の親 UUID・
// タイトルなどのスナップショット（SessionWriterStateSnapshot）を非同期に返す。
export interface SessionWriterStateReader {
  load(filePath: string, sessionId: string): Promise<SessionWriterStateSnapshot>;
}
