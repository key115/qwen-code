/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./skill-management.ts（ACP 拡張メソッド 'qwen/skills/install' / 'delete' /
// 'setEnabled' の実装。acpAgent.ts から呼ばれる）の単体テスト。
// - installManagedSkill: ダウンロードしたスキルを一時ディレクトリに展開し、既存スキルとリネームで差し替える
//   原子的（atomic）なインストール。失敗時のロールバックとバックアップの後片付けを検証する。
// - setManagedSkillEnabled: SKILL.md のフロントマター（先頭の YAML）に disable-model-invocation を付け外しする。
// - deleteManagedSkill: スキルディレクトリを削除する。
// - いずれもクライアントからの slug でファイルシステムを触るため、パストラバーサル（'..' 等）の拒否も検証する。
// Storage.getGlobalQwenDir を一時ディレクトリに差し替え、実際のファイル操作で確認する（ユーザーの ~/.qwen は汚さない）。
import {
  Storage,
  type Config,
  type SkillLevel,
} from '@qwen-code/qwen-code-core';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// 【補足】vi.mock() のファクトリはファイル先頭へ巻き上げ（hoist）られて import より先に実行されるため、
// そこで参照する変数は vi.hoisted() で同じく先に作っておく必要がある。
// - downloadSkillMock: ネットワークからのダウンロード（skill-source-download.ts）の代役
// - renameOverride: fs.rename の挙動をテストごとに差し替えるための入れ物（fn が null なら本物を使う）
const downloadSkillMock = vi.hoisted(() => vi.fn());
type RenameFn = typeof import('node:fs/promises').rename;
const renameOverride = vi.hoisted(() => ({
  fn: null as RenameFn | null,
  realRename: null as RenameFn | null,
}));

vi.mock('./skill-source-download.js', () => ({
  downloadSkill: downloadSkillMock,
}));

// 【補足】node:fs/promises をモックし、rename だけを差し替え可能にする（他の関数は本物のまま）。
// インストール時の「一時ディレクトリ → 本来の場所」へのリネーム失敗を再現するために使う。
vi.mock('node:fs/promises', async () => {
  const actual =
    await vi.importActual<typeof import('node:fs/promises')>(
      'node:fs/promises',
    );
  renameOverride.realRename = actual.rename;
  return {
    ...actual,
    rename: ((...args: Parameters<RenameFn>) => {
      if (renameOverride.fn) return renameOverride.fn(...args);
      return actual.rename(...args);
    }) as RenameFn,
  };
});

import {
  deleteManagedSkill,
  installManagedSkill,
  setManagedSkillEnabled,
} from './skill-management.js';

// 【補足】Config.getSkillManager() の戻り値型から null/undefined を除いた型（NonNullable）。
type SkillManager = NonNullable<ReturnType<Config['getSkillManager']>>;

// 【補足】getSkillManager() だけを持つ偽の Config を作る。
function configWith(skillManager: object): Config {
  return {
    getSkillManager: () => skillManager as SkillManager,
  } as unknown as Config;
}

// 【補足】SkillManager の最小限のモック。parseSkillContent（SKILL.md の解析）は常に指定名のスキルを返し、
// refreshCache（スキル一覧キャッシュの再読み込み）は呼ばれた回数を検査するために使う。
function managerFor(name: string) {
  const parseSkillContent = vi.fn(
    (_content: string, filePath: string, level: SkillLevel) => ({
      name,
      description: `${name} skill`,
      level,
      filePath,
      skillRoot: path.dirname(filePath),
      body: 'Body',
    }),
  );
  const refreshCache = vi.fn().mockResolvedValue(undefined);
  return { parseSkillContent, refreshCache };
}

// 【補足】root/relativeDir/name/SKILL.md に最小限のフロントマター付きスキルを書き出すヘルパー。
async function writeSkill(root: string, relativeDir: string, name: string) {
  const skillDir = path.join(root, relativeDir, name);
  const skillFile = path.join(skillDir, 'SKILL.md');
  await fs.mkdir(skillDir, { recursive: true });
  await fs.writeFile(
    skillFile,
    `---\nname: ${name}\ndescription: ${name} skill\n---\nBody\n`,
    'utf8',
  );
  return { skillDir, skillFile };
}

// 【補足】各テスト後にダウンロードモックと spyOn（getGlobalQwenDir の差し替え等）を元に戻す。
afterEach(() => {
  downloadSkillMock.mockReset();
  vi.restoreAllMocks();
});

describe('managed Skill mutations', () => {
  // 【補足】ダウンロードした全ファイル（SKILL.md と references/ 配下）が <globalDir>/skills/<slug>/ に配置され、
  // ユーザーレベル（'user'）として解析され、スキルキャッシュが 1 回再読み込みされることを検証する。
  it('installs every downloaded file and refreshes the cache', async () => {
    const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-skill-'));
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(tempHome);
    const manager = managerFor('pptx');
    downloadSkillMock.mockResolvedValue({
      skillContent:
        '---\nname: pptx\ndescription: Create slide decks\n---\nBody\n',
      files: [
        {
          relativePath: 'SKILL.md',
          content: Buffer.from('---\nname: pptx\n---\nBody\n'),
        },
        {
          relativePath: 'references/editing.md',
          content: Buffer.from('# Editing guide\n'),
        },
      ],
    });

    try {
      const result = await installManagedSkill(configWith(manager), {
        skill: {
          id: 'pptx-id',
          slug: 'pptx',
          name: 'PPTX',
          sourceUrl:
            'https://github.com/anthropics/skills/blob/main/skills/pptx/SKILL.md',
        },
      });
      const installedPath = path.join(tempHome, 'skills', 'pptx', 'SKILL.md');

      expect(result).toMatchObject({
        id: 'pptx-id',
        slug: 'pptx',
        installed: true,
        installedPath,
      });
      await expect(fs.readFile(installedPath, 'utf8')).resolves.toContain(
        'name: pptx',
      );
      await expect(
        fs.readFile(
          path.join(tempHome, 'skills', 'pptx', 'references', 'editing.md'),
          'utf8',
        ),
      ).resolves.toBe('# Editing guide\n');
      expect(manager.parseSkillContent).toHaveBeenCalledWith(
        expect.stringContaining('name: pptx'),
        installedPath,
        'user',
      );
      expect(manager.refreshCache).toHaveBeenCalledTimes(1);
    } finally {
      await fs.rm(tempHome, { recursive: true, force: true });
    }
  });

  // 【補足】無効化で 'disable-model-invocation: true' が追記され、有効化で取り除かれ、
  // 削除でディレクトリが消えること。各操作ごとにキャッシュ再読み込み（計 3 回）が走る。
  it('enables, disables, and deletes a global Skill', async () => {
    const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-skill-'));
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(tempHome);
    const { skillDir, skillFile } = await writeSkill(
      tempHome,
      'skills',
      'pptx',
    );
    const manager = managerFor('pptx');
    const config = configWith(manager);

    try {
      await expect(
        setManagedSkillEnabled(config, {
          skill: { slug: 'pptx', enabled: false },
        }),
      ).resolves.toMatchObject({
        slug: 'pptx',
        enabled: false,
        installedPath: skillFile,
      });
      await expect(fs.readFile(skillFile, 'utf8')).resolves.toContain(
        'disable-model-invocation: true',
      );

      await setManagedSkillEnabled(config, {
        skill: { slug: 'pptx', enabled: true },
      });
      await expect(fs.readFile(skillFile, 'utf8')).resolves.not.toContain(
        'disable-model-invocation',
      );

      await expect(
        deleteManagedSkill(config, { skill: { slug: 'pptx' } }),
      ).resolves.toEqual({ slug: 'pptx', deleted: true });
      await expect(fs.stat(skillDir)).rejects.toThrow();
      expect(manager.refreshCache).toHaveBeenCalledTimes(3);
    } finally {
      await fs.rm(tempHome, { recursive: true, force: true });
    }
  });

  // 【補足】'foo.backup-1-2' のようにインストール時の一時成果物と同じ形の名前は新規インストールでは拒否されるが、
  // 既に存在する旧スキルは無効化・削除できる（ユーザーが後片付けできなくなるのを防ぐ）ことを検証する。
  it('can disable and delete a legacy artifact-shaped global Skill', async () => {
    const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-skill-'));
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(tempHome);
    const slug = 'foo.backup-1-2';
    const { skillDir, skillFile } = await writeSkill(tempHome, 'skills', slug);
    const manager = managerFor(slug);
    const config = configWith(manager);

    try {
      await expect(
        setManagedSkillEnabled(config, {
          skill: { slug, enabled: false },
        }),
      ).resolves.toMatchObject({
        slug,
        enabled: false,
        installedPath: skillFile,
      });
      await expect(fs.readFile(skillFile, 'utf8')).resolves.toContain(
        'disable-model-invocation: true',
      );

      await expect(
        deleteManagedSkill(config, { skill: { slug } }),
      ).resolves.toEqual({ slug, deleted: true });
      await expect(fs.stat(skillDir)).rejects.toThrow();
    } finally {
      await fs.rm(tempHome, { recursive: true, force: true });
    }
  });

  // 【補足】フロントマター編集時に YAML のコメントや入れ子の hooks 設定を壊さないこと
  // （YAML をパースして再シリアライズするとコメントが消えるため、それを避けていることの回帰テスト）。
  it('preserves comments and nested hooks when toggling frontmatter', async () => {
    const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-skill-'));
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(tempHome);
    const skillDir = path.join(tempHome, 'skills', 'pptx');
    const skillFile = path.join(skillDir, 'SKILL.md');
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      skillFile,
      '---\n# keep this comment\nname: pptx\nhooks:\n  PreToolUse:\n    - matcher: Bash\n      command: echo hi\n---\nBody\n',
      'utf8',
    );
    const config = configWith(managerFor('pptx'));

    try {
      await setManagedSkillEnabled(config, {
        skill: { slug: 'pptx', enabled: false },
      });
      let content = await fs.readFile(skillFile, 'utf8');
      expect(content).toContain('# keep this comment');
      expect(content).toContain('hooks:');
      expect(content).toContain('matcher: Bash');
      expect(content).toContain('disable-model-invocation: true');

      await setManagedSkillEnabled(config, {
        skill: { slug: 'pptx', enabled: true },
      });
      content = await fs.readFile(skillFile, 'utf8');
      expect(content).toContain('# keep this comment');
      expect(content).toContain('hooks:');
      expect(content).not.toContain('disable-model-invocation');
    } finally {
      await fs.rm(tempHome, { recursive: true, force: true });
    }
  });

  // 【補足】グローバル skills/ に無いスキルは、SkillManager.listSkills() でユーザーレベル（例: ~/.agents/skills）や
  // プロジェクトレベル（scope: 'project'、.qwen/skills）を探して解決することを検証する。
  it('resolves user and project Skills through the existing manager fallbacks', async () => {
    const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-skill-'));
    const tempProject = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-project-skill-'),
    );
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(tempHome);
    const userSkill = await writeSkill(tempHome, '.agents/skills', 'course');
    const projectSkill = await writeSkill(
      tempProject,
      '.qwen/skills',
      'project-course',
    );
    const manager = managerFor('unused');
    manager.parseSkillContent.mockImplementation(
      (content: string, filePath: string, level: SkillLevel) => {
        const name = content.match(/^name:\s*(.+)$/m)?.[1] ?? 'unknown';
        return {
          name,
          description: `${name} skill`,
          level,
          filePath,
          skillRoot: path.dirname(filePath),
          body: 'Body',
        };
      },
    );
    const listSkills = vi.fn(({ level }: { level: 'user' | 'project' }) =>
      Promise.resolve(
        level === 'user'
          ? [{ name: 'course', filePath: userSkill.skillFile }]
          : [{ name: 'project-course', filePath: projectSkill.skillFile }],
      ),
    );
    const config = configWith({ ...manager, listSkills });

    try {
      await setManagedSkillEnabled(config, {
        skill: { slug: 'course', enabled: false },
      });
      await setManagedSkillEnabled(config, {
        skill: {
          slug: 'project-course',
          enabled: false,
          scope: 'project',
        },
      });

      await expect(fs.readFile(userSkill.skillFile, 'utf8')).resolves.toContain(
        'disable-model-invocation: true',
      );
      await expect(
        fs.readFile(projectSkill.skillFile, 'utf8'),
      ).resolves.toContain('disable-model-invocation: true');
      expect(listSkills).toHaveBeenCalledWith({ level: 'user' });
      expect(listSkills).toHaveBeenCalledWith({ level: 'project' });
    } finally {
      await fs.rm(tempHome, { recursive: true, force: true });
      await fs.rm(tempProject, { recursive: true, force: true });
    }
  });

  // 【補足】第 3 引数で作業ディレクトリ（cwd）が指定されたら、そのディレクトリの .qwen/skills を
  // loadSkillsFromDir で直接読み、セッション既定のプロジェクト（listSkills）は使わないこと。
  // ディレクトリ名（issue-fixer）とスキル名（bugfix）が異なっても名前で解決できることも確認している。
  it('resolves project Skills from the requested working directory', async () => {
    const tempProject = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-project-cwd-skill-'),
    );
    const skillDir = path.join(tempProject, '.qwen', 'skills', 'issue-fixer');
    const skillFile = path.join(skillDir, 'SKILL.md');
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      skillFile,
      '---\nname: bugfix\ndescription: Bugfix skill\n---\nBody\n',
      'utf8',
    );
    const manager = managerFor('bugfix');
    const loadSkillsFromDir = vi.fn().mockResolvedValue([
      {
        name: 'bugfix',
        filePath: skillFile,
      },
    ]);
    const listSkills = vi.fn().mockResolvedValue([]);
    const config = configWith({ ...manager, loadSkillsFromDir, listSkills });

    try {
      await expect(
        setManagedSkillEnabled(
          config,
          {
            skill: { slug: 'bugfix', enabled: false, scope: 'project' },
          },
          tempProject,
        ),
      ).resolves.toMatchObject({
        slug: 'bugfix',
        enabled: false,
        installedPath: skillFile,
      });
      expect(loadSkillsFromDir).toHaveBeenCalledWith(
        path.join(tempProject, '.qwen', 'skills'),
        'project',
      );
      expect(listSkills).not.toHaveBeenCalled();
    } finally {
      await fs.rm(tempProject, { recursive: true, force: true });
    }
  });

  // 【補足】既存スキルの再インストール成功後、差し替え用のバックアップ（.backup-*）が残らず、内容が新しくなること。
  it('cleans up the backup directory on a successful reinstall', async () => {
    const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-skill-'));
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(tempHome);
    await writeSkill(tempHome, 'skills', 'pptx');
    const manager = managerFor('pptx');
    downloadSkillMock.mockResolvedValue({
      skillContent:
        '---\nname: pptx\ndescription: Create slide decks\n---\nNew body\n',
      files: [
        {
          relativePath: 'SKILL.md',
          content: Buffer.from('---\nname: pptx\n---\nNew body\n'),
        },
      ],
    });

    try {
      await installManagedSkill(configWith(manager), {
        skill: {
          id: 'pptx-id',
          slug: 'pptx',
          name: 'PPTX',
          sourceUrl:
            'https://github.com/anthropics/skills/blob/main/skills/pptx/SKILL.md',
        },
      });

      const skillsDir = path.join(tempHome, 'skills');
      const entries = await fs.readdir(skillsDir);
      // Only the real skill dir should remain; no leftover .backup-* siblings.
      // 本物のスキルディレクトリだけが残るべきで、.backup-* の兄弟ディレクトリが残っていてはならない。
      expect(entries).toEqual(['pptx']);
      const installedPath = path.join(skillsDir, 'pptx', 'SKILL.md');
      await expect(fs.readFile(installedPath, 'utf8')).resolves.toContain(
        'name: pptx',
      );
      // Verify the reinstall actually replaced the skill content, not just
      // that the pre-existing SKILL.md is still present.
      //
      // 日本語
      // 既存の SKILL.md が残っているだけでなく、再インストールで実際にスキルの内容が置き換わったことを確認する。
      await expect(fs.readFile(installedPath, 'utf8')).resolves.toContain(
        'New body',
      );
    } finally {
      await fs.rm(tempHome, { recursive: true, force: true });
    }
  });

  // 【補足】差し替えの手順はおおむね「元 → .backup-*」→「.installing-*（展開済み一時ディレクトリ）→ 元の名前」。
  // 後者のリネームを EPERM で失敗させ、元のスキルがバックアップから復元され（ロールバック）、
  // 一時ディレクトリも残らないことを検証する。Windows でファイルロック中にリネームが失敗するケース等を想定【推測】。
  it('restores the original skill when the swap rename fails', async () => {
    const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-skill-'));
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(tempHome);
    const originalContent =
      '---\nname: pptx\ndescription: Original skill\n---\nOriginal body\n';
    const { skillFile } = await writeSkill(tempHome, 'skills', 'pptx');
    // Overwrite with known content so we can assert restoration exactly.
    // 復元を厳密に検証できるよう、既知の内容で上書きしておく。
    await fs.writeFile(skillFile, originalContent, 'utf8');

    const manager = managerFor('pptx');
    downloadSkillMock.mockResolvedValue({
      skillContent:
        '---\nname: pptx\ndescription: New version\n---\nNew body\n',
      files: [
        {
          relativePath: 'SKILL.md',
          content: Buffer.from('---\nname: pptx\n---\nNew body\n'),
        },
      ],
    });

    // Make the staging → final rename fail with EPERM, but let the
    // original → backup rename succeed so the rollback path is exercised.
    //
    // 日本語
    // ステージング → 最終位置へのリネームを EPERM で失敗させる一方、元 → バックアップへのリネームは成功させ、
    // ロールバックの経路が実際に通るようにする。
    const realRename = renameOverride.realRename!;
    let renameCalled = false;
    renameOverride.fn = (async (
      oldPath: Parameters<RenameFn>[0],
      newPath: Parameters<RenameFn>[1],
    ) => {
      const dest = String(newPath);
      const skillsRoot = path.join(tempHome, 'skills');
      // The swap rename: staging dir → final skill dir.
      // 差し替えのリネーム: ステージングディレクトリ → 最終的なスキルディレクトリ。
      if (
        dest === path.join(skillsRoot, 'pptx') &&
        String(oldPath).includes('.installing-')
      ) {
        renameCalled = true;
        const err = new Error('EPERM') as NodeJS.ErrnoException;
        err.code = 'EPERM';
        throw err;
      }
      return realRename(oldPath, newPath);
    }) as RenameFn;

    try {
      await expect(
        installManagedSkill(configWith(manager), {
          skill: {
            id: 'pptx-id',
            slug: 'pptx',
            name: 'PPTX',
            sourceUrl:
              'https://github.com/anthropics/skills/blob/main/skills/pptx/SKILL.md',
          },
        }),
      ).rejects.toThrow('EPERM');

      // Sanity: the failing rename was actually hit.
      // 健全性確認: 失敗させるリネームに実際に到達したこと。
      expect(renameCalled).toBe(true);

      // Original content must be intact after the rollback.
      // ロールバック後、元の内容が無傷であること。
      await expect(fs.readFile(skillFile, 'utf8')).resolves.toBe(
        originalContent,
      );

      // No leftover .backup-* or .installing-* siblings.
      // .backup-* や .installing-* の兄弟ディレクトリが残っていないこと。
      const skillsDir = path.join(tempHome, 'skills');
      const entries = await fs.readdir(skillsDir);
      expect(entries).toEqual(['pptx']);
    } finally {
      renameOverride.fn = null;
      await fs.rm(tempHome, { recursive: true, force: true });
    }
  });

  // 【補足】セキュリティ: slug が '..' や '.' の場合、3 つの操作すべてがダウンロードやディスク操作の前に
  // 'Invalid skill.slug' で拒否されること。sentinel（番兵ファイル settings.json）が無傷であることで、
  // skills/ の外（グローバル設定ディレクトリ自体）を消したり書き換えたりしていないことを確認する。
  it('rejects traversal slugs before downloading or touching disk', async () => {
    const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-skill-'));
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(tempHome);
    const sentinel = path.join(tempHome, 'settings.json');
    await fs.writeFile(sentinel, '{"keep":true}', 'utf8');
    const config = configWith(managerFor('unused'));

    try {
      for (const slug of ['..', '.']) {
        await expect(
          installManagedSkill(config, {
            skill: {
              slug,
              sourceUrl:
                'https://github.com/anthropics/skills/blob/main/SKILL.md',
            },
          }),
        ).rejects.toThrow('Invalid skill.slug');
        await expect(
          deleteManagedSkill(config, { skill: { slug } }),
        ).rejects.toThrow('Invalid skill.slug');
        await expect(
          setManagedSkillEnabled(config, {
            skill: { slug, enabled: false },
          }),
        ).rejects.toThrow('Invalid skill.slug');
      }
      expect(downloadSkillMock).not.toHaveBeenCalled();
      await expect(fs.readFile(sentinel, 'utf8')).resolves.toContain('keep');
    } finally {
      await fs.rm(tempHome, { recursive: true, force: true });
    }
  });

  // 【補足】差し替え用の一時成果物と同じ形の slug はインストール拒否、似ているが形の違う名前
  // （'-extra' 付きや区切りが '-'）は許可されることを検証する（判定が広すぎないことの確認）。
  it('rejects artifact-shaped slugs reserved by the reinstall swap', async () => {
    const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-skill-'));
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(tempHome);
    const config = configWith(managerFor('unused'));

    try {
      // Names shaped exactly like the swap artifacts
      // (`<slug>.backup-<pid>-<timestamp>` / `.installing-...`) are
      // skipped by the skill loaders, so installing them must fail loudly
      // instead of reporting success for a skill that never loads.
      //
      // 日本語
      // 差し替えの一時成果物（`<slug>.backup-<pid>-<timestamp>` / `.installing-...`）とまったく同じ形の名前は
      // スキルローダーに読み飛ばされるので、そのインストールは、決して読み込まれないスキルについて
      // 成功を報告するのではなく、はっきり失敗させなければならない。
      for (const slug of ['foo.backup-1-2', 'foo.installing-12345-67890']) {
        await expect(
          installManagedSkill(config, {
            skill: {
              slug,
              sourceUrl:
                'https://github.com/anthropics/skills/blob/main/SKILL.md',
            },
          }),
        ).rejects.toThrow('Invalid skill.slug');
      }
      expect(downloadSkillMock).not.toHaveBeenCalled();
      await expect(fs.readdir(path.join(tempHome, 'skills'))).rejects.toThrow();

      for (const slug of ['foo.backup-1-2-extra', 'foo-backup-1-2']) {
        downloadSkillMock.mockResolvedValueOnce({
          skillContent: `---\nname: ${slug}\n---\nBody\n`,
          files: [
            {
              relativePath: 'SKILL.md',
              content: Buffer.from(`---\nname: ${slug}\n---\nBody\n`),
            },
          ],
        });

        await expect(
          installManagedSkill(configWith(managerFor(slug)), {
            skill: {
              slug,
              sourceUrl:
                'https://github.com/anthropics/skills/blob/main/SKILL.md',
            },
          }),
        ).resolves.toMatchObject({ slug, installed: true });
      }
    } finally {
      await fs.rm(tempHome, { recursive: true, force: true });
    }
  });
});
