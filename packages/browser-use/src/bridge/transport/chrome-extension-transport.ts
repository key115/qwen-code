/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { connect, type Socket } from 'node:net';
import { randomUUID } from 'node:crypto';
import { clearTimeout, setTimeout } from 'node:timers';
import {
  CDP_REQUEST_TIMEOUT_MS,
  CHROME_BRIDGE_PROTOCOL_VERSION,
  CHROME_EXTENSION_IDS,
  CHROME_WEB_STORE_URL,
  defaultChromeBridgeSocketPath,
  type BridgeEvent,
  type BridgeHello,
  type BridgeResponse,
} from '../protocol.js';
import {
  discoverChromeProfiles,
  type ChromeProfileDescriber,
  type ChromeProfileEndpoint,
} from '../discovery.js';
import { BrowserRuntimeError, type RuntimeErrorCode } from '../errors.js';
import { encodeFrame, FrameDecoder } from './framing.js';
import { verifySocketPeerPath } from '../socket-path.js';

// 【補足】このファイルの役割: SDK（Node REPL カーネル内の Browser Use ランタイム）側から
// Native Host へ接続し、Chrome 拡張とリクエスト／レスポンス・イベントをやり取りするクライアント実装。
// 主な利用者: src/runtime.ts（describeProfiles 付きで生成）、src/playwright/playwright-runtime.ts
// （options.bridge 未指定時に生成）、Playwright の独自トランスポート（qwen-playwright-transport.ts）は
// ChromeBridge インターフェース経由で cdp.send を呼び、CDP コマンドをこの経路で送る。
// 主な機能:
//   - 発見（discovery.ts）で接続先 Host を選び、client.hello → hello で互換性を検証して接続
//   - id 付きリクエストの送信とタイムアウト管理（pending マップ）
//   - 拡張からの CDP イベントをリスナーへ配信、接続断の通知
//   - JavaScript ダイアログ表示時に、応答が返らなくなる入力系 CDP コマンドを解放する特別処理

// 【補足】イベント購読と接続状態の購読に使うコールバック型。
export type BridgeEventListener = (event: BridgeEvent) => void;
export type BridgeConnectionListener = (connected: boolean) => void;

// 【補足】ブリッジの抽象インターフェース。Playwright 層はこの型だけに依存するので、テストでは
// 偽実装を差し込める。profiles / selectProfile は任意（`?`）で、複数プロファイル対応の実装だけが持つ。
export interface ChromeBridge {
  profiles?(): Promise<ChromeProfileEndpoint[]>;
  selectProfile?(id: string): void;
  start(): Promise<void>;
  isConnected(): boolean;
  request(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown>;
  /** Subscribe to events pushed by the extension; returns an unsubscribe function. （拡張から push されるイベントを購読する。戻り値は購読解除関数） */
  onEvent(listener: BridgeEventListener): () => void;
  /** Observe validated connection loss/recovery so stateful clients can fail closed. （検証済み接続の切断・回復を監視し、状態を持つクライアントが安全側（fail closed）に倒れられるようにする） */
  onConnectionChange(listener: BridgeConnectionListener): () => void;
  stop(): Promise<void>;
}

export interface ChromeExtensionTransportOptions {
  socketPath?: string;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  /** Names profiles and identifies Chrome's last-used one; best effort. （プロファイルに名前を付け、Chrome が最後に使ったものを特定する。ベストエフォート） */
  describeProfiles?: ChromeProfileDescriber;
}

// 【補足】応答待ちリクエスト。inputTarget は入力系 CDP コマンド（マウス・キー・テキスト入力）の
// 送信先タブ／セッションで、ダイアログ表示時に解放すべき要求を見分けるために記録する。
interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
  inputTarget?: { tabId: number; sessionId?: string };
}

// 【補足】ChromeBridge の実装クラス。
// explicitSocketPath=true（オプションか環境変数でソケットが明示された）なら発見機構を使わず
// そのソケットへ直接つなぐ。既定のタイムアウト: 接続 35 秒（拡張が 30 秒周期で Host を再接続するため
// それより長くする【推測】）、リクエスト 30 秒（cdp.send は 130 秒）。
export class ChromeExtensionTransport implements ChromeBridge {
  socketPath: string;
  private readonly explicitSocketPath: boolean;

  private readonly connectTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly describeProfiles: ChromeProfileDescriber | undefined;
  private socket: Socket | undefined;
  private hello: BridgeHello | undefined;
  private selectedExtensionInstanceId: string | undefined;
  // Requested by selectProfile; becomes the binding only once a Host answers.
  // selectProfile で要求されたプロファイル。Host が応答して初めて確定した結びつき（selected）になる。
  private requestedExtensionInstanceId: string | undefined;
  private startPromise: Promise<void> | undefined;
  private stopPromise: Promise<void> | undefined;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly eventListeners = new Set<BridgeEventListener>();
  private readonly connectionListeners = new Set<BridgeConnectionListener>();
  constructor(options: ChromeExtensionTransportOptions = {}) {
    this.socketPath = options.socketPath ?? defaultChromeBridgeSocketPath();
    this.explicitSocketPath = Boolean(
      options.socketPath ?? process.env['QWEN_BROWSER_USE_SOCKET_PATH']?.trim(),
    );
    this.connectTimeoutMs = options.connectTimeoutMs ?? 35_000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.describeProfiles = options.describeProfiles;
  }

  // 【補足】接続を開始する。stop 中ならその完了を待ち、接続済みなら何もしない。
  // `??=` で進行中の startPromise を共有し、同時に何度呼ばれても接続処理は 1 本だけ走る。
  // 終わったら（成功・失敗とも）startPromise をクリアして、次回は再試行できるようにする。
  async start(): Promise<void> {
    if (this.stopPromise !== undefined) await this.stopPromise;
    if (this.isConnected()) return;
    const attempt = (this.startPromise ??= this.startInternal());
    try {
      return await attempt;
    } finally {
      if (this.startPromise === attempt) this.startPromise = undefined;
    }
  }

  isConnected(): boolean {
    return (
      this.socket !== undefined &&
      !this.socket.destroyed &&
      this.hello !== undefined
    );
  }

  onEvent(listener: BridgeEventListener): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  onConnectionChange(listener: BridgeConnectionListener): () => void {
    this.connectionListeners.add(listener);
    return () => {
      this.connectionListeners.delete(listener);
    };
  }

  async request(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<unknown> {
    if (this.stopPromise !== undefined) throw disconnectedError();
    return await this.sendRequest(method, params, timeoutMs);
  }

  // 【補足】リクエストを 1 件送る。手順:
  //   1. タイムアウト予算を決める（明示値 → cdp.send なら 130 秒 → 既定 30 秒）
  //   2. UUID の id でフレームを作り、pending に resolve/reject/timer を登録
  //   3. ソケットに書き込み、応答（handleMessage）かタイムアウトか切断（disconnect）で確定させる
  // 入力系 CDP コマンドなら inputTarget を記録する（条件付きスプレッドで必要なときだけ付与）。
  private async sendRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown> {
    // A CDP command carries an operation deadline up to the 120s schema
    // ceiling, so its default response budget must outlive that and let the
    // caller's own deadline report first.
    // CDP コマンドは最大 120 秒（スキーマの上限）の操作期限を伴うため、既定の応答待ち時間は
    // それより長くし、呼び出し側自身の期限切れが先に報告されるようにする。
    const budget =
      timeoutMs ??
      (method === 'cdp.send' ? CDP_REQUEST_TIMEOUT_MS : this.requestTimeoutMs);
    const socket = this.socket;
    if (socket === undefined || socket.destroyed) {
      throw disconnectedError();
    }

    const id = randomUUID();
    const frame = encodeFrame({
      type: 'request',
      browserSessionId: this.hello?.browserSessionId,
      id,
      method,
      params,
    });
    const response = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new BrowserRuntimeError(
            'OPERATION_TIMEOUT',
            `Chrome bridge request timed out: ${method}`,
          ),
        );
      }, budget);
      this.pending.set(id, {
        resolve,
        reject,
        timer,
        ...(method === 'cdp.send' &&
        typeof params.tabId === 'number' &&
        (params.sessionId === undefined ||
          typeof params.sessionId === 'string') &&
        (params.method === 'Input.dispatchMouseEvent' ||
          params.method === 'Input.dispatchKeyEvent' ||
          params.method === 'Input.insertText')
          ? {
              inputTarget: {
                tabId: params.tabId,
                ...(typeof params.sessionId === 'string'
                  ? { sessionId: params.sessionId }
                  : {}),
              },
            }
          : {}),
      });
    });
    try {
      socket.write(frame);
    } catch (error) {
      const pending = this.pending.get(id);
      if (pending !== undefined) clearTimeout(pending.timer);
      this.pending.delete(id);
      throw error;
    }
    return await response;
  }

  // 【補足】停止。start と同じく進行中の stopPromise を共有して冪等にする。
  // 進行中の start があれば、その完了を待ってから切断する（stopInternal）。
  async stop(): Promise<void> {
    const attempt = (this.stopPromise ??= this.stopInternal(this.startPromise));
    try {
      return await attempt;
    } finally {
      if (this.stopPromise === attempt) this.stopPromise = undefined;
    }
  }

  // 【補足】接続可能な Chrome プロファイル一覧を返す（SDK のブラウザー選択に使われる）。
  // 発見モードでは互換 Host が現れるまで最大 connectTimeoutMs ポーリングし、期限までに互換 Host が
  // 無く非互換だけあれば版不一致エラー、何も無ければ空配列。
  // 明示ソケットモードでは実際に接続して得た hello から 1 件だけ組み立てる（pid は不明なので 0）。
  async profiles(): Promise<ChromeProfileEndpoint[]> {
    if (!this.explicitSocketPath) {
      // The extension reconnects its Host on a 30s alarm, so an empty
      // snapshot does not mean that no browser exists.
      // 拡張は 30 秒周期のアラームで Host を再接続するため、空の一覧はブラウザーが
      // 存在しないことを意味しない（少し待てば現れうる）。
      const deadline = Date.now() + this.connectTimeoutMs;
      for (;;) {
        const profiles = await discoverChromeProfiles();
        const compatible = profiles.filter(isCompatible);
        if (compatible.length > 0) return await this.describe(compatible);
        if (Date.now() >= deadline) {
          if (profiles.length > 0) throw versionMismatch();
          return [];
        }
        await delay(Math.min(POLL_INTERVAL_MS, deadline - Date.now()));
      }
    }
    try {
      await this.start();
    } catch (error) {
      if (
        error instanceof BrowserRuntimeError &&
        error.code === 'BROWSER_DISCONNECTED'
      )
        return [];
      throw error;
    }
    return [
      {
        extensionInstanceId: this.hello!.extensionInstanceId,
        hostInstanceId: this.hello!.hostInstanceId!,
        protocolVersion: CHROME_BRIDGE_PROTOCOL_VERSION,
        extensionProtocolVersion: CHROME_BRIDGE_PROTOCOL_VERSION,
        socketPath: this.socketPath,
        pid: 0,
      },
    ];
  }

  // 【補足】接続先プロファイルを指定する。id は 'chrome'／'extension'（既定に任せる）か
  // 'chrome:<extensionInstanceId>'。一度あるプロファイルに結びついたランタイムは、
  // 別プロファイルへ切り替えられない（カーネルのリセットが必要）。
  selectProfile(id: string): void {
    if (id === 'chrome' || id === 'extension') return;
    if (!id.startsWith('chrome:') || id.length <= 7)
      throw new BrowserRuntimeError('NOT_FOUND', 'Unknown Chrome profile');
    const profile = id.slice(7);
    if (
      this.selectedExtensionInstanceId !== undefined &&
      this.selectedExtensionInstanceId !== profile
    )
      throw new BrowserRuntimeError(
        'INVALID_ARGUMENT',
        'This Browser Use runtime is already bound to another Chrome profile. To select a different profile, reset the Node REPL kernel and run the Browser Use setup again.',
      );
    if (this.selectedExtensionInstanceId === undefined)
      this.requestedExtensionInstanceId = profile;
  }

  private async startInternal(): Promise<void> {
    try {
      await this.connectWithinDeadline(
        this.selectedExtensionInstanceId ?? this.requestedExtensionInstanceId,
      );
    } finally {
      // A profile that never answered must not pin later selections.
      // 一度も応答しなかったプロファイルが、後の選択を固定してしまってはならない。
      this.requestedExtensionInstanceId = undefined;
    }
  }

  // 【補足】期限（connectTimeoutMs）内で接続を繰り返し試みる。
  // 各試行: 発見 → 接続先決定（wanted 指定があればそれ、無ければ defaultProfile）→ 互換性確認 →
  // ソケットの安全性確認 → connectHost。
  // 一時的なエラー（ENOENT/ECONNREFUSED/ECONNRESET/EPIPE や BrowserRuntimeError）は 100ms 待って再試行し、
  // それ以外の想定外エラーは TRANSPORT_UNAVAILABLE として即座に投げる。
  // 期限切れ時は、版不一致を見ていればそれを、無ければ BROWSER_DISCONNECTED を投げる。
  private async connectWithinDeadline(
    wanted: string | undefined,
  ): Promise<void> {
    const deadline = Date.now() + this.connectTimeoutMs;
    let lastError: unknown;
    let mismatch: BrowserRuntimeError | undefined;
    do {
      try {
        let endpoint: ChromeProfileEndpoint | undefined;
        if (!this.explicitSocketPath) {
          const profiles = await discoverChromeProfiles();
          endpoint =
            wanted === undefined
              ? await this.defaultProfile(profiles)
              : profiles.find(
                  (profile) => profile.extensionInstanceId === wanted,
                );
          if (endpoint === undefined) throw disconnectedError();
          if (!isCompatible(endpoint)) throw versionMismatch();
          this.socketPath = endpoint.socketPath;
        }
        await verifySocketPeerPath(this.socketPath);
        await this.connectHost(
          endpoint,
          wanted,
          Math.max(1, deadline - Date.now()),
        );
        return;
      } catch (error) {
        lastError = error;
        // A compatible Host may still appear, for example right after an
        // upgrade while another profile runs the previous extension, so a
        // mismatch is reported only once the wait is over.
        // 互換性のある Host が後から現れることがある（例: アップグレード直後で、別のプロファイルが
        // まだ旧版の拡張を動かしている）。そのため版不一致は待ち時間が終わってから報告する。
        if (
          error instanceof BrowserRuntimeError &&
          error.code === 'EXTENSION_VERSION_MISMATCH'
        )
          mismatch = error;
        const code = (error as NodeJS.ErrnoException).code;
        // ECONNRESET and EPIPE come from a Host that is shutting down; its
        // replacement publishes a new record.
        // ECONNRESET と EPIPE は終了処理中の Host から来る。その後継 Host が新しい記録を公開する。
        if (
          code !== 'ENOENT' &&
          code !== 'ECONNREFUSED' &&
          code !== 'ECONNRESET' &&
          code !== 'EPIPE' &&
          !(error instanceof BrowserRuntimeError)
        )
          throw new BrowserRuntimeError(
            'TRANSPORT_UNAVAILABLE',
            `Could not connect to the local Chrome Host: ${errorMessage(error)}`,
          );
      }
      if (Date.now() < deadline)
        await delay(Math.min(POLL_INTERVAL_MS, deadline - Date.now()));
    } while (Date.now() < deadline);
    if (mismatch !== undefined) throw mismatch;
    throw disconnectedError(disconnectedMessage(errorMessage(lastError)));
  }

  /**
   * Newest compatible Host by default; with several compatible profiles,
   * prefer the one Chrome last used, as a user would expect.
   *
   * 日本語
   * 既定では最も新しい互換 Host を選ぶ。互換プロファイルが複数ある場合は、ユーザーが期待するとおり
   * Chrome が最後に使ったものを優先する。
   * 【補足】discoverChromeProfiles() は新しい順に並べて返すので、compatible[0] が最新。
   * 互換が 1 つも無ければ profiles[0]（非互換）を返し、呼び出し側が版不一致として扱う。
   */
  private async defaultProfile(
    profiles: ChromeProfileEndpoint[],
  ): Promise<ChromeProfileEndpoint | undefined> {
    const compatible = profiles.filter(isCompatible);
    if (compatible.length > 1)
      return (
        (await this.describe(compatible)).find((profile) => profile.lastUsed) ??
        compatible[0]
      );
    return compatible[0] ?? profiles[0];
  }

  // 【補足】describeProfiles（任意）で表示名と lastUsed を付け足す。失敗しても空の Map として
  // 扱い、元の一覧をそのまま返す（ベストエフォート）。
  private async describe(
    profiles: ChromeProfileEndpoint[],
  ): Promise<ChromeProfileEndpoint[]> {
    if (this.describeProfiles === undefined || profiles.length === 0)
      return profiles;
    const described = await this.describeProfiles(
      profiles.map((profile) => profile.extensionInstanceId),
    ).catch(() => new Map<string, { name: string; lastUsed: boolean }>());
    return profiles.map((profile) => {
      const description = described.get(profile.extensionInstanceId);
      return description === undefined
        ? profile
        : {
            ...profile,
            profileName: description.name,
            lastUsed: description.lastUsed,
          };
    });
  }

  // 【補足】1 つの Host へ接続して握手（handshake）する。
  //   1. connect したら client.hello（版・希望する extensionInstanceId・hostInstanceId）を送る
  //   2. 最初の応答が hello で、拡張 ID・版・各 ID が期待どおりなら validated とし、
  //      this.socket / this.hello を確定して resolve（接続状態リスナーに true を通知）
  //   3. 以降のメッセージは自分の browserSessionId 宛のものだけ handleMessage へ渡す
  // 受信フレームは inbound キューに積み、drain() で順に処理する（下記の setImmediate 参照）。
  // close 時、確立済みの接続なら disconnect() で全 pending を BROWSER_DISCONNECTED で失敗させる。
  private async connectHost(
    endpoint: ChromeProfileEndpoint | undefined,
    wanted: string | undefined,
    timeoutMs: number,
  ): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const socket = connect(this.socketPath);
      const decoder = new FrameDecoder();
      const inbound: unknown[] = [];
      let validated = false;
      let draining = false;
      const timer = setTimeout(
        () => fail(disconnectedError('Chrome Host hello timed out')),
        timeoutMs,
      );
      const fail = (error: Error) => {
        clearTimeout(timer);
        socket.destroy();
        reject(error);
      };
      socket.once('connect', () =>
        socket.write(
          encodeFrame({
            type: 'client.hello',
            protocolVersion: CHROME_BRIDGE_PROTOCOL_VERSION,
            extensionInstanceId: wanted ?? endpoint?.extensionInstanceId,
            hostInstanceId: endpoint?.hostInstanceId,
          }),
        ),
      );
      const drain = (): void => {
        while (inbound.length > 0 && !socket.destroyed) {
          const message = inbound.shift();
          if (!isObject(message)) {
            fail(disconnectedError('Invalid Chrome Host message'));
            break;
          }
          if (!validated) {
            if (
              message.type === 'error' &&
              message.code === 'EXTENSION_VERSION_MISMATCH'
            ) {
              fail(versionMismatch());
              break;
            }
            if (
              message.type !== 'hello' ||
              !CHROME_EXTENSION_IDS.includes(message.extensionId as string) ||
              message.protocolVersion !== CHROME_BRIDGE_PROTOCOL_VERSION ||
              typeof message.extensionInstanceId !== 'string' ||
              !message.extensionInstanceId ||
              typeof message.hostInstanceId !== 'string' ||
              !message.hostInstanceId ||
              typeof message.browserSessionId !== 'string' ||
              !message.browserSessionId ||
              (wanted !== undefined &&
                wanted !== message.extensionInstanceId) ||
              (endpoint !== undefined &&
                (message.extensionInstanceId !== endpoint.extensionInstanceId ||
                  message.hostInstanceId !== endpoint.hostInstanceId))
            ) {
              fail(
                disconnectedError(
                  'Chrome Host profile or protocol did not match',
                ),
              );
              break;
            }
            validated = true;
            clearTimeout(timer);
            this.selectedExtensionInstanceId ??= message.extensionInstanceId;
            this.socket = socket;
            this.hello = message as unknown as BridgeHello;
            this.notifyConnectionChange(true);
            resolve();
            continue;
          }
          if (this.socket !== socket) break;
          if (message.browserSessionId !== this.hello?.browserSessionId)
            continue;
          const settles =
            message.type === 'response' &&
            typeof message.id === 'string' &&
            this.pending.has(message.id);
          this.handleMessage(message);
          // Playwright installs page listeners in promise continuations. Let
          // those run before delivering an event in the same socket chunk.
          //
          // 日本語
          // Playwright はページのリスナーを Promise の継続処理（then の中）で登録する。同じソケット
          // チャンクに含まれるイベントを配信する前に、それらを実行させる。
          // 【補足】応答で Promise を resolve した直後に同期的に続きのイベントを配信すると、まだ
          // リスナーが登録されておらずイベントを取りこぼす。setImmediate でマイクロタスク
          // （Promise の継続）を先に消化させてから残りを処理する。draining フラグは drain() の
          // 多重起動を防ぐ。
          if (settles && inbound.length > 0) {
            setImmediate(drain);
            return;
          }
        }
        draining = false;
      };
      socket.on('data', (chunk) => {
        try {
          inbound.push(...decoder.push(chunk));
        } catch {
          fail(disconnectedError('Invalid Chrome Host frame'));
          return;
        }
        if (!draining) {
          draining = true;
          drain();
        }
      });
      socket.on('error', (error) => {
        if (!validated) fail(error);
      });
      socket.on('close', () => {
        inbound.length = 0;
        clearTimeout(timer);
        if (!validated) reject(disconnectedError());
        if (this.socket === socket) this.disconnect(disconnectedError());
      });
    });
  }

  // 【補足】接続確立後の受信メッセージ処理。event はリスナーへ配信し、response は pending と
  // 突き合わせて resolve / reject する（エラーコードは RuntimeErrorCode に変換）。
  private handleMessage(message: unknown): void {
    if (!isObject(message) || typeof message.type !== 'string') return;
    if (message.type === 'hello') return;
    // Accept events and responses only after validating the public extension id
    // and protocol version. This is compatibility validation, not same-user
    // peer authentication.
    //
    // 日本語
    // 公開されている拡張 ID とプロトコル版を検証した後でだけ、イベントと応答を受け付ける。
    // これは互換性の検証であって、同一ユーザーの相手を認証するものではない
    // （相手の正当性はソケットの所有者・ディレクトリ権限の検証で担保している）。
    if (this.hello === undefined) return;
    if (message.type === 'event') {
      if (
        typeof message.tabId !== 'number' ||
        typeof message.method !== 'string' ||
        ('sessionId' in message &&
          (typeof message.sessionId !== 'string' || message.sessionId === ''))
      )
        return;
      const event: BridgeEvent = {
        type: 'event',
        tabId: message.tabId,
        method: message.method,
        params: message.params,
        ...(typeof message.sessionId === 'string' && message.sessionId !== ''
          ? { sessionId: message.sessionId }
          : {}),
      };
      for (const listener of this.eventListeners) {
        try {
          listener(event);
        } catch {
          // A listener failure must not break the transport.
          // リスナーの失敗でトランスポートを壊してはならない。
        }
      }
      if (event.method === 'Page.javascriptDialogOpening') {
        // Chrome defers input acknowledgements until the modal is handled.
        // Release only inputs already sent to this target, after notifying
        // Playwright about the dialog; locator auto-waits must keep waiting.
        //
        // 日本語
        // Chrome はモーダル（alert/confirm/prompt）が処理されるまで入力の完了通知を保留する。
        // Playwright にダイアログを通知した後で、このターゲットに既に送信済みの入力だけを解放する。
        // ロケーターの自動待機（auto-wait）は待ち続けなければならない（入力以外は解放しない）。
        // 【補足】解放された入力要求は空オブジェクト {} で成功扱いになる。そうしないと、ダイアログを
        // 閉じる操作自体が、保留中の入力の完了待ちでデッドロックしてしまう【推測】。
        for (const [id, pending] of this.pending) {
          if (
            pending.inputTarget?.tabId === event.tabId &&
            pending.inputTarget.sessionId === event.sessionId
          ) {
            this.pending.delete(id);
            clearTimeout(pending.timer);
            pending.resolve({});
          }
        }
      }
      return;
    }
    if (message.type !== 'response' || typeof message.id !== 'string') return;
    const response = message as unknown as BridgeResponse;
    const pending = this.pending.get(response.id);
    if (pending === undefined) return;
    this.pending.delete(response.id);
    clearTimeout(pending.timer);
    if (response.ok) {
      pending.resolve(response.result);
    } else {
      const code = response.error?.code;
      pending.reject(
        new BrowserRuntimeError(
          bridgeRuntimeErrorCode(code),
          response.error?.message || 'Chrome extension operation failed',
        ),
      );
    }
  }

  // 【補足】接続状態を破棄し、待機中の全リクエストを error で失敗させる。
  // 確立済みだった場合だけ接続状態リスナーに false を通知する。
  private disconnect(error: BrowserRuntimeError): void {
    const wasConnected = this.hello !== undefined;
    const socket = this.socket;
    this.socket = undefined;
    this.hello = undefined;
    if (socket !== undefined && !socket.destroyed) socket.destroy();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    if (wasConnected) this.notifyConnectionChange(false);
  }

  private notifyConnectionChange(connected: boolean): void {
    for (const listener of this.connectionListeners) {
      try {
        listener(connected);
      } catch {
        // Connection observers cannot be allowed to break the transport.
        // 接続状態の監視者がトランスポートを壊すことは許されない。
      }
    }
  }

  // 【補足】進行中の start の完了を待ち、接続中なら session.close を送って（最大 2 秒、失敗は無視）
  // Host 側でセッションを正しく閉じさせる。その後切断し、プロファイルの結びつきもリセットする。
  private async stopInternal(
    starting: Promise<void> | undefined,
  ): Promise<void> {
    await starting?.catch(() => undefined);
    if (this.isConnected())
      await this.sendRequest('session.close', {}, 2_000).catch(() => undefined);
    this.disconnect(disconnectedError('Chrome bridge stopped'));
    this.selectedExtensionInstanceId = undefined;
    this.requestedExtensionInstanceId = undefined;
  }
}

const POLL_INTERVAL_MS = 100;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 【補足】Host 自身と、その Host に接続している拡張の両方が同じプロトコル版を話すか。
function isCompatible(profile: ChromeProfileEndpoint): boolean {
  return (
    profile.protocolVersion === CHROME_BRIDGE_PROTOCOL_VERSION &&
    profile.extensionProtocolVersion === CHROME_BRIDGE_PROTOCOL_VERSION
  );
}

function versionMismatch(): BrowserRuntimeError {
  return new BrowserRuntimeError(
    'EXTENSION_VERSION_MISMATCH',
    'Browser Use CLI, Native Host and Chrome extension versions must match. Update Qwen Code, run native-host-setup.js install, and reload the extension at chrome://extensions.',
  );
}

// 【補足】拡張が返すエラーコードを SDK の RuntimeErrorCode に変換する。
// 拡張側の 'NOT_GRANTED' は 'TAB_NOT_GRANTED' に改名し、未知のコードは OPERATION_FAILED にまとめる。
function bridgeRuntimeErrorCode(code: string | undefined): RuntimeErrorCode {
  switch (code) {
    case 'NOT_GRANTED':
      return 'TAB_NOT_GRANTED';
    case 'STALE_TAB':
      return 'STALE_TAB';
    case 'UNSUPPORTED_TAB':
      return 'UNSUPPORTED_TAB';
    case 'PERMISSION_REQUIRED':
      return 'PERMISSION_REQUIRED';
    case 'TAB_OWNERSHIP_CONFLICT':
      return 'TAB_OWNERSHIP_CONFLICT';
    case 'TAB_DEBUGGER_CONFLICT':
      return 'TAB_DEBUGGER_CONFLICT';
    default:
      return 'OPERATION_FAILED';
  }
}

function disconnectedError(
  message = 'Chrome extension disconnected',
): BrowserRuntimeError {
  return new BrowserRuntimeError('BROWSER_DISCONNECTED', message);
}

/**
 * Installing or enabling the extension cannot help off macOS and Linux: no
 * Native Messaging host is ever registered there (native-host-installer.ts
 * accepts no other platform), so Chrome has nothing to spawn and the wait
 * always ends here. Say so instead of sending the user to the store.
 *
 * 日本語
 * macOS と Linux 以外では、拡張をインストール・有効化しても解決しない。そこでは Native Messaging
 * Host が一切登録されない（native-host-installer.ts は他のプラットフォームを受け付けない）ので、
 * Chrome が起動できるものが何も無く、待機は必ずここで終わる。ユーザーをストアに誘導する代わりに、
 * その旨を伝える。
 * 【補足】接続待ちが期限切れになったときのエラーメッセージを作る。lastError は最後に起きた
 * エラーの文言で、末尾に付け足される。
 */
export function disconnectedMessage(
  lastError: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== 'darwin' && platform !== 'linux') {
    const target =
      platform === 'win32' ? 'Windows' : `this platform (${platform})`;
    return `Qwen Chrome extension is not connected: Browser Use does not support ${target}, because its Native Messaging host is only registered on macOS and Linux. Run Qwen Code on macOS or Linux to use Browser Use. ${lastError}`;
  }
  return `Qwen Chrome extension is not connected. Open Chrome and, in the profile you want to use, install the extension from ${CHROME_WEB_STORE_URL} or enable it at chrome://extensions, then retry. ${lastError}`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】unknown なエラー値から表示用のメッセージ文字列を取り出す（message が空なら String(error)）。
function errorMessage(error: unknown): string {
  return isObject(error) &&
    typeof error.message === 'string' &&
    error.message !== ''
    ? error.message
    : String(error);
}
