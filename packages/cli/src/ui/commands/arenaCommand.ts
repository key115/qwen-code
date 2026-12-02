/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  SlashCommand,
  CommandContext,
  ConfirmActionReturn,
  MessageActionReturn,
  OpenDialogActionReturn,
  SlashCommandActionReturn,
} from './types.js';
import { CommandKind } from './types.js';
import {
  ArenaManager,
  ArenaEventType,
  isTerminalStatus,
  isSuccessStatus,
  ArenaSessionStatus,
  AuthType,
  createDebugLogger,
  stripStartupContext,
  type Config,
  type ArenaModelConfig,
  type ArenaAgentErrorEvent,
  type ArenaAgentCompleteEvent,
  type ArenaAgentStartEvent,
  type ArenaSessionCompleteEvent,
  type ArenaSessionErrorEvent,
  type ArenaSessionStartEvent,
  type ArenaSessionUpdateEvent,
} from '@qwen-code/qwen-code-core';
import {
  MessageType,
  type ArenaAgentCardData,
  type HistoryItemWithoutId,
} from '../types.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: スラッシュコマンド `/arena` の定義（対話モード専用）。
// Arena は「同じタスクを複数のモデルに並行して解かせ、結果を比べて 1 つを採用する」機能。
// 各モデルは個別のエージェントとして git worktree（作業ツリーの複製）上で動き、表示バックエンド
// （プロセス内表示・tmux・iTerm。packages/core/src/agents/backends/）を通じて表示される。
// サブコマンド:
//   - start  : `--models m1,m2 <task>` でセッション開始（モデル指定なしならダイアログ）
//   - stop   : 実行中セッションの停止ダイアログ
//   - status : 状態表示ダイアログ
//   - select : 成功したエージェントの差分（diff）を現在のワークスペースに適用して終了。
//              `--discard` で結果をすべて破棄
// エージェントの起動・管理の本体は packages/core/src/agents/arena/ArenaManager.ts。
// このファイルは ArenaManager のイベント（開始・更新・完了・エラー）を購読して UI 履歴に表示し、
// セッション記録（JSONL）にも保存する。ダイアログは ui/hooks/slashCommandProcessor.ts が
// `arena_start` 等を受け取って表示する（components/arena/*.tsx）。
// services/BuiltinCommandLoader.ts で登録される。

/**
 * Parsed model entry with optional auth type.
 *
 * 日本語
 * 認証方式（任意）付きで解析されたモデル指定。
 */
interface ParsedModel {
  authType?: string;
  modelId: string;
}

/**
 * Parses arena command arguments.
 *
 * Supported formats:
 *   /arena start --models model1,model2 <task>
 *   /arena start --models authType1:model1,authType2:model2 <task>
 *
 * Model format: [authType:]modelId
 *   - "gpt-4o" → uses default auth type
 *   - "openai:gpt-4o" → uses "openai" auth type
 *
 * 日本語
 * arena コマンドの引数を解析する。
 *
 * 対応する形式:
 *   /arena start --models model1,model2 <task>
 *   /arena start --models authType1:model1,authType2:model2 <task>
 *
 * モデルの形式: [authType:]modelId
 *   - "gpt-4o" → 既定の認証方式を使う
 *   - "openai:gpt-4o" → 認証方式 "openai" を使う
 *
 * 【補足】`--models` の部分を取り除いた残りがタスク文になる。タスク文の先頭・末尾の引用符は外す。
 * `--models` が無ければ models は空配列で、呼び出し側（start サブコマンド）は開始ダイアログを開く。
 */
function parseArenaArgs(args: string): {
  models: ParsedModel[];
  task: string;
} {
  const modelsMatch = args.match(/--models\s+(\S+)/);

  let models: ParsedModel[] = [];
  let task = args;

  if (modelsMatch) {
    const modelStrings = modelsMatch[1]!.split(',').filter(Boolean);
    models = modelStrings.map((str) => {
      // Check for authType:modelId format
      // authType:modelId 形式かどうかを確認する
      const colonIndex = str.indexOf(':');
      if (colonIndex > 0) {
        return {
          authType: str.substring(0, colonIndex),
          modelId: str.substring(colonIndex + 1),
        };
      }
      return { modelId: str };
    });
    task = task.replace(/--models\s+\S+/, '').trim();
  }

  task = task.replace(/^["']|["']$/g, '').trim();

  return { models, task };
}

const debugLogger = createDebugLogger('ARENA_COMMAND');

// 【補足】ArenaManager.start() に渡す入力（検証済み）。approvalMode は現在の承認モードを
// 各エージェントへ引き継ぐためのもの。
interface ArenaExecutionInput {
  task: string;
  models: ArenaModelConfig[];
  approvalMode?: string;
}

// 【補足】解析結果を検証して ArenaExecutionInput を組み立てる。不備があれば使い方を示す
// エラーメッセージ（MessageActionReturn）を返す。戻り値がユニオン型なので、呼び出し側は
// `'type' in executionInput` でどちらかを判別する（エラー側だけが type プロパティを持つ）。
// 検証内容: タスク文があること、モデルが 2 つ以上あること、画像専用モデルを含まないこと。
function buildArenaExecutionInput(
  parsed: ReturnType<typeof parseArenaArgs>,
  config: Config,
): ArenaExecutionInput | MessageActionReturn {
  if (!parsed.task) {
    return {
      type: 'message',
      messageType: 'error',
      content: [
        t('Usage: /arena start --models model1,model2 <task>'),
        '',
        t('Options:'),
        '  --models [authType:]model1,[authType:]model2',
        `                            ${t(
          'Models to compete (required, at least 2)',
        )}`,
        `                            ${t(
          'Format: authType:modelId or just modelId',
        )}`,
        '',
        t('Examples:'),
        '  /arena start --models openai:gpt-4o,anthropic:claude-3 "implement sorting"',
        '  /arena start --models qwen-coder-plus,kimi-for-coding "fix the bug"',
      ].join('\n'),
    };
  }

  if (parsed.models.length < 2) {
    return {
      type: 'message',
      messageType: 'error',
      content: [
        t(
          'Arena requires at least 2 models. Use --models model1,model2 to specify.',
        ),
        t('Format: [authType:]modelId (e.g., openai:gpt-4o or just gpt-4o)'),
      ].join('\n'),
    };
  }

  // Get the current auth type as default for models without explicit auth type
  // 認証方式が明示されていないモデル用の既定値として、現在の認証方式を取得する
  const contentGeneratorConfig = config.getContentGeneratorConfig();
  const defaultAuthType =
    contentGeneratorConfig?.authType ?? AuthType.USE_OPENAI;

  // Build ArenaModelConfig for each model, resolving display names from
  // the model registry when available.
  //
  // 日本語
  // 各モデルの ArenaModelConfig を組み立てる。モデルレジストリに登録があれば、そこから表示名を解決する。
  const modelsConfig = config.getModelsConfig();
  const models: ArenaModelConfig[] = [];
  for (const parsedModel of parsed.models) {
    const authType =
      (parsedModel.authType as AuthType | undefined) ?? defaultAuthType;
    const registryModels = modelsConfig.getAvailableModelsForAuthType(authType);
    const resolved = registryModels.find((m) => m.id === parsedModel.modelId);
    if (resolved?.imageOnly) {
      return {
        type: 'message',
        messageType: 'error',
        content: t(
          "Image-only model '{{model}}' cannot be used in an Arena session.",
          { model: parsedModel.modelId },
        ),
      };
    }
    models.push({
      modelId: parsedModel.modelId,
      authType,
      displayName: resolved?.label ?? parsedModel.modelId,
    });
  }

  return {
    task: parsed.task,
    models,
    approvalMode: config.getApprovalMode(),
  };
}

/**
 * Persists a single arena history item to the session JSONL file.
 *
 * Arena events fire asynchronously (after the slash command's recording
 * window has closed), so each item must be recorded individually.
 *
 * 日本語
 * Arena の履歴項目 1 件を、セッションの JSONL ファイルへ永続化する。
 *
 * Arena のイベントは（スラッシュコマンドの記録期間が終わった後に）非同期に発生するため、
 * 各項目を個別に記録する必要がある。
 *
 * 【補足】記録しておくことで、セッションを再開（resume）したときにも Arena の結果表示が復元される。
 * 記録失敗は致命的ではないので、例外は握りつぶしてログだけ出す。
 */
function recordArenaItem(config: Config, item: HistoryItemWithoutId): void {
  try {
    const chatRecorder = config.getChatRecordingService();
    if (!chatRecorder) return;
    chatRecorder.recordSlashCommand({
      phase: 'result',
      rawCommand: '/arena',
      outputHistoryItems: [{ ...item } as Record<string, unknown>],
    });
  } catch {
    debugLogger.error('Failed to record arena history item');
  }
}

// 【補足】Arena セッションを実際に開始する。処理の流れ:
//   1. メイン会話の履歴（起動時の環境情報部分を除く）を取得し、各エージェントの初期文脈にする
//   2. ArenaManager を生成し、イベントエミッター（EventEmitter）に各ハンドラーを登録する
//   3. Config に manager を登録（/arena stop・status・select から参照される）
//   4. manager.start() を await せずに起動（fire-and-forget）。結果はイベント経由で UI に届く
// 関数自体は void を返し、スラッシュコマンドはすぐ完了する（エージェントは裏で動き続ける）。
function executeArenaCommand(
  config: Config,
  ui: CommandContext['ui'],
  input: ArenaExecutionInput,
): void {
  // Capture the main session's chat history so arena agents start with
  // conversational context. Strip the leading startup context (env info
  // user message + model ack) because each agent generates its own for
  // its worktree directory — keeping the parent's would duplicate it.
  //
  // 日本語
  // メインセッションのチャット履歴を取得し、Arena の各エージェントが会話の文脈を持った状態で
  // 開始できるようにする。先頭の起動時コンテキスト（環境情報のユーザーメッセージ＋モデルの応答）は
  // 取り除く。各エージェントは自分の worktree ディレクトリ用のものを独自に生成するため、
  // 親のものを残すと重複してしまう。
  let chatHistory;
  try {
    const fullHistory = config.getLlmClient().getChat().getHistoryShallow();
    chatHistory = stripStartupContext(fullHistory);
  } catch {
    debugLogger.debug('Could not retrieve chat history for arena agents');
  }

  const manager = new ArenaManager(config);
  const emitter = manager.getEventEmitter();
  // 【補足】detachListeners: 登録したイベントリスナーを解除する関数の一覧（失敗時にまとめて解除する）。
  // agentLabels: エージェント ID → モデル ID の対応。エラー表示を読みやすくするために使う。
  const detachListeners: Array<() => void> = [];
  const agentLabels = new Map<string, string>();

  // 【補足】addArenaMessage は UI 表示のみ、addAndRecordArenaMessage は表示＋セッション記録。

  const addArenaMessage = (
    type: 'info' | 'warning' | 'error' | 'success',
    text: string,
  ) => {
    ui.addItem({ type, text }, Date.now());
  };

  const addAndRecordArenaMessage = (
    type: 'info' | 'warning' | 'error' | 'success',
    text: string,
  ) => {
    const item: HistoryItemWithoutId = { type, text };
    ui.addItem(item, Date.now());
    recordArenaItem(config, item);
  };

  const handleSessionStart = (event: ArenaSessionStartEvent) => {
    const modelList = event.models
      .map((model, index) => `  ${index + 1}. ${model.modelId}`)
      .join('\n');
    // SESSION_START fires synchronously before the first await in
    // ArenaManager.start(), so the slash command processor's finally
    // block already captures this item — no extra recording needed.
    //
    // 日本語
    // SESSION_START は ArenaManager.start() 内の最初の await より前に同期的に発火するため、
    // スラッシュコマンドプロセッサーの finally ブロックがこの項目を既に記録する。追加の記録は不要。
    addArenaMessage(
      MessageType.INFO,
      t(
        'Arena started with {{count}} agents on task: "{{task}}"\nModels:\n{{modelList}}',
        {
          count: String(event.models.length),
          task: event.task,
          modelList,
        },
      ),
    );
  };

  const handleAgentStart = (event: ArenaAgentStartEvent) => {
    agentLabels.set(event.agentId, event.model.modelId);
    debugLogger.debug(
      `Arena agent started: ${event.model.modelId} (${event.agentId})`,
    );
  };

  // 【補足】進捗更新。tmux へのアタッチ方法を案内するメッセージだけは、接頭辞で判別して
  // 翻訳済みの文言に差し替えて表示する。それ以外は種別（success / info / その他＝warning）ごとに表示。
  const handleSessionUpdate = (event: ArenaSessionUpdateEvent) => {
    const attachHintPrefix = 'To view agent panes, run: ';
    if (event.message.startsWith(attachHintPrefix)) {
      const command = event.message.slice(attachHintPrefix.length).trim();
      addAndRecordArenaMessage(
        MessageType.INFO,
        t('Arena panes are running in tmux. Attach with: `{{command}}`', {
          command,
        }),
      );
      return;
    }

    if (event.type === 'success') {
      addAndRecordArenaMessage(MessageType.SUCCESS, event.message);
    } else if (event.type === 'info') {
      addAndRecordArenaMessage(MessageType.INFO, event.message);
    } else {
      addAndRecordArenaMessage(MessageType.WARNING, event.message);
    }
  };

  const handleAgentError = (event: ArenaAgentErrorEvent) => {
    const label = agentLabels.get(event.agentId) || event.agentId;
    addAndRecordArenaMessage(
      MessageType.ERROR,
      t('[{{label}}] failed: {{error}}', {
        label,
        error: event.error,
      }),
    );
  };

  // 【補足】エージェント 1 つ分の結果（所要時間・トークン数・ツール呼び出し数・差分など）を
  // 結果カード表示用のデータに変換する。
  const buildAgentCardData = (
    result: ArenaAgentCompleteEvent['result'],
  ): ArenaAgentCardData => ({
    label: result.model.modelId,
    status: result.status,
    durationMs: result.stats.durationMs,
    totalTokens: result.stats.totalTokens,
    inputTokens: result.stats.inputTokens,
    outputTokens: result.stats.outputTokens,
    toolCalls: result.stats.toolCalls,
    successfulToolCalls: result.stats.successfulToolCalls,
    failedToolCalls: result.stats.failedToolCalls,
    rounds: result.stats.rounds,
    error: result.error,
    diff: result.diff,
    diffSummary: result.diffSummary,
    modifiedFiles: result.modifiedFiles,
    approachSummary: result.approachSummary,
  });

  // 【補足】エージェントが終端状態（完了・失敗・キャンセル等）になったときだけカードを表示・記録する。
  const handleAgentComplete = (event: ArenaAgentCompleteEvent) => {
    if (!isTerminalStatus(event.result.status)) {
      return;
    }

    const agent = buildAgentCardData(event.result);
    const item = {
      type: 'arena_agent_complete',
      agent,
    } as HistoryItemWithoutId;
    ui.addItem(item, Date.now());
    recordArenaItem(config, item);
  };

  const handleSessionError = (event: ArenaSessionErrorEvent) => {
    addAndRecordArenaMessage(MessageType.ERROR, `${event.error}`);
  };

  const handleSessionComplete = (event: ArenaSessionCompleteEvent) => {
    const item = {
      type: 'arena_session_complete',
      sessionStatus: event.result.status,
      task: event.result.task,
      totalDurationMs: event.result.totalDurationMs ?? 0,
      agents: event.result.agents.map(buildAgentCardData),
    } as HistoryItemWithoutId;
    ui.addItem(item, Date.now());
    recordArenaItem(config, item);
  };

  // 【補足】各イベントにハンドラーを登録し、対応する解除関数を detachListeners に積む。
  // Node.js の EventEmitter は on() で登録、off() で解除する（Java のリスナー登録/削除に相当）。
  emitter.on(ArenaEventType.SESSION_START, handleSessionStart);
  detachListeners.push(() =>
    emitter.off(ArenaEventType.SESSION_START, handleSessionStart),
  );
  emitter.on(ArenaEventType.AGENT_START, handleAgentStart);
  detachListeners.push(() =>
    emitter.off(ArenaEventType.AGENT_START, handleAgentStart),
  );
  emitter.on(ArenaEventType.SESSION_UPDATE, handleSessionUpdate);
  detachListeners.push(() =>
    emitter.off(ArenaEventType.SESSION_UPDATE, handleSessionUpdate),
  );
  emitter.on(ArenaEventType.AGENT_ERROR, handleAgentError);
  detachListeners.push(() =>
    emitter.off(ArenaEventType.AGENT_ERROR, handleAgentError),
  );
  emitter.on(ArenaEventType.AGENT_COMPLETE, handleAgentComplete);
  detachListeners.push(() =>
    emitter.off(ArenaEventType.AGENT_COMPLETE, handleAgentComplete),
  );
  emitter.on(ArenaEventType.SESSION_ERROR, handleSessionError);
  detachListeners.push(() =>
    emitter.off(ArenaEventType.SESSION_ERROR, handleSessionError),
  );
  emitter.on(ArenaEventType.SESSION_COMPLETE, handleSessionComplete);
  detachListeners.push(() =>
    emitter.off(ArenaEventType.SESSION_COMPLETE, handleSessionComplete),
  );

  config.setArenaManager(manager);

  // 【補足】各エージェントの表示領域（tmux ペインやプロセス内の端末表示）の大きさを決めるため、
  // 現在の端末サイズを渡す（取得できなければ既定値）。
  const cols = process.stdout.columns || 120;
  const rows = Math.max((process.stdout.rows || 40) - 2, 1);

  const lifecycle = manager
    .start({
      task: input.task,
      models: input.models,
      cols,
      rows,
      approvalMode: input.approvalMode,
      chatHistory,
    })
    .then(
      () => {
        debugLogger.debug('Arena agents settled');
      },
      (error) => {
        const message = error instanceof Error ? error.message : String(error);
        addAndRecordArenaMessage(MessageType.ERROR, `${message}`);
        debugLogger.error('Arena session failed:', error);

        // Clear the stored manager so subsequent /arena start calls
        // are not blocked by the stale reference after a startup failure.
        //
        // 日本語
        // 保持している manager を消去し、起動に失敗した後に古い参照が残って
        // 以降の /arena start がブロックされないようにする。
        config.setArenaManager(null);

        // Detach listeners on failure — session is done for good.
        // 失敗時はリスナーを解除する。セッションはこれで完全に終わりなので。
        for (const detach of detachListeners) {
          detach();
        }
      },
    );

  // NOTE: listeners are NOT detached when start() resolves because agents
  // may still be alive (IDLE) and accept follow-up tasks. The listeners
  // reference this manager's emitter, so they are garbage collected when
  // the manager is cleaned up and replaced.
  //
  // 日本語
  // 注意: start() が解決（resolve）してもリスナーは解除しない。エージェントがまだ生きていて（IDLE）
  // 追加のタスクを受け付ける可能性があるため。リスナーはこの manager のエミッターを参照しているので、
  // manager が後始末されて置き換えられた時点でガベージコレクションの対象になる。

  // Store so that stop can wait for start() to fully unwind before cleanup
  // 保存しておき、stop が後始末の前に start() の処理が完全に終わるのを待てるようにする
  manager.setLifecyclePromise(lifecycle);
}

export const arenaCommand: SlashCommand = {
  name: 'arena',
  get description() {
    return t('Manage Arena sessions');
  },
  kind: CommandKind.BUILT_IN,
  subCommands: [
    {
      name: 'start',
      get description() {
        return t(
          'Start an Arena session with multiple models competing on the same task',
        );
      },
      kind: CommandKind.BUILT_IN,
      action: async (
        context: CommandContext,
        args: string,
      ): Promise<void | MessageActionReturn | OpenDialogActionReturn> => {
        // 【補足】ガード（stop / status / select にも同じものがある）: ツールサンドボックス内では
        // worktree などを扱えないため利用不可【推測】。また対話モード以外（ヘッドレス / ACP）でも利用不可。
        // `getShellExecutionSandbox?.()` はメソッドが存在する場合だけ呼ぶオプショナル呼び出し。
        if (context.services.config?.getShellExecutionSandbox?.()) {
          return {
            type: 'message',
            messageType: 'error',
            content: 'Arena is unavailable in tool sandbox.',
          };
        }

        const executionMode = context.executionMode ?? 'interactive';
        if (executionMode !== 'interactive') {
          return {
            type: 'message',
            messageType: 'error',
            content: t(
              'Arena is not supported in non-interactive mode. Use interactive mode to start an Arena session.',
            ),
          };
        }

        const { services, ui } = context;
        const { config } = services;

        if (!config) {
          return {
            type: 'message',
            messageType: 'error',
            content: t('Configuration not available.'),
          };
        }

        // Refuse to start if a session already exists (regardless of status)
        // セッションが既に存在する場合は（状態にかかわらず）開始を拒否する
        const existingManager = config.getArenaManager();
        if (existingManager) {
          return {
            type: 'message',
            messageType: 'error',
            content: t(
              'An Arena session exists. Use /arena stop or /arena select to end it before starting a new one.',
            ),
          };
        }

        const parsed = parseArenaArgs(args);
        if (parsed.models.length === 0) {
          return {
            type: 'dialog',
            dialog: 'arena_start',
          };
        }

        const executionInput = buildArenaExecutionInput(parsed, config);
        if ('type' in executionInput) {
          return executionInput;
        }

        executeArenaCommand(config, ui, executionInput);
      },
    },
    {
      name: 'stop',
      get description() {
        return t('Stop the current Arena session');
      },
      kind: CommandKind.BUILT_IN,
      action: async (
        context: CommandContext,
      ): Promise<void | SlashCommandActionReturn> => {
        if (context.services.config?.getShellExecutionSandbox?.()) {
          return {
            type: 'message',
            messageType: 'error',
            content: 'Arena is unavailable in tool sandbox.',
          };
        }

        const executionMode = context.executionMode ?? 'interactive';
        if (executionMode !== 'interactive') {
          return {
            type: 'message',
            messageType: 'error',
            content: t(
              'Arena is not supported in non-interactive mode. Use interactive mode to stop an Arena session.',
            ),
          };
        }

        const { config } = context.services;
        if (!config) {
          return {
            type: 'message',
            messageType: 'error',
            content: t('Configuration not available.'),
          };
        }

        const manager = config.getArenaManager();
        if (!manager) {
          return {
            type: 'message',
            messageType: 'error',
            content: t('No running Arena session found.'),
          };
        }

        return {
          type: 'dialog',
          dialog: 'arena_stop',
        };
      },
    },
    {
      name: 'status',
      get description() {
        return t('Show the current Arena session status');
      },
      kind: CommandKind.BUILT_IN,
      action: async (
        context: CommandContext,
      ): Promise<void | SlashCommandActionReturn> => {
        if (context.services.config?.getShellExecutionSandbox?.()) {
          return {
            type: 'message',
            messageType: 'error',
            content: 'Arena is unavailable in tool sandbox.',
          };
        }

        const executionMode = context.executionMode ?? 'interactive';
        if (executionMode !== 'interactive') {
          return {
            type: 'message',
            messageType: 'error',
            content: t('Arena is not supported in non-interactive mode.'),
          };
        }

        const { config } = context.services;
        if (!config) {
          return {
            type: 'message',
            messageType: 'error',
            content: t('Configuration not available.'),
          };
        }

        const manager = config.getArenaManager();
        if (!manager) {
          return {
            type: 'message',
            messageType: 'error',
            content: t('No Arena session found. Start one with /arena start.'),
          };
        }

        return {
          type: 'dialog',
          dialog: 'arena_status',
        };
      },
    },
    {
      name: 'select',
      altNames: ['choose'],
      get description() {
        return t(
          'Select a model result and merge its diff into the current workspace',
        );
      },
      kind: CommandKind.BUILT_IN,
      action: async (
        context: CommandContext,
        args: string,
      ): Promise<
        | void
        | MessageActionReturn
        | OpenDialogActionReturn
        | ConfirmActionReturn
      > => {
        if (context.services.config?.getShellExecutionSandbox?.()) {
          return {
            type: 'message',
            messageType: 'error',
            content: 'Arena is unavailable in tool sandbox.',
          };
        }

        const executionMode = context.executionMode ?? 'interactive';
        if (executionMode !== 'interactive') {
          return {
            type: 'message',
            messageType: 'error',
            content: t('Arena is not supported in non-interactive mode.'),
          };
        }

        const { config } = context.services;
        if (!config) {
          return {
            type: 'message',
            messageType: 'error',
            content: t('Configuration not available.'),
          };
        }

        const manager = config.getArenaManager();

        if (!manager) {
          return {
            type: 'message',
            messageType: 'error',
            content: t('No Arena session found. Start one with /arena start.'),
          };
        }

        // 【補足】まだ実行中（初期化中を含む）なら結果を選べないので拒否する。
        const sessionStatus = manager.getSessionStatus();
        if (
          sessionStatus === ArenaSessionStatus.RUNNING ||
          sessionStatus === ArenaSessionStatus.INITIALIZING
        ) {
          return {
            type: 'message',
            messageType: 'error',
            content: t(
              'Arena session is still running. Wait for it to complete or use /arena stop first.',
            ),
          };
        }

        // Handle --discard flag before checking for successful agents,
        // so users can clean up worktrees even when all agents failed.
        //
        // 日本語
        // 成功したエージェントの有無を確認する前に --discard フラグを処理する。
        // こうすると、全エージェントが失敗した場合でもユーザーが worktree を片付けられる。
        // 【補足】破棄は取り消せないため、1 回目は confirm_action で確認を求め、承認されると
        // overwriteConfirmed=true で同じコマンドが再実行される（cdCommand.ts と同じ仕組み）。
        const trimmedArgs = args.trim();
        if (trimmedArgs === '--discard') {
          if (!context.overwriteConfirmed) {
            return {
              type: 'confirm_action',
              prompt: t('Discard all Arena results and clean up worktrees?'),
              originalInvocation: {
                raw: context.invocation?.raw || '/arena select --discard',
              },
            };
          }

          await config.cleanupArenaRuntime(true);
          return {
            type: 'message',
            messageType: 'info',
            content: t('Arena results discarded. All worktrees cleaned up.'),
          };
        }

        const agents = manager.getAgentStates();
        const hasSuccessful = agents.some((a) => isSuccessStatus(a.status));

        if (!hasSuccessful) {
          return {
            type: 'message',
            messageType: 'error',
            content: [
              t(
                'No successful agent results to select from. All agents failed or were cancelled.',
              ),
              t('Use /arena stop to end the session.'),
            ].join('\n'),
          };
        }

        // Handle direct model selection via args
        // 引数によるモデルの直接指定を処理する
        // 【補足】モデル ID（大文字小文字を無視）が一致する成功エージェントの差分をワークスペースに適用し、
        // 成功したら worktree 等の Arena 実行環境を片付けてセッションを終える。
        if (trimmedArgs) {
          const matchingAgent = agents.find(
            (a) =>
              isSuccessStatus(a.status) &&
              a.model.modelId.toLowerCase() === trimmedArgs.toLowerCase(),
          );

          if (!matchingAgent) {
            return {
              type: 'message',
              messageType: 'error',
              content: t('No idle agent found matching "{{name}}".', {
                name: trimmedArgs,
              }),
            };
          }

          const label = matchingAgent.model.modelId;
          const result = await manager.applyAgentResult(matchingAgent.agentId);
          if (!result.success) {
            return {
              type: 'message',
              messageType: 'error',
              content: t('Failed to apply changes from {{label}}: {{error}}', {
                label,
                error: result.error ?? 'Unknown error',
              }),
            };
          }

          await config.cleanupArenaRuntime(true);
          return {
            type: 'message',
            messageType: 'info',
            content: t(
              'Applied changes from {{label}} to workspace. Arena session complete.',
              {
                label,
              },
            ),
          };
        }

        // No args → open the select dialog
        // 引数なし → 選択ダイアログを開く
        return {
          type: 'dialog',
          dialog: 'arena_select',
        };
      },
    },
  ],
};
