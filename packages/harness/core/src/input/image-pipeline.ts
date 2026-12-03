/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Image processing pipeline for pasted/dragged clipboard images.
 *
 * Handles four operations that must happen before the image reaches the API:
 *   1. `materializePastedContents()` — prepare deferred local paths on submit
 *   2. `storeImages()` — persist base64 data to disk (fire-and-forget)
 *   3. `resizePastedImage()` — normalize legacy, unprepared base64 images
 *   4. `processPastedImages()` — orchestrate the stages and build API blocks
 *
 * Invalid image data fails before it can enter provider context. A pasted *path*
 * with no readable image behind it is instead reported as degraded so the caller
 * can submit it as plain text.
 *
 * 日本語
 * 貼り付け／ドラッグされたクリップボード画像のための画像処理パイプライン。
 *
 * 画像が API に届く前に必要な 4 つの処理を扱う:
 *   1. `materializePastedContents()` — 送信時に、遅延していたローカルパスの画像を準備する
 *   2. `storeImages()` — base64 データをディスクに保存する（投げっぱなし＝fire-and-forget）
 *   3. `resizePastedImage()` — 旧形式の未準備 base64 画像を正規化（リサイズ）する
 *   4. `processPastedImages()` — 各段階を取りまとめ、API 用のブロックを組み立てる
 *
 * 不正な画像データは、プロバイダー（LLM API）に渡すコンテキストに入る前に失敗させる。
 * 一方、貼り付けた *パス* の先に読める画像がない場合は「劣化（degraded）」として報告し、
 * 呼び出し側が普通のテキストとして送信できるようにする。
 */

// 【補足】このファイルの役割: TUI に貼り付けられた画像を、LLM API に送れる画像ブロック
// （ModelImageBlock: base64 データ + MIME タイプ）に変換する。
// 主な呼び出し元: processor.ts の processUserInput()（画像段階で processPastedImages() を呼ぶ）。
// preparePastedImage() は TUI 側（packages/harness/cli/src/ui/hooks/useClipboardPaste.ts）でも貼り付け直後の先行準備に使われる。
// ポイント:
// - 画像のデコード・リサイズは重いので、同時実行数を 3 に制限している
// - 貼り付け時に始めた準備処理と送信時の処理で同じ Promise を共有し、二重処理を避ける
// - 画像サイズは API のメディア制限（最大枚数・最大ピクセル）に合わせて縮小する

import path from 'node:path';
import fs from 'node:fs/promises';
import { runLogger } from '../utils/runLogger.js';
import {
  ImageResizeError,
  maybeResizeAndDownsampleImageBuffer,
  readImageWithMediaLimits,
  createImageMetadataText,
  type ImageDimensions,
} from '../utils/imageReader.js';
import type { ModelImageBlock } from '../provider/modelStreamRequest.js';
import type { PastedContent, ProcessInputResult } from './types.js';
import { createUserMessage } from '../protocol/transcript/conversions.js';
import { API_MAX_MEDIA_PER_REQUEST } from '../utils/constants.js';
import { prepareImageBlocks, type ImagePreparationContext } from '../hooks/imagePrepare.js';
import { mapWithConcurrency } from '../utils/generators.js';

// 【補足】画像のデコード・リサイズ・保存を同時に何件まで並行させるか。
const IMAGE_PROCESSING_CONCURRENCY = 3;
// Keep a completed task briefly while React publishes the prepared buffer
// state. An Enter key arriving in that handoff window must reuse the result.
//
// 日本語
// 完了したタスクを、React が準備済みのバッファ状態を反映するまでの短い間だけ保持しておく。
// その受け渡しの隙間に Enter キーが押されても、結果を再利用できなければならない（ミリ秒単位）。
const IMAGE_PREPARATION_RESULT_GRACE_MS = 1000;

/**
 * Keep speculative paste-time work bounded even when several paste events
 * arrive before React publishes their updated buffer state.
 *
 * 日本語
 * React が更新後のバッファ状態を反映する前に貼り付けイベントが何回か届いても、
 * 貼り付け時の先行（投機的）処理の同時実行数を上限内に抑える。
 *
 * 【補足】簡易的なセマフォ（Java の java.util.concurrent.Semaphore に相当）の実装。
 * 1. acquire(): 実行中の数（active）が上限未満なら即座に枠を取る。上限なら waiters に待ち行列として登録
 * 2. operation() を実行
 * 3. finally で枠を返し、待っている先頭の処理（waiters.shift()）があれば起こす
 * JavaScript はシングルスレッドなので、active の増減にロックは不要。
 * 戻り値は「処理を受け取り、制限付きで実行する関数」（ジェネリクス `<T>` で任意の戻り値型を扱う）。
 */
function createImagePreparationLimiter(
  maxConcurrency: number,
): <T>(operation: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiters: Array<() => void> = [];

  const acquire = () =>
    new Promise<void>((resolve) => {
      if (active < maxConcurrency) {
        active++;
        resolve();
        return;
      }
      waiters.push(() => {
        active++;
        resolve();
      });
    });

  return async <T>(operation: () => Promise<T>): Promise<T> => {
    await acquire();
    try {
      return await operation();
    } finally {
      active--;
      waiters.shift()?.();
    }
  };
}

const limitImagePreparation = createImagePreparationLimiter(
  IMAGE_PROCESSING_CONCURRENCY,
);

// 【補足】進行中の画像準備処理 1 件分。promise が結果、controller はその処理を中断するための AbortController。
interface ImagePreparationTask {
  promise: Promise<PastedImageContent>;
  controller: AbortController;
}

// 【補足】preparationId → 進行中（または完了直後）の準備処理 のマップ。モジュール全体で共有される。
// 貼り付け時の先行処理と送信時の処理が同じ画像を二重にデコードしないよう、ここで Promise を共有する。
const inFlightImagePreparations = new Map<string, ImagePreparationTask>();

// ---------------------------------------------------------------------------
// Internal types
// （内部で使う型）
// ---------------------------------------------------------------------------

// 【補足】resizePastedImage() の戻り値。API 用画像ブロックと、メタデータ文の生成に使う寸法・パス。
export interface ResizedImage {
  /** The final API-ready image block. */
  // API に送れる状態の最終的な画像ブロック。
  block: ModelImageBlock;
  /** Dimensions for metadata text (may be undefined if resize failed). */
  // メタデータ文に使う寸法（リサイズに失敗した場合は undefined のことがある）。
  dimensions?: ImageDimensions;
  /** File path where the image was persisted (for metadata text). */
  // 画像を保存したファイルパス（メタデータ文に使う）。
  sourcePath?: string;
}

/**
 * A pasted path that could not be read as an image.
 *
 * The paste placeholder for such an entry has no image bytes behind it, so the
 * caller replaces `[Image #id]` with `sourcePath` and submits the turn as plain
 * text instead of rejecting the whole user message.
 *
 * 日本語
 * 画像として読み込めなかった、貼り付けられたパス。
 *
 * このエントリのプレースホルダーの裏には画像のバイト列がないため、呼び出し側は `[Image #id]` を
 * `sourcePath` に置き換え、ユーザーメッセージ全体を拒否する代わりに普通のテキストとしてターンを送信する。
 * 【補足】置き換えは text-expander.ts の restoreImagePlaceholderText() で行われる。
 */
export interface DegradedPastedImage {
  /** Paste ID whose `[Image #N]` placeholder must fall back to plain text. */
  // `[Image #N]` プレースホルダーを普通のテキストに戻す必要がある貼り付け ID。
  id: number;
  /** The originally pasted path, used as the replacement text. */
  // 最初に貼り付けられたパス。置き換え後のテキストとして使う。
  sourcePath: string;
  /** Why the deferred read failed (diagnostics and the user-facing notice). */
  // 遅延読み込みが失敗した理由（診断用と、ユーザーへの通知用）。
  reason: string;
}

// 【補足】processPastedImages() の戻り値。processor.ts がこれを使ってユーザーメッセージに画像を追加する。
export interface ImagePipelineResult {
  /** Image blocks to append to the user message content. */
  // ユーザーメッセージの内容に追加する画像ブロック。
  imageContentBlocks: ModelImageBlock[];
  /** Human-readable metadata strings for the isMeta annotation message. */
  // isMeta（モデルにだけ見える）注釈メッセージに入れる、人が読める形式のメタデータ文字列。
  imageMetadataTexts: string[];
  /** Ordered list of image IDs (matches content block order). */
  // 画像 ID の順序付きリスト（imageContentBlocks の順番と一致する）。
  imagePasteIds: number[];
  /** Map from pasteId → stored disk path (populated asynchronously). */
  // 貼り付け ID → ディスク上の保存パス のマップ（非同期に埋められる）。
  storedImagePaths: Map<number, string>;
  /** Pasted paths that were dropped and must degrade to plain text. */
  // 画像として扱えず除外され、普通のテキストに戻す必要がある貼り付けパス。
  degradedImages: DegradedPastedImage[];
}

// 【補足】`&` は交差型（intersection type）。PastedContent のうち type が 'image' に確定したものを表す。
type PastedImageContent = PastedContent & { type: 'image' };

// ---------------------------------------------------------------------------
// Deferred local-image preparation
// （遅延していたローカル画像の準備）
// ---------------------------------------------------------------------------

// 【補足】sourcePath のファイルを読み込み、API のメディア制限に合わせて縮小した base64 にして返す。
// - 中断（abort）されていれば中断エラーをそのまま投げる
// - 読み込み失敗は ImageResizeError に包み直して投げる（呼び出し側が種類で判別できるように）
// - 成功時は isImageContentPrepared: true を付け、後段で再リサイズしないようにする
// `image.sourcePath!` の `!` は「null/undefined ではない」とコンパイラに断言する非 null アサーション。
async function readDeferredPastedImage(
  image: PastedImageContent,
  signal?: AbortSignal,
): Promise<PastedImageContent> {
  let prepared: Awaited<ReturnType<typeof readImageWithMediaLimits>>;
  try {
    signal?.throwIfAborted();
    prepared = await readImageWithMediaLimits(
      image.sourcePath!,
      undefined,
      signal,
    );
  } catch (error) {
    if (signal?.aborted) signal.throwIfAborted();
    if (error instanceof ImageResizeError) {
      throw error;
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new ImageResizeError(
      `Unable to read pasted image ${image.sourcePath}: ${detail}`,
    );
  }

  return {
    ...image,
    content: prepared.base64,
    mediaType: prepared.mediaType,
    dimensions: prepared.dimensions,
    isImageContentPrepared: true,
  };
}

// 【補足】共有されている準備タスクの完了を、呼び出し側の AbortSignal 付きで待つ。
// signal が中断されたら、待機をやめて reject するだけでなく、タスク本体（task.controller）も中断する。
// 成功・失敗・中断のどの場合もイベントリスナーを外して（cleanup）メモリリークを防ぐ。
// `void promise.then(...)` の `void` は「戻り値の Promise を意図的に無視する」ことを示す書き方（lint 対策）。
function waitForImagePreparation(
  task: ImagePreparationTask,
  signal?: AbortSignal,
): Promise<PastedImageContent> {
  if (!signal) return task.promise;
  signal.throwIfAborted();

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      signal.removeEventListener('abort', handleAbort);
    };
    const handleAbort = () => {
      cleanup();
      task.controller.abort(signal.reason);
      reject(signal.reason);
    };

    signal.addEventListener('abort', handleAbort, { once: true });
    void task.promise.then(
      (prepared) => {
        cleanup();
        resolve(prepared);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}

/**
 * Prepare one deferred local image.
 *
 * Paste-time prewarming and submit-time materialization share the same promise
 * through `preparationId`, so an immediate submit waits for the work already in
 * progress instead of starting a second decode/resize pass.
 *
 * 日本語
 * 遅延していたローカル画像を 1 件準備する。
 *
 * 貼り付け時の先行処理（prewarming）と送信時の実体化は `preparationId` を通して同じ Promise を共有する。
 * そのため貼り付け直後にすぐ送信しても、2 回目のデコード・リサイズを始めずに進行中の処理の完了を待つ。
 *
 * 【補足】手順:
 * 1. すでに中身がある、または sourcePath がない画像はそのまま返す
 * 2. preparationId で進行中のタスクを探し、なければ新しく作る（同時実行数制限付き）
 * 3. 新規タスクはマップに登録し、成功時は猶予時間（IMAGE_PREPARATION_RESULT_GRACE_MS）後に、
 *    失敗時はすぐにマップから削除する（別のタスクに置き換わっていたら消さない）
 * 4. 呼び出し側の signal 付きでタスクの完了を待つ
 * `timer.unref?.()` はタイマーが残っていても Node.js プロセスの終了を妨げないようにする呼び出し。
 */
export async function preparePastedImage(
  image: PastedImageContent,
  signal?: AbortSignal,
): Promise<PastedImageContent> {
  if (image.content.length > 0 || typeof image.sourcePath !== 'string') {
    return image;
  }

  signal?.throwIfAborted();
  const preparationId = image.preparationId;
  let task = preparationId
    ? inFlightImagePreparations.get(preparationId)
    : undefined;

  if (!task) {
    const controller = new AbortController();
    task = {
      controller,
      promise: limitImagePreparation(() =>
        readDeferredPastedImage(image, controller.signal),
      ),
    };
    if (preparationId) {
      inFlightImagePreparations.set(preparationId, task);
      const clearTask = () => {
        if (inFlightImagePreparations.get(preparationId) === task) {
          inFlightImagePreparations.delete(preparationId);
        }
      };
      void task.promise.then(() => {
        const timer = setTimeout(
          clearTask,
          IMAGE_PREPARATION_RESULT_GRACE_MS,
        );
        timer.unref?.();
      }, clearTask);
    }
  }

  return waitForImagePreparation(task, signal);
}

// ---------------------------------------------------------------------------
// materializePastedContents — resolve local paths at the submission boundary
// （送信の境界でローカルパスを実データに解決する）
// ---------------------------------------------------------------------------

/**
 * Deferred entries are image pastes that registered only a `sourcePath`; their
 * bytes are read at the submission boundary.
 *
 * 日本語
 * 遅延エントリとは、`sourcePath` だけを登録した画像の貼り付けのこと。バイト列は送信時に読み込まれる。
 */
type DeferredPastedImage = PastedImageContent & { sourcePath: string };

// 【補足】pastedContents の中から遅延エントリ（画像で、content が空で、sourcePath を持つもの）を
// [ID, エントリ] の組の配列として集める。
function collectDeferredImageEntries(
  pastedContents: Record<number, PastedContent>,
): Array<[number, DeferredPastedImage]> {
  const deferred: Array<[number, DeferredPastedImage]> = [];
  for (const [key, content] of Object.entries(pastedContents)) {
    if (
      content.type === 'image' &&
      content.content.length === 0 &&
      typeof content.sourcePath === 'string'
    ) {
      deferred.push([Number(key), content as DeferredPastedImage]);
    }
  }
  return deferred;
}

/**
 * Resolve deferred local-image paths into API-limited base64 content.
 *
 * Paste handlers deliberately register only `sourcePath` so the input
 * placeholder appears without waiting for a full decode/resize. Background
 * prewarming may already have started that work; this submission-boundary
 * function reuses it or starts the authoritative fallback. Existing non-empty
 * content is preserved for compatibility and remains subject to validation in
 * `resizePastedImage()`.
 *
 * 日本語
 * 遅延していたローカル画像のパスを、API 制限に合わせた base64 コンテンツに解決する。
 *
 * 貼り付けハンドラーは意図的に `sourcePath` だけを登録し、完全なデコード・リサイズを待たずに
 * 入力欄にプレースホルダーを出す。バックグラウンドの先行処理がすでにその作業を始めているかもしれない。
 * この送信境界の関数は、その処理を再利用するか、正式なフォールバックとして処理を開始する。
 * 中身がすでにあるコンテンツは互換性のためそのまま残し、`resizePastedImage()` での検証対象となる。
 * 【補足】1 件でも読み込みに失敗すると例外になる（テキストへ劣化させる版は materializeWithTextFallback()）。
 */
export async function materializePastedContents(
  pastedContents: Record<number, PastedContent>,
  signal?: AbortSignal,
): Promise<Record<number, PastedContent>> {
  const deferredEntries = collectDeferredImageEntries(pastedContents);

  if (deferredEntries.length === 0) {
    return pastedContents;
  }

  const materialized = await mapWithConcurrency(
    deferredEntries,
    IMAGE_PROCESSING_CONCURRENCY,
    async ([id, image]) => {
      const prepared = await preparePastedImage(image, signal);
      return [id, prepared] as const;
    },
  );

  // 【補足】スプレッド構文で元のオブジェクトをコピーし、準備済みのエントリで上書きした新しいオブジェクトを返す。
  return {
    ...pastedContents,
    ...Object.fromEntries(materialized),
  };
}

// 【補足】遅延エントリ 1 件の処理結果。prepared（成功）か degraded（テキストへ劣化）のどちらか一方を持つ。
type DeferredMaterialization =
  | { key: number; prepared: PastedImageContent; degraded?: undefined }
  | { key: number; prepared?: undefined; degraded: DegradedPastedImage };

/**
 * Same submission-boundary materialization as `materializePastedContents()`, but
 * a pasted *path* that cannot be read degrades instead of failing the turn.
 *
 * A path paste has a faithful plain-text representation, so a broken path (typo,
 * unreachable UNC share, deleted file) is dropped from the registry and returned
 * in `degraded` for the caller to re-insert as text. Cancellations still
 * propagate, and pastes that already carry bytes keep their existing validation
 * in `resizePastedImage()`.
 *
 * 日本語
 * `materializePastedContents()` と同じ送信境界での実体化だが、読み込めない貼り付け *パス* は
 * ターンを失敗させずに劣化（degrade）させる。
 *
 * パスの貼り付けには忠実なテキスト表現（パス文字列そのもの）があるので、壊れたパス
 * （タイプミス、到達できない UNC 共有、削除済みファイル）は一覧から外し、呼び出し側がテキストとして
 * 差し戻せるよう `degraded` に入れて返す。中断（キャンセル）は従来どおり伝播させ、
 * すでにバイト列を持つ貼り付けは `resizePastedImage()` での既存の検証を受ける。
 */
async function materializeWithTextFallback(
  pastedContents: Record<number, PastedContent>,
  signal?: AbortSignal,
): Promise<{
  contents: Record<number, PastedContent>;
  degraded: DegradedPastedImage[];
}> {
  const deferredEntries = collectDeferredImageEntries(pastedContents);
  if (deferredEntries.length === 0) {
    return { contents: pastedContents, degraded: [] };
  }

  const outcomes = await mapWithConcurrency(
    deferredEntries,
    IMAGE_PROCESSING_CONCURRENCY,
    async ([key, image]): Promise<DeferredMaterialization> => {
      try {
        return { key, prepared: await preparePastedImage(image, signal) };
      } catch (error) {
        if (signal?.aborted) throw error;
        const reason = error instanceof Error ? error.message : String(error);
        runLogger.warn(
          '[image-pipeline] pasted path is not a readable image, ' +
            `falling back to plain text: ${image.sourcePath}`,
          error,
        );
        return {
          key,
          degraded: { id: image.id, sourcePath: image.sourcePath, reason },
        };
      }
    },
  );

  const contents = { ...pastedContents };
  const degraded: DegradedPastedImage[] = [];
  for (const outcome of outcomes) {
    if (outcome.degraded) {
      delete contents[outcome.key];
      degraded.push(outcome.degraded);
    } else {
      contents[outcome.key] = outcome.prepared;
    }
  }

  return { contents, degraded };
}

// ---------------------------------------------------------------------------
// storeImages — write base64 images to disk (fire-and-forget)
// （base64 画像をディスクに書き出す。投げっぱなし）
// ---------------------------------------------------------------------------

/**
 * Persist all image `PastedContent` entries to disk under the session images
 * directory: `<projectTempDir>/images/<sessionId>/<id>-<filename>`, where the
 * filename's original extension is replaced by the detected media-type
 * extension (no double extension).
 *
 * Returns a `Map<id, diskPath>` so the resize step can attach `sourcePath`
 * metadata. Errors are caught and logged; a failed write returns no entry.
 *
 * This function is intentionally **not** awaited by callers — disk I/O
 * happens concurrently with resize. The returned Map is populated by the
 * time resize completes because both are driven by `Promise.all`.
 *
 * 日本語
 * 画像の `PastedContent` エントリをすべて、セッションの画像ディレクトリ
 * `<projectTempDir>/images/<sessionId>/<id>-<filename>` に保存する。ファイル名の元の拡張子は、
 * 検出したメディアタイプの拡張子に置き換える（拡張子が二重にならない）。
 *
 * リサイズ段階で `sourcePath` メタデータを付けられるよう、`Map<id, diskPath>` を返す。
 * エラーは捕捉してログに出し、書き込みに失敗したものはマップに入らない。
 *
 * この関数は呼び出し側で意図的に **すぐには** await されない。ディスク I/O はリサイズと並行して行われる。
 * 両方とも `Promise.all` で動かすので、リサイズが終わる頃には返されたマップが埋まっている。
 * 【注意: 実装との差異】processPastedImages() では `Promise.all` ではなく、Promise を先に作って
 * リサイズ完了後に `await storePromise` する形になっている（並行実行という意図は同じ）。
 */
export async function storeImages(
  pastedContents: Record<number, PastedContent>,
  sessionImagesDir: string,
): Promise<Map<number, string>> {
  const imageEntries = Object.values(pastedContents).filter(
    (c): c is PastedContent & { type: 'image' } => c.type === 'image',
  );

  if (imageEntries.length === 0) return new Map();

  await fs.mkdir(sessionImagesDir, { recursive: true });

  const results = await Promise.allSettled(
    imageEntries.map(async (img) => {
      // The pasted filename usually already carries its original extension
      // (e.g. "clipboard-<ts>.png"). Strip it so appending the detected
      // media-type extension does not yield "clipboard-<ts>.png.png".
      //
      // 日本語
      // 貼り付けたファイル名は通常、元の拡張子をすでに持っている（例: "clipboard-<ts>.png"）。
      // 検出したメディアタイプの拡張子を付けたときに "clipboard-<ts>.png.png" にならないよう取り除く。
      // 【補足】ファイル名は英数字と . _ - 以外を `_` に置き換え、64 文字に切り詰める（パス注入などの防止）。
      const safeName = (img.filename ?? 'image')
        .replace(/[^a-zA-Z0-9._-]/g, '_')
        .slice(0, 64);
      const ext = img.mediaType?.split('/')[1] ?? 'png';
      const baseName = safeName.replace(/\.[a-zA-Z0-9]{1,10}$/, '');
      const filename = `${img.id}-${baseName || safeName}.${ext}`;
      const outPath = path.join(sessionImagesDir, filename);

      // Persist the media-limited (chat-vision) bytes, identical to the chat
      // block: current video tiers max at 1080P (long edge 1920 < the 2000px
      // vision cap), so this copy suffices downstream, keeps the upload cache
      // hot (single upload) and the temp dir smallest.
      //
      // 日本語
      // チャットに送るブロックと同じ、メディア制限適用済み（chat-vision 用）のバイト列を保存する。
      // 現在の動画系の段階は最大 1080P（長辺 1920 は vision の上限 2000px 未満）なので、
      // 後段の処理にはこのコピーで足り、アップロードキャッシュも有効に使え（アップロード 1 回）、
      // 一時ディレクトリの容量も最小で済む。
      const buffer = Buffer.from(img.content, 'base64');
      await fs.writeFile(outPath, buffer);
      return { id: img.id, path: outPath };
    }),
  );

  // 【補足】Promise.allSettled() は一部が失敗しても全件の結果（fulfilled / rejected）を返す。
  // 失敗した書き込みはログに残すだけで、処理全体は止めない。
  const map = new Map<number, string>();
  for (const result of results) {
    if (result.status === 'fulfilled') {
      map.set(result.value.id, result.value.path);
    } else {
      runLogger.log('[image-pipeline:storeImages] write failed', result.reason);
    }
  }
  return map;
}

// ---------------------------------------------------------------------------
// resizePastedImage — resize a single PastedContent image
// （PastedContent の画像 1 件をリサイズする）
// ---------------------------------------------------------------------------

/**
 * Apply `maybeResizeAndDownsampleImageBuffer` to a single paste entry.
 *
 * Rejects image data that cannot be decoded completely.
 *
 * 日本語
 * 貼り付けエントリ 1 件に `maybeResizeAndDownsampleImageBuffer` を適用する。
 * 完全にデコードできない画像データは拒否する（例外を投げる）。
 *
 * 【補足】手順:
 * 1. base64 をバイト列に戻し、空なら ImageResizeError（遅延画像が実体化されていない等）
 * 2. 準備済み（isImageContentPrepared）ならそのまま、そうでなければ必要に応じて縮小・ダウンサンプル
 * 3. API 用の画像ブロック（type: 'image', base64）を作る
 * 4. prepareImageBlocks()（packages/harness/core/src/hooks/imagePrepare.ts）で最終的な前処理を通す
 */
export async function resizePastedImage(
  img: PastedImageContent,
  storedPath?: string,
  signal?: AbortSignal,
  preparation: ImagePreparationContext = {},
): Promise<ResizedImage> {
  const buffer = Buffer.from(img.content, 'base64');
  if (buffer.length === 0) {
    throw new ImageResizeError(
      img.sourcePath
        ? `Deferred image was not materialized: ${img.sourcePath}`
        : 'Pasted image data is empty',
    );
  }
  const ext = img.mediaType?.split('/')?.[1] ?? 'png';

  const resized = img.isImageContentPrepared
    ? {
        buffer,
        mediaType: ext,
        dimensions: img.dimensions,
      }
    : await maybeResizeAndDownsampleImageBuffer(
        buffer,
        buffer.length,
        ext,
      );

  const block: ModelImageBlock = {
    type: 'image',
    source: {
      type: 'base64',
      mediaType: `image/${resized.mediaType}`,
      data: resized.buffer.toString('base64'),
    },
  };

  return {
    block: (await prepareImageBlocks([block], { ...preparation, signal }))[0],
    dimensions: resized.dimensions,
    sourcePath: storedPath ?? img.sourcePath,
  };
}

// ---------------------------------------------------------------------------
// processPastedImages — main orchestrator
// （全体の取りまとめ役）
// ---------------------------------------------------------------------------

/**
 * Process all image `PastedContent` entries into API-ready blocks.
 *
 * Steps:
 *   1. Materialize deferred local paths and apply media limits once.
 *   2. Start disk-write (`storeImages`) concurrently with legacy validation.
 *   3. Validate/resize unprepared legacy content with bounded concurrency.
 *   4. Collect `imageContentBlocks`, `imageMetadataTexts`, `imagePasteIds`.
 *
 *
 * 日本語
 * 画像の `PastedContent` エントリをすべて、API に送れるブロックに変換する。
 *
 * 手順:
 *   1. 遅延していたローカルパスを実体化し、メディア制限を 1 回だけ適用する。
 *   2. 旧形式の検証と並行して、ディスクへの書き込み（`storeImages`）を開始する。
 *   3. 未準備の旧形式コンテンツを、同時実行数を制限して検証・リサイズする。
 *   4. `imageContentBlocks`、`imageMetadataTexts`、`imagePasteIds` を集める。
 *
 * 【補足】これに先立ち、画像が 1 リクエストあたりの上限（API_MAX_MEDIA_PER_REQUEST）を超えていれば
 * 先頭 N 件に切り詰める。また読めないパスは degradedImages として返し、呼び出し側でテキストに戻す。
 *
 * @param pastedContents Full paste registry from the TUI buffer.（TUI バッファの貼り付け内容の全一覧）
 * @param sessionImagesDir Directory to store images in.（画像の保存先ディレクトリ）
 * @param orderedIds Ordered image IDs (from `parseImagePlaceholderIds()`).
 *   When provided, images are emitted in placeholder order; extras appended.
 *   （順序付きの画像 ID。`parseImagePlaceholderIds()` の結果。指定するとプレースホルダーの出現順に
 *   画像を並べ、そこに含まれない画像は末尾に追加する）
 */
export async function processPastedImages(
  pastedContents: Record<number, PastedContent>,
  sessionImagesDir: string,
  orderedIds?: number[],
  signal?: AbortSignal,
  preparation: ImagePreparationContext = {},
): Promise<ImagePipelineResult> {
  let imageEntries = Object.values(pastedContents).filter(
    (c): c is PastedImageContent => c.type === 'image',
  );

  // Enforce per-request image count limit (sorted by id, take first N).
  // 1 リクエストあたりの画像枚数の上限を守る（ID 順に並べて先頭 N 件を取る）。
  // 【補足】Object.values() は整数キーを昇順で返すので、明示的なソートなしで ID 順になっている。
  if (imageEntries.length > API_MAX_MEDIA_PER_REQUEST) {
    runLogger.warn(
      `[image-pipeline] Too many images (${imageEntries.length}), ` +
        `truncating to ${API_MAX_MEDIA_PER_REQUEST}`,
    );
    imageEntries = imageEntries.slice(0, API_MAX_MEDIA_PER_REQUEST);
  }

  if (imageEntries.length === 0) {
    return {
      imageContentBlocks: [],
      imageMetadataTexts: [],
      imagePasteIds: [],
      storedImagePaths: new Map(),
      degradedImages: [],
    };
  }

  const selectedContents = Object.fromEntries(
    imageEntries.map((image) => [image.id, image]),
  );
  const { contents: materializedContents, degraded: degradedImages } =
    await materializeWithTextFallback(selectedContents, signal);
  imageEntries = Object.values(materializedContents).filter(
    (content): content is PastedImageContent => content.type === 'image',
  );

  // 1. Start disk-write concurrently (fire-and-forget style — awaited below)
  // 1. ディスク書き込みを並行して開始する（投げっぱなし風だが、下で await する）
  const storePromise = storeImages(materializedContents, sessionImagesDir);

  // 2. Resize images with bounded concurrency (don't wait for disk write)
  // 2. 同時実行数を制限して画像をリサイズする（ディスク書き込みの完了は待たない）
  const resizeResults = await mapWithConcurrency(
    imageEntries,
    IMAGE_PROCESSING_CONCURRENCY,
    (img) => resizePastedImage(img, undefined, signal, preparation),
  );

  // 3. Await disk paths (should be done or nearly done by now)
  // 3. ディスク上のパスを待つ（この時点でほぼ完了しているはず）
  const storedImagePaths = await storePromise;

  // Patch in storedPaths and re-generate metadata
  // 保存パスを結果に反映し、メタデータを作り直す（メタデータ文自体は下の 5. で生成される）
  const patchedResults = resizeResults.map((r, i) => {
    const img = imageEntries[i];
    const storedPath = storedImagePaths.get(img.id) ?? img.sourcePath;
    return { ...r, sourcePath: storedPath };
  });

  // 4. Sort by orderedIds if provided
  // 4. orderedIds が指定されていればその順に並べる
  const idToEntry = new Map(
    imageEntries.map((img, i) => [img.id, { img, result: patchedResults[i] }]),
  );
  const sortedIds = orderedIds
    ? [
        ...orderedIds.filter((id) => idToEntry.has(id)),
        ...imageEntries
          .filter((e) => !orderedIds.includes(e.id))
          .map((e) => e.id),
      ]
    : imageEntries.map((e) => e.id);

  // 5. Build output arrays
  // 5. 出力用の配列を組み立てる（寸法があれば詳細なメタデータ文、なければ保存元パスだけの文）
  const imageContentBlocks: ModelImageBlock[] = [];
  const imageMetadataTexts: string[] = [];
  const imagePasteIds: number[] = [];

  for (const id of sortedIds) {
    const entry = idToEntry.get(id);
    if (!entry) continue;

    const { result } = entry;
    imageContentBlocks.push(result.block);
    imagePasteIds.push(id);

    if (result.dimensions) {
      const meta = createImageMetadataText(
        result.dimensions,
        result.sourcePath,
      );
      if (meta) imageMetadataTexts.push(meta);
    } else if (result.sourcePath) {
      imageMetadataTexts.push(`[Image source: ${result.sourcePath}]`);
    }
  }

  return {
    imageContentBlocks,
    imageMetadataTexts,
    imagePasteIds,
    storedImagePaths,
    degradedImages,
  };
}

// ---------------------------------------------------------------------------
// addImageMetadataMessage — inject isMeta annotation
// （isMeta の注釈メッセージを差し込む）
// ---------------------------------------------------------------------------

/**
 * Append a `isMeta: true` `UserMessage` containing image metadata to the result.
 *
 * The metadata message is model-visible but not shown to the user in the TUI.
 * It contains strings like `[Image: source: /path, original 1920x1080, displayed at 1000x562...]`.
 *
 *
 * 日本語
 * 画像のメタデータを含む `isMeta: true` の `UserMessage` を結果に追加する。
 *
 * このメタデータメッセージはモデルには見えるが、TUI ではユーザーに表示されない。
 * `[Image: source: /path, original 1920x1080, displayed at 1000x562...]` のような文字列を含む。
 * 【補足】モデルが「元画像の大きさ」や「保存先パス」を知ることで、縮小された画像の座標を
 * 元のサイズに換算したり、ツールでそのファイルを参照したりできる。
 *
 * @returns The same result object, mutated in place (for chaining convenience).（引数の result をその場で書き換えて同じオブジェクトを返す。メソッドチェーン用）
 */
export function addImageMetadataMessage(
  result: ProcessInputResult,
  imageMetadataTexts: string[],
): ProcessInputResult {
  if (imageMetadataTexts.length === 0) return result;

  const metaMsg = createUserMessage(
    imageMetadataTexts.map((text) => ({ type: 'text' as const, text })),
    { isMeta: true },
  );

  result.messages.push(metaMsg);
  return result;
}
