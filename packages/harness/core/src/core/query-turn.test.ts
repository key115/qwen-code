/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: QueryTurn（core/query-turn.ts、1 回の query() ＝ 1 ターンのフック窓口）の単体テスト。
// 検証する主な性質:
//   - ステップ番号（index）は「ストリームを実際に消費した順」に採番されること
//   - 親エージェントとサブエージェントでステップ番号・クレジット集計が混ざらないこと
//   - クレジット（課金単位）集計が中断・外側フックの失敗に対して頑健であること
//   - turn.complete フックが 1 回だけ、正しい終了理由・最終回答・使用量で発火すること
// 本番では event-bus/query/query-stream.ts の createQueryStream() が QueryTurn を生成し、
// TaskRunStatsAccumulator（core/task-run-stats.ts）の turnHookModule を一緒に登録する。テストも同じ構成を再現する。
import { describe, expect, it, vi } from 'vitest';
import type { ModelRequestRunnerEvent } from '../model-request/types.js';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import { createAssistantMessage } from '../protocol/transcript/conversions.js';
import type { NonNullableUsage } from '../protocol/schemas/common.js';
import type {
  TurnCompleteInput,
  TurnHookModule,
  TurnStepInput,
  TurnStepResult,
} from './turn-hooks.js';
import { QueryTurn } from './query-turn.js';
import { TaskRunStatsAccumulator } from './task-run-stats.js';


// 【補足】モデルから流れてくるストリーミングイベントの見本（テキスト差分 1 件）。
// 「ステップのストリームがイベントを加工せず中継するか」を toBe（同一参照）で確かめるために使う。
const event: ModelRequestRunnerEvent = {
  type: 'stream_event',
  event: {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text: '正文' },
  },
};
const stepInput = { model: 'model', messageCount: 1 };
// 【補足】ステップの最終結果（TurnStepResult）を作るヘルパー。usage に credits などを部分指定できる。
// Partial<T> は T の全フィールドを省略可能にした型（Java にはない、型レベルの変換）。
function summary(
  input: TurnStepInput,
  usage: Partial<NonNullableUsage> = {},
): TurnStepResult {
  return {
    turnId: input.turnId,
    index: input.index,
    answer: 'answer',
    toolUses: [],
    stopReason: 'end_turn',
    usage: { ...cloneUsage(), ...usage, model: input.model },
  };
}
// 【補足】テスト用の QueryTurn を作るヘルパー。本番と同様に TaskRunStatsAccumulator の統計モジュールを
// 末尾（＝最も内側でモデル呼び出しに近い位置）に登録する。
// Object.assign で turn に controller（中断用）と stats（集計結果）をくっつけて返し、テストから参照しやすくしている。
function createTurn(
  modules: readonly TurnHookModule[] = [],
  isSubagent = false,
) {
  const stats = new TaskRunStatsAccumulator();
  const controller = new AbortController();
  const turn = new QueryTurn({
    turnId: 'turn',
    sessionId: 'session',
    signal: controller.signal,
    isSubagent,
    agentId: isSubagent ? 'agent' : undefined,
    modules: [...modules, stats.turnHookModule],
  });
  return Object.assign(turn, { controller, stats });
}
// 【補足】1 ステップを最後まで実行するヘルパー。イベント 1 件を受け取り（中継されたか確認）、
// 2 回目の next() でジェネレーターが完了（done=true）して TurnStepResult が返ることを確認する。
async function execute(turn: QueryTurn, usage: Partial<NonNullableUsage> = {}) {
  const stream = turn.step(stepInput, async function* (input) {
    yield event;
    return summary(input, usage);
  });
  expect((await stream.next()).value).toBe(event);
  const result = await stream.next();
  expect(result.done).toBe(true);
  return result.value as TurnStepResult;
}

describe('QueryTurn', () => {
  // 【補足】step() は呼んだ時点では何も実行しない（非同期ジェネレーターは next() されるまで本体が動かない）。
  // そのため「先に消費された方が index 0」になることを確認する。ここでは second を先に消費するので
  // second が index 0、first（effort: 'high' 付き）が index 1 になる。
  // また、フックには turnId とターンの中断シグナル（AbortSignal）が渡されることも確かめる。
  it('allocates step indexes on consumption and supplies the turn identity and signal', async () => {
    const steps: Array<{ input: TurnStepInput; signal: AbortSignal }> = [];
    const turn = createTurn([
      {
        id: 'observer',
        register(on) {
          on('turn.step', async function* (_$, e, next) {
            steps.push({ input: e, signal: next.signal });
            return yield* next(e);
          });
        },
      },
    ]);
    const core = vi.fn(async function* (input: TurnStepInput) {
      yield event;
      return summary(input, { credits: 1 });
    });
    const first = turn.step({ ...stepInput, effort: 'high' }, core);
    const second = turn.step(stepInput, core);
    expect(core).not.toHaveBeenCalled();
    expect(steps).toEqual([]);
    await second.next();
    await second.next();
    await first.next();
    await first.next();
    expect(steps).toEqual([
      {
        input: { ...stepInput, turnId: 'turn', index: 0 },
        signal: turn.controller.signal,
      },
      {
        input: { ...stepInput, effort: 'high', turnId: 'turn', index: 1 },
        signal: turn.controller.signal,
      },
    ]);
    expect(turn.stats.statisticsSnapshot().totalCredits).toBe(2);
  });

  // 【補足】親エージェントとサブエージェント（子）が同じセッションで並行に動いても、
  // ステップ番号・クレジットがそれぞれの QueryTurn に閉じていることを確認する。
  // next() を交互に呼んでストリームを入り混ぜ（interleave）、親 2 回・子 1 回のステップ記録を検証する。
  it('keeps parent and child steps and credits isolated while streams interleave', async () => {
    const steps: Array<{ turnId: string; index: number; agentId?: string }> =
      [];
    function runtime(turnId: string, agentId?: string) {
      const stats = new TaskRunStatsAccumulator();
      const turn = new QueryTurn({
        turnId,
        agentId,
        isSubagent: agentId !== undefined,
        sessionId: 'shared-session',
        signal: new AbortController().signal,
        modules: [
          {
            id: 'observer',
            register(on) {
              on('turn.step', async function* ($, e, next) {
                expect($.sessionId).toBe('shared-session');
                steps.push({
                  turnId: e.turnId,
                  index: e.index,
                  agentId: e.agentId,
                });
                return yield* next(e);
              });
            },
          },
          stats.turnHookModule,
        ],
      });
      return { turn, stats };
    }
    const parent = runtime('parent-turn');
    const child = runtime('child-turn', 'child');
    const first = parent.turn.step(stepInput, async function* (input) {
      yield event;
      return summary(input, { credits: 1 });
    });
    const second = child.turn.step(stepInput, async function* (input) {
      yield event;
      return summary(input, { credits: 4 });
    });
    await first.next();
    await second.next();
    await second.next();
    await first.next();
    await execute(parent.turn, { credits: 1 });
    expect(steps).toEqual([
      { turnId: 'parent-turn', index: 0, agentId: undefined },
      { turnId: 'child-turn', index: 0, agentId: 'child' },
      { turnId: 'parent-turn', index: 1, agentId: undefined },
    ]);
    expect(parent.stats.statisticsSnapshot().totalCredits).toBe(2);
    expect(child.stats.statisticsSnapshot().totalCredits).toBe(4);
  });

  // 【補足】クレジット集計の境界条件:
  //   - 1.25 + 0.75 + 0 = 2（0 は有効な値として加算される）
  //   - credits を持たない usage（{}）は無視
  //   - NaN / Infinity は Number.isFinite で弾かれ加算されない（original_credits: 2 + 1.5 + 2 = 5.5）
  //   - 別の QueryTurn（second）には一切影響しない
  //   - statisticsSnapshot() は毎回新しいオブジェクトを返す（呼び出し側が書き換えても内部状態が壊れない）
  it('accumulates finite credits per query and preserves zero and missing fields', async () => {
    const first = createTurn();
    const second = createTurn();
    await execute(first, { credits: 1.25, original_credits: 2 });
    await execute(first, { credits: 0.75, original_credits: 1.5 });
    await execute(first, {});
    await execute(first, { credits: 0, original_credits: 2 });
    await execute(first, { credits: Number.NaN, original_credits: Infinity });
    expect(first.stats.statisticsSnapshot()).toMatchObject({
      totalCredits: 2,
      totalOriginalCredits: 5.5,
    });
    expect(second.stats.statisticsSnapshot()).toMatchObject({
      totalCredits: 0,
      totalOriginalCredits: 0,
    });
    expect(first.stats.statisticsSnapshot()).not.toBe(first.stats.statisticsSnapshot());
  });

  // 【補足】外側のフック（observer）が next() の完了後に例外を投げても、
  // 内側の統計モジュールが記録済みのクレジットは失われず、モデル呼び出し（core）も再実行されないことを確認する。
  // ストリームが例外で終わらず done=true になる点から、QueryTurn 側が観察者（observer）の失敗を握りつぶして
  // 本来の結果を返す設計であることも読み取れる。
  it('retains completed credits when an outer observer fails without replaying the step', async () => {
    const core = vi.fn(async function* (input: TurnStepInput) {
      yield event;
      return summary(input, { credits: 1.25 });
    });
    const turn = createTurn([
      {
        id: 'observer',
        register(on) {
          on('turn.step', async function* (_$, e, next) {
            yield* next(e);
            throw new Error('Observer failed');
          });
        },
      },
    ]);
    const stream = turn.step(stepInput, core);
    await stream.next();
    expect((await stream.next()).done).toBe(true);
    expect(core).toHaveBeenCalledOnce();
    expect(turn.stats.statisticsSnapshot().totalCredits).toBe(1.25);
  });

  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest に相当）。%s に各値が入る。
  // モデル呼び出しの途中でターンが中断（abort）されたケースで、観察者フックの失敗の仕方を変えても
  // 中断までに発生した使用量（credits 3 / original_credits 4）が結果と統計の両方に残ることを確認する。
  //   none: 観察者なし / before-cancel: 下流を 1 件だけ読んで例外 /
  //   after-cancel: 下流を最後まで読んでから例外 / invalid-after-cancel: turnId を改ざんした結果を返す
  it.each([
    'none',
    'before-cancel',
    'after-cancel',
    'invalid-after-cancel',
  ] as const)(
    'retains interrupted usage across cancellation with observer failure=%s',
    async (failure) => {
      const controller = new AbortController();
      const stats = new TaskRunStatsAccumulator();
      const modules: TurnHookModule[] = [stats.turnHookModule];
      if (failure !== 'none') {
        modules.push({
          id: 'observer',
          register(on) {
            on('turn.step', async function* (_$, input, next) {
              const stream = next(input);
              if (failure === 'before-cancel') await stream.next();
              else {
                const result = yield* stream;
                if (failure === 'invalid-after-cancel')
                  return { ...result, turnId: 'invalid' };
              }
              throw new Error('Observer failed');
            });
          },
        });
      }
      const turn = new QueryTurn({
        turnId: 'turn',
        sessionId: 'session',
        signal: controller.signal,
        modules,
      });
      const core = vi.fn(async function* (input: TurnStepInput) {
        yield event;
        controller.abort();
        return summary(input, { credits: 3, original_credits: 4 });
      });
      const stream = turn.step(stepInput, core);
      expect((await stream.next()).value).toBe(event);
      const result = await stream.next();
      expect(result.done).toBe(true);
      expect(result.value).toMatchObject({
        usage: { credits: 3, original_credits: 4 },
      });
      expect(stats.statisticsSnapshot()).toMatchObject({
        totalCredits: 3,
        totalOriginalCredits: 4,
      });
      expect(core).toHaveBeenCalledOnce();
    },
  );

  // 【補足】中断後の完了処理が 1 回だけ行われることを確認する（start / complete を 2 回ずつ呼んでも 1 回分）。
  //   - サブエージェントでは turn.start フックが発火しない
  //   - recordTerminal の reason 'abort' から、完了理由は 'aborted'・isAborted=true になる
  //   - 完了フックの next.signal はターンの中断シグナルとは別物で、中断済みでも aborted=false
  //     （中断後でも完了フックの後処理を最後まで実行させるため）
  //   - 使用量には最後のステップのモデル名 'model' が付く
  it.each([false, true])(
    'finalizes once after cancellation with subagent=%s',
    async (isSubagent) => {
      const stages: string[] = [];
      const completions: TurnCompleteInput[] = [];
      const turn = createTurn(
        [
          {
            id: 'lifecycle',
            register(on) {
              on('turn.start', (_$, e, next) => {
                stages.push('start');
                return next(e);
              });
              on('turn.step', async function* (_$, e, next) {
                stages.push(`step:${e.index}`);
                return yield* next(e);
              });
              on('turn.complete', (_$, e, next) => {
                stages.push('complete');
                completions.push(e);
                expect(next.signal.aborted).toBe(false);
                return next(e);
              });
            },
          },
        ],
        isSubagent,
      );
      await turn.start('prompt');
      await turn.start('prompt');
      await execute(turn, { credits: 1 });
      turn.recordTerminal({
        reason: 'abort',
        numTurns: 1,
        durationMs: 10,
        usage: cloneUsage(),
      });
      turn.controller.abort();
      await turn.complete('error');
      await turn.complete('abort');
      expect(stages).toEqual([
        ...(isSubagent ? [] : ['start']),
        'step:0',
        'complete',
      ]);
      expect(completions[0]).toMatchObject({
        turnId: 'turn',
        reason: 'aborted',
        isAborted: true,
        usage: { model: 'model' },
        ...(isSubagent ? { agentId: 'agent' } : {}),
      });
      expect(turn.stats.statisticsSnapshot().totalCredits).toBe(1);
    },
  );

  // 【補足】start() されていない（入力を受け付けていない）ターンでは complete() しても完了フックが発火しないこと。
  it('does not emit completion if input was never adopted', async () => {
    const complete = vi.fn();
    const turn = createTurn([
      {
        id: 'observer',
        register(on) {
          on('turn.complete', (_$, e, next) => {
            complete();
            return next(e);
          });
        },
      },
    ]);
    await turn.complete('error');
    expect(complete).not.toHaveBeenCalled();
  });

  // 【補足】最終回答（answer）は「最後のモデル要求（request_start 以降）のアシスタント応答」だけから作られることを確認する。
  // 1 つの応答が複数メッセージに分かれて届いても改行で連結され、前のステップのテキスト（'Earlier step'）は混ざらない。
  it('collects split assistant blocks without mixing model steps', async () => {
    const completions: TurnCompleteInput[] = [];
    const turn = createTurn([
      {
        id: 'completion',
        register(on) {
          on('turn.complete', (_$, e, next) => {
            completions.push(e);
            return next(e);
          });
        },
      },
    ]);
    // 【補足】テスト用のアシスタントメッセージを作る。usage は空の使用量（snake_case）を camelCase に詰め替えて渡している。
    function assistant(text: string) {
      return createAssistantMessage({
        messageId: 'response',

        blocks: [{ type: 'text', text }],
        model: 'model',
        stopReason: 'end_turn',

        usage: ((value) => ({
          inputTokens: value.input_tokens,
          outputTokens: value.output_tokens,
          cacheReadInputTokens: value.cache_read_input_tokens,
          cacheCreationInputTokens: value.cache_creation_input_tokens,
        }))(cloneUsage()),
      });
    }
    await turn.start('prompt');
    turn.observe({ type: 'request_start' });
    turn.observe(assistant('Earlier step'));
    turn.observe({ type: 'request_start' });
    turn.observe(assistant('First block'));
    turn.observe(assistant('Second block'));
    await turn.complete('end_turn');
    expect(completions[0].answer).toBe('First block\nSecond block');
  });

  // 【補足】中断された親ターンの最終回答に、サブエージェント（子）のアシスタントメッセージ
  // （parent_tool_use_id が設定されたもの）が混ざらないことを確認する。
  // 親自身の回答があればそれが answer になり、無ければ空文字になる。
  it.each([false, true])(
    'excludes child assistant messages from an aborted parent with own answer=%s',
    async (hasParentAnswer) => {
      const completions: TurnCompleteInput[] = [];
      const turn = createTurn([
        {
          id: 'completion',
          register(on) {
            on('turn.complete', (_$, e, next) => {
              completions.push(e);
              return next(e);
            });
          },
        },
      ]);
      const assistant = (text: string) =>
        createAssistantMessage({
          messageId: text,

          blocks: [{ type: 'text', text }],
          model: 'model',
          stopReason: 'end_turn',

          usage: ((value) => ({
            inputTokens: value.input_tokens,
            outputTokens: value.output_tokens,
            cacheReadInputTokens: value.cache_read_input_tokens,
            cacheCreationInputTokens: value.cache_creation_input_tokens,
          }))(cloneUsage()),
        });
      await turn.start('prompt');
      turn.observe({ type: 'request_start' });
      const child = assistant('Child answer');
      child.parent_tool_use_id = 'agent-tool';
      turn.observe(child);
      if (hasParentAnswer) {
        const parent = assistant('Parent answer');
        parent.parent_tool_use_id = null;
        turn.observe(parent);
      }
      turn.observe(child);
      await turn.complete('abort');
      expect(completions[0]).toMatchObject({
        answer: hasParentAnswer ? 'Parent answer' : '',
        reason: 'aborted',
        isAborted: true,
      });
    },
  );

  // 【補足】完了フックが受け取る usage は terminal.usage の深いコピー（structuredClone）であり、
  // フック内で書き換えても記録元の終了情報（terminal）が汚染されないことを確認する。
  it('isolates completion usage from the terminal result', async () => {
    const turn = createTurn([
      {
        id: 'completion',
        register(on) {
          on('turn.complete', (_$, e, next) => {
            e.usage!.cache_creation.ephemeral_1h_input_tokens = 999;
            return next(e);
          });
        },
      },
    ]);
    await turn.start('prompt');
    await execute(turn);
    const usage = cloneUsage();
    turn.recordTerminal({
      reason: 'end_turn',
      numTurns: 1,
      durationMs: 10,
      usage,
    });
    await turn.complete('end_turn');
    expect(usage.cache_creation.ephemeral_1h_input_tokens).toBe(0);
  });

  // 【補足】ステップのストリームを途中で return()（利用側が読むのをやめた）した場合:
  //   - モデル側ジェネレーターの finally が 1 回実行され、リソースが閉じられる
  //   - 完了していないステップのクレジット（5）は計上されない
  //   - 終了情報が記録されていないので完了フックの usage は undefined になる
  it('closes a suspended source without charging an unfinished step', async () => {
    const closed = vi.fn();
    const completions: TurnCompleteInput[] = [];
    const turn = createTurn([
      {
        id: 'completion',
        register(on) {
          on('turn.complete', (_$, e, next) => {
            completions.push(e);
            return next(e);
          });
        },
      },
    ]);
    await turn.start('prompt');
    const stream = turn.step(stepInput, async function* (input) {
      try {
        yield event;
        return summary(input, { credits: 5 });
      } finally {
        closed();
      }
    });
    await stream.next();
    await stream.return(undefined as never);
    await turn.complete('abort');
    expect(closed).toHaveBeenCalledOnce();
    expect(turn.stats.statisticsSnapshot().totalCredits).toBe(0);
    expect(completions[0]).toMatchObject({
      reason: 'aborted',
      isAborted: true,
    });
    expect(completions[0].usage).toBeUndefined();
  });
});
