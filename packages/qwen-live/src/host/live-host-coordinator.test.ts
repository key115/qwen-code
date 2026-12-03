/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - ./live-host-coordinator.ts（LiveHostCoordinator: ネイティブ Live Host アプリとデーモン間の
//   WebSocket プロトコルを管理するクラス）の単体テスト。
// - 本物の WebSocket は使わず、FakeSocket（EventEmitter ベースの偽ソケット）を attachHost() に渡し、
//   Host からの受信（receive / receiveAudio）とデーモンからの送信（sent 配列）を直接操作・観察する。
// - 主な検証テーマ:
//   1. 接続の受け入れ（nonce 確認・hello 検証・重複接続拒否・ハートビート切れ）
//   2. 利用可否の判定（権限・自己診断・Appshot・プロバイダー状態による hard gate）
//   3. 通話のエポック（世代番号）管理と、古いエポック宛てのメッセージ/音声の破棄
//   4. 出力音声の outputId 管理と再生通知（playback_started/completed）のルーティング
//   5. 視覚入力（画面/カメラ、オンデマンド/ライブフィード、ディスプレイ指定）のキャプチャ要求と検証
//   6. ショートカット変更・言語変更・メモリ RPC・サブエージェント状態などの付加機能
// - WebSocket のクローズコード（テスト中で頻出）:
//   1001=終了（going away）, 1002=プロトコル違反（不正メッセージ）, 1009=メッセージ不正/大きすぎ,
//   4003=デーモン nonce 不一致, 4006=互換性のない Host, 4008=ハートビート切れ, 4009=既に別の Host が接続中
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LiveLogger } from '../logger.js';
import { SubagentsLedger } from '../subagents/ledger.js';
import {
  LiveHostCoordinator,
  LiveUnavailableError,
} from './live-host-coordinator.js';
import {
  LIVE_HOST_BUNDLE_ID,
  LIVE_HOST_PROTOCOL_VERSION,
  LIVE_INPUT_AUDIO_EPOCH_BYTES,
  LIVE_OUTPUT_AUDIO_EPOCH_BYTES,
  LIVE_OUTPUT_AUDIO_HEADER_BYTES,
  type LiveDaemonMessage,
  type LiveHostHello,
  type LiveMemoryAction,
  type LiveMemoryResult,
  type LiveMemoryState,
} from './types.js';

// 【補足】ws の WebSocket の代わりに使う偽ソケット。コーディネーターが使うメンバー
// （readyState / bufferedAmount / send / close と 'message' / 'close' イベント）だけを実装する。
// - sent: コーディネーターが送ったデータ（JSON 文字列またはバイナリ音声フレーム）を記録する
// - receive(): Host からの JSON テキストフレーム受信を模擬（第 2 引数 false = テキスト）
// - receiveAudio(): 「8 バイトのエポック（ビッグエンディアン）+ PCM16」形式の入力音声バイナリを模擬
// - receiveRawAudio(): エポックヘッダーの無い不正なバイナリを模擬（拒否されることの確認用）
// - messages() / outputFrames(): 送信記録を JSON メッセージ / 出力音声フレーム（epoch・outputId・音声）に分解する
class FakeSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  bufferedAmount = 0;
  readonly sent: Array<string | Uint8Array> = [];
  closeCode?: number;

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }

  close(code?: number): void {
    this.closeCode = code;
    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }

  receive(message: unknown): void {
    const data =
      typeof message === 'string'
        ? Buffer.from(message)
        : Buffer.from(JSON.stringify(message));
    this.emit('message', data, false);
  }

  receiveAudio(epoch: number, bytes: readonly number[]): void {
    const frame = Buffer.alloc(LIVE_INPUT_AUDIO_EPOCH_BYTES + bytes.length);
    frame.writeBigUInt64BE(BigInt(epoch), 0);
    Buffer.from(bytes).copy(frame, LIVE_INPUT_AUDIO_EPOCH_BYTES);
    this.emit('message', frame, true);
  }

  receiveRawAudio(bytes: readonly number[]): void {
    this.emit('message', Buffer.from(bytes), true);
  }

  messages(): LiveDaemonMessage[] {
    return this.sent
      .filter((value): value is string => typeof value === 'string')
      .map((value) => JSON.parse(value) as LiveDaemonMessage);
  }

  outputFrames(): Array<{ epoch: number; outputId: number; audio: Buffer }> {
    return this.sent
      .filter((value): value is Uint8Array => typeof value !== 'string')
      .map((value) => {
        const frame = Buffer.from(value);
        return {
          epoch: Number(frame.readBigUInt64BE(0)),
          outputId: Number(
            frame.readBigUInt64BE(LIVE_OUTPUT_AUDIO_EPOCH_BYTES),
          ),
          audio: frame.subarray(LIVE_OUTPUT_AUDIO_HEADER_BYTES),
        };
      });
  }
}

// 【補足】テスト中に作ったコーディネーター。afterEach で dispose() してタイマー等を確実に止める。
const coordinators: LiveHostCoordinator[] = [];

// 【補足】全権限が granted・全自己診断が OK の「完全に準備できた Host」の host.hello を作る。
// overrides で一部だけ差し替えて、権限拒否や旧バージョンの Host を表現する
// （Partial<T> は全プロパティを省略可能にした型。...overrides のスプレッドで後勝ち上書き）。
function readyHello(overrides: Partial<LiveHostHello> = {}): LiveHostHello {
  return {
    type: 'host.hello',
    displayCaptureV1: true,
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
    ...overrides,
  };
}

// 【補足】テスト用のコーディネーターを作る。プロバイダーは常に ready、Appshot も ready に設定済み。
// ConstructorParameters<typeof X>[0] は「X のコンストラクタの第 1 引数の型」を取り出す型演算で、
// それを Partial にしてテストごとに必要なオプションだけ渡せるようにしている。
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

// 【補足】偽ソケットを接続（正しいデーモン nonce で attachHost）し、hello を受信させて「準備完了の Host」にする。
// `as unknown as WebSocket` は型の強制変換（Java のキャストより緩く、実行時チェックは無い）。
function connectReady(
  value: LiveHostCoordinator,
  hello = readyHello(),
): FakeSocket {
  const socket = new FakeSocket();
  value.attachHost(socket as unknown as WebSocket, value.daemonInstanceNonce);
  socket.receive(hello);
  return socket;
}

// 【補足】各テスト後にコーディネーターを破棄し、偽タイマー（vi.useFakeTimers）を使ったテストの影響を戻す。
afterEach(() => {
  for (const value of coordinators.splice(0)) value.dispose();
  vi.useRealTimers();
});

describe('LiveHostCoordinator', () => {
  // 【補足】画面キャプチャの範囲: screenScope='display' 指定時は設定済みのディスプレイ UUID 全体を要求し、
  // 指定しない通常のオンデマンドキャプチャ（Appshot）は従来どおりウィンドウ単位のまま（screenScope を付けない）こと。
  // あわせて、Host が大文字で返した displayId を正規化して受け入れること、デバッグログには画像本体ではなく
  // SHA-256 ハッシュ先頭 16 文字（frameHash）だけが出ること（画面内容をログに漏らさない）も確認する。
  it('requests the selected full display for monitors but keeps Appshot window-scoped', async () => {
    const displayId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const debug = vi.fn();
    const value = coordinator({
      logger: {
        debug,
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      } as unknown as LiveLogger,
      visualInput: {
        source: 'screen',
        mode: 'on-demand',
        screenDisplayId: displayId,
        fps: 1,
        liveWidth: 1280,
        liveHeight: 720,
      },
    });
    const socket = connectReady(value);
    const call = value.start('resume');
    value.setCoordinator(call.epoch, {
      workspaceCwd: '/fixture',
      sessionId: 'coordinator-1',
    });
    const capture = value.captureVisualContext('coordinator-1', {
      persistAsset: false,
      screenScope: 'display',
    });
    const request = socket
      .messages()
      .findLast((message) => message.type === 'host.capture_visual');
    expect(request).toMatchObject({
      source: 'screen',
      screenScope: 'display',
      screenDisplayId: displayId,
      snapshotWidth: 1280,
      snapshotHeight: 720,
      persistAsset: false,
    });
    if (!request || request.type !== 'host.capture_visual')
      throw new Error('Missing capture');
    const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
    socket.receive({
      type: 'host.visual_capture_result',
      requestId: request.requestId,
      success: true,
      source: 'screen',
      screenScope: 'display',
      displayId: displayId.toUpperCase(),
      image,
      width: 1280,
      height: 720,
      appName: 'Display',
      accessibilityText: '',
    });
    await expect(capture).resolves.toMatchObject({
      source: 'screen',
      screenScope: 'display',
      displayId,
    });
    const captureLog = debug.mock.calls
      .map(([message]) => String(message))
      .find((message) => message.startsWith('visual.capture_completed '));
    const expectedHash = createHash('sha256')
      .update(Buffer.from(image, 'base64'))
      .digest('hex')
      .slice(0, 16);
    expect(captureLog).toContain(`"frameHash":"${expectedHash}"`);
    expect(captureLog).not.toContain(image);
    const window = value.captureVisualContext('coordinator-1', {
      persistAsset: false,
    });
    const windowRequest = socket
      .messages()
      .findLast((message) => message.type === 'host.capture_visual');
    expect(windowRequest).not.toHaveProperty('screenScope');
    expect(windowRequest).not.toHaveProperty('screenDisplayId');
    value.stop();
    await expect(window).rejects.toThrow();
  });

  // 【補足】displayCaptureV1 を宣言しない旧 Host に全画面キャプチャを頼んだ場合、黙ってウィンドウキャプチャに
  // すり替えず、エラーにすること（host.capture_visual が 1 件も送られない）。
  it('fails full-display capture against an old Host without silently requesting a window', async () => {
    const value = coordinator();
    const socket = connectReady(
      value,
      readyHello({ displayCaptureV1: undefined }),
    );
    const call = value.start('resume');
    value.setCoordinator(call.epoch, {
      workspaceCwd: '/fixture',
      sessionId: 'coordinator-1',
    });
    await expect(
      value.captureVisualContext('coordinator-1', {
        screenScope: 'display',
        persistAsset: false,
      }),
    ).rejects.toThrow('full-display');
    expect(
      socket
        .messages()
        .filter((message) => message.type === 'host.capture_visual'),
    ).toHaveLength(0);
  });

  // 【補足】画面のライブフィードではアクセシビリティ権限や Appshot は不要で、画面収録権限だけで利用可能になること。
  // 一方、全画面キャプチャに対応しない旧 Host では blocker が host_version（バージョン不適合）になること。
  it('requires only Screen Recording for full-display Live Feed and rejects old Host support', () => {
    const value = coordinator({
      visualInput: {
        source: 'screen',
        mode: 'live-feed',
        fps: 1,
        liveWidth: 1280,
        liveHeight: 720,
      },
    });
    connectReady(
      value,
      readyHello({
        permissions: {
          microphone: 'granted',
          camera: 'denied',
          accessibility: 'denied',
          screenRecording: 'granted',
        },
        selfChecks: {
          audioInput: true,
          audioOutput: true,
          globalShortcut: true,
          appshot: false,
        },
      }),
    );
    expect(value.getStatus().available).toBe(true);
    expect(value.getStatus().requirements).not.toHaveProperty('accessibility');
    const old = coordinator({
      visualInput: {
        source: 'screen',
        mode: 'live-feed',
        fps: 1,
        liveWidth: 1280,
        liveHeight: 720,
      },
    });
    connectReady(old, readyHello({ displayCaptureV1: undefined }));
    expect(old.getStatus().blocker).toBe('host_version');
  });

  // 【補足】指定と違うディスプレイのキャプチャ結果は拒否すること。ライブフィードでも、screenScope/displayId が
  // 無いフレームや別ディスプレイのフレームは捨て、設定ディスプレイのフレームだけを onInputImage に渡すこと。
  it('rejects wrong-display monitor captures and screen feeds lacking matching full-display identity', async () => {
    const displayId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const otherDisplayId = '11111111-2222-3333-4444-555555555555';
    const onInputImage = vi.fn();
    const value = coordinator({
      visualInput: {
        source: 'screen',
        mode: 'on-demand',
        screenDisplayId: displayId,
        fps: 1,
        liveWidth: 1280,
        liveHeight: 720,
      },
      handlers: { onInputImage },
    });
    const socket = connectReady(value);
    const call = value.start('resume');
    value.setCoordinator(call.epoch, {
      workspaceCwd: '/fixture',
      sessionId: 'coordinator-1',
    });
    const capture = value.captureVisualContext('coordinator-1', {
      screenScope: 'display',
      persistAsset: false,
    });
    const request = socket
      .messages()
      .findLast((message) => message.type === 'host.capture_visual');
    if (!request || request.type !== 'host.capture_visual')
      throw new Error('Missing capture');
    const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
    socket.receive({
      type: 'host.visual_capture_result',
      requestId: request.requestId,
      success: true,
      source: 'screen',
      screenScope: 'display',
      displayId: otherDisplayId,
      image,
      width: 1280,
      height: 720,
      appName: 'Display',
      accessibilityText: '',
    });
    await expect(capture).rejects.toThrow();
    socket.receive({
      type: 'host.visual_settings',
      epoch: call.epoch,
      source: 'screen',
      mode: 'live-feed',
      permissions: readyHello().permissions,
      appshot: true,
    });
    socket.receive({
      type: 'host.visual_frame',
      epoch: call.epoch,
      source: 'screen',
      image,
    });
    socket.receive({
      type: 'host.visual_frame',
      epoch: call.epoch,
      source: 'screen',
      screenScope: 'display',
      displayId: otherDisplayId,
      image,
    });
    socket.receive({
      type: 'host.visual_frame',
      epoch: call.epoch,
      source: 'screen',
      screenScope: 'display',
      displayId,
      image,
    });
    expect(onInputImage).toHaveBeenCalledExactlyOnceWith({
      epoch: call.epoch,
      callId: call.callId,
      source: 'screen',
      displayId,
      image,
    });
  });

  // 【補足】Host の UI でディスプレイが選ばれたら onScreenDisplayChange で保存すること。ソース/モードを
  // カメラに切り替えてもディスプレイ選択は保持されること。保存が失敗（例外）した場合は設定を変えずに
  // host.error を送ること（fail closed: 失敗時は安全側＝変更しない側に倒す）。
  it('persists explicit display changes while idle, retains selection across mode changes, and fails closed on save errors', () => {
    const displayId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const onScreenDisplayChange = vi.fn();
    const value = coordinator({ onScreenDisplayChange });
    const socket = connectReady(value);
    const settings = {
      type: 'host.visual_settings',
      epoch: 0,
      source: 'screen',
      mode: 'on-demand',
      permissions: readyHello().permissions,
      appshot: true,
    };
    socket.receive({ ...settings, screenDisplayId: displayId });
    expect(onScreenDisplayChange).toHaveBeenCalledExactlyOnceWith(displayId);
    socket.receive({ ...settings, source: 'camera', mode: 'live-feed' });
    expect(socket.messages().at(-1)).toMatchObject({
      visualInput: {
        source: 'camera',
        mode: 'live-feed',
        screenDisplayId: displayId,
      },
    });
    onScreenDisplayChange.mockImplementationOnce(() => {
      throw new Error('disk failed');
    });
    socket.receive({ ...settings, screenDisplayId: 'primary' });
    expect(socket.messages().at(-1)).toMatchObject({
      visualInput: {
        source: 'camera',
        mode: 'live-feed',
        screenDisplayId: displayId,
      },
    });
    expect(socket.messages().at(-2)).toMatchObject({ type: 'host.error' });
  });

  // 【補足】キャプチャ待ちの間にディスプレイ設定が変わったら、その要求は 'visual settings changed' で失敗させる
  // （古い設定で撮った画像を新しい設定の結果として使わないため）。
  it('invalidates pending captures on display changes and ignores their late result', async () => {
    const value = coordinator();
    const socket = connectReady(value);
    const call = value.start('resume');
    value.setCoordinator(call.epoch, {
      workspaceCwd: '/fixture',
      sessionId: 'coordinator-1',
    });
    const capture = value.captureVisualContext('coordinator-1', {
      screenScope: 'display',
      persistAsset: false,
    });
    socket.receive({
      type: 'host.visual_settings',
      epoch: call.epoch,
      source: 'screen',
      mode: 'on-demand',
      screenDisplayId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      permissions: readyHello().permissions,
      appshot: true,
    });
    await expect(capture).rejects.toThrow('visual settings changed');
  });

  // 【補足】停止（stop）の後処理が成功しても失敗しても、停止中に送った出力音声の「再生の持ち主」がリセットされること。
  // 手順: 1 回目の通話で音声を送り停止 → 停止完了後に古い outputId の playback_completed が届く →
  // 2 回目の通話の outputId は古いものより大きく、その再生開始/完了通知がそれぞれ 2 回ずつ正しく届くこと。
  // finishStop は onStop が返す Promise の resolve を外に取り出したもので、停止完了のタイミングをテストから制御する。
  // `let x!: T` の `!` は「使う前に必ず代入される」とコンパイラに伝える明確代入アサーション。
  // expect.soft は失敗しても即座にテストを止めず、残りの検証も続けるアサーション。
  it.each(['success', 'failure'] as const)(
    'R1-7 resets drained-call playback ownership after stop %s',
    async (outcome) => {
      let finishStop!: (result: void | { error: string }) => void;
      const onPlaybackStarted = vi.fn();
      const onPlaybackCompleted = vi.fn();
      const value = coordinator({
        handlers: {
          onPlaybackStarted,
          onPlaybackCompleted,
          onStop: () =>
            new Promise<void | { error: string }>((resolve) => {
              finishStop = resolve;
            }),
        },
      });
      const socket = connectReady(
        value,
        readyHello({ capabilities: { outputAudioEndMarkerV1: true } }),
      );
      const first = value.start('resume');
      value.sendOutputAudio(first.epoch, Buffer.from([1, 0]));
      value.stop();
      expect(value.sendOutputAudio(first.epoch, Buffer.from([2, 0]))).toBe(
        true,
      );
      const drainedOutput = socket.outputFrames().at(-1)!.outputId;
      value.finishOutputAudio(first.epoch);
      finishStop(outcome === 'failure' ? { error: 'drain failed' } : undefined);
      await vi.waitFor(() => expect(value.getStatus().callId).toBeUndefined());
      socket.receive({
        type: 'host.playback_completed',
        epoch: first.epoch,
        outputId: drainedOutput,
      });

      const second = value.start('resume');
      for (let burst = 0; burst < 2; burst += 1) {
        value.sendOutputAudio(second.epoch, Buffer.from([3, 0]));
        const outputId = socket.outputFrames().at(-1)!.outputId;
        expect(outputId).toBeGreaterThan(drainedOutput);
        value.finishOutputAudio(second.epoch);
        socket.receive({
          type: 'host.playback_started',
          epoch: second.epoch,
          outputId,
        });
        socket.receive({
          type: 'host.playback_completed',
          epoch: second.epoch,
          outputId,
        });
      }
      expect.soft(onPlaybackStarted).toHaveBeenCalledTimes(2);
      expect(onPlaybackCompleted).toHaveBeenCalledTimes(2);
    },
  );

  // 【補足】サブエージェント（タスク）状態の配信: subagentsV1 対応 Host には welcome でスナップショットを送り、
  // 更新時は host.subagents メッセージだけを送ること（通話状態は idle のまま変わらない）。
  // getSubagents が無いデーモン、または対応を宣言しない旧 Host には一切送らないこと（後方互換）。
  // SubagentsLedger は本物を使い、upsert で状態を変えてから refreshSubagentsState() を呼んでいる。
  it('publishes optional task snapshots on handshake and separate updates without changing call state', () => {
    const ledger = new SubagentsLedger();
    const value = coordinator({ getSubagents: () => ledger.snapshot() });
    const socket = connectReady(value, {
      ...readyHello(),
      subagentsV1: true,
    } as LiveHostHello);
    expect(
      socket.messages().find((message) => message.type === 'host.welcome'),
    ).toHaveProperty('subagentsV1.revision', 0);
    socket.sent.length = 0;
    ledger.upsert({
      id: 'harness:job_1',
      kind: 'harness',
      title: 'Task',
      request: 'Task',
      status: 'running',
      createdAt: 1,
      updatedAt: 1,
    });
    value.refreshSubagentsState();
    expect(socket.messages()).toEqual([
      { type: 'host.subagents', subagentsV1: ledger.snapshot() },
    ]);
    expect(value.getStatus().state).toBe('idle');
    const legacy = coordinator();
    const legacySocket = connectReady(legacy);
    expect(
      legacySocket
        .messages()
        .find((message) => message.type === 'host.welcome'),
    ).not.toHaveProperty('subagentsV1');
    legacySocket.sent.length = 0;
    legacy.refreshSubagentsState();
    expect(legacySocket.sent).toEqual([]);
    const oldHostCoordinator = coordinator({
      getSubagents: () => ledger.snapshot(),
    });
    const oldHost = connectReady(oldHostCoordinator);
    expect(
      oldHost.messages().find((message) => message.type === 'host.welcome'),
    ).not.toHaveProperty('subagentsV1');
    oldHost.sent.length = 0;
    oldHostCoordinator.refreshSubagentsState();
    expect(oldHost.sent).toEqual([]);
  });
  // 【補足】UI 言語の変更（host.language_action）: welcome で現在の言語を通知し、通話中でも変更でき、結果を
  // host.language_result と host.state で返すこと。同じ requestId の再送は保存処理を二重実行せずに
  // キャッシュした結果を返すこと（冪等性）。古いエポック宛ての要求は保存せず ok: false を返すこと。
  it('advertises and persists language independently of Memory during a call', () => {
    let language: 'en' | 'zh-CN' = 'en';
    const onLanguageAction = vi.fn((next: 'en' | 'zh-CN') => ({
      language: (language = next),
    }));
    const value = coordinator({
      getUiLanguage: () => ({ language }),
      onLanguageAction,
    });
    const socket = connectReady(value);
    expect(
      socket.messages().find((message) => message.type === 'host.welcome'),
    ).toMatchObject({ uiLanguageV1: { language: 'en' } });
    const call = value.start('resume');
    const action = {
      type: 'host.language_action',
      requestId: 'language-1',
      epoch: call.epoch,
      language: 'zh-CN',
    };
    socket.receive(action);
    socket.receive(action);
    expect(onLanguageAction).toHaveBeenCalledOnce();
    expect(
      socket
        .messages()
        .filter((message) => message.type === 'host.language_result'),
    ).toEqual([
      {
        type: 'host.language_result',
        requestId: 'language-1',
        ok: true,
        uiLanguageV1: { language: 'zh-CN' },
      },
      {
        type: 'host.language_result',
        requestId: 'language-1',
        ok: true,
        uiLanguageV1: { language: 'zh-CN' },
      },
    ]);
    expect(
      socket
        .messages()
        .filter((message) => message.type === 'host.state')
        .at(-1),
    ).toMatchObject({ uiLanguageV1: { language: 'zh-CN' } });
    expect(value.getStatus().callId).toBe(call.callId);
    socket.receive({
      ...action,
      requestId: 'language-stale',
      epoch: call.epoch - 1,
    });
    expect(onLanguageAction).toHaveBeenCalledOnce();
    expect(
      socket
        .messages()
        .filter((message) => message.type === 'host.language_result')
        .at(-1),
    ).toMatchObject({ ok: false, uiLanguageV1: { language: 'zh-CN' } });
  });

  // 【補足】言語変更の異常系: 保存が例外を投げたら ok: false を返し、内部エラーの文言（private disk error）を
  // Host に漏らさないこと。未対応の言語（'fr'）は不正メッセージとして 1002 で切断すること。
  // onLanguageAction が無いデーモンでは welcome に uiLanguageV1 を載せず、要求には ok: false を返すこと。
  it('rejects malformed or unsupported language requests and reports failed saves without changing language', () => {
    const save = vi.fn(() => {
      throw new Error('private disk error');
    });
    const value = coordinator({
      getUiLanguage: () => ({ language: 'en' }),
      onLanguageAction: save,
    });
    const socket = connectReady(value);
    socket.receive({
      type: 'host.language_action',
      requestId: 'failed',
      epoch: 0,
      language: 'zh-CN',
    });
    const failure = socket
      .messages()
      .find((message) => message.type === 'host.language_result');
    expect(failure).toMatchObject({
      ok: false,
      uiLanguageV1: { language: 'en' },
    });
    expect(JSON.stringify(failure)).not.toContain('private disk error');
    socket.receive({
      type: 'host.language_action',
      requestId: 'bad',
      epoch: 0,
      language: 'fr',
    });
    expect(socket.closeCode).toBe(1002);
    expect(save).toHaveBeenCalledOnce();
    const legacy = coordinator();
    const legacySocket = connectReady(legacy);
    expect(
      legacySocket
        .messages()
        .find((message) => message.type === 'host.welcome'),
    ).not.toHaveProperty('uiLanguageV1');
    legacySocket.receive({
      type: 'host.language_action',
      requestId: 'unsupported',
      epoch: 0,
      language: 'en',
    });
    expect(
      legacySocket
        .messages()
        .find((message) => message.type === 'host.language_result'),
    ).toMatchObject({ ok: false });
  });

  // 【補足】daemonShutdownV1（Host からデーモンを終了できる機能）は、オプションで明示的に有効化された
  // 単体デーモンのときだけ welcome で宣言されること（qwen serve 組み込み版では Host に終了させない）。
  it('advertises process shutdown only when explicitly owned by a standalone daemon', () => {
    for (const enabled of [false, true]) {
      const value = coordinator({ daemonShutdownV1: enabled });
      const socket = connectReady(value);
      const welcome = socket
        .messages()
        .find((message) => message.type === 'host.welcome');
      expect(welcome).toBeDefined();
      expect(
        welcome && 'daemonShutdownV1' in welcome
          ? welcome.daemonShutdownV1
          : undefined,
      ).toBe(enabled ? true : undefined);
    }
  });

  // 【補足】subagentsControlV1（サブエージェント操作機能）も同様に、有効化されたときだけ宣言されること。
  it('advertises subagent management only when the standalone daemon owns the control route', () => {
    for (const enabled of [false, true]) {
      const value = coordinator({ subagentsControlV1: enabled });
      const welcome = connectReady(value)
        .messages()
        .find((message) => message.type === 'host.welcome');
      expect(
        welcome && 'subagentsControlV1' in welcome
          ? welcome.subagentsControlV1
          : undefined,
      ).toBe(enabled ? true : undefined);
    }
  });

  // 【補足】Host からの再生通知（playback_started / playback_completed）は、現在の通話エポックかつ
  // 現在の出力世代（outputId）のものだけをハンドラーに渡すこと。
  // 確認の流れ:
  //   1. 通話前の通知は無視 → 2. 送った 2 フレームは同じ outputId=1 →
  //   3. 古いエポックや未知の outputId=2 の通知は無視 → 4. clearOutput（割り込み等で出力破棄）後は outputId=2 になり、
  //   古い outputId=1 の completed は無視 → 5. finishOutputAudio（出力の終わり）を呼んで初めて completed が届く →
  //   6. 停止後の通知は無視
  it('routes playback receipts only for the active output generation', () => {
    const onPlaybackStarted = vi.fn();
    const onPlaybackCompleted = vi.fn();
    const value = coordinator({
      handlers: { onPlaybackStarted, onPlaybackCompleted },
    });
    const socket = connectReady(value);

    socket.receive({ type: 'host.playback_started', epoch: 0, outputId: 1 });
    socket.receive({
      type: 'host.playback_completed',
      epoch: 0,
      outputId: 1,
    });
    expect(onPlaybackStarted).not.toHaveBeenCalled();
    expect(onPlaybackCompleted).not.toHaveBeenCalled();

    const call = value.start('resume');
    expect(value.sendOutputAudio(call.epoch, Buffer.from([1, 0]))).toBe(true);
    expect(value.sendOutputAudio(call.epoch, Buffer.from([2, 0]))).toBe(true);
    const firstFrames = socket.outputFrames();
    expect(firstFrames).toHaveLength(2);
    expect(firstFrames[0]).toEqual({
      epoch: call.epoch,
      outputId: 1,
      audio: Buffer.from([1, 0]),
    });
    expect(firstFrames[1]).toEqual({
      epoch: call.epoch,
      outputId: 1,
      audio: Buffer.from([2, 0]),
    });
    socket.receive({
      type: 'host.playback_started',
      epoch: call.epoch - 1,
      outputId: 1,
    });
    socket.receive({
      type: 'host.playback_completed',
      epoch: call.epoch - 1,
      outputId: 1,
    });
    socket.receive({
      type: 'host.playback_started',
      epoch: call.epoch,
      outputId: 2,
    });
    socket.receive({
      type: 'host.playback_started',
      epoch: call.epoch,
      outputId: 1,
    });

    expect(onPlaybackStarted).toHaveBeenCalledExactlyOnceWith({
      epoch: call.epoch,
    });
    expect(onPlaybackCompleted).not.toHaveBeenCalled();

    value.clearOutput(call.epoch);
    expect(value.sendOutputAudio(call.epoch, Buffer.from([3, 0]))).toBe(true);
    const secondFrame = socket.outputFrames().at(-1);
    expect(secondFrame).toEqual({
      epoch: call.epoch,
      outputId: 2,
      audio: Buffer.from([3, 0]),
    });
    socket.receive({
      type: 'host.playback_completed',
      epoch: call.epoch,
      outputId: 1,
    });
    expect(onPlaybackCompleted).not.toHaveBeenCalled();
    socket.receive({
      type: 'host.playback_started',
      epoch: call.epoch,
      outputId: 2,
    });
    socket.receive({
      type: 'host.playback_completed',
      epoch: call.epoch,
      outputId: 2,
    });
    expect(onPlaybackStarted).toHaveBeenCalledTimes(2);
    expect(onPlaybackCompleted).not.toHaveBeenCalled();
    value.finishOutputAudio(call.epoch - 1);
    expect(onPlaybackCompleted).not.toHaveBeenCalled();
    value.finishOutputAudio(call.epoch);
    expect(onPlaybackCompleted).toHaveBeenCalledOnce();
    expect(onPlaybackCompleted).toHaveBeenCalledWith({ epoch: call.epoch });

    value.stop();
    socket.receive({
      type: 'host.playback_started',
      epoch: call.epoch,
      outputId: 2,
    });
    socket.receive({
      type: 'host.playback_completed',
      epoch: call.epoch,
      outputId: 2,
    });
    expect(onPlaybackStarted).toHaveBeenCalledTimes(2);
    expect(onPlaybackCompleted).toHaveBeenCalledOnce();
  });

  // 【補足】出力音声が途切れ途切れ（バースト）に届いても、finishOutputAudio が呼ばれるまでは同じ outputId を使い続けること。
  // 途中で Host が「再生し終わった」と言っても、まだ続きがあるので完了扱いにしない。
  it('keeps one output id across audio bursts until the stream is finished', () => {
    const onPlaybackCompleted = vi.fn();
    const value = coordinator({ handlers: { onPlaybackCompleted } });
    const socket = connectReady(value);
    const call = value.start('resume');

    expect(value.sendOutputAudio(call.epoch, Buffer.from([1, 0]))).toBe(true);
    socket.receive({
      type: 'host.playback_completed',
      epoch: call.epoch,
      outputId: 1,
    });
    expect(onPlaybackCompleted).not.toHaveBeenCalled();

    expect(value.sendOutputAudio(call.epoch, Buffer.from([2, 0]))).toBe(true);
    expect(socket.outputFrames()).toEqual([
      { epoch: call.epoch, outputId: 1, audio: Buffer.from([1, 0]) },
      { epoch: call.epoch, outputId: 1, audio: Buffer.from([2, 0]) },
    ]);

    value.finishOutputAudio(call.epoch);
    expect(onPlaybackCompleted).not.toHaveBeenCalled();
    socket.receive({
      type: 'host.playback_completed',
      epoch: call.epoch,
      outputId: 1,
    });
    expect(onPlaybackCompleted).toHaveBeenCalledOnce();

    expect(value.sendOutputAudio(call.epoch, Buffer.from([3, 0]))).toBe(true);
    expect(socket.outputFrames().at(-1)?.outputId).toBe(2);
  });

  // 【補足】outputAudioEndMarkerV1 対応 Host には、出力の終わりを host.output_audio_finished で明示的に伝え、
  // その後に届いた playback_completed で初めて再生完了とすること（途中の completed は無視）。
  it('waits for an end-marker-aware Host to drain every sent audio frame', () => {
    const onPlaybackCompleted = vi.fn();
    const value = coordinator({ handlers: { onPlaybackCompleted } });
    const socket = connectReady(
      value,
      readyHello({
        capabilities: { outputAudioEndMarkerV1: true },
      }),
    );
    const call = value.start('resume');
    expect(
      socket.messages().find((message) => message.type === 'host.welcome'),
    ).toMatchObject({
      capabilities: { outputAudioEndMarkerV1: true },
    });

    expect(value.sendOutputAudio(call.epoch, Buffer.from([1, 0]))).toBe(true);
    expect(value.sendOutputAudio(call.epoch, Buffer.from([2, 0]))).toBe(true);
    socket.receive({
      type: 'host.playback_completed',
      epoch: call.epoch,
      outputId: 1,
    });
    expect(onPlaybackCompleted).not.toHaveBeenCalled();

    value.finishOutputAudio(call.epoch);
    expect(socket.messages()).toContainEqual({
      type: 'host.output_audio_finished',
      epoch: call.epoch,
      outputId: 1,
    });
    expect(onPlaybackCompleted).not.toHaveBeenCalled();

    socket.receive({
      type: 'host.playback_completed',
      epoch: call.epoch,
      outputId: 1,
    });
    expect(onPlaybackCompleted).toHaveBeenCalledOnce();
  });

  // 【補足】終端マーカー対応 Host では finishOutputAudio ごとに outputId を締めて（seal）次の番号に進む。
  // 連続する出力（outputId=1, 2）は 1 つの再生区間として扱い、playback_started は最初の 1 回だけ、
  // playback_completed は最後の outputId=2 の完了時に 1 回だけハンドラーへ届くこと。
  it('seals each marked output and waits for consecutive outputs as one playback window', () => {
    const onPlaybackStarted = vi.fn();
    const onPlaybackCompleted = vi.fn();
    const value = coordinator({
      handlers: { onPlaybackStarted, onPlaybackCompleted },
    });
    const socket = connectReady(
      value,
      readyHello({
        capabilities: { outputAudioEndMarkerV1: true },
      }),
    );
    const call = value.start('resume');

    expect(value.sendOutputAudio(call.epoch, Buffer.from([1, 0]))).toBe(true);
    value.finishOutputAudio(call.epoch);
    expect(value.sendOutputAudio(call.epoch, Buffer.from([2, 0]))).toBe(true);
    expect(socket.outputFrames()).toEqual([
      { epoch: call.epoch, outputId: 1, audio: Buffer.from([1, 0]) },
      { epoch: call.epoch, outputId: 2, audio: Buffer.from([2, 0]) },
    ]);
    expect(
      socket
        .messages()
        .filter((message) => message.type === 'host.output_audio_finished'),
    ).toEqual([
      {
        type: 'host.output_audio_finished',
        epoch: call.epoch,
        outputId: 1,
      },
    ]);

    socket.receive({
      type: 'host.playback_started',
      epoch: call.epoch,
      outputId: 1,
    });
    socket.receive({
      type: 'host.playback_started',
      epoch: call.epoch,
      outputId: 2,
    });
    expect(onPlaybackStarted).toHaveBeenCalledOnce();

    socket.receive({
      type: 'host.playback_completed',
      epoch: call.epoch,
      outputId: 1,
    });
    expect(onPlaybackCompleted).not.toHaveBeenCalled();

    value.finishOutputAudio(call.epoch);
    expect(
      socket
        .messages()
        .filter((message) => message.type === 'host.output_audio_finished'),
    ).toEqual([
      {
        type: 'host.output_audio_finished',
        epoch: call.epoch,
        outputId: 1,
      },
      {
        type: 'host.output_audio_finished',
        epoch: call.epoch,
        outputId: 2,
      },
    ]);
    socket.receive({
      type: 'host.playback_completed',
      epoch: call.epoch,
      outputId: 2,
    });
    expect(onPlaybackCompleted).toHaveBeenCalledExactlyOnceWith({
      epoch: call.epoch,
    });
  });

  // 【補足】視覚入力の設定を welcome で通知し、ライブフィードのフレームは「設定中のソース（camera）かつ現在のエポック」
  // のものだけを onInputImage に渡すこと。Host から設定変更（host.visual_settings）が届いたら
  // onVisualSettings に通知し、host.state で新しい設定を配信すること。
  it('advertises visual settings and routes only matching Live Feed frames', () => {
    const onInputImage = vi.fn();
    const onVisualSettings = vi.fn();
    const value = coordinator({
      visualInput: {
        source: 'camera',
        mode: 'live-feed',
        fps: 2,
        liveWidth: 1280,
        liveHeight: 720,
      },
      handlers: { onInputImage, onVisualSettings },
    });
    const socket = connectReady(value);
    expect(
      socket.messages().find((message) => message.type === 'host.welcome'),
    ).toMatchObject({
      visualInput: {
        source: 'camera',
        mode: 'live-feed',
        fps: 2,
        liveWidth: 1280,
        liveHeight: 720,
      },
    });

    const call = value.start('resume');
    const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
    socket.receive({
      type: 'host.visual_frame',
      epoch: call.epoch,
      source: 'camera',
      image,
    });
    socket.receive({
      type: 'host.visual_frame',
      epoch: call.epoch,
      source: 'screen',
      image,
    });
    socket.receive({
      type: 'host.visual_frame',
      epoch: call.epoch - 1,
      source: 'camera',
      image,
    });

    expect(onInputImage).toHaveBeenCalledTimes(1);
    expect(onInputImage).toHaveBeenCalledWith({
      epoch: call.epoch,
      callId: call.callId,
      source: 'camera',
      image,
    });
    socket.receive({
      type: 'host.visual_settings',
      epoch: call.epoch,
      source: 'screen',
      mode: 'on-demand',
      permissions: {
        camera: 'granted',
        accessibility: 'granted',
        screenRecording: 'granted',
      },
      appshot: true,
    });
    expect(onVisualSettings).toHaveBeenCalledWith({
      epoch: call.epoch,
      callId: call.callId,
      visualInput: {
        source: 'screen',
        mode: 'on-demand',
        fps: 2,
        liveWidth: 1280,
        liveHeight: 720,
      },
    });
    expect(socket.messages().at(-1)).toMatchObject({
      type: 'host.state',
      visualInput: {
        source: 'screen',
        mode: 'on-demand',
        fps: 2,
        liveWidth: 1280,
        liveHeight: 720,
      },
    });
    value.stop();
  });

  // 【補足】JPEG でない画像データのフレームは信頼境界で拒否し、1002 で切断すること（ハンドラーには渡さない）。
  it('rejects a malformed visual frame at the Host protocol boundary', () => {
    const onInputImage = vi.fn();
    const value = coordinator({
      visualInput: {
        source: 'camera',
        mode: 'live-feed',
        fps: 1,
        liveWidth: 1280,
        liveHeight: 720,
      },
      handlers: { onInputImage },
    });
    const socket = connectReady(value);
    const call = value.start('resume');

    socket.receive({
      type: 'host.visual_frame',
      epoch: call.epoch,
      source: 'camera',
      image: 'not-a-jpeg',
    });

    expect(onInputImage).not.toHaveBeenCalled();
    expect(socket.closeCode).toBe(1002);
  });

  // 【補足】フレーム受信ログには受理可否・バイト数・ハッシュだけを出し、画像本体（Base64）を出さないこと（プライバシー保護）。
  it('logs visual-frame acceptance without logging image data', () => {
    const debug = vi.fn();
    const logger = {
      debug,
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    } as unknown as LiveLogger;
    const value = coordinator({
      logger,
      visualInput: {
        source: 'camera',
        mode: 'live-feed',
        fps: 1,
        liveWidth: 1280,
        liveHeight: 720,
      },
      handlers: { onInputImage: () => false },
    });
    const socket = connectReady(value);
    const call = value.start('resume');
    const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');

    socket.receive({
      type: 'host.visual_frame',
      epoch: call.epoch,
      source: 'camera',
      image,
    });

    const visualLog = debug.mock.calls
      .map(([message]) => String(message))
      .find((message) => message.startsWith('visual.frame '));
    expect(visualLog).toContain('"accepted":false');
    expect(visualLog).toContain('"bytes":4');
    expect(visualLog).toContain(
      `"frameHash":"${createHash('sha256')
        .update(Buffer.from(image, 'base64'))
        .digest('hex')
        .slice(0, 16)}"`,
    );
    expect(visualLog).not.toContain(image);
  });

  // 【補足】オンデマンドキャプチャは、setCoordinator で登録された通話中のセッションからしか要求できないこと
  // （worker-1 は拒否）。要求と結果は requestId で対応付けられ、Appshot 情報付きの結果が返ること。
  it('routes one correlated On Demand capture only for the active Live session', async () => {
    const value = coordinator();
    const socket = connectReady(value);
    const call = value.start('resume');
    value.setCoordinator(call.epoch, {
      workspaceCwd: '/conversations/live-1',
      sessionId: 'coordinator-1',
    });

    await expect(value.captureVisualContext('worker-1')).rejects.toThrow(
      'active Live session',
    );
    const capture = value.captureVisualContext('coordinator-1');
    const request = socket
      .messages()
      .find((message) => message.type === 'host.capture_visual');
    expect(request).toMatchObject({
      type: 'host.capture_visual',
      epoch: call.epoch,
      source: 'screen',
    });
    if (!request || request.type !== 'host.capture_visual') {
      throw new Error('Missing visual capture request');
    }
    const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
    socket.receive({
      type: 'host.visual_capture_result',
      requestId: request.requestId,
      success: true,
      source: 'screen',
      image,
      width: 1280,
      height: 720,
      appName: 'Google Chrome',
      windowTitle: 'LIVE_APP_A',
      accessibilityText: 'AXWindow LIVE_APP_A',
      screenshotPath: '/private/tmp/qwen-live-appshot/test.png',
    });

    await expect(capture).resolves.toEqual({
      source: 'screen',
      image,
      width: 1280,
      height: 720,
      appName: 'Google Chrome',
      windowTitle: 'LIVE_APP_A',
      accessibilityText: 'AXWindow LIVE_APP_A',
      screenshotPath: '/private/tmp/qwen-live-appshot/test.png',
    });
    value.stop();
  });

  // 【補足】persistAsset: false（画像をファイル保存しない）の要求が Host にそのまま伝わり、
  // screenshotPath の無い結果も正常として受け入れること（バックグラウンドの定期サンプリング用途）。
  it('requests a non-persistent capture for background visual sampling', async () => {
    const value = coordinator();
    const socket = connectReady(value);
    const call = value.start('resume');
    value.setCoordinator(call.epoch, {
      workspaceCwd: '/conversations/live-1',
      sessionId: 'coordinator-1',
    });

    const capture = value.captureVisualContext('coordinator-1', {
      persistAsset: false,
    });
    const request = socket
      .messages()
      .find((message) => message.type === 'host.capture_visual');
    expect(request).toMatchObject({
      type: 'host.capture_visual',
      epoch: call.epoch,
      source: 'screen',
      persistAsset: false,
    });
    if (!request || request.type !== 'host.capture_visual') {
      throw new Error('Missing visual capture request');
    }
    const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
    socket.receive({
      type: 'host.visual_capture_result',
      requestId: request.requestId,
      success: true,
      source: 'screen',
      image,
      width: 1280,
      height: 720,
      appName: 'Google Chrome',
      accessibilityText: '',
    });

    await expect(capture).resolves.toEqual({
      source: 'screen',
      image,
      width: 1280,
      height: 720,
      appName: 'Google Chrome',
      accessibilityText: '',
    });
    value.stop();
  });

  // 【補足】保存を要求（persistAsset: true）したのに Host が screenshotPath を返さなければエラーにすること。
  // ただしプロトコル違反ではないので接続は切らない（closeCode は undefined）。
  it('rejects a persistent capture when the Host omits its asset path', async () => {
    const value = coordinator();
    const socket = connectReady(value);
    const call = value.start('resume');
    value.setCoordinator(call.epoch, {
      workspaceCwd: '/conversations/live-1',
      sessionId: 'coordinator-1',
    });

    const capture = value.captureVisualContext('coordinator-1', {
      persistAsset: true,
    });
    const request = socket
      .messages()
      .find((message) => message.type === 'host.capture_visual');
    if (!request || request.type !== 'host.capture_visual') {
      throw new Error('Missing visual capture request');
    }
    socket.receive({
      type: 'host.visual_capture_result',
      requestId: request.requestId,
      success: true,
      source: 'screen',
      image: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64'),
      width: 1280,
      height: 720,
      appName: 'Google Chrome',
      accessibilityText: '',
    });

    await expect(capture).rejects.toThrow('did not persist');
    expect(socket.closeCode).toBeUndefined();
    value.stop();
  });

  // 【補足】カメラのオンデマンドキャプチャは、画面収録・アクセシビリティ権限や Appshot が無くても利用可能であること。
  // 要求サイズにはカメラ専用の cameraSnapshotWidth/Height が使われることも確認する。
  it('captures Camera on demand without requiring Screen readiness', async () => {
    const value = coordinator({
      visualInput: {
        source: 'camera',
        mode: 'on-demand',
        fps: 1,
        liveWidth: 1280,
        liveHeight: 720,
        snapshotWidth: 1024,
        snapshotHeight: 768,
        cameraSnapshotWidth: 3840,
        cameraSnapshotHeight: 2160,
      },
    });
    const socket = connectReady(
      value,
      readyHello({
        permissions: {
          microphone: 'granted',
          camera: 'granted',
          accessibility: 'denied',
          screenRecording: 'denied',
        },
        selfChecks: {
          audioInput: true,
          audioOutput: true,
          globalShortcut: true,
          appshot: false,
        },
      }),
    );
    expect(value.getStatus()).toMatchObject({ available: true, state: 'idle' });
    expect(value.getStatus().requirements).not.toHaveProperty('appshot');

    const call = value.start('resume');
    value.setCoordinator(call.epoch, {
      workspaceCwd: '/conversations/live-1',
      sessionId: 'coordinator-1',
    });
    const capture = value.captureVisualContext('coordinator-1');
    const request = socket
      .messages()
      .find((message) => message.type === 'host.capture_visual');
    expect(request).toMatchObject({
      type: 'host.capture_visual',
      epoch: call.epoch,
      source: 'camera',
      snapshotWidth: 3840,
      snapshotHeight: 2160,
    });
    if (!request || request.type !== 'host.capture_visual') {
      throw new Error('Missing visual capture request');
    }
    const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
    socket.receive({
      type: 'host.visual_capture_result',
      requestId: request.requestId,
      success: true,
      source: 'camera',
      image,
      width: 1920,
      height: 1080,
      screenshotPath: '/private/tmp/qwen-live-appshot/test.jpg',
    });

    await expect(capture).resolves.toEqual({
      source: 'camera',
      image,
      width: 1920,
      height: 1080,
      screenshotPath: '/private/tmp/qwen-live-appshot/test.jpg',
    });
    value.stop();
  });

  // 【補足】通話中にカメラへ切り替わったがカメラ権限が拒否されている場合、Host にキャプチャ要求を送らずにエラーにすること。
  // onStop は永遠に解決しない Promise にして、権限喪失による停止処理が完了しない状態で検証している。
  it('does not request an On Demand camera frame without Camera permission', async () => {
    const value = coordinator({
      handlers: { onStop: () => new Promise<void>(() => undefined) },
    });
    const socket = connectReady(value);
    const call = value.start('resume');
    value.setCoordinator(call.epoch, {
      workspaceCwd: '/conversations/live-1',
      sessionId: 'coordinator-1',
    });

    socket.receive({
      type: 'host.visual_settings',
      epoch: call.epoch,
      source: 'camera',
      mode: 'on-demand',
      permissions: {
        camera: 'denied',
        accessibility: 'granted',
        screenRecording: 'granted',
      },
      appshot: true,
    });

    await expect(value.captureVisualContext('coordinator-1')).rejects.toThrow(
      'ready selected source',
    );
    expect(
      socket
        .messages()
        .filter((message) => message.type === 'host.capture_visual'),
    ).toHaveLength(0);
  });

  // 【補足】画面を要求したのにカメラ画像が返ってきた場合は拒否すること。
  it('rejects an On Demand result from a different visual source', async () => {
    const value = coordinator();
    const socket = connectReady(value);
    const call = value.start('resume');
    value.setCoordinator(call.epoch, {
      workspaceCwd: '/conversations/live-1',
      sessionId: 'coordinator-1',
    });
    const capture = value.captureVisualContext('coordinator-1');
    const request = socket
      .messages()
      .find((message) => message.type === 'host.capture_visual');
    if (!request || request.type !== 'host.capture_visual') {
      throw new Error('Missing visual capture request');
    }
    socket.receive({
      type: 'host.visual_capture_result',
      requestId: request.requestId,
      success: true,
      source: 'camera',
      image: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64'),
      width: 1280,
      height: 720,
    });

    await expect(capture).rejects.toThrow('wrong visual capture source');
    value.stop();
  });

  // 【補足】カメラがソースのときはカメラ権限が必須（blocker: camera_permission）で、画面系の要件（appshot）は要求しないこと。
  it('requires Camera permission when Camera is the configured source', () => {
    const value = coordinator({
      visualInput: {
        source: 'camera',
        mode: 'on-demand',
        fps: 1,
        liveWidth: 1280,
        liveHeight: 720,
      },
    });
    connectReady(
      value,
      readyHello({
        permissions: {
          ...readyHello().permissions,
          camera: 'denied',
          accessibility: 'denied',
          screenRecording: 'denied',
        },
      }),
    );

    expect(() => value.start('resume')).toThrow(LiveUnavailableError);
    expect(value.getStatus()).toMatchObject({
      available: false,
      blocker: 'camera_permission',
      requirements: { camera: 'denied' },
    });
    expect(value.getStatus().requirements).not.toHaveProperty('appshot');
  });

  // 【補足】待機中に視覚設定が変わったら、Host が同時に送ってきた最新の権限状態で可否を判定し直すこと。
  // （hello 時点ではカメラ拒否でも、設定変更時に granted なら利用可能になり、その設定で通話が始まる）
  it('changes idle visual settings and uses fresh source readiness', () => {
    const onStart = vi.fn();
    const value = coordinator({ handlers: { onStart } });
    const socket = connectReady(
      value,
      readyHello({
        permissions: {
          ...readyHello().permissions,
          camera: 'denied',
        },
      }),
    );

    socket.receive({
      type: 'host.visual_settings',
      epoch: 0,
      source: 'camera',
      mode: 'live-feed',
      permissions: {
        camera: 'granted',
        accessibility: 'granted',
        screenRecording: 'granted',
      },
      appshot: true,
    });

    expect(value.getStatus()).toMatchObject({
      available: true,
      state: 'idle',
      requirements: { camera: 'ready' },
    });
    const call = value.start('resume');
    expect(onStart).toHaveBeenCalledWith(
      expect.objectContaining({
        epoch: call.epoch,
        visualInput: expect.objectContaining({
          source: 'camera',
          mode: 'live-feed',
        }),
      }),
    );
    value.stop();
  });

  // 【補足】通話中にソースを切り替えるとき、新しいソースの権限更新を同じメッセージ内で一緒に反映すること。
  // 順番に反映すると一瞬「権限不足」と判定されて通話が止まってしまうため、onStop が呼ばれないことを確認する。
  it('updates permissions atomically while switching an active source', () => {
    const onStop = vi.fn();
    const value = coordinator({
      visualInput: {
        source: 'camera',
        mode: 'on-demand',
        fps: 1,
        liveWidth: 1280,
        liveHeight: 720,
      },
      handlers: { onStop },
    });
    const socket = connectReady(
      value,
      readyHello({
        permissions: {
          ...readyHello().permissions,
          accessibility: 'denied',
          screenRecording: 'denied',
        },
      }),
    );
    const call = value.start('resume');

    socket.receive({
      type: 'host.visual_settings',
      epoch: call.epoch,
      source: 'screen',
      mode: 'on-demand',
      permissions: {
        camera: 'granted',
        accessibility: 'granted',
        screenRecording: 'granted',
      },
      appshot: true,
    });

    expect(value.getStatus()).toMatchObject({
      available: true,
      callId: call.callId,
      requirements: {
        accessibility: 'ready',
        screenRecording: 'ready',
        appshot: 'ready',
      },
    });
    expect(onStop).not.toHaveBeenCalled();
    value.stop();
  });

  // 【補足】キャプチャ待ちの間にソースやモードが変わったら、その要求を失敗させ、待ち一覧（pendingVisualCaptures）からも消すこと。
  // capture.catch(...) で先に拒否を受け止めておき、未処理の Promise 拒否（unhandled rejection）を防いでいる。
  it('rejects an obsolete On Demand capture when Source or Mode changes', async () => {
    const value = coordinator();
    const socket = connectReady(value);
    const call = value.start('resume');
    value.setCoordinator(call.epoch, {
      workspaceCwd: '/conversations/live-1',
      sessionId: 'coordinator-1',
    });
    const capture = value.captureVisualContext('coordinator-1');
    const settled = capture.catch((error: unknown) => error);

    socket.receive({
      type: 'host.visual_settings',
      epoch: call.epoch,
      source: 'camera',
      mode: 'live-feed',
      permissions: {
        camera: 'granted',
        accessibility: 'granted',
        screenRecording: 'granted',
      },
      appshot: true,
    });

    await expect(settled).resolves.toMatchObject({
      message: expect.stringContaining('visual settings changed'),
    });
    expect(pendingVisualCaptureCount(value)).toBe(0);
    value.stop();
  });

  // 【補足】コーディネーターセッションがツール実行の許可待ちの間だけ、ステータスに pendingPermission
  // （WebShell で開くべき workspaceId と sessionId）を載せること。古いエポックからの設定は拒否（false）すること。
  it('projects a WebShell target only while the coordinator awaits permission', () => {
    const value = coordinator();
    connectReady(value);
    const call = value.start('resume');
    value.setCoordinator(call.epoch, {
      workspaceCwd: '/conversations/live-1',
      workspaceId: 'conversations-workspace',
      sessionId: 'coordinator-1',
    });

    expect(value.setPendingPermission(call.epoch, true)).toBe(true);
    expect(value.getStatus().pendingPermission).toEqual({
      workspaceId: 'conversations-workspace',
      sessionId: 'coordinator-1',
    });

    expect(value.setPendingPermission(call.epoch, false)).toBe(true);
    expect(value.getStatus().pendingPermission).toBeUndefined();
    expect(value.setPendingPermission(call.epoch + 1, true)).toBe(false);
  });

  // 【補足】停止処理中（stopping、後処理の完了待ち＝drain）でも、通話中だったセッションはオンデマンドキャプチャを完了できること。
  // 停止直前の最後の発話への応答でキャプチャが必要になる場合があるため。
  it('lets the active Live session finish On Demand capture during stop drain', async () => {
    let finishStop: (() => void) | undefined;
    const value = coordinator({
      handlers: {
        onStop: () =>
          new Promise<void>((resolve) => {
            finishStop = resolve;
          }),
      },
    });
    const socket = connectReady(value);
    const call = value.start('resume');

    expect(value.stop()).toMatchObject({
      state: 'stopping',
      callId: call.callId,
    });
    expect(
      value.setCoordinator(call.epoch, {
        workspaceCwd: '/conversations/live-1',
        sessionId: 'coordinator-1',
      }),
    ).toBe(true);

    const capture = value.captureVisualContext('coordinator-1');
    const request = socket
      .messages()
      .find((message) => message.type === 'host.capture_visual');
    if (!request || request.type !== 'host.capture_visual') {
      throw new Error('Missing visual capture request');
    }
    const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
    socket.receive({
      type: 'host.visual_capture_result',
      requestId: request.requestId,
      success: true,
      source: 'screen',
      image,
      width: 1280,
      height: 720,
      appName: 'TextEdit',
      accessibilityText: 'APPSHOT-MARKER-AMBER-4827',
      screenshotPath: '/private/tmp/qwen-live-appshot/test.png',
    });

    await expect(capture).resolves.toMatchObject({
      appName: 'TextEdit',
      accessibilityText: 'APPSHOT-MARKER-AMBER-4827',
    });
    finishStop?.();
    await vi.waitFor(() => {
      expect(value.getStatus()).toMatchObject({ state: 'idle' });
    });
  });

  // 【補足】Host が応答しないキャプチャはタイムアウト（ここでは 100ms）で失敗させること。
  // vi.useFakeTimers() で時計を偽物にし、advanceTimersByTimeAsync で時間を進めて実時間待ちを避けている。
  it('bounds a Host capture that never answers', async () => {
    vi.useFakeTimers();
    const value = coordinator({ visualCaptureTimeoutMs: 100 });
    connectReady(value);
    const call = value.start('resume');
    value.setCoordinator(call.epoch, {
      workspaceCwd: '/conversations/live-1',
      sessionId: 'coordinator-1',
    });
    const capture = value.captureVisualContext('coordinator-1');
    const settled = capture.catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(100);

    await expect(settled).resolves.toMatchObject({
      message: expect.stringContaining('timed out'),
    });
    value.stop();
  });

  // 【補足】Appshot の準備状態がまだ確認されていない（setAppshotReadiness 未呼び出し）間は利用不可とすること。
  // このテストだけ coordinator() ヘルパーを使わずに生成しているのは、ヘルパーが Appshot を ready にしてしまうため。
  it('fails closed until Appshot has been verified', () => {
    const value = new LiveHostCoordinator({
      daemonInstanceNonce: 'daemon_instance_nonce_0002',
      getProviderReadiness: () => ({ state: 'ready' }),
      shortcut: 'Command+Shift+L',
    });
    coordinators.push(value);
    connectReady(value);

    expect(value.getStatus()).toMatchObject({
      available: false,
      blocker: 'appshot',
      shortcut: 'Command+Shift+L',
      requirements: { appshot: 'unavailable' },
    });
  });

  // 【補足】ショートカット変更は Host が OS への登録成功を返すまで確定しないこと（それまでは旧値 Command+E のまま）。
  it('commits a shortcut only after the Host confirms registration', async () => {
    const value = coordinator();
    const socket = connectReady(value);

    const update = value.setShortcut('Command+Shift+E');
    const request = socket
      .messages()
      .find((message) => message.type === 'host.set_shortcut');
    expect(request).toMatchObject({
      type: 'host.set_shortcut',
      shortcut: 'Command+Shift+E',
    });
    expect(value.getStatus().shortcut).toBe('Command+E');
    if (!request || request.type !== 'host.set_shortcut') {
      throw new Error('Missing shortcut request');
    }
    socket.receive({
      type: 'host.shortcut_result',
      requestId: request.requestId,
      shortcut: request.shortcut,
      success: true,
    });

    await expect(update).resolves.toMatchObject({
      shortcut: 'Command+Shift+E',
    });
    expect(value.getStatus().shortcut).toBe('Command+Shift+E');
  });

  // 【補足】Host が「既に使われている」と拒否したら、エラーにして旧ショートカットを維持すること。
  it('keeps the previous shortcut when the Host rejects a conflict', async () => {
    const value = coordinator();
    const socket = connectReady(value);

    const update = value.setShortcut('Command+Shift+E');
    const request = socket
      .messages()
      .find((message) => message.type === 'host.set_shortcut');
    if (!request || request.type !== 'host.set_shortcut') {
      throw new Error('Missing shortcut request');
    }
    socket.receive({
      type: 'host.shortcut_result',
      requestId: request.requestId,
      shortcut: request.shortcut,
      success: false,
      error: 'That shortcut is already in use.',
    });

    await expect(update).rejects.toThrow('already in use');
    expect(value.getStatus().shortcut).toBe('Command+E');
  });

  // 【補足】空文字でショートカットを無効化しても、Live 自体は利用可能なままであること。
  it('can turn the global shortcut off without disabling Live', async () => {
    const value = coordinator();
    const socket = connectReady(value);

    const update = value.setShortcut('');
    const request = socket
      .messages()
      .find((message) => message.type === 'host.set_shortcut');
    if (!request || request.type !== 'host.set_shortcut') {
      throw new Error('Missing shortcut request');
    }
    socket.receive({
      type: 'host.shortcut_result',
      requestId: request.requestId,
      shortcut: '',
      success: true,
    });

    await expect(update).resolves.toMatchObject({
      available: true,
      shortcut: '',
    });
  });

  // 【補足】接続時のデーモン nonce が一致しない Host は 4003 で拒否すること（古いディスカバリー情報での誤接続防止）。
  it('requires the discovery nonce before accepting a Host', () => {
    const value = coordinator();
    const socket = new FakeSocket();

    value.attachHost(socket as unknown as WebSocket, 'wrong_nonce_value_0000');

    expect(socket.closeCode).toBe(4003);
    expect(value.getStatus()).toMatchObject({
      available: false,
      blocker: 'host_missing',
    });
  });

  // 【補足】カメラ権限を送らない旧プロトコル（v7）の hello は、不正メッセージではなく「互換性のない Host」として
  // 4006 で切断し、blocker: host_version を報告すること（ユーザーに更新を促せるようにするため）。
  it('reports a pre-camera Host hello as an incompatible protocol', () => {
    const value = coordinator();
    const socket = new FakeSocket();
    value.attachHost(socket as unknown as WebSocket, value.daemonInstanceNonce);
    const legacyHello = readyHello({ protocolVersion: 7 }) as unknown as {
      permissions: Record<string, unknown>;
    };
    delete legacyHello.permissions['camera'];

    socket.receive(legacyHello);

    expect(socket.closeCode).toBe(4006);
    expect(value.getStatus()).toMatchObject({
      available: false,
      blocker: 'host_version',
    });
  });

  // 【補足】現行プロトコル（v9）なのにカメラ権限が欠けている hello は不正メッセージとして 1002 で切断すること。
  it('rejects a v9 Host hello that omits camera readiness', () => {
    const value = coordinator();
    const socket = new FakeSocket();
    value.attachHost(socket as unknown as WebSocket, value.daemonInstanceNonce);
    const invalidHello = readyHello() as unknown as {
      permissions: Record<string, unknown>;
    };
    delete invalidHello.permissions['camera'];

    socket.receive(invalidHello);

    expect(socket.closeCode).toBe(1002);
    expect(value.getStatus()).toMatchObject({
      available: false,
      blocker: 'host_missing',
    });
  });

  // 【補足】正常系: 準備完了の Host には welcome → state の順で送り、全要件が ready になること。
  // 2 台目の Host が接続してきたら 4009 で拒否すること（同時に接続できる Host は 1 台だけ）。
  it('welcomes one compatible, fully-authorized Host', () => {
    const value = coordinator();
    const socket = connectReady(value);

    expect(value.getStatus()).toMatchObject({
      available: true,
      state: 'idle',
      host: {
        version: '1.0.0',
        protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
      },
      requirements: {
        host: 'ready',
        microphone: 'ready',
        accessibility: 'ready',
        screenRecording: 'ready',
        audioInput: 'ready',
        audioOutput: 'ready',
        globalShortcut: 'ready',
        appshot: 'ready',
        provider: 'ready',
      },
    });
    expect(socket.messages().map((message) => message.type)).toEqual([
      'host.welcome',
      'host.state',
    ]);

    const duplicate = new FakeSocket();
    value.attachHost(
      duplicate as unknown as WebSocket,
      value.daemonInstanceNonce,
    );
    expect(duplicate.closeCode).toBe(4009);
  });

  // 【補足】セッションの場所情報（workspaceCwd・sessionId）は内部でのみ使い、Host に送るステータスには含めないこと
  // （ローカルのパスなどを不要に渡さないため）。isActiveSession では内部的に判定できることも確認する。
  it('never sends WebShell session locators to the native Host', () => {
    const value = coordinator();
    const socket = connectReady(value);
    const call = value.start('new');
    value.setCoordinator(call.epoch, {
      workspaceCwd: '/private/conversations/coordinator',
      sessionId: 'coordinator-session',
    });
    value.setWorkers(call.epoch, [
      {
        workspaceCwd: '/private/conversations/worker',
        sessionId: 'worker-session',
      },
    ]);

    expect(value.getStatus()).not.toHaveProperty('coordinator');
    expect(value.getStatus()).not.toHaveProperty('workers');
    expect(value.isActiveSession('coordinator-session')).toBe(true);
    expect(value.isActiveSession('worker-session')).toBe(true);
    expect(value.isActiveSession('unrelated-session')).toBe(false);
    for (const message of socket.messages()) {
      if (message.type !== 'host.welcome' && message.type !== 'host.state') {
        continue;
      }
      expect(message.status).not.toHaveProperty('coordinator');
      expect(message.status).not.toHaveProperty('workers');
      expect(JSON.stringify(message)).not.toContain('/private/conversations');
    }
  });

  // 【補足】権限が 1 つでも欠けていれば通話開始を LiveUnavailableError で拒否する（hard gate）こと。
  it('hard-gates start on every permission and self-check', () => {
    const value = coordinator();
    connectReady(
      value,
      readyHello({
        permissions: {
          ...readyHello().permissions,
          screenRecording: 'denied',
        },
      }),
    );

    expect(() => value.start('resume')).toThrow(LiveUnavailableError);
    expect(value.getStatus()).toMatchObject({
      available: false,
      state: 'unavailable',
      blocker: 'screen_recording_permission',
      requirements: { screenRecording: 'denied' },
    });
  });

  // 【補足】Appshot 経路が利用不可の場合も通話開始を拒否し、その理由メッセージを表示すること。
  it('hard-gates start when the built-in Appshot channel is unavailable', () => {
    const value = coordinator();
    connectReady(value);

    value.setAppshotReadiness({
      state: 'unavailable',
      message: 'The built-in Appshot channel is unavailable.',
    });

    expect(() => value.start('resume')).toThrow(LiveUnavailableError);
    expect(value.getStatus()).toMatchObject({
      available: false,
      state: 'unavailable',
      blocker: 'appshot',
      message: 'The built-in Appshot channel is unavailable.',
      requirements: { appshot: 'unavailable' },
    });
  });

  // 【補足】エポック管理: 'resume' は既存通話を返し、'new' は旧通話を止めて新しいエポックで開始すること。
  // 旧エポックへの状態更新は false を返して無視し、旧エポックの host.action には stale_epoch エラーを返すこと。
  // 停止後に古いエポックの 'new' 操作が届いても通話を開始しないこと。
  it('owns one call epoch and ignores stale updates and actions', () => {
    const starts = vi.fn();
    const stops = vi.fn();
    const value = coordinator({ handlers: { onStart: starts, onStop: stops } });
    const socket = connectReady(value);

    const first = value.start('resume');
    expect(value.start('resume').callId).toBe(first.callId);
    const second = value.start('new');

    expect(second.callId).not.toBe(first.callId);
    expect(second.epoch).toBeGreaterThan(first.epoch);
    expect(starts).toHaveBeenCalledTimes(2);
    expect(stops).toHaveBeenCalledWith({
      epoch: first.epoch,
      callId: first.callId,
    });
    expect(value.setCallState(first.epoch, 'speaking')).toBe(false);

    socket.receive({
      type: 'host.action',
      action: 'stop',
      epoch: first.epoch,
    });
    expect(value.getStatus().callId).toBe(second.callId);
    expect(socket.messages()).toContainEqual({
      type: 'host.error',
      code: 'stale_epoch',
      message: 'The Live action epoch is stale.',
    });

    value.stop();
    socket.receive({
      type: 'host.action',
      action: 'new',
      epoch: second.epoch,
    });
    expect(value.getStatus().state).toBe('idle');
  });

  // 【補足】停止処理（onStop）が完了するまでは stopping 状態でエポックと通話 ID を保持し、遅れて届いた最終文字起こしも
  // 受け付けること。完了後に idle になり通話 ID が消えること。vi.waitFor は条件が満たされるまで再試行する。
  it('keeps the stopping call epoch until the session drain succeeds', async () => {
    let finishStop: (() => void) | undefined;
    const onStop = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishStop = resolve;
        }),
    );
    const value = coordinator({ handlers: { onStop } });
    connectReady(value);
    const call = value.start('resume');

    expect(value.stop()).toMatchObject({
      state: 'stopping',
      callId: call.callId,
    });
    expect(value.setTranscript(call.epoch, 'late final transcript')).toBe(true);
    expect(value.getStatus()).toMatchObject({
      state: 'stopping',
      callId: call.callId,
      transcript: 'late final transcript',
    });

    finishStop?.();
    await vi.waitFor(() => {
      expect(value.getStatus()).toMatchObject({ state: 'idle' });
      expect(value.getStatus().callId).toBeUndefined();
    });
  });

  // 【補足】ユーザー発話の文字起こし（transcript）・アシスタントの字幕（caption）・作業状況（statusText）を
  // 別々の項目として保持し、host.state で Host に送ること。
  it('projects user transcript, assistant caption, and task status separately', () => {
    const value = coordinator();
    const socket = connectReady(value);
    const call = value.start('resume');

    expect(value.setTranscript(call.epoch, '检查当前页面')).toBe(true);
    expect(value.setCaption(call.epoch, '当前页面是文档编辑器。')).toBe(true);
    expect(value.setStatusText(call.epoch, 'Reading screen…')).toBe(true);

    expect(value.getStatus()).toMatchObject({
      transcript: '检查当前页面',
      caption: '当前页面是文档编辑器。',
      statusText: 'Reading screen…',
    });
    expect(socket.messages().at(-1)).toMatchObject({
      type: 'host.state',
      status: {
        transcript: '检查当前页面',
        caption: '当前页面是文档编辑器。',
        statusText: 'Reading screen…',
      },
    });
  });

  // 【補足】通話中に 'new' を要求した場合、旧通話の最後の入力が保存（persist）されてから新しい通話を始めること。
  // lifecycle 配列にイベント順序を記録し、start:resume → stop:requested → persist:exact-final → start:new の順を確認する。
  it('starts a replacement only after the exact pending input is persisted', async () => {
    let finishPersistence!: () => void;
    const persisted = new Promise<void>((resolve) => {
      finishPersistence = resolve;
    });
    const lifecycle: string[] = [];
    const onStart = vi.fn((call: { mode: 'resume' | 'new' }) => {
      lifecycle.push(`start:${call.mode}`);
    });
    const onStop = vi.fn(async () => {
      lifecycle.push('stop:requested');
      await persisted;
      lifecycle.push('persist:exact-final');
    });
    const value = coordinator({ handlers: { onStart, onStop } });
    connectReady(value);
    const first = value.start('resume');

    const pending = value.start('new');

    expect(pending).toMatchObject({
      epoch: first.epoch,
      callId: first.callId,
      status: { state: 'stopping', callId: first.callId },
    });
    expect(onStart).toHaveBeenCalledOnce();
    expect(lifecycle).toEqual(['start:resume', 'stop:requested']);

    finishPersistence();
    await vi.waitFor(() => expect(onStart).toHaveBeenCalledTimes(2));

    expect(lifecycle).toEqual([
      'start:resume',
      'stop:requested',
      'persist:exact-final',
      'start:new',
    ]);
    expect(value.getStatus()).toMatchObject({ state: 'starting' });
    expect(value.getStatus().callId).not.toBe(first.callId);
  });

  // 【補足】置き換え時に旧通話の保存が失敗（onStop が { error } を返す）したら、新しい通話は始めずエラー状態にすること。
  it('does not rotate when persistence fails during replacement', async () => {
    const onStart = vi.fn();
    const value = coordinator({
      handlers: {
        onStart,
        onStop: async () => ({
          error: 'Exact final transcript was not saved.',
        }),
      },
    });
    connectReady(value);
    value.start('resume');

    value.start('new');

    await vi.waitFor(() => {
      expect(value.getStatus()).toMatchObject({
        state: 'error',
        message: 'Exact final transcript was not saved.',
      });
    });
    expect(onStart).toHaveBeenCalledOnce();
  });

  // 【補足】置き換え予約中に明示的な stop が来たら、予約をキャンセルして新しい通話を始めないこと。
  it('lets an explicit stop cancel a pending replacement', async () => {
    let finishStop!: () => void;
    const onStart = vi.fn();
    const value = coordinator({
      handlers: {
        onStart,
        onStop: () =>
          new Promise<void>((resolve) => {
            finishStop = resolve;
          }),
      },
    });
    connectReady(value);
    value.start('resume');
    value.start('new');

    value.stop();
    finishStop();

    await vi.waitFor(() =>
      expect(value.getStatus()).toMatchObject({ state: 'idle' }),
    );
    expect(onStart).toHaveBeenCalledOnce();
  });

  // 【補足】停止処理が失敗を返したら、その理由をエラー状態としてユーザーに見える形で配信すること。
  it('publishes a visible error when the session drain cannot be confirmed', async () => {
    let finishStop: ((outcome: { error: string }) => void) | undefined;
    const onStop = vi.fn(
      () =>
        new Promise<{ error: string }>((resolve) => {
          finishStop = resolve;
        }),
    );
    const value = coordinator({ handlers: { onStop } });
    connectReady(value);
    value.start('resume');
    value.stop();

    finishStop?.({ error: 'The final spoken input was not persisted.' });
    await vi.waitFor(() => {
      expect(value.getStatus()).toMatchObject({
        state: 'error',
        message: 'The final spoken input was not persisted.',
      });
    });
  });

  // 【補足】旧プロトコルで廃止されたメッセージ（権限要求・セッションを開く・screen_context_result）を送ってきたら
  // invalid_message エラーを返して 1002 で切断すること。
  it('rejects removed Host messages', () => {
    const removedMessages = [
      {
        type: 'host.action',
        action: 'request_permission',
        permission: 'microphone',
      },
      {
        type: 'host.action',
        action: 'open_session',
        locator: { workspaceCwd: '/work/one', sessionId: 'session-1' },
      },
      {
        type: 'host.screen_context_result',
        requestId: 'capture-1',
        success: false,
        error: 'removed',
      },
    ];

    for (const message of removedMessages) {
      const value = coordinator();
      const socket = connectReady(value);

      socket.receive(message);

      expect(socket.closeCode).toBe(1002);
      expect(socket.messages()).toContainEqual({
        type: 'host.error',
        code: 'invalid_message',
        message: 'Invalid Live Host message.',
      });
    }
  });

  // 【補足】onStart が同期的に例外を投げても start() 自体は例外を出さず、通話状態を error にして閉じ込めること。
  it('contains a synchronous start-handler failure in the call state', async () => {
    const value = coordinator({
      handlers: {
        onStart: () => {
          throw new Error('start failed');
        },
      },
    });
    connectReady(value);

    expect(() => value.start('resume')).not.toThrow();
    await vi.waitFor(() => {
      expect(value.getStatus()).toMatchObject({
        available: true,
        state: 'error',
        message: 'Live Voice failed to start.',
      });
    });
  });

  // 【補足】failCall が複数回呼ばれても、最初の（より具体的な）失敗理由を保持すること。
  it('preserves the first call failure while the call is stopping', () => {
    const value = coordinator({
      handlers: { onStop: () => new Promise<void>(() => undefined) },
    });
    connectReady(value);
    const call = value.start('resume');

    expect(value.failCall(call.epoch, 'Specific provider failure.')).toBe(true);
    expect(value.failCall(call.epoch, 'Generic start failure.')).toBe(false);
    expect(value.getStatus()).toMatchObject({
      state: 'stopping',
      message: 'Specific provider failure.',
    });
  });

  // 【補足】入力音声（PCM16）は通話中かつ入力ミュートでないときだけ onInputAudio に渡すこと。
  // 出力ミュート時は: onOutputMuted を通知し、host.clear_output で Host の再生バッファを消させ、
  // 以降の出力音声は送らず（false）、再生通知もハンドラーに渡さないこと。
  it('forwards bounded PCM only for an active, unmuted call', () => {
    const onInputAudio = vi.fn();
    const onOutputMuted = vi.fn();
    const onPlaybackStarted = vi.fn();
    const onPlaybackCompleted = vi.fn();
    const value = coordinator({
      handlers: {
        onInputAudio,
        onOutputMuted,
        onPlaybackStarted,
        onPlaybackCompleted,
      },
    });
    const socket = connectReady(value);
    const call = value.start('resume');

    socket.receiveAudio(call.epoch, [0, 0, 1, 0]);
    expect(onInputAudio).toHaveBeenCalledWith({
      epoch: call.epoch,
      callId: call.callId,
      pcm16: Buffer.from([0, 0, 1, 0]),
    });

    value.setMute({ inputMuted: true, outputMuted: true });
    socket.receiveAudio(call.epoch, [2, 0]);
    expect(onInputAudio).toHaveBeenCalledTimes(1);
    const sentBeforeMutedOutput = socket.sent.length;
    expect(onOutputMuted).toHaveBeenCalledExactlyOnceWith({
      epoch: call.epoch,
    });
    expect(value.isOutputMuted()).toBe(true);
    expect(value.sendOutputAudio(call.epoch, Buffer.from([0, 0]))).toBe(false);
    expect(value.sendOutputAudio(call.epoch, Buffer.from([1, 0]))).toBe(false);
    socket.receive({
      type: 'host.playback_started',
      epoch: call.epoch,
      outputId: 1,
    });
    socket.receive({
      type: 'host.playback_completed',
      epoch: call.epoch,
      outputId: 1,
    });
    expect(onPlaybackStarted).not.toHaveBeenCalled();
    expect(onPlaybackCompleted).not.toHaveBeenCalled();
    expect(socket.sent).toHaveLength(sentBeforeMutedOutput);
    expect(value.getStatus()).toMatchObject({
      callId: call.callId,
      outputMuted: true,
    });
    expect(socket.messages()).toContainEqual({
      type: 'host.clear_output',
      epoch: call.epoch,
    });
  });

  // 【補足】onInputAudio が false（プロバイダー側で音声を受け取れなかった）を返したら、音声が欠落したとして通話をエラーにすること。
  it('fails the call when the provider audio path rejects a frame', () => {
    const value = coordinator({
      handlers: { onInputAudio: () => false },
    });
    const socket = connectReady(value);
    const call = value.start('resume');

    socket.receiveAudio(call.epoch, [0, 0]);

    expect(value.getStatus()).toMatchObject({
      state: 'error',
      message: 'Live Voice audio transport dropped input.',
    });
  });

  // 【補足】停止処理中は同じエポックの音声でも捨て、エラー扱いにもしないこと（停止後の音声は不要なため）。
  // 停止完了後の次の通話は、より大きいエポックで始まること。
  it('drops same-epoch audio while stop is draining', async () => {
    let finishStop: (() => void) | undefined;
    const onInputAudio = vi.fn(() => false);
    const onStop = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishStop = resolve;
        }),
    );
    const value = coordinator({ handlers: { onInputAudio, onStop } });
    const socket = connectReady(value);
    const call = value.start('resume');

    value.stop();
    socket.receiveAudio(call.epoch, [0, 0]);

    expect(onInputAudio).not.toHaveBeenCalled();
    expect(onStop).toHaveBeenCalledOnce();
    expect(value.getStatus()).toMatchObject({
      state: 'stopping',
      callId: call.callId,
    });
    expect(value.getStatus().message).toBeUndefined();

    finishStop?.();
    await vi.waitFor(() => {
      expect(value.getStatus()).toMatchObject({ state: 'idle' });
    });
    expect(value.getStatus().callId).toBeUndefined();
    expect(value.getStatus().message).toBeUndefined();
    expect(value.start('resume').epoch).toBeGreaterThan(call.epoch);
  });

  // 【補足】新しい通話を始めた後に届いた旧エポックの音声は捨て、新エポックの音声だけを渡すこと。
  it('drops audio from the previous epoch after starting a new call', () => {
    const onInputAudio = vi.fn();
    const value = coordinator({ handlers: { onInputAudio } });
    const socket = connectReady(value);
    const first = value.start('resume');
    const second = value.start('new');

    socket.receiveAudio(first.epoch, [1, 0]);
    expect(onInputAudio).not.toHaveBeenCalled();

    socket.receiveAudio(second.epoch, [2, 0]);
    expect(onInputAudio).toHaveBeenCalledExactlyOnceWith({
      epoch: second.epoch,
      callId: second.callId,
      pcm16: Buffer.from([2, 0]),
    });
  });

  // 【補足】onInputAudio の中で stop() を呼んだ上に例外を投げるような異常なハンドラーでも、
  // プロセスをクラッシュさせたり接続を切ったりせず、停止が 1 回だけ行われること。
  // ref オブジェクトは、生成前のコーディネーターをハンドラー内から参照するための入れ物。
  it('fails the call instead of crashing when onInputAudio stops and throws', () => {
    const onStop = vi.fn();
    const ref: { current: LiveHostCoordinator | undefined } = {
      current: undefined,
    };
    const onInputAudio = vi.fn(() => {
      ref.current!.stop();
      throw new Error('handler bug');
    });
    const value = coordinator({ handlers: { onInputAudio, onStop } });
    ref.current = value;
    const socket = connectReady(value);
    const call = value.start('resume');

    socket.receiveAudio(call.epoch, [1, 0]);

    expect(onInputAudio).toHaveBeenCalledOnce();
    expect(onStop).toHaveBeenCalledOnce();
    expect(socket.closeCode).toBeUndefined();
  });

  // 【補足】8 バイトのエポックヘッダーが無い（短すぎる）バイナリ入力は 1009 で切断すること。
  it('rejects binary input without the protocol-v2 epoch header', () => {
    const value = coordinator();
    const socket = connectReady(value);
    value.start('resume');

    socket.receiveRawAudio([1, 0]);

    expect(socket.closeCode).toBe(1009);
  });

  // 【補足】プロバイダー（Realtime API）に到達できなくなったら、利用不可にして通話を停止すること。
  it('fails closed and stops the call when provider readiness is lost', () => {
    const onStop = vi.fn();
    const value = coordinator({ handlers: { onStop } });
    connectReady(value);
    const call = value.start('resume');

    value.setProviderReachability({
      state: 'unavailable',
      blocker: 'provider_unreachable',
    });

    expect(value.getStatus()).toMatchObject({
      available: false,
      state: 'unavailable',
      blocker: 'provider_unreachable',
    });
    expect(onStop).toHaveBeenCalledWith({
      epoch: call.epoch,
      callId: call.callId,
    });
  });

  // 【補足】利用不可で停止した場合でも、停止処理が終わるまではセッションの所有（isActiveSession）を保持すること
  // （最後の入力の保存中にセッションが他から使われないようにするため）。
  it('retains session ownership while readiness-loss persistence drains', async () => {
    let finishStop: (() => void) | undefined;
    const stopPending = new Promise<void>((resolve) => {
      finishStop = resolve;
    });
    const value = coordinator({
      handlers: { onStop: () => stopPending },
    });
    connectReady(value);
    const call = value.start('resume');
    value.setCoordinator(call.epoch, {
      workspaceCwd: '/conversations/live-1',
      sessionId: 'session-live-1',
    });

    value.setProviderReachability({
      state: 'unavailable',
      blocker: 'provider_unreachable',
    });

    expect(value.isActiveSession('session-live-1')).toBe(true);
    expect(value.getStatus()).toMatchObject({
      available: false,
      state: 'unavailable',
      callId: call.callId,
    });

    finishStop?.();
    await vi.waitFor(() => {
      expect(value.isActiveSession('session-live-1')).toBe(false);
    });
  });

  // 【補足】プロバイダーが確認中（checking）の一時的な状態では、進行中の通話は止めないが新しい通話の開始は拒否すること。
  it('keeps the active call while provider readiness is checking but rejects a new start', () => {
    const onStop = vi.fn();
    const value = coordinator({ handlers: { onStop } });
    connectReady(value);
    const call = value.start('resume');
    value.setCoordinator(call.epoch, {
      workspaceCwd: '/conversations/live-1',
      sessionId: 'session-live-1',
    });

    value.setProviderReachability({ state: 'checking' });

    expect(value.getStatus()).toMatchObject({
      available: false,
      state: 'starting',
      callId: call.callId,
      requirements: { provider: 'checking' },
    });
    expect(value.getStatus().blocker).toBeUndefined();
    expect(onStop).not.toHaveBeenCalled();
    expect(() => value.start('new')).toThrow(LiveUnavailableError);
    expect(onStop).not.toHaveBeenCalled();

    value.setProviderReachability(undefined);
    value.stop();
  });

  // 【補足】プロバイダー確認中でも、Appshot という別の阻害要因が出たら通話を停止すること。
  it('stops an active call when Appshot is lost while the provider is checking', () => {
    const onStop = vi.fn();
    const value = coordinator({ handlers: { onStop } });
    connectReady(value);
    const call = value.start('resume');
    value.setProviderReachability({ state: 'checking' });

    value.setAppshotReadiness({
      state: 'unavailable',
      message: 'Appshot tools became unavailable.',
    });

    expect(value.getStatus()).toMatchObject({
      available: false,
      state: 'unavailable',
      blocker: 'appshot',
      message: 'Appshot tools became unavailable.',
      requirements: { provider: 'checking', appshot: 'unavailable' },
    });
    expect(value.getStatus().callId).toBeUndefined();
    expect(onStop).toHaveBeenCalledExactlyOnceWith({
      epoch: call.epoch,
      callId: call.callId,
    });
  });

  // 【補足】プロバイダー確認中でも、権限の喪失（hello の再送で画面収録が denied）があれば通話を停止すること。
  it('stops an active call when a permission is lost while the provider is checking', () => {
    const onStop = vi.fn();
    const value = coordinator({ handlers: { onStop } });
    const socket = connectReady(value);
    const call = value.start('resume');
    value.setProviderReachability({ state: 'checking' });

    socket.receive(
      readyHello({
        permissions: {
          ...readyHello().permissions,
          screenRecording: 'denied',
        },
      }),
    );

    expect(value.getStatus()).toMatchObject({
      available: false,
      state: 'unavailable',
      blocker: 'screen_recording_permission',
      requirements: { provider: 'checking', screenRecording: 'denied' },
    });
    expect(value.getStatus().callId).toBeUndefined();
    expect(onStop).toHaveBeenCalledExactlyOnceWith({
      epoch: call.epoch,
      callId: call.callId,
    });
  });

  // 【補足】明示的な stop と利用不可化が同時に起きても onStop は 1 回だけ呼ばれること（二重停止の防止）。
  it('stops exactly once when readiness changes during an explicit stop', () => {
    let providerReady = true;
    const onStop = vi.fn();
    const value = coordinator({
      getProviderReadiness: () =>
        providerReady
          ? { state: 'ready' }
          : { state: 'unavailable', blocker: 'provider_unreachable' },
      handlers: { onStop },
    });
    connectReady(value);
    value.start('resume');

    providerReady = false;
    value.stop();

    expect(onStop).toHaveBeenCalledOnce();
    expect(value.getStatus()).toMatchObject({
      available: false,
      blocker: 'provider_unreachable',
    });
  });

  // 【補足】ハートビート（アプリケーションレベルの ping/pong）に応答しない Host は 4008 で切断し、通話を停止すること。
  // now を注入して時刻を 20ms に進め、偽タイマーで ping 間隔（5ms）を経過させてタイムアウト（10ms）を発生させる。
  it('expires a Host that misses the application heartbeat', async () => {
    vi.useFakeTimers();
    let now = 0;
    const onStop = vi.fn();
    const value = coordinator({
      now: () => now,
      heartbeatIntervalMs: 5,
      heartbeatTimeoutMs: 10,
      handlers: { onStop },
    });
    const socket = connectReady(value);
    value.start('resume');

    now = 20;
    await vi.advanceTimersByTimeAsync(5);

    expect(socket.closeCode).toBe(4008);
    expect(value.getStatus()).toMatchObject({
      available: false,
      blocker: 'host_disconnected',
    });
    expect(onStop).toHaveBeenCalledOnce();
  });

  // 【補足】deactivate()（Live 無効化）は、まず通話を停止して完了を待ち、その後に Host を 1001 で切断すること。
  it('stops the active call before disconnecting the Host on disable', async () => {
    let finishStop: (() => void) | undefined;
    const value = coordinator({
      handlers: {
        onStop: () =>
          new Promise<void>((resolve) => {
            finishStop = resolve;
          }),
      },
    });
    const socket = connectReady(value);
    value.start('resume');

    const deactivating = value.deactivate();
    expect(socket.closeCode).toBeUndefined();
    expect(value.getStatus().state).toBe('stopping');

    finishStop?.();
    await deactivating;
    expect(socket.closeCode).toBe(1001);
    expect(value.getStatus().callId).toBeUndefined();
  });

  // 【補足】Host 接続前でも設定上のショートカットを反映できること。
  it('applies a configured shortcut before a Host connects', () => {
    const value = coordinator();
    expect(value.setConfiguredShortcut('Command+K').shortcut).toBe('Command+K');
  });

  // 【補足】各項目が上限ぎりぎりのキャプチャ結果でも、フレームサイズ上限に引っかからず受け入れられること。
  // （フレーム全体の上限値が、項目ごとの上限から計算した最大サイズ以上であることの確認）
  it('accepts a maximum-size visual capture without closing the socket', async () => {
    const value = coordinator();
    const socket = connectReady(value);
    const call = value.start('resume');
    value.setCoordinator(call.epoch, {
      workspaceCwd: '/conversations/live-1',
      sessionId: 'coordinator-1',
    });

    const capture = value.captureVisualContext('coordinator-1');
    const request = socket
      .messages()
      .find((message) => message.type === 'host.capture_visual');
    if (!request || request.type !== 'host.capture_visual') {
      throw new Error('Missing visual capture request');
    }
    // Unpaired surrogates occupy six bytes each after JSON escaping. Combined
    // with a maximum JPEG, this exercises the largest field-valid frame.
    // ペアになっていないサロゲート文字（'\ud800'）は JSON エスケープ後に 1 文字 6 バイト（\ud800）になる。
    // これを最大サイズの JPEG と組み合わせることで、各項目の上限内で最大となるフレームを試している。
    const accessibilityText = '\ud800'.repeat(32_000);
    const jpeg = Buffer.alloc(190 * 1024);
    jpeg[0] = 0xff;
    jpeg[1] = 0xd8;
    jpeg[jpeg.length - 2] = 0xff;
    jpeg[jpeg.length - 1] = 0xd9;
    const image = jpeg.toString('base64');
    socket.receive({
      type: 'host.visual_capture_result',
      requestId: request.requestId,
      success: true,
      source: 'screen',
      image,
      width: Number.MAX_SAFE_INTEGER,
      height: Number.MAX_SAFE_INTEGER,
      appName: '\ud800'.repeat(512),
      windowTitle: '\ud800'.repeat(2_048),
      accessibilityText,
      screenshotPath: '\ud800'.repeat(4_096),
    });

    await expect(capture).resolves.toMatchObject({ accessibilityText });
    expect(socket.closeCode).toBeUndefined();
    expect(pendingVisualCaptureCount(value)).toBe(0);
  });

  // 【補足】無効化の途中で Host から開始操作が来ても無視すること（停止中の通話のエポックは照合を通ってしまうため、
  // deactivating フラグで別途防ぐ必要がある）。
  it('ignores host-initiated starts while deactivating', async () => {
    let finishStop: (() => void) | undefined;
    const onStart = vi.fn();
    const value = coordinator({
      handlers: {
        onStart,
        onStop: () =>
          new Promise<void>((resolve) => {
            finishStop = resolve;
          }),
      },
    });
    const socket = connectReady(value);
    const call = value.start('resume');
    expect(onStart).toHaveBeenCalledTimes(1);

    const deactivating = value.deactivate();
    // The stopping call's epoch still passes the epoch gate, but the start
    // must be ignored during the deactivation drain.
    // 停止中の通話のエポックはエポック照合をまだ通過してしまうが、無効化の後処理中は開始操作を無視しなければならない。
    socket.receive({ type: 'host.action', action: 'new', epoch: call.epoch });
    finishStop?.();
    await deactivating;

    expect(value.getStatus().callId).toBeUndefined();
    expect(onStart).toHaveBeenCalledTimes(1);
  });

  // 【補足】無効化後に Host が再接続したら、Host からの開始操作が再び有効になること（再接続が再有効化の合図）。
  it('lets a host-initiated start work again after the Host reattaches', async () => {
    const onStart = vi.fn();
    const value = coordinator({ handlers: { onStart } });
    connectReady(value);
    await value.deactivate();

    const socket = connectReady(value);
    socket.receive({ type: 'host.action', action: 'new' });
    expect(onStart).toHaveBeenCalledTimes(1);
  });

  // 【補足】タイムアウトしたキャプチャ要求が待ち一覧から削除されること（メモリリーク防止）。
  it('removes a timed-out visual capture from the pending map', async () => {
    vi.useFakeTimers();
    const value = coordinator({ visualCaptureTimeoutMs: 50 });
    connectReady(value);
    const call = value.start('resume');
    value.setCoordinator(call.epoch, {
      workspaceCwd: '/conversations/live-1',
      sessionId: 'coordinator-1',
    });

    const capture = value.captureVisualContext('coordinator-1');
    // Attach the rejection handler BEFORE advancing the clock: the
    // timeout fires synchronously inside advanceTimersByTimeAsync, and an
    // unhandled rejection at that instant fails the whole CI run (vitest
    // counts it as an error even though every test passes).
    // The handler must exist before the clock advances (see comment above);
    // awaited on the line after advanceTimersByTimeAsync, which the lint
    // rule cannot see across the assignment.
    // 拒否ハンドラーは時計を進める前に付けておく必要がある: タイムアウトは advanceTimersByTimeAsync の中で同期的に
    // 発火し、その瞬間に未処理の拒否（unhandled rejection）があると CI 全体が失敗する（全テストが通っていても
    // vitest はエラーとして数える）。下の expect は advanceTimersByTimeAsync の次の行で await されるが、
    // lint ルールは代入をまたいでそれを認識できないため、ルールを無効化している。
    // eslint-disable-next-line vitest/valid-expect
    const rejection = expect(capture).rejects.toThrow('timed out');
    expect(pendingVisualCaptureCount(value)).toBe(1);
    await vi.advanceTimersByTimeAsync(51);

    await rejection;
    expect(pendingVisualCaptureCount(value)).toBe(0);
  });

  // 【補足】通話停止で失敗させたキャプチャ要求も待ち一覧から削除されること。
  it('drops a rejected visual capture from the pending map when the call stops', async () => {
    const value = coordinator();
    connectReady(value);
    const call = value.start('resume');
    value.setCoordinator(call.epoch, {
      workspaceCwd: '/conversations/live-1',
      sessionId: 'coordinator-1',
    });

    const capture = value.captureVisualContext('coordinator-1');
    expect(pendingVisualCaptureCount(value)).toBe(1);
    value.stop();

    await expect(capture).rejects.toThrow(
      'ended before visual capture completed',
    );
    expect(pendingVisualCaptureCount(value)).toBe(0);
  });

  // 【補足】deactivate() が使う「通話が無くなるのを待つ」待機者（inactiveWaiters）が、解決後に削除されること。
  it('clears resolved inactive waiters instead of retaining them', async () => {
    let finishStop: (() => void) | undefined;
    const value = coordinator({
      handlers: {
        onStop: () =>
          new Promise<void>((resolve) => {
            finishStop = resolve;
          }),
      },
    });
    connectReady(value);
    value.start('resume');

    const deactivating = value.deactivate();
    expect(inactiveWaiterCount(value)).toBe(1);
    finishStop?.();
    await deactivating;

    expect(inactiveWaiterCount(value)).toBe(0);
  });
});

// 【補足】メモリ機能（会話の記憶ライブラリ）の RPC（Host からの host.memory_action → host.memory_result）のテスト群。
// getMemoryState / onMemoryAction はメモリサービスの代わりのモック。
describe('LiveHostCoordinator memory RPC', () => {
  // 【補足】初期のメモリ状態（有効・視覚記憶なし・default ライブラリ・ロックなし）。
  function initialMemory(): LiveMemoryState {
    return {
      enabled: true,
      visualEnabled: false,
      libraryId: 'default',
      model: 'qwen3.7-plus',
      libraries: [{ id: 'default', name: 'Default memory' }],
      locked: false,
    };
  }

  // 【補足】送信記録から host.memory_result だけを取り出す。`message is LiveMemoryResult` は型ガード
  // （filter 後の配列の型を絞り込む。Java には無い仕組み）。
  function results(socket: FakeSocket): LiveMemoryResult[] {
    return socket
      .messages()
      .filter(
        (message): message is LiveMemoryResult =>
          message.type === 'host.memory_result',
      );
  }

  // 【補足】メモリ状態はサービスの値を正とし、locked（変更ロック）だけは「通話中かどうか」から決めて上書きすること。
  // サービスが locked: true を返しても、通話が無ければ false、通話を始めると true になる。
  it('publishes the authoritative memory state and projects call ownership into the lock', () => {
    let memory = { ...initialMemory(), locked: true };
    const value = coordinator({ getMemoryState: () => memory });
    const socket = connectReady(value);
    const welcome = socket
      .messages()
      .find((message) => message.type === 'host.welcome');
    expect(welcome).toMatchObject({
      type: 'host.welcome',
      memory: { ...memory, locked: false },
    });
    expect(socket.messages().at(-1)).toMatchObject({
      type: 'host.state',
      memory: { ...memory, locked: false },
    });
    memory = { ...memory, enabled: false, model: 'another-model' };
    value.refreshMemoryState();
    expect(socket.messages().at(-1)).toMatchObject({
      type: 'host.state',
      memory: { ...memory, locked: false },
    });
    value.start('resume');
    expect(socket.messages().at(-1)).toMatchObject({
      type: 'host.state',
      memory: { ...memory, locked: true },
    });
  });

  // 【補足】6 種類の操作（set_enabled / set_visual_enabled / create / rename / select / set_model）がすべて
  // onMemoryAction に渡り、更新後の状態が memory_result と host.state で返ること。
  // await Promise.resolve() はマイクロタスクを 1 回進めて、非同期の結果送信を待つため。
  it('dispatches all six actions and replies with the updated state', async () => {
    let memory = initialMemory();
    const onMemoryAction = vi.fn((action: LiveMemoryAction) => {
      switch (action.action) {
        case 'set_enabled':
          memory = { ...memory, enabled: action.enabled };
          break;
        case 'set_visual_enabled':
          memory = { ...memory, visualEnabled: action.enabled };
          break;
        case 'create':
          memory = {
            ...memory,
            libraryId: 'lib_work',
            libraries: [
              ...memory.libraries,
              { id: 'lib_work', name: action.name },
            ],
          };
          break;
        case 'rename':
          memory = {
            ...memory,
            libraries: memory.libraries.map((library) =>
              library.id === action.libraryId
                ? { ...library, name: action.name }
                : library,
            ),
          };
          break;
        case 'select':
          memory = { ...memory, libraryId: action.libraryId };
          break;
        case 'set_model':
          memory = { ...memory, model: action.model };
          break;
        default:
          throw new Error('Unexpected memory action');
      }
      return memory;
    });
    const value = coordinator({ getMemoryState: () => memory, onMemoryAction });
    const socket = connectReady(value);
    const actions: LiveMemoryAction[] = [
      { action: 'set_enabled', enabled: false },
      { action: 'set_visual_enabled', enabled: true },
      { action: 'create', name: 'Work' },
      { action: 'rename', libraryId: 'lib_work', name: 'Projects' },
      { action: 'select', libraryId: 'default' },
      { action: 'set_model', model: 'another-model' },
    ];
    for (const [index, action] of actions.entries()) {
      const request = {
        type: 'host.memory_action',
        requestId: `memory-${index}`,
        epoch: 0,
        ...action,
      };
      socket.receive(request);
      await Promise.resolve();
      expect(onMemoryAction).toHaveBeenLastCalledWith(request);
      expect(results(socket).at(-1)).toEqual({
        type: 'host.memory_result',
        requestId: request.requestId,
        ok: true,
        memory,
      });
      expect(socket.messages().at(-1)).toMatchObject({
        type: 'host.state',
        memory,
      });
    }
    expect(onMemoryAction).toHaveBeenCalledTimes(6);
    expect(memory.libraryId).toBe('default');
    expect(memory.libraries).toContainEqual({
      id: 'lib_work',
      name: 'Projects',
    });
  });

  // 【補足】古いエポックの操作は、メモリサービスを呼ぶ前に「通話が変わった」として拒否すること。
  it('rejects stale epochs before calling the memory service', async () => {
    const memory = initialMemory();
    const onMemoryAction = vi.fn(() => memory);
    const value = coordinator({ getMemoryState: () => memory, onMemoryAction });
    const socket = connectReady(value);
    const call = value.start('resume');
    socket.receive({
      type: 'host.memory_action',
      requestId: 'stale-memory',
      epoch: call.epoch - 1,
      action: 'set_enabled',
      enabled: false,
    });
    await Promise.resolve();
    expect(onMemoryAction).not.toHaveBeenCalled();
    expect(results(socket)).toEqual([
      {
        type: 'host.memory_result',
        requestId: 'stale-memory',
        ok: false,
        error: expect.stringMatching(/call changed/i),
        memory: { ...memory, locked: true },
      },
    ]);
  });

  // 【補足】ライブラリの選択・作成・モデル変更は、通話中および停止処理中ずっとロックされること（通話中に記憶先が変わるのを防ぐ）。
  // 停止完了後は locked: false の状態が配信されること。
  it('locks select, create, and model changes for the whole call, including stop drain', async () => {
    const memory = initialMemory();
    let completeStop: (() => void) | undefined;
    const onMemoryAction = vi.fn(() => memory);
    const value = coordinator({
      getMemoryState: () => memory,
      onMemoryAction,
      handlers: {
        onStop: () =>
          new Promise<void>((resolve) => {
            completeStop = resolve;
          }),
      },
    });
    const socket = connectReady(value);
    const call = value.start('resume');
    const locked: LiveMemoryAction[] = [
      { action: 'select', libraryId: 'other' },
      { action: 'create', name: 'Other' },
      { action: 'set_model', model: 'other-model' },
    ];
    for (const phase of ['active', 'stopping'] as const) {
      if (phase === 'stopping') value.stop();
      for (const action of locked) {
        socket.receive({
          type: 'host.memory_action',
          requestId: `${phase}-${action.action}`,
          epoch: call.epoch,
          ...action,
        });
        await Promise.resolve();
        expect(results(socket).at(-1)).toMatchObject({
          ok: false,
          error: expect.stringMatching(/End the current call/),
          memory: { locked: true },
        });
      }
    }
    expect(onMemoryAction).not.toHaveBeenCalled();
    completeStop?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(value.getStatus().callId).toBeUndefined();
    expect(socket.messages().at(-1)).toMatchObject({
      type: 'host.state',
      memory: { locked: false },
    });
  });

  // 【補足】一方、改名と有効/無効の切り替えは通話中でも許可されること。
  it('allows rename and both toggles in an active call', async () => {
    const memory = initialMemory();
    const onMemoryAction = vi.fn(() => memory);
    const value = coordinator({ getMemoryState: () => memory, onMemoryAction });
    const socket = connectReady(value);
    const call = value.start('resume');
    const actions: LiveMemoryAction[] = [
      { action: 'rename', libraryId: 'default', name: 'Personal' },
      { action: 'set_enabled', enabled: false },
      { action: 'set_visual_enabled', enabled: true },
    ];
    for (const action of actions) {
      socket.receive({
        type: 'host.memory_action',
        requestId: action.action,
        epoch: call.epoch,
        ...action,
      });
      await Promise.resolve();
      expect(results(socket).at(-1)).toMatchObject({
        ok: true,
        memory: { locked: true },
      });
    }
    expect(onMemoryAction).toHaveBeenCalledTimes(3);
    expect(value.getStatus().callId).toBe(call.callId);
  });

  // 【補足】処理中の create に同じ requestId の再送が来ても二重実行せず、完了後の再送にはキャッシュした結果を返すこと。
  it('deduplicates an in-flight create and replays its cached result', async () => {
    let memory = initialMemory();
    let complete: ((memory: LiveMemoryState) => void) | undefined;
    const onMemoryAction = vi.fn(
      () =>
        new Promise<LiveMemoryState>((resolve) => {
          complete = resolve;
        }),
    );
    const value = coordinator({ getMemoryState: () => memory, onMemoryAction });
    const socket = connectReady(value);
    const request = {
      type: 'host.memory_action',
      requestId: 'create-once',
      epoch: 0,
      action: 'create',
      name: 'Work',
    };
    socket.receive(request);
    socket.receive(request);
    expect(onMemoryAction).toHaveBeenCalledTimes(1);
    expect(results(socket)).toHaveLength(0);
    memory = {
      ...memory,
      libraryId: 'lib_work',
      libraries: [...memory.libraries, { id: 'lib_work', name: 'Work' }],
    };
    complete?.(memory);
    await Promise.resolve();
    expect(results(socket)).toHaveLength(1);
    const result = results(socket)[0];
    socket.receive(request);
    expect(onMemoryAction).toHaveBeenCalledTimes(1);
    expect(results(socket)).toEqual([result, result]);
  });

  // 【補足】メモリサービスが例外を投げても ok: false で返し、通話状態に影響させないこと。
  // メモリ機能が無いデーモンでは welcome に memory を載せず、操作には unavailable を返すこと。
  it('contains service errors and reports unavailability without changing call state', async () => {
    const memory = initialMemory();
    const value = coordinator({
      getMemoryState: () => memory,
      onMemoryAction: () => {
        throw new Error('disk full');
      },
    });
    const socket = connectReady(value);
    socket.receive({
      type: 'host.memory_action',
      requestId: 'failed-create',
      epoch: 0,
      action: 'create',
      name: 'Work',
    });
    await Promise.resolve();
    expect(results(socket).at(-1)).toMatchObject({
      ok: false,
      error: 'disk full',
      memory,
    });
    expect(value.getStatus().state).toBe('idle');

    const unsupported = coordinator();
    const legacySocket = connectReady(unsupported);
    expect(
      legacySocket
        .messages()
        .find((message) => message.type === 'host.welcome'),
    ).not.toHaveProperty('memory');
    legacySocket.receive({
      type: 'host.memory_action',
      requestId: 'unavailable',
      epoch: 0,
      action: 'set_enabled',
      enabled: true,
    });
    await Promise.resolve();
    expect(results(legacySocket).at(-1)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/unavailable/),
    });
  });

  // 【補足】Host が再接続（新しいリース）した後に、古い接続で受けた操作の結果が遅れて完了しても、
  // 新しい接続には送らないこと（別の Host インスタンスに無関係な応答を送らない）。
  it('does not deliver late memory results into a replacement Host lease', async () => {
    const memory = initialMemory();
    let complete: ((memory: LiveMemoryState) => void) | undefined;
    const onMemoryAction = vi.fn(
      () =>
        new Promise<LiveMemoryState>((resolve) => {
          complete = resolve;
        }),
    );
    const value = coordinator({ getMemoryState: () => memory, onMemoryAction });
    const first = connectReady(value);
    first.receive({
      type: 'host.memory_action',
      requestId: 'old-lease-request',
      epoch: 0,
      action: 'create',
      name: 'Work',
    });
    first.close();
    const next = connectReady(
      value,
      readyHello({
        instanceNonce: 'host_instance_nonce_0002',
      }),
    );
    const messagesBeforeCompletion = next.messages();
    complete?.(memory);
    await Promise.resolve();
    expect(onMemoryAction).toHaveBeenCalledTimes(1);
    expect(results(first)).toHaveLength(0);
    expect(results(next)).toHaveLength(0);
    expect(next.messages()).toEqual(messagesBeforeCompletion);
    expect(next.readyState).toBe(WebSocket.OPEN);
  });
});

/** Reach into the private pending-capture map to pin its cleanup paths. （private な待ち一覧 Map を覗き、後片付けの経路を検証するためのヘルパー） */
function pendingVisualCaptureCount(value: LiveHostCoordinator): number {
  return (value as unknown as { pendingVisualCaptures: Map<string, unknown> })
    .pendingVisualCaptures.size;
}

/** Reach into the private inactive-waiter set to pin notifyInactive. （private な inactiveWaiters を覗き、notifyInactive の後片付けを検証するためのヘルパー） */
function inactiveWaiterCount(value: LiveHostCoordinator): number {
  return (value as unknown as { inactiveWaiters: Set<() => void> })
    .inactiveWaiters.size;
}
