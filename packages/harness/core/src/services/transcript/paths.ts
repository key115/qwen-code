/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { isNodeError } from '../../utils/errors.js';

// 【補足】このファイルの役割: トランスクリプトファイルのパスを「正規化（canonicalize）」し、
// 同じファイルを指す別表記（相対パス、シンボリックリンク経由など）を 1 つのキーにまとめる。
// append-coordinator.ts などが「同じファイルへの書き込みを 1 つの直列キューにまとめる」ための
// Map のキーとして使う。キーがずれると同一ファイルへの並行追記が起き、行が混ざる恐れがある。

// 【補足】realpath だけを持つ最小のファイルシステム抽象。テストで差し替え可能にするための
// インターフェース（Java のインターフェース + 依存性注入と同じ発想）。
export interface TranscriptPathFileSystem {
  realpath(filePath: string): Promise<string>;
}

const nodePathFileSystem: TranscriptPathFileSystem = {
  realpath: (filePath) => fs.realpath(filePath),
};

/**
 * Produces one path key for existing files, symlink aliases and files whose
 * final path components do not exist yet.
 *
 * 日本語
 * 既存ファイル、シンボリックリンクの別名、末尾のパス要素がまだ存在しないファイルの
 * いずれについても、一意なパスキーを 1 つ生成する。
 *
 * 【補足】処理手順:
 * 1. まず絶対パス化して realpath を試す（存在すればリンク解決済みの実パスを返す）。
 * 2. ENOENT（存在しない）なら、親ディレクトリへ 1 段ずつ遡り、存在する祖先を探す。
 *    遡る途中の存在しない要素は missingSegments に溜めておく。
 * 3. 存在する祖先を realpath で解決し、溜めた要素を後ろに連結して返す。
 * 例: /link/proj/new.jsonl（/link → /real、new.jsonl は未作成）→ /real/proj/new.jsonl。
 * ルートまで遡っても見つからなければ絶対パスをそのまま返す。ENOENT 以外のエラー
 * （権限エラーなど）は握りつぶさず投げる。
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
