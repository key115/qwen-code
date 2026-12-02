/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッションのエクスポート（/export コマンド、および serve の
// セッションエクスポート API）で、保存済みのチャット記録（ChatRecord[]、セッションの JSONL 記録）から
// エクスポート用の中間データ ExportSessionData（メッセージ列 + メタデータ）を組み立てる。
// - collectSessionData(): ACP の HistoryReplayer（acp-integration/session/history-replayer.ts）で
//   記録を「再生」し、流れてくる SessionUpdate を ExportSessionContext が ExportMessage に変換する
// - collectSessionMetadata(): モデル名・トークン使用量・変更ファイル数などの統計を計算する
// 主な呼び出し元: packages/cli/src/ui/commands/exportCommand.ts,
// packages/cli/src/serve/server/session-export.ts。結果はこの後 normalize.ts で正規化され、
// formatters/ 配下の各形式（HTML / Markdown / JSON 等）で文字列化される。
// 【補足】ACP のセッション読み込み時に履歴をクライアントへ再送する処理（acp-integration/session/Session.ts）と
// 同じ再生ロジックを使い回すことで、エクスポート結果とクライアント側の表示の差異を減らしている【推測】。

import { isInternalCodeModeToolResult } from '@qwen-code/qwen-code-core/transcriptRecords';
import { isShellResultDisplay } from '@qwen-code/qwen-code-core/shellResult';
import { randomUUID } from 'node:crypto';
import type {
  ChatRecord,
  Config,
  GoalStateRecordPayloadV2,
} from '@qwen-code/qwen-code-core';
import { parseGoalStateRecordPayloadV2 } from '@qwen-code/qwen-code-core/goals/goal-reducer.js';
import type { GenerateContentResponseUsageMetadata } from '@google/genai';
import type { SessionContext } from '../../../acp-integration/session/types.js';
import type { SessionUpdate, ToolCall } from '@agentclientprotocol/sdk';
import {
  parseQwenAgentMessageMeta,
  QWEN_AGENT_MESSAGE_META_KEY,
} from '@qwen-code/sdk/daemon';
import { HistoryReplayer } from '../../../acp-integration/session/history-replayer.js';
import { getExplicitToolResultCallId } from '../../../utils/chat-record-tool-call-id.js';
import type {
  ExportConfig,
  ExportMessage,
  ExportSessionData,
  ExportMetadata,
  ExportMessageAuthor,
  ExportToolRegistry,
} from './types.js';

/**
 * File operation statistics extracted from tool calls.
 * （ツール呼び出しから抽出したファイル操作の統計）
 */
interface FileOperationStats {
  filesWritten: number;
  linesAdded: number;
  linesRemoved: number;
  writtenFilePaths: Set<string>;
}

/**
 * Tool call arguments index for matching tool_result records.
 * （tool_result 記録と照合するためのツール呼び出し引数の索引）
 * 【補足】byId: 呼び出し ID → 引数。byName: ツール名 → 呼び出し順の引数キュー（ID が無い古い記録用）。
 */
interface ToolCallArgsIndex {
  byId: Map<string, Record<string, unknown>>;
  byName: Map<string, Array<Record<string, unknown>>>;
}

/**
 * Extracts tool name from a ChatRecord's function response.
 * （ChatRecord の functionResponse からツール名を取り出す）
 */
function extractToolNameFromRecord(record: ChatRecord): string | undefined {
  if (!record.message?.parts) {
    return undefined;
  }

  for (const part of record.message.parts) {
    if ('functionResponse' in part && part.functionResponse?.name) {
      return part.functionResponse.name;
    }
  }

  return undefined;
}

/**
 * Normalizes function call args into a plain object.
 * （関数呼び出しの引数を素のオブジェクトに正規化する）
 * 【補足】プロバイダーによって args がオブジェクトの場合と JSON 文字列の場合があるため、
 * 文字列なら JSON.parse を試みる。どちらでもなければ undefined。
 */
function normalizeFunctionCallArgs(
  args: unknown,
): Record<string, unknown> | undefined {
  if (args && typeof args === 'object') {
    return args as Record<string, unknown>;
  }
  if (typeof args === 'string') {
    try {
      const parsed = JSON.parse(args) as unknown;
      if (parsed && typeof parsed === 'object') {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Ignore parse errors and treat as unavailable args
      // パースエラーは無視し、引数が無いものとして扱う
    }
  }
  return undefined;
}

/**
 * Builds an index of assistant tool calls for later tool_result arg resolution.
 * （後で tool_result の引数を解決するために、アシスタントのツール呼び出しの索引を作る）
 * 【補足】tool_result 記録の resultDisplay にはファイル名がベース名しか無いことがあるため、
 * 対応する呼び出し側の引数（file_path のフルパス）を引けるようにしておく。
 */
function buildToolCallArgsIndex(records: ChatRecord[]): ToolCallArgsIndex {
  const byId = new Map<string, Record<string, unknown>>();
  const byName = new Map<string, Array<Record<string, unknown>>>();

  for (const record of records) {
    if (record.type !== 'assistant' || !record.message?.parts) continue;

    for (const part of record.message.parts) {
      if (!('functionCall' in part) || !part.functionCall?.name) continue;

      const normalizedArgs = normalizeFunctionCallArgs(part.functionCall.args);
      if (!normalizedArgs) continue;

      const toolName = part.functionCall.name;
      const callId =
        typeof part.functionCall.id === 'string' ? part.functionCall.id : null;

      if (callId) {
        byId.set(callId, normalizedArgs);
      }

      const queue = byName.get(toolName) ?? [];
      queue.push(normalizedArgs);
      byName.set(toolName, queue);
    }
  }

  return { byId, byName };
}

/**
 * Calculate file operation statistics from ChatRecords.
 * Uses toolCallResult from tool_result records for accurate statistics.
 *
 * 日本語
 * ChatRecord からファイル操作の統計を計算する。
 * 正確な統計のため、tool_result 記録の toolCallResult を使う。
 * 【補足】手順:
 * 1. 各 tool_result について、呼び出し ID で引数を探し、無ければツール名ごとのキューを
 *    先頭から順に消費（byNameCursor）して対応付ける
 * 2. resultDisplay に fileName があり、originalContent / newContent を持つものを書き込み/編集とみなす
 * 3. 行数は diffStat があればそれを使い、無ければ（かつ記録用に切り詰められていなければ）
 *    新旧内容の空でない行数を数える（差分ではなく総行数なので概算）
 * Code Mode の内部的なツール結果（isInternalCodeModeToolResult）は集計対象外。
 */
function calculateFileStats(records: ChatRecord[]): FileOperationStats {
  const argsIndex = buildToolCallArgsIndex(records);
  const byNameCursor = new Map<string, number>();

  const stats: FileOperationStats = {
    filesWritten: 0,
    linesAdded: 0,
    linesRemoved: 0,
    writtenFilePaths: new Set(),
  };

  for (const record of records) {
    if (
      record.type !== 'tool_result' ||
      isInternalCodeModeToolResult(record) ||
      !record.toolCallResult
    )
      continue;

    const toolName = extractToolNameFromRecord(record);
    const callId = getExplicitToolResultCallId(record);
    const argsFromId =
      callId && argsIndex.byId.has(callId)
        ? argsIndex.byId.get(callId)
        : undefined;
    let args = argsFromId;
    if (!args && toolName) {
      const queue = argsIndex.byName.get(toolName);
      if (queue && queue.length > 0) {
        const cursor = byNameCursor.get(toolName) ?? 0;
        args = queue[cursor];
        byNameCursor.set(toolName, cursor + 1);
      }
    }
    const { resultDisplay } = record.toolCallResult;

    // Track file locations from resultDisplay
    // resultDisplay からファイルの場所を記録する
    if (
      resultDisplay &&
      typeof resultDisplay === 'object' &&
      'fileName' in resultDisplay
    ) {
      const display = resultDisplay as {
        fileName: string;
        fileDiff?: string;
        originalContent?: string | null;
        newContent?: string;
        diffStat?: { model_added_lines?: number; model_removed_lines?: number };
        truncatedForSession?: boolean;
      };

      // Determine operation type based on content fields
      // 内容フィールドの有無から操作の種類を判定する
      const hasOriginalContent = 'originalContent' in display;
      const hasNewContent = 'newContent' in display;

      // For write/edit operations, use full path from args if available
      // 書き込み/編集操作では、引数にフルパスがあればそれを使う
      let filePath: string;
      if (typeof display.fileName === 'string') {
        // Prefer args.file_path for full path, fallback to fileName (which may be basename)
        // フルパスとして args.file_path を優先し、無ければ fileName（ベース名だけの場合がある）にフォールバック
        filePath = (args?.['file_path'] as string) || display.fileName;
      } else {
        // Fallback if fileName is not a string
        // fileName が文字列でない場合のフォールバック
        filePath = 'unknown';
      }

      if (hasOriginalContent || hasNewContent) {
        // This is a write/edit operation
        // 書き込み/編集操作である
        stats.filesWritten++;
        stats.writtenFilePaths.add(filePath);

        // Calculate line changes
        // 行の変更数を計算する
        if (display.diffStat) {
          // Use diffStat if available for accurate counts
          // 正確な数を得るため、diffStat があればそれを使う
          stats.linesAdded += display.diffStat.model_added_lines ?? 0;
          stats.linesRemoved += display.diffStat.model_removed_lines ?? 0;
        } else if (!display.truncatedForSession) {
          // Fallback: count lines in content
          // フォールバック: 内容の行数を数える
          const oldText = String(display.originalContent ?? '');
          const newText = String(display.newContent ?? '');

          // Count non-empty lines
          // 空でない行を数える
          const oldLines = oldText
            .split('\n')
            .filter((line) => line.length > 0).length;
          const newLines = newText
            .split('\n')
            .filter((line) => line.length > 0).length;

          stats.linesAdded += newLines;
          stats.linesRemoved += oldLines;
        }
      }
    }
  }

  return stats;
}

/**
 * Extracts token usage from TaskResultDisplay executionSummary.
 * （TaskResultDisplay の executionSummary からトークン使用量を取り出す）
 * 【補足】サブエージェント（Task ツール）が消費したトークンは親セッションの usageMetadata に
 * 含まれないため、ツール結果の実行サマリーから別途加算すると思われる【推測】。
 */
function extractTaskToolTokens(record: ChatRecord): number {
  if (record.type !== 'tool_result' || !record.toolCallResult?.resultDisplay) {
    return 0;
  }

  const { resultDisplay } = record.toolCallResult;
  if (
    typeof resultDisplay === 'object' &&
    'type' in resultDisplay &&
    resultDisplay.type === 'task_execution' &&
    'executionSummary' in resultDisplay
  ) {
    const summary = resultDisplay.executionSummary as {
      totalTokens?: number;
      inputTokens?: number;
      outputTokens?: number;
      thoughtTokens?: number;
      cachedTokens?: number;
    };
    // Use totalTokens if available, otherwise sum individual token counts
    // totalTokens があればそれを使い、無ければ個別のトークン数を合計する
    if (typeof summary.totalTokens === 'number') {
      return summary.totalTokens;
    }
    // Fallback: sum available token counts
    // フォールバック: 取得できたトークン数を合計する
    return (
      (summary.inputTokens ?? 0) +
      (summary.outputTokens ?? 0) +
      (summary.thoughtTokens ?? 0) +
      (summary.cachedTokens ?? 0)
    );
  }

  return 0;
}

/**
 * Calculate token statistics from ChatRecords.
 * Aggregates usageMetadata from assistant records and TaskTool executionSummary to get total token usage.
 * Uses the last assistant record that has both totalTokenCount and contextWindowSize for calculating context usage percent.
 *
 * 日本語
 * ChatRecord からトークン統計を計算する。
 * アシスタント記録の usageMetadata と TaskTool の executionSummary を集計して総トークン使用量を得る。
 * コンテキスト使用率の計算には、totalTokenCount と contextWindowSize の両方を持つ最後の
 * アシスタント記録を使う。
 * 【補足】使用率は小数第 1 位に丸める（Math.round(x * 10) / 10）。
 */
function calculateTokenStats(records: ChatRecord[]): {
  totalTokens: number;
  contextUsagePercent?: number;
  contextWindowSize?: number;
} {
  let totalTokens = 0;
  // Track the last assistant record that has BOTH totalTokenCount and contextWindowSize
  // to ensure the percentage calculation uses values from the same record
  // totalTokenCount と contextWindowSize の「両方」を持つ最後のアシスタント記録を追跡し、
  // 割合の計算が同じ記録の値同士で行われるようにする
  let lastValidRecord: {
    totalTokenCount: number;
    contextWindowSize: number;
  } | null = null;

  // Aggregate usageMetadata from all assistant records
  // すべてのアシスタント記録の usageMetadata を集計する
  for (const record of records) {
    if (record.type === 'assistant') {
      if (record.usageMetadata) {
        totalTokens += record.usageMetadata.totalTokenCount ?? 0;
      }
      // Only update lastValidRecord when BOTH values are present in the same record
      // 同じ記録に両方の値があるときだけ lastValidRecord を更新する
      if (
        record.usageMetadata?.totalTokenCount !== undefined &&
        record.contextWindowSize !== undefined
      ) {
        lastValidRecord = {
          totalTokenCount: record.usageMetadata.totalTokenCount,
          contextWindowSize: record.contextWindowSize,
        };
      }
    }

    // Include TaskTool token usage from executionSummary
    // executionSummary から TaskTool のトークン使用量も含める
    const taskTokens = extractTaskToolTokens(record);
    if (taskTokens > 0) {
      totalTokens += taskTokens;
    }
  }

  // Use last valid record's values for context usage calculation
  // This represents how much of the context window is being used by the total tokens
  // コンテキスト使用率の計算には最後の有効な記録の値を使う
  // これは、合計トークンがコンテキストウィンドウのどれだけを使っているかを表す
  if (lastValidRecord) {
    const percent =
      (lastValidRecord.totalTokenCount / lastValidRecord.contextWindowSize) *
      100;
    return {
      totalTokens,
      contextUsagePercent: Math.round(percent * 10) / 10,
      contextWindowSize: lastValidRecord.contextWindowSize,
    };
  }

  // Fallback: return the contextWindowSize from the last assistant record even if no valid pair found
  // (for display purposes only, without percentage)
  // フォールバック: 有効な組が見つからなくても、最後のアシスタント記録の contextWindowSize を返す
  // （表示専用で、割合は含めない）
  const lastAssistantRecord = [...records]
    .reverse()
    .find((r) => r.type === 'assistant' && r.contextWindowSize !== undefined);

  return {
    totalTokens,
    contextWindowSize: lastAssistantRecord?.contextWindowSize,
  };
}

// 【補足】エクスポート用の縮小版 Config（ExportConfig）を、HistoryReplayer が要求する完全な Config 型として
// 渡せるようにする。getToolRegistry() は getTool() だけを持つ最小実装に差し替える。
// Proxy（JS のメタプログラミング機構。プロパティアクセスを横取りできる）で包み、実装していない
// メソッドにアクセスされたら即座に例外を投げる。黙って undefined を返すより、再生処理が想定外の
// Config 機能に依存し始めたことを早期に検出できる。`satisfies` は値が型に適合するかだけを検査し、
// 推論された型は変えない TypeScript の演算子。`as unknown as Config` は型を強制変換する二段キャスト。
function createExportSessionConfig(config: ExportConfig): Config {
  const supportedConfig = {
    ...config,
    getToolRegistry: () => {
      const registry = config.getToolRegistry?.();
      return {
        getTool: (toolName: string) => registry?.getTool?.(toolName) ?? null,
      } satisfies ExportToolRegistry;
    },
  };

  return new Proxy(supportedConfig, {
    get(target, prop, receiver) {
      if (prop in target) {
        return Reflect.get(target, prop, receiver);
      }
      if (typeof prop === 'symbol') {
        return undefined;
      }
      throw new Error(
        `Export session replay config does not implement ${prop}`,
      );
    },
  }) as unknown as Config;
}

/**
 * Extract session metadata from ChatRecords.
 * （ChatRecord からセッションのメタデータを抽出する）
 * 【補足】作業ディレクトリ・Git リポジトリ名/ブランチ・モデル名・チャネル・プロンプト数・
 * トークン統計・ファイル変更統計をまとめた ExportMetadata を返す。
 */
export async function collectSessionMetadata(
  conversation: {
    sessionId: string;
    startTime: string;
    messages: ChatRecord[];
  },
  config: ExportConfig,
): Promise<ExportMetadata> {
  const { sessionId, startTime, messages } = conversation;

  // Extract basic info from the first record
  // 最初の記録から基本情報を取り出す
  const firstRecord = messages[0];
  const cwd = firstRecord?.cwd ?? '';
  const gitBranch = firstRecord?.gitBranch;

  // Get git repository name
  // Git のリポジトリ名を取得する
  // 【補足】動的 import（await import(...)）で core のランタイムを遅延読み込みし、
  // 起動時やテスト時に core 全体を評価しないようにしている（deferred-core-runtime.js）。
  let gitRepo: string | undefined;
  if (cwd) {
    const { getGitRepoName } = await import(
      '../../../utils/deferred-core-runtime.js'
    );
    gitRepo = getGitRepoName(cwd);
  }

  // Try to get model from assistant messages
  // アシスタントのメッセージからモデル名を取得してみる（最初に見つかったもの）
  let model: string | undefined;
  for (const record of messages) {
    if (record.type === 'assistant' && record.model) {
      model = record.model;
      break;
    }
  }

  // Get channel from config
  // 設定からチャネル（--channel 引数などで指定される起動元の識別子。例: desktop）を取得する
  const channel = config.getChannel?.();

  // Count user prompts
  // ユーザーのプロンプト数を数える
  const promptCount = messages.filter((m) => m.type === 'user').length;

  // Calculate file stats from original ChatRecords
  // 元の ChatRecord からファイル統計を計算する
  const fileStats = calculateFileStats(messages);

  // Calculate token stats from original ChatRecords
  // contextWindowSize is retrieved from the last assistant record for accuracy
  // 元の ChatRecord からトークン統計を計算する
  // 正確さのため、contextWindowSize は最後のアシスタント記録から取得する
  const tokenStats = calculateTokenStats(messages);

  return {
    sessionId,
    startTime,
    exportTime: new Date().toISOString(),
    cwd,
    gitRepo,
    gitBranch,
    model,
    channel,
    promptCount,
    contextUsagePercent: tokenStats.contextUsagePercent,
    contextWindowSize: tokenStats.contextWindowSize,
    totalTokens: tokenStats.totalTokens,
    filesWritten: fileStats.writtenFilePaths.size,
    linesAdded: fileStats.linesAdded,
    linesRemoved: fileStats.linesRemoved,
    uniqueFiles: Array.from(fileStats.writtenFilePaths),
  };
}

// 【補足】Goal（/goal コマンドで設定する長期目標）の状態遷移記録 1 件分。index は記録列の中の位置で、
// 再生中のどのタイミングでエクスポートに差し込むかを決めるのに使う。
interface GoalStateExportRecord {
  index: number;
  uuid: string;
  timestamp: string;
  payload: GoalStateRecordPayloadV2;
}

/**
 * The replayer turns a `goal_state` record into a text-less card update and
 * drops the bookkeeping ones, so neither reaches the export through
 * `sendUpdate`. They are read from the records instead and slotted in by
 * record position.
 *
 * 日本語
 * リプレイヤーは `goal_state` 記録をテキストの無いカード更新に変換し、管理用の記録は捨ててしまうので、
 * どちらも `sendUpdate` 経由ではエクスポートに届かない。そこで記録から直接読み取り、記録の位置に
 * 基づいて差し込む。
 * 【補足】positions: 記録 uuid → 位置、goalStates: 解析できた goal_state 記録（位置順）。
 */
function indexGoalStateRecords(records: ChatRecord[]): {
  positions: Map<string, number>;
  goalStates: GoalStateExportRecord[];
} {
  const positions = new Map<string, number>();
  const goalStates: GoalStateExportRecord[] = [];
  records.forEach((record, index) => {
    positions.set(record.uuid, index);
    if (record.type !== 'system' || record.subtype !== 'goal_state') return;
    const payload = parseGoalStateRecordPayloadV2(record.systemPayload);
    if (!payload) return;
    goalStates.push({
      index,
      uuid: record.uuid,
      timestamp: record.timestamp,
      payload,
    });
  });
  return { positions, goalStates };
}

// 【補足】Goal の状態遷移を 1 行の説明文にする。例: "Goal completed (done, turn 5): 理由"
function describeGoalState(payload: GoalStateRecordPayloadV2): string {
  const goal = payload.snapshot.goal;
  if (!goal) return `Goal ${payload.cause}`;
  const reason = goal.lastReason ? `: ${goal.lastReason}` : '';
  return `Goal ${payload.cause} (${goal.status}, turn ${goal.turnCount})${reason}`;
}

/**
 * Export session context that captures session updates into export messages.
 * Implements SessionContext to work with HistoryReplayer.
 *
 * 日本語
 * セッション更新を受け取り、エクスポート用メッセージとして蓄積するセッションコンテキスト。
 * HistoryReplayer と連携するため SessionContext を実装する。
 * 【補足】本来 SessionContext は ACP（Agent Client Protocol）でクライアントへ更新を送る口だが、
 * ここでは送信せずにメモリ上の ExportMessage 配列へ変換する。テキストのチャンクは
 * currentMessage にバッファし、種類や作者が変わったとき・ツール呼び出しが来たときに確定（flush）する。
 * Java で言えばインターフェースを実装した「収集用のリスナー」に相当する。
 */
class ExportSessionContext implements SessionContext {
  readonly sessionId: string;
  readonly config: Config;
  private messages: ExportMessage[] = [];
  private currentMessage: {
    type: 'user' | 'assistant';
    role: 'user' | 'assistant' | 'thinking';
    parts: Array<{ text: string }>;
    sourceUuid?: string;
    sourceTimestamp?: string;
    usageMetadata?: GenerateContentResponseUsageMetadata;
    author?: ExportMessageAuthor;
  } | null = null;
  private activeRecordId: string | null = null;
  private activeRecordTimestamp: string | null = null;
  private toolCallMap: Map<string, ExportMessage['toolCall']> = new Map();
  private readonly recordPositions: Map<string, number>;
  private readonly pendingGoalStates: GoalStateExportRecord[];

  constructor(sessionId: string, config: ExportConfig, records: ChatRecord[]) {
    this.sessionId = sessionId;
    this.config = createExportSessionConfig(config);
    const { positions, goalStates } = indexGoalStateRecords(records);
    this.recordPositions = positions;
    this.pendingGoalStates = goalStates;
  }

  // 【補足】リプレイヤーから呼ばれる更新の入口。sessionUpdate の種類（判別可能なユニオン型の
  // タグ）で分岐する。switch 内で update の型が各ケースに応じて自動的に絞り込まれる。
  async sendUpdate(update: SessionUpdate): Promise<void> {
    switch (update.sessionUpdate) {
      case 'user_message_chunk':
        this.handleMessageChunk(
          'user',
          update.content,
          'user',
          undefined,
          agentAuthorOf(update._meta),
        );
        break;
      case 'agent_message_chunk': {
        // Extract usageMetadata from _meta if available
        // _meta に usageMetadata があれば取り出す
        // 【補足】ACP 形式の usage（inputTokens 等）を Gemini API 形式の usageMetadata
        // （promptTokenCount 等）に詰め替えている。
        const usageMeta = update._meta as
          | {
              usage?: {
                inputTokens?: number;
                outputTokens?: number;
                totalTokens?: number;
                thoughtTokens?: number;
                cachedReadTokens?: number;
              };
            }
          | undefined;
        const usageMetadata: GenerateContentResponseUsageMetadata | undefined =
          usageMeta?.usage
            ? {
                promptTokenCount: usageMeta.usage.inputTokens,
                candidatesTokenCount: usageMeta.usage.outputTokens,
                totalTokenCount: usageMeta.usage.totalTokens,
                thoughtsTokenCount: usageMeta.usage.thoughtTokens,
                cachedContentTokenCount: usageMeta.usage.cachedReadTokens,
              }
            : undefined;
        this.handleMessageChunk(
          'assistant',
          update.content,
          'assistant',
          usageMetadata,
          agentAuthorOf(update._meta),
        );
        break;
      }
      case 'agent_thought_chunk':
        this.handleMessageChunk('assistant', update.content, 'thinking');
        break;
      case 'tool_call':
        this.flushCurrentMessage();
        this.handleToolCallStart(update);
        break;
      case 'tool_call_update':
        this.handleToolCallUpdate(update);
        break;
      case 'plan':
        this.flushCurrentMessage();
        this.handlePlanUpdate(update);
        break;
      default:
        // Ignore other update types
        // 他の種類の更新は無視する
        break;
    }
  }

  // 【補足】リプレイヤーが「今どの記録を再生しているか」を通知する。ここで、その記録より前に
  // 位置する Goal 状態遷移を先に書き出し、以降に生成されるメッセージの uuid / timestamp の元にする。
  setActiveRecordId(recordId: string | null, timestamp?: string): void {
    const position =
      recordId === null ? undefined : this.recordPositions.get(recordId);
    if (position !== undefined) this.emitGoalStatesBefore(position);
    this.activeRecordId = recordId;
    this.activeRecordTimestamp = timestamp ?? null;
  }

  /**
   * Writes the Goal transitions journaled before `position`. A transition
   * waits for the next record so the `/goal …` line replayed from its own
   * record lands ahead of it. The buffered message is flushed before the
   * transition card, using a fresh uuid only when that buffer came from the
   * transition itself.
   *
   * 日本語
   * `position` より前に記録された Goal の遷移を書き出す。遷移は次の記録まで待たせるので、
   * 遷移自身の記録から再生された `/goal …` の行がその前に並ぶ。バッファ中のメッセージは遷移カードの
   * 前に確定させるが、新しい uuid を使うのは、そのバッファが遷移自身から来た場合だけ。
   */
  private emitGoalStatesBefore(position: number): void {
    while (
      this.pendingGoalStates.length > 0 &&
      this.pendingGoalStates[0]!.index < position
    ) {
      const { uuid, timestamp, payload } = this.pendingGoalStates.shift()!;
      // The buffered text may have been replayed from this very record (its
      // `/goal …` line). The record's uuid belongs to the transition, which
      // is what a snapshot's record references resolve to, so the text does
      // not take it as well.
      // バッファ中のテキストは、まさにこの記録（その `/goal …` 行）から再生されたものかもしれない。
      // 記録の uuid は遷移のものであり、スナップショットの記録参照もそこに解決されるので、
      // テキスト側には同じ uuid を持たせない。
      this.flushCurrentMessage(this.currentMessage?.sourceUuid === uuid);
      this.messages.push({
        uuid,
        sessionId: this.sessionId,
        timestamp,
        type: 'system',
        message: {
          role: 'system',
          parts: [{ text: describeGoalState(payload) }],
        },
        goalState: payload,
      });
    }
  }

  // 【補足】再生中の記録の時刻を使い、無ければ現在時刻。uuid も同様に記録の ID、無ければ新規発行。
  private getMessageTimestamp(): string {
    return this.activeRecordTimestamp ?? new Date().toISOString();
  }

  private getMessageUuid(): string {
    return this.activeRecordId ?? randomUUID();
  }

  private handleMessageChunk(
    role: 'user' | 'assistant',
    content: { type: string; text?: string },
    messageRole: 'user' | 'assistant' | 'thinking' = role,
    usageMetadata?: GenerateContentResponseUsageMetadata,
    author?: ExportMessageAuthor,
  ): void {
    if (content.type !== 'text' || !content.text) return;

    // A new message type, or another author (an agent's reply never merges
    // into the session's own text, nor into another reply): flush first.
    // メッセージの種類が変わった、または作者が違う（エージェントの返信はセッション自身のテキストにも、
    // 別の返信にも決して結合しない）なら、先に確定させる。
    const sameMessage =
      this.currentMessage !== null &&
      this.currentMessage.type === role &&
      this.currentMessage.role === messageRole &&
      this.currentMessage.author?.name === author?.name &&
      (!author ||
        this.currentMessage.sourceUuid === (this.activeRecordId ?? undefined));
    if (this.currentMessage && !sameMessage) {
      this.flushCurrentMessage();
    }

    // Add to current message or create new one
    // 現在のメッセージに追加するか、新しく作る
    if (this.currentMessage && sameMessage) {
      this.currentMessage.parts.push({ text: content.text });
      // Keep the first source uuid for merged messages, but use the timestamp
      // of the latest record that contributed text to the buffer.
      // 結合したメッセージでは最初の記録の uuid を保持するが、タイムスタンプはバッファにテキストを
      // 足した最新の記録のものを使う。
      if (this.activeRecordTimestamp) {
        this.currentMessage.sourceTimestamp = this.activeRecordTimestamp;
      }
      // Merge usageMetadata if provided (for assistant messages)
      // usageMetadata があれば反映する（アシスタントのメッセージの場合）
      // 【補足】「マージ」とあるが、実装は最新の値で上書きしている。
      if (usageMetadata && role === 'assistant') {
        this.currentMessage.usageMetadata = usageMetadata;
      }
    } else {
      this.currentMessage = {
        type: role,
        role: messageRole,
        parts: [{ text: content.text }],
        sourceUuid: this.activeRecordId ?? undefined,
        sourceTimestamp: this.activeRecordTimestamp ?? undefined,
        ...(usageMetadata && role === 'assistant' ? { usageMetadata } : {}),
        ...(author ? { author } : {}),
      };
    }
  }

  // 【補足】ツール呼び出し開始。toolCallMap に登録して後続の tool_call_update で更新できるようにし、
  // 順序を保つため即座にメッセージ列へ追加する（同じオブジェクト参照なので後の更新も反映される）。
  // rawOutput はシェル結果の表示形式のときだけ保持する。
  private handleToolCallStart(update: ToolCall): void {
    const toolCall: ExportMessage['toolCall'] = {
      toolCallId: update.toolCallId,
      kind: update.kind || 'other',
      title:
        typeof update.title === 'string' ? update.title : update.title || '',
      status: update.status || 'pending',
      rawInput: update.rawInput as string | object | undefined,
      ...(isShellResultDisplay(update.rawOutput)
        ? { rawOutput: update.rawOutput }
        : {}),
      locations: update.locations,
      timestamp: Date.now(),
    };

    this.toolCallMap.set(update.toolCallId, toolCall);

    // Immediately add tool call to messages to preserve order
    // 順序を保つため、ツール呼び出しを直ちにメッセージに追加する
    const uuid = this.getMessageUuid();
    this.messages.push({
      uuid,
      sessionId: this.sessionId,
      timestamp: this.getMessageTimestamp(),
      type: 'tool_call',
      toolCall,
    });
  }

  private handleToolCallUpdate(update: {
    toolCallId: string;
    status?: 'pending' | 'in_progress' | 'completed' | 'failed' | null;
    title?: string | null;
    content?: Array<{ type: string; [key: string]: unknown }> | null;
    kind?: string | null;
    rawOutput?: unknown;
  }): void {
    const toolCall = this.toolCallMap.get(update.toolCallId);
    if (toolCall) {
      // Update the tool call in place
      // ツール呼び出しをその場で更新する
      if (update.status) toolCall.status = update.status;
      if (update.content) toolCall.content = update.content;
      if (isShellResultDisplay(update.rawOutput))
        toolCall.rawOutput = update.rawOutput;
      if (update.title)
        toolCall.title = typeof update.title === 'string' ? update.title : '';
    }
  }

  private handlePlanUpdate(update: {
    entries: Array<{
      content: string;
      status: 'pending' | 'in_progress' | 'completed';
      priority?: string;
    }>;
  }): void {
    // Create a tool_call message for plan updates (TodoWriteTool)
    // This ensures todos appear at the correct position in the chat
    // 計画（plan）の更新に対して tool_call メッセージ（TodoWriteTool）を作る
    // こうすることで TODO がチャット中の正しい位置に表示される
    const uuid = this.getMessageUuid();
    const timestamp = this.getMessageTimestamp();

    // Format entries as markdown checklist text for UpdatedPlanToolCall.parsePlanEntries
    // UpdatedPlanToolCall.parsePlanEntries 用に、各項目を Markdown のチェックリスト形式のテキストにする
    // （完了 = [x]、進行中 = [-]、未着手 = [ ]）
    const todoText = update.entries
      .map((entry) => {
        const checkbox =
          entry.status === 'completed'
            ? '[x]'
            : entry.status === 'in_progress'
              ? '[-]'
              : '[ ]';
        return `- ${checkbox} ${entry.content}`;
      })
      .join('\n');

    const todoContent = [
      {
        type: 'content' as const,
        content: {
          type: 'text',
          text: todoText,
        },
      },
    ];

    this.messages.push({
      uuid,
      sessionId: this.sessionId,
      timestamp,
      type: 'tool_call',
      toolCall: {
        toolCallId: uuid, // Use the same uuid as toolCallId for plan updates （計画の更新では toolCallId に同じ uuid を使う）
        kind: 'todowrite',
        title: 'TodoList',
        status: 'completed',
        content: todoContent,
        timestamp: Date.parse(timestamp),
      },
    });
  }

  private flushCurrentMessage(freshUuid = false): void {
    if (!this.currentMessage) return;

    // Identity belongs to the record the message was buffered from, captured
    // when the buffer was created: resolving it here would read whichever
    // record is active by the time the buffer is flushed. A Goal transition is
    // the exception: text replayed from the transition's own record keeps that
    // record's timestamp but not its uuid, so a snapshot's record references
    // resolve to the transition alone.
    //
    // 日本語
    // 識別子（uuid）は、バッファ作成時に捕捉した「メッセージのバッファ元の記録」に属する。ここで
    // 解決すると、バッファを確定する時点でアクティブな別の記録を読んでしまう。Goal の遷移は例外で、
    // 遷移自身の記録から再生されたテキストはその記録のタイムスタンプは引き継ぐが uuid は引き継がない。
    // そうすることで、スナップショットの記録参照が遷移だけに解決される。
    const uuid = freshUuid
      ? randomUUID()
      : (this.currentMessage.sourceUuid ?? this.getMessageUuid());
    const timestamp =
      this.currentMessage.sourceTimestamp ?? this.getMessageTimestamp();
    const exportMessage: ExportMessage = {
      uuid,
      sessionId: this.sessionId,
      timestamp,
      type: this.currentMessage.type,
      message: {
        role: this.currentMessage.role,
        parts: this.currentMessage.parts,
      },
    };

    if (this.currentMessage.author) {
      exportMessage.author = this.currentMessage.author;
    }

    // Add usageMetadata for assistant messages
    // アシスタントのメッセージには usageMetadata を付ける
    if (
      this.currentMessage.type === 'assistant' &&
      this.currentMessage.usageMetadata
    ) {
      exportMessage.usageMetadata = this.currentMessage.usageMetadata;
    }

    this.messages.push(exportMessage);

    this.currentMessage = null;
  }

  // 【補足】再生終了後に呼ばれる。残っている Goal 遷移をすべて（位置 = 無限大より前）書き出し、
  // バッファ中のメッセージも確定する。
  flushMessages(): void {
    this.emitGoalStatesBefore(Number.POSITIVE_INFINITY);
    this.flushCurrentMessage();
  }

  getMessages(): ExportMessage[] {
    return this.messages;
  }
}

/**
 * The workspace agent behind a replayed `agent_message` / `agent_mention`
 * update (`_meta.qwenAgentMessage.author`), when there is one.
 *
 * 日本語
 * 再生された `agent_message` / `agent_mention` 更新の背後にいるワークスペースエージェント
 * （`_meta.qwenAgentMessage.author`）。いれば返す。
 * 【補足】名前が空白のみなら undefined（作者無し扱い）。
 */
function agentAuthorOf(meta: unknown): ExportMessageAuthor | undefined {
  if (!meta || typeof meta !== 'object') return undefined;
  const parsed = parseQwenAgentMessageMeta(
    (meta as Record<string, unknown>)[QWEN_AGENT_MESSAGE_META_KEY],
  );
  const name = parsed?.author?.name.trim();
  return name ? { name } : undefined;
}

/**
 * Collects session data from ChatRecord[] using HistoryReplayer.
 * Returns the raw ExportSessionData (SSOT) without normalization.
 *
 * 日本語
 * HistoryReplayer を使って ChatRecord[] からセッションデータを収集する。
 * 正規化していない生の ExportSessionData（SSOT = 信頼できる唯一の情報源）を返す。
 * 【補足】処理の流れ: ExportSessionContext を作る → HistoryReplayer で全記録を再生 →
 * バッファを flush → メッセージ取得 → メタデータ計算 → まとめて返す。
 */
export async function collectSessionData(
  conversation: {
    sessionId: string;
    startTime: string;
    messages: ChatRecord[];
  },
  config: ExportConfig,
): Promise<ExportSessionData> {
  // Create export session context
  // エクスポート用のセッションコンテキストを作る
  const exportContext = new ExportSessionContext(
    conversation.sessionId,
    config,
    conversation.messages,
  );

  // Create history replayer with export context
  // エクスポート用コンテキストを渡して履歴リプレイヤーを作る
  const replayer = new HistoryReplayer(exportContext);

  // Replay chat records to build export messages
  // チャット記録を再生してエクスポート用メッセージを組み立てる
  await replayer.replay(conversation.messages);

  // Flush any buffered messages
  // バッファに残っているメッセージを確定させる
  exportContext.flushMessages();

  // Get the export messages
  // エクスポート用メッセージを取得する
  const messages = exportContext.getMessages();

  // Extract metadata from conversation
  // 会話からメタデータを抽出する
  const metadata = await collectSessionMetadata(conversation, config);

  return {
    sessionId: conversation.sessionId,
    startTime: conversation.startTime,
    messages,
    metadata,
  };
}
