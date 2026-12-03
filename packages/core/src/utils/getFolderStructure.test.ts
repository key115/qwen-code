/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fsPromises from 'node:fs/promises';
import * as os from 'node:os';
import { getFolderStructure } from './getFolderStructure.js';
import { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import * as path from 'node:path';

// 【補足】このファイルの役割: getFolderStructure.ts（ディレクトリをツリー状の文字列にする関数）の単体テスト。
// この文字列は、LLM に作業ディレクトリの概要を伝える環境コンテキスト（packages/core/src/core/environmentContext.ts）
// や read_many_files ツール（packages/core/src/tools/readManyFiles.ts）で使われる。
// 実際の一時ディレクトリ（os.tmpdir() 配下）にファイルを作ってから呼び出し、出力文字列を丸ごと比較する。
// 主な検証観点:
// - ツリーの描画形式（├─── / └─── / │、フォルダ名末尾のパス区切り文字 path.sep）
// - 既定・独自の除外フォルダ（node_modules など）は中身を展開せず「名前/...」と表示すること
// - maxItems（表示件数の上限）による打ち切りと、打ち切ったことを示す "..." の付け方
// - .gitignore / .qwenignore の反映（FileDiscoveryService 経由）とその無効化オプション
// path.sep を使うのは、Windows（\）と Unix（/）のどちらでも同じテストが通るようにするため。

describe('getFolderStructure', () => {
  let testRootDir: string;

  async function createEmptyDir(...pathSegments: string[]) {
    const fullPath = path.join(testRootDir, ...pathSegments);
    await fsPromises.mkdir(fullPath, { recursive: true });
  }

  // Creates an empty file at each path, given as segments under the root.
  // ルート配下のパスを「区切られた要素の配列」で受け取り、それぞれに空ファイルを作る。
  // 【補足】例: createTestFiles(['a.txt'], ['sub', 'b.md']) → <root>/a.txt と <root>/sub/b.md を作成。
  async function createTestFiles(...files: string[][]) {
    for (const pathSegments of files) {
      const fullPath = path.join(testRootDir, ...pathSegments);
      await fsPromises.mkdir(path.dirname(fullPath), { recursive: true });
      await fsPromises.writeFile(fullPath, '');
    }
  }

  // The lines every rendering starts with: the item budget, then the root.
  // どの出力も必ずこの行で始まる: 表示件数の上限（item budget）、続いてルートディレクトリ。
  const treeHeader = (maxItems: number) =>
    `Showing up to ${maxItems} items:\n\n${testRootDir}${path.sep}`;

  // 【補足】各テストごとに専用の一時ディレクトリを作り、終了後に丸ごと削除する（テスト間の干渉防止）。
  beforeEach(async () => {
    testRootDir = await fsPromises.mkdtemp(
      path.join(os.tmpdir(), 'folder-structure-test-'),
    );
  });

  afterEach(async () => {
    await fsPromises.rm(testRootDir, { recursive: true, force: true });
  });

  const createABFiles = () =>
    createTestFiles(['fileA1.ts'], ['fileA2.js'], ['subfolderB', 'fileB1.md']);

  it('should return basic folder structure', async () => {
    await createABFiles();

    const structure = await getFolderStructure(testRootDir);
    expect(structure.trim()).toBe(`${treeHeader(20)}
├───fileA1.ts
├───fileA2.js
└───subfolderB${path.sep}
    └───fileB1.md`);
  });

  it('should handle an empty folder', async () => {
    const structure = await getFolderStructure(testRootDir);
    expect(structure.trim()).toBe(treeHeader(20));
  });

  // 【補足】既定の除外対象（node_modules 等）はフォルダ自体は表示されるが中身は展開されず "..." になる。
  // 隠しファイル（.hiddenfile）や空フォルダは除外されない点もここで確認している。
  it('should ignore folders specified in ignoredFolders (default)', async () => {
    await createTestFiles(['.hiddenfile'], ['file1.txt']);
    await createEmptyDir('emptyFolder');
    await createTestFiles(
      ['node_modules', 'somepackage', 'index.js'],
      ['subfolderA', 'fileA1.ts'],
      ['subfolderA', 'fileA2.js'],
      ['subfolderA', 'subfolderB', 'fileB1.md'],
    );

    const structure = await getFolderStructure(testRootDir);
    expect(structure.trim()).toBe(`${treeHeader(20)}
├───.hiddenfile
├───file1.txt
├───emptyFolder${path.sep}
├───node_modules${path.sep}...
└───subfolderA${path.sep}
    ├───fileA1.ts
    ├───fileA2.js
    └───subfolderB${path.sep}
        └───fileB1.md`);
  });

  it('should ignore folders specified in custom ignoredFolders', async () => {
    await createTestFiles(['.hiddenfile'], ['file1.txt']);
    await createEmptyDir('emptyFolder');
    await createTestFiles(
      ['node_modules', 'somepackage', 'index.js'],
      ['subfolderA', 'fileA1.ts'],
    );

    const structure = await getFolderStructure(testRootDir, {
      ignoredFolders: new Set(['subfolderA', 'node_modules']),
    });
    expect(structure.trim()).toBe(`${treeHeader(20)}
├───.hiddenfile
├───file1.txt
├───emptyFolder${path.sep}
├───node_modules${path.sep}...
└───subfolderA${path.sep}...`);
  });

  it('should filter files by fileIncludePattern', async () => {
    await createABFiles();

    const structure = await getFolderStructure(testRootDir, {
      fileIncludePattern: /\.ts$/,
    });
    expect(structure.trim()).toBe(`${treeHeader(20)}
├───fileA1.ts
└───subfolderB${path.sep}`);
  });

  // 【補足】maxItems は表示する項目（ファイル＋フォルダ）の総数の上限。幅優先（BFS）で数えるため、
  // ルート直下の 3 項目で上限に達し、subfolderB の中身は "..." で省略される。
  it('should handle maxItems truncation for files within a folder', async () => {
    await createABFiles();

    const structure = await getFolderStructure(testRootDir, { maxItems: 3 });
    expect(structure.trim()).toBe(`${treeHeader(3)}
├───fileA1.ts
├───fileA2.js
└───subfolderB${path.sep}
    └───...`);
  });

  it('should handle maxItems truncation for subfolders', async () => {
    for (let i = 0; i < 5; i++) {
      await createTestFiles([`folder-${i}`, 'child.txt']);
    }

    const structure = await getFolderStructure(testRootDir, { maxItems: 4 });
    expect(structure.trim()).toBe(`${treeHeader(4)}
├───folder-0${path.sep}
│   └───...
├───folder-1${path.sep}
│   └───...
├───folder-2${path.sep}
│   └───...
├───folder-3${path.sep}
│   └───...
└───...`);
  });

  // 【補足】上限が 1 のように極端に小さくても、例外にならず 1 件表示＋残りを "..." で示すことを確認する。
  it('should handle maxItems that only allows the root folder itself', async () => {
    await createTestFiles(
      ['fileA1.ts'],
      ['fileA2.ts'],
      ['subfolderB', 'fileB1.ts'],
    );

    const structure = await getFolderStructure(testRootDir, { maxItems: 1 });
    expect(structure.trim()).toBe(`${treeHeader(1)}
├───fileA1.ts
├───...
└───...`);
  });

  // 【補足】存在しないパスでも例外を投げず、エラー文言を含む文字列を返す（LLM へのコンテキスト生成を止めないため）。
  it('should handle non-existent directory', async () => {
    const nonExistentPath = path.join(testRootDir, 'non-existent');
    const structure = await getFolderStructure(nonExistentPath);
    expect(structure).toContain(
      `Error: Could not read directory "${nonExistentPath}". Check path and permissions.`,
    );
  });

  it('should handle deep folder structure within limits', async () => {
    await createTestFiles(['level1', 'level2', 'level3', 'file.txt']);

    const structure = await getFolderStructure(testRootDir, { maxItems: 10 });
    expect(structure.trim()).toBe(`${treeHeader(10)}
└───level1${path.sep}
    └───level2${path.sep}
        └───level3${path.sep}
            └───file.txt`);
  });

  it('should truncate deep folder structure if maxItems is small', async () => {
    await createTestFiles(['level1', 'level2', 'level3', 'file.txt']);

    const structure = await getFolderStructure(testRootDir, { maxItems: 3 });
    expect(structure.trim()).toBe(`${treeHeader(3)}
└───level1${path.sep}
    └───level2${path.sep}
        └───level3${path.sep}
            └───...`);
  });

  // A folder queued but never expanded was rendered as a bare leaf, exactly
  // like a genuinely empty folder, so the same tree described `withContents`
  // as empty or not depending only on the budget.
  //
  // 日本語
  // キューに積まれたが一度も展開されなかったフォルダは、本当に空のフォルダとまったく同じ「葉」として
  // 描画されていた。そのため同じツリーでも、件数の上限次第で `withContents` が空に見えたり見えなかったりした
  // （その回帰テスト）。
  // 【補足】LLM が「空のフォルダだ」と誤解しないよう、未展開フォルダには必ず "..." を付ける必要がある。
  it('marks a folder whose contents the budget never reached', async () => {
    await createTestFiles(['a.txt'], ['withContents', 'hidden.txt']);

    const truncated = await getFolderStructure(testRootDir, { maxItems: 2 });
    const complete = await getFolderStructure(testRootDir, { maxItems: 50 });

    expect(truncated).toContain(`withContents${path.sep}`);
    expect(truncated).toContain('...');
    // The file is out of budget either way; what matters is that the folder is
    // not presented as fully known.
    // いずれにせよファイルは上限外で表示されない。重要なのは、フォルダが「中身まで分かっている」
    // かのように表示されないこと。
    expect(truncated).not.toContain('hidden.txt');

    // Guard against over-correcting: given room, the folder expands and no
    // truncation indicator appears anywhere.
    // 修正の行き過ぎへの備え: 上限に余裕があればフォルダは展開され、省略記号はどこにも現れない。
    expect(complete).toContain('hidden.txt');
    expect(complete).not.toContain('...');
  });

  // The other direction: a folder that really is empty and really was read
  // must not gain a marker suggesting there is more to see.
  // 逆方向の確認: 本当に空で、実際に読み取られたフォルダには、「まだ続きがある」と思わせる印を付けてはならない。
  it('does not mark an empty folder that was fully read', async () => {
    await createEmptyDir('genuinelyEmpty');

    const structure = await getFolderStructure(testRootDir, { maxItems: 50 });

    expect(structure).toContain(`genuinelyEmpty${path.sep}`);
    expect(structure).not.toContain('...');
  });

  // Writes `ignoreFile` with `rules`, then files the rules may hide or keep.
  // `ignoreFile`（.gitignore や .qwenignore）に `rules` を書き込み、続いてそのルールで隠される／残るファイルを作る。
  async function createIgnoreFixture(ignoreFile: string, rules: string) {
    await fsPromises.writeFile(path.join(testRootDir, ignoreFile), rules);
    await createTestFiles(
      ['file1.txt'],
      ['node_modules', 'some-package', 'index.js'],
      ['ignored.txt'],
      ['.gemini', 'config.yaml'],
      ['.gemini', 'logs.json'],
    );
  }

  // 【補足】ignore ファイルを解釈する FileDiscoveryService を渡して呼ぶヘルパー。
  // `Parameters<typeof getFolderStructure>[1]` は「getFolderStructure の第 2 引数の型」を関数定義から取り出す
  // TypeScript のユーティリティ型（型を重複定義しなくて済む）。...options で追加オプションを上書きできる。
  const structureWithFileService = (
    options: Parameters<typeof getFolderStructure>[1] = {},
  ) =>
    getFolderStructure(testRootDir, {
      fileService: new FileDiscoveryService(testRootDir),
      ...options,
    });

  describe('with gitignore', () => {
    // 【補足】.gitignore は Git リポジトリ内でのみ有効になるため、.git ディレクトリを作ってリポジトリに見せかける。
    // 'node_modules/\n.gemini/*\n!/.gemini/config.yaml' は「.gemini 配下を除外しつつ config.yaml だけ再包含する」否定パターン（!）の確認。
    beforeEach(async () => {
      await createEmptyDir('.git');
    });

    it('should ignore files and folders specified in .gitignore', async () => {
      await createIgnoreFixture(
        '.gitignore',
        'ignored.txt\nnode_modules/\n.gemini/*\n!/.gemini/config.yaml',
      );

      const structure = await structureWithFileService();

      expect(structure).not.toContain('ignored.txt');
      expect(structure).toContain(`node_modules${path.sep}...`);
      expect(structure).not.toContain('logs.json');
      expect(structure).toContain('config.yaml');
      expect(structure).toContain('file1.txt');
    });

    it('should not ignore files if respectGitIgnore is false', async () => {
      await fsPromises.writeFile(
        path.join(testRootDir, '.gitignore'),
        'ignored.txt',
      );
      await createTestFiles(['file1.txt'], ['ignored.txt']);

      const structure = await structureWithFileService({
        fileFilteringOptions: {
          respectQwenIgnore: false,
          respectGitIgnore: false,
        },
      });

      expect(structure).toContain('ignored.txt');
      expect(structure).toContain('file1.txt');
    });
  });

  describe('with qwenignore', () => {
    const qwenignoreRules =
      'ignored.txt\nnode_modules/\n.gemini/\n!/.gemini/config.yaml';

    it('should ignore qwenignore files by default', async () => {
      await createIgnoreFixture('.qwenignore', qwenignoreRules);

      const structure = await structureWithFileService();
      expect(structure).not.toContain('ignored.txt');
      expect(structure).toContain(`node_modules${path.sep}...`);
      expect(structure).not.toContain('logs.json');
    });

    it('should not ignore files if respectQwenIgnore is false', async () => {
      await createIgnoreFixture('.qwenignore', qwenignoreRules);

      const structure = await structureWithFileService({
        fileFilteringOptions: {
          respectQwenIgnore: false,
          // 【注意: 実装との差異】下の行末コメントは "gemini ignore" と書いているが、実際に無効化しているのは
          // .qwenignore（respectQwenIgnore: false）で、.gitignore の尊重は true のまま（名称変更前の名残）。
          respectGitIgnore: true, // Explicitly disable gemini ignore only （gemini ignore だけを明示的に無効化する）
        },
      });
      expect(structure).toContain('ignored.txt');
      // node_modules is still ignored by default
      // node_modules は既定の除外対象なので、依然として中身は展開されない
      expect(structure).toContain(`node_modules${path.sep}...`);
    });
  });
});
