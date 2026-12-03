/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * LiveDaemon wires everything together: the Host WebSocket endpoint
 * (protocol v9, including optional visual input), the
 * discovery file that Host binaries poll, the realtime orchestrator, and
 * the qwen serve adaptor.
 *
 * Discovery mutual exclusion: writing `~/.qwen/live/daemon.json` fails fast
 * when a live owner (typically qwen serve's built-in Live integration)
 * already holds it — the two must not fight over the Host.
 *
 * 日本語
 * LiveDaemon はすべての部品を結び付ける: Host 用 WebSocket エンドポイント（プロトコル v9、
 * 任意の視覚入力を含む）、Host バイナリがポーリングするディスカバリーファイル、
 * リアルタイムオーケストレーター、そして qwen serve 用アダプタ。
 *
 * ディスカバリーの相互排他: `~/.qwen/live/daemon.json` を書き込む際、すでに稼働中の所有者
 * （典型的には qwen serve に組み込まれた Live 連携）が保持していれば即座に失敗する。
 * 両者が Host を奪い合ってはならないため。
 */

// 【補足】このファイルの役割:
// - `qwen-live` デーモン本体。packages/qwen-live/src/index.ts の main() が
//   new LiveDaemon(loadConfig(), { logger }) を作り、start() / stopForProcessExit() を呼ぶ。
// - 起動時の流れ（start()）:
//   1. バックエンドの事前確認（BackendRegistry.preflight、adaptor/registry.ts）
//   2. MemoryService・LiveHostCoordinator（host/live-host-coordinator.ts）・SessionLog・
//      LiveSession（orchestrator/live-session.ts）を生成して配線する
//   3. 127.0.0.1 で HTTP + WebSocket サーバーを起動（listen()）
//   4. ディスカバリーファイルに URL・Bearer トークン・nonce を書き込み、Host（macOS の
//      ネイティブアプリ等）が接続先を見つけられるようにする（publishDiscovery()）
// - HTTP ルート: POST /live/quit（終了）, POST /live/subagents（サブエージェント操作）,
//   GET /live/setup・POST /live/setup/install・POST /live/setup/launch（Host アプリの導入/起動）,
//   GET /healthz、および WebSocket アップグレード /live/host。
// - 認証: ディスカバリーファイルにだけ書かれる Bearer トークン（this.token）と、
//   インスタンス識別子（this.instanceNonce、ヘッダー x-qwen-live-nonce）で行う。

import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { join, resolve } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { AcpAdaptor } from './adaptor/acp-adaptor.js';
import { QwenCodeAdaptor } from './adaptor/qwen-code-adaptor.js';
import { BackendRegistry } from './adaptor/registry.js';
import type { BackendConfig, LiveConfig } from './config.js';
import { LiveHostInstaller } from './host/live-host-installer.js';
import {
  handoffLiveDiscoveryOwner,
  LiveDiscoveryOwnerActiveError,
  removeLiveDiscoveryFile,
  writeLiveDiscoveryFile,
} from './host/discovery.js';
import { LiveHostCoordinator } from './host/live-host-coordinator.js';
import { LIVE_HOST_PROTOCOL_VERSION } from './host/types.js';
import { SessionLog } from './log/session-log.js';
import { LiveLogger } from './logger.js';
import { LiveSession } from './orchestrator/live-session.js';
import { MemoryService } from './memory/service.js';
import { MemoryStoreError } from './memory/store.js';
import { deriveMemoryBaseUrl } from './memory/config.js';
import { persistLanguagePreference } from './language-preferences.js';
import { persistScreenDisplayPreference } from './visual-preferences.js';
import { liveMessage } from './i18n/messages.js';
import { MonitorDebugStore } from './proactive/monitor-debug-store.js';
import { escapeAnsiCtrlCodes } from './realtime/sanitize.js';
import {
  MAX_SUBAGENTS_REQUEST_BYTES,
  parseSubagentsControlRequest,
  parseSubagentsControlResult,
  type SubagentsControlResult,
} from './subagents/types.js';

// 【補足】Host が WebSocket で接続するパス。
const HOST_WS_PATH = '/live/host';

// 【補足】テストで差し替え可能な依存。省略時は本番用の実装を生成する（簡易的な依存性注入）。

export interface LiveDaemonDeps {
  /** Pre-built registry (tests); built from config.backends otherwise. （構築済みレジストリ（テスト用）。省略時は config.backends から構築） */
  registry?: BackendRegistry;
  /** Installer (tests inject a fake); production installs the real Host. （インストーラー。テストでは偽物を注入し、本番では実際の Host を導入する） */
  installer?: LiveHostInstaller;
  logger?: LiveLogger;
}

/** Build one adaptor from its config entry. （設定エントリ 1 件からアダプタを 1 つ生成する） */
// 【補足】kind === 'qwen-code' なら HTTP で qwen serve に接続する QwenCodeAdaptor、
// それ以外（'acp'）なら子プロセスを起動して ACP で話す AcpAdaptor を返す。
// BackendConfig は判別可能ユニオンなので、if の後では backend が 'acp' 側の型に絞り込まれている。
function buildAdaptor(
  backend: BackendConfig,
  fields: { defaultCwd?: string; logger: LiveLogger; clientId: string },
): QwenCodeAdaptor | AcpAdaptor {
  if (backend.kind === 'qwen-code') {
    return new QwenCodeAdaptor({
      baseUrl: backend.baseUrl,
      ...(backend.token ? { token: backend.token } : {}),
      ...(fields.defaultCwd ? { defaultCwd: fields.defaultCwd } : {}),
      clientId: fields.clientId,
      name: backend.name,
    });
  }
  return new AcpAdaptor({
    name: backend.name,
    command: backend.command,
    args: backend.args,
    env: backend.env,
    ...(backend.cwd ? { cwd: backend.cwd } : {}),
    ...(fields.defaultCwd ? { defaultCwd: fields.defaultCwd } : {}),
    logger: fields.logger,
  });
}

export class LiveDaemon {
  // 【補足】主要フィールド:
  // - token: ディスカバリーファイルにだけ書く秘密の Bearer トークン（起動ごとに乱数生成）
  // - instanceNonce: このデーモンインスタンスを識別する乱数。Quit やサブエージェント操作で
  //   「古いデーモンへのリクエストが新しいデーモンに届く」誤操作を防ぐ
  // - stopping: 停止処理開始後に新規リクエスト・新規 Host 接続を拒否するためのフラグ
  // - stopPromise / resourcesStopPromise: 停止処理を一度だけ実行（多重呼び出しは同じ Promise を共有）し、
  //   失敗したら undefined に戻して再試行できるようにする
  // - pendingCleanup: まだ成功していない後片付け処理（名前 → 処理）。成功した項目から削除される
  private readonly logger: LiveLogger;
  private readonly registry: BackendRegistry;
  private readonly installer: LiveHostInstaller;
  private readonly token = randomUUID();
  private readonly instanceNonce = randomUUID();
  private server: Server | undefined;
  private wss: WebSocketServer | undefined;
  private coordinator: LiveHostCoordinator | undefined;
  private session: LiveSession | undefined;
  private memory: MemoryService | undefined;
  private log: SessionLog | undefined;
  private monitorDebug: MonitorDebugStore | undefined;
  private discoveryPublished = false;
  private stopping = false;
  private resourcesStopPromise: Promise<void> | undefined;
  private stopPromise: Promise<void> | undefined;
  private pendingCleanup: Map<string, () => unknown> | undefined;

  // 【補足】`private readonly config` のようにコンストラクタ引数に修飾子を付けると、
  // TypeScript が同名フィールドの宣言と代入を自動で行う（パラメータプロパティ）。
  // clientId は「qwen-live-<nonce 先頭 8 文字>-<バックエンド名>」で、qwen serve 側でクライアントを区別する用途【推測】。
  constructor(
    private readonly config: LiveConfig,
    deps: LiveDaemonDeps = {},
  ) {
    this.logger = deps.logger ?? new LiveLogger();
    this.installer = deps.installer ?? new LiveHostInstaller();
    this.registry =
      deps.registry ??
      new BackendRegistry(
        config.backends.map((backend) => ({
          adaptor: buildAdaptor(backend, {
            ...(config.defaultCwd ? { defaultCwd: config.defaultCwd } : {}),
            logger: this.logger,
            clientId: `qwen-live-${this.instanceNonce.slice(0, 8)}-${backend.name}`,
          }),
          isDefault: backend.isDefault,
        })),
      );
  }

  // 【補足】デーモンを起動し、待ち受けポートと URL を返す。呼び出し元は index.ts の main()。
  // 失敗すると例外を投げ、index.ts 側で stop() を呼んで後片付けしてから終了コード 1 にする。
  async start(): Promise<{ port: number; url: string }> {
    if (this.logger.debugEnabled) {
      const archive = new MonitorDebugStore((event, details) =>
        this.logger.debug(`${event} ${JSON.stringify(details)}`),
      );
      if (await archive.initialize()) this.monitorDebug = archive;
    }
    // Fail fast when the default backend is missing or too old — before we
    // take the Host discovery file from anyone. Secondary backends are
    // best-effort: a failure marks them unavailable and startup continues.
    // 既定バックエンドが存在しない・古すぎる場合は、誰かから Host ディスカバリーファイルを
    // 奪う前に即座に失敗させる。副バックエンドはベストエフォートで、失敗したら
    // unavailable として記録し、起動は続行する。
    await this.registry.preflight((message) => this.logger.warn(message));

    // 【補足】メモリ機能の API ベース URL は Realtime エンドポイントから導出する。
    // 導出できなくても起動は続け、警告だけ出す（メモリ機能だけが使えなくなる）。
    let memoryBaseUrl = '';
    try {
      memoryBaseUrl = deriveMemoryBaseUrl(this.config.realtime.endpoint);
    } catch {
      this.logger.warn(
        'Memory default endpoint unavailable; check realtimeEndpoint or QWEN_LIVE_REALTIME_ENDPOINT.',
      );
    }
    this.memory = new MemoryService({
      config: this.config.memory,
      dataDir: this.config.dataDir,
      connection: {
        baseUrl: memoryBaseUrl,
        apiKey: this.config.realtime.apiKey,
      },
      log: (event, details) =>
        this.logger.debug(`${event} ${JSON.stringify(details ?? {})}`),
      onChange: () => this.coordinator?.refreshMemoryState(),
    });

    // 【補足】LiveHostCoordinator は Host（音声入出力を担うクライアントアプリ）との WebSocket
    // プロトコルを扱う。ここでは UI 言語・メモリ設定・画面選択・サブエージェント一覧など、
    // Host の UI から読み書きされる状態のコールバックを渡している。
    // onScreenDisplayChange / onLanguageAction は選択値を dataDir 配下に永続化する。
    // onMemoryAction のエラーは、ユーザー向けの翻訳済みメッセージ（liveMessage）に変換してから投げ直す。
    // `this.memory!` の `!` は非 null アサーション（ここでは直前で代入済みなので undefined でないと宣言する）。
    const coordinator = new LiveHostCoordinator({
      daemonInstanceNonce: this.instanceNonce,
      daemonShutdownV1: true,
      getUiLanguage: () => ({ language: this.config.language ?? 'en' }),
      getSubagents: () => this.session?.getSubagentsSnapshot(),
      subagentsControlV1: true,
      onScreenDisplayChange: (screenDisplayId) => {
        this.config.visualInput.screenDisplayId =
          persistScreenDisplayPreference(this.config.dataDir, screenDisplayId);
      },
      onLanguageAction: (language) => {
        this.config.language = persistLanguagePreference(
          this.config.dataDir,
          language,
        );
        return { language: this.config.language };
      },
      getMemoryState: () => this.memory!.state(),
      onMemoryAction: (action) => {
        try {
          this.memory!.applyAction(action);
        } catch (error) {
          if (error instanceof MemoryStoreError)
            throw new Error(liveMessage(error.messageKey));
          if (
            error instanceof Error &&
            error.message.startsWith('qwen-live-ui:')
          )
            throw error;
          throw new Error(liveMessage('memoryUI.updateFailed'));
        }
        this.session?.syncMemorySettings();
        return this.memory!.state();
      },
      visualInput: {
        source: this.config.visualInput.source,
        mode: this.config.visualInput.mode,
        screenDisplayId: this.config.visualInput.screenDisplayId ?? 'primary',
        fps: this.config.visualInput.fps,
        cameraWidth: this.config.visualInput.cameraResolution.width,
        cameraHeight: this.config.visualInput.cameraResolution.height,
        ...(this.config.visualInput.cameraSnapshotResolution === 'native'
          ? {}
          : {
              cameraSnapshotWidth:
                this.config.visualInput.cameraSnapshotResolution.width,
              cameraSnapshotHeight:
                this.config.visualInput.cameraSnapshotResolution.height,
            }),
        liveWidth: this.config.visualInput.liveResolution.width,
        liveHeight: this.config.visualInput.liveResolution.height,
        ...(this.config.visualInput.snapshotResolution === 'native'
          ? {}
          : {
              snapshotWidth: this.config.visualInput.snapshotResolution.width,
              snapshotHeight: this.config.visualInput.snapshotResolution.height,
            }),
      },
      logger: this.logger,
      ...(this.config.shortcut ? { shortcut: this.config.shortcut } : {}),
      getProviderReadiness: () =>
        this.config.realtime.apiKey
          ? { state: 'ready' }
          : {
              state: 'unavailable',
              blocker: 'provider_config',
              message: liveMessage('runtime.apiKeyMissing'),
            },
    });
    this.coordinator = coordinator;
    // The ported coordinator fails closed until the Appshot delivery channel
    // is verified (in qwen serve that channel is a separate reverse-RPC hop
    // booted lazily). Here the channel is the in-process visual capture call,
    // verified by construction.
    // 移植元のコーディネーターは、Appshot（画面キャプチャ）の配送経路が検証されるまで
    // 安全側に倒して拒否する（qwen serve ではその経路が遅延起動される別の逆方向 RPC ホップのため）。
    // ここでの経路はプロセス内の視覚キャプチャ呼び出しなので、構造上すでに検証済みとみなせる。
    coordinator.setAppshotReadiness({ state: 'ready' });

    // 【補足】セッションログは <dataDir>/sessions/live-<時刻>-<nonce 先頭>.* に書かれる。
    const log = new SessionLog({
      directory: join(this.config.dataDir, 'sessions'),
      liveSessionId: `live-${Date.now()}-${this.instanceNonce.slice(0, 8)}`,
    });
    this.log = log;

    // 【補足】LiveSession は Realtime 音声モデルとの通信と、バックエンド（コーディングエージェント）
    // へのツール呼び出し委譲を統括するオーケストレーター（orchestrator/live-session.ts）。
    const session = new LiveSession({
      host: coordinator,
      registry: this.registry,
      realtime: {
        endpoint: this.config.realtime.endpoint,
        apiKey: this.config.realtime.apiKey,
        model: this.config.realtime.model,
        ...(this.config.realtime.voice
          ? { voice: this.config.realtime.voice }
          : {}),
      },
      proactive: this.config.proactive,
      monitorDebug: this.monitorDebug,
      memory: this.memory,
      log,
      logger: this.logger,
      onSubagentsChanged: () => coordinator.refreshSubagentsState(),
    });
    this.session = session;

    // 【補足】Host から届くイベント（通話開始/終了、音声・画像入力、再生状態など）を LiveSession に転送する。
    coordinator.setHandlers({
      onStart: (call) => session.start(call),
      onStop: (call) => session.stop(call),
      onInputAudio: (call) => session.pushAudio(call),
      onInputImage: (call) => session.pushImage(call),
      onVisualSettings: (call) => session.setVisualSettings(call),
      onPlaybackStarted: (call) => session.playbackStarted(call),
      onPlaybackCompleted: (call) => session.playbackCompleted(call),
      onOutputMuted: (call) => session.outputMuted(call),
    });

    const port = await this.listen();
    const url = `http://127.0.0.1:${port}`;

    await this.publishDiscovery(url);

    // The single machine-readable stdout line; harnesses parse the port
    // from it (same pattern as `qwen serve`).
    // 機械可読な stdout 出力はこの 1 行だけ。テストハーネス等はここからポート番号を解析する
    // （`qwen serve` と同じ方式）。
    process.stdout.write(`qwen-live listening on ${url}\n`);
    this.logger.debug(
      `configuration ${JSON.stringify({
        model: this.config.realtime.model,
        visualInput: this.config.visualInput,
        proactive: this.config.proactive,
        backends: this.config.backends.map((backend) => backend.name),
        sessionLog: log.filePath,
      })}`,
    );
    this.logger.info(
      `host endpoint ready at ${url}${HOST_WS_PATH} (protocol v${LIVE_HOST_PROTOCOL_VERSION})`,
    );
    return { port, url };
  }

  // 【補足】停止処理。`??=` は「左辺が null/undefined のときだけ代入」する演算子で、
  // 2 回目以降の呼び出しは実行中（または完了済み）の同じ Promise を返す。
  // 失敗時は stopPromise を undefined に戻し、次の stop() で再試行できるようにする。
  stop(): Promise<void> {
    this.stopPromise ??= this.finishStop().catch((error: unknown) => {
      this.stopPromise = undefined;
      throw error;
    });
    return this.stopPromise;
  }

  // 【補足】プロセス終了直前（index.ts の SIGINT/SIGTERM ハンドラー）から呼ばれる停止処理。
  // 通常の stop() は後片付けに失敗するとディスカバリーファイルを残す（Host が Quit を再試行できるように）が、
  // プロセスが終了する場合は再試行を受けられないので、自分のディスカバリー登録だけは必ず消しに行く。
  async stopForProcessExit(): Promise<void> {
    const errors: unknown[] = [];
    try {
      await this.stop();
    } catch (error) {
      errors.push(error);
    }
    // An exiting process cannot serve a Quit retry. Only release our own lease.
    // 終了するプロセスは Quit の再試行に応えられない。自分自身の所有権（リース）だけを解放する。
    try {
      await this.removeDiscovery();
    } catch (error) {
      this.logCleanupFailure('discovery', error);
      errors.push(error);
    }
    if (errors.length)
      throw new AggregateError(errors, 'Live shutdown cleanup failed.');
  }

  // 【補足】自分が公開したディスカバリーファイルを削除する。removeLiveDiscoveryFile は pid と nonce が
  // 一致する場合のみ削除する（他のデーモンの登録を消さない）。
  private async removeDiscovery(): Promise<void> {
    if (!this.discoveryPublished) return;
    await removeLiveDiscoveryFile(this.config.discoveryDir, {
      pid: process.pid,
      instanceNonce: this.instanceNonce,
    });
    this.discoveryPublished = false;
    this.pendingCleanup?.delete('discovery');
  }

  // 【補足】後片付け失敗をログに出す。ログに秘密情報が漏れないよう、次の処理を行う:
  // 1. 秘密値の一覧を作る（Bearer トークン、Realtime API キー、メモリ用 API キー、qwen-code バックエンドの
  //    token、ACP バックエンドの env のうち key/token/secret/password/authorization を名前に含むもの）。
  //    長い順に並べるのは、短い秘密が長い秘密の一部だった場合に置換が中途半端にならないようにするため。
  // 2. エラーの cause チェーンと AggregateError の内訳を幅優先でたどる（最大 8 件、循環は seen で防止）。
  // 3. URL・Authorization ヘッダー値・改行を伏せ字/空白化し、秘密値を [redacted] に置換、
  //    ANSI 制御文字をエスケープして 512 文字に切り詰める。
  private logCleanupFailure(name: string, error: unknown): void {
    const secrets = [
      this.token,
      this.config.realtime.apiKey,
      process.env[this.config.memory.updater.apiKeyEnv],
      process.env[this.config.memory.observer.apiKeyEnv],
      ...this.config.backends.flatMap((backend) =>
        backend.kind === 'qwen-code'
          ? [backend.token]
          : Object.entries(backend.env)
              .filter(([key]) =>
                /key|token|secret|password|authorization/iu.test(key),
              )
              .map(([, value]) => value),
      ),
    ]
      .filter((value): value is string => Boolean(value))
      .sort((left, right) => right.length - left.length);
    const causes: unknown[] = [error];
    const seen = new Set<unknown>();
    const messages: string[] = [];
    while (causes.length && messages.length < 8) {
      const cause = causes.shift();
      if (seen.has(cause)) continue;
      seen.add(cause);
      let message =
        cause instanceof Error
          ? cause.message
          : typeof cause === 'string'
            ? cause
            : 'Unknown cleanup failure';
      message = message
        .replace(/\b(?:https?|wss?):\/\/[^\s<>"']+/giu, '[URL omitted]')
        .replace(
          /\b(?:Bearer|Basic)\s+[^\s"',;]+/giu,
          '[redacted authorization]',
        )
        .replace(/[\r\n\t]/gu, ' ');
      for (const secret of secrets)
        message = message.split(secret).join('[redacted]');
      messages.push(escapeAnsiCtrlCodes(message).slice(0, 512));
      if (cause instanceof Error && cause.cause !== undefined)
        causes.push(cause.cause);
      if (cause instanceof AggregateError)
        causes.push(...cause.errors.slice(0, 8));
    }
    this.logger.warn(
      `cleanup of '${name}' failed: ${messages.join('; ').slice(0, 2048)}`,
    );
  }

  // 【補足】リソースの後片付け。順序:
  // 1. session と coordinator を並列に破棄（通話と Host 接続を先に止める）
  // 2. すべてのバックエンドアダプタを並列に close（ACP 子プロセス停止など）
  // 3. memory → monitor debug archive → log → discovery を順に処理
  //    ただし、それまでにエラーがあれば discovery は削除しない（Host が Quit を再試行できるように残す）
  // 成功した項目は pendingCleanup から削除されるので、再試行時は失敗した項目だけが再実行される。
  // 呼び出し元は finishStop()（stop() 経由）と serveQuit()。
  private stopResources(): Promise<void> {
    this.stopping = true;
    this.pendingCleanup ??= new Map<string, () => unknown>([
      ['session', () => this.session?.dispose()],
      ['coordinator', () => this.coordinator?.dispose()],
      ...this.registry
        .all()
        .map(({ adaptor }): [string, () => unknown] => [
          `backend:${adaptor.name}`,
          () => adaptor.close(),
        ]),
      ['memory', () => this.memory?.close()],
      ['monitor debug archive', () => this.monitorDebug?.flush()],
      ['log', () => this.log?.close()],
      ['discovery', () => this.removeDiscovery()],
    ]);
    const pending = this.pendingCleanup;
    this.resourcesStopPromise ??= (async () => {
      const errors: unknown[] = [];
      const clean = async (
        name: string,
        dispose: () => unknown,
      ): Promise<void> => {
        try {
          await dispose();
          pending.delete(name);
        } catch (error) {
          this.logCleanupFailure(name, error);
          errors.push(error);
        }
      };
      await Promise.all(
        ['session', 'coordinator'].map((name) => {
          const dispose = pending.get(name);
          return dispose ? clean(name, dispose) : undefined;
        }),
      );
      await Promise.all(
        [...pending]
          .filter(([name]) => name.startsWith('backend:'))
          .map(([name, dispose]) => clean(name, dispose)),
      );
      for (const [name, dispose] of pending) {
        if (
          name === 'session' ||
          name === 'coordinator' ||
          name.startsWith('backend:')
        )
          continue;
        if (name === 'discovery' && errors.length) continue;
        await clean(name, dispose);
      }
      if (errors.length)
        throw new AggregateError(errors, 'Live shutdown cleanup failed.');
    })().catch((error: unknown) => {
      this.resourcesStopPromise = undefined;
      throw error;
    });
    return this.resourcesStopPromise;
  }

  private async finishStop(): Promise<void> {
    await this.stopResources();
    await this.closeTransports();
  }

  // 【補足】WebSocket サーバーと HTTP サーバーを閉じる。コールバック形式の close() を
  // new Promise で包んで await できるようにしている（Promise 化の定番パターン）。
  private async closeTransports(): Promise<void> {
    // Graceful close waits on the peer; shutdown must not. Any client still
    // attached (or attached between dispose() and here) is torn down hard.
    // 正常なクローズは相手の応答を待つが、シャットダウンは待ってはならない。
    // まだ接続中の（または dispose() からここまでの間に接続した）クライアントは強制切断する。
    if (this.wss) {
      for (const client of this.wss.clients) {
        client.terminate();
      }
    }
    await new Promise<void>((resolve) => {
      if (!this.wss) {
        resolve();
        return;
      }
      this.wss.close(() => {
        resolve();
      });
    });
    await new Promise<void>((resolve) => {
      if (!this.server) {
        resolve();
        return;
      }
      this.server.close(() => {
        resolve();
      });
    });
  }

  // -- internals ------------------------------------------------------------
  // -- 内部処理 ----------------------------------------------------------------

  // 【補足】HTTP リクエストのルーティング。ステータスコードの意味:
  // - 401: Bearer トークン不一致（または Origin ヘッダー付き＝ブラウザからの要求）
  // - 409: トークンは正しいが nonce が別インスタンスのもの（古い Host からの要求など）
  // - 503: 停止処理中（Quit 以外のリクエストを拒否）
  // - 404: 未知のルート。ただし GET /live/setup* は認証失敗時に 401 を返す
  // Quit だけは stopping 中でも受け付ける（失敗した後片付けの再試行のため）。
  // `void this.serveQuit(res)` の void は「Promise を待たない（意図的に投げっぱなし）」ことを明示する書き方。
  private handleRequest(
    req: IncomingMessage,
    res: import('node:http').ServerResponse,
  ): void {
    const url = (req.url ?? '').split('?', 1)[0];
    const route = `${req.method} ${url}`;
    if (route === 'POST /live/quit') {
      if (!this.authorize(req)) {
        res.writeHead(401).end();
        return;
      }
      if (!this.authorizeInstance(req)) {
        res.writeHead(409).end();
        return;
      }
      void this.serveQuit(res);
      return;
    }
    if (this.stopping) {
      res.writeHead(503).end();
      return;
    }
    if (route === 'POST /live/subagents') {
      if (!this.authorize(req)) {
        res.writeHead(401).end();
        return;
      }
      if (!this.authorizeInstance(req)) {
        res.writeHead(409).end();
        return;
      }
      void this.serveSubagents(req, res);
      return;
    }
    if (
      (route === 'GET /live/setup' ||
        route === 'POST /live/setup/install' ||
        route === 'POST /live/setup/launch') &&
      this.authorize(req)
    ) {
      void this.serveSetup(route, res);
      return;
    }
    if (route === 'GET /healthz') {
      res.statusCode = 200;
      res.end('ok');
      return;
    }
    res.statusCode = route.startsWith('GET /live/setup') ? 401 : 404;
    res.end();
  }

  // 【補足】POST /live/subagents: Host からのサブエージェント管理要求を処理する。
  // 1. Content-Type が application/json でなければ 415
  // 2. 本文を最大 MAX_SUBAGENTS_REQUEST_BYTES まで、10 秒のタイムアウト付きで読み込む（超過は 413）
  // 3. JSON として解析し、parseSubagentsControlRequest（subagents/types.ts）で検証（不正なら 400）
  // 4. LiveSession.handleSubagentsRequest に委譲し、結果も検証してから 200 で返す（失敗は 500）
  private async serveSubagents(
    req: IncomingMessage,
    res: import('node:http').ServerResponse,
  ): Promise<void> {
    const reply = (status: number, result: SubagentsControlResult) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(result));
    };
    if (req.headers['content-type']?.split(';', 1)[0] !== 'application/json') {
      reply(415, { type: 'error', code: 'invalid_request' });
      req.resume();
      return;
    }
    // 【補足】ストリームとして届く本文を Promise で待つ。finish() は一度しか resolve しないようにガードし、
    // タイムアウト時は undefined で終わらせて接続を破棄する。timer.unref() は、このタイマーだけが
    // 残っていてもプロセス終了を妨げないようにする Node.js の指定。
    const encoded = await new Promise<string | undefined>((resolve) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      let finished = false;
      const finish = (value?: string) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => {
        finish();
        req.destroy();
      }, 10_000);
      timer.unref();
      req.on('data', (chunk: Buffer) => {
        if (finished) return;
        bytes += chunk.length;
        if (bytes > MAX_SUBAGENTS_REQUEST_BYTES) {
          reply(413, { type: 'error', code: 'invalid_request' });
          finish();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => finish(Buffer.concat(chunks).toString('utf8')));
      req.on('error', () => finish());
      req.on('aborted', () => finish());
    });
    if (encoded === undefined || res.destroyed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(encoded);
    } catch {
      reply(400, { type: 'error', code: 'invalid_request' });
      return;
    }
    const action = parseSubagentsControlRequest(parsed);
    if (!action) {
      reply(400, { type: 'error', code: 'invalid_request' });
      return;
    }
    if (this.stopping || !this.session) {
      reply(503, { type: 'error', code: 'unavailable' });
      return;
    }
    try {
      const result = parseSubagentsControlResult(
        await this.session.handleSubagentsRequest(action),
      );
      if (!result) throw new Error('Invalid subagent management result');
      reply(200, result);
    } catch {
      reply(500, { type: 'error', code: 'action_failed' });
    }
  }

  // 【補足】POST /live/quit: Host の「終了」操作。先にリソースを片付けて 200（stopped と nonce）を返し、
  // その後で HTTP サーバーなどのトランスポートを閉じる。片付けに失敗したら 500 を返し、
  // ディスカバリーファイルを残したまま Host からの再試行を待つ。
  private async serveQuit(
    res: import('node:http').ServerResponse,
  ): Promise<void> {
    try {
      await this.stopResources();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ stopped: true, instanceNonce: this.instanceNonce }),
      );
    } catch {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Live shutdown cleanup failed.' }));
      this.logger.error('Live shutdown cleanup failed; retry Quit.');
      return;
    }
    // Close the listener after replying; server.close otherwise waits on
    // the very HTTP request that is awaiting its shutdown acknowledgement.
    // 応答を返した後でリスナーを閉じる。そうしないと server.close() が、
    // 停止の確認応答を待っているまさにこの HTTP リクエストの完了を待ち続けてしまう。
    void this.stop().catch(() =>
      this.logger.error('Live shutdown cleanup failed; retry Quit.'),
    );
  }

  // 【補足】Host アプリ（Qwen Live Host.app）の導入状態確認・インストール・起動を LiveHostInstaller
  // （host/live-host-installer.ts）に委譲し、その状態を JSON で返す。
  private async serveSetup(
    route: string,
    res: import('node:http').ServerResponse,
  ): Promise<void> {
    const status =
      route === 'GET /live/setup'
        ? await this.installer.refresh()
        : route === 'POST /live/setup/install'
          ? // force=true is the recovery path: a corrupted-but-present
            // installation (bad Info.plist, revoked notarization) would
            // otherwise permanently fail inspection while the status still
            // says retryable. Force re-downloads and re-verifies.
            // force=true は復旧用の経路: 壊れているが存在はするインストール（不正な Info.plist、
            // 取り消された公証）は、ステータスが再試行可能と言っていても検査に永遠に失敗し続ける。
            // force で再ダウンロードと再検証を行う。
            await this.installer.ensureInstalled(true)
          : await this.installer.launch();
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(status));
  }

  // 【補足】Bearer トークン認証。timingSafeEqual は比較時間が内容に依存しない比較で、
  // タイミング攻撃（何文字目まで一致したかを応答時間から推測する攻撃）を防ぐ。
  // 長さが違うと timingSafeEqual が例外を投げるため、先に長さを比較している。
  private authorize(req: IncomingMessage): boolean {
    // CSRF wall: a browser context always sends Origin; the Host never does.
    // CSRF 対策の壁: ブラウザからのリクエストは必ず Origin ヘッダーを送るが、Host は決して送らない。
    if (req.headers['origin'] !== undefined) return false;
    const auth = req.headers['authorization'];
    if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) return false;
    const presented = Buffer.from(auth.slice('Bearer '.length));
    const expected = Buffer.from(this.token);
    return (
      presented.length === expected.length &&
      timingSafeEqual(presented, expected)
    );
  }

  // 【補足】x-qwen-live-nonce ヘッダーがこのインスタンスの nonce と一致するかを確認する。
  private authorizeInstance(req: IncomingMessage): boolean {
    const nonce = req.headers['x-qwen-live-nonce'];
    const presented = Buffer.from(typeof nonce === 'string' ? nonce : '');
    const expected = Buffer.from(this.instanceNonce);
    return (
      presented.length === expected.length &&
      timingSafeEqual(presented, expected)
    );
  }

  // 【補足】127.0.0.1（ループバックのみ）で HTTP サーバーを起動する。WebSocket は noServer モードで作り、
  // HTTP の 'upgrade' イベントでパス・認証を確認してから手動でハンドシェイクする。
  // 接続した WebSocket は coordinator.attachHost() に渡される。
  // config.port が 0 なら OS が空きポートを選び、実際のポート番号を server.address() から取得して返す。
  private listen(): Promise<number> {
    const server = createServer((req, res) => {
      this.handleRequest(req, res);
    });
    this.server = server;
    const wss = new WebSocketServer({ noServer: true });
    this.wss = wss;

    server.on('upgrade', (req, socket, head) => {
      // A Host redialing its cached discovery URL during shutdown must not
      // re-register — stop() would then wait on the fresh lease forever.
      // シャットダウン中に、キャッシュしたディスカバリー URL へ再接続してきた Host を再登録させてはならない。
      // そうすると stop() がその新しいリース（接続）を永遠に待つことになる。
      if (this.stopping) {
        socket.destroy();
        return;
      }
      const path = (req.url ?? '').split('?', 1)[0];
      if (path !== HOST_WS_PATH) {
        socket.destroy();
        return;
      }
      if (!this.authorize(req)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
        const nonce = req.headers['x-qwen-live-nonce'];
        this.coordinator?.attachHost(
          ws,
          typeof nonce === 'string' ? nonce : undefined,
        );
      });
    });

    return new Promise<number>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.config.port, '127.0.0.1', () => {
        const address = server.address();
        if (address === null || typeof address === 'string') {
          reject(new Error('could not determine the listening port'));
          return;
        }
        resolve(address.port);
      });
    });
  }

  // 【補足】ディスカバリーファイル（<discoveryDir>/live/daemon.json）を公開する。
  // 1. まず普通に書き込む（host/discovery.ts の writeLiveDiscoveryFile）
  // 2. 生きている別の所有者がいれば LiveDiscoveryOwnerActiveError → ユーザー向けメッセージで起動失敗
  // 3. それ以外のエラー（典型的には死んだ所有者の古いレコードが残っている場合の LiveDiscoveryStateError）
  //    なら handoffLiveDiscoveryOwner で古いレコードを回収（削除）してから再度書き込む
  private async publishDiscovery(url: string): Promise<void> {
    const record = {
      url,
      token: this.token,
      configPath: resolve(this.config.dataDir, 'config.json'),
      protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
      pid: process.pid,
      instanceNonce: this.instanceNonce,
    };
    try {
      await writeLiveDiscoveryFile(this.config.discoveryDir, record);
      this.discoveryPublished = true;
      return;
    } catch (error) {
      if (!(error instanceof LiveDiscoveryOwnerActiveError)) {
        // A dead owner's record can be reclaimed through the handoff path.
        // The handoff's commitOwner must not touch the discovery file: the
        // handoff holds the directory lock (a nested write would deadlock)
        // and its confirm step expects the stale record to still be there.
        // Publish the new record after the reclaim completes — the same
        // contract qwen serve's wiring follows.
        // 死んだ所有者のレコードはハンドオフ経路で回収できる。ハンドオフの commitOwner は
        // ディスカバリーファイルに触れてはならない: ハンドオフ中はディレクトリロックを保持しており
        // （入れ子の書き込みはデッドロックする）、その確認ステップは古いレコードがまだ存在することを期待している。
        // 新しいレコードは回収が完了した後で公開する — qwen serve の配線と同じ約束事。
        await handoffLiveDiscoveryOwner(
          this.config.discoveryDir,
          { pid: process.pid, instanceNonce: this.instanceNonce },
          async () => undefined,
          { waitForHandoffGrace: false },
        );
        await writeLiveDiscoveryFile(this.config.discoveryDir, record);
        this.discoveryPublished = true;
        return;
      }
      throw new Error(
        `Another Live daemon (pid ${error.ownerPid}) already owns the Host ` +
          'discovery file — most likely qwen serve with its built-in Live ' +
          'Voice enabled. Stop it (or disable its Live integration) and ' +
          'start qwen-live again.',
      );
    }
  }
}
