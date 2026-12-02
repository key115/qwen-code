/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isInternalCodeModeToolResult } from '@qwen-code/qwen-code-core/transcriptRecords';
import { isShellResultDisplay } from '@qwen-code/qwen-code-core/shellResult';
import type { Part } from '@google/genai';
import {
  formatVisionBridgeNoticeDisplay,
  isVisionBridgeNoticeDisplay,
  ToolNames,
} from '@qwen-code/qwen-code-core';
import type { ChatRecord, Kind } from '@qwen-code/qwen-code-core';
import { buildTruncatedDiffPreviewText } from '../../../utils/truncatedDiffPreview.js';
import { getToolResultCallId } from '../../../utils/chat-record-tool-call-id.js';
import { sanitizeTerminalText } from '../textUtils.js';
import type {
  ExportConfig,
  ExportMessage,
  ExportSessionData,
} from './types.js';

// 【補足】このファイルの役割: collect.ts が作った ExportSessionData を「正規化」する第 2 段階。
// 元のチャット記録（ChatRecord）の tool_result からツール呼び出しの結果（状態・出力・差分・
// 対象ファイル等）を補い、assistant の usageMetadata（トークン使用量）も補完する。
// 呼び出し元: packages/cli/src/ui/commands/exportCommand.ts（/export）、
// packages/cli/src/serve/server/session-export.ts（serve のエクスポート API）。
// 出力は formatters/ 以下（markdown.ts / html.ts / json.ts / jsonl.ts）に渡される。

/**
 * Normalizes export session data by merging tool call information from tool_result records.
 * This ensures the SSOT contains complete tool call metadata.
 *
 * 日本語
 * tool_result レコードのツール呼び出し情報をマージして、エクスポート用セッションデータを正規化する。
 * これにより SSOT（唯一の情報源）がツール呼び出しの完全なメタデータを持つことを保証する。
 * 【補足】処理手順:
 * 1. toolCallId → メッセージ位置、assistant の uuid → メッセージ位置 の索引（Map）を作る
 * 2. 各 tool_result からツール呼び出しメッセージを組み立て、既存があればマージ、無ければ末尾に追加
 * 3. assistant レコードの usageMetadata を、未設定のメッセージにだけ補う
 * 入力 sessionData.messages の配列はコピーしてから操作するが、要素オブジェクト自体は
 * 書き換える（mergeToolCallData や usageMetadata 代入）点に注意。
 */
export function normalizeSessionData(
  sessionData: ExportSessionData,
  originalRecords: ChatRecord[],
  config: ExportConfig,
): ExportSessionData {
  const normalized = [...sessionData.messages];
  const toolCallIndexById = new Map<string, number>();

  // Build index of tool call messages
  // ツール呼び出しメッセージの索引を作る（toolCallId → 配列の添字）
  normalized.forEach((message, index) => {
    if (message.type === 'tool_call' && message.toolCall?.toolCallId) {
      toolCallIndexById.set(message.toolCall.toolCallId, index);
    }
  });

  // Build index of assistant messages by uuid for usageMetadata merging
  // usageMetadata をマージするため、assistant メッセージを uuid で引ける索引を作る。
  // 【補足】同じ uuid に thinking（思考）メッセージと本文メッセージがあり得るため、
  // 本文（role !== 'thinking'）を優先し、thinking は最初の 1 件だけ登録する。
  const assistantMessageIndexByUuid = new Map<string, number>();
  normalized.forEach((message, index) => {
    if (
      message.type === 'assistant' &&
      (message.message?.role !== 'thinking' ||
        !assistantMessageIndexByUuid.has(message.uuid))
    ) {
      assistantMessageIndexByUuid.set(message.uuid, index);
    }
  });

  // Merge tool result information into tool call messages
  // ツール結果の情報をツール呼び出しメッセージにマージする。
  // 【補足】Code Mode の内部ツール結果（isInternalCodeModeToolResult）はユーザーに見せないので除外する。
  for (const record of originalRecords) {
    if (record.type !== 'tool_result' || isInternalCodeModeToolResult(record))
      continue;

    const toolCallMessage = buildToolCallMessageFromResult(record, config);
    if (!toolCallMessage?.toolCall) continue;

    const existingIndex = toolCallIndexById.get(
      toolCallMessage.toolCall.toolCallId,
    );

    if (existingIndex === undefined) {
      // No existing tool call, add this one
      // 既存のツール呼び出しが無いので、これを追加する
      toolCallIndexById.set(
        toolCallMessage.toolCall.toolCallId,
        normalized.length,
      );
      normalized.push(toolCallMessage);
      continue;
    }

    // Merge into existing tool call
    // 既存のツール呼び出しにマージする
    const existingMessage = normalized[existingIndex];
    if (existingMessage.type !== 'tool_call' || !existingMessage.toolCall) {
      continue;
    }

    mergeToolCallData(existingMessage.toolCall, toolCallMessage.toolCall);
  }

  // Merge usageMetadata from assistant records
  // assistant レコードから usageMetadata（トークン使用量）をマージする
  for (const record of originalRecords) {
    if (record.type !== 'assistant') continue;
    if (!record.usageMetadata) continue;

    const existingIndex = assistantMessageIndexByUuid.get(record.uuid);
    if (existingIndex !== undefined) {
      // Only set if not already present from collect phase
      // 収集（collect）段階で設定済みでない場合のみ設定する
      if (!normalized[existingIndex].usageMetadata) {
        normalized[existingIndex].usageMetadata = record.usageMetadata;
      }
    }
  }

  return {
    ...sessionData,
    messages: normalized,
  };
}

/**
 * Merges incoming tool call data into existing tool call.
 *
 * 日本語
 * 受け取ったツール呼び出しデータを既存のツール呼び出しにマージする。
 * 【補足】基本は「既存が空・未確定なら incoming で埋める」方針。例外として status は
 * pending/in_progress のときだけ結果側（completed/failed）で上書きし、rawOutput は incoming に値があれば常に上書きする。
 * existing を直接書き換える（戻り値 void）。
 */
function mergeToolCallData(
  existing: NonNullable<ExportMessage['toolCall']>,
  incoming: NonNullable<ExportMessage['toolCall']>,
): void {
  if (!existing.content || existing.content.length === 0) {
    existing.content = incoming.content;
  }
  if (existing.status === 'pending' || existing.status === 'in_progress') {
    existing.status = incoming.status;
  }
  if (incoming.rawOutput !== undefined) {
    existing.rawOutput = incoming.rawOutput;
  }
  if (!existing.rawInput && incoming.rawInput) {
    existing.rawInput = incoming.rawInput;
  }
  if (!existing.kind || existing.kind === 'other') {
    existing.kind = incoming.kind;
  }
  if ((!existing.title || existing.title === '') && incoming.title) {
    existing.title = incoming.title;
  }
  if (
    (!existing.locations || existing.locations.length === 0) &&
    incoming.locations &&
    incoming.locations.length > 0
  ) {
    existing.locations = incoming.locations;
  }
}

/**
 * Builds a tool call message from a tool_result ChatRecord.
 *
 * 日本語
 * tool_result の ChatRecord からツール呼び出しメッセージを組み立てる。
 * 【補足】content の優先順: ファイル差分表示（extractDiffContent）があればそれ、無ければ
 * functionResponse 等の Part をテキスト化したもの。Vision Bridge（テキスト専用の主モデルに代わり
 * 画像対応モデルで画像を解釈する仕組み）の通知表示があれば、その文言を先頭に追加する。シェル実行結果は rawOutput として保持する。
 * 【補足】`(x as { args?: ... } | undefined)?.args` は型アサーション + オプショナルチェーン。
 * toolCallResult の型に args が宣言されていないため、型を一時的に広げて読んでいる。
 */
function buildToolCallMessageFromResult(
  record: ChatRecord,
  config: ExportConfig,
): ExportMessage | null {
  const toolCallResult = record.toolCallResult;
  const toolName = extractToolNameFromRecord(record);

  // Skip todo_write tool - it's already handled by plan update in collect.ts
  // This prevents duplicate todo messages in the export
  //
  // 日本語
  // todo_write ツールはスキップする — collect.ts のプラン更新（plan update）で処理済みのため。
  // これによりエクスポート内で TODO メッセージが重複するのを防ぐ。
  if (toolName === ToolNames.TODO_WRITE) {
    return null;
  }

  const toolCallId = getToolResultCallId(record);
  const functionCallArgs = extractFunctionCallArgs(record);
  const { kind, title, locations } = resolveToolMetadata(
    config,
    toolName,
    functionCallArgs ??
      (toolCallResult as { args?: Record<string, unknown> } | undefined)?.args,
  );
  const rawInput = normalizeRawInput(
    functionCallArgs ??
      (toolCallResult as { args?: unknown } | undefined)?.args,
  );

  const resultContent =
    extractDiffContent(toolCallResult?.resultDisplay) ??
    transformPartsToToolCallContent(record.message?.parts ?? []);
  const content = isVisionBridgeNoticeDisplay(toolCallResult?.resultDisplay)
    ? [
        {
          type: 'content',
          content: {
            type: 'text',
            text: sanitizeTerminalText(
              formatVisionBridgeNoticeDisplay(toolCallResult.resultDisplay),
            ),
          },
        },
        ...resultContent,
      ]
    : resultContent;

  return {
    uuid: record.uuid,
    parentUuid: record.parentUuid,
    sessionId: record.sessionId,
    timestamp: record.timestamp,
    type: 'tool_call',
    toolCall: {
      toolCallId,
      kind,
      title,
      status: toolCallResult?.error ? 'failed' : 'completed',
      rawInput,
      ...(isShellResultDisplay(toolCallResult?.resultDisplay)
        ? { rawOutput: toolCallResult.resultDisplay }
        : {}),
      content,
      locations,
      timestamp: Date.parse(record.timestamp),
    },
  };
}

/**
 * Extracts tool name from a ChatRecord.
 *
 * 日本語
 * ChatRecord からツール名を取り出す（functionResponse Part の name）。見つからなければ空文字。
 */
function extractToolNameFromRecord(record: ChatRecord): string {
  if (!record.message?.parts) {
    return '';
  }

  for (const part of record.message.parts) {
    if ('functionResponse' in part && part.functionResponse?.name) {
      return part.functionResponse.name;
    }
  }

  return '';
}

/**
 * Extracts function call args from a ChatRecord.
 *
 * 日本語
 * ChatRecord から関数呼び出し（functionCall）の引数を取り出す。無ければ undefined。
 * 【補足】`'functionCall' in part` は in 演算子による型の絞り込み（型ガード）。
 */
function extractFunctionCallArgs(
  record: ChatRecord,
): Record<string, unknown> | undefined {
  if (!record.message?.parts) {
    return undefined;
  }

  for (const part of record.message.parts) {
    if ('functionCall' in part && part.functionCall?.args) {
      return part.functionCall.args as Record<string, unknown>;
    }
  }

  return undefined;
}

/**
 * Resolves tool metadata (kind, title, locations) from tool registry.
 *
 * 日本語
 * ツールレジストリからツールのメタデータ（種別 kind、タイトル title、対象位置 locations）を解決する。
 * 【補足】ツール定義の build(args) で実際のツール呼び出しオブジェクト（invocation）を作り、
 * getDescription()（呼び出し内容の説明）と toolLocations()（対象ファイルと行）を得る。
 * title は「表示名: 説明」の形（例: "ReadFile: src/a.ts"）になる。
 * 引数が不正などで build が例外を投げても、表示名だけの既定値で続行する。
 */
function resolveToolMetadata(
  config: ExportConfig,
  toolName: string,
  args?: Record<string, unknown>,
): {
  kind: string;
  title: string | object;
  locations?: Array<{ path: string; line?: number | null }>;
} {
  const toolRegistry = config.getToolRegistry?.();
  const tool = toolName ? toolRegistry?.getTool?.(toolName) : undefined;

  let title: string | object = tool?.displayName ?? toolName ?? 'tool_call';
  let locations: Array<{ path: string; line?: number | null }> | undefined;
  const kind = mapToolKind(tool?.kind as Kind | undefined, toolName);

  if (tool?.build && args) {
    try {
      const invocation = tool.build(args);
      title = `${title}: ${invocation.getDescription()}`;
      locations = invocation.toolLocations().map((loc) => ({
        path: loc.path,
        line: loc.line ?? null,
      }));
    } catch {
      // Keep defaults on build failure
      // build に失敗した場合は既定値のままにする
    }
  }

  return { kind, title, locations };
}

/**
 * Maps tool kind to allowed export kinds.
 *
 * 日本語
 * ツールの種別（Kind）を、エクスポートで許可された種別に対応付ける。
 * 【補足】プランモード切替ツールは 'switch_mode'、todo_write は 'todowrite' に特別扱いし、
 * それ以外は許可リストにあればそのまま、無ければ 'other' にする。
 * 【推測】この種別名は ACP（Agent Client Protocol）の ToolKind に合わせたもので、HTML ビューアのアイコン表示等に使われる。
 */
function mapToolKind(kind: Kind | undefined, toolName?: string): string {
  if (
    toolName &&
    (toolName === ToolNames.EXIT_PLAN_MODE ||
      toolName === ToolNames.ENTER_PLAN_MODE)
  ) {
    return 'switch_mode';
  }

  if (toolName && toolName === ToolNames.TODO_WRITE) {
    return 'todowrite';
  }

  const allowedKinds = new Set<string>([
    'read',
    'edit',
    'delete',
    'move',
    'search',
    'execute',
    'think',
    'fetch',
    'other',
  ]);

  if (kind && allowedKinds.has(kind)) {
    return kind;
  }

  return 'other';
}

/**
 * Extracts diff content from tool result display.
 *
 * 日本語
 * ツール結果の表示データ（resultDisplay）から差分（diff）コンテンツを取り出す。
 * 【補足】fileName と newContent を持つオブジェクトをファイル編集の差分表示とみなす。
 * セッション保存時に大きすぎて切り詰められた（truncatedForSession）差分は、完全な diff を
 * 復元できないためプレビュー用テキストとして返す。該当しなければ null。
 */
function extractDiffContent(
  resultDisplay: unknown,
): Array<{ type: string; [key: string]: unknown }> | null {
  if (!resultDisplay || typeof resultDisplay !== 'object') {
    return null;
  }

  const display = resultDisplay as Record<string, unknown>;
  if ('fileName' in display && 'newContent' in display) {
    if (display['truncatedForSession'] === true) {
      return [
        {
          type: 'content',
          content: {
            type: 'text',
            text: buildTruncatedDiffPreviewText(display),
          },
        },
      ];
    }

    return [
      {
        type: 'diff',
        path:
          typeof display['filePath'] === 'string'
            ? display['filePath']
            : (display['fileName'] as string),
        oldText: (display['originalContent'] as string) ?? '',
        newText: display['newContent'] as string,
      },
    ];
  }

  return null;
}

/**
 * Normalizes raw input to string or object.
 *
 * 日本語
 * 生の入力値を文字列かオブジェクトに正規化する（それ以外は undefined）。
 */
function normalizeRawInput(value: unknown): string | object | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && value !== null) return value;
  return undefined;
}

/**
 * Transforms Parts to tool call content array.
 *
 * 日本語
 * Part の配列をツール呼び出しの content 配列に変換する。
 * 【補足】text Part はそのまま、functionResponse Part は response.output → response.error →
 * JSON 文字列化 の優先順でテキストにする。
 */
function transformPartsToToolCallContent(
  parts: Part[],
): Array<{ type: string; [key: string]: unknown }> {
  const content: Array<{ type: string; [key: string]: unknown }> = [];

  for (const part of parts) {
    if ('text' in part && part.text) {
      content.push({
        type: 'content',
        content: { type: 'text', text: part.text },
      });
      continue;
    }

    if ('functionResponse' in part && part.functionResponse) {
      const response = part.functionResponse.response as Record<
        string,
        unknown
      >;
      const outputField = response?.['output'];
      const errorField = response?.['error'];
      const responseText =
        typeof outputField === 'string'
          ? outputField
          : typeof errorField === 'string'
            ? errorField
            : JSON.stringify(response);
      content.push({
        type: 'content',
        content: { type: 'text', text: responseText },
      });
    }
  }

  return content;
}
