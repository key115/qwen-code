/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/** @vitest-environment jsdom */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { useAtCompletion } from './useAtCompletion.js';
import type {
  Config,
  FileSearch,
  FileSystemStructure,
} from '@qwen-code/qwen-code-core';
import {
  FileSearchFactory,
  createTmpDir,
  cleanupTmpDir,
} from '@qwen-code/qwen-code-core';
import { useState } from 'react';
import type { Suggestion } from '../components/SuggestionsDisplay.js';

// 【補足】このファイルの役割: useAtCompletion（useAtCompletion.ts）の単体テスト。
// このフックは useCommandCompletion.tsx などから使われ、入力欄で `@` に続けて文字を打ったときの補完候補
// （ファイル、MCP サーバー/リソース、過去セッション）を作る。ファイル候補のテストは createTmpDir で
// 実際の一時ディレクトリを作り、本物のファイル検索（FileSearchFactory）で検証する。
// 検証項目:
// - ファイル検索（再帰検索・パターン絞り込み・ディレクトリ末尾の `/`・.gitignore 等の除外）
// - 読み込み中表示（200ms 以上かかる検索のときだけ表示）と、古い検索の中断
// - 無効化・cwd 変更時の状態リセット
// - MCP（Model Context Protocol）リソース補完（`@server:uri`）、サーバー言及（`@mcp:server`）、
//   全サーバー横断のリソース検索、未信頼フォルダでの非表示
// - 過去セッション候補のマージ

// 【補足】過去セッションの候補を返す関数をモックし、テストごとに返す値を変えられるようにする。
const mockGetSessionSuggestions = vi.hoisted(() => vi.fn());

vi.mock('./session-completion.js', () => ({
  getSessionSuggestions: mockGetSessionSuggestions,
}));

// Test harness to capture the state from the hook's callbacks.
// フックのコールバック経由で更新される状態を取り出すためのテスト用ハーネス（試験用の包み）。
// 【補足】useAtCompletion は戻り値を持たず、渡された setSuggestions / setIsLoadingSuggestions で結果を
// 通知する設計。そのため useState を持つ小さなフックで包み、結果を戻り値として観察できるようにしている。
function useTestHarnessForAtCompletion(
  enabled: boolean,
  pattern: string,
  config: Config | undefined,
  cwd: string,
) {
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [isLoadingSuggestions, setIsLoadingSuggestions] = useState(false);

  useAtCompletion({
    enabled,
    pattern,
    config,
    cwd,
    setSuggestions,
    setIsLoadingSuggestions,
  });

  return { suggestions, isLoadingSuggestions };
}

describe('useAtCompletion', () => {
  let testRootDir: string;
  let mockConfig: Config;

  // 【補足】ファイル検索の設定（.gitignore / .qwenignore を尊重、再帰検索、あいまい検索）だけを持つ
  // Config モック。MCP 関連のテストでは `...mockConfig` で展開してから MCP 用メソッドを足す。
  beforeEach(() => {
    mockConfig = {
      getFileFilteringOptions: vi.fn(() => ({
        respectGitIgnore: true,
        respectQwenIgnore: true,
      })),
      getEnableRecursiveFileSearch: () => true,
      getFileFilteringEnableFuzzySearch: () => true,
    } as unknown as Config;
    vi.clearAllMocks();
    mockGetSessionSuggestions.mockResolvedValue([]);
  });

  afterEach(async () => {
    if (testRootDir) {
      await cleanupTmpDir(testRootDir);
    }
    vi.restoreAllMocks();
  });

  // 【補足】ファイル候補の生成ロジック。パターンが空なら全ファイルを再帰的に列挙し、ディレクトリを先に、
  // スペースを含むパスはバックスラッシュでエスケープ（`Button\ with\ spaces.tsx`）して返す。
  describe('File Search Logic', () => {
    it('should perform a recursive search for an empty pattern', async () => {
      const structure: FileSystemStructure = {
        'file.txt': '',
        src: {
          'index.js': '',
          components: ['Button.tsx', 'Button with spaces.tsx'],
        },
      };
      testRootDir = await createTmpDir(structure);

      const { result } = renderHook(() =>
        useTestHarnessForAtCompletion(true, '', mockConfig, testRootDir),
      );

      await waitFor(() => {
        expect(result.current.suggestions.length).toBeGreaterThan(0);
      });

      expect(result.current.suggestions.map((s) => s.value)).toEqual([
        'src/',
        'src/components/',
        'file.txt',
        'src/components/Button\\ with\\ spaces.tsx',
        'src/components/Button.tsx',
        'src/index.js',
      ]);
    });

    it('should correctly filter the recursive list based on a pattern', async () => {
      const structure: FileSystemStructure = {
        'file.txt': '',
        src: {
          'index.js': '',
          components: {
            'Button.tsx': '',
          },
        },
      };
      testRootDir = await createTmpDir(structure);

      const { result } = renderHook(() =>
        useTestHarnessForAtCompletion(true, 'src/', mockConfig, testRootDir),
      );

      await waitFor(() => {
        expect(result.current.suggestions.length).toBeGreaterThan(0);
      });

      const suggestionValues = result.current.suggestions.map((s) => s.value);
      expect(suggestionValues).toHaveLength(4);
      expect(suggestionValues).toEqual(
        expect.arrayContaining([
          'src/',
          'src/components/',
          'src/components/Button.tsx',
          'src/index.js',
        ]),
      );
    });

    it('should append a trailing slash to directory paths in suggestions', async () => {
      const structure: FileSystemStructure = {
        'file.txt': '',
        dir: {},
      };
      testRootDir = await createTmpDir(structure);

      const { result } = renderHook(() =>
        useTestHarnessForAtCompletion(true, '', mockConfig, testRootDir),
      );

      await waitFor(() => {
        expect(result.current.suggestions.length).toBeGreaterThan(0);
      });

      expect(result.current.suggestions.map((s) => s.value)).toEqual([
        'dir/',
        'file.txt',
      ]);
      // Verify isDirectory flag
      // isDirectory フラグを確認する
      const dirSuggestion = result.current.suggestions.find(
        (s) => s.value === 'dir/',
      );
      const fileSuggestion = result.current.suggestions.find(
        (s) => s.value === 'file.txt',
      );
      expect(dirSuggestion?.isDirectory).toBe(true);
      expect(fileSuggestion?.isDirectory).toBe(false);
    });
  });

  // 【補足】読み込み中表示（isLoadingSuggestions）の制御。初回のファイル一覧作成（crawl）中は表示するが、
  // 2 回目以降の検索は 200ms 以内に終われば表示しない（入力のたびに表示がちらつくのを防ぐ）。
  describe('UI State and Loading Behavior', () => {
    it('should be in a loading state during initial file system crawl', async () => {
      testRootDir = await createTmpDir({});
      const { result } = renderHook(() =>
        useTestHarnessForAtCompletion(true, '', mockConfig, testRootDir),
      );

      // It's initially true because the effect runs synchronously.
      // effect が同期的に実行されるので、最初から true になっている。
      expect(result.current.isLoadingSuggestions).toBe(true);

      // Wait for the loading to complete.
      //
      // 日本語
      // 読み込みが完了するまで待ちます。
      await waitFor(() => {
        expect(result.current.isLoadingSuggestions).toBe(false);
      });
    });

    it('should NOT show a loading indicator for subsequent searches that complete under 200ms', async () => {
      const structure: FileSystemStructure = { 'a.txt': '', 'b.txt': '' };
      testRootDir = await createTmpDir(structure);

      const { result, rerender } = renderHook(
        ({ pattern }) =>
          useTestHarnessForAtCompletion(true, pattern, mockConfig, testRootDir),
        { initialProps: { pattern: 'a' } },
      );

      await waitFor(() => {
        expect(result.current.suggestions.map((s) => s.value)).toEqual([
          'a.txt',
        ]);
      });
      expect(result.current.isLoadingSuggestions).toBe(false);

      rerender({ pattern: 'b' });

      // Wait for the final result
      //
      // 日本語
      // 最終結果を待ちます。
      await waitFor(() => {
        expect(result.current.suggestions.map((s) => s.value)).toEqual([
          'b.txt',
        ]);
      });

      expect(result.current.isLoadingSuggestions).toBe(false);
    });

    // 【補足】2 回目の検索が 200ms 以上かかる場合、200ms の時点で読み込み中表示に切り替え、古い候補を消す
    // （古い候補を選んでしまうのを防ぐ）。本物の検索で初期化だけ済ませ、検索を遅らせるモックに差し替えて、
    // 偽タイマーで 200ms ちょうどの境界を確認している。
    it('should show a loading indicator and clear old suggestions for subsequent searches that take longer than 200ms', async () => {
      const structure: FileSystemStructure = { 'a.txt': '', 'b.txt': '' };
      testRootDir = await createTmpDir(structure);

      const realFileSearch = FileSearchFactory.create({
        projectRoot: testRootDir,
        ignoreDirs: [],
        useGitignore: true,
        useQwenignore: true,
        cache: false,
        cacheTtl: 0,
        enableRecursiveFileSearch: true,
        enableFuzzySearch: true,
      });
      await realFileSearch.initialize();

      // Mock that returns results immediately but we'll control timing with fake timers
      //
      // 日本語
      // すぐに結果を返すモックです。タイミングは偽のタイマーで制御します。
      const mockFileSearch: FileSearch = {
        initialize: vi.fn().mockResolvedValue(undefined),
        search: vi
          .fn()
          .mockImplementation(async (...args) =>
            realFileSearch.search(...args),
          ),
      };
      vi.spyOn(FileSearchFactory, 'create').mockReturnValue(mockFileSearch);

      const { result, rerender } = renderHook(
        ({ pattern }) =>
          useTestHarnessForAtCompletion(true, pattern, mockConfig, testRootDir),
        { initialProps: { pattern: 'a' } },
      );

      // Wait for the initial search to complete (using real timers)
      //
      // 日本語
      // 実際のタイマーを使い、最初の検索が完了するまで待ちます。
      await waitFor(() => {
        expect(result.current.suggestions.map((s) => s.value)).toEqual([
          'a.txt',
        ]);
      });

      // Now switch to fake timers for precise control of the loading behavior
      //
      // 日本語
      // 読み込みの挙動を細かく制御するため、ここで偽のタイマーに切り替えます。
      vi.useFakeTimers();

      // Trigger the second search
      // 2 回目の検索を開始する
      act(() => {
        rerender({ pattern: 'b' });
      });

      // Initially, loading should be false (before 200ms timer)
      //
      // 日本語
      // 最初は200ミリ秒のタイマーが動く前なので、loading は false のはずです。
      expect(result.current.isLoadingSuggestions).toBe(false);

      // Advance time by exactly 200ms to trigger the loading state
      //
      // 日本語
      // 時刻をちょうど200ミリ秒進め、読み込み中の状態に切り替えます。
      act(() => {
        vi.advanceTimersByTime(200);
      });

      // Now loading should be true and suggestions should be cleared
      //
      // 日本語
      // この時点で loading が true になり、候補は消去されているはずです。
      expect(result.current.isLoadingSuggestions).toBe(true);
      expect(result.current.suggestions).toEqual([]);

      // Switch back to real timers for the final waitFor
      //
      // 日本語
      // 最後の waitFor に備え、実際のタイマーへ戻します。
      vi.useRealTimers();

      // Wait for the search results to be processed
      //
      // 日本語
      // 検索結果が処理されるまで待ちます。
      await waitFor(() => {
        expect(result.current.suggestions.map((s) => s.value)).toEqual([
          'b.txt',
        ]);
      });

      expect(result.current.isLoadingSuggestions).toBe(false);
    });

    // 【補足】入力が変わって新しい検索が始まったら、前の検索を AbortController で中断する。
    // 遅い検索（'a' は 500ms）の結果が後から届いて、速い新しい検索（'b' は 50ms）の結果を上書きするのを防ぐ。
    // AbortController.prototype.abort をスパイして、中断が実際に呼ばれたことを確認する。
    it('should abort the previous search when a new one starts', async () => {
      const structure: FileSystemStructure = { 'a.txt': '', 'b.txt': '' };
      testRootDir = await createTmpDir(structure);

      const abortSpy = vi.spyOn(AbortController.prototype, 'abort');
      const mockFileSearch: FileSearch = {
        initialize: vi.fn().mockResolvedValue(undefined),
        search: vi.fn().mockImplementation(async (pattern: string) => {
          const delay = pattern === 'a' ? 500 : 50;
          await new Promise((resolve) => setTimeout(resolve, delay));
          return [pattern];
        }),
      };
      vi.spyOn(FileSearchFactory, 'create').mockReturnValue(mockFileSearch);

      const { result, rerender } = renderHook(
        ({ pattern }) =>
          useTestHarnessForAtCompletion(true, pattern, mockConfig, testRootDir),
        { initialProps: { pattern: 'a' } },
      );

      // Wait for the hook to be ready (initialization is complete)
      //
      // 日本語
      // 初期化が終わり、フックの準備ができるまで待ちます。
      await waitFor(() => {
        expect(mockFileSearch.search).toHaveBeenCalledWith(
          'a',
          expect.any(Object),
        );
      });

      // Now that the first search is in-flight, trigger the second one.
      //
      // 日本語
      // 最初の検索が進行中になったので、2回目を開始します。
      act(() => {
        rerender({ pattern: 'b' });
      });

      // The abort should have been called for the first search.
      //
      // 日本語
      // 最初の検索に対し、中断が呼ばれているはずです。
      expect(abortSpy).toHaveBeenCalledTimes(1);

      // Wait for the final result, which should be from the second, faster search.
      //
      // 日本語
      // 最終結果を待ちます。より速い2回目の検索の結果になるはずです。
      await waitFor(
        () => {
          expect(result.current.suggestions.map((s) => s.value)).toEqual(['b']);
        },
        { timeout: 1000 },
      );

      // The search spy should have been called for both patterns.
      //
      // 日本語
      // どちらのパターンでも、検索のスパイが呼び出されているはずです。
      expect(mockFileSearch.search).toHaveBeenCalledWith(
        'b',
        expect.any(Object),
      );
    });
  });

  // 【補足】フックが無効化（`@` 補完モードを抜けた等）されたときの状態リセット。
  describe('State Management', () => {
    it('should reset the state when disabled after being in a READY state', async () => {
      const structure: FileSystemStructure = { 'a.txt': '' };
      testRootDir = await createTmpDir(structure);

      const { result, rerender } = renderHook(
        ({ enabled }) =>
          useTestHarnessForAtCompletion(enabled, 'a', mockConfig, testRootDir),
        { initialProps: { enabled: true } },
      );

      // Wait for the hook to be ready and have suggestions
      //
      // 日本語
      // フックの準備ができ、候補が揃うまで待ちます。
      await waitFor(() => {
        expect(result.current.suggestions.map((s) => s.value)).toEqual([
          'a.txt',
        ]);
      });

      // Now, disable the hook
      // ここでフックを無効化する
      rerender({ enabled: false });

      // The suggestions should be cleared immediately because of the RESET action
      //
      // 日本語
      // RESET アクションにより、候補は即座に消去されるはずです。
      expect(result.current.suggestions).toEqual([]);
    });

    it('should reset the state when disabled after being in an ERROR state', async () => {
      testRootDir = await createTmpDir({});

      // Force an error during initialization
      //
      // 日本語
      // 初期化中に意図的にエラーを起こします。
      const mockFileSearch: FileSearch = {
        initialize: vi
          .fn()
          .mockRejectedValue(new Error('Initialization failed')),
        search: vi.fn(),
      };
      vi.spyOn(FileSearchFactory, 'create').mockReturnValue(mockFileSearch);

      const { result, rerender } = renderHook(
        ({ enabled }) =>
          useTestHarnessForAtCompletion(enabled, '', mockConfig, testRootDir),
        { initialProps: { enabled: true } },
      );

      // Wait for the hook to enter the error state
      //
      // 日本語
      // フックがエラー状態になるまで待ちます。
      await waitFor(() => {
        expect(result.current.isLoadingSuggestions).toBe(false);
      });
      expect(result.current.suggestions).toEqual([]); // No suggestions on error （エラー時は候補なし）

      // Now, disable the hook
      // ここでフックを無効化する
      rerender({ enabled: false });

      // The state should still be reset (though visually it's the same)
      // We can't directly inspect the internal state, but we can ensure it doesn't crash
      // and the suggestions remain empty.
      //
      // 日本語
      // それでも状態はリセットされるはず（見た目は同じだが）。
      // 内部状態は直接調べられないが、クラッシュせず候補が空のままであることは確認できる。
      expect(result.current.suggestions).toEqual([]);
    });
  });

  // 【補足】除外設定と Config の扱い。
  describe('Filtering and Configuration', () => {
    // 【補足】.gitignore に書かれたもの（dist/, *.log）は候補に出さない。.git ディレクトリ自体も出ない。
    // 除外が効かないと、ビルド成果物やログが大量に候補に並んでしまう。
    it('should respect .gitignore files', async () => {
      const gitignoreContent = ['dist/', '*.log'].join('\n');
      const structure: FileSystemStructure = {
        '.git': {},
        '.gitignore': gitignoreContent,
        dist: {},
        'test.log': '',
        src: {},
      };
      testRootDir = await createTmpDir(structure);

      const { result } = renderHook(() =>
        useTestHarnessForAtCompletion(true, '', mockConfig, testRootDir),
      );

      await waitFor(() => {
        expect(result.current.suggestions.length).toBeGreaterThan(0);
      });

      expect(result.current.suggestions.map((s) => s.value)).toEqual([
        'src/',
        '.gitignore',
      ]);
    });

    // 【補足】設定 customIgnoreFiles に指定した無視ファイル（.cursorignore）の内容だけが反映され、
    // 指定していない .agentignore の内容（agent-secret.txt）は除外されないことを確認する。
    it('should respect configured custom qwen ignore files', async () => {
      const structure: FileSystemStructure = {
        '.cursorignore': 'cursor-secret.txt',
        '.agentignore': 'agent-secret.txt',
        'cursor-secret.txt': '',
        'agent-secret.txt': '',
        'visible.txt': '',
      };
      testRootDir = await createTmpDir(structure);

      const customIgnoreConfig = {
        getEnableRecursiveFileSearch: () => true,
        getFileFilteringOptions: vi.fn(() => ({
          respectGitIgnore: true,
          respectQwenIgnore: true,
          customIgnoreFiles: ['.cursorignore'],
        })),
        getFileFilteringEnableFuzzySearch: () => true,
      } as unknown as Config;

      const { result } = renderHook(() =>
        useTestHarnessForAtCompletion(
          true,
          '',
          customIgnoreConfig,
          testRootDir,
        ),
      );

      await waitFor(() => {
        expect(result.current.suggestions.length).toBeGreaterThan(0);
      });

      expect(result.current.suggestions.map((s) => s.value)).toEqual([
        '.agentignore',
        '.cursorignore',
        'agent-secret.txt',
        'visible.txt',
      ]);
    });

    // 【補足】Config が未ロード（undefined）でも既定値で動作する。node_modules も除外されずに出る。
    it('should work correctly when config is undefined', async () => {
      const structure: FileSystemStructure = {
        node_modules: {},
        src: {},
      };
      testRootDir = await createTmpDir(structure);

      const { result } = renderHook(() =>
        useTestHarnessForAtCompletion(true, '', undefined, testRootDir),
      );

      await waitFor(() => {
        expect(result.current.suggestions.length).toBeGreaterThan(0);
      });

      expect(result.current.suggestions.map((s) => s.value)).toEqual([
        'node_modules/',
        'src/',
      ]);
    });

    // 【補足】作業ディレクトリ（cwd）が変わったら、古い候補を捨ててファイル一覧を作り直す。
    it('should reset and re-initialize when the cwd changes', async () => {
      const structure1: FileSystemStructure = { 'file1.txt': '' };
      const rootDir1 = await createTmpDir(structure1);
      const structure2: FileSystemStructure = { 'file2.txt': '' };
      const rootDir2 = await createTmpDir(structure2);

      const { result, rerender } = renderHook(
        ({ cwd, pattern }) =>
          useTestHarnessForAtCompletion(true, pattern, mockConfig, cwd),
        {
          initialProps: {
            cwd: rootDir1,
            pattern: 'file',
          },
        },
      );

      // Wait for initial suggestions from the first directory
      //
      // 日本語
      // 最初のディレクトリから初回の候補が届くまで待ちます。
      await waitFor(() => {
        expect(result.current.suggestions.map((s) => s.value)).toEqual([
          'file1.txt',
        ]);
      });

      // Change the CWD
      // 作業ディレクトリを変更する
      act(() => {
        rerender({ cwd: rootDir2, pattern: 'file' });
      });

      // After CWD changes, suggestions should be cleared and it should load again.
      //
      // 日本語
      // 作業ディレクトリの変更後は候補を消し、再度読み込みを始める必要があります。
      await waitFor(() => {
        expect(result.current.isLoadingSuggestions).toBe(true);
        expect(result.current.suggestions).toEqual([]);
      });

      // Wait for the new suggestions from the second directory
      //
      // 日本語
      // 2つ目のディレクトリから新しい候補が届くまで待ちます。
      await waitFor(() => {
        expect(result.current.suggestions.map((s) => s.value)).toEqual([
          'file2.txt',
        ]);
      });
      expect(result.current.isLoadingSuggestions).toBe(false);

      await cleanupTmpDir(rootDir1);
      await cleanupTmpDir(rootDir2);
    });

    // 【補足】再帰検索を無効にすると、サブディレクトリ内のファイル（src/index.js）は候補に出さない。
    // 巨大なリポジトリで一覧作成が重い場合の設定。
    it('should perform a non-recursive search when enableRecursiveFileSearch is false', async () => {
      const structure: FileSystemStructure = {
        'file.txt': '',
        src: {
          'index.js': '',
        },
      };
      testRootDir = await createTmpDir(structure);

      const nonRecursiveConfig = {
        getEnableRecursiveFileSearch: () => false,
        getFileFilteringOptions: vi.fn(() => ({
          respectGitIgnore: true,
          respectQwenIgnore: true,
        })),
        getFileFilteringEnableFuzzySearch: () => true,
      } as unknown as Config;

      const { result } = renderHook(() =>
        useTestHarnessForAtCompletion(
          true,
          '',
          nonRecursiveConfig,
          testRootDir,
        ),
      );

      await waitFor(() => {
        expect(result.current.suggestions.length).toBeGreaterThan(0);
      });

      // Should only contain top-level items
      //
      // 日本語
      // 最上位の項目だけを含むはずです。
      expect(result.current.suggestions.map((s) => s.value)).toEqual([
        'src/',
        'file.txt',
      ]);
    });
  });

  // 【補足】MCP リソース補完。MCP（Model Context Protocol）サーバーはファイルや文書などを「リソース」
  // （URI で識別）として公開でき、`@サーバー名:URI` と入力するとその内容をプロンプトに添付できる。
  // ここでは getMcpServers（設定済みサーバー一覧）と getResourceRegistry（取得済みリソース一覧）を
  // モックして、`@server:` に続く入力からリソース候補が正しく作られるかを検証する。
  describe('MCP resource completion', () => {
    it('suggests resource URIs for @server: when the server is configured', async () => {
      testRootDir = await createTmpDir({ 'file.txt': '' });
      const resourceConfig = {
        ...mockConfig,
        getMcpServers: () => ({ myserver: {} }),
        getResourceRegistry: () => ({
          getResourcesByServer: (name: string) =>
            name === 'myserver'
              ? [
                  { uri: 'res://alpha', name: 'a', serverName: 'myserver' },
                  { uri: 'res://beta', name: 'b', serverName: 'myserver' },
                ]
              : [],
        }),
      } as unknown as Config;

      const { result } = renderHook(() =>
        useTestHarnessForAtCompletion(
          true,
          'myserver:res://a',
          resourceConfig,
          testRootDir,
        ),
      );

      await waitFor(() => {
        expect(result.current.suggestions.length).toBeGreaterThan(0);
      });
      // Only 'res://alpha' prefix-matches 'res://a'.
      // 'res://a' に前方一致するのは 'res://alpha' だけ。
      expect(result.current.suggestions.map((s) => s.value)).toEqual([
        'myserver:res://alpha',
      ]);
    });

    it('falls through to filesystem search when the prefix is not a configured server', async () => {
      testRootDir = await createTmpDir({ 'notes.txt': '' });
      const resourceConfig = {
        ...mockConfig,
        getMcpServers: () => ({ myserver: {} }),
        getResourceRegistry: () => ({ getResourcesByServer: () => [] }),
      } as unknown as Config;

      const { result } = renderHook(() =>
        useTestHarnessForAtCompletion(
          true,
          'notes',
          resourceConfig,
          testRootDir,
        ),
      );

      await waitFor(() => {
        expect(result.current.suggestions.length).toBeGreaterThan(0);
      });
      // 'notes' has no ':' → not a resource pattern → filesystem search.
      // 'notes' には ':' が無い → リソース指定の形ではない → ファイルシステム検索になる。
      expect(result.current.suggestions.map((s) => s.value)).toContain(
        'notes.txt',
      );
    });

    it('ranks prefix matches above mid-string matches', async () => {
      testRootDir = await createTmpDir({ 'file.txt': '' });
      const resourceConfig = {
        ...mockConfig,
        getMcpServers: () => ({ myserver: {} }),
        getResourceRegistry: () => ({
          getResourcesByServer: () => [
            // contains 'doc' mid-string
            // 途中に 'doc' を含む
            { uri: 'api/doc', name: 'a', serverName: 'myserver' },
            // starts with 'doc'
            // 'doc' で始まる
            { uri: 'doc/readme', name: 'b', serverName: 'myserver' },
          ],
        }),
      } as unknown as Config;

      const { result } = renderHook(() =>
        useTestHarnessForAtCompletion(
          true,
          'myserver:doc',
          resourceConfig,
          testRootDir,
        ),
      );

      await waitFor(() => {
        expect(result.current.suggestions.length).toBeGreaterThan(0);
      });
      // Prefix match first, then the mid-string match.
      // 前方一致を先に、その後に途中一致を並べる。
      expect(result.current.suggestions.map((s) => s.value)).toEqual([
        'myserver:doc/readme',
        'myserver:api/doc',
      ]);
    });

    // 【補足】未信頼フォルダではリソース URI を候補に出さない（MCP サーバーの情報を露出させない
    // セキュリティ上の制約）。候補が出ないことを確かめるため、waitFor ではなく固定で 300ms 待ってから確認する。
    it('does not surface resource URIs in an untrusted folder', async () => {
      testRootDir = await createTmpDir({ 'file.txt': '' });
      const resourceConfig = {
        ...mockConfig,
        isTrustedFolder: () => false,
        getMcpServers: () => ({ myserver: {} }),
        getResourceRegistry: () => ({
          getResourcesByServer: () => [
            { uri: 'res://secret', name: 's', serverName: 'myserver' },
          ],
        }),
      } as unknown as Config;

      const { result } = renderHook(() =>
        useTestHarnessForAtCompletion(
          true,
          'myserver:res',
          resourceConfig,
          testRootDir,
        ),
      );

      // getMcpResourceSuggestions returns null in an untrusted folder, so the
      // hook falls through to filesystem search (which finds nothing for
      // 'myserver:res'); the resource URI must never appear.
      //
      // 日本語
      // 未信頼フォルダでは getMcpResourceSuggestions が null を返すので、フックはファイルシステム検索に
      // 移る（'myserver:res' に一致するファイルは無い）。リソース URI が現れることは決してあってはならない。
      await new Promise((r) => setTimeout(r, 300));
      expect(result.current.suggestions.map((s) => s.value)).not.toContain(
        'myserver:res://secret',
      );
    });

    it('resolves a server name containing a colon (longest-prefix)', async () => {
      testRootDir = await createTmpDir({ 'file.txt': '' });
      // Both "my" and "my:server" configured → longest-prefix picks "my:server".
      // "my" と "my:server" の両方が設定済み → 最長一致で "my:server" が選ばれる。
      // 【補足】サーバー名自体に ':' を含められるため、最初の ':' で区切ると誤ったサーバーになる。
      const resourceConfig = {
        ...mockConfig,
        getMcpServers: () => ({ my: {}, 'my:server': {} }),
        getResourceRegistry: () => ({
          getResourcesByServer: (name: string) =>
            name === 'my:server'
              ? [{ uri: 'res://doc', name: 'd', serverName: 'my:server' }]
              : [],
        }),
      } as unknown as Config;

      const { result } = renderHook(() =>
        useTestHarnessForAtCompletion(
          true,
          'my:server:res',
          resourceConfig,
          testRootDir,
        ),
      );

      await waitFor(() => {
        expect(result.current.suggestions.length).toBeGreaterThan(0);
      });
      expect(result.current.suggestions.map((s) => s.value)).toEqual([
        'my:server:res://doc',
      ]);
    });

    // 【補足】URI だけでなく、人が読みやすい名前（name / title）でもリソースを検索できる。
    it('matches a resource by its friendly name/title, not just the URI', async () => {
      testRootDir = await createTmpDir({ 'file.txt': '' });
      const resourceConfig = {
        ...mockConfig,
        getMcpServers: () => ({ demo: {} }),
        getResourceRegistry: () => ({
          getResourcesByServer: (name: string) =>
            name === 'demo'
              ? [
                  {
                    uri: 'file:///docs/spec.md',
                    name: 'spec',
                    title: 'Project Spec',
                    serverName: 'demo',
                  },
                ]
              : [],
        }),
      } as unknown as Config;

      const { result } = renderHook(() =>
        useTestHarnessForAtCompletion(
          true,
          'demo:Project',
          resourceConfig,
          testRootDir,
        ),
      );

      await waitFor(() => {
        expect(result.current.suggestions.length).toBeGreaterThan(0);
      });
      // 'Project' matches only the title 'Project Spec', not the URI; the
      // injected value is still the canonical URI reference.
      //
      // 日本語
      // 'Project' はタイトル 'Project Spec' にだけ一致し、URI には一致しない。それでも入力欄に
      // 挿入される値は正式な URI 参照のままである。
      expect(result.current.suggestions.map((s) => s.value)).toEqual([
        'demo:file:///docs/spec.md',
      ]);
    });

    it('matches the URI case-insensitively', async () => {
      testRootDir = await createTmpDir({ 'file.txt': '' });
      const resourceConfig = {
        ...mockConfig,
        getMcpServers: () => ({ demo: {} }),
        getResourceRegistry: () => ({
          getResourcesByServer: () => [
            { uri: 'file:///docs/Spec.md', name: 's', serverName: 'demo' },
          ],
        }),
      } as unknown as Config;

      const { result } = renderHook(() =>
        useTestHarnessForAtCompletion(
          true,
          'demo:spec',
          resourceConfig,
          testRootDir,
        ),
      );

      await waitFor(() => {
        expect(result.current.suggestions.length).toBeGreaterThan(0);
      });
      // Lowercase 'spec' still matches 'file:///docs/Spec.md'.
      // 小文字の 'spec' でも 'file:///docs/Spec.md' に一致する（大文字小文字を区別しない）。
      expect(result.current.suggestions.map((s) => s.value)).toEqual([
        'demo:file:///docs/Spec.md',
      ]);
    });

    // 【補足】並び順のルール: 「前方一致 > 部分一致」が最優先、同じ一致種別なら「URI > 名前」。
    // つまり URI 前方一致(0) → 名前前方一致(1) → URI 部分一致(2) → 名前部分一致(3) の順。
    it('ranks prefix above substring and URI above name across both fields', async () => {
      testRootDir = await createTmpDir({ 'file.txt': '' });
      const resourceConfig = {
        ...mockConfig,
        getMcpServers: () => ({ demo: {} }),
        getResourceRegistry: () => ({
          getResourcesByServer: () => [
            { uri: 'y', name: 'my doc', serverName: 'demo' }, // name substring → rank 3 （名前の部分一致）
            { uri: 'api/doc', name: 'zzz', serverName: 'demo' }, // uri substring → rank 2 （URI の部分一致）
            { uri: 'x', name: 'doc-notes', serverName: 'demo' }, // name prefix → rank 1 （名前の前方一致）
            { uri: 'doc/a', name: 'zzz', serverName: 'demo' }, // uri prefix → rank 0 （URI の前方一致）
          ],
        }),
      } as unknown as Config;

      const { result } = renderHook(() =>
        useTestHarnessForAtCompletion(
          true,
          'demo:doc',
          resourceConfig,
          testRootDir,
        ),
      );

      await waitFor(() => {
        expect(result.current.suggestions.length).toBeGreaterThan(0);
      });
      expect(result.current.suggestions.map((s) => s.value)).toEqual([
        'demo:doc/a',
        'demo:x',
        'demo:api/doc',
        'demo:y',
      ]);
    });

    // 【補足】候補の説明欄（description）には URI ではなく読みやすいタイトルを表示する。
    it('surfaces the friendly name as the suggestion description', async () => {
      testRootDir = await createTmpDir({ 'file.txt': '' });
      const resourceConfig = {
        ...mockConfig,
        getMcpServers: () => ({ demo: {} }),
        getResourceRegistry: () => ({
          getResourcesByServer: () => [
            {
              uri: 'file:///docs/spec.md',
              name: 'spec',
              title: 'Project Spec',
              serverName: 'demo',
            },
          ],
        }),
      } as unknown as Config;

      const { result } = renderHook(() =>
        useTestHarnessForAtCompletion(
          true,
          'demo:spec',
          resourceConfig,
          testRootDir,
        ),
      );

      await waitFor(() => {
        expect(result.current.suggestions.length).toBeGreaterThan(0);
      });
      expect(result.current.suggestions[0].description).toBe('Project Spec');
    });
  });

  // 【補足】`@mcp:` に続けて入力すると、MCP サーバー自体への言及（`@mcp:サーバー名`）を候補にする。
  // このとき `demo:`（リソース一覧に入るための候補）は出さない。
  describe('MCP server mention completion', () => {
    it('suggests @mcp:<server> mentions for @mcp: queries', async () => {
      testRootDir = await createTmpDir({ 'file.txt': '' });
      const resourceConfig = {
        ...mockConfig,
        getMcpServers: () => ({ demo: {}, other: {} }),
      } as unknown as Config;

      const { result } = renderHook(() =>
        useTestHarnessForAtCompletion(
          true,
          'mcp:de',
          resourceConfig,
          testRootDir,
        ),
      );

      await waitFor(() => {
        expect(result.current.suggestions.length).toBeGreaterThan(0);
      });
      expect(result.current.suggestions.map((s) => s.value)).toContain(
        'mcp:demo',
      );
      expect(result.current.suggestions.map((s) => s.value)).not.toContain(
        'demo:',
      );
    });
  });

  // 【補足】`@my` のようにサーバー名の一部だけを入力した場合でも、ファイル候補と並べて MCP サーバーを
  // 候補に出し、ユーザーがサーバーの存在に気付けるようにする。
  // - `mcp:myserver`（サーバー言及）は先頭、isDirectory=false（選ぶと確定）
  // - `myserver:`（リソース一覧へ進む入口）は isDirectory=true（選ぶとさらに補完が続く）
  describe('MCP server discovery', () => {
    it('suggests matching servers (with resources) alongside files for a bare @<partial>', async () => {
      testRootDir = await createTmpDir({ 'my-notes.txt': '' });
      const resourceConfig = {
        ...mockConfig,
        getMcpServers: () => ({ myserver: {} }),
        getResourceRegistry: () => ({
          getResourcesByServer: (name: string) =>
            name === 'myserver'
              ? [{ uri: 'res://x', name: 'x', serverName: 'myserver' }]
              : [],
        }),
      } as unknown as Config;

      const { result } = renderHook(() =>
        useTestHarnessForAtCompletion(true, 'my', resourceConfig, testRootDir),
      );

      await waitFor(() => {
        expect(result.current.suggestions.length).toBeGreaterThan(0);
      });
      const values = result.current.suggestions.map((s) => s.value);
      expect(values[0]).toBe('mcp:myserver');
      expect(values).toContain('myserver:');
      expect(values).toContain('my-notes.txt');
      const mentionSug = result.current.suggestions.find(
        (s) => s.value === 'mcp:myserver',
      );
      expect(mentionSug?.isDirectory).toBe(false);
      const serverSug = result.current.suggestions.find(
        (s) => s.value === 'myserver:',
      );
      expect(serverSug?.isDirectory).toBe(true);
    });

    // 【補足】`@` だけを入力した直後は、ファイル候補とサーバー言及は出すが、`myserver:` の入口は出さない
    // （候補が多くなりすぎないように）。
    it('suggests MCP mentions for the empty @ trigger alongside files', async () => {
      testRootDir = await createTmpDir({ 'file.txt': '' });
      const resourceConfig = {
        ...mockConfig,
        getMcpServers: () => ({ myserver: {} }),
        getResourceRegistry: () => ({
          getResourcesByServer: () => [
            { uri: 'res://x', name: 'x', serverName: 'myserver' },
          ],
        }),
      } as unknown as Config;

      const { result } = renderHook(() =>
        useTestHarnessForAtCompletion(true, '', resourceConfig, testRootDir),
      );

      await waitFor(() => {
        expect(result.current.suggestions.length).toBeGreaterThan(0);
      });
      const values = result.current.suggestions.map((s) => s.value);
      expect(values).toContain('file.txt');
      expect(values).toContain('mcp:myserver');
      expect(values).not.toContain('myserver:');
    });

    // 【補足】リソースを 1 つも公開していないサーバーは `server:` 入口を出さない（進んでも空のため）。
    it('does not suggest servers that expose no resources', async () => {
      testRootDir = await createTmpDir({ 'my-notes.txt': '' });
      const resourceConfig = {
        ...mockConfig,
        getMcpServers: () => ({ myserver: {} }),
        getResourceRegistry: () => ({ getResourcesByServer: () => [] }),
      } as unknown as Config;

      const { result } = renderHook(() =>
        useTestHarnessForAtCompletion(true, 'my', resourceConfig, testRootDir),
      );

      await waitFor(() => {
        expect(result.current.suggestions.length).toBeGreaterThan(0);
      });
      const values = result.current.suggestions.map((s) => s.value);
      expect(values).not.toContain('myserver:');
      expect(values).toContain('my-notes.txt');
    });

    // 【補足】未信頼フォルダでは MCP サーバーの入口を出さない。ファイル候補は通常どおり出る。
    it('does not suggest servers in an untrusted folder', async () => {
      testRootDir = await createTmpDir({ 'my-notes.txt': '' });
      const resourceConfig = {
        ...mockConfig,
        isTrustedFolder: () => false,
        getMcpServers: () => ({ myserver: {} }),
        getResourceRegistry: () => ({
          getResourcesByServer: () => [
            { uri: 'res://x', name: 'x', serverName: 'myserver' },
          ],
        }),
      } as unknown as Config;

      const { result } = renderHook(() =>
        useTestHarnessForAtCompletion(true, 'my', resourceConfig, testRootDir),
      );

      await waitFor(() => {
        expect(result.current.suggestions.length).toBeGreaterThan(0);
      });
      const values = result.current.suggestions.map((s) => s.value);
      expect(values).not.toContain('myserver:');
      expect(values).toContain('my-notes.txt');
    });

    // 【補足】MCP 由来の候補には category: 'mcp' を付け、UI 側で種類別に表示・移動できるようにする。
    it('tags MCP server and resource suggestions with category mcp', async () => {
      testRootDir = await createTmpDir({ 'file.txt': '' });
      const resourceConfig = {
        ...mockConfig,
        getMcpServers: () => ({ myserver: {} }),
        getResourceRegistry: () => ({
          getResourcesByServer: (name: string) =>
            name === 'myserver'
              ? [{ uri: 'res://x', name: 'x', serverName: 'myserver' }]
              : [],
        }),
      } as unknown as Config;

      const { result } = renderHook(() =>
        useTestHarnessForAtCompletion(true, 'my', resourceConfig, testRootDir),
      );

      await waitFor(() => {
        expect(result.current.suggestions.length).toBeGreaterThan(0);
      });
      const mcpSuggestions = result.current.suggestions.filter(
        (s) => s.value === 'mcp:myserver' || s.value === 'myserver:',
      );
      expect(mcpSuggestions.length).toBeGreaterThan(0);
      for (const s of mcpSuggestions) {
        expect(s.category).toBe('mcp');
      }
    });
  });

  // 【補足】サーバー名を付けずに `@部分文字列` と入力した場合でも、全サーバーのリソース
  // （getAllResources）から横断的に検索して候補に出す。挿入値は `サーバー名:URI` の形になる。
  describe('Global MCP resource completion', () => {
    it('matches resources globally for a bare @<partial> with no server prefix', async () => {
      testRootDir = await createTmpDir({ 'unrelated.txt': '' });
      const resourceConfig = {
        ...mockConfig,
        getMcpServers: () => ({ 'asys-mcp-http': {} }),
        getResourceRegistry: () => ({
          getResourcesByServer: () => [],
          getAllResources: () => [
            {
              uri: 'asight://skills/ppu_bubble',
              name: 'bubble',
              serverName: 'asys-mcp-http',
            },
            {
              uri: 'asight://skills/ppu_op',
              name: 'op',
              serverName: 'asys-mcp-http',
            },
          ],
        }),
      } as unknown as Config;

      const { result } = renderHook(() =>
        useTestHarnessForAtCompletion(
          true,
          'asight',
          resourceConfig,
          testRootDir,
        ),
      );

      await waitFor(() => {
        expect(result.current.suggestions.length).toBeGreaterThan(0);
      });
      // 'asight' is not a configured server name and carries no ':' — yet both
      // resources match by URI prefix and are injected as @server:uri.
      //
      // 日本語
      // 'asight' は設定済みのサーバー名ではなく ':' も含まない — それでも両方のリソースが URI の前方一致で
      // 一致し、@server:uri の形で挿入される。
      const values = result.current.suggestions.map((s) => s.value);
      expect(values).toContain('asys-mcp-http:asight://skills/ppu_bubble');
      expect(values).toContain('asys-mcp-http:asight://skills/ppu_op');
    });

    it('matches a resource globally by its friendly name/title', async () => {
      testRootDir = await createTmpDir({ 'file.txt': '' });
      const resourceConfig = {
        ...mockConfig,
        getMcpServers: () => ({ demo: {} }),
        getResourceRegistry: () => ({
          getResourcesByServer: () => [],
          getAllResources: () => [
            {
              uri: 'file:///x/spec.md',
              name: 'spec',
              title: 'Project Spec',
              serverName: 'demo',
            },
          ],
        }),
      } as unknown as Config;

      const { result } = renderHook(() =>
        useTestHarnessForAtCompletion(
          true,
          'Project',
          resourceConfig,
          testRootDir,
        ),
      );

      await waitFor(() => {
        expect(result.current.suggestions.length).toBeGreaterThan(0);
      });
      expect(result.current.suggestions.map((s) => s.value)).toContain(
        'demo:file:///x/spec.md',
      );
    });

    it('prepends globally-matched resources before file results', async () => {
      // A file AND a resource both match 'doc'.
      // ファイルとリソースの両方が 'doc' に一致する。
      testRootDir = await createTmpDir({ 'doc.txt': '' });
      const resourceConfig = {
        ...mockConfig,
        getMcpServers: () => ({ demo: {} }),
        getResourceRegistry: () => ({
          getResourcesByServer: () => [],
          getAllResources: () => [
            { uri: 'doc://readme', name: 'r', serverName: 'demo' },
          ],
        }),
      } as unknown as Config;

      const { result } = renderHook(() =>
        useTestHarnessForAtCompletion(true, 'doc', resourceConfig, testRootDir),
      );

      await waitFor(() => {
        expect(result.current.suggestions.length).toBeGreaterThan(1);
      });
      const values = result.current.suggestions.map((s) => s.value);
      const resIdx = values.indexOf('demo:doc://readme');
      const fileIdx = values.indexOf('doc.txt');
      expect(resIdx).toBeGreaterThanOrEqual(0);
      expect(fileIdx).toBeGreaterThanOrEqual(0);
      // Resources come first so a file flood can't bury them.
      // リソースを先に並べ、大量のファイル候補に埋もれないようにする。
      expect(resIdx).toBeLessThan(fileIdx);
    });

    // 【補足】`@` だけのときは全リソース横断検索をしない（全リソースが並んでしまうため）。
    it('does not surface global resources for the empty @ trigger (files only)', async () => {
      testRootDir = await createTmpDir({ 'file.txt': '' });
      const resourceConfig = {
        ...mockConfig,
        getMcpServers: () => ({ demo: {} }),
        getResourceRegistry: () => ({
          getResourcesByServer: () => [],
          getAllResources: () => [
            { uri: 'res://x', name: 'x', serverName: 'demo' },
          ],
        }),
      } as unknown as Config;

      const { result } = renderHook(() =>
        useTestHarnessForAtCompletion(true, '', resourceConfig, testRootDir),
      );

      await waitFor(() => {
        expect(result.current.suggestions.length).toBeGreaterThan(0);
      });
      const values = result.current.suggestions.map((s) => s.value);
      expect(values).toContain('file.txt');
      expect(values).not.toContain('demo:res://x');
    });

    // 【補足】未信頼フォルダでは横断検索でもリソースを出さない。出ないことの確認なので固定時間待つ。
    it('does not surface global resources in an untrusted folder', async () => {
      testRootDir = await createTmpDir({ 'file.txt': '' });
      const resourceConfig = {
        ...mockConfig,
        isTrustedFolder: () => false,
        getMcpServers: () => ({ demo: {} }),
        getResourceRegistry: () => ({
          getResourcesByServer: () => [],
          getAllResources: () => [
            { uri: 'asight://secret', name: 's', serverName: 'demo' },
          ],
        }),
      } as unknown as Config;

      const { result } = renderHook(() =>
        useTestHarnessForAtCompletion(
          true,
          'asight',
          resourceConfig,
          testRootDir,
        ),
      );

      await new Promise((r) => setTimeout(r, 300));
      expect(result.current.suggestions.map((s) => s.value)).not.toContain(
        'demo:asight://secret',
      );
    });
  });

  // 【補足】過去のセッション（`@session:ID` で参照できる会話履歴）の候補をファイル候補とマージする。
  // 候補が無い場合はファイル候補だけが出ることも確認する。
  describe('Session suggestions', () => {
    it('merges session suggestions into file search results', async () => {
      const structure: FileSystemStructure = { 'file.txt': '' };
      testRootDir = await createTmpDir(structure);

      mockGetSessionSuggestions.mockResolvedValue([
        {
          label: 'Fix auth bug',
          value: 'session:id-1',
          category: 'session',
        },
      ]);

      const { result } = renderHook(() =>
        useTestHarnessForAtCompletion(true, '', mockConfig, testRootDir),
      );

      await waitFor(() => {
        expect(result.current.suggestions.length).toBeGreaterThan(0);
      });

      const values = result.current.suggestions.map((s) => s.value);
      expect(values).toContain('session:id-1');
      expect(values).toContain('file.txt');
    });

    it('shows file results when getSessionSuggestions returns empty', async () => {
      const structure: FileSystemStructure = { 'file.txt': '' };
      testRootDir = await createTmpDir(structure);

      mockGetSessionSuggestions.mockResolvedValue([]);

      const { result } = renderHook(() =>
        useTestHarnessForAtCompletion(true, '', mockConfig, testRootDir),
      );

      await waitFor(() => {
        expect(result.current.suggestions.length).toBeGreaterThan(0);
      });

      expect(result.current.suggestions.map((s) => s.value)).toContain(
        'file.txt',
      );
      expect(
        result.current.suggestions.some((s) => s.category === 'session'),
      ).toBe(false);
    });
  });
});
