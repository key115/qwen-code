/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SkillCommandLoader.ts の単体テスト。SkillCommandLoader は、ユーザー
// （~/.qwen/skills）・プロジェクト（<project>/.qwen/skills）・拡張機能が提供するスキル（SKILL.md）を
// /<スキル名> のスラッシュコマンドへ変換するローダー（同梱スキルは別の BundledSkillLoader が担当）。
// 主な検証観点:
// 1. どのレベルのスキルをどう一覧に出すか（bare モード、skills.disabled、拡張スキルの名前修飾）
// 2. 実行時の結果（submit_prompt、引数ファイル、allowedTools の権限付与、frontmatter フック登録）
// 3. セキュリティ: プロジェクトスキルの allowedTools は信頼済みフォルダでのみ付与し、trustGated で付与する
// 4. recordAutoSkillCommandUsage(): プロジェクトスキルの使用記録（Auto Skill のキュレーター用）。
//    ui/hooks/slashCommandProcessor.ts からスキル実行時に呼ばれる
// SkillManager・PermissionManager・HookSystem はモック、core の recordAutoSkillUsage も差し替えている。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  recordAutoSkillCommandUsage,
  SkillCommandLoader,
} from './SkillCommandLoader.js';
import { skillArgsPath, writeSkillArgs } from './skill-args-file.js';
import { existsSync, mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CommandKind, type CommandContext } from '../ui/commands/types.js';
import {
  buildSkillLlmContent,
  type Config,
  type SkillConfig,
} from '@qwen-code/qwen-code-core';

// 【補足】core の recordAutoSkillUsage（スキル使用履歴をディスクに永続化する関数）だけをモックに差し替え、
// 呼ばれたか・どんな引数かを検証する。vi.hoisted は vi.mock のファクトリより前に変数を用意するため。
const recordAutoSkillUsageMock = vi.hoisted(() => vi.fn());
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/qwen-code-core')>()),
  recordAutoSkillUsage: recordAutoSkillUsageMock,
}));

// 【補足】テスト用スキル設定（既定はユーザーレベルの my-skill）を作るヘルパーと、
// 期待するプロンプト本文を本番同様に buildSkillLlmContent で組み立てるヘルパー。
function makeSkill(overrides: Partial<SkillConfig> = {}): SkillConfig {
  return {
    name: 'my-skill',
    description: 'My skill description',
    level: 'user',
    filePath: '/tmp/qwen-test/skills/my-skill/SKILL.md',
    body: 'Skill body content.',
    ...overrides,
  };
}

function makeSkillPrompt(body: string): string {
  return buildSkillLlmContent('/tmp/qwen-test/skills/my-skill', body);
}

describe('SkillCommandLoader', () => {
  let mockConfig: Config;
  let mockSkillManager: { listSkills: ReturnType<typeof vi.fn> };
  let mockAddSessionAllowRule: ReturnType<typeof vi.fn>;
  let mockAddSessionHook: ReturnType<typeof vi.fn>;
  let mockSessionHooksManager: {
    addSessionHook: ReturnType<typeof vi.fn>;
    getHooksForEvent: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockAddSessionHook = vi.fn();
    mockSessionHooksManager = {
      addSessionHook: mockAddSessionHook,
      getHooksForEvent: vi.fn().mockReturnValue([]),
    };
    mockSkillManager = {
      listSkills: vi.fn().mockResolvedValue([]),
    };
    mockAddSessionAllowRule = vi.fn();
    mockConfig = {
      getSkillManager: vi.fn().mockReturnValue(mockSkillManager),
      getBareMode: vi.fn().mockReturnValue(false),
      getProjectRoot: vi.fn().mockReturnValue('/test/project'),
      getAutoSkillEnabled: vi.fn().mockReturnValue(true),
      getPermissionManager: vi
        .fn()
        .mockReturnValue({ addSessionAllowRule: mockAddSessionAllowRule }),
      isExplicitlyTrustedFolder: vi.fn().mockReturnValue(true),
      // SkillCommandLoader filters via this. Default to empty so existing
      // assertions about "all skills surface" stay true; per-test cases
      // override to verify the filter behavior.
      //
      // 日本語
      // SkillCommandLoader はこれで絞り込む。既定は空にして「全スキルが一覧に出る」という既存の
      // アサーションが成り立つようにし、絞り込みの動作を検証するテストでは個別に上書きする。
      // 【補足】下の isSkillEnabled も getDisabledSkillNames を参照するよう実装し、両者の結果を一致させている。
      getDisabledSkillNames: vi.fn().mockReturnValue(new Set<string>()),
      isSkillEnabled: vi.fn(
        (skill: SkillConfig) =>
          !mockConfig.getDisabledSkillNames().has(skill.name.toLowerCase()),
      ),
      getSessionId: vi.fn().mockReturnValue('session-1'),
      getHookSystem: vi.fn().mockReturnValue({
        getSessionHooksManager: () => mockSessionHooksManager,
      }),
    } as unknown as Config;
  });

  const signal = new AbortController().signal;

  // 【補足】ツール実行サンドボックスが有効なときはスキルコマンドを 'not yet supported' エラーで拒否し、
  // その前に副作用を一切起こさないことを検証する（BundledSkillLoader.test.ts の同名テストと同じ趣旨）:
  // .qwen を作らない、既存の引数ファイルを消さない/上書きしない、使用記録・権限付与・フック登録をしない。
  it('rejects sandbox skill invocation before side effects or argument writes and removal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sandbox-skill-command-'));
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      mockConfig.getShellExecutionSandbox = vi.fn().mockReturnValue({
        filesystem: 'read-only',
      });
      const skill = makeSkill({ level: 'project', allowedTools: ['Edit'] });
      mockSkillManager.listSkills.mockImplementation(({ level }) =>
        Promise.resolve(level === 'project' ? [skill] : []),
      );
      const [command] = await new SkillCommandLoader(mockConfig).loadCommands(
        signal,
      );
      const invoke = (args: string) =>
        command.action!(
          { invocation: { raw: `/my-skill ${args}`, args } } as never,
          args,
        );
      expect(await invoke('payload')).toMatchObject({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('not yet supported'),
      });
      expect(existsSync(join(dir, '.qwen'))).toBe(false);
      writeSkillArgs('my-skill', 'prior authority');
      await invoke('');
      expect(readFileSync(skillArgsPath('my-skill'), 'utf8')).toBe(
        'prior authority',
      );
      await recordAutoSkillCommandUsage(mockConfig, command);
      expect(recordAutoSkillUsageMock).not.toHaveBeenCalled();
      expect(mockAddSessionAllowRule).not.toHaveBeenCalled();
      expect(mockAddSessionHook).not.toHaveBeenCalled();
    } finally {
      process.chdir(cwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】以下 3 テスト: config なし・SkillManager なし・bare モードでは空配列（bare では探索自体しない）。
  it('should return empty array when config is null', async () => {
    const loader = new SkillCommandLoader(null);
    expect(await loader.loadCommands(signal)).toEqual([]);
  });

  it('should return empty array when SkillManager is not available', async () => {
    const config = {
      getSkillManager: vi.fn().mockReturnValue(null),
      getBareMode: vi.fn().mockReturnValue(false),
    } as unknown as Config;
    const loader = new SkillCommandLoader(config);
    expect(await loader.loadCommands(signal)).toEqual([]);
  });

  it('should return empty array in bare mode', async () => {
    (mockConfig.getBareMode as ReturnType<typeof vi.fn>).mockReturnValue(true);
    const loader = new SkillCommandLoader(mockConfig);
    expect(await loader.loadCommands(signal)).toEqual([]);
    expect(mockSkillManager.listSkills).not.toHaveBeenCalled();
  });

  // 【補足】以下 3 テスト: argumentHint / userInvocable がコマンドへ引き継がれること（既定は userInvocable: true）。
  // listSkills の mockImplementation は level 引数を見て、'user' のときだけスキルを返すようにしている。
  it('should propagate argumentHint from skills to slash commands', async () => {
    const skill = makeSkill({ argumentHint: '[topic]' });
    mockSkillManager.listSkills.mockImplementation(
      ({ level }: { level: string }) =>
        Promise.resolve(level === 'user' ? [skill] : []),
    );

    const loader = new SkillCommandLoader(mockConfig);
    const commands = await loader.loadCommands(signal);

    expect(commands[0]?.argumentHint).toBe('[topic]');
  });

  it('should default skills to user-invocable slash commands', async () => {
    const skill = makeSkill();
    mockSkillManager.listSkills.mockImplementation(
      ({ level }: { level: string }) =>
        Promise.resolve(level === 'user' ? [skill] : []),
    );

    const loader = new SkillCommandLoader(mockConfig);
    const commands = await loader.loadCommands(signal);

    expect(commands[0]?.userInvocable).toBe(true);
  });

  it('should propagate userInvocable from skills to slash commands', async () => {
    const skill = makeSkill({ userInvocable: false });
    mockSkillManager.listSkills.mockImplementation(
      ({ level }: { level: string }) =>
        Promise.resolve(level === 'user' ? [skill] : []),
    );

    const loader = new SkillCommandLoader(mockConfig);
    const commands = await loader.loadCommands(signal);

    expect(commands[0]?.userInvocable).toBe(false);
    expect(commands[0]?.modelInvocable).toBe(true);
  });

  // 【補足】SkillManager にユーザー・プロジェクト・拡張の 3 レベルを問い合わせることを検証する
  // （'bundled' は BundledSkillLoader の担当なのでここでは問い合わせない）。
  it('should query user, project, and extension levels', async () => {
    const loader = new SkillCommandLoader(mockConfig);
    await loader.loadCommands(signal);
    expect(mockSkillManager.listSkills).toHaveBeenCalledWith({ level: 'user' });
    expect(mockSkillManager.listSkills).toHaveBeenCalledWith({
      level: 'project',
    });
    expect(mockSkillManager.listSkills).toHaveBeenCalledWith({
      level: 'extension',
    });
  });

  // 【補足】ユーザースキルのコマンド属性: kind=SKILL、source='skill-dir-command'、表示ラベル 'User'、
  // modelInvocable=true（モデルも Skill ツールで呼べる）。
  it('should load user skill as slash command with correct properties', async () => {
    const skill = makeSkill({ level: 'user' });
    mockSkillManager.listSkills.mockImplementation(
      ({ level }: { level: string }) =>
        Promise.resolve(level === 'user' ? [skill] : []),
    );

    const loader = new SkillCommandLoader(mockConfig);
    const commands = await loader.loadCommands(signal);

    expect(commands).toHaveLength(1);
    const cmd = commands[0];
    expect(cmd.name).toBe('my-skill');
    expect(cmd.description).toBe('My skill description');
    expect(cmd.kind).toBe(CommandKind.SKILL);
    expect(cmd.source).toBe('skill-dir-command');
    expect(cmd.sourceLabel).toBe('User');
    expect(cmd.sourceDetail).toBe('user');
    expect(cmd.modelInvocable).toBe(true);
  });

  it('does not propagate skill.priority to completionPriority', async () => {
    // Priority is scoped to the `/skills` listing only; slash-completion /
    // `/help` ordering should be independent of any skill's priority value.
    // priority は `/skills` 一覧だけに適用される。スラッシュ補完や `/help` の並び順は、
    // スキルの priority 値とは無関係であるべき。
    const skill = makeSkill({ level: 'user', priority: 42 });
    mockSkillManager.listSkills.mockImplementation(
      ({ level }: { level: string }) =>
        Promise.resolve(level === 'user' ? [skill] : []),
    );

    const loader = new SkillCommandLoader(mockConfig);
    const commands = await loader.loadCommands(signal);

    expect(commands[0].completionPriority).toBeUndefined();
  });

  // 【補足】プロジェクトスキルは表示ラベル 'Project' になり、skillDetail.filePath を持つ。
  // さらに recordAutoSkillCommandUsage() がプロジェクトルートとスキル情報で使用記録を残すことも確認する。
  it('should load project skill with sourceLabel "Project"', async () => {
    const skill = makeSkill({ level: 'project' });
    mockSkillManager.listSkills.mockImplementation(
      ({ level }: { level: string }) =>
        Promise.resolve(level === 'project' ? [skill] : []),
    );

    const loader = new SkillCommandLoader(mockConfig);
    const commands = await loader.loadCommands(signal);

    expect(commands[0].sourceLabel).toBe('Project');
    expect(commands[0].sourceDetail).toBe('project');
    expect(commands[0].source).toBe('skill-dir-command');
    expect(commands[0].modelInvocable).toBe(true);
    expect(commands[0].skillDetail?.filePath).toBe(skill.filePath);

    await recordAutoSkillCommandUsage(mockConfig, commands[0]);
    expect(recordAutoSkillUsageMock).toHaveBeenCalledWith('/test/project', {
      name: 'my-skill',
      level: 'project',
      filePath: skill.filePath,
    });
  });

  // 【補足】以下 3 テスト: recordAutoSkillCommandUsage() の記録条件。
  // - Auto Skill 生成機能（getAutoSkillEnabled）が無効でも、使用記録（キュレーター用の利用統計）は残す
  // - 記録対象は「プロジェクトレベル かつ filePath があるスキル」だけ。ユーザーレベルや filePath なしは記録しない
  // - 永続化に失敗（例: ロック取得失敗 'lock busy'）しても例外を外に出さない（best-effort。warn ログのみ）
  //   呼び出し側は `void recordAutoSkillCommandUsage(...)` と待たずに呼ぶので、reject するとハンドルされない拒否になるため
  it('records curator usage while Auto Skill generation is disabled', async () => {
    vi.mocked(mockConfig.getAutoSkillEnabled).mockReturnValue(false);

    await recordAutoSkillCommandUsage(mockConfig, {
      name: 'my-skill',
      description: 'My skill',
      kind: CommandKind.SKILL,
      skillDetail: {
        name: 'my-skill',
        level: 'project',
        filePath: '/test/project/.qwen/skills/auto-skill-test/SKILL.md',
      },
    });

    expect(recordAutoSkillUsageMock).toHaveBeenCalledWith('/test/project', {
      name: 'my-skill',
      level: 'project',
      filePath: '/test/project/.qwen/skills/auto-skill-test/SKILL.md',
    });
  });

  it.each([
    {
      caseName: 'user-level skills',
      skillDetail: {
        name: 'my-skill',
        level: 'user',
        filePath: '/test/user/.qwen/skills/my-skill/SKILL.md',
      },
    },
    {
      caseName: 'skills without a file path',
      skillDetail: {
        name: 'my-skill',
        level: 'project',
      },
    },
  ])('does not record curator usage for $caseName', async ({ skillDetail }) => {
    await recordAutoSkillCommandUsage(mockConfig, {
      name: 'my-skill',
      description: 'My skill',
      kind: CommandKind.SKILL,
      skillDetail,
    });

    expect(recordAutoSkillUsageMock).not.toHaveBeenCalled();
  });

  it('keeps usage recording best-effort when persistence fails', async () => {
    recordAutoSkillUsageMock.mockRejectedValueOnce(new Error('lock busy'));

    await expect(
      recordAutoSkillCommandUsage(mockConfig, {
        name: 'my-skill',
        description: 'My skill',
        kind: CommandKind.SKILL,
        skillDetail: {
          name: 'my-skill',
          level: 'project',
          filePath: '/test/project/.qwen/skills/auto-skill-test/SKILL.md',
        },
      }),
    ).resolves.toBeUndefined();
  });

  // 【補足】プロジェクトスキル（リポジトリに置かれ、他人が書いた可能性がある）の allowedTools は、
  // 明示的に信頼されたフォルダ（isExplicitlyTrustedFolder）でのみセッション許可ルールとして付与する。
  // 未信頼のリポジトリをクローンしただけで 'Bash(curl *)' のような危険な許可が自動付与されるのを防ぐため。
  describe('project skill allowedTools require a trusted folder', () => {
    async function runProjectSkill(): Promise<void> {
      const skill = makeSkill({
        level: 'project',
        allowedTools: ['Bash(curl *)', 'Write'],
      });
      mockSkillManager.listSkills.mockImplementation(
        ({ level }: { level: string }) =>
          Promise.resolve(level === 'project' ? [skill] : []),
      );
      const loader = new SkillCommandLoader(mockConfig);
      const commands = await loader.loadCommands(signal);
      await commands[0].action!(
        { invocation: { raw: '/my-skill', args: '' } } as never,
        '',
      );
    }

    it('grants no session allow rules in an untrusted folder', async () => {
      vi.mocked(mockConfig.isExplicitlyTrustedFolder).mockReturnValue(false);
      await runProjectSkill();
      expect(mockAddSessionAllowRule).not.toHaveBeenCalled();
    });

    it('grants them in a trusted folder — marked trust-gated for the live revocation check', async () => {
      vi.mocked(mockConfig.isExplicitlyTrustedFolder).mockReturnValue(true);
      await runProjectSkill();
      expect(mockAddSessionAllowRule).toHaveBeenCalledTimes(2);
      // Exactly `{ trustGated: true }`: suspension keys solely off the
      // flag, so a `/my-skill`-invoked project skill whose grants shipped
      // ungated would silently escape the mid-session revocation.
      //
      // 日本語
      // 厳密に `{ trustGated: true }` であること。許可の一時停止はこのフラグだけを見て判断するので、
      // `/my-skill` で起動したプロジェクトスキルの許可がフラグなしで登録されると、セッション途中で
      // フォルダ信頼が取り消されても、その許可だけが黙って取り消しを免れてしまう。
      expect(mockAddSessionAllowRule).toHaveBeenNthCalledWith(
        1,
        'Bash(curl *)',
        { trustGated: true },
      );
      expect(mockAddSessionAllowRule).toHaveBeenNthCalledWith(2, 'Write', {
        trustGated: true,
      });
    });
  });

  // 【補足】以下 2 テスト: 実行結果のプロンプト。引数なしならスキル本文のみ、引数ありなら生の呼び出し文字列が
  // 付き、引数は .qwen/tmp 配下のファイルにも逐語的に書き出されて <skill-args> タグで本文に示される。
  it('should submit skill body as prompt', async () => {
    const skill = makeSkill();
    mockSkillManager.listSkills.mockImplementation(
      ({ level }: { level: string }) =>
        Promise.resolve(level === 'user' ? [skill] : []),
    );

    const loader = new SkillCommandLoader(mockConfig);
    const commands = await loader.loadCommands(signal);
    const result = await commands[0].action!(
      { invocation: { raw: '/my-skill', args: '' } } as never,
      '',
    );

    expect(result).toEqual({
      type: 'submit_prompt',
      content: [{ text: makeSkillPrompt('Skill body content.') }],
    });
  });

  it('should append raw invocation when args are provided', async () => {
    // The args file is written relative to the process's directory; without a
    // temp cwd this suite would write into the real repository.
    // 引数ファイルはプロセスのカレントディレクトリ基準で書かれる。一時 cwd を使わないと、
    // このテストが実リポジトリにファイルを書き込んでしまう。
    const dir = mkdtempSync(join(tmpdir(), 'skill-cmd-args-'));
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      const skill = makeSkill();
      mockSkillManager.listSkills.mockResolvedValue([skill]);

      const loader = new SkillCommandLoader(mockConfig);
      const commands = await loader.loadCommands(signal);
      const result = (await commands[0].action!(
        { invocation: { raw: '/my-skill hello', args: 'hello' } } as never,
        'hello',
      )) as { type: string; content: Array<{ text: string }> };

      expect(result.type).toBe('submit_prompt');
      const text = result.content[0].text;
      expect(text).toContain('/my-skill hello');

      // The arguments are written down for the skill to read, not transcribed
      // by the model. See BundledSkillLoader's tests for why.
      // 引数はモデルに書き写させるのではなく、CLI がファイルに書き出してスキルに読ませる。
      // 理由は BundledSkillLoader のテスト（'writes the arguments to a file the skill can read'）を参照。
      const path = skillArgsPath('my-skill');
      expect(readFileSync(path, 'utf8')).toBe('hello');
      expect(text).toContain('<skill-args>hello</skill-args>');
    } finally {
      process.chdir(cwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】スキル一覧の取得に失敗しても例外にせず空配列を返す（他のコマンドの読み込みを妨げないため）。
  it('should return empty array when listSkills throws', async () => {
    mockSkillManager.listSkills.mockRejectedValue(new Error('load failed'));
    const loader = new SkillCommandLoader(mockConfig);
    expect(await loader.loadCommands(signal)).toEqual([]);
  });

  // 【補足】拡張機能が提供するスキルのグループ。source は 'plugin-command'、表示ラベルは
  // 'Extension: <表示名>'（表示名がなければ拡張名、それもなければ 'unknown'）。
  // 拡張スキルは description か whenToUse（いつ使うかの説明）があるときだけモデルから呼べる
  // （説明がないとモデルが使いどころを判断できないため）。disableModelInvocation: true なら常に呼べない。
  describe('extension skills', () => {
    it('should be modelInvocable when description is present', async () => {
      const skill = makeSkill({
        level: 'extension',
        extensionName: 'superpowers-lab',
        extensionDisplayName: 'Superpowers Lab',
        description: 'Use tmux for interactive commands',
      });
      mockSkillManager.listSkills.mockImplementation(
        ({ level }: { level: string }) =>
          Promise.resolve(level === 'extension' ? [skill] : []),
      );

      const loader = new SkillCommandLoader(mockConfig);
      const commands = await loader.loadCommands(signal);

      expect(commands[0].modelInvocable).toBe(true);
      expect(commands[0].source).toBe('plugin-command');
      expect(commands[0].sourceLabel).toBe('Extension: Superpowers Lab');
      expect(commands[0].sourceDetail).toBe('extension');
      expect(commands[0].skillDetail).toMatchObject({
        extensionName: 'superpowers-lab',
      });
    });

    it('carries the authored spelling onto skillDetail so restriction matching sees both spellings', async () => {
      // Downstream (the session snapshot, commandRestrictionNames) matches
      // legacy bare settings entries through skillDetail.authoredName; if the
      // loader stops propagating it, a bare `slashCommands.disabled` entry
      // silently stops gating the qualified command.
      //
      // 日本語
      // 後段（セッションのスナップショットや commandRestrictionNames）は、旧来の修飾なしの設定エントリを
      // skillDetail.authoredName を通して照合する。ローダーがこれを引き継がなくなると、修飾なしの
      // `slashCommands.disabled` エントリ（例: 'tmux'）が、修飾されたコマンド（'superpowers-lab:tmux'）を
      // 黙って無効化できなくなってしまう。
      const skill = makeSkill({
        name: 'superpowers-lab:tmux',
        authoredName: 'tmux',
        level: 'extension',
        extensionName: 'superpowers-lab',
        description: 'Use tmux for interactive commands',
      });
      mockSkillManager.listSkills.mockImplementation(
        ({ level }: { level: string }) =>
          Promise.resolve(level === 'extension' ? [skill] : []),
      );

      const loader = new SkillCommandLoader(mockConfig);
      const commands = await loader.loadCommands(signal);

      expect(commands[0].skillDetail).toMatchObject({
        name: 'superpowers-lab:tmux',
        authoredName: 'tmux',
        extensionName: 'superpowers-lab',
      });
    });

    it('should be modelInvocable when whenToUse is present', async () => {
      const skill = makeSkill({
        level: 'extension',
        extensionName: 'superpowers-lab',
        description: '',
        whenToUse: 'Use when you need tmux',
      });
      mockSkillManager.listSkills.mockImplementation(
        ({ level }: { level: string }) =>
          Promise.resolve(level === 'extension' ? [skill] : []),
      );

      const loader = new SkillCommandLoader(mockConfig);
      const commands = await loader.loadCommands(signal);

      expect(commands[0].modelInvocable).toBe(true);
      expect(commands[0].sourceLabel).toBe('Extension: superpowers-lab');
    });

    it('should NOT be modelInvocable when description and whenToUse are absent', async () => {
      const skill = makeSkill({
        level: 'extension',
        extensionName: 'superpowers-lab',
        description: '',
        whenToUse: undefined,
      });
      mockSkillManager.listSkills.mockImplementation(
        ({ level }: { level: string }) =>
          Promise.resolve(level === 'extension' ? [skill] : []),
      );

      const loader = new SkillCommandLoader(mockConfig);
      const commands = await loader.loadCommands(signal);

      expect(commands[0].modelInvocable).toBe(false);
    });

    it('should NOT be modelInvocable when disableModelInvocation is true, even with description', async () => {
      const skill = makeSkill({
        level: 'extension',
        extensionName: 'superpowers-lab',
        description: 'Some description',
        disableModelInvocation: true,
      });
      mockSkillManager.listSkills.mockImplementation(
        ({ level }: { level: string }) =>
          Promise.resolve(level === 'extension' ? [skill] : []),
      );

      const loader = new SkillCommandLoader(mockConfig);
      const commands = await loader.loadCommands(signal);

      expect(commands[0].modelInvocable).toBe(false);
    });

    it('should use "Extension: unknown" as sourceLabel when extensionName is absent', async () => {
      const skill = makeSkill({ level: 'extension', description: 'foo' });
      mockSkillManager.listSkills.mockImplementation(
        ({ level }: { level: string }) =>
          Promise.resolve(level === 'extension' ? [skill] : []),
      );

      const loader = new SkillCommandLoader(mockConfig);
      const commands = await loader.loadCommands(signal);

      expect(commands[0].sourceLabel).toBe('Extension: unknown');
      expect(commands[0].sourceDetail).toBe('extension');
    });
  });

  // 【補足】ユーザー/プロジェクトスキルでも disableModelInvocation: true ならモデルからは呼べない（/ でのみ起動）。
  describe('user/project skill disableModelInvocation', () => {
    it('user skill with disableModelInvocation:true should NOT be modelInvocable', async () => {
      const skill = makeSkill({ level: 'user', disableModelInvocation: true });
      mockSkillManager.listSkills.mockImplementation(
        ({ level }: { level: string }) =>
          Promise.resolve(level === 'user' ? [skill] : []),
      );

      const loader = new SkillCommandLoader(mockConfig);
      const commands = await loader.loadCommands(signal);

      expect(commands[0].modelInvocable).toBe(false);
    });
  });

  // 【補足】3 レベルのスキルを ユーザー → プロジェクト → 拡張 の順にまとめて返すことを検証する。
  // この順序は CommandService の後勝ちルールに効く（同名なら後の拡張側が残る、または改名される）。
  it('should aggregate skills from all levels', async () => {
    mockSkillManager.listSkills.mockImplementation(
      ({ level }: { level: string }) => {
        if (level === 'user')
          return Promise.resolve([
            makeSkill({ name: 'user-skill', level: 'user' }),
          ]);
        if (level === 'project')
          return Promise.resolve([
            makeSkill({ name: 'proj-skill', level: 'project' }),
          ]);
        if (level === 'extension')
          return Promise.resolve([
            makeSkill({
              name: 'ext-skill',
              level: 'extension',
              description: 'foo',
            }),
          ]);
        return Promise.resolve([]);
      },
    );

    const loader = new SkillCommandLoader(mockConfig);
    const commands = await loader.loadCommands(signal);

    expect(commands).toHaveLength(3);
    expect(commands.map((c) => c.name)).toEqual([
      'user-skill',
      'proj-skill',
      'ext-skill',
    ]);
  });

  // 【補足】ユーザースキルの allowedTools は、実行時に trustGated: false のセッション許可ルールとして付与する
  // （ユーザー自身のホームディレクトリにあるスキルなのでフォルダ信頼に依存しない）。
  describe('allowedTools grant', () => {
    it('grants allowedTools as session allow rules when the command runs', async () => {
      const skill = makeSkill({
        level: 'user',
        allowedTools: ['Bash(git *)', 'Edit'],
      });
      mockSkillManager.listSkills.mockImplementation(
        ({ level }: { level: string }) =>
          Promise.resolve(level === 'user' ? [skill] : []),
      );

      const loader = new SkillCommandLoader(mockConfig);
      const commands = await loader.loadCommands(signal);
      await commands[0].action?.({} as CommandContext, '');

      expect(mockAddSessionAllowRule).toHaveBeenCalledTimes(2);
      expect(mockAddSessionAllowRule).toHaveBeenNthCalledWith(
        1,
        'Bash(git *)',
        {
          trustGated: false,
        },
      );
      expect(mockAddSessionAllowRule).toHaveBeenNthCalledWith(2, 'Edit', {
        trustGated: false,
      });
    });

    it('does not grant when the skill declares no allowedTools', async () => {
      const skill = makeSkill({ level: 'user' }); // no allowedTools （allowedTools を指定しない）
      mockSkillManager.listSkills.mockImplementation(
        ({ level }: { level: string }) =>
          Promise.resolve(level === 'user' ? [skill] : []),
      );

      const loader = new SkillCommandLoader(mockConfig);
      const commands = await loader.loadCommands(signal);
      await commands[0].action?.({} as CommandContext, '');

      expect(mockAddSessionAllowRule).not.toHaveBeenCalled();
    });
  });

  // 【補足】スキルの frontmatter に書かれた hooks を、/<スキル名> での起動時にセッションフックとして登録する
  // ことを検証するグループ（Issue #11067）。gateHooks は「Shell ツール実行前に gate.sh で可否を判定する」例。
  // 登録時、フックの env に QWEN_SKILL_ROOT（スキルのルートディレクトリ）が設定され、コマンド文字列中の
  // $QWEN_SKILL_ROOT から同梱スクリプトを参照できる。プロジェクトスキルのフックは trustGated で登録し、
  // 未信頼フォルダでは登録しない（許可ルールと同じセキュリティ方針）。
  describe('frontmatter hooks registration (#11067)', () => {
    const gateHooks = {
      PreToolUse: [
        {
          matcher: 'Shell',
          hooks: [
            { type: 'command', command: '$QWEN_SKILL_ROOT/scripts/gate.sh' },
          ],
        },
      ],
    } as unknown as SkillConfig['hooks'];

    // 【補足】指定スキルだけを（そのレベルで）返すようにして、読み込み → 引数なしで実行するヘルパー。
    async function runSkillCommand(skill: SkillConfig) {
      mockSkillManager.listSkills.mockImplementation(
        ({ level }: { level: string }) =>
          Promise.resolve(level === skill.level ? [skill] : []),
      );
      const loader = new SkillCommandLoader(mockConfig);
      const commands = await loader.loadCommands(signal);
      await commands[0].action?.({} as CommandContext, '');
    }

    it('registers the skill hooks when the user invokes it via /<skill-name>', async () => {
      // Regression: the slash-command path used to grant allowedTools but
      // never register hooks, so a skill's PreToolUse gate silently failed
      // open when the user started the skill by hand.
      //
      // 日本語
      // 回帰テスト: 以前はスラッシュコマンド経由だと allowedTools は付与するのにフックを登録しておらず、
      // ユーザーが手動でスキルを起動すると、スキルの PreToolUse ゲート（実行前チェック）が黙って
      // 素通し（fail open）になっていた。
      await runSkillCommand(
        makeSkill({
          level: 'user',
          skillRoot: '/skills/my-skill',
          hooks: gateHooks,
        }),
      );

      expect(mockAddSessionHook).toHaveBeenCalledTimes(1);
      expect(mockAddSessionHook).toHaveBeenCalledWith(
        'session-1',
        'PreToolUse',
        'Shell',
        expect.objectContaining({
          type: 'command',
          command: '$QWEN_SKILL_ROOT/scripts/gate.sh',
          env: expect.objectContaining({ QWEN_SKILL_ROOT: '/skills/my-skill' }),
        }),
        expect.objectContaining({ skillRoot: '/skills/my-skill' }),
      );
    });

    it("marks a project skill's hooks trust-gated", async () => {
      await runSkillCommand(
        makeSkill({
          level: 'project',
          filePath: '/repo/.qwen/skills/my-skill/SKILL.md',
          skillRoot: '/repo/.qwen/skills/my-skill',
          hooks: gateHooks,
        }),
      );

      expect(mockAddSessionHook).toHaveBeenCalledWith(
        'session-1',
        'PreToolUse',
        'Shell',
        expect.anything(),
        expect.objectContaining({ trustGated: true }),
      );
    });

    it('registers no hooks for a project skill in an untrusted folder', async () => {
      vi.mocked(mockConfig.isExplicitlyTrustedFolder).mockReturnValue(false);

      await runSkillCommand(
        makeSkill({
          level: 'project',
          filePath: '/repo/.qwen/skills/my-skill/SKILL.md',
          skillRoot: '/repo/.qwen/skills/my-skill',
          allowedTools: ['Edit'],
          hooks: gateHooks,
        }),
      );

      expect(mockAddSessionHook).not.toHaveBeenCalled();
      expect(mockAddSessionAllowRule).not.toHaveBeenCalled();
    });

    it('does not register anything when the skill declares no hooks', async () => {
      await runSkillCommand(makeSkill({ level: 'user' }));
      expect(mockAddSessionHook).not.toHaveBeenCalled();
    });
  });

  // 【補足】設定 skills.disabled による無効化を検証するグループ。
  describe('skills.disabled filter', () => {
    // 【補足】コマンド読み込み後にスキルが無効化された（古い＝stale な action が残っている）場合、実行時の
    // isSkillEnabled() 再確認でエラーを返し、許可付与・引数ファイル書き出しなどの副作用を起こさないこと、
    // 次回のロードでは一覧から消えることを検証する。
    it('rejects a stale action before granting tools or writing arguments', async () => {
      const skill = makeSkill({
        name: 'stale-extension-action',
        level: 'extension',
        extensionName: 'suite',
        allowedTools: ['Edit'],
      });
      mockSkillManager.listSkills.mockImplementation(
        ({ level }: { level: string }) =>
          Promise.resolve(level === 'extension' ? [skill] : []),
      );
      const [command] = await new SkillCommandLoader(mockConfig).loadCommands(
        signal,
      );
      vi.mocked(mockConfig.isSkillEnabled).mockReturnValue(false);
      const dir = mkdtempSync(join(tmpdir(), 'stale-skill-action-'));
      const cwd = process.cwd();
      process.chdir(dir);
      try {
        const result = await command.action?.(
          {
            invocation: {
              raw: '/stale-extension-action payload',
              args: 'payload',
            },
          } as CommandContext,
          'payload',
        );

        expect(result).toMatchObject({ type: 'message', messageType: 'error' });
        expect(mockAddSessionAllowRule).not.toHaveBeenCalled();
        expect(existsSync(skillArgsPath(skill.name))).toBe(false);
        expect(
          await new SkillCommandLoader(mockConfig).loadCommands(signal),
        ).toEqual([]);
      } finally {
        process.chdir(cwd);
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('omits disabled skills (case-insensitive) from the command list', async () => {
      mockSkillManager.listSkills.mockImplementation(
        ({ level }: { level: string }) => {
          if (level === 'user')
            return Promise.resolve([
              makeSkill({ name: 'KeepMe', level: 'user' }),
              makeSkill({ name: 'HideMe', level: 'user' }),
            ]);
          return Promise.resolve([]);
        },
      );
      // Disabled set is lower-case (matches Config.getDisabledSkillNames
      // contract). Loader compares with `.toLowerCase()`.
      // 無効化セットは小文字（Config.getDisabledSkillNames の契約どおり）。ローダーはスキル名を
      // `.toLowerCase()` して比較する。
      (
        mockConfig.getDisabledSkillNames as ReturnType<typeof vi.fn>
      ).mockReturnValue(new Set(['hideme']));

      const loader = new SkillCommandLoader(mockConfig);
      const commands = await loader.loadCommands(signal);

      expect(commands.map((c) => c.name)).toEqual(['KeepMe']);
    });

    it('reflects provider mutations on each load (live read)', async () => {
      // Regression: the provider must be called per-load, not cached, so
      // CommandService rebuilds (triggered by `reloadCommands`) pick up
      // the latest `skills.disabled`. A frozen-at-construction snapshot
      // would be a silent regression.
      //
      // 日本語
      // 回帰テスト: 無効化リストの提供元（getDisabledSkillNames）はロードのたびに呼ばれなければならず、
      // キャッシュしてはならない。そうすれば `reloadCommands` による CommandService の再構築で最新の
      // `skills.disabled` が反映される。コンストラクタ時点で固定したスナップショットだと、気付きにくい退行になる。
      mockSkillManager.listSkills.mockImplementation(
        ({ level }: { level: string }) =>
          level === 'user'
            ? Promise.resolve([makeSkill({ name: 'foo', level: 'user' })])
            : Promise.resolve([]),
      );
      let disabled = new Set<string>();
      (
        mockConfig.getDisabledSkillNames as ReturnType<typeof vi.fn>
      ).mockImplementation(() => disabled);

      const loader = new SkillCommandLoader(mockConfig);

      const first = await loader.loadCommands(signal);
      expect(first.map((c) => c.name)).toEqual(['foo']);

      disabled = new Set(['foo']);
      const second = await loader.loadCommands(signal);
      expect(second).toEqual([]);

      disabled = new Set<string>();
      const third = await loader.loadCommands(signal);
      expect(third.map((c) => c.name)).toEqual(['foo']);
    });
  });
});
