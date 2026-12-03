/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: user-dream-agent-planner.ts（User Memory の「Dream（統合・整理）」を
// フォークしたサブエージェントに任せる計画処理）のユニットテスト。
// - buildUserConsolidationTaskPrompt() が生成するタスクプロンプトの内容（プロジェクト情報を読まない指示、
//   frontmatter 項目、削除マニフェスト例が実行時に受理される形か）を検証する。
// - planUserAutoMemoryDreamByAgent() が runForkedAgent() に渡す設定（権限・ツール・maxTurns・AbortSignal）と、
//   エージェントの終了ステータスに応じたエラー変換を検証する。
// 本体は packages/core/src/memory/user-dream.ts から呼ばれる。runForkedAgent はモック化しており、
// 実際の LLM 呼び出しは行わない。メモリ保存先は環境変数 QWEN_CODE_MEMORY_BASE_DIR で一時ディレクトリに向ける。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import type { PermissionManager } from '../permissions/permission-manager.js';
import { ToolNames } from '../tools/tool-names.js';
import {
  runForkedAgent,
  type ForkedAgentResult,
} from '../agents/forkedAgent.js';
import {
  clearAutoMemoryRootCache,
  getAutoMemoryRoot,
  getUserAutoMemoryRoot,
} from './paths.js';
import {
  buildUserConsolidationTaskPrompt,
  planUserAutoMemoryDreamByAgent,
} from './user-dream-agent-planner.js';
import { applyDreamOperations } from './dream-operations.js';
import { AUTO_MEMORY_TREE_CATEGORIES } from './types.js';

// 【補足】フォークエージェント実行（runForkedAgent）をモジュールごとモックに差し替える。
// vi.mock はファイル先頭へ巻き上げ（hoist）られるため、import より先に適用される。
// これにより実際の LLM 呼び出しをせず、「どんな引数で呼ばれたか」だけを検証できる。
vi.mock('../agents/forkedAgent.js', () => ({ runForkedAgent: vi.fn() }));

describe('User Dream agent planner', () => {
  // 【補足】テスト後に環境変数を元へ戻すため、元の値を退避しておく。
  const originalMemoryBase = process.env['QWEN_CODE_MEMORY_BASE_DIR'];
  let tempDir: string;
  let projectRoot: string;
  let config: Config;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'user-dream-agent-'));
    projectRoot = path.join(tempDir, 'project');
    await fs.mkdir(projectRoot, { recursive: true });
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = path.join(tempDir, 'memory');
    // 【補足】メモリルートのパスはキャッシュされるため、環境変数を変えた後にクリアして再計算させる。
    clearAutoMemoryRootCache();
    await fs.mkdir(getUserAutoMemoryRoot(), { recursive: true });
    // 【補足】Config は必要なメソッドだけを持つスタブ。`as unknown as Config` は
    // Java のダウンキャストに近い強制的な型変換で、テスト用に型チェックを迂回している。
    // getAutoMemoryPrompt はセッション用ルーティング契約の文字列を返すが、
    // 後述のテストでフォーク先ではこれが空になることを確認する。
    config = {
      getModel: vi.fn().mockReturnValue('qwen-test'),
      getApprovalMode: vi.fn(),
      getMemoryAgentTimeoutMinutes: vi.fn().mockReturnValue(undefined),
      getMemoryAgentMaxTurns: vi.fn().mockReturnValue(undefined),
      getAutoMemoryPrompt: vi.fn().mockReturnValue('session routing contract'),
    } as unknown as Config;
    vi.mocked(runForkedAgent).mockReset();
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      filesTouched: [],
    });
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

  // 【補足】User Dream はプロジェクト横断の User Memory だけを扱う。タスクプロンプトに
  // 「プロジェクトメモリを読まない」指示や frontmatter の必須項目・キーワード規則・全カテゴリが含まれ、
  // セッション記録（transcript）が含まれないことを検証する。
  it('does not include project transcripts in its task', () => {
    const prompt = buildUserConsolidationTaskPrompt(getUserAutoMemoryRoot());
    expect(prompt).toContain('Do not read any project memory');
    expect(prompt).toContain('description`, `category`, `usage_scenarios`');
    expect(prompt).toContain('2-6 discriminative retrieval terms');
    expect(prompt).toContain('at most 64 characters');
    expect(prompt).toContain('discriminative retrieval terms or short phrases');
    expect(prompt).toContain('domain-qualified phrases');
    for (const category of AUTO_MEMORY_TREE_CATEGORIES) {
      expect(prompt).toContain(category);
    }
    expect(prompt).not.toContain('Session transcripts:');
  });

  // 【補足】プロンプト中に埋め込まれた削除マニフェスト（.dream-operations.json）の JSON 例を正規表現で抜き出し、
  // それを実際に applyDreamOperations() に通して受理されることを確認する。
  // 手順: 1) 例を JSON.parse → 2) delete 対象ファイルを作成してスナップショット化
  // → 3) dedupe/split のターゲットファイルを作成 → 4) 適用結果が期待値（削除パス・dedupe 1・split 1）と一致。
  // プロンプトの例と実行時の検証ロジックがずれると、エージェントが例どおりに書いても失敗するため必要なテスト。
  it('gives the User Dream agent a manifest example the runtime accepts', async () => {
    const memoryRoot = getUserAutoMemoryRoot();
    const prompt = buildUserConsolidationTaskPrompt(memoryRoot);
    expect(prompt).toContain('must also appear in `delete`');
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
        'type: user',
        'category: basic_information',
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

  it('does not inherit the session auto-memory routing contract', async () => {
    // The session contract routes body access through search_memory /
    // manage_memory — tools this agent does not have — and forbids the
    // direct file tools it does have.
    //
    // 日本語
    // セッション用の契約は、メモリ本文へのアクセスを search_memory / manage_memory 経由に
    // 限定する（このエージェントはそれらのツールを持たない）うえに、
    // このエージェントが実際に持つ直接ファイル操作ツールを禁止してしまう。
    // 【補足】そのため、フォーク先に渡す Config では getAutoMemoryPrompt() が空文字になっていることを検証する。
    await planUserAutoMemoryDreamByAgent(config, projectRoot);

    const call = vi.mocked(runForkedAgent).mock.calls[0]?.[0] as {
      config: Config;
      systemPrompt: string;
    };
    expect(call.config.getAutoMemoryPrompt()).toBe('');
    // The frontmatter format reference travels with the agent's own prompt
    // instead (it used to arrive via the inherited legacy section).
    // 日本語: frontmatter の書式リファレンスは、代わりにエージェント自身のシステムプロンプトに含めて渡す
    // （以前は継承された旧セクション経由で届いていた）。
    expect(call.systemPrompt).toContain('Memory file format reference:');
    expect(call.systemPrompt).toContain('usage_scenarios:');
  });

  // 【補足】フォークエージェントの権限（PermissionManager）を検証する。
  // - シェル・Glob ツールは渡さない。
  // - User Memory 配下の通常ファイルは読み書き可（allow）。
  // - pinned/ 配下は保護された読み取り専用記録なので書き込み・編集は拒否（deny）。
  // - プロジェクトメモリは読み書きとも拒否（deny）。
  // エージェントが範囲外のファイルを壊さないためのサンドボックス的な制約。
  it('allows only User Memory reads and writes', async () => {
    await planUserAutoMemoryDreamByAgent(config, projectRoot);
    const call = vi.mocked(runForkedAgent).mock.calls[0]?.[0] as {
      config: Config;
      tools: string[];
    };
    const permissions =
      call.config.getPermissionManager?.() as PermissionManager;
    const userFile = path.join(getUserAutoMemoryRoot(), 'user', 'role.md');
    const pinnedFile = path.join(
      getUserAutoMemoryRoot(),
      'pinned',
      'preferences.md',
    );
    const projectFile = path.join(
      getAutoMemoryRoot(projectRoot),
      'project',
      'roadmap.md',
    );

    expect(call.tools).not.toContain(ToolNames.SHELL);
    expect(call.tools).not.toContain(ToolNames.GLOB);
    await expect(
      permissions.evaluate({
        toolName: ToolNames.READ_FILE,
        filePath: userFile,
      }),
    ).resolves.toBe('allow');
    await expect(
      permissions.evaluate({
        toolName: ToolNames.WRITE_FILE,
        filePath: userFile,
      }),
    ).resolves.toBe('allow');
    await expect(
      permissions.evaluate({
        toolName: ToolNames.WRITE_FILE,
        filePath: pinnedFile,
      }),
    ).resolves.toBe('deny');
    await expect(
      permissions.evaluate({
        toolName: ToolNames.EDIT,
        filePath: pinnedFile,
      }),
    ).resolves.toBe('deny');
    await expect(
      permissions.evaluate({
        toolName: ToolNames.READ_FILE,
        filePath: projectFile,
      }),
    ).resolves.toBe('deny');
    await expect(
      permissions.evaluate({
        toolName: ToolNames.WRITE_FILE,
        filePath: projectFile,
      }),
    ).resolves.toBe('deny');
  });

  it('forwards the caller abort signal to the fork agent', async () => {
    // The cancelled-status cases below all inject the abort *after* the
    // fork call, so nothing else pins the `abortSignal` member of that
    // call. Dropping it stays type-clean (the parameter is optional on
    // both sides) and keeps every suite green, while `task_stop` on a
    // running user dream aborts a controller the agent never sees and the
    // agent writes for its full turn/time budget. The signal is optional
    // on planUserAutoMemoryDreamByAgent as well, so this case has to pass
    // one explicitly or it asserts nothing.
    //
    // 日本語
    // 後続の cancelled ステータス系のケースは、いずれもフォーク呼び出しの「後」で中断を注入するため、
    // その呼び出しの `abortSignal` メンバーを固定（検証）しているものは他にない。
    // これを渡し忘れても型エラーにはならず（引数は双方でオプショナル）、全スイートも通ってしまう。
    // その一方で、実行中の user dream に対する `task_stop` は、エージェントが一度も見ない
    // コントローラーを中断するだけになり、エージェントはターン数/時間の上限いっぱいまで書き込み続ける。
    // planUserAutoMemoryDreamByAgent でもシグナルはオプショナルなので、このケースでは
    // 明示的にシグナルを渡さないと何も検証したことにならない。
    const controller = new AbortController();

    await planUserAutoMemoryDreamByAgent(
      config,
      projectRoot,
      controller.signal,
    );

    expect(vi.mocked(runForkedAgent)).toHaveBeenCalledWith(
      expect.objectContaining({ abortSignal: controller.signal }),
    );
  });

  // 【補足】以下 3 件は maxTurns（エージェントの最大ターン数）の受け渡しを検証する。
  // 設定値 25 はそのまま渡る / 0 は「ターン上限なし」を表す番兵値（sentinel）として潰さずに渡る /
  // 未設定（undefined）なら組み込み既定値 8（本体の MAX_TURNS）にフォールバックする。
  // `?? 8` と `|| 8` の違い（0 が既定値に置き換わってしまうか）を検出するためのテストでもある。
  it('threads the configured memory agent turn limit into the forked agent', async () => {
    vi.mocked(config.getMemoryAgentMaxTurns).mockReturnValueOnce(25);

    await planUserAutoMemoryDreamByAgent(config, projectRoot);

    expect(vi.mocked(runForkedAgent)).toHaveBeenCalledWith(
      expect.objectContaining({ maxTurns: 25 }),
    );
  });

  it('preserves the zero turn limit sentinel', async () => {
    vi.mocked(config.getMemoryAgentMaxTurns).mockReturnValueOnce(0);

    await planUserAutoMemoryDreamByAgent(config, projectRoot);

    expect(vi.mocked(runForkedAgent)).toHaveBeenCalledWith(
      expect.objectContaining({ maxTurns: 0 }),
    );
  });

  it('falls back to the built-in turn budget when the limit is unset', async () => {
    vi.mocked(config.getMemoryAgentMaxTurns).mockReturnValueOnce(undefined);

    await planUserAutoMemoryDreamByAgent(config, projectRoot);

    expect(vi.mocked(runForkedAgent)).toHaveBeenCalledWith(
      expect.objectContaining({ maxTurns: 8 }),
    );
  });

  // 【補足】エージェントが failed / cancelled で終了したとき、planUserAutoMemoryDreamByAgent が
  // reject（例外送出）し、終了理由（terminateReason）を人が読めるメッセージに変換することを検証する。
  // it.each はパラメータ化テスト（JUnit の @ParameterizedTest に相当）。`as const` で配列要素を
  // リテラル型に固定し、`satisfies ForkedAgentResult` でモック戻り値が型に合致することをコンパイル時に確認している。
  it.each([
    ['failed', 'Model timed out', 'Model timed out'],
    ['failed', 'MAX_TURNS', 'Agent stopped: maximum turns reached.'],
    ['failed', 'TIMEOUT', 'Agent stopped: time limit reached.'],
    ['cancelled', 'CANCELLED', 'User Dream agent failed'],
  ] as const)(
    'rejects when the agent finishes as %s with reason %s',
    async (status, reason, expected) => {
      vi.mocked(runForkedAgent).mockResolvedValue({
        status,
        terminateReason: reason,
        filesTouched: [],
      } satisfies ForkedAgentResult);

      await expect(
        planUserAutoMemoryDreamByAgent(config, projectRoot),
      ).rejects.toThrow(expected);
    },
  );
});
