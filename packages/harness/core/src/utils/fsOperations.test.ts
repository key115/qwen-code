/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import {
  readFileRange,
  tailFile,
  countLines,
  lastNLines,
  fileExistsSync,
} from './fsOperations.js';

// 【補足】このファイルの役割: fsOperations.ts（シェル出力ファイルなど大きなファイルを部分的に読むための
// 低レベル I/O 関数群）の単体テスト。主な利用元は services/shellExecutionService.ts（コマンド出力の
// 一部だけを LLM に渡す）や services/stallDetection.ts。巨大な出力を丸ごとメモリに読むと
// コンテキストウィンドウもメモリも圧迫するため、バイト範囲指定・末尾読み取り・行数計算を提供している。
// テストは OS の一時ディレクトリに本物のファイルを作って検証する（fs はモックしない）。

// 【補足】衝突しない一時ファイルパスを作る（ランダムな 16 桁の 16 進数を付与）。ファイル自体は作らない。
function tmpPath(): string {
  return path.join(
    os.tmpdir(),
    `fsops-test-${crypto.randomBytes(8).toString('hex')}`,
  );
}

describe('fsOperations', () => {
  const tempFiles: string[] = [];

  function createTempFile(content: string): string {
    const p = tmpPath();
    fs.writeFileSync(p, content, 'utf-8');
    tempFiles.push(p);
    return p;
  }

  // 【補足】各テスト後に作成した一時ファイルを削除する。length = 0 は配列を空にする JS の慣用句。
  afterEach(() => {
    for (const f of tempFiles) {
      try {
        fs.unlinkSync(f);
      } catch {
        // ignore
        // （削除済み・存在しない場合のエラーは）無視する
      }
    }
    tempFiles.length = 0;
  });

  // 【補足】readFileRange(path, offset, maxBytes): offset バイト目から最大 maxBytes を読む。
  // 戻り値の bytesRead は実際に読めた量、bytesTotal はファイル全体のサイズ。
  // offset がファイルサイズ以上なら「読むものがない」として null（呼び出し側が追記待ちなどを判断できる）。
  // `result!` の `!` は「null ではない」と TS コンパイラに伝える非 null アサーション。
  describe('readFileRange', () => {
    it('reads from offset 0', async () => {
      const filePath = createTempFile('hello world');
      const result = await readFileRange(filePath, 0, 1024);
      expect(result).not.toBeNull();
      expect(result!.content).toBe('hello world');
      expect(result!.bytesRead).toBe(11);
      expect(result!.bytesTotal).toBe(11);
    });

    it('reads from a non-zero offset', async () => {
      const filePath = createTempFile('hello world');
      const result = await readFileRange(filePath, 6, 1024);
      expect(result).not.toBeNull();
      expect(result!.content).toBe('world');
      expect(result!.bytesRead).toBe(5);
    });

    it('limits bytes read to maxBytes', async () => {
      const filePath = createTempFile('hello world');
      const result = await readFileRange(filePath, 0, 5);
      expect(result).not.toBeNull();
      expect(result!.content).toBe('hello');
      expect(result!.bytesRead).toBe(5);
    });

    it('returns null when offset equals file size', async () => {
      const filePath = createTempFile('hello');
      const result = await readFileRange(filePath, 5, 1024);
      expect(result).toBeNull();
    });

    it('returns null when offset exceeds file size', async () => {
      const filePath = createTempFile('hello');
      const result = await readFileRange(filePath, 100, 1024);
      expect(result).toBeNull();
    });
  });

  // 【補足】tailFile(path, maxBytes): ファイル末尾の最大 maxBytes を読む（Unix の tail -c 相当）。
  // ファイルが maxBytes より小さければ全体を返す。
  describe('tailFile', () => {
    it('reads the last N bytes of a file', async () => {
      const filePath = createTempFile('hello world');
      const result = await tailFile(filePath, 5);
      expect(result.content).toBe('world');
      expect(result.bytesRead).toBe(5);
      expect(result.bytesTotal).toBe(11);
    });

    it('reads entire file when maxBytes exceeds file size', async () => {
      const filePath = createTempFile('hello');
      const result = await tailFile(filePath, 1024);
      expect(result.content).toBe('hello');
      expect(result.bytesRead).toBe(5);
      expect(result.bytesTotal).toBe(5);
    });

    it('reads entire file when maxBytes equals file size', async () => {
      const filePath = createTempFile('abc');
      const result = await tailFile(filePath, 3);
      expect(result.content).toBe('abc');
      expect(result.bytesRead).toBe(3);
    });
  });

  // 【補足】行数カウント。空文字は 0 行、末尾の改行は余分な 1 行として数えない（'a\nb\nc\n' は 3 行）。
  describe('countLines', () => {
    it('returns 0 for an empty string', () => {
      expect(countLines('')).toBe(0);
    });

    it('returns 1 for a single line without newline', () => {
      expect(countLines('hello')).toBe(1);
    });

    it('returns 1 for a single line with trailing newline', () => {
      expect(countLines('hello\n')).toBe(1);
    });

    it('counts multiple lines correctly', () => {
      expect(countLines('a\nb\nc')).toBe(3);
    });

    it('counts multiple lines with trailing newline', () => {
      expect(countLines('a\nb\nc\n')).toBe(3);
    });
  });

  // 【補足】末尾 N 行の抽出（tail -n 相当）。末尾改行による空要素は数えず、n <= 0 や空文字では '' を返す。
  describe('lastNLines', () => {
    it('extracts the last N lines', () => {
      expect(lastNLines('a\nb\nc\nd', 2)).toBe('c\nd');
    });

    it('returns all lines when n exceeds available lines', () => {
      expect(lastNLines('a\nb', 10)).toBe('a\nb');
    });

    it('handles trailing newline by not including empty trailing element', () => {
      expect(lastNLines('a\nb\nc\n', 2)).toBe('b\nc');
    });

    it('returns empty string for n <= 0', () => {
      expect(lastNLines('a\nb', 0)).toBe('');
      expect(lastNLines('a\nb', -1)).toBe('');
    });

    it('returns empty string for empty content', () => {
      expect(lastNLines('', 5)).toBe('');
    });
  });

  // 【補足】同期的な存在確認。例外を投げず true/false を返すこと。
  describe('fileExistsSync', () => {
    it('returns true for an existing file', () => {
      const filePath = createTempFile('test');
      expect(fileExistsSync(filePath)).toBe(true);
    });

    it('returns false for a non-existing file', () => {
      const filePath = tmpPath();
      expect(fileExistsSync(filePath)).toBe(false);
    });
  });
});
