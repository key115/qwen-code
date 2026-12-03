/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Session } from '../session/session.js';
import type { SessionTranscriptWriter } from './session-transcript-writer.js';
import type { SessionWriterOptions } from './session-writer-options.js';

/**
 * Process-scoped composition root for transcript writers.
 *
 * A store manages the lifecycle of all active {@link SessionTranscriptWriter}
 * instances for the current process. It is intentionally separate from
 * {@link SessionManager}: the manager owns catalog queries and deletes, while
 * the store owns writer acquisition, flushing, and shutdown.
 *
 * 日本語
 * トランスクリプトライターを束ねる、プロセス単位のコンポジションルート（composition root）。
 *
 * ストアは現在のプロセス内で有効なすべての SessionTranscriptWriter のライフサイクルを管理する。
 * 意図的に SessionManager とは分けてある: マネージャーはカタログ照会と削除を担当し、
 * ストアはライターの取得・フラッシュ・終了処理を担当する。
 *
 * 【補足】このファイルの役割: ライター管理の契約。実装は domain/impl/writer/default-session-transcript-store.ts、
 * 生成は factory/session-transcript-store-factory.ts。プロセス終了時に close() を呼んで
 * バッファに残った書き込みを確実にディスクへ出すのが主な使い道。
 */
export interface SessionTranscriptStore {
  /**
   * Acquires a writer for the given session. Multiple acquisitions for the
   * same session may return the same underlying writer or independent leases,
   * depending on the implementation; callers must still balance every
   * acquisition with a matching `writer.close()`.
   *
   * 日本語
   * 指定セッション用のライターを取得する。同じセッションに複数回取得したとき、同じライターを共有するか
   * 独立したリース（lease: 貸し出し）を返すかは実装次第。いずれにしても呼び出し側は、取得 1 回ごとに
   * 対応する `writer.close()` を必ず 1 回呼ぶこと（参照カウント的な扱い）。
   */
  acquireWriter(
    session: Session,
    options?: SessionWriterOptions,
  ): Promise<SessionTranscriptWriter>;

  /** Flushes every active writer to disk. （有効なすべてのライターをディスクへフラッシュする） */
  flushAll(): Promise<void>;

  /** Closes every active writer and releases all process-level resources. （有効なすべてのライターを閉じ、プロセス単位のリソースを解放する） */
  close(): Promise<void>;
}
