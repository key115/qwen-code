/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MessageStamp } from './message-stamp.js';
import type { TurnStamp } from './turn-stamp.js';

/**
 * Stamp for constructing or locating a {@link Session} aggregate.
 *
 * This is the single external DTO for all Session construction pathways:
 * - `SessionManager.create` uses the identity/origin/location fields as the
 *   initial session context; omitted fields receive defaults.
 * - `SessionManager.loadByStamp` uses the full stamp as a fallback when no
 *   cached or persisted session exists for the given id.
 * - `SessionManager.load*` ignores the data fields and projects from disk.
 *
 * All fields are optional so that callers with partial data (e.g. daemon
 * RPC-loaded JSONL entries) can still construct a Session projection.
 *
 * 日本語
 * Session 集約を組み立てる、または特定するためのスタンプ。
 *
 * Session を作るすべての経路で使う唯一の外部 DTO:
 * - `SessionManager.create` は識別子/起点/場所のフィールドを初期コンテキストとして使う。省略分は既定値。
 * - `SessionManager.loadByStamp` は、指定 ID のセッションがキャッシュにもディスクにも無いときの
 *   フォールバックとして、スタンプ全体を使う。
 * - `SessionManager.load*` 系はデータフィールドを無視し、ディスクから射影する。
 *
 * 部分的なデータしか持たない呼び出し側（例: デーモンの RPC で読み込まれた JSONL エントリー）でも
 * Session の射影を作れるよう、全フィールドを任意にしている。
 *
 * 【補足】このファイルの役割: factory/session-factory.ts の buildSession() への入力。
 * 各セクション見出しの「used by ...」は、そのフィールドをどの操作が参照するかを示す。
 */
export interface SessionStamp {
  // ── Identity / origin (used by create and loadByStamp) ──
  // ── 識別子 / 起点（create と loadByStamp が使う） ──
  readonly sessionId?: string;
  readonly remoteId?: string;
  readonly entrypoint?: string;
  readonly version?: string;
  readonly userType?: string;

  // ── Location (used by create and loadByStamp) ──
  // ── 場所（create と loadByStamp が使う） ──
  readonly projectDir?: string;
  readonly sessionPath?: string;
  readonly cwd?: string;
  readonly gitBranch?: string;
  readonly worktree?: string | null;
  readonly directories?: readonly string[];

  // ── Time (used by loadByStamp) ──
  // ── 時刻（loadByStamp が使う） ──
  readonly startedAt?: string;
  readonly updatedAt?: string;

  // ── Catalog metadata (used by loadByStamp) ──
  // ── カタログ用メタデータ（loadByStamp が使う） ──
  readonly tag?: string;
  readonly summary?: string;
  readonly lastPrompt?: string;
  readonly customTitle?: string;
  readonly aiTitle?: string;

  // ── Presentation / addressing (used by loadByStamp) ──
  // ── 表示 / 指し示し（loadByStamp が使う） ──
  readonly index?: number;
  readonly isCurrentSession?: boolean;
  readonly transcriptProjectDir?: string;
  readonly transcriptBucketDir?: string;
  readonly sourceWorktreePath?: string;
  readonly displayProjectPath?: string;
  readonly fullContent?: string;
  readonly searchableMessages?: ReadonlyArray<{
    role: 'user' | 'assistant';
    content: string;
  }>;
  readonly searchableContent?: string;

  // ── Statistics (used by loadByStamp) ──
  // ── 統計（loadByStamp が使う） ──
  readonly fileSize?: number;

  // ── Domain children (used by loadByStamp) ──
  // ── 子要素（loadByStamp が使う） ──
  /** Flat message chain, in chain order. （平坦なメッセージチェーン。チェーン順） */
  readonly messages?: readonly MessageStamp[];
  /** All turns of the active chain, in chain order. （アクティブチェーンの全ターン。チェーン順） */
  readonly turns?: readonly TurnStamp[];
}
