/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 1 ターン（1 回の query()）に差し込める「ターンフック」の仕組みを定義する。
// 外部モジュール（例: cron/cron-turn.ts、core/task-run-stats.ts の統計モジュール）が
// 段階（stage）ごとにハンドラーを登録し、本体処理の前後に割り込める。
// 形はミドルウェアチェーン（Java の Servlet Filter / Spring の HandlerInterceptor に近い）で、
// 各ハンドラーは next() を呼んで次のハンドラー（最後は本体処理 executeCore）へ処理を渡す。
// 段階は 6 種類:
//   非同期: turn.start（入力受付後）/ turn.step（1 回のモデル呼び出し。ストリームを中継）/
//           turn.complete（ターン終了時）
//   同期:   turn.run.start（実行開始直前。タスク発生源を分類）/ turn.step.result（ステップ結果）/
//           turn.run.end（終端状態に入った直後）
// 重要な設計: フックの失敗で本体処理（モデル要求）を壊さないこと。非同期段階でハンドラーが失敗すると
// 診断イベントを出してそのハンドラーをスキップし、次へ処理を回す（フェイルオープン）。
// 利用: core/query-turn.ts の QueryTurn が TurnHooks を所有して各段階を呼ぶ。
import type { ModelRequestRunnerEvent } from '../model-request/types.js';
import type { NonNullableUsage } from '../protocol/schemas/common.js';
import type { ReasoningEffortLevel } from '../config/model-values.js';
import type { Terminal } from './query-event.js';
import type { TaskStatisticsSnapshot } from './task-run-stats.js';
import type { TaskTrigger } from './task-trigger.js';

import { emitTurnHookFailed } from '../utils/diagnosticInterceptors.js';

/** Main-agent input after submission was accepted; not a prompt transformation. （送信が受理された後のメインエージェントの入力。プロンプトを書き換えるための段階ではない） */
export interface TurnStartInput {
  readonly text: string;
  readonly turnId: string;
}

/** One logical model call; tools and loop continuation execute outside this stage. （1 回の論理的なモデル呼び出し。ツール実行やループ継続はこの段階の外で行われる） */
export interface TurnStepInput {
  readonly turnId: string;
  readonly index: number;
  readonly model: string;
  readonly effort?: ReasoningEffortLevel;
  readonly messageCount: number;
  readonly agentId?: string;
}

// 【補足】`A & B` は交差型（intersection type）。使用量にモデル名を加えた型。
export type TurnUsage = NonNullableUsage & { model: string };

/** Chain-local summary. The host retains the native response for execution. （チェーン内でのみ使う要約。実行に使うネイティブな応答はホスト側が保持する） */
export interface TurnStepResult {
  readonly turnId: string;
  readonly index: number;
  answer: string;
  toolUses: ReadonlyArray<{ name: string; input: Record<string, unknown> }>;
  stopReason: string | null;
  usage: TurnUsage | null;
}

/** Finalization of an accepted main or child turn, including cancellation. （受理されたメイン/子ターンの最終処理。キャンセルされた場合も含む） */
export interface TurnCompleteInput {
  readonly turnId: string;
  readonly agentId?: string;
  readonly answer: string;
  readonly durationMs: number;
  readonly isAborted: boolean;
  readonly reason: 'answer' | 'aborted' | 'refusal' | 'error';
  readonly refusal?: { category: string | null; explanation: string | null };
  readonly usage?: TurnUsage;
}

/** Chain-local result; QueryTurn does not display or apply replacement text or usage. （チェーン内でのみ使う結果。QueryTurn は差し替えられたテキストや使用量を表示も適用もしない） */
export interface TurnCompleteResult {
  text: string;
  usage?: TurnUsage;
}

/** Internal host identity; product modules do not receive the execution Config. （ホスト内部の識別情報。プロダクト側のモジュールには実行用の Config を渡さない） */
export interface TurnHookContext {
  readonly sessionId: string;
}

// 【補足】next 関数の型: 「入力を受けて結果を返す関数」であり、同時に signal プロパティを持つ。
// JS では関数もオブジェクトなのでプロパティを付けられる（後で Object.assign で作っている）。
type Next<Input, Result> = ((input: Input) => Result) & {
  readonly signal: AbortSignal;
};

// 【補足】非同期段階のハンドラー型。(context, input, next) を受け、通常は next(input) を呼んで
// 下流の結果を受け取り、そのまま（または加工して）返す。
type Handler<Input, Result> = (
  context: TurnHookContext,
  input: Input,
  next: Next<Input, Promise<Result>>,
) => Promise<Result> | Result;

/** Input changes affect downstream handlers only; the host keeps the accepted prompt. （入力の変更は下流のハンドラーにだけ影響する。ホストは受理済みのプロンプトをそのまま保持する） */
export type TurnStartHandler = Handler<TurnStartInput, { turnId: string }>;
export type TurnCompleteHandler = Handler<
  TurnCompleteInput,
  TurnCompleteResult
>;
/** Native events must be forwarded once, in order and without mutation. （ネイティブイベントは 1 回ずつ、順序どおり、改変せずに転送しなければならない） */
export type TurnStepStream = AsyncGenerator<
  ModelRequestRunnerEvent,
  TurnStepResult
>;
// 【補足】turn.step のハンドラーは非同期ジェネレーターを返す。next() で下流のストリームを受け取り、
// そのイベントを yield で中継しつつ、最後に TurnStepResult を return する。
export type TurnStepHandler = (
  context: TurnHookContext,
  input: TurnStepInput,
  next: Next<TurnStepInput, TurnStepStream>,
) => TurnStepStream;

/** 内部同步阶段：初始化完成，即将开始本轮执行。 （内部の同期段階: 初期化が完了し、これからこのターンの実行を始める） */
export interface TurnRunStartInput {
  readonly turnId: string;
  readonly agentId?: string;
  readonly taskId: string;
  readonly promptText: string;
  readonly isSubagent: boolean;
  readonly isWorkflow: boolean;
  readonly isRemoteWorker: boolean;
  readonly trigger?: TaskTrigger;
}
// 【補足】turn.run.start の結果。trigger はタスクの発生源の分類（task-trigger.ts 参照）。

export interface TurnRunStartResult {
  readonly trigger: TaskTrigger;
}

/** 内部同步阶段：模型步骤产生有效结果，包括中断快照。 （内部の同期段階: モデルステップが有効な結果を出した。中断時のスナップショットも含む） */
export interface TurnStepResultInput {
  readonly turnId: string;
  readonly agentId?: string;
  readonly index: number;
  readonly model: string;
  readonly outcome: 'complete' | 'interrupted';
}

/** 内部同步阶段：本轮执行进入终态，结束日志和资源清理尚未开始。 （内部の同期段階: このターンの実行が終端状態に入った。終了ログやリソース解放はまだ始まっていない） */
export interface TurnRunEndInput {
  readonly turnId: string;
  readonly agentId?: string;
  readonly taskId: string;
  readonly promptId?: string;
  // 【補足】terminal.error は Error オブジェクトそのものではなく name/message/stack だけの要約に置き換える
  // （下の runEnd() 参照。構造化クローンできない値を含む可能性があるため）。
  readonly terminal: Readonly<Omit<Terminal, 'error'>> & {
    readonly error?: {
      readonly name: string;
      readonly message: string;
      readonly stack?: string;
    };
  };
  readonly requestIndex: number;
  readonly model: string;
  readonly statistics: TaskStatisticsSnapshot;
}

/**
 * 同步处理器必须调用 next 一次。输入是宿主事实，不可替换；准备阶段可以
 * 返回来源分类。异常直接传播，不接续、不重试，避免重放领取或预算更新。
 *
 * 日本語
 * 同期ハンドラーは next を必ず 1 回呼ばなければならない。入力はホスト側の事実であり差し替え不可。
 * 準備段階（turn.run.start）では発生源の分類を返してよい。例外はそのまま伝播させ、後続の継続や
 * 再試行はしない（タスクの受け取り処理や予算更新が二重に実行されるのを避けるため）。
 */
type SyncHandler<Input, Result> = (
  context: TurnHookContext,
  input: Input,
  next: (() => Result) & { readonly signal: AbortSignal },
) => Result;
export type TurnRunStartHandler = SyncHandler<
  TurnRunStartInput,
  TurnRunStartResult
>;
export type TurnStepResultHandler = SyncHandler<TurnStepResultInput, undefined>;
export type TurnRunEndHandler = SyncHandler<TurnRunEndInput, undefined>;

// 【補足】登録関数の型。オーバーロード（同名で引数型違い）を「呼び出しシグネチャを複数持つ
// インターフェース」で表現している。段階名に応じて正しいハンドラー型が要求される。
export interface TurnHookRegistrar {
  (stage: 'turn.start', handler: TurnStartHandler): void;
  (stage: 'turn.step', handler: TurnStepHandler): void;
  (stage: 'turn.complete', handler: TurnCompleteHandler): void;
  (stage: 'turn.run.start', handler: TurnRunStartHandler): void;
  (stage: 'turn.step.result', handler: TurnStepResultHandler): void;
  (stage: 'turn.run.end', handler: TurnRunEndHandler): void;
}

// 【補足】フックモジュール。id は重複不可。register(on) の中で on(stage, handler) を呼んで登録する。
export interface TurnHookModule {
  readonly id: string;
  register(on: TurnHookRegistrar): void;
}

/** 每次执行创建独立模块；工厂可闭包绑定会话服务，不共享本轮状态。 （実行ごとに独立したモジュールを作る。ファクトリはクロージャでセッションのサービスを束縛してよいが、ターンの状態は共有しない） */
export type TurnHookModuleFactory = () => TurnHookModule;

interface RegisteredHook<Hook> {
  moduleId: string;
  handler: Hook;
}

// 【補足】turn.step の下流ストリームの進行状態。idle（未開始）→ running → completed / failed。
// フックが失敗しても、既に動き出した下流（モデル要求）を二重に開始せず、同じストリームを読み続けるために使う。
type StepExecutionState =
  | { kind: 'idle' }
  | { kind: 'running' }
  | { kind: 'completed'; result: TurnStepResult }
  | { kind: 'failed'; error: unknown };

// 【補足】下流ストリームとその状態、および読み取り中の next() の Promise（pending）。
// pending を共有することで、失敗したハンドラーと回復処理が同じ読み取りを二重に発行しないようにする。
interface StepStreamState {
  stream: TurnStepStream;
  state: StepExecutionState;
  pending?: Promise<IteratorResult<ModelRequestRunnerEvent, TurnStepResult>>;
}

/** One query owns a frozen registration set and all of its in-flight calls. （1 つのクエリが、凍結された登録セットと、実行中のすべての呼び出しを所有する） */
export class TurnHooks {
  private readonly starts: Array<RegisteredHook<TurnStartHandler>> = [];
  private readonly steps: Array<RegisteredHook<TurnStepHandler>> = [];
  private readonly completions: Array<RegisteredHook<TurnCompleteHandler>> = [];

  private readonly runStarts: Array<RegisteredHook<TurnRunStartHandler>> = [];
  private readonly stepResults: Array<RegisteredHook<TurnStepResultHandler>> =
    [];
  private readonly runEnds: Array<RegisteredHook<TurnRunEndHandler>> = [];

  // 【補足】コンストラクター: 各モジュールの register() を 1 回だけ呼んで、段階ごとの配列に振り分ける。
  // 検証内容: モジュール ID の重複、同一モジュールでの同じ段階の二重登録、register() の外での登録
  // （registering フラグで検出）、未知の段階名。いずれも設定ミスなので即座に例外にする。
  // 登録順がそのままチェーンの実行順（先に登録したものが外側）になる。
  constructor(
    modules: readonly TurnHookModule[],
    private readonly context: TurnHookContext,
  ) {
    const ids = new Set<string>();
    for (const module of modules) {
      if (ids.has(module.id))
        throw new Error(`Duplicate turn hook module: ${module.id}`);
      ids.add(module.id);
      const stages = new Set<string>();
      let registering = true;
      const on: TurnHookRegistrar = (stage, handler) => {
        if (!registering)
          throw new Error(
            'Turn hooks may only register during module registration',
          );
        if (stages.has(stage))
          throw new Error(`${module.id}: duplicate ${stage} registration`);
        stages.add(stage);
        switch (stage) {
          case 'turn.start':
            this.starts.push({
              moduleId: module.id,
              handler: handler as TurnStartHandler,
            });
            break;
          case 'turn.step':
            this.steps.push({
              moduleId: module.id,
              handler: handler as TurnStepHandler,
            });
            break;
          case 'turn.complete':
            this.completions.push({
              moduleId: module.id,
              handler: handler as TurnCompleteHandler,
            });
            break;
          case 'turn.run.start':
            this.runStarts.push({
              moduleId: module.id,
              handler: handler as TurnRunStartHandler,
            });
            break;
          case 'turn.step.result':
            this.stepResults.push({
              moduleId: module.id,
              handler: handler as TurnStepResultHandler,
            });
            break;
          case 'turn.run.end':
            this.runEnds.push({
              moduleId: module.id,
              handler: handler as TurnRunEndHandler,
            });
            break;
          default:
            throw new Error(
              `${module.id}: unsupported turn hook stage ${stage}`,
            );
        }
      };
      try {
        module.register(on);
      } finally {
        registering = false;
      }
    }
  }

  // 【補足】turn.start 段階を実行する。本体処理は「turnId をそのまま返す」だけで、結果検証では
  // ハンドラーが turnId を変えていないことを確認する。
  start(
    input: TurnStartInput,
    signal: AbortSignal,
  ): Promise<{ turnId: string }> {
    return this.invoke(
      'turn.start',
      this.starts,
      input,
      signal,
      (e) => ({ turnId: e.turnId }),
      (result) => result?.turnId === input.turnId,
    );
  }

  complete(input: TurnCompleteInput): Promise<TurnCompleteResult> {
    // Completion belongs to finalization, including when the turn was aborted.
    // 完了処理は最終処理の一部なので、ターンが中断された場合でも実行する。
    // 【補足】そのため呼び出し側の signal ではなく、決して中断されない新しい AbortSignal を渡している。
    return this.invoke(
      'turn.complete',
      this.completions,
      input,
      new AbortController().signal,
      (e) => ({ text: e.answer, ...(e.usage ? { usage: e.usage } : {}) }),
      (result) => typeof result?.text === 'string',
    );
  }

  // 【補足】turn.run.start 段階を同期実行する。本体処理の既定の分類:
  // サブエージェント → 'subagent'、ワークフロー → 'workflow'、それ以外は入力の trigger（無ければ 'unknown'）。
  // ハンドラー（例: cron/cron-turn.ts）は 'scheduled' などに差し替えた結果を返せる。結果は許可リストで検証する。
  runStart(input: TurnRunStartInput, signal: AbortSignal): TurnRunStartResult {
    return this.invokeSync(
      'turn.run.start',
      this.runStarts,
      input,
      signal,
      () => ({
        trigger: input.isSubagent
          ? 'subagent'
          : input.isWorkflow
            ? 'workflow'
            : (input.trigger ?? 'unknown'),
      }),
      (result) =>
        [
          'user_prompt',
          'continuation',
          'scheduled',
          'subagent',
          'workflow',
          'unknown',
        ].includes(result?.trigger),
    );
  }

  stepResult(input: TurnStepResultInput, signal: AbortSignal): void {
    this.invokeSync(
      'turn.step.result',
      this.stepResults,
      input,
      signal,
      () => undefined,
      (result) => result === undefined,
    );
  }

  runEnd(input: TurnRunEndInput, signal: AbortSignal): void {
    this.invokeSync(
      'turn.run.end',
      this.runEnds,
      {
        ...input,
        terminal: {
          ...input.terminal,
          // Error.cause 可能包含不可克隆的传输对象；阶段只传递诊断摘要。
          // Error.cause には構造化クローンできない通信オブジェクトが含まれる可能性があるため、段階には
          // 診断用の要約（name/message/stack）だけを渡す。
          error: input.terminal.error
            ? {
                name: input.terminal.error.name,
                message: input.terminal.error.message,
                stack: input.terminal.error.stack,
              }
            : undefined,
        },
      },
      signal,
      () => undefined,
      (result) => result === undefined,
    );
  }

  // 【補足】同期段階のチェーン実行。手順:
  //   1. 入力を structuredClone して深く凍結（freeze）したスナップショットを全ハンドラーで共有する。
  //   2. call(i) は i 番目のハンドラーを呼び、その next() が call(i+1) を呼ぶ。末尾で executeCore() を実行。
  //   3. 厳格な検証: next の 2 回呼び出し、ハンドラー復帰後の next 呼び出し、Promise を返す（非同期化）、
  //      next を呼ばない、不正な結果、をすべて例外にする。
  //   4. 下流で起きた例外は（ハンドラーが握りつぶしても）再送出する。
  // 非同期段階と違い、失敗したハンドラーをスキップして続行することはしない（例外はそのまま伝播）。
  private invokeSync<Input, Result>(
    stage: string,
    hooks: ReadonlyArray<RegisteredHook<SyncHandler<Input, Result>>>,
    input: Input,
    signal: AbortSignal,
    executeCore: () => Result,
    isValidResult: (result: Result) => boolean,
  ): Result {
    // 阶段由实际执行边界触发；取消后返回的中断结果和终态也必须处理。
    // 段階は実際の実行境界で発火する。キャンセル後に返る中断結果や終端状態も必ず処理しなければならない。
    const snapshot = freezeSnapshot(structuredClone(input));
    const call = (index: number): Result => {
      const hook = hooks[index];
      if (!hook) return executeCore();
      let called = false;
      let settled = false;
      let downstreamFailure: { error: unknown } | undefined;
      const next = Object.assign(
        () => {
          if (settled)
            throw new Error(`${stage}: next called after handler returned`);
          if (called) throw new Error(`${stage}: next may only be called once`);
          called = true;
          try {
            return call(index + 1);
          } catch (error) {
            downstreamFailure = { error };
            throw error;
          }
        },
        { signal },
      );
      try {
        const result = hook.handler(this.context, snapshot, next);
        // JS 模块可能绕过类型约束；禁止把 Promise 带回同步执行边界。
        // JS モジュールは型の制約をすり抜けられるので、Promise を同期の実行境界へ持ち帰ることを禁止する。
        // 【補足】返された Promise の reject が未処理エラーにならないよう catch だけ付けて捨てる。
        if (
          result &&
          typeof (result as { then?: unknown }).then === 'function'
        ) {
          void Promise.resolve(result).catch(() => {});
          throw new Error(`${hook.moduleId}: ${stage} must be synchronous`);
        }
        if (downstreamFailure) throw downstreamFailure.error;
        if (!called)
          throw new Error(`${hook.moduleId}: ${stage} must call next once`);
        if (!isValidResult(result))
          throw new Error(`${hook.moduleId}: invalid ${stage} result`);
        return result;
      } finally {
        settled = true;
      }
    };
    return call(0);
  }

  // 【補足】非同期段階（turn.start / turn.complete）のチェーン実行。手順:
  //   1. call(i, e) は i 番目のハンドラーに凍結した入力 e と next を渡す。末尾なら executeCore(e)。
  //   2. next(updated) は turnId/agentId の変更を禁止し、1 回だけ call(i+1, updated) を開始する。
  //   3. ハンドラーが失敗した場合:
  //      - 中断済み（signal.aborted）なら例外をそのまま投げる。
  //      - 下流で失敗していたならその例外を投げる（フックのせいにしない）。
  //      - それ以外（ハンドラー自身の不具合）は emitTurnHookFailed で診断を出し、
  //        既に開始した下流があればその結果を、無ければ自分を飛ばして call(i+1, e) の結果を返す。
  //   つまりフックの不具合は本体処理を止めない（フェイルオープン）。
  private async invoke<
    Input extends { turnId: string; agentId?: string },
    Result,
  >(
    stage: 'turn.start' | 'turn.complete',
    hooks: ReadonlyArray<RegisteredHook<Handler<Input, Result>>>,
    input: Input,
    signal: AbortSignal,
    executeCore: (input: Input) => Result,
    isValidResult: (result: Result) => boolean,
  ): Promise<Result> {
    const call = async (index: number, e: Input): Promise<Result> => {
      const hook = hooks[index];
      if (!hook) return executeCore(e);
      let downstream: Promise<Result> | undefined;
      let downstreamFailure: { error: unknown } | undefined;
      let settled = false;
      const next = Object.assign(
        async (updated: Input) => {
          if (settled)
            throw new Error(`${hook.moduleId}: next() after ${stage} settled`);
          if (updated.turnId !== e.turnId || updated.agentId !== e.agentId) {
            throw new Error(
              `${hook.moduleId}: ${stage} cannot change turn identity`,
            );
          }
          if (downstream)
            throw new Error(
              `${hook.moduleId}: ${stage} next() may only be called once`,
            );
          downstream = call(index + 1, updated).then(
            (result) => {
              downstreamFailure = undefined;
              return result;
            },
            (error: unknown) => {
              downstreamFailure = { error };
              throw error;
            },
          );
          return downstream;
        },
        { signal },
      );
      try {
        const result = await hook.handler(this.context, Object.freeze(e), next);
        if (!isValidResult(result))
          throw new Error(`${hook.moduleId}: invalid ${stage} result`);
        return result;
      } catch (error) {
        if (signal.aborted) throw error;
        if (downstreamFailure) throw downstreamFailure.error;
        emitTurnHookFailed({
          sessionId: this.context.sessionId,
          turnId: e.turnId,
          agentId: e.agentId,
          moduleId: hook.moduleId,
          stage,
          error,
        });
        return await (downstream ?? call(index + 1, e));
      } finally {
        settled = true;
      }
    };
    return call(0, input);
  }

  // 【補足】turn.step 段階（1 回のモデル呼び出し）のチェーン実行。ストリーミングを中継するため最も複雑。
  // 各ハンドラーは非同期ジェネレーターで、next() が返す下流ストリームのイベントを yield で中継する。
  // 守るべき性質:
  //   - 下流（最終的には実際のモデル要求）は最大 1 回しか開始しない（二重課金・二重実行を防ぐ）。
  //   - イベントは欠落・重複なく順序どおりに外へ流す。
  //   - ハンドラーが途中で失敗しても、既に始まったモデル要求の残りのイベントと結果を回収して返す。
  //   - 中断（signal）は「新しい処理の開始」を止めるが、開始済みの処理の決着は止めない。
  // 内部関数:
  //   pull(progress): 下流から次の 1 件を読む。読み取り中の Promise は pending で共有し二重読みを防ぐ。
  //                   読んだイベントは pendingEvents に一時保存（回復時に未転送分を流すため）。
  //   read(progress): ハンドラーに渡す下流ストリーム。ハンドラーが退役（settled）したら読み取りを止める。
  step(
    input: TurnStepInput,
    executeCore: (input: TurnStepInput) => TurnStepStream,
    signal: AbortSignal,
  ): TurnStepStream {
    const context = this.context;
    const hooks = this.steps;
    async function* call(index: number, e: TurnStepInput): TurnStepStream {
      const hook = hooks[index];
      if (!hook) {
        signal.throwIfAborted();
        return yield* executeCore(e);
      }
      let downstream: StepStreamState | undefined;
      let settled = false;
      const pendingEvents: ModelRequestRunnerEvent[] = [];
      function pull(progress: StepStreamState) {
        if (progress.state.kind === 'idle') {
          signal.throwIfAborted();
          progress.state = { kind: 'running' };
        }
        if (progress.state.kind === 'completed') {
          return Promise.resolve({
            done: true as const,
            value: progress.state.result,
          });
        }
        if (progress.state.kind === 'failed') {
          return Promise.reject(progress.state.error);
        }
        // Running work owns cancellation and may return an interrupted result.
        // 実行中の処理はキャンセルを自分で扱い、中断結果を返すことがある。
        // 失敗したハンドラーと回復処理は、同じ読み取り中の Promise を共有する。
        // A failed handler and recovery share the same in-flight read.
        return (progress.pending ??= progress.stream.next().then(
          (item) => {
            progress.pending = undefined;
            if (item.done) {
              progress.state = { kind: 'completed', result: item.value };
            } else {
              pendingEvents.push(item.value);
            }
            return item;
          },
          (error: unknown) => {
            progress.pending = undefined;
            progress.state = { kind: 'failed', error };
            throw error;
          },
        ));
      }
      async function* read(progress: StepStreamState): TurnStepStream {
        // Retired handlers cannot start further reads, including queued next calls.
        // 退役したハンドラーは、キューに積まれた next 呼び出しも含め、新たな読み取りを開始できない。
        while (!settled) {
          const item = await pull(progress);
          if (item.done) return item.value;
          yield item.value;
        }
        // A retired reader cannot publish a result; recovery owns the stream.
        // 退役した読み手は結果を公開できない。ストリームの所有権は回復処理に移っている。
        return undefined as never;
      }
      // 【補足】ハンドラーに渡す next。入力のうち turnId/index/messageCount/agentId/model/effort の変更を禁止し、
      // 1 回だけ下流 call(index+1) を作って read() でラップしたストリームを返す。
      const next = Object.assign(
        (updated: TurnStepInput): TurnStepStream => {
          if (settled)
            throw new Error(`${hook.moduleId}: next() after turn.step settled`);
          for (const key of [
            'turnId',
            'index',
            'messageCount',
            'agentId',
            'model',
            'effort',
          ] as const) {
            if (updated[key] !== e[key])
              throw new Error(
                `${hook.moduleId}: turn.step cannot change ${key}`,
              );
          }
          if (downstream)
            throw new Error(
              `${hook.moduleId}: turn.step next() may only be called once`,
            );
          downstream = {
            stream: call(index + 1, updated),
            state: { kind: 'idle' },
          };
          return read(downstream);
        },
        { signal },
      );
      let handler: TurnStepStream | undefined;
      let finished = false;
      // 【補足】メインループ: ハンドラーのジェネレーターから 1 件ずつ取り出して外へ yield する。
      // 正常完了なら結果の整合性（turnId/index 一致、answer が文字列、toolUses が配列）を検証して返す。
      // ハンドラーが例外を投げたら catch 節で回復処理（下記）に入る。
      try {
        for (;;) {
          let item: IteratorResult<ModelRequestRunnerEvent, TurnStepResult>;
          try {
            handler ??= hook.handler(context, Object.freeze(e), next);
            item = await handler.next();
            finished = item.done === true;
            // A handler cannot turn a failed native request into a successful step.
            // ハンドラーは、失敗したネイティブ要求を成功したステップに変えることはできない。
            if (downstream?.state.kind === 'failed')
              throw downstream.state.error;
            if (item.done) {
              const result = item.value;
              if (
                !result ||
                result.turnId !== e.turnId ||
                result.index !== e.index ||
                typeof result.answer !== 'string' ||
                !Array.isArray(result.toolUses)
              ) {
                throw new Error(`${hook.moduleId}: invalid turn.step result`);
              }
              return result;
            }
          } catch (error) {
            settled = true;
            // 【補足】以下は回復処理: このハンドラーを退役させ、下流（無ければ新規に開始）を直接最後まで読む。
            // ただし下流自体の失敗や、未開始の段階でのキャンセルは例外をそのまま投げる。
            if (downstream?.state.kind === 'failed')
              throw downstream.state.error;
            // Cancellation prevents starting work, not settling work already started.
            // キャンセルは処理の「開始」を止めるものであり、既に開始した処理の決着は止めない。
            if (
              signal.aborted &&
              (!downstream || downstream.state.kind === 'idle')
            ) {
              throw error;
            }
            emitTurnHookFailed({
              sessionId: context.sessionId,
              turnId: e.turnId,
              agentId: e.agentId,
              stepIndex: e.index,
              moduleId: hook.moduleId,
              stage: 'turn.step',
              error,
            });
            downstream ??= {
              stream: call(index + 1, e),
              state: { kind: 'idle' },
            };
            // Settle the old read, then drain the native stream even after cancellation.
            // 古い読み取りを決着させてから、キャンセル後であってもネイティブのストリームを最後まで読み切る。
            // その中断結果には使用量やツール決着の事実が含まれているため（捨てると統計や後処理が狂う）。
            // Its interrupted result carries usage and tool settlement facts.
            await downstream.pending;
            for (;;) {
              yield* pendingEvents;
              pendingEvents.length = 0;
              if (downstream.state.kind === 'completed')
                return downstream.state.result;
              await pull(downstream);
            }
          }
          // 【補足】ハンドラーが中継したイベントは pendingEvents（未転送リスト）から取り除く。
          const pendingIndex = pendingEvents.indexOf(item.value);
          if (pendingIndex !== -1) pendingEvents.splice(pendingIndex, 1);
          // Consumer throw/return belongs to stream closure, not hook recovery.
          // 利用側の throw/return はストリームのクローズとして扱い、フックの回復処理の対象にはしない。
          yield item.value;
        }
      } finally {
        // 【補足】後片付け: 途中で終わったハンドラーのジェネレーターと、未完了の下流ストリームを return() で閉じる。
        settled = true;
        if (handler && !finished) {
          try {
            await handler.return(undefined as never);
          } catch {
            /* Preserve the original failure. （元の失敗を保持する） */
          }
        }
        if (
          downstream &&
          (downstream.state.kind === 'idle' ||
            downstream.state.kind === 'running')
        ) {
          try {
            await downstream.stream.return(undefined as never);
          } catch {
            /* Preserve the original failure. （元の失敗を保持する） */
          }
        }
      }
    }
    return call(0, input);
  }
}

// 【補足】Object.freeze は浅い凍結なので、子オブジェクトを再帰的に凍結する。WeakSet で循環参照を検出。
/** 冻结独立快照，避免处理器修改宿主终态或影响后续模块的统计输入。 （独立したスナップショットを凍結し、ハンドラーがホストの終端状態を書き換えたり、後続モジュールの統計入力に影響したりするのを防ぐ） */
function freezeSnapshot<T>(value: T, seen = new WeakSet<object>()): T {
  if (value && typeof value === 'object' && !seen.has(value)) {
    seen.add(value);
    for (const child of Object.values(value)) freezeSnapshot(child, seen);
    Object.freeze(value);
  }
  return value;
}
