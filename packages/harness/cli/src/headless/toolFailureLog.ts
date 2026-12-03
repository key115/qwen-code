/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { runLogger, type SDKMessage } from '@qwen-code/core';

// 【補足】このファイルの役割: headless 実行中に流れる SDK メッセージを観察し、失敗したツール実行
// （tool_result の is_error が true）を「ツール名付き」で運用ログ（runLogger）に記録する。
// tool_result ブロックには tool_use_id しか無いため、先行する assistant メッセージの tool_use ブロックから
// id → ツール名の対応表を作っておき、結果が来たときに名前を引く。
// 呼び出し元は headlessSession.ts の HeadlessSession: createThreadHost() の events.emit で observe()、
// resolveTurn() で clearTurn()、run() の終了時に clear() を呼ぶ。

interface ContentBlock {
  type?: unknown;
  id?: unknown;
  name?: unknown;
  tool_use_id?: unknown;
  is_error?: unknown;
  content?: unknown;
}

// 【補足】対応表のスコープ。メインエージェント用と、サブエージェント（親の tool_use_id 単位）用に分ける。
// settledToolIds は結果を処理済みの id の集合で、同じ結果を二重に記録しないためのもの。
interface ToolFailureScope {
  toolNames: Map<string, string>;
  settledToolIds: Set<string>;
}

/** Associates headless tool results with their names for the run log. */
// 実行ログに記録できるよう、ヘッドレスのツール実行結果と名前を関連付ける。
export class ToolFailureLog {
  private readonly toolNames = new Map<string, string>();
  private readonly settledToolIds = new Set<string>();
  // 【補足】親 tool_use_id → サブエージェントのスコープ。
  private readonly childScopes = new Map<string, ToolFailureScope>();
  // 【補足】バックグラウンドタスク ID → そのタスクを起動した親 tool_use_id。タスク終了時にスコープを捨てるのに使う。
  private readonly taskScopes = new Map<string, string>();

  // 【補足】メッセージを 1 件観察する。
  //   - system: task_started/progress でタスク→親の対応を記録し、task_notification や
  //     task_updated（completed/failed/killed）でそのサブスコープを破棄する（メモリを解放するため）。
  //   - assistant: tool_use ブロックの id と名前を記録する。
  //   - user: tool_result ブロックが来たら名前を引き、エラーなら警告ログを出す。
  // parent_tool_use_id があるメッセージはサブエージェント由来なので、そのスコープを使う。
  observe(message: SDKMessage): void {
    if (message.type === 'system') {
      if (
        message.subtype === 'task_started' ||
        message.subtype === 'task_progress'
      ) {
        if (message.tool_use_id)
          this.taskScopes.set(message.task_id, message.tool_use_id);
      } else if (
        message.subtype === 'task_notification' ||
        (message.subtype === 'task_updated' &&
          (message.patch.status === 'completed' ||
            message.patch.status === 'failed' ||
            message.patch.status === 'killed'))
      ) {
        const scopeId =
          message.subtype === 'task_notification'
            ? (message.tool_use_id ?? this.taskScopes.get(message.task_id))
            : this.taskScopes.get(message.task_id);
        if (scopeId) this.childScopes.delete(scopeId);
        this.taskScopes.delete(message.task_id);
      }
      return;
    }
    if (message.type !== 'assistant' && message.type !== 'user') return;
    const content = message.message.content;
    if (!Array.isArray(content)) return;
    const parentId = message.parent_tool_use_id;
    let scope: ToolFailureScope = {
      toolNames: this.toolNames,
      settledToolIds: this.settledToolIds,
    };
    if (parentId) {
      const childScope = this.childScopes.get(parentId) ?? {
        toolNames: new Map<string, string>(),
        settledToolIds: new Set<string>(),
      };
      this.childScopes.set(parentId, childScope);
      scope = childScope;
    }

    for (const raw of content) {
      if (typeof raw !== 'object' || raw === null) continue;
      const block = raw as ContentBlock;
      if (
        message.type === 'assistant' &&
        block.type === 'tool_use' &&
        typeof block.id === 'string' &&
        typeof block.name === 'string' &&
        block.name.length > 0 &&
        !scope.settledToolIds.has(block.id)
      ) {
        scope.toolNames.set(block.id, block.name);
      } else if (
        message.type === 'user' &&
        block.type === 'tool_result' &&
        typeof block.tool_use_id === 'string'
      ) {
        const toolUseId = block.tool_use_id;
        if (scope.settledToolIds.has(toolUseId)) continue;
        const toolName = scope.toolNames.get(toolUseId);
        // Release names for successful results too; dedupe lasts until the owner ends.
        // 成功結果の名前も解放する。重複の判定は所有者の終了まで有効にする。
        scope.toolNames.delete(toolUseId);
        scope.settledToolIds.add(toolUseId);
        if (block.is_error !== true) continue;
        const label =
          toolName ?? `(name unavailable; tool_use_id=${toolUseId})`;
        runLogger.warn(
          `Error executing tool ${label}: ${formatContent(block.content)}`,
        );
      }
    }
  }

  /** Background agents can continue after the main turn's terminal message. */
  // メインのターンが最後のメッセージを返した後も、バックグラウンドエージェントは処理を続けられる。
  // 【補足】そのため、ターン終了時にはメインスコープだけを消し、サブエージェント用の childScopes /
  // taskScopes は残す（タスク終了通知を受けたときに observe() 側で個別に破棄する）。
  clearTurn(): void {
    this.toolNames.clear();
    this.settledToolIds.clear();
  }

  // 【補足】セッション終了時にすべての状態を捨てる。
  clear(): void {
    this.clearTurn();
    this.childScopes.clear();
    this.taskScopes.clear();
  }
}

// 【補足】tool_result の content をログ用文字列にする。空なら既定文言、オブジェクトなら JSON 化、
// JSON 化できない（循環参照など）場合は String() で文字列化する。
function formatContent(content: unknown): string {
  if (typeof content === 'string') return content || 'Tool execution failed';
  if (content === undefined || content === null) return 'Tool execution failed';
  try {
    return JSON.stringify(content) ?? 'Tool execution failed';
  } catch {
    return String(content);
  }
}
