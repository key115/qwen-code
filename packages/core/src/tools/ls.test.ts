/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: LSTool（ls.ts、LLM 向けの「ディレクトリ一覧」ツール list_directory）の単体テスト。
// 本物の一時ディレクトリ（メイン＋セカンダリのワークスペース）と本物の FileDiscoveryService
// （services/fileDiscoveryService.ts、.gitignore / .qwenignore 等の無視設定を解釈する）を使い、
// パラメータ検証・権限・キャンセル・無視ファイル・並び順・エラー処理・行数による切り詰め・説明文を検証する。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setImmediate } from 'node:timers/promises';
import { LSTool } from './ls.js';
import type { LSToolParams } from './ls.js';
import type { Config } from '../config/config.js';
import { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import { ToolErrorType } from './tool-error.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import { shortenPath } from '../utils/paths.js';

describe('LSTool', () => {
  let lsTool: LSTool;
  let tempRootDir: string;
  let tempSecondaryDir: string;
  let mockConfig: Config;
  const abortSignal = new AbortController().signal;

  // 【補足】テスト用ヘルパー:
  //   - run: build（パラメータ検証）して execute する。
  //   - toolWith: mockConfig の一部メソッドだけ差し替えた LSTool を作る（スプレッド構文で上書き）。
  //   - writeFiles: ファイル名→内容のオブジェクトからまとめてファイルを作る。
  const run = (params: LSToolParams, tool = lsTool) =>
    tool.build(params).execute(abortSignal);
  const toolWith = (overrides: object) =>
    new LSTool({ ...mockConfig, ...overrides } as unknown as Config);
  async function writeFiles(dir: string, files: Record<string, string>) {
    for (const [name, content] of Object.entries(files)) {
      await fs.writeFile(path.join(dir, name), content);
    }
  }

  // 【補足】毎回 2 つの一時ディレクトリを作り、メインとセカンダリのワークスペースとして登録する。
  // storage.getUserSkillsDirs はユーザーのスキル置き場（~/.qwen/skills）。ls.ts の getDefaultPermission() が
  // ワークスペース外でも確認なし（allow）で一覧を許すディレクトリとして参照する。
  beforeEach(async () => {
    tempRootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ls-tool-root-'));
    tempSecondaryDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'ls-tool-secondary-'),
    );

    const mockWorkspaceContext = createMockWorkspaceContext(tempRootDir, [
      tempSecondaryDir,
    ]);

    const userSkillsBase = path.join(os.homedir(), '.qwen', 'skills');

    mockConfig = {
      getTargetDir: () => tempRootDir,
      getWorkspaceContext: () => mockWorkspaceContext,
      getFileService: () => new FileDiscoveryService(tempRootDir),
      getFileFilteringOptions: () => ({
        respectGitIgnore: true,
        respectQwenIgnore: true,
      }),
      getTruncateToolOutputLines: () => 1000,
      storage: {
        getUserSkillsDirs: () => [userSkillsBase],
      },
    } as unknown as Config;

    lsTool = new LSTool(mockConfig);
  });

  afterEach(async () => {
    await fs.rm(tempRootDir, { recursive: true, force: true });
    await fs.rm(tempSecondaryDir, { recursive: true, force: true });
  });

  // 【補足】build 時のパラメータ検証。パスは絶対パス必須で、ワークスペース外（/etc 等）も構築自体は許される
  // （実行可否は後述の権限 getDefaultPermission で利用者に確認する）。
  describe('parameter validation', () => {
    it('should accept valid absolute paths within workspace', async () => {
      const testPath = path.join(tempRootDir, 'src');
      await fs.mkdir(testPath);
      expect(lsTool.build({ path: testPath })).toBeDefined();
    });

    it('should reject relative paths', () => {
      expect(() => lsTool.build({ path: './src' })).toThrow(
        'Path must be absolute: ./src',
      );
    });

    it('should allow paths outside workspace (external path support)', () => {
      expect(lsTool.build({ path: '/etc' })).toBeDefined();
    });

    it('should accept paths in secondary workspace directory', async () => {
      const testPath = path.join(tempSecondaryDir, 'lib');
      await fs.mkdir(testPath);
      expect(lsTool.build({ path: testPath })).toBeDefined();
    });
  });

  // 【補足】ワークスペース内は確認なしで許可（allow）、外は利用者に確認（ask）。
  describe('getDefaultPermission', () => {
    it('should return allow for paths within workspace', async () => {
      const invocation = lsTool.build({ path: tempRootDir });
      expect(await invocation.getDefaultPermission()).toBe('allow');
    });

    it('should return ask for paths outside workspace', async () => {
      const invocation = lsTool.build({ path: '/tmp' });
      expect(await invocation.getDefaultPermission()).toBe('ask');
    });
  });

  describe('execute', () => {
    // 【補足】既に中断されたシグナルで実行したら、ファイルシステムに一切触れずに中断理由（reason）で reject する。
    // AbortSignal.abort(reason) は「最初から中断済み」のシグナルを作る静的メソッド。
    it('does not read the filesystem if the invocation was cancelled', async () => {
      const invocation = lsTool.build({ path: tempRootDir });
      const stat = vi.spyOn(fs, 'stat');
      const reason = new Error('Turn cancelled');

      try {
        await expect(
          invocation.execute(AbortSignal.abort(reason)),
        ).rejects.toBe(reason);
        expect(stat).not.toHaveBeenCalled();
      } finally {
        stat.mockRestore();
      }
    });

    // 【補足】各エントリの stat 待ちの最中に中断されたら、すぐに reject し、残りのエントリの stat は行わないことを確認する。
    // 手順:
    //   1. fs.stat をモックし、対象ファイルの stat を heldStat（手動で解決する Promise）で止める。
    //   2. stat が始まった（statStarted）ら controller.abort('send-now') で中断する。
    //   3. Promise.race で「結果」と「次のイベントループ周回（setImmediate）」を競わせ、待たずに reject されることを確認する。
    //   4. 止めていた stat を解放した後も、対象 2 ファイルの stat 呼び出しが 1 回だけ（2 つ目は行われない）ことを確認する。
    it('cancels while an entry stat is pending and skips the remaining stats', async () => {
      const first = path.join(tempRootDir, 'first.txt');
      const second = path.join(tempRootDir, 'second.txt');
      await writeFiles(tempRootDir, { 'first.txt': '', 'second.txt': '' });
      const originalStat = fs.stat;
      const entryStats = await originalStat(first);
      let markStarted = () => {};
      let releaseStat = () => {};
      const statStarted = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const heldStat = new Promise<void>((resolve) => {
        releaseStat = resolve;
      });
      const stat = vi.spyOn(fs, 'stat').mockImplementation(async (target) => {
        if (target !== first && target !== second) return originalStat(target);
        markStarted();
        await heldStat;
        return entryStats;
      });
      const controller = new AbortController();
      const result = lsTool
        .build({ path: tempRootDir })
        .execute(controller.signal);

      try {
        await statStarted;
        const reason = 'send-now';
        controller.abort(reason);
        await expect(
          Promise.race([result, setImmediate('pending')]),
        ).rejects.toBe(reason);

        releaseStat();
        await setImmediate();
        expect(
          stat.mock.calls.filter(
            ([target]) => target === first || target === second,
          ),
        ).toHaveLength(1);
      } finally {
        releaseStat();
        stat.mockRestore();
      }
    });

    // 【補足】ディレクトリは `[DIR] 名前` と表示され、returnDisplay には件数が出る。セカンダリ側のファイルは含まれない。
    it('should list files in a directory', async () => {
      await writeFiles(tempRootDir, { 'file1.txt': 'content1' });
      await fs.mkdir(path.join(tempRootDir, 'subdir'));
      await writeFiles(tempSecondaryDir, { 'secondary-file.txt': 'secondary' });

      const result = await run({ path: tempRootDir });

      expect(result.llmContent).toContain('[DIR] subdir');
      expect(result.llmContent).toContain('file1.txt');
      expect(result.returnDisplay).toBe('Listed 2 item(s)');
    });

    it('should list files from secondary workspace directory', async () => {
      await writeFiles(tempRootDir, { 'file1.txt': 'content1' });
      await fs.mkdir(path.join(tempRootDir, 'subdir'));
      await writeFiles(tempSecondaryDir, { 'secondary-file.txt': 'secondary' });

      const result = await run({ path: tempSecondaryDir });

      expect(result.llmContent).toContain('secondary-file.txt');
      expect(result.returnDisplay).toBe('Listed 1 item(s)');
    });

    it('should handle empty directories', async () => {
      const emptyDir = path.join(tempRootDir, 'empty');
      await fs.mkdir(emptyDir);
      const result = await run({ path: emptyDir });

      expect(result.llmContent).toBe(`Directory ${emptyDir} is empty.`);
      expect(result.returnDisplay).toBe('Directory is empty.');
    });

    // 【補足】ignore パラメータ（glob パターン）で指定したファイルを除外する。
    it('should respect ignore patterns', async () => {
      await writeFiles(tempRootDir, {
        'file1.txt': 'content1',
        'file2.log': 'content1',
      });

      const result = await run({ path: tempRootDir, ignore: ['*.log'] });

      expect(result.llmContent).toContain('file1.txt');
      expect(result.llmContent).not.toContain('file2.log');
      expect(result.returnDisplay).toBe('Listed 1 item(s)');
    });

    // 【補足】.gitignore に書かれたファイルを除外し、除外数を「(N git-ignored)」として表示する。
    it('should respect gitignore patterns', async () => {
      await writeFiles(tempRootDir, {
        'file1.txt': 'content1',
        'file2.log': 'content1',
        '.git': '',
        '.gitignore': '*.log',
      });
      const result = await run({ path: tempRootDir });

      expect(result.llmContent).toContain('file1.txt');
      expect(result.llmContent).not.toContain('file2.log');
      // .git is always ignored by default.
      // .git は既定で常に無視される。
      // 【補足】そのため git-ignored は file2.log と .git の 2 件になる。
      expect(result.returnDisplay).toBe('Listed 2 item(s) (2 git-ignored)');
    });

    // 【補足】.qwenignore（Qwen Code 専用の無視ファイル）の指定も除外され、「qwen-ignored」として数えられる。
    it('should respect qwenignore patterns', async () => {
      await writeFiles(tempRootDir, {
        'file1.txt': 'content1',
        'file2.log': 'content1',
        '.qwenignore': '*.log',
      });
      const result = await run({ path: tempRootDir });

      expect(result.llmContent).toContain('file1.txt');
      expect(result.llmContent).not.toContain('file2.log');
      expect(result.returnDisplay).toBe('Listed 2 item(s) (1 qwen-ignored)');
    });

    // 【補足】.agentignore / .aiignore も Qwen 側の無視ファイルとして扱われる。
    it('should respect agent and ai ignore patterns', async () => {
      await writeFiles(tempRootDir, {
        'file1.txt': 'content1',
        'agent-secret.log': 'content',
        'ai-secret.log': 'content',
        '.agentignore': 'agent-secret.log',
        '.aiignore': 'ai-secret.log',
      });
      const result = await run({ path: tempRootDir });

      expect(result.llmContent).toContain('file1.txt');
      expect(result.llmContent).not.toContain('agent-secret.log');
      expect(result.llmContent).not.toContain('ai-secret.log');
      expect(result.returnDisplay).toBe('Listed 3 item(s) (2 qwen-ignored)');
    });

    // 【補足】設定 customIgnoreFiles で追加の無視ファイル（.cursorignore）を指定した場合は、
    // その無視ファイルが使われ、既定の .agentignore は使われない（agent-secret.log が表示される）ことを確認する。
    it('should respect configured custom qwen ignore files', async () => {
      await writeFiles(tempRootDir, {
        'file1.txt': 'content1',
        'cursor-secret.log': 'content',
        'agent-secret.log': 'content',
        '.cursorignore': 'cursor-secret.log',
        '.agentignore': 'agent-secret.log',
      });
      const customLsTool = toolWith({
        getFileService: () =>
          new FileDiscoveryService(tempRootDir, ['.cursorignore']),
        getFileFilteringOptions: () => ({
          respectGitIgnore: true,
          respectQwenIgnore: true,
          customIgnoreFiles: ['.cursorignore'],
        }),
      });

      const result = await run({ path: tempRootDir }, customLsTool);

      expect(result.llmContent).toContain('file1.txt');
      expect(result.llmContent).toContain('agent-secret.log');
      expect(result.llmContent).not.toContain('cursor-secret.log');
      expect(result.returnDisplay).toBe('Listed 4 item(s) (1 qwen-ignored)');
    });

    // 【補足】ファイルのパスを渡したら PATH_IS_NOT_A_DIRECTORY エラーを返す。
    it('should handle non-directory paths', async () => {
      const testPath = path.join(tempRootDir, 'file1.txt');
      await fs.writeFile(testPath, 'content1');

      const result = await run({ path: testPath });

      expect(result.llmContent).toContain('Path is not a directory');
      expect(result.returnDisplay).toBe('Error: Path is not a directory.');
      expect(result.error?.type).toBe(ToolErrorType.PATH_IS_NOT_A_DIRECTORY);
    });

    // 【補足】存在しないパスは LS_EXECUTION_ERROR として扱う。
    it('should handle non-existent paths', async () => {
      const result = await run({
        path: path.join(tempRootDir, 'does-not-exist'),
      });

      expect(result.llmContent).toContain('Error listing directory');
      expect(result.returnDisplay).toBe('Error: Failed to list directory.');
      expect(result.error?.type).toBe(ToolErrorType.LS_EXECUTION_ERROR);
    });

    // 【補足】並び順: ディレクトリが先、その後ファイル、それぞれ名前のアルファベット順。
    it('should sort directories first, then files alphabetically', async () => {
      await writeFiles(tempRootDir, {
        'a-file.txt': 'content1',
        'b-file.txt': 'content1',
      });
      await fs.mkdir(path.join(tempRootDir, 'x-dir'));
      await fs.mkdir(path.join(tempRootDir, 'y-dir'));

      const result = await run({ path: tempRootDir });

      const lines = (
        typeof result.llmContent === 'string' ? result.llmContent : ''
      )
        .split('\n')
        .filter((l) => l.trim() && l.trim() !== '---');
      const entries = lines.slice(1); // Skip header （ヘッダー行を飛ばす）

      expect(entries[0]).toBe('[DIR] x-dir');
      expect(entries[1]).toBe('[DIR] y-dir');
      expect(entries[2]).toBe('a-file.txt');
      expect(entries[3]).toBe('b-file.txt');
    });

    // 【補足】readdir が権限エラーになっても例外を外に投げず、エラー結果として返す。
    it('should handle permission errors gracefully', async () => {
      const restrictedDir = path.join(tempRootDir, 'restricted');
      await fs.mkdir(restrictedDir);

      // Cross-platform permission error: mock fs.readdir to throw.
      // プラットフォームに依存しない権限エラー: fs.readdir をモックして例外を投げさせる。
      const error = new Error('EACCES: permission denied');
      vi.spyOn(fs, 'readdir').mockRejectedValueOnce(error);

      const result = await run({ path: restrictedDir });

      expect(result.llmContent).toContain('Error listing directory');
      expect(result.llmContent).toContain('permission denied');
      expect(result.returnDisplay).toBe('Error: Failed to list directory.');
      expect(result.error?.type).toBe(ToolErrorType.LS_EXECUTION_ERROR);
    });

    it('should throw for invalid params at build time', () => {
      expect(() => lsTool.build({ path: '../outside' })).toThrow(
        'Path must be absolute: ../outside',
      );
    });

    // 【補足】個々のファイルの stat に失敗しても、そのファイルだけを除いて一覧化を続ける。
    it('should handle errors accessing individual files during listing', async () => {
      await fs.writeFile(path.join(tempRootDir, 'file1.txt'), 'content1');
      const problematicFile = path.join(tempRootDir, 'problematic.txt');
      await fs.writeFile(problematicFile, 'content2');

      // Fail fs.stat for one file: cross-platform, and avoids
      // platform-specific behavior with things like dangling symlinks.
      //
      // 日本語
      // 1 つのファイルだけ fs.stat を失敗させる: プラットフォームに依存せず、壊れたシンボリックリンク（dangling symlink）などの
      // プラットフォーム固有の挙動も避けられる。
      const originalStat = fs.stat;
      const statSpy = vi.spyOn(fs, 'stat').mockImplementation(async (p) => {
        if (p.toString() === problematicFile) {
          throw new Error('Simulated stat error');
        }
        return originalStat(p);
      });

      const result = await run({ path: tempRootDir });

      // Should still list the other files
      // 他のファイルは引き続き一覧に出るべき
      expect(result.llmContent).toContain('file1.txt');
      expect(result.llmContent).not.toContain('problematic.txt');
      expect(result.returnDisplay).toBe('Listed 1 item(s)');

      statSpy.mockRestore();
    });
  });

  // 【補足】設定の出力行数上限（getTruncateToolOutputLines）を超えると、超過分を「[N items truncated]」として省略する。
  // LLM のコンテキストを大きなディレクトリ一覧で圧迫しないための仕組み。
  describe('truncation', () => {
    it('should truncate when entries exceed config line limit', async () => {
      const lowLimitTool = toolWith({ getTruncateToolOutputLines: () => 5 });

      await writeNumbered(10, (i) => `file${String(i).padStart(2, '0')}.txt`);

      const result = await run({ path: tempRootDir }, lowLimitTool);

      expect(result.llmContent).toContain('[5 items truncated]');
      expect(result.returnDisplay).toBe('Listed 10 item(s) (truncated)');
    });

    it('should not truncate when entries are within limit', async () => {
      await writeNumbered(3, (i) => `file${i}.txt`);

      const result = await run({ path: tempRootDir });

      expect(result.llmContent).not.toContain('truncated');
      expect(result.returnDisplay).toBe('Listed 3 item(s)');
    });

    // 【補足】省略件数が 1 件のときは単数形「item」になることを確認する。
    it('should use singular "entry" when exactly one entry is truncated', async () => {
      const lowLimitTool = toolWith({ getTruncateToolOutputLines: () => 2 });
      await writeNumbered(3, (i) => `file${i}.txt`);

      const result = await run({ path: tempRootDir }, lowLimitTool);

      expect(result.llmContent).toContain('[1 item truncated]');
    });

    // 【補足】番号付きのファイルを count 個作るヘルパー（関数宣言は巻き上げられるので describe の末尾に置いても使える）。
    async function writeNumbered(count: number, name: (i: number) => string) {
      for (let i = 0; i < count; i++) {
        await fs.writeFile(path.join(tempRootDir, name(i)), `content${i}`);
      }
    }
  });

  // 【補足】getDescription: 権限確認や UI 表示用の短い説明。ワークスペース内ならターゲットディレクトリからの相対パスになる。
  describe('getDescription', () => {
    it('should return shortened relative path', () => {
      const deeplyNestedDir = path.join(tempRootDir, 'deeply', 'nested');
      const invocation = lsTool.build({
        path: path.join(deeplyNestedDir, 'directory'),
      });
      expect(invocation.getDescription()).toBe(
        path.join('deeply', 'nested', 'directory'),
      );
    });

    it('should handle paths in secondary workspace', () => {
      const params = { path: path.join(tempSecondaryDir, 'lib') };
      const description = lsTool.build(params).getDescription();
      expect(description).toBe(shortenPath(path.resolve(params.path)));
    });
  });

  describe('workspace boundary validation', () => {
    // Accepting primary/secondary/external paths is covered by the identical
    // cases under 'parameter validation'.
    //
    // 日本語
    // メイン・セカンダリ・外部パスを受け付けることは、'parameter validation' 内の同じケースでカバー済み。
    it('should list files from secondary workspace directory', async () => {
      await writeFiles(tempSecondaryDir, { 'secondary-file.txt': 'secondary' });

      const result = await run({ path: tempSecondaryDir });

      expect(result.llmContent).toContain('secondary-file.txt');
      expect(result.returnDisplay).toBe('Listed 1 item(s)');
    });
  });

  describe('validateToolParams', () => {
    it.skipIf(process.platform === 'win32')(
      'should unescape shell-escaped path',
      async () => {
        // Create a directory with a space so the unescaped path exists
        // 空白を含むディレクトリを作り、エスケープ解除後のパスが実在するようにする
        // 【補足】LLM がシェル風に `sub\ dir` と渡しても `sub dir` として扱い、params.path をその値に書き換えることを確認する。
        const dirWithSpace = path.join(tempRootDir, 'sub dir');
        await fs.mkdir(dirWithSpace);
        const params: LSToolParams = {
          path: path.join(tempRootDir, 'sub\\ dir'),
        };
        const result = lsTool.validateToolParams(params);
        expect(result).toBeNull();
        expect(params.path).toBe(dirWithSpace);
      },
    );
  });
});
