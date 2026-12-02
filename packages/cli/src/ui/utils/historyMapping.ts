/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HistoryItem, HistoryItemUser } from '../types.js';
import type { Content } from '@google/genai';
import type { ApiUserPromptOptions } from '@qwen-code/qwen-code-core';
import { CompressionStatus } from '@qwen-code/qwen-code-core/core/turn.js';
import { findApiHistoryPromptIndex } from '@qwen-code/qwen-code-core/services/session-api-history.js';
import { getStartupContextLength } from '@qwen-code/qwen-code-core/core/environmentContext.js';
import { isApiUserPrompt } from '@qwen-code/qwen-code-core/services/api-user-prompt.js';
import { isSlashCommand } from './commandUtils.js';

// 【補足】このファイルの役割: UI の履歴（HistoryItem[]、画面に表示される項目）と、
// モデルに送る API 履歴（Content[]、@google/genai の形式）との対応付けを行う。
// 主に会話の巻き戻し（rewind: 過去のユーザー発言まで戻ってやり直す機能）で、
// 「API 履歴を何件残せばよいか」を求めるのに使う。
// 呼び出し元: packages/cli/src/ui/utils/session-rewind.ts（computeApiTruncationIndex / isRetainedUserTurn）、
// packages/cli/src/ui/opentui/ 以下（isRewindableUserTurn / isUserTextContent）など。

/**
 * The dormant OpenTUI mapper's binding of the user-prompt classifier. Deliberately
 * module-private: `isUserTextContent` below is the only door to this rule, and
 * the OpenTUI parity path reaches it by importing that function. Exporting the
 * options would let a caller compose `isApiUserPrompt(x, …)` directly and
 * re-create the per-surface twin this consolidation removes.
 *
 * 日本語
 * 休止中（dormant）の OpenTUI マッパー用に、ユーザープロンプト判定器へ渡す設定を固定したもの。
 * 意図的にモジュール内に閉じている: 下の `isUserTextContent` がこの規則への唯一の入口で、
 * OpenTUI の互換経路はその関数を import して到達する。この設定を export すると、呼び出し側が
 * `isApiUserPrompt(x, …)` を直接組み立てられるようになり、今回の統合で取り除いた
 * 「画面ごとの複製実装」を再び生んでしまう。
 */
const TUI_API_USER_PROMPT_OPTIONS: ApiUserPromptOptions = {
  excludeClearedMediaPlaceholders: true,
};

/**
 * Returns true when the history item represents a real user prompt that was
 * sent to the model, as opposed to a slash-command invocation (`/help`,
 * `/stats`, …) which is stored with `type: 'user'` in the UI but never
 * reaches the API history or `turnParentUuids`.
 *
 * Typed as a type predicate so callers can drop their `as HistoryItemUser`
 * casts — a regression that loosened either side of the narrowing would now
 * be caught by tsc instead of silently bypassing it.
 *
 * 日本語
 * 履歴アイテムが、モデルに実際に送られた本物のユーザープロンプトを表すなら true を返す。
 * 対照的に、スラッシュコマンドの呼び出し（`/help`、`/stats` など）は UI 上は `type: 'user'` で
 * 保存されるが、API 履歴や `turnParentUuids` には決して到達しない。
 *
 * 型述語（type predicate）として型付けしているので、呼び出し側は `as HistoryItemUser` の
 * キャストを外せる — 絞り込みのどちらかの側を緩めるような退行があれば、黙って素通りされずに
 * tsc（TypeScript コンパイラ）で検出される。
 * 【補足】戻り値型 `item is HistoryItem & HistoryItemUser` は、true のとき item を
 * 交差型（両方の型を満たす型）として扱わせる宣言。
 */
export function isRealUserTurn(
  item: HistoryItem,
): item is HistoryItem & HistoryItemUser {
  if (item.type !== 'user' || !item.text) return false;
  if (typeof item.sentToModel === 'boolean') return item.sentToModel;
  // Legacy resumed sessions do not have sentToModel, so this fallback is
  // intentionally coupled to isSlashCommand's current lexical classifier.
  // Changes to slash-command classification must account for old sessions that
  // still rely on this inference.
  //
  // 日本語
  // 旧形式で再開されたセッションには sentToModel が無いため、このフォールバックは意図的に
  // isSlashCommand の現在の字句的な判定に結び付けている。スラッシュコマンドの判定を変更する場合は、
  // いまだにこの推定に依存している古いセッションを考慮しなければならない。
  // 【補足】`?` で始まる入力もモデルには送られないので除外している（【推測】ショートカット一覧表示などの UI 操作用）。
  return !isSlashCommand(item.text) && !item.text.startsWith('?');
}

/**
 * Whether the turn carries the identity a conversation rewind resolves to.
 * A real user row without one (a turn injected by accepted speculation, a
 * persisted custom slash invocation) can never be associated with model or
 * recorded history, so the selector must not offer it — every pick would fail
 * closed.
 *
 * 日本語
 * そのターンが、会話の巻き戻しで解決先となる識別子（identity）を持っているか。
 * 識別子を持たない本物のユーザー行（投機実行（speculation）の採用で挿入されたターンや、
 * 永続化されたカスタムスラッシュコマンドの呼び出し）は、モデル履歴や記録済み履歴と決して
 * 対応付けられないので、選択画面に出してはならない — 選んでも必ず安全側に失敗（fail closed）する。
 * 【補足】識別子は promptId（優先）または rewindId。`??` は左辺が null/undefined のときだけ右辺を使う演算子。
 */
export function isRewindableUserTurn(item: HistoryItem): boolean {
  if (!isRealUserTurn(item)) return false;
  return Boolean(item.promptId ?? item.rewindId);
}

/**
 * Checks if a Content entry is a user-initiated text prompt
 * as opposed to a tool result (functionResponse).
 *
 * Kept for the dormant OpenTUI positional mapper. Live Ink rewind resolves
 * identities instead; content shape is not a turn identity.
 *
 * 日本語
 * Content の要素が、ツール結果（functionResponse）ではなくユーザーが入力したテキストプロンプトかを判定する。
 *
 * 休止中の OpenTUI の位置ベースのマッパー用に残している。現行の Ink の巻き戻しは代わりに識別子で
 * 解決する。コンテンツの形はターンの識別子にはならないため。
 */
export function isUserTextContent(content: Content): boolean {
  return isApiUserPrompt(content, TUI_API_USER_PROMPT_OPTIONS);
}

/**
 * Finds the last successful *summarizing* compression marker. Fast
 * (rule-based) compression markers are excluded: `/compress-fast` removes no
 * user prompts from the API history and inserts no summary prefix, so its
 * marker is not a truncation boundary — treating it as one collapses the
 * rewind anchor and silently drops the pre-marker history.
 *
 * 日本語
 * 最後に成功した「要約型」の圧縮マーカーを探す。高速（ルールベース）圧縮のマーカーは除外する:
 * `/compress-fast` は API 履歴からユーザープロンプトを削除せず、要約の前置きも挿入しないので、
 * そのマーカーは切り詰めの境界ではない — 境界として扱うと巻き戻しの基準点が潰れ、
 * マーカーより前の履歴が黙って失われてしまう。
 * 【補足】見つからなければ -1。findLastIndex は ES2023 の配列メソッド（末尾から探す）。
 */
function findLastSuccessfulCompressionIndex(history: HistoryItem[]): number {
  return history.findLastIndex(
    (item) =>
      item.type === 'compression' &&
      item.compression.compressionStatus === CompressionStatus.COMPRESSED &&
      item.compression.compressionKind !== 'fast',
  );
}

/**
 * Computes the number of API Content[] entries to keep when rewinding
 * to a specific user turn in the UI history.
 *
 * Identified turns require exactly one matching entry in the retained region
 * of each history; a missing or ambiguous identity returns -1. Legacy turns
 * require a shared source-record link rather than positional mapping.
 *
 * Note: In IDE mode, additional user Content entries may be injected for
 * IDE context. This function does not account for those and will produce
 * incorrect results. Rewind is therefore disabled in IDE mode (guarded
 * in openRewindSelector).
 *
 * 日本語
 * UI 履歴の特定のユーザーターンまで巻き戻す際に、API の Content[] を何件残すかを計算する。
 *
 * 識別子を持つターンは、各履歴の保持領域内にちょうど 1 件一致するエントリが必要で、
 * 識別子が無い・曖昧な場合は -1 を返す。旧形式のターンは、位置による対応付けではなく
 * 共有されたソースレコードへのリンクを必要とする。
 *
 * 注意: IDE モードでは、IDE のコンテキスト用に追加のユーザー Content が挿入されることがある。
 * この関数はそれを考慮しないため誤った結果になる。そのため IDE モードでは巻き戻しを無効にしている
 * （openRewindSelector でガード）。
 * 【補足】処理手順:
 * 1. 対象アイテムの位置を探す。最後の要約型圧縮より前（圧縮で要約済み）なら -1
 * 2. API 履歴の先頭にある起動時コンテキスト（環境情報等）の件数を数え、検索開始位置にする
 * 3. 対象の識別子（promptId ?? rewindId）が保持領域内で他のターンと重複していれば曖昧なので -1
 * 4. findApiHistoryPromptIndex() で API 履歴中の該当プロンプトの位置を求め、それを「残す件数」として返す
 * 【補足】旧形式のターン（promptId が無い）は rewindId（元レコードへのリンク。ui/types.ts の
 * HistoryItemUser を参照）で解決する。どちらも無いターンは、位置（何番目のユーザー発言か）での
 * 対応付けにはフォールバックせず一律 -1 になる。
 *
 * @param uiHistory The full UI history array（UI 履歴の配列全体）
 * @param targetUserItemId The ID of the user HistoryItem to rewind to（巻き戻し先となるユーザー HistoryItem の ID）
 * @param apiHistory The current API Content[] array（現在の API の Content[] 配列）
 * @returns The number of Content entries to keep, or -1 if the target turn
 *   could not be located, or its identity is missing or ambiguous.
 *   （残す Content の件数。対象ターンが見つからない、または識別子が無い/曖昧なら -1）
 */
export function computeApiTruncationIndex(
  uiHistory: HistoryItem[],
  targetUserItemId: number,
  apiHistory: Content[],
): number {
  const targetIndex = uiHistory.findIndex(
    (item) => item.id === targetUserItemId,
  );
  if (targetIndex === -1) return -1;

  const compressionIndex = findLastSuccessfulCompressionIndex(uiHistory);
  if (compressionIndex !== -1 && targetIndex <= compressionIndex) return -1;

  const retainedStart = compressionIndex === -1 ? 0 : compressionIndex + 1;

  const startIndex = getStartupContextLength(apiHistory, {
    includeCompressed: true,
  });

  const target = uiHistory[targetIndex]!;
  if (isRealUserTurn(target)) {
    const rewindId = target.promptId ?? target.rewindId;
    if (!rewindId) return -1;
    // Only the retained region is resolvable: a twin above the compression
    // boundary is already unmappable, and refusing the turn that *can* be
    // resolved uniquely would widen the refusal past the ambiguous pair.
    //
    // 日本語
    // 解決できるのは保持領域だけ: 圧縮境界より上にある同じ識別子のターンはもともと対応付け不能であり、
    // 一意に解決「できる」ターンまで拒否すると、曖昧な組を超えて拒否の範囲を広げてしまう。
    if (
      uiHistory.some(
        (item, index) =>
          index !== targetIndex &&
          index >= retainedStart &&
          isRealUserTurn(item) &&
          (item.promptId ?? item.rewindId) === rewindId,
      )
    ) {
      return -1;
    }
    return findApiHistoryPromptIndex(apiHistory, rewindId, startIndex);
  }
  return -1;
}

/**
 * Whether the target is retained, so a refusal means its model association
 * could not be resolved rather than that compression absorbed it.
 *
 * 日本語
 * 対象が保持領域にあるか。true なら、巻き戻しの拒否は「圧縮で吸収された」からではなく
 * 「モデル履歴との対応付けが解決できなかった」ことを意味する。
 * 【補足】session-rewind.ts で、computeApiTruncationIndex() が -1 のときにどちらのエラー文言を出すかの判定に使われる。
 */
export function isRetainedUserTurn(
  uiHistory: HistoryItem[],
  targetUserItemId: number,
): boolean {
  const targetIndex = uiHistory.findIndex(
    (item) => item.id === targetUserItemId,
  );
  if (targetIndex === -1) return false;
  const target = uiHistory[targetIndex]!;
  if (!isRealUserTurn(target)) return false;
  return targetIndex > findLastSuccessfulCompressionIndex(uiHistory);
}
