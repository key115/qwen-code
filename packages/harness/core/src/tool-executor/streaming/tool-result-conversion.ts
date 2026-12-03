/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part } from '@google/genai';
import type { ToolResultBlock } from '../../core/tool-result.js';
import type {
  ToolResultContent,
  ToolResultContentPart,
} from '../../tools/tool-result-message.js';
import type { CompletedToolCall } from '../types.js';
import { CoreToolCallStatus } from '../types.js';
import { isRecord } from '../../utils/markdownUtils.js';
import { isAgentToolCompletionResult } from '../../agents/agent-tool-result.js';
import {
  REJECT_MESSAGE,
  formatUserRejection,
} from '../../protocol/transcript/message-utils.js';
import {
  attachIsHardFailure,
  isHardToolFailure,
} from '../../tools/tool-result-hard-failure.js';
import {
  POWERSHELL_TOOL_NAME,
  resolveToolName,
} from '../../tools/tool-names.js';
import { isMcpToolName } from '../../mcp/tools/mcp-tool.js';
import {
  inlineDataToImagePart,
  fileDataToImagePart,
} from '../../tools/tool-use-result-builder.js';

// 【補足】このファイルの役割: 実行完了したツール呼び出し（CompletedToolCall）を、LLM API に返す
// tool_result ブロック（ToolResultBlock）へ変換する。
// - 呼び出し元: streaming-tool-executor.ts（各ツールの完了時）など。index.ts から外部にも公開されている。
// - 状態（Success / Error / Cancelled）ごとに、モデルに見せる content と is_error、UI・履歴用の
//   toolUseResult（構造化データ）を組み立てる。
// - モデルに見せる本文の取り出し元は優先順位がある（下の Success 分岐の【補足】参照）。
//   ここを誤るとモデルが不完全・過剰な情報を受け取り、次の判断を誤る。

// 【補足】状態ごとの変換:
// - Success: 本文を構造化データ → 画像付き結果メッセージ → responseParts の順で探し、空なら
//   「(ツール名 completed with no output)」を入れる（空の tool_result はモデルが混乱するため）。
// - Error: ユーザー拒否なら拒否メッセージ（フィードバック付き）、それ以外は "Error: ..." を返す。
// - Cancelled: responseParts にテキストがあればそれを、無ければ定型の拒否メッセージ（REJECT_MESSAGE）を返す。
// - その他（想定外の状態）: ハード失敗として汎用エラーを返す。
export function completedToolCallToResult(
  tc: CompletedToolCall,
): ToolResultBlock {
  const toolUseId = tc.request.callId;

  switch (tc.status) {
    case CoreToolCallStatus.Success: {
      // MCP's toolUseResult is the untruncated semantic result; only
      // llmContent went through the token budget, so take model content
      // from responseParts.
      // PowerShell's semantic text includes stderr, background identity and
      // status. Its stdout field alone cannot represent the model result.
      // 日本語
      // MCP の toolUseResult は切り詰められていない意味上の結果で、トークン予算（token budget）を通ったのは
      // llmContent だけなので、モデル向けの本文は responseParts から取る。
      // PowerShell の意味上のテキストには stderr・バックグラウンド識別子・状態が含まれる。
      // stdout フィールドだけではモデル向けの結果を表せない。
      // 【補足】そのため MCP・エラー・PowerShell の場合は構造化データからの抽出（contentFromData）を使わない。
      const contentFromData =
        isMcpToolName(tc.request.name) ||
        tc.response.isError === true ||
        resolveToolName(tc.request.name) === POWERSHELL_TOOL_NAME
          ? undefined
          : extractContentFromStructuredToolData(
              tc.response.toolUseResult ?? tc.response.data,
              tc.response.outputFile,
            );
      const rawContent =
        contentFromData ??
        getImageBearingResultMessageContent(tc) ??
        extractResponseContent(tc.response.responseParts ?? []);
      const toolName = tc.request.name;
      const content = isToolResultContentEmpty(rawContent)
        ? `(${toolName} completed with no output)`
        : rawContent;

      return {
        type: 'tool_result',
        tool_use_id: toolUseId,
        content,
        is_error: tc.response.isError === true,
        toolUseResult: tc.response.toolUseResult,
        mcpMeta: tc.response.mcpMeta,
        readOutputReplacement: tc.response.readOutputReplacement,
        toolDenialKind: tc.response.toolDenialKind,
        userFeedback: tc.response.userFeedback,
        diffStat: tc.response.diffStat,
      };
    }

    case CoreToolCallStatus.Error: {
      const errorMsg =
        tc.response.error?.message ?? 'Unknown tool execution error';
      const content =
        tc.response.toolDenialKind === 'user-rejected'
          ? formatUserRejection(tc.response.userFeedback)
          : `Error: ${errorMsg}`;
      return {
        type: 'tool_result',
        tool_use_id: toolUseId,
        content,
        is_error: true,
        toolUseResult: withDefaultIsHardFailure(
          tc.response.toolUseResult ?? tc.response.data,
          isHardToolFailure(tc.response.errorType, errorMsg),
        ),
        mcpMeta: tc.response.mcpMeta,
        readOutputReplacement: tc.response.readOutputReplacement,
        toolDenialKind: tc.response.toolDenialKind,
        userFeedback: tc.response.userFeedback,
      };
    }

    case CoreToolCallStatus.Cancelled: {
      const fallbackMsg = REJECT_MESSAGE;
      const parts = tc.response.responseParts ?? [];
      if (parts.length > 0) {
        const extractedContent = extractResponseContent(parts);
        const cancelContent =
          typeof extractedContent === 'string' && extractedContent.trim()
            ? extractedContent
            : fallbackMsg;
        return {
          type: 'tool_result',
          tool_use_id: toolUseId,
          content: cancelContent,
          is_error: true,
          toolUseResult: withDefaultIsHardFailure(
            tc.response.toolUseResult ?? tc.response.data,
            false,
          ),
          mcpMeta: tc.response.mcpMeta,
          readOutputReplacement: tc.response.readOutputReplacement,
          toolDenialKind: tc.response.toolDenialKind ?? 'cancelled',
          userFeedback: tc.response.userFeedback,
        };
      }
      return {
        type: 'tool_result',
        tool_use_id: toolUseId,
        content: fallbackMsg,
        is_error: true,
        toolUseResult: withDefaultIsHardFailure(
          tc.response.toolUseResult ?? tc.response.data,
          false,
        ),
        mcpMeta: tc.response.mcpMeta,
        readOutputReplacement: tc.response.readOutputReplacement,
        toolDenialKind: tc.response.toolDenialKind ?? 'cancelled',
        userFeedback: tc.response.userFeedback,
      };
    }

    default:
      return {
        type: 'tool_result',
        tool_use_id: toolUseId,
        content: 'Error: unexpected tool completion status',
        is_error: true,
        toolUseResult: attachIsHardFailure(undefined, true),
      };
  }
}

// 【補足】Gemini 形式の Part 配列（@google/genai の Part。内部の共通表現として使われている）から、
// tool_result の content を作る。
// - 画像（inlineData / fileData）は image パーツとして保持する。
// - functionResponse は response が文字列ならそのまま、オブジェクトなら output プロパティ（無ければ JSON 文字列）。
// - 画像が 1 つも無ければテキストを連結した単純な文字列を返し、画像があればパーツ配列のまま返す。
function extractResponseContent(parts: Part[]): ToolResultContent {
  const contentParts: ToolResultContentPart[] = [];
  let hasImages = false;

  const appendImagePart = (
    part: Pick<Part, 'inlineData' | 'fileData'>,
  ): boolean => {
    if (part.inlineData?.data) {
      hasImages = true;
      contentParts.push(inlineDataToImagePart(part.inlineData));
      return true;
    }
    const fileImagePart = part.fileData
      ? fileDataToImagePart(part.fileData)
      : null;
    if (fileImagePart) {
      hasImages = true;
      contentParts.push(fileImagePart);
      return true;
    }
    return false;
  };

  for (const part of parts) {
    if (appendImagePart(part)) continue;
    if (part.functionResponse) {
      const resp = part.functionResponse.response;
      if (typeof resp === 'string') {
        if (resp) contentParts.push({ type: 'text', text: resp });
      } else if (resp) {
        const output = getStringProperty(resp, 'output');
        contentParts.push({
          type: 'text',
          text: output ?? JSON.stringify(resp),
        });
      }
      // Vision-model responses nest media inside functionResponse rather than
      // emitting siblings. Preserve both forms in the model-facing result.
      // 画像認識（vision）モデル向けの応答は、メディアを兄弟要素として出さず functionResponse の中に入れ子にする。
      // モデル向けの結果では、どちらの形式も保持する。
      for (const responsePart of part.functionResponse.parts ?? []) {
        appendImagePart(responsePart);
      }
    } else if (part.text !== undefined && part.text !== '') {
      contentParts.push({ type: 'text', text: part.text });
    }
  }

  if (contentParts.length === 0) return '';
  if (!hasImages) {
    return contentParts
      .flatMap((part) => (part.type === 'text' ? [part.text] : []))
      .join('');
  }
  return contentParts;
}

// 【補足】resultMessages の中から、このツール呼び出しの tool_result で画像を含むものを探して content を返す。
// 画像を含む結果は responseParts 経由だと情報が落ちることがあるため、こちらを優先する。
function getImageBearingResultMessageContent(
  toolCall: CompletedToolCall,
): readonly ToolResultContentPart[] | undefined {
  for (const resultMessage of toolCall.resultMessages ?? []) {
    const message = resultMessage.message;
    if (
      message.type === 'tool_result' &&
      message.toolCallId === toolCall.request.callId &&
      typeof message.content !== 'string' &&
      message.content.some((part) => part.type === 'image')
    ) {
      return message.content;
    }
  }
  return undefined;
}

// 【補足】ツールの構造化データ（toolUseResult / data）から、モデル向けの本文を直接取り出せる場合だけ取り出す。
// undefined を返すと呼び出し側は responseParts からの抽出にフォールバックする。
// - outputFile がある（出力がファイルに退避された）場合や、失敗を示すデータの場合は使わない（情報が落ちるため）。
function extractContentFromStructuredToolData(
  data: unknown,
  outputFile: string | undefined,
): string | undefined {
  if (outputFile) {
    return undefined;
  }

  if (hasStructuredToolFailure(data)) {
    return undefined;
  }

  // Agent tool results carry content directly — prefer it over the
  // lossy responseParts round-trip (llmContent → Part[] → string).
  // Agent ツールの結果は content を直接持っているので、情報が欠落しうる responseParts 経由の往復
  // （llmContent → Part[] → 文字列）よりも、そちらを優先する。
  if (isAgentToolCompletionResult(data)) {
    return data.content;
  }

  if (getStringProperty(data, 'kind') === 'bash_pty') {
    const modelOutput = getStringProperty(data, 'model_output');
    if (modelOutput?.trim()) {
      return modelOutput;
    }
    const stdout = getStringProperty(data, 'stdout');
    return stdout?.trim() ? stdout : undefined;
  }

  // Ordinary shell stdout is only raw data. The finalized response also
  // carries persisted-output paths, execution status and other tool feedback.
  // 通常のシェルの stdout は生データにすぎない。最終的な応答には、保存された出力のパス・実行状態・
  // その他のツールからのフィードバックも含まれるので、ここでは使わない。
  return undefined;
}

// 【補足】以下の get*Property / is* は、型が unknown の値から安全にプロパティを読むための小さなヘルパー。
// TypeScript では外部由来のデータを unknown として受け、型ガード（`value is string` 等）で絞り込んでから使う。
function getStringProperty(
  value: unknown,
  property: string,
): string | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const propertyValue = value[property];
  return isString(propertyValue) ? propertyValue : undefined;
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function getNumberProperty(
  value: unknown,
  property: string,
): number | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const propertyValue = value[property];
  return isNumber(propertyValue) ? propertyValue : undefined;
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number';
}

function getBooleanProperty(
  value: unknown,
  property: string,
): boolean | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const propertyValue = value[property];
  return isBoolean(propertyValue) ? propertyValue : undefined;
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

/**
 * Whether the raw-output shortcut would drop information. Shell-family tools
 * declare `isError` themselves; the `exitCode`/`signal` reads cover payloads
 * (subagents, workflows) that only carry a raw status. `signal` is read
 * untyped because those payloads are not required to agree on a number or a
 * name — only on whether one is present.
 *
 * 日本語
 * 生出力を使う近道をとると情報が失われるかどうかを判定する。シェル系ツールは `isError` を自分で宣言する。
 * `exitCode` / `signal` の読み取りは、生の状態しか持たないペイロード（サブエージェント、ワークフロー）を
 * カバーするためのもの。`signal` を型なしで読むのは、それらのペイロード間で数値か名前かの形式が統一されて
 * いないためで、「存在するかどうか」だけが共通の約束になっている。
 */
function hasStructuredToolFailure(data: unknown): boolean {
  const kind = getStringProperty(data, 'kind');
  const isError = getBooleanProperty(data, 'isError') === true;
  const interrupted = getBooleanProperty(data, 'interrupted') === true;
  const exitCode = getNumberProperty(data, 'exitCode');
  const signal = isRecord(data) ? data['signal'] : undefined;
  return (
    kind === 'cancelled' ||
    isError ||
    interrupted ||
    (signal !== undefined && signal !== null) ||
    (exitCode ?? 0) !== 0
  );
}

// 【補足】toolUseResult に isHardFailure（真の失敗か、ユーザー中断のような軽い失敗か）が未設定なら既定値を付ける。
// すでにツール側が boolean で設定していればそれを尊重してそのまま返す。
function withDefaultIsHardFailure(
  toolUseResult: unknown,
  defaultValue: boolean,
): unknown {
  if (isRecord(toolUseResult) && isBoolean(toolUseResult['isHardFailure'])) {
    return toolUseResult;
  }
  return attachIsHardFailure(toolUseResult, defaultValue);
}

/**
 * Returns true when tool_result content is empty or effectively empty.
 * Covers: undefined/null, empty string, whitespace-only strings, empty arrays,
 * and arrays whose only blocks are text blocks with empty/whitespace text.
 * Non-text blocks (images) are treated as non-empty.
 *
 * 日本語
 * tool_result の content が空、または実質的に空なら true を返す。
 * 対象: undefined/null、空文字列、空白のみの文字列、空配列、
 * そして空・空白のみのテキストブロックだけから成る配列。
 * テキスト以外のブロック（画像）は空ではないものとして扱う。
 */
function isToolResultContentEmpty(
  content: ToolResultContent | undefined,
): boolean {
  if (!content) return true;
  if (typeof content === 'string') return content.trim() === '';
  if (content.length === 0) return true;
  return content.every(
    (part) => part.type === 'text' && part.text.trim() === '',
  );
}
