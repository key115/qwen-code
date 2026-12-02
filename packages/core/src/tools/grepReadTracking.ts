/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Config } from '../config/config.js';
import { createDebugLogger } from '../utils/debugLogger.js';

// 【補足】このファイルの役割: Grep 系ツールの検索結果に現れたファイルを、セッションの
// ファイル読み取りキャッシュ（../services/fileReadCache.ts）に「部分的に読んだ」と記録する。
// 呼び出し元: ./grep.ts の GrepToolInvocation.execute() と ./ripGrep.ts（ripgrep 版 Grep ツール）。
// これにより、grep で内容を確認したファイルに対して後続の編集ツールが
// 「先に Read してください」と拒否しにくくなる（read credit を与える）。

// 【補足】STAT_BATCH_SIZE: 同時に実行する fs.stat の数の上限。
// NON_CACHEABLE_GREP_EXTENSIONS: grep のスニペットでは内容を代表できない拡張子（.ipynb は JSON 構造のため）。
const STAT_BATCH_SIZE = 50;
const NON_CACHEABLE_GREP_EXTENSIONS = new Set(['.ipynb']);
const debugLogger = createDebugLogger('GREP_READ_TRACKING');

// 【補足】filePaths（絶対パス）を重複除去し、50 件ずつ並列に stat して通常ファイルだけを
// cache.recordRead(..., { full: false }) で「部分読み取り」として記録する。
// キャッシュが無効化されている、またはキャッシュが存在しない場合は何もしない。
// `config.getFileReadCacheDisabled?.()` の `?.()` は「メソッドが存在すれば呼ぶ」オプショナル呼び出し
// （テスト用の簡易 Config モックにメソッドが無くても落ちないようにするため【推測】）。
export async function recordGrepResultFileReads(
  config: Config,
  filePaths: string[],
): Promise<void> {
  if (config.getFileReadCacheDisabled?.()) {
    return;
  }
  const cache = config.getFileReadCache?.();
  if (!cache) {
    return;
  }

  const uniqueFilePaths = Array.from(new Set(filePaths));
  for (let i = 0; i < uniqueFilePaths.length; i += STAT_BATCH_SIZE) {
    const batch = uniqueFilePaths.slice(i, i + STAT_BATCH_SIZE);
    await Promise.all(
      batch.map(async (filePath) => {
        try {
          const stats = await fs.stat(filePath);
          if (!stats.isFile()) {
            return;
          }
          const status = cache.check(stats);
          if (
            (status.state === 'fresh' || status.state === 'stale') &&
            status.entry.readBaselineNeedsRefresh
          ) {
            // Search snippets do not refresh the explicit Read baseline
            // required after recovery, even though ordinary Grep grants read credit.
            // 日本語
            // 通常の Grep は「読んだ」扱い（read credit）を与えるが、復旧後に必須となる
            // 明示的な Read のベースラインは、検索スニペットでは更新しない。
            // 【補足】readBaselineNeedsRefresh が立っているエントリは、Read ツールでテキストを
            // 読み直す（部分読みでも可）まで WriteFile を待たせ、Edit も復旧用ガードを使い続ける。
            // cacheable な recordRead はこのフラグを解除してしまう（../services/fileReadCache.ts）ため、
            // grep のスニペットでは記録せずに戻る。
            return;
          }
          cache.recordRead(filePath, stats, {
            full: false,
            cacheable: isGrepResultCacheable(filePath),
          });
        } catch (error) {
          // 【補足】検索後にファイルが消えた（ENOENT）場合は正常な競合として黙って無視する。
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            debugLogger.debug(
              'Failed to stat grep result path',
              filePath,
              error,
            );
          }
        }
      }),
    );
  }
}

// 【補足】拡張子が NON_CACHEABLE_GREP_EXTENSIONS に含まれなければキャッシュ可能とみなす。
function isGrepResultCacheable(filePath: string): boolean {
  return !NON_CACHEABLE_GREP_EXTENSIONS.has(
    path.extname(filePath).toLowerCase(),
  );
}
