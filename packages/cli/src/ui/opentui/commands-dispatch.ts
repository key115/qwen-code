/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Full-parity slash-command dispatch for the OpenTUI renderer (PR1 slice 5).
 *
 * `OpenTuiSlashDispatcher.handle` reproduces the ink
 * `useSlashCommandProcessor.handleSlashCommand` pipeline end to end against
 * the OpenTUI backend (`OpenTuiCommandHost`):
 *
 *  - the same guards ('/' or '?' prefix, no path-like input)
 *  - the same invocation echo item (skipped for /btw)
 *  - stacked skill handling (`/a /b prompt` merged into one submit)
 *  - ESC cancellation via an AbortController raced against the action
 *  - identical result mapping for every `SlashCommandActionReturn` kind:
 *    messages, all dialogs (routed by commands-registry.ts), quit, tool
 *    scheduling, load_history, submit_prompt (with user-prompt-expansion
 *    hooks), goal_control render rules, and both confirmation flows with
 *    their recursive re-invocation
 *  - identical telemetry (logSlashCommand) and chat-recording behavior,
 *    including the skip list and the recording-aware addItem wrapper
 *
 * The result is a neutral `OpenTuiDispatchOutcome` the OpenTUI backend
 * applies, where ink returned `SlashCommandProcessorResult` to AppContainer.
 *
 * 日本語
 * OpenTUI レンダラー向けの、ink 版と完全に同等なスラッシュコマンドのディスパッチ（PR1 スライス 5）。
 *
 * `OpenTuiSlashDispatcher.handle` は、ink の `useSlashCommandProcessor.handleSlashCommand`
 * のパイプラインを、OpenTUI バックエンド（`OpenTuiCommandHost`）に対して端から端まで再現する:
 *
 *  - 同じガード（'/' または '?' の接頭辞、パスのような入力は除外）
 *  - 同じ「呼び出しのエコー」アイテム（/btw ではスキップ）
 *  - スキルの積み重ね処理（`/a /b prompt` を 1 回の送信にまとめる）
 *  - AbortController をアクションと競争（race）させることによる ESC キャンセル
 *  - すべての `SlashCommandActionReturn` 種別に対する同一の結果マッピング:
 *    メッセージ、全ダイアログ（commands-registry.ts でルーティング）、quit、ツールの
 *    スケジュール、load_history、submit_prompt（user-prompt-expansion フック込み）、
 *    goal_control の表示ルール、そして再帰的な再呼び出しを伴う 2 種類の確認フロー
 *  - 同一のテレメトリ（logSlashCommand）とチャット記録の挙動（スキップリストと、
 *    記録を意識した addItem ラッパーを含む）
 *
 * 結果は OpenTUI バックエンドが適用する中立的な `OpenTuiDispatchOutcome` である
 * （ink では AppContainer に `SlashCommandProcessorResult` を返していた）。
 */

// 【補足】このファイルの役割:
// OpenTUI 版 TUI でユーザーが `/xxx` や `?xxx` を入力したときの「コマンド実行エンジン」。
// - opentui-app-shell.tsx が OpenTuiSlashDispatcher を生成し、slash-gateway.ts 経由で handle() が呼ばれる。
// - コマンド一覧は slash-dispatch.ts の loadInteractiveCommands で読み込み、
//   CommandContext は commands-context.ts の createOpenTuiCommandContext で作る。
// - コマンドの戻り値（SlashCommandActionReturn）を OpenTuiDispatchOutcome に変換して返し、
//   呼び出し側がダイアログ表示・プロンプト送信・ツール実行・終了などを行う。
// 加えて、拡張機能の変更通知（ExtensionRefreshState）の購読と、拡張機能コンテンツの
// 再読み込み（デバウンス付き）、起動直後のコマンドレジストリ未準備時のリトライも担う。
// ink 版 ui/hooks/slashCommandProcessor.ts と挙動を揃えることが最重要の設計方針。
import type { RestoreToolResponseBinding } from '../utils/restore-tool-response.js';
import type { PartListUnion } from '@google/genai';
import { createElement } from 'react';
import {
  createDebugLogger,
  logSlashCommand,
  makeSlashCommandEvent,
  recordSkillInvocation,
  SlashCommandStatus,
  ToolConfirmationOutcome,
} from '@qwen-code/qwen-code-core';
import {
  MessageType,
  type HistoryItem,
  type HistoryItemWithoutId,
  type Message,
} from '../types.js';
import {
  CommandKind,
  type CommandContext,
  type SlashCommand,
} from '../commands/types.js';
import { quitCommand } from '../commands/quitCommand.js';
import {
  MAX_STACKED_SKILLS,
  parseSlashCommand,
  parseStackedSlashCommands,
} from '../commands/commands.js';
import {
  hasSlashCommandPathSeparator,
  isBtwCommand,
  isPrivateBuiltinSlashCommand,
} from '../utils/commandUtils.js';
import { recordAutoSkillCommandUsage } from '../../services/SkillCommandLoader.js';
import {
  sanitizeTerminalText,
  stripUnsafeCharacters,
} from '../utils/textUtils.js';
import {
  ExtensionRefreshState,
  EXTENSION_RELOAD_FAILED_REASON,
} from '../../config/extension-refresh-state.js';
import { AppEvent } from '../../utils/events.js';
import { t } from '../../i18n/index.js';
import { refreshExtensionContentRuntime } from '../../config/extension-runtime-reload.js';
import { isPickerOnlyModelInvocation } from '../commands/modelCommand.js';
import { filterSubscriptionCommands } from '../commands/subscription-commands.js';
import {
  appendUserPromptExpansionAdditionalContext,
  formatUserPromptExpansionBlockedMessage,
  serializeUserPromptExpansionPrompt,
} from '../../utils/userPromptExpansionHook.js';
import type { RecentSlashCommand } from '../hooks/useSlashCompletion.js';
import { loadInteractiveCommands } from './slash-dispatch.js';
import { isExitInProgress } from './exit-lifecycle.js';
import {
  getInteractiveModSession,
  isModRecoveryCommand,
  MODS_FAILED_TO_INITIALIZE,
} from '../../services/interactive-mod-session.js';
import { ensureConfigInitialized, nextLivePromptId } from './live-session.js';
import { MessageSenderType } from '@qwen-code/qwen-code-core/core/logger.js';
import {
  collapseRewrite,
  REWRITE_CHANGED_PASTE,
  expandPendingPastePlaceholders,
  framePasteExpansion,
} from '../utils/paste-placeholders.js';
import { normalizeQuitSubmission } from './slash-gateway.js';
import {
  createOpenTuiCommandContext,
  type OpenTuiCommandHost,
  type OpenTuiCommandServices,
} from './commands-context.js';
import {
  routeDialogToOpenTui,
  type OpenTuiDialogRequest,
} from './commands-registry.js';
import {
  commandMessageItem,
  messageToHistoryItem,
  serializeHistoryItemForRecording,
  SLASH_COMMANDS_SKIP_RECORDING,
} from './commands-output.js';

const debugLogger = createDebugLogger('OPENTUI_SLASH_DISPATCH');

/**
 * Parity of the same-named sets and helper in slashCommandProcessor.ts:
 * commands whose bare invocation just opens a dialog (rather than
 * performing work) keep their echo out of the transcript.
 *
 * 日本語
 * slashCommandProcessor.ts の同名のセットとヘルパーと同等: 引数なしで呼ぶと
 * （作業をするのではなく）ダイアログを開くだけのコマンドは、その呼び出しのエコーを
 * トランスクリプト（会話履歴の表示）に残さない。
 *
 * 【補足】ROOTS 側はサブコマンド無しのルートコマンド単体で常に隠す集合、
 * BARE 側は「引数が空のとき」だけ隠す集合。
 */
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

// 【補足】入力されたコマンドの呼び出し行（例: "/theme"）を履歴に出さないかどうかを判定する。
// 組み込みコマンド（BUILT_IN）のみ対象。canonicalPath は別名解決後のコマンドパス（例: ['status', 'paths']）。
// 呼び出し元: このファイルの OpenTuiSlashDispatcher 内のエコー追加処理。
export function shouldHideSlashCommandInvocation(
  command: SlashCommand | undefined,
  canonicalPath: string[],
  args: string,
): boolean {
  if (command?.kind !== CommandKind.BUILT_IN) {
    return false;
  }

  // Bare-root match only: subcommands that produce output (e.g. `/status
  // paths`) keep their invocation like any other work-performing command.
  // ルートコマンド単体との一致のみ: 出力を生むサブコマンド（例: `/status paths`）は、
  // 他の作業系コマンドと同様に呼び出し行を残す。
  if (
    canonicalPath.length === 1 &&
    SLASH_COMMAND_ROOTS_HIDE_INVOCATION.has(canonicalPath[0] ?? '')
  ) {
    // NO_COLOR prevents the theme dialog from opening, so /theme prints
    // feedback instead and keeps its invocation like any work-performing
    // command.
    // NO_COLOR 環境変数があるとテーマダイアログは開かないので、/theme は代わりにフィードバックを
    // 出力する。そのため他の作業系コマンドと同様に呼び出し行を残す。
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

/** Neutral outcome the OpenTUI backend applies (ink: SlashCommandProcessorResult + dialog actions). （OpenTUI バックエンドが適用する中立的な結果。ink では SlashCommandProcessorResult ＋ ダイアログアクションに相当） */
// 【補足】kind を判別子とする判別可能ユニオン。
// - handled: コマンド内で処理完了（追加の動作なし）
// - schedule_tool: ツール呼び出しをスケジュールする（例: /restore、/setup-github）
// - submit_prompt: 生成したプロンプトを LLM に送信する（例: /commit、/init）
// - quit: アプリ終了（終了時に表示するメッセージ付き）
// - open_dialog: ダイアログを開く（request の内容は commands-registry.ts 参照）
// - refused: Mods のプロンプトフックが入力を拒否した（入力欄にテキストを戻す）
export type OpenTuiDispatchOutcome =
  | { kind: 'handled' }
  | {
      kind: 'schedule_tool';
      toolName: string;
      toolArgs: Record<string, unknown>;
      restoreResponseBinding?: RestoreToolResponseBinding;
    }
  | {
      kind: 'submit_prompt';
      content: PartListUnion;
      promptId?: string;
      onComplete?: () => Promise<void>;
      modelOverride?: string;
      /** ink parity: refresh memory when the turn writes a context file. （ink と同等: そのターンがコンテキストファイル（QWEN.md 等）を書き込んだらメモリを再読み込みする） */
      refreshContextFilesOnWrite?: boolean;
      /** What the Mods' prompt hooks attached to the `?`-form input. （Mods のプロンプトフックが `?` 形式の入力に付け加えた内容） */
      promptContext?: readonly string[];
    }
  | { kind: 'quit'; messages: HistoryItem[]; invocationItemId?: number }
  | { kind: 'open_dialog'; request: OpenTuiDialogRequest }
  /** Typed input the Mods' prompt hooks kept out; the composer gets it back. （Mods のプロンプトフックが通さなかった入力。入力欄（composer）に戻される） */
  | { kind: 'refused' };

/**
 * What the composer showed for a submission whose text frames its pastes:
 * the typed text with placeholders, and the pastes behind them.
 *
 * 日本語
 * 貼り付け（paste）を枠で囲んだテキストを送信したとき、入力欄（composer）に表示されていた内容:
 * プレースホルダー入りの入力テキストと、その裏にある貼り付け内容。
 *
 * 【補足】長い貼り付けは入力欄では `[Pasted text #1]` のようなプレースホルダーで表示され、
 * pasteExpansions がプレースホルダー → 実際の内容の対応表になる【推測】。
 */
export interface TypedInput {
  displayText?: string;
  pasteExpansions?: ReadonlyMap<string, string>;
}

/** What the Mods' prompt hooks made of `?`-form input. （Mods のプロンプトフックが `?` 形式の入力をどう扱ったか） */
// 【補足】書き換え後のテキスト（＋追加コンテキスト）か、拒否理由のどちらか。
// `'refused' in heard` のような in 演算子で分岐できる（プロパティの有無で型を絞り込む）。
type HeardPrompt =
  | { text: string; context?: readonly string[] }
  | { refused: string };

// 【補足】内部実行（run）のオプション。確認フローの再呼び出し時に引き継ぐ状態を含む。
// - recordRecall: ユーザーが直接入力した初回呼び出しか。true のときだけ `?` 形式のフック処理と
//   logger.logMessage（入力履歴の呼び戻し＝recall 用の記録）を行う。確認後の再呼び出しでは付けない
// - typed: 入力欄に表示されていた内容（貼り付けプレースホルダー付き）
// - oneTimeShellAllowlist: シェルコマンド確認で「今回だけ許可」されたコマンド集合
// - overwriteConfirmed: confirm_action で上書きが確認済みか
// - existingInvocationItemId: 再呼び出し時に既存のエコー行を再利用するための ID
// - wasIdleBeforeDispatch: ディスパッチ前に UI がアイドル（モデル応答中でない）だったか。
//   createOpenTuiCommandContext に渡され、確認後の再実行は外側の値を引き継ぐ
interface RunOptions {
  recordRecall?: boolean;
  typed?: TypedInput;
  oneTimeShellAllowlist?: Set<string>;
  overwriteConfirmed?: boolean;
  existingInvocationItemId?: number;
  wasIdleBeforeDispatch?: boolean;
}

/**
 * Parity of `hasUserPromptExpansionHooks` in slashCommandProcessor.ts.
 *
 * 日本語
 * slashCommandProcessor.ts の `hasUserPromptExpansionHooks` と同等。
 * 【補足】フックが全体無効化されておらず、UserPromptExpansion イベントのフックが登録されているかを判定する。
 * `!!config` は値を boolean に変換するイディオム。
 */
function hasUserPromptExpansionHooks(
  services: OpenTuiCommandServices,
): boolean {
  const config = services.config;
  return (
    !!config &&
    !config.getDisableAllHooks?.() &&
    (config.hasHooksForEvent?.('UserPromptExpansion') ?? false)
  );
}

const MAX_EXTENSION_CONTENT_REFRESH_PASSES = 5;
// How long the dispatch retry waits for the skill manager (created inside
// config.initialize()) before reloading the registry. Bounded so a config
// that never finishes initializing degrades to the "Unknown command"
// message instead of a stuck prompt.
//
// 日本語
// ディスパッチのリトライが、レジストリを再読み込みする前にスキルマネージャー
// （config.initialize() の中で作られる）を待つ時間。上限を設けることで、初期化が
// 終わらない config でもプロンプトが固まらず「Unknown command」メッセージに落ちる。
const STARTUP_REGISTRY_WAIT_MS = 15_000;
const STARTUP_REGISTRY_POLL_MS = 100;

// 【補足】拡張機能変更通知を「再表示（リプレイ）済み」の ExtensionRefreshState を覚えておく集合。
// WeakSet はキーへの弱参照なので、対象オブジェクトが不要になれば GC で自動的に消える。
// モジュールスコープ（ファイル全体で 1 つ）にあるため、ディスパッチャーが作り直されても重複通知しない。
const replayedExtensionRefresh = new WeakSet<ExtensionRefreshState>();

const REWRITE_CHANGED_COMMAND =
  'A prompt.submit hook rewrote this ?-form input into another command, so it did not run.';

// 【補足】スラッシュコマンドのディスパッチャー本体。
// opentui-app-shell.tsx でホスト（UI 操作の窓口）・サービス（config 等）・コマンド一覧を渡して生成される。
// activeCommand は実行中コマンドの中断制御（ESC キャンセル用の AbortController 等）を保持する。
export class OpenTuiSlashDispatcher {
  private activeCommand: {
    controller: AbortController;
    canCancel: boolean;
    committing: boolean;
  } | null = null;
  private recentCommands = new Map<string, RecentSlashCommand>();
  private readonly extensionRefreshState: ExtensionRefreshState;
  private readonly extensionRefreshListeners: Array<() => void> = [];
  private extensionContentRefreshTimer: ReturnType<typeof setTimeout> | null =
    null;
  private extensionContentRefreshRunning = false;
  private extensionContentRefreshPending = false;
  private startupRetryUsed = false;

  constructor(
    private readonly host: OpenTuiCommandHost,
    private readonly services: OpenTuiCommandServices,
    private commandList: readonly SlashCommand[],
  ) {
    // ink parity: the slash processor subscribes to the shared
    // ExtensionRefreshState (created once in gemini.tsx and also driving the
    // extension file watcher) so /reload-plugins and disk-driven reload
    // notices reach this renderer too. Without the shared instance every
    // dispatch would build a fresh fallback no watcher ever sees.
    //
    // 日本語
    // ink と同等: スラッシュプロセッサーは共有の ExtensionRefreshState（gemini.tsx で一度だけ作られ、
    // 拡張機能のファイルウォッチャーも駆動する）を購読するので、/reload-plugins やディスク変更による
    // 再読み込み通知がこのレンダラーにも届く。共有インスタンスが無いと、ディスパッチのたびに
    // どのウォッチャーからも見えない新しい代替インスタンスを作ってしまう。
    // 【注意: 実装との差異】gemini.tsx は現存せず、共有インスタンスを生成しているのは
    // packages/cli/src/llm.tsx（ExtensionFileWatcher にも同じインスタンスを渡している）。
    // 【補足】`constructor(private readonly host: ...)` はパラメータプロパティ構文で、
    // 引数宣言と同時に同名のフィールドを定義・代入する（Java でのフィールド宣言＋this.host = host の省略形）。
    this.extensionRefreshState =
      services.extensionRefreshState ?? new ExtensionRefreshState();
    this.subscribeToExtensionRefresh();
  }

  // 【補足】拡張機能関連の 2 種類のイベントを購読する:
  // 1. ExtensionRefreshNeeded: 「ディスク上の拡張機能が変わった」通知を履歴に INFO として出す
  // 2. ExtensionContentChanged: 250ms デバウンスしてからランタイムの再読み込みを実行
  // 解除処理は extensionRefreshListeners に積んでおき、dispose 時にまとめて呼ぶ。
  private subscribeToExtensionRefresh(): void {
    const refreshNeededListener = (reason?: unknown) => {
      this.host.addItem(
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
    this.extensionRefreshState.on(
      AppEvent.ExtensionRefreshNeeded,
      refreshNeededListener,
    );
    this.extensionRefreshListeners.push(() => {
      this.extensionRefreshState.off(
        AppEvent.ExtensionRefreshNeeded,
        refreshNeededListener,
      );
    });
    // The watcher starts during CLI startup, before this renderer mounts, and
    // markExtensionsChanged() latches instead of re-emitting — so subscribing
    // alone drops the one notice that tells the user to run /reload-plugins.
    // The latch outlives this dispatcher (only /reload-plugins clears it) and
    // the shell rebuilds the dispatcher whenever its host identity changes, so
    // the replay is keyed on the latch owner rather than the construction.
    // The latch keeps no reason, so a replay always reads as a plain change —
    // both wordings send the user to /reload-plugins either way.
    //
    // 日本語
    // ウォッチャーは CLI 起動中、このレンダラーがマウントされる前に開始し、
    // markExtensionsChanged() は再発火せずラッチ（状態を保持）する — そのため購読するだけでは、
    // ユーザーに /reload-plugins の実行を促す唯一の通知を取りこぼす。ラッチはこの
    // ディスパッチャーより長く生きる（クリアするのは /reload-plugins だけ）うえ、シェルはホストの
    // 同一性が変わるたびにディスパッチャーを作り直すので、リプレイは生成単位ではなくラッチの所有者を
    // キーにしている。ラッチは理由を保持しないので、リプレイは常に単純な変更として読まれる —
    // どちらの文言でもユーザーを /reload-plugins に誘導する。
    if (
      this.extensionRefreshState.needsExtensionRefresh() &&
      !replayedExtensionRefresh.has(this.extensionRefreshState)
    ) {
      replayedExtensionRefresh.add(this.extensionRefreshState);
      refreshNeededListener();
    }

    // ink's processor debounce ExtensionContentChanged by 250ms and then
    // re-runs the runtime refresh (command registry + extension content).
    // ink のプロセッサーは ExtensionContentChanged を 250ms でデバウンスし、その後
    // ランタイムの再読み込み（コマンドレジストリ＋拡張機能コンテンツ）を再実行する。
    // 【補足】デバウンス: 短時間に連続したイベントは最後の 1 回だけ処理する（タイマーを張り直す）。
    const contentChangedListener = () => {
      if (this.extensionContentRefreshTimer) {
        clearTimeout(this.extensionContentRefreshTimer);
      }
      this.extensionContentRefreshTimer = setTimeout(() => {
        this.extensionContentRefreshTimer = null;
        void this.runExtensionContentRefresh();
      }, 250);
    };
    this.extensionRefreshState.on(
      AppEvent.ExtensionContentChanged,
      contentChangedListener,
    );
    this.extensionRefreshListeners.push(() => {
      this.extensionRefreshState.off(
        AppEvent.ExtensionContentChanged,
        contentChangedListener,
      );
    });
  }

  // 【補足】拡張機能コンテンツのランタイム再読み込み。多重実行を防ぐため:
  // - 実行中に呼ばれたら pending フラグだけ立てて戻る
  // - 実行後に pending が立っていれば do...while でもう一周（最大 MAX_EXTENSION_CONTENT_REFRESH_PASSES 回）
  // - /reload-plugins 実行中、または完全なリロードが必要な状態なら何もしない（そちらに任せる）
  // 失敗時はエラーを履歴に出し、/reload-plugins の実行を促す。
  private async runExtensionContentRefresh(): Promise<void> {
    const config = this.services.config;
    if (!config) return;
    if (this.extensionContentRefreshRunning) {
      this.extensionContentRefreshPending = true;
      return;
    }
    this.extensionContentRefreshRunning = true;
    let refreshPasses = 0;
    try {
      do {
        if (refreshPasses >= MAX_EXTENSION_CONTENT_REFRESH_PASSES) {
          this.extensionContentRefreshPending = false;
          this.host.addItem(
            {
              type: MessageType.ERROR,
              text: 'Failed to refresh extension content: too many extension content changes are still pending. Run /reload-plugins to apply updates.',
            },
            Date.now(),
          );
          return;
        }
        refreshPasses++;
        this.extensionContentRefreshPending = false;
        if (this.extensionRefreshState.isReloadInProgress()) return;
        if (this.extensionRefreshState.needsExtensionRefresh()) return;
        await refreshExtensionContentRuntime({
          config,
          reloadCommands: () => this.loadCommands(),
        });
      } while (this.extensionContentRefreshPending);
    } catch {
      this.extensionContentRefreshPending = false;
      this.host.addItem(
        {
          type: MessageType.ERROR,
          text: 'Failed to refresh extension content. Run /reload-plugins to apply updates.',
        },
        Date.now(),
      );
    } finally {
      this.extensionContentRefreshRunning = false;
    }
  }

  /** Detaches the extension-refresh subscriptions (backend unmount). （拡張機能リフレッシュの購読を解除する。バックエンドのアンマウント時に呼ぶ） */
  dispose(): void {
    for (const off of this.extensionRefreshListeners) off();
    this.extensionRefreshListeners.length = 0;
    if (this.extensionContentRefreshTimer) {
      clearTimeout(this.extensionContentRefreshTimer);
      this.extensionContentRefreshTimer = null;
    }
  }

  // 【補足】`get xxx()` はゲッター（getter）で、呼び出し側は `dispatcher.commands` とプロパティのように参照する。
  get commands(): readonly SlashCommand[] {
    return this.commandList;
  }

  // 【補足】現在の認証方式で使えないサブスクリプション専用コマンドを除いた一覧。
  private get availableCommands(): readonly SlashCommand[] {
    return filterSubscriptionCommands(
      this.commandList,
      this.services.config?.getAuthType?.(),
    );
  }

  /** Parity of the processor's `reloadCommands` result swap. （プロセッサーの `reloadCommands` による結果差し替えと同等） */
  setCommands(commands: readonly SlashCommand[]): void {
    this.commandList = commands;
  }

  /** Rebuilds the registry through the original loader stack. （オリジナルのローダー群を通してコマンドレジストリを再構築する） */
  // 【補足】読み込みは非同期なので、待っている間にセッションや対象ディレクトリが変わっていたり
  // 中断（AbortSignal）されていたら、古い結果で上書きしないよう破棄する（競合状態の防止）。
  async loadCommands(signal?: AbortSignal): Promise<void> {
    const config = this.services.config;
    const session = config?.getSessionId();
    const target = config?.getTargetDir();
    const commands = await loadInteractiveCommands(
      config,
      signal,
      this.services.settings,
    );
    if (
      config !== this.services.config ||
      config?.getSessionId() !== session ||
      config?.getTargetDir() !== target ||
      signal?.aborted
    )
      return;
    this.commandList = commands;
  }

  /**
   * Startup-window self-heal: the dispatcher can be attached with a registry
   * snapshot taken before config.initialize() finished — the skill manager
   * does not exist yet, so builtin commands resolve but every skill (e.g.
   * /qc-helper) reports "Unknown command". A concurrent initialize() call
   * now joins the in-flight run instead of throwing, so only a failed first
   * flight still lands the loader in its partial-commands catch. One bounded
   * retry per dispatcher lifetime: wait for the skill manager, then reload
   * the registry so the re-parse sees the complete list.
   *
   * 日本語
   * 起動直後の自己修復: ディスパッチャーは config.initialize() の完了前に取られたレジストリの
   * スナップショットで接続されることがある — スキルマネージャーがまだ存在しないので、組み込み
   * コマンドは解決できてもスキル（例: /qc-helper）はすべて「Unknown command」になる。並行する
   * initialize() 呼び出しは例外を投げずに実行中の処理に合流するようになったので、ローダーが
   * 部分的なコマンド一覧の catch に落ちるのは最初の実行が失敗した場合だけ。ディスパッチャーの
   * 生存期間中に 1 回だけの上限付きリトライ: スキルマネージャーを待ってからレジストリを再読み込みし、
   * 再パースで完全な一覧が見えるようにする。
   *
   * 【補足】待機は 100ms 間隔のポーリング（setTimeout を Promise で包んで await）で最大 15 秒。
   * 戻り値 true は「リトライを実施した」、false は「既に使用済み or config 無し」を意味する。
   */
  private async ensureCommandsLoaded(): Promise<boolean> {
    if (this.startupRetryUsed || !this.services.config) {
      return false;
    }
    this.startupRetryUsed = true;
    const config = this.services.config;
    const deadline = Date.now() + STARTUP_REGISTRY_WAIT_MS;
    while (!config.getSkillManager?.() && Date.now() < deadline) {
      await new Promise((resolve) =>
        setTimeout(resolve, STARTUP_REGISTRY_POLL_MS),
      );
    }
    try {
      await this.loadCommands();
    } catch {
      // Keep the current registry; the caller re-parses and reports
      // "Unknown command" if the command really doesn't exist.
      // 現在のレジストリを維持する。本当に存在しないコマンドなら、呼び出し側が再パースして
      // 「Unknown command」を報告する。
    }
    return true;
  }

  /** Parity of `recentSlashCommands` (hidden commands are not tracked). （`recentSlashCommands` と同等。非表示コマンドは追跡しない） */
  // 【補足】最近使ったコマンドの一覧。入力補完（useSlashCompletion の RecentSlashCommand）で上位表示に使う想定【推測】。
  // packages/cli/src 内にはこのゲッターの参照箇所が見当たらない（現時点では未使用）。
  get recentCommandList(): ReadonlyMap<string, RecentSlashCommand> {
    return this.recentCommands;
  }

  /**
   * Mid-turn admission (ink AppContainer.handleFinalSubmit): while a model
   * turn responds, a slash submission runs immediately only when its command
   * opted into `canRunDuringStreaming`; everything else the dispatcher would
   * take waits for idle. False for input `handle()` hands back to the model
   * (a `/`-prefixed path) and for btw side-questions (`/btw`, `?btw`), which
   * ink submits mid-turn as steering rather than queueing.
   *
   * Quit is exempt ahead of the opt-in check: ink runs its quit family before
   * the queue precisely so an exit can stop an active stream instead of
   * waiting for it to end.
   *
   * 日本語
   * ターン途中の受け付け判定（ink の AppContainer.handleFinalSubmit）: モデルのターンが応答中の間、
   * スラッシュ入力が即座に実行されるのは、そのコマンドが `canRunDuringStreaming` を
   * 明示的に有効にしている場合だけ。それ以外のディスパッチャーが受け取る入力はアイドルまで待つ。
   * `handle()` がモデルに返す入力（`/` で始まるパス）と、btw のサイド質問（`/btw`, `?btw`）では
   * false — ink はこれらをキューに入れずターン途中の舵取り（steering）として送信する。
   *
   * quit はこのオプトイン判定より前に除外される: ink は quit 系をキューより前に実行するが、
   * それはまさに、終了操作がストリームの終了を待たずにアクティブなストリームを止められるようにするため。
   *
   * 【補足】戻り値 true =「今は実行せず、応答完了まで待たせるべき」。
   */
  mustDeferDuringStreaming(rawQuery: string): boolean {
    const trimmed = rawQuery.trim();
    if (!this.takesAsSlashCommand(trimmed) || isBtwCommand(trimmed)) {
      return false;
    }
    const { commandToExecute } = parseSlashCommand(
      trimmed,
      this.availableCommands,
    );
    // Matched on the resolved command, so `/exit` is covered as an altName.
    // 解決済みのコマンドで照合しているので、別名である `/exit` もカバーされる。
    if (commandToExecute?.name === 'quit') return false;
    return commandToExecute?.canRunDuringStreaming !== true;
  }

  /** Whether {@link handle} processes this input instead of handing it back. （{@link handle} がこの入力を（呼び出し側に返さず）自分で処理するかどうか） */
  // 【補足】`/` か `?` で始まり、かつ `/` 始まりの場合はパス区切りを含まないこと（`/usr/bin` のような
  // パス入力は通常のプロンプトとしてモデルに渡すため）。
  takesAsSlashCommand(trimmed: string): boolean {
    if (!trimmed.startsWith('/') && !trimmed.startsWith('?')) {
      return false;
    }
    return !(trimmed.startsWith('/') && hasSlashCommandPathSeparator(trimmed));
  }

  // 【補足】実行中コマンドが「確定（commit）」段階か。確定段階ではキャンセルを受け付けない（cancel() 参照）。
  isCommitInProgress(): boolean {
    return this.activeCommand?.committing === true;
  }

  /**
   * Parity of `cancelSlashCommand` in slashCommandProcessor.ts: ESC while a
   * slash command runs aborts it and reports the cancellation.
   *
   * 日本語
   * slashCommandProcessor.ts の `cancelSlashCommand` と同等: スラッシュコマンドの実行中に ESC を押すと
   * それを中断し、キャンセルされた旨を報告する。
   * 【補足】AbortController.abort() で中断シグナルを発火させると、run() 内でアクションと競争（race）
   * している待機が解ける。btw のサイド質問も同時にキャンセルする。
   */
  cancel(): void {
    this.host.cancelBtw();
    if (!this.activeCommand?.canCancel || this.activeCommand.committing) {
      return;
    }
    this.activeCommand.controller.abort();
    this.host.addItem(
      { type: MessageType.INFO, text: 'Command cancelled.' },
      Date.now(),
    );
    this.host.setPendingItem(null);
    this.host.setIsProcessing(false);
  }

  /**
   * Entry point — parity of the top of `handleSlashCommand`: returns `false`
   * when the input is not a slash command at all.
   *
   * 日本語
   * エントリーポイント — `handleSlashCommand` の冒頭部分と同等: 入力がそもそもスラッシュコマンドで
   * なければ `false` を返す。
   * 【補足】呼び出し元は slash-gateway.ts。`Promise<OpenTuiDispatchOutcome | false>` のように
   * 「結果オブジェクトか false」を返すのは TypeScript でよくある書き方（Java なら Optional に相当）。
   */
  async handle(
    rawQuery: string,
    typed?: TypedInput,
  ): Promise<OpenTuiDispatchOutcome | false> {
    const trimmed = rawQuery.trim();
    if (!this.takesAsSlashCommand(trimmed)) {
      return false;
    }
    // The gateway may have waited for the registry after the shell admitted input.
    // シェルが入力を受け付けた後、ゲートウェイがレジストリを待っていた可能性がある（その間に終了処理が始まっていれば何もしない）。
    if (isExitInProgress()) return { kind: 'handled' };
    this.services.onInputProcessed?.();
    return this.run(trimmed, { recordRecall: true, typed });
  }

  private addMessage(message: Message): void {
    this.host.addItem(
      messageToHistoryItem(message),
      message.timestamp.getTime(),
    );
  }

  /**
   * `?`-form input is a prompt the person typed rather than slash-form text,
   * so the Mods' `prompt.submit` hooks hear it before it is recorded or run,
   * as they hear any typed prompt. Returns the text to run, or the line that
   * refuses it; rejects when `signal` aborts.
   *
   * 日本語
   * `?` 形式の入力は、スラッシュ形式のテキストではなく人が打ち込んだプロンプトなので、
   * 他の入力プロンプトと同様、記録・実行される前に Mods の `prompt.submit` フックに渡される。
   * 実行するテキスト、または拒否理由の行を返す。`signal` が中断されたら reject する。
   *
   * 【補足】処理手順:
   * 1. Mods セッションが無ければそのまま返す
   * 2. Mods が起動中/失敗状態なら ready を待つ（中断シグナルとも競争させる）。失敗なら拒否
   * 3. 貼り付けを展開したテキストをフックに渡す（submitPrompt）
   * 4. drop されたら拒否、書き換えが無ければ元テキスト＋コンテキスト
   * 5. 書き換えがあれば「同じコマンドのままか」「貼り付けを再度枠に収められるか」を検査
   */
  private async hearPrompt(
    text: string,
    signal: AbortSignal,
    typed?: TypedInput,
  ): Promise<HeardPrompt> {
    const mods = this.services.config
      ? getInteractiveModSession(this.services.config)
      : undefined;
    if (!mods) return { text };
    if (mods.starting || mods.failed) {
      try {
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => reject(signal.reason);
          signal.addEventListener('abort', onAbort, { once: true });
          mods.ready
            .finally(() => signal.removeEventListener('abort', onAbort))
            .then(resolve, reject);
        });
      } catch (error) {
        if (signal.aborted) throw error;
        if (mods.failed) return { refused: MODS_FAILED_TO_INITIALIZE };
      }
    }
    if (!mods.hearsPrompts) return { text };
    // The hooks hear what the person typed, with pastes expanded, not the
    // text the composer framed them in.
    // フックが受け取るのは、入力欄が枠付けしたテキストではなく、貼り付けを展開した「人が打ち込んだ内容」。
    const pastes = typed?.pasteExpansions;
    const framed =
      pastes?.size &&
      typed?.displayText !== undefined &&
      framePasteExpansion(typed.displayText, pastes) === text
        ? pastes
        : undefined;
    const heard = framed
      ? expandPendingPastePlaceholders(typed!.displayText!, framed)
      : text;
    const submitted = await mods.submitPrompt(heard, signal);
    if ('drop' in submitted) return { refused: submitted.drop };
    // The hooks' context rides the first send of a turn the command starts;
    // a command that starts none, such as `?btw`, has no send to carry it.
    // フックのコンテキストは、コマンドが開始するターンの最初の送信に載る。
    // ターンを開始しないコマンド（`?btw` など）では、それを運ぶ送信が無い。
    const context = submitted.context?.length ? submitted.context : undefined;
    const rewritten = submitted.text.trim();
    if (rewritten === heard.trim()) return { text, context };
    // A rewrite keeps the command the person typed, or it would run one they
    // never asked for.
    // 書き換えは人が打ったコマンドを保たなければならない。さもないと頼んでいないコマンドが実行されてしまう。
    if (!this.sameCommand(text, rewritten))
      return { refused: REWRITE_CHANGED_COMMAND };
    // Each paste comes back whole to be framed again, or the rewrite is
    // refused rather than run unframed.
    // 各貼り付けは丸ごと戻ってきて再び枠付けされなければならない。できなければ、
    // 枠無しで実行するのではなく書き換えを拒否する。
    const collapsed = collapseRewrite(
      typed?.displayText ?? '',
      rewritten,
      framed,
    );
    if (!collapsed) return { refused: REWRITE_CHANGED_PASTE };
    return {
      text: collapsed.pasteExpansions
        ? framePasteExpansion(collapsed.text, collapsed.pasteExpansions)
        : rewritten,
      context,
    };
  }

  /** Whether two `?`-form texts run the same command. （2 つの `?` 形式テキストが同じコマンドを実行するか） */
  private sameCommand(typed: string, rewritten: string): boolean {
    if (!rewritten.startsWith('?')) return false;
    const before = parseSlashCommand(typed, this.commandList).canonicalPath;
    const after = parseSlashCommand(rewritten, this.commandList).canonicalPath;
    if (before.length > 0) return before.join(' ') === after.join(' ');
    // Before the commands resolve, the command word itself must stay.
    // コマンドが解決できない段階（レジストリ未準備など）では、コマンド語そのものが変わっていないことを要求する。
    const word = (value: string) => value.slice(1).split(/\s+/, 1)[0];
    return word(typed) === word(rewritten);
  }

  // 【補足】ディスパッチの本体。handle() と、確認フロー（シェルコマンド確認・上書き確認）後の
  // 再帰的な再呼び出しから呼ばれる。大まかな流れ:
  // 1. 処理中フラグを立て、ESC キャンセル用の AbortController を用意
  // 2. `?` 形式なら Mods フックを通す（hearPrompt）
  // 3. コマンドをパース（必要なら起動直後リトライ）し、呼び出し行をエコー
  // 4. コマンドの action を実行し、戻り値の type ごとに OpenTuiDispatchOutcome へ変換
  // 5. テレメトリ送信とチャット記録（recordedItems に溜めた履歴アイテムを保存）
  // addItemWithRecording は「履歴に追加しつつ記録用にも控える」ラッパー。
  private async run(
    typed: string,
    options: RunOptions,
  ): Promise<OpenTuiDispatchOutcome> {
    let trimmed = typed;
    const recordedItems: HistoryItemWithoutId[] = [];
    const addItemWithRecording = (
      item: HistoryItemWithoutId,
      timestamp: number,
    ): number => {
      recordedItems.push(item);
      return this.host.addItem(item, timestamp);
    };

    // Read before setIsProcessing(true), which makes host.isIdle() false.
    // A confirmed re-run inherits the outer snapshot.
    // setIsProcessing(true) は host.isIdle() を false にするので、その前に読む。
    // 確認後の再実行は外側の呼び出し時点のスナップショットを引き継ぐ。
    const wasIdleBeforeDispatch =
      options.wasIdleBeforeDispatch ?? this.host.isIdle();
    this.host.setIsProcessing(true);
    const abortController = new AbortController();
    const activeCommand = {
      controller: abortController,
      canCancel: true,
      committing: false,
    };
    this.activeCommand = activeCommand;
    // 【補足】このコマンドが今も「実行中コマンド」の持ち主である場合だけ、処理中状態を解除する。
    // 後から別のコマンドが始まっていれば、そちらの状態を誤って消さないための同一性チェック。
    const releaseOwnership = () => {
      if (this.activeCommand === activeCommand) {
        this.activeCommand = null;
        this.host.setIsProcessing(false);
      }
    };
    let promptContext: readonly string[] | undefined;
    if (options.recordRecall && trimmed.startsWith('?')) {
      let heard: HeardPrompt;
      try {
        heard = await this.hearPrompt(
          trimmed,
          abortController.signal,
          options.typed,
        );
      } catch (error) {
        releaseOwnership();
        if (abortController.signal.aborted) return { kind: 'refused' };
        throw error;
      }
      if (
        abortController.signal.aborted ||
        this.activeCommand !== activeCommand
      ) {
        releaseOwnership();
        return { kind: 'refused' };
      }
      if ('refused' in heard) {
        // Neither recorded nor run, since it may hold what a hook kept out.
        // フックが通さなかった内容を含みうるので、記録も実行もしない。
        this.host.addItem(
          { type: MessageType.ERROR, text: heard.refused },
          Date.now(),
        );
        releaseOwnership();
        return { kind: 'refused' };
      }
      trimmed = heard.text;
      promptContext = heard.context;
    }
    // 【補足】入力をロガーに記録する（/quit 系は除く）。await の間にキャンセル・別コマンド開始・
    // セッション切り替えが起きていたら、以降の処理を打ち切る（非同期処理後の状態再確認パターン）。
    if (
      options.recordRecall &&
      this.services.logger &&
      normalizeQuitSubmission(trimmed) !== '/quit'
    ) {
      const sessionId = this.services.config?.getSessionId();
      try {
        await this.services.logger.logMessage(MessageSenderType.USER, trimmed);
      } catch (error) {
        releaseOwnership();
        throw error;
      }
      if (
        abortController.signal.aborted ||
        this.activeCommand !== activeCommand ||
        sessionId !== this.services.config?.getSessionId()
      ) {
        releaseOwnership();
        return { kind: 'handled' };
      }
    }

    const userMessageTimestamp = Date.now();
    let invocationItemId = options.existingInvocationItemId;
    let invocationSentToModel = false;
    let invocationPromptId: string | undefined;
    let {
      commandToExecute,
      args,
      canonicalPath: resolvedCommandPath,
    } = parseSlashCommand(trimmed, this.availableCommands);
    // 【補足】コマンドが見つからなければ、起動直後のレジストリ未完成を疑って 1 回だけ再読み込み→再パースする。
    // `({ a, b } = obj)` は既存変数への分割代入で、文の先頭が `{` だとブロックと解釈されるため丸括弧で囲む。
    if (!commandToExecute) {
      const config = this.services.config;
      const session = config?.getSessionId();
      const target = config?.getTargetDir();
      const loaded = await this.ensureCommandsLoaded();
      if (
        abortController.signal.aborted ||
        this.activeCommand !== activeCommand ||
        config !== this.services.config ||
        config?.getSessionId() !== session ||
        config?.getTargetDir() !== target
      ) {
        releaseOwnership();
        return { kind: 'handled' };
      }
      if (loaded) {
        ({
          commandToExecute,
          args,
          canonicalPath: resolvedCommandPath,
        } = parseSlashCommand(trimmed, this.availableCommands));
      }
    }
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

    // ink parity: a picker-shaped command that rejects its arguments before
    // opening a dialog (e.g. `/model` with bad args) still owes the user the
    // invocation echo — otherwise the error message floats context-less.
    // ink と同等: ダイアログを開く前に引数を拒否するピッカー型コマンド（例: 不正な引数の `/model`）でも、
    // 呼び出しのエコーは出すべき — さもないとエラーメッセージが文脈なしに浮いてしまう。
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

    let hasError = false;
    let delegatedToRecursiveInvocation = false;

    const subcommand =
      resolvedCommandPath.length > 1
        ? resolvedCommandPath.slice(1).join(' ')
        : undefined;
    const isSkillCommand = commandToExecute?.kind === CommandKind.SKILL;
    // 【補足】スキル（SKILL 種別のコマンド）の呼び出し結果をテレメトリ用に 1 回だけ記録するためのフラグとヘルパー。
    let skillInvocationRecorded = false;
    const recordSkillCommandInvocation = (success: boolean) => {
      const config = this.services.config;
      if (
        !config ||
        !commandToExecute ||
        !isSkillCommand ||
        skillInvocationRecorded
      ) {
        return;
      }
      recordSkillInvocation(config, {
        skillName: commandToExecute.skillDetail?.name ?? commandToExecute.name,
        success,
      });
      skillInvocationRecorded = true;
    };

    try {
      const config = this.services.config;
      if (
        config &&
        getInteractiveModSession(config) &&
        !isModRecoveryCommand(commandToExecute)
      ) {
        await ensureConfigInitialized(config);
      }
      // 【補足】スキルの積み重ね: `/skillA /skillB 残りの文章` のように 2 つ以上のスキルが並んでいたら、
      // 各スキルの submit_prompt 内容を連結して 1 回のプロンプト送信にまとめる。
      // modelOverride は最初に指定したスキルのもの（`??=` は左辺が null/undefined のときだけ代入）、
      // refreshContextFilesOnWrite はどれか 1 つでも true なら true（`||=`）。
      // スキル用の CommandContext は最小限の services だけを持つ簡易版で、`as unknown as` で型を強制している。
      const stackedResult = parseStackedSlashCommands(
        trimmed,
        this.availableCommands,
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
            services: {
              config: this.services.config,
              settings: this.services.settings,
              logger: null,
            },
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
            this.addMessage({
              type: MessageType.ERROR,
              content: `Skill "/${skill.name}" error: ${skillResult.content}`,
              timestamp: new Date(),
            });
          }

          if (this.services.config) {
            const succeeded = skillResult?.type === 'submit_prompt';
            recordSkillInvocation(this.services.config, {
              skillName: skill.skillDetail?.name ?? skill.name,
              success: succeeded,
            });
            if (succeeded) {
              void recordAutoSkillCommandUsage(this.services.config, skill);
            }
          }
        }

        if (stackedResult.remainingText) {
          combinedContent.push([{ text: stackedResult.remainingText }]);
        }

        if (stackedResult.exceededMax) {
          this.addMessage({
            type: MessageType.WARNING,
            content: `Only the first ${MAX_STACKED_SKILLS} skills were loaded. Additional /skill tokens were treated as prompt text.`,
            timestamp: new Date(),
          });
        }

        // 【補足】呼び出し行（エコー）を「モデルに送信済み」に更新し、プロンプト ID を紐付ける。
        invocationSentToModel = true;
        invocationPromptId = this.services.config
          ? nextLivePromptId(this.services.config)
          : undefined;
        if (invocationItemId !== undefined) {
          this.host.updateItem(invocationItemId, {
            sentToModel: true,
            promptId: invocationPromptId,
          });
        }

        const mergedContent: PartListUnion = combinedContent.flat();
        return {
          kind: 'submit_prompt',
          content: mergedContent,
          promptId: invocationPromptId,
          ...(firstModelOverride ? { modelOverride: firstModelOverride } : {}),
          ...(refreshContextFilesOnWrite
            ? { refreshContextFilesOnWrite: true }
            : {}),
          ...(promptContext ? { promptContext } : {}),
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
        if (!commandToExecute.hidden) {
          const existing = this.recentCommands.get(commandToExecute.name);
          this.recentCommands.set(commandToExecute.name, {
            name: commandToExecute.name,
            usedAt: Date.now(),
            count: (existing?.count ?? 0) + 1,
          });
        }

        // 【補足】コマンドに渡す CommandContext を組み立てる。commands-context.ts の基本コンテキストに、
        // 記録付き addItem、呼び出し情報（invocation）、中断シグナル、確認ダイアログ（confirmAction）、
        // 確定開始（beginCommit: 以降キャンセル不可にする）を上乗せする。
        // `get history()` はゲッターで、参照のたびに最新の履歴を返す（スプレッドでコピーすると値が固定されるため）。
        if (commandToExecute.action) {
          const baseContext = createOpenTuiCommandContext(
            this.host,
            this.services,
            { wasIdleBeforeDispatch },
          );
          const fullCommandContext: CommandContext = {
            ...baseContext,
            ui: {
              ...baseContext.ui,
              get history() {
                return baseContext.ui.history;
              },
              addItem: (item, timestamp) =>
                addItemWithRecording(item, timestamp),
            },
            invocation: {
              raw: trimmed,
              name: commandToExecute.name,
              args,
              historyItemId: invocationItemId,
            },
            overwriteConfirmed: options.overwriteConfirmed,
            abortSignal: abortController.signal,
            confirmAction: (title) =>
              this.host.presentActionConfirmation(
                createElement('text', null, title),
                {
                  signal: abortController.signal,
                  isCurrent: () => this.activeCommand === activeCommand,
                  allowHistoryScroll: true,
                },
              ),
            beginCommit: () => {
              if (
                this.activeCommand !== activeCommand ||
                abortController.signal.aborted ||
                isExitInProgress() ||
                !fullCommandContext.ui.isIdleRef.current
              ) {
                return false;
              }
              activeCommand.committing = true;
              return true;
            },
          };

          // Parity: a "Proceed" confirmation temporarily augments the session
          // allowlist for this single execution only.
          // ink と同等: 「Proceed（続行）」の確認は、この 1 回の実行に限ってセッションの許可リストを一時的に拡張する。
          // 【補足】Set のスプレッドで新しい集合を作るので、セッション本体の許可リストは変更されない。
          const sessionShellAllowlist =
            options.oneTimeShellAllowlist &&
            options.oneTimeShellAllowlist.size > 0
              ? new Set([
                  ...fullCommandContext.session.sessionShellAllowlist,
                  ...options.oneTimeShellAllowlist,
                ])
              : fullCommandContext.session.sessionShellAllowlist;
          fullCommandContext.session = {
            ...fullCommandContext.session,
            sessionShellAllowlist,
          };

          // 【補足】中断シグナル（AbortSignal）が発火したら undefined で解決する Promise。
          // これとコマンドの action を Promise.race で競争させ、ESC で即座に待機を抜けられるようにする
          // （action 自体は止まらないが、その結果は捨てられる）。
          const abortPromise = new Promise<undefined>((resolve) => {
            abortController.signal.addEventListener(
              'abort',
              () => resolve(undefined),
              { once: true },
            );
          });
          // A pre-aborted signal must skip the action entirely: an 'abort'
          // listener registered after the signal already aborted never
          // fires, so the race would otherwise await the action's side
          // effects (session rotation, telemetry reset) before discarding.
          // 既に中断済みのシグナルなら action を丸ごとスキップしなければならない: 中断後に登録した
          // 'abort' リスナーは決して発火しないので、そうしないと race は action の副作用
          // （セッションのローテーション、テレメトリのリセット）を待ってから結果を捨てることになる。
          activeCommand.canCancel = commandToExecute.canCancel !== false;
          const result = abortController.signal.aborted
            ? undefined
            : await Promise.race([
                commandToExecute.action(fullCommandContext, args),
                abortPromise,
              ]);

          if (abortController.signal.aborted) {
            return { kind: 'handled' };
          }

          // 【補足】ここから戻り値の type ごとの結果マッピング（ink の slashCommandProcessor と同じ分岐）。
          // result が undefined（コマンドが何も返さない）なら handled で終わる。
          if (result) {
            switch (result.type) {
              case 'tool':
                return {
                  kind: 'schedule_tool',
                  toolName: result.toolName,
                  toolArgs: result.toolArgs,
                  ...(result.restoreResponseBinding
                    ? { restoreResponseBinding: result.restoreResponseBinding }
                    : {}),
                };
              case 'message': {
                // Picker-shaped commands can still reject their arguments
                // before opening a dialog. Keep those failures paired with
                // the invocation in both live and reconstructed history, and
                // route the message through addItemWithRecording so the
                // chat-recording output phase sees it (ink parity).
                //
                // 日本語
                // ピッカー型コマンドでも、ダイアログを開く前に引数を拒否することがある。そうした失敗を、
                // ライブの履歴でも再構成された履歴でも呼び出し行とペアにしておき、さらにメッセージを
                // addItemWithRecording 経由で流して、チャット記録の出力フェーズがそれを拾えるようにする（ink と同等）。
                revealHiddenInvocation();
                const messageType =
                  result.messageType === 'info'
                    ? MessageType.INFO
                    : result.messageType === 'warning'
                      ? MessageType.WARNING
                      : MessageType.ERROR;
                addItemWithRecording(
                  { type: messageType, text: result.content },
                  Date.now(),
                );
                return { kind: 'handled' };
              }
              case 'goal_control': {
                // 【補足】/goal の結果表示ルール: ユーザー操作起因（cause 無し）か、UI がアイドルのときだけここで描画する。
                // ゴールがある、または clear 操作ならゴール状態アイテム、それ以外は「No Goal set.」を出す。
                const rendersHere =
                  result.cause === undefined ||
                  fullCommandContext.ui.isIdleRef.current;
                if (rendersHere) {
                  const snapshot = result.response.snapshot;
                  if (snapshot.goal || result.cause === 'clear') {
                    this.host.addItem(
                      {
                        type: MessageType.GOAL_STATE,
                        snapshot,
                        ...(result.cause ? { cause: result.cause } : {}),
                      },
                      Date.now(),
                    );
                  } else {
                    this.addMessage({
                      type: MessageType.INFO,
                      content: 'No Goal set.',
                      timestamp: new Date(),
                    });
                  }
                }
                return { kind: 'handled' };
              }
              case 'dialog': {
                // 【補足】`/resume <id>` と `/branch` はダイアログではなくホスト側の処理として直接実行する
                // （beginCommit が false を返す＝キャンセル済み等なら実行しない）。それ以外は
                // routeDialogToOpenTui（commands-registry.ts）で OpenTUI のダイアログ要求に変換して返す。
                if (result.dialog === 'resume' && result.sessionId) {
                  if (fullCommandContext.beginCommit?.() !== false) {
                    await this.host.handleResume(result.sessionId);
                  }
                  return { kind: 'handled' };
                }
                if (result.dialog === 'branch') {
                  if (fullCommandContext.beginCommit?.() !== false) {
                    await this.host.handleBranch(result.name);
                  }
                  return { kind: 'handled' };
                }
                return {
                  kind: 'open_dialog',
                  request: routeDialogToOpenTui(result),
                };
              }
              case 'load_history': {
                // 【補足】会話履歴の差し替え（現行の組み込みコマンドでこの type を返すものは見当たらない）。LLM クライアント側の履歴を先に設定し、
                // その await の間にセッションや UI 履歴が変わっていなければ（スナップショットと要素単位で比較）、
                // UI をクリアして新しい履歴を読み込む。id は現在時刻＋連番で一意にしている。
                const sessionId = this.services.config?.getSessionId();
                const snapshot = [...this.host.getHistory()];
                await this.services.config
                  ?.getLlmClient()
                  ?.setHistory(result.clientHistory);
                const current = this.host.getHistory();
                if (
                  abortController.signal.aborted ||
                  sessionId !== this.services.config?.getSessionId() ||
                  current.length !== snapshot.length ||
                  current.some((item, index) => item !== snapshot[index])
                )
                  return { kind: 'handled' };
                fullCommandContext.ui.clear();
                const now = Date.now();
                fullCommandContext.ui.loadHistory(
                  result.history.map((item, index) => ({
                    ...item,
                    id: now + index,
                  })),
                );
                return { kind: 'handled' };
              }
              case 'quit':
                // 【補足】組み込みの /quit 本体の場合だけ、呼び出し行の ID を渡す（終了処理側で利用）。
                return {
                  kind: 'quit',
                  messages: result.messages,
                  ...(commandToExecute.kind === CommandKind.BUILT_IN &&
                  commandToExecute.action === quitCommand.action &&
                  invocationItemId !== undefined
                    ? { invocationItemId }
                    : {}),
                };
              case 'submit_prompt': {
                // 【補足】コマンドが生成したプロンプトを LLM に送る前に、UserPromptExpansion フック
                // （ユーザー定義フック）を発火させる。フックがブロックしたらエラー表示して送信しない。
                // 追加コンテキストが返ればプロンプト末尾に付け足す。その後、呼び出し行を「送信済み」に更新し、
                // スキル利用の記録を行ってから submit_prompt の結果を返す（実際の送信は呼び出し側）。
                const invocation = fullCommandContext.invocation;
                let content = result.content;
                const output = hasUserPromptExpansionHooks(this.services)
                  ? await this.services.config
                      ?.getHookSystem()
                      ?.fireUserPromptExpansionEvent(
                        invocation?.name ?? '',
                        invocation?.args ?? '',
                        serializeUserPromptExpansionPrompt(content),
                        abortController.signal,
                      )
                  : undefined;
                if (abortController.signal.aborted) {
                  hasError = true;
                  return { kind: 'handled' };
                }
                if (output) {
                  const blockingError = output.getBlockingError();
                  if (blockingError.blocked || output.shouldStopExecution()) {
                    hasError = true;
                    recordSkillCommandInvocation(false);
                    this.addMessage({
                      type: MessageType.ERROR,
                      content: formatUserPromptExpansionBlockedMessage(
                        blockingError.reason || output.getEffectiveReason(),
                      ),
                      timestamp: new Date(),
                    });
                    return { kind: 'handled' };
                  }
                  content = appendUserPromptExpansionAdditionalContext(
                    content,
                    output.getAdditionalContext(),
                  );
                }
                invocationPromptId = this.services.config
                  ? nextLivePromptId(this.services.config)
                  : undefined;
                invocationSentToModel = true;
                if (invocationItemId !== undefined) {
                  this.host.updateItem(invocationItemId, {
                    sentToModel: true,
                    promptId: invocationPromptId,
                  });
                }
                recordSkillCommandInvocation(true);
                void recordAutoSkillCommandUsage(
                  this.services.config,
                  commandToExecute,
                );
                return {
                  kind: 'submit_prompt',
                  content,
                  promptId: invocationPromptId,
                  ...(result.onComplete
                    ? { onComplete: result.onComplete }
                    : {}),
                  ...(result.modelOverride
                    ? { modelOverride: result.modelOverride }
                    : {}),
                  ...(result.refreshContextFilesOnWrite
                    ? { refreshContextFilesOnWrite: true }
                    : {}),
                  ...(promptContext ? { promptContext } : {}),
                };
              }
              case 'confirm_shell_commands': {
                // 【補足】シェルコマンド実行の確認フロー（例: カスタムコマンド内の !{...}）。
                // 1. 確認ダイアログを表示 → キャンセル/承認無しなら終了
                // 2. 「常に許可（ProceedAlways）」ならセッション許可リストに恒久追加
                // 3. 承認されたコマンドを一時許可リストとして持たせ、同じ入力で run() を再帰呼び出し
                const { outcome, approvedCommands } =
                  await this.host.presentShellConfirmation(
                    result.commandsToConfirm,
                  );

                if (
                  outcome === ToolConfirmationOutcome.Cancel ||
                  !approvedCommands ||
                  approvedCommands.length === 0
                ) {
                  return { kind: 'handled' };
                }

                if (outcome === ToolConfirmationOutcome.ProceedAlways) {
                  this.host.addSessionShellAllowlist(approvedCommands);
                }

                delegatedToRecursiveInvocation = true;
                return await this.run(result.originalInvocation.raw, {
                  // Approved commands are a one-time grant for this execution.
                  // 承認されたコマンドは、この実行に限った一回限りの許可。
                  oneTimeShellAllowlist: new Set(approvedCommands),
                  existingInvocationItemId: invocationItemId,
                  wasIdleBeforeDispatch,
                });
              }
              case 'confirm_action': {
                // 【補足】汎用の確認フロー（例: /init で既存ファイルを上書きするか）。承認されたら
                // overwriteConfirmed: true を付けて run() を再帰呼び出しし、コマンド側で確認済みとして処理させる。
                const confirmed = await this.host.presentActionConfirmation(
                  result.prompt,
                );

                if (!confirmed) {
                  addItemWithRecording(
                    commandMessageItem('info', 'Operation cancelled.'),
                    Date.now(),
                  );
                  return { kind: 'handled' };
                }

                delegatedToRecursiveInvocation = true;
                return await this.run(result.originalInvocation.raw, {
                  overwriteConfirmed: true,
                  existingInvocationItemId: invocationItemId,
                  wasIdleBeforeDispatch,
                });
              }
              case 'stream_messages': {
                // stream_messages is only used in ACP/Zed integration mode
                // and should not be returned in interactive UI mode
                // stream_messages は ACP/Zed 連携モードでのみ使われ、対話型 UI モードでは返されてはならない。
                throw new Error(
                  'stream_messages result type is not supported in interactive mode',
                );
              }
              default: {
                const unhandled: never = result;
                throw new Error(`Unhandled slash command result: ${unhandled}`);
              }
            }
          }

          return { kind: 'handled' };
        } else if (commandToExecute.subCommands) {
          // 【補足】action を持たない親コマンド（サブコマンド必須）なら、利用可能なサブコマンド一覧を案内する。
          const helpText = `Command '/${commandToExecute.name}' requires a subcommand. Available:\n${commandToExecute.subCommands
            .map((sc) => `  - ${sc.name}: ${sc.description || ''}`)
            .join('\n')}`;
          this.addMessage({
            type: MessageType.INFO,
            content: helpText,
            timestamp: new Date(),
          });
          return { kind: 'handled' };
        }
      }

      this.addMessage({
        type: MessageType.ERROR,
        content: `Unknown command: ${trimmed}`,
        timestamp: new Date(),
      });

      return { kind: 'handled' };
    } catch (e: unknown) {
      // If cancelled via ESC, `cancel` already handled cleanup
      // ESC でキャンセルされた場合、後片付けは `cancel` で済んでいる。
      if (abortController.signal.aborted) {
        return { kind: 'handled' };
      }
      // 【補足】コマンド実行中の例外: エラーのテレメトリを送り、メッセージを端末制御文字などを除去
      // （sanitizeTerminalText / stripUnsafeCharacters）したうえで履歴にエラー表示する。
      // 例外メッセージに ANSI エスケープ等が含まれて端末表示を壊す・偽装するのを防ぐため。
      hasError = true;
      recordSkillCommandInvocation(false);
      if (this.services.config) {
        const event = makeSlashCommandEvent({
          command: resolvedCommandPath[0],
          subcommand,
          status: SlashCommandStatus.ERROR,
        });
        logSlashCommand(this.services.config, event);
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
      return { kind: 'handled' };
    } finally {
      // 【補足】成功・失敗・キャンセルにかかわらず必ず実行される後処理:
      // 1. チャット記録: 再帰呼び出しに委譲した場合（記録は内側の run が行う）、非公開の組み込みコマンド、
      //    スキップリスト対象のコマンドは記録しない。記録するときは「呼び出し」と「結果（user 以外の出力）」の 2 フェーズ
      // 2. 成功時のテレメトリ（logSlashCommand）
      // 3. 実行中コマンドの所有権解放（処理中表示の解除）
      const chatRecordingService =
        this.services.config?.getChatRecordingService?.();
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
          chatRecordingService?.recordSlashCommand({
            phase: 'invocation',
            rawCommand: trimmed,
            sentToModel: invocationSentToModel,
            hiddenInvocation: hideInvocation,
          });
          const outputItems = recordedItems
            .filter((item) => item.type !== 'user')
            .map(serializeHistoryItemForRecording);
          chatRecordingService?.recordSlashCommand({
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
      if (
        this.services.config &&
        resolvedCommandPath[0] &&
        !hasError &&
        !delegatedToRecursiveInvocation
      ) {
        const event = makeSlashCommandEvent({
          command: resolvedCommandPath[0],
          subcommand,
          status: SlashCommandStatus.SUCCESS,
        });
        logSlashCommand(this.services.config, event);
      }
      releaseOwnership();
    }
  }
}

/**
 * Convenience: loads the interactive registry through the original loader
 * stack (same as the ink processor) and returns a ready dispatcher.
 *
 * 日本語
 * 便利関数: オリジナルのローダー群（ink のプロセッサーと同じ）で対話用コマンドレジストリを読み込み、
 * すぐ使えるディスパッチャーを返す。
 * 【補足】opentui-app-shell.tsx は `new OpenTuiSlashDispatcher(...)` を直接使っており、
 * この関数は主にテストなどから使われる【推測】。
 */
export async function createOpenTuiSlashDispatcher(
  host: OpenTuiCommandHost,
  services: OpenTuiCommandServices,
  signal?: AbortSignal,
): Promise<OpenTuiSlashDispatcher> {
  const commands = await loadInteractiveCommands(
    services.config,
    signal,
    services.settings,
  );
  return new OpenTuiSlashDispatcher(host, services, commands);
}
