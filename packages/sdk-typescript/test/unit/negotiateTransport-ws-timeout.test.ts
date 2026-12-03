/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { AcpWsTransport } from '../../src/daemon/AcpWsTransport.js';
import { negotiateTransport } from '../../src/daemon/negotiateTransport.js';

// 【補足】このファイルの役割: src/daemon/negotiateTransport.ts のトランスポート交渉で、
// WebSocket（acp-ws）の疎通確認（probe）に設けた締め切りタイマー（probeTimeoutMs）が
// 成功・失敗・タイムアウトのどの場合でも確実に後始末されることを検証する。
// タイマーが残るとプロセスが終了できない／後から不要な処理が走るため、vi.getTimerCount() が 0 であることを確かめる。
// 交渉の流れ: capabilities で 'acp-ws' があれば WebSocket を試し、だめなら HTTP（acp-http）に代替（fallback）する。
// AcpWsTransport.prototype.fetch を vi.spyOn で差し替え、実際の WebSocket 接続は行わない。

// 【補足】各テスト後にスパイ（spyOn の差し替え）を元に戻し、フェイクタイマーを実時間に戻す。
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

// 【補足】デーモンの capabilities 応答を模した fetch。WebSocket と HTTP の両方に対応していると返す。
const capabilitiesFetch: typeof fetch = async () =>
  new Response(JSON.stringify({ transports: ['acp-ws', 'acp-http'] }));

describe('WebSocket negotiation deadline cleanup', () => {
  // 【補足】probe 成功時は acp-ws が選ばれ、締め切りタイマーが解除されている（残数 0）こと。
  it('clears the actual deadline when the WebSocket probe succeeds', async () => {
    vi.useFakeTimers();
    vi.spyOn(AcpWsTransport.prototype, 'fetch').mockResolvedValue(
      new Response('{}'),
    );

    const transport = await negotiateTransport('http://daemon', undefined, {
      probeTimeoutMs: 100,
      fetchFn: capabilitiesFetch,
    });

    expect(transport.type).toBe('acp-ws');
    expect(vi.getTimerCount()).toBe(0);
    transport.dispose();
  });

  // 【補足】probe が失敗（reject）したら HTTP に代替し、失敗した WebSocket トランスポートを
  // dispose（接続などの資源解放）し、締め切りタイマーも解除されることを確認する。
  it('clears the deadline and disposes a rejected WebSocket probe', async () => {
    vi.useFakeTimers();
    vi.spyOn(AcpWsTransport.prototype, 'fetch').mockRejectedValue(
      new Error('WebSocket rejected'),
    );
    const dispose = vi.spyOn(AcpWsTransport.prototype, 'dispose');

    const transport = await negotiateTransport('http://daemon', undefined, {
      probeTimeoutMs: 100,
      fetchFn: capabilitiesFetch,
    });

    expect(transport.type).toBe('acp-http');
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    transport.dispose();
  });

  // 【補足】probe が応答しないまま締め切りに達した場合の検証。手順:
  // 1. fetch のモックは呼ばれたら started を解決し、自身は finishFetch が呼ばれるまで終わらない Promise を返す。
  // 2. フェイクタイマーを 99ms 進めてもまだ交渉は終わらない（settled=false）。
  // 3. さらに 1ms（合計 100ms = probeTimeoutMs）進めると締め切りが発火し、HTTP に代替して決着する。
  // 4. WebSocket 側は dispose され、タイマーも残らない。
  // finally では保留中の fetch を解決して後片付けする。`let x!: T` の `!` は
  // 「後で必ず代入される」と TypeScript に伝える確定代入アサーション。
  it('still falls back and disposes a WebSocket probe at its deadline', async () => {
    vi.useFakeTimers();
    let signalStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    let finishFetch!: (response: Response) => void;
    vi.spyOn(AcpWsTransport.prototype, 'fetch').mockImplementation(() => {
      signalStarted();
      return new Promise<Response>((resolve) => {
        finishFetch = resolve;
      });
    });
    const dispose = vi.spyOn(AcpWsTransport.prototype, 'dispose');
    let settled = false;
    const pending = negotiateTransport('http://daemon', undefined, {
      probeTimeoutMs: 100,
      fetchFn: capabilitiesFetch,
    }).then((transport) => {
      settled = true;
      return transport;
    });

    try {
      await started;
      await vi.advanceTimersByTimeAsync(99);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const transport = await pending;
      expect(transport.type).toBe('acp-http');
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      transport.dispose();
    } finally {
      finishFetch(new Response('{}'));
      (await pending).dispose();
    }
  });
});
