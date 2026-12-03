/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';

import { vi, describe, expect, it, afterEach, beforeEach } from 'vitest';
import * as gitUtils from '../../utils/gitUtils.js';
import {
  setupGithubCommand,
  updateGitignore,
  GITHUB_WORKFLOW_PATHS,
} from './setupGithubCommand.js';
import type { CommandContext, ToolActionReturn } from './types.js';
import * as commandUtils from '../utils/commandUtils.js';

// 【補足】このファイルの役割: `/setup-github` コマンド（setupGithubCommand.ts）と、
// .gitignore に Qwen Code 用のエントリを追記する updateGitignore() の単体テスト。
// /setup-github は GitHub Actions のワークフロー定義をダウンロードしてリポジトリの
// .github/workflows/ に書き込み、最後に「完了メッセージ表示＋ブラウザで README を開く」
// シェルコマンドを run_shell_command ツール呼び出し（'tool' アクション）として返す。
// 実処理は packages/cli/src/services/setup-github.ts。
// ネットワーク（fetch）と git 情報取得はモック化し、ファイル書き込みだけは一時ディレクトリ
// （scratchDir）で本物を使って結果を確かめている。

// 【補足】child_process を自動モック化し、テスト中に実際の git コマンド等が起動しないようにする。
vi.mock('child_process');

// Mock fetch globally
// fetch をグローバルにモック化する（ワークフローファイルのダウンロードを偽装するため）。
global.fetch = vi.fn();

vi.mock('../../utils/gitUtils.js', () => ({
  isGitHubRepositoryAsync: vi.fn(),
  getGitRepoRootAsync: vi.fn(),
  getLatestGitHubRelease: vi.fn(),
  getGitHubRepoInfoAsync: vi.fn(),
}));

vi.mock('../utils/commandUtils.js', () => ({
  getUrlOpenCommand: vi.fn(),
}));

// 【補足】GitHub リポジトリ判定・リポジトリルート・最新リリース版・owner/repo 取得と、
// URL を開くコマンド名（open / xdg-open 等）の取得をすべてモックにして、
// 実行環境の git 状態や OS に依存せずテストできるようにしている。
describe('setupGithubCommand', async () => {
  let scratchDir = '';

  beforeEach(async () => {
    vi.resetAllMocks();
    scratchDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'setup-github-command-'),
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (scratchDir) await fs.rm(scratchDir, { recursive: true });
  });

  it('remains interactive-only', () => {
    expect(setupGithubCommand.supportedModes).toEqual(['interactive']);
  });

  // 【補足】正常系の一連の流れを検証する:
  //   1. fetch がワークフローごとに「ファイル名を本文とするレスポンス」を返すよう設定
  //   2. git 関連のモックで「scratchDir が GitHub リポジトリのルート」という状況を作る
  //   3. コマンド実行 → 返された tool アクションのシェルコマンドに、エラー時即終了の
  //      `set -eEuo pipefail` と、qwen-code-action の README を開くコマンドが含まれるか確認
  //   4. .github/workflows/ に各ワークフローが実際に書き込まれたか確認
  //   5. .gitignore に `.qwen/` と `gha-creds-*.json`（GitHub Actions の認証情報ファイル）が入ったか確認
  it('returns a tool action to download github workflows and handles paths', async () => {
    const fakeRepoOwner = 'fake';
    const fakeRepoName = 'repo';
    const fakeRepoRoot = scratchDir;
    const fakeReleaseVersion = 'v1.2.3';

    const workflows = GITHUB_WORKFLOW_PATHS.map((p) => path.basename(p));
    for (const workflow of workflows) {
      vi.mocked(global.fetch).mockReturnValueOnce(
        Promise.resolve(new Response(workflow)),
      );
    }

    vi.mocked(gitUtils.isGitHubRepositoryAsync).mockResolvedValueOnce(true);
    vi.mocked(gitUtils.getGitRepoRootAsync).mockResolvedValueOnce(fakeRepoRoot);
    vi.mocked(gitUtils.getLatestGitHubRelease).mockResolvedValueOnce(
      fakeReleaseVersion,
    );
    vi.mocked(gitUtils.getGitHubRepoInfoAsync).mockResolvedValue({
      owner: fakeRepoOwner,
      repo: fakeRepoName,
    });
    vi.mocked(commandUtils.getUrlOpenCommand).mockReturnValueOnce(
      'fakeOpenCommand',
    );

    const result = (await setupGithubCommand.action?.(
      {} as CommandContext,
      '',
    )) as ToolActionReturn;

    const { command } = result.toolArgs;

    const expectedSubstrings = [
      `set -eEuo pipefail`,
      `fakeOpenCommand "https://github.com/QwenLM/qwen-code-action`,
    ];

    for (const substring of expectedSubstrings) {
      expect(command).toContain(substring);
    }

    for (const workflow of workflows) {
      const workflowFile = path.join(
        scratchDir,
        '.github',
        'workflows',
        workflow,
      );
      const contents = await fs.readFile(workflowFile, 'utf8');
      expect(contents).toContain(workflow);
    }

    // Verify that .gitignore was created with the expected entries
    // .gitignore が期待するエントリ付きで作成されたことを確認する。
    const gitignorePath = path.join(scratchDir, '.gitignore');
    const gitignoreExists = await fs
      .access(gitignorePath)
      .then(() => true)
      .catch(() => false);
    expect(gitignoreExists).toBe(true);

    if (gitignoreExists) {
      const gitignoreContent = await fs.readFile(gitignorePath, 'utf8');
      expect(gitignoreContent).toContain('.qwen/');
      expect(gitignoreContent).toContain('gha-creds-*.json');
    }
  });
});

// 【補足】updateGitignore() の追記ルールを検証する。要点は
//   - ファイルが無ければ新規作成、あれば空行を 1 つ挟んで末尾に追記
//   - 既に同じ「ルール行」があれば重複追加しない（コメント中の言及や部分一致は既存扱いしない）
//   - ディレクトリが無い・書き込み権限が無いなどのエラーでも例外を投げずに終わる
//     （/setup-github 全体を .gitignore の失敗で止めないため）
describe('updateGitignore', () => {
  let scratchDir = '';

  beforeEach(async () => {
    scratchDir = await fs.mkdtemp(path.join(os.tmpdir(), 'update-gitignore-'));
  });

  afterEach(async () => {
    if (scratchDir) await fs.rm(scratchDir, { recursive: true });
  });

  it('creates a new .gitignore file when none exists', async () => {
    await updateGitignore(scratchDir);

    const gitignorePath = path.join(scratchDir, '.gitignore');
    const content = await fs.readFile(gitignorePath, 'utf8');

    expect(content).toBe('.qwen/\ngha-creds-*.json\n');
  });

  it('appends entries to existing .gitignore file', async () => {
    const gitignorePath = path.join(scratchDir, '.gitignore');
    const existingContent = '# Existing content\nnode_modules/\n';
    await fs.writeFile(gitignorePath, existingContent);

    await updateGitignore(scratchDir);

    const content = await fs.readFile(gitignorePath, 'utf8');

    expect(content).toBe(
      '# Existing content\nnode_modules/\n\n.qwen/\ngha-creds-*.json\n',
    );
  });

  it('does not add duplicate entries', async () => {
    const gitignorePath = path.join(scratchDir, '.gitignore');
    const existingContent = '.qwen/\nsome-other-file\ngha-creds-*.json\n';
    await fs.writeFile(gitignorePath, existingContent);

    await updateGitignore(scratchDir);

    const content = await fs.readFile(gitignorePath, 'utf8');

    expect(content).toBe(existingContent);
  });

  it('adds only missing entries when some already exist', async () => {
    const gitignorePath = path.join(scratchDir, '.gitignore');
    const existingContent = '.qwen/\nsome-other-file\n';
    await fs.writeFile(gitignorePath, existingContent);

    await updateGitignore(scratchDir);

    const content = await fs.readFile(gitignorePath, 'utf8');

    // Should add only the missing gha-creds-*.json entry
    // 不足している gha-creds-*.json のエントリだけが追加されるはず。
    expect(content).toBe('.qwen/\nsome-other-file\n\ngha-creds-*.json\n');
    expect(content).toContain('gha-creds-*.json');
    // Should not duplicate .qwen/ entry
    // .qwen/ のエントリが重複してはならない。
    expect((content.match(/\.qwen\//g) || []).length).toBe(1);
  });

  it('does not get confused by entries in comments or as substrings', async () => {
    const gitignorePath = path.join(scratchDir, '.gitignore');
    const existingContent = [
      '# This is a comment mentioning .qwen/ folder',
      'my-app.qwen/config',
      '# Another comment with gha-creds-*.json pattern',
      'some-other-gha-creds-file.json',
      '',
    ].join('\n');
    await fs.writeFile(gitignorePath, existingContent);

    await updateGitignore(scratchDir);

    const content = await fs.readFile(gitignorePath, 'utf8');

    // Should add both entries since they don't actually exist as gitignore rules
    // どちらも gitignore のルールとしては実際には存在しないので、両方とも追加されるはず。
    expect(content).toContain('.qwen/');
    expect(content).toContain('gha-creds-*.json');

    // Verify the entries were added (not just mentioned in comments)
    // （コメント内で言及されているだけでなく）エントリが実際に追加されたことを確認する。
    // 【補足】各行の `#` 以降を削って trim し、空行を除くと「有効なルール行」だけが残る。
    const lines = content
      .split('\n')
      .map((line) => line.split('#')[0].trim())
      .filter((line) => line);
    expect(lines).toContain('.qwen/');
    expect(lines).toContain('gha-creds-*.json');
    expect(lines).toContain('my-app.qwen/config');
    expect(lines).toContain('some-other-gha-creds-file.json');
  });

  it('handles file system errors gracefully', async () => {
    // Try to update gitignore in a non-existent directory
    // 存在しないディレクトリで .gitignore の更新を試みる。
    const nonExistentDir = path.join(scratchDir, 'non-existent');

    // This should not throw an error
    // エラーを投げずに完了するはず。
    await expect(updateGitignore(nonExistentDir)).resolves.toBeUndefined();
  });

  // 【補足】fs.promises.writeFile を一時的に「Permission denied で失敗する」スパイに差し替え、
  // 権限エラーでも resolve（例外なし）することを確認する。最後に mockRestore で元に戻す。
  it('handles permission errors gracefully', async () => {
    const fsModule = await import('node:fs');
    const writeFileSpy = vi
      .spyOn(fsModule.promises, 'writeFile')
      .mockRejectedValue(new Error('Permission denied'));

    await expect(updateGitignore(scratchDir)).resolves.toBeUndefined();

    writeFileSpy.mockRestore();
  });
});
