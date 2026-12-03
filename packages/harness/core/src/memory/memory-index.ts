/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview MEMORY.md index management for the auto-memory system.
 *
 * MEMORY.md is owned by the fork agent — it is the sole writer for
 * day-to-day updates (adding/removing index lines as it creates/edits
 * memory files). This module provides only:
 *   - read access (loadMemoryIndex)
 *   - the truncation contract (truncateIndexContent)
 *   - one engineering hook for the TUI delete path (removeIndexEntry),
 *     which patches a single line out instead of rebuilding from disk.
 *
 * No rebuild-from-frontmatter path exists by design: there is no second
 * source of truth to reconcile against, so reconciliation is meaningless.
 * The TUI delete bypass uses removeIndexEntry to keep the index honest
 * without inventing a new format authority.
 *
 * 日本語
 * 自動メモリ（auto-memory）システムの MEMORY.md 索引（index）を管理する。
 *
 * MEMORY.md の所有者はフォークエージェント（fork agent）である。日々の更新（メモリファイルの
 * 作成・編集に合わせた索引行の追加・削除）を書き込むのはフォークエージェントだけだ。
 * このモジュールが提供するのは次のものに限られる:
 *   - 読み取り（loadMemoryIndex）
 *   - 切り詰めの規約（truncateIndexContent）
 *   - TUI の削除操作用のエンジニアリング上のフック（removeIndexEntry）。ディスクから
 *     再構築するのではなく、該当する 1 行だけを取り除く。
 *
 * 各メモリファイルのフロントマターから索引を再構築する処理は、設計上あえて用意していない。
 * 照合すべき 2 つ目の「信頼できる情報源（source of truth）」が存在しないので、照合には意味がないためだ。
 * TUI の削除はフォークエージェントを経由しない近道なので、removeIndexEntry を使って
 * 新たな書式の決定権を作らずに索引の整合性を保つ。
 *
 * 【補足】「フォークエージェント」は、メイン会話から分岐（fork）してバックグラウンドで
 * メモリ抽出を行うエージェントを指す。このファイルの主な呼び出し元:
 * - context/memoryContextManager.ts: 索引を読み込んでユーザーコンテキストに注入する
 * - cli の ui/components/views/MemoryManager.tsx: ユーザーが TUI でメモリを削除したとき removeIndexEntry()
 */

import * as fs from 'node:fs/promises';
import {
  getMemoryIndexPath,
  type MemoryScope,
  type ScopedAutoMemoryDir,
} from './structured-memory-store.js';

// 【補足】索引をコンテキストに載せる際の上限（200 行・25,000 バイト）。超えた部分は切り捨て、警告を付ける。
// TextEncoder は文字列を UTF-8 のバイト列にする標準 API。日本語など多バイト文字の正確なバイト数を数えるのに使う。
const DEFAULT_MAX_LINES = 200;
const DEFAULT_MAX_BYTES = 25_000;
const textEncoder = new TextEncoder();

/**
 * Loads the MEMORY.md index content. Returns empty string if not found.
 *
 * 日本語
 * MEMORY.md 索引の内容を読み込む。見つからなければ空文字列を返す。
 */
export async function loadMemoryIndex(indexPath: string): Promise<string> {
  try {
    return await fs.readFile(indexPath, 'utf8');
  } catch {
    return '';
  }
}

/** A single scope's loaded (truncated, non-empty) MEMORY.md index. （1 スコープ分の、読み込み済み（切り詰め済み・空でない）MEMORY.md 索引） */
export interface ScopedMemoryIndex {
  scope: MemoryScope;
  // 【補足】legacy: 旧方式（チェックアウト内）のメモリディレクトリ由来かどうか。
  legacy?: boolean;
  /** Absolute path to this scope's MEMORY.md (so the model can resolve topic files). （このスコープの MEMORY.md の絶対パス。モデルが個別のメモリファイルの場所を解決できるように） */
  indexPath: string;
  /** Truncated index content (always non-empty). （切り詰め済みの索引内容。常に空でない） */
  content: string;
}

// 【補足】readFileState は「モデルがどのファイルをいつの内容で読んだか」を記録する仕組み。
// MEMORY.md の内容は Read ツールを使わずコンテキストに注入されるため、ここで状態を種まき（seed）して
// おかないと、後でモデルが MEMORY.md を編集したとき「未読のファイルを編集した」扱いになったり、
// 外部での変更を検出できなかったりする。
/** Raw MEMORY.md file state used to seed readFileState for change detection. （変更検出用の readFileState を初期化するための、MEMORY.md の生のファイル状態） */
export interface ScopedMemoryIndexFileState {
  scope: MemoryScope;
  legacy?: boolean;
  /** Absolute path to this scope's MEMORY.md. （このスコープの MEMORY.md の絶対パス） */
  indexPath: string;
  /** Raw on-disk content. Empty when the file does not exist yet. （ディスク上の生の内容。ファイルがまだ無ければ空） */
  content: string;
  /** Floor of the file's mtimeMs. Zero when the file does not exist yet. （ファイルの mtimeMs を切り捨てた値。ファイルがまだ無ければ 0） */
  timestamp: number;
  /** True when the file did not exist when this state was captured. （この状態を取得した時点でファイルが存在しなかったなら true） */
  retainIfMissing?: boolean;
  /** True when the user-context view is truncated relative to raw disk bytes. （ユーザーコンテキストに載せた内容が、ディスク上の生データより切り詰められているなら true） */
  isPartialView?: boolean;
  /** Read/stat failure detail when the file exists but could not be loaded. （ファイルは存在するが読み込めなかった場合の、read/stat の失敗内容） */
  loadError?: string;
}

/**
 * Loads raw MEMORY.md file state for every active scope root. Missing files are
 * represented as retained empty states so the first later write can flow
 * through normal edited_text_file detection.
 *
 * 日本語
 * 有効なすべてのスコープのルートについて、MEMORY.md の生のファイル状態を読み込む。
 * ファイルが無い場合は「保持される空の状態」として表現し、その後の最初の書き込みが
 * 通常の edited_text_file（ファイル編集の検出）の流れに乗るようにする。
 * 【補足】呼び出し元: context/memoryContextManager.ts。stat と readFile を Promise.all で並列実行。
 * legacy ディレクトリは読めなければ単にスキップし、それ以外は ENOENT（ファイル無し）なら
 * loadError なし、それ以外のエラーは loadError にメッセージを残す。
 * `...(legacy && { legacy })` は legacy が真のときだけプロパティを追加する書き方
 * （false/undefined をスプレッドしても何も追加されない）。
 */
export async function loadScopedMemoryIndexFileStates(
  dirs: readonly ScopedAutoMemoryDir[],
): Promise<ScopedMemoryIndexFileState[]> {
  const out: ScopedMemoryIndexFileState[] = [];
  for (const { scope, dir, legacy } of dirs) {
    const indexPath = getMemoryIndexPath(dir);
    try {
      const [stats, raw] = await Promise.all([
        fs.stat(indexPath),
        fs.readFile(indexPath, 'utf8'),
      ]);
      out.push({
        scope,
        ...(legacy && { legacy }),
        indexPath,
        content: raw,
        timestamp: Math.floor(stats.mtimeMs),
        isPartialView: truncateIndexContent(raw) !== raw,
      });
    } catch (error) {
      if (legacy) continue;
      const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
      out.push({
        scope,
        indexPath,
        content: '',
        timestamp: 0,
        retainIfMissing: true,
        loadError:
          missing
            ? undefined
            : error instanceof Error
              ? error.message
              : String(error),
      });
    }
  }
  return out;
}

// 【補足】ファイル状態を、コンテキスト表示用の索引（切り詰め済み・空は除外）に変換する。
function toScopedMemoryIndexes(
  states: readonly ScopedMemoryIndexFileState[],
): ScopedMemoryIndex[] {
  return states
    .map(({ scope, indexPath, content, legacy }) => ({
      scope,
      ...(legacy && { legacy }),
      indexPath,
      content: content ? truncateIndexContent(content) : '',
    }))
    .filter((index) => index.content.trim().length > 0);
}

// 【補足】ファイル状態から、ユーザーコンテキストに注入する文字列を直接作るショートカット。
export function renderScopedMemoryIndexFileStates(
  states: readonly ScopedMemoryIndexFileState[],
): string {
  return renderScopedMemoryIndexes(toScopedMemoryIndexes(states));
}

/**
 * Loads the MEMORY.md index for each active scope root, truncated to the
 * index size contract. Scopes with no (or empty) index are omitted.
 *
 * 日本語
 * 有効な各スコープのルートについて MEMORY.md 索引を読み込み、索引のサイズ規約に従って切り詰める。
 * 索引が無い（または空の）スコープは省く。
 */
export async function loadScopedMemoryIndexes(
  dirs: readonly ScopedAutoMemoryDir[],
): Promise<ScopedMemoryIndex[]> {
  return toScopedMemoryIndexes(await loadScopedMemoryIndexFileStates(dirs));
}

/**
 * Renders loaded indexes into a single snapshot string, naming each absolute
 * MEMORY.md path. Shared by direct index loading and user-context rendering.
 * Returns '' when there is nothing.
 *
 * 日本語
 * 読み込んだ索引を 1 つのスナップショット文字列にまとめる。各 MEMORY.md の絶対パスを明記する。
 * 索引の直接読み込みとユーザーコンテキストの描画の両方で共用する。何も無ければ '' を返す。
 * 【補足】出力例:
 *   Contents of /home/u/.qwen/memory/MEMORY.md (user-scope auto-memory, persists across conversations):
 *
 *   - [Role](user-role.md) — data scientist
 */
export function renderScopedMemoryIndexes(
  indexes: readonly ScopedMemoryIndex[],
): string {
  if (indexes.length === 0) return '';
  return indexes
    .map(({ scope, indexPath, content, legacy }) => {
      const label = legacy
        ? 'legacy checkout auto-memory'
        : `${scope}-scope auto-memory, persists across conversations`;
      return `Contents of ${indexPath} (${label}):\n\n${content.trim()}`;
    })
    .join('\n\n');
}

/**
 * Removes any MEMORY.md line that references `filename`. Used by the TUI
 * delete path so the user-facing "delete this memory" action stays
 * consistent with what the fork would have done on its next pass. Does
 * NOT reorder, reformat, or re-read other entries — the fork remains the
 * sole authority on index shape.
 *
 * Match is whole-word on the bare filename inside `(...)`, so an entry
 * like `- [Title](feedback_x.md) — hook` is dropped without touching an
 * unrelated `- [Title](feedback_x_v2.md)`.
 *
 * 日本語
 * `filename` を参照している MEMORY.md の行をすべて削除する。TUI の削除操作で使い、
 * ユーザー向けの「このメモリを削除」操作の結果が、フォークエージェントが次回の処理で
 * 行ったであろう結果と一致するようにする。他のエントリの並べ替え・再整形・再読み込みは
 * 一切しない。索引の形を決める権限は引き続きフォークエージェントだけが持つ。
 *
 * 照合は `(...)` 内のファイル名そのものに対する完全一致なので、
 * `- [Title](feedback_x.md) — hook` のような行は削除されるが、無関係な
 * `- [Title](feedback_x_v2.md)` には影響しない。
 *
 * 【補足】手順: 1) 索引を読む（無ければ何もしない） 2) ファイル名の正規表現特殊文字をエスケープ
 * 3) `(filename)` を含む行を除外 4) 1 行も消えなければ書き込まない 5) 末尾の改行を整え、
 * サイズ上限で切り詰めて書き戻す。
 */
export async function removeIndexEntry(
  dir: string,
  filename: string,
): Promise<void> {
  const indexPath = getMemoryIndexPath(dir);
  let content: string;
  try {
    content = await fs.readFile(indexPath, 'utf8');
  } catch {
    return;
  }
  const escaped = filename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matcher = new RegExp(`\\(${escaped}\\)`);
  const kept = content.split('\n').filter((line) => !matcher.test(line));
  if (kept.length === content.split('\n').length) return;
  const next = truncateIndexContent(kept.join('\n').replace(/\n+$/, '') + '\n');
  await fs.writeFile(indexPath, next, 'utf8');
}

/**
 * Truncates index content to stay within size limits. When either cap
 * fires, appends a WARNING that names the original size and which limit
 * tripped without requesting changes to the index or memory files.
 *
 * 日本語
 * 索引の内容をサイズ上限内に収まるよう切り詰める。どちらかの上限（行数・バイト数）に
 * 達した場合は、元のサイズとどの上限に引っかかったかを示す WARNING を末尾に付ける。
 * ただし索引やメモリファイルの修正を求める文言は含めない。
 *
 * 【補足】手順:
 *   1. 行数・バイト数のどちらも上限内ならそのまま返す
 *   2. 行数超過なら先頭 maxLines 行に切る
 *   3. まだバイト数超過なら、二分探索（binary search）で「maxBytes 以内に収まる最大の行数」を求める
 *      （行の途中で切らないので、UTF-8 の多バイト文字が壊れない）
 *   4. 理由を添えた WARNING を付ける
 * `(lo + hi + 1) >>> 1` は符号なし右シフトで 2 で割る（切り上げ側の中点）書き方。
 */
export function truncateIndexContent(
  content: string,
  maxLines: number = DEFAULT_MAX_LINES,
  maxBytes: number = DEFAULT_MAX_BYTES,
): string {
  const originalLines = content.split('\n');
  const originalLineCount = originalLines.length;
  const originalByteCount = textEncoder.encode(content).length;

  const wasLineTruncated = originalLineCount > maxLines;
  const wasByteTruncated = originalByteCount > maxBytes;

  if (!wasLineTruncated && !wasByteTruncated) {
    return content;
  }

  let truncated = wasLineTruncated
    ? originalLines.slice(0, maxLines).join('\n')
    : content;

  if (textEncoder.encode(truncated).length > maxBytes) {
    const candidateLines = truncated.split('\n');
    let lo = 0;
    let hi = candidateLines.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      const candidate = candidateLines.slice(0, mid).join('\n');
      if (textEncoder.encode(candidate).length <= maxBytes) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    truncated = candidateLines.slice(0, lo).join('\n');
  }

  const reason =
    wasByteTruncated && !wasLineTruncated
      ? `${originalByteCount} bytes (limit: ${maxBytes})`
      : wasLineTruncated && !wasByteTruncated
        ? `${originalLineCount} lines (limit: ${maxLines})`
        : `${originalLineCount} lines and ${originalByteCount} bytes`;

  return (
    truncated +
    `\n\n> WARNING: MEMORY.md is ${reason}. Only part of it was loaded.`
  );
}
