/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: skill-curator.ts の runAutoSkillCurator() にある「アーカイブ直前の再読み込み
// ガード（re-read guard）」を検証するテスト。キュレーターは最初に全スキルをスキャンして無活動期間を
// 計算し、90 日を超えたものをアーカイブ（`.qwen/archived-skills/` へ移動）するが、移動の直前に
// SKILL.md をもう一度読み直して、スキャン後に更新されていないかを確かめる。
// このテストは「スキャン時は 100 日前、再読み込み時は 40 日前に更新された」という競合状況を
// 人工的に作り、アーカイブではなく stale への格下げで済むことを確認する。
// 同じ curator の通常系テストは skill-curator.test.ts、ロールバック系は skill-curator.rollback.test.ts。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordAutoSkillUsage, runAutoSkillCurator } from './skill-curator.js';

// The archive guard re-reads the manifest just before moving it, so activity
// that lands between the initial scan and that re-read downgrades the skill
// instead of archiving it. Exercising that branch with a real race would be
// flaky, so only `open` is mocked (every other fs call stays real, keeping the
// temp-dir fixtures working): while `gate.active`, the second open of the
// target manifest first bumps its mtime — a concurrent edit — so the re-read
// sees fresher activity than the scan did.
//
// 日本語
// アーカイブのガードは、移動する直前にマニフェスト（SKILL.md）を読み直す。そのため、最初のスキャンと
// その再読み込みの間に起きた活動があれば、スキルはアーカイブされずに格下げ（stale）される。
// この分岐を本物の競合（race）で再現するとテストが不安定（flaky）になるので、`open` だけをモックする
// （他の fs 呼び出しは本物のままなので、一時ディレクトリを使ったフィクスチャはそのまま動く）。
// `gate.active` の間は、対象マニフェストの 2 回目の open の直前にその mtime（更新時刻）を進める
// ――つまり並行編集が起きたことにする――ので、再読み込みはスキャン時より新しい活動を見ることになる。
//
// 【補足】vi.hoisted() を使うのは、vi.mock() のファクトリーがファイル先頭へ巻き上げ（hoist）られて
// import より前に実行されるため。普通の const だとファクトリー実行時にまだ初期化されていない。
// gate の各フィールド: active=細工を有効にするか、opens=対象ファイルの open 回数、
// target=対象 SKILL.md のパス、fresh=2 回目の open 時に設定する新しい mtime。
const gate = vi.hoisted(() => ({
  active: false,
  opens: 0,
  target: '',
  fresh: new Date(0),
}));

// 【補足】node:fs/promises を部分モックする。importActual で本物を取得し、スプレッド構文 `...actual` で
// 全関数を引き継いだうえで open だけ差し替える。open 1 回目（スキャン）は細工せず、
// 2 回目以降（アーカイブ直前の再読み込み）でだけ utimes() で mtime を書き換えてから本物の open を呼ぶ。
// `Parameters<typeof actual.open>` は open の引数型をタプル型として取り出す TypeScript のユーティリティ型。
vi.mock('node:fs/promises', async (importActual) => {
  const actual = await importActual<typeof import('node:fs/promises')>();
  type OpenParams = Parameters<typeof actual.open>;
  return {
    ...actual,
    open: vi.fn(
      async (
        filePath: OpenParams[0],
        flags?: OpenParams[1],
        mode?: OpenParams[2],
      ) => {
        if (gate.active && filePath === gate.target) {
          gate.opens += 1;
          if (gate.opens >= 2) {
            await actual.utimes(filePath, gate.fresh, gate.fresh);
          }
        }
        return actual.open(filePath, flags, mode);
      },
    ),
  };
});

const DAY_MS = 24 * 60 * 60 * 1000;

describe('auto-skill curator archive re-read guard', () => {
  let projectRoot: string;

  beforeEach(async () => {
    projectRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-skill-curator-reread-'),
    );
  });

  afterEach(async () => {
    gate.active = false;
    gate.opens = 0;
    await fs.rm(projectRoot, { recursive: true, force: true });
  });

  // 【補足】`.qwen/skills/<directoryName>/SKILL.md` に auto-skill（frontmatter に `source: auto-skill`）を
  // 書き出し、mtime を modifiedAt に設定してマニフェストのパスを返すヘルパー。
  // キュレーターは mtime を「最後の活動時刻」の材料にするので、mtime で経過日数を表現できる。
  async function writeSkill(
    directoryName: string,
    modifiedAt: Date,
  ): Promise<string> {
    const directory = path.join(projectRoot, '.qwen', 'skills', directoryName);
    const manifest = path.join(directory, 'SKILL.md');
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(
      manifest,
      [
        '---',
        `name: ${directoryName.replace(/^auto-skill-/, '')}`,
        `description: ${directoryName}`,
        'source: auto-skill',
        '---',
        '',
        '# Skill',
      ].join('\n'),
    );
    await fs.utimes(manifest, modifiedAt, modifiedAt);
    return manifest;
  }

  // 【補足】スキャン時点では 100 日無活動（アーカイブ対象）に見えても、再読み込みで 40 日前の活動が
  // 見つかれば stale にとどめ、SKILL.md は元の場所に残り、archived-skills 側には作られないことを確認する。
  it('downgrades to stale instead of archiving when the re-read is fresher', async () => {
    const now = new Date('2026-07-27T00:00:00.000Z');
    const old = new Date(now.getTime() - 100 * DAY_MS);
    const manifest = await writeSkill('auto-skill-reread', old);
    // 【補足】使用記録も 100 日前にしておく。こうしないと「最近使われた」扱いになりアーカイブ判定に入らない。
    await recordAutoSkillUsage(
      projectRoot,
      { name: 'reread', level: 'project', filePath: manifest },
      old,
    );

    // The scan sees the 100-day-old mtime (archive-eligible); the re-read sees
    // activity 40 days ago — inside the 90-day archive window but past the
    // 30-day stale threshold, so the skill must be marked stale, not archived.
    //
    // 日本語
    // スキャンでは 100 日前の mtime（アーカイブ対象）が見えるが、再読み込みでは 40 日前の活動が見える。
    // これは 90 日のアーカイブ期間内だが 30 日の stale しきい値は超えているので、スキルは
    // アーカイブではなく stale にされなければならない。
    gate.target = manifest;
    gate.fresh = new Date(now.getTime() - 40 * DAY_MS);
    gate.opens = 0;
    gate.active = true;

    const result = await runAutoSkillCurator(projectRoot, { now });

    expect(result.archived).toEqual([]);
    expect(result.markedStale).toEqual(['auto-skill-reread']);
    // 【補足】ENOENT（ファイルが存在しない）で reject されること＝アーカイブ先に移動していないことを確認。
    await expect(fs.access(manifest)).resolves.toBeUndefined();
    await expect(
      fs.access(
        path.join(
          projectRoot,
          '.qwen',
          'archived-skills',
          'auto-skill-reread',
          'SKILL.md',
        ),
      ),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
