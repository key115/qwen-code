// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import {
  ModelFallbacksDialog,
  type ModelFallbacksDialogProps,
} from './ModelFallbacksDialog';

// 【補足】このファイルの役割: ModelFallbacksDialog.tsx（メインモデルが使えないときに順に試す
// フォールバックモデルを最大 max 個まで選ぶダイアログ）の DOM テスト。App.tsx から描画され、
// onConfirm に選択済み baseId の配列（クリック順）が渡される。ここでは選択順の保持、上限の強制、
// 解除、利用不可になった既存設定の表示、保存済みリストの正規化（trim・重複除去・上限切り詰め）、
// キャンセル、アクセシビリティ（role=group と aria-label）を検証する。

// 【補足】act() 前提の環境であることを React に伝える。globalThis を型アサーションで拡張して代入している。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】描画した root/container を記録し、afterEach でまとめてアンマウントする（splice(0) で配列を空にしつつ取り出す）。
const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

function render(node: ReactNode): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  mounted.push({ root, container });
  return container;
}

// 【補足】4 モデル・上限 3・未選択を既定値として描画するヘルパー。Partial<T> は全プロパティを省略可能にした型で、
// overrides で一部だけ差し替えられる（スプレッド `...overrides` が後勝ちで上書き）。
function renderDialog(overrides: Partial<ModelFallbacksDialogProps> = {}) {
  const props: ModelFallbacksDialogProps = {
    models: [
      { baseId: 'gpt-4o', label: 'GPT-4o' },
      { baseId: 'deepseek-v4', label: 'DeepSeek V4' },
      { baseId: 'qwen3-coder', label: 'Qwen3 Coder' },
      { baseId: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
    ],
    current: [],
    max: 3,
    onConfirm: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
  const container = render(
    <I18nProvider language="en">
      <ModelFallbacksDialog {...props} />
    </I18nProvider>,
  );
  return { container, props };
}

// 【補足】選択肢ボタン（トグルなので aria-pressed を持つ）を表示順に取得する。
function options(container: HTMLElement): HTMLButtonElement[] {
  return Array.from(
    container.querySelectorAll<HTMLButtonElement>('button[aria-pressed]'),
  );
}

function clickConfirm(container: HTMLElement): void {
  const confirm = Array.from(
    container.querySelectorAll<HTMLButtonElement>('button'),
  ).find((b) => b.textContent?.trim() === 'Confirm');
  if (!confirm) throw new Error('Confirm button not found');
  act(() => confirm.click());
}

describe('ModelFallbacksDialog', () => {
  // 【補足】表示順ではなくクリック順で onConfirm に渡ることを検証する（フォールバックは試行順が意味を持つため）。
  it('confirms selected base ids in click order', () => {
    const { container, props } = renderDialog();
    const opts = options(container);
    act(() => opts[1]!.click()); // deepseek-v4 （2 番目の選択肢を先にクリック）
    act(() => opts[0]!.click()); // gpt-4o （次に 1 番目をクリック）
    clickConfirm(container);
    expect(props.onConfirm).toHaveBeenCalledWith(['deepseek-v4', 'gpt-4o']);
  });

  // 【補足】上限（max=3）に達したら残りの選択肢が無効表示になり、クリックしても追加されないことを検証する。
  it('enforces the max selection by disabling further options', () => {
    const { container } = renderDialog({ current: ['gpt-4o', 'deepseek-v4'] });
    const opts = options(container);
    act(() => opts[2]!.click()); // qwen3-coder → now 3 selected （これで 3 つ選択済み）
    const refreshed = options(container);
    // The 4th option (gemini) is not selected and the limit is reached. It uses
    // aria-disabled (not native disabled) so it stays hoverable for the tooltip.
    // 4 番目の選択肢（gemini）は未選択で、上限に達している。ネイティブの disabled ではなく aria-disabled を使うので、
    // ツールチップ（title 属性の「Maximum ...」）を表示するためのホバーが引き続き効く。
    expect(refreshed[3]!.getAttribute('aria-disabled')).toBe('true');
    expect(refreshed[3]!.getAttribute('title')).toContain('Maximum');
    // Clicking an at-limit option is a no-op (toggle guards), so it can't be
    // added beyond the max.
    // 上限に達した選択肢のクリックは何もしない（トグル処理側でガードしている）ので、上限を超えて追加できない。
    // 【補足】aria-disabled はクリック自体を止めないため、コンポーネントのトグル処理でのガードが必須になる。
    act(() => refreshed[3]!.click());
    expect(
      options(container).filter(
        (o) => o.getAttribute('aria-pressed') === 'true',
      ).length,
    ).toBe(3);
  });

  // 【補足】選択済みの選択肢を再クリックすると解除され、空配列で確定されることを検証する。
  it('toggles a selected option off', () => {
    const { container, props } = renderDialog({ current: ['gpt-4o'] });
    const opts = options(container);
    act(() => opts[0]!.click()); // deselect gpt-4o （gpt-4o の選択を解除）
    clickConfirm(container);
    expect(props.onConfirm).toHaveBeenCalledWith([]);
  });

  it('shows an already-configured but now-unavailable fallback so it can be removed', () => {
    const { container } = renderDialog({ current: ['removed-model'] });
    expect(container.textContent).toContain('removed-model');
    // 4 available + 1 extra unavailable = 5 options.
    // 利用可能な 4 つ + 利用不可の追加分 1 つ = 選択肢は 5 つ。
    // 【補足】一覧から消えたモデルが設定に残っていても表示しないと、ユーザーが解除する手段が無くなるため。
    expect(options(container)).toHaveLength(5);
  });

  // 【補足】保存済みリストの正規化を検証する。
  it('normalizes a persisted list that is oversized and has duplicates/blanks', () => {
    // Hand-edited/legacy value: duplicates, whitespace, blanks, and more than
    // max. Confirming without touching anything must write the trimmed, deduped,
    // capped list — not the raw four+ entries.
    // 手編集された値やレガシーな値: 重複・前後の空白・空文字があり、件数も max を超えている。
    // 何も触らずに確定したら、生の 4 件以上ではなく、trim・重複除去・上限切り詰め済みのリストを書き込むべきである。
    const { container, props } = renderDialog({
      current: [' gpt-4o ', 'gpt-4o', '', 'deepseek-v4', 'qwen3-coder'],
    });
    clickConfirm(container);
    expect(props.onConfirm).toHaveBeenCalledWith([
      'gpt-4o',
      'deepseek-v4',
      'qwen3-coder',
    ]);
  });

  it('shows the normalized count immediately on open', () => {
    const { container } = renderDialog({
      current: ['gpt-4o', 'gpt-4o', 'deepseek-v4'],
    });
    // Deduped to 2 of 3, not 3/3.
    // 重複除去されて 3 件中 2 件（2/3）と表示される。3/3 ではない。
    expect(container.textContent).toContain('2/3');
  });

  // 【補足】Cancel では onClose だけが呼ばれ、onConfirm（設定保存）は呼ばれないことを検証する。
  it('invokes onClose when Cancel is clicked', () => {
    const { container, props } = renderDialog();
    const cancel = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.trim() === 'Cancel');
    if (!cancel) throw new Error('Cancel button not found');
    act(() => cancel.click());
    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(props.onConfirm).not.toHaveBeenCalled();
  });

  // 【補足】トグル群が role="group" と aria-label でまとめられ、スクリーンリーダーで名前付きグループとして読まれることを検証する。
  it('groups the toggle options with an accessible name for screen readers', () => {
    const { container } = renderDialog();
    const group = container.querySelector<HTMLDivElement>('[role="group"]');
    expect(group).toBeTruthy();
    expect(group?.getAttribute('aria-label')).toBe('Model Fallbacks');
    // The option buttons live inside the group.
    // 選択肢ボタンはそのグループの内側にある。
    expect(group?.querySelectorAll('button[aria-pressed]').length).toBe(4);
  });
});
