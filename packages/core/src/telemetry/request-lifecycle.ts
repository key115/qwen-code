/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import { subagentIdentityContext } from '../utils/subagentNameContext.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { isInternalPromptId } from '../utils/internalPromptIds.js';
import { isChatRecordingSuppressed } from '../utils/chat-recording-suppression-context.js';

// 【補足】このファイルの役割: LLM への 1 回の API リクエストについて「開始」と「終了」の
// ライフサイクルイベントを発行する小さなヘルパー。
// - 呼び出し元: packages/core/src/core/loggingContentGenerator/loggingContentGenerator.ts の
//   generateContent() / generateContentStream() が startRequestLifecycle() を呼び、
//   応答完了・エラー・中断時に戻り値の finish(outcome) を呼ぶ。
// - 発行先は 2 つ: (1) ChatRecordingService への UI テレメトリ記録（セッション履歴の JSONL）、
//   (2) Config.notifyRequestLifecycle() 経由のリスナー（例: packages/cli/src/acp-integration/
//   session/Session.ts が onRequestLifecycle() で購読し、ACP クライアントへ進捗を伝える）。
// - 内部用プロンプト（プロンプト候補生成・投機実行・side-query など）や記録抑止中のリクエストは
//   どちらにも発行しない。

const debugLogger = createDebugLogger('REQUEST_LIFECYCLE');

// 【補足】開始・終了イベントに共通するフィールド。v はスキーマのバージョン、
// kind はイベント種別の判別子（将来 'request' 以外の種類を追加できるようにする意図【推測】）。
// subagentId はサブエージェント内から呼ばれた場合のみ付与される。
interface RequestLifecycleBase {
  v: 1;
  kind: 'request';
  executionId: string;
  sessionId: string;
  promptId: string;
  model: string;
  startedAt: number;
  subagentId?: string;
}

export type RequestLifecycleOutcome =
  | 'success'
  | 'error'
  | 'cancelled'
  | 'interrupted';

// 【補足】交差型（&）と判別可能ユニオン（discriminated union）の組み合わせ。
// 共通フィールドに加えて phase が 'started' か 'ended' かで持てるフィールドが変わる。
// TypeScript では `if (e.phase === 'ended')` と分岐すると e.durationMs 等が型安全に参照できる
// （Java の sealed interface + パターンマッチに近い使い方）。
export type RequestLifecycleEvent = RequestLifecycleBase &
  (
    | { phase: 'started' }
    | {
        phase: 'ended';
        endedAt: number;
        durationMs: number;
        outcome: RequestLifecycleOutcome;
        reason?: 'consumer_closed';
      }
  );

export type RequestLifecycleRecord = RequestLifecycleEvent & {
  'event.name': 'request_lifecycle';
};

// 【補足】リクエスト開始時に呼び、'started' イベントを即座に発行する。
// 戻り値は finish(outcome) を持つオブジェクトで、呼び出し側が終了時に一度だけ呼ぶ想定。
// finish が複数回呼ばれても ended フラグで 2 回目以降は無視される（冪等）。
// executionId は 1 回の API 呼び出しを識別する ID、promptId はユーザープロンプト単位の ID。
export function startRequestLifecycle(
  config: Config,
  executionId: string,
  promptId: string,
  model: string,
) {
  // 【補足】内部用プロンプト ID（'prompt_suggestion' / 'forked_query' / 'speculation' /
  // 'side-query:' 接頭辞。utils/internalPromptIds.ts 参照）や、記録抑止コンテキスト
  // （AsyncLocalStorage ベース）の中ではイベントを一切発行しない。
  const suppressed =
    isInternalPromptId(promptId) || isChatRecordingSuppressed();
  const identity = subagentIdentityContext.getStore();
  const base: RequestLifecycleBase = {
    v: 1,
    kind: 'request',
    executionId,
    sessionId: config.getSessionId(),
    promptId,
    model,
    startedAt: Date.now(),
    ...(identity ? { subagentId: identity.id } : {}),
  };
  const recorder = config.getChatRecordingService();
  // 【補足】記録とリスナー通知はそれぞれ try/catch で独立させ、片方の失敗が
  // もう片方や本来の LLM リクエスト処理に波及しないようにしている（テレメトリは副作用のみ）。
  const publish = (event: RequestLifecycleEvent) => {
    if (suppressed) return;
    try {
      recorder?.recordUiTelemetryEvent({
        ...event,
        'event.name': 'request_lifecycle',
      });
    } catch (error) {
      debugLogger.warn('Failed to record request lifecycle:', error);
    }
    try {
      config.notifyRequestLifecycle(event);
    } catch (error) {
      debugLogger.warn('Failed to notify request lifecycle:', error);
    }
  };
  publish({ ...base, phase: 'started' });
  let ended = false;
  return {
    finish(outcome: RequestLifecycleOutcome) {
      if (ended) return;
      ended = true;
      // 【補足】システム時計が巻き戻っても durationMs が負にならないよう、
      // 終了時刻は開始時刻以上にクランプする。'interrupted'（呼び出し側がストリームを
      // 途中で閉じた）場合のみ reason: 'consumer_closed' を付ける。
      const endedAt = Math.max(base.startedAt, Date.now());
      publish({
        ...base,
        phase: 'ended',
        endedAt,
        durationMs: endedAt - base.startedAt,
        outcome,
        ...(outcome === 'interrupted'
          ? { reason: 'consumer_closed' as const }
          : {}),
      });
    },
  };
}
