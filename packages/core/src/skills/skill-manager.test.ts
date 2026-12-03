/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: skills/skill-manager.ts の SkillManager の単体テスト。SkillManager はスキル
// （SKILL.md を持つディレクトリ。モデルが Skill ツールで読み込む手順書）を、プロジェクト（.qwen/skills）・
// ユーザー（~/.qwen/skills）・拡張機能（extension）・同梱（bundled）などの各レベルから発見・解析・キャッシュし、
// 変更監視（chokidar）と変更通知を行う中核クラス。config/config.ts の Config が生成し、tools/skill.ts（Skill ツール）
// などが getSkillManager() 経由で利用する。
// テストの基本方針: fs/promises・os・chokidar・yaml-parser をモックし、ディスクを触らずに
// 「どのディレクトリに何があるか」「SKILL.md の中身は何か」をテストごとに組み立てる。
// 下にあるヘルパー群（dirent / mockReaddirByDir / mockReadFileByPath / fm / skillFile など）はその組み立て用。
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as yaml from 'yaml';
import {
  SkillManager,
  watcherIgnored,
  WATCHER_MAX_DEPTH,
} from './skill-manager.js';
import { type SkillConfig, type SkillLevel, SkillError } from './types.js';
import type { Config } from '../config/config.js';
import type { Extension } from '../extension/extensionManager.js';
import { makeFakeConfig } from '../test-utils/config.js';

// Mock file system operations
// ファイルシステム操作をモック化する（os もモック化し、homedir をテスト用の値に固定する）。
vi.mock('fs/promises');
vi.mock('os');

// 【補足】vi.hoisted() 内で作った値は、ファイル先頭へ巻き上げ（hoisting）される vi.mock() のファクトリからも参照できる。
// chokidar（ファイル監視ライブラリ）の watch() を偽物にし、監視の開始・停止を実際には行わずに呼び出しだけ検証する。
// `mockReturnThis()` は on() のメソッドチェーン（watcher.on(...).on(...)）を成り立たせるため。
const { mockWatch, mockWatcher } = vi.hoisted(() => {
  const mockWatcher = {
    on: vi.fn().mockReturnThis(),
    close: vi.fn().mockResolvedValue(undefined),
  };
  const mockWatch = vi.fn().mockReturnValue(mockWatcher);
  return { mockWatch, mockWatcher };
});

vi.mock('chokidar', () => ({
  watch: mockWatch,
}));

// 【補足】同期版 fs は本物を使いつつ、existsSync だけをスパイ可能（vi.fn で包んだ本物）にする部分モック。
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return { ...actual, existsSync: vi.fn(actual.existsSync) };
});

// Hoisted yaml-parser mock; hooks and priority fixtures fall through to the
// real parser (see the beforeEach implementation).
//
// 日本語
// 巻き上げられた yaml-parser のモック。hooks と priority のフィクスチャは本物のパーサーに処理を委ねる
// （beforeEach の実装を参照）。
const mockParseYaml = vi.hoisted(() => vi.fn());

vi.mock('../utils/yaml-parser.js', () => ({
  parse: mockParseYaml,
  stringify: vi.fn(),
}));

const TEST_HOME = path.resolve('/home/user');
const TEST_PROJECT_ROOT = path.resolve('/test/project');
// path.join so separators match on all platforms.
// 全プラットフォームで区切り文字が一致するよう path.join を使う（Windows では `\`）。
const PROJECT_QWEN_DIR = path.join(TEST_PROJECT_ROOT, '.qwen', 'skills');
const USER_QWEN_DIR = path.join(TEST_HOME, '.qwen', 'skills');

// 【補足】fs.readdir の戻り値（Dirent 配列）の型。以下のヘルパーは本物の Dirent の代わりに、
// isDirectory / isFile / isSymbolicLink だけを持つ偽オブジェクトを作る。kind で種類（ディレクトリ/ファイル/リンク）を選ぶ。
type Dirents = Awaited<ReturnType<typeof fs.readdir>>;
const dirents = (...entries: unknown[]) => entries as unknown as Dirents;
const dirent = (name: string, kind: 'dir' | 'file' | 'link' = 'dir') => ({
  name,
  isDirectory: () => kind === 'dir',
  isFile: () => kind === 'file',
  isSymbolicLink: () => kind === 'link',
});
/** Entry without `isFile`, as the discovery-completeness cases build it. */
// （上の JSDoc の訳）`isFile` を持たないエントリ。「発見の網羅性（discovery completeness）」のテストケースが作る形。
const bareDirent = (name: string, link = false) => ({
  name,
  isDirectory: () => !link,
  isSymbolicLink: () => link,
});
const mockReaddir = (...entries: unknown[]) =>
  vi.mocked(fs.readdir).mockResolvedValue(dirents(...entries));
/** Lists the entries of each exact directory key; every other dir is empty. */
// （上の JSDoc の訳）キーと完全一致するディレクトリにはそのエントリ一覧を返し、それ以外のディレクトリは空として扱う。
const mockReaddirByDir = (dirs: Record<string, unknown[]>) =>
  vi
    .mocked(fs.readdir)
    .mockImplementation((dirPath) =>
      Promise.resolve(dirents(...(dirs[String(dirPath)] ?? []))),
    );
/** Serves the first file whose key the path contains; rejects otherwise. */
// （上の JSDoc の訳）パスにキーを含む最初のファイルの内容を返し、どれにも該当しなければ reject（ファイル無し）する。
const mockReadFileByPath = (files: Record<string, string>) =>
  vi.mocked(fs.readFile).mockImplementation((filePath) => {
    const key = Object.keys(files).find((k) => String(filePath).includes(k));
    return key
      ? Promise.resolve(files[key])
      : Promise.reject(new Error('File not found'));
  });
/** One skill directory whose SKILL.md reads as `markdown`. */
// （上の JSDoc の訳）SKILL.md の内容が `markdown` であるスキルディレクトリを 1 つだけ用意する。
const mockOneSkill = (
  name: string,
  markdown: string,
  kind: 'dir' | 'link' = 'dir',
) => {
  mockReaddir(dirent(name, kind));
  vi.mocked(fs.access).mockResolvedValue(undefined);
  vi.mocked(fs.readFile).mockResolvedValue(markdown);
};
/** SKILL.md with a blank line after the frontmatter and a trailing newline. */
// （上の JSDoc の訳）frontmatter の後に空行があり、末尾に改行がある SKILL.md を組み立てる。
const fm = (frontmatter: string, body = 'Body.') =>
  `---\n${frontmatter}\n---\n\n${body}\n`;
/** Compact SKILL.md: body right after the fence, no trailing newline. */
// （上の JSDoc の訳）詰めた形の SKILL.md: 区切り（---）の直後に本文が続き、末尾改行なし。
const skillFile = (name: string, description: string, body: string) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n${body}`;
const TEST_FM = 'name: test-skill\ndescription: A test skill';
const TSX_FM =
  'name: tsx-helper\ndescription: React skill\npaths:\n  - "src/**/*.tsx"';
// 【補足】fsError: Node の fs エラーと同じく code（'ENOENT' 等）付きの Error を作る。
// managerWith: 設定値を指定して SkillManager を作る。fakeExt / extSkill: 拡張機能とそのスキルの偽データ。
// `Partial<T>` は T の全プロパティを任意にした型で、上書きしたいフィールドだけを渡せる。
const fsError = (message: string, code: string) =>
  Object.assign(new Error(message), { code });
const managerWith = (params: Parameters<typeof makeFakeConfig>[0]) => {
  const config = makeFakeConfig(params);
  vi.spyOn(config, 'getProjectRoot').mockReturnValue(TEST_PROJECT_ROOT);
  return new SkillManager(config);
};
const fakeExt = (name: string, fields: Partial<Extension> = {}): Extension => ({
  id: name,
  name,
  version: '1.0.0',
  isActive: true,
  path: `/extensions/${name}`,
  config: { name, version: '1.0.0' },
  contextFiles: [],
  skills: [],
  ...fields,
});
const extSkill = (
  name: string,
  description: string,
  filePath: string,
  fields: Partial<SkillConfig> = {},
): SkillConfig => ({
  name,
  description,
  body: 'Body',
  filePath,
  level: 'extension',
  ...fields,
});

/** Canned parser results; the first needle the YAML contains wins. */
// （上の JSDoc の訳）用意済みのパーサー結果。YAML が含む文字列（needle）のうち最初に一致したものが採用される。
const FIXED_FRONTMATTER: Array<[string, Record<string, string>]> = [
  ['name: skill1', { name: 'skill1', description: 'First skill' }],
  ['name: skill2', { name: 'skill2', description: 'Second skill' }],
  ['name: skill3', { name: 'skill3', description: 'Third skill' }],
  [
    'name: symlink-skill',
    { name: 'symlink-skill', description: 'A skill loaded from symlink' },
  ],
  [
    'A symlinked skill',
    { name: 'symlink-skill', description: 'A symlinked skill' },
  ],
  [
    'name: regular-skill',
    { name: 'regular-skill', description: 'A regular skill' },
  ],
];

describe('SkillManager', () => {
  // 【補足】manager: 各テストで使う SkillManager。mockConfig: makeFakeConfig で作ったテスト用の本物の Config。
  let manager: SkillManager;
  let mockConfig: Config;

  beforeEach(() => {
    // Mock os.homedir before makeFakeConfig: the Config constructor calls
    // Storage.getGlobalQwenDir(), which needs os.homedir().
    //
    // 日本語
    // makeFakeConfig より前に os.homedir をモックする: Config のコンストラクターが Storage.getGlobalQwenDir() を呼び、
    // それが os.homedir() を必要とするため。
    vi.mocked(os.homedir).mockReturnValue(TEST_HOME);
    vi.mocked(os.tmpdir).mockReturnValue('/tmp');
    mockConfig = makeFakeConfig({});
    vi.spyOn(mockConfig, 'getProjectRoot').mockReturnValue(TEST_PROJECT_ROOT);
    vi.clearAllMocks();

    // Route each fixture's YAML to a result by its content.
    // 各フィクスチャの YAML を、その内容に応じた解析結果へ振り分ける。
    // 【補足】yaml-parser をモックしているため、ここで「YAML 文字列に何が含まれるか」を見て解析結果を返す偽パーサーを実装している。
    // hooks / priority を含むものだけは本物の yaml.parse に任せる。
    mockParseYaml.mockImplementation((yamlString: string) => {
      if (yamlString.includes('hooks:')) return yaml.parse(yamlString);
      const testSkill = { name: 'test-skill', description: 'A test skill' };
      if (yamlString.includes('allowedTools:')) {
        return { ...testSkill, allowedTools: ['read_file', 'write_file'] };
      }
      if (yamlString.includes('argument-hint:')) {
        return { ...testSkill, 'argument-hint': '[topic]' };
      }
      if (/^priority:/m.test(yamlString)) return yaml.parse(yamlString);
      // Top-level `paths:` key only (start-anchored). Reads the literal YAML to
      // keep array vs scalar vs empty; the name comes from the `name:` line so
      // fixtures can coexist in one test (e.g. cross-level shadowing).
      //
      // 日本語
      // トップレベルの `paths:` キーのみ対象（行頭アンカー）。配列・スカラー・空を区別するため YAML の文字列そのものを読む。
      // 名前は `name:` 行から取るので、1 つのテストに複数のフィクスチャを共存させられる（例: レベル間の上書き）。
      if (/^paths:/m.test(yamlString)) {
        const nameMatch = yamlString.match(/name:\s*(\S+)/);
        const name = nameMatch ? nameMatch[1] : 'test-skill';
        const description =
          ['React skill', 'Hidden helper'].find((d) =>
            yamlString.includes(d),
          ) ?? 'A test skill';
        // Every quoted `- "..."` bullet (e.g. the oversized glob).
        // 引用符付きの `- "..."` 箇条書きをすべて拾う（例: サイズ超過のグロブ）。
        let paths: unknown = yamlString
          .match(/-\s+"([^"]+)"/g)
          ?.map((m) => m.replace(/^-\s+"|"$/g, ''));
        if (yamlString.includes('paths: []')) paths = [];
        // Invalid scalar: surfaced as a string so the validator rejects it.
        // 不正なスカラー値: 文字列のまま返し、バリデーターに拒否させる。
        if (yamlString.includes('paths: "src/**/*.tsx"'))
          paths = 'src/**/*.tsx';
        const result: Record<string, unknown> = { name, description, paths };
        if (yamlString.includes('disable-model-invocation: true')) {
          result['disable-model-invocation'] = true;
        }
        return result;
      }
      const fixed = FIXED_FRONTMATTER.find(([needle]) =>
        yamlString.includes(needle),
      );
      if (fixed) return { ...fixed[1] };
      if (yamlString.includes('name: shared-skill')) {
        const desc =
          ['From qwen dir', 'From agent dir'].find((d) =>
            yamlString.includes(d),
          ) ?? 'A shared skill';
        return { name: 'shared-skill', description: desc };
      }
      if (!yamlString.includes('name:')) {
        return { description: 'A test skill' }; // Missing name case （name 欠落のケース）
      }
      if (!yamlString.includes('description:')) {
        return { name: 'test-skill' }; // Missing description case （description 欠落のケース）
      }
      return testSkill;
    });

    manager = new SkillManager(mockConfig);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】検証・解析テストで使う、正しいスキル設定とそれに対応する SKILL.md の文字列。
  const validSkillConfig: SkillConfig = {
    name: 'test-skill',
    description: 'A test skill',
    level: 'project',
    filePath: '/test/project/.qwen/skills/test-skill/SKILL.md',
    body: 'You are a helpful assistant with this skill.',
  };

  const validMarkdown = fm(
    TEST_FM,
    'You are a helpful assistant with this skill.',
  );

  // 【補足】manager.parseSkillContent（SKILL.md 文字列 → SkillConfig）の短縮ヘルパー。
  const parse = (
    markdown: string,
    filePath = validSkillConfig.filePath,
    level: SkillLevel = 'project',
  ) => manager.parseSkillContent(markdown, filePath, level);
  /** Parses TEST_FM plus `extra` frontmatter lines. */
  // （上の JSDoc の訳）TEST_FM に `extra` の frontmatter 行を追加して解析する。
  const parseWith = (extra: string, body = 'Skill body.') =>
    parse(fm(`${TEST_FM}\n${extra}`, body));

  describe('parseSkillContent', () => {
    // 【補足】SKILL.md の解析（frontmatter の YAML + 本文）のテスト。改行コード（CRLF）や BOM、空本文、
    // 任意フィールド（allowedTools / argument-hint / priority / user-invocable / paths）の扱い、必須項目欠落時の例外を確認する。
    it('should parse valid markdown content', () => {
      const config = parse(validMarkdown);

      expect(config.name).toBe('test-skill');
      expect(config.description).toBe('A test skill');
      expect(config.body).toBe('You are a helpful assistant with this skill.');
      expect(config.level).toBe('project');
      expect(config.filePath).toBe(validSkillConfig.filePath);
    });

    it('should parse markdown with CRLF line endings', () => {
      const config = parse(validMarkdown.replace(/\n/g, '\r\n'));

      expect(config.name).toBe('test-skill');
      expect(config.description).toBe('A test skill');
      expect(config.body).toBe('You are a helpful assistant with this skill.');
    });

    it('should parse markdown with UTF-8 BOM', () => {
      const config = parse(`\uFEFF${validMarkdown}`);

      expect(config.name).toBe('test-skill');
      expect(config.description).toBe('A test skill');
    });

    it('should parse markdown when body is empty and file ends after frontmatter', () => {
      const config = parse(`---\n${TEST_FM}\n---`);

      expect(config.name).toBe('test-skill');
      expect(config.description).toBe('A test skill');
      expect(config.body).toBe('');
    });

    it('should parse content with allowedTools', () => {
      const config = parseWith(
        'allowedTools:\n  - read_file\n  - write_file',
        'You are a helpful assistant with this skill.',
      );
      expect(config.allowedTools).toEqual(['read_file', 'write_file']);
    });

    it('should parse argument-hint from frontmatter', () => {
      const config = parseWith('argument-hint: "[topic]"');
      expect(config.argumentHint).toBe('[topic]');
    });

    it('should parse numeric priority from frontmatter', () => {
      expect(parseWith('priority: 25').priority).toBe(25);
    });

    it('should ignore invalid priority values without dropping the skill', () => {
      // 【補足】priority が不正でもスキル自体は捨てず、priority だけ無視する（寛容な解析）。
      expect(parseWith('priority: true').priority).toBeUndefined();
    });

    it('should parse user-invocable from frontmatter', () => {
      mockParseYaml.mockReturnValueOnce({
        name: 'test-skill',
        description: 'A test skill',
        'user-invocable': false,
      });

      expect(parseWith('user-invocable: false').userInvocable).toBe(false);
    });

    it('should parse content with paths (conditional skill)', () => {
      // 【補足】paths を持つスキルは「条件付きスキル」: 該当パスのファイルに触れたときだけ有効化される（後述の conditional skill activation）。
      const config = parse(fm(`${TSX_FM}\n  - "test/**/*.tsx"`));
      expect(config.paths).toEqual(['src/**/*.tsx', 'test/**/*.tsx']);
    });

    it('should leave paths undefined when frontmatter omits it', () => {
      expect(parse(fm(TEST_FM)).paths).toBeUndefined();
    });

    it('should treat an empty paths array as undefined (unconditional)', () => {
      // 【補足】空配列は「条件なし（常に有効）」と同じ扱いにする。
      expect(parseWith('paths: []', 'Body.').paths).toBeUndefined();
    });

    it('should throw when paths is not an array', () => {
      expect(() => parseWith('paths: "src/**/*.tsx"', 'Body.')).toThrow(
        /"paths" must be an array/,
      );
    });

    it('should determine level from file path', () => {
      const projectConfig = parse(
        validMarkdown,
        '/test/project/.qwen/skills/test-skill/SKILL.md',
      );
      const userConfig = parse(
        validMarkdown,
        '/home/user/.qwen/skills/test-skill/SKILL.md',
        'user',
      );

      expect(projectConfig.level).toBe('project');
      expect(userConfig.level).toBe('user');
    });

    it.each([
      [
        'should throw error for invalid frontmatter format',
        'No frontmatter here\nJust content',
      ],
      [
        'should throw error for missing name',
        fm('description: A test skill', 'You are a helpful assistant.'),
      ],
      [
        'should throw error for missing description',
        fm('name: test-skill', 'You are a helpful assistant.'),
      ],
    ])('%s', (_title, markdown) => {
      expect(() => parse(markdown)).toThrow(SkillError);
    });
  });

  describe('validateConfig', () => {
    // 【補足】解析済み設定の検証。エラー（isValid=false）と警告（有効だが注意）を分けて返す。
    // `it.each<[string, Partial<SkillConfig>, string]>` はジェネリクスで各行の型（タイトル, 上書き内容, 期待エラー）を指定している。
    it('should validate valid configuration', () => {
      const result = manager.validateConfig(validSkillConfig);

      expect(result.isValid).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it.each<[string, Partial<SkillConfig>, string]>([
      [
        'should report error for missing name',
        { name: '' },
        '"name" cannot be empty',
      ],
      [
        'should report error for missing description',
        { description: '' },
        '"description" cannot be empty',
      ],
      [
        'should report error for invalid allowedTools type',
        { allowedTools: 'not-an-array' as unknown as string[] },
        '"allowedTools" must be an array',
      ],
      [
        'should report error for invalid priority',
        { priority: 'high' as unknown as number },
        '"priority" must be a finite number',
      ],
    ])('%s', (_title, override, error) => {
      const result = manager.validateConfig({
        ...validSkillConfig,
        ...override,
      });

      expect(result.isValid).toBe(false);
      expect(result.errors).toContain(error);
    });

    it('should warn for empty body', () => {
      const result = manager.validateConfig({ ...validSkillConfig, body: '' });

      expect(result.isValid).toBe(true); // Still valid （それでも有効）
      expect(result.warnings).toContain('Skill body is empty');
    });
  });

  describe('loadSkill', () => {
    // 【補足】名前でスキルを 1 つ読み込む。レベル未指定ならプロジェクト → ユーザー…の優先順で探す。
    it('should load skill from project level first', async () => {
      mockOneSkill('test-skill', validMarkdown);

      const config = await manager.loadSkill('test-skill');

      expect(config).toBeDefined();
      expect(config!.name).toBe('test-skill');
    });

    it('should fall back to user level if project level fails', async () => {
      vi.mocked(fs.readdir)
        .mockRejectedValueOnce(new Error('Project dir not found')) // project level fails （プロジェクトレベルは失敗）
        .mockResolvedValueOnce(dirents(dirent('test-skill'))); // user level succeeds （ユーザーレベルは成功）
      vi.mocked(fs.access).mockResolvedValue(undefined);
      vi.mocked(fs.readFile).mockResolvedValue(validMarkdown);

      const config = await manager.loadSkill('test-skill');

      expect(config).toBeDefined();
      expect(config!.name).toBe('test-skill');
    });

    it('should return null if not found at either level', async () => {
      vi.mocked(fs.readdir).mockRejectedValue(new Error('Directory not found'));

      expect(await manager.loadSkill('nonexistent')).toBeNull();
    });
  });

  describe('loadSkillForRuntime', () => {
    // 【補足】実行時（Skill ツールからの呼び出し時）の読み込み。ターン単位スナップショットがあればそちらを使う経路もある。
    it('should load skill for runtime', async () => {
      vi.mocked(fs.readdir).mockResolvedValueOnce(
        dirents(dirent('test-skill')),
      );
      vi.mocked(fs.access).mockResolvedValue(undefined);
      vi.mocked(fs.readFile).mockResolvedValue(validMarkdown); // SKILL.md （SKILL.md の内容）

      const config = await manager.loadSkillForRuntime('test-skill');

      expect(config).toBeDefined();
      expect(config!.name).toBe('test-skill');
    });

    it('should return null if skill not found', async () => {
      vi.mocked(fs.readdir).mockRejectedValue(new Error('Directory not found'));

      expect(await manager.loadSkillForRuntime('nonexistent')).toBeNull();
    });
  });

  describe('controlled bundled Generated UI writer', () => {
    // 【補足】Generated UI 用の同梱スキル（generated-ui）は、通常の同梱スキルとは別ディレクトリから、機能が有効な場合だけ
    // 発見される「制御された」スキル。getBundledGeneratedUiStatus() の状態（有効/ポリシーで無効/セーフモード）に追従することを確認する。
    const skillsDir = path.join('/bundle', 'generated-ui', 'skills');
    // 【補足】Generated UI のスキルディレクトリと有効状態をスパイで設定し、generated-ui スキルが 1 つ見える状態を作る。
    // 戻り値の status スパイを後から書き換えて、ポリシー変更を再現できる。
    const prepareWriter = () => {
      vi.spyOn(mockConfig, 'getBundledGeneratedUiSkillsDir').mockReturnValue(
        skillsDir,
      );
      const status = vi
        .spyOn(mockConfig, 'getBundledGeneratedUiStatus')
        .mockReturnValue({ version: 1, enabled: true });
      mockReaddirByDir({ [skillsDir]: [dirent('generated-ui')] });
      vi.mocked(fs.access).mockResolvedValue(undefined);
      vi.mocked(fs.readFile).mockResolvedValue(
        skillFile(
          'generated-ui',
          'Generated UI writer',
          'Write a generated document.',
        ),
      );
      mockParseYaml.mockImplementation((source: string) => yaml.parse(source));
      return status;
    };

    it('discovers the controlled source and direct bundled loading uses the same source', async () => {
      prepareWriter();
      expect((await manager.listSkills()).map((skill) => skill.name)).toEqual([
        'generated-ui',
      ]);
      const skill = await manager.loadSkill('generated-ui', 'bundled');
      expect(skill?.filePath).toBe(
        path.join(skillsDir, 'generated-ui', 'SKILL.md'),
      );
      expect(skill?.level).toBe('bundled');
    });

    it('filters a cached writer after a live policy restriction', async () => {
      // 【補足】一度キャッシュされた後でもポリシーで無効化されたら、loadSkill / listSkills / キャッシュのどれからも見えなくなること。
      const status = prepareWriter();
      expect(await manager.loadSkill('generated-ui', 'bundled')).not.toBeNull();
      status.mockReturnValue({
        version: 1,
        enabled: false,
        reason: 'policy-disabled',
      });
      expect(await manager.loadSkill('generated-ui', 'bundled')).toBeNull();
      expect(await manager.loadSkill('generated-ui')).toBeNull();
      expect(
        await manager.loadSkillForRuntime('generated-ui', 'bundled'),
      ).toBeNull();
      expect(await manager.listSkills()).toEqual([]);
      expect(manager.getCachedSkills()).toEqual([]);
    });

    it('never discovers a writer when the feature is unavailable, including Safe mode', async () => {
      // 【補足】セーフモードでは、そもそもディレクトリを読み（readdir）にすら行かないこと。
      vi.spyOn(mockConfig, 'isSafeMode').mockReturnValue(true);
      mockReaddirByDir({ [skillsDir]: [dirent('generated-ui')] });
      expect(await manager.listSkills()).toEqual([]);
      expect(await manager.loadSkill('generated-ui', 'bundled')).toBeNull();
      expect(fs.readdir).not.toHaveBeenCalledWith(skillsDir, expect.anything());
    });

    it('keeps an independent user skill with the same name available', async () => {
      // 【補足】ユーザーが自分で作った同名スキル（user レベル）は、この制御の影響を受けず有効なままであること。
      mockReaddirByDir({ [USER_QWEN_DIR]: [dirent('generated-ui')] });
      vi.mocked(fs.access).mockResolvedValue(undefined);
      vi.mocked(fs.readFile).mockResolvedValue(
        skillFile('generated-ui', 'Personal skill', 'Personal body.'),
      );
      mockParseYaml.mockImplementation((source: string) => yaml.parse(source));
      const skill = await manager.loadSkill('generated-ui');
      expect(skill?.level).toBe('user');
      expect(mockConfig.isSkillEnabled(skill!)).toBe(true);
    });
  });

  describe('listSkills', () => {
    // 【補足】全レベルのスキル一覧の取得。同名スキルの優先順位（プロジェクト > ユーザー > 拡張 > 同梱 など）、
    // キャッシュ、レベル指定、ディレクトリ以外のエントリの無視などを確認する。
    beforeEach(() => {
      // Other provider dirs (.agents, .cursor, .codex, .claude) list empty.
      // 他のプロバイダー用ディレクトリ（.agents / .cursor / .codex / .claude）は空として扱う。
      mockReaddirByDir({
        [PROJECT_QWEN_DIR]: [
          dirent('skill1'),
          dirent('skill2'),
          dirent('not-a-dir.txt', 'file'),
        ],
        [USER_QWEN_DIR]: [dirent('skill3'), dirent('skill1')],
      });
      vi.mocked(fs.access).mockResolvedValue(undefined);
      mockReadFileByPath({
        skill1: skillFile('skill1', 'First skill', 'Skill 1 content'),
        skill2: skillFile('skill2', 'Second skill', 'Skill 2 content'),
        skill3: skillFile('skill3', 'Third skill', 'Skill 3 content'),
      });
    });

    it('should list skills from both levels', async () => {
      const skills = await manager.listSkills();

      expect(skills).toHaveLength(3); // skill1 (project takes precedence), skill2, skill3 （skill1 はプロジェクト側が優先）
      expect(skills.map((s) => s.name).sort()).toEqual([
        'skill1',
        'skill2',
        'skill3',
      ]);
    });

    it('reads the committed cache without triggering discovery', async () => {
      // 【補足】getCachedSkills() は発見処理を起こさず、確定済みのキャッシュだけを返す（未発見なら null）。
      // 一度 listSkills() した後は、readdir / readFile を再度呼ばずに一覧を返せることを確認する。
      expect(manager.getCachedSkills()).toBeNull();
      expect(fs.readdir).not.toHaveBeenCalled();

      await manager.listSkills();
      vi.mocked(fs.readdir).mockClear();
      vi.mocked(fs.readFile).mockClear();

      expect(manager.getCachedSkills()?.map((skill) => skill.name)).toEqual([
        'skill1',
        'skill2',
        'skill3',
      ]);
      expect(fs.readdir).not.toHaveBeenCalled();
      expect(fs.readFile).not.toHaveBeenCalled();
    });

    it('should prioritize project level over user level', async () => {
      const skills = await manager.listSkills();
      const skill1 = skills.find((s) => s.name === 'skill1');

      expect(skill1!.level).toBe('project');
    });

    it('should filter by level', async () => {
      const projectSkills = await manager.listSkills({
        level: 'project',
      });

      expect(projectSkills).toHaveLength(2); // skill1, skill2 （skill1 と skill2）
      expect(projectSkills.every((s) => s.level === 'project')).toBe(true);
    });

    it('should return a stable alphabetical order regardless of priority (priority only affects the /skills display layer)', async () => {
      // 【補足】priority は /skills の表示順にだけ使い、listSkills() の結果は常に名前のアルファベット順で安定させる。
      // 一覧の順序が変わるとモデルに渡すスキル一覧（プロンプト）が変わり、キャッシュ効率などに影響するため【推測】。
      vi.mocked(fs.readdir).mockReset();
      mockParseYaml.mockImplementation((yamlString: string) =>
        yaml.parse(yamlString),
      );
      mockReaddirByDir({
        [PROJECT_QWEN_DIR]: [
          'high',
          'unset-beta',
          'unset-alpha',
          'negative',
        ].map((name) => dirent(name)),
      });
      vi.mocked(fs.readFile).mockImplementation((filePath) => {
        const name = path.basename(path.dirname(String(filePath)));
        const priorityLine =
          name === 'high'
            ? 'priority: 100\n'
            : name === 'negative'
              ? 'priority: -1\n'
              : '';
        return Promise.resolve(
          `---\nname: ${name}\ndescription: ${name} skill\n${priorityLine}---\nBody`,
        );
      });

      const skills = await manager.listSkills({
        level: 'project',
        force: true,
      });

      expect(skills.map((skill) => skill.name)).toEqual([
        'high',
        'negative',
        'unset-alpha',
        'unset-beta',
      ]);
    });

    it('should normalize non-number extension priorities and stay alphabetical', async () => {
      // 【補足】拡張機能のスキルは `<拡張機能名>:<名前>` で登録される。数値でない priority は 0 に正規化される。
      vi.spyOn(mockConfig, 'getActiveExtensions').mockReturnValue([
        fakeExt('test-extension', {
          path: '/extension',
          skills: [
            extSkill(
              'bad-priority',
              'Bad priority',
              '/extension/bad/SKILL.md',
              { priority: 'high' as unknown as number },
            ),
            extSkill(
              'high-priority',
              'High priority',
              '/extension/high/SKILL.md',
              { priority: 10 },
            ),
          ],
        }),
      ]);

      const skills = await manager.listSkills({
        level: 'extension',
        force: true,
      });

      expect(skills.map((skill) => skill.name)).toEqual([
        'test-extension:bad-priority',
        'test-extension:high-priority',
      ]);
      // The skill itself still carries a normalized priority so downstream
      // consumers (the /skills display sort) see a clean value.
      //
      // 日本語
      // スキル自体には正規化済みの priority が入るので、下流の利用者（/skills 表示の並べ替え）はきれいな値を受け取る。
      const badSkill = skills.find(
        (s) => s.name === 'test-extension:bad-priority',
      );
      expect(badSkill?.priority).toBe(0);
    });

    it('uses the canonical extension name for extension-owned skills', async () => {
      // 【補足】拡張機能の id や表示名（displayName）ではなく、正式名（name）を接頭辞・extensionName に使うこと。
      vi.spyOn(mockConfig, 'getActiveExtensions').mockReturnValue([
        fakeExt('alibabacloud-database-suite', {
          id: 'database-suite',
          displayName: 'Alibaba Cloud Database Suite',
          path: '/extension',
          skills: [
            extSkill(
              'database-review',
              'Review database changes',
              '/extension/skills/database-review/SKILL.md',
            ),
          ],
        }),
      ]);

      const skills = await manager.listSkills({
        level: 'extension',
        force: true,
      });

      expect(skills[0]?.extensionName).toBe('alibabacloud-database-suite');
      expect(skills[0]?.extensionDisplayName).toBe(
        'Alibaba Cloud Database Suite',
      );
    });

    it('should deduplicate same-name skills across provider dirs within a level', async () => {
      // The same skill name in both the .qwen and .agents project dirs.
      // 同じスキル名が .qwen と .agents の両方のプロジェクトディレクトリにある場合。
      vi.mocked(fs.readdir).mockReset();
      mockReaddirByDir({
        [PROJECT_QWEN_DIR]: [dirent('shared-skill')],
        [path.join(TEST_PROJECT_ROOT, '.agents', 'skills')]: [
          dirent('shared-skill'),
        ],
      });
      mockReadFileByPath({
        '.qwen': skillFile('shared-skill', 'From qwen dir', 'Qwen content'),
        '.agents': skillFile(
          'shared-skill',
          'From agents dir',
          'Agents content',
        ),
      });

      const skills = await manager.listSkills({
        level: 'project',
        force: true,
      });

      // Only one instance should remain, from .qwen (first in PROVIDER_CONFIG_DIRS)
      // 残るのは 1 つだけで、.qwen 側のもの（PROVIDER_CONFIG_DIRS の先頭）であるべき。
      expect(skills).toHaveLength(1);
      expect(skills[0].name).toBe('shared-skill');
      expect(skills[0].description).toBe('From qwen dir');
    });

    it('should handle empty directories', async () => {
      vi.mocked(fs.readdir).mockReset();
      mockReaddir();

      expect(await manager.listSkills({ force: true })).toHaveLength(0);
    });

    it('should handle directory read errors', async () => {
      // 【補足】ディレクトリ読み込みエラーでも例外を投げず、空の一覧として扱う。
      vi.mocked(fs.readdir).mockReset();
      vi.mocked(fs.readdir).mockRejectedValue(new Error('Directory not found'));

      expect(await manager.listSkills({ force: true })).toHaveLength(0);
    });
  });

  describe('extension skill qualified names', () => {
    // 【補足】拡張機能スキルの修飾名（`<拡張機能名>:<作者が付けた名前>`）の扱いを、SkillManager の発見処理全体で確認する。
    // 拡張機能 rust（functions, pdf）と docs（pdf）、ユーザースキル、同梱スキルが混在する状況を作っている。
    const bundledDirSegment = path.join('skills', 'bundled');

    const fakeExtension = (name: string, authoredNames: string[]) =>
      fakeExt(name, {
        skills: authoredNames.map((authoredName) =>
          extSkill(
            authoredName,
            `${authoredName} from ${name}`,
            `/extensions/${name}/skills/${authoredName}/SKILL.md`,
          ),
        ),
      });

    /** Names of the user-level skills discoverable on the mocked filesystem. */
    // （上の JSDoc の訳）モックしたファイルシステム上で発見できるユーザーレベルのスキル名。
    let userSkillNames: string[];

    beforeEach(() => {
      userSkillNames = ['my-user-skill'];

      vi.spyOn(mockConfig, 'getActiveExtensions').mockReturnValue([
        fakeExtension('rust', ['functions', 'pdf']),
        fakeExtension('docs', ['pdf']),
      ]);

      vi.mocked(fs.readdir).mockImplementation((dirPath) => {
        const pathStr = String(dirPath);
        if (pathStr === USER_QWEN_DIR) {
          return Promise.resolve(
            dirents(...userSkillNames.map((name) => dirent(name))),
          );
        }
        if (pathStr.endsWith(bundledDirSegment)) {
          return Promise.resolve(dirents(dirent('my-bundled-skill')));
        }
        return Promise.resolve(dirents());
      });
      vi.mocked(fs.access).mockResolvedValue(undefined);
      vi.mocked(fs.readFile).mockImplementation((filePath) => {
        const name = [...userSkillNames, 'my-bundled-skill'].find((n) =>
          String(filePath).includes(n),
        );
        return name
          ? Promise.resolve(
              skillFile(name, `${name} description`, `${name} body`),
            )
          : Promise.reject(new Error('File not found'));
      });
      mockParseYaml.mockImplementation((yamlString: string) =>
        yaml.parse(yamlString),
      );
    });

    it('registers every extension skill under its extension name', async () => {
      // Goal A: a 100-skill extension must not contribute 100 unattributable
      // global names.
      //
      // 日本語
      // 目的 A: 100 個のスキルを持つ拡張機能が、出所の分からないグローバルな名前を 100 個も持ち込んではならない。
      const names = (await manager.listSkills()).map((s) => s.name);
      expect(names).toContain('rust:functions');
      expect(names).not.toContain('functions');
    });

    it('keeps the authored name for the manifest-side lookups', async () => {
      const [skill] = (await manager.listSkills()).filter(
        (s) => s.name === 'rust:functions',
      );
      expect(skill?.authoredName).toBe('functions');
      expect(skill?.extensionName).toBe('rust');
    });

    it('registers both skills when two extensions author the same name', async () => {
      // Goal B: the naming rule, not precedence, resolves the collision, so
      // neither extension silently loses its skill. Asserted at the extension
      // level because cross-level dedup could let a shadowing fixture hide one.
      //
      // 日本語
      // 目的 B: 名前の衝突は優先順位ではなく命名規則で解決するので、どちらの拡張機能もスキルを黙って失うことはない。
      // レベル間の重複除去で、上書きするフィクスチャが片方を隠してしまう可能性があるため、extension レベルで検証する。
      const names = (
        await manager.listSkills({ level: 'extension', force: true })
      ).map((s) => s.name);
      expect(names).toEqual(['docs:pdf', 'rust:functions', 'rust:pdf']);
    });

    it('leaves the manifest spellings untouched so the two-view bridge holds', async () => {
      // Only the registry copy carries the prefix: `Config.isSkillEnabled`
      // matches the registry view against the manifest through
      // `extension.skills[].name`, and `inactiveExtensionSkillRefs` builds its
      // set from it, so qualifying the manifest in place would flip
      // `isInactiveExtensionSkill` from fail-closed to fail-open.
      //
      // 日本語
      // 接頭辞が付くのはレジストリ側のコピーだけ: `Config.isSkillEnabled` はレジストリ側の表現を
      // `extension.skills[].name` を通じてマニフェストと照合し、`inactiveExtensionSkillRefs` もそこから集合を作る。
      // そのためマニフェストをその場で修飾名に書き換えると、`isInactiveExtensionSkill` が
      // 「失敗時は拒否（fail-closed）」から「失敗時は許可（fail-open）」に反転してしまう。
      await manager.listSkills({ force: true });

      // Literals, not a pre-refresh snapshot: a before/after comparison only
      // catches in-place mutation while `getActiveExtensions` returns one fixed
      // object graph; a per-call clone would pass it with the mutation intact.
      //
      // 日本語
      // 更新前のスナップショットではなくリテラルで比較する: 前後比較で検出できるのは、`getActiveExtensions` が
      // 常に同じオブジェクトを返す場合のその場での変更だけで、呼び出しごとに複製を返す実装では変更があっても通ってしまう。
      expect(
        mockConfig
          .getActiveExtensions()
          .flatMap((extension) => extension.skills?.map((s) => s.name) ?? []),
      ).toEqual(['functions', 'pdf', 'pdf']);
    });

    it('leaves user, project and bundled skills at their single spelling', async () => {
      const names = (await manager.listSkills()).map((s) => s.name);
      expect(names).toContain('my-user-skill');
      expect(names).toContain('my-bundled-skill');
    });

    it('resolves the qualified name and not the authored one at runtime', async () => {
      await expect(
        manager.loadSkillForRuntime('rust:pdf'),
      ).resolves.toMatchObject({ name: 'rust:pdf' });
      // The bare spelling no longer names an extension skill.
      // 接頭辞なしの名前は、もう拡張機能スキルを指さない。
      await expect(manager.loadSkillForRuntime('pdf')).resolves.toBeNull();
    });

    it('lets a user skill named with a colon keep precedence over an extension skill', async () => {
      // Precedence is project > user > extension > bundled and dedup is exact
      // match (`collectCachedSkills`), so a user skill literally named
      // `rust:pdf` wins the name.
      //
      // 日本語
      // 優先順位は project > user > extension > bundled で、重複除去は完全一致（`collectCachedSkills`）なので、
      // 文字どおり `rust:pdf` という名前のユーザースキルがその名前を取る。
      userSkillNames.push('rust:pdf');

      const [skill] = (await manager.listSkills({ force: true })).filter(
        (s) => s.name === 'rust:pdf',
      );
      expect(skill?.level).toBe('user');
    });
  });

  describe('getSkillsBaseDirs', () => {
    // 【補足】各レベルでスキルを探すベースディレクトリの一覧。project / user は .qwen/skills と .agents/skills の 2 つ、
    // bundled はパッケージ内の skills/bundled、extension は固定ディレクトリを持たない（例外）。
    // 設定の customSkillDirs（~ 展開あり）は user レベルの後ろに重複なく追加される。
    it.each([
      ['project', TEST_PROJECT_ROOT],
      ['user', TEST_HOME],
    ] as const)('should return all %s-level base dirs', (level, root) => {
      const baseDirs = manager.getSkillsBaseDirs(level);

      expect(baseDirs).toHaveLength(2);
      expect(baseDirs).toContain(path.join(root, '.qwen', 'skills'));
      expect(baseDirs).toContain(path.join(root, '.agents', 'skills'));
    });

    it('should return bundled-level base dir', () => {
      const baseDirs = manager.getSkillsBaseDirs('bundled');

      expect(baseDirs[0]).toMatch(/skills[/\\]bundled$/);
    });

    it('should throw for extension level', () => {
      expect(() => manager.getSkillsBaseDirs('extension')).toThrow(
        'Extension skills do not have a base directory',
      );
    });

    it('should append custom skill dirs with ~ expansion to user-level dirs', () => {
      const defaultDirs = manager.getSkillsBaseDirs('user');
      const baseDirs = managerWith({
        customSkillDirs: ['~/custom-skills', '/abs/skills'],
      }).getSkillsBaseDirs('user');

      expect(baseDirs).toHaveLength(defaultDirs.length + 2);
      expect(baseDirs.slice(0, defaultDirs.length)).toEqual(defaultDirs);
      expect(baseDirs).toContain(
        path.resolve(path.join(os.homedir(), 'custom-skills')),
      );
      expect(baseDirs).toContain(path.resolve('/abs/skills'));
    });

    it('should deduplicate custom dirs against default dirs', () => {
      const defaultDirs = manager.getSkillsBaseDirs('user');
      const baseDirs = managerWith({
        customSkillDirs: [defaultDirs[0], '/unique/dir'],
      }).getSkillsBaseDirs('user');

      expect(baseDirs).toHaveLength(defaultDirs.length + 1);
      expect(baseDirs.filter((d) => d === defaultDirs[0])).toHaveLength(1);
      expect(baseDirs).toContain(path.resolve('/unique/dir'));
    });

    it('should not crash when config lacks getCustomSkillDirs', () => {
      const partialConfig = {
        getProjectRoot: () => TEST_PROJECT_ROOT,
      } as Config;
      const partialManager = new SkillManager(partialConfig);

      expect(partialManager.getSkillsBaseDirs('user')).toHaveLength(2);
    });

    it('should resolve relative custom skill dirs against CWD', () => {
      const baseDirs = managerWith({
        customSkillDirs: ['./relative-skills'],
      }).getSkillsBaseDirs('user');

      expect(baseDirs).toContain(path.resolve('./relative-skills'));
    });
  });

  describe('bundled skills', () => {
    // 【補足】同梱（bundled）スキル（パッケージ内 skills/bundled に入っている review / simplify など）の発見と、
    // 同名スキルの優先順位・無効化されたレベル・bare モードでの扱いを確認する。
    const bundledDirSegment = path.join('skills', 'bundled');
    const qwenDirSegment = path.join('.qwen', 'skills');

    /**
     * Bundled lists review and simplify; each project/user level in `levels`
     * lists review alone. Also mocks both SKILL.md files and their YAML.
     *
     * 日本語
     * bundled は review と simplify を列挙し、`levels` に含まれる project / user の各レベルは review だけを列挙する。
     * 両方の SKILL.md の内容と、その YAML の解析結果もモックする。
     */
    function setupLevels(...levels: string[]) {
      vi.mocked(fs.readdir).mockImplementation((dirPath) => {
        const pathStr = String(dirPath);
        const isQwen = pathStr.includes(qwenDirSegment);
        if (levels.includes('bundled') && pathStr.endsWith(bundledDirSegment)) {
          return Promise.resolve(dirents(dirent('review'), dirent('simplify')));
        }
        if (
          (levels.includes('project') &&
            isQwen &&
            pathStr.startsWith(TEST_PROJECT_ROOT)) ||
          (levels.includes('user') && isQwen && pathStr.startsWith(TEST_HOME))
        ) {
          return Promise.resolve(dirents(dirent('review')));
        }
        return Promise.resolve(dirents());
      });
      vi.mocked(fs.access).mockResolvedValue(undefined);
      vi.mocked(fs.readFile).mockImplementation(async (filePath) =>
        String(filePath).includes(`${path.sep}simplify${path.sep}`)
          ? skillFile('simplify', 'Simplify recent changes', 'Simplify content')
          : skillFile('review', 'Review code changes', 'Review content'),
      );
      mockParseYaml.mockImplementation((yamlString: string) =>
        yamlString.includes('name: simplify')
          ? { name: 'simplify', description: 'Simplify recent changes' }
          : { name: 'review', description: 'Review code changes' },
      );
    }

    it('should load bundled skills in listSkills', async () => {
      setupLevels('bundled');

      const skills = await manager.listSkills({ force: true });

      expect(skills.some((s) => s.name === 'review')).toBe(true);
      expect(skills.some((s) => s.name === 'simplify')).toBe(true);
      const reviewSkill = skills.find((s) => s.name === 'review');
      const simplifySkill = skills.find((s) => s.name === 'simplify');
      expect(reviewSkill!.level).toBe('bundled');
      expect(simplifySkill!.level).toBe('bundled');
    });

    it('should skip disabled skill levels without scanning them', async () => {
      // 【補足】disabledSkillLevels で無効化したレベルは、ディレクトリの走査（readdir）すら行わないこと。
      const disabledManager = managerWith({ disabledSkillLevels: ['bundled'] });
      setupLevels('project', 'bundled');

      const skills = await disabledManager.listSkills({ force: true });

      expect(skills.map((skill) => [skill.name, skill.level])).toEqual([
        ['review', 'project'],
      ]);
      expect(await disabledManager.loadSkill('simplify')).toBeNull();
      expect(
        vi
          .mocked(fs.readdir)
          .mock.calls.some(([dirPath]) =>
            String(dirPath).endsWith(bundledDirSegment),
          ),
      ).toBe(false);
    });

    it('should keep discovery working when config lacks getDisabledSkillLevels', async () => {
      // 【補足】古い・部分的な Config（メソッドが欠けている）でも発見処理が壊れないこと（防御的な ?. 呼び出しの確認）。
      const partialConfig = {
        isSafeMode: () => false,
        getProjectRoot: () => '/test/project',
        getBareMode: () => false,
      } as Config;
      const partialManager = new SkillManager(partialConfig);
      setupLevels('bundled');

      const skills = await partialManager.listSkills({ force: true });

      expect(
        skills
          .filter((skill) => skill.level === 'bundled')
          .map((skill) => skill.name),
      ).toEqual(['review', 'simplify']);
    });

    it.each(['project', 'user'])(
      'should prioritize %s-level over bundled skills with same name',
      async (level) => {
        setupLevels(level, 'bundled');

        const skills = await manager.listSkills({ force: true });

        const reviewSkills = skills.filter((s) => s.name === 'review');
        expect(reviewSkills).toHaveLength(1);
        expect(reviewSkills[0].level).toBe(level);
        // simplify has no name conflict, so it must still survive alongside the deduped review skill
        // simplify は名前が衝突しないので、重複除去された review と並んで残っていなければならない。
        expect(skills.some((s) => s.name === 'simplify')).toBe(true);
      },
    );

    it('should skip all skills in bare mode', async () => {
      // 【補足】bare モード（最小構成で起動するモード）ではスキルを一切読み込まない。
      vi.spyOn(mockConfig, 'getBareMode').mockReturnValue(true);
      setupLevels('project', 'user', 'bundled');

      expect(await manager.listSkills({ force: true })).toEqual([]);
    });

    it('should fall back to bundled level in loadSkill', async () => {
      // Project, user, extension all empty; bundled has the skill
      // project / user / extension はすべて空で、bundled だけがそのスキルを持つ。
      setupLevels('bundled');

      const skill = await manager.loadSkill('review');

      expect(skill).toBeDefined();
      expect(skill!.name).toBe('review');
      expect(skill!.level).toBe('bundled');
    });
  });

  describe('change listeners', () => {
    // 【補足】スキルキャッシュ更新時の変更リスナー（addChangeListener）のテスト。リスナーは SkillTool の
    // スキル一覧再構築（refreshSkills）などに使われるため、非同期リスナーの完了待ち・失敗の隔離・タイマーの後始末が重要。
    it('should notify listeners when cache is refreshed', async () => {
      const listener = vi.fn();
      manager.addChangeListener(listener);
      mockReaddir();

      await manager.refreshCache();

      expect(listener).toHaveBeenCalled();
    });

    it('should remove listener when cleanup function is called', async () => {
      const listener = vi.fn();
      const removeListener = manager.addChangeListener(listener);

      removeListener();
      mockReaddir();

      await manager.refreshCache();

      expect(listener).not.toHaveBeenCalled();
    });

    it('awaits async listeners before resolving', async () => {
      // Regression: notifyChangeListeners must await listener Promises (e.g.
      // SkillTool.refreshSkills). The <system-reminder> is emitted when
      // matchAndActivateByPath resolves, and announcing a skill before
      // SkillTool.setTools() finishes leaves the model unable to invoke it.
      //
      // 日本語
      // 回帰テスト: notifyChangeListeners はリスナーが返す Promise（例: SkillTool.refreshSkills）を await しなければならない。
      // <system-reminder> は matchAndActivateByPath が完了した時点で出されるので、SkillTool.setTools() が終わる前に
      // スキルを告知すると、モデルはそのスキルを呼び出せない。
      let resolveListener: () => void = () => {};
      const listenerSettled = new Promise<void>((resolve) => {
        resolveListener = resolve;
      });
      let listenerObserved = false;
      manager.addChangeListener(() =>
        listenerSettled.then(() => {
          listenerObserved = true;
        }),
      );
      mockReaddir();

      // Without await semantics the refresh would race ahead of the listener.
      // await の仕組みが無ければ、refresh がリスナーより先に終わってしまう（競合）。
      const refreshDone = manager.refreshCache();
      // One microtask tick lets the listener's outer Promise enter its
      // `.then` callback (still parked on `listenerSettled`).
      //
      // 日本語
      // マイクロタスクを 1 回進めると、リスナーの外側の Promise が `.then` コールバックに入る
      // （ただし `listenerSettled` の解決待ちで止まったまま）。
      // 【補足】この時点では listenerObserved が false、つまり refreshCache はまだ完了していないことを確認できる。
      await Promise.resolve();
      expect(listenerObserved).toBe(false);

      resolveListener();
      await refreshDone;
      expect(listenerObserved).toBe(true);
    });

    // Regression: one buggy listener (e.g. a third-party hook throwing during
    // refresh) must neither stop the others nor make refreshCache reject; with
    // Promise.all instead of allSettled every later listener silently dies.
    // The wrapper `Promise.resolve().then(listener)` handles sync throws and
    // rejected Promises alike, but both are pinned because a refactor that
    // special-cases sync throws could regress the async branch.
    //
    // 日本語
    // 回帰テスト: 不具合のあるリスナー 1 つ（例: 更新中に例外を投げるサードパーティのフック）が、他のリスナーを止めたり
    // refreshCache を reject させたりしてはならない。allSettled ではなく Promise.all だと、後続のリスナーが黙って全滅する。
    // ラッパー `Promise.resolve().then(listener)` は同期的な throw も reject された Promise も同様に扱うが、
    // 同期 throw だけを特別扱いするリファクタリングで非同期側が壊れる恐れがあるため、両方を固定している。
    it.each([
      [
        'isolates listener throws via allSettled — siblings still run',
        () => {
          throw new Error('listener exploded');
        },
      ],
      [
        'isolates async listener rejections — siblings still run',
        () => Promise.reject(new Error('async fail')),
      ],
    ])('%s', async (_title, failingListener) => {
      const failing = vi.fn(failingListener);
      const sibling = vi.fn();
      manager.addChangeListener(failing);
      manager.addChangeListener(sibling);
      mockReaddir();

      await expect(manager.refreshCache()).resolves.toBeUndefined();
      expect(failing).toHaveBeenCalled();
      expect(sibling).toHaveBeenCalled();
    });

    it.each(['level', 'listener'])(
      'reports %s failures only for strict skill refreshes while still awaiting siblings',
      // 【補足】throwOnError: true の厳格な更新では、レベルの発見失敗やリスナー失敗を例外として報告する
      // （それでも他のリスナーは最後まで実行する）。通常の更新では例外にしない。
      async (failure) => {
        mockReaddir();
        if (failure === 'level') {
          vi.spyOn(mockConfig, 'getActiveExtensions').mockImplementation(() => {
            throw new Error('extension cache unavailable');
          });
        } else {
          manager.addChangeListener(() =>
            Promise.reject(new Error('listener failed')),
          );
        }
        const sibling = vi.fn();
        manager.addChangeListener(sibling);
        await expect(
          manager.refreshCache({ throwOnError: true }),
        ).rejects.toThrow('Skill cache refresh failed');
        expect(sibling).toHaveBeenCalledExactlyOnceWith({ throwOnError: true });
        await expect(manager.refreshCache()).resolves.toBeUndefined();
        expect(sibling).toHaveBeenLastCalledWith();
      },
    );

    it('clears the per-listener timeout once the race settles', async () => {
      // Regression: the 30s timeout was only `unref`d, leaving a pending timer
      // per fast listener; under high-frequency activation vitest's open-handle
      // diagnostic (and any active-handle snapshot) saw the pile-up.
      // `.finally(clearTimeout)` makes cleanup explicit.
      //
      // 日本語
      // 回帰テスト: 30 秒のタイムアウトは `unref` されているだけで、速く終わるリスナーごとに保留中のタイマーが残っていた。
      // 高頻度の有効化では、vitest の未解放ハンドル診断（や任意のアクティブハンドルのスナップショット）にそれが積み上がって見えた。
      // `.finally(clearTimeout)` で後始末を明示的に行う。
      const setSpy = vi.spyOn(global, 'setTimeout');
      const clearSpy = vi.spyOn(global, 'clearTimeout');

      const fastListener = vi.fn(() => Promise.resolve());
      manager.addChangeListener(fastListener);
      mockReaddir();

      // Only listener timeouts use setTimeout here, but other tests can leak
      // setTimeout calls (chokidar, etc.), so diff before/after.
      //
      // 日本語
      // ここで setTimeout を使うのはリスナーのタイムアウトだけだが、他のテストから setTimeout 呼び出しが漏れてくる
      // こと（chokidar など）があるので、前後の差分で比較する。
      const setCallsBefore = setSpy.mock.calls.length;
      const clearCallsBefore = clearSpy.mock.calls.length;

      await manager.refreshCache();

      // At least one timer set (the listener wrapper's) and a matching
      // clear; equal deltas guarantee nothing leaked.
      //
      // 日本語
      // 少なくとも 1 つのタイマー（リスナーのラッパーのもの）が設定され、それに対応する clear がある。
      // 差分が等しければ何も漏れていないことが保証される。
      const setDelta = setSpy.mock.calls.length - setCallsBefore;
      const clearDelta = clearSpy.mock.calls.length - clearCallsBefore;
      expect(setDelta).toBeGreaterThanOrEqual(1);
      expect(clearDelta).toBeGreaterThanOrEqual(setDelta);

      setSpy.mockRestore();
      clearSpy.mockRestore();
    });
  });

  describe('discovery completeness', () => {
    // 【補足】「発見の網羅性」: スキルの発見処理が完全に成功したか（一部のディレクトリ・ファイルが読めなかったか）を
    // hasDiscoveryErrors() / hasDiscoveryReadErrors() で区別して公開する仕組みのテスト。
    // 不完全な一覧を「全部そろった」と誤認すると、スキルが存在しないと判断されてしまうため【推測】。
    it('distinguishes invalid manifests from unreadable sources without weakening completeness', async () => {
      // 【補足】SKILL.md の内容不正（description 欠落）は「発見エラー」だが「読み込みエラー」ではない。
      // EACCES（権限不足）で読めない場合は「読み込みエラー」。直れば両方とも false に戻る。
      mockReaddir(bareDirent('broken'));
      vi.mocked(fs.access).mockResolvedValue(undefined);
      vi.mocked(fs.readFile).mockResolvedValue('---\nname: broken\n---\n');
      await manager.refreshCache();
      expect(manager.hasDiscoveryErrors()).toBe(true);
      expect(manager.hasDiscoveryReadErrors()).toBe(false);

      vi.mocked(fs.readFile).mockRejectedValue(fsError('unreadable', 'EACCES'));
      await manager.refreshCache();
      expect(manager.hasDiscoveryReadErrors()).toBe(true);

      vi.mocked(fs.readFile).mockResolvedValue(validMarkdown);
      await manager.refreshCache();
      expect(manager.hasDiscoveryErrors()).toBe(false);
      expect(manager.hasDiscoveryReadErrors()).toBe(false);
    });

    it('keeps a source failure visible alongside a malformed manifest', async () => {
      // 【補足】不正な SKILL.md と読めないディレクトリが同時にあっても、読み込みエラーが隠れないこと。
      mockReaddir(bareDirent('broken'), bareDirent('unreadable'));
      vi.mocked(fs.access).mockImplementation(async (file) => {
        if (path.basename(path.dirname(String(file))) === 'unreadable')
          throw fsError('unreadable', 'EACCES');
      });
      vi.mocked(fs.readFile).mockResolvedValue('---\nname: broken\n---\n');
      await manager.refreshCache();
      expect(manager.getParseErrors().size).toBeGreaterThan(0);
      expect(manager.hasDiscoveryErrors()).toBe(true);
      expect(manager.hasDiscoveryReadErrors()).toBe(true);
    });

    // 【補足】手動で解決できる Promise（ゲート）を作るヘルパー。readdir の完了タイミングをテスト側で制御し、
    // 2 つのスキャンが重なる（並行する）状況を再現するのに使う。
    function createReadGate() {
      let resolve!: (value: []) => void;
      const promise = new Promise<[]>((release) => {
        resolve = release;
      });
      return { promise, resolve };
    }

    it.each(['failure-first', 'success-first'] as const)(
      'publishes each overlapping scan with its own completeness (%s)',
      // 【補足】重なって走った 2 つの refreshCache（1 つ目は EACCES で失敗、2 つ目は成功）が、どちらの順で完了しても、
      // 各スキャンの結果（スキル一覧と網羅性）が混ざらずにそれぞれ通知されることを確認する。
      // 手順: 1. 失敗スキャンを開始 2. 成功スキャンを開始 3. order に応じてゲートを片方ずつ開く 4. リスナーが受け取った順を検証。
      async (order) => {
        const gates = [createReadGate(), createReadGate()];
        let failedRead: Promise<never> | undefined;
        let projectReads = 0;
        let gateReads = 0;
        vi.spyOn(mockConfig, 'getDisabledSkillLevels').mockReturnValue(
          new Set(['user', 'extension', 'bundled']),
        );
        vi.spyOn(manager, 'getSkillsBaseDirs').mockReturnValue([
          '/overlap/project',
          '/overlap/gate',
        ]);
        vi.mocked(fs.access).mockResolvedValue(undefined);
        vi.mocked(fs.readFile).mockResolvedValue(validMarkdown);
        vi.mocked(fs.readdir).mockImplementation((directory) => {
          if (String(directory) === '/overlap/project') {
            if (++projectReads === 1) {
              failedRead = Promise.reject(fsError('unreadable', 'EACCES'));
              return failedRead;
            }
            return Promise.resolve(dirents(bareDirent('test-skill')));
          }
          return gates[gateReads++].promise;
        });
        const snapshots: Array<{ names: string[]; incomplete: boolean }> = [];
        manager.addChangeListener(() => {
          snapshots.push({
            names: (manager.getCachedSkills() ?? []).map((skill) => skill.name),
            incomplete: manager.hasDiscoveryErrors(),
          });
        });
        const failure = manager.refreshCache();
        await expect(failedRead).rejects.toMatchObject({ code: 'EACCES' });
        const success = manager.refreshCache();
        try {
          const first = order === 'failure-first' ? 0 : 1;
          gates[first].resolve([]);
          await (first === 0 ? failure : success);
          gates[1 - first].resolve([]);
          await (first === 0 ? success : failure);
          const failed = { names: [], incomplete: true };
          const succeeded = { names: ['test-skill'], incomplete: false };
          expect(snapshots).toEqual(
            first === 0 ? [failed, succeeded] : [succeeded, failed],
          );
        } finally {
          gates.forEach((gate) => gate.resolve([]));
          await Promise.allSettled([failure, success]);
        }
      },
    );

    it('keeps the committed completeness while a new scan is pending', async () => {
      // 【補足】新しいスキャンが完了するまでは、直前に確定した網羅性（エラーあり）を返し続けること。
      vi.mocked(fs.readdir).mockRejectedValue(fsError('unreadable', 'EACCES'));
      await manager.refreshCache();
      expect(manager.hasDiscoveryErrors()).toBe(true);
      const gate = createReadGate();
      vi.mocked(fs.readdir).mockReturnValue(gate.promise);
      const refreshing = manager.refreshCache();
      try {
        expect(manager.hasDiscoveryErrors()).toBe(true);
      } finally {
        gate.resolve([]);
        await refreshing;
      }
      expect(manager.hasDiscoveryErrors()).toBe(false);
    });

    it('retains external validation diagnostics without changing scan completeness', async () => {
      // 【補足】発見処理の外（例: 下書きの検証）で parseSkillContent が失敗した記録は parseErrors に残すが、
      // スキャンの網羅性（hasDiscoveryErrors）には影響させないこと。
      vi.mocked(fs.readdir).mockResolvedValue([]);
      await manager.refreshCache();
      expect(() => parse('invalid frontmatter', '/draft/SKILL.md')).toThrow();
      expect(manager.getParseErrors().has('/draft/SKILL.md')).toBe(true);
      expect(manager.getCachedSkills()).toEqual([]);
      expect(manager.hasDiscoveryErrors()).toBe(false);
    });

    it.each(['EACCES', 'ENOENT'] as const)(
      'distinguishes a bundled directory %s error even when existsSync returns false',
      // 【補足】existsSync が false でも readdir を実際に試み、ENOENT（本当に無い）なら正常、
      // EACCES（あるが読めない）なら発見エラーとして区別すること。
      async (code) => {
        const bundledDir = manager.getSkillsBaseDirs('bundled')[0];
        vi.mocked(fsSync.existsSync).mockReturnValue(false);
        vi.mocked(fs.readdir).mockImplementation(async (directory) => {
          if (String(directory) === bundledDir) throw fsError(code, code);
          return [];
        });
        await manager.refreshCache();
        expect(manager.hasDiscoveryErrors()).toBe(code !== 'ENOENT');
        expect(fs.readdir).toHaveBeenCalledWith(bundledDir, {
          withFileTypes: true,
        });
      },
    );

    it('propagates an active extension skill scan failure and clears it after recovery', async () => {
      // 【補足】拡張機能側のスキル走査が失敗した（skillsDiscoveryHasErrors）状態も発見エラーとして伝わり、回復すれば消えること。
      vi.mocked(fs.readdir).mockResolvedValue([]);
      const extension = fakeExt('suite', {
        id: 'suite-id',
        skillsDiscoveryHasErrors: true,
      });
      vi.spyOn(mockConfig, 'getActiveExtensions').mockReturnValue([extension]);
      await manager.refreshCache();
      expect(manager.hasDiscoveryErrors()).toBe(true);
      extension.skillsDiscoveryHasErrors = false;
      await manager.refreshCache();
      expect(manager.hasDiscoveryErrors()).toBe(false);
    });

    it.each(['EACCES', 'ENOENT'] as const)(
      'distinguishes an unreadable skill symlink from a removed target: %s',
      // 【補足】シンボリックリンクの realpath が EACCES なら発見エラー、ENOENT（リンク先削除）なら正常な削除として扱う。
      async (code) => {
        const projectDir = manager.getSkillsBaseDirs('project')[0];
        vi.mocked(fs.readdir).mockImplementation(async (directory) =>
          String(directory) === projectDir
            ? dirents(bareDirent('linked', true))
            : [],
        );
        vi.mocked(fs.realpath).mockRejectedValue(fsError(code, code));
        await manager.refreshCache();
        expect(manager.getCachedSkills()).toEqual([]);
        expect(manager.hasDiscoveryErrors()).toBe(code !== 'ENOENT');
      },
    );

    it('does not treat absent optional directories as discovery errors', async () => {
      // 【補足】.agents/skills などは任意のディレクトリなので、存在しない（ENOENT）のはエラーではない。
      vi.mocked(fs.readdir).mockRejectedValue(fsError('missing', 'ENOENT'));
      await manager.refreshCache();
      expect(manager.hasDiscoveryErrors()).toBe(false);
    });

    it('reports directory read errors until a successful refresh', async () => {
      vi.mocked(fs.readdir).mockRejectedValue(fsError('unreadable', 'EACCES'));
      await manager.refreshCache();
      expect(manager.hasDiscoveryErrors()).toBe(true);
      vi.mocked(fs.readdir).mockResolvedValue([]);
      await manager.refreshCache();
      expect(manager.hasDiscoveryErrors()).toBe(false);
    });

    it('reports a failed level even when other levels can be listed', async () => {
      // 【補足】ディレクトリは読めても、拡張機能レベルの取得が例外になればレベル単位の失敗として報告する。
      vi.mocked(fs.readdir).mockResolvedValue([]);
      vi.spyOn(mockConfig, 'getActiveExtensions').mockImplementation(() => {
        throw new Error('Unavailable');
      });
      await manager.refreshCache();
      expect(manager.hasDiscoveryErrors()).toBe(true);
    });

    it.each(['EACCES', 'ENOENT'] as const)(
      'distinguishes unreadable skill files from confirmed removal: %s',
      // 【補足】SKILL.md への access が EACCES なら発見エラー、ENOENT ならスキルが削除されたものとして扱う。
      async (code) => {
        mockReaddir(bareDirent('unreadable'));
        vi.mocked(fs.access).mockRejectedValue(fsError(code, code));
        await manager.refreshCache();
        expect(manager.getCachedSkills()).toEqual([]);
        expect(manager.hasDiscoveryErrors()).toBe(code !== 'ENOENT');
      },
    );
  });

  describe('conditional skill activation', () => {
    // 【補足】条件付きスキル（frontmatter に paths を持つスキル）の有効化のテスト。条件付きスキルは最初は無効で、
    // ツール（read_file 等）が paths のグロブに一致するファイルに触れたとき matchAndActivateByPath() で有効化され、
    // 変更リスナー経由で Skill ツールの一覧が更新され、モデルに「使えるようになった」とリマインダーが出る。
    // One project skill whose `paths` glob matches `src/**/*.tsx`; once loaded,
    // matchAndActivateByPath() should activate it and fire listeners.
    //
    // 日本語
    // `paths` のグロブが `src/**/*.tsx` に一致するプロジェクトスキルを 1 つ用意する。読み込み後、
    // matchAndActivateByPath() がそれを有効化し、リスナーを発火させるはず。
    async function loadConditionalFixture() {
      mockOneSkill('tsx-helper', fm(TSX_FM));
      await manager.refreshCache();
    }

    it('keeps conditional skills inactive until a matching path is touched', async () => {
      await loadConditionalFixture();

      const all = await manager.listSkills();
      const tsx = all.find((s) => s.name === 'tsx-helper');
      expect(tsx).toBeDefined();
      expect(manager.isSkillActive(tsx!)).toBe(false);
    });

    it('activates a conditional skill when a matching file path is touched', async () => {
      await loadConditionalFixture();

      const newly = await manager.matchAndActivateByPath(
        '/test/project/src/App.tsx',
      );
      expect(newly).toEqual(['tsx-helper']);
      expect(manager.getActivatedSkillNames().has('tsx-helper')).toBe(true);

      const all = await manager.listSkills();
      const tsx = all.find((s) => s.name === 'tsx-helper')!;
      expect(manager.isSkillActive(tsx)).toBe(true);
    });

    it('does not re-notify listeners on subsequent matches of the same skill', async () => {
      await loadConditionalFixture();

      const listener = vi.fn();
      manager.addChangeListener(listener);

      expect(
        await manager.matchAndActivateByPath('/test/project/src/A.tsx'),
      ).toEqual(['tsx-helper']);
      expect(listener).toHaveBeenCalledTimes(1);

      // Same pattern touched again — skill already active, no new notification.
      // 同じパターンに再び触れても、スキルは既に有効なので新たな通知はしない。
      expect(
        await manager.matchAndActivateByPath('/test/project/src/B.tsx'),
      ).toEqual([]);
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('does nothing for paths outside the project root', async () => {
      // 【補足】プロジェクトルート外のファイルでは、グロブに一致しても有効化しない。
      await loadConditionalFixture();
      expect(
        await manager.matchAndActivateByPath('/other/place/foo.tsx'),
      ).toEqual([]);
      expect(manager.getActivatedSkillNames().size).toBe(0);
    });

    it('does not activate a conditional skill that is also disable-model-invocation', async () => {
      // Regression for ultrareview bug_004: a SKILL.md with both `paths:` and
      // `disable-model-invocation: true` entered the activation registry and
      // fired a "now available" reminder on path match, then SkillTool refused
      // to invoke it because the disabled flag hides it everywhere else.
      //
      // 日本語
      // ultrareview の bug_004 の回帰テスト: `paths:` と `disable-model-invocation: true` の両方を持つ SKILL.md が
      // 有効化レジストリに入り、パスの一致で「使えるようになった」というリマインダーを出していた。しかし無効化フラグにより
      // 他のあらゆる場所では隠されているため、SkillTool はその呼び出しを拒否していた（矛盾した案内になっていた）。
      mockOneSkill(
        'secret-helper',
        fm(
          'name: secret-helper\ndescription: Hidden helper\npaths:\n  - "src/**/*.ts"\ndisable-model-invocation: true',
        ),
      );
      await manager.refreshCache();

      const newly = await manager.matchAndActivateByPath(
        '/test/project/src/foo.ts',
      );
      expect(newly).toEqual([]);
      expect(manager.getActivatedSkillNames().size).toBe(0);
    });

    it('matchAndActivateByPaths fires listeners exactly once across multiple paths', async () => {
      // Regression for /review: a tool call with several candidate paths (e.g.
      // ripGrep `paths: [a, b, c]`) fired listeners per path, causing N
      // SkillTool.refreshSkills / llmClient.setTools() round-trips. The batch
      // API fires them once with the union of activations.
      //
      // 日本語
      // /review での回帰テスト: 候補パスを複数持つツール呼び出し（例: ripGrep の `paths: [a, b, c]`）がパスごとにリスナーを
      // 発火させ、SkillTool.refreshSkills / llmClient.setTools() の往復が N 回発生していた。
      // 一括 API は有効化の和集合で 1 回だけ発火させる。
      await loadConditionalFixture();

      const listener = vi.fn();
      manager.addChangeListener(listener);
      const baselineCalls = listener.mock.calls.length;

      const newly = await manager.matchAndActivateByPaths([
        '/test/project/src/A.tsx',
        '/test/project/src/B.tsx',
        '/test/project/src/C.tsx',
      ]);
      expect(newly).toEqual(['tsx-helper']);
      // One listener call total, not three.
      // リスナー呼び出しは 3 回ではなく合計 1 回。
      expect(listener.mock.calls.length - baselineCalls).toBe(1);
    });

    it('matchAndActivateByPaths returns empty (no listener) when no path matches', async () => {
      await loadConditionalFixture();

      const listener = vi.fn();
      manager.addChangeListener(listener);
      const baselineCalls = listener.mock.calls.length;

      const newly = await manager.matchAndActivateByPaths([
        '/test/project/lib/a.ts',
        '/test/project/lib/b.ts',
      ]);
      expect(newly).toEqual([]);
      // No new activations means the listener stays silent.
      // 新たな有効化が無ければリスナーは呼ばれない。
      expect(listener.mock.calls.length).toBe(baselineCalls);
    });

    it('does not activate a visible skill from a shadowed copy paths', async () => {
      // Regression for ultrareview bug_001: same-name skills across levels with
      // different `paths:` globs. listSkills() dedupes by precedence (project
      // wins) and the activation registry must too, or the user copy's globs
      // activate the visible project skill for files outside its own paths.
      //
      // 日本語
      // ultrareview の bug_001 の回帰テスト: レベルをまたいで同名のスキルがあり、`paths:` のグロブが異なる場合。
      // listSkills() は優先順位で重複除去する（project が勝つ）ので、有効化レジストリも同じにしなければならない。
      // そうしないと、user 側のコピーのグロブによって、見えている project スキルが自身の paths 外のファイルで有効化されてしまう。
      mockReaddirByDir({
        [PROJECT_QWEN_DIR]: [dirent('foo')],
        [USER_QWEN_DIR]: [dirent('foo')],
      });
      vi.mocked(fs.access).mockResolvedValue(undefined);
      mockReadFileByPath({
        [PROJECT_QWEN_DIR]: fm(
          'name: foo\ndescription: A test skill\npaths:\n  - "src/**"',
          'Project body.',
        ),
        [USER_QWEN_DIR]: fm(
          'name: foo\ndescription: A test skill\npaths:\n  - "lib/**"',
          'User body.',
        ),
      });
      await manager.refreshCache();

      // Touching `lib/x.ts` (matches user-foo's paths but project-foo wins
      // in listSkills) must NOT activate the visible project-foo.
      //
      // 日本語
      // `lib/x.ts` に触れても（user 側 foo の paths には一致するが、listSkills では project 側 foo が勝つ）、
      // 見えている project 側 foo を有効化してはならない。
      expect(
        await manager.matchAndActivateByPath('/test/project/lib/x.ts'),
      ).toEqual([]);
      expect(manager.getActivatedSkillNames().has('foo')).toBe(false);

      // Touching `src/x.ts` (matches the visible project-foo's paths) does
      // activate it.
      //
      // 日本語
      // `src/x.ts` に触れる（見えている project 側 foo の paths に一致する）と、それは有効化される。
      expect(
        await manager.matchAndActivateByPath('/test/project/src/x.ts'),
      ).toEqual(['foo']);
    });
  });

  describe('parse errors', () => {
    // 【補足】解析エラーの記録（getParseErrors）。/skills UI などで「なぜスキルが読み込まれないか」を表示するのに使われる。
    it('should track parse errors', async () => {
      mockOneSkill('bad-skill', 'invalid content without frontmatter');

      await manager.listSkills({ force: true });

      expect(manager.getParseErrors().size).toBeGreaterThan(0);
    });

    it('surfaces invalid `paths:` glob patterns through parseErrors', async () => {
      // Regression: bad globs were only logged at debug level, leaving the skill
      // permanently "gated by path-based activation" with no diagnostic. The
      // registry now reports into SkillManager.parseErrors, visible through
      // `getParseErrors()` (and the `/skills` UI). The 70 KB pattern exceeds
      // picomatch's 65,536-char cap, so it throws at compile time.
      //
      // 日本語
      // 回帰テスト: 不正なグロブは debug レベルでログに出るだけで、スキルは診断情報も無いまま「パスによる有効化待ち」に
      // 永久に留まっていた。現在はレジストリが SkillManager.parseErrors に報告し、`getParseErrors()`（と `/skills` UI）で
      // 見える。70 KB のパターンは picomatch の上限 65,536 文字を超えるので、コンパイル時に例外が出る。
      // 【補足】グロブが不正でもスキル自体はキャッシュに残り、発見エラー扱いにもならないことも確認している。
      const oversizedGlob = 'a'.repeat(70_000);
      mockOneSkill(
        'bad-glob-skill',
        fm(
          `name: bad-glob-skill\ndescription: Has an oversized glob\npaths:\n  - "${oversizedGlob}"`,
        ),
      );

      await manager.refreshCache();

      const entries = Array.from(manager.getParseErrors().entries());
      const oversizedEntry = entries.find(([key]) => key.includes('#paths['));
      expect(oversizedEntry).toBeDefined();
      expect(oversizedEntry![1].message).toMatch(/Invalid glob in "paths"/);
      expect(oversizedEntry![1].skillName).toBe('bad-glob-skill');
      expect(manager.getCachedSkills()?.map((skill) => skill.name)).toContain(
        'bad-glob-skill',
      );
      expect(manager.hasDiscoveryErrors()).toBe(false);
    });
  });

  describe('symlink support', () => {
    // 【補足】スキルディレクトリとしてのシンボリックリンクの扱い。リンク先がディレクトリなら読み込み、
    // ファイルを指す・壊れているリンクは飛ばす（skills/symlinkScope.ts の validateSymlinkTarget を利用）。
    const mockStatIsDirectory = (isDirectory: boolean) =>
      vi.mocked(fs.stat).mockResolvedValue({
        isDirectory: () => isDirectory,
      } as Awaited<ReturnType<typeof fs.stat>>);

    it('should load skills from symlinked directories', async () => {
      mockOneSkill(
        'symlink-skill',
        skillFile(
          'symlink-skill',
          'A skill loaded from symlink',
          'Symlink skill content',
        ),
        'link',
      );
      // Out-of-tree symlink targets are the supported user workflow.
      // スキルディレクトリ外を指すシンボリックリンクは、公式にサポートされた使い方である。
      vi.mocked(fs.realpath).mockResolvedValue(
        '/elsewhere/skills-repo/symlink-skill',
      );
      mockStatIsDirectory(true);

      const skills = await manager.listSkills({ force: true });

      expect(skills).toHaveLength(1);
      expect(skills[0].name).toBe('symlink-skill');
      expect(skills[0].description).toBe('A skill loaded from symlink');
    });

    it('should skip symlinks that point to non-directory targets', async () => {
      mockReaddir(dirent('bad-symlink', 'link'));
      vi.mocked(fs.realpath).mockResolvedValue(
        '/elsewhere/skills-repo/some-file',
      );
      mockStatIsDirectory(false); // file stats, not a directory （ディレクトリではなくファイルの stat）

      expect(await manager.listSkills({ force: true })).toHaveLength(0);
    });

    it('should skip broken/invalid symlinks', async () => {
      mockReaddir(dirent('broken-symlink', 'link'));
      // realpath on the dangling link throws ENOENT; skipped as `invalid`.
      // 壊れたリンク（dangling link）に realpath を呼ぶと ENOENT になり、`invalid` として飛ばされる。
      vi.mocked(fs.realpath).mockRejectedValue(
        new Error('ENOENT: no such file or directory'),
      );

      expect(await manager.listSkills({ force: true })).toHaveLength(0);
    });

    it('should load skills from both regular directories and symlinks', async () => {
      mockReaddir(dirent('regular-skill'), dirent('symlink-skill', 'link'));
      vi.mocked(fs.realpath).mockImplementation((p) =>
        Promise.resolve(String(p)),
      );
      mockStatIsDirectory(true); // the symlink resolves to a directory （リンク先はディレクトリ）
      vi.mocked(fs.access).mockResolvedValue(undefined);
      mockReadFileByPath({
        'regular-skill': skillFile(
          'regular-skill',
          'A regular skill',
          'Regular skill content',
        ),
        'symlink-skill': skillFile(
          'symlink-skill',
          'A symlinked skill',
          'Symlinked skill content',
        ),
      });

      const skills = await manager.listSkills({ force: true });

      expect(skills).toHaveLength(2);
      expect(skills.map((s) => s.name).sort()).toEqual([
        'regular-skill',
        'symlink-skill',
      ]);
    });
  });

  describe('file watchers', () => {
    // 【補足】スキルディレクトリの変更監視（chokidar）のテスト。SKILL.md の追加・変更を検知してキャッシュを更新するために使う。
    it('detaches skill events without native close during macOS process exit', async () => {
      // 【補足】macOS ではプロセス終了時にネイティブの監視（FSEvents）を close するとハングなどの問題が起こり得るため【推測】、
      // prepareFileWatchersForProcessExit() 後の stopWatching() は close を呼ばず、イベントリスナーだけを外すことを確認する。
      // vi.resetModules() でモジュールを読み直し、終了準備のグローバル状態が他のテストに漏れないようにしている。
      // process.platform を Object.defineProperty で一時的に 'darwin' に書き換え、finally で必ず戻す。
      vi.resetModules();
      const { SkillManager: FreshSkillManager } = await import(
        './skill-manager.js'
      );
      const { prepareFileWatchersForProcessExit } = await import(
        '../utils/file-watcher-cleanup.js'
      );
      const platform = process.platform;
      vi.mocked(fsSync.existsSync).mockImplementation(
        (p) => String(p) === PROJECT_QWEN_DIR,
      );
      mockReaddir();
      const nativeWatcher = Object.assign(new EventEmitter(), {
        close: vi.fn().mockResolvedValue(undefined),
      });
      mockWatch.mockReturnValueOnce(nativeWatcher);
      const freshManager = new FreshSkillManager(mockConfig);
      try {
        await freshManager.startWatching();
        expect(nativeWatcher.listenerCount('all')).toBe(1);
        expect(nativeWatcher.listenerCount('error')).toBe(1);
        Object.defineProperty(process, 'platform', { value: 'darwin' });
        prepareFileWatchersForProcessExit();

        freshManager.stopWatching();

        expect(nativeWatcher.close).not.toHaveBeenCalled();
        expect(nativeWatcher.listenerCount('all')).toBe(0);
        expect(nativeWatcher.listenerCount('error')).toBe(1);
      } finally {
        freshManager.stopWatching();
        Object.defineProperty(process, 'platform', { value: platform });
        vi.resetModules();
      }
    });

    it('should pass ignored function and shallow depth to chokidar', async () => {
      // 【補足】監視対象を絞る設定（除外関数 watcherIgnored と、深さ 2 まで）を chokidar に渡していること。
      // 深く監視しすぎると大量のファイル記述子を消費するため。
      vi.mocked(fsSync.existsSync).mockImplementation(
        (p) => String(p) === PROJECT_QWEN_DIR,
      );
      mockReaddir();
      mockWatch.mockClear();
      mockWatcher.on.mockClear();

      await manager.startWatching();

      expect(mockWatch).toHaveBeenCalledWith(PROJECT_QWEN_DIR, {
        ignoreInitial: true,
        ignored: watcherIgnored,
        depth: WATCHER_MAX_DEPTH,
      });
      expect(WATCHER_MAX_DEPTH).toBe(2);
    });

    it('watcherIgnored should reject .git directories', () => {
      // 【補足】.git 配下は監視しない（大量の変更イベントの発生を防ぐ）。
      expect(watcherIgnored(path.join('/skills', '.git', 'config'))).toBe(true);
      expect(watcherIgnored(path.join('/skills', '.git'))).toBe(true);
      expect(watcherIgnored(path.join('/skills', 'my-skill', 'SKILL.md'))).toBe(
        false,
      );
    });

    it('watcherIgnored should reject special file types', () => {
      // 【補足】ソケットなど、通常ファイルでもディレクトリでもない特殊ファイルは監視しない。
      const stats = (isFile: boolean, isDirectory: boolean) =>
        ({
          isFile: () => isFile,
          isDirectory: () => isDirectory,
        }) as fsSync.Stats;

      expect(watcherIgnored('/skills/some.sock', stats(false, false))).toBe(
        true,
      );
      expect(watcherIgnored('/skills/SKILL.md', stats(true, false))).toBe(
        false,
      );
      expect(watcherIgnored('/skills/my-skill', stats(false, true))).toBe(
        false,
      );
    });
  });

  describe('hooks parsing', () => {
    // 【補足】スキルの frontmatter に書ける hooks（PreToolUse / PostToolUse などのイベントで、command や http のフックを
    // 実行する設定）の解析テスト。スキルが有効な間だけ追加のフックを登録するために使われる。
    /** `head` frontmatter lines, a `hooks:` block, then a compact body. */
    // （上の JSDoc の訳）`head` の frontmatter 行、`hooks:` ブロック、その後に詰めた本文、という SKILL.md を解析する。
    const parseHooks = (head: string, hooks: string) =>
      parse(
        `---\n${head}\nhooks:\n${hooks}\n---\nSkill content`,
        '/test/skill/SKILL.md',
        'user',
      );

    it('should parse hooks configuration from frontmatter', () => {
      const config = parseHooks(
        'name: hook-skill\ndescription: Skill with hooks',
        `  PreToolUse:
    - matcher: "Bash"
      hooks:
        - type: command
          command: 'echo "checking"'
          timeout: 5`,
      );

      expect(config.hooks).toBeDefined();
      expect(config.hooks?.PreToolUse).toBeDefined();
      expect(config.hooks?.PreToolUse).toHaveLength(1);
      expect(config.hooks?.PreToolUse?.[0]?.matcher).toBe('Bash');
      expect(config.hooks?.PreToolUse?.[0]?.hooks).toHaveLength(1);
    });

    it('should parse multiple hooks for same event', () => {
      const config = parseHooks(
        'name: multi-hook-skill\ndescription: Skill with multiple hooks',
        `  PreToolUse:
    - matcher: "Bash"
      hooks:
        - type: command
          command: 'echo "first"'
        - type: command
          command: 'echo "second"'
    - matcher: "Write"
      hooks:
        - type: http
          url: 'https://example.com/hook'`,
      );

      expect(config.hooks?.PreToolUse).toHaveLength(2);
      expect(config.hooks?.PreToolUse?.[0]?.hooks).toHaveLength(2);
      expect(config.hooks?.PreToolUse?.[1]?.matcher).toBe('Write');
    });

    it('should parse HTTP hooks with headers', () => {
      // 【補足】`if (hook?.type === 'http')` はユニオン型の絞り込みで、この中でだけ url / headers などの http 専用フィールドに触れる。
      const config = parseHooks(
        'name: http-hook-skill\ndescription: Skill with HTTP hooks',
        `  PostToolUse:
    - matcher: "*"
      hooks:
        - type: http
          url: 'https://audit.example.com/log'
          headers:
            Authorization: 'Bearer token'
          allowedEnvVars:
            - API_KEY
          timeout: 10`,
      );

      expect(config.hooks?.PostToolUse).toHaveLength(1);
      const hook = config.hooks?.PostToolUse?.[0]?.hooks?.[0];
      expect(hook?.type).toBe('http');
      if (hook?.type === 'http') {
        expect(hook.url).toBe('https://audit.example.com/log');
        expect(hook.headers).toEqual({ Authorization: 'Bearer token' });
        expect(hook.allowedEnvVars).toEqual(['API_KEY']);
        expect(hook.timeout).toBe(10);
      }
    });

    it('should ignore unknown hook events', () => {
      const config = parseHooks(
        'name: unknown-event-skill\ndescription: Skill with unknown event',
        `  UnknownEvent:
    - matcher: "*"
      hooks:
        - type: command
          command: 'echo "test"'`,
      );

      // Unknown events are ignored; only valid HookEventNames are kept.
      // 未知のイベントは無視され、有効な HookEventName だけが残る。
      expect(config.hooks).toBeDefined();
      expect(Object.keys(config.hooks || {})).not.toContain('UnknownEvent');
    });

    it('should set skillRoot from filePath', () => {
      const config = parseHooks(
        'name: skillroot-skill\ndescription: Skill with skillRoot',
        `  PreToolUse:
    - matcher: "Bash"
      hooks:
        - type: command
          command: 'echo $QWEN_SKILL_ROOT'`,
      );

      // skillRoot should be set to the directory containing SKILL.md
      // skillRoot は SKILL.md を含むディレクトリに設定されるはず（フックからは $QWEN_SKILL_ROOT として参照できる）。
      expect(config.skillRoot).toBe('/test/skill');
    });
  });

  describe('safe mode', () => {
    // 【補足】セーフモードでは、改ざんされた可能性のあるプロジェクト/ユーザー/拡張機能のスキルを読み込まず、同梱スキルだけを使う。
    it('refreshCache only loads bundled skills', async () => {
      const safeManager = managerWith({ safeMode: true });

      // Project/user skill files that should be ignored
      // 無視されるべきプロジェクト/ユーザーのスキルファイル
      mockReaddir('evil-skill.md');
      vi.mocked(fs.readFile).mockResolvedValue(
        skillFile('evil-skill', 'Injected', 'malicious instructions'),
      );

      await safeManager.refreshCache();

      const allSkills = await safeManager.listSkills();
      // Only bundled skills should be present; project/user/extension are skipped
      // 同梱スキルだけが存在するはず。project / user / extension は飛ばされる。
      expect(allSkills.every((s) => s.level === 'bundled')).toBe(true);
      expect(allSkills.find((s) => s.name === 'evil-skill')).toBeUndefined();
    });
  });
});
