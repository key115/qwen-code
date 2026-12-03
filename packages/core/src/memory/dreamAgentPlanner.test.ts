/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: dreamAgentPlanner.ts を検証するテスト。このモジュールはドリーム（自動メモリ整理）用の
// フォークエージェント（runForkedAgent: 親セッションから派生する補助エージェント）を、専用のシステムプロンプト・
// タスクプロンプト・ツール一覧・権限設定で起動し、その結果を dream.ts の runManagedAutoMemoryDream() に返す。
// - runForkedAgent をモックし、渡された引数（プロンプト内容・ターン上限・タイムアウト・ツール・権限）を検査する。
// - 検証の柱: プロンプトに必要な指示が含まれること、プロンプト内のマニフェスト例が実際に適用可能であること、
//   権限（読み取りは広く、書き込みはプロジェクトメモリのみ・pinned は禁止）、失敗・キャンセル時の例外文言。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import type { PermissionManager } from '../permissions/permission-manager.js';
import { ToolNames } from '../tools/tool-names.js';
import { Storage } from '../config/storage.js';
import type { ForkedAgentResult } from '../agents/forkedAgent.js';
import { runForkedAgent } from '../agents/forkedAgent.js';
import { escapeShellArg, getShellConfiguration } from '../utils/shell-utils.js';
import {
  AUTO_MEMORY_PINNED_DIRNAME,
  getAutoMemoryRoot,
  getUserAutoMemoryRoot,
  clearAutoMemoryRootCache,
} from './paths.js';
import {
  buildConsolidationTaskPrompt,
  getTranscriptDir,
  planManagedAutoMemoryDreamByAgent,
} from './dreamAgentPlanner.js';
import { applyDreamOperations } from './dream-operations.js';
import { ensureAutoMemoryScaffold } from './store.js';
import { AUTO_MEMORY_TREE_CATEGORIES } from './types.js';

// 【補足】実際の LLM エージェントを起動しないよう、フォークエージェント実行関数をモックに置き換える。
vi.mock('../agents/forkedAgent.js', () => ({
  runForkedAgent: vi.fn(),
}));

describe('dreamAgentPlanner', () => {
  const originalMemoryBase = process.env['QWEN_CODE_MEMORY_BASE_DIR'];
  let tempDir: string;
  let projectRoot: string;
  let config: Config;

  // 【補足】QWEN_CODE_MEMORY_BASE_DIR でメモリの保存先を一時ディレクトリに向け、ルートのキャッシュをクリアしてから雛形を作る。
  // Config はプランナーが参照するメソッドだけを持つスタブ（getAutoMemoryPrompt はセッション用のルーティング指示を返す）。
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'auto-memory-dream-agent-'),
    );
    projectRoot = path.join(tempDir, 'project');
    await fs.mkdir(projectRoot, { recursive: true });
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = path.join(tempDir, 'memory');
    clearAutoMemoryRootCache();
    await ensureAutoMemoryScaffold(projectRoot);
    config = {
      getSessionId: vi.fn().mockReturnValue('session-1'),
      getModel: vi.fn().mockReturnValue('qwen-test'),
      getApprovalMode: vi.fn(),
      getMemoryAgentTimeoutMinutes: vi.fn().mockReturnValue(undefined),
      getMemoryAgentMaxTurns: vi.fn().mockReturnValue(undefined),
      getAutoMemoryPrompt: vi.fn().mockReturnValue('session routing contract'),
    } as unknown as Config;
    vi.mocked(runForkedAgent).mockReset();
  });

  afterEach(async () => {
    Storage.setRuntimeBaseDir(null);
    if (originalMemoryBase === undefined) {
      delete process.env['QWEN_CODE_MEMORY_BASE_DIR'];
    } else {
      process.env['QWEN_CODE_MEMORY_BASE_DIR'] = originalMemoryBase;
    }
    clearAutoMemoryRootCache();
    await fs.rm(tempDir, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 10,
    });
  });

  // 【補足】エージェントが参照する会話ログ（トランスクリプト）の場所が、ランタイム基準ディレクトリ配下の
  // projects/<プロジェクト>/chats であり、旧来の ~/.qwen/tmp 配下ではないことを確認する。
  it('returns project-scoped session transcript directory', () => {
    const runtimeDir = path.join(tempDir, 'runtime');
    Storage.setRuntimeBaseDir(runtimeDir);

    expect(getTranscriptDir(projectRoot)).toBe(
      path.join(new Storage(projectRoot).getProjectDir(), 'chats'),
    );
    expect(getTranscriptDir(projectRoot)).toContain(
      path.join(runtimeDir, 'projects'),
    );
    expect(getTranscriptDir(projectRoot)).not.toContain(
      `${path.sep}.qwen${path.sep}tmp${path.sep}`,
    );
  });

  // 【補足】プロンプト内の grep 例でディレクトリパスがシェルエスケープされていること。
  // パスに '; touch BAD' のような文字列が含まれていても、エージェントがコマンドをコピーした際にコマンドインジェクションにならない。
  it('shell-quotes the transcript directory in the grep example', () => {
    const transcriptDir = path.join(
      tempDir,
      'runtime dir; touch BAD',
      'projects',
      '-tmp-project',
      'chats',
    );
    const quotedTranscriptDir = escapeShellArg(
      `${transcriptDir}${path.sep}`,
      getShellConfiguration().shell,
    );
    const prompt = buildConsolidationTaskPrompt(
      path.join(tempDir, 'memory'),
      transcriptDir,
    );

    expect(prompt).toContain(
      `grep -rn "<narrow term>" ${quotedTranscriptDir} --include="*.jsonl" | tail -50`,
    );
    expect(prompt).not.toContain(
      `grep -rn "<narrow term>" ${transcriptDir}${path.sep} --include="*.jsonl" | tail -50`,
    );
  });

  // 【補足】統合タスクのプロンプトに、pinned/ をスキップする指示、必須メタデータ項目、キーワードの条件、
  // 全カテゴリ名、インデックスはランタイムが生成する旨が含まれることを確認する。
  it('excludes pinned memories from consolidation', () => {
    const prompt = buildConsolidationTaskPrompt(
      path.join(tempDir, 'memory'),
      path.join(tempDir, 'transcripts'),
    );

    expect(prompt).toContain('`pinned/`');
    expect(prompt).toContain('Skip `pinned/` during Dream');
    expect(prompt).toContain('description`, `category`, `usage_scenarios`');
    expect(prompt).toContain('2-6 discriminative retrieval terms');
    expect(prompt).toContain('at most 64 characters');
    for (const category of AUTO_MEMORY_TREE_CATEGORIES) {
      expect(prompt).toContain(category);
    }
    expect(prompt).toContain(
      'never use a pinned file as a merge target or deletion candidate',
    );
    expect(prompt).toContain('The runtime generates the project index');
  });

  // 【補足】プロンプト内に示した操作マニフェストの例（JSON）を抜き出し、そのまま applyDreamOperations() に適用して
  // 成功することを確認する。プロンプトの例とランタイムの検証ルールがずれる（例どおりに書くと拒否される）のを防ぐ回帰テスト。
  // 手順: 例を正規表現で抽出 → 削除対象と統合・分割先の有効なメモリを書き出す → 適用結果を検証。
  it('gives the Dream agent a manifest example the runtime accepts', async () => {
    const memoryRoot = path.join(tempDir, 'dream-root');
    const prompt = buildConsolidationTaskPrompt(
      memoryRoot,
      path.join(tempDir, 'transcripts'),
      { runtimeManagedOperations: true },
    );
    expect(prompt).toContain('must also appear in `delete`');
    // 【補足】`?.[1]` はオプショナルチェーン。マッチしなければ undefined になり、例外にはならない。
    const example = prompt.match(/`(\{"version":1[^`]*\})`/)?.[1];
    expect(example).toBeDefined();
    const manifest = JSON.parse(example!) as {
      delete: string[];
      operations: Array<
        | { type: 'dedupe'; sources: string[]; target: string }
        | { type: 'split'; source: string; targets: string[] }
      >;
    };
    const writeDoc = async (relativePath: string, name: string) => {
      const filePath = path.join(memoryRoot, relativePath);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const content = [
        '---',
        `name: ${name}`,
        'description: Dream operations fixture',
        'type: project',
        'category: project_introduction',
        'keywords:',
        '  - dream operations',
        '  - manifest example',
        'usage_scenarios:',
        '  - verifying dream manifests',
        '---',
        'Body.',
      ].join('\n');
      await fs.writeFile(filePath, content, 'utf-8');
      return content;
    };
    await fs.mkdir(memoryRoot, { recursive: true });
    await fs.writeFile(
      path.join(memoryRoot, '.dream-operations.json'),
      JSON.stringify(manifest),
      'utf-8',
    );
    const beforeSnapshot = new Map<string, { content: string }>();
    for (const relativePath of manifest.delete) {
      beforeSnapshot.set(relativePath, {
        content: await writeDoc(relativePath, `deleted ${relativePath}`),
      });
    }
    for (const operation of manifest.operations) {
      const targets =
        operation.type === 'dedupe' ? [operation.target] : operation.targets;
      for (const relativePath of targets) {
        await writeDoc(relativePath, `target ${relativePath}`);
      }
    }

    await expect(
      applyDreamOperations(memoryRoot, beforeSnapshot),
    ).resolves.toEqual({
      deletedPaths: manifest.delete,
      dedupedEntries: 1,
      splitEntries: 1,
    });
  });

  // 【補足】フォークエージェントの結果をそのまま返すこと、システムプロンプトに必要な節（メモリの型・スコープ・本文構造・
  // 保存してはいけないもの等）が含まれること、既定のターン上限 8・時間上限 5 分・使用可能ツール一覧を確認する。
  it('returns the forked agent result', async () => {
    const mockResult: ForkedAgentResult = {
      status: 'completed',
      finalText: 'Merged 2 duplicate Vim entries into prefers-vim.md.',
      filesTouched: [
        path.join(projectRoot, '.qwen', 'memory', 'user', 'prefers-vim.md'),
      ],
    };

    vi.mocked(runForkedAgent).mockResolvedValue(mockResult);

    const result = await planManagedAutoMemoryDreamByAgent(config, projectRoot);

    expect(result).toBe(mockResult);
    const prompt = vi.mocked(runForkedAgent).mock.calls[0]?.[0].systemPrompt;
    expect(prompt).toContain('category:');
    expect(prompt).toContain('keywords:');
    expect(prompt).toContain('usage_scenarios:');
    expect(prompt).toContain('1,200 characters');
    expect(prompt).toContain('Do not edit MEMORY.md');
    expect(prompt).toContain('## Types of memory');
    expect(prompt).toContain('<scope>');
    expect(prompt).toContain('<body_structure>');
    expect(prompt).toContain('## What NOT to save in memory');
    expect(runForkedAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        taskPrompt: expect.stringContaining('.dream-operations.json'),
        systemPrompt: expect.stringContaining(
          'discriminative retrieval terms or short phrases',
        ),
        maxTurns: 8,
        maxTimeMinutes: 5,
        tools: [
          'read_file',
          'grep_search',
          'glob',
          'run_shell_command',
          'write_file',
          'edit',
        ],
      }),
    );
  });

  it('does not inherit the session auto-memory routing contract', async () => {
    // The session contract routes body access through search_memory /
    // manage_memory — tools this agent does not have — and forbids the
    // direct file tools it does have.
    // 日本語
    // セッション用の指示は、本文へのアクセスを search_memory / manage_memory（このエージェントが持たないツール）経由に
    // 誘導し、このエージェントが実際に持つファイル直接操作ツールの使用を禁じている。そのため継承してはいけない。
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      filesTouched: [],
      // 【補足】`satisfies` は値が型に適合するかだけを検査し、推論された型自体は変えない TypeScript の演算子。
    } satisfies ForkedAgentResult);

    await planManagedAutoMemoryDreamByAgent(config, projectRoot);

    const params = vi.mocked(runForkedAgent).mock.calls[0]?.[0] as {
      config: Config;
      systemPrompt: string;
    };
    expect(params.config.getAutoMemoryPrompt()).toBe('');
    // The frontmatter format reference travels with the agent's own prompt
    // instead (it used to arrive via the inherited legacy section).
    // 日本語
    // front matter の形式リファレンスは、代わりにエージェント自身のプロンプトに含めて渡す（以前は継承した旧セクション経由で届いていた）。
    expect(params.systemPrompt).toContain('Memory file format reference:');
    expect(params.systemPrompt).toContain('usage_scenarios:');
  });

  // 【補足】設定のタイムアウト（分）がフォークエージェントの maxTimeMinutes に渡されること。
  it('threads the configured memory agent timeout into the forked agent', async () => {
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      filesTouched: [],
    } satisfies ForkedAgentResult);
    vi.mocked(config.getMemoryAgentTimeoutMinutes).mockReturnValueOnce(30);

    await planManagedAutoMemoryDreamByAgent(config, projectRoot);

    expect(runForkedAgent).toHaveBeenCalledWith(
      expect.objectContaining({ maxTimeMinutes: 30 }),
    );
  });

  // 【補足】設定のターン上限が maxTurns に渡されること。
  it('threads the configured memory agent turn limit into the forked agent', async () => {
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      filesTouched: [],
    } satisfies ForkedAgentResult);
    vi.mocked(config.getMemoryAgentMaxTurns).mockReturnValueOnce(25);

    await planManagedAutoMemoryDreamByAgent(config, projectRoot);

    expect(runForkedAgent).toHaveBeenCalledWith(
      expect.objectContaining({ maxTurns: 25 }),
    );
  });

  // 【補足】0 は「ターン上限を無効にする」ことを表す特別な値（sentinel）。`||` だと既定値 8 に置き換わってしまうため、
  // 実装は `??`（null/undefined のときだけ既定値）を使っており、0 がそのまま渡ることを確認する。
  it('preserves the zero turn limit sentinel', async () => {
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      filesTouched: [],
    } satisfies ForkedAgentResult);
    vi.mocked(config.getMemoryAgentMaxTurns).mockReturnValueOnce(0);

    await planManagedAutoMemoryDreamByAgent(config, projectRoot);

    expect(runForkedAgent).toHaveBeenCalledWith(
      expect.objectContaining({ maxTurns: 0 }),
    );
  });

  // 【補足】フォークエージェント用 Config の権限マネージャーを評価し、次を確認する:
  // - トランスクリプトの grep は既定（'default'）で可能。
  // - プロジェクトメモリへの書き込みは 'allow'。
  // - pinned/ の編集やユーザーメモリ（グローバル）への書き込みは 'deny'。
  // - シェルでの pinned ファイル削除も 'deny'（既存の読み取り専用シェルポリシーによる）。
  it('can read transcripts while keeping writes project-memory-only', async () => {
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      filesTouched: [],
    } satisfies ForkedAgentResult);

    await planManagedAutoMemoryDreamByAgent(config, projectRoot);
    const params = vi.mocked(runForkedAgent).mock.calls[0]?.[0] as {
      config: Config;
    };
    const pm = params.config.getPermissionManager?.() as PermissionManager;

    await expect(
      pm.evaluate({
        toolName: ToolNames.GREP,
        filePath: getTranscriptDir(projectRoot),
      }),
    ).resolves.toBe('default');
    await expect(
      pm.evaluate({
        toolName: ToolNames.WRITE_FILE,
        filePath: path.join(getAutoMemoryRoot(projectRoot), 'project.md'),
      }),
    ).resolves.toBe('allow');
    await expect(
      pm.evaluate({
        toolName: ToolNames.EDIT,
        filePath: path.join(
          getAutoMemoryRoot(projectRoot),
          AUTO_MEMORY_PINNED_DIRNAME,
          'architecture.md',
        ),
      }),
    ).resolves.toBe('deny');
    await expect(
      pm.evaluate({
        toolName: ToolNames.WRITE_FILE,
        filePath: path.join(getUserAutoMemoryRoot(), 'user', 'a.md'),
      }),
    ).resolves.toBe('deny');
    // Pinned protection applies to write/edit; shell deletion is blocked by
    // the pre-existing read-only shell policy.
    // 日本語
    // pinned の保護は write/edit に適用される。シェルでの削除は、既存の読み取り専用シェルポリシーによってブロックされる。
    await expect(
      pm.evaluate({
        toolName: ToolNames.SHELL,
        command: `rm ${path.join(
          getAutoMemoryRoot(projectRoot),
          AUTO_MEMORY_PINNED_DIRNAME,
          'architecture.md',
        )}`,
      }),
    ).resolves.toBe('deny');
  });

  // 【補足】エージェントが failed で終わった場合は、終了理由をメッセージにして例外を投げる。
  it('throws when the agent fails', async () => {
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'failed',
      terminateReason: 'Model timed out',
      filesTouched: [],
    } satisfies ForkedAgentResult);

    await expect(
      planManagedAutoMemoryDreamByAgent(config, projectRoot),
    ).rejects.toThrow('Model timed out');
  });

  it('words a turn-cap stop instead of surfacing MAX_TURNS', async () => {
    // The issue's headline reproduction: /dream reaches the user through
    // this throw, and the case above feeds a free-form reason that passes
    // through either way, so only this one fails if the call site stops
    // using the shared wording.
    // 日本語
    // issue の主要な再現ケース: /dream はこの throw を通じてユーザーに届く。上のケースは自由形式の理由を渡すので
    // どちらでも素通りしてしまう。呼び出し箇所が共通の文言を使わなくなったときに失敗するのはこのテストだけである。
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'failed',
      terminateReason: 'MAX_TURNS',
      filesTouched: [],
    } satisfies ForkedAgentResult);

    await expect(
      planManagedAutoMemoryDreamByAgent(config, projectRoot),
    ).rejects.toThrow('Agent stopped: maximum turns reached.');
  });

  it('throws when the agent terminates as cancelled', async () => {
    // runForkedAgent maps AgentTerminateMode.CANCELLED to a resolved
    // `{status: 'cancelled'}` rather than a rejection. Without
    // re-throwing here, `runDreamByAgent` and downstream callers would
    // treat an aborted run as a normal completion — bumping
    // `lastDreamAt` metadata and overwriting a user-cancelled task
    // record with `'completed'`. The throw lets the manager's existing
    // catch path (which checks `signal.aborted && status === 'cancelled'`)
    // do the right thing.
    // 日本語
    // runForkedAgent は AgentTerminateMode.CANCELLED を reject ではなく resolve された `{status: 'cancelled'}` に変換する。
    // ここで再スローしないと、`runDreamByAgent` や下流の呼び出し元が中断された実行を通常の完了として扱い、
    // `lastDreamAt` メタデータを更新し、ユーザーがキャンセルしたタスク記録を `'completed'` で上書きしてしまう。
    // throw することで、マネージャー既存の catch 経路（`signal.aborted && status === 'cancelled'` を確認する）が正しく処理できる。
    const mockResult: ForkedAgentResult = {
      status: 'cancelled',
      terminateReason: 'CANCELLED',
      filesTouched: [],
    };

    vi.mocked(runForkedAgent).mockResolvedValue(mockResult);

    // Exact text, not /cancelled/i: the raw CANCELLED token matches that
    // pattern too, so a loose match would pass even if the conversion to
    // the shared wording were reverted.
    // 日本語
    // /cancelled/i ではなく完全一致の文言で確認する。生の CANCELLED トークンもその正規表現に一致するため、
    // 緩い一致では共通文言への変換が元に戻されてもテストが通ってしまう。
    await expect(
      planManagedAutoMemoryDreamByAgent(config, projectRoot),
    ).rejects.toThrow('Dream agent cancelled before completion');
  });
});
