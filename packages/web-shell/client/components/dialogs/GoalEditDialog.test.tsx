// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { ThemeProvider } from '../../themeContext';
import { GoalEditDialog } from './GoalEditDialog';

// 【補足】このファイルの役割: GoalEditDialog.tsx（Goal の目標文 objective を編集するダイアログ）のテスト。
// GoalEditDialog は App.tsx / ChatPane.tsx から使われ、親から渡される objective は「ライブな Goal 状態」なので、
// 編集中にも別クライアントの変更などで props が変わりうる。ここでは主に次を検証する:
//   1. ダイアログが Web Shell のポータルルート（WebShellPortalRootContext）に描画され、保存中はボタンが無効化される
//   2. ユーザーが入力した下書きは、props の objective が変わっても上書きされない
//   3. 未編集（pristine）の間は新しい objective を取り込む
//   4. 保存時には（更新後の objective ではなく）ユーザーの下書きが onSave に渡される

describe('GoalEditDialog', () => {
  let container: HTMLDivElement;
  let portalRoot: HTMLDivElement;
  let root: Root;

  // 【補足】通常の描画先 container とは別に portalRoot を用意する。Radix のダイアログはポータルで
  // portalRoot 側に描画されるため、「container ではなく portalRoot に出ること」を確認できる。
  beforeEach(() => {
    container = document.createElement('div');
    portalRoot = document.createElement('div');
    document.body.append(container, portalRoot);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    portalRoot.remove();
  });

  // 【補足】saving=true のとき: ダイアログが portalRoot 側に描画され（container には無い）、
  // aria-label とテキストエリアの初期値が正しく、全ボタンが disabled（二重保存・途中キャンセル防止）であることを検証する。
  it('mounts in the Web Shell portal and locks actions while saving', () => {
    const onSave = vi.fn();
    const onClose = vi.fn();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <ThemeProvider value="dark">
            <WebShellPortalRootContext.Provider value={portalRoot}>
              <GoalEditDialog
                objective="ship every surface"
                saving
                onSave={onSave}
                onClose={onClose}
              />
            </WebShellPortalRootContext.Provider>
          </ThemeProvider>
        </I18nProvider>,
      );
    });

    expect(container.querySelector('[role="dialog"]')).toBeNull();
    const dialog = portalRoot.querySelector('[role="dialog"]')!;
    expect(dialog.getAttribute('aria-label')).toBe('Edit goal');
    expect(dialog.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe(
      'ship every surface',
    );
    expect(
      Array.from(dialog.querySelectorAll('button')).every(
        (button) => button.disabled,
      ),
    ).toBe(true);
  });

  // 【補足】指定した objective で（再）描画し、テキストエリア要素を返すヘルパー。
  // 同じ root に再度 render すると React は既存コンポーネントを保ったまま props だけ更新するので、
  // 「編集中に親から新しい objective が届く」状況を再現できる。
  const renderDialog = (objective: string, onSave = vi.fn()) => {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <ThemeProvider value="dark">
            <WebShellPortalRootContext.Provider value={portalRoot}>
              <GoalEditDialog
                objective={objective}
                saving={false}
                onSave={onSave}
                onClose={vi.fn()}
              />
            </WebShellPortalRootContext.Provider>
          </ThemeProvider>
        </I18nProvider>,
      );
    });
    return portalRoot.querySelector<HTMLTextAreaElement>(
      '[role="dialog"] textarea',
    )!;
  };

  // 【補足】ユーザー入力を模擬するヘルパー。React は value のセッターを独自に差し替えて変更を追跡しているため、
  // textarea.value = text と直接代入すると onChange が発火しない。そこでプロトタイプ本来のセッターを呼んでから
  // input イベントを発行し、React の onChange を確実に走らせている（制御コンポーネントのテストでよく使う手法）。
  const type = (textarea: HTMLTextAreaElement, text: string) => {
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )!.set!;
      setter.call(textarea, text);
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  it('keeps a typed draft when the Goal objective changes underneath', () => {
    // The parents pass live Goal state, so a concurrent edit from another
    // client (or the refresh a failed save triggers) arrives as a new prop
    // while the user is editing — the textarea holds the only copy.
    // 親は Goal のライブな状態を渡してくるため、別クライアントからの同時編集（あるいは保存失敗時に走る再取得）は、
    // ユーザーが編集している最中に新しい props として届く。そのときテキストエリアの内容が下書きの唯一のコピーである。
    // 【補足】つまり props の変化で下書きを上書きすると入力内容が失われる。それを防げているかを検証する。
    const textarea = renderDialog('ship every surface');
    type(textarea, 'my typed edit');

    renderDialog('concurrent edit from another client');

    expect(
      portalRoot.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')
        ?.value,
    ).toBe('my typed edit');
  });

  // 【補足】逆に、まだ何も入力していない（pristine）なら新しい objective に追従することを検証する。
  // 古い値を表示し続けて保存すると、他クライアントの変更を巻き戻してしまうため。
  it('adopts a Goal objective change while the field is pristine', () => {
    renderDialog('ship every surface');

    renderDialog('concurrent edit from another client');

    expect(
      portalRoot.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')
        ?.value,
    ).toBe('concurrent edit from another client');
  });

  // 【補足】下書き入力後に objective が更新されても、Save ボタンで onSave に渡るのは下書きの方であることを検証する。
  it('saves the typed draft, not the refreshed objective', () => {
    const onSave = vi.fn();
    const textarea = renderDialog('ship every surface', onSave);
    type(textarea, 'my typed edit');
    renderDialog('concurrent edit from another client', onSave);

    const save = Array.from(
      portalRoot.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ).find((button) => button.textContent === 'Save')!;
    act(() => save.click());

    expect(onSave).toHaveBeenCalledWith('my typed edit');
  });
});
