/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: skill-curator.ts（自動生成スキル auto-skill の整理役）の主要な振る舞いを、
// 一時ディレクトリ上の実ファイルで検証するテスト。主な検証観点:
// 1. 管理対象の判定（ディレクトリ名 `auto-skill-` 接頭辞 + frontmatter の `source: auto-skill` の両方が必要）
// 2. ライフサイクル: active → 30 日無活動で stale → 90 日で archived（`.qwen/archived-skills/` へ移動）、復元、ピン留め
// 3. dry-run（ドライラン）では何も変更しないこと、初回実行は「記録（seed）」だけで年齢判定しないこと
// 4. セキュリティ: 制御文字入りの名前、シンボリックリンク、巨大ファイル、パストラバーサルの拒否
// 5. 状態ファイル `.qwen/skill-curator.json` が壊れていたら何も動かさずに失敗する（fail closed）こと
// 関連テスト: skill-curator.reread.test.ts（再読み込みガード）、skill-curator.rollback.test.ts（巻き戻し）。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AUTO_SKILL_ARCHIVE_AFTER_MS,
  getAutoSkillCuratorStatus,
  maybeRunAutoSkillCurator,
  recordAutoSkillUsage,
  restoreArchivedAutoSkill,
  runAutoSkillCurator,
  setAutoSkillPinned,
} from './skill-curator.js';
// 【補足】mockCompromisedLock は proper-lockfile のロックが「奪われた（compromised）」状況を模擬するテスト用ユーティリティ。
// arePermissionBitsEnforced は、実行環境で chmod の権限ビットが効くか（root 実行や Windows では効かない）を判定する。
import { mockCompromisedLock } from '../test-utils/mock-compromised-lock.js';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('auto-skill curator', () => {
  let projectRoot: string;
  // 【補足】以下はテスト内で使う小さなヘルパー群:
  // - now: 基準時刻。plusDays(n) で基準から n 日後（負なら前）の Date を作る
  // - qwenPath(): `<projectRoot>/.qwen/...` のパスを組み立てる。statePath() は状態ファイルのパス
  // - readState(): 状態ファイルを JSON として読み、必要なフィールドだけの型を付ける
  // - readStatus(): getAutoSkillCuratorStatus()（/curator の状態表示に使う関数）を呼ぶ
  // - curate(): runAutoSkillCurator() を基準時刻で実行する。restore(): アーカイブからの復元
  // - surfaced(): 状態表示に出てくる（active/stale/archived いずれかに含まれる）ディレクトリ名一覧
  const now = new Date('2026-07-27T00:00:00.000Z');
  const plusDays = (days: number, base = now) =>
    new Date(base.getTime() + days * DAY_MS);
  const qwenPath = (...segments: string[]) =>
    path.join(projectRoot, '.qwen', ...segments);
  const statePath = () => qwenPath('skill-curator.json');
  const readState = async () =>
    JSON.parse(await fs.readFile(statePath(), 'utf8')) as {
      skills: Record<
        string,
        {
          firstSeenAt: string;
          lastActivityAt: string;
          useCount: number;
          pinned?: boolean;
        }
      >;
    };
  const readStatus = (at = now) => getAutoSkillCuratorStatus(projectRoot, at);
  const curate = (options: { dryRun?: boolean; now?: Date } = {}) =>
    runAutoSkillCurator(projectRoot, { now, ...options });
  const restore = (directoryName: string) =>
    restoreArchivedAutoSkill(projectRoot, directoryName, now);
  const names = (entries: Array<{ directoryName: string }>) =>
    entries.map((entry) => entry.directoryName);
  const surfaced = async () => {
    const status = await readStatus();
    return names([...status.active, ...status.stale, ...status.archived]);
  };
  const expectPresent = (target: string) =>
    expect(fs.access(target)).resolves.toBeUndefined();
  const expectMissing = (target: string) =>
    expect(fs.access(target)).rejects.toMatchObject({ code: 'ENOENT' });

  beforeEach(async () => {
    projectRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-skill-curator-'),
    );
  });

  afterEach(async () => {
    await fs.rm(projectRoot, { recursive: true, force: true });
  });

  // 【補足】SKILL.md の frontmatter 行を作る。source の既定値は 'auto-skill'（管理対象の印）。
  const frontmatter = (
    name: string,
    description: string,
    source = 'auto-skill',
  ) => [
    '---',
    `name: ${name}`,
    `description: ${description}`,
    `source: ${source}`,
    '---',
    '',
  ];

  // 【補足】ディレクトリを作って SKILL.md を書き、modifiedAt が指定されれば mtime をその時刻に設定する。
  async function writeManifest(
    directory: string,
    lines: string[],
    modifiedAt?: Date,
  ): Promise<string> {
    const manifest = path.join(directory, 'SKILL.md');
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(manifest, lines.join('\n'));
    if (modifiedAt) await fs.utimes(manifest, modifiedAt, modifiedAt);
    return manifest;
  }

  // 【補足】`.qwen/skills/<directoryName>/SKILL.md` にスキルを書く。name はディレクトリ名から接頭辞を除いたもの。
  const writeSkill = (
    directoryName: string,
    source: string,
    modifiedAt: Date,
  ) =>
    writeManifest(
      qwenPath('skills', directoryName),
      [
        ...frontmatter(
          directoryName.replace(/^auto-skill-/, ''),
          directoryName,
          source,
        ),
        '# Skill',
      ],
      modifiedAt,
    );

  // Records a project-level use of the manifest under its frontmatter name. （マニフェストのプロジェクトレベルでの使用を、frontmatter の name で記録する。）
  // 【補足】実際には name をディレクトリ名から接頭辞 `auto-skill-` を除いて作っている（writeSkill が
  // frontmatter に書く name と同じ値になるため、結果的に frontmatter の name と一致する）。
  // recordAutoSkillUsage() は記録できたら true、管理対象外なら false を返す。
  const recordUse = (
    filePath: string,
    at: Date,
    level: 'project' | 'user' = 'project',
  ) =>
    recordAutoSkillUsage(
      projectRoot,
      {
        name: path.basename(path.dirname(filePath)).replace(/^auto-skill-/, ''),
        level,
        filePath,
      },
      at,
    );

  // A managed auto-skill last modified and last used at `modifiedAt`, unless
  // `usedAt` says otherwise.
  // 日本語: `modifiedAt` に最終更新・最終使用された管理対象の auto-skill を作る（`usedAt` があれば使用時刻はそちら）。
  async function writeUsedSkill(
    directoryName: string,
    modifiedAt: Date,
    usedAt = modifiedAt,
  ): Promise<string> {
    const manifest = await writeSkill(directoryName, 'auto-skill', modifiedAt);
    await recordUse(manifest, usedAt);
    return manifest;
  }

  // 【補足】「二重に印が付いた」スキルだけを管理することを確認する。ディレクトリ名に接頭辞が無い手書きスキル
  // （hand-authored）や、source が 'learned' のスキルは、古くても対象外で状態表示にも出ない。
  // ユーザーが手で書いたスキルを勝手にアーカイブしないための安全策。
  it('only manages doubly-marked project auto-skills', async () => {
    const old = plusDays(-100);
    const managedManifest = await writeSkill(
      'auto-skill-managed',
      'auto-skill',
      old,
    );
    await writeSkill('hand-authored', 'auto-skill', old);
    await writeSkill('auto-skill-learned', 'learned', old);
    await recordUse(managedManifest, old);

    const status = await readStatus();

    expect(names(status.stale)).toEqual(['auto-skill-managed']);
    expect(status.active).toEqual([]);
  });

  // 【補足】proper-lockfile は `<file>.lock` というディレクトリでロックを表現する。ロック用に余計な
  // プレースホルダーファイルを作り、それが残ってしまわないことを確認する。
  it('does not leave a placeholder file beside the proper lock', async () => {
    await curate();

    await expect(
      fs.lstat(qwenPath('skill-curator.lock')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】ロックが他プロセスに奪われた（compromised）場合のハンドラー（onCompromised）を登録しており、
  // 未処理例外でプロセスを落とさずに処理を完了できることを確認する。
  it('registers a lock-compromised handler and completes when the curator lock is compromised', async () => {
    const { lockSpy, getLockedFile, getOnCompromised } = mockCompromisedLock();

    try {
      await expect(curate()).resolves.toMatchObject({ dryRun: false });
      expect(getOnCompromised()).toBeTypeOf('function');
      expect(getLockedFile()).toBe(qwenPath('skill-curator.lock'));
    } finally {
      lockSpy.mockRestore();
    }
  });

  it.skipIf(process.platform === 'win32')(
    'ignores auto-skill directories whose names carry control/ANSI bytes',
    async () => {
      const old = plusDays(-100);

      // A crafted directory that satisfies the `auto-skill-` prefix and
      // basename checks and carries a VALID frontmatter name, so only the
      // directory-name charset guard can exclude it. Its name embeds an ESC
      // control sequence the non-interactive `/curator` output would otherwise
      // print verbatim (terminal control-sequence injection). A clean managed
      // skill keeps the enumeration itself exercised.
      // 日本語
      // 細工されたディレクトリ: `auto-skill-` 接頭辞とベース名のチェックを満たし、frontmatter の name も
      // 有効なので、除外できるのはディレクトリ名の文字種ガードだけ。その名前には ESC 制御シーケンスが
      // 埋め込まれており、ガードが無ければ非対話の `/curator` 出力がそのまま表示してしまう
      // （端末制御シーケンスインジェクション）。正常な管理対象スキルも置き、列挙自体が動いていることも確かめる。
      const maliciousDir = 'auto-skill-[2J[31mevil';
      await writeManifest(
        qwenPath('skills', maliciousDir),
        [...frontmatter('evil', 'crafted'), '# Skill'],
        old,
      );
      await writeSkill('auto-skill-clean', 'auto-skill', old);

      const listed = await surfaced();

      expect(listed).toContain('auto-skill-clean');
      expect(listed).not.toContain(maliciousDir);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'refuses an auto-skill whose manifest is a symlink',
    async () => {
      // A managed directory whose SKILL.md is a symlink (git mode 120000
      // survives a clone). Even though the link target is a valid auto-skill
      // manifest, the O_NOFOLLOW read refuses to follow it — so the skill is
      // not managed and a crafted target (e.g. /dev/zero) can never be read.
      // 日本語
      // SKILL.md がシンボリックリンクになっている管理対象ディレクトリ（git の mode 120000 はクローン後も残る）。
      // リンク先が有効な auto-skill マニフェストであっても、O_NOFOLLOW 付きの読み込みはリンクをたどらない。
      // そのためこのスキルは管理対象にならず、細工されたリンク先（例: /dev/zero）が読まれることもない。
      const target = await writeSkill(
        'auto-skill-real',
        'auto-skill',
        plusDays(-100),
      );
      const linkedDir = qwenPath('skills', 'auto-skill-linked');
      await fs.mkdir(linkedDir, { recursive: true });
      await fs.symlink(target, path.join(linkedDir, 'SKILL.md'));

      const listed = await surfaced();

      expect(listed).not.toContain('auto-skill-linked');
      // The real, non-symlinked skill is still enumerated normally. （シンボリックリンクでない本物のスキルは通常どおり列挙される。）
      expect(listed).toContain('auto-skill-real');
    },
  );

  // 【補足】ドライランでは、初めて見たスキルを「記録する予定（seeded）」と報告するだけで、
  // 状態ファイルもアーカイブディレクトリも作らず、SKILL.md も動かさないことを確認する。
  it('keeps dry-run non-mutating while reporting first-sight seeding', async () => {
    await writeSkill('auto-skill-old', 'auto-skill', plusDays(-100));

    const result = await curate({ dryRun: true });

    expect(result).toMatchObject({
      dryRun: true,
      checked: 1,
      seeded: ['auto-skill-old'],
      archived: [],
    });
    await expectMissing(statePath());
    await expectMissing(qwenPath('archived-skills'));
    await expectPresent(qwenPath('skills', 'auto-skill-old', 'SKILL.md'));
  });

  // 【補足】記録済みで 100 日経ったスキルは、ドライランで「アーカイブ予定」として報告されるが、
  // 状態ファイルの内容は 1 バイトも変わらず、実際の移動も起きないことを確認する。
  it('previews aged persisted candidates without changing state', async () => {
    await writeUsedSkill('auto-skill-old', plusDays(-100));
    const before = await fs.readFile(statePath(), 'utf8');

    const result = await curate({ dryRun: true });

    expect(result.archived).toEqual(['auto-skill-old']);
    expect(result.seeded).toEqual([]);
    await expect(fs.readFile(statePath(), 'utf8')).resolves.toBe(before);
    await expectMissing(qwenPath('archived-skills'));
  });

  // 【補足】自動実行 maybeRunAutoSkillCurator() の流れを確認する:
  // 1. 初回は 200 日前のスキルでもアーカイブせず「seeded」（観測開始の記録）だけ行う
  // 2. 6 日後は実行間隔（7 日）に満たないので 'not_due'
  // 3. 91 日後には実行され、初回観測から 90 日以上経ったのでアーカイブされる
  // 【補足】初回にいきなりアーカイブしないのは、機能導入直後に既存スキルが一斉に消えるのを防ぐため【推測】。
  it('seeds the first automatic observation before aging skills', async () => {
    await writeSkill('auto-skill-existing', 'auto-skill', plusDays(-200));

    await expect(maybeRunAutoSkillCurator(projectRoot, now)).resolves.toEqual({
      status: 'seeded',
      checked: 1,
    });
    await expectPresent(qwenPath('skills', 'auto-skill-existing'));
    await expect(
      maybeRunAutoSkillCurator(projectRoot, plusDays(6)),
    ).resolves.toEqual({ status: 'not_due' });

    const result = await maybeRunAutoSkillCurator(projectRoot, plusDays(91));
    expect(result.status).toBe('ran');
    // 【補足】result.status で絞り込む型ガード。ユニオン型なので 'ran' のときだけ result.result にアクセスできる。
    if (result.status === 'ran') {
      expect(result.result.archived).toEqual(['auto-skill-existing']);
    }
  });

  it('preserves an existing usage baseline when seeding the first run', async () => {
    const usedAt = new Date('2026-04-01T00:00:00.000Z');
    // Usage recorded before the first curator run establishes the inactivity
    // baseline (firstSeenAt / lastActivityAt) at usedAt.
    // 日本語: 初回のキュレーター実行より前に記録された使用が、無活動期間の起点
    // （firstSeenAt / lastActivityAt）を usedAt に確定させる。
    await writeUsedSkill(
      'auto-skill-preseeded',
      plusDays(-200, usedAt),
      usedAt,
    );

    // The first automatic (seeding) run happens ~40 days later. It must not
    // reset the inactivity clock to `now`, or the stale transition would be
    // delayed by up to the full interval.
    // 日本語: 最初の自動（seed）実行はその約 40 日後に起きる。ここで無活動の時計を `now` に
    // リセットしてはならない。リセットすると stale への遷移が最大で実行間隔まるごと遅れてしまう。
    await expect(
      maybeRunAutoSkillCurator(projectRoot, plusDays(40, usedAt)),
    ).resolves.toEqual({ status: 'seeded', checked: 1 });

    const record = (await readState()).skills['auto-skill-preseeded']!;
    expect(record.firstSeenAt).toBe(usedAt.toISOString());
    expect(record.lastActivityAt).toBe(usedAt.toISOString());
    expect(record.useCount).toBe(1);
  });

  // 【補足】40 日無活動は stale（30 日以上）だがアーカイブ（90 日以上）には満たない。印だけ付けて移動しない。
  it('marks inactive skills stale before archiving them', async () => {
    await writeUsedSkill('auto-skill-stale', plusDays(-40));

    const result = await curate();

    expect(result.markedStale).toEqual(['auto-skill-stale']);
    expect(result.archived).toEqual([]);
    await expectPresent(qwenPath('skills', 'auto-skill-stale'));
  });

  // 【補足】アーカイブはディレクトリ丸ごとの移動なので、references/notes.md のような付属ファイルも
  // 一緒に移り、復元時にも戻ることを確認する。アーカイブ中のスキルへの使用記録は false（記録しない）。
  it('archives stale packages and restores them without overwriting', async () => {
    const manifest = await writeUsedSkill('auto-skill-old', plusDays(-100));
    const supportFile = qwenPath(
      'skills',
      'auto-skill-old',
      'references',
      'notes.md',
    );
    await fs.mkdir(path.dirname(supportFile), { recursive: true });
    await fs.writeFile(supportFile, 'keep me');

    const run = await curate();
    expect(run.archived).toEqual(['auto-skill-old']);
    await expect(recordUse(manifest, now)).resolves.toBe(false);
    await expect(
      fs.readFile(
        qwenPath('archived-skills', 'auto-skill-old', 'references', 'notes.md'),
        'utf8',
      ),
    ).resolves.toBe('keep me');

    await restore('auto-skill-old');
    await expect(fs.readFile(supportFile, 'utf8')).resolves.toBe('keep me');
    const status = await readStatus();
    expect(names(status.active)).toEqual(['auto-skill-old']);
  });

  // 【補足】復元先に同名の有効なディレクトリが既にある場合は、上書きせずエラーにすることを確認する。
  it('refuses to restore over an existing active directory', async () => {
    await writeUsedSkill('auto-skill-old', plusDays(-100));
    const run = await curate();
    expect(run.archived).toEqual(['auto-skill-old']);

    // A new skill reclaims the archived directory name in the live library. （新しいスキルが、アーカイブ済みのディレクトリ名を通常のライブラリで再利用する。）
    const reusedManifest = await writeSkill(
      'auto-skill-old',
      'auto-skill',
      now,
    );
    await fs.writeFile(reusedManifest, 'REUSED');

    await expect(restore('auto-skill-old')).rejects.toThrow(
      'an active directory already exists',
    );

    // Neither the reused active directory nor the archived copy is disturbed. （再利用された有効なディレクトリも、アーカイブ側のコピーも、どちらも変更されない。）
    await expect(fs.readFile(reusedManifest, 'utf8')).resolves.toBe('REUSED');
    await expectPresent(
      qwenPath('archived-skills', 'auto-skill-old', 'SKILL.md'),
    );
  });

  // 【補足】最近使われたスキルは、ファイルが 200 日前のものでもアーカイブされないこと、
  // 使用回数（useCount）が永続化されること、firstSeenAt が初回使用時刻になることを確認する。
  // 基準時刻を「使用からアーカイブ期間 - 1 日」にして、ぎりぎりアーカイブされない境界を突いている。
  it('protects recently used skills and increments durable usage', async () => {
    const usedAt = new Date('2026-07-27T00:00:00.000Z');
    const manifest = await writeSkill(
      'auto-skill-used',
      'auto-skill',
      plusDays(-200, usedAt),
    );

    await expect(recordUse(manifest, usedAt)).resolves.toBe(true);
    const run = await curate({
      now: new Date(usedAt.getTime() + AUTO_SKILL_ARCHIVE_AFTER_MS - DAY_MS),
    });

    expect(run.archived).toEqual([]);
    const state = await readState();
    expect(state.skills['auto-skill-used']!.firstSeenAt).toBe(
      usedAt.toISOString(),
    );
    const status = await readStatus(plusDays(1, usedAt));
    expect(status.active[0]).toMatchObject({
      directoryName: 'auto-skill-used',
      useCount: 1,
    });
  });

  // 【補足】使用記録が古くても SKILL.md の mtime が新しければ活動とみなし、アーカイブしないことを確認する。
  it('treats a recent manifest edit as activity', async () => {
    const old = new Date('2026-01-01T00:00:00.000Z');
    const manifest = await writeUsedSkill('auto-skill-edited', old);
    await fs.utimes(manifest, now, now);

    const run = await curate();

    expect(run.archived).toEqual([]);
    expect(run.reactivated).toEqual([]);
  });

  // 【補足】一度 stale になったスキルも、編集（mtime 更新）などの活動があれば active に戻る（reactivated）ことを確認する。
  it('reactivates a stale skill once activity resumes', async () => {
    const manifest = await writeUsedSkill('auto-skill-revived', plusDays(-40));

    const staleRun = await curate();
    expect(staleRun.markedStale).toEqual(['auto-skill-revived']);
    expect(staleRun.reactivated).toEqual([]);

    await fs.utimes(manifest, now, now);
    const revivedRun = await curate();

    expect(revivedRun.reactivated).toEqual(['auto-skill-revived']);
    expect(revivedRun.archived).toEqual([]);
    expect(revivedRun.markedStale).toEqual([]);
  });

  // 【補足】状態ファイルが壊れた JSON なら例外で止まり、スキルを一切動かさない（fail closed）ことを確認する。
  // 壊れた状態のまま進めると、使用記録が無いと誤解して大事なスキルをアーカイブしかねないため。
  it('fails closed on corrupt state without moving a skill', async () => {
    const manifest = await writeSkill(
      'auto-skill-old',
      'auto-skill',
      plusDays(-100),
    );
    await fs.writeFile(statePath(), '{broken');

    await expect(curate()).rejects.toThrow('Invalid auto-skill curator state');
    await expectPresent(manifest);
  });

  // 【補足】復元時も同様に、状態ファイルが壊れていれば何も動かさずに失敗することを確認する。
  it('fails closed on corrupt state without restoring an archived skill', async () => {
    await writeUsedSkill('auto-skill-old', plusDays(-100));
    await curate();
    const archivedManifest = qwenPath(
      'archived-skills',
      'auto-skill-old',
      'SKILL.md',
    );
    await fs.writeFile(statePath(), '{broken');

    await expect(restore('auto-skill-old')).rejects.toThrow(
      'Invalid auto-skill curator state',
    );
    await expectPresent(archivedManifest);
    await expectMissing(qwenPath('skills', 'auto-skill-old', 'SKILL.md'));
  });

  // 【補足】アーカイブ先に同名ディレクトリが既にある（衝突）スキルはスキップして skippedCollisions に入れ、
  // 他のスキルのアーカイブは続行すること、既存のアーカイブ側の中身（sentinel）を壊さないことを確認する。
  it('skips archive collisions while continuing with other packages', async () => {
    const old = plusDays(-100);
    const liveManifest = await writeUsedSkill('auto-skill-collision', old);
    const otherManifest = await writeUsedSkill('auto-skill-other', old);
    const archivedDirectory = qwenPath(
      'archived-skills',
      'auto-skill-collision',
    );
    await fs.mkdir(archivedDirectory, { recursive: true });
    await fs.writeFile(path.join(archivedDirectory, 'sentinel'), 'preserve');

    const result = await curate();

    expect(result.skippedCollisions).toEqual(['auto-skill-collision']);
    expect(result.archived).toEqual(['auto-skill-other']);
    await expectPresent(liveManifest);
    await expectMissing(otherManifest);
    await expect(
      fs.readFile(path.join(archivedDirectory, 'sentinel'), 'utf8'),
    ).resolves.toBe('preserve');
  });

  // 【補足】ドライランでも衝突は検出して報告する（ただし実際には何も移動しない）ことを確認する。
  it('reports archive collisions during a dry run', async () => {
    const liveManifest = await writeUsedSkill(
      'auto-skill-collision',
      plusDays(-100),
    );
    await fs.mkdir(qwenPath('archived-skills', 'auto-skill-collision'), {
      recursive: true,
    });

    const result = await curate({ dryRun: true });

    expect(result.skippedCollisions).toEqual(['auto-skill-collision']);
    expect(result.archived).toEqual([]);
    await expectPresent(liveManifest);
  });

  // 【補足】手動実行（curate）でも、まだ状態に記録が無いスキルはまず seed するだけで、その回はアーカイブしない。
  it('seeds an unseen skill on an explicit run before aging it', async () => {
    const manifest = await writeSkill(
      'auto-skill-legacy',
      'auto-skill',
      plusDays(-200),
    );

    const result = await curate();

    expect(result.seeded).toEqual(['auto-skill-legacy']);
    expect(result.archived).toEqual([]);
    await expectPresent(manifest);
  });

  // 【補足】ピン留めされたスキルは古くてもアーカイブされず active 扱い、ピンを外すと次の実行でアーカイブされることを確認する。
  it('keeps pinned skills active until they are unpinned', async () => {
    await writeUsedSkill('auto-skill-important', plusDays(-100));

    await setAutoSkillPinned(projectRoot, 'auto-skill-important', true, now);
    const pinnedRun = await curate();
    expect(pinnedRun.archived).toEqual([]);
    expect((await readStatus()).active[0]).toMatchObject({
      directoryName: 'auto-skill-important',
      pinned: true,
    });

    await setAutoSkillPinned(projectRoot, 'auto-skill-important', false, now);
    const unpinnedRun = await curate();
    expect(unpinnedRun.archived).toEqual(['auto-skill-important']);
  });

  // 【補足】ピン留め機能が追加される前の状態ファイル（version 1、pinned フィールド無し）も読み込め、
  // pinned=false として扱われる（後方互換）ことを確認する。
  it('loads version 1 state written before pinning was added', async () => {
    await writeUsedSkill('auto-skill-legacy', now);
    const state = await readState();
    delete state.skills['auto-skill-legacy']!.pinned;
    await fs.writeFile(statePath(), JSON.stringify(state));

    const status = await readStatus();

    expect(status.active[0]).toMatchObject({
      directoryName: 'auto-skill-legacy',
      pinned: false,
    });
  });

  // 【補足】ユーザーレベル（~/.qwen/skills）のスキルの使用は記録しない（管理対象はプロジェクトの auto-skill だけ）。
  it('ignores non-project usage records', async () => {
    const manifest = await writeSkill('auto-skill-user', 'auto-skill', now);

    await expect(recordUse(manifest, now, 'user')).resolves.toBe(false);
  });

  // 【補足】`.qwen/skills/` の外にある SKILL.md の使用は、名前が似ていても記録しないことを確認する。
  it('ignores project usage records outside the skills root', async () => {
    const manifest = await writeManifest(
      qwenPath('outside', 'auto-skill-evil'),
      frontmatter('evil', 'outside the managed skills root'),
    );

    await expect(recordUse(manifest, now)).resolves.toBe(false);
  });

  // 【補足】復元対象の名前に `../` を含めて archived-skills の外を指すパストラバーサル（path traversal）を拒否し、
  // 外のディレクトリを動かさないことを確認する。
  it('rejects archive directory traversal during restore', async () => {
    const traversalTarget = qwenPath('outside');
    await fs.mkdir(qwenPath('archived-skills'), { recursive: true });
    await writeManifest(traversalTarget, [
      ...frontmatter('outside', 'traversal target'),
      '# Outside',
    ]);

    await expect(
      restore('auto-skill-placeholder/../../outside'),
    ).rejects.toThrow('Archived auto-skill not found');
    expect((await fs.lstat(traversalTarget)).isDirectory()).toBe(true);
  });

  // 【補足】状態ファイルがシンボリックリンクなら、外部ファイルを読み書きさせないために拒否することを確認する。
  it.skipIf(process.platform === 'win32')(
    'refuses a symlinked state file',
    async () => {
      await writeSkill('auto-skill-old', 'auto-skill', plusDays(-100));
      const external = path.join(projectRoot, 'external-state.json');
      await fs.writeFile(external, JSON.stringify({ version: 1, skills: {} }));
      await fs.symlink(external, statePath());

      // The target is valid JSON, so this only rejects because the read path
      // refuses to follow the symlink at all.
      // 日本語: リンク先は正しい JSON なので、これが拒否される理由は「読み込み処理がシンボリックリンクを
      // 一切たどらない」ことだけである。
      await expect(readStatus()).rejects.toThrow('refuses unsafe path');
    },
  );

  // 【補足】状態ファイルの場所にディレクトリなど通常ファイル以外があれば拒否することを確認する。
  it('refuses a non-regular-file state file', async () => {
    await writeSkill('auto-skill-old', 'auto-skill', plusDays(-100));
    await fs.mkdir(statePath(), { recursive: true });

    await expect(curate({ dryRun: true })).rejects.toThrow(
      'refuses unsafe path',
    );
  });

  // 【補足】1 MiB の読み込み上限を超える状態ファイルは、巨大 JSON の解析を避けるため不正として失敗させる。
  it('fails closed on an oversized state file', async () => {
    await writeSkill('auto-skill-old', 'auto-skill', plusDays(-100));
    // A regular file just over the 1 MiB read cap. （1 MiB の読み込み上限をわずかに超える通常ファイル。）
    await fs.writeFile(
      statePath(),
      `{"version":1,"skills":{},"pad":"${'x'.repeat(1024 * 1024)}"}`,
    );

    await expect(readStatus()).rejects.toThrow(
      'Invalid auto-skill curator state',
    );
  });

  // 【補足】アーカイブ側に「あるが管理対象の条件を満たさない」スキルと「存在しない」スキルで、
  // 異なるエラーメッセージを返すことを確認する（/curator でユーザーが原因を判断できるように）。
  it('distinguishes a present but ineligible archived skill from a missing one', async () => {
    // A manifest that lost its frontmatter is present but not eligible. （frontmatter を失ったマニフェストは、存在はするが管理対象の条件を満たさない。）
    await writeManifest(qwenPath('archived-skills', 'auto-skill-broken'), [
      '# no frontmatter',
    ]);

    await expect(restore('auto-skill-broken')).rejects.toThrow(
      'is not an eligible managed skill',
    );
    await expect(restore('auto-skill-absent')).rejects.toThrow(
      'Archived auto-skill not found',
    );
  });

  // 【補足】mtime が未来の日付（時計のずれやバックアップ復元で起こる）でも、現在時刻に切り詰めて扱い、
  // 「永遠に新しい」とみなされて整理対象から外れ続けることが無いことを確認する。
  it('clamps a future manifest mtime so the skill remains curatable', async () => {
    const future = plusDays(10 * 365);
    const manifest = await writeUsedSkill('auto-skill-future', plusDays(-180));
    // Stamp the manifest far in the future (clock skew, backup restore). （マニフェストのタイムスタンプを遠い未来にする（時計のずれ、バックアップからの復元など）。）
    await fs.utimes(manifest, future, future);

    const result = await curate();

    expect(result.archived).toEqual(['auto-skill-future']);
  });

  // 【補足】同名ディレクトリが通常側とアーカイブ側の両方にある場合、状態表示で二重に出さず、通常側（active）として 1 回だけ出す。
  it('does not double-list a directory present in both live and archived roots', async () => {
    await writeUsedSkill('auto-skill-dup', plusDays(-100));
    await curate();

    // Recreate the same directory name in the live library. （同じディレクトリ名を通常のライブラリに作り直す。）
    await writeSkill('auto-skill-dup', 'auto-skill', now);

    const status = await readStatus();

    const allNames = names([
      ...status.active,
      ...status.stale,
      ...status.archived,
    ]);
    const dupCount = allNames.filter((n) => n === 'auto-skill-dup').length;
    expect(dupCount).toBe(1);
    expect(names(status.active)).toContain('auto-skill-dup');
    expect(names(status.archived)).not.toContain('auto-skill-dup');
  });

  // 【補足】1 つのスキルの移動に失敗しても他のスキルの処理と状態の保存は続けることを確認する。
  // 【注意: 実装との差異】テスト名は「rename の失敗」だが、実際にはアーカイブ先にファイルを置いて
  // 衝突（skippedCollisions）を起こしている（下のコメントもその旨を説明している）。rename 自体の失敗は次のテストで扱う。
  it('isolates a per-skill rename failure and still persists state', async () => {
    const old = plusDays(-100);
    await writeUsedSkill('auto-skill-a', old);
    await writeUsedSkill('auto-skill-b', old);

    // Block rename for auto-skill-a by placing a file at its archive
    // destination, so it fails while auto-skill-b still archives.
    // 日本語: auto-skill-a のアーカイブ先にファイルを置いて rename を阻止し、auto-skill-a は失敗、
    // auto-skill-b は通常どおりアーカイブされるようにする。
    const archiveRoot = qwenPath('archived-skills');
    await fs.mkdir(archiveRoot, { recursive: true });
    await fs.writeFile(path.join(archiveRoot, 'auto-skill-a'), 'blocker');

    const result = await curate();

    // auto-skill-a hits a collision (lstat succeeds → skippedCollisions). （auto-skill-a は衝突にあたる（lstat が成功 → skippedCollisions）。）
    expect(result.skippedCollisions).toContain('auto-skill-a');
    // auto-skill-b archives normally. （auto-skill-b は通常どおりアーカイブされる。）
    expect(result.archived).toContain('auto-skill-b');
    // State was persisted (lastRunAt is set). （状態は保存された（lastRunAt が設定されている）。）
    const status = await readStatus();
    expect(status.lastRunAt).toBeDefined();
  });

  // 【補足】rename が権限エラー（EACCES）などで失敗した場合は skippedErrors に入れ、処理全体は続けて
  // 状態も保存することを確認する。権限ビットが効かない環境（root 実行など）ではスキップする。
  it.skipIf(!arePermissionBitsEnforced())(
    'reports skippedErrors when rename fails transiently',
    async () => {
      await writeUsedSkill('auto-skill-err', plusDays(-100));

      // Seed state so the curator proceeds past the seeding branch. （状態を初期登録しておき、キュレーターが seed の分岐を通り過ぎて年齢判定に進むようにする。）
      await curate({ now: plusDays(-95) });

      // Ensure the archive root exists, then remove write permission from the
      // skills root so rename (which needs write on the source parent) fails
      // with EACCES while lstat on the destination still succeeds.
      // 日本語: アーカイブ先のルートを用意したうえで skills ルートの書き込み権限を外す。rename は移動元の
      // 親ディレクトリへの書き込み権限が必要なので EACCES で失敗するが、移動先への lstat は成功する。
      const skillsRoot = qwenPath('skills');
      await fs.mkdir(qwenPath('archived-skills'), { recursive: true });
      await fs.chmod(skillsRoot, 0o555);

      try {
        const result = await curate();
        expect(result.skippedErrors).toContain('auto-skill-err');
        expect(result.archived).not.toContain('auto-skill-err');
        const status = await readStatus();
        expect(status.lastRunAt).toBeDefined();
      } finally {
        // 【補足】finally で権限を戻さないと、afterEach の fs.rm() が一時ディレクトリを削除できなくなる。
        await fs.chmod(skillsRoot, 0o755);
      }
    },
  );

  // 【補足】どちらのルートにもディレクトリが無くなったスキルの記録は削除され、状態ファイルが肥大化しないことを確認する。
  it('prunes records whose directory exists in neither root', async () => {
    await writeUsedSkill('auto-skill-gone', plusDays(-100));

    // Seed state with the skill present. （スキルが存在する状態で状態ファイルを初期登録する。）
    await curate({ now: plusDays(-95) });

    // Delete the skill directory by hand. （スキルのディレクトリを手で削除する。）
    await fs.rm(qwenPath('skills', 'auto-skill-gone'), {
      recursive: true,
      force: true,
    });

    // Run again — the record should be pruned. （もう一度実行する — 記録は削除されるはず。）
    await curate();

    const state = await readState();
    expect(state.skills['auto-skill-gone']).toBeUndefined();
  });

  // 【補足】auto-skill が 1 つも無いプロジェクトでは、状態ファイルを作らない（不要なファイルを増やさない）ことを確認する。
  it('does not create a state file when no auto-skills exist', async () => {
    await fs.mkdir(qwenPath('skills'), { recursive: true });

    const result = await maybeRunAutoSkillCurator(projectRoot, now);

    expect(result.status).toBe('seeded');
    if (result.status === 'seeded') {
      expect(result.checked).toBe(0);
    }
    await expect(fs.lstat(statePath())).rejects.toThrow();
  });

  // 【補足】ピン留めのエラーメッセージに含めるディレクトリ名は JSON.stringify でエスケープし、
  // ESC などの制御文字が端末にそのまま出ない（端末制御シーケンスインジェクション対策）ことを確認する。
  it('sanitizes directory names in pin error messages', async () => {
    const evil = 'auto-skill-evil\u001b[31m';
    await expect(setAutoSkillPinned(projectRoot, evil, true)).rejects.toThrow(
      JSON.stringify(evil),
    );
  });

  // 【補足】復元のエラーメッセージでも同様に、ディレクトリ名がエスケープされていることを確認する。
  it('sanitizes directory names in restore error messages', async () => {
    const evil = 'auto-skill-evil\u001b[31m';
    await expect(restoreArchivedAutoSkill(projectRoot, evil)).rejects.toThrow(
      JSON.stringify(evil),
    );
  });
});
