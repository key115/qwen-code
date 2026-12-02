/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createDebugLogger,
  ToolNames,
  FORK_SUBAGENT_TYPE,
} from '@qwen-code/qwen-code-core';
import type { AgentParams } from '@qwen-code/qwen-code-core';
import type {
  CommandContext,
  SlashCommand,
  SlashCommandActionReturn,
} from './types.js';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: スラッシュコマンド `/fork <指示>` の定義。現在の会話全体
// （システムプロンプト・履歴・ツール・モデル）を引き継いだバックグラウンドエージェントを起動し、
// 指示（directive）を並行して実行させる。メインの会話はブロックされない。
// 自前でエージェントを作らず、Agent ツール（ToolNames.AGENT。packages/core/src/tools/agent/ 配下）を
// `subagent_type: "fork"`・`run_in_background: true` で呼び出し、既存のバックグラウンドタスクの仕組みを再利用する。
// 処理の流れ: 引数・設定の検証 → 応答中でないこと・履歴があることの確認 → Agent ツールの実行 →
// 起動失敗の判定 → 「fork した」ことをメイン会話の履歴に記録 → 完了メッセージ。
// 対話モード専用（supportedModes: ['interactive']。バックグラウンドタスクパネルで進捗を追うため【推測】）。

const debugLogger = createDebugLogger('FORK_COMMAND');

// 【補足】空白・改行を 1 つの空白にまとめ、60 文字を超えたら 57 文字 + 「…」に切り詰める。
/** Short, human-readable label for the background-tasks panel. （バックグラウンドタスクパネル用の、短く読みやすいラベル） */
function deriveForkDescription(directive: string): string {
  const oneLine = directive.replace(/\s+/g, ' ').trim();
  return oneLine.length > 60 ? `${oneLine.slice(0, 57)}…` : oneLine;
}

// 【補足】ツール結果の表示オブジェクトが「status: 'failed'」かどうかを判定する型ガード。
// 戻り値の型 `display is { status: 'failed' }` は TypeScript のユーザー定義型ガードで、true を返した分岐では
// 引数 display がその型に絞り込まれる（Java の instanceof による型の絞り込みに近い）。
// unknown 型の値を安全に調べるため、null でないこと・オブジェクトであること・status プロパティがあることを順に確認する。
function hasFailedDisplayStatus(
  display: unknown,
): display is { status: 'failed' } {
  return (
    display !== null &&
    typeof display === 'object' &&
    'status' in display &&
    (display as { status?: unknown }).status === 'failed'
  );
}

export const forkCommand: SlashCommand = {
  name: 'fork',
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive'] as const,
  argumentHint: '<directive>',
  get description() {
    return t('Spawn a background agent that inherits the full conversation');
  },
  action: async (
    context: CommandContext,
    args: string,
  ): Promise<void | SlashCommandActionReturn> => {
    const directive = args.trim();
    if (!directive) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Please provide a directive. Usage: /fork <directive>'),
      };
    }

    const { config } = context.services;
    const { ui } = context;

    if (!config) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Config is not available.'),
      };
    }

    // Guard: streaming or awaiting tool confirmation — forking mid-flight
    // would snapshot an inconsistent conversation state.
    // ガード: ストリーミング中、またはツール実行の確認待ちの最中に fork すると、
    // 一貫しない会話状態をスナップショットしてしまう。
    // 【補足】isIdleRef は UI 側が保持する「アイドル状態か」の参照（React の ref）。
    // 未提供（undefined）の場合は `=== false` が成り立たないので通過させる。
    if (ui.isIdleRef?.current === false) {
      return {
        type: 'message',
        messageType: 'error',
        content: t(
          'Cannot fork while a response or tool call is in progress. Wait for it to finish or resolve the pending tool call.',
        ),
      };
    }

    if (!config.getModel()) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('No model configured.'),
      };
    }

    // Guard: a fork inherits the conversation history; there must be one.
    // ガード: fork は会話履歴を引き継ぐので、履歴が存在しなければならない。
    let hasHistory = false;
    try {
      hasHistory = (config.getLlmClient().getHistoryShallow() ?? []).length > 0;
    } catch (error) {
      debugLogger.debug('Failed to read history before /fork:', error);
      hasHistory = false;
    }
    if (!hasHistory) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Cannot fork before the first conversation turn.'),
      };
    }

    // Route through the Agent tool's background path. `subagent_type: "fork"`
    // explicitly selects the FORK_AGENT (omitting it would launch a
    // general-purpose subagent instead). This reuses the full background
    // machinery: registration in the BackgroundTaskRegistry, live activity
    // streaming, a JSONL transcript, completion stats, and a terminal
    // task-notification — all surfaced by the existing background-tasks
    // pill/dialog (↑/↓ to select, view details, `x` to stop). The fork
    // inherits the parent system prompt, history, tools, and model.
    //
    // 日本語
    // Agent ツールのバックグラウンド経路を通す。`subagent_type: "fork"` で FORK_AGENT を明示的に選ぶ
    // （省略すると代わりに汎用のサブエージェントが起動する）。これにより、バックグラウンド処理の仕組みを
    // まるごと再利用できる: BackgroundTaskRegistry への登録、活動状況のライブ配信、JSONL のトランスクリプト、
    // 完了時の統計、終了時のタスク通知。これらはすべて既存のバックグラウンドタスクのピル/ダイアログ
    // （↑/↓ で選択、詳細表示、`x` で停止）に表示される。fork は親のシステムプロンプト、履歴、ツール、
    // モデルを引き継ぐ。
    const agentTool = config.getToolRegistry().getTool(ToolNames.AGENT);
    if (!agentTool) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('The agent tool is unavailable; cannot fork.'),
      };
    }

    const params: AgentParams = {
      description: deriveForkDescription(directive),
      prompt: directive,
      subagent_type: FORK_SUBAGENT_TYPE,
      run_in_background: true,
    };

    // 【補足】中断シグナルが渡されなければ、決して中断されないダミーのシグナルを作って使う。
    // 実行前後で中断されていたら何も表示せずに終える（ユーザーが Esc で取り消した場合）。
    // `agentTool.build(params)` でパラメーターを検証したツール呼び出し（invocation）を作り、execute() で実行する。
    // run_in_background なので execute() はエージェントの起動・登録が済んだ時点で返る。
    const signal = context.abortSignal ?? new AbortController().signal;
    if (signal.aborted) return;

    let result;
    try {
      result = await agentTool.build(params).execute(signal);
    } catch (error) {
      if (signal.aborted) return;
      return {
        type: 'message',
        messageType: 'error',
        content: t('Failed to launch fork: {{error}}', {
          error: error instanceof Error ? error.message : String(error),
        }),
      };
    }
    if (signal.aborted) return;

    // A failed launch (e.g. the background-agent concurrency cap is reached, or
    // registration throws) does NOT reject — the Agent tool returns a result
    // whose display status is 'failed'. Surface that instead of a misleading
    // success message.
    // 起動の失敗（例: バックグラウンドエージェントの同時実行数の上限に達した、または登録で例外が出た）は
    // reject（Promise の拒否）にならず、Agent ツールは表示ステータスが 'failed' の結果を返す。
    // 誤解を招く成功メッセージの代わりに、それを表示する。
    const display = result?.returnDisplay;
    if (hasFailedDisplayStatus(display)) {
      const reason =
        typeof result.llmContent === 'string' && result.llmContent.trim()
          ? result.llmContent.trim()
          : t('the background agent could not be started.');
      return {
        type: 'message',
        messageType: 'error',
        content: t('Failed to launch fork: {{error}}', { error: reason }),
      };
    }

    // 【補足】メイン会話の履歴に「ユーザーが /fork を実行した」ことを user メッセージとして追記する。
    // これにより、後でバックグラウンドエージェントの完了通知が来たときに、モデルが文脈を理解できる。
    // 記録に失敗しても fork 自体は起動済みなので、デバッグログだけ出して成功扱いにする。
    try {
      config.getLlmClient().addHistory({
        role: 'user',
        parts: [
          {
            text: t(
              'User launched a background fork via /fork: {{directive}}',
              {
                directive,
              },
            ),
          },
        ],
      });
    } catch (error) {
      debugLogger.debug('Failed to record fork event in history:', error);
    }

    return {
      type: 'message',
      messageType: 'info',
      content: t(
        'Forked into a background agent. It inherits this conversation and runs without blocking — track it in the background tasks panel; it reports back when done.',
      ),
    };
  },
};
