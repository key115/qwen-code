/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CoreEvent,
  coreEvents,
  type Config,
  runLogger,
  type TranscriptWriterHandle,
} from '@qwen-code/core';
import {
  getPreferredContextWindow,
  getPreferredGeneration,
  getPreferredReasoningEffort,
} from './modelPreference.js';

// 【補足】このファイルの役割: 現在の実行時設定（モデル、推論強度、コンテキストウィンドウ、生成パラメータ）を
// セッションのトランスクリプト（会話履歴ファイル）に記録する。記録した値は、後でセッションを再開する際に
// resumeModel.ts の restoreRuntimeConfigFromResumeData() で読み戻される。
// 主な呼び出し元: ui/hooks/useLocalTuiSessionOrchestrator.ts（TUI）、
// thread-manager/thread-session/threadSession.ts（複数セッションを扱うホスト）。

// 【補足】現在の設定を 1 回だけトランスクリプトに書き込む。writer が無い（記録しないモード）なら何もしない。
// reason はログ用の記録理由（例: 'model_changed'）。
export async function recordTranscriptRuntimeConfig(
  config: Config,
  writer: TranscriptWriterHandle | null | undefined,
  reason: string,
): Promise<void> {
  if (!writer) {
    return;
  }

  const modelKey = config.getModel();
  const identity = config.getModelRequestIdentity();
  const sessionId = config.getSessionId();
  const model = await config.getModelProviderManager().getModel(modelKey);
  // 【補足】await 中にモデル/セッションが切り替わっていたら、古い設定を書き込まないよう中断する。
  if (
    modelKey !== config.getModel() ||
    identity !== config.getModelRequestIdentity() ||
    sessionId !== config.getSessionId()
  )
    return;
  const reasoningEffort = getPreferredReasoningEffort(config, model);
  const contextWindow = getPreferredContextWindow(config, model);
  await writer.recordRuntimeConfig({
    model: modelKey,
    reasoningEffort: reasoningEffort ?? null,
    contextWindow: contextWindow ?? null,
    generation: getPreferredGeneration(config, model) ?? null,
  });
  runLogger.log(
    '[session.runtime_config] transcript.recorded',
    `session=${writer.getSessionId()}`,
    `model=${modelKey}`,
    `reasoning_effort=${reasoningEffort ?? 'none'}`,
    `context_window=${contextWindow ?? 'none'}`,
    `reason=${reason}`,
  );
}

export interface TranscriptRuntimeConfigRecorderOptions {
  /**
   * 会话归属。多会话宿主必须传：coreEvents 是进程级总线，不过滤会把别的会话的
   * 模型切换写进本会话 transcript。单会话进程（TUI）沿用裸订阅。
   *
   * 日本語
   * セッションの帰属先。複数セッションを扱うホストでは必ず渡すこと。coreEvents はプロセス全体で共有される
   * イベントバスなので、絞り込まないと別セッションのモデル切り替えがこのセッションのトランスクリプトに
   * 書き込まれてしまう。単一セッションのプロセス（TUI）では従来どおり絞り込みなしで購読する。
   */
  readonly sessionId?: string;
}

// 【補足】モデル・推論強度・コンテキストウィンドウの変更イベントを購読し、変更のたびに
// recordTranscriptRuntimeConfig() を呼んで記録する。戻り値は購読解除関数（セッション終了時に呼ぶ）。
// getWriter を関数で受け取るのは、writer がセッション途中で差し替わる可能性があるため（呼び出し時点の値を使う）。
export function registerTranscriptRuntimeConfigRecorder(
  config: Config,
  getWriter: () => TranscriptWriterHandle | null | undefined,
  options: TranscriptRuntimeConfigRecorderOptions = {},
): () => void {
  // 【補足】イベントハンドラは同期関数なので、非同期の記録処理は `void` で投げっぱなし（fire-and-forget）にし、
  // 失敗は catch で警告ログに残すだけにする（未処理の Promise rejection を防ぐ）。
  const record = (reason: string) => {
    void recordTranscriptRuntimeConfig(config, getWriter(), reason).catch(
      (error) => {
        runLogger.warn(
          '[session.runtime_config] transcript.record_failed',
          error,
          `session=${getWriter()?.getSessionId() ?? 'none'}`,
          `reason=${reason}`,
        );
      },
    );
  };

  const handleModelChanged = () => record('model_changed');
  const handleReasoningEffortChanged = () => record('reasoning_effort_changed');
  const handleContextWindowChanged = () => record('context_window_changed');

  // 【補足】sessionId 指定あり: そのセッションのイベントだけを購読する（複数セッションのホスト向け）。
  if (options.sessionId !== undefined) {
    const sessionId = options.sessionId;
    const unsubscribers = [
      coreEvents.onSessionEvent(
        CoreEvent.ModelChanged,
        sessionId,
        handleModelChanged,
      ),
      coreEvents.onSessionEvent(
        CoreEvent.ReasoningEffortChanged,
        sessionId,
        handleReasoningEffortChanged,
      ),
      coreEvents.onSessionEvent(
        CoreEvent.ContextWindowChanged,
        sessionId,
        handleContextWindowChanged,
      ),
    ];
    return () => {
      for (const unsubscribe of unsubscribers) unsubscribe();
    };
  }

  // 【補足】sessionId 指定なし: プロセス全体のイベントをそのまま購読する（単一セッションの TUI 向け）。
  coreEvents.on(CoreEvent.ModelChanged, handleModelChanged);
  coreEvents.on(CoreEvent.ReasoningEffortChanged, handleReasoningEffortChanged);
  coreEvents.on(CoreEvent.ContextWindowChanged, handleContextWindowChanged);

  return () => {
    coreEvents.off(CoreEvent.ModelChanged, handleModelChanged);
    coreEvents.off(
      CoreEvent.ReasoningEffortChanged,
      handleReasoningEffortChanged,
    );
    coreEvents.off(CoreEvent.ContextWindowChanged, handleContextWindowChanged);
  };
}
