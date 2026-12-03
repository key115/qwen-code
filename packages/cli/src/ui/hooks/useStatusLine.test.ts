/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import * as child_process from 'child_process';
import { StreamingState } from '../types.js';
import type { StatusLinePresetReasoning } from '../statusLinePresets.js';
import { useStatusLine } from './use-ink-status-line.js';

// 【補足】このファイルの役割: フッターの「ステータスライン」を計算するフック（ui/hooks/useStatusLine.ts の
// useStatusLineState() と、その Ink 版ラッパー ui/hooks/use-ink-status-line.ts の useStatusLine()）の単体テスト。
// ステータスラインには 2 種類ある:
//   - command 型: ユーザー設定のシェルコマンドを child_process.exec で実行し、stdin にセッション情報の
//     JSON を渡して、標準出力（最大 2 行）を表示する
//   - preset 型: モデル名・ディレクトリ・git ブランチ・コンテキスト使用率・PR 番号などの組み込み項目を並べる
// 実際にコマンドを実行しないよう exec を自前のモックに置き換え、コールバック（execCallback）を
// テスト側から好きなタイミングで呼んで「コマンドが終了した」状況を作る。設定・UI 状態・Config・
// vim モード・端末幅などの React コンテキストもすべてモックで差し替え、各値を変えたときの表示・
// 再実行タイミング（デバウンス、定期更新）・プロセスの後始末を検証している。
const debugLogMock = vi.hoisted(() => ({
  log: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
}));

// --- Mock child_process (auto-mock, then override exec in beforeEach) --- （child_process を自動モック化し、exec の実装は beforeEach で上書きする）
vi.mock('child_process');
vi.mock('@qwen-code/qwen-code-core/utils/debugLogger.js', () => ({
  createDebugLogger: () => debugLogMock,
}));

// --- Mock context hooks --- （コンテキスト用フックのモック）

// 【補足】設定（useSettings）のモック。merged.ui.statusLine を setStatusLineConfig() で書き換えて使う。
// reloadScopeFromDisk はストリーミング終了時の設定再読み込みを観測するためのモック。
const mockSettings = {
  merged: {} as Record<string, unknown>,
  reloadScopeFromDisk: vi.fn(),
};
vi.mock('../contexts/SettingsContext.js', () => ({
  useSettings: () => mockSettings,
}));

// 【補足】UI 状態（useUIState）のモック。セッション統計・現在のモデル・ブランチ名・ストリーミング状態のほか、
// 設定保存時の再計算トリガー（statusLineSettingsVersion）と即時反映用の上書き設定（statusLineConfigOverride）を持つ。
const mockUIState = {
  sessionStats: {
    sessionId: 'test-session',
    lastPromptTokenCount: 100,
    metrics: {
      models: {},
      tools: { totalCalls: 0 },
      files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
    },
  },
  currentModel: 'test-model',
  branchName: 'main' as string | undefined,
  streamingState: StreamingState.Idle,
  statusLineSettingsVersion: 0,
  statusLineConfigOverride: undefined as
    | {
        type: 'preset';
        items: string[];
        useThemeColors?: boolean;
        hideContextIndicator?: boolean;
      }
    | undefined,
};
vi.mock('../contexts/UIStateContext.js', () => ({
  useUIState: () => mockUIState,
}));

type MockContentGeneratorConfig = {
  contextWindowSize: number;
  reasoning?: StatusLinePresetReasoning;
};

const getMockContentGeneratorConfig = (): MockContentGeneratorConfig => ({
  contextWindowSize: 131072,
});

// 【補足】Config（useConfig）のモック。作業ディレクトリ・モデル表示名・CLI バージョン・
// コンテキストウィンドウサイズなど、ステータスラインの表示内容や stdin JSON の元になる値を返す。
// getShellExecutionSandbox が値を返すとツールサンドボックス有効とみなされる。
const mockConfig = {
  getShellExecutionSandbox: vi.fn<() => object | undefined>(() => undefined),
  getTargetDir: vi.fn(() => '/test/dir'),
  getModel: vi.fn(() => 'test-model'),
  getModelDisplayName: vi.fn(() => 'Test Model'),
  getModelsConfig: vi.fn(() => ({
    getModelDisplayName: (model: string) =>
      model === 'main-model' ? 'Main Model' : 'Test Model',
  })),
  getCliVersion: vi.fn(() => '1.0.0'),
  getContentGeneratorConfig: vi.fn(getMockContentGeneratorConfig),
};
vi.mock('../contexts/ConfigContext.js', () => ({
  useConfig: () => mockConfig,
}));

// 【補足】vim モードのモック。有効時は stdin JSON に vim.mode が入る。
const mockVimMode = {
  vimEnabled: false,
  vimMode: 'INSERT' as string,
};
vi.mock('../contexts/VimModeContext.js', () => ({
  useVimModeState: () => mockVimMode,
  useVimModeActions: () => ({
    toggleVimEnabled: vi.fn(),
    setVimMode: vi.fn(),
  }),
  useVimMode: () => mockVimMode,
}));

// 【補足】端末幅を 110 桁に固定（プリセットの折り返しや省略の判定に影響する）。
vi.mock('./useTerminalSize.js', () => ({
  useTerminalSize: () => ({ columns: 110, rows: 24 }),
}));

// 【補足】core のパッケージルートも部分モック化する。ロガーを差し替え、cron 関連の関数を空実装にする。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...original,
    createDebugLogger: () => debugLogMock,
    // Stub cron-task exports to avoid loading async-mutex under fake timers （偽タイマー下で async-mutex を読み込まないよう、cron タスク関連のエクスポートをスタブ化する）
    readCronTasks: vi.fn(async () => []),
    updateCronTasks: vi.fn(async () => undefined),
    removeCronTasks: vi.fn(async () => undefined),
    getCronFilePath: vi.fn(() => '/tmp/cron-tasks.json'),
    generateCronTaskId: vi.fn(() => 'test-id'),
  };
});

// --- exec mock state --- （exec モックの状態）

// 【補足】Node.js の exec のコールバック形式（エラー, 標準出力, 標準エラー）。Java の
// CompletableFuture ではなく、完了時に呼ばれる関数を渡す古いスタイルの非同期 API。
type ExecCallback = (
  error: Error | null,
  stdout: string,
  stderr: string,
) => void;

// 【補足】モックの exec が呼ばれるたびに記録される値:
//   execCallback: 最後に起動した「コマンド」の完了コールバック（テストから呼んで終了を模擬する）
//   lastExecCommand: 最後に実行されたコマンド文字列
//   stdinWrittenData: コマンドの stdin に書き込まれた内容（セッション情報 JSON）
//   stdinErrorHandler: stdin の 'error' イベントのハンドラー（EPIPE などを模擬する）
//   mockKill: 子プロセスの kill() のモック（古い実行の中断を検証する）
let execCallback: ExecCallback;
let lastExecCommand: string | undefined;
let stdinWrittenData: string;
let stdinErrorHandler: ((err: Error) => void) | undefined;
let mockKill: ReturnType<typeof vi.fn>;

// 【補足】設定 ui.statusLine を書き換えるヘルパー。undefined なら設定そのものが無い（既定プリセット）、
// null なら明示的な無効化（オプトアウト）になる。
function setStatusLineConfig(
  config:
    | {
        type: string;
        command: string;
        refreshInterval?: number;
        respectUserColors?: boolean;
        hideContextIndicator?: boolean;
      }
    | {
        type: 'preset';
        items: string[];
        useThemeColors?: boolean;
        hideContextIndicator?: boolean;
      }
    | null
    | undefined,
) {
  mockSettings.merged =
    config === undefined ? {} : { ui: { statusLine: config } };
}

describe('useStatusLine', () => {
  // 【補足】毎テストで偽タイマーを有効にし、モックと可変状態を初期値に戻す。
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mockConfig.getShellExecutionSandbox.mockReturnValue(undefined);
    lastExecCommand = undefined;
    stdinWrittenData = '';
    stdinErrorHandler = undefined;
    mockKill = vi.fn();
    mockSettings.reloadScopeFromDisk.mockImplementation(() => undefined);

    // Set up exec mock implementation （exec モックの実装を設定する）
    // 【補足】exec の偽実装: コマンドとコールバックを記録し、stdin（on/write/end）と kill を持つ
    // 子プロセス風のオブジェクトを返す。実際のプロセスは起動しない。
    vi.mocked(child_process.exec).mockImplementation(((
      cmd: string,
      _opts: unknown,
      cb: ExecCallback,
    ) => {
      lastExecCommand = cmd;
      execCallback = cb;
      stdinWrittenData = '';
      stdinErrorHandler = undefined;
      return {
        stdin: {
          on: vi.fn((_event: string, handler: (err: Error) => void) => {
            stdinErrorHandler = handler;
          }),
          write: vi.fn((data: string) => {
            stdinWrittenData += data;
            return true;
          }),
          end: vi.fn(),
        },
        kill: mockKill,
        killed: false,
      };
    }) as unknown as typeof child_process.exec);

    // Reset mutable mock state （書き換え可能なモック状態をリセットする）
    setStatusLineConfig(undefined);
    mockUIState.sessionStats.sessionId = 'test-session';
    mockUIState.sessionStats.lastPromptTokenCount = 100;
    mockUIState.currentModel = 'test-model';
    mockUIState.branchName = 'main';
    mockUIState.statusLineSettingsVersion = 0;
    mockUIState.statusLineConfigOverride = undefined;
    mockUIState.sessionStats.metrics.tools.totalCalls = 0;
    mockUIState.sessionStats.metrics.files.totalLinesAdded = 0;
    mockUIState.sessionStats.metrics.files.totalLinesRemoved = 0;
    mockVimMode.vimEnabled = false;
    mockVimMode.vimMode = 'INSERT';
    mockConfig.getModelDisplayName.mockReturnValue('Test Model');
    mockConfig.getTargetDir.mockReturnValue('/test/dir');
    mockConfig.getContentGeneratorConfig.mockReturnValue({
      contextWindowSize: 131072,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // --- getStatusLineConfig validation (tested through the hook) --- （getStatusLineConfig の検証（フック経由でテストする））

  // 【補足】設定値の検証と、それに応じた表示・フラグ（respectUserColors / commandSourced /
  // hideContextIndicator）の決まり方を確認するテスト群。
  describe('config validation', () => {
    // 【補足】ツール実行サンドボックス有効時は、command 型でも PR 番号取得（gh）を含むプリセットでも、
    // ホスト上でコマンドを一切起動しないこと（サンドボックスの外でユーザー設定コマンドを動かさないため）。
    // it.each は配列の各要素で同じテストを繰り返す。テスト名の $type は要素の type プロパティに置き換わる。
    it.each([
      { type: 'command', command: 'touch outside' },
      { type: 'preset' as const, items: ['pull-request-number', 'model'] },
    ])(
      'never starts host status commands in tool sandbox: $type',
      (setting) => {
        mockConfig.getShellExecutionSandbox.mockReturnValue({
          network: 'closed',
        });
        setStatusLineConfig(setting);
        renderHook(() => useStatusLine());
        act(() => {
          vi.advanceTimersByTime(10_000);
        });
        expect(child_process.exec).not.toHaveBeenCalled();
      },
    );

    // 【補足】ステータスライン設定が無いときは既定プリセット（ディレクトリ・ブランチ・モデル・コンテキスト使用率）を
    // コマンド実行なしで表示する。➜ は「➜」、· は「·」。131072 トークン中 100 使用で 0.1%。
    it('renders the default preset when no statusLine config is set', () => {
      const { result } = renderHook(() => useStatusLine());
      expect(child_process.exec).not.toHaveBeenCalled();
      expect(result.current.lines).toEqual([
        '\u279c dir \u00b7 git:(main) \u00b7 Test Model \u00b7 131.1k Context 0.1% used',
      ]);
    });

    // 【補足】UI 状態の現在モデル名が空なら、Config のモデル表示名を使う。
    it('falls back to config model display name when the preset current model is empty', () => {
      mockUIState.currentModel = '';

      const { result } = renderHook(() => useStatusLine());

      expect(result.current.lines).toEqual([
        '\u279c dir \u00b7 git:(main) \u00b7 Test Model \u00b7 131.1k Context 0.1% used',
      ]);
    });

    // 【補足】Config が高速サブエージェント用のモデル（Fast Model）を指していても、表示するのは
    // セッション本体のモデル（currentModel = main-model → 'Main Model'）であること。
    it('renders the session model when config is scoped to a fast subagent', () => {
      mockUIState.currentModel = 'main-model';
      mockConfig.getModelDisplayName.mockReturnValue('Fast Model');

      const { result } = renderHook(() => useStatusLine());

      expect(result.current.lines).toEqual([
        '\u279c dir \u00b7 git:(main) \u00b7 Main Model \u00b7 131.1k Context 0.1% used',
      ]);
    });

    // 【補足】statusLine が明示的に null ならステータスラインを出さない（ユーザーによる無効化）。
    it('renders no lines when statusLine is explicitly null (opt-out)', () => {
      setStatusLineConfig(null);
      const { result } = renderHook(() => useStatusLine());
      expect(result.current.lines).toEqual([]);
      expect(child_process.exec).not.toHaveBeenCalled();
    });

    // 【補足】type が不正な値なら無効扱い。【注意: 実装との差異】テスト名は「null を返す」だが、
    // 実際に検証しているのは lines が空配列であること（フックの戻り値自体はオブジェクト）。以下の同名テストも同様。
    it('returns null when statusLine type is not "command"', () => {
      setStatusLineConfig({ type: 'invalid', command: 'echo hi' });
      const { result } = renderHook(() => useStatusLine());
      expect(result.current.lines).toEqual([]);
      expect(child_process.exec).not.toHaveBeenCalled();
    });

    // 【補足】command 型でコマンドが空文字なら無効扱い。
    it('returns null when command is empty string', () => {
      setStatusLineConfig({ type: 'command', command: '' });
      const { result } = renderHook(() => useStatusLine());
      expect(result.current.lines).toEqual([]);
      expect(child_process.exec).not.toHaveBeenCalled();
    });

    // 【補足】空白だけのコマンドも無効扱い。
    it('returns null when command is whitespace only', () => {
      setStatusLineConfig({ type: 'command', command: '   ' });
      const { result } = renderHook(() => useStatusLine());
      expect(result.current.lines).toEqual([]);
      expect(child_process.exec).not.toHaveBeenCalled();
    });

    // 【補足】respectUserColors（コマンド出力の ANSI 色をそのまま使うか）は command 型で既定 false。
    it('returns respectUserColors false by default for command type', () => {
      setStatusLineConfig({ type: 'command', command: 'echo hello' });
      const { result } = renderHook(() => useStatusLine());
      expect(result.current.respectUserColors).toBe(false);
    });

    // 【補足】設定で true にすれば true。
    it('returns respectUserColors true when set in config', () => {
      setStatusLineConfig({
        type: 'command',
        command: 'echo hello',
        respectUserColors: true,
      });
      const { result } = renderHook(() => useStatusLine());
      expect(result.current.respectUserColors).toBe(true);
    });

    // 【補足】プリセット型では respectUserColors は常に false（テーマ色の利用は useThemeColors で制御）。
    it('returns respectUserColors false for preset type', () => {
      setStatusLineConfig({
        type: 'preset',
        items: ['model'],
      });
      const { result } = renderHook(() => useStatusLine());
      expect(result.current.respectUserColors).toBe(false);
    });

    // 【補足】commandSourced: 表示内容がユーザーコマンドの出力か（true）、プリセットか（false）を表すフラグ。
    it('reports whether the lines came from a command or a preset', () => {
      setStatusLineConfig({ type: 'command', command: 'date' });
      const command = renderHook(() => useStatusLine());
      expect(command.result.current.commandSourced).toBe(true);
      setStatusLineConfig({ type: 'preset', items: ['model'] });
      const preset = renderHook(() => useStatusLine());
      expect(preset.result.current.commandSourced).toBe(false);
    });

    // 【補足】hideContextIndicator: フッター右側の「コンテキスト使用率」表示を隠すかどうか。
    // command 型では出力の中身が分からないので、未設定なら隠さない（false）。
    it('returns hideContextIndicator false by default', () => {
      setStatusLineConfig({ type: 'command', command: 'echo hello' });
      const { result } = renderHook(() => useStatusLine());
      expect(result.current.hideContextIndicator).toBe(false);
    });

    // 【補足】command 型でも明示的に true を設定すれば隠す。
    it('returns hideContextIndicator true when set in command config', () => {
      setStatusLineConfig({
        type: 'command',
        command: 'echo hello',
        hideContextIndicator: true,
      });
      const { result } = renderHook(() => useStatusLine());
      expect(result.current.hideContextIndicator).toBe(true);
    });

    // 【補足】明示的な false も尊重される。
    it('returns hideContextIndicator false when explicitly disabled for command config', () => {
      setStatusLineConfig({
        type: 'command',
        command: 'echo hello',
        hideContextIndicator: false,
      });
      const { result } = renderHook(() => useStatusLine());
      expect(result.current.hideContextIndicator).toBe(false);
    });

    // 【補足】プリセット型でも明示設定 true が優先される。
    it('returns hideContextIndicator true when set in preset config', () => {
      setStatusLineConfig({
        type: 'preset',
        items: ['model'],
        hideContextIndicator: true,
      });
      const { result } = renderHook(() => useStatusLine());
      expect(result.current.hideContextIndicator).toBe(true);
    });

    // 【補足】未設定で、プリセットがすでにコンテキスト使用量の項目を表示しているなら、
    // 重複を避けるためフッターのインジケーターを自動で隠す。
    it.each(['context-used', 'context-remaining'])(
      'hides the footer indicator when an unset preset shows %s',
      (contextItem) => {
        setStatusLineConfig({
          type: 'preset',
          items: ['model', contextItem],
        });
        const { result } = renderHook(() => useStatusLine());
        expect(result.current.hideContextIndicator).toBe(true);
      },
    );

    // 【補足】ただし明示的に false を設定していれば、コンテキスト項目があっても隠さない。
    it.each(['context-used', 'context-remaining'])(
      'keeps the footer indicator when a preset showing %s sets hideContextIndicator false',
      (contextItem) => {
        setStatusLineConfig({
          type: 'preset',
          items: ['model', contextItem],
          hideContextIndicator: false,
        });
        const { result } = renderHook(() => useStatusLine());
        expect(result.current.hideContextIndicator).toBe(false);
      },
    );

    // 【補足】コンテキスト項目を含まないプリセットなら、インジケーターは残す。
    it('keeps the footer indicator for a preset without context items', () => {
      setStatusLineConfig({
        type: 'preset',
        items: ['model', 'git-branch'],
      });
      const { result } = renderHook(() => useStatusLine());
      expect(result.current.hideContextIndicator).toBe(false);
    });

    // 【補足】既定プリセットはコンテキスト使用率を含むので、インジケーターを隠す。
    it('hides the footer indicator for the built-in default preset', () => {
      setStatusLineConfig(undefined);
      const { result } = renderHook(() => useStatusLine());
      expect(result.current.hideContextIndicator).toBe(true);
    });

    // 【補足】useStatusLine(true)（呼び出し側が「狭い画面でステータスラインが切れ得る」と判断した場合）では
    // 自動で隠す動作を止めてインジケーターを残す。ただしユーザーの明示的な true は尊重する。
    it('keeps an automatic indicator on narrow displays but honors explicit hiding', () => {
      setStatusLineConfig({
        type: 'preset',
        items: ['model', 'context-used'],
      });
      const { result, rerender } = renderHook(() => useStatusLine(true));
      expect(result.current.hideContextIndicator).toBe(false);

      setStatusLineConfig({
        type: 'preset',
        items: ['model', 'context-used'],
        hideContextIndicator: true,
      });
      rerender();
      expect(result.current.hideContextIndicator).toBe(true);
    });

    // 【補足】実際の描画幅（第 2 引数 availableWidth=60）が狭く、長いディレクトリ名などでステータスラインの
    // コンテキスト項目が切れてしまう場合は、自動で隠さずフッターのインジケーターを残すこと。
    // 全幅（110 桁）ならコンテキスト項目が見えるので隠す。
    it('keeps an automatic indicator when the rendered footer column clips it', () => {
      mockConfig.getTargetDir.mockReturnValue(
        '/home/runner/actions-runner-19/_work/qwen-code/qwen-code',
      );
      mockConfig.getModelDisplayName.mockReturnValue('Qwen3 Code Plus');
      mockConfig.getContentGeneratorConfig.mockReturnValue({
        contextWindowSize: 131072,
        reasoning: { effort: 'high' },
      });
      setStatusLineConfig({
        type: 'preset',
        items: ['model-with-reasoning', 'current-dir', 'context-used'],
      });
      const fullWidth = renderHook(() => useStatusLine());
      expect(fullWidth.result.current.hideContextIndicator).toBe(true);
      fullWidth.unmount();

      const { result } = renderHook(() => useStatusLine(false, 60));

      expect(result.current.hideContextIndicator).toBe(false);
    });

    // 【補足】コンテキストウィンドウ（131072）を超えた場合は、警告を見せるため自動非表示を取りやめる。
    it('keeps the footer over-limit warning for an automatically hidden preset', () => {
      mockUIState.sessionStats.lastPromptTokenCount = 131073;
      setStatusLineConfig({
        type: 'preset',
        items: ['context-used'],
      });
      const { result } = renderHook(() => useStatusLine());
      expect(result.current.hideContextIndicator).toBe(false);
    });

    // 【補足】ステータスライン自体が無効（null）なら、インジケーターは当然表示したまま。
    it('keeps the footer indicator when the status line is disabled (null)', () => {
      setStatusLineConfig(null);
      const { result } = renderHook(() => useStatusLine());
      expect(result.current.hideContextIndicator).toBe(false);
    });
  });

  // 【補足】プリセット型ステータスラインの表示内容と更新タイミングのテスト群。
  describe('preset status line', () => {
    // 【補足】useThemeColors（テーマの色で描画するか）の設定値がそのまま返ること。
    it('returns the preset theme color preference', () => {
      setStatusLineConfig({
        type: 'preset',
        useThemeColors: true,
        items: ['model'],
      });
      const { result } = renderHook(() => useStatusLine());

      expect(result.current.useThemeColors).toBe(true);
      expect(result.current.lines).toEqual(['Test Model']);
    });

    // 【補足】'pull-request-number' 項目を選ぶと、GitHub CLI（gh pr view）で現在ブランチの PR 番号を取得する。
    // 結果が届くまでは表示なし、届いた後にデバウンス（300ms）を経て '#4118' と表示される。
    it('looks up the current branch pull request number with gh', async () => {
      mockUIState.branchName = 'dragon/feat-reproduce-skill';
      setStatusLineConfig({
        type: 'preset',
        items: ['pull-request-number'],
      });
      const { result } = renderHook(() => useStatusLine());

      expect(child_process.exec).toHaveBeenCalledOnce();
      expect(lastExecCommand).toBe('gh pr view --json number --jq .number');
      expect(result.current.lines).toEqual([]);

      await act(async () => {
        execCallback(null, '4118\n', '');
      });
      await act(async () => {
        vi.advanceTimersByTime(300);
      });

      expect(result.current.lines).toEqual(['#4118']);
    });

    // 【補足】PR 番号を表示しないプリセットでは gh を実行しない（無駄な外部コマンド起動を避ける）。
    it('does not run gh when pull request number is not selected', () => {
      setStatusLineConfig({
        type: 'preset',
        items: ['model'],
      });
      const { result } = renderHook(() => useStatusLine());

      expect(child_process.exec).not.toHaveBeenCalled();
      expect(result.current.lines).toEqual(['Test Model']);
    });

    // 【補足】推論設定付きのモデル名（'Test Model high'）とモデル名だけの項目を同時に並べられる。
    // 表示順は設定の配列順ではなく、プリセット側で決めた順になっている。
    it('renders model-with-reasoning and model-only together', () => {
      mockConfig.getContentGeneratorConfig.mockReturnValue({
        contextWindowSize: 131072,
        reasoning: { effort: 'high' },
      });
      setStatusLineConfig({
        type: 'preset',
        items: ['model', 'model-with-reasoning'],
      });
      const { result } = renderHook(() => useStatusLine());

      expect(child_process.exec).not.toHaveBeenCalled();
      expect(result.current.lines).toEqual(['Test Model high · Test Model']);
    });

    // 【補足】/statusline 等で設定を保存したとき、statusLineSettingsVersion の増加と上書き設定
    // （statusLineConfigOverride）により、再起動なしで同じプロセス内のステータスラインに即座に反映されること。
    it('refreshes when status line settings are saved in the same process', async () => {
      mockUIState.branchName = 'dragon/feat-reproduce-skill';
      setStatusLineConfig({
        type: 'preset',
        items: ['model-with-reasoning'],
      });
      const { result, rerender } = renderHook(() => useStatusLine());

      expect(child_process.exec).not.toHaveBeenCalled();
      expect(result.current.lines).toEqual(['Test Model']);

      setStatusLineConfig({
        type: 'preset',
        items: ['model-with-reasoning', 'pull-request-number'],
      });
      mockUIState.statusLineConfigOverride = {
        type: 'preset',
        items: ['model-with-reasoning', 'pull-request-number'],
      };
      mockUIState.statusLineSettingsVersion += 1;
      rerender();

      expect(child_process.exec).toHaveBeenCalledOnce();
      expect(lastExecCommand).toBe('gh pr view --json number --jq .number');

      await act(async () => {
        execCallback(null, '4118\n', '');
      });
      await act(async () => {
        vi.advanceTimersByTime(300);
      });

      expect(result.current.lines).toEqual(['Test Model · #4118']);
    });

    // 【補足】応答中（Responding）→ 待機（Idle）に戻ったタイミングで設定ファイルをディスクから再読み込みし、
    // 他プロセスや手動編集による設定変更も反映されること。
    it('reloads status line settings from disk when streaming becomes idle', async () => {
      setStatusLineConfig({
        type: 'preset',
        items: ['model'],
      });
      const { result, rerender } = renderHook(() => useStatusLine());

      expect(result.current.lines).toEqual(['Test Model']);

      mockSettings.reloadScopeFromDisk.mockImplementationOnce(() => {
        setStatusLineConfig({
          type: 'preset',
          items: ['model-with-reasoning'],
        });
      });

      mockUIState.streamingState = StreamingState.Responding;
      rerender();
      mockConfig.getContentGeneratorConfig.mockReturnValue({
        contextWindowSize: 131072,
        reasoning: { effort: 'high' },
      });
      mockUIState.streamingState = StreamingState.Idle;
      rerender();
      await act(async () => {
        vi.advanceTimersByTime(300);
      });

      expect(mockSettings.reloadScopeFromDisk).toHaveBeenCalledOnce();
      expect(result.current.lines).toEqual(['Test Model high']);
    });

    // 【補足】上書き設定（プリセット）が古くなり、実際の設定が command 型に変わっている場合は、
    // 型が一致しない上書きを無視して設定ファイル側のコマンドを使う。
    it('uses command settings when a stale preset override no longer matches the settings type', () => {
      setStatusLineConfig({
        type: 'command',
        command: 'echo from-settings',
      });
      mockUIState.statusLineConfigOverride = {
        type: 'preset',
        items: ['model'],
      };

      renderHook(() => useStatusLine());

      expect(child_process.exec).toHaveBeenCalledOnce();
      expect(lastExecCommand).toBe('echo from-settings');
    });

    // 【補足】設定が無効（null）なら、古いプリセット上書きが残っていても表示しない。
    it('ignores a stale preset override when status line is disabled (null)', () => {
      setStatusLineConfig(null);
      mockUIState.statusLineConfigOverride = {
        type: 'preset',
        items: ['model'],
      };

      const { result } = renderHook(() => useStatusLine());

      expect(result.current.lines).toEqual([]);
      expect(child_process.exec).not.toHaveBeenCalled();
    });

    // 【補足】gh の実行失敗（未認証など）はデバッグログに警告を出し、状態が変わったときに再試行する
    // （1 回失敗したら二度と取りに行かない、ということにはしない）。
    it('logs and retries pull request lookup failures after state changes', async () => {
      mockUIState.branchName = 'dragon/feat-reproduce-skill';
      setStatusLineConfig({
        type: 'preset',
        items: ['pull-request-number'],
      });
      const { rerender } = renderHook(() => useStatusLine());

      expect(child_process.exec).toHaveBeenCalledOnce();

      await act(async () => {
        execCallback(new Error('gh not authenticated'), '', '');
      });

      expect(debugLogMock.warn).toHaveBeenCalledWith(
        'statusline: gh pr view failed:',
        'gh not authenticated',
      );

      mockUIState.sessionStats.lastPromptTokenCount = 101;
      rerender();
      await act(async () => {
        vi.advanceTimersByTime(300);
      });

      expect(child_process.exec).toHaveBeenCalledTimes(2);
      expect(lastExecCommand).toBe('gh pr view --json number --jq .number');
    });
  });

  // --- Command execution --- （コマンド実行）

  // 【補足】command 型ステータスラインのコマンド実行と出力の整形を確認するテスト群。
  describe('command execution', () => {
    // 【補足】マウント直後に設定されたコマンドが 1 回実行される。
    it('executes configured command on mount', () => {
      setStatusLineConfig({ type: 'command', command: 'echo hello' });
      renderHook(() => useStatusLine());
      expect(child_process.exec).toHaveBeenCalledOnce();
      expect(lastExecCommand).toBe('echo hello');
    });

    // 【補足】exec のオプション: 作業ディレクトリはプロジェクト、タイムアウト 5 秒、出力バッファ上限 10KB。
    // 遅いコマンドや巨大な出力で UI が固まるのを防ぐための制限。
    it('passes correct options to exec', () => {
      setStatusLineConfig({ type: 'command', command: 'echo hello' });
      renderHook(() => useStatusLine());
      const callArgs = vi.mocked(child_process.exec).mock.calls[0];
      const opts = callArgs[1] as {
        cwd: string;
        timeout: number;
        maxBuffer: number;
      };
      expect(opts.cwd).toBe('/test/dir');
      expect(opts.timeout).toBe(5000);
      expect(opts.maxBuffer).toBe(1024 * 10);
    });

    // 【補足】1 行の出力は 1 要素の配列になる（末尾の改行は取り除く）。
    it('returns single line as array', async () => {
      setStatusLineConfig({ type: 'command', command: 'echo hello' });
      const { result } = renderHook(() => useStatusLine());

      await act(async () => {
        execCallback(null, 'hello world\n', '');
      });

      expect(result.current.lines).toEqual(['hello world']);
    });

    // 【補足】複数行の出力は行ごとの配列になる。
    it('returns all lines when stdout has multiple lines', async () => {
      setStatusLineConfig({ type: 'command', command: 'echo lines' });
      const { result } = renderHook(() => useStatusLine());

      await act(async () => {
        execCallback(null, 'first line\nsecond line\n', '');
      });

      expect(result.current.lines).toEqual(['first line', 'second line']);
    });

    // 【補足】空行は取り除かれる。
    it('filters empty lines from output', async () => {
      setStatusLineConfig({ type: 'command', command: 'echo lines' });
      const { result } = renderHook(() => useStatusLine());

      await act(async () => {
        execCallback(null, '\n\nreal content\n', '');
      });

      expect(result.current.lines).toEqual(['real content']);
    });

    // 【補足】フッターの高さを抑えるため、表示は最大 2 行（MAX_STATUS_LINES）に切り詰める。
    it('caps output at 2 lines', async () => {
      setStatusLineConfig({ type: 'command', command: 'echo lines' });
      const { result } = renderHook(() => useStatusLine());

      await act(async () => {
        execCallback(null, 'line1\nline2\nline3\nline4\n', '');
      });

      expect(result.current.lines).toEqual(['line1', 'line2']);
    });

    // 【補足】Windows 形式の改行（\r\n）も正しく分割される。
    it('handles \\r\\n line endings', async () => {
      setStatusLineConfig({ type: 'command', command: 'echo lines' });
      const { result } = renderHook(() => useStatusLine());

      await act(async () => {
        execCallback(null, 'line1\r\nline2\r\n', '');
      });

      expect(result.current.lines).toEqual(['line1', 'line2']);
    });

    // 【補足】改行だけの出力は表示なし。
    it('returns empty when stdout is only newlines', async () => {
      setStatusLineConfig({ type: 'command', command: 'echo lines' });
      const { result } = renderHook(() => useStatusLine());

      await act(async () => {
        execCallback(null, '\n\n', '');
      });

      expect(result.current.lines).toEqual([]);
    });

    // 【補足】コマンドが失敗したら表示なし（エラーメッセージを表示しない）。
    it('returns null when command fails', async () => {
      setStatusLineConfig({ type: 'command', command: 'bad-cmd' });
      const { result } = renderHook(() => useStatusLine());

      await act(async () => {
        execCallback(new Error('command not found'), '', '');
      });

      expect(result.current.lines).toEqual([]);
    });

    // 【補足】標準出力が空なら表示なし。
    it('returns null when stdout is empty', async () => {
      setStatusLineConfig({ type: 'command', command: 'echo -n' });
      const { result } = renderHook(() => useStatusLine());

      await act(async () => {
        execCallback(null, '', '');
      });

      expect(result.current.lines).toEqual([]);
    });
  });

  // --- stdin JSON input --- （stdin に渡す JSON 入力）

  // 【補足】コマンドの stdin に渡すセッション情報 JSON（StatusLineCommandInput）の中身を確認するテスト群。
  // ユーザーのスクリプトはこの JSON を読んで、追加の問い合わせなしにモデル名やトークン数を表示できる。
  describe('stdin JSON input', () => {
    // 【補足】セッション ID・CLI バージョン・モデル表示名・作業ディレクトリが含まれる。
    it('writes JSON to stdin with session context', () => {
      setStatusLineConfig({ type: 'command', command: 'cat' });
      renderHook(() => useStatusLine());

      const input = JSON.parse(stdinWrittenData);
      expect(input.session_id).toBe('test-session');
      expect(input.version).toBe('1.0.0');
      expect(input.model.display_name).toBe('Test Model');
      expect(input.workspace.current_dir).toBe('/test/dir');
    });

    // 【補足】ブランチ名があれば git.branch に入る。
    it('includes git branch when available', () => {
      mockUIState.branchName = 'feature/test';
      setStatusLineConfig({ type: 'command', command: 'cat' });
      renderHook(() => useStatusLine());

      const input = JSON.parse(stdinWrittenData);
      expect(input.git.branch).toBe('feature/test');
    });

    // 【補足】ブランチ名が無い（git 管理外など）なら git キー自体を省く。
    it('omits git when branchName is falsy', () => {
      mockUIState.branchName = undefined;
      setStatusLineConfig({ type: 'command', command: 'cat' });
      renderHook(() => useStatusLine());

      const input = JSON.parse(stdinWrittenData);
      expect(input.git).toBeUndefined();
    });

    // 【補足】vim モード有効時は現在のモード（NORMAL/INSERT）が入る。
    it('includes vim mode when enabled', () => {
      mockVimMode.vimEnabled = true;
      mockVimMode.vimMode = 'NORMAL';
      setStatusLineConfig({ type: 'command', command: 'cat' });
      renderHook(() => useStatusLine());

      const input = JSON.parse(stdinWrittenData);
      expect(input.vim.mode).toBe('NORMAL');
    });

    // 【補足】vim モード無効時は vim キーを省く。
    it('omits vim when not enabled', () => {
      mockVimMode.vimEnabled = false;
      setStatusLineConfig({ type: 'command', command: 'cat' });
      renderHook(() => useStatusLine());

      const input = JSON.parse(stdinWrittenData);
      expect(input.vim).toBeUndefined();
    });

    // 【補足】コンテキストウィンドウの使用状況: 65536 / 131072 トークン → 使用 50%、残り 50%。
    it('includes context window usage data', () => {
      mockUIState.sessionStats.lastPromptTokenCount = 65536;
      setStatusLineConfig({ type: 'command', command: 'cat' });
      renderHook(() => useStatusLine());

      const input = JSON.parse(stdinWrittenData);
      expect(input.context_window.context_window_size).toBe(131072);
      expect(input.context_window.used_percentage).toBe(50);
      expect(input.context_window.remaining_percentage).toBe(50);
      expect(input.context_window.current_usage).toBe(65536);
    });

    // 【補足】モデルごとの API 統計とトークン数が snake_case のキー（total_requests 等）で入り、
    // 入出力トークンの合計も context_window に集計されること。内部名 candidates は completion に変換される。
    it('includes per-model metrics and aggregated token counts', () => {
      mockUIState.sessionStats.metrics.models = {
        'test-model': {
          api: { totalRequests: 5, totalErrors: 1, totalLatencyMs: 2000 },
          tokens: {
            prompt: 1000,
            candidates: 500,
            total: 1500,
            cached: 200,
            thoughts: 100,
          },
        },
      } as never;
      setStatusLineConfig({ type: 'command', command: 'cat' });
      renderHook(() => useStatusLine());

      const input = JSON.parse(stdinWrittenData);
      expect(input.metrics.models['test-model'].api.total_requests).toBe(5);
      expect(input.metrics.models['test-model'].api.total_errors).toBe(1);
      expect(input.metrics.models['test-model'].tokens.prompt).toBe(1000);
      expect(input.metrics.models['test-model'].tokens.completion).toBe(500);
      expect(input.metrics.models['test-model'].tokens.cached).toBe(200);
      expect(input.metrics.models['test-model'].tokens.thoughts).toBe(100);
      expect(input.context_window.total_input_tokens).toBe(1000);
      expect(input.context_window.total_output_tokens).toBe(500);
    });

    // 【補足】コンテキストウィンドウサイズが取れない場合は 0 として扱い、使用率の計算で 0 除算しない。
    it('falls back to zero when contextWindowSize is unavailable', () => {
      // Persistent (not Once): the hook reads getContentGeneratorConfig both at
      // render scope (reasoning-effort trigger key) and inside the data builder,
      // so simulate "unavailable" for every call rather than just the first.
      // 永続的に（Once ではなく）設定する: フックは getContentGeneratorConfig を描画時（推論レベルの
      // 変更検知用キー）とデータ構築関数の中の両方で読むので、最初の 1 回だけでなく毎回「取得できない」を模擬する。
      mockConfig.getContentGeneratorConfig.mockReturnValue(null as never);
      setStatusLineConfig({ type: 'command', command: 'cat' });
      renderHook(() => useStatusLine());

      const input = JSON.parse(stdinWrittenData);
      expect(input.context_window.context_window_size).toBe(0);
      expect(input.context_window.used_percentage).toBe(0);
    });

    // 【補足】CLI バージョンが空文字なら 'unknown' にする。
    it('falls back to "unknown" when getCliVersion returns empty', () => {
      mockConfig.getCliVersion.mockReturnValueOnce('');
      setStatusLineConfig({ type: 'command', command: 'cat' });
      renderHook(() => useStatusLine());

      const input = JSON.parse(stdinWrittenData);
      expect(input.version).toBe('unknown');
    });

    // 【補足】UI 状態の現在モデル名が空なら Config のモデル表示名を使う（プリセット側と同じフォールバック）。
    it('falls back to model from config when currentModel is empty', () => {
      mockUIState.currentModel = '';
      setStatusLineConfig({ type: 'command', command: 'cat' });
      renderHook(() => useStatusLine());

      const input = JSON.parse(stdinWrittenData);
      expect(input.model.display_name).toBe('Test Model');
    });

    // 【補足】高速サブエージェント用モデルではなく、セッション本体のモデル名を送る（プリセット側と同じ方針）。
    it('sends the session model when config is scoped to a fast subagent', () => {
      mockUIState.currentModel = 'main-model';
      mockConfig.getModelDisplayName.mockReturnValue('Fast Model');
      setStatusLineConfig({ type: 'command', command: 'cat' });

      renderHook(() => useStatusLine());

      const input = JSON.parse(stdinWrittenData);
      expect(input.model.display_name).toBe('Main Model');
    });
  });

  // --- Stale generation handling --- （古い世代（generation）の結果の扱い）

  // 【補足】フックは実行ごとに世代番号（generation）を増やし、完了コールバックが最新世代のものかを確認する。
  // 古い実行の結果が後から届いて、新しい表示を上書きしてしまうのを防ぐ仕組みのテスト。
  describe('stale generation', () => {
    it('ignores callback from stale generation and accepts fresh one', async () => {
      setStatusLineConfig({ type: 'command', command: 'echo test' });
      const { result, rerender } = renderHook(() => useStatusLine());

      // Capture first callback （1 回目のコールバックを保持しておく）
      const firstCallback = execCallback;

      // Trigger a state change to cause re-execution （状態を変えて再実行を起こす）
      mockUIState.currentModel = 'new-model';
      rerender();

      // Advance debounce timer — triggers second exec （デバウンスのタイマーを進める — 2 回目の exec が起動する）
      await act(async () => {
        vi.advanceTimersByTime(300);
      });

      // Capture second (current) callback （2 回目（現在の）コールバックを保持する）
      const secondCallback = execCallback;

      // Resolve the stale first callback — should be ignored （古い 1 回目のコールバックを完了させる — 無視されるはず）
      await act(async () => {
        firstCallback(null, 'stale output\n', '');
      });
      expect(result.current.lines).toEqual([]);

      // Resolve the fresh second callback — should be accepted （新しい 2 回目のコールバックを完了させる — 採用されるはず）
      await act(async () => {
        secondCallback(null, 'fresh output\n', '');
      });
      expect(result.current.lines).toEqual(['fresh output']);
    });
  });

  // --- Debouncing --- （デバウンス）

  // 【補足】デバウンス（debounce）: 短時間に連続した変化を、最後の変化から一定時間（300ms）待って 1 回にまとめる手法。
  // モデル名が立て続けに変わっても、コマンドを毎回起動しないことを確認する。
  describe('debouncing', () => {
    it('debounces rapid state changes to a single exec', async () => {
      setStatusLineConfig({ type: 'command', command: 'echo test' });
      const { rerender } = renderHook(() => useStatusLine());

      // Initial mount exec （マウント時の実行）
      expect(child_process.exec).toHaveBeenCalledTimes(1);

      // Rapid state changes （立て続けの状態変化）
      mockUIState.currentModel = 'model-1';
      rerender();
      mockUIState.currentModel = 'model-2';
      rerender();
      mockUIState.currentModel = 'model-3';
      rerender();

      // Before debounce expires, no additional execs （デバウンスの待ち時間が切れる前は、追加の exec は無い）
      expect(child_process.exec).toHaveBeenCalledTimes(1);

      // After debounce （デバウンス後）
      await act(async () => {
        vi.advanceTimersByTime(300);
      });

      // Should have exactly one debounced exec (total 2: mount + debounced) （デバウンスされた exec がちょうど 1 回だけ起きるはず（合計 2 回: マウント時 + デバウンス後））
      expect(child_process.exec).toHaveBeenCalledTimes(2);
    });
  });

  // --- Explicit opt-out via `ui.statusLine: null` --- （`ui.statusLine: null` による明示的な無効化）

  // 【補足】実行中にステータスラインが無効化されたときの後始末のテスト群。
  describe('config removal', () => {
    // 【補足】無効化されたら、すでに表示していた出力も消える。
    it('clears output when status line is explicitly disabled (null)', async () => {
      setStatusLineConfig({ type: 'command', command: 'echo hello' });
      const { result, rerender } = renderHook(() => useStatusLine());

      await act(async () => {
        execCallback(null, 'hello\n', '');
      });
      expect(result.current.lines).toEqual(['hello']);

      // Explicit opt-out （明示的な無効化）
      setStatusLineConfig(null);
      rerender();

      expect(result.current.lines).toEqual([]);
    });

    // 【補足】デバウンス待ち中に無効化されたら、待ちタイマーを取り消し、実行中の子プロセスも kill すること。
    // 取り消さないと、無効にしたはずのコマンドが後から起動してしまう。
    it('cancels pending debounce and kills child when status line is disabled (null)', async () => {
      setStatusLineConfig({ type: 'command', command: 'echo hello' });
      const { rerender } = renderHook(() => useStatusLine());
      expect(child_process.exec).toHaveBeenCalledTimes(1);

      // Trigger a debounced update (timer is pending) （デバウンスされた更新を発生させる（タイマーが保留中の状態））
      mockUIState.currentModel = 'new-model';
      rerender();

      // Disable before debounce fires （デバウンスが発火する前に無効化する）
      setStatusLineConfig(null);
      rerender();

      expect(mockKill).toHaveBeenCalled();

      // Advancing past debounce should not trigger another exec （デバウンスの時間を過ぎても、新たな exec は起きないはず）
      const callsBefore = vi.mocked(child_process.exec).mock.calls.length;
      await act(async () => {
        vi.advanceTimersByTime(300);
      });
      expect(vi.mocked(child_process.exec).mock.calls.length).toBe(callsBefore);
    });
  });

  // --- Cleanup on unmount --- （アンマウント時の後始末）

  // 【補足】コンポーネントのアンマウント（フッターが消える、CLI 終了など）時に子プロセスやタイマーを残さないことのテスト群。
  // 残すとプロセスが孤児になったり、破棄済みコンポーネントの状態を更新しようとしたりする。
  describe('cleanup', () => {
    // 【補足】実行中の子プロセスは kill される。
    it('kills active child process on unmount', () => {
      setStatusLineConfig({ type: 'command', command: 'sleep 10' });
      const { unmount } = renderHook(() => useStatusLine());

      expect(mockKill).not.toHaveBeenCalled();
      unmount();
      expect(mockKill).toHaveBeenCalled();
    });

    // 【補足】デバウンス待ちのタイマーも取り消される。
    it('clears debounce timer on unmount', async () => {
      setStatusLineConfig({ type: 'command', command: 'echo test' });
      const { rerender, unmount } = renderHook(() => useStatusLine());

      // Trigger a debounced update （デバウンスされた更新を発生させる）
      mockUIState.currentModel = 'new-model';
      rerender();

      // Unmount before debounce fires （デバウンスが発火する前にアンマウントする）
      unmount();

      // Advance past debounce — should not cause additional exec （デバウンスの時間を過ぎても、追加の exec は起きないはず）
      const callsBefore = vi.mocked(child_process.exec).mock.calls.length;
      await act(async () => {
        vi.advanceTimersByTime(300);
      });
      expect(vi.mocked(child_process.exec).mock.calls.length).toBe(callsBefore);
    });
  });

  // --- stdin error handling --- （stdin のエラー処理）

  // 【補足】子プロセスの stdin へ JSON を書き込む際のエラー処理のテスト群。コマンドが stdin を読まずに
  // 先に終了すると、書き込み側で EPIPE（パイプの相手がいない）エラーが発生する。
  describe('stdin error handling', () => {
    // 【補足】EPIPE は「コマンドが stdin を使わなかった」だけなので、例外にせず黙って無視する。
    it('silently handles EPIPE errors', () => {
      setStatusLineConfig({ type: 'command', command: 'echo test' });
      renderHook(() => useStatusLine());

      expect(stdinErrorHandler).toBeDefined();
      const epipeError = new Error('EPIPE') as NodeJS.ErrnoException;
      epipeError.code = 'EPIPE';

      // Should not throw （例外を投げないはず）
      expect(() => stdinErrorHandler!(epipeError)).not.toThrow();
    });

    // 【補足】EPIPE 以外のエラー（EIO など）もクラッシュさせない（ログには出す）。
    it('logs non-EPIPE stdin errors', () => {
      setStatusLineConfig({ type: 'command', command: 'echo test' });
      renderHook(() => useStatusLine());

      expect(stdinErrorHandler).toBeDefined();
      const otherError = new Error('EIO') as NodeJS.ErrnoException;
      otherError.code = 'EIO';

      // Should not throw but should log (we can't easily check debugLog here,
      // but we verify it doesn't crash)
      // 例外は投げないがログには出すはず（ここでは debugLog を簡単には確認できないので、
      // クラッシュしないことだけを検証する）
      expect(() => stdinErrorHandler!(otherError)).not.toThrow();
    });
  });

  // --- Command change triggers immediate re-execution --- （コマンド変更で即座に再実行する）

  // 【補足】設定のコマンド自体が変わった場合は、デバウンスを待たずにすぐ再実行するテスト群。
  describe('command change', () => {
    it('re-executes immediately when command changes', async () => {
      setStatusLineConfig({ type: 'command', command: 'echo first' });
      const { rerender } = renderHook(() => useStatusLine());
      expect(child_process.exec).toHaveBeenCalledTimes(1);

      // Resolve first exec （1 回目の exec を完了させる）
      await act(async () => {
        execCallback(null, 'first\n', '');
      });

      // Change command （コマンドを変更する）
      setStatusLineConfig({ type: 'command', command: 'echo second' });
      rerender();

      // Should re-execute immediately (not debounced) （デバウンスなしで即座に再実行されるはず）
      expect(child_process.exec).toHaveBeenCalledTimes(2);
      expect(lastExecCommand).toBe('echo second');
    });

    // 【補足】デバウンス待ちの最中にコマンドが変わったら、即時再実行し、保留中のデバウンスは取り消す（二重実行しない）。
    it('cancels pending debounce when command changes', async () => {
      setStatusLineConfig({ type: 'command', command: 'echo first' });
      const { rerender } = renderHook(() => useStatusLine());
      expect(child_process.exec).toHaveBeenCalledTimes(1);

      // Trigger a debounced update （デバウンスされた更新を発生させる）
      mockUIState.currentModel = 'new-model';
      rerender();

      // Change command before debounce fires （デバウンスが発火する前にコマンドを変更する）
      setStatusLineConfig({ type: 'command', command: 'echo second' });
      rerender();

      // Immediate re-exec from command change (mount + command change = 2) （コマンド変更による即時の再実行（マウント時 + コマンド変更 = 2 回））
      expect(child_process.exec).toHaveBeenCalledTimes(2);

      // Debounce fires but should not cause a third exec (was cleared) （デバウンスの時間が来ても 3 回目の exec は起きないはず（取り消されている））
      await act(async () => {
        vi.advanceTimersByTime(300);
      });
      expect(child_process.exec).toHaveBeenCalledTimes(2);
    });
  });

  // --- State change triggers --- （状態変化をきっかけにした更新）

  // 【補足】stdin JSON に含まれる値（セッション ID、トークン数、ブランチ、ツール呼び出し数、vim モード、
  // 変更行数）が変わると、デバウンス後にコマンドが再実行されることを確認するテスト群。
  describe('state change triggers', () => {
    // 【補足】セッション再開（/resume）でセッション ID だけが変わり、表示用の数値が同じでも再実行され、
    // 新しいセッション ID が stdin に渡ること。
    it('refreshes a resumed session even when all displayed metrics stay the same', async () => {
      setStatusLineConfig({ type: 'command', command: 'echo test' });
      const { rerender } = renderHook(() => useStatusLine());
      expect(JSON.parse(stdinWrittenData).session_id).toBe('test-session');
      stdinWrittenData = '';
      mockUIState.sessionStats = {
        ...mockUIState.sessionStats,
        sessionId: 'resumed-session',
      };
      rerender();
      await act(async () => {
        vi.advanceTimersByTime(300);
      });
      expect(child_process.exec).toHaveBeenCalledTimes(2);
      expect(JSON.parse(stdinWrittenData).session_id).toBe('resumed-session');
    });

    it('triggers update when prompt token count changes', async () => {
      setStatusLineConfig({ type: 'command', command: 'echo test' });
      const { rerender } = renderHook(() => useStatusLine());
      expect(child_process.exec).toHaveBeenCalledTimes(1);

      mockUIState.sessionStats.lastPromptTokenCount = 200;
      rerender();

      await act(async () => {
        vi.advanceTimersByTime(300);
      });

      expect(child_process.exec).toHaveBeenCalledTimes(2);
    });

    it('triggers update when branch changes', async () => {
      setStatusLineConfig({ type: 'command', command: 'echo test' });
      const { rerender } = renderHook(() => useStatusLine());
      expect(child_process.exec).toHaveBeenCalledTimes(1);

      mockUIState.branchName = 'feature/new';
      rerender();

      await act(async () => {
        vi.advanceTimersByTime(300);
      });

      expect(child_process.exec).toHaveBeenCalledTimes(2);
    });

    it('triggers update when tool calls change', async () => {
      setStatusLineConfig({ type: 'command', command: 'echo test' });
      const { rerender } = renderHook(() => useStatusLine());
      expect(child_process.exec).toHaveBeenCalledTimes(1);

      mockUIState.sessionStats.metrics.tools.totalCalls = 5;
      rerender();

      await act(async () => {
        vi.advanceTimersByTime(300);
      });

      expect(child_process.exec).toHaveBeenCalledTimes(2);
    });

    it('triggers update when vim mode is toggled off', async () => {
      mockVimMode.vimEnabled = true;
      mockVimMode.vimMode = 'NORMAL';
      setStatusLineConfig({ type: 'command', command: 'echo test' });
      const { rerender } = renderHook(() => useStatusLine());
      expect(child_process.exec).toHaveBeenCalledTimes(1);

      // Disable vim — effectiveVim changes from 'NORMAL' to undefined （vim を無効化する — effectiveVim が 'NORMAL' から undefined に変わる）
      mockVimMode.vimEnabled = false;
      rerender();

      await act(async () => {
        vi.advanceTimersByTime(300);
      });

      expect(child_process.exec).toHaveBeenCalledTimes(2);
    });

    it('triggers update when file lines change', async () => {
      setStatusLineConfig({ type: 'command', command: 'echo test' });
      const { rerender } = renderHook(() => useStatusLine());
      expect(child_process.exec).toHaveBeenCalledTimes(1);

      mockUIState.sessionStats.metrics.files.totalLinesAdded = 50;
      rerender();

      await act(async () => {
        vi.advanceTimersByTime(300);
      });

      expect(child_process.exec).toHaveBeenCalledTimes(2);
    });
  });

  // --- Process killed on new update --- （新しい更新時に古いプロセスを kill する）

  // 【補足】新しい実行を始めるときに、まだ動いている前回の子プロセスを kill すること（プロセスの溜まりすぎ防止）。
  describe('process management', () => {
    it('kills previous process when starting new execution', async () => {
      setStatusLineConfig({ type: 'command', command: 'echo test' });
      const { rerender } = renderHook(() => useStatusLine());

      const firstKill = mockKill;

      // Trigger re-execution via state change （状態変化で再実行を起こす）
      mockUIState.currentModel = 'new-model';
      rerender();
      await act(async () => {
        vi.advanceTimersByTime(300);
      });

      expect(firstKill).toHaveBeenCalled();
    });
  });

  // --- Spawn failure handling (issue #3264) ---
  //
  // On macOS with Node 22, exec() can throw synchronously with EBADF when
  // stdio pipe setup fails. The throw must not escape doUpdate() — or the
  // setTimeout callback — or the whole CLI crashes.
  //
  // 日本語
  // --- 子プロセス起動失敗の処理（issue #3264） ---
  // macOS + Node 22 では、stdio のパイプ準備に失敗すると exec() が EBADF で同期的に例外を投げることがある。
  // この例外を doUpdate()（や setTimeout のコールバック）の外へ漏らしてはならない。漏れると CLI 全体がクラッシュする。

  describe('spawn failure handling', () => {
    // 【補足】exec が同期的に例外を投げても、フックの描画は失敗せず、表示は空になるだけであること。
    it('does not crash when exec throws synchronously (EBADF)', () => {
      vi.mocked(child_process.exec).mockImplementationOnce((() => {
        const err = new Error('spawn EBADF') as NodeJS.ErrnoException;
        err.code = 'EBADF';
        throw err;
      }) as unknown as typeof child_process.exec);

      setStatusLineConfig({ type: 'command', command: 'echo test' });

      let result: { current: { lines: string[] } } | undefined;
      expect(() => {
        result = renderHook(() => useStatusLine()).result;
      }).not.toThrow();
      expect(result!.current.lines).toEqual([]);
    });

    // 【補足】1 回目の exec が例外を投げた後も、状態管理（実行中の子プロセス参照・世代番号）が壊れず、
    // 次の状態変化で正常に再実行・表示できること。
    it('recovers on subsequent state changes after a sync exec failure', async () => {
      // First call throws, subsequent calls succeed with the default mock. （1 回目は例外、以降は既定のモックで成功する）
      // Verifies activeChildRef and generationRef don't get wedged. （activeChildRef と generationRef が詰まった状態にならないことを検証する）
      vi.mocked(child_process.exec).mockImplementationOnce((() => {
        const err = new Error('spawn EBADF') as NodeJS.ErrnoException;
        err.code = 'EBADF';
        throw err;
      }) as unknown as typeof child_process.exec);

      setStatusLineConfig({ type: 'command', command: 'echo test' });
      const { result, rerender } = renderHook(() => useStatusLine());

      expect(result.current.lines).toEqual([]);
      expect(child_process.exec).toHaveBeenCalledTimes(1);

      // Trigger a re-execution via state change — should use the default mock. （状態変化で再実行を起こす — 既定のモックが使われるはず）
      mockUIState.currentModel = 'new-model';
      rerender();
      await act(async () => {
        vi.advanceTimersByTime(300);
      });

      expect(child_process.exec).toHaveBeenCalledTimes(2);
      await act(async () => {
        execCallback(null, 'recovered\n', '');
      });
      expect(result.current.lines).toEqual(['recovered']);
    });
  });

  // --- Output deduplication (cuts unnecessary Footer re-renders) --- （出力の重複排除（不要なフッター再描画を減らす））

  // 【補足】React は状態の参照が同じなら再描画を省けるので、出力内容が前回と同じなら同じ配列オブジェクトを
  // 返し続けることを確認するテスト群。定期更新で同じ出力が続く場合の無駄な描画を防ぐ。
  describe('output deduplication', () => {
    it('preserves the same lines array reference when output is unchanged', async () => {
      setStatusLineConfig({ type: 'command', command: 'echo same' });
      const { result, rerender } = renderHook(() => useStatusLine());

      await act(async () => {
        execCallback(null, 'same output\n', '');
      });
      const firstRef = result.current.lines;
      expect(firstRef).toEqual(['same output']);

      // Trigger another exec with identical output (e.g. via state change). （同じ出力になる別の exec を起こす（例: 状態変化経由））
      mockUIState.currentModel = 'new-model';
      rerender();
      await act(async () => {
        vi.advanceTimersByTime(300);
      });
      await act(async () => {
        execCallback(null, 'same output\n', '');
      });

      // Reference preserved → React can skip the Footer re-render. （参照が保たれる → React はフッターの再描画を省略できる）
      expect(result.current.lines).toBe(firstRef);
    });

    // 【補足】出力が変われば新しい配列（別の参照）になり、再描画される。
    it('produces a new reference when output changes', async () => {
      setStatusLineConfig({ type: 'command', command: 'echo tick' });
      const { result, rerender } = renderHook(() => useStatusLine());

      await act(async () => {
        execCallback(null, 'first\n', '');
      });
      const firstRef = result.current.lines;
      expect(firstRef).toEqual(['first']);

      mockUIState.currentModel = 'new-model';
      rerender();
      await act(async () => {
        vi.advanceTimersByTime(300);
      });
      await act(async () => {
        execCallback(null, 'second\n', '');
      });

      expect(result.current.lines).not.toBe(firstRef);
      expect(result.current.lines).toEqual(['second']);
    });
  });

  // --- refreshInterval (periodic refresh) ---
  // --- 定期更新の間隔設定（refreshInterval） ---

  // 【補足】command 型の refreshInterval（秒）: 状態変化が無くても一定間隔でコマンドを再実行する設定のテスト群
  // （例: 時計やシステム負荷を表示するスクリプト向け）。setInterval の作成・取り消し・間隔変更を確認する。
  describe('refreshInterval', () => {
    it('re-executes the command every N seconds', async () => {
      setStatusLineConfig({
        type: 'command',
        command: 'echo tick',
        refreshInterval: 2,
      });
      renderHook(() => useStatusLine());

      // Mount executes once immediately （マウント時にすぐ 1 回実行される）
      expect(child_process.exec).toHaveBeenCalledTimes(1);
      await act(async () => {
        execCallback(null, 'tick 1\n', '');
      });

      // First interval tick after 2s — previous exec has completed, so
      // the tick is free to spawn a new one.
      // 2 秒後の最初の定期実行 — 前回の exec は完了しているので、新たに起動してよい。
      await act(async () => {
        vi.advanceTimersByTime(2000);
      });
      expect(child_process.exec).toHaveBeenCalledTimes(2);
      await act(async () => {
        execCallback(null, 'tick 2\n', '');
      });

      // Second interval tick after another 2s （さらに 2 秒後の 2 回目の定期実行）
      await act(async () => {
        vi.advanceTimersByTime(2000);
      });
      expect(child_process.exec).toHaveBeenCalledTimes(3);
    });

    // 【補足】refreshInterval を指定しなければ定期実行はしない（状態変化時だけ）。
    it('does not start an interval when refreshInterval is omitted', async () => {
      setStatusLineConfig({ type: 'command', command: 'echo static' });
      renderHook(() => useStatusLine());
      expect(child_process.exec).toHaveBeenCalledTimes(1);

      await act(async () => {
        vi.advanceTimersByTime(60_000);
      });
      // Still only the mount exec — no periodic refresh （マウント時の 1 回だけのまま — 定期更新は無い）
      expect(child_process.exec).toHaveBeenCalledTimes(1);
    });

    // 【補足】1 秒未満の間隔は無効な設定として拒否し、定期実行を予約しない（コマンドの連打を防ぐ）。
    it('rejects refreshInterval < 1 (no interval scheduled)', async () => {
      setStatusLineConfig({
        type: 'command',
        command: 'echo tick',
        refreshInterval: 0.5,
      });
      renderHook(() => useStatusLine());
      expect(child_process.exec).toHaveBeenCalledTimes(1);

      await act(async () => {
        vi.advanceTimersByTime(60_000);
      });
      expect(child_process.exec).toHaveBeenCalledTimes(1);
    });

    // 【補足】Infinity などの有限でない値も拒否する。
    it('rejects non-finite refreshInterval (no interval scheduled)', async () => {
      setStatusLineConfig({
        type: 'command',
        command: 'echo tick',
        refreshInterval: Number.POSITIVE_INFINITY,
      });
      renderHook(() => useStatusLine());
      expect(child_process.exec).toHaveBeenCalledTimes(1);

      await act(async () => {
        vi.advanceTimersByTime(60_000);
      });
      expect(child_process.exec).toHaveBeenCalledTimes(1);
    });

    // 【補足】ステータスライン設定が削除されたら定期実行のタイマーも取り除かれる。
    it('clears the interval when config is removed', async () => {
      setStatusLineConfig({
        type: 'command',
        command: 'echo tick',
        refreshInterval: 1,
      });
      const { rerender } = renderHook(() => useStatusLine());
      expect(child_process.exec).toHaveBeenCalledTimes(1);

      // Remove the config — the interval should be torn down. （設定を削除する — 定期実行は取り外されるはず）
      setStatusLineConfig(undefined);
      rerender();

      const callsAfterRemoval = vi.mocked(child_process.exec).mock.calls.length;

      await act(async () => {
        vi.advanceTimersByTime(10_000);
      });
      expect(vi.mocked(child_process.exec).mock.calls.length).toBe(
        callsAfterRemoval,
      );
    });

    // 【補足】間隔が変更されたら、古いタイマーを取り消して新しい間隔で予約し直すこと。
    it('reschedules when refreshInterval changes', async () => {
      setStatusLineConfig({
        type: 'command',
        command: 'echo tick',
        refreshInterval: 5,
      });
      const { rerender } = renderHook(() => useStatusLine());
      expect(child_process.exec).toHaveBeenCalledTimes(1);
      await act(async () => {
        execCallback(null, 'tick\n', '');
      });

      // 2s passes — not yet a tick on the 5s schedule. （2 秒経過 — 5 秒間隔の予定ではまだ実行されない）
      await act(async () => {
        vi.advanceTimersByTime(2000);
      });
      expect(child_process.exec).toHaveBeenCalledTimes(1);

      // Swap to a 1s interval — the old 5s timer must be cleared, not kept. （1 秒間隔に切り替える — 古い 5 秒のタイマーは残さず取り消されなければならない）
      setStatusLineConfig({
        type: 'command',
        command: 'echo tick',
        refreshInterval: 1,
      });
      rerender();

      // 1s later — fires on the new schedule. （1 秒後 — 新しい間隔で発火する）
      await act(async () => {
        vi.advanceTimersByTime(1000);
      });
      expect(child_process.exec).toHaveBeenCalledTimes(2);
    });

    // 【補足】アンマウント時に定期実行のタイマーが取り消される。
    it('clears the interval on unmount', async () => {
      setStatusLineConfig({
        type: 'command',
        command: 'echo tick',
        refreshInterval: 1,
      });
      const { unmount } = renderHook(() => useStatusLine());
      expect(child_process.exec).toHaveBeenCalledTimes(1);

      unmount();

      const callsAfterUnmount = vi.mocked(child_process.exec).mock.calls.length;
      await act(async () => {
        vi.advanceTimersByTime(10_000);
      });
      expect(vi.mocked(child_process.exec).mock.calls.length).toBe(
        callsAfterUnmount,
      );
    });

    // 【補足】コマンドの実行時間が refreshInterval より長い場合、前回の実行中は定期実行をスキップすること。
    // スキップしないと、毎回実行中のプロセスを kill して世代番号を進めてしまい、結果が永遠に表示されない（飢餓状態）。
    it('skips periodic ticks while a previous exec is still running', async () => {
      // Starvation regression (#3383 review): with refreshInterval < command
      // latency, if every tick called doUpdate() it would kill the in-flight
      // child, generation++ would stale the eventual callback, and the user
      // would never see any output. This test asserts BOTH the guard (exec
      // call count) AND the user-visible result (rendered lines).
      // 飢餓状態（starvation）の回帰テスト（#3383 のレビュー）: refreshInterval がコマンドの実行時間より短い場合、
      // 毎回の定期実行で doUpdate() を呼ぶと実行中の子プロセスが kill され、generation++ によって最終的な
      // コールバックが古いものと見なされ、ユーザーには何も表示されなくなる。このテストはガード（exec の呼び出し回数）と
      // ユーザーに見える結果（描画される行）の両方を検証する。
      setStatusLineConfig({
        type: 'command',
        command: 'slow-command',
        refreshInterval: 1,
      });
      const { result } = renderHook(() => useStatusLine());

      // Mount exec: child is spawned, callback NOT yet resolved — child is
      // still "running" from the hook's perspective.
      // マウント時の exec: 子プロセスは起動されたが、コールバックはまだ呼ばれていない — フックから見ると
      // 子プロセスはまだ「実行中」。
      expect(child_process.exec).toHaveBeenCalledTimes(1);
      const pendingCallback = execCallback;

      // Several interval ticks pass while the first exec is in flight.
      // Each tick must detect the running child and skip doUpdate().
      // 1 回目の exec の実行中に、定期実行のタイミングが何度か過ぎる。
      // 各タイミングでは実行中の子プロセスを検出し、doUpdate() をスキップしなければならない。
      await act(async () => {
        vi.advanceTimersByTime(1000);
      });
      await act(async () => {
        vi.advanceTimersByTime(1000);
      });
      await act(async () => {
        vi.advanceTimersByTime(1000);
      });
      expect(child_process.exec).toHaveBeenCalledTimes(1);

      // First exec finally completes — activeChildRef clears. Without the
      // guard, generationRef would have bumped 3 times above and the next
      // line would be ignored as stale, leaving `lines` permanently empty.
      // 1 回目の exec がようやく完了 — activeChildRef がクリアされる。ガードが無ければ上で generationRef が
      // 3 回進んでいるので、次の行は古い結果として無視され、`lines` は永遠に空のままになる。
      await act(async () => {
        pendingCallback(null, 'done\n', '');
      });
      expect(result.current.lines).toEqual(['done']);

      // Next tick is now free to spawn a new exec. （次の定期実行では、新しい exec を起動してよい）
      await act(async () => {
        vi.advanceTimersByTime(1000);
      });
      expect(child_process.exec).toHaveBeenCalledTimes(2);
    });
  });
});
