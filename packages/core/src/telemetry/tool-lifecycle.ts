/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 1 回のツール呼び出し（tool call）の「開始」「終了」を
// tool_lifecycle イベントとして生成し、チャット記録（ChatRecordingService）へ永続化する。
// UI やトラジェクトリ表示はこのイベントから「実行中/成功/失敗/キャンセル」と実行時間を復元する。
// 主な呼び出し元:
//   - packages/core/src/agents/runtime/agent-core.ts（サブエージェントのツール実行）
//   - packages/cli/src/acp-integration/session/Session.ts / acp-tool-batch.ts /
//     emitters/tool-call-emitter.ts（ACP セッションのツール実行）
// 関連: packages/sdk-typescript/src/daemon/ui/tool-lifecycle.ts（同じイベント形を読む側）。
import { randomUUID } from 'node:crypto';
import type { Config } from '../config/config.js';
import { subagentIdentityContext } from '../utils/subagentNameContext.js';
import { isChatRecordingSuppressed } from '../utils/chat-recording-suppression-context.js';
import { createDebugLogger } from '../utils/debugLogger.js';

// 【補足】サブエージェント終了後も、まだ終わっていないツールの終了イベントを待つ猶予時間（30 秒）。
// packages/core/src/agents/agent-transcript.ts と packages/cli/src/acp-integration/session/SubAgentTracker.ts
// で setTimeout の待ち時間として使われ、経過後にライフサイクル購読を打ち切る。
export const TOOL_LIFECYCLE_DRAIN_MS = 30_000;

export type ToolLifecycleOutcome = 'success' | 'error' | 'cancelled';
// 【補足】文字列リテラルのユニオン型（union type）。Java の enum に近いが、実体はただの文字列。
// outcome は「呼び出しとしての結末」、executionStatus は「実際にツール本体が走ったか/どう終わったか」。
// 例: 実行前にエラーで終わった呼び出しは outcome='error' / executionStatus='not_started'
// （agent-core.ts の .finish('error', 'not_started') など）。
export type ToolExecutionStatus = 'not_started' | ToolLifecycleOutcome;
// 【補足】全イベント共通のフィールド。v はスキーマバージョン、executionId は 1 回の実行ごとに
// 新規採番する UUID（同じ callId が再実行されても区別できるようにするため【推測】）。
interface ToolLifecycleBase {
  v: 1;
  kind: 'tool';
  sessionId: string;
  executionId: string;
  callId: string;
  toolName: string;
  subagentId?: string;
}
// 【補足】交差型（&）と判別可能なユニオン（discriminated union）の組み合わせ。
// phase / executionStatus の値によって存在するフィールドが変わる:
//   1. started: 実行開始。startedAt を持つ。
//   2. ended + not_started: 開始前に終わった（startedAt・実行時間なし）。
//   3. ended + 実行済み: startedAt と executionDurationMs（ミリ秒）を持つ。
// Java ならサブクラスで表すところを、型レベルのパターンで表現している。
export type ToolLifecycleEvent = ToolLifecycleBase &
  (
    | { phase: 'started'; executionStatus: 'running'; startedAt: number }
    | {
        phase: 'ended';
        executionStatus: 'not_started';
        outcome: ToolLifecycleOutcome;
        endedAt: number;
      }
    | {
        phase: 'ended';
        executionStatus: ToolLifecycleOutcome;
        outcome: ToolLifecycleOutcome;
        endedAt: number;
        startedAt: number;
        executionDurationMs: number;
      }
  );
// 【補足】チャット記録へ書き込むときの形。'event.name' キーで UI テレメトリイベントの種類を識別する。
export type ToolLifecycleRecord = ToolLifecycleEvent & {
  'event.name': 'tool_lifecycle';
};
const logger = createDebugLogger('TOOL_LIFECYCLE');

// 【補足】ツール呼び出し 1 件分のライフサイクル記録器を作るファクトリ関数。
// 戻り値は start()/finish() を持つオブジェクト（クロージャで状態を保持。Java の匿名クラスに近い）。
//   - options.subagentId: 未指定なら AsyncLocalStorage（subagentIdentityContext）から現在の
//     サブエージェント ID を引き継ぐ。
//   - options.persist: false ならチャット記録へ書かず、イベントを返すだけ（呼び出し側が別経路で送る）。
// 生成時点で「記録抑止中（isChatRecordingSuppressed）」なら以後のイベントはすべて捨てられる。
export function createToolLifecycle(
  config: Config,
  callId: string,
  toolName: string,
  options: { subagentId?: string; persist?: boolean } = {},
) {
  const suppressed = isChatRecordingSuppressed();
  const subagentId =
    options.subagentId ?? subagentIdentityContext.getStore()?.id;
  const base: ToolLifecycleBase = {
    v: 1,
    kind: 'tool',
    sessionId: config.getSessionId(),
    executionId: randomUUID(),
    callId,
    toolName,
    ...(subagentId ? { subagentId } : {}),
  };
  const recorder =
    options.persist === false ? undefined : config.getChatRecordingService();
  let startedAt: number | undefined;
  let monotonicStart: number | undefined;
  let ended = false;
  // 【補足】イベントを（必要なら）永続化して返す内部関数。抑止中は undefined を返し、
  // 呼び出し側は「何も発行されなかった」と判断できる。記録失敗は警告ログのみでツール実行は止めない。
  const publish = (event: ToolLifecycleEvent) => {
    if (suppressed) return undefined;
    if (options.persist !== false) {
      try {
        recorder?.recordUiTelemetryEvent({
          ...event,
          'event.name': 'tool_lifecycle',
        });
      } catch (error) {
        logger.warn('Failed to record tool lifecycle:', error);
      }
    }
    return event;
  };
  return {
    start(
      epoch = Date.now(),
      resolvedToolName?: string,
    ): ToolLifecycleEvent | undefined {
      // 【補足】二重 start や終了後の start は無視する（冪等にするため）。
      if (ended || startedAt !== undefined) return undefined;
      startedAt = epoch;
      // 【補足】実行時間の計測には壁時計（Date.now）ではなく単調増加の performance.now() を使う。
      // システム時刻の変更で所要時間が負になったりしないようにするため。
      monotonicStart = performance.now();
      if (resolvedToolName) base.toolName = resolvedToolName;
      return publish({
        ...base,
        phase: 'started',
        executionStatus: 'running',
        startedAt,
      });
    },
    finish(
      outcome: ToolLifecycleOutcome,
      executionStatus: ToolExecutionStatus,
      executionDurationMs?: number,
    ): ToolLifecycleEvent | undefined {
      // 【補足】finish は 1 回だけ有効。以後の start/finish はすべて無視される。
      if (ended) return undefined;
      ended = true;
      const terminal = {
        ...base,
        phase: 'ended' as const,
        outcome,
        // 【補足】時計の巻き戻りがあっても endedAt が startedAt より前にならないよう補正する。
        endedAt: Math.max(startedAt ?? 0, Date.now()),
      };
      // 【補足】start() されないまま終わった場合は「未実行（not_started）」として記録する。
      if (startedAt === undefined) {
        return publish({ ...terminal, executionStatus: 'not_started' });
      }
      // 【補足】開始済みなのに呼び出し側が not_started と言ってきた場合は矛盾なので error 扱い。
      // 実行時間は呼び出し側の計測値を優先し、無ければ start からの経過時間を使う
      // （monotonicStart! の ! は「ここでは undefined でない」と型チェッカーに伝える非 null 表明）。
      return publish({
        ...terminal,
        executionStatus:
          executionStatus === 'not_started' ? 'error' : executionStatus,
        startedAt,
        executionDurationMs:
          executionDurationMs ??
          Math.max(0, Math.round(performance.now() - monotonicStart!)),
      });
    },
  };
}
