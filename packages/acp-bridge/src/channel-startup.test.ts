/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';
import { makeBridge, makeChannel } from './internal/testUtils.js';
import type { AcpChannel } from './channel.js';
import { BridgeTimeoutError } from './status.js';

// 【補足】このファイルの役割: channel-startup.ts（ACP 子プロセスを起動し initialize ハンドシェイクを
// 経て「接続可能なチャネル」として公開するまでの処理）の境界条件を、ブリッジの preheat()
// （事前起動）経由で検証する。観点は「起動全体のタイムアウト予算の配分」「構築直後に強制停止された
// チャネルの確実な登録と kill」「シャットダウン中に完了したファクトリー結果を公開しないこと」。
// runtimeEpochSource.allocate はチャネル公開時に世代番号（ランタイムエポック）を採番する関数で、
// これが呼ばれない＝チャネルが公開されなかった、という判定に使っている。

describe('channel startup', () => {
  // 【補足】initialize のタイムアウトは「起動全体の予算（initializeTimeoutMs=50ms）から、チャネル
  // ファクトリー（子プロセス起動）で消費した時間を差し引いた残り」になることを確認する。
  // 1. ファクトリーが 30ms 後に完了 → initialize 開始（残り 20ms）。
  // 2. さらに 19ms 経過時点ではまだ中断も kill もされていない。
  // 3. 1ms 進めて合計 50ms に達すると BridgeTimeoutError（label: 'initialize', timeoutMs: 20）で失敗し、
  //    ファクトリーに渡された起動用 AbortSignal もそのエラーを理由に中断され、子プロセスは kill される。
  // `.catch((error) => error)` は reject をエラー値への resolve に変え、後で await して検査するための書き方。
  it('uses the remaining factory budget for initialize', async () => {
    vi.useFakeTimers();
    let finishInitialize!: () => void;
    const initializing = new Promise<void>((resolve) => {
      finishInitialize = resolve;
    });
    const handle = makeChannel({
      initializeImpl: async () => {
        await initializing;
        return { protocolVersion: PROTOCOL_VERSION };
      },
    });
    let releaseFactory!: (channel: AcpChannel) => void;
    const factoryResult = new Promise<AcpChannel>((resolve) => {
      releaseFactory = resolve;
    });
    let signal: AbortSignal | undefined;
    const bridge = makeBridge({
      initializeTimeoutMs: 50,
      channelFactory: (_workspace, _env, startupSignal) => {
        signal = startupSignal;
        return factoryResult;
      },
    });

    try {
      const preheat = bridge.preheat().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(30);
      releaseFactory(handle.channel);
      await vi.advanceTimersByTimeAsync(0);
      expect(handle.agent.initializeCalls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(19);
      expect(signal?.aborted).toBe(false);
      expect(handle.killed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      const error = await preheat;
      expect(error).toBeInstanceOf(BridgeTimeoutError);
      expect(error).toMatchObject({ label: 'initialize', timeoutMs: 20 });
      expect(signal?.reason).toBe(error);
      expect(handle.killed).toBe(true);
      expect(bridge.isChannelLive()).toBe(false);
    } finally {
      releaseFactory(handle.channel);
      finishInitialize();
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  // 【補足】チャネルが構築された直後、次のマイクロタスクで強制停止（killAllSync）が走っても、
  // そのチャネルが既に全チャネル集合に登録済みで、確実に killSync されることを確認する。
  // 手法: stream のゲッターを差し替え、ブリッジが stream を読んだ瞬間に queueMicrotask で
  // killAllSync() を予約する。登録より前に強制停止が割り込むと、子プロセスが誰にも kill されず
  // 孤児（orphan）として残ってしまうため。結果として preheat は失敗し、チャネルは公開されない
  // （allocate 未呼び出し、isChannelLive() が false）。
  it('registers a constructed channel before the next microtask can force shutdown', async () => {
    const handle = makeChannel();
    const stream = handle.channel.stream;
    const killSync = vi.fn(handle.channel.killSync);
    let forced!: () => void;
    const forceShutdown = new Promise<void>((resolve) => {
      forced = resolve;
    });
    handle.channel = {
      ...handle.channel,
      get stream() {
        queueMicrotask(() => {
          bridge.killAllSync();
          forced();
        });
        return stream;
      },
      killSync,
    };
    const allocate = vi.fn(() => 1);
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      runtimeEpochSource: { current: () => 0, allocate },
    });

    try {
      const result = bridge.preheat().catch((error: unknown) => error);
      await forceShutdown;
      expect(killSync).toHaveBeenCalledOnce();
      expect(await result).toBeInstanceOf(Error);
      expect(allocate).not.toHaveBeenCalled();
      expect(bridge.isChannelLive()).toBe(false);
    } finally {
      await bridge.shutdown();
    }
  });

  // 【補足】チャネルファクトリーが未完了のうちに shutdown() が呼ばれた場合、shutdown はファクトリーの
  // 完了を待ち（setImmediate で 1 ターン進めても完了しない）、完了後に得られたチャネルを公開せずに
  // kill することを確認する。preheat は「AcpSessionBridge is shutting down」で失敗し、起動用
  // AbortSignal は中断済み、initialize は 1 回送られるが newSession は送られず、エポックも採番されない。
  // シャットダウン後に子プロセスが残ったり、新しいチャネルが公開されたりするのを防ぐ。
  it('waits for a pending factory during shutdown and refuses publication', async () => {
    const handle = makeChannel();
    let releaseFactory!: (channel: AcpChannel) => void;
    const factoryResult = new Promise<AcpChannel>((resolve) => {
      releaseFactory = resolve;
    });
    let signal: AbortSignal | undefined;
    const allocate = vi.fn(() => 1);
    const bridge = makeBridge({
      channelFactory: (_workspace, _env, startupSignal) => {
        signal = startupSignal;
        return factoryResult;
      },
      runtimeEpochSource: { current: () => 0, allocate },
    });

    try {
      const preheat = bridge.preheat().catch((error: unknown) => error);
      const stopped = vi.fn();
      const shutdown = bridge.shutdown().then(stopped);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(stopped).not.toHaveBeenCalled();
      releaseFactory(handle.channel);

      const error = await preheat;
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({
        message: 'AcpSessionBridge is shutting down',
      });
      await shutdown;
      expect(signal?.aborted).toBe(true);
      expect(handle.killed).toBe(true);
      expect(handle.agent.initializeCalls).toHaveLength(1);
      expect(handle.agent.newSessionCalls).toHaveLength(0);
      expect(allocate).not.toHaveBeenCalled();
      expect(bridge.isChannelLive()).toBe(false);
    } finally {
      releaseFactory(handle.channel);
      await bridge.shutdown();
    }
  });
});
