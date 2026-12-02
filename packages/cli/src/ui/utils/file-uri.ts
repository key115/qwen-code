/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { fileURLToPath } from 'node:url';

// 【補足】このファイルの役割: 貼り付けられたテキストが `file:` URI や UNC パスかを判定し、
// ローカルのファイルパスに安全に変換する小さなユーティリティ。
// 呼び出し元: packages/cli/src/ui/utils/clipboardUtils.ts（貼り付けたパスの正規化）、
// packages/cli/src/ui/utils/pasted-image-paths.ts（貼り付けた画像パスの判定）。

/**
 * A `\\host\share` or `//host/share` path: on Windows, fs.stat on it opens an
 * authenticated SMB session to that host.
 *
 * 日本語
 * `\\host\share` や `//host/share` 形式のパス（UNC パス）かどうか。Windows では、これに対して
 * fs.stat を呼ぶだけでそのホストへの認証付き SMB セッションが開かれてしまう。
 * 【補足】つまり貼り付けテキストを不用意に stat すると、外部ホストへ資格情報（NTLM ハッシュ等）が
 * 送られる恐れがある。セキュリティ上、UNC パスはファイルとして扱わないために判定する。
 */
export function isUncPath(candidate: string): boolean {
  return /^[\\/]{2}[^\\/]/.test(candidate);
}

/** Whether `text` is spelled as a `file:` URI; the scheme is case-insensitive. （`text` が `file:` URI の形式か。スキームの大文字小文字は区別しない） */
export function isFileUri(text: string): boolean {
  return /^file:/i.test(text);
}

/**
 * The local path a `file:` URI names, or null when it names none. URL
 * parsing is the one authority: every legal spelling converts (`file:/a`,
 * `FILE:///a`, `file://localhost/a`, which normalises to an empty host) and
 * the name is percent-decoded. A remote host, or a path that resolves to a
 * UNC share or that this platform cannot express, yields null.
 *
 * 日本語
 * `file:` URI が指すローカルパスを返す。何も指していなければ null。判定は URL パーサーだけに任せる:
 * 正当な表記はすべて変換され（`file:/a`、`FILE:///a`、`file://localhost/a` — 最後のものは
 * ホストが空に正規化される）、名前はパーセントデコードされる。リモートホストを指す URI、
 * UNC 共有に解決されるパス、またはこのプラットフォームで表現できないパスは null になる。
 */
export function fileUriToLocalPath(uri: string): string | null {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return null;
  }
  if (url.protocol !== 'file:' || url.host !== '') {
    return null;
  }
  try {
    const localPath = fileURLToPath(url);
    return isUncPath(localPath) ? null : localPath;
  } catch {
    return null;
  }
}
