/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Entry, ZipFile } from 'yauzl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { extractZipArchive } from './zip-extraction.js';

// 【補足】このファイルの役割: packages/core/src/extension/zip-extraction.ts の extractZipArchive() の安全性テスト。
// 拡張機能の .zip を展開する際の防御（Zip Bomb 等のリソース上限、特殊ファイル、Zip Slip＝展開先外への書き込み、
// 既存シンボリックリンク経由の書き込み、エラーメッセージの無害化）を検証する。
// 本体の呼び出し元: packages/core/src/extension/github.ts の extractFile()、managed-package.ts 等（enforceResourceLimits: true）。
// 実際の ZIP ファイルは使わず、yauzl の ZipFile を EventEmitter で偽装して任意のエントリを 1 件流し込む。

// 【補足】vi.mock のファクトリはファイル先頭に巻き上げ（hoist）られて import より先に実行されるため、
// そこから参照する mockOpen も vi.hoisted() で同じく先に作っておく必要がある。
const mockOpen = vi.hoisted(() => vi.fn());

// 【補足】yauzl.open をモック化し、各テストで用意した偽の ZipFile をコールバックで返すようにする。
vi.mock('yauzl', () => ({ open: mockOpen }));

// 【補足】各テストの共通パターン:
//   1. 偽 ZipFile の readEntry() が呼ばれたら 'entry' イベントで細工したエントリを 1 件発行する。
//   2. close() が呼ばれたら 'close' イベントを発行する（本体はこれで終了を検知する）。
//   3. 展開が reject されること、および展開先の外や危険な場所にファイル/ディレクトリが作られていないことを確認する。
describe('extractZipArchive', () => {
  let tempDir: string;

  afterEach(async () => {
    vi.clearAllMocks();
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
  });

  // 【補足】enforceResourceLimits: true（managed パッケージのインストール時に使われる）での事前拒否を検証する。
  //   - ケース 1: 宣言された展開後サイズが上限 MAX_ARCHIVE_EXPANDED_BYTES（1 GiB）を 1 バイト超える → Zip Bomb 対策で拒否。
  //   - ケース 2: externalFileAttributes の上位 16bit が 0x1000（UNIX の FIFO＝名前付きパイプ）→ 特殊ファイルとして拒否。
  // versionMadeBy の 3 << 8 は「UNIX で作成された ZIP」を表し、外部属性を UNIX の st_mode として解釈させるための設定。
  // openReadStream が呼ばれない＝中身を読む前のメタデータ段階で拒否していることも確認する。`%#` はテスト名に添字を埋め込む書式。
  it.each([
    { uncompressedSize: 1024 ** 3 + 1, externalFileAttributes: 0 },
    { uncompressedSize: 0, externalFileAttributes: 0x1000 << 16 },
  ])(
    'rejects Managed resource excess and special entries before opening content %#',
    async (fields) => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zip-extraction-'));
      const destination = path.join(tempDir, 'destination');
      const zipFile = new EventEmitter() as ZipFile;
      const entry = {
        fileName: 'unsafe',
        versionMadeBy: 3 << 8,
        ...fields,
      } as Entry;
      zipFile.readEntry = vi.fn(() => zipFile.emit('entry', entry));
      zipFile.close = vi.fn(() => zipFile.emit('close'));
      zipFile.openReadStream = vi.fn();
      mockOpen.mockImplementation(
        (
          _file: string,
          _options: unknown,
          callback: (error: Error | null, opened?: ZipFile) => void,
        ) => callback(null, zipFile),
      );
      await expect(
        extractZipArchive(
          path.join(tempDir, 'archive.zip'),
          destination,
          undefined,
          { enforceResourceLimits: true },
        ),
      ).rejects.toThrow();
      expect(zipFile.openReadStream).not.toHaveBeenCalled();
      await expect(fs.stat(path.join(destination, 'unsafe'))).rejects.toThrow();
    },
  );

  // 【補足】Zip Slip 対策: `../../outside.txt` のように展開先の外を指すエントリは 'Out of bound path' で拒否され、
  // 展開先の外にファイルが作られないこと。
  it('rejects entries that escape the destination', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zip-extraction-'));
    const destination = path.join(tempDir, 'destination');
    const zipFile = new EventEmitter() as ZipFile;
    const entry = {
      fileName: '../../outside.txt',
      externalFileAttributes: 0,
      versionMadeBy: 0,
    } as Entry;
    zipFile.readEntry = vi.fn(() => zipFile.emit('entry', entry));
    zipFile.close = vi.fn(() => zipFile.emit('close'));
    mockOpen.mockImplementation(
      (
        _file: string,
        _options: unknown,
        callback: (error: Error | null, opened?: ZipFile) => void,
      ) => callback(null, zipFile),
    );

    await expect(
      extractZipArchive(path.join(tempDir, 'archive.zip'), destination),
    ).rejects.toThrow('Out of bound path');
    await expect(fs.stat(path.join(tempDir, 'outside.txt'))).rejects.toThrow();
  });

  // 【補足】展開先に既に存在するシンボリックリンク（destination/link → outside）を経由して
  // `link/sub/file.txt` を作ろうとすると、リンク先（展開先の外）にディレクトリを作らずに拒否すること。
  // Windows ではシンボリックリンク作成に特権が要るため、it.runIf で非 Windows のときだけ実行する。
  it.runIf(process.platform !== 'win32')(
    'does not create directories through an existing symbolic link',
    async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zip-extraction-'));
      const destination = path.join(tempDir, 'destination');
      const outside = path.join(tempDir, 'outside');
      await fs.mkdir(destination);
      await fs.mkdir(outside);
      await fs.symlink(outside, path.join(destination, 'link'));
      const zipFile = new EventEmitter() as ZipFile;
      const entry = {
        fileName: 'link/sub/file.txt',
        externalFileAttributes: 0,
        versionMadeBy: 0,
      } as Entry;
      zipFile.readEntry = vi.fn(() => zipFile.emit('entry', entry));
      zipFile.close = vi.fn(() => zipFile.emit('close'));
      mockOpen.mockImplementation(
        (
          _file: string,
          _options: unknown,
          callback: (error: Error | null, opened?: ZipFile) => void,
        ) => callback(null, zipFile),
      );

      await expect(
        extractZipArchive(path.join(tempDir, 'archive.zip'), destination),
      ).rejects.toThrow('Refusing to extract through non-directory path');
      await expect(fs.stat(path.join(outside, 'sub'))).rejects.toThrow();
    },
  );

  // 【補足】シンボリックリンク（0xa000）エントリを拒否する際のエラーメッセージで、ファイル名に含まれる改行や
  // ANSI エスケープ（\u001b[31m）が除去され、長さも切り詰められる（300 文字未満）こと。
  // 悪意ある ZIP のファイル名でログや端末表示を偽装・汚染されないための検証。
  // `.then(成功時, 失敗時)` で reject 理由を値として取り出し、その文字列を調べている。
  it('sanitizes and bounds entry names in errors', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zip-extraction-'));
    const destination = path.join(tempDir, 'destination');
    const zipFile = new EventEmitter() as ZipFile;
    const entry = {
      fileName: `bad\n\u001b[31m${'x'.repeat(500)}`,
      externalFileAttributes: 0xa000 << 16,
      versionMadeBy: 3 << 8,
    } as Entry;
    zipFile.readEntry = vi.fn(() => zipFile.emit('entry', entry));
    zipFile.close = vi.fn(() => zipFile.emit('close'));
    mockOpen.mockImplementation(
      (
        _file: string,
        _options: unknown,
        callback: (error: Error | null, opened?: ZipFile) => void,
      ) => callback(null, zipFile),
    );

    const error = await extractZipArchive(
      path.join(tempDir, 'archive.zip'),
      destination,
    ).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    const message = String(error);
    expect(message).not.toContain('\n');
    expect(message).not.toContain('\u001b');
    expect(message.length).toBeLessThan(300);
  });
});
