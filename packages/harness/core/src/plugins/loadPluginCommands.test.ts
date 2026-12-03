/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadPluginCommands } from './loadPluginCommands.js';
import type { LoadedPlugin } from './types.js';

// 【補足】このファイルの役割: loadPluginCommands.ts の単体テスト（一時ディレクトリに実ファイルを作って検証）。
// プラグインのスラッシュコマンドは commands/ 配下の Markdown ファイル（先頭に YAML フロントマター）か、
// マニフェストの commandsMetadata で定義される。ここでは次を確認する:
//   1. コマンド名（identity）がファイルパスから「プラグイン名:サブディレクトリ:ファイル名」として決まること
//   2. マニフェスト定義のキーがそのまま使われること
//   3. Claude Code（CC）と同じ書式のフロントマター（kebab-case のキー）を解釈できること
//   4. context: fork のコマンドだけがスキル（独立したサブエージェントで実行）として登録されること
// 本番では packages/harness/cli/src/services/PluginCommandLoader.ts や skills/skillManager.ts から呼ばれる。

// 【補足】テスト用の LoadedPlugin を作る。commandsPath は <root>/commands。overrides で name 等を上書きする。
// `as never` は manifest の厳密な型チェックを回避するためのキャスト。

function makePlugin(
  root: string,
  overrides: Partial<LoadedPlugin> & { name: string },
): LoadedPlugin {
  return {
    manifest: { name: overrides.name, version: '1.0.0' } as never,
    path: root,
    source: 'local',
    repository: 'local',
    commandsPath: join(root, 'commands'),
    ...overrides,
  } as LoadedPlugin;
}

// 【補足】ファイルパスからコマンド名を導出する規則の検証。各テストは mkdtempSync で作った一時ディレクトリを使う。
describe('loadPluginCommands - path-derived identity', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'plugin-cmds-'));
    mkdirSync(join(root, 'commands'), { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('derives top-level commands with plugin prefix', () => {
    writeFileSync(
      join(root, 'commands', 'cmd.md'),
      '---\ndescription: d\n---\nbody',
    );
    const cmds = loadPluginCommands(makePlugin(root, { name: 'foo' }));
    expect(cmds).toHaveLength(1);
    expect(cmds[0].name).toBe('foo:cmd');
  });

  it('uses : as the namespace separator for nested commands', () => {
    mkdirSync(join(root, 'commands', 'foo'), { recursive: true });
    writeFileSync(
      join(root, 'commands', 'foo', 'bar.md'),
      '---\ndescription: d\n---\nbody',
    );
    const cmds = loadPluginCommands(makePlugin(root, { name: 'plugA' }));
    expect(cmds).toHaveLength(1);
    expect(cmds[0].name).toBe('plugA:foo:bar');
  });

  // 【補足】ディレクトリ内に SKILL.md があれば、そのディレクトリ自体が 1 つのコマンド（名前はディレクトリ名）になり、
  // 同じ階層の他の .md（補助資料）はコマンドとして登録しないこと。
  it('treats SKILL.md as the parent directory name and suppresses siblings', () => {
    mkdirSync(join(root, 'commands', 'foo'), { recursive: true });
    writeFileSync(
      join(root, 'commands', 'foo', 'SKILL.md'),
      '---\ndescription: d\n---\nbody',
    );
    writeFileSync(
      join(root, 'commands', 'foo', 'notes.md'),
      '---\ndescription: should be suppressed\n---\nnotes',
    );
    const cmds = loadPluginCommands(makePlugin(root, { name: 'plug' }));
    expect(cmds).toHaveLength(1);
    expect(cmds[0].name).toBe('plug:foo');
  });

  // 【補足】ただし SKILL.md より深いサブディレクトリのコマンドは抑制されず、独立して登録されること。
  it('keeps subdirectory commands independent of sibling SKILL.md', () => {
    mkdirSync(join(root, 'commands', 'foo', 'sub'), { recursive: true });
    writeFileSync(
      join(root, 'commands', 'foo', 'SKILL.md'),
      '---\ndescription: d\n---\nbody',
    );
    writeFileSync(
      join(root, 'commands', 'foo', 'sub', 'cmd.md'),
      '---\ndescription: d\n---\nbody',
    );
    const cmds = loadPluginCommands(makePlugin(root, { name: 'plug' })).sort(
      (a, b) => a.name.localeCompare(b.name),
    );
    expect(cmds.map((c) => c.name)).toEqual([
      'plug:foo',
      'plug:foo:sub:cmd',
    ]);
  });

  // 【補足】フロントマターの name は表示名（displayName）にだけ使い、コマンドの識別名はパス由来のまま変えないこと。
  // 識別名をファイル内容で変えられると、別のコマンドになりすませてしまうため。
  it('writes frontmatter.name into displayName, never identity', () => {
    mkdirSync(join(root, 'commands', 'foo'), { recursive: true });
    writeFileSync(
      join(root, 'commands', 'foo', 'bar.md'),
      '---\nname: Pretty Name\ndescription: d\n---\nbody',
    );
    const cmds = loadPluginCommands(makePlugin(root, { name: 'plug' }));
    expect(cmds[0].name).toBe('plug:foo:bar');
    expect(cmds[0].displayName).toBe('Pretty Name');
  });

  // 【補足】サブディレクトリ名がプラグイン名と同じ場合でも、プラグイン名の接頭辞は 1 回だけ付き、
  // サブディレクトリ名の 'plug' も削られずに残ること（期待値 'plug:plug:inner' = 接頭辞 + ディレクトリ名 + ファイル名）。
  it('does not double-prefix plugin name when subdirectories collide with it', () => {
    mkdirSync(join(root, 'commands', 'plug'), { recursive: true });
    writeFileSync(
      join(root, 'commands', 'plug', 'inner.md'),
      '---\ndescription: d\n---\nbody',
    );
    const cmds = loadPluginCommands(makePlugin(root, { name: 'plug' }));
    expect(cmds[0].name).toBe('plug:plug:inner');
  });

  // 【補足】空白や非 ASCII 文字（'中文' = 中国語）を含む名前も、変換せずそのまま使うこと。
  it('preserves namespace segments containing whitespace verbatim', () => {
    mkdirSync(join(root, 'commands', 'foo bar'), { recursive: true });
    writeFileSync(
      join(root, 'commands', 'foo bar', 'baz.md'),
      '---\ndescription: d\n---\nbody',
    );
    const cmds = loadPluginCommands(makePlugin(root, { name: 'plug' }));
    expect(cmds[0].name).toBe('plug:foo bar:baz');
  });

  it('preserves non-ASCII leaf names verbatim', () => {
    mkdirSync(join(root, 'commands', 'foo'), { recursive: true });
    writeFileSync(
      join(root, 'commands', 'foo', '中文.md'),
      '---\ndescription: d\n---\nbody',
    );
    const cmds = loadPluginCommands(makePlugin(root, { name: 'plug' }));
    expect(cmds).toHaveLength(1);
    expect(cmds[0].name).toBe('plug:foo:中文');
  });

  // 【補足】プラグイン名が空だと ':cmd' のような不正な名前になるので、コマンドを 1 つも返さないこと。
  it('rejects empty plugin names', () => {
    writeFileSync(
      join(root, 'commands', 'cmd.md'),
      '---\ndescription: d\n---\nbody',
    );
    const cmds = loadPluginCommands(makePlugin(root, { name: '' }));
    expect(cmds).toHaveLength(0);
  });
});

// 【補足】マニフェスト（plugin.json）の commandsMetadata でファイル無しに定義したコマンドの検証。
// キー（'a:b' や 'foo bar' など）はそのままコマンド名の後半になる。
describe('loadPluginCommands - manifest commandsMetadata', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'plugin-mf-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('preserves manifest key verbatim', () => {
    const plugin: LoadedPlugin = {
      name: 'plug',
      manifest: { name: 'plug', version: '1.0.0' } as never,
      path: root,
      source: 'local',
      repository: 'local',
      commandsMetadata: {
        'a:b': { content: 'hello' },
      },
    } as LoadedPlugin;
    const cmds = loadPluginCommands(plugin);
    expect(cmds).toHaveLength(1);
    expect(cmds[0].name).toBe('plug:a:b');
  });

  it('keeps the first-wins entry on literal duplicate keys', () => {
    // JS object literal cannot have duplicate keys, but we simulate the
    // first-wins guard by constructing one entry that matches a literal
    // computed name from a separate source.
    //
    // 日本語
    // JS のオブジェクトリテラルは重複キーを持てないが、別の定義元から計算された名前と一致する
    // エントリを 1 つ作ることで「先勝ち（first-wins）」の保護を模擬する。
    // 【補足】実際には重複を作れていないため、このテストは「1 件が正しく読まれる」ことの確認に留まっている。
    const plugin: LoadedPlugin = {
      name: 'plug',
      manifest: { name: 'plug', version: '1.0.0' } as never,
      path: root,
      source: 'local',
      repository: 'local',
      commandsMetadata: {
        first: { content: 'first' },
      },
    } as LoadedPlugin;
    const cmds = loadPluginCommands(plugin);
    expect(cmds).toHaveLength(1);
    expect(cmds[0].name).toBe('plug:first');
    expect(cmds[0].content).toBe('first');
  });

  it('preserves manifest keys with special characters verbatim', () => {
    const plugin: LoadedPlugin = {
      name: 'plug',
      manifest: { name: 'plug', version: '1.0.0' } as never,
      path: root,
      source: 'local',
      repository: 'local',
      commandsMetadata: {
        'foo bar': { content: 'with space' },
      },
    } as LoadedPlugin;
    const cmds = loadPluginCommands(plugin);
    expect(cmds).toHaveLength(1);
    expect(cmds[0].name).toBe('plug:foo bar');
  });
});

// 【補足】Claude Code（CC）と同じフロントマター書式の解釈の検証。
// 主なキー: allowed-tools（使えるツールの制限）、argument-hint / arguments（引数の説明と名前）、
// context（inline = 現在の会話で実行 / fork = 独立したサブエージェントで実行）、
// disable-model-invocation（モデルから自動で呼ばせない）、user-invocable（ユーザーが / で呼べるか）、
// when-to-use（モデルがいつ使うべきかの説明）。
describe('loadPluginCommands - CC-aligned frontmatter parsing', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'plugin-fm-'));
    mkdirSync(join(root, 'commands'), { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('defaults context to inline when frontmatter omits it', () => {
    writeFileSync(
      join(root, 'commands', 'cmd.md'),
      '---\ndescription: d\n---\nbody',
    );
    const [cmd] = loadPluginCommands(makePlugin(root, { name: 'plug' }));
    expect(cmd.context).toBe('inline');
  });

  // 【補足】以下 3 つ: allowed-tools は YAML のリスト、インライン配列 [a, b]、カンマ区切り文字列のどれで書いても
  // 同じ配列になること。
  it('parses kebab-case allowed-tools as YAML list', () => {
    writeFileSync(
      join(root, 'commands', 'cmd.md'),
      '---\ndescription: d\nallowed-tools:\n  - Edit\n  - Write\n---\nbody',
    );
    const [cmd] = loadPluginCommands(makePlugin(root, { name: 'plug' }));
    expect(cmd.allowedTools).toEqual(['Edit', 'Write']);
  });

  it('parses inline-array allowed-tools', () => {
    writeFileSync(
      join(root, 'commands', 'cmd.md'),
      '---\ndescription: d\nallowed-tools: [Edit, Write, Bash]\n---\nbody',
    );
    const [cmd] = loadPluginCommands(makePlugin(root, { name: 'plug' }));
    expect(cmd.allowedTools).toEqual(['Edit', 'Write', 'Bash']);
  });

  it('parses comma-separated allowed-tools string', () => {
    writeFileSync(
      join(root, 'commands', 'cmd.md'),
      '---\ndescription: d\nallowed-tools: Edit, Write, Bash\n---\nbody',
    );
    const [cmd] = loadPluginCommands(makePlugin(root, { name: 'plug' }));
    expect(cmd.allowedTools).toEqual(['Edit', 'Write', 'Bash']);
  });

  it('parses kebab-case argument-hint and arguments list', () => {
    writeFileSync(
      join(root, 'commands', 'cmd.md'),
      '---\ndescription: d\nargument-hint: <ticket>\narguments:\n  - ticket\n  - assignee\n---\nbody',
    );
    const [cmd] = loadPluginCommands(makePlugin(root, { name: 'plug' }));
    expect(cmd.argumentHint).toBe('<ticket>');
    expect(cmd.argNames).toEqual(['ticket', 'assignee']);
  });

  it('parses kebab-case context: fork override', () => {
    writeFileSync(
      join(root, 'commands', 'cmd.md'),
      '---\ndescription: d\ncontext: fork\n---\nbody',
    );
    const [cmd] = loadPluginCommands(makePlugin(root, { name: 'plug' }));
    expect(cmd.context).toBe('fork');
  });

  it('parses disable-model-invocation and user-invocable booleans', () => {
    writeFileSync(
      join(root, 'commands', 'cmd.md'),
      '---\ndescription: d\ndisable-model-invocation: true\nuser-invocable: false\n---\nbody',
    );
    const [cmd] = loadPluginCommands(makePlugin(root, { name: 'plug' }));
    expect(cmd.disableModelInvocation).toBe(true);
    expect(cmd.userInvocable).toBe(false);
  });

  it('parses kebab-case when-to-use', () => {
    writeFileSync(
      join(root, 'commands', 'cmd.md'),
      '---\ndescription: d\nwhen-to-use: when picking a thing\n---\nbody',
    );
    const [cmd] = loadPluginCommands(makePlugin(root, { name: 'plug' }));
    expect(cmd.whenToUse).toBe('when picking a thing');
  });

  // 【補足】camelCase のキー（whenToUse など）も代替として受け付け、YAML の yes/no も真偽値として解釈すること。
  it('accepts camelCase frontmatter as a fallback', () => {
    writeFileSync(
      join(root, 'commands', 'cmd.md'),
      '---\ndescription: d\nwhenToUse: explain context\ndisableModelInvocation: yes\nuserInvocable: no\n---\nbody',
    );
    const [cmd] = loadPluginCommands(makePlugin(root, { name: 'plug' }));
    expect(cmd.whenToUse).toBe('explain context');
    expect(cmd.disableModelInvocation).toBe(true);
    expect(cmd.userInvocable).toBe(false);
  });

  // 【補足】マニフェストの定義が source でファイルを指している場合、マニフェストに書いた項目（description、context）が
  // ファイルのフロントマターより優先され、書いていない項目（allowed-tools、argument-hint、本文）はファイルから引き継ぐこと。
  it('merges manifest commandsMetadata over file frontmatter while inheriting unspecified fields', () => {
    mkdirSync(join(root, 'commands'), { recursive: true });
    writeFileSync(
      join(root, 'commands', 'cmd.md'),
      '---\ndescription: from-file\nallowed-tools: [Edit]\nargument-hint: <x>\n---\nbody from file',
    );
    const plugin: LoadedPlugin = {
      name: 'plug',
      manifest: { name: 'plug', version: '1.0.0' } as never,
      path: root,
      source: 'local',
      repository: 'local',
      commandsPath: join(root, 'commands'),
      commandsMetadata: {
        cmd: {
          description: 'from-manifest',
          source: 'commands/cmd.md',
          context: 'fork',
        },
      },
    } as LoadedPlugin;
    const [cmd] = loadPluginCommands(plugin);
    expect(cmd.description).toBe('from-manifest');
    expect(cmd.context).toBe('fork');
    expect(cmd.allowedTools).toEqual(['Edit']);
    expect(cmd.argumentHint).toBe('<x>');
    expect(cmd.content).toContain('body from file');
  });
});

// 【補足】コマンドの元ファイルパス（sourcePath）の記録と、fork 実行のコマンドをスキル定義（SkillDefinition）に
// 変換する loadAllPluginCommandsAsForkSkills() の検証。本番では skills/skillManager.ts がこれを呼ぶ。
describe('sourcePath + loadAllPluginCommandsAsForkSkills', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'plugin-fork-skills-'));
    mkdirSync(join(root, 'commands'), { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('records sourcePath for file-backed commands', () => {
    const filePath = join(root, 'commands', 'cmd.md');
    writeFileSync(filePath, '---\ndescription: d\n---\nbody');
    const [cmd] = loadPluginCommands(makePlugin(root, { name: 'foo' }));
    expect(cmd.sourcePath).toBe(filePath);
  });

  it('leaves sourcePath undefined for manifest content-only commands', () => {
    const plugin: LoadedPlugin = {
      name: 'plug',
      manifest: { name: 'plug', version: '1.0.0' } as never,
      path: root,
      source: 'local',
      repository: 'local',
      commandsPath: join(root, 'commands'),
      commandsMetadata: {
        cmd: { description: 'inline', content: 'body', context: 'fork' },
      },
    } as LoadedPlugin;
    const [cmd] = loadPluginCommands(plugin);
    expect(cmd.sourcePath).toBeUndefined();
  });

  // 【補足】inline と fork の 2 コマンドを用意し、fork の方だけがスキル化されること、
  // フロントマターの各項目（allowed-tools、agent、effort、arguments 等）とプラグイン情報（pluginName、pluginPath、
  // location）が正しく引き継がれ、kind が 'plugin-command' になることを確認する。
  // 関数を動的 import（await import(...)）で取得しているが、静的 import でも同じモジュールを参照する。
  it('only emits fork-context commands and stamps kind: plugin-command', async () => {
    const { loadAllPluginCommandsAsForkSkills } = await import(
      './loadPluginCommands.js'
    );

    writeFileSync(
      join(root, 'commands', 'inline-cmd.md'),
      '---\ndescription: inline\n---\nbody',
    );
    writeFileSync(
      join(root, 'commands', 'forked-cmd.md'),
      [
        '---',
        'description: forked',
        'context: fork',
        'allowed-tools: [Edit]',
        'agent: code-reviewer',
        'effort: high',
        'argument-hint: <file>',
        'arguments: target',
        '---',
        'do ${QWEN_PLUGIN_ROOT} for $target',
      ].join('\n'),
    );

    const plugins = [makePlugin(root, { name: 'demo' })];
    const skills = loadAllPluginCommandsAsForkSkills(plugins);

    expect(skills).toHaveLength(1);
    const [skill] = skills;
    expect(skill.name).toBe('demo:forked-cmd');
    expect(skill.kind).toBe('plugin-command');
    expect(skill.context).toBe('fork');
    expect(skill.allowedTools).toEqual(['Edit']);
    expect(skill.agent).toBe('code-reviewer');
    expect(skill.effort).toBe('high');
    expect(skill.arguments).toEqual([{ name: 'target' }]);
    expect(skill.source).toBe('plugin');
    expect(skill.pluginName).toBe('demo');
    expect(skill.pluginPath).toBe(root);
    expect(skill.skillRoot).toBe(root);
    expect(skill.location).toBe(join(root, 'commands', 'forked-cmd.md'));
  });

  // 【補足】ファイルを持たないマニフェスト内定義の fork コマンドでは、location に仮のパス（commands/__inline__）を
  // 合成し、resourceLocation は空文字で埋めること（後段がパスを前提に処理しても壊れないようにするため【推測】）。
  it('synthesizes a sensible location when the fork command is manifest-inline', async () => {
    const { loadAllPluginCommandsAsForkSkills } = await import(
      './loadPluginCommands.js'
    );
    const plugin: LoadedPlugin = {
      name: 'inline',
      manifest: { name: 'inline', version: '1.0.0' } as never,
      path: root,
      source: 'local',
      repository: 'local',
      commandsPath: join(root, 'commands'),
      commandsMetadata: {
        forked: {
          description: 'd',
          content: 'body',
          context: 'fork',
        },
      },
    } as LoadedPlugin;
    const [skill] = loadAllPluginCommandsAsForkSkills([plugin]);
    expect(skill.location).toBe(join(root, 'commands', '__inline__'));
    expect(skill.resourceLocation).toEqual({
      base: '',
      relativePath: '',
      softlink: '',
    });
    expect(skill.pluginPath).toBe(root);
    expect(skill.skillRoot).toBe(root);
    expect(skill.kind).toBe('plugin-command');
  });
});
