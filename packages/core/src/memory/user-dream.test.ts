/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: user-dream.ts（プロジェクト横断の User Memory を定期的に統合・整理する
// 「User Dream」のスケジューリング状態管理と実行制御）のユニットテスト。
// - メタデータ（書き込み回数 dirtyMutations、status: idle/pending/running/failed/noop、pendingReason）の遷移を検証する。
//   書き込み 10 回以上（DIRTY_MUTATIONS）または文書数 120 件以上（DOCUMENT_LIMIT）で pending になる。
// - runManagedUserAutoMemoryDream() がエージェント（モック）の結果を反映し、MEMORY.md 索引を安全に再構築すること、
//   古いマニフェストやキャンセル時のマニフェストを適用しないことを検証する。
// 本体は packages/core/src/memory/manager.ts から呼ばれる。エージェント計画部分
// （user-dream-agent-planner.ts）はモックし、LLM を呼ばずにファイル操作だけを再現する。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import {
  clearAutoMemoryRootCache,
  getUserAutoMemoryMetadataPath,
  getUserAutoMemoryRoot,
} from './paths.js';
import {
  completeUserAutoMemoryDream,
  failUserAutoMemoryDream,
  markUserAutoMemoryDreamRunning,
  readUserAutoMemoryMetadata,
  recordUserAutoMemoryMutation,
  runManagedUserAutoMemoryDream,
} from './user-dream.js';

// 【補足】エージェント計画関数をモック化。vi.mock は巻き上げ（hoist）されるので、
// 下の import で取得する planUserAutoMemoryDreamByAgent はモック版になる。
// 各テストで mockResolvedValue / mockImplementation により「エージェントが何をしたか」を差し替える。
vi.mock('./user-dream-agent-planner.js', () => ({
  planUserAutoMemoryDreamByAgent: vi.fn(),
}));

import { planUserAutoMemoryDreamByAgent } from './user-dream-agent-planner.js';
import * as memoryScan from './scan.js';
import { AUTO_MEMORY_SCHEMA_VERSION } from './types.js';
import * as dreamOperations from './dream-operations.js';

const { DREAM_OPERATIONS_FILENAME } = dreamOperations;

// 【補足】何も変更しなかった dream の結果。completeUserAutoMemoryDream() に渡して状態遷移だけを検証するために使う。
const EMPTY_DREAM_RESULT = {
  touchedTopics: [],
  createdEntries: 0,
  updatedEntries: 0,
  deletedEntries: 0,
  dedupedEntries: 0,
  splitEntries: 0,
  keywordBackfilled: 0,
};

describe('User Memory dream', () => {
  const originalMemoryBase = process.env['QWEN_CODE_MEMORY_BASE_DIR'];
  let tempDir: string;
  let projectRoot: string;
  let config: Config;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'user-memory-dream-'));
    projectRoot = path.join(tempDir, 'project');
    await fs.mkdir(projectRoot, { recursive: true });
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = path.join(tempDir, 'memory');
    clearAutoMemoryRootCache();
    config = {
      getModel: vi.fn().mockReturnValue('qwen-test'),
      getApprovalMode: vi.fn(),
      logEvent: vi.fn(),
    } as unknown as Config;
    vi.mocked(planUserAutoMemoryDreamByAgent).mockReset();
  });

  afterEach(async () => {
    if (originalMemoryBase === undefined) {
      delete process.env['QWEN_CODE_MEMORY_BASE_DIR'];
    } else {
      process.env['QWEN_CODE_MEMORY_BASE_DIR'] = originalMemoryBase;
    }
    clearAutoMemoryRootCache();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  // 【補足】MEMORY.md が外部ファイルへのシンボリックリンクだった場合、索引の再構築でリンク先を
  // 上書きせず、リンク自体を通常ファイルに置き換えることを検証する（メモリ領域外への書き込みを防ぐセキュリティ対策）。
  it('replaces a linked index without overwriting its external target', async () => {
    const root = getUserAutoMemoryRoot();
    await fs.mkdir(root, { recursive: true });
    const outside = path.join(tempDir, 'outside.md');
    await fs.writeFile(outside, 'outside sentinel');
    const index = path.join(root, 'MEMORY.md');
    await fs.symlink(outside, index, 'file');
    vi.mocked(planUserAutoMemoryDreamByAgent).mockResolvedValue({
      status: 'completed',
      finalText: 'No changes.',
      filesTouched: [],
    });

    await runManagedUserAutoMemoryDream(projectRoot, config);

    expect(await fs.readFile(outside, 'utf8')).toBe('outside sentinel');
    expect((await fs.lstat(index)).isSymbolicLink()).toBe(false);
  });

  // 【補足】書き込みを 10 回記録すると status が pending（理由 dirty_mutations）になることを検証する。
  // あわせて、スケジューラ用メタデータファイルが User Memory ルートの外に置かれる
  // （エージェントが触れる領域に混ざらない）ことも確認している。
  it('marks the global state pending after ten successful mutations', async () => {
    const now = new Date('2026-08-01T00:00:00.000Z');
    for (let index = 0; index < 10; index += 1) {
      await recordUserAutoMemoryMutation(now);
    }

    const metadata = await readUserAutoMemoryMetadata(now);
    expect(metadata).toMatchObject({
      dirtyMutations: 10,
      status: 'pending',
      pendingReason: 'dirty_mutations',
    });
    expect(
      getUserAutoMemoryMetadataPath().startsWith(getUserAutoMemoryRoot()),
    ).toBe(false);
  });

  it('still records a mutation when the document count scan fails', async () => {
    // One unreadable subdirectory makes the scan reject. Every sibling caller
    // fails soft; if the counter did not, the mutation write path would throw
    // on every user memory write, and the completion path would lose the
    // throttle timestamp so the next dream would not be throttled either.
    //
    // 日本語
    // 読み取れないサブディレクトリが 1 つあるだけでスキャンは reject する。兄弟の呼び出し元はすべて
    // ソフトに失敗する（例外を握りつぶして続行する）。もしカウンターだけがそうでなければ、
    // User Memory への書き込みのたびに書き込み経路が例外を投げ、完了経路でもスロットル用タイムスタンプが
    // 失われるため、次の dream もスロットル（実行間隔制限）されなくなってしまう。
    // 【補足】vi.spyOn で scan モジュールの関数を一時的に失敗させ、finally で必ず元に戻す。
    const now = new Date('2026-08-01T00:00:00.000Z');
    const scan = vi
      .spyOn(memoryScan, 'scanUserAutoMemoryTopicDocuments')
      .mockRejectedValue(
        new Error(
          'memory scan is incomplete: a subdirectory could not be read',
        ),
      );
    try {
      await expect(recordUserAutoMemoryMutation(now)).resolves.toMatchObject({
        documentCount: 0,
      });
      // The mutation was recorded despite the unreadable corpus, and an
      // unmeasured count must not claim a document_limit.
      // 日本語: コーパスが読めなくても書き込みは記録される。また、計測できなかった文書数を根拠に
      // document_limit（文書数上限）を主張してはならない。
      const metadata = await readUserAutoMemoryMetadata(now);
      expect(metadata).toMatchObject({ dirtyMutations: 1, status: 'idle' });
      expect(metadata.pendingReason).toBeUndefined();
    } finally {
      scan.mockRestore();
    }
  });

  // 【補足】dream 実行中に到着した書き込み（ここでは 2 回）は、完了時に消さずに残すことを検証する。
  // 完了処理は「開始時点の書き込み数（running.dirtyMutations）」だけを差し引くため、残り 2 が保持される。
  // 実行中の書き込みを失うと、次回 dream のトリガーが遅れてしまう。
  it('preserves mutations that arrive while a dream is running', async () => {
    const now = new Date('2026-08-01T00:00:00.000Z');
    for (let index = 0; index < 10; index += 1) {
      await recordUserAutoMemoryMutation(now);
    }
    const running = await markUserAutoMemoryDreamRunning(now);
    await recordUserAutoMemoryMutation(now);
    await recordUserAutoMemoryMutation(now);

    const completed = await completeUserAutoMemoryDream(
      running.dirtyMutations,
      EMPTY_DREAM_RESULT,
      new Date('2026-08-02T00:00:00.000Z'),
    );

    expect(completed.dirtyMutations).toBe(2);
    expect(completed.lastDreamAt).toBe('2026-08-02T00:00:00.000Z');
    expect(completed.status).toBe('noop');
  });

  // 【補足】失敗を記録しても、未処理の書き込み数と pending 理由は消さない（次回再試行できる）ことを検証する。
  // lastAttemptAt は失敗時のバックオフ（再試行までの待ち時間）判定に使われる。
  it('records a failed attempt without clearing pending work', async () => {
    const now = new Date('2026-08-01T00:00:00.000Z');
    for (let index = 0; index < 10; index += 1) {
      await recordUserAutoMemoryMutation(now);
    }

    const failed = await failUserAutoMemoryDream('failed', now);

    expect(failed).toMatchObject({
      status: 'failed',
      dirtyMutations: 10,
      pendingReason: 'dirty_mutations',
      lastAttemptAt: '2026-08-01T00:00:00.000Z',
    });
  });

  // 【補足】文書が 120 件（DOCUMENT_LIMIT）以上ある間は、書き込み数が 0 に戻っても pending
  // （理由 document_limit）のままであることを検証する。文書数が多すぎる状態を放置せず、統合を促し続けるため。
  it('keeps user dream pending while the document limit is exceeded', async () => {
    const userRoot = path.join(getUserAutoMemoryRoot(), 'user');
    await fs.mkdir(userRoot, { recursive: true });
    await Promise.all(
      Array.from({ length: 120 }, (_, index) =>
        fs.writeFile(
          path.join(userRoot, `${index}.md`),
          [
            '---',
            `name: Preference ${index}`,
            'description: Durable user preference',
            'type: user',
            'category: communication_preference',
            'keywords:',
            `  - preference ${index}`,
            'usage_scenarios:',
            '  - Personalizing responses',
            '---',
            `Preference ${index}.`,
          ].join('\n'),
        ),
      ),
    );
    const now = new Date('2026-08-01T00:00:00.000Z');

    const mutation = await recordUserAutoMemoryMutation(now);
    expect(mutation.metadata).toMatchObject({
      dirtyMutations: 1,
      status: 'pending',
      pendingReason: 'document_limit',
    });
    const completed = await completeUserAutoMemoryDream(
      1,
      EMPTY_DREAM_RESULT,
      new Date('2026-08-02T00:00:00.000Z'),
    );
    expect(completed).toMatchObject({
      dirtyMutations: 0,
      status: 'pending',
      pendingReason: 'document_limit',
    });
  });

  // 【補足】以下 2 件は、永続化されたスケジューラメタデータが壊れている場合（不正な日付文字列や JSON の null）に
  // 例外にせず、初期状態（idle・書き込み数 0・現行スキーマバージョン）として扱い直すことを検証する。
  // 壊れたファイルのせいで dream が永久に動かなくなるのを防ぐため。
  it('rejects malformed persistent scheduler metadata', async () => {
    const now = new Date('2026-08-01T00:00:00.000Z');
    await readUserAutoMemoryMetadata(now);
    await fs.writeFile(
      getUserAutoMemoryMetadataPath(),
      JSON.stringify({
        version: 1,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
        lastDreamAt: now.toISOString(),
        lastAttemptAt: 'not-a-date',
        dirtyMutations: 10,
        status: 'running',
        pendingReason: 'dirty_mutations',
      }),
    );

    await expect(readUserAutoMemoryMetadata(now)).resolves.toMatchObject({
      version: AUTO_MEMORY_SCHEMA_VERSION,
      dirtyMutations: 0,
      status: 'idle',
    });
  });

  it('repairs a null persistent scheduler metadata value', async () => {
    const now = new Date('2026-08-01T00:00:00.000Z');
    await readUserAutoMemoryMetadata(now);
    await fs.writeFile(getUserAutoMemoryMetadataPath(), 'null');

    await expect(readUserAutoMemoryMetadata(now)).resolves.toMatchObject({
      version: AUTO_MEMORY_SCHEMA_VERSION,
      dirtyMutations: 0,
      status: 'idle',
    });
  });

  // 【補足】エージェント（モック）が User Memory に 1 ファイル作成したとき、結果がエージェントの自己申告ではなく
  // 実際のファイル変化（トピック 'user'、新規 1 件）に基づいて集計され、システムメッセージが生成されることを検証する。
  it('runs only against User Memory and reports real file changes', async () => {
    vi.mocked(planUserAutoMemoryDreamByAgent).mockImplementation(async () => {
      const filePath = path.join(getUserAutoMemoryRoot(), 'user', 'role.md');
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(
        filePath,
        '---\ntype: user\nname: Role\ndescription: Durable role\ncategory: basic_information\nkeywords:\n  - platform engineer\n  - user role\nusage_scenarios:\n  - Personalizing technical answers\n---\n\nThe user is a platform engineer.\n',
      );
      return {
        status: 'completed',
        finalText: 'Created one atomic memory.',
        filesTouched: [filePath],
      };
    });

    const result = await runManagedUserAutoMemoryDream(projectRoot, config);

    expect(result.touchedTopics).toEqual(['user']);
    expect(result.createdEntries).toBe(1);
    expect(result.systemMessage).toContain('Managed User Memory dream');
  });

  // 【補足】前回の実行が残した削除マニフェスト（.dream-operations.json）を今回の実行で適用しないことを検証する。
  // エージェント起動前に古いマニフェストが削除されていること（ENOENT）をモック内で確認し、
  // 対象ファイル keep.md が消えずに残ることを確認する。古い指示で誤削除するのを防ぐため。
  it('does not apply a manifest left by an earlier run', async () => {
    const memoryFile = path.join(getUserAutoMemoryRoot(), 'user', 'keep.md');
    await fs.mkdir(path.dirname(memoryFile), { recursive: true });
    await fs.writeFile(
      memoryFile,
      '---\ntype: user\nname: Keep\ndescription: Keep\nkeywords:\n  - keep preference\n---\n\nKeep this preference.\n',
    );
    await fs.writeFile(
      path.join(getUserAutoMemoryRoot(), DREAM_OPERATIONS_FILENAME),
      JSON.stringify({
        version: 1,
        delete: ['user/keep.md'],
        operations: [],
      }),
    );
    vi.mocked(planUserAutoMemoryDreamByAgent).mockImplementation(async () => {
      await expect(
        fs.stat(path.join(getUserAutoMemoryRoot(), DREAM_OPERATIONS_FILENAME)),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      return {
        status: 'completed',
        finalText: 'No changes.',
        filesTouched: [],
      };
    });

    await runManagedUserAutoMemoryDream(projectRoot, config);

    await expect(fs.readFile(memoryFile, 'utf-8')).resolves.toContain(
      'Keep this preference.',
    );
  });

  // 【補足】エージェントがマニフェストを書いた直後に中断（AbortController.abort()）された場合、
  // runManagedUserAutoMemoryDream は reject し、applyDreamOperations を呼ばず、ファイルを削除せず、
  // マニフェスト自体も片付ける（ENOENT）ことを検証する。キャンセル後に破壊的操作を進めないため。
  it('does not apply a manifest after the run is cancelled', async () => {
    const memoryFile = path.join(getUserAutoMemoryRoot(), 'user', 'keep.md');
    await fs.mkdir(path.dirname(memoryFile), { recursive: true });
    await fs.writeFile(memoryFile, 'Keep this preference.');
    const controller = new AbortController();
    const manifestPath = path.join(
      getUserAutoMemoryRoot(),
      DREAM_OPERATIONS_FILENAME,
    );
    const apply = vi.spyOn(dreamOperations, 'applyDreamOperations');
    try {
      vi.mocked(planUserAutoMemoryDreamByAgent).mockImplementation(async () => {
        await fs.writeFile(
          manifestPath,
          JSON.stringify({
            version: 1,
            delete: ['user/keep.md'],
            operations: [],
          }),
        );
        controller.abort();
        return {
          status: 'completed',
          finalText: 'Cancelled after planning.',
          filesTouched: [],
        };
      });

      await expect(
        runManagedUserAutoMemoryDream(projectRoot, config, controller.signal),
      ).rejects.toThrow();
      expect(apply).not.toHaveBeenCalled();
      await expect(fs.readFile(memoryFile, 'utf-8')).resolves.toContain(
        'Keep this preference.',
      );
      await expect(fs.stat(manifestPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      // Restored here so the next `vi.spyOn` on this member binds the real
      // export instead of this test's spy, and so a later case asserting a
      // call count does not inherit this one's records.
      // 日本語: ここで元に戻しておくことで、このメンバーに対する次の `vi.spyOn` がこのテストの spy ではなく
      // 本物の export に結び付き、後のケースで呼び出し回数を検証するときにこのケースの記録を引き継がない。
      apply.mockRestore();
    }
  });

  // 【補足】マニフェスト適用の直後（索引 MEMORY.md 再構築の前）に中断された場合、索引を再構築しない
  // （センチネル文字列が上書きされない）ことを検証する。本物の applyDreamOperations を呼んだ後に abort する
  // ラッパーを spy として差し込み、ちょうどその境界で中断が起きる状況を再現している。
  it('does not rebuild the user index after cancellation', async () => {
    const memoryRoot = getUserAutoMemoryRoot();
    const memoryFile = path.join(memoryRoot, 'user', 'keep.md');
    await fs.mkdir(path.dirname(memoryFile), { recursive: true });
    await fs.writeFile(
      memoryFile,
      '---\ntype: user\nname: Keep\ndescription: Keep\nkeywords:\n  - keep preference\n---\n\nKeep this preference.\n',
    );
    const indexPath = path.join(memoryRoot, 'MEMORY.md');
    await fs.writeFile(indexPath, 'SENTINEL-INDEX-DO-NOT-OVERWRITE');
    const controller = new AbortController();
    // Captured before the spy below is installed, so the wrapper delegates
    // to the real export rather than to a spy leaked by an earlier case.
    // The assertion pins that intent: both cancellation cases restore their
    // spy in a `finally`, and without the earlier restore this capture
    // silently binds the previous case's spy while every assertion still
    // passes.
    //
    // 日本語
    // 下の spy を設置する前に取得しておくことで、ラッパーが（前のケースから漏れた spy ではなく）
    // 本物の export に委譲するようにする。直後のアサーションがその意図を固定する: 2 つのキャンセル系ケースは
    // どちらも `finally` で spy を元に戻しているが、前のケースで元に戻していなければ、この取得は
    // 黙って前のケースの spy に結び付き、それでも全アサーションが通ってしまう。
    const applyDreamOperations = dreamOperations.applyDreamOperations;
    expect(vi.isMockFunction(applyDreamOperations)).toBe(false);
    const apply = vi
      .spyOn(dreamOperations, 'applyDreamOperations')
      .mockImplementationOnce(async (...args) => {
        const result = await applyDreamOperations(...args);
        controller.abort();
        return result;
      });
    try {
      vi.mocked(planUserAutoMemoryDreamByAgent).mockImplementation(async () => {
        await fs.writeFile(
          path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
          JSON.stringify({ version: 1, delete: [], operations: [] }),
        );
        return {
          status: 'completed',
          finalText: 'No changes.',
          filesTouched: [],
        };
      });

      await runManagedUserAutoMemoryDream(
        projectRoot,
        config,
        controller.signal,
      );

      await expect(fs.readFile(indexPath, 'utf-8')).resolves.toBe(
        'SENTINEL-INDEX-DO-NOT-OVERWRITE',
      );
    } finally {
      apply.mockRestore();
    }
  });
});
