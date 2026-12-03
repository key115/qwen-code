/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: live-host-coordinator.ts の LiveHostCoordinator（Live Voice でデーモンと
// Host = マイク/スピーカー/画面キャプチャを担うアプリとの WebSocket 接続を管理する調停役）のユニットテスト。
// 主に macOS ネイティブ Host（attachHost）を対象とする（ブラウザ Host は live-host-coordinator.browser.test.ts）。
// 検証の観点:
// 1. 通話開始前の所有権確認（beforeStart = admission）の失敗・中断・後勝ちの扱いと、エラーメッセージの秘匿。
// 2. 通話（call）を epoch（通話世代番号）で管理し、古い epoch の更新・操作・音声を無視すること。
// 3. 停止時の drain（最後の発話の保存完了を待つ）と、置き換え（'new'）が保存完了後にだけ始まること。
// 4. Host の hello 検証（nonce・プロトコル版・権限・セルフチェック）と、準備状況（readiness）喪失時の停止。
// 5. Appshot（画面のスクリーンショット＋アクセシビリティ情報の取得）とショートカット設定の要求/応答の対応付け。
// 6. 音声フレームの形式（epoch ヘッダー付きバイナリ）とミュート、心拍（heartbeat）切れでの切断。
// 本物の WebSocket は使わず、EventEmitter ベースの FakeSocket で送受信を記録・注入する。
import { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LiveHostCoordinator,
  LiveUnavailableError,
} from './live-host-coordinator.js';
import { ConversationRuntimeOwnershipError } from '../conversations/conversation-runtime-errors.js';
import {
  LIVE_HOST_BUNDLE_ID,
  LIVE_HOST_PROTOCOL_VERSION,
  LIVE_INPUT_AUDIO_EPOCH_BYTES,
  LIVE_OUTPUT_AUDIO_EPOCH_BYTES,
  LIVE_OUTPUT_AUDIO_HEADER_BYTES,
  type LiveDaemonMessage,
  type LiveHostHello,
} from './types.js';

// 【補足】ws ライブラリの WebSocket の代わりに使うテスト用ソケット。コーディネーターが使う最小限の
// API（readyState / bufferedAmount / send / close と 'message'・'close' イベント）だけを持つ。
// - send() された内容は sent に記録し、messages()（JSON テキスト）/ outputFrames()（出力音声バイナリ）で取り出す。
// - receive() / receiveAudio() / receiveRawAudio() は「Host からメッセージが届いた」ことを 'message' イベントで再現する。
//   'message' の第 2 引数は ws と同じく「バイナリかどうか（isBinary）」。
// - close() は closeCode を記録する。テストではこのコード（4003 / 4006 / 4009 / 1002 / 1009 等）で切断理由を判定する。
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

  // 【補足】入力音声フレームを組み立てて受信させる。形式は「先頭 8 バイト = 通話 epoch（64bit ビッグエンディアン）
  // + 残り = PCM16 音声データ」。epoch を付けることで、古い通話の音声が新しい通話に混ざるのを防ぐ。
  receiveAudio(epoch: number, bytes: readonly number[]): void {
    const frame = Buffer.alloc(LIVE_INPUT_AUDIO_EPOCH_BYTES + bytes.length);
    frame.writeBigUInt64BE(BigInt(epoch), 0);
    Buffer.from(bytes).copy(frame, LIVE_INPUT_AUDIO_EPOCH_BYTES);
    this.emit('message', frame, true);
  }

  // 【補足】epoch ヘッダーなしの生バイナリを受信させる（プロトコル違反の再現用）。
  receiveRawAudio(bytes: readonly number[]): void {
    this.emit('message', Buffer.from(bytes), true);
  }

  // 【補足】送信記録のうち文字列（JSON 制御メッセージ）だけを取り出してパースする。
  // `(value): value is string => ...` は型ガード（type predicate）で、filter 後の配列を string[] に絞り込める。
  messages(): LiveDaemonMessage[] {
    return this.sent
      .filter((value): value is string => typeof value === 'string')
      .map((value) => JSON.parse(value) as LiveDaemonMessage);
  }

  // 【補足】送信記録のうちバイナリ（出力音声フレーム）を分解する。ヘッダーは
  // 「epoch（8 バイト）+ outputId（8 バイト、再生世代番号）」で、その後ろが音声データ。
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

// 【補足】作成したコーディネーターの一覧（afterEach で dispose してタイマー等を片付ける）と、
// Appshot 応答に使う最小の JPEG（SOI + EOI マーカーだけ）を Base64 にしたもの。
const coordinators: LiveHostCoordinator[] = [];
const TEST_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');

// 【補足】「すべての権限が許可され、セルフチェックも全部成功している」ネイティブ Host の hello メッセージ。
// Host は接続直後にこれを送り、デーモンはこれを見て Live を利用可能かどうか判断する。
// overrides で一部の項目だけ差し替えて、権限拒否などの状況を作る（`Partial<T>` は全プロパティを省略可能にした型）。
function readyHello(overrides: Partial<LiveHostHello> = {}): LiveHostHello {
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
    ...overrides,
  };
}

// 【補足】テスト用コーディネーターを作る。プロバイダー（音声 AI の接続先）は ready、Appshot も ready にして、
// 「Host が繋がれば使える」状態から始める。`ConstructorParameters<typeof X>[0]` はコンストラクター第 1 引数の型を取り出す。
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

// 【補足】正しい discovery nonce で Host を接続し、hello を受信させるまでを行う。
// nonce は discovery ファイル（discovery.ts）に書かれたデーモンの識別子で、Host が正しいデーモンに
// 繋いだことの証明になる。戻り値の FakeSocket で以降の送受信を操作・確認する。
function connectReady(
  value: LiveHostCoordinator,
  hello = readyHello(),
): FakeSocket {
  const socket = new FakeSocket();
  value.attachHost(socket as unknown as WebSocket, value.daemonInstanceNonce);
  socket.receive(hello);
  return socket;
}

// 【補足】各テスト後にコーディネーターを破棄し（心拍タイマー等を止める）、偽タイマーを本物に戻す。
afterEach(() => {
  for (const value of coordinators.splice(0)) value.dispose();
  vi.useRealTimers();
});

describe('LiveHostCoordinator', () => {
  it.each(['toggle', 'new'] as const)(
    'retains a Host %s ownership admission refusal in status',
    async (action) => {
      // 【補足】Host のボタン操作（toggle / new）で通話を始めようとしたが、beforeStart（会話ランタイムの
      // 所有権確認。discovery.ts の assertLiveDiscoveryPublisher() 等）が「使用中」で拒否した場合:
      // 1. onStart は呼ばれず、状態は error になり、そのメッセージが Host への host.state にも載る。
      // 2. cause に含まれる内部情報（パス・PID・nonce）は Host にも getStatus() にも漏らさない。
      // 3. Host が再接続しても、welcome メッセージでエラー状態が引き継がれる（ユーザーが理由を見られる）。
      // 4. 次の操作で beforeStart が成功すれば通話が始まり、エラーメッセージは消える。
      // setImmediate を await するのは、非同期の beforeStart の結果処理が終わるのを 1 ターン待つため。
      // expect.soft は失敗しても即座にテストを止めず、残りの検証も続けるアサーション。
      const failure = new ConversationRuntimeOwnershipError(
        'conversation_runtime_in_use',
        true,
        { cause: new Error('/private/locator pid=1234 nonce=secret') },
      );
      const beforeStart = vi
        .fn<() => Promise<void>>()
        .mockRejectedValueOnce(failure)
        .mockResolvedValue(undefined);
      const onStart = vi.fn();
      const value = coordinator({ handlers: { beforeStart, onStart } });
      const socket = connectReady(value);
      socket.receive({ type: 'host.action', action });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(beforeStart).toHaveBeenCalledOnce();
      expect(onStart).not.toHaveBeenCalled();
      expect
        .soft(
          socket
            .messages()
            .filter((message) => message.type === 'host.state')
            .at(-1),
        )
        .toMatchObject({
          status: { state: 'error', message: failure.message },
        });
      expect.soft(value.getStatus()).toMatchObject({
        available: true,
        state: 'error',
        message: failure.message,
      });
      expect(JSON.stringify(socket.messages())).not.toContain('/private');
      expect(JSON.stringify(value.getStatus())).not.toContain('secret');
      socket.close();
      const reconnected = connectReady(value);
      expect
        .soft(
          reconnected
            .messages()
            .find((message) => message.type === 'host.welcome'),
        )
        .toMatchObject({
          status: { state: 'error', message: failure.message },
        });
      reconnected.receive({ type: 'host.action', action });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(onStart).toHaveBeenCalledOnce();
      expect(value.getStatus().message).toBeUndefined();
    },
  );

  // 【補足】所有権エラー以外の任意の例外で beforeStart が失敗した場合は、元のメッセージ（内部パス等を含みうる）
  // を出さず、汎用の 'Live Voice failed to start.' に置き換える（サニタイズ）ことを確認する。
  it('retains a sanitized arbitrary admission failure', async () => {
    const value = coordinator({
      handlers: {
        beforeStart: async () => {
          throw new Error('/private/locator pid=1234 nonce=secret');
        },
      },
    });
    const socket = connectReady(value);
    socket.receive({ type: 'host.action', action: 'toggle' });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(
      socket
        .messages()
        .filter((message) => message.type === 'host.state')
        .at(-1),
    ).toMatchObject({
      status: { state: 'error', message: 'Live Voice failed to start.' },
    });
    expect.soft(value.getStatus()).toMatchObject({
      available: true,
      state: 'error',
      message: 'Live Voice failed to start.',
    });
    expect(JSON.stringify(socket.messages())).not.toContain('/private');
    expect(JSON.stringify(value.getStatus())).not.toContain('secret');
  });

  it.each(['stop', 'deactivate', 'dispose', 'detach'] as const)(
    'invalidates an admission pending before %s',
    async (action) => {
      // 【補足】beforeStart の完了を待っている間に、停止（stop）・無効化（deactivate）・破棄（dispose）・
      // Host 切断（detach）のいずれかが起きたら、その後で beforeStart が成功しても通話を始めない。
      // 「ユーザーが止めたのに、遅れて通話が始まる」事故を防ぐ。`admit!` の `!` は「後で必ず代入される」
      // ことを TypeScript に伝える明確な代入アサーション（definite assignment assertion）。
      // `value[action]()` はメソッド名の文字列で呼び分けている（Java のリフレクションに近い動的呼び出し）。
      let admit!: () => void;
      const beforeStart = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            admit = resolve;
          }),
      );
      const onStart = vi.fn();
      const value = coordinator({ handlers: { beforeStart, onStart } });
      const socket = connectReady(value);
      const pending = value.requestStart('resume');
      expect(beforeStart).toHaveBeenCalledOnce();
      if (action === 'detach') socket.close();
      else await value[action]();
      admit();
      await pending;
      expect(onStart).not.toHaveBeenCalled();
      expect(value.getStatus().callId).toBeUndefined();
      expect(
        socket
          .messages()
          .some((message) => message.type === 'host.capture_visual'),
      ).toBe(false);
    },
  );

  it.each(['toggle', 'new'] as const)(
    'routes Host %s through admission and discards a superseded rejection',
    async (action) => {
      // 【補足】Host の操作も beforeStart（admission）を必ず経由することと、待機中に stop() で上書きされた
      // 後に届いた拒否（reject）は捨てられ、Host に何も送られない（送信件数が増えない）ことを確認する。
      // 古い操作の失敗で、新しい状態がエラー表示に書き換わるのを防ぐ。
      let reject!: (error: Error) => void;
      const beforeStart = vi.fn(
        () =>
          new Promise<void>((_resolve, rejectPromise) => {
            reject = rejectPromise;
          }),
      );
      const onStart = vi.fn();
      const value = coordinator({ handlers: { beforeStart, onStart } });
      const socket = connectReady(value);
      socket.receive({ type: 'host.action', action });
      expect(beforeStart).toHaveBeenCalledOnce();
      value.stop();
      const messages = socket.sent.length;
      reject(new Error('private locator details'));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(onStart).not.toHaveBeenCalled();
      expect(socket.sent).toHaveLength(messages);
    },
  );

  // 【補足】置き換え予約が後続の開始要求で取り消されることを確認する。流れ:
  // 1. requestStart('resume') で通話 1 が始まる（onStart 1 回目）。
  // 2. requestStart('new') で通話 1 の停止を開始し、「停止完了後に新規通話」を予約する（onStop は未完了）。
  // 3. もう一度 requestStart('new')。beforeStart の完了待ちに入り、この時点で 2 の予約は取り消される。
  // 4. finishStop() で停止が完了しても、取り消し済みなので新規通話は始まらない（onStart は 1 回のまま）。
  // 5. admitLatest() で 3 の admission が通ると、そこで初めて mode='new' の通話が始まる（2 回目）。
  // 二重に通話が始まったり、古い予約で始まったりしないことの検証。
  it('cancels a delayed replacement when a later admission arrives', async () => {
    let finishStop!: () => void;
    let admitLatest!: () => void;
    const onStart = vi.fn();
    const beforeStart = vi
      .fn<() => Promise<void>>()
      .mockResolvedValue(undefined);
    const value = coordinator({
      handlers: {
        beforeStart,
        onStart,
        onStop: () =>
          new Promise<void>((resolve) => {
            finishStop = resolve;
          }),
      },
    });
    connectReady(value);
    await value.requestStart('resume');
    await value.requestStart('new');
    beforeStart.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          admitLatest = resolve;
        }),
    );
    const pending = value.requestStart('new');
    finishStop();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(onStart).toHaveBeenCalledOnce();
    admitLatest();
    await pending;
    expect(onStart).toHaveBeenCalledTimes(2);
    expect(onStart).toHaveBeenLastCalledWith(
      expect.objectContaining({ mode: 'new' }),
    );
  });

  // 【補足】Appshot（画面のスクリーンショット＋アプリ名・ウィンドウ名・アクセシビリティテキスト）の要求は、
  // 現在の Live 通話のコーディネーターセッション（ここでは 'coordinator-1'）からだけ受け付ける。
  // 1. 他のセッション（'worker-1'）からの要求は拒否する（無関係なセッションに画面を覗かせない）。
  // 2. 正しいセッションからの要求で Host に host.capture_visual が送られ、requestId で応答と対応付ける。
  // 3. Host の応答から、画像本体を除いたメタ情報（とスクリーンショットの保存パス）が呼び出し側に返る。
  it('routes one correlated Appshot only for the active Live session', async () => {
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
      throw new Error('Missing Appshot request');
    }
    socket.receive({
      type: 'host.visual_capture_result',
      requestId: request.requestId,
      success: true,
      source: 'screen',
      image: TEST_JPEG,
      width: 1280,
      height: 720,
      appName: 'Google Chrome',
      windowTitle: 'LIVE_APP_A',
      accessibilityText: 'AXWindow LIVE_APP_A',
      screenshotPath: '/private/tmp/qwen-live-appshot/test.png',
    });

    await expect(capture).resolves.toEqual({
      appName: 'Google Chrome',
      windowTitle: 'LIVE_APP_A',
      accessibilityText: 'AXWindow LIVE_APP_A',
      screenshotPath: '/private/tmp/qwen-live-appshot/test.png',
    });
    value.stop();
  });

  // 【補足】コーディネーターセッションがツール実行の許可待ち（pendingPermission）の間だけ、状態に
  // 「どのワークスペースのどのセッションか」を載せる。Web Shell はこれを見て許可ダイアログの対象を開ける。
  // 許可待ちが解除されたら消え、古い epoch からの設定は false（無視）になる。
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

  // 【補足】停止処理中（stopping、onStop の完了待ち = drain）でも、その通話のセッションは Appshot を完了できる。
  // 停止直前の発話に対するエージェントの処理が、画面情報を必要とする場合があるため。
  // drain が終われば状態は idle に戻る。
  it('lets the active Live session finish Appshot during stop drain', async () => {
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
      throw new Error('Missing Appshot request');
    }
    socket.receive({
      type: 'host.visual_capture_result',
      requestId: request.requestId,
      success: true,
      source: 'screen',
      image: TEST_JPEG,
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

  // 【補足】Host が Appshot に応答しない場合、appshotTimeoutMs（ここでは 100ms）でタイムアウトして reject する。
  // vi.useFakeTimers() で時計を偽物にし、advanceTimersByTimeAsync で一瞬で 100ms 進める。
  // `capture.catch(...)` を先に付けておくのは、未処理の Promise 拒否（unhandled rejection）警告を避けるため。
  it('bounds a Host capture that never answers', async () => {
    vi.useFakeTimers();
    const value = coordinator({ appshotTimeoutMs: 100 });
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

  // 【補足】setAppshotReadiness を呼ばずに作ったコーディネーター（Appshot の動作確認が済んでいない）は、
  // Host が完全に準備できていても available=false・blocker='appshot' になる（確認できるまで使わせない fail closed）。
  // 設定済みのショートカットは状態にそのまま表示される。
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

  // 【補足】グローバルショートカットの変更は二段階: Host に host.set_shortcut を送り、Host が OS への登録に
  // 成功したと host.shortcut_result で返して初めて確定する。それまでは既定値（'Command+E'）のまま。
  // 登録できていないショートカットを「設定済み」と表示しないため。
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

  // 【補足】他アプリと衝突して Host が登録を拒否したら、変更要求は Host のエラーメッセージで reject し、
  // 以前のショートカットを維持する。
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

  // 【補足】空文字のショートカットは「ショートカット無効」を意味する。それでも Live 自体は使える（available=true）。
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

  // 【補足】接続時に提示された nonce が discovery ファイルのものと違えば、コード 4003 で切断し Host として扱わない。
  // 別のデーモン向けの Host や、なりすましの接続を受け入れないため。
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

  // 【補足】カメラ権限の項目が導入される前の旧プロトコル（v7）の hello は、「壊れたメッセージ」ではなく
  // 「バージョン非互換」（コード 4006、blocker='host_version'）として報告する。
  // ユーザーに「Host アプリを更新してください」と案内できるようにするため。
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

  // 【補足】一方、現行プロトコル版を名乗るのにカメラ権限の項目が欠けている hello は不正メッセージとして
  // コード 1002（プロトコルエラー）で切断し、Host 未接続（host_missing）扱いにする。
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

  // 【補足】正常系: 互換で全権限が揃った Host には host.welcome → host.state の順で送り、全要件が ready になる。
  // 同時に接続できる Host は 1 つだけなので、2 つ目はコード 4009 で切断される。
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

  // 【補足】セッションの所在（ワークスペースパスとセッション ID）は getStatus()（Web Shell 向け）には含めるが、
  // ネイティブ Host へのメッセージには一切含めない。Host には不要な情報で、ローカルパスの露出を避けるため。
  // ワーカー（コーディネーターが作業を任せた子セッション）も isActiveSession() では Live 通話の一部と判定される。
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

    expect(value.getStatus().coordinator).toEqual({
      workspaceCwd: '/private/conversations/coordinator',
      sessionId: 'coordinator-session',
    });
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

  // 【補足】権限が 1 つでも欠けていれば（ここでは画面収録が拒否）通話を開始できず、LiveUnavailableError を投げる。
  // 状態には不足している要件（blocker）が示され、UI でどの権限を許可すべきか案内できる。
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

  // 【補足】Host 側が準備完了でも、デーモン側の Appshot 経路（エージェントが画面情報を取得するための組み込みの仕組み）
  // が使えなければ開始できない。理由のメッセージも状態に載る。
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

  // 【補足】通話の世代管理（epoch）の基本:
  // 1. 'resume' は既存の通話をそのまま返す（同じ callId）。
  // 2. 'new' は旧通話を止めて（onStop に旧 epoch）、より大きい epoch の新通話を始める。
  //    ここでは onStop が同期的に終わるため、新通話はすぐ始まり onStart は 2 回になる。
  // 3. 旧 epoch への状態更新（setCallState）は false で無視される。
  // 4. Host から旧 epoch 付きの stop が来ても今の通話は止めず、'stale_epoch' エラーを返す。
  // 5. 停止済みの後に届いた旧 epoch 付きの 'new' 操作でも通話は始まらない（idle のまま）。
  // 遅れて届いたメッセージで、意図しない通話の停止や開始が起きるのを防ぐ。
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

  // 【補足】停止要求後も、onStop（最後の発話の保存などの drain 処理）が終わるまでは同じ epoch の通話として扱い、
  // 遅れて確定した文字起こし（transcript）を受け付ける。drain 完了後に idle になり callId が消える。
  // drain 中に epoch を捨てると、最後の発話内容が失われてしまう。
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

  // 【補足】ユーザーの発話の文字起こし（transcript）、アシスタントの返答の字幕（caption）、作業状況の表示
  // （statusText）は別々の項目として状態に保持し、Host にも host.state で配信される（中国語の例文はそのまま）。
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

  // 【補足】'new'（新しい通話への置き換え）は、旧通話の最後の入力が保存されてから始める。
  // lifecycle 配列に出来事の順番を記録し、次の順序を検証する:
  //   start:resume → stop:requested → persist:exact-final（保存完了）→ start:new
  // 保存完了前の start() 呼び出しは、旧通話の epoch/callId と 'stopping' 状態を返すだけ。
  // 保存前に新しい通話を始めると、旧通話の最後の発話が新しい会話に紛れ込んだり失われたりするため。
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

  // 【補足】onStop が { error } を返す（保存に失敗した）場合は、新しい通話へ切り替えず（rotate しない）、
  // エラー状態にしてメッセージを表示する。保存失敗を黙って次へ進めないための検証。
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

  // 【補足】'new' で置き換え待ちの間にユーザーが明示的に stop したら、予約していた新規通話は取り消す。
  // drain 完了後は idle になり、onStart は最初の 1 回だけ。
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

  // 【補足】通常の停止でも、drain（最後の入力の保存）が失敗したと報告されたら、黙って idle にせず
  // エラー状態として理由を表示する。ユーザーが「最後の発話が保存されていない」ことに気づけるようにする。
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

  // 【補足】旧バージョンのプロトコルで使われていて、現在は廃止されたメッセージ（権限要求、セッションを開く操作、
  // 旧形式の画面コンテキスト応答）は、不正メッセージとして host.error を返しコード 1002 で切断する。
  // 廃止した機能が古い Host から呼ばれて予期せぬ動作をするのを防ぐ。メッセージごとに新しいコーディネーターで確認する。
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

  // 【補足】onStart ハンドラーが同期的に例外を投げても start() の呼び出し元には伝播させず、
  // 通話をエラー状態（'Live Voice failed to start.'）にして閉じ込める。HTTP ルート等が落ちないようにするため。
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

  // 【補足】出力音声（AI の声）は「epoch + outputId（再生世代）」ヘッダー付きのバイナリで Host に送る。
  // clearOutput()（ユーザーが割り込んで話し始めた時などに再生を打ち切る）までは同じ outputId=1、
  // 打ち切り後に送る音声は outputId=2 になる。Host は古い outputId の音声を破棄でき、割り込み後に
  // 古い返答の続きが再生されるのを防げる。
  it('frames one output generation until playback is cleared', () => {
    const value = coordinator();
    const socket = connectReady(value);
    const call = value.start('resume');

    expect(value.sendOutputAudio(call.epoch, Buffer.from([1, 0]))).toBe(true);
    expect(value.sendOutputAudio(call.epoch, Buffer.from([2, 0]))).toBe(true);
    expect(socket.outputFrames()).toEqual([
      { epoch: call.epoch, outputId: 1, audio: Buffer.from([1, 0]) },
      { epoch: call.epoch, outputId: 1, audio: Buffer.from([2, 0]) },
    ]);

    value.clearOutput(call.epoch);
    expect(value.sendOutputAudio(call.epoch, Buffer.from([3, 0]))).toBe(true);
    expect(socket.outputFrames().at(-1)).toEqual({
      epoch: call.epoch,
      outputId: 2,
      audio: Buffer.from([3, 0]),
    });
  });

  // 【補足】ミュートの挙動:
  // 1. 通話中・非ミュートなら、受信した音声（epoch ヘッダーを除いた PCM16）を onInputAudio に渡す。
  // 2. 入力ミュート中の音声は捨てる（AI に聞かせない）。
  // 3. 出力ミュート中は sendOutputAudio() が true（受理）を返しても実際には送信しない。
  //    ミュートにした瞬間に host.clear_output を送り、再生中の音声も止める。
  it('forwards bounded PCM only for an active, unmuted call', () => {
    const onInputAudio = vi.fn();
    const value = coordinator({ handlers: { onInputAudio } });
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
    expect(value.sendOutputAudio(call.epoch, Buffer.from([0, 0]))).toBe(true);
    expect(value.sendOutputAudio(call.epoch, Buffer.from([1, 0]))).toBe(true);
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

  // 【補足】onInputAudio が false を返す（音声 AI プロバイダーへの送信経路が音声を受け取れなかった）場合は、
  // 音声が欠けたまま会話が続かないよう通話をエラーにする。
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

  // 【補足】停止の drain 中に同じ epoch の音声が届いても、onInputAudio には渡さず静かに捨てる。
  // （onInputAudio は false を返すモックなので、もし渡せば上のテストと同様にエラーになってしまう）
  // drain 完了後はエラーメッセージなしで idle になり、次の通話はより大きい epoch で始まる。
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

  // 【補足】新しい通話を始めた後に届いた旧 epoch の音声は捨て、新 epoch の音声だけを渡す。
  // 前の会話の音声が新しい会話に混入しないための検証。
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

  // 【補足】onInputAudio の中で stop() を呼んだ上で例外を投げる、という意地の悪いハンドラーでも、
  // デーモンがクラッシュせず、Host の接続も切らず（closeCode が未設定）、停止は 1 回だけ行われることを確認する。
  // ref オブジェクトは、ハンドラー作成時点ではまだ存在しないコーディネーターを後から参照するための入れ物。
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

  // 【補足】epoch ヘッダー（8 バイト）より短いバイナリはプロトコル違反として、コード 1009 で切断する。
  it('rejects binary input without the protocol-v2 epoch header', () => {
    const value = coordinator();
    const socket = connectReady(value);
    value.start('resume');

    socket.receiveRawAudio([1, 0]);

    expect(socket.closeCode).toBe(1009);
  });

  // 【補足】通話中に音声 AI プロバイダーへ到達できなくなったら、利用不可（unavailable）にして通話を止める。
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

  // 【補足】準備状況の喪失で停止した場合も、drain（保存）が終わるまではセッションを「Live 通話のもの」として
  // 保持する（isActiveSession が true、callId も残る）。drain 完了後に解放される。
  // 保存中に他の処理がセッションを奪わないようにするため。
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

  // 【補足】プロバイダーの状態が「確認中（checking）」になっただけなら、進行中の通話は止めない（一時的な再確認で
  // 会話を切らない）。ただし available=false なので、新しい通話の開始（'new'）は拒否する。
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

  // 【補足】プロバイダー確認中であっても、Appshot が使えなくなるという「確定した」障害が起きたら通話を止める。
  // checking の猶予は、確定的な障害を見逃す理由にはならない。onStop はちょうど 1 回。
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

  // 【補足】同様に、Host が再送した hello で権限（画面収録）が拒否に変わった場合も、確認中であっても通話を止める。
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

  // 【補足】明示的な stop() と準備状況の喪失（stop 中の状態再計算で検出される）が重なっても、
  // onStop は 1 回だけ呼ばれる。二重停止で保存処理が重複するのを防ぐ。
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

  // 【補足】アプリケーションレベルの心拍（heartbeat）: 5ms ごとに確認し、10ms 応答が無ければ Host を死んだとみなす。
  // 現在時刻（now）を 20 に進めてから 5ms 分タイマーを動かすと、コード 4008 で切断され、
  // blocker='host_disconnected' になり、通話も停止される。Host アプリが固まった場合に通話を放置しないため。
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

  // 【補足】Live を無効化（deactivate）するときは、まず通話を停止して drain の完了を待ち、その後で Host を
  // コード 1001（Going Away）で切断する。先に切断すると最後の発話の保存や Host への状態通知ができなくなるため。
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

  // 【補足】設定ファイル由来のショートカットは、Host 接続前でも状態に反映できる（Host の確認は不要）。
  it('applies a configured shortcut before a Host connects', () => {
    const value = coordinator();
    expect(value.setConfiguredShortcut('Command+K').shortcut).toBe('Command+K');
  });
});
