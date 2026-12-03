/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: シェルモード（入力欄で ! を打ってシェルコマンドを書くモード）の Tab 補完
// （useShellCompletion.ts）で使う純粋なユーティリティ関数のテスト。フック本体は useCommandCompletion.tsx から使われる。
//   - getTokenAtCursor: カーソル位置の単語（トークン）を切り出す。引用符やエスケープされた空白も 1 語として扱う。
//   - escapeShellPath: 補完で挿入するパスの空白や括弧をバックスラッシュでエスケープする（Windows ではしない）。
//   - resolvePathCompletions: 入力途中のパスから、ディレクトリ内の候補一覧を作る（一時ディレクトリを実際に作って検証）。
//   - scanPathExecutables: 環境変数 PATH 上の実行ファイル名を集める（コマンド名の補完用）。
import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  getTokenAtCursor,
  escapeShellPath,
  resolvePathCompletions,
  scanPathExecutables,
} from './useShellCompletion.js';
import {
  createTmpDir,
  cleanupTmpDir,
  type FileSystemStructure,
} from '@qwen-code/core/test-utils';

describe('useShellCompletion utilities', () => {
  // 【補足】返り値の各項目: token=カーソル位置の単語（引用符/エスケープ除去後）、start/end=その単語の行内の範囲、
  // isFirstToken=先頭の単語（＝コマンド名）か、tokens=行全体の単語列、cursorIndex=何番目の単語か、commandToken=コマンド名。
  // 先頭の単語ならコマンド名を、それ以外ならファイルパスやサブコマンドを補完する、という切り替えに使われる。
  describe('getTokenAtCursor', () => {
    it('should return empty token struct for empty line', () => {
      expect(getTokenAtCursor('', 0)).toEqual({
        token: '',
        start: 0,
        end: 0,
        isFirstToken: true,
        tokens: [''],
        cursorIndex: 0,
        commandToken: '',
      });
    });

    it('should extract the first token at cursor position 0', () => {
      const result = getTokenAtCursor('git status', 3);
      expect(result).toEqual({
        token: 'git',
        start: 0,
        end: 3,
        isFirstToken: true,
        tokens: ['git', 'status'],
        cursorIndex: 0,
        commandToken: 'git',
      });
    });

    it('should extract the second token when cursor is on it', () => {
      const result = getTokenAtCursor('git status', 7);
      expect(result).toEqual({
        token: 'status',
        start: 4,
        end: 10,
        isFirstToken: false,
        tokens: ['git', 'status'],
        cursorIndex: 1,
        commandToken: 'git',
      });
    });

    it('should handle cursor at start of second token', () => {
      const result = getTokenAtCursor('git status', 4);
      expect(result).toEqual({
        token: 'status',
        start: 4,
        end: 10,
        isFirstToken: false,
        tokens: ['git', 'status'],
        cursorIndex: 1,
        commandToken: 'git',
      });
    });

    it('should handle escaped spaces', () => {
      const result = getTokenAtCursor('cat my\\ file.txt', 16);
      expect(result).toEqual({
        token: 'my file.txt',
        start: 4,
        end: 16,
        isFirstToken: false,
        tokens: ['cat', 'my file.txt'],
        cursorIndex: 1,
        commandToken: 'cat',
      });
    });

    it('should handle single-quoted strings', () => {
      const result = getTokenAtCursor("cat 'my file.txt'", 17);
      expect(result).toEqual({
        token: 'my file.txt',
        start: 4,
        end: 17,
        isFirstToken: false,
        tokens: ['cat', 'my file.txt'],
        cursorIndex: 1,
        commandToken: 'cat',
      });
    });

    it('should handle double-quoted strings', () => {
      const result = getTokenAtCursor('cat "my file.txt"', 17);
      expect(result).toEqual({
        token: 'my file.txt',
        start: 4,
        end: 17,
        isFirstToken: false,
        tokens: ['cat', 'my file.txt'],
        cursorIndex: 1,
        commandToken: 'cat',
      });
    });

    // 【補足】末尾が空白の場合は「次の単語を書き始める位置」とみなし、空の単語を追加する（ここで Tab を押すと引数の候補が出る）。
    it('should handle cursor past all tokens (trailing space)', () => {
      const result = getTokenAtCursor('git ', 4);
      expect(result).toEqual({
        token: '',
        start: 4,
        end: 4,
        isFirstToken: false,
        tokens: ['git', ''],
        cursorIndex: 1,
        commandToken: 'git',
      });
    });

    it('should handle cursor in the middle of a word', () => {
      const result = getTokenAtCursor('git checkout main', 7);
      expect(result).toEqual({
        token: 'checkout',
        start: 4,
        end: 12,
        isFirstToken: false,
        tokens: ['git', 'checkout', 'main'],
        cursorIndex: 1,
        commandToken: 'git',
      });
    });

    it('should mark isFirstToken correctly for first word', () => {
      const result = getTokenAtCursor('gi', 2);
      expect(result?.isFirstToken).toBe(true);
    });

    it('should mark isFirstToken correctly for second word', () => {
      const result = getTokenAtCursor('git sta', 7);
      expect(result?.isFirstToken).toBe(false);
    });

    it('should handle cursor in whitespace between tokens', () => {
      const result = getTokenAtCursor('git  status', 4);
      expect(result).toEqual({
        token: '',
        start: 4,
        end: 4,
        isFirstToken: false,
        tokens: ['git', '', 'status'],
        cursorIndex: 1,
        commandToken: 'git',
      });
    });
  });

  // 【補足】POSIX シェルでは空白や括弧などに \ を付けないと別の意味になるため、補完時にエスケープする。
  // Windows のシェルではバックスラッシュがパス区切りなので、エスケープせずそのまま返す（期待値を OS で切り替えている）。
  describe('escapeShellPath', () => {
    const isWin = process.platform === 'win32';

    it('should escape spaces', () => {
      expect(escapeShellPath('my file.txt')).toBe(
        isWin ? 'my file.txt' : 'my\\ file.txt',
      );
    });

    it('should escape parentheses', () => {
      expect(escapeShellPath('file (copy).txt')).toBe(
        isWin ? 'file (copy).txt' : 'file\\ \\(copy\\).txt',
      );
    });

    it('should not escape normal characters', () => {
      expect(escapeShellPath('normal-file.txt')).toBe('normal-file.txt');
    });

    it('should escape tabs, newlines, carriage returns, and backslashes', () => {
      if (isWin) {
        expect(escapeShellPath('a\tb')).toBe('a\tb');
        expect(escapeShellPath('a\nb')).toBe('a\nb');
        expect(escapeShellPath('a\rb')).toBe('a\rb');
        expect(escapeShellPath('a\\b')).toBe('a\\b');
      } else {
        expect(escapeShellPath('a\tb')).toBe('a\\\tb');
        expect(escapeShellPath('a\nb')).toBe('a\\\nb');
        expect(escapeShellPath('a\rb')).toBe('a\\\rb');
        expect(escapeShellPath('a\\b')).toBe('a\\\\b');
      }
    });

    it('should handle empty string', () => {
      expect(escapeShellPath('')).toBe('');
    });
  });

  // 【補足】第 1 引数＝入力途中のパス、第 2 引数＝基準ディレクトリ（作業ディレクトリ）。
  // 前方一致・大文字小文字無視・ディレクトリ末尾の '/'・隠しファイル（. 始まり）の扱い・引用符の除去・~ の展開・
  // ディレクトリ優先の並び順など、一般的なシェル補完と同じ使い勝手になっているかを確認する。
  describe('resolvePathCompletions', () => {
    let tmpDir: string;

    afterEach(async () => {
      if (tmpDir) {
        await cleanupTmpDir(tmpDir);
      }
    });

    it('should list directory contents for empty partial', async () => {
      const structure: FileSystemStructure = {
        'file.txt': '',
        subdir: {},
      };
      tmpDir = await createTmpDir(structure);

      const results = await resolvePathCompletions('', tmpDir);
      const values = results.map((s) => s.label);
      expect(values).toContain('subdir/');
      expect(values).toContain('file.txt');
    });

    it('should filter by prefix', async () => {
      const structure: FileSystemStructure = {
        'abc.txt': '',
        'def.txt': '',
      };
      tmpDir = await createTmpDir(structure);

      const results = await resolvePathCompletions('a', tmpDir);
      expect(results).toHaveLength(1);
      expect(results[0].label).toBe('abc.txt');
    });

    it('should match case-insensitively', async () => {
      const structure: FileSystemStructure = {
        Desktop: {},
      };
      tmpDir = await createTmpDir(structure);

      const results = await resolvePathCompletions('desk', tmpDir);
      expect(results).toHaveLength(1);
      expect(results[0].label).toBe('Desktop/');
    });

    it('should append trailing slash to directories', async () => {
      const structure: FileSystemStructure = {
        mydir: {},
        'myfile.txt': '',
      };
      tmpDir = await createTmpDir(structure);

      const results = await resolvePathCompletions('my', tmpDir);
      const dirSuggestion = results.find((s) => s.label.startsWith('mydir'));
      expect(dirSuggestion?.label).toBe('mydir/');
      expect(dirSuggestion?.description).toBe('directory');
    });

    it('should hide dotfiles by default', async () => {
      const structure: FileSystemStructure = {
        '.hidden': '',
        visible: '',
      };
      tmpDir = await createTmpDir(structure);

      const results = await resolvePathCompletions('', tmpDir);
      const labels = results.map((s) => s.label);
      expect(labels).not.toContain('.hidden');
      expect(labels).toContain('visible');
    });

    it('should show dotfiles when query starts with a dot', async () => {
      const structure: FileSystemStructure = {
        '.hidden': '',
        '.bashrc': '',
        visible: '',
      };
      tmpDir = await createTmpDir(structure);

      const results = await resolvePathCompletions('.h', tmpDir);
      const labels = results.map((s) => s.label);
      expect(labels).toContain('.hidden');
    });

    // 【補足】'.' だけを入力したら、隠しファイルだけを候補にする（通常ファイルは出さない）。
    it('should show dotfiles in the current directory when query is exactly "."', async () => {
      const structure: FileSystemStructure = {
        '.hidden': '',
        '.bashrc': '',
        visible: '',
      };
      tmpDir = await createTmpDir(structure);

      const results = await resolvePathCompletions('.', tmpDir);
      const labels = results.map((s) => s.label);
      expect(labels).toContain('.hidden');
      expect(labels).toContain('.bashrc');
      expect(labels).not.toContain('visible');
    });

    it('should handle dotfile completions within a subdirectory', async () => {
      const structure: FileSystemStructure = {
        subdir: {
          '.secret': '',
          'public.txt': '',
        },
      };
      tmpDir = await createTmpDir(structure);

      const results = await resolvePathCompletions('subdir/.', tmpDir);
      const labels = results.map((s) => s.label);
      expect(labels).toContain('.secret');
      expect(labels).not.toContain('public.txt');
    });

    it('should strip leading quotes to resolve inner directory contents', async () => {
      const structure: FileSystemStructure = {
        src: {
          'index.ts': '',
        },
      };
      tmpDir = await createTmpDir(structure);

      const results = await resolvePathCompletions('"src/', tmpDir);
      expect(results).toHaveLength(1);
      expect(results[0].label).toBe('index.ts');

      const resultsSingleQuote = await resolvePathCompletions("'src/", tmpDir);
      expect(resultsSingleQuote).toHaveLength(1);
      expect(resultsSingleQuote[0].label).toBe('index.ts');
    });

    it('should properly escape resolutions with spaces inside stripped quote queries', async () => {
      const structure: FileSystemStructure = {
        'Folder With Spaces': {},
      };
      tmpDir = await createTmpDir(structure);

      const results = await resolvePathCompletions('"Fo', tmpDir);
      expect(results).toHaveLength(1);
      expect(results[0].label).toBe('Folder With Spaces/');
      expect(results[0].value).toBe(escapeShellPath('Folder With Spaces/'));
    });

    it('should return empty array for non-existent directory', async () => {
      const results = await resolvePathCompletions(
        '/nonexistent/path/foo',
        '/tmp',
      );
      expect(results).toEqual([]);
    });

    it('should handle tilde expansion', async () => {
      // Just ensure ~ doesn't throw
      // ~ を入力しても例外が出ないことだけを確認します。
      const results = await resolvePathCompletions('~/', '/tmp');
      // We can't assert specific files since it depends on the test runner's home
      // テスト実行環境のホームディレクトリによって内容が変わるため、特定のファイルが含まれるかは検証できません。
      expect(Array.isArray(results)).toBe(true);
    });

    it('should escape special characters in results', async () => {
      const isWin = process.platform === 'win32';
      const structure: FileSystemStructure = {
        'my file.txt': '',
      };
      tmpDir = await createTmpDir(structure);

      const results = await resolvePathCompletions('my', tmpDir);
      expect(results).toHaveLength(1);
      expect(results[0].value).toBe(isWin ? 'my file.txt' : 'my\\ file.txt');
    });

    it('should sort directories before files', async () => {
      const structure: FileSystemStructure = {
        'b-file.txt': '',
        'a-dir': {},
      };
      tmpDir = await createTmpDir(structure);

      const results = await resolvePathCompletions('', tmpDir);
      expect(results[0].description).toBe('directory');
      expect(results[1].description).toBe('file');
    });
  });

  describe('scanPathExecutables', () => {
    it('should return an array of executables', async () => {
      const results = await scanPathExecutables();
      expect(Array.isArray(results)).toBe(true);
      // Very basic sanity check: common commands should be found
      // 基本的な動作確認として、一般的なコマンドが見つかることを確かめます。
      if (process.platform !== 'win32') {
        expect(results).toContain('ls');
      } else {
        expect(results).toContain('dir');
        expect(results).toContain('cls');
        expect(results).toContain('copy');
      }
    });

    it('should support abort signal', async () => {
      const controller = new AbortController();
      controller.abort();
      const results = await scanPathExecutables(controller.signal);
      // May return empty or partial depending on timing
      // タイミングによっては空または一部の結果が返ります。
      expect(Array.isArray(results)).toBe(true);
    });

    it('should handle empty PATH', async () => {
      vi.stubEnv('PATH', '');
      const results = await scanPathExecutables();
      if (process.platform === 'win32') {
        expect(results.length).toBeGreaterThan(0);
        expect(results).toContain('dir');
      } else {
        expect(results).toEqual([]);
      }
      vi.unstubAllEnvs();
    });
  });
});
