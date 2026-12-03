/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: clipboardImageCapture.ts のテスト。貼り付けた画像を裏でファイル保存する処理
// （startClipboardImageCapture）と、送信時にその完了を待って保存先パスを埋める処理
// （materializePendingClipboardImages）が、同じ保存処理を共有して二重実行しないことを確認する。
// 実際のクリップボード読み出しは OS 依存なので、clipboardUtils.js をモックして保存結果を自由に差し替える。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PastedContent } from '@qwen-code/core';
import {
  cleanupOldClipboardImages,
  saveClipboardImage,
} from './clipboardUtils.js';
import {
  ClipboardImageCaptureError,
  materializePendingClipboardImages,
  startClipboardImageCapture,
} from './clipboardImageCapture.js';

// 【補足】vi.mock は import より前に巻き上げ（hoist）られて実行される。clipboardUtils.js の 2 関数を
// 中身のない vi.fn() に差し替え、各テストで戻り値（保存先パスや null）を指定できるようにする。
vi.mock('./clipboardUtils.js', () => ({
  cleanupOldClipboardImages: vi.fn(),
  saveClipboardImage: vi.fn(),
}));

// 【補足】「貼り付け直後でまだ保存されていない画像」を表すテスト用データを作るヘルパー。
// sourcePath（保存先パス）を持たず、preparationId（貼り付け 1 回ごとの ID）で保存処理と紐付く。
// 戻り値型の `A & {...}` は交差型（intersection type）で、PastedContent に必須プロパティを追加した型。
function pendingImage(preparationId: string): PastedContent & {
  type: 'image';
  preparationId: string;
} {
  return {
    id: 0,
    type: 'image',
    content: '',
    filename: 'Pasted image',
    preparationId,
  };
}

describe('clipboard image capture', () => {
  // 【補足】モックの呼び出し履歴をテストごとに消し、古い画像の掃除処理は常に成功（undefined で解決）させる。
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(cleanupOldClipboardImages).mockResolvedValue(undefined);
  });

  // 【補足】貼り付け時に始めた保存処理がまだ終わっていないうちに送信した場合、送信側は新たに保存を始めず、
  // 同じ処理の完了を待つことを確認する。
  // 手順: 1) saveClipboardImage を「手動で解決するまで終わらない Promise」にする。
  // 2) 保存開始と送信処理を両方呼ぶ。3) この時点で保存は 1 回だけ。4) finishCapture で保存を完了させる。
  // 5) 両者の結果が同じで、保存はやはり 1 回、古い画像の掃除も呼ばれたことを確認する。
  it('lets submit await the capture already started by paste', async () => {
    let finishCapture: ((path: string | null) => void) | undefined;
    vi.mocked(saveClipboardImage).mockReturnValueOnce(
      new Promise((resolve) => {
        finishCapture = resolve;
      }),
    );
    const image = pendingImage('capture-submit');

    const background = startClipboardImageCapture(image, '/project');
    const submission = materializePendingClipboardImages({ 0: image });

    expect(saveClipboardImage).toHaveBeenCalledOnce();
    finishCapture?.('/tmp/clipboard-1.png');

    const [captured, submitted] = await Promise.all([
      background,
      submission,
    ]);
    expect(captured).toMatchObject({
      sourcePath: '/tmp/clipboard-1.png',
      filename: 'clipboard-1.png',
    });
    expect(submitted[0]).toEqual(captured);
    expect(saveClipboardImage).toHaveBeenCalledOnce();
    expect(cleanupOldClipboardImages).toHaveBeenCalledWith('/project');
  });

  // 【補足】OS 側の読み出しが失敗（null を返す）した場合、保存開始側も送信側も ClipboardImageCaptureError で失敗する。
  // 送信側が失敗に気づかず、画像なしでメッセージを送ってしまうことを防ぐための検証。
  it('rejects submit when native clipboard capture fails', async () => {
    vi.mocked(saveClipboardImage).mockResolvedValueOnce(null);
    const image = pendingImage('capture-failure');

    const background = startClipboardImageCapture(image, '/project');
    const submission = materializePendingClipboardImages({ 0: image });

    await expect(background).rejects.toBeInstanceOf(
      ClipboardImageCaptureError,
    );
    await expect(submission).rejects.toBeInstanceOf(
      ClipboardImageCaptureError,
    );
  });

  // 【補足】保存が完了した直後（入力欄の状態にまだ sourcePath が反映されていない間）に送信しても、
  // 完了済みの結果を再利用し、保存をやり直さないことを確認する（ソース側の猶予時間 CAPTURE_RESULT_GRACE_MS に対応）。
  it('reuses a completed capture while buffer state is publishing', async () => {
    vi.mocked(saveClipboardImage).mockResolvedValueOnce(
      '/tmp/clipboard-ready.png',
    );
    const image = pendingImage('capture-publishing');

    await startClipboardImageCapture(image, '/project');
    const submitted = await materializePendingClipboardImages({ 0: image });

    expect(submitted[0].sourcePath).toBe('/tmp/clipboard-ready.png');
    expect(saveClipboardImage).toHaveBeenCalledOnce();
  });

  // 【補足】すでに sourcePath を持つ画像は保存済みとみなし、入力オブジェクトをそのまま（同一参照で）返す。
  // toBe は参照の同一性を比べるので、余計なコピーを作っていないことまで確認している。
  it('passes through images whose capture already reached sourcePath', async () => {
    const image = {
      ...pendingImage('already-captured'),
      sourcePath: '/tmp/ready.png',
    };
    const contents = { 0: image };

    await expect(materializePendingClipboardImages(contents)).resolves.toBe(
      contents,
    );
    expect(saveClipboardImage).not.toHaveBeenCalled();
  });
});
