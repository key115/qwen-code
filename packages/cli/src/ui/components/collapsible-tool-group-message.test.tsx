/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Box } from 'ink';
import type { Config } from '@qwen-code/qwen-code-core';
import { LoadedSettings } from '../../config/settings.js';
import { renderWithProviders } from '../../test-utils/render.js';
import { VirtualViewportContext } from '../contexts/VirtualViewportContext.js';
import { ToolDetailsExpandedProvider } from '../contexts/ToolDetailsExpandedContext.js';
import { useMouseEvents } from '../hooks/useMouseEvents.js';
import type { MouseEvent } from '../utils/mouse.js';
import {
  layoutRowForEvent,
  measureElementPosition,
} from '../utils/measure-element-position.js';
import { ToolCallStatus } from '../types.js';
import {
  CollapsibleToolGroupMessage,
  HistoryItemDisplay,
} from './HistoryItemDisplay.js';
import { ToolGroupMessage } from './messages/ToolGroupMessage.js';

// 【補足】このファイルの役割:
// HistoryItemDisplay.tsx の CollapsibleToolGroupMessage（ツール呼び出し結果を
// 「1 行に折りたたんで表示し、クリックで展開する」コンポーネント）のテスト。
// 設定 ui.showToolCallDetails=false かつ ui.useTerminalBuffer=true のとき、
// ツールの引数（description）と結果（resultDisplay）を隠して 1 行表示になることと、
// 1. マウスクリック（押下→離す）で展開される
// 2. テキスト選択（押下→移動→離す）では展開されない
// 3. 承認待ち・ユーザー起動・フォーカス中のシェルなどは最初から展開のまま
// といった例外条件を検証する。
// マウス入力と要素位置の計測は端末に依存するため vi.mock で差し替えている。

// 【補足】useMouseEvents をモック化し、コンポーネントが登録したマウスハンドラー
// （第 1 引数）とオプション（第 2 引数の isActive）を mock.calls から取り出して
// テストから直接マウスイベントを流し込めるようにする。
vi.mock('../hooks/useMouseEvents.js', () => ({
  useMouseEvents: vi.fn(),
}));

// 【補足】要素の画面上の位置計測もモック化する。実際の端末レイアウトが無い
// テスト環境でも「クリック位置が要素の上にある」と判定させるため。
vi.mock('../utils/measure-element-position.js', () => ({
  layoutRowForEvent: vi.fn(),
  measureElementPosition: vi.fn(),
}));

const emptySettingsFile = {
  path: '',
  settings: {},
  originalSettings: {},
};

// 【補足】ワークスペース設定（3 番目）だけに「ツール詳細を非表示」「ターミナルバッファ使用」
// を入れた LoadedSettings。この組み合わせで折りたたみ表示が有効になる。
// 他のスコープ（システム・ユーザー等）は空の設定ファイルで埋めている。
const collapsedSettings = new LoadedSettings(
  emptySettingsFile,
  emptySettingsFile,
  {
    path: '',
    settings: { ui: { showToolCallDetails: false, useTerminalBuffer: true } },
    originalSettings: {},
  },
  emptySettingsFile,
  true,
  new Set(),
);

// 【補足】テスト用のツール呼び出し 1 件。description と resultDisplay の文字列が
// 画面に出ているかどうかで「展開済みか／折りたたみ中か」を判定する。
const tool = {
  callId: 'exec-1',
  name: 'exec',
  description: 'const veryLongSource = true;',
  resultDisplay: 'very long result',
  status: ToolCallStatus.Success,
  confirmationDetails: undefined,
};

// 【補足】指定した種類（left-press / move / left-release 等）と列位置の
// マウスイベントを作るヘルパー。行は常に 1 行目。
const mouseEvent = (name: MouseEvent['name'], col: number): MouseEvent => ({
  name,
  col,
  row: 1,
  shift: false,
  meta: false,
  ctrl: false,
  button: 'left',
});

// 【補足】折りたたみ状態のツールを描画する共通ヘルパー。
// 1. 要素位置を「幅 80・高さ 1 の行」に固定し、イベント行→要素内の行の変換を row - 1 にする
// 2. VirtualViewportContext（クリック操作できる仮想ビューポート内か）を引数で切り替えて描画
// 3. 最後に登録されたマウスハンドラーを handler として返し、テストから呼べるようにする
// viewport=false はクリック操作が使えない環境（Ctrl+O で展開するフォールバック）を再現する。
function renderCollapsedTool(viewport = true) {
  vi.mocked(useMouseEvents).mockClear();
  vi.mocked(measureElementPosition).mockReturnValue({
    x: 0,
    y: 0,
    width: 80,
    height: 1,
  });
  vi.mocked(layoutRowForEvent).mockImplementation((_node, row) => row - 1);
  const view = renderWithProviders(
    <VirtualViewportContext.Provider value={viewport}>
      <Box width={100}>
        <CollapsibleToolGroupMessage
          toolCalls={[tool]}
          groupId={1}
          contentWidth={96}
          isPending={false}
        />
      </Box>
    </VirtualViewportContext.Provider>,
    { settings: collapsedSettings, config: {} as Config },
  );
  return {
    ...view,
    handler: vi.mocked(useMouseEvents).mock.calls.at(-1)?.[0],
  };
}

describe('<CollapsibleToolGroupMessage />', () => {
  // 【補足】土台の ToolGroupMessage を hideDetails 付きで直接描画しても、
  // 少なくともツール名の行は表示されることを確認する（折りたたみ表示の前提）。
  it('renders the underlying hidden-details row', () => {
    const { lastFrame } = renderWithProviders(
      <ToolGroupMessage
        toolCalls={[tool]}
        groupId={1}
        contentWidth={96}
        hideDetails
        expandHint="click to expand"
      />,
      { settings: collapsedSettings, config: {} as Config },
    );

    expect(lastFrame()).toContain('exec');
  });

  // 【補足】1 行モードでは引数・結果が隠れ、「click to expand」のヒント付きで
  // ちょうど 1 行になること、そしてクリックを受け付けるためマウス購読が有効
  // （isActive: true）であることを検証する。
  it('hides arguments and results in one-line mode', () => {
    const { lastFrame } = renderCollapsedTool();
    const frame = lastFrame() ?? '';

    expect(frame).toContain('exec');
    expect(frame).toContain('click to expand');
    expect(frame).not.toContain('veryLongSource');
    expect(frame).not.toContain('very long result');
    expect(frame.split('\n')).toHaveLength(1);
    expect(vi.mocked(useMouseEvents).mock.calls.at(-1)?.[1]).toMatchObject({
      isActive: true,
    });
  });

  // 【補足】同じ位置で「押す→離す」の完全なクリックをすると展開されること。
  // act() で囲むのは、ハンドラー内の state 更新を React に反映させてから検証するため。
  it('expands after a complete click', () => {
    const { handler, lastFrame } = renderCollapsedTool();

    act(() => {
      handler?.(mouseEvent('left-press', 5));
      handler?.(mouseEvent('left-release', 5));
    });

    expect(lastFrame()).toContain('const veryLongSource = true;');
    expect(lastFrame()).toContain('very long result');
  });

  // 【補足】実行中（pending）の履歴行で展開した後、確定済み（committed）の履歴行として
  // 再マウントされても展開状態が保たれることを検証する。
  // 1. pending 行をクリック → expandBatch(batchId) が呼ばれ、展開状態がコンテキスト側に記録される
  // 2. pending 行をアンマウント
  // 3. expandedBatchIds にその batchId を含めて committed 行を描画 → 結果が表示される
  // コンポーネント内部の state だけで展開を覚えると、再マウントで折りたたみに戻ってしまう
  // ため、ToolDetailsExpandedProvider 経由で batchId 単位に保持している。
  // 既に展開済みなのでマウス購読は不要（isActive: false）になる。
  it('keeps a live tool expanded when its history row remounts', () => {
    vi.mocked(measureElementPosition).mockReturnValue({
      x: 0,
      y: 0,
      width: 80,
      height: 1,
    });
    vi.mocked(layoutRowForEvent).mockImplementation((_node, row) => row - 1);
    const expandBatch = vi.fn();
    vi.mocked(useMouseEvents).mockClear();
    const pending = renderWithProviders(
      <ToolDetailsExpandedProvider
        value={{ expandedBatchIds: new Set<string>(), expandBatch }}
      >
        <VirtualViewportContext.Provider value={true}>
          <HistoryItemDisplay
            item={{
              id: 0,
              type: 'tool_group',
              batchId: 'tool-batch-test-1',
              tools: [tool],
            }}
            terminalWidth={100}
            isPending
          />
        </VirtualViewportContext.Provider>
      </ToolDetailsExpandedProvider>,
      { settings: collapsedSettings, config: {} as Config },
    );
    const handler = vi.mocked(useMouseEvents).mock.calls.at(-1)?.[0];

    act(() => {
      handler?.(mouseEvent('left-press', 5));
      handler?.(mouseEvent('left-release', 5));
    });

    expect(expandBatch).toHaveBeenCalledWith('tool-batch-test-1');
    pending.unmount();
    vi.mocked(useMouseEvents).mockClear();

    const committed = renderWithProviders(
      <ToolDetailsExpandedProvider
        value={{
          expandedBatchIds: new Set(['tool-batch-test-1']),
          expandBatch,
        }}
      >
        <VirtualViewportContext.Provider value={true}>
          <HistoryItemDisplay
            item={{
              id: 1,
              type: 'tool_group',
              batchId: 'tool-batch-test-1',
              tools: [tool],
            }}
            terminalWidth={100}
            isPending={false}
          />
        </VirtualViewportContext.Provider>
      </ToolDetailsExpandedProvider>,
      { settings: collapsedSettings, config: {} as Config },
    );

    expect(committed.lastFrame()).toContain('very long result');
    expect(vi.mocked(useMouseEvents).mock.calls.at(-1)?.[1]).toMatchObject({
      isActive: false,
    });
  });

  // 【補足】押下後にマウスを動かしてから離す操作はテキスト選択とみなし、展開しないこと。
  // これが無いと、ユーザーが文字をコピーしようとしただけで表示が変わってしまう。
  it('does not expand while selecting text', () => {
    const { handler, lastFrame } = renderCollapsedTool();

    act(() => {
      handler?.(mouseEvent('left-press', 5));
      handler?.(mouseEvent('move', 20));
      handler?.(mouseEvent('left-release', 20));
    });

    expect(lastFrame()).not.toContain('veryLongSource');
    expect(lastFrame()).not.toContain('very long result');
  });

  // 【補足】仮想ビューポート外（クリック不可）ではヒントが「ctrl+o to expand」になり、
  // マウス購読も無効（isActive: false）になること。
  it('falls back to Ctrl+O when viewport clicking is unavailable', () => {
    const { lastFrame } = renderCollapsedTool(false);

    expect(lastFrame()).toContain('ctrl+o to expand');
    expect(vi.mocked(useMouseEvents).mock.calls.at(-1)?.[1]).toMatchObject({
      isActive: false,
    });
  });

  // 【補足】Ctrl+O で全詳細表示（fullDetail）にしている間は、設定で折りたたみが
  // 有効でも引数・結果を表示すること。
  it('lets Ctrl+O full detail override the setting', () => {
    const { lastFrame } = renderWithProviders(
      <CollapsibleToolGroupMessage
        toolCalls={[tool]}
        groupId={1}
        contentWidth={96}
        isPending={false}
        fullDetail
      />,
      { settings: collapsedSettings, config: {} as Config },
    );

    expect(lastFrame()).toContain('const veryLongSource = true;');
    expect(lastFrame()).toContain('very long result');
  });

  // 【補足】ユーザー自身が起動したツール（例: ! で実行したシェルコマンド）は、
  // 結果を見たいはずなので折りたたまないこと。
  it('keeps user-initiated tools expanded', () => {
    const { lastFrame } = renderWithProviders(
      <CollapsibleToolGroupMessage
        toolCalls={[tool]}
        groupId={1}
        contentWidth={96}
        isPending={false}
        isUserInitiated
      />,
      { settings: collapsedSettings, config: {} as Config },
    );

    expect(lastFrame()).toContain('const veryLongSource = true;');
    expect(lastFrame()).toContain('very long result');
  });

  // 【補足】承認待ち（Confirming）のツールは、ユーザーが内容を確認して許可/拒否
  // できるよう引数を表示したままにすること。隠すと何を承認するのか分からなくなる。
  it('keeps approval prompts expanded', () => {
    const { lastFrame } = renderWithProviders(
      <CollapsibleToolGroupMessage
        toolCalls={[{ ...tool, status: ToolCallStatus.Confirming }]}
        groupId={1}
        contentWidth={96}
        isPending
      />,
      { settings: collapsedSettings, config: {} as Config },
    );

    expect(lastFrame()).toContain('const veryLongSource = true;');
    expect(lastFrame()).not.toContain('click to expand');
  });

  // 【補足】実行中の対話シェル（ptyId=42）にフォーカスがある場合は、入力を受け付ける
  // シェル画面を隠さないよう展開のままにし、クリック購読も無効にすること。
  it('keeps a focused interactive shell expanded', () => {
    vi.mocked(useMouseEvents).mockClear();
    const { lastFrame } = renderWithProviders(
      <CollapsibleToolGroupMessage
        toolCalls={[{ ...tool, status: ToolCallStatus.Executing, ptyId: 42 }]}
        groupId={1}
        contentWidth={96}
        isPending
        embeddedShellFocused
        activeShellPtyId={42}
      />,
      { settings: collapsedSettings, config: {} as Config },
    );

    expect(lastFrame()).not.toContain('click to expand');
    expect(vi.mocked(useMouseEvents).mock.calls.at(-1)?.[1]).toMatchObject({
      isActive: false,
    });
  });
});
