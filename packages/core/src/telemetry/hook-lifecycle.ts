/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type { Config } from '../config/config.js';
import type { HookExecutionOwner } from '../hooks/hook-execution-context.js';
import type { HookConfig, HookExecutionResult } from '../hooks/types.js';
import { isChatRecordingSuppressed } from '../utils/chat-recording-suppression-context.js';
import { isInternalPromptId } from '../utils/internalPromptIds.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import type {
  HookLifecycleBase,
  HookLifecycleEvent,
  HookLifecycleOutcome,
  HookLifecycleSource,
} from './hook-lifecycle-contract.js';

// 【補足】このファイルの役割: フック 1 回の実行について、ライフサイクルイベント（形式は
// hook-lifecycle-contract.ts）を生成し、チャット記録（ChatRecordingService.recordUiTelemetryEvent）に保存する。
// 呼び出し元: hooks/hookEventHandler.ts の onHookStart コールバック（各フックの開始時）。
// 保存された記録は後で session-transcript-reader.ts などが読み戻し、ターンごとのフック実行一覧として UI に出す。
const logger = createDebugLogger('HOOK_LIFECYCLE');

// 【補足】フック実行の開始を記録し、終了時に呼ぶ finish() を持つオブジェクトを返す。
// 記録対象外の場合は undefined を返す（呼び出し側は ?. で安全に無視できる）。記録対象外の条件:
// - 履歴上のプロンプト ID が無い、サブエージェント（agentId が null でない）による実行、内部用プロンプト
// - チャット記録が抑制されているコンテキスト（isChatRecordingSuppressed）
// - SessionStart / SessionEnd / SessionDelete（特定のターンに属さないセッション単位のイベント）
// - 実行元セッションが現在の Config のセッションと異なる
// 引数 index はフック設定内の順番で、名前の無いフックの表示名（"command #1" 等）に使う。
// テレメトリの失敗でフック実行自体を止めないよう、全体を try/catch で包んでいる。
export function startHookLifecycle(
  config: Config,
  owner: HookExecutionOwner,
  eventName: string,
  hook: HookConfig,
  index: number,
  source: HookLifecycleSource,
):
  | {
      started: HookLifecycleEvent;
      finish(
        result: HookExecutionResult,
        outcome: HookLifecycleOutcome,
      ): HookLifecycleEvent | undefined;
    }
  | undefined {
  try {
    if (
      !owner.historyPromptId ||
      owner.agentId !== null ||
      isInternalPromptId(owner.historyPromptId) ||
      isChatRecordingSuppressed() ||
      ['SessionStart', 'SessionEnd', 'SessionDelete'].includes(eventName) ||
      owner.sessionId !== config.getSessionId()
    )
      return undefined;
    const base: HookLifecycleBase = {
      v: 1,
      kind: 'hook',
      executionId: randomUUID(),
      runtimeId: owner.runtimeId,
      sessionId: owner.sessionId,
      promptId: owner.historyPromptId,
      agentId: null,
      eventName,
      hookType: hook.type,
      source,
      name:
        hook.name
          ?.replace(/\p{Cc}/gu, '')
          .trim()
          .slice(0, 80) || `${hook.type} #${index + 1}`,
      startedAt: Date.now(),
    };
    const recorder = config.getChatRecordingService?.();
    // 【補足】performance.now() は単調増加する時計で、システム時刻の変更の影響を受けない。
    // 非同期ディスパッチまでの所要時間（dispatchDurationMs）を正確に測るために使う。
    const monotonicStart = performance.now();
    // 【補足】イベントを記録して、そのまま返すヘルパー。記録失敗は警告ログのみ。
    const record = (event: HookLifecycleEvent) => {
      try {
        recorder?.recordUiTelemetryEvent({
          ...event,
          'event.name': 'hook_lifecycle',
        });
      } catch {
        logger.warn('Failed to record hook lifecycle');
      }
      return event;
    };
    let finished = false;
    // 【補足】started イベントは関数を返す時点で即座に記録される。
    // finish() は 1 回だけ有効（2 回目以降は undefined）。非同期フック（isAsync）が成功裏に
    // 送り出された場合は完了を待たないので 'dispatched'、それ以外は 'ended' として結果を記録する。
    // endedAt は startedAt 未満にならないよう Math.max で補正する（時計の巻き戻り対策）。
    return {
      started: record({ ...base, phase: 'started' }),
      finish(result, outcome) {
        if (finished) return undefined;
        finished = true;
        const endedAt = Math.max(base.startedAt, Date.now());
        return record(
          result.isAsync && result.success
            ? {
                ...base,
                phase: 'dispatched',
                dispatchedAt: endedAt,
                dispatchDurationMs: Math.max(
                  0,
                  performance.now() - monotonicStart,
                ),
              }
            : {
                ...base,
                phase: 'ended',
                endedAt,
                durationMs: Math.max(0, result.duration),
                outcome,
                ...(result.exitCode !== undefined
                  ? { exitCode: result.exitCode }
                  : {}),
              },
        );
      },
    };
  } catch {
    logger.warn('Failed to start hook lifecycle');
    return undefined;
  }
}
