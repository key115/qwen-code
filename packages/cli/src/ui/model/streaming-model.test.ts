/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./streaming-model.ts のストリーミング状態モデル
// （reducer 方式）の単体テスト。LLM 応答の細かいイベント（text 差分、thinking 差分、
// ツール開始/出力/終了、サブエージェント task、user 入力、done）を順番に畳み込み（fold）、
// 画面に表示する履歴アイテム（assistant / thinking / tool / task / user）の配列に変換する。
// reduceStreamEvent(state, event) は「前の状態 + イベント → 新しい状態」を返す純粋関数で、
// 元の状態を書き換えない（イミュータブル）。Java でいえば不変オブジェクトを毎回作り直す方式。
// 主な利用元: packages/cli/src/ui/opentui/event-adapter.ts、live-session-model.ts。
import { describe, expect, it } from 'vitest';
import {
  initialStreamingModelState,
  reduceStreamEvent,
  reduceStreamEvents,
  selectIsDone,
  selectIsStreaming,
  selectItemById,
  selectItems,
} from './streaming-model.js';
import type {
  HistoryItem,
  StreamingModelState,
  StreamEvent,
} from './streaming-model.js';

// 【補足】初期状態からイベント列をまとめて畳み込むテスト用ヘルパー。
function reduceAll(events: StreamEvent[]): StreamingModelState {
  return reduceStreamEvents(initialStreamingModelState, events);
}

describe('streamingModel', () => {
  // 【補足】連続する text 差分を 1 つの assistant アイテムにまとめること、
  // ツールで中断されたら次の text は新しい assistant アイテムになることを検証。
  describe('text merging', () => {
    it('merges consecutive text deltas into one streaming assistant item', () => {
      const state = reduceAll([
        { type: 'text', delta: 'Hello ' },
        { type: 'text', delta: 'world' },
      ]);
      const items = selectItems(state);
      expect(items).toHaveLength(1);
      expect(items[0]).toEqual({
        kind: 'assistant',
        id: 'assistant-0',
        text: 'Hello world',
        streaming: true,
      });
      expect(selectIsStreaming(state)).toBe(true);
    });

    it('starts a new assistant item after a tool interrupts the text stream', () => {
      const state = reduceAll([
        { type: 'text', delta: 'before' },
        { type: 'tool-start', id: 't1', tool: 'Read', title: 'Read foo.ts' },
        { type: 'tool-end', id: 't1', success: true, summary: '1 line' },
        { type: 'text', delta: 'after' },
      ]);
      const items = selectItems(state);
      expect(items).toHaveLength(3);
      expect(items[0]).toMatchObject({
        kind: 'assistant',
        text: 'before',
        streaming: false,
      });
      expect(items[2]).toMatchObject({
        kind: 'assistant',
        id: 'assistant-1',
        text: 'after',
        streaming: true,
      });
    });
  });

  // 【補足】thinking（モデルの思考過程）差分は thinking-end まで 1 ブロックに結合し、
  // 終了後の thinking は新ブロックになること、アクティブなブロックがない thinking-end は
  // 何もしない（no-op）ことを検証。
  describe('thinking start / end', () => {
    it('merges thinking deltas until thinking-end, then opens a new block', () => {
      const state = reduceAll([
        { type: 'thinking', delta: 'consider ' },
        { type: 'thinking', delta: 'options' },
        { type: 'thinking-end' },
        { type: 'thinking', delta: 'second burst' },
      ]);
      const items = selectItems(state);
      expect(items).toHaveLength(2);
      expect(items[0]).toEqual({
        kind: 'thinking',
        id: 'thinking-0',
        text: 'consider options',
        done: true,
      });
      expect(items[1]).toEqual({
        kind: 'thinking',
        id: 'thinking-1',
        text: 'second burst',
        done: false,
      });
    });

    it('treats thinking-end without an active thinking block as a no-op', () => {
      const state = reduceAll([{ type: 'thinking-end' }]);
      expect(selectItems(state)).toHaveLength(0);
    });
  });

  // 【補足】ツール呼び出しの表示: tool-output は差分ではなく「その時点の全出力スナップショット」
  // として最新のもので置き換え、tool-end で成功/失敗と要約を記録する。
  // 未知の id へのイベントは無視、ツール開始時に流れ中の assistant を確定させる、
  // 同じ id の tool-start が再送されたら既存アイテムをリセットする、をそれぞれ検証。
  describe('tool start / output / end', () => {
    it('tracks the latest tool output snapshot by id and closes with success and summary', () => {
      const state = reduceAll([
        { type: 'tool-start', id: 't1', tool: 'Bash', title: 'ls -la' },
        { type: 'tool-output', id: 't1', output: 'drwxr-xr-x\n' },
        { type: 'tool-output', id: 't1', output: 'drwxr-xr-x\ntotal 0\n' },
        { type: 'tool-end', id: 't1', success: true, summary: '2 lines' },
      ]);
      const tool = selectItemById(state, 't1');
      expect(tool).toEqual({
        kind: 'tool',
        id: 't1',
        tool: 'Bash',
        title: 'ls -la',
        output: 'drwxr-xr-x\ntotal 0\n',
        done: true,
        success: true,
        summary: '2 lines',
      });
    });

    it('records failed tools', () => {
      const state = reduceAll([
        { type: 'tool-start', id: 't1', tool: 'Bash', title: 'false' },
        { type: 'tool-end', id: 't1', success: false, summary: 'exit 1' },
      ]);
      expect(selectItemById(state, 't1')).toMatchObject({
        done: true,
        success: false,
        summary: 'exit 1',
      });
    });

    it('ignores tool-output and tool-end for unknown ids', () => {
      const before = reduceAll([
        { type: 'tool-start', id: 't1', tool: 'Bash', title: 'ls' },
      ]);
      const after = reduceAll([
        { type: 'tool-start', id: 't1', tool: 'Bash', title: 'ls' },
        { type: 'tool-output', id: 'ghost', output: 'nope' },
        { type: 'tool-end', id: 'ghost', success: true, summary: 'nope' },
      ]);
      expect(after.items).toEqual(before.items);
    });

    it('closes a trailing streaming assistant item on tool-start', () => {
      const state = reduceAll([
        { type: 'text', delta: 'intro' },
        { type: 'tool-start', id: 't1', tool: 'Read', title: 'Read bar.ts' },
      ]);
      expect(state.items[0]).toMatchObject({
        kind: 'assistant',
        streaming: false,
      });
    });

    it('resets the existing item when a tool-start is replayed', () => {
      // A retry/reconnect can re-emit a start whose id already exists; a
      // duplicate item would strand later events (first id hit) and leave
      // the ghost at done:false forever.
      // 日本語
      // リトライや再接続で、既に存在する id の start が再送されることがある。重複アイテムを
      // 作ると、後続イベントは最初に一致した id の方に当たってしまい（新しい方が取り残され）、
      // その幽霊アイテムは永遠に done:false のまま残ってしまう。
      const state = reduceAll([
        { type: 'tool-start', id: 't1', tool: 'Bash', title: 'ls' },
        { type: 'tool-output', id: 't1', output: 'stale' },
        { type: 'tool-start', id: 't1', tool: 'Bash', title: 'ls -la' },
        { type: 'tool-output', id: 't1', output: 'fresh' },
        { type: 'tool-end', id: 't1', success: true, summary: 'ok' },
      ]);
      expect(
        selectItems(state).filter((item) => item.kind === 'tool'),
      ).toHaveLength(1);
      expect(selectItemById(state, 't1')).toMatchObject({
        title: 'ls -la',
        output: 'fresh',
        done: true,
      });
    });
  });

  // 【補足】ユーザー入力イベントは text / promptId / sentToModel を持つ user アイテムになり、
  // 直前に流れていた assistant アイテムを確定（streaming:false）させることを検証。
  describe('user events', () => {
    it('produces a user item carrying text, promptId and sentToModel', () => {
      const state = reduceAll([
        {
          type: 'user',
          text: 'run the tests',
          promptId: 'sess########7',
          sentToModel: true,
        },
      ]);
      const items = selectItems(state);
      expect(items).toHaveLength(1);
      expect(items[0]).toEqual({
        kind: 'user',
        id: 'user-0',
        text: 'run the tests',
        promptId: 'sess########7',
        sentToModel: true,
      });
    });

    it('closes a trailing streaming assistant item', () => {
      const state = reduceAll([
        { type: 'text', delta: 'intro' },
        { type: 'user', text: 'next turn' },
      ]);
      expect(state.items[0]).toMatchObject({
        kind: 'assistant',
        streaming: false,
      });
      expect(state.items[1]).toMatchObject({ kind: 'user', text: 'next turn' });
    });
  });

  // 【補足】サブエージェント（task）の進捗表示: 進捗行は末尾 3 行だけ保持（画面を
  // 圧迫しないため）、未知 id は無視、task-start 再送でリセット、task-end でカード自体を
  // 消すことを検証。
  describe('task progress / end', () => {
    it('keeps only the tail of task progress lines', () => {
      const events: StreamEvent[] = [
        {
          type: 'task-start',
          id: 's1',
          name: 'researcher',
          description: 'bench ink frames',
        },
      ];
      for (const line of ['one', 'two', 'three', 'four', 'five']) {
        events.push({ type: 'task-progress', id: 's1', line });
      }
      const task = selectItemById(reduceAll(events), 's1');
      expect(task).toMatchObject({
        kind: 'task',
        progress: ['three', 'four', 'five'],
      });
    });

    it('ignores task-progress and task-end for unknown ids', () => {
      const start = {
        type: 'task-start',
        id: 's1',
        name: 'n',
        description: 'd',
      } as const;
      const before = reduceAll([start]);
      const after = reduceAll([
        start,
        { type: 'task-progress', id: 'ghost', line: 'nope' },
        { type: 'task-end', id: 'ghost' },
      ]);
      expect(after.items).toEqual(before.items);
    });

    it('resets the existing item when a task-start is replayed', () => {
      const state = reduceAll([
        { type: 'task-start', id: 's1', name: 'n', description: 'd' },
        { type: 'task-progress', id: 's1', line: 'stale' },
        { type: 'task-start', id: 's1', name: 'n2', description: 'd2' },
        { type: 'task-progress', id: 's1', line: 'fresh' },
      ]);
      expect(
        selectItems(state).filter((item) => item.kind === 'task'),
      ).toHaveLength(1);
      expect(selectItemById(state, 's1')).toMatchObject({
        name: 'n2',
        progress: ['fresh'],
      });
    });

    it('drops the task card once the subagent settles', () => {
      const state = reduceAll([
        {
          type: 'task-start',
          id: 's1',
          name: 'researcher',
          description: 'bench ink frames',
        },
        { type: 'task-progress', id: 's1', line: '↳ done' },
        { type: 'task-end', id: 's1' },
      ]);
      expect(selectItems(state)).toHaveLength(0);
      expect(selectItemById(state, 's1')).toBeUndefined();
    });
  });

  // 【補足】done（ターン終了）で末尾 assistant を確定し streaming を解除すること、
  // done の後もイベントを受け付けて次のターンを畳み込めること（複数ターン）、
  // 全種類混在のシナリオで順序どおりに並ぶことを検証。
  describe('done', () => {
    it('finalizes the trailing assistant item and clears streaming', () => {
      const state = reduceAll([
        { type: 'text', delta: 'all done ' },
        { type: 'text', delta: 'now' },
        { type: 'done' },
      ]);
      expect(selectItems(state)[0]).toMatchObject({
        kind: 'assistant',
        text: 'all done now',
        streaming: false,
      });
      expect(selectIsStreaming(state)).toBe(false);
      expect(selectIsDone(state)).toBe(true);
    });

    it('accepts further events after done (multi-turn fold)', () => {
      const state = reduceAll([
        { type: 'text', delta: 'turn one' },
        { type: 'done' },
        { type: 'text', delta: 'turn two' },
      ]);
      expect(selectItems(state)).toHaveLength(2);
      expect(selectIsStreaming(state)).toBe(true);
      expect(selectIsDone(state)).toBe(false);
    });

    it('folds a full mixed scenario in order', () => {
      const state = reduceAll([
        { type: 'thinking', delta: 'plan' },
        { type: 'thinking-end' },
        { type: 'text', delta: 'let me look' },
        { type: 'tool-start', id: 't1', tool: 'Read', title: 'Read a.ts' },
        { type: 'tool-output', id: 't1', output: 'contents' },
        { type: 'tool-end', id: 't1', success: true, summary: 'ok' },
        { type: 'text', delta: 'found it' },
        {
          type: 'task-start',
          id: 's1',
          name: 'worker',
          description: 'verify',
        },
        { type: 'task-progress', id: 's1', line: 'step' },
        { type: 'task-end', id: 's1' },
        { type: 'text', delta: 'summary' },
        { type: 'done' },
      ]);
      expect(selectItems(state).map((item) => item.kind)).toEqual([
        'thinking',
        'assistant',
        'tool',
        'assistant',
        'assistant',
      ]);
      expect(selectItemById(state, 't1')).toMatchObject({ done: true });
      expect(selectIsDone(state)).toBe(true);
    });
  });

  it('never mutates items held by earlier states on any updating branch', () => {
    // 【補足】既存アイテムを書き換えるすべての分岐で、以前に返した状態のアイテムを
    // 破壊的に変更していないことを検証。各ステップの state.items と、その時点の
    // structuredClone（深いコピー）を保存し、全イベント適用後に両者が一致するかを比べる。
    // どこかで push や代入による書き換えがあると、古いスナップショットが変わって検出できる。
    // Every branch that rewrites an existing item relies on
    // replace-not-mutate discipline over objects shared by reference with
    // every previously returned state, so fold one event per branch and
    // deep-check each captured snapshot after the whole fold.
    // 日本語
    // 既存アイテムを書き換えるすべての分岐は「書き換えずに置き換える（replace-not-mutate）」
    // 規律に依存している。オブジェクトは以前に返したすべての状態と参照で共有されているため、
    // 分岐ごとに 1 イベントずつ畳み込み、全体の畳み込み後に保存した各スナップショットを
    // 深く検査する。
    const scenarios: StreamEvent[][] = [
      [
        { type: 'text', delta: 'a' },
        { type: 'text', delta: 'b' },
      ],
      [
        { type: 'thinking', delta: 'a' },
        { type: 'thinking', delta: 'b' },
      ],
      [
        { type: 'tool-start', id: 't1', tool: 'Bash', title: 'ls' },
        { type: 'tool-output', id: 't1', output: 'x' },
      ],
      [
        { type: 'tool-start', id: 't1', tool: 'Bash', title: 'ls' },
        { type: 'tool-end', id: 't1', success: true, summary: 'ok' },
      ],
      [
        { type: 'task-start', id: 's1', name: 'n', description: 'd' },
        { type: 'task-progress', id: 's1', line: 'step' },
      ],
      [
        { type: 'task-start', id: 's1', name: 'n', description: 'd' },
        { type: 'task-end', id: 's1' },
      ],
      // closeTrailingAssistant rewrites the streaming assistant when a
      // start/user/done event lands — pin the rewrite through a captured
      // snapshot that must survive the fold.
      // 日本語
      // closeTrailingAssistant は start/user/done イベントが来たときに流れ中の assistant を
      // 書き換える。その書き換えを、畳み込み後も変化してはならない保存済みスナップショットで固定する。
      [
        { type: 'text', delta: 'a' },
        { type: 'tool-start', id: 't1', tool: 'Bash', title: 'ls' },
      ],
      [{ type: 'text', delta: 'a' }, { type: 'done' }],
      // thinking-end rewrites the trailing thinking item to done.
      // 日本語: thinking-end は末尾の thinking アイテムを done に書き換える。
      [{ type: 'thinking', delta: 'a' }, { type: 'thinking-end' }],
    ];
    for (const events of scenarios) {
      let state = initialStreamingModelState;
      const captured: Array<{
        items: readonly HistoryItem[];
        clone: HistoryItem[];
      }> = [];
      for (const event of events) {
        state = reduceStreamEvent(state, event);
        captured.push({
          items: state.items,
          clone: structuredClone([...state.items]),
        });
      }
      for (const { items, clone } of captured) {
        expect([...items]).toEqual(clone);
      }
    }
  });

  // 【補足】reduceStreamEvent が前の状態（の items 配列とその要素）を変更しないことを検証。
  // React は参照の同一性で変更を検出するため、破壊的変更があると再描画漏れの原因になる。
  it('never mutates the previous state', () => {
    const before = reduceAll([{ type: 'text', delta: 'a' }]);
    const beforeItems = selectItems(before);
    reduceStreamEvent(before, { type: 'text', delta: 'b' });
    expect(selectItems(before)).toBe(beforeItems);
    expect(beforeItems).toHaveLength(1);
    expect(beforeItems[0]).toMatchObject({ text: 'a' });
  });
});
