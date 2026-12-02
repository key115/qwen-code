/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OpenAI 形式に変換済みのメッセージ配列に含まれる画像パート
// （`image_url`）の総数に上限を設け、超過分を古いものから文字列プレースホルダーに置き換える。
// 長い動画解析（omni モデルでのキーフレーム抽出の繰り返し）で履歴に画像が溜まり、
// API が「画像が多すぎる」として 400 を返すのを防ぐのが目的。
// 呼び出し元: ./converter.ts の Gemini→OpenAI メッセージ変換の最終段（evictOldestImagesBeyondCap(messages)）。

import type OpenAI from 'openai';

/**
 * Cap on the number of image parts in a single assembled request.
 *
 * Omni keyframes are delivered as `image_url` parts that persist in the
 * conversation history and are re-sent on every turn. Across a long
 * look-closer trajectory (many extract-keyframes / clip → read cycles) the
 * running count climbs until the backing API rejects the WHOLE request —
 * DashScope's qwen-omni caps at 256 images ("Too many images. The maximum
 * allowed is 256"), a hard 400 that no retry recovers. We keep a margin below
 * that limit so a request that also carries a few non-keyframe images (a
 * user-attached picture, a video's own frames) still lands under the ceiling.
 *
 * 日本語
 * 1 回の組み立て済みリクエストに含まれる画像パート数の上限。
 *
 * Omni のキーフレームは `image_url` パートとして渡され、会話履歴に残って毎ターン再送される。
 * 長い「もっと近くで見る」軌跡（キーフレーム抽出 / クリップ → 読み取り のサイクルの繰り返し）の
 * 間に累計数が増え続け、最終的に裏側の API がリクエスト「全体」を拒否する —
 * DashScope の qwen-omni は上限 256 枚（"Too many images. The maximum allowed is 256"）で、
 * これはリトライでは回復しない確定的な 400 エラーである。キーフレーム以外の画像（ユーザーが
 * 添付した画像や動画自体のフレーム）を少し含むリクエストでも上限を下回るよう、余裕を持たせている。
 */
export const DEFAULT_MAX_REQUEST_IMAGES = 250;

/** Text left in place of an evicted image, so the message keeps a part and
 * the model learns why an earlier frame is gone rather than silently losing
 * it.
 * （日本語訳: 追い出した画像の代わりに残すテキスト。これによりメッセージはパートを保持し続け、
 * モデルは以前のフレームが黙って消えたのではなく、なぜ消えたのかを知ることができる。）
 * 【補足】文字列は中国語で「単一リクエストの画像数を抑えるため古いキーフレームを除外した。
 * その画面を見直すには再度フレーム抽出またはクリップを行うこと」という意味。 */
const EVICTED_IMAGE_PLACEHOLDER =
  '[已淘汰较早的关键帧以控制单次请求的图片数量；如需重看该画面请重新抽帧或切片]';

// 【補足】OpenAI SDK の Chat Completions メッセージ型の別名（type エイリアス）。
type Message = OpenAI.Chat.ChatCompletionMessageParam;

// 【補足】パートが `{ type: 'image_url', ... }` 形式かを判定する。引数が unknown なので
// typeof / null チェックで安全に絞り込んでからプロパティを読む。
function isImagePart(part: unknown): boolean {
  return (
    typeof part === 'object' &&
    part !== null &&
    (part as { type?: unknown }).type === 'image_url'
  );
}

/**
 * Keep only the newest `cap` image parts across the whole request, replacing
 * each older one with a short text placeholder in place. History is
 * chronological (earliest message first), so "oldest" = earliest array
 * position; the current turn's freshly-delivered frames are always retained.
 *
 * Counts `image_url` parts only. `video_url` parts are left untouched: a clip
 * delivered as native video is the high-value payload the model asked for, and
 * the observed 256 crashes come from accumulated keyframe images, not videos.
 *
 * Mutates `messages` in place and returns the number of images evicted.
 *
 * 日本語
 * リクエスト全体で最新 `cap` 個の画像パートだけを残し、それより古いものはその場で短い
 * テキストプレースホルダーに置き換える。履歴は時系列順（最も古いメッセージが先頭）なので
 * 「最も古い」＝配列の最も前の位置。現在のターンで新たに渡されたフレームは常に保持される。
 *
 * 数えるのは `image_url` パートのみ。`video_url` パートには手を付けない: ネイティブ動画として
 * 渡されたクリップはモデルが要求した価値の高いペイロードであり、観測された 256 枚上限での
 * クラッシュは動画ではなく累積したキーフレーム画像が原因だから。
 *
 * `messages` をその場で変更（破壊的変更）し、追い出した画像の数を返す。
 * 【補足】処理手順: (1) 全メッセージの画像パート数を数える → (2) cap 以下なら何もしない →
 * (3) 超過数 toEvict を求め、先頭（古い順）から image_url パートをプレースホルダーに置換する。
 * cap が負数なら無効扱いで何もしない。
 */
export function evictOldestImagesBeyondCap(
  messages: Message[],
  cap: number = DEFAULT_MAX_REQUEST_IMAGES,
): number {
  if (cap < 0) return 0;
  let total = 0;
  for (const message of messages) {
    if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (isImagePart(part)) total++;
      }
    }
  }
  if (total <= cap) return 0;

  let toEvict = total - cap;
  let evicted = 0;
  for (const message of messages) {
    if (toEvict === 0) break;
    if (!Array.isArray(message.content)) continue;
    const content = message.content as unknown as Array<
      Record<string, unknown>
    >;
    for (let i = 0; i < content.length && toEvict > 0; i++) {
      if (isImagePart(content[i])) {
        content[i] = { type: 'text', text: EVICTED_IMAGE_PLACEHOLDER };
        toEvict--;
        evicted++;
      }
    }
  }
  return evicted;
}
