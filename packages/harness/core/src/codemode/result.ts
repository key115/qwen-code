/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CodeMode / CodeModeWait の 1 回の応答（ポーリング 1 回分の CellSlice）から
// ToolResult を組み立てる。1 つのスライスから次の 3 つを同時に作る:
// - llmContent: トークン予算内に収めたモデル向けレポート（report.ts）＋画像。切り詰めた場合は
//   完全版レポートを一時ファイルに保存してそのパスを載せる。
// - toolUseResult（semantic）: トランスクリプトに残す意味的な記録（type: 'code_mode'、呼び出しの差分、
//   store 書き込みなど。store.ts の復元はここから storeWrites を読む）。
// - returnDisplay: TUI 表示用の CodeModeDisplay。
// あわせて sessionLogger に評価用のイベントを記録する。
// 主な呼び出し元: tools/code-mode.ts の pollCell()。
import { randomBytes } from 'node:crypto';
import type { Part } from '@google/genai';
import {
  codeModeSummary,
  type CodeModeDisplay,
  type ToolResult,
} from '../tools/tools.js';
import type { ToolUseContext } from '../tools/tool-types.js';
import { CODE_MODE_TOOL_NAME } from '../tools/tool-names.js';
import { MAX_READ_TOKENS } from '../utils/constants.js';
import { saveTruncatedToolOutput } from '../utils/fileUtils.js';
import { runLogger } from '../utils/runLogger.js';
import { sessionLogger } from '../utils/sessionLogger.js';
import type { CellSlice, CodeModeCell } from './cells.js';
import type { CodeModeSummary } from './host.js';
import { firstMcpSuccessFields } from '../tools/discovery-stats.js';
import { compactToolMatch } from './tool-catalog.js';
import { estimateTextTokens } from '../utils/tokenCalculation.js';
import { bucketMcpListResultCount } from '../tools/mcp-lazy/result-buckets.js';
import {
  classifyCodeModeError,
  fitRenderedCodeModeReport,
  isFailedCall,
  limitOutput,
  renderCodeModeReport,
  renderCodeModeReportParts,
  type CodeModeReport,
} from './report.js';
import {
  CODE_MODE_RESULT_TYPE,
  SCRIPT_LIMITS,
  isFailedScriptStatus,
  type CompactToolMatch,
  type ScriptImage,
  type ScriptToolDescription,
} from './types.js';

// 【補足】検索だけして終わったスクリプト向けに、候補ツールのプレビューを予算内で作る（UI 表示用）。
function searchPreview(
  tools: ScriptToolDescription[],
  budget: number,
): NonNullable<CodeModeDisplay['toolSearch']> {
  const matches: CompactToolMatch[] = [];
  for (const tool of tools) {
    const match = compactToolMatch(tool);
    budget -= estimateTextTokens(JSON.stringify(match)) + 1;
    if (budget < 0) break;
    matches.push(match);
  }
  return { count: tools.length, matches };
}

/** Scales each image to the same token budget as MCP and Read images before it reaches the model. （各画像を、モデルに届く前に MCP や Read の画像と同じトークン予算に収まるよう縮小する） */
async function imageParts(images: readonly ScriptImage[]): Promise<Part[]> {
  const { decodeBase64ImageData, processImageBufferWithTokenBudget } =
    await import('../utils/imageReader.js');
  return Promise.all(
    images.map(async (image, index): Promise<Part> => {
      try {
        const processed = await processImageBufferWithTokenBudget(
          decodeBase64ImageData(image.data),
          { maxTokens: MAX_READ_TOKENS, originalMediaType: image.mimeType },
        );
        return {
          inlineData: { mimeType: processed.mediaType, data: processed.base64 },
        };
      } catch (error) {
        return {
          text: `[image ${index + 1} (${image.mimeType}) could not be processed: ${error instanceof Error ? error.message : String(error)}]`,
        };
      }
    }),
  );
}

/**
 * The tool result for one exec/wait/cancel response: the model report within
 * its token budget, the semantic transcript record, the TUI display, all
 * from the same poll slice.
 *
 * 日本語
 * exec / wait / cancel の 1 応答分のツール結果。トークン予算内のモデル向けレポート、
 * トランスクリプト用の意味的記録、TUI 表示を、すべて同じポーリングのスライスから作る。
 * 【補足】処理の流れ:
 * 1. 完了していれば最終要約、実行中なら getProgress() の途中経過を要約として使う。
 * 2. callReceipt() で前回から変化した呼び出しを求める（最後に commit() で既読にする）。
 * 3. ステータスを決める（完了でも stopReason があれば incomplete）。
 * 4. レポートを描画し、予算超過なら完全版を保存して fitRenderedCodeModeReport で詰める。
 * 5. semantic 記録・ログイベント・表示を作って ToolResult を返す。
 */
export async function buildCodeModeResult(
  ctx: ToolUseContext,
  cell: CodeModeCell,
  slice: CellSlice,
  maxOutputTokens: number | undefined,
): Promise<ToolResult> {
  const completion = slice.completion;
  const summary: CodeModeSummary = completion?.summary ?? {
    calls: [],
    ...cell.getProgress?.(),
    endsTurn: false,
    newMessages: [],
  };
  const result = completion?.result;
  const children = summary.children ?? [];
  const receipt = cell.callReceipt(summary.calls, children);
  // 【補足】max_output_tokens を [minOutputTokens, maxOutputTokens] の範囲に収める。
  const budget = Math.max(
    SCRIPT_LIMITS.minOutputTokens,
    Math.min(
      maxOutputTokens ?? SCRIPT_LIMITS.defaultOutputTokens,
      SCRIPT_LIMITS.maxOutputTokens,
    ),
  );
  // Delivered with the completion, so a poll boundary cannot detach it.
  // 完了と一緒に届くので、ポーリングの区切りで切り離されることはない。
  const returnValue = result?.returnValue;
  const printed = slice.output.join('\n');
  // The semantic output keeps the return value last, where callers have always
  // seen it, while the report keeps the two apart so truncation can favour it.
  // 意味的な出力では、呼び出し側が従来から見てきた位置（末尾）に return 値を置く。一方レポートでは
  // 両者を分けておき、切り詰め時に return 値を優先できるようにする。
  const output = limitOutput(
    returnValue === undefined
      ? printed
      : printed
        ? `${printed}\n${returnValue}`
        : returnValue,
    budget,
  );
  // 【補足】ツールが返した画像数が image() で表示した数より多ければ、未表示の画像があると注記する。
  const shownImages = cell.images.length;
  const returnedImages = summary.calls.reduce(
    (sum, call) => sum + (call.images ?? 0),
    0,
  );
  const status = !result
    ? 'running'
    : result.status === 'completed' && summary.stopReason
      ? 'incomplete'
      : result.status;
  const error = result?.error ?? summary.stopReason;
  const silent =
    !cell.output.length && !cell.images.length && returnValue === undefined;
  const report: CodeModeReport = {
    status,
    error,
    errorKind: result?.errorKind,
    limitKind: result?.limitKind,
    cellId: cell.id,
    calls: summary.calls,
    changedCalls: receipt.calls,
    storeError: summary.storeError,
    storeWrites: summary.storeWrites,
    output: printed,
    ...(returnValue === undefined ? {} : { returnValue }),
    ...(result && returnedImages > shownImages
      ? { unshownImages: returnedImages - shownImages }
      : {}),
    ...(result && silent ? { noOutput: true } : {}),
    durationMs: performance.now() - cell.started,
    pendingCalls: result?.pendingCalls,
    // 【補足】毎回ランダムな nonce を使うので、ツール出力が区切り文字列を偽造して
    // 「出力の外側（ホストの文章）」になりすますことができない。
    fence: randomBytes(8).toString('hex'),
  };
  const rendered = renderCodeModeReportParts(report);
  let outputFile: string | undefined;
  let modelOutput = limitOutput(rendered.text, budget);
  if (modelOutput.truncated) {
    // Persist through the existing host output mechanism; no extra VM capability.
    // 既存のホスト側出力保存の仕組みで永続化する。VM に追加の能力は与えない。
    try {
      ({ outputFile } = await saveTruncatedToolOutput(
        renderCodeModeReport({ ...report, output: cell.output.join('\n') }, true),
        CODE_MODE_TOOL_NAME,
        ctx.callId!,
        ctx.agentLoopContext!.config.storage.getProjectTempDir(),
        ctx.promptId,
      ));
    } catch (error) {
      runLogger.warn('[CodeMode] Unable to persist truncated output', error);
    }
    modelOutput = fitRenderedCodeModeReport(rendered, budget, outputFile);
  }
  const diagnosticErrorKind = classifyCodeModeError(report);
  const { discovery } = summary;
  const toolSearch = discovery
    ? {
        ...searchPreview(discovery.tools, budget),
        ...(discovery.outputs.has(output.text) ? { coversOutput: true } : {}),
      }
    : undefined;
  const searchDisplay = toolSearch ? { toolSearch } : {};
  // 【補足】トランスクリプトに保存される記録。callsMode: 'delta' は calls が差分であることを示す。
  // storeWrites はここに載り、次回以降 store.ts の restoreStore() で再生される。
  const semantic = {
    type: CODE_MODE_RESULT_TYPE,
    status,
    output: output.text,
    truncated: modelOutput.truncated,
    error,
    errorKind: result?.errorKind,
    cellId: cell.id,
    calls: receipt.calls,
    callsMode: 'delta',
    rootToolUseId: cell.rootToolUseId,
    totalCalls: summary.calls.length,
    ...searchDisplay,
    ...(summary.storeError ? { storeError: summary.storeError } : {}),
    ...(result?.pendingCalls?.length
      ? { pendingCalls: result.pendingCalls }
      : {}),
    ...(summary.storeWrites ? { storeWrites: summary.storeWrites } : {}),
    ...(slice.images.length ? { images: slice.images.length } : {}),
    outputFile,
  };
  sessionLogger.event({
    level: 'info',
    kind: 'tool',
    type: status === 'running' ? 'codemode.yielded' : 'codemode.completed',
    ids: {
      session_id: ctx.sessionId,
      turn_id: ctx.promptId,
      tool_call_id: ctx.callId,
    },
    data: {
      status,
      ...(diagnosticErrorKind ? { error_kind: diagnosticErrorKind } : {}),
      duration_ms: Math.round(report.durationMs),
      calls: summary.calls.length,
      failed_calls: summary.calls.filter(isFailedCall).length,
      pending_calls: result?.pendingCalls?.length ?? 0,
      output_bytes: Buffer.byteLength(output.text),
      truncated: modelOutput.truncated,
      ...(summary.search
        ? {
            search_calls: summary.search.calls,
            search_empty: summary.search.resultBuckets.filter(
              (bucket) => bucket === bucketMcpListResultCount(0),
            ).length,
            search_result_buckets: summary.search.resultBuckets,
            search_namespace_calls: summary.search.namespaceCalls,
            search_called_ranks: summary.search.calledRanks,
            ...firstMcpSuccessFields(summary.search.firstMcpSuccess),
          }
        : {}),
      ...(report.unshownImages ? { unshown_images: report.unshownImages } : {}),
    },
  });
  const returnDisplay: CodeModeDisplay = {
    isCodeModeDisplay: true,
    status,
    children: receipt.children,
    totalCalls: children.length,
    ...searchDisplay,
    summary: codeModeSummary({
      error,
      storeError: summary.storeError,
      output: output.text,
      toolSearch,
    }),
  };
  // 【補足】ここまで例外なく組み立てられたので、表示した呼び出しを既読として記録する。
  receipt.commit();
  return {
    llmContent: slice.images.length
      ? [{ text: modelOutput.text }, ...(await imageParts(slice.images))]
      : modelOutput.text,
    returnDisplay,
    toolUseResult: semantic,
    isError: isFailedScriptStatus(status),
    endsTurn: summary.endsTurn,
    newMessages: summary.newMessages,
    ...(outputFile ? { data: { outputFile } } : {}),
  };
}
