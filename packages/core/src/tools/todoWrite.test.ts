/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { TodoWriteParams } from './todoWrite.js';
import { TodoWriteTool, listTodoSessions } from './todoWrite.js';
import type { ToolResult } from './tools.js';
import { DefaultHookOutput, HookPhase, type TodoItem } from '../hooks/types.js';
import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import * as path from 'node:path';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/approval-mode.js';
import type { AggregatedHookResult } from '../hooks/hookAggregator.js';
import { Storage } from '../config/storage.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { promptIdContext } from '../utils/promptIdContext.js';

// 【補足】このファイルの役割: todoWrite.ts（モデルが作業計画の ToDo リストを書き換えるツール `todo_write`）のテスト。
// todo_write はリスト全体を毎回丸ごと送る方式で、セッション ID ごとの JSON ファイル
// （~/.qwen/todos/<sessionId>.json など）に保存される。テストでは主に次を検証する:
//   - 引数の検証（id/content/status、依存関係 blockedBy の重複・未知・自己参照・循環）
//   - 保存・計画 ID（planId）の引き継ぎ／新規発行、変更なしの短絡（no-op）
//   - 未完了 ToDo を次のターンでモデルに思い出させる「アクティブ ToDo リマインダー」
//   - Session Workflow（承認済み計画との紐付け）の維持・終了
//   - フック（TodoCreated / TodoCompleted）の検証フェーズでのブロックと書き込み後フェーズの扱い
//   - 保存先ディレクトリ（QWEN_RUNTIME_DIR など）の切り替え
// 実際のファイル I/O は行わず、fs / fs/promises / atomicWriteFile をモックして呼び出し内容を検査する。

// Mock fs modules
// 日本語: fs モジュールをモックする（実ファイルを読み書きしないため）。
// 【補足】vi.mock はファイル先頭へ巻き上げ（hoist）られ、import より先に適用される。
vi.mock('fs/promises');
vi.mock('fs');

// 【補足】アトミック書き込み（一時ファイルに書いてからリネームする安全な書き込み）もモック化し、
// 「何をどのパスに書いたか」を mock.calls から検査できるようにする。
vi.mock('../utils/atomicFileWrite.js', () => ({
  atomicWriteFile: vi.fn(),
}));

// 【補足】vi.mocked() は型をモック型として扱い直すだけ（mockResolvedValue などが型エラーなく使える）。
const mockFs = vi.mocked(fs);
const mockFsSync = vi.mocked(fsSync);
const mockAtomicWrite = vi.mocked(atomicWriteFile);

const MODIFIED = 'Todos have been modified successfully';

/** A todo item; `blockedBy` is present only when given. */
/** 日本語: ToDo 1 件を作る。`blockedBy`（先に終わっている必要がある ToDo の ID 一覧）は指定時のみ付ける。 */
function todo(
  id: string,
  content: string,
  status: TodoItem['status'],
  blockedBy?: string[],
): TodoItem {
  return { id, content, status, ...(blockedBy ? { blockedBy } : {}) };
}

/** No todo file yet: `readFile` rejects with a proper ENOENT Error. */
/** 日本語: ToDo ファイルがまだ無い状態。`readFile` が ENOENT（ファイルが存在しない）エラーで失敗する。 */
function noTodoFile(): void {
  const enoentError = new Error('ENOENT') as Error & { code: string };
  enoentError.code = 'ENOENT';
  mockFs.readFile.mockRejectedValue(enoentError);
}

/** The persisted todo file holds `data`. */
/** 日本語: 保存済みの ToDo ファイルの中身が `data` である状態にする。 */
function storedTodos(data: { planId?: string; todos: TodoItem[] }): void {
  mockFs.readFile.mockResolvedValue(JSON.stringify(data));
}

// 【補足】ディレクトリ作成とアトミック書き込みが成功する状態にする。
function writesSucceed(): void {
  mockFs.mkdir.mockResolvedValue(undefined);
  mockAtomicWrite.mockResolvedValue(undefined);
}

/** The parsed body of the first atomic write. */
/** 日本語: 1 回目のアトミック書き込みで書かれた内容（JSON）をパースして返す。 */
function written() {
  return JSON.parse(mockAtomicWrite.mock.calls[0][1] as string);
}

/** One hook output (repeated as the final output) with `decision`/`reason`. */
/**
 * 日本語: フックの集約結果を作る。出力 1 件（それを最終出力としても使う）に `decision`/`reason` を入れる。
 * 【補足】decision が 'block' なら ToDo の作成・完了を拒否する指示になる（hooks/types.ts の DefaultHookOutput）。
 */
function hookResult(
  decision: 'allow' | 'block',
  reason?: string,
  totalDuration = 10,
): AggregatedHookResult {
  const output = () =>
    new DefaultHookOutput(reason ? { decision, reason } : { decision });
  return {
    success: true,
    allOutputs: [output()],
    errors: [],
    totalDuration,
    finalOutput: output(),
  };
}

describe('TodoWriteTool', () => {
  let tool: TodoWriteTool;
  let mockAbortSignal: AbortSignal;
  let mockConfig: Config;

  /** Rebuilds the tool over a Config holding `methods` plus the session id. */
  /** 日本語: `methods` とセッション ID を持つ偽 Config でツールを作り直す。 */
  function setConfig(methods: Record<string, unknown>): void {
    mockConfig = {
      getSessionId: () => 'test-session-123',
      ...methods,
    } as unknown as Config;
    tool = new TodoWriteTool(mockConfig);
  }

  // 【補足】フックシステム付きの Config にする。fireTodoCreatedEvent / fireTodoCompletedEvent は
  // ToDo の作成・完了時に呼ばれ、検証フェーズ（Validation: 書き込み前、ブロック可能）と
  // 書き込み後フェーズ（PostWrite: 副作用用、ブロック不可）の 2 回呼ばれる。
  function withHooks(
    fireTodoCreatedEvent = vi.fn(),
    fireTodoCompletedEvent = vi.fn(),
  ) {
    const hookSystem = { fireTodoCreatedEvent, fireTodoCompletedEvent };
    setConfig({ getHookSystem: () => hookSystem });
    return hookSystem;
  }

  // 【補足】Session Workflow（承認済みの計画に沿って作業を進める仕組み）の ToDo 文脈が有効な Config にする。
  function setWorkflowConfig(methods: Record<string, unknown> = {}): void {
    setConfig({
      getHookSystem: () => undefined,
      ...methods,
      isSessionWorkflowTodoContextActive: vi.fn().mockReturnValue(true),
      setActiveTodoReminder: vi.fn(),
    });
  }

  // 【補足】run はツールを build → execute する。runInPrompt は promptIdContext（AsyncLocalStorage）に
  // プロンプト ID を設定して実行する。リマインダーはプロンプト ID 単位で記録されるため、
  // ID が無いとリマインダーは設定されない（下の 'skips active Todo reminder...' テスト）。
  // lastReminder は setActiveTodoReminder に最後に渡されたリマインダー文字列。
  const run = (params: TodoWriteParams) =>
    tool.build(params).execute(mockAbortSignal);
  const runInPrompt = (params: TodoWriteParams) =>
    promptIdContext.run('todo-prompt', () => run(params));
  const lastReminder = () =>
    vi.mocked(mockConfig.setActiveTodoReminder).mock.lastCall?.[1];

  beforeEach(() => {
    setConfig({
      getHookSystem: () => undefined,
      isSessionWorkflowTodoContextActive: () => false,
      setActiveTodoReminder: vi.fn(),
    });
    mockAbortSignal = new AbortController().signal;
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】引数検証（validateToolParams）: 正常なら null、不正ならエラーメッセージ文字列を返す。
  // モデルが壊れた ToDo リストを書き込むのを防ぎ、エラー文でモデル自身に修正させる。
  describe('validateToolParams', () => {
    it.each([
      [
        'should validate correct parameters',
        [todo('1', 'Task 1', 'pending'), todo('2', 'Task 2', 'in_progress')],
      ],
      ['should accept empty todos array', []],
      ['should accept single todo', [todo('1', 'Task 1', 'pending')]],
      [
        'should accept a valid dependency graph',
        [
          todo('design', 'Design', 'completed'),
          todo('build', 'Build', 'pending', ['design']),
        ],
      ],
    ])('%s', (_title, todos) => {
      expect(tool.validateToolParams({ todos })).toBeNull();
    });

    it.each([
      [
        'should reject todos with empty content',
        [todo('1', '', 'pending'), todo('2', 'Task 2', 'pending')],
        'Each todo must have a non-empty "content" string',
      ],
      [
        'should reject todos with empty id',
        [todo('', 'Task 1', 'pending'), todo('2', 'Task 2', 'pending')],
        'non-empty "id" string',
      ],
      [
        'should reject todos with invalid status',
        [
          todo('1', 'Task 1', 'invalid' as TodoItem['status']),
          todo('2', 'Task 2', 'pending'),
        ],
        'Each todo must have a valid "status" (pending, in_progress, completed)',
      ],
      [
        'should reject todos with duplicate IDs',
        [todo('1', 'Task 1', 'pending'), todo('1', 'Task 2', 'pending')],
        'unique',
      ],
    ])('%s', (_title, todos, error) => {
      expect(tool.validateToolParams({ todos })).toContain(error);
    });

    // 【補足】ID と依存先 ID は 500 文字まで（巨大な ID でファイルやプロンプトを肥大化させない）。
    it('should reject oversized todo and dependency ids', () => {
      const long = 'x'.repeat(501);
      expect(
        tool.validateToolParams({ todos: [todo(long, 'Task', 'pending')] }),
      ).toContain('at most 500 characters');
      expect(
        tool.validateToolParams({
          todos: [todo('task', 'Task', 'pending', [long])],
        }),
      ).toContain('at most 500 characters');
    });

    // 【補足】3,000 段の依存チェーンでも、再帰でなくループで循環検出するのでスタックオーバーフローしないこと。
    it('should validate deep dependency chains without recursive traversal', () => {
      const todos = Array.from({ length: 3_000 }, (_, index) =>
        todo(
          `todo-${index}`,
          `Todo ${index}`,
          'pending',
          index === 0 ? undefined : [`todo-${index - 1}`],
        ),
      );

      expect(tool.validateToolParams({ todos })).toBeNull();
    });

    // 【補足】依存グラフ（blockedBy）の不正パターン: 重複、存在しない ID、自分自身、循環（a→b→a）。
    // $name はオブジェクト形式の it.each で、テスト名にそのプロパティ値を埋め込む書き方。
    it.each([
      {
        name: 'duplicate dependency',
        todos: [
          todo('a', 'A', 'pending'),
          todo('b', 'B', 'pending', ['a', 'a']),
        ],
        error: 'duplicate blockedBy',
      },
      {
        name: 'unknown dependency',
        todos: [todo('a', 'A', 'pending', ['missing'])],
        error: 'unknown dependency',
      },
      {
        name: 'self dependency',
        todos: [todo('a', 'A', 'pending', ['a'])],
        error: 'must not depend on itself',
      },
      {
        name: 'cycle',
        todos: [
          todo('a', 'A', 'pending', ['b']),
          todo('b', 'B', 'pending', ['a']),
        ],
        error: 'must not contain a cycle',
      },
    ])('should reject a $name', ({ todos, error }) => {
      expect(tool.validateToolParams({ todos })).toContain(error);
    });
  });

  describe('execute', () => {
    /** Success message plus the changed-list reminder carrying `todos`. */
    /** 日本語: 成功メッセージと、`todos` を含む「リストが変わった」旨の system-reminder があることを確認する。 */
    function expectChangedReminder(result: ToolResult, todos: TodoItem[]) {
      expect(result.llmContent).toContain(MODIFIED);
      expect(result.llmContent).toContain('<system-reminder>');
      expect(result.llmContent).toContain('Your todo list has changed');
      expect(result.llmContent).toContain(JSON.stringify(todos));
    }

    // 【補足】セッション ID 名のファイル（test-session-123.json）へ UTF-8 で書き込まれたことを確認する。
    function expectSessionFileWrite(body: unknown): void {
      expect(mockAtomicWrite).toHaveBeenCalledWith(
        expect.stringContaining('test-session-123.json'),
        body,
        { encoding: 'utf-8' },
      );
    }

    // 【補足】ファイルが無い状態から新規作成: 新しい planId が発行され、ファイルに保存され、
    // 未完了の ToDo を含むリマインダーがプロンプト ID に紐付けて登録される。
    it('should create new todos file when none exists', async () => {
      const params: TodoWriteParams = {
        todos: [
          todo('1', 'Task 1', 'pending'),
          todo('2', 'Task 2', 'in_progress'),
        ],
      };
      noTodoFile();
      writesSucceed();

      const result = await runInPrompt(params);

      expectChangedReminder(result, params.todos);
      expect(result.returnDisplay).toMatchObject({
        type: 'todo_list',
        planId: expect.any(String),
        todos: [
          todo('1', 'Task 1', 'pending'),
          todo('2', 'Task 2', 'in_progress'),
        ],
      });
      expectSessionFileWrite(expect.stringContaining('"todos"'));
      expect(written()).toMatchObject({
        planId: expect.any(String),
        todos: params.todos,
      });
      expect(mockConfig.setActiveTodoReminder).toHaveBeenCalledWith(
        'todo-prompt',
        expect.stringContaining('Task 1'),
      );
    });

    // 【補足】未完了の計画を更新しただけなら同じ planId を使い続ける（UI や Workflow が同じ計画として追跡できる）。
    it('should retain the plan ID while an active plan is revised', async () => {
      storedTodos({
        planId: 'plan-1',
        todos: [todo('1', 'Task', 'in_progress')],
      });
      writesSucceed();

      const result = await run({ todos: [todo('1', 'Task', 'completed')] });

      expect(result.returnDisplay).toMatchObject({ planId: 'plan-1' });
      expect(written()).toMatchObject({ planId: 'plan-1' });
    });

    // 【補足】全完了の状態をそのまま再送しただけなら、新しい計画は始めず planId を維持する。
    // 未完了が無いのでリマインダーは undefined（解除）になる。
    it('should retain the plan ID for a repeated terminal snapshot', async () => {
      storedTodos({
        planId: 'finished-plan',
        todos: [todo('1', 'Done', 'completed')],
      });

      const result = await runInPrompt({
        todos: [todo('1', 'Done', 'completed')],
      });

      // Identical todos → no-op short-circuit, no write
      // 日本語: 内容が同一 → 何もしない短絡処理になり、書き込みもしない。
      expect(mockAtomicWrite).not.toHaveBeenCalled();
      expect(result.returnDisplay).toMatchObject({
        planId: 'finished-plan',
        unchanged: true,
      });
      expect(mockConfig.setActiveTodoReminder).toHaveBeenCalledWith(
        'todo-prompt',
        undefined,
      );
    });

    // 【補足】同一内容の再送はファイル書き込みもフックも行わず、unchanged: true を返す。
    // モデルには「変更不要だった」と伝え、無駄に同じ呼び出しを繰り返さないよう促す。
    it('should short-circuit with unchanged flag when todos are identical', async () => {
      const existingTodos = [
        todo('1', 'Task 1', 'in_progress'),
        todo('2', 'Task 2', 'pending'),
      ];
      storedTodos({ planId: 'plan-abc', todos: existingTodos });

      const result = await runInPrompt({ todos: existingTodos });

      // No file write or hooks should fire
      // 日本語: ファイル書き込みもフック発火もしてはならない。
      expect(mockAtomicWrite).not.toHaveBeenCalled();
      expect(mockFs.mkdir).not.toHaveBeenCalled();
      // Display signals unchanged to UI layer
      // 日本語: 表示用データで UI 層に「変更なし」を伝える。
      expect(result.returnDisplay).toMatchObject({
        type: 'todo_list',
        planId: 'plan-abc',
        todos: existingTodos,
        changes: { created: [], completed: [] },
        unchanged: true,
      });
      // LLM content tells model no change occurred
      // 日本語: モデル向けの内容で、変更が無かったことを伝える。
      expect(result.llmContent).toContain('already up to date');
      expect(result.llmContent).toContain('No changes were needed');
      expect(result.llmContent).not.toContain('modified successfully');
      expect(mockConfig.setActiveTodoReminder).toHaveBeenCalledWith(
        'todo-prompt',
        expect.stringContaining('Task 1'),
      );
    });

    // 【補足】変更なしの場合はフック（作成・完了イベント）も発火しない（外部連携の二重実行を防ぐ）。
    it('should not fire hooks on no-op todo_write', async () => {
      const existingTodos = [todo('1', 'Task 1', 'pending')];
      const hooks = withHooks();
      storedTodos({ todos: existingTodos });

      await run({ todos: existingTodos });

      expect(hooks.fireTodoCreatedEvent).not.toHaveBeenCalled();
      expect(hooks.fireTodoCompletedEvent).not.toHaveBeenCalled();
    });

    /** A user edit whose `modified_content` holds `todos`, over a stored plan. */
    /**
     * 日本語: ユーザー編集を模擬する。保存済み計画の上に、`modified_content` に `todos` を入れた呼び出しを行う。
     * 【補足】承認ダイアログでユーザーが ToDo を編集した場合、params.todos ではなく modified_content の JSON が使われる。
     */
    function runUserEdit(todos: TodoItem[]) {
      storedTodos({
        planId: 'plan-abc',
        todos: [todo('1', 'Task 1', 'in_progress')],
      });
      return run({
        todos: [],
        modified_by_user: true,
        modified_content: JSON.stringify({ todos }),
      });
    }

    // 【補足】ユーザー編集の結果が保存済みと同じなら、通常の再送と同じく短絡する。
    it('should short-circuit with unchanged flag when modified_by_user yields identical todos', async () => {
      const result = await runUserEdit([todo('1', 'Task 1', 'in_progress')]);

      expect(mockAtomicWrite).not.toHaveBeenCalled();
      expect(result.returnDisplay).toMatchObject({ unchanged: true });
    });

    it('should return an error result if modified_content has invalid parsed todos', async () => {
      // Parsing an invalid todo list (empty content)
      // 日本語: 不正な ToDo リスト（content が空）をパースする。
      const result = await runUserEdit([todo('1', '', 'pending')]);

      expect(mockAtomicWrite).not.toHaveBeenCalled();
      // execute catches validation errors and returns an error string
      // 日本語: execute は検証エラーを捕捉し、エラー文字列を返す（例外は投げない）。
      expect(result.returnDisplay).toContain('non-empty "content"');
    });

    /** Writes `todos` over the completed plan `finished-plan`: a new plan starts. */
    /**
     * 日本語: 完了済みの計画 `finished-plan` の上に `todos` を書き込む。新しい計画が始まる（planId が変わる）ことを確認する。
     */
    async function expectNewPlanAfter(stored: TodoItem[], todos: TodoItem[]) {
      storedTodos({ planId: 'finished-plan', todos: stored });
      writesSucceed();
      const result = await run({ todos });
      const display = result.returnDisplay as { planId?: string };
      expect(display.planId).toEqual(expect.any(String));
      expect(display.planId).not.toBe('finished-plan');
    }

    // 【補足】前の計画がすべて完了していれば、次の書き込みは新しい計画として別の planId を発行する。
    // 古い依存関係（ship → prepare）も引き継がれない。
    it('should start a new plan after the previous plan completed', async () => {
      await expectNewPlanAfter(
        [
          todo('prepare', 'Prepare', 'completed'),
          todo('ship', 'Done', 'completed', ['prepare']),
        ],
        [todo('ship', 'New', 'pending')],
      );
      expect(written().todos).toEqual([
        { id: 'ship', content: 'New', status: 'pending' },
      ]);
    });

    // 【補足】全完了の計画に対し、内容の違う「全完了」リストが来た場合も新しい計画として扱う。
    it('should start a new plan for a distinct all-completed snapshot', async () => {
      await expectNewPlanAfter(
        [todo('1', 'Done', 'completed')],
        [todo('1', 'Already done', 'completed')],
      );
    });

    // 【補足】空リストでクリアすると、ファイルからは planId を消すが、表示にはクリアした計画の planId を残す
    // （UI がどの計画が消えたかを識別できるように）。
    it('should clear persisted plan identity while identifying the cleared plan', async () => {
      storedTodos({
        planId: 'plan-to-clear',
        todos: [todo('1', 'Task', 'in_progress')],
      });
      writesSucceed();

      const result = await run({ todos: [] });

      expect(result.returnDisplay).toMatchObject({
        type: 'todo_list',
        planId: 'plan-to-clear',
        todos: [],
      });
      expect(written()).not.toHaveProperty('planId');
    });

    // 【補足】リマインダーは毎ターンのプロンプトに差し込まれるため、巨大な ToDo でも長さを制限し '[truncated]' を付ける。
    it('bounds the active Todo reminder', async () => {
      noTodoFile();
      writesSucceed();

      await runInPrompt({
        todos: [todo('1', 'x'.repeat(5000), 'in_progress')],
      });

      const reminder = lastReminder();
      expect(reminder).toContain('[truncated]');
      expect(reminder?.length).toBeLessThan(1100);
    });

    // 【補足】プロンプト ID の文脈外（runInPrompt を使わない）ではリマインダーを登録しない。書き込み自体は成功する。
    it('skips active Todo reminder when no prompt id is active', async () => {
      noTodoFile();
      writesSucceed();

      const result = await run({ todos: [todo('1', 'Task 1', 'pending')] });

      expect(result.llmContent).toContain(MODIFIED);
      expect(mockConfig.setActiveTodoReminder).not.toHaveBeenCalled();
    });

    // 【補足】todo_write は差分ではなく全置換。リマインダーには未完了（New Task）のみが入り、完了済み（Updated Task）は入らない。
    it('should replace todos with new ones', async () => {
      const params: TodoWriteParams = {
        todos: [
          todo('1', 'Updated Task', 'completed'),
          todo('2', 'New Task', 'pending'),
        ],
      };
      // Mock existing file
      // 日本語: 既存ファイルがある状態を模擬する。
      storedTodos({ todos: [todo('1', 'Existing Task', 'completed')] });
      writesSucceed();

      const result = await runInPrompt(params);

      expectChangedReminder(result, params.todos);
      expect(result.returnDisplay).toMatchObject({
        type: 'todo_list',
        todos: [
          todo('1', 'Updated Task', 'completed'),
          todo('2', 'New Task', 'pending'),
        ],
      });
      expectSessionFileWrite(expect.stringMatching(/"Updated Task"/));
      const reminder = lastReminder();
      expect(reminder).toContain('New Task');
      expect(reminder).not.toContain('Updated Task');
    });

    // 【補足】モデルが状態だけ更新して blockedBy を省略した場合、保存済みの依存関係を引き継ぐ（消えない）。
    // ただし明示的に [] を送った場合は「依存なし」に更新する。
    it('preserves dependencies when a status update omits blockedBy', async () => {
      storedTodos({
        todos: [
          todo('prepare', 'Prepare', 'completed'),
          todo('ship', 'Ship', 'pending', ['prepare']),
          todo('note', 'Old note', 'pending', ['prepare']),
        ],
      });
      writesSucceed();

      await run({
        todos: [
          todo('prepare', 'Prepare', 'completed'),
          todo('ship', 'Ship', 'completed'),
          todo('note', 'Updated note', 'pending', []),
        ],
      });

      expect(written().todos).toContainEqual(
        expect.objectContaining({ id: 'ship', blockedBy: ['prepare'] }),
      );
      expect(written().todos).toContainEqual(
        expect.objectContaining({ id: 'note', blockedBy: [] }),
      );
    });

    it('drops preserved dependencies whose target the same update removes', async () => {
      storedTodos({
        todos: [
          todo('a', 'Task A', 'pending'),
          todo('b', 'Task B', 'pending', ['a']),
        ],
      });
      writesSucceed();

      // Dropping 'a' is a routine plan-shrinking edit. The preserved edge from
      // 'b' to 'a' must not be re-injected: before the fix this rejected the
      // ENTIRE call with 'references unknown dependency "a"' mid-execute and
      // wrote nothing.
      //
      // 日本語
      // 'a' を削除するのは計画を縮める日常的な編集。'b' から 'a' への引き継がれた依存関係を再注入してはならない。
      // 修正前は、実行途中で 'references unknown dependency "a"' として呼び出し全体を拒否し、何も書き込まなかった。
      const result = await run({ todos: [todo('b', 'Task B', 'pending')] });

      expect(result.returnDisplay).toMatchObject({
        type: 'todo_list',
        todos: [{ id: 'b', blockedBy: [] }],
      });
      expect(written().todos).toEqual([
        { id: 'b', content: 'Task B', status: 'pending', blockedBy: [] },
      ]);
    });

    it('reverses a dependency chain instead of failing on a preserved cycle edge', async () => {
      storedTodos({
        todos: [
          todo('a', 'Task A', 'pending'),
          todo('b', 'Task B', 'pending', ['a']),
          todo('c', 'Task C', 'pending', ['b']),
        ],
      });
      writesSucceed();

      // Reversing the chain omits blockedBy on the new root 'c'. Preservation
      // re-injects the stale c->b edge because 'b' survives, which closes a
      // cycle with the incoming b->c edge. The call must fall back to the
      // edges the caller actually sent instead of rejecting the entire update
      // with 'must not contain a cycle' mid-execute.
      //
      // 日本語
      // チェーンを逆向きにすると、新しい根 'c' の blockedBy は省略される。依存の引き継ぎ処理は 'b' が残っているので
      // 古い c→b の辺を再注入し、新しく来た b→c の辺と循環を作ってしまう。この場合は呼び出し全体を
      // 実行途中で 'must not contain a cycle' として拒否するのではなく、呼び出し側が実際に送った辺だけに戻すこと。
      const result = await run({
        todos: [
          todo('a', 'Task A', 'pending', ['b']),
          todo('b', 'Task B', 'pending', ['c']),
          todo('c', 'Task C', 'pending'),
        ],
      });

      expect(result.llmContent).toContain(MODIFIED);
      expect(written().todos).toEqual([
        { id: 'a', content: 'Task A', status: 'pending', blockedBy: ['b'] },
        { id: 'b', content: 'Task B', status: 'pending', blockedBy: ['c'] },
        { id: 'c', content: 'Task C', status: 'pending' },
      ]);
    });

    // 【補足】Session Workflow の文脈では表示データに sessionWorkflow: true を付ける（UI が計画表示を切り替える）。
    it('marks structured output in Session Workflow context', async () => {
      setWorkflowConfig();
      storedTodos({
        todos: [
          todo('prepare', 'Prepare', 'pending'),
          todo('ship', 'Ship', 'pending', ['prepare']),
        ],
      });
      writesSucceed();

      const result = await run({
        todos: [
          todo('prepare', 'Prepare', 'completed'),
          todo('ship', 'Ship', 'pending'),
        ],
      });

      expect(result.returnDisplay).toMatchObject({ sessionWorkflow: true });
    });

    // 【補足】変更なしの短絡経路でも sessionWorkflow の印を落とさないこと。
    it('keeps the Session Workflow marker on an unchanged Todo list', async () => {
      const todos = [todo('prepare', 'Prepare', 'pending')];
      setWorkflowConfig();
      storedTodos({ todos });

      const result = await run({ todos });

      expect(result.returnDisplay).toMatchObject({
        unchanged: true,
        sessionWorkflow: true,
      });
    });

    // 【補足】ここから Session Workflow の「計画リビジョン」との整合性テスト。
    // リビジョンは exit_plan_mode で承認された計画（planId と ToDo ID の集合）を表し、
    // ToDo の構成が承認内容から外れたら Workflow との紐付けを解除（clearSessionWorkflowPlanRevision）する。
    /**
     * Writes `todos` in approval `mode` over the stored plan `revision.planId`
     * (holding `stored`) that the Session Workflow `revision` is bound to.
     *
     * 日本語
     * 承認モード `mode` で、Session Workflow の `revision` が紐付いている保存済み計画 `revision.planId`
     * （中身は `stored`）の上に `todos` を書き込む。
     * 戻り値: リビジョン解除関数のモック（clearRevision）と表示データ。
     */
    async function runUnderRevision(
      mode: ApprovalMode,
      revision: { planId: string; todoIds: string[]; approved?: true },
      stored: TodoItem[],
      todos: TodoItem[],
    ) {
      const clearRevision = vi.fn();
      setWorkflowConfig({
        getApprovalMode: vi.fn().mockReturnValue(mode),
        getSessionWorkflowPlanRevision: vi.fn().mockReturnValue({
          planId: revision.planId,
          sourceCallId: 'todo-call-1',
          todoIds: revision.todoIds,
          ...(revision.approved ? { approved: true } : {}),
        }),
        clearSessionWorkflowPlanRevision: clearRevision,
      });
      storedTodos({ planId: revision.planId, todos: stored });
      writesSucceed();
      const result = await run({ todos });
      return { clearRevision, display: result.returnDisplay };
    }

    // Approval is stamped on the revision by the approved exit_plan_mode
    // transition, not derived from the approval mode.
    // 日本語: 承認は、承認済みの exit_plan_mode 遷移によってリビジョンに刻印されるもので、承認モードから導くものではない。
    const approved = (todoIds: string[]) => ({
      planId: 'approved-plan',
      todoIds,
      approved: true as const,
    });

    // 【補足】Workflow が終了したことの確認: リビジョンが 1 回解除され、sessionWorkflow の印が無く、
    // planId も承認済み計画のものではない（新しい計画になった）。
    function expectWorkflowEnded(outcome: {
      clearRevision: ReturnType<typeof vi.fn>;
      display: ToolResult['returnDisplay'];
    }) {
      expect(outcome.clearRevision).toHaveBeenCalledOnce();
      expect(outcome.display).not.toMatchObject({ sessionWorkflow: true });
      expect((outcome.display as { planId?: string }).planId).not.toBe(
        'approved-plan',
      );
    }

    const firstAndSecond = (status: TodoItem['status']) => [
      todo('first', 'First', status),
      todo('second', 'Second', 'pending'),
    ];

    // 【補足】承認済み計画が完了した後に新しい計画が始まったら、Workflow との紐付けを終える。
    it('ends an approved Workflow when a new Todo plan starts', async () => {
      expectWorkflowEnded(
        await runUnderRevision(
          ApprovalMode.DEFAULT,
          approved(['finished']),
          [todo('finished', 'Finished', 'completed')],
          [todo('next', 'Next task', 'pending')],
        ),
      );
    });

    // 【補足】作業中に ToDo の ID 構成が承認内容と変わったら（勝手に別の計画にすり替えた）、紐付けを終える。
    it('ends an approved Workflow when active Todo IDs change', async () => {
      expectWorkflowEnded(
        await runUnderRevision(
          ApprovalMode.DEFAULT,
          approved(['first', 'second']),
          firstAndSecond('in_progress'),
          [todo('replacement', 'Replacement', 'pending')],
        ),
      );
    });

    it('keeps an approved revision constraining membership under a PLAN-mode wrapper (R5-2)', async () => {
      // A subagent whose definition carries `approvalMode: plan` gets a Config
      // wrapper whose OWN approvalMode is PLAN while the plan revision is
      // session-global and already approved. Approval status must come from
      // the revision's stamp — not the wrapper's mode — so a divergent write
      // inside the wrapper still ends the stale workflow binding.
      //
      // 日本語
      // 定義に `approvalMode: plan` を持つサブエージェントには、自身の approvalMode が PLAN の Config ラッパーが渡されるが、
      // 計画リビジョンはセッション全体で共有され、すでに承認済みである。承認状態はラッパーのモードではなく
      // リビジョンの刻印から判断しなければならない。そうすれば、ラッパー内で承認内容と食い違う書き込みがあっても
      // 古くなった Workflow の紐付けが正しく終了する。
      expectWorkflowEnded(
        await runUnderRevision(
          ApprovalMode.PLAN,
          approved(['first', 'second']),
          firstAndSecond('in_progress'),
          [todo('intruder', 'Intruder', 'pending')],
        ),
      );
    });

    it('keeps a pending Workflow draft when PLAN-mode refinement changes Todo IDs', async () => {
      // The revision captured from the first plan emission is still pending
      // approval while the session is in PLAN mode; refining the draft's
      // membership is ordinary iteration and must neither clear the revision
      // nor strip the workflow marker from the refined plan.
      //
      // 日本語
      // 最初の計画出力から取ったリビジョンは、セッションが PLAN モードの間はまだ承認待ちである。
      // 下書きの構成を手直しするのは普通の反復作業なので、リビジョンを解除してはならず、
      // 手直し後の計画から Workflow の印を外してもいけない。
      const { clearRevision, display } = await runUnderRevision(
        ApprovalMode.PLAN,
        { planId: 'draft-plan', todoIds: ['first', 'second'] },
        firstAndSecond('pending'),
        [...firstAndSecond('pending'), todo('third', 'Third', 'pending')],
      );

      expect(clearRevision).not.toHaveBeenCalled();
      expect(display).toMatchObject({ sessionWorkflow: true });
      // The draft keeps its identity so the approval stamps the refined plan.
      // 日本語: 下書きは同じ planId を保つので、承認時には手直し後の計画に刻印される。
      expect((display as { planId?: string }).planId).toBe('draft-plan');
    });

    // 【補足】書き込み失敗時は例外を投げず、失敗した旨と原因をモデル向け・表示向けの両方に返す。
    it('should handle file write errors', async () => {
      noTodoFile();
      mockFs.mkdir.mockResolvedValue(undefined);
      mockAtomicWrite.mockRejectedValue(new Error('Write failed'));

      const result = await run({
        todos: [todo('1', 'Task 1', 'pending'), todo('2', 'Task 2', 'pending')],
      });

      expect(result.llmContent).toContain('Failed to modify todos');
      expect(result.llmContent).toContain('<system-reminder>');
      expect(result.llmContent).toContain('Todo list modification failed');
      expect(result.llmContent).toContain('Write failed');
      expect(result.returnDisplay).toContain('Error writing todos');
    });

    // 【補足】空配列は「リストのクリア」。ファイルは書き込み、リマインダーは undefined（解除）にする。
    it('should handle empty todos array', async () => {
      writesSucceed();
      storedTodos({ todos: [todo('1', 'Old Task', 'pending')] });

      const result = await runInPrompt({ todos: [] });

      expect(result.llmContent).toContain('Todo list has been cleared');
      expect(result.llmContent).toContain('<system-reminder>');
      expect(result.llmContent).toContain('Your todo list is now empty');
      expect(result.llmContent).toContain('no pending tasks');
      expect(result.returnDisplay).toMatchObject({
        type: 'todo_list',
        todos: [],
      });
      expectSessionFileWrite(expect.stringContaining('"todos"'));
      expect(mockConfig.setActiveTodoReminder).toHaveBeenCalledWith(
        'todo-prompt',
        undefined,
      );
    });

    /** A validation hook blocked: nothing is written and `message` surfaces. */
    /** 日本語: 検証フックがブロックした場合の確認。何も書き込まれず、`message` がモデルと表示の両方に出る。 */
    function expectBlocked(result: ToolResult, message: string): void {
      expect(mockAtomicWrite).not.toHaveBeenCalled();
      expect(result.llmContent).toContain(message);
      expect(result.returnDisplay).toBe(message);
    }

    // 【補足】新規作成された ToDo ごとに検証フェーズのフックが呼ばれ、block なら書き込みを中止する。
    it('should block todo creation when validation hook returns block', async () => {
      const hooks = withHooks(
        vi.fn().mockResolvedValue(hookResult('block', 'Creation denied')),
      );
      const params = { todos: [todo('1', 'Task 1', 'pending')] };
      noTodoFile();

      const result = await run(params);

      expect(hooks.fireTodoCreatedEvent).toHaveBeenCalledWith(
        '1',
        'Task 1',
        'pending',
        params.todos,
        HookPhase.Validation,
        mockAbortSignal,
      );
      expectBlocked(result, 'Todo creation blocked: Creation denied');
    });

    // 【補足】in_progress → completed になった ToDo について完了フックが呼ばれる（第 3 引数は変更前の状態）。
    it('should block todo completion when validation hook returns block', async () => {
      const hooks = withHooks(
        vi.fn(),
        vi.fn().mockResolvedValue(hookResult('block', 'Completion denied')),
      );
      const params = { todos: [todo('1', 'Task 1', 'completed')] };
      storedTodos({ todos: [todo('1', 'Task 1', 'in_progress')] });

      const result = await run(params);

      expect(hooks.fireTodoCompletedEvent).toHaveBeenCalledWith(
        '1',
        'Task 1',
        'in_progress',
        params.todos,
        HookPhase.Validation,
        mockAbortSignal,
      );
      expectBlocked(result, 'Todo completion blocked: Completion denied');
    });

    // 【補足】書き込み後（PostWrite）フェーズのフックが block を返しても、すでに保存済みなので無視して成功扱いにする。
    // toHaveBeenNthCalledWith(n, ...) は「n 回目の呼び出し引数」を検査する。
    it('should ignore postWrite block decisions after persistence', async () => {
      const hooks = withHooks(
        vi
          .fn()
          .mockResolvedValueOnce(hookResult('allow'))
          .mockResolvedValueOnce(hookResult('block', 'Ignored after write')),
      );
      const params = { todos: [todo('1', 'Task 1', 'pending')] };
      noTodoFile();
      writesSucceed();

      const result = await run(params);

      const args = (phase: HookPhase) =>
        [
          '1',
          'Task 1',
          'pending',
          params.todos,
          phase,
          mockAbortSignal,
        ] as const;
      expect(mockAtomicWrite).toHaveBeenCalled();
      expect(hooks.fireTodoCreatedEvent).toHaveBeenNthCalledWith(
        1,
        ...args(HookPhase.Validation),
      );
      expect(hooks.fireTodoCreatedEvent).toHaveBeenNthCalledWith(
        2,
        ...args(HookPhase.PostWrite),
      );
      expect(result.llmContent).toContain(MODIFIED);
    });

    it('should dispatch post-write completion hooks sequentially in list order for a batched completion', async () => {
      // Regression: a single todo_write can complete several items at once,
      // and post-write TodoCompleted hooks run side effects. They must fire one
      // at a time, in list order, so a shared stateful/external-sync hook
      // can't interleave across sibling items. (Promise.all would overlap.)
      //
      // 日本語
      // 回帰テスト: 1 回の todo_write で複数の項目を一度に完了できるが、書き込み後の TodoCompleted フックは
      // 副作用を実行する。状態を持つ／外部同期する共有フックが兄弟項目の間で交互に実行されないよう、
      // フックはリスト順に 1 つずつ発火しなければならない（Promise.all だと重なってしまう）。
      // 【補足】activePostWrite で「同時に実行中の数」を数え、その最大値が 1 であることで逐次実行を確認する。
      const allow = hookResult('allow', undefined, 1);
      const postWriteOrder: string[] = [];
      let activePostWrite = 0;
      let maxConcurrentPostWrite = 0;
      withHooks(
        vi.fn().mockResolvedValue(allow),
        vi
          .fn()
          .mockImplementation(
            async (
              id: string,
              _content: string,
              _previousStatus: string,
              _todos: TodoItem[],
              phase: HookPhase,
            ) => {
              if (phase === HookPhase.PostWrite) {
                activePostWrite++;
                maxConcurrentPostWrite = Math.max(
                  maxConcurrentPostWrite,
                  activePostWrite,
                );
                // Yield to the event loop so overlapping dispatch would be
                // observable as maxConcurrentPostWrite > 1.
                // 日本語: イベントループに制御を返し、もし重なって実行されていれば maxConcurrentPostWrite > 1 として観測できるようにする。
                await new Promise((resolve) => setTimeout(resolve, 5));
                postWriteOrder.push(id);
                activePostWrite--;
              }
              return allow;
            },
          ),
      );
      storedTodos({
        todos: [
          todo('1', 'Task 1', 'in_progress'),
          todo('2', 'Task 2', 'in_progress'),
        ],
      });
      mockAtomicWrite.mockResolvedValue(undefined);

      const result = await run({
        todos: [
          todo('1', 'Task 1', 'completed'),
          todo('2', 'Task 2', 'completed'),
        ],
      });

      expect(result.llmContent).toContain(MODIFIED);
      // Both completions ran their post-write side effects, in list order, and
      // never overlapped.
      // 日本語: 両方の完了で書き込み後の副作用が、リスト順に、重なることなく実行された。
      expect(postWriteOrder).toEqual(['1', '2']);
      expect(maxConcurrentPostWrite).toBe(1);
    });

    // 【補足】作成時の検証フックは並行に呼ばれる（1 件目が遅くても 2 件目のフックが呼ばれる）。
    // どれか 1 つが block なら、他の結果を待った上で書き込みをせずに中止する。
    // vi.waitFor は条件が満たされるまで繰り返し待つ。releaseSlowHook で 1 件目の Promise を後から解決する。
    it('should validate created todos concurrently and stop before writing when one blocks', async () => {
      let releaseSlowHook: (() => void) | undefined;
      const slowValidation = new Promise<AggregatedHookResult>((resolve) => {
        releaseSlowHook = () => resolve(hookResult('allow'));
      });
      const hooks = withHooks(
        vi
          .fn()
          .mockImplementationOnce(() => slowValidation)
          .mockResolvedValueOnce(hookResult('block', 'Second todo denied')),
      );
      noTodoFile();

      const executionPromise = run({
        todos: [todo('1', 'Task 1', 'pending'), todo('2', 'Task 2', 'pending')],
      });

      await vi.waitFor(() => {
        expect(hooks.fireTodoCreatedEvent).toHaveBeenCalledTimes(2);
      });

      releaseSlowHook?.();
      const result = await executionPromise;

      expect(mockAtomicWrite).not.toHaveBeenCalled();
      expect(result.llmContent).toContain(
        'Todo creation blocked: Second todo denied',
      );
    });

    // 【補足】保存後のフックが例外（タイムアウト等）で失敗しても、保存は済んでいるので成功を返し、
    // 「保存は成功したがフックが失敗した」ことをモデルに併記する。
    it('should report success when postWrite hooks fail after persistence', async () => {
      withHooks(
        vi
          .fn()
          .mockResolvedValueOnce(hookResult('allow'))
          .mockRejectedValueOnce(new Error('Hook timeout')),
      );
      const params = { todos: [todo('1', 'Task 1', 'pending')] };
      noTodoFile();
      writesSucceed();

      const result = await run(params);

      expect(mockAtomicWrite).toHaveBeenCalled();
      expect(result.llmContent).toContain(MODIFIED);
      expect(result.llmContent).toContain(
        'Todos were persisted successfully, but post-write hooks failed with error: Hook timeout.',
      );
      expect(result.returnDisplay).toMatchObject({
        type: 'todo_list',
        todos: params.todos,
      });
    });

    // 【補足】作成（TodoCreated）の書き込み後フックが、保存後に両項目とも開始・完了することを確認する。
    // 【注意: 実装との差異】テスト名は「並行に（concurrently）」だが、検査しているのは開始順と完了数だけで、
    // 実際に同時実行されたかは確認していない。上の完了フックのテストは逐次実行を要求している。
    it('should run postWrite hooks concurrently after persistence', async () => {
      let postWriteReleaseCount = 0;
      const postWriteStarted: string[] = [];
      const validationAllow = hookResult('allow');
      withHooks(
        vi
          .fn()
          .mockImplementation((id, _content, _status, _allTodos, phase) => {
            if (phase === HookPhase.Validation) {
              return Promise.resolve(validationAllow);
            }

            postWriteStarted.push(id as string);
            return new Promise<AggregatedHookResult>((resolve) => {
              setTimeout(() => {
                postWriteReleaseCount += 1;
                resolve(hookResult('allow'));
              }, 0);
            });
          }),
      );
      noTodoFile();
      writesSucceed();

      const result = await run({
        todos: [todo('1', 'Task 1', 'pending'), todo('2', 'Task 2', 'pending')],
      });

      expect(mockAtomicWrite).toHaveBeenCalled();
      expect(postWriteStarted).toEqual(['1', '2']);
      expect(postWriteReleaseCount).toBe(2);
      expect(result.llmContent).toContain(MODIFIED);
    });
  });

  // 【補足】ツールの名前・表示名・種別（kind）・説明文・スキーマの固定テスト。
  // 説明文はモデルへのツール使用ガイドなので、「単純な作業には使わない」等の方針が消えたり、
  // 古い文言（迷ったら使え）が復活したりしないことを確認する。
  describe('tool properties', () => {
    it('should have correct tool name', () => {
      expect(TodoWriteTool.Name).toBe('todo_write');
      expect(tool.name).toBe('todo_write');
    });

    it('should have correct display name', () => {
      expect(tool.displayName).toBe('TodoList');
    });

    it('should have correct kind', () => {
      expect(tool.kind).toBe('think');
    });

    it('should describe selective, outcome-oriented task tracking', () => {
      expect(tool.description).toContain('complex, ambiguous, or multi-phase');
      expect(tool.description).toContain(
        'Do not use it for simple or single-step work',
      );
      expect(tool.description).toContain(
        'unless the user explicitly requests a todo list',
      );
      expect(tool.description).toContain('short and outcome-oriented');
      expect(tool.description).toContain(
        'Do not create a separate todo for every error, file, command, or minor edit',
      );
      expect(tool.description).not.toContain(
        'After receiving new instructions',
      );
      expect(tool.description).not.toContain('When in doubt, use this tool');
    });

    it('should have schema with required properties', () => {
      const schema = tool.schema;
      expect(schema.name).toBe('todo_write');
      expect(schema.parametersJsonSchema).toHaveProperty('properties.todos');
      expect(schema.parametersJsonSchema).not.toHaveProperty(
        'properties.merge',
      );
    });
  });

  // 【補足】getDescription は承認 UI などに出す操作の要約。ファイルの有無で「作成」か「更新」かを変える。
  describe('getDescription', () => {
    it('should return "Create todos" when no todos file exists', () => {
      // Mock existsSync to return false (file doesn't exist)
      // 日本語: existsSync が false（ファイルが存在しない）を返すようにモックする。
      mockFsSync.existsSync.mockReturnValue(false);

      const invocation = tool.build({
        todos: [todo('1', 'Test todo', 'pending')],
      });
      expect(invocation.getDescription()).toBe('Create todos');
    });

    it('should return "Update todos" when todos file exists', () => {
      // Mock existsSync to return true (file exists)
      // 日本語: existsSync が true（ファイルが存在する）を返すようにモックする。
      mockFsSync.existsSync.mockReturnValue(true);

      const invocation = tool.build({
        todos: [todo('1', 'Updated todo', 'completed')],
      });
      expect(invocation.getDescription()).toBe('Update todos');
    });
  });
});

// 【補足】ToDo ファイルの保存先ディレクトリの決定テスト。優先順位は
// Storage.setRuntimeBaseDir() の指定 → 環境変数 QWEN_RUNTIME_DIR → 既定の ~/.qwen。
// テスト間で環境変数やグローバル設定が漏れないよう、beforeEach/afterEach で元に戻す。
describe('TodoWriteTool – runtime output directory', () => {
  let tool: TodoWriteTool;
  let mockAbortSignal: AbortSignal;
  let mockConfig: Config;
  const originalRuntimeEnv = process.env['QWEN_RUNTIME_DIR'];

  /** Writes a one-item list to a fresh todo file; returns the write path. */
  /** 日本語: 新規の ToDo ファイルに 1 件のリストを書き込み、書き込み先のパスを返す。 */
  async function writePath(): Promise<string> {
    noTodoFile();
    writesSucceed();
    await tool
      .build({ todos: [todo('1', 'Task 1', 'pending')] })
      .execute(mockAbortSignal);
    return mockAtomicWrite.mock.calls[0]?.[0] as string;
  }

  beforeEach(() => {
    mockConfig = {
      getSessionId: () => 'runtime-session',
      getHookSystem: () => undefined,
    } as unknown as Config;
    tool = new TodoWriteTool(mockConfig);
    mockAbortSignal = new AbortController().signal;
    Storage.setRuntimeBaseDir(null);
    delete process.env['QWEN_RUNTIME_DIR'];
    vi.clearAllMocks();
  });

  afterEach(() => {
    Storage.setRuntimeBaseDir(null);
    if (originalRuntimeEnv !== undefined) {
      process.env['QWEN_RUNTIME_DIR'] = originalRuntimeEnv;
    } else {
      delete process.env['QWEN_RUNTIME_DIR'];
    }
    vi.restoreAllMocks();
  });

  it('should write todos to custom runtime dir when setRuntimeBaseDir is set', async () => {
    const customRuntimeDir = path.resolve('custom', 'runtime');
    Storage.setRuntimeBaseDir(customRuntimeDir);

    // Verify the file path starts with the custom runtime dir
    // 日本語: ファイルパスがカスタムのランタイムディレクトリで始まることを確認する。
    const writtenPath = await writePath();
    expect(writtenPath).toContain(path.join(customRuntimeDir, 'todos'));
    expect(writtenPath).toContain('runtime-session.json');
  });

  it('should write todos to env var dir when QWEN_RUNTIME_DIR is set', async () => {
    const envRuntimeDir = path.resolve('env', 'runtime');
    process.env['QWEN_RUNTIME_DIR'] = envRuntimeDir;

    expect(await writePath()).toContain(path.join(envRuntimeDir, 'todos'));
  });

  it('should use default ~/.qwen path when no custom dir is configured', async () => {
    expect(await writePath()).toContain(path.join('.qwen', 'todos'));
  });

  it('should check file existence in custom runtime dir for getDescription', () => {
    const customRuntimeDir = path.resolve('custom', 'runtime');
    Storage.setRuntimeBaseDir(customRuntimeDir);
    mockFsSync.existsSync.mockReturnValue(false);

    const invocation = tool.build({ todos: [todo('1', 'Task', 'pending')] });

    // Verify existsSync was called with a path under the custom dir
    // 日本語: existsSync がカスタムディレクトリ配下のパスで呼ばれたことを確認する。
    // 【補足】ファイルの有無の確認は build() 時点（invocation 生成時）に行われる。
    const checkedPath = mockFsSync.existsSync.mock.calls[0]?.[0] as string;
    expect(checkedPath).toContain(path.join(customRuntimeDir, 'todos'));
    expect(invocation.getDescription()).toBe('Create todos');
  });

  // 【補足】listTodoSessions() は todos ディレクトリ内の *.json からセッション ID 一覧を返す（.json 以外は無視）。
  it('should list todo sessions from custom runtime dir', async () => {
    const customRuntimeDir = path.resolve('custom', 'runtime');
    Storage.setRuntimeBaseDir(customRuntimeDir);
    mockFs.readdir.mockResolvedValue([
      'a.json',
      'b.json',
      'README.md',
    ] as never);

    const sessions = await listTodoSessions();

    expect(mockFs.readdir).toHaveBeenCalledWith(
      path.join(customRuntimeDir, 'todos'),
    );
    expect(sessions).toEqual(['a', 'b']);
  });
});
