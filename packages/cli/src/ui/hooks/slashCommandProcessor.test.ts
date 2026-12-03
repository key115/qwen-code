/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

// 【補足】このファイルの役割: スラッシュコマンド処理の中心フック useSlashCommandProcessor
// （./slashCommandProcessor.ts、呼び出し元は packages/cli/src/ui/AppContainer.tsx）の単体テスト。
// 検証範囲は大きく次のとおり:
//   1. コマンドの読み込み（組み込み・ファイル定義・MCP プロンプト・mod の各ローダー）と再読み込み
//   2. handleSlashCommand() による解析・実行・エラー表示・処理中フラグ（isProcessing）・キャンセル
//   3. action の戻り値（dialog / message / submit_prompt / confirm_action など）ごとの UI 反映
//   4. シェルコマンド承認フロー、コマンド名の解決優先順位、ライフサイクル、テレメトリとチャット記録
//   5. /btw ダイアログ、記録対象外コマンド（SLASH_COMMANDS_SKIP_RECORDING）、複数スキルの連結呼び出し
// 【補足】React フックは renderHook()（@testing-library/react）でコンポーネントなしに実行し、
// result.current から最新の戻り値（handleSlashCommand, slashCommands など）を取り出す。
// state を変える呼び出しは act() で包み、非同期の反映待ちは waitFor() で条件が満たされるまでリトライする。
import { act, renderHook, waitFor } from '@testing-library/react';
import process from 'node:process';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import {
  useSlashCommandProcessor,
  type SlashCommandProcessorActions,
} from './slashCommandProcessor.js';
import type {
  CommandContext,
  ConfirmActionReturn,
  ConfirmShellCommandsActionReturn,
  SlashCommand,
} from '../commands/types.js';
import { CommandKind } from '../commands/types.js';
import type { LoadedSettings } from '../../config/settings.js';
import type { HistoryItemBtw } from '../types.js';
import { MessageType } from '../types.js';
import { BuiltinCommandLoader } from '../../services/BuiltinCommandLoader.js';
import { FileCommandLoader } from '../../services/FileCommandLoader.js';
import { McpPromptLoader } from '../../services/McpPromptLoader.js';
import * as interactiveMods from '../../services/interactive-mod-session.js';
import { helpCommand } from '../commands/helpCommand.js';
import { quitCommand } from '../commands/quitCommand.js';
import {
  logoutCommand,
  upgradeCommand,
} from '../commands/subscription-commands.js';
import { clearCommand } from '../commands/clearCommand.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { rewindCommand } from '../commands/rewindCommand.js';
import { ExtensionRefreshState } from '../../config/extension-refresh-state.js';
import { refreshExtensionContentRuntime } from '../../config/extension-runtime-reload.js';
import {
  type LlmClient,
  SlashCommandStatus,
  ToolConfirmationOutcome,
  makeFakeConfig,
  MCPServerStatus,
  updateMCPServerStatus,
  recordSkillInvocation,
} from '@qwen-code/qwen-code-core';

// 【補足】vi.hoisted() は vi.mock() より先に評価される値を作るための仕組み。vi.mock() のファクトリは
// import 文より前（ファイル先頭）に巻き上げられて実行されるため、普通の const を参照すると未初期化になる。
// ここで作ったモック関数を、下の core パッケージのモックに差し込み、テスト内から呼び出しを検証する。
const {
  logSlashCommand,
  recordSkillInvocationMock,
  recordAutoSkillUsageMock,
  debugLoggerMock,
} = vi.hoisted(() => ({
  logSlashCommand: vi.fn(),
  recordSkillInvocationMock: vi.fn(),
  recordAutoSkillUsageMock: vi.fn(),
  debugLoggerMock: {
    isEnabled: vi.fn(() => false),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

// 【補足】Qwen サブスクリプションのログイン状態をテストごとに切り替えるためのモック。
// /logout・/upgrade などサブスクリプション専用コマンドの表示/実行可否がこれに依存する。
const isSubscriptionSignedIn = vi.hoisted(() => vi.fn(() => false));
vi.mock('@qwen-code/qwen-code-core/qwen/subscription-session.js', () => ({
  QwenSubscriptionSession: class {
    isSignedIn = isSubscriptionSignedIn;
    onChange = () => () => {};
  },
}));

// 【補足】core パッケージは本物（importOriginal）を基本にし、テレメトリ記録（logSlashCommand）、
// スキル呼び出し記録、デバッグロガー、IDE インストーラーだけを差し替える部分モック。
// こうすることで makeFakeConfig() などの本物のヘルパーは使いつつ、副作用（ログ送信など）を検証可能にしている。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...original,
    logSlashCommand,
    recordSkillInvocation: recordSkillInvocationMock,
    recordAutoSkillUsage: recordAutoSkillUsageMock,
    createDebugLogger: () => debugLoggerMock,
    getIdeInstaller: vi.fn().mockReturnValue(null),
  };
});

// 【補足】node:process をモックし、process.exit() で本当にテストプロセスが終了しないようにする。
// platform や cwd も固定値にして、実行環境によって結果が変わらないようにしている。
const { mockProcessExit } = vi.hoisted(() => ({
  mockProcessExit: vi.fn((_code?: number): never => undefined as never),
}));

vi.mock('node:process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:process')>();
  const mockProcess: Partial<NodeJS.Process> = {
    exit: mockProcessExit,
    platform: 'sunos',
    cwd: () => '/fake/dir',
    env: {},
    memoryUsage: actual.memoryUsage,
  } as unknown as NodeJS.Process;
  return {
    ...mockProcess,
    default: mockProcess,
  };
});

// 【補足】3 種類のコマンドローダー（組み込み / ファイル定義 / MCP プロンプト）をモックし、
// 各テストが loadCommands() の戻り値として任意のコマンド一覧を与えられるようにする（setupProcessorHook 参照）。
const mockBuiltinLoadCommands = vi.fn();
vi.mock('../../services/BuiltinCommandLoader.js', () => ({
  BuiltinCommandLoader: vi.fn().mockImplementation(() => ({
    loadCommands: mockBuiltinLoadCommands,
  })),
}));

const mockFileLoadCommands = vi.fn();
vi.mock('../../services/FileCommandLoader.js', () => ({
  FileCommandLoader: vi.fn().mockImplementation(() => ({
    loadCommands: mockFileLoadCommands,
  })),
}));

const mockMcpLoadCommands = vi.fn();
vi.mock('../../services/McpPromptLoader.js', () => ({
  McpPromptLoader: vi.fn().mockImplementation(() => ({
    loadCommands: mockMcpLoadCommands,
  })),
}));

// 【補足】セッション統計の Context、終了時クリーンアップ、キー入力フック、拡張機能の再読み込みは
// このテストの関心外なので、副作用の無いモックに置き換える。
vi.mock('../contexts/SessionContext.js', () => ({
  useSessionStats: vi.fn(() => ({
    stats: { sessionStartTime: new Date(0) },
  })),
}));

const { mockRunExitCleanup } = vi.hoisted(() => ({
  mockRunExitCleanup: vi.fn(),
}));

vi.mock('../../utils/cleanup.js', () => ({
  runExitCleanup: mockRunExitCleanup,
}));

vi.mock('./useKeypress.js', () => ({
  useKeypress: vi.fn(),
}));

vi.mock('../../config/extension-runtime-reload.js', () => ({
  refreshExtensionContentRuntime: vi.fn(async () => undefined),
}));

// 【補足】テスト用の SlashCommand を作るヘルパー。name/description/kind の既定値に overrides を上書きする
// （`...overrides` はスプレッド構文。Java でいえばビルダーで一部フィールドだけ差し替えるイメージ）。
function createTestCommand(
  overrides: Partial<SlashCommand>,
  kind: CommandKind = CommandKind.BUILT_IN,
): SlashCommand {
  return {
    name: 'test',
    description: 'a test command',
    kind,
    ...overrides,
  };
}

// 【補足】'a b c' のような空白区切りのパスから、親 a → 子 b → 孫 c のサブコマンド階層を作るヘルパー。
// 末端（c）だけに action を持たせ、途中は subCommands だけを持つ。
function createTestCommandPath(path: string): SlashCommand {
  const names = path.split(' ');
  let command = createTestCommand({
    name: names.at(-1) ?? path,
    action: vi.fn(),
  });

  for (let index = names.length - 2; index >= 0; index--) {
    command = createTestCommand({
      name: names[index],
      subCommands: [command],
    });
  }

  return command;
}

describe('useSlashCommandProcessor', () => {
  // 【補足】本物の BuiltinCommandLoader（vi.importActual でモックを外して取得）から読み込んだ /rewind と
  // その別名 /rollback を実行したときだけ、巻き戻し選択画面が 'slash-command' 由来として開かれることを検証する。
  // レジストリはコマンドを複製（clone）して登録するため、オブジェクトの同一性ではなく action の同一性で
  // 「本物の組み込み /rewind か」を判定していることを確認している。
  it.each(['rewind', 'rollback'])(
    'marks only the real registry-cloned builtin /%s as slash-origin rewind',
    async (invocation) => {
      const actual = await vi.importActual<
        typeof import('../../services/BuiltinCommandLoader.js')
      >('../../services/BuiltinCommandLoader.js');
      const loaderConfig = makeFakeConfig({});
      vi.spyOn(loaderConfig, 'isInteractive').mockReturnValue(false);
      const definitions = await new actual.BuiltinCommandLoader(
        loaderConfig,
      ).loadCommands(new AbortController().signal);
      const result = setupProcessorHook(
        definitions.filter((command) => command.name === 'rewind'),
      );
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));
      const registered = result.current.slashCommands[0];
      expect(registered).not.toBe(rewindCommand);
      expect(registered?.action).toBe(rewindCommand.action);
      await act(async () => {
        await result.current.handleSlashCommand(`/${invocation}`);
      });
      expect(mockOpenRewindSelector).toHaveBeenCalledExactlyOnceWith(
        'slash-command',
      );
    },
  );

  // 【補足】同名の別コマンド（ファイル定義や別の組み込み）で /rewind が置き換えられた場合は、
  // 組み込み専用の 'slash-command' 由来フラグを与えないことを検証する（なりすまし防止）。
  it.each([CommandKind.FILE, CommandKind.BUILT_IN])(
    'does not grant builtin rewind origin to a same-name replacement of kind %s',
    async (kind) => {
      const replacement = createTestCommand(
        {
          name: 'rewind',
          action: async () => ({ type: 'dialog', dialog: 'rewind' }),
        },
        kind,
      );
      const result = setupProcessorHook([rewindCommand], [replacement]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));
      expect(result.current.slashCommands[0]?.action).not.toBe(
        rewindCommand.action,
      );
      await act(async () => {
        await result.current.handleSlashCommand('/rewind');
      });
      expect(mockOpenRewindSelector).toHaveBeenCalledOnce();
      expect(mockOpenRewindSelector).not.toHaveBeenCalledWith('slash-command');
    },
  );

  // 【補足】以下はフックに渡す UI 側コールバック（履歴追加・ダイアログを開く等）のモック。
  // 各テストは「どのコールバックが・どんな引数で呼ばれたか」でフックの振る舞いを検証する。
  const mockAddItem = vi.fn();
  const mockUpdateItem = vi.fn();
  const mockClearItems = vi.fn();
  const mockLoadHistory = vi.fn();
  const mockOpenThemeDialog = vi.fn();
  const mockOpenAuthDialog = vi.fn();
  const mockOpenSettingsDialog = vi.fn();
  const mockOpenMemoryDialog = vi.fn();
  const mockOpenModelDialog = vi.fn();
  const mockOpenOutputStyleDialog = vi.fn();
  const mockOpenHelpDialog = vi.fn();
  const mockOpenRewindSelector = vi.fn();
  const mockHandleBranch = vi
    .fn<SlashCommandProcessorActions['handleBranch']>()
    .mockResolvedValue(undefined);
  const mockSetQuittingMessages = vi.fn();
  const mockClearPendingState = vi.fn();

  // 【補足】makeFakeConfig() は core が提供するテスト用の Config。チャット記録サービスだけは
  // recordSlashCommand の呼び出しを検証したいので vi.fn() に差し替えている。
  const mockConfig = makeFakeConfig({});
  mockConfig.getChatRecordingService = vi.fn().mockReturnValue({
    recordSlashCommand: vi.fn(),
  });
  const mockFireUserPromptExpansionEvent = vi.fn();
  const mockSettings = { merged: {} } as LoadedSettings;

  // 【補足】フックに渡す actions（ダイアログを開く・終了する等の UI 操作群）のモック一式。
  // SlashCommandProcessorActions 型を満たすため、検証しないものも vi.fn() で埋めている。
  const createMockActions = (): SlashCommandProcessorActions => ({
    openAuthDialog: mockOpenAuthDialog,
    openArenaDialog: vi.fn(),
    openThemeDialog: mockOpenThemeDialog,
    openEditorDialog: vi.fn(),
    openMemoryDialog: mockOpenMemoryDialog,
    openSettingsDialog: mockOpenSettingsDialog,
    openStatusLineDialog: vi.fn(),
    openModelDialog: mockOpenModelDialog,
    openOutputStyleDialog: mockOpenOutputStyleDialog,
    openTrustDialog: vi.fn(),
    openPermissionsDialog: vi.fn(),
    openApprovalModeDialog: vi.fn(),
    openHelpDialog: mockOpenHelpDialog,
    openResumeDialog: vi.fn(),
    handleResume: vi.fn(),
    handleBranch: mockHandleBranch,
    openDeleteDialog: vi.fn(),
    openDiffDialog: vi.fn(),
    quit: mockSetQuittingMessages,
    setDebugMessage: vi.fn(),
    dispatchExtensionStateUpdate: vi.fn(),
    addConfirmUpdateExtensionRequest: vi.fn(),
    openSubagentCreateDialog: vi.fn(),
    openAgentsManagerDialog: vi.fn(),
    openExtensionsManagerDialog: vi.fn(),
    openMcpDialog: vi.fn(),
    openHooksDialog: vi.fn(),
    openRewindSelector: mockOpenRewindSelector,
    clearPendingState: mockClearPendingState,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    // 【補足】テスト間で状態が漏れないよう、全モックをリセットしてから既定の戻り値を設定し直す。
    // mockAddItem は呼ばれるたびに 1, 2, 3... と増える履歴 ID を返し、本物の履歴マネージャーを模倣する。
    // フックシステム（getHookSystem）は /goal などが使うので、登録/解除/展開イベントを持つ最小モックを返す。
    isSubscriptionSignedIn.mockReturnValue(false);
    let nextHistoryItemId = 1;
    mockAddItem.mockImplementation(() => nextHistoryItemId++);
    vi.mocked(BuiltinCommandLoader).mockClear();
    mockBuiltinLoadCommands.mockResolvedValue([]);
    mockFileLoadCommands.mockResolvedValue([]);
    mockMcpLoadCommands.mockResolvedValue([]);
    mockOpenModelDialog.mockClear();
    mockOpenMemoryDialog.mockClear();
    mockFireUserPromptExpansionEvent.mockResolvedValue(undefined);
    vi.mocked(refreshExtensionContentRuntime).mockResolvedValue(undefined);
    mockConfig.getDisabledSlashCommands = vi.fn().mockReturnValue([]);
    mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
    mockConfig.hasHooksForEvent = vi.fn().mockReturnValue(true);
    mockConfig.getHookSystem = vi.fn().mockReturnValue({
      addFunctionHook: vi.fn().mockReturnValue('goal-hook-id'),
      removeFunctionHook: vi.fn().mockReturnValue(true),
      fireUserPromptExpansionEvent: mockFireUserPromptExpansionEvent,
    });
  });

  // 【補足】各テスト共通のセットアップ。各ローダーが返すコマンドを設定し、フックを renderHook で起動して
  // result（result.current でフックの最新の戻り値を参照できる）を返す。
  // builtinCommandsPromise を渡すと、組み込みコマンドの読み込み完了を任意に遅らせられる（読み込み中の挙動テスト用）。
  // Object.freeze() は返却配列が不変であること（下の immutable テスト）を前提にした本番挙動に合わせるため。
  const setupProcessorHook = (
    builtinCommands: SlashCommand[] = [],
    fileCommands: SlashCommand[] = [],
    mcpCommands: SlashCommand[] = [],
    setIsProcessing = vi.fn(),
    settings: LoadedSettings = mockSettings,
    extensionRefreshState?: ExtensionRefreshState,
    isIdleRef = { current: true },
    builtinCommandsPromise?: Promise<readonly SlashCommand[]>,
  ) => {
    if (builtinCommandsPromise) {
      mockBuiltinLoadCommands.mockReturnValue(builtinCommandsPromise);
    } else {
      mockBuiltinLoadCommands.mockResolvedValue(Object.freeze(builtinCommands));
    }
    mockFileLoadCommands.mockResolvedValue(Object.freeze(fileCommands));
    mockMcpLoadCommands.mockResolvedValue(Object.freeze(mcpCommands));

    const { result } = renderHook(() =>
      useSlashCommandProcessor(
        mockConfig,
        settings,
        [], // mock history array （モックの履歴配列）
        mockAddItem,
        mockClearItems,
        mockLoadHistory,
        vi.fn(), // refreshStatic （静的表示の再描画）
        vi.fn(), // toggleVimEnabled （Vim モード切替）
        setIsProcessing,
        isIdleRef,
        vi.fn(), // setMemoryFileCount （メモリファイル数の設定）
        createMockActions(),
        new Map(), // extensionsUpdateState （拡張機能の更新状態）
        true, // isConfigInitialized （Config 初期化済み）
        null, // logger （ロガー無し）
        mockUpdateItem,
        undefined, // setSessionName （セッション名設定は未使用）
        extensionRefreshState,
      ),
    );

    return result;
  };

  // 【補足】認証方式がサブスクリプションでないとき、/logout・/upgrade はコマンド一覧から消え、
  // 手入力しても「Unknown command」になる（認証ダイアログも開かない）ことを検証する。
  // try/finally で spy を必ず元に戻し、共有の mockConfig を後続テストに汚染させないようにしている。
  it('removes subscription commands from presentation and manual dispatch for non-subscription auth', async () => {
    const authType = vi
      .spyOn(mockConfig, 'getAuthType')
      .mockReturnValue(undefined);
    try {
      const result = setupProcessorHook([
        logoutCommand,
        upgradeCommand,
        helpCommand,
      ]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));
      expect(result.current.slashCommands[0]?.name).toBe('help');

      for (const command of [logoutCommand, upgradeCommand]) {
        await act(async () => {
          expect(
            await result.current.handleSlashCommand(`/${command.name}`),
          ).toEqual({ type: 'handled' });
        });
        expect(mockAddItem).toHaveBeenLastCalledWith(
          {
            type: MessageType.ERROR,
            text: `Unknown command: /${command.name}`,
          },
          expect.any(Number),
        );
      }
      expect(mockOpenAuthDialog).not.toHaveBeenCalled();
    } finally {
      authType.mockRestore();
    }
  });

  // 【補足】モデル変更通知（onModelChange）をきっかけに認証方式を再評価し、モデル名が同じでも
  // サブスク ⇔ 非サブスクの切り替えに応じてコマンド一覧と実行可否が更新されることを検証する。
  // 手順: (1) サブスク時に応答中（isIdleRef=false）の /logout は待つよう警告 → (2) OpenAI 認証に変更すると
  // /logout・/upgrade が Unknown に → (3) サブスクに戻すと 3 コマンドが復活し /upgrade がプラン一覧を表示。
  it('updates subscription command dispatch when auth changes without changing the model', async () => {
    isSubscriptionSignedIn.mockReturnValue(true);
    let authType = AuthType.QWEN_SUBSCRIPTION;
    let notify: (model: string) => void = () => {};
    const auth = vi
      .spyOn(mockConfig, 'getAuthType')
      .mockImplementation(() => authType);
    const subscription = vi
      .spyOn(mockConfig, 'onModelChange')
      .mockImplementation((listener) => {
        notify = listener;
        return () => {};
      });
    const browser = vi
      .spyOn(mockConfig, 'isBrowserLaunchSuppressed')
      .mockReturnValue(true);
    try {
      const result = setupProcessorHook(
        [logoutCommand, upgradeCommand, helpCommand],
        [],
        [],
        vi.fn(),
        mockSettings,
        undefined,
        { current: false },
      );
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(3));
      await act(async () => {
        await result.current.handleSlashCommand('/logout');
      });
      expect(mockAddItem).toHaveBeenLastCalledWith(
        {
          type: MessageType.WARNING,
          text: 'Wait for the current response to finish before signing out.',
        },
        expect.any(Number),
      );

      act(() => {
        authType = AuthType.USE_OPENAI;
        notify('same-model');
      });
      expect(
        result.current.slashCommands.map((command) => command.name),
      ).toEqual(['help']);
      for (const name of ['logout', 'upgrade']) {
        await act(async () => {
          await result.current.handleSlashCommand(`/${name}`);
        });
        expect(mockAddItem).toHaveBeenLastCalledWith(
          { type: MessageType.ERROR, text: `Unknown command: /${name}` },
          expect.any(Number),
        );
      }

      act(() => {
        authType = AuthType.QWEN_SUBSCRIPTION;
        notify('same-model');
      });
      expect(result.current.slashCommands).toHaveLength(3);
      await act(async () => {
        await result.current.handleSlashCommand('/upgrade');
      });
      expect(mockAddItem).toHaveBeenLastCalledWith(
        expect.objectContaining({
          type: MessageType.INFO,
          text: expect.stringContaining('Qwen subscription plans:'),
        }),
        expect.any(Number),
      );
    } finally {
      auth.mockRestore();
      subscription.mockRestore();
      browser.mockRestore();
    }
  });

  // 【補足】非サブスク認証で組み込みの /logout・/upgrade が隠れても、ユーザーが定義した同名の
  // ファイルコマンドは消さずに実行できることを検証する。
  it.each(['logout', 'upgrade'])(
    'preserves a custom /%s command with non-subscription auth',
    async (name) => {
      const action = vi.fn();
      const command = createTestCommand({ name, action }, CommandKind.FILE);
      const result = setupProcessorHook(
        [logoutCommand, upgradeCommand],
        [command],
      );
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));
      await act(async () => {
        await result.current.handleSlashCommand(`/${name}`);
      });
      expect(action).toHaveBeenCalledOnce();
    },
  );

  // 【補足】このテストは「アイドル時限定の組み込みコマンド（/branch, /cd, /fork, /restore, /logout）」が、
  // 自分自身の送信（submission）で処理中扱いになって毎回拒否されてしまう問題への対策を検証する。
  // isIdleRef はアプリ全体では false（処理中）だが、組み込みコマンドかつ isCurrentSubmission が渡され、
  // その送信がまだ現在のものなら、action からはアイドル（true）に見える。ファイルコマンドや
  // isCurrentSubmission を渡さない直接呼び出しでは本来の値（false）のまま。
  // Columns: label, name, kind, supplies an owning submission, that
  // submission is still current, idle the action reads.
  //
  // 日本語
  // 表の列: ラベル、コマンド名、種類、所有する送信（submission）を渡すか、その送信がまだ現在のものか、
  // action が読み取るアイドル状態（期待値）。
  it.each([
    [
      'direct builtin restore',
      'restore',
      CommandKind.BUILT_IN,
      false,
      true,
      false,
    ],
    [
      'owned builtin restore',
      'restore',
      CommandKind.BUILT_IN,
      true,
      true,
      true,
    ],
    [
      'direct builtin logout',
      'logout',
      CommandKind.BUILT_IN,
      false,
      true,
      false,
    ],
    ['owned builtin logout', 'logout', CommandKind.BUILT_IN, true, true, true],
    [
      'direct builtin branch',
      'branch',
      CommandKind.BUILT_IN,
      false,
      true,
      false,
    ],
    ['owned builtin branch', 'branch', CommandKind.BUILT_IN, true, true, true],
    ['owned builtin cd', 'cd', CommandKind.BUILT_IN, true, true, true],
    ['owned builtin fork', 'fork', CommandKind.BUILT_IN, true, true, true],
    [
      'owned builtin, submission no longer current',
      'branch',
      CommandKind.BUILT_IN,
      true,
      false,
      false,
    ],
    [
      'same-name logout file command',
      'logout',
      CommandKind.FILE,
      true,
      true,
      false,
    ],
    ['same-name file command', 'restore', CommandKind.FILE, true, true, false],
  ] as const)(
    'gives built-ins the idle state of their own submission: %s',
    async (_label, name, kind, suppliesOwner, current, expectedIdle) => {
      const observedIdle = vi.fn();
      const isCurrentSubmission = vi.fn(() => current);
      const command = createTestCommand(
        {
          name,
          action: (context) => {
            observedIdle(context.ui.isIdleRef.current);
            return {
              type: 'message',
              messageType: 'info',
              content: 'scope observed',
            };
          },
        },
        kind,
      );
      const result = setupProcessorHook(
        kind === CommandKind.BUILT_IN ? [command] : [],
        kind === CommandKind.FILE ? [command] : [],
        [],
        vi.fn(),
        mockSettings,
        undefined,
        { current: false },
      );
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));
      await act(async () => {
        if (suppliesOwner) {
          await result.current.handleSlashCommand(
            `/${name}`,
            undefined,
            undefined,
            undefined,
            undefined,
            isCurrentSubmission,
          );
        } else {
          await result.current.handleSlashCommand(`/${name}`);
        }
      });
      expect(observedIdle).toHaveBeenCalledExactlyOnceWith(expectedIdle);
      if (suppliesOwner && kind === CommandKind.BUILT_IN) {
        expect(isCurrentSubmission).toHaveBeenCalled();
      } else {
        expect(isCurrentSubmission).not.toHaveBeenCalled();
      }
    },
  );

  // 【補足】action が await で待っている間に UI の履歴が更新されても、context.ui.history は
  // （スナップショットではなく getter 経由で）常に最新の履歴を返すことを検証する。
  // さらに action 自身が追加した項目だけが結果としてチャット記録（phase: 'result'）に残ることも確認する。
  // held/release は「任意のタイミングで解決できる Promise」を作る定番パターン（テストで処理を途中で止めるため）。
  it.each(['unchanged', 'changed'] as const)(
    'keeps command history current across an await when history is %s',
    async (kind) => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let context: CommandContext | undefined;
      let before: CommandContext['ui']['history'] = [];
      let after: CommandContext['ui']['history'] = [];
      const initial: CommandContext['ui']['history'] = [
        { id: 10, type: MessageType.INFO, text: 'before-await' },
      ];
      const command = createTestCommand({
        name: 'history-getter',
        action: async (value) => {
          context = value;
          before = value.ui.history;
          await held;
          after = value.ui.history;
          value.ui.addItem(
            { type: MessageType.INFO, text: 'getter-own-result' },
            200,
          );
        },
      });
      mockBuiltinLoadCommands.mockResolvedValue([command]);
      const hook = renderHook(
        ({ history }) =>
          useSlashCommandProcessor(
            mockConfig,
            mockSettings,
            history,
            mockAddItem,
            mockClearItems,
            mockLoadHistory,
            vi.fn(),
            vi.fn(),
            vi.fn(),
            { current: true },
            vi.fn(),
            createMockActions(),
            new Map(),
            true,
            null,
            mockUpdateItem,
          ),
        { initialProps: { history: initial } },
      );
      let pending:
        | ReturnType<typeof hook.result.current.handleSlashCommand>
        | undefined;
      try {
        await waitFor(() =>
          expect(
            hook.result.current.slashCommands.some(
              (item) => item.name === 'history-getter',
            ),
          ).toBe(true),
        );
        act(() => {
          pending = hook.result.current.handleSlashCommand('/history-getter');
        });
        await waitFor(() => expect(context).toBeDefined());
        expect(before).toEqual(initial);
        const expected =
          kind === 'changed'
            ? [
                ...initial,
                {
                  id: 11,
                  type: MessageType.INFO,
                  text: 'after-await',
                } as const,
              ]
            : initial;
        await act(async () => {
          hook.rerender({ history: expected });
        });
        await act(async () => {
          release();
          await pending;
        });
        const record = vi.mocked(
          mockConfig.getChatRecordingService()!.recordSlashCommand,
        );
        expect(after).toEqual(expected);
        expect(after.every((item, index) => item === expected[index])).toBe(
          true,
        );
        expect(
          mockAddItem.mock.calls.filter(
            ([item]) => item.text === 'getter-own-result',
          ),
        ).toHaveLength(1);
        expect(
          record.mock.calls.filter(([value]) => value.phase === 'result'),
        ).toEqual([
          [
            {
              phase: 'result',
              rawCommand: '/history-getter',
              outputHistoryItems: [
                { type: MessageType.INFO, text: 'getter-own-result' },
              ],
            },
          ],
        ]);
      } finally {
        release();
        await act(async () => {
          try {
            await pending;
          } finally {
            hook.unmount();
          }
        });
      }
    },
  );

  // 【補足】コマンド一覧の初期読み込みと再読み込み（MCP 接続時）、および同名コマンドの上書き規則を検証するグループ。
  describe('Initialization and Command Loading', () => {
    // 【補足】mod（拡張プラグイン的な仕組み）の起動が失敗しても、/help や /exit のような復旧用コマンドは
    // 一覧に残り実行できることを検証する。mod の失敗で CLI 全体が操作不能にならないための保証。
    // `void ready.catch(() => {})` は、拒否された Promise を放置したときの未処理拒否（unhandled rejection）警告を防ぐ定番の書き方。
    it('retains recovery commands when the Mod loader rejects startup', async () => {
      const ready = Promise.reject(new Error('Mod startup failed'));
      void ready.catch(() => {});
      const owner = vi
        .spyOn(interactiveMods, 'getInteractiveModSession')
        .mockReturnValue({
          ready,
          loadCommands: vi
            .fn()
            .mockRejectedValue(new Error('Mod startup failed')),
        } as unknown as interactiveMods.InteractiveModSession);
      try {
        const result = setupProcessorHook([helpCommand, quitCommand]);
        await waitFor(() =>
          expect(
            result.current.slashCommands.map((command) => command.name),
          ).toEqual(['help', 'quit']),
        );
        await act(async () => {
          await result.current.handleSlashCommand('/help');
          await result.current.handleSlashCommand('/exit');
        });
        expect(mockOpenHelpDialog).toHaveBeenCalledOnce();
        expect(mockSetQuittingMessages).toHaveBeenCalledOnce();
      } finally {
        owner.mockRestore();
      }
    });

    // 【補足】CommandService 構築時に 3 種類のローダーがすべて Config 付きで生成されることを確認する。
    it('should initialize CommandService with all required loaders', async () => {
      const result = setupProcessorHook();
      await waitFor(() => {
        expect(result.current.slashCommands).toBeDefined();
      });
      expect(BuiltinCommandLoader).toHaveBeenCalledWith(mockConfig);
      expect(FileCommandLoader).toHaveBeenCalledWith(mockConfig);
      expect(McpPromptLoader).toHaveBeenCalledWith(mockConfig);
    });

    // 【補足】MCP サーバーが後から接続された（CONNECTED になった）とき、フックがコマンドを再構築し、
    // そのサーバーが提供するプロンプトが /<prompt> コマンドとして現れるようにすることを検証する。
    // McpPromptLoader のコンストラクタ呼び出し回数が増えたかで「再構築が起きた」を判定している。
    it('rebuilds commands when an MCP server connects (surfaces MCP prompts in /)', async () => {
      const result = setupProcessorHook();
      await waitFor(() => {
        expect(result.current.slashCommands).toBeDefined();
      });
      const before = vi.mocked(McpPromptLoader).mock.calls.length;

      // A server reaching CONNECTED fires the real status listener the hook
      // registered; after the debounce it rebuilds the command tree so a
      // progressively-discovered MCP prompt appears as a /<prompt> command.
      // Use a fresh server name so the global status registry actually
      // transitions (undefined -> CONNECTED).
      //
      // 日本語
      // サーバーが CONNECTED になると、フックが登録した本物のステータスリスナーが発火する。
      // デバウンス（debounce: 短時間の連続イベントをまとめる待ち）の後にコマンドツリーが再構築され、
      // 後から見つかった MCP プロンプトが /<prompt> コマンドとして現れる。
      // グローバルなステータス登録表で実際に状態遷移（undefined → CONNECTED）が起きるよう、未使用のサーバー名を使う。
      act(() => {
        updateMCPServerStatus('srv-reload-test', MCPServerStatus.CONNECTED);
      });

      await waitFor(
        () => {
          expect(vi.mocked(McpPromptLoader).mock.calls.length).toBeGreaterThan(
            before,
          );
        },
        { timeout: 2000 },
      );
    });

    // 【補足】CONNECTING など CONNECTED 以外の状態変化では再構築しない（無駄な再読み込みを避ける）ことを検証する。
    it('ignores non-connected MCP status changes (no rebuild)', async () => {
      const result = setupProcessorHook();
      await waitFor(() => {
        expect(result.current.slashCommands).toBeDefined();
      });
      const before = vi.mocked(McpPromptLoader).mock.calls.length;

      act(() => {
        updateMCPServerStatus('srv-noreload-test', MCPServerStatus.CONNECTING);
      });
      // Wait past the 250ms debounce window: CONNECTING must not reload.
      // 250ms のデバウンス時間より長く待つ。CONNECTING では再読み込みしてはいけない。
      await new Promise((r) => setTimeout(r, 400));
      expect(vi.mocked(McpPromptLoader).mock.calls.length).toBe(before);
    });

    // 【補足】マウント時に各ローダーの loadCommands() が 1 回ずつ呼ばれ、結果が slashCommands に入ることを検証する。
    it('should call loadCommands and populate state after mounting', async () => {
      const testCommand = createTestCommand({ name: 'test' });
      const result = setupProcessorHook([testCommand]);

      await waitFor(() => {
        expect(result.current.slashCommands).toHaveLength(1);
      });

      expect(result.current.slashCommands[0]?.name).toBe('test');
      expect(mockBuiltinLoadCommands).toHaveBeenCalledTimes(1);
      expect(mockFileLoadCommands).toHaveBeenCalledTimes(1);
      expect(mockMcpLoadCommands).toHaveBeenCalledTimes(1);
    });

    // 【補足】返されるコマンド配列は凍結（Object.freeze）されており、利用側が push すると TypeError になることを検証する。
    // 利用側の誤った書き換えで内部状態が壊れるのを防ぐための性質。
    it('should provide an immutable array of commands to consumers', async () => {
      const testCommand = createTestCommand({ name: 'test' });
      const result = setupProcessorHook([testCommand]);

      await waitFor(() => {
        expect(result.current.slashCommands).toHaveLength(1);
      });

      const commands = result.current.slashCommands;

      expect(() => {
        // @ts-expect-error - We are intentionally testing a violation of the readonly type.
        commands.push(createTestCommand({ name: 'rogue' }));
      }).toThrow(TypeError);
    });

    // 【補足】同名のコマンドがあれば、ユーザーが定義したファイルコマンドが組み込みコマンドより優先されることを検証する。
    it('should override built-in commands with file-based commands of the same name', async () => {
      const builtinAction = vi.fn();
      const fileAction = vi.fn();

      const builtinCommand = createTestCommand({
        name: 'override',
        description: 'builtin',
        action: builtinAction,
      });
      const fileCommand = createTestCommand(
        { name: 'override', description: 'file', action: fileAction },
        CommandKind.FILE,
      );

      const result = setupProcessorHook([builtinCommand], [fileCommand]);

      await waitFor(() => {
        // The service should only return one command with the name 'override'
        // CommandService は 'override' という名前のコマンドを 1 つだけ返すはず。
        expect(result.current.slashCommands).toHaveLength(1);
      });

      await act(async () => {
        await result.current.handleSlashCommand('/override');
      });

      // Only the file-based command's action should be called.
      // ファイルコマンドの action だけが呼ばれるはず。
      expect(fileAction).toHaveBeenCalledTimes(1);
      expect(builtinAction).not.toHaveBeenCalled();
    });
  });

  // 【補足】handleSlashCommand() の実行処理そのもの（エラー表示、mod 起動失敗時のブロック、読み込み中の /quit、
  // 不明コマンド、ファイルパスとの区別、サブコマンド解決、/goal の表示、isProcessing、キャンセル）を検証するグループ。
  describe('Command Execution Logic', () => {
    // 【補足】mod が投げたエラーメッセージに含まれる ANSI エスケープ（色・OSC 8 ハイパーリンク）、制御文字、
    // 双方向テキスト制御文字（\u202e など。表示を偽装する攻撃に使われる）を除去してから表示・記録することを検証する。
    // 起動時（startup）の失敗と、コマンド実行時（command）の失敗、Error オブジェクトと文字列の 4 通りを網羅する。
    // 最後の expect で、元のエラーオブジェクト自体は書き換えていない（表示用にコピーを無害化している）ことも確認する。
    it.each([
      ['startup', 'Error'],
      ['startup', 'string'],
      ['command', 'Error'],
      ['command', 'string'],
    ])(
      'sanitizes Mod %s errors thrown as %s before display and recording',
      async (phase, errorType) => {
        const message =
          '\u001b[31mMod failed\u001b[0m\u0007\u0008\u007f\u009f\u202e\n\t检查配置 \u001b]8;;https://example.invalid\u0007details\u001b]8;;\u0007\u2066\u2069';
        const error = errorType === 'Error' ? new Error(message) : message;
        const action = vi.fn().mockRejectedValue(error);
        const command = createTestCommand({ action }, CommandKind.FILE);
        const result = setupProcessorHook([], [command]);
        await waitFor(() =>
          expect(result.current.slashCommands).toHaveLength(1),
        );
        const ready =
          phase === 'startup' ? Promise.reject(error) : Promise.resolve();
        void ready.catch(() => {});
        const owner = vi
          .spyOn(interactiveMods, 'getInteractiveModSession')
          .mockReturnValue({ ready } as interactiveMods.InteractiveModSession);
        try {
          await act(async () => {
            expect(await result.current.handleSlashCommand('/test')).toEqual({
              type: 'handled',
            });
          });
          expect(action).toHaveBeenCalledTimes(phase === 'startup' ? 0 : 1);
          const expected = {
            type: MessageType.ERROR,
            text: 'Mod failed\n\t检查配置 details',
          };
          expect(mockAddItem).toHaveBeenCalledWith(
            expected,
            expect.any(Number),
          );
          expect(
            mockConfig.getChatRecordingService()?.recordSlashCommand,
          ).toHaveBeenCalledWith({
            phase: 'result',
            rawCommand: '/test',
            outputHistoryItems: [expected],
          });
          expect(error instanceof Error ? error.message : error).toBe(message);
        } finally {
          owner.mockRestore();
        }
      },
    );

    // 【補足】mod の起動に失敗した状態では、モデルへ送信しうるコマンド（/compress、/btw、スキル連結など）を
    // action 実行前にブロックし、起動失敗のエラーを表示することを検証する。
    // mod が整っていない状態でモデルにプロンプトが届くのを防ぐため。
    it.each([
      ['/compress', 'compress', CommandKind.BUILT_IN],
      ['/summarize', 'compress', CommandKind.BUILT_IN],
      ['/btw question', 'btw', CommandKind.BUILT_IN],
      ['/help', 'help', CommandKind.FILE],
      ['/quit', 'quit', CommandKind.FILE],
      ['/alpha /beta do work', 'alpha', CommandKind.SKILL],
    ])(
      'blocks %s before its action after Mod startup failure',
      async (input, name, kind) => {
        const action = vi.fn().mockResolvedValue({
          type: 'submit_prompt',
          content: 'must not reach the model',
        });
        const commands = [
          createTestCommand(
            {
              name,
              altNames: name === 'compress' ? ['summarize'] : undefined,
              action,
            },
            kind,
          ),
          createTestCommand({ name: 'beta', action }, CommandKind.SKILL),
        ];
        const result = setupProcessorHook(commands);
        await waitFor(() =>
          expect(result.current.slashCommands).toHaveLength(2),
        );
        const ready = Promise.reject(new Error('Mod startup failed'));
        void ready.catch(() => {});
        const owner = vi
          .spyOn(interactiveMods, 'getInteractiveModSession')
          .mockReturnValue({ ready } as interactiveMods.InteractiveModSession);
        try {
          await act(async () => {
            expect(await result.current.handleSlashCommand(input)).toEqual({
              type: 'handled',
            });
          });
          expect(action).not.toHaveBeenCalled();
          expect(mockAddItem).toHaveBeenCalledWith(
            expect.objectContaining({
              type: MessageType.ERROR,
              text: expect.stringContaining('Mod startup failed'),
            }),
            expect.any(Number),
          );
        } finally {
          owner.mockRestore();
        }
      },
    );

    // 【補足】コマンド一覧の読み込みが終わらない（永遠に解決しない Promise）状態でも、/quit・/exit だけは
    // 代替経路で解決して終了できることを検証する。起動直後に終了できなくなるのを防ぐため。
    it.each(['/quit', '/exit'])(
      'should handle %s while slash commands are still loading',
      async (input) => {
        const commandsNeverLoad = new Promise<readonly SlashCommand[]>(
          () => undefined,
        );
        const result = setupProcessorHook(
          [],
          [],
          [],
          vi.fn(),
          mockSettings,
          undefined,
          { current: true },
          commandsNeverLoad,
        );

        await act(async () => {
          await result.current.handleSlashCommand(input);
        });

        expect(mockSetQuittingMessages).toHaveBeenCalledWith([
          expect.objectContaining({ type: 'user', text: '/quit' }),
          expect.objectContaining({ type: 'quit' }),
        ]);
        expect(mockAddItem).not.toHaveBeenCalledWith(
          expect.objectContaining({ text: `Unknown command: ${input}` }),
          expect.any(Number),
        );
      },
    );

    // 【補足】設定で無効化されたコマンド（ここでは 'exit'。/quit の別名）は、読み込み中の代替経路でも実行しないことを検証する。
    it('should respect disabled commands while slash commands are loading', async () => {
      mockConfig.getDisabledSlashCommands = vi.fn().mockReturnValue(['exit']);
      const commandsNeverLoad = new Promise<readonly SlashCommand[]>(
        () => undefined,
      );
      const result = setupProcessorHook(
        [],
        [],
        [],
        vi.fn(),
        mockSettings,
        undefined,
        { current: true },
        commandsNeverLoad,
      );

      await act(async () => {
        await result.current.handleSlashCommand('/quit');
      });

      expect(mockSetQuittingMessages).not.toHaveBeenCalled();
      expect(mockAddItem).toHaveBeenLastCalledWith(
        { type: MessageType.ERROR, text: 'Unknown command: /quit' },
        expect.any(Number),
      );
    });

    // 【補足】存在しないコマンドを入力すると、入力行と「Unknown command」エラーの 2 件が履歴に追加されることを検証する。
    it('should display an error for an unknown command', async () => {
      const result = setupProcessorHook();
      await waitFor(() => expect(result.current.slashCommands).toBeDefined());

      await act(async () => {
        await result.current.handleSlashCommand('/nonexistent');
      });

      // Expect 2 calls: one for the user's input, one for the error message.
      // 2 回の呼び出しを期待する: ユーザーの入力行 1 件と、エラーメッセージ 1 件。
      expect(mockAddItem).toHaveBeenCalledTimes(2);
      expect(mockAddItem).toHaveBeenLastCalledWith(
        {
          type: MessageType.ERROR,
          text: 'Unknown command: /nonexistent',
        },
        expect.any(Number),
      );
    });

    // 【補足】'/api/...' や '/Users/...' のように 2 個目の `/` を含む入力はファイルパスとみなし、
    // コマンドとして扱わず false を返す（＝通常のプロンプトとしてモデルへ送られる）ことを検証する。
    it('should let slash-prefixed file paths fall through to the model', async () => {
      const result = setupProcessorHook();
      await waitFor(() => expect(result.current.slashCommands).toBeDefined());

      let actionResult;
      await act(async () => {
        actionResult = await result.current.handleSlashCommand(
          '/api/apiFunction/接口的实现',
        );
      });

      expect(actionResult).toBe(false);

      let absPathResult;
      await act(async () => {
        absPathResult = await result.current.handleSlashCommand(
          '/Users/zhoushuo/Desktop/dw-operator-skill 帮我安装',
        );
      });

      expect(absPathResult).toBe(false);
      expect(mockAddItem).not.toHaveBeenCalled();
    });

    // 【補足】action を持たない親コマンドをサブコマンド無しで呼ぶと、サブコマンドが必要という案内を表示することを検証する。
    it('should display help for a parent command invoked without a subcommand', async () => {
      const parentCommand: SlashCommand = {
        name: 'parent',
        description: 'a parent command',
        kind: CommandKind.BUILT_IN,
        subCommands: [
          {
            name: 'child1',
            description: 'First child.',
            kind: CommandKind.BUILT_IN,
          },
        ],
      };
      const result = setupProcessorHook([parentCommand]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      await act(async () => {
        await result.current.handleSlashCommand('/parent');
      });

      expect(mockAddItem).toHaveBeenCalledTimes(2);
      expect(mockAddItem).toHaveBeenLastCalledWith(
        {
          type: MessageType.INFO,
          text: expect.stringContaining(
            "Command '/parent' requires a subcommand.",
          ),
        },
        expect.any(Number),
      );
    });

    // 【補足】action が messageType: 'warning' のメッセージを返したら、WARNING 種別の履歴項目として表示することを検証する。
    it('should display warning message command results as warnings', async () => {
      const command = createTestCommand({
        name: 'warn',
        action: vi.fn().mockResolvedValue({
          type: 'message',
          messageType: 'warning',
          content: 'Check diagnostics.',
        }),
      });
      const result = setupProcessorHook([command]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      await act(async () => {
        await result.current.handleSlashCommand('/warn');
      });

      expect(mockAddItem).toHaveBeenCalledWith(
        { type: MessageType.WARNING, text: 'Check diagnostics.' },
        expect.any(Number),
      );
    });

    // 【補足】/goal（長期目標の設定・管理）の結果 goal_control を、アイドル時は GOAL_STATE 項目として履歴に描画することを検証する。
    it('renders an idle Goal control response as a Goal state item', async () => {
      const snapshot = {
        v: 2 as const,
        activity: 'running' as const,
        goal: {
          goalId: 'goal-ui',
          revision: 1,
          objective: 'Ship the TUI',
          status: 'active' as const,
          evidenceCursor: { recordId: 'record-ui' },
          turnCount: 0,
          activeTimeMs: 0,
          tokensUsed: 0,
          createdAt: 1,
          updatedAt: 1,
        },
      };
      const command = createTestCommand({
        name: 'goal',
        action: vi.fn().mockResolvedValue({
          type: 'goal_control',
          operation: { kind: 'set', objective: 'Ship the TUI' },
          response: { snapshot },
          cause: 'create',
        }),
      });
      const result = setupProcessorHook([command]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      await act(async () => {
        await result.current.handleSlashCommand('/goal Ship the TUI');
      });

      expect(mockAddItem).toHaveBeenCalledWith(
        {
          type: MessageType.GOAL_STATE,
          snapshot,
          cause: 'create',
        },
        expect.any(Number),
      );
    });

    // 【補足】応答生成中（isIdleRef=false）の /goal clear は、進行中のストリーム側が状態変化を通知（broadcast）するので、
    // ここでは GOAL_STATE を二重に描画しないことを検証する。
    it('leaves a mid-turn Goal control response to the active stream', async () => {
      const snapshot = {
        v: 2 as const,
        activity: 'idle' as const,
        goal: null,
      };
      const command = createTestCommand({
        name: 'goal',
        action: vi.fn().mockResolvedValue({
          type: 'goal_control',
          operation: { kind: 'clear' },
          response: { snapshot },
          cause: 'clear',
        }),
      });
      const result = setupProcessorHook(
        [command],
        [],
        [],
        vi.fn(),
        mockSettings,
        undefined,
        { current: false },
      );
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      await act(async () => {
        await result.current.handleSlashCommand('/goal clear');
      });

      expect(mockAddItem).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: MessageType.GOAL_STATE }),
        expect.any(Number),
      );
    });

    // 【補足】一方 /goal（状態表示）は通知を出さないため、応答生成中でもここで GOAL_STATE カードを描画することを検証する。
    it('renders a mid-turn /goal status card since it emits no broadcast', async () => {
      const snapshot = {
        v: 2 as const,
        activity: 'idle' as const,
        goal: {
          goalId: 'goal-status',
          revision: 2,
          objective: 'Ship the TUI',
          status: 'active' as const,
          evidenceCursor: { recordId: 'record-status' },
          turnCount: 1,
          activeTimeMs: 5,
          tokensUsed: 0,
          createdAt: 1,
          updatedAt: 2,
        },
      };
      const command = createTestCommand({
        name: 'goal',
        action: vi.fn().mockResolvedValue({
          type: 'goal_control',
          operation: { kind: 'status' },
          response: { snapshot },
        }),
      });
      const result = setupProcessorHook(
        [command],
        [],
        [],
        vi.fn(),
        mockSettings,
        undefined,
        { current: false },
      );
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      await act(async () => {
        await result.current.handleSlashCommand('/goal');
      });

      expect(mockAddItem).toHaveBeenCalledWith(
        {
          type: MessageType.GOAL_STATE,
          snapshot,
        },
        expect.any(Number),
      );
    });

    // 【補足】目標が無い状態での /goal clear（cause 無し）は通知も無いので、「No Goal set.」を直接表示することを検証する。
    it('renders a mid-turn causeless /goal clear with no active goal', async () => {
      const snapshot = {
        v: 2 as const,
        activity: 'idle' as const,
        goal: null,
      };
      const command = createTestCommand({
        name: 'goal',
        action: vi.fn().mockResolvedValue({
          type: 'goal_control',
          operation: { kind: 'clear' },
          response: { snapshot },
        }),
      });
      const result = setupProcessorHook(
        [command],
        [],
        [],
        vi.fn(),
        mockSettings,
        undefined,
        { current: false },
      );
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      await act(async () => {
        await result.current.handleSlashCommand('/goal clear');
      });

      expect(mockAddItem).toHaveBeenCalledWith(
        { type: MessageType.INFO, text: 'No Goal set.' },
        expect.any(Number),
      );
    });

    // 【補足】'/parent child with args' を親→子の順に解決し、子の action に context（invocation.name/args, services.config,
    // ui.addItem など）と引数文字列 'with args' が渡されることを検証する。
    it('should correctly find and execute a nested subcommand', async () => {
      const childAction = vi.fn();
      const parentCommand: SlashCommand = {
        name: 'parent',
        description: 'a parent command',
        kind: CommandKind.BUILT_IN,
        subCommands: [
          {
            name: 'child',
            description: 'a child command',
            kind: CommandKind.BUILT_IN,
            action: childAction,
          },
        ],
      };
      const result = setupProcessorHook([parentCommand]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      await act(async () => {
        await result.current.handleSlashCommand('/parent child with args');
      });

      expect(childAction).toHaveBeenCalledTimes(1);

      expect(childAction).toHaveBeenCalledWith(
        expect.objectContaining({
          invocation: expect.objectContaining({
            name: 'child',
            args: 'with args',
          }),
          services: expect.objectContaining({
            config: mockConfig,
          }),
          ui: expect.objectContaining({
            addItem: expect.any(Function),
          }),
        }),
        'with args',
      );
    });

    // 【補足】コマンドでない入力では処理中フラグを一切触らない（呼び出し側の通常送信に任せる）ことを検証する。
    it('sets isProcessing to false if the the input is not a command', async () => {
      const setMockIsProcessing = vi.fn();
      const result = setupProcessorHook([], [], [], setMockIsProcessing);

      await act(async () => {
        await result.current.handleSlashCommand('imnotacommand');
      });

      expect(setMockIsProcessing).not.toHaveBeenCalled();
    });

    // 【補足】action が例外を投げても、処理中フラグが true → false と必ず戻る（finally で解除される）ことを検証する。
    it('sets isProcessing to false if the command has an error', async () => {
      const setMockIsProcessing = vi.fn();
      const failCommand = createTestCommand({
        name: 'fail',
        action: vi.fn().mockRejectedValue(new Error('oh no!')),
      });

      const result = setupProcessorHook(
        [failCommand],
        [],
        [],
        setMockIsProcessing,
      );

      await act(async () => {
        await result.current.handleSlashCommand('/fail');
      });

      expect(setMockIsProcessing).toHaveBeenNthCalledWith(1, true);
      expect(setMockIsProcessing).toHaveBeenNthCalledWith(2, false);
    });

    // 【補足】時間のかかる action の実行中は処理中フラグが true のままで、完了後に false になることを検証する。
    // act() の Promise をすぐには await せず、途中の状態を確認してから await している。
    it('should set isProcessing to true during execution and false afterwards', async () => {
      const mockSetIsProcessing = vi.fn();
      const command = createTestCommand({
        name: 'long-running',
        action: () => new Promise((resolve) => setTimeout(resolve, 50)),
      });

      const result = setupProcessorHook([command], [], [], mockSetIsProcessing);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      const executionPromise = act(async () => {
        await result.current.handleSlashCommand('/long-running');
      });

      // It should be true immediately after starting
      // 開始直後は true になっているはず。
      expect(mockSetIsProcessing).toHaveBeenNthCalledWith(1, true);
      // It should not have been called with false yet
      //
      // 日本語
      // この時点では false を渡して呼び出されていないことを確認します。
      expect(mockSetIsProcessing).not.toHaveBeenCalledWith(false);

      await executionPromise;

      // After the promise resolves, it should be called with false
      //
      // 日本語
      // Promise の解決後は false を渡して呼び出す必要があります。
      expect(mockSetIsProcessing).toHaveBeenNthCalledWith(2, false);
      expect(mockSetIsProcessing).toHaveBeenCalledTimes(2);
    });

    // 【補足】送信経由で実行中のコマンド（/advisor）がある間に、別のコマンド（/mcp）を直接ショートカットで実行しても
    // 前者は中断されず、その後に送信の AbortSignal が中断されたときに初めて前者が中断されることを検証する。
    // 最後に、保留中表示（pendingHistoryItems）が後から実行したコマンドのものだけ残る（または空になる）ことも確認する。
    // handleSlashCommand の第 6・7 引数は isCurrentSubmission と submissionSignal（送信の有効性と中断シグナル）。
    it.each([false, true])(
      'aborts the submitted command after a direct shortcut (new pending item: %s)',
      async (shortcutHasPendingItem) => {
        const submittedItem = {
          type: MessageType.INFO,
          text: 'Consulting advisor...',
        } as const;
        const shortcutItem = {
          type: MessageType.INFO,
          text: 'Shortcut pending',
        } as const;
        let commandSignal: AbortSignal | undefined;
        const advisor = createTestCommand({
          name: 'advisor',
          action: (context) => {
            commandSignal = context.abortSignal;
            context.ui.setPendingItem(submittedItem);
            return new Promise<void>(() => {});
          },
        });
        const mcp = createTestCommand({
          name: 'mcp',
          action: (context) => {
            if (shortcutHasPendingItem) context.ui.setPendingItem(shortcutItem);
          },
        });
        const result = setupProcessorHook([advisor, mcp]);
        await waitFor(() =>
          expect(result.current.slashCommands).toHaveLength(2),
        );
        const controller = new AbortController();
        let dispatch!: ReturnType<typeof result.current.handleSlashCommand>;
        act(() => {
          dispatch = result.current.handleSlashCommand(
            '/advisor review',
            undefined,
            undefined,
            undefined,
            undefined,
            () => true,
            controller.signal,
          );
        });
        await waitFor(() =>
          expect(result.current.pendingHistoryItems).toContainEqual(
            submittedItem,
          ),
        );
        await act(async () => {
          await result.current.handleSlashCommand('/mcp desc');
        });
        expect(commandSignal?.aborted).toBe(false);
        await act(async () => {
          controller.abort();
          await dispatch;
        });
        expect(commandSignal?.aborted).toBe(true);
        expect(result.current.pendingHistoryItems).toEqual(
          shortcutHasPendingItem ? [shortcutItem] : [],
        );
      },
    );

    // 【補足】キャンセル不可（canCancel: false）のコマンド実行中でも /quit で終了できる一方、
    // 実行中コマンドの状態（キャンセル不可ブロック・処理中フラグ）は解除しないことを検証する。
    it('allows /quit without releasing a non-cancellable action outside a commit', async () => {
      let finish!: () => void;
      const held = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const action = vi.fn(() => held);
      const processing = vi.fn();
      const result = setupProcessorHook(
        [
          createTestCommand({ name: 'slow', canCancel: false, action }),
          quitCommand,
        ],
        [],
        [],
        processing,
      );
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(2));
      let pending!: ReturnType<typeof result.current.handleSlashCommand>;
      try {
        act(() => {
          pending = result.current.handleSlashCommand('/slow');
        });
        await waitFor(() => expect(action).toHaveBeenCalledOnce());
        await act(async () => {
          await result.current.handleSlashCommand('/quit');
        });
        expect(mockSetQuittingMessages).toHaveBeenCalledOnce();
        expect(result.current.isCommandCancellationBlocked()).toBe(true);
        expect(processing).not.toHaveBeenCalledWith(false);
      } finally {
        await act(async () => {
          finish();
          await pending;
        });
      }
    });

    // 【補足】/branch（セッションの分岐）はセッション切替が完了するまで、ESC キャンセルや送信の中断があっても
    // 処理中状態とキャンセル不可状態を維持し、その間の他コマンド（/mcp, /quit）を受け付けないことを検証する。
    // 切替が完了（finishSwap）してから初めて解除され、次のコマンドが実行できるようになる。
    // 途中で解除すると、セッションが半端に切り替わった状態で別操作が走ってしまうため。
    it('keeps /branch processing after cancellation until the session switch settles', async () => {
      let finishSwap!: () => void;
      mockHandleBranch.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          finishSwap = resolve;
        }),
      );
      const processing = vi.fn();
      const branch = createTestCommand({
        name: 'branch',
        action: () => ({ type: 'dialog', dialog: 'branch', name: 'wip' }),
      });
      const mcpAction = vi.fn();
      const mcp = createTestCommand({ name: 'mcp', action: mcpAction });
      const controller = new AbortController();
      const result = setupProcessorHook(
        [branch, mcp],
        [],
        [],
        processing,
        mockSettings,
        undefined,
        { current: false },
      );
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(2));
      let dispatch:
        | ReturnType<typeof result.current.handleSlashCommand>
        | undefined;
      try {
        act(() => {
          dispatch = result.current.handleSlashCommand(
            '/branch',
            undefined,
            undefined,
            undefined,
            undefined,
            () => true,
            controller.signal,
          );
        });
        await waitFor(() =>
          expect(mockHandleBranch).toHaveBeenCalledExactlyOnceWith('wip'),
        );
        await act(async () => {
          await result.current.handleSlashCommand('/mcp desc');
          await result.current.handleSlashCommand('/quit');
        });
        expect(mcpAction).not.toHaveBeenCalled();
        expect(mockSetQuittingMessages).not.toHaveBeenCalled();
        act(() => {
          result.current.cancelSlashCommand();
          controller.abort();
        });
        expect(processing).not.toHaveBeenCalledWith(false);
        expect(result.current.isCommandCancellationBlocked()).toBe(true);
        expect(result.current.commandCancellationBlocked).toBe(true);
      } finally {
        await act(async () => {
          finishSwap();
          await dispatch;
        });
      }
      expect(processing).toHaveBeenLastCalledWith(false);
      expect(result.current.isCommandCancellationBlocked()).toBe(false);
      expect(result.current.commandCancellationBlocked).toBe(false);
      await act(async () => {
        await result.current.handleSlashCommand('/mcp desc');
      });
      expect(mcpAction).toHaveBeenCalledOnce();
    });

    // 【補足】/clear とその別名（/reset, /new）は、mod のセッション同期（syncSession）とチャットのリセット（resetChat）が
    // 終わるまで ESC を押しても処理中のままで、「Command cancelled.」も出さず、完了後に画面をクリアすることを検証する。
    // ending / resetting の 2 つの Promise を順に解決して、各段階での状態を確認している。
    it.each(['/clear', '/reset', '/new'])(
      '%s stays processing through Mod shutdown and chat reset after Esc',
      async (input) => {
        let finishEnd = () => {};
        const ending = new Promise<void>((resolve) => {
          finishEnd = resolve;
        });
        let finishReset = () => {};
        const resetting = new Promise<void>((resolve) => {
          finishReset = resolve;
        });
        const syncSession = vi.fn(() => ending);
        const resetChat = vi.fn(() => resetting);
        const owner = vi
          .spyOn(interactiveMods, 'getInteractiveModSession')
          .mockReturnValue({
            ready: Promise.resolve(),
            loadCommands: vi.fn().mockResolvedValue([]),
            syncSession,
            invalidateTools: vi.fn(),
            restoreTools: vi.fn().mockResolvedValue(undefined),
          } as unknown as interactiveMods.InteractiveModSession);
        const hooks = vi
          .spyOn(mockConfig, 'getHookSystem')
          .mockReturnValue(undefined);
        const rotate = vi
          .spyOn(mockConfig, 'startNewSession')
          .mockReturnValue('new-session');
        const tools = vi
          .spyOn(mockConfig, 'getToolRegistry')
          .mockReturnValue(undefined!);
        const client = vi
          .spyOn(mockConfig, 'getLlmClient')
          .mockReturnValue({ resetChat } as unknown as LlmClient);
        const processing = vi.fn();
        const result = setupProcessorHook([clearCommand], [], [], processing);
        let pending:
          | ReturnType<typeof result.current.handleSlashCommand>
          | undefined;
        try {
          await waitFor(() =>
            expect(result.current.slashCommands).toHaveLength(1),
          );
          act(() => {
            pending = result.current.handleSlashCommand(input);
          });
          await waitFor(() =>
            expect(syncSession).toHaveBeenCalledWith('clear'),
          );
          act(() => result.current.cancelSlashCommand());
          expect(processing).not.toHaveBeenCalledWith(false);
          expect(mockClearItems).not.toHaveBeenCalled();
          expect(mockAddItem).not.toHaveBeenCalledWith(
            expect.objectContaining({ text: 'Command cancelled.' }),
            expect.any(Number),
          );

          await act(async () => {
            finishEnd();
          });
          expect(resetChat).toHaveBeenCalledOnce();
          act(() => result.current.cancelSlashCommand());
          expect(processing).not.toHaveBeenCalledWith(false);
          await act(async () => {
            finishReset();
            await pending;
          });
          expect(processing).toHaveBeenLastCalledWith(false);
          expect(mockClearItems).toHaveBeenCalledOnce();
        } finally {
          await act(async () => {
            finishEnd();
            finishReset();
            await pending;
          });
          owner.mockRestore();
          hooks.mockRestore();
          rotate.mockRestore();
          tools.mockRestore();
          client.mockRestore();
        }
      },
    );

    // 【補足】上記のキャンセル不可扱いは組み込みの /clear だけで、同名のファイルコマンドは普通にキャンセルできることを検証する。
    it('keeps a file command named clear cancellable', async () => {
      const command = createTestCommand(
        { name: 'clear', action: () => new Promise(() => {}) },
        CommandKind.FILE,
      );
      const processing = vi.fn();
      const result = setupProcessorHook([], [command], [], processing);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));
      await act(async () => {
        const pending = result.current.handleSlashCommand('/clear');
        result.current.cancelSlashCommand();
        await pending;
      });
      expect(processing).toHaveBeenLastCalledWith(false);
      expect(mockAddItem).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'Command cancelled.' }),
        expect.any(Number),
      );
    });

    // 【補足】mod の準備完了前に /clear がキャンセル（ESC または送信の中断）された場合、準備完了後に /clear の action を
    // 実行しないこと、そして後から始まった別のコマンド（/slow）の処理中状態を誤って解除しないことを検証する。
    it.each(['command', 'submission'] as const)(
      'skips clear after %s cancellation before Mod readiness without releasing a newer command',
      async (source) => {
        let finishStartup = () => {};
        const ready = new Promise<void>((resolve) => {
          finishStartup = resolve;
        });
        const action = vi.fn();
        const owner = vi
          .spyOn(interactiveMods, 'getInteractiveModSession')
          .mockReturnValue({
            ready,
            loadCommands: vi.fn().mockResolvedValue([]),
          } as unknown as interactiveMods.InteractiveModSession);
        const processing = vi.fn();
        const controller = new AbortController();
        const result = setupProcessorHook(
          [
            { ...clearCommand, action },
            createTestCommand({
              name: 'slow',
              action: () => new Promise(() => {}),
            }),
          ],
          [],
          [],
          processing,
        );
        try {
          await waitFor(() =>
            expect(result.current.slashCommands).toHaveLength(2),
          );
          let cancelled: ReturnType<typeof result.current.handleSlashCommand>;
          let newer: ReturnType<typeof result.current.handleSlashCommand>;
          await act(async () => {
            cancelled = result.current.handleSlashCommand(
              '/clear',
              undefined,
              undefined,
              undefined,
              undefined,
              () => true,
              controller.signal,
            );
            if (source === 'submission') controller.abort();
            else result.current.cancelSlashCommand();
            expect(processing).toHaveBeenLastCalledWith(false);
            newer = result.current.handleSlashCommand('/slow');
            processing.mockClear();
            finishStartup();
            await cancelled;
          });
          expect(action).not.toHaveBeenCalled();
          expect(processing).not.toHaveBeenCalledWith(false);
          await act(async () => {
            result.current.cancelSlashCommand();
            await newer;
          });
          expect(processing).toHaveBeenLastCalledWith(false);
        } finally {
          finishStartup();
          owner.mockRestore();
        }
      },
    );

    // 【補足】/clear が失敗しても処理中状態を解除してエラーを表示し、次のコマンドは通常どおりキャンセルできることを検証する。
    it('releases a failed clear and lets the next command cancel normally', async () => {
      const processing = vi.fn();
      const result = setupProcessorHook(
        [
          {
            ...clearCommand,
            action: async () => {
              throw new Error('reset failed');
            },
          },
          createTestCommand({
            name: 'compress',
            action: () => new Promise(() => {}),
          }),
        ],
        [],
        [],
        processing,
      );
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(2));
      await act(async () => {
        await result.current.handleSlashCommand('/clear');
      });
      expect(processing).toHaveBeenLastCalledWith(false);
      expect(mockAddItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: MessageType.ERROR,
          text: 'reset failed',
        }),
        expect.any(Number),
      );
      await act(async () => {
        const pending = result.current.handleSlashCommand('/compress');
        result.current.cancelSlashCommand();
        await pending;
      });
      expect(mockAddItem).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'Command cancelled.' }),
        expect.any(Number),
      );
    });
  });

  // 【補足】action の戻り値（dialog / message / load_history / quit / submit_prompt / confirm_action など）を
  // フックがどう UI に反映するか、また入力行（invocation）を履歴に表示するか隠すかを検証するグループ。
  // 【補足】「invocation を隠す」とは、ダイアログやピッカーを開くだけのコマンドでは '/settings' のような入力行を
  // 画面履歴に追加しないこと（チャット記録には hiddenInvocation: true として残し、再開時も表示しない）。
  describe('Action Result Handling', () => {
    // 【補足】/auth・/connect（別名）・/settings はダイアログを開くだけなので、入力行を TUI 履歴に追加せず、
    // チャット記録には hiddenInvocation: true で記録することを検証する。
    it.each([
      ['/auth status', 'auth', ['connect', 'login'], 'auth'],
      ['/connect', 'auth', ['connect', 'login'], 'auth'],
      ['/settings', 'settings', undefined, 'settings'],
    ] as const)(
      'handles %s without adding the invocation to TUI history',
      async (input, name, altNames, dialog) => {
        const command = createTestCommand({
          name,
          altNames: altNames ? [...altNames] : undefined,
          action: vi.fn().mockResolvedValue({ type: 'dialog', dialog }),
        });
        const result = setupProcessorHook([command]);
        await waitFor(() =>
          expect(result.current.slashCommands).toHaveLength(1),
        );

        await act(async () => {
          await result.current.handleSlashCommand(input);
        });

        expect(mockAddItem).not.toHaveBeenCalled();
        expect(
          name === 'auth' ? mockOpenAuthDialog : mockOpenSettingsDialog,
        ).toHaveBeenCalledTimes(1);
        expect(
          mockConfig.getChatRecordingService()?.recordSlashCommand,
        ).toHaveBeenCalledWith({
          phase: 'invocation',
          rawCommand: input,
          sentToModel: false,
          hiddenInvocation: true,
        });
      },
    );

    // 【補足】/help とその別名 /? も同様に、ヘルプダイアログを開くだけで入力行を履歴に残さないことを検証する。
    it.each(['/help', '/?'])(
      'opens %s without adding the invocation to TUI history',
      async (input) => {
        const command = createTestCommand({
          name: 'help',
          altNames: ['?'],
          action: vi.fn().mockResolvedValue({
            type: 'dialog',
            dialog: 'help',
          }),
        });
        const result = setupProcessorHook([command]);
        await waitFor(() =>
          expect(result.current.slashCommands).toHaveLength(1),
        );

        await act(async () => {
          await result.current.handleSlashCommand(input);
        });

        expect(mockAddItem).not.toHaveBeenCalled();
        expect(mockOpenHelpDialog).toHaveBeenCalledTimes(1);
      },
    );

    // 【補足】パネル系コマンド（/diff, /editor, /theme）は引数無しで入力行を隠すことを検証する。
    it.each(['/diff', '/editor', '/theme'])(
      'hides the invocation for the %s panel',
      async (input) => {
        const command = createTestCommandPath(input.slice(1));
        const result = setupProcessorHook([command]);
        await waitFor(() =>
          expect(result.current.slashCommands).toHaveLength(1),
        );

        await act(async () => {
          await result.current.handleSlashCommand(input);
        });

        expect(mockAddItem).not.toHaveBeenCalled();
      },
    );

    // 【補足】引数無しで実行するとピッカー（選択画面）を開くコマンドは、入力行を隠すことを検証する。
    it.each(['/effort', '/model', '/output-style', '/stats', '/statusline'])(
      'hides the invocation for the bare %s picker',
      async (input) => {
        const [name] = input.slice(1).split(' ');
        const command = createTestCommand({ name, action: vi.fn() });
        const result = setupProcessorHook([command]);
        await waitFor(() =>
          expect(result.current.slashCommands).toHaveLength(1),
        );

        await act(async () => {
          await result.current.handleSlashCommand(input);
        });

        expect(mockAddItem).not.toHaveBeenCalled();
      },
    );

    // 【補足】フラグ付きでもピッカーを開くだけの形（/model --fast など）は入力行を隠すことを検証する。
    it.each([
      '/model --fast',
      '/model --voice --project',
      '/model --vision --global',
      '/model --compaction',
      '/model --image',
      '/stats 2026-01',
    ])('hides the invocation for the picker-only form %s', async (input) => {
      const [name] = input.slice(1).split(' ');
      const command = createTestCommand({ name, action: vi.fn() });
      const result = setupProcessorHook([command]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      await act(async () => {
        await result.current.handleSlashCommand(input);
      });

      expect(mockAddItem).not.toHaveBeenCalled();
      expect(
        mockConfig.getChatRecordingService()?.recordSlashCommand,
      ).toHaveBeenCalledWith({
        phase: 'invocation',
        rawCommand: input,
        sentToModel: false,
        hiddenInvocation: true,
      });
    });

    // 【補足】ピッカー形式に見えても引数検証でエラーになった場合は、何を入力して失敗したか分かるよう
    // 入力行を表示し、hiddenInvocation: false で記録することを検証する。
    it('reveals a picker-shaped invocation when argument validation fails', async () => {
      const input = '/model --project --global';
      const command = createTestCommand({
        name: 'model',
        action: vi.fn().mockResolvedValue({
          type: 'message',
          messageType: 'error',
          content: 'Cannot use both --project and --global',
        }),
      });
      const result = setupProcessorHook([command]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      await act(async () => {
        await result.current.handleSlashCommand(input);
      });

      expect(mockAddItem).toHaveBeenNthCalledWith(
        1,
        { type: MessageType.USER, text: input, sentToModel: false },
        expect.any(Number),
      );
      expect(
        mockConfig.getChatRecordingService()?.recordSlashCommand,
      ).toHaveBeenCalledWith({
        phase: 'invocation',
        rawCommand: input,
        sentToModel: false,
        hiddenInvocation: false,
      });
    });

    // 【補足】環境変数 NO_COLOR でテーマダイアログが開けない場合は、メッセージだけが出るので入力行も表示することを検証する。
    // process.env の変更は finally で必ず元に戻す（他テストへの影響を防ぐ）。
    it('keeps the invocation for /theme when NO_COLOR blocks the dialog', async () => {
      process.env['NO_COLOR'] = '1';
      try {
        const command = createTestCommand({
          name: 'theme',
          action: vi.fn().mockResolvedValue({
            type: 'message',
            messageType: 'info',
            content:
              'Theme configuration unavailable due to NO_COLOR env variable.',
          }),
        });
        const result = setupProcessorHook([command]);
        await waitFor(() =>
          expect(result.current.slashCommands).toHaveLength(1),
        );

        await act(async () => {
          await result.current.handleSlashCommand('/theme');
        });

        expect(mockAddItem).toHaveBeenCalledWith(
          { type: MessageType.USER, text: '/theme', sentToModel: false },
          expect.any(Number),
        );
        expect(
          mockConfig.getChatRecordingService()?.recordSlashCommand,
        ).toHaveBeenCalledWith({
          phase: 'invocation',
          rawCommand: '/theme',
          sentToModel: false,
          hiddenInvocation: false,
        });
      } finally {
        delete process.env['NO_COLOR'];
      }
    });

    // 【補足】引数エラーのメッセージがチャット記録の result に残り、セッション再開時にも再表示できることを検証する。
    it('records the rejection message in the result record for resume', async () => {
      const input = '/model --project --global';
      const command = createTestCommand({
        name: 'model',
        action: vi.fn().mockResolvedValue({
          type: 'message',
          messageType: 'error',
          content: 'Cannot use both --project and --global',
        }),
      });
      const result = setupProcessorHook([command]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      await act(async () => {
        await result.current.handleSlashCommand(input);
      });

      expect(
        mockConfig.getChatRecordingService()?.recordSlashCommand,
      ).toHaveBeenCalledWith({
        phase: 'result',
        rawCommand: input,
        outputHistoryItems: [
          {
            type: MessageType.ERROR,
            text: 'Cannot use both --project and --global',
          },
        ],
      });
    });

    // 【補足】/stats の別名 /usage でも入力行を隠す判定が働く（別名を正式名に解決してから判定する）ことを検証する。
    it('hides the invocation for the /usage alias', async () => {
      const command = createTestCommand({
        name: 'stats',
        altNames: ['usage'],
        action: vi.fn(),
      });
      const result = setupProcessorHook([command]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      await act(async () => {
        await result.current.handleSlashCommand('/usage');
      });

      expect(mockAddItem).not.toHaveBeenCalled();
    });

    // 【補足】引数付きで直接値を変更する形（/effort high, /model qwen3-max など）は、ピッカーを開かないので入力行を残すことを検証する。
    it.each([
      ['/effort high', 'effort'],
      ['/model qwen3-max', 'model'],
      ['/output-style Concise', 'output-style'],
      ['/statusline make it compact', 'statusline'],
      ['/stats export', 'stats export'],
    ])(
      'keeps the invocation for the direct action %s',
      async (input, canonicalPath) => {
        const command = createTestCommandPath(canonicalPath);
        const result = setupProcessorHook([command]);
        await waitFor(() =>
          expect(result.current.slashCommands).toHaveLength(1),
        );

        await act(async () => {
          await result.current.handleSlashCommand(input);
        });

        expect(mockAddItem).toHaveBeenCalledTimes(1);
        expect(mockAddItem).toHaveBeenCalledWith(
          { type: MessageType.USER, text: input, sentToModel: false },
          expect.any(Number),
        );
      },
    );

    // 【補足】サブコマンド付き（/status paths, /stats model）も入力行を残し、hiddenInvocation: false で記録することを検証する。
    it.each(['/status paths', '/stats model'])(
      'keeps the invocation for the %s subcommand',
      async (input) => {
        const command = createTestCommandPath(input.slice(1));
        const result = setupProcessorHook([command]);
        await waitFor(() =>
          expect(result.current.slashCommands).toHaveLength(1),
        );

        await act(async () => {
          await result.current.handleSlashCommand(input);
        });

        expect(mockAddItem).toHaveBeenCalledTimes(1);
        expect(mockAddItem).toHaveBeenCalledWith(
          { type: MessageType.USER, text: input, sentToModel: false },
          expect.any(Number),
        );
        expect(
          mockConfig.getChatRecordingService()?.recordSlashCommand,
        ).toHaveBeenCalledWith({
          phase: 'invocation',
          rawCommand: input,
          sentToModel: false,
          hiddenInvocation: false,
        });
      },
    );

    // 【補足】/status（別名 /about）は出力だけを表示し、入力行は追加しない（addItem は出力の 1 回だけ）ことを検証する。
    it('shows status output without adding the invocation to TUI history', async () => {
      const command = createTestCommand({
        name: 'status',
        altNames: ['about'],
        action: vi.fn().mockResolvedValue({
          type: 'message',
          messageType: 'info',
          content: 'status output',
        }),
      });
      const result = setupProcessorHook([command]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      await act(async () => {
        await result.current.handleSlashCommand('/about');
      });

      expect(mockAddItem).toHaveBeenCalledTimes(1);
      expect(mockAddItem).toHaveBeenCalledWith(
        { type: MessageType.INFO, text: 'status output' },
        expect.any(Number),
      );
    });

    // 【補足】入力行を隠す特別扱いは組み込みコマンドだけ。同名のファイルコマンドで上書きされた /status は
    // 通常のコマンドとして入力行を表示し、組み込みの action は呼ばれないことを検証する。
    it('keeps the invocation for a file command that overrides status', async () => {
      const builtinStatus = createTestCommand({
        name: 'status',
        action: vi.fn().mockResolvedValue({
          type: 'message',
          messageType: 'info',
          content: 'builtin status output',
        }),
      });
      const command = createTestCommand(
        {
          name: 'status',
          action: vi.fn().mockResolvedValue({
            type: 'message',
            messageType: 'info',
            content: 'custom status output',
          }),
        },
        CommandKind.FILE,
      );
      const result = setupProcessorHook([builtinStatus], [command]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      await act(async () => {
        await result.current.handleSlashCommand('/status');
      });

      expect(command.action).toHaveBeenCalledTimes(1);
      expect(builtinStatus.action).not.toHaveBeenCalled();
      expect(mockAddItem).toHaveBeenNthCalledWith(
        1,
        { type: MessageType.USER, text: '/status', sentToModel: false },
        expect.any(Number),
      );
      expect(mockAddItem).toHaveBeenNthCalledWith(
        2,
        { type: MessageType.INFO, text: 'custom status output' },
        expect.any(Number),
      );
    });

    // 【補足】以下の一連のテストは、action が返す dialog の種類ごとに対応するダイアログを開く関数が呼ばれることを検証する。
    // model 系（voice-model / vision-model / image-model / compaction-model）は同じモデルダイアログをモード指定付きで開く。
    it('should handle "dialog: theme" action', async () => {
      const command = createTestCommand({
        name: 'themecmd',
        action: vi.fn().mockResolvedValue({ type: 'dialog', dialog: 'theme' }),
      });
      const result = setupProcessorHook([command]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      await act(async () => {
        await result.current.handleSlashCommand('/themecmd');
      });

      expect(mockOpenThemeDialog).toHaveBeenCalled();
    });

    it('should handle "dialog: model" action', async () => {
      const command = createTestCommand({
        name: 'modelcmd',
        action: vi.fn().mockResolvedValue({ type: 'dialog', dialog: 'model' }),
      });
      const result = setupProcessorHook([command]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      await act(async () => {
        await result.current.handleSlashCommand('/modelcmd');
      });

      expect(mockOpenModelDialog).toHaveBeenCalled();
    });

    it('should handle "dialog: output-style" action', async () => {
      const command = createTestCommand({
        name: 'output-style',
        action: vi
          .fn()
          .mockResolvedValue({ type: 'dialog', dialog: 'output-style' }),
      });
      const result = setupProcessorHook([command]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      await act(async () => {
        await result.current.handleSlashCommand('/output-style');
      });

      expect(mockOpenOutputStyleDialog).toHaveBeenCalledTimes(1);
    });

    it('should handle "dialog: voice-model" action', async () => {
      const command = createTestCommand({
        name: 'voicemodelcmd',
        action: vi
          .fn()
          .mockResolvedValue({ type: 'dialog', dialog: 'voice-model' }),
      });
      const result = setupProcessorHook([command]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      await act(async () => {
        await result.current.handleSlashCommand('/voicemodelcmd');
      });

      expect(mockOpenModelDialog).toHaveBeenCalledWith({
        voiceModelMode: true,
      });
    });

    it('should handle "dialog: vision-model" action', async () => {
      const command = createTestCommand({
        name: 'visionmodelcmd',
        action: vi
          .fn()
          .mockResolvedValue({ type: 'dialog', dialog: 'vision-model' }),
      });
      const result = setupProcessorHook([command]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      await act(async () => {
        await result.current.handleSlashCommand('/visionmodelcmd');
      });

      expect(mockOpenModelDialog).toHaveBeenCalledWith({
        visionModelMode: true,
      });
    });

    it('should handle "dialog: image-model" action', async () => {
      const command = createTestCommand({
        name: 'imagemodelcmd',
        action: vi
          .fn()
          .mockResolvedValue({ type: 'dialog', dialog: 'image-model' }),
      });
      const result = setupProcessorHook([command]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      await act(async () => {
        await result.current.handleSlashCommand('/imagemodelcmd');
      });

      expect(mockOpenModelDialog).toHaveBeenCalledWith({
        imageModelMode: true,
      });
    });

    it('should handle "dialog: compaction-model" action', async () => {
      const command = createTestCommand({
        name: 'compactionmodelcmd',
        action: vi
          .fn()
          .mockResolvedValue({ type: 'dialog', dialog: 'compaction-model' }),
      });
      const result = setupProcessorHook([command]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      await act(async () => {
        await result.current.handleSlashCommand('/compactionmodelcmd');
      });

      expect(mockOpenModelDialog).toHaveBeenCalledWith({
        compactionModelMode: true,
      });
    });

    // 【補足】セッション ID 指定の再開（dialog: 'resume' + sessionId）は、セッション切替が完了するまで
    // キャンセル不可（cancelSlashCommand() が false）でコミット中（isCommandCommitting）状態を保ち、他コマンドを受け付けないことを検証する。
    it('keeps direct resume processing until the session switch settles', async () => {
      const actions = createMockActions();
      const processing = vi.fn();
      let resolveResume: (() => void) | undefined;
      actions.handleResume = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveResume = resolve;
          }),
      );

      const resumeCommand = createTestCommand({
        name: 'resume-direct',
        action: vi.fn().mockResolvedValue({
          type: 'dialog',
          dialog: 'resume',
          sessionId: 'session-123',
        }),
      });
      const mcpAction = vi.fn();
      const mcp = createTestCommand({ name: 'mcp', action: mcpAction });
      mockBuiltinLoadCommands.mockResolvedValue(
        Object.freeze([resumeCommand, mcp]),
      );

      const { result } = renderHook(() =>
        useSlashCommandProcessor(
          mockConfig,
          mockSettings,
          [],
          mockAddItem,
          mockClearItems,
          mockLoadHistory,
          vi.fn(),
          vi.fn(),
          processing,
          { current: true },
          vi.fn(),
          actions,
          new Map(),
          true,
          null,
          mockUpdateItem,
        ),
      );

      await waitFor(() => expect(result.current.slashCommands).toHaveLength(2));
      let dispatch!: ReturnType<typeof result.current.handleSlashCommand>;
      try {
        act(() => {
          dispatch = result.current.handleSlashCommand('/resume-direct');
        });
        await waitFor(() => {
          expect(actions.handleResume).toHaveBeenCalledExactlyOnceWith(
            'session-123',
          );
        });
        act(() => {
          expect(result.current.cancelSlashCommand()).toBe(false);
        });
        expect(result.current.isCommandCommitting()).toBe(true);
        expect(processing).toHaveBeenCalledExactlyOnceWith(true);
        await act(async () => {
          await result.current.handleSlashCommand('/mcp');
        });
        expect(mcpAction).not.toHaveBeenCalled();
      } finally {
        await act(async () => {
          resolveResume?.();
          await dispatch;
        });
      }
      expect(result.current.isCommandCommitting()).toBe(false);
      expect(processing).toHaveBeenLastCalledWith(false);
      await act(async () => {
        await result.current.handleSlashCommand('/mcp');
      });
      expect(mcpAction).toHaveBeenCalledOnce();
    });

    // 【補足】action が info メッセージを返すと、入力行と情報メッセージの 2 件が順に追加されることを検証する。
    it('shows info feedback for collapse-on-resume command', async () => {
      const historyCmd = createTestCommand({
        name: 'history',
        action: vi.fn().mockResolvedValue({
          type: 'message',
          messageType: 'info',
          content:
            'History will be collapsed by default for future resumed sessions.',
        }),
      });
      const result = setupProcessorHook([historyCmd]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      await act(async () => {
        await result.current.handleSlashCommand('/history collapse-on-resume');
      });

      // Should have 2 calls: user message + info feedback
      // 2 回呼ばれるはず: ユーザーの入力行 + 情報メッセージ。
      expect(mockAddItem).toHaveBeenCalledTimes(2);
      expect(mockAddItem).toHaveBeenNthCalledWith(
        1,
        {
          type: MessageType.USER,
          text: '/history collapse-on-resume',
          sentToModel: false,
        },
        expect.any(Number),
      );
      expect(mockAddItem).toHaveBeenNthCalledWith(
        2,
        {
          type: MessageType.INFO,
          text: 'History will be collapsed by default for future resumed sessions.',
        },
        expect.any(Number),
      );
    });

    // 【補足】action が何も返さない（void）場合は、入力行だけが追加され追加メッセージは出ないことを検証する。
    it('expand-now command updates history without info feedback', async () => {
      const historyCmd = createTestCommand({
        name: 'history',
        subCommands: [
          {
            name: 'expand-now',
            description: 'Expand collapsed history',
            kind: CommandKind.BUILT_IN,
            action: vi.fn().mockResolvedValue(undefined),
          },
        ],
      });
      const result = setupProcessorHook([historyCmd]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      await act(async () => {
        await result.current.handleSlashCommand('/history expand-now');
      });

      // User message added, no info feedback (action returns void)
      // 入力行は追加されるが、情報メッセージは無い（action が void を返すため）。
      expect(mockAddItem).toHaveBeenCalledTimes(1);
      expect(mockAddItem).toHaveBeenCalledWith(
        {
          type: MessageType.USER,
          text: '/history expand-now',
          sentToModel: false,
        },
        expect.any(Number),
      );
    });

    // 【補足】dialog: 'memory' でメモリダイアログを開く関数が呼ばれることを検証する。
    it('opens memory dialog when command returns dialog:memory', async () => {
      const actions = createMockActions();
      const memoryCommand = createTestCommand({
        name: 'memorycmd',
        action: vi.fn().mockResolvedValue({ type: 'dialog', dialog: 'memory' }),
      });
      mockBuiltinLoadCommands.mockResolvedValue(Object.freeze([memoryCommand]));

      const { result } = renderHook(() =>
        useSlashCommandProcessor(
          mockConfig,
          mockSettings,
          [],
          mockAddItem,
          mockClearItems,
          mockLoadHistory,
          vi.fn(),
          vi.fn(),
          vi.fn(),
          { current: true },
          vi.fn(),
          actions,
          new Map(),
          true,
          null,
          mockUpdateItem,
        ),
      );

      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      await act(async () => {
        await result.current.handleSlashCommand('/memorycmd');
      });

      expect(actions.openMemoryDialog).toHaveBeenCalled();
    });

    // 【補足】対話 UI から実行した action には context.executionMode = 'interactive' が渡されることを検証する
    // （非対話モードや ACP など別の実行経路と区別するため）。
    it('should pass interactive execution mode to command actions', async () => {
      const action = vi.fn().mockResolvedValue({
        type: 'message',
        messageType: 'info',
        content: 'ok',
      });
      const command = createTestCommand({
        name: 'interactivecmd',
        action,
      });
      const result = setupProcessorHook([command]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      await act(async () => {
        await result.current.handleSlashCommand('/interactivecmd');
      });

      expect(action).toHaveBeenCalledWith(
        expect.objectContaining({ executionMode: 'interactive' }),
        '',
      );
    });

    // 【補足】load_history は画面履歴をクリアして指定の履歴に置き換え、LLM クライアント側の会話履歴も差し替える。
    it('should handle "load_history" action', async () => {
      const mockClient = {
        setHistory: vi.fn(),
      } as unknown as LlmClient;
      vi.spyOn(mockConfig, 'getLlmClient').mockReturnValue(mockClient);

      const command = createTestCommand({
        name: 'load',
        action: vi.fn().mockResolvedValue({
          type: 'load_history',
          history: [{ type: MessageType.USER, text: 'old prompt' }],
          clientHistory: [{ role: 'user', parts: [{ text: 'old prompt' }] }],
        }),
      });
      const result = setupProcessorHook([command]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      await act(async () => {
        await result.current.handleSlashCommand('/load');
      });

      expect(mockClearItems).toHaveBeenCalledTimes(1);
      expect(mockAddItem).toHaveBeenCalledWith(
        { type: 'user', text: 'old prompt' },
        expect.any(Number),
      );
    });

    // 【補足】クライアント履歴に含まれる思考署名（thoughtSignature）を落とさずに setHistory() へ渡すことを検証する。
    // これが失われると、思考（thinking）付きモデルとの会話を再開したときに API がエラーになりうる。
    it('should preserve thoughts when handling "load_history" action', async () => {
      const mockClient = {
        setHistory: vi.fn(),
      } as unknown as LlmClient;
      vi.spyOn(mockConfig, 'getLlmClient').mockReturnValue(mockClient);

      const historyWithThoughts = [
        {
          role: 'model',
          parts: [{ text: 'response', thoughtSignature: 'CikB...' }],
        },
      ];
      const command = createTestCommand({
        name: 'loadwiththoughts',
        action: vi.fn().mockResolvedValue({
          type: 'load_history',
          history: [{ type: MessageType.GEMINI, text: 'response' }],
          clientHistory: historyWithThoughts,
        }),
      });

      const result = setupProcessorHook([command]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      await act(async () => {
        await result.current.handleSlashCommand('/loadwiththoughts');
      });

      expect(mockClient.setHistory).toHaveBeenCalledTimes(1);
      expect(mockClient.setHistory).toHaveBeenCalledWith(historyWithThoughts);
    });

    // 【補足】quit を返すと終了処理（quit アクション）が呼ばれることを検証する。
    it('should handle a "quit" action', async () => {
      const quitAction = vi
        .fn()
        .mockResolvedValue({ type: 'quit', messages: ['bye'] });
      const command = createTestCommand({
        name: 'exit',
        action: quitAction,
      });
      const result = setupProcessorHook([command]);

      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      await act(async () => {
        await result.current.handleSlashCommand('/exit');
      });

      expect(mockSetQuittingMessages).toHaveBeenCalledWith(['bye']);
    });
    // 【補足】submit_prompt（LLM にプロンプトを送る指示）を返すファイルコマンドの一連の流れを検証する:
    //   1. handleSlashCommand が submit_prompt をそのまま呼び出し側（送信処理）へ返す
    //   2. 入力行はまず sentToModel: false で追加され、UserPromptExpansion フック（プロンプト展開時のユーザー定義フック）が発火する
    //   3. モデルへ送ると決まった時点で、その入力行（ID=1）を sentToModel: true に更新し、デバッグログを出す
    //   4. チャット記録には sentToModel: true の invocation として記録する
    it('should handle "submit_prompt" action returned from a file-based command', async () => {
      const fileCommand = createTestCommand(
        {
          name: 'filecmd',
          description: 'A command from a file',
          action: async () => ({
            type: 'submit_prompt',
            content: [{ text: 'The actual prompt from the TOML file.' }],
          }),
        },
        CommandKind.FILE,
      );

      const result = setupProcessorHook([], [fileCommand]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      let actionResult;
      await act(async () => {
        actionResult = await result.current.handleSlashCommand('/filecmd');
      });

      expect(actionResult).toEqual({
        type: 'submit_prompt',
        content: [{ text: 'The actual prompt from the TOML file.' }],
      });

      expect(mockAddItem).toHaveBeenCalledWith(
        { type: MessageType.USER, text: '/filecmd', sentToModel: false },
        expect.any(Number),
      );
      expect(mockFireUserPromptExpansionEvent).toHaveBeenCalledWith(
        'filecmd',
        '',
        'The actual prompt from the TOML file.',
        expect.any(AbortSignal),
      );
      expect(mockUpdateItem).toHaveBeenCalledWith(1, { sentToModel: true });
      expect(debugLoggerMock.debug).toHaveBeenCalledWith(
        'Marked slash command invocation as model-sent: /filecmd',
      );
      const recorder = mockConfig.getChatRecordingService() as unknown as {
        recordSlashCommand: ReturnType<typeof vi.fn>;
      };
      expect(recorder.recordSlashCommand).toHaveBeenCalledWith({
        phase: 'invocation',
        rawCommand: '/filecmd',
        sentToModel: true,
        hiddenInvocation: false,
      });
    });

    // 【補足】第 5 引数 invocationPromptId で渡したプロンプト ID が、入力行の履歴項目にも付与されることを検証する。
    it('echoes the minted prompt id onto the invocation item when submitting', async () => {
      // The send path marks the API entry with the turn's minted id; the
      // invocation item must wear the same id, or rewind finds no identity on
      // the rendered turn and falls back to positional order.
      //
      // 日本語
      // 送信処理は API 側の記録に、そのターン用に発行（mint）した ID を付ける。入力行の履歴項目にも同じ ID を
      // 付けておかないと、巻き戻し（rewind）が表示中のターンを ID で特定できず、位置（順番）による対応付けにフォールバックしてしまう。
      const fileCommand = createTestCommand(
        {
          name: 'filecmd',
          description: 'A command from a file',
          action: async () => ({
            type: 'submit_prompt',
            content: [{ text: 'The actual prompt from the TOML file.' }],
          }),
        },
        CommandKind.FILE,
      );

      const result = setupProcessorHook([], [fileCommand]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      let actionResult;
      await act(async () => {
        actionResult = await result.current.handleSlashCommand(
          '/filecmd',
          undefined,
          undefined,
          undefined,
          'test-session########7',
        );
      });

      expect(actionResult).toEqual({
        type: 'submit_prompt',
        content: [{ text: 'The actual prompt from the TOML file.' }],
      });
      expect(mockUpdateItem).toHaveBeenCalledWith(1, {
        sentToModel: true,
        promptId: 'test-session########7',
      });
    });

    // 【補足】入力行を隠すコマンド（/status）がプロンプトを送信した場合、画面には入力行を出さない（addItem/updateItem 無し）が、
    // チャット記録上は sentToModel: true・hiddenInvocation: true として正しく分類することを検証する。
    it('classifies a hidden invocation as model-sent when it submits a prompt', async () => {
      const command = createTestCommand({
        name: 'status',
        action: vi.fn().mockResolvedValue({
          type: 'submit_prompt',
          content: [{ text: 'hidden but submitted' }],
        }),
      });

      const result = setupProcessorHook([command]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      let actionResult;
      await act(async () => {
        actionResult = await result.current.handleSlashCommand('/status');
      });

      expect(actionResult).toEqual({
        type: 'submit_prompt',
        content: [{ text: 'hidden but submitted' }],
      });
      expect(mockAddItem).not.toHaveBeenCalled();
      expect(mockUpdateItem).not.toHaveBeenCalled();
      const recorder = mockConfig.getChatRecordingService() as unknown as {
        recordSlashCommand: ReturnType<typeof vi.fn>;
      };
      expect(recorder.recordSlashCommand).toHaveBeenCalledWith({
        phase: 'invocation',
        rawCommand: '/status',
        sentToModel: true,
        hiddenInvocation: true,
      });
    });

    // 【補足】submit_prompt の refreshContextFilesOnWrite（モデルがコンテキストファイル（QWEN.md 等）を書き換えたら
    // 再読み込みする指示）が、そのまま呼び出し側へ受け渡されることを検証する。
    it('should preserve context-file refresh intent from submit_prompt actions', async () => {
      const fileCommand = createTestCommand(
        {
          name: 'rememberfile',
          description: 'A command that writes project context',
          action: async () => ({
            type: 'submit_prompt',
            content: [{ text: 'Remember this fact.' }],
            refreshContextFilesOnWrite: true,
          }),
        },
        CommandKind.FILE,
      );

      const result = setupProcessorHook([], [fileCommand]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      let actionResult;
      await act(async () => {
        actionResult = await result.current.handleSlashCommand('/rememberfile');
      });

      expect(actionResult).toEqual({
        type: 'submit_prompt',
        content: [{ text: 'Remember this fact.' }],
        refreshContextFilesOnWrite: true,
      });
    });

    // 【補足】UserPromptExpansion フックが追加コンテキスト（additionalContext）を返すと、
    // 送信内容の末尾に '\n\n' 区切りで追記されることを検証する。
    it('should append UserPromptExpansion additional context to submit_prompt actions', async () => {
      mockFireUserPromptExpansionEvent.mockResolvedValue({
        getBlockingError: () => ({ blocked: false }),
        shouldStopExecution: () => false,
        getAdditionalContext: () => 'Hook context',
      });
      const fileCommand = createTestCommand(
        {
          name: 'filecmd',
          description: 'A command from a file',
          action: async () => ({
            type: 'submit_prompt',
            content: [{ text: 'The actual prompt from the TOML file.' }],
          }),
        },
        CommandKind.FILE,
      );

      const result = setupProcessorHook([], [fileCommand]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      let actionResult;
      await act(async () => {
        actionResult = await result.current.handleSlashCommand('/filecmd');
      });

      expect(actionResult).toEqual({
        type: 'submit_prompt',
        content: [
          { text: 'The actual prompt from the TOML file.' },
          { text: '\n\nHook context' },
        ],
      });
    });

    // 【補足】フックの完了待ち中に ESC でキャンセルされたら、フックが後から完了してもプロンプトを送信せず
    // （結果は handled）、入力行を送信済みにせず、成功テレメトリも記録しないことを検証する。
    it('should not submit a prompt cancelled while UserPromptExpansion hook is in flight', async () => {
      let resolveHook: (() => void) | undefined;
      mockFireUserPromptExpansionEvent.mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveHook = () =>
              resolve({
                getBlockingError: () => ({ blocked: false }),
                shouldStopExecution: () => false,
                getAdditionalContext: () => undefined,
              });
          }),
      );
      const fileCommand = createTestCommand(
        {
          name: 'filecmd',
          description: 'A command from a file',
          action: async () => ({
            type: 'submit_prompt',
            content: [{ text: 'The actual prompt from the TOML file.' }],
          }),
        },
        CommandKind.FILE,
      );

      const result = setupProcessorHook([], [fileCommand]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      let actionResult;
      const pending = act(async () => {
        actionResult = await result.current.handleSlashCommand('/filecmd');
      });
      await waitFor(() =>
        expect(mockFireUserPromptExpansionEvent).toHaveBeenCalled(),
      );

      act(() => {
        result.current.cancelSlashCommand();
        resolveHook?.();
      });
      await pending;

      expect(actionResult).toEqual({ type: 'handled' });
      expect(mockUpdateItem).not.toHaveBeenCalledWith(1, {
        sentToModel: true,
      });
      expect(logSlashCommand).not.toHaveBeenCalledWith(
        mockConfig,
        expect.objectContaining({
          command: 'filecmd',
          status: SlashCommandStatus.SUCCESS,
        }),
      );
    });

    // 【補足】フックがブロック（blocked: true）を返したら送信を中止し、理由付きのエラーを表示することを検証する。
    // 社内ポリシー等でプロンプト送信を止めるためのフック機能。
    it('should block submit_prompt actions when UserPromptExpansion blocks', async () => {
      mockFireUserPromptExpansionEvent.mockResolvedValue({
        getBlockingError: () => ({
          blocked: true,
          reason: 'Blocked by policy',
        }),
        shouldStopExecution: () => false,
      });
      const fileCommand = createTestCommand(
        {
          name: 'filecmd',
          description: 'A command from a file',
          action: async () => ({
            type: 'submit_prompt',
            content: 'The actual prompt from the TOML file.',
          }),
        },
        CommandKind.FILE,
      );

      const result = setupProcessorHook([], [fileCommand]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      let actionResult;
      await act(async () => {
        actionResult = await result.current.handleSlashCommand('/filecmd');
      });

      expect(actionResult).toEqual({ type: 'handled' });
      expect(mockAddItem).toHaveBeenCalledWith(
        {
          type: MessageType.ERROR,
          text: 'UserPromptExpansion blocked: Blocked by policy',
        },
        expect.any(Number),
      );
    });

    // 【補足】MCP プロンプト由来のコマンドでも、ファイルコマンドと同じ submit_prompt の流れ（フック発火・入力行の更新）になることを検証する。
    it('should handle "submit_prompt" action returned from a mcp-based command', async () => {
      const mcpCommand = createTestCommand(
        {
          name: 'mcpcmd',
          description: 'A command from mcp',
          action: async () => ({
            type: 'submit_prompt',
            content: [{ text: 'The actual prompt from the mcp command.' }],
          }),
        },
        CommandKind.MCP_PROMPT,
      );

      const result = setupProcessorHook([], [], [mcpCommand]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      let actionResult;
      await act(async () => {
        actionResult = await result.current.handleSlashCommand('/mcpcmd');
      });

      expect(actionResult).toEqual({
        type: 'submit_prompt',
        content: [{ text: 'The actual prompt from the mcp command.' }],
      });

      expect(mockFireUserPromptExpansionEvent).toHaveBeenCalledWith(
        'mcpcmd',
        '',
        'The actual prompt from the mcp command.',
        expect.any(AbortSignal),
      );

      expect(mockAddItem).toHaveBeenCalledWith(
        { type: MessageType.USER, text: '/mcpcmd', sentToModel: false },
        expect.any(Number),
      );
      expect(mockUpdateItem).toHaveBeenCalledWith(1, { sentToModel: true });
    });

    // 【補足】modelInvocable なコマンドは、モデル自身がツール経由で呼び出せる（スキルとして実行される）。
    // フックは Config に「モデルから呼べるコマンドの実行関数（executor）」を登録しており、その経路でも
    // UserPromptExpansion フックが発火し、追加コンテキストを連結した文字列を返すことを検証する。
    it('should fire UserPromptExpansion hooks for model-invocable command execution', async () => {
      mockFireUserPromptExpansionEvent.mockResolvedValue({
        getBlockingError: () => ({ blocked: false }),
        shouldStopExecution: () => false,
        getAdditionalContext: () => 'Hook context',
      });
      const fileCommand = createTestCommand(
        {
          name: 'filecmd',
          description: 'A command from a file',
          modelInvocable: true,
          action: async () => ({
            type: 'submit_prompt',
            content: [{ text: 'The actual prompt from the TOML file.' }],
          }),
        },
        CommandKind.FILE,
      );

      const result = setupProcessorHook([], [fileCommand]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      const executor = mockConfig.getModelInvocableCommandsExecutor?.();
      expect(executor).toBeDefined();
      const content = await executor?.('filecmd', 'with args');

      expect(mockFireUserPromptExpansionEvent).toHaveBeenCalledWith(
        'filecmd',
        'with args',
        'The actual prompt from the TOML file.',
        expect.any(AbortSignal),
      );
      expect(content).toBe(
        'The actual prompt from the TOML file.\n\nHook context',
      );
    });

    // 【補足】モデル経由の実行でフックがブロックした場合は、例外ではなく { error: 理由 } を返す
    // （モデルにツール結果としてエラーを伝えるため）ことを検証する。
    it('should return the block reason for blocked model-invocable command execution', async () => {
      mockFireUserPromptExpansionEvent.mockResolvedValue({
        getBlockingError: () => ({
          blocked: true,
          reason: 'Blocked by policy',
        }),
        shouldStopExecution: () => false,
        getEffectiveReason: () => 'fallback reason',
      });
      const fileCommand = createTestCommand(
        {
          name: 'filecmd',
          description: 'A command from a file',
          modelInvocable: true,
          action: async () => ({
            type: 'submit_prompt',
            content: 'The actual prompt from the TOML file.',
          }),
        },
        CommandKind.FILE,
      );

      const result = setupProcessorHook([], [fileCommand]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      const executor = mockConfig.getModelInvocableCommandsExecutor?.();
      expect(executor).toBeDefined();
      const content = await executor?.('filecmd', 'with args');

      expect(content).toEqual({
        error: 'UserPromptExpansion blocked: Blocked by policy',
      });
    });

    // 【補足】フック（React コンポーネント側）がアンマウントされたら、実行途中のモデル経由コマンドを中断し、
    // 「ユーザーによりキャンセル」のエラーを返すことを検証する。アンマウント後に古い処理が結果を返すのを防ぐため。
    // 【注意: 実装との差異】このテストの renderHook では第 3 引数（history）が省略され、引数が 1 つずつずれて渡されている
    // （mockAddItem が history の位置に入る）。検証対象（executor の中断）には影響しないため成立している【推測】。
    it('should stop model-invocable command execution when hook unmounts', async () => {
      let resolveHook: (() => void) | undefined;
      mockFireUserPromptExpansionEvent.mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveHook = () =>
              resolve({
                getBlockingError: () => ({ blocked: false }),
                shouldStopExecution: () => false,
                getAdditionalContext: () => 'Hook context',
              });
          }),
      );
      const fileCommand = createTestCommand(
        {
          name: 'filecmd',
          description: 'A command from a file',
          modelInvocable: true,
          action: async () => ({
            type: 'submit_prompt',
            content: 'The actual prompt from the TOML file.',
          }),
        },
        CommandKind.FILE,
      );

      mockFileLoadCommands.mockResolvedValue(Object.freeze([fileCommand]));
      const { result, unmount } = renderHook(() =>
        useSlashCommandProcessor(
          mockConfig,
          mockSettings,
          mockAddItem,
          mockClearItems,
          mockLoadHistory,
          vi.fn(),
          vi.fn(),
          vi.fn(),
          { current: true },
          vi.fn(),
          createMockActions(),
          new Map(),
          true,
          null,
          mockUpdateItem,
        ),
      );
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      const executor = mockConfig.getModelInvocableCommandsExecutor?.();
      const pendingContent = executor?.('filecmd', 'with args');
      await waitFor(() =>
        expect(mockFireUserPromptExpansionEvent).toHaveBeenCalled(),
      );

      unmount();
      resolveHook?.();

      await expect(pendingContent).resolves.toEqual({
        error: 'Skill execution cancelled by user.',
      });
    });
  });

  // 【補足】action が confirm_shell_commands（実行前にユーザー承認が必要なシェルコマンド一覧）を返したときの
  // 承認ダイアログの流れを検証するグループ。承認結果に応じて、
  //   - Cancel: 何もしない
  //   - ProceedOnce: 今回だけ許可するリスト（oneTimeShellAllowlist）付きでコマンドを再実行
  //   - ProceedAlways: セッション全体の許可リスト（sessionShellAllowlist）に追加して再実行
  // となる。
  describe('Shell Command Confirmation Flow', () => {
    // Use a generic vi.fn() for the action. We will change its behavior in each test.
    // action には汎用の vi.fn() を使う。各テストで振る舞いを差し替える。
    const mockCommandAction = vi.fn();

    const shellCommand = createTestCommand({
      name: 'shellcmd',
      action: mockCommandAction,
    });

    beforeEach(() => {
      // Reset the mock before each test
      // 各テストの前にモックをリセットする。
      mockCommandAction.mockClear();

      // Default behavior: request confirmation
      // 既定の振る舞い: 承認を要求する。
      mockCommandAction.mockResolvedValue({
        type: 'confirm_shell_commands',
        commandsToConfirm: ['rm -rf /'],
        originalInvocation: { raw: '/shellcmd' },
      } as ConfirmShellCommandsActionReturn);
    });

    // 【補足】承認要求が返されると shellConfirmationRequest（承認ダイアログの状態）に対象コマンドが入ることを検証する。
    it('should set confirmation request when action returns confirm_shell_commands', async () => {
      const result = setupProcessorHook([shellCommand]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      // This is intentionally not awaited, because the promise it returns
      // will not resolve until the user responds to the confirmation.
      //
      // 日本語
      // これは意図的に await しない。返される Promise はユーザーが承認に応答するまで解決しないため。
      act(() => {
        result.current.handleSlashCommand('/shellcmd');
      });

      // We now wait for the state to be updated with the request.
      // 状態に承認要求が反映されるのを待つ。
      await waitFor(() => {
        expect(result.current.shellConfirmationRequest).not.toBeNull();
      });

      expect(result.current.shellConfirmationRequest?.commands).toEqual([
        'rm -rf /',
      ]);
    });

    // 【補足】ユーザーが Cancel を選ぶとダイアログが閉じ、コマンドは再実行されない（action は最初の 1 回だけ）ことを検証する。
    it('should do nothing if user cancels confirmation', async () => {
      const result = setupProcessorHook([shellCommand]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      act(() => {
        result.current.handleSlashCommand('/shellcmd');
      });

      // Wait for the confirmation dialog to be set
      // 承認ダイアログが設定されるのを待つ。
      await waitFor(() => {
        expect(result.current.shellConfirmationRequest).not.toBeNull();
      });

      const onConfirm = result.current.shellConfirmationRequest?.onConfirm;
      expect(onConfirm).toBeDefined();

      // Change the mock action's behavior for a potential second run.
      // If the test is flawed, this will be called, and we can detect it.
      //
      // 日本語
      // 2 回目の実行が起きた場合に備えて action の振る舞いを変えておく。
      // テストに不備があればこれが呼ばれるので、検出できる。
      mockCommandAction.mockResolvedValue({
        type: 'message',
        messageType: 'info',
        content: 'This should not be called',
      });

      await act(async () => {
        onConfirm!(ToolConfirmationOutcome.Cancel, []); // Pass empty array for safety （念のため空配列を渡す）
      });

      expect(result.current.shellConfirmationRequest).toBeNull();
      // Verify the action was only called the initial time.
      // action が最初の 1 回しか呼ばれていないことを確認する。
      expect(mockCommandAction).toHaveBeenCalledTimes(1);
    });

    // 【補足】承認待ちの間に送信が中断（AbortSignal）されたらダイアログを閉じ、その後に古い onConfirm が呼ばれても
    // 再実行もセッション許可リストへの追加もしないことを検証する（中断後の「遅れてきた承認」で危険なコマンドが走らないように）。
    it('dismisses a shell confirmation when the submission is aborted', async () => {
      const result = setupProcessorHook([shellCommand]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));
      const controller = new AbortController();
      let dispatch!: ReturnType<typeof result.current.handleSlashCommand>;
      act(() => {
        dispatch = result.current.handleSlashCommand(
          '/shellcmd',
          undefined,
          undefined,
          undefined,
          undefined,
          () => true,
          controller.signal,
        );
      });
      await waitFor(() =>
        expect(result.current.shellConfirmationRequest).not.toBeNull(),
      );
      const staleConfirm = result.current.shellConfirmationRequest!.onConfirm;

      await act(async () => {
        controller.abort();
        await dispatch;
        staleConfirm(ToolConfirmationOutcome.ProceedAlways, ['rm -rf /']);
      });

      expect(result.current.shellConfirmationRequest).toBeNull();
      expect(mockCommandAction).toHaveBeenCalledOnce();
      expect(
        result.current.commandContext.session.sessionShellAllowlist.size,
      ).toBe(0);
    });

    // 【補足】「今回だけ許可（Proceed Once）」を選ぶと、承認したコマンドを一時許可リストに入れてコマンドを再実行し、
    // 再実行時の context ではそのコマンドが許可済みに見えるが、セッション全体の許可リストには残らないことを検証する。
    it('should re-run command with one-time allowlist on "Proceed Once"', async () => {
      const result = setupProcessorHook([shellCommand]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      act(() => {
        result.current.handleSlashCommand('/shellcmd');
      });
      await waitFor(() => {
        expect(result.current.shellConfirmationRequest).not.toBeNull();
      });

      const onConfirm = result.current.shellConfirmationRequest?.onConfirm;

      // **Change the mock's behavior for the SECOND run.**
      // This is the key to testing the outcome.
      //
      // 日本語
      // **2 回目の実行時の振る舞いを変更する。**
      // 結果を検証するうえでの肝になる部分。
      mockCommandAction.mockResolvedValue({
        type: 'message',
        messageType: 'info',
        content: 'Success!',
      });

      await act(async () => {
        onConfirm!(ToolConfirmationOutcome.ProceedOnce, ['rm -rf /']);
      });

      expect(result.current.shellConfirmationRequest).toBeNull();

      // The action should have been called twice (initial + re-run).
      // action は 2 回呼ばれているはず（初回 + 再実行）。
      await waitFor(() => {
        expect(mockCommandAction).toHaveBeenCalledTimes(2);
      });

      // We can inspect the context of the second call to ensure the one-time list was used.
      // 2 回目の呼び出しの context を調べ、一時許可リストが使われたことを確認する。
      const secondCallContext = mockCommandAction.mock
        .calls[1][0] as CommandContext;
      expect(
        secondCallContext.session.sessionShellAllowlist.has('rm -rf /'),
      ).toBe(true);

      // Verify the final success message was added.
      // 最終的な成功メッセージが追加されたことを確認する。
      expect(mockAddItem).toHaveBeenCalledWith(
        { type: MessageType.INFO, text: 'Success!' },
        expect.any(Number),
      );

      // Verify the session-wide allowlist was NOT permanently updated.
      // Re-render the hook by calling a no-op command to get the latest context.
      //
      // 日本語
      // セッション全体の許可リストが恒久的には更新されていないことを確認する。
      // 最新の context を得るため、何もしないコマンドを呼んでフックを再レンダリングさせる。
      await act(async () => {
        result.current.handleSlashCommand('/no-op');
      });
      const finalContext = result.current.commandContext;
      expect(finalContext.session.sessionShellAllowlist.size).toBe(0);
    });

    // 【補足】承認後の再実行が submit_prompt を返す場合、入力行を二重に追加せず、最初に追加した入力行（ID=1）を
    // sentToModel: true とプロンプト ID 付きで更新することを検証する。チャット記録も 2 回（初回と再実行）で済むことを確認する。
    it('should not duplicate user history when a confirmed command submits a prompt', async () => {
      mockCommandAction
        .mockResolvedValueOnce({
          type: 'confirm_shell_commands',
          commandsToConfirm: ['rm -rf /'],
          originalInvocation: { raw: '/shellcmd' },
        } as ConfirmShellCommandsActionReturn)
        .mockResolvedValueOnce({
          type: 'submit_prompt',
          content: [{ text: 'run approved command' }],
        });

      const result = setupProcessorHook([shellCommand]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      act(() => {
        result.current.handleSlashCommand(
          '/shellcmd',
          undefined,
          undefined,
          undefined,
          'test-session########7',
        );
      });
      await waitFor(() => {
        expect(result.current.shellConfirmationRequest).not.toBeNull();
      });

      await act(async () => {
        result.current.shellConfirmationRequest?.onConfirm(
          ToolConfirmationOutcome.ProceedOnce,
          ['rm -rf /'],
        );
      });

      await waitFor(() => {
        expect(mockCommandAction).toHaveBeenCalledTimes(2);
      });
      const userInvocationCalls = mockAddItem.mock.calls.filter(
        ([item]) => item.type === MessageType.USER && item.text === '/shellcmd',
      );
      expect(userInvocationCalls).toHaveLength(1);
      expect(mockUpdateItem).toHaveBeenCalledWith(1, {
        sentToModel: true,
        promptId: 'test-session########7',
      });

      const recorder = mockConfig.getChatRecordingService() as unknown as {
        recordSlashCommand: ReturnType<typeof vi.fn>;
      };
      expect(recorder.recordSlashCommand).toHaveBeenCalledTimes(2);
      expect(recorder.recordSlashCommand).toHaveBeenCalledWith({
        phase: 'invocation',
        rawCommand: '/shellcmd',
        sentToModel: true,
        hiddenInvocation: false,
      });
    });

    // 【補足】シェル承認ではなく一般の確認（confirm_action、「続行しますか?」）の場合も同様に、
    // 承認後の再実行で入力行が重複しないことを検証する。
    it('should not duplicate user history when a confirmed action submits a prompt', async () => {
      const action = vi
        .fn()
        .mockResolvedValueOnce({
          type: 'confirm_action',
          prompt: 'Continue?',
          originalInvocation: { raw: '/actioncmd' },
        } as ConfirmActionReturn)
        .mockResolvedValueOnce({
          type: 'submit_prompt',
          content: [{ text: 'run confirmed action' }],
        });
      const command = createTestCommand({
        name: 'actioncmd',
        action,
      });

      const result = setupProcessorHook([command]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      act(() => {
        result.current.handleSlashCommand(
          '/actioncmd',
          undefined,
          undefined,
          undefined,
          'test-session########8',
        );
      });
      await waitFor(() => {
        expect(result.current.confirmationRequest).not.toBeNull();
      });

      await act(async () => {
        result.current.confirmationRequest?.onConfirm(true);
      });

      await waitFor(() => {
        expect(action).toHaveBeenCalledTimes(2);
      });
      const userInvocationCalls = mockAddItem.mock.calls.filter(
        ([item]) =>
          item.type === MessageType.USER && item.text === '/actioncmd',
      );
      expect(userInvocationCalls).toHaveLength(1);
      expect(mockUpdateItem).toHaveBeenCalledWith(1, {
        sentToModel: true,
        promptId: 'test-session########8',
      });

      const recorder = mockConfig.getChatRecordingService() as unknown as {
        recordSlashCommand: ReturnType<typeof vi.fn>;
      };
      expect(recorder.recordSlashCommand).toHaveBeenCalledTimes(2);
      expect(recorder.recordSlashCommand).toHaveBeenCalledWith({
        phase: 'invocation',
        rawCommand: '/actioncmd',
        sentToModel: true,
        hiddenInvocation: false,
      });
    });

    // 【補足】「常に許可（Proceed Always）」を選ぶと再実行に加え、セッション全体の許可リストに追加される
    // （以降このセッションでは承認不要になる）ことを検証する。
    it('should re-run command and update session allowlist on "Proceed Always"', async () => {
      const result = setupProcessorHook([shellCommand]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      act(() => {
        result.current.handleSlashCommand('/shellcmd');
      });
      await waitFor(() => {
        expect(result.current.shellConfirmationRequest).not.toBeNull();
      });

      const onConfirm = result.current.shellConfirmationRequest?.onConfirm;
      mockCommandAction.mockResolvedValue({
        type: 'message',
        messageType: 'info',
        content: 'Success!',
      });

      await act(async () => {
        onConfirm!(ToolConfirmationOutcome.ProceedAlways, ['rm -rf /']);
      });

      expect(result.current.shellConfirmationRequest).toBeNull();
      await waitFor(() => {
        expect(mockCommandAction).toHaveBeenCalledTimes(2);
      });

      expect(mockAddItem).toHaveBeenCalledWith(
        { type: MessageType.INFO, text: 'Success!' },
        expect.any(Number),
      );

      // Check that the session-wide allowlist WAS updated.
      // セッション全体の許可リストが更新されたことを確認する。
      await waitFor(() => {
        const finalContext = result.current.commandContext;
        expect(finalContext.session.sessionShellAllowlist.has('rm -rf /')).toBe(
          true,
        );
      });
    });
  });

  // 【補足】入力文字列の解析とコマンド名の照合（大文字小文字の区別、別名、前後の空白、`?` 接頭辞）を検証するグループ。
  describe('Command Parsing and Matching', () => {
    // 【補足】コマンド名は大文字小文字を区別する（/Test は /test に一致しない）ことを検証する。
    it('should be case-sensitive', async () => {
      const command = createTestCommand({ name: 'test' });
      const result = setupProcessorHook([command]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      await act(async () => {
        // Use uppercase when command is lowercase
        //
        // 日本語
        // コマンド名が小文字の場合に、大文字で入力します。
        await result.current.handleSlashCommand('/Test');
      });

      // It should fail and call addItem with an error
      // 失敗し、エラーとして addItem が呼ばれるはず。
      expect(mockAddItem).toHaveBeenCalledWith(
        {
          type: MessageType.ERROR,
          text: 'Unknown command: /Test',
        },
        expect.any(Number),
      );
    });

    // 【補足】別名（altNames）でもコマンドが実行されることを検証する。
    it('should correctly match an altName', async () => {
      const action = vi.fn();
      const command = createTestCommand({
        name: 'main',
        altNames: ['alias'],
        description: 'a command with an alias',
        action,
      });
      const result = setupProcessorHook([command]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      await act(async () => {
        await result.current.handleSlashCommand('/alias');
      });

      expect(action).toHaveBeenCalledTimes(1);
      expect(mockAddItem).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: MessageType.ERROR }),
      );
    });

    // 【補足】前後や区切りの余分な空白を取り除き、引数は 'with-args' として渡されることを検証する。
    it('should handle extra whitespace around the command', async () => {
      const action = vi.fn();
      const command = createTestCommand({ name: 'test', action });
      const result = setupProcessorHook([command]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      await act(async () => {
        await result.current.handleSlashCommand('  /test  with-args  ');
      });

      expect(action).toHaveBeenCalledWith(expect.anything(), 'with-args');
    });

    // 【補足】`/` の代わりに `?` を接頭辞にしても（?help）コマンドとして扱うことを検証する。
    it('should handle `?` as a command prefix', async () => {
      const action = vi.fn();
      const command = createTestCommand({ name: 'help', action });
      const result = setupProcessorHook([command]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      await act(async () => {
        await result.current.handleSlashCommand('?help');
      });

      expect(action).toHaveBeenCalledTimes(1);
    });
  });

  // 【補足】同名・別名が衝突したときのコマンド解決の優先順位を検証するグループ。
  // ファイルコマンド > MCP プロンプト、正式名一致 > 別名一致、となる。
  describe('Command Precedence', () => {
    // 【補足】同名ならファイルコマンドが MCP プロンプト由来のコマンドより優先されることを検証する。
    it('should override mcp-based commands with file-based commands of the same name', async () => {
      const mcpAction = vi.fn();
      const fileAction = vi.fn();

      const mcpCommand = createTestCommand(
        {
          name: 'override',
          description: 'mcp',
          action: mcpAction,
        },
        CommandKind.MCP_PROMPT,
      );
      const fileCommand = createTestCommand(
        { name: 'override', description: 'file', action: fileAction },
        CommandKind.FILE,
      );

      const result = setupProcessorHook([], [fileCommand], [mcpCommand]);

      await waitFor(() => {
        // The service should only return one command with the name 'override'
        // CommandService は 'override' という名前のコマンドを 1 つだけ返すはず。
        expect(result.current.slashCommands).toHaveLength(1);
      });

      await act(async () => {
        await result.current.handleSlashCommand('/override');
      });

      // Only the file-based command's action should be called.
      // ファイルコマンドの action だけが呼ばれるはず。
      expect(fileAction).toHaveBeenCalledTimes(1);
      expect(mcpAction).not.toHaveBeenCalled();
    });

    // 【補足】/exit が「正式名 exit のコマンド」と「別名 exit を持つ quit コマンド」の両方に一致する場合、
    // 正式名で一致した方を優先することを検証する。
    it('should prioritize a command with a primary name over a command with a matching alias', async () => {
      const quitAction = vi.fn();
      const exitAction = vi.fn();

      const quitCommand = createTestCommand({
        name: 'quit',
        altNames: ['exit'],
        action: quitAction,
      });

      const exitCommand = createTestCommand(
        {
          name: 'exit',
          action: exitAction,
        },
        CommandKind.FILE,
      );

      // The order of commands in the final loaded array is not guaranteed,
      // so the test must work regardless of which comes first.
      //
      // 日本語
      // 最終的に読み込まれた配列内でのコマンドの順序は保証されないので、
      // どちらが先に来てもテストが成立する必要がある。
      const result = setupProcessorHook([quitCommand], [exitCommand]);

      await waitFor(() => {
        expect(result.current.slashCommands).toHaveLength(2);
      });

      await act(async () => {
        await result.current.handleSlashCommand('/exit');
      });

      // The action for the command whose primary name is 'exit' should be called.
      //
      // 日本語
      // 正式名が 'exit' のコマンドのアクションを呼び出します。
      expect(exitAction).toHaveBeenCalledTimes(1);
      // The action for the command that has 'exit' as an alias should NOT be called.
      //
      // 日本語
      // 別名に 'exit' を持つコマンドのアクションは呼び出しません。
      expect(quitAction).not.toHaveBeenCalled();
    });

    // 【補足】上書きされた（ファイル定義の）/exit は終了処理ではなく通常のコマンドなので、入力行が履歴に追加されることを検証する。
    it('should add an overridden command to the history', async () => {
      const quitCommand = createTestCommand({
        name: 'quit',
        altNames: ['exit'],
        action: vi.fn(),
      });
      const exitCommand = createTestCommand(
        { name: 'exit', action: vi.fn() },
        CommandKind.FILE,
      );

      const result = setupProcessorHook([quitCommand], [exitCommand]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(2));

      await act(async () => {
        await result.current.handleSlashCommand('/exit');
      });

      // It should be added to the history.
      //
      // 日本語
      // 履歴に追加する必要があります。
      expect(mockAddItem).toHaveBeenCalledWith(
        { type: MessageType.USER, text: '/exit', sentToModel: false },
        expect.any(Number),
      );
    });
  });

  // 【補足】フックのマウント/アンマウント、拡張機能・スキル・mod の変更に伴うコマンド再読み込みなど、
  // 時間経過に伴う振る舞いを検証するグループ。
  describe('Lifecycle', () => {
    // 【補足】アンマウント時にコマンド読み込み用の AbortController が中断されることを検証する
    // （アンマウント後に読み込みが終わって state を更新しようとするのを防ぐ）。
    it('should abort command loading when the hook unmounts', () => {
      const abortSpy = vi.spyOn(AbortController.prototype, 'abort');
      const { unmount } = renderHook(() =>
        useSlashCommandProcessor(
          mockConfig,
          mockSettings,
          [], // mock history array （モックの履歴配列）
          mockAddItem,
          mockClearItems,
          mockLoadHistory,
          vi.fn(), // refreshStatic （静的表示の再描画）
          vi.fn(), // toggleVimEnabled （Vim モード切替）
          vi.fn(), // setIsProcessing （処理中フラグの設定）
          { current: true }, // isIdleRef （アイドル状態の参照）
          vi.fn(), // setMemoryFileCount （メモリファイル数の設定）
          createMockActions(),
          new Map(), // extensionsUpdateState （拡張機能の更新状態）
          true, // isConfigInitialized （Config 初期化済み）
          null, // logger （ロガー無し）
          mockUpdateItem,
        ),
      );

      unmount();

      expect(abortSpy).toHaveBeenCalledTimes(1);
    });

    // 【補足】拡張機能の内容が変わったと通知されると、デバウンス後に拡張機能のランタイムを再読み込みし、
    // コマンド再読み込み関数（reloadCommands）も渡すことを検証する。
    it('auto-refreshes extension content changes after debounce', async () => {
      const extensionRefreshState = new ExtensionRefreshState();
      const result = setupProcessorHook(
        [],
        [],
        [],
        vi.fn(),
        mockSettings,
        extensionRefreshState,
      );
      await waitFor(() => {
        expect(result.current.slashCommands).toBeDefined();
      });

      act(() => {
        extensionRefreshState.markExtensionContentChanged('content changed');
      });

      await waitFor(() => {
        expect(refreshExtensionContentRuntime).toHaveBeenCalledOnce();
      });
      expect(refreshExtensionContentRuntime).toHaveBeenCalledWith({
        config: mockConfig,
        reloadCommands: expect.any(Function),
      });
    });

    // 【補足】拡張機能の自動再読み込みに失敗したら、エラーを履歴に表示することを検証する。
    it('shows an error when extension content auto-refresh fails', async () => {
      vi.mocked(refreshExtensionContentRuntime).mockRejectedValueOnce(
        new Error('refresh failed'),
      );
      const extensionRefreshState = new ExtensionRefreshState();
      const result = setupProcessorHook(
        [],
        [],
        [],
        vi.fn(),
        mockSettings,
        extensionRefreshState,
      );
      await waitFor(() => {
        expect(result.current.slashCommands).toBeDefined();
      });

      act(() => {
        extensionRefreshState.markExtensionContentChanged('content changed');
      });

      await waitFor(() => {
        expect(mockAddItem).toHaveBeenCalledWith(
          {
            type: MessageType.ERROR,
            text: 'Failed to refresh extension content: refresh failed. Run /reload-plugins to apply updates.',
          },
          expect.any(Number),
        );
      });
    });

    // 【補足】拡張機能のマニフェスト自体が変わった（パッケージの再読み込みが必要）場合は、内容だけの自動再読み込みは行わず、
    // /reload-plugins の実行を促すメッセージを出すことを検証する。350ms 待つのはデバウンス時間を確実に過ぎるため。
    it('skips content auto-refresh while package reload is needed', async () => {
      const extensionRefreshState = new ExtensionRefreshState();
      const result = setupProcessorHook(
        [],
        [],
        [],
        vi.fn(),
        mockSettings,
        extensionRefreshState,
      );
      await waitFor(() => {
        expect(result.current.slashCommands).toBeDefined();
      });

      act(() => {
        extensionRefreshState.markExtensionsChanged('manifest changed');
        extensionRefreshState.markExtensionContentChanged('content changed');
      });

      await new Promise((resolve) => setTimeout(resolve, 350));

      expect(refreshExtensionContentRuntime).not.toHaveBeenCalled();
      expect(mockAddItem).toHaveBeenCalledWith(
        {
          type: MessageType.INFO,
          text: 'Extensions changed on disk. Run /reload-plugins to apply updates.',
        },
        expect.any(Number),
      );
    });

    // 【補足】拡張機能の再読み込みが完了しなかったと通知されたら、再試行を促すメッセージを出すことを検証する。
    it('shows a retry message when extension reload fails', async () => {
      const extensionRefreshState = new ExtensionRefreshState();
      const result = setupProcessorHook(
        [],
        [],
        [],
        vi.fn(),
        mockSettings,
        extensionRefreshState,
      );
      await waitFor(() => {
        expect(result.current.slashCommands).toBeDefined();
      });

      act(() => {
        extensionRefreshState.markExtensionsReloadFailed();
      });

      expect(mockAddItem).toHaveBeenCalledWith(
        {
          type: MessageType.INFO,
          text: 'Extension reload did not complete. Run /reload-plugins to try again.',
        },
        expect.any(Number),
      );
    });

    // 【補足】デバウンス待ち中に手動の再読み込みが始まったら、保留中の自動再読み込みは取り消す（二重実行を防ぐ）ことを検証する。
    it('cancels pending content auto-refresh when manual reload starts', async () => {
      const extensionRefreshState = new ExtensionRefreshState();
      const result = setupProcessorHook(
        [],
        [],
        [],
        vi.fn(),
        mockSettings,
        extensionRefreshState,
      );
      await waitFor(() => {
        expect(result.current.slashCommands).toBeDefined();
      });

      act(() => {
        extensionRefreshState.markExtensionContentChanged('content changed');
        extensionRefreshState.notifyExtensionsReloadStarted();
      });

      await new Promise((resolve) => setTimeout(resolve, 350));

      expect(refreshExtensionContentRuntime).not.toHaveBeenCalled();
    });

    // 【補足】スキル（SkillManager）が変更を通知したらコマンド一覧を再読み込みし、アンマウント時にリスナーを解除することを検証する。
    it('should reload commands when SkillManager fires a change event', async () => {
      const removeListener = vi.fn();
      const addChangeListener = vi.fn().mockReturnValue(removeListener);
      // The slashCommandProcessor change-listener calls
      // `consumeSlashReloadSuppression()` on every fire to honor the
      // dialog-driven one-shot suppression flag. Tests that drive the
      // listener directly need this method on the fake; default
      // (false) just preserves the pre-suppression behavior.
      //
      // 日本語
      // slashCommandProcessor の変更リスナーは、ダイアログ操作による 1 回限りの抑制フラグを尊重するため、
      // 発火のたびに `consumeSlashReloadSuppression()` を呼ぶ。リスナーを直接動かすテストでは、偽物（fake）にも
      // このメソッドが必要になる。既定値（false）は抑制機能導入前の振る舞いをそのまま保つ。
      const fakeSkillManager = {
        addChangeListener,
        consumeSlashReloadSuppression: vi.fn(() => false),
      };
      const skillManagerSpy = vi
        .spyOn(mockConfig, 'getSkillManager')
        .mockReturnValue(
          fakeSkillManager as unknown as ReturnType<
            typeof mockConfig.getSkillManager
          >,
        );

      try {
        mockBuiltinLoadCommands.mockResolvedValue([]);
        mockFileLoadCommands.mockResolvedValue([]);
        mockMcpLoadCommands.mockResolvedValue([]);

        const { unmount } = renderHook(() =>
          useSlashCommandProcessor(
            mockConfig,
            mockSettings,
            [], // mock history array （モックの履歴配列）
            mockAddItem,
            mockClearItems,
            mockLoadHistory,
            vi.fn(),
            vi.fn(),
            vi.fn(),
            { current: true },
            vi.fn(),
            createMockActions(),
            new Map(),
            true,
            null,
            mockUpdateItem,
          ),
        );

        await waitFor(() => expect(addChangeListener).toHaveBeenCalledTimes(1));
        // Initial CommandService.create() pass: BuiltinCommandLoader is
        // constructed once. Firing the SkillManager listener bumps the
        // reloadTrigger and the loader effect re-runs, constructing the
        // builtin loader a second time — that is the observable signal
        // that a reload happened.
        //
        // 日本語
        // 最初の CommandService.create() で BuiltinCommandLoader が 1 回生成される。SkillManager のリスナーを発火させると
        // reloadTrigger が増えて読み込み用の effect が再実行され、組み込みローダーが 2 回目に生成される。
        // これが「再読み込みが起きた」ことを外から観測できる手がかりになる。
        await waitFor(() =>
          expect(BuiltinCommandLoader).toHaveBeenCalledTimes(1),
        );

        const listener = addChangeListener.mock.calls[0][0] as () => void;
        await act(async () => {
          listener();
        });

        await waitFor(() =>
          expect(BuiltinCommandLoader).toHaveBeenCalledTimes(2),
        );

        unmount();
        expect(removeListener).toHaveBeenCalledTimes(1);
      } finally {
        skillManagerSpy.mockRestore();
      }
    });

    // 【補足】抑制フラグが立っている（consumeSlashReloadSuppression() が true）ときは、変更通知があっても再読み込みしないことを検証する。
    // ダイアログ側で既にコマンドを更新済みのときに二重の再読み込みを避けるための仕組み。
    it('should skip reload when consumeSlashReloadSuppression returns true', async () => {
      const removeListener = vi.fn();
      const addChangeListener = vi.fn().mockReturnValue(removeListener);
      const fakeSkillManager = {
        addChangeListener,
        consumeSlashReloadSuppression: vi.fn(() => true),
      };
      const skillManagerSpy = vi
        .spyOn(mockConfig, 'getSkillManager')
        .mockReturnValue(
          fakeSkillManager as unknown as ReturnType<
            typeof mockConfig.getSkillManager
          >,
        );
      try {
        mockBuiltinLoadCommands.mockResolvedValue([]);
        mockFileLoadCommands.mockResolvedValue([]);
        mockMcpLoadCommands.mockResolvedValue([]);

        const { unmount } = renderHook(() =>
          useSlashCommandProcessor(
            mockConfig,
            mockSettings,
            [], // mock history array （モックの履歴配列）
            mockAddItem,
            mockClearItems,
            mockLoadHistory,
            vi.fn(),
            vi.fn(),
            vi.fn(),
            { current: true },
            vi.fn(),
            createMockActions(),
            new Map(),
            true,
            null,
          ),
        );

        await waitFor(() => expect(addChangeListener).toHaveBeenCalledTimes(1));
        await waitFor(() =>
          expect(BuiltinCommandLoader).toHaveBeenCalledTimes(1),
        );

        const listener = addChangeListener.mock.calls[0][0] as () => void;
        await act(async () => {
          listener();
        });

        // When suppression is consumed, the listener should NOT trigger
        // a second load — BuiltinCommandLoader stays at 1 call.
        //
        // 日本語
        // 抑制フラグが消費された場合、リスナーは 2 回目の読み込みを起こしてはいけない。
        // BuiltinCommandLoader の生成回数は 1 回のまま。
        expect(BuiltinCommandLoader).toHaveBeenCalledTimes(1);

        unmount();
      } finally {
        skillManagerSpy.mockRestore();
      }
    });

    // 【補足】Config の初期化前は SkillManager が存在しない（null）ので、初期化完了後（isConfigInitialized=true で再レンダリング）に
    // 初めてリスナーを登録することを検証する。
    it('should register SkillManager listener after config initialization', async () => {
      const removeListener = vi.fn();
      const addChangeListener = vi.fn().mockReturnValue(removeListener);
      // The slashCommandProcessor change-listener calls
      // `consumeSlashReloadSuppression()` on every fire to honor the
      // dialog-driven one-shot suppression flag. Tests that drive the
      // listener directly need this method on the fake; default
      // (false) just preserves the pre-suppression behavior.
      //
      // 日本語
      // slashCommandProcessor の変更リスナーは、ダイアログ操作による 1 回限りの抑制フラグを尊重するため、
      // 発火のたびに `consumeSlashReloadSuppression()` を呼ぶ。リスナーを直接動かすテストでは、偽物（fake）にも
      // このメソッドが必要になる。既定値（false）は抑制機能導入前の振る舞いをそのまま保つ。
      const fakeSkillManager = {
        addChangeListener,
        consumeSlashReloadSuppression: vi.fn(() => false),
      };
      let initializedForConfig = false;
      const skillManagerSpy = vi
        .spyOn(mockConfig, 'getSkillManager')
        .mockImplementation(() =>
          initializedForConfig
            ? (fakeSkillManager as unknown as ReturnType<
                typeof mockConfig.getSkillManager
              >)
            : null,
        );

      try {
        mockBuiltinLoadCommands.mockResolvedValue([]);
        mockFileLoadCommands.mockResolvedValue([]);
        mockMcpLoadCommands.mockResolvedValue([]);

        const { rerender, unmount } = renderHook(
          ({ isConfigInitialized }) => {
            initializedForConfig = isConfigInitialized;
            return useSlashCommandProcessor(
              mockConfig,
              mockSettings,
              [], // mock history array （モックの履歴配列）
              mockAddItem,
              mockClearItems,
              mockLoadHistory,
              vi.fn(),
              vi.fn(),
              vi.fn(),
              { current: true },
              vi.fn(),
              createMockActions(),
              new Map(),
              isConfigInitialized,
              null,
              mockUpdateItem,
            );
          },
          { initialProps: { isConfigInitialized: false } },
        );

        expect(addChangeListener).not.toHaveBeenCalled();

        rerender({ isConfigInitialized: true });

        await waitFor(() => expect(addChangeListener).toHaveBeenCalledTimes(1));

        unmount();
        expect(removeListener).toHaveBeenCalledTimes(1);
      } finally {
        skillManagerSpy.mockRestore();
      }
    });

    // 【補足】読み込みが 2 回走り、古い（中断された）読み込みが後から完了しても、その結果（stale）でモデル呼び出し可能な
    // コマンド一覧を上書きしないことを検証する。非同期処理の追い越し（race condition）対策の確認。
    it('should not publish model-invocable commands from an aborted reload', async () => {
      const staleCommand = createTestCommand({
        name: 'stale',
        modelInvocable: true,
      });
      const freshCommand = createTestCommand({
        name: 'fresh',
        modelInvocable: true,
      });
      let resolveStaleLoad!: (commands: SlashCommand[]) => void;

      mockBuiltinLoadCommands
        .mockImplementationOnce(
          () =>
            new Promise<SlashCommand[]>((resolve) => {
              resolveStaleLoad = resolve;
            }),
        )
        .mockResolvedValueOnce([freshCommand]);
      mockFileLoadCommands.mockResolvedValue([]);
      mockMcpLoadCommands.mockResolvedValue([]);

      const { rerender } = renderHook(
        ({ isConfigInitialized }) =>
          useSlashCommandProcessor(
            mockConfig,
            mockSettings,
            [], // mock history array （モックの履歴配列）
            mockAddItem,
            mockClearItems,
            mockLoadHistory,
            vi.fn(),
            vi.fn(),
            vi.fn(),
            { current: true },
            vi.fn(),
            createMockActions(),
            new Map(),
            isConfigInitialized,
            null,
            mockUpdateItem,
          ),
        { initialProps: { isConfigInitialized: false } },
      );

      rerender({ isConfigInitialized: true });

      await waitFor(() =>
        expect(
          mockConfig
            .getModelInvocableCommandsProvider?.()?.()
            .map((c) => c.name),
        ).toEqual(['fresh']),
      );

      await act(async () => {
        resolveStaleLoad([staleCommand]);
      });

      await waitFor(() =>
        expect(
          mockConfig
            .getModelInvocableCommandsProvider?.()?.()
            .map((c) => c.name),
        ).toEqual(['fresh']),
      );
    });
  });

  // 【補足】テレメトリ（logSlashCommand）とスキル使用記録（recordSkillInvocation / recordAutoSkillUsage）が
  // 正しい内容で送られるかを検証するグループ。core 側の関数はファイル冒頭でモックしてある。
  describe('Slash Command Logging', () => {
    const mockCommandAction = vi.fn().mockResolvedValue({ type: 'handled' });
    const loggingTestCommands: SlashCommand[] = [
      createTestCommand({
        name: 'logtest',
        action: vi
          .fn()
          .mockResolvedValue({ type: 'message', content: 'hello world' }),
      }),
      createTestCommand({
        name: 'logwithsub',
        subCommands: [
          createTestCommand({
            name: 'sub',
            action: mockCommandAction,
          }),
        ],
      }),
      createTestCommand({
        name: 'fail',
        action: vi.fn().mockRejectedValue(new Error('oh no!')),
      }),
      createTestCommand({
        name: 'logalias',
        altNames: ['la'],
        action: mockCommandAction,
      }),
    ];

    beforeEach(() => {
      mockCommandAction.mockClear();
      vi.mocked(logSlashCommand).mockClear();
      vi.mocked(recordSkillInvocation).mockClear();
    });

    // 【補足】成功したコマンドが command 名・SUCCESS 状態で記録されることを検証する。
    it('should log a simple slash command', async () => {
      const result = setupProcessorHook(loggingTestCommands);
      await waitFor(() =>
        expect(result.current.slashCommands.length).toBeGreaterThan(0),
      );
      await act(async () => {
        await result.current.handleSlashCommand('/logtest');
      });

      expect(logSlashCommand).toHaveBeenCalledWith(
        mockConfig,
        expect.objectContaining({
          command: 'logtest',
          subcommand: undefined,
          status: SlashCommandStatus.SUCCESS,
        }),
      );
    });

    // 【補足】存在しないコマンドはテレメトリに記録しない（任意の入力文字列が送られないように）ことを検証する。
    it('logs nothing for a bogus command', async () => {
      const result = setupProcessorHook(loggingTestCommands);
      await waitFor(() =>
        expect(result.current.slashCommands.length).toBeGreaterThan(0),
      );
      await act(async () => {
        await result.current.handleSlashCommand('/bogusbogusbogus');
      });

      expect(logSlashCommand).not.toHaveBeenCalled();
    });

    // 【補足】action が例外を投げたコマンドは status: 'error' で記録されることを検証する。
    it('logs a failure event for a failed command', async () => {
      const result = setupProcessorHook(loggingTestCommands);
      await waitFor(() =>
        expect(result.current.slashCommands.length).toBeGreaterThan(0),
      );
      await act(async () => {
        await result.current.handleSlashCommand('/fail');
      });

      expect(logSlashCommand).toHaveBeenCalledWith(
        mockConfig,
        expect.objectContaining({
          command: 'fail',
          status: 'error',
          subcommand: undefined,
        }),
      );
    });

    // 【補足】サブコマンド付きの実行では command と subcommand が分けて記録されることを検証する。
    it('should log a slash command with a subcommand', async () => {
      const result = setupProcessorHook(loggingTestCommands);
      await waitFor(() =>
        expect(result.current.slashCommands.length).toBeGreaterThan(0),
      );
      await act(async () => {
        await result.current.handleSlashCommand('/logwithsub sub');
      });

      expect(logSlashCommand).toHaveBeenCalledWith(
        mockConfig,
        expect.objectContaining({
          command: 'logwithsub',
          subcommand: 'sub',
        }),
      );
    });

    // 【補足】別名（/la）で呼んでも正式名（logalias）で記録されることを検証する。
    it('should log the command path when an alias is used', async () => {
      const result = setupProcessorHook(loggingTestCommands);
      await waitFor(() =>
        expect(result.current.slashCommands.length).toBeGreaterThan(0),
      );
      await act(async () => {
        await result.current.handleSlashCommand('/la');
      });
      expect(logSlashCommand).toHaveBeenCalledWith(
        mockConfig,
        expect.objectContaining({
          command: 'logalias',
        }),
      );
    });

    // 【補足】スキルコマンドがプロンプトを送信したら成功として記録し、プロジェクトレベルのスキルなら
    // 自動スキル（auto-skill）の使用記録にもスキル情報を渡すことを検証する。
    it('records successful skill slash commands when they submit a prompt', async () => {
      vi.spyOn(mockConfig, 'getProjectRoot').mockReturnValueOnce(
        '/test/project',
      );
      const skillCmd = createTestCommand(
        {
          name: 'review-skill',
          skillDetail: {
            name: 'review-skill',
            level: 'project',
            filePath: '/test/project/.qwen/skills/auto-skill-review/SKILL.md',
          },
          action: vi.fn().mockResolvedValue({
            type: 'submit_prompt',
            content: [{ text: 'skill body' }],
          }),
        },
        CommandKind.SKILL,
      );
      const result = setupProcessorHook([skillCmd]);
      await waitFor(() =>
        expect(result.current.slashCommands.length).toBeGreaterThan(0),
      );

      await act(async () => {
        await result.current.handleSlashCommand('/review-skill');
      });

      expect(recordSkillInvocation).toHaveBeenCalledWith(mockConfig, {
        skillName: 'review-skill',
        success: true,
      });
      expect(recordAutoSkillUsageMock).toHaveBeenCalledWith('/test/project', {
        name: 'review-skill',
        level: 'project',
        filePath: '/test/project/.qwen/skills/auto-skill-review/SKILL.md',
      });
    });

    // 【補足】スキルの action が失敗したら success: false で記録し、自動スキルの使用記録は行わないことを検証する。
    it('records failed skill slash commands when the action throws', async () => {
      const skillCmd = createTestCommand(
        {
          name: 'review-skill',
          action: vi.fn().mockRejectedValue(new Error('skill failed')),
        },
        CommandKind.SKILL,
      );
      const result = setupProcessorHook([skillCmd]);
      await waitFor(() =>
        expect(result.current.slashCommands.length).toBeGreaterThan(0),
      );

      await act(async () => {
        await result.current.handleSlashCommand('/review-skill');
      });

      expect(recordSkillInvocation).toHaveBeenCalledWith(mockConfig, {
        skillName: 'review-skill',
        success: false,
      });
      expect(recordAutoSkillUsageMock).not.toHaveBeenCalled();
    });

    // 【補足】UserPromptExpansion フックで送信がブロックされたスキルは失敗として記録し、自動スキル使用記録も行わないことを検証する。
    it('records blocked skill slash commands as failures', async () => {
      mockFireUserPromptExpansionEvent.mockResolvedValue({
        getBlockingError: () => ({
          blocked: true,
          reason: 'Blocked by policy',
        }),
        shouldStopExecution: () => false,
      });
      const skillCmd = createTestCommand(
        {
          name: 'review-skill',
          action: vi.fn().mockResolvedValue({
            type: 'submit_prompt',
            content: [{ text: 'skill body' }],
          }),
        },
        CommandKind.SKILL,
      );
      const result = setupProcessorHook([skillCmd]);
      await waitFor(() =>
        expect(result.current.slashCommands.length).toBeGreaterThan(0),
      );

      await act(async () => {
        await result.current.handleSlashCommand('/review-skill');
      });

      expect(recordSkillInvocation).toHaveBeenCalledWith(mockConfig, {
        skillName: 'review-skill',
        success: false,
      });
      expect(recordAutoSkillUsageMock).not.toHaveBeenCalled();
    });

    // 【補足】確認ダイアログ（confirm_action）を挟むスキルは action が 2 回呼ばれるが、使用記録は承認後の 1 回だけであることを検証する
    // （初回の「確認要求」を成功として二重計上しないため）。
    it('records confirmed skill slash commands only once', async () => {
      vi.spyOn(mockConfig, 'getProjectRoot').mockReturnValueOnce(
        '/test/project',
      );
      const action = vi
        .fn()
        .mockResolvedValueOnce({
          type: 'confirm_action',
          prompt: 'Run skill?',
          originalInvocation: { raw: '/review-skill' },
        } as ConfirmActionReturn)
        .mockResolvedValueOnce({
          type: 'submit_prompt',
          content: [{ text: 'skill body' }],
        });
      const skillCmd = createTestCommand(
        {
          name: 'review-skill',
          skillDetail: {
            name: 'review-skill',
            level: 'project',
            filePath: '/test/project/.qwen/skills/auto-skill-review/SKILL.md',
          },
          action,
        },
        CommandKind.SKILL,
      );
      const result = setupProcessorHook([skillCmd]);
      await waitFor(() =>
        expect(result.current.slashCommands.length).toBeGreaterThan(0),
      );

      act(() => {
        void result.current.handleSlashCommand('/review-skill');
      });
      await waitFor(() => {
        expect(result.current.confirmationRequest).not.toBeNull();
      });

      await act(async () => {
        result.current.confirmationRequest?.onConfirm(true);
      });

      await waitFor(() => {
        expect(action).toHaveBeenCalledTimes(2);
      });
      expect(recordSkillInvocation).toHaveBeenCalledTimes(1);
      expect(recordAutoSkillUsageMock).toHaveBeenCalledTimes(1);
      expect(recordSkillInvocation).toHaveBeenCalledWith(mockConfig, {
        skillName: 'review-skill',
        success: true,
      });
    });

    // 【補足】スキル以外（ファイルコマンド）のプロンプト送信は、スキル使用として記録しないことを検証する。
    it('does not record non-skill submit-prompt slash commands as skills', async () => {
      const fileCmd = createTestCommand(
        {
          name: 'filecmd',
          action: vi.fn().mockResolvedValue({
            type: 'submit_prompt',
            content: [{ text: 'custom prompt' }],
          }),
        },
        CommandKind.FILE,
      );
      const result = setupProcessorHook([], [fileCmd]);
      await waitFor(() =>
        expect(result.current.slashCommands.length).toBeGreaterThan(0),
      );

      await act(async () => {
        await result.current.handleSlashCommand('/filecmd');
      });

      expect(recordSkillInvocation).not.toHaveBeenCalled();
    });

    // 【補足】不明コマンドはテレメトリに記録しないことを、別の入力（/unknown）でも確認する。
    it('should not log for unknown commands', async () => {
      const result = setupProcessorHook(loggingTestCommands);
      await waitFor(() =>
        expect(result.current.slashCommands.length).toBeGreaterThan(0),
      );
      await act(async () => {
        await result.current.handleSlashCommand('/unknown');
      });
      expect(logSlashCommand).not.toHaveBeenCalled();
    });
  });

  // 【補足】コマンドに渡す context.ui.clear()（画面クリア）が、保留中の状態や /btw（本筋とは別の脇道の質問）
  // ダイアログ・その通信まで確実に片付けることを検証するグループ。
  describe('ui.clear and /btw dialog', () => {
    // 【補足】clear() で保留中の応答状態（clearPendingState）と履歴の両方が消去されることを検証する。
    // テスト名の "Gemini" は上流プロジェクト（Gemini CLI）由来の名残で、ここでは LLM 応答の保留状態を指す。
    it('should discard pending Gemini state when ui.clear is called', async () => {
      const result = setupProcessorHook();
      await waitFor(() => expect(result.current.commandContext).toBeDefined());

      act(() => {
        result.current.commandContext.ui.clear();
      });

      expect(mockClearPendingState).toHaveBeenCalledTimes(1);
      expect(mockClearItems).toHaveBeenCalledTimes(1);
    });

    // 【補足】表示中の /btw ダイアログ（btwItem）も clear() で閉じられる（null になる）ことを検証する。
    it('should dismiss an active btw dialog when ui.clear is called', async () => {
      const result = setupProcessorHook();
      await waitFor(() => expect(result.current.commandContext).toBeDefined());

      const btwItem: HistoryItemBtw = {
        type: MessageType.BTW,
        btw: { question: 'why?', answer: '', isPending: true },
      };

      act(() => {
        result.current.commandContext.ui.setBtwItem(btwItem);
      });
      await waitFor(() => {
        expect(result.current.commandContext.ui.btwItem).toEqual(btwItem);
      });

      act(() => {
        result.current.commandContext.ui.clear();
      });

      await waitFor(() => {
        expect(result.current.commandContext.ui.btwItem).toBeNull();
      });
    });

    // 【補足】/btw の質問がモデルへ問い合わせ中なら、clear() でその通信を AbortController で中断し、参照も null に戻すことを検証する。
    // 画面を消した後に古い回答が表示されるのを防ぐため。
    it('should abort the in-flight btw request when ui.clear is called', async () => {
      const result = setupProcessorHook();
      await waitFor(() => expect(result.current.commandContext).toBeDefined());

      const abortController = new AbortController();
      const abortSpy = vi.spyOn(abortController, 'abort');

      act(() => {
        result.current.commandContext.ui.btwAbortControllerRef.current =
          abortController;
      });

      act(() => {
        result.current.commandContext.ui.clear();
      });

      expect(abortSpy).toHaveBeenCalledTimes(1);
      expect(
        result.current.commandContext.ui.btwAbortControllerRef.current,
      ).toBeNull();
    });
  });

  // 【補足】チャット記録（セッションの JSONL ファイル）に書き込まないコマンドの集合 SLASH_COMMANDS_SKIP_RECORDING の動作を検証するグループ。
  describe('SLASH_COMMANDS_SKIP_RECORDING', () => {
    // Why these live in the skip set: the fork itself is the side effect
    // (new JSONL file with full parent history), so also writing a
    // `/branch <name>` slash-command record into the parent session would
    // bleed into the fork's tail as a trailing user input — user-visible
    // noise with no semantic value. Same rationale for /new, /resume,
    // /delete, /clear: session-level commands whose outcome is the new
    // session state, not a conversation turn.
    //
    // 日本語
    // これらがスキップ対象になっている理由: /branch はフォーク（親の履歴をすべて含む新しい JSONL ファイルの作成）
    // そのものが副作用であり、親セッションにも `/branch <name>` の記録を書くと、それがフォーク先の末尾に
    // ユーザー入力として紛れ込んでしまう。ユーザーに見えるのに意味の無いノイズになる。
    // /new, /resume, /delete, /clear も同じ理由で、結果は会話のターンではなく新しいセッション状態そのものだから記録しない。
    // 【補足】組み込みの /branch はチャット記録に一切書き込まないことを検証する。
    it('does not record /branch via the chat recorder', async () => {
      const branchCmd = createTestCommand({
        name: 'branch',
        action: vi.fn().mockResolvedValue({ type: 'dialog', dialog: 'branch' }),
      });
      const result = setupProcessorHook([branchCmd]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      const recorder = mockConfig.getChatRecordingService() as unknown as {
        recordSlashCommand: ReturnType<typeof vi.fn>;
      };
      recorder.recordSlashCommand.mockClear();

      await act(async () => {
        await result.current.handleSlashCommand('/branch my-branch');
      });

      expect(recorder.recordSlashCommand).not.toHaveBeenCalled();
    });

    // 【補足】組み込みの /advisor も記録対象外で、action は実行されるが記録はされないことを検証する。
    it('does not record /advisor via the chat recorder', async () => {
      const advisorCmd = createTestCommand({
        name: 'advisor',
        action: vi.fn().mockResolvedValue(undefined),
      });
      const result = setupProcessorHook([advisorCmd]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      const recorder = mockConfig.getChatRecordingService() as unknown as {
        recordSlashCommand: ReturnType<typeof vi.fn>;
      };
      recorder.recordSlashCommand.mockClear();

      await act(async () => {
        await result.current.handleSlashCommand('/advisor check my work');
      });

      expect(advisorCmd.action).toHaveBeenCalled();
      expect(recorder.recordSlashCommand).not.toHaveBeenCalled();
    });

    // 【補足】スキップ判定は組み込みコマンドだけに適用される。同名のユーザー定義（ファイル）コマンドは通常どおり
    // invocation と result の 2 回記録されることを検証する。
    it('records a user command shadowing the advisor name', async () => {
      const shadowCmd = createTestCommand(
        {
          name: 'advisor',
          action: vi.fn().mockResolvedValue(undefined),
        },
        CommandKind.FILE,
      );
      const result = setupProcessorHook([shadowCmd]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      const recorder = mockConfig.getChatRecordingService() as unknown as {
        recordSlashCommand: ReturnType<typeof vi.fn>;
      };
      recorder.recordSlashCommand.mockClear();

      await act(async () => {
        await result.current.handleSlashCommand('/advisor check my work');
      });

      expect(shadowCmd.action).toHaveBeenCalled();
      expect(recorder.recordSlashCommand).toHaveBeenCalledTimes(2);
    });

    // 【補足】対照実験（control）: スキップ対象でない普通のコマンドは記録されることを確認し、上のテストの前提を裏付ける。
    it('still records unrelated commands via the chat recorder (control)', async () => {
      const testCmd = createTestCommand({
        name: 'regular',
        action: vi.fn().mockResolvedValue(undefined),
      });
      const result = setupProcessorHook([testCmd]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      const recorder = mockConfig.getChatRecordingService() as unknown as {
        recordSlashCommand: ReturnType<typeof vi.fn>;
      };
      recorder.recordSlashCommand.mockClear();

      await act(async () => {
        await result.current.handleSlashCommand('/regular');
      });

      expect(recorder.recordSlashCommand).toHaveBeenCalled();
    });
  });

  // 【補足】`/skillA /skillB 本文` のように複数のスキルを連ねて呼ぶ「スタック呼び出し」を検証するグループ。
  // 各スキルの action が返す submit_prompt の本文を順に連結し、最後に残りのテキストを付けた 1 つの submit_prompt にまとめる。
  // 上限は 5 個で、超えた分は警告して無視する。
  describe('Stacked Skill Invocations', () => {
    // 【補足】`SKILL_BODY:<name>:<body>` という本文を返すスキルコマンドを作るヘルパー。結合結果の中身で、どのスキルの本文かを判別できる。
    const createSkillCommand = (name: string, body: string): SlashCommand =>
      createTestCommand(
        {
          name,
          description: `Skill ${name}`,
          action: vi.fn().mockResolvedValue({
            type: 'submit_prompt',
            content: [{ text: `SKILL_BODY:${name}:${body}` }],
          }),
        },
        CommandKind.SKILL,
      );

    // 【補足】スキルが 1 つだけなら連結処理ではなく通常の実行経路を通ることを検証する。
    it('dispatches a single skill through normal path (not stacked)', async () => {
      const skillA = createSkillCommand('feat-dev', 'feature workflow');
      const result = setupProcessorHook([skillA]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(1));

      let actionResult;
      await act(async () => {
        actionResult =
          await result.current.handleSlashCommand('/feat-dev build X');
      });

      // Normal dispatch: single skill action was called
      // 通常の実行: 単一のスキルの action が呼ばれた。
      expect(skillA.action).toHaveBeenCalled();
      expect(actionResult).toBeDefined();
    });

    // 【補足】2 つのスキル本文と残りのテキスト 'implement X' が 1 つの submit_prompt にまとめられることを検証する。
    it('combines two stacked skills into a single submit_prompt', async () => {
      const skillA = createSkillCommand('feat-dev', 'feature workflow');
      const skillB = createSkillCommand('e2e-testing', 'e2e workflow');
      const result = setupProcessorHook([skillA, skillB]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(2));

      let actionResult;
      await act(async () => {
        actionResult = await result.current.handleSlashCommand(
          '/feat-dev /e2e-testing implement X',
        );
      });

      expect(actionResult).toEqual({
        type: 'submit_prompt',
        content: expect.arrayContaining([
          { text: 'SKILL_BODY:feat-dev:feature workflow' },
          { text: 'SKILL_BODY:e2e-testing:e2e workflow' },
          { text: 'implement X' },
        ]),
      });
    });

    // 【補足】いずれかのスキルが refreshContextFilesOnWrite を指定していれば、結合後の結果にもそれが引き継がれることを検証する。
    it('preserves context-file refresh intent from stacked skills', async () => {
      const skillA: SlashCommand = createTestCommand(
        {
          name: 'remember-skill',
          description: 'Skill that writes project context',
          action: vi.fn().mockResolvedValue({
            type: 'submit_prompt',
            content: [{ text: 'SKILL_BODY:remember-skill' }],
            refreshContextFilesOnWrite: true,
          }),
        },
        CommandKind.SKILL,
      );
      const skillB = createSkillCommand('e2e-testing', 'e2e workflow');
      const result = setupProcessorHook([skillA, skillB]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(2));

      let actionResult;
      await act(async () => {
        actionResult = await result.current.handleSlashCommand(
          '/remember-skill /e2e-testing implement X',
        );
      });

      expect(actionResult).toEqual({
        type: 'submit_prompt',
        content: expect.arrayContaining([
          { text: 'SKILL_BODY:remember-skill' },
          { text: 'SKILL_BODY:e2e-testing:e2e workflow' },
          { text: 'implement X' },
        ]),
        refreshContextFilesOnWrite: true,
      });
    });

    // 【補足】連結された各スキルについて個別に使用記録が残ることを検証する。
    it('calls recordSkillInvocation for each stacked skill', async () => {
      const skillA = createSkillCommand('feat-dev', 'a');
      const skillB = createSkillCommand('bugfix', 'b');
      const result = setupProcessorHook([skillA, skillB]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(2));

      recordSkillInvocationMock.mockClear();
      await act(async () => {
        await result.current.handleSlashCommand('/feat-dev /bugfix fix login');
      });

      const recordedNames = recordSkillInvocationMock.mock.calls.map(
        (call: unknown[]) => (call[1] as { skillName: string }).skillName,
      );
      expect(recordedNames).toContain('feat-dev');
      expect(recordedNames).toContain('bugfix');
    });

    // 【補足】プロジェクトレベルの自動スキルが連結で使われた場合も、それぞれ自動スキル使用記録が残ることを検証する。
    it('records successful stacked project auto-skills as used', async () => {
      vi.spyOn(mockConfig, 'getProjectRoot').mockReturnValue('/test/project');
      const skillA = {
        ...createSkillCommand('feat-dev', 'a'),
        skillDetail: {
          name: 'feat-dev',
          level: 'project',
          filePath: '/test/project/.qwen/skills/auto-skill-feat-dev/SKILL.md',
        },
      };
      const skillB = {
        ...createSkillCommand('review', 'b'),
        skillDetail: {
          name: 'review',
          level: 'project',
          filePath: '/test/project/.qwen/skills/auto-skill-review/SKILL.md',
        },
      };
      const result = setupProcessorHook([skillA, skillB]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(2));

      recordAutoSkillUsageMock.mockClear();
      await act(async () => {
        await result.current.handleSlashCommand('/feat-dev /review do stuff');
      });

      expect(recordAutoSkillUsageMock).toHaveBeenCalledTimes(2);
      expect(recordAutoSkillUsageMock).toHaveBeenCalledWith('/test/project', {
        name: 'feat-dev',
        level: 'project',
        filePath: '/test/project/.qwen/skills/auto-skill-feat-dev/SKILL.md',
      });
      expect(recordAutoSkillUsageMock).toHaveBeenCalledWith('/test/project', {
        name: 'review',
        level: 'project',
        filePath: '/test/project/.qwen/skills/auto-skill-review/SKILL.md',
      });
    });

    // 【補足】スキル名以外の残りのテキストは、すべてのスキル本文の後ろ（配列の最後）に置かれることを検証する。
    it('appends remaining text after all skill bodies', async () => {
      const skillA = createSkillCommand('feat-dev', 'a');
      const skillB = createSkillCommand('review', 'b');
      const result = setupProcessorHook([skillA, skillB]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(2));

      let actionResult;
      await act(async () => {
        actionResult = await result.current.handleSlashCommand(
          '/feat-dev /review please review the auth module',
        );
      });

      const content = (actionResult as { content: Array<{ text: string }> })
        .content;
      const texts = content.map((c) => c.text);
      // Remaining text should be the last element
      // 残りのテキストは最後の要素になるはず。
      expect(texts[texts.length - 1]).toBe('please review the auth module');
    });

    // 【補足】6 個のスキルを連ねると上限（5 個）を超えるので、「最初の 5 個だけ」を使う旨の警告を出すことを検証する。
    it('shows a warning when stacked skills exceed the maximum', async () => {
      const skills = Array.from({ length: 6 }, (_, i) =>
        createSkillCommand(`skill-${i}`, `body-${i}`),
      );
      const result = setupProcessorHook(skills);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(6));

      await act(async () => {
        await result.current.handleSlashCommand(
          '/skill-0 /skill-1 /skill-2 /skill-3 /skill-4 /skill-5 do it',
        );
      });

      // Should have emitted a warning message
      // 警告メッセージが出ているはず。
      const warningCalls = mockAddItem.mock.calls.filter(
        (call: unknown[]) =>
          (call[0] as { type: number }).type === MessageType.WARNING,
      );
      expect(warningCalls.length).toBeGreaterThan(0);
      expect((warningCalls[0][0] as { text: string }).text).toContain(
        'Only the first 5',
      );
    });

    // 【補足】残りのテキストが無い場合は、スキル本文だけ（空テキストを追加しない）になることを検証する。
    it('handles stacked skills with no remaining text', async () => {
      const skillA = createSkillCommand('feat-dev', 'a');
      const skillB = createSkillCommand('e2e-testing', 'b');
      const result = setupProcessorHook([skillA, skillB]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(2));

      let actionResult;
      await act(async () => {
        actionResult = await result.current.handleSlashCommand(
          '/feat-dev /e2e-testing',
        );
      });

      const content = (actionResult as { content: Array<{ text: string }> })
        .content;
      const texts = content.map((c) => c.text);
      expect(texts).toContain('SKILL_BODY:feat-dev:a');
      expect(texts).toContain('SKILL_BODY:e2e-testing:b');
      // No remaining text appended
      // 残りのテキストは追加されていない。
      expect(texts).toHaveLength(2);
    });

    // 【補足】action を持たないスキルが混ざっていてもエラーにせず、単に本文に寄与しないだけであることを検証する。
    it('skips skill commands whose action is undefined', async () => {
      const skillA = createSkillCommand('feat-dev', 'a');
      const skillB = createTestCommand(
        {
          name: 'no-action-skill',
          description: 'Skill without action',
          kind: CommandKind.SKILL,
          action: undefined,
        },
        CommandKind.SKILL,
      );
      const skillC = createSkillCommand('review', 'c');
      const result = setupProcessorHook([skillA, skillB, skillC]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(3));

      let actionResult;
      await act(async () => {
        actionResult = await result.current.handleSlashCommand(
          '/feat-dev /no-action-skill /review do it',
        );
      });

      // All three skills should be in the result, but the one without action
      // simply doesn't contribute content
      //
      // 日本語
      // 3 つのスキルはすべて結果の対象になるが、action の無いものは単に内容を追加しない。
      const content = (actionResult as { content: Array<{ text: string }> })
        .content;
      const texts = content.map((c) => c.text);
      expect(texts).toContain('SKILL_BODY:feat-dev:a');
      expect(texts).toContain('SKILL_BODY:review:c');
    });

    // 【補足】submit_prompt 以外（ここではエラーメッセージ）を返したスキルは、メッセージを画面に表示するだけで、
    // 結合したプロンプト本文には含めないことを検証する。
    it('excludes non-submit_prompt results from combined content', async () => {
      const skillA = createSkillCommand('feat-dev', 'a');
      const skillB: SlashCommand = createTestCommand(
        {
          name: 'error-skill',
          description: 'Skill that returns error',
          action: vi.fn().mockResolvedValue({
            type: 'message',
            messageType: 'error',
            content: 'Something went wrong',
          }),
        },
        CommandKind.SKILL,
      );
      const skillC = createSkillCommand('review', 'c');
      const result = setupProcessorHook([skillA, skillB, skillC]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(3));

      let actionResult;
      await act(async () => {
        actionResult = await result.current.handleSlashCommand(
          '/feat-dev /error-skill /review do it',
        );
      });

      // Error message should be surfaced via addMessage
      // エラーメッセージは addMessage 経由で画面に表示されるはず。
      const errorCalls = mockAddItem.mock.calls.filter(
        (call: unknown[]) =>
          (call[0] as { type: number }).type === MessageType.ERROR,
      );
      expect(errorCalls.length).toBeGreaterThan(0);
      expect((errorCalls[0][0] as { text: string }).text).toContain(
        'Something went wrong',
      );

      // Combined content should only contain submit_prompt results
      // 結合した内容には submit_prompt の結果だけが含まれるはず。
      const content = (actionResult as { content: Array<{ text: string }> })
        .content;
      const texts = content.map((c) => c.text);
      expect(texts).toContain('SKILL_BODY:feat-dev:a');
      expect(texts).toContain('SKILL_BODY:review:c');
      expect(texts).not.toContain('Something went wrong');
    });

    // 【補足】submit_prompt を返さなかったスキルは success: false、返したスキルは success: true で記録されることを検証する。
    it('records telemetry success=false for non-submit_prompt skill results', async () => {
      const skillA = createSkillCommand('feat-dev', 'a');
      const skillB: SlashCommand = createTestCommand(
        {
          name: 'error-skill',
          description: 'Skill that returns error',
          action: vi.fn().mockResolvedValue({
            type: 'message',
            messageType: 'error',
            content: 'fail',
          }),
        },
        CommandKind.SKILL,
      );
      const result = setupProcessorHook([skillA, skillB]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(2));

      recordSkillInvocationMock.mockClear();
      await act(async () => {
        await result.current.handleSlashCommand('/feat-dev /error-skill do it');
      });

      const records = recordSkillInvocationMock.mock.calls.map(
        (call: unknown[]) => call[1] as { skillName: string; success: boolean },
      );
      const featRecord = records.find((r) => r.skillName === 'feat-dev');
      const errorRecord = records.find((r) => r.skillName === 'error-skill');
      expect(featRecord?.success).toBe(true);
      expect(errorRecord?.success).toBe(false);
    });

    // 【補足】最初に submit_prompt を返したスキルのモデル上書き指定（modelOverride）が、結合結果に引き継がれることを検証する。
    it('propagates modelOverride from first submit_prompt skill', async () => {
      const skillA: SlashCommand = createTestCommand(
        {
          name: 'feat-dev',
          description: 'Skill with model override',
          action: vi.fn().mockResolvedValue({
            type: 'submit_prompt',
            content: [{ text: 'SKILL_BODY:feat-dev' }],
            modelOverride: 'gemini-2.5-pro',
          }),
        },
        CommandKind.SKILL,
      );
      const skillB = createSkillCommand('review', 'b');
      const result = setupProcessorHook([skillA, skillB]);
      await waitFor(() => expect(result.current.slashCommands).toHaveLength(2));

      let actionResult;
      await act(async () => {
        actionResult = await result.current.handleSlashCommand(
          '/feat-dev /review do it',
        );
      });

      expect(actionResult).toEqual({
        type: 'submit_prompt',
        content: expect.anything(),
        modelOverride: 'gemini-2.5-pro',
      });
    });
  });
});
