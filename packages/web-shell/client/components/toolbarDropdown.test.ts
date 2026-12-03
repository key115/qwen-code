import { describe, expect, it } from 'vitest';
import {
  filterToolbarDropdownItems,
  getToolbarExpansionBudget,
  getToolbarItemVisibility,
  getToolbarItemVisibilityWithHysteresis,
  resolveToolbarModelLabel,
} from './toolbarDropdown';

// 【補足】このファイルの役割: チャット入力欄のツールバー（ChatEditor.tsx）で使う純粋関数
// （./toolbarDropdown.ts）の単体テスト。ツールバーには「ブランチ・モード・モデル」等のチップが並び、
// 幅が足りないとラベルを畳んでアイコンだけにする。その判定ロジックと、モデル選択ドロップダウンの
// 検索・モデル名ラベルの安定化を検証する。

describe('toolbarDropdown', () => {
  // 【補足】検索は表示ラベル（label）と、モデル ID 等を含む searchText の両方を対象にする。
  // 空白だけの検索語は「絞り込みなし」として全件を返す。
  it('filters by display label and stable model id', () => {
    const items = [
      { id: 'a', label: 'Qwen 3.5', searchText: 'qwen3.5-plus (oauth)' },
      { id: 'b', label: 'GLM 5.2', searchText: 'glm-5.2 (gateway)' },
      { id: 'c', label: 'Local model' },
    ];

    expect(filterToolbarDropdownItems(items, 'glm')).toEqual([items[1]]);
    expect(filterToolbarDropdownItems(items, 'oauth')).toEqual([items[0]]);
    expect(filterToolbarDropdownItems(items, 'local')).toEqual([items[2]]);
    expect(filterToolbarDropdownItems(items, '  ')).toEqual(items);
  });

  // 【補足】幅が足りないとき配列の先頭（左）から順に畳む。合計 244px なら全表示、
  // 144px なら branch（100px）を畳めば収まり、80px なら mode も畳んで model だけ残る。
  it('collapses items from left to right as width decreases', () => {
    const items = [
      { id: 'branch', expansionWidth: 100 },
      { id: 'mode', expansionWidth: 64 },
      { id: 'model', expansionWidth: 80 },
    ];

    expect(getToolbarItemVisibility({ availableWidth: 244, items })).toEqual({
      branch: true,
      mode: true,
      model: true,
    });
    expect(getToolbarItemVisibility({ availableWidth: 144, items })).toEqual({
      branch: false,
      mode: true,
      model: true,
    });
    expect(getToolbarItemVisibility({ availableWidth: 80, items })).toEqual({
      branch: false,
      mode: false,
      model: true,
    });
  });

  // 【補足】モデル名がまだ確定していない（ready=false）項目は畳んだままにし、その幅を予算から
  // 消費しない。だから幅 64px でも mode（64px）は展開できる。
  it('keeps pending items collapsed without consuming width', () => {
    const pending = resolveToolbarModelLabel({
      currentModelLabel: '',
      lastConfirmedModelLabel: '',
    });

    expect(pending.modelLabelReady).toBe(false);
    expect(
      getToolbarItemVisibility({
        availableWidth: 64,
        items: [
          { id: 'mode', expansionWidth: 64 },
          {
            id: 'model',
            expansionWidth: 80,
            ready: pending.modelLabelReady,
          },
        ],
      }),
    ).toEqual({ mode: true, model: false });
  });

  // 【補足】展開に使える予算 = ツールバー幅 − 右側領域幅 − （左側領域幅 − 現在の展開分）− gap。
  // 例: 500 − 80 − (360 − 240) − 8 = 292。利用者が render-prop で差し込んだ追加要素の分だけ
  // 左/右の幅が増えると、予算がその分（50 / 40）減ることを確認する。
  it('reserves toolbar render-prop widths before expanding built-in items', () => {
    const base = {
      toolbarWidth: 500,
      leadingWidth: 360,
      rightWidth: 80,
      currentExpansionWidth: 240,
      gap: 8,
    };

    expect(getToolbarExpansionBudget(base)).toBe(292);
    expect(
      getToolbarExpansionBudget({
        ...base,
        leadingWidth: base.leadingWidth + 50,
      }),
    ).toBe(242);
    expect(
      getToolbarExpansionBudget({
        ...base,
        rightWidth: base.rightWidth + 40,
      }),
    ).toBe(252);
  });

  // 【補足】ヒステリシス（hysteresis）の検証。実画面では「展開すると丸め誤差で予算が 1px 減る」ため、
  // 単純判定だと 展開 → 畳む → 展開 … と描画のたびに振動しうる。ここでは
  // 非表示時 61px・表示時 60px と予算を変化させ、4 回繰り返しても表示状態が true のまま安定することを確認する。
  // （非表示→展開は 61 − 余裕 1 = 60 で判定、表示中→維持は 60 で判定、どちらも 60px の項目が収まる）
  it('does not oscillate when aggregate rounding changes the budget by one pixel', () => {
    const items = [{ id: 'workspace', expansionWidth: 60 }];
    let visibility = { workspace: false };
    const states: boolean[] = [];

    for (let index = 0; index < 4; index += 1) {
      visibility = getToolbarItemVisibilityWithHysteresis({
        availableWidth: visibility.workspace ? 60 : 61,
        items,
        currentVisibility: visibility,
        expansionMargin: items.length,
      });
      states.push(visibility.workspace);
    }

    expect(states).toEqual([true, true, true, true]);
  });

  // 【補足】モデル名が一時的に空文字で届いても（切り替え中など）、直前に確定した名前を表示し続ける。
  it('keeps the confirmed model through a transient empty update', () => {
    const confirmed = resolveToolbarModelLabel({
      currentModelLabel: 'Qwen 3.5 Plus',
      lastConfirmedModelLabel: '',
    });
    const transientEmpty = resolveToolbarModelLabel({
      currentModelLabel: '',
      lastConfirmedModelLabel: confirmed.nextConfirmedModelLabel,
    });

    expect(transientEmpty.modelLabel).toBe('Qwen 3.5 Plus');
  });

  // 【補足】新しいモデル名が届いたら、確定済みの古い名前ではなく新しい名前を採用する。
  it('uses an arriving replacement for the next measured layout', () => {
    const replacement = resolveToolbarModelLabel({
      currentModelLabel: 'GLM 5.2',
      lastConfirmedModelLabel: 'Qwen 3.5 Plus',
    });

    expect(replacement.modelLabel).toBe('GLM 5.2');
  });
});
