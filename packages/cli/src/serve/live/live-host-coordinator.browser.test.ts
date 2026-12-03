/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: live-host-coordinator.ts の LiveHostCoordinator のうち、「ブラウザ Host」
// （Web Shell のブラウザタブが Host 役になり、マイク・スピーカー・画面共有を担う。/live/web 経由で
// attachBrowserHost() に接続）に関する振る舞いを検証するテスト。ネイティブ Host 側は live-host-coordinator.test.ts。
// 主な観点:
// 1. ブラウザの hello は OS レベルの権限（アクセシビリティ等）を要求せず受け入れ、入口と種類の食い違いは拒否する。
// 2. Host の席は 1 つ: ネイティブ Host はブラウザより優先され、ブラウザ同士は明示的な takeover でだけ交代する。
// 3. 画面キャプチャは「共有できると申告したページ」にだけ要求し、受け取った画像はデーモン側で保存する
//    （ページが主張するファイルパスは信用しない）。
// 4. 画面フィード（screen feed: 画面の連続配信）を現在の epoch・feedId にだけ流し、不正入力は切断する。
import { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LiveBrowserHostUnsupportedError,
  LiveHostCoordinator,
} from './live-host-coordinator.js';
import {
  LIVE_HOST_BUNDLE_ID,
  LIVE_HOST_PROTOCOL_VERSION,
  LIVE_INPUT_AUDIO_EPOCH_BYTES,
  LIVE_OUTPUT_AUDIO_HEADER_BYTES,
  LIVE_WEB_HOST_BUNDLE_ID,
  type LiveDaemonMessage,
} from './types.js';

// 【補足】ws の WebSocket の代わりに使うテスト用ソケット（live-host-coordinator.test.ts のものとほぼ同じ）。
// 送信内容を sent に記録し、receive()/receiveAudio() で Host からの受信を 'message' イベントとして再現する。
// こちらは切断理由（closeReason）も記録し、「何に置き換えられたか」の文言まで検証できるようにしている。
// receiveAudio() のフレーム形式は「先頭 8 バイト = 通話 epoch + PCM16 音声」。
class FakeSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  bufferedAmount = 0;
  readonly sent: Array<string | Uint8Array> = [];
  closeCode?: number;
  closeReason?: string;

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closeCode = code;
    this.closeReason = reason;
    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }

  receive(message: unknown): void {
    this.emit('message', Buffer.from(JSON.stringify(message)), false);
  }

  receiveAudio(epoch: number, bytes: readonly number[]): void {
    const frame = Buffer.alloc(LIVE_INPUT_AUDIO_EPOCH_BYTES + bytes.length);
    frame.writeBigUInt64BE(BigInt(epoch), 0);
    Buffer.from(bytes).copy(frame, LIVE_INPUT_AUDIO_EPOCH_BYTES);
    this.emit('message', frame, true);
  }

  messages(): LiveDaemonMessage[] {
    return this.sent
      .filter((value): value is string => typeof value === 'string')
      .map((value) => JSON.parse(value) as LiveDaemonMessage);
  }

  binaryFrames(): Buffer[] {
    return this.sent
      .filter((value): value is Uint8Array => typeof value !== 'string')
      .map((value) => Buffer.from(value));
  }
}

// 【補足】作成したコーディネーター一覧（afterEach で dispose する）と、プロバイダー・Appshot を ready にした
// テスト用コーディネーターの生成関数。
const coordinators: LiveHostCoordinator[] = [];

function coordinator(
  options: Partial<ConstructorParameters<typeof LiveHostCoordinator>[0]> = {},
): LiveHostCoordinator {
  const value = new LiveHostCoordinator({
    daemonInstanceNonce: 'daemon_instance_nonce_0001',
    getProviderReadiness: () => ({ state: 'ready' }),
    ...options,
  });
  value.setAppshotReadiness({ state: 'ready' });
  coordinators.push(value);
  return value;
}

/** What a Web Shell page sends: no OS-level permissions or self-checks. （Web Shell のページが送る hello。OS レベルの権限やセルフチェックは含まない） */
// 【補足】kind='browser' と Web 用のバンドル ID を名乗り、権限はマイクだけ、セルフチェックは音声入出力だけ。
// ブラウザにはアクセシビリティ権限やグローバルショートカットという概念が無いため。
function browserHello(overrides: Record<string, unknown> = {}) {
  return {
    type: 'host.hello',
    kind: 'browser',
    protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
    hostVersion: '0.24.0',
    bundleId: LIVE_WEB_HOST_BUNDLE_ID,
    instanceNonce: 'browser_tab_nonce_0001',
    permissions: { microphone: 'granted' },
    selfChecks: { audioInput: true, audioOutput: true },
    ...overrides,
  };
}

// 【補足】全権限・全セルフチェックが揃ったネイティブ Host（macOS アプリ）の hello。kind は付けない。
function nativeHello() {
  return {
    type: 'host.hello',
    protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
    hostVersion: '1.0.0',
    bundleId: LIVE_HOST_BUNDLE_ID,
    instanceNonce: 'host_instance_nonce_0001',
    permissions: {
      microphone: 'granted',
      camera: 'granted',
      accessibility: 'granted',
      screenRecording: 'granted',
    },
    selfChecks: {
      audioInput: true,
      audioOutput: true,
      globalShortcut: true,
      appshot: true,
    },
  };
}

/** A 1x1 JPEG: enough to satisfy the wire's SOI/EOI and base64 checks. （1x1 の JPEG。通信時の SOI/EOI マーカー検査と Base64 検査を通すのに十分なもの） */
const JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01,
  0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]).toString('base64');

/** A page that reported it can be asked for a screen. （画面の提供を求めてよいと申告したページ） */
// 【補足】selfChecks.screenShare=true を含む hello。これが無いページには画面キャプチャや画面フィードを要求しない。
function sharingHello() {
  return browserHello({
    selfChecks: { audioInput: true, audioOutput: true, screenShare: true },
  });
}

// 【補足】画面キャプチャ要求（host.capture_visual）に対する成功応答を作る。requestId で要求と対応付ける。
function screenResult(requestId: string) {
  return {
    type: 'host.visual_capture_result',
    requestId,
    success: true,
    source: 'screen',
    image: JPEG,
    width: 1920,
    height: 1080,
    appName: 'Shared screen',
    windowTitle: 'Terminal',
    accessibilityText: '',
    screenshotPath: '/captures/stored-1.jpg',
  };
}

// 【補足】visual-capture-store.ts（受け取った画像をデーモン側の非公開ディレクトリに保存する仕組み）の偽物。
// 実際にはファイルを書かず、受け取った画像を stored に記録して `/captures/stored-<n>.jpg` というパスを返す。
// failWith を設定すると保存失敗を再現できる。
class FakeCaptureStore {
  readonly stored: Buffer[] = [];
  failWith?: Error;

  store(image: Buffer): Promise<string> {
    if (this.failWith) return Promise.reject(this.failWith);
    this.stored.push(image);
    return Promise.resolve(`/captures/stored-${this.stored.length}.jpg`);
  }

  dispose(): void {}
}

/** An active call whose coordinator session is the one allowed to ask. （通話を開始し、キャプチャを要求できるコーディネーターセッションを設定する） */
// 【補足】Appshot/画面キャプチャを要求できるのは、現在の通話のコーディネーターセッション（'coordinator-1'）だけ。
function startSharedCall(value: LiveHostCoordinator) {
  const call = value.start('resume');
  value.setCoordinator(call.epoch, {
    workspaceCwd: '/conversations/live-1',
    sessionId: 'coordinator-1',
  });
  return call;
}

// 【補足】ブラウザ Host として接続して hello を受信させる。ブラウザ側は discovery nonce を使わない
// （Web Shell は既に認証済みの HTTP 接続から来るため【推測】）。takeover=true は「他のタブから Host 役を奪う」指定。
function connectBrowser(
  value: LiveHostCoordinator,
  hello: unknown = browserHello(),
  options?: { takeover?: boolean },
): FakeSocket {
  const socket = new FakeSocket();
  value.attachBrowserHost(socket as unknown as WebSocket, options);
  socket.receive(hello);
  return socket;
}

// 【補足】正しい discovery nonce でネイティブ Host として接続し、hello を受信させる。
function connectNative(value: LiveHostCoordinator): FakeSocket {
  const socket = new FakeSocket();
  value.attachHost(socket as unknown as WebSocket, value.daemonInstanceNonce);
  socket.receive(nativeHello());
  return socket;
}

afterEach(() => {
  for (const value of coordinators.splice(0)) value.dispose();
  vi.useRealTimers();
});

describe('LiveHostCoordinator browser Host', () => {
  // 【補足】ブラウザの hello はネイティブ専用の項目が無くても受け入れられ、available=true になる。
  // 状態の host には kind='browser' が付き、requirements にはブラウザに関係する要件だけが並ぶ。
  it('admits a browser hello without the native-only permissions and self-checks', () => {
    const value = coordinator();
    const socket = connectBrowser(value);

    const status = value.getStatus();
    expect(socket.closeCode).toBeUndefined();
    expect(status.available).toBe(true);
    expect(status.blocker).toBeUndefined();
    expect(status.host).toEqual({
      version: '0.24.0',
      protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
      kind: 'browser',
    });
    expect(status.requirements).toEqual({
      host: 'ready',
      provider: 'ready',
      microphone: 'ready',
      audioInput: 'ready',
      audioOutput: 'ready',
      appshot: 'ready',
    });
    expect(socket.messages().map((message) => message.type)).toEqual([
      'host.welcome',
      'host.state',
    ]);
  });

  // 【補足】ネイティブ Host とは逆に、ブラウザ Host（Web Shell）にはコーディネーターセッションの所在を
  // host.state で即座に送る。Web Shell はこれを使って Live の会話セッションを画面に表示する。
  it('pushes the coordinator locator to the browser Host as soon as it exists', () => {
    const value = coordinator();
    const socket = connectBrowser(value);
    const call = value.start('new');
    value.setCoordinator(call.epoch, {
      workspaceCwd: '/conversations/live-1',
      sessionId: 'coordinator-1',
    });

    expect(socket.messages().at(-1)).toMatchObject({
      type: 'host.state',
      status: {
        coordinator: {
          workspaceCwd: '/conversations/live-1',
          sessionId: 'coordinator-1',
        },
      },
    });
  });

  // 【補足】ネイティブ Host の場合は状態の host に kind を付けない（既存クライアントとの互換のため【推測】）。
  it('does not mark a native status with a kind', () => {
    const value = coordinator();
    connectNative(value);
    expect(value.getStatus().host).toEqual({
      version: '1.0.0',
      protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
    });
  });

  // 【補足】接続口（ingress）と hello の中身が食い違う場合はコード 4006 で拒否する:
  // 1. ネイティブ用の入口（attachHost）にブラウザの hello。
  // 2. ブラウザ用の入口（attachBrowserHost）にネイティブの hello。
  // 3. ブラウザの入口でブラウザのバンドル ID なのに kind='native' と偽る。
  // ブラウザがネイティブを装って、権限の強い扱いを受けるのを防ぐため。
  it('rejects a hello whose bundle or kind does not match its ingress', () => {
    const viaNative = coordinator();
    const nativeSocket = new FakeSocket();
    viaNative.attachHost(
      nativeSocket as unknown as WebSocket,
      viaNative.daemonInstanceNonce,
    );
    nativeSocket.receive(browserHello());
    expect(nativeSocket.closeCode).toBe(4006);
    expect(viaNative.getStatus().blocker).toBe('host_version');

    const viaBrowser = coordinator();
    expect(connectBrowser(viaBrowser, nativeHello()).closeCode).toBe(4006);

    const lyingKind = coordinator();
    expect(
      connectBrowser(lyingKind, browserHello({ kind: 'native' })).closeCode,
    ).toBe(4006);
  });

  // 【補足】ブラウザでも最低限の要件は必須: マイク権限、音声出力デバイス、デーモン側の Appshot 経路。
  // それぞれ欠けると対応する blocker で利用不可になる。
  it('still requires the microphone, the audio devices and the Live runtime', () => {
    const denied = coordinator();
    connectBrowser(
      denied,
      browserHello({ permissions: { microphone: 'denied' } }),
    );
    expect(denied.getStatus().blocker).toBe('microphone_permission');

    const noOutput = coordinator();
    connectBrowser(
      noOutput,
      browserHello({ selfChecks: { audioInput: true, audioOutput: false } }),
    );
    expect(noOutput.getStatus().blocker).toBe('audio_output');

    const noRuntime = coordinator();
    noRuntime.setAppshotReadiness({
      state: 'unavailable',
      message: 'The dedicated Live Appshot channel is unavailable.',
    });
    connectBrowser(noRuntime);
    expect(noRuntime.getStatus()).toMatchObject({
      available: false,
      blocker: 'appshot',
      // Not the native "self-check failed" wording: a page has no self-check.
      // （ネイティブ向けの「セルフチェック失敗」という文言ではない。ページにはセルフチェックが無いため）
      message: 'The dedicated Live Appshot channel is unavailable.',
    });
  });

  // 【補足】必須項目（audioOutput）が欠けたブラウザ hello は不正メッセージとしてコード 1002 で切断し、Host 要件は ready にしない。
  it('rejects a malformed browser hello', () => {
    const value = coordinator();
    const socket = connectBrowser(
      value,
      browserHello({ selfChecks: { audioInput: true } }),
    );
    expect(socket.closeCode).toBe(1002);
    expect(value.getStatus().requirements?.host).not.toBe('ready');
  });

  // 【補足】ネイティブ Host が接続中なら、ブラウザは takeover を指定しても席を奪えず 4009 で拒否される。
  // ネイティブ Host の方が機能（グローバルショートカット・Appshot 等）が多いため優先される。
  it('never lets a browser displace a native Host', () => {
    const value = coordinator();
    const native = connectNative(value);
    const browser = connectBrowser(value, browserHello(), { takeover: true });

    expect(browser.closeCode).toBe(4009);
    expect(native.closeCode).toBeUndefined();
    // Still the native Host: its status carries no kind.
    // （まだネイティブ Host のまま。その状態には kind が付かない）
    expect(value.getStatus().host).toEqual({
      version: '1.0.0',
      protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
    });
  });

  // 【補足】逆にネイティブ Host が後から接続すると、ブラウザを 4010（置き換え）で切断して席を引き継ぐ。
  // その際、ブラウザで進行中だった通話を先に停止する（onStop に旧通話）。引き継ぎ後は idle で利用可能。
  it('lets a native Host supersede a browser and stops its call first', () => {
    const onStop = vi.fn();
    const value = coordinator({ handlers: { onStop } });
    const browser = connectBrowser(value);
    const call = value.start('resume');

    const native = connectNative(value);

    expect(browser.closeCode).toBe(4010);
    expect(browser.closeReason).toBe('Superseded by native Live Host.');
    expect(onStop).toHaveBeenCalledWith({
      epoch: call.epoch,
      callId: call.callId,
    });
    expect(native.closeCode).toBeUndefined();
    // Still the native Host: its status carries no kind.
    // （ネイティブ Host が席に就いている。その状態には kind が付かない）
    expect(value.getStatus().host).toEqual({
      version: '1.0.0',
      protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
    });
    expect(value.getStatus()).toMatchObject({ available: true, state: 'idle' });
  });

  // 【補足】ブラウザ同士の場合: 2 つ目のタブは通常 4009 で拒否されるが、takeover=true を指定したタブは
  // 既存のタブを 4010（'Superseded by another Web Shell tab.'）で切断して席を引き継ぐ。
  // ユーザーが別タブで「ここで Live を使う」と明示したときだけ交代させるため。
  it('displaces another browser tab only on an explicit takeover', () => {
    const value = coordinator();
    const first = connectBrowser(value);

    const refused = connectBrowser(
      value,
      browserHello({ instanceNonce: 'browser_tab_nonce_0002' }),
    );
    expect(refused.closeCode).toBe(4009);
    expect(first.closeCode).toBeUndefined();

    const taker = connectBrowser(
      value,
      browserHello({ instanceNonce: 'browser_tab_nonce_0003' }),
      { takeover: true },
    );
    expect(first.closeCode).toBe(4010);
    expect(first.closeReason).toBe('Superseded by another Web Shell tab.');
    expect(taker.closeCode).toBeUndefined();
    expect(value.getStatus().available).toBe(true);
  });

  // 【補足】ブラウザ Host でも音声の入出力はネイティブと同じフレーム形式（epoch ヘッダー付きバイナリ）を使う。
  // 入力は onInputAudio へ、出力は先頭に epoch が入ったフレームとしてソケットへ送られる。
  it('carries call audio both ways with the native framing', () => {
    const onInputAudio = vi.fn(() => true);
    const value = coordinator({ handlers: { onInputAudio } });
    const socket = connectBrowser(value);
    const call = value.start('resume');

    socket.receiveAudio(call.epoch, [1, 2, 3, 4]);
    expect(onInputAudio).toHaveBeenCalledWith({
      epoch: call.epoch,
      callId: call.callId,
      pcm16: Buffer.from([1, 2, 3, 4]),
    });

    expect(value.sendOutputAudio(call.epoch, Buffer.from([5, 6, 7, 8]))).toBe(
      true,
    );
    const [frame] = socket.binaryFrames();
    expect(Number(frame.readBigUInt64BE(0))).toBe(call.epoch);
    expect(frame.subarray(LIVE_OUTPUT_AUDIO_HEADER_BYTES)).toEqual(
      Buffer.from([5, 6, 7, 8]),
    );
  });

  // 【補足】画面共有の能力を申告していないページには、キャプチャ要求自体を送らずに
  // LiveBrowserHostUnsupportedError で即座に失敗させる（応答の来ない要求でタイムアウトを待たせない）。
  it('refuses screen capture without asking a page that cannot share', async () => {
    const value = coordinator();
    const socket = connectBrowser(value);
    const call = value.start('resume');
    value.setCoordinator(call.epoch, {
      workspaceCwd: '/conversations/live-1',
      sessionId: 'coordinator-1',
    });

    await expect(
      value.captureVisualContext('coordinator-1'),
    ).rejects.toBeInstanceOf(LiveBrowserHostUnsupportedError);
    expect(socket.messages().map((message) => message.type)).not.toContain(
      'host.capture_visual',
    );
  });

  // 【補足】共有できるページには host.capture_visual を送り、返ってきた JPEG の「バイト列」をデーモン側の
  // キャプチャストアに保存して、その保存先パスを呼び出し側（エージェントのツール）に返す。
  it('asks a sharing page for the screen and stores what it sends', async () => {
    const store = new FakeCaptureStore();
    const value = coordinator({ visualCaptures: store });
    const socket = connectBrowser(value, sharingHello());
    const capture = startSharedCall(value);

    const pending = value.captureVisualContext('coordinator-1');
    const request = socket
      .messages()
      .find((message) => message.type === 'host.capture_visual');
    expect(request).toMatchObject({ epoch: capture.epoch, source: 'screen' });

    socket.receive(screenResult((request as { requestId: string }).requestId));

    await expect(pending).resolves.toEqual({
      appName: 'Shared screen',
      windowTitle: 'Terminal',
      accessibilityText: '',
      screenshotPath: '/captures/stored-1.jpg',
    });
    // The bytes the page sent, not a path it named.
    // （保存されたのはページが送ってきたバイト列であり、ページが指定したパスではない）
    expect(store.stored).toEqual([Buffer.from(JPEG, 'base64')]);
  });

  // 【補足】セキュリティ: ページが screenshotPath に '/etc/passwd' のような任意のパスを書いてきても無視し、
  // デーモン自身が保存したパスを返す。ブラウザ（信頼度の低い相手）が指定したパスをエージェントに読ませると、
  // 任意ファイルの読み出しに悪用されうるため。
  it('ignores a path a page claims and hands over the one it stored', async () => {
    const store = new FakeCaptureStore();
    const value = coordinator({ visualCaptures: store });
    const socket = connectBrowser(value, sharingHello());
    startSharedCall(value);

    const pending = value.captureVisualContext('coordinator-1');
    const request = socket
      .messages()
      .find((message) => message.type === 'host.capture_visual');
    socket.receive({
      ...screenResult((request as { requestId: string }).requestId),
      screenshotPath: '/etc/passwd',
    });

    await expect(pending).resolves.toMatchObject({
      screenshotPath: '/captures/stored-1.jpg',
    });
  });

  // 【補足】ページが失敗応答（例: ユーザーが画面を共有していない）を返したら、そのエラーメッセージで reject する。
  it('reports a page that answers with a failure', async () => {
    const value = coordinator({ visualCaptures: new FakeCaptureStore() });
    const socket = connectBrowser(value, sharingHello());
    startSharedCall(value);

    const pending = value.captureVisualContext('coordinator-1');
    const request = socket
      .messages()
      .find((message) => message.type === 'host.capture_visual');
    socket.receive({
      type: 'host.visual_capture_result',
      requestId: (request as { requestId: string }).requestId,
      success: false,
      error: 'The user is not sharing a screen.',
    });

    await expect(pending).rejects.toThrow('The user is not sharing a screen.');
  });

  // 【補足】画像の保存に失敗した場合は、存在しないパスを返すのではなく、保存失敗の理由付きで reject する。
  it('reports a capture it could not store rather than a path that is not there', async () => {
    const store = new FakeCaptureStore();
    store.failWith = new Error('The Live capture directory is not private.');
    const value = coordinator({ visualCaptures: store });
    const socket = connectBrowser(value, sharingHello());
    startSharedCall(value);

    const pending = value.captureVisualContext('coordinator-1');
    const request = socket
      .messages()
      .find((message) => message.type === 'host.capture_visual');
    socket.receive(screenResult((request as { requestId: string }).requestId));

    await expect(pending).rejects.toThrow(
      'The shared screen could not be saved: The Live capture directory is not private.',
    );
  });

  // 【補足】ネイティブ Host は従来どおり自分でスクリーンショットを保存してパスを返す責任がある。
  // キャプチャストアが設定されていても、ネイティブの応答に screenshotPath が無ければ 'did not persist' で失敗する。
  // `{ screenshotPath: _dropped, ...withoutPath }` は分割代入で screenshotPath だけを取り除いた残りを作る書き方。
  it('still requires a native Host to persist its own Appshot', async () => {
    const value = coordinator({ visualCaptures: new FakeCaptureStore() });
    const socket = connectNative(value);
    startSharedCall(value);

    const pending = value.captureVisualContext('coordinator-1');
    const request = socket
      .messages()
      .find((message) => message.type === 'host.capture_visual');
    const { screenshotPath: _dropped, ...withoutPath } = screenResult(
      (request as { requestId: string }).requestId,
    );
    socket.receive(withoutPath);

    await expect(pending).rejects.toThrow('did not persist');
  });

  // 【補足】ブラウザ Host 接続中のショートカット変更は、確認相手がいないので即座に確定して設定値として保持し、
  // ブラウザには host.set_shortcut を送らない。後でネイティブ Host が接続したら welcome でその値を伝える。
  it('keeps a shortcut change as a setting for the next native Host', async () => {
    const value = coordinator();
    const browser = connectBrowser(value);

    // Resolves at once: a page has no global shortcut to confirm, and the
    // native round trip would otherwise time out.
    //
    // 日本語
    // すぐに解決する。ページには確認すべきグローバルショートカットが無く、
    // ネイティブ向けの往復確認を待つとタイムアウトしてしまうため。
    const status = await value.setShortcut('Alt+Space');
    expect(status.shortcut).toBe('Alt+Space');
    expect(browser.messages().map((message) => message.type)).not.toContain(
      'host.set_shortcut',
    );

    const native = connectNative(value);
    const welcome = native
      .messages()
      .find((message) => message.type === 'host.welcome');
    expect(welcome).toMatchObject({ status: { shortcut: 'Alt+Space' } });
  });
});

// 【補足】画面フィード（screen feed）: ブラウザが共有中の画面を連続した JPEG フレームとして送り、
// エージェントが「画面を見続ける」ための拡張機能。onScreenFeed ハンドラーが登録されている場合だけ有効になる。
describe('browser screen feed ownership', () => {
  // 【補足】welcome メッセージの screenFeedV1=true は「この拡張を使ってよい」という告知。onScreenFeed が
  // 配線されたコーディネーターでだけ付き、未配線の場合はプロパティ自体が無い（古いページとの互換）。
  it('advertises the extension only for a wired browser endpoint', () => {
    const value = coordinator({ handlers: { onScreenFeed: vi.fn() } });
    const socket = connectBrowser(value, sharingHello());
    expect(
      socket.messages().find((m) => m.type === 'host.welcome'),
    ).toMatchObject({ screenFeedV1: true });
    const old = connectBrowser(coordinator(), sharingHello());
    expect(
      old.messages().find((m) => m.type === 'host.welcome'),
    ).not.toHaveProperty('screenFeedV1');
  });

  // 【補足】フィードの振り分け規則を順に確認する:
  // 1. 古い epoch の開始要求は無視（ハンドラーに渡さない）。
  // 2. 現在の epoch の開始要求は渡すが、同じ開始要求の再送（retransmission）は二重に渡さない。
  // 3. 現在のフィード ID（'watch-1'）以外のフレームは無視し、一致するフレームだけ渡す。
  // 4. setScreenFeedState も現在のフィードに対してだけ true（反映）を返す。
  // 5. 停止要求は渡され、通話を stop() した後の開始要求はもう渡されない（呼び出し回数 3 のまま）。
  it('routes only the active epoch and feed, without restarting retransmissions', () => {
    const handler = vi.fn();
    const value = coordinator({ handlers: { onScreenFeed: handler } });
    const socket = connectBrowser(value, sharingHello());
    const call = value.start('new');
    value.setCallState(call.epoch, 'listening');
    const start = {
      type: 'host.screen_feed_start',
      epoch: call.epoch,
      feedId: 'watch-1',
    };
    socket.receive({ ...start, epoch: call.epoch - 1 });
    expect(handler).not.toHaveBeenCalled();
    socket.receive(start);
    socket.receive(start);
    expect(handler).toHaveBeenCalledExactlyOnceWith(start);
    socket.receive({
      type: 'host.screen_feed_frame',
      epoch: call.epoch,
      feedId: 'obsolete',
      image: JPEG,
    });
    expect(handler).toHaveBeenCalledOnce();
    socket.receive({
      type: 'host.screen_feed_frame',
      epoch: call.epoch,
      feedId: 'watch-1',
      image: JPEG,
    });
    expect(handler).toHaveBeenCalledTimes(2);
    expect(
      value.setScreenFeedState(call.epoch, 'obsolete', 'streaming', 'old'),
    ).toBe(false);
    expect(value.setScreenFeedState(call.epoch, 'watch-1', 'streaming')).toBe(
      true,
    );
    socket.receive({
      type: 'host.screen_feed_stop',
      epoch: call.epoch,
      feedId: 'watch-1',
    });
    expect(handler).toHaveBeenLastCalledWith({
      type: 'host.screen_feed_stop',
      epoch: call.epoch,
      feedId: 'watch-1',
    });
    value.stop();
    socket.receive(start);
    expect(handler).toHaveBeenCalledTimes(3);
  });

  // 【補足】screenShare を申告していないページからのフィード開始は受け付けず、invalid_message のエラーを返す。
  it('refuses streaming without a declared share capability', () => {
    const handler = vi.fn();
    const value = coordinator({ handlers: { onScreenFeed: handler } });
    const socket = connectBrowser(value);
    const call = value.start('new');
    value.setCallState(call.epoch, 'listening');
    socket.receive({
      type: 'host.screen_feed_start',
      epoch: call.epoch,
      feedId: 'watch',
    });
    expect(handler).not.toHaveBeenCalled();
    expect(socket.messages().at(-1)).toMatchObject({
      type: 'host.error',
      code: 'invalid_message',
    });
  });

  // 【補足】画面フィードはブラウザ Host 専用の拡張なので、ネイティブ Host から送られても処理しない。
  it('rejects native-host feed messages', () => {
    const handler = vi.fn();
    const value = coordinator({ handlers: { onScreenFeed: handler } });
    const socket = new FakeSocket();
    value.attachHost(socket as unknown as WebSocket, value.daemonInstanceNonce);
    socket.receive(nativeHello());
    const call = value.start('new');
    value.setCallState(call.epoch, 'listening');
    socket.receive({
      type: 'host.screen_feed_start',
      epoch: call.epoch,
      feedId: 'watch',
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([
    { type: 'host.screen_feed_start', epoch: -1 },
    { type: 'host.screen_feed_start', feedId: 'x'.repeat(129) },
    { type: 'host.screen_feed_frame', image: 'not-jpeg' },
    {
      type: 'host.screen_feed_frame',
      image: Buffer.alloc(191 * 1024).toString('base64'),
    },
  ])('rejects invalid or unbounded input: $type', (payload) => {
    // 【補足】不正または大きすぎる入力（負の epoch、129 文字以上のフィード ID、JPEG でない画像、
    // 191 KiB の画像 = 上限 190 KiB（MAX_HOST_VISUAL_IMAGE_BYTES）超え）は、コード 1002 で切断しハンドラーにも渡さない。
    // `$type` はテスト名にケースの type プロパティを埋め込む vitest の書式。
    const handler = vi.fn();
    const value = coordinator({ handlers: { onScreenFeed: handler } });
    const socket = connectBrowser(value, sharingHello());
    socket.receive({ epoch: 1, feedId: 'watch', ...payload });
    expect(socket.closeCode).toBe(1002);
    expect(handler).not.toHaveBeenCalled();
  });
});
