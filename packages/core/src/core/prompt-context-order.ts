/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part } from '@google/genai';
import {
  AUTO_MEMORY_SNAPSHOT_METADATA,
  isWrappedSystemReminderPart,
} from './environmentContext.js';
import { REATTACH_BOUNDARY_METADATA } from '../services/image-payload-references.js';
import { isUserPromptSubmitContextPartText } from '../utils/transcript-records.js';
import { isAsyncHookContextPartText } from '../hooks/async-hook-context.js';

// 【補足】このファイルの役割: LLM に送る直前の会話履歴（Content[]）について、各 user メッセージ内で
// ユーザー自身のテキストの「後ろ」に付け足された注入コンテキスト（system-reminder、フック出力、
// メモリカタログのスナップショット等）を、ユーザーテキストの「前」へ移動する。これにより、モデルが
// 最後に読むのがユーザーの指示になる。保存済み履歴は変えず、送信用のコピーだけを並べ替える。
// 主な呼び出し元: ./llm-chat.ts（メインリクエスト送信時）、services/chatCompressionService.ts
// （圧縮用サイドクエリでキャッシュ接頭辞を共有するため）。

/**
 * Whether `part` is context this code injected into a user turn rather than
 * the caller's own content: a per-turn reminder, a UserPromptSubmit/Mod block,
 * an async hook context block, or a marked memory catalog snapshot.
 *
 * Shape-based for the text envelopes, the same trust model
 * `isSystemReminderContent` uses. Classification spans the whole entry, which
 * is what lets a mid-entry reminder bound the moving run; only the contiguous
 * injected run after the caller's last own part is relocated, so a
 * caller-authored part shaped like either envelope that ends the entry is
 * treated as injected and moves ahead of the caller's text.
 *
 * 日本語
 * `part` が呼び出し側自身の内容ではなく、このコードが user ターンに注入したコンテキストかを判定する:
 * ターンごとのリマインダー、UserPromptSubmit/Mod ブロック、非同期フックのコンテキストブロック、
 * またはマーク付きのメモリカタログのスナップショット。
 *
 * テキストの包み（envelope）については形状ベースで判定し、`isSystemReminderContent` と同じ信頼モデルを
 * 採る。分類はエントリ全体に対して行われ、それによってエントリ途中のリマインダーが移動範囲の境界に
 * なれる。移動するのは呼び出し側の最後の自前パートより後ろの連続した注入範囲だけなので、どちらかの
 * 包みと同じ形をした呼び出し側作成のパートがエントリ末尾にあると、注入物として扱われ呼び出し側の
 * テキストより前へ移動する。
 */
function isInjectedPromptContext(part: Part): boolean {
  return (
    isWrappedSystemReminderPart(part) ||
    isUserPromptSubmitContextPartText(part.text ?? '') ||
    isAsyncHookContextPartText(part.text ?? '') ||
    part.partMetadata?.[AUTO_MEMORY_SNAPSHOT_METADATA] === true
  );
}

/**
 * Moves the injected context that trails a user entry's own text ahead of it,
 * so the user's instruction is the last thing the model reads.
 *
 * A fresh turn's entry is assembled from independent sources: per-turn
 * reminders ahead of the prompt, then hook/Mod context and the memory catalog
 * behind it. On a long multi-part instruction that sandwiches the real task in
 * the middle, and a model answered "no task received" while it sat there
 * (#16259). Leading reminders already precede the prompt, so only the
 * contiguous injected run AFTER the caller's last own part moves. Nothing else
 * is reordered: a reminder the caller placed between two of its own parts stays
 * there, keeping the caller's relative order intact.
 *
 * The trailing position is load-bearing for STORED history: the transcript
 * display projection and the resume receipt both read the hook block as the
 * final part. This therefore reorders only copies built for the wire, never
 * `history` itself.
 *
 * Every consumer that relies on cache-prefix identity with the main request
 * must apply it: the main request (all entries, not only the pending one) and
 * the compaction side-query's cache-sharing payload. A consumer that sends the
 * stored order re-prefills the whole history at full price.
 *
 * Two regions stay put. Leading `functionResponse` parts, because a
 * `tool_result` block must immediately follow the model's `tool_use`; and the
 * volatile tail from the first reattach marker onward, which is one contiguous
 * region (marker, then a label and an image per replayed image) that the
 * provider cache passes count as trailing blocks to place their breakpoint
 * before it (#11627).
 *
 * 日本語
 * user エントリ自身のテキストの後ろに続く注入コンテキストをその前へ移動し、ユーザーの指示がモデルの
 * 最後に読むものになるようにする。
 *
 * 新しいターンのエントリは独立した複数の出所から組み立てられる: プロンプトの前にターンごとのリマインダー、
 * 後ろにフック/Mod のコンテキストとメモリカタログ。複数パートからなる長い指示では本当のタスクが
 * 真ん中に挟まれてしまい、モデルが「タスクを受け取っていない」と答えた事例があった（#16259）。
 * 先頭のリマインダーはすでにプロンプトより前にあるので、移動するのは呼び出し側の最後の自前パートより
 * 「後ろ」の連続した注入範囲だけ。それ以外は並べ替えない。呼び出し側が自前パートの間に置いた
 * リマインダーはそこに留まり、呼び出し側の相対順序は保たれる。
 *
 * 末尾という位置は「保存された」履歴にとって重要である: トランスクリプト表示の投影と、再開（resume）
 * 時の受領記録の両方が、フックブロックを最後のパートとして読む。そのため、これは送信用（wire）に
 * 作ったコピーだけを並べ替え、`history` 自体は決して変えない。
 *
 * メインリクエストとのキャッシュ接頭辞の同一性に依存するすべての利用側がこれを適用しなければならない:
 * メインリクエスト（保留中のものだけでなく全エントリ）と、圧縮サイドクエリのキャッシュ共有ペイロード。
 * 保存順のまま送る利用側は、履歴全体を正規料金で再プリフィル（キャッシュ無しで再処理）することになる。
 *
 * 2 つの領域は動かさない。先頭の `functionResponse` パート（`tool_result` ブロックはモデルの `tool_use`
 * の直後に置かれなければならないため）と、最初の再添付マーカー以降の変動する末尾領域（マーカー、
 * 続いて再送する画像ごとにラベルと画像が並ぶ 1 つの連続領域）。後者は、プロバイダーのキャッシュ処理が
 * 末尾ブロックとして数え、その前にキャッシュのブレークポイントを置くためのものである（#11627）。
 */
export function movePromptContextAheadOfUserText(
  contents: Content[],
): Content[] {
  // Every user entry takes the same shape, not only the pending one. The next
  // request re-sends earlier entries from history, so a position-dependent
  // shape would cut the shared prefix and re-bill the injected blocks uncached.
  // （保留中のものだけでなく、すべての user エントリを同じ形にする。次のリクエストは過去のエントリを
  // 履歴から再送するので、位置によって形が変わると共有接頭辞が途切れ、注入ブロックがキャッシュ無しで
  // 再課金されてしまう）
  return contents.map(movePromptContextAheadInEntry);
}

// 【補足】1 エントリ分の並べ替え。例: parts = [reminderA, userText1, userText2, hookB, memoryC, reattach...]
// なら [reminderA, hookB, memoryC, userText1, userText2, reattach...] になる。
// 手順: (1) 再添付マーカー位置 volatileStart までを移動可能範囲とする、(2) 先頭以外に functionResponse が
// あれば何もしない、(3) 最後の自前パート lastOwnIndex と、そこから遡った連続自前範囲の先頭 firstOwnIndex を
// 求める、(4) [前半, 後ろの注入範囲, 自前範囲, 変動末尾] の順に組み直す。変更不要なら元の content を返す。
function movePromptContextAheadInEntry(content: Content): Content {
  const parts = content.parts;
  if (content.role !== 'user' || !parts || parts.length < 2) return content;
  const volatileStart = parts.findIndex(
    (part) => part.partMetadata?.[REATTACH_BOUNDARY_METADATA] === true,
  );
  const movableEnd = volatileStart === -1 ? parts.length : volatileStart;
  const isOwnPart = (part: Part) =>
    !part.functionResponse && !isInjectedPromptContext(part);
  // Only a LEADING tool-result run is positional. A functionResponse later in
  // the entry belongs to the caller's own ordering, so leave such an entry
  // alone rather than hoist the tool result to the front.
  // （位置に意味があるのは「先頭の」ツール結果の連なりだけ。エントリの途中にある functionResponse は
  // 呼び出し側自身の順序に属するので、ツール結果を先頭へ持ち上げたりせず、そのエントリには触れない）
  const leadingEnd = parts.findIndex((part) => !part.functionResponse);
  if (
    leadingEnd !== -1 &&
    parts.slice(leadingEnd, movableEnd).some((part) => part.functionResponse)
  ) {
    return content;
  }
  const lastOwnIndex = parts.findLastIndex(
    (part, index) => index < movableEnd && isOwnPart(part),
  );
  if (lastOwnIndex === -1 || lastOwnIndex === movableEnd - 1) return content;
  // Walk back over the contiguous own run only. A reminder the caller placed
  // between two of its own parts bounds the run, so it keeps its position.
  // （連続した自前パートの範囲だけを遡る。呼び出し側が自前パートの間に置いたリマインダーが範囲の境界に
  // なるので、そのリマインダーは位置を保つ）
  let firstOwnIndex = lastOwnIndex;
  while (firstOwnIndex > 0 && isOwnPart(parts[firstOwnIndex - 1]!)) {
    firstOwnIndex--;
  }
  return {
    ...content,
    parts: [
      ...parts.slice(0, firstOwnIndex),
      ...parts.slice(lastOwnIndex + 1, movableEnd),
      ...parts.slice(firstOwnIndex, lastOwnIndex + 1),
      ...parts.slice(movableEnd),
    ],
  };
}
