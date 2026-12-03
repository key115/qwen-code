/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 設定ディレクトリ名を環境変数（QWEN_CONFIG_DIR_NAME='abc' など）で
// 変更したとき、その名前を使う各機能（利用側＝consumer）が正しく追従するかを、実際の一時ディレクトリに
// ファイルを読み書きして確かめる結合寄りのテスト。対象は cron タスク保存、ワークフロー保存/一覧、
// worktree 作成後の設定コピー、ファイル権限の内部パス判定、ルール用メモリファイル判定。
// どれか 1 つでも '.qwen' を直書きしていると、設定がバラバラの場所に散らばってしまう。

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Each case changes the config home; bypass the setup mock's cached Storage.
// 各ケースで設定ホームを変えるので、テストのセットアップファイルが用意した（キャッシュ済み）Storage モックを
// 使わず、本物の storage.js を使う（vi.unmock でモックを解除）。
vi.unmock('./storage.js');

describe('configured directory resource consumers', () => {
  let tmpDir: string;

  // 【補足】毎回新しい一時ディレクトリを作り、それを CLI のホーム（QWEN_CLI_HOME）にする。
  // これで実際のユーザーのホームディレクトリを汚さずに済む。既定の設定ディレクトリ名は 'abc'。
  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'config-dir-consumers-'));
    vi.stubEnv('QODERCLI_SITE', 'global');
    vi.stubEnv('BRAND_ENV_PREFIX', 'QWEN_');
    vi.stubEnv('QWEN_CONFIG_DIR', undefined);
    vi.stubEnv('QWEN_CLI_HOME', tmpDir);
    vi.stubEnv('QWEN_CONFIG_DIR_NAME', 'abc');
    vi.resetModules();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.resetModules();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  // 【補足】製品接頭辞（BRAND_ENV_PREFIX）が無い場合は、サイトに関係なく '.qwen' 配下が使われる。
  // Promise.all で複数モジュールを並行に動的 import している。
  it.each(['global', 'cn'])(
    'uses Qwen resource paths without an injected prefix for site=%s',
    async (site) => {
      vi.stubEnv('QODERCLI_SITE', site);
      vi.stubEnv('BRAND_ENV_PREFIX', undefined);
      vi.stubEnv('QWEN_CONFIG_DIR_NAME', undefined);
      vi.stubEnv('QWEN_CONFIG_DIR', undefined);
      vi.stubEnv('QWEN_CLI_HOME', tmpDir);
      vi.resetModules();

      const [{ Storage }, { getCronFilePath }, workflows] = await Promise.all([
        import('./storage.js'),
        import('../cron/cron-tasks.js'),
        import('../workflows/workflow-storage.js'),
      ]);
      const configRoot = path.join(tmpDir, '.qwen');
      expect(new Storage(tmpDir).getConfigDir()).toBe(configRoot);
      expect(Storage.getGlobalSettingsPath()).toBe(
        path.join(configRoot, 'settings.json'),
      );
      expect(getCronFilePath(tmpDir)).toBe(
        path.join(configRoot, 'scheduled_tasks.json'),
      );
      expect(workflows.getProjectWorkflowsDir(tmpDir)).toBe(
        path.join(configRoot, 'workflows'),
      );
    },
  );

  // 【補足】cron（定期実行タスク）の保存先が <プロジェクト>/abc/scheduled_tasks.json になり、
  // 実際に書き込めることまで確認する。
  it('stores cron tasks below the selected project directory', async () => {
    const { getCronFilePath, writeCronTasks } = await import(
      '../cron/cron-tasks.js'
    );

    expect(getCronFilePath(tmpDir)).toBe(
      path.join(tmpDir, 'abc', 'scheduled_tasks.json'),
    );

    await writeCronTasks([], tmpDir);
    await expect(
      fs.readFile(path.join(tmpDir, 'abc', 'scheduled_tasks.json'), 'utf8'),
    ).resolves.toContain('"tasks"');
  });

  it('stores project and session workflows below the selected directory', async () => {
    const storage = await import('../workflows/workflow-storage.js');

    expect(storage.getProjectWorkflowsDir(tmpDir)).toBe(
      path.join(tmpDir, 'abc', 'workflows'),
    );
    expect(storage.getWorkflowSessionDir(tmpDir, 'session-1')).toBe(
      path.join(tmpDir, 'abc', 'sessions', 'session-1', 'workflows'),
    );
  });

  // 【補足】QWEN_CONFIG_DIR でユーザー設定ルートを完全指定したとき、ユーザーワークフロー
  // （<ルート>/workflows/*.js）が WorkflowRegistry に source: 'user' として列挙されることを確認する。
  // getUserWorkflowsDirFromConfigRoot は公開型に含まれない内部関数なので、`as unknown as {...}` で
  // 型を付け直して取り出している。
  it('uses a complete user config root for workflows', async () => {
    const userConfigRoot = path.join(tmpDir, 'complete-user-root');
    vi.stubEnv('QWEN_CONFIG_DIR', userConfigRoot);
    vi.resetModules();

    const storage = await import('../workflows/workflow-storage.js');
    const getUserWorkflowsDirFromConfigRoot = (
      storage as unknown as {
        getUserWorkflowsDirFromConfigRoot(configRoot: string): string;
      }
    ).getUserWorkflowsDirFromConfigRoot;

    expect(getUserWorkflowsDirFromConfigRoot(userConfigRoot)).toBe(
      path.join(userConfigRoot, 'workflows'),
    );

    const { WorkflowRegistry } = await import(
      '../workflows/workflow-registry.js'
    );
    await fs.mkdir(path.join(userConfigRoot, 'workflows'), { recursive: true });
    await fs.writeFile(
      path.join(userConfigRoot, 'workflows', 'user-flow.js'),
      'export const meta = { name: "user-flow", description: "User flow" };',
    );

    const registry = WorkflowRegistry.createDefault(tmpDir);
    const listed = await registry.listAvailable();
    expect(listed.entries).toContainEqual(
      expect.objectContaining({ name: 'user-flow', source: 'user' }),
    );
  });

  // 【補足】WorkflowRegistry に userConfigRoot を明示した場合、homeDir 由来の旧来の場所
  // （<home>/abc/workflows）は見ず、明示ルートだけを使うことを確認する。
  it('gives an explicit workflow user config root priority over homeDir', async () => {
    const explicitRoot = path.join(tmpDir, 'explicit-config-root');
    const legacyHome = path.join(tmpDir, 'legacy-home');
    await fs.mkdir(path.join(explicitRoot, 'workflows'), { recursive: true });
    await fs.mkdir(path.join(legacyHome, 'abc', 'workflows'), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(explicitRoot, 'workflows', 'preferred.js'),
      'export const meta = { name: "preferred", description: "Preferred" };',
    );
    await fs.writeFile(
      path.join(legacyHome, 'abc', 'workflows', 'legacy.js'),
      'export const meta = { name: "legacy", description: "Legacy" };',
    );

    const { WorkflowRegistry } = await import(
      '../workflows/workflow-registry.js'
    );
    const registry = new WorkflowRegistry({
      projectRoot: tmpDir,
      homeDir: legacyHome,
      userConfigRoot: explicitRoot,
    });
    const names = (await registry.listAvailable()).entries.map(
      (entry) => entry.name,
    );

    expect(names).toContain('preferred');
    expect(names).not.toContain('legacy');
  });

  // 【補足】git worktree 作成後の初期化（services/worktreeService.ts の performPostCreationSetup）が、
  // 元リポジトリの abc/settings.local.json を worktree の abc/ にコピーし、'.qwen/' には作らないことを確認する。
  // settings.local.json は git 管理外のローカル設定なので、worktree へ手動でコピーする必要がある。
  it('copies project-local settings using the selected directory', async () => {
    const repoRoot = path.join(tmpDir, 'repo');
    const worktreePath = path.join(tmpDir, 'worktree');
    await fs.mkdir(path.join(repoRoot, 'abc'), { recursive: true });
    await fs.mkdir(worktreePath, { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, 'abc', 'settings.local.json'),
      '{"selected":true}',
    );

    const { performPostCreationSetup } = await import(
      '../services/worktreeService.js'
    );
    await performPostCreationSetup(repoRoot, worktreePath);

    await expect(
      fs.readFile(path.join(worktreePath, 'abc', 'settings.local.json'), 'utf8'),
    ).resolves.toBe('{"selected":true}');
    await expect(
      fs.stat(path.join(worktreePath, '.qwen', 'settings.local.json')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】ファイル権限チェックで「プロジェクト内部の設定パス」と扱うのは、選択されたディレクトリ（abc）配下だけ。
  // '.qwen' 配下は内部パスとみなさない。内部パスは書き込み時に特別な権限確認の対象になる【推測】。
  it('recognizes only the selected project config directory as internal', async () => {
    const { isProjectInternalPath } = await import(
      '../tools/filesystem-permissions/internalPaths.js'
    );
    const { qwenInternalPathDeps } = await import(
      '../tools/filesystem-permissions/internal-path-deps.js'
    );
    const context = qwenInternalPathDeps.resolve({ cwd: tmpDir });

    expect(context.projectConfigDir).toBe(path.join(tmpDir, 'abc'));
    expect(
      isProjectInternalPath(path.join(tmpDir, 'abc', 'settings.json'), tmpDir, context),
    ).toBe(true);
    expect(
      isProjectInternalPath(path.join(tmpDir, '.qwen', 'settings.json'), tmpDir, context),
    ).toBe(false);
  });

  // 【補足】macOS（ファイル名の大文字小文字を区別しない）を想定し、process.platform を 'darwin' に偽装する。
  // Object.create(process, {...}) で本物の process を継承しつつ platform だけ上書きしたオブジェクトを作り、
  // vi.stubGlobal でグローバルの process を差し替えている。設定名 'TeamConfig' に対して
  // 小文字の 'teamconfig/rules/project.md' もルールファイルと判定されることを確認する。
  it('recognizes project rules after case-insensitive path normalization', async () => {
    vi.stubEnv('QWEN_CONFIG_DIR_NAME', 'TeamConfig');
    vi.stubGlobal(
      'process',
      Object.create(process, {
        platform: { get: () => 'darwin' },
      }),
    );
    vi.resetModules();

    const { isRuleMemoryPath } = await import('../utils/memoryDiscovery.js');

    expect(
      isRuleMemoryPath(
        path.join(tmpDir, 'project', 'teamconfig', 'rules', 'project.md'),
      ),
    ).toBe(true);
  });
});
