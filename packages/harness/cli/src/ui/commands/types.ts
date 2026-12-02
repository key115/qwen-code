/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Dispatch, ReactNode, SetStateAction } from 'react';
import type {
  HistoryItemWithoutId,
  HistoryItem,
  ConfirmationRequest,
} from '../types.js';
import type { FullScreenPanelActions } from '../contexts/FullScreenPanelContext.js';
import type {
  UiLocale,
  Logger,
  CommandActionReturn,
  AgentDefinition,
  AgentLoopContext,
  SessionResumeData,
  Message,
  HookEventName,
  PendingHookOutput,
  PromptBuildResult,
  ConfigStartupGate,
  PastedContent,
} from '@qwen-code/core';
import type { SessionHandle } from '../../session/session.js';
import type { LoadedSettings } from '../../config/settings.js';
import type { UseHistoryManagerReturn } from '../hooks/useHistoryManager.js';
import type { SessionStatsState } from '../contexts/SessionContext.js';
import type {
  ExtensionUpdateAction,
  ExtensionUpdateStatus,
} from '../state/extensions.js';
import type { RunManualCompress } from '../hooks/localSession.shared.js';

// Grouped dependencies for clarity and easier mocking
// 依存先をまとめ、参照関係を分かりやすくしてテストで差し替えやすくする。
export interface CommandContext {
  /** Parent operation cancellation, supplied by headless and ACP callers. */
  // 親処理のキャンセル通知。
  // ヘッドレスまたは ACP の呼び出し側から渡す。
  abortSignal?: AbortSignal;
  // Invocation properties for when commands are called.
  // コマンド実行時の呼び出し情報。
  invocation?: {
    /** The raw, untrimmed input string from the user. */
    // 前後の空白も含む、ユーザーが入力した元の文字列。
    raw: string;
    /** The primary name of the command that was matched. */
    // 一致したコマンドの正式名。
    name: string;
    /** The arguments string that follows the command name. */
    // コマンド名の後に続く引数の文字列。
    args: string;
    /**
     * Images pasted in the prompt input alongside this command, keyed by
     * their `[Image #N]` placeholder id in `args`.
     */
    // コマンドとともにプロンプトに貼り付けた画像。
    // キーは args に含まれる [Image #N] のプレースホルダー ID。
    pastedContents?: Record<number, PastedContent>;
  };
  // Core services and configuration
  // コアのサービスと設定。
  services: {
    // TODO(abhipatel12): Ensure that config is never null.
    // abhipatel12 の TODO。
    // config が常に非 null になるよう保証する。
    agentContext: AgentLoopContext | null;
    settings: LoadedSettings;
    logger: Logger;
    /** Current conversation operations, independent of product and local configuration. */
    // 現在の会話に対する操作。
    // 製品やローカル設定には依存しない。
    sessionHandle?: SessionHandle;
  };
  // UI state and history management
  // UI の状態と履歴の管理。
  ui: {
    /** Effective display language from the local TUI i18n provider. */
    // ローカル TUI の i18n プロバイダーが決定した実際の表示言語。
    locale?: UiLocale;
    /** Adds a new item to the history display. */
    // 履歴の表示に新しい項目を追加する。
    addItem: UseHistoryManagerReturn['addItem'] &
      ((
        itemData: HistoryItemWithoutId,
        baseTimestamp?: number,
        isResuming?: boolean,
      ) => number);
    /** Updates an existing history item. */
    // 既存の履歴項目を更新する。
    updateItem: UseHistoryManagerReturn['updateItem'];
    /** Clears all history items and the console screen. */
    // すべての履歴項目とコンソールの表示を消去する。
    clear: () => void;
    /**
     * Sets the transient debug message displayed in the application footer in debug mode.
     */
    // デバッグモードでアプリのフッターに一時表示するメッセージを設定する。
    setDebugMessage: (message: string) => void;
    /** The currently pending history item, if any. */
    // 現在保留中の履歴項目。
    // なければ値はない。
    pendingItem: HistoryItemWithoutId | null;
    /**
     * Sets a pending item in the history, which is useful for indicating
     * that a long-running operation is in progress.
     *
     * @param item The pending item, `null`, or an updater receiving the latest item.
     */
    // 履歴に保留項目を設定し、時間がかかる処理の進行中であることを示す。
    // item には保留項目、null、または最新の項目を受け取る更新関数を渡す。
    setPendingItem: Dispatch<SetStateAction<HistoryItemWithoutId | null>>;
    /**
     * Loads a new set of history items, replacing the current history.
     *
     * @param history The array of history items to load.
     * @param postLoadInput Optional text to set in the input buffer after loading history.
     */
    // 現在の履歴を別の履歴に入れ替える。
    // history は読み込む履歴項目の配列。
    // postLoadInput を指定すると、読み込み後にそのテキストを入力バッファに入れる。
    loadHistory: (
      history: HistoryItem[] | HistoryItemWithoutId[],
      postLoadInput?: string,
      options?: {
        messages?: Message[];
      },
    ) => void | Promise<void>;
    resumeSession: (
      resumedSessionData: SessionResumeData,
      postLoadInput?: string,
    ) => Promise<boolean>;
    /** Toggles a special display mode. */
    // 特別な表示モードを切り替える。
    toggleCorgiMode: () => void;
    toggleDebugProfiler: () => void;
    toggleVimEnabled: () => Promise<boolean>;
    reloadCommands: () => void;
    openAgentConfigDialog: (
      name: string,
      definition: AgentDefinition,
    ) => void;
    extensionsUpdateState: Map<string, ExtensionUpdateStatus>;
    dispatchExtensionStateUpdate: (action: ExtensionUpdateAction) => void;
    addConfirmUpdateExtensionRequest: (
      value: ConfirmationRequest | null,
    ) => void;
    /**
     * Sets a confirmation request to be displayed to the user.
     * Pass `null` to dismiss any currently active confirmation request.
     *
     * @param value The confirmation request details, or `null` to clear.
     */
    // ユーザーに表示する確認要求を設定する。
    // value に要求の詳細を渡し、null を渡すと表示中の要求を閉じる。
    setConfirmationRequest: (value: ConfirmationRequest | null) => void;
    removeComponent: () => void;
    removeFullScreenComponent: () => void;
    /** Sets a full-screen dialog that replaces the entire layout. */
    // レイアウト全体を置き換える全画面ダイアログを設定する。
    setFullScreenComponent: (content: ReactNode) => void;
    /** Opens the workflow task panel in the main task-view slot. */
    // メインのタスク表示領域にワークフローのタスクパネルを開く。
    viewWorkflowSessions: () => void;
    /** Sets a custom dialog component to display, or null to close it. */
    // 表示するカスタムダイアログを設定する。
    // null で閉じる。
    setCustomDialog: (dialog: ReactNode | null) => void;
    /**
     * Full-screen panel management.
     * Use this to open/close/toggle named panels (debug console, tool views, etc.)
     * Panels registered via this API render in the same fullscreen slot.
     */
    // 名前付きの全画面パネル（デバッグコンソール、ツールの画面など）を開く、閉じる、切り替える操作。
    // この API で登録したパネルは同じ全画面領域に表示される。
    fullScreenPanel: FullScreenPanelActions;
    toggleShortcutsHelp: () => void;
    /** Registers a cancellable callback, returns an unregister function. */
    // キャンセルできるコールバックを登録し、登録解除用の関数を返す。
    registerCancellable: (callback: () => void) => () => void;
  };
  // Session-specific data
  // セッション固有のデータ。
  session: {
    stats: SessionStatsState;
    /** A transient list of shell commands the user has approved for this session. */
    // このセッションに限りユーザーが承認したシェルコマンドの一時的な一覧。
    sessionShellAllowlist: Set<string>;
  };
  // Flag to indicate if an overwrite has been confirmed
  // 上書きが確認済みかどうかを示すフラグ。
  overwriteConfirmed?: boolean;

  // ── Conversation history access (from the local session owner) ──
  // Commands read `context.messages` and write via `context.setMessages`
  // to operate on the shared REPL state.
  // ローカルのセッション管理元から会話履歴にアクセスする。
  // コマンドは context.messages で読み、context.setMessages で書き込む。
  // どちらも対話ループと同じ状態を使う。

  /** 当前会话历史快照，包含宿主消息与标准模型载荷。 */
  messages?: readonly Message[];

  /** Functional updater to replace/modify conversation history. */
  // 会話履歴を置き換えたり変更したりする更新関数。
  setMessages?: (updater: (prev: Message[]) => Message[]) => void;

  /**
   * Explicitly persist a runtime Message to the transcript JSONL.
   * Used by commands (e.g. /compact) that inject synthetic messages which
   * must survive across resume but are not emitted through the normal query
   * loop.
   */
  // 実行時の Message をトランスクリプトの JSONL に明示的に保存する。
  // /compact など、通常のクエリループを経ずにメッセージを挿入し、再開後にも残す必要があるコマンドが使う。
  recordMessage?: (message: Message) => Promise<void>;
  /**
   * Run the compression pipeline + apply post-compact recovery attachments
   * (files/plan/invoked_skills/plan_mode/delta re-announcements) in one shot.
   * Shared with the auto-compact path — both entries produce identical
   * runtime + transcript state post-compaction. Used by the /compact command.
   */
  // 圧縮と、圧縮後の復元用の添付（ファイル、計画、使用済みスキル、計画モード、変更の再通知）をまとめて実行する。
  // /compact と自動圧縮で共用し、圧縮後の実行時状態とトランスクリプトを一致させる。
  runManualCompress?: RunManualCompress;

  /** Builds the current TUI system prompt when no completed turn has cached it. */
  // 完了済みのターンがキャッシュしていない場合に、現在の TUI のシステムプロンプトを組み立てる。
  ensurePromptBuildResult?: () => Promise<PromptBuildResult | undefined>;

  /**
   * Queue hook additionalContext into the attachment pipeline.
   * Used by reset commands to inject SessionStart hook context
   * into the new session's first API request.
   */
  // フックの additionalContext を添付処理のキューに加える。
  // リセットするコマンドは、新しいセッションの最初の API 要求に SessionStart フックのコンテキストを含めるために使う。
  queueHookContext?: (
    context: string,
    hookEventName?: HookEventName,
    sourceType?: PendingHookOutput['sourceType'],
  ) => void;
}

/** The return type for a command action that results in the app quitting. */
// アプリの終了を要求するコマンドアクションの戻り値の型。
export interface QuitActionReturn {
  type: 'quit';
  messages: HistoryItem[];
}

/**
 * The return type for a command action that needs to open a dialog.
 */
// ダイアログを開くコマンドアクションの戻り値の型。
export interface OpenDialogActionReturn {
  type: 'dialog';
  props?: Record<string, unknown>;

  dialog:
    | 'theme'
    | 'editor'
    | 'settings'
    | 'sessionBrowser'
    | 'rewind'
    | 'agentConfig'
    | 'agentBrowser'
    | 'mcpBrowser'
    | 'mcpApproval'
    | 'hookBrowser'
    | 'hookConfig'
    | 'skillBrowser'
    | 'pluginBrowser';
}

/**
 * The return type for a command action that needs to pause and request
 * confirmation for a set of shell commands before proceeding.
 */
// 処理を一時停止して複数のシェルコマンドの確認を求め、回答後に続けるコマンドアクションの戻り値の型。
export interface ConfirmShellCommandsActionReturn {
  type: 'confirm_shell_commands';
  /** The list of shell commands that require user confirmation. */
  // ユーザーの確認が必要なシェルコマンドの一覧。
  commandsToConfirm: string[];
  /** The original invocation context to be re-run after confirmation. */
  // 確認後に再実行する元の呼び出しコンテキスト。
  originalInvocation: {
    raw: string;
  };
}

export interface ConfirmActionReturn {
  type: 'confirm_action';
  /** The React node to display as the confirmation prompt. */
  // 確認プロンプトとして表示する React ノード。
  prompt: ReactNode;
  /** Whether to show an explicit cancel option. Escape always cancels. */
  // キャンセルの選択肢を明示するかどうか。
  // Esc では常にキャンセルできる。
  showCancelOption?: boolean;
  /** Whether to hide the shared confirmation dialog title. */
  // 共通の確認ダイアログのタイトルを隠すかどうか。
  hideTitle?: boolean;
  /** Optional action to run directly after confirmation. */
  // 確認直後に実行する任意のアクション。
  onConfirm?: () => void | Promise<void>;
  /** The original invocation context to be re-run after confirmation. */
  // 確認後に再実行する元の呼び出しコンテキスト。
  originalInvocation: {
    raw: string;
  };
}

export interface OpenCustomDialogActionReturn {
  type: 'custom_dialog';
  component: ReactNode;
}

export interface OpenFullScreenDialogActionReturn {
  type: 'fullscreen_dialog';
  component: ReactNode;
}

/**
 * The return type for a command action whose text result should be recorded
 * in the LLM transcript and made visible to the model in future turns.
 *
 * Use this instead of `{ type: 'message', messageType: 'info' }` when the
 * output represents a meaningful state change the model should be aware of
 * (e.g. "Entered Vim mode", "Model changed to my-model").
 */
// テキストの結果を LLM の会話記録に残し、以降のターンでモデルに見せるコマンドアクションの戻り値の型。
// Vim モードへの移行やモデルの切り替えなど、モデルにも伝えるべき状態変更の場合は、type が 'message' で messageType が 'info' の戻り値の代わりにこれを使う。
export interface LocalCommandResultReturn {
  type: 'local_command_result';
  text: string;
  severity?: 'info' | 'error';
}

export type SlashCommandActionReturn =
  | CommandActionReturn<HistoryItemWithoutId[]>
  | QuitActionReturn
  | OpenDialogActionReturn
  | ConfirmShellCommandsActionReturn
  | ConfirmActionReturn
  | OpenCustomDialogActionReturn
  | OpenFullScreenDialogActionReturn
  | LocalCommandResultReturn;

export enum CommandKind {
  BUILT_IN = 'built-in',
  MCP_PROMPT = 'mcp-prompt',
  AGENT = 'agent',
  SKILL = 'skill',
  PLUGIN = 'plugin',
  WORKFLOW = 'workflow',
  DYNAMIC = 'dynamic',
}

/** Where a slash command submission came from, used by the input surface. */
// 入力画面で使う、スラッシュコマンドの送信元。
export type SlashCommandSource =
  | 'typed'
  | 'menu'
  | 'suggestion'
  | 'programmatic';

export type BridgeCommandType = 'prompt' | 'local' | 'local-jsx';

export type BridgeCommandTypeResolver =
  | BridgeCommandType
  | ((
      args: string,
      context: {
        input: string;
        command: SlashCommand;
      },
    ) => BridgeCommandType);

// The standardized contract for any command in the system.
// システム内のすべてのコマンドに共通するインターフェース。
export interface SlashCommand {
  name: string;
  /**
   * Human-friendly label used by UI surfaces and routing. Command routing
   * matches against `name`, `displayName`, then `altNames` in order via
   * `findCommandByPart`. Typically sourced from a skill/plugin's frontmatter
   * `name:` (when present); falls back to `name` when omitted.
   */
  // 画面表示とコマンドの照合に使う読みやすい名前。
  // findCommandByPart は name、displayName、altNames の順に照合する。
  // 通常はスキルやプラグインのフロントマターの name: を使い、省略時は name に戻る。
  displayName?: string;
  altNames?: string[];
  description: string;
  hidden?: boolean;

  /** Register after regular commands, only when all names and aliases are available. */
  // 通常のコマンドを登録し、すべての名前と別名が空いていることを確認してから登録する。
  fallback?: boolean;

  kind: CommandKind;

  /**
   * Controls whether the command auto-executes when selected with Enter.
   *
   * If true, pressing Enter on the suggestion will execute the command immediately.
   * If false or undefined, pressing Enter will autocomplete the command into the prompt window.
   */
  // 候補を選んで Enter を押した場合に、直ちに実行するかどうか。
  // true ならその場で実行し、false または undefined ならプロンプトへの補完だけを行う。
  autoExecute?: boolean;

  /**
   * Whether this command can be safely executed while the agent is busy (e.g. streaming a response).
   */
  // 応答のストリーミング中など、エージェントの処理中にも安全に実行できるかどうか。
  isSafeConcurrent?: boolean;

  /**
   * If true, the command is an instant UI toggle that runs without setting
   * isProcessing, adding to conversation history, or triggering the loading
   * indicator. The action is executed synchronously and the processor returns
   * immediately.
   */
  // true なら画面を即時に切り替える操作として同期実行し、直ちに戻る。
  // isProcessing の設定、会話履歴への追加、読み込み中の表示は行わない。
  isInstant?: boolean;

  // Optional metadata for plugin commands
  // プラグインコマンドの任意のメタデータ。
  pluginName?: string;

  // Optional metadata for MCP commands
  // MCP コマンドの任意のメタデータ。
  mcpServerName?: string;

  // Optional metadata for prompt-style dynamic commands.
  // プロンプト形式の動的コマンドの任意のメタデータ。
  hasUserSpecifiedDescription?: boolean;
  whenToUse?: string;
  progressMessage?: string;
  contentLength?: number;
  source?: string;
  loadedFrom?: string;
  workflow?: {
    source: string;
    pluginName?: string;
    pluginManifest?: unknown;
    pluginRepository?: string;
    pluginPath?: string;
  };

  // The action to run. Optional for parent commands that only group sub-commands.
  // 実行するアクション。
  // サブコマンドをまとめるだけの親コマンドでは省略できる。
  action?: (
    context: CommandContext,
    args: string, // TODO: Remove args. CommandContext now contains the complete invocation.（呼び出し情報の全体が CommandContext に入ったため、別引数の args は今後削除する。）
  ) =>
    | void
    | SlashCommandActionReturn
    | Promise<void | SlashCommandActionReturn>;

  // Strings use the same text for display and insertion. Objects can display a
  // friendly label while inserting a canonical value.
  // 文字列は表示と入力への挿入に同じテキストを使う。
  // オブジェクトなら画面に読みやすいラベルを出し、入力には正式な値を挿入できる。
  completion?: (
    context: CommandContext,
    partialArg: string,
  ) =>
    | Promise<
        Array<string | { label: string; value: string; description?: string }>
      >
    | Array<string | { label: string; value: string; description?: string }>;

  /**
   * Whether to show the loading indicator while fetching completions.
   * Defaults to true. Set to false for fast completions to avoid flicker.
   */
  // 補完候補の取得中に読み込み表示を出すかどうか。
  // 既定は true。
  // 取得が速い場合は false にすればちらつきを防げる。
  showCompletionLoading?: boolean;

  /**
   * Whether the command expects arguments.
   * If false, and the command is a subcommand, the command parser may treat
   * any following text as arguments for the parent command instead of this subcommand,
   * provided the parent command has an action.
   * Defaults to true.
   */
  // コマンドが引数を想定しているかどうか。
  takesArgs?: boolean;

  /** Hint text for command arguments, displayed as dim text after the command name. */
  // コマンド名の後ろに薄い色で表示する、引数のヒント。
  argumentHint?: string;

  /** Named argument list for progressive hint display (e.g., ['source', 'dest']). */
  // 段階的にヒントを出すための引数名の一覧。
  // 例は ['source', 'dest']。
  argNames?: string[];

  /**
   * If true, the user's input text will not be added to the conversation feed
   * when this command is executed. Useful for transient dialogs like /btw.
   */
  // true ならコマンドの実行時に入力を会話の表示に追加しない。
  // /btw などの一時的なダイアログで使う。
  hideInput?: boolean;

  /**
   * Keep the command visible in the conversation feed without persisting its
   * input as transcript context. Session-navigation commands use this because
   * their input belongs to the UI transition, not either conversation chain.
   */
  // コマンド自体は会話に表示し、入力はトランスクリプトのコンテキストとして保存しない。
  // セッション移動のコマンドは、切り替え前後のどちらの会話にも属さない UI 操作なので、この形を使う。
  omitInputFromTranscript?: boolean;

  /**
   * Runtime behavior when invoked from Remote Control / bridge input.
   * Mirrors cc command types: prompt commands are safe, local commands need an
   * allowlist, and local-jsx commands are blocked because they require TUI.
   */
  // リモート制御やブリッジの入力から呼ぶ際の動作。
  // cc の分類と同様、prompt コマンドは実行でき、local コマンドには許可リストが必要で、TUI に依存する local-jsx コマンドは実行できない。
  bridgeCommandType?: BridgeCommandTypeResolver;

  /**
   * Startup gates that must be ready before this command action runs.
   * The active mode policy owns how these gates are waited on.
   */
  // アクションの実行前に準備が完了している必要がある起動時の条件。
  // 待機の方法は現在のモードの方針で決める。
  requiredStartupGates?: ConfigStartupGate[];

  subCommands?: SlashCommand[];
}
