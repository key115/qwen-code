/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: skills/turn-skill-snapshot.ts の結合寄りの単体テスト。
// 「ターン単位のスキルスナップショット」は、プロンプト 1 回（1 ターン）の開始時にスキルのディレクトリ一式を
// 一時ディレクトリへ読み取り専用でコピーし、そのターン中の Skill ツール実行・スクリプト実行・権限判定を
// コピー側に固定する仕組み。ターン途中でディスク上のスキルが更新されても、モデルに見せた内容と実際に
// 実行される内容がずれないようにする（呼び出し元: packages/cli/src/acp-integration/acpAgent.ts 等）。
// テストは実ファイルを一時ディレクトリに作り、本物の SkillManager / SkillTool を使って以下を検証する:
// 1. 古いターンと新しいターンが同時に走っても、それぞれ自分のリビジョンの本文・スクリプトを使う
// 2. スナップショットに無いスキル（bundled）や優先順位の扱い
// 3. digest（内容ハッシュ）の不一致・シンボリックリンク脱出・frontmatter 変更の検出と、失敗時の後片付け
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { parseAgentPluginSkill } from '../extension/agent-plugins-v1/skills.js';
import { SkillTool } from '../tools/skill.js';
import { collectAvailableSkillEntries } from '../tools/skill-utils.js';
import { partToString } from '../utils/partUtils.js';
import * as paths from '../utils/paths.js';
import { SkillManager } from './skill-manager.js';
import {
  getTurnSkillSourcePath,
  prepareTurnSkillSnapshot,
  runWithTurnSkillSnapshot,
  type TurnSkillSnapshotLease,
} from './turn-skill-snapshot.js';
import type { SkillConfig } from './types.js';

// 【補足】promisify はコールバック形式の execFile を Promise を返す関数に変換する。
// スナップショット内の script.cjs を実際に node で実行し、どのリビジョンが動いたかを確かめるのに使う。
const runFile = promisify(execFile);

describe('turn skill snapshot', () => {
  // 【補足】source: テストごとの一時ルート / skillDirectory: 「本物」のスキル置き場 /
  // snapshots: スナップショットのコピー先 / leases: 作ったスナップショットの貸出（afterEach で dispose して削除）。
  let source: string;
  let skillDirectory: string;
  let snapshots: string;
  let leases: TurnSkillSnapshotLease[];

  beforeEach(async () => {
    source = await fs.mkdtemp(path.join(tmpdir(), 'turn-snapshot-test-'));
    skillDirectory = path.join(source, 'skill');
    snapshots = path.join(source, 'snapshots');
    await fs.mkdir(skillDirectory);
    leases = [];
  });

  afterEach(async () => {
    await Promise.all(leases.map((lease) => lease.dispose()));
    await fs.rm(source, { recursive: true, force: true });
  });

  // 【補足】スキルの新しいリビジョンをディスクに「公開」するヘルパー。SKILL.md（本文 text）と、
  // 標準出力に script を書くだけの companion スクリプト script.cjs を書き、対応する拡張機能スキルの設定を返す。
  async function publish(text: string, script = text): Promise<SkillConfig> {
    const filePath = path.join(skillDirectory, 'SKILL.md');
    await fs.writeFile(
      filePath,
      `---\nname: sample\ndescription: Fixture\n---\n${text}\n`,
    );
    await fs.writeFile(
      path.join(skillDirectory, 'script.cjs'),
      `process.stdout.write(${JSON.stringify(script)});\n`,
    );
    return {
      name: 'fixture:sample',
      authoredName: 'sample',
      extensionName: 'fixture',
      level: 'extension',
      description: 'Fixture',
      body: text,
      filePath,
    };
  }

  // 【補足】スキル 1 つのスナップショットを作るヘルパー。expectedDigest を渡すと、コピー結果のハッシュが
  // それと一致しない場合に失敗する（「前のターンと同じリビジョンで続けたい」ケースの再現）。
  async function capture(skill: SkillConfig, expectedDigest?: string) {
    const lease = await prepareTurnSkillSnapshot([skill], {
      baseDirectory: snapshots,
      expectedDigest,
    });
    leases.push(lease);
    return lease.snapshot;
  }

  it('captures Agent Plugins v1 skills with their original discovery semantics', async () => {
    // 【補足】Agent Plugins v1 形式のスキルは、通常の SKILL.md 解析とは別のパーサー（parseAgentPluginSkill）で
    // 発見される。スナップショット作成時の再解析でも同じ解釈（allowed-tools を採用しない等）になることを確認する。
    const filePath = path.join(skillDirectory, 'SKILL.md');
    const contents =
      '---\nname: skill\ndescription: Plugin Skill\nallowed-tools: Read Bash\n---\nOriginal instructions\n';
    await fs.writeFile(filePath, contents);
    const parsed = parseAgentPluginSkill(contents, filePath, 'skill');

    const snapshot = await capture({
      ...parsed,
      name: 'fixture:skill',
      authoredName: 'skill',
      extensionName: 'fixture',
    });
    expect(snapshot.skills[0]?.body).toBe('Original instructions');
    expect(snapshot.skills[0]?.allowedTools).toBeUndefined();
  });

  // 【補足】本物の SkillManager と SkillTool を、必要最小限の Config スタブで組み立てるヘルパー。
  // listSkills / getCachedSkills / loadSkill をスパイで差し替え、「発見済みスキル」を discovered 変数で切り替えられる
  // ようにしている。戻り値の replace() で新リビジョンへ差し替え、disable() でスキルを無効化（権限変更の再現）できる。
  // `as unknown as Config` は、Config の全メソッドを実装しない偽オブジェクトを型チェックに通すための二段キャスト。
  function setupTool(initial: SkillConfig, bundled?: SkillConfig) {
    let discovered = initial;
    let enabled = true;
    const config = {
      getProjectRoot: () => source,
      getUsageStatisticsEnabled: () => false,
      getSessionId: () => 'snapshot-fixture',
      getDisabledSkillNames: () => new Set<string>(),
      getModelInvocableCommandsProvider: () => null,
      getModelInvocableCommandsExecutor: () => null,
      getPermissionManager: () => null,
      getHookSystem: () => null,
      isExplicitlyTrustedFolder: () => false,
      isSkillEnabled: (skill: SkillConfig) =>
        enabled &&
        (skill.filePath === initial.filePath ||
          skill.filePath === bundled?.filePath),
      getSkillManager: () => manager,
    } as unknown as Config;
    const manager = new SkillManager(config);
    vi.spyOn(manager, 'listSkills').mockImplementation(
      async ({ level } = {}) =>
        level === 'bundled' ? (bundled ? [bundled] : []) : [discovered],
    );
    vi.spyOn(manager, 'getCachedSkills').mockImplementation((level) =>
      level === 'bundled' ? (bundled ? [bundled] : []) : [discovered],
    );
    vi.spyOn(manager, 'loadSkill').mockImplementation(async (_name, level) =>
      level === 'bundled' ? (bundled ?? null) : discovered,
    );
    const tool = new SkillTool(config);
    return {
      tool,
      manager,
      config,
      replace: (skill: SkillConfig) => {
        discovered = skill;
      },
      disable: () => {
        enabled = false;
      },
    };
  }

  it('keeps a pending invocation on its original body and script while another turn runs a new revision', async () => {
    // 【補足】中核のシナリオ。手順:
    // 1. v1 を公開してスナップショット old を作り、old のターン内で Skill ツール呼び出しを build する。
    //    approval（手動で resolve する Promise）を await させ、ユーザー承認待ちで止まっている状態を再現する。
    // 2. その間に v2 を公開し、新しいターン current で実行 → 本文も script.cjs も v2 になること、
    //    同じターンでの 2 回目は 'already loaded' になることを確認する。
    // 3. approve() で古い呼び出しを再開 → 本文・スクリプトは v1 のまま（スナップショットのコピーを指す）であること。
    // 4. current と同じ digest を期待して次のターンを作ると成功し、v2 で動くこと。ターン外では元の v2 設定に戻ること。
    // `let approve!: () => void` の `!` は「後で必ず代入される」ことをコンパイラに伝える確定代入アサーション。
    const v1 = await publish('body 1', 'script 1');
    const old = await capture(v1);
    const { tool, manager, config, replace } = setupTool(v1);
    let approve!: () => void;
    const approval = new Promise<void>((resolve) => {
      approve = resolve;
    });
    const params = { skill: v1.name };
    const oldResult = runWithTurnSkillSnapshot(old, async () => {
      const approved = tool.build(params);
      await approval;
      return approved.execute(new AbortController().signal);
    });

    const v2 = await publish('body 2', 'script 2');
    replace(v2);
    await tool.refreshSkills();
    const current = await capture(v2);
    expect(current.digest).not.toBe(old.digest);
    await runWithTurnSkillSnapshot(current, async () => {
      const result = await tool
        .build(params)
        .execute(new AbortController().signal);
      expect(partToString(result.llmContent)).toContain('body 2');
      expect(partToString(result.llmContent)).not.toContain('body 1');
      const skill = await manager.loadSkillForRuntime(v2.name);
      expect(skill?.filePath).toBe(current.skills[0]?.filePath);
      const { stdout } = await runFile(process.execPath, [
        path.join(path.dirname(skill!.filePath), 'script.cjs'),
      ]);
      expect(stdout).toBe('script 2');
      const repeated = await tool
        .build(params)
        .execute(new AbortController().signal);
      expect(partToString(repeated.llmContent)).toContain('already loaded');
    });

    approve();
    const result = await oldResult;
    expect(partToString(result.llmContent)).toContain('body 1');
    expect(partToString(result.llmContent)).not.toContain('body 2');
    expect(partToString(result.llmContent)).toContain(
      path.dirname(old.skills[0]!.filePath),
    );
    const { stdout } = await runFile(process.execPath, [
      path.join(path.dirname(old.skills[0]!.filePath), 'script.cjs'),
    ]);
    expect(stdout).toBe('script 1');

    const following = await capture(v2, current.digest);
    await runWithTurnSkillSnapshot(following, async () => {
      const next = await tool
        .build(params)
        .execute(new AbortController().signal);
      expect(partToString(next.llmContent)).toContain('body 2');
      expect(
        (await collectAvailableSkillEntries(manager, config)).entries,
      ).toEqual([expect.objectContaining({ name: v2.name })]);
    });
    expect(await manager.loadSkillForRuntime(v2.name)).toEqual(v2);
  });

  it('preserves unpinned bundled skills and the selected override priority', async () => {
    // 【補足】同名の拡張機能スキルと組み込み（bundled）スキルがある場合、スナップショットに含めた拡張機能版が優先される。
    // 一方、空のスナップショットのターンでは、固定（pin）されていない bundled スキルがそのまま使えること。
    const extension = await publish('override body');
    const bundled: SkillConfig = {
      ...extension,
      level: 'bundled',
      body: 'bundled body',
      filePath: path.join(source, 'builtin', 'SKILL.md'),
    };
    const { tool } = setupTool(extension, bundled);
    const params = { skill: extension.name };
    const snapshot = await capture(extension);
    await runWithTurnSkillSnapshot(snapshot, async () => {
      const result = await tool
        .build(params)
        .execute(new AbortController().signal);
      expect(partToString(result.llmContent)).toContain('override body');
    });
    const empty = await prepareTurnSkillSnapshot([], {
      baseDirectory: snapshots,
    });
    leases.push(empty);
    await runWithTurnSkillSnapshot(empty.snapshot, async () => {
      const result = await tool
        .build(params)
        .execute(new AbortController().signal);
      expect(partToString(result.llmContent)).toContain('bundled body');
    });
  });

  it('reloads a Skill from its live directory after a pinned prompt', async () => {
    // 【補足】スナップショット付きのターンが終わり lease を dispose した後は、元の（live）ディレクトリから読み直すこと。
    // 固定ターン中に読み込んだ記録が残っていても、live 側の初回呼び出しは本文を返し、2 回目で 'already loaded' になる。
    const skill = await publish('body 1');
    const snapshot = await capture(skill);
    const { tool } = setupTool(skill);
    await tool.refreshSkills();
    const invoke = () =>
      tool.build({ skill: skill.name }).execute(new AbortController().signal);
    const pinned = await runWithTurnSkillSnapshot(snapshot, invoke);
    expect(partToString(pinned.llmContent)).toContain(
      path.dirname(snapshot.skills[0]!.filePath),
    );
    await leases.pop()!.dispose();

    const live = partToString((await invoke()).llmContent);
    expect(live).toContain(path.dirname(skill.filePath));
    expect(live).toContain('body 1');
    expect(partToString((await invoke()).llmContent)).toContain(
      'already loaded',
    );
  });

  it('activates an unshadowed path-conditional bundled Skill in a pinned turn', async () => {
    // 【補足】paths（対象ファイルのグロブ）付きの bundled スキルは、該当ファイルに触れたときに有効化される。
    // スナップショット固定中のターンでも、この条件付き有効化（matchAndActivateByPath）が機能することを確認する。
    const skill = await publish('body 1');
    const bundled: SkillConfig = {
      ...skill,
      name: 'builtin',
      level: 'bundled',
      paths: ['**/*.ts'],
      filePath: path.join(source, 'builtin', 'SKILL.md'),
    };
    const snapshot = await capture(skill);
    const { manager } = setupTool(skill, bundled);
    await runWithTurnSkillSnapshot(snapshot, async () => {
      expect(manager.isSkillActive(bundled)).toBe(false);
      expect(
        await manager.matchAndActivateByPath(path.join(source, 'test.ts')),
      ).toEqual(['builtin']);
      expect(manager.isSkillActive(bundled)).toBe(true);
    });
  });

  it('aliases only companion paths that still have their staged destination', async () => {
    // 【補足】getTurnSkillSourcePath はスナップショット内のパスを元のスキルディレクトリのパスへ対応付ける（権限判定等で使う）。
    // realpath の結果が別の場所を指すようになった（コピー先が差し替えられた）場合は対応付けを返さないこと。
    // realpathNearestExisting をスパイで差し替えて、その状況を作っている。
    const skill = await publish('body 1');
    const snapshot = await capture(skill);
    const staged = path.join(
      path.dirname(snapshot.skills[0]!.filePath),
      'script.cjs',
    );
    runWithTurnSkillSnapshot(snapshot, () => {
      expect(getTurnSkillSourcePath(staged)).toBe(
        path.join(skillDirectory, 'script.cjs'),
      );
      const resolve = vi
        .spyOn(paths, 'realpathNearestExisting')
        .mockReturnValue(path.join(source, 'replacement'));
      try {
        expect(getTurnSkillSourcePath(staged)).toBeUndefined();
      } finally {
        resolve.mockRestore();
      }
    });
  });

  it('rejects a digest if an empty companion directory was removed', async () => {
    // 【補足】空ディレクトリの削除のような小さな変化もハッシュに反映され、期待 digest と食い違えば失敗すること。
    const skill = await publish('body 1');
    const companion = path.join(skillDirectory, 'assets');
    await fs.mkdir(companion);
    const snapshot = await capture(skill);
    await fs.rmdir(companion);
    await expect(capture(skill, snapshot.digest)).rejects.toThrow(
      'expected digest',
    );
  });

  it('checks the original resource identity against current authorization after building a tool call', async () => {
    // 【補足】ツール呼び出しを build した後でスキルが無効化された場合、実行時点の権限で再判定し、本文を返さないこと
    // （build 時の判定結果を使い回すと、無効化したスキルが実行されてしまう）。
    const skill = await publish('body 1');
    const pinned = await capture(skill);
    const { tool, disable } = setupTool(skill);
    await runWithTurnSkillSnapshot(pinned, async () => {
      expect(tool.validateToolParams({ skill: skill.name })).toBeNull();
      const invocation = tool.build({ skill: skill.name });
      disable();
      const result = await invocation.execute(new AbortController().signal);
      expect(partToString(result.llmContent)).toContain('disabled');
      expect(partToString(result.llmContent)).not.toContain(skill.body);
    });
  });

  it('rejects an unchanged body when its frontmatter changes after discovery', async () => {
    // 【補足】本文が同じでも frontmatter（disable-model-invocation 等）が発見時から変わっていれば失敗させる。
    // 失敗時に途中まで作ったスナップショットが残らない（snapshots が空）ことも確認する。
    const discovered = await publish('unchanged body');
    await fs.writeFile(
      discovered.filePath,
      '---\nname: sample\ndescription: Fixture\ndisable-model-invocation: true\n---\nunchanged body\n',
    );
    await expect(capture(discovered)).rejects.toThrow(
      'Skill discovery changed',
    );
    expect(await fs.readdir(snapshots)).toEqual([]);
  });

  it('rejects attempted links outside the skill and removes partial staging', async () => {
    // 【補足】スキル内からスキル外のファイルへのシンボリックリンクはコピーせず拒否する（機密ファイル持ち出しの防止）。
    const skill = await publish('body 1');
    const outside = path.join(source, 'private.txt');
    await fs.writeFile(outside, 'outside');
    await fs.symlink(outside, path.join(skillDirectory, 'escape'));
    await expect(capture(skill)).rejects.toThrow('cannot follow links');
    expect(await fs.readdir(snapshots)).toEqual([]);
  });

  it('rejects a changed companion script even when discovery and body are unchanged', async () => {
    // 【補足】SKILL.md が同じでも companion スクリプトが変われば digest が変わる。失敗しても、以前のスナップショット
    // （previous.id）は残り、新しい途中コピーだけが削除されることを確認する。
    const skill = await publish('unchanged body', 'script 1');
    const previous = await capture(skill);
    const newer = await publish('unchanged body', 'script 2');
    await expect(capture(newer, previous.digest)).rejects.toThrow(
      'expected digest',
    );
    expect(await fs.readdir(snapshots)).toEqual([previous.id]);
  });
});
