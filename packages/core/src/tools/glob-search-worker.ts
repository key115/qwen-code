/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: glob 検索をワーカースレッド（node:worker_threads）上で実行するための
// エントリポイント。packages/core/src/tools/glob.ts の GlobToolInvocation が `new Worker(...)` で
// このファイルを起動し、workerData として GlobDirectorySearch を渡す。
// 大きなディレクトリの走査でメインスレッド（イベントループ）を塞がないようにするのが目的。
// 結果は GlobDirectoryReply（パス文字列と mtime のみ）に変換して postMessage で返す。
// glob の Path オブジェクトはスレッド間でそのまま渡せない（構造化複製できない）ため、プレーンな値に変換している。
// トップレベル await を使っているのは ESM モジュールだから可能。

import { parentPort, workerData } from 'node:worker_threads';
import { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import {
  searchGlobDirectory,
  type GlobDirectorySearch,
  type GlobDirectoryReply,
} from './glob-search.js';

// 【補足】parentPort が無い＝メインスレッドで直接実行された場合なので、誤用として即エラーにする。
if (!parentPort) throw new Error('Glob search requires a worker thread.');
const options = workerData as GlobDirectorySearch;
const result = await searchGlobDirectory(
  options,
  new FileDiscoveryService(
    options.projectRoot,
    options.fileFilteringOptions.customIgnoreFiles,
  ),
  // 【補足】ワーカー内では中断用シグナルを使わない（ダミーの AbortSignal）。中断は呼び出し側
  // （packages/core/src/tools/glob.ts の globInDirectory()）が worker.terminate() でスレッドごと止めて実現する。
  new AbortController().signal,
);
parentPort.postMessage({
  entries: result.entries.map((entry) => ({
    path: entry.fullpath(),
    mtimeMs: entry.mtimeMs,
  })),
  hitLimit: result.hitLimit,
  // 【補足】`satisfies` はオブジェクトが型に適合するかをコンパイル時に検査するだけで、式の型自体は変えない
  // （Java のキャストとは違い、実行時には何もしない）。
} satisfies GlobDirectoryReply);
parentPort.close();
