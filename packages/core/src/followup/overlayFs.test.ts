/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { OverlayFs } from './overlayFs.js';
import { writeFile, readFile, mkdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

// 【補足】このファイルの役割: packages/core/src/followup/overlayFs.ts の OverlayFs（コピーオンライト方式の
// オーバーレイファイルシステム）の単体テスト。OverlayFs は先行実行（speculation）中のツールによる書き込みを
// 一時ディレクトリへ逃がし、ユーザーが提案を採用したときだけ実ファイルへ反映するための仕組み。
// 主な利用元: packages/core/src/followup/speculation.ts（作成・applyToReal・cleanup）と
// speculationToolGate.ts（ツール引数のパスを redirectWrite / resolveReadPath で書き換え）。
// テストは実際の一時ディレクトリ（overlay-test-XXXX）を「実の作業ディレクトリ（realCwd）」として使う。

// 【補足】各テストごとに新しい作業ディレクトリと OverlayFs を作り、後片付けでオーバーレイと作業ディレクトリの両方を消す。
describe('OverlayFs', () => {
  let testDir: string;
  let overlay: OverlayFs;

  beforeEach(async () => {
    testDir = join(tmpdir(), `overlay-test-${randomUUID().slice(0, 8)}`);
    await mkdir(testDir, { recursive: true });
    overlay = new OverlayFs(testDir);
  });

  afterEach(async () => {
    await overlay.cleanup();
    await rm(testDir, { recursive: true, force: true });
  });

  // 【補足】redirectWrite(): 書き込み先の実パスを受け取り、オーバーレイ上のパスを返す。
  // 既存ファイルなら初回だけ中身をオーバーレイへコピーする（コピーオンライト）。作業ディレクトリ外は拒否する。
  describe('redirectWrite', () => {
    // 【補足】既存ファイルへの初回書き込み時、元の内容がオーバーレイへコピーされること
    // （部分編集ツールが「元の内容」を前提に編集できるようにするため）。
    it('copies existing file to overlay on first write', async () => {
      // Create a real file
      //
      // 日本語
      // 実ファイルを作成します。
      const realFile = join(testDir, 'src', 'app.ts');
      await mkdir(join(testDir, 'src'), { recursive: true });
      await writeFile(realFile, 'original content');

      const overlayPath = await overlay.redirectWrite(realFile);

      // Overlay file should exist with original content
      //
      // 日本語
      // オーバーレイのファイルが元の内容を持つ状態で存在するはずです。
      expect(existsSync(overlayPath)).toBe(true);
      const content = await readFile(overlayPath, 'utf-8');
      expect(content).toBe('original content');
    });

    // 【補足】同じファイルへの 2 回目以降の書き込みは同じオーバーレイパスを返すこと（再コピーで変更を上書きしない）。
    it('returns same overlay path on subsequent writes', async () => {
      const realFile = join(testDir, 'file.ts');
      await writeFile(realFile, 'content');

      const path1 = await overlay.redirectWrite(realFile);
      const path2 = await overlay.redirectWrite(realFile);

      expect(path1).toBe(path2);
    });

    // 【補足】まだ存在しない新規ファイルの場合はコピーせずにパスだけ用意し、書き込み済みファイル一覧には登録されること。
    it('creates overlay path for new files without copying', async () => {
      const newFile = join(testDir, 'new-file.ts');

      const overlayPath = await overlay.redirectWrite(newFile);

      // Overlay directory should be created but file may not exist yet
      // (the tool will write to it)
      //
      // 日本語
      // オーバーレイのディレクトリは作成されますが、ファイルはまだ存在しない場合があります。
      // ファイルへの書き込みはツールが行います。
      expect(overlayPath).toContain('new-file.ts');
      expect(overlay.getWrittenFiles().has('new-file.ts')).toBe(true);
    });

    // 【補足】以下 2 つはセキュリティ上の境界: 作業ディレクトリ外の絶対パスや、`..` によるディレクトリトラバーサルは
    // 'Cannot redirect write outside cwd' で拒否されること。
    it('throws for paths outside cwd', async () => {
      await expect(overlay.redirectWrite('/etc/passwd')).rejects.toThrow(
        'Cannot redirect write outside cwd',
      );
    });

    it('throws for path traversal attempts', async () => {
      await expect(
        overlay.redirectWrite(join(testDir, '..', '..', 'etc', 'passwd')),
      ).rejects.toThrow('Cannot redirect write outside cwd');
    });
  });

  // 【補足】resolveReadPath(): 読み取り時のパス解決。先行実行中に書いたファイルはオーバーレイ側を、
  // それ以外（未変更ファイル・作業ディレクトリ外）は実パスをそのまま返す。同期メソッドなので await 不要。
  describe('resolveReadPath', () => {
    it('returns overlay path for previously written files', async () => {
      const realFile = join(testDir, 'file.ts');
      await writeFile(realFile, 'original');

      const overlayPath = await overlay.redirectWrite(realFile);
      const resolved = overlay.resolveReadPath(realFile);

      expect(resolved).toBe(overlayPath);
    });

    it('returns real path for files not in overlay', () => {
      const realFile = join(testDir, 'untouched.ts');

      const resolved = overlay.resolveReadPath(realFile);

      expect(resolved).toBe(realFile);
    });

    it('returns real path for files outside cwd', () => {
      const outsidePath = '/etc/hosts';

      const resolved = overlay.resolveReadPath(outsidePath);

      expect(resolved).toBe(outsidePath);
    });
  });

  // 【補足】内部では realCwd からの相対パスをキーに管理しているため、その対応付けが正しく働くことを確認する。
  describe('resolveReadPath with relative paths', () => {
    it('resolves relative paths against realCwd', async () => {
      const realFile = join(testDir, 'src', 'app.ts');
      await mkdir(join(testDir, 'src'), { recursive: true });
      await writeFile(realFile, 'content');

      await overlay.redirectWrite(realFile);
      // Resolve using relative path
      //
      // 日本語
      // 相対パスを使って解決します。
      // 【注意: 実装との差異】実際に渡しているのは join(testDir, ...) による絶対パスで、相対パス文字列ではない。
      // 内部で realCwd 基準の相対パスに変換されて照合される点を間接的に検証している。
      const resolved = overlay.resolveReadPath(join(testDir, 'src', 'app.ts'));

      expect(resolved).not.toBe(realFile);
      expect(resolved).toContain('app.ts');
    });
  });

  // 【補足】applyToReal(): ユーザーが先行実行の結果を採用したときに、オーバーレイ上の変更を実ファイルへ書き戻し、
  // 反映した実パスの配列を返す。新規ファイルの親ディレクトリも作成する。
  describe('applyToReal', () => {
    it('copies overlay files back to real filesystem', async () => {
      const realFile = join(testDir, 'file.ts');
      await writeFile(realFile, 'original');

      const overlayPath = await overlay.redirectWrite(realFile);
      await writeFile(overlayPath, 'modified in overlay');

      const applied = await overlay.applyToReal();

      expect(applied).toContain(realFile);
      const content = await readFile(realFile, 'utf-8');
      expect(content).toBe('modified in overlay');
    });

    it('creates directories for new files during apply', async () => {
      const newFile = join(testDir, 'new', 'deep', 'file.ts');
      const overlayPath = await overlay.redirectWrite(newFile);
      await writeFile(overlayPath, 'new file content');

      const applied = await overlay.applyToReal();

      expect(applied).toContain(newFile);
      const content = await readFile(newFile, 'utf-8');
      expect(content).toBe('new file content');
    });

    it('returns empty array when no files written', async () => {
      const applied = await overlay.applyToReal();

      expect(applied).toEqual([]);
    });
  });

  // 【補足】cleanup(): オーバーレイの一時ディレクトリを削除する。冪等（2 回呼んでも安全）であることも確認する。
  // 先行実行の破棄時やエラー時に何度呼ばれても問題が起きないようにするため。
  describe('cleanup', () => {
    it('removes the overlay directory', async () => {
      const realFile = join(testDir, 'file.ts');
      await writeFile(realFile, 'content');
      await overlay.redirectWrite(realFile);

      const overlayDir = overlay.getOverlayDir();
      expect(existsSync(overlayDir)).toBe(true);

      await overlay.cleanup();

      expect(existsSync(overlayDir)).toBe(false);
    });

    it('does not throw if overlay directory does not exist', async () => {
      await overlay.cleanup();
      // Should not throw on double cleanup
      //
      // 日本語
      // 後片付けを2回実行しても例外にならないはずです。
      await expect(overlay.cleanup()).resolves.not.toThrow();
    });
  });

  // 【補足】getWrittenFiles(): 書き込み済みファイル（相対パス → オーバーレイパス）の Map を「コピー」で返すこと。
  // 呼び出し側が返り値を変更しても OverlayFs の内部状態が壊れない（防御的コピー）ことを検証する。
  describe('getWrittenFiles', () => {
    it('returns a copy of written files map', async () => {
      const realFile = join(testDir, 'file.ts');
      await writeFile(realFile, 'content');
      await overlay.redirectWrite(realFile);

      const files = overlay.getWrittenFiles();

      expect(files.size).toBe(1);
      expect(files.has('file.ts')).toBe(true);

      // Modifying returned map should not affect internal state
      //
      // 日本語
      // 返されたマップを書き換えても内部状態には影響しないはずです。
      files.clear();
      expect(overlay.getWrittenFiles().size).toBe(1);
    });
  });
});
