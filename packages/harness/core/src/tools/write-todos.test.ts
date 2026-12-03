/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { WriteTodosTool, type WriteTodosToolParams } from './write-todos.js';

// 【補足】このファイルの役割: WriteTodosTool（LLM が作業の TODO リストを書き換えるためのツール、
// ツール名 TodoWrite）の単体テスト。対象は packages/harness/core/src/tools/write-todos.ts。
// LLM は引数を崩した形（JSON 文字列化された配列、`content` という別名、未知のキー）で
// 送ってくることがあるため、validateToolParams() はそれらを正規化（sanitize）したうえで
// スキーマ検証し、LLM が読んで自己修正できる分かりやすいエラー文に変換する。
// ここでは (1) 正規化と検証エラー文、(2) 実行結果として LLM に返す文字列と UI 表示用データ を固定する。
// 【補足】`as unknown as WriteTodosToolParams` は型チェックを意図的にすり抜けるための二段キャスト。
// 型に合わない「壊れた入力」を作るためにテストで多用している（Java の無理なキャストに相当）。

describe('WriteTodosTool', () => {
  const tool = new WriteTodosTool();
  // 【補足】中断されることのない AbortSignal。execute() の引数として必須なので形式的に渡す。
  const signal = new AbortController().signal;

  // 【補足】パラメータの正規化と検証。validateToolParams() は params を「その場で書き換える」
  // （破壊的変更）点に注意。テストは書き換え後の params.todos も確認している。
  describe('validation', () => {
    it('should not throw for valid parameters', async () => {
      const params: WriteTodosToolParams = {
        todos: [
          { description: 'Task 1', status: 'pending' },
          { description: 'Task 2', status: 'in_progress' },
          { description: 'Task 3', status: 'completed' },
          { description: 'Task 4', status: 'blocked' },
        ],
      };
      await expect(tool.buildAndExecute(params, signal)).resolves.toBeDefined();
    });

    it('should not throw for an empty list', async () => {
      const params: WriteTodosToolParams = {
        todos: [],
      };
      await expect(tool.buildAndExecute(params, signal)).resolves.toBeDefined();
    });

    // 【補足】モデルによっては配列を JSON 文字列で送ってくる。coerceContainerArgsToSchema() が
    // スキーマ（todos は array）に合わせてパースし、params.todos を配列に書き戻すことを確認する。
    it('should accept a JSON string todos array and write back an array', () => {
      const params = {
        todos: JSON.stringify([
          { description: 'Task 1', status: 'pending' },
          { description: 'Task 2', status: 'in_progress' },
        ]),
      } as unknown as WriteTodosToolParams;

      expect(tool.validateToolParams(params)).toBeNull();
      expect(params.todos).toEqual([
        { description: 'Task 1', status: 'pending' },
        { description: 'Task 2', status: 'in_progress' },
      ]);
    });

    // 【補足】他ツール由来の `activeForm` フィールドは許可キー外なので捨てられる。
    // ただし元のオブジェクト（originalTodo）は変更せず、新しいオブジェクトに詰め替えていることも確認する。
    it('should drop activeForm from todo items before validation', () => {
      const originalTodo = {
        description: 'Task 1',
        status: 'pending',
        activeForm: 'Working on task 1',
      };
      const params = {
        todos: [originalTodo],
      } as unknown as WriteTodosToolParams;

      expect(tool.validateToolParams(params)).toBeNull();
      expect(params.todos).toEqual([
        { description: 'Task 1', status: 'pending' },
      ]);
      expect(originalTodo).toEqual({
        description: 'Task 1',
        status: 'pending',
        activeForm: 'Working on task 1',
      });
    });

    it('should drop activeForm from JSON string todos after container coercion', () => {
      const params = {
        todos: JSON.stringify([
          {
            description: 'Task 1',
            status: 'pending',
            activeForm: 'Working on task 1',
          },
        ]),
      } as unknown as WriteTodosToolParams;

      expect(tool.validateToolParams(params)).toBeNull();
      expect(params.todos).toEqual([
        { description: 'Task 1', status: 'pending' },
      ]);
    });

    // 【補足】`content` は `description` の別名（alias）として受け付ける。
    // description が無いときだけ content を description に移し、両方あれば description を優先する。
    it('should map content to description in JSON string todos', () => {
      const params = {
        todos: JSON.stringify([{ content: 'Task 1', status: 'pending' }]),
      } as unknown as WriteTodosToolParams;

      expect(tool.validateToolParams(params)).toBeNull();
      expect(params.todos).toEqual([
        { description: 'Task 1', status: 'pending' },
      ]);
    });

    it('should map content to description when description is missing', () => {
      const params = {
        todos: [{ content: 'Task 1', status: 'pending' }],
      } as unknown as WriteTodosToolParams;

      expect(tool.validateToolParams(params)).toBeNull();
      expect(params.todos).toEqual([
        { description: 'Task 1', status: 'pending' },
      ]);
    });

    it('should preserve description when both description and content are present', () => {
      const params = {
        todos: [
          {
            description: 'Preferred task',
            content: 'Fallback task',
            status: 'pending',
          },
        ],
      } as unknown as WriteTodosToolParams;

      expect(tool.validateToolParams(params)).toBeNull();
      expect(params.todos).toEqual([
        { description: 'Preferred task', status: 'pending' },
      ]);
    });

    // 【補足】未知のキー（priority など）はエラーにせず黙って捨てる。LLM の余計な付加情報で失敗させないため。
    it('should drop unknown todo item fields', () => {
      const params = {
        todos: [
          {
            description: 'Task 1',
            status: 'pending',
            priority: 'high',
          },
        ],
      } as unknown as WriteTodosToolParams;

      expect(tool.validateToolParams(params)).toBeNull();
      expect(params.todos).toEqual([
        { description: 'Task 1', status: 'pending' },
      ]);
    });

    // 【補足】以下はスキーマ検証の生エラー（例: "params/todos/0/status must be equal to one of ..."）が
    // humanizeTodoWriteError() で LLM 向けの読みやすい文（使える値の一覧つき）に変換されることを確認する。
    it('should return a readable status enum error', () => {
      const params = {
        todos: [{ description: 'Task 1', status: 'doing' }],
      } as unknown as WriteTodosToolParams;

      expect(tool.validateToolParams(params)).toBe(
        'Invalid TodoWrite `status`. Use one of: pending, in_progress, completed, cancelled, blocked.',
      );
    });

    it('should return a readable missing description error', () => {
      const params = {
        todos: [{ status: 'pending' }],
      } as unknown as WriteTodosToolParams;

      expect(tool.validateToolParams(params)).toContain(
        'Each TodoWrite item requires a non-empty `description` string.',
      );
    });

    it('should return a readable missing status error', () => {
      const params = {
        todos: [{ description: 'Task 1' }],
      } as unknown as WriteTodosToolParams;

      expect(tool.validateToolParams(params)).toContain(
        'Each TodoWrite item requires `status` with one of: pending, in_progress, completed, cancelled, blocked.',
      );
    });

    it('should return a readable top-level extra key error', () => {
      const params = {
        todos: [{ description: 'Task 1', status: 'pending' }],
        notes: 'not supported',
      } as unknown as WriteTodosToolParams;

      expect(tool.validateToolParams(params)).toContain(
        'TodoWrite parameters only accept a top-level `todos` field.',
      );
    });

    // 【補足】ここからは buildAndExecute()（検証 → 実行を一括で行う）経由で、検証エラーが例外として
    // 投げられることを確認する。description が空白だけ・in_progress が 2 件以上なども不正。
    it('should throw an error if todos is not an array', async () => {
      const params = {
        todos: 'not-an-array',
      } as unknown as WriteTodosToolParams;
      await expect(tool.buildAndExecute(params, signal)).rejects.toThrow(
        'TodoWrite expected `todos` to be an array of todo objects.',
      );
    });

    it('should throw an error if a todo item is not an object', async () => {
      const params = {
        todos: ['not-an-object'],
      } as unknown as WriteTodosToolParams;
      await expect(tool.buildAndExecute(params, signal)).rejects.toThrow(
        'Each TodoWrite item must be an object with `description` and `status`.',
      );
    });

    it('should throw an error if a todo description is missing or empty', async () => {
      const params: WriteTodosToolParams = {
        todos: [{ description: '  ', status: 'pending' }],
      };
      await expect(tool.buildAndExecute(params, signal)).rejects.toThrow(
        'Each TodoWrite item requires a non-empty `description` string.',
      );
    });

    it('should throw an error if a todo status is invalid', async () => {
      const params = {
        todos: [{ description: 'Task 1', status: 'invalid-status' }],
      } as unknown as WriteTodosToolParams;
      await expect(tool.buildAndExecute(params, signal)).rejects.toThrow(
        'Invalid TodoWrite `status`. Use one of: pending, in_progress, completed, cancelled, blocked.',
      );
    });

    // 【補足】同時に進行中にできるタスクは 1 件だけ、という運用ルールを検証で強制している。
    it('should throw an error if more than one task is in_progress', async () => {
      const params: WriteTodosToolParams = {
        todos: [
          { description: 'Task 1', status: 'in_progress' },
          { description: 'Task 2', status: 'in_progress' },
        ],
      };
      await expect(tool.buildAndExecute(params, signal)).rejects.toThrow(
        'Invalid parameters: Only one task can be "in_progress" at a time. Set the other active tasks to pending or blocked.',
      );
    });
  });

  // 【補足】実行結果の検証。llmContent は LLM に返す文字列、returnDisplay は UI 表示用、
  // toolUseResult は履歴保存などで使う構造化データ。
  describe('execute', () => {
    it('should return a success message for clearing the list', async () => {
      const params: WriteTodosToolParams = {
        todos: [],
      };
      const result = await tool.buildAndExecute(params, signal);
      expect(result.llmContent).toBe('Successfully cleared the todo list.');
      expect(result.returnDisplay).toEqual({ todos: [] });
    });

    it('should return a formatted todo list on success', async () => {
      const params: WriteTodosToolParams = {
        todos: [
          { description: 'First task', status: 'completed' },
          { description: 'Second task', status: 'in_progress' },
          { description: 'Third task', status: 'pending' },
          { description: 'Fourth task', status: 'blocked' },
        ],
      };
      const result = await tool.buildAndExecute(params, signal);
      const expectedOutput = `Successfully updated the todo list. The current list is now:
1. [completed] First task
2. [in_progress] Second task
3. [pending] Third task
4. [blocked] Fourth task`;
      expect(result.llmContent).toBe(expectedOutput);
      expect(result.returnDisplay).toEqual(params);
    });

    // 【補足】全件 completed ならリストを空にして保存する。終わったリストがリマインダーとして
    // 何度も LLM に表示され続けるのを防ぐため（write-todos.ts の execute() 参照）。
    it('should persist the cleared todo list when all tasks are completed', async () => {
      const params: WriteTodosToolParams = {
        todos: [
          { description: 'First task', status: 'completed' },
          { description: 'Second task', status: 'completed' },
        ],
      };
      const result = await tool.buildAndExecute(params, signal);
      expect(result.llmContent).toBe(
        'All tasks completed. Todo list has been cleared.',
      );
      expect(result.returnDisplay).toEqual({ todos: [] });
      expect(result.toolUseResult).toEqual({
        oldTodos: [],
        newTodos: [],
      });
    });
  });
});
