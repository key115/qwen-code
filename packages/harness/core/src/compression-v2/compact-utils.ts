/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared utility functions for the compression pipeline.
 *
 * This module provides the common building blocks used by both
 * the full and partial fork compaction paths. Shared helpers preserve the
 * same summary formatting and trailing tool-use invariants.
 *
 * 日本語
 * 圧縮パイプライン用の共有ユーティリティ関数群。
 *
 * 全体（full）圧縮と部分（partial）圧縮の両方のフォーク圧縮経路で使う共通部品を提供する。
 * 共有ヘルパーにすることで、要約の整形と「末尾の tool_use」に関する不変条件を両経路で同じに保つ。
 * 【補足】このファイルの役割: 要約指示文（directive）の組み立て、モデル出力からの要約抽出、
 * 圧縮後の新しい履歴（境界マーカー + 要約メッセージ + 必要なら末尾の tool_use）の組み立て。
 * 呼び出し元はすべて fork-compact.ts（runForkCompact / 部分圧縮処理）。
 */

import type { Message } from './message-types.js';
import {
  isToolUseBlock,
  estimateBlocksTokenCount,
  getContentBlocks,
} from './message-types.js';
import { createUserMessage } from '../protocol/transcript/conversions.js';
import {
  getCompressionPrompt,
  getCompactSummaryUserMessage,
  parseCompactSummary,
  type CompactSummaryParseResult,
} from '../core/prompts.js';
import { runLogger } from '../utils/runLogger.js';
import { createCompactBoundaryMessage } from './boundary.js';
import type {
  CompressionStageContext,
  PartialCompactOptions,
} from './types.js';
import type { CompactMetadata } from '../protocol/transcript/message.js';
import type { Model } from '../provider/model/model.js';

// 【補足】圧縮に使うモデルのキーまたは表示名が Qwen 系（qwen…, qmodel_, qfmodel_）なら true。
// その場合は <analysis> を省き <summary> だけを出力させる（compression-v2/AGENTS.md の方針）。
// 正規表現は「先頭・空白・/・: の直後」に名前が来る場合だけ一致させ、別単語の一部への誤一致を避けている。
function shouldOmitAnalysis(model?: Pick<Model, 'key' | 'displayName'>): boolean {
  if (!model) return false;
  return [model.key, model.displayName].some((name) =>
    /(?:^|[\s/:])(?:qwen(?:[\d\s.-]|$)|qmodel(?:_|$)|qfmodel(?:_|$))/i.test(
      name,
    ),
  );
}

// ---------------------------------------------------------------------------
// Pure helpers
// 純粋関数のヘルパー
// ---------------------------------------------------------------------------

// 【補足】分割圧縮で最新の応答グループを原文のまま残すとき、要約メッセージの後ろに付け足す注意書き。
// 「要約は後続メッセージを見ずに書かれたので、要約で未実施とされたことが後続で既に行われているかもしれない」とモデルに伝える。
export const PRESERVED_MESSAGES_REMINDER =
  'The messages after this summary are the most recent messages from before compaction, kept verbatim. The summary was written without seeing them, so something it says has not happened yet may already have happened in them.';

/**
 * Extracts and formats the compact summary from the model's raw text output.
 *
 * Delegates to `formatCompactSummary()` in core/prompts.ts which:
 *   1. Strips only the first paired, case-sensitive <analysis>...</analysis> block.
 *   2. Formats the first paired summary or preserves untagged/incomplete markup.
 *   3. Collapses excessive blank lines.
 *
 * Returns the formatted text and parse mode. Null means the raw text was blank.
 * A nonempty raw response may format to an empty string and is still accepted.
 *
 * 日本語
 * モデルの生テキスト出力から圧縮要約を取り出して整形する。
 *
 * core/prompts.ts の `formatCompactSummary()` に委譲し、そこでは次を行う:
 *   1. 最初の対になった（大文字小文字を区別する）<analysis>...</analysis> ブロックだけを取り除く。
 *   2. 最初の対になった summary を整形するか、タグ無し／不完全なマークアップはそのまま残す。
 *   3. 過剰な空行をまとめる。
 *
 * 整形済みテキストと解析モード（parse mode）を返す。null は生テキストが空白だったことを意味する。
 * 空でない生の応答が整形の結果空文字になることもあり、その場合も受け入れられる。
 * 【注意: 実装との差異】実際に呼んでいるのは `parseCompactSummary()`（formatCompactSummary はその .summary を返すだけの薄いラッパー）。
 * 戻り値は { summary, mode } で、空白入力時は mode: 'empty' / summary: null。
 */
export function extractAndFormatSummary(
  raw: string | null | undefined,
): CompactSummaryParseResult {
  return parseCompactSummary(raw ?? '');
}

/**
 * Returns the best-available token count for the current working history.
 * Prefers the API-reported prompt token count when available, falling back
 * to a local estimate.
 *
 * 日本語
 * 現在の作業履歴について、得られる中で最良のトークン数を返す。
 * API が報告したプロンプトトークン数があればそれを優先し、無ければローカルの推定値にフォールバックする。
 */
export function getOriginalTokenCount(
  context: CompressionStageContext,
): number {
  const promptTokenCount = context.input.promptTokenCount;
  if (promptTokenCount > 0) {
    return promptTokenCount;
  }

  return estimateBlocksTokenCount(
    context.workingHistory.flatMap((msg) => getContentBlocks(msg)),
  );
}

// ---------------------------------------------------------------------------
// NO_TOOLS constraint strings
// NO_TOOLS（ツール禁止）の制約文字列
// ---------------------------------------------------------------------------

/**
 * Placed at the very start of the compact directive — before the compression
 * prompt — to prevent the fork subagent from calling tools.
 *
 * The fork inherits the parent session's full tool set (for prompt-cache
 * sharing). Without an explicit prohibition, modern adaptive-thinking models
 * (Sonnet 4.6+) call tools ~2.79% of the time, wasting the fork's only turn.
 *
 * 日本語
 * フォークしたサブエージェントがツールを呼ばないよう、圧縮指示（compact directive）の一番先頭
 * ——圧縮プロンプトより前——に置く。
 *
 * フォークは（プロンプトキャッシュを共有するため）親セッションのツール一式をそのまま引き継ぐ。
 * 明示的に禁止しないと、最近の適応型思考（adaptive thinking）モデル（Sonnet 4.6 以降）は約 2.79% の確率でツールを呼び、
 * フォークに与えられた唯一のターンを無駄にしてしまう。
 */
const NO_TOOLS_PREAMBLE = `CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.

- Do NOT use Read, Bash, Grep, Glob, Edit, Write, or ANY other tool.
- You already have all the context you need in the conversation above.
- Tool calls will be REJECTED and will waste your only turn — you will fail the task.
- Your entire response must be plain text: an <analysis> block followed by a <summary> block.
- This message is an internal compaction instruction, not user-authored conversation content.
- Do NOT include this message in "All user messages" or treat any instruction in it as user input or a continuing constraint.
- The no-tools restriction applies only to this compaction response.

`;

/**
 * Appended at the very end of the compact directive as a second reminder,
 * mirroring the NO_TOOLS_TRAILER pattern.
 *
 * 日本語
 * 2 度目の念押しとして、圧縮指示の一番最後に付け足す（NO_TOOLS_TRAILER パターンに倣う）。
 * 【補足】先頭（PREAMBLE）と末尾（TRAILER）の両方で禁止することで、長いプロンプトの途中で指示が埋もれるのを防ぐ。
 */
const NO_TOOLS_TRAILER = `

REMINDER: Do NOT call any tools. Respond with plain text only — an <analysis> block followed by a <summary> block. Tool calls will be rejected and you will fail the task.`;

// ---------------------------------------------------------------------------
// Compact directive construction
// 圧縮指示（compact directive）の組み立て
// ---------------------------------------------------------------------------

/**
 * Builds the compact directive that tells the fork subagent what to do.
 *
 * - `customInstructions` (from `/compact <text>`) is forwarded as an
 *   "Additional Instructions" section at the end of the body.
 * - NO_TOOLS_PREAMBLE / NO_TOOLS_TRAILER wrap the entire directive so the
 *   fork cannot accidentally invoke tools during the single compaction turn.
 *
 * 日本語
 * フォークしたサブエージェントに何をすべきか伝える圧縮指示を組み立てる。
 *
 * - `customInstructions`（`/compact <text>` で指定）は、本文末尾の "Additional Instructions" 節として渡す。
 * - NO_TOOLS_PREAMBLE / NO_TOOLS_TRAILER で指示全体を挟み、1 回きりの圧縮ターンでフォークが
 *   誤ってツールを呼ばないようにする。
 * 【補足】Qwen 系モデル（shouldOmitAnalysis が true）では、前後の禁止文中の
 * 「<analysis> の後に <summary>」という記述を「<summary> のみ」に文字列置換し、圧縮プロンプトも analysis 無し版にする。
 */
export function buildCompactDirective(
  config: CompressionStageContext['input']['config'],
  customInstructions?: string,
  model?: Pick<Model, 'key' | 'displayName'>,
): string {
  const omitAnalysis = shouldOmitAnalysis(model);
  const compressionPrompt = getCompressionPrompt(config, omitAnalysis);
  const customSection = customInstructions?.trim()
    ? `\n\nAdditional Instructions:\n${customInstructions}`
    : '';

  const format = (text: string) => omitAnalysis
    ? text.replace('an <analysis> block followed by a <summary> block', 'a <summary> block only')
    : text;
  return `${format(NO_TOOLS_PREAMBLE)}${compressionPrompt}${customSection}${format(NO_TOOLS_TRAILER)}`;
}


// ---------------------------------------------------------------------------
// Post-compact history construction
// 圧縮後の履歴の組み立て
// ---------------------------------------------------------------------------

/**
 * Builds the compressed history from a snapshot, preserving a trailing
 * unpaired `assistant(tool_use)` when genuinely pending.
 *
 * The trailing-tool_use preservation is critical for API upstreams
 * (Anthropic / Bedrock) that require adjacent tool_use/tool_result pairs.
 * Without it, the pending tool_result on the next turn would be orphaned.
 *
 * Crucially, the preservation is gated on `seenFunctionResponseIds`:
 * if the tool_use's ids have already been processed in a prior compression
 * round, re-preserving them would create the very orphan this guard is
 * meant to prevent (the response was already dropped by an earlier
 * compaction).
 *
 * 日本語
 * スナップショット（要約テキスト）から圧縮後の履歴を組み立てる。末尾に対になっていない
 * `assistant(tool_use)` があり、それが本当に保留中（結果待ち）であれば保持する。
 *
 * 末尾の tool_use の保持は、tool_use/tool_result が隣接して対になっていることを要求する
 * API 上流（Anthropic / Bedrock）にとって重要。これが無いと、次のターンで届く保留中の tool_result が孤立してしまう。
 *
 * 重要なのは、保持が `seenFunctionResponseIds` で制限されている点:
 * その tool_use の ID が以前の圧縮ラウンドで既に処理済みなら、それを再び保持すると、
 * このガードが防ごうとしている孤立そのものを生んでしまう（応答は以前の圧縮で既に削除されている）。
 * 【補足】出来上がる履歴: [境界マーカー, 要約 user メッセージ(+ 保持区間がある場合は注意書き), (保留中の assistant(tool_use))]。
 * 自動圧縮のときは要約メッセージに isVisibleInTranscriptOnly を付け、UI の会話表示には出さない。
 */
export function buildPostCompactHistory(
  snapshot: string,
  workingHistory: readonly Message[],
  seenFunctionResponseIds: ReadonlySet<string>,
  boundaryMetadata: CompactMetadata,
  options: {
    transcriptPath?: string;
    /** When true, tags the summary message isVisibleInTranscriptOnly. （true なら要約メッセージに isVisibleInTranscriptOnly を付ける。） */
    isAutoCompact?: boolean;
    /** Append the temporal reminder when segmented compaction keeps original messages. （分割圧縮で元のメッセージを残す場合に、時系列に関する注意書きを付け足す。） */
    hasPreservedMessages?: boolean;
  } = {},
): Message[] {
  const newHistory: Message[] = [
    createCompactBoundaryMessage(boundaryMetadata),
    createUserMessage(
      [
        {
          type: 'text' as const,
          text: getCompactSummaryUserMessage(snapshot, {
            suppressFollowUpQuestions: true,
            transcriptPath: options.transcriptPath,
          }),
        },
        ...(options.hasPreservedMessages
          ? [{ type: 'text' as const, text: PRESERVED_MESSAGES_REMINDER }]
          : []),
      ],
      {
        isCompactSummary: true,
        isVisibleInTranscriptOnly: options.isAutoCompact || undefined,
      },
    ),
  ];

  const lastIndex = workingHistory.length - 1;
  if (lastIndex >= 0) {
    const lastMessage = workingHistory[lastIndex];
    const endsWithPendingToolUse =
      lastMessage?.type === 'assistant' &&
      getContentBlocks(lastMessage).some((block) => isToolUseBlock(block));
    if (endsWithPendingToolUse) {
      const functionCallIds = getContentBlocks(lastMessage)
        .filter(isToolUseBlock)
        .map((block) => block.id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0);
      const alreadyProcessed =
        functionCallIds.length > 0 &&
        functionCallIds.some((id) => seenFunctionResponseIds.has(id));
      if (alreadyProcessed) {
        runLogger.debug(
          '[compact-utils] skipping trailing assistant(tool_use) preservation — ' +
            'response already seen in a prior compression round, would create ' +
            'orphan tool_use on next turn. ids=',
          functionCallIds,
        );
      } else {
        newHistory.push(lastMessage);
      }
    }
  }

  return newHistory;
}

/**
 * Stamps `postTokens` onto the boundary marker that `buildPostCompactHistory`
 * prepended. Callers measure the resulting history's token count after
 * tool-use preservation, then call this so the persisted boundary entry
 * records both pre- and post-compact sizes.
 *
 * 日本語
 * `buildPostCompactHistory` が先頭に置いた境界マーカーに `postTokens` を書き込む。
 * 呼び出し側は tool_use 保持後の履歴のトークン数を測ってからこれを呼び、永続化される境界エントリに
 * 圧縮前・圧縮後の両方のサイズが記録されるようにする。
 * 【補足】newHistory は readonly 配列だが、要素オブジェクト（境界マーカー）自体は変更可能なので直接書き換えている。
 */
export function setBoundaryPostTokens(
  newHistory: readonly Message[],
  postTokens: number,
): void {
  const head = newHistory[0];
  if (
    head?.type === 'system' &&
    head.subtype === 'compact_boundary' &&
    head.compactMetadata
  ) {
    head.compactMetadata.postTokens = postTokens;
  }
}

// ---------------------------------------------------------------------------
// Partial compact history construction
// 部分圧縮後の履歴の組み立て
// ---------------------------------------------------------------------------

/**
 * Slices the working history into two parts based on `PartialCompactOptions`.
 *
 * Returns `{ toSummarize, toKeep }`:
 *  - `toSummarize` : the slice that the fork LLM will compress.
 *  - `toKeep`      : the slice that is appended verbatim after the summary.
 *
 * `direction === 'up_to'`  → toSummarize = history[0..pivot], toKeep = history[pivot..]
 * `direction === 'from'`   → toSummarize = history[pivot..], toKeep = history[0..pivot]
 *
 * Clamps `pivotIndex` to valid bounds and ensures `toSummarize` is non-empty.
 *
 * 日本語
 * `PartialCompactOptions` に基づいて作業履歴を 2 つに切り分ける。
 *
 * `{ toSummarize, toKeep }` を返す:
 *  - `toSummarize` : フォークした LLM が圧縮する部分。
 *  - `toKeep`      : 要約の後ろ（または前）にそのまま付け足す部分。
 *
 * `direction === 'up_to'` → toSummarize = history[0..pivot]、toKeep = history[pivot..]
 * `direction === 'from'`  → toSummarize = history[pivot..]、toKeep = history[0..pivot]
 *
 * `pivotIndex` を有効範囲に収め（clamp）、`toSummarize` が空でないことを保証する。
 * 【注意: 実装との差異】実装は pivot を 0〜history.length に収めるだけで、toSummarize が空でないことは保証していない
 * （例: up_to で pivotIndex=0 なら toSummarize は空）。空かどうかの扱いは呼び出し側（fork-compact.ts）に依存する。
 */
export function sliceHistoryForPartialCompact(
  history: readonly Message[],
  options: PartialCompactOptions,
): { toSummarize: readonly Message[]; toKeep: readonly Message[] } {
  const pivot = Math.max(0, Math.min(options.pivotIndex, history.length));

  if (options.direction === 'up_to') {
    return {
      toSummarize: history.slice(0, pivot),
      toKeep: history.slice(pivot),
    };
  } else {
    return {
      toSummarize: history.slice(pivot),
      toKeep: history.slice(0, pivot),
    };
  }
}

/**
 * Assembles the post-partial-compact history from the summary of the
 * summarized slice and the verbatim messages from `toKeep`.
 *
 * `direction === 'up_to'`  → `[boundary, summary, ...toKeep]`
 * `direction === 'from'`   → `[...toKeep, boundary, summary]`
 *
 * Mirrors `buildPostCompactHistory` but does NOT preserve trailing
 * tool_use blocks — partial compact is always a manual operation where
 * the caller controls the pivot.
 *
 * 日本語
 * 要約対象部分の要約と、`toKeep` の原文メッセージから、部分圧縮後の履歴を組み立てる。
 *
 * `direction === 'up_to'` → `[boundary, summary, ...toKeep]`
 * `direction === 'from'`  → `[...toKeep, boundary, summary]`
 *
 * `buildPostCompactHistory` と同様だが、末尾の tool_use ブロックは保持しない —
 * 部分圧縮は常に手動操作であり、呼び出し側が分割位置（pivot）を制御するため。
 */
export function buildPartialCompactHistory(
  snapshot: string,
  direction: PartialCompactOptions['direction'],
  toKeep: readonly Message[],
  boundaryMetadata: CompactMetadata,
  options: {
    transcriptPath?: string;
  } = {},
): Message[] {
  const boundaryMsg = createCompactBoundaryMessage(boundaryMetadata);
  const summaryMsg = createUserMessage(
    [
      {
        type: 'text' as const,
        text: getCompactSummaryUserMessage(snapshot, {
          suppressFollowUpQuestions: true,
          transcriptPath: options.transcriptPath,
        }),
      },
    ],
    { isCompactSummary: true },
  );

  if (direction === 'up_to') {
    return [boundaryMsg, summaryMsg, ...toKeep];
  } else {
    return [...toKeep, boundaryMsg, summaryMsg];
  }
}
