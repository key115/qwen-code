/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Message, MessageBlock } from './message-types.js';
import type { ToolResultBlockParam } from '../protocol/transcript/message.js';
import {
  isToolResultBlock,
  buildToolUseIdToNameMap,
  getContentBlocks,
  withContent,
} from './message-types.js';
import {
  formatTruncatedToolOutput,
  saveTruncatedToolOutput,
} from '../utils/fileUtils.js';
import type { CompressionStageContext } from './types.js';
import type {
  TextBlockParam,
  ImageBlockParam,
} from '../protocol/transcript/message.js';
import { runLogger } from '../utils/runLogger.js';

// 【補足】このファイルの役割: 圧縮パイプラインの前段で、会話履歴中のツール結果（tool_result ブロック）に
// 「ユーザーメッセージ 1 件あたりの文字数予算」を適用する。予算を超えた場合、大きいツール結果から順に
// 全文をディスクへ保存し、履歴上は短いプレビュー（保存先パス付きのプレースホルダー）に置き換える。
// 呼び出し元: compression-v2/pipeline.ts の CompressionPipeline.compress()（自動圧縮ステージの前に毎回実行）。
// 重要な設計: 一度下した判断（置き換えた/置き換えなかった）を state に永続化し、以降のラウンドでも同じ結果を
// 再現する。過去のメッセージ内容が変わるとプロンプトキャッシュ（prompt cache＝プロバイダー側で同一プレフィックスの
// 計算結果を再利用する仕組み）が効かなくなるため、判断を安定させることが最優先になっている。

/**
 * Maximum aggregate size in characters for tool_result blocks within a SINGLE
 * user message (one turn's batch of parallel tool results). When a message's
 * blocks together exceed this, the largest fresh blocks are persisted to disk
 * and replaced with previews until under budget.
 *
 * Messages are evaluated independently — a 150K result in one turn and a 150K
 * result in the next are both untouched.
 *
 * This prevents N parallel tools from each producing large output and
 * collectively blowing up one turn's user message.
 *
 * 日本語
 * 「1 件の」ユーザーメッセージ（1 ターン分の並列ツール結果のまとまり）に含まれる tool_result ブロックの
 * 合計文字数の上限。メッセージ内のブロック合計がこれを超えると、新規（fresh）ブロックのうち大きいものから
 * ディスクへ保存してプレビューに置き換え、予算内に収まるまで続ける。
 *
 * メッセージは個別に評価される。あるターンの 150K の結果と、次のターンの 150K の結果はどちらも変更されない。
 *
 * これにより、N 個の並列ツールがそれぞれ大きな出力を返し、合わせて 1 ターンのユーザーメッセージが
 * 肥大化するのを防ぐ。
 */
const PER_MESSAGE_TOOL_RESULT_BUDGET_CHARS = 200_000;

// 【補足】予算判定の対象となる 1 つのツール結果ブロックの情報。
interface ToolResponseCandidate {
  // 【補足】メッセージ内でのブロック位置（置き換え時のキー）。
  blockIndex: number;
  toolResult: ToolResultBlockParam;
  // 【補足】ツール結果のテキスト部分を連結した元の内容（画像は含まない）。
  originalText: string;
  /** Character size used for budget accounting. （予算計算に使う文字数） */
  size: number;
  /**
   * Candidate partition state:
   * - 'mustReapply': previously truncated, cached replacement must be re-applied
   * - 'frozen': previously seen but NOT truncated, locked to protect prompt cache
   * - 'fresh': never seen, eligible for new budget decisions
   *
   * 日本語
   * 候補の分類状態:
   * - 'mustReapply': 以前に切り詰め済み。キャッシュ済みの置き換え内容を再適用しなければならない
   * - 'frozen': 以前に評価済みだが切り詰めていない。プロンプトキャッシュを守るため固定（以後も切り詰めない）
   * - 'fresh': 未評価。新たな予算判断の対象
   */
  state: 'mustReapply' | 'frozen' | 'fresh';
  /** Cached replacement text (only set for mustReapply). （キャッシュ済みの置き換えテキスト。mustReapply のときだけ設定） */
  cachedReplacement?: string;
}

// 【補足】tool_result ブロックを、内容だけ output に差し替えた新しいオブジェクトとして複製する（元は変更しない）。
// content が文字列ならそのまま差し替え、配列（テキスト＋画像）なら replaceTextParts でテキスト部分を置き換える。
function cloneToolResultBlock(
  block: ToolResultBlockParam,
  output: string,
): ToolResultBlockParam {
  const content =
    typeof block.content === 'string'
      ? output
      : replaceTextParts(block.content, output);
  return {
    type: 'tool_result',
    tool_use_id: block.tool_use_id,
    content,
    is_error: block.is_error,
  };
}

// 【補足】配列形式の content のうち、最初のテキスト部分を replacement に置き換え、2 つ目以降のテキスト部分は削除する。
// 画像部分はそのまま残す。テキスト部分が 1 つも無ければ先頭に replacement を追加する。
// 例: [text A, image, text B] → [text(replacement), image]
function replaceTextParts(
  content: ReadonlyArray<TextBlockParam | ImageBlockParam>,
  replacement: string,
): Array<TextBlockParam | ImageBlockParam> {
  const result: Array<TextBlockParam | ImageBlockParam> = [];
  let insertedReplacement = false;

  for (const part of content) {
    if (part.type === 'text') {
      if (!insertedReplacement) {
        result.push({ ...part, text: replacement });
        insertedReplacement = true;
      }
      continue;
    }
    result.push(part);
  }

  if (!insertedReplacement) {
    result.unshift({ type: 'text', text: replacement });
  }
  return result;
}

// 【補足】ツール結果の内容をテキストとして取り出す。配列ならテキスト部分だけを改行で連結する。
// `Extract<typeof part, { type: 'text' }>` は、ユニオン型から type が 'text' のメンバーだけを取り出す型ユーティリティで、
// filter の型ガードと組み合わせて以降の part.text を安全に参照できるようにしている。
function stringifyToolResultContent(
  content: ToolResultBlockParam['content'],
): string {
  if (typeof content === 'string') {
    return content;
  }

  const texts = content
    .filter(
      (part): part is Extract<typeof part, { type: 'text' }> =>
        part.type === 'text',
    )
    .map((part) => part.text);

  return texts.join('\n');
}

/**
 * Collect tool_result candidates from a single user message's content blocks,
 * partitioning each into one of three states based on prior decisions:
 *
 * - **mustReapply**: ID found in `replacementDecisions` → previously truncated,
 *   must re-apply the cached replacement for prompt cache stability.
 * - **frozen**: ID found in `seenFunctionResponseIds` but NOT in
 *   `replacementDecisions` → previously evaluated and kept, locked to protect
 *   prompt cache prefix.
 * - **fresh**: ID not seen before → eligible for new budget evaluation.
 *
 * 日本語
 * 1 件のユーザーメッセージのコンテンツブロックから tool_result の候補を集め、過去の判断に基づいて
 * 各候補を 3 つの状態のいずれかに分類する:
 *
 * - **mustReapply**: ID が `replacementDecisions` にある → 以前に切り詰め済み。プロンプトキャッシュの安定のため、
 *   キャッシュ済みの置き換えを再適用しなければならない。
 * - **frozen**: ID が `seenFunctionResponseIds` にあるが `replacementDecisions` には無い → 以前に評価して
 *   そのまま残したもの。プロンプトキャッシュのプレフィックスを守るため固定する。
 * - **fresh**: 未見の ID → 新たな予算評価の対象。
 * 【補足】flatMap で「対象外は空配列、対象は要素 1 つの配列」を返し、フィルタと変換を 1 回で行っている。
 */
function collectToolResponseCandidates(
  blocks: readonly MessageBlock[],
  context: CompressionStageContext,
  seenIds: Set<string>,
): ToolResponseCandidate[] {
  return blocks.flatMap((block, blockIndex) => {
    if (!isToolResultBlock(block)) {
      return [];
    }

    const toolResult = block;
    const id = toolResult.tool_use_id;
    const cachedReplacement = id
      ? context.state.replacementDecisions[id]
      : undefined;

    let state: ToolResponseCandidate['state'];
    if (cachedReplacement !== undefined) {
      state = 'mustReapply';
    } else if (id && seenIds.has(id)) {
      state = 'frozen';
    } else {
      state = 'fresh';
    }

    const originalText = stringifyToolResultContent(toolResult.content);
    // For mustReapply, size reflects the replacement (already committed).
    // For frozen/fresh, size reflects the original content.
    //
    // 日本語
    // mustReapply の場合、size は（既に確定した）置き換え後の内容の長さ。
    // frozen/fresh の場合、size は元の内容の長さ。
    const size = cachedReplacement?.length ?? originalText.length;

    return [
      {
        blockIndex,
        toolResult,
        originalText,
        size,
        state,
        cachedReplacement,
      },
    ];
  });
}

/**
 * Pick the largest fresh results to replace until the model-visible total
 * (frozen + remaining fresh) is at or under budget, or fresh is exhausted.
 *
 * mustReapply candidates are excluded from the budget — their truncation is
 * already committed and their (small) replacement size won't push fresh
 * results over budget.
 *
 * If frozen results alone exceed budget we accept the overage to preserve
 * cache stability; full compaction remains responsible for context pressure.
 *
 * 日本語
 * モデルから見える合計（frozen ＋ 残りの fresh）が予算以下になるか、fresh を使い切るまで、
 * 最も大きい fresh の結果から順に置き換え対象として選ぶ。
 *
 * mustReapply の候補は予算計算から除外する。切り詰めは既に確定しており、その（小さな）置き換え後サイズが
 * fresh の結果を予算超過させることはないため。
 *
 * frozen の結果だけで予算を超える場合は、キャッシュの安定性を優先して超過を受け入れる。
 * コンテキストの逼迫（context pressure）への対処は、全体圧縮（full compaction）の責務とする。
 * 【補足】戻り値は選ばれた候補の blockIndex の集合。サイズが同じ場合は tool_use_id（無ければ blockIndex）の
 * 文字列順で並べ、毎回同じ候補が選ばれる（決定的な）結果にしている。
 */
function selectFreshToReplace(
  fresh: readonly ToolResponseCandidate[],
  frozenSize: number,
  limit: number,
): Set<number> {
  const selected = new Set<number>();
  let remaining = frozenSize + fresh.reduce((sum, c) => sum + c.size, 0);

  if (remaining <= limit) {
    return selected;
  }

  const sorted = [...fresh].sort((a, b) => {
    if (b.size !== a.size) {
      return b.size - a.size;
    }
    const aKey = a.toolResult.tool_use_id ?? String(a.blockIndex);
    const bKey = b.toolResult.tool_use_id ?? String(b.blockIndex);
    return aKey.localeCompare(bKey);
  });

  for (const candidate of sorted) {
    if (remaining <= limit) {
      break;
    }
    selected.add(candidate.blockIndex);
    remaining -= candidate.size;
  }

  return selected;
}

/**
 * Apply replacements to a message's content blocks and push the result.
 * Returns true if any replacement was applied.
 *
 * 日本語
 * メッセージのコンテンツブロックに置き換えを適用し、結果を nextHistory に追加する。
 * 何らかの置き換えを適用した場合は true を返す。
 * 【補足】置き換えが無ければ元のメッセージオブジェクトをそのまま追加する（不要な複製を避ける）。
 */
function applyReplacements(
  message: Message,
  replacementMap: Map<number, string>,
  nextHistory: Message[],
): boolean {
  if (replacementMap.size === 0) {
    nextHistory.push(message);
    return false;
  }
  const blocks = getContentBlocks(message);
  nextHistory.push(
    withContent(
      message,
      blocks.map((block, idx) => {
        const replacement = replacementMap.get(idx);
        if (replacement !== undefined && isToolResultBlock(block)) {
          return cloneToolResultBlock(block, replacement);
        }
        return block;
      }),
    ),
  );
  return true;
}

/**
 * Mark candidate IDs as seen in both the local set and persisted state.
 *
 * 日本語
 * 候補の ID を、ローカルの集合と永続化される状態の両方で「評価済み」として記録する。
 * 【補足】excludeIds に含まれる ID（今回置き換え対象に選ばれ、まだディスク保存が終わっていないもの）は記録しない。
 */
function markSeen(
  candidates: readonly ToolResponseCandidate[],
  seenIds: Set<string>,
  state: CompressionStageContext['state'],
  excludeIds?: Set<string>,
): void {
  for (const c of candidates) {
    const id = c.toolResult.tool_use_id;
    if (id && !seenIds.has(id) && (!excludeIds || !excludeIds.has(id))) {
      seenIds.add(id);
      state.seenFunctionResponseIds.push(id);
    }
  }
}

/**
 * Enforces a per-message character budget on tool_result blocks in the
 * conversation history.
 *
 * Each user message is evaluated independently against
 * `PER_MESSAGE_TOOL_RESULT_BUDGET_CHARS`. This prevents N parallel tool calls
 * from collectively producing an oversized message while allowing different
 * turns to each use the full budget.
 *
 * Uses a three-state model to protect prompt cache stability:
 * - **mustReapply**: previously truncated → re-apply cached replacement
 * - **frozen**: previously seen but kept → locked, won't be truncated later
 * - **fresh**: new this round → eligible for budget evaluation
 *
 * Replacement decisions are persisted in `state.replacementDecisions` and seen
 * IDs tracked in `state.seenFunctionResponseIds` so that decisions are stable
 * across compression rounds.
 *
 * 日本語
 * 会話履歴中の tool_result ブロックに、メッセージ単位の文字数予算を適用する。
 *
 * 各ユーザーメッセージは `PER_MESSAGE_TOOL_RESULT_BUDGET_CHARS` に対して個別に評価される。
 * これにより、N 個の並列ツール呼び出しが合わせて巨大なメッセージを作るのを防ぎつつ、
 * 異なるターンがそれぞれ予算全体を使えるようにする。
 *
 * プロンプトキャッシュの安定性を守るため、3 状態モデルを使う:
 * - **mustReapply**: 以前に切り詰め済み → キャッシュ済みの置き換えを再適用
 * - **frozen**: 以前に評価済みで残したもの → 固定。後から切り詰めない
 * - **fresh**: 今回初めて見るもの → 予算評価の対象
 *
 * 置き換えの判断は `state.replacementDecisions` に、評価済み ID は `state.seenFunctionResponseIds` に
 * 永続化され、圧縮ラウンドをまたいでも判断が変わらないようにする。
 * 【補足】処理の流れ（ユーザーメッセージごと）:
 * 1. 候補を集めて 3 状態に分類する
 * 2. mustReapply はディスク I/O なしでキャッシュ済みの置き換えを再適用する
 * 3. fresh があれば予算を評価して置き換え対象を選び、選ばれなかった候補は即座に評価済みにする
 * 4. 選ばれた候補の全文を Promise.all で並行してディスクに保存し、プレースホルダーを作る
 * 5. 保存に成功したものだけ、評価済み ID と置き換え判断をまとめて記録する
 * どのメッセージも変わらなければ元の history をそのまま返す（参照が同じなら呼び出し側は変更なしと判断できる）。
 */
export async function applyToolResultBudget(
  history: readonly Message[],
  context: CompressionStageContext,
): Promise<readonly Message[]> {
  const seenIds = new Set(context.state.seenFunctionResponseIds);
  const toolNameMap = buildToolUseIdToNameMap(history);
  let changed = false;
  const nextHistory: Message[] = [];

  for (const message of history) {
    if (message.type !== 'user' || getContentBlocks(message).length === 0) {
      nextHistory.push(message);
      continue;
    }

    const candidates = collectToolResponseCandidates(
      getContentBlocks(message),
      context,
      seenIds,
    );

    if (candidates.length === 0) {
      nextHistory.push(message);
      continue;
    }

    const mustReapply = candidates.filter((c) => c.state === 'mustReapply');
    const frozen = candidates.filter((c) => c.state === 'frozen');
    const fresh = candidates.filter((c) => c.state === 'fresh');

    // Re-apply cached replacements (zero I/O).
    // キャッシュ済みの置き換えを再適用する（I/O なし）。
    // 【補足】既に置き換え済みの内容と同じなら何もしない。`!` は非 null アサーション（undefined でないと開発者が保証）。
    const replacementMap = new Map<number, string>();
    for (const c of mustReapply) {
      if (c.cachedReplacement !== c.originalText) {
        replacementMap.set(c.blockIndex, c.cachedReplacement!);
      }
    }

    // No fresh candidates → old message, just re-apply and move on.
    // fresh の候補が無い → 古いメッセージなので、再適用だけして次へ進む。
    if (fresh.length === 0) {
      markSeen(candidates, seenIds, context.state);
      if (applyReplacements(message, replacementMap, nextHistory)) {
        changed = true;
      }
      continue;
    }

    // Fresh candidates exist → evaluate per-message budget.
    // fresh の候補がある → メッセージ単位の予算を評価する。
    const frozenSize = frozen.reduce((sum, c) => sum + c.size, 0);
    const selectedBlockIndexes = selectFreshToReplace(
      fresh,
      frozenSize,
      PER_MESSAGE_TOOL_RESULT_BUDGET_CHARS,
    );

    // Mark non-selected candidates as seen NOW (synchronously).
    // Selected candidates are marked seen AFTER persist, alongside
    // replacementDecisions — keeps the pair atomic so no concurrent reader
    // sees an ID in seenIds without its replacement.
    //
    // 日本語
    // 選ばれなかった候補は「今」（同期的に）評価済みにする。
    // 選ばれた候補は、保存（persist）の後で replacementDecisions と一緒に評価済みにする。
    // 両者の記録を不可分（atomic）に保ち、並行して読む側が「seenIds にはあるのに置き換えが無い」ID を
    // 見ないようにするため（そう見えると frozen と誤判定され、二度と切り詰められなくなる）。
    const selectedFresh = fresh.filter((c) =>
      selectedBlockIndexes.has(c.blockIndex),
    );
    const selectedIds = new Set(
      selectedFresh.map((c) => c.toolResult.tool_use_id),
    );
    markSeen(candidates, seenIds, context.state, selectedIds);

    const outputThreshold =
      selectedFresh.length === 0
        ? 0
        : context.input.config.getTruncateToolOutputThreshold(
            context.input.modelResolution.model,
            context.input.modelResolution.config.context?.contextWindow,
          );
    // 【補足】上の outputThreshold は、プレースホルダーに含めるプレビューの長さ（しきい値）。モデルと
    // コンテキストウィンドウに応じて Config から取得し、置き換え対象が無ければ取得自体を省く。
    // Persist selected candidates concurrently.
    // 選ばれた候補を並行して保存する。
    // 【補足】保存先はプロジェクトの一時ディレクトリ配下（セッションスコープ ID ごと）。保存に失敗した候補は
    // undefined を返し、元の結果のまま残す（例外で圧縮全体を止めない）。
    const persistResults = await Promise.all(
      selectedFresh.map(async (c) => {
        const toolName =
          toolNameMap.get(c.toolResult.tool_use_id) ?? 'unknown_tool';
        let outputFile: string;
        try {
          ({ outputFile } = await saveTruncatedToolOutput(
            c.originalText,
            toolName,
            c.toolResult.tool_use_id ??
              context.input.config.getNextCompressionTruncationId(),
            context.input.config.storage.getProjectTempDir(),
            context.input.sessionScopeId,
          ));
        } catch (error) {
          runLogger.warn(
            `[ToolResultBudget] Unable to persist output for ${toolName}; preserving the original result.`,
            error,
          );
          return undefined;
        }
        const placeholder = formatTruncatedToolOutput(
          c.originalText,
          outputFile,
          outputThreshold,
        );
        return { candidate: c, placeholder };
      }),
    );

    // Post-await: atomically mark seen + record replacement decisions.
    // await の後: 評価済みの記録と置き換え判断の記録をまとめて行う。
    for (const persisted of persistResults) {
      // Failed saves remain unchanged and eligible for retry. Never freeze a
      // replacement decision until the full content has actually been saved.
      // 保存に失敗したものは変更せず、次回再試行の対象として残す。全文が実際に保存されるまでは、
      // 置き換え判断を確定させてはならない。
      if (!persisted) continue;
      const { candidate, placeholder } = persisted;
      const id = candidate.toolResult.tool_use_id;
      if (id) {
        seenIds.add(id);
        context.state.seenFunctionResponseIds.push(id);
        context.state.replacementDecisions[id] = placeholder;
      }
      replacementMap.set(candidate.blockIndex, placeholder);
    }

    if (applyReplacements(message, replacementMap, nextHistory)) {
      changed = true;
    }
  }

  return changed ? nextHistory : history;
}
