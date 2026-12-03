/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ImagePrepare フックイベントの入出力型と、画像ブロックを
// 「モデルへ送る前・会話履歴へ保存する前」にフックへ渡して差し替える処理をまとめる。
// 代表的な用途は、base64 で埋め込まれた大きな画像をフック（プラグイン等）が外部ストレージへ
// アップロードし、URL 参照に置き換えること（履歴やリクエストの肥大化を防ぐ）。
// 主な呼び出し元: input/processor.ts、input/image-pipeline.ts、
// tool-executor/streaming/streaming-tool-executor.ts、attachments/generators/file-generators.ts。
// 実際のフック発火は hookSystem.ts → hookEventHandler.ts の fireImagePrepareEvent() が行い、
// フックの戻り値は validatePreparedImages() で検証される。

import type { Config } from '../config/config.js';
import type { Model } from '../provider/model/model.js';
import type {
  ModelInputContentBlock,
  ModelImageBlock,
} from '../provider/modelStreamRequest.js';

// 【補足】Pick<Model, 'source' | 'key'> は Model 型から 2 つのプロパティだけを抜き出した型（TypeScript のユーティリティ型）。
/** Only ownership is exposed: a full Model may contain BYOK credentials. （フックには所有者情報だけを公開する。Model 全体には BYOK（ユーザー持ち込み）の API キー等の資格情報が含まれ得るため） */
export interface ImagePrepareInput {
  images: readonly ModelImageBlock[];
  imageModel: Pick<Model, 'source' | 'key'>;
  // 【補足】'keep' = 失敗時は元の画像のまま続行、'throw' = 失敗時は例外を投げる（hookEventHandler.ts 参照）。
  /** Queued input degrades a failed image to text instead of persisting it. （キューに積まれた入力では、失敗した画像を保存せずテキストに格下げする） */
  failureMode?: 'keep' | 'throw';
}

// 【補足】Omit<A, 'imageModel'> は A から imageModel を除いた型。呼び出し側はモデル本体ではなく modelKey だけを渡す。
/** Host request; model metadata is resolved before dispatching the event. （ホスト側からの要求。モデルのメタデータはイベント発火前に modelKey から解決される） */
export interface ImagePrepareRequest extends Omit<ImagePrepareInput, 'imageModel'> {
  modelKey?: string;
}

// 【補足】prepareImageBlocks() に渡す実行コンテキスト。config が無い（=フックシステムが無い）場合は何もしない。
export interface ImagePreparationContext {
  config?: Config;
  modelKey?: string;
  signal?: AbortSignal;
  failureMode?: 'keep' | 'throw';
}

// 【補足】処理の流れ:
// 1. 中断済みなら即例外。ブロック中の画像だけを抽出し、無ければ元のコピーを返す。
// 2. フックシステムが無ければ何もしない（コピーを返す）。
// 3. ImagePrepare イベントを発火して画像を差し替えてもらう。
// 4. 戻り値が同一配列（=変更なし）ならコピーを返し、そうでなければ画像ブロックの位置だけを
//    順番どおりに置き換える（テキストブロックなどはそのまま）。
// ジェネリクス <T extends ModelInputContentBlock> により、呼び出し元の具体的なブロック型を保ったまま返せる。
/** Called at the old upload boundaries, before messages are persisted. （従来アップロードしていた境界で、メッセージを保存する前に呼ばれる） */
export async function prepareImageBlocks<T extends ModelInputContentBlock>(
  blocks: readonly T[],
  context: ImagePreparationContext = {},
): Promise<T[]> {
  context.signal?.throwIfAborted();
  const images = blocks.filter(
    (block): block is T & ModelImageBlock => block.type === 'image',
  );
  if (!images.length) return [...blocks];
  const hooks = context.config?.getHookSystem();
  if (!hooks) return [...blocks];
  const prepared = await hooks.fireImagePrepareEvent(
    { images, modelKey: context.modelKey, failureMode: context.failureMode },
    context.signal,
  );
  context.signal?.throwIfAborted();
  if (prepared === images) return [...blocks];
  let index = 0;
  return blocks.map((block) =>
    block.type === 'image' ? (prepared[index++] as T) : block,
  );
}

// 【補足】フックが返した画像配列が安全かを検証する（hookEventHandler.ts の fireImagePrepareEvent() から呼ばれる）。
// 許可されるのは、各画像について次のどちらかだけ:
//   - 元と全く同じ（URL が同じ、または base64 のデータと MIME 種別が同じ）
//   - base64 画像を http(s) の URL に置き換えた（=アップロード済み）
// 件数・順序が変わる、画像以外のブロックになる、別画像にすり替える等は例外にする。
// これが無いと、フックが会話中の画像を任意の内容に差し替えられてしまう。
export function validatePreparedImages(
  value: unknown,
  original: readonly ModelImageBlock[],
): ModelImageBlock[] {
  if (!Array.isArray(value) || value.length !== original.length) {
    throw new Error('ImagePrepare must preserve image count and order');
  }
  for (let index = 0; index < value.length; index++) {
    const block = value[index];
    const source = block?.source;
    const previous = original[index].source;
    const unchanged =
      (previous.type === 'url' &&
        source?.type === 'url' &&
        source.url === previous.url) ||
      (previous.type === 'base64' &&
        source?.type === 'base64' &&
        source.data === previous.data &&
        source.mediaType === previous.mediaType);
    let uploaded = false;
    if (
      previous.type === 'base64' &&
      source?.type === 'url' &&
      typeof source.url === 'string'
    ) {
      try {
        uploaded = ['https:', 'http:'].includes(new URL(source.url).protocol);
      } catch {
        /* invalid output */
        // 不正な出力（URL として解析できない）。uploaded は false のままにして下で例外にする。
      }
    }
    if (block?.type !== 'image' || (!unchanged && !uploaded)) {
      throw new Error('ImagePrepare returned an invalid image replacement');
    }
  }
  return value;
}
