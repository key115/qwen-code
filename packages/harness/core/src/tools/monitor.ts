/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Monitor ツールの実装。LLM がシェルコマンド（例: `tail -f log | grep ERROR`）を
// バックグラウンドで起動し、その標準出力の 1 行 1 行を「イベント」として通知として受け取れるようにする。
// エージェントはポーリングや sleep をせずに作業を続け、イベントが来ると次のターンで通知が差し込まれる。
// 主な連携先:
// - services/shellExecutionService.ts: コマンド実行とバックグラウンド化
// - services/monitorEventPipeline.ts: stdout を行単位のイベントに分割し、流量過多なら停止を指示
// - services/messageQueueManager.ts: 通知をエージェントの入力キューへ積む（enqueuePendingNotification）
// - ExecutionLifecycleService: タイムアウトや過負荷時のプロセス停止

import { MODEL_ONLY_HINTS } from '../codemode/types.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolInvocation,
  type ToolResult,
} from './tools.js';
import type { Config } from '../config/config.js';
import type { ToolUseContext } from './tool-types.js';
import { MONITOR_TOOL_NAME } from './tool-names.js';
import {
  getCustomContextFromContext,
  snapshotCustomContext,
} from '../utils/sessionIdContext.js';
import {
  ShellExecutionService,
  type ShellExecutionHandle,
} from '../services/shellExecutionService.js';
import { ExecutionLifecycleService } from '../services/executionLifecycleService.js';
import { MonitorEventPipeline } from '../services/monitorEventPipeline.js';
import { buildMonitorEventNotificationXml } from '../services/taskNotification.js';
import { enqueuePendingNotification } from '../services/messageQueueManager.js';
import { createLocalBashTaskId } from '../tasks/task-id.js';
import { getCwd } from '../utils/Shell.js';
import { runLogger } from '../utils/runLogger.js';
import { isRemoteWorkerMode } from '../utils/headless.js';

// 【補足】タイムアウト関連の定数（ミリ秒）。既定 5 分、上限 1 時間、リモートワーカーモードでの上限 30 分。
// `300_000` の `_` は数値の桁区切り（Java と同じ書き方）。
export const MONITOR_DEFAULT_TIMEOUT_MS = 300_000;
export const MONITOR_MAX_TIMEOUT_MS = 3_600_000;
export const MONITOR_REMOTE_MAX_TIMEOUT_MS = 1_800_000;

// 【補足】LLM が渡す引数。command=監視コマンド、description=通知に表示する説明、
// timeout_ms=打ち切りまでの時間、persistent=true ならセッション終了（または TaskStop）まで動かし続ける。
export interface MonitorToolParams {
  command: string;
  description: string;
  timeout_ms?: number;
  persistent?: boolean;
}

// 【補足】起動結果。taskId は TaskStop 等で停止するときに使う ID。persistent のとき timeoutMs は 0。
export interface MonitorStartResult {
  taskId: string;
  timeoutMs: number;
  persistent: boolean;
}

// 【補足】LLM に提示する引数の JSON Schema。`as const` で 'object' などをリテラル型として固定し、
// スキーマ型の期待（type: 'object' 等の文字列リテラル）に合わせている。
const MONITOR_PARAMETER_SCHEMA = {
  type: 'object' as const,
  additionalProperties: false,
  properties: {
    command: {
      type: 'string' as const,
      description:
        'Shell command or script. Each stdout line is an event; exit ends the watch.',
    },
    description: {
      type: 'string' as const,
      description:
        'Short human-readable description of what you are monitoring (shown in notifications).',
    },
    timeout_ms: {
      type: 'number' as const,
      minimum: 1_000,
      default: MONITOR_DEFAULT_TIMEOUT_MS,
      description:
        'Kill the monitor after this deadline. Ignored when persistent is true.',
    },
    persistent: {
      type: 'boolean' as const,
      default: false,
      description:
        'Run for the lifetime of the session. Stop with TaskStop.',
    },
  },
  required: ['command', 'description'] as const,
};

// 【補足】リモートワーカーモード（クラウド上で動くヘッドレス実行）では無期限の監視を許さない。
// persistent を false にし、タイムアウトを最大 30 分に制限する（persistent 指定時はちょうど 30 分）。
// リソースを持ったまま放置されるのを防ぐため。それ以外のモードでは引数をそのまま返す。
export function applyMonitorRemoteTimeoutCap(params: {
  timeout_ms: number;
  persistent: boolean;
}): { timeout_ms: number; persistent: boolean } {
  if (!isRemoteWorkerMode()) return params;
  return {
    timeout_ms: params.persistent
      ? MONITOR_REMOTE_MAX_TIMEOUT_MS
      : Math.min(params.timeout_ms, MONITOR_REMOTE_MAX_TIMEOUT_MS),
    persistent: false,
  };
}

// 【補足】Monitor ツール 1 回分の呼び出し。executeWithContext（ToolUseContext 付き）と
// execute（AbortSignal のみ。古い呼び出し経路向け）の両方から start() に集約している。
class MonitorInvocation extends BaseToolInvocation<MonitorToolParams, ToolResult> {
  constructor(
    private readonly config: Config,
    params: MonitorToolParams,
    toolName?: string,
    toolDisplayName?: string,
  ) {
    super(params, toolName, toolDisplayName);
  }

  getDescription(): string {
    return this.params.description;
  }

  override executeWithContext(ctx: ToolUseContext): Promise<ToolResult> {
    return this.start(ctx);
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    return this.start({
      signal,
      config: this.config,
      sessionId: this.config.getSessionId(),
    });
  }

  // 【補足】監視の起動手順:
  // 1. タイムアウトを 1 秒〜1 時間に丸め、リモートモードの上限を適用する。
  // 2. emitMonitorEvent: 1 イベントを XML 形式の通知にして、そのエージェント宛ての入力キューに積む
  //    （priority 'next' ＝次のターンで処理）。
  // 3. MonitorEventPipeline を作る。出力が多すぎて過負荷になったらプロセスを kill する。
  // 4. ShellExecutionService.execute() でコマンドを起動（stdout をパイプラインへ流す。ページャは cat に固定し、
  //    cd による作業ディレクトリ変更は禁止）。
  // 5. すぐにバックグラウンド化してタスクレジストリに登録し、ツール呼び出し自体は即座に返る。
  // 6. persistent でなければタイマーで期限切れ時に通知 + kill する。
  // 7. プロセス終了時にタイマー解除とパイプラインのクローズを行う（finalizeMonitor）。
  private async start(ctx: ToolUseContext): Promise<ToolResult> {
    const requestedTimeout = Math.min(
      Math.max(this.params.timeout_ms ?? MONITOR_DEFAULT_TIMEOUT_MS, 1_000),
      MONITOR_MAX_TIMEOUT_MS,
    );
    const effective = applyMonitorRemoteTimeoutCap({
      timeout_ms: requestedTimeout,
      persistent: this.params.persistent ?? false,
    });
    const sessionId = ctx.sessionId ?? this.config.getSessionId();
    const customContext = snapshotCustomContext(
      ctx.customContext ?? getCustomContextFromContext(),
    );
    const taskId = createLocalBashTaskId();
    // 【補足】プロセス ID は起動後にしか分からないが、パイプラインの停止コールバックは起動前に作る必要がある。
    // そのため後から値を入れられる「参照用の箱」（React の useRef と同じ発想）を用意している。
    const executionIdRef: { current?: number } = {};
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

    const emitMonitorEvent = (event: string): void => {
      enqueuePendingNotification({
        prompt: buildMonitorEventNotificationXml({
          description: this.params.description,
          event,
          taskId,
        }),
        commandMode: 'task-notification',
        priority: 'next',
        targetAgentId: ctx.agentId,
        sessionId,
        ...(customContext !== undefined ? { customContext } : {}),
      });
    };

    const pipeline = new MonitorEventPipeline({
      emitEvent: emitMonitorEvent,
      emitHousekeeping: emitMonitorEvent,
      stopForOverload: () => {
        if (executionIdRef.current !== undefined) {
          void ExecutionLifecycleService.kill(executionIdRef.current).catch(
            () => {},
          );
        }
      },
    });

    let handle: ShellExecutionHandle;
    try {
      handle = await ShellExecutionService.execute(
        this.params.command,
        getCwd(),
        () => {},
        ctx.signal,
        {
          ...this.config.getShellExecutionConfig(),
          absoluteTimeout: 0,
          autoBackgroundOnTimeout: false,
          sessionId,
          pager: 'cat',
          sanitizationConfig: this.config.sanitizationConfig,
          sessionContext: this.config,
          originalCommand: this.params.command,
          preventCwdChanges: true,
          completionBehavior: 'notify',
          taskId,
          taskKind: 'monitor',
          taskDescription: this.params.description,
          ownerAgentId: ctx.agentId,
          toolUseId: ctx.callId,
          customContext,
          stdoutToFile: false,
          persistOutputToFile: true,
          onStdout: (chunk) => pipeline.onData(chunk),
        },
      );
    } catch (error) {
      pipeline.dispose();
      throw error;
    }
    const executionId = handle.pid;
    executionIdRef.current = executionId;
    if (executionId === undefined) {
      pipeline.close();
      const message = 'Monitor failed to start: shell process has no execution ID.';
      return {
        llmContent: message,
        returnDisplay: message,
        error: { message },
      };
    }

    ShellExecutionService.background(
      executionId,
      sessionId,
      this.params.command,
      'model',
      taskId,
      true,
    );
    this.config.taskRegistry?.update(`b-${taskId}`, {
      timeoutMs: effective.persistent ? 0 : effective.timeout_ms,
      persistent: effective.persistent,
    });

    if (!effective.persistent) {
      timeoutTimer = setTimeout(() => {
        emitMonitorEvent('[Monitor timed out — re-arm if needed.]');
        void ExecutionLifecycleService.kill(executionId).catch(() => {});
      }, effective.timeout_ms);
    }

    const finalizeMonitor = (): void => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      pipeline.close();
    };
    // `handle.result` is the lifecycle promise: ShellExecutionService.background()
    // above resolves it immediately with `backgrounded: true`, long before the
    // watch process exits. Finalizing on that early resolution disposed the
    // event pipeline at startup, so no stdout event was ever delivered.
    // Finalize on the real process exit instead, and keep the handle-based
    // finalization only for executions that never reached the background.
    // `handle.result` はライフサイクルの Promise で、上の ShellExecutionService.background() が
    // 監視プロセスの終了よりずっと前に `backgrounded: true` で即座に resolve させる。その早い resolve で
    // 後処理（finalize）してしまうと、起動直後にイベントパイプラインが破棄され、stdout のイベントが
    // 一切届かなくなっていた。そこで実際のプロセス終了時に後処理するようにし、handle による後処理は
    // バックグラウンドに到達しなかった実行の場合だけに残している。
    ShellExecutionService.onExit(executionId, finalizeMonitor);
    void handle.result.then((result) => {
      if (!result.backgrounded) {
        finalizeMonitor();
      }
    }, finalizeMonitor);

    const result: MonitorStartResult = {
      taskId,
      timeoutMs: effective.persistent ? 0 : effective.timeout_ms,
      persistent: effective.persistent,
    };
    runLogger.debug(
      `[Monitor] started taskId=${taskId}, executionId=${executionId}, persistent=${effective.persistent}, timeoutMs=${result.timeoutMs}`,
    );
    return {
      llmContent: `Monitor started (task ${result.taskId}, ${result.persistent ? 'persistent — runs until TaskStop or session end' : `timeout ${result.timeoutMs}ms`}). You will be notified on each event. Keep working — do not poll or sleep. Events may arrive while you are waiting for the user — an event is not their reply.`,
      returnDisplay: `Monitor started · task ${result.taskId} · ${result.persistent ? 'persistent' : `timeout ${result.timeoutMs / 1000}s`}`,
      toolUseResult: result,
      data: { ...result },
    };
  }
}

// 【補足】Monitor のツール定義。モデル専用（MODEL_ONLY_HINTS）。Kind.Execute（コマンド実行系）。
// isConcurrencySafe=true: 起動してすぐ返るので並行実行してよい。
// isDestructive=true: 任意のシェルコマンドを実行するため、破壊的操作の可能性ありとして扱う（承認対象）。
// toClassifierInput: 自動権限モードの分類器にはコマンド文字列だけを見せる。
export class MonitorTool extends BaseDeclarativeTool<
  MonitorToolParams,
  ToolResult
> {
  override get exposureHints() {
    return MODEL_ONLY_HINTS;
  }
  static readonly Name = MONITOR_TOOL_NAME;

  constructor(private readonly config: Config) {
    super(
      MonitorTool.Name,
      MonitorTool.Name,
      'Run a background shell command as a live event monitor. Each complete stdout line becomes a notification. Use a selective, line-buffered command because high-rate output is limited and sustained overload stops the monitor.',
      Kind.Execute,
      MONITOR_PARAMETER_SCHEMA,
    );
  }

  override isConcurrencySafe(): boolean {
    return true;
  }

  override isDestructive(): boolean {
    return true;
  }

  // 【補足】引数検証: 制御文字を含むコマンドは承認ダイアログで見えない部分が生じ、危険な内容を
  // 隠せてしまうため拒否する。timeout_ms は 1 秒以上、persistent でない場合は上限以下であること。
  protected override validateToolParamValues(
    params: MonitorToolParams,
  ): string | null {
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(params.command)) {
      return 'command contains control characters that would be hidden in the approval dialog';
    }
    if (params.timeout_ms !== undefined && params.timeout_ms < 1_000) {
      return 'timeout_ms must be ≥ 1000';
    }
    if (
      params.persistent !== true &&
      params.timeout_ms !== undefined &&
      params.timeout_ms > MONITOR_MAX_TIMEOUT_MS
    ) {
      return `timeout_ms must be ≤ ${MONITOR_MAX_TIMEOUT_MS}`;
    }
    return null;
  }

  protected createInvocation(
    params: MonitorToolParams,
    toolName?: string,
    toolDisplayName?: string,
  ): ToolInvocation<MonitorToolParams, ToolResult> {
    return new MonitorInvocation(
      this.config,
      params,
      toolName,
      toolDisplayName,
    );
  }

  override toClassifierInput(input: MonitorToolParams): unknown {
    return input.command;
  }
}
