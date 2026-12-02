/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` のワークスペース・ファイルシステム境界（serve/fs/）で使う
// 型付きエラー FsError と、その種類（FsErrorKind）→ HTTP ステータスの対応表、および任意の例外を
// FsError に変換する wrapAsFsError() を定義する。
// - 主な利用元: serve/fs/workspace-file-system.ts（各操作の catch で wrapAsFsError → 監査 fs.denied）、
//   serve/routes/workspace-file-read.ts・workspace-file-write.ts（kind/status/hint を HTTP 応答に変換）、
//   serve/bridge-file-system-adapter.ts。
// - Java でいえば「エラーコード enum を持つ独自の RuntimeException」とその変換ユーティリティに相当する。

/**
 * Discriminator for filesystem-boundary errors raised by the
 * `WorkspaceFileSystem` layer (#4175 PR 18).
 *
 * The values are also serialized verbatim onto the wire by PR 19/20
 * route handlers as the `errorKind` field of the planned PR 13
 * envelope `{ kind, status, error, errorKind, hint }`. Keeping the
 * union closed and stable lets SDK consumers exhaustively switch
 * over the kinds without falling through to a generic 5xx path.
 *
 * 日本語
 * `WorkspaceFileSystem` 層（#4175 PR 18）が送出するファイルシステム境界エラーの判別子。
 *
 * これらの値は PR 19/20 のルートハンドラーによって、計画中の PR 13 の封筒形式
 * `{ kind, status, error, errorKind, hint }` の `errorKind` フィールドとしてそのまま通信路に
 * 直列化される。ユニオンを閉じた安定したものに保つことで、SDK の利用者は汎用の 5xx 経路に
 * 落ちることなく、すべての種類を網羅的に switch できる。
 * 【補足】文字列リテラルのユニオン型は Java の enum に相当する。値はただの文字列なので JSON に
 * そのまま載せられる。
 */
export type FsErrorKind =
  | 'path_outside_workspace'
  | 'symlink_escape'
  | 'path_not_found'
  | 'binary_file'
  | 'file_too_large'
  | 'hash_mismatch'
  | 'file_already_exists'
  | 'text_not_found'
  | 'ambiguous_text_match'
  | 'untrusted_workspace'
  | 'permission_denied'
  /**
   * Environmental I/O failure that is *not* a permission decision —
   * disk full (`ENOSPC`), generic I/O error (`EIO`), filesystem busy
   * (`EBUSY`/`ETXTBSY`), path-too-long (`ENAMETOOLONG`), or
   * file-descriptor exhaustion (`EMFILE`/`ENFILE`).
   *
   * Separated from `permission_denied` because monitoring pipelines
   * key on `errorKind` for alerting — conflating "ACL denied" with
   * "disk full" pages the security oncall when the real action is
   * `df -h`. The 503 status communicates "service-level transient
   * failure" to PR 19/20 route handlers and SDK consumers.
   *
   * 日本語
   * 権限の判断では *ない* 環境起因の I/O 失敗 — ディスクフル（`ENOSPC`）、一般的な I/O エラー
   * （`EIO`）、ファイルシステムが使用中（`EBUSY`/`ETXTBSY`）、パスが長すぎる（`ENAMETOOLONG`）、
   * ファイルディスクリプタの枯渇（`EMFILE`/`ENFILE`）。
   *
   * `permission_denied` と分けているのは、監視パイプラインが `errorKind` をキーにアラートを出す
   * ためである。「ACL による拒否」と「ディスクフル」を混同すると、本当に必要な対応は `df -h` なのに
   * セキュリティ当番を呼び出してしまう。503 ステータスは PR 19/20 のルートハンドラーと SDK 利用者に
   * 「サービスレベルの一時的な障害」であることを伝える。
   */
  | 'io_error'
  /**
   * Catch-all for non-errno errors that reach the boundary
   * (`TypeError`, programmer-error throws, native module
   * exceptions, etc.). Distinguished from `permission_denied`
   * because monitoring pipelines key on `errorKind` for
   * security alerting — conflating "code bug" with "ACL
   * denied" pages security oncall for what should be a
   * developer ticket. The 500 status communicates "daemon
   * internal fault" to PR 19/20 route handlers.
   *
   * 日本語
   * 境界まで到達した errno 以外のエラー（`TypeError`、プログラミングミスによる throw、ネイティブ
   * モジュールの例外など）の受け皿。`permission_denied` と区別しているのは、監視パイプラインが
   * セキュリティのアラートに `errorKind` を使うためである。「コードのバグ」と「ACL による拒否」を
   * 混同すると、開発者向けチケットで済むものにセキュリティ当番を呼び出してしまう。500 ステータスは
   * PR 19/20 のルートハンドラーに「デーモン内部の障害」であることを伝える。
   */
  | 'internal_error'
  | 'parse_error';

/**
 * HTTP status codes the boundary maps onto. The status lives on the
 * error itself rather than being derived by the route handler so the
 * serialization is "one helper line" — see PR 19/20 plans. The set is
 * intentionally narrow: anything outside this map indicates the
 * boundary is being asked to model a transport-level concern that
 * doesn't belong here (5xx, 401/403 from auth, etc.).
 *
 * 日本語
 * 境界が対応付ける HTTP ステータスコード。ステータスはルートハンドラーが導出するのではなく
 * エラー自体が持つので、直列化は「ヘルパー 1 行」で済む（PR 19/20 の計画を参照）。この集合は
 * 意図的に狭くしてある。この対応表の外の値が必要になるのは、境界が本来ここに属さない
 * トランスポート層の関心事（5xx、認証による 401/403 など）をモデル化させられている兆候である。
 * 【注意: 実装との差異】「5xx はここに属さない」とあるが、現在の型には io_error 用の 503 と
 * internal_error 用の 500 が含まれている（後から追加されたと思われる）。
 */
export type FsErrorStatus = 400 | 403 | 404 | 409 | 413 | 422 | 500 | 503;

/**
 * Default HTTP status mapping. Centralized here so callers can throw
 * `new FsError('path_not_found', 'message')` without re-deriving the
 * status; the constructor still accepts an explicit status override
 * for the rare case where a kind is reused under a different status
 * (e.g. `parse_error` may be 400 from a request body but 422 from a
 * service-level invariant breach).
 *
 * 日本語
 * 既定の HTTP ステータス対応。ここに集約しておくことで、呼び出し側はステータスを導出し直さずに
 * `new FsError('path_not_found', 'message')` と送出できる。ある種類を別のステータスで使い回す
 * まれなケース（例: `parse_error` はリクエストボディ由来なら 400、サービスレベルの不変条件違反なら
 * 422 になりうる）のために、コンストラクタは明示的なステータスの上書きも受け付ける。
 * 【補足】`Record<FsErrorKind, FsErrorStatus>` にしているため、FsErrorKind に種類を追加して
 * ここに追記し忘れるとコンパイルエラーになる（網羅性の保証）。
 */
const DEFAULT_STATUS_BY_KIND: Record<FsErrorKind, FsErrorStatus> = {
  path_outside_workspace: 400,
  symlink_escape: 400,
  path_not_found: 404,
  binary_file: 422,
  file_too_large: 413,
  hash_mismatch: 409,
  file_already_exists: 409,
  text_not_found: 422,
  ambiguous_text_match: 422,
  untrusted_workspace: 403,
  permission_denied: 403,
  io_error: 503,
  internal_error: 500,
  parse_error: 400,
};

/**
 * Typed boundary error. PR 18 ships the class only — no route
 * serializes it yet. PR 19/20 add a `sendFsError(res, err)` helper
 * that maps `kind`/`status`/`hint` onto the envelope.
 *
 * Why a class rather than a plain object: `instanceof FsError`
 * gives the orchestrator a single catch-clause to convert thrown
 * boundary errors into `fs.denied` audit events without also
 * eating unrelated runtime errors (`TypeError`, `ENOENT` from a
 * lower-level `fs.promises` call that escaped categorization, etc.).
 *
 * 日本語
 * 型付きの境界エラー。PR 18 ではクラスだけを提供し、まだどのルートもこれを直列化しない。
 * PR 19/20 で `kind`/`status`/`hint` を封筒形式に対応付ける `sendFsError(res, err)` ヘルパーを追加する。
 *
 * 素のオブジェクトではなくクラスにしている理由: `instanceof FsError` により、オーケストレーターは
 * 1 つの catch 節で、送出された境界エラーを `fs.denied` 監査イベントに変換できる。しかも無関係な
 * 実行時エラー（`TypeError`、分類をすり抜けた下位の `fs.promises` 呼び出しからの `ENOENT` など）を
 * 一緒に握りつぶさずに済む。
 * 【補足】super() の第 2 引数 `{ cause }` は ES2022 の Error cause（Java の
 * `new Exception(msg, cause)` 相当）。元の例外を保持して原因を追跡できるようにしている。
 */
export class FsError extends Error {
  readonly kind: FsErrorKind;
  readonly status: FsErrorStatus;
  readonly hint?: string;

  constructor(
    kind: FsErrorKind,
    message: string,
    options?: { hint?: string; status?: FsErrorStatus; cause?: unknown },
  ) {
    super(
      message,
      options?.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = 'FsError';
    this.kind = kind;
    this.status = options?.status ?? DEFAULT_STATUS_BY_KIND[kind];
    this.hint = options?.hint;
  }
}

/**
 * Type guard for catch sites that need to distinguish boundary
 * errors from generic `Error` instances.
 *
 * 日本語
 * 境界エラーを一般的な `Error` インスタンスと区別する必要がある catch 箇所のための型ガード。
 */
export function isFsError(err: unknown): err is FsError {
  return err instanceof FsError;
}

/**
 * Coerce an arbitrary thrown value into an `FsError`. Used by the
 * orchestrator's catch blocks so every body-level failure surfaces
 * as a typed error AND emits an `fs.denied` audit event — without
 * this, raw `fs.promises` errnos (`EACCES`, `ENOENT`, `ELOOP`, …)
 * propagate uncategorized, the audit log loses denial visibility,
 * and PR 19/20 routes degrade to opaque 5xx responses.
 *
 * Already-typed `FsError`s pass through unchanged so callers can
 * safely chain this on every catch.
 *
 * 日本語
 * 任意の送出値を `FsError` に変換する。オーケストレーターの catch ブロックで使われ、本体レベルの
 * すべての失敗が型付きエラーとして表に出て、かつ `fs.denied` 監査イベントを発行するようにする。
 * これが無いと、生の `fs.promises` の errno（`EACCES`、`ENOENT`、`ELOOP` など）が分類されないまま
 * 伝播し、監査ログが拒否を把握できなくなり、PR 19/20 のルートは中身の分からない 5xx 応答に
 * 劣化してしまう。
 *
 * すでに型付きの `FsError` はそのまま通すので、呼び出し側はすべての catch で安心してこれを使える。
 * 【補足】errno（Node.js のエラーの `code` プロパティ）ごとの対応:
 * ENOENT → path_not_found、EACCES/EPERM → permission_denied、ELOOP → symlink_escape、
 * EISDIR/ENOTDIR → parse_error、ENOSPC/EIO/EBUSY/ETXTBSY/ENAMETOOLONG/EMFILE/ENFILE → io_error、
 * それ以外 → fallbackKind（既定 internal_error）。
 */
export function wrapAsFsError(
  err: unknown,
  fallbackKind: FsErrorKind = 'internal_error',
): FsError {
  if (err instanceof FsError) return err;
  const errno = (err as NodeJS.ErrnoException | undefined)?.code;
  const message =
    err instanceof Error ? err.message : 'unknown filesystem error';
  switch (errno) {
    case 'ENOENT':
      return new FsError('path_not_found', message, { cause: err });
    case 'EACCES':
    case 'EPERM':
      return new FsError('permission_denied', message, { cause: err });
    case 'ELOOP':
      return new FsError('symlink_escape', message, {
        cause: err,
        hint: 'symlink chain forms a cycle or exceeds SYMLOOP_MAX',
      });
    case 'EISDIR':
      return new FsError('parse_error', message, {
        cause: err,
        hint: 'EISDIR — path is a directory but a regular file was expected',
      });
    case 'ENOTDIR':
      return new FsError('parse_error', message, {
        cause: err,
        hint: 'ENOTDIR — a path component is a regular file but a directory was expected',
      });
    case 'ENOSPC':
      return new FsError('io_error', message, {
        cause: err,
        hint: 'filesystem is full (df -h reporting 100%)',
      });
    case 'EIO':
      return new FsError('io_error', message, {
        cause: err,
        hint: 'underlying I/O error (failing disk or kernel-level fault)',
      });
    case 'EBUSY':
    case 'ETXTBSY':
      return new FsError('io_error', message, {
        cause: err,
        hint: 'file is busy; another process holds an exclusive handle',
      });
    case 'ENAMETOOLONG':
      return new FsError('io_error', message, {
        cause: err,
        hint: 'path exceeds the OS PATH_MAX',
      });
    case 'EMFILE':
    case 'ENFILE':
      return new FsError('io_error', message, {
        cause: err,
        hint: 'too many open files; daemon is at file-descriptor limit',
      });
    default:
      return new FsError(fallbackKind, message, { cause: err });
  }
}
