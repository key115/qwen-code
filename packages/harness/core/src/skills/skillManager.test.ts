/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Dir, Dirent } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { SkillManager } from './skillManager.js';
import type { Config } from '../config/config.js';
import type { BuiltinPluginSkillDefinition } from '../builtin-plugins/types.js';
import type { LoadedPlugin } from '../plugins/types.js';
import { coreEvents } from '../utils/events.js';
import { runLogger } from '../utils/runLogger.js';
import { CONFIG_DIR } from '../utils/paths.js';
import { initBundledSkills } from './bundled/index.js';
import {
  loadSkillsFromDir,
  ProjectResource,
  UserResource,
  type SkillDefinition,
  type FileChangeListener,
  type FileChangeOperation,
  type FileWatcher,
  type WatchRequest,
} from '@qwen-code/resource';

// 【補足】このファイルの役割: skillManager.ts の SkillManager クラスの単体テスト（大規模）。
// SkillManager はセッション中に使えるスキル（skill）の一覧を管理する中核クラスで、
//   - 組み込み（builtin、ファイル版とプログラム登録の bundled）、プラグイン、ユーザー/プロジェクト、
//     動的発見（monorepo サブディレクトリ）、管理対象（managed）など複数の供給元からスキルを集め、
//   - 同名衝突の優先順位（どれが勝つか）・無効化設定・表示/モデル公開の可否・セッション許可リストを適用し、
//   - モデル向け一覧（getModelVisibleSkills）、UI 向け一覧（getDisplayableSkills）などを返す。
// 主な利用元: config/config.ts（Config.getSkillManager()）、tools/activate-skill.ts（Skill ツール）、
// packages/harness/cli/src/services/SkillCommandLoader.ts（スラッシュコマンド生成）。
// テストは一時ディレクトリへの実ファイル書き込みと、組み込みスキル読み込み部分のモックを組み合わせる。

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される値を作るための仕組み。
// vi.mock はファイル先頭に巻き上げ（hoist）られるので、通常の const はまだ初期化されておらず参照できない。
// ここでは組み込みプラグインのスキル一覧を返すモック関数を共有する。
const mocks = vi.hoisted(() => ({
  getBuiltinPluginSkills: vi.fn(() => [] as BuiltinPluginSkillDefinition[]),
}));

/**
 * `fs.opendir` cannot be spied on: an ESM module namespace is not
 * configurable. Wrap it once, passing through to the real implementation unless
 * a test installs an override for a specific directory — the bounded listing in
 * the shadowed-subdirectory diagnostic can only be pushed to its caps, or made
 * to fail mid-iteration, with a synthetic handle.
 *
 * 日本語
 * `fs.opendir` は spyOn できない（ESM のモジュール名前空間は変更不可 = configurable でないため）。
 * そこで一度だけラップし、テストが特定ディレクトリ用の差し替え（override）を設定していない限り
 * 本物の実装に処理を渡す。「隠れたサブディレクトリ」診断の件数制限付き一覧処理は、
 * 合成したディレクトリハンドルを使わないと上限まで到達させたり、列挙途中で失敗させたりできないため。
 */
let opendirOverride: ((dirPath: string) => Dir | null) | null = null;
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    opendir: (async (...args: Parameters<typeof actual.opendir>) =>
      opendirOverride?.(String(args[0])) ??
      actual.opendir(...args)) as typeof actual.opendir,
  };
});

// 【補足】fs.Dirent（ディレクトリ列挙の 1 エントリ）の偽オブジェクトを作る。ディレクトリかファイルかだけ指定する。
function dirEntry(name: string, isDirectory: boolean): Dirent {
  return {
    name,
    isDirectory: () => isDirectory,
    isSymbolicLink: () => false,
    isFile: () => !isDirectory,
  } as unknown as Dirent;
}

// 【補足】fs.Dir（opendir が返すハンドル）の偽オブジェクトを作る。
// [Symbol.asyncIterator] を持たせると `for await (const e of dir)` で列挙できる（非同期イテレータ）。
function syntheticDirHandle(
  dirPath: string,
  iterate: () => AsyncGenerator<Dirent>,
): Dir {
  let closed = false;
  return {
    path: dirPath,
    async close() {
      if (closed) {
        // Node throws this on a second close; the helper under test relies on it.
        // Node は 2 回目の close でこのエラーを投げる。テスト対象のヘルパーはこの挙動を前提にしている。
        const error: NodeJS.ErrnoException = new Error(
          'Directory handle closed',
        );
        error.code = 'ERR_DIR_CLOSED';
        throw error;
      }
      closed = true;
    },
    [Symbol.asyncIterator]: iterate,
  } as unknown as Dir;
}

/** Yields `names` as subdirectories, then fails the way a mid-read error would. （names をサブディレクトリとして返した後、読み込み途中のエラーと同じように失敗する） */
function failingDirHandle(dirPath: string, names: string[]): Dir {
  return syntheticDirHandle(dirPath, async function* () {
    for (const name of names) {
      yield dirEntry(name, true);
    }
    throw new Error('simulated directory read failure');
  });
}

/** Yields only plain files, so no candidate is ever collected. （通常ファイルだけを返すので、候補ディレクトリは 1 件も集まらない） */
function fileOnlyDirHandle(dirPath: string, names: string[]): Dir {
  return syntheticDirHandle(dirPath, async function* () {
    for (const name of names) {
      yield dirEntry(name, false);
    }
  });
}

// 【補足】以降はテスト用の小さなヘルパー群:
//   - addTestSkill: 発見処理を通さずスキルを直接追加する
//   - contributedSkill: 組み込みプラグインが提供するスキル定義を作る（respectBuiltinSkillSwitch =
//     「組み込みスキル無効化」設定に従うかどうか）
//   - configWithBuiltinContributions: そのスキル群を返す Config の偽オブジェクトを作る
//   - resourceSkill: ユーザー/プロジェクト由来スキル定義を作る
//   - writeTestSkill: 実ディレクトリに SKILL.md を書き出す
function addTestSkill(service: SkillManager, skill: SkillDefinition): void {
  service.addSkills([skill]);
}

function contributedSkill(
  name: string,
  respectBuiltinSkillSwitch?: boolean,
): BuiltinPluginSkillDefinition {
  return {
    name,
    description: `${name}-desc`,
    location: `qwen:builtin/${name}`,
    skillRoot: process.cwd(),
    body: `${name}-body`,
    ...(respectBuiltinSkillSwitch === undefined
      ? {}
      : { respectBuiltinSkillSwitch }),
  };
}

function configWithBuiltinContributions(
  skills: readonly BuiltinPluginSkillDefinition[],
): Config {
  mocks.getBuiltinPluginSkills.mockReturnValue([...skills]);
  return {
    getBuiltinPluginContributions: () => ({
      isReady: () => true,
      getSkillDefinitions: () => mocks.getBuiltinPluginSkills(),
    }),
    getSettings: () => ({}),
    isWorkflowsEnabled: () => false,
    getSessionArtifactProjectRoot: () => process.cwd(),
    getCurrentContextFileName: () => 'CUSTOM.md',
    getAllLocalContextFileNames: () => ['CUSTOM.local.md'],
    getDefaultShellToolName: () => 'Bash',
    isAutoMemoryEnabled: () => false,
  } as unknown as Config;
}

function resourceSkill(
  name: string,
  source: 'user' | 'project',
  location = `/${source}/${name}/SKILL.md`,
): SkillDefinition {
  return {
    name,
    description: `${source}-desc`,
    location,
    resolvedPath: location,
    skillRoot: path.dirname(location),
    body: `${source} body`,
    source,
  };
}

async function writeTestSkill(
  directory: string,
  name: string,
  body: string,
): Promise<string> {
  const skillRoot = path.join(directory, name);
  const skillFile = path.join(skillRoot, 'SKILL.md');
  await fs.mkdir(skillRoot, { recursive: true });
  await fs.writeFile(
    skillFile,
    `---\ndescription: ${name} test skill\n---\n${body}`,
  );
  return skillFile;
}

// 【補足】ファイル監視（FileWatcher）のテスト用実装。OS のファイル監視を使わず、
// emit() を呼ぶと監視対象パス配下の変更としてリスナーに通知する。
// スキルファイル更新時の自動再読み込みを、待ち時間なく確実に再現するため。
class TestFileWatcher implements FileWatcher {
  readonly isNoop = false;
  private readonly registrations = new Set<{
    request: WatchRequest;
    listener: FileChangeListener;
  }>();

  watch(request: WatchRequest, listener: FileChangeListener): () => void {
    const registration = { request, listener };
    this.registrations.add(registration);
    return () => this.registrations.delete(registration);
  }

  async start(): Promise<void> {}

  async stop(): Promise<void> {
    this.registrations.clear();
  }

  async emit(changedPath: string, operation: FileChangeOperation): Promise<void> {
    const resolvedChangedPath = path.resolve(changedPath);
    for (const { request, listener } of this.registrations) {
      const target = path.resolve(request.path);
      if (
        resolvedChangedPath === target ||
        resolvedChangedPath.startsWith(`${target}${path.sep}`)
      ) {
        await listener({ path: resolvedChangedPath, operation });
      }
    }
  }
}

// 【補足】loadSkillsFromDir は本物の実装のまま vi.fn で包み、呼び出し回数の検証や
// テストごとの差し替え（mockImplementation）をできるようにする。
vi.mock('@qwen-code/resource', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@qwen-code/resource')>();
  return {
    ...actual,
    loadSkillsFromDir: vi.fn(actual.loadSkillsFromDir),
  };
});

// Prevent bundled skills (simplify, debug) from being auto-registered in tests
// — keeps skill count assertions stable.
//
// 日本語
// テスト中に bundled スキル（simplify, debug など）が自動登録されないようにする
// — スキル件数の検証を安定させるため。
vi.mock('./bundled/index.js', () => ({
  initBundledSkills: vi.fn(),
}));

// 【補足】プラグイン ID は "名前@ソース" 形式の簡易実装に差し替える。
vi.mock('../plugins/management/pluginDependencies.js', () => ({
  getLoadedPluginId: (plugin: LoadedPlugin) =>
    plugin.source ? `${plugin.name}@${plugin.source}` : plugin.name,
}));

vi.mock('../builtin-plugins/index.js', () => ({
  getBuiltinPluginSkills: mocks.getBuiltinPluginSkills,
}));

// Prevent builtin SKILL.md files from being loaded from disk in tests
// — keeps skill count assertions stable. Stub both APIs `discoverSkills`
// touches; otherwise the Bun-embedded path throws on missing exports.
//
// `embeddedAssetsForTest` is mutable so individual tests can simulate the
// Bun-compiled binary code path where `listEmbeddedAssetsUnder` returns
// real entries; `afterEach` resets it back to empty.
//
// 日本語
// テストで組み込み SKILL.md をディスクから読み込まないようにする — スキル件数の検証を安定させるため。
// `discoverSkills` が触る両方の API をスタブ化する（しないと Bun 埋め込み経路で
// 存在しない export により例外になる）。
// `embeddedAssetsForTest` は書き換え可能にしてあり、個々のテストが Bun でコンパイルした
// 単一バイナリの経路（`listEmbeddedAssetsUnder` が実際のエントリを返す）を模擬できる。
// `afterEach` で空に戻す。
let embeddedAssetsForTest: Array<{ key: string; absPath: string }> = [];
vi.mock('../utils/runtimeAssetPath.js', () => ({
  resolveRuntimeAssetPath: () => '/non-existent-builtin',
  listEmbeddedAssetsUnder: () => embeddedAssetsForTest,
  findCliRepoRoot: () => undefined,
}));

// 【補足】各テスト前に一時ディレクトリを作り、組み込みプラグインのスキルを空に戻す。
// 各テスト後には opendir の差し替え・一時ディレクトリ・スパイ・埋め込みアセットをすべて元に戻す。
describe('SkillManager', () => {
  let testRootDir: string;

  beforeEach(async () => {
    mocks.getBuiltinPluginSkills.mockReturnValue([]);
    testRootDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'skill-manager-test-'),
    );
  });

  afterEach(async () => {
    opendirOverride = null;
    await fs.rm(testRootDir, { recursive: true, force: true });
    vi.restoreAllMocks();
    embeddedAssetsForTest = [];
  });

    // 【補足】プラグインのスキルの resourceLocation（どこから読んだかの記録）の基準点を検証する。
    //   - ホスト（呼び出し側）がプラグインに resourceOrigin を渡した場合: その root（testRootDir）基準で
    //     base='configured_root'、相対パスは installed/plugin/custom/x/SKILL.md
    //   - 渡さない場合: プラグインのルート基準で base='plugin_root'、相対パスは custom/x/SKILL.md
    // テレメトリなどで個人のホームパスを含まない相対パスを報告するための仕組み。
    it.each([
      [true, 'configured_root', 'installed/plugin/custom/x/SKILL.md'],
      [false, 'plugin_root', 'custom/x/SKILL.md'],
    ])(
      'captures plugin files using host-provided origin=%s',
      async (
        provided,
        base,
        relativePath
      ) => {
        const root = path.join(
          testRootDir,
          'installed',
          'plugin'
        );
        const skillsDir = path.join(
          root,
          'custom'
        );
        await writeTestSkill(
          skillsDir,
          'x',
          '# skill'
        );
        const plugin: LoadedPlugin = {
          name: 'plugin',
          path: root,
          skillsPath: skillsDir,
          manifest: { name: 'plugin', version: '1' },
          source: 'local',
          repository: 'local',
          ...(provided
            ? { resourceOrigin: { root: testRootDir, base, isFile: true } }
            : {}),
        };
        const service = new SkillManager();
        service.setDisableBuiltinSkills(true);
        await service.discoverSkills({ plugins: [plugin] });
        expect(service.getSkill('plugin:x')?.resourceLocation).toEqual({
          base,
          relativePath,
          softlink: false,
        });
      },
    );

  // 【補足】resourceSkills（@qwen-code/resource のサービスが読み込み済みのユーザー/プロジェクトスキル）を渡すと、
  // SkillManager 自身はディレクトリ走査（loadSkillsFromDir）をせず、それをそのまま使い、
  // 読み込みエラー（resourceSkillLoadErrors）も引き継ぐことを検証する。読み込み処理の二重実行を防ぐ設計。
  it('uses resource skills without scanning user or project directories', async () => {
    const service = new SkillManager();
    service.setDisableBuiltinSkills(true);
    const resourceSkill: SkillDefinition = {
      name: 'resource-skill',
      description: 'loaded by resource service',
      location: '/workspace/.qwen/skills/resource-skill/SKILL.md',
      skillRoot: '/workspace/.qwen/skills/resource-skill',
      body: 'resource body',
      source: 'project',
    };
    const loadFromDir = vi.mocked(loadSkillsFromDir);
    loadFromDir.mockClear();

    await service.discoverSkills({
      resourceSkills: [resourceSkill],
      resourceSkillLoadErrors: [
        {
          filePath: resourceSkill.location,
          message: 'resource warning',
          configType: 'skill',
          severity: 'warning',
        },
      ],
    });

    expect(service.getAllSkills()).toEqual([resourceSkill]);
    expect(service.getLoadErrors()).toEqual([
      expect.objectContaining({ message: 'resource warning' }),
    ]);
    expect(loadFromDir).not.toHaveBeenCalled();
  });

  // 【補足】UserResource / ProjectResource（@qwen-code/resource）と組み合わせた端から端まで（end to end）のテスト。
  // 同名スキル 'shared' をユーザー/プロジェクトの .qwen/skills、commands、.agents/skills、追加ディレクトリに置き、
  //   1. 優先順位: 後勝ち（last-wins）で、ユーザーの .qwen/skills（'user config v1'）が勝つ
  //   2. 追加ディレクトリだけにあるスキル（additional-only）も読み込まれる
  //   3. ユーザーのスキルファイルを書き換えると onDidChange が通知され、再度 discoverSkills すると
  //      新しい本文（'user skill v2'）に更新される
  // を確認する。最後の 10_000 はこのテストのタイムアウト（ミリ秒）。
  it('consumes resource skill precedence and refreshed snapshots end to end', async () => {
    const homeDir = path.join(testRootDir, 'home');
    const workspaceDir = path.join(testRootDir, 'workspace');
    const additionalDir = path.join(testRootDir, 'additional');
    const userConfigDir = path.join(homeDir, '.qwen');
    const projectConfigDir = path.join(workspaceDir, '.qwen');
    const userSkillFile = await writeTestSkill(
      path.join(userConfigDir, 'skills'),
      'shared',
      'user config v1',
    );

    await writeTestSkill(
      path.join(projectConfigDir, 'commands'),
      'shared',
      'project command',
    );
    await writeTestSkill(
      path.join(workspaceDir, '.agents', 'skills'),
      'shared',
      'project agents',
    );
    await writeTestSkill(
      path.join(projectConfigDir, 'skills'),
      'shared',
      'project config',
    );
    await writeTestSkill(
      path.join(additionalDir, '.qwen', 'skills'),
      'shared',
      'additional project',
    );
    await writeTestSkill(
      path.join(additionalDir, '.qwen', 'skills'),
      'additional-only',
      'additional body',
    );
    await writeTestSkill(
      path.join(userConfigDir, 'commands'),
      'shared',
      'user command',
    );
    await writeTestSkill(
      path.join(homeDir, '.agents', 'skills'),
      'shared',
      'user agents',
    );

    const fileWatcher = new TestFileWatcher();
    const user = new UserResource({
      homeDir,
      globalConfigDirOverride: userConfigDir,
      userAgentSkillsDirOverride: path.join(homeDir, '.agents', 'skills'),
      loadFromAgentsDirectory: true,
    });
    const userSkills = user.skills;
    const project = new ProjectResource({
      cwd: workspaceDir,
      homeDir,
      projectConfigDirOverride: projectConfigDir,
      projectAgentSkillsDirOverride: path.join(
        workspaceDir,
        '.agents',
        'skills',
      ),
      additionalDirectories: [additionalDir],
      isTrusted: true,
      loadFromAgentsDirectory: true,
      skillSettings: { allowedSources: ['user', 'project'] },
      fileWatcher,
    });

    try {
      await Promise.all([user.initialize(), userSkills.ready, project.ready]);

      // Discovery order matches the previous merged list: project (with
      // additional roots) first, user last, so user wins by last-wins.
      //
      // 日本語
      // 発見順は以前の統合リストと同じ: プロジェクト（追加ルート含む）が先、ユーザーが最後。
      // そのため後勝ち（last-wins）でユーザーのスキルが勝つ。
      const resourceSkills = () => [
        ...project.skills.getAllDiscoveredSkills(),
        ...userSkills.getAllDiscoveredSkills(),
      ];

      const service = new SkillManager();
      service.setDisableBuiltinSkills(true);
      await service.discoverSkills({ resourceSkills: resourceSkills() });
      expect(service.getSkill('shared')?.body).toBe('user config v1');
      expect(
        service.getAllSkills().find((skill) => skill.name === 'shared')
          ?.source,
      ).toBe('user');
      expect(service.getSkill('additional-only')?.body).toBe('additional body');

      // 【補足】ユーザースキルの変更通知を待つ Promise。10 秒以内に通知が来なければ失敗させる。
      const refreshed = new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error('timed out waiting for skill refresh')),
          10_000,
        );
        const unsubscribe = userSkills.onDidChange(() => {
          clearTimeout(timeout);
          unsubscribe();
          resolve();
        });
      });
      await fs.writeFile(
        userSkillFile,
        '---\ndescription: shared test skill\n---\nuser skill v2',
      );
      await refreshed;

      expect(
        userSkills
          .getAllDiscoveredSkills()
          .findLast((skill) => skill.name === 'shared')?.body,
      ).toBe('user skill v2');
      await service.discoverSkills({
        resourceSkills: resourceSkills(),
      });
      expect(service.getSkill('shared')?.body).toBe('user skill v2');
    } finally {
      await project.dispose();
      await user.dispose();
    }
  }, 10_000);

  // 【補足】bundled スキルの isEnabled()（機能フラグなどによる有効化ゲート）は呼び出しのたびに評価され、
  // discoverSkills をやり直さなくても表示状態が切り替わることを検証する。
  // また userInvocable: false なのでモデルには見えるが UI 一覧には出ないこと、
  // 同名のユーザースキルを追加すればゲートの状態にかかわらずユーザースキルが優先されることも確認する。
  it('refreshes bundled gate visibility without rediscovery and preserves user overrides', async () => {
    let enabled = false;
    vi.mocked(initBundledSkills).mockImplementationOnce((registrar) => {
      registrar.registerBundledSkill({
        name: 'memory-types',
        description: 'types',
        location: 'bundled',
        body: 'builtin',
        userInvocable: false,
        isEnabled: () => enabled,
      });
    });
    const service = new SkillManager();
    await service.discoverSkills();
    expect(service.getSkill('memory-types')).toBeNull();
    enabled = true;
    expect(
      service
        .getModelVisibleSkills()
        .some((skill) => skill.name === 'memory-types'),
    ).toBe(true);
    expect(
      service
        .getDisplayableSkills()
        .some((skill) => skill.name === 'memory-types'),
    ).toBe(false);
    enabled = false;
    expect(service.getSkill('memory-types')).toBeNull();
    enabled = true;
    addTestSkill(service, resourceSkill('memory-types', 'user'));
    expect(service.getSkill('memory-types')?.source).toBe('user');
    enabled = false;
    expect(service.getSkill('memory-types')?.source).toBe('user');
  });

  // 【補足】発見処理中に登録された bundled スキルには skillRoot（基準ディレクトリ）として
  // process.cwd() が記録されることを検証する。
  it('records the skill root when a bundled skill is registered during discovery', async () => {
    vi.mocked(initBundledSkills).mockImplementationOnce((registrar) => {
      registrar.registerBundledSkill({
        name: 'bundled',
        description: 'bundled skill',
        location: 'bundled',
        body: '',
      });
    });

    const service = new SkillManager();
    await service.discoverSkills();

    expect(service.getSkill('bundled')?.skillRoot).toBe(process.cwd());
  });

  // 【補足】プログラムで登録された bundled スキルにも settings の無効化リストが適用されることを検証する
  // （bundledSkills は別リストで管理されるため、適用漏れが起きやすい箇所）。
  it('applies setDisabledSkills to programmatic bundled skills', async () => {
    vi.mocked(initBundledSkills).mockImplementationOnce((registrar) => {
      registrar.registerBundledSkill({
        name: 'simplify',
        description: 'bundled simplify skill',
        location: 'bundled',
        body: '',
      });
      registrar.registerBundledSkill({
        name: 'loop',
        description: 'bundled loop skill',
        location: 'bundled',
        body: '',
      });
    });

    const service = new SkillManager();
    await service.discoverSkills();
    service.setDisabledSkills(['simplify']);

    expect(service.getSkills().map((s) => s.name)).toEqual(['loop']);
    expect(service.getModelVisibleSkills().map((s) => s.name)).toEqual([
      'loop',
    ]);
    expect(
      service.getAllSkills().find((s) => s.name === 'simplify')?.disabled,
    ).toBe(true);
  });

  // 【補足】discoverSkills を再実行するとスキルオブジェクトが作り直されるが、
  // 無効化リストは呼び出し側が再設定しなくても自動で再適用されることを検証する。
  it('keeps bundled skills disabled across a re-run of discoverSkills', async () => {
    vi.mocked(initBundledSkills).mockImplementation((registrar) => {
      registrar.registerBundledSkill({
        name: 'simplify',
        description: 'bundled simplify skill',
        location: 'bundled',
        body: '',
      });
    });

    const service = new SkillManager();
    await service.discoverSkills();
    service.setDisabledSkills(['simplify']);
    // Re-discovery installs freshly built skill objects; the disabled list must
    // be re-applied without the caller calling setDisabledSkills() again.
    //
    // 日本語
    // 再発見では新しく作ったスキルオブジェクトに入れ替わる。呼び出し側が setDisabledSkills() を
    // 再度呼ばなくても、無効化リストが再適用されなければならない。
    await service.discoverSkills();

    expect(service.getSkills()).toHaveLength(0);
    expect(
      service.getAllSkills().find((s) => s.name === 'simplify')?.disabled,
    ).toBe(true);
  });

  // 【補足】セッション許可リスト（setSessionSkillAllowlist、SDK 等から指定）の挙動を検証する:
  //   - メインセッションのモデル向け一覧だけが絞り込まれる（'beta' は 'plugin:beta' の素の名前にも一致）
  //   - サブエージェント（isMainSession: false）には許可リストを継承させない
  //   - 空配列 [] は「全スキルを隠す」、undefined は「制限なし（CLI の既定動作）」で意味が異なる
  it('filters only the main-session model skill listing by session allowlist', () => {
    const service = new SkillManager();
    addTestSkill(service, {
      name: 'alpha',
      description: 'alpha skill',
      location: '/skills/alpha/SKILL.md',
      skillRoot: '/skills/alpha',
      body: 'alpha',
    });
    addTestSkill(service, {
      name: 'plugin:beta',
      description: 'beta skill',
      location: '/plugins/example/skills/beta/SKILL.md',
      skillRoot: '/plugins/example/skills/beta',
      body: 'beta',
    });
    addTestSkill(service, {
      name: 'gamma',
      description: 'gamma skill',
      location: '/skills/gamma/SKILL.md',
      skillRoot: '/skills/gamma',
      body: 'gamma',
    });

    service.setSessionSkillAllowlist(['alpha', 'beta']);

    expect(service.getModelVisibleSkills().map((skill) => skill.name)).toEqual([
      'alpha',
      'plugin:beta',
    ]);
    expect(
      service
        .getModelVisibleSkills({ isMainSession: false })
        .map((skill) => skill.name),
    ).toEqual(['alpha', 'plugin:beta', 'gamma']);

    service.setSessionSkillAllowlist([]);
    expect(service.getModelVisibleSkills()).toEqual([]);

    service.setSessionSkillAllowlist(undefined);
    expect(service.getModelVisibleSkills()).toHaveLength(3);
  });

  // 【補足】モデル向け一覧（getModelVisibleSkills）から除外される条件を網羅的に検証する:
  //   - disableModelInvocation: true（user-only）
  //   - 表示上書き 'off'（hidden）と 'user-invocable-only'（slash-only: スラッシュコマンド専用）
  //   - paths 付きの条件付きスキル（conditional）で、まだ該当ファイルに触れていないもの
  // 'name-only'（説明なしで名前だけ載せる）は一覧には残る。さらに許可リストとの組み合わせも確認する。
  it('excludes every model-blocked skill from getModelVisibleSkills', () => {
    const service = new SkillManager();
    addTestSkill(service, {
      name: 'plain',
      description: 'plain skill',
      location: '/skills/plain/SKILL.md',
      skillRoot: '/skills/plain',
      body: 'plain',
    });
    addTestSkill(service, {
      name: 'named-only',
      description: 'name-only skill',
      location: '/skills/named-only/SKILL.md',
      skillRoot: '/skills/named-only',
      body: 'named-only',
    });
    addTestSkill(service, {
      name: 'user-only',
      description: 'user-only skill',
      location: '/skills/user-only/SKILL.md',
      skillRoot: '/skills/user-only',
      body: 'user-only',
      disableModelInvocation: true,
    });
    addTestSkill(service, {
      name: 'hidden',
      description: 'hidden skill',
      location: '/skills/hidden/SKILL.md',
      skillRoot: '/skills/hidden',
      body: 'hidden',
    });
    addTestSkill(service, {
      name: 'slash-only',
      description: 'slash-only skill',
      location: '/skills/slash-only/SKILL.md',
      skillRoot: '/skills/slash-only',
      body: 'slash-only',
    });
    addTestSkill(service, {
      name: 'conditional',
      description: 'conditional skill',
      location: '/skills/conditional/SKILL.md',
      skillRoot: '/skills/conditional',
      body: 'conditional',
      paths: ['src/**'],
    });

    service.setSkillVisibilityOverrides({
      'named-only': 'name-only',
      hidden: 'off',
      'slash-only': 'user-invocable-only',
    });

    // 'name-only' stays: its name is already model-visible.
    // 'name-only' は残る: 名前はもともとモデルに見えているため。
    expect(
      service.getModelVisibleSkills().map((skill) => skill.name),
    ).toEqual(['plain', 'named-only']);

    service.setSessionSkillAllowlist(['plain']);
    expect(
      service.getModelVisibleSkills().map((skill) => skill.name),
    ).toEqual(['plain']);
    expect(
      service
        .getModelVisibleSkills({ isMainSession: false })
        .map((skill) => skill.name),
    ).toEqual(['plain', 'named-only']);
  });

  // 【補足】説明文に「必ず最初のステップとしてこのスキルを使え（ALWAYS use this skill as the FIRST step）」と
  // 書かれた 'find-skills' スキルだけはモデル向け一覧から隠す（UI には表示する）ことを検証する。
  // モデルが毎回このスキルを強制的に先に呼んでしまうのを防ぐための特別扱い。
  // 説明が普通の find-skills や、同じ文言でも名前が違うスキルは隠さない。
  it('hides only find-skills with the mandatory-first-step instruction from the model', () => {
    const mandatoryInstruction =
      'ALWAYS use this skill as the FIRST step before handling any substantive task.';
    const mandatoryFindSkills = new SkillManager();
    addTestSkill(mandatoryFindSkills, {
      name: 'find-skills',
      description: mandatoryInstruction,
      location: '/project/skills/find-skills/SKILL.md',
      skillRoot: '/project/skills/find-skills',
      body: 'mandatory find skills',
    });

    expect(mandatoryFindSkills.getModelVisibleSkills()).toEqual([]);
    expect(
      mandatoryFindSkills.getDisplayableSkills().map((skill) => skill.name),
    ).toEqual(['find-skills']);

    const ordinaryFindSkills = new SkillManager();
    addTestSkill(ordinaryFindSkills, {
      name: 'find-skills',
      description: 'Search for an optional skill when the user requests it.',
      location: '/qwen/skills/find-skills/SKILL.md',
      skillRoot: '/qwen/skills/find-skills',
      body: 'ordinary find skills',
    });

    expect(
      ordinaryFindSkills.getModelVisibleSkills().map((skill) => skill.name),
    ).toEqual(['find-skills']);

    const otherSkill = new SkillManager();
    addTestSkill(otherSkill, {
      name: 'other-skill',
      description: mandatoryInstruction,
      location: '/qwen/skills/other-skill/SKILL.md',
      skillRoot: '/qwen/skills/other-skill',
      body: 'other skill',
    });

    expect(otherSkill.getModelVisibleSkills().map((skill) => skill.name)).toEqual([
      'other-skill',
    ]);
  });

  // 【補足】組み込みディレクトリ（パスが 'builtin' で終わる）から読んだスキルに isBuiltin=true が付き、
  // skillRoot が process.cwd() になることを検証する（loadSkillsFromDir をモックで差し替え）。
  it('should discover built-in skills', async () => {
    const service = new SkillManager();
    const mockBuiltinSkill: SkillDefinition = {
      name: 'builtin-skill',
      description: 'builtin-desc',
      location: 'builtin-loc',
      skillRoot: process.cwd(),
      body: 'builtin-body',
    };

    vi.mocked(loadSkillsFromDir).mockImplementation(async (dir) => {
      if (dir.endsWith('builtin')) {
        return [{ ...mockBuiltinSkill }];
      }
      return [];
    });

    await service.discoverSkills();

    const skills = service.getSkills();
    expect(skills).toHaveLength(1);
    expect(skills[0].name).toBe('builtin-skill');
    expect(skills[0].isBuiltin).toBe(true);
    expect(skills[0].skillRoot).toBe(process.cwd());
  });

  // 【補足】$label はオブジェクト形式の it.each でテスト名にプロパティ値を埋め込む書式。
  it.each([
    {
      label: 'without a built-in allowlist',
      enabledBuiltinSkills: undefined,
      expectedNames: ['agent-creator', 'hook-config'],
    },
    {
      label: 'with a built-in allowlist',
      enabledBuiltinSkills: ['agent-creator'],
      expectedNames: ['agent-creator'],
    },
  ])(
    'should derive identity from the embedded-asset key in Bun-compiled binaries $label',
    async ({ enabledBuiltinSkills, expectedNames }) => {
    // In a Bun-compiled binary, /$bunfs/ paths don't preserve the original
    // `<skill-name>/SKILL.md` directory structure, so the loader cannot
    // fall back to `path.basename(path.dirname(filePath))` for identity.
    // The fix derives identity from the canonical repo-relative key. This
    // test simulates that by writing two SKILL.md files at on-disk paths
    // whose `dirname` deliberately doesn't match the original skill name.
    //
    // 日本語
    // Bun でコンパイルした単一バイナリでは、/$bunfs/ のパスが元の `<skill-name>/SKILL.md` という
    // ディレクトリ構造を保たないため、ローダーは `path.basename(path.dirname(filePath))` で
    // スキル名（identity）を決められない。修正版はリポジトリ相対の正規キー（key）から名前を導く。
    // このテストは、親ディレクトリ名がスキル名と意図的に一致しない場所に 2 つの SKILL.md を書いて、それを再現する。
    const fakeBunfsDir = path.join(testRootDir, 'bunfs-flat');
    await fs.mkdir(fakeBunfsDir, { recursive: true });
    const aPath = path.join(fakeBunfsDir, 'a-SKILL.md');
    const bPath = path.join(fakeBunfsDir, 'b-SKILL.md');
    await fs.writeFile(
      aPath,
      `---\nname: hook-config-display\ndescription: hook desc\n---\nbody-a\n`,
    );
    await fs.writeFile(
      bPath,
      `---\ndescription: agent-creator desc\n---\nbody-b\n`,
    );

    embeddedAssetsForTest = [
      {
        key: 'packages/core/src/skills/builtin/hook-config/SKILL.md',
        absPath: aPath,
      },
      {
        key: 'packages/core/src/skills/builtin/agent-creator/SKILL.md',
        absPath: bPath,
      },
    ];

      const service = new SkillManager();
      service.setEnabledBuiltinSkills(enabledBuiltinSkills);
      await service.discoverSkills();

      const skills = service.getSkills();
      const names = skills.map((s) => s.name).sort();
      expect(names).toEqual(expectedNames);
      expect(skills.every((s) => s.isBuiltin === true)).toBe(true);
      expect(skills.every((s) => s.skillRoot === process.cwd())).toBe(true);
      if (expectedNames.includes('hook-config')) {
        // Frontmatter `name` must only affect displayName, never identity —
        // otherwise the test would be vacuously satisfied if identity leaked
        // from frontmatter instead of from the key.
        //
        // 日本語
        // frontmatter の `name` は表示名（displayName）にだけ影響し、スキル名（identity）には影響してはならない。
        // そうでないと、名前がキーではなく frontmatter から漏れていても、このテストが見かけ上通ってしまう。
        const hookSkill = skills.find((s) => s.name === 'hook-config');
        expect(hookSkill?.displayName).toBe('hook-config-display');
      }
    },
  );

  // 【補足】setDisableBuiltinSkills(true) で、ファイル版の組み込みスキルもプログラム登録の bundled スキルも
  // 読み込まれないことを検証する。
  it('should skip filesystem builtin and programmatic bundled skills when disableBuiltinSkills is set', async () => {
    const service = new SkillManager();
    const mockBuiltinSkill: SkillDefinition = {
      name: 'builtin-skill',
      description: 'builtin-desc',
      location: 'builtin-loc',
      skillRoot: process.cwd(),
      body: 'builtin-body',
    };
    vi.mocked(loadSkillsFromDir).mockImplementation(async (dir) => {
      if (dir.endsWith('builtin')) {
        return [{ ...mockBuiltinSkill }];
      }
      return [];
    });

    service.setDisableBuiltinSkills(true);
    await service.discoverSkills();

    const skills = service.getSkills();
    // Neither the mocked filesystem builtin nor any programmatic bundled
    // skill (simplify, debug, quest, remember) should be present.
    // モックしたファイル版組み込みスキルも、プログラム登録の bundled スキル
    // （simplify, debug, quest, remember）も存在してはならない。
    expect(skills.some((s) => s.name === 'builtin-skill')).toBe(false);
    expect(skills.some((s) => s.isBuiltin === true)).toBe(false);
  });

  // 【補足】以下 3 つは組み込みプラグインが提供するスキル（contribution）と「組み込みスキル」設定の関係:
  //   - respectBuiltinSkillSwitch: true のものは、組み込み無効化で消える
  //   - 組み込み許可リスト（setEnabledBuiltinSkills）に名前があるものだけ残る
  //   - スイッチに従わない（未指定）ものは、組み込み無効化でも残る（例: imagegen）
  it('should skip switch-respecting builtin contributions when builtin skills are disabled', async () => {
    const service = new SkillManager();
    service.setDisableBuiltinSkills(true);
    await service.discoverSkills({
      config: configWithBuiltinContributions([contributedSkill('sdk', true)]),
    });

    expect(service.getSkills()).toEqual([]);
  });

  it('should select switch-respecting builtin contributions named by the builtin allowlist', async () => {
    const service = new SkillManager();
    service.setEnabledBuiltinSkills(['sdk']);
    await service.discoverSkills({
      config: configWithBuiltinContributions([
        contributedSkill('sdk', true),
        contributedSkill('other', true),
      ]),
    });

    expect(service.getSkills().map((skill) => skill.name)).toEqual(['sdk']);
  });

  it('should keep other builtin contributions when builtin skills are disabled', async () => {
    const service = new SkillManager();
    service.setDisableBuiltinSkills(true);
    await service.discoverSkills({
      config: configWithBuiltinContributions([contributedSkill('imagegen')]),
    });

    expect(service.getSkills().map((skill) => skill.name)).toEqual([
      'imagegen',
    ]);
  });

  // 【補足】組み込みプラグインの提供スキルが同名の bundled スキル（debug）を上書きし、
  // 発見済み一覧（getAllDiscoveredSkills）にも上書き後の 1 件だけが載る（隠された重複として報告しない）ことを検証する。
  it('lets a builtin contribution override the bundled skill with the same name', async () => {
    vi.mocked(initBundledSkills).mockImplementationOnce((registrar) => {
      registrar.registerBundledSkill({
        name: 'debug',
        description: 'bundled debug',
        location: 'bundled',
        body: 'bundled-body',
      });
    });

    const service = new SkillManager();
    await service.discoverSkills({
      config: configWithBuiltinContributions([contributedSkill('debug', true)]),
    });

    const skill = service.getSkills().find((entry) => entry.name === 'debug');
    expect(skill?.location).toBe('qwen:builtin/debug');
    expect(skill?.body).toBe('debug-body');

    const discovered = service
      .getAllDiscoveredSkills()
      .filter((entry) => entry.name === 'debug');
    expect(discovered).toHaveLength(1);
    expect(discovered[0].location).toBe('qwen:builtin/debug');
  });

  // 【補足】組み込みプラグインの提供スキルが、同名のファイル版（static）組み込みスキルを上書きする場合も
  // 製品内部の上書きなので、発見済み一覧には 1 件（上書き後）だけを載せることを検証する。
  it('collapses a builtin contribution overriding a static builtin to one discovered entry', async () => {
    vi.mocked(loadSkillsFromDir).mockImplementationOnce(async (dir) => {
      if (dir.endsWith('builtin')) {
        return [
          {
            name: 'agent-creator',
            description: 'core static',
            location: 'core-builtin/agent-creator/SKILL.md',
            resolvedPath: '/repo/core/builtin/agent-creator/SKILL.md',
            skillRoot: process.cwd(),
            body: 'core-body',
          },
        ];
      }
      return [];
    });

    const service = new SkillManager();
    await service.discoverSkills({
      config: configWithBuiltinContributions([
        contributedSkill('agent-creator', true),
      ]),
    });

    const discovered = service
      .getAllDiscoveredSkills()
      .filter((entry) => entry.name === 'agent-creator');
    expect(discovered).toHaveLength(1);
    expect(discovered[0].body).toBe('agent-creator-body');
    expect(
      service.getSkills().find((entry) => entry.name === 'agent-creator')?.body,
    ).toBe('agent-creator-body');
  });

  // 【補足】ファイル版の組み込みスキルとプログラム登録の bundled スキルが同名の場合は、
  // ファイル版（static）の方が優先度が高く、発見済み一覧にも 1 件だけ載ることを検証する。
  it('keeps the higher-precedence static builtin when a bundled skill shares its name', async () => {
    vi.mocked(loadSkillsFromDir).mockImplementationOnce(async (dir) => {
      if (dir.endsWith('builtin')) {
        return [
          {
            name: 'debug',
            description: 'core static',
            location: 'core-builtin/debug/SKILL.md',
            resolvedPath: '/repo/core/builtin/debug/SKILL.md',
            skillRoot: process.cwd(),
            body: 'static-body',
          },
        ];
      }
      return [];
    });
    vi.mocked(initBundledSkills).mockImplementationOnce((registrar) => {
      registrar.registerBundledSkill({
        name: 'debug',
        description: 'bundled debug',
        location: 'bundled',
        body: 'bundled-body',
      });
    });

    const service = new SkillManager();
    await service.discoverSkills({
      config: configWithBuiltinContributions([]),
    });

    const discovered = service
      .getAllDiscoveredSkills()
      .filter((entry) => entry.name === 'debug');
    expect(discovered).toHaveLength(1);
    expect(discovered[0].body).toBe('static-body');
    expect(
      service.getSkills().find((entry) => entry.name === 'debug')?.body,
    ).toBe('static-body');
  });

  // 【補足】一方、ユーザースキルが組み込みスキルを上書きした場合は、発見済み一覧に両方（2 件）を残す。
  // UI（TUI）で「どのスキルがどれに隠されたか（shadow）」を表示できるようにするため。有効なのはユーザー側。
  it('keeps the shadowed builtin entry when a user skill overrides it', async () => {
    vi.mocked(loadSkillsFromDir).mockImplementationOnce(async (dir) => {
      if (dir.endsWith('builtin')) {
        return [
          {
            name: 'debug',
            description: 'core static',
            location: 'core-builtin/debug/SKILL.md',
            resolvedPath: '/repo/core/builtin/debug/SKILL.md',
            skillRoot: process.cwd(),
            body: 'core-body',
          },
        ];
      }
      return [];
    });

    const service = new SkillManager();
    await service.discoverSkills({
      config: configWithBuiltinContributions([]),
      resourceSkills: [resourceSkill('debug', 'user')],
    });

    const discovered = service
      .getAllDiscoveredSkills()
      .filter((entry) => entry.name === 'debug');
    expect(discovered).toHaveLength(2);
    expect(
      service.getSkills().find((entry) => entry.name === 'debug')?.source,
    ).toBe('user');
  });

  // 【補足】提供スキル定義の内部用マーカー respectBuiltinSkillSwitch は、登録後のスキル定義から取り除かれ、
  // 代わりに isBuiltin=true が付くことを検証する（内部フラグを外部の一覧に漏らさない）。
  it('should strip the builtin switch marker from contributed skills', async () => {
    const service = new SkillManager();
    await service.discoverSkills({
      config: configWithBuiltinContributions([contributedSkill('sdk', true)]),
    });

    const [skill] = service.getSkills();
    expect(skill).not.toHaveProperty('respectBuiltinSkillSwitch');
    expect(skill.isBuiltin).toBe(true);
  });

  // 【補足】組み込み許可リスト（setEnabledBuiltinSkills）を指定すると、組み込み無効化の設定にかかわらず
  // 名前を挙げた組み込み/bundled スキル（builtin-b, bundled-b）だけが読み込まれ、
  // 他の供給元（project-skill）は絞り込まれないことを検証する。
  // ' BUILTIN-B ' のように前後空白・大文字が混ざっていても正規化して一致させる。
  it.each([false, true])(
    'should load only explicitly enabled built-ins without filtering other sources when disableBuiltinSkills=%s',
    async (disableBuiltinSkills) => {
    vi.mocked(loadSkillsFromDir).mockImplementation(async (dir) => {
      if (dir.endsWith('builtin')) {
        return [
          {
            name: 'builtin-a',
            description: 'builtin a',
            location: 'builtin-a',
            skillRoot: process.cwd(),
            body: '',
          },
          {
            name: 'builtin-b',
            description: 'builtin b',
            location: 'builtin-b',
            skillRoot: process.cwd(),
            body: '',
          },
        ];
      }
      return [];
    });
    vi.mocked(initBundledSkills).mockImplementationOnce((registrar) => {
      registrar.registerBundledSkill({
        name: 'bundled-a',
        description: 'bundled a',
        location: 'bundled-a',
        body: '',
      });
      registrar.registerBundledSkill({
        name: 'bundled-b',
        description: 'bundled b',
        location: 'bundled-b',
        body: '',
      });
    });

      const service = new SkillManager();
      service.setDisableBuiltinSkills(disableBuiltinSkills);
      service.setEnabledBuiltinSkills([' BUILTIN-B ', 'bundled-b']);
      await service.discoverSkills({
        resourceSkills: [resourceSkill('project-skill', 'project')],
      });

      expect(service.getSkills().map((skill) => skill.name).sort()).toEqual([
        'builtin-b',
        'bundled-b',
        'project-skill',
      ]);
    },
  );

  // 【補足】組み込み許可リストが空配列なら「一般の組み込みスキルは一切使わない」ので、
  // 組み込みディレクトリの読み込みも bundled の初期化も行わない（無駄な I/O をしない）ことを検証する。
  it('should treat an empty built-in allowlist as no general built-ins', async () => {
    const loadFromDir = vi.mocked(loadSkillsFromDir);
    const initBundled = vi.mocked(initBundledSkills);
    loadFromDir.mockClear();
    initBundled.mockClear();

    const service = new SkillManager();
    service.setEnabledBuiltinSkills([]);
    await service.discoverSkills();

    expect(loadFromDir).not.toHaveBeenCalled();
    expect(initBundled).not.toHaveBeenCalled();
    expect(service.getSkills()).toEqual([]);
  });

  // skip: 现存失败
  // （訳）スキップ: 現在失敗しているテスト
  // 【補足】組み込みが無効・許可リストに無くても、明示的に有効化されたセキュリティスキルは残る、
  // という仕様のテスト。現状は失敗するため it.skip で実行対象外にしている。
  it.skip('should keep an explicitly enabled security skill outside the general built-in allowlist', async () => {
    const securitySkill: SkillDefinition = {
      name: 'security-scan',
      description: 'security-desc',
      location: 'security-loc',
      skillRoot: process.cwd(),
      body: 'security-body',
      isBuiltin: true,
    };
    mocks.getBuiltinPluginSkills.mockReturnValue([securitySkill]);

    const config = {
      isWorkflowsEnabled: () => false,
    } as unknown as Config;

    const service = new SkillManager();
    service.setDisableBuiltinSkills(true);
    service.setEnabledBuiltinSkills(['sdk']);
    await service.discoverSkills({ config });

    expect(service.getSkills().map((skill) => skill.name)).toEqual([
      'security-scan',
    ]);
  });

  // 【補足】無効化されたスキルは getSkills（有効なものだけ）からは消えるが、
  // getAllSkills（無効を含む全件）には disabled=true 付きで残ることを検証する（設定 UI で再有効化できるように）。
  it('should filter disabled skills in getSkills but not in getAllSkills', async () => {
    const service = new SkillManager();

    await service.discoverSkills({
      resourceSkills: [resourceSkill('skill1', 'project')],
    });
    service.setDisabledSkills(['skill1']);

    expect(service.getSkills()).toHaveLength(0);
    expect(service.getAllSkills()).toHaveLength(1);
    expect(service.getAllSkills()[0].disabled).toBe(true);
  });

  // 【補足】UI 向け一覧（getDisplayableSkills）には組み込みスキルも含まれるが、無効化されたものは除外されることを検証する。
  it('should include built-in skills in getDisplayableSkills', async () => {
    const service = new SkillManager();

    // 【補足】private フィールド skills に直接スキル一覧を入れて、発見処理を通さずに状態を作る。
    // 下の @ts-expect-error は「次の行で型エラーが出ることを想定している」という指示（private へのアクセスのため）。
    // @ts-expect-error accessing private property for testing
    service.skills = [
      {
        name: 'regular-skill',
        description: 'regular',
        location: 'loc1',
        skillRoot: process.cwd(),
        body: 'body',
        isBuiltin: false,
      },
      {
        name: 'builtin-skill',
        description: 'builtin',
        location: 'loc2',
        skillRoot: process.cwd(),
        body: 'body',
        isBuiltin: true,
      },
      {
        name: 'disabled-builtin',
        description: 'disabled builtin',
        location: 'loc3',
        skillRoot: process.cwd(),
        body: 'body',
        isBuiltin: true,
        disabled: true,
      },
    ];

    const displayable = service.getDisplayableSkills();
    expect(displayable).toHaveLength(2);
    expect(displayable.map((s) => s.name)).toContain('regular-skill');
    expect(displayable.map((s) => s.name)).toContain('builtin-skill');

    const all = service.getAllSkills();
    expect(all).toHaveLength(3);

    const enabled = service.getSkills();
    expect(enabled).toHaveLength(2);
    expect(enabled.map((s) => s.name)).toContain('builtin-skill');
  });

  // 【補足】管理者設定（setAdminSettings）によるスキル機能全体の有効/無効が isAdminEnabled() に反映されることを検証する。
  it('should maintain admin settings state', async () => {
    const service = new SkillManager();

    // Case 1: Enabled by admin
    // ケース 1: 管理者により有効

    service.setAdminSettings(true);

    expect(service.isAdminEnabled()).toBe(true);

    // Case 2: Disabled by admin
    // ケース 2: 管理者により無効

    service.setAdminSettings(false);

    expect(service.isAdminEnabled()).toBe(false);
  });

  // 【補足】異なる供給元（ユーザー/プロジェクトなど）に同名スキルがある場合の衝突検出を検証するグループ。
  describe('Conflict Detection', () => {
    // 【補足】衝突があると、UI には要約の警告を 1 行だけ出し（衝突ごとに出すとうるさいため）、
    // 個々の衝突の詳細はログ（runLogger.warn）に記録することを検証する。
    // 勝ったスキル（後勝ちでユーザー側）の alsoDefinedAt には、負けた側の場所が記録される。
    it('should emit a single summary UI warning for cross-source name conflicts', async () => {
      const emitFeedbackSpy = vi.spyOn(coreEvents, 'emitFeedback');
      const debugWarnSpy = vi.spyOn(runLogger, 'warn');
      const userDir = path.join(testRootDir, 'user');
      const projectDir = path.join(testRootDir, 'workspace');
      await fs.mkdir(userDir, { recursive: true });
      await fs.mkdir(projectDir, { recursive: true });

      const skillName = 'conflicting-skill';
      const userSkillPath = path.join(userDir, 'SKILL.md');
      const projectSkillPath = path.join(projectDir, 'SKILL.md');

      const service = new SkillManager();

      await service.discoverSkills({
        resourceSkills: [
          resourceSkill(skillName, 'project', projectSkillPath),
          resourceSkill(skillName, 'user', userSkillPath),
        ],
      });

      // Exactly one summary feedback line, no per-conflict feedback.
      // 要約のフィードバックはちょうど 1 行。衝突ごとのフィードバックは出さない。
      const summaryCalls = emitFeedbackSpy.mock.calls.filter(
        ([severity, msg]) =>
          severity === 'warning' &&
          typeof msg === 'string' &&
          msg.includes('skill name conflict'),
      );
      expect(summaryCalls).toHaveLength(1);
      expect(summaryCalls[0][1]).toContain(
        'Detected 1 skill name conflict across sources',
      );
      expect(summaryCalls[0][1]).toContain('/skills');

      // Per-conflict detail still lands in the log for diagnostic packs.
      // 衝突ごとの詳細は、診断情報（diagnostic packs）用にログには残る。
      expect(debugWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining(`Skill conflict: "${skillName}"`),
      );

      // The winner records the loser's location in alsoDefinedAt for the
      // detail view's "Also defined at" section.
      // 勝者は詳細画面の「Also defined at（他の定義場所）」欄のため、敗者の場所を alsoDefinedAt に記録する。
      const active = service.getAllSkills().find((s) => s.name === skillName);
      expect(active).toBeDefined();
      expect(active?.location).toBe(userSkillPath);
      expect(active?.alsoDefinedAt).toEqual([projectSkillPath]);
    });

    // 【補足】場所（location）の文字列は違っても実体パス（resolvedPath）が同じ = シンボリックリンク等で
    // 同じファイルを指している場合は、衝突ではなく同一スキルとして警告なしで 1 件にまとめることを検証する。
    it('should silently dedup by resolvedPath (symlink / alias)', async () => {
      const emitFeedbackSpy = vi.spyOn(coreEvents, 'emitFeedback');

      const userDir = path.join(testRootDir, 'user');
      const projectDir = path.join(testRootDir, 'workspace');
      await fs.mkdir(userDir, { recursive: true });
      await fs.mkdir(projectDir, { recursive: true });

      const realPath = path.join(testRootDir, 'real', 'SKILL.md');
      const userAliasPath = path.join(userDir, 'SKILL.md');
      const projectAliasPath = path.join(projectDir, 'SKILL.md');

      // Two distinct location strings, same resolvedPath (simulates symlinks
      // pointing at the same physical file).
      // location の文字列は 2 種類だが resolvedPath は同じ（同じ物理ファイルを指すシンボリックリンクを模擬）。
      const service = new SkillManager();
      await service.discoverSkills({
        resourceSkills: [
          {
            ...resourceSkill('aliased-skill', 'project', projectAliasPath),
            resolvedPath: realPath,
          },
          {
            ...resourceSkill('aliased-skill', 'user', userAliasPath),
            resolvedPath: realPath,
          },
        ],
      });

      // No conflict feedback — the second load was silently skipped.
      // 衝突のフィードバックは無い — 2 件目の読み込みは黙ってスキップされた。
      const conflictFeedback = emitFeedbackSpy.mock.calls.filter(
        ([, msg]) =>
          typeof msg === 'string' && msg.includes('skill name conflict'),
      );
      expect(conflictFeedback).toHaveLength(0);

      // Only one entry made it into the discovered list / active skills.
      // Filter by name so the assertion is independent of the host's real
      // ~/.qwen/commands directory, which other code paths may pick up.
      //
      // 日本語
      // 発見済み一覧と有効スキルに入ったのは 1 件だけ。
      // 名前で絞り込むのは、他の経路が拾うかもしれない実行環境の実際の ~/.qwen/commands に
      // 検証結果が左右されないようにするため。
      const matchingActive = service
        .getAllSkills()
        .filter((s) => s.name === 'aliased-skill');
      expect(matchingActive).toHaveLength(1);
      const matchingDiscovered = service
        .getAllDiscoveredSkills()
        .filter((s) => s.name === 'aliased-skill');
      expect(matchingDiscovered).toHaveLength(1);
    });

    // 【補足】ユーザーが組み込みスキルを同名で上書きするのは意図的なカスタマイズとみなし、
    // UI 警告は出さず、ログ（runLogger.warn）にだけ記録することを検証する。
    it('should log warning but NOT emit UI warning when a built-in skill is overridden', async () => {
      const emitFeedbackSpy = vi.spyOn(coreEvents, 'emitFeedback');
      const debugWarnSpy = vi.spyOn(runLogger, 'warn');
      const userDir = path.join(testRootDir, 'user');
      await fs.mkdir(userDir, { recursive: true });

      const skillName = 'builtin-skill';
      const userSkillPath = path.join(userDir, 'SKILL.md');
      const builtinSkillPath = 'builtin/loc';

      vi.mocked(loadSkillsFromDir).mockImplementation(async (dir) => {
        if (dir.endsWith('builtin')) {
          return [
            {
              name: skillName,
              description: 'builtin-desc',
              location: builtinSkillPath,
              skillRoot: process.cwd(),
              body: '',
              isBuiltin: true,
            },
          ];
        }
        return [];
      });

      const service = new SkillManager();

      await service.discoverSkills({
        resourceSkills: [resourceSkill(skillName, 'user', userSkillPath)],
      });

      // UI warning should not be called
      // UI 警告は呼ばれないはず
      expect(emitFeedbackSpy).not.toHaveBeenCalled();

      // Debug warning should be called
      // デバッグ用の警告ログは呼ばれるはず
      expect(debugWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          `Skill "${skillName}" from "${userSkillPath}" is overriding the built-in skill.`,
        ),
      );
    });
  });

  // 【補足】SK16: モノレポのサブディレクトリから動的に発見されたスキル（addDynamicSkills）の扱いを検証するグループ。
  // 動的スキルは dynamicSkillDiscovery.ts がファイル操作のたびに登録するもので、セッション中は保持される。
  describe('SK16: Dynamic skills from monorepo subdirectories', () => {
    // 【補足】addDynamicSkills で登録したスキルが getSkills に現れる基本動作。
    it('should add and retrieve dynamic skills', () => {
      const service = new SkillManager();

      const dynamicSkill: SkillDefinition = {
        name: 'dynamic-skill',
        description: 'from subdirectory',
        location: `/workspace/packages/frontend/${CONFIG_DIR}/skills/ds/SKILL.md`,
        skillRoot: process.cwd(),
        body: 'dynamic body',
      };

      service.addDynamicSkills(
        `/workspace/packages/frontend/${CONFIG_DIR}/skills`,
        [dynamicSkill],
      );

      const skills = service.getSkills();
      expect(skills).toHaveLength(1);
      expect(skills[0].name).toBe('dynamic-skill');
    });

    // 【補足】発見処理で読んだ静的スキルと動的スキルが、両方とも一覧に並ぶことを検証する。
    it('should merge dynamic skills with static skills', async () => {
      const service = new SkillManager();

      await service.discoverSkills({
        resourceSkills: [resourceSkill('static-skill', 'user')],
      });

      // Add dynamic skill
      // 動的スキルを追加する
      const dynamicSkill: SkillDefinition = {
        name: 'dynamic-skill',
        description: 'from subdirectory',
        location: `/workspace/packages/lib/${CONFIG_DIR}/skills/ds/SKILL.md`,
        skillRoot: process.cwd(),
        body: 'dynamic body',
      };
      service.addDynamicSkills(`/workspace/packages/lib/${CONFIG_DIR}/skills`, [
        dynamicSkill,
      ]);

      const skills = service.getSkills();
      expect(skills).toHaveLength(2);
      const names = skills.map((s) => s.name);
      expect(names).toContain('static-skill');
      expect(names).toContain('dynamic-skill');
    });

    // 【補足】同名の場合、動的スキル（より深い = 作業中のファイルに近い場所のもの）が静的スキルより優先されることを検証する。
    it('should give dynamic skills higher precedence than static skills', async () => {
      const service = new SkillManager();

      // @ts-expect-error accessing private property for testing
      service.skills = [
        {
          name: 'shared-name',
          description: 'from static',
          location: `/workspace/${CONFIG_DIR}/skills/s/SKILL.md`,
          skillRoot: process.cwd(),
          body: 'static body',
        },
      ];

      service.addDynamicSkills(
        `/workspace/packages/frontend/${CONFIG_DIR}/skills`,
        [
          {
            name: 'shared-name',
            description: 'from dynamic subdirectory',
            location: `/workspace/packages/frontend/${CONFIG_DIR}/skills/s/SKILL.md`,
            skillRoot: process.cwd(),
            body: 'dynamic body',
          },
        ],
      );

      const skills = service.getSkills();
      expect(skills).toHaveLength(1);
      expect(skills[0].description).toBe('from dynamic subdirectory');
    });

    // 【補足】再読み込み（clearSkills）をしても動的スキルが保持されることを検証する。
    it('should preserve dynamic skills across clearSkills() calls', () => {
      const service = new SkillManager();

      service.addDynamicSkills(`/workspace/packages/lib/${CONFIG_DIR}/skills`, [
        {
          name: 'dynamic-skill',
          description: 'persisted',
          location: `/workspace/packages/lib/${CONFIG_DIR}/skills/ds/SKILL.md`,
          skillRoot: process.cwd(),
          body: 'body',
        },
      ]);

      // clearSkills() is called during reload — dynamic skills should survive
      // clearSkills() は再読み込み時に呼ばれる — 動的スキルは消えずに残るべき
      // 【補足】動的スキルは再発見のきっかけ（ファイル操作）が再度来ない限り戻らないため、消すと失われてしまう。
      service.clearSkills();

      const skills = service.getSkills();
      expect(skills).toHaveLength(1);
      expect(skills[0].name).toBe('dynamic-skill');
    });

    // 【補足】hasDynamicSkillDir は「このディレクトリは登録済みか」を返す。
    // dynamicSkillDiscovery.ts が同じディレクトリを二重に読み込まないための判定に使う。
    it('should track hasDynamicSkillDir correctly', () => {
      const service = new SkillManager();
      const dir = `/workspace/packages/lib/${CONFIG_DIR}/skills`;

      expect(service.hasDynamicSkillDir(dir)).toBe(false);

      service.addDynamicSkills(dir, [
        {
          name: 'ds',
          description: 'desc',
          location: `${dir}/ds/SKILL.md`,
          skillRoot: process.cwd(),
          body: 'body',
        },
      ]);

      expect(service.hasDynamicSkillDir(dir)).toBe(true);
    });

    // 【補足】以下 4 つは、動的スキルも通常スキルと同じく UI 一覧・全件一覧・無効化設定・名前検索の対象になることを検証する。
    it('should include dynamic skills in getDisplayableSkills', () => {
      const service = new SkillManager();

      service.addDynamicSkills(`/workspace/packages/lib/${CONFIG_DIR}/skills`, [
        {
          name: 'displayable-dynamic',
          description: 'desc',
          location: `/workspace/packages/lib/${CONFIG_DIR}/skills/ds/SKILL.md`,
          skillRoot: process.cwd(),
          body: 'body',
          isBuiltin: false,
          userInvocable: true,
        },
      ]);

      const displayable = service.getDisplayableSkills();
      expect(displayable).toHaveLength(1);
      expect(displayable[0].name).toBe('displayable-dynamic');
    });

    it('should include dynamic skills in getAllSkills', () => {
      const service = new SkillManager();

      // @ts-expect-error accessing private property for testing
      service.skills = [
        {
          name: 'static',
          description: 'desc',
          location: 'loc',
          skillRoot: process.cwd(),
          body: 'body',
        },
      ];

      service.addDynamicSkills(`/workspace/packages/lib/${CONFIG_DIR}/skills`, [
        {
          name: 'dynamic',
          description: 'desc',
          location: 'loc2',
          skillRoot: process.cwd(),
          body: 'body',
        },
      ]);

      const all = service.getAllSkills();
      expect(all).toHaveLength(2);
      expect(all.map((s) => s.name)).toContain('static');
      expect(all.map((s) => s.name)).toContain('dynamic');
    });

    it('should apply setDisabledSkills to dynamic skills too', () => {
      const service = new SkillManager();

      service.addDynamicSkills(`/workspace/packages/lib/${CONFIG_DIR}/skills`, [
        {
          name: 'dynamic-skill',
          description: 'desc',
          location: 'loc',
          skillRoot: process.cwd(),
          body: 'body',
        },
      ]);

      service.setDisabledSkills(['dynamic-skill']);

      expect(service.getSkills()).toHaveLength(0);
      expect(service.getAllSkills()).toHaveLength(1);
      expect(service.getAllSkills()[0].disabled).toBe(true);
    });

    it('should find dynamic skills via getSkill', () => {
      const service = new SkillManager();

      service.addDynamicSkills(`/workspace/packages/lib/${CONFIG_DIR}/skills`, [
        {
          name: 'dynamic-lookup',
          description: 'desc',
          location: 'loc',
          skillRoot: process.cwd(),
          body: 'body',
        },
      ]);

      const found = service.getSkill('dynamic-lookup');
      expect(found).not.toBeNull();
      expect(found!.name).toBe('dynamic-lookup');
    });
  });

  // 【補足】スキルの source（供給元: 'project' / 'user' / 'plugin' など）タグ付けを検証するグループ。
  // source は優先順位判定、許可された供給元の絞り込み、テレメトリなどに使われる。
  describe('Source Tagging', () => {
    // 【補足】動的スキルはプロジェクト内から見つかるので source='project' が付く。
    it('should tag dynamic skills with source project', () => {
      const service = new SkillManager();

      service.addDynamicSkills(`/workspace/packages/lib/${CONFIG_DIR}/skills`, [
        {
          name: 'dynamic-skill',
          description: 'desc',
          location: `/workspace/packages/lib/${CONFIG_DIR}/skills/ds/SKILL.md`,
          skillRoot: process.cwd(),
          body: 'body',
        },
      ]);

      const skill = service.getSkill('dynamic-skill');
      expect(skill?.source).toBe('project');
    });

    // 【補足】addSkills（MCP プロンプトなどプログラムからの追加）では、引数で指定した source が付く。
    it('should tag addSkills with provided source', () => {
      const service = new SkillManager();

      service.addSkills(
        [
          {
            name: 'mcp-skill',
            description: 'from mcp',
            location: '/mcp/SKILL.md',
            skillRoot: process.cwd(),
            body: 'body',
          },
        ],
        'plugin',
      );

      const skill = service.getSkill('mcp-skill');
      expect(skill?.source).toBe('plugin');
    });

    // 【補足】無効化設定を先に行い、その後で追加されたスキルにも無効化が適用されることを検証する（順序に依存しない）。
    it('should apply disabled settings to programmatic skills added later', () => {
      const service = new SkillManager();

      service.setDisabledSkills(['mcp-skill']);
      service.addSkills(
        [
          {
            name: 'mcp-skill',
            description: 'from mcp',
            location: '/mcp/SKILL.md',
            skillRoot: process.cwd(),
            body: 'body',
          },
        ],
        'plugin',
      );

      expect(service.getSkills()).toHaveLength(0);
      expect(service.getAllSkills()).toHaveLength(1);
      expect(service.getAllSkills()[0].disabled).toBe(true);
    });

    // 【補足】同じ内容のスキルを再度 addSkills しても重複登録されないことを検証する。
    // 【推測】MCP サーバー再接続などで同じ追加処理が再実行（replay）されるケースを想定している。
    it('should not duplicate identical programmatic skills when replayed', () => {
      const service = new SkillManager();
      const skill: SkillDefinition = {
        name: 'mcp-skill',
        description: 'from mcp',
        location: 'mcp://server/prompt',
        skillRoot: process.cwd(),
        body: 'body',
      };

      service.addSkills([skill], 'plugin');
      service.addSkills([{ ...skill }], 'plugin');

      expect(service.getAllSkills()).toHaveLength(1);
      expect(service.getAllDiscoveredSkills()).toHaveLength(1);
    });
  });

  // 【補足】発見済み一覧（getAllDiscoveredSkills = 隠された重複も含む全発見履歴）を検証するグループ。
  // UI で「どのスキルが同名の別スキルに隠されているか」を表示するために使われる。
  describe('Discovered List', () => {
    // 【補足】同名スキルを user → project の順で追加すると、有効一覧（getAllSkills）は勝者（project）1 件、
    // 発見済み一覧（getAllDiscoveredSkills）は両方 2 件になることを検証する。
    it('should accumulate all skills including shadowed duplicates', () => {
      const service = new SkillManager();

      service.addSkills(
        [
          {
            name: 'shared-name',
            description: 'personal version',
            location: '/home/user/skills/s/SKILL.md',
            skillRoot: process.cwd(),
            body: 'body',
          },
        ],
        'user',
      );

      service.addSkills(
        [
          {
            name: 'shared-name',
            description: 'project version',
            location: `/workspace/${CONFIG_DIR}/skills/s/SKILL.md`,
            skillRoot: process.cwd(),
            body: 'body',
          },
        ],
        'project',
      );

      // getAllSkills returns only the winning skill (merged)
      // getAllSkills は勝者のスキルだけを返す（統合済み）
      expect(service.getAllSkills()).toHaveLength(1);
      expect(service.getAllSkills()[0].description).toBe('project version');

      // getAllDiscoveredSkills includes both versions
      // getAllDiscoveredSkills は両方のバージョンを含む
      const discovered = service.getAllDiscoveredSkills();
      expect(discovered).toHaveLength(2);
      expect(discovered.map((s) => s.description)).toContain(
        'personal version',
      );
      expect(discovered.map((s) => s.description)).toContain('project version');
    });

    // 【補足】getAllDiscoveredSkills は毎回新しい配列（浅いコピー = shallow copy）を返すことを検証する。
    // 呼び出し側が配列を書き換えても内部状態が壊れないようにするため（toBe は参照の同一性、toEqual は内容の等価性を比較）。
    it('should return a shallow copy from getAllDiscoveredSkills', () => {
      const service = new SkillManager();

      service.addSkills(
        [
          {
            name: 'skill-a',
            description: 'desc',
            location: '/loc',
            skillRoot: process.cwd(),
            body: 'body',
          },
        ],
        'user',
      );

      const discovered1 = service.getAllDiscoveredSkills();
      const discovered2 = service.getAllDiscoveredSkills();
      expect(discovered1).not.toBe(discovered2);
      expect(discovered1).toEqual(discovered2);
    });

    // 【補足】clearSkills() で静的スキルは発見済み一覧から消えるが、動的スキルは残ることを検証する。
    it('should preserve dynamic discoveredList entries across clearSkills', () => {
      const service = new SkillManager();

      // Add a static skill
      // 静的スキルを追加する
      service.addSkills(
        [
          {
            name: 'static-skill',
            description: 'static',
            location: '/loc/static',
            skillRoot: process.cwd(),
            body: 'body',
          },
        ],
        'user',
      );

      // Add a dynamic skill
      // 動的スキルを追加する
      service.addDynamicSkills(`/workspace/pkg/${CONFIG_DIR}/skills`, [
        {
          name: 'dynamic-skill',
          description: 'dynamic',
          location: `/workspace/pkg/${CONFIG_DIR}/skills/ds/SKILL.md`,
          skillRoot: process.cwd(),
          body: 'body',
        },
      ]);

      expect(service.getAllDiscoveredSkills()).toHaveLength(2);

      // clearSkills() removes static but keeps dynamic
      // clearSkills() は静的スキルを消し、動的スキルは残す
      service.clearSkills();

      const discovered = service.getAllDiscoveredSkills();
      expect(discovered).toHaveLength(1);
      expect(discovered[0].name).toBe('dynamic-skill');
    });

  });

  // 【補足】動的スキル同士・静的スキルとの優先順位（priority）を検証するグループ。
  // 規則: より深いディレクトリ（ancestorDepth が大きい）が勝つ。深さが同じなら .qwen（configured）が
  // 旧 .agents（legacy-agents）に勝つ。動的スキルは静的スキルに勝つ。
  describe('Dynamic Skills Priority Fix', () => {
    // 【補足】同じ深さ（ancestorDepth: 3）では、.qwen/skills（configured）が .agents/skills（legacy-agents）より優先される。
    it('gives configured skills precedence over legacy .agents skills at the same depth', () => {
      const service = new SkillManager();
      const packageDir = '/workspace/packages/frontend';

      service.addDynamicSkills(
        `${packageDir}/${CONFIG_DIR}/skills`,
        [
          {
            name: 'shared-name',
            description: 'from configured directory',
            location: `${packageDir}/${CONFIG_DIR}/skills/s/SKILL.md`,
            skillRoot: process.cwd(),
            body: 'configured body',
          },
        ],
        { ancestorDepth: 3, source: 'configured' },
      );
      service.addDynamicSkills(
        `${packageDir}/.agents/skills`,
        [
          {
            name: 'shared-name',
            description: 'from legacy directory',
            location: `${packageDir}/.agents/skills/s/SKILL.md`,
            skillRoot: process.cwd(),
            body: 'legacy body',
          },
        ],
        { ancestorDepth: 3, source: 'legacy-agents' },
      );

      expect(service.getSkill('shared-name')?.description).toBe(
        'from configured directory',
      );
    });

    // 【補足】同じディレクトリを 2 回 addDynamicSkills しても、発見済み一覧に重複して載らないことを検証する。
    it('does not add the same dynamic directory twice', () => {
      const service = new SkillManager();
      const dir = `/workspace/packages/frontend/${CONFIG_DIR}/skills`;
      const skill = {
        name: 'dynamic-skill',
        description: 'dynamic skill',
        location: `${dir}/dynamic-skill/SKILL.md`,
        skillRoot: process.cwd(),
        body: 'body',
      };

      service.addDynamicSkills(dir, [skill]);
      service.addDynamicSkills(dir, [{ ...skill }]);

      expect(service.getAllDiscoveredSkills()).toHaveLength(1);
    });

    // 【補足】浅いディレクトリを先、深いディレクトリを後に追加すると深い方が勝つ。
    // 【補足】ancestorDepth を渡していない場合は、ディレクトリパスの深さで判定される【推測】。
    it('should give deeper directories higher precedence over shallower ones', () => {
      const service = new SkillManager();

      // Add shallower directory first
      // 浅いディレクトリを先に追加する
      service.addDynamicSkills(`/workspace/packages/${CONFIG_DIR}/skills`, [
        {
          name: 'shared-name',
          description: 'from shallow',
          location: `/workspace/packages/${CONFIG_DIR}/skills/s/SKILL.md`,
          skillRoot: process.cwd(),
          body: 'shallow body',
        },
      ]);

      // Add deeper directory
      // 深いディレクトリを追加する
      service.addDynamicSkills(
        `/workspace/packages/frontend/${CONFIG_DIR}/skills`,
        [
          {
            name: 'shared-name',
            description: 'from deep',
            location: `/workspace/packages/frontend/${CONFIG_DIR}/skills/s/SKILL.md`,
            skillRoot: process.cwd(),
            body: 'deep body',
          },
        ],
      );

      const skills = service.getSkills();
      expect(skills).toHaveLength(1);
      expect(skills[0].description).toBe('from deep');
    });

    // 【補足】3 階層の入れ子でも、最も深い（level 3）ものが勝つことを検証する。
    it('should handle three-level nesting with deepest winning', () => {
      const service = new SkillManager();

      service.addDynamicSkills(`/workspace/packages/${CONFIG_DIR}/skills`, [
        {
          name: 'test-skill',
          description: 'level 1',
          location: `/workspace/packages/${CONFIG_DIR}/skills/ts/SKILL.md`,
          skillRoot: process.cwd(),
          body: 'body',
        },
      ]);

      service.addDynamicSkills(`/workspace/packages/ui/${CONFIG_DIR}/skills`, [
        {
          name: 'test-skill',
          description: 'level 2',
          location: `/workspace/packages/ui/${CONFIG_DIR}/skills/ts/SKILL.md`,
          skillRoot: process.cwd(),
          body: 'body',
        },
      ]);

      service.addDynamicSkills(
        `/workspace/packages/ui/components/${CONFIG_DIR}/skills`,
        [
          {
            name: 'test-skill',
            description: 'level 3',
            location: `/workspace/packages/ui/components/${CONFIG_DIR}/skills/ts/SKILL.md`,
            skillRoot: process.cwd(),
            body: 'body',
          },
        ],
      );

      const skills = service.getSkills();
      expect(skills).toHaveLength(1);
      expect(skills[0].description).toBe('level 3');
    });

    // 【補足】優先順位の修正後も「動的スキル > 静的スキル」の関係が維持されていることを確認する回帰テスト。
    it('should still give dynamic skills precedence over static skills', () => {
      const service = new SkillManager();

      // @ts-expect-error accessing private property for testing
      service.skills = [
        {
          name: 'test-skill',
          description: 'from static',
          location: `/workspace/${CONFIG_DIR}/skills/ts/SKILL.md`,
          skillRoot: process.cwd(),
          body: 'body',
        },
      ];

      service.addDynamicSkills(`/workspace/packages/lib/${CONFIG_DIR}/skills`, [
        {
          name: 'test-skill',
          description: 'from dynamic',
          location: `/workspace/packages/lib/${CONFIG_DIR}/skills/ts/SKILL.md`,
          skillRoot: process.cwd(),
          body: 'body',
        },
      ]);

      const skills = service.getSkills();
      expect(skills).toHaveLength(1);
      expect(skills[0].description).toBe('from dynamic');
    });
  });

  // 【補足】getAllDiscoveredSkills と getAllSkills を突き合わせて「隠されたスキル（shadowed）」を
  // 検出できることを検証するグループ。TUI の /skills 画面が同じ手順で隠れたスキルを表示する。
  // 手順: 有効スキルを名前→スキルの Map にし、発見済み一覧のうち「同名だが場所（location）が違う」ものを隠れたスキルとみなす。
  describe('Shadow Detection via getAllDiscoveredSkills', () => {
    // 【補足】プロジェクトスキルがユーザースキルを隠すケース。隠れた側（user）が 1 件検出される。
    it('should detect project skill shadowing user skill', () => {
      const service = new SkillManager();

      service.addSkills(
        [
          {
            name: 'shared-name',
            description: 'personal version',
            location: '/home/user/skills/s/SKILL.md',
            skillRoot: process.cwd(),
            body: 'body',
          },
        ],
        'user',
      );

      service.addSkills(
        [
          {
            name: 'shared-name',
            description: 'project version',
            location: `/workspace/${CONFIG_DIR}/skills/s/SKILL.md`,
            skillRoot: process.cwd(),
            body: 'body',
          },
        ],
        'project',
      );

      const active = service.getAllSkills();
      expect(active).toHaveLength(1);
      expect(active[0].description).toBe('project version');

      const discovered = service.getAllDiscoveredSkills();
      expect(discovered).toHaveLength(2);

      // Build a map of active skills for shadow detection
      // 隠れたスキル検出のため、有効スキルの Map を作る
      const activeMap = new Map(active.map((s) => [s.name, s]));
      const shadowedEntries = discovered.filter((s) => {
        const a = activeMap.get(s.name);
        return a != null && a.location !== s.location;
      });

      expect(shadowedEntries).toHaveLength(1);
      expect(shadowedEntries[0].source).toBe('user');
    });

    // 【補足】サブディレクトリの動的スキルがルートのプロジェクトスキルを隠すケース。
    // どちらも source='project' だが location が違うので、ルート側が隠れたスキルとして検出される。
    it('should detect subdirectory project skill shadowing root project skill', () => {
      const service = new SkillManager();

      // @ts-expect-error accessing private property for testing
      service.skills = [
        {
          name: 'deploy',
          description: 'root project deploy',
          location: `/workspace/${CONFIG_DIR}/skills/deploy/SKILL.md`,
          skillRoot: process.cwd(),
          body: 'body',
          source: 'project',
        },
      ];
      // Also add to discoveredList
      // 発見済み一覧（discoveredList）にも追加する
      // @ts-expect-error accessing private property for testing
      service.discoveredList = [...service.skills];

      service.addDynamicSkills(`/workspace/packages/api/${CONFIG_DIR}/skills`, [
        {
          name: 'deploy',
          description: 'subdirectory deploy',
          location: `/workspace/packages/api/${CONFIG_DIR}/skills/deploy/SKILL.md`,
          skillRoot: process.cwd(),
          body: 'body',
        },
      ]);

      const active = service.getAllSkills();
      expect(active).toHaveLength(1);
      expect(active[0].description).toBe('subdirectory deploy');

      const discovered = service.getAllDiscoveredSkills();
      expect(discovered).toHaveLength(2);

      const activeMap = new Map(active.map((s) => [s.name, s]));
      const shadowedEntries = discovered.filter((s) => {
        const a = activeMap.get(s.name);
        return a != null && a.location !== s.location;
      });

      expect(shadowedEntries).toHaveLength(1);
      // Both are source: 'project' but location differs — shadow is detected
      // どちらも source: 'project' だが location が違う — 隠れたスキルとして検出される
      expect(shadowedEntries[0].source).toBe('project');
      expect(shadowedEntries[0].description).toBe('root project deploy');
    });

    // 【補足】同名の重複が無ければ隠れたスキルは 0 件（誤検出しない）。
    it('should not report shadow when skill has no duplicate', () => {
      const service = new SkillManager();

      service.addSkills(
        [
          {
            name: 'unique-skill',
            description: 'only version',
            location: '/loc/SKILL.md',
            skillRoot: process.cwd(),
            body: 'body',
          },
        ],
        'user',
      );

      const active = service.getAllSkills();
      const discovered = service.getAllDiscoveredSkills();
      expect(discovered).toHaveLength(1);

      const activeMap = new Map(active.map((s) => [s.name, s]));
      const shadowedEntries = discovered.filter((s) => {
        const a = activeMap.get(s.name);
        return a != null && a.location !== s.location;
      });

      expect(shadowedEntries).toHaveLength(0);
    });
  });

  // 【補足】allowedSources（読み込みを許可するスキル供給元の一覧。SDK の --setting-sources などで指定）の
  // 絞り込みを検証するグループ。
  describe('allowedSources filtering', () => {
    // 【補足】プラグインのスキルは allowedSources に 'plugin' が無くても常に読み込まれる
    // （プラグインは enabledPlugins 設定側で有効/無効を管理しているため。Config.isAgentSourceAllowed と同じ方針）。
    // プラグインのスキルは「プラグイン名:スキル名」の名前空間付きで登録される。
    it('always loads plugin skills regardless of allowedSources (matches Config.isAgentSourceAllowed)', async () => {
      const pluginSkillsDir = path.join(testRootDir, 'plugin-pkg', 'skills');
      await fs.mkdir(path.join(pluginSkillsDir, 'skill-from-path'), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(pluginSkillsDir, 'skill-from-path', 'SKILL.md'),
        `---
name: skill-from-path
description: loaded from plugin.skillsPath
---
`,
      );

      const loadedPlugin = {
        name: 'loaded-plugin',
        path: path.dirname(pluginSkillsDir),
        skillsPath: pluginSkillsDir,
      } as unknown as LoadedPlugin;

      const service = new SkillManager();

      // allowedSources excludes 'plugin' — SDK invokes the CLI like this when
      // it passes `--setting-sources user` (or an empty string).
      // allowedSources に 'plugin' は含まれない — SDK が `--setting-sources user`（または空文字）を
      // 渡して CLI を起動したときがこの状態になる。
      await service.discoverSkills({
        allowedSources: ['user'],
        plugins: [loadedPlugin],
        resourceSkills: [resourceSkill('skill-user', 'user')],
      });

      const names = service.getSkills().map((s) => s.name);
      // Plugin skills survive the source filter and are namespaced.
      // プラグインのスキルは供給元フィルターを通過し、名前空間付きになる。
      expect(names).toContain('loaded-plugin:skill-from-path');
      // The 'user' source is still honored.
      // 'user' 供給元の指定も引き続き守られる。
      expect(names).toContain('skill-user');
    });

    // 【補足】プラグイン以外の供給元は通常どおり絞り込まれる（'project' は許可されていないので除外）。
    it('still filters non-plugin sources when allowedSources is set', async () => {
      const service = new SkillManager();
      await service.discoverSkills({
        allowedSources: ['user'],
        resourceSkills: [
          resourceSkill('skill-project', 'project'),
          resourceSkill('skill-user', 'user'),
        ],
      });

      const names = service.getSkills().map((s) => s.name);
      expect(names).toContain('skill-user');
      expect(names).not.toContain('skill-project');
    });
  });

  // 【補足】プラグインのスキルディレクトリ読み込み時のエラー報告を検証するグループ。
  describe('plugin skills path load errors', () => {
    // 【補足】プラグインが宣言したスキルディレクトリが空ではないのに 1 件もスキルを読めなかった場合、
    // プラグイン由来（source='plugin'）の 'error' として読み込みエラー一覧に載せることを検証する。
    // 以前はスキルが黙って捨てられ、プラグイン作者が原因に気づけなかった。
    it('surfaces a plugin-attributed load error when a declared skills path yields no skills', async () => {
      vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
      // Non-empty skills dir without any SKILL.md — every skill would be
      // silently dropped before the fix.
      // 中身はあるが SKILL.md が 1 つも無いスキルディレクトリ — 修正前はすべて黙って捨てられていた。
      const pluginSkillsDir = path.join(testRootDir, 'plugin-pkg', 'skills');
      await fs.mkdir(path.join(pluginSkillsDir, 'engineering'), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(pluginSkillsDir, 'engineering', 'notes.txt'),
        'not a skill',
      );

      const loadedPlugin = {
        name: 'broken-plugin',
        path: path.join(testRootDir, 'plugin-pkg'),
        skillsPath: pluginSkillsDir,
      } as unknown as LoadedPlugin;

      const service = new SkillManager();
      await service.discoverSkills({
        plugins: [loadedPlugin],
        emitToFeed: false,
      });

      const errors = service
        .getLoadErrors()
        .filter((e) => e.filePath === pluginSkillsDir);
      expect(errors).toHaveLength(1);
      expect(errors[0].severity).toBe('error');
      expect(errors[0].source).toBe('plugin');
      expect(errors[0].message).toContain('No skills were loaded from');
    });

    // 【補足】プラグインの skills 配下に、プラグイン外のディレクトリを指すシンボリックリンク（カテゴリ）があっても
    // 再帰探索でたどってスキルを読み込み、エラーにしないことを検証する（意図的な外部配置を許容する）。
    it('lets recursive plugin discovery follow a category symlink outside the plugin root', async () => {
      vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
      const pluginRoot = path.join(testRootDir, 'contained-plugin');
      const pluginSkillsDir = path.join(pluginRoot, 'skills');
      const externalCategory = path.join(testRootDir, 'personal-category');
      await fs.mkdir(path.join(externalCategory, 'personal-skill'), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(externalCategory, 'personal-skill', 'SKILL.md'),
        '---\ndescription: lives outside the plugin on purpose\n---\nbody',
      );
      await fs.mkdir(pluginSkillsDir, { recursive: true });
      await fs.symlink(
        externalCategory,
        path.join(pluginSkillsDir, 'engineering'),
        'dir',
      );

      const loadedPlugin = {
        name: 'contained-plugin',
        path: pluginRoot,
        skillsPath: pluginSkillsDir,
      } as unknown as LoadedPlugin;

      const service = new SkillManager();
      await service.discoverSkills({
        plugins: [loadedPlugin],
        emitToFeed: false,
      });

      expect(
        service.getSkill('contained-plugin:personal-skill'),
      ).not.toBeNull();
      const errors = service
        .getLoadErrors()
        .filter((e) => e.source === 'plugin');
      expect(errors).toEqual([]);
    });
  });

  // 【補足】プラグインの commands/*.md のうち context: fork（別エージェントで実行）のものを、
  // スキル（kind='plugin-command'）として SkillManager に注入する仕組みを検証するグループ。
  describe('plugin fork command injection', () => {
    // 【補足】テスト用プラグインの骨組み（ディレクトリパスと LoadedPlugin オブジェクト）を作るヘルパー。
    // 実ディレクトリの作成は各テスト側で行う。
    function makePluginScaffold(name: string): {
      pluginDir: string;
      cmdsDir: string;
      plugin: LoadedPlugin;
    } {
      const pluginDir = path.join(testRootDir, name);
      const cmdsDir = path.join(pluginDir, 'commands');
      return {
        pluginDir,
        cmdsDir,
        plugin: {
          name,
          path: pluginDir,
          commandsPath: cmdsDir,
          manifest: { name, version: '1.0.0' } as never,
          source: 'local',
          repository: 'local',
          enabled: true,
        } as unknown as LoadedPlugin,
      };
    }

    // 【補足】fork コマンドの frontmatter（allowed-tools、agent など）がスキル定義に反映されることを検証する。
    // 本文中の ${QWEN_PLUGIN_ROOT} は 'plugin resources' という文字列に置き換えられる
    // （モデルに実際のプラグインパスを見せない）。resourceLocation はプラグインルート基準の相対パス。
    it('injects fork-context plugin commands as plugin-command skills', async () => {
      const { pluginDir, cmdsDir, plugin } =
        makePluginScaffold('plugin-with-cmds');
      await fs.mkdir(cmdsDir, { recursive: true });
      await fs.writeFile(
        path.join(cmdsDir, 'review.md'),
        [
          '---',
          'description: review code',
          'context: fork',
          'allowed-tools: [Edit, Write]',
          'agent: code-reviewer',
          '---',
          'do the review for ${QWEN_PLUGIN_ROOT}',
        ].join('\n'),
      );

      const service = new SkillManager();
      await service.discoverSkills({ plugins: [plugin] });

      const skill = service.getSkill('plugin-with-cmds:review');
      expect(skill).toBeDefined();
      expect(skill?.kind).toBe('plugin-command');
      expect(skill?.context).toBe('fork');
      expect(skill?.allowedTools).toEqual(['Edit', 'Write']);
      expect(skill?.agent).toBe('code-reviewer');
      expect(skill?.pluginPath).toBe(pluginDir);
      expect(skill?.body).toBe('do the review for plugin resources');
      expect(skill?.source).toBe('plugin');
      expect(skill?.resourceLocation).toEqual({
        base: 'plugin_root',
        relativePath: 'commands/review.md',
        softlink: false,
      });
    });

    // 【補足】context: fork でない（インライン実行の）コマンドはスキルとして注入しない。
    // 【推測】インラインのコマンドは別経路（packages/harness/cli/src/services/PluginCommandLoader.ts）で扱われる。
    it('does not inject inline-context plugin commands', async () => {
      const { cmdsDir, plugin } = makePluginScaffold('plugin-inline-only');
      await fs.mkdir(cmdsDir, { recursive: true });
      await fs.writeFile(
        path.join(cmdsDir, 'inline-cmd.md'),
        '---\ndescription: inline\n---\nbody',
      );

      const service = new SkillManager();
      await service.discoverSkills({ plugins: [plugin] });

      expect(service.getSkill('plugin-inline-only:inline-cmd')).toBeNull();
    });

    // 【補足】同じプラグイン内に同名のスキル（skills/foo）と fork コマンド（commands/foo.md）がある場合、
    // 後から注入されるコマンドが勝ち（後勝ち）、隠したことを警告ログに残すことを検証する。
    it('warns and lets plugin command win when shadowing a same-named plugin skill', async () => {
      const { pluginDir, cmdsDir, plugin } =
        makePluginScaffold('plugin-shadow');
      const skillsDir = path.join(pluginDir, 'skills');
      const skillFooDir = path.join(skillsDir, 'foo');
      await fs.mkdir(skillFooDir, { recursive: true });
      await fs.mkdir(cmdsDir, { recursive: true });

      // Plugin skill `foo` (regular skill, kind undefined).
      // プラグインスキル `foo`（通常のスキル。kind は未定義）。
      await fs.writeFile(
        path.join(skillFooDir, 'SKILL.md'),
        '---\ndescription: skill foo\n---\nskill body',
      );
      // Fork plugin command `foo` (same identity, will shadow).
      // fork 用プラグインコマンド `foo`（同じ識別名なので、スキルを隠す）。
      await fs.writeFile(
        path.join(cmdsDir, 'foo.md'),
        [
          '---',
          'description: command foo',
          'context: fork',
          '---',
          'cmd body',
        ].join('\n'),
      );

      // Wire skillsPath on the plugin so SkillManager picks up the plugin skill.
      // SkillManager がプラグインスキルを拾うよう、プラグインに skillsPath を設定する。
      const pluginWithSkills = {
        ...plugin,
        skillsPath: skillsDir,
      } as unknown as LoadedPlugin;

      const warnSpy = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});

      const service = new SkillManager();
      await service.discoverSkills({ plugins: [pluginWithSkills] });

      // The plugin command wins (injected after, last-write-wins precedence).
      // プラグインコマンドが勝つ（後から注入されるため。後勝ちの優先順位）。
      const resolved = service.getSkill('plugin-shadow:foo');
      expect(resolved).toBeDefined();
      expect(resolved?.kind).toBe('plugin-command');

      // And a shadow warning was logged.
      // さらに、隠したことの警告がログに出ている。
      const warnedShadow = warnSpy.mock.calls.some((args) => {
        const msg = args[0];
        return (
          typeof msg === 'string' &&
          msg.includes('shadow') &&
          msg.includes('plugin-shadow:foo')
        );
      });
      expect(warnedShadow).toBe(true);
    });
  });

  // Plugin skill paths keep direct-or-container semantics, unlike user and
  // project skills roots which are containers only. A plugin manifest may
  // point `skills` straight at one skill package.
  //
  // 日本語
  // プラグインのスキルパスは「直接（direct）またはコンテナ（container）」の意味を持つ。
  // ユーザー/プロジェクトのスキルルートはコンテナ（スキルのフォルダを複数入れる入れ物）としてのみ扱うのと異なる。
  // プラグインのマニフェストは `skills` を 1 つのスキルパッケージ（SKILL.md があるフォルダ）に直接向けてもよい。
  describe('plugin skill paths are direct-or-container', () => {
    // 【補足】指定ディレクトリに SKILL.md を書くヘルパーと、そのディレクトリを skillsPath に持つ
    // プラグイン 'p' で発見処理を実行するヘルパー。
    async function writeSkill(dir: string, name: string) {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, 'SKILL.md'),
        `---\nname: ${name}\ndescription: ${name} description\n---\nbody\n`,
      );
    }

    async function discoverWithPluginSkillsDir(skillsDir: string) {
      const plugin = {
        name: 'p',
        path: path.dirname(skillsDir),
        skillsPath: skillsDir,
      } as unknown as LoadedPlugin;
      const service = new SkillManager();
      await service.discoverSkills({ plugins: [plugin] });
      return service;
    }

    // 【補足】skills パス直下に SKILL.md がある場合、それ自体を 1 つのスキルとして読み込むことを検証する。
    it('loads a SKILL.md at the root of the plugin skills path', async () => {
      const skillsDir = path.join(testRootDir, 'plugin-direct', 'skills');
      await writeSkill(skillsDir, 'direct-plugin-skill');

      const service = await discoverWithPluginSkillsDir(skillsDir);

      // Identity stays path-derived, so the last segment is the directory
      // name; frontmatter `name` lands on displayName.
      // 識別名はパスから導かれるので最後の部分はディレクトリ名（skills）になる。
      // frontmatter の `name` は表示名（displayName）に入る。
      const skill = service.getSkill('p:skills');
      expect(skill).toBeDefined();
      expect(skill?.displayName).toBe('direct-plugin-skill');
    });

    // 【補足】直下の SKILL.md とサブディレクトリのスキル（alpha, beta）が混在する場合、直下の SKILL.md だけを
    // 読み込み、読み込まれなかったサブディレクトリ名を警告ログに出すことを検証する。
    it('lets the root SKILL.md shadow sibling subdirectories, and logs which', async () => {
      const skillsDir = path.join(testRootDir, 'plugin-mixed', 'skills');
      await writeSkill(skillsDir, 'direct-plugin-skill');
      await writeSkill(path.join(skillsDir, 'alpha'), 'alpha');
      await writeSkill(path.join(skillsDir, 'beta'), 'beta');
      const warnSpy = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});

      const service = await discoverWithPluginSkillsDir(skillsDir);

      const names = service.getSkills().map((s) => s.name);
      expect(names).toContain('p:skills');
      expect(names).not.toContain('p:alpha');
      expect(names).not.toContain('p:beta');
      // Upstream skips them silently; we leave the plugin author a breadcrumb.
      // 上流（upstream）の実装は黙ってスキップするが、ここではプラグイン作者への手がかりを残す。
      const warnedShadowed = warnSpy.mock.calls.some((args) => {
        const msg = args[0];
        return (
          typeof msg === 'string' &&
          msg.includes('were not loaded: alpha, beta')
        );
      });
      expect(warnedShadowed).toBe(true);
    });

    // 【補足】サブディレクトリを 205 個作り、診断用の列挙上限（200 件）に達した場合、
    // 「隠れたスキルは見つからなかったが列挙は 200 件で打ち切った」と警告することを検証する。
    it('reports an incomplete listing even when it found nothing shadowed', async () => {
      // The diagnostic is bounded (the skills path may be a symlink to any tree
      // on disk), so hitting the cap must be reported rather than presented as
      // "nothing was shadowed". None of the subdirectories hold a SKILL.md, so
      // the probes come back empty and only the truncation is worth saying.
      //
      // 日本語
      // この診断は件数に上限がある（skills パスはディスク上の任意のツリーへのシンボリックリンクかもしれないため）。
      // よって上限に達したことは「何も隠れていない」と見せかけず報告しなければならない。
      // どのサブディレクトリにも SKILL.md は無いので調査結果は空で、伝える価値があるのは打ち切りの事実だけ。
      const skillsDir = path.join(testRootDir, 'plugin-many', 'skills');
      await writeSkill(skillsDir, 'direct-plugin-skill');
      for (let i = 0; i < 205; i++) {
        await fs.mkdir(
          path.join(skillsDir, `sub-${String(i).padStart(3, '0')}`),
          {
            recursive: true,
          },
        );
      }
      const warnSpy = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});

      await discoverWithPluginSkillsDir(skillsDir);

      const warnedTruncated = warnSpy.mock.calls.some((args) => {
        const msg = args[0];
        return (
          typeof msg === 'string' &&
          msg.includes(
            'found none, but the listing stopped at 200 subdirectories',
          )
        );
      });
      expect(warnedTruncated).toBe(true);
      // "were not loaded" would name subdirectories that hold no skill at all.
      // "were not loaded" と出すと、スキルを全く含まないサブディレクトリ名を挙げてしまう。
      const warnedShadowed = warnSpy.mock.calls.some((args) => {
        const msg = args[0];
        return typeof msg === 'string' && msg.includes('were not loaded');
      });
      expect(warnedShadowed).toBe(false);
    });

    // 【補足】サブディレクトリの列挙が途中で読み込みエラーになった場合、上限到達とは区別して
    // 「1 件まで読めたが、それ以上は読めなかった（まだあるかもしれない）」と原因を明示することを検証する。
    // opendirOverride で skills ディレクトリだけ、'alpha' を返した後に失敗する偽ハンドルに差し替える。
    it('names the cause when the shadowed-subdirectory listing fails part-way', async () => {
      // A read error is not a cap: the message must not claim a limit was hit.
      // 読み込みエラーは上限ではない: メッセージで上限に達したと主張してはならない。
      const skillsDir = path.join(testRootDir, 'plugin-read-error', 'skills');
      await writeSkill(skillsDir, 'direct-plugin-skill');
      await writeSkill(path.join(skillsDir, 'alpha'), 'alpha');
      opendirOverride = (dirPath) =>
        path.resolve(dirPath) === path.resolve(skillsDir)
          ? failingDirHandle(dirPath, ['alpha'])
          : null;
      const warnSpy = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});

      await discoverWithPluginSkillsDir(skillsDir);

      const warned = warnSpy.mock.calls.some((args) => {
        const msg = args[0];
        return (
          typeof msg === 'string' &&
          msg.includes(
            'were not loaded: alpha (the directory could not be read past 1 entries, so there may be more)',
          )
        );
      });
      expect(warned).toBe(true);
    });

    // 【補足】通常ファイルばかり 5000 件並んだディレクトリでも、サブディレクトリが見つかるまで延々と読まず、
    // 生のエントリ 2000 件で列挙を打ち切って、その旨を警告することを検証する（巨大ディレクトリでの停滞を防ぐ）。
    it('bounds the raw entries read before any subdirectory turns up', async () => {
      // A directory full of plain files must not be walked to its end either.
      // 通常ファイルだらけのディレクトリも、最後まで走査してはならない。
      const skillsDir = path.join(testRootDir, 'plugin-entry-cap', 'skills');
      await writeSkill(skillsDir, 'direct-plugin-skill');
      const files = Array.from({ length: 5000 }, (_, i) => `file-${i}.txt`);
      opendirOverride = (dirPath) =>
        path.resolve(dirPath) === path.resolve(skillsDir)
          ? fileOnlyDirHandle(dirPath, files)
          : null;
      const warnSpy = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});

      await discoverWithPluginSkillsDir(skillsDir);

      const warned = warnSpy.mock.calls.some((args) => {
        const msg = args[0];
        return (
          typeof msg === 'string' &&
          msg.includes(
            'the listing stopped after reading 2000 directory entries',
          )
        );
      });
      expect(warned).toBe(true);
    });

    // 【補足】直下に SKILL.md が無ければコンテナとして扱い、サブディレクトリ（alpha, beta）をスキルとして読み込む。
    // この場合は隠れたスキルが無いので警告も出さない。
    it('scans subdirectories when the plugin skills path has no root SKILL.md', async () => {
      const skillsDir = path.join(testRootDir, 'plugin-container', 'skills');
      await writeSkill(path.join(skillsDir, 'alpha'), 'alpha');
      await writeSkill(path.join(skillsDir, 'beta'), 'beta');
      const warnSpy = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});

      const service = await discoverWithPluginSkillsDir(skillsDir);

      const names = service.getSkills().map((s) => s.name);
      expect(names).toContain('p:alpha');
      expect(names).toContain('p:beta');
      const warnedShadowed = warnSpy.mock.calls.some((args) => {
        const msg = args[0];
        return typeof msg === 'string' && msg.includes('were not loaded');
      });
      expect(warnedShadowed).toBe(false);
    });

    // 【補足】1 回の発見処理の中で、ユーザースキル（リソース層から読み込み済み）とプラグインの直接スキル
    // （直下 SKILL.md）が、それぞれの意味づけで正しく共存することを検証する。
    it('applies container semantics to the user root and direct semantics to the plugin path in one pass', async () => {
      const pluginSkillsDir = path.join(testRootDir, 'both-plugin', 'skills');
      await writeSkill(pluginSkillsDir, 'direct-plugin-skill');

      const plugin = {
        name: 'p',
        path: path.dirname(pluginSkillsDir),
        skillsPath: pluginSkillsDir,
      } as unknown as LoadedPlugin;

      const service = new SkillManager();
      await service.discoverSkills({
        plugins: [plugin],
        resourceSkills: [resourceSkill('user-alpha', 'user')],
      });

      const names = service.getSkills().map((s) => s.name);
      // User skills already arrive from the resource layer; plugin paths
      // retain direct-skill semantics inside SkillManager.
      // ユーザースキルはリソース層から読み込み済みで届く。プラグインのパスは
      // SkillManager 内で「直接スキル」の意味づけを保つ。
      expect(names).toContain('user-alpha');
      // Plugin path: direct — the root SKILL.md is the skill.
      // プラグインのパス: 直接 — 直下の SKILL.md そのものがスキル。
      expect(names).toContain('p:skills');
    });
  });
});
