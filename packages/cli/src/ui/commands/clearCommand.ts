/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SlashCommand } from './types.js';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';
import { getInteractiveModSession } from '../../services/interactive-mod-session.js';
import {
  uiTelemetryService,
  SessionEndReason,
  ToolNames,
  createDebugLogger,
} from '@qwen-code/qwen-code-core';
import {
  flushRunUsageOnSessionSwap,
  persistSessionUsageOnClose,
} from '../../utils/usage-persistence.js';
import {
  hasBlockingBackgroundWork,
  buildBackgroundWorkBlockedMessage,
  resetBackgroundStateForSessionSwitch,
} from '../utils/backgroundWorkUtils.js';
import process from 'node:process';

// 【補足】このファイルの役割: スラッシュコマンド `/clear`（別名 `/reset`, `/new`）の定義。
// 会話履歴を消してコンテキストを空けるだけでなく、新しいセッション ID を発行して
// 「新しいセッションへ切り替える」処理を行う。主な手順:
//   1. ブロックするバックグラウンド作業があれば中止を促すエラーを返す
//   2. SessionEnd フックを発火し、旧セッションのバックグラウンド処理を中断する
//   3. 使用量（トークン等）の記録を保存し、新セッションを開始する
//   4. テレメトリ・スキル読み込み状態・UI をリセットし、LLM クライアントのチャットを作り直す
// services/BuiltinCommandLoader.ts で登録される。

// 【補足】`CLEAR_COMMAND` タグ付きのデバッグロガー。デバッグモード時のみ出力される。
const debugLogger = createDebugLogger('CLEAR_COMMAND');

export const clearCommand: SlashCommand = {
  name: 'clear',
  altNames: ['reset', 'new'],
  get description() {
    return t('Clear conversation history and free up context');
  },
  kind: CommandKind.BUILT_IN,
  // Session rotation must finish before the UI admits another turn.
  // セッションの切り替えが終わるまで、UI は次のターンを受け付けてはならない（そのため Esc でキャンセル不可）。
  canCancel: false,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  action: async (context, _args) => {
    const { config } = context.services;

    // 【補足】/clear によってどれだけメモリが解放されたかを、デバッグ時に前後比較で記録する。
    const memBefore = process.memoryUsage();
    if (debugLogger.isEnabled()) {
      debugLogger.debug(
        `[CLEAR_START] Starting clear command, ` +
          `heapUsed=${(memBefore.heapUsed / 1024 / 1024).toFixed(1)}MB, ` +
          `rss=${(memBefore.rss / 1024 / 1024).toFixed(1)}MB`,
      );
    }

    if (config) {
      if (hasBlockingBackgroundWork(config)) {
        const baseMessage =
          "Stop the current session's running background tasks before starting a new session.";
        // Name the blocking entries so the user can act without first
        // discovering /tasks exists (issue #8741). The transient debug
        // line stays one line; the returned error carries the list.
        //
        // 日本語
        // ブロックしている項目名を示し、ユーザーが /tasks の存在を知らなくても対処できるようにする
        // （issue #8741）。一時的なデバッグ行は 1 行のままにし、返すエラーに一覧を載せる。
        context.ui.setDebugMessage(baseMessage);
        // Return the error in every mode. Interactive mode used to bail
        // with only the transient debug line above, so a blocked /clear
        // looked like the command silently did nothing (issue #5949).
        //
        // 日本語
        // どのモードでもエラーを返す。以前の対話モードは上の一時的なデバッグ行だけを出して
        // 処理を打ち切っていたため、ブロックされた /clear がまるで何もしなかったように見えた（issue #5949）。
        return {
          type: 'message' as const,
          messageType: 'error' as const,
          content: buildBackgroundWorkBlockedMessage(config, baseMessage),
        };
      }

      // Fire SessionEnd event (non-blocking to avoid UI lag)
      // SessionEnd イベントを発火する（UI の遅延を避けるため完了を待たない）
      // 【補足】ユーザー定義のフック（hooks 設定）が失敗してもデバッグログに警告を出すだけにする。
      config
        .getHookSystem()
        ?.fireSessionEndEvent(SessionEndReason.Clear)
        .catch((err) => {
          config.getDebugLogger().warn(`SessionEnd hook failed: ${err}`);
        });

      // Abort old-session async work before creating the new session so
      // cancellation notifications cannot leak across the reset boundary.
      //
      // 日本語
      // 新しいセッションを作る前に旧セッションの非同期処理を中断し、キャンセル通知が
      // リセットの境界を越えて新セッションに漏れ込まないようにする。
      // 【補足】notify: false は「中断した」旨をモデルへ通知しない指定。対象はバックグラウンドエージェント、
      // モニター、バックグラウンドシェルの 3 種類のレジストリ。
      config.getBackgroundTaskRegistry().abortAll({ notify: false });
      config.getMonitorRegistry().abortAll({ notify: false });
      config.getBackgroundShellRegistry().abortAll();
      resetBackgroundStateForSessionSwitch(config);

      const previousSessionId = config.getSessionId();
      const isAcp = context.executionMode === 'acp';
      if (isAcp) {
        // ACP hosts multiple sessions in one process: persist and immediately
        // clear only this session's bucket before any await so a later error
        // cannot double-write and sibling sessions remain untouched.
        //
        // 日本語
        // ACP は 1 つのプロセスで複数のセッションを扱う。そのため await の前に、このセッション分の
        // 使用量だけを保存して即座に消去する。こうすれば後でエラーが起きても二重書き込みにならず、
        // 同じプロセスの他のセッションにも影響しない。
        // 【補足】対話/非対話モードでは 1 プロセス 1 セッションなので、flushRunUsageOnSessionSwap() で
        // 旧セッションの使用量をまとめて書き出す。
        persistSessionUsageOnClose(config, previousSessionId);
        uiTelemetryService.resetSession(previousSessionId);
      } else {
        flushRunUsageOnSessionSwap(config, previousSessionId);
      }

      const interactiveMods = getInteractiveModSession(config);
      interactiveMods?.invalidateTools();
      const newSessionId = config.startNewSession();
      // In ACP, notify the session of the switch before yielding to old work.
      // ACP では、古い処理に制御を譲る（await する）前に、切り替えをセッションへ通知する。
      // 【補足】config.startNewSession() が新しいセッション ID を発行し、以降の記録先が切り替わる。
      if (interactiveMods) await interactiveMods.syncSession('clear');

      // Reset UI telemetry metrics for the new session
      // 新しいセッション用に UI テレメトリの集計値をリセットする
      // 【補足】ACP ではセッション単位で削除・リセットし、それ以外では全体をリセットする。
      if (isAcp) {
        if (previousSessionId && previousSessionId !== newSessionId) {
          uiTelemetryService.removeSession(previousSessionId);
        }
        if (newSessionId) {
          uiTelemetryService.resetSession(newSessionId);
        }
      } else {
        uiTelemetryService.reset();
      }

      // Clear loaded-skills tracking so /context doesn't show stale data
      // 読み込み済みスキルの記録を消し、/context が古いデータを表示しないようにする
      // 【補足】`'clearLoadedSkills' in skillTool` はプロパティの存在で判定する型ガード的な書き方。
      // ツールの型がメソッドを持つと静的に分からないため、確認後に型アサーションで呼び出している。
      const skillTool = config
        .getToolRegistry()
        ?.getAllTools()
        .find((tool) => tool.name === ToolNames.SKILL);
      if (skillTool && 'clearLoadedSkills' in skillTool) {
        (skillTool as { clearLoadedSkills(): void }).clearLoadedSkills();
      }

      if (newSessionId && context.session.startNewSession) {
        context.session.startNewSession(newSessionId);
      }

      // Clear UI first for immediate responsiveness
      // 体感の応答性を良くするため、まず UI を消去する
      context.ui.clear(newSessionId);

      const llmClient = config.getLlmClient();
      if (llmClient) {
        context.ui.setDebugMessage(
          t('Starting a new session, resetting chat, and clearing terminal.'),
        );
        // If resetChat fails, the exception will propagate and halt the command,
        // which is the correct behavior to signal a failure to the user.
        //
        // 日本語
        // resetChat が失敗した場合は例外がそのまま伝播してコマンドが停止する。
        // ユーザーに失敗を知らせる方法としてはそれが正しい挙動である。
        // 【補足】resetChat() は LLM との会話（チャット履歴・システムプロンプト等）を作り直す。
        await llmClient.resetChat();
      } else {
        context.ui.setDebugMessage(t('Starting a new session and clearing.'));
      }
    } else {
      context.ui.setDebugMessage(t('Starting a new session and clearing.'));
      context.ui.clear();
    }

    const memAfter = process.memoryUsage();
    if (debugLogger.isEnabled()) {
      const heapDiff = (memAfter.heapUsed - memBefore.heapUsed) / 1024 / 1024;
      const rssDiff = (memAfter.rss - memBefore.rss) / 1024 / 1024;
      debugLogger.debug(
        `[CLEAR_END] Clear command completed, ` +
          `heapUsed=${(memAfter.heapUsed / 1024 / 1024).toFixed(1)}MB, ` +
          `rss=${(memAfter.rss / 1024 / 1024).toFixed(1)}MB, ` +
          `heapDiff=${heapDiff.toFixed(1)}MB, ` +
          `rssDiff=${rssDiff.toFixed(1)}MB`,
      );
    }

    // 【補足】非対話/ACP モードでは画面消去が見えないため、完了メッセージを返す。
    if (context.executionMode !== 'interactive') {
      return {
        type: 'message' as const,
        messageType: 'info' as const,
        content: 'Context cleared. Previous messages are no longer in context.',
      };
    }
    return;
  },
};
