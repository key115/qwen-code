/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { AcpChannel } from './channel.js';
import { raceChannelUnavailable } from './channel-transport.js';
import {
  collectedAfterGc,
  makeBridge,
  makeChannel,
  nativeRaceRetainsValues,
  WS_A,
} from './internal/testUtils.js';
import { BridgeChannelClosedError, BridgeTimeoutError } from './status.js';

// 【補足】このファイルの役割: channel-transport.ts の単体テスト。
// - raceChannelUnavailable(): 各操作を「チャネルの終了（exited）/通信路失敗（transportFailed）」と競争させ、
//   チャネルが先に使えなくなれば BridgeChannelClosedError で打ち切るヘルパー。長寿命 Promise に反応を
//   溜め込まない（メモリリークしない）こと、エラーに操作ごとの文脈（context）が付くことを検証する。
// - terminateChannel()（ブリッジの shutdown 経由）: kill() がタイムアウトしたら killSync() で強制終了すること、
//   両方失敗したら AggregateError に両方のエラーを保持すること、shutdown の結果が記憶されることを検証する。
// - 通信路失敗（transportFailed の reject）が、プロセス終了前でも進行中のプロンプトを
//   BridgeChannelClosedError で失敗させることを検証する。

// Runs a few operations in a frame of its own, so nothing but the returned
// WeakRef points at the first result once it returns. The first operation is
// the one that builds the channel's memoised signal.
//
// 日本語
// いくつかの操作を独立した関数フレーム内で実行する。こうすると関数から戻った時点で、
// 1 つ目の結果を指しているのは返される WeakRef だけになる。1 つ目の操作は、
// チャネルのメモ化された（memoised）シグナルを構築する操作でもある。
// 【補足】`first ??= ...` は first が未設定のときだけ代入する（1 回目の結果だけを WeakRef で保持）。
async function finishOperations(channel: AcpChannel): Promise<WeakRef<object>> {
  let first: WeakRef<object> | undefined;
  for (let call = 0; call < 3; call++) {
    const result = { call };
    expect(
      await raceChannelUnavailable(
        channel,
        Promise.resolve(result),
        'during test',
      ),
    ).toBe(result);
    first ??= new WeakRef(result);
  }
  return first!;
}

describe('channel transport', () => {
  // 【補足】何回 raceChannelUnavailable を呼んでも、長寿命の channel.exited に付く反応（.then）は
  // 1 つだけであることを確認する。exited.then を包んで呼び出し回数を数えている。
  // 操作ごとに .then を付けると、チャネル終了まで反応が溜まり続けてメモリリークになるため
  // （channel-transport.ts の WeakMap によるシグナルのメモ化が守られているかの検証）。
  it('races every operation against a single reaction on channel.exited', async () => {
    const handle = makeChannel();
    const exited: AcpChannel['exited'] = new Promise(() => {});
    const then = exited.then.bind(exited);
    let reactions = 0;
    exited.then = ((...args: Parameters<typeof then>) => {
      reactions += 1;
      return then(...args);
    }) as typeof exited.then;
    const channel: AcpChannel = { ...handle.channel, exited };
    try {
      for (const value of [1, 2, 3]) {
        await expect(
          raceChannelUnavailable(
            channel,
            Promise.resolve(value),
            'during test',
          ),
        ).resolves.toBe(value);
      }
      expect(reactions).toBe(1);
    } finally {
      await handle.channel.kill();
    }
  });

  // 【補足】チャネルが開いたままでも、決着済みの操作の結果オブジェクトが GC で回収可能であることを確認する
  // （collectedAfterGc で強制 GC して WeakRef が空になるかを見る）。
  // ネイティブの Promise.race が決着済みの値を保持しない実行環境（Node 26 等）では検証する意味が無いので、
  // テストコンテキストの skip() で動的にスキップする。
  it('leaves each settled operation collectable while the channel stays open', async ({
    skip,
  }) => {
    skip(
      !(await nativeRaceRetainsValues()),
      'native Promise.race does not retain finished values on this runtime',
    );
    const handle = makeChannel();
    try {
      const finished = await finishOperations(handle.channel);
      expect(await collectedAfterGc(finished)).toBe(true);
    } finally {
      await handle.channel.kill();
    }
  });

  // 【補足】クラッシュ済みのチャネルに対する複数の操作が、それぞれ自分の文脈（context）を持った
  // BridgeChannelClosedError で失敗することを確認する。シグナルを共有していても、エラーメッセージが
  // 最初の操作の文脈で上書き・共有されないこと（ログからどの操作が失敗したか分かること）の検証。
  it('labels each closed-channel rejection with its own operation', async () => {
    const handle = makeChannel();
    handle.crash();
    const pending = () => new Promise<never>(() => {});
    try {
      const load = raceChannelUnavailable(
        handle.channel,
        pending(),
        'during session/load',
      );
      const cleanup = raceChannelUnavailable(
        handle.channel,
        pending(),
        'during branchSession cleanup',
      );
      await expect(load).rejects.toBeInstanceOf(BridgeChannelClosedError);
      await expect(load).rejects.toMatchObject({
        context: 'during session/load',
      });
      await expect(cleanup).rejects.toMatchObject({
        context: 'during branchSession cleanup',
      });
    } finally {
      await handle.channel.kill();
    }
  });

  // 【補足】shutdown 時に kill() が終わらない（ハングする）場合、設定された期限（initializeTimeoutMs=40ms）で
  // killSync() による強制終了に切り替わることを確認する。
  // - 39ms 時点では killSync はまだ呼ばれず、40ms で呼ばれる。
  // - shutdown は BridgeTimeoutError（label: 'bridge shutdown teardown'）で失敗し、その結果は記憶される
  //   （後から kill が完了しても、以後の shutdown() は同じ Promise・同じエラーを返す）。
  // - 最後にタイマーが残っていない（vi.getTimerCount() === 0）＝後始末漏れが無い。
  it('forces a hanging teardown at the configured deadline and retains its failure', async () => {
    vi.useFakeTimers();
    const handle = makeChannel();
    const cleanup = handle.channel.kill;
    let release!: () => void;
    const killing = new Promise<void>((resolve) => {
      release = resolve;
    });
    const kill = vi.fn(() => killing);
    const killSync = vi.fn();
    handle.channel = { ...handle.channel, kill, killSync };
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      initializeTimeoutMs: 40,
    });

    try {
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const shutdown = bridge.shutdown();
      const result = shutdown.catch((error: unknown) => error);
      expect(kill).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(39);
      expect(killSync).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      const error = await result;
      expect(error).toBeInstanceOf(BridgeTimeoutError);
      expect(error).toMatchObject({
        label: 'bridge shutdown teardown',
        timeoutMs: 40,
      });
      expect(killSync).toHaveBeenCalledOnce();
      expect(bridge.shutdown()).toBe(shutdown);
      release();
      await expect(bridge.shutdown()).rejects.toBe(error);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      release();
      await cleanup();
      vi.useRealTimers();
    }
  });

  // 【補足】穏やかな終了（kill）と強制終了（killSync）の両方が失敗した場合、どちらのエラーも失われず
  // AggregateError（複数のエラーをまとめる標準エラー型）の errors に順番どおり保持されることを確認する。
  // kill の失敗は「Promise の reject」と「同期 throw」の 2 通りで検証する（it.each でパラメータ化）。
  it.each(['reject', 'throw'])(
    'preserves both failures when kill and killSync fail (%s)',
    async (failureMode) => {
      const handle = makeChannel();
      const cleanup = handle.channel.kill;
      const failure = new Error('graceful teardown failed');
      const forceFailure = new Error('forced teardown failed');
      const kill = vi.fn(() => {
        if (failureMode === 'throw') throw failure;
        return Promise.reject(failure);
      });
      const killSync = vi.fn(() => {
        throw forceFailure;
      });
      handle.channel = { ...handle.channel, kill, killSync };
      const bridge = makeBridge({ channelFactory: async () => handle.channel });

      try {
        await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        const error = await bridge
          .shutdown()
          .catch((reason: unknown) => reason);
        expect(kill).toHaveBeenCalledOnce();
        expect(killSync).toHaveBeenCalledOnce();
        expect(error).toBeInstanceOf(AggregateError);
        expect(error).toMatchObject({
          message: 'ACP channel teardown failed (bridge shutdown)',
          errors: [failure, forceFailure],
        });
        await expect(bridge.shutdown()).rejects.toBe(error);
      } finally {
        await cleanup();
      }
    },
  );

  // 【補足】プロンプト処理中に通信路（transportFailed）が生のエラーで reject された場合、子プロセスが
  // まだ終了していなくても、進行中のプロンプトが BridgeChannelClosedError（context に
  // 「mid-request (session ...)」）で失敗することを確認する。この時点でブリッジは kill しておらず、
  // exited もまだ解決していない。プロセス終了を待たずに呼び出し元へ早く失敗を返すための挙動。
  it('maps rejected transport failure to channel-closed before process exit', async () => {
    let rejectTransport!: (error: Error) => void;
    const transportFailed = new Promise<unknown>((_resolve, reject) => {
      rejectTransport = reject;
    });
    let startPrompt!: () => void;
    const promptStarted = new Promise<void>((resolve) => {
      startPrompt = resolve;
    });
    let finishPrompt!: (result: { stopReason: 'end_turn' }) => void;
    const promptResult = new Promise<{ stopReason: 'end_turn' }>((resolve) => {
      finishPrompt = resolve;
    });
    const handle = makeChannel({
      promptImpl: () => {
        startPrompt();
        return promptResult;
      },
    });
    handle.channel = { ...handle.channel, transportFailed };
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    const exited = vi.fn();
    void handle.channel.exited.then(exited);

    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const result = bridge
        .sendPrompt(session.sessionId, {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'wait for transport failure' }],
        })
        .catch((error: unknown) => error);
      await promptStarted;
      rejectTransport(new Error('raw transport failure'));

      const error = await result;
      expect(error).toBeInstanceOf(BridgeChannelClosedError);
      expect(error).toMatchObject({
        context: `mid-request (session ${session.sessionId})`,
      });
      expect(exited).not.toHaveBeenCalled();
      expect(handle.killed).toBe(false);
    } finally {
      finishPrompt({ stopReason: 'end_turn' });
      await bridge.shutdown();
    }
  });
});
