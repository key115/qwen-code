/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  FsError,
  isFsError,
  wrapAsFsError,
  type FsErrorKind,
} from './errors.js';

// 【補足】このファイルの役割: errors.ts の FsError（`qwen serve` のファイルシステム境界が投げる
// 専用例外クラス）と、Node.js の生エラーを FsError に変換する wrapAsFsError() の単体テスト。
// FsError の kind（エラー種別）は HTTP ステータスコードに対応付けられ、serve の HTTP ルート
// （acp-http/dispatch.ts など）がそのままレスポンスのステータスとして使う。対応がずれると
// クライアント側のエラー処理や監視アラートの分類が狂うため、ここで対応表を固定している。

describe('FsError', () => {
  // 【補足】kind ごとのデフォルト HTTP ステータス対応表を固定する。例: ワークスペース外は 400、
  // 存在しないは 404、競合（ハッシュ不一致・既存ファイル）は 409、信頼されていないワークスペースは 403。
  it('uses the default status mapping for each kind', () => {
    const cases: Array<[FsErrorKind, number]> = [
      ['path_outside_workspace', 400],
      ['symlink_escape', 400],
      ['path_not_found', 404],
      ['binary_file', 422],
      ['file_too_large', 413],
      ['hash_mismatch', 409],
      ['file_already_exists', 409],
      ['text_not_found', 422],
      ['ambiguous_text_match', 422],
      ['untrusted_workspace', 403],
      ['permission_denied', 403],
      ['io_error', 503],
      ['internal_error', 500],
      ['parse_error', 400],
    ];
    for (const [kind, status] of cases) {
      const err = new FsError(kind, `${kind} message`);
      expect(err.kind).toBe(kind);
      expect(err.status).toBe(status);
    }
  });

  // 【補足】コンストラクタの options.status で既定のステータスを上書きできることを確認。
  it('honors an explicit status override', () => {
    const err = new FsError('parse_error', 'service invariant', {
      status: 422,
    });
    expect(err.status).toBe(422);
  });

  // 【補足】hint はクライアントに返す「どうすればよいか」の助言文字列。指定時だけ保持される。
  it('captures the hint string when provided', () => {
    const err = new FsError('binary_file', 'binary content', {
      hint: 'Use readBytes for binary content',
    });
    expect(err.hint).toBe('Use readBytes for binary content');
  });

  it('omits hint when not provided', () => {
    const err = new FsError('path_not_found', 'missing');
    expect(err.hint).toBeUndefined();
  });

  it('forwards a cause through to Error.cause when available', () => {
    const root = new Error('underlying ENOENT');
    const err = new FsError('path_not_found', 'wrapped', { cause: root });
    // Node 16+ supports Error.cause. On the off chance the runtime
    // doesn't, we just assert the message + kind survived rather
    // than failing the suite for a feature-detection issue.
    // Node 16 以降は Error.cause（原因となった例外の連鎖。Java の getCause() 相当）をサポートする。
    // 万一ランタイムが未対応でも、機能検出の問題でテスト全体を落とさないよう、
    // message と kind が保たれていることだけは必ず検証する。
    expect(err.message).toBe('wrapped');
    expect(err.kind).toBe('path_not_found');
    if ('cause' in err) {
      expect((err as Error & { cause?: unknown }).cause).toBe(root);
    }
  });

  it('sets name to "FsError" for stack-trace clarity', () => {
    const err = new FsError('symlink_escape', 'x');
    expect(err.name).toBe('FsError');
  });

  // 【補足】instanceof による継承関係と、型ガード isFsError() の判定を確認する。
  // 型ガードは true を返すと TypeScript が変数の型を FsError に絞り込む（narrowing）関数。
  // `{ kind: ... }` のような形だけ似たオブジェクトは FsError とみなさないことも検証している。
  it('is an Error subclass and isFsError narrows it', () => {
    const err = new FsError('untrusted_workspace', 'no writes here');
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(FsError);
    expect(isFsError(err)).toBe(true);
    expect(isFsError(new Error('plain'))).toBe(false);
    expect(isFsError(null)).toBe(false);
    expect(isFsError(undefined)).toBe(false);
    expect(isFsError({ kind: 'path_not_found' })).toBe(false);
  });
});

// 【補足】wrapAsFsError() は fs 操作で発生した任意の例外を FsError に変換する関数。
// Node.js の fs エラーは `code` プロパティ（'ENOENT' など POSIX の errno 名）を持つので、
// それを kind に対応付ける。境界の各操作の catch 節から呼ばれる。
describe('wrapAsFsError', () => {
  // 【補足】指定した errno コードを持つ Error を作るテスト用ヘルパー（NodeJS.ErrnoException は
  // code プロパティを持つ Error の型）。
  function errno(
    code: string,
    message = `${code} message`,
  ): NodeJS.ErrnoException {
    const err = new Error(message) as NodeJS.ErrnoException;
    err.code = code;
    return err;
  }

  it('returns FsError instances unchanged', () => {
    const original = new FsError('binary_file', 'x');
    expect(wrapAsFsError(original)).toBe(original);
  });

  it('maps ENOENT to path_not_found', () => {
    const out = wrapAsFsError(errno('ENOENT'));
    expect(out.kind).toBe('path_not_found');
    expect(out.status).toBe(404);
  });

  it('maps EACCES and EPERM to permission_denied', () => {
    expect(wrapAsFsError(errno('EACCES')).kind).toBe('permission_denied');
    expect(wrapAsFsError(errno('EPERM')).kind).toBe('permission_denied');
  });

  it('maps ELOOP to symlink_escape', () => {
    expect(wrapAsFsError(errno('ELOOP')).kind).toBe('symlink_escape');
  });

  it('maps ENOTDIR / EISDIR to parse_error', () => {
    expect(wrapAsFsError(errno('ENOTDIR')).kind).toBe('parse_error');
    expect(wrapAsFsError(errno('EISDIR')).kind).toBe('parse_error');
  });

  it('maps EMFILE / ENFILE to io_error with a hint', () => {
    const out = wrapAsFsError(errno('EMFILE'));
    expect(out.kind).toBe('io_error');
    expect(out.hint).toMatch(/file-descriptor/);
  });

  it('maps ENOSPC / EIO / EBUSY / ETXTBSY / ENAMETOOLONG to io_error', () => {
    const enospc = wrapAsFsError(errno('ENOSPC'));
    expect(enospc.kind).toBe('io_error');
    expect(enospc.hint).toMatch(/full/);
    expect(wrapAsFsError(errno('EIO')).kind).toBe('io_error');
    expect(wrapAsFsError(errno('EBUSY')).kind).toBe('io_error');
    expect(wrapAsFsError(errno('ETXTBSY')).kind).toBe('io_error');
    expect(wrapAsFsError(errno('ENAMETOOLONG')).kind).toBe('io_error');
  });

  it('io_error has HTTP status 503', () => {
    expect(new FsError('io_error', 'disk full').status).toBe(503);
  });

  it('falls back to internal_error (not permission_denied) for unknown errnos and non-errno errors', () => {
    // Default fallback used to be `permission_denied`, which mis-paged
    // security oncall on a TypeError or null-deref. The new default is
    // `internal_error` (HTTP 500) so monitoring keys stay aligned with
    // the actual class of fault.
    // 以前のデフォルトのフォールバックは `permission_denied` で、TypeError や null 参照のような
    // 単なるバグでもセキュリティ当番（security oncall）を誤って呼び出していた。新しいデフォルトは
    // `internal_error`（HTTP 500）で、監視のキーが実際の障害の種類と一致するようにしている。
    expect(wrapAsFsError(errno('EWHATEVER')).kind).toBe('internal_error');
    expect(wrapAsFsError(new TypeError('null deref')).kind).toBe(
      'internal_error',
    );
    // Caller can still override.
    // 呼び出し側は第 2 引数でフォールバック種別を上書きできる。
    expect(wrapAsFsError(errno('EWHATEVER'), 'parse_error').kind).toBe(
      'parse_error',
    );
  });

  it('internal_error has HTTP status 500', () => {
    expect(new FsError('internal_error', 'bug').status).toBe(500);
  });

  it('non-Error values fall back to internal_error not permission_denied', () => {
    // `string thrown` from somewhere weird. Earlier default of
    // permission_denied would page security oncall for what
    // is a developer ticket.
    // どこかから文字列が throw された場合。以前の permission_denied というデフォルトだと、
    // 本来は開発者向けチケットで済む問題でセキュリティ当番が呼び出されてしまっていた。
    const out = wrapAsFsError('boom');
    expect(out.kind).toBe('internal_error');
    expect(out.status).toBe(500);
  });

  it('preserves the original error as cause', () => {
    const root = errno('ENOENT', 'where');
    const out = wrapAsFsError(root);
    if ('cause' in out) {
      expect((out as Error & { cause?: unknown }).cause).toBe(root);
    }
  });

  // 【補足】JavaScript では Error 以外（文字列など）も throw できる。その場合でも落ちずに
  // 汎用メッセージ 'unknown filesystem error' の FsError を返すことを確認する。
  it('handles non-Error throwables without crashing', () => {
    const out = wrapAsFsError('string thrown', 'parse_error');
    expect(out.kind).toBe('parse_error');
    expect(out.message).toBe('unknown filesystem error');
  });
});
