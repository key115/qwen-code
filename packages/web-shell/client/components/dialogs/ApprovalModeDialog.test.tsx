// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';

// 【補足】このファイルの役割: ApprovalModeDialog（ツール実行の承認モード
// default / auto-edit / auto / yolo などを選ぶダイアログ）のテスト。
// キーボード操作（ArrowUp/Down・Enter）によるハイライト移動と確定、aria 属性、
// そして「ダイアログを開いたまま currentMode や availableModes が外部から変わった」
// 場合にハイライトがどう追従するか（ユーザー操作前は追従、操作後は維持、
// 対象行が消えたら現在モードに再アンカー）を重点的に検証する。
// 同じセッションを複数クライアント（ブラウザタブ等）で共有するため、
// 開いている最中にモードや許可リストが変わり得る、というのがこれらの検証の背景。
// 【補足】Object.assign で IS_REACT_ACT_ENVIRONMENT を立て、act() 警告を抑える。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】jsdom は scrollIntoView を実装していないため空関数で補う（ハイライト行のスクロールで呼ばれる）。
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

// 【補足】トップレベル await による動的 import。上のグローバル設定（polyfill）を済ませてから
// コンポーネントのモジュールを読み込むための順序制御。
const { ApprovalModeDialog } = await import('./ApprovalModeDialog');

let container: HTMLDivElement | null = null;
let root: Root | null = null;

// 【補足】mount: I18nProvider（英語）で包んで描画する。rerender: 同じ root にプロップを変えて
// 再描画し、「開いたままプロップが変わる」状況を再現する。press: window に keydown を送る
// （ダイアログはグローバルなキーボードハンドラでキーを受ける）。
function mount(node: React.ReactNode) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<I18nProvider language="en">{node}</I18nProvider>);
  });
}

function rerender(node: React.ReactNode) {
  act(() => {
    root!.render(<I18nProvider language="en">{node}</I18nProvider>);
  });
}

function press(key: string) {
  act(() => {
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
    );
  });
}

// 【補足】listbox の aria-activedescendant（キーボードで現在ハイライト中の option の id）を取得する。
// ハイライト位置の検証はすべてこの値で行う。
const activeDescendant = () =>
  container!
    .querySelector('[role="listbox"]')!
    .getAttribute('aria-activedescendant');

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe('ApprovalModeDialog', () => {
  // 【補足】選択肢に Plan モードが含まれず（Plan は別 UI で扱う【推測】）、Auto（分類器による承認）が含まれることを確認。
  it('offers execution permissions without Plan, including Auto', () => {
    mount(<ApprovalModeDialog currentMode="default" onSelect={vi.fn()} />);
    expect(container!.querySelector('[data-mode-id="plan"]')).toBeNull();
    expect(
      container!.querySelector('[data-mode-id="auto"]')?.textContent,
    ).toContain('Classifier Approval (auto)');
  });

  // 【補足】開いた直後のハイライトが現在モード（index 0）にあり、ArrowDown→Enter で次のモードが選ばれることを確認。
  it('opens with the highlight on the current mode and confirms on Enter', () => {
    const onSelect = vi.fn();
    mount(
      <ApprovalModeDialog
        currentMode="default"
        onSelect={onSelect}
        availableModes={['default', 'auto', 'yolo']}
      />,
    );

    expect(activeDescendant()).toBe('mode-opt-0');

    press('ArrowDown');
    expect(activeDescendant()).toBe('mode-opt-1');
    press('Enter');
    expect(onSelect).toHaveBeenCalledWith('auto');
  });

  // 【補足】aria-selected は「現在のモード」を表し、キー操作で動くハイライト（roving highlight）とは別物であることを確認。
  // 支援技術に「どれが現在値か」を正しく伝えるため。
  it('binds aria-selected to the current mode, not the roving highlight', () => {
    mount(<ApprovalModeDialog currentMode="default" onSelect={vi.fn()} />);
    const selected = () =>
      Array.from(container!.querySelectorAll('[aria-selected="true"]'));

    expect(selected()).toHaveLength(1);
    expect(selected()[0].id).toBe('mode-opt-0');

    press('ArrowDown');
    expect(selected()).toHaveLength(1);
    expect(selected()[0].id).toBe('mode-opt-0');
  });

  // 【補足】ユーザーがまだ操作していない間は、外部からの currentMode 変更にハイライトが追従することを確認。
  it('re-syncs the highlight when the current mode changes while open', () => {
    mount(
      <ApprovalModeDialog
        currentMode="default"
        onSelect={vi.fn()}
        availableModes={['default', 'auto', 'yolo']}
      />,
    );
    expect(activeDescendant()).toBe('mode-opt-0');

    // Another client sharing the session flips approval mode while the dialog
    // is open: the highlight (and Enter's target) must follow.
    // 日本語
    // 同じセッションを共有する別のクライアントが、ダイアログを開いている間に承認モードを切り替えた場合:
    // ハイライト（と Enter の確定対象）はそれに追従しなければならない。
    rerender(
      <ApprovalModeDialog
        currentMode="yolo"
        onSelect={vi.fn()}
        availableModes={['default', 'auto', 'yolo']}
      />,
    );
    expect(activeDescendant()).toBe('mode-opt-2');
  });

  // 【補足】ユーザーが一度でもキー操作した後は、外部の currentMode 変更でハイライトが奪われないことを確認。
  it('stops following once the user has navigated', () => {
    mount(<ApprovalModeDialog currentMode="default" onSelect={vi.fn()} />);

    press('ArrowDown');
    expect(activeDescendant()).toBe('mode-opt-1');

    // The user owns the highlight now — a mode change must not steal it.
    // ここからはユーザーがハイライトの主導権を持つ — モード変更でそれを奪ってはならない。
    rerender(<ApprovalModeDialog currentMode="yolo" onSelect={vi.fn()} />);
    expect(activeDescendant()).toBe('mode-opt-1');
  });

  // 【補足】availableModes を渡すと、その選択肢だけが描画され、キー操作もその範囲で動くことを確認。
  // currentMode（yolo）がリストに無い場合、ハイライトは先頭（default）に置かれる。
  it('uses the supplied choices for rendering and keyboard confirmation', () => {
    const onSelect = vi.fn();
    mount(
      <ApprovalModeDialog
        currentMode="yolo"
        availableModes={['default', 'auto']}
        onSelect={onSelect}
      />,
    );
    expect(
      Array.from(container!.querySelectorAll('[data-mode-id]')).map((el) =>
        el.getAttribute('data-mode-id'),
      ),
    ).toEqual(['default', 'auto']);
    press('Enter');
    expect(onSelect).toHaveBeenCalledWith('default');
    press('ArrowDown');
    press('Enter');
    expect(onSelect).toHaveBeenLastCalledWith('auto');
  });

  // 【補足】同じ長さのまま中身が入れ替わり、ハイライト中の行がリストから消えたケース。
  it('re-anchors the highlight when a same-length swap replaces the highlighted row', () => {
    const onSelect = vi.fn();
    mount(
      <ApprovalModeDialog
        currentMode="default"
        availableModes={['default', 'auto']}
        onSelect={onSelect}
      />,
    );
    press('ArrowDown');
    expect(activeDescendant()).toBe('mode-opt-1');
    rerender(
      <ApprovalModeDialog
        currentMode="default"
        availableModes={['default', 'yolo']}
        onSelect={onSelect}
      />,
    );
    // The highlighted row left the list: the highlight re-anchors to the
    // current mode instead of sitting on a row the user never chose.
    // 日本語
    // ハイライトしていた行がリストから消えた: ユーザーが選んでいない行に留まるのではなく、
    // 現在のモードへハイライトを再アンカー（re-anchor）する。
    expect(activeDescendant()).toBe('mode-opt-0');
    press('Enter');
    expect(onSelect).toHaveBeenCalledWith('default');
    expect(onSelect).not.toHaveBeenCalledWith('yolo');
  });

  // 【補足】並べ替えでハイライト中の行（auto）が残る場合は、index ではなくその行自体に追従することを確認。
  it('follows the highlighted row when a swap keeps it', () => {
    const onSelect = vi.fn();
    mount(
      <ApprovalModeDialog
        currentMode="default"
        availableModes={['default', 'auto']}
        onSelect={onSelect}
      />,
    );
    press('ArrowDown');
    expect(activeDescendant()).toBe('mode-opt-1');
    rerender(
      <ApprovalModeDialog
        currentMode="default"
        availableModes={['auto', 'default']}
        onSelect={onSelect}
      />,
    );
    expect(activeDescendant()).toBe('mode-opt-0');
    press('Enter');
    expect(onSelect).toHaveBeenCalledWith('auto');
  });

  // 【補足】開いたままリストが縮む・空になる・再び増えるケース。index が範囲外にならず（clamp）、
  // 空リストでは Enter が何もしないこと、増えても縮む前の index が復活しないことを確認する。
  it('keeps keyboard confirmation valid when an open list shrinks', () => {
    const onSelect = vi.fn();
    mount(<ApprovalModeDialog currentMode="yolo" onSelect={onSelect} />);
    press('ArrowUp');
    rerender(
      <ApprovalModeDialog
        currentMode="yolo"
        availableModes={['default']}
        onSelect={onSelect}
      />,
    );
    expect(activeDescendant()).toBe('mode-opt-0');
    press('Enter');
    expect(onSelect).toHaveBeenCalledWith('default');
    rerender(
      <ApprovalModeDialog
        currentMode="yolo"
        availableModes={[]}
        onSelect={onSelect}
      />,
    );
    onSelect.mockClear();
    press('Enter');
    expect(onSelect).not.toHaveBeenCalled();
    expect(activeDescendant()).toBeNull();
    // A later grow must not resurrect the pre-shrink index: the highlight stays
    // on the clamped row and Enter commits what is highlighted.
    // 日本語
    // 後からリストが増えても、縮む前の index を復活させてはならない: ハイライトは
    // clamp された行に留まり、Enter はハイライト中の行を確定する。
    rerender(
      <ApprovalModeDialog
        currentMode="yolo"
        availableModes={['default', 'auto', 'yolo']}
        onSelect={onSelect}
      />,
    );
    expect(activeDescendant()).toBe('mode-opt-0');
    press('Enter');
    expect(onSelect).toHaveBeenLastCalledWith('default');
  });

  // 【補足】開いたまま許可リストが広がっても、ハイライトは現在モード（yolo）に留まることを確認。
  it('keeps the highlight on the current mode when the list widens while open', () => {
    const onSelect = vi.fn();
    mount(
      <ApprovalModeDialog
        currentMode="yolo"
        availableModes={['default', 'yolo']}
        onSelect={onSelect}
      />,
    );
    expect(activeDescendant()).toBe('mode-opt-1');
    // The operator widens the allowlist while the dialog is open. Both
    // effects fire in one commit, and Enter — normally a no-op re-commit of
    // the current mode — must not land on a row the user never chose.
    // 日本語
    // 運用者（operator）がダイアログを開いている間に許可リスト（allowlist）を広げる。
    // 両方の effect が 1 回のコミットで発火し、Enter（通常は現在モードを再確定するだけの
    // 無害な操作）が、ユーザーが選んでいない行に着地してはならない。
    rerender(
      <ApprovalModeDialog
        currentMode="yolo"
        availableModes={['default', 'auto', 'yolo']}
        onSelect={onSelect}
      />,
    );
    expect(activeDescendant()).toBe('mode-opt-2');
    press('Enter');
    expect(onSelect).toHaveBeenCalledWith('yolo');
    expect(onSelect).not.toHaveBeenCalledWith('default');
  });

  // 【補足】現在モードが旧リストに無い値へ変わり、新リストで旧ハイライトと同じ index に別の行が来るケース。
  it('follows the current mode onto a row that arrives with a later list', () => {
    const onSelect = vi.fn();
    mount(
      <ApprovalModeDialog
        currentMode="auto"
        availableModes={['default', 'auto']}
        onSelect={onSelect}
      />,
    );
    expect(activeDescendant()).toBe('mode-opt-1');
    // The session's mode changed to one the old list lacked; the arriving
    // list carries it at the index the old highlight held, and the highlight
    // must land on the current mode — not on the row inheriting the index.
    // 日本語
    // セッションのモードが旧リストに無いものへ変わった。新しく届いたリストではそれが旧ハイライトと
    // 同じ index にあり、ハイライトは「その index を引き継いだ行」ではなく現在のモードに着地しなければならない。
    rerender(
      <ApprovalModeDialog
        currentMode="auto-edit"
        availableModes={['default', 'auto-edit', 'auto', 'yolo']}
        onSelect={onSelect}
      />,
    );
    expect(activeDescendant()).toBe('mode-opt-1');
    press('Enter');
    expect(onSelect).toHaveBeenCalledWith('auto-edit');
    expect(onSelect).not.toHaveBeenCalledWith('auto');
  });
});
