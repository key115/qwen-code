/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PartListUnion } from '@google/genai';
import {
  MAX_STACKED_SKILLS,
  parseSlashCommand,
  parseStackedSlashCommands,
} from './ui/commands/commands.js';
import {
  Logger,
  uiTelemetryService,
  type Config,
  type GoalStateCause,
  type GoalStateResponse,
  type ToolArtifact,
  createDebugLogger,
  recordSkillInvocation,
} from '@qwen-code/qwen-code-core';
import { CommandService } from './services/CommandService.js';
import type { ICommandLoader } from './services/types.js';
import { commandRestrictionNames } from './services/commandUtils.js';
import { BuiltinCommandLoader } from './services/BuiltinCommandLoader.js';
import { BundledSkillLoader } from './services/BundledSkillLoader.js';
import { FileCommandLoader } from './services/FileCommandLoader.js';
import { SavedWorkflowLoader } from './services/saved-workflow-loader.js';
import { McpPromptLoader } from './services/McpPromptLoader.js';
import {
  recordAutoSkillCommandUsage,
  SkillCommandLoader,
} from './services/SkillCommandLoader.js';
import {
  type CommandContext,
  CommandKind,
  type GoalCommandOperation,
  type SlashCommand,
  type SlashCommandActionReturn,
  type ExecutionMode,
  type NonInteractiveSlashCommandPolicy,
} from './ui/commands/types.js';
import { createNonInteractiveUI } from './ui/noninteractive/nonInteractiveUi.js';
import type {
  ContextCompressionMeta,
  ContextCompressionNotice,
  HistoryItemWithoutId,
} from './ui/types.js';
import type { LoadedSettings } from './config/settings.js';
import type { SessionStatsState } from './ui/contexts/SessionContext.js';
import { t } from './i18n/index.js';
import {
  isSshSessionCommandAllowed,
  SSH_SLASH_COMMAND_POLICY,
} from './acp-integration/ssh-workspace-guards.js';
import {
  appendUserPromptExpansionAdditionalContext,
  formatUserPromptExpansionBlockedMessage,
  serializeUserPromptExpansionPrompt,
} from './utils/userPromptExpansionHook.js';

// 【補足】このファイルの役割: 非対話モード（`qwen -p ...` などのヘッドレス実行、stream-json）と
// ACP モード（IDE やデーモンから駆動されるセッション）で、`/command` 形式のスラッシュコマンドを解決・実行する。
// 対話 TUI 版の処理は ui/hooks/slashCommandProcessor.ts にあり、こちらは UI 無しで同じコマンド群を動かすための版。
// 主な呼び出し元:
// - packages/cli/src/nonInteractiveCli.ts（ヘッドレス実行で入力が '/' で始まる場合）
// - packages/cli/src/acp-integration/session/Session.ts（ACP セッションのプロンプト処理・利用可能コマンド一覧）
// - packages/cli/src/nonInteractive/control/controllers/systemController.ts（コマンド一覧の提供）
// 処理の流れ（handleSlashCommand）:
// 1. 各種ローダー（組み込み・スキル・ファイル定義・MCP プロンプト・ワークフロー・Mod）からコマンドを読み込む
// 2. 無効化設定・実行ポリシー（SSH ワークスペース等）・実行モードで絞り込む
// 3. 入力を解析し、スタックされたスキル（/a /b 本文）か単一コマンドかで分岐して action を実行
// 4. action の戻り値（SlashCommandActionReturn）を非対話向けの結果型に変換して返す

const debugLogger = createDebugLogger('NON_INTERACTIVE_COMMANDS');

// 【補足】CommandService.create() が返す Promise の中身の型。Awaited<ReturnType<...>> は
// 「関数の戻り値型から Promise を剥がした型」を取り出す型演算（Java には直接の対応物が無い）。
type CommandServiceInstance = Awaited<ReturnType<typeof CommandService.create>>;

// 【補足】スキル利用の記録（テレメトリ）に使う名前。スキル由来のコマンドなら元のスキル名、それ以外はコマンド名。
function getSkillCommandName(command: SlashCommand): string {
  return command.skillDetail?.name ?? command.name;
}

// 【補足】実行ポリシーでこのコマンドが許可されるか。
// - SSH ワークスペース用ポリシーなら、SSH で許可されたコマンドかを先に確認
// - ポリシーが無い、または組み込み（BUILT_IN）以外のコマンドは許可
// - `/clear` はセッションリセットが許可されている場合のみ
// - それ以外は禁止リスト（blockedBuiltinCommandNames）に含まれなければ許可
// Pick<SlashCommand, 'kind' | 'name'> は SlashCommand から kind と name だけを取り出した型（必要最小限の引数にする）。
export function isCommandAllowedByPolicy(
  command: Pick<SlashCommand, 'kind' | 'name'>,
  policy?: NonInteractiveSlashCommandPolicy,
): boolean {
  if (
    policy === SSH_SLASH_COMMAND_POLICY &&
    !isSshSessionCommandAllowed(command)
  )
    return false;
  if (!policy || command.kind !== CommandKind.BUILT_IN) return true;
  if (command.name === 'clear' && !policy.allowSessionReset) return false;
  return !policy.blockedBuiltinCommandNames.includes(command.name);
}

/**
 * Result of handling a slash command in non-interactive mode.
 *
 * Supported types:
 * - 'submit_prompt': Submits content to the model (supports all modes)
 * - 'message': Returns a single message (supports non-interactive JSON/text only)
 * - 'stream_messages': Streams multiple messages (supports ACP only)
 * - 'goal_control': Returns the canonical Goal control result
 * - 'unsupported': Command cannot be executed in this mode
 * - 'no_command': No command was found or executed
 *
 * 日本語
 * 非対話モードでスラッシュコマンドを処理した結果。
 *
 * サポートする種類:
 * - 'submit_prompt': 内容をモデルへ送信する（全モード対応）
 * - 'message': 単一メッセージを返す（非対話の JSON/テキスト出力のみ対応）
 * - 'stream_messages': 複数メッセージをストリームで返す（ACP のみ対応）
 * - 'goal_control': 正規形の Goal 制御結果を返す
 * - 'unsupported': このモードではコマンドを実行できない
 * - 'no_command': コマンドが見つからなかった、または実行されなかった
 *
 * 【補足】`type` プロパティで分岐する判別可能ユニオン（discriminated union）に、`& { resolvedCommand? }`
 * （交差型）で全バリアント共通のフィールドを足している。呼び出し側は `switch (result.type)` で安全に分岐できる。
 */
export type NonInteractiveSlashCommandResult = (
  | {
      type: 'submit_prompt';
      content: PartListUnion;
      outputHistoryItems?: HistoryItemWithoutId[];
      /** Per-turn model id (e.g. inline `/model <id> <prompt>`); no session change. （このターンだけ使うモデル id。例: インラインの `/model <id> <prompt>`。セッションの設定は変えない） */
      modelOverride?: string;
      refreshContextFilesOnWrite?: boolean;
      /**
       * Warning text when more `/skill` tokens were stacked than
       * MAX_STACKED_SKILLS. The prompt still runs; consumers surface this as a
       * warning, never as an error.
       *
       * 日本語
       * MAX_STACKED_SKILLS を超える数の `/skill` トークンが積み重ねられたときの警告文。
       * プロンプト自体は実行される。利用側はこれを警告として表示し、決してエラーにはしない。
       */
      stackedSkillOverflow?: string;
    }
  | {
      type: 'message';
      messageType: 'info' | 'warning' | 'error';
      content: string;
      artifacts?: ToolArtifact[];
      outputHistoryItems?: HistoryItemWithoutId[];
    }
  | {
      type: 'stream_messages';
      messages: AsyncGenerator<
        {
          messageType: 'info' | 'warning' | 'error';
          content: string;
          /** See {@link ContextCompressionMeta}; set by the compression commands. （圧縮コマンドが設定するコンテキスト圧縮のメタ情報） */
          contextCompression?: ContextCompressionMeta;
          /** See {@link ContextCompressionNotice}; the note keeps its own key. （圧縮に関する通知。通知は独自のキーで保持する） */
          contextCompressionNotice?: ContextCompressionNotice;
        },
        void,
        unknown
      >;
    }
  | {
      type: 'goal_control';
      operation: GoalCommandOperation;
      response: GoalStateResponse;
      cause?: GoalStateCause;
    }
  | {
      type: 'unsupported';
      reason: string;
      originalType: string;
    }
  | {
      type: 'no_command';
    }
) & {
  /** Present when a command was resolved and executed. （コマンドが解決・実行されたときだけ存在する） */
  resolvedCommand?: ResolvedSlashCommandInfo;
};

/**
 * The command the processor actually resolved the input to — shadowing-aware.
 * Callers that gate behavior on "which command ran" (e.g. the ACP recording
 * gate for the built-in `advisor`) must use this, not the raw input token:
 * a user-defined command named `advisor` shadows the built-in.
 *
 * 日本語
 * プロセッサが入力を実際に解決した先のコマンド（同名コマンドによる上書き＝シャドーイングを考慮済み）。
 * 「どのコマンドが実行されたか」で挙動を切り替える呼び出し側（例: 組み込み `advisor` に対する
 * ACP の記録ゲート）は、生の入力トークンではなくこれを使うこと: `advisor` という名前の
 * ユーザー定義コマンドは組み込みコマンドを覆い隠すため。
 */
export interface ResolvedSlashCommandInfo {
  name: string;
  kind: CommandKind;
}

/**
 * Converts a SlashCommandActionReturn to a NonInteractiveSlashCommandResult.
 *
 * Only the following result types are supported in non-interactive mode:
 * - submit_prompt: Submits content to the model (all modes)
 * - message: Returns a single message (non-interactive JSON/text only)
 * - stream_messages: Streams multiple messages (ACP only)
 * - goal_control: Returns a canonical Goal control result
 *
 * All other result types are converted to 'unsupported'.
 *
 * 日本語
 * SlashCommandActionReturn を NonInteractiveSlashCommandResult に変換する。
 *
 * 非対話モードでサポートする結果の種類は次のとおり:
 * - submit_prompt: 内容をモデルへ送信する（全モード）
 * - message: 単一メッセージを返す（非対話の JSON/テキスト出力のみ）
 * - stream_messages: 複数メッセージをストリームで返す（ACP のみ）
 * - goal_control: 正規形の Goal 制御結果を返す
 *
 * それ以外の結果はすべて 'unsupported' に変換される。
 *
 * @param result The result from executing a slash command action（スラッシュコマンドの action を実行した結果）
 * @returns A NonInteractiveSlashCommandResult describing the outcome（結果を表す NonInteractiveSlashCommandResult）
 */
function handleCommandResult(
  result: SlashCommandActionReturn,
  outputHistoryItems?: HistoryItemWithoutId[],
): NonInteractiveSlashCommandResult {
  switch (result.type) {
    case 'submit_prompt':
      return {
        type: 'submit_prompt',
        content: result.content,
        ...(result.modelOverride
          ? { modelOverride: result.modelOverride }
          : {}),
        ...(result.refreshContextFilesOnWrite
          ? { refreshContextFilesOnWrite: true }
          : {}),
        ...(outputHistoryItems?.length ? { outputHistoryItems } : {}),
      };

    case 'message':
      return {
        type: 'message',
        messageType: result.messageType,
        content: result.content,
        ...(result.artifacts?.length ? { artifacts: result.artifacts } : {}),
        ...(outputHistoryItems?.length ? { outputHistoryItems } : {}),
      };

    case 'stream_messages':
      return {
        type: 'stream_messages',
        messages: result.messages,
      };

    case 'goal_control':
      return {
        type: 'goal_control',
        operation: result.operation,
        response: result.response,
        ...(result.cause ? { cause: result.cause } : {}),
      };

    /**
     * Currently return types below are never generated due to the
     * whitelist of allowed slash commands in ACP and non-interactive mode.
     * We'll try to add more supported return types in the future.
     *
     * 日本語
     * 現状、以下の戻り値の種類は、ACP と非対話モードで許可されるスラッシュコマンドのホワイトリストにより
     * 生成されることはない。将来はサポートする種類を増やしていく予定。
     *
     * 【補足】tool/quit/dialog/load_history/confirm_* はいずれも対話 UI（ダイアログ表示や確認プロンプト）を
     * 前提とするため、UI の無いモードでは理由付きの 'unsupported' に変換する。
     */
    case 'tool':
      return {
        type: 'unsupported',
        reason:
          'Tool execution from slash commands is not supported in non-interactive mode.',
        originalType: 'tool',
      };

    case 'quit':
      return {
        type: 'unsupported',
        reason:
          'Quit command is not supported in non-interactive mode. The process will exit naturally after completion.',
        originalType: 'quit',
      };

    case 'dialog':
      return {
        type: 'unsupported',
        reason: `Dialog '${result.dialog}' cannot be opened in non-interactive mode.`,
        originalType: 'dialog',
      };

    case 'load_history':
      return {
        type: 'unsupported',
        reason:
          'Loading history is not supported in non-interactive mode. Each invocation starts with a fresh context.',
        originalType: 'load_history',
      };

    case 'confirm_shell_commands':
      return {
        type: 'unsupported',
        reason:
          'Shell command confirmation is not supported in non-interactive mode. Use YOLO mode or pre-approve commands.',
        originalType: 'confirm_shell_commands',
      };

    case 'confirm_action':
      return {
        type: 'unsupported',
        reason:
          'Action confirmation is not supported in non-interactive mode. Commands requiring confirmation cannot be executed.',
        originalType: 'confirm_action',
      };

    default: {
      // Exhaustiveness check
      // 網羅性チェック
      // 【補足】すべての case を処理していれば result はここで never 型になる。新しい type が追加されて
      // case を書き忘れると、never への代入がコンパイルエラーになり漏れに気付ける（Java の sealed + switch に近い）。
      const _exhaustive: never = result;
      return {
        type: 'unsupported',
        reason: `Unknown command result type: ${(_exhaustive as SlashCommandActionReturn).type}`,
        originalType: 'unknown',
      };
    }
  }
}

// 【補足】UserPromptExpansion フック（ユーザー設定のフックスクリプト）を発火させる。
// コマンドがプロンプトへ展開された後、モデルへ送る前に呼ばれ、フックは
// (a) 展開をブロックする（blockedResult にエラーメッセージ）、または (b) 追加コンテキストを付け足す、ことができる。
// フックが全無効、またはこのイベント用のフックが無ければ何もせず content をそのまま返す。
// `config.getDisableAllHooks?.()` の `?.()` は「メソッドが存在すれば呼ぶ」オプショナル呼び出し（テストダブル対策）。
async function fireUserPromptExpansionHook(
  config: Config,
  commandName: string,
  commandArgs: string,
  content: PartListUnion,
  signal: AbortSignal,
): Promise<{
  blockedResult?: NonInteractiveSlashCommandResult;
  content: PartListUnion;
}> {
  if (
    config.getDisableAllHooks?.() ||
    !(config.hasHooksForEvent?.('UserPromptExpansion') ?? false)
  ) {
    return { content };
  }

  const hookSystem = config.getHookSystem();
  if (!hookSystem) {
    return { content };
  }

  const output = await hookSystem.fireUserPromptExpansionEvent(
    commandName,
    commandArgs,
    serializeUserPromptExpansionPrompt(content),
    signal,
  );
  if (!output) {
    return { content };
  }

  const blockingError = output.getBlockingError();
  if (blockingError.blocked || output.shouldStopExecution()) {
    return {
      blockedResult: {
        type: 'message',
        messageType: 'error',
        content: formatUserPromptExpansionBlockedMessage(
          blockingError.reason || output.getEffectiveReason(),
        ),
      },
      content,
    };
  }

  return {
    content: appendUserPromptExpansionAdditionalContext(
      content,
      output.getAdditionalContext(),
    ),
  };
}

// 【補足】「モデルが呼び出せるコマンド」（スキル等をツールとして LLM から実行させる仕組み）を Config に登録する。
// - provider: モデルに見せるコマンド名と説明の一覧（ポリシーで許可されたものだけ）
// - executor: モデルがコマンドを指名したときに action を実行し、submit_prompt の内容を文字列で返す。
//   UserPromptExpansion フックでメッセージ付きでブロックされたら { error } を返す。
//   コマンドが見つからない・submit_prompt 以外の結果・その他のブロックでは null を返す。
// 最後に SkillManager に設定変更を通知し、スキル一覧を再構築させる。settings が無い場合は何もしない。
async function registerModelInvocableCommands(
  commandService: CommandServiceInstance,
  config: Config,
  executionMode: ExecutionMode,
  settings?: LoadedSettings,
  executionPolicy?: NonInteractiveSlashCommandPolicy,
): Promise<void> {
  if (!settings) {
    return;
  }

  config.setModelInvocableCommandsProvider(() =>
    commandService
      .getModelInvocableCommands()
      .filter((cmd) => isCommandAllowedByPolicy(cmd, executionPolicy))
      .map((cmd) => ({
        name: cmd.name,
        description: cmd.modelDescription ?? cmd.description,
      })),
  );

  config.setModelInvocableCommandsExecutor(
    async (name: string, args: string = '') => {
      const commands = commandService.getModelInvocableCommands();
      const cmd = commands.find(
        (candidate) =>
          candidate.name === name &&
          isCommandAllowedByPolicy(candidate, executionPolicy),
      );
      if (!cmd?.action) return null;
      const minimalContext = {
        executionMode,
        invocation: {
          raw: args ? `/${name} ${args}` : `/${name}`,
          name,
          args,
        },
        services: { config, settings, logger: null },
        ...(executionPolicy ? { executionPolicy } : {}),
      } as unknown as CommandContext;
      const result = await cmd.action(minimalContext, args);
      if (!result || result.type !== 'submit_prompt') return null;
      const hookSignal = new AbortController().signal;
      const hookResult = await fireUserPromptExpansionHook(
        config,
        name,
        args,
        result.content,
        hookSignal,
      );
      if (hookResult.blockedResult) {
        return hookResult.blockedResult.type === 'message'
          ? { error: hookResult.blockedResult.content }
          : null;
      }
      const content = hookResult.content;
      if (typeof content === 'string') return content;
      if (Array.isArray(content)) {
        return content
          .map((p) =>
            typeof p === 'string' ? p : ((p as { text?: string }).text ?? ''),
          )
          .join('');
      }
      return null;
    },
  );

  const skillManager =
    typeof config.getSkillManager === 'function'
      ? config.getSkillManager()
      : null;
  await skillManager?.notifyConfigChanged();
}

/**
 * Processes a slash command in a non-interactive environment.
 *
 * @param rawQuery The raw query string (should start with '/')
 * @param abortController Controller to cancel the operation
 * @param config The configuration object
 * @param settings The loaded settings
 * @param admitPrompt Runs UserPromptSubmit on `rawQuery` once, before a custom
 *   file command or skill (stacked skills included) can expand it. When it
 *   returns false nothing runs, and `rawQuery` comes back unexpanded as the
 *   prompt to submit, for the caller's send to block.
 * @returns A Promise that resolves to a `NonInteractiveSlashCommandResult` describing
 *   the outcome of the command execution.
 *
 * 日本語
 * 非対話環境でスラッシュコマンドを処理する。
 * - rawQuery: 生のクエリ文字列（'/' で始まるはず）
 * - abortController: 処理をキャンセルするためのコントローラー
 * - config: 設定オブジェクト / settings: 読み込み済みの設定
 * - admitPrompt: カスタムのファイルコマンドやスキル（スタックされたスキルを含む）が `rawQuery` を展開する前に、
 *   `rawQuery` に対して UserPromptSubmit を 1 回だけ実行する。false を返した場合は何も実行せず、
 *   `rawQuery` を展開しないまま送信用プロンプトとして返す（呼び出し側の送信処理でブロックさせるため）。
 * - 戻り値: コマンド実行の結果を表す `NonInteractiveSlashCommandResult` に解決される Promise。
 *
 * 【注意: 実装との差異】この JSDoc は handleSlashCommand の説明だが、直後に別の JSDoc
 * （NonInteractiveSlashCommandSessionHooks 用）が挟まっているため、エディタ上では handleSlashCommand に
 * 紐付かない。また実際の引数には sessionHooks / executionPolicy / modCommands もあるが @param に記載が無い。
 */
/**
 * Session-scoped callbacks a caller can expose to the commands it runs.
 * Only the ACP host supplies these: it keeps one long-lived session object
 * across `/clear`, so commands that switch sessions have to be able to tell
 * it to re-attach.
 *
 * 日本語
 * 呼び出し側が、実行するコマンドに公開できるセッション単位のコールバック。
 * これを渡すのは ACP ホストだけ: ACP ホストは `/clear` をまたいで 1 つの長寿命なセッションオブジェクトを
 * 保持するので、セッションを切り替えるコマンドはホストに再接続（re-attach）を指示できる必要がある。
 */
export interface NonInteractiveSlashCommandSessionHooks {
  /** @see CommandContext['session']['startNewSession'] （新しいセッション id への切り替えをホストへ通知する） */
  startNewSession?: (sessionId: string) => void;
  confirmAction?: CommandContext['confirmAction'];
}

export const handleSlashCommand = async (
  rawQuery: string,
  abortController: AbortController,
  config: Config,
  settings: LoadedSettings,
  sessionHooks?: NonInteractiveSlashCommandSessionHooks,
  executionPolicy?: NonInteractiveSlashCommandPolicy,
  modCommands?: ICommandLoader,
  admitPrompt?: () => Promise<boolean>,
): Promise<NonInteractiveSlashCommandResult> => {
  const trimmed = rawQuery.trim();
  if (!trimmed.startsWith('/')) {
    return { type: 'no_command' };
  }

  const sshWorkspace = Boolean(config.getExecutionEnvironment?.());
  if (sshWorkspace) executionPolicy = SSH_SLASH_COMMAND_POLICY;

  const isAcpMode = config.getExperimentalZedIntegration();
  const isInteractive = config.isInteractive();

  const executionMode: ExecutionMode = isAcpMode
    ? 'acp'
    : isInteractive
      ? 'interactive'
      : 'non_interactive';

  // Actions that need `admitPrompt` first, identified by the loader that
  // produced them: `CommandService` copies command objects, but keeps the
  // action, and workflows and Mods share the kind and source of file commands.
  // 先に `admitPrompt` を通す必要がある action を、それを生成したローダーで識別する: `CommandService` は
  // コマンドオブジェクトをコピーするが action（関数）はそのまま保つ。また、ワークフローや Mod は
  // ファイルコマンドと kind・source が同じなので、kind/source では区別できない。
  // 【補足】admitFrom() はローダーを包むデコレーターで、読み込んだコマンドの action 関数を WeakSet に登録する。
  // isAdmitted() は、実行予定のコマンドに登録済み action が含まれる場合だけ admitPrompt() を呼ぶ。
  // （関数オブジェクトの同一性で判定するので、WeakSet のキーにできる。WeakSet は GC を妨げない集合）
  const admittedActions = new WeakSet<NonNullable<SlashCommand['action']>>();
  const admitFrom = (loader: ICommandLoader): ICommandLoader =>
    admitPrompt
      ? {
          loadCommands: async (signal) => {
            const commands = await loader.loadCommands(signal);
            for (const command of commands) {
              if (command.action) admittedActions.add(command.action);
            }
            return commands;
          },
        }
      : loader;
  const isAdmitted = async (commands: readonly SlashCommand[]) =>
    !admitPrompt ||
    !commands.some(
      (command) => command.action && admittedActions.has(command.action),
    ) ||
    (await admitPrompt());

  // Load all commands to check if the command exists but is not allowed
  // 「存在はするが許可されていない」コマンドを判別できるよう、すべてのコマンドを読み込む
  // 【補足】SSH ワークスペースでは組み込みコマンドだけを読み込む（リモート環境でローカルのスキル等を使わせない）。
  const allLoaders = sshWorkspace
    ? [new BuiltinCommandLoader(config)]
    : [
        new McpPromptLoader(config),
        new BuiltinCommandLoader(config),
        admitFrom(new BundledSkillLoader(config)),
        admitFrom(new SkillCommandLoader(config)),
        new SavedWorkflowLoader(config),
        admitFrom(new FileCommandLoader(config)),
        ...(modCommands ? [modCommands] : []),
      ];

  // Build the disabled-command set (case-insensitive).
  // 無効化コマンドの集合を作る（大文字小文字を区別しない）。
  const disabledSlashCommandsRaw = config.getDisabledSlashCommands();
  const disabledNameSet = new Set<string>();
  for (const name of disabledSlashCommandsRaw) {
    const trimmed = name.trim();
    if (trimmed) disabledNameSet.add(trimmed.toLowerCase());
  }
  // The same matcher the gate below uses (`CommandService.create` filters with
  // it), so this surface can neither report a command as blocked when it isn't
  // nor stay silent when it is: a skill command's registry name carries the
  // extension prefix while an existing `slashCommands.disabled` entry may hold
  // the bare authored name.
  // 下のゲートと同じ判定関数（`CommandService.create` もこれで絞り込む）を使う。これにより、この画面が
  // ブロックされていないコマンドを「ブロック済み」と報告したり、ブロックされているのに黙っていたりしない:
  // スキルコマンドのレジストリ名には拡張機能の接頭辞が付くが、既存の `slashCommands.disabled` の項目は
  // 作者が書いた素の名前を持っている場合がある。
  const isDisabled = (
    cmd: Pick<SlashCommand, 'name' | 'altNames' | 'skillDetail'>,
  ) => commandRestrictionNames(cmd).some((name) => disabledNameSet.has(name));

  // Load the full command set (unfiltered by the denylist) so that the
  // fallback existence check below can distinguish a disabled command from a
  // truly unknown one. Without this, a disabled command would fall through to
  // `no_command` and be forwarded to the model as plain prompt text.
  // 下のフォールバックの存在確認で「無効化されたコマンド」と「本当に未知のコマンド」を区別できるよう、
  // （禁止リストで絞り込まない）全コマンド集合を読み込む。これが無いと、無効化されたコマンドが
  // `no_command` に落ち、ただのプロンプト文としてモデルへ転送されてしまう。
  // 【補足】無効化が 1 件も無ければ、2 回目の CommandService.create を省いて同じインスタンスを使う。
  const allCommandService = await CommandService.create(
    allLoaders,
    abortController.signal,
  );
  const commandService =
    disabledNameSet.size > 0
      ? await CommandService.create(
          allLoaders,
          abortController.signal,
          disabledNameSet,
        )
      : allCommandService;
  await registerModelInvocableCommands(
    commandService,
    config,
    executionMode,
    settings,
    executionPolicy,
  );
  const allCommands = allCommandService.getCommands();
  const filteredCommands = commandService
    .getCommandsForMode(executionMode)
    .filter(
      (cmd) =>
        !isDisabled(cmd) && isCommandAllowedByPolicy(cmd, executionPolicy),
    );

  // First, try to parse with filtered commands
  // まずは絞り込み済みのコマンドで解析を試みる
  const { commandToExecute, args } = parseSlashCommand(
    rawQuery,
    filteredCommands,
  );

  // Handle stacked skill invocations (e.g. /feat-dev /e2e-testing implement X)
  // スタックされたスキル呼び出しを処理する（例: /feat-dev /e2e-testing implement X）
  // 【補足】スキルが 2 つ以上並んでいる場合の処理:
  // 1. admitPrompt で許可されなければ、展開せずに生の入力をそのまま送信用に返す
  // 2. 各スキルの action を順に実行し、submit_prompt の内容を連結（最初の modelOverride を採用、
  //    refreshContextFilesOnWrite は OR、onComplete は全部まとめて順に呼ぶ）
  // 3. 残りの本文（remainingText）を末尾に追加し、UserPromptExpansion フックを 1 回だけ発火
  // 4. 結合したプロンプトを submit_prompt として返す（上限超過時は stackedSkillOverflow 警告付き）
  // `??=` は左辺が null/undefined のときだけ代入、`||=` は左辺が falsy のときだけ代入する演算子。
  const stackedResult = parseStackedSlashCommands(rawQuery, filteredCommands);
  if (stackedResult.skills.length >= 2) {
    if (!(await isAdmitted(stackedResult.skills))) {
      return { type: 'submit_prompt', content: [{ text: rawQuery }] };
    }
    const combinedContent: PartListUnion[] = [];
    let firstModelOverride: string | undefined;
    let refreshContextFilesOnWrite = false;
    const onCompleteCallbacks: Array<() => Promise<void>> = [];
    const successfulSkillCommands: SlashCommand[] = [];

    for (const skill of stackedResult.skills) {
      if (!skill.action) continue;
      const skillContext = {
        executionMode,
        ...(executionPolicy ? { executionPolicy } : {}),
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
      }

      const succeeded = skillResult?.type === 'submit_prompt';
      recordSkillInvocation(config, {
        skillName: getSkillCommandName(skill),
        success: succeeded,
      });
      if (succeeded) {
        successfulSkillCommands.push(skill);
      }
    }

    if (stackedResult.remainingText) {
      combinedContent.push([{ text: stackedResult.remainingText }]);
    }

    const mergedContent: PartListUnion = combinedContent.flat();

    const hookResult = await fireUserPromptExpansionHook(
      config,
      stackedResult.skills.map((s) => s.name).join(' '),
      stackedResult.remainingText,
      mergedContent,
      abortController.signal,
    );
    if (hookResult.blockedResult) {
      return hookResult.blockedResult;
    }
    for (const skill of successfulSkillCommands) {
      void recordAutoSkillCommandUsage(config, skill);
    }

    return {
      type: 'submit_prompt',
      content: hookResult.content,
      ...(firstModelOverride ? { modelOverride: firstModelOverride } : {}),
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
      ...(stackedResult.exceededMax
        ? {
            stackedSkillOverflow: `Only the first ${MAX_STACKED_SKILLS} skills were loaded. Additional /skill tokens were treated as prompt text.`,
          }
        : {}),
    };
  }

  if (!commandToExecute) {
    // Check if this is a known command that's just not allowed
    // 既知のコマンドだが許可されていないだけなのかを確認する
    const { commandToExecute: knownCommand } = parseSlashCommand(
      rawQuery,
      allCommands,
    );

    if (knownCommand) {
      // Derive the token the user actually typed (e.g. "about" when the
      // primary name is "status") to surface a helpful error message.
      // 分かりやすいエラーメッセージを出すため、ユーザーが実際に入力したトークンを取り出す
      // （例: 正式名が "status" でも、入力が "about" なら "about" を使う）。
      const typedToken =
        rawQuery.trim().substring(1).trim().split(/\s+/)[0] ??
        knownCommand.name;
      if (isDisabled(knownCommand)) {
        return {
          type: 'unsupported',
          reason: t(
            'The command "/{{command}}" is disabled by the current configuration.',
            { command: typedToken },
          ),
          originalType: 'filtered_command',
        };
      }
      if (!isCommandAllowedByPolicy(knownCommand, executionPolicy)) {
        return {
          type: 'unsupported',
          reason: t('The command "/{{command}}" is not available here.', {
            command: typedToken,
          }),
          originalType: 'unsupported_action',
        };
      }
      // Command exists but is not allowed in this mode
      // コマンドは存在するが、このモードでは許可されていない
      return {
        type: 'unsupported',
        reason: t('The command "/{{command}}" is not supported in this mode.', {
          command: typedToken,
        }),
        originalType: 'filtered_command',
      };
    }

    return { type: 'no_command' };
  }

  if (!commandToExecute.action) {
    return { type: 'no_command' };
  }

  const resolvedCommand: ResolvedSlashCommandInfo = {
    name: commandToExecute.name,
    kind: commandToExecute.kind,
  };

  // Not used by custom commands but may be in the future.
  // カスタムコマンドでは使われていないが、将来使われる可能性がある。
  // 【補足】コマンドに渡すセッション統計のダミー値（非対話では 1 回限りの実行とみなす）。
  const sessionStats: SessionStatsState = {
    sessionId: config?.getSessionId(),
    sessionStartTime: new Date(),
    metrics: config
      ? uiTelemetryService.getMetricsForSession(config.getSessionId())
      : uiTelemetryService.getMetrics(),
    lastPromptTokenCount: 0,
    promptCount: 1,
    userPromptCount: 1,
  };

  const logger = new Logger(config?.getSessionId() || '', config?.storage);

  // 【補足】非対話用のダミー UI を作り、コマンドが ui.addItem() で出力した履歴アイテムを配列に集める。
  // 集めたものは結果の outputHistoryItems として呼び出し側へ返る。
  const outputHistoryItems: HistoryItemWithoutId[] = [];
  const ui = createNonInteractiveUI();
  ui.addItem = (item) => {
    outputHistoryItems.push(item);
    return 0;
  };

  // 【補足】コマンド実行コンテキスト。abortSignal は `advisor` と組み込み `memory` にだけ渡す
  // （長時間実行し得るこれらのコマンドだけがキャンセルに対応している【推測】）。
  const context: CommandContext = {
    executionMode,
    ...(executionPolicy ? { executionPolicy } : {}),
    abortSignal:
      commandToExecute.name === 'advisor' ||
      (commandToExecute.kind === CommandKind.BUILT_IN &&
        commandToExecute.name === 'memory')
        ? abortController.signal
        : undefined,
    ...(sessionHooks?.confirmAction
      ? { confirmAction: sessionHooks.confirmAction }
      : {}),
    services: {
      config,
      settings,
      logger,
    },
    ui,
    session: {
      stats: sessionStats,
      sessionShellAllowlist: new Set(),
      ...(sessionHooks?.startNewSession
        ? { startNewSession: sessionHooks.startNewSession }
        : {}),
    },
    invocation: {
      raw: trimmed,
      name: commandToExecute.name,
      args,
    },
  };

  // 【補足】スキルコマンドの成否をテレメトリに 1 回だけ記録するためのクロージャ（二重記録防止フラグ付き）。
  const isSkillCommand = commandToExecute.kind === CommandKind.SKILL;
  let skillInvocationRecorded = false;
  const recordSkillCommandInvocation = (success: boolean) => {
    if (!isSkillCommand || skillInvocationRecorded) {
      return;
    }
    recordSkillInvocation(config, {
      skillName: getSkillCommandName(commandToExecute),
      success,
    });
    skillInvocationRecorded = true;
  };

  // 【補足】UserPromptSubmit で拒否されたら action を実行せず、生の入力を返して呼び出し側の送信でブロックさせる。
  if (!(await isAdmitted([commandToExecute]))) {
    return {
      type: 'submit_prompt',
      content: [{ text: rawQuery }],
      resolvedCommand,
    };
  }

  let result: SlashCommandActionReturn | void;
  try {
    result = await commandToExecute.action(context, args);
  } catch (error) {
    recordSkillCommandInvocation(false);
    throw error;
  }

  if (!result) {
    // Command executed but returned no result (e.g., void return)
    // コマンドは実行されたが結果が無い（例: void を返した）
    return {
      type: 'message',
      messageType: 'info',
      content: 'Command executed successfully.',
      resolvedCommand,
    };
  }

  // 【補足】モデルへ送るプロンプトになった場合だけ UserPromptExpansion フックを通す。ブロックされたら失敗として記録。
  if (result.type === 'submit_prompt') {
    let hookResult: Awaited<ReturnType<typeof fireUserPromptExpansionHook>>;
    try {
      hookResult = await fireUserPromptExpansionHook(
        config,
        commandToExecute.name,
        args,
        result.content,
        abortController.signal,
      );
    } catch (error) {
      recordSkillCommandInvocation(false);
      throw error;
    }
    if (hookResult.blockedResult) {
      recordSkillCommandInvocation(false);
      return { ...hookResult.blockedResult, resolvedCommand };
    }
    recordSkillCommandInvocation(true);
    void recordAutoSkillCommandUsage(config, commandToExecute);
    return {
      ...handleCommandResult(
        { ...result, content: hookResult.content },
        outputHistoryItems,
      ),
      resolvedCommand,
    };
  }

  // Handle different result types
  // その他の結果の種類を処理する
  return {
    ...handleCommandResult(result, outputHistoryItems),
    resolvedCommand,
  };
};

/**
 * Retrieves all available slash commands for the given execution mode.
 *
 * @param config The configuration object
 * @param abortSignal Signal to cancel the loading process
 * @param mode The execution mode to filter commands for. Defaults to 'acp'.
 * @returns A Promise that resolves to an array of SlashCommand objects
 *
 * 日本語
 * 指定した実行モードで利用可能なすべてのスラッシュコマンドを取得する。
 * - config: 設定オブジェクト / abortSignal: 読み込みをキャンセルするシグナル
 * - mode: コマンドを絞り込む実行モード。既定は 'acp'。
 * - 戻り値: SlashCommand オブジェクトの配列に解決される Promise。
 * 【補足】ACP クライアント（IDE）へのコマンド一覧通知などに使う。読み込み失敗時は空配列を返し、例外を外に出さない。
 */
export const getAvailableCommands = async (
  config: Config,
  abortSignal: AbortSignal,
  mode: ExecutionMode = 'acp',
  settings?: LoadedSettings,
  executionPolicy?: NonInteractiveSlashCommandPolicy,
  modCommands?: ICommandLoader,
): Promise<SlashCommand[]> => {
  try {
    const sshWorkspace = Boolean(config.getExecutionEnvironment?.());
    if (sshWorkspace) executionPolicy = SSH_SLASH_COMMAND_POLICY;
    const loaders = sshWorkspace
      ? [new BuiltinCommandLoader(config)]
      : [
          new McpPromptLoader(config),
          new BuiltinCommandLoader(config),
          new BundledSkillLoader(config),
          new SkillCommandLoader(config),
          new SavedWorkflowLoader(config),
          new FileCommandLoader(config),
          ...(modCommands ? [modCommands] : []),
        ];

    const disabledSlashCommands = config.getDisabledSlashCommands();
    const commandService = await CommandService.create(
      loaders,
      abortSignal,
      disabledSlashCommands.length > 0
        ? new Set(disabledSlashCommands)
        : undefined,
    );
    await registerModelInvocableCommands(
      commandService,
      config,
      mode,
      settings,
      executionPolicy,
    );
    return commandService
      .getCommandsForMode(mode)
      .filter((command) =>
        isCommandAllowedByPolicy(command, executionPolicy),
      ) as SlashCommand[];
  } catch (error) {
    // Handle errors gracefully - log and return empty array
    // エラーは穏便に処理する — ログに出して空配列を返す
    debugLogger.error('Error loading available commands:', error);
    return [];
  }
};
