/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: PlanEmitter（./PlanEmitter.ts）の単体テスト。
// PlanEmitter は TODO ツール（todo_write）の結果を ACP の `plan` 更新に変換して送る
// emitPlan() と、ツール結果表示（resultDisplay）や引数から TODO 一覧を取り出す
// extractPlan() を持つ。実際の変換ロジックは @qwen-code/acp-bridge/transcriptReplay に
// あり、ここではその結果が ACP フレームとして期待どおりの形になるかを確認する。
// 主な利用元: Session.ts と tool-call-emitter.ts（TODO ツール完了時に plan を送る）。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PlanEmitter } from './PlanEmitter.js';
import type { SessionContext, TodoItem } from '../types.js';
import type { Config } from '@qwen-code/qwen-code-core';

describe('PlanEmitter', () => {
  let mockContext: SessionContext;
  let sendUpdateSpy: ReturnType<typeof vi.fn>;
  let emitter: PlanEmitter;

  beforeEach(() => {
    sendUpdateSpy = vi.fn().mockResolvedValue(undefined);
    mockContext = {
      sessionId: 'test-session-id',
      config: {} as Config,
      sendUpdate: sendUpdateSpy,
    };
    emitter = new PlanEmitter(mockContext);
  });

  // 【補足】emitPlan: TODO 一覧を ACP の plan エントリ（content / priority / status）へ変換して送る。
  // TODO の id は ACP 標準に欄が無いので各エントリの `_meta.qwenTodo.id` に、プラン ID・
  // セッションワークフロー判定・元ツール呼び出し ID はフレーム全体の `_meta` に載る。
  describe('emitPlan', () => {
    // 【補足】planId / sessionWorkflow / sourceCallId をすべて渡したときのフル形式を完全一致で検証する。
    it('should send plan update with converted todo entries', async () => {
      const todos: TodoItem[] = [
        { id: '1', content: 'First task', status: 'pending' },
        { id: '2', content: 'Second task', status: 'in_progress' },
        { id: '3', content: 'Third task', status: 'completed' },
      ];

      await emitter.emitPlan(
        { planId: 'plan-1', sessionWorkflow: true, todos },
        'call-1',
      );

      expect(sendUpdateSpy).toHaveBeenCalledTimes(1);
      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'plan',
        entries: [
          {
            content: 'First task',
            priority: 'medium',
            status: 'pending',
            _meta: { qwenTodo: { id: '1' } },
          },
          {
            content: 'Second task',
            priority: 'medium',
            status: 'in_progress',
            _meta: { qwenTodo: { id: '2' } },
          },
          {
            content: 'Third task',
            priority: 'medium',
            status: 'completed',
            _meta: { qwenTodo: { id: '3' } },
          },
        ],
        _meta: {
          qwenSessionWorkflow: true,
          qwenTodoPlan: { id: 'plan-1' },
          qwenTranscript: { planToolCallId: 'call-1' },
        },
      });
    });

    // 【補足】TODO が空でも plan フレームは送られる（クライアントの表示をクリアするため）。
    // 付加情報が何も無いので `_meta` キー自体が付かない。
    it('should handle empty todos array', async () => {
      await emitter.emitPlan({ todos: [] });

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'plan',
        entries: [],
      });
    });

    it('omits _meta.stats when the context has no cumulative usage', async () => {
      await emitter.emitPlan({
        todos: [{ id: '1', content: 'Task', status: 'pending' }],
      });

      const update = sendUpdateSpy.mock.calls[0][0];
      expect(update['_meta']).toBeUndefined();
    });

    // 【補足】ctx.cumulativeUsage があれば、その時点の累計を `_meta.stats` に刻む。web-shell は
    // 連続する plan の stats の差分を取り、TODO タスクごとのトークン数・API 時間を算出する。
    // そのため送信後に累計が進んでも、送った値が変わらない（コピーである）ことが重要。
    it('stamps a copy of the cumulative usage on _meta.stats when present', async () => {
      const cumulativeUsage = {
        promptTokens: 100,
        cachedTokens: 10,
        candidateTokens: 20,
        apiTimeMs: 500,
      };
      const ctx: SessionContext = {
        sessionId: 'test-session-id',
        config: {} as Config,
        sendUpdate: sendUpdateSpy,
        cumulativeUsage,
      };
      await new PlanEmitter(ctx).emitPlan({
        todos: [{ id: '1', content: 'Task', status: 'completed' }],
      });

      const update = sendUpdateSpy.mock.calls[0][0];
      expect(update['_meta']).toEqual({ stats: { ...cumulativeUsage } });
      // Snapshot is a copy: later accumulation must not mutate what was sent.
      // スナップショットはコピーである: 後続の累積で送信済みの値が書き換わってはならない。
      cumulativeUsage.promptTokens = 999;
      expect(update['_meta'].stats.promptTokens).toBe(100);
    });

    // 【補足】Qwen の TODO には優先度の概念が無いが、ACP の plan エントリでは priority が必須なので
    // 既定値 'medium' が入ることを確認する。
    it('should set default priority to medium for all entries', async () => {
      const todos: TodoItem[] = [
        { id: '1', content: 'Task', status: 'pending' },
      ];

      await emitter.emitPlan({ todos });

      const call = sendUpdateSpy.mock.calls[0][0];
      expect(call.entries[0].priority).toBe('medium');
    });
  });

  // 【補足】extractPlan(resultDisplay, args?): TODO 一覧の抽出。優先順は
  // (1) type 'todo_list' のオブジェクト → (2) その JSON 文字列 → (3) resultDisplay が無いときだけ args.todos。
  // 抽出できなければ null を返し、呼び出し側は plan を送らない。
  describe('extractPlan', () => {
    // 【補足】ツール結果表示がオブジェクトで渡されるケース（ライブ実行時の典型）。
    describe('from resultDisplay object', () => {
      it('should extract todos from valid todo_list object', () => {
        const resultDisplay = {
          type: 'todo_list',
          planId: 'plan-1',
          todos: [
            {
              id: '1',
              content: 'Task 1',
              status: 'pending' as const,
              blockedBy: [],
            },
            { id: '2', content: 'Task 2', status: 'completed' as const },
          ],
        };

        const result = emitter.extractPlan(resultDisplay);

        expect(result).toEqual({
          planId: 'plan-1',
          todos: [
            {
              id: '1',
              content: 'Task 1',
              status: 'pending',
              blockedBy: [],
            },
            { id: '2', content: 'Task 2', status: 'completed' },
          ],
        });
      });

      it('should return null for object without type todo_list', () => {
        const resultDisplay = {
          type: 'other',
          todos: [],
        };

        const result = emitter.extractPlan(resultDisplay);

        expect(result).toBeNull();
      });

      it('should return null for object without todos array', () => {
        const resultDisplay = {
          type: 'todo_list',
          items: [], // wrong key （誤ったキー名。正しくは todos）
        };

        const result = emitter.extractPlan(resultDisplay);

        expect(result).toBeNull();
      });
    });

    // 【補足】resultDisplay が JSON 文字列のケース（保存済み履歴から復元したときなど【推測】）。
    // 不正な JSON は例外を投げずに null になることも確認する。
    describe('from resultDisplay JSON string', () => {
      it('should extract todos from valid JSON string', () => {
        const resultDisplay = JSON.stringify({
          type: 'todo_list',
          todos: [{ id: '1', content: 'Task', status: 'pending' }],
        });

        const result = emitter.extractPlan(resultDisplay);

        expect(result).toEqual({
          todos: [{ id: '1', content: 'Task', status: 'pending' }],
        });
      });

      it('should return null for invalid JSON string', () => {
        const resultDisplay = 'not valid json';

        const result = emitter.extractPlan(resultDisplay);

        expect(result).toBeNull();
      });

      it('should return null for JSON without todo_list type', () => {
        const resultDisplay = JSON.stringify({
          type: 'other',
          data: {},
        });

        const result = emitter.extractPlan(resultDisplay);

        expect(result).toBeNull();
      });
    });

    // 【補足】resultDisplay が null/undefined のとき、ツール呼び出し引数 args.todos を代替の入力元にする。
    // ただし resultDisplay がエラー文字列のとき（ツールが失敗したとき）は args を使わない:
    // 失敗した書き込み内容を「成功したプラン」として表示してしまわないため。
    describe('from args fallback', () => {
      it('should extract todos from args when resultDisplay is null', () => {
        const args = {
          todos: [{ id: '1', content: 'From args', status: 'pending' }],
        };

        const result = emitter.extractPlan(null, args);

        expect(result).toEqual({
          todos: [{ id: '1', content: 'From args', status: 'pending' }],
        });
      });

      it('should extract todos from args when resultDisplay is undefined', () => {
        const args = {
          todos: [{ id: '1', content: 'From args', status: 'pending' }],
        };

        const result = emitter.extractPlan(undefined, args);

        expect(result).toEqual({
          todos: [{ id: '1', content: 'From args', status: 'pending' }],
        });
      });

      it('should prefer resultDisplay over args', () => {
        const resultDisplay = {
          type: 'todo_list',
          todos: [{ id: '1', content: 'From display', status: 'completed' }],
        };
        const args = {
          todos: [{ id: '2', content: 'From args', status: 'pending' }],
        };

        const result = emitter.extractPlan(resultDisplay, args);

        expect(result).toEqual({
          todos: [{ id: '1', content: 'From display', status: 'completed' }],
        });
      });

      it('should not fall back to args when resultDisplay reports an error', () => {
        const result = emitter.extractPlan('Error writing todos: invalid DAG', {
          todos: [{ id: '1', content: 'From args', status: 'pending' }],
        });

        expect(result).toBeNull();
      });

      it('should return null when args has no todos array', () => {
        const args = { other: 'value' };

        const result = emitter.extractPlan(null, args);

        expect(result).toBeNull();
      });

      it('should return null when args.todos is not an array', () => {
        const args = { todos: 'not an array' };

        const result = emitter.extractPlan(null, args);

        expect(result).toBeNull();
      });
    });

    // 【補足】入力が無い・空・type 違いなど、いずれも null を返すべき境界ケース。
    describe('edge cases', () => {
      it('should return null when both resultDisplay and args are undefined', () => {
        const result = emitter.extractPlan(undefined, undefined);

        expect(result).toBeNull();
      });

      it('should return null when resultDisplay is empty object', () => {
        const result = emitter.extractPlan({});

        expect(result).toBeNull();
      });

      it('should handle resultDisplay with todos but wrong type', () => {
        const resultDisplay = {
          type: 'not_todo_list',
          todos: [{ id: '1', content: 'Task', status: 'pending' }],
        };

        const result = emitter.extractPlan(resultDisplay);

        expect(result).toBeNull();
      });
    });
  });
});
