/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: dream.ts の runManagedAutoMemoryDream()（自動メモリの定期整理「ドリーム」の実行本体）を検証するテスト。
// ドリームは、エージェント（dreamAgentPlanner.ts）にメモリファイルの統合・更新を任せ、実行前後のファイルシステムの
// スナップショット差分から結果（作成・更新・削除・重複統合の件数）を集計し、操作マニフェストの適用や
// インデックス MEMORY.md の再構築を行う。
// - エージェント部分（planManagedAutoMemoryDreamByAgent）はモック化し、モック内で実ファイルを書き換えることで
//   「エージェントがこう動いた」状況を再現している。LLM は呼ばない。
// - 本番の呼び出し元: packages/core/src/memory/manager.ts（スケジュール実行）と
//   packages/cli/src/acp-integration/acpAgent.ts（手動 /dream）。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { runManagedAutoMemoryDream, snapshotDreamFiles } from './dream.js';
import { ensureAutoMemoryScaffold } from './store.js';
import {
  getAutoMemoryIndexPath,
  getAutoMemoryMetadataPath,
  getAutoMemoryRoot,
} from './paths.js';
import type { AutoMemoryMetadata } from './types.js';
import { DREAM_OPERATIONS_FILENAME } from './dream-operations.js';

// 【補足】エージェント実行部分をモック化する。各テストで mockImplementation によりファイル操作を記述する。
vi.mock('./dreamAgentPlanner.js', () => ({
  planManagedAutoMemoryDreamByAgent: vi.fn(),
}));

// 【補足】vi.mock は巻き上げられるため、この import は既にモック版を指している（vi.mocked() で型付きのモックとして扱う）。
import { planManagedAutoMemoryDreamByAgent } from './dreamAgentPlanner.js';

describe('managed auto-memory dream', () => {
  let tempDir: string;
  let projectRoot: string;
  let mockConfig: Config;

  // 【補足】一時ディレクトリにプロジェクトとメモリの雛形（scaffold）を作り、必要なメソッドだけを持つ Config のスタブを用意する。
  // `as unknown as Config` は部分的なオブジェクトを Config 型として扱うための二段キャスト。
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'auto-memory-dream-'));
    projectRoot = path.join(tempDir, 'project');
    await fs.mkdir(projectRoot, { recursive: true });
    await ensureAutoMemoryScaffold(projectRoot);
    vi.mocked(planManagedAutoMemoryDreamByAgent).mockReset();
    mockConfig = {
      getSessionId: vi.fn().mockReturnValue('session-1'),
      getModel: vi.fn().mockReturnValue('qwen-test'),
      getApprovalMode: vi.fn(),
      getMemoryRecallMode: vi.fn().mockReturnValue('legacy'),
      getStructuredMemoryRecallEnabled: vi.fn().mockReturnValue(true),
    } as unknown as Config;
  });

  afterEach(async () => {
    await fs.rm(tempDir, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 10,
    });
  });

  // 【補足】Config が無いとエージェントを起動できないため、明示的なエラーになる。
  it('throws when config is missing', async () => {
    await expect(runManagedAutoMemoryDream(projectRoot)).rejects.toThrow(
      'Managed auto-memory dream requires config',
    );
  });

  // 【補足】エージェントが既存ファイルを更新（キーワード等のメタデータを補完）し、新規ファイルを 1 つ作った場合、
  // スナップショット差分から作成 1・更新 1・キーワード補完（keywordBackfilled）1 と集計されることを確認する。
  it('reports file changes and keyword backfills from filesystem snapshots', async () => {
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    const userFile = path.join(memoryRoot, 'user', 'prefs.md');
    await fs.mkdir(path.dirname(userFile), { recursive: true });
    await fs.writeFile(
      userFile,
      '---\ntype: user\nname: Preferences\ndescription: Style\n---\n\nBe concise.\n',
    );
    vi.mocked(planManagedAutoMemoryDreamByAgent).mockImplementation(
      async () => {
        await fs.writeFile(
          userFile,
          '---\ntype: user\nname: Preferences\ndescription: Style\ncategory: communication_preference\nkeywords:\n  - concise responses\n  - response style\nusage_scenarios:\n  - Writing responses\n---\n\nBe concise.\n',
        );
        const referenceFile = path.join(memoryRoot, 'reference', 'dash.md');
        await fs.mkdir(path.dirname(referenceFile), { recursive: true });
        await fs.writeFile(
          referenceFile,
          '---\ntype: reference\nname: Dashboard\ndescription: Metrics\ncategory: tool_experience\nkeywords:\n  - metrics dashboard\n  - dashboard reference\nusage_scenarios:\n  - Checking metrics\n---\n\nUse the metrics dashboard.\n',
        );
        return {
          status: 'completed',
          finalText: 'Updated memories.',
          filesTouched: [userFile, referenceFile],
        };
      },
    );

    const result = await runManagedAutoMemoryDream(
      projectRoot,
      new Date('2026-04-02T00:00:00.000Z'),
      mockConfig,
    );

    expect(result.touchedTopics).toEqual(
      expect.arrayContaining(['user', 'reference']),
    );
    expect(result.createdEntries).toBe(1);
    expect(result.updatedEntries).toBe(1);
    expect(result.keywordBackfilled).toBe(1);
    expect(result.dedupedEntries).toBe(0);
    expect(result.systemMessage).toContain(
      'Managed auto-memory dream (agent):',
    );
  });

  // 【補足】エージェントが統合先（canonical）を書き、マニフェストで旧ファイルの削除を宣言した場合、
  // 検証後に旧ファイルが削除され、マニフェストも片付けられることを確認する。
  it('applies a validated dedupe manifest after the canonical file exists', async () => {
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    const topicDir = path.join(memoryRoot, 'project');
    const oldFile = path.join(topicDir, 'old.md');
    const canonicalFile = path.join(topicDir, 'canonical.md');
    await fs.mkdir(topicDir, { recursive: true });
    await fs.writeFile(
      oldFile,
      '---\ntype: project\nname: Old\ndescription: Duplicate\n---\n\nSame fact.\n',
    );
    vi.mocked(planManagedAutoMemoryDreamByAgent).mockImplementation(
      async () => {
        await fs.writeFile(
          canonicalFile,
          '---\ntype: project\nname: Canonical\ndescription: Complete fact\ncategory: project_introduction\nkeywords:\n  - canonical fact\n  - complete context\nusage_scenarios:\n  - Recalling the fact\n---\n\nSame fact with full context.\n',
        );
        await fs.writeFile(
          path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
          JSON.stringify({
            version: 1,
            delete: ['project/old.md'],
            operations: [
              {
                type: 'dedupe',
                sources: ['project/old.md'],
                target: 'project/canonical.md',
              },
            ],
          }),
        );
        return {
          status: 'completed',
          finalText: 'Merged duplicate memories.',
          filesTouched: [oldFile, canonicalFile],
        };
      },
    );

    const result = await runManagedAutoMemoryDream(
      projectRoot,
      new Date('2026-04-02T00:00:00.000Z'),
      mockConfig,
    );

    await expect(fs.stat(oldFile)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(result.createdEntries).toBe(1);
    expect(result.deletedEntries).toBe(1);
    expect(result.dedupedEntries).toBe(1);
    await expect(
      fs.stat(path.join(memoryRoot, DREAM_OPERATIONS_FILENAME)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】前回の実行で残ったマニフェストは、エージェント起動前に削除され適用されない（古い指示で誤削除しないため）。
  // モック内で「エージェント実行時点でマニフェストが存在しない」ことを確認している。
  it('does not apply a manifest left by an earlier run', async () => {
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    const memoryFile = path.join(memoryRoot, 'project', 'keep.md');
    await fs.mkdir(path.dirname(memoryFile), { recursive: true });
    await fs.writeFile(
      memoryFile,
      '---\ntype: project\nname: Keep\ndescription: Keep\ncategory: project_introduction\nkeywords:\n  - keep memory\n  - retained fact\nusage_scenarios:\n  - Recalling the fact\n---\n\nKeep this fact.\n',
    );
    await fs.writeFile(
      path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
      JSON.stringify({
        version: 1,
        delete: ['project/keep.md'],
        operations: [],
      }),
    );
    vi.mocked(planManagedAutoMemoryDreamByAgent).mockImplementation(
      async () => {
        await expect(
          fs.stat(path.join(memoryRoot, DREAM_OPERATIONS_FILENAME)),
        ).rejects.toMatchObject({ code: 'ENOENT' });
        return {
          status: 'completed',
          finalText: 'No changes.',
          filesTouched: [],
        };
      },
    );

    await runManagedAutoMemoryDream(
      projectRoot,
      new Date('2026-04-02T00:00:00.000Z'),
      mockConfig,
    );

    await expect(fs.readFile(memoryFile, 'utf-8')).resolves.toContain(
      'Keep this fact.',
    );
    await expect(
      fs.stat(path.join(memoryRoot, DREAM_OPERATIONS_FILENAME)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】置き換え先が不正なメモリ文書なら、例外で中止し削除元を残す。マニフェストは削除される。
  it('does not delete sources when a replacement memory is invalid', async () => {
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    const source = path.join(memoryRoot, 'project', 'source.md');
    const invalidTarget = path.join(memoryRoot, 'project', 'invalid.md');
    await fs.mkdir(path.dirname(source), { recursive: true });
    await fs.writeFile(
      source,
      '---\ntype: project\nname: Source\ndescription: Source\n---\n\nFact.\n',
    );
    vi.mocked(planManagedAutoMemoryDreamByAgent).mockImplementation(
      async () => {
        await fs.writeFile(invalidTarget, 'not a memory document');
        await fs.writeFile(
          path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
          JSON.stringify({
            version: 1,
            delete: ['project/source.md'],
            operations: [],
          }),
        );
        return {
          status: 'completed',
          filesTouched: [source, invalidTarget],
        };
      },
    );

    await expect(
      runManagedAutoMemoryDream(
        projectRoot,
        new Date('2026-04-02T00:00:00.000Z'),
        mockConfig,
      ),
    ).rejects.toThrow('invalid memory document');
    await expect(fs.readFile(source, 'utf-8')).resolves.toContain('Fact');
    await expect(
      fs.stat(path.join(memoryRoot, DREAM_OPERATIONS_FILENAME)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】ドリームで変更されたメモリは、構造化メタデータ（keywords 等）を満たさないと不正として実行全体を失敗させる。
  it('rejects changed memories without a valid keyword', async () => {
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    const memoryFile = path.join(memoryRoot, 'project', 'decision.md');
    await fs.mkdir(path.dirname(memoryFile), { recursive: true });
    await fs.writeFile(
      memoryFile,
      '---\ntype: project\nname: Decision\ndescription: Initial\n---\n\nInitial fact.\n',
    );
    vi.mocked(planManagedAutoMemoryDreamByAgent).mockImplementation(
      async () => {
        await fs.writeFile(
          memoryFile,
          '---\ntype: project\nname: Decision\ndescription: Updated\n---\n\nUpdated fact.\n',
        );
        return {
          status: 'completed',
          filesTouched: [memoryFile],
        };
      },
    );

    await expect(
      runManagedAutoMemoryDream(
        projectRoot,
        new Date('2026-04-02T00:00:00.000Z'),
        mockConfig,
      ),
    ).rejects.toThrow('invalid memory document');
  });

  // 【補足】keywords はあっても category・usage_scenarios が欠けていれば同様に不正となる。
  it('rejects changed memories missing structured metadata', async () => {
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    const memoryFile = path.join(memoryRoot, 'project', 'decision.md');
    await fs.mkdir(path.dirname(memoryFile), { recursive: true });
    await fs.writeFile(
      memoryFile,
      '---\ntype: project\nname: Decision\ndescription: Initial\n---\n\nInitial fact.\n',
    );
    vi.mocked(planManagedAutoMemoryDreamByAgent).mockImplementation(
      async () => {
        await fs.writeFile(
          memoryFile,
          '---\ntype: project\nname: Decision\ndescription: Updated\nkeywords:\n  - updated decision\n---\n\nUpdated fact.\n',
        );
        return {
          status: 'completed',
          filesTouched: [memoryFile],
        };
      },
    );

    await expect(
      runManagedAutoMemoryDream(
        projectRoot,
        new Date('2026-04-02T00:00:00.000Z'),
        mockConfig,
      ),
    ).rejects.toThrow('invalid memory document');
  });

  // 【補足】エージェントが報告していない（filesWritten に無い）ファイル作成は、並行する別タスクの書き込みとみなし、
  // ドリームの作成件数に計上しない。ファイル自体は変更しない。
  it('does not attribute a concurrent writer change to the dream', async () => {
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    const concurrentFile = path.join(memoryRoot, 'project', 'concurrent.md');
    await fs.mkdir(path.dirname(concurrentFile), { recursive: true });
    // The fixture is fully structured-valid: validation now fails closed on
    // any newly-invalid document in the root (reported or not), so an
    // invalid concurrent write would (correctly) reject the run instead of
    // exercising counters attribution.
    // 日本語
    // このフィクスチャは構造化メモリとして完全に有効にしてある。現在の検証は、ルート内で新たに不正になった文書が
    // （報告の有無にかかわらず）1 つでもあれば失敗側に倒す（fail closed）ため、不正な並行書き込みでは
    // 件数の帰属を検証する前に（正しく）実行全体が拒否されてしまう。
    const concurrentContent = [
      '---',
      'type: project',
      'name: Concurrent',
      'description: written by another task',
      'category: project_introduction',
      'keywords:',
      '  - concurrent write',
      '  - attribution',
      'usage_scenarios:',
      '  - Testing counters',
      '---',
      'body',
      '',
    ].join('\n');
    vi.mocked(planManagedAutoMemoryDreamByAgent).mockImplementation(
      async () => {
        await fs.writeFile(concurrentFile, concurrentContent);
        return {
          status: 'completed',
          filesTouched: [],
          filesWritten: [],
        };
      },
    );

    const result = await runManagedAutoMemoryDream(
      projectRoot,
      new Date('2026-04-02T00:00:00.000Z'),
      mockConfig,
    );

    expect(result.createdEntries).toBe(0);
    await expect(fs.readFile(concurrentFile, 'utf-8')).resolves.toBe(
      concurrentContent,
    );
  });

  it('skips directory-shaped and symlinked entries when snapshotting', async () => {
    // A cloned repo (QWEN_CODE_MEMORY_LOCAL=1 layout) can ship a directory
    // named `*.md` or a symlink pointing outside the memory root; the dream
    // must skip both instead of dying on EISDIR or reading out-of-root bytes.
    // 日本語
    // クローンしたリポジトリ（QWEN_CODE_MEMORY_LOCAL=1 のレイアウト）には、`*.md` という名前のディレクトリや
    // メモリルート外を指すシンボリックリンクが含まれうる。ドリームは EISDIR で落ちたりルート外の内容を
    // 読んだりせず、どちらもスキップしなければならない。
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    const projectDir = path.join(memoryRoot, 'project');
    await fs.mkdir(path.join(projectDir, 'notes.md'), { recursive: true });
    const outsideFile = path.join(tempDir, 'outside.md');
    await fs.writeFile(
      outsideFile,
      '---\ntype: project\nname: Outside\ndescription: private\n---\nsecret\n',
    );
    await fs.symlink(outsideFile, path.join(projectDir, 'link.md'), 'file');
    vi.mocked(planManagedAutoMemoryDreamByAgent).mockResolvedValue({
      status: 'completed',
      filesTouched: [],
      filesWritten: [],
    });

    const result = await runManagedAutoMemoryDream(
      projectRoot,
      new Date('2026-04-02T00:00:00.000Z'),
      mockConfig,
    );

    expect(result.createdEntries).toBe(0);
    expect(result.updatedEntries).toBe(0);
    const snapshot = await snapshotDreamFiles(memoryRoot);
    expect(snapshot.has('project/notes.md')).toBe(false);
    expect(snapshot.has('project/link.md')).toBe(false);
  });

  it('rejects an unreported shell-written invalid document before applying operations', async () => {
    // The sharpest unreported-write variant: the agent writes the operations
    // manifest but writes the replacement document via the shell with broken
    // frontmatter and never reports it. Validation must fire on the
    // filesystem state — before applyDreamOperations unlinks the source —
    // or the only surviving copy is an unparseable document.
    // 日本語
    // 報告されない書き込みの中で最も厳しいケース: エージェントが操作マニフェストは書くが、置き換え文書はシェル経由で
    // 壊れた front matter のまま書き、それを報告しない。検証はファイルシステムの実際の状態に対して、しかも
    // applyDreamOperations が削除元を unlink する前に行わなければならない。さもないと唯一残るのが解析不能な文書になる。
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    const topicDir = path.join(memoryRoot, 'project');
    await fs.mkdir(topicDir, { recursive: true });
    const source = path.join(topicDir, 'source.md');
    await fs.writeFile(
      source,
      '---\ntype: project\nname: Source\ndescription: Source\n---\n\nFact.\n',
    );
    vi.mocked(planManagedAutoMemoryDreamByAgent).mockImplementation(
      async () => {
        await fs.writeFile(
          path.join(topicDir, 'replacement.md'),
          'not a memory document',
        );
        await fs.writeFile(
          path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
          JSON.stringify({
            version: 1,
            delete: ['project/source.md'],
            operations: [],
          }),
        );
        return {
          status: 'completed',
          filesWritten: [],
          filesTouched: [],
        };
      },
    );

    await expect(
      runManagedAutoMemoryDream(
        projectRoot,
        new Date('2026-04-02T00:00:00.000Z'),
        mockConfig,
      ),
    ).rejects.toThrow('invalid memory document');
    await expect(fs.readFile(source, 'utf-8')).resolves.toContain('Fact');
  });

  it('rebuilds the index after an unreported shell-style delete', async () => {
    // The dream agent holds a shell, so a delete it does not report never
    // reaches the agent-attributed counters — but the rebuild gate must
    // still fire or MEMORY.md keeps pointing at a file that no longer
    // exists.
    // 日本語
    // ドリームのエージェントはシェルを使えるため、報告されない削除はエージェントに帰属する件数には反映されない。
    // それでも再構築の判定は発火しなければならない。さもないと MEMORY.md が存在しないファイルを指し続ける。
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    const topicDir = path.join(memoryRoot, 'project');
    await fs.mkdir(topicDir, { recursive: true });
    await fs.writeFile(
      path.join(topicDir, 'a.md'),
      '---\ntype: project\nname: A\ndescription: shell-delete fixture\n---\nbody\n',
    );
    await fs.writeFile(
      getAutoMemoryIndexPath(projectRoot),
      '- [A](project/a.md) — hook\n',
    );
    vi.mocked(planManagedAutoMemoryDreamByAgent).mockImplementation(
      async () => {
        await fs.unlink(path.join(topicDir, 'a.md'));
        return {
          status: 'completed',
          filesWritten: [],
          filesTouched: [],
        };
      },
    );

    const result = await runManagedAutoMemoryDream(
      projectRoot,
      new Date('2026-04-02T00:00:00.000Z'),
      mockConfig,
    );

    // The reported counters stay agent-attributed…
    // 報告される件数はエージェントに帰属するもののまま…
    expect(result.deletedEntries).toBe(0);
    // …but the filesystem signal drives the rebuild.
    // …しかしファイルシステム上の変化が再構築を駆動する。
    expect(result.hasFilesystemChanges).toBe(true);
    const index = await fs.readFile(
      getAutoMemoryIndexPath(projectRoot),
      'utf-8',
    );
    expect(index).not.toContain('a.md');
  });

  it('rebuilds the index when the agent hand-writes MEMORY.md', async () => {
    // MEMORY.md is the snapshots' excluded filename, so a direct write to it
    // is invisible to the snapshot diff — the rebuild trigger comes from the
    // reported write set, and the rebuild atomically regenerates the index
    // from the entry files.
    // 日本語
    // MEMORY.md はスナップショットから除外されるファイル名なので、直接書き込んでもスナップショット差分には現れない。
    // 再構築のきっかけは報告された書き込み集合から得られ、再構築ではエントリファイル群からインデックスをアトミックに再生成する。
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    const topicDir = path.join(memoryRoot, 'project');
    await fs.mkdir(topicDir, { recursive: true });
    await fs.writeFile(
      path.join(topicDir, 'keep.md'),
      '---\ntype: project\nname: Keep\ndescription: index fixture\n---\nbody\n',
    );
    const indexPath = getAutoMemoryIndexPath(projectRoot);
    vi.mocked(planManagedAutoMemoryDreamByAgent).mockImplementation(
      async () => {
        await fs.writeFile(
          indexPath,
          '- [bogus](project/bogus.md) — hallucinated\n',
        );
        return {
          status: 'completed',
          filesWritten: [indexPath],
          filesTouched: [indexPath],
        };
      },
    );

    const result = await runManagedAutoMemoryDream(
      projectRoot,
      new Date('2026-04-02T00:00:00.000Z'),
      mockConfig,
    );

    expect(result.hasFilesystemChanges).toBe(true);
    const index = await fs.readFile(indexPath, 'utf-8');
    expect(index).not.toContain('bogus.md');
  });

  it('rebuilds the index after deleting memories with unparseable frontmatter', async () => {
    // Frontmatter-malformed files are never migration candidates and carry no
    // type, so deleting them produces no touched topic — the rebuild gate must
    // still fire or MEMORY.md keeps pointing at files that no longer exist.
    // 日本語
    // front matter が壊れたファイルは移行候補にならず type も持たないため、削除してもトピックの変更として記録されない。
    // それでも再構築の判定は発火しなければならない。さもないと MEMORY.md が存在しないファイルを指し続ける。
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    const topicDir = path.join(memoryRoot, 'project');
    await fs.mkdir(topicDir, { recursive: true });
    await fs.writeFile(
      path.join(topicDir, 'stale-a.md'),
      '---\ntype: project\nunclosed\n',
    );
    await fs.writeFile(
      path.join(topicDir, 'stale-b.md'),
      '---\ntype: project\nunclosed\n',
    );
    await fs.writeFile(
      getAutoMemoryIndexPath(projectRoot),
      '- [stale a](project/stale-a.md) — hook\n- [stale b](project/stale-b.md) — hook\n',
    );
    vi.mocked(planManagedAutoMemoryDreamByAgent).mockImplementation(
      async () => {
        await fs.writeFile(
          path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
          JSON.stringify({
            version: 1,
            delete: ['project/stale-a.md', 'project/stale-b.md'],
            operations: [],
          }),
        );
        return {
          status: 'completed',
          finalText: 'Deleted stale memories.',
          filesTouched: [],
        };
      },
    );

    const result = await runManagedAutoMemoryDream(
      projectRoot,
      new Date('2026-04-02T00:00:00.000Z'),
      mockConfig,
      undefined,
      { recordMetadata: true },
    );

    expect(result.deletedEntries).toBe(2);
    const index = await fs.readFile(
      getAutoMemoryIndexPath(projectRoot),
      'utf-8',
    );
    expect(index).not.toContain('stale-a');
    expect(index).not.toContain('stale-b');
    const metadata = JSON.parse(
      await fs.readFile(getAutoMemoryMetadataPath(projectRoot), 'utf-8'),
    ) as AutoMemoryMetadata;
    expect(metadata.lastDreamStatus).toBe('updated');
  });

  // 【補足】旧形式メモリのメタデータ移行が未完了の間は、手動ドリームを実行せずメッセージで知らせる（エージェントも起動しない）。
  it('skips manual dream while metadata migration is pending', async () => {
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    const memoryFile = path.join(memoryRoot, 'project', 'legacy.md');
    await fs.mkdir(path.dirname(memoryFile), { recursive: true });
    const legacy = '---\ntype: project\n---\nLegacy fact.\n';
    await fs.writeFile(memoryFile, legacy);

    await expect(
      runManagedAutoMemoryDream(
        projectRoot,
        new Date('2026-04-02T00:00:00.000Z'),
        mockConfig,
        undefined,
        { trigger: 'manual', recordMetadata: true },
      ),
    ).resolves.toMatchObject({
      touchedTopics: [],
      dedupedEntries: 0,
      systemMessage: expect.stringContaining('migration is pending'),
    });
    expect(planManagedAutoMemoryDreamByAgent).not.toHaveBeenCalled();
    await expect(fs.readFile(memoryFile, 'utf-8')).resolves.toBe(legacy);
  });

  it('runs a manual dream in structured recall mode despite a legacy candidate', async () => {
    // In structured mode the migration the skip message points at can never
    // be scheduled and the mode cannot be left in-process, so gating the
    // manual dream on candidates there is a dead end — the dream itself is
    // the only in-product repair for an invalid document.
    // 日本語
    // 構造化モードでは、スキップメッセージが案内する移行は決してスケジュールされず、プロセス内でモードを抜けることもできない。
    // そのため候補の有無で手動ドリームを止めると行き止まりになる。不正な文書を製品内で修復する手段はドリームだけである。
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    const memoryFile = path.join(memoryRoot, 'project', 'invalid.md');
    await fs.mkdir(path.dirname(memoryFile), { recursive: true });
    await fs.writeFile(memoryFile, 'not a memory document');
    vi.mocked(mockConfig.getMemoryRecallMode).mockReturnValue('structured');
    vi.mocked(planManagedAutoMemoryDreamByAgent).mockResolvedValue({
      status: 'completed',
      filesTouched: [],
      filesWritten: [],
    });

    const result = await runManagedAutoMemoryDream(
      projectRoot,
      new Date('2026-04-02T00:00:00.000Z'),
      mockConfig,
      undefined,
      { trigger: 'manual', recordMetadata: true },
    );

    expect(planManagedAutoMemoryDreamByAgent).toHaveBeenCalled();
    expect(result.systemMessage).not.toContain('migration is pending');
  });

  it('runs a manual dream when the metadata migration has stalled', async () => {
    // A stalled migration never drains its candidates, so a manual gate that
    // ignores the stall refuses /dream for the life of the process while
    // pointing the user at a migration that already gave up — the dead end the
    // gate's own comment says it exists to avoid. The scheduled gates in
    // MemoryManager carry this exemption; the manual one has to match.
    // 日本語
    // 停止（stalled）した移行は候補を消化しないため、停止を無視する手動の判定だと、既に諦めた移行をユーザーに案内しながら
    // プロセスが続く限り /dream を拒否し続けることになる。これは判定自身のコメントが避けると書いている行き止まりそのものである。
    // MemoryManager のスケジュール側の判定はこの例外を持っており、手動側もそれに合わせる必要がある。
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    const memoryFile = path.join(memoryRoot, 'project', 'legacy.md');
    await fs.mkdir(path.dirname(memoryFile), { recursive: true });
    await fs.writeFile(memoryFile, '---\ntype: project\n---\nLegacy fact.\n');
    vi.mocked(planManagedAutoMemoryDreamByAgent).mockResolvedValue({
      status: 'completed',
      filesTouched: [],
      filesWritten: [],
    });

    const result = await runManagedAutoMemoryDream(
      projectRoot,
      new Date('2026-04-02T00:00:00.000Z'),
      mockConfig,
      undefined,
      { trigger: 'manual', recordMetadata: true, migrationStalled: true },
    );

    expect(planManagedAutoMemoryDreamByAgent).toHaveBeenCalled();
    expect(result.systemMessage).not.toContain('migration is pending');
  });

  it('records the manual-run session in dream metadata when sessionId is passed', async () => {
    // The manual /dream path passes the session so the scheduler's
    // same-session dedupe suppresses a redundant auto-dream right after.
    // 日本語
    // 手動の /dream はセッション ID を渡すので、スケジューラの同一セッション重複抑止によって、直後の不要な自動ドリームが抑制される。
    const metadataPath = getAutoMemoryMetadataPath(projectRoot);
    const seeded = JSON.parse(
      await fs.readFile(metadataPath, 'utf-8'),
    ) as AutoMemoryMetadata;
    seeded.recentSessionIdsSinceDream = ['sess-old'];
    await fs.writeFile(metadataPath, JSON.stringify(seeded, null, 2), 'utf-8');
    vi.mocked(planManagedAutoMemoryDreamByAgent).mockResolvedValue({
      status: 'completed',
      filesTouched: [],
      filesWritten: [],
    });

    await runManagedAutoMemoryDream(
      projectRoot,
      new Date('2026-04-02T00:00:00.000Z'),
      mockConfig,
      undefined,
      { trigger: 'manual', recordMetadata: true, sessionId: 'sess-manual' },
    );

    const metadata = JSON.parse(
      await fs.readFile(metadataPath, 'utf-8'),
    ) as AutoMemoryMetadata;
    expect(metadata.lastDreamSessionId).toBe('sess-manual');
    expect(metadata.recentSessionIdsSinceDream).toEqual([]);
  });

  // 【補足】エージェント（プランナー）の失敗は握りつぶさず、そのまま呼び出し元へ伝播する。
  it('propagates planner failures', async () => {
    vi.mocked(planManagedAutoMemoryDreamByAgent).mockRejectedValue(
      new Error('agent failed'),
    );

    await expect(
      runManagedAutoMemoryDream(
        projectRoot,
        new Date('2026-04-02T00:00:00.000Z'),
        mockConfig,
      ),
    ).rejects.toThrow('agent failed');
  });
});
