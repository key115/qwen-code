/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Regression test for #10209 — concurrent creators
 * reclaiming the same stale team name: a delayed reclaim decision must
 * not delete a newer live team generation.
 *
 * The reported interleaving (cross-session in the wild):
 *   1. A stale team with a dead leader PID exists on disk.
 *   2. Creators A and B both read that stale config and both pass the
 *      liveness check.
 *   3. A deletes the stale dirs and creates a new live team under the
 *      same name.
 *   4. B resumes its previously authorized reclaim, whose
 *      deleteTeamDirs() targets the team name — wiping A's fresh
 *      config.json and task dir while A holds a live TeamManager.
 *
 * The read barrier below makes the interleaving deterministic: B's
 * inspection read of the stale config is captured at call time and its
 * delivery held until A has completed its full reclaim+create cycle,
 * so B resumes its reclaim against a generation that is no longer on
 * disk.
 *
 * 日本語
 * #10209 の退行テスト — 同じ「古い（stale）チーム名」を複数の作成者が同時に取り戻そう（reclaim）とする場合、
 * 遅れて実行された取り戻し判断が、より新しく稼働中のチーム世代（generation）を削除してはならない。
 *
 * 報告された実行順序（実際にはセッションをまたいで発生）:
 *   1. リーダーの PID が既に死んでいる古いチームがディスク上にある。
 *   2. 作成者 A と B が両方その古い config を読み、両方とも生存確認（liveness check）を通過する。
 *   3. A が古いディレクトリを削除し、同じ名前で新しい稼働中チームを作る。
 *   4. B が以前に許可された取り戻しを再開する。その deleteTeamDirs() はチーム名を対象にするため、
 *      A が稼働中の TeamManager を持っているのに、A の新しい config.json とタスクディレクトリを消してしまう。
 *
 * 下の読み込みバリア（read barrier）でこの順序を決定的に再現する。B が古い config を検査のために
 * 読んだ内容は呼び出し時点で保存され、A が「取り戻し＋作成」を完了するまで B への受け渡しを保留する。
 * そのため B は、もうディスク上に存在しない世代に対して取り戻しを再開することになる。
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { spawnSync } from 'node:child_process';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { TeamCreateTool } from './team-create.js';

// 【補足】このファイルの役割: TeamCreateTool（team-create.ts）の「古いチームの取り戻し」処理における
// 競合（race）の退行テスト。上の @fileoverview にあるシナリオを、fs.readFile をモックした
// 読み込みバリアで決定的（毎回同じ順序）に再現する。チームのデータは
// <グローバル qwen ディレクトリ>/teams/<名前>/config.json と tasks/<名前>/ に保存される。

// 【補足】グローバル設定ディレクトリを一時ディレクトリに差し替えるモック（QWEN_DIR 定数も提供する）。
vi.mock('../config/storage.js', () => {
  let mockDir = '/tmp/test';
  return {
    QWEN_DIR: '.qwen',
    Storage: {
      getGlobalQwenDir: () => mockDir,
    },
    __setMockGlobalDir: (d: string) => {
      mockDir = d;
    },
  };
});

/**
 * One-shot read barrier for team config files. While armed, the NEXT
 * read of `teams/<name>/config.json` captures the file content at call
 * time, resolves `arrival`, and holds delivery until `release` resolves
 * — pinning the reader to the generation it inspected even while the
 * file on disk is replaced by another creator.
 *
 * 日本語
 * チーム config ファイル用の 1 回限りの読み込みバリア。有効（armed）な間、次の
 * `teams/<name>/config.json` の読み込みは、呼び出し時点のファイル内容を保存し、`arrival` を解決し、
 * `release` が解決されるまで結果の受け渡しを保留する。これにより、ディスク上のファイルが別の作成者に
 * 置き換えられても、読み手は自分が検査した世代の内容を受け取り続ける。
 *
 * 【補足】仕組み: arrival は「B がバリアに到達した」ことをテスト側へ知らせる合図、release は
 * 「B を先へ進めてよい」とテスト側が出す合図。どちらも外から resolve できる Promise（deferred）。
 * readBarrier 変数はファイル下部で定義されるが、readFile が実行されるのはその後なので参照できる。
 */
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const barrier = {
    armed: false,
    captured: undefined as string | undefined,
    arrival: null as { promise: Promise<void>; resolve: () => void } | null,
    release: null as { promise: Promise<void>; resolve: () => void } | null,
  };
  return {
    ...actual,
    __readBarrier: barrier,
    async readFile(...args: Parameters<typeof actual.readFile>) {
      const filePath = String(args[0]);
      const isTeamConfig =
        (filePath.includes('/teams/') || filePath.includes('\\teams\\')) &&
        filePath.endsWith('config.json');
      if (readBarrier.armed && readBarrier.release && isTeamConfig) {
        readBarrier.armed = false;
        readBarrier.captured = await actual.readFile(args[0], 'utf-8');
        readBarrier.arrival?.resolve();
        await readBarrier.release.promise;
        return readBarrier.captured;
      }
      return actual.readFile(...args);
    },
  };
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const { __setMockGlobalDir } = (await import('../config/storage.js')) as any;

interface ReadBarrier {
  armed: boolean;
  captured: string | undefined;
  arrival: { promise: Promise<void>; resolve: () => void } | null;
  release: { promise: Promise<void>; resolve: () => void } | null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const { __readBarrier: barrier } = (await import('node:fs/promises')) as any;
const readBarrier = barrier as ReadBarrier;

// 【補足】外部から resolve() できる Promise を作るヘルパー（Java の CompletableFuture に近い）。
// `let resolve!:` の `!` は「後で必ず代入される」と TypeScript に伝える確定代入アサーション。
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeConfig(sessionId: string) {
  return {
    getArenaManager: () => null,
    getTeamManager: () => null,
    getSubagentManager: () => null,
    getAgentsSettings: () => ({}),
    getSessionId: () => sessionId,
    setTeamManager: vi.fn(),
    setTeamContext: vi.fn(),
  } as unknown as import('../config/config.js').Config;
}

describe('team_create stale-reclaim race (#10209)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'reclaim-race-test-'));
    __setMockGlobalDir(tmpDir);
    readBarrier.armed = false;
    readBarrier.arrival = null;
    readBarrier.release = null;
    readBarrier.captured = undefined;
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  /** PID of a process that has already exited. （既に終了したプロセスの PID） */
  // 【補足】spawnSync で空のスクリプトを同期実行し、終了済みの子プロセス PID を得る。
  // 「リーダーのプロセスが死んでいる＝古いチーム」と判定させるために使う。
  function deadPid(): number {
    const child = spawnSync(process.execPath, ['-e', '']);
    return child.pid!;
  }

  /** Seed a stranded stale team: dead leader PID, leftovers on disk. （放置された古いチームを用意する: リーダー PID は死亡済み、ディスクに残骸あり） */
  async function seedStaleTeam(teamName: string): Promise<void> {
    const teamDir = path.join(tmpDir, 'teams', teamName);
    await fs.mkdir(teamDir, { recursive: true });
    await fs.writeFile(
      path.join(teamDir, 'config.json'),
      JSON.stringify(
        {
          name: teamName,
          createdAt: 1,
          leadAgentId: `leader@${teamName}`,
          leadSessionId: 'session-stale',
          leadPid: deadPid(),
          members: [],
        },
        null,
        2,
      ) + '\n',
      'utf-8',
    );
    const tasksDir = path.join(tmpDir, 'tasks', teamName);
    await fs.mkdir(tasksDir, { recursive: true });
    await fs.writeFile(path.join(tasksDir, 'task-1.json'), '{}', 'utf-8');
  }

  it('a delayed reclaim must not delete a newer live generation', async () => {
    await seedStaleTeam('race');
    const configPath = path.join(tmpDir, 'teams', 'race', 'config.json');
    const signal = new AbortController().signal;

    const creatorA = new TeamCreateTool(makeConfig('session-a'));
    const creatorB = new TeamCreateTool(makeConfig('session-b'));

    // B reaches reclaim first. Its inspection read of the stale config
    // is captured and held at the barrier — B's reclaim decision is now
    // based on a generation snapshot.
    // 日本語: B が先に取り戻し処理に到達する。B が古い config を検査のため読んだ内容は
    // バリアで保存・保留され、B の取り戻し判断はその世代のスナップショットに基づくことになる。
    readBarrier.arrival = deferred();
    readBarrier.release = deferred();
    readBarrier.armed = true;
    const bDone = creatorB.build({ team_name: 'race' }).execute(signal);
    await readBarrier.arrival.promise;
    expect(readBarrier.captured).toContain('session-stale');

    // While B is held, A completes the entire reclaim+create cycle and
    // owns the name with a new live generation.
    // 日本語: B が保留されている間に、A が「取り戻し＋作成」の全工程を終え、新しい稼働中の世代として名前を所有する。
    const aResult = await creatorA.build({ team_name: 'race' }).execute(signal);
    expect(aResult.error).toBeUndefined();
    const aGeneration = JSON.parse(await fs.readFile(configPath, 'utf-8'));
    expect(aGeneration.leadSessionId).toBe('session-a');

    // B resumes its previously authorized reclaim. Whatever it does
    // next must not destroy A's generation.
    // 日本語: B が以前に許可された取り戻しを再開する。この後 B が何をしても、A の世代を壊してはならない。
    // 【補足】期待値: B はエラー（「稼働中（live）のチームがある」）になり、config.json は A のまま残る。
    readBarrier.release!.resolve();
    const bResult = await bDone;

    expect(bResult.error).toBeDefined();
    expect(bResult.llmContent).toContain('live');
    const survivor = JSON.parse(await fs.readFile(configPath, 'utf-8'));
    expect(survivor.leadSessionId).toBe('session-a');
  });

  // 【補足】対照テスト: 競合が無ければ、古いチームは従来どおり取り戻されて新しいセッションの所有になる。
  // 修正で取り戻し自体が動かなくなっていないことを確認する。
  it('still reclaims a stale team when no other creator interferes', async () => {
    await seedStaleTeam('quiet');
    const configPath = path.join(tmpDir, 'teams', 'quiet', 'config.json');

    const creator = new TeamCreateTool(makeConfig('session-q'));
    const result = await creator
      .build({ team_name: 'quiet' })
      .execute(new AbortController().signal);

    expect(result.error).toBeUndefined();
    const config = JSON.parse(await fs.readFile(configPath, 'utf-8'));
    expect(config.leadSessionId).toBe('session-q');
  });
});
