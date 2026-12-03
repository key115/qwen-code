/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スキル読み込み時に「再インストールの残骸ディレクトリ」を除外する
// フィルターのテスト。スキルの再インストール（packages/cli/src/acp-integration/skill-management.ts
// などの installSkill）は、旧版を `<slug>.backup-<pid>-<timestamp>` に退避し、新版を
// `<slug>.installing-<pid>-<timestamp>` に展開してから入れ替える。途中でプロセスが落ちると
// これらが残り、有効な SKILL.md を持つので重複スキルとして読み込まれてしまう。
// skill-load.ts の loadSkillsFromDir() と skill-manager.ts の SkillManager.loadSkillsFromDir() の
// 両方が同じ正規表現（末尾固定の `\.backup-\d+-\d+$` など）で残骸だけを除外することを確認する。
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import { loadSkillsFromDir } from './skill-load.js';
import { SkillManager } from './skill-manager.js';
import { makeFakeConfig } from '../test-utils/config.js';

// Mock file system operations （ファイルシステム操作をモックする）
vi.mock('fs/promises');
vi.mock('os');

// 【補足】SkillManager はスキルディレクトリの変更監視に chokidar を使うため、本物の監視が
// 始まらないようダミーの watcher（on/close を持つだけ）を返すモックに差し替える。
const { mockWatch } = vi.hoisted(() => {
  const mockWatcher = {
    on: vi.fn().mockReturnThis(),
    close: vi.fn().mockResolvedValue(undefined),
  };
  const mockWatch = vi.fn().mockReturnValue(mockWatcher);
  return { mockWatch };
});

vi.mock('chokidar', () => ({
  watch: mockWatch,
}));

// Mock yaml parser - use vi.hoisted for proper hoisting
// 日本語: YAML パーサーをモックする。vi.mock() の巻き上げに間に合うよう vi.hoisted を使う。
const mockParseYaml = vi.hoisted(() => vi.fn());

vi.mock('../utils/yaml-parser.js', () => ({
  parse: mockParseYaml,
  stringify: vi.fn(),
}));

const TEST_HOME = '/home/user';
const BASE_DIR = '/test/skills';

// Entries seeded into the skills directory: one real skill, two crashed
// reinstall artifacts shaped like the ones `installSkill` leaves behind
// (`<slug>.backup-<pid>-<timestamp>` / `<slug>.installing-<pid>-<timestamp>`),
// and legitimate skill dirs that must still load: a name merely containing
// `.backup-` (`db.backup-2024`), a name continuing after the two digit
// groups (`db.backup-2024-1234-archive`, pins the `$` end anchor), and a
// name with a hyphen instead of a dot before `backup-`
// (`data-backup-2024-06`, pins the literal `\.` requirement).
//
// 日本語
// スキルディレクトリに置くエントリ: 本物のスキル 1 つ、`installSkill` が残すのと同じ形の
// クラッシュした再インストールの残骸 2 つ（`<slug>.backup-<pid>-<timestamp>` /
// `<slug>.installing-<pid>-<timestamp>`）、そしてまだ読み込まれなければならない正当なスキルディレクトリ:
// 名前に `.backup-` を含むだけのもの（`db.backup-2024`）、2 つの数字グループの後にも続く名前
// （`db.backup-2024-1234-archive`。正規表現の `$` 末尾アンカーを固定する）、`backup-` の前が
// ドットではなくハイフンの名前（`data-backup-2024-06`。リテラル `\.` が必須であることを固定する）。
// 【補足】dirEntry は fs.readdir(..., { withFileTypes: true }) が返す Dirent の最小限の偽物。
const dirEntry = (name: string) => ({
  name,
  isDirectory: () => true,
  isFile: () => false,
  isSymbolicLink: () => false,
});

// 【補足】fs.readdir / fs.access / fs.readFile と YAML パーサーのモックをまとめて設定する。
function seedSkillsDir(): void {
  vi.mocked(fs.readdir).mockResolvedValue([
    dirEntry('my-skill'),
    dirEntry('my-skill.backup-12345-1753901234567'),
    dirEntry('my-skill.installing-12345-1753901234568'),
    dirEntry('db.backup-2024'),
    dirEntry('db.backup-2024-1234-archive'),
    dirEntry('data-backup-2024-06'),
  ] as unknown as Awaited<ReturnType<typeof fs.readdir>>);

  vi.mocked(fs.access).mockResolvedValue(undefined);

  // Every seeded dir carries a valid SKILL.md whose frontmatter name
  // identifies which directory it came from.
  // 日本語
  // 置いたディレクトリにはすべて有効な SKILL.md があり、フロントマターの name で
  // どのディレクトリから読まれたかが分かるようにしている。
  // 【補足】includes() で判定するので、より具体的なパス（`db.backup-2024-1234-archive`）を
  // 短いもの（`db.backup-2024`）より先に判定する順序になっている。
  vi.mocked(fs.readFile).mockImplementation((filePath) => {
    const pathStr = String(filePath);
    if (pathStr.includes('my-skill.backup-')) {
      return Promise.resolve(`---
name: stale-backup
description: Stale backup artifact
---
body`);
    }
    if (pathStr.includes('my-skill.installing-')) {
      return Promise.resolve(`---
name: stale-staging
description: Stale staging artifact
---
body`);
    }
    if (pathStr.includes('db.backup-2024-1234-archive')) {
      return Promise.resolve(`---
name: db-2024-archive
description: Legitimate dir continuing after the digit groups
---
body`);
    }
    if (pathStr.includes('db.backup-2024')) {
      return Promise.resolve(`---
name: db-2024
description: Legitimate dir with backup in its name
---
body`);
    }
    if (pathStr.includes('data-backup-2024-06')) {
      return Promise.resolve(`---
name: data-backup-skill
description: Legitimate dir with hyphen before backup-
---
body`);
    }
    if (pathStr.includes('my-skill')) {
      return Promise.resolve(`---
name: real-skill
description: The real skill
---
body`);
    }
    return Promise.reject(new Error('File not found'));
  });

  // 【補足】YAML パーサーはモックなので、正規表現で name と description を取り出すだけの簡易版にする。
  mockParseYaml.mockImplementation((yamlString: string) => {
    const text = String(yamlString);
    const name = /name:\s*(\S+)/.exec(text)?.[1];
    const description = /description:\s*(.+)/.exec(text)?.[1];
    return { name, description };
  });
}

// 【補足】読み込まれるべきスキル名（ソート済み）。stale-backup / stale-staging が含まれないことが要点。
const EXPECTED_LOADED = [
  'data-backup-skill',
  'db-2024',
  'db-2024-archive',
  'real-skill',
];

describe('install artifact filtering', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // 【補足】os もモックしているため、ホームディレクトリと一時ディレクトリの値を固定する。
    vi.mocked(os.homedir).mockReturnValue(TEST_HOME);
    vi.mocked(os.tmpdir).mockReturnValue('/tmp');
    seedSkillsDir();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】skill-load.ts 側のスタンドアロン関数 loadSkillsFromDir() のフィルターを検証。
  it('skill-load: filters reinstall artifacts but loads legit `.backup-` dirs', async () => {
    const skills = await loadSkillsFromDir(BASE_DIR);

    expect(skills.map((s) => s.name).sort()).toEqual(EXPECTED_LOADED);
  });

  // 【補足】SkillManager 側にも同じ読み込み処理があるため、両者のフィルターが揃っていることを検証。
  it('skill-manager: filters reinstall artifacts but loads legit `.backup-` dirs', async () => {
    const manager = new SkillManager(makeFakeConfig({}));

    const skills = await manager.loadSkillsFromDir(BASE_DIR, 'project');

    expect(skills.map((s) => s.name).sort()).toEqual(EXPECTED_LOADED);
  });
});
