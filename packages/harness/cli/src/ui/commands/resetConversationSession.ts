/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  sessionStatsService,
  refreshSessionRegistryEntry,
  getOriginalCwd,
  setCwdAndNotify,
  HookEventName,
  type SessionEndReason,
  type SessionStartSource,
} from '@qwen-code/core';
import { MessageType } from '../types.js';
import type { CommandContext } from './types.js';

interface ResetConversationSessionOptions {
  sessionEndReason: SessionEndReason;
  sessionStartSource: SessionStartSource;
}

export async function resetConversationSession(
  context: CommandContext,
  options: ResetConversationSessionOptions,
): Promise<void> {
  const config = context.services.agentContext?.config;

  const hookSystem = config?.getHookSystem();
  if (hookSystem) {
    await hookSystem.fireSessionEndEvent(options.sessionEndReason);
  }

  // Output-style selections are pending until an explicit conversation reset.
  // Resolve before clearing history so a loading failure leaves it recoverable.
  // The prompt cache is invalidated only for the fresh conversation.
  // 出力スタイルの選択は、会話を明示的にリセットするまで保留する。
  // 読み込みに失敗しても履歴を復元できるよう、履歴を消す前にスタイルを確定する。
  // プロンプトキャッシュを無効にするのは新しい会話だけ。
  await config?.resetOutputStyleForNewSession();

  config?.injectionService.clear();

  // The topic title/intent is session-scoped state (see TopicState). A fresh
  // /clear or /new session must not inherit the previous session's topic,
  // otherwise session-identity consumers (agent-team naming, StatusLine session
  // name) keep reporting the old session's title after the reset.
  // トピックのタイトルと意図はセッション単位（TopicState を参照）。
  // /clear や /new で始めたセッションに以前のトピックを引き継がず、エージェントチームの命名や StatusLine のセッション名に古いタイトルが残るのを防ぐ。
  config?.topicState.reset();

  // Shell cwd cleanup: the Bash tool's persistent cwd lives as module-level
  // state in core's Shell.ts and survives session resets. A `cd` from the
  // previous session would otherwise leak into the fresh session, diverging
  // from a real CLI restart. Reset it to the original launch directory
  // (which worktree flows keep in sync via setOriginalCwd). Notify CWD
  // observers before SessionStart so relative FileChanged watcher paths are
  // synchronously rebased without waiting for external CwdChanged hooks.
  // Bash ツールの作業ディレクトリはコアの Shell.ts がモジュール単位で保持する。
  // 前のセッションの cd を引き継がず、CLI の再起動と同じ状態で始められるよう、起動時のディレクトリに戻す。
  // ワークツリーの操作では setOriginalCwd でこの場所を同期している。
  // 外部の CwdChanged フックを待たずに FileChanged の監視対象の相対パスを更新できるよう、SessionStart より先に作業ディレクトリのオブザーバーに通知する。
  setCwdAndNotify(getOriginalCwd());

  // Goal cleanup: /clear starts a fresh session, so any goal's in-memory /
  // persisted state must be wiped before Config switches to the new id.
  // /clear は新しいセッションを始める操作。
  // Config が新しい ID に切り替わる前に、メモリ上と保存済みの両方の目標状態を消去する。
  const goalManager = config?.getGoalManager();
  goalManager?.clearGoal({
    reason: 'user',
    triggerSource: 'session_reset',
    cause: 'session_reset',
  });

  config?.resetPermissionSession();

  let newSessionId: string | undefined;
  if (config) {
    newSessionId = randomUUID();
    config.setSessionId(newSessionId);
    // The process keeps the same peer socket across `/clear` and `/new`, so
    // replace its published identity in place instead of leaving peers with
    // the outgoing session's id and name.
    // /clear や /new の後もプロセスが同じピアソケットを使うため、公開済みの識別情報をその場で置き換え、終了したセッションの ID と名前が他のピアに残るのを防ぐ。
    refreshSessionRegistryEntry({ sessionId: newSessionId, name: undefined });
  }

  if (context.setMessages) {
    context.ui.setDebugMessage('Clearing terminal and resetting chat.');
    context.setMessages(() => []);
  } else {
    context.ui.setDebugMessage('Clearing terminal.');
  }

  let result;
  if (hookSystem) {
    result = await hookSystem.fireSessionStartEvent(
      options.sessionStartSource,
      config?.getModel(),
    );
  }

  await new Promise((resolve) => setImmediate(resolve));

  sessionStatsService.clear(newSessionId);
  context.ui.clear();

  if (result?.systemMessage) {
    context.ui.addItem(
      {
        type: MessageType.INFO,
        text: result.systemMessage,
      },
      Date.now(),
    );
  }

  const additionalContext = result?.getAdditionalContext();
  if (additionalContext && context.queueHookContext) {
    context.queueHookContext(
      additionalContext,
      HookEventName.SessionStart,
      'additionalContext',
    );
  }

  const stdoutForModel = result?.getStdoutForModel(HookEventName.SessionStart);
  if (stdoutForModel && !result?.suppressOutput && context.queueHookContext) {
    context.queueHookContext(
      stdoutForModel,
      HookEventName.SessionStart,
      'stdout',
    );
  }
}
