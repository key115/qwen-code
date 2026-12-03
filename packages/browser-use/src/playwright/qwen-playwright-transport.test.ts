/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: qwen-playwright-transport.ts（Playwright の connectOverCDP に渡す
// 独自トランスポート）の単体テスト。本物の Chrome や拡張機能は使わず、ChromeBridge を実装した
// FakeBridge で「拡張機能への request とイベント通知」を模倣し、次を検証する。
// - タブの登録（registerTab）/ 解除（unregisterTab）/ close の順序と後始末（tabs.attach / tabs.detach）
// - Playwright から来る CDP コマンドへの擬似応答（Browser.getVersion、Target.* など）と転送（cdp.send）
// - ブリッジのイベントを Playwright 向けメッセージに変換する処理と、切断時のクローズ
// - 別レルム（Node REPL の VM）で作られたトランスポートを包む playwrightTransportAdapter
import { runInNewContext } from 'node:vm';

import { afterEach, describe, expect, it, vi } from 'vitest';

// 【補足】node:os の platform() だけを差し替えるモック。vi.mock は import より先に評価される
// （巻き上げ: hoisting）ため、そこで参照する変数は vi.hoisted() で作る必要がある。
// importOriginal で本物の node:os を読み込み、platform 以外はそのまま使う。
// osMock.platform を書き換えると Browser.getVersion の userAgent が変わる（後述のテスト）。
const osMock = vi.hoisted(() => ({ platform: process.platform }));
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  platform: () => osMock.platform,
}));

// 【補足】各テスト後に platform を実際の値へ戻し、テスト間で状態が漏れないようにする。
afterEach(() => {
  osMock.platform = process.platform;
});

import type {
  BridgeConnectionListener,
  BridgeEvent,
  BridgeEventListener,
  ChromeBridge,
} from '../bridge/index.js';
import type { CdpMessage } from './browser-model.js';
import {
  playwrightTransportAdapter,
  QwenPlaywrightTransport,
} from './qwen-playwright-transport.js';

// 【補足】ChromeBridge のテスト用偽実装。
// - calls / timeouts: request() に渡された method・params・タイムアウトを記録し、後で検証する
// - request(): Target.getTargetInfo と Runtime.evaluate だけ固定値を返し、他は null を返す
// - emit(): 拡張機能からのイベント通知を模倣して登録済みリスナーへ配る
// - disconnect(): Native Messaging の切断を模倣し、接続状態リスナーに false を通知する
class FakeBridge implements ChromeBridge {
  readonly calls: Array<{
    method: string;
    params: Record<string, unknown>;
  }> = [];
  readonly timeouts: Array<number | undefined> = [];
  private readonly eventListeners = new Set<BridgeEventListener>();
  private readonly connectionListeners = new Set<BridgeConnectionListener>();

  connected = true;
  async start(): Promise<void> {}
  isConnected(): boolean {
    return this.connected;
  }
  async request(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<unknown> {
    this.calls.push({ method, params });
    this.timeouts.push(timeoutMs);
    if (method === 'cdp.send' && params.method === 'Target.getTargetInfo') {
      return {
        targetInfo: {
          targetId: 'target-7',
          type: 'page',
          title: 'Example',
          url: 'https://example.com/',
        },
      };
    }
    if (method === 'cdp.send' && params.method === 'Runtime.evaluate')
      return { result: { value: 42 } };
    return null;
  }
  onEvent(listener: BridgeEventListener): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }
  onConnectionChange(listener: BridgeConnectionListener): () => void {
    this.connectionListeners.add(listener);
    return () => this.connectionListeners.delete(listener);
  }
  async stop(): Promise<void> {}
  emit(event: BridgeEvent): void {
    for (const listener of this.eventListeners) listener(event);
  }
  disconnect(): void {
    this.connected = false;
    for (const listener of this.connectionListeners) listener(false);
  }
}

// 【補足】テストの多くは vi.spyOn(bridge, 'request') で request の振る舞いを一時的に上書きし、
// deferred()（ファイル末尾）で作った「外から resolve できる Promise」を使って、
// 非同期処理を特定の地点で止め、競合状態（race）の順序を再現している。
describe('QwenPlaywrightTransport', () => {
  // 【補足】Page.setDownloadBehavior（ブラウザレベルのコマンド）が拒否されてもタブ登録が成功し、
  // targetId を返すことを確認する。拡張機能経由ではダウンロード設定を変更しない（できない）ため。
  it('registers tabs without changing the browser download policy', async () => {
    const bridge = new FakeBridge();
    const request = bridge.request.bind(bridge);
    vi.spyOn(bridge, 'request').mockImplementation(async (method, params) => {
      if (params?.['method'] === 'Page.setDownloadBehavior') {
        throw new Error('Cannot not access browser-level commands');
      }
      return await request(method, params);
    });
    const transport = new QwenPlaywrightTransport(bridge);
    await expect(transport.registerTab(7)).resolves.toBe('target-7');
    await transport.close();
  });

  // 【補足】it.each で 2 通り（onmessage が同期的に throw / Promise を reject）を同じ手順で検証する。
  // Playwright 側のメッセージ処理が失敗したら、トランスポートを理由付きで閉じ、登録済みタブを
  // 1 回だけ tabs.detach で解放し、以後の registerTab は「closed」で拒否されることを確認する。
  it.each(['throw', 'reject'] as const)(
    'closes and releases tabs when message delivery %s fails',
    async (mode) => {
      const bridge = new FakeBridge();
      const transport = new QwenPlaywrightTransport(bridge);
      await transport.registerTab(7);
      const onclose = vi.fn();
      transport.onclose = onclose;
      transport.onmessage = () => {
        if (mode === 'throw') throw new Error('consumer failed');
        return Promise.reject(new Error('consumer failed'));
      };
      transport.send({ id: 1, method: 'Browser.getVersion' });
      await vi.waitFor(() =>
        expect(onclose).toHaveBeenCalledWith('consumer failed'),
      );
      await transport.close();
      expect(
        bridge.calls.filter((call) => call.method === 'tabs.detach'),
      ).toEqual([{ method: 'tabs.detach', params: { tabId: 7 } }]);
      await expect(transport.registerTab(7)).rejects.toThrow('closed');
    },
  );

  // 【補足】tabs.attach の途中で close() が呼ばれた場合の順序を検証する。
  // 1. attach の完了を待つまで close は完了しない（closed が呼ばれていない）
  // 2. attach が終わると registerTab は「transport is closed」で失敗する
  // 3. close と重複して呼んだ unregisterTab があっても tabs.detach は 1 回だけ送られる
  it('drains a partial attachment before releasing it once on close', async () => {
    const bridge = new FakeBridge();
    const request = bridge.request.bind(bridge);
    const attached = deferred();
    const releaseAttach = deferred();
    vi.spyOn(bridge, 'request').mockImplementation(async (method, params) => {
      const result = await request(method, params);
      if (method === 'tabs.attach') {
        attached.resolve();
        await releaseAttach.promise;
      }
      return result;
    });
    const transport = new QwenPlaywrightTransport(bridge);
    const registration = transport.registerTab(7).catch((error) => error);
    await attached.promise;
    const closed = vi.fn();
    const stopping = Promise.resolve(transport.close()).then(closed);
    const duplicate = transport.unregisterTab(7);
    await Promise.resolve();
    expect(closed).not.toHaveBeenCalled();
    expect(bridge.calls.map((call) => call.method)).toEqual(['tabs.attach']);
    releaseAttach.resolve();
    expect(await registration).toMatchObject({
      message: 'Playwright transport is closed',
    });
    await Promise.all([stopping, duplicate]);
    expect(bridge.calls.map((call) => call.method)).toEqual([
      'tabs.attach',
      'tabs.detach',
    ]);
  });

  // 【補足】attach 中に拡張機能から qwenBrowser.tabRemoved（タブが閉じられた）が届いたら、
  // registerTab が失敗し、Playwright へ Target.attachedToTarget を通知しないことを確認する。
  // 通知してしまうと、存在しないタブを Playwright が Page として扱ってしまう。
  it('aborts the attachment when the tab is removed mid-attach', async () => {
    const bridge = new FakeBridge();
    const request = bridge.request.bind(bridge);
    const attached = deferred();
    const releaseAttach = deferred();
    vi.spyOn(bridge, 'request').mockImplementation(async (method, params) => {
      const result = await request(method, params);
      if (method === 'tabs.attach') {
        attached.resolve();
        await releaseAttach.promise;
      }
      return result;
    });
    const transport = new QwenPlaywrightTransport(bridge);
    const delivered: CdpMessage[] = [];
    transport.onmessage = (message) => {
      delivered.push(message as CdpMessage);
    };
    const registration = transport.registerTab(7).catch((error) => error);
    await attached.promise;
    bridge.emit({
      type: 'event',
      tabId: 7,
      method: 'qwenBrowser.tabRemoved',
      params: {},
    });
    releaseAttach.resolve();
    expect(await registration).toMatchObject({
      message: 'Tab 7 was removed during attachment',
    });
    expect(
      delivered.filter(
        (message) => message.method === 'Target.attachedToTarget',
      ),
    ).toEqual([]);
    await transport.close();
  });

  // 【補足】同じタブの解放（tabs.detach）が進行中に再登録すると、解放が終わるまで tabs.attach を
  // 送らないことを確認する。順序が逆転すると、遅れて届いた detach が新しい attach を外してしまう。
  it('waits for a pending release before reattaching the same tab', async () => {
    const bridge = new FakeBridge();
    const transport = new QwenPlaywrightTransport(bridge);
    await transport.registerTab(7);
    const request = bridge.request.bind(bridge);
    const detached = deferred();
    const releaseDetach = deferred();
    vi.spyOn(bridge, 'request').mockImplementation(async (method, params) => {
      const result = await request(method, params);
      if (method === 'tabs.detach') {
        detached.resolve();
        await releaseDetach.promise;
      }
      return result;
    });
    const releasing = transport.unregisterTab(7);
    await detached.promise;
    const registering = transport.registerTab(7);
    await Promise.resolve();
    expect(
      bridge.calls.filter((call) => call.method === 'tabs.attach'),
    ).toHaveLength(1);
    releaseDetach.resolve();
    await Promise.all([releasing, registering]);
    expect(
      bridge.calls.filter((call) => call.method === 'tabs.attach'),
    ).toHaveLength(2);
    await transport.close();
  });

  // 【補足】ブリッジが一度切断され再接続された（新しい接続になった）場合、古い接続で作った
  // アタッチを新しい接続経由で tabs.detach しないことを確認する（別接続のタブを誤って外さないため）。
  // 切断通知の時点でトランスポートが閉じられ、BrowserModel.close() が所有タブの記録を破棄する。
  it('does not release old attachments through a replacement bridge connection', async () => {
    const bridge = new FakeBridge();
    const transport = new QwenPlaywrightTransport(bridge);
    await transport.registerTab(7);
    bridge.disconnect();
    bridge.connected = true;
    await transport.close();
    expect(
      bridge.calls.filter((call) => call.method === 'tabs.detach'),
    ).toHaveLength(0);
  });

  // 【補足】Target.getTargetInfo が返す browserContextId を検証する。空でない文字列なら
  // Playwright へそのまま渡し、数値や空文字なら「invalid target information」で登録を失敗させ、
  // Playwright には何も通知せず、アタッチ済みのタブを tabs.detach で後始末することを確認する。
  it.each(['context-7', 3, ''])(
    'validates a supplied browser context id: %s',
    async (browserContextId) => {
      const bridge = new FakeBridge();
      const request = bridge.request.bind(bridge);
      vi.spyOn(bridge, 'request').mockImplementation(async (method, params) => {
        const result = await request(method, params);
        if (method === 'cdp.send' && params?.method === 'Target.getTargetInfo')
          return {
            targetInfo: {
              ...(result as { targetInfo: object }).targetInfo,
              browserContextId,
            },
          };
        return result;
      });
      const transport = new QwenPlaywrightTransport(bridge);
      const onmessage = vi.fn();
      transport.onmessage = onmessage;
      if (browserContextId === 'context-7') {
        await transport.registerTab(7);
        expect(onmessage).toHaveBeenCalledWith(
          expect.objectContaining({
            params: expect.objectContaining({
              targetInfo: expect.objectContaining({ browserContextId }),
            }),
          }),
        );
      } else {
        await expect(transport.registerTab(7)).rejects.toThrow(
          'invalid target information',
        );
        expect(onmessage).not.toHaveBeenCalled();
        expect(
          bridge.calls.filter((call) => call.method === 'tabs.detach'),
        ).toHaveLength(1);
      }
      await transport.close();
    },
  );

  // 【補足】Page.screencastFrame / Page.screencastVisibilityChanged は Playwright に渡さず
  // （スクリーンショット用ランタイムが自前で扱うため）、それ以外のイベントは転送することを確認する。
  it('leaves screenshot frames to the runtime without Playwright acknowledgements', async () => {
    const bridge = new FakeBridge();
    const transport = new QwenPlaywrightTransport(bridge);
    await transport.registerTab(7);
    const onmessage = vi.fn();
    transport.onmessage = onmessage;
    for (const method of [
      'Page.screencastFrame',
      'Page.screencastVisibilityChanged',
    ]) {
      bridge.emit({ type: 'event', tabId: 7, method, params: {} });
    }
    expect(onmessage).not.toHaveBeenCalled();
    bridge.emit({
      type: 'event',
      tabId: 7,
      method: 'Page.loadEventFired',
      params: { timestamp: 1 },
    });
    expect(onmessage).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'Page.loadEventFired' }),
    );
    transport.close();
  });
  // 【補足】Browser.getVersion への擬似応答を検証する。Playwright はこの文字列から OS 判定や
  // 機能判定を行うので、userAgent がホスト OS（ここでは darwin → Macintosh）を表し、
  // "Headless" を含まず、product のメジャーバージョンが数値として解析できる必要がある。
  it('reports a parseable Chrome version and the host platform', async () => {
    osMock.platform = 'darwin';
    const bridge = new FakeBridge();
    const transport = new QwenPlaywrightTransport(bridge);
    const messages: object[] = [];
    transport.onmessage = (message) => messages.push(message);

    transport.send({ id: 1, method: 'Browser.getVersion' });

    await vi.waitFor(() => expect(messages).toHaveLength(1));
    const result = (
      messages[0] as {
        result: { product: string; userAgent: string };
      }
    ).result;
    expect(result.userAgent).toContain('Macintosh');
    expect(result.userAgent).not.toContain('Headless');
    const major = Number(result.product.split('/')[1]?.split('.')[0]);
    expect(Number.isFinite(major)).toBe(true);
    expect(major).toBeGreaterThan(0);
    transport.close();
  });

  // 【補足】runInNewContext で別レルムのオブジェクトを作ると、ホスト側の Object の instanceof に
  // ならない（false）。playwrightTransportAdapter で包むとホスト側レルムのオブジェクトになり、
  // onmessage / onclose の代入が元のトランスポートへ委譲されることを確認する。
  it('adapts a Node REPL VM transport into the host realm Playwright expects', () => {
    const foreignTransport = runInNewContext(`({
      open() {},
      send() {},
      close() {},
    })`) as {
      open(): void;
      send(message: object): void;
      close(): void;
      onmessage?: (message: object) => void;
      onclose?: (reason?: string) => void;
    };
    expect(foreignTransport instanceof Object).toBe(false);

    const adapter = playwrightTransportAdapter(foreignTransport);
    const onmessage = vi.fn();
    const onclose = vi.fn();
    adapter.onmessage = onmessage;
    adapter.onclose = onclose;

    expect(adapter instanceof Object).toBe(true);
    expect(foreignTransport.onmessage).toBe(onmessage);
    expect(foreignTransport.onclose).toBe(onclose);
  });

  // 【補足】未対応のブラウザレベルのコマンド（Browser.getWindowForTarget）は拡張機能へ送らず
  // （bridge.calls が空）、code -32001 付きのエラー応答を返し、トランスポートは閉じないことを確認する。
  it('rejects unsupported browser-level commands', async () => {
    const bridge = new FakeBridge();
    const transport = new QwenPlaywrightTransport(bridge);
    const messages: object[] = [];
    const onclose = vi.fn();
    transport.onmessage = (message) => messages.push(message);
    transport.onclose = onclose;

    transport.send({
      id: 1,
      method: 'Browser.getWindowForTarget',
      params: {},
    });
    // Playwright swallows an orphan error response only when it carries
    // code -32001; an untagged one trips its internal assert and the
    // rejection would tear down the whole transport.
    // 日本語
    // Playwright は、孤立したエラー応答をコード -32001 が付いているときだけ黙って捨てる。
    // コードの無い応答は内部の assert に引っかかり、その reject がトランスポート全体を落としてしまう。
    await vi.waitFor(() =>
      expect(messages).toContainEqual({
        id: 1,
        error: {
          code: -32001,
          message:
            'Unsupported browser-level CDP command: Browser.getWindowForTarget',
        },
      }),
    );
    expect(bridge.calls).toEqual([]);
    expect(onclose).not.toHaveBeenCalled();
  });

  // 【補足】タブ向けコマンドの実行中に拡張機能側が失敗（Target crashed）した場合も、
  // エラー応答に code -32001 を付け、トランスポートを閉じないことを確認する。
  it('tags an in-flight command failure with the orphan-swallow code', async () => {
    const bridge = new FakeBridge();
    const transport = new QwenPlaywrightTransport(bridge);
    const messages: object[] = [];
    const onclose = vi.fn();
    transport.onmessage = (message) => messages.push(message);
    transport.onclose = onclose;
    await transport.registerTab(7);

    vi.spyOn(bridge, 'request').mockRejectedValueOnce(
      new Error('Target crashed'),
    );
    transport.send({
      id: 9,
      sessionId: 'pw-tab-1',
      method: 'Runtime.evaluate',
      params: { expression: '1' },
    });
    // A tab crash clears Playwright's callback for the in-flight id, so the
    // reply arrives orphaned; the code is what keeps that reply from being
    // asserted into a transport teardown.
    // 日本語
    // タブがクラッシュすると Playwright は実行中 id のコールバックを消すので、応答は孤立した状態で届く。
    // このコードがあるおかげで、その応答が assert に引っかかってトランスポートの破棄に至らずに済む。
    await vi.waitFor(() =>
      expect(messages).toContainEqual({
        id: 9,
        sessionId: 'pw-tab-1',
        error: { code: -32001, message: 'Target crashed' },
      }),
    );
    expect(onclose).not.toHaveBeenCalled();
    await transport.close();
  });

  // 【補足】Playwright の newCDPSession などが使う明示的なセッションの流れを検証する。
  // 1. Target.attachToBrowserTarget → 擬似のブラウザセッション pw-browser-2 を払い出す
  // 2. そのセッション上で Target.attachToTarget → タブ用 CDP セッション pw-cdp-3 を払い出す
  // 3. pw-cdp-3 上の Target.getTargetInfo はローカルで応答し、Runtime.evaluate は tabId 7 の
  //    cdp.send として拡張機能へ転送（タイムアウトは 120 秒より長く設定される）
  // 4. タブのイベントは pw-cdp-3 のセッション ID を付けて Playwright へ配送される
  // 5. Target.detachFromTarget で Target.detachedFromTarget 通知が出る
  it('provides explicit target sessions for Playwright CDP sessions', async () => {
    const bridge = new FakeBridge();
    const transport = new QwenPlaywrightTransport(bridge);
    const messages: object[] = [];
    transport.onmessage = (message) => messages.push(message);
    await transport.registerTab(7);

    transport.send({ id: 1, method: 'Target.attachToBrowserTarget' });
    await vi.waitFor(() =>
      expect(messages).toContainEqual({
        id: 1,
        result: { sessionId: 'pw-browser-2' },
      }),
    );
    transport.send({
      id: 2,
      sessionId: 'pw-browser-2',
      method: 'Target.attachToTarget',
      params: { targetId: 'target-7', flatten: true },
    });
    await vi.waitFor(() =>
      expect(messages).toContainEqual({
        id: 2,
        sessionId: 'pw-browser-2',
        result: { sessionId: 'pw-cdp-3' },
      }),
    );

    transport.send({
      id: 3,
      sessionId: 'pw-cdp-3',
      method: 'Target.getTargetInfo',
    });
    await vi.waitFor(() =>
      expect(messages).toContainEqual({
        id: 3,
        sessionId: 'pw-cdp-3',
        result: {
          targetInfo: expect.objectContaining({ targetId: 'target-7' }),
        },
      }),
    );

    transport.send({
      id: 4,
      sessionId: 'pw-cdp-3',
      method: 'Runtime.evaluate',
      params: { expression: '6 * 7' },
    });
    await vi.waitFor(() =>
      expect(bridge.calls).toContainEqual({
        method: 'cdp.send',
        params: {
          tabId: 7,
          method: 'Runtime.evaluate',
          params: { expression: '6 * 7' },
        },
      }),
    );
    const evaluateCall = bridge.calls.findIndex(
      (call) =>
        call.method === 'cdp.send' && call.params.method === 'Runtime.evaluate',
    );
    expect(bridge.timeouts[evaluateCall]).toBeGreaterThan(120_000);

    bridge.emit({
      type: 'event',
      tabId: 7,
      method: 'Runtime.consoleAPICalled',
      params: { type: 'log' },
    });
    expect(messages.at(-1)).toEqual({
      sessionId: 'pw-cdp-3',
      method: 'Runtime.consoleAPICalled',
      params: { type: 'log' },
    });

    transport.send({
      id: 5,
      sessionId: 'pw-browser-2',
      method: 'Target.detachFromTarget',
      params: { sessionId: 'pw-cdp-3' },
    });
    await vi.waitFor(() =>
      expect(messages).toContainEqual({
        id: 5,
        sessionId: 'pw-browser-2',
        result: {},
      }),
    );
    expect(messages).toContainEqual({
      sessionId: 'pw-browser-2',
      method: 'Target.detachedFromTarget',
      params: { sessionId: 'pw-cdp-3', targetId: 'target-7' },
    });
  });

  // 【補足】実タブのセッション（pw-tab-1）上で送られた Target.attachToTarget（iframe など子ターゲット
  // へのアタッチ）は擬似応答せず、そのまま拡張機能へ cdp.send で転送することを確認する。
  it('forwards target attachment from a real tab session', async () => {
    const bridge = new FakeBridge();
    const transport = new QwenPlaywrightTransport(bridge);
    const messages: object[] = [];
    transport.onmessage = (message) => messages.push(message);
    await transport.registerTab(7);

    transport.send({
      id: 1,
      sessionId: 'pw-tab-1',
      method: 'Target.attachToTarget',
      params: { targetId: 'frame-1', flatten: true },
    });

    await vi.waitFor(() =>
      expect(bridge.calls).toContainEqual({
        method: 'cdp.send',
        params: {
          tabId: 7,
          method: 'Target.attachToTarget',
          params: { targetId: 'frame-1', flatten: true },
        },
      }),
    );
    await vi.waitFor(() =>
      expect(messages).toContainEqual({
        id: 1,
        sessionId: 'pw-tab-1',
        result: null,
      }),
    );
  });

  // 【補足】ユーザーが渡した（claim した）Chrome タブを Playwright のターゲットとして見せる基本の流れ。
  // Target.setAutoAttach の後に registerTab すると、tabs.attach を送り、Playwright へ
  // Target.attachedToTarget（sessionId: pw-tab-1、既定コンテキスト qwen-default-context）を通知する。
  // 以後 pw-tab-1 宛てのコマンドは tabId 7 の cdp.send に変換され、結果がそのまま返る。
  it('maps a claimed Chrome tab to a Playwright target session', async () => {
    const bridge = new FakeBridge();
    const transport = new QwenPlaywrightTransport(bridge);
    const messages: object[] = [];
    transport.onmessage = (message) => messages.push(message);

    transport.send({
      id: 1,
      method: 'Target.setAutoAttach',
      params: { autoAttach: true, flatten: true },
    });
    await vi.waitFor(() =>
      expect(messages).toContainEqual({ id: 1, result: {} }),
    );

    await expect(transport.registerTab(7)).resolves.toBe('target-7');
    expect(bridge.calls).toContainEqual({
      method: 'tabs.attach',
      params: { tabId: 7 },
    });
    expect(messages).toContainEqual({
      method: 'Target.attachedToTarget',
      params: {
        sessionId: 'pw-tab-1',
        targetInfo: {
          targetId: 'target-7',
          type: 'page',
          title: 'Example',
          url: 'https://example.com/',
          attached: true,
          browserContextId: 'qwen-default-context',
        },
        waitingForDebugger: false,
      },
    });

    transport.send({
      id: 2,
      sessionId: 'pw-tab-1',
      method: 'Runtime.evaluate',
      params: { expression: '6 * 7' },
    });
    await vi.waitFor(() =>
      expect(messages).toContainEqual({
        id: 2,
        sessionId: 'pw-tab-1',
        result: { result: { value: 42 } },
      }),
    );
    expect(bridge.calls).toContainEqual({
      method: 'cdp.send',
      params: {
        tabId: 7,
        method: 'Runtime.evaluate',
        params: { expression: '6 * 7' },
      },
    });
  });

  // 【補足】タブのイベント（Page.loadEventFired）が pw-tab-1 のセッション付きで転送されること、
  // Page.downloadWillBegin はブラウザレベルの Browser.downloadWillBegin に読み替えられること、
  // ブリッジ切断時に onclose が「Chrome extension disconnected」で呼ばれることを確認する。
  it('forwards tab events and closes when Native Messaging disconnects', async () => {
    const bridge = new FakeBridge();
    const transport = new QwenPlaywrightTransport(bridge);
    const messages: object[] = [];
    const onclose = vi.fn();
    transport.onmessage = (message) => messages.push(message);
    transport.onclose = onclose;
    transport.send({ id: 1, method: 'Target.setAutoAttach', params: {} });
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    await transport.registerTab(7);

    bridge.emit({
      type: 'event',
      tabId: 7,
      method: 'Page.loadEventFired',
      params: { timestamp: 1 },
    });
    expect(messages.at(-1)).toEqual({
      sessionId: 'pw-tab-1',
      method: 'Page.loadEventFired',
      params: { timestamp: 1 },
    });

    bridge.emit({
      type: 'event',
      tabId: 7,
      method: 'Page.downloadWillBegin',
      params: {
        frameId: 'target-7',
        guid: 'download-1',
        suggestedFilename: 'fixture.txt',
        url: 'https://example.com/fixture.txt',
      },
    });
    expect(messages.at(-1)).toEqual({
      method: 'Browser.downloadWillBegin',
      params: {
        frameId: 'target-7',
        guid: 'download-1',
        suggestedFilename: 'fixture.txt',
        url: 'https://example.com/fixture.txt',
      },
    });

    bridge.disconnect();
    expect(onclose).toHaveBeenCalledWith('Chrome extension disconnected');
  });

  // 【補足】タブ内の子ターゲット（iframe）のセッション child-1 について、
  // コマンドは tabId と sessionId を付けて転送され、拡張機能独自の qwenBrowser.sessionDetached
  // イベントは CDP 標準の Target.detachedFromTarget（親セッション pw-tab-1 上）に変換されることを確認する。
  it('maps child target sessions and their detach lifecycle', async () => {
    const bridge = new FakeBridge();
    const transport = new QwenPlaywrightTransport(bridge);
    const messages: object[] = [];
    transport.onmessage = (message) => messages.push(message);
    transport.send({ id: 1, method: 'Target.setAutoAttach', params: {} });
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    await transport.registerTab(7);

    bridge.emit({
      type: 'event',
      tabId: 7,
      method: 'Target.attachedToTarget',
      params: {
        sessionId: 'child-1',
        targetInfo: {
          targetId: 'frame-1',
          type: 'iframe',
          title: '',
          url: 'https://example.com/frame',
        },
        waitingForDebugger: false,
      },
    });
    transport.send({
      id: 2,
      sessionId: 'child-1',
      method: 'Runtime.evaluate',
      params: { expression: '6 * 7' },
    });
    await vi.waitFor(() =>
      expect(bridge.calls).toContainEqual({
        method: 'cdp.send',
        params: {
          tabId: 7,
          sessionId: 'child-1',
          method: 'Runtime.evaluate',
          params: { expression: '6 * 7' },
        },
      }),
    );

    bridge.emit({
      type: 'event',
      tabId: 7,
      sessionId: 'child-1',
      method: 'qwenBrowser.sessionDetached',
      params: { reason: 'target_closed' },
    });
    expect(messages.at(-1)).toEqual({
      sessionId: 'pw-tab-1',
      method: 'Target.detachedFromTarget',
      params: { sessionId: 'child-1', targetId: 'frame-1' },
    });
  });

  // 【補足】子ターゲットの targetInfo に必須項目（type, title, url）が欠けている場合、
  // 不正な情報として理由付きでトランスポートを閉じ、登録済みタブを 1 回だけ解放することを確認する。
  it('closes when Chrome reports malformed child target information', async () => {
    const bridge = new FakeBridge();
    const transport = new QwenPlaywrightTransport(bridge);
    const onclose = vi.fn();
    transport.onclose = onclose;
    await transport.registerTab(7);

    bridge.emit({
      type: 'event',
      tabId: 7,
      method: 'Target.attachedToTarget',
      params: {
        sessionId: 'child-1',
        targetInfo: { targetId: 'frame-1' },
        waitingForDebugger: false,
      },
    });

    await vi.waitFor(() =>
      expect(onclose).toHaveBeenCalledWith(
        'Chrome extension returned invalid target information',
      ),
    );
    await transport.close();
    expect(
      bridge.calls.filter((call) => call.method === 'tabs.detach'),
    ).toEqual([{ method: 'tabs.detach', params: { tabId: 7 } }]);
  });
});

// 【補足】外部から resolve できる Promise を作るヘルパー（Java の CompletableFuture に近い）。
// `let resolve!:` の `!` は「代入前に使わない」とコンパイラに伝える明確な代入アサーション。
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
