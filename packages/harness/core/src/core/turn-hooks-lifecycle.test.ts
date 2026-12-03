/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: TurnHooks（core/turn-hooks.ts）の「同期段階」フックの単体テスト。
// 同期段階は turn.run.start（実行開始直前にタスクの発生源 trigger を決める）/ turn.step.result（ステップ結果）/
// turn.run.end（終端状態に入った直後。終了情報と統計を渡す）の 3 つ。
// 非同期段階と違い、同期段階では「失敗を握りつぶさず伝播する」「next() を必ずちょうど 1 回、同期的に呼ぶ」
// という厳しい契約がある。その契約違反を確実に検出できるか、渡すデータが凍結（freeze）されているかを検証する。
// 本番の呼び出し元: core/query-turn.ts の QueryTurn.runStart / stepResult / runEnd。
import { describe, expect, it, vi } from 'vitest';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import {
  TurnHooks,
  type TurnRunStartHandler,
  type TurnRunStartInput,
  type TurnRunStartResult,
  type TurnHookModule,
  type TurnHookRegistrar,
  type TurnRunEndInput,
} from './turn-hooks.js';

// 【補足】共通の入力データ。ready は turn.run.start、terminal は turn.run.end に渡す見本（統計付き）。
const signal = new AbortController().signal;
const ready: TurnRunStartInput = {
  turnId: 'turn',
  taskId: 'task',
  promptText: 'accepted prompt',
  isSubagent: false,
  isWorkflow: false,
  isRemoteWorker: false,
  trigger: 'user_prompt',
};
const terminal: TurnRunEndInput = {
  turnId: 'turn',
  taskId: 'task',
  promptId: 'prompt',
  model: 'final-model',
  requestIndex: 3,
  terminal: {
    reason: 'end_turn',
    numTurns: 1,
    durationMs: 10,
    usage: cloneUsage(),
  },
  statistics: {
    totalCredits: 4,
    totalOriginalCredits: 6,
  },
};
// 【補足】turn.run.start のハンドラー 1 つだけを登録するモジュールを作るヘルパー。
const moduleFor = (
  id: string,
  handler: TurnRunStartHandler,
): TurnHookModule => ({
  id,
  register: (on) => on('turn.run.start', handler),
});
// 【補足】モジュールを並べて TurnHooks を作るヘルパー。可変長引数 `...modules` は Java の `TurnHookModule... modules` に相当。
const hooksFor = (...modules: TurnHookModule[]) =>
  new TurnHooks(modules, { sessionId: 'session' });

describe('Synchronous lifecycle hooks', () => {
  // 【補足】ハンドラーは登録順に外側から内側へ入れ子で実行される（outer:before → inner:before → inner:after → outer:after）。
  // 戻り値は最も外側のハンドラーの結果が採用され（ここでは 'scheduled'）、コンテキスト・入力・中断シグナルが
  // 正しく渡されることも確認する。「without yielding」は同期段階なのでジェネレーターのような中継が無いという意味。
  it('runs in registration order and adopts the outer result without yielding', () => {
    const order: string[] = [];
    const hooks = hooksFor(
      ...['outer', 'inner'].map((id) =>
        moduleFor(id, (context, input, next) => {
          expect(context.sessionId).toBe('session');
          expect(input).toEqual(ready);
          expect(next.signal).toBe(signal);
          order.push(`${id}:before`);
          const result = next();
          order.push(`${id}:after`);
          return { trigger: id === 'outer' ? 'scheduled' : result.trigger };
        }),
      ),
    );
    expect(hooks.runStart(ready, signal)).toEqual({
      trigger: 'scheduled',
    });
    expect(order).toEqual([
      'outer:before',
      'inner:before',
      'inner:after',
      'outer:after',
    ]);
  });

  // 【補足】製品モジュールが 1 つも無い場合の既定の trigger を確認する（%j は値を JSON で名前に埋め込む書式）:
  //   入力に trigger 無し → 'unknown' / trigger 指定 → そのまま / ワークフロー → 'workflow'（trigger より優先）/
  //   サブエージェント → 'subagent'（ワークフローより優先）
  it.each([
    [{}, 'unknown'],
    [{ trigger: 'continuation' as const }, 'continuation'],
    [{ isWorkflow: true, trigger: 'scheduled' as const }, 'workflow'],
    [{ isSubagent: true, isWorkflow: true }, 'subagent'],
  ])(
    'preserves source defaults without product modules (%j)',
    (input, trigger) => {
      expect(
        hooksFor().runStart({ ...ready, trigger: undefined, ...input }, signal),
      ).toEqual({ trigger });
    },
  );

  // 【補足】ハンドラーが失敗したら、その例外はそのまま呼び出し元へ伝播し、再試行（retry）されないことを確認する。
  // next() を呼ぶ前に失敗した場合は後続ハンドラーは実行されず、呼んだ後なら 1 回だけ実行済みになる。
  // 同期段階は課金やタスク管理などの重要な処理を担うため、失敗を黙って飲み込まない設計。
  it.each([false, true])(
    'propagates failures without retry after next=%s',
    (afterNext) => {
      const downstream = vi.fn((_context, _input, next) => next());
      const failure = new Error('claim or manager failed');
      const handler = vi.fn((_context, _input, next) => {
        if (afterNext) next();
        throw failure;
      });
      const hooks = hooksFor(
        moduleFor('failing', handler),
        moduleFor('following', downstream),
      );
      expect(() => hooks.runStart(ready, signal)).toThrow(failure);
      expect(handler).toHaveBeenCalledOnce();
      expect(downstream).toHaveBeenCalledTimes(afterNext ? 1 : 0);
    },
  );

  // 【補足】外側のハンドラーが try/catch で next() の例外を握りつぶして別の結果を返しても、
  // 下流の失敗は隠されずに呼び出し元へ伝わることを確認する。
  it('does not allow a wrapper to hide a downstream failure', () => {
    const failure = new Error('downstream');
    const hooks = hooksFor(
      moduleFor('wrapper', (_context, _input, next) => {
        try {
          return next();
        } catch {
          return { trigger: 'unknown' };
        }
      }),
      moduleFor('failing', () => {
        throw failure;
      }),
    );
    expect(() => hooks.runStart(ready, signal)).toThrow(failure);
  });

  // 【補足】next() の呼び方の契約違反を検出することを確認する:
  //   1. next() を呼ばずに結果を返す → 'must call next once'
  //   2. next() を 2 回呼ぶ → 'next may only be called once'（下流の副作用 effect は 1 回だけ）
  //   3. ハンドラーが返った後に保存しておいた next を呼ぶ → 'next called after handler returned'
  it('rejects skipped, duplicate and late next without replaying effects', () => {
    expect(() =>
      hooksFor(moduleFor('skip', () => ({ trigger: 'unknown' }))).runStart(
        ready,
        signal,
      ),
    ).toThrow('must call next once');
    const effect = vi.fn();
    const hooks = hooksFor(
      moduleFor('twice', (_context, _input, next) => {
        next();
        return next();
      }),
      moduleFor('effect', (_context, _input, next) => {
        effect();
        return next();
      }),
    );
    expect(() => hooks.runStart(ready, signal)).toThrow(
      'next may only be called once',
    );
    expect(effect).toHaveBeenCalledOnce();
    let saved!: () => TurnRunStartResult;
    hooksFor(
      moduleFor('late', (_context, _input, next) => {
        saved = next;
        return next();
      }),
    ).runStart(ready, signal);
    expect(saved).toThrow('next called after handler returned');
  });

  // 【補足】同期段階に async 関数（Promise を返すハンドラー）を登録すると 'must be synchronous' で拒否し、
  // Promise の中で後から呼ばれた next() でも下流の副作用が実行されないことを確認する。
  // await Promise.resolve() を 2 回挟むのは、マイクロタスク（Promise の後続処理）を進めて遅延実行の有無を見るため。
  it('rejects asynchronous handlers and prevents deferred next from running effects', async () => {
    const effect = vi.fn();
    const asyncHandler = async (
      _context: unknown,
      _input: unknown,
      next: () => TurnRunStartResult,
    ) => {
      await Promise.resolve();
      return next();
    };
    const hooks = hooksFor(
      moduleFor('async', asyncHandler as unknown as TurnRunStartHandler),
      moduleFor('effect', (_context, _input, next) => {
        effect();
        return next();
      }),
    );
    expect(() => hooks.runStart(ready, signal)).toThrow('must be synchronous');
    await Promise.resolve();
    await Promise.resolve();
    expect(effect).not.toHaveBeenCalled();
  });

  // 【補足】trigger に許可された値以外が返されたら 'invalid turn.run.start result' で拒否する。
  it('rejects invalid source results', () => {
    const hooks = hooksFor(
      moduleFor('invalid', (_context, _input, next) => {
        next();
        return { trigger: 'invalid' } as unknown as TurnRunStartResult;
      }),
    );
    expect(() => hooks.runStart(ready, signal)).toThrow(
      'invalid turn.run.start result',
    );
  });

  // 【補足】turn.run.end のハンドラーには、元データから切り離された（detached）凍結済みのコピーが渡されることを確認する。
  // - 統計・使用量は Object.isFrozen で凍結済み。書き換えようとすると例外（strict mode）
  // - 全ハンドラーは同じコピーを共有するが、呼び出し元の terminal とは別オブジェクトで、元は凍結されない
  // あるハンドラーがデータを書き換えて他のハンドラーや本体に影響するのを防ぐため。
  it('delivers detached frozen terminal and statistics facts to every handler', () => {
    const seen: TurnRunEndInput[] = [];
    const hooks = hooksFor(
      ...['first', 'second'].map((id) => ({
        id,
        register(on: TurnHookRegistrar) {
          on('turn.run.end', (_context, input, next) => {
            seen.push(input);
            expect(Object.isFrozen(input.statistics)).toBe(true);
            expect(Object.isFrozen(input.terminal.usage.cache_creation)).toBe(
              true,
            );
            expect(() => {
              input.terminal.usage.input_tokens = 999;
            }).toThrow();
            return next();
          });
        },
      })),
    );
    hooks.runEnd(terminal, signal);
    expect(seen).toEqual([terminal, terminal]);
    expect(seen[0]).not.toBe(terminal);
    expect(seen[0]).toBe(seen[1]);
    expect(Object.isFrozen(terminal.terminal.usage)).toBe(false);
  });

  // 【補足】終了情報の error の cause（原因）が関数のように複製できない値でも、例外にせず
  // name / message / stack だけのエラースナップショットを渡すことを確認する。元の Error は変更・凍結されない。
  it('reports an error snapshot even when its original cause cannot be cloned', () => {
    const cause = () => undefined;
    const error = new Error('transport failed', { cause });
    const reported = vi.fn();
    const hooks = hooksFor({
      id: 'error-observer',
      register(on) {
        on('turn.run.end', (_context, input, next) => {
          reported(input.terminal.error);
          return next();
        });
      },
    });
    expect(() =>
      hooks.runEnd(
        {
          ...terminal,
          terminal: { ...terminal.terminal, reason: 'error', error },
        },
        signal,
      ),
    ).not.toThrow();
    expect(reported).toHaveBeenCalledExactlyOnceWith({
      name: 'Error',
      message: 'transport failed',
      stack: error.stack,
    });
    expect(error.cause).toBe(cause);
    expect(Object.isFrozen(error)).toBe(false);
  });

  // 【補足】ターンが中断（abort）済みでも、到達済みのモデル境界（turn.step.result）と終端境界（turn.run.end）の
  // ハンドラーは同期的に実行されることを確認する。中断時も時間計測（clock）や予算（budget）の後処理を漏らさないため。
  it('runs reached model and terminal boundaries synchronously after cancellation', () => {
    const controller = new AbortController();
    controller.abort();
    const order: string[] = [];
    const hooks = hooksFor({
      id: 'effects',
      register(on) {
        on('turn.step.result', (_context, input, next) => {
          expect(input.outcome).toBe('interrupted');
          expect(next.signal.aborted).toBe(true);
          order.push('clock');
          return next();
        });
        on('turn.run.end', (_context, _input, next) => {
          order.push('budget');
          return next();
        });
      },
    });
    hooks.stepResult(
      { turnId: 'turn', index: 0, model: 'model', outcome: 'interrupted' },
      controller.signal,
    );
    hooks.runEnd(terminal, controller.signal);
    expect(order).toEqual(['clock', 'budget']);
  });

  // 【補足】同期段階でも既存の登録ガードが働くことを確認する:
  // 同じモジュールが同じ段階を 2 回登録 → エラー、register() の外（登録期間の後）で登録 → エラー。
  it('uses the existing registration guards for synchronous phases', () => {
    expect(() =>
      hooksFor({
        id: 'duplicate',
        register(on) {
          on('turn.step.result', (_context, _input, next) => next());
          on('turn.step.result', (_context, _input, next) => next());
        },
      }),
    ).toThrow('duplicate turn.step.result registration');
    let saved!: TurnHookRegistrar;
    hooksFor({
      id: 'late',
      register(on) {
        saved = on;
      },
    });
    expect(() =>
      saved('turn.run.end', (_context, _input, next) => next()),
    ).toThrow('only register during module registration');
  });
});
