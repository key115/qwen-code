/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BackendRegistry } from './adaptor/registry.js';
import { DEFAULT_PROACTIVE_CONFIG, type LiveConfig } from './config.js';
import { DEFAULT_MEMORY_CONFIG } from './memory/config.js';
import { LiveDaemon } from './daemon.js';
import {
  getLiveDiscoveryPath,
  type LiveDiscoveryRecord,
} from './host/discovery.js';
import { LIVE_HOST_PROTOCOL_VERSION } from './host/types.js';
import { LiveLogger } from './logger.js';
import { LiveSession } from './orchestrator/live-session.js';
import { MemoryService } from './memory/service.js';
import { SessionLog } from './log/session-log.js';
import { MonitorDebugStore } from './proactive/monitor-debug-store.js';
import {
  MAX_SUBAGENTS_REQUEST_BYTES,
  parseSubagentsSnapshot,
} from './subagents/types.js';

// 【補足】このファイルの役割: daemon.ts の LiveDaemon（qwen-live デーモン本体）の結合テスト。
// 実際に 127.0.0.1 の空きポートで HTTP/WebSocket サーバーを起動し、次を検証する:
// - 起動時のディスカバリーファイル（daemon.json: URL・Bearer トークン・instanceNonce）の書き込みと、
//   既存所有者との相互排他（死んだ所有者は回収、生きている所有者なら起動失敗）。
// - Host（macOS アプリ）からの WebSocket 接続の認証（Bearer トークン・nonce・Origin ヘッダー拒否による CSRF 対策）
//   と、host.hello → host.welcome などのプロトコルのやり取り。
// - HTTP ルート（/live/subagents、/live/quit、/live/setup、/healthz）の認証・入力検証・ステータスコード。
// - 停止処理（stop()）の冪等性、後片付けの部分失敗時の再試行、ログからの秘密情報の除去（redaction）。
// バックエンドは fakeAdaptor() で置き換え、本物の qwen serve には接続しない。

// 【補足】テスト後に削除する一時ディレクトリと、停止するデーモンの一覧（afterEach で後片付け）。
const temporaryDirectories: string[] = [];
const daemons: LiveDaemon[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'qwen-live-daemon-'));
  temporaryDirectories.push(directory);
  return directory;
}

// A structural BackendAdaptor whose name matches the registry default.
// レジストリの既定名（'qwen-code'）と同じ名前を持つ、構造だけ合わせた BackendAdaptor。
// 【補足】TypeScript は構造的型付け（structural typing）なので、必要なメソッドだけ持つオブジェクトを
// キャストしてインターフェースの代わりにできる。import('...') 型は型だけをその場でインポートする書き方。
function fakeAdaptor(): import('./adaptor/types.js').BackendAdaptor {
  return {
    name: 'qwen-code',
    preflight: async () => undefined,
    close: async () => undefined,
  } as unknown as import('./adaptor/types.js').BackendAdaptor;
}

// 【補足】テスト用の LiveConfig を作る。データ/ディスカバリーディレクトリは一時ディレクトリ配下、
// バックエンドは到達不能な 127.0.0.1:1、メモリ機能は無効、port 0（OS に空きポートを割り当てさせる）。
// structuredClone で既定値をディープコピーし、テスト間で共有オブジェクトを書き換えないようにしている。
async function testConfig(): Promise<LiveConfig> {
  const base = await temporaryDirectory();
  return {
    realtime: {
      endpoint: 'https://dashscope.example.invalid',
      apiKey: 'test-api-key',
      model: 'test-model',
    },
    backends: [
      {
        name: 'qwen-code',
        kind: 'qwen-code',
        baseUrl: 'http://127.0.0.1:1',
        isDefault: true,
      },
    ],
    dataDir: join(base, 'data'),
    discoveryDir: join(base, 'discovery'),
    visualInput: {
      source: 'screen',
      mode: 'on-demand',
      fps: 1,
      cameraResolution: { width: 1280, height: 720 },
      cameraSnapshotResolution: 'native',
      liveResolution: { width: 1280, height: 720 },
      snapshotResolution: 'native',
    },
    proactive: DEFAULT_PROACTIVE_CONFIG,
    memory: {
      ...structuredClone(DEFAULT_MEMORY_CONFIG),
      enabled: false,
      dir: join(base, 'data', 'memories'),
    },
    port: 0,
  };
}

// 【補足】偽アダプター入りのレジストリで LiveDaemon を作り、後片付けリストに登録する（start() はまだ呼ばない）。
function startedDaemon(config: LiveConfig): LiveDaemon {
  const daemon = new LiveDaemon(config, {
    registry: new BackendRegistry([
      { adaptor: fakeAdaptor(), isDefault: true },
    ]),
    // 'error' level keeps expected warnings (discovery cleanup) off stderr.
    // 'error' レベルにして、想定内の警告（ディスカバリーの後片付けなど）を stderr に出さない。
    logger: new LiveLogger('error'),
  });
  daemons.push(daemon);
  return daemon;
}

// 【補足】デーモンの private な registry から既定アダプターを取り出す（close() をスパイするため）。
function ownedBackend(daemon: LiveDaemon) {
  return (daemon as unknown as { registry: BackendRegistry }).registry
    .defaultAdaptor;
}

// 【補足】ディスカバリーファイル（daemon.json）を読んでパースする。存在しなければ例外になる。
async function readDiscoveryRecord(
  discoveryDir: string,
): Promise<LiveDiscoveryRecord> {
  const raw = await readFile(getLiveDiscoveryPath(discoveryDir), 'utf8');
  return JSON.parse(raw) as LiveDiscoveryRecord;
}

// 【補足】任意の内容のディスカバリーファイルを事前に置く（別インスタンスが所有している状況の再現用）。
// mode 0o700 / 0o600 は所有者だけが読み書きできる権限。トークンを含むため本番も同じ権限で書く。
async function plantDiscoveryRecord(
  discoveryDir: string,
  record: LiveDiscoveryRecord,
): Promise<void> {
  const discoveryPath = getLiveDiscoveryPath(discoveryDir);
  await mkdir(dirname(discoveryPath), { recursive: true, mode: 0o700 });
  await writeFile(discoveryPath, `${JSON.stringify(record)}\n`, {
    mode: 0o600,
  });
}

// 【補足】指定ミリ秒後に解決する Promise。unref() でこのタイマーがプロセス終了を妨げないようにする。
function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds).unref();
  });
}

// 【補足】Host として /live/host に WebSocket 接続する（http:// を ws:// に置き換える）。
function connectHost(url: string, headers: Record<string, string>): WebSocket {
  const target = url.replace(/^http/, 'ws');
  return new WebSocket(`${target}/live/host`, { headers });
}

// 【補足】Host の認証ヘッダー: ディスカバリーファイルの Bearer トークンと、デーモンのインスタンス識別子（nonce）。
// nonce が違う＝古い/別のデーモン宛ての要求と判断される（409）。
function hostHeaders(record: LiveDiscoveryRecord): Record<string, string> {
  return {
    authorization: `Bearer ${record.token}`,
    'x-qwen-live-nonce': record.instanceNonce,
  };
}

// 【補足】WebSocket の接続確立を待つ。失敗時は reject。
function waitForOpen(socket: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
}

/** Resolves with the HTTP status of a refused upgrade, rejects on success. （拒否されたアップグレードの HTTP ステータスで解決し、接続成功なら reject する） */
function waitForRefusal(socket: WebSocket): Promise<number | 'destroyed'> {
  return new Promise((resolve, reject) => {
    socket.once('unexpected-response', (_req, res) => {
      resolve(res.statusCode ?? 'destroyed');
      socket.terminate();
    });
    socket.once('error', () => {
      resolve('destroyed');
    });
    socket.once('open', () => {
      reject(new Error('the upgrade was accepted'));
    });
  });
}

// 【補足】各テスト後: デーモン停止 → 一時ディレクトリ削除 → スパイ解除 → 環境変数スタブ解除。
afterEach(async () => {
  await Promise.all(daemons.splice(0).map((daemon) => daemon.stop()));
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('LiveDaemon', () => {
  // 【補足】realtime エンドポイントからメモリ機能の既定エンドポイントを導出できない場合（wss:// で認証情報付き URL）でも、
  // メモリの有効/無効にかかわらずデーモンは起動できること、警告にはユーザー名・パスワード・クエリの秘密が含まれないことを確認する。
  it.each([false, true])(
    'keeps local startup available when memory is %s and its default endpoint cannot be derived',
    async (enabled) => {
      const config = await testConfig();
      config.realtime.endpoint =
        'wss://private-user:private-password@proxy.example.invalid/realtime?token=private-query';
      config.memory.enabled = enabled;
      const warn = vi.spyOn(LiveLogger.prototype, 'warn');
      const daemon = startedDaemon(config);
      await expect(daemon.start()).resolves.toMatchObject({
        port: expect.any(Number),
      });
      await expect(
        readDiscoveryRecord(config.discoveryDir),
      ).resolves.toMatchObject({
        pid: process.pid,
      });
      const memory = (
        daemon as unknown as {
          memory: { options: { connection: { baseUrl: string } } };
        }
      ).memory;
      expect(memory.options.connection.baseUrl).toBe('');
      const warning = warn.mock.calls.map(([message]) => message).join('\n');
      expect(warning).toContain('Memory default endpoint unavailable');
      expect(warning).toContain('realtimeEndpoint');
      for (const secret of [
        'private-user',
        'private-password',
        'private-query',
      ])
        expect(warning).not.toContain(secret);
    },
  );

  // 【補足】Monitor（proactive 機能の監視）のデバッグアーカイブ（MonitorDebugStore）は、ログレベル debug のときだけ
  // 初期化・セッションへの受け渡し・停止時の flush が行われ、info では作られないことを確認する。
  // `as const` で配列を ['debug','info'] のリテラル型として扱わせ、LiveLogger の引数型に合わせている。
  it.each(['debug', 'info'] as const)(
    'initializes Monitor archives only with %s diagnostics enabled',
    async (level) => {
      const initialize = vi
        .spyOn(MonitorDebugStore.prototype, 'initialize')
        .mockResolvedValue(true);
      const flush = vi.spyOn(MonitorDebugStore.prototype, 'flush');
      const logger = new LiveLogger(level);
      vi.spyOn(logger, 'debug').mockImplementation(() => undefined);
      vi.spyOn(logger, 'info').mockImplementation(() => undefined);
      const daemon = new LiveDaemon(await testConfig(), {
        registry: new BackendRegistry([
          { adaptor: fakeAdaptor(), isDefault: true },
        ]),
        logger,
      });
      daemons.push(daemon);
      await daemon.start();
      const session = (
        daemon as unknown as {
          session: { options: { monitorDebug?: MonitorDebugStore } };
        }
      ).session;
      expect(initialize).toHaveBeenCalledTimes(level === 'debug' ? 1 : 0);
      expect(session.options.monitorDebug).toBe(
        level === 'debug' ? initialize.mock.contexts[0] : undefined,
      );
      await daemon.stop();
      expect(flush).toHaveBeenCalledTimes(level === 'debug' ? 1 : 0);
    },
  );

  // 【補足】デバッグアーカイブの初期化が失敗（false）しても起動は続行され、flush も呼ばれないことを確認する。
  it('continues startup when debug archive initialization is unavailable', async () => {
    vi.spyOn(MonitorDebugStore.prototype, 'initialize').mockResolvedValue(
      false,
    );
    const flush = vi.spyOn(MonitorDebugStore.prototype, 'flush');
    const logger = new LiveLogger('debug');
    vi.spyOn(logger, 'debug').mockImplementation(() => undefined);
    vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    const daemon = new LiveDaemon(await testConfig(), {
      registry: new BackendRegistry([
        { adaptor: fakeAdaptor(), isDefault: true },
      ]),
      logger,
    });
    daemons.push(daemon);
    await expect(daemon.start()).resolves.toMatchObject({
      url: expect.any(String),
    });
    await daemon.stop();
    expect(flush).not.toHaveBeenCalled();
  });

  // 【補足】POST /live/subagents（サブエージェント管理）の認証を確認する。通話中でなくても使える。
  // - 認証なし / Origin 付き（ブラウザからの要求）→ 401
  // - トークンのみで nonce なし / 別インスタンスの nonce → 409
  // - いずれの拒否でも LiveSession.handleSubagentsRequest は呼ばれない
  // - 正しいヘッダー → 200 で空の一覧ページが返る
  it('authenticates standalone subagent management by bearer and instance without an active call', async () => {
    const config = await testConfig();
    const daemon = startedDaemon(config);
    const { url } = await daemon.start();
    const record = await readDiscoveryRecord(config.discoveryDir);
    const action = vi.spyOn(LiveSession.prototype, 'handleSubagentsRequest');
    const requestPage = (headers: Record<string, string>) =>
      fetch(`${url}/live/subagents`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ action: 'list' }),
      });
    expect((await requestPage({})).status).toBe(401);
    expect(
      (
        await requestPage({
          ...hostHeaders(record),
          origin: 'https://untrusted.invalid',
        })
      ).status,
    ).toBe(401);
    expect(
      (await requestPage({ authorization: `Bearer ${record.token}` })).status,
    ).toBe(409);
    expect(
      (
        await requestPage({
          ...hostHeaders(record),
          'x-qwen-live-nonce': 'previous-instance',
        })
      ).status,
    ).toBe(409);
    expect(action).not.toHaveBeenCalled();
    const accepted = await requestPage(hostHeaders(record));
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({
      type: 'page',
      page: { offset: 0, total: 0, snapshot: { tasks: [] } },
    });
    expect(action).toHaveBeenCalledExactlyOnceWith({ action: 'list' });
  });

  // 【補足】不正な JSON・不正な引数の組み合わせ（400）や、サイズ上限超過（413）の要求は処理に回さず拒否することを確認する。
  // 処理中の例外は 500 + 'action_failed' という固定のコードだけを返し、例外メッセージ（認証情報などを含みうる）を外に漏らさない。
  it('rejects malformed or oversized controls without dispatch and returns owned failures', async () => {
    const config = await testConfig();
    const daemon = startedDaemon(config);
    const { url } = await daemon.start();
    const record = await readDiscoveryRecord(config.discoveryDir);
    const action = vi.spyOn(LiveSession.prototype, 'handleSubagentsRequest');
    for (const [body, status] of [
      ['{', 400],
      [JSON.stringify({ action: 'stop', taskId: '' }), 400],
      [JSON.stringify({ action: 'stop', taskId: 'job:1', all: true }), 400],
      ['x'.repeat(MAX_SUBAGENTS_REQUEST_BYTES + 1), 413],
    ] as const) {
      const response = await fetch(`${url}/live/subagents`, {
        method: 'POST',
        headers: { ...hostHeaders(record), 'content-type': 'application/json' },
        body,
      });
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({
        type: 'error',
        code: 'invalid_request',
      });
    }
    expect(action).not.toHaveBeenCalled();
    action.mockRejectedValueOnce(
      new Error('backend credentials must not escape'),
    );
    const response = await fetch(`${url}/live/subagents`, {
      method: 'POST',
      headers: { ...hostHeaders(record), 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'stop', taskId: 'harness:job_1' }),
    });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      type: 'error',
      code: 'action_failed',
    });
  });

  // 【補足】ディスカバリーファイルの configPath には、データディレクトリが相対パスでも絶対パスに解決したパスが書かれること、
  // その時点で config.json を勝手に作成しないことを確認する（Host がこのパスを使って設定ファイルを開く）。
  it.each(['absolute', 'relative'])(
    'advertises the configuration under a custom %s data directory',
    async (pathType) => {
      const config = await testConfig();
      config.dataDir = join(config.dataDir, 'custom data');
      const configPath = resolve(config.dataDir, 'config.json');
      if (pathType === 'relative')
        config.dataDir = relative(process.cwd(), config.dataDir);
      const daemon = startedDaemon(config);

      await daemon.start();

      const record = await readDiscoveryRecord(config.discoveryDir);
      expect(record.configPath).toBe(configPath);
      await expect(readFile(configPath, 'utf8')).rejects.toMatchObject({
        code: 'ENOENT',
      });
    },
  );

  // 【補足】Host から UI 言語変更（host.language_action）を受けたとき:
  // 1. host.hello への応答 host.welcome に現在の言語（en）とサブエージェント情報が含まれる。
  // 2. 'zh-CN' への変更要求に host.language_result（ok）で応答する。
  // 3. config.json に language が追記され、既存のキー（未知の custom も含む）は保持される。
  // メモリ機能が無効でも言語設定の保存は独立して動くことの確認でもある。
  it('confirms and persists language independently of disabled Memory', async () => {
    const config = await testConfig();
    await mkdir(config.dataDir, { recursive: true });
    const configPath = join(config.dataDir, 'config.json');
    const previous = {
      realtimeApiKey: 'fixture-private-key',
      memory: { enabled: false },
      custom: ['preserved'],
    };
    await writeFile(configPath, JSON.stringify(previous), { mode: 0o600 });
    const daemon = startedDaemon(config);
    const { url } = await daemon.start();
    const record = await readDiscoveryRecord(config.discoveryDir);
    const socket = connectHost(url, hostHeaders(record));
    await waitForOpen(socket);
    const messages: Array<Record<string, unknown>> = [];
    socket.on('message', (message) =>
      messages.push(JSON.parse(String(message))),
    );
    socket.send(
      JSON.stringify({
        type: 'host.hello',
        subagentsV1: true,
        protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
        hostVersion: '1.0.0',
        bundleId: 'com.alibaba.qwen-code.live-host',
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
    );
    await vi.waitFor(() =>
      expect(
        messages.find((message) => message['type'] === 'host.welcome'),
      ).toMatchObject({
        uiLanguageV1: { language: 'en' },
        subagentsControlV1: true,
      }),
    );
    expect(
      parseSubagentsSnapshot(
        messages.find((message) => message['type'] === 'host.welcome')?.[
          'subagentsV1'
        ],
      ),
    ).toMatchObject({
      revision: 0,
      tasks: [],
      omitted: 0,
      counts: { running: 0, completed: 0, needsAttention: 0 },
    });
    socket.send(
      JSON.stringify({
        type: 'host.language_action',
        requestId: 'language-1',
        epoch: 0,
        language: 'zh-CN',
      }),
    );
    await vi.waitFor(() =>
      expect(
        messages.find((message) => message['type'] === 'host.language_result'),
      ).toMatchObject({
        requestId: 'language-1',
        ok: true,
        uiLanguageV1: { language: 'zh-CN' },
      }),
    );
    expect(JSON.parse(await readFile(configPath, 'utf8'))).toEqual({
      ...previous,
      language: 'zh-CN',
    });
    expect(config.language).toBe('zh-CN');
    socket.terminate();
  });

  // 【補足】start() していないデーモンの stop() が待たされずに完了すること（2 秒以内）を確認する。
  it('stop() without start() resolves quickly', async () => {
    const daemon = startedDaemon(await testConfig());
    const outcome = await Promise.race([
      daemon.stop().then(() => 'stopped' as const),
      delay(2_000).then(() => 'timeout' as const),
    ]);
    expect(outcome).toBe('stopped');
  });

  // 【補足】ディスカバリーファイル経由で Host が接続できる一連の流れを確認する:
  // 1. ディスカバリーファイルに pid・url・プロトコルバージョンが書かれる。
  // 2. 認証ヘッダー付きで WebSocket 接続し、host.hello を送ると host.welcome が返る。welcome には
  //    カメラ/画面スナップショットの解像度がそれぞれ独立に広告される。
  // 3. host.visual_settings で画面を 'primary' に変えると、host.state で反映が通知され、
  //    config.json の visualInput.screenDisplayId が更新される（既存の他のキーは保持）。
  it('accepts a discovered Host and advertises independent visual resolutions', async () => {
    const config = await testConfig();
    config.visualInput.cameraSnapshotResolution = { width: 3840, height: 2160 };
    config.visualInput.snapshotResolution = { width: 2560, height: 1440 };
    config.visualInput.screenDisplayId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    await mkdir(config.dataDir, { recursive: true });
    const previous = {
      custom: 'preserved',
      visualInput: { source: 'screen', mode: 'on-demand', fps: 3 },
    };
    await writeFile(
      join(config.dataDir, 'config.json'),
      JSON.stringify(previous),
    );
    const daemon = startedDaemon(config);
    const { url, port } = await daemon.start();
    expect(url).toBe(`http://127.0.0.1:${port}`);

    const record = await readDiscoveryRecord(config.discoveryDir);
    expect(record.pid).toBe(process.pid);
    expect(record.url).toBe(url);
    expect(record.protocolVersion).toBe(LIVE_HOST_PROTOCOL_VERSION);

    const socket = connectHost(url, hostHeaders(record));
    await waitForOpen(socket);
    expect(socket.readyState).toBe(WebSocket.OPEN);
    const welcome = new Promise<Record<string, unknown>>((resolve) => {
      socket.once('message', (message) => resolve(JSON.parse(String(message))));
    });
    socket.send(
      JSON.stringify({
        type: 'host.hello',
        protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
        hostVersion: '1.0.0',
        bundleId: 'com.alibaba.qwen-code.live-host',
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
    );
    await expect(welcome).resolves.toMatchObject({
      type: 'host.welcome',
      daemonShutdownV1: true,
      displayCaptureV1: true,
      visualInput: {
        screenDisplayId: config.visualInput.screenDisplayId,
        cameraWidth: 1280,
        cameraHeight: 720,
        cameraSnapshotWidth: 3840,
        cameraSnapshotHeight: 2160,
        snapshotWidth: 2560,
        snapshotHeight: 1440,
      },
    });
    const selected = new Promise<void>((resolve) => {
      socket.on('message', (data) => {
        const message = JSON.parse(String(data));
        if (
          message.type === 'host.state' &&
          message.visualInput?.screenDisplayId === 'primary'
        )
          resolve();
      });
    });
    socket.send(
      JSON.stringify({
        type: 'host.visual_settings',
        epoch: 0,
        source: 'camera',
        mode: 'live-feed',
        screenDisplayId: 'primary',
        permissions: {
          camera: 'granted',
          accessibility: 'granted',
          screenRecording: 'granted',
        },
        appshot: true,
      }),
    );
    await selected;
    expect(
      JSON.parse(await readFile(join(config.dataDir, 'config.json'), 'utf8')),
    ).toEqual({
      ...previous,
      visualInput: { ...previous.visualInput, screenDisplayId: 'primary' },
    });
    socket.terminate();
  });

  // 【補足】音声再生の受領通知（playback receipt）の配線と、通話中の終了要求を確認する。
  // epoch は通話ごとに増える世代番号。古い通話の通知が新しい通話に混ざらないように使われる。
  // 1. host.action 'toggle' で通話を開始させ（LiveSession.start はモック）、epoch を取得する。
  // 2. coordinator 経由で outputId 1 の音声を送り終える。
  // 3. 古い epoch の通知、および送っていない outputId 2 の通知は無視され、現在 epoch の outputId 1 の
  //    started/completed だけが LiveSession に 1 回ずつ伝わる。
  // 4. POST /live/quit で終了すると、セッション破棄・バックエンド close・Host 切断・ディスカバリーファイル削除が行われる。
  it('wires active-epoch playback receipts and gracefully quits during a call', async () => {
    const start = vi
      .spyOn(LiveSession.prototype, 'start')
      .mockResolvedValue(undefined);
    const playbackStarted = vi
      .spyOn(LiveSession.prototype, 'playbackStarted')
      .mockImplementation(() => undefined);
    const playbackCompleted = vi
      .spyOn(LiveSession.prototype, 'playbackCompleted')
      .mockImplementation(() => undefined);
    const config = await testConfig();
    const daemon = startedDaemon(config);
    const { url } = await daemon.start();
    const record = await readDiscoveryRecord(config.discoveryDir);
    const socket = connectHost(url, hostHeaders(record));
    await waitForOpen(socket);

    socket.send(
      JSON.stringify({
        type: 'host.hello',
        protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
        hostVersion: '1.0.0',
        bundleId: 'com.alibaba.qwen-code.live-host',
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
    );
    socket.send(JSON.stringify({ type: 'host.action', action: 'toggle' }));
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    const call = start.mock.calls[0]?.[0];
    if (!call) throw new Error('Live call did not start');
    const coordinator = (
      daemon as unknown as {
        coordinator?: {
          sendOutputAudio(epoch: number, audio: Uint8Array): boolean;
          finishOutputAudio(epoch: number): void;
        };
      }
    ).coordinator;
    expect(coordinator?.sendOutputAudio(call.epoch, Buffer.from([0, 0]))).toBe(
      true,
    );
    coordinator?.finishOutputAudio(call.epoch);

    socket.send(
      JSON.stringify({
        type: 'host.playback_started',
        epoch: call.epoch - 1,
        outputId: 1,
      }),
    );
    socket.send(
      JSON.stringify({
        type: 'host.playback_completed',
        epoch: call.epoch - 1,
        outputId: 1,
      }),
    );
    socket.send(
      JSON.stringify({
        type: 'host.playback_started',
        epoch: call.epoch,
        outputId: 2,
      }),
    );
    socket.send(
      JSON.stringify({
        type: 'host.playback_started',
        epoch: call.epoch,
        outputId: 1,
      }),
    );
    socket.send(
      JSON.stringify({
        type: 'host.playback_completed',
        epoch: call.epoch,
        outputId: 1,
      }),
    );

    await vi.waitFor(() => {
      expect(playbackStarted).toHaveBeenCalledOnce();
      expect(playbackCompleted).toHaveBeenCalledOnce();
    });
    expect(playbackStarted).toHaveBeenCalledWith({ epoch: call.epoch });
    expect(playbackCompleted).toHaveBeenCalledWith({ epoch: call.epoch });
    const dispose = vi.spyOn(LiveSession.prototype, 'dispose');
    const closeBackends = vi.spyOn(ownedBackend(daemon), 'close');
    const hostClosed = new Promise<void>((resolve) =>
      socket.once('close', () => resolve()),
    );
    const response = await fetch(`${url}/live/quit`, {
      method: 'POST',
      headers: hostHeaders(record),
    });
    expect(response.status).toBe(200);
    await response.text();
    await daemon.stop();
    await hostClosed;
    expect(dispose).toHaveBeenCalledOnce();
    expect(closeBackends).toHaveBeenCalledOnce();
    await expect(readDiscoveryRecord(config.discoveryDir)).rejects.toThrow();
  });

  // 【補足】Origin ヘッダー付きの WebSocket 接続は、トークンが正しくても 401 で拒否することを確認する。
  // Origin はブラウザが付けるヘッダーなので、悪意ある Web ページからローカルデーモンへの接続（CSRF）を防げる。
  it('refuses an upgrade that carries an Origin header (CSRF wall)', async () => {
    const config = await testConfig();
    const daemon = startedDaemon(config);
    const { url } = await daemon.start();
    const record = await readDiscoveryRecord(config.discoveryDir);

    // Even a correct token is refused when Origin marks a browser context.
    // Origin がブラウザからの接続を示す場合は、正しいトークンでも拒否する。
    const socket = connectHost(url, {
      ...hostHeaders(record),
      origin: 'https://evil.example.com',
    });
    await expect(waitForRefusal(socket)).resolves.toBe(401);
  });

  // 【補足】間違った Bearer トークンでの接続は 401 で拒否されることを確認する。
  it('refuses a wrong bearer token with 401', async () => {
    const config = await testConfig();
    const daemon = startedDaemon(config);
    const { url } = await daemon.start();
    const record = await readDiscoveryRecord(config.discoveryDir);

    const socket = connectHost(url, {
      ...hostHeaders(record),
      authorization: 'Bearer not-the-token',
    });
    await expect(waitForRefusal(socket)).resolves.toBe(401);
  });

  // 【補足】POST /live/quit（デーモン終了）は、認証なし・Origin 付き・誤トークンなら 401、別インスタンスの nonce なら 409 で拒否され、
  // 拒否後もデーモンは生きていて（/healthz が 200）、ディスカバリーファイルも変わらないことを確認する。
  it('refuses shutdown without authentication or with the wrong instance', async () => {
    const config = await testConfig();
    const daemon = startedDaemon(config);
    const { url } = await daemon.start();
    const record = await readDiscoveryRecord(config.discoveryDir);
    for (const [headers, status] of [
      [{}, 401],
      [{ ...hostHeaders(record), origin: 'https://untrusted.example' }, 401],
      [{ ...hostHeaders(record), authorization: 'Bearer wrong' }, 401],
      [{ ...hostHeaders(record), 'x-qwen-live-nonce': 'wrong-instance' }, 409],
    ] as const) {
      const response = await fetch(`${url}/live/quit`, {
        method: 'POST',
        headers,
      });
      expect(response.status).toBe(status);
      await response.text();
      expect((await fetch(`${url}/healthz`)).status).toBe(200);
    }
    expect(await readDiscoveryRecord(config.discoveryDir)).toEqual(record);
  });

  // 【補足】同時に 2 つの終了要求が来た場合:
  // 1. 後片付け（MemoryService.close）が終わるまで、どちらの要求にも応答しない（acknowledged=0）。
  // 2. 停止処理中は他のルート（/live/setup）が 503 で拒否される。
  // 3. stop() を何度呼んでも同じ Promise を共有する。
  // 4. メモリの close 完了後に両方へ { stopped: true } を返し、ディスカバリーファイル削除・サーバー停止が完了する。
  // 応答を早く返すと、Host が「終了済み」と思って新しいデーモンを起動し、資源が競合する恐れがあるため。
  it('acknowledges concurrent authenticated shutdowns only after cleaning owned resources', async () => {
    const config = await testConfig();
    const daemon = startedDaemon(config);
    const { url } = await daemon.start();
    const record = await readDiscoveryRecord(config.discoveryDir);
    const dispose = vi.spyOn(LiveSession.prototype, 'dispose');
    let finishMemory!: () => void;
    const actualClose = MemoryService.prototype.close;
    const close = vi
      .spyOn(MemoryService.prototype, 'close')
      .mockImplementation(async function (this: MemoryService) {
        await new Promise<void>((resolve) => {
          finishMemory = resolve;
        });
        await actualClose.call(this);
      });
    let acknowledged = 0;
    const requests = [1, 2].map(() =>
      fetch(`${url}/live/quit`, {
        method: 'POST',
        headers: hostHeaders(record),
      }).then(async (response) => {
        acknowledged++;
        expect(response.status).toBe(200);
        return response.json();
      }),
    );
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(dispose).toHaveBeenCalledOnce();
    expect(acknowledged).toBe(0);
    const refusedSetup = await fetch(`${url}/live/setup`, {
      headers: hostHeaders(record),
    });
    expect(refusedSetup.status).toBe(503);
    await refusedSetup.text();
    const firstStop = daemon.stop();
    const secondStop = daemon.stop();
    expect(firstStop).toBe(secondStop);
    finishMemory();
    expect(await Promise.all(requests)).toEqual([
      { stopped: true, instanceNonce: record.instanceNonce },
      { stopped: true, instanceNonce: record.instanceNonce },
    ]);
    await firstStop;
    await expect(readDiscoveryRecord(config.discoveryDir)).rejects.toThrow();
    await expect(fetch(`${url}/healthz`)).rejects.toThrow();
  });

  // 【補足】後片付けの一部（セッション破棄 or バックエンド close）が失敗した場合:
  // 1. /live/quit は 500 を返し、どの後片付けが失敗したかを警告ログに出す。成功したメモリの close は済ませる。
  // 2. ディスカバリーファイルは残し、デーモンは「終了専用」状態になる（/live/setup は 503）。
  // 3. 再度 /live/quit すると、失敗した後片付けだけを再試行し、成功すれば 200 を返す。
  // 4. 成功済みの後片付け（メモリ・セッションログ）は二度実行されない。
  it.each(['session', 'backend'] as const)(
    'keeps shutdown-only control and retries only failed %s cleanup',
    async (failure) => {
      const config = await testConfig();
      const daemon = startedDaemon(config);
      const { url } = await daemon.start();
      const record = await readDiscoveryRecord(config.discoveryDir);
      const dispose = vi.spyOn(LiveSession.prototype, 'dispose');
      const backendClose = vi.spyOn(ownedBackend(daemon), 'close');
      const warn = vi.spyOn(LiveLogger.prototype, 'warn');
      if (failure === 'session')
        dispose.mockImplementationOnce(() => {
          throw new Error('Simulated session cleanup failure');
        });
      else
        backendClose.mockRejectedValueOnce(
          new Error('Simulated backend cleanup failure'),
        );
      const close = vi.spyOn(MemoryService.prototype, 'close');
      const closeLog = vi.spyOn(SessionLog.prototype, 'close');
      const response = await fetch(`${url}/live/quit`, {
        method: 'POST',
        headers: hostHeaders(record),
      });
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        error: 'Live shutdown cleanup failed.',
      });
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(`Simulated ${failure} cleanup failure`),
      );
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(
          `cleanup of '${failure === 'session' ? 'session' : 'backend:qwen-code'}' failed:`,
        ),
      );
      expect(close).toHaveBeenCalledOnce();
      expect(await readDiscoveryRecord(config.discoveryDir)).toEqual(record);
      const blocked = await fetch(`${url}/live/setup`, {
        headers: hostHeaders(record),
      });
      expect(blocked.status).toBe(503);
      await blocked.text();
      const repeated = await fetch(`${url}/live/quit`, {
        method: 'POST',
        headers: hostHeaders(record),
      });
      expect(repeated.status).toBe(200);
      expect(await repeated.json()).toEqual({
        stopped: true,
        instanceNonce: record.instanceNonce,
      });
      await daemon.stop();
      expect(dispose).toHaveBeenCalledTimes(failure === 'session' ? 2 : 1);
      expect(backendClose).toHaveBeenCalledTimes(failure === 'backend' ? 2 : 1);
      expect(close).toHaveBeenCalledOnce();
      expect(closeLog).toHaveBeenCalledOnce();
      await expect(readDiscoveryRecord(config.discoveryDir)).rejects.toThrow();
      await expect(fetch(`${url}/healthz`)).rejects.toThrow();
    },
  );

  // 【補足】後片付け失敗のログに、入れ子の原因（AggregateError の中身や cause）まで含めつつ、
  // API キー・バックエンドのトークン・メモリ用 API キー・ディスカバリーのトークン・Bearer 値・URL 内の認証情報を
  // [redacted] に置き換えることを確認する。cause が自分自身を指す循環参照や 10,000 文字の巨大メッセージがあっても、
  // 無限ループせず全体を約 2100 文字未満に抑える（ログの肥大化防止）。
  it('logs bounded nested cleanup causes without connection credentials', async () => {
    const config = await testConfig();
    config.backends[0] = {
      kind: 'qwen-code',
      name: 'qwen-code',
      baseUrl: 'http://127.0.0.1:1',
      token: 'private-backend-token',
      isDefault: true,
    };
    config.memory.updater.baseUrl =
      'https://memory.example.invalid/compatible-mode/v1';
    config.memory.updater.apiKeyEnv = 'TEST_LIVE_MEMORY_KEY';
    vi.stubEnv('TEST_LIVE_MEMORY_KEY', 'private-memory-key');
    const daemon = startedDaemon(config);
    await daemon.start();
    const record = await readDiscoveryRecord(config.discoveryDir);
    const warn = vi.spyOn(LiveLogger.prototype, 'warn');
    const nested = new Error(
      `SQLite checkpoint failed: ${config.realtime.apiKey} private-backend-token private-memory-key ${record.token} Bearer unconfigured-secret https://private-user:private-password@example.invalid/?token=private-query`,
    );
    const failure = new AggregateError(
      [nested, new Error('x'.repeat(10_000))],
      'Memory database close failed.',
    );
    failure.cause = failure;
    vi.spyOn(MemoryService.prototype, 'close').mockRejectedValueOnce(failure);
    await expect(daemon.stop()).rejects.toThrow(
      'Live shutdown cleanup failed.',
    );
    const warning = warn.mock.calls.map(([message]) => message).join('\n');
    expect(warning).toContain("cleanup of 'memory' failed:");
    expect(warning).toContain('Memory database close failed.');
    expect(warning).toContain('SQLite checkpoint failed:');
    expect(warning).toContain('[redacted]');
    for (const secret of [
      config.realtime.apiKey,
      'private-backend-token',
      'private-memory-key',
      record.token,
      'unconfigured-secret',
      'private-user',
      'private-password',
      'private-query',
    ])
      expect(warning).not.toContain(secret);
    expect(warning.length).toBeLessThan(2100);
  });

  // 【補足】後片付け失敗でプロセスを終了する（stopForProcessExit）際、ディスカバリーファイルが既に別のデーモン
  // （nonce が違う）に置き換わっていたら、それを削除しないことを確認する。他人の登録を消すと Host が接続先を失うため。
  it('does not remove a different discovery owner while exiting after cleanup failure', async () => {
    const config = await testConfig();
    const daemon = startedDaemon(config);
    await daemon.start();
    const ownRecord = await readDiscoveryRecord(config.discoveryDir);
    const replacement = {
      ...ownRecord,
      instanceNonce: 'replacement_daemon_instance_0001',
    };
    await plantDiscoveryRecord(config.discoveryDir, replacement);
    vi.spyOn(ownedBackend(daemon), 'close').mockRejectedValueOnce(
      new Error('Synthetic backend cleanup failure'),
    );
    try {
      await expect(daemon.stopForProcessExit()).rejects.toThrow(
        'Live shutdown cleanup failed.',
      );
      expect(await readDiscoveryRecord(config.discoveryDir)).toEqual(
        replacement,
      );
    } finally {
      await plantDiscoveryRecord(config.discoveryDir, ownRecord);
    }
  });

  // 【補足】失敗した stop() の Promise は、完了するまで同時の呼び出しで共有される。失敗後に明示的に stop() すると
  // 新しい試行になり、失敗したバックエンドの close だけを再試行する（成功済みのメモリ close は 1 回のまま）。
  it('shares a failed stop attempt and permits an explicit retry without re-closing successful resources', async () => {
    const config = await testConfig();
    const daemon = startedDaemon(config);
    await daemon.start();
    const backendClose = vi
      .spyOn(ownedBackend(daemon), 'close')
      .mockRejectedValueOnce(new Error('Retry this cleanup'));
    const closeMemory = vi.spyOn(MemoryService.prototype, 'close');
    const first = daemon.stop();
    expect(daemon.stop()).toBe(first);
    await expect(first).rejects.toThrow('Live shutdown cleanup failed.');
    const retry = daemon.stop();
    expect(daemon.stop()).toBe(retry);
    await retry;
    expect(backendClose).toHaveBeenCalledTimes(2);
    expect(closeMemory).toHaveBeenCalledOnce();
  });

  // 【補足】バックエンドが複数ある場合、失敗したバックエンドだけが再試行され、成功したバックエンドは再度 close されないことを確認する。
  it('does not retry successful backends when a different owned backend fails', async () => {
    const config = await testConfig();
    const first = fakeAdaptor();
    const second = { ...fakeAdaptor(), name: 'second' };
    const firstClose = vi
      .spyOn(first, 'close')
      .mockRejectedValueOnce(new Error('First backend is busy'));
    const secondClose = vi.spyOn(second, 'close');
    const daemon = new LiveDaemon(config, {
      registry: new BackendRegistry([
        { adaptor: first, isDefault: true },
        { adaptor: second, isDefault: false },
      ]),
      logger: new LiveLogger('error'),
    });
    daemons.push(daemon);
    await daemon.start();
    await expect(daemon.stop()).rejects.toThrow(
      'Live shutdown cleanup failed.',
    );
    expect(firstClose).toHaveBeenCalledOnce();
    expect(secondClose).toHaveBeenCalledOnce();
    await daemon.stop();
    expect(firstClose).toHaveBeenCalledTimes(2);
    expect(secondClose).toHaveBeenCalledOnce();
  });

  // 【補足】Host が切断されるたびに再接続してくる最悪の状況でも、stop() が期限内（3 秒以内）に完了することを確認する。
  // ws ライブラリではなく生の HTTP Upgrade 要求でソケットを作り、サーバーからの close フレームに応答しない相手を模擬する。
  // 閉じられると 5ms 後に再接続（redial）を繰り返す。
  it('stop() resolves within a deadline while a Host keeps reconnecting', async () => {
    const config = await testConfig();
    const daemon = startedDaemon(config);
    const { port } = await daemon.start();
    const record = await readDiscoveryRecord(config.discoveryDir);

    // A raw upgraded socket that never answers the server's close frame —
    // the worst-case peer graceful close would wait on. Resolves with the
    // socket once the 101 handshake completed, or undefined when refused.
    // 生のアップグレード済みソケット。サーバーの close フレームに決して応答しない。これは正常なクローズ処理が
    // 待たされうる最悪の相手。101 のハンドシェイクが完了したらそのソケットで解決し、拒否されたら undefined で解決する。
    const rawHostSocket = (): Promise<Socket | undefined> =>
      new Promise((resolve) => {
        const req = request({
          host: '127.0.0.1',
          port,
          path: '/live/host',
          headers: {
            ...hostHeaders(record),
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Version': '13',
            'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
          },
        });
        req.on('upgrade', (_res, socket) => {
          socket.on('error', () => {});
          resolve(socket);
        });
        req.on('response', () => {
          resolve(undefined);
        });
        req.on('error', () => {
          resolve(undefined);
        });
        req.end();
      });

    const sockets: Socket[] = [];
    let redialing = true;
    const redial = (socket: Socket) => {
      socket.on('close', () => {
        if (!redialing) return;
        setTimeout(() => {
          if (!redialing) return;
          void rawHostSocket().then((next) => {
            if (!next) return;
            sockets.push(next);
            redial(next);
          });
        }, 5).unref();
      });
    };

    const first = await rawHostSocket();
    expect(first).toBeDefined();
    sockets.push(first!);
    redial(first!);

    try {
      const outcome = await Promise.race([
        daemon.stop().then(() => 'stopped' as const),
        delay(3_000).then(() => 'timeout' as const),
      ]);
      expect(outcome).toBe('stopped');
    } finally {
      redialing = false;
      for (const socket of sockets) socket.destroy();
    }
  });

  // 【補足】ディスカバリーファイルの所有者プロセスが既に死んでいる場合（古いファイルが残った状況）、それを回収して
  // 自分の情報（新しい pid・url・nonce・トークン）で書き直すことを確認する。
  // process.kill(pid, 0) はシグナルを送らずにプロセスの生存確認だけをする Unix の慣用句。存在しない pid を
  // 模擬するため、999_999 に対してだけ ESRCH（No such process）を投げるようにモックしている。
  it('reclaims a stale dead-owner discovery record and republishes', async () => {
    const kill = process.kill.bind(process);
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === 999_999 && signal === 0) {
        throw Object.assign(new Error('No such process'), { code: 'ESRCH' });
      }
      return kill(pid, signal);
    });

    const config = await testConfig();
    await plantDiscoveryRecord(config.discoveryDir, {
      url: 'http://127.0.0.1:3210',
      token: 'stale-token',
      protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
      pid: 999_999,
      instanceNonce: 'daemon_instance_nonce_stale_01',
    });

    const daemon = startedDaemon(config);
    const { url } = await daemon.start();

    const record = await readDiscoveryRecord(config.discoveryDir);
    expect(record.pid).toBe(process.pid);
    expect(record.url).toBe(url);
    expect(record.instanceNonce).not.toBe('daemon_instance_nonce_stale_01');
    expect(record.token).not.toBe('stale-token');
  });

  // 【補足】ディスカバリーファイルの所有者が生きている（pid がこのテストプロセス自身）場合は、ファイルを奪わずに
  // 起動を即座に失敗させ、相手のファイルを変更しないことを確認する。qwen serve 内蔵の Live 連携と Host を奪い合わないため。
  it('fails fast on a live discovery owner instead of stealing the file', async () => {
    const config = await testConfig();
    const planted: LiveDiscoveryRecord = {
      url: 'http://127.0.0.1:3210',
      token: 'live-owner-token',
      protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
      // This test process is alive, so the record reads as a live owner.
      // このテストプロセスは生きているので、このレコードは稼働中の所有者として扱われる。
      pid: process.pid,
      instanceNonce: 'daemon_instance_nonce_live_01',
    };
    await plantDiscoveryRecord(config.discoveryDir, planted);

    const daemon = startedDaemon(config);
    await expect(daemon.start()).rejects.toThrow(
      /Another Live daemon \(pid \d+\) already owns/,
    );
    // The live owner's record is untouched.
    // 稼働中の所有者のレコードは変更されない。
    await expect(readDiscoveryRecord(config.discoveryDir)).resolves.toEqual(
      planted,
    );
  });
});
