/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { base64ByteLength, readFileWithinBase64Limit } from './inline-media.js';

// 【補足】このファイルの役割: inline-media.ts のユニットテスト。
// readFileWithinBase64Limit は画像・PDF を LLM リクエストに Base64 で埋め込む前に、
// 「Base64 にしたとき上限に収まるか」を確認しながら読み込む関数（tools/read-file.ts、
// utils/fileUtils.ts、utils/pdf.ts から呼ばれる）。ここでは次を検証する:
//   1. Base64 のパディング（3 バイト単位の端数）を考慮した上限判定が境界値で正しいこと
//   2. 読み込み中にファイルが伸びても上限 + 1 バイトまでしか読まない（メモリを守る）こと
//   3. 成功・失敗・中断（abort）のどの経路でもファイルハンドルを必ず close すること
//   4. FIFO などの通常ファイル以外を読む前に拒否すること
//   5. close 自体が失敗しても、元のエラー（中断や読み込み失敗）が呼び出し元に届くこと
// ハンドルの close 漏れはファイルディスクリプタのリーク（長時間動くエージェントで致命的）になるため、
// close の呼び出し回数を厳密に確認している。

// 【補足】node:fs/promises を部分モックする。open だけを「本物を呼ぶ vi.fn」に包み、
// 各テストで vi.spyOn(fs, 'open').mockResolvedValueOnce(handle) により、実装が開くハンドルを
// テスト側で用意したもの（read/close をスパイ済み）に差し替えられるようにしている。
// importOriginal で本物のモジュールを取得し、スプレッド構文 `...actual` で他の関数はそのまま残す。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: vi.fn(actual.open) };
});

let directory: string;
beforeEach(async () => {
  directory = await fs.mkdtemp(join(tmpdir(), 'inline-media-test-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(directory, { recursive: true, force: true });
});

// 【補足】0〜6 バイトの各サイズで境界値を検証する（Base64 は 3 バイト → 4 文字なので、
// 3 で割った余りが 0/1/2 のすべてのパターンを網羅する）。
//   1. 上限 = 実際の Base64 文字列長 とし、base64ByteLength の計算が一致することを確認
//   2. ちょうど上限ぴったりのファイルは読める
//   3. 次の 3 バイト境界を越えるだけ追記すると、Base64 長が上限を超えるので undefined になる
it.each([0, 1, 2, 3, 4, 5, 6])(
  'accounts for base64 padding at %i bytes',
  async (size) => {
    const bytes = Buffer.alloc(size, 42);
    const file = join(directory, 'media');
    await fs.writeFile(file, bytes);
    const limit = bytes.toString('base64').length;
    expect(base64ByteLength(size)).toBe(limit);
    expect(await readFileWithinBase64Limit(file, limit)).toEqual(bytes);
    await fs.appendFile(file, Buffer.alloc(3 - (size % 3) + 1));
    expect(await readFileWithinBase64Limit(file, limit)).toBeUndefined();
  },
);

// 【補足】stat でサイズ確認した後にファイルが伸びた場合（別プロセスが書き込み中など）の保険を検証。
// 上限 8 文字（Base64）→ 生バイト上限は 6。最初の read の直前に 256 KiB 追記しても、
// 実装は「上限 + 1 = 7 バイト」読んだ時点で超過と判定して打ち切り、undefined を返すこと。
// これがないと巨大ファイルを丸ごとメモリに読み込んでしまう。
it('reads at most the decoded ceiling plus one byte even when the file grows', async () => {
  const file = join(directory, 'media');
  await fs.writeFile(file, 'abc');
  const handle = await fs.open(file, 'r');
  vi.spyOn(fs, 'open').mockResolvedValueOnce(handle);
  const originalRead = handle.read.bind(handle);
  let total = 0;
  let grown = false;
  vi.spyOn(handle, 'read').mockImplementation(async (options) => {
    if (!grown) {
      grown = true;
      await fs.appendFile(file, Buffer.alloc(256 * 1024));
    }
    const result = await originalRead(options);
    total += result.bytesRead;
    return result;
  });
  const close = vi.spyOn(handle, 'close');
  expect(await readFileWithinBase64Limit(file, 8)).toBeUndefined();
  expect(total).toBe(7);
  expect(close).toHaveBeenCalledOnce();
});

// 【補足】read の途中で AbortController.abort() が呼ばれた（ユーザーが Esc でキャンセルした等）場合、
// 中断エラーで reject しつつハンドルは 1 回だけ close されることを確認。
it('closes the owned handle on abort during a read', async () => {
  const file = join(directory, 'media');
  await fs.writeFile(file, 'abc');
  const handle = await fs.open(file, 'r');
  vi.spyOn(fs, 'open').mockResolvedValueOnce(handle);
  const controller = new AbortController();
  const originalRead = handle.read.bind(handle);
  vi.spyOn(handle, 'read').mockImplementation(async (options) => {
    const result = await originalRead(options);
    controller.abort();
    return result;
  });
  const close = vi.spyOn(handle, 'close');
  await expect(
    readFileWithinBase64Limit(file, 4, controller.signal),
  ).rejects.toThrow(/abort/i);
  expect(close).toHaveBeenCalledOnce();
});

// 【補足】成功時（fail=false）と read 失敗時（fail=true）の両方で close が 1 回呼ばれること
// （実装の try/finally が機能していること）をループで確認。
it('closes the owned handle on read failure and on success', async () => {
  const file = join(directory, 'media');
  await fs.writeFile(file, 'abc');
  for (const fail of [false, true]) {
    const handle = await fs.open(file, 'r');
    vi.spyOn(fs, 'open').mockResolvedValueOnce(handle);
    const close = vi.spyOn(handle, 'close');
    if (fail) {
      vi.spyOn(handle, 'read').mockRejectedValueOnce(new Error('read failure'));
      await expect(readFileWithinBase64Limit(file, 4)).rejects.toThrow(
        'read failure',
      );
    } else {
      expect(await readFileWithinBase64Limit(file, 4)).toEqual(
        Buffer.from('abc'),
      );
    }
    expect(close).toHaveBeenCalledOnce();
  }
});

// 【補足】FIFO（名前付きパイプ）などを通常の open で開くと、書き込み側が現れるまで永久に待ってしまう。
// そのため実装は O_NONBLOCK 付きで開き、stat().isFile() が false なら読む前に例外を投げる。
// ここでは stat をモックして「通常ファイルではない」状態を作り、
//   - open が O_RDONLY | O_NONBLOCK で呼ばれたこと
//   - read が一度も呼ばれないこと
//   - それでも close はされること
// を確認する。`as Awaited<ReturnType<typeof handle.stat>>` は、isFile だけを持つ不完全な
// オブジェクトを stat の戻り値型として扱わせる型アサーション（実行時には何もしない）。
it('opens nonblocking and rejects a non-regular handle before reading', async () => {
  const file = join(directory, 'media');
  await fs.writeFile(file, 'abc');
  const handle = await fs.open(file, 'r');
  vi.spyOn(fs, 'open').mockClear().mockResolvedValueOnce(handle);
  vi.spyOn(handle, 'stat').mockResolvedValueOnce({
    isFile: () => false,
  } as Awaited<ReturnType<typeof handle.stat>>);
  const read = vi.spyOn(handle, 'read');
  const close = vi.spyOn(handle, 'close');
  await expect(readFileWithinBase64Limit(file, 4)).rejects.toThrow(
    'regular file',
  );
  expect(fs.open).toHaveBeenCalledWith(
    file,
    constants.O_RDONLY | constants.O_NONBLOCK,
  );
  expect(read).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});

// 【補足】元のエラー（中断 or 読み込み失敗）の後、後始末の close まで失敗した場合でも、
// 呼び出し元には close の失敗ではなく「元のエラー」そのもの（toBe で同一オブジェクト）が届くこと。
// 後始末のエラーで本当の原因が上書きされると、ユーザーがキャンセルしたのにエラー表示される等の誤動作になる。
it.each(['abort', 'read'])(
  'preserves the %s error when closing also fails',
  async (kind) => {
    const file = join(directory, 'media');
    await fs.writeFile(file, 'abc');
    const handle = await fs.open(file, 'r');
    vi.spyOn(fs, 'open').mockResolvedValueOnce(handle);
    const controller = new AbortController();
    const failure =
      kind === 'abort'
        ? new DOMException('cancelled', 'AbortError')
        : new Error('read failure');
    vi.spyOn(handle, 'read').mockImplementationOnce(async () => {
      if (kind === 'abort') controller.abort(failure);
      throw failure;
    });
    const close = handle.close.bind(handle);
    vi.spyOn(handle, 'close').mockImplementationOnce(async () => {
      await close();
      throw new Error('close failure');
    });
    await expect(
      readFileWithinBase64Limit(file, 4, controller.signal),
    ).rejects.toBe(failure);
  },
);
