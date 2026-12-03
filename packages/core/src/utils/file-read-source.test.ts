/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mkdtemp,
  open,
  rm,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  readFileHandleBytes,
  digestFileReadSource,
} from './file-read-source.js';
import { detectFileEncoding, detectFileType } from './fileUtils.js';
import {
  readTextContentRangeFromHandle,
  readTextRangeFromHandle,
} from './read-text-range.js';
import { iconvEncode } from './iconvHelper.js';

// 【補足】このファイルの役割: file-read-source.ts の readFileHandleBytes（開済みファイルハンドルから
// 指定サイズのバイト列を読む）と digestFileReadSource（読み込み元の内容の SHA-256 ハッシュを計算する）
// の単体テスト。あわせて fileUtils.ts / read-text-range.ts が同じハンドルを使う際の挙動も確認する。
// 「借用した（borrowed）ハンドル」とは呼び出し側が所有するハンドルのことで、これらの関数は
// 勝手に close したりファイル位置（offset）を動かしたりしてはいけない。
// 検証観点:
// 1. read() が要求より少ないバイト数しか返さない「短い読み込み（short read）」でもループで全部読む
// 2. 位置指定読み込み（positional read）なのでハンドルの現在位置を変えない
// 3. 計測時のサイズ（captured extent）で止まり、後から追記された分は読まない
// 4. 読み込み中に切り詰め（truncate）や I/O 失敗があれば短いハッシュを返さず reject する
// 5. AbortSignal による中断が伝播する
// 6. UTF-16 / UTF-32 / GBK などの文字コードでも行範囲の読み取り結果が正しい
// 実ファイルを一時ディレクトリに作成して検証し、handle.read だけを vi.spyOn で差し替えて障害を再現する。

describe('borrowed file bytes and complete text', () => {
  let directory: string;
  let handle: FileHandle;
  // 【補足】各テストの前に一時ディレクトリへ CRLF 改行のファイルを作り、読み書き可能（'r+'）で開く。
  // 後始末でハンドルを閉じ、ディレクトリごと削除する。
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'file-read-source-'));
    const filePath = join(directory, 'source');
    await writeFile(filePath, 'original\r\nsecond\r\nthird');
    handle = await open(filePath, 'r+');
  });
  afterEach(async () => {
    await handle.close();
    await rm(directory, { recursive: true, force: true });
  });

  // 【補足】read() を「1 回あたり最大 3 バイトしか読まない」ように差し替えて短い読み込みを再現し、
  // それでも全内容を連結して返すことを確認する。その後、位置 null（＝現在位置から）で 1 バイト読むと
  // 先頭の 'o' が返る＝readFileHandleBytes がファイル位置を進めていないことも確認している。
  it('joins short positional reads without changing the file offset', async () => {
    const size = (await handle.stat()).size;
    // 【補足】bind(handle) で this を固定した本物の read を退避し、モック内から呼び出せるようにする。
    const actualRead = handle.read.bind(handle);
    const read = vi
      .spyOn(handle, 'read')
      .mockImplementation((async (
        buffer: Buffer,
        offset: number,
        length: number,
        position: number,
      ) =>
        actualRead(
          buffer,
          offset,
          Math.min(length, 3),
          position,
        )) as typeof handle.read);
    const bytes = await readFileHandleBytes(handle, size);
    read.mockRestore();
    const next = Buffer.alloc(1);
    await handle.read(next, 0, 1, null);
    expect({ content: bytes.toString(), next: next.toString() }).toEqual({
      content: 'original\r\nsecond\r\nthird',
      next: 'o',
    });
  });

  // 【補足】digestFileReadSource も短い読み込み（最大 2 バイト）に耐え、生バイト（CRLF もそのまま）の
  // SHA-256 を正しく計算すること、ファイル位置を動かさず、ハンドルを閉じないことを確認する。
  // try/finally でモックを必ず元に戻す（テスト失敗時に後続処理へ影響させないため）。
  it('hashes the captured raw extent through short positional reads and leaves the borrower open', async () => {
    const stats = await handle.stat();
    const actualRead = handle.read.bind(handle);
    const read = vi
      .spyOn(handle, 'read')
      .mockImplementation((async (
        buffer: Buffer,
        offset: number,
        length: number,
        position: number,
      ) =>
        actualRead(
          buffer,
          offset,
          Math.min(length, 2),
          position,
        )) as typeof handle.read);
    try {
      expect(
        await digestFileReadSource({
          kind: 'descriptor',
          fileHandle: handle,
          stats,
        }),
      ).toBe(
        createHash('sha256')
          .update('original\r\nsecond\r\nthird')
          .digest('hex'),
      );
      const next = Buffer.alloc(1);
      await handle.read(next, 0, 1, null);
      expect(next.toString()).toBe('o');
    } finally {
      read.mockRestore();
    }
    expect((await handle.stat()).size).toBe(stats.size);
  });

  // 【補足】stat 取得後にファイルが 1 バイトに切り詰められた場合は 'changed while hashing' で reject し、
  // read() 自体が失敗した場合はそのエラーで reject することを確認する。途中までのデータで計算した
  // 「短いハッシュ」を返すと、ファイルの変更検知（編集前後の比較など）を誤らせるため。
  // `'descriptor' as const` はリテラル型 'descriptor' として扱わせ、ユニオン型の判別子に合わせる指定。
  it('rejects truncation and read failures during raw hashing instead of returning a shorter digest', async () => {
    const source = {
      kind: 'descriptor' as const,
      fileHandle: handle,
      stats: await handle.stat(),
    };
    await handle.truncate(1);
    await expect(digestFileReadSource(source)).rejects.toThrow(
      'changed while hashing',
    );
    const read = vi
      .spyOn(handle, 'read')
      .mockRejectedValue(new Error('hash read failed'));
    try {
      await expect(digestFileReadSource(source)).rejects.toThrow(
        'hash read failed',
      );
    } finally {
      read.mockRestore();
    }
    expect((await handle.stat()).size).toBe(1);
  });

  // 【補足】サイズ取得後にファイル末尾へ 'APPENDED' を追記しても、読むのは指定サイズまでであり、
  // その後もハンドルが開いたまま（stat が呼べる）であることを確認する。
  it('stops at captured extent after growth and never closes the borrower', async () => {
    const size = (await handle.stat()).size;
    await handle.write(Buffer.from('APPENDED'), 0, 8, size);
    const bytes = await readFileHandleBytes(handle, size);
    const current = await handle.stat();
    expect({ bytes: bytes.toString(), size: current.size }).toEqual({
      bytes: 'original\r\nsecond\r\nthird',
      size: size + 8,
    });
  });

  // 【補足】read() の完了直後に AbortController.abort() を呼び、readFileHandleBytes が中断理由
  // （abort に渡した Error）で reject することを確認する。ユーザーのキャンセルで大きなファイル読み込みを止めるため。
  it('propagates cancellation during a read', async () => {
    const controller = new AbortController();
    const actualRead = handle.read.bind(handle);
    const read = vi.spyOn(handle, 'read').mockImplementation((async (
      buffer: Buffer,
      offset: number,
      length: number,
      position: number,
    ) => {
      const result = await actualRead(buffer, offset, length, position);
      controller.abort(new Error('cancelled-during-read'));
      return result;
    }) as typeof handle.read);
    await expect(
      readFileHandleBytes(handle, 3, controller.signal),
    ).rejects.toThrow('cancelled-during-read');
    read.mockRestore();
  });

  // 【補足】文字コード判定（detectFileEncoding）やファイル種別判定（detectFileType）の途中で I/O が失敗した場合、
  // 「バイナリ扱い」「不明な種別」などの結果にすり替えず、元のエラーをそのまま reject することを確認する。
  // 失敗を隠すと、読めなかったファイルを誤った種別として扱ってしまうため。
  it('does not disguise descriptor classification or encoding I/O failures', async () => {
    const failure = new Error('owned descriptor read failed');
    const read = vi.spyOn(handle, 'read').mockRejectedValue(failure);
    const source = {
      kind: 'descriptor' as const,
      fileHandle: handle,
      stats: await handle.stat(),
    };
    try {
      await expect(detectFileEncoding(handle)).rejects.toBe(failure);
      await expect(detectFileType('input.png', source)).rejects.toBe(failure);
      await expect(detectFileType('input.unknown', source)).rejects.toBe(
        failure,
      );
    } finally {
      read.mockRestore();
    }
  });

  // 【補足】UTF-8 以外の文字コード（BOM 付き UTF-16LE/BE・UTF-32LE、BOM なし GBK）で中国語 3 行のファイルを書き、
  // readTextContentRangeFromHandle で 2 行目（offset: 1、limit: 1 行）だけを読むと、正しくデコードされた
  // 行内容・総行数・改行コード（crlf）が返ることを確認する。
  // 一方、UTF-8 前提の readTextRangeFromHandle は BOM 付きの非 UTF-8 ファイルを 'non-UTF-8' エラーで拒否する。
  // 入れ子の三項演算子は、文字コードごとに先頭へ付ける BOM（バイト順マーク）を選んでいるだけ。
  it.each(['utf16-le', 'utf16-be', 'utf32-le', 'gbk'])(
    'preserves small %s range semantics',
    async (encoding) => {
      const content =
        '你好世界这是中文内容用于测试编码检测\r\n第二行包含足够多的中文用于编码识别\r\n第三行';
      const bytes = iconvEncode(content, encoding);
      const bom =
        encoding === 'utf16-le'
          ? Buffer.from([0xff, 0xfe])
          : encoding === 'utf16-be'
            ? Buffer.from([0xfe, 0xff])
            : encoding === 'utf32-le'
              ? Buffer.from([0xff, 0xfe, 0, 0])
              : Buffer.alloc(0);
      await handle.truncate(0);
      await handle.write(
        Buffer.concat([bom, bytes]),
        0,
        bom.length + bytes.length,
        0,
      );
      const request = {
        fileSize: bom.length + bytes.length,
        maxScanBytes: bom.length + bytes.length,
        maxOutputBytes: 4096,
        offset: 1,
        limit: 1,
      };
      const result = await readTextContentRangeFromHandle(handle, request);
      expect(result).toMatchObject({
        content: '第二行包含足够多的中文用于编码识别\r',
        originalLineCount: 3,
        originalLineCountExact: true,
        lineEnding: 'crlf',
        truncatedByBytes: false,
      });
      if (bom.length > 0)
        await expect(readTextRangeFromHandle(handle, request)).rejects.toThrow(
          'non-UTF-8',
        );
    },
  );
});
