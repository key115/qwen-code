/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BRAND_PLUGIN_META_DIR } from '../config/brand.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  findManifestPath,
  loadPluginFromDirectory,
  loadAllPlugins,
  looksLikePluginRoot,
} from './pluginLoader.js';
import { createHookConfigurationRef, getPluginHookRef } from '../hooks/hookConfigurationRef.js';
import { runLogger } from '../utils/runLogger.js';

// 【補足】このファイルの役割: pluginLoader.ts（プラグインのディレクトリを読み、マニフェスト plugin.json と
// 規約ディレクトリ commands/・skills/・agents/・hooks/・.mcp.json などから LoadedPlugin を組み立てる処理）の
// 単体テスト。実際の一時ディレクトリにプラグイン構成を作って読み込ませる。
// 主な仕様:
// 1. マニフェストは .qwen-plugin/ を優先し、互換用に .claude-plugin/ も読む
// 2. マニフェストで宣言した項目は規約ディレクトリより優先（同じ項目は排他的。混ぜない）
// 3. 宣言パスがプラグイン外を指す・存在しない場合は読み込み自体は成功させ、警告（warnings）を付ける
// 4. 名前の優先順位: nameOverride > manifest.name > フォルダ名
// loadPluginFromDirectory() は 1 ディレクトリ、loadAllPlugins() は複数をまとめて読み、警告も errors に集約する。

describe('pluginLoader', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'plugin-loader-test-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  // 【補足】2 種類のメタディレクトリそれぞれでマニフェストが見つかり、名前と宣言内容が読まれること。
  // パスに日本語（中国語）や空白を含めて、パス処理の頑健さも確認している。
  it.each(['.qwen-plugin', '.claude-plugin'])(
    'loads identity and declared resources from %s/plugin.json',
    async (metaDir) => {
      const dir = join(tmpDir, '中文 空格', 'test-plugin');
      const manifestPath = join(dir, metaDir, 'plugin.json');
      const manifest = {
        name: 'p0-test-plugin',
        version: '1.0.0',
        description: 'Manifest description',
        commands: { hello: { content: 'Hello from manifest' } },
      };
      await mkdir(join(dir, metaDir), { recursive: true });
      await writeFile(manifestPath, JSON.stringify(manifest));

      expect(await findManifestPath(dir)).toBe(manifestPath);
      expect(await looksLikePluginRoot(dir)).toBe(true);
      const loaded = await loadPluginFromDirectory(dir, 'local', 'local');
      expect(loaded.ok).toBe(true);
      if (!loaded.ok) throw new Error('Plugin failed to load');
      expect(loaded.plugin.name).toBe(manifest.name);
      expect(loaded.plugin.manifest).toMatchObject(manifest);
    },
  );

  // 【補足】.qwen-plugin と .claude-plugin の両方がある場合は .qwen-plugin 側を使う。
  it('prefers the Qwen manifest when compatibility manifests also exist', async () => {
    const dir = await createPlugin('test-plugin');
    await mkdir(join(dir, '.claude-plugin'));
    await writeFile(
      join(dir, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'legacy-name', version: '0.1.0' }),
    );
    await mkdir(join(dir, '.qwen-plugin'));
    await writeFile(
      join(dir, '.qwen-plugin', 'plugin.json'),
      JSON.stringify({ name: 'qwen-name', version: '1.0.0' }),
    );
    const loaded = await loadPluginFromDirectory(dir, 'local', 'local');
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) throw new Error('Plugin failed to load');
    expect(loaded.plugin.name).toBe('qwen-name');
    expect(loaded.plugin.manifest.version).toBe('1.0.0');
  });

  // 【補足】.qwen-plugin のマニフェストが壊れている場合、.claude-plugin に黙って切り替えず
  // manifest-parse-error を返す。黙って切り替えると作者が壊れていることに気づけないため。
  it('reports a malformed Qwen manifest instead of falling back', async () => {
    const dir = await createPlugin('test-plugin', {
      dirs: ['skills'],
    });
    await mkdir(join(dir, '.claude-plugin'));
    await writeFile(
      join(dir, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'legacy-name' }),
    );
    await mkdir(join(dir, '.qwen-plugin'));
    await writeFile(join(dir, '.qwen-plugin', 'plugin.json'), '{invalid');
    const loaded = await loadPluginFromDirectory(dir, 'local', 'local');
    expect(loaded).toMatchObject({
      ok: false,
      error: {
        type: 'manifest-parse-error',
        manifestPath: join(dir, '.qwen-plugin', 'plugin.json'),
      },
    });
  });

  // 【補足】マニフェストの hooks に「ファイル 2 つ＋インライン定義 1 つ」を並べると、3 つのフックグループに
  // マージされる。各グループには「どこで宣言されたか」を示す参照（ファイルパスや #manifest.hooks[2]）が
  // 残っていることを確認する。フックの診断表示や重複判定でこの出所情報が使われる。
  it('preserves declaration positions across merged hook files and inline declarations', async () => {
    const hook = { type: 'command', command: '' };
    const config = { PreToolUse: [{ hooks: [hook] }] };
    const root = await createPlugin('refs', { manifest: { name: 'refs', hooks: ['./first.json', './second.json', config] } });
    await writeFile(join(root, 'first.json'), JSON.stringify({ hooks: config }));
    await writeFile(join(root, 'second.json'), JSON.stringify(config));
    const loaded = await loadPluginFromDirectory(root, 'local', 'local');
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) throw new Error('load failed');
    const groups = loaded.plugin.hooksConfig!.PreToolUse!;
    const sources = [`plugin:${join(root, 'first.json')}`, `plugin:${join(root, 'second.json')}`, `plugin:${join(root, `${BRAND_PLUGIN_META_DIR}/plugin.json`)}#manifest.hooks[2]`];
    expect(groups).toHaveLength(3);
    expect(groups.map((group) => getPluginHookRef(group, 0))).toEqual(sources.map((source) => createHookConfigurationRef(source, 'PreToolUse', 0, 0, hook)));
  });

  // Helper to create a plugin directory with optional manifest and convention dirs
  // （任意のマニフェストと規約ディレクトリを持つプラグインディレクトリを作るヘルパー）
  // 【補足】関数宣言は巻き上げ（hoisting）されるため、上の it から呼んでも問題ない。
  async function createPlugin(
    name: string,
    opts: {
      manifest?: Record<string, unknown>;
      dirs?: string[];
      hooksJson?: Record<string, unknown>;
      mcpJson?: Record<string, unknown>;
      /** Same shape as `mcpJson` but written to `mcp.json` (no leading dot). */
      // 日本語: `mcpJson` と同じ形だが、先頭にドットの無い `mcp.json` に書き込む。
      mcpJsonFlat?: Record<string, unknown>;
      /** Raw string overrides — useful for testing malformed JSON. */
      // 日本語: 生の文字列で上書きする。壊れた JSON のテストに便利。
      mcpJsonRaw?: string;
      mcpJsonFlatRaw?: string;
    } = {},
  ) {
    const pluginDir = join(tmpDir, name);
    await mkdir(pluginDir, { recursive: true });

    if (opts.manifest) {
      await mkdir(join(pluginDir, BRAND_PLUGIN_META_DIR), { recursive: true });
      await writeFile(
        join(pluginDir, BRAND_PLUGIN_META_DIR, 'plugin.json'),
        JSON.stringify(opts.manifest),
      );
    }

    for (const dir of opts.dirs ?? []) {
      await mkdir(join(pluginDir, dir), { recursive: true });
    }

    if (opts.hooksJson) {
      await mkdir(join(pluginDir, 'hooks'), { recursive: true });
      await writeFile(
        join(pluginDir, 'hooks', 'hooks.json'),
        JSON.stringify(opts.hooksJson),
      );
    }

    if (opts.mcpJson) {
      await writeFile(
        join(pluginDir, '.mcp.json'),
        JSON.stringify(opts.mcpJson),
      );
    } else if (opts.mcpJsonRaw !== undefined) {
      await writeFile(join(pluginDir, '.mcp.json'), opts.mcpJsonRaw);
    }

    if (opts.mcpJsonFlat) {
      await writeFile(
        join(pluginDir, 'mcp.json'),
        JSON.stringify(opts.mcpJsonFlat),
      );
    } else if (opts.mcpJsonFlatRaw !== undefined) {
      await writeFile(join(pluginDir, 'mcp.json'), opts.mcpJsonFlatRaw);
    }

    return pluginDir;
  }

  // 【補足】マニフェストと規約ディレクトリの排他関係。
  // *Path（単数）は規約ディレクトリ由来、*Paths（複数・配列）はマニフェスト宣言由来のパス。
  describe('manifest vs convention mutual exclusion', () => {
    it('uses convention dirs when no manifest exists', async () => {
      const dir = await createPlugin('my-plugin', {
        dirs: [
          'commands',
          'agents',
          'skills',
          'output-styles',
          'workflows',
          'bin',
        ],
      });

      const result = await loadPluginFromDirectory(dir, 'test', 'test');
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.plugin.name).toBe('my-plugin');
      expect(result.plugin.commandsPath).toBe(join(dir, 'commands'));
      expect(result.plugin.agentsPath).toBe(join(dir, 'agents'));
      expect(result.plugin.skillsPath).toBe(join(dir, 'skills'));
      expect(result.plugin.outputStylesPath).toBe(join(dir, 'output-styles'));
      expect(result.plugin.workflowsPath).toBe(join(dir, 'workflows'));
      expect(result.plugin.binPath).toBe(join(dir, 'bin'));
      // No manifest-declared paths
      // マニフェストで宣言されたパスは無い
      expect(result.plugin.commandsPaths).toBeUndefined();
      expect(result.plugin.agentsPaths).toBeUndefined();
      expect(result.plugin.skillsPaths).toBeUndefined();
      expect(result.plugin.outputStylesPaths).toBeUndefined();
      expect(result.plugin.workflowsPaths).toBeUndefined();
    });

    it('skips convention dir when manifest declares the field', async () => {
      // Create skills/ convention dir AND declare skills in manifest
      // 規約ディレクトリ skills/ を作り、さらにマニフェストでも skills を宣言する
      const skillsExtra = join(tmpDir, 'extra-skills');
      await mkdir(skillsExtra, { recursive: true });

      const dir = await createPlugin('my-plugin', {
        manifest: {
          name: 'my-plugin',
          skills: [`./${skillsExtra.split('/').pop()}`],
        },
        dirs: ['skills', 'commands'], // both exist on disk （両方ともディスク上に存在する）
      });

      // Create the manifest-declared skills path relative to plugin dir
      // マニフェストで宣言する skills のパスを、プラグインディレクトリからの相対で作る
      const manifestSkillsDir = join(dir, 'manifest-skills');
      await mkdir(manifestSkillsDir, { recursive: true });

      // Re-create with correct relative path
      // 正しい相対パスでマニフェストを書き直す
      await writeFile(
        join(dir, BRAND_PLUGIN_META_DIR, 'plugin.json'),
        JSON.stringify({
          name: 'my-plugin',
          skills: ['./manifest-skills'],
        }),
      );

      const result = await loadPluginFromDirectory(dir, 'test', 'test');
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      // skills/ convention dir should be ignored (manifest declares skills)
      // 規約ディレクトリ skills/ は無視されるべき（マニフェストが skills を宣言しているため）
      expect(result.plugin.skillsPath).toBeUndefined();
      // Manifest-declared path should be used
      // マニフェストで宣言されたパスが使われるべき
      expect(result.plugin.skillsPaths).toEqual([manifestSkillsDir]);
      // commands/ convention dir should still work (manifest doesn't declare commands)
      // 規約ディレクトリ commands/ は引き続き有効（マニフェストは commands を宣言していない）
      expect(result.plugin.commandsPath).toBe(join(dir, 'commands'));
    });

    it('partial exclusion: manifest declares skills but not commands', async () => {
      const dir = await createPlugin('partial', {
        dirs: ['commands', 'skills', 'manifest-skills'],
        manifest: {
          name: 'partial',
          skills: ['./manifest-skills'],
        },
      });

      const result = await loadPluginFromDirectory(dir, 'test', 'test');
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      // commands: convention used (not declared in manifest)
      // commands: 規約ディレクトリを使う（マニフェストで宣言されていない）
      expect(result.plugin.commandsPath).toBe(join(dir, 'commands'));
      expect(result.plugin.commandsPaths).toBeUndefined();
      // skills: manifest used (declared in manifest)
      // skills: マニフェストを使う（マニフェストで宣言されている）
      expect(result.plugin.skillsPath).toBeUndefined();
      expect(result.plugin.skillsPaths).toEqual([join(dir, 'manifest-skills')]);
    });
  });

  // 【補足】bin/ はプラグインが提供する実行ファイル置き場。存在すれば binPath に設定される
  // （マニフェストに対応する項目が無いため、マニフェストの有無に関係なく規約で検出する）。
  describe('bin/ convention directory', () => {
    it('leaves binPath undefined when bin/ does not exist', async () => {
      const dir = await createPlugin('my-plugin', { dirs: ['skills'] });

      const result = await loadPluginFromDirectory(dir, 'test', 'test');
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.plugin.binPath).toBeUndefined();
    });

    it('sets binPath when bin/ directory exists', async () => {
      const dir = await createPlugin('my-plugin', { dirs: ['bin'] });

      const result = await loadPluginFromDirectory(dir, 'test', 'test');
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.plugin.binPath).toBe(join(dir, 'bin'));
    });

    it('detects bin/ even when manifest declares other component fields', async () => {
      // Manifest declares `skills` but bin/ has no manifest field — should still be detected.
      // マニフェストは `skills` を宣言しているが、bin/ に対応するマニフェスト項目は無いので、それでも検出されるべき。
      const skillsExtra = join(tmpDir, 'extra-skills');
      await mkdir(skillsExtra, { recursive: true });
      const dir = await createPlugin('my-plugin', {
        manifest: {
          name: 'my-plugin',
          skills: [`./${skillsExtra.split('/').pop()}`],
        },
        dirs: ['bin'],
      });

      const result = await loadPluginFromDirectory(dir, 'test', 'test');
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.plugin.binPath).toBe(join(dir, 'bin'));
    });
  });

  // 【補足】プラグイン名の決定。機能フラグ無しで manifest.name が有効になっていることと、優先順位を確認する。
  describe('manifest.name takes effect without feature flag', () => {
    it('uses manifest.name when manifest exists', async () => {
      const dir = await createPlugin('folder-name', {
        manifest: { name: 'manifest-name', version: '2.0.0' },
        dirs: ['skills'],
      });

      const result = await loadPluginFromDirectory(dir, 'test', 'test');
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.plugin.name).toBe('manifest-name');
    });

    it('nameOverride takes highest priority', async () => {
      const dir = await createPlugin('folder-name', {
        manifest: { name: 'manifest-name' },
        dirs: ['skills'],
      });

      const result = await loadPluginFromDirectory(dir, 'test', 'test', {
        nameOverride: 'override-name',
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.plugin.name).toBe('override-name');
    });

    it('falls back to folder name when no manifest', async () => {
      const dir = await createPlugin('my-folder', {
        dirs: ['skills'],
      });

      const result = await loadPluginFromDirectory(dir, 'test', 'test');
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.plugin.name).toBe('my-folder');
    });
  });

  // 【補足】hooks.json が壊れていてもプラグイン自体は有効のまま読み込まれ、hook-load-failed エラーが記録される。
  // ファイルを直して再読み込みすればエラーは消える（前回のエラーが残り続けない）。
  // フックを規約（hooks/hooks.json）で読む場合とマニフェストで宣言した場合の両方で確認する。
  it.each([false, true])('preserves Hook parser errors and clears them after repair (manifest=%s)', async (manifestHooks) => {
    const dir = await createPlugin('hook-errors', {
      manifest: {
        name: 'hook-errors',
        ...(manifestHooks ? { hooks: './hooks/hooks.json' } : {}),
      },
      dirs: ['hooks'],
    });
    const hookPath = join(dir, 'hooks', 'hooks.json');
    await writeFile(hookPath, '{ invalid json');
    const broken = await loadAllPlugins([dir], 'test', 'test');
    expect(broken.enabled).toHaveLength(1);
    expect(broken.errors).toEqual([
      expect.objectContaining({ type: 'hook-load-failed', hookPath }),
    ]);
    await writeFile(hookPath, JSON.stringify({ hooks: {} }));
    const repaired = await loadAllPlugins([dir], 'test', 'test');
    expect(repaired.enabled).toHaveLength(1);
    expect(repaired.errors).toEqual([]);
  });

  // 【補足】マニフェストが存在しないパスを宣言した場合、読み込みは成功させつつ path-not-found 警告を付ける。
  // loadAllPlugins では各プラグインの警告が errors 配列にまとめて出てくる。
  describe('path-not-found warnings', () => {
    it('reports path-not-found when manifest declares non-existent path', async () => {
      const dir = await createPlugin('warn-plugin', {
        manifest: {
          name: 'warn-plugin',
          skills: ['./nonexistent-dir'],
        },
      });

      const result = await loadPluginFromDirectory(dir, 'test', 'test');
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.plugin.warnings).toBeDefined();
      expect(result.plugin.warnings).toHaveLength(1);
      expect(result.plugin.warnings![0]).toMatchObject({
        type: 'path-not-found',
        plugin: 'warn-plugin',
        component: 'skills',
      });
      // Plugin still loads successfully
      // プラグイン自体は問題なく読み込まれる
      expect(result.plugin.skillsPaths).toBeUndefined();
    });

    it('loadAllPlugins surfaces warnings in errors array', async () => {
      const dir = await createPlugin('warn-plugin2', {
        manifest: {
          name: 'warn-plugin2',
          skills: ['./missing-skills'],
        },
      });

      const result = await loadAllPlugins([dir], 'test', 'test');
      expect(result.enabled).toHaveLength(1);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toMatchObject({
        type: 'path-not-found',
        component: 'skills',
      });
    });
  });

  // 【補足】宣言パスがプラグインのルート外に出ないかの検査（パストラバーサル対策）。
  // './../outside-skills' のように文字列上で外へ出るパスは拒否して警告を付ける。
  // 一方、プラグイン内に置かれたシンボリックリンク（の先が外）は許可される。判定はパス文字列に対して行うため。
  describe('manifest path containment', () => {
    it('rejects an existing manifest path outside the plugin root', async () => {
      const outsideSkills = join(tmpDir, 'outside-skills');
      await mkdir(outsideSkills, { recursive: true });
      const dir = await createPlugin('escape-plugin', {
        manifest: {
          name: 'escape-plugin',
          skills: './../outside-skills',
        },
      });

      const result = await loadPluginFromDirectory(dir, 'test', 'test');
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.plugin.skillsPaths).toBeUndefined();
      expect(result.plugin.warnings).toHaveLength(1);
      expect(result.plugin.warnings![0]).toMatchObject({
        type: 'component-load-failed',
        plugin: 'escape-plugin',
        component: 'skills',
        reason: 'Path resolves outside the plugin root',
      });
    });

    it('accepts an in-plugin manifest path symlinked outside', async () => {
      const outsideSkills = join(tmpDir, 'outside-symlink-skills');
      await mkdir(outsideSkills, { recursive: true });
      const dir = await createPlugin('symlink-escape-plugin', {
        manifest: {
          name: 'symlink-escape-plugin',
          skills: './linked-skills',
        },
      });
      await symlink(outsideSkills, join(dir, 'linked-skills'), 'dir');

      const result = await loadPluginFromDirectory(dir, 'test', 'test');
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.plugin.skillsPaths).toEqual([join(dir, 'linked-skills')]);
      expect(result.plugin.warnings ?? []).toEqual([]);
    });
  });

  // 【補足】宣言パスは「存在するか」だけを検証し、ディレクトリである必要はない。
  // 単一の .md ファイルや .js ファイルを直接指定してもよい。
  // workflowsPath と workflowsPaths の両方を宣言した場合は、まとめて workflowsPaths に入り、規約の workflows/ は使われない。
  describe('manifest path existence-only validation', () => {
    it('accepts a single .md file declared in commands', async () => {
      const dir = await createPlugin('single-file-cmd', {
        manifest: {
          name: 'single-file-cmd',
          commands: './extra/cmd.md',
        },
      });
      await mkdir(join(dir, 'extra'), { recursive: true });
      await writeFile(
        join(dir, 'extra', 'cmd.md'),
        '---\ndescription: standalone\n---\nbody',
      );

      const result = await loadPluginFromDirectory(dir, 'test', 'test');
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.plugin.warnings ?? []).toHaveLength(0);
      expect(result.plugin.commandsPaths).toEqual([
        join(dir, 'extra', 'cmd.md'),
      ]);
    });

    it('accepts workflow paths declared in workflowsPath and workflowsPaths', async () => {
      const dir = await createPlugin('workflow-plugin', {
        manifest: {
          name: 'workflow-plugin',
          workflowsPath: './workflow-pack',
          workflowsPaths: ['./single.js'],
        },
        dirs: ['workflows'],
      });
      await mkdir(join(dir, 'workflow-pack'), { recursive: true });
      await writeFile(join(dir, 'single.js'), 'export const meta = {};');

      const result = await loadPluginFromDirectory(dir, 'test', 'test');
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.plugin.workflowsPath).toBeUndefined();
      expect(result.plugin.workflowsPaths).toEqual([
        join(dir, 'workflow-pack'),
        join(dir, 'single.js'),
      ]);
    });

    it('accepts a single .md file declared in output-styles', async () => {
      const dir = await createPlugin('single-file-style', {
        manifest: {
          name: 'single-file-style',
          outputStyles: './extra/style.md',
        },
      });
      await mkdir(join(dir, 'extra'), { recursive: true });
      await writeFile(
        join(dir, 'extra', 'style.md'),
        '---\nname: extra-style\n---\nbody',
      );

      const result = await loadPluginFromDirectory(dir, 'test', 'test');
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.plugin.warnings ?? []).toHaveLength(0);
      expect(result.plugin.outputStylesPaths).toEqual([
        join(dir, 'extra', 'style.md'),
      ]);
    });
  });

  // 【補足】マニフェストの settings からは許可リストにあるキー（ここでは agent）だけを取り込む。
  // プラグインがユーザー設定を任意に書き換えられないようにするための安全策。許可キーが無ければ undefined。
  describe('settings allowlist', () => {
    it('only keeps allowlisted keys from manifest.settings', async () => {
      const dir = await createPlugin('settings-plugin', {
        manifest: {
          name: 'settings-plugin',
          settings: {
            agent: { model: 'fast' },
            foo: 'bar',
            baz: 123,
          },
        },
      });

      const result = await loadPluginFromDirectory(dir, 'test', 'test');
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.plugin.settings).toEqual({ agent: { model: 'fast' } });
    });

    it('sets settings to undefined when no allowlisted keys', async () => {
      const dir = await createPlugin('no-settings', {
        manifest: {
          name: 'no-settings',
          settings: { foo: 'bar', baz: 123 },
        },
      });

      const result = await loadPluginFromDirectory(dir, 'test', 'test');
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.plugin.settings).toBeUndefined();
    });
  });

  // 【補足】フック定義も排他的: マニフェストに hooks があれば hooks/hooks.json は読まない。
  // また { command, args } の exec 形式（シェルを介さず引数配列で実行する形式）がそのまま保持されることも確認する。
  // '${QWEN_PLUGIN_ROOT}' は実行時に展開されるプレースホルダで、読み込み時点では文字列のまま残る。
  describe('hooks mutual exclusion', () => {
    it('loads convention hooks/hooks.json when manifest does not declare hooks', async () => {
      const dir = await createPlugin('hook-convention', {
        manifest: { name: 'hook-convention' },
        hooksJson: {
          description: 'test hooks',
          hooks: {
            PreToolUse: [
              {
                matcher: 'Bash',
                hooks: [{ type: 'command', command: 'echo hi' }],
              },
            ],
          },
        },
      });

      const result = await loadPluginFromDirectory(dir, 'test', 'test');
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.plugin.hooksConfig).toBeDefined();
      expect(result.plugin.hooksConfig!['PreToolUse']).toHaveLength(1);
    });

    it('does NOT load convention hooks when manifest declares hooks', async () => {
      const dir = await createPlugin('hook-manifest', {
        manifest: {
          name: 'hook-manifest',
          hooks: {
            PostToolUse: [
              {
                matcher: '*',
                hooks: [{ type: 'command', command: 'echo post' }],
              },
            ],
          },
        },
        hooksJson: {
          description: 'should be ignored',
          hooks: {
            PreToolUse: [
              {
                matcher: 'Bash',
                hooks: [{ type: 'command', command: 'echo pre' }],
              },
            ],
          },
        },
      });

      const result = await loadPluginFromDirectory(dir, 'test', 'test');
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      // Convention hooks (PreToolUse) should NOT be loaded
      // 規約側のフック（PreToolUse）は読み込まれてはいけない
      expect(result.plugin.hooksConfig?.['PreToolUse']).toBeUndefined();
      // Manifest hooks (PostToolUse) should be loaded
      // マニフェスト側のフック（PostToolUse）は読み込まれるべき
      expect(result.plugin.hooksConfig?.['PostToolUse']).toHaveLength(1);
    });

    it('preserves exec-form { command, args } fields from hooks.json', async () => {
      const dir = await createPlugin('hook-exec-form', {
        manifest: { name: 'hook-exec-form' },
        hooksJson: {
          description: 'exec form hook',
          hooks: {
            PreToolUse: [
              {
                matcher: '*',
                hooks: [
                  {
                    type: 'command',
                    command: '/usr/bin/python3',
                    args: ['${QWEN_PLUGIN_ROOT}/scripts/check.py', '--strict'],
                  },
                ],
              },
            ],
          },
        },
      });

      const result = await loadPluginFromDirectory(dir, 'test', 'test');
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const preHooks = result.plugin.hooksConfig?.['PreToolUse'];
      expect(preHooks).toHaveLength(1);
      const handler = preHooks![0].hooks[0] as {
        command: string;
        args?: string[];
      };
      expect(handler.command).toBe('/usr/bin/python3');
      expect(handler.args).toEqual([
        '${QWEN_PLUGIN_ROOT}/scripts/check.py',
        '--strict',
      ]);
    });
  });

  // 【補足】マニフェストの commands はファイルパスだけでなく「コマンド名 → { content, description }」の
  // オブジェクト形式でも書け、その場合はコマンド本文がメタデータとして直接取り込まれる。
  describe('commandsMetadata from manifest', () => {
    it('extracts command metadata from object-mapping format', async () => {
      const dir = await createPlugin('cmd-plugin', {
        manifest: {
          name: 'cmd-plugin',
          commands: {
            deploy: {
              content: '# Deploy\nDeploy the app',
              description: 'Deploy',
            },
          },
        },
      });

      const result = await loadPluginFromDirectory(dir, 'test', 'test');
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.plugin.commandsMetadata).toBeDefined();
      expect(result.plugin.commandsMetadata!['deploy']).toMatchObject({
        content: '# Deploy\nDeploy the app',
        description: 'Deploy',
      });
      // Convention commands/ should be skipped since manifest declares commands
      // マニフェストが commands を宣言しているので、規約の commands/ はスキップされるべき
      expect(result.plugin.commandsPath).toBeUndefined();
    });
  });

  // 【補足】JSON として壊れている場合も、必須の name が無い場合も manifest-parse-error で読み込み失敗になる。
  describe('manifest parse error', () => {
    it('returns error for invalid manifest', async () => {
      const dir = await createPlugin('bad-manifest', {});
      await mkdir(join(dir, BRAND_PLUGIN_META_DIR), { recursive: true });
      await writeFile(
        join(dir, BRAND_PLUGIN_META_DIR, 'plugin.json'),
        '{ invalid json }',
      );

      const result = await loadPluginFromDirectory(dir, 'test', 'test');
      expect(result.ok).toBe(false);
      if (result.ok) return;

      expect(result.error.type).toBe('manifest-parse-error');
    });

    it('returns error for manifest missing required name field', async () => {
      const dir = await createPlugin('no-name', {});
      await mkdir(join(dir, BRAND_PLUGIN_META_DIR), { recursive: true });
      await writeFile(
        join(dir, BRAND_PLUGIN_META_DIR, 'plugin.json'),
        JSON.stringify({ version: '1.0.0' }),
      );

      const result = await loadPluginFromDirectory(dir, 'test', 'test');
      expect(result.ok).toBe(false);
      if (result.ok) return;

      expect(result.error.type).toBe('manifest-parse-error');
    });
  });

  // 【補足】MCP サーバー定義ファイルは .mcp.json が基本だが、ドット無しの mcp.json も規約として認める。
  // 両方ある場合は .mcp.json だけを使う（マージしない）。マニフェストの mcpServers とは
  // キー単位でマージされ、同名キーはマニフェスト側が勝つ。
  describe('mcp.json convention fallback (no leading dot)', () => {
    it('a flat plugin whose only convention file is `mcp.json` is recognized and loads its servers', async () => {
      // No manifest, no commands/, no .mcp.json — only `mcp.json`. The
      // PLUGIN_CONVENTION_ENTRIES entry must make this dir count as a plugin
      // so loadAllPlugins's discovery logic picks it up.
      // マニフェストも commands/ も .mcp.json も無く、`mcp.json` だけがある状態。
      // PLUGIN_CONVENTION_ENTRIES の登録によってこのディレクトリがプラグインとみなされ、
      // loadAllPlugins の検出ロジックに拾われなければならない。
      const dir = await createPlugin('mcp-only', {
        mcpJsonFlat: { mcpServers: { foo: { command: 'foo-cmd' } } },
      });

      const result = await loadAllPlugins([dir], 'test', 'test');
      expect(result.enabled).toHaveLength(1);
      const plugin = result.enabled[0];
      expect(plugin.mcpServers).toBeDefined();
      expect(plugin.mcpServers?.['foo']).toMatchObject({ command: 'foo-cmd' });
    });

    it('when both `.mcp.json` and `mcp.json` exist, .mcp.json wins (never merged)', async () => {
      const dir = await createPlugin('both', {
        manifest: { name: 'both', version: '1.0.0' },
        mcpJson: { mcpServers: { 'from-dot': { command: 'wins' } } },
        mcpJsonFlat: {
          mcpServers: { 'from-flat': { command: 'should-be-ignored' } },
        },
      });

      const result = await loadPluginFromDirectory(dir, 'test', 'test');
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(Object.keys(result.plugin.mcpServers ?? {})).toEqual(['from-dot']);
      expect(result.plugin.mcpServers?.['from-flat']).toBeUndefined();
    });

    it('manifest.mcpServers still takes precedence over convention on key conflict', async () => {
      // Both files declare a server named `s`; manifest's wins. Convention's
      // unique-key servers should still be retained (existing merge semantics).
      // 両方が `s` という名前のサーバーを宣言しており、マニフェスト側が勝つ。規約側にしか無い
      // キーのサーバーはそのまま残るべき（既存のマージの意味論どおり）。
      const dir = await createPlugin('manifest-wins', {
        manifest: {
          name: 'manifest-wins',
          version: '1.0.0',
          mcpServers: {
            s: { command: 'manifest-impl' },
            extra: { command: 'manifest-only' },
          },
        },
        mcpJsonFlat: {
          mcpServers: {
            s: { command: 'convention-impl' },
            conv: { command: 'convention-only' },
          },
        },
      });

      const result = await loadPluginFromDirectory(dir, 'test', 'test');
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const servers = result.plugin.mcpServers ?? {};
      expect(servers['s']).toMatchObject({ command: 'manifest-impl' });
      expect(servers['extra']).toMatchObject({ command: 'manifest-only' });
      expect(servers['conv']).toMatchObject({ command: 'convention-only' });
    });

    // 【補足】壊れた mcp.json があってもプラグインは読み込まれ、マニフェストの MCP サーバーだけが使われる。
    // 通常の読み込みでは警告を出さず、検証モード（collectValidationWarnings: true）のときだけ警告を返す。
    it('malformed `mcp.json` does NOT block plugin load (servers fall back to manifest only)', async () => {
      const dir = await createPlugin('malformed', {
        manifest: {
          name: 'malformed',
          version: '1.0.0',
          mcpServers: { ok: { command: 'still-loads' } },
        },
        mcpJsonFlatRaw: '{ not: valid json',
      });

      const result = await loadPluginFromDirectory(dir, 'test', 'test');
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.plugin.mcpServers?.['ok']).toMatchObject({
        command: 'still-loads',
      });
      expect(result.plugin.warnings ?? []).toHaveLength(0);

      const validationResult = await loadPluginFromDirectory(
        dir,
        'test',
        'test',
        { collectValidationWarnings: true },
      );
      expect(validationResult.ok).toBe(true);
      if (!validationResult.ok) return;
      expect(validationResult.plugin.warnings).toEqual([
        expect.objectContaining({
          type: 'component-load-failed',
          component: 'mcp-servers',
        }),
      ]);
    });
  });

  // 【補足】lspServers・channels（他製品のプラグイン形式にある未実装フィールド）があっても読み込みは成功し、
  // 「この機能は未対応」という警告を 1 回だけログに出す。runLogger.warn をスパイして呼び出しを数えている。
  describe('recognized-but-unimplemented manifest fields', () => {
    let warnSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      warnSpy = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
      warnSpy.mockRestore();
    });

    it('logs a warning when manifest contains lspServers and still loads', async () => {
      const dir = await createPlugin('with-lsp', {
        manifest: {
          name: 'with-lsp',
          version: '1.0.0',
          lspServers: { ts: { command: 'tsserver' } },
        },
      });

      const result = await loadPluginFromDirectory(dir, 'test-source', 'test');
      expect(result.ok).toBe(true);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.[0]).toMatch(/lspServers/);
    });

    it('logs a warning when manifest contains channels', async () => {
      const dir = await createPlugin('with-channels', {
        manifest: {
          name: 'with-channels',
          version: '1.0.0',
          channels: [{ server: 'chat-x' }],
        },
      });

      const result = await loadPluginFromDirectory(dir, 'test-source', 'test');
      expect(result.ok).toBe(true);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.[0]).toMatch(/channels/);
    });

    it('does not log a warning when neither field is present', async () => {
      const dir = await createPlugin('plain', {
        manifest: { name: 'plain', version: '1.0.0' },
      });

      const result = await loadPluginFromDirectory(dir, 'test-source', 'test');
      expect(result.ok).toBe(true);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('does not surface lspServers/channels on the LoadedPlugin', async () => {
      const dir = await createPlugin('with-foreign', {
        manifest: {
          name: 'with-foreign',
          version: '1.0.0',
          lspServers: { rust: { command: 'rust-analyzer' } },
          channels: [{ server: 'team' }],
        },
      });

      const result = await loadPluginFromDirectory(dir, 'test-source', 'test');
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      // Guard against future refactors that spread `manifest` into the plugin object
      // 将来のリファクタリングで `manifest` をプラグインオブジェクトへスプレッド展開してしまうのを防ぐためのガード
      const asRecord = result.plugin as unknown as Record<string, unknown>;
      expect(asRecord['lspServers']).toBeUndefined();
      expect(asRecord['channels']).toBeUndefined();
    });
  });

  // 【補足】マニフェストの displayName（UI 表示名）が LoadedPlugin にコピーされること。
  describe('manifest displayName field', () => {
    it('copies displayName from manifest to LoadedPlugin', async () => {
      const dir = await createPlugin('with-display', {
        manifest: {
          name: 'with-display',
          version: '1.0.0',
          displayName: 'With Display',
        },
      });

      const result = await loadPluginFromDirectory(dir, 'test-source', 'test');
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.plugin.displayName).toBe('With Display');
    });

    it('leaves displayName undefined when manifest omits it', async () => {
      const dir = await createPlugin('no-display', {
        manifest: { name: 'no-display', version: '1.0.0' },
      });

      const result = await loadPluginFromDirectory(dir, 'test-source', 'test');
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.plugin.displayName).toBeUndefined();
    });
  });
});
