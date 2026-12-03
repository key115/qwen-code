// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import {
  SessionSortMenu,
  readSessionGroupBy,
  readSessionSort,
  readWorkspaceFilter,
  writeSessionGroupBy,
  writeSessionSort,
  writeWorkspaceFilter,
  type SessionGroupBy,
  type SessionSort,
  type WorkspaceFilter,
} from './SessionSortMenu';

// 【補足】このファイルの役割: SessionSortMenu.tsx（サイドバーのセッション一覧の「表示設定」メニュー）のテスト。
// 検証対象は 2 種類:
// 1. メニュー UI: 「並び順（Sort by）」「グループ化（Group by）」「ワークスペース」の各サブメニューと
//    「既定に戻す（Restore defaults）」の動作
// 2. 設定の永続化ヘルパー（read*/write*）: localStorage にホストごとのキーで保存し、不正値は既定値に戻すこと
// メニューは Radix UI の DropdownMenu で作られており、jsdom に無いブラウザ API を下で補っている。

// 【補足】React に act() を使うテスト環境であることを知らせるフラグ。
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
// 【補足】jsdom には PointerEvent やポインターキャプチャ、scrollIntoView が実装されていないため、
// Radix UI のメニューが内部で呼んでも落ちないよう、存在しない場合だけ最小限の代替（ポリフィル）を入れる。
if (!globalThis.PointerEvent)
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
if (!Element.prototype.hasPointerCapture)
  Element.prototype.hasPointerCapture = () => false;
if (!Element.prototype.setPointerCapture)
  Element.prototype.setPointerCapture = () => {};
if (!Element.prototype.releasePointerCapture)
  Element.prototype.releasePointerCapture = () => {};
if (!Element.prototype.scrollIntoView)
  Element.prototype.scrollIntoView = () => {};

// 【補足】メニューに並べるワークスペースのテストデータ。displayName ありの主ワークスペース、
// displayName なし（ディレクトリ名 'opencode' が表示名になる）、kind: 'live'（内部の Live 会話用で
// 「Live sessions」と表示される）の 3 種類を用意している。
const workspaces: DaemonWorkspaceCapability[] = [
  {
    id: 'qwen',
    cwd: '/tmp/qwen-code',
    displayName: 'Qwen Code',
    primary: true,
    trusted: true,
  },
  {
    id: 'opencode',
    cwd: '/tmp/opencode',
    primary: false,
    trusted: true,
  },
  {
    id: 'live',
    cwd: '/tmp/conversations',
    primary: false,
    trusted: true,
    kind: 'live',
  },
];

let container: HTMLDivElement;
let root: Root;

// 【補足】各テスト前に localStorage を空にし、保存済み設定が他のテストへ漏れないようにする。
beforeEach(() => {
  localStorage.clear();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = '';
});

// 【補足】メニューを描画するヘルパー。引数は分割代入（destructuring）と既定値で受け取り、
// 指定しなかった項目は「最新の活動順・全ワークスペース・ワークスペースでグループ化」の既定状態になる。
async function renderMenu({
  value = 'updatedAt',
  workspaceValue = 'all',
  groupValue = 'workspace',
  onChange = vi.fn(),
  onWorkspaceChange = vi.fn(),
  onGroupChange = vi.fn(),
  sortEnabled = true,
  groupEnabled = true,
}: {
  value?: SessionSort;
  workspaceValue?: WorkspaceFilter;
  groupValue?: SessionGroupBy;
  onChange?: (value: SessionSort) => void;
  onWorkspaceChange?: (value: WorkspaceFilter) => void;
  onGroupChange?: (value: SessionGroupBy) => void;
  sortEnabled?: boolean;
  groupEnabled?: boolean;
} = {}) {
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <SessionSortMenu
          value={value}
          onChange={onChange}
          workspaceValue={workspaceValue}
          onWorkspaceChange={onWorkspaceChange}
          groupValue={groupValue}
          onGroupChange={onGroupChange}
          groupEnabled={groupEnabled}
          workspaces={workspaces}
          sortEnabled={sortEnabled}
        />
      </I18nProvider>,
    ),
  );
}

// 【補足】Radix UI の項目は pointerdown/pointerup → click の一連のイベントで反応するため、それらを順に発火する。
// 最後の await Promise.resolve() は、マイクロタスク（Promise のコールバック）を 1 回進めて状態更新を反映させるため。
async function click(element: HTMLElement): Promise<void> {
  element.dispatchEvent(
    new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
  );
  element.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
  element.click();
  await Promise.resolve();
}

// 【補足】「Display options」ボタンを押して表示設定メニューを開く。
async function openMenu(): Promise<void> {
  const button = container.querySelector<HTMLElement>(
    'button[aria-label="Display options"]',
  );
  expect(button).not.toBeNull();
  await act(async () => click(button!));
}

// 【補足】ラベルで始まるメニュー項目を探す。メニューはポータルで body 直下に描画されるので document.body から探す。
// startsWith を使うのは、項目の後ろに現在値（例: 「Group by」+「Activity date」）が続くことがあるため。
function menuItem(label: string): HTMLElement | undefined {
  return Array.from(
    document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((item) => item.textContent?.startsWith(label));
}

// 【補足】サブメニューの開き方: 項目にフォーカスして右矢印キー（ArrowRight）を送る。
// jsdom ではホバーによる開閉が再現しにくいため、キーボード操作で開いている。
async function openSubmenu(label: string): Promise<void> {
  const trigger = menuItem(label);
  expect(trigger).toBeDefined();
  await act(async () => {
    trigger!.focus();
    trigger!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
    );
    await Promise.resolve();
  });
}

// 【補足】開いているサブメニュー内のラジオ項目（択一の選択肢）を取得する。選択中かどうかは aria-checked で判定できる。
function radioItems(): HTMLElement[] {
  return Array.from(
    document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
  );
}

describe('SessionSortMenu', () => {
  // 【補足】メニューボタンのアイコンが lucide-react の ListFilter であること（見た目の回帰防止）。
  it('uses the list filter icon for display options', async () => {
    await renderMenu();
    const trigger = container.querySelector(
      'button[aria-label="Display options"] svg',
    );
    expect(trigger?.classList.contains('lucide-list-filter')).toBe(true);
  });

  // 【補足】前半: 並び順の保存がホスト単位であること（'a' に保存しても 'b' は既定の updatedAt のまま）。
  // 後半: 「Sort by」サブメニューに「最新の活動」「最後の質問」の 2 択があり、選ぶと onChange が呼ばれること。
  it('keeps session sorting in a submenu and persists it per host', async () => {
    expect(readSessionSort('a')).toBe('updatedAt');
    writeSessionSort('a', 'lastUserPromptAt');
    expect(readSessionSort('a')).toBe('lastUserPromptAt');
    expect(readSessionSort('b')).toBe('updatedAt');
    const onChange = vi.fn();
    await renderMenu({ onChange });
    await openMenu();
    await openSubmenu('Sort by');
    const items = radioItems();
    expect(items.map((item) => item.textContent)).toEqual([
      'Recent activity',
      'Last question',
    ]);
    expect(items[0]!.getAttribute('aria-checked')).toBe('true');
    await act(async () => click(items[1]!));
    expect(onChange).toHaveBeenCalledWith('lastUserPromptAt');
  });

  // 【補足】グループ化設定もホスト単位で保存され、localStorage に不正な値が入っていたら既定の 'workspace' に戻ること
  // （古いバージョンや手動編集で壊れた値が残っていても画面が壊れないようにするため）。
  it('persists activity-date grouping per host and ignores invalid values', () => {
    expect(readSessionGroupBy('a')).toBe('workspace');
    writeSessionGroupBy('a', 'activityDate');
    expect(readSessionGroupBy('a')).toBe('activityDate');
    expect(readSessionGroupBy('b')).toBe('workspace');
    localStorage.setItem('web-shell:session-group-by:a', 'invalid');
    expect(readSessionGroupBy('a')).toBe('workspace');
  });

  // 【補足】「Group by」サブメニューの選択肢と現在値のチェック状態、選択時の onGroupChange 呼び出し、
  // および親メニュー項目のラベルに現在値（Activity date）が表示されることを確認する。
  it('lists grouping choices with the current selection and label', async () => {
    const onGroupChange = vi.fn();
    await renderMenu({ onGroupChange });
    await openMenu();
    await openSubmenu('Group by');
    const items = radioItems();
    expect(items.map((item) => item.textContent)).toEqual([
      'Workspace',
      'Activity date',
    ]);
    expect(items[0]!.getAttribute('aria-checked')).toBe('true');
    await act(async () => click(items[1]!));
    expect(onGroupChange).toHaveBeenCalledWith('activityDate');

    await renderMenu({ groupValue: 'activityDate', onGroupChange });
    await openMenu();
    expect(menuItem('Group by')?.textContent).toContain('Activity date');
    await openSubmenu('Group by');
    expect(radioItems()[1]!.getAttribute('aria-checked')).toBe('true');
  });

  // 【補足】ワークスペースフィルタの選択肢は「全部」「ワークスペースなし」+ 各ワークスペース。
  // 選んだ値は 'workspace:<cwd>' 形式の文字列で通知され、現在値に応じてチェック位置とラベルが変わること。
  it('lists workspace choices with the current selection and label', async () => {
    const onWorkspaceChange = vi.fn();
    await renderMenu({ onWorkspaceChange });
    await openMenu();
    await openSubmenu('Workspace');
    const items = radioItems();
    expect(items.map((item) => item.textContent)).toEqual([
      'All',
      'No workspace',
      'Qwen Code',
      'opencode',
      'Live sessions',
    ]);
    expect(items[0]!.getAttribute('aria-checked')).toBe('true');
    await act(async () => click(items[2]!));
    expect(onWorkspaceChange).toHaveBeenCalledWith('workspace:/tmp/qwen-code');
    await renderMenu({
      workspaceValue: 'workspace:/tmp/qwen-code',
      onWorkspaceChange,
    });
    await openMenu();
    expect(menuItem('Workspace')?.textContent).toContain('Qwen Code');
    await openSubmenu('Workspace');
    const selectedItems = radioItems();
    expect(selectedItems[0]!.getAttribute('aria-checked')).toBe('false');
    expect(selectedItems[2]!.getAttribute('aria-checked')).toBe('true');
  });

  // 【補足】kind: 'live' の内部ワークスペースは cwd ではなく「Live sessions」というラベルで表示されること。
  it('labels the internal Live workspace as Live sessions', async () => {
    await renderMenu({ workspaceValue: 'workspace:/tmp/conversations' });
    await openMenu();
    expect(menuItem('Workspace')?.textContent).toContain('Live sessions');
    await openSubmenu('Workspace');
    expect(radioItems()[4]!.getAttribute('aria-checked')).toBe('true');
  });

  // 【補足】ワークスペースフィルタの保存もホスト単位。'invalid' や cwd が空の 'workspace:' は不正値として 'all' に戻ること。
  it('persists workspace filtering per host and ignores invalid values', () => {
    expect(readWorkspaceFilter('a')).toBe('all');
    writeWorkspaceFilter('a', 'standalone');
    writeWorkspaceFilter('b', 'workspace:/tmp/qwen-code');
    expect(readWorkspaceFilter('a')).toBe('standalone');
    expect(readWorkspaceFilter('b')).toBe('workspace:/tmp/qwen-code');
    localStorage.setItem('web-shell:workspace-filter:a', 'invalid');
    expect(readWorkspaceFilter('a')).toBe('all');
    localStorage.setItem('web-shell:workspace-filter:a', 'workspace:');
    expect(readWorkspaceFilter('a')).toBe('all');
  });

  // 【補足】並び順・グループ化が無効（sortEnabled/groupEnabled=false。デーモンが機能を持たない場合など）で
  // サブメニューが非表示でも、「既定に戻す」は 3 種類すべての設定を既定値へ戻すこと
  // （非表示の設定が既定以外のまま残り、ユーザーが戻せなくなるのを防ぐ）。
  it('restores defaults when optional submenus are unavailable', async () => {
    const onChange = vi.fn();
    const onWorkspaceChange = vi.fn();
    const onGroupChange = vi.fn();
    await renderMenu({
      sortEnabled: false,
      groupEnabled: false,
      groupValue: 'activityDate',
      onChange,
      onWorkspaceChange,
      onGroupChange,
    });
    await openMenu();
    expect(menuItem('Sort by')).toBeUndefined();
    expect(menuItem('Group by')).toBeUndefined();
    await act(async () => click(menuItem('Restore defaults')!));
    expect(onWorkspaceChange).toHaveBeenCalledWith('all');
    expect(onChange).toHaveBeenCalledWith('updatedAt');
    expect(onGroupChange).toHaveBeenCalledWith('workspace');
  });

  // 【補足】すべて既定以外の状態から「既定に戻す」を押すと、all / updatedAt / workspace に戻ること。
  it('restores the default workspace filter, grouping, and session sort', async () => {
    const onChange = vi.fn();
    const onWorkspaceChange = vi.fn();
    const onGroupChange = vi.fn();
    await renderMenu({
      value: 'lastUserPromptAt',
      workspaceValue: 'standalone',
      groupValue: 'activityDate',
      onChange,
      onWorkspaceChange,
      onGroupChange,
    });
    await openMenu();
    const restore = menuItem('Restore defaults');
    expect(restore).toBeDefined();
    await act(async () => click(restore!));
    expect(onWorkspaceChange).toHaveBeenCalledWith('all');
    expect(onChange).toHaveBeenCalledWith('updatedAt');
    expect(onGroupChange).toHaveBeenCalledWith('workspace');
  });
});
