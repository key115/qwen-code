/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 1 回の query() 呼び出し（＝1 ターン）に対応する QueryTurn クラスを定義する。
// ターン単位フック（turn-hooks.ts の TurnHooks）を所有し、ループの各段階から
// フック段階（turn.start / turn.step / turn.step.result / turn.run.start / turn.run.end / turn.complete）を
// 呼び出す窓口になる。ターン ID・エージェント ID を自動で付け足し、最終回答テキストを集め、
// 終了時に 1 回だけ完了フックを発火する。
// 生成: event-bus/query/query-stream.ts の createQueryStream()（モジュールは TaskRunStatsAccumulator の
// 統計フック + config.turnHookFactories から作るもの、例: cron/cron-turn.ts）。
// 利用: event-bus/conversation/submit.ts（start）、event-bus/llm/inference.ts（step/stepResult）、
// event-bus/llm/request-preparation.ts（runStart）、event-bus/conversation/conversation-handler.ts
// （recordTerminal/runEnd）、query-stream.ts（observe/complete）。
import type { QueryEvent, Terminal } from './query-event.js';
import {
  TurnHooks,
  type TurnHookModule,
  type TurnStepInput,
  type TurnStepResult,
  type TurnStepStream,
  type TurnCompleteInput,
  type TurnRunStartInput,
  type TurnRunStartResult,
  type TurnStepResultInput,
  type TurnRunEndInput,
} from './turn-hooks.js';

// 【補足】QueryTurn の生成オプション。turnId は promptId、agentId はサブエージェントのときだけ設定される。
// modules はこのターン専用に生成されたフックモジュール群（ターンごとに状態を共有しないため毎回作る）。
export interface QueryTurnOptions {
  turnId: string;
  sessionId: string;
  agentId?: string;
  isSubagent?: boolean;
  signal: AbortSignal;
  modules: readonly TurnHookModule[];
}

/** Owns one invocation's hook modules, identity and finalization. （1 回の呼び出しのフックモジュール・識別情報・終了処理を所有する） */
export class QueryTurn {
  // 【補足】各フィールドの役割:
  //   active/completed: start 済みか / complete 済みか（二重発火防止）
  //   terminal: 最初に記録された終了情報（??= で最初の 1 回だけ保持）
  //   answer/answerParts: 最後のモデル応答のテキスト（完了フックへ渡す最終回答）
  //   awaitingResponse: 新しい要求が始まった直後か（次のアシスタント応答で answerParts をリセットする）
  //   lastStepModel: 最後のステップで実際に使われたモデル名（使用量に付ける）
  //   stepIndex: モデル呼び出しの通し番号
  private readonly hooks: TurnHooks;
  private readonly startedAt = Date.now();
  private active = false;
  private completed = false;
  private terminal?: Terminal;
  private answer = '';
  private answerParts: string[] = [];
  private awaitingResponse = true;
  private lastStepModel?: string;
  private stepIndex = 0;

  // 【補足】`constructor(private readonly options: ...)` は TypeScript の「パラメータプロパティ」で、
  // 引数宣言と同時に同名の private フィールドを定義・代入する（Java で this.options = options と書く省略形）。
  constructor(private readonly options: QueryTurnOptions) {
    this.hooks = new TurnHooks(options.modules, {
      sessionId: options.sessionId,
    });
  }

  // 【補足】ターン開始。turn.start フックを発火する（2 回目以降は何もしない）。
  // サブエージェントでは turn.start を発火しない（ユーザー入力を受け付けたメインエージェント用の段階のため）。
  async start(text: string): Promise<void> {
    if (this.active) return;
    this.active = true;
    if (!this.options.isSubagent) {
      await this.hooks.start(
        { text, turnId: this.options.turnId },
        this.options.signal,
      );
    }
  }

  // 【補足】query のイベントを 1 件ずつ観察し、最終回答テキストを組み立てる。
  // request_start が来たら「次のアシスタント応答で回答を作り直す」フラグを立てる。
  // 対象外: assistant 以外、サブエージェント内のツール由来（parent_tool_use_id あり）、
  // API エラー表示用メッセージ、仮想（isVirtual）メッセージ。
  // これにより「最後のモデル要求で返ってきたテキスト」だけが answer に残る。
  observe(event: QueryEvent): void {
    if (event.type === 'request_start') {
      this.awaitingResponse = true;
      return;
    }
    if (
      event.type !== 'assistant' ||
      event.parent_tool_use_id != null ||
      event.isApiErrorMessage ||
      event.isVirtual
    )
      return;
    if (this.awaitingResponse) {
      this.answerParts = [];
      this.awaitingResponse = false;
    }
    this.answerParts.push(
      ...event.message.content.flatMap((block) =>
        block?.type === 'text' ? [block.text] : [],
      ),
    );
    this.answer = this.answerParts.join('\n').trim();
  }

  // 【補足】1 回のモデル呼び出し（ステップ）を turn.step フックのチェーン経由で実行する。
  // `async *step` は非同期ジェネレーターメソッドで、モデルのストリーミングイベントを順に yield し、
  // 最後に TurnStepResult を return する。`yield*` は別のジェネレーターの出力をそのまま中継する構文。
  // executeModel が実際のモデル要求で、チェーンの最後に呼ばれる。完了時に使用モデル名を記録する。
  // `Omit<T, K>` は T から K のフィールドを除いた型（turnId 等はこのクラスが補うので呼び出し側は渡さない）。
  async *step(
    input: Omit<TurnStepInput, 'turnId' | 'agentId' | 'index'>,
    executeModel: (input: TurnStepInput) => TurnStepStream,
  ): TurnStepStream {
    const onStepCompleted = (result: TurnStepResult) => {
      if (result.usage) this.lastStepModel = result.usage.model;
      return result;
    };
    return yield* this.hooks.step(
      {
        ...input,
        index: this.stepIndex++,
        turnId: this.options.turnId,
        agentId: this.options.agentId,
      },
      async function* (stepInput) {
        return onStepCompleted(yield* executeModel(stepInput));
      },
      this.options.signal,
    );
  }

  // 【補足】以下 runStart / stepResult / runEnd は同期段階のフックを、ターン ID とエージェント ID を
  // 補って呼ぶだけの薄いラッパー。runStart の戻り値 trigger はタスクの発生源（user_prompt / scheduled 等）。
  runStart(
    input: Omit<TurnRunStartInput, 'turnId' | 'agentId'>,
  ): TurnRunStartResult {
    return this.hooks.runStart(
      { ...input, turnId: this.options.turnId, agentId: this.options.agentId },
      this.options.signal,
    );
  }

  stepResult(input: Omit<TurnStepResultInput, 'turnId' | 'agentId'>): void {
    this.hooks.stepResult(
      { ...input, turnId: this.options.turnId, agentId: this.options.agentId },
      this.options.signal,
    );
  }

  runEnd(input: Omit<TurnRunEndInput, 'turnId' | 'agentId'>): void {
    this.hooks.runEnd(
      { ...input, turnId: this.options.turnId, agentId: this.options.agentId },
      this.options.signal,
    );
  }

  // 【補足】終了情報を記録する。`??=` は「左辺が null/undefined のときだけ代入」なので最初の値が残る。
  recordTerminal(terminal: Terminal): void {
    this.terminal ??= terminal;
  }

  // 【補足】ターンを完了させ turn.complete フックを発火する（start していない、または完了済みなら何もしない）。
  // 手順:
  //   1. 記録済みの terminal（無ければ fallbackReason）から終了理由を決める。
  //   2. 中断（abort / 繰り返しツール呼び出し拒否）、拒否応答（refusal）、エラー、通常回答に分類する。
  //   3. 所要時間は terminal.durationMs、無ければ開始からの経過時間。
  //   4. 使用量は terminal.usage を structuredClone（深いコピー）し、最後のステップのモデル名を付ける。
  // 呼び出し元: event-bus/query/query-stream.ts（ストリーム終了時）。
  async complete(fallbackReason: Terminal['reason']): Promise<void> {
    if (!this.active || this.completed) return;
    this.completed = true;
    const terminal = this.terminal;
    const reason = terminal?.reason ?? fallbackReason;
    const isAborted =
      reason === 'abort' || reason === 'repeated_tool_call_denied';
    const input: TurnCompleteInput = {
      turnId: this.options.turnId,
      agentId: this.options.agentId,
      answer: this.answer,
      durationMs: terminal?.durationMs ?? Date.now() - this.startedAt,
      isAborted,
      reason: isAborted
        ? 'aborted'
        : terminal?.modelStopReason === 'refusal'
          ? 'refusal'
          : reason === 'error'
            ? 'error'
            : 'answer',
      ...(terminal?.modelStopReason === 'refusal'
        ? { refusal: { category: null, explanation: null } }
        : {}),
      ...(terminal && this.lastStepModel !== undefined
        ? {
            usage: {
              ...structuredClone(terminal.usage),
              model: this.lastStepModel,
            },
          }
        : {}),
    };
    await this.hooks.complete(input);
  }
}
