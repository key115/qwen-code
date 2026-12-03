/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: クリップボードから貼り付けた画像を、入力欄を待たせずに裏でファイル保存し、
// メッセージ送信時にその保存完了を待ち合わせる仕組み。
// 流れ:
//   1. 貼り付け時、hooks/useClipboardPaste.ts が入力欄にプレースホルダー（[Image #1] のような仮表示）を入れ、
//      startClipboardImageCapture() で保存処理を開始する（ここでは await しない）。
//   2. 送信時、components/InputPrompt.tsx が materializePendingClipboardImages() を呼び、
//      まだ保存中の画像があれば完了を待って、保存先パス入りの情報に置き換える。
// 保存処理（OS ごとのクリップボード読み出し）自体は clipboardUtils.ts の saveClipboardImage が行う。
import * as path from 'node:path';
import type { PastedContent } from '@qwen-code/core';
import {
  cleanupOldClipboardImages,
  saveClipboardImage,
} from './clipboardUtils.js';

// 【補足】保存完了後も結果を 1 秒間はマップに残しておく猶予時間。完了直後に送信された場合でも結果を取り出せるようにする。
const CAPTURE_RESULT_GRACE_MS = 1000;

// 【補足】`A & B` は交差型（intersection type）で、両方のプロパティを併せ持つ型。
// 貼り付け内容のうち、画像でかつ preparationId（貼り付け 1 回ごとの識別子）を持つものを表す。
type PendingClipboardImage = PastedContent & {
  type: 'image';
  preparationId: string;
};

// 【補足】preparationId → 保存処理の Promise の対応表。モジュール内で共有され、
// 貼り付け側（開始）と送信側（待ち合わせ）が同じ処理を参照できるようにする。
const clipboardImageCaptures = new Map<
  string,
  Promise<PendingClipboardImage>
>();

// 【補足】画像を読み取れなかったときの専用エラー。呼び出し側は name や instanceof で他のエラーと区別できる。
export class ClipboardImageCaptureError extends Error {
  constructor(message = 'Failed to read clipboard image.') {
    super(message);
    this.name = 'ClipboardImageCaptureError';
  }
}

/**
 * Capture clipboard bytes to disk without blocking placeholder insertion.
 * The task is keyed by preparationId so submit can await the exact work that
 * the paste handler already started.
 */
// プレースホルダーの挿入を妨げずに、クリップボードのバイト列をディスクに保存する。
// preparationId でタスクを識別し、貼り付けハンドラーが始めたその処理の完了を送信時に待てるようにする。
export function startClipboardImageCapture(
  image: PendingClipboardImage,
  targetDir: string,
): Promise<PendingClipboardImage> {
  const existing = clipboardImageCaptures.get(image.preparationId);
  if (existing) {
    return existing;
  }

  // 【補足】(async () => { ... })() は即時実行する非同期関数。呼んだ瞬間に処理が始まり、結果の Promise が task に入る。
  // 古い一時画像の削除（cleanupOldClipboardImages）は結果を待たず、失敗も無視する（void と空の catch）。
  const task = (async () => {
    const imagePath = await saveClipboardImage(targetDir);
    if (!imagePath) {
      throw new ClipboardImageCaptureError();
    }

    void cleanupOldClipboardImages(targetDir).catch(() => {});
    return {
      ...image,
      filename: path.basename(imagePath),
      sourcePath: imagePath,
    };
  })();

  clipboardImageCaptures.set(image.preparationId, task);
  // 【補足】完了後の後片付け。成功時は猶予時間後に、失敗時は直ちにマップから削除する。
  // 同じ ID で別の処理に置き換わっていた場合に消さないよう、自分の task であることを確認してから消す。
  // timer.unref() はこのタイマーだけが残っている場合に Node.js プロセスの終了を妨げないようにする指定。
  const clearTask = () => {
    if (clipboardImageCaptures.get(image.preparationId) === task) {
      clipboardImageCaptures.delete(image.preparationId);
    }
  };
  void task.then(() => {
    const timer = setTimeout(clearTask, CAPTURE_RESULT_GRACE_MS);
    timer.unref?.();
  }, clearTask);

  return task;
}

/**
 * Resolve clipboard images that were submitted while their native capture was
 * still running. Images that already have sourcePath/content pass through.
 */
// ネイティブ側で取得中に送信されたクリップボード画像を解決する。
// 既に sourcePath または content がある画像は、そのまま通す。
// 【注意: 実装との差異】上の英語コメント（Resolve clipboard images ...）は位置から見て
// 下の materializePendingClipboardImages() の説明と思われる。この関数自体は
// 「まだ保存中の画像か」（中身が空・保存先パスなし・preparationId あり）を判定する型ガード。
function isPendingClipboardImage(
  image: PastedContent,
): image is PendingClipboardImage {
  return (
    image.type === 'image' &&
    image.content.length === 0 &&
    typeof image.sourcePath !== 'string' &&
    typeof image.preparationId === 'string'
  );
}

/** True while any pasted clipboard image is still being written to disk. */
// 貼り付けたクリップボード画像のうち、一つでもディスクへの書き込み中なら true。
export function hasPendingClipboardImages(
  pastedContents: Record<number, PastedContent>,
): boolean {
  return Object.values(pastedContents).some(isPendingClipboardImage);
}

// 【補足】送信直前に呼ばれ、保存中の画像をすべて待って保存済みの情報に差し替えた新しいオブジェクトを返す。
// Promise.all で複数画像を並行に待つ。対応する保存処理が見つからない場合（再起動後など）は
// 「もう一度貼り付けて」というエラーを投げる。
// Object.entries/fromEntries はオブジェクトと [キー, 値] 配列の相互変換（Java の Map.entrySet に近い）。
export async function materializePendingClipboardImages(
  pastedContents: Record<number, PastedContent>,
): Promise<Record<number, PastedContent>> {
  const pending = Object.entries(pastedContents).filter(
    (entry): entry is [string, PendingClipboardImage] =>
      isPendingClipboardImage(entry[1]),
  );

  if (pending.length === 0) {
    return pastedContents;
  }

  const captured = await Promise.all(
    pending.map(async ([id, image]) => {
      const task = clipboardImageCaptures.get(image.preparationId);
      if (!task) {
        throw new ClipboardImageCaptureError(
          'Clipboard image capture did not complete. Paste the image again.',
        );
      }
      return [id, await task] as const;
    }),
  );

  return {
    ...pastedContents,
    ...Object.fromEntries(captured),
  };
}
