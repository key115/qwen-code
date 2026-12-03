// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { dp } from './dialogStyles';

// 【補足】このファイルの役割: ReleaseSessionDialog.tsx（ライブセッション数の上限に達したとき、
// 稼働中の別セッションを 1 つ選んで解放するダイアログ）のテスト。App.tsx で DialogShell の子として描画される。
// 解放は破壊的な操作なので、「カーソル（ハイライト）」と「確定済みの解放対象」を分けて管理し、
// Enter/クリックで確定するまで危険ボタン（dialog-danger-button）を無効にしている。その 2 段階の挙動、
// 現在のセッション・非アクティブなセッションを確定できないこと、sourceType による候補の絞り込み、
// フィルター入力時の確定解除、PR 番号での検索を検証する。
// データ取得フック useScopedSessions と接続フック useConnection はモックに差し替えている。

// 【補足】act() 前提の環境であることを React に伝える。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】jsdom に無い scrollIntoView を空実装で補う（カーソル行へのスクロール処理用）。
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

// 【補足】モックの useScopedSessions が返すセッション一覧。s0/s1 は解放可能、'me' は現在のセッション
// （useConnection モックの sessionId と一致）、'inactive' は接続クライアント 0・実行中プロンプトなしの非アクティブなセッション。
// テストによって中身を差し替えるため let で宣言し、afterEach で initialSessions のコピーに戻す。
let sessions: DaemonSessionSummary[] = [
  {
    sessionId: 's0',
    workspaceCwd: '/work/repo',
    displayName: 'S0',
    clientCount: 1,
    updatedAt: '2026-01-01T00:00:00Z',
  },
  {
    sessionId: 's1',
    workspaceCwd: '/work/repo',
    displayName: 'S1',
    clientCount: 1,
    updatedAt: '2026-01-01T00:00:00Z',
  },
  {
    sessionId: 'me',
    workspaceCwd: '/work/repo',
    displayName: 'Current Session',
    clientCount: 1,
    updatedAt: '2026-01-01T00:00:00Z',
  },
  {
    sessionId: 'inactive',
    workspaceCwd: '/work/repo',
    displayName: 'Inactive Session',
    clientCount: 0,
    hasActivePrompt: false,
    updatedAt: '2026-01-01T00:00:00Z',
  },
];
const initialSessions = sessions.slice();

// 【補足】releaseSessionMock は解放 API の代役（Promise を返す）。scopedSessionsOptions には、
// ダイアログが useScopedSessions に渡したオプションを記録し、取得条件の検証に使う。
const releaseSessionMock = vi.fn().mockResolvedValue(undefined);
let scopedSessionsOptions: unknown;

// 【補足】vi.mock はファイル先頭へ巻き上げられて import より先に適用される。対象コンポーネントは
// モック適用後に読み込まれるよう、下で動的 import（await import）している。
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
      releaseSession: releaseSessionMock,
    };
  },
}));

const { ReleaseSessionDialog } = await import('./ReleaseSessionDialog');

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <ReleaseSessionDialog
          onReleased={vi.fn()}
          onError={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );
  });
}

// 【補足】一覧の各セッション行（role="option"）を取得する。
function rows(): HTMLElement[] {
  return Array.from(container!.querySelectorAll('[role="option"]'));
}

// 【補足】解放を実行する危険ボタン（赤いボタン）をクラス名で探す。
function dangerButton(): HTMLButtonElement {
  return Array.from(container!.querySelectorAll('button')).find((b) =>
    b.className.includes(dp('dialog-danger-button')),
  ) as HTMLButtonElement;
}

// 【補足】React は input の value セッターを差し替えて変更を追跡するため、プロトタイプ本来のセッターで
// 値を書き込んでから input イベントを発行し、onChange を確実に発火させる（フィルター入力の模擬）。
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

// 【補足】行の状態判定: 'selected' クラス = カーソル（ハイライト）、'picker-item-confirmed' クラス = 解放対象として確定済み。
const isCursor = (el: HTMLElement) => el.className.includes(dp('selected'));
const isConfirmed = (el: HTMLElement) =>
  el.className.includes(dp('picker-item-confirmed'));

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  sessions = initialSessions.slice();
});

describe('ReleaseSessionDialog selection', () => {
  // 【補足】カーソル移動と解放対象の確定が独立していることを、キーボード操作の一連の流れで検証する。
  // 冒頭では useScopedSessions に渡す取得条件（自動読み込み・稼働中のみ・種類で絞らない等）も確認する。
  it('keeps the cursor and the confirmed target separate', () => {
    mount();

    expect(scopedSessionsOptions).toEqual({
      autoLoad: true,
      maxAgeMs: 1_000,
      pageSize: 1_000,
      sourceType: null,
      liveOnly: true,
    });
    // The dialog opens with no highlight at all; Enter has nothing to act on.
    // ダイアログはハイライトなしで開く。Enter を押しても作用する対象が無い。
    expect(rows().some(isCursor)).toBe(false);
    expect(rows().some(isConfirmed)).toBe(false);
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    expect(rows().some(isConfirmed)).toBe(false);
    expect(dangerButton().disabled).toBe(true);

    // The first ArrowDown lands on row 0 without confirming it.
    // 最初の ArrowDown でカーソルは 0 行目に乗るが、確定はしない。
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
    });
    expect(isCursor(rows()[0])).toBe(true);
    expect(isConfirmed(rows()[0])).toBe(false);
    expect(dangerButton().disabled).toBe(true);

    // Arrowing to another row must not confirm/enable the destructive action.
    // 矢印キーで別の行へ移っても、確定したり破壊的な操作（解放）を有効にしたりしてはいけない。
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
    });
    expect(isCursor(rows()[1])).toBe(true);
    expect(isConfirmed(rows()[1])).toBe(false);
    expect(dangerButton().disabled).toBe(true);

    // Enter confirms the current cursor row and enables the action.
    // Enter で現在のカーソル行が確定され、解放ボタンが有効になる。
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    expect(isConfirmed(rows()[1])).toBe(true);
    expect(dangerButton().disabled).toBe(false);

    // Moving the cursor again must not steal the confirmed target.
    // その後カーソルを動かしても、確定済みの対象を奪ってはいけない（カーソルは 0 行目、確定は 1 行目のまま）。
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }),
      );
    });
    expect(isCursor(rows()[0])).toBe(true);
    expect(isConfirmed(rows()[1])).toBe(true);
    expect(isConfirmed(rows()[0])).toBe(false);
    expect(dangerButton().disabled).toBe(false);
  });

  it('moves the cursor on hover, but only Enter/click confirms the target', () => {
    mount();

    // Hover updates the cursor so the visible gray row matches Enter's target,
    // but the destructive action still stays disabled until confirmation.
    // マウスホバーでカーソルが移動するので、見た目の灰色の行と Enter の対象が一致する。
    // ただし確定するまでは破壊的な操作は無効のままである。
    act(() => {
      rows()[1].dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    });
    expect(isCursor(rows()[1])).toBe(true);
    expect(isConfirmed(rows()[1])).toBe(false);
    expect(dangerButton().disabled).toBe(true);

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    expect(isConfirmed(rows()[1])).toBe(true);
    expect(dangerButton().disabled).toBe(false);
  });

  it('does not confirm the current or an inactive session on click', () => {
    mount();

    // Current session row cannot become the confirmed target.
    // 現在のセッションの行は解放対象として確定できない（自分自身を解放させないため）。
    act(() => {
      rows()[2].dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(isConfirmed(rows()[2])).toBe(false);
    expect(dangerButton().disabled).toBe(true);

    // Inactive session row cannot become the confirmed target either.
    // 非アクティブなセッションの行も確定できない（解放しても枠が空かないため【推測】）。
    act(() => {
      rows()[3].dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(isConfirmed(rows()[3])).toBe(false);
    expect(dangerButton().disabled).toBe(true);
  });

  // 【補足】sourceType による候補の絞り込みを検証する。channel と qwen-live は上限枠を消費するので一覧に出し
  // （ReleaseSessionDialog.tsx の RELEASABLE_SOURCE_TYPES）、side_task/scheduled_task/standalone/agent は出さない。
  // さらに channel セッションを確定して危険ボタンを押すと releaseSession('channel-1') が呼ばれることも確認する。
  // releaseSession は非同期なので async act と Promise.resolve() でマイクロタスクを 1 回進めてから検証する。
  it('lists channel sessions without dropping existing live sources', async () => {
    sessions.splice(
      0,
      sessions.length,
      {
        sessionId: 'channel-1',
        workspaceCwd: '/work/repo',
        displayName: 'Channel session',
        sourceType: 'channel',
        clientCount: 1,
        updatedAt: '2026-01-01T00:00:00Z',
      },
      {
        sessionId: 'live-1',
        workspaceCwd: '/work/repo',
        displayName: 'Live session',
        sourceType: 'qwen-live',
        clientCount: 1,
        updatedAt: '2026-01-01T00:00:00Z',
      },
      {
        sessionId: 'side-task-1',
        workspaceCwd: '/work/repo',
        displayName: 'Side task',
        sourceType: 'side_task',
        clientCount: 1,
        updatedAt: '2026-01-01T00:00:00Z',
      },
      {
        sessionId: 'scheduled-task-1',
        workspaceCwd: '/work/repo',
        displayName: 'Scheduled task',
        sourceType: 'scheduled_task',
        clientCount: 1,
        updatedAt: '2026-01-01T00:00:00Z',
      },
      {
        sessionId: 'standalone-1',
        workspaceCwd: '/work/repo',
        displayName: 'Standalone session',
        sourceType: 'standalone',
        clientCount: 1,
        updatedAt: '2026-01-01T00:00:00Z',
      },
      {
        sessionId: 'agent-1',
        workspaceCwd: '/work/repo',
        displayName: 'Agent session',
        sourceType: 'agent',
        clientCount: 1,
        updatedAt: '2026-01-01T00:00:00Z',
      },
    );
    releaseSessionMock.mockClear();
    mount();

    expect(rows()).toHaveLength(2);
    expect(rows()[0].textContent).toContain('Channel session');
    expect(rows()[1].textContent).toContain('Live session');
    act(() => {
      rows()[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(dangerButton().disabled).toBe(false);
    await act(async () => {
      dangerButton().click();
      await Promise.resolve();
    });
    expect(releaseSessionMock).toHaveBeenCalledWith('channel-1');
  });

  // 【補足】確定済みの状態でフィルター文字列を変えると、確定・カーソルがともに解除され、危険ボタンも無効に戻ることを検証する。
  // 一覧の並びが変わった後に、見えていない/意図しないセッションを解放してしまう事故を防ぐため。
  it('clears the confirmed target and disarms release when the filter changes', () => {
    mount();

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
    });
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
    });
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    expect(isConfirmed(rows()[1])).toBe(true);
    expect(dangerButton().disabled).toBe(false);

    typeFilter('s1');
    expect(rows()).toHaveLength(1);
    expect(rows().some(isConfirmed)).toBe(false);
    expect(rows().some(isCursor)).toBe(false);
    expect(dangerButton().disabled).toBe(true);
  });

  // 【補足】セッションに紐付いた PR 番号（prs[].number）を '#9517' のように入力してフィルターできることを検証する。
  // 一致しない番号では 0 件になる。
  it('matches a session by its bound PR number in the filter', () => {
    sessions.splice(
      0,
      sessions.length,
      {
        sessionId: 'pr-session',
        workspaceCwd: '/work/repo',
        displayName: 'Fix CI',
        clientCount: 1,
        updatedAt: '2026-01-01T00:00:00Z',
        prs: [{ number: 9517, url: 'https://github.com/o/r/pull/9517' }],
      },
      {
        sessionId: 'other',
        workspaceCwd: '/work/repo',
        displayName: 'Unrelated',
        clientCount: 1,
        updatedAt: '2026-01-01T00:00:00Z',
      },
    );
    mount();

    typeFilter('#9517');
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain('Fix CI');

    typeFilter('#9999');
    expect(rows()).toHaveLength(0);
  });

  // 【補足】表示中の行がすべて解放不可（現在のセッションと非アクティブなセッションのみ）のとき、
  // ArrowDown + Enter でもどの行も確定されないことを検証する。sessions を書き換えるため try/finally で必ず元に戻す。
  it('does not confirm any row when all visible rows are non-releasable', () => {
    const original = sessions.slice();
    try {
      sessions.splice(
        0,
        sessions.length,
        {
          sessionId: 'me',
          displayName: 'Current Session',
          clientCount: 1,
          updatedAt: '2026-01-01T00:00:00Z',
        },
        {
          sessionId: 'inactive',
          displayName: 'Inactive Session',
          clientCount: 0,
          hasActivePrompt: false,
          updatedAt: '2026-01-01T00:00:00Z',
        },
      );
      mount();

      act(() => {
        window.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
        );
        window.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
        );
      });
      expect(rows().some((row) => isConfirmed(row))).toBe(false);
      expect(dangerButton().disabled).toBe(true);
    } finally {
      sessions.splice(0, sessions.length, ...original);
    }
  });
});
