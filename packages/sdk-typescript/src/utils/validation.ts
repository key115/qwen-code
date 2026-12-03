/**
 * UUID validation utilities
 *
 * 日本語
 * UUID の形式チェック用ユーティリティ。
 */

// 【補足】このファイルの役割: SDK のクエリオプションで指定されたセッション ID が UUID 形式かを検証する。
// query/createQuery.ts で options.sessionId と options.resume（再開するセッション ID）の検証に使われる。
// CLI に不正な ID を渡す前に SDK 側で分かりやすいエラーを出すことが目的。

// RFC-variant UUID v1-v5 regex pattern
// RFC 準拠バリアントの UUID（バージョン 1〜5）にマッチする正規表現。
// 【補足】3 つ目のグループ先頭 [1-5] がバージョン番号、4 つ目のグループ先頭 [89ab] がバリアントを表す。
// 末尾の i フラグで大文字・小文字を区別しない。
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Validates if a string is a valid UUID format
 *
 * 日本語
 * 文字列が正しい UUID 形式かどうかを判定する。
 * @param value - The string to validate（検証する文字列）
 * @returns True if the string is a valid UUID, false otherwise（UUID 形式なら true、そうでなければ false）
 */
export function isValidUUID(value: string): boolean {
  return UUID_REGEX.test(value);
}

/**
 * Validates a session ID and throws an error if invalid
 *
 * 日本語
 * セッション ID を検証し、不正なら例外を投げる。
 * @param sessionId - The session ID to validate（検証するセッション ID）
 * @param paramName - The name of the parameter (for error messages)（エラーメッセージに表示するパラメータ名）
 * @throws Error if the session ID is not a valid UUID（UUID 形式でなければ Error を投げる）
 */
export function validateSessionId(
  sessionId: string,
  paramName: string = 'sessionId',
): void {
  if (!isValidUUID(sessionId)) {
    throw new Error(
      `Invalid ${paramName}: "${sessionId}". Must be a valid UUID (e.g., "123e4567-e89b-12d3-a456-426614174000").`,
    );
  }
}
