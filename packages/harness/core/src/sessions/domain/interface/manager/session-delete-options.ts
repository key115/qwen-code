/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SessionManager.delete() の任意オプション。

/** Options for deleting a session. （セッション削除のオプション） */
export interface SessionDeleteOptions {
  /** Explicit transcript bucket directory; falls back to the default bucket. （明示的なトランスクリプト格納ディレクトリ。省略時は既定の格納先） */
  readonly bucketDir?: string;
}
