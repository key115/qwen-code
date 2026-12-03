/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Unit tests for memory attachment generators.
 *
 * Covers the deduplication logic:
 *
 *   1. First-turn: seedStaticMemoryPaths seeds loadedNestedMemoryPaths from
 *      getLoadedPaths() (tier roots + @import children). getRelevantMemoriesAttachments
 *      must not re-emit any of those.
 *
 *   2. Post-compact: isFirstTurnSeedDone is reset to false, so
 *      seedStaticMemoryPaths re-seeds. loadedNestedMemoryPaths is kept, so
 *      getRelevantMemoriesAttachments does not re-emit previously disclosed paths.
 *
 * 日本語
 * メモリ添付ジェネレーターのユニットテスト。
 *
 * 重複排除（deduplication）のロジックを扱う:
 *
 *   1. 初回ターン: seedStaticMemoryPaths が getLoadedPaths()（各階層のルートファイル + @import された子ファイル）
 *      から loadedNestedMemoryPaths を初期投入する。getRelevantMemoriesAttachments は
 *      それらを再度出力してはならない。
 *
 *   2. 圧縮後: isFirstTurnSeedDone が false に戻されるので、seedStaticMemoryPaths が再投入する。
 *      loadedNestedMemoryPaths は保持されるので、getRelevantMemoriesAttachments は
 *      すでに開示済みのパスを再出力しない。
 *
 * 【補足】このファイルの役割: memory-generators.ts の seedStaticMemoryPaths() と
 * getRelevantMemoriesAttachments() のテスト。どちらも attachments/get-attachments.ts の getAttachments() から
 * 毎ターン呼ばれ、メモリファイルの二重注入防止と、途中編集の検出（readFileState への登録）を担う。
 *
 * 【補足】用語:
 * - メモリ（memory）: AGENTS.md / QWEN.md などの指示ファイル。global（ユーザー全体）・plugin・
 *   project・local の階層（tier）があり、これらはシステムプロンプト側で読み込まれる。
 * - JIT（Just-In-Time）メモリ: エージェントがサブディレクトリのファイルを触ったときに見つかる
 *   サブディレクトリの AGENTS.md 等。relevant_memories 添付として後から差し込まれる。
 * - loadedNestedMemoryPaths: 「すでにモデルに見せたメモリファイル」の集合。二重注入を防ぐ。
 * - readFileState: ファイル内容とタイムスタンプのキャッシュ。getChangedFiles()（file-generators.ts）が
 *   これと実ファイルを比べ、途中で編集されたファイルを edited_text_file 添付として通知する。
 */

import { createToolFileStateCache } from '../../utils/fileStateCache.js';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  seedStaticMemoryPaths,
  getRelevantMemoriesAttachments,
} from './memory-generators.js';
import { getChangedFiles } from './file-generators.js';
import { createFileStateCacheWithSizeLimit } from '../../utils/fileStateCache.js';
import type {
  AttachmentToolUseContext,
  AttachmentExternalContext,
} from '../types.js';
import type { ScopedMemoryIndexFileState } from '../../memory/memory-index.js';
import type { RuleFileState } from '../../utils/memoryDiscovery.js';

// ── fixtures ─────────────────────────────────────────────────────────────
// ── テスト用の部品（fixtures） ───────────────────────────────────────────
//
// 【補足】makeCtx: 添付コンテキストの初期状態。isFirstTurnSeedDone=false は「まだ初回の投入をしていない」。

function makeCtx(): AttachmentToolUseContext {
  return {
    fileReadState: createToolFileStateCache(),
    readFileState: createFileStateCacheWithSizeLimit(10),
    cwd: '/project',
    loadedNestedMemoryPaths: new Set<string>(),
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

// 【補足】メモリ管理（memoryContextManager）スタブの設定項目。
// global/plugin/project/local: 各階層のメモリ本文。loadedPaths: 読み込み済みの全メモリファイルパス（@import 含む）。
// categorized: 階層別のパス一覧（2 回目以降の投入で使われる経路）。
// autoMemoryIndexFileStates: 自動メモリの索引ファイル（MEMORY.md）の状態。ruleFileStates: ルールファイルの状態。
interface MockMgrOptions {
  global?: string;
  plugin?: string;
  project?: string;
  local?: string;
  loadedPaths?: string[];
  categorized?: {
    global?: string[];
    plugin?: string[];
    project?: string[];
    local?: string[];
  };
  autoMemoryIndexFileStates?: ScopedMemoryIndexFileState[];
  ruleFileStates?: RuleFileState[];
}

// 【補足】上の設定から AttachmentExternalContext を作る。分割代入の `= ''` などは未指定時の既定値
// （Java の Optional.orElse に近い）。categorized が未指定なら getCategorizedPaths() は null を返す。
function makeExternalCtx(opts: MockMgrOptions): AttachmentExternalContext {
  const {
    global = '',
    plugin = '',
    project = '',
    local = '',
    loadedPaths = [],
    categorized,
    autoMemoryIndexFileStates = [],
    ruleFileStates = [],
  } = opts;

  return {
    memoryContextManager: {
      getGlobalMemory: () => global,
      getPluginMemory: () => plugin,
      getEnvironmentMemory: () => project,
      getLocalMemory: () => local,
      getLoadedPaths: () => new Set(loadedPaths),
      getCategorizedPaths: () =>
        categorized
          ? {
              global: categorized.global ?? [],
              plugin: categorized.plugin ?? [],
              project: categorized.project ?? [],
              local: categorized.local ?? [],
            }
          : null,
      getAutoMemoryIndexFileStates: () => autoMemoryIndexFileStates,
      getRuleFileStates: () => ruleFileStates,
    },
  };
}

// ── seedStaticMemoryPaths ───────────────────────────────────────────────
// ── seedStaticMemoryPaths（初期投入）のテスト ─────────────────────────
//
// 【補足】seedStaticMemoryPaths() は添付を出さず、「システムプロンプト側ですでに読ませたメモリ」を
// ctx に記録するだけの関数。これにより後続の getRelevantMemoriesAttachments() が同じファイルを二重に注入しない。

describe('seedStaticMemoryPaths()', () => {
  let ctx: AttachmentToolUseContext;

  beforeEach(() => {
    ctx = makeCtx();
  });

  // 【補足】初回は getLoadedPaths() の全パス（@import で取り込まれた /child.md も含む）を記録し、完了フラグを立てること。
  it('seeds @import dedup set on first call and sets isFirstTurnSeedDone', () => {
    const ext = makeExternalCtx({
      global: 'global content',
      project: 'project content\n<!-- Imported from: /child.md -->\nchild',
      loadedPaths: ['/agents.md', '/child.md'],
      categorized: { project: ['/agents.md'] },
    });

    seedStaticMemoryPaths(ctx, ext);

    expect(ctx.isFirstTurnSeedDone).toBe(true);
    // Seed must include @import children (via getLoadedPaths) so
    // 初期投入には @import された子ファイルも（getLoadedPaths() 経由で）含めなければならない。
    // そうしないと getRelevantMemoriesAttachments がそれらを再出力してしまう。
    // getRelevantMemoriesAttachments doesn't re-emit them.
    expect(ctx.loadedNestedMemoryPaths.has('/agents.md')).toBe(true);
    expect(ctx.loadedNestedMemoryPaths.has('/child.md')).toBe(true);
  });

  // 【補足】2 回目以降の呼び出しでは階層別パス（categorized）から再取り込みすること。
  // 何らかの理由で集合が消えても、@import 子ファイル等が二重注入されるのを防ぐ保護になる。
  it('re-absorbs categorized tier paths on subsequent calls (protects @import children)', () => {
    const ext = makeExternalCtx({
      global: 'global',
      project: 'project',
      loadedPaths: ['/agents.md'],
      categorized: { project: ['/agents.md'], global: ['/.qwen/AGENTS.md'] },
    });

    // First call seeds
    // 1 回目の呼び出しで初期投入
    seedStaticMemoryPaths(ctx, ext);
    expect(ctx.isFirstTurnSeedDone).toBe(true);

    // Clear paths to simulate external modification
    // 外部から変更されたことを模すために集合を空にする
    ctx.loadedNestedMemoryPaths.clear();

    // Second call uses categorized paths branch
    // 2 回目の呼び出しでは階層別パス（categorized）の分岐を通る
    seedStaticMemoryPaths(ctx, ext);

    expect(ctx.loadedNestedMemoryPaths.has('/agents.md')).toBe(true);
    expect(ctx.loadedNestedMemoryPaths.has('/.qwen/AGENTS.md')).toBe(true);
  });

  // 【補足】圧縮後に完了フラグが false に戻されたら、もう一度初期投入が行われること。
  it('re-seeds after isFirstTurnSeedDone is reset (post-compact)', () => {
    const ext = makeExternalCtx({
      global: 'global',
      project: 'project',
      loadedPaths: ['/agents.md'],
      categorized: { project: ['/agents.md'] },
    });

    // First call
    // 1 回目の呼び出し
    seedStaticMemoryPaths(ctx, ext);
    expect(ctx.isFirstTurnSeedDone).toBe(true);

    // Simulate post-compact reset
    // 圧縮後のリセットを模す
    ctx.isFirstTurnSeedDone = false;
    ctx.loadedNestedMemoryPaths.clear();

    seedStaticMemoryPaths(ctx, ext);
    expect(ctx.isFirstTurnSeedDone).toBe(true);
    expect(ctx.loadedNestedMemoryPaths.has('/agents.md')).toBe(true);
  });

  // 【補足】メモリ管理が無い環境では何もしない（フラグも立てない）こと。
  it('is a no-op when memoryContextManager is absent', () => {
    seedStaticMemoryPaths(ctx, {});
    expect(ctx.isFirstTurnSeedDone).toBe(false);
    expect(ctx.loadedNestedMemoryPaths.size).toBe(0);
  });

  // 【補足】自動メモリの索引 MEMORY.md を readFileState / fileReadState に登録すること。
  // 登録しておくと、後でモデルやユーザーが MEMORY.md を編集したときに変更検出の対象になる。
  it('seeds auto-memory MEMORY.md files into readFileState', () => {
    const indexPath = '/project/.qwen/memory/MEMORY.md';
    const ext = makeExternalCtx({
      loadedPaths: [],
      autoMemoryIndexFileStates: [
        {
          scope: 'project',
          indexPath,
          content: '- [Prefs](prefs.md) - collaboration preferences\n',
          timestamp: 123,
        },
      ],
    });

    seedStaticMemoryPaths(ctx, ext);

    expect(ctx.readFileState.get(indexPath)).toMatchObject({
      content: '- [Prefs](prefs.md) - collaboration preferences\n',
      timestamp: 123,
      offset: undefined,
      limit: undefined,
    });
    expect(ctx.fileReadState.get(indexPath)).toMatchObject({
      content: '- [Prefs](prefs.md) - collaboration preferences\n',
      timestamp: 123,
    });
  });

  // 【補足】SDK から渡されたメモリファイル（sdkMemoryFileStates）も監視対象になり、
  // 実ファイルを書き換えて mtime（更新時刻）を 2 秒進めると、getChangedFiles() が
  // edited_text_file 添付（差分の抜粋 snippet に新しい内容を含む）を出すことを、実ファイルを使って確認する。
  it('emits SDK memory file changes as edited_text_file attachments', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sdk-memory-delta-'));
    try {
      const memoryPath = path.join(tmpDir, 'MEMORY.md');
      await fs.writeFile(memoryPath, '- editor: Vim\n');
      const initialStats = await fs.stat(memoryPath);
      const ext: AttachmentExternalContext = {
        sdkMemoryFileStates: [
          {
            filePath: memoryPath,
            content: '- editor: Vim\n',
            timestamp: Math.floor(initialStats.mtimeMs),
          },
        ],
      };

      seedStaticMemoryPaths(ctx, ext);
      expect(await getChangedFiles(ctx)).toEqual([]);

      await fs.writeFile(memoryPath, '- editor: VSCode\n');
      const changedAt = new Date(Date.now() + 2_000);
      await fs.utimes(memoryPath, changedAt, changedAt);

      const changed = await getChangedFiles(ctx);
      expect(changed).toHaveLength(1);
      expect(changed[0]).toMatchObject({
        type: 'edited_text_file',
        filename: memoryPath,
      });
      expect(changed[0]?.type === 'edited_text_file' && changed[0].snippet).toContain(
        'VSCode',
      );
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  // 【補足】MEMORY.md がまだ存在しなくても（retainIfMissing: true）監視状態を保持し、
  // 初めて作成されたときに変更として検出されること。存在しないからと監視から外すと作成を見逃す。
  it('keeps missing auto-memory MEMORY.md watch state so first creation is detected', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mem-gen-test-'));
    try {
      const indexPath = path.join(tmpDir, 'MEMORY.md');
      const ext = makeExternalCtx({
        loadedPaths: [],
        autoMemoryIndexFileStates: [
          {
            scope: 'project',
            indexPath,
            content: '',
            timestamp: 0,
            retainIfMissing: true,
          },
        ],
      });

      seedStaticMemoryPaths(ctx, ext);

      expect(await getChangedFiles(ctx)).toEqual([]);
      expect(ctx.readFileState.has(indexPath)).toBe(true);

      await fs.writeFile(
        indexPath,
        '- [Prefs](prefs.md) - collaboration preferences\n',
      );

      const changed = await getChangedFiles(ctx);
      expect(changed).toHaveLength(1);
      expect(changed[0]).toMatchObject({
        type: 'edited_text_file',
        filename: indexPath,
      });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  // 【補足】ルールファイル（.qwen/rules/*.md）は、ディスク上の生のバイト列（frontmatter 付き）と
  // isPartialView: true（モデルに見せた内容はディスクと完全一致ではない）を記録すること。
  it('seeds project rule files into readFileState (raw bytes + isPartialView)', () => {
    const rulePath = '/project/.qwen/rules/style.md';
    const ext = makeExternalCtx({
      loadedPaths: [],
      ruleFileStates: [
        {
          rulePath,
          content: '---\nglobs: ["**/*.ts"]\n---\nUse tabs.\n',
          timestamp: 456,
          isPartialView: true,
        },
      ],
    });

    seedStaticMemoryPaths(ctx, ext);

    expect(ctx.readFileState.get(rulePath)).toMatchObject({
      content: '---\nglobs: ["**/*.ts"]\n---\nUse tabs.\n',
      timestamp: 456,
      isPartialView: true,
      offset: undefined,
      limit: undefined,
    });
    expect(ctx.fileReadState.get(rulePath)).toMatchObject({
      content: '---\nglobs: ["**/*.ts"]\n---\nUse tabs.\n',
      timestamp: 456,
    });
  });

  // 【補足】セッション途中でルールファイルが編集されたら edited_text_file として検出されること。
  it('detects mid-session edits to a rule file as edited_text_file', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rule-gen-test-'));
    try {
      const rulePath = path.join(tmpDir, 'style.md');
      await fs.writeFile(rulePath, 'Use tabs.\n');
      const { mtimeMs } = await fs.stat(rulePath);

      const ext = makeExternalCtx({
        loadedPaths: [],
        ruleFileStates: [
          {
            rulePath,
            content: 'Use tabs.\n',
            timestamp: Math.floor(mtimeMs),
          },
        ],
      });

      seedStaticMemoryPaths(ctx, ext);
      expect(await getChangedFiles(ctx)).toEqual([]);

      // Bump mtime forward so change detection fires deterministically.
      // 変更検出が確実に発火するよう、mtime を先に進める。
      const later = new Date(mtimeMs + 2000);
      await fs.writeFile(rulePath, 'Use spaces.\n');
      await fs.utimes(rulePath, later, later);

      const changed = await getChangedFiles(ctx);
      expect(changed).toHaveLength(1);
      expect(changed[0]).toMatchObject({
        type: 'edited_text_file',
        filename: rulePath,
      });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

// ── getRelevantMemoriesAttachments ─────────────────────────────────────────
// ── getRelevantMemoriesAttachments（JIT メモリの注入）のテスト ─────────────
//
// 【補足】getRelevantMemoriesAttachments() は、メモリ管理が新たに読み込んだパスのうち
// まだ ctx に記録されていないものだけを読み、relevant_memories 添付（memoryType: 'jit'）として返す。
// 各テストは実際の一時ディレクトリにファイルを作って読み込ませる。

describe('getRelevantMemoriesAttachments()', () => {
  let ctx: AttachmentToolUseContext;
  let tmpDir: string;

  beforeEach(async () => {
    ctx = makeCtx();
    ctx.isFirstTurnSeedDone = true;
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mem-gen-test-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  // 【補足】初期投入済みのパスは再出力しないこと（重複排除の基本）。
  it('does NOT emit paths already seeded by first-turn seed (tier + @import)', async () => {
    const tierPath = path.join(tmpDir, 'AGENTS.md');
    const childPath = path.join(tmpDir, 'child.md');
    await fs.writeFile(tierPath, 'tier content');
    await fs.writeFile(childPath, 'child content');

    ctx.loadedNestedMemoryPaths.add(tierPath);
    ctx.loadedNestedMemoryPaths.add(childPath);

    const ext = makeExternalCtx({ loadedPaths: [tierPath, childPath] });

    const result = await getRelevantMemoriesAttachments(ctx, ext);
    expect(result).toEqual([]);
  });

  // 【補足】新しく発見されたサブディレクトリの AGENTS.md を 1 回だけ出し、記録後は出さないこと。
  it('emits new JIT path once, suppresses on subsequent calls', async () => {
    const tierPath = path.join(tmpDir, 'AGENTS.md');
    const jitPath = path.join(tmpDir, 'subdir', 'AGENTS.md');
    await fs.writeFile(tierPath, 'tier content');
    await fs.mkdir(path.dirname(jitPath));
    await fs.writeFile(jitPath, 'subdir memory content');

    // Tier already seeded; JIT discovers a new subdir AGENTS.md.
    // 階層ファイルは初期投入済み。JIT がサブディレクトリの新しい AGENTS.md を発見した状況。
    ctx.loadedNestedMemoryPaths.add(tierPath);

    const ext = makeExternalCtx({ loadedPaths: [tierPath, jitPath] });

    const first = await getRelevantMemoriesAttachments(ctx, ext);
    expect(first).toHaveLength(1);
    expect(first[0]?.type).toBe('relevant_memories');
    expect(first[0]?.files).toHaveLength(1);
    expect(first[0]?.files[0]?.filePath).toBe(jitPath);
    expect(first[0]?.files[0]?.content).toBe('subdir memory content');
    expect(first[0]?.files[0]?.memoryType).toBe('jit');
    expect(ctx.loadedNestedMemoryPaths.has(jitPath)).toBe(true);

    const second = await getRelevantMemoriesAttachments(ctx, ext);
    expect(second).toEqual([]);
  });

  // 【補足】読めないファイル（削除済みなど）は添付しないが、記録はして無限に再試行しないこと。
  it('skips empty-content files (deleted / unreadable)', async () => {
    const vanished = path.join(tmpDir, 'vanished.md');
    // Don't create the file — readFile should throw ENOENT.
// ファイルは作らない — readFile は ENOENT（ファイルが存在しない）を投げるはず。

    const ext = makeExternalCtx({ loadedPaths: [vanished] });

    const result = await getRelevantMemoriesAttachments(ctx, ext);
    expect(result).toEqual([]);
    // Path still added to tracking set so we don't retry endlessly
    // 際限なく再試行しないよう、パスは追跡用の集合には追加される
    expect(ctx.loadedNestedMemoryPaths.has(vanished)).toBe(true);
  });

  // 【補足】JIT で読み込んだルールファイルの手順:
  // 1. 注入内容からは frontmatter（--- で囲まれたメタデータ）を取り除き本文だけ渡す。
  // 2. readFileState にはディスク上の生データと isPartialView: true を記録する（注入内容 ≠ ディスク）。
  // 3. その後ディスク上で編集されたら edited_text_file として検出される。
  it('strips frontmatter from a JIT rule and seeds readFileState for change detection', async () => {
    const rulesDir = path.join(tmpDir, '.qwen', 'rules');
    await fs.mkdir(rulesDir, { recursive: true });
    const rulePath = path.join(rulesDir, 'cond.md');
    const raw = '---\npaths:\n  - src/x/**\n---\n# Rule\nBody v1\n';
    await fs.writeFile(rulePath, raw);

    const ext = makeExternalCtx({ loadedPaths: [rulePath] });

    const first = await getRelevantMemoriesAttachments(ctx, ext);
    expect(first).toHaveLength(1);
    // Injected content has the frontmatter block removed, body preserved.
    // 注入される内容からは frontmatter ブロックが除かれ、本文は保たれる。
    expect(first[0]?.files[0]?.content).toBe('# Rule\nBody v1\n');
    expect(first[0]?.files[0]?.content).not.toContain('paths:');

    // readFileState seeded with RAW disk bytes + isPartialView (injected ≠ disk).
    // readFileState にはディスク上の生のバイト列と isPartialView を記録する（注入内容 ≠ ディスク）。
    expect(ctx.readFileState.get(rulePath)).toMatchObject({
      content: raw,
      isPartialView: true,
      offset: undefined,
      limit: undefined,
    });

    // Mid-session edit is detected as edited_text_file.
    // セッション途中の編集は edited_text_file として検出される。
    const { mtimeMs } = await fs.stat(rulePath);
    const later = new Date(mtimeMs + 2000);
    await fs.writeFile(
      rulePath,
      '---\npaths:\n  - src/x/**\n---\n# Rule\nBody v2\n',
    );
    await fs.utimes(rulePath, later, later);

    const changed = await getChangedFiles(ctx);
    expect(changed).toHaveLength(1);
    expect(changed[0]).toMatchObject({
      type: 'edited_text_file',
      filename: rulePath,
    });
  });

  // 【補足】新しいパスが無い／メモリ管理が無い場合は空配列。
  it('returns [] when no new paths', async () => {
    const ext = makeExternalCtx({ loadedPaths: [] });
    const result = await getRelevantMemoriesAttachments(ctx, ext);
    expect(result).toEqual([]);
  });

  it('returns [] when memoryContextManager is absent', async () => {
    const result = await getRelevantMemoriesAttachments(ctx, {});
    expect(result).toEqual([]);
  });
});

// ── integration: seed + dynamic interplay ───────────────────────────────
// ── 結合テスト: 初期投入と動的注入の組み合わせ ──────────────────────────
//
// 【補足】seedStaticMemoryPaths() と getRelevantMemoriesAttachments() を実際の順序で続けて呼び、
// 初回ターン・圧縮後・圧縮後に新しい JIT が見つかった場合の 3 シナリオで重複が起きないことを確認する。

describe('seed + dynamic memory deduplication', () => {
  // 【補足】初回ターン: 初期投入で全パスが記録され、動的注入は @import 子ファイルも含め何も出さない。
  it('first-turn → seed populates paths, dynamic stays silent on @import children', async () => {
    const ctx = makeCtx();
    const ext = makeExternalCtx({
      global: 'global',
      project: 'project with imported children',
      loadedPaths: ['/agents.md', '/children/AGENTS.md'],
      categorized: { project: ['/agents.md'] },
    });

    seedStaticMemoryPaths(ctx, ext);
    const dynamic = await getRelevantMemoriesAttachments(ctx, ext);

    // All paths seeded → dynamic has nothing new
    // 全パスが初期投入済み → 動的注入には新しいものが無い
    expect(dynamic).toEqual([]);
    // All tier-loaded paths must be marked as seen
    // 階層として読み込まれたパスはすべて既出として記録されていなければならない
    expect(ctx.loadedNestedMemoryPaths.has('/agents.md')).toBe(true);
    expect(ctx.loadedNestedMemoryPaths.has('/children/AGENTS.md')).toBe(true);
  });

  // 【補足】圧縮後: 再投入しても、動的注入は階層/@import のファイルを出さない。
  it('post-compact → seed re-seeds, dynamic stays silent for tier/@import', async () => {
    const ctx = makeCtx();
    const ext = makeExternalCtx({
      global: 'global',
      project: 'project',
      loadedPaths: ['/agents.md', '/children/AGENTS.md'],
      categorized: { project: ['/agents.md'] },
    });

    // First turn: seed.
    // 初回ターン: 初期投入。
    seedStaticMemoryPaths(ctx, ext);
    await getRelevantMemoriesAttachments(ctx, ext);

    // Simulate post-compact: isFirstTurnSeedDone cleared, paths preserved.
    // 圧縮後を模す: isFirstTurnSeedDone はクリアされ、パスは保持される。
    ctx.isFirstTurnSeedDone = false;

    seedStaticMemoryPaths(ctx, ext);
    const dynamic = await getRelevantMemoriesAttachments(ctx, ext);

    expect(dynamic).toEqual([]); // no new paths （新しいパスは無い）
  });

  // 【補足】圧縮後に新しい JIT ファイルが見つかった場合: 動的注入はその新しいファイルだけを出す。
  it('post-compact + new JIT → dynamic emits only the new JIT path', async () => {
    const ctx = makeCtx();
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mem-gen-test-'));
    try {
      const tierPath = path.join(tmpDir, 'AGENTS.md');
      const jitPath = path.join(tmpDir, 'sub', 'AGENTS.md');
      await fs.writeFile(tierPath, 'tier file');
      await fs.mkdir(path.dirname(jitPath));
      await fs.writeFile(jitPath, 'sub content');

      const seedExt = makeExternalCtx({
        global: 'global',
        project: 'project',
        loadedPaths: [tierPath],
        categorized: { project: [tierPath] },
      });
      seedStaticMemoryPaths(ctx, seedExt);
      await getRelevantMemoriesAttachments(ctx, seedExt);

      // Post-compact: isFirstTurnSeedDone cleared, paths preserved.
      // 圧縮後: isFirstTurnSeedDone はクリアされ、パスは保持される。
      ctx.isFirstTurnSeedDone = false;

      // Re-seed uses only tier paths (JIT not yet discovered at seed time).
      // 再投入は階層パスだけを使う（初期投入の時点では JIT はまだ発見されていない）。
      seedStaticMemoryPaths(ctx, seedExt);

      // Now JIT discovers subdir file mid-turn — mgr.getLoadedPaths() grows.
      // ここで JIT がターン途中にサブディレクトリのファイルを発見する — mgr.getLoadedPaths() が増える。
      const postExt = makeExternalCtx({
        global: 'global',
        project: 'project',
        loadedPaths: [tierPath, jitPath],
        categorized: { project: [tierPath] },
      });

      const dynamic = await getRelevantMemoriesAttachments(ctx, postExt);
      expect(dynamic).toHaveLength(1);
      expect(dynamic[0]?.files[0]?.filePath).toBe(jitPath);
      expect(dynamic[0]?.files[0]?.content).toBe('sub content');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
