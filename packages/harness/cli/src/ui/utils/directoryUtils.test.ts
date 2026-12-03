/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: directoryUtils.ts のテスト。
// - expandHomeDir: "~" や Windows の "%userprofile%" をホームディレクトリの実パスに展開する
//   （components/MultiFolderTrustDialog.tsx や hooks/useIncludeDirsTrust.tsx で使われる）。
// - getDirectorySuggestions: 入力途中のパスからディレクトリ名の補完候補を返す。
//   【推測】現時点ではリポジトリ内に本番コードの呼び出し元は見当たらない。
// 実ファイルシステムやユーザーのホームに依存しないよう、os / fs / fs/promises とコアの homedir をモックする。
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { expandHomeDir, getDirectorySuggestions } from './directoryUtils.js';
import type * as osActual from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';

// 【補足】vi.mock はファイル先頭に巻き上げられるが、ファクトリ関数は実際に使われるときに実行されるため、
// 後ろで定義している mockHomeDir を参照できる。ホームディレクトリを OS ごとの固定値にして期待値を作りやすくする。
vi.mock('@qwen-code/core', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@qwen-code/core')>();
  return {
    ...original,
    homedir: () => mockHomeDir,
  };
});

const mockHomeDir =
  process.platform === 'win32' ? 'C:\\Users\\testuser' : '/home/testuser';

vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof osActual>();
  return {
    ...original,
    homedir: vi.fn(() => mockHomeDir),
  };
});

// 【補足】同期 API の existsSync / statSync だけを差し替え、ディレクトリの存在とディレクトリかどうかの判定をテストごとに決める。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    existsSync: vi.fn(),
    statSync: vi.fn(),
  };
});

// 【補足】ディレクトリ一覧の読み出しに使う opendir をモックし、createMockDir() の偽ディレクトリを返させる。
vi.mock('node:fs/promises', () => ({
  opendir: vi.fn(),
}));

interface MockDirent {
  name: string;
  isDirectory: () => boolean;
}

// 【補足】fs.Dir（opendir の戻り値）の代わりになる偽オブジェクトを作る。
// 本物と同じく `for await (const entry of dir)` で 1 件ずつ取り出せるように、非同期イテレーター
// （Symbol.asyncIterator を持ち next() が Promise を返すオブジェクト。Java の Iterator の非同期版）を実装する。
// close は途中で列挙を打ち切ったときに呼ばれるかを確認するためのスパイ。
function createMockDir(entries: MockDirent[]) {
  let index = 0;
  const iterator = {
    async next() {
      if (index < entries.length) {
        return { value: entries[index++], done: false };
      }
      return { value: undefined, done: true };
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  };

  return {
    [Symbol.asyncIterator]() {
      return iterator;
    },
    close: vi.fn().mockResolvedValue(undefined),
  };
}

describe('directoryUtils', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】ホームディレクトリ表記の展開。展開不要なパスや空文字は変えないことも確認する。
  describe('expandHomeDir', () => {
    it('should expand ~ to the home directory', () => {
      expect(expandHomeDir('~')).toBe(mockHomeDir);
    });

    it('should expand ~/path to the home directory path', () => {
      const expected = path.join(mockHomeDir, 'Documents');
      expect(expandHomeDir('~/Documents')).toBe(expected);
    });

    // 【補足】Windows 以外では if の中に入らず、何も検証せずに成功する。
    it('should expand %userprofile% on Windows', () => {
      if (process.platform === 'win32') {
        const expected = path.join(mockHomeDir, 'Desktop');
        expect(expandHomeDir('%userprofile%\\Desktop')).toBe(expected);
      }
    });

    it('should not change a path that does not need expansion', () => {
      const regularPath = path.join('usr', 'local', 'bin');
      expect(expandHomeDir(regularPath)).toBe(regularPath);
    });

    it('should return an empty string if input is empty', () => {
      expect(expandHomeDir('')).toBe('');
    });
  });

  // 【補足】補完候補の生成。各テストで「存在する・ディレクトリである」とモックし、opendir の結果だけを変えて振る舞いを確認する。
  // 候補には末尾に区切り文字（path.sep）が付き、続けてサブディレクトリを入力できる形になる。
  describe('getDirectorySuggestions', () => {
    // 【補足】空入力ではカレントディレクトリ内のディレクトリだけを候補にし、ファイル（file.txt）は除外する。
    it('should return suggestions for an empty path', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.statSync).mockReturnValue({
        isDirectory: () => true,
      } as fs.Stats);
      vi.mocked(fsPromises.opendir).mockResolvedValue(
        createMockDir([
          { name: 'docs', isDirectory: () => true },
          { name: 'src', isDirectory: () => true },
          { name: 'file.txt', isDirectory: () => false },
        ]) as unknown as fs.Dir,
      );

      const suggestions = await getDirectorySuggestions('');
      expect(suggestions).toEqual([`docs${path.sep}`, `src${path.sep}`]);
    });

    // 【補足】"d" のような入力途中の名前は前方一致で絞り込む。
    it('should return suggestions for a partial path', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.statSync).mockReturnValue({
        isDirectory: () => true,
      } as fs.Stats);
      vi.mocked(fsPromises.opendir).mockResolvedValue(
        createMockDir([
          { name: 'docs', isDirectory: () => true },
          { name: 'src', isDirectory: () => true },
        ]) as unknown as fs.Dir,
      );

      const suggestions = await getDirectorySuggestions('d');
      expect(suggestions).toEqual([`docs${path.sep}`]);
    });

    // 【補足】"docs/" のように区切り文字で終わる場合は、そのディレクトリの中身を候補にし、入力した接頭辞を残したまま返す。
    it('should return suggestions for a path with trailing slash', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.statSync).mockReturnValue({
        isDirectory: () => true,
      } as fs.Stats);
      vi.mocked(fsPromises.opendir).mockResolvedValue(
        createMockDir([
          { name: 'sub', isDirectory: () => true },
        ]) as unknown as fs.Dir,
      );

      const suggestions = await getDirectorySuggestions('docs/');
      expect(suggestions).toEqual(['docs/sub/']);
    });

    // 【補足】"~" で始まる入力は内部ではホームに展開して読むが、候補はユーザーが入力した "~/" の形のまま返す。
    it('should return suggestions for a path with ~', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.statSync).mockReturnValue({
        isDirectory: () => true,
      } as fs.Stats);
      vi.mocked(fsPromises.opendir).mockResolvedValue(
        createMockDir([
          { name: 'Downloads', isDirectory: () => true },
        ]) as unknown as fs.Dir,
      );

      const suggestions = await getDirectorySuggestions('~/');
      expect(suggestions).toEqual(['~/Downloads/']);
    });

    it('should return suggestions for a partial path with ~', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.statSync).mockReturnValue({
        isDirectory: () => true,
      } as fs.Stats);
      vi.mocked(fsPromises.opendir).mockResolvedValue(
        createMockDir([
          { name: 'Downloads', isDirectory: () => true },
        ]) as unknown as fs.Dir,
      );

      const suggestions = await getDirectorySuggestions('~/Down');
      expect(suggestions).toEqual(['~/Downloads/']);
    });

    it('should return suggestions for ../', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.statSync).mockReturnValue({
        isDirectory: () => true,
      } as fs.Stats);
      vi.mocked(fsPromises.opendir).mockResolvedValue(
        createMockDir([
          { name: 'other-project', isDirectory: () => true },
        ]) as unknown as fs.Dir,
      );

      const suggestions = await getDirectorySuggestions('../');
      expect(suggestions).toEqual(['../other-project/']);
    });

    // 【補足】"." で始まる隠しディレクトリ（.git など）は通常は候補に出さない。
    it('should ignore hidden directories', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.statSync).mockReturnValue({
        isDirectory: () => true,
      } as fs.Stats);
      vi.mocked(fsPromises.opendir).mockResolvedValue(
        createMockDir([
          { name: '.git', isDirectory: () => true },
          { name: 'src', isDirectory: () => true },
        ]) as unknown as fs.Dir,
      );

      const suggestions = await getDirectorySuggestions('');
      expect(suggestions).toEqual([`src${path.sep}`]);
    });

    // 【補足】ただし入力自体が "." で始まる場合は、隠しディレクトリも前方一致で候補にする。
    it('should show hidden directories when filter starts with .', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.statSync).mockReturnValue({
        isDirectory: () => true,
      } as fs.Stats);
      vi.mocked(fsPromises.opendir).mockResolvedValue(
        createMockDir([
          { name: '.git', isDirectory: () => true },
          { name: '.github', isDirectory: () => true },
          { name: '.vscode', isDirectory: () => true },
          { name: 'src', isDirectory: () => true },
        ]) as unknown as fs.Dir,
      );

      const suggestions = await getDirectorySuggestions('.g');
      expect(suggestions).toEqual([`.git${path.sep}`, `.github${path.sep}`]);
    });

    it('should return empty array if directory does not exist', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      const suggestions = await getDirectorySuggestions('nonexistent/');
      expect(suggestions).toEqual([]);
    });

    // 【補足】候補は最大 50 件（ソースの MAX_SUGGESTIONS）。大量の候補で補完 UI が埋まるのを防ぐ。
    it('should limit results to 50 suggestions', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.statSync).mockReturnValue({
        isDirectory: () => true,
      } as fs.Stats);

      // Create 200 directories
      // ディレクトリを 200 件作る。
      const manyDirs = Array.from({ length: 200 }, (_, i) => ({
        name: `dir${String(i).padStart(3, '0')}`,
        isDirectory: () => true,
      }));

      vi.mocked(fsPromises.opendir).mockResolvedValue(
        createMockDir(manyDirs) as unknown as fs.Dir,
      );

      const suggestions = await getDirectorySuggestions('');
      expect(suggestions).toHaveLength(50);
    });

    // 【補足】ソースは 50 × 倍率（MATCH_BUFFER_MULTIPLIER）= 150 件に達した時点で列挙を打ち切る。
    // 巨大なディレクトリで全件を読むと入力のたびに遅くなるため。打ち切ったときに close() でディレクトリを閉じることを確認する。
    it('should terminate early after 150 matches for performance', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.statSync).mockReturnValue({
        isDirectory: () => true,
      } as fs.Stats);

      // Create 200 directories
      // ディレクトリを 200 件作る。
      const manyDirs = Array.from({ length: 200 }, (_, i) => ({
        name: `dir${String(i).padStart(3, '0')}`,
        isDirectory: () => true,
      }));

      const mockDir = createMockDir(manyDirs);
      vi.mocked(fsPromises.opendir).mockResolvedValue(
        mockDir as unknown as fs.Dir,
      );

      await getDirectorySuggestions('');

      // The close method should be called, indicating early termination
      // 途中で処理を終了したことを示す close メソッドが呼ばれること。
      expect(mockDir.close).toHaveBeenCalled();
    });
  });

  // 【補足】describe.skipIf(条件) は条件が true のときこのブロックを丸ごとスキップする。Windows 上でだけ実行される。
  // "%userprofile%\" で始まる入力でも補完でき、候補では "%userprofile%" の表記が保たれることを確認する。
  describe.skipIf(process.platform !== 'win32')(
    'getDirectorySuggestions (Windows)',
    () => {
      it('should handle %userprofile% expansion', async () => {
        vi.mocked(fs.existsSync).mockReturnValue(true);
        vi.mocked(fs.statSync).mockReturnValue({
          isDirectory: () => true,
        } as fs.Stats);
        vi.mocked(fsPromises.opendir).mockResolvedValue(
          createMockDir([
            { name: 'Documents', isDirectory: () => true },
            { name: 'Downloads', isDirectory: () => true },
          ]) as unknown as fs.Dir,
        );

        expect(await getDirectorySuggestions('%userprofile%\\')).toEqual([
          `%userprofile%\\Documents${path.sep}`,
          `%userprofile%\\Downloads${path.sep}`,
        ]);

        vi.mocked(fsPromises.opendir).mockResolvedValue(
          createMockDir([
            { name: 'Documents', isDirectory: () => true },
            { name: 'Downloads', isDirectory: () => true },
          ]) as unknown as fs.Dir,
        );

        expect(await getDirectorySuggestions('%userprofile%\\Doc')).toEqual([
          `%userprofile%\\Documents${path.sep}`,
        ]);
      });
    },
  );
});
