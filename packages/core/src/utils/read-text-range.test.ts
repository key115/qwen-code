/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { iconvEncode } from './iconvHelper.js';
import {
  CursorNotAtLineBoundaryError,
  LargeNonUtf8TextError,
  detectLineEndingFromContent,
  readTextCursorWindowFromHandle,
  readTextRange,
  readTextRangeFromHandle,
  type ReadTextCursorWindowRequest,
  type ReadTextRangeRequest,
} from './read-text-range.js';

// 【補足】このファイルの役割: read-text-range.ts（テキストファイルの一部だけを上限付きで読む関数群）の単体テスト。
// read_file ツール（utils/fileUtils.ts）や services/fileSystemService.ts が、巨大なログファイル等を
// 全体読み込みせずにページ単位で LLM に渡すために使う仕組みを検証する。テストの柱は次のとおり:
//   1. readTextRange / readTextRangeFromHandle（行番号 offset/limit で読む）:
//      小さいファイルの高速経路と大きいファイル（10 MiB 以上）のストリーム経路の両方で、
//      行の切り出し・総行数（originalLineCount と、それが正確かを示す originalLineCountExact）・
//      出力バイト上限での切り詰め（truncatedByBytes）・BOM/CRLF・非 UTF-8 拒否・中断（abort）を確認する。
//   2. readTextCursorWindowFromHandle（バイトオフセットのカーソルで読む）:
//      nextOffset を辿ってページ送りしたとき、ファイルを欠落・重複なく再構成できること、無限ループしないこと、
//      ページをまたいでも改行コード判定（lineEnding）が一貫することを確認する。
//   3. detectLineEndingFromContent（文字列の改行コード判定）。
// モックはほぼ使わず、OS の一時ディレクトリに実ファイルを書いて実際の I/O で検証する。
// 一部のテストだけ FileHandle の read を差し替えたり（偽ハンドル）、vi.spyOn で read 呼び出しを監視したりして、
// 「どの位置をどれだけ読んだか」を確認している。

const CHUNK = 512 * 1024; // streaming read chunk (highWaterMark) （ストリーム読み取りのチャンクサイズ = highWaterMark。512 KiB）
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

// 【補足】'line-1 xxx…' のような約 190 バイトの行を lineCount 行つないだテスト用テキストを作る。
// 65,000 行で約 12 MB になり、高速経路の上限（10 MiB）を超えてストリーム経路を通らせるのに使う。
function largeUtf8Lines(lineCount: number, separator = '\n'): string {
  return Array.from(
    { length: lineCount },
    (_, index) => `line-${index + 1} ${'x'.repeat(180)}`,
  ).join(separator);
}

// A fresh temp dir per test. Handles from open() are closed after the test.
// テストごとに新しい一時ディレクトリを用意する。open() で開いたハンドルはテスト後に閉じる。
// 【補足】describe 直下で呼ぶと beforeEach/afterEach を登録し、writeFile（ファイル作成してパスを返す）と
// open（作成して読み取り専用で開き、ハンドル・サイズ・パスを返す）の 2 つのヘルパーを返す。
// ハンドルを閉じ忘れると Windows で一時ディレクトリが削除できない等の問題になるため、ここで一括管理している。
function useTempDir(prefix: string) {
  let tempDir = '';
  const handles: fs.FileHandle[] = [];
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  });
  afterEach(async () => {
    for (const fh of handles.splice(0)) await fh.close();
    await fs.rm(tempDir, { recursive: true, force: true });
  });
  async function writeFile(name: string, data: string | Buffer) {
    const filePath = path.join(tempDir, name);
    await fs.writeFile(filePath, data);
    return filePath;
  }
  async function open(name: string, data: string | Buffer) {
    const filePath = await writeFile(name, data);
    const fh = await fs.open(filePath, 'r');
    handles.push(fh);
    return { fh, size: (await fh.stat()).size, filePath };
  }
  return { writeFile, open };
}

describe('readTextRange', () => {
  const tmp = useTempDir('read-text-range-');

  // 【補足】range: パス指定版 readTextRange を短く呼ぶためのヘルパー。extra で signal や maxScanBytes を追加できる。
  const range = (
    filePath: string,
    offset: number,
    limit: number,
    maxOutputBytes: number,
    extra?: Partial<ReadTextRangeRequest>,
  ) =>
    readTextRange({ path: filePath, offset, limit, maxOutputBytes, ...extra });

  // Scanning is uncapped unless maxScanBytes is given.
  // maxScanBytes を指定しない限り、スキャン量に上限は設けない。
  // 【補足】fromHandle: 呼び出し元が開いたハンドルを使う readTextRangeFromHandle のヘルパー（常にストリーム経路）。
  const fromHandle = (
    fh: fs.FileHandle,
    offset: number,
    limit: number,
    fileSize: number,
    maxOutputBytes: number,
    maxScanBytes = Number.MAX_SAFE_INTEGER,
  ) =>
    readTextRangeFromHandle(fh, {
      offset,
      limit,
      fileSize,
      maxOutputBytes,
      maxScanBytes,
    });

  // `content` is exactly one line per marker, each containing it.
  // `content` がマーカーと同じ数の行からなり、各行がそれぞれのマーカーを含むことを検証する。
  // 【補足】expectSize: テスト後にハンドルのファイルサイズが変わっていない（読み取りでファイルを壊していない）ことの確認用。
  const expectLines = (content: string, ...markers: string[]) =>
    expect(content.split('\n')).toEqual(
      markers.map((marker) => expect.stringContaining(marker)),
    );

  const expectSize = (fh: fs.FileHandle, size: number) =>
    expect(fh.stat()).resolves.toMatchObject({ size });

  // 【補足】高速経路（小さいファイル）でも String.split('\n') と同じ行数の数え方になることを確認する。
  // 空ファイルは 1 行、'a\n' は末尾の空行を含めて 2 行と数える。
  it('preserves split newline semantics on the fast path', async () => {
    const emptyPath = await tmp.writeFile('empty.txt', '');
    await expect(range(emptyPath, 0, 10, 100)).resolves.toMatchObject({
      content: '',
      originalLineCount: 1,
      truncatedByBytes: false,
    });

    const trailingPath = await tmp.writeFile('trailing.txt', 'a\n');
    await expect(range(trailingPath, 0, 10, 100)).resolves.toMatchObject({
      content: 'a\n',
      originalLineCount: 2,
      truncatedByBytes: false,
    });
  });

  // 【補足】ストリーム経路では要求範囲を読み終えた時点で読み取りを打ち切るため、総行数はその時点までの数
  // （正確でない: originalLineCountExact=false）になる。ファイル全体を読まずに済ませるための設計。
  it('streams a large UTF-8 file and returns the requested range', async () => {
    const filePath = await tmp.writeFile('large.log', largeUtf8Lines(65_000));
    const result = await range(filePath, 42_000, 3, 10_000);

    expectLines(result.content, 'line-42001', 'line-42002', 'line-42003');
    expect(result.originalLineCount).toBeGreaterThanOrEqual(42_004);
    expect(result.originalLineCount).toBeLessThan(65_000);
    expect(result.originalLineCountExact).toBe(false);
    expect(result.encoding).toBe('utf-8');
    expect(result.bom).toBe(false);
    expect(result.truncatedByBytes).toBe(false);
  });

  // 【補足】ハンドル版は小さいファイルでも常にストリーム経路を通る（read が CHUNK サイズのバッファで呼ばれることで確認）。
  // EOF より先の範囲を要求すると空文字になり、最後まで読んだので総行数は正確（Exact=true）になる。
  it('streams a requested range from a caller-owned file handle', async () => {
    const { fh, size } = await tmp.open('handle.log', largeUtf8Lines(2_000));
    const readSpy = vi.spyOn(fh, 'read');
    const result = await fromHandle(fh, 1_500, 3, size, 10_000);

    expectLines(result.content, 'line-1501', 'line-1502', 'line-1503');
    expect(result.originalLineCountExact).toBe(false);

    const beyondEof = await fromHandle(fh, 10_000, 3, size, 10_000);
    expect(beyondEof.content).toBe('');
    expect(beyondEof.originalLineCount).toBe(2_000);
    expect(beyondEof.originalLineCountExact).toBe(true);
    await expectSize(fh, size);
    expect(
      readSpy.mock.calls.some(
        ([buffer]) => Buffer.isBuffer(buffer) && buffer.length === CHUNK,
      ),
    ).toBe(true);
  });

  // 【補足】偽の FileHandle（read を vi.fn で自作）を使い、最初の読み取り後にファイルが伸びた状況を再現する。
  // 確認点は 2 つ: (1) 渡した fileSize（スナップショット）を超える位置は読まない、
  // (2) チャンク用バッファを毎回確保せず同じ Buffer を使い回している（メモリ確保の削減）。
  it('bounds handle reads to the supplied snapshot and reuses the chunk buffer', async () => {
    const original = Buffer.from(`${'x'.repeat(99)}\n`.repeat(7_000));
    let current = original;
    let appended = false;
    const streamBuffers: Buffer[] = [];
    const streamReads: Array<{ position: number; length: number }> = [];
    const fileHandle = {
      stat: async () => ({ size: original.length }),
      read: vi.fn(
        async (
          buffer: Buffer,
          offset: number,
          length: number,
          position: number,
        ) => {
          const available = Math.max(0, current.length - position);
          const bytesRead = Math.min(length, available);
          current.copy(buffer, offset, position, position + bytesRead);
          if (buffer.length === CHUNK) {
            streamBuffers.push(buffer);
            streamReads.push({ position, length });
            if (!appended) {
              appended = true;
              current = Buffer.concat([
                current,
                Buffer.from('APPENDED-AFTER-OPEN\n'),
              ]);
            }
          }
          return { bytesRead, buffer };
        },
      ),
    } as unknown as fs.FileHandle;

    const result = await fromHandle(
      fileHandle,
      7_000,
      1,
      original.length,
      10_000,
    );

    expect(result.content).toBe('');
    expect(streamBuffers.length).toBeGreaterThan(1);
    expect(streamBuffers.every((buffer) => buffer === streamBuffers[0])).toBe(
      true,
    );
    expect(
      streamReads.every(
        ({ position, length }) => position + length <= original.length,
      ),
    ).toBe(true);
  });

  // 【補足】10 MiB より先にある行でも読めること、出力が maxOutputBytes（256 バイト）で切り詰められ、
  // 切り詰めで文字化け（U+FFFD 置換文字）が生じないことを確認する。
  it('reads a handle-bound range beyond 10 MiB with a byte cap', async () => {
    const content = largeUtf8Lines(65_000);
    const marker = 'line-60001';
    expect(
      Buffer.byteLength(content.slice(0, content.indexOf(marker))),
    ).toBeGreaterThan(10 * 1024 * 1024);
    const { fh, size } = await tmp.open('deep-handle.log', content);
    const result = await fromHandle(fh, 60_000, 3, size, 256);

    expect(result.content).toMatch(/^line-60001 /);
    expect(Buffer.byteLength(result.content)).toBeLessThanOrEqual(256);
    expect(result.content).not.toContain('\uFFFD');
    expect(result.truncatedByBytes).toBe(true);
    expect(result.originalLineCountExact).toBe(false);
    await expectSize(fh, size);
  });

  // 【補足】文字コード判定は先頭 8 KiB 程度のサンプルで行う。サンプルの境界で絵文字（4 バイト）が途中で切れても、
  // 「不正な UTF-8」と誤判定して拒否しないことを確認する。
  it('accepts handle-bound UTF-8 when the encoding sample splits an emoji', async () => {
    const firstLine = `${'a'.repeat(8191)}🙂`;
    const { fh, size } = await tmp.open(
      'split-encoding-sample.log',
      `${firstLine}\n${'b'.repeat(300_000)}`,
    );
    const result = await fromHandle(fh, 0, 1, size, 16_384);

    expect(result.content).toBe(firstLine);
    expect(result.encoding).toBe('utf-8');
    expect(result.content).not.toContain('\uFFFD');
    await expectSize(fh, size);
  });

  // 【補足】読み取り中に別プロセスがファイルへ追記しても（ここでは最初の read の後に appendFile）、
  // 呼び出し時に渡したサイズまでしか読まず、追記分（'APPENDED'）が結果に混ざらないことを確認する。
  it('does not read bytes appended past the supplied handle stats', async () => {
    const { fh, size, filePath } = await tmp.open(
      'growing.log',
      `${'a'.repeat(500_000)}\n${'b'.repeat(50_000)}`,
    );
    let appended = false;
    const boundedHandle = {
      stat: () => fh.stat(),
      read: async (
        buffer: Buffer,
        offset: number,
        length: number,
        position: number,
      ) => {
        const result = await fh.read(buffer, offset, length, position);
        if (!appended && length === CHUNK && position === 0) {
          appended = true;
          await fs.appendFile(filePath, '\nAPPENDED');
        }
        return result;
      },
    } as unknown as fs.FileHandle;

    const result = await fromHandle(boundedHandle, 1, 2, size, 100_000);

    expect(appended).toBe(true);
    expect(result.content).toBe('b'.repeat(50_000));
    expect(result.content).not.toContain('APPENDED');
    expect(result.originalLineCount).toBe(2);
    expect(result.originalLineCountExact).toBe(true);
    await expectSize(fh, size + 9);
  });

  // 【補足】セキュリティ上の確認: ハンドルを開いた後に同じパスへ別ファイルを rename で差し替えても、
  // 開いた時点のファイル（inode）を読み続け、差し替え後の 'secret' 内容を読まない。
  // パスで開き直す実装だと、検査済みのファイルとは別物を読まされる TOCTOU 攻撃の余地が生まれる。
  // Windows では開いているファイルへの rename の挙動が異なるためスキップする。
  it.skipIf(process.platform === 'win32')(
    'reads the pinned inode after the path is replaced underneath it',
    async () => {
      const { fh, size, filePath } = await tmp.open(
        'original.log',
        'safe-one\nsafe-two\nsafe-three\n',
      );
      const replacementPath = await tmp.writeFile(
        'replacement.log',
        'secret-one\nsecret-two\n',
      );
      await fs.rename(replacementPath, filePath);

      const result = await fromHandle(fh, 0, 2, size, 1_024);
      expect(result.content).toBe('safe-one\nsafe-two');
      expect(result.content).not.toContain('secret');
    },
  );

  // 【補足】以下 3 つはスキャン上限（maxScanBytes）のテスト。行番号指定は先頭から改行を数える必要があるため、
  // 深い行を要求すると大量に読むことになる。上限を超えそうなら TextScanBudgetExceededError で拒否し、
  // 呼び出し側にバイトオフセット指定での読み取りを促す。一方、浅い行の要求は上限より大きいファイルでも通す。
  it('refuses a line offset that cannot be reached within maxScanBytes', async () => {
    const filePath = await tmp.writeFile('budget.log', largeUtf8Lines(5_000));
    await expect(
      range(filePath, 4_000, 20, 262_144, { maxScanBytes: 100_000 }),
    ).rejects.toMatchObject({
      name: 'TextScanBudgetExceededError',
      scannedBytes: 100_000,
      maxScanBytes: 100_000,
    });
  });

  it('serves a shallow window from a file far larger than maxScanBytes', async () => {
    const filePath = await tmp.writeFile(
      'budget-head.log',
      largeUtf8Lines(5_000),
    );
    const result = await range(filePath, 0, 3, 262_144, {
      maxScanBytes: 100_000,
    });
    expectLines(result.content, 'line-1 ', 'line-2 ', 'line-3 ');
  });

  it('does not charge a budget failure to a file that ends within it', async () => {
    // The scan reaches EOF on the same chunk that exhausts the budget; the
    // window was fully satisfied, so there is nothing to refuse.
    // Goes through the handle variant purely because that is the one that
    // always streams: this file is far too small to leave the path variant's
    // buffering fast path, and the buffered path never consults the budget.
    // スキャンは、予算（maxScanBytes）を使い切るのと同じチャンクで EOF に到達する。要求ウィンドウは完全に
    // 満たされているので、拒否する理由はない。
    // ハンドル版を使うのは、それが常にストリーム処理する版だからにすぎない: このファイルは小さすぎて、
    // パス版のバッファリング高速経路から外れないし、バッファリング経路は予算を一切参照しない。
    // 【補足】ここでは maxScanBytes にファイルサイズちょうど（size）を渡して境界条件を作っている。
    const { fh, size } = await tmp.open(
      'budget-exact.log',
      largeUtf8Lines(100),
    );
    const result = await fromHandle(fh, 98, 10, size, 262_144, size);

    expectLines(result.content, 'line-99 ', 'line-100 ');
    expect(result.originalLineCount).toBe(100);
    expect(result.originalLineCountExact).toBe(true);
  });

  // 【補足】offset/limit を省略すると先頭から読み、出力上限で打ち切る（truncatedByBytes=true）。
  it('streams a large UTF-8 file from the beginning when no range is provided', async () => {
    const filePath = await tmp.writeFile('large.log', largeUtf8Lines(65_000));
    const result = await readTextRange({
      path: filePath,
      maxOutputBytes: 10_000,
    });

    expect(result.content).toContain('line-1');
    expect(result.content).toContain('line-2');
    expect(result.content).not.toContain('line-65000');
    expect(result.originalLineCount).toBeGreaterThan(1);
    expect(result.originalLineCountExact).toBe(false);
    expect(result.truncatedByBytes).toBe(true);
  });

  it('returns empty content when a large UTF-8 range starts beyond EOF', async () => {
    const filePath = await tmp.writeFile('large.log', largeUtf8Lines(65_000));
    const result = await range(filePath, 100_000, 10, 10_000);

    expect(result.content).toBe('');
    expect(result.originalLineCount).toBe(65_000);
    expect(result.originalLineCountExact).toBe(true);
    expect(result.truncatedByBytes).toBe(false);
  });

  it('preserves CRLF content and line-ending metadata for large files', async () => {
    const filePath = await tmp.writeFile(
      'crlf.log',
      largeUtf8Lines(65_000, '\r\n'),
    );
    const result = await range(filePath, 1, 2, 10_000);

    expect(result.content).toContain('\r\n');
    expect(result.content.split('\n')[0]).toMatch(/\r$/);
    expect(result.lineEnding).toBe('crlf');
    expect(result.originalLineCount).toBeGreaterThanOrEqual(4);
    expect(result.originalLineCount).toBeLessThan(65_000);
    expect(result.originalLineCountExact).toBe(false);
  });

  // 【補足】'\r' がチャンク末尾、'\n' が次チャンク先頭に分かれた場合でも CRLF と判定できることを確認する
  // （チャンク単位で独立に判定すると見逃す境界ケース）。11 MiB の詰め物でストリーム経路を強制している。
  it('detects CRLF when the pair crosses a stream chunk boundary', async () => {
    const body = Buffer.concat([
      Buffer.from(`${'a'.repeat(CHUNK - 1)}\r`),
      Buffer.from('\nsecond\n'),
      Buffer.alloc(11 * 1024 * 1024, 'x'),
    ]);
    const filePath = await tmp.writeFile('split-crlf.log', body);
    const result = await range(filePath, 0, 2, CHUNK + 100);

    expect(result.lineEnding).toBe('crlf');
    expect(result.content).toContain('\r\nsecond');
  });

  // 【補足】nextByteOffset は「次のページをバイトオフセットで再開するためのカーソル」。
  // 読み飛ばした 1 行目がチャンクをまたぐ長さでも、正しいバイト位置が返ることを確認する。
  it('reports the next byte offset when a skipped line spans chunks', async () => {
    const firstLine = 'a'.repeat(CHUNK + 10);
    const { fh, size } = await tmp.open(
      'split-line-offset.log',
      `${firstLine}\nsecond\nthird`,
    );
    const result = await fromHandle(fh, 1, 1, size, 1_024, size);

    expect(result.content).toBe('second');
    expect(result.nextByteOffset).toBe(
      Buffer.byteLength(`${firstLine}\nsecond\n`),
    );
  });

  // 【補足】ちょうど最後の改行で limit に達した場合、続きは無いので nextByteOffset は undefined
  // （EOF を指すカーソルを返して空ページを 1 回余計に読ませない）。
  it('does not report a cursor at EOF when the limit ends on the final newline', async () => {
    const { fh, size } = await tmp.open('exact-page.log', 'first\nsecond\n');
    const result = await fromHandle(fh, 0, 2, size, 1_024, size);

    expect(result.content).toBe('first\nsecond');
    expect(result.nextByteOffset).toBeUndefined();
  });

  // 【補足】BOM（Byte Order Mark: 先頭の EF BB BF）は本文から除き、bom=true のメタデータとして返す。
  // 書き戻し時（edit ツール等）に BOM を復元できるようにするため。
  it('strips UTF-8 BOM from large file content and reports BOM metadata', async () => {
    const filePath = await tmp.writeFile(
      'bom.log',
      Buffer.concat([BOM, Buffer.from(largeUtf8Lines(65_000))]),
    );
    const result = await range(filePath, 0, 1, 10_000);

    expect(result.content.charCodeAt(0)).not.toBe(0xfeff);
    expect(result.content).toContain('line-1');
    expect(result.bom).toBe(true);
    expect(result.encoding).toBe('utf-8');
    expect(result.originalLineCountExact).toBe(false);
  });

  // 【補足】'a🙂b' を 4 バイトで切ると絵文字（4 バイト）の途中になるため、絵文字ごと落として 'a' だけを返す。
  it('does not split a UTF-8 character when byte-truncating', async () => {
    const filePath = await tmp.writeFile('emoji.txt', `a🙂b`);
    const result = await range(filePath, 0, 1, 4);

    expect(result.content).toBe('a');
    expect(result.content).not.toContain('\uFFFD');
    expect(result.truncatedByBytes).toBe(true);
    expect(result.originalLineCountExact).toBe(true);
  });

  // 【補足】ストリーム経路は UTF-8 互換しか扱えないので、大きな GBK（中国語の文字コード）ファイルは
  // 専用の LargeNonUtf8TextError で拒否する（文字化けした内容を LLM に渡さないため）。
  it('rejects large non-UTF-8 files with a targeted error', async () => {
    const gbkLine = iconvEncode('中文日志行\n', 'gbk');
    const repeatCount = Math.ceil((11 * 1024 * 1024) / gbkLine.length);
    const filePath = await tmp.writeFile(
      'gbk.log',
      Buffer.concat(Array.from({ length: repeatCount }, () => gbkLine)),
    );

    await expect(range(filePath, 0, 10, 10_000)).rejects.toThrow(
      LargeNonUtf8TextError,
    );
  });

  // 【補足】先頭サンプル（9 KiB の 'a'）は UTF-8 に見えるが、その後に GBK バイト列が出てくるケース。
  // ストリーム中に不正な UTF-8 を検出したら reason='invalid-utf8' 付きで拒否する。
  it('rejects large files with invalid UTF-8 beyond the encoding sample', async () => {
    const mostlyAsciiThenGbk = Buffer.concat([
      Buffer.alloc(9 * 1024, 'a'),
      iconvEncode('你好', 'gbk'),
      Buffer.alloc(11 * 1024 * 1024, 'b'),
    ]);
    const filePath = await tmp.writeFile('late-gbk.log', mostlyAsciiThenGbk);
    const promise = range(filePath, 0, 500, 20_000);

    await expect(promise).rejects.toThrow(LargeNonUtf8TextError);
    await expect(promise).rejects.toThrow(/invalid UTF-8 byte sequence/);
    await expect(promise).rejects.toMatchObject({ reason: 'invalid-utf8' });
  });

  // 【補足】改行のない 11 MiB の 1 行ファイルでも、出力は maxOutputBytes（1024 バイト）に収まる（メモリを食い潰さない）。
  it('bounds selected output for a large single-line file', async () => {
    const filePath = await tmp.writeFile(
      'single-line.log',
      'x'.repeat(11 * 1024 * 1024),
    );
    const result = await range(filePath, 0, 1, 1024);

    expect(result.content).toBe('x'.repeat(1024));
    expect(result.originalLineCount).toBe(1);
    expect(result.originalLineCountExact).toBe(false);
    expect(result.truncatedByBytes).toBe(true);
  });

  // 【補足】中断（AbortSignal）のテスト。ツール実行をユーザーが Esc 等でキャンセルしたときに読み取りを止めるための仕組み。
  // 1 つ目は呼び出し前に abort 済み、2 つ目は setTimeout(0) でストリーム処理中に abort する。
  it('propagates aborts before reading large files', async () => {
    const filePath = await tmp.writeFile('large.log', largeUtf8Lines(65_000));
    const controller = new AbortController();
    controller.abort();

    await expect(
      range(filePath, 0, 10, 10_000, { signal: controller.signal }),
    ).rejects.toThrow(/abort/i);
  });

  it('propagates aborts while streaming large files', async () => {
    const filePath = await tmp.writeFile('large.log', largeUtf8Lines(80_000));
    const controller = new AbortController();
    const promise = range(filePath, 70_000, 10, 10_000, {
      signal: controller.signal,
    });

    setTimeout(() => controller.abort(), 0);

    await expect(promise).rejects.toThrow(/abort/i);
  });
});

// 【補足】バイトオフセット（カーソル）指定の読み取り。行番号指定だと毎回先頭から改行を数えるため
// ページ送り全体で O(n²) になるが、前回の nextOffset から読めば 1 ページ O(1) で済む。
// ここでは「カーソルは常に行頭を指す」「ページを繋げると元ファイルに戻る」「必ず前進して終わる」
// 「改行コード（lineEnding）判定がページ間で一貫する」という不変条件を中心に検証する。
describe('readTextCursorWindowFromHandle', () => {
  const tmp = useTempDir('text-cursor-');

  // Output and snap budgets default to 1 KiB.
  // 出力上限と行頭補正（snap）の上限は、既定でどちらも 1 KiB とする。
  const win = (
    fh: fs.FileHandle,
    fileSize: number,
    startOffset: number,
    opts: Partial<ReadTextCursorWindowRequest> = {},
  ) =>
    readTextCursorWindowFromHandle(fh, {
      startOffset,
      fileSize,
      maxOutputBytes: 1_024,
      maxSnapBytes: 1_024,
      ...opts,
    });

  /** Page to exhaustion, returning the pages and the byte spans they covered. （最後までページ送りし、各ページの内容と、それぞれが占めたバイト範囲を返す。） */
  // 【補足】nextOffset が undefined になるまで読み進める。各ページで nextOffset が前進していることも検証し、
  // guard（最大 10,000 回）を超えたら「ページ送りが終わらない」として失敗させる（無限ループ検出）。
  async function pageAll(
    fh: fs.FileHandle,
    fileSize: number,
    opts: { limit?: number; maxOutputBytes?: number } = {},
  ): Promise<{ pages: string[]; spans: Array<[number, number]> }> {
    const pages: string[] = [];
    const spans: Array<[number, number]> = [];
    let offset = 0;
    for (let guard = 0; guard < 10_000; guard++) {
      const page = await win(fh, fileSize, offset, {
        limit: opts.limit ?? 3,
        maxOutputBytes: opts.maxOutputBytes ?? 262_144,
        maxSnapBytes: 1_048_576,
      });
      pages.push(page.content);
      spans.push([page.startOffset, page.nextOffset ?? fileSize]);
      if (page.nextOffset === undefined) return { pages, spans };
      expect(page.nextOffset).toBeGreaterThan(offset);
      offset = page.nextOffset;
    }
    throw new Error('paging did not terminate');
  }

  it('reconstructs the file exactly from the spans it reports', async () => {
    const body = Array.from(
      { length: 200 },
      (_, i) => `line-${i} ${'x'.repeat(i % 40)}`,
    ).join('\n');
    const { fh, size, filePath } = await tmp.open('span.log', body);
    const { spans } = await pageAll(fh, size);
    // Spans must tile [0, size) with no gap and no overlap.
    // 各ページのバイト範囲は [0, size) を隙間も重なりもなく敷き詰めなければならない。
    // 【補足】さらに各範囲の生バイトを連結すると元ファイルと完全一致する（欠落・重複がない）ことを確認する。
    expect(spans[0][0]).toBe(0);
    for (let i = 1; i < spans.length; i++) {
      expect(spans[i][0]).toBe(spans[i - 1][1]);
    }
    expect(spans[spans.length - 1][1]).toBe(size);

    const raw = await fs.readFile(filePath);
    const rebuilt = spans
      .map(([from, to]) => raw.subarray(from, to).toString('utf8'))
      .join('');
    expect(rebuilt).toBe(body);
  });

  it('round-trips content when pages are rejoined with a newline', async () => {
    // No trailing newline: `content` drops the terminator of its last line,
    // matching the line-addressed readers, so a page boundary that lands
    // exactly on EOF would otherwise swallow the file's final newline. Byte
    // spans, asserted above, are the lossless reassembly path.
    // 末尾に改行のないファイルを使う: `content` は行番号指定リーダーと同様に最終行の改行を落とすので、
    // ページ境界がちょうど EOF に重なると、ファイル末尾の改行が失われてしまうため。
    // 損失なく再構成する手段は、上のテストで検証したバイト範囲のほうである。
    const body = 'alpha\nbeta\ngamma\ndelta';
    const { fh, size } = await tmp.open('join.log', body);
    const { pages } = await pageAll(fh, size, { limit: 2 });
    expect(pages.join('\n')).toBe(body);
  });

  // 【補足】1 ページで EOF まで読み切る場合は、split と同じく末尾の改行を残す。
  it('preserves a trailing newline as split semantics do', async () => {
    const { fh, size } = await tmp.open('trailing.log', 'a\nb\n');
    const page = await win(fh, size, 0);
    expect(page.content).toBe('a\nb\n');
    expect(page.nextOffset).toBeUndefined();
  });

  // 【補足】行の途中を指すオフセットが渡されたら、次の行頭まで進めて（snap）から読む。
  it('snaps a mid-line offset forward to the next line start', async () => {
    const { fh, size } = await tmp.open('snap.log', 'alpha\nbeta\ngamma\n');
    const page = await win(fh, size, 2, { limit: 1 }); // 2 is inside "alpha" （2 は "alpha" の途中）
    expect(page.startOffset).toBe(6);
    expect(page.content).toBe('beta');
  });

  // 【補足】maxSnapBytes 以内に改行が見つからなければ CursorNotAtLineBoundaryError（不正なカーソル扱い）。
  // 巨大な 1 行ファイルに手書きのオフセットを渡されて際限なくスキャンするのを防ぐ。
  it('refuses a mid-line offset when no line break is within maxSnapBytes', async () => {
    const { fh, size } = await tmp.open('one-line.log', 'x'.repeat(5_000));
    await expect(
      win(fh, size, 10, { maxSnapBytes: 64 }),
    ).rejects.toBeInstanceOf(CursorNotAtLineBoundaryError);
  });

  // 【補足】1 行が出力上限より長い場合でも、その行を切り詰めて返し、カーソルを次の行へ進める
  // （同じ位置で足踏みして無限ループにならない）。
  it('makes progress when a single line exceeds maxOutputBytes', async () => {
    const { fh, size } = await tmp.open(
      'long-line.log',
      `${'y'.repeat(5_000)}\ntail\n`,
    );
    const first = await win(fh, size, 0, { maxOutputBytes: 100 });
    expect(first.truncatedByBytes).toBe(true);
    expect(first.content).toBe('y'.repeat(100));
    // The cursor skips to the start of the *next* line rather than stopping
    // mid-line. Resuming mid-line would make the following call snap forward
    // and silently drop the rest of this line at the page seam; skipping it
    // here loses the same bytes but says so via `truncatedByBytes`.
    // カーソルは行の途中で止まらず、*次の*行の先頭まで飛ぶ。行の途中から再開すると、次の呼び出しが前方へ
    // snap してしまい、ページの継ぎ目でこの行の残りを黙って捨てることになる。ここで読み飛ばしても失うバイトは
    // 同じだが、`truncatedByBytes` によってそのことを明示できる。
    expect(first.nextOffset).toBe(5_001);

    const second = await win(fh, size, first.nextOffset!);
    expect(second.startOffset).toBe(5_001);
    expect(second.content).toBe('tail\n');
  });

  // 【補足】2 MiB の巨大な行の先頭 100 バイトだけが必要なとき、512 KiB のチャンクを丸ごと何度も読み込まない
  // （read 呼び出しの length 引数 call[3] に CHUNK が現れない）ことを spy で確認する。無駄な I/O の抑制。
  it('stops decoding an oversized line before reading the next full chunk', async () => {
    const { fh, size } = await tmp.open(
      'bounded-line.log',
      `${'z'.repeat(2 * 1024 * 1024)}\ntail\n`,
    );
    const readSpy = vi.spyOn(fh, 'read');
    const page = await win(fh, size, 0, { maxOutputBytes: 100 });

    expect(page.content).toBe('z'.repeat(100));
    expect(page.nextOffset).toBe(2 * 1024 * 1024 + 1);
    const readCalls = readSpy.mock.calls as unknown as ReadonlyArray<
      readonly unknown[]
    >;
    expect(readCalls.map((call) => call[3])).not.toContain(CHUNK);
  });

  // 【補足】このリーダーが発行するカーソル（nextOffset）は常に行頭なので、返したカーソルで再開すると
  // startOffset が要求どおりになる。300 文字の行 + 'short' の 2 行なら開始位置は [0, 301] の 2 ページ。
  it('mints only line-start cursors, so paging never straddles a line', async () => {
    const { fh, size } = await tmp.open(
      'seam.log',
      `${'q'.repeat(300)}\nshort\n`,
    );
    let offset = 0;
    const starts: number[] = [];
    for (let i = 0; i < 10; i++) {
      const page = await win(fh, size, offset, {
        maxOutputBytes: 40,
        maxSnapBytes: 4_096,
      });
      starts.push(page.startOffset);
      // A cursor that already points at a line start needs no snapping, so
      // the reader begins exactly where it was told to.
      // 既に行頭を指しているカーソルは補正（snap）不要なので、リーダーは指示された位置ちょうどから読み始める。
      expect(page.startOffset).toBe(offset);
      if (page.nextOffset === undefined) break;
      offset = page.nextOffset;
    }
    expect(starts).toEqual([0, 301]);
  });

  it('does not split a multibyte character when truncating', async () => {
    const { fh, size } = await tmp.open(
      'multibyte.log',
      `${'中'.repeat(50)}\n`,
    );
    // Two 3-byte chars fit in 7 bytes, the third does not.
    // 3 バイト文字（'中'）は 7 バイトに 2 文字まで入り、3 文字目は入らない。
    const page = await win(fh, size, 0, { maxOutputBytes: 7 });
    expect(page.content).toBe('中中');
    expect(page.content).not.toContain('\uFFFD');
    expect(page.truncatedByBytes).toBe(true);
    // The file is a single line, so skipping its dropped remainder lands at
    // EOF and there is no next page.
    // このファイルは 1 行だけなので、捨てた残りを読み飛ばすと EOF に達し、次のページは存在しない。
    expect(page.nextOffset).toBeUndefined();
  });

  // 【補足】上限 1 バイトでは 3 バイト文字が 1 文字も入らず content は空だが、それでもカーソルは前進する
  // （空ページを返し続けて無限ループにならない）。
  it('advances when no multibyte character fits in maxOutputBytes', async () => {
    const { fh, size } = await tmp.open('tiny-budget.log', '中\nnext\n');
    const first = await win(fh, size, 0, { maxOutputBytes: 1 });
    expect(first.content).toBe('');
    expect(first.truncatedByBytes).toBe(true);
    expect(first.nextOffset).toBe(Buffer.byteLength('中\n'));
    expect(first.nextOffset).toBeGreaterThan(first.startOffset);

    const second = await win(fh, size, first.nextOffset!);
    expect(second.content).toBe('next\n');
  });

  it('ends paging after truncating a final line without a newline', async () => {
    const { fh, size } = await tmp.open(
      'unterminated-long-line.log',
      'x'.repeat(5_000),
    );
    const page = await win(fh, size, 0, { maxOutputBytes: 100 });
    expect(page.content).toBe('x'.repeat(100));
    expect(page.truncatedByBytes).toBe(true);
    expect(page.nextOffset).toBeUndefined();
  });

  // 【補足】オフセットは BOM を含むファイル先頭からの絶対位置。2 ページ目以降も bom=true を報告する。
  it('reports the BOM and keeps offsets absolute across pages', async () => {
    const { fh, size } = await tmp.open(
      'bom.log',
      Buffer.concat([BOM, Buffer.from('one\ntwo\nthree\n')]),
    );
    const first = await win(fh, size, 0, { limit: 1 });
    expect(first.bom).toBe(true);
    expect(first.content).toBe('one');
    expect(first.nextOffset).toBe(7); // 3 BOM bytes + "one\n" （BOM の 3 バイト + "one\n" の 4 バイト）

    const second = await win(fh, size, first.nextOffset!, { limit: 1 });
    expect(second.bom).toBe(true);
    expect(second.content).toBe('two');
  });

  // 【補足】CRLF ファイルでは各行末の '\r' を本文に残す（'\n' だけで分割する）。書き戻し時に改行コードを保つため。
  it('keeps CRLF terminators in the returned text', async () => {
    const { fh, size } = await tmp.open('crlf.log', 'one\r\ntwo\r\n');
    const page = await win(fh, size, 0, { limit: 1 });
    expect(page.content).toBe('one\r');
    expect(page.lineEnding).toBe('crlf');
    expect(page.nextOffset).toBe(5);
  });

  it('seeds an unterminated tail page from the terminator it resumes after', async () => {
    // The tail page of 'aa\r\nbb' holds only 'bb' — no terminator to test —
    // so without the byte pair before the window it would report 'lf' while
    // the first page reported 'crlf' for the same file.
    // 'aa\r\nbb' の末尾ページには 'bb' しかなく、判定に使える改行が無い。そのため、ウィンドウ直前の 2 バイトを
    // 参照しなければ、同じファイルなのに 1 ページ目は 'crlf'、末尾ページは 'lf' と報告してしまう。
    // 【補足】「seed（種）」= 判定の初期値をウィンドウ直前の改行コードから与えること。
    const crlf = await tmp.open('crlf-no-final.log', 'aa\r\nbb');
    const first = await win(crlf.fh, crlf.size, 0, { limit: 1 });
    expect(first.content).toBe('aa\r');
    expect(first.lineEnding).toBe('crlf');
    expect(first.nextOffset).toBe(4);

    const tail = await win(crlf.fh, crlf.size, first.nextOffset!);
    expect(tail.content).toBe('bb');
    expect(tail.nextOffset).toBeUndefined();
    expect(tail.lineEnding).toBe('crlf');

    // The LF counterpart stays 'lf': the peek only confirms a CRLF pair.
    // LF 版は 'lf' のまま: 直前の覗き見（peek）は CRLF の組を確認するだけである。
    const lf = await tmp.open('lf-no-final.log', 'aa\nbb');
    const lfTail = await win(lf.fh, lf.size, 3);
    expect(lfTail.content).toBe('bb');
    expect(lfTail.lineEnding).toBe('lf');
  });

  it('seeds from the snapped offset, not the requested one', async () => {
    // The request lands between '\r' and '\n'; the reader snaps to the next
    // line start and must seed from there. Seeding from the raw request would
    // probe 'a','\r' instead of the CRLF pair and misreport 'lf'.
    // 要求位置が '\r' と '\n' の間にある。リーダーは次の行頭へ snap し、そこを基準に seed しなければならない。
    // 生の要求位置から seed すると、CRLF の組ではなく 'a','\r' を調べてしまい、誤って 'lf' と報告する。
    const { fh, size } = await tmp.open('crlf-snap.log', 'aa\r\nbb');
    const page = await win(fh, size, 3); // between the '\r' and the '\n' （'\r' と '\n' の間）
    expect(page.startOffset).toBe(4);
    expect(page.content).toBe('bb');
    expect(page.lineEnding).toBe('crlf');
  });

  it('seeds at the minimum probe offset', async () => {
    // startOffset 2 is the earliest window that can probe — bytes 0-1 are the
    // terminator itself. Anything stricter skips the only line-ending evidence
    // the tail page of '\r\nbb' has.
    // startOffset 2 は直前を調べられる最も早いウィンドウである — 0〜1 バイト目が改行そのものだから。
    // これより厳しい条件（例: 2 より大きい場合だけ調べる）にすると、'\r\nbb' の末尾ページが持つ唯一の
    // 改行コードの手がかりを見落としてしまう。
    const { fh, size } = await tmp.open('crlf-empty-first.log', '\r\nbb');
    const first = await win(fh, size, 0, { limit: 1 });
    expect(first.content).toBe('\r');
    expect(first.nextOffset).toBe(2);

    const tail = await win(fh, size, first.nextOffset!);
    expect(tail.content).toBe('bb');
    expect(tail.lineEnding).toBe('crlf');
  });

  it('counts the terminator a byte-truncated giant line is cut from', async () => {
    // A line longer than one read chunk (512 KiB) reaches the byte cut before
    // its terminator is ever decoded, so the cut cannot test it for '\r'. The
    // re-snap then steps over that terminator; counting it is what keeps this
    // page's lineEnding equal to the next page's, which seeds from the pair.
    // 1 回の読み取りチャンク（512 KiB）より長い行は、改行がデコードされる前にバイト上限で切られるため、
    // 切断時点ではその改行が '\r' 付きかを調べられない。その後の再 snap がその改行をまたぐので、そこで
    // 改行を数えることで、このページの lineEnding が（CRLF の組から seed する）次ページと一致するようになる。
    const { fh, size } = await tmp.open(
      'giant-crlf.log',
      `${'x'.repeat(600 * 1024)}\r\nbb`,
    );
    const first = await win(fh, size, 0, { maxOutputBytes: 100 });
    expect(first.truncatedByBytes).toBe(true);
    expect(first.content).toBe('x'.repeat(100));
    expect(first.nextOffset).toBe(600 * 1024 + 2);
    expect(first.lineEnding).toBe('crlf');

    const second = await win(fh, size, first.nextOffset!);
    expect(second.content).toBe('bb');
    expect(second.lineEnding).toBe('crlf');
  });

  it('does not let a budget-excluded CRLF line flip lineEnding', async () => {
    // "aaa" (3) + sep (1) + "bbb" (3) = 7 <= 8; "ccc\r" would need 7+1+4 = 12 > 8.
    // "aaa"(3) + 区切り(1) + "bbb"(3) = 7 ≦ 8 で収まるが、"ccc\r" まで入れると 7+1+4 = 12 > 8 で入らない。
    // 【補足】出力に含めなかった行の CRLF で、このページの lineEnding が 'crlf' に変わってはいけない。
    const { fh, size } = await tmp.open('crlf-budget.log', 'aaa\nbbb\nccc\r\n');
    const page = await win(fh, size, 0, { maxOutputBytes: 8 });
    expect(page.content).toBe('aaa\nbbb');
    expect(page.lineEnding).toBe('lf');
    expect(page.nextOffset).toBe(8);
  });

  it('returns nothing for an offset at or past EOF', async () => {
    const { fh, size } = await tmp.open('eof.log', 'a\nb\n');
    const page = await win(fh, size, size);
    expect(page.content).toBe('');
    expect(page.nextOffset).toBeUndefined();
  });

  // 【補足】カーソル版はサイズに関係なく非 UTF-8 を拒否する（バイト単位のページ送りで文字化けさせないため）。
  it('refuses a non-UTF-8 file', async () => {
    const gbk = iconvEncode('中文日志\n'.repeat(100), 'gbk');
    const { fh, size } = await tmp.open('gbk.log', gbk);
    await expect(win(fh, size, 0)).rejects.toBeInstanceOf(
      LargeNonUtf8TextError,
    );
  });

  it('pages a file larger than one read chunk', async () => {
    // Forces lines to span chunk boundaries (chunks are 512 KiB).
    // 行がチャンク境界（チャンクは 512 KiB）をまたぐ状況を強制的に作る。
    const body = Array.from(
      { length: 20_000 },
      (_, i) => `row-${i} ${'z'.repeat(60)}`,
    ).join('\n');
    const { fh, size } = await tmp.open('big.log', body);
    expect(size).toBeGreaterThan(1024 * 1024);
    const { pages, spans } = await pageAll(fh, size, { limit: 500 });
    expect(spans[spans.length - 1][1]).toBe(size);
    expect(pages.join('\n')).toBe(body);
  });
});

// 【補足】デコード済み文字列の改行コード判定（'\r\n' を含めば 'crlf'、なければ 'lf'）。
describe('detectLineEndingFromContent', () => {
  it('reports crlf for small CRLF content', () => {
    expect(detectLineEndingFromContent('line1\r\nline2\r\n')).toBe('crlf');
  });

  it('reports lf when no CRLF is present', () => {
    expect(detectLineEndingFromContent('line1\nline2\n')).toBe('lf');
  });
});
