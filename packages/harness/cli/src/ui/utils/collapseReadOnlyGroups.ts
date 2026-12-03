/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 会話履歴の表示で、連続する「読み取り専用ツール（ファイル読み込み・検索・Web 取得）」の
// 実行結果グループを 1 つにまとめ、画面の行数を減らす。表示専用の変換で、モデルに送る履歴そのものは変えない。
// 主な呼び出し元: hooks/useConversationContent.tsx、components/TranscriptHistoryView.tsx、utils/exportRenderer.tsx。
// 読み取り専用の種類は core の READ_ONLY_KINDS（tools/tools.ts、Kind.Read / Search / Fetch）で定義されている。
import type { HistoryItem, HistoryItemToolGroup } from '../types.js';
import type { Kind } from '@qwen-code/core';
import { READ_ONLY_KINDS, CoreToolCallStatus } from '@qwen-code/core';

/**
 * Set of read-only Kind values for fast lookup.
 */
// 読み取り専用の Kind 値をすばやく検索するための集合。
const READ_ONLY_SET = new Set(READ_ONLY_KINDS);

/**
 * Check if a tool is considered "read-only" based on its kind.
 * Tools without an explicit `kind` are not considered read-only.
 */
// ツールの kind から読み取り専用かを判定する。
// kind が明示されていないツールは読み取り専用とみなさない。
function isReadOnlyTool(kind: Kind | undefined): boolean {
  return kind !== undefined && READ_ONLY_SET.has(kind);
}

/**
 * Check if all tools in a tool_group are read-only AND completed (not still running).
 */
// tool_group 内の全ツールが読み取り専用で、かつ実行を完了したかを調べる。
// 【補足】成功・エラー・キャンセルのいずれかで終わっていれば「完了」とみなす（実行中や承認待ちは含まない）。
// 戻り値の型ガードで、true の場合は item を tool_group 型（id 付き）として扱える。
function isFullyCompletedReadOnlyGroup(
  item: HistoryItem,
): item is HistoryItemToolGroup & { id: number } {
  if (item.type !== 'tool_group') return false;
  if (item.tools.length === 0) return false;

  return item.tools.every(
    (t) =>
      isReadOnlyTool(t.kind) &&
      (t.status === CoreToolCallStatus.Success ||
        t.status === CoreToolCallStatus.Error ||
        t.status === CoreToolCallStatus.Cancelled),
  );
}

/**
 * Collapse consecutive read-only tool_group history items into a single
 * merged tool_group. This reduces visual clutter for sequences of Read,
 * Search, and Fetch operations that are common during exploration.
 *
 * The merged group contains all tools from the collapsed groups in order.
 * Non-tool_group items and groups with mutating tools break the sequence.
 *
 * Ancillary items (hook warnings, etc.) between two read-only groups are
 * absorbed into the merged group rather than breaking the collapse. Trailing
 * ancillary items (after the last group in a run) remain visible.
 *
 * Only completed (non-executing) read-only groups are collapsed to avoid
 * hiding in-progress tools from the user.
 *
 * @param history The full history array.
 * @returns A new array where consecutive read-only groups are merged.
 *          Items that were not collapsed are returned by reference (no copy).
 *          Returns the original array if no collapsing happened.
 */
// 履歴で連続する読み取り専用の tool_group を一つにまとめ、探索時に多い読み取り・検索・取得の表示を整理する。
// 統合前のツールは順序を保つ。
// ツール群以外の項目や変更を加えるツール群で区間を切り、区間内のフック警告などの付随項目は統合先に含める。
// 最後のグループに続くだけの付随項目は表示したままにする。
// 実行中のツールを隠さないよう、統合は完了済みのグループに限る。
// 履歴配列 history から新しい配列を返し、統合されない項目は元の参照を使う。
// 一度も統合しなければ元の配列を返す。
export function collapseReadOnlyGroups(history: HistoryItem[]): HistoryItem[] {
  if (history.length === 0) {
    return history;
  }

  const result: HistoryItem[] = [];
  let changed = false;

  let i = 0;
  // 【補足】アルゴリズム（外側ループ）:
  //   1. 完了済みの読み取り専用グループを見つけたら、そこから「連続区間（run）」を集め始める。
  //   2. 次も読み取り専用グループなら区間に追加し、保留していた付随項目は統合済みとして捨てる（pending.length = 0）。
  //   3. 区間内のツールに紐づく付随項目（isAncillary、フック警告など）は、いったん pending に保留する。
  //   4. それ以外の項目が来たら区間を終了。グループが 2 つ以上なら 1 つに統合し、保留項目は後ろに残す。
  // 例: [Read, Search, 警告(Search に紐づく), Read, Edit] → [Read+Search+Read を統合したグループ, Edit]
  while (i < history.length) {
    const item = history[i];

    // Start a potential run of read-only groups
    // 読み取り専用グループが連続するかをここから調べる。
    if (isFullyCompletedReadOnlyGroup(item) && item.type === 'tool_group') {
      const runTools = [...item.tools];
      let groupCount = 1;
      const pending: HistoryItem[] = [];
      i++;

      while (i < history.length) {
        const next = history[i];
        if (isFullyCompletedReadOnlyGroup(next)) {
          pending.length = 0;
          runTools.push(...next.tools);
          groupCount++;
          i++;
        } else if (
          next.isAncillary &&
          next.toolCallId &&
          runTools.some((t) => t.callId === next.toolCallId)
        ) {
          pending.push(next);
          i++;
        } else {
          break;
        }
      }

      // Only merge if we found 2+ read-only groups in this run
      // この区間に読み取り専用グループが二つ以上あったときだけ統合する。
      if (groupCount >= 2) {
        changed = true;
        // 【補足】先頭グループをスプレッド構文でコピーし、ツール一覧を差し替える。
        // 枠線指定（borderTop/borderBottom）は統合後の見た目に合わないため undefined にして既定に戻す。
        const mergedGroup: HistoryItem = {
          ...item,
          tools: runTools,
          borderTop: undefined,
          borderBottom: undefined,
        };
        result.push(mergedGroup);
      } else {
        // Single read-only group — keep as-is
        // 単独の読み取り専用グループはそのまま残す。
        result.push(item);
      }
      // Trailing pending items were not confirmed absorbed — keep visible
      // 末尾の保留項目は統合対象と確定していないので、表示したままにする。
      result.push(...pending);
    } else {
      result.push(item);
      i++;
    }
  }

  // 【補足】何も統合しなかったときは元の配列をそのまま返す。参照が変わらないので、
  // React 側で「変化なし」と判定され、無駄な再描画を避けられる。
  return changed ? result : history;
}
