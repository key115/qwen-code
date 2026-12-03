/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * e2e harness for the standalone `qwen-live` daemon (packages/qwen-live).
 *
 * Everything here talks to real subprocesses over real network/file
 * boundaries — no package sources are imported:
 *   - `spawnQwenLive` boots `node packages/qwen-live/dist/index.js` with a
 *     hermetic env (tmp data/discovery dirs, fake DashScope endpoint, a real
 *     `qwen serve` URL) and parses the single machine-readable stdout line,
 *     following the `_daemon-harness.spawnDaemon` pattern.
 *   - `FakeHost` speaks Host protocol v9 against the daemon's `/live/host`
 *     WebSocket: discovery-file lookup, Bearer token + `x-qwen-live-nonce`
 *     headers, `host.hello`, auto `host.pong`, auto success replies to
 *     `host.capture_visual`, `host.action`, binary input
 *     audio frames (8-byte BigUInt64BE epoch prefix + PCM16), and records
 *     `host.welcome`/`host.state` plus raw output PCM frames.
 *   - `bootLiveStack` assembles the full fixture: tmp workspace + HOME, a
 *     fake OpenAI model endpoint, a real `qwen serve`, a fake DashScope
 *     realtime server, the qwen-live daemon, and a connected FakeHost.
 *   - `waitForLiveLogEvents` reads the daemon's append-only session JSONL
 *     (`<dataDir>/sessions/*.jsonl`) as a synchronization point for
 *     daemon-internal happenings (e.g. "the backend turn_complete event
 *     reached the orchestrator") that have no other observable edge.
 *
 * 日本語
 * 単独で動く `qwen-live` デーモン（packages/qwen-live）用の E2E テストハーネス。
 *
 * ここにあるものはすべて、本物のネットワーク・ファイル境界越しに本物の子プロセスと
 * やり取りする（パッケージのソースは一切 import しない）:
 *   - `spawnQwenLive`: 外部から隔離された環境変数（一時的な data/discovery ディレクトリ、
 *     偽の DashScope エンドポイント、本物の `qwen serve` の URL）で
 *     `node packages/qwen-live/dist/index.js` を起動し、標準出力に出る機械可読な 1 行を
 *     解析してポート番号を得る。`_daemon-harness.spawnDaemon` と同じ方式。
 *   - `FakeHost`: デーモンの `/live/host` WebSocket に対して Host プロトコル v9 を話す偽ホスト。
 *     discovery ファイルの読み取り、Bearer トークンと `x-qwen-live-nonce` ヘッダー、
 *     `host.hello` 送信、`host.pong` の自動応答、`host.capture_visual`・`host.action` への
 *     自動成功応答、バイナリの入力音声フレーム（8 バイトの BigUInt64BE エポック接頭辞 + PCM16）
 *     の送信を行い、`host.welcome`/`host.state` と出力音声の生 PCM フレームを記録する。
 *   - `bootLiveStack`: 一式のテスト環境を組み立てる。一時ワークスペースと HOME、偽の
 *     OpenAI モデルエンドポイント、本物の `qwen serve`、偽の DashScope リアルタイムサーバー、
 *     qwen-live デーモン、接続済みの FakeHost。
 *   - `waitForLiveLogEvents`: デーモンの追記専用セッションログ JSONL
 *     （`<dataDir>/sessions/*.jsonl`）を読み、外から観測できる手がかりが他に無い
 *     デーモン内部の出来事（例: 「バックエンドの turn_complete イベントがオーケストレーターに
 *     届いた」）を待つための同期ポイントとして使う。
 *
 * 【補足】このファイルの役割: qwen-live-m1〜m4 の各 *.test.ts（音声対話デーモンの E2E テスト）が
 * 共通で使う起動・接続・待機の道具箱。全体像は次のとおり:
 *   FakeHost（デスクトップアプリ役）⇄ WebSocket ⇄ qwen-live デーモン ⇄ 偽 DashScope（音声 LLM 役）
 *                                                   ⇓ HTTP
 *                                              qwen serve（本物の CLI サーバー）⇄ 偽 OpenAI（テキスト LLM 役）
 * テストは偽 DashScope からイベント（ツール呼び出し等）を流し込み、FakeHost が受け取る状態や
 * qwen serve 側に届いたリクエストを検証する。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import {
  sleep,
  spawnDaemon,
  type SpawnedDaemon,
} from './cli/_daemon-harness.js';
import {
  startFakeDashScopeServer,
  type FakeDashScopeServer,
} from './fake-dashscope-server.js';
import {
  startFakeOpenAIServer,
  type FakeOpenAIHandler,
  type FakeOpenAIServer,
} from './fake-openai-server.js';

type JsonObject = Record<string, unknown>;

// 【補足】ESM では CommonJS の __dirname が無いので、import.meta.url（このファイルの URL）から自作する。
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const QWEN_LIVE_BIN = path.resolve(
  __dirname,
  '../packages/qwen-live/dist/index.js',
);

export const QWEN_LIVE_REALTIME_MODEL = 'fake-omni-realtime';
export const QWEN_LIVE_API_KEY = 'sk-test';
const SERVE_TOKEN = 'qwen-live-e2e-token';
const LIVE_LISTENING_RE = /qwen-live listening on http:\/\/127\.0\.0\.1:(\d+)/;
const DISPOSE_GRACE_MS = 10_000;
const LIVE_HOST_BUNDLE_ID = 'com.alibaba.qwen-code.live-host';
const LIVE_HOST_PROTOCOL_VERSION = 9;
const LIVE_INPUT_AUDIO_EPOCH_BYTES = 8;
const LIVE_OUTPUT_AUDIO_HEADER_BYTES = 16;
// 【補足】上の定数群: LIVE_LISTENING_RE はデーモンが起動完了時に標準出力へ出す行からポートを
// 取り出す正規表現。DISPOSE_GRACE_MS は終了要求（SIGTERM）後に強制終了（SIGKILL）するまでの猶予。
// 音声フレームは入力（ホスト→デーモン）が先頭 8 バイトのエポック、出力（デーモン→ホスト）が
// 先頭 16 バイトのヘッダーを持ち、その後ろが PCM16（16bit リニア PCM）の音声データ。

// -- small async utilities ----------------------------------------------------
// -- 小さな非同期ユーティリティ ----------------------------------------------------

// 【補足】Deferred: 外から resolve/reject できる Promise の組。Java の CompletableFuture に近い使い方
// （「あとで誰かが complete する」待ち合わせ）をするための型。

export interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

// 【補足】`let resolve!:` の `!` は「代入前に使っていない」とコンパイラに伝える明確な代入アサーション。
// Promise のコンストラクタ内のコールバックは同期実行されるので、return 時点で必ず代入済みになる。
export function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// 【補足】promise と「timeoutMs 後に reject するタイマー」を競争（Promise.race）させ、先に決着した方を返す。
// label はタイムアウト時のエラーメッセージに入る「何を待っていたか」。finally でタイマーを必ず解除し、
// プロセス終了を妨げる残留タイマーを作らない。
export function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`timed out after ${timeoutMs}ms waiting for ${label}`));
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  }) as Promise<T>;
}

// -- discovery ---------------------------------------------------------------
// -- discovery（デーモン発見用ファイル）---------------------------------------
// 【補足】qwen-live デーモンは起動すると <discoveryDir>/live/daemon.json に接続先 URL・トークン・
// プロトコル版・PID・インスタンス固有のノンス（nonce）を書き出す。ホスト（デスクトップアプリ）は
// このファイルを読んで接続先を見つける。下の型と関数はその読み取りを担う。

export interface LiveDiscoveryRecordShape {
  url: string;
  token?: string;
  protocolVersion: number;
  pid: number;
  instanceNonce: string;
}

export function liveDiscoveryPath(discoveryDir: string): string {
  return path.join(discoveryDir, 'live', 'daemon.json');
}

export async function readLiveDiscovery(
  discoveryDir: string,
): Promise<LiveDiscoveryRecordShape> {
  const raw = await readFile(liveDiscoveryPath(discoveryDir), 'utf8');
  return JSON.parse(raw) as LiveDiscoveryRecordShape;
}

// -- qwen-live daemon process --------------------------------------------------
// -- qwen-live デーモンプロセス --------------------------------------------------

// 【補足】spawnQwenLive の起動オプション。ほぼすべてがデーモンの環境変数に変換される。
// serveUrl/serveToken: 委譲先の `qwen serve` の URL と認証トークン。
// realtimeEndpoint: 音声リアルタイム API（DashScope）の接続先。テストでは偽サーバー。
// dataDir: セッションログ等の保存先。discoveryDir: daemon.json の書き出し先。
export interface SpawnQwenLiveOptions {
  serveUrl?: string;
  serveToken?: string;
  /**
   * Backends JSON (QWEN_LIVE_BACKENDS). When set it replaces the implicit
   * qwen-code serve backend entirely.
   *
   * 日本語
   * バックエンド定義の JSON（環境変数 QWEN_LIVE_BACKENDS）。指定すると、暗黙の
   * qwen-code serve バックエンド（serveUrl/serveToken）を完全に置き換える。
   * 【補足】ACP バックエンドを複数登録する m4 系テスト（qwen-live-m4-acp-*.test.ts）で使う。
   */
  backends?: string;
  realtimeEndpoint: string;
  dataDir: string;
  discoveryDir: string;
  /** Default workspace cwd for handoff-created sessions (QWEN_LIVE_CWD). （作業の引き渡し（handoff）で作られるセッションの既定の作業ディレクトリ。QWEN_LIVE_CWD） */
  cwd: string;
  apiKey?: string;
  model?: string;
  bootTimeoutMs?: number;
  env?: Record<string, string>;
}

export interface SpawnedQwenLive {
  proc: ChildProcess;
  port: number;
  url: string;
  stdoutBuf: { value: string };
  stderrBuf: { value: string };
  /** Idempotent. SIGTERM, wait up to 10s, then SIGKILL. （何度呼んでも安全。SIGTERM を送り最大 10 秒待ち、それでも終わらなければ SIGKILL） */
  dispose: () => Promise<void>;
}

// 【補足】qwen-live デーモンを子プロセスとして起動し、待ち受け開始を確認してから返す。
// 手順:
//   1. テスト用の環境変数を組み立てて `node dist/index.js` を spawn する。
//      QWEN_LIVE_PORT='0' は「空いているポートを OS に選ばせる」指定（並列テストでの衝突防止）。
//   2. stdout/stderr を文字列バッファに溜め続ける（失敗時のエラーメッセージに含めるため）。
//   3. stdout に「qwen-live listening on http://127.0.0.1:<port>」が出たらそのポートで resolve。
//      先にプロセスが終了するか、bootTimeoutMs（既定 15 秒）を過ぎたら reject。
//   settled フラグで「resolve/reject は一度だけ」を保証し、cleanup でリスナーとタイマーを外す。
// 呼び出し元: 下の bootLiveStack、および各 qwen-live-m*.test.ts。
export async function spawnQwenLive(
  opts: SpawnQwenLiveOptions,
): Promise<SpawnedQwenLive> {
  const bootTimeoutMs = opts.bootTimeoutMs ?? 15_000;
  const proc = spawn(process.execPath, [QWEN_LIVE_BIN], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      DASHSCOPE_API_KEY: opts.apiKey ?? QWEN_LIVE_API_KEY,
      QWEN_LIVE_REALTIME_ENDPOINT: opts.realtimeEndpoint,
      QWEN_LIVE_REALTIME_MODEL: opts.model ?? QWEN_LIVE_REALTIME_MODEL,
      ...(opts.backends
        ? { QWEN_LIVE_BACKENDS: opts.backends }
        : {
            QWEN_LIVE_SERVE_URL: opts.serveUrl,
            QWEN_SERVER_TOKEN: opts.serveToken,
          }),
      QWEN_LIVE_DATA_DIR: opts.dataDir,
      QWEN_LIVE_DISCOVERY_DIR: opts.discoveryDir,
      QWEN_LIVE_CWD: opts.cwd,
      QWEN_LIVE_PORT: '0',
      ...opts.env,
    },
  });

  const stdoutBuf = { value: '' };
  const stderrBuf = { value: '' };
  proc.stdout?.on('data', (chunk: Buffer) => {
    stdoutBuf.value += chunk.toString();
  });
  proc.stderr?.on('data', (chunk: Buffer) => {
    stderrBuf.value += chunk.toString();
  });

  const port = await new Promise<number>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      proc.stdout?.off('data', onData);
      proc.off('exit', onExit);
      clearTimeout(bootTimer);
    };
    const fail = (error: Error, kill = false) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (kill && proc.exitCode === null) proc.kill('SIGTERM');
      reject(error);
    };
    const bootTimer = setTimeout(() => {
      fail(
        new Error(
          `qwen-live boot timeout after ${bootTimeoutMs}ms:\n` +
            `stdout=${stdoutBuf.value}\nstderr=${stderrBuf.value}`,
        ),
        true,
      );
    }, bootTimeoutMs);
    const onData = () => {
      const match = stdoutBuf.value.match(LIVE_LISTENING_RE);
      if (!match || settled) return;
      settled = true;
      cleanup();
      resolve(Number(match[1]));
    };
    const onExit = (code: number | null) => {
      fail(
        new Error(
          `qwen-live exited with ${code} before listening:\n` +
            `stdout=${stdoutBuf.value}\nstderr=${stderrBuf.value}`,
        ),
      );
    };
    proc.stdout!.on('data', onData);
    proc.once('exit', onExit);
  });

  const dispose = async () => {
    // Signal death leaves exitCode null and sets signalCode instead — both
    // mean the child is already gone and the 'exit' event already fired.
    // シグナルで終了した場合は exitCode が null のままで signalCode が設定される。どちらが
    // 設定されていても子プロセスはもう居らず、'exit' イベントも発火済み（待つと永遠に来ない）。
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    proc.kill('SIGTERM');
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          /* already gone */
          // すでに終了している
        }
        resolve();
      }, DISPOSE_GRACE_MS);
      proc.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  };

  return {
    proc,
    port,
    url: `http://127.0.0.1:${port}`,
    stdoutBuf,
    stderrBuf,
    dispose,
  };
}

// -- fake Host (protocol v9) ---------------------------------------------------
// -- 偽ホスト（Host プロトコル v9）------------------------------------------------
// 【補足】「ホスト」は本来、マイク・スピーカー・画面キャプチャを持つデスクトップアプリ側。
// FakeHost はそれを真似て WebSocket でデーモンに接続し、受信したメッセージを配列に記録する。
// テストは waitFor* メソッドで「特定の状態やメッセージが来るまで」待ってから検証する。

// 【補足】host.welcome / host.state から取り出した状態のスナップショット。
// epoch はデーモン側の世代番号（再接続や再起動で増える）【推測】、status は状態本体。
export interface FakeHostStateEntry {
  type: 'host.welcome' | 'host.state';
  epoch: number;
  status: JsonObject;
}

export interface FakeHostWaitOptions {
  timeoutMs?: number;
  /** Only consider entries at or after this index (default 0). （この添字以降のエントリだけを対象にする。既定 0） */
  fromIndex?: number;
}
// 【補足】fromIndex は「ある操作の後に来たものだけを待つ」ために使う。例: 操作前に
// host.states.length を控えておき、それを fromIndex に渡すと、操作前の古い状態に誤って一致しない。

export class FakeHost {
  /** Every parsed text frame from the daemon, in arrival order. （デーモンから届いたテキストフレームを JSON 解析したもの。到着順） */
  readonly messages: JsonObject[] = [];
  /** host.welcome / host.state frames, normalized. （host.welcome / host.state フレームを共通形式に正規化したもの） */
  readonly states: FakeHostStateEntry[] = [];
  /** Decoded PCM16 payloads from framed daemon output audio. （デーモンの出力音声フレームからヘッダーを除いた PCM16 本体） */
  readonly audioFrames: Buffer[] = [];

  private socket: WebSocket | undefined;
  private readonly emitter = new EventEmitter();
  private readonly hostInstanceNonce = randomUUID();
  private screenshotPath: string | undefined;

  // 【補足】`private readonly discoveryDir` はコンストラクタ引数をそのままフィールドにする
  // TypeScript の省略記法（parameter property）。setMaxListeners(0) は待機者が多数並んでも
  // Node のリスナー数警告を出さないための設定（0 = 無制限）。
  constructor(private readonly discoveryDir: string) {
    this.emitter.setMaxListeners(0);
  }

  /** Read the discovery file, connect, send host.hello, await host.welcome. （discovery ファイルを読み、接続し、host.hello を送り、host.welcome を待つ） */
  // 【補足】受信処理の分岐:
  //   - バイナリ: 出力音声。先頭 16 バイトのヘッダーを捨てて PCM16 を audioFrames に追加。
  //   - テキスト: JSON として解析し messages に追加。ping には pong、capture_visual や action には
  //     成功応答を自動で返す（本物のホストが居なくてもデーモンが止まらないように）。
  //   - welcome/state は states にも記録し、待機中の waitFor* を起こすためイベントを emit する。
  async connect(timeoutMs = 10_000): Promise<void> {
    const record = await readLiveDiscovery(this.discoveryDir);
    const socket = new WebSocket(
      `${record.url.replace(/^http/, 'ws')}/live/host`,
      {
        headers: {
          Authorization: `Bearer ${record.token ?? ''}`,
          'x-qwen-live-nonce': record.instanceNonce,
        },
      },
    );
    this.socket = socket;
    socket.on('message', (data, isBinary) => {
      if (isBinary) {
        const frame = Buffer.isBuffer(data)
          ? Buffer.from(data)
          : Array.isArray(data)
            ? Buffer.concat(data)
            : Buffer.from(data as ArrayBuffer);
        if (frame.byteLength <= LIVE_OUTPUT_AUDIO_HEADER_BYTES) return;
        const pcm16 = Buffer.from(
          frame.subarray(LIVE_OUTPUT_AUDIO_HEADER_BYTES),
        );
        this.audioFrames.push(pcm16);
        this.emitter.emit('audio', pcm16);
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(data));
      } catch {
        return;
      }
      if (typeof parsed !== 'object' || parsed === null) return;
      const message = parsed as JsonObject;
      this.messages.push(message);
      // 【補足】画面キャプチャ要求には、最小の JPEG（SOI/EOI マーカーのみ）と偽のウィンドウ情報、
      // 実在する PNG ファイルのパス（fakeScreenshotPath）で成功応答を返す。
      if (message['type'] === 'host.ping') {
        this.send({ type: 'host.pong', pingId: message['pingId'] });
      } else if (
        message['type'] === 'host.capture_visual' &&
        message['source'] === 'screen'
      ) {
        this.send({
          type: 'host.visual_capture_result',
          requestId: message['requestId'],
          success: true,
          source: 'screen',
          image: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64'),
          width: 1280,
          height: 720,
          appName: 'FakeApp',
          windowTitle: 'Fake Window',
          accessibilityText: 'fake accessibility text',
          screenshotPath: this.fakeScreenshotPath(),
        });
      } else if (
        message['type'] === 'host.welcome' ||
        message['type'] === 'host.state'
      ) {
        const entry: FakeHostStateEntry = {
          type: message['type'],
          epoch: Number(message['epoch']),
          status: (message['status'] ?? {}) as JsonObject,
        };
        this.states.push(entry);
        this.emitter.emit('state', entry);
      }
      this.emitter.emit('message', message);
    });
    socket.on('close', (code, reason) => {
      this.emitter.emit('close', code, String(reason));
    });

    await withTimeout(
      new Promise<void>((resolve, reject) => {
        socket.once('open', () => {
          resolve();
        });
        socket.once('error', reject);
      }),
      timeoutMs,
      'the /live/host WebSocket to open',
    );
    // 【補足】接続直後のハンドシェイク。すべての OS 権限を「許可済み」、自己診断をすべて成功として
    // 申告し、デーモンが通話を始められる状態にする。その後 host.welcome が届くまで待つ。
    this.send({
      type: 'host.hello',
      protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
      hostVersion: '1.0.0-e2e',
      bundleId: LIVE_HOST_BUNDLE_ID,
      instanceNonce: this.hostInstanceNonce,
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
    });
    await this.waitForState((entry) => entry.type === 'host.welcome', {
      timeoutMs,
    });
  }

  // 【補足】ホスト側のボタン操作を模擬する。'toggle' は通話の開始/終了切り替え
  // （startLiveCall から使う）、'new' は新しい会話、'stop' は停止【推測】。
  action(action: 'toggle' | 'new' | 'stop'): void {
    this.send({ type: 'host.action', action });
  }

  /** Input audio frame: 8-byte BigUInt64BE epoch prefix + PCM16 payload. （入力音声フレーム: 先頭 8 バイトにビッグエンディアン符号なし 64bit 整数のエポック + PCM16 本体） */
  // 【補足】epoch には現在の通話のエポック（startLiveCall の戻り値）を入れる。古いエポックの音声は
  // デーモン側で破棄されると考えられる【推測】。
  sendAudio(epoch: number, pcm16: Buffer): void {
    const frame = Buffer.alloc(LIVE_INPUT_AUDIO_EPOCH_BYTES + pcm16.byteLength);
    frame.writeBigUInt64BE(BigInt(epoch), 0);
    pcm16.copy(frame, LIVE_INPUT_AUDIO_EPOCH_BYTES);
    this.socketOrThrow().send(frame, { binary: true });
  }

  // 【補足】predicate を満たす状態が来るまで待つ。
  //   1. まず記録済みの states（fromIndex 以降）を調べ、あれば即座に返す（取りこぼし防止）。
  //   2. 無ければ 'state' イベントを購読し、一致したら resolve。
  //   3. timeoutMs（既定 15 秒）を過ぎたら、直近 8 件の状態をエラーメッセージに含めて reject。
  waitForState(
    predicate: (entry: FakeHostStateEntry) => boolean,
    opts: FakeHostWaitOptions = {},
  ): Promise<FakeHostStateEntry> {
    const fromIndex = opts.fromIndex ?? 0;
    const timeoutMs = opts.timeoutMs ?? 15_000;
    for (let i = Math.max(fromIndex, 0); i < this.states.length; i++) {
      if (predicate(this.states[i])) return Promise.resolve(this.states[i]);
    }
    return new Promise<FakeHostStateEntry>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.emitter.off('state', onState);
      };
      const timer = setTimeout(() => {
        cleanup();
        const recent = this.states
          .slice(-8)
          .map((entry) => `${entry.type}:${String(entry.status['state'])}`)
          .join(', ');
        reject(
          new Error(
            `FakeHost: timed out after ${timeoutMs}ms waiting for a host ` +
              `state (recent: ${recent})`,
          ),
        );
      }, timeoutMs);
      const onState = (entry: FakeHostStateEntry) => {
        if (!predicate(entry)) return;
        cleanup();
        resolve(entry);
      };
      this.emitter.on('state', onState);
    });
  }

  // 【補足】fromIndex 番目の出力音声フレームが届くまで待つ（考え方は waitForState と同じ）。
  // デーモンが LLM の音声応答をホストに中継したことの確認に使う。
  waitForAudioFrame(opts: FakeHostWaitOptions = {}): Promise<Buffer> {
    const fromIndex = opts.fromIndex ?? 0;
    const timeoutMs = opts.timeoutMs ?? 15_000;
    if (this.audioFrames.length > fromIndex) {
      return Promise.resolve(this.audioFrames[fromIndex]);
    }
    return new Promise<Buffer>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.emitter.off('audio', onAudio);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(
          new Error(
            `FakeHost: timed out after ${timeoutMs}ms waiting for an output ` +
              `audio frame (have ${this.audioFrames.length})`,
          ),
        );
      }, timeoutMs);
      const onAudio = () => {
        if (this.audioFrames.length <= fromIndex) return;
        cleanup();
        resolve(this.audioFrames[fromIndex]);
      };
      this.emitter.on('audio', onAudio);
    });
  }

  close(): void {
    try {
      this.socket?.close();
    } catch {
      /* already closed */
      // すでに閉じている
    }
  }

  private send(message: JsonObject): void {
    this.socketOrThrow().send(JSON.stringify(message));
  }

  /** Materialize the PNG handoff asset returned with a visual capture. （画面キャプチャ応答に添える PNG ファイルを実際にディスクへ書き出す。1x1 の PNG を初回だけ作り、以降はそのパスを再利用） */
  private fakeScreenshotPath(): string {
    if (!this.screenshotPath) {
      const file = path.join(this.discoveryDir, 'fake-appshot.png');
      writeFileSync(
        file,
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8' +
            'z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
          'base64',
        ),
      );
      this.screenshotPath = file;
    }
    return this.screenshotPath;
  }

  private socketOrThrow(): WebSocket {
    if (!this.socket) throw new Error('FakeHost is not connected');
    return this.socket;
  }
}

// -- daemon session log (JSONL) ------------------------------------------------
// -- デーモンのセッションログ（JSONL: 1 行 1 JSON）--------------------------------

// 【補足】ログ 1 行分。ts は時刻、seq は通し番号、type はイベント種別（例: 'response.done'）、
// payload はイベント固有のデータ。
export interface LiveLogEvent {
  ts: number;
  seq: number;
  type: string;
  payload: JsonObject;
}

// 【補足】<dataDir>/sessions 配下の全 .jsonl をファイル名順に読み、全イベントを 1 つの配列で返す。
// ディレクトリがまだ無ければ（デーモンが何も書いていなければ）空配列。読めないファイルや
// JSON として壊れた行は読み飛ばす（デーモンが書き込み中の最終行が途中で切れていることがあるため）。
export async function readLiveLogEvents(
  dataDir: string,
): Promise<LiveLogEvent[]> {
  const sessionsDir = path.join(dataDir, 'sessions');
  let files: string[];
  try {
    files = await readdir(sessionsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const events: LiveLogEvent[] = [];
  for (const file of files.sort()) {
    if (!file.includes('.jsonl')) continue;
    let raw: string;
    try {
      raw = await readFile(path.join(sessionsDir, file), 'utf8');
    } catch {
      continue;
    }
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        events.push(JSON.parse(line) as LiveLogEvent);
      } catch {
        /* torn tail line while the daemon is mid-write */
        // デーモンが書き込み途中で、末尾の行が途中までしか無い
      }
    }
  }
  return events;
}

/**
 * Wait until at least `minCount` session-log events match `predicate`.
 * The JSONL log has no push channel, so this is a bounded condition-poll
 * with an explicit deadline (25ms period).
 *
 * 日本語
 * `predicate` に一致するセッションログのイベントが `minCount` 件以上になるまで待つ。
 * JSONL ログには変更を通知する仕組み（プッシュ通知）が無いので、明示的な期限付きで
 * 条件を定期的にポーリングする（25ms 間隔）。
 * 【補足】description はタイムアウト時のエラーメッセージに入る説明。既定のタイムアウトは 30 秒。
 */
export async function waitForLiveLogEvents(
  dataDir: string,
  predicate: (event: LiveLogEvent) => boolean,
  opts: { minCount?: number; timeoutMs?: number; description?: string } = {},
): Promise<LiveLogEvent[]> {
  const minCount = opts.minCount ?? 1;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const matches = (await readLiveLogEvents(dataDir)).filter(predicate);
    if (matches.length >= minCount) return matches;
    if (Date.now() > deadline) {
      throw new Error(
        `timed out after ${timeoutMs}ms waiting for ` +
          `${opts.description ?? 'live session-log events'} ` +
          `(${matches.length}/${minCount})`,
      );
    }
    await sleep(25);
  }
}

/**
 * For a single-tool continuation or a SPEAK_TO_USER item, wait for its next
 * response request to complete in Live, not just be sent by the fake provider.
 * The anchor must be from the current connection's inbox with no intervening
 * user turn. Handoff receipts do not themselves request a continuation.
 *
 * 日本語
 * ツール 1 つ分の継続応答（continuation）や SPEAK_TO_USER 項目について、その次の応答要求が
 * 偽プロバイダーから「送られた」だけでなく、Live 側で「完了した」ことまで待つ。
 * アンカーは現在の接続の受信箱（inbox）にあるメッセージで、間にユーザーのターンを挟んでいない
 * ものでなければならない。作業引き渡し（handoff）の受領通知自体は継続応答を要求しない。
 * 【補足】手順:
 *   1. 偽 DashScope の inbox でアンカー（例: ツール結果の送信メッセージ）の位置を探す。
 *   2. それより後に来る `response.create`（デーモン→音声 LLM への応答生成要求）を待つ。
 *   3. 偽サーバーがその要求に自動で割り当てた responseId を取得する。
 *   4. デーモンのログに、その responseId・同じ authority（応答の発生理由）で
 *      status=completed の response.done が出るまで待つ。
 *   これにより「応答が最後まで処理された」状態で次の検証に進める。
 */
export async function waitForLiveResponseAfter(
  stack: Pick<LiveStack, 'fakeDash' | 'dataDir'>,
  anchor: JsonObject,
  authority: 'tool_continuation' | 'backend_speech',
): Promise<void> {
  const anchorIndex = stack.fakeDash.inbox.indexOf(anchor);
  if (anchorIndex < 0) throw new Error('Response anchor is not in the inbox');
  const request = await stack.fakeDash.waitForMessage(
    (message) => message['type'] === 'response.create',
    {
      fromIndex: anchorIndex + 1,
      description: `${authority} response request`,
    },
  );
  const responseId = stack.fakeDash.autoResponseIdFor(request);
  if (!responseId) throw new Error('Expected an auto-acknowledged response');
  await waitForLiveLogEvents(
    stack.dataDir,
    (event) =>
      event.type === 'response.done' &&
      event.payload['responseId'] === responseId &&
      event.payload['authority'] === authority &&
      event.payload['status'] === 'completed',
    { description: `${authority} ${responseId} completion` },
  );
}

// -- full fixture ---------------------------------------------------------------
// -- テスト環境一式（フィクスチャ）-------------------------------------------------

export interface BootLiveStackOptions {
  /**
   * Builds the fake OpenAI handler once the fixture directories exist, so
   * handlers can reference paths inside the workspace.
   *
   * 日本語
   * フィクスチャのディレクトリを作った後で偽 OpenAI のハンドラーを組み立てる関数。
   * これによりハンドラーがワークスペース内のパスを参照できる。
   * 【補足】ハンドラーは qwen serve（CLI 本体）からのチャット要求に対して、どんなテキストや
   * ツール呼び出しを返すかを決める。テストごとにシナリオが違うので外から渡す。
   */
  makeOpenAIHandler: (info: { workspaceDir: string }) => FakeOpenAIHandler;
}

export interface LiveStack {
  workspaceDir: string;
  homeDir: string;
  dataDir: string;
  discoveryDir: string;
  fakeOpenAI: FakeOpenAIServer;
  serve: SpawnedDaemon;
  fakeDash: FakeDashScopeServer;
  live: SpawnedQwenLive;
  host: FakeHost;
  /**
   * Session created directly by the test harness to pre-spawn the serve
   * daemon's ACP child (kept open for the fixture's lifetime). Tests that
   * enumerate serve sessions should exclude this id.
   *
   * 日本語
   * serve デーモンの ACP 子プロセスを事前に起動しておくため、テストハーネスが直接作った
   * セッション（フィクスチャの生存期間中は開いたまま）。serve のセッション一覧を数える
   * テストは、この ID を除外すること。
   */
  prewarmSessionId: string;
  dispose(): Promise<void>;
}

// 【補足】qwen-live の E2E テスト環境一式を起動する。手順:
//   1. 一時ディレクトリ（ワークスペース・HOME・dataDir・discoveryDir）を作り、
//      HOME/.qwen/settings.json でフォローアップ提案を無効化する。
//   2. 偽 OpenAI サーバーを起動（CLI 本体の LLM 役）。
//   3. 本物の `qwen serve` を起動し、偽 OpenAI を向くよう環境変数を設定。プロキシは無効化。
//   4. ウォームアップ用セッションを 1 つ作り、ACP 子プロセスを先に立ち上げておく。
//   5. 偽 DashScope（音声 LLM 役）→ qwen-live デーモン → FakeHost 接続の順に起動。
//   起動したものは disposers に積み、dispose 時は逆順（後に起動したものから）に止める。
//   途中で失敗したら、それまでに起動したものを片付けてから例外を投げ直す（リソースリーク防止）。
// 呼び出し元: qwen-live-m1-call.test.ts、qwen-live-m2-*.test.ts の beforeAll など。
export async function bootLiveStack(
  options: BootLiveStackOptions,
): Promise<LiveStack> {
  const workspaceDir = realpathSync(
    mkdtempSync(path.join(tmpdir(), 'qwen-live-e2e-ws-')),
  );
  const homeDir = mkdtempSync(path.join(tmpdir(), 'qwen-live-e2e-home-'));
  const dataDir = mkdtempSync(path.join(tmpdir(), 'qwen-live-e2e-data-'));
  const discoveryDir = mkdtempSync(path.join(tmpdir(), 'qwen-live-e2e-disc-'));
  const qwenHome = path.join(homeDir, '.qwen');
  mkdirSync(qwenHome, { recursive: true });
  // Keep the model round-trips predictable: no follow-up suggestion turns.
  // モデルとの往復回数を予測可能に保つ: フォローアップ提案のための追加ターンを発生させない。
  writeFileSync(
    path.join(qwenHome, 'settings.json'),
    JSON.stringify({ ui: { enableFollowupSuggestions: false } }),
  );

  const disposers: Array<() => Promise<void> | void> = [];
  const disposeAll = async () => {
    for (const dispose of disposers.reverse()) {
      try {
        await dispose();
      } catch {
        /* keep tearing down */
        // 1 つが失敗しても残りの後片付けを続ける
      }
    }
    // Debug escape hatch: keep the temp dirs (session JSONL logs live in
    // `<dataDir>/sessions`) for post-mortem inspection. KEEP_OUTPUT=true is
    // the repo-wide convention (test-helper.ts, globalSetup.ts) and is set
    // by the e2e lanes; QWEN_LIVE_E2E_KEEP keeps only these fixtures.
    //
    // 日本語
    // デバッグ用の抜け道: 事後調査のために一時ディレクトリ（セッションの JSONL ログは
    // `<dataDir>/sessions` にある）を残す。KEEP_OUTPUT=true はリポジトリ全体の慣習
    // （test-helper.ts、globalSetup.ts）で、E2E の CI ジョブが設定する。
    // QWEN_LIVE_E2E_KEEP はこのフィクスチャのディレクトリだけを残す。
    if (
      !process.env['QWEN_LIVE_E2E_KEEP'] &&
      process.env['KEEP_OUTPUT'] !== 'true'
    ) {
      for (const dir of [workspaceDir, homeDir, dataDir, discoveryDir]) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  };

  try {
    const fakeOpenAI = await startFakeOpenAIServer(
      options.makeOpenAIHandler({ workspaceDir }),
    );
    disposers.push(() => fakeOpenAI.close());

    const serve = await spawnDaemon({
      workspaceCwd: workspaceDir,
      token: SERVE_TOKEN,
      bootTimeoutMs: 30_000,
      env: {
        HOME: homeDir,
        QWEN_HOME: qwenHome,
        QWEN_ACP_LOCAL_READ_ROOTS: '',
        OPENAI_API_KEY: 'fake-key',
        OPENAI_BASE_URL: fakeOpenAI.baseUrl,
        OPENAI_MODEL: 'fake-model',
        QWEN_MODEL: 'fake-model',
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
        http_proxy: '',
        https_proxy: '',
        HTTP_PROXY: '',
        HTTPS_PROXY: '',
        ALL_PROXY: '',
        all_proxy: '',
      },
    });
    disposers.push(() => serve.dispose());

    // Pre-spawn the serve daemon's ACP child so the qwen-live orchestrator's
    // first createSession (inside the 5s tool-dispatch budget) is fast.
    // serve デーモンの ACP 子プロセスを事前に起動しておき、qwen-live のオーケストレーターが
    // 最初に行う createSession（ツール実行の振り分けに許された 5 秒の予算内で行われる）を速くする。
    // 【補足】これが無いと、初回だけ CLI 子プロセスの起動待ちで 5 秒を超え、テストが不安定になる。
    const prewarm = await serve.client.createOrAttachSession({
      workspaceCwd: workspaceDir,
      sessionScope: 'thread',
    });

    const fakeDash = await startFakeDashScopeServer();
    disposers.push(() => fakeDash.close());

    const live = await spawnQwenLive({
      serveUrl: serve.base,
      serveToken: SERVE_TOKEN,
      realtimeEndpoint: fakeDash.url,
      dataDir,
      discoveryDir,
      cwd: workspaceDir,
    });
    disposers.push(() => live.dispose());

    const host = new FakeHost(discoveryDir);
    disposers.push(() => {
      host.close();
    });
    await host.connect();

    return {
      workspaceDir,
      homeDir,
      dataDir,
      discoveryDir,
      fakeOpenAI,
      serve,
      fakeDash,
      live,
      host,
      prewarmSessionId: prewarm.sessionId,
      dispose: disposeAll,
    };
  } catch (error) {
    await disposeAll();
    throw error;
  }
}

/**
 * Drive the Host `toggle` action and wait for the call to become live:
 * returns the realtime connection the daemon opened against the fake
 * DashScope server and the call epoch (from the `listening` host.state).
 *
 * 日本語
 * ホストの `toggle` 操作を行い、通話が開始される（live になる）まで待つ。デーモンが偽
 * DashScope サーバーに対して開いたリアルタイム接続と、通話のエポック（`listening` の
 * host.state から取得）を返す。
 * 【補足】接続待ち（waitForConnection）は toggle を送る「前」に開始している。後から待ち始めると、
 * 接続が先に来た場合に取りこぼすおそれがあるため。戻り値の conn を使ってテストは
 * 音声 LLM 側のイベント（ツール呼び出し等）を送り込む。
 * `Awaited<ReturnType<...>>` は「その関数が返す Promise の中身の型」を取り出す型演算。
 */
export async function startLiveCall(stack: LiveStack | AcpLiveStack): Promise<{
  epoch: number;
  conn: Awaited<ReturnType<FakeDashScopeServer['waitForConnection']>>;
}> {
  const stateIndex = stack.host.states.length;
  const connection = stack.fakeDash.waitForConnection(20_000);
  stack.host.action('toggle');
  const conn = await connection;
  const listening = await stack.host.waitForState(
    (entry) => entry.status['state'] === 'listening',
    { timeoutMs: 20_000, fromIndex: stateIndex },
  );
  return { epoch: listening.epoch, conn };
}

// -- ACP backend fixtures (M4) ---------------------------------------------------
// -- ACP バックエンド用フィクスチャ（M4）-------------------------------------------
// 【補足】M4 では qwen-live が qwen serve（HTTP）ではなく、`qwen --acp` を子プロセスとして直接起動し
// ACP（Agent Client Protocol、標準入出力上の JSON-RPC）で会話するバックエンドを検証する。

/** The qwen CLI bundle `qwen --acp` children run from (same one serve uses). （`qwen --acp` 子プロセスとして実行する qwen CLI バンドル。serve が使うものと同じ。TEST_CLI_PATH で上書き可能） */
const QWEN_CLI_BIN =
  process.env['TEST_CLI_PATH'] ??
  path.resolve(__dirname, '../packages/cli/dist/index.js');

export interface BootAcpStackOptions {
  makeOpenAIHandler: (info: { workspaceDir: string }) => FakeOpenAIHandler;
  /**
   * "acp" boots only an acp backend (it is the default);
   * "multi" boots serve as default plus acp as a secondary backend.
   *
   * 日本語
   * "acp" は acp バックエンドだけを起動する（それが既定のバックエンドになる）。
   * "multi" は serve を既定とし、acp を 2 番目のバックエンドとして併せて起動する。
   */
  mode: 'acp' | 'multi';
}

export interface AcpLiveStack {
  workspaceDir: string;
  homeDir: string;
  dataDir: string;
  discoveryDir: string;
  fakeOpenAI: FakeOpenAIServer;
  /** Present in "multi" mode only. （"multi" モードのときだけ存在する） */
  serve?: SpawnedDaemon;
  /** Present in "multi" mode only (harness-prewarmed serve session id). （"multi" モードのときだけ存在する。ハーネスがウォームアップ用に作った serve セッションの ID） */
  prewarmSessionId?: string;
  fakeDash: FakeDashScopeServer;
  live: SpawnedQwenLive;
  host: FakeHost;
  dispose(): Promise<void>;
}

// 【補足】bootLiveStack の ACP 版。違いは次のとおり:
//   - mode='multi' のときだけ qwen serve を起動する（'acp' では serve 不要）。
//   - QWEN_LIVE_BACKENDS に JSON でバックエンド一覧を渡す。acp バックエンドは
//     「node <CLIバンドル> --acp --no-chat-recording」を qwen-live 自身が子プロセスとして起動する定義。
//   - `...(条件 ? { default: true } : {})` は条件付きでプロパティを追加するスプレッド構文の定番表現。
// 呼び出し元: qwen-live-m4-acp-*.test.ts。
export async function bootAcpLiveStack(
  options: BootAcpStackOptions,
): Promise<AcpLiveStack> {
  const workspaceDir = realpathSync(
    mkdtempSync(path.join(tmpdir(), 'qwen-live-acp-ws-')),
  );
  const homeDir = mkdtempSync(path.join(tmpdir(), 'qwen-live-acp-home-'));
  const dataDir = mkdtempSync(path.join(tmpdir(), 'qwen-live-acp-data-'));
  const discoveryDir = mkdtempSync(path.join(tmpdir(), 'qwen-live-acp-disc-'));
  const qwenHome = path.join(homeDir, '.qwen');
  mkdirSync(qwenHome, { recursive: true });
  writeFileSync(
    path.join(qwenHome, 'settings.json'),
    JSON.stringify({ ui: { enableFollowupSuggestions: false } }),
  );

  const disposers: Array<() => Promise<void> | void> = [];
  const disposeAll = async () => {
    for (const dispose of disposers.reverse()) {
      try {
        await dispose();
      } catch {
        /* keep tearing down */
        // 1 つが失敗しても残りの後片付けを続ける
      }
    }
    if (
      !process.env['QWEN_LIVE_E2E_KEEP'] &&
      process.env['KEEP_OUTPUT'] !== 'true'
    ) {
      for (const dir of [workspaceDir, homeDir, dataDir, discoveryDir]) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  };

  try {
    const fakeOpenAI = await startFakeOpenAIServer(
      options.makeOpenAIHandler({ workspaceDir }),
    );
    disposers.push(() => fakeOpenAI.close());

    let serve: SpawnedDaemon | undefined;
    let prewarmSessionId: string | undefined;
    if (options.mode === 'multi') {
      serve = await spawnDaemon({
        workspaceCwd: workspaceDir,
        token: SERVE_TOKEN,
        bootTimeoutMs: 30_000,
        env: {
          HOME: homeDir,
          QWEN_HOME: qwenHome,
          QWEN_ACP_LOCAL_READ_ROOTS: '',
          OPENAI_API_KEY: 'fake-key',
          OPENAI_BASE_URL: fakeOpenAI.baseUrl,
          OPENAI_MODEL: 'fake-model',
          QWEN_MODEL: 'fake-model',
          NO_PROXY: '127.0.0.1,localhost',
          no_proxy: '127.0.0.1,localhost',
          http_proxy: '',
          https_proxy: '',
          HTTP_PROXY: '',
          HTTPS_PROXY: '',
          ALL_PROXY: '',
          all_proxy: '',
        },
      });
      disposers.push(() => serve!.dispose());
      const prewarm = await serve.client.createOrAttachSession({
        workspaceCwd: workspaceDir,
        sessionScope: 'thread',
      });
      prewarmSessionId = prewarm.sessionId;
    }

    const fakeDash = await startFakeDashScopeServer();
    disposers.push(() => fakeDash.close());

    const acpBackend = {
      name: 'qwen-acp',
      kind: 'acp',
      command: process.execPath,
      args: [QWEN_CLI_BIN, '--acp', '--no-chat-recording'],
      env: {
        HOME: homeDir,
        QWEN_HOME: qwenHome,
        OPENAI_API_KEY: 'fake-key',
        OPENAI_BASE_URL: fakeOpenAI.baseUrl,
        OPENAI_MODEL: 'fake-model',
        QWEN_MODEL: 'fake-model',
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
      },
      cwd: workspaceDir,
      ...(options.mode === 'acp' ? { default: true } : {}),
    };
    const backends =
      options.mode === 'multi'
        ? [
            {
              name: 'qwen-code',
              kind: 'qwen-code',
              serveUrl: serve!.base,
              token: SERVE_TOKEN,
              default: true,
            },
            acpBackend,
          ]
        : [acpBackend];

    const live = await spawnQwenLive({
      realtimeEndpoint: fakeDash.url,
      dataDir,
      discoveryDir,
      cwd: workspaceDir,
      backends: JSON.stringify(backends),
      bootTimeoutMs: 30_000,
    });
    disposers.push(() => live.dispose());

    const host = new FakeHost(discoveryDir);
    disposers.push(() => {
      host.close();
    });
    await host.connect();

    return {
      workspaceDir,
      homeDir,
      dataDir,
      discoveryDir,
      fakeOpenAI,
      ...(serve ? { serve } : {}),
      ...(prewarmSessionId ? { prewarmSessionId } : {}),
      fakeDash,
      live,
      host,
      dispose: disposeAll,
    };
  } catch (error) {
    await disposeAll();
    throw error;
  }
}
