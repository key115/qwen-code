/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スラッシュコマンド（`/help`、`/model` など）の共通型定義。
// - SlashCommand: 各コマンドが満たすべき「契約」（名前・説明・action・サブコマンドなど）。
// - CommandContext: action 実行時に渡される依存一式（設定・UI 操作・セッション情報）。
// - *ActionReturn: action の戻り値。`type` プロパティで種類を判別するユニオン型
//   （判別可能ユニオン / discriminated union。Java の sealed interface + instanceof 分岐に近い）。
// 戻り値は packages/cli/src/ui/hooks/slashCommandProcessor.ts の switch (result.type) で処理され、
// 非対話モード（packages/cli/src/nonInteractiveCliCommands.ts）や ACP（acp-integration/session/Session.ts）でも使われる。
// コマンド本体は packages/cli/src/services/BuiltinCommandLoader.ts などのローダーで収集される。
// なお `import type` は型情報だけを読み込む構文で、コンパイル後の JS には残らない。

import type { RestoreToolResponseBinding } from '../utils/restore-tool-response.js';
import type { MutableRefObject, ReactNode } from 'react';
import type { Content, PartListUnion } from '@google/genai';
import type {
  Config,
  GoalStateResponse,
  GoalStateCause,
  Logger,
  SessionListItem,
  ToolArtifact,
} from '@qwen-code/qwen-code-core';
import type {
  HistoryItemWithoutId,
  HistoryItem,
  HistoryItemBtw,
  ConfirmationRequest,
  ContextCompressionMeta,
  ContextCompressionNotice,
} from '../types.js';
import type { LoadedSettings } from '../../config/settings.js';
import type { UseHistoryManagerReturn } from '../hooks/useHistoryManager.js';
import type { SessionStatsState } from '../contexts/SessionContext.js';
import type {
  ExtensionUpdateAction,
  ExtensionUpdateStatus,
} from '../state/extensions.js';
import type { ExtensionRefreshState } from '../../config/extension-refresh-state.js';
import type { PeerMessaging } from '../../peerMessaging/peer-messaging.js';

// 【補足】非対話モード（ヘッドレス CLI / ACP）でスラッシュコマンドに許可する操作のポリシー。
// セッションのリセット、ワークスペース設定への書き込み、モデル選択の永続化の可否と、
// 実行を禁止する組み込みコマンド名の一覧を持つ。`readonly` は再代入不可（Java の final フィールドに相当）。
export interface NonInteractiveSlashCommandPolicy {
  readonly allowSessionReset: boolean;
  readonly allowWorkspaceSettingsWrite: boolean;
  readonly persistModelSelection: boolean;
  readonly blockedBuiltinCommandNames: readonly string[];
}

// Grouped dependencies for clarity and easier mocking
//
// 日本語
// 依存先をまとめ、参照関係を分かりやすくしてテストで差し替えやすくする。
export interface CommandContext {
  /**
   * Execution mode for the current invocation.
   *
   * - interactive: React/Ink UI mode
   * - non_interactive: non-interactive CLI mode (text/json)
   * - acp: ACP/Zed integration mode
   *
   * 日本語
   * 今回の呼び出しの実行モード。
   * - interactive: React/Ink による対話 UI モード
   * - non_interactive: 非対話 CLI モード（text/json 出力）
   * - acp: ACP（Agent Client Protocol）/Zed エディタ連携モード
   */
  executionMode?: 'interactive' | 'non_interactive' | 'acp';
  executionPolicy?: NonInteractiveSlashCommandPolicy;
  // Invocation properties for when commands are called.
  //
  // 日本語
  // コマンド実行時の呼び出し情報。
  invocation?: {
    /** The raw, untrimmed input string from the user. （前後の空白も含む、ユーザーが入力した元の文字列。） */
    raw: string;
    /** The primary name of the command that was matched. （一致したコマンドの正式名。） */
    name: string;
    /** The arguments string that follows the command name. （コマンド名の後に続く引数の文字列。） */
    args: string;
    /** The visible user history item owned by this invocation. （この呼び出しに対応する、表示中のユーザー履歴項目の ID。） */
    historyItemId?: number;
  };
  // Core services and configuration
  // コアのサービスと設定。
  services: {
    // TODO(abhipatel12): Ensure that config is never null.
    //
    // 日本語
    // 今後、config が常に非 null であることを保証する。
    config: Config | null;
    settings: LoadedSettings;
    logger: Logger | null;
    extensionRefreshState?: ExtensionRefreshState;
    /**
     * Present only when cross-session messaging is enabled and its socket
     * bound; `/peers` treats null as "the feature is off".
     *
     * 日本語
     * セッション間メッセージングが有効で、そのソケットのバインドに成功したときだけ存在する。
     * `/peers` は null を「機能がオフ」とみなす。
     */
    peerMessaging?: PeerMessaging | null;
  };
  // UI state and history management
  //
  // 日本語
  // UI の状態と履歴の管理。
  ui: {
    /** The current history items. （現在の履歴項目。） */
    history: HistoryItem[];
    /** Adds a new item to the history display. （履歴の表示に新しい項目を追加する。） */
    addItem: UseHistoryManagerReturn['addItem'];
    /** Clears all history items and the console screen. （すべての履歴項目とコンソール画面を消去する。） */
    clear: (sessionId?: string) => void;
    /** Clears transient assistant output before replacing conversation history. （会話履歴を置き換える前に、一時的なアシスタント出力を消去する。） */
    clearPendingState?: () => void;
    /**
     * Sets the transient debug message displayed in the application footer in debug mode.
     *
     * 日本語
     * デバッグモードでアプリのフッターに一時表示するメッセージを設定する。
     */
    setDebugMessage: (message: string) => void;
    /** The currently pending history item, if any. （現在保留中の履歴項目。なければ値はない。） */
    pendingItem: HistoryItemWithoutId | null;
    /**
     * Sets a pending item in the history, which is useful for indicating
     * that a long-running operation is in progress.
     *
     * 日本語
     * 履歴に保留中（pending）の項目を設定する。時間のかかる処理が進行中であることを示すのに使う。
     *
     * @param item The history item to display as pending, or `null` to clear.（保留中として表示する履歴項目。`null` なら消去。）
     */
    setPendingItem: (item: HistoryItemWithoutId | null) => void;
    /** The current btw side-question item rendered in the fixed bottom area. （画面下部の固定領域に表示する、現在の btw 横道質問の項目。） */
    btwItem: HistoryItemBtw | null;
    /** Sets the btw item independently of the main pendingItem. （メインの pendingItem とは独立に btw 項目を設定する。） */
    setBtwItem: (item: HistoryItemBtw | null) => void;
    /** Cancels a pending btw (aborts the in-flight API call and clears the btw area). （保留中の btw を取り消す。実行中の API 呼び出しを中断し、btw 領域を消去する。） */
    cancelBtw: () => void;
    /** Ref to the btw AbortController, set by btwCommand so cancelBtw can abort it. （btw 用 AbortController への参照。btwCommand が設定し、cancelBtw がそれを使って中断する。） */
    btwAbortControllerRef: MutableRefObject<AbortController | null>;
    /** Ref to whether the agent stream is currently idle (no model turn in flight). （エージェントのストリームが現在アイドル（モデルのターンが実行中でない）かどうかへの参照。） */
    isIdleRef: MutableRefObject<boolean>;
    /**
     * Loads a new set of history items, replacing the current history.
     *
     * 日本語
     * 新しい履歴項目一式を読み込み、現在の履歴を置き換える。
     *
     * @param history The array of history items to load.（読み込む履歴項目の配列。）
     * @param mode Expand existing rows without discarding live-only history.（'expand' なら、画面上にしかない履歴を捨てずに既存行を展開する。）
     */
    loadHistory: (history: HistoryItem[], mode?: 'expand') => void;
    /** Refreshes the static history display in Ink. （Ink の静的（Static）履歴表示を再描画する。） */
    refreshStatic: () => void;
    toggleVimEnabled: () => Promise<boolean>;
    setMemoryFileCount: (count: number) => void;
    reloadCommands: () => void | Promise<void>;
    setSessionName: (name: string | null) => void;
    extensionsUpdateState: Map<string, ExtensionUpdateStatus>;
    dispatchExtensionStateUpdate: (action: ExtensionUpdateAction) => void;
    addConfirmUpdateExtensionRequest: (value: ConfirmationRequest) => void;
  };
  // Session-specific data
  // セッション固有のデータ。
  session: {
    stats: SessionStatsState;
    /** A transient list of shell commands the user has approved for this session. （このセッションに限りユーザーが承認したシェルコマンドの一時的な一覧。） */
    sessionShellAllowlist: Set<string>;
    /** Reset session metrics and prompt counters for a fresh session. （新しいセッション用に、セッションの計測値とプロンプトカウンタをリセットする。） */
    startNewSession?: (sessionId: string) => void;
  };
  // Flag to indicate if an overwrite has been confirmed
  //
  // 日本語
  // 上書きが確認済みかどうかを示すフラグ。
  overwriteConfirmed?: boolean;
  /** Abort signal for cancelling long-running slash command operations via ESC. （時間のかかるスラッシュコマンド処理を ESC で取り消すための中断シグナル（AbortSignal）。） */
  abortSignal?: AbortSignal;
  // 【補足】ユーザーに Yes/No の確認を求め、結果を Promise<boolean> で返す関数。
  // slashCommandProcessor.ts では requestConfirmation() を呼ぶ実装が入る。
  confirmAction?: (title: string, content: string) => Promise<boolean>;
  /**
   * Protects a state change until dispatch settles. Returns false if the
   * command can no longer commit.
   *
   * 日本語
   * ディスパッチが完了するまで状態変更を保護する。コマンドがもう確定（commit）
   * できない場合は false を返す。
   * 【補足】slashCommandProcessor.ts の実装では、成功するとそのコマンドは ESC で
   * キャンセルできなくなる（セッション切替など後戻りできない処理の前に呼ぶ）。
   */
  beginCommit?: () => boolean;
}

/**
 * The return type for a command action that results in scheduling a tool call.
 *
 * 日本語
 * ツール呼び出しのスケジュールにつながるコマンドアクションの戻り値の型。
 * 【補足】slashCommandProcessor.ts の case 'tool' で処理され、toolName/toolArgs の
 * ツール呼び出しがスケジューラに渡される。
 */
export interface ToolActionReturn {
  type: 'tool';
  toolName: string;
  toolArgs: Record<string, unknown>;
  restoreResponseBinding?: RestoreToolResponseBinding;
}

/** The return type for a command action that results in the app quitting. （アプリの終了を要求するコマンドアクションの戻り値の型。） */
export interface QuitActionReturn {
  type: 'quit';
  messages: HistoryItem[];
}

/**
 * The return type for a command action that results in a simple message
 * being displayed to the user.
 *
 * 日本語
 * ユーザーへ単純なメッセージを表示するコマンドアクションの戻り値の型。
 */
export interface MessageActionReturn {
  type: 'message';
  messageType: 'info' | 'warning' | 'error';
  content: string;
  /** Files already written by the command; advisory metadata for ACP clients. （コマンドが既に書き出したファイル。ACP クライアント向けの参考メタデータ。） */
  artifacts?: ToolArtifact[];
}

// 【補足】`/goal` コマンドの操作種別。kind で判別するユニオン型で、set/edit のときだけ objective（目標文）を持つ。
// GoalControlActionReturn は slashCommandProcessor.ts の case 'goal_control' で処理される。
export type GoalCommandOperation =
  | { kind: 'status' }
  | { kind: 'set'; objective: string }
  | { kind: 'edit'; objective: string }
  | { kind: 'pause' }
  | { kind: 'resume' }
  | { kind: 'clear' };

export interface GoalControlActionReturn {
  type: 'goal_control';
  operation: GoalCommandOperation;
  response: GoalStateResponse;
  cause?: GoalStateCause;
}

/**
 * The return type for a command action that streams multiple messages.
 * Used for long-running operations that need to send progress updates.
 *
 * 日本語
 * 複数のメッセージを順次ストリーム出力するコマンドアクションの戻り値の型。
 * 進捗を逐次通知する必要がある長時間処理で使う。
 * 【補足】AsyncGenerator（async function* で作る非同期イテレータ）を受け取り、
 * 呼び出し側が for await で 1 件ずつ取り出して表示する。
 */
export interface StreamMessagesActionReturn {
  type: 'stream_messages';
  messages: AsyncGenerator<
    {
      messageType: 'info' | 'warning' | 'error';
      content: string;
      /**
       * Machine-readable companion to `content` for consumers that render the
       * message themselves. Only the compression commands set it.
       *
       * 日本語
       * メッセージを自前で描画する利用側向けの、`content` に対応する機械可読データ。
       * 設定するのは圧縮系コマンド（コンテキスト圧縮）だけ。
       */
      contextCompression?: ContextCompressionMeta;
      /**
       * Same, for the invocation note. A separate key on purpose: the two
       * frames merge into one block, where a shared key would be overwritten.
       *
       * 日本語
       * 上と同様のもので、呼び出し時の注記用。キーをあえて分けている。2 つのフレームは
       * 1 つのブロックに統合されるため、キーを共有すると上書きされてしまう。
       */
      contextCompressionNotice?: ContextCompressionNotice;
    },
    void,
    unknown
  >;
}

/**
 * The return type for a command action that needs to open a dialog.
 *
 * 日本語
 * ダイアログを開くコマンドアクションの戻り値の型。
 */
export interface OpenDialogActionReturn {
  type: 'dialog';

  /** Optional session ID to pass directly to the dialog handler (e.g., for /resume <id>). （ダイアログのハンドラーへ直接渡す任意のセッション ID。例: /resume <id>。） */
  sessionId?: string;

  /** Pre-filtered sessions for the picker (e.g., multiple title matches from /resume <title>). （選択画面用に事前に絞り込んだセッション。例: /resume <title> でタイトルが複数一致した場合。） */
  matchedSessions?: SessionListItem[];

  /** Optional session name for /branch — passed through to handleBranch. （/branch 用の任意のセッション名。handleBranch にそのまま渡される。） */
  name?: string;

  /**
   * Optional persist scope for model dialog — controls which settings file
   * the model selection is written to ('workspace' = project, 'user' = global).
   *
   * 日本語
   * モデルダイアログ用の任意の保存スコープ。モデル選択をどの設定ファイルに
   * 書き込むかを決める（'workspace' = プロジェクト、'user' = グローバル）。
   */
  persistScope?: 'workspace' | 'user';

  // 【補足】開くダイアログの種類。文字列リテラルのユニオン型なので、ここに無い値はコンパイルエラーになる
  // （Java の enum に近い使い方）。実際の表示は slashCommandProcessor.ts の case 'dialog' 内の
  // switch で各ダイアログを開く処理に振り分けられる。
  dialog:
    | 'help'
    | 'arena_start'
    | 'arena_select'
    | 'arena_stop'
    | 'arena_status'
    | 'auth'
    | 'theme'
    | 'editor'
    | 'settings'
    | 'statusline'
    | 'memory'
    | 'model'
    | 'fast-model'
    | 'advisor-model'
    | 'voice-model'
    | 'vision-model'
    | 'compaction-model'
    | 'image-model'
    | 'subagent_create'
    | 'subagent_list'
    | 'skills_manage'
    | 'trust'
    | 'permissions'
    | 'approval-mode'
    | 'effort'
    | 'output-style'
    | 'resume'
    | 'delete'
    | 'branch'
    | 'extensions_manage'
    | 'hooks'
    | 'mcp'
    | 'rewind'
    | 'diff'
    | 'stats';
}

/**
 * The return type for a command action that results in replacing
 * the entire conversation history.
 *
 * 日本語
 * 会話履歴全体の置き換えにつながるコマンドアクションの戻り値の型。
 * 【補足】history は画面表示用、clientHistory は LLM に送る会話履歴（@google/genai の Content 形式）で、
 * 2 種類の履歴を同時に差し替える。
 */
export interface LoadHistoryActionReturn {
  type: 'load_history';
  history: HistoryItemWithoutId[];
  clientHistory: Content[]; // The history for the generative client （生成 AI クライアント用の履歴）
}

/**
 * The return type for a command action that should immediately submit
 * content as a prompt to the model.
 *
 * 日本語
 * 内容を即座にプロンプトとしてモデルへ送信するコマンドアクションの戻り値の型。
 * 【補足】ユーザーが入力したのと同じ扱いでモデルにターンを開始させる。
 * スキルや `/statusline <説明>` など、LLM に作業を依頼するコマンドが返す。
 */
export interface SubmitPromptActionReturn {
  type: 'submit_prompt';
  content: PartListUnion;
  /** Optional callback invoked after the agent turn completes successfully. （エージェントのターンが正常に完了した後に呼ばれる任意のコールバック。） */
  onComplete?: () => Promise<void>;
  /** Refresh context-file-backed instructions after this prompt writes them. （このプロンプトがコンテキストファイルを書き込んだ後、それに基づく指示を再読み込みする。） */
  refreshContextFilesOnWrite?: boolean;
  /**
   * Optional per-turn model id. When set, this prompt (and any tool-call
   * continuations it spawns) runs on the given model without changing the
   * session's selected model or persisting anything; it auto-reverts on the
   * next user turn.
   *
   * 日本語
   * ターン単位の任意のモデル ID。指定すると、このプロンプト（とそこから派生するツール呼び出しの
   * 続き）は指定モデルで実行される。セッションで選択中のモデルは変えず、何も永続化しない。
   * 次のユーザーターンで自動的に元に戻る。
   */
  modelOverride?: string;
}

/**
 * The return type for a command action that needs to pause and request
 * confirmation for a set of shell commands before proceeding.
 *
 * 日本語
 * 処理を一時停止して複数のシェルコマンドの確認を求め、回答後に続けるコマンドアクションの戻り値の型。
 */
export interface ConfirmShellCommandsActionReturn {
  type: 'confirm_shell_commands';
  /** The list of shell commands that require user confirmation. （ユーザーの確認が必要なシェルコマンドの一覧。） */
  commandsToConfirm: string[];
  /** The original invocation context to be re-run after confirmation. （確認後に再実行する元の呼び出しコンテキスト。） */
  originalInvocation: {
    raw: string;
  };
}

// 【補足】任意の React ノードを確認プロンプトとして表示し、承認後に originalInvocation.raw を
// 再実行させる戻り値（slashCommandProcessor.ts の case 'confirm_action'）。再実行時は
// CommandContext.overwriteConfirmed が true になる。
export interface ConfirmActionReturn {
  type: 'confirm_action';
  /** The React node to display as the confirmation prompt. （確認プロンプトとして表示する React ノード。） */
  prompt: ReactNode;
  /** The original invocation context to be re-run after confirmation. （確認後に再実行する元の呼び出しコンテキスト。） */
  originalInvocation: {
    raw: string;
  };
}

// 【補足】action が返しうる全戻り値のユニオン型。呼び出し側は `type` で分岐し、
// TypeScript はその分岐内で型を自動的に絞り込む（型の絞り込み / narrowing）。
export type SlashCommandActionReturn =
  | ToolActionReturn
  | MessageActionReturn
  | StreamMessagesActionReturn
  | QuitActionReturn
  | OpenDialogActionReturn
  | LoadHistoryActionReturn
  | SubmitPromptActionReturn
  | GoalControlActionReturn
  | ConfirmShellCommandsActionReturn
  | ConfirmActionReturn;

// 【補足】コマンドの種別（どのローダーが作ったか）。BUILT_IN=組み込み、FILE=ユーザー/プロジェクトの
// コマンドファイル、MCP_PROMPT=MCP サーバーのプロンプト、SKILL=スキル。
// supportedModes 未指定時の既定モード決定（services/commandUtils.ts の getEffectiveSupportedModes()）にも使われる。
export enum CommandKind {
  BUILT_IN = 'built-in',
  FILE = 'file',
  MCP_PROMPT = 'mcp-prompt',
  SKILL = 'skill',
}

/**
 * Execution mode for a slash command invocation.
 * - interactive: React/Ink UI mode (terminal)
 * - non_interactive: headless CLI mode (text/JSON output)
 * - acp: ACP/Zed editor integration mode
 *
 * 日本語
 * スラッシュコマンド呼び出しの実行モード。
 * - interactive: React/Ink の UI モード（ターミナル）
 * - non_interactive: ヘッドレス CLI モード（テキスト/JSON 出力）
 * - acp: ACP/Zed エディタ連携モード
 */
export type ExecutionMode = 'interactive' | 'non_interactive' | 'acp';

/**
 * The source of a slash command, used for Help grouping, completion badges,
 * and ACP available-command metadata.
 *
 * Distinct from CommandKind: CommandKind drives loader logic (4 values);
 * CommandSource drives display and user mental model (5+ values).
 *
 * 日本語
 * スラッシュコマンドの出どころ。ヘルプのグループ分け、補完のバッジ、
 * ACP の利用可能コマンドのメタデータに使う。
 *
 * CommandKind とは別物: CommandKind はローダーの処理を左右する（4 値）。
 * CommandSource は表示とユーザーの捉え方を左右する（5 値以上）。
 */
export type CommandSource =
  | 'builtin-command' // BuiltinCommandLoader （組み込みコマンド）
  | 'bundled-skill' // BundledSkillLoader （同梱スキル）
  | 'skill-dir-command' // FileCommandLoader (user/project, no extensionName) （ユーザー/プロジェクト、extensionName なし）
  | 'plugin-command' // FileCommandLoader (extension, extensionName set) （拡張機能、extensionName あり）
  | 'mcp-prompt' // McpPromptLoader （MCP サーバーのプロンプト）
  | 'workflow-command'; // SavedWorkflowLoader (.qwen/workflows/<name>.js) （保存済みワークフロー）
// Reserved for future loaders (not implemented in Phase 1):
// | 'plugin-skill'
// | 'dynamic-skill'
// 日本語: 将来のローダー用に予約済み（Phase 1 では未実装）: 'plugin-skill'、'dynamic-skill'。
// 【補足】上の各値の行末コメントは、その値を設定するローダー名。

// 【補足】コマンドの出どころの詳細（ユーザー/プロジェクト/拡張機能など）。
// sourceLabel と違いローカライズされない安定値なので、プログラム上の判定に使う。
export type CommandSourceDetail =
  | 'user'
  | 'project'
  | 'custom'
  | 'extension'
  | 'plugin';

// 【補足】引数補完（completion）の候補 1 件。value が実際に挿入される文字列、label/description は表示用。
export interface CommandCompletionItem {
  value: string;
  label?: string;
  description?: string;
  /** Whether the completion represents a directory path. When true, handleAutocomplete should NOT append a trailing space so the user can continue tab-completing deeper into the directory tree. （補完候補がディレクトリパスかどうか。true の場合、ユーザーがさらに深い階層へタブ補完を続けられるよう、handleAutocomplete は末尾に空白を付けない。） */
  isDirectory?: boolean;
}

// The standardized contract for any command in the system.
//
// 日本語
// システム内のすべてのコマンドに共通するインターフェース。
export interface SlashCommand {
  name: string;
  altNames?: string[];
  description: string;
  hidden?: boolean;
  /** Higher values win when slash completion candidates have comparable match quality. （スラッシュ補完の候補の一致度が同程度のとき、値が大きい方が優先される。） */
  completionPriority?: number;

  kind: CommandKind;

  // Optional metadata for extension commands
  // 拡張機能（extension）のコマンド用の任意メタデータ。
  extensionName?: string;

  // ── Phase 1: source & execution type ──────────────────────────────────
  // （フェーズ 1: 出どころと実行種別）
  /**
   * The source of this command. Set by the Loader, not by the command itself.
   * Will replace CommandKind as the canonical source identifier in a future phase.
   *
   * 日本語
   * このコマンドの出どころ。コマンド自身ではなくローダーが設定する。
   * 将来のフェーズで、正式な出どころ識別子として CommandKind を置き換える予定。
   */
  source?: CommandSource;

  /**
   * Human-readable source label for display in Help, completion badges, etc.
   * - builtin-command → "Built-in"
   * - bundled-skill   → "Skill"
   * - skill-dir-command → "Custom"
   * - plugin-command  → "Plugin: <extensionName>"
   * - mcp-prompt      → "MCP: <serverName>"
   * Set by the Loader; may be overridden by the command itself.
   *
   * 日本語
   * ヘルプや補完バッジなどに表示する、人が読める出どころラベル（上記の対応表のとおり）。
   * ローダーが設定し、コマンド自身が上書きしてもよい。
   */
  sourceLabel?: string;

  /**
   * Stable, non-localized source detail for semantic routing and badges.
   * `sourceLabel` is user-visible display text and may be localized.
   *
   * 日本語
   * 意味に基づく振り分けやバッジ用の、ローカライズされない安定した出どころ詳細。
   * `sourceLabel` はユーザーに見せる表示文字列で、ローカライズされることがある。
   */
  sourceDetail?: CommandSourceDetail;

  // ── Phase 1: mode capability ───────────────────────────────────────────
  // （フェーズ 1: 対応モード）
  /**
   * Which execution modes this command is available in.
   * Explicit declaration is always authoritative. If omitted, the system falls
   * back to a conservative default based on CommandKind.
   * See getEffectiveSupportedModes() in commandUtils.ts for the full logic.
   *
   * 日本語
   * このコマンドが利用できる実行モード。明示的な宣言が常に優先される。
   * 省略時は CommandKind に基づく保守的な既定値になる。
   * 詳しいロジックは commandUtils.ts の getEffectiveSupportedModes() を参照。
   * 【補足】多くの組み込みコマンドは `['interactive'] as const` と書く。`as const` は
   * 配列を readonly のリテラル型として固定する構文（Java には直接の対応なし）。
   */
  supportedModes?: ExecutionMode[];

  /**
   * Whether the interactive UI may execute this command immediately while a
   * model response is streaming. Commands opt in only when they do not submit
   * a model turn or mutate conversation state owned by the active turn.
   *
   * 日本語
   * モデルの応答をストリーミング中でも、対話 UI がこのコマンドを即時実行してよいか。
   * モデルのターンを送信せず、実行中のターンが所有する会話状態も変更しないコマンドだけが
   * true にする（オプトイン）。
   */
  canRunDuringStreaming?: boolean;

  /** Whether Esc may abandon a running action. Defaults to true. （実行中のアクションを Esc で放棄してよいか。既定は true。） */
  canCancel?: boolean;

  // ── Phase 1: visibility ────────────────────────────────────────────────
  // （フェーズ 1: 可視性）
  /**
   * Whether users can invoke this command via a slash command.
   * Defaults to true for all commands.
   *
   * 日本語
   * ユーザーがスラッシュコマンドとして呼び出せるか。すべてのコマンドで既定は true。
   */
  userInvocable?: boolean;

  /**
   * Whether the model can invoke this command via a tool call.
   * Defaults to false. prompt-type commands (skills, file commands, MCP prompts)
   * should be true. Built-in commands must always be false.
   *
   * 日本語
   * モデルがツール呼び出し経由でこのコマンドを呼び出せるか。既定は false。
   * プロンプト型のコマンド（スキル、ファイルコマンド、MCP プロンプト）は true にすべき。
   * 組み込みコマンドは常に false でなければならない。
   */
  modelInvocable?: boolean;

  // ── Phase 3 reserved: UX metadata (defined now, unused until Phase 3) ─
  // （フェーズ 3 用に予約: UX メタデータ。定義だけ先行し、フェーズ 3 までは未使用）
  /**
   * Argument hint shown after the command name in the completion menu.
   * Example: "<model-id>" / "show|list|set <id>"
   *
   * 日本語
   * 補完メニューでコマンド名の後ろに表示する引数のヒント。
   */
  argumentHint?: string;

  /**
   * Whether command-picker clients should wait for additional user input before
   * submitting this command. Defaults are inferred from command metadata.
   *
   * 日本語
   * コマンド選択 UI を持つクライアントが、このコマンドを送信する前に追加の入力を
   * 待つべきか。既定値はコマンドのメタデータから推定される。
   */
  acceptsInput?: boolean;

  /**
   * When true, accepting this command from the slash auto-completion popup
   * (e.g. typing `/skil` and pressing Enter on the highlighted `skills`
   * suggestion) submits `/<name>` immediately rather than just inserting
   * the text and forcing a second Enter.
   *
   * Set this only on commands whose bare action takes no required argument
   * — typically commands whose action just opens a dialog. Commands with
   * subCommands or arg-based completion should leave this false so users
   * can navigate further.
   *
   * 日本語
   * true の場合、スラッシュ自動補完のポップアップからこのコマンドを確定すると
   * （例: `/skil` と入力し、強調された `skills` 候補で Enter）、テキストを挿入して
   * もう一度 Enter を押させるのではなく、`/<name>` を即座に送信する。
   *
   * 必須引数を取らないコマンド（典型的にはダイアログを開くだけのコマンド）にだけ設定する。
   * サブコマンドや引数補完を持つコマンドは、ユーザーがさらに先へ進めるよう false のままにする。
   */
  submitOnAccept?: boolean;

  /**
   * Describes when to use this command — injected into the model-visible
   * description for modelInvocable commands.
   *
   * 日本語
   * このコマンドをいつ使うべきかの説明。modelInvocable なコマンドでは、
   * モデルに見せる説明文に埋め込まれる。
   */
  whenToUse?: string;

  /**
   * Non-localized description reserved for model-visible metadata. Stays stable
   * across UI locale changes; `description` is what the UI surface renders.
   *
   * 日本語
   * モデル向けメタデータ専用の、ローカライズされない説明。UI の言語設定が変わっても
   * 変化しない。UI に表示されるのは `description` の方。
   */
  modelDescription?: string;

  /** Usage examples shown in Help and completion. （ヘルプや補完に表示する使用例。） */
  examples?: string[];

  /**
   * The documented `/name` of a saved-workflow command. `CommandService` may
   * rename an extension workflow on a collision; a `slashCommands.disabled`
   * entry written with this name still matches the renamed command.
   *
   * 日本語
   * 保存済みワークフローコマンドの、文書化された `/name`。CommandService は名前の衝突時に
   * 拡張機能のワークフローを改名することがあるが、この名前で書かれた
   * `slashCommands.disabled` のエントリは改名後のコマンドにも一致する。
   */
  workflowName?: string;

  /** Parsed skill metadata for skill-backed commands. Used by ACP clients. （スキルに基づくコマンド用の、解析済みスキルメタデータ。ACP クライアントが使う。） */
  skillDetail?: {
    name: string;
    // The manifest spelling when `name` carries an owner prefix; carried
    // because the extension-skill store and the manifest both key on it.
    // 日本語: `name` に所有者の接頭辞が付いている場合の、マニフェスト上の表記。
    // 拡張機能のスキルストアとマニフェストの両方がこの表記をキーにするため保持している。
    authoredName?: string;
    description?: string;
    body?: string;
    filePath?: string;
    level?: string;
    extensionName?: string;
  };

  // The action to run. Optional for parent commands that only group sub-commands.
  //
  // 日本語
  // 実行するアクション。サブコマンドをまとめるだけの親コマンドでは省略できる。
  action?: (
    context: CommandContext,
    args: string, // TODO: Remove args. CommandContext now contains the complete invocation.（呼び出し情報の全体が CommandContext に入ったため、別引数の args は今後削除する。）
  ) =>
    | void
    | SlashCommandActionReturn
    | Promise<void | SlashCommandActionReturn>;

  // Provides argument completion
  // 引数の補完候補を提供する（入力途中の引数 partialArg を受け取り、候補を非同期で返す）。
  completion?: (
    context: CommandContext,
    partialArg: string,
  ) => Promise<Array<string | CommandCompletionItem> | null>;

  // 【補足】サブコマンド（例: `/agents create`）。パーサーはコマンド名の後の語をサブコマンド名と照合し、
  // 一致すればそちらの action を実行する。
  subCommands?: SlashCommand[];
}
