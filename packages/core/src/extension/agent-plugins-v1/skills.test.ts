/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadAgentPluginSkills, parseAgentPluginSkill } from './skills.js';

// 【補足】このファイルの役割: Agent Plugins v1 形式のプラグインに含まれるスキル
// （<pluginRoot>/skills/<名前>/SKILL.md）を読み込む
// packages/core/src/extension/agent-plugins-v1/skills.ts の単体テスト。
// loadAgentPluginSkills() は packages/core/src/extension/extensionManager.ts から呼ばれ、
// onError コールバックで「スキルが無い」と「検出に失敗した」を区別して呼び出し側へ伝える。
// テストは一時ディレクトリに SKILL.md（YAML フロントマター + 本文）を実際に作成して検証する。

describe('Agent Plugins v1 skills', () => {
  let pluginRoot: string;

  beforeEach(() => {
    pluginRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-plugin-'));
  });

  // 【補足】vi.spyOn で差し替えた fs.promises.readdir を元に戻し、一時ファイルを削除する。
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(pluginRoot, { recursive: true, force: true });
    fs.rmSync(`${pluginRoot}-outside-skill.md`, { force: true });
  });

  // 【補足】skills/ 直下のディレクトリのスキルだけが読み込まれることを確認する。
  //   - bad-name: フロントマターの name がディレクトリ名と一致しないので除外
  //   - container/nested: skills/ の孫ディレクトリなので探索対象外
  // また allowed-tools は検証はされるが SkillConfig の allowedTools には反映されない
  // （外部プラグインにツール権限を自己申告させない）ことも確認している。
  it('loads only valid direct-child Agent Skills', async () => {
    writeSkill(
      'direct',
      '---\nname: direct\ndescription: Direct skill\nallowed-tools: Read Bash(git:*)\n---\nDo work.',
    );
    writeSkill(
      'bad-name',
      '---\nname: mismatch\ndescription: Invalid\n---\nNo.',
    );
    writeSkill(
      path.join('container', 'nested'),
      '---\nname: nested\ndescription: Nested\n---\nNo.',
    );

    const skills = await loadAgentPluginSkills(pluginRoot);

    expect(skills).toHaveLength(1);
    expect(skills[0]).toMatchObject({
      name: 'direct',
      description: 'Direct skill',
      body: 'Do work.',
      level: 'extension',
    });
    expect(skills[0]?.allowedTools).toBeUndefined();
  });

  // 【補足】readdir が失敗した場合の扱いを 2 パターンで検証する（it.each はパラメータ化テスト）。
  //   - EACCES（権限エラー）: 検出失敗なので onError を 1 回呼ぶ
  //   - ENOENT（走査中に削除された）: 「スキルが無い」のと同じ扱いで onError は呼ばない
  // どちらも結果は空配列。`as const` で配列要素を文字列リテラル型として扱わせている。
  it.each(['EACCES', 'ENOENT'] as const)(
    'reports directory %s without treating removal as an incomplete scan',
    async (code) => {
      writeSkill(
        'direct',
        '---\nname: direct\ndescription: Direct skill\n---\nBody.',
      );
      const error = Object.assign(new Error(code), { code });
      vi.spyOn(fs.promises, 'readdir').mockRejectedValueOnce(error);
      const onError = vi.fn();
      expect(await loadAgentPluginSkills(pluginRoot, onError)).toEqual([]);
      expect(onError).toHaveBeenCalledTimes(code === 'ENOENT' ? 0 : 1);
    },
  );

  // 【補足】1 つのスキルのパース失敗（フロントマター無し）は onError で報告しつつ、
  // 他の正しいスキルの読み込みは続行することを確認する。
  it('reports a parse failure while keeping valid Agent Skills', async () => {
    writeSkill(
      'direct',
      '---\nname: direct\ndescription: Direct skill\n---\nBody.',
    );
    writeSkill('broken', 'invalid frontmatter');
    const onError = vi.fn();
    expect(
      (await loadAgentPluginSkills(pluginRoot, onError)).map(
        (skill) => skill.name,
      ),
    ).toEqual(['direct']);
    expect(onError).toHaveBeenCalledOnce();
  });

  // 【補足】Agent Skills 仕様の標準フィールド（license/compatibility/metadata/allowed-tools）を
  // 含む正しい SKILL.md はパースでき、allowed-tools を文字列ではなく YAML のリストで書くと例外になる。
  it('validates standard metadata fields', () => {
    const filePath = path.join(pluginRoot, 'skills', 'portable', 'SKILL.md');
    const valid =
      '---\nname: portable\ndescription: Portable skill\nlicense: Apache-2.0\ncompatibility: Qwen Code\nmetadata:\n  author: qwen\nallowed-tools: Read\n---\nBody';
    expect(parseAgentPluginSkill(valid, filePath)).toMatchObject({
      name: 'portable',
      description: 'Portable skill',
    });

    expect(() =>
      parseAgentPluginSkill(
        valid.replace('allowed-tools: Read', 'allowed-tools:\n  - Read'),
        filePath,
      ),
    ).toThrow('allowed-tools');
  });

  // 【補足】セキュリティ上の検証: SKILL.md がプラグイン外を指すシンボリックリンクなら読み込まず、
  // onError で報告する。Windows はシンボリックリンク作成に権限が要るためスキップ。
  it.runIf(process.platform !== 'win32')(
    'skips a skill whose manifest resolves outside the plugin',
    async () => {
      const outside = `${pluginRoot}-outside-skill.md`;
      fs.writeFileSync(
        outside,
        '---\nname: escape\ndescription: Escape\n---\nNo.',
      );
      const skillDir = path.join(pluginRoot, 'skills', 'escape');
      fs.mkdirSync(skillDir, { recursive: true });
      fs.symlinkSync(outside, path.join(skillDir, 'SKILL.md'));

      const onError = vi.fn();
      expect(await loadAgentPluginSkills(pluginRoot, onError)).toEqual([]);
      expect(onError).toHaveBeenCalledOnce();
      fs.rmSync(outside, { force: true });
    },
  );

  // 【補足】skills/<name>/SKILL.md を作成するヘルパー（name にはサブパスも渡せる）。
  function writeSkill(name: string, content: string): void {
    const skillDir = path.join(pluginRoot, 'skills', name);
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), content);
  }
});
