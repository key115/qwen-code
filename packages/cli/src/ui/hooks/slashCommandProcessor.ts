/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 対話モード（Ink UI）でユーザーが入力した `/xxx`（および `?`）の
// スラッシュコマンドを解釈・実行する中心的な React フック useSlashCommandProcessor を定義する。
// 主な責務:
//   1. 各種ローダー（組み込み・バンドル済みスキル・スキル・保存済みワークフロー・ファイル定義・MCP プロンプト・mod）
//      から CommandService を構築し、利用可能なコマンド一覧を保持する（MCP 接続・スキル変更・IDE 状態変化で再構築）。
//   2. handleSlashCommand() で入力を解析し、コマンドの action を実行して結果（ダイアログを開く、メッセージ表示、
//      LLM へのプロンプト送信 submit_prompt、ツール実行 schedule_tool など）を呼び出し側へ返す。
//   3. 実行中コマンドのキャンセル（ESC）、確認ダイアログ、シェルコマンド承認、チャット記録・テレメトリ記録を扱う。
// 主な呼び出し元: packages/cli/src/ui/AppContainer.tsx（useSlashCommandProcessor(...) を呼び、
// 返された handleSlashCommand を packages/cli/src/ui/hooks/use-llm-stream.ts の送信処理に渡す）。
// Java でいえば「コマンドディスパッチャ + 状態を持つコントローラ」を React フックとして書いたもの。

import {
  useCallback,
  useMemo,
  useLayoutEffect,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';
import { type PartListUnion } from '@google/genai';
import process from 'node:process';
import type { UseHistoryManagerReturn } from './useHistoryManager.js';
import type { ArenaDialogType } from './useArenaCommand.js';
import { usePeerMessaging } from '../../peerMessaging/PeerMessagingContext.js';
import {
  type Logger,
  type Config,
  createDebugLogger,
  logSlashCommand,
  makeSlashCommandEvent,
  SlashCommandStatus,
  ToolConfirmationOutcome,
  IdeClient,
  type SessionListItem,
  addMCPStatusChangeListener,
  removeMCPStatusChangeListener,
  MCPServerStatus,
  recordSkillInvocation,
} from '@qwen-code/qwen-code-core';
import { useSessionStats } from '../contexts/SessionContext.js';
import type {
  Message,
  HistoryItemWithoutId,
  HistoryItemBtw,
  SlashCommandProcessorResult,
  HistoryItem,
  ConfirmationRequest,
  ShellConfirmationRequest,
} from '../types.js';
import { MessageType } from '../types.js';
import type { LoadedSettings } from '../../config/settings.js';
import {
  CommandKind,
  type CommandContext,
  type SlashCommand,
} from '../commands/types.js';
import type { RecentSlashCommand } from './useSlashCompletion.js';
import { CommandService } from '../../services/CommandService.js';
import { rewindCommand } from '../commands/rewindCommand.js';
import {
  getInteractiveModSession,
  isModRecoveryCommand,
} from '../../services/interactive-mod-session.js';
import { BuiltinCommandLoader } from '../../services/BuiltinCommandLoader.js';
import { BundledSkillLoader } from '../../services/BundledSkillLoader.js';
import { FileCommandLoader } from '../../services/FileCommandLoader.js';
import { SavedWorkflowLoader } from '../../services/saved-workflow-loader.js';
import { McpPromptLoader } from '../../services/McpPromptLoader.js';
import {
  recordAutoSkillCommandUsage,
  SkillCommandLoader,
} from '../../services/SkillCommandLoader.js';
import {
  parseSlashCommand,
  parseStackedSlashCommands,
  MAX_STACKED_SKILLS,
} from '../commands/commands.js';
import { AppEvent } from '../../utils/events.js';
import { t } from '../../i18n/index.js';
import { refreshExtensionContentRuntime } from '../../config/extension-runtime-reload.js';
import {
  EXTENSION_RELOAD_FAILED_REASON,
  ExtensionRefreshState,
} from '../../config/extension-refresh-state.js';
import {
  hasSlashCommandPathSeparator,
  isBtwCommand,
  isPrivateBuiltinSlashCommand,
  SLASH_COMMANDS_SKIP_RECORDING,
} from '../utils/commandUtils.js';
import { clearScreen } from '../../utils/stdioHelpers.js';
import {
  sanitizeTerminalText,
  stripUnsafeCharacters,
} from '../utils/textUtils.js';
import { isPickerOnlyModelInvocation } from '../commands/modelCommand.js';
import { quitCommand } from '../commands/quitCommand.js';
import { useSubscriptionCommandVisibility } from './use-subscription-command-visibility.js';
import {
  type ExtensionUpdateAction,
  type ExtensionUpdateStatus,
} from '../state/extensions.js';
import {
  appendUserPromptExpansionAdditionalContext,
  formatUserPromptExpansionBlockedMessage,
  serializeUserPromptExpansionPrompt,
} from '../../utils/userPromptExpansionHook.js';

type SerializableHistoryItem = Record<string, unknown>;
const debugLogger = createDebugLogger('SLASH_COMMAND_PROCESSOR');

// 【補足】UserPromptExpansion フック（スラッシュコマンドがプロンプトに展開されるときに発火するユーザー定義フック）が
// 有効かどうかを判定する。戻り値の型 `config is Config` は TypeScript の型ガード（type predicate）で、
// true を返した分岐では呼び出し側で config が null でない Config 型として扱える（Java には無い仕組み）。
function hasUserPromptExpansionHooks(config: Config | null): config is Config {
  return (
    !!config &&
    !config.getDisableAllHooks?.() &&
    (config.hasHooksForEvent?.('UserPromptExpansion') ?? false)
  );
}

// 【補足】チャット記録（ChatRecordingService）へ保存するため、履歴アイテムを JSON 化しやすい形にコピーする。
// Date 型の timestamp は ISO 文字列に変換する（記録データを Date を含まないプレーンな値にそろえるため【推測】）。
// 呼び出し元: 下の handleSlashCommand() の finally 節（recordSlashCommand の outputHistoryItems 作成時）。
function serializeHistoryItemForRecording(
  item: HistoryItemWithoutId,
): SerializableHistoryItem {
  const clone: SerializableHistoryItem = { ...item };
  if ('timestamp' in clone && clone['timestamp'] instanceof Date) {
    clone['timestamp'] = clone['timestamp'].toISOString();
  }
  return clone;
}

// 【補足】入力したコマンド行（例: `/help`）自体を履歴に表示しない組み込みコマンドの集合。
// サブコマンド無しのルートとして呼ばれたときは引数の有無に関係なく隠す（shouldHideSlashCommandInvocation 参照）。
// 主にダイアログを開くだけのコマンドなので、入力行を残すと履歴が散らかるため隠す【推測】。
// 下の BARE_SLASH_COMMANDS_HIDE_INVOCATION は「引数なし（bare）で呼ばれたときだけ」隠すコマンド
// （`model` だけは isPickerOnlyModelInvocation() でピッカーを開くだけの呼び出しかを判定する）。
const SLASH_COMMAND_ROOTS_HIDE_INVOCATION = new Set([
  'auth',
  'diff',
  'editor',
  'help',
  'settings',
  'status',
  'stats',
  'theme',
]);
const BARE_SLASH_COMMANDS_HIDE_INVOCATION = new Set([
  'effort',
  'model',
  'output-style',
  'statusline',
]);
// 【補足】拡張機能コンテンツ再読込を連続で繰り返す上限回数（変更が止まらない場合の無限ループ防止）。
const MAX_EXTENSION_CONTENT_REFRESH_PASSES = 5;
const QUIT_COMMAND_NAMES = [quitCommand.name, ...(quitCommand.altNames ?? [])];

function shouldHideSlashCommandInvocation(
  command: SlashCommand | undefined,
  canonicalPath: string[],
  args: string,
): boolean {
  if (command?.kind !== CommandKind.BUILT_IN) {
    return false;
  }

  // Bare-root match only: subcommands that produce output (e.g. `/status
  // paths`) keep their invocation like any other work-performing command.
  //
  // 日本語
  // ルートコマンド単体の場合のみ一致させる。出力を伴うサブコマンド（例: `/status paths`）は、
  // 他の実処理を行うコマンドと同様に入力行を履歴に残す。
  if (
    canonicalPath.length === 1 &&
    SLASH_COMMAND_ROOTS_HIDE_INVOCATION.has(canonicalPath[0] ?? '')
  ) {
    // NO_COLOR prevents the theme dialog from opening, so /theme prints
    // feedback instead and keeps its invocation like any work-performing
    // command.
    //
    // 日本語
    // 環境変数 NO_COLOR が設定されているとテーマダイアログは開かないため、/theme は代わりにメッセージを
    // 表示する。その場合は他の実処理コマンドと同様に入力行を残す。
    if (canonicalPath[0] === 'theme' && process.env['NO_COLOR']) {
      return false;
    }
    return true;
  }

  const path = canonicalPath.join(' ');
  if (BARE_SLASH_COMMANDS_HIDE_INVOCATION.has(path)) {
    if (path === 'model') {
      return isPickerOnlyModelInvocation(args);
    }
    return args.trim() === '';
  }

  return false;
}

// 【補足】スキル使用統計（recordSkillInvocation）に記録する名前を返す。スキル詳細があればその正式名を優先する。
function getSkillCommandName(command: SlashCommand): string {
  return command.skillDetail?.name ?? command.name;
}

// 【補足】コマンド実行結果に応じて UI 側（AppContainer.tsx）が行う操作の一覧。
// コマンドが `{ type: 'dialog', dialog: 'theme' }` などを返すと、handleSlashCommand がここの
// openThemeDialog() 等を呼んで対応するダイアログを開く。`?:` 付きのメンバーは省略可能（optional）。
export interface SlashCommandProcessorActions {
  openAuthDialog: () => void;
  openArenaDialog?: (type: Exclude<ArenaDialogType, null>) => void;
  openThemeDialog: () => void;
  openEditorDialog: () => void;
  openMemoryDialog: () => void;
  openSettingsDialog: () => void;
  openStatusLineDialog: () => void;
  openModelDialog: (options?: {
    fastModelMode?: boolean;
    advisorModelMode?: boolean;
    voiceModelMode?: boolean;
    visionModelMode?: boolean;
    compactionModelMode?: boolean;
    imageModelMode?: boolean;
    persistScope?: 'workspace' | 'user';
  }) => void;
  openTrustDialog: () => void;
  openPermissionsDialog: () => void;
  openApprovalModeDialog: () => void;
  openEffortDialog: () => void;
  openOutputStyleDialog: () => void;
  openResumeDialog: (matchedSessions?: SessionListItem[]) => void;
  handleResume: (sessionId: string) => Promise<void>;
  handleBranch: (name?: string) => Promise<void>;
  openDeleteDialog: () => void;
  quit: (messages: HistoryItem[]) => void;
  setDebugMessage: (message: string) => void;
  dispatchExtensionStateUpdate: (action: ExtensionUpdateAction) => void;
  addConfirmUpdateExtensionRequest: (request: ConfirmationRequest) => void;
  openSubagentCreateDialog: () => void;
  openAgentsManagerDialog: () => void;
  openSkillsManagerDialog: () => void;
  openExtensionsManagerDialog: () => void;
  openMcpDialog: () => void;
  openHooksDialog: () => void;
  openStatsDialog: () => void;
  openRewindSelector: (origin?: 'slash-command') => void;
  openDiffDialog: () => void;
  openHelpDialog: () => void;
  clearPendingState: () => void;
}

/**
 * Hook to define and process slash commands (e.g., /help, /clear).
 *
 * 日本語
 * /help や /clear などのスラッシュコマンドを定義して処理するフック。
 *
 * 【補足】主な引数:
 * - config: コア設定（初期化前は null）。addItem/clearItems/loadHistory/updateItem: 履歴管理（useHistoryManager）。
 * - setIsProcessing: 処理中インジケーターの切替。isIdleRef: セッションがアイドルかどうかを示す ref。
 * - actions: ダイアログを開くなどの UI 操作群（SlashCommandProcessorActions）。
 * - extensionRefreshState: 拡張機能の再読込状態。省略時はフック内で独自に生成したものを使う。
 * 戻り値は handleSlashCommand（実行関数）、slashCommands（利用可能コマンド一覧）、確認ダイアログ状態など。
 */
export const useSlashCommandProcessor = (
  config: Config | null,
  settings: LoadedSettings,
  history: HistoryItem[],
  addItem: UseHistoryManagerReturn['addItem'],
  clearItems: UseHistoryManagerReturn['clearItems'],
  loadHistory: UseHistoryManagerReturn['loadHistory'],
  refreshStatic: () => void,
  toggleVimEnabled: () => Promise<boolean>,
  setIsProcessing: (isProcessing: boolean) => void,
  isIdleRef: MutableRefObject<boolean>,
  setMemoryFileCount: (count: number) => void,
  actions: SlashCommandProcessorActions,
  extensionsUpdateState: Map<string, ExtensionUpdateStatus>,
  isConfigInitialized: boolean,
  logger: Logger | null,
  updateItem: UseHistoryManagerReturn['updateItem'],
  setSessionName?: (name: string | null) => void,
  extensionRefreshState?: ExtensionRefreshState,
) => {
  // 【補足】extensionRefreshState が渡されなかった場合用の代替インスタンスを、初回レンダー時に一度だけ生成して
  // ref に保持する（useRef はレンダーをまたいで同じ値を保持する。毎回 new すると状態が失われるため）。
  const fallbackExtensionRefreshStateRef = useRef<ExtensionRefreshState | null>(
    null,
  );
  if (!fallbackExtensionRefreshStateRef.current) {
    fallbackExtensionRefreshStateRef.current = new ExtensionRefreshState();
  }
  const activeExtensionRefreshState =
    extensionRefreshState ?? fallbackExtensionRefreshStateRef.current;

  // Null unless cross-session messaging is enabled and bound; `/peers`
  // reads that as "the feature is off" rather than as an error.
  // セッション間メッセージングが有効かつ接続済みでない限り null。`/peers` はこれをエラーではなく
  // 「機能がオフ」と解釈する。
  const peerMessaging = usePeerMessaging();

  // Ref avoids adding `history` to the commandContext useMemo deps,
  // which would cause a full context rebuild on every history append.
  // ref を使うことで `history` を commandContext の useMemo 依存配列に入れずに済む。入れると履歴が
  // 追加されるたびにコンテキスト全体が再構築されてしまう。
  // 【補足】useLayoutEffect は描画確定前に同期的に実行されるので、次のイベント処理時には ref が最新になっている。
  const historyRef = useRef(history);
  useLayoutEffect(() => {
    historyRef.current = history;
  }, [history]);

  const { stats: sessionStats, startNewSession } = useSessionStats();
  const [commands, setCommands] = useState<readonly SlashCommand[]>([]);
  const availableCommands = useSubscriptionCommandVisibility(commands, config);
  const [recentCommands, setRecentCommands] = useState<
    ReadonlyMap<string, RecentSlashCommand>
  >(new Map());
  // 【補足】reloadTrigger はコマンド再読込の世代番号。値が増えると下のローダー useEffect が再実行され、
  // CommandService が作り直される。commandReloadResolversRef は reloadCommands() が返した Promise の
  // resolve 関数を世代番号付きで保持し、その世代以降の読込完了時に解決する（resolveCommandReloads）。
  const [reloadTrigger, setReloadTrigger] = useState(0);
  const commandReloadResolversRef = useRef<
    Array<{ trigger: number; resolve: () => void }>
  >([]);
  const extensionContentRefreshTimerRef = useRef<ReturnType<
    typeof setTimeout
  > | null>(null);
  const extensionContentRefreshRunningRef = useRef(false);
  const extensionContentRefreshPendingRef = useRef(false);
  const mountedRef = useRef(true);
  // 【補足】extensionContentRefresh* の ref 群は、拡張機能コンテンツ再読込のデバウンス用タイマー・実行中フラグ・
  // 実行中に追加変更が来たことを示す保留フラグ。mountedRef はアンマウント後にメッセージ追加しないための判定用。

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const resolveCommandReloads = useCallback((completedTrigger: number) => {
    if (commandReloadResolversRef.current.length === 0) {
      return;
    }

    const remaining: Array<{ trigger: number; resolve: () => void }> = [];
    for (const request of commandReloadResolversRef.current) {
      if (request.trigger <= completedTrigger) {
        request.resolve();
      } else {
        remaining.push(request);
      }
    }
    commandReloadResolversRef.current = remaining;
  }, []);

  // 【補足】コマンド一覧を再構築させ、再構築が完了したら解決する Promise を返す。
  // setReloadTrigger の更新関数内で次の世代番号を確定させ、その番号と resolve を登録する。
  // 呼び出し元の例: スキル管理ダイアログ、MCP 接続完了・IDE 状態変化のリスナー、refreshExtensionContentRuntime()。
  const reloadCommands = useCallback((): Promise<void> => {
    if (!config) {
      return Promise.resolve();
    }

    return new Promise((resolve) => {
      setReloadTrigger((v) => {
        const nextTrigger = v + 1;
        commandReloadResolversRef.current.push({
          trigger: nextTrigger,
          resolve,
        });
        return nextTrigger;
      });
    });
  }, [config]);

  const clearPendingExtensionContentRefresh = useCallback(() => {
    if (!extensionContentRefreshTimerRef.current) {
      return;
    }
    clearTimeout(extensionContentRefreshTimerRef.current);
    extensionContentRefreshTimerRef.current = null;
  }, []);

  const showExtensionContentRefreshError = useCallback(
    (error: unknown) => {
      if (!mountedRef.current) {
        return;
      }
      addItem(
        {
          type: MessageType.ERROR,
          text:
            error instanceof Error
              ? t(
                  'Failed to refresh extension content: {{message}}. Run /reload-plugins to apply updates.',
                  { message: error.message },
                )
              : t(
                  'Failed to refresh extension content. Run /reload-plugins to apply updates.',
                ),
        },
        Date.now(),
      );
    },
    [addItem],
  );

  // 【補足】拡張機能のコンテンツ（コマンド・スキル等）がディスク上で変わったときの再読込処理。
  // 1. 既に実行中なら「保留」フラグを立てて終了（実行中のループがもう一周する）。
  // 2. do-while で、実行中に新たな変更が来ている限り繰り返す（上限 MAX_EXTENSION_CONTENT_REFRESH_PASSES 回）。
  // 3. 拡張機能本体の再読込中、または拡張機能自体の再読込（/reload-plugins）が必要な状態ならここでは何もしない。
  // 4. 失敗時はエラーメッセージを表示し、/reload-plugins の実行を促す。
  const runExtensionContentRefresh = useCallback(async () => {
    if (!config) {
      return;
    }
    if (extensionContentRefreshRunningRef.current) {
      extensionContentRefreshPendingRef.current = true;
      return;
    }
    extensionContentRefreshRunningRef.current = true;
    let refreshPasses = 0;
    try {
      do {
        if (refreshPasses >= MAX_EXTENSION_CONTENT_REFRESH_PASSES) {
          extensionContentRefreshPendingRef.current = false;
          showExtensionContentRefreshError(
            new Error('too many extension content changes are still pending'),
          );
          return;
        }
        refreshPasses++;
        extensionContentRefreshPendingRef.current = false;
        if (activeExtensionRefreshState.isReloadInProgress()) {
          return;
        }
        if (activeExtensionRefreshState.needsExtensionRefresh()) {
          return;
        }
        await refreshExtensionContentRuntime({
          config,
          reloadCommands,
        });
      } while (extensionContentRefreshPendingRef.current);
    } catch (error: unknown) {
      extensionContentRefreshPendingRef.current = false;
      showExtensionContentRefreshError(error);
    } finally {
      extensionContentRefreshRunningRef.current = false;
    }
  }, [
    activeExtensionRefreshState,
    config,
    reloadCommands,
    showExtensionContentRefreshError,
  ]);
  const [shellConfirmationRequest, setShellConfirmationRequest] =
    useState<null | {
      commands: string[];
      onConfirm: (
        outcome: ToolConfirmationOutcome,
        approvedCommands?: string[],
      ) => void;
    }>(null);
  const [confirmationRequest, setConfirmationRequest] =
    useState<ConfirmationRequest | null>(null);

  // 【補足】shellConfirmationRequest / confirmationRequest は表示中の確認ダイアログ（シェルコマンド承認・
  // 一般的な Yes/No 確認）の状態。UI 側はこれが非 null のときダイアログを描画する。
  // sessionShellAllowlist は「このセッション中は常に許可」されたシェルコマンドの集合（権限管理）。
  const [sessionShellAllowlist, setSessionShellAllowlist] = useState(
    new Set<string>(),
  );
  const [pendingItem, setPendingItem] = useState<HistoryItemWithoutId | null>(
    null,
  );

  // 【補足】btw は `/btw`（メイン会話を止めずに横で質問する機能）の表示アイテムと、その LLM 呼び出しを中断する
  // AbortController（中断シグナルの発行元）。cancelBtw() で中断して表示を消す。
  const [btwItem, setBtwItem] = useState<HistoryItemBtw | null>(null);
  const btwAbortControllerRef = useRef<AbortController | null>(null);

  const cancelBtw = useCallback(() => {
    btwAbortControllerRef.current?.abort();
    btwAbortControllerRef.current = null;
    setBtwItem(null);
  }, []);

  // 【補足】現在実行中のスラッシュコマンドの状態。
  // - controller: ESC などでコマンドを中断するための AbortController。
  // - canCancel: false ならキャンセル不可（コミット処理中など）。
  // - committing: beginCommit() でセッション切替などの確定処理に入ったことを示す。
  // ref と state（commandCancellationBlocked）を両方持つのは、ref は即時参照用、state は UI の再描画用のため。
  const activeCommandRef = useRef<{
    controller: AbortController;
    canCancel: boolean;
    committing: boolean;
  } | null>(null);
  const [commandCancellationBlocked, setCommandCancellationBlocked] =
    useState(false);

  const isCommandCancellationBlocked = useCallback(
    () => activeCommandRef.current?.canCancel === false,
    [],
  );
  const isCommandCommitting = useCallback(
    () => activeCommandRef.current?.committing === true,
    [],
  );

  // 【補足】ESC 押下などで実行中コマンドを中断する。キャンセル可能かつ未中断の場合のみ abort し、
  // 「Command cancelled.」を表示して true を返す。AppContainer.tsx のキー入力処理（ESC 時）から呼ばれる。
  const cancelSlashCommand = useCallback(() => {
    const active = activeCommandRef.current;
    if (!active?.canCancel || active.controller.signal.aborted) {
      return false;
    }
    active.controller.abort();
    addItem(
      {
        type: MessageType.INFO,
        text: 'Command cancelled.',
      },
      Date.now(),
    );
    setIsProcessing(false);
    return true;
  }, [addItem, setIsProcessing]);

  const pendingHistoryItems = useMemo(() => {
    const items: HistoryItemWithoutId[] = [];
    if (pendingItem != null) {
      items.push(pendingItem);
    }
    return items;
  }, [pendingItem]);

  const addMessage = useCallback(
    (message: Message) => {
      // Convert Message to HistoryItemWithoutId
      // Message を HistoryItemWithoutId（ID 未採番の履歴アイテム）に変換する。
      // 【補足】Message はユニオン型（判別共用体）で、type の値ごとに持つフィールドが異なる。
      // if 文で type を判定すると TypeScript が型を絞り込み（narrowing）、各分岐で固有フィールドにアクセスできる。
      let historyItemContent: HistoryItemWithoutId;
      if (message.type === MessageType.ABOUT) {
        historyItemContent = {
          type: 'about',
          systemInfo: message.systemInfo,
        };
      } else if (message.type === MessageType.HELP) {
        historyItemContent = {
          type: 'help',
          timestamp: message.timestamp,
        };
      } else if (message.type === MessageType.STATS) {
        historyItemContent = {
          type: 'stats',
          duration: message.duration,
        };
      } else if (message.type === MessageType.MODEL_STATS) {
        historyItemContent = {
          type: 'model_stats',
        };
      } else if (message.type === MessageType.TOOL_STATS) {
        historyItemContent = {
          type: 'tool_stats',
        };
      } else if (message.type === MessageType.SKILL_STATS) {
        historyItemContent = {
          type: 'skill_stats',
        };
      } else if (message.type === MessageType.QUIT) {
        historyItemContent = {
          type: 'quit',
          duration: message.duration,
        };
      } else if (message.type === MessageType.COMPRESSION) {
        historyItemContent = {
          type: 'compression',
          compression: message.compression,
        };
      } else if (message.type === MessageType.SUMMARY) {
        historyItemContent = {
          type: 'summary',
          summary: message.summary,
        };
      } else if (message.type === MessageType.INSIGHT_PROGRESS) {
        historyItemContent = {
          type: 'insight_progress',
          progress: message.progress,
        };
      } else {
        historyItemContent = {
          type: message.type,
          text: message.content,
        };
      }
      addItem(historyItemContent, message.timestamp.getTime());
    },
    [addItem],
  );
  // 【補足】各コマンドの action(context, args) に渡す共通コンテキスト（CommandContext）。
  // services（設定・ロガー等）、ui（履歴操作・画面クリア・ダイアログ関連）、session（統計・許可リスト）をまとめる。
  // `get history()` はゲッターで、参照されるたびに historyRef の最新値を返す（useMemo を作り直さずに最新履歴を見せる工夫）。
  // 実行時には handleSlashCommand 内でこれを拡張した fullCommandContext が作られる。
  const commandContext = useMemo(
    (): CommandContext => ({
      services: {
        config,
        settings,
        logger,
        extensionRefreshState: activeExtensionRefreshState,
        peerMessaging,
      },
      ui: {
        get history() {
          return historyRef.current;
        },
        addItem,
        clear: (sessionId) => {
          cancelBtw();
          actions.clearPendingState();
          clearItems(sessionId);
          clearScreen();
          refreshStatic();
          setSessionName?.(null);
        },
        clearPendingState: actions.clearPendingState,
        loadHistory: (history) => loadHistory(history),
        refreshStatic,
        setDebugMessage: actions.setDebugMessage,
        pendingItem,
        setPendingItem,
        btwItem,
        setBtwItem,
        cancelBtw,
        btwAbortControllerRef,
        isIdleRef,
        toggleVimEnabled,
        setMemoryFileCount,
        reloadCommands,
        setSessionName: setSessionName ?? (() => {}),
        extensionsUpdateState,
        dispatchExtensionStateUpdate: actions.dispatchExtensionStateUpdate,
        addConfirmUpdateExtensionRequest:
          actions.addConfirmUpdateExtensionRequest,
      },
      session: {
        stats: sessionStats,
        sessionShellAllowlist,
        startNewSession,
      },
      executionMode: 'interactive' as const,
    }),
    [
      config,
      settings,
      logger,
      loadHistory,
      addItem,
      clearItems,
      refreshStatic,
      sessionStats,
      startNewSession,
      actions,
      pendingItem,
      setPendingItem,
      btwItem,
      setBtwItem,
      cancelBtw,
      toggleVimEnabled,
      sessionShellAllowlist,
      setMemoryFileCount,
      reloadCommands,
      setSessionName,
      extensionsUpdateState,
      isIdleRef,
      activeExtensionRefreshState,
      peerMessaging,
    ],
  );

  // 【補足】IDE 連携（IdeClient）の接続状態が変わったらコマンド一覧を再構築する（IDE 依存のコマンドの表示切替のため【推測】）。
  // シェル実行サンドボックスが有効な場合は登録しない。IdeClient.getInstance() は非同期なので即時実行の async 関数で包んでいる。
  useEffect(() => {
    if (!config || config.getShellExecutionSandbox?.()) {
      return;
    }

    const listener = () => {
      reloadCommands();
    };

    (async () => {
      const ideClient = await IdeClient.getInstance();
      ideClient.addStatusChangeListener(listener);
    })();

    return () => {
      (async () => {
        const ideClient = await IdeClient.getInstance();
        ideClient.removeStatusChangeListener(listener);
      })();
    };
  }, [config, reloadCommands]);

  // MCP discovery is progressive: it runs in the background after the UI is
  // already interactive, so a server's prompts (prompts/list) are not in the
  // registry when the command loaders first run. Without this, an MCP prompt
  // never surfaces as a `/<prompt>` command until some unrelated reload (IDE
  // status / skill change) happens to fire — the `/mcp` dialog shows the
  // prompt count while the slash menu stays empty. Rebuild the command tree
  // when a server finishes connecting; debounce so a burst of servers
  // connecting at startup triggers a single rebuild.
  //
  // 日本語
  // MCP のディスカバリーは段階的に行われる。UI が操作可能になった後にバックグラウンドで実行されるため、
  // コマンドローダーが最初に動いた時点では、サーバーのプロンプト（prompts/list）はまだレジストリに無い。
  // これが無いと、MCP プロンプトは無関係な再読込（IDE 状態やスキル変更）がたまたま起きるまで `/<prompt>`
  // コマンドとして現れない（`/mcp` ダイアログにはプロンプト数が表示されるのにスラッシュメニューは空のまま）。
  // サーバーの接続完了時にコマンドツリーを再構築する。起動時に多数のサーバーが一斉に接続しても再構築が
  // 1 回で済むようデバウンス（debounce、250ms）する。
  useEffect(() => {
    if (!config) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const listener = (
      _serverName: string,
      status: MCPServerStatus | undefined,
    ) => {
      if (status !== MCPServerStatus.CONNECTED) {
        return;
      }
      if (timer) {
        clearTimeout(timer);
      }
      timer = setTimeout(() => {
        timer = null;
        reloadCommands();
      }, 250);
    };
    addMCPStatusChangeListener(listener);
    return () => {
      removeMCPStatusChangeListener(listener);
      if (timer) {
        clearTimeout(timer);
      }
    };
  }, [config, reloadCommands]);

  // SkillManager rebuilds its own cache when skills change on disk. The
  // slash-command list is a separate consumer: SkillCommandLoader reads
  // `listSkills()` once during CommandService.create(), so without this
  // bridge a newly added SKILL.md never produces a `/<skill-name>` entry
  // until restart. Bumping reloadTrigger re-runs the loader effect below
  // and CommandService picks up the fresh skill list.
  //
  // 日本語
  // SkillManager はディスク上のスキルが変わると自身のキャッシュを再構築する。スラッシュコマンド一覧は別の利用者で、
  // SkillCommandLoader は CommandService.create() の中で `listSkills()` を一度読むだけなので、この橋渡しが
  // 無いと新しく追加した SKILL.md は再起動するまで `/<skill-name>` として現れない。reloadTrigger を増やすと
  // 下のローダー useEffect が再実行され、CommandService が最新のスキル一覧を取り込む。
  // 【補足】addChangeListener() は登録解除関数を返すので、それをそのまま useEffect のクリーンアップとして返している。
  useEffect(() => {
    if (!isConfigInitialized) {
      return;
    }
    const skillManager = config?.getSkillManager();
    if (!skillManager) {
      return;
    }
    return skillManager.addChangeListener(() => {
      // The `/skills` dialog calls `reloadCommands()` itself BEFORE it
      // calls `notifyConfigChanged()`, so a listener-driven second reload
      // would be a wasted CommandService rebuild on every save. Honor the
      // one-shot suppression signal — disk-driven changes (no
      // dialog-orchestrated reload) leave the flag false and reload
      // normally.
      //
      // 日本語
      // `/skills` ダイアログは `notifyConfigChanged()` を呼ぶ前に自分で `reloadCommands()` を呼ぶため、
      // リスナー経由で 2 回目の再読込をすると保存のたびに CommandService を無駄に作り直すことになる。
      // 1 回限りの抑止シグナルを尊重する。ディスク起因の変更（ダイアログ主導の再読込が無い場合）は
      // フラグが false のままなので通常どおり再読込する。
      if (skillManager.consumeSlashReloadSuppression()) {
        return;
      }
      reloadCommands();
    });
  }, [config, isConfigInitialized, reloadCommands]);

  // 【補足】拡張機能の再読込が必要になった（ディスク上で変更された、または再読込に失敗した）ことを通知する
  // イベントを購読し、/reload-plugins の実行を促すメッセージを表示する。
  useEffect(() => {
    const listener = (reason?: unknown) => {
      clearPendingExtensionContentRefresh();
      addItem(
        {
          type: MessageType.INFO,
          text:
            reason === EXTENSION_RELOAD_FAILED_REASON
              ? t(
                  'Extension reload did not complete. Run /reload-plugins to try again.',
                )
              : t(
                  'Extensions changed on disk. Run /reload-plugins to apply updates.',
                ),
        },
        Date.now(),
      );
    };
    activeExtensionRefreshState.on(AppEvent.ExtensionRefreshNeeded, listener);
    return () => {
      activeExtensionRefreshState.off(
        AppEvent.ExtensionRefreshNeeded,
        listener,
      );
    };
  }, [
    activeExtensionRefreshState,
    addItem,
    clearPendingExtensionContentRefresh,
  ]);

  // 【補足】拡張機能全体の再読込が始まった/終わったら、保留中のコンテンツ再読込タイマーを破棄する
  // （全体再読込がコンテンツも含めて更新するので二重実行を避ける）【推測】。
  useEffect(() => {
    activeExtensionRefreshState.on(
      AppEvent.ExtensionsReloadStarted,
      clearPendingExtensionContentRefresh,
    );
    activeExtensionRefreshState.on(
      AppEvent.ExtensionsReloaded,
      clearPendingExtensionContentRefresh,
    );
    return () => {
      activeExtensionRefreshState.off(
        AppEvent.ExtensionsReloadStarted,
        clearPendingExtensionContentRefresh,
      );
      activeExtensionRefreshState.off(
        AppEvent.ExtensionsReloaded,
        clearPendingExtensionContentRefresh,
      );
    };
  }, [activeExtensionRefreshState, clearPendingExtensionContentRefresh]);

  // 【補足】拡張機能のコンテンツ変更イベントを 250ms デバウンスして runExtensionContentRefresh() を実行する。
  useEffect(() => {
    if (!config) {
      return;
    }
    const listener = () => {
      clearPendingExtensionContentRefresh();
      extensionContentRefreshTimerRef.current = setTimeout(() => {
        extensionContentRefreshTimerRef.current = null;
        void runExtensionContentRefresh();
      }, 250);
    };
    activeExtensionRefreshState.on(AppEvent.ExtensionContentChanged, listener);
    return () => {
      activeExtensionRefreshState.off(
        AppEvent.ExtensionContentChanged,
        listener,
      );
      clearPendingExtensionContentRefresh();
      extensionContentRefreshPendingRef.current = false;
    };
  }, [
    clearPendingExtensionContentRefresh,
    config,
    activeExtensionRefreshState,
    runExtensionContentRefresh,
  ]);

  // 【補足】コマンド一覧の構築（本フックの中核の 1 つ）。config・reloadTrigger・設定の変更ごとに再実行される。
  // 1. 各ローダーを並べて CommandService.create() で統合する（同名衝突の解決や無効化コマンドの除外は CommandService 側）。
  // 2. LLM が自律的に呼べる（model-invocable）コマンドの一覧取得関数と実行関数を Config に登録する
  //    （コア側の SkillTool がこれを使って MCP プロンプト等を実行する）。
  // 3. 対話モード用のコマンドを state に保存する。
  // AbortController は「古い実行の結果で新しい結果を上書きしない」ための世代管理として使っている。
  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      try {
        const mods = getInteractiveModSession(config);
        const loaders = [
          new McpPromptLoader(config),
          new BuiltinCommandLoader(config),
          new BundledSkillLoader(config),
          new SkillCommandLoader(config),
          new SavedWorkflowLoader(config),
          new FileCommandLoader(config),
          ...(mods ? [mods] : []),
        ];
        const disabled = config?.getDisabledSlashCommands() ?? [];
        const commandService = await CommandService.create(
          loaders,
          controller.signal,
          disabled.length > 0 ? new Set(disabled) : undefined,
        );
        // Avoid overwriting newer results from a subsequent effect run
        // 後続の effect 実行による新しい結果を上書きしないようにする。
        if (controller.signal.aborted) {
          return;
        }
        // Register model-invocable commands provider so the startup snapshot
        // and per-turn drain include bundled skills, file commands, and MCP
        // prompts in the <available_skills> listing.
        //
        // 日本語
        // モデルが呼び出せるコマンドのプロバイダーを登録し、起動時スナップショットとターンごとの差分反映（drain）で
        // <available_skills> 一覧にバンドル済みスキル・ファイル定義コマンド・MCP プロンプトが含まれるようにする。
        // 【補足】<available_skills> はシステムプロンプト等で LLM に提示されるスキル一覧（プロンプト生成に影響）。
        if (config) {
          config.setModelInvocableCommandsProvider(() =>
            commandService.getModelInvocableCommands().map((cmd) => ({
              name: cmd.name,
              description: cmd.modelDescription ?? cmd.description,
            })),
          );
          // Register executor so SkillTool can actually invoke model-invocable
          // commands (e.g. MCP prompts) that are not file-based skills.
          // 実行関数（executor）を登録し、ファイルベースのスキルではないモデル呼び出し可能コマンド
          // （例: MCP プロンプト）を SkillTool が実際に実行できるようにする。
          // 【補足】戻り値は LLM に渡す展開済みプロンプト文字列、フックによるブロック時や中断時は { error }、対象外なら null。
          config.setModelInvocableCommandsExecutor(
            async (name: string, args: string = '') => {
              const commands = commandService.getModelInvocableCommands();
              const cmd = commands.find((c) => c.name === name);
              if (!cmd?.action) return null;
              // Build a minimal context; submit_prompt actions only need
              // invocation + services.config, not UI state.
              // 最小限のコンテキストを作る。submit_prompt を返す action に必要なのは invocation と
              // services.config だけで、UI 状態は不要。
              // 【補足】`as unknown as ...` は型チェックを意図的に迂回する二段キャスト（Java の強制キャストに近い）。
              const minimalContext = {
                executionMode: 'non_interactive' as const,
                invocation: {
                  raw: args ? `/${name} ${args}` : `/${name}`,
                  name,
                  args,
                },
                services: { config, settings, logger: null },
              } as unknown as Parameters<typeof cmd.action>[0];
              const result = await cmd.action(minimalContext, args);
              if (!result || result.type !== 'submit_prompt') return null;
              // 【補足】UserPromptExpansion フックを発火し、フックがブロックした場合はエラーを返す。
              // フックが追加コンテキストを返したらプロンプト末尾に付け足す。最後に PartListUnion を文字列へ平坦化する。
              const output = hasUserPromptExpansionHooks(config)
                ? await config
                    .getHookSystem()
                    ?.fireUserPromptExpansionEvent(
                      name,
                      args,
                      serializeUserPromptExpansionPrompt(result.content),
                      controller.signal,
                    )
                : undefined;
              if (controller.signal.aborted) {
                return { error: 'Skill execution cancelled by user.' };
              }
              if (output) {
                const blockingError = output.getBlockingError();
                if (blockingError.blocked || output.shouldStopExecution()) {
                  return {
                    error: formatUserPromptExpansionBlockedMessage(
                      blockingError.reason || output.getEffectiveReason(),
                    ),
                  };
                }
              }
              const content = appendUserPromptExpansionAdditionalContext(
                result.content,
                output?.getAdditionalContext(),
              );
              if (typeof content === 'string') return content;
              if (Array.isArray(content)) {
                return content
                  .map((p) =>
                    typeof p === 'string'
                      ? p
                      : ((p as { text?: string }).text ?? ''),
                  )
                  .join('');
              }
              return null;
            },
          );
        }
        // 【補足】対話モードで使えるコマンドだけを保存する。実際の表示はさらに
        // useSubscriptionCommandVisibility()（契約状態による表示制御）を通した availableCommands になる。
        setCommands(commandService.getCommandsForMode('interactive'));
      } catch (error) {
        debugLogger.error('Failed to load slash commands:', error);
      } finally {
        // 【補足】中断されていない（＝最新の）読込完了時のみ、この世代までの reloadCommands() の Promise を解決する。
        if (!controller.signal.aborted) {
          resolveCommandReloads(reloadTrigger);
        }
      }
    };

    load();

    return () => {
      controller.abort();
    };
  }, [
    config,
    reloadTrigger,
    isConfigInitialized,
    settings,
    resolveCommandReloads,
  ]);

  // 【補足】スラッシュコマンド実行の本体。use-llm-stream.ts の送信処理などから、入力文字列ごとに呼ばれる。
  // 戻り値:
  //   - false: スラッシュコマンドではない（呼び出し側は通常のプロンプトとして LLM に送る）。
  //   - { type: 'handled' }: ここで処理が完結した（LLM には送らない）。
  //   - { type: 'submit_prompt', content, ... }: コマンドが生成したプロンプトを LLM に送ってほしい。
  //   - { type: 'schedule_tool', ... }: 指定ツールを実行してほしい。
  // 大まかな流れ:
  //   1. 文字列判定・パース（parseSlashCommand）→ 見つからなければ quit コマンドだけは代替で解決。
  //   2. AbortController を作って実行中コマンドとして登録し、必要なら入力行を履歴に追加。
  //   3. 複数スキルの連結呼び出し（例: /a /b 本文）なら結合した submit_prompt を返す。
  //   4. 通常は command.action() を中断シグナルと競争（Promise.race）させて実行し、結果の type ごとに分岐。
  //   5. finally でチャット記録・テレメトリ送信・実行中状態の解除を行う。
  const handleSlashCommand = useCallback(
    async (
      rawQuery: PartListUnion,
      oneTimeShellAllowlist?: Set<string>,
      overwriteConfirmed?: boolean,
      existingInvocationItemId?: number,
      // Identity shared by the invocation item and submitted prompt.
      // 入力行の履歴アイテムと送信プロンプトで共有される識別子。
      // 【補足】oneTimeShellAllowlist: 承認ダイアログで今回だけ許可されたシェルコマンド。
      // overwriteConfirmed: confirm_action で確認済みとして再実行する場合 true。
      // existingInvocationItemId: 再帰呼び出し時に既に追加済みの入力行アイテム ID を引き継ぐ。
      // isCurrentSubmission / submissionSignal: 呼び出し元の送信（submission）がまだ有効か、中断されたかを伝える。
      invocationPromptId?: string,
      isCurrentSubmission?: () => boolean,
      submissionSignal?: AbortSignal,
    ): Promise<SlashCommandProcessorResult | false> => {
      // 【補足】PartListUnion（文字列または Part 配列）のうち、文字列以外（画像付き入力など）はコマンド扱いしない。
      // また `/` か `?` で始まらない入力、`/path/to/file` のようなパス区切りを含む入力もコマンドではない。
      if (typeof rawQuery !== 'string') {
        return false;
      }

      const trimmed = rawQuery.trim();
      if (!trimmed.startsWith('/') && !trimmed.startsWith('?')) {
        return false;
      }
      if (trimmed.startsWith('/') && hasSlashCommandPathSeparator(trimmed)) {
        return false;
      }

      // 【補足】別コマンドが確定処理中、または送信自体が既に中断されていれば何もせず処理済み扱いにする。
      if (isCommandCommitting() || submissionSignal?.aborted) {
        return { type: 'handled' };
      }

      // 【補足】分割代入（destructuring）で受け取り、`canonicalPath: resolvedCommandPath` で別名を付けている。
      // let なのは、下の quit フォールバックで再代入するため。
      let {
        commandToExecute,
        args,
        canonicalPath: resolvedCommandPath,
      } = parseSlashCommand(trimmed, availableCommands);

      // 【補足】利用可能コマンド一覧に見つからなくても、/quit（と別名）は無効化設定されていない限り必ず使えるようにする
      // （コマンド一覧の読込前や mod の不具合時でも終了できるようにするため【推測】）。
      if (!commandToExecute) {
        const fallback = parseSlashCommand(trimmed, [quitCommand]);
        if (
          fallback.commandToExecute &&
          !(config?.getDisabledSlashCommands() ?? []).some((name) =>
            QUIT_COMMAND_NAMES.includes(name.trim().toLowerCase()),
          )
        ) {
          commandToExecute = fallback.commandToExecute;
          args = fallback.args;
          resolvedCommandPath = fallback.canonicalPath;
        }
      }

      // A built-in quit can exit a non-cancellable action without taking
      // ownership away from it while exit cleanup is in progress.
      // 組み込みの quit はキャンセル不可のアクションを抜けて終了できる。その際、終了時のクリーンアップ中も
      // 実行中アクションから所有権（activeCommandRef）を奪わない。
      // 【補足】キャンセル不可のコマンド実行中は、quit 以外の新しいコマンドは無視される。
      const cancellationBlocked = isCommandCancellationBlocked();
      if (
        cancellationBlocked &&
        (commandToExecute?.kind !== CommandKind.BUILT_IN ||
          commandToExecute.name !== quitCommand.name)
      ) {
        return { type: 'handled' };
      }

      // 【補足】このコマンド実行中に追加した履歴アイテムを集めておき、finally でチャット記録に保存する。
      const recordedItems: HistoryItemWithoutId[] = [];
      const recordItem = (item: HistoryItemWithoutId) => {
        recordedItems.push(item);
      };
      const addItemWithRecording: UseHistoryManagerReturn['addItem'] = (
        item,
        timestamp,
      ) => {
        recordItem(item);
        return addItem(item, timestamp);
      };

      // Create a new AbortController for this command execution
      // このコマンド実行用に新しい AbortController を作成する。
      const abortController = new AbortController();
      const activeCommand = {
        controller: abortController,
        canCancel: true,
        committing: false,
      };
      if (!cancellationBlocked) {
        activeCommandRef.current = activeCommand;
        setIsProcessing(true);
      }
      const blockCancellation = () => {
        activeCommand.canCancel = false;
        if (activeCommandRef.current === activeCommand) {
          setCommandCancellationBlocked(true);
        }
      };
      // A shortcut can replace the active command while a typed command is
      // running. Its submission still needs to abort the original action.
      // 入力済みコマンドの実行中に、ショートカット起動のコマンドがアクティブコマンドを置き換えることがある。
      // その場合でも、元の送信（submission）の中断は元のアクションを中断できる必要がある。
      const cancelFromSubmission = () => {
        if (!activeCommand.canCancel) return;
        abortController.abort(submissionSignal?.reason);
        if (activeCommandRef.current === activeCommand) {
          setIsProcessing(false);
        }
      };
      let commandPendingItem: HistoryItemWithoutId | null = null;

      const userMessageTimestamp = Date.now();
      let invocationItemId = existingInvocationItemId;
      let invocationSentToModel = false;
      // 【補足】入力行を履歴に表示するかどうか。表示する場合は sentToModel: false（まだ LLM に送っていない）で追加し、
      // 後で submit_prompt になったら updateItem() で sentToModel: true に更新する。
      let hideInvocation =
        isBtwCommand(trimmed) ||
        shouldHideSlashCommandInvocation(
          commandToExecute,
          resolvedCommandPath,
          args,
        );
      if (!hideInvocation && invocationItemId === undefined) {
        invocationItemId = addItemWithRecording(
          { type: MessageType.USER, text: trimmed, sentToModel: false },
          userMessageTimestamp,
        );
      }

      // 【補足】`/model` は通常ピッカーを開くだけなので入力行を隠すが、引数エラー等でメッセージを返した場合は
      // 入力行とエラーを対にして見せるため、後から入力行を履歴に追加する。
      const revealHiddenInvocation = () => {
        if (
          resolvedCommandPath.join(' ') !== 'model' ||
          !hideInvocation ||
          invocationItemId !== undefined
        ) {
          return;
        }
        hideInvocation = false;
        invocationItemId = addItemWithRecording(
          { type: MessageType.USER, text: trimmed, sentToModel: false },
          userMessageTimestamp,
        );
      };

      // 【補足】hasError: 成功テレメトリを送らないためのフラグ。
      // delegatedToRecursiveInvocation: 確認後に handleSlashCommand を再帰呼び出しした場合 true。記録・テレメトリは
      // 再帰側に任せ、二重記録を防ぐ。
      let hasError = false;
      let delegatedToRecursiveInvocation = false;

      const subcommand =
        resolvedCommandPath.length > 1
          ? resolvedCommandPath.slice(1).join(' ')
          : undefined;
      const isSkillCommand = commandToExecute?.kind === CommandKind.SKILL;
      let skillInvocationRecorded = false;
      // 【補足】スキルコマンドの使用結果（成功/失敗）を 1 回だけ記録する（スキル使用統計用）。
      const recordSkillCommandInvocation = (success: boolean) => {
        if (
          !config ||
          !commandToExecute ||
          !isSkillCommand ||
          skillInvocationRecorded
        ) {
          return;
        }
        recordSkillInvocation(config, {
          skillName: getSkillCommandName(commandToExecute),
          success,
        });
        skillInvocationRecorded = true;
      };

      try {
        submissionSignal?.addEventListener('abort', cancelFromSubmission, {
          once: true,
        });
        // Some built-ins invoke models directly, before normal prompt dispatch.
        // 一部の組み込みコマンドは通常のプロンプト送信より前にモデルを直接呼び出す。
        // 【補足】そのため、mod（対話セッションの拡張）の準備完了（mods.ready）を待ってから実行する。
        // mod の復旧用コマンド（isModRecoveryCommand: 組み込みの /help と /quit）は待たない
        // （mod の準備が終わらない・壊れている場合でも使えるようにするため【推測】）。
        const mods = getInteractiveModSession(config);
        if (mods && !isModRecoveryCommand(commandToExecute)) {
          await mods.ready;
        }
        if (abortController.signal.aborted) return { type: 'handled' };
        // Handle stacked skill invocations (e.g. /feat-dev /e2e-testing implement X)
        // 連結されたスキル呼び出しを処理する（例: /feat-dev /e2e-testing implement X）。
        // 【補足】2 つ以上のスキルが並んでいる場合、各スキルの action を引数なしで実行して得たプロンプトを結合し、
        // 残りのテキストを末尾に付けて 1 回の submit_prompt として返す。modelOverride は最初のものを採用する。
        const stackedResult = parseStackedSlashCommands(
          trimmed,
          availableCommands,
        );
        if (stackedResult.skills.length >= 2) {
          const combinedContent: PartListUnion[] = [];
          let firstModelOverride: string | undefined;
          const onCompleteCallbacks: Array<() => Promise<void>> = [];
          let refreshContextFilesOnWrite = false;

          for (const skill of stackedResult.skills) {
            if (!skill.action) continue;
            const skillContext: CommandContext = {
              invocation: {
                raw: `/${skill.name}`,
                name: skill.name,
                args: '',
              },
              services: { config, settings, logger: null },
            } as unknown as CommandContext;

            const skillResult = await skill.action(skillContext, '');
            if (skillResult?.type === 'submit_prompt') {
              combinedContent.push(skillResult.content);
              firstModelOverride ??= skillResult.modelOverride;
              refreshContextFilesOnWrite ||= Boolean(
                skillResult.refreshContextFilesOnWrite,
              );
              if (skillResult.onComplete) {
                onCompleteCallbacks.push(skillResult.onComplete);
              }
            } else if (
              skillResult?.type === 'message' &&
              skillResult.messageType === 'error'
            ) {
              addMessage({
                type: MessageType.ERROR,
                content: `Skill "/${skill.name}" error: ${skillResult.content}`,
                timestamp: new Date(),
              });
            }

            if (config) {
              const succeeded = skillResult?.type === 'submit_prompt';
              recordSkillInvocation(config, {
                skillName: getSkillCommandName(skill),
                success: succeeded,
              });
              if (succeeded) {
                void recordAutoSkillCommandUsage(config, skill);
              }
            }
          }

          // Append user's remaining text after skill tokens
          // スキルトークンの後に続くユーザーの残りテキストを追加する。
          if (stackedResult.remainingText) {
            combinedContent.push([{ text: stackedResult.remainingText }]);
          }

          if (stackedResult.exceededMax) {
            addMessage({
              type: MessageType.WARNING,
              content: `Only the first ${MAX_STACKED_SKILLS} skills were loaded. Additional /skill tokens were treated as prompt text.`,
              timestamp: new Date(),
            });
          }

          // Mark as sent to model so chat recording and telemetry work correctly
          // チャット記録とテレメトリが正しく動くよう、モデル送信済みとしてマークする。
          invocationSentToModel = true;
          if (invocationItemId !== undefined) {
            updateItem(invocationItemId, {
              sentToModel: true,
              ...(invocationPromptId ? { promptId: invocationPromptId } : {}),
            });
          }

          // Combine all content into a single submit_prompt
          // すべての内容を 1 つの submit_prompt にまとめる。
          // 【補足】`...(cond ? { key: v } : {})` は、条件が真のときだけプロパティを追加するスプレッド構文の定番パターン。
          const mergedContent: PartListUnion = combinedContent.flat();
          return {
            type: 'submit_prompt',
            content: mergedContent,
            ...(firstModelOverride
              ? { modelOverride: firstModelOverride }
              : {}),
            ...(refreshContextFilesOnWrite
              ? { refreshContextFilesOnWrite: true }
              : {}),
            ...(onCompleteCallbacks.length
              ? {
                  onComplete: async () => {
                    for (const cb of onCompleteCallbacks) await cb();
                  },
                }
              : {}),
          };
        }

        if (commandToExecute) {
          // 【補足】非表示コマンド以外は「最近使ったコマンド」（補完候補の並び順に使用）を更新する。
          // Map を直接変更せず新しい Map を作るのは、React の state を不変（immutable）に扱うため。
          if (!commandToExecute.hidden) {
            setRecentCommands((previous) => {
              const next = new Map(previous);
              const existing = next.get(commandToExecute.name);
              next.set(commandToExecute.name, {
                name: commandToExecute.name,
                usedAt: Date.now(),
                count: (existing?.count ?? 0) + 1,
              });
              return next;
            });
          }
          if (commandToExecute.action) {
            // 【補足】Yes/No 確認ダイアログを表示し、ユーザーの回答で解決する Promise を返す。
            // コマンドが中断されたら自動的に false で閉じる（abort リスナー）。setConfirmationRequest の
            // 更新関数で「自分のリクエストのときだけ」null に戻し、別の確認を誤って消さないようにしている。
            const requestConfirmation = (
              prompt: React.ReactNode,
              allowHistoryScroll = false,
            ) =>
              new Promise<boolean>((resolve) => {
                const signal = abortController.signal;
                if (signal.aborted) {
                  resolve(false);
                  return;
                }
                const onAbort = () => request.onConfirm(false);
                const request: ConfirmationRequest = {
                  prompt,
                  allowHistoryScroll,
                  onConfirm: (confirmed) => {
                    signal.removeEventListener('abort', onAbort);
                    setConfirmationRequest((current) =>
                      current === request ? null : current,
                    );
                    resolve(confirmed);
                  },
                };
                signal.addEventListener('abort', onAbort, { once: true });
                setConfirmationRequest(request);
              });
            // 【補足】共通の commandContext に、この実行固有の情報（記録付き addItem、invocation、中断シグナル、
            // 確認関数、beginCommit）を上書きした実行用コンテキスト。
            const fullCommandContext: CommandContext = {
              ...commandContext,
              ui: {
                ...commandContext.ui,
                get history() {
                  return commandContext.ui.history;
                },
                addItem: addItemWithRecording,
                setPendingItem(item) {
                  if (abortController.signal.aborted) return;
                  commandPendingItem = item;
                  setPendingItem(item);
                },
                // A typed command's own submission marks the session busy
                // before its action runs, so the app-wide ref would refuse
                // idle-only commands (/branch, /cd, /fork, ...) every time.
                // A built-in dispatched by a submission that started idle
                // reads idle while that submission stays current.
                //
                // 日本語
                // 入力したコマンド自身の送信が action 実行前にセッションを「処理中」にしてしまうため、
                // アプリ全体の ref をそのまま使うと、アイドル時限定のコマンド（/branch, /cd, /fork など）が毎回拒否される。
                // アイドル状態から始まった送信で起動された組み込みコマンドは、その送信が現在のものである間はアイドルとみなす。
                isIdleRef:
                  commandToExecute.kind === CommandKind.BUILT_IN &&
                  isCurrentSubmission
                    ? {
                        get current() {
                          return (
                            activeCommandRef.current === activeCommand &&
                            isCurrentSubmission()
                          );
                        },
                      }
                    : commandContext.ui.isIdleRef,
              },
              invocation: {
                raw: trimmed,
                name: commandToExecute.name,
                args,
                historyItemId: invocationItemId,
              },
              overwriteConfirmed,
              abortSignal: abortController.signal,
              confirmAction: (title) => requestConfirmation(title, true),
              // 【補足】セッション切替などの「後戻りできない確定処理」に入る宣言。まだ自分が実行中コマンドで、
              // 中断されておらず、アイドル扱いのときだけ成功し、以後はキャンセル不可（blockCancellation）になる。
              beginCommit() {
                if (
                  activeCommandRef.current !== activeCommand ||
                  abortController.signal.aborted ||
                  !fullCommandContext.ui.isIdleRef.current
                ) {
                  return false;
                }
                activeCommand.committing = true;
                blockCancellation();
                return true;
              },
            };

            // If a one-time list is provided for a "Proceed" action, temporarily
            // augment the session allowlist for this single execution.
            // "Proceed"（今回のみ許可）操作で一時的な許可リストが渡された場合、この 1 回の実行に限り
            // セッションの許可リストを拡張する。
            if (oneTimeShellAllowlist && oneTimeShellAllowlist.size > 0) {
              fullCommandContext.session = {
                ...fullCommandContext.session,
                sessionShellAllowlist: new Set([
                  ...fullCommandContext.session.sessionShellAllowlist,
                  ...oneTimeShellAllowlist,
                ]),
              };
            }
            // Race the command action against the abort signal so that
            // ESC cancellation immediately unblocks the await chain.
            // Without this, commands like /compress whose underlying
            // operation (tryCompressChat) doesn't accept an AbortSignal
            // would keep submitQuery stuck until the operation completes.
            //
            // 日本語
            // ESC によるキャンセルで await の連鎖がすぐに解除されるよう、コマンドの action と中断シグナルを
            // 競争させる（Promise.race）。これが無いと、/compress のように内部処理（tryCompressChat）が
            // AbortSignal を受け取らないコマンドでは、処理が終わるまで submitQuery が止まったままになる。
            // 【補足】abortPromise は中断時に undefined で解決される Promise。action 自体は裏で走り続ける可能性がある。
            const abortPromise = new Promise<undefined>((resolve) => {
              abortController.signal.addEventListener(
                'abort',
                () => resolve(undefined),
                { once: true },
              );
            });
            if (commandToExecute.canCancel === false) blockCancellation();
            const result = abortController.signal.aborted
              ? undefined
              : await Promise.race([
                  commandToExecute.action(fullCommandContext, args),
                  abortPromise,
                ]);

            // If the command was cancelled via ESC while executing, skip result processing
            // 実行中に ESC でキャンセルされた場合は結果処理をスキップする。
            if (abortController.signal.aborted) {
              return { type: 'handled' };
            }

            // 【補足】action の戻り値（SlashCommandActionReturn）は type で判別するユニオン型。
            // 各 case で UI 操作を行うか、呼び出し側（use-llm-stream.ts）へ依頼内容を返す。
            if (result) {
              switch (result.type) {
                case 'tool':
                  return {
                    type: 'schedule_tool',
                    toolName: result.toolName,
                    toolArgs: result.toolArgs,
                    ...(result.restoreResponseBinding
                      ? {
                          restoreResponseBinding: result.restoreResponseBinding,
                        }
                      : {}),
                  };
                case 'message':
                  // Picker-shaped commands can still reject their arguments
                  // before opening a dialog. Keep those failures paired with
                  // the invocation in both live and reconstructed history.
                  // ピッカー形式のコマンドでも、ダイアログを開く前に引数を拒否することがある。
                  // その失敗は、表示中の履歴と（再開時に）再構築される履歴の両方で入力行と対になるようにする。
                  revealHiddenInvocation();
                  if (result.messageType === 'info') {
                    addItemWithRecording(
                      { type: MessageType.INFO, text: result.content },
                      Date.now(),
                    );
                  } else if (result.messageType === 'warning') {
                    addItemWithRecording(
                      { type: MessageType.WARNING, text: result.content },
                      Date.now(),
                    );
                  } else {
                    addItemWithRecording(
                      { type: MessageType.ERROR, text: result.content },
                      Date.now(),
                    );
                  }
                  return { type: 'handled' };
                case 'goal_control': {
                  // A causeless result (a `status` read, or a `clear` when no
                  // Goal is active) emits no runtime broadcast, so it must render
                  // its own card even mid-turn. Mutations broadcast a GoalState
                  // event the active stream renders, so they defer to it while a
                  // turn is running.
                  //
                  // 日本語
                  // 原因（cause）の無い結果（`status` の参照や、Goal が無いときの `clear`）はランタイムからの
                  // ブロードキャストを出さないため、ターンの途中でも自分でカードを描画する必要がある。
                  // 変更操作は GoalState イベントをブロードキャストし、実行中のストリームがそれを描画するので、
                  // ターン実行中はそちらに任せる。
                  const rendersHere =
                    result.cause === undefined ||
                    commandContext.ui.isIdleRef.current;
                  if (rendersHere) {
                    const snapshot = result.response.snapshot;
                    if (snapshot.goal || result.cause === 'clear') {
                      addItem(
                        {
                          type: MessageType.GOAL_STATE,
                          snapshot,
                          ...(result.cause ? { cause: result.cause } : {}),
                        },
                        Date.now(),
                      );
                    } else {
                      addMessage({
                        type: MessageType.INFO,
                        content: 'No Goal set.',
                        timestamp: new Date(),
                      });
                    }
                  }
                  return { type: 'handled' };
                }
                // 【補足】ダイアログ種別ごとに actions の対応メソッドを呼ぶ。default の `never` 型代入は網羅性チェック
                // （exhaustiveness check）で、新しいダイアログ種別を追加して case を書き忘れるとコンパイルエラーになる。
                case 'dialog':
                  switch (result.dialog) {
                    case 'arena_start':
                      actions.openArenaDialog?.('start');
                      return { type: 'handled' };
                    case 'arena_select':
                      actions.openArenaDialog?.('select');
                      return { type: 'handled' };
                    case 'arena_stop':
                      actions.openArenaDialog?.('stop');
                      return { type: 'handled' };
                    case 'arena_status':
                      actions.openArenaDialog?.('status');
                      return { type: 'handled' };
                    case 'auth':
                      actions.openAuthDialog();
                      return { type: 'handled' };
                    case 'theme':
                      actions.openThemeDialog();
                      return { type: 'handled' };
                    case 'editor':
                      actions.openEditorDialog();
                      return { type: 'handled' };
                    case 'settings':
                      actions.openSettingsDialog();
                      return { type: 'handled' };
                    case 'statusline':
                      actions.openStatusLineDialog();
                      return { type: 'handled' };
                    case 'memory':
                      actions.openMemoryDialog();
                      return { type: 'handled' };
                    case 'model':
                      actions.openModelDialog({
                        persistScope: result.persistScope,
                      });
                      return { type: 'handled' };
                    case 'fast-model':
                      actions.openModelDialog({
                        fastModelMode: true,
                        persistScope: result.persistScope,
                      });
                      return { type: 'handled' };
                    case 'advisor-model':
                      actions.openModelDialog({ advisorModelMode: true });
                      return { type: 'handled' };
                    case 'voice-model':
                      actions.openModelDialog({
                        voiceModelMode: true,
                        persistScope: result.persistScope,
                      });
                      return { type: 'handled' };
                    case 'vision-model':
                      actions.openModelDialog({
                        visionModelMode: true,
                        persistScope: result.persistScope,
                      });
                      return { type: 'handled' };
                    case 'compaction-model':
                      actions.openModelDialog({
                        compactionModelMode: true,
                        persistScope: result.persistScope,
                      });
                      return { type: 'handled' };
                    case 'image-model':
                      actions.openModelDialog({
                        imageModelMode: true,
                        persistScope: result.persistScope,
                      });
                      return { type: 'handled' };
                    case 'trust':
                      actions.openTrustDialog();
                      return { type: 'handled' };
                    case 'permissions':
                      actions.openPermissionsDialog();
                      return { type: 'handled' };
                    case 'subagent_create':
                      actions.openSubagentCreateDialog();
                      return { type: 'handled' };
                    case 'subagent_list':
                      actions.openAgentsManagerDialog();
                      return { type: 'handled' };
                    case 'skills_manage':
                      actions.openSkillsManagerDialog();
                      return { type: 'handled' };
                    case 'mcp':
                      actions.openMcpDialog();
                      return { type: 'handled' };
                    case 'hooks':
                      actions.openHooksDialog();
                      return { type: 'handled' };
                    case 'stats':
                      actions.openStatsDialog();
                      return { type: 'handled' };
                    case 'approval-mode':
                      actions.openApprovalModeDialog();
                      return { type: 'handled' };
                    case 'effort':
                      actions.openEffortDialog();
                      return { type: 'handled' };
                    case 'output-style':
                      actions.openOutputStyleDialog();
                      return { type: 'handled' };
                    case 'resume':
                      if (result.sessionId) {
                        if (fullCommandContext.beginCommit?.() !== false) {
                          await actions.handleResume(result.sessionId);
                        }
                      } else {
                        actions.openResumeDialog(result.matchedSessions);
                      }
                      return { type: 'handled' };
                    case 'branch':
                      if (fullCommandContext.beginCommit?.() === false) {
                        return { type: 'handled' };
                      }
                      // Must be awaited: `/branch` swaps core + UI session
                      // state asynchronously, and a non-awaited call lets
                      // this dispatcher return `handled` while the swap is
                      // still in flight. A fast follow-up prompt could then
                      // interleave with the swap and be recorded against
                      // the wrong session.
                      //
                      // 日本語
                      // 必ず await すること。`/branch` はコアと UI のセッション状態を非同期に切り替えるため、
                      // await しないと切替が完了する前にこのディスパッチャーが `handled` を返してしまう。
                      // すると素早く送られた次のプロンプトが切替処理と入り混じり、誤ったセッションに記録されうる。
                      await actions.handleBranch(result.name);
                      return { type: 'handled' };
                    case 'delete':
                      actions.openDeleteDialog();
                      return { type: 'handled' };
                    case 'extensions_manage':
                      actions.openExtensionsManagerDialog();
                      return { type: 'handled' };
                    case 'rewind':
                      actions.openRewindSelector(
                        commandToExecute.kind === CommandKind.BUILT_IN &&
                          commandToExecute.action === rewindCommand.action
                          ? 'slash-command'
                          : undefined,
                      );
                      return { type: 'handled' };
                    case 'diff':
                      actions.openDiffDialog();
                      return { type: 'handled' };
                    case 'help':
                      actions.openHelpDialog();
                      return { type: 'handled' };
                    default: {
                      const unhandled: never = result.dialog;
                      throw new Error(
                        `Unhandled slash command result: ${unhandled}`,
                      );
                    }
                  }
                // 【補足】会話履歴全体の置き換え（LoadHistoryActionReturn、ui/commands/types.ts）。LLM クライアントの
                // 会話履歴（clientHistory）を差し替え、UI の履歴をクリアしてから表示用アイテム（history）を順に追加する。
                // なお現時点で packages/cli/src/ui/commands 内にこの結果を返す組み込みコマンドは見当たらない
                // （拡張・将来用の受け口と思われる【推測】）。
                case 'load_history': {
                  config?.getLlmClient()?.setHistory(result.clientHistory);
                  fullCommandContext.ui.clear();
                  result.history.forEach((item, index) => {
                    fullCommandContext.ui.addItem(item, index);
                  });
                  return { type: 'handled' };
                }

                case 'quit':
                  actions.quit(result.messages);
                  return { type: 'handled' };

                // 【補足】コマンドが LLM に送るプロンプトを生成した場合。
                // 1. UserPromptExpansion フックを発火し、ブロックされたらエラー表示して終了。
                // 2. フックの追加コンテキストをプロンプトに付加。
                // 3. 入力行を sentToModel: true に更新し、スキル使用を記録して呼び出し側へ submit_prompt を返す。
                case 'submit_prompt': {
                  const invocation = fullCommandContext.invocation;
                  let content = result.content;
                  const output = hasUserPromptExpansionHooks(config)
                    ? await config
                        .getHookSystem()
                        ?.fireUserPromptExpansionEvent(
                          invocation?.name ?? '',
                          invocation?.args ?? '',
                          serializeUserPromptExpansionPrompt(content),
                          abortController.signal,
                        )
                    : undefined;
                  if (abortController.signal.aborted) {
                    hasError = true;
                    return { type: 'handled' };
                  }
                  if (output) {
                    const blockingError = output.getBlockingError();
                    if (blockingError.blocked || output.shouldStopExecution()) {
                      hasError = true;
                      recordSkillCommandInvocation(false);
                      addMessage({
                        type: MessageType.ERROR,
                        content: formatUserPromptExpansionBlockedMessage(
                          blockingError.reason || output.getEffectiveReason(),
                        ),
                        timestamp: new Date(),
                      });
                      return { type: 'handled' };
                    }
                    content = appendUserPromptExpansionAdditionalContext(
                      content,
                      output.getAdditionalContext(),
                    );
                  }
                  invocationSentToModel = true;
                  if (invocationItemId !== undefined) {
                    debugLogger.debug(
                      `Marked slash command invocation as model-sent: /${resolvedCommandPath.join(
                        ' ',
                      )}`,
                    );
                    // React applies this update asynchronously. No same-turn
                    // logic reads the UI history classification; rewind/resume
                    // consumers observe it after state has rendered.
                    // React はこの更新を非同期に適用する。同じターン内で UI 履歴の分類を読むロジックは無く、
                    // rewind/resume の利用側は状態が描画された後にこれを参照する。
                    updateItem(invocationItemId, {
                      sentToModel: true,
                      ...(invocationPromptId
                        ? { promptId: invocationPromptId }
                        : {}),
                    });
                  }
                  recordSkillCommandInvocation(true);
                  void recordAutoSkillCommandUsage(config, commandToExecute);
                  return {
                    type: 'submit_prompt',
                    content,
                    onComplete: result.onComplete,
                    modelOverride: result.modelOverride,
                    refreshContextFilesOnWrite:
                      result.refreshContextFilesOnWrite,
                  };
                }
                // 【補足】コマンドがシェルコマンドの実行許可を求めた場合（権限管理）。
                // 1. 承認ダイアログを表示し、ユーザーの選択（outcome）と承認されたコマンドを待つ。中断時は Cancel 扱い。
                // 2. 「常に許可（ProceedAlways）」ならセッションの許可リストに追加。
                // 3. 承認コマンドを一時許可として元のコマンドを再帰的に再実行する。
                case 'confirm_shell_commands': {
                  const { outcome, approvedCommands } = await new Promise<{
                    outcome: ToolConfirmationOutcome;
                    approvedCommands?: string[];
                  }>((resolve) => {
                    const request: ShellConfirmationRequest = {
                      commands: result.commandsToConfirm,
                      onConfirm: (
                        resolvedOutcome,
                        resolvedApprovedCommands,
                      ) => {
                        setShellConfirmationRequest((current) =>
                          current === request ? null : current,
                        );
                        resolve({
                          outcome: resolvedOutcome,
                          approvedCommands: resolvedApprovedCommands,
                        });
                      },
                    };
                    setShellConfirmationRequest(request);
                    void abortPromise.then(() =>
                      request.onConfirm(ToolConfirmationOutcome.Cancel),
                    );
                  });

                  if (
                    abortController.signal.aborted ||
                    outcome === ToolConfirmationOutcome.Cancel ||
                    !approvedCommands ||
                    approvedCommands.length === 0
                  ) {
                    return { type: 'handled' };
                  }

                  if (outcome === ToolConfirmationOutcome.ProceedAlways) {
                    setSessionShellAllowlist(
                      (prev) => new Set([...prev, ...approvedCommands]),
                    );
                  }

                  delegatedToRecursiveInvocation = true;
                  return await handleSlashCommand(
                    result.originalInvocation.raw,
                    // Pass the approved commands as a one-time grant for this execution.
                    //
                    // 日本語
                    // 承認されたコマンドを今回の実行限りの許可として渡す。
                    new Set(approvedCommands),
                    undefined,
                    invocationItemId,
                    invocationPromptId,
                    isCurrentSubmission,
                    submissionSignal,
                  );
                }
                // 【補足】一般的な確認（例: 上書きしてよいか）。承認されたら overwriteConfirmed=true で再実行する。
                case 'confirm_action': {
                  const confirmed = await requestConfirmation(result.prompt);

                  if (abortController.signal.aborted) {
                    return { type: 'handled' };
                  }
                  if (!confirmed) {
                    addItemWithRecording(
                      {
                        type: MessageType.INFO,
                        text: 'Operation cancelled.',
                      },
                      Date.now(),
                    );
                    return { type: 'handled' };
                  }

                  delegatedToRecursiveInvocation = true;
                  return await handleSlashCommand(
                    result.originalInvocation.raw,
                    undefined,
                    true,
                    invocationItemId,
                    invocationPromptId,
                    isCurrentSubmission,
                    submissionSignal,
                  );
                }
                case 'stream_messages': {
                  // stream_messages is only used in ACP/Zed integration mode
                  // and should not be returned in interactive UI mode
                  // stream_messages は ACP/Zed 連携モードでのみ使われ、対話 UI モードで返されてはならない。
                  throw new Error(
                    'stream_messages result type is not supported in interactive mode',
                  );
                }
                default: {
                  const unhandled: never = result;
                  throw new Error(
                    `Unhandled slash command result: ${unhandled}`,
                  );
                }
              }
            }

            return { type: 'handled' };
          } else if (commandToExecute.subCommands) {
            // 【補足】action を持たず、サブコマンドだけを持つ親コマンドが単体で呼ばれた場合は、使えるサブコマンド一覧を表示する。
            const helpText = `Command '/${commandToExecute.name}' requires a subcommand. Available:\n${commandToExecute.subCommands
              .map((sc) => `  - ${sc.name}: ${sc.description || ''}`)
              .join('\n')}`;
            addMessage({
              type: MessageType.INFO,
              content: helpText,
              timestamp: new Date(),
            });
            return { type: 'handled' };
          }
        }

        addMessage({
          type: MessageType.ERROR,
          content: `Unknown command: ${trimmed}`,
          timestamp: new Date(),
        });

        return { type: 'handled' };
      } catch (e: unknown) {
        // 【補足】action が例外を投げた場合: 中断済みなら静かに終了。そうでなければエラーテレメトリを送り、
        // 端末制御文字などを除去（sanitize）したエラーメッセージを表示する（端末エスケープシーケンス注入対策）。
        if (abortController.signal.aborted) {
          return { type: 'handled' };
        }
        hasError = true;
        recordSkillCommandInvocation(false);
        if (config) {
          const event = makeSlashCommandEvent({
            command: resolvedCommandPath[0],
            subcommand,
            status: SlashCommandStatus.ERROR,
          });
          logSlashCommand(config, event);
        }
        addItemWithRecording(
          {
            type: MessageType.ERROR,
            text: sanitizeTerminalText(
              stripUnsafeCharacters(e instanceof Error ? e.message : String(e)),
            ),
          },
          Date.now(),
        );
        return { type: 'handled' };
      } finally {
        // 【補足】成功・失敗・中断のいずれでも必ず実行される後処理:
        // 1. 送信中断リスナーの解除、中断時は自分が出した保留アイテム（pendingItem）を消す。
        // 2. チャット記録（セッション再開用）に入力行と出力アイテムを保存。再帰委譲・非公開コマンド・記録除外コマンドは保存しない。
        // 3. 成功テレメトリ（logSlashCommand）を送信。
        // 4. 自分がまだ実行中コマンドなら、実行中状態と処理中インジケーターを解除する。
        submissionSignal?.removeEventListener('abort', cancelFromSubmission);
        if (abortController.signal.aborted && commandPendingItem) {
          setPendingItem((item) => (item === commandPendingItem ? null : item));
        }
        if (config?.getChatRecordingService) {
          const chatRecorder = config.getChatRecordingService();
          const primaryCommand =
            resolvedCommandPath[0] ||
            trimmed.replace(/^[/?]/, '').split(/\s+/u)[0] ||
            trimmed;
          const privateBuiltin =
            commandToExecute?.kind === CommandKind.BUILT_IN &&
            isPrivateBuiltinSlashCommand(trimmed, primaryCommand);
          const shouldRecord =
            !delegatedToRecursiveInvocation &&
            !privateBuiltin &&
            !SLASH_COMMANDS_SKIP_RECORDING.has(primaryCommand);
          try {
            if (shouldRecord) {
              chatRecorder?.recordSlashCommand({
                phase: 'invocation',
                rawCommand: trimmed,
                sentToModel: invocationSentToModel,
                hiddenInvocation: hideInvocation,
              });
              const outputItems = recordedItems
                .filter((item) => item.type !== 'user')
                .map(serializeHistoryItemForRecording);
              chatRecorder?.recordSlashCommand({
                phase: 'result',
                rawCommand: trimmed,
                outputHistoryItems: outputItems,
              });
            }
          } catch (recordError) {
            debugLogger.error(
              '[slashCommand] Failed to record slash command:',
              recordError,
            );
          }
        }
        if (
          config &&
          resolvedCommandPath[0] &&
          !hasError &&
          !delegatedToRecursiveInvocation
        ) {
          const event = makeSlashCommandEvent({
            command: resolvedCommandPath[0],
            subcommand,
            status: SlashCommandStatus.SUCCESS,
          });
          logSlashCommand(config, event);
        }
        if (activeCommandRef.current === activeCommand) {
          activeCommandRef.current = null;
          setCommandCancellationBlocked(false);
          setIsProcessing(false);
        }
      }
    },
    [
      config,
      settings,
      addItem,
      actions,
      availableCommands,
      commandContext,
      addMessage,
      setShellConfirmationRequest,
      setSessionShellAllowlist,
      setIsProcessing,
      setConfirmationRequest,
      updateItem,
      isCommandCancellationBlocked,
      isCommandCommitting,
    ],
  );

  return {
    handleSlashCommand,
    slashCommands: availableCommands,
    recentSlashCommands: recentCommands,
    pendingHistoryItems,
    btwItem,
    setBtwItem,
    cancelBtw,
    cancelSlashCommand,
    isCommandCancellationBlocked,
    isCommandCommitting,
    commandCancellationBlocked,
    commandContext,
    shellConfirmationRequest,
    confirmationRequest,
    // Exposed so dialogs (e.g. SkillsManagerDialog) can trigger a
    // CommandService rebuild without going through `commandContext.ui`,
    // which is plumbed only to slash-command actions, not arbitrary UI.
    // ダイアログ（例: SkillsManagerDialog）が `commandContext.ui` を経由せずに CommandService を
    // 再構築できるよう公開している。`commandContext.ui` はスラッシュコマンドの action にしか渡されず、
    // 任意の UI からは使えないため。
    reloadCommands,
  };
};
