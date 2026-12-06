/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 出力スタイル（outputStyle。応答の口調・形式を決めるプロンプト断片）と
// スキル（.qwen/skills/*/SKILL.md）が CLI 起動時に正しく読み込まれるかを、実ファイルを一時ディレクトリに
// 作って検証する結合テスト（integration test）。
// - 対象は ./config.ts の loadCliConfig() と、それが返す Config（@qwen-code/core）の initialize() 系。
// - `--add-dir` で追加したディレクトリのスキルが「最初の」スナップショットに含まれること、
//   ワークツリー（git worktree）へ移動しても元プロジェクトの出力スタイルが使われ続けることを確認する。
// - 実ディスクを使うため、各テストは mkdtemp で作った一時ディレクトリを finally で必ず削除する。
import { ENV_CONFIG_DIR } from '@qwen-code/core';
import { loadSettings } from '../test-utils/resolveSettings.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ProjectResource,
  type ResourceService,
} from '@qwen-code/resource';
import {
  type Config,
  PluginManager,
} from '@qwen-code/core';
import {
  loadCliConfig as baseLoadCliConfig,
  type CliArgs,
  type LoadCliConfigOptions,
} from './config.js';
import {} from './settings.js';
import { createTestPermissionManager } from '../test-utils/permissionManager.js';
// 【補足】本物の loadCliConfig() は permissionManager（ツール実行許可の管理）が必須引数。
// テストでは毎回渡すのが手間なので、省略時にテスト用の PermissionManager を自動で補うラッパーを用意している。
// `Omit<T, K> & { K?: ... }` は「T から K を除き、K を任意（optional）にした型」を作る TypeScript の書き方。
const loadCliConfig = (
  settings: Parameters<typeof baseLoadCliConfig>[0],
  sessionId: string,
  argv: Parameters<typeof baseLoadCliConfig>[2],
  options: Omit<LoadCliConfigOptions, 'permissionManager'> & {
    permissionManager?: LoadCliConfigOptions['permissionManager'];
  },
) =>
  baseLoadCliConfig(settings, sessionId, argv, {
    permissionManager: createTestPermissionManager(),
    ...options,
  });


// The shared CLI setup imports Core before this file. Reload it so the Resource
// watcher override below also applies to Config's dependency graph.
// CLI の共通テスト初期化がこのファイルより先に Core を読み込む。以下の Resource
// 監視の差し替えを Config の依存先にも反映するため、読み込み直す。
vi.hoisted(() => vi.resetModules());

// Keep real Resource discovery and readiness. Suppress project filesystem
// notifications so a later watcher reload cannot hide an incomplete initial
// skill snapshot.
// Resource の探索と準備完了処理には実装をそのまま使う。後から監視経由の
// 再読み込みで初期スキル一覧の欠落が隠れないよう、プロジェクトのファイル変更
// 通知だけを抑える。
vi.mock('@qwen-code/resource', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@qwen-code/resource')>();
  return {
    ...actual,
    ResourceService: class extends actual.ResourceService {
      override getProjectResource(
        options: Parameters<ResourceService['getProjectResource']>[0],
      ) {
        return super.getProjectResource({
          ...options,
          fileWatcher: new actual.NoopFileWatcher(),
        });
      }
    },
  };
});

// 【補足】ワークスペースを常に「信頼済み（trusted）」扱いにする。信頼されていないフォルダでは
// プロジェクト設定やスキルの読み込みが制限されるため、このモックがないと一時ディレクトリの
// .qwen 配下が無視されてテストが成立しない。
vi.mock('./trustedFolders.js', () => ({
  isWorkspaceTrusted: vi.fn(() => ({ isTrusted: true, source: 'file' })),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('OutputStyle startup with --add-dir', () => {
  // 【補足】SDK（非対話・--print）モードと対話（interactive）モードの両方で、
  // `--add-dir` に指定した追加ディレクトリのスキルが起動直後の最初のスナップショットに入っているかを検証する。
  // 手順:
  //   1. 一時ディレクトリに workspace（cwd）と extra（追加ディレクトリ）を作り、extra にスキルを置く。
  //   2. フラグ設定で outputStyle=Learning を入れつつ、CLI 引数で outputStyle=Explanatory を指定する。
  //   3. Config を初期化し、スキル本文・出力スタイル名・再読み込みが起きていないことを確認する。
  // reloadOutputStyles が呼ばれていない＝監視による後追い再読み込みに頼らず、初回で揃っていることの証明。
  // CLI 引数（Explanatory）が設定（Learning）より優先されることも同時に確認している。
  it.each(['sdk', 'interactive'] as const)(
    'loads additional-directory skills in the first %s snapshot',
    async (startupMode) => {
      const root = await mkdtemp(join(tmpdir(), 'output-style-startup-'));
      const cwd = join(root, 'workspace');
      const extra = join(root, 'extra');
      const skillDir = join(extra, '.qwen', 'skills', 'additional-skill');
      let config: Config | undefined;
      const reloadStyles = vi.spyOn(ProjectResource.prototype, 'reloadOutputStyles');
      // 【補足】ユーザー設定ディレクトリ（通常は ~/.qwen）を一時ディレクトリに向け、開発者の実環境の
      // 設定やスキルがテストに混入しないようにする。プラグイン読み込みも空結果に差し替えて外部依存を断つ。
      vi.stubEnv(ENV_CONFIG_DIR, join(root, 'user-config'));
      vi.spyOn(PluginManager.prototype, 'loadSessionPlugins').mockResolvedValue(
        {
          plugins: [],
          errors: [],
        },
      );

      try {
        await mkdir(cwd, { recursive: true });
        await mkdir(skillDir, { recursive: true });
        await writeFile(
          join(skillDir, 'SKILL.md'),
          '---\nname: additional-skill\ndescription: Added workspace skill\n---\nExtra instructions',
        );
        const loadedSettings = loadSettings(cwd, ['project']);
        loadedSettings.setFlagSettings({
          path: '',
          settings: { outputStyle: 'Learning' },
          originalSettings: { outputStyle: 'Learning' },
          readOnly: true,
        });
        config = await loadCliConfig(
          loadedSettings,
          'output-style-startup',
          {
            addDir: [extra],
            outputStyle: 'Explanatory',
            settingSources: ['project'],
            disableBuiltinSkills: true,
            print: startupMode === 'sdk',
          } as CliArgs,
          { cwd, startupMode },
        );

        // 【補足】対話モードは本番でも initializeForInteractiveStartup() を先に呼んでから initialize() する。
        // その起動順序を再現し、どちらの経路でもスキルが揃うことを確かめる。
        if (startupMode === 'interactive') {
          await config.initializeForInteractiveStartup();
        }
        await config.initialize();

        expect(
          config.getSkillManager().getSkill('additional-skill')?.body,
        ).toBe('Extra instructions');
        expect(config.getOutputStyle()?.name).toBe('Explanatory');
        expect(reloadStyles).not.toHaveBeenCalled();
      } finally {
        await config?.dispose();
        await config?.getResourceService().dispose();
        await rm(root, { recursive: true, force: true });
      }
    },
  );
  // 【補足】ワークツリー（git worktree）に入ったり出たりしても、出力スタイルは元プロジェクトの
  // .qwen/output-styles から読まれ続けることを検証する。
  // 元プロジェクトとワークツリーの両方に同名スタイル "example" を置き、中身（Original / Worktree）で
  // どちらが読まれたかを判別する。ディレクトリ名に日本語以外の非 ASCII（中文）と空白を含め、
  // パス処理の文字化け・エスケープ漏れも同時に検出できるようにしている。
  it('keeps original-project styles when entering and leaving a worktree', async () => {
    const root = await mkdtemp(join(tmpdir(), 'output-style-worktree-'));
    const cwd = join(root, '中文 project');
    const worktree = join(root, '中文 worktree');
    let config: Config | undefined;
    vi.stubEnv(ENV_CONFIG_DIR, join(root, 'user-config'));
    vi.spyOn(PluginManager.prototype, 'loadSessionPlugins').mockResolvedValue({
      plugins: [],
      errors: [],
    });
    try {
      for (const [dir, prompt] of [
        [cwd, 'Original'],
        [worktree, 'Worktree'],
      ] as const) {
        const styles = join(dir, '.qwen', 'output-styles');
        await mkdir(styles, { recursive: true });
        await writeFile(
          join(styles, 'example.md'),
          `---\nname: example\ndescription: ${prompt}\n---\n${prompt}`,
        );
      }
      const loadedSettings = loadSettings(cwd, ['project']);
      loadedSettings.setFlagSettings({
        path: '',
        settings: { outputStyle: 'example' },
        originalSettings: { outputStyle: 'example' },
        readOnly: true,
      });
      config = await loadCliConfig(
        loadedSettings,
        'output-style-worktree',
        {
          settingSources: ['project'],
          disableBuiltinSkills: true,
          print: true,
        } as CliArgs,
        { cwd, startupMode: 'sdk' },
      );
      await config.initialize();
      expect(config.getOutputStyle()?.prompt).toBe('Original');
      // 【補足】ワークツリーへ移動した状態を再現する。設定ディレクトリ（getConfigDir）は
      // originalCwd 側の .qwen のままであり、スタイルも Original が返ることを確認する。
      config.setWorktreeSettings({
        name: 'test',
        path: worktree,
        worktreeCwd: worktree,
        baseSha: 'test-base',
        originalCwd: cwd,
      });
      config.setTargetDir(worktree);
      expect(config.storage.getConfigDir()).toBe(join(cwd, '.qwen'));
      expect((await config.getAvailableOutputStyles())['example']?.prompt).toBe(
        'Original',
      );
      // 【補足】ワークツリーから元の cwd に戻った後も、引き続き Original であることを確認する。
      config.setWorktreeSettings(undefined);
      config.setTargetDir(cwd);
      expect((await config.getAvailableOutputStyles())['example']?.prompt).toBe(
        'Original',
      );
    } finally {
      await config?.dispose();
      await config?.getResourceService().dispose();
      await rm(root, { recursive: true, force: true });
    }
  });
});
