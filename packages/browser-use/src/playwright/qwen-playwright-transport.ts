/**
 * Copyright (c) Microsoft Corporation.
 * Licensed under the Apache License, Version 2.0.
 *
 * Adapted from Playwright's cdpRelayV2.ts at revision
 * 350d24a344b07543fdc4014339a7871fd1c1b227.
 */

// 【補足】このファイルの役割: Playwright の connectOverCDP に渡す独自トランスポート
// （ConnectOverCDPTransport）を実装する。通常の Playwright は WebSocket で Chrome の CDP
// （Chrome DevTools Protocol）に直接つなぐが、ここでは CDP メッセージを Chrome 拡張機能ブリッジ
// （ChromeBridge: Native Messaging 経由）に中継する。
// - Playwright → send(): CDP コマンドを受け取り、ブラウザ全体レベルのコマンドは BrowserModel で
//   擬似応答し、タブ単位のコマンドはブリッジの 'cdp.send' へ転送する
// - ブリッジのイベント → BrowserModel.onBridgeEvent → emit() → Playwright の onmessage
// 呼び出し元: playwright-session.ts（new QwenPlaywrightTransport(bridge) と
// playwrightTransportAdapter() で chromium.connectOverCDP に渡す）。
// 拡張機能経由ではブラウザ全体の CDP にアクセスできないため、Playwright が期待するブラウザ
// レベルのやり取りをこの層で模倣している。
import { platform } from 'node:os';
import { runInThisContext } from 'node:vm';

import type { ConnectOverCDPTransport } from 'playwright-core';

import type { ChromeBridge } from '../bridge/index.js';
import { BrowserModel, type CdpMessage } from './browser-model.js';

interface CdpCommand {
  id: number;
  sessionId?: string;
  method: string;
  params?: Record<string, unknown>;
}

// 【補足】onmessage / onclose は Playwright 側が代入するコールバック（イベントハンドラー）。
// コンストラクタでブリッジのイベント購読と接続状態の監視を登録し、解除関数を保持しておく。
export class QwenPlaywrightTransport implements ConnectOverCDPTransport {
  onmessage: ((message: object) => void) | undefined;
  onclose: ((reason?: string) => void) | undefined;

  private readonly model: BrowserModel;
  private readonly removeEventListener: () => void;
  private readonly removeConnectionListener: () => void;
  private closed = false;

  constructor(bridge: ChromeBridge) {
    this.model = new BrowserModel(bridge);
    this.model.connect((message) => this.emit(message));
    this.removeEventListener = bridge.onEvent((event) => {
      // The screenshot runtime owns these frames. Playwright otherwise ACKs
      // them even when no Playwright video recording is active.
      // これらのフレームはスクリーンショット用ランタイムが扱う。ここで止めないと、Playwright の
      // 動画録画が動いていなくても Playwright がそれらに ACK（受信確認）を返してしまう。
      if (
        event.method === 'Page.screencastFrame' ||
        event.method === 'Page.screencastVisibilityChanged'
      )
        return;
      void this.model.onBridgeEvent(event).catch((error: unknown) => {
        this.closeWithReason(
          error instanceof Error
            ? error.message
            : 'Chrome target attachment failed',
        );
      });
    });
    this.removeConnectionListener = bridge.onConnectionChange((connected) => {
      if (!connected) this.closeWithReason('Chrome extension disconnected');
    });
  }

  open(): void {}

  // 【補足】Playwright からの CDP コマンドを受け取る。同期メソッドだが処理は非同期で行い
  // （`void` で Promise を意図的に待たない）、完了時に同じ id（と sessionId）の応答を emit する。
  // コマンド形式が不正ならトランスポート全体を閉じる。
  send(message: object): void {
    if (this.closed) return;
    let request: CdpCommand;
    try {
      request = command(message);
    } catch (error) {
      this.closeWithReason(
        error instanceof Error ? error.message : 'Invalid CDP command',
      );
      return;
    }
    const response = {
      id: request.id,
      ...(request.sessionId === undefined
        ? {}
        : { sessionId: request.sessionId }),
    };
    void this.handle(request).then(
      (result) => this.emit({ ...response, result }),
      (error: unknown) =>
        this.emit({
          ...response,
          error: {
            // Playwright swallows an orphan error response (its callback is
            // gone, e.g. after a target crash) only when it carries this
            // code; without it the response trips an internal assert whose
            // rejection would tear down the whole transport.
            // Playwright は、コールバックが既に無い孤立したエラー応答（例: ターゲットの
            // クラッシュ後）を、このコードが付いているときだけ黙って捨てる。付いていないと
            // 内部の assert に引っかかり、その reject がトランスポート全体を落としてしまう。
            code: -32001,
            message:
              error instanceof Error
                ? error.message
                : 'Chrome extension operation failed',
          },
        }),
    );
  }

  close(): Promise<void> {
    return this.closeWithReason('Browser Use session closed');
  }

  // 【補足】Chrome のタブ ID を制御対象として登録し、CDP の targetId を返す
  // （playwright-session.ts がタブを Playwright の Page と対応付けるために使う）。
  async registerTab(tabId: number): Promise<string> {
    const info = await this.model.registerTab(tabId);
    return info.targetId;
  }

  async unregisterTab(tabId: number): Promise<void> {
    await this.model.unregisterTab(tabId);
  }

  // 【補足】CDP コマンドの振り分け。sessionId なし＝ブラウザ全体（root）レベルのコマンドで、
  // ここで擬似的に応答する（未対応ならエラー）。sessionId ありはタブ/子ターゲット向けとして
  // BrowserModel.sendCommand でブリッジへ転送する。Target.* はセッションの親子関係の管理用。
  private async handle(message: CdpCommand): Promise<unknown> {
    const params = message.params ?? {};
    switch (message.method) {
      case 'Browser.getVersion':
        // Playwright derives its keyboard editing commands and feature gates
        // from these strings: a non-numeric product version parses to NaN,
        // and a platform-less userAgent registers as Linux on every host.
        // The bridge drives this machine's Chrome, so report the host
        // platform and a Chrome version the pinned Playwright supports.
        // Playwright はキーボードの編集コマンドや機能ゲートをこれらの文字列から導出する:
        // 数値でない product のバージョンは NaN に解析され、プラットフォーム情報のない
        // userAgent はどのホストでも Linux として扱われる。ブリッジはこのマシンの Chrome を
        // 操作するので、ホストのプラットフォームと、固定版 Playwright が対応する Chrome
        // バージョンを報告する。
        return {
          protocolVersion: '1.3',
          product: 'Chrome/151.0.0.0',
          userAgent: `Mozilla/5.0 (${hostUserAgentPlatform()}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36`,
          jsVersion: '',
        };
      case 'Browser.setDownloadBehavior':
        return {};
      case 'Target.attachToBrowserTarget':
        if (message.sessionId !== undefined)
          throw new Error('Target.attachToBrowserTarget requires root session');
        return this.model.attachToBrowserTarget();
      case 'Target.attachToTarget': {
        const parentSessionId = requiredSessionId(message);
        if (this.model.isBrowserSession(parentSessionId))
          return this.model.attachToTarget(
            parentSessionId,
            string(params.targetId, 'targetId'),
          );
        return await this.model.sendCommand(
          parentSessionId,
          message.method,
          params,
        );
      }
      case 'Target.detachFromTarget': {
        const parentSessionId = requiredSessionId(message);
        if (!this.model.isBrowserSession(parentSessionId))
          return await this.model.sendCommand(
            parentSessionId,
            message.method,
            params,
          );
        this.model.detachFromTarget(
          parentSessionId,
          string(params.sessionId, 'sessionId'),
        );
        return {};
      }
      case 'Target.setAutoAttach':
        if (message.sessionId !== undefined)
          return await this.model.sendCommand(
            message.sessionId,
            message.method,
            params,
          );
        return {};
      case 'Target.getTargetInfo':
        return { targetInfo: this.model.getTargetInfo(message.sessionId) };
      default:
        if (message.sessionId === undefined)
          throw new Error(
            `Unsupported browser-level CDP command: ${message.method}`,
          );
        return await this.model.sendCommand(
          message.sessionId,
          message.method,
          params,
        );
    }
  }

  // 【補足】Playwright へメッセージを渡す。onmessage が同期で throw しても、返した Promise が
  // reject しても、どちらもトランスポートを閉じる理由として扱う。
  private emit(message: CdpMessage): void {
    if (this.closed) return;
    const failed = (error: unknown) =>
      this.closeWithReason(
        error instanceof Error
          ? error.message
          : 'Playwright rejected a CDP message',
      );
    try {
      void Promise.resolve(this.onmessage?.(message)).catch(failed);
    } catch (error) {
      void failed(error);
    }
  }

  // 【補足】一度だけ実行されるクローズ処理（2 回目以降はモデルのクローズ Promise を返すだけ）。
  // イベント購読を解除し、BrowserModel に後片付け（タブのデタッチ）を開始させ、
  // Playwright に onclose で理由を通知する。
  private closeWithReason(reason: string): Promise<void> {
    if (this.closed) return this.model.close();
    this.closed = true;
    this.removeEventListener();
    this.removeConnectionListener();
    const cleanup = this.model.close();
    this.onclose?.(reason);
    return cleanup;
  }
}

export function playwrightTransportAdapter(
  transport: ConnectOverCDPTransport,
): ConnectOverCDPTransport {
  // Playwright validates custom transports with its host-realm Object. The SDK
  // itself runs in the Node REPL VM, so give Playwright a host-realm facade.
  //
  // 日本語
  // Playwright は独自トランスポートを、ホスト側レルム（realm）の Object を使って検証する。
  // SDK 自体は Node REPL の VM（別レルム）内で動くので、Playwright にはホスト側レルムで作った
  // ファサード（窓口）オブジェクトを渡す。
  // 【補足】レルムが違うと Object コンストラクタが別物になり、instanceof や
  // プロトタイプ比較が失敗する。runInThisContext('({})') はホスト側のコンテキストで空オブジェクトを
  // 作り、defineProperties で各メソッド/プロパティを実体（transport）へ委譲させている。
  const adapter = runInThisContext('({})') as ConnectOverCDPTransport;
  Object.defineProperties(adapter, {
    open: { value: () => transport.open?.() },
    send: { value: (message: object) => transport.send(message) },
    close: { value: () => transport.close() },
    onmessage: {
      get: () => transport.onmessage,
      set: (listener: ((message: object) => void) | undefined) => {
        transport.onmessage = listener;
      },
    },
    onclose: {
      get: () => transport.onclose,
      set: (listener: ((reason?: string) => void) | undefined) => {
        transport.onclose = listener;
      },
    },
  });
  return adapter;
}

// 【補足】Browser.getVersion の userAgent に埋め込む、ホスト OS 相当のプラットフォーム文字列。
function hostUserAgentPlatform(): string {
  switch (platform()) {
    case 'darwin':
      return 'Macintosh; Intel Mac OS X 15_0_0';
    case 'win32':
      return 'Windows NT 10.0; Win64; x64';
    default:
      return 'X11; Linux x86_64';
  }
}

// 【補足】以下は受信値の最小限の検証ヘルパー（id/method の型、親 sessionId の必須、空でない文字列）。
function command(value: object): CdpCommand {
  const message = value as Partial<CdpCommand>;
  if (typeof message.id !== 'number' || typeof message.method !== 'string')
    throw new Error('Playwright sent an invalid CDP command');
  return message as CdpCommand;
}

function requiredSessionId(message: CdpCommand): string {
  if (message.sessionId === undefined)
    throw new Error(`${message.method} requires a parent session`);
  return message.sessionId;
}

function string(value: unknown, name: string): string {
  if (typeof value !== 'string' || value === '')
    throw new Error(`Missing CDP ${name}`);
  return value;
}
