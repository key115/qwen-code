/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スラッシュコマンド補完パネル（components/ChatEditor.tsx）で、
// コマンド一覧をカテゴリ（section）ごとに見出し付きで区切って表示するための「行ごとの描画計画」を計算する。
// 描画とは切り離した純粋関数なので slashSectionPlan.test.ts で単体テストできる。

/** Per-row rendering plan for the slash command panel's section grouping. （スラッシュコマンドパネルのセクション分けにおける、1 行ごとの描画計画） */
export interface SlashSectionRowPlan {
  /** Render the category header above this row (group boundary). （この行の上にカテゴリ見出しを描画する＝グループの境目） */
  showHeader: boolean;
  /** Render the divider above the header (every boundary except the first row). （見出しの上に区切り線を描画する。先頭行以外のすべての境目） */
  showDivider: boolean;
  /** Number of rows in this row's section; 0 when no header is shown. （この行が属するセクションの行数。見出しを出さない行では 0） */
  count: number;
}

/**
 * Decide, for each item, whether it starts a new section (and so needs a header,
 * a divider, and the group count). Extracted as a pure function so the section
 * boundary logic — headers at group boundaries, a header but no divider on the
 * first row, and no redundant headers for adjacent duplicate sections — is unit
 * testable without rendering the panel.
 *
 * Only 'command' menus are grouped; subcommand menus render flat (no headers).
 *
 * 日本語
 * 各項目について、新しいセクションの始まりか（＝見出し・区切り線・グループ件数が必要か）を決める。
 * 純粋関数として切り出してあるので、セクション境界のロジック（グループ境界に見出しを出す、
 * 先頭行は見出しを出すが区切り線は出さない、隣接する同じセクションには重複して見出しを出さない）を
 * パネルを描画せずに単体テストできる。
 *
 * グループ化するのは 'command' メニューだけ。サブコマンドのメニューは見出し無しでフラットに描画する。
 *
 * 【補足】処理の流れ:
 *   1. 'command' のときだけ、section 名ごとの件数を Map に数えておく（見出しの横に件数を表示するため）
 *   2. 各項目を順に見て、直前の section と違えば見出しを出す
 *   3. section が未設定の項目は lastSection を更新しない。そのため A, (未設定), A と並ぶと
 *      2 つ目の A には見出しが出ない（未設定項目は直前のグループに属するものとして扱う）
 *   例: [A, A, B] → [見出し+件数2, なし, 区切り線+見出し+件数1]
 */
export function planSlashSectionRows(
  items: ReadonlyArray<{ section?: string }>,
  kind: 'command' | 'subcommand',
): SlashSectionRowPlan[] {
  const counts = new Map<string, number>();
  if (kind === 'command') {
    for (const item of items) {
      if (item.section) {
        counts.set(item.section, (counts.get(item.section) ?? 0) + 1);
      }
    }
  }

  let lastSection: string | undefined;
  return items.map((item, index) => {
    const section = item.section;
    const showHeader =
      kind === 'command' && section !== undefined && section !== lastSection;
    const showDivider = showHeader && index > 0;
    lastSection = section ?? lastSection;
    return {
      showHeader,
      showDivider,
      count: showHeader && section ? (counts.get(section) ?? 0) : 0,
    };
  });
}
