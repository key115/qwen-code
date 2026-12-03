/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: フォーク（セッションの複製・分岐）でコピーされたメッセージが
// 「どのセッションのどのメッセージから来たか」を表す値オブジェクト。
// Message.getForkedFrom() の戻り値で、トランスクリプトの forkedFrom フィールドとして保存される。

/** Fork provenance: which source session and message this entry was branched from. （フォーク元: このエントリーがどのセッション・メッセージから分岐したか） */
export interface MessageForkInfo {
  /** Source session id that was forked. （フォーク元のセッション ID） */
  readonly sessionId: string;
  /** Source message UUID carried over in the fork. （フォークで引き継いだ元メッセージの UUID） */
  readonly messageUuid: string;
}
