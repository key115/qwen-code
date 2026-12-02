/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Opaque resume token for `readText` byte-cursor paging.
 *
 * Unsigned `base64url(JSON)`, matching `encodeOrganizedCursor` in
 * `server/session-list.ts`. Deliberately *not* the HMAC-signed scheme used by
 * `session-transcript-reader.ts`: that cursor addresses a persisted session
 * file the caller names only indirectly, whereas here the path is re-resolved
 * through the workspace boundary on every request. A forged cursor can
 * therefore only move the byte offset within a file the caller is already
 * authorised to read — precisely what `GET /file/bytes?offset=` already allows
 * — so signing would buy a key schedule and no boundary.
 *
 * What the payload *is* for is staleness: `{dev, ino}` catches a replaced file
 * and `size` catches a truncated one, turning a stale cursor into a typed
 * error instead of bytes from the wrong place.
 *
 * 日本語
 * `readText` のバイト位置カーソルによるページングで使う、中身を意識させない（opaque）再開トークン。
 *
 * 署名なしの `base64url(JSON)` で、`server/session-list.ts` の `encodeOrganizedCursor` と同じ形式である。
 * `session-transcript-reader.ts` が使う HMAC 署名方式は意図的に *使っていない*。あちらのカーソルは
 * 呼び出し側が間接的にしか名指ししない永続化セッションファイルを指すが、こちらではパスが毎回の
 * リクエストでワークスペース境界を通して再解決される。そのため偽造されたカーソルにできるのは、
 * 呼び出し側がすでに読む権限を持つファイル内でバイトオフセットを動かすことだけである — これはまさに
 * `GET /file/bytes?offset=` がすでに許していることなので、署名しても鍵管理の手間が増えるだけで、
 * 境界としては何も得られない。
 *
 * ペイロードの *本当の* 目的は古さ（staleness）の検出である: `{dev, ino}` でファイルの置き換えを、
 * `size` で切り詰めを捕まえ、古いカーソルを「間違った場所のバイトを返す」のではなく型付きエラーにする。
 */

// 【補足】このファイルの役割: 上記カーソルのエンコード/デコードと、開いたファイルとの整合性チェック。
// 主な利用元: serve/fs/workspace-file-system.ts の readText（カーソル付きページング）。
// MAX_TEXT_CURSOR_CHARS は serve/fs/index.ts から再エクスポートされ、routes/workspace-file-read.ts と
// acp-http/dispatch.ts の入力検証にも使われる。

import { FsError } from './errors.js';

const CURSOR_VERSION = 1;

/**
 * A well-formed cursor is ~120 bytes of base64url. The cap exists so a
 * hostile client cannot make us parse megabytes before rejecting.
 *
 * 日本語
 * 正しい形式のカーソルは base64url で約 120 バイトである。この上限は、悪意あるクライアントが、拒否される
 * 前に何メガバイトもの解析をさせることができないようにするためにある。
 */
export const MAX_TEXT_CURSOR_CHARS = 1024;

// 【補足】カーソルに埋め込む状態（デコード後の形）。
export interface TextCursorState {
  /** Byte offset the next page starts at. （次のページが始まるバイトオフセット） */
  off: number;
  /** File size when the cursor was minted, for shrink detection. （カーソル発行時のファイルサイズ。縮小の検出に使う） */
  size: number;
  /** Device and inode as decimal strings — `Stats` fields may be `bigint`. （デバイス番号と inode を 10 進文字列で保持する。`Stats` のフィールドは `bigint` の場合があり、JSON は bigint を扱えないため） */
  dev: string;
  ino: string;
}

// 【補足】状態にバージョン番号 v を付けて JSON 化し、URL に安全な base64url に変換する。
export function encodeTextCursor(state: TextCursorState): string {
  return Buffer.from(
    JSON.stringify({ v: CURSOR_VERSION, ...state }),
    'utf8',
  ).toString('base64url');
}

/**
 * Decode a client-supplied cursor. Shape problems are the client's fault
 * (`parse_error`); a cursor that decodes but no longer matches the file is a
 * concurrency problem (`hash_mismatch`), and that distinction is checked by
 * {@link assertCursorMatchesFile} once the file has been opened.
 *
 * 日本語
 * クライアントから渡されたカーソルをデコードする。形の問題はクライアントの責任（`parse_error`）であり、
 * デコードはできるがもうファイルと一致しないカーソルは並行性の問題（`hash_mismatch`）である。後者の
 * 区別は、ファイルを開いた後に {@link assertCursorMatchesFile} が確認する。
 * 【補足】検証順: 長さ → base64url/JSON として解析できるか → オブジェクトか →
 * バージョン一致・off/size が非負の安全な整数・dev/ino が文字列か。
 */
export function decodeTextCursor(cursor: string): TextCursorState {
  if (cursor.length === 0 || cursor.length > MAX_TEXT_CURSOR_CHARS) {
    throw new FsError(
      'parse_error',
      `cursor must be a non-empty string of at most ${MAX_TEXT_CURSOR_CHARS} characters`,
      { hint: 'pass a cursor returned by a previous read' },
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new FsError('parse_error', 'cursor is not a valid read cursor', {
      hint: 'pass a cursor returned by a previous read',
    });
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new FsError('parse_error', 'cursor is not a valid read cursor', {
      hint: 'pass a cursor returned by a previous read',
    });
  }
  const raw = parsed as Record<string, unknown>;
  const off = raw['off'];
  const size = raw['size'];
  const dev = raw['dev'];
  const ino = raw['ino'];
  if (
    raw['v'] !== CURSOR_VERSION ||
    !Number.isSafeInteger(off) ||
    (off as number) < 0 ||
    !Number.isSafeInteger(size) ||
    (size as number) < 0 ||
    typeof dev !== 'string' ||
    typeof ino !== 'string'
  ) {
    throw new FsError('parse_error', 'cursor is not a valid read cursor', {
      hint: 'pass a cursor returned by a previous read',
    });
  }
  return { off: off as number, size: size as number, dev, ino };
}

/**
 * Reject a cursor known stale through replacement or shrinkage.
 *
 * Growth is fine and is the point: appending to a log does not move the lines
 * an outstanding cursor points at. Shrinking is not — the offset may now land
 * mid-line or past the end, and the bytes there are not the ones the client
 * was reading.
 *
 * Residual: a same-inode rewrite that keeps or grows the file, or a
 * delete-and-recreate that reuses the inode, passes both checks. `mtimeMs`
 * cannot close that gap because both those cases and a valid append advance
 * it; hashing the prefix would make every page O(n), defeating the cursor.
 *
 * 日本語
 * 置き換えや縮小によって古くなったと分かるカーソルを拒否する。
 *
 * 増大は問題なく、むしろそれが目的である: ログへの追記は、未処理のカーソルが指している行を動かさない。
 * 縮小は問題である — オフセットが行の途中やファイル末尾の先に着地しうるし、そこにあるバイトは
 * クライアントが読んでいたものではない。
 *
 * 残る隙: 同じ inode のままサイズを保つか増やす書き換えや、inode を再利用する削除と再作成は、両方の
 * チェックを通過する。`mtimeMs` ではこの隙を塞げない。それらのケースでも正当な追記でも mtime は進むから
 * である。先頭部分をハッシュすると毎ページが O(n) になり、カーソルの意味がなくなる。
 */
export function assertCursorMatchesFile(
  cursor: TextCursorState,
  stats: { dev: number | bigint; ino: number | bigint; size: number },
  path: string,
): void {
  if (
    String(stats.dev) !== cursor.dev ||
    String(stats.ino) !== cursor.ino ||
    stats.size < cursor.size
  ) {
    throw new FsError(
      'hash_mismatch',
      `cursor no longer matches the file it was issued for: ${path}`,
      { hint: 're-read the file from the beginning to get a fresh cursor' },
    );
  }
}
