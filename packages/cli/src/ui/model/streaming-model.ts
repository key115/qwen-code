/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Framework-neutral streaming state machine: folds agent-loop stream events
 * into render-ready history items. Extracted from the OpenTUI POC's applyEvent
 * reducer so any renderer binding (ink today, OpenTUI tomorrow) shares one
 * source of truth for history.
 *
 * This module must not import react / solid / ink / @opentui — the rule is
 * enforced by `scripts/check-tui-dep-direction.mjs` (wired into CI via
 * `npm run check:tui-dep-direction`).
 *
 * 日本語
 * フレームワーク非依存のストリーミング状態機械: エージェントループのストリームイベントを
 * 描画可能な履歴項目へ畳み込む（fold）。OpenTUI の POC にあった applyEvent リデューサーから
 * 切り出したもので、どのレンダラー実装（現在は ink、将来は OpenTUI）も履歴について
 * 単一の情報源（single source of truth）を共有できる。
 *
 * このモジュールは react / solid / ink / @opentui を import してはならない — このルールは
 * `scripts/check-tui-dep-direction.mjs` で強制されている（`npm run check:tui-dep-direction`
 * 経由で CI に組み込み済み）。
 *
 * 【補足】このファイルの役割: StreamEvent（入力イベント）と HistoryItem（描画用項目）の型、
 * および純粋関数のリデューサー reduceStreamEvent() を定義する。
 * 主な利用元: packages/cli/src/ui/opentui/event-adapter.ts（エージェントのイベントを StreamEvent に変換）、
 * packages/cli/src/ui/opentui/live-session-model.ts（状態を保持して描画側へ渡す）。
 * Redux 的な「状態 + イベント → 新しい状態」のイミュータブル設計。
 */

// 【補足】StreamEvent は type フィールドで判別する判別共用体（discriminated union）。
// Java の sealed interface + record の組み合わせに近く、switch(event.type) で型が自動的に絞り込まれる。
export type StreamEvent =
  | {
      type: 'user';
      text: string;
      /** Stable turn key (`sessionId########promptCount`) — file checkpoints
       * are keyed by it, so /rewind needs it on the user item.
       * （安定したターンキー（`sessionId########promptCount`）。ファイルのチェックポイントは
       * このキーで管理されるため、/rewind はユーザー項目上にこれを必要とする。） */
      promptId?: string;
      /** False when the echoed command was handled locally (never sent). （表示したコマンドがローカルで処理された（モデルへ送信されなかった）場合は false。） */
      sentToModel?: boolean;
    }
  | { type: 'thinking'; delta: string }
  | { type: 'thinking-end' }
  | { type: 'text'; delta: string }
  | { type: 'tool-start'; id: string; tool: string; title: string }
  /** The whole output so far, not an increment — a tool card replaces its
   * output per event, unlike the incremental `text`/`thinking` above.
   * （増分ではなく、その時点までの出力全体。上の `text`/`thinking` が増分を追記するのと異なり、
   * ツールカードはイベントごとに出力を丸ごと置き換える。） */
  | { type: 'tool-output'; id: string; output: string }
  | { type: 'tool-end'; id: string; success: boolean; summary: string }
  | { type: 'task-start'; id: string; name: string; description: string }
  | { type: 'task-progress'; id: string; line: string }
  | { type: 'task-end'; id: string }
  | { type: 'done' };

// 【補足】HistoryItem は kind で判別する描画用の履歴項目。StreamEvent と違い、
// thinking/assistant の差分（delta）は連結済みの text として保持される。
export type HistoryItem =
  | {
      kind: 'user';
      id: string;
      text: string;
      promptId?: string;
      sentToModel?: boolean;
    }
  | { kind: 'thinking'; id: string; text: string; done: boolean }
  | { kind: 'assistant'; id: string; text: string; streaming: boolean }
  | {
      kind: 'tool';
      id: string;
      tool: string;
      title: string;
      output: string;
      done: boolean;
      success?: boolean;
      summary?: string;
    }
  | {
      kind: 'task';
      id: string;
      name: string;
      description: string;
      progress: string[];
    };

/**
 * Fold state of the streamed history. Named distinctly from the UI
 * lifecycle enum `StreamingState` (ui/types.ts) — this one tracks history
 * items, that one tracks Idle/Responding/WaitingForConfirmation.
 *
 * 日本語
 * ストリーム履歴の畳み込み状態。UI ライフサイクル用の列挙型 `StreamingState`（ui/types.ts）
 * とは意図的に別名にしている — こちらは履歴項目を追跡し、あちらは
 * Idle/Responding/WaitingForConfirmation を追跡する。
 */
export interface StreamingModelState {
  readonly items: readonly HistoryItem[];
  readonly streaming: boolean;
  readonly done: boolean;
  /** Bookkeeping: id source for items whose events carry no id. （管理用: イベントに id が無い項目（user/thinking/assistant）の id 採番元。） */
  readonly nextSeq: number;
}

export const initialStreamingModelState: StreamingModelState = {
  items: [],
  streaming: false,
  done: false,
  nextSeq: 0,
};

// 【補足】タスク（サブエージェント等）の進捗行は直近 3 行だけ保持する。
const TASK_PROGRESS_TAIL = 3;

function findItemIndex(
  items: readonly HistoryItem[],
  kind: 'tool' | 'task',
  id: string,
): number {
  return items.findIndex((item) => item.kind === kind && item.id === id);
}

/**
 * Pure reducer: apply one stream event to the history state.
 * Never mutates the input state.
 *
 * 日本語
 * 純粋なリデューサー: 1 つのストリームイベントを履歴状態に適用する。
 * 入力の状態は決して書き換えない。
 * 【補足】items 配列をコピーし、変更する要素はスプレッド構文（{ ...last, text }）で
 * 新しいオブジェクトに置き換える。React などが参照比較で変更を検出できるようにするため。
 */
export function reduceStreamEvent(
  state: StreamingModelState,
  event: StreamEvent,
): StreamingModelState {
  const items = [...state.items];
  const last = items[items.length - 1];
  let nextSeq = state.nextSeq;

  // 【補足】末尾がストリーミング中のアシスタント発言なら、streaming: false にして確定させる。
  // ユーザー発言・ツール開始・タスク開始・done の各イベントで、それまでの応答テキストが区切られる。
  const closeTrailingAssistant = () => {
    if (last?.kind === 'assistant' && last.streaming) {
      items[items.length - 1] = { ...last, streaming: false };
    }
  };

  switch (event.type) {
    case 'user': {
      closeTrailingAssistant();
      items.push({
        kind: 'user',
        id: `user-${nextSeq++}`,
        text: event.text,
        promptId: event.promptId,
        sentToModel: event.sentToModel,
      });
      break;
    }
    case 'thinking': {
      // 【補足】直前が未完了の thinking なら差分を連結、そうでなければ新しい項目を作る。
      if (last?.kind === 'thinking' && !last.done) {
        items[items.length - 1] = { ...last, text: last.text + event.delta };
      } else {
        items.push({
          kind: 'thinking',
          id: `thinking-${nextSeq++}`,
          text: event.delta,
          done: false,
        });
      }
      break;
    }
    case 'thinking-end': {
      if (last?.kind === 'thinking') {
        items[items.length - 1] = { ...last, done: true };
      }
      break;
    }
    case 'text': {
      if (last?.kind === 'assistant' && last.streaming) {
        items[items.length - 1] = { ...last, text: last.text + event.delta };
      } else {
        items.push({
          kind: 'assistant',
          id: `assistant-${nextSeq++}`,
          text: event.delta,
          streaming: true,
        });
      }
      break;
    }
    case 'tool-start': {
      closeTrailingAssistant();
      const fresh: HistoryItem = {
        kind: 'tool',
        id: event.id,
        tool: event.tool,
        title: event.title,
        output: '',
        done: false,
      };
      // A retry/reconnect can replay a start for an id that already exists;
      // reset that item instead of pushing a duplicate that later events
      // (which match the first id hit) would leave stranded at done:false.
      // 再試行・再接続により、既に存在する id の開始イベントが再送されることがある。
      // 重複を追加すると、後続イベント（最初に見つかった id に一致する）が更新しない側が
      // done:false のまま取り残されるため、既存項目をリセットする。
      const index = findItemIndex(items, 'tool', event.id);
      if (index >= 0) {
        items[index] = fresh;
      } else {
        items.push(fresh);
      }
      break;
    }
    case 'tool-output': {
      const index = findItemIndex(items, 'tool', event.id);
      if (index >= 0) {
        // 【補足】Extract<Union, 条件> は共用体から条件に合うメンバーだけを取り出すユーティリティ型。
        const tool = items[index] as Extract<HistoryItem, { kind: 'tool' }>;
        items[index] = { ...tool, output: event.output };
      }
      break;
    }
    case 'tool-end': {
      const index = findItemIndex(items, 'tool', event.id);
      if (index >= 0) {
        const tool = items[index] as Extract<HistoryItem, { kind: 'tool' }>;
        items[index] = {
          ...tool,
          done: true,
          success: event.success,
          summary: event.summary,
        };
      }
      break;
    }
    case 'task-start': {
      closeTrailingAssistant();
      const fresh: HistoryItem = {
        kind: 'task',
        id: event.id,
        name: event.name,
        description: event.description,
        progress: [],
      };
      // Replayed-start reset; see the tool-start case for the reasoning.
      // 再送された開始イベントのリセット。理由は tool-start の case を参照。
      const index = findItemIndex(items, 'task', event.id);
      if (index >= 0) {
        items[index] = fresh;
      } else {
        items.push(fresh);
      }
      break;
    }
    case 'task-progress': {
      const index = findItemIndex(items, 'task', event.id);
      if (index >= 0) {
        const task = items[index] as Extract<HistoryItem, { kind: 'task' }>;
        items[index] = {
          ...task,
          progress: [
            ...task.progress.slice(-(TASK_PROGRESS_TAIL - 1)),
            event.line,
          ],
        };
      }
      break;
    }
    // 【補足】タスク終了時は項目を履歴から削除する（タスクは実行中だけ表示する一時的な項目）。
    case 'task-end': {
      const index = findItemIndex(items, 'task', event.id);
      if (index >= 0) items.splice(index, 1);
      break;
    }
    case 'done': {
      closeTrailingAssistant();
      break;
    }
    default: {
      // Exhaustiveness guard: a new StreamEvent variant without a reducer
      // case must fail compilation, not silently drop from history.
      // 網羅性チェック: StreamEvent に新しいバリアントを追加して case を書き忘れた場合、
      // 履歴から黙って欠落するのではなくコンパイルエラーにする。
      // 【補足】すべての case を処理済みなら event の型は never に絞り込まれるため、代入が通る。
      const unhandled: never = event;
      throw new Error(
        `unhandled stream event: ${(unhandled as { type: string }).type}`,
      );
    }
  }

  return {
    items,
    streaming: event.type !== 'done',
    done: event.type === 'done',
    nextSeq,
  };
}

/** Fold a sequence of events over a starting state. （開始状態に対して一連のイベントを順に畳み込む。） */
export function reduceStreamEvents(
  state: StreamingModelState,
  events: readonly StreamEvent[],
): StreamingModelState {
  return events.reduce(reduceStreamEvent, state);
}

// 【補足】以下の select* はセレクター関数。描画側が状態の内部構造に直接依存しないための薄いアクセサー。
export function selectItems(
  state: StreamingModelState,
): readonly HistoryItem[] {
  return state.items;
}

export function selectIsStreaming(state: StreamingModelState): boolean {
  return state.streaming;
}

export function selectIsDone(state: StreamingModelState): boolean {
  return state.done;
}

export function selectItemById(
  state: StreamingModelState,
  id: string,
): HistoryItem | undefined {
  return state.items.find((item) => item.id === id);
}
