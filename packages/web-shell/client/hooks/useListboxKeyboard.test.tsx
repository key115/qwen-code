// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createRef, type RefObject } from 'react';
import { DialogShell } from '../components/dialogs/DialogShell';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../themeContext';
import { createRoot, type Root } from 'react-dom/client';
import { useListboxKeyboard } from './useListboxKeyboard';

// 【補足】このファイルの役割: useListboxKeyboard.ts（一覧選択型ダイアログの ↑↓/Home/End/Enter/Space
// 操作を共通化するフック）の単体テスト。window へ keydown を dispatch し、コールバック
// （onActiveIndexChange = 強調位置の移動、onConfirm = 確定）が呼ばれるかで判定する。
// 主な観点: 範囲内での移動、フォーカス中の入力欄/ボタンにキーを譲る規則、IME 変換中の無視、
// ダイアログが重なったときに最前面だけが反応すること、scope（Shadow DOM 含む）による反応範囲の限定。

// 【補足】React に「テスト環境なので更新は act() で包まれる」と知らせるフラグ（無いと警告が出る）。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

interface HarnessProps {
  itemCount: number;
  activeIndex: number;
  onActiveIndexChange: (index: number) => void;
  onConfirm: (index: number) => void;
  enabled?: boolean;
  onKeyboardMode?: (value: boolean) => void;
  scope?: RefObject<HTMLElement | null>;
}

// 【補足】フックを呼ぶだけのテスト用コンポーネント。onKeyboardMode で「キーボード操作モード」
// （マウスのホバー強調を抑える状態）の値をテスト側へ通知する。`...props` は残りのプロパティをまとめる分割代入。
function Harness({ onKeyboardMode, ...props }: HarnessProps) {
  const { keyboardMode } = useListboxKeyboard(props);
  onKeyboardMode?.(keyboardMode);
  return null;
}

// 【補足】DialogShell の中に置くための版。フォーカス可能な div を描画し、どのダイアログ内に
// フォーカスがあるかでフックが反応するかを検証できるようにする。
function ScopedHarness({
  name,
  onKeyboardMode,
  ...props
}: HarnessProps & { name: string }) {
  const { keyboardMode } = useListboxKeyboard(props);
  onKeyboardMode?.(keyboardMode);
  return (
    <div data-scope={name} tabIndex={-1}>
      {name}
    </div>
  );
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(props: HarnessProps) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<Harness {...props} />);
  });
}

function mountNode(node: React.ReactNode) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(node);
  });
}

// 【補足】window に keydown イベントを送るヘルパー（フックは window でキー入力を監視している）。
function press(key: string) {
  act(() => {
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key, cancelable: true }),
    );
  });
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe('useListboxKeyboard', () => {
  // 【補足】↓ で次へ、↑ で前へ移動すること（基本動作）。
  it('moves the active index down and up within bounds', () => {
    const onActiveIndexChange = vi.fn();
    mount({
      itemCount: 3,
      activeIndex: 1,
      onActiveIndexChange,
      onConfirm: vi.fn(),
    });

    press('ArrowDown');
    expect(onActiveIndexChange).toHaveBeenLastCalledWith(2);

    press('ArrowUp');
    expect(onActiveIndexChange).toHaveBeenLastCalledWith(0);
  });

  // 【補足】末尾で ↓ を押しても末尾に留まる（先頭へ循環しない）こと。
  it('clamps at the edges', () => {
    const onActiveIndexChange = vi.fn();
    mount({
      itemCount: 3,
      activeIndex: 2,
      onActiveIndexChange,
      onConfirm: vi.fn(),
    });

    press('ArrowDown');
    expect(onActiveIndexChange).toHaveBeenLastCalledWith(2);
  });

  // 【補足】End で末尾、Home で先頭へ移動すること。
  it('jumps to first/last with Home/End', () => {
    const onActiveIndexChange = vi.fn();
    mount({
      itemCount: 5,
      activeIndex: 2,
      onActiveIndexChange,
      onConfirm: vi.fn(),
    });

    press('End');
    expect(onActiveIndexChange).toHaveBeenLastCalledWith(4);
    press('Home');
    expect(onActiveIndexChange).toHaveBeenLastCalledWith(0);
  });

  // 【補足】テキスト入力にフォーカスがある間は Home/End をカーソル（キャレット）移動に譲り、
  // ↑↓ だけは一覧の移動に使う（検索欄付きコンボボックスの一般的な操作感）。
  it('yields Home/End to a focused text input for caret movement', () => {
    const onActiveIndexChange = vi.fn();
    const input = document.createElement('input');
    input.type = 'text';
    document.body.appendChild(input);
    input.focus();
    mount({
      itemCount: 5,
      activeIndex: 2,
      onActiveIndexChange,
      onConfirm: vi.fn(),
    });

    press('Home');
    press('End');
    // The input keeps Home/End for its caret; the list is not moved.
    // 入力欄は Home/End をキャレット移動に使い、一覧は動かない。
    expect(onActiveIndexChange).not.toHaveBeenCalled();
    // Arrows still navigate the list even from within the input (combobox nav).
    // 矢印キーは入力欄の中からでも一覧を移動させる（コンボボックス式のナビゲーション）。
    press('ArrowDown');
    expect(onActiveIndexChange).toHaveBeenLastCalledWith(3);
    input.remove();
  });

  // 【補足】修飾キー付きの矢印（Cmd+↑ や Shift+↑ など）はテキスト操作用なので一覧の移動に使わないこと。
  it('ignores modified arrow keys (e.g. macOS Cmd+↑/↓ text navigation)', () => {
    const onActiveIndexChange = vi.fn();
    mount({
      itemCount: 5,
      activeIndex: 2,
      onActiveIndexChange,
      onConfirm: vi.fn(),
    });

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', metaKey: true }),
      );
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowUp', shiftKey: true }),
      );
    });
    expect(onActiveIndexChange).not.toHaveBeenCalled();
  });

  // 【補足】Enter で現在の強調行を確定すること。
  it('confirms the active index on Enter', () => {
    const onConfirm = vi.fn();
    mount({
      itemCount: 3,
      activeIndex: 1,
      onActiveIndexChange: vi.fn(),
      onConfirm,
    });

    press('Enter');
    expect(onConfirm).toHaveBeenCalledWith(1);
  });

  // 【補足】ボタンにフォーカスがあるときは Enter をボタンの押下に譲り、一覧の確定は行わないこと。
  it('yields Enter to a focused button so it activates instead of confirming', () => {
    const onConfirm = vi.fn();
    const button = document.createElement('button');
    document.body.appendChild(button);
    button.focus();
    mount({
      itemCount: 3,
      activeIndex: 1,
      onActiveIndexChange: vi.fn(),
      onConfirm,
    });

    press('Enter');
    expect(onConfirm).not.toHaveBeenCalled();
    button.remove();
  });

  // 【補足】強調行が無い状態（-1）では確定せず、最初の ↓ で先頭行（0）に着地すること。
  it('does not confirm on Enter when no row is highlighted (activeIndex -1)', () => {
    const onActiveIndexChange = vi.fn();
    const onConfirm = vi.fn();
    mount({
      itemCount: 3,
      activeIndex: -1,
      onActiveIndexChange,
      onConfirm,
    });

    // Searchable dialogs open with no highlight: Enter/Space have nothing to
    // act on.
    // 検索可能なダイアログは強調行なしで開く。そのため Enter/Space には対象がない。
    press('Enter');
    press(' ');
    expect(onConfirm).not.toHaveBeenCalled();

    // The first ArrowDown lands on the first row, not the second.
    // 最初の ArrowDown は 2 行目ではなく 1 行目に着地する。
    press('ArrowDown');
    expect(onActiveIndexChange).toHaveBeenLastCalledWith(0);
  });

  // 【補足】IME 変換中のキー入力（特に変換確定の Enter）で一覧を操作・確定しないこと。
  // 日本語入力で変換を確定しただけで項目が選ばれてしまう事故を防ぐための重要な検証。
  it('ignores keys during IME composition, including the WebKit Enter commit', () => {
    const onActiveIndexChange = vi.fn();
    const onConfirm = vi.fn();
    mount({
      itemCount: 3,
      activeIndex: 1,
      onActiveIndexChange,
      onConfirm,
    });

    // Mid-composition keys (Chrome/Firefox report isComposing) do nothing.
    // 変換途中のキー（Chrome/Firefox は isComposing=true を報告する）は何もしない。
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowDown',
          isComposing: true,
          cancelable: true,
        }),
      );
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          isComposing: true,
          cancelable: true,
        }),
      );
    });
    expect(onActiveIndexChange).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();

    // WebKit fires compositionend BEFORE the committing Enter's keydown, so it
    // arrives with isComposing false — only keyCode 229 marks it as an IME key.
    // WebKit（Safari）は確定の Enter の keydown より「前」に compositionend を発火するため、
    // その keydown は isComposing=false で届く。IME 由来のキーだと分かる手がかりは keyCode 229 だけ。
    // 【補足】keyCode は読み取り専用なので Object.defineProperty で 229 を設定して再現している。
    act(() => {
      const imeEnter = new KeyboardEvent('keydown', {
        key: 'Enter',
        cancelable: true,
      });
      Object.defineProperty(imeEnter, 'keyCode', { value: 229 });
      window.dispatchEvent(imeEnter);
    });
    expect(onConfirm).not.toHaveBeenCalled();

    // A genuine Enter afterwards still confirms.
    // その後の本物の Enter は通常どおり確定する。
    press('Enter');
    expect(onConfirm).toHaveBeenCalledWith(1);
  });

  // 【補足】Space でも Enter と同様に確定すること。
  it('confirms the active row on Space, mirroring Enter', () => {
    const onConfirm = vi.fn();
    mount({
      itemCount: 3,
      activeIndex: 1,
      onActiveIndexChange: vi.fn(),
      onConfirm,
    });

    press(' ');
    expect(onConfirm).toHaveBeenCalledWith(1);
  });

  // 【補足】テキスト入力にフォーカスがあるときの Space は空白の入力として扱い、確定しないこと。
  it('yields Space to a focused text input, where it types a space', () => {
    const onConfirm = vi.fn();
    const input = document.createElement('input');
    input.type = 'text';
    document.body.appendChild(input);
    input.focus();
    mount({
      itemCount: 3,
      activeIndex: 1,
      onActiveIndexChange: vi.fn(),
      onConfirm,
    });

    press(' ');
    expect(onConfirm).not.toHaveBeenCalled();
    input.remove();
  });

  // 【補足】検索欄（role="combobox"）にフォーカスがあっても、強調行があれば Enter で確定すること。
  it('confirms from a focused search combobox once a row is highlighted', () => {
    const onConfirm = vi.fn();
    const input = document.createElement('input');
    input.type = 'text';
    input.setAttribute('role', 'combobox');
    document.body.appendChild(input);
    input.focus();
    mount({
      itemCount: 3,
      activeIndex: 1,
      onActiveIndexChange: vi.fn(),
      onConfirm,
    });

    // Focus never leaves the filter input in searchable dialogs, so Enter
    // from it must confirm the visibly highlighted row.
    // 検索可能なダイアログではフォーカスが絞り込み入力欄から離れないので、そこでの Enter は
    // 画面上で強調されている行を確定しなければならない。
    press('Enter');
    expect(onConfirm).toHaveBeenCalledWith(1);
    input.remove();
  });

  // 【補足】項目が 0 件のときは移動も確定もしないこと。
  // 【注意: 実装との差異】テスト名は「disabled or empty」だが、ここでは enabled: true で空の場合だけを
  // 検証している。無効化（enabled: false）の場合は次のテストで検証している。
  it('does nothing when disabled or empty', () => {
    const onActiveIndexChange = vi.fn();
    const onConfirm = vi.fn();
    mount({
      itemCount: 0,
      activeIndex: 0,
      onActiveIndexChange,
      onConfirm,
      enabled: true,
    });

    press('ArrowDown');
    press('Enter');
    expect(onActiveIndexChange).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  // 【補足】enabled: false のときはキーに反応しないこと（アンマウントせずに一時停止できる）。
  it('does nothing when disabled', () => {
    const onActiveIndexChange = vi.fn();
    const onConfirm = vi.fn();
    mount({
      itemCount: 3,
      activeIndex: 1,
      onActiveIndexChange,
      onConfirm,
      enabled: false,
    });

    press('ArrowDown');
    press('Enter');
    expect(onActiveIndexChange).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  // 【補足】矢印キーで「キーボード操作モード」に入り、実際にマウスを動かすと解除されること。
  // キーボード操作中に、たまたまカーソル下にある行のホバー強調と競合しないようにするための状態。
  it('enters keyboard mode on arrow nav and exits on real mouse movement', () => {
    let mode = false;
    mount({
      itemCount: 3,
      activeIndex: 0,
      onActiveIndexChange: vi.fn(),
      onConfirm: vi.fn(),
      onKeyboardMode: (value) => {
        mode = value;
      },
    });

    expect(mode).toBe(false);

    press('ArrowDown');
    expect(mode).toBe(true);

    act(() => {
      window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    });
    expect(mode).toBe(false);
  });

  // 【補足】DialogShell が 2 つ重なったとき、最前面（後から開いた Top）だけがキーに反応し、
  // 背面のダイアログの一覧は動かないこと。
  it('only the active scope handles keys when two scoped hooks are mounted', () => {
    const onBottomMove = vi.fn();
    const onTopMove = vi.fn();

    mountNode(
      <I18nProvider language="en">
        <ThemeProvider value="dark">
          <DialogShell title="Bottom" onClose={vi.fn()}>
            <ScopedHarness
              name="bottom"
              itemCount={3}
              activeIndex={0}
              onActiveIndexChange={onBottomMove}
              onConfirm={vi.fn()}
            />
          </DialogShell>
          <DialogShell title="Top" onClose={vi.fn()}>
            <ScopedHarness
              name="top"
              itemCount={3}
              activeIndex={0}
              onActiveIndexChange={onTopMove}
              onConfirm={vi.fn()}
            />
          </DialogShell>
        </ThemeProvider>
      </I18nProvider>,
    );

    // The top shell auto-focuses its content; only it should react.
    // 最前面の DialogShell は中身に自動でフォーカスするので、反応するのはそれだけであるべき。
    press('ArrowDown');
    expect(onTopMove).toHaveBeenCalledWith(1);
    expect(onBottomMove).not.toHaveBeenCalled();
  });

  // 【補足】scope を指定した場合、フォーカスがその要素の外にある間はキーに反応せず、
  // 内側にフォーカスが移ると反応すること（DialogShell 以外のダイアログが重なったときの対策）。
  it('ignores list keys while focus is outside an optional scope', () => {
    const scopeRef = createRef<HTMLDivElement>();
    const onActiveIndexChange = vi.fn();
    const onConfirm = vi.fn();
    function ScopedList() {
      useListboxKeyboard({
        itemCount: 3,
        activeIndex: 0,
        onActiveIndexChange,
        onConfirm,
        scope: scopeRef,
      });
      return (
        <div ref={scopeRef}>
          <input aria-label="inside scope" />
        </div>
      );
    }

    const outside = document.createElement('input');
    document.body.appendChild(outside);
    outside.focus();
    mountNode(<ScopedList />);

    press('Enter');
    press('ArrowDown');
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onActiveIndexChange).not.toHaveBeenCalled();

    act(() => {
      scopeRef.current!.querySelector('input')!.focus();
    });
    press('Enter');
    expect(onConfirm).toHaveBeenCalledWith(0);
    outside.remove();
  });

  // 【補足】Shadow DOM（Web Shell を他ページに埋め込むときに使う隔離された DOM）内では
  // document.activeElement がホスト要素を指してしまうため、shadowRoot.activeElement まで辿って
  // 本当のフォーカス先を判定できていることを確認。入力欄・ボタンにキーを譲る規則も Shadow DOM 内で働くこと。
  it('resolves the active element through a shadow root for scoped dialogs', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const panel = document.createElement('div');
    const inside = document.createElement('input');
    panel.appendChild(inside);
    shadow.appendChild(panel);
    inside.focus();
    // `document.activeElement` retargets to the host, not the panel's input.
    // `document.activeElement` はパネル内の input ではなく、ホスト要素に付け替えられる（retarget）。
    expect(document.activeElement).toBe(host);

    const onActiveIndexChange = vi.fn();
    const onConfirm = vi.fn();
    mount({
      itemCount: 3,
      activeIndex: 0,
      onActiveIndexChange,
      onConfirm,
      scope: { current: panel },
    });

    press('ArrowDown');
    expect(onActiveIndexChange).toHaveBeenLastCalledWith(1);

    // The shadow-root input keeps text-field keys: Home/End move the caret and
    // Space types a space instead of confirming the row.
    // Shadow root 内の入力欄はテキスト欄用のキーを保持する: Home/End はキャレットを動かし、
    // Space は行を確定せずに空白を入力する。
    press('Home');
    press('End');
    press(' ');
    expect(onActiveIndexChange).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();

    // A focused control inside the shadow root keeps its own Enter/Space.
    // Shadow root 内でフォーカスされた操作部品（ボタン等）は、自身の Enter/Space を保持する。
    const action = document.createElement('button');
    panel.appendChild(action);
    action.focus();
    press('Enter');
    press(' ');
    expect(onConfirm).not.toHaveBeenCalled();

    inside.focus();
    press('Enter');
    expect(onConfirm).toHaveBeenCalledWith(0);
    host.remove();
  });

  // 【補足】Shadow DOM 内の入力欄からフォーカスが外れて body に落ちた場合でも、一覧のキー操作が
  // 効き続けること（フォーカス喪失で操作不能になるのを防ぐ）。
  it('keeps shadow-root scoped keys active when focus drops to the document body', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const panel = document.createElement('div');
    const inside = document.createElement('input');
    panel.appendChild(inside);
    shadow.appendChild(panel);
    inside.focus();
    expect(document.activeElement).toBe(host);

    const onActiveIndexChange = vi.fn();
    mount({
      itemCount: 3,
      activeIndex: 0,
      onActiveIndexChange,
      onConfirm: vi.fn(),
      scope: { current: panel },
    });

    act(() => inside.blur());
    // The shadow root has no active element while the document reports body.
    // Shadow root にはアクティブ要素が無く、document 側は body を報告している状態。
    expect(shadow.activeElement).toBeNull();
    expect(document.activeElement).toBe(document.body);

    press('ArrowDown');
    expect(onActiveIndexChange).toHaveBeenLastCalledWith(1);
    host.remove();
  });

  // 【補足】通常の DOM の scope でも、フォーカスが body に落ちた場合はキー操作が効き続けること。
  it('keeps scoped keys active when focus drops to the document body', () => {
    const scopeRef = createRef<HTMLDivElement>();
    const onActiveIndexChange = vi.fn();
    function ScopedList() {
      useListboxKeyboard({
        itemCount: 3,
        activeIndex: 0,
        onActiveIndexChange,
        onConfirm: vi.fn(),
        scope: scopeRef,
      });
      return (
        <div ref={scopeRef}>
          <input aria-label="inside scope" />
        </div>
      );
    }

    mountNode(<ScopedList />);
    act(() => {
      scopeRef.current!.querySelector('input')!.focus();
      (document.activeElement as HTMLElement).blur();
    });
    expect(document.activeElement).toBe(document.body);

    press('ArrowDown');
    expect(onActiveIndexChange).toHaveBeenLastCalledWith(1);
  });
});
