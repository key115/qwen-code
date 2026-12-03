/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SessionManager.fork()（既存セッションを新しいトランスクリプトへ複製・分岐）の
// 任意オプション。途中で切り詰めてフォークすれば「ある時点からやり直す」用途にも使える。

/** Options for forking a session into a new transcript. （セッションを新しいトランスクリプトへフォークする際のオプション） */
export interface SessionForkOptions {
  /** Explicit transcript bucket directory; falls back to the default bucket. （明示的なトランスクリプト格納ディレクトリ。省略時は既定の格納先） */
  readonly bucketDir?: string;
  /**
   * Target session id. When omitted a new UUID is generated.
   * Must differ from the source session id when provided.
   *
   * 日本語
   * フォーク先のセッション ID。省略時は新しい UUID を生成する。
   * 指定する場合はフォーク元のセッション ID と異なっていなければならない。
   */
  readonly targetSessionId?: string;
  /** Keep the source chain only through this entry UUID. （フォーク元チェーンをこのエントリー UUID までだけ残す（以降は切り捨て）） */
  readonly resumeSessionAt?: string;
  /** Refuse the truncation unless the discarded range belongs to this turn. （切り捨てる範囲がこのターンに属していない限り、切り詰めを拒否する（安全装置）） */
  readonly resumeDropsTurn?: string;
  /** Optional title for the forked session. （フォーク先セッションの任意のタイトル） */
  readonly targetTitle?: string;
  /**
   * Fork provenance to stamp on each copied message.
   * When omitted the manager derives it from the source chain.
   *
   * 日本語
   * コピーした各メッセージに付けるフォーク元情報。省略時はマネージャーがフォーク元チェーンから導出する。
   */
  readonly forkedFrom?: {
    /** Source session id that was forked. （フォーク元のセッション ID） */
    readonly sessionId: string;
    /** Source message UUID carried over in the fork. （フォークで引き継いだ元メッセージの UUID） */
    readonly messageUuid: string;
  };
}
