/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { processQueueIfReady } from './queueProcessor.js';
import { QueryGuard } from './QueryGuard.js';
import {
  enqueue,
  enqueuePendingNotification,
  getCommandQueueLength,
  someInFlightDrainCommand,
  _resetQueueForTest,
} from './messageQueueManager.js';
import {
  getAgentContext,
  runWithAgentContext,
} from '../utils/agentContext.js';

// 【補足】このファイルの役割: queueProcessor.ts の processQueueIfReady() の単体テスト。
// この関数は「ユーザーが AI の応答中に入力したプロンプト」や「バックグラウンドタスクの完了通知」
// などを貯めたコマンドキュー（messageQueueManager.ts）から、次に実行する一まとまりを取り出して
// executeInput に渡すディスパッチャー。CLI 側では packages/harness/cli/src/ui/hooks/useQueueProcessor.ts
// や AppContainer.tsx から呼ばれる。
// 検証する主な規則:
// 1. 同じ commandMode の通常コマンドはまとめて（バッチで）1 回の executeInput に渡す。
// 2. スラッシュコマンド（/help 等）と bash モードのコマンドは 1 件ずつ処理する。
// 3. 異なる commandMode を同じバッチに混ぜない。
// 4. サブエージェント宛て（targetAgentId 付き）はメインスレッドでは処理しない。
// 5. QueryGuard（同時に 1 つのクエリだけ走らせるための排他制御）を正しく予約・解放する。
describe('queueProcessor', () => {
  // 【補足】executeInput は実際にモデルへ送る処理の代わりのモック（vi.fn）。
  // 何件のコマンドがどの順で渡されたかを mock.calls で確認する。
  // ReturnType<typeof vi.fn> は「vi.fn() の戻り値の型」を取り出す TypeScript の型演算。
  let executeInput: ReturnType<typeof vi.fn>;
  let queryGuard: QueryGuard;

  // 【補足】毎回同じ引数で processQueueIfReady を呼ぶための短縮ヘルパー。
  const processQueue = () =>
    processQueueIfReady({ executeInput, queryGuard });

  beforeEach(() => {
    // 【補足】キューはモジュール内のグローバル状態なので、テスト間で残らないよう毎回空にする。
    _resetQueueForTest();
    executeInput = vi.fn().mockResolvedValue(undefined);
    queryGuard = new QueryGuard();
  });

  // 【補足】キューが空なら何も実行せず processed: false を返す（呼び出し側はこれでループを止める）。
  it('returns processed: false on empty queue', () => {
    const result = processQueue();
    expect(result.processed).toBe(false);
    expect(executeInput).not.toHaveBeenCalled();
  });

  // 【補足】1 件の prompt は 1 要素の配列として executeInput に渡され、キューから取り除かれる。
  it('processes a single prompt command', () => {
    enqueue({ prompt: 'hello', commandMode: 'prompt' });

    const result = processQueue();
    expect(result.processed).toBe(true);
    expect(executeInput).toHaveBeenCalledTimes(1);
    expect(executeInput.mock.calls[0][0]).toHaveLength(1);
    expect(executeInput.mock.calls[0][0][0].prompt).toBe('hello');
    expect(getCommandQueueLength()).toBe(0);
  });

  // 【補足】同じ commandMode（task-notification）の 2 件は 1 回の executeInput にまとめて渡される。
  // 複数のタスク完了通知を 1 ターンで AI に伝え、無駄な往復を減らすため。
  it('batches multiple commands with same commandMode', () => {
    enqueuePendingNotification({
      prompt: '<notif-1>',
      commandMode: 'task-notification',
    });
    enqueuePendingNotification({
      prompt: '<notif-2>',
      commandMode: 'task-notification',
    });

    const result = processQueue();
    expect(result.processed).toBe(true);
    expect(executeInput).toHaveBeenCalledTimes(1);
    const commands = executeInput.mock.calls[0][0];
    expect(commands).toHaveLength(2);
    expect(commands[0].prompt).toBe('<notif-1>');
    expect(commands[1].prompt).toBe('<notif-2>');
  });

  // 【補足】prompt と task-notification は下流での扱いが異なるため同じバッチに混ぜない。
  it('does not mix different commandModes in one batch', () => {
    enqueue({ prompt: 'user input', commandMode: 'prompt', priority: 'next' });
    enqueuePendingNotification({
      prompt: '<notif>',
      commandMode: 'task-notification',
    });

    const result = processQueue();
    expect(result.processed).toBe(true);
    // Only the highest priority (prompt with 'next') should be processed
    // 最優先の項目（priority 'next' の prompt）だけが処理されるはず
    expect(executeInput.mock.calls[0][0]).toHaveLength(1);
    expect(executeInput.mock.calls[0][0][0].commandMode).toBe('prompt');
    // task-notification should remain
    // task-notification はキューに残っているはず
    expect(getCommandQueueLength()).toBe(1);
  });

  // 【補足】スラッシュコマンドはそれぞれ独立したコマンド処理経路を通る必要があるため、
  // 連続していても 1 件ずつ処理する。
  it('processes slash commands individually', () => {
    enqueue({ prompt: '/help', commandMode: 'prompt' });
    enqueue({ prompt: '/clear', commandMode: 'prompt' });

    const result = processQueue();
    expect(result.processed).toBe(true);
    // Only one slash command processed
    // スラッシュコマンドは 1 件だけ処理される
    expect(executeInput).toHaveBeenCalledTimes(1);
    expect(executeInput.mock.calls[0][0]).toHaveLength(1);
    expect(executeInput.mock.calls[0][0][0].prompt).toBe('/help');
    // Second slash command remains
    // 2 件目のスラッシュコマンドはキューに残る
    expect(getCommandQueueLength()).toBe(1);
  });

  // 【補足】'/' で始まっても絶対パス（/Users/...）はスラッシュコマンドではなく通常のプロンプトとして
  // 扱い、隣接する通常プロンプトとまとめること。誤判定すると、パスを含む質問（「この中に何がある？」）が
  // コマンドとして単独処理されてしまう。
  it('batches an absolute-path prompt with adjacent regular prompts', () => {
    enqueue({
      prompt: '/Users/me/project 这里面有啥',
      commandMode: 'prompt',
    });
    enqueue({ prompt: '再看看测试', commandMode: 'prompt' });

    const result = processQueue();

    expect(result.processed).toBe(true);
    expect(executeInput).toHaveBeenCalledTimes(1);
    expect(executeInput.mock.calls[0][0]).toHaveLength(2);
    expect(getCommandQueueLength()).toBe(0);
  });

  // 【補足】bash モード（シェルコマンド直接実行）のコマンドも 1 件ずつ実行する。
  it('processes bash commands individually', () => {
    enqueue({ prompt: 'ls -la', commandMode: 'bash' });
    enqueue({ prompt: 'pwd', commandMode: 'bash' });

    const result = processQueue();
    expect(result.processed).toBe(true);
    expect(executeInput).toHaveBeenCalledTimes(1);
    expect(executeInput.mock.calls[0][0]).toHaveLength(1);
    expect(executeInput.mock.calls[0][0][0].prompt).toBe('ls -la');
    expect(getCommandQueueLength()).toBe(1);
  });

  // 【補足】targetAgentId 付きの通知はサブエージェントが自分で受け取るもの。メインスレッドの
  // キュー処理では取り出さず processed: false を返す。
  it('skips sub-agent commands', () => {
    enqueuePendingNotification({
      prompt: '<agent-notif>',
      commandMode: 'task-notification',
      targetAgentId: 'sub-1',
    });

    const result = processQueue();
    expect(result.processed).toBe(false);
    expect(executeInput).not.toHaveBeenCalled();
    // Sub-agent command stays in queue
    // サブエージェント宛てのコマンドはキューに残ったまま
    expect(getCommandQueueLength()).toBe(1);
  });

  // 【補足】サブエージェント宛てとメイン宛てが混在する場合、メイン宛てだけを取り出す。
  it('processes main-thread commands while skipping sub-agent ones', () => {
    enqueuePendingNotification({
      prompt: '<agent-notif>',
      commandMode: 'task-notification',
      targetAgentId: 'sub-1',
    });
    enqueuePendingNotification({
      prompt: '<main-notif>',
      commandMode: 'task-notification',
    });

    const result = processQueue();
    expect(result.processed).toBe(true);
    expect(executeInput.mock.calls[0][0]).toHaveLength(1);
    expect(executeInput.mock.calls[0][0][0].prompt).toBe('<main-notif>');
    // Sub-agent command remains
    // サブエージェント宛てのコマンドは残る
    expect(getCommandQueueLength()).toBe(1);
  });

  // 【補足】processQueueIfReady は同期的に QueryGuard を予約（reserve）し、executeInput の
  // Promise が完了（settle）するまで「処理中のバッチ（in-flight）」として保持すること。
  // 1. 呼び出し直後: guard は有効、in-flight コマンドあり。
  // 2. executeInput を resolve させると: guard が解放され、in-flight も空になる。
  // 同期的に予約しないと、await の隙間に別のディスパッチが割り込んで二重実行する恐れがある。
  // vi.waitFor は条件が満たされるまで非同期に再試行する Vitest のユーティリティ。
  it('reserves synchronously and retains the dispatched batch until settle', async () => {
    let resolveExecution: (() => void) | undefined;
    executeInput.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveExecution = resolve;
        }),
    );
    enqueuePendingNotification({
      prompt: '<notif>',
      commandMode: 'task-notification',
    });

    const result = processQueue();

    expect(result.processed).toBe(true);
    expect(queryGuard.isActive).toBe(true);
    expect(someInFlightDrainCommand(() => true)).toBe(true);

    resolveExecution?.();
    await vi.waitFor(() => {
      expect(queryGuard.isActive).toBe(false);
      expect(someInFlightDrainCommand(() => true)).toBe(false);
    });
  });

  // 【補足】別の処理が既に guard を予約している間は、キューから取り出さない（コマンドを失わない）。
  it('does not dequeue when another dispatch owns the guard', () => {
    enqueue({ prompt: 'hello', commandMode: 'prompt' });
    expect(queryGuard.reserve()).toBe(true);

    const result = processQueue();

    expect(result.processed).toBe(false);
    expect(executeInput).not.toHaveBeenCalled();
    expect(getCommandQueueLength()).toBe(1);
  });

  // 【補足】executeInput の中で実際のクエリが開始（tryStart）された場合、その guard の解放は
  // クエリ側の責務。キュー処理側がバッチ完了時に勝手に解放してはいけない
  // （解放すると実行中のクエリと次のディスパッチが重なる）。最後に forceEnd で後片付けする。
  it('leaves a running query to release the guard', async () => {
    executeInput.mockImplementation(async () => {
      expect(queryGuard.tryStart()).not.toBeNull();
    });
    enqueue({ prompt: 'hello', commandMode: 'prompt' });

    const result = processQueue();
    await vi.waitFor(() =>
      expect(someInFlightDrainCommand(() => true)).toBe(false),
    );

    expect(result.processed).toBe(true);
    expect(queryGuard.isActive).toBe(true);
    queryGuard.forceEnd();
    expect(queryGuard.isActive).toBe(false);
  });

  // 【補足】チームメイトのエージェント（worker-1）の実行コンテキスト内で enqueue と処理が
  // 行われても、メインループ側の executeInput はそのエージェントコンテキストを引き継がないこと。
  // AsyncLocalStorage 系の仕組みは非同期処理に自動で伝播するため、引き継ぐとメインの処理が
  // 「worker-1 として」実行されてしまう。await の前後の両方で undefined であることを確認する。
  it('dispatches the main loop without inheriting teammate agent context', async () => {
    const observed: Array<ReturnType<typeof getAgentContext>> = [];
    executeInput.mockImplementation(async () => {
      observed.push(getAgentContext());
      await Promise.resolve();
      observed.push(getAgentContext());
    });

    runWithAgentContext(
      {
        agentId: 'agent-worker-1',
        agentType: 'engineer',
        agentName: 'worker-1',
        teamName: 'team-1',
      },
      () => {
        enqueue({
          prompt:
            '<teammate-message from="worker-1">done</teammate-message>',
          commandMode: 'prompt',
          priority: 'next',
          isMeta: true,
        });
        expect(processQueue().processed).toBe(true);
      },
    );

    await vi.waitFor(() => expect(observed).toHaveLength(2));
    expect(observed).toEqual([undefined, undefined]);
  });
});
