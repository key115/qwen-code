/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { backgroundContinuationRegistry } from '../tasks/background-continuation-registry.js';
import {
  enqueue,
  enqueuePendingNotification,
  dequeue,
  dequeueAllMatching,
  getCommandsByMaxPriority,
  getMidTurnEligibleCommands,
  hasMidTurnConsumableCommand,
  isMidTurnConsumableCommand,
  remove,
  removeByFilter,
  peek,
  hasCommandsInQueue,
  clearCommandQueue,
  getCommandQueue,
  recheckCommandQueue,
  isSlashCommand,
  getCommandQueueSnapshot,
  getCommandQueueLength,
  getCommandQueueRevision,
  subscribeToCommandQueue,
  setInFlightDrainBatch,
  clearInFlightDrainBatch,
  someInFlightDrainCommand,
  getInFlightDrainBatch,
  markCancelPending,
  markInFlightDrainBatchCancelPending,
  consumeCancelPending,
  consumeInFlightBatchCancellation,
  _resetQueueForTest,
} from './messageQueueManager.js';

// 【補足】このファイルの役割: messageQueueManager.ts（統合メッセージキュー）の単体テスト。
// ユーザー入力・バックグラウンドタスクの完了通知・保留中の権限確認などは、すべてこの 1 本のキューを通り、
// モデルが手すき（idle）になったときに UI 側（React の useSyncExternalStore）がまとめて取り出して処理する。
// 主な仕様:
//   - 優先度は 'now' > 'next' > 'later'。同じ優先度内は FIFO（先入れ先出し）
//   - enqueue()（ユーザー入力用）の既定は 'next'、enqueuePendingNotification()（システム通知用）の既定は 'later'
//     → システム通知のせいでユーザー入力が後回しにされ続ける（starvation）ことを防ぐ
//   - 実際に中身が変わった操作のときだけ revision（変更番号）が増え、購読者（listener）に通知される
//   - 取り出し後〜実行開始までの「処理中バッチ（in-flight drain batch）」もキャンセル対象として追跡する
// キューはモジュールレベル（Java でいう static フィールド）の状態なので、
// 各テスト前に _resetQueueForTest() で必ず初期化する。

describe('messageQueueManager', () => {
  // 【補足】バックグラウンド処理の継続 ID（continuationId）付き通知は、dequeue しただけでは
  // 「保留中」のまま残り、キューから破棄（clearCommandQueue 等）されたときに初めて解放されることを確認する。
  // dequeue → 再 enqueue のように一時的に取り出しても、継続情報が失われないようにするため。
  // 【補足】beforeEach はこの it より後に書かれているが、describe 内の全テストに適用される。
  it(
    'retains continuation across dequeue and discards only on removal',
    () => {
      const continuationId = backgroundContinuationRegistry.register(
        's',
        'b'
      );
      enqueuePendingNotification({
        prompt: 'done',
        commandMode: 'task-notification',
        continuationId,
      });
      const command = dequeue()!;
      expect(backgroundContinuationRegistry.isPending(
        's',
        'b'
      )).toBe(true);
      enqueue(command);
      clearCommandQueue();
      expect(backgroundContinuationRegistry.isPending(
        's',
        'b'
      )).toBe(false);
    }
  );
  beforeEach(() => {
    _resetQueueForTest();
  });

  // 【補足】通知用 enqueue の既定優先度が 'later' であること、明示指定が優先されることを確認。
  describe('enqueuePendingNotification', () => {
    it('should add a command to the queue with default priority "later"', () => {
      enqueuePendingNotification({
        prompt: 'test',
        commandMode: 'task-notification',
      });
      expect(getCommandQueueLength()).toBe(1);
      const snapshot = getCommandQueueSnapshot();
      expect(snapshot[0]?.priority).toBe('later');
      expect(snapshot[0]?.prompt).toBe('test');
      expect(snapshot[0]?.commandMode).toBe('task-notification');
    });

    it('should respect explicit priority', () => {
      enqueuePendingNotification({
        prompt: 'urgent',
        commandMode: 'task-notification',
        priority: 'next',
      });
      expect(getCommandQueueSnapshot()[0]?.priority).toBe('next');
    });
  });

  // 【補足】revision は「キューの中身が変わった回数」。読み取り専用の操作や、何も消さなかった削除、
  // 空のキューのクリアでは増えないことまで確認する。無駄な再描画や誤った変更検知を防ぐため。
  // 【補足】最初のテストの最後が start + 8 から start + 10 に飛ぶのは、enqueue('last') で +1、clearCommandQueue() で +1 されるため。
  describe('command queue revision', () => {
    it('increments exactly once for every actual queue mutation', () => {
      const start = getCommandQueueRevision();
      enqueue({ prompt: 'a', commandMode: 'prompt' });
      expect(getCommandQueueRevision()).toBe(start + 1);

      enqueuePendingNotification({
        prompt: 'notification',
        commandMode: 'task-notification',
      });
      expect(getCommandQueueRevision()).toBe(start + 2);

      dequeue((command) => command.prompt === 'a');
      expect(getCommandQueueRevision()).toBe(start + 3);

      enqueue({ prompt: 'b', commandMode: 'prompt' });
      enqueue({ prompt: 'c', commandMode: 'prompt' });
      expect(getCommandQueueRevision()).toBe(start + 5);

      dequeueAllMatching((command) => command.prompt === 'b');
      expect(getCommandQueueRevision()).toBe(start + 6);

      const [c] = getCommandsByMaxPriority('later').filter(
        (command) => command.prompt === 'c',
      );
      remove(c ? [c] : []);
      expect(getCommandQueueRevision()).toBe(start + 7);

      removeByFilter((command) => command.commandMode === 'task-notification');
      expect(getCommandQueueRevision()).toBe(start + 8);

      enqueue({ prompt: 'last', commandMode: 'prompt' });
      clearCommandQueue();
      expect(getCommandQueueRevision()).toBe(start + 10);
    });

    it('does not increment for reads, notifications, or no-op removals', () => {
      enqueue({ prompt: 'kept', commandMode: 'prompt' });
      const revision = getCommandQueueRevision();

      peek();
      getCommandQueue();
      getCommandQueueSnapshot();
      getCommandQueueLength();
      recheckCommandQueue();
      dequeue(() => false);
      dequeueAllMatching(() => false);
      remove([]);
      remove([{ prompt: 'copy', commandMode: 'prompt' }]);
      removeByFilter(() => false);

      expect(getCommandQueueRevision()).toBe(revision);
    });

    it('does not increment when clearing an already empty queue', () => {
      const revision = getCommandQueueRevision();

      clearCommandQueue();

      expect(getCommandQueueRevision()).toBe(revision);
    });
  });

  // 【補足】ユーザー入力用 enqueue の既定優先度が 'next' であることを確認。
  describe('enqueue', () => {
    it('should add a command with default priority "next"', () => {
      enqueue({
        prompt: 'user input',
        commandMode: 'prompt',
      });
      expect(getCommandQueueLength()).toBe(1);
      const snapshot = getCommandQueueSnapshot();
      expect(snapshot[0]?.priority).toBe('next');
      expect(snapshot[0]?.prompt).toBe('user input');
    });

    it('should respect explicit priority', () => {
      enqueue({
        prompt: 'urgent',
        commandMode: 'prompt',
        priority: 'now',
      });
      expect(getCommandQueueSnapshot()[0]?.priority).toBe('now');
    });
  });

  // 【補足】dequeue: 優先度順・同優先度内 FIFO・フィルタ（例: メインスレッド宛てのみ）で取り出せることを確認。
  // targetAgentId 付きのコマンドはサブエージェント宛てなので、メイン側は undefined のものだけを取り出す。
  describe('dequeue', () => {
    it('should return undefined for empty queue', () => {
      expect(dequeue()).toBeUndefined();
    });

    it('should dequeue highest priority first', () => {
      enqueuePendingNotification({
        prompt: 'later-item',
        commandMode: 'task-notification',
        priority: 'later',
      });
      enqueuePendingNotification({
        prompt: 'next-item',
        commandMode: 'task-notification',
        priority: 'next',
      });
      enqueuePendingNotification({
        prompt: 'now-item',
        commandMode: 'task-notification',
        priority: 'now',
      });

      const first = dequeue();
      expect(first?.prompt).toBe('now-item');

      const second = dequeue();
      expect(second?.prompt).toBe('next-item');

      const third = dequeue();
      expect(third?.prompt).toBe('later-item');
    });

    it('should dequeue FIFO within same priority', () => {
      enqueuePendingNotification({
        prompt: 'first',
        commandMode: 'task-notification',
      });
      enqueuePendingNotification({
        prompt: 'second',
        commandMode: 'task-notification',
      });

      expect(dequeue()?.prompt).toBe('first');
      expect(dequeue()?.prompt).toBe('second');
    });

    it('should respect filter', () => {
      enqueuePendingNotification({
        prompt: 'agent-1',
        commandMode: 'task-notification',
        targetAgentId: 'a1',
      });
      enqueuePendingNotification({
        prompt: 'main-thread',
        commandMode: 'task-notification',
      });

      const result = dequeue((cmd) => cmd.targetAgentId === undefined);
      expect(result?.prompt).toBe('main-thread');
      expect(getCommandQueueLength()).toBe(1);
    });
  });

  // 【補足】peek: 取り出さずに先頭（最優先）を覗き見るだけで、キュー長が変わらないことを確認。
  describe('peek', () => {
    it('should return undefined for empty queue', () => {
      expect(peek()).toBeUndefined();
    });

    it('should return highest priority without removing', () => {
      enqueuePendingNotification({
        prompt: 'later',
        commandMode: 'task-notification',
        priority: 'later',
      });
      enqueue({
        prompt: 'next',
        commandMode: 'prompt',
        priority: 'next',
      });

      const peeked = peek();
      expect(peeked?.prompt).toBe('next');
      expect(getCommandQueueLength()).toBe(2); // not removed （削除されていない）
    });

    it('should respect filter', () => {
      enqueue({ prompt: 'a', commandMode: 'prompt', priority: 'now' });
      enqueuePendingNotification({
        prompt: 'b',
        commandMode: 'task-notification',
        priority: 'next',
      });

      const result = peek((cmd) => cmd.commandMode === 'task-notification');
      expect(result?.prompt).toBe('b');
    });
  });

  // 【補足】条件に合うものを全部まとめて取り出し、合わないものはキューに残すことを確認。
  describe('dequeueAllMatching', () => {
    it('should drain all matching commands', () => {
      enqueuePendingNotification({
        prompt: 'notif-1',
        commandMode: 'task-notification',
      });
      enqueuePendingNotification({ prompt: 'prompt-1', commandMode: 'prompt' });
      enqueuePendingNotification({
        prompt: 'notif-2',
        commandMode: 'task-notification',
      });

      const matched = dequeueAllMatching(
        (cmd) => cmd.commandMode === 'task-notification',
      );
      expect(matched).toHaveLength(2);
      expect(matched[0]?.prompt).toBe('notif-1');
      expect(matched[1]?.prompt).toBe('notif-2');
      expect(getCommandQueueLength()).toBe(1);
    });

    it('should return empty array if nothing matches', () => {
      enqueuePendingNotification({ prompt: 'x', commandMode: 'prompt' });
      const matched = dequeueAllMatching(
        (cmd) => cmd.commandMode === 'task-notification',
      );
      expect(matched).toHaveLength(0);
      expect(getCommandQueueLength()).toBe(1);
    });
  });

  // 【補足】指定優先度「以上」（'next' なら now と next）のコマンドを、削除せずに一覧取得できることを確認。
  describe('getCommandsByMaxPriority', () => {
    it('should return commands at or above threshold without removing', () => {
      enqueuePendingNotification({
        prompt: 'now',
        commandMode: 'task-notification',
        priority: 'now',
      });
      enqueuePendingNotification({
        prompt: 'next',
        commandMode: 'task-notification',
        priority: 'next',
      });
      enqueuePendingNotification({
        prompt: 'later',
        commandMode: 'task-notification',
        priority: 'later',
      });

      const nextAndAbove = getCommandsByMaxPriority('next');
      expect(nextAndAbove).toHaveLength(2);
      expect(nextAndAbove.map((c) => c.prompt)).toEqual(['now', 'next']);
      // Queue unchanged
      // （訳）キューは変化していない。
      expect(getCommandQueueLength()).toBe(3);
    });

    it('should support filter parameter', () => {
      enqueuePendingNotification({
        prompt: 'a',
        commandMode: 'task-notification',
        priority: 'next',
        targetAgentId: 'agent-1',
      });
      enqueuePendingNotification({
        prompt: 'b',
        commandMode: 'task-notification',
        priority: 'next',
      });

      const mainOnly = getCommandsByMaxPriority(
        'next',
        (cmd) => cmd.targetAgentId === undefined,
      );
      expect(mainOnly).toHaveLength(1);
      expect(mainOnly[0]?.prompt).toBe('b');
    });
  });

  // 【補足】remove: 中身が同じでも別オブジェクトは消さず、参照の同一性（===、Java の == と同じ）で削除することを確認。
  describe('remove', () => {
    it('should remove commands by reference identity', () => {
      enqueuePendingNotification({
        prompt: 'a',
        commandMode: 'task-notification',
      });
      enqueuePendingNotification({
        prompt: 'b',
        commandMode: 'task-notification',
      });

      // snapshot items are copies, but getCommandsByMaxPriority returns references
      // （訳）スナップショットの要素はコピーだが、getCommandsByMaxPriority は実体への参照を返す。
      const refs = getCommandsByMaxPriority('later');
      remove(refs.slice(0, 1));
      expect(getCommandQueueLength()).toBe(1);
      expect(getCommandQueueSnapshot()[0]?.prompt).toBe('b');
    });

    it('should no-op on empty array', () => {
      enqueuePendingNotification({
        prompt: 'a',
        commandMode: 'task-notification',
      });
      remove([]);
      expect(getCommandQueueLength()).toBe(1);
    });
  });

  // 【補足】述語（predicate）に合うものを削除し、削除したものを戻り値で返すことを確認。
  describe('removeByFilter', () => {
    it('should remove and return commands matching predicate', () => {
      enqueue({ prompt: 'a', commandMode: 'prompt' });
      enqueuePendingNotification({
        prompt: 'b',
        commandMode: 'task-notification',
      });
      enqueue({ prompt: 'c', commandMode: 'prompt' });

      const removed = removeByFilter(
        (cmd) => cmd.commandMode === 'task-notification',
      );
      expect(removed).toHaveLength(1);
      expect(removed[0]?.prompt).toBe('b');
      expect(getCommandQueueLength()).toBe(2);
    });
  });

  describe('hasCommandsInQueue', () => {
    it('should return false for empty queue', () => {
      expect(hasCommandsInQueue()).toBe(false);
    });

    it('should return true when queue has items', () => {
      enqueue({ prompt: 'test', commandMode: 'prompt' });
      expect(hasCommandsInQueue()).toBe(true);
    });
  });

  // 【補足】全削除。空のキューに対しては購読者へ通知しない（無駄な再描画を起こさない）ことも確認。
  describe('clearCommandQueue', () => {
    it('should remove all commands', () => {
      enqueue({ prompt: 'a', commandMode: 'prompt' });
      enqueue({ prompt: 'b', commandMode: 'prompt' });
      clearCommandQueue();
      expect(getCommandQueueLength()).toBe(0);
    });

    it('should no-op on empty queue', () => {
      const listener = vi.fn();
      subscribeToCommandQueue(listener);
      clearCommandQueue();
      expect(listener).not.toHaveBeenCalled();
    });
  });

  // 【補足】getCommandQueue は可変のコピーを返すので、呼び出し側が変更しても本体に影響しないことを確認。
  describe('getCommandQueue', () => {
    it('should return mutable copy', () => {
      enqueue({ prompt: 'test', commandMode: 'prompt' });
      const copy = getCommandQueue();
      expect(copy).toHaveLength(1);
      copy.pop(); // mutate copy （コピーを変更）
      expect(getCommandQueueLength()).toBe(1); // original unchanged （元のキューは変わらない）
    });
  });

  // 【補足】recheckCommandQueue: 非同期処理の完了後に「残っているコマンドを拾い直して」と購読者へ合図する関数。
  // キューが空なら通知しないことも確認する。
  describe('recheckCommandQueue', () => {
    it('should notify subscribers if queue has items', () => {
      enqueue({ prompt: 'test', commandMode: 'prompt' });
      const listener = vi.fn();
      subscribeToCommandQueue(listener);
      recheckCommandQueue();
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('should not notify if queue is empty', () => {
      const listener = vi.fn();
      subscribeToCommandQueue(listener);
      recheckCommandQueue();
      expect(listener).not.toHaveBeenCalled();
    });
  });

  // 【補足】処理中バッチ（in-flight drain batch）: キューから取り出した後、実際にモデルへ送るまでの
  // 非同期の隙間にあるコマンド群。ここでもキャンセル要求を受け付けられるよう別途保持している。
  // 複数のコマンドが 1 つに結合（coalesce）された場合は、UUID を持つ最後のコマンドが「代表」になり、
  // 代表へのキャンセルだけがバッチ全体を破棄する（他メンバーへのキャンセルは何もせず消費される）。
  describe('in-flight drain batch', () => {
    // 【補足】clearInFlightDrainBatch は同一の配列を渡したときだけクリアする。中身が同じ別オブジェクトでは消えない。
    // 古い処理の finally ブロックが、新しく設定されたバッチを誤って消さないための仕組み。
    it('keeps dequeued commands observable until the matching batch clears', () => {
      const command = { prompt: 'test', commandMode: 'prompt' } as const;
      const batch = [command];

      setInFlightDrainBatch(batch);

      expect(
        someInFlightDrainCommand((candidate) => candidate === command),
      ).toBe(true);
      expect(getInFlightDrainBatch()).toEqual(batch);

      clearInFlightDrainBatch([{ ...command }]);
      expect(someInFlightDrainCommand(() => true)).toBe(true);

      clearInFlightDrainBatch(batch);
      expect(someInFlightDrainCommand(() => true)).toBe(false);
    });

    // 【補足】'member'（代表でない）だけキャンセル → バッチは破棄されず、マーカーも消費済み。
    // 'representative'（最後の UUID 持ち）をキャンセル → バッチ全体を破棄し、全マーカーを消費する。
    it('drops a coalesced batch only when its representative is cancelled', () => {
      const batch = [
        { prompt: 'anonymous first', commandMode: 'prompt' },
        { prompt: 'identified member', commandMode: 'prompt', uuid: 'member' },
        { prompt: 'anonymous middle', commandMode: 'prompt' },
        {
          prompt: 'identified representative',
          commandMode: 'prompt',
          uuid: 'representative',
        },
        { prompt: 'anonymous last', commandMode: 'prompt' },
      ] as const;

      markCancelPending('member');
      expect(consumeInFlightBatchCancellation(batch)).toBe(false);
      expect(consumeCancelPending('member')).toBe(false);

      markCancelPending('representative');
      markCancelPending('member');
      expect(consumeInFlightBatchCancellation(batch)).toBe(true);
      expect(consumeCancelPending('representative')).toBe(false);
      expect(consumeCancelPending('member')).toBe(false);
    });

    // 【補足】割り込み（interrupt、cancel_queued:true）では、条件に合うメンバーがいればバッチ全体を無条件で破棄する。
    // 破棄判定は 1 回だけ true になり、2 回目は false（マーカーは使い捨て）。
    it('drops the in-flight batch when an interrupt marks a UUID-bearing member', () => {
      const batch = [
        { prompt: 'anonymous first', commandMode: 'prompt' },
        {
          prompt: 'identified command',
          commandMode: 'prompt',
          uuid: 'identified',
        },
      ] as const;
      setInFlightDrainBatch(batch);

      expect(
        markInFlightDrainBatchCancelPending(
          (command) => command.uuid !== undefined,
        ),
      ).toEqual([batch[1]]);
      expect(consumeInFlightBatchCancellation(batch)).toBe(true);
      expect(consumeInFlightBatchCancellation(batch)).toBe(false);
    });

    // 【補足】公開 UUID を持たない（匿名の）コマンドだけのバッチでも、メインスレッド宛ての割り込みなら破棄できることを確認。
    it('drops an anonymous in-flight batch when an interrupt targets the main thread', () => {
      const batch = [
        { prompt: 'anonymous command', commandMode: 'prompt' },
      ] as const;
      setInFlightDrainBatch(batch);

      expect(
        markInFlightDrainBatchCancelPending(
          (command) => command.targetAgentId === undefined,
        ),
      ).toEqual(batch);
      expect(consumeInFlightBatchCancellation(batch)).toBe(true);
      expect(consumeInFlightBatchCancellation(batch)).toBe(false);
    });

    it('resets in-flight state with the rest of the queue', () => {
      setInFlightDrainBatch([{ prompt: 'test', commandMode: 'prompt' }]);

      _resetQueueForTest();

      expect(someInFlightDrainCommand(() => true)).toBe(false);
    });
  });

  // 【補足】ターン途中（モデル応答中）に割り込ませて消費してよいコマンドの判定。条件は:
  //   - 優先度が 'next' 以上（'later' は不可）、スラッシュコマンドでない、同じセッション宛て
  //   - メインならサブエージェント宛てでない／サブエージェントなら自分宛てのみ
  //   - commandMode が 'prompt' か 'task-notification'（'bash' は不可）
  // 前半は全部不適格なコマンドだけ入れて「0 件・キューは変化なし（非破壊）」を確認し、
  // 後半で skipSlashCommands: true の '/literal'（文字列として扱うのでスラッシュコマンドではない）を足すと 1 件になることを確認。
  // %j は it.each のパラメータを JSON 表記でテスト名に埋め込む書式。
  describe('mid-turn eligibility', () => {
    it.each([
      { isSubagent: false, sessionId: 'main' },
      { isSubagent: true, subagentAgentId: 'child', sessionId: 'main' },
    ])('shares non-consuming list and existence checks for %j', (scope) => {
      const targetAgentId = scope.subagentAgentId;
      enqueue({ prompt: 'ignored', commandMode: 'bash', targetAgentId });
      enqueue({ prompt: 'later', commandMode: 'prompt', priority: 'later', targetAgentId });
      enqueue({ prompt: 'other session', commandMode: 'prompt', sessionId: 'other', targetAgentId });
      enqueue({ prompt: 'other agent', commandMode: 'prompt', targetAgentId: 'other' });
      enqueue({ prompt: '/help', commandMode: 'prompt', targetAgentId });
      const before = getCommandQueue();
      expect(getMidTurnEligibleCommands(scope).filter(isMidTurnConsumableCommand)).toEqual([]);
      expect(hasMidTurnConsumableCommand(scope)).toBe(false);
      expect(getCommandQueue()).toEqual(before);

      enqueue({ prompt: '/literal', commandMode: 'prompt', skipSlashCommands: true, targetAgentId });
      const eligible = getMidTurnEligibleCommands(scope).filter(isMidTurnConsumableCommand);
      expect(eligible).toHaveLength(1);
      expect(hasMidTurnConsumableCommand(scope)).toBe(true);
      expect(getCommandQueue()).toHaveLength(before.length + 1);
    });
  });

  // 【補足】スラッシュコマンド判定。'/Users/me/project ...' のような絶対パスで始まる普通の文章は
  // コマンド扱いしないこと、配列（マルチパートのプロンプト）は対象外であることも確認する。
  describe('isSlashCommand', () => {
    it('should detect slash commands', () => {
      expect(isSlashCommand({ prompt: '/help', commandMode: 'prompt' })).toBe(
        true,
      );
      expect(
        isSlashCommand({ prompt: '  /compact  ', commandMode: 'prompt' }),
      ).toBe(true);
    });

    it('should return false for non-slash commands', () => {
      expect(isSlashCommand({ prompt: 'hello', commandMode: 'prompt' })).toBe(
        false,
      );
      expect(
        isSlashCommand({
          prompt: '/Users/me/project 这里面有啥',
          commandMode: 'prompt',
        }),
      ).toBe(false);
    });

    it('should return false when skipSlashCommands is true', () => {
      expect(
        isSlashCommand({
          prompt: '/help',
          commandMode: 'prompt',
          skipSlashCommands: true,
        }),
      ).toBe(false);
    });

    it('should return false for non-string prompts', () => {
      expect(
        isSlashCommand({
          prompt: [{ type: 'text', text: '/help' }],
          commandMode: 'prompt',
        }),
      ).toBe(false);
    });
  });

  // 【補足】購読（subscribe）: 変更時に listener が呼ばれ、戻り値の関数で購読解除できることを確認。
  describe('subscribe', () => {
    it('should notify listeners on enqueue', () => {
      const listener = vi.fn();
      const unsub = subscribeToCommandQueue(listener);

      enqueuePendingNotification({
        prompt: 'test',
        commandMode: 'task-notification',
      });
      expect(listener).toHaveBeenCalledTimes(1);

      unsub();
      enqueuePendingNotification({
        prompt: 'test2',
        commandMode: 'task-notification',
      });
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('should notify listeners on dequeue', () => {
      enqueuePendingNotification({
        prompt: 'test',
        commandMode: 'task-notification',
      });

      const listener = vi.fn();
      const unsub = subscribeToCommandQueue(listener);

      dequeue();
      expect(listener).toHaveBeenCalledTimes(1);

      unsub();
    });
  });

  // 【補足】スナップショットは変更のたびに新しい凍結（Object.freeze）配列になる。
  // React の useSyncExternalStore は参照が変わったかで再描画を判断するため、この性質が必要。
  describe('snapshot', () => {
    it('should return frozen array that changes reference on mutation', () => {
      const snap1 = getCommandQueueSnapshot();
      expect(snap1).toHaveLength(0);

      enqueuePendingNotification({
        prompt: 'a',
        commandMode: 'task-notification',
      });
      const snap2 = getCommandQueueSnapshot();
      expect(snap2).toHaveLength(1);
      expect(snap1).not.toBe(snap2);
      expect(Object.isFrozen(snap2)).toBe(true);
    });
  });

  // 【補足】キャンセル保留マーカーはちょうど 1 回だけ消費できること、テスト用リセットで消えることを確認。
  describe('pending cancellation', () => {
    it('should consume a cancellation marker exactly once', () => {
      markCancelPending('message-uuid');

      expect(consumeCancelPending('message-uuid')).toBe(true);
      expect(consumeCancelPending('message-uuid')).toBe(false);
    });

    it('should clear cancellation markers when resetting test state', () => {
      markCancelPending('message-uuid');

      _resetQueueForTest();

      expect(consumeCancelPending('message-uuid')).toBe(false);
    });
  });
});
