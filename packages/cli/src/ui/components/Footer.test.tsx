/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { render } from 'ink-testing-library';
import { render as inkRender } from 'ink';
import type { DOMElement } from 'ink';
import stripAnsi from 'strip-ansi';
import { EventEmitter } from 'node:events';
import { createRef, type RefObject } from 'react';
import { act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Footer } from './Footer.js';
import {
  ApprovalMode,
  type BackgroundApproval,
} from '@qwen-code/qwen-code-core';
import * as useTerminalSize from '../hooks/useTerminalSize.js';
import * as useStatusLineModule from '../hooks/use-ink-status-line.js';
import * as useMCPHealthModule from '../hooks/useMCPHealth.js';
import { type UIState, UIStateContext } from '../contexts/UIStateContext.js';
import {
  BackgroundTaskViewStateContext,
  type BackgroundTaskViewState,
} from '../contexts/BackgroundTaskViewContext.js';
import type { DialogEntry } from '../hooks/useBackgroundTaskView.js';
import { ConfigContext } from '../contexts/ConfigContext.js';
import { VimModeProvider } from '../contexts/VimModeContext.js';
import { SettingsContext } from '../contexts/SettingsContext.js';
import { KeypressProvider } from '../contexts/KeypressContext.js';
import type { LoadedSettings } from '../../config/settings.js';
import { StreamingState } from '../types.js';

// 【補足】このファイルの役割: Footer コンポーネント（入力欄の下に出る 1〜2 行のステータス行）の
// 単体テスト。Footer はコンテキスト使用率、承認モード（Ask permissions / YOLO 等）、
// 「Enter to steer · Ctrl+Q to queue」等の操作ヒント、キュー済みメッセージ数、
// バックグラウンドタスクのピル（pill: 小さなバッジ表示）、MCP 接続状態、IDE 接続状態、
// スケジュール済みタスク数、ユーザー定義のステータスライン等をまとめて描画する。
// 主な検証観点:
//   1. 状態（UIState / Config）に応じて正しい表示が出る・出ないこと
//   2. 端末幅 80 列でも行が折り返さず、Footer の高さが変わらないこと（レイアウト退行防止）
//   3. ゴールデンスナップショット（__snapshots__ 内の期待出力）と一致すること
// Footer は多くの React Context（設定・Config・キー入力・Vim モード・UI 状態）を読むため、
// テストではそれらの Provider で包んで描画する（下の renderWithWidth / renderAtLayoutWidth）。

// 【補足】端末サイズ・ステータスライン・MCP ヘルス状態を返すフックをモック化し、
// テストごとに戻り値を差し替えられるようにする。vi.mock(パス) を引数なしで呼ぶと
// モジュールの全エクスポートが自動モックになり、vi.mocked() で型付きのモックとして扱える。
vi.mock('../hooks/useTerminalSize.js');
const useTerminalSizeMock = vi.mocked(useTerminalSize.useTerminalSize);

vi.mock('../hooks/use-ink-status-line.js');
const useStatusLineMock = vi.mocked(useStatusLineModule.useStatusLine);

vi.mock('../hooks/useMCPHealth.js');
const useMCPHealthMock = vi.mocked(useMCPHealthModule.useMCPHealth);

// 【補足】core パッケージは本物を使いつつ、自動メモリ（auto memory）の「dream」タスク
// レジストリだけを空のスタブに差し替える。Footer はバックグラウンドタスク表示のために
// このレジストリを購読するが、テストでは常に「タスクなし」にしておきたいため。
// importOriginal() は元モジュールを取得する関数で、...actual で他のエクスポートはそのまま残す。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  const registry = {
    list: vi.fn(() => []),
    subscribe: vi.fn(() => () => {}),
  };
  return {
    ...actual,
    getManagedAutoMemoryDreamTaskRegistry: vi.fn(() => registry),
  };
});

const defaultProps = {
  model: 'gemini-pro',
};

const createMockMemoryManager = () => ({
  subscribe: vi.fn(() => () => {}),
  listTasksByType: vi.fn(() => []),
});

// 【補足】Footer が参照する Config（セッション全体の設定・状態を持つ core のオブジェクト）の
// 最小限のモック。Footer が呼ぶメソッドだけを vi.fn() で用意し、overrides で個別に差し替える。
// contextWindowSize: 131072 はコンテキスト使用率（% context used）の分母になる。
const createMockConfig = (overrides = {}) => ({
  getModel: vi.fn(() => defaultProps.model),
  getDebugMode: vi.fn(() => false),
  getContentGeneratorConfig: vi.fn(() => ({ contextWindowSize: 131072 })),
  getMcpServers: vi.fn(() => ({})),
  getBlockedMcpServers: vi.fn(() => []),
  getProjectRoot: vi.fn(() => '/test/project'),
  getSessionId: vi.fn(() => 'test-session'),
  getMemoryManager: vi.fn(createMockMemoryManager),
  isSafeMode: vi.fn(() => false),
  ...overrides,
});

// 【補足】UIState（画面全体の状態: トークン数、ストリーミング状態、キュー等）のモック。
// lastPromptTokenCount: 100 がコンテキスト使用率の分子になる。末尾の `as UIState` は
// 型アサーション（Java のキャストに近いが実行時チェックはない）で、全項目を埋めずに済ませている。
const createMockUIState = (overrides: Partial<UIState> = {}): UIState =>
  ({
    sessionStats: {
      lastPromptTokenCount: 100,
      sessionId: 'test-session',
      metrics: {
        models: {},
        tools: {
          totalCalls: 0,
          totalSuccess: 0,
          totalFail: 0,
          totalDurationMs: 0,
          totalDecisions: { accept: 0, reject: 0, modify: 0, auto_accept: 0 },
          byName: {},
        },
        files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
      },
    },
    currentModel: 'gemini-pro',
    branchName: undefined,
    memoryFileCount: 0,
    contextFileNames: [],
    showToolDescriptions: false,
    ideContextState: undefined,
    startupIdeConnectionStatus: { state: 'idle' },
    isConfigInitialized: true,
    messageQueue: [],
    ...overrides,
  }) as UIState;

const createMockSettings = (): LoadedSettings =>
  ({
    merged: {
      general: {
        vimMode: false,
      },
    },
  }) as LoadedSettings;

// 【補足】端末幅を指定して Footer を描画する基本ヘルパー。useTerminalSize のモックに幅を
// 返させ、必要な Context Provider で包んで ink-testing-library で描画する。
// 注意: ink-testing-library 自体のレイアウト幅は 100 列固定なので、実際の折り返しまで
// 検証したい場合は下の renderAtLayoutWidth を使う。
const renderWithWidth = (
  width: number,
  uiState: UIState,
  configOverrides = {},
) => {
  useTerminalSizeMock.mockReturnValue({ columns: width, rows: 24 });
  const mockSettings = createMockSettings();
  return render(
    <SettingsContext.Provider value={mockSettings}>
      <ConfigContext.Provider
        value={createMockConfig(configOverrides) as never}
      >
        <KeypressProvider kittyProtocolEnabled={false}>
          <VimModeProvider settings={mockSettings}>
            <UIStateContext.Provider value={uiState}>
              <Footer />
            </UIStateContext.Provider>
          </VimModeProvider>
        </KeypressProvider>
      </ConfigContext.Provider>
    </SettingsContext.Provider>,
  );
};

// 【補足】バックグラウンドタスクのテスト用データ。runningShellEntry は実行中のシェルコマンド、
// pendingApprovalAgentEntry は承認待ち（pendingApprovals）のツール呼び出しを抱えた
// バックグラウンドのサブエージェント。Footer のタスクピルの表示確認に使う。
const runningShellEntry: DialogEntry = {
  kind: 'shell',
  id: 'shell-1',
  shellId: 'shell-1',
  description: 'sleep 100',
  command: 'sleep 100',
  cwd: '/test/project',
  status: 'running',
  startTime: 0,
  outputFile: '/tmp/shell-1.output',
  outputPath: '/tmp/shell-1.output',
  outputOffset: 0,
  notified: false,
  abortController: new AbortController(),
};

const pendingApprovalAgentEntry: DialogEntry = {
  kind: 'agent',
  id: 'agent-1',
  agentId: 'agent-1',
  description: 'background agent',
  isBackgrounded: true,
  status: 'running',
  startTime: 0,
  outputFile: '/tmp/agent-1.jsonl',
  outputOffset: 0,
  notified: false,
  abortController: new AbortController(),
  pendingApprovals: [
    {
      callId: 'call-1',
      name: 'Shell',
      description: 'run call-1',
      confirmationDetails: {
        type: 'exec',
      } as BackgroundApproval['confirmationDetails'],
      respond: async () => {},
      at: 0,
    },
  ],
};

// 【補足】バックグラウンドタスク一覧の表示状態（BackgroundTaskViewState）を作るヘルパー。
// ダイアログは閉じた状態・フォーカスなしで、entries だけを差し替える。
const createBackgroundTaskState = (
  entries: readonly DialogEntry[],
): BackgroundTaskViewState => ({
  entries,
  selectedIndex: 0,
  dialogMode: 'closed',
  dialogOpen: false,
  autoOpened: false,
  pillFocused: false,
  livePanelFocused: false,
  livePanelSelectedIndex: 0,
});

// ink-testing-library hardcodes a 100-column layout buffer regardless of the
// mocked useTerminalSize, so width-sensitive layout regressions cannot be
// reproduced through it. Render through ink directly with a custom stdout so
// the footer lays out at the requested width (DiffDialog.test.tsx pattern).
//
// 日本語
// ink-testing-library は、モックした useTerminalSize に関係なくレイアウト用バッファを
// 100 列に固定しているため、幅に依存するレイアウトの退行をそれ経由では再現できない。
// そこで独自の stdout を渡して ink を直接 render し、Footer が指定した幅で
// レイアウトされるようにする（DiffDialog.test.tsx と同じやり方）。
// 【補足】stdout/stderr/stdin は EventEmitter に必要なプロパティだけを足した偽物
// （ダックタイピング: 型ではなく形が合えば使える）。write() に渡された最後のフレームを
// lastFrame に保持する。containerRef は Footer の外側 Box の参照（テキスト選択範囲用）。
const renderAtLayoutWidth = (
  columns: number,
  uiState: UIState,
  backgroundEntries: readonly DialogEntry[] = [],
  containerRef?: RefObject<DOMElement | null>,
) => {
  useTerminalSizeMock.mockReturnValue({ columns, rows: 24 });
  let lastFrame = '';
  const stdout = Object.assign(new EventEmitter(), {
    columns,
    rows: 24,
    write: (frame: string) => {
      lastFrame = frame;
    },
  });
  const stderr = Object.assign(new EventEmitter(), {
    columns,
    rows: 24,
    write: () => {},
  });
  const stdin = Object.assign(new EventEmitter(), {
    isTTY: true,
    setRawMode: () => {},
    setEncoding: () => {},
    resume: () => {},
    pause: () => {},
    ref: () => {},
    unref: () => {},
    read: () => null,
  });
  const mockSettings = createMockSettings();
  const footer =
    backgroundEntries.length > 0 ? (
      <BackgroundTaskViewStateContext.Provider
        value={createBackgroundTaskState(backgroundEntries)}
      >
        <Footer containerRef={containerRef} />
      </BackgroundTaskViewStateContext.Provider>
    ) : (
      <Footer containerRef={containerRef} />
    );
  const instance = inkRender(
    <SettingsContext.Provider value={mockSettings}>
      <ConfigContext.Provider value={createMockConfig() as never}>
        <KeypressProvider kittyProtocolEnabled={false}>
          <VimModeProvider settings={mockSettings}>
            <UIStateContext.Provider value={uiState}>
              {footer}
            </UIStateContext.Provider>
          </VimModeProvider>
        </KeypressProvider>
      </ConfigContext.Provider>
    </SettingsContext.Provider>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      // debug:true writes the full frame synchronously at the true width
      // instead of throttled cursor-diff output.
      // debug:true にすると、間引かれたカーソル差分出力ではなく、
      // 実際の幅でフレーム全体を同期的に書き出す。
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    },
  );
  return { lastFrame: () => lastFrame, unmount: instance.unmount };
};

describe('<Footer />', () => {
  // 【補足】ワークフローモードの表示確認。ユーザーが永続的に要求したモード
  // （requested）は「Workflow mode: on」として、キーワードで一時的に有効化された状態
  // （workflow active）とは別に表示されること。利用不可（available=false）なら
  // 「(unavailable)」が付く。true/false の 2 パターンを it.each で回している。
  it.each([true, false])(
    'shows persistent requested mode separately from keyword state (available=%s)',
    (available) => {
      const { lastFrame } = renderWithWidth(
        180,
        createMockUIState({ workflowKeywordActive: false }),
        {
          getWorkflowMode: () => ({
            requested: true,
            available,
            effective: available,
          }),
        },
      );
      expect(lastFrame()).toContain(
        available ? 'Workflow mode: on' : 'Workflow mode: on (unavailable)',
      );
      expect(lastFrame()).not.toContain('workflow active');
    },
  );
  beforeEach(() => {
    useStatusLineMock.mockReturnValue({
      lines: [],
      useThemeColors: false,
      respectUserColors: false,
      hideContextIndicator: false,
    });
    // Healthy by default so MCPHealthPill renders null, matching the
    // unconfigured registry the real hook sees in these tests.
    // 既定では「正常」にして MCPHealthPill が null（非表示）になるようにする。
    // これは、このテスト環境で本物のフックが見る「何も設定されていないレジストリ」と同じ状態。
    useMCPHealthMock.mockReturnValue({
      totalCount: 0,
      disconnectedCount: 0,
      connectingCount: 0,
      connectedCount: 0,
    });
  });

  // 【補足】シェル実行サンドボックスの実効ポリシー（要求バックエンド → 実効バックエンド、
  // 強制レベル、ファイルシステムの書き込み可否、ネットワーク可否）がフッターに出ることを確認する。
  // bwrap は Linux のサンドボックスツール bubblewrap のこと。
  it('shows the current runtime tool policy in the footer', () => {
    const { lastFrame } = renderWithWidth(180, createMockUIState(), {
      getShellExecutionSandbox: () => ({
        requestedBackend: 'bwrap',
        effectiveBackend: 'bwrap',
        enforcement: 'full',
        filesystem: 'read-only',
        network: 'closed',
      }),
    });
    expect(lastFrame()).toContain(
      'tools / bwrap → bwrap (full) / read-only / command network: closed',
    );
  });

  // 【補足】containerRef（React の ref: DOM 要素への参照）が Footer の外枠 Box に
  // 結び付けられることを確認する。マウスでのテキスト選択範囲の判定に使われる【推測】。
  it('attaches the selectable-region ref to its outer box', () => {
    const containerRef = createRef<DOMElement>();
    const { unmount } = renderAtLayoutWidth(
      80,
      createMockUIState(),
      [],
      containerRef,
    );

    expect(containerRef.current).not.toBeNull();
    unmount();
  });

  // 【補足】右側にピル（ここでは SANDBOX 環境変数による sandbox 表示）が幅を確保した後、
  // 残りの左カラム幅（110 列 → 99 列）が useStatusLine に渡されることを確認する。
  // 幅が正しく渡らないと、ユーザー定義ステータスラインが右側ピルと重なってしまう。
  // setTimeout(0) を act() で待つのは、レイアウト計測後の再描画（state 更新）を反映させるため。
  // process.env の変更は他テストに漏れないよう finally で必ず元に戻す。
  it('passes the left-column width after a right pill reserves space', async () => {
    const originalSandbox = process.env['SANDBOX'];
    process.env['SANDBOX'] = 'qwen-code-docker';
    useStatusLineMock.mockReturnValue({
      lines: [],
      useThemeColors: false,
      respectUserColors: false,
      hideContextIndicator: true,
    });
    const { unmount } = renderAtLayoutWidth(110, createMockUIState());

    try {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(useStatusLineMock).toHaveBeenCalledWith(false, 99);
    } finally {
      unmount();
      if (originalSandbox === undefined) {
        delete process.env['SANDBOX'];
      } else {
        process.env['SANDBOX'] = originalSandbox;
      }
    }
  });

  // 【補足】以下 2 件: キーワードでワークフローが起動待ちのときだけ「▷ workflow active」が出ること。
  it('shows the "workflow active" indicator when the keyword trigger is armed', () => {
    const { lastFrame } = renderWithWidth(
      120,
      createMockUIState({ workflowKeywordActive: true }),
    );
    expect(lastFrame()).toContain('▷ workflow active');
  });

  it('hides the "workflow active" indicator by default', () => {
    const { lastFrame } = renderWithWidth(120, createMockUIState());
    expect(lastFrame()).not.toContain('workflow active');
  });

  // 【補足】モデル応答中（Responding）は、Enter で応答に割り込み指示（steer）、Ctrl+Q で
  // 次の入力としてキューに積む（queue）操作ができるので、そのヒントが出ることを確認する。
  it('shows steer and queue shortcuts while the model is responding', () => {
    const { lastFrame } = renderWithWidth(
      120,
      createMockUIState({
        streamingState: StreamingState.Responding,
        showAutoAcceptIndicator: ApprovalMode.DEFAULT,
      }),
    );

    expect(lastFrame()).toContain('Enter to steer · Ctrl+Q to queue');
  });

  // 【補足】以下 4 件: キューに積まれたメッセージ数のバッジ「N queued」の表示条件。
  // 複数件・1 件・ストリーミング外でも表示され、空キューでは表示されないこと。
  it('shows a queued-count badge when messages are queued', () => {
    const { lastFrame } = renderWithWidth(
      120,
      createMockUIState({
        streamingState: StreamingState.Responding,
        messageQueue: ['first queued', 'second queued'],
      }),
    );

    expect(lastFrame()).toContain('2 queued');
  });

  it('shows the queued-count badge for a single queued message', () => {
    const { lastFrame } = renderWithWidth(
      120,
      createMockUIState({
        streamingState: StreamingState.Responding,
        messageQueue: ['only queued'],
      }),
    );

    expect(lastFrame()).toContain('1 queued');
  });

  it('shows the queued-count badge outside streaming', () => {
    const { lastFrame } = renderWithWidth(
      120,
      createMockUIState({ messageQueue: ['waiting'] }),
    );

    expect(lastFrame()).toContain('1 queued');
  });

  it('hides the queued-count badge when the queue is empty', () => {
    const { lastFrame } = renderWithWidth(
      120,
      createMockUIState({ messageQueue: [] }),
    );

    expect(lastFrame()).not.toContain('queued');
  });

  it.each([ApprovalMode.AUTO, ApprovalMode.DEFAULT])(
    'keeps the hint row on one line at 80 columns with %s, a queued message, active pills, and a pending skill review',
    (mode) => {
      // Regression (R2-1/R2-2 of the #8667 review): with Responding + the
      // approval-mode indicator + a non-empty queue, the badge had no `wrap`
      // prop, so the shrinkable hint row wrapped and the badge's tail dangled
      // on a second footer line, varying the footer height mid-turn. The
      // skill-pending indicator shares the row and needs the same guard
      // (R3-1 of the #8667 review), and so do the two pills — the badge's
      // ~12 columns of width pressure wraps their unguarded labels onto a
      // second line once the queue is non-empty (R4-1 of the #8667 review).
      //
      // 日本語
      // 退行テスト（#8667 のレビュー指摘 R2-1/R2-2）: Responding 状態 + 承認モード表示 +
      // 空でないキューのとき、バッジに `wrap` プロパティがなかったため、縮むヒント行が
      // 折り返し、バッジの末尾がフッターの 2 行目にはみ出して、ターン途中でフッターの
      // 高さが変わっていた。スキル保留表示も同じ行にあるので同じ対策が必要（R3-1）。
      // 2 つのピルも同様で、キューが空でないとバッジの約 12 列分の幅圧迫により、
      // 対策のないピルのラベルが 2 行目に折り返してしまう（R4-1）。
      // 【補足】フッターの高さが変わると入力欄より上の画面全体がガタつく（レイアウトシフト）ため、
      // 「80 列でも必ず 1 行」を全要素を詰め込んだ最悪ケースで検証している。
      useMCPHealthMock.mockReturnValue({
        totalCount: 1,
        disconnectedCount: 1,
        connectingCount: 0,
        connectedCount: 0,
      });
      const { lastFrame, unmount } = renderAtLayoutWidth(
        80,
        createMockUIState({
          streamingState: StreamingState.Responding,
          showAutoAcceptIndicator: mode,
          messageQueue: ['queued message'],
          skillReviewPending: {
            taskId: 'test-task',
            skills: [
              {
                name: 'test-skill',
                description: 'a skill awaiting review',
                stagedManifestPath: '/tmp/test-skill/SKILL.md',
              },
            ],
          },
        }),
        [runningShellEntry],
      );
      try {
        // Trim trailing spaces/tabs per line only: `\s` also matches `\n`,
        // which would absorb a trailing blank row and mask height growth.
        // 各行末のスペース・タブだけを削る。`\s` だと `\n` にもマッチし、
        // 末尾の空行を吸収して高さの増加を見逃してしまうため。
        const lines = stripAnsi(lastFrame())
          .split('\n')
          .map((line) => line.replace(/[ \t]+$/u, ''));
        expect(lines).toHaveLength(1);
        // On win32 the auto-accept indicator renders '(tab to cycle)'
        // instead of '(shift + tab to cycle)'; the 8 columns it gives back
        // shift Yoga's proportional shrink by one column, truncating the
        // hint one character earlier. Pin each platform's deterministic
        // rendering so any further truncation fails its lane (the win32
        // spelling stays a substring of the POSIX one, so a future change
        // that restores the full hint does not fail this assertion).
        // win32 では自動承認インジケーターが '(shift + tab to cycle)' ではなく
        // '(tab to cycle)' と描画される。それで空く 8 列のせいで Yoga（Ink のレイアウト
        // エンジン）の比率による縮小が 1 列ずれ、ヒントが 1 文字早く切り詰められる。
        // プラットフォームごとの決まった描画結果を固定し、それ以上切り詰められたら
        // 失敗するようにする（win32 の綴りは POSIX 版の部分文字列なので、将来ヒント全体が
        // 表示されるよう直ってもこのアサーションは失敗しない）。
        if (process.platform === 'win32') {
          expect(lines[0]).toContain('Enter to steer · Ctrl+Q to queu');
        } else {
          expect(lines[0]).toContain('Enter to steer · Ctrl+Q to queue');
        }
        expect(lines[0]).toContain('⏳ 1');
      } finally {
        unmount();
      }
    },
  );

  it('keeps the hint row on one line at 80 columns when a parked approval shares it with a queued message', () => {
    // Regression (R5-1 of the #8667 review): the pill's "needs approval"
    // node renders only for agent/workflow entries with parked approvals,
    // which the shell-entry case above never exercises. Without
    // wrap="truncate" on that node, the overflowing row wraps it onto a
    // second footer line.
    // 退行テスト（#8667 のレビュー指摘 R5-1）: ピルの「needs approval」ノードは、
    // 承認待ちを抱えた agent/workflow エントリのときだけ描画されるため、上のシェル
    // エントリのケースでは検証できない。そのノードに wrap="truncate" がないと、
    // はみ出した行がそれをフッターの 2 行目に折り返してしまう。
    const { lastFrame, unmount } = renderAtLayoutWidth(
      80,
      createMockUIState({
        streamingState: StreamingState.Responding,
        messageQueue: ['queued message'],
      }),
      [pendingApprovalAgentEntry],
    );
    try {
      const lines = stripAnsi(lastFrame())
        .split('\n')
        .map((line) => line.replace(/[ \t]+$/u, ''));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('⏳ 1');
      // The approval node is the only `⚠` source in this state, so its
      // presence proves the node rendered before the row truncated it.
      // この状態で `⚠` を出すのは承認ノードだけなので、それがあれば、行が切り詰められる
      // 前に承認ノードが描画されたことの証明になる。
      expect(lines[0]).toContain('⚠');
    } finally {
      unmount();
    }
  });

  it('uses a distinct badge glyph from the DEFAULT approval indicator', () => {
    // Regression (R2-3 of the #8667 review): the badge reused `⏸`, the
    // DEFAULT approval-mode icon, so the same row rendered two `⏸` glyphs
    // with different meanings.
    // 退行テスト（#8667 のレビュー指摘 R2-3）: キュー数バッジが DEFAULT 承認モードの
    // アイコン `⏸` を流用していたため、同じ行に意味の異なる `⏸` が 2 つ並んでいた。
    // 【補足】現在のバッジは `⏳` を使うので、`⏸` は 1 個だけであることを確認する。
    const { lastFrame } = renderWithWidth(
      120,
      createMockUIState({
        showAutoAcceptIndicator: ApprovalMode.DEFAULT,
        messageQueue: ['waiting'],
      }),
    );
    const frame = stripAnsi(lastFrame()!);
    expect(frame).toContain('⏸ Ask permissions');
    expect(frame).toContain('⏳ 1 queued');
    expect(frame.match(/⏸/gu)).toHaveLength(1);
  });

  // 【補足】ストリーミング中でも、操作ヒントと承認モード表示（YOLO mode）が併存すること。
  it('shows mode indicator alongside steering hint during streaming', () => {
    const { lastFrame } = renderWithWidth(
      120,
      createMockUIState({
        streamingState: StreamingState.Responding,
        showAutoAcceptIndicator: ApprovalMode.YOLO,
      }),
    );

    const frame = lastFrame()!;
    expect(frame).toContain('Enter to steer · Ctrl+Q to queue');
    expect(frame).toContain('YOLO mode');
  });

  // 【補足】以下 3 件: 起動時に遅延して行う IDE（VS Code 等）接続の状態表示。
  // 接続中は「IDE connecting...」、失敗時は理由付きで表示し、成功したら消えて通常のヒントに戻る。
  it('shows deferred IDE connection progress', () => {
    const { lastFrame } = renderWithWidth(
      120,
      createMockUIState({
        startupIdeConnectionStatus: { state: 'connecting' },
      }),
    );

    expect(lastFrame()).toContain(
      'IDE connecting... context may be unavailable',
    );
  });

  it('shows deferred IDE connection failures', () => {
    const { lastFrame } = renderWithWidth(
      120,
      createMockUIState({
        startupIdeConnectionStatus: {
          state: 'failed',
          message: 'ide_connect timed out after 10000ms',
        },
      }),
    );

    expect(lastFrame()).toContain(
      'IDE connection unavailable: ide_connect timed out after 10000ms',
    );
  });

  it('hides the deferred IDE status after connection succeeds', () => {
    const { lastFrame } = renderWithWidth(
      120,
      createMockUIState({
        startupIdeConnectionStatus: { state: 'connected' },
      }),
    );

    expect(lastFrame()).not.toContain('IDE connecting');
    expect(lastFrame()).not.toContain('IDE connection unavailable');
    expect(lastFrame()).toContain('? for shortcuts');
  });

  // 【補足】cron（定期実行）機能が有効なとき、スケジュール済みタスク数が表示されること。
  // \uFE0E は直前の記号を絵文字ではなくテキストとして表示させる異体字セレクタ。
  it('shows the active scheduled task count', () => {
    const { lastFrame } = renderWithWidth(120, createMockUIState(), {
      isCronEnabled: vi.fn(() => true),
      getCronScheduler: vi.fn(() => ({ size: 2 })),
    });
    expect(lastFrame()).toContain('◎\uFE0E 2 scheduled tasks');
  });

  // 【補足】タスク数はマウント後もポーリング（約 1 秒ごと）で更新されることを確認する。
  // get size() はゲッターで、schedulerSize 変数を書き換えるとスケジューラの size が変わる。
  // 偽タイマーで 1 秒進めるたびに表示が 0 → 1 件 → 0 件（非表示）と追従するかを見る。
  it('refreshes the scheduled task count after mount', async () => {
    vi.useFakeTimers();
    let schedulerSize = 0;
    let unmount: (() => void) | undefined;
    const scheduler = {
      get size() {
        return schedulerSize;
      },
    };
    try {
      const renderResult = renderWithWidth(120, createMockUIState(), {
        isCronEnabled: vi.fn(() => true),
        getCronScheduler: vi.fn(() => scheduler),
      });
      unmount = renderResult.unmount;
      const { lastFrame } = renderResult;
      expect(lastFrame()).not.toContain('scheduled task');

      schedulerSize = 1;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(lastFrame()).toContain('◎\uFE0E 1 scheduled task');

      schedulerSize = 0;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(lastFrame()).not.toContain('scheduled task');
    } finally {
      unmount?.();
      vi.useRealTimers();
    }
  });

  // 【補足】DEFAULT 承認モード（ツール実行前に毎回確認）では「⏸ Ask permissions」が出て、
  // その分「? for shortcuts」のヒントは出ないこと。
  it('shows the default approval mode badge when in DEFAULT mode', () => {
    const { lastFrame } = renderWithWidth(
      120,
      createMockUIState({
        showAutoAcceptIndicator: ApprovalMode.DEFAULT,
      }),
    );
    const frame = lastFrame()!;
    expect(frame).toContain('⏸');
    expect(frame).toContain('Ask permissions');
    expect(frame).not.toContain('? for shortcuts');
  });

  // 【補足】以下 3 件: 作業ディレクトリやブランチ名は Footer に出さないこと、
  // コンテキスト使用率が「N% context used」で出ること、狭い端末（100 列未満）では
  // 「N%」だけの短縮表示になること。
  it('does not display the working directory or branch name', () => {
    const { lastFrame } = renderWithWidth(120, createMockUIState());
    expect(lastFrame()).not.toMatch(/\(.*\*\)/);
  });

  it('displays the context percentage', () => {
    const { lastFrame } = renderWithWidth(120, createMockUIState());
    expect(lastFrame()).toMatch(/\d+(\.\d+)?% context used/);
  });

  it('displays the abbreviated context percentage on narrow terminal', () => {
    const { lastFrame } = renderWithWidth(99, createMockUIState());
    expect(lastFrame()).toMatch(/\d+%/);
  });

  // 【補足】ユーザー定義ステータスライン（設定でコマンドを指定し、その出力をフッターに表示する
  // 機能）の描画確認。複数行表示、折り返しても最大 2 行で打ち切り、表示中は
  // 「? for shortcuts」を隠す、ユーザー指定の ANSI カラーを尊重する、
  // hideContextIndicator でコンテキスト使用率を隠す、の各挙動を検証する。
  describe('status line rendering', () => {
    it('renders multi-line status line output', () => {
      useStatusLineMock.mockReturnValue({
        lines: ['model-name (main) ctx:34%', '████░░░░ 34% context'],
        useThemeColors: false,
        respectUserColors: false,
        hideContextIndicator: false,
      });
      const { lastFrame } = renderWithWidth(120, createMockUIState());
      const frame = lastFrame()!;
      expect(frame).toContain('model-name (main) ctx:34%');
      expect(frame).toContain('████░░░░ 34% context');
    });

    it('wraps long status line output without growing past two lines', () => {
      const longLine = [
        'visible-start',
        ...Array.from({ length: 40 }, (_, index) => `chunk-${index}`),
        'hidden-tail',
      ].join(' ');
      useStatusLineMock.mockReturnValue({
        lines: [longLine],
        useThemeColors: false,
        respectUserColors: false,
        hideContextIndicator: false,
      });
      const { lastFrame } = renderWithWidth(16, createMockUIState());
      const frame = lastFrame()!;
      expect(frame).toContain('visible-start');
      expect(frame).toContain('chunk-10');
      expect(frame).not.toContain('hidden-tail');
      expect(frame).not.toContain('? for shortcuts');
    });

    it('clips later status line entries after wrapped output reaches two lines', () => {
      const longLine = [
        'first-line-start',
        ...Array.from({ length: 40 }, (_, index) => `part-${index}`),
        'first-line-tail',
      ].join(' ');
      useStatusLineMock.mockReturnValue({
        lines: [longLine, 'second-status-line'],
        useThemeColors: false,
        respectUserColors: false,
        hideContextIndicator: false,
      });
      const { lastFrame } = renderWithWidth(16, createMockUIState());
      const frame = lastFrame()!;
      expect(frame).toContain('first-line-start');
      expect(frame).not.toContain('first-line-tail');
      expect(frame).not.toContain('second-status-line');
      expect(frame).not.toContain('? for shortcuts');
    });

    it('suppresses hint when status line is active', () => {
      useStatusLineMock.mockReturnValue({
        lines: ['status info'],
        useThemeColors: false,
        respectUserColors: false,
        hideContextIndicator: false,
      });
      const { lastFrame } = renderWithWidth(120, createMockUIState());
      expect(lastFrame()).not.toContain('? for shortcuts');
    });

    it('renders status line with respectUserColors enabled', () => {
      useStatusLineMock.mockReturnValue({
        lines: ['\x1b[38;2;99;102;241m🤖 qwen\x1b[0m'],
        useThemeColors: false,
        respectUserColors: true,
        hideContextIndicator: false,
      });
      const { lastFrame } = renderWithWidth(120, createMockUIState());
      const frame = lastFrame()!;
      expect(frame).toContain('🤖 qwen');
    });

    it('hides context indicator when hideContextIndicator is true', () => {
      useStatusLineMock.mockReturnValue({
        lines: [],
        useThemeColors: false,
        respectUserColors: false,
        hideContextIndicator: true,
      });
      const { lastFrame } = renderWithWidth(120, createMockUIState());
      expect(lastFrame()).not.toMatch(/\d+(\.\d+)?% context used/);
    });
  });

  // 【補足】Config 初期化中（MCP サーバー接続などの起動処理中）はヒントの代わりに
  // 「Initializing...」を出し、初期化完了後はヒントに戻ることを確認する。
  describe('config init message', () => {
    it('shows init status in place of the hint while config is initializing', () => {
      const { lastFrame } = renderWithWidth(
        120,
        createMockUIState({ isConfigInitialized: false }),
      );
      const frame = lastFrame()!;
      expect(frame).toContain('Initializing...');
      expect(frame).not.toContain('? for shortcuts');
    });

    it('falls back to the hint once config is initialized', () => {
      const { lastFrame } = renderWithWidth(
        120,
        createMockUIState({ isConfigInitialized: true }),
      );
      const frame = lastFrame()!;
      expect(frame).not.toContain('Initializing...');
      expect(frame).toContain('? for shortcuts');
    });

    // Init progress is more useful than zero layout shift: we show it even
    // when a custom status line is active, accepting that the row shrinks
    // by one line once init completes. Still strictly better than the
    // original bug (a 2-row residual above the input in the default case).
    // レイアウトのずれをゼロにすることより、初期化の進捗を見せる方が有用と判断した。
    // カスタムのステータスラインが有効な場合でも初期化状態を表示し、初期化完了時に
    // 行が 1 行縮むことは受け入れる。それでも元のバグ（既定のケースで入力欄の上に
    // 2 行分の残骸が残る）よりは確実に良い。
    it('shows init status even when a custom status line is active', () => {
      useStatusLineMock.mockReturnValue({
        lines: ['model-name ctx:34%'],
        useThemeColors: false,
        respectUserColors: false,
        hideContextIndicator: false,
      });
      const { lastFrame } = renderWithWidth(
        120,
        createMockUIState({ isConfigInitialized: false }),
      );
      const frame = lastFrame()!;
      expect(frame).toContain('model-name ctx:34%');
      expect(frame).toContain('Initializing...');
    });
  });

  // 【補足】ゴールデンスナップショット: 広い端末（120 列）と狭い端末（79 列）での
  // フッター全体の出力を __snapshots__ に保存した期待値と比較する。意図した表示変更なら
  // `npx vitest run ... --update` でスナップショットを更新する。
  describe('footer rendering (golden snapshots)', () => {
    it('renders complete footer on wide terminal', () => {
      const { lastFrame } = renderWithWidth(120, createMockUIState());
      expect(lastFrame()).toMatchSnapshot('complete-footer-wide');
    });

    it('renders complete footer on narrow terminal', () => {
      const { lastFrame } = renderWithWidth(79, createMockUIState());
      expect(lastFrame()).toMatchSnapshot('complete-footer-narrow');
    });
  });
});
