/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: エージェントタブバー（AgentTabBar.tsx）のキーボード操作のテスト。
// タブバーは画面下部で「Main / 各エージェント」のタブを並べる部品で、フォーカス中は矢印キーで操作する:
//   ←/→: タブ切り替え、↑（Ctrl+P）: 入力欄やライブエージェントパネルへ戻る、↓（Ctrl+N）: バックグラウンドタスクの pill へ降りる。
// フォーカス移動先（入力欄・ライブパネル・pill）は表示状況によって変わるので、その分岐と、
// 右クリックメニュー表示中にキーを受け取らないことを検証する。
// useKeypress・各 Context はモックし、登録されたキーハンドラを pressKey() で直接呼ぶ。
import { render } from 'ink-testing-library';
import { act } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentStatus } from '@qwen-code/qwen-code-core';
import type { KeypressHandler, Key } from '../../contexts/KeypressContext.js';
import {
  ContextMenuProvider,
  useContextMenu,
  type ContextMenuContextValue,
} from '../../context-menu/ContextMenuContext.js';
import { useKeypress } from '../../hooks/useKeypress.js';
import {
  useAgentViewActions,
  useAgentViewState,
} from '../../contexts/AgentViewContext.js';
import {
  useBackgroundTaskViewActions,
  useBackgroundTaskViewState,
} from '../../contexts/BackgroundTaskViewContext.js';
import { useUIState } from '../../contexts/UIStateContext.js';
import { AgentTabBar } from './AgentTabBar.js';

vi.mock('../../hooks/useKeypress.js');
vi.mock('../../contexts/AgentViewContext.js');
vi.mock('../../contexts/BackgroundTaskViewContext.js');
vi.mock('../../contexts/UIStateContext.js');

// 【補足】最新の描画で有効（isActive=true）として登録されたキーハンドラと、その有効状態。
let activeKeypressHandler: KeypressHandler | null = null;
let latestKeypressActive = false;
// Module scope (as in AgentComposer.test) so TS does not narrow the probe's
// assignment away at the assertion site.
//
// 日本語
// モジュールスコープに置く（AgentComposer.test と同様）。こうしないと TypeScript の型の絞り込み（narrowing）により、
// MenuProbe 内での代入がアサーション箇所で無かったことにされてしまう。
let menuApi: ContextMenuContextValue | null = null;

// 【補足】useContextMenu() の API を捕まえる部品。テストから右クリックメニューを開くのに使う。
const MenuProbe = () => {
  menuApi = useContextMenu();
  return null;
};

// 【補足】既定値（修飾キーなし）を埋めた Key オブジェクトを作るヘルパー。
const createKey = (overrides: Partial<Key>): Key => ({
  name: '',
  sequence: '',
  ctrl: false,
  meta: false,
  shift: false,
  paste: false,
  ...overrides,
});

// 【補足】現在有効なキーハンドラにキーを送る。ハンドラが無効化（購読解除）されていれば例外にして気付けるようにする。
const pressKey = (overrides: Partial<Key>) => {
  if (!activeKeypressHandler) {
    throw new Error('No active keypress handler');
  }
  activeKeypressHandler(createKey(overrides));
};

describe('AgentTabBar', () => {
  // 【補足】フォーカス移動のスパイ: タブバー自身 / ライブエージェントパネル / バックグラウンドタスクの pill。
  const setAgentTabBarFocused = vi.fn();
  const setLivePanelFocused = vi.fn();
  const setPillFocused = vi.fn();

  // Point the mocked view state at a given tab; tab bar starts focused.
  // 訳: モックのビュー状態を指定のタブに向ける。タブバーはフォーカスされた状態から始まる。
  const setActiveView = (activeView: string) =>
    vi.mocked(useAgentViewState).mockReturnValue({
      activeView,
      agents: new Map([
        [
          'agent-1',
          {
            modelId: 'qwen',
            color: 'cyan',
            interactiveAgent: {
              getStatus: () => AgentStatus.IDLE,
              getEventEmitter: () => ({ on: vi.fn(), off: vi.fn() }),
            },
          },
        ],
      ]),
      agentShellFocused: false,
      agentTabBarFocused: true,
    } as never);

  beforeEach(() => {
    vi.clearAllMocks();
    activeKeypressHandler = null;
    latestKeypressActive = false;
    menuApi = null;

    vi.mocked(useKeypress).mockImplementation((handler, { isActive }) => {
      // Mirror the real hook: it subscribes only while `isActive`, so a
      // deactivated call site must stop answering keys rather than keep the
      // last registered handler alive.
      //
      // 日本語
      // 本物のフックと同じ振る舞いにする: フックは `isActive` の間だけ購読するので、無効化された呼び出し箇所は
      // 最後に登録したハンドラを生かし続けるのではなく、キーに応答しなくならなければならない。
      latestKeypressActive = isActive;
      activeKeypressHandler = isActive ? handler : null;
    });
    // 【補足】既定: エージェントタブ表示中、実行中のバックグラウンドエージェントが 1 件あり、埋め込みシェルはフォーカスなし。
    setActiveView('agent-1');
    vi.mocked(useAgentViewActions).mockReturnValue({
      switchToNext: vi.fn(),
      switchToPrevious: vi.fn(),
      setAgentTabBarFocused,
    } as never);
    vi.mocked(useBackgroundTaskViewState).mockReturnValue({
      entries: [{ kind: 'agent', agentId: 'bg-agent', status: 'running' }],
    } as never);
    vi.mocked(useBackgroundTaskViewActions).mockReturnValue({
      setLivePanelFocused,
      setPillFocused,
    } as never);
    vi.mocked(useUIState).mockReturnValue({
      embeddedShellFocused: false,
    } as never);
  });

  // 【補足】Main ビューで実行中のバックグラウンドエージェント一覧があれば、↑ でライブエージェントパネルへ移ることを確認。
  it('Up on the Main view ascends to the live agent panel when a bg agent roster exists', () => {
    setActiveView('main');
    render(<AgentTabBar />);

    // Arrow Up: release tab-bar focus and focus the panel (rendered on Main).
    // 訳: ↑ キー: タブバーのフォーカスを手放し、パネル（Main ビューに表示される）にフォーカスする。
    pressKey({ name: 'up', sequence: '[A' });
    expect(setAgentTabBarFocused).toHaveBeenCalledWith(false);
    expect(setLivePanelFocused).toHaveBeenCalledWith(true);

    // Ctrl+P is the alias for Up and must behave identically.
    // 訳: Ctrl+P は ↑ の別名で、まったく同じ動きをしなければならない。
    pressKey({ name: 'p', ctrl: true });
    expect(setLivePanelFocused).toHaveBeenCalledTimes(2);
  });

  // 【補足】エージェントタブでは ↑ でパネルへは飛ばず入力欄（AgentComposer）に戻ることを確認（↓ で来て ↑ で戻る往復の対称性）。
  it('Up on an agent tab returns to the composer (no panel jump), keeping AgentComposer round-trip symmetric', () => {
    // Default view is the agent tab 'agent-1'; the live panel is not rendered
    // there, so ↑ must simply release focus back to the AgentComposer.
    //
    // 日本語
    // 既定のビューはエージェントタブ 'agent-1'。そこではライブパネルは描画されないので、
    // ↑ は単にフォーカスを AgentComposer に返すだけでなければならない。
    render(<AgentTabBar />);

    pressKey({ name: 'up', sequence: '[A' });
    expect(setAgentTabBarFocused).toHaveBeenCalledWith(false);
    expect(setLivePanelFocused).not.toHaveBeenCalled();
  });

  // 【補足】バックグラウンドエージェントが無ければ、Main ビューでも ↑ は入力欄に戻るだけであることを確認。
  it('Up returns focus to the input when there is no bg agent roster', () => {
    setActiveView('main');
    vi.mocked(useBackgroundTaskViewState).mockReturnValue({
      entries: [],
    } as never);
    render(<AgentTabBar />);

    pressKey({ name: 'up', sequence: '[A' });
    expect(setAgentTabBarFocused).toHaveBeenCalledWith(false);
    expect(setLivePanelFocused).not.toHaveBeenCalled();
  });

  // 【補足】バックグラウンドのシェルタスクしか無い場合は、パネルへ飛ばないことを確認。
  it('Up ignores non-agent bg entries (e.g. background shell) on the Main view', () => {
    // The panel only renders kind === 'agent' entries, so a lone shell task
    // must not make ↑ jump to a panel that has nothing to show.
    //
    // 日本語
    // パネルは kind === 'agent' のエントリしか描画しないので、シェルタスクだけでは ↑ で何も表示しないパネルへ飛んではならない。
    setActiveView('main');
    vi.mocked(useBackgroundTaskViewState).mockReturnValue({
      entries: [{ kind: 'shell', shellId: 'bg-shell' }],
    } as never);
    render(<AgentTabBar />);

    pressKey({ name: 'up', sequence: '[A' });
    expect(setAgentTabBarFocused).toHaveBeenCalledWith(false);
    expect(setLivePanelFocused).not.toHaveBeenCalled();
  });

  // 【補足】終了済み（completed）で、終了から表示猶予時間（ここでは 9 秒前に終了）を過ぎたバックグラウンドエージェントは
  // パネルに表示されないので、↑ でパネルへ飛ばないことを確認（#5067）。
  it('Up ignores terminal bg agents after the live panel visibility window (#5067)', () => {
    setActiveView('main');
    vi.mocked(useBackgroundTaskViewState).mockReturnValue({
      entries: [
        {
          kind: 'agent',
          agentId: 'done-bg-agent',
          status: 'completed',
          endTime: Date.now() - 9000,
        },
      ],
    } as never);
    render(<AgentTabBar />);

    pressKey({ name: 'up', sequence: '[A' });
    expect(setAgentTabBarFocused).toHaveBeenCalledWith(false);
    expect(setLivePanelFocused).not.toHaveBeenCalled();
  });

  // 【補足】pill（画面下部のバックグラウンドタスク表示）があれば、↓ / Ctrl+N でそこへフォーカスが移ることを確認。
  it('Down (↓ / Ctrl+N) descends into the background-tasks pill when one is shown', () => {
    // Default mock has bg entries → the pill is rendered. Down releases tab-bar
    // focus and hands it to the pill, completing the chain BackgroundTasksPill
    // documents (Composer ↓ → AgentTabBar ↓ → Pill ↓ → Dialog).
    //
    // 日本語
    // 既定のモックにはバックグラウンドのエントリがある → pill が描画される。↓ はタブバーのフォーカスを手放して pill に渡し、
    // BackgroundTasksPill が文書化している連鎖（Composer ↓ → AgentTabBar ↓ → Pill ↓ → Dialog）を完成させる。
    render(<AgentTabBar />);

    pressKey({ name: 'down', sequence: '[B' });
    expect(setAgentTabBarFocused).toHaveBeenCalledWith(false);
    expect(setPillFocused).toHaveBeenCalledWith(true);
    expect(setLivePanelFocused).not.toHaveBeenCalled();

    // Ctrl+N is the readline alias for Down and must behave identically.
    // 訳: Ctrl+N は readline における ↓ の別名で、まったく同じ動きをしなければならない。
    pressKey({ name: 'n', ctrl: true });
    expect(setPillFocused).toHaveBeenCalledTimes(2);
  });

  // 【補足】pill が無い（タブバーが最下段）なら ↓ は何もしないことを確認。
  it('Down is a no-op when no background-tasks pill is shown (tab bar is the bottom)', () => {
    // With no bg entries the pill is not rendered, so there is nothing below
    // the tab bar to descend into — Down must do nothing.
    //
    // 日本語
    // バックグラウンドのエントリが無ければ pill は描画されないので、タブバーの下に降りる先は無い — ↓ は何もしてはならない。
    vi.mocked(useBackgroundTaskViewState).mockReturnValue({
      entries: [],
    } as never);
    render(<AgentTabBar />);

    pressKey({ name: 'down', sequence: '[B' });
    pressKey({ name: 'n', ctrl: true });
    expect(setPillFocused).not.toHaveBeenCalled();
    expect(setLivePanelFocused).not.toHaveBeenCalled();
    expect(setAgentTabBarFocused).not.toHaveBeenCalled();
  });

  // 【補足】右クリックメニュー表示中は、タブバーがキー購読をやめる（isActive=false）ことを確認。
  it('goes quiet while the right-click context menu is open', async () => {
    // AgentChatContent mounts ContentMouseController on the teammate tab, so
    // this bar is now reachable with the menu open. KeypressContext broadcasts
    // to every subscriber and discards return values, so the overlay cannot
    // consume a key for us: ungated, ←/→ still switch tabs (remounting the
    // active tab away from a teammate awaiting approval) and ↑/↓ still release
    // tab-bar focus, which nothing restores after the menu closes.
    //
    // 日本語
    // AgentChatContent がチームメイトタブに ContentMouseController をマウントするので、このバーはメニューが開いた状態でも
    // 到達可能になった。KeypressContext はすべての購読者にキーを配信して戻り値を捨てるので、オーバーレイが代わりに
    // キーを消費してくれることはない。ゲートしないと、←/→ は相変わらずタブを切り替え（承認待ちのチームメイトから
    // 表示中のタブが外れて再マウントされる）、↑/↓ はタブバーのフォーカスを手放してしまい、メニューを閉じた後も誰も元に戻さない。
    render(
      <ContextMenuProvider>
        <AgentTabBar />
        <MenuProbe />
      </ContextMenuProvider>,
    );

    // Control: with no menu open the bar owns the arrows.
    // 訳: 対照: メニューが開いていなければ、バーが矢印キーを持っている。
    expect(latestKeypressActive).toBe(true);
    pressKey({ name: 'up', sequence: '[A' });
    expect(setAgentTabBarFocused).toHaveBeenCalledWith(false);

    await act(async () => {
      menuApi?.openMenu(
        [{ id: 'open-link', label: 'Open Link', onSelect: () => {} }],
        { x: 4, y: 2 },
      );
    });
    expect(menuApi?.menu).not.toBeNull();

    // The subscription is gone, so the menu's navigation keys cannot reach it.
    // 訳: 購読が無くなっているので、メニューのナビゲーションキーはバーに届かない。
    expect(latestKeypressActive).toBe(false);
    expect(activeKeypressHandler).toBeNull();
  });
});
