/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: skill-curator.ts の「ロールバック（巻き戻し）」処理のテスト。
// キュレーターのアーカイブ（runAutoSkillCurator）と復元（restoreArchivedAutoSkill）は
//   1. ディレクトリを rename で移動する（skills ⇔ archived-skills）
//   2. 状態ファイル `.qwen/skill-curator.json` を atomicWriteJSON で書き込む
// の 2 段階で行う。2 が失敗するとディスク上の配置と状態ファイルが食い違うため、1 の移動を元に戻す。
// ここでは 2 を意図的に失敗させ、移動が巻き戻ること、さらに巻き戻し自体が失敗した場合に
// 残りの巻き戻しを続け、`Rollback failed:` で始まるエラー（cause に元のエラー）を投げることを確認する。
// 実ファイルを一時ディレクトリに作り、atomicWriteJSON だけをモックで差し替えている。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as atomicFileWrite from '../utils/atomicFileWrite.js';
import {
  recordAutoSkillUsage,
  restoreArchivedAutoSkill,
  runAutoSkillCurator,
} from './skill-curator.js';

// Wrap atomicWriteJSON so it delegates to the real implementation by default
// (seeding and normal writes still persist) but can be forced to fail once,
// after a real archive move, to exercise the rollback recovery path.
//
// 日本語
// atomicWriteJSON をラップし、既定では本物の実装に委譲する（初期登録や通常の書き込みは
// 実際に保存される）が、本物のアーカイブ移動の後に 1 回だけ失敗させられるようにして、
// ロールバックによる復旧経路を通す。
// 【補足】vi.fn(actual.atomicWriteJSON) は「本物を実装に持つモック関数」。mockRejectedValueOnce() などで
// 次の 1 回だけ振る舞いを変えられ、それ以外は本物どおり動く。
vi.mock('../utils/atomicFileWrite.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/atomicFileWrite.js')>();
  return {
    ...actual,
    atomicWriteJSON: vi.fn(actual.atomicWriteJSON),
  };
});

// 【補足】NOW の 100 日前（OLD）に最終更新・最終使用されたスキルは 90 日のアーカイブ期間を
// 超えているので、runAutoSkillCurator() を実行するとアーカイブ対象になる。
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-07-27T00:00:00.000Z');
const OLD = new Date(NOW.getTime() - 100 * DAY_MS);
const PERSIST_FAILURE = 'simulated persistence failure';

describe('auto-skill curator rollback', () => {
  let projectRoot: string;

  beforeEach(async () => {
    projectRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-skill-curator-rollback-'),
    );
  });

  // 【補足】resetAllMocks() で atomicWriteJSON の「次の 1 回だけ失敗」設定が次のテストに漏れないようにする。
  afterEach(async () => {
    vi.resetAllMocks();
    await fs.rm(projectRoot, { recursive: true, force: true });
  });

  // 【補足】スキルの通常の置き場（live）とアーカイブ先のディレクトリパスを求めるヘルパー。
  const liveDir = (directoryName: string) =>
    path.join(projectRoot, '.qwen', 'skills', directoryName);
  const archivedDir = (directoryName: string) =>
    path.join(projectRoot, '.qwen', 'archived-skills', directoryName);

  /** Writes an auto-skill last modified at OLD and records its usage then. （OLD 時点で最終更新された auto-skill を書き出し、その時点での使用も記録する。） */
  async function seedSkill(directoryName: string): Promise<string> {
    const name = directoryName.replace(/^auto-skill-/, '');
    const manifest = path.join(liveDir(directoryName), 'SKILL.md');
    await fs.mkdir(liveDir(directoryName), { recursive: true });
    await fs.writeFile(
      manifest,
      [
        '---',
        `name: ${name}`,
        `description: ${directoryName}`,
        'source: auto-skill',
        '---',
        '',
        '# Skill',
      ].join('\n'),
    );
    await fs.utimes(manifest, OLD, OLD);
    // Seeding uses the real atomicWriteJSON (default passthrough). （初期登録には本物の atomicWriteJSON を使う（既定の委譲動作）。）
    await recordAutoSkillUsage(
      projectRoot,
      { name, level: 'project', filePath: manifest },
      OLD,
    );
    return manifest;
  }

  // 【補足】次の状態書き込み 1 回だけを reject させる。これでアーカイブ/復元の rename 後の保存が失敗する。
  const failNextStateWrite = () =>
    vi
      .mocked(atomicFileWrite.atomicWriteJSON)
      .mockRejectedValueOnce(new Error(PERSIST_FAILURE));

  /**
   * Fails the next state write after planting `rollback-blocker` in
   * `directory`, so renaming back into it fails. Returns the thrown error.
   *
   * 日本語
   * `directory` に `rollback-blocker` ファイルを置いてから次の状態書き込みを失敗させる。
   * これにより、そのディレクトリへ rename で戻す処理が失敗する。投げたエラーを返す。
   * 【補足】rename の移動先に「空でないディレクトリ」があると rename は失敗する（ENOTEMPTY 等）ので、
   * 巻き戻し自体が失敗する状況を人工的に作れる。
   */
  function blockRollbackInto(directory: string): Error {
    const persistenceError = new Error(PERSIST_FAILURE);
    vi.mocked(atomicFileWrite.atomicWriteJSON).mockImplementationOnce(
      async () => {
        await fs.mkdir(directory, { recursive: true });
        await fs.writeFile(path.join(directory, 'rollback-blocker'), 'x');
        throw persistenceError;
      },
    );
    return persistenceError;
  }

  // 【補足】ファイル/ディレクトリの存在・非存在を fs.access() で確認するアサーションのヘルパー。
  const expectExists = (target: string) =>
    expect(fs.access(target)).resolves.toBeUndefined();
  const expectMissing = (target: string) =>
    expect(fs.access(target)).rejects.toMatchObject({ code: 'ENOENT' });

  // 【補足】アーカイブ移動の後に状態保存が失敗したら、スキルが元の skills ディレクトリへ戻り、
  // archived-skills 側に取り残されないことを確認する。
  it('rolls back an archive move when persisting state fails', async () => {
    await seedSkill('auto-skill-old');
    // Fail the single state write that runs after the archive rename. （アーカイブの rename の後に走る、ただ 1 回の状態書き込みを失敗させる。）
    failNextStateWrite();

    await expect(
      runAutoSkillCurator(projectRoot, { now: NOW }),
    ).rejects.toThrow(PERSIST_FAILURE);

    // The rename was rolled back: the skill is back in the live library and is
    // not left stranded in the archive.
    // 日本語: rename は巻き戻された。スキルは通常のライブラリに戻り、アーカイブに取り残されていない。
    await expectExists(path.join(liveDir('auto-skill-old'), 'SKILL.md'));
    await expectMissing(path.join(archivedDir('auto-skill-old'), 'SKILL.md'));
  });

  // 【補足】複数スキルを一度にアーカイブした場合も、1 回の保存失敗ですべての移動が巻き戻されることを確認する。
  it('rolls back every archive move when persisting state fails', async () => {
    const directoryNames = ['auto-skill-old-one', 'auto-skill-old-two'];
    for (const directoryName of directoryNames) {
      await seedSkill(directoryName);
    }
    failNextStateWrite();

    await expect(
      runAutoSkillCurator(projectRoot, { now: NOW }),
    ).rejects.toThrow(PERSIST_FAILURE);

    for (const directoryName of directoryNames) {
      await expectExists(path.join(liveDir(directoryName), 'SKILL.md'));
      await expectMissing(path.join(archivedDir(directoryName), 'SKILL.md'));
    }
  });

  // 【補足】復元（archived-skills → skills）の後に状態保存が失敗した場合も、アーカイブ側へ巻き戻されることを確認する。
  it('rolls back a restore move when persisting state fails', async () => {
    await seedSkill('auto-skill-old');
    // Archive the skill so there is an archived copy to restore. （復元対象となるアーカイブ済みのコピーを用意するため、先にスキルをアーカイブしておく。）
    await runAutoSkillCurator(projectRoot, { now: NOW });
    const liveManifest = path.join(liveDir('auto-skill-old'), 'SKILL.md');
    const archivedManifest = path.join(
      archivedDir('auto-skill-old'),
      'SKILL.md',
    );
    await expectExists(archivedManifest);

    // Fail the single state write that runs after the restore rename. （復元の rename の後に走る、ただ 1 回の状態書き込みを失敗させる。）
    failNextStateWrite();

    await expect(
      restoreArchivedAutoSkill(projectRoot, 'auto-skill-old', NOW),
    ).rejects.toThrow(PERSIST_FAILURE);

    // The rename was rolled back: the skill is back in the archive and is not
    // left stranded in the live library without a state record.
    // 日本語: rename は巻き戻された。スキルはアーカイブに戻り、状態の記録が無いまま
    // 通常のライブラリに取り残されてはいない。
    await expectExists(archivedManifest);
    await expectMissing(liveManifest);
  });

  // 【補足】2 スキルをアーカイブ中に保存が失敗し、さらに片方（old-two）の巻き戻し先に
  // blocker を置いて巻き戻しを失敗させる。それでも処理を止めず、もう片方（old-one）は巻き戻すこと、
  // 最終的に `Rollback failed:` で始まるエラー（cause に元の保存エラー）を投げることを確認する。
  // 巻き戻せなかった old-two はアーカイブ側に残り、blocker も残る。
  it('continues rolling back after an archive rollback fails', async () => {
    const restoredManifest = await seedSkill('auto-skill-old-one');
    const blockedManifest = await seedSkill('auto-skill-old-two');
    const blockedLiveDirectory = path.dirname(blockedManifest);
    const persistenceError = blockRollbackInto(blockedLiveDirectory);

    await expect(
      runAutoSkillCurator(projectRoot, { now: NOW }),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/^Rollback failed:/),
      cause: persistenceError,
    });
    await expectExists(path.dirname(restoredManifest));
    await expectMissing(archivedDir('auto-skill-old-one'));
    await expectExists(archivedDir('auto-skill-old-two'));
    await expectExists(path.join(blockedLiveDirectory, 'rollback-blocker'));
  });

  // 【補足】復元の巻き戻しが失敗した場合も、エラーを握りつぶさず `Rollback failed:` として
  // 呼び出し元（/curator コマンドなど）へ伝える（エスカレーションする）ことを確認する。
  it('escalates when a restore move cannot be rolled back', async () => {
    const manifest = await seedSkill('auto-skill-old');
    await runAutoSkillCurator(projectRoot, { now: NOW });
    const archivedDirectory = archivedDir('auto-skill-old');
    // The restore rename has completed by the time persistence starts.
    // Recreate its source as a non-empty directory so rename-back fails.
    // 日本語: 状態の保存が始まる時点で、復元の rename は完了している。その移動元（アーカイブ側）を
    // 空でないディレクトリとして作り直し、元へ戻す rename を失敗させる。
    const persistenceError = blockRollbackInto(archivedDirectory);

    await expect(
      restoreArchivedAutoSkill(projectRoot, 'auto-skill-old', NOW),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/^Rollback failed:/),
      cause: persistenceError,
    });
    await expectExists(path.dirname(manifest));
    await expectExists(path.join(archivedDirectory, 'rollback-blocker'));
  });
});
