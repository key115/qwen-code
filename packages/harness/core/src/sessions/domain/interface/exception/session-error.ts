/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッション管理（SessionManager）が投げるドメイン例外の定義。
// 呼び出し側（CLI の --resume / --continue 処理など）は message 文字列ではなく code で分岐する。
// Java の「独自例外クラス + enum のエラーコード + static ファクトリーメソッド」と同じ構成。

/**
 * Error codes thrown by {@link SessionManager} operations.
 *
 * 日本語
 * SessionManager の操作が投げるエラーコード。
 * 【補足】TypeScript の文字列リテラルのユニオン型で、Java の enum に相当する（実行時は単なる文字列）。
 */
export type SessionErrorCode =
  | 'NO_SESSIONS_FOUND'
  | 'INVALID_SESSION_IDENTIFIER'
  | 'SESSION_NOT_FOUND'
  | 'INVALID_SESSION_TITLE';

/**
 * Domain error for session-manager failures.
 *
 * Callers distinguish recoverable catalog/resume errors by `code` rather
 * than parsing the message string.
 *
 * 日本語
 * セッション管理の失敗を表すドメインエラー。
 *
 * 呼び出し側は、回復可能なカタログ/再開（resume）エラーをメッセージ文字列の解析ではなく
 * `code` で見分ける。
 * 【補足】constructor 引数の `readonly code` は「パラメータプロパティ」という TS 構文で、
 * 引数宣言と同時に同名の読み取り専用フィールドを定義・代入する（Java の final フィールド + 代入の省略形）。
 * this.name を設定するのは、スタックトレースやログで "SessionError" と表示させるため。
 */
export class SessionError extends Error {
  constructor(
    readonly code: SessionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'SessionError';
  }

  /**
   * Thrown by `loadLatest` when a project has no sessions and by
   * `loadByIndex`/`loadByIdOrIndex` when the resolved catalog is empty.
   *
   * 日本語
   * プロジェクトにセッションが 1 つも無いとき `loadLatest` が投げる。また、解決したカタログが
   * 空のとき `loadByIndex` / `loadByIdOrIndex` も投げる。
   */
  static noSessionsFound(): SessionError {
    return new SessionError(
      'NO_SESSIONS_FOUND',
      'No previous sessions found for this project.',
    );
  }

  /**
   * Thrown when a resume argument cannot be resolved to an existing session.
   *
   * 日本語
   * 再開（resume）引数を既存セッションに解決できなかったときに投げる。
   * 【補足】メッセージには --list-sessions / --continue / --resume の使い方案内が含まれ、そのままユーザーに表示される。
   */
  static invalidSessionIdentifier(
    identifier: string,
    searchDir?: string,
  ): SessionError {
    const dirInfo = searchDir ? ` in ${searchDir}` : '';
    return new SessionError(
      'INVALID_SESSION_IDENTIFIER',
      `Invalid session identifier "${identifier}".\n  Searched for sessions${dirInfo}.\n  Use --list-sessions to see available sessions, then use --continue to load the most recent conversation saved under the current project directory, or use --resume {number} / --resume {uuid} to load a specific conversation.`,
    );
  }

  /**
   * Thrown by `loadById` when the id is well-formed but no session exists,
   * or when the id is in the explicit exclusion list.
   *
   * 日本語
   * `loadById` で、ID の形式は正しいがセッションが存在しないとき、
   * または ID が明示的な除外リスト（excludeSessionIds）に含まれるときに投げる。
   */
  static sessionNotFound(
    identifier: string,
    searchDir?: string,
  ): SessionError {
    const dirInfo = searchDir ? ` in ${searchDir}` : '';
    return new SessionError(
      'SESSION_NOT_FOUND',
      `Session "${identifier}" not found${dirInfo}.`,
    );
  }

  /** Thrown when a session title is empty or exceeds the length limit. （セッションタイトルが空、または長さ上限を超えるときに投げる） */
  static invalidSessionTitle(
    title: string,
    maxLength: number,
  ): SessionError {
    return new SessionError(
      'INVALID_SESSION_TITLE',
      `Session title must be a non-empty string at most ${maxLength} characters (got ${title.length}).`,
    );
  }
}
