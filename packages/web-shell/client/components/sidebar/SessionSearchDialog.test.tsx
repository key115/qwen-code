/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, useState, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { isEditableTarget } from '../../utils/dom';
import { DialogShell } from '../dialogs/DialogShell';
import { SessionSearchDialog } from './SessionSearchDialog';
import { useSessionSearch } from './use-session-search';

// 【補足】このファイルの役割: SessionSearchDialog.tsx（サイドバーのコマンドパレット風「セッション検索」ダイアログ）のテスト。
// 実際の検索処理（use-session-search.ts の useSessionSearch）はモックに置き換え、
// ダイアログ側の責務 = 表示・キーボード操作・フォーカス管理・IME 対応・空状態/エラー表示 を検証する。
// 呼び出し元は WebShellSidebar.tsx。describe を使わずトップレベルに it を並べている。

// 【補足】検索フックをモック関数に差し替える。各テストは beforeEach で用意した search オブジェクトを返させ、
// 必要に応じて entries / loading / failed を書き換えて表示の変化を確認する。
vi.mock('./use-session-search', () => ({ useSessionSearch: vi.fn() }));

// 【補足】React に act() を使うテスト環境であることを知らせるフラグ。
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】ComponentProps<typeof X> は、コンポーネント X の props 型を取り出す TypeScript のユーティリティ型。
type Props = ComponentProps<typeof SessionSearchDialog>;
let root: Root;
let container: HTMLDivElement;
let portal: HTMLDivElement;
let trigger: HTMLButtonElement;
let props: Props;
let search: ReturnType<typeof useSessionSearch>;
// 【補足】デーモンクライアントのダミー。中身は使わず、「フックに client がそのまま渡るか」の同一性確認だけに使う。
const fakeClient = {} as NonNullable<Props['client']>;

// 【補足】テスト用の親コンポーネント。実アプリと同じく onClose でダイアログを消す（open=false）ようにし、
// 閉じた後のフォーカス復帰などを検証できるようにする。ポータル先は portal 要素に差し替えている。
function Host({ options }: { options: Props }) {
  const [open, setOpen] = useState(true);
  return (
    <I18nProvider language="en">
      <WebShellPortalRootContext.Provider value={portal}>
        {open && (
          <SessionSearchDialog
            {...options}
            onClose={() => {
              options.onClose();
              setOpen(false);
            }}
          />
        )}
      </WebShellPortalRootContext.Provider>
    </I18nProvider>
  );
}

async function render(overrides: Partial<Props> = {}) {
  await act(async () =>
    root.render(<Host options={{ ...props, ...overrides }} />),
  );
}

function input() {
  return portal.querySelector<HTMLInputElement>('input')!;
}

// 【補足】入力欄に keydown を送り、送ったイベントを返すヘルパー。戻り値の defaultPrevented を見れば、
// コンポーネントがそのキーを「自分で処理した（preventDefault した）」かどうか分かる。
async function key(key: string, options: KeyboardEventInit = {}) {
  let dispatched!: KeyboardEvent;
  await act(async () => {
    dispatched = new KeyboardEvent('keydown', {
      key,
      bubbles: true,
      cancelable: true,
      ...options,
    });
    input().dispatchEvent(dispatched);
  });
  return dispatched;
}

// 【補足】入力欄に文字列を入れるヘルパー。React が変更を検知できるよう value のセッターを直接呼んで input イベントを送る。
async function type(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input(), value);
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
}

// 【補足】各テストの前準備:
// - 検索ボタン役の trigger を作ってフォーカスしておく（ダイアログを閉じたらここへフォーカスが戻るはず）
// - 検索結果は sessionId が同じ 'same' の 2 件（ワークスペースだけ違う）。ID が衝突しても正しく区別できるかを試すため
// - props は既定値を用意し、各テストで render(overrides) により一部だけ上書きする
beforeEach(() => {
  container = document.createElement('div');
  portal = document.createElement('div');
  trigger = document.createElement('button');
  trigger.textContent = 'Search';
  document.body.append(container, portal, trigger);
  trigger.focus();
  root = createRoot(container);
  search = {
    entries: [
      {
        session: { sessionId: 'same', displayName: 'First chat' },
        workspaceCwd: '/a',
      },
      {
        session: { sessionId: 'same', displayName: 'Second chat' },
        workspaceCwd: '/b',
      },
    ],
    loading: false,
    failed: false,
    retry: vi.fn(),
  };
  vi.mocked(useSessionSearch).mockImplementation(() => search);
  props = {
    client: undefined,
    initialSessions: [],
    workspaces: [
      { cwd: '/a', displayName: 'Alpha' },
      { cwd: '/b', displayName: 'Beta' },
    ],
    includeStandalone: false,
    organizationEnabled: true,
    qualified: true,
    catalogKey: '',
    onClose: vi.fn(),
    onSelect: vi.fn(),
    onQueryChange: vi.fn(),
    restoreFocus: trigger,
  };
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  portal.remove();
  trigger.remove();
  vi.clearAllMocks();
});

// 【補足】開いた直後に入力欄へフォーカスが当たること、ダイアログが通常のコンテナではなくポータル内に描画されること、
// client がフックへ渡ること、aria-activedescendant（スクリーンリーダー向けの「現在選択中の候補」）が先頭行を指すことを確認する。
it('focuses the real input through its ref and renders in the scoped portal', async () => {
  await render({ client: fakeClient });
  expect(vi.mocked(useSessionSearch).mock.lastCall?.[0].client).toBe(
    fakeClient,
  );
  expect(document.activeElement).toBe(input());
  expect(portal.querySelector('[role="dialog"]')).not.toBeNull();
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  expect(input().getAttribute('aria-activedescendant')).toBe(
    portal.querySelector('[role="option"]')!.id,
  );
});

// 【補足】↓↑ で選択を移動し、2 件目で Enter を押すと 2 件目のエントリ（ワークスペース /b）が選ばれ、ダイアログが閉じること。
// 2 件は同じ sessionId なので、React の key を sessionId だけにすると「same key」警告が出る。
// console.error をスパイしてその警告が出ていないこと（key にワークスペースも含めていること）も確認する。
it('navigates results and opens the selected workspace even when IDs collide', async () => {
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await render();
    await key('ArrowDown');
    await key('ArrowUp');
    expect(
      portal.querySelector('[aria-selected="true"]')?.textContent,
    ).toContain('First chat');
    await key('ArrowDown');
    await key('Enter');
    expect(props.onSelect).toHaveBeenCalledExactlyOnceWith(search.entries[1]);
    expect(props.onClose).toHaveBeenCalledOnce();
    expect(portal.querySelector('[role="dialog"]')).toBeNull();
    expect(
      consoleError.mock.calls
        .map((args) => args.join(' '))
        .filter((message) => message.includes('same key')),
    ).toEqual([]);
  } finally {
    consoleError.mockRestore();
  }
});

// 【補足】Shift+↓ のような修飾キー付きの矢印はテキスト選択など入力欄本来の操作に任せ、選択移動しない（preventDefault しない）こと。
it('leaves modified arrow keys to the text input', async () => {
  await render();
  expect((await key('ArrowDown', { shiftKey: true })).defaultPrevented).toBe(
    false,
  );
  expect(portal.querySelector('[aria-selected="true"]')?.textContent).toContain(
    'First chat',
  );
});

// 【補足】一致箇所の強調（<mark>）位置の計算テスト。トルコ語の 'İ' は小文字化すると 2 文字になり文字列長が変わるため、
// 小文字化後の位置をそのまま元文字列に使うとずれる。元の文字列上で正しく 'session' だけを強調できることを確認する。
it('highlights the original text when lowercasing changes its length', async () => {
  search.entries = [
    {
      session: { sessionId: 'istanbul', displayName: 'İstanbul session' },
      workspaceCwd: '/a',
    },
  ];
  await render();
  await type('session');
  const marks = portal.querySelectorAll('mark');
  expect(marks).toHaveLength(1);
  expect(marks[0].textContent).toBe('session');
});

// 【補足】Escape で閉じ、フォーカスが検索ボタン（restoreFocus に渡した trigger）に戻ること。
it('closes with Escape and restores focus to the search trigger', async () => {
  await render();
  await key('Escape');
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(props.onClose).toHaveBeenCalledOnce();
  expect(document.activeElement).toBe(trigger);
});

// 【補足】モバイルのサイドバー（ドロワー）上でダイアログを開いたとき、ドロワーがジェスチャーやキーを横取りしないための
// 目印（data-web-shell-dialog / data-keyboard-scope 属性）がダイアログに付いていることを確認する。
it('carries the markers that keep the mobile drawer from swallowing gestures', async () => {
  await render();
  const panel = portal.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(panel.hasAttribute('data-web-shell-dialog')).toBe(true);
  expect(panel.hasAttribute('data-keyboard-scope')).toBe(true);

  // The drawer's document-level touchmove blocker exempts descendants of the
  // dialog marker, and its window-capture Escape handler leaves editable or
  // keyboard-scoped targets to the dialog. Both gestures can start on a row
  // or on the close button.
  // ドロワーは document 全体で touchmove を抑止するが、ダイアログの目印の子孫は対象外にしている。
  // また window のキャプチャ段階で Escape を処理するが、編集可能な要素やキーボードスコープ内の要素はダイアログに任せる。
  // どちらのジェスチャーも、結果の行や閉じるボタンの上から始まり得るため、それらが対象外扱いになることを確かめる。
  const row = panel.querySelector<HTMLElement>('[role="option"]')!;
  const close = panel.querySelector<HTMLElement>('button[aria-label="close"]')!;
  expect(row.closest('[data-web-shell-dialog]')).toBe(panel);
  expect(isEditableTarget(row)).toBe(true);
  expect(isEditableTarget(close)).toBe(true);
});

// 【補足】日本語入力などの IME 変換中の Enter（変換確定）では結果を開かないこと。
// 変換中かどうかは isComposing、または古いブラウザ互換の keyCode 229 で判定される。
// これが無いと、日本語で検索語を確定した瞬間に意図しない結果が開いてしまう。
it('does not open a result when Enter confirms an IME composition', async () => {
  await render();
  await key('Enter', { isComposing: true });
  await key('Enter', { keyCode: 229 });
  expect(props.onSelect).not.toHaveBeenCalled();
  expect(portal.querySelector('[role="dialog"]')).not.toBeNull();
});

// 【補足】IME 変換中の Escape は変換の取り消しなので、ダイアログを閉じずイベントも横取りしないこと（2 通りの判定方法で確認）。
it.each([
  ['isComposing', { isComposing: true }],
  ['keyCode 229', { keyCode: 229 }],
])(
  'keeps the dialog open when Escape cancels an IME composition (%s)',
  async (_name, init) => {
    await render();
    const escape = await key('Escape', init);
    expect(escape.defaultPrevented).toBe(false);
    expect(escape.key).toBe('Escape');
    expect(props.onClose).not.toHaveBeenCalled();
    expect(portal.querySelector('[role="dialog"]')).not.toBeNull();
  },
);

// 【補足】検索語が変わったら、選択位置を先頭の結果に戻すこと（古い位置のままだと別の結果を誤って開きかねない）。
it('resets the highlight to the first result when the query changes', async () => {
  await render();
  await key('ArrowDown');
  let rows = Array.from(
    portal.querySelectorAll<HTMLElement>('[role="option"]'),
  );
  expect(rows[1].getAttribute('aria-selected')).toBe('true');

  await type('chat');
  rows = Array.from(portal.querySelectorAll<HTMLElement>('[role="option"]'));
  expect(rows[0].getAttribute('aria-selected')).toBe('true');
  expect(rows[1].getAttribute('aria-selected')).toBe('false');
});

// 【補足】マウス操作中は「選択行は塗りつぶし、他の行はホバー時に薄く色付け」だが、
// キーボード操作に切り替えたら他の行のホバー色を消すこと（マウスカーソル下の行と選択行が両方光って紛らわしくなるのを防ぐ）。
it('suppresses the resting row hover tint while navigating by keyboard', async () => {
  await render();
  let rows = Array.from(
    portal.querySelectorAll<HTMLElement>('[role="option"]'),
  );
  // Pointer mode: the active row is filled, the resting row keeps the hover
  // affordance.
  // ポインター（マウス）モード: 選択中の行は塗りつぶされ、選択されていない行はホバー時の色付けを保つ。
  expect(rows[0].classList.contains('bg-accent')).toBe(true);
  expect(rows[1].classList.contains('bg-accent')).toBe(false);
  expect(rows[1].classList.contains('hover:bg-accent/60')).toBe(true);

  await key('ArrowDown');
  rows = Array.from(portal.querySelectorAll<HTMLElement>('[role="option"]'));
  expect(rows[1].classList.contains('bg-accent')).toBe(true);
  expect(rows[1].classList.contains('hover:bg-accent/60')).toBe(false);
  expect(rows[0].classList.contains('bg-accent')).toBe(false);
  expect(rows[0].classList.contains('hover:bg-accent/60')).toBe(false);
});

// 【補足】'(' のような正規表現の特殊文字を入力しても例外にならず、文字そのものとして一致・強調されること。
// 入力をそのまま new RegExp() に渡すと構文エラーでダイアログが壊れるため、エスケープが必要。
it('matches a typed regex metacharacter literally', async () => {
  search.entries = [
    {
      session: { sessionId: 'paren', displayName: 'parse (legacy' },
      workspaceCwd: '/a',
    },
  ];
  await render();
  await type('(');
  expect(portal.querySelector('[role="dialog"]')).not.toBeNull();
  expect(portal.querySelector('mark')?.textContent).toBe('(');
});

// 【補足】検索ダイアログの上に別のダイアログ（例: 名前変更の DialogShell）が開いてフォーカスを持っている間は、
// window に届いた Enter を検索ダイアログが処理しないこと（上のダイアログでの Enter が検索結果を開いてしまうのを防ぐ）。
it('ignores list keys while a dialog shell above holds focus', async () => {
  await render();
  const shellContainer = document.createElement('div');
  document.body.append(shellContainer);
  const shellRoot = createRoot(shellContainer);
  const closeShell = vi.fn();
  await act(async () =>
    shellRoot.render(
      <I18nProvider language="en">
        <DialogShell title="Rename session" onClose={closeShell}>
          <input aria-label="Rename input" />
        </DialogShell>
      </I18nProvider>,
    ),
  );
  const renameInput = document.querySelector<HTMLInputElement>(
    'input[aria-label="Rename input"]',
  )!;
  expect(document.activeElement).toBe(renameInput);
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(props.onSelect).not.toHaveBeenCalled();
  expect(props.onClose).not.toHaveBeenCalled();
  expect(portal.querySelector('[role="dialog"]')).not.toBeNull();
  await act(async () => shellRoot.unmount());
  shellContainer.remove();
});

// 【補足】表示状態の遷移を順に確認する:
// 1. 読み込み中は「Searching sessions…」で、「No sessions found」はまだ出さない（早すぎる空表示を避ける）
// 2. 読み込み完了で 0 件なら「No sessions found」と別の語を試す案内
// 3. 一部のワークスペースで検索に失敗（failed）したら「一部検索できなかった」と表示し、空表示は出さない
// 4. 結果があっても失敗の通知は残し、「Try again」で retry が呼ばれる（ダイアログは閉じない）
it('shows loading before the empty result and lets users retry partial failures', async () => {
  search.entries = [];
  search.loading = true;
  await render();
  await type('missing');
  expect(portal.textContent).toContain('Searching sessions…');
  expect(portal.textContent).not.toContain('No sessions found');
  search.loading = false;
  await render();
  expect(portal.textContent).toContain('No sessions found');
  expect(portal.textContent).toContain('Try a different title');
  search.failed = true;
  await render();
  expect(portal.textContent).toContain('Some sessions could not be searched.');
  expect(portal.textContent).not.toContain('No sessions found');
  search.entries = [
    {
      session: { sessionId: 'found', displayName: 'Available chat' },
      workspaceCwd: '/a',
    },
  ];
  await render();
  expect(portal.textContent).toContain('Some sessions could not be searched.');
  expect(portal.textContent).toContain('Available chat');
  const retry = Array.from(portal.querySelectorAll('button')).find(
    (button) => button.textContent === 'Try again',
  )!;
  await act(async () => retry.click());
  expect(search.retry).toHaveBeenCalledOnce();
  expect(props.onClose).not.toHaveBeenCalled();
});

// 【補足】検索語が空で最近のセッションも無いときは、「見つからない」ではなく「最近のセッションがここに表示される」案内を出すこと。
it('shows a useful recent-session empty state before a query', async () => {
  search.entries = [];
  await render();
  expect(portal.textContent).toContain(
    'Your recent sessions will appear here.',
  );
  expect(portal.textContent).not.toContain('No sessions found');
});

// 【補足】customContent（親が独自の結果一覧を描画するモード）では:
// - 内蔵検索は使わないので、フックに client を渡さない（無駄な検索リクエストを出さない）
// - 入力した検索語は onQueryChange で親へ転送する
// - 内蔵の listbox や aria-activedescendant を出さず、Enter でも onSelect を呼ばない（選択は親側の責務）
it('forwards queries to custom content without taking over its selection', async () => {
  await render({
    client: fakeClient,
    customContent: <button>Host result</button>,
  });
  expect(vi.mocked(useSessionSearch).mock.lastCall?.[0].client).toBeUndefined();
  await type('host query');
  expect(props.onQueryChange).toHaveBeenCalledExactlyOnceWith('host query');
  expect(portal.textContent).toContain('Host result');
  expect(portal.querySelector('[role="listbox"]')).toBeNull();
  expect(input().hasAttribute('aria-activedescendant')).toBe(false);
  await key('Enter');
  expect(props.onSelect).not.toHaveBeenCalled();
});
