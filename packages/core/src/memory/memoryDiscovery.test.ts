/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: memoryDiscovery.ts の単体テスト。QWEN.md / AGENTS.md などのコンテキストファイル
// （ユーザーが書く指示ファイル。自動メモリとは別物）を階層的に探索・連結する loadServerHierarchicalMemory() と、
// 表示用パス整形 formatContextFileDisplayPath() を検証する。
// 検証の主な観点:
// - 探索範囲: グローバル（~/.qwen/QWEN.md）→ 上位ディレクトリ → プロジェクトルート → CWD の順。サブディレクトリは読まない。
//   Git ルート（.git ディレクトリ/ファイル）より上は読まない。未信頼ワークスペースではワークスペース内を読まない。
// - include ディレクトリ・拡張機能のファイル、`<projectRoot>/.qwen/QWEN.local.md`（個人用の枠）の扱い。
// - InstructionsLoaded 通知（フック連携用）の memoryType / loadReason / @import の親子関係。
// - シンボリックリンクや @import による同一ファイルの重複読み込み防止。
// 実ファイルシステムの一時ディレクトリを使い、os.homedir() だけをモックしてホームディレクトリを差し替える。
// 本体の呼び出し元: packages/core/src/config/config.ts（メモリ再読み込み）、packages/cli/src/config/config.ts（起動時）。
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fsPromises from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  loadServerHierarchicalMemory,
  formatContextFileDisplayPath,
} from './memoryDiscovery.js';
import {
  setMemoryFilename,
  DEFAULT_CONTEXT_FILENAME,
  AGENT_CONTEXT_FILENAME,
  LOCAL_CONTEXT_FILENAME,
} from '../utils/memory-constants.js';
import { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import { QWEN_DIR } from '../utils/paths.js';
import type { InstructionsLoadedNotification } from './memoryDiscovery.js';

// 【補足】debugLogger をモックに差し替え、警告ログ（通知失敗時など）の出力をテストで検証できるようにする。
// vi.hoisted は vi.mock のファクトリ（import より先に巻き上げて実行される）から参照できるよう変数も巻き上げる。
const mockLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: () => mockLogger,
}));

// 【補足】os モジュールの homedir() だけをモック関数にし、他は実物を使う。beforeEach で一時ディレクトリ配下の
// userhome を返すよう設定し、実際のユーザーのホーム（~/.qwen/QWEN.md など）を読まないようにする。
vi.mock('os', async (importOriginal) => {
  const actualOs = await importOriginal<typeof os>();
  return {
    ...actualOs,
    homedir: vi.fn(),
  };
});

describe('loadServerHierarchicalMemory', () => {
  // 【補足】ディレクトリ構成: <testRootDir>/project（プロジェクトルート）/src（CWD）、<testRootDir>/userhome（ホーム）。
  // DEFAULT_FOLDER_TRUST はフォルダ信頼（folder trust）の既定値で、多くのテストは信頼済みとして実行する。
  const DEFAULT_FOLDER_TRUST = true;
  let testRootDir: string;
  let cwd: string;
  let projectRoot: string;
  let homedir: string;

  // 【補足】ディレクトリを作るヘルパー。createTestFile は親ディレクトリごとファイルを作り、絶対パスを返す。
  async function createEmptyDir(fullPath: string) {
    await fsPromises.mkdir(fullPath, { recursive: true });
    return fullPath;
  }

  async function createTestFile(fullPath: string, fileContents: string) {
    await fsPromises.mkdir(path.dirname(fullPath), { recursive: true });
    await fsPromises.writeFile(fullPath, fileContents);
    return path.resolve(testRootDir, fullPath);
  }

  beforeEach(async () => {
    testRootDir = await fsPromises.mkdtemp(
      path.join(os.tmpdir(), 'folder-structure-test-'),
    );

    vi.resetAllMocks();
    // Set environment variables to indicate test environment
    // （テスト環境であることを示す環境変数を設定する）
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('VITEST', 'true');

    projectRoot = await createEmptyDir(path.join(testRootDir, 'project'));
    cwd = await createEmptyDir(path.join(projectRoot, 'src'));
    homedir = await createEmptyDir(path.join(testRootDir, 'userhome'));
    vi.mocked(os.homedir).mockReturnValue(homedir);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    // Some tests set this to a different value.
    // （一部のテストはこれを別の値に変えるので、既定のファイル名に戻す。）
    // 【補足】setMemoryFilename はモジュール内のグローバル状態を変えるため、戻さないと後続テストに影響する。
    setMemoryFilename(DEFAULT_CONTEXT_FILENAME);
    // Clean up the temporary directory to prevent resource leaks.
    // Use maxRetries option for robust cleanup without race conditions
    //
    // 日本語
    // リソースリークを防ぐため一時ディレクトリを削除する。
    // 競合状態に左右されず確実に削除できるよう maxRetries オプションを使う。
    await fsPromises.rm(testRootDir, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 10,
    });
  });

  // 【補足】未信頼（folderTrust=false）のワークスペースに関するテスト群。悪意あるリポジトリの QWEN.md が
  // システムプロンプトに注入されるのを防ぐため、ワークスペース内のファイルは読まない。
  describe('when untrusted', () => {
    it('does not load context files from untrusted workspaces', async () => {
      await createTestFile(
        path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
        'Project root memory',
      );
      await createTestFile(
        path.join(cwd, DEFAULT_CONTEXT_FILENAME),
        'Src directory memory',
      );
      const { fileCount } = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        false, // untrusted （信頼されていない）
      );

      expect(fileCount).toEqual(0);
    });

    // 【補足】未信頼でも、ワークスペース外にあるグローバルのコンテキストファイル（~/.qwen/QWEN.md）は読むことを確認する。
    it('loads context from outside the untrusted workspace', async () => {
      await createTestFile(
        path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
        'Project root memory',
      ); // Untrusted （未信頼の領域）
      await createTestFile(
        path.join(cwd, DEFAULT_CONTEXT_FILENAME),
        'Src directory memory',
      ); // Untrusted （未信頼の領域）

      const filepath = path.join(homedir, QWEN_DIR, DEFAULT_CONTEXT_FILENAME);
      await createTestFile(filepath, 'default context content'); // In user home dir (outside untrusted space). （ユーザーのホーム内＝未信頼領域の外）
      const { fileCount, memoryContent } = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        false, // untrusted （信頼されていない）
      );

      expect(fileCount).toEqual(1);
      expect(memoryContent).toContain(path.relative(cwd, filepath).toString());
    });
  });

  // 【補足】ファイルが 1 つも無ければ空文字列・0 件の結果になることを確認する。
  // expect.any(String) は「任意の文字列ならよい」というマッチャー（projectRoot の具体値は問わない）。
  it('should return empty memory and count if no context files are found', async () => {
    const result = await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
    );

    expect(result).toEqual({
      memoryContent: '',
      fileCount: 0,
      contextFilePaths: [],
      ruleCount: 0,
      conditionalRules: [],
      projectRoot: expect.any(String),
    });
  });

  // 【補足】explicitOnly モードでは、暗黙の探索（グローバル、上方向、ルール `.qwen/rules/`）を一切行わないことを確認する。
  // 第 6〜8 引数は importFormat（'tree'）、contextRuleExcludes（[]）、options。
  it('should skip implicit global, project, and rule discovery in explicit-only mode', async () => {
    await createTestFile(
      path.join(homedir, QWEN_DIR, DEFAULT_CONTEXT_FILENAME),
      'global context',
    );
    await createTestFile(
      path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
      'project context',
    );
    await createTestFile(
      path.join(cwd, DEFAULT_CONTEXT_FILENAME),
      'cwd context',
    );
    await createTestFile(
      path.join(projectRoot, QWEN_DIR, 'rules', 'baseline.md'),
      'project rule',
    );

    const result = await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
      'tree',
      [],
      { explicitOnly: true },
    );

    expect(result).toEqual({
      memoryContent: '',
      fileCount: 0,
      contextFilePaths: [],
      ruleCount: 0,
      conditionalRules: [],
      projectRoot: expect.any(String),
    });
  });

  // 【補足】explicitOnly モードでも、明示的に渡した include ディレクトリのファイルだけは読むことを確認する。
  // 連結結果は「--- Context from: <パス> ---」と「--- End of Context from: <パス> ---」で各ファイルを囲む形式。
  it('should still load context from explicit include directories in explicit-only mode', async () => {
    const extraDir = await createEmptyDir(path.join(testRootDir, 'explicit'));
    const explicitContextFile = await createTestFile(
      path.join(extraDir, DEFAULT_CONTEXT_FILENAME),
      'explicit context',
    );
    await createTestFile(
      path.join(homedir, QWEN_DIR, DEFAULT_CONTEXT_FILENAME),
      'global context',
    );
    await createTestFile(
      path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
      'project context',
    );
    await createTestFile(
      path.join(projectRoot, QWEN_DIR, 'rules', 'baseline.md'),
      'project rule',
    );

    const result = await loadServerHierarchicalMemory(
      cwd,
      [extraDir],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
      'tree',
      [],
      { explicitOnly: true },
    );

    expect(result).toEqual({
      memoryContent: `--- Context from: ${path.relative(cwd, explicitContextFile)} ---\nexplicit context\n--- End of Context from: ${path.relative(cwd, explicitContextFile)} ---`,
      fileCount: 1,
      contextFilePaths: [path.relative(cwd, explicitContextFile)],
      ruleCount: 0,
      conditionalRules: [],
      projectRoot: expect.any(String),
    });
  });

  // 【補足】グローバルのファイルだけがある場合。表示用パス（contextFilePaths）はホームからの相対で「~/...」形式になる。
  it('should load only the global context file if present and others are not (default filename)', async () => {
    const defaultContextFile = await createTestFile(
      path.join(homedir, QWEN_DIR, DEFAULT_CONTEXT_FILENAME),
      'default context content',
    );

    const result = await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
    );

    expect(result).toEqual({
      memoryContent: `--- Context from: ${path.relative(cwd, defaultContextFile)} ---\ndefault context content\n--- End of Context from: ${path.relative(cwd, defaultContextFile)} ---`,
      fileCount: 1,
      contextFilePaths: [
        path.join('~', path.relative(homedir, defaultContextFile)),
      ],
      ruleCount: 0,
      conditionalRules: [],
      projectRoot: expect.any(String),
    });
  });

  // 【補足】setMemoryFilename() でファイル名を変更した場合、グローバルでもその名前のファイルを読むことを確認する。
  it('should load only the global custom context file if present and filename is changed', async () => {
    const customFilename = 'CUSTOM_AGENTS.md';
    setMemoryFilename(customFilename);

    const customContextFile = await createTestFile(
      path.join(homedir, QWEN_DIR, customFilename),
      'custom context content',
    );

    const result = await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
    );

    expect(result).toEqual({
      memoryContent: `--- Context from: ${path.relative(cwd, customContextFile)} ---\ncustom context content\n--- End of Context from: ${path.relative(cwd, customContextFile)} ---`,
      fileCount: 1,
      contextFilePaths: [
        path.join('~', path.relative(homedir, customContextFile)),
      ],
      ruleCount: 0,
      conditionalRules: [],
      projectRoot: expect.any(String),
    });
  });

  // 【補足】CWD からプロジェクトルートへ上方向にたどり、上位（プロジェクトルート）→ 下位（CWD）の順に連結することを確認する。
  it('should load context files by upward traversal with custom filename', async () => {
    const customFilename = 'PROJECT_CONTEXT.md';
    setMemoryFilename(customFilename);

    const projectContextFile = await createTestFile(
      path.join(projectRoot, customFilename),
      'project context content',
    );
    const cwdContextFile = await createTestFile(
      path.join(cwd, customFilename),
      'cwd context content',
    );

    const result = await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
    );

    expect(result).toEqual({
      memoryContent: `--- Context from: ${path.relative(cwd, projectContextFile)} ---\nproject context content\n--- End of Context from: ${path.relative(cwd, projectContextFile)} ---\n\n--- Context from: ${path.relative(cwd, cwdContextFile)} ---\ncwd context content\n--- End of Context from: ${path.relative(cwd, cwdContextFile)} ---`,
      fileCount: 2,
      contextFilePaths: [
        path.relative(cwd, projectContextFile),
        path.relative(cwd, cwdContextFile),
      ],
      ruleCount: 0,
      conditionalRules: [],
      projectRoot: expect.any(String),
    });
  });

  // 【補足】CWD のサブディレクトリにあるファイルは読まない（下方向には探索しない）ことを、カスタムファイル名で確認する。
  it('should load context files from CWD with custom filename (not subdirectories)', async () => {
    const customFilename = 'LOCAL_CONTEXT.md';
    setMemoryFilename(customFilename);

    await createTestFile(
      path.join(cwd, 'subdir', customFilename),
      'Subdir custom memory',
    );
    await createTestFile(path.join(cwd, customFilename), 'CWD custom memory');

    const result = await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
    );

    // Only upward traversal is performed, subdirectory files are not loaded
    // （上方向の探索だけを行い、サブディレクトリのファイルは読み込まない）
    expect(result).toEqual({
      memoryContent: `--- Context from: ${customFilename} ---\nCWD custom memory\n--- End of Context from: ${customFilename} ---`,
      fileCount: 1,
      contextFilePaths: [customFilename],
      ruleCount: 0,
      conditionalRules: [],
      projectRoot: expect.any(String),
    });
  });

  // 【補足】既定のファイル名（QWEN.md）で上方向探索と連結順を確認する。
  it('should load context files by upward traversal with default filename', async () => {
    const projectRootMemoryFile = await createTestFile(
      path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
      'Project root memory',
    );
    const srcMemoryFile = await createTestFile(
      path.join(cwd, DEFAULT_CONTEXT_FILENAME),
      'Src directory memory',
    );

    const result = await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
    );

    expect(result).toEqual({
      memoryContent: `--- Context from: ${path.relative(cwd, projectRootMemoryFile)} ---\nProject root memory\n--- End of Context from: ${path.relative(cwd, projectRootMemoryFile)} ---\n\n--- Context from: ${path.relative(cwd, srcMemoryFile)} ---\nSrc directory memory\n--- End of Context from: ${path.relative(cwd, srcMemoryFile)} ---`,
      fileCount: 2,
      contextFilePaths: [
        path.relative(cwd, projectRootMemoryFile),
        path.relative(cwd, srcMemoryFile),
      ],
      ruleCount: 0,
      conditionalRules: [],
      projectRoot: expect.any(String),
    });
  });

  // 【補足】既定のファイル名でもサブディレクトリを読まないことを確認する。
  it('should only load context files from CWD, not subdirectories', async () => {
    await createTestFile(
      path.join(cwd, 'subdir', DEFAULT_CONTEXT_FILENAME),
      'Subdir memory',
    );
    await createTestFile(
      path.join(cwd, DEFAULT_CONTEXT_FILENAME),
      'CWD memory',
    );

    const result = await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
    );

    // Subdirectory files are not loaded, only CWD and upward
    // （サブディレクトリのファイルは読まず、CWD とその上方向だけを読む）
    expect(result).toEqual({
      memoryContent: `--- Context from: ${DEFAULT_CONTEXT_FILENAME} ---\nCWD memory\n--- End of Context from: ${DEFAULT_CONTEXT_FILENAME} ---`,
      fileCount: 1,
      contextFilePaths: [DEFAULT_CONTEXT_FILENAME],
      ruleCount: 0,
      conditionalRules: [],
      projectRoot: expect.any(String),
    });
  });

  // 【補足】連結順が「グローバル → より上位 → プロジェクトルート → CWD」になることを確認する。
  // 後に連結されたもの（より具体的な場所）ほどモデルにとって優先度の高い指示として読まれる想定。
  // この構成には .git が無いため、プロジェクトルートより上（testRootDir）のファイルも読まれる。
  it('should load and correctly order global and upward context files', async () => {
    const defaultContextFile = await createTestFile(
      path.join(homedir, QWEN_DIR, DEFAULT_CONTEXT_FILENAME),
      'default context content',
    );
    const rootMemoryFile = await createTestFile(
      path.join(testRootDir, DEFAULT_CONTEXT_FILENAME),
      'Project parent memory',
    );
    const projectRootMemoryFile = await createTestFile(
      path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
      'Project root memory',
    );
    const cwdMemoryFile = await createTestFile(
      path.join(cwd, DEFAULT_CONTEXT_FILENAME),
      'CWD memory',
    );
    await createTestFile(
      path.join(cwd, 'sub', DEFAULT_CONTEXT_FILENAME),
      'Subdir memory',
    );

    const result = await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
    );

    // Subdirectory files are not loaded, only global and upward from CWD
    // （サブディレクトリのファイルは読まず、グローバルと CWD からの上方向だけを読む）
    expect(result).toEqual({
      memoryContent: `--- Context from: ${path.relative(cwd, defaultContextFile)} ---\ndefault context content\n--- End of Context from: ${path.relative(cwd, defaultContextFile)} ---\n\n--- Context from: ${path.relative(cwd, rootMemoryFile)} ---\nProject parent memory\n--- End of Context from: ${path.relative(cwd, rootMemoryFile)} ---\n\n--- Context from: ${path.relative(cwd, projectRootMemoryFile)} ---\nProject root memory\n--- End of Context from: ${path.relative(cwd, projectRootMemoryFile)} ---\n\n--- Context from: ${path.relative(cwd, cwdMemoryFile)} ---\nCWD memory\n--- End of Context from: ${path.relative(cwd, cwdMemoryFile)} ---`,
      fileCount: 4,
      contextFilePaths: [
        path.join('~', path.relative(homedir, defaultContextFile)),
        path.relative(cwd, rootMemoryFile),
        path.relative(cwd, projectRootMemoryFile),
        path.relative(cwd, cwdMemoryFile),
      ],
      ruleCount: 0,
      conditionalRules: [],
      projectRoot: expect.any(String),
    });
  });

  // 【補足】プロジェクトルートに .git（ディレクトリ、または worktree / submodule で使われる .git ファイル）があれば、
  // そこで上方向探索を止め、それより上（testRootDir）の QWEN.md / AGENTS.md は読まないことを確認する。
  // setMemoryFilename に配列を渡すと、複数のファイル名（QWEN.md と AGENTS.md）を両方探索対象にできる。
  it.each(['directory', 'file'] as const)(
    'stops loading context at the Git root with a .git %s',
    async (gitMarker) => {
      setMemoryFilename([DEFAULT_CONTEXT_FILENAME, AGENT_CONTEXT_FILENAME]);
      if (gitMarker === 'directory') {
        await createEmptyDir(path.join(projectRoot, '.git'));
      } else {
        await createTestFile(
          path.join(projectRoot, '.git'),
          'gitdir: elsewhere',
        );
      }

      const expectedPaths: string[] = [];
      for (const filename of [
        DEFAULT_CONTEXT_FILENAME,
        AGENT_CONTEXT_FILENAME,
      ]) {
        await createTestFile(
          path.join(testRootDir, filename),
          `Parent ${filename} must stay out`,
        );
        const rootFile = await createTestFile(
          path.join(projectRoot, filename),
          `Root ${filename} is loaded`,
        );
        const cwdFile = await createTestFile(
          path.join(cwd, filename),
          `CWD ${filename} is loaded`,
        );
        expectedPaths.push(
          path.relative(cwd, rootFile),
          path.relative(cwd, cwdFile),
        );
      }

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        DEFAULT_FOLDER_TRUST,
      );

      expect(result.fileCount).toBe(4);
      expect(result.contextFilePaths).toEqual(expectedPaths);
      for (const filename of [
        DEFAULT_CONTEXT_FILENAME,
        AGENT_CONTEXT_FILENAME,
      ]) {
        expect(result.memoryContent).toContain(`Root ${filename} is loaded`);
        expect(result.memoryContent).toContain(`CWD ${filename} is loaded`);
        expect(result.memoryContent).not.toContain(
          `Parent ${filename} must stay out`,
        );
      }
    },
  );

  // 【補足】拡張機能（extension）が登録したコンテキストファイルのパスも読み込まれることを確認する。
  it('should load extension context file paths', async () => {
    const extensionFilePath = await createTestFile(
      path.join(testRootDir, 'extensions/ext1/QWEN.md'),
      'Extension memory content',
    );

    const result = await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [extensionFilePath],
      DEFAULT_FOLDER_TRUST,
    );

    expect(result).toEqual({
      memoryContent: `--- Context from: ${path.relative(cwd, extensionFilePath)} ---\nExtension memory content\n--- End of Context from: ${path.relative(cwd, extensionFilePath)} ---`,
      fileCount: 1,
      contextFilePaths: [path.relative(cwd, extensionFilePath)],
      ruleCount: 0,
      conditionalRules: [],
      projectRoot: expect.any(String),
    });
  });

  // 【補足】拡張機能のファイル名が QWEN.md 以外（system-prompt.md）でも内容は連結され、表示用パスにも載ることを確認する。
  // fileCount は設定上のファイル名に一致した件数なので 0 のまま。
  it('announces extension context files with custom basenames', async () => {
    const extensionFilePath = await createTestFile(
      path.join(testRootDir, 'extensions/ext1/system-prompt.md'),
      'Extension custom context content',
    );

    const result = await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [extensionFilePath],
      DEFAULT_FOLDER_TRUST,
    );

    // The file is attached by concatenateInstructions even though its
    // basename is not a configured memory filename, so it must be announced.
    // （ファイル名が設定されたメモリファイル名ではなくても、concatenateInstructions によって添付されるので、
    // 読み込んだファイルとして告知（contextFilePaths に列挙）されなければならない。）
    expect(result.fileCount).toBe(0);
    expect(result.memoryContent).toContain('Extension custom context content');
    expect(result.contextFilePaths).toEqual([
      path.relative(cwd, extensionFilePath),
    ]);
  });

  // 【補足】空白文字だけのファイルは件数には数えるが、内容は空で、表示用パスにも載せないことを確認する。
  it('counts but does not announce whitespace-only context files', async () => {
    await createTestFile(path.join(cwd, DEFAULT_CONTEXT_FILENAME), '   \n\t ');

    const result = await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
    );

    // The file is discovered, but its blank content never reaches the system
    // prompt, so it must not be announced as attached.
    // （ファイルは発見されるが、空白だけの内容はシステムプロンプトに届かないので、添付済みとして告知してはならない。）
    expect(result.fileCount).toBe(1);
    expect(result.memoryContent).toBe('');
    expect(result.contextFilePaths).toEqual([]);
  });

  // 【補足】onInstructionsLoaded コールバックが、読み込んだファイルごとに memoryType（user / project / extension）と
  // loadReason（'session_start'）付きで呼ばれることを確認する。フック（hooks）の InstructionsLoaded イベントの元になる。
  // expect.arrayContaining は「少なくともこれらの要素を含む」（順不同）というマッチャー。
  it('notifies when startup instruction files are loaded', async () => {
    const globalFile = await createTestFile(
      path.join(homedir, QWEN_DIR, DEFAULT_CONTEXT_FILENAME),
      'global context',
    );
    const projectFile = await createTestFile(
      path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
      'project context',
    );
    const extensionFile = await createTestFile(
      path.join(testRootDir, 'extensions/ext1/QWEN.md'),
      'extension context',
    );
    const notifications: InstructionsLoadedNotification[] = [];

    await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [extensionFile],
      DEFAULT_FOLDER_TRUST,
      'tree',
      [],
      {
        onInstructionsLoaded: (notification) => {
          notifications.push(notification);
        },
      },
    );

    expect(notifications).toEqual(
      expect.arrayContaining([
        {
          filePath: globalFile,
          memoryType: 'user',
          loadReason: 'session_start',
        },
        {
          filePath: projectFile,
          memoryType: 'project',
          loadReason: 'session_start',
        },
        {
          filePath: extensionFile,
          memoryType: 'extension',
          loadReason: 'session_start',
        },
      ]),
    );
  });

  // 【補足】options.loadReason に 'refresh' を渡した（/memory refresh 等の明示的な再読み込み）場合、通知の理由も 'refresh' になることを確認する。
  it('uses refresh load reason for explicit memory refreshes', async () => {
    const projectFile = await createTestFile(
      path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
      'project context',
    );
    const notifications: InstructionsLoadedNotification[] = [];

    await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
      'tree',
      [],
      {
        loadReason: 'refresh',
        onInstructionsLoaded: (notification) => {
          notifications.push(notification);
        },
      },
    );

    expect(notifications).toEqual(
      expect.arrayContaining([
        {
          filePath: projectFile,
          memoryType: 'project',
          loadReason: 'refresh',
        },
      ]),
    );
  });

  // 【補足】ホームディレクトリ自体が Git リポジトリ（.git あり）で CWD がホームの場合、~/.qwen/QWEN.md は 'user'、
  // ホーム直下の QWEN.md は 'project' と分類されることを確認する。
  it('classifies home-directory project files as project memory', async () => {
    await createEmptyDir(path.join(homedir, '.git'));
    const globalFile = await createTestFile(
      path.join(homedir, QWEN_DIR, DEFAULT_CONTEXT_FILENAME),
      'global context',
    );
    const projectFile = await createTestFile(
      path.join(homedir, DEFAULT_CONTEXT_FILENAME),
      'home project context',
    );
    const notifications: InstructionsLoadedNotification[] = [];

    await loadServerHierarchicalMemory(
      homedir,
      [],
      new FileDiscoveryService(homedir),
      [],
      DEFAULT_FOLDER_TRUST,
      'tree',
      [],
      {
        onInstructionsLoaded: (notification) => {
          notifications.push(notification);
        },
      },
    );

    expect(notifications).toContainEqual({
      filePath: globalFile,
      memoryType: 'user',
      loadReason: 'session_start',
    });
    expect(notifications).toContainEqual({
      filePath: projectFile,
      memoryType: 'project',
      loadReason: 'session_start',
    });
  });

  // 【補足】QWEN.md 内の `@./included.md`（@import 構文）で取り込まれたファイルも、loadReason='include' と、
  // 起点（triggerFilePath）・直接の親（parentFilePath）付きで通知されることを確認する。
  // 取り込まれたファイルの通知は、取り込み元の通知より先に来る（展開が先に完了する）ことも確認している。
  it('notifies when imported instruction files are loaded', async () => {
    await createEmptyDir(path.join(projectRoot, '.git'));
    const importedFile = await createTestFile(
      path.join(projectRoot, 'included.md'),
      'included content',
    );
    const projectFile = await createTestFile(
      path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
      'project context @./included.md',
    );
    const notifications: InstructionsLoadedNotification[] = [];

    await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
      'tree',
      [],
      {
        onInstructionsLoaded: (notification) => {
          notifications.push(notification);
        },
      },
    );

    expect(notifications).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          filePath: projectFile,
          memoryType: 'project',
          loadReason: 'session_start',
        }),
        expect.objectContaining({
          filePath: importedFile,
          memoryType: 'project',
          loadReason: 'include',
          triggerFilePath: projectFile,
          parentFilePath: projectFile,
        }),
      ]),
    );
    expect(
      notifications.findIndex((item) => item.filePath === projectFile),
    ).toBeGreaterThan(
      notifications.findIndex((item) => item.filePath === importedFile),
    );
  });

  // 【補足】取り込まれたファイルの memoryType は、取り込み元（ホーム直下の QWEN.md → 'user'）を引き継ぐことを確認する。
  it('inherits memory type from the importing instruction file', async () => {
    const importedFile = await createTestFile(
      path.join(homedir, 'rules', 'personal.md'),
      'personal included content',
    );
    const userFile = await createTestFile(
      path.join(homedir, DEFAULT_CONTEXT_FILENAME),
      'user context @./rules/personal.md',
    );
    const notifications: InstructionsLoadedNotification[] = [];

    await loadServerHierarchicalMemory(
      homedir,
      [],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
      'tree',
      [],
      {
        onInstructionsLoaded: (notification) => {
          notifications.push(notification);
        },
      },
    );

    expect(notifications).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          filePath: userFile,
          memoryType: 'user',
          loadReason: 'session_start',
        }),
        expect.objectContaining({
          filePath: importedFile,
          memoryType: 'user',
          loadReason: 'include',
          triggerFilePath: userFile,
          parentFilePath: userFile,
        }),
      ]),
    );
  });

  // 【補足】入れ子の @import（QWEN.md → personal.md → nested.md）でも、memoryType は最上位の起点ファイルから引き継ぎ、
  // parentFilePath は直接の親（personal.md）になることを確認する。
  it('inherits memory type from the root instruction file for nested imports', async () => {
    const nestedFile = await createTestFile(
      path.join(homedir, 'rules', 'nested.md'),
      'nested included content',
    );
    const importedFile = await createTestFile(
      path.join(homedir, 'rules', 'personal.md'),
      'personal included content @./nested.md',
    );
    const userFile = await createTestFile(
      path.join(homedir, DEFAULT_CONTEXT_FILENAME),
      'user context @./rules/personal.md',
    );
    const notifications: InstructionsLoadedNotification[] = [];

    await loadServerHierarchicalMemory(
      homedir,
      [],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
      'tree',
      [],
      {
        onInstructionsLoaded: (notification) => {
          notifications.push(notification);
        },
      },
    );

    expect(notifications).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          filePath: nestedFile,
          memoryType: 'user',
          loadReason: 'include',
          triggerFilePath: userFile,
          parentFilePath: importedFile,
        }),
      ]),
    );
  });

  // 【補足】入れ子の @import で、triggerFilePath は起点の QWEN.md、parentFilePath は直接の親 child.md になることを確認する。
  it('reports the root trigger and immediate parent for nested imports', async () => {
    await createEmptyDir(path.join(projectRoot, '.git'));
    const grandchildFile = await createTestFile(
      path.join(projectRoot, 'grandchild.md'),
      'grandchild content',
    );
    const childFile = await createTestFile(
      path.join(projectRoot, 'child.md'),
      'child content @./grandchild.md',
    );
    const projectFile = await createTestFile(
      path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
      'project context @./child.md',
    );
    const notifications: InstructionsLoadedNotification[] = [];

    await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
      'tree',
      [],
      {
        onInstructionsLoaded: (notification) => {
          notifications.push(notification);
        },
      },
    );

    // The grandchild is imported by child.md, but the chain was started by the
    // top-level discovered QWEN.md, so trigger != parent at depth > 1.
    // （grandchild は child.md から取り込まれるが、連鎖を始めたのは探索で見つかった最上位の QWEN.md なので、
    // 深さが 2 以上では trigger と parent が一致しない。）
    expect(notifications).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          filePath: grandchildFile,
          loadReason: 'include',
          triggerFilePath: projectFile,
          parentFilePath: childFile,
        }),
      ]),
    );
  });

  // 【補足】拡張機能のコンテキストファイルから取り込まれたファイルは 'extension' と分類されることを確認する。
  it('classifies extension-owned imports as extension memory', async () => {
    const extensionDir = path.join(testRootDir, 'extensions/ext1');
    const importedFile = await createTestFile(
      path.join(extensionDir, 'included.md'),
      'extension included content',
    );
    const extensionFile = await createTestFile(
      path.join(extensionDir, DEFAULT_CONTEXT_FILENAME),
      'extension context @./included.md',
    );
    const notifications: InstructionsLoadedNotification[] = [];

    await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [extensionFile],
      DEFAULT_FOLDER_TRUST,
      'tree',
      [],
      {
        onInstructionsLoaded: (notification) => {
          notifications.push(notification);
        },
      },
    );

    expect(notifications).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          filePath: importedFile,
          memoryType: 'extension',
          loadReason: 'include',
          triggerFilePath: extensionFile,
          parentFilePath: extensionFile,
        }),
      ]),
    );
  });

  // 【補足】通知コールバック（フック）が例外を投げても読み込み自体は成功し、警告ログだけを出すことを確認する。
  // フックの不具合でコンテキストが読み込まれなくなる事態を防ぐため。
  it('still loads memory when instruction load notification fails', async () => {
    const projectFile = await createTestFile(
      path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
      'project context',
    );

    const result = await loadServerHierarchicalMemory(
      cwd,
      [],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
      'tree',
      [],
      {
        onInstructionsLoaded: () => {
          throw new Error('hook failed');
        },
      },
    );

    expect(result.fileCount).toBe(1);
    expect(result.memoryContent).toContain(
      `--- Context from: ${path.relative(cwd, projectFile)} ---\nproject context`,
    );
    expect(mockLogger.warn).toHaveBeenCalledWith(
      `InstructionsLoaded notification failed for ${projectFile}: hook failed`,
    );
  });

  // 【補足】第 2 引数の include ディレクトリ（/directory add などで追加されたディレクトリ）からも読み込むことを確認する。
  it('should load memory from included directories', async () => {
    const includedDir = await createEmptyDir(
      path.join(testRootDir, 'included'),
    );
    const includedFile = await createTestFile(
      path.join(includedDir, DEFAULT_CONTEXT_FILENAME),
      'included directory memory',
    );

    const result = await loadServerHierarchicalMemory(
      cwd,
      [includedDir],
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
    );

    expect(result).toEqual({
      memoryContent: `--- Context from: ${path.relative(cwd, includedFile)} ---\nincluded directory memory\n--- End of Context from: ${path.relative(cwd, includedFile)} ---`,
      fileCount: 1,
      contextFilePaths: [path.relative(cwd, includedFile)],
      ruleCount: 0,
      conditionalRules: [],
      projectRoot: expect.any(String),
    });
  });

  // 【補足】複数の include ディレクトリを並行して処理しても、全ファイルが漏れなく読み込まれることを確認する。
  it('should handle multiple directories and files in parallel correctly', async () => {
    // Create multiple test directories with GEMINI.md files
    // （コンテキストファイルを持つテスト用ディレクトリを複数作る）
    // 【注意: 実装との差異】コメント中の GEMINI.md はフォーク元（Gemini CLI）の名残で、実際には DEFAULT_CONTEXT_FILENAME（QWEN.md）を作っている。
    const numDirs = 5;
    const createdFiles: string[] = [];

    for (let i = 0; i < numDirs; i++) {
      const dirPath = await createEmptyDir(
        path.join(testRootDir, `project-${i}`),
      );
      const filePath = await createTestFile(
        path.join(dirPath, DEFAULT_CONTEXT_FILENAME),
        `Content from project ${i}`,
      );
      createdFiles.push(filePath);
    }

    // Load memory from all directories
    // （すべてのディレクトリからメモリを読み込む）
    const result = await loadServerHierarchicalMemory(
      cwd,
      createdFiles.map((f) => path.dirname(f)),
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
    );

    // Should have loaded all files
    // （すべてのファイルを読み込んでいるはず）
    expect(result.fileCount).toBe(numDirs);

    // Content should include all project contents
    // （内容にはすべてのプロジェクトの内容が含まれているはず）
    for (let i = 0; i < numDirs; i++) {
      expect(result.memoryContent).toContain(`Content from project ${i}`);
    }
  });

  // 【補足】CWD（parent）からの探索と include ディレクトリ（child, parent）が重なっても、同じファイルを二重に連結しないことを確認する。
  it('should preserve order and prevent duplicates when processing multiple directories', async () => {
    // Create overlapping directory structure
    // （重なり合うディレクトリ構成を作る）
    const parentDir = await createEmptyDir(path.join(testRootDir, 'parent'));
    const childDir = await createEmptyDir(path.join(parentDir, 'child'));

    await createTestFile(
      path.join(parentDir, DEFAULT_CONTEXT_FILENAME),
      'Parent content',
    );
    await createTestFile(
      path.join(childDir, DEFAULT_CONTEXT_FILENAME),
      'Child content',
    );

    // Include both parent and child directories
    // （親と子の両方のディレクトリを含める）
    const result = await loadServerHierarchicalMemory(
      parentDir,
      [childDir, parentDir], // Deliberately include duplicates （わざと重複を含める）
      new FileDiscoveryService(projectRoot),
      [],
      DEFAULT_FOLDER_TRUST,
    );

    // Should have both files without duplicates
    // （両方のファイルを重複なく含んでいるはず）
    expect(result.fileCount).toBe(2);
    expect(result.memoryContent).toContain('Parent content');
    expect(result.memoryContent).toContain('Child content');

    // Check that files are not duplicated
    // （ファイルが重複していないことを確認する）
    const parentOccurrences = (
      result.memoryContent.match(/Parent content/g) || []
    ).length;
    const childOccurrences = (
      result.memoryContent.match(/Child content/g) || []
    ).length;
    expect(parentOccurrences).toBe(1);
    expect(childOccurrences).toBe(1);
  });

  describe('QWEN.local.md (project-local context file)', () => {
    // The local-context-file slot is anchored at `<projectRoot>/.qwen/`, where
    // projectRoot is the nearest ancestor containing a `.git` directory OR a
    // `.git` file (the latter is how git worktrees and submodules are marked).
    // Most tests in this block use the directory form; a few below cover the
    // file form and the no-project-root case explicitly.
    //
    // 日本語
    // ローカルコンテキストファイルの枠は `<projectRoot>/.qwen/` に固定される。ここで projectRoot とは、
    // `.git` ディレクトリまたは `.git` ファイル（後者は git worktree や submodule の目印）を含む最も近い祖先ディレクトリ。
    // このブロックのテストの多くはディレクトリ形式を使い、下の数件でファイル形式とプロジェクトルートが無いケースを明示的に扱う。
    // 【補足】QWEN.local.md は個人用の（通常は .gitignore される）指示ファイルで、共有の QWEN.md の後に読み、補足・上書きできる。
    beforeEach(async () => {
      await createEmptyDir(path.join(projectRoot, '.git'));
    });

    // 【補足】プロジェクトルートの .qwen/QWEN.local.md があれば読み込まれることを確認する。
    it('loads .qwen/QWEN.local.md from project root when present', async () => {
      const localFile = await createTestFile(
        path.join(projectRoot, QWEN_DIR, 'QWEN.local.md'),
        'local context content',
      );

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        DEFAULT_FOLDER_TRUST,
      );

      expect(result.fileCount).toBe(1);
      expect(result.memoryContent).toContain(
        `--- Context from: ${path.relative(cwd, localFile)} ---\nlocal context content`,
      );
    });

    // 【補足】QWEN.local.md の読み込み通知では memoryType が 'local' になることを確認する。
    it('notifies when QWEN.local.md is loaded', async () => {
      const localFile = await createTestFile(
        path.join(projectRoot, QWEN_DIR, LOCAL_CONTEXT_FILENAME),
        'local context content',
      );
      const notifications: InstructionsLoadedNotification[] = [];

      await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        DEFAULT_FOLDER_TRUST,
        'tree',
        [],
        {
          onInstructionsLoaded: (notification) => {
            notifications.push(notification);
          },
        },
      );

      expect(notifications).toEqual(
        expect.arrayContaining([
          {
            filePath: localFile,
            memoryType: 'local',
            loadReason: 'session_start',
          },
        ]),
      );
    });

    // 【補足】QWEN.local.md はプロジェクトルートの QWEN.md より後に連結される（個人の指示で共有の指示を上書きできる）ことを確認する。
    it('orders QWEN.local.md after the project-root QWEN.md', async () => {
      const projectFile = await createTestFile(
        path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
        'shared project context',
      );
      const localFile = await createTestFile(
        path.join(projectRoot, QWEN_DIR, 'QWEN.local.md'),
        'local override',
      );

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        DEFAULT_FOLDER_TRUST,
      );

      expect(result.fileCount).toBe(2);
      const projectIdx = result.memoryContent.indexOf(
        path.relative(cwd, projectFile),
      );
      const localIdx = result.memoryContent.indexOf(
        path.relative(cwd, localFile),
      );
      expect(projectIdx).toBeGreaterThanOrEqual(0);
      expect(localIdx).toBeGreaterThan(projectIdx);
    });

    // 【補足】CWD の QWEN.md を含むすべての階層的ファイルより後ろ（最後）に QWEN.local.md が来ることを確認する。
    it('orders QWEN.local.md after upward-traversed CWD QWEN.md', async () => {
      const projectFile = await createTestFile(
        path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
        'project root memory',
      );
      const cwdFile = await createTestFile(
        path.join(cwd, DEFAULT_CONTEXT_FILENAME),
        'cwd memory',
      );
      const localFile = await createTestFile(
        path.join(projectRoot, QWEN_DIR, 'QWEN.local.md'),
        'local memory',
      );

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        DEFAULT_FOLDER_TRUST,
      );

      expect(result.fileCount).toBe(3);
      const projectIdx = result.memoryContent.indexOf(
        path.relative(cwd, projectFile),
      );
      const cwdIdx = result.memoryContent.indexOf(path.relative(cwd, cwdFile));
      const localIdx = result.memoryContent.indexOf(
        path.relative(cwd, localFile),
      );
      expect(projectIdx).toBeGreaterThanOrEqual(0);
      expect(cwdIdx).toBeGreaterThan(projectIdx);
      expect(localIdx).toBeGreaterThan(cwdIdx);
    });

    // 【補足】QWEN.local.md が無くてもエラーにせず、他のファイルだけを読むことを確認する。
    it('silently ignores absent .qwen/QWEN.local.md', async () => {
      await createTestFile(
        path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
        'project content',
      );

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        DEFAULT_FOLDER_TRUST,
      );

      expect(result.fileCount).toBe(1);
      expect(result.memoryContent).toContain('project content');
      expect(result.memoryContent).not.toContain('QWEN.local.md');
    });

    // 【補足】未信頼のワークスペースでは QWEN.local.md も読まないことを確認する。
    it('does not load QWEN.local.md from untrusted workspaces', async () => {
      await createTestFile(
        path.join(projectRoot, QWEN_DIR, 'QWEN.local.md'),
        'local content',
      );

      const { fileCount, memoryContent } = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        false, // untrusted （信頼されていない）
      );

      expect(fileCount).toBe(0);
      expect(memoryContent).not.toContain('local content');
    });

    // 【補足】explicitOnly モードでは QWEN.local.md も読まない（暗黙の探索の一部として扱う）ことを確認する。
    it('does not load QWEN.local.md in explicit-only mode', async () => {
      await createTestFile(
        path.join(projectRoot, QWEN_DIR, 'QWEN.local.md'),
        'local content',
      );

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        DEFAULT_FOLDER_TRUST,
        'tree',
        [],
        { explicitOnly: true },
      );

      expect(result.fileCount).toBe(0);
      expect(result.memoryContent).not.toContain('local content');
    });

    // 【補足】CWD（src）配下の .qwen/QWEN.local.md は対象外であることを確認する。
    it('does not search .qwen/QWEN.local.md in CWD subdirectories', async () => {
      // A `.qwen/QWEN.local.md` placed inside a nested directory (not the
      // project root) must NOT be picked up — the slot is single, fixed,
      // and lives at <projectRoot>/.qwen/QWEN.local.md.
      // （プロジェクトルートではない入れ子のディレクトリに置かれた `.qwen/QWEN.local.md` は拾ってはならない。
      // 枠は単一かつ固定で、<projectRoot>/.qwen/QWEN.local.md にある。）
      await createTestFile(
        path.join(cwd, QWEN_DIR, 'QWEN.local.md'),
        'misplaced local content',
      );

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        DEFAULT_FOLDER_TRUST,
      );

      expect(result.fileCount).toBe(0);
      expect(result.memoryContent).not.toContain('misplaced local content');
    });

    // 【補足】プロジェクトに QWEN.md が無くても、QWEN.local.md 単独で読み込まれることを確認する。
    it('loads QWEN.local.md even when no project QWEN.md exists', async () => {
      const localFile = await createTestFile(
        path.join(projectRoot, QWEN_DIR, 'QWEN.local.md'),
        'standalone local',
      );

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        DEFAULT_FOLDER_TRUST,
      );

      expect(result.fileCount).toBe(1);
      expect(result.memoryContent).toContain(
        `--- Context from: ${path.relative(cwd, localFile)} ---\nstandalone local`,
      );
    });

    // 【補足】.git がファイル（worktree / submodule の形式）でもプロジェクトルートと認識し、QWEN.local.md を読むことを確認する。
    it('loads QWEN.local.md when project root is marked by a .git FILE (worktree / submodule layout)', async () => {
      // Git worktrees and submodules mark the repo root with a `.git` file
      // (containing `gitdir: <path>`), not a `.git` directory. The loader
      // must treat that as a valid project root, otherwise `<cwd>` is used
      // as a silent fallback and the documented project-root slot never
      // loads. Replace the directory created by beforeEach with a file.
      //
      // 日本語
      // git worktree と submodule は、リポジトリのルートを `.git` ディレクトリではなく `.git` ファイル
      // （`gitdir: <パス>` を含む）で示す。ローダーはこれを有効なプロジェクトルートとして扱わなければならない。
      // そうしないと `<cwd>` が黙ってフォールバックとして使われ、ドキュメントに書かれたプロジェクトルートの枠が
      // 読み込まれなくなる。beforeEach で作ったディレクトリをファイルに置き換える。
      await fsPromises.rm(path.join(projectRoot, '.git'), {
        recursive: true,
        force: true,
      });
      await fsPromises.writeFile(
        path.join(projectRoot, '.git'),
        'gitdir: /elsewhere/worktrees/feature/.git\n',
      );

      const localFile = await createTestFile(
        path.join(projectRoot, QWEN_DIR, 'QWEN.local.md'),
        'worktree local',
      );

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        DEFAULT_FOLDER_TRUST,
      );

      expect(result.fileCount).toBe(1);
      expect(result.memoryContent).toContain(
        `--- Context from: ${path.relative(cwd, localFile)} ---\nworktree local`,
      );
    });

    // 【補足】.git を持つ祖先が無い場合、CWD 側・projectRoot 側どちらの QWEN.local.md も読まないことを確認する。
    it('skips QWEN.local.md when no project root can be found (no .git ancestor)', async () => {
      // Without a project root, falling back to cwd would silently turn the
      // single fixed slot into a per-cwd file — opposite of the design.
      // Pin the "skip" behavior so a future regression doesn't reintroduce
      // the fallback.
      //
      // 日本語
      // プロジェクトルートが無いときに cwd へフォールバックすると、単一で固定のはずの枠が黙って
      // CWD ごとのファイルに変わってしまい、設計と正反対になる。将来の退行（regression）でこのフォールバックが
      // 再導入されないよう、「読み飛ばす」挙動を固定する。
      await fsPromises.rm(path.join(projectRoot, '.git'), {
        recursive: true,
        force: true,
      });

      await createTestFile(
        path.join(cwd, QWEN_DIR, 'QWEN.local.md'),
        'cwd-anchored local that must not load',
      );
      await createTestFile(
        path.join(projectRoot, QWEN_DIR, 'QWEN.local.md'),
        'projectRoot-anchored local that must not load either',
      );

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        DEFAULT_FOLDER_TRUST,
      );

      expect(result.fileCount).toBe(0);
      expect(result.memoryContent).not.toContain(
        'cwd-anchored local that must not load',
      );
      expect(result.memoryContent).not.toContain(
        'projectRoot-anchored local that must not load either',
      );
    });

    // 【補足】CWD がホームで .git が無いとき、~/.qwen/QWEN.local.md をプロジェクト用ローカルファイルとして読まないことを確認する。
    it('skips QWEN.local.md when cwd === homedir without .git (avoids global-dir collision)', async () => {
      // When cwd is the home directory and there is no `.git` there, the
      // would-be slot path resolves to `<homedir>/.qwen/QWEN.local.md` —
      // i.e. inside the GLOBAL Qwen dir. Loading that as a project-local
      // override is wrong: there is no project. Pin the "skip" behavior.
      //
      // 日本語
      // cwd がホームディレクトリでそこに `.git` が無い場合、枠のパスは `<homedir>/.qwen/QWEN.local.md`、
      // つまりグローバルの Qwen ディレクトリの中になってしまう。それをプロジェクト用のローカル上書きとして
      // 読むのは誤り（プロジェクトが存在しない）。「読み飛ばす」挙動を固定する。
      await fsPromises.rm(path.join(projectRoot, '.git'), {
        recursive: true,
        force: true,
      });
      await createTestFile(
        path.join(homedir, QWEN_DIR, 'QWEN.local.md'),
        'do not promote this to project-local',
      );

      const result = await loadServerHierarchicalMemory(
        homedir, // cwd === homedir （CWD がホームディレクトリ）
        [],
        new FileDiscoveryService(homedir),
        [],
        DEFAULT_FOLDER_TRUST,
      );

      // Allowed: global QWEN.md / AGENTS.md in ~/.qwen/ may still load via
      // the existing global-discovery path. The assertion here is narrow —
      // the LOCAL slot specifically must not have been loaded.
      // （許容: ~/.qwen/ のグローバルな QWEN.md / AGENTS.md は既存のグローバル探索経路で読み込まれてもよい。
      // ここでの検証は限定的で、ローカルの枠だけは読み込まれていてはならない、という点に絞っている。）
      expect(result.memoryContent).not.toContain(
        'do not promote this to project-local',
      );
    });

    // 【補足】拡張機能が QWEN.local.md のパスを登録しても、内容が 1 回だけ連結され fileCount も 1 であることを確認する。
    it('dedupes when an extension registers the local slot path explicitly', async () => {
      // The hierarchical scan iterates `getAllMemoryFilenames()`
      // (QWEN.md / AGENTS.md) and never produces a `QWEN.local.md` path,
      // so the dedup guard in the slot loader looks unreachable in
      // production paths. It IS reachable, though, via
      // `extensionContextFilePaths`: an extension may register the slot
      // path explicitly, in which case the hierarchical scan picks it up
      // via the extension-paths append. The dedup guard prevents the
      // slot loader from then appending the same file a second time
      // (double content + inflated fileCount). Pin that behavior.
      //
      // 日本語
      // 階層的な探索は `getAllMemoryFilenames()`（QWEN.md / AGENTS.md）を順に見るだけで、`QWEN.local.md` の
      // パスは決して生成しない。そのため枠のローダーにある重複排除のガードは、本番の経路では到達不能に見える。
      // しかし実際には `extensionContextFilePaths` 経由で到達しうる: 拡張機能が枠のパスを明示的に登録すると、
      // 階層的探索が拡張機能パスの追加処理でそれを拾う。重複排除ガードは、その後に枠のローダーが同じファイルを
      // もう一度追加する（内容が二重になり fileCount も水増しされる）のを防ぐ。その挙動を固定する。
      const localFile = await createTestFile(
        path.join(projectRoot, QWEN_DIR, 'QWEN.local.md'),
        'slot content only once',
      );

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [localFile], // extension explicitly registers the slot path （拡張機能が枠のパスを明示的に登録する）
        DEFAULT_FOLDER_TRUST,
      );

      expect(result.fileCount).toBe(1);
      const occurrences = (
        result.memoryContent.match(/slot content only once/g) ?? []
      ).length;
      expect(occurrences).toBe(1);
    });
  });

  // 【補足】同じ物理ファイルを指すシンボリックリンク（別名）を二重に読み込まないためのテスト群（Issue #9597）。
  // 実体（realpath 等の正規化した識別子）で重複を判定し、内容が同じでも別の物理ファイルなら両方読む。
  describe('symlink aliases of the same physical file (#9597)', () => {
    // 【補足】CWD の QWEN.md がプロジェクトルートの QWEN.md へのリンクなら、1 回だけ読み込むことを確認する。
    it('loads a context file once when a workspace-level file is a symlink to an ancestor file', async () => {
      await createTestFile(
        path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
        'shared symlink marker content',
      );
      await fsPromises.symlink(
        path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
        path.join(cwd, DEFAULT_CONTEXT_FILENAME),
      );

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        DEFAULT_FOLDER_TRUST,
      );

      expect(result.fileCount).toBe(1);
      expect(result.contextFilePaths).toHaveLength(1);
      const occurrences = (
        result.memoryContent.match(/shared symlink marker content/g) ?? []
      ).length;
      expect(occurrences).toBe(1);
    });

    // 【補足】内容が同一でも別々の物理ファイルなら重複扱いせず、両方読み込むことを確認する（内容ではなく実体で判定）。
    it('keeps two context blocks for distinct physical files with identical content', async () => {
      await createTestFile(
        path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
        'identical content in two physical files',
      );
      await createTestFile(
        path.join(cwd, DEFAULT_CONTEXT_FILENAME),
        'identical content in two physical files',
      );

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        DEFAULT_FOLDER_TRUST,
      );

      expect(result.fileCount).toBe(2);
      const occurrences = (
        result.memoryContent.match(
          /identical content in two physical files/g,
        ) ?? []
      ).length;
      expect(occurrences).toBe(2);
    });

    // 【補足】リンク先が探索範囲（プロジェクトルート）の外にあっても、ワークスペース内のリンク経由なら読み込むことを確認する。
    it('still loads through a symlink when the target is outside the project-root scan boundary', async () => {
      // A .git marker makes cwd the project root, so the upward scan stops
      // there and never reaches testRootDir. The outside file can
      // then only be loaded through the workspace symlink.
      // （.git の目印で cwd がプロジェクトルートになるので、上方向の探索はそこで止まり testRootDir には届かない。
      // したがって外側のファイルは、ワークスペース内のシンボリックリンク経由でしか読み込めない。）
      await createEmptyDir(path.join(cwd, '.git'));
      await createTestFile(
        path.join(testRootDir, DEFAULT_CONTEXT_FILENAME),
        'outside scan boundary marker',
      );
      await fsPromises.symlink(
        path.join(testRootDir, DEFAULT_CONTEXT_FILENAME),
        path.join(cwd, DEFAULT_CONTEXT_FILENAME),
      );

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(cwd),
        [],
        DEFAULT_FOLDER_TRUST,
      );

      expect(result.fileCount).toBe(1);
      expect(result.memoryContent).toContain('outside scan boundary marker');
    });

    // 【補足】リンク経由の別名で読まれたファイルの相対 @import が二重に展開されないことを確認する。
    it('does not duplicate relative @imports of a file loaded through a symlink alias', async () => {
      // The import target resolves from both directories, so while the parent
      // file is loaded twice (once per lexical alias) its @import content is
      // attached twice as well.
      // （import 先はどちらのディレクトリからも解決できるので、親ファイルが（字句上の別名ごとに 1 回ずつ）2 回読み込まれると、
      // その @import の内容も 2 回添付されてしまう。）
      // 【推測】このコメントは修正前の不具合シナリオを説明している。テストは親ファイルが 1 回だけ読まれ、
      // 取り込み内容も 1 回だけ（occurrences=1）であることを確認している。
      await createTestFile(
        path.join(projectRoot, 'shared.md'),
        'imported-once marker',
      );
      await createTestFile(path.join(cwd, 'shared.md'), 'imported-once marker');
      await createTestFile(
        path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
        '@shared.md',
      );
      await fsPromises.symlink(
        path.join(projectRoot, DEFAULT_CONTEXT_FILENAME),
        path.join(cwd, DEFAULT_CONTEXT_FILENAME),
      );

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        DEFAULT_FOLDER_TRUST,
      );

      const occurrences = (
        result.memoryContent.match(/imported-once marker/g) ?? []
      ).length;
      expect(occurrences).toBe(1);
    });
  });

  // 【補足】同じディレクトリにある最上位のコンテキストファイル同士（例: CLAUDE.md が @AGENTS.md を取り込む）で、
  // 取り込まれた側が二重に連結されないことを確認するテスト群（Issue #15679）。
  describe('imports of sibling top-level context files (#15679)', () => {
    // 【補足】tree / flat 両方の import 形式で、AGENTS.md の内容が 1 回だけ現れ、通知も 'include' ではなく
    // 探索で見つかった 'session_start' として 1 回だけ出ることを確認する。tree 形式では取り込み箇所に
    // 「File already processed」の HTML コメントが残る。
    it.each(['tree', 'flat'] as const)(
      'does not duplicate AGENTS.md imported by CLAUDE.md in %s format',
      async (importFormat) => {
        setMemoryFilename([AGENT_CONTEXT_FILENAME, 'CLAUDE.md']);
        const agentsFile = await createTestFile(
          path.join(cwd, AGENT_CONTEXT_FILENAME),
          'sibling-agents-canary',
        );
        await createTestFile(path.join(cwd, 'CLAUDE.md'), '@AGENTS.md');
        const onInstructionsLoaded = vi.fn();

        const result = await loadServerHierarchicalMemory(
          cwd,
          [],
          new FileDiscoveryService(projectRoot),
          [],
          DEFAULT_FOLDER_TRUST,
          importFormat,
          [],
          { onInstructionsLoaded },
        );

        expect(result.fileCount).toBe(2);
        expect(result.contextFilePaths).toContain(AGENT_CONTEXT_FILENAME);
        expect(
          result.memoryContent.match(/sibling-agents-canary/g) ?? [],
        ).toHaveLength(1);
        expect(onInstructionsLoaded).not.toHaveBeenCalledWith(
          expect.objectContaining({
            filePath: agentsFile,
            loadReason: 'include',
          }),
        );
        expect(onInstructionsLoaded).toHaveBeenCalledWith({
          filePath: agentsFile,
          memoryType: 'project',
          loadReason: 'session_start',
        });
        if (importFormat === 'tree') {
          expect(result.memoryContent).toContain(
            '<!-- File already processed: AGENTS.md -->',
          );
        }
      },
    );

    // 【補足】CLAUDE.md がシンボリックリンク（docs/agents-link.md → ../AGENTS.md）経由で AGENTS.md を取り込んでも、
    // 実体が同じなので二重に連結しないことを確認する。
    it.each(['tree', 'flat'] as const)(
      'does not duplicate AGENTS.md imported via a symlink by CLAUDE.md in %s format',
      async (importFormat) => {
        setMemoryFilename([AGENT_CONTEXT_FILENAME, 'CLAUDE.md']);
        await createTestFile(
          path.join(cwd, AGENT_CONTEXT_FILENAME),
          'symlink-agents-canary',
        );
        await createEmptyDir(path.join(cwd, 'docs'));
        await fsPromises.symlink(
          path.join('..', AGENT_CONTEXT_FILENAME),
          path.join(cwd, 'docs', 'agents-link.md'),
        );
        await createTestFile(
          path.join(cwd, 'CLAUDE.md'),
          '@docs/agents-link.md',
        );

        const result = await loadServerHierarchicalMemory(
          cwd,
          [],
          new FileDiscoveryService(projectRoot),
          [],
          DEFAULT_FOLDER_TRUST,
          importFormat,
        );

        expect(result.fileCount).toBe(2);
        expect(result.contextFilePaths).toContain(AGENT_CONTEXT_FILENAME);
        expect(
          result.memoryContent.match(/symlink-agents-canary/g) ?? [],
        ).toHaveLength(1);
      },
    );

    // 【補足】既定のファイル名（QWEN.md と AGENTS.md）の組み合わせでも同じく重複しないことを確認する。
    it('does not duplicate AGENTS.md imported by QWEN.md with default filenames', async () => {
      setMemoryFilename([DEFAULT_CONTEXT_FILENAME, AGENT_CONTEXT_FILENAME]);
      await createTestFile(
        path.join(cwd, AGENT_CONTEXT_FILENAME),
        'default-agents-canary',
      );
      await createTestFile(
        path.join(cwd, DEFAULT_CONTEXT_FILENAME),
        '@AGENTS.md',
      );

      const result = await loadServerHierarchicalMemory(
        cwd,
        [],
        new FileDiscoveryService(projectRoot),
        [],
        DEFAULT_FOLDER_TRUST,
      );

      expect(result.fileCount).toBe(2);
      expect(result.contextFilePaths).toContain(AGENT_CONTEXT_FILENAME);
      expect(
        result.memoryContent.match(/default-agents-canary/g) ?? [],
      ).toHaveLength(1);
    });
  });
});

// 【補足】formatContextFileDisplayPath(): 読み込んだコンテキストファイルの UI 表示用パスを作る関数のテスト群。
// CWD 配下なら CWD からの相対パス、ホーム配下（CWD 外）なら「~/...」、それ以外は相対パスにし、制御文字は除去する。
describe('formatContextFileDisplayPath', () => {
  // Fixtures share one volume (os.tmpdir()) so `..` relationships hold on
  // every platform; POSIX literals like '/proj' behave differently under
  // path.win32 and would fail the Windows merge-queue gate.
  //
  // 日本語
  // フィクスチャはすべて同じボリューム（os.tmpdir()）上に置き、どのプラットフォームでも `..` の関係が成り立つようにする。
  // '/proj' のような POSIX 形式のリテラルは path.win32 では挙動が異なり、Windows のマージキューのゲートで失敗してしまう。
  const root = os.tmpdir();
  const proj = path.join(root, 'proj');
  const other = path.join(root, 'other');
  const home = path.join(root, 'u');
  const siblingHome = path.join(root, 'u2');

  beforeEach(() => {
    vi.mocked(os.homedir).mockReturnValue(home);
  });

  // 【補足】CWD 配下のファイルは CWD からの相対パスで表示されることを確認する。
  it('returns CWD-relative paths for files inside the CWD tree', () => {
    expect(formatContextFileDisplayPath(path.join(proj, 'QWEN.md'), proj)).toBe(
      'QWEN.md',
    );
    expect(
      formatContextFileDisplayPath(path.join(proj, 'sub', 'QWEN.md'), proj),
    ).toBe(path.join('sub', 'QWEN.md'));
  });

  // 【補足】CWD の外にあるホーム配下のファイルは「~」から始まるパスに短縮されることを確認する。
  it('shortens home-dir files outside the CWD tree to ~ paths', () => {
    expect(
      formatContextFileDisplayPath(path.join(home, '.qwen', 'QWEN.md'), proj),
    ).toBe(path.join('~', '.qwen', 'QWEN.md'));
  });

  // 【補足】プロジェクトがホーム配下にある場合は「~」形式より CWD 相対を優先することを確認する。
  it('prefers CWD-relative paths for projects under the home dir', () => {
    const projUnderHome = path.join(home, 'proj');
    expect(
      formatContextFileDisplayPath(
        path.join(projUnderHome, 'QWEN.md'),
        projUnderHome,
      ),
    ).toBe('QWEN.md');
  });

  // 【補足】相対パスが '..' で始まるかを文字列の前方一致で雑に判定すると誤る例（'..cfg'）の回帰テスト。
  it('keeps CWD-relative paths for directories with leading-dot names', () => {
    // '..cfg' merely starts with two dots; it is not a real '..' segment, so
    // the file is inside the CWD tree and must not be tildeified.
    // （'..cfg' は単に 2 つのドットで始まるだけで本物の '..' セグメントではない。したがってファイルは CWD 配下にあり、
    // 「~」形式に変換してはならない。）
    const projUnderHome = path.join(home, 'proj2');
    expect(
      formatContextFileDisplayPath(
        path.join(projUnderHome, '..cfg', 'QWEN.md'),
        projUnderHome,
      ),
    ).toBe(path.join('..cfg', 'QWEN.md'));
  });

  // 【補足】ホーム（u）と接頭辞が同じ兄弟ディレクトリ（u2）を、ホーム配下と誤認して「~」形式にしないことを確認する。
  it('does not tildeify sibling directories sharing the home prefix', () => {
    const file = path.join(siblingHome, 'proj', 'QWEN.md');
    expect(formatContextFileDisplayPath(file, proj)).toBe(
      path.relative(proj, file),
    );
  });

  // 【補足】CWD 外かつホーム外のファイルは CWD からの相対パス（../other/...）で表示されることを確認する。
  it('keeps relative paths for files outside both CWD and home', () => {
    const file = path.join(other, 'QWEN.md');
    expect(formatContextFileDisplayPath(file, proj)).toBe(
      path.relative(proj, file),
    );
  });

  // 【補足】絶対パスでない入力はそのまま返すことを確認する。
  it('passes through non-absolute paths unchanged', () => {
    expect(formatContextFileDisplayPath('QWEN.md', proj)).toBe('QWEN.md');
  });

  // 【補足】ファイル名に含まれる ANSI エスケープシーケンスや制御文字を表示用パスから除去することを確認する。
  // ターミナル上で画面消去などの制御コードが実行される（端末インジェクション）のを防ぐため。
  it('strips ANSI escapes and control characters from display paths', () => {
    // stripVTControlCharacters matches ESC[2Jb…\x07 as one BEL-terminated
    // sequence, swallowing 'b' with the BEL; a bare BEL would survive it,
    // which is why this fixture pairs the two to exercise that pass.
    // （stripVTControlCharacters は ESC[2Jb…\x07 を BEL で終わる 1 つのシーケンスとして扱い、'b' を BEL ごと飲み込む。
    // 単独の BEL はそれでは残ってしまうので、このフィクスチャは両者を組み合わせて、その除去処理を通るようにしている。）
    expect(
      formatContextFileDisplayPath(
        path.join(proj, 'a\u001b[2Jb\u0007.md'),
        proj,
      ),
    ).toBe('a.md');
  });
});
