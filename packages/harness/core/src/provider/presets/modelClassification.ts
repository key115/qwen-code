/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Catalog ids that are generation/service models rather than chat models.
 * `/models` returns no capability metadata, so classification stays heuristic
 * and only covers well-known families; curated preset ids are trusted as-is.
 *
 * 日本語
 * チャットモデルではなく、生成系／サービス系（画像・動画・音声・埋め込み等）のモデルであるカタログ ID を判別する。
 * `/models` は能力メタデータを返さないので分類は経験則（heuristic）に頼るしかなく、よく知られたモデル系統だけを対象にする。
 * 人手で選定されたプリセットの ID はそのまま信頼する。
 *
 * 【補足】このファイルの役割: modelDiscovery.ts で取得したモデル一覧から、チャットに使えないモデルを
 * ウィザードの候補から除外するための判定関数 isGenerationModelId() を提供する。
 * 正規表現は ID の区切り文字（/ _ . -）か先頭・末尾で囲まれた単語として一致させ、
 * 例えば `wan2.1-t2v-plus` や `text-embedding-v3` は生成系と判定される。`/i` は大文字小文字を無視する指定。
 */
const GENERATION_FAMILIES =
  /(?:^|[/_.-])(?:dall-e|gpt-image|imagen|flux|sdxl|stable-diffusion|midjourney|cogview|cogvideo|seedream|seedance|kolors|sora|veo|kling|hailuo|pika|runway|cosyvoice|sambert|paraformer|sensevoice|whisper|gummy|image-01|video-01)(?:$|[/_.-])/i;

const GENERATION_TASK_SUFFIX =
  /(?:^|[/_.-])(?:image|video|audio|voice|realtime|tts|asr|ocr|speech|transcribe|embedding|embeddings|rerank|moderation)(?:$|[/_.-])/i;

const VIDEO_TASK_CODE = /(?:^|[/_.-])(?:t2v|i2v|t2i|i2i)(?:$|[/_.-])/i;

// 【補足】ID が既知の生成系の系統名・タスク名・動画タスクコード（t2v 等）のいずれかを含めば true。
export function isGenerationModelId(id: string): boolean {
  const normalized = id.trim();
  if (!normalized) return false;
  return (
    GENERATION_FAMILIES.test(normalized) ||
    GENERATION_TASK_SUFFIX.test(normalized) ||
    VIDEO_TASK_CODE.test(normalized)
  );
}
