/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: dynamicSkillDiscovery.ts の discoverAndRegisterDynamicSkills() の単体テスト。
// この関数は「ツールが触ったファイルの祖先ディレクトリにあるスキルディレクトリを探す
// （discoverSkillDirsForPaths）→ 各ディレクトリの SKILL.md を読む（loadSkillsFromDir）→
// SkillManager に動的スキルとして登録する（addDynamicSkills）」という一連の流れを担う。
// 呼び出し元は tools/jit-context.ts（ファイル操作時に必要なコンテキストをその場で読み込む JIT 処理）。
// ここではファイルシステムに触れず、各段階をモックして「どの引数で何が呼ばれるか」だけを検証する
// （実ファイルを使う版は dynamicSkillDiscovery.integration.test.ts）。

// 【補足】ディレクトリ探索はモック化し、既定では「何も見つからない（[]）」を返す。
// テストごとに mockResolvedValueOnce / mockImplementationOnce で見つかるディレクトリを指定する。
// vi.mock は import より前に巻き上げ（hoist）られるので、下の import はモック版を受け取る。
vi.mock('./discoverSkillDirs.js', () => ({
  discoverSkillDirsForPaths: vi.fn().mockResolvedValue([]),
}));

// 【補足】@qwen-code/resource は本物（importOriginal）を基にしつつ、loadSkillsFromDir だけ差し替える。
// 既定ではスキル 'dynamic-skill' を 1 件読み込んだことにする（SKILL.md の実ファイルは不要）。
vi.mock('@qwen-code/resource', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/resource')>()),
  loadSkillsFromDir: vi.fn().mockResolvedValue([
    {
      name: 'dynamic-skill',
      description: 'dynamic skill',
      location: '/app/packages/.agents/skills/dynamic-skill/SKILL.md',
      body: 'body',
    },
  ]),
}));

import { discoverSkillDirsForPaths } from './discoverSkillDirs.js';
import { discoverAndRegisterDynamicSkills } from './dynamicSkillDiscovery.js';
import { loadSkillsFromDir } from '@qwen-code/resource';
import type { SkillManager } from './skillManager.js';
import { CONFIG_DIR } from '../utils/paths.js';

describe('discoverAndRegisterDynamicSkills', () => {
  // 【補足】SkillManager 全体ではなく、関数が使う 2 メソッドだけを持つ偽オブジェクト（スタブ）を使う。
  // Pick<T, K> は T から K のプロパティだけを取り出した型。Java でいう「必要なメソッドだけの
  // インターフェースを実装したテスト用クラス」に相当する。
  let skillManager: Pick<
    SkillManager,
    'hasDynamicSkillDir' | 'addDynamicSkills'
  >;

  beforeEach(() => {
    vi.clearAllMocks();
    skillManager = {
      hasDynamicSkillDir: vi.fn().mockReturnValue(false),
      addDynamicSkills: vi.fn(),
    };
  });

  // 迟到的 Skill 内容不得注册，且取消后仍可重新发现该目录。
  // （訳）キャンセル後に遅れて届いたスキル内容は登録してはならず、キャンセル後もそのディレクトリは再発見できること。
  // 【補足】手順:
  //   1. 探索がディレクトリを「確認済み（checkedDirs）」に追加して返す。
  //   2. loadSkillsFromDir は started() で開始を通知し、finish() が呼ばれるまで止まる（手動で制御する Promise）。
  //   3. 読み込み中に AbortController.abort() でキャンセルし、その後 finish() で読み込みを完了させる。
  //   4. 関数は abort の理由（reason）で reject し、addDynamicSkills は呼ばれない。
  //   5. 2 回目の呼び出しでは、前回の確認済み情報が引き継がれていない（has(directory) が false）。
  // signal があると関数はローカルのコピー集合で確認済みを管理し、成功時だけ本体に反映する。
  // これが無いと、キャンセルされたディレクトリが「確認済み」として残り、二度とスキルが読み込まれなくなる。
  it('does not register late skills or retain cancelled directory checks', async () => {
    const directory = '/app/src/.qwen/skills';
    let finish!: () => void;
    let started!: () => void;
    const loading = new Promise<void>((resolve) => {
      started = resolve;
    });
    vi.mocked(discoverSkillDirsForPaths).mockImplementationOnce(
      async (_paths, _cwd, options) => {
        options?.checkedDirs?.add(directory);
        return [directory];
      },
    );
    vi.mocked(loadSkillsFromDir).mockImplementationOnce(async () => {
      started();
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return [
        {
          name: 'late',
          description: 'late',
          skillRoot: directory,
          location: directory + '/SKILL.md',
          body: 'late',
        },
      ];
    });
    const parent = new AbortController();
    const reason = new Error('Read cancelled');
    const pending = discoverAndRegisterDynamicSkills({
      accessedPaths: ['/app/src/file.ts'],
      cwd: '/app',
      skillManager,
      signal: parent.signal,
    });
    // 【補足】reject を値に変換しておき、未処理の Promise 拒否（unhandled rejection）を避けつつ結果を検証する。
    const outcome = pending.then(
      () => undefined,
      (error: unknown) => error,
    );
    await loading;
    parent.abort(reason);
    finish();
    expect(await outcome).toBe(reason);
    expect(skillManager.addDynamicSkills).not.toHaveBeenCalled();
    await discoverAndRegisterDynamicSkills({
      accessedPaths: ['/app/src/file.ts'],
      cwd: '/app',
      skillManager,
    });
    const lastOptions = vi
      .mocked(discoverSkillDirsForPaths)
      .mock.calls.at(-1)?.[2];
    expect(lastOptions?.checkedDirs?.has(directory)).toBe(false);
  });

  // 【補足】互換用スイッチ loadFromAgentsDirectory（旧 .agents/skills も探索する）が
  // 探索関数にそのまま渡されることを検証する。
  it('passes the compatibility switch to skill directory discovery', async () => {
    await discoverAndRegisterDynamicSkills({
      accessedPaths: ['/app/src/file.ts'],
      cwd: '/app',
      loadFromAgentsDirectory: true,
      skillManager,
    });

    expect(discoverSkillDirsForPaths).toHaveBeenCalledWith(
      ['/app/src/file.ts'],
      '/app',
      expect.objectContaining({ loadFromAgentsDirectory: true }),
    );
  });

  // 【補足】見つかったディレクトリごとに loadSkillsFromDir が呼ばれ、メタデータが正しく付くことを検証する:
  //   - resourceOrigin.base: 親が CONFIG_DIR（.qwen）なら 'project_config'、それ以外（.agents）は 'project_agents'
  //   - ancestorDepth: cwd（/app）から祖先ディレクトリ（packages/frontend）までの階層数 = 2
  //   - source: .qwen 由来は 'configured'、.agents 由来は 'legacy-agents'
  // SkillManager は depth と source を、同名スキルが衝突したときの優先順位付けに使う。
  // 【推測】addDynamicSkills の期待値で '.qwen' を直書きしているのは CONFIG_DIR が '.qwen' である前提。
  it('loads new directories and registers depth and source metadata', async () => {
    vi.mocked(discoverSkillDirsForPaths).mockResolvedValueOnce([
      '/app/packages/frontend/.agents/skills',
      '/app/packages/frontend/.qwen/skills',
    ]);

    const changed = await discoverAndRegisterDynamicSkills({
      accessedPaths: ['/app/packages/frontend/src/file.ts'],
      cwd: '/app',
      loadFromAgentsDirectory: true,
      skillManager,
    });

    expect(changed).toBe(true);
    expect(loadSkillsFromDir).toHaveBeenCalledTimes(2);
    expect(loadSkillsFromDir).toHaveBeenCalledWith(
      '/app/packages/frontend/.agents/skills',
      {
        resourceOrigin: {
          root: expect.stringMatching(
            /[\\/]app[\\/]packages[\\/]frontend[\\/]\.agents$/,
          ),
          base: 'project_agents',
          isFile: true,
        },
      },
    );
    expect(loadSkillsFromDir).toHaveBeenCalledWith(
      `/app/packages/frontend/${CONFIG_DIR}/skills`,
      {
        resourceOrigin: {
          root: `/app/packages/frontend/${CONFIG_DIR}`,
          base: 'project_config',
          isFile: true,
        },
      },
    );
    expect(skillManager.addDynamicSkills).toHaveBeenCalledWith(
      '/app/packages/frontend/.agents/skills',
      expect.any(Array),
      { ancestorDepth: 2, source: 'legacy-agents' },
    );
    expect(skillManager.addDynamicSkills).toHaveBeenCalledWith(
      '/app/packages/frontend/.qwen/skills',
      expect.any(Array),
      { ancestorDepth: 2, source: 'configured' },
    );
  });

  // 【補足】SkillManager に登録済み（hasDynamicSkillDir が true）のディレクトリは
  // 再読み込みも再登録もしない（戻り値 false = 変化なし）ことを検証する。
  it('does not reload a directory already registered as dynamic', async () => {
    vi.mocked(discoverSkillDirsForPaths).mockResolvedValueOnce([
      '/app/packages/frontend/.qwen/skills',
    ]);
    vi.mocked(skillManager.hasDynamicSkillDir).mockReturnValue(true);

    const changed = await discoverAndRegisterDynamicSkills({
      accessedPaths: ['/app/packages/frontend/src/file.ts'],
      cwd: '/app',
      skillManager,
    });

    expect(changed).toBe(false);
    expect(loadSkillsFromDir).not.toHaveBeenCalled();
    expect(skillManager.addDynamicSkills).not.toHaveBeenCalled();
  });

  // 【補足】ディレクトリはあっても有効なスキルが 0 件なら登録しない（戻り値 false）ことを検証する。
  // 空のディレクトリを登録すると、スキル一覧の再構築などが無駄に走るため。
  it('does not register a directory that loads no skills', async () => {
    vi.mocked(discoverSkillDirsForPaths).mockResolvedValueOnce([
      '/app/packages/frontend/.qwen/skills',
    ]);
    vi.mocked(loadSkillsFromDir).mockResolvedValueOnce([]);

    const changed = await discoverAndRegisterDynamicSkills({
      accessedPaths: ['/app/packages/frontend/src/file.ts'],
      cwd: '/app',
      skillManager,
    });

    expect(changed).toBe(false);
    expect(skillManager.addDynamicSkills).not.toHaveBeenCalled();
  });
});
