/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: transcript（会話履歴 JSONL）ファイルのパスを「正規パス」に揃える。
// シンボリックリンク経由（例: macOS の /tmp → /private/tmp）や相対パスなど、同じファイルを指す
// 別表記を 1 つのキーにまとめるために使う。
// 主な呼び出し元: writer-coordinator.ts の WriterCoordinator.canonicalize()。
// 正規化しないと、同一ファイルに対して書き込みチャネル（AppendChannel）が 2 つ作られ、
// 追記順序の直列化が崩れて行が混ざる恐れがある。
// services/transcript/paths.ts にある旧実装と同じ挙動の移植版。
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { TranscriptPathFileSystem } from './transcript-path-file-system.js';

// 【補足】既定のファイルシステム実装。本番では Node.js の fs.realpath を使い、テストでは差し替える。
const nodePathFileSystem: TranscriptPathFileSystem = {
  realpath: (filePath) => fs.realpath(filePath),
};

// 【補足】型ガード（戻り値型 `error is ...`）。true を返した分岐では TypeScript が error を
// ErrnoException（code プロパティを持つ Node.js のエラー）として扱ってくれる。Java の instanceof + キャストに相当。
function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

/**
 * Produces one path key for existing files, symlink aliases and files whose
 * final path components do not exist yet.
 *
 * Mirrors the legacy `canonicalizeTranscriptPath` exactly.
 *
 * 日本語
 * 既存ファイル、シンボリックリンクの別名、末尾のパス要素がまだ存在しないファイルのいずれに対しても、
 * 1 つのパスキーを生成する。
 * 旧来の `canonicalizeTranscriptPath` と完全に同じ挙動にしている。
 *
 * 【補足】処理手順:
 *   1. path.resolve で絶対パスにし、realpath で実パス化できればそれを返す。
 *   2. ENOENT（存在しない）なら、親ディレクトリへ 1 段ずつ遡りながら存在しない要素名を
 *      missingSegments に積み、最初に realpath できた祖先の実パスに積んだ要素を連結して返す。
 *      例: /tmp/a/b.jsonl で /tmp だけ存在 → /private/tmp/a/b.jsonl
 *   3. ルートまで遡っても解決できなければ絶対パスをそのまま返す。
 *   ENOENT 以外のエラー（権限不足など）は握りつぶさず呼び出し元へ投げる。
 */
export async function canonicalizeTranscriptPath(
  filePath: string,
  fileSystem: TranscriptPathFileSystem = nodePathFileSystem,
): Promise<string> {
  const absolutePath = path.resolve(filePath);
  try {
    return await fileSystem.realpath(absolutePath);
  } catch (error) {
    if (!isNodeError(error) || error.code !== 'ENOENT') {
      throw error;
    }
  }

  const missingSegments: string[] = [];
  let existingAncestor = absolutePath;
  while (true) {
    const parent = path.dirname(existingAncestor);
    if (parent === existingAncestor) {
      return absolutePath;
    }
    missingSegments.unshift(path.basename(existingAncestor));
    existingAncestor = parent;
    try {
      const canonicalAncestor = await fileSystem.realpath(existingAncestor);
      return path.join(canonicalAncestor, ...missingSegments);
    } catch (error) {
      if (!isNodeError(error) || error.code !== 'ENOENT') {
        throw error;
      }
    }
  }
}
