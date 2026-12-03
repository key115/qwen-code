/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Factory for constructing {@link Session} aggregates.
 *
 * This is the single place in the package that is allowed to instantiate
 * the {@link SessionImpl} concrete class. All other callers receive the
 * {@link Session} interface so the aggregate implementation remains an
 * internal detail.
 *
 * 日本語
 * Session 集約を組み立てるファクトリー。
 *
 * パッケージ内で具象クラス SessionImpl をインスタンス化してよいのはここだけ。他の呼び出し側は
 * すべて Session インターフェースを受け取るので、集約の実装は内部の詳細に留まる。
 *
 * 【補足】このファイルの役割: SessionStamp → Session の変換。主な呼び出し元は
 * domain/impl/manager/standard-session-manager.ts（create / loadByStamp / ディスクからの読み込み結果の組み立て）。
 */

import { randomUUID } from 'node:crypto';
import type { Session } from '../domain/interface/session/session.js';
import type { SessionStamp } from '../domain/interface/stamp/session-stamp.js';
import { SessionImpl } from '../domain/impl/session/session-impl.js';
import { buildMessage } from './message-factory.js';
import { buildTurn, groupMessagesIntoTurns } from './turn-factory.js';

/**
 * Builds a fully populated {@link Session} from a stamp.
 *
 * Default-value logic and field assignment live here, not in the
 * {@link SessionImpl} constructor, keeping the implementation class empty
 * after `new` and letting this factory own the aggregate construction policy.
 *
 * 日本語
 * スタンプから、全フィールドを埋めた Session を組み立てる。
 *
 * 既定値の決定とフィールド代入は SessionImpl のコンストラクターではなくここで行う。
 * 実装クラスは `new` 直後は空のままにし、集約の組み立て方針はこのファクトリーが持つ。
 *
 * 【補足】処理の流れ:
 * 1. 識別子・時刻・場所などのスカラー値を既定値付きで代入（sessionId 省略時は randomUUID() で採番、
 *    updatedAt は startedAt → 現在時刻の順でフォールバック、cwd は projectDir にフォールバック）。
 * 2. 子要素: turns があればそれを優先し、メッセージはターンから平坦化して導く。
 *    turns が無く messages だけなら、メッセージを組み立ててから promptId でターンに分割する。
 * 3. 検索用メッセージは型を合わせるため強制キャスト（`as unknown as`）で代入している。
 * 4. 最後に rebuildTurns() で内部索引を同期する。
 */
export function buildSession(stamp: SessionStamp): Session {
  const now = new Date().toISOString();

  const session = new SessionImpl();
  session.sessionId = stamp.sessionId ?? randomUUID();
  session.startedAt = stamp.startedAt ?? now;
  session.updatedAt = stamp.updatedAt ?? stamp.startedAt ?? now;
  session.projectDir = stamp.projectDir ?? '';
  session.sessionPath = stamp.sessionPath ?? '';
  session.cwd = stamp.cwd ?? stamp.projectDir ?? '';
  session.index = stamp.index ?? 0;
  session.currentSession = stamp.isCurrentSession ?? false;

  session.remoteId = stamp.remoteId;
  session.entrypoint = stamp.entrypoint;
  session.version = stamp.version;
  session.userType = stamp.userType;
  session.gitBranch = stamp.gitBranch;
  session.worktree = stamp.worktree;
  session.directories = stamp.directories;
  session.transcriptProjectDir = stamp.transcriptProjectDir;
  session.transcriptBucketDir = stamp.transcriptBucketDir;
  session.sourceWorktreePath = stamp.sourceWorktreePath;
  session.displayProjectPath = stamp.displayProjectPath;
  session.tag = stamp.tag;
  session.summary = stamp.summary;
  session.lastPrompt = stamp.lastPrompt;
  session.customTitle = stamp.customTitle;
  session.aiTitle = stamp.aiTitle;
  session.fullContent = stamp.fullContent;
  session.searchableContent = stamp.searchableContent;
  session.fileSize = stamp.fileSize;

  if (stamp.turns) {
    session.turns = stamp.turns.map((turnStamp) => buildTurn(turnStamp));
    session.messages = session.turns.flatMap((turn) => turn.getMessages());
  } else if (stamp.messages) {
    session.messages = stamp.messages.map((messageStamp) =>
      buildMessage(messageStamp),
    );
    session.turns = groupMessagesIntoTurns(session.messages, session.sessionId);
  }
  // 【補足】注意: stamp.searchableMessages の要素は { role, content } のプレーンオブジェクトで
  // Message インターフェースのメソッドを持たないが、型だけ Message[] に読み替えている。
  // Session.getSearchableMessages() の要素で getUuid() 等を呼ぶと実行時エラーになり得る。
  if (stamp.searchableMessages) {
    session.searchableMessages = stamp.searchableMessages as unknown as ReadonlyArray<
      import('../domain/interface/message/message.js').Message
    >;
  }

  // Synchronize the promptId -> turn index used by incremental addMessage.
  // 増分の addMessage が使う「promptId → ターン」の索引を同期する。
  session.rebuildTurns();

  return session;
}
