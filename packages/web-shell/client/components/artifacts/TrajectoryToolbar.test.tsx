// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: TrajectoryToolbar.tsx（軌跡パネル上部の検索・絞り込みツールバー）の単体テスト。
// 重点は IME（日本語・中国語入力）変換中の扱いで、変換中の未確定文字列でフィルターを適用したり、
// 変換確定の Enter を「次の一致へ移動」と誤解したりしないことを多角的に検証する。
// ほかに、検索文字列の長さ制限、親からのフィルター変更の反映、一致件数の表示、
// ファセット（種別・状態）ポップオーバー、前後移動ボタン、時間範囲チップを確認する。
// 実際の呼び出し元は TrajectoryPanel.tsx（ここでは props とモック関数を直接与えて単独描画する）。

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { TrajectoryToolbar } from './TrajectoryToolbar';
import type { TrajectoryFilter } from '../../trajectory/filterTrajectory';

const mounts: Array<() => void> = [];
afterEach(() => {
  mounts.splice(0).forEach((unmount) => unmount());
});

// 【補足】ツールバーを描画するヘルパー。引数は分割代入＋既定値（count=3 など）で受け取る。
// コールバックはすべて vi.fn() のモックにして、呼び出し内容を後で検証できるようにする。
// 戻り値の update(value) は「親コンポーネントが新しい filter を props で渡し直した」状況を再現するため、
// 同じ root に再描画（root.render）する関数。range は undefined のとき props 自体を渡さないよう
// 条件付きスプレッド `{...(cond ? { range } : {})}` を使っている。
async function mount({
  count = 3,
  position = 0,
  truncatedCount = 0,
  language = 'en',
  range,
}: {
  count?: number;
  position?: number;
  truncatedCount?: number;
  language?: 'en' | 'zh-CN';
  range?: string;
} = {}) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const onChange = vi.fn();
  const onNavigate = vi.fn();
  const onClear = vi.fn();
  const onClearRange = vi.fn();
  mounts.push(() => {
    act(() => root.unmount());
    container.remove();
  });
  const update = async (
    value: TrajectoryFilter,
    coverageCount = truncatedCount,
  ) => {
    await act(async () =>
      root.render(
        <I18nProvider language={language}>
          <TrajectoryToolbar
            value={value}
            onChange={onChange}
            onNavigate={onNavigate}
            onClear={onClear}
            count={count}
            position={position}
            truncatedCount={coverageCount}
            {...(range !== undefined ? { range } : {})}
            onClearRange={onClearRange}
          />
        </I18nProvider>,
      ),
    );
  };
  await update({ query: '', type: 'all', status: 'all' });
  return {
    container,
    input: container.querySelector('input')!,
    onChange,
    onNavigate,
    onClear,
    onClearRange,
    update,
  };
}

// 【補足】入力欄に文字を打ったことを再現するヘルパー。React は input 要素の value プロパティを
// 自前で監視しているため、input.value = text と直接代入すると変更が検知されない。
// そこで HTMLInputElement.prototype の本来の setter を呼んで値を設定し、
// その後 'input' イベントを発火して React の onChange を動かす（テストでよく使う定石）。
function inputText(input: HTMLInputElement, text: string) {
  Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )!.set!.call(input, text);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

// 【補足】aria-label または表示文字列が name と一致するボタンを document 全体から探す
// （ポップオーバーの中身はポータルで body 側に描かれる場合があるため）。openFilters は
// aria-label が 'Filter' で始まるボタン（アクティブ数付きのラベルにも対応）を押してポップオーバーを開く。
function button(name: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll('button')].find(
    (candidate) =>
      candidate.getAttribute('aria-label') === name ||
      candidate.textContent === name,
  ) as HTMLButtonElement | undefined;
}

async function openFilters() {
  await act(async () => {
    const trigger = [...document.querySelectorAll('button')].find((b) =>
      (b.getAttribute('aria-label') ?? '').startsWith('Filter'),
    )!;
    trigger.click();
  });
}

// 【補足】Enter で入力中の文字列をフィルターとして確定（onChange）し、同時に次の一致へ移動（onNavigate(1, filter)）
// することを確認する。onNavigate に新しい filter も渡すのは、親の state 反映前に移動処理を行うため。
// 入力欄にフォーカスが残ること（連続して Enter を押せる）と、Shift+Enter で前（-1）へ移動することも確認する。
it('submits the current draft on Enter and keeps the input focused', async () => {
  const { input, onChange, onNavigate } = await mount();
  input.focus();
  await act(async () => {
    inputText(input, '配置');
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
  });
  expect(onChange).toHaveBeenLastCalledWith({
    query: '配置',
    type: 'all',
    status: 'all',
  });
  expect(onNavigate).toHaveBeenLastCalledWith(1, {
    query: '配置',
    type: 'all',
    status: 'all',
  });
  expect(document.activeElement).toBe(input);
  await act(async () => {
    input.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        shiftKey: true,
        bubbles: true,
      }),
    );
  });
  expect(onNavigate.mock.lastCall?.[0]).toBe(-1);
});

// 【補足】IME 変換中（compositionstart〜compositionend の間）は、入力欄の表示は更新されるが
// フィルター適用（onChange）も Enter による移動（onNavigate）も行わないことを確認する。
// 変換確定（compositionend）で初めて onChange が 1 回呼ばれ、その時点でも移動はしない。
// 変換候補を選ぶための Enter で検索結果が飛んでしまう、という日本語入力ユーザー向けの不具合を防ぐ検証。
it('defers matching and Enter navigation until IME composition ends', async () => {
  const { input, onChange, onNavigate } = await mount();
  await act(async () => {
    input.dispatchEvent(
      new CompositionEvent('compositionstart', { bubbles: true }),
    );
    inputText(input, '配置');
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
  });
  expect(input.value).toBe('配置');
  expect(onChange).not.toHaveBeenCalled();
  expect(onNavigate).not.toHaveBeenCalled();
  await act(async () => {
    input.dispatchEvent(
      new CompositionEvent('compositionend', { bubbles: true, data: '配置' }),
    );
  });
  expect(onChange).toHaveBeenLastCalledWith({
    query: '配置',
    type: 'all',
    status: 'all',
  });
  expect(onNavigate).not.toHaveBeenCalled();
});

// 【補足】検索文字列が 256 コードユニット（UTF-16 単位。JS の string.length と同じ数え方）に制限されることを確認する。
// maxLength 属性だけでなく、貼り付け等で超えた場合も slice で切り詰めて表示・適用の両方を 256 にする。
it('limits displayed and applied queries to 256 code units', async () => {
  const { input, onChange } = await mount();
  expect(input.maxLength).toBe(256);
  await act(async () => inputText(input, 'a'.repeat(300)));
  expect(input.value).toHaveLength(256);
  expect(onChange.mock.lastCall?.[0].query).toHaveLength(256);
});

// 【補足】親から props で渡される filter.query が変わったとき（外部からのクリア等）、
// 入力欄の表示（draft）も追従することを確認する（useEffect による同期）。
it('updates the draft when filters are cleared externally', async () => {
  const { input, update } = await mount();
  await update({ query: 'read_file', type: 'tool', status: 'error' });
  expect(input.value).toBe('read_file');
  await update({ query: '', type: 'all', status: 'all' });
  expect(input.value).toBe('');
});

// 【補足】すでに '配置' が適用済みの状態で、何も変えずに変換を開始・キャンセルしても、
// 同じクエリで onChange を再度呼ばないことを確認する（不要な再フィルターや一致位置のリセットを避ける）。
it('does not recommit a cancelled composition when the applied query is unchanged', async () => {
  const { input, update, onChange } = await mount();
  await update({ query: '配置', type: 'all', status: 'all' });
  await act(async () => {
    input.dispatchEvent(
      new CompositionEvent('compositionstart', { bubbles: true }),
    );
    input.dispatchEvent(
      new CompositionEvent('compositionend', { bubbles: true }),
    );
  });
  expect(input.value).toBe('配置');
  expect(onChange).not.toHaveBeenCalled();
});

// 【補足】ブラウザによっては compositionend の「後」に変換確定の Enter の keydown が届く。
// そのときの keydown は keyCode 229（IME 処理中を示す値）か isComposing=true を持つので、
// それぞれのパターン（it.each のパラメータ）で「次の一致へ移動」と誤認しないことを確認する。
// onChange は compositionend による 1 回だけ。%j はパラメータを JSON 形式でテスト名に埋め込む書式。
it.each([
  { keyCode: 229, isComposing: false },
  { keyCode: 0, isComposing: true },
])(
  'does not navigate on an IME committing Enter after compositionend (%j)',
  async (keyboard) => {
    const { input, onChange, onNavigate } = await mount();
    await act(async () => {
      input.dispatchEvent(
        new CompositionEvent('compositionstart', { bubbles: true }),
      );
      inputText(input, '配置');
      input.dispatchEvent(
        new CompositionEvent('compositionend', { bubbles: true, data: '配置' }),
      );
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          ...keyboard,
        }),
      );
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith({
      query: '配置',
      type: 'all',
      status: 'all',
    });
    expect(onNavigate).not.toHaveBeenCalled();
  },
);

// 【補足】一致 0 件のときは前後ボタンを disabled にすること、件数表示（role="status"）、
// および本文が検索対象から外れた記録の件数（truncatedCount=2）を情報アイコンの aria-label で
// 知らせることを、中国語 UI の文言で確認する。
it('disables zero-result navigation and shows coverage in Chinese', async () => {
  const { container, update } = await mount({
    count: 0,
    truncatedCount: 2,
    language: 'zh-CN',
  });
  await update({ query: 'missing', type: 'all', status: 'all' });
  expect(container.querySelector('[role="status"]')?.textContent).toBe(
    '匹配 0 条',
  );
  expect(
    container.querySelector(
      '[aria-label="部分已记录正文未纳入搜索（2 条记录）。"]',
    ),
  ).not.toBeNull();
  expect(button('上一条')?.disabled).toBe(true);
  expect(button('下一条')?.disabled).toBe(true);
});

// 【補足】現在位置の表示（'2 of 3'）が props の position/count から作られること、
// 入力欄の × ボタン（Clear search）は検索文字列だけを消し、種別・状態のファセット（tool / error）は
// 維持すること（全クリアの onClear は呼ばない）を確認する。
it('derives result position from props and clears only the query inline', async () => {
  const { container, input, onChange, onClear, update } = await mount({
    position: 2,
  });
  await update({ query: 'read_file', type: 'tool', status: 'error' });
  expect(container.querySelector('[role="status"]')?.textContent).toBe(
    '2 of 3',
  );
  await act(async () => button('Clear search')!.click());
  expect(input.value).toBe('');
  expect(onChange).toHaveBeenLastCalledWith({
    query: '',
    type: 'tool',
    status: 'error',
  });
  expect(onClear).not.toHaveBeenCalled();
});

// 【補足】絞り込みが何も効いていない（空クエリ・ファセットすべて 'all'）ときは、件数表示も
// 前後ボタンも出さないことを確認する。空白だけのクエリ（'   '）も trim 後に空なので未適用扱い。
it('hides result controls while nothing is applied', async () => {
  const { container, update } = await mount({ count: 48, position: 4 });
  expect(container.querySelector('[role="status"]')?.textContent).toBe('');
  expect(button('Previous')).toBeUndefined();
  expect(button('Next')).toBeUndefined();
  await update({ query: '   ', type: 'all', status: 'all' });
  expect(container.querySelector('[role="status"]')?.textContent).toBe('');
  expect(button('Next')).toBeUndefined();
});

// 【補足】フィルターのポップオーバーで種別ラジオ（Tools）を選ぶと onChange に type:'tool' が渡ること、
// 種別と状態の 2 つが有効なときフィルターボタンの aria-label が 'Filter · 2 active' になること、
// 何も有効でない間は「Clear filters」が disabled で、有効になると押せて onClear を呼ぶことを確認する。
it('edits type and status in the filter popover and counts active facets', async () => {
  const { onChange, onClear, update } = await mount();
  await openFilters();
  expect(button('Clear filters')?.disabled).toBe(true);
  const tools = [...document.querySelectorAll('[role="radio"]')].find(
    (radio) => radio.closest('label')?.textContent === 'Tools',
  ) as HTMLButtonElement;
  await act(async () => tools.click());
  expect(onChange).toHaveBeenLastCalledWith({
    query: '',
    type: 'tool',
    status: 'all',
  });
  await update({ query: '', type: 'tool', status: 'error' });
  expect(
    [...document.querySelectorAll('button')].some(
      (b) => b.getAttribute('aria-label') === 'Filter · 2 active',
    ),
  ).toBe(true);
  expect(button('Clear filters')?.disabled).toBe(false);
  await act(async () => button('Clear filters')!.click());
  expect(onClear).toHaveBeenCalledTimes(1);
});

// 【補足】ファセットだけ有効な状態で、Previous ボタンが -1、Next ボタンが 1 の方向で onNavigate を呼ぶことを確認する。
// ボタン経由では filter を渡さない（すでに適用済みのため）ので、引数は方向だけになる。
it('routes enabled Previous and Next buttons in the expected directions', async () => {
  const { update, onNavigate } = await mount({ count: 3, position: 2 });
  await update({ query: '', type: 'tool', status: 'all' });
  await act(async () => button('Previous')!.click());
  expect(onNavigate).toHaveBeenLastCalledWith(-1);
  await act(async () => button('Next')!.click());
  expect(onNavigate).toHaveBeenLastCalledWith(1);
});

// 【補足】変換中の未確定文字列は「適用済みの検索」として件数表示に出さないこと、
// 変換中に × ボタンで消した後に compositionend が来ても、空文字で onChange を呼ばない
// （適用済みクエリはもともと空なので変化なし）ことを確認する。
it('clears an IME draft without advertising it as an applied search', async () => {
  const { container, input, onChange } = await mount();
  await act(async () => {
    input.dispatchEvent(
      new CompositionEvent('compositionstart', { bubbles: true }),
    );
    inputText(input, '配置');
  });
  expect(container.querySelector('[role="status"]')?.textContent).toBe('');
  await act(async () => button('Clear search')!.click());
  expect(input.value).toBe('');
  await act(async () =>
    input.dispatchEvent(
      new CompositionEvent('compositionend', { bubbles: true }),
    ),
  );
  expect(onChange).not.toHaveBeenCalled();
});

// 【補足】タイムラインで選択した時間範囲のラベルがチップとして表示され、
// その × ボタン（Clear time selection）で onClearRange が呼ばれることを確認する。
it('shows the selected time range as a removable chip', async () => {
  const { container, onClearRange } = await mount({ range: '0:42 – 1:58' });
  expect(container.textContent).toContain('0:42 – 1:58');
  await act(async () => button('Clear time selection')!.click());
  expect(onClearRange).toHaveBeenCalledTimes(1);
});
