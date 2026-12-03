/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: todo_write ツール（タスクリスト管理ツール）の有効／無効の切り替えを検証する統合テスト。
// todo_write は既定で無効（設定 tools.todoWrite.enabled: true で有効化）であり、
// - 無効時: モデルへ送るツール宣言にもシステムプロンプトにも現れず、無理に呼ばれても「disabled by default」エラーになる
// - 有効時: ツールとして宣言され、システムプロンプトに「# Task Management」節が入り、実際に実行される
// ことを確認する。前半 2 つは偽 OpenAI サーバー（runForcedToolCallScenario）でツール呼び出しを強制し、
// 最後の 1 つは実モデルに自然言語で依頼する。
import { afterEach, describe, it, expect, vi } from 'vitest';
import {
  runForcedToolCallScenario,
  TestRig,
  printDebugInfo,
  validateModelOutput,
} from '../test-helper.js';
import { fakeToolCall } from '../fake-openai-server.js';

// 【補足】偽サーバーに「最初のストリーミング応答で todo_write を呼ぶ → 次で 'done' と答える」動作をさせて CLI を実行し、
// CLI がサーバーへ送ったリクエスト本文の配列を返す（runForcedToolCallScenario は integration-tests/test-helper.ts）。
async function runForcedTodoCall(rig: TestRig) {
  return runForcedToolCallScenario({
    rig,
    toolCall: fakeToolCall('todo_write', {
      todos: [{ id: '1', content: 'Verify Todo', status: 'pending' }],
    }),
    prompt: 'Complete the requested action.',
    finalResponse: 'done',
  });
}

// 【補足】リクエスト配列から検証に必要な情報を取り出す:
// - tools: 最初のリクエストで宣言されたツール一覧
// - baseSystemPrompt: システムプロンプトのうち、最初の区切り（\n\n---\n\n）より前の基本部分
// - toolResultRequest: ツール結果を載せた 2 回目のリクエスト全体（JSON 文字列）
// - toolResult: 全リクエスト中の role: 'tool' メッセージの内容を連結したもの
function inspectTodoRequests(requests: Array<Record<string, unknown>>) {
  const initialRequest = requests[0];
  const tools = (initialRequest?.['tools'] ?? []) as Array<{
    function?: { name?: string };
  }>;
  const systemMessage = (
    (initialRequest?.['messages'] ?? []) as Array<{
      role?: string;
      content?: unknown;
    }>
  ).find(({ role }) => role === 'system');
  const toolResult = requests
    .flatMap(
      (request) =>
        (request?.['messages'] ?? []) as Array<{
          role?: string;
          content?: unknown;
        }>,
    )
    .filter(({ role }) => role === 'tool')
    .map(({ content }) => JSON.stringify(content))
    .join('\n');
  return {
    tools,
    baseSystemPrompt: String(systemMessage?.content).split('\n\n---\n\n', 1)[0],
    toolResultRequest: JSON.stringify(requests[1]),
    toolResult,
  };
}

describe('todo_write', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('should not declare todo_write by default', async () => {
    // 【補足】既定（設定なし）では todo_write がツール一覧・システムプロンプト・他ツールの説明文のいずれにも現れず、
    // 強制的に呼ばせた場合はツール結果に「既定で無効」「tools.todoWrite.enabled」を含む案内が返ることを検証する。
    const rig = new TestRig();
    await rig.setup('should not declare todo_write by default');

    const requests = await runForcedTodoCall(rig);
    const { tools, baseSystemPrompt, toolResultRequest } =
      inspectTodoRequests(requests);
    const toolDescriptionsWithTodo = tools
      .filter((tool) => JSON.stringify(tool).includes('todo_write'))
      .map((tool) => tool.function?.name);

    expect(tools.map((tool) => tool.function?.name)).not.toContain(
      'todo_write',
    );
    expect(baseSystemPrompt).not.toContain('todo_write');
    expect(toolDescriptionsWithTodo).toEqual([]);
    expect(requests.length).toBeGreaterThanOrEqual(2);
    expect(toolResultRequest).toContain('disabled by default');
    expect(toolResultRequest).toContain('tools.todoWrite.enabled');
  });

  it('should declare and execute todo_write when enabled', async () => {
    // 【補足】設定で有効化すると、ツールとして宣言され、システムプロンプトにタスク管理の節が入り、
    // 実行結果に渡した内容（'Verify Todo'）が返ることを検証する。
    const rig = new TestRig();
    await rig.setup('should declare and execute todo_write when enabled', {
      settings: { tools: { todoWrite: { enabled: true } } },
    });

    const requests = await runForcedTodoCall(rig);
    const { tools, baseSystemPrompt, toolResult } =
      inspectTodoRequests(requests);

    expect(tools.map((tool) => tool.function?.name)).toContain('todo_write');
    expect(baseSystemPrompt).toContain('# Task Management');
    expect(toolResult).toContain('Verify Todo');
    expect(toolResult).not.toContain('disabled by default');
  });

  it('should be able to create and manage a todo list', async () => {
    // 【補足】実モデルに 3 つのタスクを持つ todo リストの作成を依頼し、todo_write が呼ばれ、
    // 引数の todos が id / content / 許可された status を持つ 3 件以上の配列であることを検証する。
    const rig = new TestRig();
    await rig.setup('should be able to create and manage a todo list', {
      settings: { tools: { todoWrite: { enabled: true } } },
    });

    const prompt = `Please create a todo list with these three simple tasks:
1. Buy milk
2. Walk the dog  
3. Read a book

Use the todo_write tool to create this list.`;

    const result = await rig.run(prompt);

    const foundToolCall = await rig.waitForToolCall('todo_write');

    // Add debugging information
    // デバッグ情報を追加する
    if (!foundToolCall) {
      printDebugInfo(rig, result);
    }

    expect(
      foundToolCall,
      'Expected to find a todo_write tool call',
    ).toBeTruthy();

    // Validate model output - will throw if no output
    // モデル出力を検証する（出力が無ければ例外を投げる）
    validateModelOutput(result, null, 'Todo write test');

    // Check that the tool was called with the right parameters
    // ツールが正しいパラメータで呼ばれたことを確認する
    const toolLogs = rig.readToolLogs();
    const todoWriteCalls = toolLogs.filter(
      (t) => t.toolRequest.name === 'todo_write',
    );

    expect(todoWriteCalls.length).toBeGreaterThan(0);

    // Parse the arguments to verify they contain our tasks
    // 引数を解析し、依頼したタスクが含まれていることを確認する
    const todoArgs = JSON.parse(todoWriteCalls[0].toolRequest.args ?? '{}');

    expect(todoArgs.todos).toBeDefined();
    expect(Array.isArray(todoArgs.todos)).toBe(true);
    expect(todoArgs.todos.length).toBeGreaterThanOrEqual(3);

    // Check that all todos have the correct structure
    // すべての todo が正しい構造を持つことを確認する
    for (const todo of todoArgs.todos) {
      expect(todo.id).toBeDefined();
      expect(todo.content).toBeDefined();
      expect(['pending', 'in_progress', 'completed', 'cancelled']).toContain(
        todo.status,
      );
    }

    // Log success info if verbose
    // VERBOSE 指定時は成功情報をログ出力する
    if (process.env['VERBOSE'] === 'true') {
      console.log('Todo list created successfully');
      console.log(`Created ${todoArgs.todos.length} todos`);
    }
  });
});
