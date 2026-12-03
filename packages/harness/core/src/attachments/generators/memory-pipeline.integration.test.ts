/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Integration test for the memory → attachment pipeline.
 *
 * Uses a real MemoryContextManager against a real filesystem to verify:
 *
 *   1. First turn: startup memory is injected via prependUserContext (not
 *      attachments). seedStaticMemoryPaths seeds loadedNestedMemoryPaths.
 *      getRelevantMemoriesAttachments does not re-emit any part of startup memory.
 *
 *   2. @import children inlined into parent tier content do NOT leak into
 *      getRelevantMemoriesAttachments.
 *
 *   3. JIT discovery of an AGENTS.md outside the @import chain emits a
 *      relevant_memories attachment exactly once.
 *
 *   4. Post-compact re-seed: seedStaticMemoryPaths re-runs, but
 *      getRelevantMemoriesAttachments stays silent for already-disclosed paths.
 *
 * These are the scenarios whose breakage (commit 37838384 regression and
 * @import leak) motivated the seed logic in seedStaticMemoryPaths.
 * Keep this test on the critical path.
 *
 * 日本語
 * メモリ → 添付パイプラインの結合テスト（integration test）。
 *
 * 本物の MemoryContextManager を本物のファイルシステムに対して動かし、次を検証する:
 *
 *   1. 初回ターン: 起動時メモリは（添付ではなく）prependUserContext 経由で注入される。
 *      seedStaticMemoryPaths は loadedNestedMemoryPaths を初期投入する。
 *      getRelevantMemoriesAttachments は起動時メモリのどの部分も再出力しない。
 *
 *   2. 親階層の内容にインライン展開された @import の子ファイルが、
 *      getRelevantMemoriesAttachments に漏れ出さない。
 *
 *   3. @import の連鎖の外にある AGENTS.md を JIT で発見したら、
 *      relevant_memories 添付をちょうど 1 回だけ出す。
 *
 *   4. 圧縮後の再投入: seedStaticMemoryPaths は再実行されるが、
 *      getRelevantMemoriesAttachments は開示済みのパスについては何も出さない。
 *
 * これらは、壊れたこと（コミット 37838384 の退行と @import の漏れ）がきっかけで
 * seedStaticMemoryPaths の初期投入ロジックが作られたシナリオである。
 * このテストは重要経路（critical path）として維持すること。
 *
 * 【補足】このファイルの役割: memory-generators.test.ts がスタブで単体の挙動を見るのに対し、
 * こちらは一時ディレクトリに実際の AGENTS.md / ルールファイルを作り、
 * context/memoryContextManager.ts（メモリの探索・読み込み）→ memory-generators.ts（添付化）→
 * compression-v2/apply-post-compact.ts（圧縮後処理）までを通しで動かして、重複注入や漏れが無いかを確かめる。
 * git worktree 利用時に「元のプロジェクト側の指示」を読むことも検証している。
 */

import { createToolFileStateCache } from '../../utils/fileStateCache.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

// Mock only the global-memory lookup so the test does not touch the user's
// real ~/.qwen/AGENTS.md. Everything else (project discovery, @import,
// JIT traversal) runs for real against the temp filesystem.
// グローバルメモリの探索だけをモックし、テストがユーザーの実際の ~/.qwen/AGENTS.md に触れないようにする。
// それ以外（プロジェクトの探索、@import、JIT の走査）は一時ファイルシステムに対して本物が動く。
vi.mock('../../utils/memoryDiscovery.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../utils/memoryDiscovery.js')>();
  return {
    ...actual,
    getGlobalMemoryPaths: vi.fn().mockResolvedValue([]),
  };
});

import { MemoryContextManager } from '../../context/memoryContextManager.js';
import { applyPostCompact } from '../../compression-v2/apply-post-compact.js';
import { normalizeMessagesForAPI } from '../../protocol/provider/request-converter.js';
import { createUserMessage } from '../../protocol/transcript/conversions.js';
import {
  buildStartupMemoryPrefix,
  createStartupMemoryContext,
} from '../../prompts/context-injection.js';
import { getChangedFiles } from './file-generators.js';
import {
  seedStaticMemoryPaths,
  getRelevantMemoriesAttachments,
} from './memory-generators.js';
import { createFileStateCacheWithSizeLimit } from '../../utils/fileStateCache.js';
import type { Config } from '../../config/config.js';
import { CONFIG_DIR } from '../../utils/paths.js';
import type {
  AttachmentToolUseContext,
  AttachmentExternalContext,
} from '../types.js';

// 【補足】添付コンテキストの初期状態（まだ初回の投入をしていない）。
function makeCtx(): AttachmentToolUseContext {
  return {
    fileReadState: createToolFileStateCache(),
    readFileState: createFileStateCacheWithSizeLimit(10),
    cwd: '/',
    loadedNestedMemoryPaths: new Set(),
    sentSkillNames: new Map(),
    pendingHookOutputs: [],
    pendingHookAttachments: [],
    postCompactCandidates: null,
    announcedMcpInstructionServers: new Set(),
    announcedLazyMcpTools: new Set(),
    announcedAgentTypes: new Set(),
    seenSessionStartHookOutputs: new Set(),
    isFirstTurnSeedDone: false,
  };
}

// 【補足】MemoryContextManager が参照する Config のメソッドだけを vi.fn() で用意したスタブ。
// '.git' をメモリ探索の境界（プロジェクトルートの目印）とし、AGENTS.md / AGENTS.local.md を指示ファイル名とする。
// フォルダーは信頼済み（isTrustedFolder: true）扱い。未信頼だとプロジェクトのメモリを読まないため。
function makeConfig(workingDir: string): Config {
  return {
    getSessionId: vi.fn().mockReturnValue('memory-pipeline-test'),
    getWorkingDir: vi.fn().mockReturnValue(workingDir),
    getTargetDir: vi.fn().mockReturnValue(workingDir),
    getWorktreeSettings: vi.fn().mockReturnValue(undefined),
    getImportFormat: vi.fn().mockReturnValue('tree'),
    getWorkspaceContext: vi.fn().mockReturnValue({
      getDirectories: vi.fn().mockReturnValue([workingDir]),
    }),
    getMcpClientManager: vi.fn().mockReturnValue({
      getMcpInstructions: vi.fn().mockReturnValue(''),
    }),
    isTrustedFolder: vi.fn().mockReturnValue(true),
    getMemoryBoundaryMarkers: vi.fn().mockReturnValue(['.git']),
    getAllContextFileNames: vi.fn().mockReturnValue(['AGENTS.md']),
    getAllLocalContextFileNames: vi.fn().mockReturnValue(['AGENTS.local.md']),
    getAgentsMdExcludes: vi.fn().mockReturnValue([]),
    getAllowedAgentSources: vi.fn().mockReturnValue(undefined),
    getHookSystem: vi.fn().mockReturnValue(undefined),
    storage: {
      getProjectMemoryDir: vi
        .fn()
        .mockReturnValue(path.join(workingDir, '.memory')),
    },
  } as unknown as Config;
}

// 【補足】各テストの前に、一時ディレクトリに「.git（ルートの目印）」「@children/AGENTS.md を取り込む
// ルートの AGENTS.md」「children/AGENTS.md」を作り、本物の MemoryContextManager で読み込む（refresh）。
// ext はそのマネージャーへ委譲する外部コンテキストで、ジェネレーターに渡される。
describe('memory → attachment pipeline (integration)', () => {
  let tmpDir: string;
  let config: Config;
  let mgr: MemoryContextManager;
  let ext: AttachmentExternalContext;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mem-pipeline-'));
    // Mark as project root for getEnvironmentMemoryPaths traversal.
    // getEnvironmentMemoryPaths の走査でプロジェクトルートとして扱われるよう目印を付ける。
    await fs.mkdir(path.join(tmpDir, '.git'));

    // Root AGENTS.md imports children/AGENTS.md
    // ルートの AGENTS.md は children/AGENTS.md を取り込む（@import）
    await fs.writeFile(
      path.join(tmpDir, 'AGENTS.md'),
      'root instruction\n@children/AGENTS.md',
    );
    await fs.mkdir(path.join(tmpDir, 'children'));
    await fs.writeFile(
      path.join(tmpDir, 'children', 'AGENTS.md'),
      'children instruction',
    );

    config = makeConfig(tmpDir);
    mgr = new MemoryContextManager(config);
    await mgr.refresh();

    ext = {
      memoryContextManager: {
        getGlobalMemory: () => mgr.getGlobalMemory(),
        getPluginMemory: () => mgr.getPluginMemory(),
        getEnvironmentMemory: () => mgr.getEnvironmentMemory(),
        getLocalMemory: () => mgr.getLocalMemory(),
        getLoadedPaths: () => mgr.getLoadedPaths(),
        getCategorizedPaths: () => mgr.getCategorizedPaths(),
      },
    };
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  // 【補足】前提確認: refresh でルートと @import 先の 2 つの AGENTS.md が読み込まれ、両方の内容がメモリ本文に入ること。
  it('refresh discovers root AGENTS.md and its @import child', () => {
    // normalizePath lowercases on darwin, so basename is case-insensitive.
    // darwin（macOS）では normalizePath が小文字化するので、ファイル名の比較は大文字小文字を区別しない。
    const loadedBases = Array.from(mgr.getLoadedPaths()).map((p) =>
      path.basename(p).toLowerCase(),
    );
    // Both root and children should be in loadedPaths (children via resolvedImportPaths)
    // ルートと children の両方が loadedPaths に入っているはず（children は resolvedImportPaths 経由）
    expect(loadedBases.filter((n) => n === 'agents.md').length).toBe(2);
    expect(mgr.getEnvironmentMemory()).toContain('root instruction');
    expect(mgr.getEnvironmentMemory()).toContain('children instruction');
  });

  // 【補足】git worktree のテスト用構成を作るヘルパー:
  // - originalCwd（元のプロジェクト）・worktreeCwd（worktree 側）・extraRoot（追加ワークスペース）の 3 か所に、
  //   それぞれ AGENTS.md・常時適用ルール always.md・モデル判断で使うルール review.md を作る。
  // - enterWorktree() を呼ぶと、作業ディレクトリと worktree 設定を worktree 側へ切り替えたことにする。
  // どの場所の指示が読まれたかを label（original / worktree / additional）で判別できるようにしている。
  async function createWorktreeMemoryFixture() {
    const originalCwd = path.join(tmpDir, 'apps', 'desktop');
    const worktreePath = path.join(tmpDir, 'checkout');
    const worktreeCwd = path.join(worktreePath, 'apps', 'desktop');
    const extraRoot = path.join(tmpDir, 'checkout-extra');
    for (const [directory, label] of [
      [originalCwd, 'original'],
      [worktreeCwd, 'worktree'],
      [extraRoot, 'additional'],
    ]) {
      await fs.mkdir(path.join(directory, CONFIG_DIR, 'rules'), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(directory, 'AGENTS.md'),
        `${label} instructions`,
      );
      await fs.writeFile(
        path.join(directory, CONFIG_DIR, 'rules', 'always.md'),
        `${label} always rule`,
      );
      await fs.writeFile(
        path.join(directory, CONFIG_DIR, 'rules', 'review.md'),
        `---\ntrigger: model_decision\ndescription: ${label} review rule\n---\nReview instructions`,
      );
    }
    await fs.mkdir(path.join(worktreePath, '.git'));
    await fs.mkdir(path.join(extraRoot, '.git'));
    const config = makeConfig(originalCwd);
    vi.mocked(config.getAllowedAgentSources).mockReturnValue(['project']);
    vi.mocked(config.getWorkspaceContext().getDirectories).mockReturnValue([
      originalCwd,
      extraRoot,
    ]);
    const memory = new MemoryContextManager(config);
    return {
      memory,
      originalCwd,
      worktreeCwd,
      extraRoot,
      enterWorktree: () => {
        vi.mocked(config.getWorkingDir).mockReturnValue(worktreeCwd);
        vi.mocked(config.getWorktreeSettings).mockReturnValue({
          name: 'checkout',
          path: worktreePath,
          worktreeCwd,
          originalCwd,
          baseSha: '',
          lifecycle: 'attached',
        });
        vi.mocked(config.getWorkspaceContext().getDirectories).mockReturnValue([
          worktreeCwd,
          extraRoot,
        ]);
      },
    };
  }

  // 【補足】worktree に入った後に（圧縮時の）refresh をしても、プロジェクト指示とルールの索引は
  // 元のプロジェクト（originalCwd）のものを使い続け、worktree 側の指示は読まないこと。
  // 追加ワークスペースは AGENTS.md だけ常に含め、そのルールは該当ディレクトリのファイルに触れたとき
  // （discoverContext）に初めて読み込まれることも確認する。
  it('keeps refreshed project instructions and rule indexes in originalCwd while preserving additional workspaces', async () => {
    const { memory, extraRoot, enterWorktree } = await createWorktreeMemoryFixture();
    await memory.refresh();
    expect(memory.getEnvironmentMemory()).toContain('original instructions');
    expect(memory.getEnvironmentMemory()).toContain('original always rule');
    expect(memory.getEnvironmentMemory()).toContain('additional instructions');
    expect(memory.getEnvironmentMemory()).not.toContain('additional always rule');

    enterWorktree();
    await memory.refresh('compact');

    expect(memory.getEnvironmentMemory()).toContain('original instructions');
    expect(memory.getEnvironmentMemory()).toContain('additional instructions');
    expect(memory.getEnvironmentMemory()).not.toContain('worktree instructions');
    expect(memory.getEnvironmentMemory()).toContain('original always rule');
    expect(memory.getEnvironmentMemory()).not.toContain('additional always rule');
    expect(memory.getUserContext()['modelDecisionRules']).toContain(
      'original review rule',
    );
    expect(memory.getUserContext()['modelDecisionRules']).not.toContain(
      'additional review rule',
    );
    expect(memory.getUserContext()['modelDecisionRules']).not.toContain(
      'worktree review rule',
    );

    const discovered = await memory.discoverContext(
      path.join(extraRoot, 'index.ts'),
      [extraRoot],
    );
    expect(discovered).toContain('additional always rule');
  });

  // 【補足】worktree 内のファイルに触れたとき、サブディレクトリの指示（src/AGENTS.md）は
  // worktree 側ではなく元のプロジェクト側のものを読み込むこと。
  it('loads nested instructions from the original project for a worktree file access', async () => {
    const { memory, originalCwd, worktreeCwd, enterWorktree } =
      await createWorktreeMemoryFixture();
    for (const [directory, label] of [
      [originalCwd, 'original'],
      [worktreeCwd, 'worktree'],
    ]) {
      await fs.mkdir(path.join(directory, 'src'));
      await fs.writeFile(
        path.join(directory, 'src', 'AGENTS.md'),
        `${label} nested instructions`,
      );
    }
    enterWorktree();
    await memory.refresh();

    const context = await memory.discoverContext(
      path.join(worktreeCwd, 'src', 'new-file.ts'),
      [worktreeCwd],
    );
    expect(context).toContain('original nested instructions');
    expect(context).not.toContain('worktree nested instructions');
  });

  // 【補足】初回ターン: 初期投入でルートと @import 子ファイルが記録され、動的注入は何も出さないこと。
  it('first turn: seed populates paths, dynamic stays silent on @import child', async () => {
    const ctx = makeCtx();

    seedStaticMemoryPaths(ctx, ext);
    const dynamic = await getRelevantMemoriesAttachments(ctx, ext);

    // Startup memory is now injected via prependUserContext, not attachments.
    // seedStaticMemoryPaths only seeds the dedup set.
    // 起動時メモリは今は添付ではなく prependUserContext 経由で注入される。
    // seedStaticMemoryPaths は重複排除用の集合を初期投入するだけ。
    expect(ctx.isFirstTurnSeedDone).toBe(true);
    // @import child already inlined → dynamic stays silent.
    // @import の子ファイルはすでにインライン展開済み → 動的注入は何も出さない。
    expect(dynamic).toEqual([]);
    // All tier-loaded paths (root + @import child) must be marked as seen.
    // 階層として読み込まれたパス（ルート + @import の子）はすべて既出として記録されていなければならない。
    for (const p of mgr.getLoadedPaths()) {
      expect(ctx.loadedNestedMemoryPaths.has(p)).toBe(true);
    }
  });

  it('JIT discovery of a path outside @import chain emits relevant_memories once', async () => {
    // 【補足】@import の連鎖の外にある AGENTS.md は、そのディレクトリのファイルに触れたとき（JIT）に 1 回だけ注入されること。
    // Add an out-of-import AGENTS.md + trigger file in a sibling dir.
    // 兄弟ディレクトリに、@import 外の AGENTS.md と、探索のきっかけになるファイルを追加する。
    const otherDir = path.join(tmpDir, 'other');
    await fs.mkdir(otherDir);
    await fs.writeFile(path.join(otherDir, 'AGENTS.md'), 'other instruction');
    const triggerFile = path.join(otherDir, 'code.ts');
    await fs.writeFile(triggerFile, '// trigger');

    const ctx = makeCtx();

    // First turn: seed suppresses everything.
    // 初回ターン: 初期投入によってすべて抑制される。
    seedStaticMemoryPaths(ctx, ext);
    await getRelevantMemoriesAttachments(ctx, ext);

    // Simulate tool access → JIT traversal.
    // ツールによるファイルアクセス → JIT 走査、を模す。
    await mgr.discoverContext(triggerFile, [tmpDir]);

    const dynamic = await getRelevantMemoriesAttachments(ctx, ext);
    expect(dynamic).toHaveLength(1);
    expect(dynamic[0].type).toBe('relevant_memories');
    const emitted = dynamic[0].files;
    expect(emitted).toHaveLength(1);
    expect(emitted[0].filePath.toLowerCase()).toBe(
      path.join(otherDir, 'AGENTS.md').toLowerCase(),
    );
    expect(emitted[0].content).toContain('other instruction');
    expect(emitted[0].memoryType).toBe('jit');

    // Same state again → no re-emit.
    // 同じ状態でもう一度 → 再出力しない。
    const second = await getRelevantMemoriesAttachments(ctx, ext);
    expect(second).toEqual([]);
  });

  // 【補足】@import の連鎖の中にある AGENTS.md を JIT で再発見しても、すでにインライン済みなので出さないこと。
  it('JIT discovery within @import chain does NOT emit (already inlined)', async () => {
    const ctx = makeCtx();
    seedStaticMemoryPaths(ctx, ext);
    await getRelevantMemoriesAttachments(ctx, ext);

    // Access a file under children/ — children/AGENTS.md is already part of
    // the root @import chain, so JIT should find it but identity-dedup inside
    // loadJitSubdirectoryMemory skips it.
    // children/ 配下のファイルにアクセスする — children/AGENTS.md はすでにルートの @import 連鎖の一部なので、
    // JIT はそれを見つけるが、loadJitSubdirectoryMemory 内の同一性による重複排除でスキップされる。
    const triggerFile = path.join(tmpDir, 'children', 'test.js');
    await fs.writeFile(triggerFile, '// trigger');
    await mgr.discoverContext(triggerFile, [tmpDir]);

    const dynamic = await getRelevantMemoriesAttachments(ctx, ext);
    expect(dynamic).toEqual([]);
  });

  // 【補足】圧縮後の流れを通しで確認する:
  // 1. 起動時メモリのプレフィックス（会話先頭に置く指示）を記録してから、AGENTS.md を書き換える。
  // 2. refresh('compact') と applyPostCompact()（圧縮後処理）を実行すると、プレフィックスが新しい内容に更新される。
  // 3. 再投入後も動的注入は何も出さず（@import を繰り返さない）、変更検出も空（新しい内容が基準になっている）。
  // 4. その後さらにファイルを編集すると、getChangedFiles() がその変更を検出する。
  it('post-compact: refreshes the prefix and reseeds changes without repeating imports', async () => {
    const ctx = makeCtx();
    ctx.cwd = tmpDir;
    Object.assign(config, { getMemoryContextManager: () => mgr });
    const prefix = () =>
      normalizeMessagesForAPI(
        buildStartupMemoryPrefix(createStartupMemoryContext(config)),
      );
    const before = prefix();
    seedStaticMemoryPaths(ctx, ext);
    await getRelevantMemoriesAttachments(ctx, ext);

    const agents = path.join(tmpDir, 'AGENTS.md');
    await fs.writeFile(agents, 'Updated instructions\n@children/AGENTS.md');
    await mgr.refresh('compact');
    await applyPostCompact(
      [],
      [createUserMessage('Summary', { isCompactSummary: true })],
      {
        config,
        attachmentCtx: ctx,
        replaceMessages: () => {},
        pushAttachments: () => {},
        transcriptParentUuid: () => null,
        setTranscriptParentUuid: () => {},
      },
    );

    expect(prefix()).not.toEqual(before);
    expect(JSON.stringify(prefix())).toContain('Updated instructions');
    seedStaticMemoryPaths(ctx, ext);
    expect(await getRelevantMemoriesAttachments(ctx, ext)).toEqual([]);
    expect(await getChangedFiles(ctx)).toEqual([]);
    await fs.writeFile(agents, 'Later edit');
    expect(JSON.stringify(await getChangedFiles(ctx))).toContain('Later edit');
  });

});
