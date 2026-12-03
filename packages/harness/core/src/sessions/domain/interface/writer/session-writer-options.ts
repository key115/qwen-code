/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SessionTranscriptStore.acquireWriter() に渡す任意オプション。
// cwd / entrypoint / version / userType / gitBranch は、書き込む各エントリーに共通で付与される「刻印」になる。

/** Options used when acquiring a transcript writer for a session. （セッションのトランスクリプトライター取得時のオプション） */
export interface SessionWriterOptions {
  /** Explicit transcript bucket directory; falls back to the default bucket. （明示的なトランスクリプト格納ディレクトリ。省略時は既定の格納先） */
  readonly bucketDir?: string;
  /** Effective working directory stamped on every persisted entry. （永続化する全エントリーに刻む実効作業ディレクトリ） */
  readonly cwd?: string;
  /** Where the session was started from. （セッションの開始元） */
  readonly entrypoint?: string;
  /** CLI/SDK version that writes the session. （セッションを書き込む CLI/SDK のバージョン） */
  readonly version?: string;
  /** User type stamp, e.g. 'external' for interactive sessions. （ユーザー種別。例: 対話セッションなら 'external'） */
  readonly userType?: string;
  /** Most recently recorded git branch in the active chain. （アクティブチェーンで最後に記録された git ブランチ） */
  readonly gitBranch?: string;
}
