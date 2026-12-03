/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - モデル（LLM）が「ユーザーの新しい入力が来るまで、最大 duration_ms ミリ秒待つ」ための Sleep ツール。
// - 待機中にコマンドキュー（services/messageQueueManager.ts）へユーザー入力やバックグラウンドタスク
//   完了通知が積まれたら即座に起きる（reason='input'）。来なければタイムアウトで起きる（reason='timeout'）。
// - バックグラウンド処理の完了を待つ間、モデルが無駄にポーリング系ツールを連打しないための仕組み。
// - メインセッション専用で、サブエージェント内から呼ばれた場合はエラーを返す。
// - ツールの説明文とパラメータスキーマは ./definitions/coreTools.ts の CORE_TOOL_SET.Sleep で定義されている。

import { MODEL_ONLY_HINTS } from '../codemode/types.js';
import type { Config } from '../config/config.js';
import {
  hasMidTurnConsumableCommand,
  subscribeToCommandQueue,
} from '../services/messageQueueManager.js';
import { getAgentContext } from '../utils/agentContext.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolResult,
} from './tools.js';
import { ToolErrorType } from './tool-error.js';
import { SLEEP_DISPLAY_NAME, SLEEP_TOOL_NAME } from './tool-names.js';
import { CORE_TOOL_SET } from './definitions/coreTools.js';

export interface SleepParams {
  duration_ms: number;
}

// 【補足】起床理由。文字列リテラルのユニオン型（union type）で、Java の enum に近い役割。
// 'input' = 新しい入力が届いた、'timeout' = 指定時間が経過した。
export type SleepWakeReason = 'input' | 'timeout';

export type SleepOutput = {
  reason: SleepWakeReason;
  elapsedMs: number;
};

// 【補足】このセッションのキューに「ターン途中で消費できる」コマンド（ユーザーのプロンプトや
// タスク完了通知）があるかを判定する。isSubagent: false でメインセッション向けの範囲だけを見る。
function hasWakingInput(sessionId: string): boolean {
  return hasMidTurnConsumableCommand({ isSubagent: false, sessionId });
}

// 【補足】「入力到着」「タイムアウト」「中断（AbortSignal）」の 3 つのうち最初に起きたもので
// Promise を確定させる。処理の流れ:
//   1. 呼び出し時点で既に中断済みなら即 reject（AbortError）。
//   2. キュー変更の購読・タイマー・abort リスナーの 3 つを登録する。
//   3. どれかが発火したら settle() が一度だけ実行され、残りの購読/タイマー/リスナーを全て解除してから
//      resolve/reject する（settled フラグで二重確定を防ぐ。解除しないとリークや遅れた発火が起きる）。
// 中断時の reject は呼び出し元（ツール実行基盤）がキャンセルとして扱う。
function waitForInputOrTimeout(
  sessionId: string,
  durationMs: number,
  signal: AbortSignal,
): Promise<SleepWakeReason> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Sleep aborted', 'AbortError'));
      return;
    }
    let settled = false;

    const settle = (complete: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      signal.removeEventListener('abort', onAbort);
      complete();
    };
    const onAbort = () =>
      settle(() => reject(new DOMException('Sleep aborted', 'AbortError')));
    const onQueueChange = () => {
      if (hasWakingInput(sessionId)) settle(() => resolve('input'));
    };

    const unsubscribe = subscribeToCommandQueue(onQueueChange);
    const timer = setTimeout(() => settle(() => resolve('timeout')), durationMs);
    signal.addEventListener('abort', onAbort, { once: true });
    // Input queued before the call started wakes it immediately.
    // 呼び出し開始前に既にキューに入っていた入力があれば、即座に起床させる。
    // 【補足】購読は「変更があったとき」しか通知しないため、初回だけ手動でチェックしている。
    onQueueChange();
  });
}

class SleepInvocation extends BaseToolInvocation<SleepParams, ToolResult> {
  constructor(
    private readonly config: Config,
    params: SleepParams,
    toolName?: string,
    toolDisplayName?: string,
  ) {
    super(params, toolName, toolDisplayName);
  }

  getDescription(): string {
    return `Waiting up to ${this.params.duration_ms}ms for user input`;
  }

  // 【補足】実行本体。
  // - getAgentContext() はサブエージェント実行中のみ値を返す（AsyncLocalStorage ベース）。
  //   サブエージェントはユーザー入力を直接受け取らないので、Sleep は使えずエラーを返す。
  // - 待機結果をモデル向けテキスト（llmContent）と UI 表示（returnDisplay）に整形する。
  // - タイムアウト時は repeatNeutral: true を付ける。これは「同じツール呼び出しの繰り返し検知」
  //   （tool-executor/streaming/repeated-tool-call.ts）でカウントしない印で、Sleep を何度も
  //   呼んで待ち続けるのは正当な使い方なのでループ扱いされないようにしている。
  async execute(signal: AbortSignal): Promise<ToolResult> {
    if (getAgentContext() !== undefined) {
      const message = `${SLEEP_TOOL_NAME} is only available in the main session.`;
      return {
        llmContent: `Error: ${message}`,
        returnDisplay: message,
        error: { message, type: ToolErrorType.EXECUTION_FAILED },
      };
    }

    const startedAt = Date.now();
    const reason = await waitForInputOrTimeout(
      this.config.getSessionId(),
      this.params.duration_ms,
      signal,
    );
    const output: SleepOutput = { reason, elapsedMs: Date.now() - startedAt };
    const text =
      reason === 'input'
        ? `Woke up after ${output.elapsedMs}ms: new input arrived.`
        : `Slept for ${output.elapsedMs}ms without new input.`;
    return {
      llmContent: text,
      returnDisplay: text,
      data: output,
      toolUseResult: output,
      ...(reason === 'timeout' ? { repeatNeutral: true } : {}),
    };
  }
}

// 【補足】Sleep ツールの宣言クラス（名前・説明・スキーマを持ち、呼び出しごとに Invocation を生成する）。
// exposureHints の MODEL_ONLY_HINTS は「モデルには直接宣言するが、CodeMode のスクリプトからは呼べない」
// という意味。isReadOnly=true なので、ファイル等を変更しない安全なツールとして扱われる。
export class SleepTool extends BaseDeclarativeTool<SleepParams, ToolResult> {
  override get exposureHints() {
    return MODEL_ONLY_HINTS;
  }
  static readonly Name = SLEEP_TOOL_NAME;

  constructor(private readonly config: Config) {
    super(
      SleepTool.Name,
      SLEEP_DISPLAY_NAME,
      CORE_TOOL_SET.Sleep.description!,
      Kind.Other,
      CORE_TOOL_SET.Sleep.parametersJsonSchema,
      false,
      false,
    );
  }

  override get isReadOnly(): boolean {
    return true;
  }

  protected createInvocation(
    params: SleepParams,
    toolName?: string,
    toolDisplayName?: string,
  ): SleepInvocation {
    return new SleepInvocation(this.config, params, toolName, toolDisplayName);
  }
}
