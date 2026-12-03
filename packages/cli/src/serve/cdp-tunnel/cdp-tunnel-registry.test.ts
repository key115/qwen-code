/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CdpTunnelRegistry（ブラウザ拡張機能の `/acp` 逆方向接続と
// `/cdp` エンドポイントを結び付ける、プロセス内に 1 つのレジストリ）の単体テスト。
// 保持するブリッジは最大 1 つ（後勝ち）なので、登録・置き換え・解除の順序が入れ替わっても
// 「今アクティブなブリッジ」が正しく保たれ、置き換えられた古い側には onExtensionGone で
// 通知される（→ 古い `/cdp` クライアントが閉じられる）ことを検証する。
import { describe, it, expect, vi } from 'vitest';
import {
  CdpTunnelRegistry,
  type CdpBridgeEndpoint,
} from './cdp-tunnel-registry.js';

// 【補足】テスト用のブリッジ端点。send / routeInbound は vi.fn() のモックで、呼び出しを記録する。
function endpoint(id: string): CdpBridgeEndpoint {
  return {
    connectionId: id,
    send: vi.fn(),
    routeInbound: vi.fn(() => true),
  };
}

describe('CdpTunnelRegistry (Plan C #5626)', () => {
  // 【補足】登録前は「アクティブなし」、登録後はその端点が取得できることを確認。
  it('register exposes the active bridge; getActive/hasActive reflect it', () => {
    const reg = new CdpTunnelRegistry();
    expect(reg.hasActive()).toBe(false);
    expect(reg.getActive()).toBeUndefined();

    const ep = endpoint('a');
    reg.register(ep);
    expect(reg.hasActive()).toBe(true);
    expect(reg.getActive()).toBe(ep);
  });

  // 【補足】拡張機能から届いた cdp_* フレームの転送: アクティブなブリッジが無ければ false
  // （呼び出し側が「処理されなかった」と分かる）、あればそのブリッジに委譲されることを確認。
  it('routeInbound delegates to the active bridge, false when none', () => {
    const reg = new CdpTunnelRegistry();
    expect(reg.routeInbound({ type: 'cdp_event' })).toBe(false);

    const ep = endpoint('a');
    reg.register(ep);
    const frame = { type: 'cdp_result', id: 1 };
    expect(reg.routeInbound(frame)).toBe(true);
    expect(ep.routeInbound).toHaveBeenCalledWith(frame);
  });

  // 【補足】2 回目の登録は 1 回目を置き換える（拡張機能の再接続を想定）。
  it('a second register supersedes the first (last-writer-wins)', () => {
    const reg = new CdpTunnelRegistry();
    const a = endpoint('a');
    const b = endpoint('b');
    reg.register(a);
    reg.register(b);
    expect(reg.getActive()).toBe(b);
  });

  // 【補足】置き換えられた古いブリッジには onExtensionGone で通知し、それにぶら下がる
  // `/cdp` クライアント（puppeteer 等）を閉じさせる。新しいブリッジには通知しない。
  it('superseding a bridge notifies the old one (onExtensionGone) so its /cdp client closes', () => {
    const reg = new CdpTunnelRegistry();
    const a = endpoint('a');
    const goneA = vi.fn();
    a.onExtensionGone = goneA;
    const b = endpoint('b');
    const goneB = vi.fn();
    b.onExtensionGone = goneB;

    reg.register(a);
    reg.register(b);

    // The superseded bridge is told it's gone; the new active one is not.
    // 置き換えられたブリッジには「いなくなった」と通知し、新しいアクティブなブリッジには通知しない。
    expect(goneA).toHaveBeenCalledTimes(1);
    expect(goneB).not.toHaveBeenCalled();
    expect(reg.getActive()).toBe(b);
  });

  // 【補足】同じ端点の再登録は置き換えではないので、自分自身に onExtensionGone を発火しない。
  it('re-registering the same endpoint does not fire its onExtensionGone', () => {
    const reg = new CdpTunnelRegistry();
    const ep = endpoint('a');
    const gone = vi.fn();
    ep.onExtensionGone = gone;

    reg.register(ep);
    reg.register(ep);

    expect(gone).not.toHaveBeenCalled();
    expect(reg.getActive()).toBe(ep);
  });

  // 【補足】register() は解除関数を返す。解除すると onExtensionGone が呼ばれアクティブが空になる。
  it('unregister fires onExtensionGone and clears the active bridge', () => {
    const reg = new CdpTunnelRegistry();
    const ep = endpoint('a');
    const gone = vi.fn();
    ep.onExtensionGone = gone;

    const unregister = reg.register(ep);
    unregister();

    expect(gone).toHaveBeenCalledTimes(1);
    expect(reg.hasActive()).toBe(false);
  });

  // 【補足】解除関数は何度呼んでも安全（冪等）で、通知は 1 回だけ。
  it('unregister is idempotent (onExtensionGone fires once)', () => {
    const reg = new CdpTunnelRegistry();
    const ep = endpoint('a');
    const gone = vi.fn();
    ep.onExtensionGone = gone;

    const unregister = reg.register(ep);
    unregister();
    unregister();

    expect(gone).toHaveBeenCalledTimes(1);
  });

  // 【補足】置き換え後に古いブリッジの解除関数が遅れて呼ばれても、新しいブリッジを消さないことを確認
  // （古い `/acp` ソケットの close イベントが後から届く競合への対策）。
  it("a superseded bridge's stale unregister does not evict the new active one", () => {
    const reg = new CdpTunnelRegistry();
    const a = endpoint('a');
    const b = endpoint('b');
    const unregisterA = reg.register(a);
    reg.register(b);

    // A's `/acp` socket closes after B took over: must not clear B.
    // A の `/acp` ソケットが B に引き継がれた後で閉じた場合: B を消してはならない。
    unregisterA();
    expect(reg.getActive()).toBe(b);
  });
});
