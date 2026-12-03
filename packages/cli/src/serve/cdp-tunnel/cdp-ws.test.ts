/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/cdp` WebSocket エンドポイントの接続処理 attachCdpClient()
// （./cdp-ws.ts）の単体テスト。puppeteer 等の CDP クライアントが `/cdp` に接続したとき、
// レジストリからアクティブな拡張機能ブリッジを取り出して紐付け（cdpBound）、ページ系コマンドを
// 遅延アタッチ（lazy attach）後に拡張機能へ転送し、切断時に cdp_release で後片付けする流れを検証する。
// 実ソケットの代わりに FakeWs、拡張機能の代わりに送信フレームを配列に積むだけのブリッジを使う。
// WebSocket の close コード: 1000 = 正常終了、1011 = サーバー側の内部エラー（接続を受けられない）。
import { describe, it, expect, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { attachCdpClient } from './cdp-ws.js';
import type { CdpOutboundFrame } from './cdp-reverse-link.js';
import type {
  CdpBridgeEndpoint,
  CdpTunnelRegistry,
} from './cdp-tunnel-registry.js';

// 【補足】readyState 1 = OPEN, 3 = CLOSED（WebSocket 仕様の値）。on() で登録したハンドラーを
// emit() でテストから直接発火させ、'message' や 'close' イベントを再現する。
/** Minimal stand-in for the puppeteer `ws` WebSocket attachCdpClient drives. （attachCdpClient が操作する puppeteer 側 `ws` WebSocket の最小限の代用品） */
class FakeWs {
  readyState = 1;
  readonly OPEN = 1;
  sent: string[] = [];
  pings = 0;
  closed: { code: number; reason: string } | null = null;
  private handlers: Record<string, (arg?: unknown) => void> = {};
  on(event: string, cb: (arg?: unknown) => void): this {
    this.handlers[event] = cb;
    return this;
  }
  send(data: string): void {
    this.sent.push(data);
  }
  ping(): void {
    this.pings++;
  }
  close(code: number, reason: string): void {
    if (this.readyState === 3) return;
    this.closed = { code, reason };
    this.readyState = 3;
  }
  emit(event: string, arg?: unknown): void {
    this.handlers[event]?.(arg);
  }
}

// 【補足】拡張機能側ブリッジの偽物。send されたフレーム（cdp_attach / cdp_command / cdp_release 等）を
// sent に記録する。routeInbound は attachCdpClient が CdpReverseLink 向けに差し替える。
function makeBridge(): {
  bridge: CdpBridgeEndpoint;
  sent: CdpOutboundFrame[];
} {
  const sent: CdpOutboundFrame[] = [];
  const bridge: CdpBridgeEndpoint = {
    connectionId: 'test-conn',
    send: (f) => {
      sent.push(f);
    },
    routeInbound: () => false,
    cdpBound: false,
    onExtensionGone: undefined,
  };
  return { bridge, sent };
}

/** Registry stub with a swappable active bridge (to model supersession). （アクティブなブリッジを差し替えられるレジストリのスタブ。置き換えの再現用） */
function makeRegistry(active?: CdpBridgeEndpoint): {
  registry: CdpTunnelRegistry;
  setActive: (b?: CdpBridgeEndpoint) => void;
} {
  let current = active;
  return {
    registry: { getActive: () => current } as unknown as CdpTunnelRegistry,
    setActive: (b) => {
      current = b;
    },
  };
}

// 【補足】テスト対象の attachCdpClient を FakeWs で呼ぶ。第 3 引数はログ関数（ここでは何もしない）。
function bind(ws: FakeWs, registry: CdpTunnelRegistry): void {
  attachCdpClient(ws as unknown as WebSocket, registry, () => {});
}

// 【補足】送信フレームのうち cdp_release（デバッガー解放依頼）だけを抽出する。
const releases = (sent: CdpOutboundFrame[]) =>
  sent.filter((f) => f.type === 'cdp_release');

describe('attachCdpClient (Plan C #5626)', () => {
  // 【補足】拡張機能が未接続なら、紐付け先が無いので 1011 で即座に切断する。
  it('rejects with 1011 when no extension bridge is connected', () => {
    const ws = new FakeWs();
    bind(ws, makeRegistry(undefined).registry);
    expect(ws.closed?.code).toBe(1011);
  });

  // 【補足】1 つのブラウザに同時に紐付けられる CDP クライアントは 1 つだけ。2 つ目は 'already connected' で
  // 拒否し、既存の紐付け（cdpBound）は変更しない。
  it('rejects a second puppeteer client while one is already bound', () => {
    const { bridge } = makeBridge();
    bridge.cdpBound = true; // first client already bound （1 つ目のクライアントが既に紐付いている）
    const ws = new FakeWs();
    bind(ws, makeRegistry(bridge).registry);
    expect(ws.closed?.code).toBe(1011);
    expect(ws.closed?.reason).toMatch(/already connected/i);
    expect(bridge.cdpBound).toBe(true); // untouched （変更されていない）
  });

  // 【補足】接続直後は紐付けるだけで、まだ cdp_attach は送らない（chrome.debugger のアタッチは
  // タブに警告バーを出すため、実際にページ操作が来るまで遅らせる）。
  it('binds the bridge without attaching immediately', () => {
    const { bridge, sent } = makeBridge();
    const ws = new FakeWs();
    bind(ws, makeRegistry(bridge).registry);
    expect(bridge.cdpBound).toBe(true);
    expect(ws.closed).toBeNull();
    expect(sent.some((f) => f.type === 'cdp_attach')).toBe(false);
  });

  // 【補足】遅延アタッチの一連の流れを確認する:
  // 1. ページセッション宛ての Runtime.evaluate を受信 → まず cdp_attach だけが送られる。
  // 2. 拡張機能から cdp_attached が返る → 保留していたコマンドが cdp_command として送られる。
  // 3. cdp_result が返る → クライアントの元の id と sessionId を付けた CDP 応答が ws に送られる。
  // vi.waitFor は非同期処理が進むまで条件をリトライして待つユーティリティ。
  it('lazy-attaches before forwarding the first page command', async () => {
    const { bridge, sent } = makeBridge();
    const ws = new FakeWs();
    bind(ws, makeRegistry(bridge).registry);

    ws.emit(
      'message',
      JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: { expression: '1+1' },
        sessionId: 'qwen-cdp-page-session',
      }),
    );

    await vi.waitFor(() =>
      expect(sent[0]).toMatchObject({ type: 'cdp_attach' }),
    );
    expect(sent.some((f) => f.type === 'cdp_command')).toBe(false);

    const attachId = (sent[0] as { id: number }).id;
    bridge.routeInbound({
      type: 'cdp_attached',
      id: attachId,
      url: 'https://example.com/',
      title: 'Example',
    });

    await vi.waitFor(() =>
      expect(sent.some((f) => f.type === 'cdp_command')).toBe(true),
    );
    const command = sent.find((f) => f.type === 'cdp_command') as
      | { id: number }
      | undefined;
    expect(command).toMatchObject({ id: expect.any(Number) });
    bridge.routeInbound({
      type: 'cdp_result',
      id: command?.id,
      result: { result: { type: 'number', value: 2 } },
    });

    await vi.waitFor(() => expect(ws.sent).toHaveLength(1));
    expect(JSON.parse(ws.sent[0] ?? '{}')).toMatchObject({
      id: 1,
      sessionId: 'qwen-cdp-page-session',
      result: { result: { value: 2 } },
    });
  });

  // 【補足】cdp_attached がエラー（権限拒否など）を返したら、'cdp attach failed' で 1011 切断し、
  // 紐付けを解除する。アタッチしていないので cdp_release は送らない。
  it('closes and clears the binding when lazy attach fails', async () => {
    const { bridge, sent } = makeBridge();
    const ws = new FakeWs();
    bind(ws, makeRegistry(bridge).registry);

    ws.emit(
      'message',
      JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        sessionId: 'qwen-cdp-page-session',
      }),
    );

    await vi.waitFor(() =>
      expect(sent[0]).toMatchObject({ type: 'cdp_attach' }),
    );
    const attachId = (sent[0] as { id: number }).id;
    bridge.routeInbound({
      type: 'cdp_attached',
      id: attachId,
      error: { message: 'Permission denied' },
    });

    await vi.waitFor(() => expect(ws.closed?.code).toBe(1011));
    expect(ws.closed?.reason).toBe('cdp attach failed');
    expect(bridge.cdpBound).toBe(false);
    expect(releases(sent)).toHaveLength(0);
  });

  // 【補足】アタッチ待ちの間にタブが切り離された（cdp_detach）場合、1000 で切断し紐付けを解除するが、
  // デバッガーは既に外れているので cdp_release は送らない。
  it('does not release when detach rejects a pending lazy attach', async () => {
    const { bridge, sent } = makeBridge();
    const ws = new FakeWs();
    bind(ws, makeRegistry(bridge).registry);

    ws.emit(
      'message',
      JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        sessionId: 'qwen-cdp-page-session',
      }),
    );

    await vi.waitFor(() =>
      expect(sent[0]).toMatchObject({ type: 'cdp_attach' }),
    );
    bridge.routeInbound({ type: 'cdp_detach', reason: 'tab closed' });

    expect(ws.closed?.code).toBe(1000);
    expect(ws.closed?.reason).toBe('tab detached: tab closed');
    await vi.waitFor(() => expect(bridge.cdpBound).toBe(false));
    expect(releases(sent)).toHaveLength(0);
  });

  // 【補足】拡張機能自体が居なくなった（onExtensionGone）場合、puppeteer 側のソケットを閉じるが、
  // 通知先が既に無いので cdp_release は送らない。
  it('onExtensionGone closes the puppeteer socket without sending a release', () => {
    const { bridge, sent } = makeBridge();
    const ws = new FakeWs();
    bind(ws, makeRegistry(bridge).registry);
    expect(bridge.onExtensionGone).toBeTypeOf('function');
    bridge.onExtensionGone?.();
    expect(ws.closed?.code).toBe(1000);
    // The extension is already gone — must NOT try to notify it.
    // 拡張機能は既に居ない — 通知しようとしてはならない。
    expect(releases(sent)).toHaveLength(0);
  });

  // 【補足】puppeteer 側が普通に切断したら、拡張機能に cdp_release を 1 回送ってデバッガーを解放させ、
  // 紐付け（cdpBound）と onExtensionGone を解除する。
  it('on normal puppeteer close, sends cdp_release and clears cdpBound', () => {
    const { bridge, sent } = makeBridge();
    const ws = new FakeWs();
    bind(ws, makeRegistry(bridge).registry);
    ws.emit('close');
    expect(releases(sent)).toHaveLength(1);
    expect(bridge.cdpBound).toBe(false);
    expect(bridge.onExtensionGone).toBeUndefined();
  });

  // 【補足】古いブリッジ a に紐付いたクライアントが、新しいブリッジ b に置き換わった後で閉じても、
  // 現在アクティブな b を解放・リセットしないことを確認（古い close イベントが遅れて届く競合への対策）。
  it('a superseded client closing leaves the new active bridge untouched', () => {
    const { bridge: a, sent: aSent } = makeBridge();
    const { bridge: b } = makeBridge();
    b.cdpBound = true;
    const reg = makeRegistry(a);
    const ws = new FakeWs();
    bind(ws, reg.registry);
    reg.setActive(b); // a fresh extension bridge replaced `a` （新しい拡張機能ブリッジが `a` を置き換えた）
    ws.emit('close'); // a's stale puppeteer socket drops （a に紐付いた古い puppeteer ソケットが切断される）
    // dispose must not release or reset the now-active bridge `b`.
    // dispose は、今アクティブになっているブリッジ `b` を解放したりリセットしたりしてはならない。
    expect(releases(aSent)).toHaveLength(0);
    expect(b.cdpBound).toBe(true);
  });

  // 【補足】ハートビート（死活監視）: 15 秒ごとに ping を送り、次の周期までに pong が無ければ
  // 'heartbeat' 理由で 1000 切断し、紐付け解除と cdp_release を行う。半開き（half-open）接続で
  // ブラウザのデバッガーが掴まれたままになるのを防ぐ。FakeWs は pong を返さないので 2 周期目で切断される。
  it('pings the /cdp socket and tears down the binding when pong is missed', async () => {
    vi.useFakeTimers();
    try {
      const { bridge, sent } = makeBridge();
      const ws = new FakeWs();
      bind(ws, makeRegistry(bridge).registry);

      await vi.advanceTimersByTimeAsync(15_000);
      expect(ws.pings).toBe(1);
      expect(bridge.cdpBound).toBe(true);

      await vi.advanceTimersByTimeAsync(15_000);
      expect(ws.closed?.code).toBe(1000);
      expect(ws.closed?.reason).toMatch(/heartbeat/i);
      expect(bridge.cdpBound).toBe(false);
      expect(releases(sent)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
