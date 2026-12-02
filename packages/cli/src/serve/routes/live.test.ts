/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./live.ts の registerLiveRoutes() が登録する Live Voice（音声通話）の
// HTTP ルート群（GET /live/status、POST /live/start・/live/new・/live/stop・/live/mute・/live/shortcut）
// のテスト。本物の LiveHostCoordinator（../live/live-host-coordinator.ts）を使い、Host（音声エンドポイント
// となる macOS アプリ等）との WebSocket だけを FakeSocket で偽装して、
// - 準備状況（readiness）の公開内容と、使えない場合の 503 応答
// - 通話の開始→ミュート→新規通話→停止という一連のライフサイクル
// - 入力検証、ショートカット変更の永続化とロールバック
// - 会話ランタイムの所有権エラーを内部情報を漏らさずに返すこと
// を検証する。本番では packages/cli/src/serve/server.ts から registerLiveRoutes() が呼ばれる。
import { EventEmitter } from 'node:events';
import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveHostCoordinator } from '../live/live-host-coordinator.js';
import {
  LIVE_HOST_BUNDLE_ID,
  LIVE_HOST_PROTOCOL_VERSION,
} from '../live/types.js';
import { registerLiveRoutes } from './live.js';
import { ConversationRuntimeOwnershipError } from '../conversations/conversation-runtime-errors.js';

// 【補足】ws の WebSocket を模したテスト用ソケット。EventEmitter を継承し、coordinator が
// on('message') / on('close') で購読するイベントをテスト側から emit できるようにしている。
// - send(): coordinator → Host 方向の送信。host.set_shortcut（ショートカット登録要求）だけに反応し、
//   queueMicrotask で非同期に host.shortcut_result を返信する（本物の Host が非同期に応答するのを模擬）。
//   shortcutError がセットされていれば失敗（例: 既に使用中）として返す。
// - close(): 接続を閉じた状態にして 'close' を発火する。
// - hello(): Host 側の最初のハンドシェイク host.hello を送る。プロトコルバージョン・バンドル ID が
//   正しく、全権限が granted・全セルフチェックが成功なので、coordinator は Host を「準備完了」と判断する。
// 第 2 引数 false は ws の 'message' イベントの isBinary フラグ（テキストフレーム扱い）。
class FakeSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  bufferedAmount = 0;

  shortcutError?: string;

  send(data: string | Uint8Array): void {
    if (typeof data !== 'string') return;
    const message = JSON.parse(data) as Record<string, unknown>;
    if (message['type'] !== 'host.set_shortcut') return;
    queueMicrotask(() => {
      this.emit(
        'message',
        Buffer.from(
          JSON.stringify({
            type: 'host.shortcut_result',
            requestId: message['requestId'],
            shortcut: message['shortcut'],
            success: !this.shortcutError,
            ...(this.shortcutError ? { error: this.shortcutError } : {}),
          }),
        ),
        false,
      );
    });
  }

  close(): void {
    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }

  hello(): void {
    this.emit(
      'message',
      Buffer.from(
        JSON.stringify({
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
        }),
      ),
      false,
    );
  }
}

// 【補足】テストで作った coordinator を記録し、afterEach で dispose()（タイマー等の後片付け）するための配列。
const coordinators: LiveHostCoordinator[] = [];

// 【補足】テスト用の LiveHostCoordinator と Express アプリを組み立てる。
// - providerReady: LLM プロバイダー（音声モデル）の設定が揃っているか。false なら
//   blocker: 'provider_config' で「利用不可」になる
// - persistShortcut: ショートカットをユーザー設定に保存する関数。渡さなければ deps に含めない
//   （条件付きスプレッド `...(cond ? { x } : {})` は、値が無いときにキー自体を省略するための JS のイディオム。
//   `persistShortcut: undefined` を渡すのとは異なり、'persistShortcut' in deps も false になる）
// Appshot（画面キャプチャ用の組み込みチャンネル）は ready に設定し、mutate は何もしない passthrough。
function harness(
  providerReady = true,
  persistShortcut?: (shortcut: string) => Promise<void>,
) {
  const coordinator = new LiveHostCoordinator({
    daemonInstanceNonce: 'daemon_instance_nonce_0001',
    getProviderReadiness: () =>
      providerReady
        ? { state: 'ready' }
        : { state: 'unavailable', blocker: 'provider_config' },
  });
  coordinator.setAppshotReadiness({ state: 'ready' });
  coordinators.push(coordinator);
  const app = express();
  app.use(express.json());
  registerLiveRoutes(app, {
    coordinator,
    mutate: () => ((_req, _res, next) => next()) as RequestHandler,
    ...(persistShortcut ? { persistShortcut } : {}),
  });
  return { app, coordinator };
}

// 【補足】FakeSocket を Host として attachHost() で接続し、hello まで送って「準備完了の Host が接続中」の
// 状態を作る。daemonInstanceNonce を一致させることで、別デーモン向けの接続として拒否されないようにする。
function connectReady(coordinator: LiveHostCoordinator): FakeSocket {
  const socket = new FakeSocket();
  coordinator.attachHost(
    socket as unknown as WebSocket,
    coordinator.daemonInstanceNonce,
  );
  socket.hello();
  return socket;
}

afterEach(() => {
  for (const coordinator of coordinators.splice(0)) coordinator.dispose();
});

describe('Live routes', () => {
  // 【補足】通話開始前のフック beforeStart が ConversationRuntimeOwnershipError（会話ランタイムを
  // 別デーモンが所有している）を投げた場合、/live/start と /live/new の両方が 503 と固定の
  // エラーメッセージ・code・retryable だけを返し、cause に含まれるパスや PID、nonce などの内部情報を
  // レスポンスに漏らさないことを検証する（情報漏えい防止）。
  it.each(['/live/start', '/live/new'])(
    'serializes runtime ownership failures from %s without leaking details',
    async (route) => {
      const { coordinator } = harness();
      connectReady(coordinator);
      const app = express();
      app.use(express.json());
      coordinator.setHandlers({
        beforeStart: async () => {
          throw new ConversationRuntimeOwnershipError(
            'conversation_runtime_in_use',
            true,
            {
              cause: new Error(
                '/private/conversations owner=1234 nonce=secret',
              ),
            },
          );
        },
      });
      registerLiveRoutes(app, {
        coordinator,
        mutate: () => ((_req, _res, next) => next()) as RequestHandler,
      });

      const response = await request(app).post(route).send({});

      expect(response.status).toBe(503);
      expect(response.body).toEqual({
        error: 'The Conversations runtime is owned by another daemon.',
        code: 'conversation_runtime_in_use',
        retryable: true,
      });
      expect(JSON.stringify(response.body)).not.toContain('/private');
      expect(JSON.stringify(response.body)).not.toContain('1234');
      expect(JSON.stringify(response.body)).not.toContain('secret');
    },
  );

  // 【補足】プロバイダー未設定時、/live/status は 200 で available: false と blocker を返し、
  // API キーなどの秘密情報（'apiKey' という文字列すら）を含まないこと、/live/start は 503 live_unavailable と
  // 構造化された status を返すことを検証する。
  it('returns non-secret readiness and a structured unavailable response', async () => {
    const { app } = harness(false);

    const status = await request(app).get('/live/status');
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({
      v: 1,
      available: false,
      blocker: 'provider_config',
    });
    expect(JSON.stringify(status.body)).not.toContain('apiKey');

    const start = await request(app).post('/live/start').send({});
    expect(start.status).toBe(503);
    expect(start.body).toMatchObject({
      code: 'live_unavailable',
      status: { available: false, blocker: 'provider_config' },
    });
  });

  // 【補足】Host が準備完了でも、Appshot チャンネルが利用不可なら blocker: 'appshot' となり、
  // status にメッセージと requirements が反映され、通話開始は 503 で拒否されることを検証する。
  it('returns 503 when the built-in Appshot channel is unavailable', async () => {
    const { app, coordinator } = harness();
    connectReady(coordinator);
    coordinator.setAppshotReadiness({
      state: 'unavailable',
      message: 'The built-in Appshot channel is unavailable.',
    });

    const status = await request(app).get('/live/status');
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({
      available: false,
      blocker: 'appshot',
      message: 'The built-in Appshot channel is unavailable.',
      requirements: { appshot: 'unavailable' },
    });

    const start = await request(app).post('/live/start').send({});
    expect(start.status).toBe(503);
    expect(start.body).toMatchObject({
      code: 'live_unavailable',
      status: { available: false, blocker: 'appshot' },
    });
  });

  // 【補足】正常系のライフサイクル: 開始で state 'starting' と callId が発行され、ミュートはその callId に
  // 反映され、/live/new で別の callId の新しい通話になり、停止で state 'idle' かつ callId なしに戻ることを検証する。
  it('starts, mutes, creates a new call, and stops', async () => {
    const { app, coordinator } = harness();
    connectReady(coordinator);

    const start = await request(app).post('/live/start').send({});
    expect(start.status).toBe(200);
    expect(start.body).toMatchObject({ available: true, state: 'starting' });
    const firstCallId = start.body.callId as string;

    const mute = await request(app)
      .post('/live/mute')
      .send({ inputMuted: true, outputMuted: true });
    expect(mute.status).toBe(200);
    expect(mute.body).toMatchObject({
      callId: firstCallId,
      inputMuted: true,
      outputMuted: true,
    });

    const next = await request(app).post('/live/new').send({});
    expect(next.status).toBe(200);
    expect(next.body.callId).not.toBe(firstCallId);

    const stop = await request(app).post('/live/stop').send({});
    expect(stop.status).toBe(200);
    expect(stop.body).toMatchObject({ available: true, state: 'idle' });
    expect(stop.body.callId).toBeUndefined();
  });

  // 【補足】/live/mute は inputMuted / outputMuted の少なくとも一方が boolean である必要があり、
  // 空ボディや文字列値は 400 invalid_live_mute になることを検証する。
  it('rejects an empty or non-boolean mute body', async () => {
    const { app } = harness();
    for (const body of [{}, { inputMuted: 'yes' }]) {
      const response = await request(app).post('/live/mute').send(body);
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('invalid_live_mute');
    }
  });

  // 【補足】ショートカット変更は Host が登録成功を返してから persistShortcut で保存されること、
  // 空文字（Off = ショートカット無効化）も同様に受け付けて保存されることを検証する。
  it('persists a Host-confirmed user shortcut and supports Off', async () => {
    const persistShortcut = vi.fn(async () => {});
    const { app, coordinator } = harness(true, persistShortcut);
    connectReady(coordinator);

    const changed = await request(app)
      .post('/live/shortcut')
      .send({ shortcut: 'Command+Shift+E' });
    expect(changed.status).toBe(200);
    expect(changed.body.shortcut).toBe('Command+Shift+E');
    expect(persistShortcut).toHaveBeenCalledWith('Command+Shift+E');

    const off = await request(app)
      .post('/live/shortcut')
      .send({ shortcut: '' });
    expect(off.status).toBe(200);
    expect(off.body).toMatchObject({ available: true, shortcut: '' });
    expect(persistShortcut).toHaveBeenLastCalledWith('');
  });

  // 【補足】Host がショートカット登録に失敗（他アプリと衝突）した場合、409 live_shortcut_unavailable を返し、
  // 保存は行わず、ショートカットは既定値 'Command+E' のまま変わらないことを検証する。
  it('reports a conflict without persisting or replacing the old shortcut', async () => {
    const persistShortcut = vi.fn(async () => {});
    const { app, coordinator } = harness(true, persistShortcut);
    const socket = connectReady(coordinator);
    socket.shortcutError = 'That shortcut is already in use.';

    const response = await request(app)
      .post('/live/shortcut')
      .send({ shortcut: 'Command+Shift+E' });

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      code: 'live_shortcut_unavailable',
      status: { shortcut: 'Command+E' },
    });
    expect(persistShortcut).not.toHaveBeenCalled();
    expect(coordinator.getStatus().shortcut).toBe('Command+E');
  });

  // 【補足】Host への登録は成功したが設定ファイルへの保存（persistShortcut）が失敗した場合、
  // live.ts は setShortcut(previous) で元のショートカットを Host に登録し直し（ロールバック）、
  // 500 live_shortcut_persist_failed を返すことを検証する。Host 側と保存値の不整合を防ぐための挙動。
  it('restores the old registration when user persistence fails', async () => {
    const persistShortcut = vi.fn(async () => {
      throw new Error('disk full');
    });
    const { app, coordinator } = harness(true, persistShortcut);
    connectReady(coordinator);

    const response = await request(app)
      .post('/live/shortcut')
      .send({ shortcut: 'Command+Shift+E' });

    expect(response.status).toBe(500);
    expect(response.body.code).toBe('live_shortcut_persist_failed');
    expect(coordinator.getStatus().shortcut).toBe('Command+E');
  });
});
