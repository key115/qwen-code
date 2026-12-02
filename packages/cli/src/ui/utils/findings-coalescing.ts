/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The report_findings contract is "a later call replaces the whole list, it
// never appends." The tool enforces that against the active report's
// identity; this module is the transcript side of the same rule. Every
// delivered report in one session is a successive state of a single logical
// report, so a rendered transcript keeps only the LAST delivered list and
// collapses every earlier one to a one-line marker — the initial report and
// its outcome re-report must not show two checklists side by side.
//
// 日本語
// report_findings の契約は「後の呼び出しはリスト全体を置き換え、決して追記しない」である。
// ツール側はアクティブなレポートの同一性に対してこれを強制しており、このモジュールは同じ規則の
// トランスクリプト（画面履歴）側の実装である。1 セッション内で配信された各レポートは単一の論理的な
// レポートの連続した状態なので、描画されるトランスクリプトは最後に配信されたリストだけを残し、
// それ以前のものはすべて 1 行のマーカーに畳む — 最初のレポートとその結果の再レポートが
// 2 つのチェックリストとして並んで表示されてはならない。
// 【補足】呼び出し元: packages/cli/src/ui/hooks/useHistoryManager.ts（履歴追加時）、
// packages/cli/src/ui/utils/resumeHistoryUtils.ts（セッション再開時）、
// packages/cli/src/ui/utils/session-rewind.ts（巻き戻し時の再計算）など。

import type { FindingsResultDisplay } from '@qwen-code/qwen-code-core';
import type {
  HistoryItemWithoutId,
  IndividualToolCallDisplay,
} from '../types.js';

/** Replaces the display of a findings list a later call superseded. （後の呼び出しで置き換えられた findings リストの表示の代わりに出す文言） */
export const SUPERSEDED_FINDINGS_MESSAGE =
  '(findings replaced by a later report_findings call)';

// 【補足】ツール結果の表示データが findings リストかを判定する型ガード。
// 戻り値の型 `value is FindingsResultDisplay` により、true の分岐では value がその型として扱われる
// （Java の instanceof 後のキャストを型システムが自動で行うイメージ）。
export function isFindingsListDisplay(
  value: unknown,
): value is FindingsResultDisplay {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    (value as { type: unknown }).type === 'findings_list'
  );
}

/**
 * Keeps only the last delivered findings list across the tool groups; every
 * earlier one takes the replacement marker. The superseded display stays on
 * the tool so a rewind past the replacing call can restore it. Returns the
 * input array itself when there is nothing to coalesce (at most one
 * delivered list).
 *
 * 日本語
 * すべてのツールグループを通して、最後に配信された findings リストだけを残し、
 * それ以前のものは置き換えマーカーにする。置き換えられた表示はツール側（supersededFindingsDisplay）に
 * 保持しておくので、置き換えた呼び出しより前に巻き戻した（rewind）場合に復元できる。
 * 畳むものが無い（配信済みリストが高々 1 つ）場合は入力配列そのものを返す。
 * 【補足】手順: (1) 後ろから走査して最後の findings リストの位置 (lastItem, lastTool) を探す
 * (2) それ以外の findings リストを、イミュータブルに（新しいオブジェクトを作って）マーカーへ差し替える。
 * 変更が無ければ同じ配列参照を返すことで、React の再描画を無駄に起こさない。
 * `<T extends HistoryItemWithoutId>` はジェネリクスで、id 付きの HistoryItem でも同じ型のまま返せる。
 */
export function coalesceFindingsHistoryItems<T extends HistoryItemWithoutId>(
  items: T[],
): T[] {
  let lastItem = -1;
  let lastTool = -1;
  for (let i = items.length - 1; i >= 0 && lastItem === -1; i -= 1) {
    const item = items[i];
    if (item.type !== 'tool_group') continue;
    for (let j = item.tools.length - 1; j >= 0; j -= 1) {
      if (isFindingsListDisplay(item.tools[j].resultDisplay)) {
        lastItem = i;
        lastTool = j;
        break;
      }
    }
  }
  if (lastItem === -1) return items;

  let changed = false;
  const next = items.map((item, i) => {
    if (item.type !== 'tool_group') return item;
    let toolsChanged = false;
    const tools: IndividualToolCallDisplay[] = item.tools.map((tool, j) => {
      if (i === lastItem && j === lastTool) return tool;
      if (!isFindingsListDisplay(tool.resultDisplay)) return tool;
      toolsChanged = true;
      return {
        ...tool,
        resultDisplay: SUPERSEDED_FINDINGS_MESSAGE,
        supersededFindingsDisplay:
          tool.supersededFindingsDisplay ?? tool.resultDisplay,
      };
    });
    if (!toolsChanged) return item;
    changed = true;
    return { ...item, tools } as T;
  });
  return changed ? next : items;
}

/**
 * Truncation/rewind repair: restores superseded displays whose replacing
 * call no longer survives, then coalesces the survivors again so the
 * keep-only-the-last-list invariant holds over the truncated transcript.
 *
 * 日本語
 * 切り詰め/巻き戻し後の修復: 置き換え元の呼び出しが残っていない「置き換え済み表示」を復元し、
 * 残ったものを再度畳むことで、切り詰め後のトランスクリプトでも「最後のリストだけを残す」不変条件を保つ。
 * 【補足】いったん全マーカーを元の表示に戻してから coalesceFindingsHistoryItems() をかけ直す、という単純な方式。
 * 呼び出し元: packages/cli/src/ui/utils/session-rewind.ts。
 */
export function recoalesceFindingsHistoryItems<T extends HistoryItemWithoutId>(
  items: T[],
): T[] {
  let restored = false;
  const next = items.map((item) => {
    if (item.type !== 'tool_group') return item;
    let toolsChanged = false;
    const tools: IndividualToolCallDisplay[] = item.tools.map((tool) => {
      if (
        tool.resultDisplay !== SUPERSEDED_FINDINGS_MESSAGE ||
        !tool.supersededFindingsDisplay
      ) {
        return tool;
      }
      toolsChanged = true;
      return {
        ...tool,
        resultDisplay: tool.supersededFindingsDisplay,
        supersededFindingsDisplay: undefined,
      };
    });
    if (!toolsChanged) return item;
    restored = true;
    return { ...item, tools } as T;
  });
  return coalesceFindingsHistoryItems(restored ? next : items);
}
