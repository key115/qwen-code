// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { dp } from './dialogStyles';
import { DialogShell } from './DialogShell';
import { ThemeProvider } from '../../themeContext';

// 【補足】このファイルの役割: ModelDialog.tsx（/model などのモデル選択ダイアログ）のテスト。
// ModelDialog は App.tsx で DialogShell の子として描画され、mode（main/fast/advisor など）ごとに
// App.tsx の modelHandlers[mode] が onSelect として渡される。ここでは次の観点を検証する:
//   - 「現在のモデル」マーカーと aria-selected が正しく 1 行だけに付くこと
//   - Enter キーで確定されるモデル（ハイライト位置・ACP ルート ID・解決できない設定の扱い）
//   - ダイアログ表示中に現在モデルが変わったときのハイライト追従と、ユーザー操作後の追従停止

// 【補足】act() 前提のテスト環境であることを React に知らせる（act 外の更新に警告を出させる）。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】jsdom は scrollIntoView を実装していないため、ハイライト行へのスクロール処理で落ちないよう空実装を入れる。
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

// ModelDialog only reads `useConnection()`; models/current come in via props here.
// ModelDialog が読むのは `useConnection()` だけ。ここではモデル一覧と現在のモデルは props で渡す。
// 【補足】vi.mock はモジュールを差し替える（ホイスティングされ import より先に評価される）。
// 差し替えを確実に効かせるため、ModelDialog は下で動的 import（await import）している。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => ({}),
}));

const { ModelDialog } = await import('./ModelDialog');

let container: HTMLDivElement | null = null;
let root: Root | null = null;

// 【補足】英語ロケールの I18nProvider でラップして描画するヘルパー。root/container はモジュール変数に保持し、
// afterEach でアンマウントと DOM 除去を行う。
function mount(node: React.ReactNode) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<I18nProvider language="en">{node}</I18nProvider>);
  });
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe('ModelDialog current marker', () => {
  it('marks exactly one row current when two models share an id', () => {
    // Two providers expose the same model id "qwen"; `currentModel` is only an
    // id, so both used to be flagged. Only the first match should be current.
    // 2 つのプロバイダーが同じモデル ID "qwen" を公開している。`currentModel` は ID でしかないため、
    // 以前は両方に「現在」マークが付いていた。最初に一致した行だけが現在扱いになるべきである。
    // 【補足】dp('dialog-current') は dialogStyles のクラス名を解決する関数。そのクラスを持つ行が 1 つだけで、
    // それが 1 番目（テキストに '1.' を含む）であることを確認する。
    const models = [
      { id: 'qwen', authType: 'a', baseUrl: 'https://a' },
      { id: 'qwen', authType: 'b', baseUrl: 'https://b' },
      { id: 'other', authType: 'c' },
    ];
    mount(
      <ModelDialog onSelect={vi.fn()} models={models} currentModelId="qwen" />,
    );

    const options = Array.from(container!.querySelectorAll('[role="option"]'));
    expect(options).toHaveLength(3);
    const currentClass = dp('dialog-current');
    const marked = options.filter((el) => el.className.includes(currentClass));
    expect(marked).toHaveLength(1);
    expect(marked[0].textContent).toContain('1.');
  });

  // 【補足】aria-selected（スクリーンリーダー向けの「選択中」属性）は現在のモデルに結び付くべきで、
  // キーボードで移動するハイライト（roving highlight）に連動してはいけないことを検証する。
  it('binds aria-selected to the current model, not the roving highlight', () => {
    const models = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    mount(
      <ModelDialog onSelect={vi.fn()} models={models} currentModelId="b" />,
    );
    const selected = () =>
      Array.from(container!.querySelectorAll('[aria-selected="true"]'));

    // Only the current model (b) is aria-selected on open.
    // 開いた直後は現在のモデル（b）だけが aria-selected になっている。
    expect(selected()).toHaveLength(1);
    expect(selected()[0].textContent).toContain('b');

    // Moving the keyboard highlight must not change which row is aria-selected.
    // キーボードでハイライトを動かしても、aria-selected の行は変わってはいけない。
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    });
    expect(selected()).toHaveLength(1);
    expect(selected()[0].textContent).toContain('b');
  });
});

// 【補足】Enter キーによる確定（onSelect 呼び出し）の挙動を検証するテスト群。
describe('ModelDialog keyboard confirmation', () => {
  // 【補足】更新（Refresh）ボタンがあっても、初期フォーカスはモデル一覧（role=listbox）に当たり、
  // Enter で更新ではなく現在のモデル確定が走ることを検証する。更新ボタンはアイコンのみ（テキスト空・svg あり）で
  // aria-label で名前を持つことも確認している。expect.soft は失敗してもテストを中断せず続行する検証。
  it('focuses the model list and confirms its selection when refresh is available', () => {
    const onSelect = vi.fn();
    const refresh = vi.fn();
    mount(
      <ThemeProvider value="dark">
        <DialogShell title="Select model" onClose={vi.fn()}>
          <ModelDialog
            models={[{ id: 'a' }, { id: 'b' }]}
            currentModelId="b"
            onSelect={onSelect}
            modelRefresh={{ refresh, refreshing: false }}
          />
        </DialogShell>
      </ThemeProvider>,
    );
    expect.soft(document.activeElement?.getAttribute('role')).toBe('listbox');
    const refreshButton = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh models"]',
    );
    expect(refreshButton).not.toBeNull();
    expect(refreshButton!.textContent).toBe('');
    expect(refreshButton!.querySelector('svg')).not.toBeNull();
    act(() =>
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(onSelect).toHaveBeenCalledWith('b');
    expect(refresh).not.toHaveBeenCalled();
  });

  // 【補足】fast モードで、同じ baseModelId を持つ別エンドポイントのモデル（qwen-route:v1:a / b）がある場合、
  // Enter で確定される ID が baseModelId ではなく正確なルート ID（ACP 側のモデル経路）であることを検証する。
  it('keeps the exact ACP route when confirming a fast model', () => {
    const onSelect = vi.fn();
    const models = [
      { id: 'qwen-route:v1:a', baseModelId: 'shared', label: 'Endpoint A' },
      { id: 'qwen-route:v1:b', baseModelId: 'shared', label: 'Endpoint B' },
    ];
    mount(
      <ModelDialog
        mode="fast"
        onSelect={onSelect}
        models={models}
        currentModelId="qwen-route:v1:b"
      />,
    );
    act(() =>
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })),
    );
    expect(onSelect).toHaveBeenCalledWith('qwen-route:v1:b');
  });

  // 【補足】fast モードの設定値が一覧に存在しないモデル（削除済みエンドポイントを指す 'authType:model\0baseUrl' 形式）の場合、
  // ハイライトなし（initialIndex=-1）となり、Enter しても先頭モデルで上書きしないことを検証する。
  it('does not replace an unresolved fast-model pin on Enter', () => {
    const onSelect = vi.fn();
    mount(
      <ModelDialog
        mode="fast"
        onSelect={onSelect}
        models={[{ id: 'qwen-route:v1:a', baseModelId: 'shared' }]}
        currentModelId={'openai:shared\0https://removed.example/v1'}
      />,
    );
    act(() =>
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })),
    );
    expect(onSelect).not.toHaveBeenCalled();
  });

  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest に相当）。advisor モードで
  // (1) 現在値が一覧に無い、(2) 読み込み中、(3) 読み込みエラー、の各ケースで Enter しても onSelect が呼ばれず、
  // aria-activedescendant（ハイライト行）も無いことを検証する。%j はパラメータを JSON でテスト名に埋め込む。
  it.each([
    { currentModelId: 'removed', models: [{ id: '', name: 'Use main model' }] },
    { currentModelId: 'current', models: [], loading: true },
    {
      currentModelId: 'current',
      models: [],
      error: new Error('Cannot load models'),
    },
  ])(
    'does not reset an advisor selection when it cannot be resolved: %j',
    (props) => {
      const onSelect = vi.fn();
      mount(<ModelDialog mode="advisor" onSelect={onSelect} {...props} />);
      act(() =>
        window.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }),
        ),
      );
      expect(onSelect).not.toHaveBeenCalled();
      expect(
        container!
          .querySelector('[role="listbox"]')
          ?.getAttribute('aria-activedescendant'),
      ).toBeNull();
    },
  );
  it('confirms the highlighted model on Enter', () => {
    const onSelect = vi.fn();
    const models = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    mount(
      <ModelDialog onSelect={onSelect} models={models} currentModelId="b" />,
    );

    // Enter with no navigation confirms the current model's row.
    // 何も移動せずに Enter すると、現在のモデルの行が確定される。
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }),
      );
    });
    expect(onSelect).toHaveBeenCalledWith('b');

    // After arrowing, Enter confirms the newly highlighted row.
    // 矢印キーで移動した後の Enter は、新たにハイライトされた行を確定する。
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true }),
      );
    });
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }),
      );
    });
    expect(onSelect).toHaveBeenLastCalledWith('c');
  });
});

// 【補足】ハイライト（aria-activedescendant が指す行）が現在のモデルに追従する仕組みのテスト群。
// ModelDialog は userNavigatedRef でユーザー操作の有無を記録し、操作前だけ現在モデルに追従する。
describe('ModelDialog highlight follows the current model', () => {
  const models = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const activeDescendant = () =>
    container!
      .querySelector('[role="listbox"]')!
      .getAttribute('aria-activedescendant');

  it('re-syncs the highlight when the current model changes while open', () => {
    mount(
      <ModelDialog onSelect={vi.fn()} models={models} currentModelId="a" />,
    );
    expect(activeDescendant()).toBe('model-opt-0');

    // Another client sharing the session switches the model while the dialog
    // is open: the highlight (and thus detail panel / Enter) must follow.
    // セッションを共有する別クライアントが、ダイアログ表示中にモデルを切り替える。
    // ハイライト（ひいては詳細パネルと Enter の対象）はそれに追従しなければならない。
    // 【補足】同じ root に再 render して currentModelId だけを 'a' → 'c' に変えることで状況を再現している。
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <ModelDialog onSelect={vi.fn()} models={models} currentModelId="c" />
        </I18nProvider>,
      );
    });
    expect(activeDescendant()).toBe('model-opt-2');
  });

  it('stops following once the user has navigated', () => {
    mount(
      <ModelDialog onSelect={vi.fn()} models={models} currentModelId="a" />,
    );

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    });
    expect(activeDescendant()).toBe('model-opt-1');

    // The user owns the highlight now — a current-model change must not steal it.
    // ここからはハイライトはユーザーのもの。現在モデルが変わってもハイライトを奪ってはいけない。
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <ModelDialog onSelect={vi.fn()} models={models} currentModelId="c" />
        </I18nProvider>,
      );
    });
    expect(activeDescendant()).toBe('model-opt-1');
  });
});
