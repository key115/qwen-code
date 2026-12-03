/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CODE_MODE_RESULT_TYPE,
  CoreToolCallStatus,
  checkExhaustive,
  normalizeToolInput,
  isRecord,
  type Message,
  type SubagentActivityItem,
} from '@qwen-code/core';
import {
  projectToolCallDisplay,
  type ToolResultDisplaySource,
} from '../ui/utils/toolDisplayProjection.js';
import type { IndividualToolCallDisplay } from '../ui/types.js';

// 【補足】このファイルの役割: サブエージェントのトランスクリプト（Message の配列）を、TUI 表示用の
// 「アクティビティ項目（SubagentActivityItem）」や「ツール呼び出し表示（IndividualToolCallDisplay）」に変換（projection）する。
// 仕組み: アシスタントメッセージ内の tool_use ブロック（LLM が要求したツール呼び出し）と、
// ユーザーメッセージ内の tool_result ブロック（その実行結果）を tool_use_id で突き合わせる。
// 主な呼び出し元: utils/subagentResume.ts、utils/sessionUtils.ts、
// ui/components/messages/SubagentGroupDisplay.tsx・SubagentHistoryMessage.tsx。

// 【補足】アクティビティ状態のうちツール呼び出しに使う 4 種だけを抜き出した型。

export type SubagentToolActivityStatus = Extract<
  SubagentActivityItem['status'],
  'running' | 'completed' | 'error' | 'cancelled'
>;

// 【補足】CodeMode（コードセル内から複数ツールをまとめて呼び出す機能）の実行結果の受領記録。
// calls にセル内で行われたツール呼び出しが入る。callsMode が 'delta' なら差分のみ、それ以外は累計。【推測】
interface CodeModeReceipt {
  type: typeof CODE_MODE_RESULT_TYPE;
  cellId: string;
  calls: unknown[];
  callsMode?: string;
}

// 【補足】`value is CodeModeReceipt` はユーザー定義型ガード。true を返した後のコードでは value が CodeModeReceipt 型として扱われる。
function isCodeModeReceipt(value: unknown): value is CodeModeReceipt {
  if (!isRecord(value)) return false;
  const receipt = value as Partial<CodeModeReceipt>;
  return (
    receipt.type === CODE_MODE_RESULT_TYPE &&
    typeof receipt.cellId === 'string' &&
    Array.isArray(receipt.calls)
  );
}

// 【補足】全メッセージから tool_result を集め、tool_use_id → 結果 の Map を作る。
// 1 メッセージに結果が 1 つなら toolUseResult（構造化結果）をそのまま対応付け、
// 複数ある場合は toolUseResult 配列の同じ位置（インデックス）の要素を対応付ける。
export function collectSubagentToolResults(
  messages: readonly Message[],
): Map<string, ToolResultDisplaySource> {
  const resultsByToolUseId = new Map<string, ToolResultDisplaySource>();

  for (const message of messages) {
    if (message.type !== 'user' || !Array.isArray(message.message.content)) {
      continue;
    }

    const toolResultBlocks = message.message.content.filter(
      (block): block is typeof block & { type: 'tool_result' } =>
        block.type === 'tool_result',
    );
    if (toolResultBlocks.length === 0) {
      continue;
    }

    if (toolResultBlocks.length === 1) {
      const block = toolResultBlocks[0];
      resultsByToolUseId.set(block.tool_use_id, {
        content: block.content,
        isError: block.is_error === true,
        toolUseResult: message.toolUseResult,
      });
      continue;
    }

    const structuredResults = Array.isArray(message.toolUseResult)
      ? message.toolUseResult
      : [];
    for (let i = 0; i < toolResultBlocks.length; i++) {
      const block = toolResultBlocks[i];
      resultsByToolUseId.set(block.tool_use_id, {
        content: block.content,
        isError: block.is_error === true,
        toolUseResult:
          i < structuredResults.length ? structuredResults[i] : undefined,
      });
    }
  }

  // Older CodeMode receipts persisted cumulative calls on every poll. Scope
  // deduplication to this projection so rewinds and other sessions start fresh.
  // 旧形式の CodeMode の受領記録ではポーリングごとに呼び出しの累計を保存していた。
  // 重複排除を今回の変換内だけに限り、巻き戻しや別セッションでは新たに集計する。
  const cells = new Map<string, Map<string, string>>();
  for (const [id, result] of resultsByToolUseId) {
    const data = result.toolUseResult;
    if (!isCodeModeReceipt(data)) continue;
    const seen = cells.get(data.cellId) ?? new Map<string, string>();
    cells.set(data.cellId, seen);
    const calls = data.calls.filter((call) => {
      if (!isRecord(call)) return true;
      const callId = call['callId'];
      if (typeof callId !== 'string') return true;
      const fingerprint = JSON.stringify(call);
      const changed = seen.get(callId) !== fingerprint;
      seen.set(callId, fingerprint);
      return data.callsMode === 'delta' || changed;
    });
    if (data.callsMode !== 'delta')
      resultsByToolUseId.set(id, {
        ...result,
        toolUseResult: { ...data, calls, totalCalls: data.calls.length },
      });
  }
  return resultsByToolUseId;
}

// 【補足】メッセージ列をアクティビティ項目の配列に変換する。
// - アシスタントの tool_use ごとに 'tool_call' 項目（結果が無ければ実行中扱い）
// - 会話圧縮（compact_boundary）のシステムメッセージは 'compact' 項目（圧縮前後のトークン数付き）
export function projectSubagentRecentActivity(
  messages: readonly Message[],
  options: { targetDir?: string } = {},
): SubagentActivityItem[] {
  const activity: SubagentActivityItem[] = [];
  const toolResults = collectSubagentToolResults(messages);
  for (const message of messages) {
    if (message.type === 'assistant') {
      for (const block of message.message.content) {
        if (block.type !== 'tool_use') {
          continue;
        }

        const toolResult = toolResults.get(block.id);
        activity.push(
          projectSubagentToolActivity({
            id: block.id,
            name: block.name,
            input: normalizeToolInput(block.input),
            toolResult,
            status: getActivityStatus(toolResult),
            targetDir: options.targetDir,
          }),
        );
      }
      continue;
    }

    if (message.type === 'system' && message.subtype === 'compact_boundary') {
      activity.push({
        id: message.uuid,
        type: 'compact',
        content: 'Conversation compacted',
        status: 'completed',
        preTokens: message.compactMetadata?.preTokens,
        postTokens: message.compactMetadata?.postTokens,
      });
    }
  }

  return activity;
}

// 【補足】1 件のツール呼び出しをアクティビティ項目に変換する。表示名・説明は共通の
// projectToolCallDisplay()（ui/utils/toolDisplayProjection.ts）で求め、メイン会話と表示を揃えている。
export function projectSubagentToolActivity(args: {
  id: string;
  name: string;
  input: Record<string, unknown>;
  toolResult?: ToolResultDisplaySource;
  status?: SubagentToolActivityStatus;
  targetDir?: string;
}): SubagentActivityItem {
  const projected = projectToolCallDisplay({
    toolUse: {
      id: args.id,
      name: args.name,
      input: args.input,
    },
    toolResult: args.toolResult,
    runtime: {
      status: toCoreToolCallStatus(
        args.status ?? getActivityStatus(args.toolResult),
      ),
      targetDir: args.targetDir,
    },
  });

  return {
    id: args.id,
    type: 'tool_call',
    content: args.name,
    displayName: projected.name,
    description: projected.description,
    args: projected.description
      ? JSON.stringify({ description: projected.description })
      : undefined,
    toolInput: args.input,
    toolResult: args.toolResult
      ? {
          ...args.toolResult,
          content: args.toolResult.content ?? '',
        }
      : undefined,
    status: args.status ?? getActivityStatus(args.toolResult),
  };
}

// 【補足】1 つのアシスタントメッセージに含まれる tool_use をツール呼び出し表示の配列にする。
// flatMap で tool_use 以外のブロックは空配列にして除外している。
export function projectSubagentToolCalls(
  message: Extract<Message, { type: 'assistant' }>,
  toolResults: ReadonlyMap<string, ToolResultDisplaySource>,
  options: { targetDir?: string } = {},
): IndividualToolCallDisplay[] {
  return message.message.content.flatMap((block) => {
    if (block.type !== 'tool_use') {
      return [];
    }

    const toolResult = toolResults.get(block.id);
    return projectToolCallDisplay({
      toolUse: {
        id: block.id,
        name: block.name,
        input: normalizeToolInput(block.input),
      },
      toolResult,
      runtime: {
        status: toCoreToolCallStatus(getActivityStatus(toolResult)),
        targetDir: options.targetDir,
      },
    });
  });
}

// 【補足】結果がまだ無ければ 'running'、エラー結果なら 'error'、それ以外は 'completed'。
export function getActivityStatus(
  toolResult: ToolResultDisplaySource | undefined,
): SubagentToolActivityStatus {
  if (!toolResult) {
    return 'running';
  }
  return toolResult.isError ? 'error' : 'completed';
}

function toCoreToolCallStatus(
  status: SubagentToolActivityStatus,
): CoreToolCallStatus {
  switch (status) {
    case 'running':
      return CoreToolCallStatus.Executing;
    case 'completed':
      return CoreToolCallStatus.Success;
    case 'error':
      return CoreToolCallStatus.Error;
    case 'cancelled':
      return CoreToolCallStatus.Cancelled;
    // 【補足】checkExhaustive は網羅性チェック。ユニオン型に新しい値が追加されて case が漏れるとコンパイルエラーになる。
    default:
      return checkExhaustive(status);
  }
}
