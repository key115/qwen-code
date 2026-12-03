/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QWEN_REALTIME_LIMITS } from '../realtime/realtime-session.js';
import { MonitorDebugStore } from './monitor-debug-store.js';
import {
  DashScopeRealtimeMonitor,
  type DashScopeRealtimeMonitorCallbacks,
  type DashScopeRealtimeMonitorDeps,
  type DashScopeRealtimeMonitorOptions,
} from './realtime-monitor.js';
// 【補足】このファイルの役割: realtime-monitor.ts の DashScopeRealtimeMonitor（知覚監視タスク 1 件ごとに
// DashScope / Qwen-Omni の Realtime API へ WebSocket を張り、映像・音声を送って「今通知すべきか」を判定させる
// クライアント）の単体テスト。実ネットワークの代わりに FakeSocket を注入し、サーバーイベントを手動で流す。
// 2 つの describe がある:
// - 'debug archives': monitor-debug-store.ts と組み合わせ、「実際に送れたものだけ」がデバッグ記録に残るか
// - 本体: 送信キューの背圧（backpressure）、評価（commit → response）の対応付け、エラー時の秘密情報の伏せ字、
//   接続の作り直し（recycle）と古い接続からの遅延イベントの遮断（fence）、メディアの再送（replay）
// 1 回の評価の基本手順: feedAudio/feedImage → requestEvaluation()（無音を足して commit）→ サーバーが committed →
// response.created → response.text.done（'wait' / 'Reply: …'）→ response.done → callbacks.onResult()。

// 【補足】WebSocket の偽物。送信データを sent に記録し、failingTypes に入れた種類のイベントは送信時に例外を投げる
// （送信失敗の再現用）。bufferedAmount を大きくすると「送信バッファが詰まっている（背圧）」状態を作れる。
// emit()/message() でサーバー側からのイベント（message / error / close）を発生させる。
class FakeSocket {
  readonly OPEN = 1;
  readyState = this.OPEN;
  bufferedAmount = 0;
  readonly sent: Array<string | Uint8Array> = [];
  readonly failingTypes = new Set<string>();
  closeCalls = 0;
  private readonly handlers = new Map<
    string,
    Array<(...args: unknown[]) => void>
  >();

  send(data: string | Uint8Array): void {
    const body = JSON.parse(String(data)) as Record<string, unknown>;
    if (this.failingTypes.has(String(body['type']))) {
      throw new Error(`send failed for ${String(body['type'])}`);
    }
    this.sent.push(data);
  }

  close(): void {
    this.closeCalls += 1;
    this.readyState = 3;
  }

  on(event: string, cb: (...args: unknown[]) => void): void {
    const handlers = this.handlers.get(event) ?? [];
    handlers.push(cb);
    this.handlers.set(event, handlers);
  }

  emit(event: string, ...args: unknown[]): void {
    for (const handler of this.handlers.get(event) ?? []) handler(...args);
  }

  message(body: Record<string, unknown>): void {
    this.emit('message', JSON.stringify(body), false);
  }
}

// 【補足】テスト共通のモニター設定。音声と映像の両方を使う event モード、文脈ウィンドウ 60 秒、
// 100 回評価するまで接続を作り直さない（通常のテストで recycle が起きないようにする）。
const DEFAULT_OPTIONS: DashScopeRealtimeMonitorOptions = {
  endpoint: 'https://dashscope.example/compatible-mode/v1',
  apiKey: 'sk-test',
  model: 'qwen3.5-omni-plus-realtime',
  taskId: 'task-1',
  taskGeneration: 7,
  instruction: 'Tell me when the kettle boils.',
  monitorMode: 'event',
  modalities: ['audio', 'vision'],
  contextWindowSec: { audio: 60, vision: 60 },
  sessionRecycleEvals: 100,
};

// 【補足】ログや結果に漏れていないかを検査するための目印文字列（センチネル sentinel）。
// API キー役と、プロバイダー（サーバー）から返る非公開テキスト役。
const API_KEY_SENTINEL = 'sk-monitor-api-key-sentinel';
const PROVIDER_SECRET_SENTINEL = 'provider-private-sentinel';

// 【補足】FakeSocket に送られた JSON を解析して返すヘルパーと、その type だけを並べるヘルパー。
function sentBodies(socket: FakeSocket): Array<Record<string, unknown>> {
  return socket.sent.map(
    (entry) => JSON.parse(String(entry)) as Record<string, unknown>,
  );
}

function sentTypes(socket: FakeSocket): string[] {
  return sentBodies(socket).map((body) => String(body['type']));
}

// 【補足】SOI（FF D8）と EOI（FF D9）だけを持つ極小 JPEG を作る。marker の値で画像を区別する。
function jpeg(marker: number): string {
  return Buffer.from([0xff, 0xd8, marker, 0xff, 0xd9]).toString('base64');
}

// 【補足】画像の SHA-256 先頭 16 桁。診断ログ（onDebug）の frameHash と比較するのに使う。
function frameHash(image: string): string {
  return createHash('sha256')
    .update(Buffer.from(image, 'base64'))
    .digest('hex')
    .slice(0, 16);
}

// 【補足】モニターを組み立てるヘルパー。optionOverrides で設定を、depOverrides で依存
// （maxQueuedInputs = 送信待ちキュー上限、now = 時刻関数、タイムアウト値など）を差し替えられる。
// Omit<T, 'createWebSocket'> は T から指定プロパティを除いた型（ソケット生成は常にこのヘルパーが握る）。
// `satisfies` で型適合だけを検査し、callbacks の各値を vi.fn のモック型のまま扱えるようにしている。
function createHarness(
  optionOverrides: Partial<DashScopeRealtimeMonitorOptions> = {},
  depOverrides: Omit<DashScopeRealtimeMonitorDeps, 'createWebSocket'> = {},
) {
  const sockets: FakeSocket[] = [];
  const callbacks = {
    onReady: vi.fn(),
    onResult: vi.fn(),
    onLifecycleError: vi.fn(),
    onDebug: vi.fn(),
  } satisfies DashScopeRealtimeMonitorCallbacks;
  const monitor = new DashScopeRealtimeMonitor(
    { ...DEFAULT_OPTIONS, ...optionOverrides },
    callbacks,
    {
      ...depOverrides,
      createWebSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
    },
  );
  return { callbacks, monitor, sockets };
}

// 【補足】start() を呼び、session.created → session.updated を返して接続完了させる。作られたソケットを返す。
async function startMonitor(
  monitor: DashScopeRealtimeMonitor,
  sockets: FakeSocket[],
): Promise<FakeSocket> {
  const opening = monitor.start();
  const socket = sockets.at(-1);
  if (!socket) throw new Error('Expected the monitor to create a socket.');
  socket.message({ type: 'session.created' });
  socket.message({ type: 'session.updated' });
  await opening;
  return socket;
}

// 【補足】1 回の評価をサーバー側から正常完了させる（応答は「やかんが沸騰している」= 発火）。
function completeEvaluation(socket: FakeSocket, responseId: string): void {
  socket.message({ type: 'input_audio_buffer.committed' });
  socket.message({
    type: 'response.created',
    response: { id: responseId },
  });
  socket.message({
    type: 'response.text.done',
    response_id: responseId,
    text: 'Reply: The kettle is boiling.',
  });
  socket.message({
    type: 'response.done',
    response: { id: responseId },
  });
}

// 【補足】デバッグ記録の request.json の形（テストで読むために必要な項目だけ定義）。
interface ArchivedRequest {
  recordingStatus: string;
  request: number;
  transportGeneration: number;
  previousRequest?: string;
  session: Array<Record<string, unknown>>;
  events: Array<Record<string, unknown>>;
}

// 【補足】デバッグ記録用に作った一時ディレクトリの後始末関数を溜めておき、afterEach でまとめて実行する。
const archiveCleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of archiveCleanups.splice(0)) await cleanup();
});

// 【補足】実ディスク上の MonitorDebugStore を付けたモニターを作るヘルパー（monitorDebug オプションで注入）。
async function createArchivedHarness(
  options: Partial<DashScopeRealtimeMonitorOptions> = {},
  deps: Omit<DashScopeRealtimeMonitorDeps, 'createWebSocket'> = {},
) {
  const temporary = await mkdtemp(join(tmpdir(), 'qwen-live-monitor-wiring-'));
  const archiveLog = vi.fn();
  const store = new MonitorDebugStore(archiveLog, join(temporary, 'archives'));
  const harness = createHarness({ ...options, monitorDebug: store }, deps);
  archiveCleanups.push(async () => {
    harness.monitor.close();
    await store.flush();
    await rm(temporary, { recursive: true, force: true });
  });
  expect(await store.initialize()).toBe(true);
  return { ...harness, store, archiveLog };
}

// 【補足】記録されたリクエスト（requests/000001 …）を順に読み、request.json と response.json の中身を返す。
// モニターディレクトリが 1 つだけであることも確認する。
async function archivedRequests(store: MonitorDebugStore) {
  await store.flush();
  const directories = await readdir(store.root);
  expect(directories).toHaveLength(1);
  const monitorDirectory = join(store.root, directories[0]!);
  const requestsDirectory = join(monitorDirectory, 'requests');
  const requests = (await readdir(requestsDirectory)).sort();
  return Promise.all(
    requests.map(async (name) => {
      const directory = join(requestsDirectory, name);
      const request = JSON.parse(
        await readFile(join(directory, 'request.json'), 'utf8'),
      ) as ArchivedRequest;
      const response = JSON.parse(
        await readFile(join(directory, 'response.json'), 'utf8'),
      ) as Record<string, unknown>;
      return { monitorDirectory, directory, request, response };
    }),
  );
}

// 【補足】記録内容が「実際にソケットへ送ったイベント列（wire）」と完全に一致するかを検証する:
// - 音声は input.wav 内の byteOffset と長さ、バイト内容が送信順に一致すること
// - 画像は保存ファイルの内容と SHA-256 が送った画像と一致すること
// - それ以外（commit / response.create 等）は送ったイベントそのものと一致すること
// - WAV の音声データ長が送った音声の合計と一致すること（余分も不足もない）
async function expectArchivedWire(
  archive: { directory: string; request: ArchivedRequest },
  wire: Array<Record<string, unknown>>,
) {
  const wav = await readFile(join(archive.directory, 'input.wav'));
  expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
  expect(wav.readUInt32LE(24)).toBe(16_000);
  expect(wav.readUInt32LE(40)).toBe(wav.length - 44);
  expect(archive.request.recordingStatus).toBe('saved');
  expect(archive.request.events.map((event) => event['type'])).toEqual(
    wire.map((event) => event['type']),
  );
  let audioOffset = 0;
  for (const [index, event] of archive.request.events.entries()) {
    const sent = wire[index]!;
    if (event['type'] === 'input_audio_buffer.append') {
      const expected = Buffer.from(String(sent['audio']), 'base64');
      expect(event['eventId']).toBe(sent['event_id']);
      expect(event['byteOffset']).toBe(audioOffset);
      expect(event['bytes']).toBe(expected.length);
      expect(
        wav.subarray(44 + audioOffset, 44 + audioOffset + expected.length),
      ).toEqual(expected);
      audioOffset += expected.length;
    } else if (event['type'] === 'input_image_buffer.append') {
      const expected = Buffer.from(String(sent['image']), 'base64');
      expect(event['eventId']).toBe(sent['event_id']);
      expect(
        await readFile(join(archive.directory, String(event['image']))),
      ).toEqual(expected);
      expect(event['sha256']).toBe(
        createHash('sha256').update(expected).digest('hex'),
      );
    } else {
      expect(event).toEqual(sent);
    }
  }
  expect(audioOffset).toBe(wav.length - 44);
}

describe('DashScopeRealtimeMonitor debug archives', () => {
  // 【補足】記録されるのは「実際に送れた入力」だけであることを検証する:
  // 1. jpeg(1) を送った後に resetPendingCapture()（input_audio_buffer.clear）→ clear 前の入力は記録対象外。
  // 2. 背圧状態で jpeg(2..4) と音声を投入。送信待ちキュー上限 2 のため古いものから捨てられ、jpeg(4) と音声だけが残る。
  //    この間は requestEvaluation() も false（何も送られない）。
  // 3. 背圧解除後の評価で送られたものが 1 件目のリクエスト、その後に送った jpeg(5) 等が 2 件目のリクエストになる（commit 単位で分離）。
  // 4. 各リクエストの応答（評価番号・接続世代・応答 ID・解釈結果）と保存完了ログも確認する。
  it('archives only successfully sent inputs after clear and backpressure, isolated by commit', async () => {
    const { monitor, sockets, store, archiveLog } = await createArchivedHarness(
      {},
      { maxQueuedInputs: 2 },
    );
    const socket = await startMonitor(monitor, sockets);
    monitor.feedImage(jpeg(1));
    monitor.resetPendingCapture();
    const clearIndex = socket.sent.length;
    socket.bufferedAmount = QWEN_REALTIME_LIMITS.maxBufferedSocketBytes + 1;
    monitor.feedImage(jpeg(2));
    monitor.feedImage(jpeg(3));
    monitor.feedImage(jpeg(4));
    monitor.feedAudio(Uint8Array.from([9, 0]));
    expect(monitor.requestEvaluation()).toBe(false);
    expect(socket.sent).toHaveLength(clearIndex);

    socket.bufferedAmount = 0;
    expect(monitor.requestEvaluation()).toBe(true);
    const firstWire = sentBodies(socket).slice(clearIndex);
    const nextInputIndex = socket.sent.length;
    monitor.feedImage(jpeg(5));
    monitor.feedAudio(Uint8Array.from([10, 0, 11, 0]));
    const nextWire = sentBodies(socket).slice(nextInputIndex);
    completeEvaluation(socket, 'first-response');
    firstWire.push(sentBodies(socket).at(-1)!);
    const secondCommitIndex = socket.sent.length;
    expect(monitor.requestEvaluation()).toBe(true);
    completeEvaluation(socket, 'second-response');
    nextWire.push(...sentBodies(socket).slice(secondCommitIndex));

    const archives = await archivedRequests(store);
    expect(archives).toHaveLength(2);
    await expectArchivedWire(archives[0]!, firstWire);
    await expectArchivedWire(archives[1]!, nextWire);
    expect(
      firstWire
        .filter((event) => event['type'] === 'input_image_buffer.append')
        .map((event) => event['image']),
    ).toEqual([jpeg(4)]);
    expect(
      nextWire
        .filter((event) => event['type'] === 'input_image_buffer.append')
        .map((event) => event['image']),
    ).toEqual([jpeg(5)]);
    expect(archives[0]!.request.session).toEqual(
      sentBodies(socket).slice(0, 2),
    );
    expect(archives[1]!.request.previousRequest).toBe('000001');
    expect(archives[0]!.response).toMatchObject({
      evaluation: 1,
      transportGeneration: 1,
      responseId: 'first-response',
      status: 'completed',
      text: 'Reply: The kettle is boiling.',
      result: { triggered: true, summary: 'The kettle is boiling.' },
    });
    expect(archives[1]!.response).toMatchObject({
      evaluation: 2,
      transportGeneration: 1,
      responseId: 'second-response',
    });
    for (const archive of archives) {
      expect(archiveLog).toHaveBeenCalledWith(
        'proactive.monitor_request_saved',
        expect.objectContaining({
          directory: archive.monitorDirectory,
          requestDirectory: archive.directory,
        }),
      );
    }
  });

  // 【補足】送信に失敗した画像は記録されないこと。送信失敗で接続が作り直され（transportGeneration=2）、
  // 同じモニターディレクトリ内で新しい接続の文脈（session）から記録し直し、前のリクエストへの参照（previousRequest）は付けないこと。
  // また、古い接続から遅れて届いた応答（Stale discarded response）は記録に混ざらない。
  it('does not archive failed sends and starts a fresh transport context inside the same monitor directory', async () => {
    const { monitor, sockets, store, callbacks } =
      await createArchivedHarness();
    const first = await startMonitor(monitor, sockets);
    monitor.feedImage(jpeg(1));
    expect(monitor.requestEvaluation()).toBe(true);
    completeEvaluation(first, 'first-response');
    const firstWire = sentBodies(first).slice(2);
    first.failingTypes.add('input_image_buffer.append');
    monitor.feedImage(jpeg(2));
    expect(monitor.requestEvaluation()).toBe(false);
    const second = sockets[1]!;
    second.message({ type: 'session.created' });
    second.message({ type: 'session.updated' });
    await vi.waitFor(() => {
      expect(callbacks.onReady).toHaveBeenCalledTimes(2);
      expect(monitor.requestEvaluation()).toBe(true);
    });
    completeEvaluation(second, 'second-response');
    first.message({
      type: 'response.text.done',
      response_id: 'first-response',
      text: 'Reply: Stale discarded response.',
    });
    const archives = await archivedRequests(store);
    expect(archives).toHaveLength(2);
    await expectArchivedWire(archives[0]!, firstWire);
    await expectArchivedWire(archives[1]!, sentBodies(second).slice(2));
    expect(archives[0]!.monitorDirectory).toBe(archives[1]!.monitorDirectory);
    expect(archives[1]!.request).toMatchObject({
      request: 2,
      transportGeneration: 2,
      session: sentBodies(second).slice(0, 2),
    });
    expect(archives[1]!.request).not.toHaveProperty('previousRequest');
    expect(archives[1]!.response).toMatchObject({
      evaluation: 2,
      transportGeneration: 2,
      responseId: 'second-response',
      text: 'Reply: The kettle is boiling.',
    });
  });

  // 【補足】commit の送信自体が失敗した場合: 評価はエラー結果として即座に返り、記録上はリクエストを作らない（でっち上げない）。
  // 作り直した接続での次の評価は evaluation=2（評価番号は失敗分も数えて連続）だが、記録上のリクエスト番号は 1 になる。
  it('keeps evaluation identity after a rejected commit without inventing a request', async () => {
    const { monitor, sockets, store, callbacks } =
      await createArchivedHarness();
    const first = await startMonitor(monitor, sockets);
    monitor.feedImage(jpeg(1));
    first.failingTypes.add('input_audio_buffer.commit');
    expect(monitor.requestEvaluation()).toBe(true);
    expect(callbacks.onResult).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.any(String) }),
      DEFAULT_OPTIONS.taskGeneration,
    );
    expect(await archivedRequests(store)).toEqual([]);
    expect(monitor.requestEvaluation()).toBe(false);
    const second = sockets[1]!;
    second.message({ type: 'session.created' });
    second.message({ type: 'session.updated' });
    await vi.waitFor(() => {
      expect(callbacks.onReady).toHaveBeenCalledTimes(2);
      expect(monitor.requestEvaluation()).toBe(true);
    });
    completeEvaluation(second, 'successful-response');
    const archives = await archivedRequests(store);
    expect(archives).toHaveLength(1);
    await expectArchivedWire(archives[0]!, sentBodies(second).slice(2));
    expect(archives[0]!.request).toMatchObject({
      request: 1,
      transportGeneration: 2,
    });
    expect(archives[0]!.response).toMatchObject({
      evaluation: 2,
      transportGeneration: 2,
      responseId: 'successful-response',
    });
  });

  // 【補足】response.create の送信が失敗した場合、記録の最後のイベントは commit のままで（response.create を送ったことにしない）、
  // 応答は status='failed'・code='monitor_response_request_failed' として残ること。
  it('records failed response requests without pretending response.create was sent', async () => {
    const { monitor, sockets, store, callbacks } =
      await createArchivedHarness();
    const socket = await startMonitor(monitor, sockets);
    monitor.feedImage(jpeg(1));
    expect(monitor.requestEvaluation()).toBe(true);
    socket.failingTypes.add('response.create');
    socket.message({ type: 'input_audio_buffer.committed' });
    expect(callbacks.onResult).toHaveBeenCalledOnce();
    const archives = await archivedRequests(store);
    expect(archives).toHaveLength(1);
    await expectArchivedWire(archives[0]!, sentBodies(socket).slice(2));
    expect(archives[0]!.request.events.at(-1)?.['type']).toBe(
      'input_audio_buffer.commit',
    );
    expect(archives[0]!.response).toMatchObject({
      evaluation: 1,
      status: 'failed',
      failure: { code: 'monitor_response_request_failed' },
    });
  });

  // 【補足】応答の途中で評価タイムアウト（20ms に短縮）または close() になった場合も、途中までのリクエストを記録すること。
  // タイムアウトなら failed（途中テキスト付き）、close なら closed・incomplete。
  // 記録のログ出力先が例外を投げても、それがモニターの外へ漏れないこと（デバッグ機能で本体を壊さない）。
  it.each(['timeout', 'close'] as const)(
    'archives an unfinished request on %s without observer errors escaping',
    async (ending) => {
      const { monitor, sockets, store, callbacks, archiveLog } =
        await createArchivedHarness({}, { evaluationTimeoutMs: 20 });
      archiveLog.mockImplementation(() => {
        throw new Error('debug observer failed');
      });
      const socket = await startMonitor(monitor, sockets);
      monitor.feedImage(jpeg(1));
      expect(monitor.requestEvaluation()).toBe(true);
      socket.message({ type: 'input_audio_buffer.committed' });
      socket.message({
        type: 'response.text.delta',
        response_id: 'unfinished-response',
        delta: 'Reply: Incomplete',
      });
      if (ending === 'timeout') {
        await vi.waitFor(() =>
          expect(callbacks.onResult).toHaveBeenCalledOnce(),
        );
      } else {
        expect(() => monitor.close()).not.toThrow();
        expect(callbacks.onResult).not.toHaveBeenCalled();
      }
      const [archive] = await archivedRequests(store);
      expect(archive).toBeDefined();
      await expectArchivedWire(archive!, sentBodies(socket).slice(2));
      expect(archive!.response).toMatchObject(
        ending === 'timeout'
          ? {
              status: 'failed',
              text: 'Reply: Incomplete',
              responseId: 'unfinished-response',
              failure: { code: 'monitor_evaluation_timeout' },
            }
          : { status: 'closed', incomplete: true },
      );
    },
  );

  // 【補足】デバッグストアを渡していない通常モードでは、記録係（recorder）が一切作られないこと（spyOn で create 呼び出しを監視）。
  it('never creates a recorder when the monitor has no debug store', async () => {
    const create = vi.spyOn(MonitorDebugStore.prototype, 'create');
    const { monitor, sockets } = createHarness();
    try {
      const socket = await startMonitor(monitor, sockets);
      monitor.feedImage(jpeg(1));
      expect(monitor.requestEvaluation()).toBe(true);
      completeEvaluation(socket, 'normal-mode');
      expect(create).not.toHaveBeenCalled();
    } finally {
      monitor.close();
      create.mockRestore();
    }
  });

  // 【補足】接続用 API キーがデバッグ記録の指示文や応答テキストに含まれていても、[redacted] に伏せ字化されること。
  it('supplies connection-key redaction to archived task and response text', async () => {
    const { monitor, sockets, store } = await createArchivedHarness({
      apiKey: API_KEY_SENTINEL,
      instruction: `Watch the test marker ${API_KEY_SENTINEL}.`,
    });
    const socket = await startMonitor(monitor, sockets);
    expect(monitor.requestEvaluation()).toBe(true);
    socket.message({ type: 'input_audio_buffer.committed' });
    socket.message({
      type: 'response.text.done',
      response_id: 'redacted-response',
      text: `Reply: ${API_KEY_SENTINEL}`,
    });
    socket.message({
      type: 'response.done',
      response: { id: 'redacted-response' },
    });
    const [archive] = await archivedRequests(store);
    expect(JSON.stringify(archive)).not.toContain(API_KEY_SENTINEL);
    expect(JSON.stringify(archive!.request)).toContain('[redacted]');
    expect(archive!.response['text']).toBe('Reply: [redacted]');
  });

  // 【補足】音声だけのモニターでは、デバッグストアがあってもメディア記録を作らないこと（映像の検証用の記録のため）。
  it('does not create media archives for an audio-only monitor even with a debug store', async () => {
    const { monitor, sockets, store, archiveLog } = await createArchivedHarness(
      { modalities: ['audio'] },
    );
    const socket = await startMonitor(monitor, sockets);
    monitor.feedAudio(Uint8Array.from([1, 0, 2, 0]));
    expect(monitor.requestEvaluation()).toBe(true);
    completeEvaluation(socket, 'audio-only');
    await store.flush();
    expect(await readdir(store.root)).toEqual([]);
    expect(archiveLog).not.toHaveBeenCalledWith(
      'proactive.monitor_debug_started',
      expect.anything(),
    );
  });
});

describe('DashScopeRealtimeMonitor', () => {
  // 【補足】診断ログ（onDebug）の対応付けが「実際に送ったもの」に基づくことを検証する:
  // - 背圧中は画像送信・commit のログは出ない。
  // - 背圧解除後、キューに残った jpeg(3) だけが送られ（上限 2 で古いものは捨てられる）、commit ログには
  //   画像 1 枚・音声 6,402 バイト（入力 2 バイト + 画像前の無音 3,200 + commit 前の無音 3,200）・約 200ms が記録される。
  // - 次の評価は新しい入力がないので、画像 0 枚・無音 3,200 バイト（100ms）で lastFrameHash も無し。
  // - ログに画像の中身（Base64）そのものは含めない。
  it('correlates only sent frames and audio with each commit, not queued or dropped inputs', async () => {
    const { callbacks, monitor, sockets } = createHarness(
      {},
      { maxQueuedInputs: 2 },
    );
    const socket = await startMonitor(monitor, sockets);
    socket.bufferedAmount = QWEN_REALTIME_LIMITS.maxBufferedSocketBytes + 1;
    monitor.feedImage(jpeg(1));
    monitor.feedImage(jpeg(2));
    monitor.feedImage(jpeg(3));
    monitor.feedAudio(Uint8Array.from([9, 0]));
    expect(monitor.requestEvaluation()).toBe(false);
    expect(callbacks.onDebug).not.toHaveBeenCalledWith(
      'proactive.monitor_image_sent',
      expect.anything(),
    );
    expect(callbacks.onDebug).not.toHaveBeenCalledWith(
      'proactive.monitor_commit',
      expect.anything(),
    );

    socket.bufferedAmount = 0;
    expect(monitor.requestEvaluation()).toBe(true);
    expect(callbacks.onDebug).toHaveBeenCalledWith(
      'proactive.monitor_image_sent',
      expect.objectContaining({
        sequence: 3,
        bytes: 5,
        frameHash: frameHash(jpeg(3)),
      }),
    );
    expect(callbacks.onDebug).toHaveBeenCalledWith(
      'proactive.monitor_commit',
      expect.objectContaining({
        evaluation: 1,
        imageFrames: 1,
        audioBytes: 6_402,
        audioMs: 200.0625,
        lastFrameHash: frameHash(jpeg(3)),
      }),
    );
    completeEvaluation(socket, 'first');
    expect(monitor.requestEvaluation()).toBe(true);
    const commits = callbacks.onDebug.mock.calls
      .filter(([event]) => event === 'proactive.monitor_commit')
      .map(([, details]) => details);
    expect(commits.at(-1)).toMatchObject({
      evaluation: 2,
      imageFrames: 0,
      audioBytes: 3_200,
      audioMs: 100,
    });
    expect(commits.at(-1)).not.toHaveProperty('lastFrameHash');
    expect(JSON.stringify(callbacks.onDebug.mock.calls)).not.toContain(jpeg(3));
    monitor.close();
  });

  // 【補足】入力の診断カウンターが、clear（resetPendingCapture）後と送信失敗後にリセットされること。
  // 送信失敗で作り直した新しい接続では、文脈ウィンドウ内の画像（jpeg(2) と jpeg(3)）が再送（replay）され、
  // それが新しい接続（transportGeneration=2）の評価に数えられる（imageFrames=2）。
  it('resets input diagnostics after clear and failure, and counts replay only on its new transport', async () => {
    const { callbacks, monitor, sockets } = createHarness();
    const first = await startMonitor(monitor, sockets);
    monitor.feedImage(jpeg(1));
    monitor.resetPendingCapture();
    monitor.feedImage(jpeg(2));
    expect(monitor.requestEvaluation()).toBe(true);
    expect(callbacks.onDebug).toHaveBeenCalledWith(
      'proactive.monitor_commit',
      expect.objectContaining({
        transportGeneration: 1,
        imageFrames: 1,
        audioBytes: 6_400,
        lastFrameHash: frameHash(jpeg(2)),
      }),
    );
    completeEvaluation(first, 'first');
    callbacks.onDebug.mockClear();
    first.failingTypes.add('input_image_buffer.append');
    expect(monitor.feedImage(jpeg(3))).toBe(true);
    expect(callbacks.onDebug).not.toHaveBeenCalledWith(
      'proactive.monitor_image_sent',
      expect.anything(),
    );
    expect(monitor.requestEvaluation()).toBe(false);
    const second = sockets[1]!;
    second.message({ type: 'session.created' });
    second.message({ type: 'session.updated' });
    await vi.waitFor(() => {
      expect(callbacks.onReady).toHaveBeenCalledTimes(2);
      expect(monitor.requestEvaluation()).toBe(true);
    });
    expect(callbacks.onDebug).toHaveBeenCalledWith(
      'proactive.monitor_commit',
      expect.objectContaining({
        transportGeneration: 2,
        evaluation: 2,
        imageFrames: 2,
        audioBytes: 6_400,
        lastFrameHash: frameHash(jpeg(3)),
      }),
    );
    monitor.close();
  });

  // 【補足】モデル応答の種類（wait / reply / function_call / invalid）だけをログに残し、応答本文そのもの、
  // API キー、モデル名（ここではキーと同じ目印を入れている）は診断ログに出さないこと。
  // 応答本文には映像の内容など機微な情報が含まれうるため。
  it.each([
    ['wait', 'wait'],
    [`Reply: ${PROVIDER_SECRET_SENTINEL}`, 'reply'],
    [`Func_call: ${PROVIDER_SECRET_SENTINEL}`, 'function_call'],
    [PROVIDER_SECRET_SENTINEL, 'invalid'],
  ])('logs the action class, not provider text: %s', async (text, action) => {
    const { callbacks, monitor, sockets } = createHarness({
      apiKey: API_KEY_SENTINEL,
      model: API_KEY_SENTINEL,
    });
    const socket = await startMonitor(monitor, sockets);
    monitor.requestEvaluation();
    socket.message({ type: 'input_audio_buffer.committed' });
    socket.message({
      type: 'response.text.done',
      response_id: 'response-1',
      text,
    });
    socket.message({
      type: 'response.done',
      response: { id: 'response-1', status: 'completed' },
    });
    expect(callbacks.onDebug).toHaveBeenCalledWith(
      'proactive.monitor_action',
      expect.objectContaining({
        evaluation: 1,
        action,
        responseChars: text.length,
      }),
    );
    const logs = JSON.stringify(callbacks.onDebug.mock.calls);
    expect(logs).not.toContain(PROVIDER_SECRET_SENTINEL);
    expect(logs).not.toContain(API_KEY_SENTINEL);
    monitor.close();
  });

  // 【補足】診断ログの受け手（onDebug）が例外を投げても、メディア送信や評価結果の通知が止まらないこと。
  it('does not let a failing diagnostic observer interrupt media or results', async () => {
    const { callbacks, monitor, sockets } = createHarness();
    callbacks.onDebug.mockImplementation(() => {
      throw new Error('diagnostic observer failed');
    });
    const socket = await startMonitor(monitor, sockets);
    expect(monitor.feedImage(jpeg(1))).toBe(true);
    expect(monitor.requestEvaluation()).toBe(true);
    completeEvaluation(socket, 'first');
    expect(callbacks.onResult).toHaveBeenCalledWith(
      expect.objectContaining({ triggered: true }),
      DEFAULT_OPTIONS.taskGeneration,
    );
    monitor.close();
  });

  // 【補足】途中まで 'Reply: …' が届いていても、終端の response.done が failed/cancelled/incomplete なら発火させず
  // エラー結果を 1 回だけ返すこと（同じ終端が重複して届いても 2 回目は無視）。エラー本文（プロバイダーの非公開テキスト）は漏らさない。
  // その後は新しい接続に作り直して回復し、古い接続からの遅延イベントや無関係な応答 ID（stale-response）の終端は無視して、
  // 新しい接続で正常に完了した応答だけが発火する。不完全な応答で誤って通知するのを防ぐための仕様。
  it.each(['failed', 'cancelled', 'incomplete'])(
    'rejects a matching %s terminal instead of triggering from its partial reply and recovers on a new transport',
    async (status) => {
      const { callbacks, monitor, sockets } = createHarness();
      const first = await startMonitor(monitor, sockets);
      monitor.feedAudio(Uint8Array.from([1, 0]));
      expect(monitor.requestEvaluation()).toBe(true);
      first.message({ type: 'input_audio_buffer.committed' });
      first.message({
        type: 'response.created',
        response: { id: 'failed-response' },
      });
      first.message({
        type: 'response.text.delta',
        response_id: 'failed-response',
        delta: 'Reply: The kettle is boiling.',
      });
      const terminal = {
        type: 'response.done',
        response: {
          id: 'failed-response',
          status,
          status_details: {
            error: {
              code: 'server_error',
              type: 'server_error',
              message: PROVIDER_SECRET_SENTINEL,
            },
          },
        },
      };
      first.message(terminal);
      first.message(terminal);
      expect(callbacks.onResult).toHaveBeenCalledOnce();
      expect(callbacks.onResult).toHaveBeenLastCalledWith(
        {
          triggered: false,
          summary: '',
          currentState: '',
          error: expect.any(String),
        },
        DEFAULT_OPTIONS.taskGeneration,
      );
      expect(JSON.stringify(callbacks.onResult.mock.calls)).not.toContain(
        PROVIDER_SECRET_SENTINEL,
      );
      expect(JSON.stringify(callbacks.onDebug.mock.calls)).not.toContain(
        PROVIDER_SECRET_SENTINEL,
      );
      expect(monitor.requestEvaluation()).toBe(false);
      const second = sockets[1]!;
      second.message({ type: 'session.created' });
      second.message({ type: 'session.updated' });
      await vi.waitFor(() =>
        expect(callbacks.onReady).toHaveBeenCalledTimes(2),
      );
      await vi.waitFor(() => expect(monitor.requestEvaluation()).toBe(true));
      first.message(terminal);
      second.message({ type: 'input_audio_buffer.committed' });
      second.message({
        type: 'response.created',
        response: { id: 'recovered-response' },
      });
      second.message({
        ...terminal,
        response: { ...terminal.response, id: 'stale-response' },
      });
      expect(callbacks.onResult).toHaveBeenCalledOnce();
      second.message({
        type: 'response.text.done',
        response_id: 'recovered-response',
        text: 'Reply: A new confirmed observation.',
      });
      second.message({
        type: 'response.done',
        response: { id: 'recovered-response', status: 'completed' },
      });
      expect(callbacks.onResult).toHaveBeenCalledTimes(2);
      expect(callbacks.onResult).toHaveBeenLastCalledWith(
        {
          triggered: true,
          summary: 'A new confirmed observation.',
          currentState: '',
        },
        DEFAULT_OPTIONS.taskGeneration,
      );
      monitor.close();
    },
  );

  // 【補足】終端 status が省略されている、または 'completed' の場合は正常完了として発火を受け付けること（互換性）。
  it.each([undefined, 'completed'])(
    'accepts a completed action with the compatible terminal status %s',
    async (status) => {
      const { callbacks, monitor, sockets } = createHarness();
      const socket = await startMonitor(monitor, sockets);
      expect(monitor.requestEvaluation()).toBe(true);
      socket.message({ type: 'input_audio_buffer.committed' });
      socket.message({
        type: 'response.created',
        response: { id: 'ok-response' },
      });
      socket.message({
        type: 'response.text.done',
        response_id: 'ok-response',
        text: 'Reply: The kettle is boiling.',
      });
      socket.message({
        type: 'response.done',
        response: { id: 'ok-response', ...(status ? { status } : {}) },
      });
      expect(callbacks.onResult).toHaveBeenLastCalledWith(
        {
          triggered: true,
          summary: 'The kettle is boiling.',
          currentState: '',
        },
        DEFAULT_OPTIONS.taskGeneration,
      );
      monitor.close();
    },
  );

  // 【補足】監視用セッションはテキスト出力のみ（modalities=['text']）で、音声の声（voice）を設定しないこと。監視モデルは喋らない。
  it('configures a text-only session without a voice', async () => {
    const { monitor, sockets } = createHarness();
    const socket = await startMonitor(monitor, sockets);
    const update = sentBodies(socket).find(
      (body) => body['type'] === 'session.update',
    );

    expect(update).toBeDefined();
    expect(update?.['session']).toMatchObject({ modalities: ['text'] });
    expect(update?.['session']).not.toHaveProperty('voice');
    monitor.close();
  });

  // 【補足】同じ評価中に別 ID の response.created が二重に届いても、最初の応答だけを採用し、エラーにもしないこと。
  it('ignores a second response.created with a different response id', async () => {
    const { callbacks, monitor, sockets } = createHarness();
    const socket = await startMonitor(monitor, sockets);
    expect(monitor.requestEvaluation()).toBe(true);

    socket.message({ type: 'input_audio_buffer.committed' });
    socket.message({
      type: 'response.created',
      response: { id: 'response-1' },
    });
    socket.message({
      type: 'response.created',
      response: { id: 'response-2' },
    });
    socket.message({
      type: 'response.text.done',
      response_id: 'response-1',
      text: 'Reply: The kettle is boiling.',
    });
    socket.message({
      type: 'response.done',
      response: { id: 'response-1' },
    });

    expect(callbacks.onResult).toHaveBeenCalledTimes(1);
    expect(callbacks.onResult).toHaveBeenCalledWith(
      expect.objectContaining({
        triggered: true,
        summary: 'The kettle is boiling.',
      }),
      DEFAULT_OPTIONS.taskGeneration,
    );
    expect(callbacks.onLifecycleError).not.toHaveBeenCalled();
    monitor.close();
  });

  // 【補足】背圧中に投入したメディアは、背圧解除後の評価で「新たに足す無音と commit」より前に送られること（順序保証）。
  // 送信順: 投入した音声 → 画像 → 新しい無音 → commit。順序が崩れると、評価に入るべきメディアが次の評価にずれる。
  it('keeps backpressured media ahead of fresh silence and commit', async () => {
    const { monitor, sockets } = createHarness();
    const socket = await startMonitor(monitor, sockets);
    socket.sent.length = 0;
    socket.bufferedAmount = QWEN_REALTIME_LIMITS.maxBufferedSocketBytes + 1;

    const audio = Uint8Array.from([1, 0, 2, 0]);
    const image = jpeg(1);
    expect(monitor.feedAudio(audio)).toBe(true);
    expect(monitor.feedImage(image)).toBe(true);
    expect(socket.sent).toHaveLength(0);
    expect(monitor.requestEvaluation()).toBe(false);
    expect(socket.sent).toHaveLength(0);

    socket.bufferedAmount = 0;
    expect(monitor.requestEvaluation()).toBe(true);
    expect(sentTypes(socket)).toEqual([
      'input_audio_buffer.append',
      'input_image_buffer.append',
      'input_audio_buffer.append',
      'input_audio_buffer.commit',
    ]);
    const bodies = sentBodies(socket);
    expect(bodies[0]?.['audio']).toBe(Buffer.from(audio).toString('base64'));
    expect(bodies[1]?.['image']).toBe(image);
    expect(bodies[2]?.['audio']).not.toBe(bodies[0]?.['audio']);
    monitor.close();
  });

  // 【補足】直近入力の保持上限（再送用）と、送信待ちキュー上限（maxQueuedInputs）は別物であること。
  // 背圧がなければキュー上限 2 でも 3 件すべて送られ、「捨てた」ログは出ない。
  it('keeps the recent-input cap independent from the writable queue', async () => {
    const { callbacks, monitor, sockets } = createHarness(
      {},
      { maxQueuedInputs: 2 },
    );
    const socket = await startMonitor(monitor, sockets);
    socket.sent.length = 0;

    expect(monitor.feedAudio(Uint8Array.from([1, 0]))).toBe(true);
    expect(monitor.feedAudio(Uint8Array.from([2, 0]))).toBe(true);
    expect(monitor.feedImage(jpeg(3))).toBe(true);

    expect(sentTypes(socket)).toEqual([
      'input_audio_buffer.append',
      'input_audio_buffer.append',
      'input_image_buffer.append',
    ]);
    expect(callbacks.onDebug).not.toHaveBeenCalledWith(
      'proactive.monitor_input_dropped',
      expect.anything(),
    );
    monitor.close();
  });

  // 【補足】背圧中に上限を超えて投入すると、最も古い入力を捨てて reason='writer_queue_full' をログに残し、
  // 背圧解除後は残った jpeg(2), jpeg(3) だけが送られること。メモリの際限ない増加を防ぐための意図的な破棄。
  it('bounds the media queue and reports an intentional drop', async () => {
    const { callbacks, monitor, sockets } = createHarness(
      {},
      {
        maxQueuedInputs: 2,
      },
    );
    const socket = await startMonitor(monitor, sockets);
    socket.sent.length = 0;
    socket.bufferedAmount = QWEN_REALTIME_LIMITS.maxBufferedSocketBytes + 1;

    expect(monitor.feedImage(jpeg(1))).toBe(true);
    expect(monitor.feedImage(jpeg(2))).toBe(true);
    expect(monitor.feedImage(jpeg(3))).toBe(true);
    expect(callbacks.onDebug).toHaveBeenCalledWith(
      'proactive.monitor_input_dropped',
      expect.objectContaining({
        modality: 'vision',
        reason: 'writer_queue_full',
      }),
    );

    socket.bufferedAmount = 0;
    expect(monitor.requestEvaluation()).toBe(true);
    const forwardedImages = sentBodies(socket)
      .filter((body) => body['type'] === 'input_image_buffer.append')
      .map((body) => body['image']);
    expect(forwardedImages).toEqual([jpeg(2), jpeg(3)]);
    monitor.close();
  });

  // 【補足】評価中にプロバイダーからエラー（429 レート制限）が届いた場合、評価結果は固定の汎用メッセージで返し、
  // 診断ログにはコード・ステータス・種別・param などのメタデータ（一時的エラー kind='transient' と分類）だけを残すこと。
  // エラー本文に含まれる API キーや非公開テキストはどこにも出さない。評価中のエラーはライフサイクルエラーにはしない。
  it('redacts provider secrets from evaluation errors and debug metadata', async () => {
    const { callbacks, monitor, sockets } = createHarness({
      apiKey: API_KEY_SENTINEL,
    });
    const socket = await startMonitor(monitor, sockets);
    expect(monitor.requestEvaluation()).toBe(true);

    socket.message({
      type: 'error',
      error: {
        code: 'rate_limit_exceeded',
        status: 429,
        type: 'rate_limit_error',
        param: 'input_audio_buffer',
        message: `${API_KEY_SENTINEL} ${PROVIDER_SECRET_SENTINEL}`,
      },
    });
    socket.emit('close');

    expect(callbacks.onResult).toHaveBeenCalledTimes(1);
    expect(callbacks.onResult).toHaveBeenCalledWith(
      expect.objectContaining({
        triggered: false,
        error: 'DashScope monitor provider request failed.',
      }),
      DEFAULT_OPTIONS.taskGeneration,
    );
    expect(callbacks.onDebug).toHaveBeenCalledWith(
      'proactive.monitor_result',
      expect.objectContaining({
        error: true,
        kind: 'transient',
        code: 'rate_limit_exceeded',
        status: 429,
        providerType: 'rate_limit_error',
        param: 'input_audio_buffer',
      }),
    );
    expect(JSON.stringify(callbacks.onDebug.mock.calls)).not.toContain(
      API_KEY_SENTINEL,
    );
    expect(JSON.stringify(callbacks.onDebug.mock.calls)).not.toContain(
      PROVIDER_SECRET_SENTINEL,
    );
    expect(JSON.stringify(callbacks.onResult.mock.calls)).not.toContain(
      API_KEY_SENTINEL,
    );
    expect(JSON.stringify(callbacks.onResult.mock.calls)).not.toContain(
      PROVIDER_SECRET_SENTINEL,
    );
    expect(callbacks.onLifecycleError).not.toHaveBeenCalled();
    monitor.close();
  });

  // 【補足】評価していないときに届いたプロバイダーエラーはライフサイクルエラー（接続自体の問題）として通知され、
  // メッセージは汎用文、メタデータは保持（文字列の '429' も数値 429 に正規化）、秘密情報は含まないこと。
  it('redacts provider secrets from lifecycle errors while retaining metadata', async () => {
    const { callbacks, monitor, sockets } = createHarness({
      apiKey: API_KEY_SENTINEL,
    });
    const socket = await startMonitor(monitor, sockets);

    socket.message({
      type: 'error',
      error: {
        code: 'rate_limit_exceeded',
        status: '429',
        type: 'rate_limit_error',
        param: 'input_audio_buffer',
        message: `${PROVIDER_SECRET_SENTINEL} ${API_KEY_SENTINEL}`,
      },
    });
    socket.emit('close');

    expect(callbacks.onLifecycleError).toHaveBeenCalledTimes(1);
    expect(callbacks.onLifecycleError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'DashScope monitor provider request failed.',
        code: 'rate_limit_exceeded',
        kind: 'transient',
        status: 429,
        providerType: 'rate_limit_error',
        param: 'input_audio_buffer',
      }),
      DEFAULT_OPTIONS.taskGeneration,
    );
    const lifecycleError = callbacks.onLifecycleError.mock.calls[0]?.[0];
    expect(lifecycleError?.message).not.toContain(API_KEY_SENTINEL);
    expect(lifecycleError?.message).not.toContain(PROVIDER_SECRET_SENTINEL);
    expect(JSON.stringify(lifecycleError)).not.toContain(API_KEY_SENTINEL);
    expect(JSON.stringify(lifecycleError)).not.toContain(
      PROVIDER_SECRET_SENTINEL,
    );
    expect(callbacks.onResult).not.toHaveBeenCalled();
    monitor.close();
  });

  // 【補足】WebSocket 自体のエラー（Error オブジェクトの本文）も、汎用メッセージ 'Monitor WebSocket failed.' に置き換えて通知すること。
  it('does not expose raw WebSocket error text through lifecycle callbacks', async () => {
    const { callbacks, monitor, sockets } = createHarness({
      apiKey: API_KEY_SENTINEL,
    });
    const socket = await startMonitor(monitor, sockets);

    socket.emit(
      'error',
      new Error(`${API_KEY_SENTINEL} ${PROVIDER_SECRET_SENTINEL}`),
    );

    expect(callbacks.onLifecycleError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Monitor WebSocket failed.',
        code: 'monitor_socket_error',
        kind: 'transient',
      }),
      DEFAULT_OPTIONS.taskGeneration,
    );
    const lifecycleError = callbacks.onLifecycleError.mock.calls[0]?.[0];
    expect(lifecycleError?.message).not.toContain(API_KEY_SENTINEL);
    expect(lifecycleError?.message).not.toContain(PROVIDER_SECRET_SENTINEL);
    monitor.close();
  });

  // 【補足】接続中（session.updated 前）に close() したら、接続タイムアウトを待たずに start() の Promise を即座に reject すること。
  it('rejects a pending connection immediately when closed', async () => {
    const { monitor } = createHarness({}, { connectTimeoutMs: 60_000 });
    const opening = monitor.start();

    monitor.close();

    await expect(opening).rejects.toThrow('closed while connecting');
  });

  // 【補足】resetPendingCapture() は input_audio_buffer.clear を送って未確定の入力だけを捨て、接続とモデル側の会話（文脈）は維持すること
  // （ソケットを閉じない・作り直さない）。その後の評価は通常どおり append → 無音 append → commit。
  it('clears pending capture while preserving the resident conversation', async () => {
    const { callbacks, monitor, sockets } = createHarness();
    const socket = await startMonitor(monitor, sockets);
    expect(monitor.feedAudio(Uint8Array.from([7, 0]))).toBe(true);
    expect(monitor.requestEvaluation()).toBe(true);
    completeEvaluation(socket, 'response-before-reset');
    expect(callbacks.onResult).toHaveBeenCalledOnce();

    monitor.resetPendingCapture();
    expect(sentTypes(socket).at(-1)).toBe('input_audio_buffer.clear');

    socket.sent.length = 0;
    expect(monitor.feedAudio(Uint8Array.from([8, 0]))).toBe(true);
    expect(monitor.requestEvaluation()).toBe(true);

    expect(sockets).toHaveLength(1);
    expect(socket.closeCalls).toBe(0);
    expect(sentTypes(socket)).toEqual([
      'input_audio_buffer.append',
      'input_audio_buffer.append',
      'input_audio_buffer.commit',
    ]);
    monitor.close();
  });

  // 【補足】clear の送信に失敗した場合は、再送用に保持していた入力もクリアした上で接続を作り直すこと。
  // 新しい接続では session.update と会話初期化（conversation.item.create ＋ 初期化時の無音 append）だけが送られ、
  // clear で捨てた音声 [9, 0] は再送されない。
  // 古い接続から遅れて届いたエラー/close でライフサイクルエラーが重複しない（1 回のみ）ことも確認する。
  it('clears replay state and recycles after a clear send failure', async () => {
    const { callbacks, monitor, sockets } = createHarness();
    const first = await startMonitor(monitor, sockets);
    first.sent.length = 0;
    expect(monitor.feedAudio(Uint8Array.from([9, 0]))).toBe(true);
    first.failingTypes.add('input_audio_buffer.clear');

    monitor.resetPendingCapture();
    first.emit('error', new Error('late first-generation error'));
    first.emit('close');
    expect(callbacks.onLifecycleError).toHaveBeenCalledTimes(1);

    expect(monitor.requestEvaluation()).toBe(false);
    const second = sockets[1];
    if (!second) throw new Error('Expected the monitor to recycle its socket.');
    second.message({ type: 'session.created' });
    second.message({ type: 'session.updated' });
    await vi.waitFor(() => {
      expect(callbacks.onReady).toHaveBeenCalledTimes(2);
    });

    expect(sentTypes(second)).toEqual([
      'session.update',
      'conversation.item.create',
      'input_audio_buffer.append',
    ]);
    expect(callbacks.onLifecycleError).toHaveBeenCalledTimes(1);
    monitor.close();
  });

  // 【補足】2 回評価ごとに作り直す設定で 3 ラウンド繰り返し、作り直し後の接続でも毎回きっちり 2 回評価できる
  // （評価回数の予算 budget が作り直しで目減りしない）ことを確認する。
  it('preserves the evaluation budget after every successful recycle', async () => {
    const { monitor, sockets } = createHarness({ sessionRecycleEvals: 2 });
    let socket = await startMonitor(monitor, sockets);
    try {
      for (let round = 0; round < 3; round += 1) {
        if (round > 0) {
          expect(monitor.requestEvaluation()).toBe(false);
          expect(sockets).toHaveLength(round + 1);
          socket = sockets[round]!;
          socket.message({ type: 'session.created' });
          socket.message({ type: 'session.updated' });
          await vi.waitFor(() =>
            expect(monitor.requestEvaluation()).toBe(true),
          );
        } else {
          expect(monitor.requestEvaluation()).toBe(true);
        }
        completeEvaluation(socket, `${round}-first`);
        expect(monitor.requestEvaluation()).toBe(true);
        completeEvaluation(socket, `${round}-second`);
        expect(sockets).toHaveLength(round + 1);
      }
    } finally {
      monitor.close();
    }
  });

  // 【補足】評価回数の上限で作り直した後、古い接続から遅れて届く error/close/session.updated を無視（fence）し、
  // ライフサイクルエラーや余計な onReady・結果を発生させないこと。新しい接続では直近の音声が再送される
  // （音声 append の 1 件目は会話初期化時に足す無音、2 件目が再送された元の音声）。
  it('recycles at the evaluation limit and fences late old-socket events', async () => {
    const { callbacks, monitor, sockets } = createHarness({
      sessionRecycleEvals: 1,
    });
    const first = await startMonitor(monitor, sockets);
    const audio = Uint8Array.from([7, 0, 8, 0]);
    expect(monitor.feedAudio(audio)).toBe(true);
    expect(monitor.requestEvaluation()).toBe(true);
    completeEvaluation(first, 'response-1');
    expect(callbacks.onResult).toHaveBeenCalledTimes(1);

    expect(monitor.requestEvaluation()).toBe(false);
    const second = sockets[1];
    if (!second) throw new Error('Expected the monitor to recycle its socket.');
    first.message({
      type: 'error',
      error: { message: 'late provider failure' },
    });
    first.emit('error', new Error('late socket failure'));
    first.emit('close');
    first.message({ type: 'session.updated' });

    second.message({ type: 'session.created' });
    second.message({ type: 'session.updated' });
    await vi.waitFor(() => {
      expect(callbacks.onReady).toHaveBeenCalledTimes(2);
    });

    expect(callbacks.onLifecycleError).not.toHaveBeenCalled();
    expect(callbacks.onResult).toHaveBeenCalledTimes(1);
    const replay = sentBodies(second).filter(
      (body) => body['type'] === 'input_audio_buffer.append',
    );
    expect(replay).toHaveLength(2);
    expect(replay[1]?.['audio']).toBe(Buffer.from(audio).toString('base64'));
    monitor.close();
  });

  // 【補足】接続作り直し後の再送は、音声と映像で独立した文脈ウィンドウに従うこと。
  // 20 秒前の古い入力は、ウィンドウが 60 秒のモダリティでは再送され、10 秒のモダリティでは再送されない。
  // `$retained` は it.each にオブジェクトを渡したときに、そのプロパティ値をテスト名へ埋め込む書式。
  it.each([
    { audio: 60, vision: 10, retained: 'audio' },
    { audio: 10, vision: 60, retained: 'vision' },
  ])(
    'replays the independent media windows after reconnect: $retained retained',
    async ({ audio, vision, retained }) => {
      // 【補足】now を変数で持ち、依存注入した時刻関数から返すことで、時間経過を自由に模擬する。
      let now = 100_000;
      const { monitor, sockets, callbacks } = createHarness(
        {
          contextWindowSec: { audio, vision },
          sessionRecycleEvals: 1,
        },
        { now: () => now },
      );
      const first = await startMonitor(monitor, sockets);
      const oldAudio = Uint8Array.from([7, 0, 8, 0]);
      const freshAudio = Uint8Array.from([9, 0, 10, 0]);
      monitor.feedAudio(oldAudio);
      monitor.feedImage(jpeg(1));
      now += 20_000;
      monitor.feedAudio(freshAudio);
      monitor.feedImage(jpeg(2));
      expect(monitor.requestEvaluation()).toBe(true);
      completeEvaluation(first, 'response-1');
      expect(monitor.requestEvaluation()).toBe(false);

      const second = sockets[1]!;
      second.message({ type: 'session.created' });
      second.message({ type: 'session.updated' });
      await vi.waitFor(() => {
        expect(callbacks.onReady).toHaveBeenCalledTimes(2);
      });
      const images = sentBodies(second)
        .filter((body) => body['type'] === 'input_image_buffer.append')
        .map((body) => body['image']);
      const audioPayloads = sentBodies(second)
        .filter((body) => body['type'] === 'input_audio_buffer.append')
        .map((body) => body['audio']);
      expect(images).toEqual(
        retained === 'vision' ? [jpeg(1), jpeg(2)] : [jpeg(2)],
      );
      expect(audioPayloads).toContain(
        Buffer.from(freshAudio).toString('base64'),
      );
      expect(
        audioPayloads.includes(Buffer.from(oldAudio).toString('base64')),
      ).toBe(retained === 'audio');
      monitor.close();
    },
  );

  // 【補足】背圧で送信待ちキューに滞留した入力も、モダリティごとのウィンドウで期限切れになること。
  // 背圧解除時、ウィンドウ外になった古い入力は送らずに捨て、新しい入力と commit だけを送る。
  it.each([
    { audio: 60, vision: 10, retained: 'audio' },
    { audio: 10, vision: 60, retained: 'vision' },
  ])(
    'expires a backpressured writer queue by modality: $retained retained',
    async ({ audio, vision, retained }) => {
      let now = 100_000;
      const { monitor, sockets } = createHarness(
        {
          contextWindowSec: { audio, vision },
        },
        { now: () => now },
      );
      const socket = await startMonitor(monitor, sockets);
      socket.bufferedAmount = QWEN_REALTIME_LIMITS.maxBufferedSocketBytes + 1;
      const oldAudio = Uint8Array.from([7, 0, 8, 0]);
      const freshAudio = Uint8Array.from([9, 0, 10, 0]);
      monitor.feedAudio(oldAudio);
      monitor.feedImage(jpeg(1));
      now += 20_000;
      monitor.feedAudio(freshAudio);
      monitor.feedImage(jpeg(2));
      socket.bufferedAmount = 0;
      expect(monitor.requestEvaluation()).toBe(true);

      const images = sentBodies(socket)
        .filter((body) => body['type'] === 'input_image_buffer.append')
        .map((body) => body['image']);
      const audioPayloads = sentBodies(socket)
        .filter((body) => body['type'] === 'input_audio_buffer.append')
        .map((body) => body['audio']);
      expect(images).toEqual(
        retained === 'vision' ? [jpeg(1), jpeg(2)] : [jpeg(2)],
      );
      expect(audioPayloads).toContain(
        Buffer.from(freshAudio).toString('base64'),
      );
      expect(
        audioPayloads.includes(Buffer.from(oldAudio).toString('base64')),
      ).toBe(retained === 'audio');
      expect(sentTypes(socket).at(-1)).toBe('input_audio_buffer.commit');
      monitor.close();
    },
  );
});
