/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * SessionManager — the unified facade over one project's session bucket.
 *
 * Responsibilities:
 * - Read / construction surface: list, load*, create, loadByStamp, delete
 * - Day-to-day transcript appends and metadata writes are intentionally NOT
 *   exposed here; they belong to the {@link SessionTranscriptWriter} handle
 *   obtained for an open session. This keeps the manager focused on operations
 *   that need project-level context or coordination between memory and disk.
 *
 * {@link Session} objects remain pure in-memory aggregates — the manager never
 * caches them and every load returns a fresh instance.
 *
 * 日本語
 * SessionManager — 1 プロジェクト分のセッションバケットに対する統一ファサード（窓口）。
 *
 * 責務:
 * - 読み取り / 生成の窓口: list, load 系, create, loadByStamp, delete
 * - 日常的なトランスクリプト追記やメタデータ書き込みは、意図的にここでは公開しない。それらは
 *   開いているセッション用に取得する SessionTranscriptWriter ハンドルの担当。こうすることで
 *   マネージャーは「プロジェクト単位の文脈」や「メモリとディスクの調整」が必要な操作に集中できる。
 *
 * Session オブジェクトは純粋なインメモリ集約のまま。マネージャーはそれをキャッシュせず、
 * load のたびに新しいインスタンスを返す。
 *
 * 【補足】このファイルの役割: セッション管理 API の契約（インターフェース）。
 * 実装は factory/session-manager-factory.ts の createSessionManager() で生成される。
 * CLI の `--continue`（loadLatest）、`--resume <番号|uuid>`（loadByIdOrIndex）、
 * `--list-sessions`（list）などがこの API に対応する。
 * メソッドはすべて Promise を返す非同期処理（ディスク I/O を伴うため）。Java の CompletableFuture に近い。
 */

import type { Session } from '../session/session.js';
import type { SessionStamp } from '../stamp/session-stamp.js';
import type { SessionDeleteOptions } from './session-delete-options.js';
import type { SessionForkOptions } from './session-fork-options.js';
import type { SessionLoadOptions } from './session-load-options.js';
import type { SessionRenameOptions } from './session-rename-options.js';

/** Unified manager over one project's session bucket. （1 プロジェクトのセッションバケットを扱う統一マネージャー） */
export interface SessionManager {

  /**
   * Lists the project's session catalog, newest first. Metadata-derived by
   * default; see {@link SessionLoadOptions} for where-to-read, projection
   * depth, and presentation controls.
   *
   * 日本語
   * プロジェクトのセッション一覧（カタログ）を新しい順に返す。既定ではメタデータから導出する
   * （会話本文までは読まない）。読み込み先・射影の深さ・表示の制御は SessionLoadOptions を参照。
   */
  list(
    projectDir: string,
    options?: SessionLoadOptions,
  ): Promise<readonly Session[]>;

  /**
   * Lists sessions across all projects under the config root, sorted by
   * project directory ascending and then updatedAt descending.
   *
   * 日本語
   * 設定ルート配下の全プロジェクトのセッションを列挙する。プロジェクトディレクトリの昇順、
   * 次に updatedAt（更新時刻）の降順で並べる。
   */
  listAll(options?: SessionLoadOptions): Promise<readonly Session[]>;

  /**
   * Loads the project's most recently updated session (the `--continue`
   * semantic). Throws {@link SessionError} 'NO_SESSIONS_FOUND' when the
   * project has no sessions.
   *
   * 日本語
   * プロジェクトで最も最近更新されたセッションを読み込む（`--continue` の意味）。
   * セッションが無ければ SessionError 'NO_SESSIONS_FOUND' を投げる。
   */
  loadLatest(
    projectDir: string,
    options?: SessionLoadOptions,
  ): Promise<Session>;

  /**
   * Loads one session by id. Returns `null` when the id is malformed or no
   * session exists for that id. Other I/O errors are thrown.
   *
   * 日本語
   * ID で 1 セッションを読み込む。ID の形式が不正、またはその ID のセッションが無ければ `null` を返す。
   * それ以外の I/O エラーは例外として投げる。
   */
  loadById(
    projectDir: string,
    sessionId: string,
    options?: SessionLoadOptions,
  ): Promise<Session | null>;

  /**
   * Loads a session by its 1-based position in the catalog (the
   * `--resume <number>` semantic). Throws {@link SessionError}
   * 'INVALID_SESSION_IDENTIFIER' when out of range.
   *
   * 日本語
   * カタログ内の 1 始まりの位置でセッションを読み込む（`--resume <番号>` の意味）。
   * 範囲外なら SessionError 'INVALID_SESSION_IDENTIFIER' を投げる。
   */
  loadByIndex(
    projectDir: string,
    index: number,
    options?: SessionLoadOptions,
  ): Promise<Session>;

  /**
   * Resolves a session from either an id or a 1-based catalog index. This is
   * the unified entry point for `--resume` arguments that accept both forms.
   * Non-numeric values are treated as ids; numeric values are treated as
   * indexes. Throws {@link SessionError} when the identifier cannot be
   * resolved.
   *
   * 日本語
   * ID または 1 始まりのカタログ番号のどちらからでもセッションを解決する。両形式を受け付ける
   * `--resume` 引数の統一入口。数値でない値は ID、数値は番号として扱う。
   * 解決できなければ SessionError を投げる。
   */
  loadByIdOrIndex(
    projectDir: string,
    idOrIndex: string,
    options?: SessionLoadOptions,
  ): Promise<Session>;

  /**
   * Creates a new session and returns its in-memory aggregate. The
   * transcript file is materialized on the first append, not by this call.
   *
   * When `stamp.sessionId` is omitted a new UUID is generated. All other
   * stamp fields are optional and receive sensible defaults.
   *
   * 日本語
   * 新しいセッションを作り、そのインメモリ集約を返す。トランスクリプトファイルはこの呼び出しでは
   * 作られず、最初の追記時に実体化する。
   *
   * `stamp.sessionId` を省略すると新しい UUID を生成する。他のスタンプ項目も任意で、妥当な既定値が入る。
   * 【補足】空ファイルを作らないので、何も入力せず終了したセッションが一覧に残らない。
   */
  create(stamp?: SessionStamp): Promise<Session>;

  /**
   * Resolves a Session from a {@link SessionStamp}.
   *
   * Resolution order:
   * 1. Load from disk if a transcript file exists for `stamp.sessionId`.
   * 2. Construct a new Session from the stamp data if no persisted session
   *    exists.
   *
   * 日本語
   * SessionStamp から Session を解決する。
   *
   * 解決順序:
   * 1. `stamp.sessionId` のトランスクリプトファイルが存在すればディスクから読み込む。
   * 2. 永続化されたセッションが無ければ、スタンプのデータから新しい Session を組み立てる。
   */
  loadByStamp(stamp: SessionStamp): Promise<Session>;

  /**
   * Deletes the session's transcript file.
   *
   * Mirrors the legacy `TranscriptStore.deleteTranscript` /
   * `sessions.deleteSession`: only the transcript file is removed; auxiliary
   * session state, checkpoints, or artifacts are out of scope for this layer.
   * Callers that need to guard against deleting the active session should do
   * so at the UI / application layer.
   *
   * Returns `true` if the transcript file was removed, `false` if it did not
   * exist or the id is unsafe. I/O failures are thrown.
   *
   * 日本語
   * セッションのトランスクリプトファイルを削除する。
   *
   * 旧実装の `TranscriptStore.deleteTranscript` / `sessions.deleteSession` と同じ挙動で、
   * 消すのはトランスクリプトファイルだけ。付随するセッション状態・チェックポイント・成果物は
   * この層の対象外。アクティブなセッションの削除を防ぎたい呼び出し側は、UI / アプリケーション層で行うこと。
   *
   * ファイルを削除できたら `true`、存在しなかった・ID が安全でない（パス走査の恐れ等）場合は `false`。
   * I/O の失敗は例外として投げる。
   */
  delete(
    projectDir: string,
    sessionId: string,
    options?: SessionDeleteOptions,
  ): Promise<boolean>;

  /**
   * Sets a custom title for the session by appending a `custom-title` entry
   * to its transcript. The session id (and therefore the transcript file name)
   * does not change; the title is a metadata layer used for display and search.
   *
   * Returns the updated {@link Session} reflecting the new title.
   * Throws {@link SessionError} 'SESSION_NOT_FOUND' when the session does not
   * exist, or 'INVALID_SESSION_TITLE' when the title is empty or too long.
   *
   * 日本語
   * トランスクリプトに `custom-title` エントリーを追記して、セッションにユーザー指定タイトルを付ける。
   * セッション ID（つまりトランスクリプトのファイル名）は変わらない。タイトルは表示と検索に使う
   * メタデータ層の情報。
   *
   * 新しいタイトルを反映した Session を返す。セッションが無ければ SessionError 'SESSION_NOT_FOUND'、
   * タイトルが空または長すぎれば 'INVALID_SESSION_TITLE' を投げる。
   */
  rename(
    projectDir: string,
    sessionId: string,
    title: string,
    options?: SessionRenameOptions,
  ): Promise<Session>;

  /**
   * Resolves a lightweight metadata-only projection of one session.
   *
   * Mirrors the legacy `TranscriptSessionInfo` read path: the returned
   * {@link Session} carries catalog metadata and message counts, but its
   * message chain is not populated. Use {@link loadById} when the full
   * conversation is required.
   *
   * Throws {@link SessionError} 'SESSION_NOT_FOUND' when the session does not
   * exist.
   *
   * 日本語
   * 1 セッションの軽量な「メタデータだけ」の射影を解決する。
   *
   * 旧実装の `TranscriptSessionInfo` の読み取り経路と同じ: 返る Session はカタログ用メタデータと
   * メッセージ数を持つが、メッセージチェーンは埋まっていない。会話全体が必要なら loadById を使う。
   *
   * セッションが無ければ SessionError 'SESSION_NOT_FOUND' を投げる。
   */
  info(
    projectDir: string,
    sessionId: string,
    options?: SessionLoadOptions,
  ): Promise<Session>;

  /**
   * Forks a source session into a new target session transcript.
   *
   * The target session id is taken from `options.targetSessionId` or generated
   * as a fresh UUID. It must differ from the source session id when provided.
   * By default the entire source chain is copied; pass `resumeSessionAt` to
   * truncate at a specific message UUID.
   *
   * Returns the newly created forked {@link Session}. Its
   * {@link Session.getForkedFrom} carries the fork provenance.
   * Throws {@link SessionError} when the source or target cannot be resolved,
   * or when the target session already exists.
   *
   * 日本語
   * フォーク元セッションを、新しいフォーク先セッションのトランスクリプトへフォーク（複製・分岐）する。
   *
   * フォーク先 ID は `options.targetSessionId` から取るか、新しい UUID を生成する。指定する場合は
   * フォーク元 ID と異なること。既定ではフォーク元チェーン全体をコピーする。特定のメッセージ UUID で
   * 切り詰めたい場合は `resumeSessionAt` を渡す。
   *
   * 新しく作られたフォーク先 Session を返し、その Session.getForkedFrom がフォーク元情報を持つ。
   * フォーク元/先を解決できない、またはフォーク先が既に存在する場合は SessionError を投げる。
   * 【注意: 実装との差異】Session インターフェース（domain/interface/session/session.ts）には
   * getForkedFrom() が無い。フォーク元情報は各 Message.getForkedFrom() に載っている。
   */
  fork(
    projectDir: string,
    sessionId: string,
    options?: SessionForkOptions,
  ): Promise<Session>;
}
