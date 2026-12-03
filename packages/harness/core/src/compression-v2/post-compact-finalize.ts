/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Shared post-compact finalizer.
 *
 * Builds all recovery attachments synchronously and returns them so the caller
 * can append them into `messages[]` and persist through the transcript writer handle. This
 * replaces the previous design
 * that queued candidates on `AttachmentToolUseContext` and drained them on
 * the next turn (which lost state across resume).
 *
 * Covers:
 *   - file restoration         (collectRecentReadFileCandidates → post_compact_restored_files)
 *   - plan file reference      (createPlanAttachmentIfNeeded)
 *   - invoked skills           (createSkillAttachmentIfNeeded, MRU-sorted)
 *   - plan_mode instructions   (when currently in plan mode)
 *   - agent listing delta      (reset + re-announce full list as isInitial=true)
 *   - MCP instructions delta   (reset + re-announce all connected servers)
 *
 * Resets delta-tracking state whose state lived in the now-discarded history:
 *   - lastPlanModeState / isFirstTurnSeedDone /
 *     lastSubagentHash
 *     → undefined
 *
 * 日本語
 * 圧縮後処理の共通の仕上げ（finalizer）。
 *
 * すべての回復用添付を同期的に（その場で）構築して返し、呼び出し側が `messages[]` に追加して
 * トランスクリプトの書き込みハンドル経由で永続化できるようにする。これは、候補を `AttachmentToolUseContext` のキューに積み
 * 次のターンで取り出していた以前の設計（resume をまたぐと状態が失われた）を置き換えるもの。
 *
 * 対象:
 *   - ファイルの復元            (collectRecentReadFileCandidates → post_compact_restored_files)
 *   - プランファイルの参照      (createPlanAttachmentIfNeeded)
 *   - 呼び出し済みの skill      (createSkillAttachmentIfNeeded、最近使った順)
 *   - plan_mode の指示          (現在 plan モードのとき)
 *   - エージェント一覧の差分    (リセットして全一覧を isInitial=true で再告知)
 *   - MCP の指示の差分          (リセットして接続中の全サーバーを再告知)
 *
 * 状態が今は捨てられた履歴の中にあった、差分追跡用の状態をリセットする:
 *   - lastPlanModeState / isFirstTurnSeedDone / lastSubagentHash → undefined
 * 【注意: 実装との差異】実装では isFirstTurnSeedDone は false、lastSubagentHash は undefined に設定され、
 * lastPlanModeState はリセットしていない。また skill 一覧（3b）と遅延 MCP カタログの再告知、ToDo 状態の退避も行う。
 *
 * 【補足】このファイルの役割: 圧縮後に「捨てられた履歴に含まれていた重要な文脈」をモデルに再提示する添付を作る。
 * 呼び出し元: apply-post-compact.ts の applyPostCompact()（finalizePostCompact）。engine/index.ts からも再エクスポートされる。
 * 各手順は try/catch で独立しており、1 つの失敗が他の添付生成を止めない。
 */

import {
  restoreToolFileReadState,
  readFileStateFromResult,
  readOutputReplacementPath,
} from '../attachments/transcript-state.js';
import * as fs from 'node:fs/promises';
import type { Config } from '../config/config.js';
import {
  type AttachmentMessage,
  type AttachmentToolUseContext,
  type AttachmentExternalContext,
  PostCompactRestoredFilesAttachment,
  PlanModeAttachment,
} from '../attachments/types.js';
import {
  createPlanAttachmentIfNeeded,
  createSkillAttachmentIfNeeded,
  getAvailableAgentTypeNames,
  getAgentListingDeltaAttachments,
  getMcpInstructionsDeltaAttachments,
  resetAgentListingDeltaState,
  resetMcpInstructionsDeltaState,
  resetLazyMcpReminderState,
  getLazyMcpReminderAttachments,
  getSkillListingAttachments,
  getSkillListingConfig,
  resetSkillListingState,
  createAttachmentMessage,
  type InvokedSkillRecord,
} from '../attachments/index.js';
import { extractTodosFromHistory } from '../attachments/generators/todo-generators.js';
import { seedStartupStaticMemoryFileReadState } from '../attachments/startup-memory-read-state.js';
import {
  estimateTextTokens,
  limitTextToTokenBudget,
} from '../utils/tokenCalculation.js';
import {
  POST_COMPACT_MAX_FILES,
  selectFilesWithinBudget,
} from '../attachments/generators/restore-generators.js';
import { runLogger } from '../utils/runLogger.js';
import { READ_FILE_TOOL_NAME, SKILL_TOOL_NAME } from '../tools/tool-names.js';
import { getModelVisibleSkillsForTools } from '../workflows/workflow-skills.js';
import { isRecord } from '../utils/markdownUtils.js';
import type {
  Message,
  UserMessage,
  AssistantMessage,
  ContentBlockParam,
} from '../protocol/transcript/message.js';
import type {
  ContentBlock,
  ToolResultBlockParam,
} from '../protocol/transcript/message.js';
import * as path from 'node:path';
import { getContentBlocks, isToolUseBlock } from './message-types.js';
import { RESTORED_FILE_PATH_PREFIX } from './constants.js';
import { pathPermissionContextOf } from '../attachments/path-permission.js';
import { restoreAttachment } from '../attachments/transcript-conversion.js';
import { isFileReadDenied } from '../tools/filesystem-permissions/filesystem.js';
import { ReadFileTool } from '../tools/read-file.js';
import { ToolErrorType } from '../tools/tool-error.js';
import { isFileReadResult } from '../tools/tools.js';
import { createToolFileStateCache } from '../utils/fileStateCache.js';
import { partListUnionToContent } from '../tools/tool-use-result-builder.js';

// ============================================================================
// File restore utilities
// ファイル復元のユーティリティ
// ============================================================================

// 【補足】復元するファイル 1 つあたりのトークン上限。
const POST_COMPACT_MAX_TOKENS_PER_FILE = 5_000;

export { selectFilesWithinBudget };

// 【補足】`T['files'][number]` はインデックスアクセス型で、「files 配列の要素の型」を取り出す。
export type FileRestoreCandidate =
  PostCompactRestoredFilesAttachment['files'][number];

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isMessage(value: unknown): value is Message {
  return isRecord(value) && isString((value as { type?: unknown }).type);
}

function userContentBlocks(msg: UserMessage): ContentBlockParam[] {
  const content = msg.message?.content;
  if (typeof content === 'string') {
    return [{ type: 'text', text: content }];
  }
  if (Array.isArray(content)) {
    return content;
  }
  return [];
}

function assistantContentBlocks(msg: AssistantMessage): ContentBlock[] {
  const content = msg.message?.content;
  return Array.isArray(content) ? content : [];
}

function extractToolResultText(
  content: ToolResultBlockParam['content'] | undefined,
): string {
  if (content === undefined) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(
      (p): p is { type: 'text'; text: string } =>
        isRecord(p) && p['type'] === 'text' && isString(p['text']),
    )
    .map((p) => p.text)
    .join('\n');
}

function extractMessageText(msg: Message): string {
  if (msg.type === 'assistant') {
    return assistantContentBlocks(msg)
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
  }
  if (msg.type === 'user') {
    return userContentBlocks(msg)
      .map((b) => (b.type === 'text' ? b.text : ''))
      .filter((t) => t.length > 0)
      .join('\n');
  }
  return '';
}

// 【補足】テキストをトークン予算に収める。切り詰めた場合は末尾に "[Truncated for post-compact restore]" を付け、
// その注記の分も予算から差し引いて再度切り詰める。
function truncateToTokenBudget(
  text: string,
  maxTokens: number,
): { text: string; truncated: boolean } {
  const fitted = limitTextToTokenBudget(text, maxTokens);
  if (!fitted.truncated) return fitted;
  const notice = '\n[Truncated for post-compact restore]';
  const prefix = limitTextToTokenBudget(
    fitted.text,
    maxTokens - estimateTextTokens(notice),
  );
  return { text: prefix.text + notice, truncated: true };
}

// 【補足】Read ツールの入力（file_path または path）から絶対パスを得る。相対パスは targetDir（cwd）基準で解決する。
function extractReadFilePath(input: unknown, targetDir: string): string | null {
  if (!isRecord(input)) {
    return null;
  }
  const rawPath =
    (isString(input['file_path']) && input['file_path']) ||
    (isString(input['path']) && input['path']);
  if (!rawPath) {
    return null;
  }
  return path.resolve(targetDir, rawPath);
}

// 【補足】履歴のテキストから「既に復元済み／読み込み通知済み」のファイルパスを集める。
// 2 種類の行を探す: (1) "Path: <パス>"（以前の圧縮後復元で出力した行。constants.ts の RESTORED_FILE_PATH_PREFIX）、
// (2) "Called the <Read> tool with the following input: {JSON}"（読み込みを伝えるリマインダー）。
function collectRestoredFilePaths(
  history: readonly Message[],
  targetDir: string,
): Set<string> {
  const restoredPaths = new Set<string>();
  const readPrefix = `Called the ${READ_FILE_TOOL_NAME} tool with the following input: `;
  for (const msg of history) {
    if (!isMessage(msg)) continue;
    const text = extractMessageText(msg);
    if (!text) continue;
    for (const line of text.split('\n')) {
      const match = line.startsWith(RESTORED_FILE_PATH_PREFIX)
        ? line.slice(RESTORED_FILE_PATH_PREFIX.length).trim()
        : null;
      if (match) {
        restoredPaths.add(match);
      } else if (line.startsWith(readPrefix)) {
        try {
          const filePath = extractReadFilePath(
            JSON.parse(line.slice(readPrefix.length)),
            msg.cwd ?? targetDir,
          );
          if (filePath) restoredPaths.add(filePath);
        } catch {
          // A malformed historical reminder cannot establish a preserved read.
          // 形式が壊れた過去のリマインダーは「保持済みの読み込み」の根拠にならない（無視する）。
        }
      }
    }
  }
  return restoredPaths;
}

/**
 * Walks the message history once and pairs each `read_file` tool_use with its
 * matching tool_result. Matching is id-based (tool_use.id ↔ tool_result.
 * tool_use_id); a small FIFO queue acts as a fallback if ids are absent.
 *
 * `onPair` fires for every successfully matched pair, receiving the resolved
 * absolute file path and the raw tool_result content for text extraction.
 *
 * 日本語
 * メッセージ履歴を 1 回走査し、各 `read_file` の tool_use と対応する tool_result を組にする。
 * 対応付けは ID ベース（tool_use.id ↔ tool_result.tool_use_id）で、ID が無い場合は小さな FIFO キューで代用する。
 *
 * `onPair` は対応付けに成功した組ごとに呼ばれ、解決済みの絶対ファイルパスと、テキスト抽出用の生の tool_result の内容を受け取る。
 * 【補足】エラー結果（is_error）は除外する。ツール結果が別ファイルに置換されていた（readOutputReplacementPath）場合や
 * 結果ペイロードに filePath がある場合はそちらのパスを優先する。部分表示でなければ readFileStateFromResult が復元した
 * 全文を、部分表示やノートブックなら元の tool_result の内容を onPair に渡す。
 */
function walkReadFilePairs(
  history: readonly Message[],
  targetDir: string,
  onPair: (
    filePath: string,
    content: ToolResultBlockParam['content'],
    readState?: FileRestoreCandidate['readState'],
  ) => void,
): void {
  type ReadCall = {
    filePath: string;
    input: Record<string, unknown>;
    cwd?: string;
  };
  const calls = new Map<string, ReadCall>();
  const anonymousCalls: ReadCall[] = [];
  for (const msg of history) {
    if (!isMessage(msg)) continue;
    if (msg.type === 'assistant') {
      for (const block of assistantContentBlocks(msg)) {
        if (
          block.type !== 'tool_use' ||
          block.name !== READ_FILE_TOOL_NAME ||
          !isRecord(block.input)
        )
          continue;
        const filePath = extractReadFilePath(block.input, msg.cwd ?? targetDir);
        if (filePath) {
          const call = { filePath, input: block.input, cwd: msg.cwd };
          if (typeof block.id === 'string' && block.id)
            calls.set(block.id, call);
          else anonymousCalls.push(call);
        }
      }
    } else if (msg.type === 'user') {
      const results = userContentBlocks(msg).filter(
        (block) => block.type === 'tool_result',
      );
      for (const [index, block] of results.entries()) {
        const call = calls.get(block.tool_use_id) ?? anonymousCalls.shift();
        calls.delete(block.tool_use_id);
        if (!call || block.is_error) continue;
        const payload =
          results.length > 1 && Array.isArray(msg.toolUseResult)
            ? msg.toolUseResult[index]
            : msg.toolUseResult;
        const resultFile =
          isRecord(payload) && isRecord(payload['file'])
            ? payload['file']
            : undefined;
        const resultPath = resultFile?.['filePath'];
        const replacementPath = readOutputReplacementPath(
          msg,
          index,
          results.length,
        );
        const filePath =
          typeof replacementPath === 'string' || typeof resultPath === 'string'
            ? path.resolve(
                msg.cwd ?? call.cwd ?? targetDir,
                replacementPath ?? (resultPath as string),
              )
            : call.filePath;
        const state = readFileStateFromResult(
          call.input,
          payload,
          extractToolResultText(block.content),
          Date.parse(msg.timestamp),
          replacementPath !== undefined,
        );
        const readState = state
          ? {
              timestamp: state.timestamp,
              offset: state.offset,
              limit: state.limit,
              isPartialView: state.isPartialView,
              contentNotInModelContext: state.contentNotInModelContext,
            }
          : undefined;
        onPair(
          filePath,
          state &&
            !state.isPartialView &&
            !(isRecord(payload) && payload['type'] === 'notebook')
            ? state.content
            : block.content,
          readState,
        );
      }
    }
  }
}

// 【補足】圧縮後の履歴（要約＋保持された末尾）に既に含まれている、読み込み済みファイルのパス集合を作る。
// これらは再注入しなくてもモデルが内容を見られるので、復元候補から除外するのに使う。
function collectPreservedReadFilePaths(
  history: readonly Message[],
  targetDir: string,
): Set<string> {
  const restoredPaths = collectRestoredFilePaths(history, targetDir);
  walkReadFilePairs(history, targetDir, (filePath) => {
    restoredPaths.add(filePath);
  });
  return restoredPaths;
}

/**
 * Collect the most recent read file candidates from workingHistory that are
 * NOT in skippedPaths (i.e., not already present in the compressed tail).
 *
 * Returns up to POST_COMPACT_MAX_FILES_TO_RESTORE candidates, sorted by
 * most-recent occurrence (most recently read first).
 *
 * Called from QueryEngine.applyPostCompact after compression; input is the
 * pre-compression runtime Message[] (Anthropic-shaped).
 *
 * 日本語
 * workingHistory から、skippedPaths に含まれない（つまり圧縮後の末尾に既に存在しない）最近読み込まれたファイルの候補を集める。
 *
 * 最大 POST_COMPACT_MAX_FILES_TO_RESTORE 件の候補を、出現が新しい順（最近読んだものが先）に並べて返す。
 *
 * 圧縮後に QueryEngine.applyPostCompact から呼ばれる。入力は圧縮前の実行時 Message[]（Anthropic 形式）。
 * 【注意: 実装との差異】件数の上限定数は実際には POST_COMPACT_MAX_FILES（restore-generators.ts）。
 * また QueryEngine は現存せず、実際の呼び出し元はこのファイルの finalizePostCompact()。
 * ここで得た内容（履歴上のテキスト）は候補選びにだけ使われ、実際に注入する本文は readCurrentRestoreFiles で現在のディスクから読み直す。
 */
export function collectRecentReadFileCandidates(
  workingHistory: readonly Message[],
  targetDir: string,
  skippedPaths: ReadonlySet<string>,
): FileRestoreCandidate[] {
  const candidates: Array<{
    filePath: string;
    text: string;
    truncated: boolean;
    order: number;
    readState?: FileRestoreCandidate['readState'];
  }> = [];

  walkReadFilePairs(
    workingHistory,
    targetDir,
    (filePath, content, readState) => {
      if (skippedPaths.has(filePath)) return;
      candidates.push({
        filePath,
        ...truncateToTokenBudget(
          extractToolResultText(content),
          POST_COMPACT_MAX_TOKENS_PER_FILE,
        ),
        order: candidates.length,
        ...(readState ? { readState } : {}),
      });
    },
  );

  // Deduplicate by path (keep most recent occurrence)
  // パスで重複排除する（最も新しい出現を残す。Map.set は同じキーなら後勝ちで上書きされる）
  const deduped = new Map<string, (typeof candidates)[0]>();
  for (const candidate of candidates) {
    deduped.set(candidate.filePath, candidate);
  }

  return Array.from(deduped.values())
    .sort((a, b) => b.order - a.order)
    .slice(0, POST_COMPACT_MAX_FILES)
    .map(({ filePath, text: content, truncated, readState }) => ({
      filePath,
      content,
      truncated,
      ...(readState ? { readState } : {}),
    }));
}

/**
 * Helper: collect preserved file paths from the new (compressed) history tail.
 * Exported for use in QueryEngine's post-compact wiring.
 *
 * 日本語
 * ヘルパー: 新しい（圧縮後の）履歴の末尾から、保持済みのファイルパスを集める。
 * QueryEngine の圧縮後処理の配線で使うためにエクスポートしている。
 * 【補足】現在は finalizePostCompact() 内で使われている（QueryEngine は現存しない）。
 */
export function collectPreservedReadFilePathsFromHistory(
  newHistory: readonly Message[],
  targetDir: string,
): Set<string> {
  return collectPreservedReadFilePaths(newHistory, targetDir);
}

export interface FinalizePostCompactArgs {
  /**
   * The history BEFORE compression ran — used to scan for recent Read tool
   * uses that should be re-injected after compaction.
   *
   * 日本語
   * 圧縮を実行する「前」の履歴 — 圧縮後に再注入すべき最近の Read ツール使用を探すのに使う。
   */
  workingHistory: readonly Message[];
  /**
   * The history AFTER compression — summary (+ optional pending tool_use tail).
   * Used to detect which files are already preserved in the tail.
   *
   * 日本語
   * 圧縮「後」の履歴 — 要約（＋任意で保留中の tool_use の末尾）。どのファイルが既に末尾に保持されているかの検出に使う。
   */
  newHistory: readonly Message[];
  /** Working directory — for resolving relative Read paths. （作業ディレクトリ — Read の相対パスを解決するのに使う。） */
  targetDir: string;
  /** Runtime attachment context (mutated: delta-tracker resets). （実行時の添付コンテキスト。差分追跡のリセットにより変更される。） */
  ctx: AttachmentToolUseContext;
  /** External context snapshot (provides agentRegistry + mcpClientManager). （外部コンテキストのスナップショット。agentRegistry と mcpClientManager を提供する。） */
  externalContext?: AttachmentExternalContext;
  /** Config — for plan path + skill manager + plan-mode state. （設定 — プランのパス、skill マネージャー、plan モードの状態に使う。） */
  config: Config;
}

export interface FinalizePostCompactResult {
  /** AttachmentMessages the caller should append to messages[] + persist. （呼び出し側が messages[] に追加し永続化すべき添付メッセージ。） */
  attachmentMessages: AttachmentMessage[];
  /**
   * True when the last message in newHistory is an assistant message that ends
   * with a tool_use block.  In that case attachment injection must be deferred
   * (via ctx drain queues) so it doesn't break strict tool_use/tool_result
   * pairing expected by the model.
   *
   * 日本語
   * newHistory の最後のメッセージが tool_use ブロックで終わる assistant メッセージなら true。
   * その場合、モデルが期待する厳密な tool_use/tool_result のペアを壊さないよう、添付の注入は
   * （ctx の排出キュー経由で）後回しにしなければならない。
   */
  hasPendingToolTail: boolean;
}

/**
 * Build the post-compact attachment messages and reset delta-tracking state.
 *
 * Call this once per successful compaction. The caller is responsible for:
 *   (a) pushing `attachmentMessages` onto runtime history
 *
 * This function intentionally does not mutate the message list — the caller
 * owns that, and it differs between auto-compact (adapter already swapped)
 * and manual /compress (slash-command layer).
 *
 * 日本語
 * 圧縮後の添付メッセージを構築し、差分追跡の状態をリセットする。
 *
 * 圧縮が成功するたびに 1 回呼ぶこと。呼び出し側の責任:
 *   (a) `attachmentMessages` を実行時の履歴に追加する
 *
 * この関数は意図的にメッセージ一覧を変更しない — それは呼び出し側が所有しており、自動圧縮（アダプターが既に差し替え済み）と
 * 手動 /compress（スラッシュコマンド層）とで異なるため。
 * 【補足】処理の順序: 末尾の tool_use 検出 → ファイル読み込み状態の初期化と復元 → (prefix 保持時) 告知系の基準を再構築 →
 * 1. ファイル復元 → 2. プラン参照 → 3. 呼び出し済み skill → 3b. skill 一覧 → 4. plan モード →
 * 5. エージェント一覧／MCP 指示／遅延 MCP カタログの再告知 → 6. 次ターン用の基準値リセットと ToDo の退避。
 * ctx（AttachmentToolUseContext）は書き換えられる（副作用あり）。
 */
export async function finalizePostCompact(
  args: FinalizePostCompactArgs,
): Promise<FinalizePostCompactResult> {
  const {
    workingHistory,
    newHistory,
    targetDir,
    ctx,
    externalContext,
    config,
  } = args;

  // Detect whether the new history ends with an un-resolved tool_use tail.
  // When true, attachment injection must be deferred (can't insert messages
  // between tool_use and its pending tool_result).
  // 新しい履歴が未解決の tool_use で終わっているかを検出する。true なら添付の注入は後回しにしなければならない
  // （tool_use と、それに対する保留中の tool_result の間にメッセージを挿入できないため）。
  const lastMsg = newHistory[newHistory.length - 1];
  const hasPendingToolTail =
    lastMsg?.type === 'assistant' &&
    getContentBlocks(lastMsg).some(isToolUseBlock);

  // Clear the file-content LRU so that re-injected files aren't suppressed by
  // stale cache entries from the history we just discarded.
  // ファイル内容の LRU キャッシュをクリアし、捨てたばかりの履歴由来の古いキャッシュエントリによって
  // 再注入するファイルが抑制されないようにする。
  ctx.readFileState?.clear();
  restoreToolFileReadState(ctx.fileReadState, newHistory, targetDir);

  const attachmentMessages: AttachmentMessage[] = [];
  const preservesPrefix = newHistory.some(
    (m) => m.isCompactSummary && m.isCompactionPrefix,
  );
  if (preservesPrefix) {
    // Rebuild only announcement baselines, preserving unrelated scopes/queues.
    // 告知の基準値だけを再構築し、無関係なスコープ／キューは保持する。
    // 【補足】prefix（compaction-prefix.ts で保持したセッション告知）が残っている場合は、その添付から差分追跡の状態を復元する。
    // こうすると後続の手順で同じ一覧を重複して再告知しない。
    resetSkillListingState(ctx);
    resetAgentListingDeltaState(ctx);
    resetMcpInstructionsDeltaState(ctx);
    resetLazyMcpReminderState(ctx);
    for (const message of newHistory) {
      if (message.type === 'attachment') {
        restoreAttachment(message.attachment)?.restoreAttachmentContext(ctx);
      }
    }
  }

  // The first request after compaction carries the refreshed memory prefix.
  // Track later edits against the same file versions used by that prefix.
  // 圧縮後の最初のリクエストは、更新されたメモリのプレフィックスを運ぶ。
  // 以降の編集は、そのプレフィックスで使ったのと同じファイルのバージョンを基準に追跡する。
  seedStartupStaticMemoryFileReadState(ctx, config.getMemoryContextManager?.());

  // Cache plan file read — steps 2 (plan attachment) and 4 (plan_mode) both
  // need the same content; read once and reuse.
  // プランファイルの読み込みをキャッシュする — 手順 2（プラン添付）と手順 4（plan_mode）の両方が同じ内容を必要とするので、1 回読んで再利用する。
  const planPath = config.getApprovedPlanPath?.() ?? null;
  const planContent = planPath ? await readFileSafe(planPath) : null;

  // ── 1. File restoration ────────────────────────────────────────────────────
  // 1. ファイルの復元
  try {
    const preservedPaths = collectPreservedReadFilePathsFromHistory(
      newHistory,
      targetDir,
    );
    // These files have dedicated startup/memory/plan recovery paths. Filter
    // before selecting the five candidates; leave history source/order intact.
    // これらのファイルには起動時／メモリ／プラン専用の回復経路がある。5 件の候補を選ぶ前に除外し、
    // 履歴上の出所や順序はそのままにしておく。
    const memory =
      externalContext?.memoryContextManager ??
      config.getMemoryContextManager?.();
    const excludedPaths = [
      ...ctx.loadedNestedMemoryPaths,
      ...(memory?.getLoadedPaths() ?? []),
      ...(memory?.getRuleFileStates?.().map((file) => file.rulePath) ?? []),
      ...(memory
        ?.getAutoMemoryIndexFileStates?.()
        .map((file) => file.indexPath) ?? []),
      ...((
        externalContext?.sdkMemoryFileStates ??
        config.getSdkMemoryFileStates?.()
      )?.map((file) => file.filePath) ?? []),
      ...(planPath ? [planPath] : []),
    ];
    for (const filePath of excludedPaths)
      preservedPaths.add(path.resolve(targetDir, filePath));
    const candidates = collectRecentReadFileCandidates(
      workingHistory,
      targetDir,
      preservedPaths,
    );
    const files = selectFilesWithinBudget(
      await readCurrentRestoreFiles(candidates, ctx, config),
    );
    if (files.length > 0) {
      const attachment: PostCompactRestoredFilesAttachment =
        new PostCompactRestoredFilesAttachment({
          type: 'post_compact_restored_files',
          files,
        });
      attachmentMessages.push(createAttachmentMessage(attachment));
    }
  } catch (err) {
    runLogger.log('[finalizePostCompact] file restore error:', err);
  }

  // ── 2. Plan file reference ────────────────────────────────────────────────
  // 2. プランファイルの参照
  try {
    if (planPath) {
      const planAttachment = createPlanAttachmentIfNeeded(
        planPath,
        planContent ?? undefined,
      );
      if (planAttachment) {
        attachmentMessages.push(createAttachmentMessage(planAttachment));
      }
    }
  } catch (err) {
    runLogger.log('[finalizePostCompact] plan attachment error:', err);
  }

  // ── 3. Invoked skills ─────────────────────────────────────────────────────
  // 3. 呼び出し済みの skill（本文を再提示し、圧縮後も skill の指示に従い続けられるようにする）
  try {
    const skillManager = config.getSkillManager?.();
    if (skillManager) {
      // Main-session attachment contexts carry a session ID, while main skill
      // invocations share the "main" cache key.
      // メインセッションの添付コンテキストはセッション ID を持つが、メインの skill 呼び出しは "main" というキャッシュキーを共有する。
      const agentId = ctx.isMainAgent === false ? ctx.agentId : 'main';
      const activeSkills = skillManager.getActiveSkillsWithTimestamp(agentId);
      const invoked: InvokedSkillRecord[] = activeSkills.map(
        ({ skill, invokedAt }) => ({
          name: skill.name,
          path: skill.location,
          content:
            skillManager.getRenderedBody(skill.name, agentId) ?? skill.body ?? '',
          invokedAt,
        }),
      );
      const skillAttachment = createSkillAttachmentIfNeeded(
        invoked,
        newHistory,
        (name, content) => skillManager.setRenderedBody(name, content, agentId),
      );
      if (skillAttachment) {
        attachmentMessages.push(createAttachmentMessage(skillAttachment));
      }
    }
  } catch (err) {
    runLogger.log('[finalizePostCompact] skill attachment error:', err);
  }

  // ── 3b. Available skill listing ───────────────────────────────────────────
  // Separate failure domain from the invoked-skill body above: the listing is
  // what keeps the model aware of every skill, so it must survive an error
  // while collecting active skills.
  // 3b. 利用可能な skill の一覧
  // 上の呼び出し済み skill 本文とは失敗の範囲を分けている: 一覧はモデルがすべての skill を把握し続けるためのものなので、
  // アクティブな skill の収集中にエラーが起きても生き残らなければならない。
  try {
    const skillManager = config.getSkillManager?.();
    if (skillManager) {
      // The listing lived in the discarded prefix. Reset the delta state and
      // re-run the generator as an initial turn so uninterrupted execution and
      // resume rebuild the same model-visible context after compaction —
      // symmetric with the agent-listing / MCP paths in step 5.
      // 一覧は捨てられたプレフィックスの中にあった。差分状態をリセットし、生成器を「最初のターン」として再実行することで、
      // 中断のない実行でも resume でも、圧縮後に同じモデル可視のコンテキストを再構築する —
      // 手順 5 のエージェント一覧／MCP の経路と対称的な扱い。
      if (!preservesPrefix) resetSkillListingState(ctx);
      const skills = getModelVisibleSkillsForTools(
        config,
        (
          externalContext?.toolRegistry ?? config.getToolRegistry()
        ).hasToolEnabled(SKILL_TOOL_NAME)
          ? [SKILL_TOOL_NAME]
          : [],
        { isMainSession: ctx.isMainAgent !== false },
      );
      const skillListings = await getSkillListingAttachments(
        ctx,
        skills ?? [],
        true,
        await getSkillListingConfig(config, {
          model: externalContext?.effectiveModel,
        }),
      );
      for (const attachment of skillListings) {
        attachmentMessages.push(createAttachmentMessage(attachment));
      }
    }
  } catch (err) {
    runLogger.log('[finalizePostCompact] skill listing error:', err);
  }

  // ── 4. Plan mode state ────────────────────────────────────────────────────
  // When the session is currently in plan mode, re-inject the instructions
  // so the model keeps operating in plan mode after the summary replaces
  // prior reminders.
  // 4. plan モードの状態
  // セッションが現在 plan モードなら指示を再注入し、要約が以前のリマインダーを置き換えた後も
  // モデルが plan モードで動作し続けるようにする。
  try {
    if (config.isPlanMode?.()) {
      const availableAgentTypes = getAvailableAgentTypeNames(externalContext);
      const planMode: PlanModeAttachment = new PlanModeAttachment({
        type: 'plan_mode',
        reminderType: 'full',
        isActive: true,
        planFilePath: planPath ?? '',
        planExists: planContent !== null,
        ...(config.isAsyncUserInteractionEnabled() ? { asyncUserInteraction: true } : {}),
        ...(availableAgentTypes ? { availableAgentTypes } : {}),
      });
      attachmentMessages.push(createAttachmentMessage(planMode));
    }
  } catch (err) {
    runLogger.log('[finalizePostCompact] plan_mode attachment error:', err);
  }

  // ── 5. Reset + re-announce delta-tracked attachments ──────────────────────
  // The old history carried the previous agent-listing / MCP-instruction
  // announcements; after compaction those tokens are gone. Reset tracking
  // sets to empty, then call the generators — they diff against the (now
  // empty) sets and emit a full re-announcement.
  // 5. 差分追跡される添付をリセットして再告知する
  // 古い履歴には以前のエージェント一覧／MCP 指示の告知が含まれていたが、圧縮後はそのトークンが消えている。
  // 追跡用の集合を空にリセットしてから生成器を呼ぶ — 生成器は（今は空の）集合と差分を取り、全量を再告知する。
  try {
    if (!preservesPrefix) resetAgentListingDeltaState(ctx);
    for (const att of getAgentListingDeltaAttachments(ctx, externalContext)) {
      attachmentMessages.push(createAttachmentMessage(att));
    }
  } catch (err) {
    runLogger.log('[finalizePostCompact] agent listing delta error:', err);
  }
  try {
    if (!preservesPrefix) resetMcpInstructionsDeltaState(ctx);
    for (const att of getMcpInstructionsDeltaAttachments(
      ctx,
      externalContext,
    )) {
      attachmentMessages.push(createAttachmentMessage(att));
    }
  } catch (err) {
    runLogger.log('[finalizePostCompact] mcp instructions delta error:', err);
  }
  // The lazy MCP catalog that was announced lived in discarded history.
  // Forget it and re-emit the full catalog in the recovery bundle so the
  // continuation right after compaction can still see every server/tool.
  // 告知済みの遅延（lazy）MCP カタログは捨てられた履歴の中にあった。それを忘れ、回復用の添付一式の中で
  // カタログ全体を再送し、圧縮直後の続きでもすべてのサーバー／ツールが見えるようにする。
  try {
    if (!preservesPrefix) resetLazyMcpReminderState(ctx);
    for (const att of getLazyMcpReminderAttachments(ctx, externalContext)) {
      attachmentMessages.push(createAttachmentMessage(att));
    }
  } catch (err) {
    runLogger.log('[finalizePostCompact] lazy mcp reminder error:', err);
  }

  // ── 6. Reset discarded-history baselines for next-turn generators ─────────
  // These reminders and first-turn seeds lived in discarded history/state:
  // replay current baselines, including auto-memory MEMORY.md readFileState
  // seeds used for later edited_text_file detection.
  // 6. 次ターンの生成器のために、捨てられた履歴に依存する基準値をリセットする
  // これらのリマインダーや最初のターン用の初期値は、捨てられた履歴／状態の中にあった:
  // 現在の基準値を再生する（後で edited_text_file を検出するための、auto-memory の MEMORY.md の readFileState 初期値も含む）。
  ctx.isFirstTurnSeedDone = false;
  ctx.lastSubagentHash = undefined;
  // workingHistory is about to be discarded; save the last write_todos state so
  // getTodoReminderAttachments() can fall back to it after compression.
  // workingHistory はまもなく捨てられる。最後の write_todos の状態を保存し、
  // 圧縮後に getTodoReminderAttachments() がそれにフォールバックできるようにする。
  ctx.lastKnownTodos = extractTodosFromHistory(workingHistory);

  runLogger.log(
    `[finalizePostCompact] produced ${attachmentMessages.length} attachment(s); delta state reset.`,
  );

  return { attachmentMessages, hasPendingToolTail };
}

// ── Helpers ─────────────────────────────────────────────────────────────────
// ヘルパー

/** History still selects paths; only a successful current disk read supplies text. （どのパスを選ぶかは履歴で決めるが、本文を提供するのは現在のディスクからの読み込みに成功した場合だけ。） */
// 【補足】各候補を ReadFileTool で現在のディスクから読み直す（履歴上の古い内容ではなく最新の内容を注入するため）。
// - 読み取り権限で拒否されるパスはスキップ（パーミッション境界を越えない）
// - 大きすぎる／部分表示になるファイルは本文なしの参照（referenceOnly）として追加
// - テキストとノートブックのみ本文付きで追加し、それ以外の結果やエラーはスキップ
// AGENTS.md の「File recovery rereads current disk contents through Read with permissions and budgets」に対応する。
async function readCurrentRestoreFiles(
  candidates: readonly FileRestoreCandidate[],
  ctx: AttachmentToolUseContext,
  config: Config,
): Promise<FileRestoreCandidate[]> {
  const pathContext = pathPermissionContextOf(ctx);
  const files: FileRestoreCandidate[] = [];
  for (const { filePath } of candidates) {
    if (pathContext && isFileReadDenied(filePath, pathContext, ctx.cwd))
      continue;
    try {
      // Isolate tool baselines until the chosen attachments are actually
      // delivered. Rejected/over-budget reads must not grant Edit a baseline.
      // 選ばれた添付が実際に配信されるまで、ツールの基準値（読み込み済み状態）を隔離しておく。
      // 拒否された／予算超過の読み込みが Edit ツールに基準値を与えてはならない（だから一時的なキャッシュを使う）。
      const fileReadState = createToolFileStateCache();
      const invocation = new ReadFileTool(config).build({
        file_path: filePath,
      });
      const read = await invocation.executeWithContext!({
        signal: new AbortController().signal,
        fileReadState,
        agentId: ctx.agentId,
        invocationOrigin: 'internal',
        dedupUnchangedReads: false,
        fileReadingLimits: {
          maxTokens: POST_COMPACT_MAX_TOKENS_PER_FILE,
          wholeFile: true,
        },
      });
      const state = fileReadState.get(filePath);
      if (
        read.error?.type === ToolErrorType.FILE_TOO_LARGE ||
        state?.isPartialView
      ) {
        files.push(fileReference(filePath, ctx.cwd));
        continue;
      }
      if (
        read.error ||
        !isFileReadResult(read.toolUseResult) ||
        (read.toolUseResult.type !== 'text' &&
          read.toolUseResult.type !== 'notebook') ||
        !state
      )
        continue;
      const payload = read.toolUseResult;
      if (payload.type === 'notebook') {
        const content =
          payload.file.cells.length === 0
            ? []
            : partListUnionToContent(read.llmContent);
        files.push({
          filePath,
          displayPath: path.relative(ctx.cwd, filePath),
          content: JSON.stringify(payload.file.cells),
          formattedParts:
            typeof content === 'string'
              ? [{ type: 'text', text: content }]
              : [...content],
          readResult: payload,
          truncated: false,
          readState: {
            timestamp: state.timestamp,
            offset: state.offset,
            limit: state.limit,
            isPartialView: false,
            contentNotInModelContext: false,
          },
        });
        continue;
      }
      if (typeof read.llmContent !== 'string') continue;
      files.push({
        filePath,
        displayPath: path.relative(ctx.cwd, filePath),
        content: payload.file.content,
        formattedContent: read.llmContent,
        readResult: payload,
        truncated: false,
        readState: {
          timestamp: state.timestamp,
          offset: state.offset,
          limit: state.limit,
          isPartialView: payload.file.numLines < payload.file.totalLines,
          contentNotInModelContext: false,
        },
      });
    } catch (error) {
      runLogger.debug('[finalizePostCompact] skipped unreadable restore file', {
        filePath,
        error,
      });
    }
  }
  return files;
}

// 【補足】本文を含めずパスだけを伝える「参照のみ」の候補を作る（大きすぎるファイル用）。
function fileReference(filePath: string, cwd: string): FileRestoreCandidate {
  return {
    filePath,
    displayPath: path.relative(cwd, filePath),
    content: '',
    truncated: false,
    referenceOnly: true,
  };
}

// 【補足】ファイルを UTF-8 で読み、失敗（存在しない等）なら null を返す。
async function readFileSafe(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}
