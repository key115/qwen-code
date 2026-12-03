/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview loop.md reader — reads `loop.md` from the project's config
 * directory as a user-defined task list that gets injected into /loop fire
 * prompts.
 *
 * 日本語
 * loop.md 読み取り処理。プロジェクトの設定ディレクトリ（CONFIG_DIR）にある `loop.md` を、
 * ユーザー定義のタスク一覧として読み込み、/loop の発火（fire）時プロンプトに差し込む。
 *
 * 【補足】このファイルの役割: /loop スキル（loop.ts）は hasLoopMd() で存在確認だけを行い、
 * 実際の内容の読み込みと差し込みは cron/cronManager.ts が readLoopMd() で発火のたびに行う。
 * 毎回読み直すので、ループ実行中に loop.md を編集すると次回の発火から反映される。
 */

import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { CONFIG_DIR } from '../../utils/paths.js';

// ---------------------------------------------------------------------------
// Constants
// 定数の定義
// ---------------------------------------------------------------------------

const LOOP_MD_FILENAME = 'loop.md';

/** Maximum bytes to read from loop.md before truncation. （切り詰め前に loop.md から読む最大バイト数。プロンプトの肥大化を防ぐ。） */
export const MAX_LOOP_MD_BYTES = 8192;

// ---------------------------------------------------------------------------
// Types
// 型の定義
// ---------------------------------------------------------------------------

export interface LoopMdContent {
  /** The file content (possibly truncated to MAX_LOOP_MD_BYTES). （ファイル内容。MAX_LOOP_MD_BYTES で切り詰められている場合がある。） */
  content: string;
  /** True if the file exceeded MAX_LOOP_MD_BYTES and was truncated. （MAX_LOOP_MD_BYTES を超えて切り詰められたら true。） */
  truncated: boolean;
  /** Original file size in bytes before any truncation. （切り詰め前の元のファイルサイズ（バイト）。） */
  originalBytes: number;
  /** SHA-256 hash of the content for change detection. （変更検知用の、内容の SHA-256 ハッシュ。） */
  contentHash: string;
}

// ---------------------------------------------------------------------------
// Public API
// 外部へ公開する API
// ---------------------------------------------------------------------------

/**
 * Read `loop.md` from the config directory under the project root.
 * Returns null if the file doesn't exist or is a directory.
 *
 * 日本語
 * プロジェクトルート配下の設定ディレクトリから `loop.md` を読む。
 * ファイルが存在しない、またはディレクトリである場合は null を返す。
 * 【補足】dir 省略時はカレントディレクトリ（process.cwd()）を基準にする。読み取りエラーもすべて null 扱い。
 * バイト単位で切り詰めるため、マルチバイト文字（日本語など）の途中で切れると末尾が文字化け（U+FFFD）しうる。
 */
export async function readLoopMd(dir?: string): Promise<LoopMdContent | null> {
  const filePath = join(dir ?? process.cwd(), CONFIG_DIR, LOOP_MD_FILENAME);
  try {
    // Check it's actually a file (not a directory)
    // 本当にファイルであること（ディレクトリでないこと）を確認する
    const st = await stat(filePath);
    if (!st.isFile()) return null;

    const buf = await readFile(filePath);
    const originalBytes = buf.byteLength;
    const truncated = originalBytes > MAX_LOOP_MD_BYTES;
    const content = truncated
      ? buf.subarray(0, MAX_LOOP_MD_BYTES).toString('utf-8')
      : buf.toString('utf-8');
    const contentHash = createHash('sha256').update(content).digest('hex');

    return { content, truncated, originalBytes, contentHash };
  } catch {
    return null;
  }
}

/**
 * Returns true if `loop.md` exists under the config directory (quick check
 * without reading content).
 *
 * 日本語
 * 設定ディレクトリ配下に `loop.md` が存在すれば true を返す（内容は読まない簡易チェック）。
 * 【補足】loop.ts が /loop の引数なし実行時などに、loop.md を使うかどうかの判断に使う。
 */
export async function hasLoopMd(dir?: string): Promise<boolean> {
  const filePath = join(dir ?? process.cwd(), CONFIG_DIR, LOOP_MD_FILENAME);
  try {
    const st = await stat(filePath);
    return st.isFile();
  } catch {
    return false;
  }
}
