/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

/**
 * Tests for the restored OpenTUI footer + responding indicator: the status-line
 * render, the responding spinner that shows only while a turn is in flight, and
 * the confirmation waiting status.
 *
 * 日本語
 * 復元された OpenTUI のフッターと応答中インジケーターのテスト。ステータスライン（状態表示行）の描画、
 * ターン（モデルとの 1 往復）の処理中だけ表示される応答中スピナー、そして確認待ち状態の表示を検証する。
 */

// 【補足】このファイルの役割: opentui-footer.tsx の 2 つのコンポーネントのテスト。
//   - OpenTuiLoadingIndicator: 応答中のスピナー・経過秒数・推定トークン数・「esc to cancel」の行
//   - OpenTuiFooter: 画面最下部のフッター。ステータスライン（プロジェクト名・git ブランチ・モデル・
//     コンテキスト使用率など）と、ヒント行（Enter to steer / 承認モード / キュー件数 / シェルモード /
//     終了確認メッセージなど）を表示する
// 多くのテストは ink 版（従来 UI）のフッターと同じ表示・優先順位・色になっているかを確認する
// 「parity（同等性）」テスト。後半にはスクリーンリーダーモード時の読み上げ用表示のテストもある。
// 時間で動く部分（スピナー、経過秒数）は vi.useFakeTimers() で時間を手動で進めて検証する。

import { beforeEach, describe, it, expect, vi } from 'vitest';
import { act, render } from '@testing-library/react';

// theme.ts builds a SyntaxStyle at module scope, which needs the OpenTUI
// native FFI — unavailable in the test runtime. Stub the graphics surface.
// theme.ts はモジュール読み込み時に SyntaxStyle を作るが、それには OpenTUI のネイティブ FFI が
// 必要で、テスト実行環境では使えない。そのため描画まわりの API をスタブ化する。
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));

// 【補足】モック間で共有する状態（vi.hoisted で vi.mock より先に評価される）。
//   - state.dimensions: useTerminalDimensions() が返す端末サイズ（幅による折り返し・省略のテスト用）
//   - state.gitBranch / promptTokens: ステータスラインに渡す git ブランチ名と直近のプロンプトトークン数
//   - buildJsxRuntime: OpenTUI の box/text を div/span に置き換える JSX ランタイム。OpenTUI の text は
//     `content` prop でも中身を受け取るため、children より content を優先して表示する
//   - styleText: ステータスライン文字列の色付け関数のスパイ（どの色で塗られたかを検査する）
const mocks = vi.hoisted(() => {
  const state = {
    dimensions: { width: 110, height: 40 },
    gitBranch: 'main' as string | undefined,
    promptTokens: 0,
  };
  async function buildJsxRuntime() {
    const React = await import('react');
    const jsx = (
      type: unknown,
      props: { children?: unknown; content?: unknown; key?: React.Key } | null,
      key?: React.Key,
    ) => {
      const config = key === undefined ? props : { ...props, key };
      const children = (config?.content ??
        config?.children ??
        null) as React.ReactNode;
      if (type === 'box' || type === 'text') {
        // jsdom drops unknown props, so the colour-bearing opentui attributes
        // are surfaced as data-* for assertions to pin.
        // jsdom は未知の属性を捨てるので、色を持つ OpenTUI の属性を data-* として出し、
        // テストのアサーションで確認できるようにする。
        const dom: Record<string, unknown> = key === undefined ? {} : { key };
        const source = (config ?? {}) as Record<string, unknown>;
        for (const name of ['fg', 'bg', 'borderColor', 'attributes', 'id']) {
          if (source[name] !== undefined) dom[`data-${name}`] = source[name];
        }
        return React.createElement(
          type === 'box' ? 'div' : 'span',
          dom,
          children,
        );
      }
      return React.createElement(
        type as React.ElementType,
        config as Record<string, unknown>,
        children,
      );
    };
    return { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: React.Fragment };
  }
  return {
    state,
    buildJsxRuntime,
    styleText: vi.fn(
      (value: string, _style: { color?: string; dim: boolean }) => value,
    ),
  };
});

vi.mock('@opentui/react', () => ({
  useTerminalDimensions: () => mocks.state.dimensions,
}));
vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());

vi.mock('./status-line-text.js', () => ({
  statusLineStyledText: mocks.styleText,
}));

import { ApprovalMode } from '@qwen-code/qwen-code-core';
import type { Config } from '@qwen-code/qwen-code-core';
import {
  SPINNER_FRAMES,
  SPINNER_INTERVAL_MS,
  WAITING_SPINNER_FRAME,
} from '../constants.js';
import {
  OpenTuiFooter,
  OpenTuiLoadingIndicator,
  type OpenTuiFooterProps,
} from './opentui-footer.js';
import {
  buildStatusLinePresetLines,
  DEFAULT_STATUS_LINE_PRESET_CONFIG,
} from '../statusLinePresets.js';
import { getPreviewData } from '../status-line-model.js';
import { StreamingState } from '../types.js';
import type { LoadedSettings } from '../../config/settings.js';
import { C } from './theme.js';

// 【補足】描画結果の span（= OpenTUI の text）を配列で返すヘルパー。
function renderedSpans(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll('span')];
}

/** The indicator's first text cell is the spinner's own 2-column box. （インジケーターの最初のテキストセルは、スピナー専用の 2 桁幅のボックス） */
function spinnerCell(container: HTMLElement): string {
  return (container.querySelector('span')?.textContent ?? '').trim();
}

function fakeConfig(overrides: Partial<Config> = {}): Config {
  return {
    getTargetDir: () => '/home/user/projects/qwen-code',
    getCliVersion: () => '1.0.0',
    getModelDisplayName: () => 'qwen3-coder-plus',
    getContentGeneratorConfig: () => ({ contextWindowSize: 1_000_000 }),
    ...overrides,
  } as unknown as Config;
}

// 【補足】テスト用のラッパーコンポーネント。必須の config と streaming 以外の props は省略可能にし、
// sessionStats とステータスライン（statusLine）の既定値を本番と同じ部品
// （buildStatusLinePresetLines + getPreviewData）で組み立ててから OpenTuiFooter に渡す。
// `Pick<T, K> & Partial<T>` は「T のうち K は必須、それ以外は任意」という型の作り方。
function Footer(
  props: Pick<OpenTuiFooterProps, 'config' | 'streaming'> &
    Partial<OpenTuiFooterProps>,
) {
  const sessionStats =
    props.sessionStats ??
    ({
      sessionId: 'session-test',
      lastPromptTokenCount: mocks.state.promptTokens,
      metrics: {
        models: {},
        tools: { totalCalls: 0 },
        files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
      },
    } as OpenTuiFooterProps['sessionStats']);
  const statusLine = props.statusLine ?? {
    lines: buildStatusLinePresetLines(
      DEFAULT_STATUS_LINE_PRESET_CONFIG,
      getPreviewData(props.config, {
        sessionStats,
        branchName: mocks.state.gitBranch,
        streamingState: props.streaming
          ? StreamingState.Responding
          : StreamingState.Idle,
      }),
    ),
    useThemeColors: true,
    respectUserColors: false,
    hideContextIndicator: false,
  };
  return (
    <OpenTuiFooter
      settings={{ merged: {} } as LoadedSettings}
      activeWorktree={null}
      {...props}
      statusLine={statusLine}
      sessionStats={sessionStats}
    />
  );
}

// 【補足】応答中インジケーター。streaming（ターン処理中）のときだけ
// 「スピナー (経過秒 · ↓ 推定トークン数 · esc to cancel)」を表示する。
describe('OpenTuiLoadingIndicator', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.state.dimensions = { width: 110, height: 40 };
  });

  it('renders nothing when not streaming', () => {
    const { container } = render(<OpenTuiLoadingIndicator streaming={false} />);
    expect(container.textContent).toBe('');
  });

  it('shows the spinner row with an esc-to-cancel hint while streaming', () => {
    const { container } = render(<OpenTuiLoadingIndicator streaming />);
    expect(container.textContent).toContain('esc to cancel');
    expect(container.textContent).toContain('(0s');
  });

  it('advances the spinner frame while the turn is in flight', () => {
    const { container } = render(<OpenTuiLoadingIndicator streaming />);
    expect(spinnerCell(container)).toBe(SPINNER_FRAMES[0]);
    act(() => {
      vi.advanceTimersByTime(SPINNER_INTERVAL_MS * 3);
    });
    expect(spinnerCell(container)).toBe(SPINNER_FRAMES[3]);
  });

  it("holds ink's static frame once a call is parked on a confirmation", () => {
    // Parked, not idle: the shell renders this row with the turn still in
    // flight, so every tick source has to be off on `waiting` alone.
    // 待機中（parked）であってアイドルではない。アプリシェルはターンが処理中のままこの行を描画するので、
    // `waiting` だけを条件にして、時間で動くもの（タイマー）をすべて止めなければならない。
    // 【補足】ツール実行の確認ダイアログでユーザーの返答を待っている状態。スピナーが回り続けると
    // 何か処理が進んでいるように見えてしまうので、ink と同じ静止フレームを表示する。
    const { container } = render(<OpenTuiLoadingIndicator streaming waiting />);
    // The frame stays put because no tick exists to move it, not because the
    // next tick happens to draw the same glyph.
    // フレームが動かないのは「動かすタイマーが存在しない」からであり、「次の描画がたまたま同じ字形だった」
    // からではない（それを vi.getTimerCount() === 0 で確かめる）。
    expect(vi.getTimerCount()).toBe(0);
    expect(container.textContent).toContain('Waiting for user confirmation...');
    // ink drops the cancel suffix here: there is no in-flight request to cancel.
    // ink はここで「esc to cancel」を付けない。キャンセルすべき通信中のリクエストが無いため。
    expect(container.textContent).not.toContain('esc to cancel');
    act(() => {
      vi.advanceTimersByTime(SPINNER_INTERVAL_MS * 20);
    });
    expect(spinnerCell(container)).toBe(WAITING_SPINNER_FRAME);
  });

  // 【補足】スクリーンリーダーモードでは表示を固定文言「Working. Escape to cancel.」にし、タイマーも作らない。
  // 毎秒表示が変わると読み上げソフトが毎回読み直してしまうため。
  it('installs no tick source in screen-reader mode, whose text cannot change', () => {
    const chars = { current: 0 };
    const view = render(
      <OpenTuiLoadingIndicator
        screenReader
        streaming
        streamingCharsRef={chars}
      />,
    );
    expect(vi.getTimerCount()).toBe(0);
    chars.current = 400;
    act(() => {
      vi.advanceTimersByTime(20000);
    });
    expect(view.container.textContent).toBe('Working. Escape to cancel.');
  });

  it('resumes the elapsed counter a parked call paused instead of restarting it', () => {
    const { container, rerender } = render(
      <OpenTuiLoadingIndicator streaming />,
    );
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(container.textContent).toContain('(3s');
    rerender(<OpenTuiLoadingIndicator streaming waiting />);
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    rerender(<OpenTuiLoadingIndicator streaming />);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    // Four, not one: a pause that read as "inactive" would reset the accumulated
    // elapsed on the way back, and the row would report a turn that has been
    // running for half a minute as four seconds old.
    // 1 ではなく 4 になること。待機（pause）を「非アクティブ」と解釈すると、戻るときに累積経過時間が
    // リセットされてしまい、この行は 30 秒以上動いているターンを（4 秒どころか）経過直後のように報告してしまう。
    // 【補足】期待値の意味: 待機中の 30 秒は数えず、再開時は続きから数える = 3 秒 + 1 秒 = 4 秒。
    // 英語原文の末尾「as four seconds old」は文意が取りにくいが、テストの期待値（4s）はこの解釈と一致する。
    expect(container.textContent).toContain('(4s');
  });

  // 【補足】ink にある「おもしろ待機フレーズ」のローテーションは表示せず、タイマーはスピナー用と
  // 経過秒数用の 2 つだけであることを確認する（余計なタイマー = 余計な再描画を防ぐ）。
  it('renders no rotating loading phrase while streaming and installs only spinner + elapsed timers', () => {
    const { container } = render(<OpenTuiLoadingIndicator streaming />);
    expect(container.textContent).toBe(
      `${SPINNER_FRAMES[0]}(0s · esc to cancel)`,
    );
    expect(vi.getTimerCount()).toBe(2);
  });

  it('ticks the elapsed counter once per second', () => {
    const { container } = render(<OpenTuiLoadingIndicator streaming />);
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(container.textContent).toContain('(3s');
  });

  it('truncates the waiting text on a narrow terminal', () => {
    mocks.state.dimensions = { width: 20, height: 40 };
    const { container } = render(<OpenTuiLoadingIndicator streaming waiting />);
    const text = container.textContent ?? '';
    expect(text).toContain('…');
    expect(text).not.toContain('confirmation...');
  });

  // 【補足】受信した文字数からトークン数を概算する（400 文字 → 100 トークン、つまり 4 文字 ≒ 1 トークン）。
  // 矢印は受信中なら ↓、まだ内容が届いていない（送信側）なら ↑。文字数 0 や狭い端末ではトークン表示を省く。
  // streamingCharsRef は React の ref と同じ `{ current }` 形で、再描画なしに値を更新できる。
  it('estimates tokens from the streamed character count', () => {
    const { container } = render(
      <OpenTuiLoadingIndicator
        streaming
        streamingCharsRef={{ current: 400 }}
        isReceivingContent
      />,
    );
    expect(container.textContent).toContain('↓ 100 tokens');
  });

  it('points the arrow up while no content has arrived yet', () => {
    const { container } = render(
      <OpenTuiLoadingIndicator
        streaming
        streamingCharsRef={{ current: 400 }}
        isReceivingContent={false}
      />,
    );
    expect(container.textContent).toContain('↑ 100 tokens');
  });

  it('omits the token segment until characters have streamed', () => {
    const { container } = render(
      <OpenTuiLoadingIndicator streaming streamingCharsRef={{ current: 0 }} />,
    );
    expect(container.textContent).not.toContain('tokens');
  });

  it('omits the token segment on a narrow terminal, like ink', () => {
    mocks.state.dimensions = { width: 40, height: 40 };
    const { container } = render(
      <OpenTuiLoadingIndicator
        streaming
        streamingCharsRef={{ current: 400 }}
      />,
    );
    expect(container.textContent).not.toContain('tokens');
    expect(container.textContent).toBe(
      `${SPINNER_FRAMES[0]}(0s · esc to cancel)`,
    );
    // With no phrase, spinner and suffix stay in one row (single child row inside outer box).
    // 待機フレーズが無いので、スピナーと後続の表示は 1 行に収まる（外側の box の中に子の行が 1 つだけ）。
    expect(container.firstElementChild?.children).toHaveLength(1);
  });
});

// 【補足】フッター本体のテスト。ステータスライン（1〜2 行）とヒント行の内容・順序・色・
// 端末幅による折り返し/省略、そしてスクリーンリーダーモードの表示を検証する。
describe('OpenTuiFooter', () => {
  // 【補足】ワークフローモードは、保存された設定で有効（requested）なら、実行環境が対応していなくても
  // 「on (unavailable)」として表示する（設定が無視されていることをユーザーに知らせるため）。
  it.each([true, false])(
    'shows saved mode even when capability is unavailable (%s)',
    (available) => {
      const { container } = render(
        <Footer
          config={fakeConfig({
            getWorkflowMode: () => ({
              requested: true,
              available,
              effective: available,
            }),
          })}
          streaming={false}
        />,
      );
      expect(container.textContent).toContain(
        available ? 'Workflow mode: on' : 'Workflow mode: on (unavailable)',
      );
    },
  );
  // 【補足】Vim モード表示（-- NORMAL -- 等）はヒント行の枠を使い、シェルモードや steer ヒントより優先、
  // ただし終了確認（Press Ctrl+C again to exit.）よりは下位であることを確認する。
  it.each(['NORMAL', 'INSERT'] as const)(
    'shows %s in the existing hint slot below exit warnings',
    (vimMode) => {
      const { container, rerender } = render(
        <Footer
          config={fakeConfig()}
          streaming={true}
          shellModeActive={true}
          vimMode={vimMode}
        />,
      );
      expect(container.textContent).toContain(`-- ${vimMode} --`);
      expect(container.textContent).not.toContain('shell mode enabled');
      expect(container.textContent).not.toContain('Enter to steer');
      rerender(
        <Footer
          config={fakeConfig()}
          streaming={true}
          vimMode={vimMode}
          exitHint="Press Ctrl+C again to exit."
        />,
      );
      expect(container.textContent).toContain('Press Ctrl+C again to exit.');
      expect(container.textContent).not.toContain(`-- ${vimMode} --`);
    },
  );

  beforeEach(() => {
    mocks.state.promptTokens = 0;
    mocks.styleText.mockClear();
    mocks.state.gitBranch = 'main';
    mocks.state.dimensions = { width: 110, height: 40 };
  });

  // 【補足】シェル実行のサンドボックス設定（バックエンド bwrap、読み取り専用 FS、ネットワーク遮断など）を
  // フッターに要約表示することを確認する。
  it('shows the current runtime tool policy without an environment marker', () => {
    const config = fakeConfig({
      getShellExecutionSandbox: () =>
        ({
          filesystem: 'read-only',
          network: 'closed',
          effectiveBackend: 'bwrap',
          enforcement: 'full',
        }) as ReturnType<Config['getShellExecutionSandbox']>,
    });
    const { container } = render(<Footer config={config} streaming={false} />);
    expect(container.textContent).toContain(
      'tools / auto → bwrap (full) / read-only / command network: closed',
    );
  });

  it('wraps the status row onto a second line instead of truncating it', () => {
    mocks.state.dimensions = { width: 50, height: 40 };
    const { container } = render(
      <Footer
        config={fakeConfig()}
        streaming={false}
        statusLine={{
          lines: ['➜ qwen-code · my-session · git:(main) · qwen3-coder-plus'],
          useThemeColors: true,
          respectUserColors: false,
          hideContextIndicator: false,
        }}
      />,
    );
    const rows = [...container.querySelectorAll('span')].map(
      (row) => row.textContent ?? '',
    );
    expect(rows).toEqual([
      '➜ qwen-code · my-session · git:(main) · ',
      'qwen3-coder-plus',
    ]);
    expect(container.textContent).not.toContain('…');
  });

  it('caps the status row at two lines like ink’s overflow-hidden box', () => {
    mocks.state.dimensions = { width: 40, height: 40 };
    mocks.state.gitBranch = 'a-very-long-branch-name-that-cannot-fit';
    const { container } = render(
      <Footer config={fakeConfig()} streaming={false} />,
    );
    const rows = [...container.querySelectorAll('span')].map(
      (row) => row.textContent ?? '',
    );
    // The wrap yields three lines here; ink hides the third rather than letting
    // the footer grow, so the model segment is genuinely lost at this width.
    // この幅では折り返すと 3 行になるが、ink はフッターを伸ばさず 3 行目を隠す。そのため
    // この幅ではモデル名の部分が実際に表示されなくなる（それが ink と同じ正しい挙動）。
    expect(rows).toHaveLength(2);
    expect(container.textContent).not.toContain('qwen3-coder-plus');
  });

  it('renders the project name, git branch and model', () => {
    const { container } = render(
      <Footer config={fakeConfig()} streaming={false} />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('qwen-code');
    expect(text).toContain('qwen3-coder-plus');
    expect(text).toContain('git:(main)');
  });

  // 【補足】推論（reasoning/thinking）の強さ設定をモデル名の後ろに表示する（high、無効なら reasoning off）。
  it("carries the reasoning effort on the model segment, as ink's preset does", () => {
    const withEffort = fakeConfig({
      getContentGeneratorConfig: () =>
        ({
          contextWindowSize: 1_000_000,
          reasoning: { effort: 'high' },
        }) as unknown as ReturnType<Config['getContentGeneratorConfig']>,
    });
    const { container } = render(
      <Footer config={withEffort} streaming={false} />,
    );
    expect(container.textContent).toContain('qwen3-coder-plus high');

    const thinkingOff = fakeConfig({
      getContentGeneratorConfig: () =>
        ({
          contextWindowSize: 1_000_000,
          reasoning: false,
        }) as unknown as ReturnType<Config['getContentGeneratorConfig']>,
    });
    const off = render(<Footer config={thinkingOff} streaming={false} />);
    expect(off.container.textContent).toContain(
      'qwen3-coder-plus reasoning off',
    );
  });

  it('omits the git segment outside a repository', () => {
    mocks.state.gitBranch = undefined;
    const { container } = render(
      <Footer config={fakeConfig()} streaming={false} />,
    );
    expect(container.textContent).not.toContain('git:(');
  });

  it('leaves out the hint row when nothing is live to report', () => {
    const { container } = render(
      <Footer config={fakeConfig()} streaming={false} />,
    );
    expect(container.textContent).not.toContain('Enter to steer');
    expect(container.textContent).not.toContain('queued');
  });

  // 【補足】承認モード（ApprovalMode: ツール実行前にユーザー確認をどこまで省くか）の表示名は、
  // ink と共通の対応表から取る（OpenTUI 独自の表を持つと表記がずれる）。
  it('labels the mode from the shared mapping, not a local table', () => {
    const { container, rerender } = render(
      <Footer
        config={fakeConfig()}
        streaming
        approvalMode={ApprovalMode.AUTO_EDIT}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('auto-accept edits');
    expect(text).not.toContain('Auto-edit mode');
    // ink's AutoAcceptIndicator suffixes the mode with the cycle shortcut, and
    // the composer now binds it.
    // ink の AutoAcceptIndicator はモード名の後ろに切り替えショートカットを付ける。
    // OpenTUI の入力欄（composer）も今はそのキーを割り当てているので、同じく表示する。
    expect(text).toContain(
      `auto-accept edits (${process.platform === 'win32' ? 'tab' : 'shift + tab'} to cycle)`,
    );

    rerender(
      <Footer
        config={fakeConfig()}
        streaming
        approvalMode={ApprovalMode.YOLO}
      />,
    );
    expect(container.textContent).toContain('YOLO mode');
  });

  it('paints the status row with the accent colour ink’s Footer uses', () => {
    const { container } = render(
      <Footer config={fakeConfig()} streaming={false} />,
    );
    expect(container.textContent).toContain('qwen3-coder-plus');
    expect(mocks.styleText).toHaveBeenCalledWith(
      expect.stringContaining('qwen3-coder-plus'),
      { color: C.accent, dim: false },
    );
  });

  // 【補足】承認モードごとの色（plan=緑、auto-edit=黄、auto=紫、YOLO=赤、default=灰）が ink と同じで、
  // ショートカット部分は控えめな色（dim）になることを、data-fg 属性で確認する。
  it.each([
    [ApprovalMode.PLAN, 'plan mode', C.green],
    [ApprovalMode.AUTO_EDIT, 'auto-accept edits', C.yellow],
    [ApprovalMode.AUTO, 'Auto mode', C.purple],
    [ApprovalMode.YOLO, 'YOLO mode', C.red],
    [ApprovalMode.DEFAULT, '⏸ Ask permissions', C.dim],
  ] as const)(
    'colours the %s label with ink’s indicator colour and keeps the shortcut secondary',
    (mode, label, color) => {
      const { container } = render(
        <Footer config={fakeConfig()} streaming={false} approvalMode={mode} />,
      );
      const shortcut = renderedSpans(container).find((row) =>
        (row.textContent ?? '').includes('to cycle'),
      );
      expect(shortcut?.getAttribute('data-fg')).toBe(C.dim);
      const modeLabel = shortcut?.previousElementSibling as HTMLElement;
      expect(modeLabel.textContent).toBe(label);
      expect(modeLabel.getAttribute('data-fg')).toBe(color);
    },
  );

  it('prefixes the default mode with ink’s pause glyph', () => {
    const { container } = render(
      <Footer
        config={fakeConfig()}
        streaming={false}
        approvalMode={ApprovalMode.DEFAULT}
      />,
    );
    expect(container.textContent).toContain('⏸ Ask permissions');
  });

  // 【補足】Windows の端末では Shift+Tab を Tab と区別できないため、案内を「tab to cycle」にする。
  // process.platform を一時的に書き換え、finally で必ず元に戻す。
  it('words the cycle hint for Windows, where Shift+Tab is not distinguishable', () => {
    const original = process.platform;
    Object.defineProperty(process, 'platform', {
      value: 'win32',
      configurable: true,
    });
    try {
      const { container } = render(
        <Footer
          config={fakeConfig()}
          streaming
          approvalMode={ApprovalMode.AUTO}
        />,
      );
      expect(container.textContent).toContain('Auto mode (tab to cycle)');
      expect(container.textContent).not.toContain('shift + tab');
    } finally {
      Object.defineProperty(process, 'platform', {
        value: original,
        configurable: true,
      });
    }
  });

  it('orders the hint row as steer, mode, queue', () => {
    const { container } = render(
      <Footer
        config={fakeConfig()}
        streaming
        queueLength={2}
        approvalMode={ApprovalMode.AUTO}
      />,
    );
    expect(container.textContent).toContain(
      `Enter to steer · Ctrl+Q to queue · Auto mode (${process.platform === 'win32' ? 'tab' : 'shift + tab'} to cycle) ⏳ 2 queued`,
    );
  });

  it('truncates the hint row part by part inside one line', () => {
    mocks.state.dimensions = { width: 44, height: 40 };
    const { container } = render(
      <Footer
        config={fakeConfig()}
        streaming
        queueLength={2}
        approvalMode={ApprovalMode.AUTO}
      />,
    );
    // The hint row is the nested row box; the status line is a sibling span.
    // ヒント行は入れ子になった行 box で、ステータスラインはその兄弟の span である。
    const hint =
      renderedSpans(container).find((row) =>
        row.textContent?.includes('Enter to steer'),
      )?.parentElement?.textContent ?? '';
    expect(hint).toContain('Enter to steer');
    // The coloured mode label survives narrowing instead of being dropped
    // whole, but the budget is spent: nothing after it is rendered.
    // 色付きのモード名は幅が狭くなっても丸ごと消されず（途中で切り詰めて）残るが、そこで幅の予算を
    // 使い切るので、その後ろの部分（ショートカット・キュー件数）は描画されない。
    expect(hint).toContain('Auto');
    expect(hint).not.toContain('shift + tab');
    expect(hint).not.toContain('queued');
    expect(hint.length).toBeLessThanOrEqual(40);
  });

  it('gives shell mode the hint slot ink’s ShellModeIndicator holds', () => {
    const { container } = render(
      <Footer
        config={fakeConfig()}
        streaming
        queueLength={2}
        approvalMode={ApprovalMode.AUTO_EDIT}
        shellModeActive
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('shell mode enabled (esc to disable)');
    expect(text).not.toContain('Enter to steer');
    expect(text).not.toContain('auto-accept edits');
    // The queue badge is a separate child of ink's hint row, so it survives
    // the mode taking the slot ahead of it.
    // キュー件数バッジは ink のヒント行では別の子要素なので、その前の枠をシェルモード表示が
    // 占めても消えずに残る。
    expect(text).toContain('⏳ 2 queued');
  });

  it('gives the armed quit warning the footer, dropping the status row', () => {
    const { container } = render(
      <Footer
        config={fakeConfig()}
        streaming={false}
        approvalMode={ApprovalMode.YOLO}
        queueLength={2}
        exitHint="Press Ctrl+C again to exit."
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('Press Ctrl+C again to exit.');
    expect(text).not.toContain('qwen3-coder-plus');
    expect(text).not.toContain('git:(main)');
    expect(text).not.toContain('YOLO');
    // The queue badge is a sibling of the hint the warning replaces, not part
    // of it, so it stays visible while the warning is armed — joined by the
    // single space its leading literal space produces in ink.
    // キュー件数バッジは、終了確認メッセージが置き換えるヒントの一部ではなく兄弟要素なので、
    // 確認メッセージ表示中も見えたままになる。両者の間は、ink でバッジ先頭のリテラル空白が
    // 生む 1 文字の空白でつながる。
    expect(text).toContain('Press Ctrl+C again to exit. ⏳ 2 queued');
  });

  // 【補足】コンテキストウィンドウ（モデルが一度に扱えるトークン上限）の使用率表示。
  // トークン未使用なら非表示、50,000 / 1,000,000 なら 5.0%。
  it('shows the context indicator only after tokens are used', () => {
    const { container, rerender } = render(
      <Footer config={fakeConfig()} streaming={false} />,
    );
    expect(container.textContent).not.toContain('% context used');

    mocks.state.promptTokens = 50_000;
    rerender(<Footer config={fakeConfig()} streaming={false} />);
    expect(container.textContent).toContain('5.0% context used');
  });

  // 【補足】上限超過（150 万 / 100 万トークン）は「>100%」と赤で表示する。
  it('reports over-limit usage as >100 like the ink indicator', () => {
    mocks.state.promptTokens = 1_500_000;
    const { container } = render(
      <Footer config={fakeConfig()} streaming={false} />,
    );
    expect(container.textContent).toContain('>100% context used');
    const usage = renderedSpans(container).find((row) =>
      row.textContent?.includes('>100% context used'),
    );
    expect(usage?.getAttribute('data-fg')).toBe(C.red);
    expect(usage?.textContent).toBe('>100% context used');
  });

  // 【補足】通常の使用率は控えめな色（dim）で表示し、ステータスライン設定の hideContextIndicator が
  // true なら表示しない。
  it('keeps the normal fallback percentage secondary and respects explicit hiding', () => {
    mocks.state.promptTokens = 50_000;
    const line = {
      lines: ['model only'],
      useThemeColors: false,
      respectUserColors: false,
      hideContextIndicator: false,
    };
    const { container, rerender } = render(
      <Footer config={fakeConfig()} streaming={false} statusLine={line} />,
    );
    const usage = renderedSpans(container).find((row) =>
      row.textContent?.includes('5.0% context used'),
    );
    expect(usage?.textContent).toBe('5.0% context used');
    expect(usage?.getAttribute('data-fg')).toBe(C.dim);
    rerender(
      <Footer
        config={fakeConfig()}
        streaming={false}
        statusLine={{ ...line, hideContextIndicator: true }}
      />,
    );
    expect(container.textContent).not.toContain('context used');
  });

  // 【補足】ユーザー定義のステータスライン（コマンド出力など）が 3 行あっても、表示は 2 行まで。
  // 空のプリセットなら何も表示せず、色付け関数も呼ばない。
  it('places two command lines together and clips a third row', () => {
    const { container } = render(
      <Footer
        config={fakeConfig()}
        streaming={false}
        statusLine={{
          lines: ['FIRST', 'SECOND', 'THIRD'],
          useThemeColors: false,
          respectUserColors: true,
          hideContextIndicator: false,
        }}
      />,
    );
    expect(renderedSpans(container).map((row) => row.textContent)).toEqual([
      'FIRST',
      'SECOND',
    ]);
  });

  it('renders no status text for an explicitly empty preset', () => {
    const { container } = render(
      <Footer
        config={fakeConfig()}
        streaming={false}
        statusLine={{
          lines: [],
          useThemeColors: false,
          respectUserColors: false,
          hideContextIndicator: true,
        }}
      />,
    );
    expect(container.textContent).toBe('');
    expect(mocks.styleText).not.toHaveBeenCalled();
  });

  // 【補足】git worktree（同じリポジトリの別作業ディレクトリ）で作業中なら「⎇ ブランチ (スラッグ)」を表示する。
  // 設定 ui.hideBuiltinWorktreeIndicator が true なら隠すが、他のステータス表示は残す。
  it('shows the built-in worktree indicator unless the user hides it', () => {
    const activeWorktree = {
      slug: 'issue-123',
      branch: 'fix/input',
      path: '/worktree',
      originalCwd: '/repo',
      originalBranch: 'main',
      originalHeadCommit: 'abc',
    };
    const { container, rerender } = render(
      <Footer
        config={fakeConfig()}
        streaming={false}
        activeWorktree={activeWorktree}
      />,
    );
    expect(container.textContent).toContain('⎇ fix/input (issue-123)');
    rerender(
      <Footer
        config={fakeConfig()}
        streaming={false}
        activeWorktree={activeWorktree}
        settings={
          {
            merged: { ui: { hideBuiltinWorktreeIndicator: true } },
          } as LoadedSettings
        }
      />,
    );
    expect(container.textContent).not.toContain('issue-123');
    expect(container.textContent).toContain('qwen3-coder-plus');
  });

  it('shortens the usage label below 100 columns', () => {
    mocks.state.dimensions = { width: 90, height: 40 };
    mocks.state.promptTokens = 50_000;
    const { container } = render(
      <Footer config={fakeConfig()} streaming={false} />,
    );
    expect(container.textContent).toContain('5.0% used');
    expect(container.textContent).not.toContain('% context used');
  });

  // 【補足】応答中は「Enter to steer」（応答中に追加指示を割り込ませる操作）のヒントとキュー件数を出す。
  // アイドル時はキュー件数だけを出す。
  it('adds the steer hint and the queue badge while streaming', () => {
    const { container } = render(
      <Footer config={fakeConfig()} streaming queueLength={2} />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('Enter to steer');
    expect(text).toContain('2 queued');
  });

  it('shows the queue badge on its own when queued but idle', () => {
    const { container } = render(
      <Footer config={fakeConfig()} streaming={false} queueLength={1} />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('1 queued');
    expect(text).not.toContain('Enter to steer');
  });

  // 【補足】ここからスクリーンリーダーモード。読み上げ用に各行を 1 つずつの text 部品として並べるが、
  // 表示/非表示のルール（hideContextIndicator など）は通常モードと同じに保つ。
  it('keeps screen-reader status and context under the normal visibility rules', () => {
    mocks.state.promptTokens = 50_000;
    const line = {
      lines: ['model-x', 'git:(main)'],
      useThemeColors: false,
      respectUserColors: false,
      hideContextIndicator: false,
    };
    const config = fakeConfig();
    const { container, rerender } = render(
      <Footer
        config={config}
        streaming={false}
        screenReader
        statusLine={line}
      />,
    );
    expect(renderedSpans(container).map((row) => row.textContent)).toEqual([
      'model-x',
      'git:(main)',
      '5.0% context used',
    ]);
    rerender(
      <Footer
        config={config}
        streaming={false}
        screenReader
        statusLine={{ ...line, hideContextIndicator: true }}
      />,
    );
    expect(container.textContent).toContain('model-x');
    expect(container.textContent).not.toContain('context used');
  });

  // 【補足】スクリーンリーダーモードでは、狭い端末でも 2 行制限・切り詰めをせず、論理行を全文出す
  // （見た目の制約で情報が欠けると読み上げで知る手段が無くなるため）。
  it('announces every logical status line in screen-reader mode at a narrow width', () => {
    mocks.state.dimensions = { width: 40, height: 40 };
    const { container } = render(
      <Footer
        config={fakeConfig()}
        streaming={false}
        screenReader
        statusLine={{
          lines: ['x'.repeat(120), 'git:(main)'],
          useThemeColors: false,
          respectUserColors: false,
          hideContextIndicator: true,
        }}
      />,
    );
    const rows = renderedSpans(container).map((row) => row.textContent);
    expect(rows).toContain('x'.repeat(120));
    expect(rows).toContain('git:(main)');
  });

  // 【補足】装飾記号（⏸, ⏳）は読み上げると意味不明な音声になるため、スクリーンリーダーモードでは除く。
  it('speaks the approval mode and queue count without decorative glyphs', () => {
    const { container } = render(
      <Footer
        config={fakeConfig()}
        streaming={false}
        screenReader
        approvalMode={ApprovalMode.DEFAULT}
        queueLength={2}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('Ask permissions');
    expect(text).toContain('2 queued');
    expect(text).not.toContain('⏸');
    expect(text).not.toContain('⏳');
  });

  it('keeps the queue beside a screen-reader exit hint while hiding normal status', () => {
    mocks.state.promptTokens = 50_000;
    const { container } = render(
      <Footer
        config={fakeConfig()}
        streaming={false}
        screenReader
        queueLength={2}
        approvalMode={ApprovalMode.YOLO}
        exitHint="Press Ctrl+C again to exit."
      />,
    );
    expect(renderedSpans(container).map((row) => row.textContent)).toEqual([
      'Press Ctrl+C again to exit.',
      '2 queued',
    ]);
    expect(container.textContent).not.toContain('qwen3-coder-plus');
    expect(container.textContent).not.toContain('context used');
    expect(container.textContent).not.toContain('YOLO');
  });

  // 【補足】承認モードを切り替えたとき、変化するのはモード行だけで、モデル行・キュー行は同じ DOM 要素
  // （= 同じ Renderable）のまま内容も変わらないことを確認する。他の行まで作り直されると、
  // screen-reader-presentation.ts 側が変更とみなして不要な読み上げをしかねない。
  it('changes only the stable screen-reader mode row when approval mode changes', () => {
    const config = fakeConfig();
    const line = {
      lines: ['model-x'],
      useThemeColors: false,
      respectUserColors: false,
      hideContextIndicator: true,
    };
    const { container, rerender } = render(
      <Footer
        config={config}
        streaming={false}
        screenReader
        statusLine={line}
        approvalMode={ApprovalMode.AUTO}
        queueLength={2}
      />,
    );
    const before = new Map(
      renderedSpans(container).map((row) => [row, row.textContent]),
    );
    const modelRow = renderedSpans(container).find(
      (row) => row.textContent === 'model-x',
    );
    const queueRow = renderedSpans(container).find(
      (row) => row.textContent === '2 queued',
    );
    expect(modelRow).toBeDefined();
    expect(queueRow).toBeDefined();
    rerender(
      <Footer
        config={config}
        streaming={false}
        screenReader
        statusLine={line}
        approvalMode={ApprovalMode.YOLO}
        queueLength={2}
      />,
    );
    const after = renderedSpans(container);
    expect(after).toContain(modelRow);
    expect(after).toContain(queueRow);
    expect(
      after
        .filter((row) => before.get(row) !== row.textContent)
        .map((row) => row.textContent),
    ).toEqual([
      `YOLO mode (${process.platform === 'win32' ? 'tab' : 'shift + tab'} to cycle)`,
    ]);
  });

  // 【補足】各行に screen-reader-footer-* の安定した id を付ける（読み上げ側の重複排除のキーになる）。
  // ブランチ名が空の worktree は「detached HEAD」（どのブランチにも属さない状態）と読み上げる。
  it('tags screen-reader footer rows with stable ids and speaks a detached worktree', () => {
    const { container } = render(
      <Footer
        config={fakeConfig()}
        streaming={false}
        screenReader
        activeWorktree={{
          slug: 'issue-123',
          branch: '',
          path: '/worktree',
          originalCwd: '/repo',
          originalBranch: 'main',
          originalHeadCommit: 'abc',
        }}
        statusLine={{
          lines: ['model-x'],
          useThemeColors: false,
          respectUserColors: false,
          hideContextIndicator: true,
        }}
      />,
    );
    expect(
      container.querySelector('[data-id="screen-reader-footer-worktree"]')
        ?.textContent,
    ).toBe('Worktree: detached HEAD (issue-123)');
    expect(
      container.querySelector('[data-id="screen-reader-footer-status-0"]')
        ?.textContent,
    ).toBe('model-x');
  });

  // 【補足】worktree 行・ワークフロー行の文言も中国語に切り替わる（英語の見出しが残らない）ことを確認。
  it('localizes the screen-reader worktree and workflow rows', async () => {
    const { setLanguageAsync } = await import('../../i18n/index.js');
    await setLanguageAsync('zh');
    try {
      const { container } = render(
        <Footer
          config={fakeConfig({
            getWorkflowMode: () => ({
              requested: true,
              available: false,
              effective: false,
            }),
          })}
          streaming={false}
          screenReader
          activeWorktree={{
            slug: 'issue-123',
            branch: '',
            path: '/worktree',
            originalCwd: '/repo',
            originalBranch: 'main',
            originalHeadCommit: 'abc',
          }}
          statusLine={{
            lines: ['model-x'],
            useThemeColors: false,
            respectUserColors: false,
            hideContextIndicator: true,
          }}
        />,
      );
      const worktree =
        container.querySelector('[data-id="screen-reader-footer-worktree"]')
          ?.textContent ?? '';
      const workflow =
        container.querySelector('[data-id="screen-reader-footer-workflow"]')
          ?.textContent ?? '';
      expect(worktree).toContain('issue-123');
      expect(worktree).not.toContain('Worktree:');
      expect(workflow).not.toBe('');
      expect(workflow).not.toContain('Workflow mode:');
    } finally {
      await setLanguageAsync('en');
    }
  });

  // 【補足】外部コマンドの出力によるステータスライン（commandSourced: true、時計など頻繁に変わりうる）は
  // screen-reader-live-status-* の id を付け、読み上げ側で書き換え領域（updateDynamic）に回させる。
  it('routes a command-sourced status line to the live lane, not the scrollback', () => {
    const { container } = render(
      <Footer
        config={fakeConfig()}
        streaming={false}
        screenReader
        statusLine={{
          lines: ['12:00:01'],
          useThemeColors: false,
          respectUserColors: false,
          hideContextIndicator: true,
          commandSourced: true,
        }}
      />,
    );
    expect(
      container.querySelector('[data-id="screen-reader-live-status-0"]')
        ?.textContent,
    ).toBe('12:00:01');
    expect(
      container.querySelector('[data-id="screen-reader-footer-status-0"]'),
    ).toBeNull();
  });

  it('renders the user-selected session-id preset supplied by the shared state', () => {
    const { container } = render(
      <Footer
        config={fakeConfig()}
        streaming={false}
        statusLine={{
          lines: ['my-session'],
          useThemeColors: false,
          respectUserColors: false,
          hideContextIndicator: false,
        }}
      />,
    );
    expect(container.textContent).toContain('my-session');
  });
});

// 【補足】スクリーンリーダーモードの応答中インジケーターは、id=screen-reader-loading を付けた固定文言
// （処理中 / 確認待ち）だけを出す。次のテストではその 2 つの文言が中国語に翻訳されることを確認する。
it('exposes a stable working state without animating elapsed time in screen-reader mode', () => {
  const view = render(<OpenTuiLoadingIndicator screenReader streaming />);
  expect(view.container.textContent).toBe('Working. Escape to cancel.');
  expect(
    view.container.querySelector('[data-id="screen-reader-loading"]')
      ?.textContent,
  ).toBe('Working. Escape to cancel.');
  view.rerender(<OpenTuiLoadingIndicator screenReader streaming waiting />);
  expect(view.container.textContent).toBe('Waiting for confirmation');
});

it('localizes both screen-reader loading states through the active catalog', async () => {
  const { setLanguageAsync } = await import('../../i18n/index.js');
  await setLanguageAsync('zh');
  const view = render(<OpenTuiLoadingIndicator screenReader streaming />);
  try {
    expect(view.container.textContent).toBe('处理中。按 Escape 取消。');
    view.rerender(<OpenTuiLoadingIndicator screenReader streaming waiting />);
    expect(view.container.textContent).toBe('等待确认');
  } finally {
    view.unmount();
    await setLanguageAsync('en');
  }
});
