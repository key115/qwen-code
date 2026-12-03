/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 命令生命周期的终态去重。同一个 commandUuid 的 `completed` / `cancelled` / `discarded`
 * 只能报一次：队列派发、turn 循环、teardown 三条路径都可能对同一 uuid 报终态，而上游按
 * commandUuid 记账。去重属于会话而非宿主（成因是会话内部并发，不是 wire 的性质），投影
 * 自己产出的 `command_lifecycle` 消息也要过同一道去重。本模块只产事件、不构造帧。
 *
 * 日本語
 * コマンドライフサイクルの終端状態の重複排除。同じ commandUuid の `completed` /
 * `cancelled` / `discarded` は 1 回しか報告してはならない。キューのディスパッチ、
 * ターン（turn）ループ、teardown（後始末）の 3 経路がいずれも同じ uuid の終端状態を報告し得る
 * 一方、上流は commandUuid 単位で記帳しているため。重複排除はホストではなくセッションの責務
 * （原因はセッション内部の並行性であって wire の性質ではない）。投影（projection）が自ら
 * 生成する `command_lifecycle` メッセージも同じ重複排除を通す。本モジュールはイベントを
 * 生成するだけで、フレーム（wire メッセージ）は組み立てない。
 *
 * 【補足】このファイルの役割: CommandLifecycleDedupe は
 * thread-session/command/sessionCommandManager.ts が保持し、isCancelledTurnResult() は
 * thread-session/threadSession.ts がターン結果の判定に使う。
 */

import type { SDKMessage } from '@qwen-code/core';
import type {
  ThreadCommandState,
  ThreadEvent,
} from '../contract/hostContext.js';

function isTerminalState(state: string): boolean {
  return (
    state === 'completed' || state === 'cancelled' || state === 'discarded'
  );
}

// 【補足】終端状態を報告済みの uuid を Set で覚えておき、2 回目以降の終端報告を握りつぶす。
// emit はコンストラクタで注入されるイベント送出コールバック（ホスト側へ ThreadEvent を流す）。
export class CommandLifecycleDedupe {
  private readonly terminalUuids = new Set<string>();

  constructor(private readonly emit: (event: ThreadEvent) => void) {}

  /** 投影产出的 command_lifecycle 消息是否该放行（终态已报过则丢弃）。 （投影が生成した command_lifecycle メッセージを通すか。終端状態を報告済みなら破棄する。） */
  filterSdkMessage(message: SDKMessage): boolean {
    if (message.type !== 'command_lifecycle') return true;
    if (!isTerminalState(message.state)) return true;
    if (this.terminalUuids.has(message.command_uuid)) return false;
    this.terminalUuids.add(message.command_uuid);
    return true;
  }

  /** 报一次状态转移；终态按 uuid 去重，uuid 为空时不报。 （状態遷移を 1 回報告する。終端状態は uuid で重複排除し、uuid が空なら報告しない。） */
  emitLifecycle(
    commandUuid: string | undefined,
    state: ThreadCommandState,
  ): void {
    if (!commandUuid) return;
    if (isTerminalState(state)) {
      if (this.terminalUuids.has(commandUuid)) return;
      this.terminalUuids.add(commandUuid);
    }
    this.emit({ kind: 'commandLifecycle', commandUuid, state });
  }

  /** 撤销某个 uuid 的终态记账，让它能再报一次（uuid 被复用时用）。 （ある uuid の終端状態の記録を取り消し、もう一度報告できるようにする。uuid が再利用されたときに使う。） */
  forget(commandUuid: string): void {
    this.terminalUuids.delete(commandUuid);
  }
}

/**
 * 这条投影消息是否表示本轮被取消（而不是正常完成）。会话用它决定命令终态报
 * `completed` 还是 `cancelled`，因此属于会话语义而不是 wire 投影。`error_max_turns`
 * 是预算用尽的正常终局，不算取消。
 *
 * 日本語
 * この投影メッセージが「今回のターンがキャンセルされた（正常完了ではない）」ことを表すか。
 * セッションはこれでコマンドの終端状態を `completed` と `cancelled` のどちらで報告するかを
 * 決めるため、wire 投影ではなくセッションの意味論に属する。`error_max_turns` は
 * 予算（最大ターン数）を使い切った正常な終局であり、キャンセルとはみなさない。
 */
export function isCancelledTurnResult(message: SDKMessage): boolean {
  return (
    message.type === 'result' &&
    message.is_error === true &&
    message.subtype !== 'error_max_turns'
  );
}
