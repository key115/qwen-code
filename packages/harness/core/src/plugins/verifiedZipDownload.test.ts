/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { readFile, rm, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import '../test-utils/mock-undici-fetch-with-global.js';
import { downloadVerifiedZip } from './verifiedZipDownload.js';

// 【補足】このファイルの役割: verifiedZipDownload.ts の downloadVerifiedZip() の単体テスト。
// downloadVerifiedZip() はプラグインの ZIP アーカイブを URL からダウンロードし、
// SHA-256 ハッシュとサイズ上限を検証したうえで一時ファイルに保存する関数。
// plugins/management/pluginArchiveFetch.ts から呼ばれ、改ざん・巨大ファイルによる被害を防ぐ。
// 検証する観点:
// - 中断シグナル（AbortSignal）でダウンロードを止めたとき、レスポンスのストリームもキャンセルされるか
// - 既に中断済みなら通信自体を行わないか
// - ハッシュ照合（大文字でも可）と、保存ファイルの名前・パーミッション（0600）
// - Content-Length が無くても、受信中にサイズ上限を超えたら打ち切るか
// - 不正な引数（ハッシュの桁数・expectedSize）を通信前に弾くか
//
// 【補足】mock-undici-fetch-with-global.js を import すると、内部で使う undici の fetch が
// global.fetch（テストで差し替え可能）に転送されるようになる。これにより各テストは
// global.fetch を vi.fn() に置き換えるだけで HTTP 通信を偽装できる。

// 【補足】本物の fetch を退避し、各テスト後に戻す（差し替えが他のテストへ漏れないように）。
const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
});

// 【補足】テスト名（中国語）の意味: 「中断時に、まだ終わっていないレスポンスストリームをキャンセルする」。
// 中身を一切送らない ReadableStream を返し、ダウンロード中の状態で controller.abort() を呼ぶ。
// Promise が AbortError で reject され、かつストリームの cancel() が 1 回呼ばれることを確認する。
// cancel されないと、接続やバッファが解放されずリソースリークになる。
// vi.waitFor() は「fetch が呼ばれるまで」繰り返し待つユーティリティ（非同期処理の進行待ち）。
it('退出取消尚未结束的响应流', async () => {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({ cancel });
  global.fetch = vi.fn().mockResolvedValue(new Response(body));
  const controller = new AbortController();
  const pending = downloadVerifiedZip({
    url: 'https://example.com/p.zip',
    sha256: '0'.repeat(64),
    maxBytes: 16,
    signal: controller.signal,
  });
  await vi.waitFor(() => expect(global.fetch).toHaveBeenCalledOnce());
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(cancel).toHaveBeenCalledOnce();
});

// 【補足】テスト名（中国語）の意味: 「既に中断済みなら、ダウンロードを開始しない」。
// AbortSignal.abort() は最初から中断状態のシグナルを作る。fetch が一度も呼ばれないことを確認する。
it('已取消时不发起下载', async () => {
  global.fetch = vi.fn();
  await expect(
    downloadVerifiedZip({
      url: 'https://example.com/p.zip',
      sha256: '0'.repeat(64),
      maxBytes: 16,
      signal: AbortSignal.abort(),
    }),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(global.fetch).not.toHaveBeenCalled();
});

// 【補足】正常系。expectedSize を指定せず、SHA-256 を大文字の 16 進で渡しても照合できることを確認し、
// さらに保存ファイルについて次を検証する:
// - ファイル名が `<ブランド名>-plugin-` で始まる（一時ファイルの識別用）
// - 戻り値 bytes が実際のバイト数と一致
// - POSIX 環境ではパーミッションが 0600（所有者のみ読み書き可。他ユーザーに中身を読まれない/差し替えられないため）
// - 中身がダウンロードしたバイト列と一致
// finally で一時ファイルを必ず削除する。
it('verifies an archive without a declared size and accepts uppercase SHA256', async () => {
  const bytes = new TextEncoder().encode('archive');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  global.fetch = vi.fn().mockResolvedValue(new Response(bytes));
  const result = await downloadVerifiedZip({
    url: 'https://example.com/p.zip',
    sha256: sha256.toUpperCase(),
    maxBytes: 16,
  });
  try {
    const slug = process.env['BRAND_TEMP_PATH_SLUG'] || 'qwen-code';
    expect(basename(result.zipPath).startsWith(`${slug}-plugin-`)).toBe(true);
    expect(result.bytes).toBe(bytes.length);
    if (process.platform !== 'win32') {
      expect((await stat(result.zipPath)).mode & 0o777).toBe(0o600);
    }
    expect(await readFile(result.zipPath)).toEqual(Buffer.from(bytes));
  } finally {
    await rm(result.zipPath);
  }
});

// 【補足】Content-Length ヘッダーが無いレスポンスでも、受信したバイト数を数えて
// maxBytes（ここでは 4）を超えた時点で 'too large' エラーにし、ストリームを cancel することを確認する。
// ヘッダーだけに頼るとサイズ申告の無い巨大レスポンスでディスクやメモリを使い切られるため。
it('cancels a stream that exceeds the limit without Content-Length', async () => {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(5));
    },
    cancel,
  });
  global.fetch = vi.fn().mockResolvedValue(new Response(body));
  await expect(
    downloadVerifiedZip({
      url: 'https://example.com/p.zip',
      sha256: '0'.repeat(64),
      maxBytes: 4,
    }),
  ).rejects.toThrow(/too large/);
  expect(cancel).toHaveBeenCalledOnce();
});

// 【補足】引数の事前検証。次の 3 パターンはいずれも通信前に例外になり、fetch が呼ばれないこと:
// 1. sha256 が 64 桁の 16 進ではない（'short'）
// 2. expectedSize が 0（正の値でない）
// 3. expectedSize（5）が maxBytes（4）を超えている
// `...options` はスプレッド構文で、オブジェクトのプロパティを展開して引数オブジェクトに合成している。
it('rejects invalid digest and expected size before making a request', async () => {
  global.fetch = vi.fn();
  for (const options of [
    { sha256: 'short', expectedSize: 1 },
    { sha256: '0'.repeat(64), expectedSize: 0 },
    { sha256: '0'.repeat(64), expectedSize: 5 },
  ]) {
    await expect(
      downloadVerifiedZip({
        url: 'https://example.com/p.zip',
        maxBytes: 4,
        ...options,
      }),
    ).rejects.toThrow();
  }
  expect(global.fetch).not.toHaveBeenCalled();
});
