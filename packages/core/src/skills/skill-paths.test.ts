/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: skills/skill-paths.ts の単体テスト。プロジェクトのスキル書き込み先を
// `.qwen/skills` 配下に限定する安全チェック（字句的なパス判定 isProjectSkillPath /
// assertProjectSkillPath と、シンボリックリンクを辿った脱出を防ぐ assertRealProjectSkillPath）を検証する。
// これらは自動スキル生成（memory/pending-skills.ts 等）がファイルを書く前のガードとして使われるため、
// ここが壊れるとプロジェクト外のファイルを書き換えられるセキュリティ上の穴になる。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assertProjectSkillPath,
  assertRealProjectSkillPath,
  getProjectSkillsRoot,
  isProjectSkillPath,
  sanitizeSkillName,
} from './skill-paths.js';

// 【補足】前半は実ファイルを作らない「字句的な判定」だけのテスト。projectRoot は架空のパスでよい。
describe('skill project paths', () => {
  const projectRoot = '/tmp/project';

  it('resolves the project skills root', () => {
    expect(getProjectSkillsRoot(projectRoot)).toBe(
      path.join(projectRoot, '.qwen', 'skills'),
    );
  });

  it('allows paths inside project .qwen/skills', () => {
    const skillPath = path.join(
      projectRoot,
      '.qwen',
      'skills',
      'my-skill',
      'SKILL.md',
    );
    expect(isProjectSkillPath(skillPath, projectRoot)).toBe(true);
    expect(() => assertProjectSkillPath(skillPath, projectRoot)).not.toThrow();
  });

  // 【補足】単純な startsWith 判定だと `.qwen/skills-evil` も `.qwen/skills` で始まるので通ってしまう。
  // 区切り文字（path.sep）込みで比較していることを確かめる回帰テスト。
  it('rejects sibling paths that merely share the prefix', () => {
    const sibling = path.join(projectRoot, '.qwen', 'skills-evil', 'SKILL.md');
    expect(isProjectSkillPath(sibling, projectRoot)).toBe(false);
    expect(() => assertProjectSkillPath(sibling, projectRoot)).toThrow(
      'Skills writes are restricted to',
    );
  });

  it('normalizes skill names', () => {
    // 【補足】前後空白の除去・小文字化・英数字以外を `-` に置換する正規化（'!' も '-' になる）。
    expect(sanitizeSkillName(' My Skill! ')).toBe('my-skill-');
  });
});

// 【補足】後半は一時ディレクトリに実際のシンボリックリンクを作り、realpath ベースの判定を検証する。
// 構成: tmpDir/project/.qwen/skills（スキルルート）と tmpDir/outside（プロジェクト外）。
describe('assertRealProjectSkillPath – symlink traversal', () => {
  let tmpDir: string;
  let projectRoot: string;
  let skillsDir: string;
  let outsideDir: string;

  // 【補足】fs.mkdtemp で毎回ユニークな一時ディレクトリを作り、テスト間の干渉を防ぐ。afterEach で削除する。
  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'skill-symlink-'));
    projectRoot = path.join(tmpDir, 'project');
    skillsDir = path.join(projectRoot, '.qwen', 'skills');
    outsideDir = path.join(tmpDir, 'outside');
    await fs.mkdir(skillsDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('accepts a legitimate path inside skills dir', async () => {
    const target = path.join(skillsDir, 'my-skill', 'SKILL.md');
    // 【補足】`resolves.toBeUndefined()` は「Promise が例外なく完了した」ことの確認（戻り値は void）。
    await expect(
      assertRealProjectSkillPath(target, projectRoot),
    ).resolves.toBeUndefined();
  });

  it('rejects a path whose parent is a symlink pointing outside skills dir', async () => {
    // Create a symlink: .qwen/skills/escape -> ../../outside
    // シンボリックリンクを作成: .qwen/skills/escape -> ../../outside
    // 【補足】字句的には `.qwen/skills/escape/evil.md` なので通るが、実体はプロジェクト外。
    // evil.md は未作成なので、関数は存在する最も近い祖先（escape）の realpath で判定してブロックするはず。
    const symlinkPath = path.join(skillsDir, 'escape');
    await fs.symlink(outsideDir, symlinkPath);

    const target = path.join(symlinkPath, 'evil.md');
    await expect(
      assertRealProjectSkillPath(target, projectRoot),
    ).rejects.toThrow('symlink traversal detected');
  });

  it('accepts a path where skills root itself is a symlink to a safe dir', async () => {
    // skills dir → realSkills (still inside project)
    // スキルディレクトリ → realSkills（リンク先もプロジェクト内）
    // 【補足】スキルルート自体がリンクである正当な構成は誤検知しないこと（ルートも realpath で比較する）を確認する。
    const realSkills = path.join(projectRoot, '.qwen', 'real-skills');
    await fs.mkdir(realSkills, { recursive: true });
    await fs.rm(skillsDir, { recursive: true });
    await fs.symlink(realSkills, skillsDir);

    const target = path.join(skillsDir, 'my-skill', 'SKILL.md');
    await expect(
      assertRealProjectSkillPath(target, projectRoot),
    ).resolves.toBeUndefined();
  });
});
