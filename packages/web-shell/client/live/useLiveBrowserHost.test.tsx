/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

// 【補足】このファイルの役割: useLiveBrowserHost.ts のテスト。このフックは「このブラウザのページ自体を
// Live 音声通話の音声端末（Host）にする」もので、次のことを行う:
//   1. マイク取得（getUserMedia）→ デーモンの WebSocket /live/web に接続し、host.hello を送って
//      Host のリース（同時に 1 つだけ持てる利用権）を取得する
//   2. 通話が音声を受け付ける状態（listening 等）の間だけ、マイク音声を 16kHz の PCM フレームにして送る
//      （各フレーム先頭に 8 バイトの epoch = 通話の世代番号を付ける）
//   3. デーモンから届くモデルの音声（24kHz）を再生し、割り込み（barge-in）時は即停止する
//   4. 画面共有（host.capture_visual への応答、連続スクリーンフィード）
//   5. 切断理由（close コード）を UI 向けの closeReason に変換する
// ブラウザ API（WebSocket・AudioContext・AudioWorkletNode・getUserMedia）はすべて下のモッククラスで
// globalThis に差し替え、テストからメッセージ受信や音声コールバックを手動で発火させる。
// 呼び出し元: useLiveVoice.ts が内部でこのフックを使い、onStatus で状態プッシュを受け取る。
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// 【補足】デーモン到達可否の監視（availability-context）のモック。enabled=true のテストだけ有効になり、
// listener() を呼ぶことで「利用可否が変わった」通知をテストから発火できる。
const availabilityMock = vi.hoisted(() => ({
  enabled: false,
  available: true,
  listener: undefined as (() => void) | undefined,
  controller: {
    getSnapshot: () =>
      availabilityMock.available ? 'available' : 'unavailable',
    assertAvailable: () => {
      if (!availabilityMock.available) throw new Error('Daemon unavailable');
    },
    check: vi.fn(async () => {}),
    subscribe: (listener: () => void) => {
      availabilityMock.listener = listener;
      return () => {
        availabilityMock.listener = undefined;
      };
    },
  },
}));
vi.mock('../daemon/availability-context', () => ({
  useDaemonAvailabilityController: () =>
    availabilityMock.enabled ? availabilityMock.controller : undefined,
}));

import {
  useLiveBrowserHost,
  type UseLiveBrowserHostResult,
} from './useLiveBrowserHost';

// The capture pipeline itself (video element, canvas, JPEG ladder) is covered
// in screen-share.test.ts; here only what crosses the Host socket matters.
// 画面キャプチャ処理そのもの（video 要素、canvas、JPEG の画質段階）は screen-share.test.ts で
// テストしている。ここで重要なのは Host のソケットを流れる内容だけ。
const shareHandle = {
  label: 'Terminal',
  stop: vi.fn(),
  grab: vi.fn(),
};
const canShare = vi.fn(() => true);
const startShare = vi.fn();
vi.mock('./screen-share', () => ({
  canShareScreen: () => canShare(),
  startScreenShare: (onEnded: () => void) => startShare(onEnded),
}));

// 【補足】React に act() を使うテスト環境であることを伝えるフラグ。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】WebSocket の偽物。送信内容を sent に記録し、text()/audio() で JSON とバイナリ（音声）に分けて取り出せる。
// receive/receiveAudio/serverClose でデーモンからの受信・切断をテストから発生させる。
class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static instances: MockWebSocket[] = [];

  readyState = MockWebSocket.OPEN;
  bufferedAmount = 0;
  binaryType = 'blob';
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  readonly sent: Array<string | ArrayBuffer> = [];
  closedWith?: number;

  constructor(
    readonly url: string,
    readonly protocols?: string | string[],
  ) {
    MockWebSocket.instances.push(this);
  }

  send(data: string | ArrayBuffer): void {
    this.sent.push(data);
  }

  close(code?: number): void {
    this.closedWith = code;
    this.readyState = 3;
  }

  text(): Array<Record<string, unknown>> {
    return this.sent
      .filter((value): value is string => typeof value === 'string')
      .map((value) => JSON.parse(value) as Record<string, unknown>);
  }

  audio(): ArrayBuffer[] {
    return this.sent.filter(
      (value): value is ArrayBuffer => typeof value !== 'string',
    );
  }

  receive(message: unknown): void {
    this.onmessage?.({ data: JSON.stringify(message) } as MessageEvent);
  }

  // 【補足】デーモンからの音声フレームを再現する。先頭 16 バイトがヘッダー（先頭 8 バイトに epoch）、
  // その後ろが 16bit リトルエンディアンの PCM サンプル。
  receiveAudio(epoch: number, samples: number[]): void {
    const frame = new ArrayBuffer(16 + samples.length * 2);
    const view = new DataView(frame);
    view.setBigUint64(0, BigInt(epoch));
    samples.forEach((sample, i) => view.setInt16(16 + i * 2, sample, true));
    this.onmessage?.({ data: frame } as MessageEvent);
  }

  serverClose(code: number, reason = ''): void {
    this.readyState = 3;
    this.onclose?.({ code, reason } as CloseEvent);
  }
}

// 【補足】Web Audio のノード（connect/disconnect だけ持つ）の最小限の偽物。
function node() {
  return { connect: vi.fn(), disconnect: vi.fn() };
}

type Processor = ReturnType<typeof node> & {
  onaudioprocess: ((event: AudioProcessingEvent) => void) | null;
};

// 【補足】AudioWorkletNode の偽物。AudioWorklet は音声処理を専用スレッドで行う仕組みで、
// 処理結果は port（MessagePort）経由でメインスレッドに届く。failConstruction で生成失敗を再現する。
class MockWorkletNode {
  static instances: MockWorkletNode[] = [];
  static failConstruction = false;
  connect = vi.fn();
  disconnect = vi.fn();
  port: {
    onmessage: ((event: MessageEvent) => void) | null;
    close: ReturnType<typeof vi.fn>;
  } = { onmessage: null, close: vi.fn() };

  constructor(
    readonly context: unknown,
    readonly name: string,
    readonly options: Record<string, unknown>,
  ) {
    if (MockWorkletNode.failConstruction) throw new Error('not registered');
    MockWorkletNode.instances.push(this);
  }

  /** A frame as the audio thread posts it. （音声スレッドが送ってくる形式のフレーム） */
  post(samples: number[], level: number): void {
    const pcm = Int16Array.from(samples).buffer;
    this.port.onmessage?.({ data: { pcm, level } } as MessageEvent);
  }
}

// 【補足】AudioContext の偽物。生成されたインスタンス・バッファソース・ScriptProcessor を静的フィールドに
// 記録し、テストから参照できるようにする。resumeRejectsOnClose を true にすると、resume() が close() まで
// 保留され close 時に拒否される（ブラウザで suspended のまま閉じられた状況の再現）。
class MockAudioContext {
  static instances: MockAudioContext[] = [];
  /** `undefined`: the browser has no AudioWorklet (the default here). （undefined はブラウザに AudioWorklet が無いことを表す。ここでの既定値） */
  static addModule: ((url: string) => Promise<void>) | undefined;
  static processor: Processor | undefined;
  static sources: Array<{
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
  }> = [];
  static initialState: 'running' | 'suspended' = 'running';
  static resumeRejectsOnClose = false;

  state = MockAudioContext.initialState;
  rejectResume: (() => void) | undefined;
  currentTime = 0;
  readonly sampleRate: number;
  readonly destination = {};
  get audioWorklet():
    | { addModule: (url: string) => Promise<void> }
    | undefined {
    return MockAudioContext.addModule
      ? { addModule: MockAudioContext.addModule }
      : undefined;
  }
  createMediaStreamSource = vi.fn(() => node());
  createScriptProcessor = vi.fn((size: number) => {
    const processor = { ...node(), onaudioprocess: null, size };
    MockAudioContext.processor = processor;
    return processor;
  });
  createGain = vi.fn(() => ({ ...node(), gain: { value: 1 } }));
  createBuffer = vi.fn((_channels: number, length: number, rate: number) => {
    const samples = new Float32Array(length);
    return { duration: length / rate, getChannelData: () => samples };
  });
  createBufferSource = vi.fn(() => {
    const source = {
      ...node(),
      start: vi.fn(),
      stop: vi.fn(),
      onended: null,
      buffer: null,
    };
    MockAudioContext.sources.push(source);
    return source;
  });
  resume = vi.fn(async () => {
    if (!MockAudioContext.resumeRejectsOnClose) return;
    if (this.state === 'closed') {
      throw new DOMException('closed', 'InvalidStateError');
    }
    await new Promise<void>((_resolve, reject) => {
      this.rejectResume = () =>
        reject(new DOMException('closed', 'InvalidStateError'));
    });
  });
  close = vi.fn(async () => {
    this.state = 'closed';
    this.rejectResume?.();
  });

  constructor(options?: { sampleRate?: number }) {
    this.sampleRate = options?.sampleRate ?? 48_000;
    MockAudioContext.instances.push(this);
  }
}

const track = { stop: vi.fn() };
const getUserMedia = vi.fn();
const onStatus = vi.fn();
let root: Root | null = null;
let container: HTMLDivElement | null = null;
let host: UseLiveBrowserHostResult | undefined;
let token: string | undefined;
/** The `onended` the hook handed to the share, i.e. the browser's own stop. （フックが画面共有に渡した onended。つまりブラウザ自身の「共有を停止」ボタン） */
let shareEnded: (() => void) | undefined;

// 【補足】フックを呼ぶだけのテスト用コンポーネント。戻り値を外側の変数 host に保存して検証に使う。
function TestHost() {
  host = useLiveBrowserHost({
    baseUrl: 'http://127.0.0.1:4170',
    token,
    onStatus,
  });
  return null;
}

async function render(): Promise<void> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(React.createElement(TestHost));
  });
}

/** Connect and complete the handshake; returns the socket. （接続してハンドシェイクを完了させ、ソケットを返す） */
// 【補足】connect() → onopen → host.welcome（デーモンの歓迎メッセージ、epoch 0・idle）を受信、の順に進める。
async function connected(options?: {
  takeover?: boolean;
}): Promise<MockWebSocket> {
  await act(async () => {
    host!.connect(options);
  });
  const ws = MockWebSocket.instances.at(-1)!;
  await act(async () => {
    ws.onopen?.();
    ws.receive({ type: 'host.welcome', epoch: 0, status: status('idle') });
  });
  return ws;
}

function status(
  state: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { v: 1, available: true, state, shortcut: '', ...extra };
}

// 【補足】ScriptProcessor（メインスレッドの旧式キャプチャ経路）にマイク入力が届いたことを再現する。
function speak(samples: number[] = [0.5, -0.5]): void {
  MockAudioContext.processor!.onaudioprocess?.({
    inputBuffer: { getChannelData: () => Float32Array.from(samples) },
  } as unknown as AudioProcessingEvent);
}

// 【補足】各テスト前にモックの状態をリセットし、ブラウザ API を globalThis/navigator に差し込む。
// Object.defineProperty を使うのは、jsdom で読み取り専用のプロパティも上書きできるようにするため。
beforeEach(() => {
  availabilityMock.enabled = false;
  availabilityMock.available = true;
  availabilityMock.listener = undefined;
  host = undefined;
  token = undefined;
  onStatus.mockReset();
  track.stop.mockReset();
  getUserMedia.mockReset();
  getUserMedia.mockResolvedValue({
    getTracks: () => [track],
    getAudioTracks: () => [track],
  });
  canShare.mockReset();
  canShare.mockReturnValue(true);
  shareHandle.stop.mockReset();
  shareHandle.grab.mockReset();
  shareHandle.grab.mockResolvedValue({
    image: 'ZmFrZS1qcGVn',
    width: 1920,
    height: 1080,
  });
  startShare.mockReset();
  startShare.mockImplementation((onEnded: () => void) => {
    shareEnded = onEnded;
    return Promise.resolve(shareHandle);
  });
  shareEnded = undefined;
  MockWebSocket.instances = [];
  MockAudioContext.instances = [];
  MockAudioContext.processor = undefined;
  MockAudioContext.sources = [];
  MockAudioContext.addModule = undefined;
  MockAudioContext.initialState = 'running';
  MockAudioContext.resumeRejectsOnClose = false;
  MockWorkletNode.instances = [];
  MockWorkletNode.failConstruction = false;
  Object.defineProperty(globalThis, 'AudioWorkletNode', {
    value: MockWorkletNode,
    configurable: true,
  });
  Object.defineProperty(globalThis, 'WebSocket', {
    value: MockWebSocket,
    configurable: true,
  });
  Object.defineProperty(globalThis, 'AudioContext', {
    value: MockAudioContext,
    configurable: true,
  });
  Object.defineProperty(navigator, 'mediaDevices', {
    value: { getUserMedia },
    configurable: true,
  });
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  container?.remove();
  root = null;
  container = null;
});

describe('useLiveBrowserHost', () => {
  // 【補足】デーモン停止中は connect() してもマイクもソケットも開かない。接続後に停止したら
  // マイクを止めて error にし、復帰しても勝手に再接続しない（ユーザーの操作を待つ）。
  it('blocks capture while unavailable and ends an active host without restarting on recovery', async () => {
    availabilityMock.enabled = true;
    availabilityMock.available = false;
    await render();
    await act(async () => host!.connect());
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(MockWebSocket.instances).toHaveLength(0);
    availabilityMock.available = true;
    await connected();
    await act(async () => {
      availabilityMock.available = false;
      availabilityMock.listener?.();
    });
    expect(track.stop).toHaveBeenCalled();
    expect(host!.phase).toBe('error');
    await act(async () => {
      availabilityMock.available = true;
      availabilityMock.listener?.();
    });
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  // 【補足】マイク許可待ちの間にデーモンが停止して接続が中止された場合、後から許可されたマイクは
  // すぐ停止する（マイクが点きっぱなしになるプライバシー問題を防ぐ）。
  it('stops a granted microphone when an outage ends connect mid-handshake', async () => {
    availabilityMock.enabled = true;
    MockAudioContext.initialState = 'suspended';
    MockAudioContext.resumeRejectsOnClose = true;
    let resolveMic!: (stream: MediaStream) => void;
    getUserMedia.mockImplementation(
      () =>
        new Promise<MediaStream>((resolve) => {
          resolveMic = resolve;
        }),
    );
    await render();
    act(() => {
      host!.connect();
    });
    await act(async () => {
      availabilityMock.available = false;
      availabilityMock.listener?.();
    });
    expect(host!.phase).toBe('error');
    const stream = {
      getTracks: () => [track],
      getAudioTracks: () => [track],
    } as unknown as MediaStream;
    await act(async () => {
      resolveMic(stream);
      await Promise.resolve();
    });
    expect(track.stop).toHaveBeenCalled();
  });

  // 【補足】ブラウザ用の簡略化された host.hello（kind: 'browser'）の内容、認証サブプロトコル、
  // 入力 16kHz・出力 24kHz の 2 つの AudioContext を作ることを確認する。
  it('takes the lease on /live/web with the reduced browser hello', async () => {
    token = 'secret-token';
    await render();
    const ws = await connected();

    expect(ws.url).toBe('ws://127.0.0.1:4170/live/web');
    expect(ws.protocols).toEqual([
      'qwen-ws',
      expect.stringMatching(/^qwen-bearer\./),
    ]);
    expect(ws.text()[0]).toEqual({
      type: 'host.hello',
      kind: 'browser',
      protocolVersion: 9,
      hostVersion: 'web-shell',
      bundleId: 'com.alibaba.qwen-code.web-shell',
      instanceNonce: expect.any(String),
      permissions: { microphone: 'granted' },
      selfChecks: { audioInput: true, audioOutput: true, screenShare: true },
    });
    expect(host!.phase).toBe('connected');
    expect(onStatus).toHaveBeenCalledWith(status('idle'));
    // 64 ms frames, not dictation's 256 ms.
    // 64ms のフレーム（音声入力ディクテーション用の 256ms ではない）。
    expect(
      MockAudioContext.instances[0]!.createScriptProcessor,
    ).toHaveBeenCalledWith(1024, 1, 1);
    expect(MockAudioContext.instances.map((c) => c.sampleRate)).toEqual([
      16_000, 24_000,
    ]);
  });

  // 【補足】モデルが「画面を見たい」とき、デーモンは host.capture_visual を送る。共有中の画面から
  // 1 枚取得して host.visual_capture_result で返す。
  it('answers a screen request with one frame from the shared screen', async () => {
    await render();
    const ws = await connected();
    await act(async () => {
      await host!.startSharingScreen();
    });

    await act(async () => {
      ws.receive({
        type: 'host.capture_visual',
        requestId: 'req-1',
        epoch: 0,
        source: 'screen',
      });
    });

    expect(shareHandle.grab).toHaveBeenCalledOnce();
    expect(ws.text().at(-1)).toEqual({
      type: 'host.visual_capture_result',
      requestId: 'req-1',
      success: true,
      source: 'screen',
      image: 'ZmFrZS1qcGVn',
      width: 1920,
      height: 1080,
      appName: 'Shared screen',
      windowTitle: 'Terminal',
      accessibilityText: '',
    });
    expect(host!.screenShare.lastLookAt).toBeTypeOf('number');
  });

  it('answers at once when nothing is shared, and says so in the dialog', async () => {
    await render();
    const ws = await connected();

    await act(async () => {
      ws.receive({
        type: 'host.capture_visual',
        requestId: 'req-2',
        epoch: 0,
        source: 'screen',
      });
    });

    // A silent drop would leave the daemon waiting out its Appshot timeout
    // while the model has nothing to tell the user.
    // 黙って無視すると、デーモンは Appshot のタイムアウトまで待たされ、その間モデルはユーザーに何も伝えられない。
    expect(ws.text().at(-1)).toEqual({
      type: 'host.visual_capture_result',
      requestId: 'req-2',
      success: false,
      error: 'The user is not sharing a screen.',
    });
    expect(host!.screenShare.requestedWhileIdle).toBe(true);
    expect(host!.screenShare.lastLookAt).toBeUndefined();
  });

  it('refuses to read the screen for a call that has moved on', async () => {
    await render();
    const ws = await connected();
    await act(async () => {
      await host!.startSharingScreen();
    });

    await act(async () => {
      ws.receive({
        type: 'host.capture_visual',
        requestId: 'req-stale',
        epoch: 7,
        source: 'screen',
      });
    });

    expect(ws.text().at(-1)).toMatchObject({
      requestId: 'req-stale',
      success: false,
    });
    // The daemon would discard the result anyway, but only after the frame
    // had left the machine.
    // どのみちデーモンは結果を捨てるが、それは画像がこのマシンから送信された後になってしまう。
    // 【補足】古い epoch（別の通話）向けの要求ではキャプチャ自体を行わない、というプライバシー上の配慮。
    expect(shareHandle.grab).not.toHaveBeenCalled();
  });

  it('refuses a source it cannot be', async () => {
    await render();
    const ws = await connected();
    await act(async () => {
      await host!.startSharingScreen();
    });

    await act(async () => {
      ws.receive({
        type: 'host.capture_visual',
        requestId: 'req-3',
        epoch: 0,
        source: 'camera',
      });
    });

    expect(ws.text().at(-1)).toMatchObject({
      requestId: 'req-3',
      success: false,
      error: 'This Host can only share a screen.',
    });
    expect(shareHandle.grab).not.toHaveBeenCalled();
  });

  it('reports a capture that failed instead of going quiet', async () => {
    await render();
    const ws = await connected();
    await act(async () => {
      await host!.startSharingScreen();
    });
    shareHandle.grab.mockRejectedValue(
      new Error('The screen was too detailed to send.'),
    );

    await act(async () => {
      ws.receive({
        type: 'host.capture_visual',
        requestId: 'req-4',
        epoch: 0,
        source: 'screen',
      });
    });

    expect(ws.text().at(-1)).toMatchObject({
      requestId: 'req-4',
      success: false,
      error: 'The screen was too detailed to send.',
    });
  });

  // 【補足】キャプチャ処理中に「共有停止」「別画面への差し替え」「通話の世代変更」が起きたら、
  // 完了した古い画像は送らず失敗として返す。
  it.each(['stop', 'replace', 'epoch'])(
    'does not upload an old capture after %s',
    async (change) => {
      await render();
      const ws = await connected();
      await act(async () => {
        await host!.startSharingScreen();
      });
      let resolve!: (frame: {
        image: string;
        width: number;
        height: number;
      }) => void;
      shareHandle.grab.mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      );
      await act(async () => {
        ws.receive({
          type: 'host.capture_visual',
          requestId: 'stale',
          source: 'screen',
          epoch: 0,
        });
        if (change === 'stop') host!.stopSharingScreen();
        else if (change === 'replace') await host!.startSharingScreen();
        else
          ws.receive({
            type: 'host.state',
            epoch: 1,
            status: status('listening'),
          });
        resolve({ image: 'old-image', width: 1, height: 1 });
      });
      expect(
        ws.text().find((message) => message['requestId'] === 'stale'),
      ).toMatchObject({ success: false });
      expect(
        ws.text().some((message) => message['image'] === 'old-image'),
      ).toBe(false);
    },
  );

  it('follows the browser\u2019s own stop-sharing control', async () => {
    await render();
    await connected();
    await act(async () => {
      await host!.startSharingScreen();
    });
    expect(host!.screenShare.sharing).toBe(true);

    await act(async () => {
      shareEnded?.();
    });

    expect(host!.screenShare.sharing).toBe(false);
    expect(host!.screenShare.label).toBeUndefined();
  });

  // 【補足】画面選択ダイアログを閉じた（NotAllowedError）のはユーザーの選択なのでエラー表示しない。
  it('treats a dismissed picker as a choice, not an error', async () => {
    await render();
    await connected();
    startShare.mockRejectedValue(
      new DOMException('Permission denied', 'NotAllowedError'),
    );

    await act(async () => {
      await host!.startSharingScreen();
    });

    expect(host!.screenShare.sharing).toBe(false);
    expect(host!.screenShare.errorMessage).toBeUndefined();
  });

  it('ends the share when the Host connection goes', async () => {
    await render();
    const ws = await connected();
    await act(async () => {
      await host!.startSharingScreen();
    });

    await act(async () => {
      ws.serverClose(4010, 'Qwen Live Host took over.');
    });

    // No page keeps a screen open that nothing can look at.
    // 誰も見られない画面共有をページが開いたままにしてはいけない。
    // 【補足】4010 はネイティブ Host にリースを奪われたときの close コード。
    expect(shareHandle.stop).toHaveBeenCalled();
    expect(host!.screenShare.sharing).toBe(false);
  });

  it('never offers the share where getDisplayMedia is missing', async () => {
    canShare.mockReturnValue(false);
    await render();
    const ws = await connected();

    expect(host!.screenShare.supported).toBe(false);
    expect(
      (ws.text()[0]['selfChecks'] as Record<string, unknown>)['screenShare'],
    ).toBe(false);
  });

  // 【補足】takeover: true のときだけ ?takeover=1 を付け、既存の Host からリースを奪う。
  it('asks for the lease back only when told to take over', async () => {
    await render();
    const ws = await connected({ takeover: true });
    expect(ws.url).toBe('ws://127.0.0.1:4170/live/web?takeover=1');
  });

  it('does not take the lease when the microphone is refused', async () => {
    getUserMedia.mockRejectedValue(
      Object.assign(new Error('denied'), { name: 'NotAllowedError' }),
    );
    await render();
    await act(async () => {
      host!.connect();
    });

    expect(MockWebSocket.instances).toHaveLength(0);
    expect(host!.phase).toBe('error');
    expect(host!.closeReason).toBe('microphone');
    expect(host!.errorMessage).toMatch(/Microphone blocked/);
    expect(MockAudioContext.instances.every((c) => c.state === 'closed')).toBe(
      true,
    );
  });

  // 【補足】ハートビート（死活監視）: host.ping に同じ pingId の host.pong を返す。
  it('answers the daemon heartbeat', async () => {
    await render();
    const ws = await connected();
    await act(async () => {
      ws.receive({ type: 'host.ping', pingId: 'ping-7' });
    });
    expect(ws.text().at(-1)).toEqual({ type: 'host.pong', pingId: 'ping-7' });
  });

  it('streams the microphone only once the call can accept audio', async () => {
    await render();
    const ws = await connected();

    // `starting`: the daemon fails a call that gets audio before its
    // realtime session is open.
    // starting 状態: リアルタイムセッションが開く前に音声を受け取ると、デーモンは通話を失敗させる。
    await act(async () => {
      ws.receive({ type: 'host.state', epoch: 4, status: status('starting') });
    });
    speak();
    expect(ws.audio()).toHaveLength(0);

    await act(async () => {
      ws.receive({ type: 'host.state', epoch: 4, status: status('listening') });
    });
    // 【補足】送信フレーム: 先頭 8 バイトが epoch(4)、続いて float の 1/-1 を 16bit PCM の最大/最小値に変換した値。
    speak([1, -1]);
    const [frame] = ws.audio();
    const view = new DataView(frame!);
    expect(Number(view.getBigUint64(0))).toBe(4);
    expect(view.getInt16(8, true)).toBe(0x7fff);
    expect(view.getInt16(10, true)).toBe(-0x8000);

    await act(async () => {
      ws.receive({
        type: 'host.state',
        epoch: 4,
        status: status('listening', { inputMuted: true }),
      });
    });
    speak();
    expect(ws.audio()).toHaveLength(1);
  });

  it('measures the microphone before the call starts, so it can be checked', async () => {
    await render();
    const ws = await connected();

    // Idle: nothing is sent yet, but the meter answers "will it hear me?".
    // idle 状態: まだ何も送らないが、レベルメーターは「ちゃんと聞こえるか？」に答えられる。
    speak([0.5, -0.5]);
    expect(host!.inputLevel.current.level).toBeCloseTo(0.5, 3);
    expect(host!.inputLevel.current.dropping).toBe(false);
    expect(ws.audio()).toHaveLength(0);

    await act(async () => {
      ws.receive({ type: 'host.state', epoch: 1, status: status('listening') });
    });
    speak([0.5, -0.5]);
    expect(host!.inputLevel.current.level).toBeCloseTo(0.5, 3);
    expect(ws.audio()).toHaveLength(1);
  });

  // 【補足】各フレームに performance.now() の時刻を記録する。メーター側は時刻が止まっていれば
  // 「コールバックが止まった」、時刻が進んでレベル 0 なら「無音」と区別できる。
  it('stamps every frame, so a meter can tell a stalled callback from silence', async () => {
    const now = vi.spyOn(performance, 'now');
    await render();
    await connected();
    now.mockReturnValue(1_000);
    speak([0.5, -0.5]);
    expect(host!.inputLevel.current.at).toBe(1_000);
    now.mockReturnValue(1_064);
    speak([0.5, -0.5]);
    expect(host!.inputLevel.current.at).toBe(1_064);
    now.mockRestore();
  });

  it('drops the meter to zero when input is muted', async () => {
    await render();
    const ws = await connected();
    await act(async () => {
      ws.receive({ type: 'host.state', epoch: 1, status: status('listening') });
    });
    speak([0.5, -0.5]);
    expect(host!.inputLevel.current.level).toBeGreaterThan(0);

    await act(async () => {
      ws.receive({
        type: 'host.state',
        epoch: 1,
        status: status('listening', { inputMuted: true }),
      });
    });
    // Not frozen at the last level before the mute.
    // ミュート前の最後のレベルで固まったままにならない。
    speak([0.5, -0.5]);
    expect(host!.inputLevel.current.level).toBe(0);
  });

  it('reads zero, not the last level, once the socket is no longer open', async () => {
    await render();
    const ws = await connected();
    await act(async () => {
      ws.receive({ type: 'host.state', epoch: 1, status: status('listening') });
    });
    speak([0.5, -0.5]);
    expect(host!.inputLevel.current.level).toBeGreaterThan(0);

    ws.readyState = 2; // CLOSING: the capture callback can still fire （CLOSING 中でもキャプチャのコールバックは発火しうる）
    speak([0.5, -0.5]);
    expect(host!.inputLevel.current.level).toBe(0);
  });

  // 【補足】ソケットの送信バッファ（bufferedAmount）が上限を超えたらフレームを捨て、dropping フラグで
  // UI に知らせる。遅れた音声は無い音声より悪い（会話がずれる）ため、溜めずに捨てる設計。
  it('flags frames it drops during a call, instead of looking healthy', async () => {
    await render();
    const ws = await connected();
    await act(async () => {
      ws.receive({ type: 'host.state', epoch: 1, status: status('listening') });
    });
    ws.bufferedAmount = 10 * 1024 * 1024;
    speak([0.5, -0.5]);

    // The microphone works and the daemon still is not hearing it.
    // マイクは動いているのに、デーモンには聞こえていない状態。
    expect(ws.audio()).toHaveLength(0);
    expect(host!.inputLevel.current).toMatchObject({ dropping: true });
    expect(host!.inputLevel.current.level).toBeGreaterThan(0);

    // Sending resumes at once; the report itself is held (see below).
    // 送信はすぐ再開する。報告（dropping フラグ）のほうは一定時間保持される（下のテスト参照）。
    ws.bufferedAmount = 0;
    speak([0.5, -0.5]);
    expect(ws.audio()).toHaveLength(1);
  });

  it('holds the dropping report instead of flickering with the socket buffer', async () => {
    const now = vi.spyOn(performance, 'now');
    await render();
    const ws = await connected();
    await act(async () => {
      ws.receive({ type: 'host.state', epoch: 1, status: status('listening') });
    });

    // bufferedAmount hovering around the limit: over, under, over, under...
    // bufferedAmount が上限付近を行き来する: 超える、下回る、超える、下回る...
    now.mockReturnValue(1_000);
    ws.bufferedAmount = 10 * 1024 * 1024;
    speak([0.5, -0.5]);
    expect(host!.inputLevel.current.dropping).toBe(true);
    expect(ws.audio()).toHaveLength(0);

    // The very next frame goes out again — but the report does not flip back
    // 64 ms later, or the flag would strobe at the audio frame rate.
    // 次のフレームはすぐ送られる。しかし 64ms 後に報告を元に戻してはならない。
    // さもないとフラグが音声フレームの周期で点滅してしまう。
    now.mockReturnValue(1_064);
    ws.bufferedAmount = 0;
    speak([0.5, -0.5]);
    expect(ws.audio()).toHaveLength(1);
    expect(host!.inputLevel.current.dropping).toBe(true);

    now.mockReturnValue(1_400);
    speak([0.5, -0.5]);
    expect(host!.inputLevel.current.dropping).toBe(true);

    // Half a second after the last dropped frame it clears.
    // 最後にフレームを捨ててから 0.5 秒（DROPPING_HOLD_MS）経つと解除される。
    now.mockReturnValue(1_501);
    speak([0.5, -0.5]);
    expect(host!.inputLevel.current.dropping).toBe(false);
    expect(ws.audio()).toHaveLength(3);
    now.mockRestore();
  });

  it('ends the dropping report with the call', async () => {
    const now = vi.spyOn(performance, 'now');
    await render();
    const ws = await connected();
    await act(async () => {
      ws.receive({ type: 'host.state', epoch: 1, status: status('listening') });
    });
    now.mockReturnValue(1_000);
    ws.bufferedAmount = 10 * 1024 * 1024;
    speak([0.5, -0.5]);
    expect(host!.inputLevel.current.dropping).toBe(true);

    // The call stops inside the hold window: nothing is being sent by design
    // now, and that is not a fault to keep reporting.
    // 保持期間中に通話が終わる: 今は設計上何も送らないので、それを障害として報告し続けるべきではない。
    await act(async () => {
      ws.receive({ type: 'host.state', epoch: 2, status: status('idle') });
    });
    now.mockReturnValue(1_064);
    speak([0.5, -0.5]);
    expect(host!.inputLevel.current.dropping).toBe(false);
    now.mockRestore();
  });

  it('does not call a backed-up socket "dropping" before the call has started', async () => {
    await render();
    const ws = await connected();
    ws.bufferedAmount = 10 * 1024 * 1024;
    speak([0.5, -0.5]);
    // Nothing is sent while idle anyway; that is not a fault to report.
    // idle 中はどのみち何も送らないので、報告すべき障害ではない。
    expect(host!.inputLevel.current.dropping).toBe(false);
  });

  it('drops microphone frames rather than queue them behind a stalled socket', async () => {
    await render();
    const ws = await connected();
    await act(async () => {
      ws.receive({ type: 'host.state', epoch: 1, status: status('listening') });
    });
    ws.bufferedAmount = 10 * 1024 * 1024;
    speak();
    expect(ws.audio()).toHaveLength(0);
  });

  // 【補足】受信した音声フレームごとに AudioBufferSource を作って再生し、host.clear_output
  // （ユーザーが話し始めた＝割り込み）で再生中・予約済みの音声をすべて止める。
  it('plays downstream audio and cuts it when the user barges in', async () => {
    await render();
    const ws = await connected();
    await act(async () => {
      ws.receiveAudio(2, [100, 200, 300]);
      ws.receiveAudio(2, [100, 200, 300]);
    });
    expect(MockAudioContext.sources).toHaveLength(2);
    expect(MockAudioContext.sources[0]!.start).toHaveBeenCalledOnce();

    await act(async () => {
      ws.receive({ type: 'host.clear_output', epoch: 2 });
    });
    expect(
      MockAudioContext.sources.map((s) => s.stop.mock.calls.length),
    ).toEqual([1, 1]);
  });

  it('stays silent while output is muted', async () => {
    await render();
    const ws = await connected();
    await act(async () => {
      ws.receive({
        type: 'host.state',
        epoch: 2,
        status: status('speaking', { outputMuted: true }),
      });
      ws.receiveAudio(2, [100, 200]);
    });
    expect(MockAudioContext.sources).toHaveLength(0);
  });

  // 【補足】close コードと理由文字列から UI 向けの closeReason を決める対応表のテスト。
  // 4009=既に別 Host が接続中、4010=置き換えられた（理由文でネイティブ/別タブを区別）、4003=拒否、1006=通信断。
  // どの場合もマイクと AudioContext を解放すること。
  it.each([
    [4009, 'A Live Host is already connected.', 'occupied'],
    [4010, 'Superseded by native Live Host.', 'superseded-native'],
    [4010, 'Superseded by another Web Shell tab.', 'superseded-tab'],
    [4003, 'Workspace is not trusted.', 'refused'],
    [1006, '', 'lost'],
  ] as const)(
    'reports close %i (%s) as %s and frees the microphone',
    async (code, reason, expected) => {
      await render();
      const ws = await connected();
      await act(async () => {
        ws.serverClose(code, reason);
      });

      expect(host!.phase).toBe('error');
      expect(host!.closeReason).toBe(expected);
      expect(track.stop).toHaveBeenCalled();
      expect(
        MockAudioContext.instances.every((c) => c.state === 'closed'),
      ).toBe(true);
    },
  );

  it('releases the lease, the microphone and both audio contexts on disconnect', async () => {
    await render();
    const ws = await connected();
    await act(async () => {
      host!.disconnect();
    });

    expect(ws.closedWith).toBe(1000);
    expect(track.stop).toHaveBeenCalled();
    expect(MockAudioContext.instances.every((c) => c.state === 'closed')).toBe(
      true,
    );
    expect(host!.phase).toBe('idle');
    // Our own close must not surface as a lost connection.
    // 自分で閉じた場合に「接続が失われた」と表示してはならない。
    expect(host!.closeReason).toBeUndefined();
  });

  // 【補足】pagehide（タブを閉じる・遷移する）でもリースとマイクを解放する。
  it('releases everything when the page goes away', async () => {
    await render();
    const ws = await connected();
    await act(async () => {
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(ws.closedWith).toBe(1000);
    expect(track.stop).toHaveBeenCalled();
  });

  // 【補足】マイク許可待ち中に disconnect() された場合、後から届いたマイクは停止し、ソケットも開かない。
  it('ignores a connection that was abandoned before the microphone arrived', async () => {
    let grant: (stream: unknown) => void = () => {};
    getUserMedia.mockReturnValue(
      new Promise((resolve) => {
        grant = resolve;
      }),
    );
    await render();
    await act(async () => {
      host!.connect();
    });
    await act(async () => {
      host!.disconnect();
    });
    await act(async () => {
      grant({ getTracks: () => [track], getAudioTracks: () => [track] });
    });

    expect(MockWebSocket.instances).toHaveLength(0);
    expect(track.stop).toHaveBeenCalled();
    expect(host!.phase).toBe('idle');
  });

  // 【補足】マイク取得の 2 経路: AudioWorklet（音声専用スレッド、推奨）と ScriptProcessor（メインスレッド、
  // 非推奨 API だがフォールバック用）。Worklet が使えないときに後者へ切り替わることを検証する。
  describe('capture path', () => {
    it('captures on the audio thread when the worklet module loads', async () => {
      const addModule = vi.fn(async () => {});
      MockAudioContext.addModule = addModule;
      await render();
      const ws = await connected();

      expect(host!.captureMode).toBe('worklet');
      expect(addModule).toHaveBeenCalledOnce();
      // A same-origin asset URL: the CSP refuses blob: and data: modules.
      // 同一オリジンのアセット URL であること: CSP は blob: や data: のモジュールを拒否する。
      expect(addModule.mock.calls[0]![0]).toMatch(/capture-worklet/);
      const [node] = MockWorkletNode.instances;
      expect(node!.name).toBe('qwen-live-capture');
      expect(node!.options).toMatchObject({
        processorOptions: { frameSize: 1024 },
      });
      // No main-thread capture node alongside it.
      // それと並行してメインスレッドのキャプチャノードは作られない。
      expect(
        MockAudioContext.instances[0]!.createScriptProcessor,
      ).not.toHaveBeenCalled();

      await act(async () => {
        ws.receive({
          type: 'host.state',
          epoch: 7,
          status: status('listening'),
        });
      });
      node!.post([100, -200], 0.25);
      const [frame] = ws.audio();
      const view = new DataView(frame!);
      expect(Number(view.getBigUint64(0))).toBe(7);
      expect(view.getInt16(8, true)).toBe(100);
      expect(view.getInt16(10, true)).toBe(-200);
      expect(host!.inputLevel.current.level).toBe(0.25);
    });

    it('applies the same gates to worklet frames: not before the call, not while muted', async () => {
      MockAudioContext.addModule = async () => {};
      await render();
      const ws = await connected();
      const [node] = MockWorkletNode.instances;

      node!.post([1, 2], 0.5);
      expect(ws.audio()).toHaveLength(0);
      expect(host!.inputLevel.current.level).toBe(0.5);

      await act(async () => {
        ws.receive({
          type: 'host.state',
          epoch: 1,
          status: status('listening', { inputMuted: true }),
        });
      });
      node!.post([1, 2], 0.5);
      expect(ws.audio()).toHaveLength(0);
      expect(host!.inputLevel.current.level).toBe(0);
    });

    it.each([
      ['the browser has no AudioWorklet', undefined, false],
      [
        'the module cannot be loaded (a data: URL under the CSP)',
        async () => {
          throw new Error('Refused to load the script');
        },
        false,
      ],
      ['the processor cannot be constructed', async () => {}, true],
    ] as const)(
      'falls back to the main-thread node when %s',
      async (_label, addModule, failConstruction) => {
        MockAudioContext.addModule = addModule;
        MockWorkletNode.failConstruction = failConstruction;
        await render();
        const ws = await connected();

        expect(host!.captureMode).toBe('script-processor');
        expect(host!.phase).toBe('connected');
        await act(async () => {
          ws.receive({
            type: 'host.state',
            epoch: 1,
            status: status('listening'),
          });
        });
        speak([1, -1]);
        expect(ws.audio()).toHaveLength(1);
      },
    );

    it('shuts the worklet down with the connection', async () => {
      MockAudioContext.addModule = async () => {};
      await render();
      await connected();
      const [node] = MockWorkletNode.instances;
      await act(async () => {
        host!.disconnect();
      });

      expect(node!.port.onmessage).toBeNull();
      expect(node!.port.close).toHaveBeenCalledOnce();
      expect(node!.disconnect).toHaveBeenCalled();
      expect(host!.captureMode).toBeUndefined();
    });

    it('builds nothing for a connect abandoned while the module was loading', async () => {
      let loaded: () => void = () => {};
      MockAudioContext.addModule = () =>
        new Promise<void>((resolve) => {
          loaded = resolve;
        });
      await render();
      await act(async () => {
        host!.connect();
      });
      await act(async () => {
        host!.disconnect();
      });
      await act(async () => {
        loaded();
      });

      // A node parked in the shared resources now would belong to the next
      // connect, and nothing would ever release it.
      // ここで共有リソースに置かれたノードは次の connect のものになってしまい、誰も解放しなくなる。
      expect(MockWorkletNode.instances).toHaveLength(0);
      expect(MockWebSocket.instances).toHaveLength(0);
      expect(host!.phase).toBe('idle');
      expect(host!.captureMode).toBeUndefined();
    });
  });
});

// 【補足】連続スクリーンフィード: 通話中、共有画面を定期的にデーモンへ送り続ける機能。
// デーモンが host.welcome で screenFeedV1 を宣言したときだけ使う（古いデーモンには送らない）。
// 流れ: host.screen_feed_start（ブラウザ→）→ host.screen_feed_state phase=starting（←デーモン）→
// host.screen_feed_frame を送信 … 停止時は host.screen_feed_stop。feedId で各フィードを識別する。
describe('continuous screen feed', () => {
  // 【補足】フィード対応デーモンに接続し、通話中に画面共有を開始して starting 応答まで進めるヘルパー。
  async function feeding() {
    await render();
    const ws = await connected();
    await act(async () => {
      ws.receive({
        type: 'host.welcome',
        screenFeedV1: true,
        epoch: 1,
        status: status('listening'),
      });
      await host!.startSharingScreen();
    });
    const feedId = host!.screenFeed.feedId!;
    await act(async () =>
      ws.receive({
        type: 'host.screen_feed_state',
        epoch: 1,
        feedId,
        phase: 'starting',
      }),
    );
    return { ws, feedId };
  }

  it('keeps old daemons on demand without unsupported commands', async () => {
    await render();
    const ws = await connected();
    await act(async () => {
      ws.receive({ type: 'host.state', epoch: 1, status: status('listening') });
      await host!.startSharingScreen();
    });
    expect(
      ws
        .text()
        .some((message) =>
          String(message['type']).startsWith('host.screen_feed'),
        ),
    ).toBe(false);
  });

  it('automatically starts when a call becomes ready after sharing', async () => {
    await render();
    const ws = await connected();
    await act(async () => {
      ws.receive({
        type: 'host.welcome',
        screenFeedV1: true,
        epoch: 0,
        status: status('idle'),
      });
      await host!.startSharingScreen();
    });
    expect(host!.screenFeed.phase).toBe('idle');
    await act(async () =>
      ws.receive({ type: 'host.state', epoch: 1, status: status('listening') }),
    );
    expect(ws.text().at(-1)).toMatchObject({
      type: 'host.screen_feed_start',
      epoch: 1,
    });
  });

  it('starts automatically during an active call and sends frames after the starting acknowledgement', async () => {
    const { ws, feedId } = await feeding();
    expect(ws.text()).toContainEqual({
      type: 'host.screen_feed_frame',
      epoch: 1,
      feedId,
      image: 'ZmFrZS1qcGVn',
    });
    expect(host!.screenShare.sharing).toBe(true);
  });

  // 【補足】共有停止・ブラウザ側での取り消し・切断・通話終了のいずれでもフィードを止め、
  // その後に届いた古い状態通知（streaming）は無視する。
  it.each(['stop', 'revoke', 'disconnect', 'callEnd'])(
    'cancels the feed on %s and ignores late replies',
    async (operation) => {
      const { ws, feedId } = await feeding();
      await act(async () => {
        if (operation === 'stop') host!.stopSharingScreen();
        else if (operation === 'revoke') shareEnded!();
        else if (operation === 'disconnect') host!.disconnect();
        else
          ws.receive({ type: 'host.state', epoch: 1, status: status('idle') });
      });
      expect(ws.text().at(-1)).toEqual({
        type: 'host.screen_feed_stop',
        epoch: 1,
        feedId,
      });
      await act(async () =>
        ws.receive({
          type: 'host.screen_feed_state',
          epoch: 1,
          feedId,
          phase: 'streaming',
        }),
      );
      expect(host!.screenFeed.phase).not.toBe('streaming');
    },
  );

  // 【補足】通話の世代（epoch）が変わったら、前の通話用の画面共有を取り消す。処理中だった画像の
  // エンコード結果が新しいフィードに流用されて送られないことを確認する（プライバシー上の境界）。
  it('revokes an active share on a new epoch before any new feed can reuse its pending encode', async () => {
    let resolve!: (frame: {
      image: string;
      width: number;
      height: number;
    }) => void;
    shareHandle.grab.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const { ws, feedId } = await feeding();
    await act(async () => {
      ws.receive({ type: 'host.state', epoch: 2, status: status('listening') });
      const latestStart = ws
        .text()
        .filter((message) => message['type'] === 'host.screen_feed_start')
        .at(-1)!;
      ws.receive({
        type: 'host.screen_feed_state',
        epoch: 2,
        feedId: latestStart['feedId'],
        phase: 'starting',
      });
      resolve({ image: 'old-feed', width: 1, height: 1 });
    });
    expect(ws.text()).toContainEqual({
      type: 'host.screen_feed_stop',
      epoch: 1,
      feedId,
    });
    expect(ws.text().some((message) => message['image'] === 'old-feed')).toBe(
      false,
    );
    expect(host!.screenFeed.phase).toBe('stopped');
    expect(host!.screenShare.sharing).toBe(false);
    expect(shareHandle.stop).toHaveBeenCalled();
    expect(shareHandle.grab).toHaveBeenCalledTimes(1);
    expect(
      ws
        .text()
        .filter((message) => message['type'] === 'host.screen_feed_start'),
    ).toHaveLength(1);
  });

  // 【補足】エラーになったフィードは定期的な状態通知のたびに再開しない（無限再試行を防ぐ）が、
  // ユーザーが改めて共有を始めれば新しいフィードを開始できる。
  it('does not retry an errored feed on periodic state updates but permits a new share', async () => {
    const { ws, feedId } = await feeding();
    await act(async () => {
      ws.receive({
        type: 'host.screen_feed_state',
        epoch: 1,
        feedId,
        phase: 'error',
        message: 'failed',
      });
      ws.receive({ type: 'host.state', epoch: 1, status: status('listening') });
      ws.receive({ type: 'host.state', epoch: 1, status: status('thinking') });
    });
    expect(host!.screenFeed.phase).toBe('error');
    expect(
      ws
        .text()
        .filter((message) => message['type'] === 'host.screen_feed_start'),
    ).toHaveLength(1);
    await act(async () => host!.startSharingScreen());
    expect(
      ws
        .text()
        .filter((message) => message['type'] === 'host.screen_feed_start'),
    ).toHaveLength(2);
  });

  // 【補足】画面選択ダイアログを開いている間に通話が終わったら、後から選ばれた共有はすぐ停止する。
  it.each(['listening', 'starting'])(
    'discards a pending screen picker when a %s call ends',
    async (state) => {
      await render();
      const ws = await connected();
      let resolve!: (value: typeof shareHandle) => void;
      startShare.mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      );
      let pending!: Promise<void>;
      await act(async () => {
        ws.receive({ type: 'host.state', epoch: 1, status: status(state) });
        pending = host!.startSharingScreen();
        ws.receive({ type: 'host.state', epoch: 1, status: status('idle') });
      });
      await act(async () => {
        resolve(shareHandle);
        await pending;
      });
      expect(host!.screenShare.sharing).toBe(false);
      expect(shareHandle.stop).toHaveBeenCalled();
    },
  );
});
