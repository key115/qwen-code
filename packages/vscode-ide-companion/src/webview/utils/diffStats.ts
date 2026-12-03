/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Diff statistics calculation tool
 */

// 日本語
// 差分（diff）統計を計算するツール。
// 【補足】このファイルの役割: 2 つのテキストを比べ、追加・削除・変更行数をおおまかに見積もって
// "+5 -3 ~2" のような表示用文字列にする。重い diff ライブラリを使わない簡易版。
// 【推測】現時点でリポジトリ内に calculateDiffStats / formatDiffStats を import している箇所は見当たらない
// （旧 webui タイムライン向けの名残の可能性）。

/**
 * Diff statistics
 * （差分の統計情報）
 */
export interface DiffStats {
  /** Number of added lines （追加された行数） */
  added: number;
  /** Number of removed lines （削除された行数） */
  removed: number;
  /** Number of changed lines (estimated value) （変更された行数。推定値） */
  changed: number;
  /** Total number of changed lines （変化のあった行の合計） */
  total: number;
}

/**
 * Calculate diff statistics between two texts
 *
 * Using a simple line comparison algorithm (avoiding heavy-weight diff libraries)
 * Algorithm explanation:
 * 1. Split text by lines
 * 2. Compare set differences of lines
 * 3. Estimate changed lines (lines that appear in both added and removed)
 *
 * 日本語
 * 2 つのテキスト間の差分統計を計算する。
 * 重い diff ライブラリを避け、単純な行比較アルゴリズムを使う。手順:
 * 1. テキストを行に分割する（空白だけの行は除外）
 * 2. 行の集合（Set）の差を比べる
 * 3. 変更行を推定する（追加と削除の両方に現れる分を「変更」とみなす）
 * 【補足】行の順序や重複は考慮しない。例えば行を入れ替えただけなら差分 0 と判定される。
 * 【注意: 実装との差異】下の @example のコメントは { added: 2, removed: 2, changed: 1, total: 3 } だが、
 * 実装どおりに計算すると addedLines=2・removedLines=2・changed=min(2,2)=2 となり、
 * 実際の戻り値は { added: 0, removed: 0, changed: 2, total: 2 } になる。
 *
 * @param oldText Old text content（変更前のテキスト）
 * @param newText New text content（変更後のテキスト）
 * @returns Diff statistics（差分統計）
 *
 * @example
 * ```typescript
 * const stats = calculateDiffStats(
 *   "line1\nline2\nline3",
 *   "line1\nline2-modified\nline4"
 * );
 * // { added: 2, removed: 2, changed: 1, total: 3 }
 * ```
 */
export function calculateDiffStats(
  oldText: string | null | undefined,
  newText: string | undefined,
): DiffStats {
  // Handle null values
  // null / undefined を空文字として扱う
  const oldContent = oldText || '';
  const newContent = newText || '';

  // Split by lines
  // 行に分割する（空白のみの行は数えない）
  const oldLines = oldContent.split('\n').filter((line) => line.trim() !== '');
  const newLines = newContent.split('\n').filter((line) => line.trim() !== '');

  // If one of them is empty, calculate directly
  // どちらかが空なら直接計算する（全行追加 or 全行削除）
  if (oldLines.length === 0) {
    return {
      added: newLines.length,
      removed: 0,
      changed: 0,
      total: newLines.length,
    };
  }

  if (newLines.length === 0) {
    return {
      added: 0,
      removed: oldLines.length,
      changed: 0,
      total: oldLines.length,
    };
  }

  // Use Set for fast lookup
  // 高速に検索するため Set を使う（Java の HashSet 相当）
  const oldSet = new Set(oldLines);
  const newSet = new Set(newLines);

  // Calculate added: lines in new but not in old
  // 追加行: 新しい側にあり古い側に無い行
  const addedLines = newLines.filter((line) => !oldSet.has(line));

  // Calculate removed: lines in old but not in new
  // 削除行: 古い側にあり新しい側に無い行
  const removedLines = oldLines.filter((line) => !newSet.has(line));

  // Estimate changes: take the minimum value (because changed lines are both deleted and added)
  // This is a simplified estimation, actual diff algorithms would be more precise
  // 変更行数を推定する: 追加数と削除数の小さいほうを取る（変更された行は「削除 + 追加」の両方に現れるため）。
  // これは簡易的な推定で、本物の diff アルゴリズムならもっと正確になる。
  // 【補足】推定した変更分を追加・削除それぞれから差し引くので、同じ行を二重に数えない。
  const estimatedChanged = Math.min(addedLines.length, removedLines.length);

  const added = addedLines.length - estimatedChanged;
  const removed = removedLines.length - estimatedChanged;
  const changed = estimatedChanged;

  return {
    added,
    removed,
    changed,
    total: added + removed + changed,
  };
}

/**
 * Format diff statistics as human-readable text
 *
 * 日本語
 * 差分統計を人が読みやすい短いテキストに整形する。0 の項目は省き、すべて 0 なら 'No changes'。
 *
 * @param stats Diff statistics（差分統計）
 * @returns Formatted text, e.g. "+5 -3 ~2"（整形済みテキスト。+ は追加、- は削除、~ は変更）
 *
 * @example
 * ```typescript
 * formatDiffStats({ added: 5, removed: 3, changed: 2, total: 10 });
 * // "+5 -3 ~2"
 * ```
 */
export function formatDiffStats(stats: DiffStats): string {
  const parts: string[] = [];

  if (stats.added > 0) {
    parts.push(`+${stats.added}`);
  }

  if (stats.removed > 0) {
    parts.push(`-${stats.removed}`);
  }

  if (stats.changed > 0) {
    parts.push(`~${stats.changed}`);
  }

  return parts.join(' ') || 'No changes';
}

/**
 * Format detailed diff statistics
 *
 * 日本語
 * 差分統計を詳しい説明文に整形する。1 行なら 'line'、複数なら 'lines' と単複を切り替える。
 *
 * @param stats Diff statistics（差分統計）
 * @returns Detailed description text（詳細な説明テキスト）
 *
 * @example
 * ```typescript
 * formatDiffStatsDetailed({ added: 5, removed: 3, changed: 2, total: 10 });
 * // "+5 lines, -3 lines, ~2 lines"
 * ```
 */
export function formatDiffStatsDetailed(stats: DiffStats): string {
  const parts: string[] = [];

  if (stats.added > 0) {
    parts.push(`+${stats.added} ${stats.added === 1 ? 'line' : 'lines'}`);
  }

  if (stats.removed > 0) {
    parts.push(`-${stats.removed} ${stats.removed === 1 ? 'line' : 'lines'}`);
  }

  if (stats.changed > 0) {
    parts.push(`~${stats.changed} ${stats.changed === 1 ? 'line' : 'lines'}`);
  }

  return parts.join(', ') || 'No changes';
}
