/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: cdp-bridge.ts（Chrome 拡張側の CDP トンネル）のテスト。
// デーモンから WebSocket 経由で届く `cdp_*` フレーム（JSON メッセージ）を handleCdpFrame() に渡し、
// chrome.debugger API の呼び出しと、send コールバックでデーモンへ返す応答フレームを検証する。
//   cdp_attach → chrome.debugger.attach → cdp_attached（URL・タイトル付き）
//   cdp_command → chrome.debugger.sendCommand → cdp_result（成功時 result / 失敗時 error）
//   デバッガイベント → cdp_event、デバッガのデタッチ → cdp_detach
// ブラウザ外（Node.js）で動かすため、グローバルの `chrome` オブジェクトを偽物（harness）に置き換えている。

// 【補足】テストから操作・観測したい偽 chrome API の部品。ReturnType<typeof vi.fn> は「vi.fn() が返すモック関数の型」。
// debuggerEventListeners / debuggerDetachListeners には、cdp-bridge が addListener で登録したリスナーが溜まり、
// テストから直接呼び出して Chrome のイベント発火を模擬できる。
interface ChromeHarness {
  attach: ReturnType<typeof vi.fn>;
  detach: ReturnType<typeof vi.fn>;
  sendCommand: ReturnType<typeof vi.fn>;
  debuggerEventListeners: Array<
    (source: chrome.debugger.Debuggee, method: string, params?: object) => void
  >;
  debuggerDetachListeners: Array<
    (source: chrome.debugger.Debuggee, reason: string) => void
  >;
}

// 【補足】偽の chrome API を globalThis.chrome に設定する。
// - attach: 通常は即座にコールバック（アタッチ成功）。deferAttach: true なら完了を保留し、finishAttach() で後から完了させる
//   （「アタッチ処理中にシャットダウンされた」競合状態の再現用）
// - sendCommand: 既定で { value: 'ok' } を返す
// - tabs.query/get: アクティブタブとして id=7 のタブを返す
// - runtime.lastError: Chrome 拡張 API はコールバック呼び出し中だけ lastError にエラーを設定する慣習がある
function installChromeHarness(options?: {
  deferAttach?: boolean;
}): ChromeHarness & { finishAttach(): void } {
  let attachCallback: (() => void) | undefined;
  const debuggerEventListeners: ChromeHarness['debuggerEventListeners'] = [];
  const debuggerDetachListeners: ChromeHarness['debuggerDetachListeners'] = [];
  const attach = vi.fn(
    (
      _target: chrome.debugger.Debuggee,
      _version: string,
      callback: () => void,
    ) => {
      if (options?.deferAttach) attachCallback = callback;
      else callback();
    },
  );
  const detach = vi.fn(
    (_target: chrome.debugger.Debuggee, callback?: () => void) => callback?.(),
  );
  const sendCommand = vi.fn(
    (
      _target: chrome.debugger.Debuggee,
      _method: string,
      _params: object,
      callback: (result?: object) => void,
    ) => callback({ value: 'ok' }),
  );

  globalThis.chrome = {
    debugger: {
      attach,
      detach,
      sendCommand,
      onEvent: {
        addListener: vi.fn((listener) => debuggerEventListeners.push(listener)),
        removeListener: vi.fn(),
      },
      onDetach: {
        addListener: vi.fn((listener) =>
          debuggerDetachListeners.push(listener),
        ),
        removeListener: vi.fn(),
      },
    },
    tabs: {
      query: vi.fn().mockResolvedValue([{ id: 7 }]),
      get: vi.fn().mockResolvedValue({
        id: 7,
        url: 'https://example.test',
        title: 'Page',
      }),
    },
    runtime: {
      getPlatformInfo: vi.fn((callback) => callback({ os: 'mac' })),
      lastError: undefined as chrome.runtime.LastError | undefined,
    },
  } as unknown as typeof chrome;

  return {
    attach,
    detach,
    sendCommand,
    debuggerEventListeners,
    debuggerDetachListeners,
    finishAttach() {
      attachCallback?.();
    },
  };
}

// 【補足】cdp-bridge.ts はモジュールレベルに状態（アタッチ中のタブ等）を持つので、
// vi.resetModules() でモジュールキャッシュを消してから動的 import し、テストごとに新しい状態で読み込む。
// frame() は任意のオブジェクトを handleCdpFrame の引数型に合わせるための型変換用ヘルパー。
async function loadBridge() {
  vi.resetModules();
  return import('./cdp-bridge.js');
}

function frame(value: Record<string, unknown>): { type?: unknown } {
  return value;
}

// 【補足】各テストで偽タイマーを有効にし、cdp-bridge のログ出力（console.log）を黙らせる。
describe('CDP bridge', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // 【補足】cdp_attach でアクティブタブ（id 7）に CDP バージョン '1.3' でアタッチし、
  // 同じ id を持つ cdp_attached でタブの URL とタイトルを返すことを確認する。
  // vi.waitFor は条件が満たされるまで繰り返し評価する（内部の非同期処理の完了待ち）。
  it('attaches the active tab and returns its metadata', async () => {
    const chromeHarness = installChromeHarness();
    const bridge = await loadBridge();
    const send = vi.fn();

    bridge.handleCdpFrame(frame({ type: 'cdp_attach', id: 1 }), send);

    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith({
        type: 'cdp_attached',
        id: 1,
        url: 'https://example.test',
        title: 'Page',
      }),
    );
    expect(chromeHarness.attach).toHaveBeenCalledWith(
      { tabId: 7 },
      '1.3',
      expect.any(Function),
    );

    bridge.shutdownCdpBridge();
  });

  // 【補足】アタッチ後の cdp_command が、アタッチ済みタブに対する chrome.debugger.sendCommand に変換され、
  // 結果が同じ id の cdp_result として返ることを確認する（id でリクエストと応答を対応付ける）。
  it('forwards commands to the attached tab', async () => {
    const chromeHarness = installChromeHarness();
    const bridge = await loadBridge();
    const send = vi.fn();

    bridge.handleCdpFrame(frame({ type: 'cdp_attach', id: 1 }), send);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    bridge.handleCdpFrame(
      frame({
        type: 'cdp_command',
        id: 2,
        method: 'Runtime.evaluate',
        params: { expression: 'document.title' },
      }),
      send,
    );

    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith({
        type: 'cdp_result',
        id: 2,
        result: { value: 'ok' },
      }),
    );
    expect(chromeHarness.sendCommand).toHaveBeenCalledWith(
      { tabId: 7 },
      'Runtime.evaluate',
      { expression: 'document.title' },
      expect.any(Function),
    );

    bridge.shutdownCdpBridge();
  });

  // 【補足】ユーザーが Chrome のデバッグ中バーで「キャンセル」した等で Chrome 側からデタッチされたとき、
  // デーモンへ理由付きの cdp_detach を通知すること（デーモンが接続切れを知るため）。
  it('notifies the daemon when Chrome detaches the debugger', async () => {
    const chromeHarness = installChromeHarness();
    const bridge = await loadBridge();
    const send = vi.fn();

    bridge.handleCdpFrame(frame({ type: 'cdp_attach', id: 1 }), send);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    chromeHarness.debuggerDetachListeners[0]?.(
      { tabId: 7 },
      'canceled_by_user',
    );

    expect(send).toHaveBeenCalledWith({
      type: 'cdp_detach',
      reason: 'canceled_by_user',
    });
  });

  // 【補足】競合状態の検証: アタッチ処理中に shutdownCdpBridge() が呼ばれ、その後でアタッチが完了した場合、
  // 遅れて成立したアタッチを即座に detach（解放）し、デーモンにはエラー付き cdp_attached を返すこと。
  // これが無いと、誰も使わないデバッガ接続がタブに残り、Chrome の「デバッグ中」表示が消えなくなる。
  it('releases an attachment that finishes after shutdown', async () => {
    const chromeHarness = installChromeHarness({ deferAttach: true });
    const bridge = await loadBridge();
    const send = vi.fn();

    bridge.handleCdpFrame(frame({ type: 'cdp_attach', id: 1 }), send);
    await vi.waitFor(() => expect(chromeHarness.attach).toHaveBeenCalledOnce());
    bridge.shutdownCdpBridge();
    chromeHarness.finishAttach();

    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith({
        type: 'cdp_attached',
        id: 1,
        error: { message: 'released during attach' },
      }),
    );
    expect(chromeHarness.detach).toHaveBeenCalledWith({ tabId: 7 });
  });

  // 【補足】以下 2 つは CDP イベント転送の検証。アタッチ中のタブ（id 7）からのイベントは cdp_event として転送し、
  // 他のタブ（id 999）からのイベントは無視する（別タブの情報をデーモンへ漏らさないため）。
  it('forwards debugger events for the attached tab', async () => {
    const chromeHarness = installChromeHarness();
    const bridge = await loadBridge();
    const send = vi.fn();

    bridge.handleCdpFrame(frame({ type: 'cdp_attach', id: 1 }), send);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    chromeHarness.debuggerEventListeners[0]?.(
      { tabId: 7 },
      'Runtime.consoleAPICalled',
      { type: 'log' },
    );

    expect(send).toHaveBeenCalledWith({
      type: 'cdp_event',
      method: 'Runtime.consoleAPICalled',
      params: { type: 'log' },
    });
  });

  it('ignores debugger events from a different tab', async () => {
    const chromeHarness = installChromeHarness();
    const bridge = await loadBridge();
    const send = vi.fn();

    bridge.handleCdpFrame(frame({ type: 'cdp_attach', id: 1 }), send);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    chromeHarness.debuggerEventListeners[0]?.(
      { tabId: 999 },
      'Runtime.consoleAPICalled',
      { type: 'log' },
    );

    expect(send).toHaveBeenCalledTimes(1);
  });

  // 【補足】sendCommand のコールバック中に chrome.runtime.lastError が設定されている（＝コマンド失敗）場合、
  // JSON-RPC 風のエラーコード -32000 とメッセージを持つ cdp_result を返すことを確認する。
  // モックはコールバック呼び出しの間だけ lastError を設定し、直後に消す（実際の Chrome の挙動を模倣）。
  it('rejects a CDP command when chrome.runtime.lastError is set', async () => {
    const chromeHarness = installChromeHarness();
    chromeHarness.sendCommand.mockImplementation(
      (
        _target: chrome.debugger.Debuggee,
        _method: string,
        _params: object,
        callback: (result?: object) => void,
      ) => {
        (chrome.runtime as { lastError: unknown }).lastError = {
          message: 'No tab with id: 7',
        };
        callback(undefined);
        (chrome.runtime as { lastError: unknown }).lastError = undefined;
      },
    );
    const bridge = await loadBridge();
    const send = vi.fn();

    bridge.handleCdpFrame(frame({ type: 'cdp_attach', id: 1 }), send);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    bridge.handleCdpFrame(
      frame({
        type: 'cdp_command',
        id: 2,
        method: 'Runtime.evaluate',
        params: { expression: '1' },
      }),
      send,
    );

    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith({
        type: 'cdp_result',
        id: 2,
        error: { code: -32000, message: 'No tab with id: 7' },
      }),
    );
  });
});
