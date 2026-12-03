// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { dp } from './dialogStyles';

// 【補足】このファイルの役割: ResumeDialog.tsx（/resume 相当。過去/他のセッションを選んで再開するダイアログ）のテスト。
// App.tsx で DialogShell の子として描画され、onSelect(sessionId) でセッション切り替え、onClose でダイアログを閉じる。
// 誤操作でセッションが切り替わらないよう、開いた直後はハイライトなしで Enter が無効であること、
// 矢印キーで選んだ行が Enter で再開されること、フィルター編集でハイライトがリセットされること、
// PR 番号で検索できることを検証する。useScopedSessions と useConnection はモックに差し替えている。

// 【補足】act() 前提の環境であることを React に伝える。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】jsdom に無い scrollIntoView を空実装で補う。
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

// 【補足】モックの useScopedSessions が返すセッション一覧（'me' は現在のセッション）。
// テストで差し替えるため let で宣言し、afterEach で initialSessions のコピーに戻す。
let sessions = [
  {
    sessionId: 'alpha-id',
    displayName: 'Alpha',
    clientCount: 1,
    updatedAt: '2026-01-01T00:00:00Z',
  },
  {
    sessionId: 'beta-id',
    displayName: 'Beta',
    clientCount: 1,
    updatedAt: '2026-01-01T00:00:00Z',
  },
  {
    sessionId: 'me',
    displayName: 'Current Session',
    clientCount: 1,
    updatedAt: '2026-01-01T00:00:00Z',
  },
];
const initialSessions = sessions.slice();
let scopedSessionsOptions: unknown;

// 【補足】vi.mock は import より先に適用される（巻き上げ）。ResumeDialog はモック適用後に動的 import で読み込む。
// useScopedSessions のモックは受け取ったオプションを scopedSessionsOptions に記録し、固定の一覧を返す。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => ({ sessionId: 'me' }),
}));

vi.mock('../../hooks/useScopedSessions', () => ({
  useScopedSessions: (_workspaceCwd: unknown, options: unknown) => {
    scopedSessionsOptions = options;
    return {
      sessions,
      loading: false,
      error: undefined,
    };
  },
}));

const { ResumeDialog } = await import('./ResumeDialog');

let container: HTMLDivElement | null = null;
let root: Root | null = null;
// 【補足】ReturnType<typeof vi.fn> は「vi.fn() の戻り値の型」を取り出すユーティリティ型。mount() ごとに新しいモックを作る。
let onSelect: ReturnType<typeof vi.fn>;
let onClose: ReturnType<typeof vi.fn>;

function mount() {
  onSelect = vi.fn();
  onClose = vi.fn();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <ResumeDialog onSelect={onSelect} onClose={onClose} />
      </I18nProvider>,
    );
  });
}

function rows(): HTMLElement[] {
  return Array.from(container!.querySelectorAll('[role="option"]'));
}

// 【補足】window に keydown を送るヘルパー。ダイアログのキーボード操作（useListboxKeyboard）は window で受けている。
function press(key: string) {
  act(() => {
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
    );
  });
}

// React installs a value tracker on the input, so set the value through the
// prototype's native setter for React's onChange to observe the change.
// React は input に値の追跡機構（value tracker）を仕込むため、React の onChange に変更を検知させるには
// プロトタイプ本来のネイティブなセッター経由で値を設定する必要がある。
const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
  window.HTMLInputElement.prototype,
  'value',
)!.set!;

function typeFilter(value: string) {
  act(() => {
    const el = container!.querySelector('input')!;
    nativeInputValueSetter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

// 【補足】行がハイライト（'selected' クラス）されているかを判定する。
const isCursor = (el: HTMLElement) => el.className.includes(dp('selected'));

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  sessions = initialSessions.slice();
});

describe('ResumeDialog', () => {
  // 【補足】開いた直後はハイライトなしで、Enter しても onSelect/onClose が呼ばれないことを検証する。
  // useScopedSessions へのオプション（自動読み込み、キャッシュが 1 秒以上古ければ再取得）も確認する。
  it('opens with no highlight; Enter does not switch sessions', () => {
    mount();

    expect(scopedSessionsOptions).toEqual({
      autoLoad: true,
      maxAgeMs: 1_000,
    });
    expect(rows()).toHaveLength(3);
    expect(rows().some(isCursor)).toBe(false);

    // A reflexive Enter in the search box must not resume anything.
    // 検索ボックスで反射的に押された Enter で、何かを再開してしまってはいけない。
    press('Enter');
    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('resumes the highlighted session on Enter after arrow navigation', () => {
    mount();

    // First ArrowDown lands on row 0; a second moves to row 1.
    // 1 回目の ArrowDown で 0 行目、2 回目で 1 行目に移る。
    // 【補足】その状態で Enter すると 1 行目（beta-id）で onSelect が呼ばれ、ダイアログも閉じる。
    press('ArrowDown');
    expect(isCursor(rows()[0])).toBe(true);
    press('ArrowDown');
    expect(isCursor(rows()[1])).toBe(true);

    press('Enter');
    expect(onSelect).toHaveBeenCalledWith('beta-id');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('resets the highlight on filter edits and confirms within the filtered list', () => {
    mount();

    // Navigate first, then type: editing the filter must clear the highlight
    // so Enter cannot confirm a row the user did not visibly re-pick.
    // 先に移動してから入力する: フィルターを編集したらハイライトを解除しなければならない。
    // そうしないと、ユーザーが改めて目で見て選び直していない行を Enter で確定できてしまう。
    press('ArrowDown');
    expect(isCursor(rows()[0])).toBe(true);

    typeFilter('beta');
    expect(rows()).toHaveLength(1);
    expect(rows().some(isCursor)).toBe(false);

    press('Enter');
    expect(onSelect).not.toHaveBeenCalled();

    // Re-navigating confirms the correct session from the filtered list.
    // 再度移動すれば、絞り込み後の一覧から正しいセッションが確定される。
    press('ArrowDown');
    expect(isCursor(rows()[0])).toBe(true);
    press('Enter');
    expect(onSelect).toHaveBeenCalledWith('beta-id');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】セッションに紐付いた PR 番号を '#9517' の形でフィルターに入力すると該当セッションだけが残り、
  // 一致しない番号では 0 件になることを検証する。
  it('matches a session by its bound PR number in the filter', () => {
    sessions = [
      {
        sessionId: 'pr-id',
        displayName: 'Fix CI',
        clientCount: 1,
        updatedAt: '2026-01-01T00:00:00Z',
        prs: [{ number: 9517, url: 'https://github.com/o/r/pull/9517' }],
      },
      {
        sessionId: 'other',
        displayName: 'Unrelated',
        clientCount: 1,
        updatedAt: '2026-01-01T00:00:00Z',
      },
    ];
    mount();

    typeFilter('#9517');
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain('Fix CI');

    typeFilter('#9999');
    expect(rows()).toHaveLength(0);
  });
});
