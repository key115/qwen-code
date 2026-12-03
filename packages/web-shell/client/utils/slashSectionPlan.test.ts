/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { planSlashSectionRows } from './slashSectionPlan';

// 【補足】このファイルの役割: utils/slashSectionPlan.ts の planSlashSectionRows() のテスト。
// 入力欄で "/" を打つと出るスラッシュコマンド候補リスト（components/ChatEditor.tsx）を、
// 「Custom commands / Skill commands / System commands」のようなセクションごとに見出し付きで表示する。
// この関数は各行について showHeader（見出しを出すか）・showDivider（区切り線を出すか）・
// count（見出し行に表示する件数。見出し行以外は 0）を計算する。
// 第 2 引数の 'command' はトップレベルのコマンド一覧、'subcommand' はサブコマンドのメニューを表す。

describe('planSlashSectionRows', () => {
  // 【補足】セクション名が前の行と変わる位置ごとに見出しを出す。
  it('shows a header at each group boundary', () => {
    const plans = planSlashSectionRows(
      [
        { section: 'Custom commands' },
        { section: 'Custom commands' },
        { section: 'Skill commands' },
        { section: 'System commands' },
      ],
      'command',
    );
    expect(plans.map((p) => p.showHeader)).toEqual([true, false, true, true]);
  });

  // 【補足】先頭行の上には区切る相手がいないので、区切り線は 2 つ目以降のセクションだけ。
  it('shows a header but no divider on the first row', () => {
    const plans = planSlashSectionRows(
      [{ section: 'Skill commands' }, { section: 'System commands' }],
      'command',
    );
    expect(plans[0]).toMatchObject({ showHeader: true, showDivider: false });
    expect(plans[1]).toMatchObject({ showHeader: true, showDivider: true });
  });

  it('does not repeat headers for adjacent duplicate sections', () => {
    const plans = planSlashSectionRows(
      [
        { section: 'System commands' },
        { section: 'System commands' },
        { section: 'System commands' },
      ],
      'command',
    );
    expect(plans.filter((p) => p.showHeader)).toHaveLength(1);
  });

  it('reports the number of rows in each section on the header row', () => {
    const plans = planSlashSectionRows(
      [
        { section: 'Skill commands' },
        { section: 'Skill commands' },
        { section: 'System commands' },
      ],
      'command',
    );
    expect(plans[0].count).toBe(2);
    expect(plans[1].count).toBe(0);
    expect(plans[2].count).toBe(1);
  });

  // 【補足】サブコマンドのメニューはセクション分けしない（見出しも件数も出さない）。
  it('never groups subcommand menus', () => {
    const plans = planSlashSectionRows(
      [{ section: 'Skill commands' }, { section: 'System commands' }],
      'subcommand',
    );
    expect(plans.every((p) => !p.showHeader && p.count === 0)).toBe(true);
  });

  // 【補足】検索で絞り込んだ結果は section を持たない（undefined）ので見出しは出さない。
  it('shows no headers when items carry no section (search results)', () => {
    const plans = planSlashSectionRows(
      [{ section: undefined }, { section: undefined }],
      'command',
    );
    expect(plans.every((p) => !p.showHeader)).toBe(true);
  });
});
