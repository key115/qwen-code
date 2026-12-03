/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッション関連の小さな純粋関数群（ID 形式の判定、保存先ディレクトリの決定、
// パス文字列の無害化、ENOENT 判定など）。状態を持たず、文字列やプリミティブだけを受け取る。
// 主な利用元: infra/reader/file-system-reader.ts（isENOENT, isSafeSessionFileStem）、
// domain/impl/manager/standard-session-manager.ts、domain/impl/writer/default-session-transcript-store.ts、
// config/sessions-config.ts。
import * as fs from 'node:fs/promises';
import * as nodePath from 'node:path';
import { getConfigHomeDir } from '../config/sessions-config.js';

/**
 * Static, stateless session utilities with primitive / string inputs.
 *
 * Heavyweight read/list operations belong to {@link SessionManager} (and the
 * core-side compatibility catalog for legacy callers), not this file.
 *
 * 日本語
 * プリミティブ値や文字列を入力とする、静的でステートレスなセッション用ユーティリティ。
 *
 * 重い読み取り・一覧処理は {@link SessionManager}（および旧来の呼び出し元向けの、core 側の
 * 互換カタログ）の責務であり、このファイルには置かない。
 */

/**
 * Returns true when `sessionId` is safe to use as a transcript file stem.
 *
 * Mirrors the filesystem guard previously exported from
 * `transcriptSessionService.ts`.
 *
 * 日本語
 * `sessionId` を transcript ファイル名の拡張子を除いた部分（file stem）として安全に使えるとき true を返す。
 *
 * 以前 `transcriptSessionService.ts` から export されていたファイルシステム用のガードと同じ挙動。
 *
 * 【補足】英数字で始まり、英数字・`.`・`_`・`-` だけで構成され、`..` を含まないことを要求する。
 * `/` や `..` を許すと `../../etc/xxx` のようなパストラバーサルでバケット外のファイルを
 * 読み書き・削除できてしまうため、ファイル名に使う前に必ずこれで検査する。
 */
export function isSafeSessionFileStem(sessionId: string): boolean {
  return (
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(sessionId) &&
    !sessionId.includes('..')
  );
}

/**
 * Returns true when `value` is a canonical UUID session id — the shape
 * required for newly created and forked session ids.
 *
 * 日本語
 * `value` が正規の UUID 形式のセッション ID であれば true を返す。新規作成・フォーク（分岐）した
 * セッションの ID はこの形式でなければならない。
 * 【補足】例: `123e4567-e89b-12d3-a456-426614174000`（末尾の i フラグで大文字小文字を区別しない）。
 */
export function isUuidSessionId(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    value,
  );
}

/**
 * Returns true when `value` is a positive, base-10 numeric session index
 * (as accepted by `--resume <number>`).
 *
 * 日本語
 * `value` が正の 10 進数のセッション番号（`--resume <number>` で受け付ける形式）であれば true を返す。
 * 【補足】parseInt は "12abc" を 12 と解釈してしまうため、String(index) === value で
 * 「数字だけで構成され、先頭ゼロなども無い」ことを確認している。例: "3" → true、"03"・"0"・"1e3" → false。
 */
export function isNumericSessionIndex(value: string): boolean {
  const index = Number.parseInt(value, 10);
  return !Number.isNaN(index) && String(index) === value && index > 0;
}

/**
 * Returns the default transcript bucket directory for a project directory,
 * or the caller-supplied bucket override when one is provided.
 *
 * The default root follows the same resolution as the CLI's config home:
 * see {@link getConfigHomeDir}. The final layout is
 * `<configHomeDir>/projects/<sanitized-project-dir>`.
 *
 * 日本語
 * プロジェクトディレクトリに対応する既定の transcript バケットディレクトリを返す。
 * 呼び出し元がバケットの上書き値を渡した場合はそちらを返す。
 *
 * 既定のルートは CLI の設定ホームと同じ方法で決まる（{@link getConfigHomeDir} を参照）。
 * 最終的な構成は `<configHomeDir>/projects/<無害化したプロジェクトディレクトリ>` となる。
 * 【補足】例: プロジェクト /home/u/app → <configHome>/projects/-home-u-app
 */
export function resolveBucketDir(
  projectDir: string,
  bucketDir?: string,
): string {
  if (bucketDir) {
    return bucketDir;
  }
  return nodePath.join(
    getConfigHomeDir(),
    'projects',
    sanitizePath(projectDir),
  );
}

/**
 * Maximum length for a sanitized path component. Most filesystems (ext4,
 * APFS, NTFS) limit individual components to 255 bytes; leave room for the
 * hash suffix and separator appended when a path exceeds this length.
 *
 * 日本語
 * 無害化したパス要素の最大長。多くのファイルシステム（ext4、APFS、NTFS）は 1 つのパス要素を
 * 255 バイトに制限しているので、この長さを超えたときに付け足す区切り文字とハッシュ接尾辞の分の余裕を残している。
 */
export const MAX_SANITIZED_LENGTH = 200;

// 【補足】djb2 という単純な文字列ハッシュ。暗号用途ではなく、切り詰めた名前同士の衝突を避ける
// 短い識別子を作るためだけに使う。XOR で負数になりうるので呼び出し側で Math.abs している。
function djb2Hash(input: string): number {
  let hash = 5381;
  for (let index = 0; index < input.length; index++) {
    hash = (hash * 33) ^ input.charCodeAt(index);
  }
  return hash;
}

/**
 * Makes a string safe for use as a directory or file name.
 * Replaces all non-alphanumeric characters with hyphens, preserving case.
 * For deeply nested paths that would exceed filesystem limits, truncates
 * and appends a short hash suffix for uniqueness.
 *
 * 日本語
 * 文字列をディレクトリ名やファイル名として安全に使える形にする。
 * 英数字以外の文字をすべてハイフンに置き換える（大文字小文字は保持）。
 * 深くネストしたパスでファイルシステムの制限を超える場合は、切り詰めたうえで
 * 一意性のために短いハッシュ接尾辞を付ける。
 * 【補足】ハッシュは置換前の元の文字列から計算するので、置換後に同じ文字列になる別パスでも区別しやすい。
 */
export function sanitizePath(name: string): string {
  const sanitized = name.replace(/[^a-zA-Z0-9]/g, '-');
  if (sanitized.length <= MAX_SANITIZED_LENGTH) {
    return sanitized;
  }
  const hash = Math.abs(djb2Hash(name)).toString(36);
  return `${sanitized.slice(0, MAX_SANITIZED_LENGTH)}-${hash}`;
}

/**
 * Reads and parses the first non-empty JSONL line from a transcript file.
 * Returns `null` when the file is empty or the first line is not valid JSON.
 *
 * 日本語
 * transcript ファイルから最初の空でない JSONL 行を読み、解析して返す。
 * ファイルが空、または最初の行が正しい JSON でない場合は `null` を返す。
 *
 * 【注意: 実装との差異】実装は単に 1 行目を見るだけで、1 行目が空行なら 2 行目以降を探さずに null を返す。
 * また、ファイル全体を読み込むため巨大なファイルでは重い。ファイルが存在しない場合は
 * fs.open が try の外で失敗するので、null ではなく例外になる。
 */
export async function readFirstJsonlLine(
  filePath: string,
): Promise<Record<string, unknown> | null> {
  const handle = await fs.open(filePath, 'r');
  try {
    const buffer = await handle.readFile({ encoding: 'utf8' });
    const firstLine = buffer.split(/\r?\n/)[0];
    if (!firstLine) return null;
    return JSON.parse(firstLine) as Record<string, unknown>;
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

/**
 * Returns true when the given error is a Node `ENOENT`.
 *
 * 日本語
 * 渡されたエラーが Node.js の `ENOENT`（ファイルやディレクトリが存在しない）であれば true を返す。
 */
export function isENOENT(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error as NodeJS.ErrnoException).code === 'ENOENT'
  );
}
