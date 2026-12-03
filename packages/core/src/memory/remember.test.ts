/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import type { PermissionManager } from '../permissions/permission-manager.js';
import { ToolNames } from '../tools/tool-names.js';
import type { ForkedAgentResult } from '../agents/forkedAgent.js';
import { runForkedAgent } from '../agents/forkedAgent.js';
import {
  buildBareRememberPrompt,
  buildManagedRememberPrompt,
  runManagedRememberByAgent,
} from './remember.js';
import {
  clearAutoMemoryRootCache,
  getAutoMemoryRoot,
  getUserAutoMemoryRoot,
} from './paths.js';
import {
  rebuildManagedAutoMemoryIndex,
  rebuildUserAutoMemoryIndex,
} from './indexer.js';

// 【補足】このファイルの役割: remember.ts（/remember コマンド等の「明示的なメモリ保存」）の
// ユニットテスト。runManagedRememberByAgent は、隠れたフォークエージェント（forked agent:
// 本会話から派生した別エージェント）を起動し、メモリディレクトリ内のファイルだけを読み書きできる
// 権限で保存させ、その結果（書き込んだパス・スコープ）を監査する。
// 主な本番呼び出し元: packages/core/src/memory/manager.ts、packages/core/src/tools/manage-memory.ts、
// packages/cli/src/acp-integration/acpAgent.ts。
// 主な検証観点:
//   1. フォークエージェントに渡すプロンプト・ツール・権限（PermissionManager）の内容
//   2. スコープ指定（project / user）と実際の書き込み先の不一致検出（remember_scope_mismatch）
//   3. 書き込みが無い場合の失敗（remember_no_update）、メモリ外への書き込み（remember_path_escape）
//   4. 失敗・キャンセル・例外時でも、エージェントが手書きした MEMORY.md（インデックス）を再構築すること
//      （MEMORY.md は以後の全セッションにそのまま読み込まれるため、不正な内容が残ると危険）

// 【補足】runForkedAgent（実際に LLM を回すフォークエージェント）を完全モック。
// 各テストで「どのファイルを書いたか」「どう終了したか」の結果を差し替える。
vi.mock('../agents/forkedAgent.js', () => ({
  runForkedAgent: vi.fn(),
}));

// 【補足】インデックス再構築は部分モック（呼ばれたか・順序だけを検証する）。
vi.mock('./indexer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./indexer.js')>()),
  rebuildManagedAutoMemoryIndex: vi.fn(),
  rebuildUserAutoMemoryIndex: vi.fn(),
}));

const recordUserMutation = vi.fn();

// 【補足】remember.ts が参照する Config のメソッドだけを持つフェイク。overrides で一部を差し替え可能。
// Partial<Config> は「Config の全プロパティを省略可能にした型」（TypeScript のユーティリティ型）。
function createConfig(
  projectRoot: string,
  managed = true,
  overrides: Partial<Config> = {},
): Config {
  return {
    isManagedMemoryAvailable: vi.fn().mockReturnValue(managed),
    getProjectRoot: vi.fn().mockReturnValue(projectRoot),
    getModelContextWindowSize: vi.fn().mockReturnValue(200_000),
    getUserMemory: vi.fn().mockReturnValue('QWEN/AGENTS guidance'),
    getMemoryAgentTimeoutMinutes: vi.fn().mockReturnValue(undefined),
    getMemoryAgentMaxTurns: vi.fn().mockReturnValue(undefined),
    getMemoryManager: vi.fn().mockReturnValue({ recordUserMutation }),
    ...overrides,
  } as unknown as Config;
}

describe('remember memory helper', () => {
  const originalMemoryBase = process.env['QWEN_CODE_MEMORY_BASE_DIR'];
  let tempDir: string;
  let projectRoot: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'remember-helper-'));
    projectRoot = path.join(tempDir, 'project');
    await fs.mkdir(projectRoot, { recursive: true });
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = path.join(tempDir, 'memory');
    clearAutoMemoryRootCache();
    vi.mocked(runForkedAgent).mockReset();
    vi.mocked(rebuildManagedAutoMemoryIndex).mockReset();
    vi.mocked(rebuildUserAutoMemoryIndex).mockReset();
    recordUserMutation.mockReset();
    vi.mocked(rebuildManagedAutoMemoryIndex).mockResolvedValue('');
    vi.mocked(rebuildUserAutoMemoryIndex).mockResolvedValue('');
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

  // 【補足】以下はテスト用ヘルパー群:
  //   - Scope: 文字列リテラルのユニオン型（Java の enum に近いが、値はただの文字列）
  //   - ForkParams: runForkedAgent に渡された引数のうち検証に使う部分の型
  //   - projMem / userMem: プロジェクト / ユーザーのメモリディレクトリ配下のパスを作る
  //   - forkParams: 1 回目の runForkedAgent 呼び出しの引数を取り出す
  //   - run / runTargeted: runManagedRememberByAgent の呼び出し短縮形（clean=true で文脈なしモード）
  //   - rejectsCode: 例外オブジェクトの code プロパティを検証する
  //   - expectDecision: フォークエージェント用に組み立てた PermissionManager の判定（allow/deny/ask）を検証する
  type Scope = 'project' | 'user';
  type ForkParams = {
    config: Config;
    extraHistory?: unknown[];
    preserveEmptyExtraHistory?: boolean;
    suppressChatRecording?: boolean;
    systemPrompt: string;
    taskPrompt: string;
    tools: string[];
    completeAfterFirstSuccessfulWrite?: (filePath: string) => boolean;
  };
  const projMem = (...parts: string[]) =>
    path.join(getAutoMemoryRoot(projectRoot), ...parts);
  const userMem = (...parts: string[]) =>
    path.join(getUserAutoMemoryRoot(), ...parts);
  const forkParams = () =>
    vi.mocked(runForkedAgent).mock.calls[0]?.[0] as ForkParams;
  // Resolves the forked agent as a completed run that wrote `files`.
  // （フォークエージェントを「`files` を書いて正常完了した」結果で解決させる。）
  // 【補足】`...(cond && { key })` は条件付きでプロパティを足すイディオム（false のスプレッドは何も足さない）。
  const agentWrites = (files: string[], finalText?: string) =>
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      ...(finalText !== undefined && { finalText }),
      filesTouched: files,
      filesWritten: files,
    });
  // Resolves the next forked-agent call as a failed/cancelled run; without
  // `files` the result reports no touched paths and omits filesWritten.
  // （次のフォークエージェント呼び出しを failed / cancelled の結果で解決させる。`files` を
  // 省略した場合、結果は触ったパス無しとなり、filesWritten 自体を含まない。）
  const agentEnds = (
    status: 'failed' | 'cancelled',
    terminateReason: string,
    files?: string[],
  ) =>
    vi.mocked(runForkedAgent).mockResolvedValueOnce({
      status,
      terminateReason,
      filesTouched: files ?? [],
      ...(files && { filesWritten: files }),
    });
  const run = (
    content: string,
    scope?: Scope,
    { clean = false, config = createConfig(projectRoot) } = {},
  ) =>
    runManagedRememberByAgent({
      config,
      projectRoot,
      content,
      contextMode: clean ? 'clean' : 'workspace',
      ...(scope && { scope }),
    });
  const TARGET_CONTENT = {
    project: 'Keep this in the working directory.',
    user: 'Use this preference everywhere.',
  };
  const runTargeted = (scope: Scope) => run(TARGET_CONTENT[scope], scope);
  const rejectsCode = (promise: Promise<unknown>, code: string) =>
    expect(promise).rejects.toMatchObject({ code });
  const expectDecision = (
    toolName: string,
    filePath: string,
    decision: string,
  ) =>
    expect(
      (
        forkParams().config.getPermissionManager() as PermissionManager
      ).evaluate({ toolName, filePath }),
    ).resolves.toBe(decision);
  // `true`: managed rebuilt for projectRoot / user rebuilt once; `false`: not
  // rebuilt; user `undefined`: unchecked.
  // （`true`: managed は projectRoot に対して再構築された / user は 1 回再構築された。
  // `false`: 再構築されていない。user が `undefined`: 検証しない。）
  const expectRebuilt = (managed: boolean, user?: boolean) => {
    if (managed) {
      expect(rebuildManagedAutoMemoryIndex).toHaveBeenCalledWith(
        projectRoot,
        undefined,
      );
    } else {
      expect(rebuildManagedAutoMemoryIndex).not.toHaveBeenCalled();
    }
    if (user) {
      expect(rebuildUserAutoMemoryIndex).toHaveBeenCalledTimes(1);
    } else if (user === false) {
      expect(rebuildUserAutoMemoryIndex).not.toHaveBeenCalled();
    }
  };

  // 【補足】/remember と共有するプロンプト生成関数の出力を検証する。
  //   - managed 版: USER / PROJECT の 2 階層とメモリディレクトリのパスを含み、内容は前後空白を除去
  //   - wrapUserContent: true なら内容を <user-content> タグで囲む（ユーザー入力を指示と区別するため）
  //   - bare 版（管理メモリ無効時）: QWEN.md への追記を促す固定文
  it('builds the same managed and bare prompts used by /remember', () => {
    const managed = buildManagedRememberPrompt(
      '  prefers focused tests  ',
      projectRoot,
    );

    expect(managed).toContain(
      'Please save the following to your memory system.',
    );
    expect(managed).toContain('USER memory at');
    expect(managed).toContain('PROJECT memory at');
    expect(managed).toContain(getAutoMemoryRoot(projectRoot));
    expect(managed).toContain('prefers focused tests');
    expect(managed).not.toContain('<user-content>');
    expect(managed).not.toContain('</user-content>');
    expect(managed).not.toContain('  prefers focused tests  ');

    const wrapped = buildManagedRememberPrompt(
      '  hidden context  ',
      projectRoot,
      { wrapUserContent: true },
    );
    expect(wrapped).toContain(
      '<user-content>\nhidden context\n</user-content>',
    );

    const bare = buildBareRememberPrompt('  appends to qwen  ');
    expect(bare).toBe(
      'Please save the following fact to memory (e.g. append to QWEN.md in the project root):\n\nappends to qwen',
    );
  });

  // 【補足】clean モード（会話履歴を渡さない）でのフォークエージェント設定を網羅的に検証する。
  // 履歴は空配列で明示的に保持、システムプロンプトの方針文言、MEMORY.md への書き込みでは早期完了
  // しないこと、使えるツールが read_file / grep_search / write_file / edit の 4 つのみであること、
  // フック・メッセージバスの無効化、メモリディレクトリ外の探索は deny されること、などを確認する。
  it('runs clean context with managed-memory tools only', async () => {
    const touched = projMem('project.md');
    agentWrites([touched], 'Saved project memory.');

    const result = await run('Remember the project uses vitest.', undefined, {
      clean: true,
    });

    expect(result).toEqual({
      summary: 'Memory update completed.',
      filesTouched: [touched],
      touchedScopes: ['project'],
    });
    expect(runForkedAgent).toHaveBeenCalledTimes(1);
    const params = forkParams();
    expect(params.extraHistory).toEqual([]);
    expect(params.preserveEmptyExtraHistory).toBe(true);
    expect(params.systemPrompt).toContain('This is an explicit add request.');
    expect(params.systemPrompt).toContain('Do not create or edit MEMORY.md.');
    // An exact-duplicate exception would steer the agent into a zero-write
    // completion that the remember_no_update check then fails on every retry.
    // （「完全な重複なら何もしない」という例外を書くと、エージェントが書き込み 0 件で完了してしまい、
    // remember_no_update のチェックでリトライのたびに失敗することになる。）
    expect(params.systemPrompt).not.toContain('exact duplicate');
    expect(params.systemPrompt).toContain(
      'If the content duplicates an existing entry, update that entry',
    );
    // MEMORY.md writes are not memory updates, so they must not trigger
    // early completion; entry writes must.
    // （MEMORY.md への書き込みはメモリの更新ではないので早期完了を引き起こしてはならない。
    // エントリファイルへの書き込みは早期完了させなければならない。）
    const completes = params.completeAfterFirstSuccessfulWrite;
    expect(completes?.(projMem('MEMORY.md'))).toBe(false);
    expect(completes?.(projMem('feedback', 'saved.md'))).toBe(true);
    expect(params.tools).toEqual([
      'read_file',
      'grep_search',
      'write_file',
      'edit',
    ]);
    expect(params.config.getUserMemory()).toBe('');
    expect(recordUserMutation).not.toHaveBeenCalled();
    // The remember system prompt already embeds the full auto-memory section;
    // the forked-agent config must report an empty auto-memory prompt so
    // AgentCore does not append it a second time (duplication / blank-slate
    // leak). See buildChatSystemPrompt in agent-core.ts.
    // （remember 用システムプロンプトには既に自動メモリのセクション全体が埋め込まれている。
    // フォークエージェントの config は自動メモリのプロンプトとして空文字を返し、AgentCore が
    // それを二重に付け足さないようにしなければならない（重複や、白紙状態であるべき文脈への漏れを防ぐ）。
    // agent-core.ts の buildChatSystemPrompt を参照。）
    expect(params.config.getAutoMemoryPrompt()).toBe('');
    expect(params.config.getDisableAllHooks()).toBe(true);
    expect(params.config.getHookSystem()).toBeUndefined();
    expect(params.config.getMessageBus()).toBeUndefined();
    await expectDecision(
      'grep_search',
      getAutoMemoryRoot(projectRoot),
      'allow',
    );
    await expectDecision('list_directory', getUserAutoMemoryRoot(), 'allow');
    await expectDecision('grep_search', path.join(projectRoot, 'src'), 'deny');
    expect(params.systemPrompt).toContain('managed auto-memory system only');
    expect(params.taskPrompt).toContain('Remember the project uses vitest.');
    expect(params.taskPrompt).toContain('<user-content>');
    expectRebuilt(true);
  });

  // 【補足】scope='project' 指定時、権限境界でプロジェクトメモリへの書き込みのみ allow され、
  // ユーザーメモリの読み書きは deny されることを検証する。ユーザーメモリのディレクトリが
  // 作られていない（stat が ENOENT）ことも確認し、副作用が無いことを保証する。
  it('enforces an explicit project target at the permission boundary', async () => {
    const projectFile = projMem('feedback', 'focused-tests.md');
    agentWrites([projectFile], 'Saved project memory.');

    const result = await run(
      'Prefer focused tests in this working directory.',
      'project',
    );

    expect(result.touchedScopes).toEqual(['project']);
    const { taskPrompt } = forkParams();
    expect(taskPrompt).toContain('PROJECT memory at');
    expect(taskPrompt).toContain('explicit project target');
    await expectDecision(ToolNames.WRITE_FILE, projectFile, 'allow');
    const wrong = userMem('feedback', 'wrong.md');
    await expectDecision(ToolNames.WRITE_FILE, wrong, 'deny');
    await expectDecision(ToolNames.READ_FILE, getUserAutoMemoryRoot(), 'deny');
    await rejectsCode(fs.stat(getUserAutoMemoryRoot()), 'ENOENT');
  });

  // 【補足】project 指定なのにエージェントがユーザーメモリへ書いたと報告した場合、
  // remember_scope_mismatch で拒否することを検証（権限境界をすり抜けた場合の二重防御）。
  it('rejects a project-targeted result that reports a user-memory write', async () => {
    agentWrites([userMem('feedback', 'wrong-scope.md')], 'Saved.');
    await rejectsCode(runTargeted('project'), 'remember_scope_mismatch');
    // A mismatch aborts the update but still repairs any hand-written index.
    // （スコープ不一致は更新を中止するが、手書きされた可能性のあるインデックスの修復は行う。）
    expectRebuilt(false, true);
  });

  // 【補足】上の project 版と対称: scope='user' 指定時はユーザーメモリだけが書き込み可能。
  it('enforces an explicit user target at the permission boundary', async () => {
    const userFile = userMem('feedback', 'shared-preference.md');
    agentWrites([userFile], 'Saved user memory.');

    const result = await run(
      'Across all working directories, prefer concise answers.',
      'user',
    );

    expect(result.touchedScopes).toEqual(['user']);
    const { taskPrompt } = forkParams();
    expect(taskPrompt).toContain('USER memory at');
    expect(taskPrompt).toContain('explicit user target');
    await expectDecision(ToolNames.WRITE_FILE, userFile, 'allow');
    const wrong = projMem('feedback', 'wrong.md');
    await expectDecision(ToolNames.WRITE_FILE, wrong, 'deny');
    await rejectsCode(fs.stat(getAutoMemoryRoot(projectRoot)), 'ENOENT');
    expectRebuilt(false, true);
  });

  // 【補足】user 指定なのにプロジェクトメモリへ書いた場合の拒否（project 版と対称）。
  it('rejects a user-targeted result that reports a project-memory write', async () => {
    agentWrites([projMem('feedback', 'wrong-scope.md')], 'Saved.');
    await rejectsCode(runTargeted('user'), 'remember_scope_mismatch');
    expectRebuilt(true, false);
  });

  // 【補足】user 指定時のシステムプロンプトにプロジェクト階層の情報が一切含まれないことを検証。
  it('hides the project tier from the system prompt of an explicit user-targeted remember', async () => {
    agentWrites(
      [userMem('feedback', 'shared-preference.md')],
      'Saved user memory.',
    );

    await run(
      'Across all working directories, prefer concise answers.',
      'user',
    );

    const { systemPrompt } = forkParams();
    // The permission boundary denies project writes on this run; advertising
    // the project directory burns turns on denied writes and can surface as
    // remember_no_update.
    // （この実行では権限境界がプロジェクトへの書き込みを拒否する。プロジェクトのディレクトリを
    // 案内すると、拒否される書き込みにターンを浪費し、remember_no_update として表面化しうる。）
    expect(systemPrompt).toContain(
      `You have a persistent, file-based memory system at \`${getUserAutoMemoryRoot()}\``,
    );
    expect(systemPrompt).not.toContain(getAutoMemoryRoot(projectRoot));
    expect(systemPrompt).not.toContain('PROJECT memory');
    expect(systemPrompt).not.toContain('decide which directory it belongs in');
  });

  // 【補足】既存の MEMORY.md（インデックス）の内容がシステムプロンプトに埋め込まれることを、
  // スコープ自動（undefined）と project 指定の両方で検証する。`as const` は配列をリテラル型の
  // 読み取り専用タプルとして推論させる指定（undefined | 'project' 型になる）。
  it.each([undefined, 'project'] as const)(
    'inlines the existing project index into the remember prompt (scope=%s)',
    async (scope) => {
      // The remember fork gets no request-tail catalog, so the inline index
      // is its only view of entries it should update instead of duplicating.
      // （remember のフォークにはリクエスト末尾のカタログが付かないので、インラインの
      // インデックスが、重複させずに更新すべき既存エントリを知る唯一の手段である。）
      const entry = '- [Seeded](project/seeded.md) — seeded remember entry.';
      await fs.mkdir(path.dirname(projMem('MEMORY.md')), { recursive: true });
      await fs.writeFile(projMem('MEMORY.md'), `${entry}\n`, 'utf-8');
      agentWrites([projMem('project', 'seeded.md')], 'Saved.');

      await run(TARGET_CONTENT.project, scope);

      const { systemPrompt } = forkParams();
      expect(systemPrompt).toContain(
        `## ${getAutoMemoryRoot(projectRoot)}/MEMORY.md\n\n${entry}`,
      );
      expect(systemPrompt).not.toContain('supplied as catalog data');
      if (scope === 'project') {
        // Prompt-side mirror of the permission boundary pinned above: the run
        // denies user reads and writes, so advertising the USER tier would
        // only burn turns on denied writes and surface as remember_no_update.
        // （上で固定した権限境界のプロンプト側の鏡像: この実行ではユーザーメモリの読み書きが
        // 拒否されるので、USER 階層を案内しても拒否される書き込みにターンを浪費し、
        // remember_no_update として表面化するだけである。）
        expect(systemPrompt).not.toContain('USER memory');
        expect(systemPrompt).not.toContain(getUserAutoMemoryRoot());
      }
    },
  );

  // 【補足】MEMORY.md がメモリ外のファイルへのシンボリックリンクだった場合、その内容を
  // 読み込んでプロンプトに入れないことを検証する（信頼できない内容によるプロンプトインジェクション対策）。
  // Windows ではシンボリックリンク作成に権限が必要なため skipIf でスキップする。
  it.skipIf(process.platform === 'win32')(
    'remembers a project topic without reading a symlinked index',
    async () => {
      const outside = path.join(tempDir, 'outside.md');
      await fs.writeFile(outside, 'UNTRUSTED_PROJECT_INDEX');
      await fs.mkdir(path.dirname(projMem('MEMORY.md')), { recursive: true });
      await fs.symlink(outside, projMem('MEMORY.md'));
      agentWrites([projMem('project', 'lesson.md')], 'Saved.');

      await expect(runTargeted('project')).resolves.toMatchObject({
        touchedScopes: ['project'],
      });
      expect(runForkedAgent).toHaveBeenCalledOnce();
      expect(forkParams().systemPrompt).not.toContain(
        'UNTRUSTED_PROJECT_INDEX',
      );
    },
  );

  // 【補足】user 指定時にユーザーの MEMORY.md の内容がプロンプトに埋め込まれることを検証。
  it('inlines the existing user index into an explicit user-targeted remember', async () => {
    // Same invariant as the project case above, on the sole-tier render: the
    // fork gets no request-tail catalog, so this inline index is its only view
    // of entries it should update instead of duplicating.
    // （上のプロジェクトの場合と同じ不変条件を、単一階層の描画で確認する: フォークには
    // リクエスト末尾のカタログが無いので、このインラインのインデックスが、重複させずに
    // 更新すべきエントリを知る唯一の手段である。）
    const entry = '- [Seeded](user/seeded.md) — seeded user entry.';
    await fs.mkdir(path.dirname(userMem('MEMORY.md')), { recursive: true });
    await fs.writeFile(userMem('MEMORY.md'), `${entry}\n`, 'utf-8');
    agentWrites([userMem('user', 'seeded.md')], 'Saved.');

    await run(TARGET_CONTENT.user, 'user');

    const { systemPrompt } = forkParams();
    expect(systemPrompt).toContain(
      `## ${getUserAutoMemoryRoot()}/MEMORY.md\n\n${entry}`,
    );
    expect(systemPrompt).not.toContain('supplied as catalog data');
  });

  // 【補足】スコープ自動時もユーザーの MEMORY.md の実際の内容が埋め込まれることを検証。
  it('inlines the existing user index into an automatic-scope remember', async () => {
    // The automatic-scope branch reads the user index for the two-tier prompt.
    // Unpinned, that read can be replaced with `null` and the scaffold's
    // default index renders in its place — the heading is identical, so only
    // a seeded entry distinguishes the two states.
    //
    // 日本語
    // 自動スコープの分岐では、2 階層プロンプトのためにユーザーのインデックスを読む。これを
    // テストで固定しておかないと、その読み込みが `null` に置き換えられ、雛形（scaffold）の
    // 既定インデックスが代わりに描画されても気づけない。見出しは同一なので、事前に入れた
    // エントリだけが 2 つの状態を区別できる。
    const entry = '- [Seeded user](user/seeded.md) — seeded user entry.';
    await fs.mkdir(path.dirname(userMem('MEMORY.md')), { recursive: true });
    await fs.writeFile(userMem('MEMORY.md'), `${entry}\n`, 'utf-8');
    agentWrites([userMem('user', 'seeded.md')], 'Saved.');

    await run(TARGET_CONTENT.user);

    expect(forkParams().systemPrompt).toContain(
      `## ${getUserAutoMemoryRoot()}/MEMORY.md\n\n${entry}`,
    );
  });

  // 【補足】正しいスコープと誤ったスコープへの書き込みが混在しても不一致として拒否し、
  // 両方のインデックスを修復することを検証（次のテストはその逆方向）。
  it('rejects a project-targeted result that mixes project and user writes', async () => {
    agentWrites(
      [
        projMem('feedback', 'in-scope.md'),
        userMem('feedback', 'out-of-scope.md'),
      ],
      'Saved.',
    );
    await rejectsCode(runTargeted('project'), 'remember_scope_mismatch');
    expectRebuilt(true, true);
  });

  it('rejects a user-targeted result that mixes user and project writes', async () => {
    agentWrites(
      [
        userMem('feedback', 'in-scope.md'),
        projMem('feedback', 'out-of-scope.md'),
      ],
      'Saved.',
    );
    await rejectsCode(runTargeted('user'), 'remember_scope_mismatch');
    expectRebuilt(true, true);
  });

  // 【補足】user 指定時はユーザーインデックスの再構築失敗を握りつぶさず、例外として伝えることを検証。
  it('fails an explicit user target when its index cannot be rebuilt', async () => {
    agentWrites([userMem('feedback', 'shared-preference.md')], 'Saved.');
    vi.mocked(rebuildUserAutoMemoryIndex).mockRejectedValue(
      new Error('index unavailable'),
    );

    await expect(runTargeted('user')).rejects.toThrow('index unavailable');
  });

  // 【補足】エージェントが何も書かずに完了したら remember_no_update で失敗させることを検証
  // （ユーザーが「覚えて」と明示したのに保存されないのはエラーとして扱う）。
  it('fails when an explicit remember request completes without writing memory', async () => {
    agentWrites([], 'Done.');
    await rejectsCode(run('Remember this.', 'project'), 'remember_no_update');
    expectRebuilt(false, false);
  });

  // 【補足】MEMORY.md だけを書いた場合はメモリ更新とみなさず remember_no_update にすることを検証。
  it('does not treat an index-only write as a completed memory update', async () => {
    agentWrites([projMem('MEMORY.md')]);
    await rejectsCode(run('Remember this.', 'project'), 'remember_no_update');
    // The hand-written index must still be rebuilt from the entry files before
    // the throw: MEMORY.md loads verbatim into every future session, so an
    // unrepaired agent write is a persistent instruction channel.
    // （例外を投げる前に、手書きされたインデックスをエントリファイルから再構築しなければならない:
    // MEMORY.md は以後のすべてのセッションにそのまま読み込まれるので、修復されないエージェントの
    // 書き込みは永続的な指示チャネル（＝インジェクション経路）になってしまう。）
    expectRebuilt(true, false);
  });

  // 【補足】スコープ未指定でも書き込み 0 件なら remember_no_update になることを検証。
  it('fails an unscoped remember that completes without writing memory', async () => {
    agentWrites([], 'Done.');
    // The scoped twin above pins `scope: 'project'`. Automatic scope selection
    // reaches the same guard down a different branch (`params.scope` is
    // undefined, nothing narrows the run), and the code is what /remember and
    // the ACP lanes branch on, in both directions.
    //
    // 日本語
    // 上の兄弟テストは `scope: 'project'` で固定している。自動スコープ選択の場合は別の分岐
    // （`params.scope` が undefined で、実行を絞り込むものが何も無い）を通って同じガードに
    // 到達する。そしてこのエラーコードは /remember と ACP の経路が（成功・失敗どちらの方向でも）
    // 分岐に使う値である。
    await rejectsCode(run('Remember this.'), 'remember_no_update');
    expectRebuilt(false, false);
  });

  // 【補足】インデックス修復も失敗した場合、修復のエラーではなく remember_no_update を優先して返すことを検証。
  it('keeps the no-update code when the index repair also fails', async () => {
    agentWrites([projMem('MEMORY.md')]);
    vi.mocked(rebuildManagedAutoMemoryIndex).mockRejectedValue(
      new Error('index unavailable'),
    );

    // The repair is best-effort here: the guard already decided the run wrote
    // nothing, and a rebuild rejection surfacing in place of the coded error
    // would leave callers unable to tell the guard fired.
    //
    // 日本語
    // ここでの修復はベストエフォート: ガードは既に「何も書かれなかった」と判断している。
    // 再構築の失敗がコード付きのエラーの代わりに表面化すると、呼び出し元はガードが
    // 発動したことを判別できなくなる。
    await rejectsCode(run('Remember this.', 'project'), 'remember_no_update');
    expectRebuilt(true);
  });

  // 【補足】スコープ不一致 + 修復失敗のとき、remember_scope_mismatch を優先することを検証。
  it('keeps the scope-mismatch code when the index repair also fails', async () => {
    agentWrites([projMem('feedback', 'out-of-scope.md')], 'Saved.');
    vi.mocked(rebuildManagedAutoMemoryIndex).mockRejectedValue(
      new Error('index unavailable'),
    );

    // Same contract as the no-update twin above: the boundary crossing is
    // the fact worth surfacing, and the repair may not displace it.
    // （上の no-update の兄弟テストと同じ契約: 境界を越えたことこそ伝えるべき事実であり、
    // 修復の失敗がそれを押しのけてはならない。）
    await rejectsCode(runTargeted('user'), 'remember_scope_mismatch');
    expectRebuilt(true);
  });

  // 【補足】project 指定時、プロジェクトインデックスの再構築失敗は例外として伝わることを検証。
  it('fails an explicit project target when its index cannot be rebuilt', async () => {
    agentWrites([projMem('feedback', 'in-scope.md')], 'Saved.');
    vi.mocked(rebuildManagedAutoMemoryIndex).mockRejectedValue(
      new Error('project index unavailable'),
    );

    // The other direction from 'rebuilds touched project indexes and
    // best-effort user indexes': under automatic scope selection the user
    // store is deliberately swallowed, the project store never is. On a
    // successful write the rejection is the only signal; resolving here would
    // report an update whose index is stale.
    //
    // 日本語
    // 'rebuilds touched project indexes and best-effort user indexes' とは逆方向のケース:
    // 自動スコープ選択ではユーザーストアの失敗は意図的に握りつぶすが、プロジェクトストアの失敗は
    // 決して握りつぶさない。書き込みに成功した場合、この reject が唯一のシグナルであり、
    // ここで resolve してしまうとインデックスが古いままの更新を「成功」と報告することになる。
    await expect(runTargeted('project')).rejects.toThrow(
      'project index unavailable',
    );
  });

  // 【補足】failed / cancelled で終わった場合も、MEMORY.md を書いていれば再構築してから
  // 終了理由の例外を投げることを検証する。mockClear は呼び出し履歴だけを消す（実装は残す）。
  it('repairs a hand-written index even when the run fails or is cancelled', async () => {
    const indexFile = projMem('MEMORY.md');
    agentEnds('failed', 'max turns exceeded', [indexFile]);

    await expect(run('Remember this.', 'project')).rejects.toThrow(
      'max turns exceeded',
    );
    // A failed run that hand-wrote the index must still rebuild it before
    // surfacing the termination reason: MEMORY.md loads verbatim into every
    // future session, so the agent's write may not outlive the run.
    // （インデックスを手書きした後に失敗した実行でも、終了理由を伝える前にインデックスを
    // 再構築しなければならない: MEMORY.md は以後の全セッションにそのまま読み込まれるので、
    // エージェントの書き込みを実行後に残してはならない。）
    expectRebuilt(true, false);

    vi.mocked(rebuildManagedAutoMemoryIndex).mockClear();
    agentEnds('cancelled', 'aborted', [indexFile]);

    await expect(run('Remember this.', 'project')).rejects.toThrow('aborted');
    expectRebuilt(true);
  });

  // 【補足】runForkedAgent 自体が例外（reject）になった場合、どのファイルを書いたか分からないため
  // 書き込み可能な全ストア（スコープ自動なら両方）を再構築してから例外を再送出することを検証。
  it('rebuilds writable stores when the forked agent rejects mid-run', async () => {
    // A rejection after a write (timeout abort mid model stream, any mid-run
    // throw) escapes the per-status rebuild: MEMORY.md loads verbatim into
    // every future session, so every writable store is repaired first.
    //
    // 日本語
    // 書き込み後の reject（モデルのストリーム途中でのタイムアウトによる中断や、実行途中の任意の
    // 例外）は、ステータス別の再構築処理を通らずに抜けてしまう。MEMORY.md は以後の全セッションに
    // そのまま読み込まれるので、書き込み可能だったすべてのストアを先に修復する。
    vi.mocked(runForkedAgent).mockRejectedValue(new Error('boom'));

    await expect(run('Remember this.')).rejects.toThrow('boom');
    expectRebuilt(true, true);
  });

  // 【補足】スコープ指定時の例外では、そのスコープ（書き込み可能だった方）だけを再構築することを検証。
  it('rebuilds only the writable scope on rejection for scoped remembers', async () => {
    vi.mocked(runForkedAgent).mockRejectedValue(new Error('boom'));

    await expect(run('Remember this.', 'project')).rejects.toThrow('boom');
    expectRebuilt(true, false);

    vi.mocked(rebuildManagedAutoMemoryIndex).mockClear();
    await expect(run('Remember this.', 'user')).rejects.toThrow('boom');
    expectRebuilt(false, true);
  });

  // 【補足】ユーザー側は MEMORY.md しか書かれていなくても再構築対象になる一方、結果の
  // filesTouched / touchedScopes には実エントリ（プロジェクト側）だけが含まれることを検証。
  it('rebuilds a store whose only write was a hand-written MEMORY.md', async () => {
    const projectEntry = projMem('feedback', 'real-entry.md');
    agentWrites([projectEntry, userMem('MEMORY.md')], 'Saved.');

    const result = await run('Remember this.');

    expect(result.filesTouched).toEqual([projectEntry]);
    expect(result.touchedScopes).toEqual(['project']);
    expectRebuilt(true, true);
  });

  // 【補足】設定のメモリエージェント用タイムアウト（分）が runForkedAgent の maxTimeMinutes に渡ることを検証。
  it('threads the configured memory agent timeout into the forked agent', async () => {
    agentWrites([projMem('feedback', 'saved.md')], '');
    const config = createConfig(projectRoot);
    vi.mocked(config.getMemoryAgentTimeoutMinutes).mockReturnValue(30);

    await run('Remember this.', undefined, { config });

    expect(runForkedAgent).toHaveBeenCalledWith(
      expect.objectContaining({ maxTimeMinutes: 30 }),
    );
    // Non-clean mode still suppresses the duplicate auto-memory append while
    // keeping the session's context files (QWEN.md/AGENTS.md) intact.
    // （clean でないモードでも自動メモリプロンプトの重複追加は抑止しつつ、セッションの
    // コンテキストファイル（QWEN.md / AGENTS.md）の内容はそのまま保つ。）
    const forked = forkParams().config;
    expect(forked.getAutoMemoryPrompt()).toBe('');
    expect(forked.getUserMemory()).toBe('QWEN/AGENTS guidance');
  });

  // 【補足】パラメータ化テスト: タイムアウト未設定なら既定 5 分、最大ターン数は設定値をそのまま
  // （0 も「番兵値（sentinel）」として加工せず）フォークエージェントに渡すことを検証する。
  it.each([
    [
      'keeps the built-in 5-minute default when no timeout is configured',
      undefined,
      { maxTimeMinutes: 5 },
    ],
    [
      'threads the configured memory agent turn limit into the forked agent',
      25,
      { maxTurns: 25 },
    ],
    [
      'passes the zero turn-limit sentinel through to the forked agent',
      0,
      { maxTurns: 0 },
    ],
  ])('%s', async (_title, maxTurns, expected) => {
    agentWrites([projMem('feedback', 'saved.md')], '');
    const config = createConfig(projectRoot);
    vi.mocked(config.getMemoryAgentMaxTurns).mockReturnValue(maxTurns);

    await run('Remember this.', undefined, { config });

    expect(runForkedAgent).toHaveBeenCalledWith(
      expect.objectContaining(expected),
    );
  });

  // 【補足】ユーザーの基本権限設定に「ask（確認を求める）」ルールがあっても、管理メモリへの
  // 書き込みはフォーク用 PermissionManager で allow になること（隠れエージェントは確認ダイアログを
  // 出せないため）、メモリ外（README.md）は deny のままであることを検証する。
  // Pick<T, K> は型 T から K のプロパティだけを抜き出すユーティリティ型。
  it('lets managed-memory writes bypass base ask rules', async () => {
    const touched = userMem('user.md');
    const basePm: Pick<
      PermissionManager,
      | 'evaluate'
      | 'findMatchingDenyRule'
      | 'hasMatchingAskRule'
      | 'hasRelevantRules'
      | 'isToolEnabled'
    > = {
      hasRelevantRules: vi.fn().mockReturnValue(true),
      hasMatchingAskRule: vi.fn().mockReturnValue(true),
      findMatchingDenyRule: vi.fn().mockReturnValue(undefined),
      evaluate: vi.fn().mockResolvedValue('ask'),
      isToolEnabled: vi.fn().mockResolvedValue(true),
    };
    agentWrites([touched], 'Saved user memory.');

    await run('Remember the user prefers quiet output.', undefined, {
      clean: true,
      config: createConfig(projectRoot, true, {
        getPermissionManager: () => basePm as PermissionManager,
      }),
    });

    await expectDecision(ToolNames.WRITE_FILE, touched, 'allow');
    const readme = path.join(projectRoot, 'README.md');
    await expectDecision(ToolNames.WRITE_FILE, readme, 'deny');
  });

  // 【補足】filesTouched（読んだだけのファイルも含む）ではなく filesWritten（実際に書いたファイル）で
  // 分類することを検証する。workspace モードでは extraHistory を渡さない（undefined）ことも確認。
  // `satisfies ForkedAgentResult` は、値の型推論を保ったまま型適合だけをコンパイル時に検査する構文。
  it('classifies only successful memory writes', async () => {
    const projectFile = projMem('project.md');
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      finalText: 'Saved project memory.',
      filesTouched: [path.join(projectRoot, 'README.md'), projectFile],
      filesWritten: [projectFile],
    } satisfies ForkedAgentResult);

    const result = await run('Remember write-only paths.');

    expect(result).toEqual({
      summary: 'Memory update completed.',
      filesTouched: [projectFile],
      touchedScopes: ['project'],
    });
    const params = forkParams();
    expect(params.extraHistory).toBeUndefined();
    expect(params.preserveEmptyExtraHistory).toBe(false);
    expectRebuilt(true);
  });

  // 【補足】隠れエージェントの会話がセッション記録（トランスクリプト）として保存されないことを検証。
  it('disables chat recording for hidden remember agents', async () => {
    agentWrites([projMem('project.md')]);

    await run('Remember without creating a visible session.');

    const params = forkParams();
    expect(params.config.getChatRecordingService()).toBeUndefined();
    expect(params.config.getTranscriptPath()).toBe('');
    expect(params.suppressChatRecording).toBe(true);
  });

  // 【補足】ユーザーメモリを変更した場合、インデックス再構築の前に MemoryManager.recordUserMutation で
  // 変更を記録すること、ユーザーインデックス再構築の失敗はスコープ自動時は握りつぶされ成功扱いに
  // なることを検証する（invocationCallOrder で呼び出し順を比較）。
  it('records a user mutation before a best-effort user index rebuild', async () => {
    vi.mocked(rebuildUserAutoMemoryIndex).mockRejectedValue(
      new Error('user index unavailable'),
    );
    agentWrites([userMem('user.md'), projMem('project.md')]);

    const result = await run('Remember both scopes.');

    expect(result.touchedScopes).toEqual(['project', 'user']);
    expectRebuilt(true, true);
    expect(recordUserMutation).toHaveBeenCalledWith(
      projectRoot,
      expect.any(Object),
    );
    expect(recordUserMutation.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(rebuildUserAutoMemoryIndex).mock.invocationCallOrder[0]!,
    );
  });

  // 【補足】シンボリックリンク経由のパスでも realpath（実体パス）で解決してプロジェクトメモリと判定することを検証。
  it('classifies symlinked project memory paths by realpath', async () => {
    const projectMemoryRoot = getAutoMemoryRoot(projectRoot);
    await fs.mkdir(projectMemoryRoot, { recursive: true });
    const linkedMemoryRoot = path.join(tempDir, 'linked-project-memory');
    await fs.symlink(projectMemoryRoot, linkedMemoryRoot, 'dir');
    const touched = path.join(linkedMemoryRoot, 'project.md');
    await fs.writeFile(touched, 'memory');
    agentWrites([touched]);

    const result = await run('Remember symlinked memory.');

    expect(result.touchedScopes).toEqual(['project']);
    expectRebuilt(true);
  });

  // 【補足】pinned/ 配下への write_file / edit が deny されることを検証。
  it('denies writes to pinned records the remember rules could steer onto', async () => {
    // `pinned/` is read-only for the extraction and dream planners (both pass
    // protectPinnedMemory). Remember steers the agent to update a conflicting
    // entry and MEMORY.md indexes pinned records like any other, so without
    // the flag a curated record is writable and
    // completeAfterFirstSuccessfulWrite would report success over it.
    //
    // 日本語
    // `pinned/` は抽出（extraction）と dream の各プランナーにとって読み取り専用である（どちらも
    // protectPinnedMemory を渡す）。remember は矛盾する既存エントリを更新するようエージェントを
    // 誘導し、MEMORY.md は pinned のレコードも他と同様に索引するため、このフラグが無いと
    // 手作業で整えたレコードが書き込み可能になり、completeAfterFirstSuccessfulWrite が
    // それを上書きしたことを成功として報告してしまう。
    const touched = projMem('note.md');
    agentWrites([touched]);

    await run('Remember me.');

    const pinnedFile = projMem('pinned', 'conventions.md');
    for (const toolName of [ToolNames.WRITE_FILE, ToolNames.EDIT]) {
      await expectDecision(toolName, pinnedFile, 'deny');
    }
    // An ordinary entry beside it stays writable.
    // （その隣の通常エントリは書き込み可能なまま。）
    await expectDecision(ToolNames.WRITE_FILE, touched, 'allow');
    expect(forkParams().systemPrompt).toContain('pinned/');
  });

  // 【補足】メモリ外への書き込み（remember_path_escape）を報告する前に、分類可能なストアは再構築することを検証。
  it('rebuilds the classifiable stores before surfacing a mixed path escape', async () => {
    // A completed run reporting MEMORY.md alongside a non-memory path used to
    // rethrow before any rebuild, leaving the hand-written index on disk to
    // load verbatim into every future session.
    // （完了した実行が MEMORY.md とメモリ外のパスを一緒に報告した場合、以前はどの再構築よりも
    // 前に例外を再送出していたため、手書きのインデックスがディスクに残り、以後の全セッションに
    // そのまま読み込まれてしまっていた。）
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'completed',
      filesTouched: [projMem('MEMORY.md')],
      filesWritten: [projMem('MEMORY.md'), path.join(tempDir, 'outside.md')],
    } satisfies ForkedAgentResult);

    await rejectsCode(run('Remember me.'), 'remember_path_escape');
    expectRebuilt(true);
  });

  // 【補足】失敗した実行がメモリ外にも書いていた場合でも、分類可能な部分（MEMORY.md）は修復することを検証。
  it('repairs the classifiable subset when a failed run also escapes', async () => {
    // One unclassifiable path used to void the repair of every classifiable
    // one reported with it: the audit returned [] wholesale.
    // （以前は分類できないパスが 1 つあるだけで、一緒に報告された分類可能なパスすべての修復が
    // 無効になっていた: 監査処理がまるごと [] を返していた。）
    vi.mocked(runForkedAgent).mockResolvedValue({
      status: 'failed',
      terminateReason: 'max turns exceeded',
      filesTouched: [projMem('MEMORY.md')],
      filesWritten: [projMem('MEMORY.md'), path.join(tempDir, 'outside.md')],
    } satisfies ForkedAgentResult);

    await expect(run('Remember me.')).rejects.toThrow('max turns exceeded');
    expectRebuilt(true);
  });

  // 【補足】管理メモリが無効ならエージェントを起動せず managed_memory_unavailable で拒否することを検証。
  it('rejects when managed memory is unavailable', async () => {
    await rejectsCode(
      run('Remember me.', undefined, {
        config: createConfig(projectRoot, false),
      }),
      'managed_memory_unavailable',
    );
    expect(runForkedAgent).not.toHaveBeenCalled();
  });

  // 【補足】メモリ外（README.md）への書き込みが報告されたら remember_path_escape で失敗させることを検証。
  it('fails if the hidden agent touches a non-memory path', async () => {
    agentWrites([path.join(projectRoot, 'README.md')]);
    await rejectsCode(run('Remember me.'), 'remember_path_escape');
    expectRebuilt(false);
  });

  // 【補足】失敗終了の場合、書き込みパスの監査より先に終了理由（例: max turns exceeded）を例外として伝えることを検証。
  it('propagates failed termination reasons before auditing written paths', async () => {
    agentEnds('failed', 'max turns exceeded', [
      path.join(projectRoot, 'README.md'),
    ]);
    await expect(run('Remember me.')).rejects.toThrow('max turns exceeded');
    expectRebuilt(false);
  });

  // 【補足】failed / cancelled の終了理由（自由文）がそのまま例外メッセージになることを検証。
  it('propagates failed and cancelled agent termination reasons', async () => {
    agentEnds('failed', 'max turns exceeded');
    await expect(run('Remember me.')).rejects.toThrow('max turns exceeded');

    agentEnds('cancelled', 'aborted');
    await expect(run('Remember me.')).rejects.toThrow('aborted');
  });

  it('reports the mode tokens as wording rather than passing them through', async () => {
    // The cases above feed free-form reasons, which pass through by
    // design — none of them would fail if the conversion were reverted.
    // （上のケースは自由文の理由を与えており、設計上そのまま通過する。そのため変換処理を
    // 元に戻しても、どれも失敗しない。）
    // 【補足】このテストは MAX_TURNS / CANCELLED といったモードのトークン（定数名）が、利用者向けの
    // 文言に変換されることを検証する。
    agentEnds('failed', 'MAX_TURNS');
    await expect(run('Remember me.')).rejects.toThrow(
      'Agent stopped: maximum turns reached.',
    );

    agentEnds('cancelled', 'CANCELLED');
    await expect(run('Remember me.')).rejects.toThrow(
      'Remember agent cancelled',
    );
  });

  // 【補足】インデックスが空でも remember エージェントには常に完全版のメモリプロトコル
  // （カテゴリ・キーワード・利用シナリオ・メモリ種別・保存しないもの等の節）が渡されることを検証。
  it('remember agent always receives the full protocol even when all indexes are empty', async () => {
    agentWrites([projMem('user.md')], 'Saved.');

    await run('Remember this fact.', undefined, { clean: true });

    const { systemPrompt } = forkParams();
    // Full-protocol markers must be present (the only prompt path)
    // （完全版プロトコルの目印が存在しなければならない（これが唯一のプロンプト経路）。）
    expect(systemPrompt).toContain('category:');
    expect(systemPrompt).toContain('keywords:');
    expect(systemPrompt).toContain('usage_scenarios:');
    expect(systemPrompt).toContain('## Existing keyword vocabulary');
    expect(systemPrompt).toContain('## Types of memory');
    expect(systemPrompt).toContain('## What NOT to save in memory');
    expect(systemPrompt).toContain('## When to access memories');
    expect(systemPrompt).toContain('## Before recommending from memory');
    expect(systemPrompt).toContain('category:');
    expect(systemPrompt).toContain('keywords:');
    expect(systemPrompt).toContain('usage_scenarios:');
    // Condensed-only markers must NOT appear
    // （簡略版にだけある目印は現れてはならない。）
    expect(systemPrompt).not.toContain('## Memory types');
    expect(systemPrompt).not.toContain('## Do not save');
  });
});
