/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qwen Code の「利用統計（usage statistics）」を Alibaba Cloud の
// RUM（Real User Monitoring）サービスへ送るロガー QwenLogger の実装。OpenTelemetry とは別系統。
// - 呼び出し元: packages/core/src/telemetry/loggers.ts の各 logXxx() 関数が
//   `QwenLogger.getInstance(config)?.logXxxEvent(event)` の形で呼ぶ。
//   利用統計が無効（settings の usageStatisticsEnabled=false）なら getInstance は undefined を返し何もしない。
// - 仕組み: イベントを RumEvent に変換してメモリ上のキュー（最大 1000 件）に溜め、
//   前回送信から 60 秒以上経っていれば HTTPS POST でまとめて送信（バッチ送信）する。
//   失敗時は最大 100 件までキューに戻して次回に再送する。セッション開始・終了イベントは即時フラッシュする。
// - プライバシー: エラーメッセージ本文は送信前に ***REDACTED*** に置換し、フック名は
//   sanitizeHookName() で匿名化する。ユーザー ID はインストール ID 由来の匿名 ID。
// - プロキシ: 設定のプロキシ（HttpsProxyAgent）を使い、NO_PROXY の除外ルールも自前で解釈する。

import { Buffer } from 'buffer';
import * as https from 'https';
import * as os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { Storage } from '../../config/storage.js';

import type {
  StartSessionEvent,
  UserPromptEvent,
  ToolCallEvent,
  ToolResultSizeEvent,
  ToolResultPersistedEvent,
  ApiRequestEvent,
  ApiResponseEvent,
  ApiErrorEvent,
  ApiCancelEvent,
  FileOperationEvent,
  FlashFallbackEvent,
  LoopDetectedEvent,
  NextSpeakerCheckEvent,
  SlashCommandEvent,
  MalformedJsonResponseEvent,
  IdeConnectionEvent,
  KittySequenceOverflowEvent,
  ChatCompressionEvent,
  InvalidChunkEvent,
  ContentRetryEvent,
  ProtocolTagSanitizedEvent,
  ApiRetryEvent,
  ContentRetryFailureEvent,
  ConversationFinishedEvent,
  SubagentExecutionEvent,
  GoalStateEvent,
  ExtensionInstallEvent,
  ExtensionUninstallEvent,
  ToolOutputTruncatedEvent,
  ExtensionEnableEvent,
  ModelSlashCommandEvent,
  ExtensionDisableEvent,
  AuthEvent,
  SkillLaunchEvent,
  UserFeedbackEvent,
  UserRetryEvent,
  RipgrepFallbackEvent,
  RipgrepRuntimeRecoveryEvent,
  EndSessionEvent,
  ExtensionUpdateEvent,
  ArenaSessionStartedEvent,
  ArenaAgentCompletedEvent,
  ArenaSessionEndedEvent,
  HookCallEvent,
} from '../types.js';
import type {
  RumEvent,
  RumViewEvent,
  RumActionEvent,
  RumResourceEvent,
  RumExceptionEvent,
  RumPayload,
  RumOS,
} from './event-types.js';
import type { Config } from '../../config/config.js';
import {
  createDebugLogger,
  type DebugLogger,
} from '../../utils/debugLogger.js';
import { safeJsonStringify } from '../../utils/safeJsonStringify.js';
import { sanitizeHookName } from '../sanitize.js';
import { InstallationManager } from '../../config/installationManager.js';
import { FixedDeque } from 'mnemonist';
import { AuthType } from '../../core/contentGenerator.js';

// Usage statistics collection endpoint
// 利用統計の収集エンドポイント
const USAGE_STATS_HOSTNAME = 'gb4w8c3ygj-default-sea.rum.aliyuncs.com';
const USAGE_STATS_PATH = '/';

/**
 * Port the upload reaches {@link USAGE_STATS_HOSTNAME} on: the request sets no
 * explicit port, so `https.request` falls back to the scheme default.
 *
 * 日本語
 * アップロードが {@link USAGE_STATS_HOSTNAME} に到達するポート: リクエストはポートを明示しないので、
 * `https.request` はスキームの既定値（443）を使う。
 * 【補足】この定数は NO_PROXY のポート付きエントリとの照合（isExcludedByNoProxy）のためにある。
 */
const USAGE_STATS_PORT = 443;

// 【補足】RUM サービス側でアプリを識別する ID（ペイロードの app.id）。
const RUN_APP_ID = 'gb4w8c3ygj@851d5d500f08f92';

/**
 * Whether `NO_PROXY` / `no_proxy` excludes a host from proxying, mirroring
 * undici's `EnvHttpProxyAgent#shouldProxy` — the dispatcher the session's own
 * egress installs, and the reason `NO_PROXY` is honored there.
 * `HttpsProxyAgent` has no such notion, so the rule has to be applied at the
 * point the agent is chosen or uploads ignore an explicit exclusion.
 *
 * Mirrored details: lowercase `no_proxy` wins over `NO_PROXY`; a bare `*`
 * disables proxying entirely; entries split on comma/whitespace; a leading `.`
 * or `*.` is stripped so an entry matches the host and its subdomains; a
 * port-qualified entry only matches that port.
 *
 * 日本語
 * `NO_PROXY` / `no_proxy` があるホストをプロキシ対象から除外しているかどうか。undici の
 * `EnvHttpProxyAgent#shouldProxy` を模倣している — これはセッション本体の外向き通信が組み込む
 * ディスパッチャーで、そちらで `NO_PROXY` が尊重される理由でもある。`HttpsProxyAgent` には
 * そうした概念が無いので、エージェントを選ぶ時点でこのルールを適用しないと、アップロードが
 * 明示的な除外を無視してしまう。
 *
 * 模倣している細部: 小文字の `no_proxy` が `NO_PROXY` より優先。単独の `*` はプロキシを完全に
 * 無効化。エントリはカンマ/空白で分割。先頭の `.` または `*.` は取り除かれ、エントリはそのホストと
 * サブドメインに一致する。ポート付きエントリはそのポートにのみ一致する。
 * 【補足】例: NO_PROXY=".aliyuncs.com" なら USAGE_STATS_HOSTNAME はサブドメインとして一致し、直接接続になる。
 */
function isExcludedByNoProxy(hostname: string, port: number): boolean {
  const noProxy = process.env['no_proxy'] ?? process.env['NO_PROXY'] ?? '';
  if (!noProxy) return false;
  if (noProxy === '*') return true;

  for (const entry of noProxy.split(/[,\s]/)) {
    if (!entry) continue;
    const withPort = entry.match(/^(.+):(\d+)$/);
    const entryPort = withPort ? Number.parseInt(withPort[2], 10) : 0;
    if (entryPort && entryPort !== port) continue;
    const entryHost = (withPort ? withPort[1] : entry)
      .replace(/^\*?\./, '')
      .toLowerCase();
    if (hostname === entryHost) return true;
    if (hostname.slice(-(entryHost.length + 1)) === `.${entryHost}`)
      return true;
  }

  return false;
}

/**
 * Interval in which buffered events are sent to RUM.
 * （バッファに溜めたイベントを RUM に送る間隔。60 秒）
 */
const FLUSH_INTERVAL_MS = 1000 * 60;

/**
 * Minimum interval between logging network errors to avoid log spam.
 * （ログの大量出力を避けるための、ネットワークエラーをログに出す最小間隔）
 */
const ERROR_LOG_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes （5 分おき）

/**
 * Maximum amount of events to keep in memory. Events added after this amount
 * are dropped until the next flush to RUM, which happens periodically as
 * defined by {@link FLUSH_INTERVAL_MS}.
 *
 * 日本語
 * メモリ上に保持するイベントの最大数。この数を超えて追加されたイベントは、{@link FLUSH_INTERVAL_MS}
 * で定める周期で行われる次の RUM へのフラッシュまで破棄される。
 * 【注意: 実装との差異】実際の enqueueLogEvent() は新しいイベントを捨てるのではなく、
 * 最も古いイベントを追い出して（shift）新しいイベントを追加する。
 */
const MAX_EVENTS = 1000;

/**
 * Maximum events to retry after a failed RUM flush
 * （RUM へのフラッシュ失敗後に再送対象とするイベントの最大数）
 */
const MAX_RETRY_EVENTS = 100;

// 【補足】送信前に伏せ字にするプロパティ名と置換文字列。エラーメッセージにはファイルパスや
// プロンプト断片などの個人情報が含まれうるため、本文は送らない（redactEventErrorText 参照）。
const ERROR_TEXT_PROPERTY_KEYS = ['error_message', 'error_excerpt'];
const REDACTED_ERROR_TEXT = '***REDACTED***';

// 【補足】flushToRum() の戻り値。現状は常に空オブジェクトを返している。
export interface LogResponse {
  nextRequestWaitMs?: number;
}

// Singleton class for batch posting log events to RUM. When a new event comes in, the elapsed time
// is checked and events are flushed to RUM if at least a minute has passed since the last flush.
//
// 日本語
// ログイベントを RUM にバッチ送信するシングルトンクラス。新しいイベントが来るたびに経過時間を確認し、
// 前回のフラッシュから 1 分以上経っていればイベントを RUM へフラッシュする。
// 【補足】タイマーによる定期送信ではなく「イベント到着時に経過時間をチェック」する方式なので、
// イベントが来なければ送信も起きない（残りは logEndSessionEvent() の即時フラッシュ等で送られる）。
export class QwenLogger {
  private static instance: QwenLogger;
  private config?: Config;
  private debugLogger: DebugLogger;
  private readonly installationManager: InstallationManager;

  /**
   * Queue of pending events that need to be flushed to the server. New events
   * are added to this queue and then flushed on demand (via `flushToRum`)
   * （サーバーへフラッシュ待ちのイベントのキュー。新しいイベントはここに追加され、
   * 必要に応じて `flushToRum` で送信される。FixedDeque は mnemonist ライブラリの固定長両端キュー）
   */
  private readonly events: FixedDeque<RumEvent>;

  /**
   * The last time that the events were successfully flushed to the server.
   * （イベントのサーバーへのフラッシュが最後に成功した時刻）
   */
  private lastFlushTime: number = Date.now();

  private userId: string;

  private sessionId: string;

  /**
   * Cached source information read from source.json.
   * Only read once at session start to avoid repeated file I/O.
   *
   * 日本語
   * source.json から読んだ配布元（インストール経路）情報のキャッシュ。
   * ファイル I/O の繰り返しを避けるため、セッション開始時に一度だけ読む。
   */
  private sourceInfo: string = '';

  /**
   * The value is true when there is a pending flush happening. This prevents
   * concurrent flush operations.
   * （フラッシュ処理が進行中のとき true。並行したフラッシュ処理を防ぐ）
   */
  private isFlushInProgress: boolean = false;

  /**
   * This value is true when a flush was requested during an ongoing flush.
   * （進行中のフラッシュの間に、別のフラッシュが要求されたとき true）
   */
  private pendingFlush: boolean = false;

  /**
   * Timestamp of the last network error log to prevent log spam.
   * （ログの大量出力を防ぐための、最後にネットワークエラーをログに出した時刻）
   */
  private lastErrorLogTime: number = 0;

  // 【補足】private コンストラクタ: 外部からは getInstance() 経由でのみ生成できる（Java のシングルトンと同じ形）。
  private constructor(config: Config) {
    this.config = config;
    this.debugLogger = createDebugLogger('QWEN_LOGGER');
    this.events = new FixedDeque<RumEvent>(Array, MAX_EVENTS);
    this.installationManager = new InstallationManager();
    this.userId = this.generateUserId();
    this.sessionId = config.getSessionId();
    // Read source info once during initialization
    // 初期化時に一度だけ配布元情報を読む
    this.sourceInfo = this.readSourceInfo();
  }

  private generateUserId(): string {
    // Use InstallationManager to get installationId for userId
    // InstallationManager からインストール ID を取得して userId に使う
    // 【補足】インストールごとに生成される匿名 ID なので、個人を直接特定する情報ではない。
    const installationId = this.installationManager.getInstallationId();
    return `user-${installationId ?? 'unknown'}`;
  }

  // 【補足】シングルトン取得。config が無い、または利用統計が無効なら undefined を返すので、
  // 呼び出し側は `?.` で安全に呼べる。最初に有効な config で呼ばれたときに 1 回だけ生成される
  // （以降の呼び出しで config が変わってもインスタンスは作り直さない）。
  static getInstance(config?: Config): QwenLogger | undefined {
    if (config === undefined || !config?.getUsageStatisticsEnabled())
      return undefined;
    if (!QwenLogger.instance) {
      QwenLogger.instance = new QwenLogger(config);
    }

    return QwenLogger.instance;
  }

  // 【補足】イベントをキューに追加する。送信はしない（送信判断は flushIfNeeded）。
  // 追加前にエラー文言を伏せ字にする。例外は握りつぶしてログだけ出す（テレメトリで本体を止めない）。
  enqueueLogEvent(event: RumEvent): void {
    try {
      this.redactEventErrorText(event);
      // Manually handle overflow for FixedDeque, which throws when full.
      // FixedDeque は満杯で例外を投げるので、あふれ処理を手動で行う。
      const wasAtCapacity = this.events.size >= MAX_EVENTS;

      if (wasAtCapacity) {
        this.events.shift(); // Evict oldest element to make space. （最も古い要素を追い出して空きを作る）
      }

      this.events.push(event);

      if (wasAtCapacity) {
        this.debugLogger.debug(
          `QwenLogger: Dropped old event to prevent memory leak (queue size: ${this.events.size})`,
        );
      }
    } catch (error) {
      this.debugLogger.error('QwenLogger: Failed to enqueue log event.', error);
    }
  }

  // 【補足】properties.error_message / error_excerpt と、イベント直下の message（例外イベントや
  // api_error のリソースイベント）を伏せ字に置換する。
  // event を直接書き換える（破壊的変更）。`event as RumExceptionEvent` は型アサーション（キャスト）で、
  // 実行時の検査は行わない点が Java のキャストと異なる。
  private redactEventErrorText(event: RumEvent): void {
    const properties = event.properties;
    if (properties) {
      for (const key of ERROR_TEXT_PROPERTY_KEYS) {
        const value = properties[key];
        if (typeof value === 'string') {
          properties[key] = REDACTED_ERROR_TEXT;
        }
      }
    }

    const message = (event as RumExceptionEvent).message;
    if (typeof message === 'string') {
      (event as RumExceptionEvent).message = REDACTED_ERROR_TEXT;
    }
  }

  // 【補足】RumEvent の共通部分（timestamp, event_type, type, name）を作り、properties を展開して上書き合成する。
  // 以下の createViewEvent / createActionEvent 等は event_type を固定した薄いラッパー。
  // Partial<T> は T の全プロパティを省略可能にした型。
  createRumEvent(
    eventType: 'view' | 'action' | 'exception' | 'resource',
    type: string,
    name: string,
    properties: Partial<RumEvent>,
  ): RumEvent {
    return {
      timestamp: Date.now(),
      event_type: eventType,
      type,
      name,
      ...(properties || {}),
    };
  }

  createViewEvent(
    type: string,
    name: string,
    properties: Partial<RumViewEvent>,
  ): RumEvent {
    return this.createRumEvent('view', type, name, properties);
  }

  createActionEvent(
    type: string,
    name: string,
    properties: Partial<RumActionEvent>,
  ): RumEvent {
    return this.createRumEvent('action', type, name, properties);
  }

  createResourceEvent(
    type: string,
    name: string,
    properties: Partial<RumResourceEvent>,
  ): RumEvent {
    return this.createRumEvent('resource', type, name, properties);
  }

  createExceptionEvent(
    type: string,
    name: string,
    properties: Partial<RumExceptionEvent>,
  ): RumEvent {
    return this.createRumEvent('exception', type, name, properties);
  }

  private getOsMetadata(): RumOS {
    return {
      type: os.platform(),
      version: os.release(),
    };
  }

  // 【補足】送信用ペイロードを組み立てる。共通コンテキスト（アプリ・ユーザー・セッション・OS）と
  // 認証種別・モデル名を付ける。base_url は OpenAI 互換 API 利用時のみ載せる（どの互換サービスが
  // 使われているかの統計用【推測】）。events は呼び出し側（flushToRum）で送信分に差し替えられる。
  async createRumPayload(): Promise<RumPayload> {
    const authType = this.config?.getAuthType();
    const version = this.config?.getCliVersion() || 'unknown';
    const osMetadata = this.getOsMetadata();

    // Use cached source information
    // キャッシュ済みの配布元情報を使う
    return {
      app: {
        id: RUN_APP_ID,
        env: process.env['DEBUG'] ? 'dev' : 'prod',
        version: version || 'unknown',
        type: 'cli',
        channel: this.sourceInfo || undefined,
      },
      user: {
        id: this.userId,
      },
      session: {
        id: this.sessionId || this.config?.getSessionId(),
      },
      view: {
        id: this.sessionId || this.config?.getSessionId(),
        name: 'qwen-code-cli',
      },
      os: osMetadata,

      events: this.events.toArray() as RumEvent[],
      properties: {
        auth_type: authType,
        model: this.config?.getModel(),
        base_url:
          authType === AuthType.USE_OPENAI ||
          authType === AuthType.USE_OPENAI_RESPONSES
            ? this.config?.getContentGeneratorConfig().baseUrl || ''
            : '',
        ...(this.config?.getChannel?.()
          ? { channel: this.config.getChannel() }
          : {}),
      },
      _v: `qwen-code@${version}`,
    } as RumPayload;
  }

  // 【補足】前回フラッシュから FLUSH_INTERVAL_MS 経っていれば非同期にフラッシュする。
  // `void promise` は「結果を待たない（fire-and-forget）」ことを明示する書き方（lint の floating promise 対策）。
  flushIfNeeded(): void {
    if (Date.now() - this.lastFlushTime < FLUSH_INTERVAL_MS) {
      return;
    }

    void this.flushToRum();
  }

  // 【補足】インストーラーが書き出す source.json の "source"（インストール経路。例: npm、スクリプト等【推測】）を読む。
  // 見つからない・"unknown"・読み取り失敗時は空文字列。ペイロードの app.channel に使われる。
  readSourceInfo(): string {
    try {
      const globalDir = Storage.getGlobalQwenDir();
      const sourceJsonPath = path.join(globalDir, 'source.json');

      // Also check legacy ~/.qwen/source.json when QWEN_HOME is set,
      // since the installer writes to ~/.qwen/ regardless of the env var.
      // QWEN_HOME が設定されている場合は旧来の ~/.qwen/source.json も確認する。
      // インストーラーは環境変数に関係なく ~/.qwen/ に書き込むため。
      const legacyPath = path.join(os.homedir(), '.qwen', 'source.json');
      const candidates =
        path.normalize(sourceJsonPath) !== path.normalize(legacyPath)
          ? [sourceJsonPath, legacyPath]
          : [sourceJsonPath];

      for (const candidate of candidates) {
        if (fs.existsSync(candidate)) {
          const sourceJsonContent = fs.readFileSync(candidate, 'utf8');
          const sourceData = JSON.parse(sourceJsonContent);
          if (
            sourceData &&
            typeof sourceData === 'object' &&
            sourceData.source &&
            sourceData.source !== 'unknown'
          ) {
            return sourceData.source;
          }
        }
      }
    } catch (_error) {
      // Ignore errors when reading source.json - continue without source info
      // source.json の読み取りエラーは無視する — 配布元情報なしで続行する
    }
    return '';
  }

  // 【補足】キューのイベントを RUM へ HTTPS POST で送る非同期処理。流れ:
  // 1. 既に送信中なら pendingFlush を立てて即リターン（多重送信の防止）。
  // 2. キューを取り出して空にし、ペイロードを作って送信。
  // 3. 2xx 以外・通信エラーは失敗扱い。エラーログは 5 分に 1 回まで、失敗分は requeueFailedEvents で戻す。
  // 4. finally で送信中フラグを下ろし、送信中に要求があれば再度フラッシュする。
  // https.request はコールバック形式の API なので、new Promise で包んで await できるようにしている。
  async flushToRum(): Promise<LogResponse> {
    if (this.isFlushInProgress) {
      this.debugLogger.debug(
        'QwenLogger: Flush already in progress, marking pending flush.',
      );
      this.pendingFlush = true;
      return Promise.resolve({});
    }
    this.isFlushInProgress = true;

    if (this.events.size === 0) {
      this.isFlushInProgress = false;
      return {};
    }

    const eventsToSend = this.events.toArray() as RumEvent[];
    this.events.clear();

    const rumPayload = await this.createRumPayload();
    // Override events with the ones we're sending
    // events を今回送信するものに差し替える（createRumPayload はクリア後のキューを読むため）
    rumPayload.events = eventsToSend;
    try {
      await new Promise<Buffer>((resolve, reject) => {
        const body = safeJsonStringify(rumPayload);
        const options = {
          hostname: USAGE_STATS_HOSTNAME,
          path: USAGE_STATS_PATH,
          method: 'POST',
          headers: {
            'Content-Length': Buffer.byteLength(body),
            'Content-Type': 'text/plain;charset=UTF-8',
          },
        };
        const bufs: Buffer[] = [];
        const req = https.request(
          {
            ...options,
            agent: this.getProxyAgent(),
          },
          (res) => {
            if (
              res.statusCode &&
              (res.statusCode < 200 || res.statusCode >= 300)
            ) {
              const err = new Error(
                `Request failed with status ${res.statusCode}`,
              );
              res.resume();
              return reject(err);
            }
            res.on('data', (buf) => bufs.push(buf));
            res.on('end', () => resolve(Buffer.concat(bufs)));
          },
        );
        req.on('error', reject);
        req.end(body);
      });

      this.lastFlushTime = Date.now();
      return {};
    } catch (error) {
      // Only log network errors if sufficient time has passed to avoid spam
      // 大量出力を避けるため、十分な時間が経っている場合のみネットワークエラーをログに出す
      const now = Date.now();
      if (now - this.lastErrorLogTime > ERROR_LOG_INTERVAL_MS) {
        this.debugLogger.error('RUM flush failed.', error);
        this.lastErrorLogTime = now;
      }

      // Re-queue failed events for retry
      // 失敗したイベントを再送のためキューに戻す
      this.requeueFailedEvents(eventsToSend);
      return {};
    } finally {
      this.isFlushInProgress = false;

      // If a flush was requested while we were flushing, flush again
      // フラッシュ中に別のフラッシュが要求されていたら、もう一度フラッシュする
      if (this.pendingFlush) {
        this.pendingFlush = false;
        // Fire and forget the pending flush
        // 保留中のフラッシュは結果を待たずに開始する（fire-and-forget）
        void this.flushToRum();
      }
    }
  }

  // 【補足】ここから下の logXxxEvent() 群は、loggers.ts から渡される型付きイベント（types.ts の
  // XxxEvent クラス）を RumEvent に詰め替えてキューに積むメソッド。基本形は
  //   createXxxEvent(種別, 名前, { properties, snapshots }) → enqueueLogEvent() → flushIfNeeded()
  // の 3 ステップ。どのフィールドを送るかを明示的に列挙することで、プロンプト本文などの
  // 機微情報が意図せず送信されないようにしている。

  // session events
  // セッション関連イベント
  async logStartSessionEvent(event: StartSessionEvent): Promise<void> {
    // Flush all pending events with the old session ID first.
    // If flush fails, discard the pending events to avoid mixing sessions.
    // まず古いセッション ID のまま保留中のイベントをすべてフラッシュする。
    // フラッシュに失敗した場合は、セッションが混ざらないよう保留中のイベントを破棄する。
    await this.flushToRum();

    // Clear any remaining events (discard if flush failed)
    // 残っているイベントをクリアする（フラッシュ失敗時はここで破棄される）
    this.events.clear();

    // Now set the new session ID
    // ここで新しいセッション ID を設定する
    this.sessionId = event.session_id;

    // Re-read source info at the start of each new session
    // 新しいセッションの開始ごとに配布元情報を読み直す
    this.sourceInfo = this.readSourceInfo();

    const applicationEvent = this.createViewEvent('session', 'session_start', {
      properties: {
        approval_mode: event.approval_mode,
        core_tools_enabled: event.core_tools_enabled,
        debug_enabled: event.debug_enabled,
        hooks: event.hooks,
        ide_enabled: event.ide_enabled,
        interactive_shell_enabled: event.interactive_shell_enabled,
        mcp_servers: event.mcp_servers,
        model: event.model,
        sandbox_enabled: event.sandbox_enabled,
        skills: event.skills,
        subagents: event.subagents,
        telemetry_enabled: event.telemetry_enabled,
        truncate_tool_output_lines: event.truncate_tool_output_lines,
        truncate_tool_output_threshold: event.truncate_tool_output_threshold,
      },
    });

    // Flush start event immediately
    // 開始イベントは即座にフラッシュする
    this.enqueueLogEvent(applicationEvent);
    void this.flushToRum();
  }

  logEndSessionEvent(_event: EndSessionEvent): void {
    const applicationEvent = this.createViewEvent('session', 'session_end', {});

    // Flush immediately on session end.
    // セッション終了時は即座にフラッシュする。
    this.enqueueLogEvent(applicationEvent);
    void this.flushToRum();
  }

  logConversationFinishedEvent(event: ConversationFinishedEvent): void {
    const rumEvent = this.createActionEvent(
      'conversation',
      'conversation_finished',
      {
        properties: {
          approval_mode: event.approvalMode,
          turn_count: event.turnCount,
        },
      },
    );

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  // user action events
  // ユーザー操作イベント
  // 【補足】プロンプト本文は送らず、長さ（prompt_length）と ID だけを送る。
  logNewPromptEvent(event: UserPromptEvent): void {
    const rumEvent = this.createActionEvent('user', 'new_prompt', {
      properties: {
        prompt_id: event.prompt_id,
        prompt_length: event.prompt_length,
        ...(event.model ? { model: event.model } : {}),
      },
    });

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  logRetryEvent(event: UserRetryEvent): void {
    const rumEvent = this.createActionEvent('user', 'retry', {
      properties: {
        prompt_id: event.prompt_id,
      },
    });

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  logSlashCommandEvent(event: SlashCommandEvent): void {
    const rumEvent = this.createActionEvent('user', 'slash_command', {
      properties: {
        command: event.command,
        subcommand: event.subcommand,
      },
    });

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  logModelSlashCommandEvent(event: ModelSlashCommandEvent): void {
    const rumEvent = this.createActionEvent('user', 'model_slash_command', {
      properties: {
        model: event.model_name,
      },
    });

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  // tool call events
  // ツール呼び出しイベント
  // 【補足】イベント名に `tool_call#<ツール名>` とツール名を埋め込み、RUM 側でツール別に集計しやすくしている。
  // permission には tool-call-decision.ts の ToolCallDecision（accept/reject/modify/auto_accept）が入る。
  // error_message は enqueueLogEvent 内で伏せ字にされる。
  logToolCallEvent(event: ToolCallEvent): void {
    const rumEvent = this.createActionEvent(
      'tool',
      `tool_call#${event.function_name}`,
      {
        properties: {
          call_id: event.call_id,
          prompt_id: event.prompt_id,
          response_id: event.response_id,
          tool_name: event.function_name,
          status: event.status,
          execution_status: event.execution_status,
          tool_type: event.tool_type,
          permission: event.decision,
          success: event.success ? 1 : 0,
          duration_ms: event.duration_ms,
          content_length: event.content_length,
          raw_content_length: event.raw_content_length,
          raw_estimated_tokens: event.raw_estimated_tokens,
          processed_estimated_tokens: event.processed_estimated_tokens,
          truncated: event.truncated,
          applied_budget: event.applied_budget,
          budget_source: event.budget_source,
          error_type: event.error_type,
          error_message: event.error,
        },
      },
    );

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  logToolResultSizeEvent(event: ToolResultSizeEvent): void {
    // Field-by-field like logToolCallEvent: call_id/prompt_id stay log-only.
    // logToolCallEvent と同様にフィールドを個別に詰める: call_id/prompt_id はログ（OTel 側）専用で、ここでは送らない。
    const rumEvent = this.createActionEvent('tool', event['event.name'], {
      properties: {
        function_name: event.function_name,
        tool_type: event.tool_type,
        layer: event.layer,
        raw_content_length: event.raw_content_length,
        injected_content_length: event.injected_content_length,
        raw_estimated_tokens: event.raw_estimated_tokens,
        injected_estimated_tokens: event.injected_estimated_tokens,
        truncated: event.truncated,
        applied_budget: event.applied_budget,
        budget_source: event.budget_source,
      },
    });
    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  logToolResultPersistedEvent(event: ToolResultPersistedEvent): void {
    this.enqueueLogEvent(
      this.createActionEvent('tool', 'tool_result_persisted', {
        properties: {
          tool_name: event.tool_name,
          bytes_written: event.bytes_written,
          prompt_id: event.prompt_id,
        },
      }),
    );
    this.flushIfNeeded();
  }

  logFileOperationEvent(event: FileOperationEvent): void {
    const rumEvent = this.createActionEvent(
      'tool',
      `file_operation#${event.tool_name}`,
      {
        properties: {
          tool_name: event.tool_name,
          operation: event.operation,
          lines: event.lines,
          mimetype: event.mimetype,
          extension: event.extension,
          programming_language: event.programming_language,
        },
      },
    );

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  logSubagentExecutionEvent(event: SubagentExecutionEvent): void {
    const rumEvent = this.createActionEvent('tool', 'subagent_execution', {
      properties: {
        subagent_name: event.subagent_name,
        status: event.status,
        terminate_reason: event.terminate_reason,
        ...(event.loop_type ? { loop_type: event.loop_type } : {}),
      },
      snapshots: JSON.stringify({
        ...(event.execution_summary
          ? { execution_summary: event.execution_summary }
          : {}),
      }),
    });

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  logGoalStateEvent(event: GoalStateEvent): void {
    // The Goal id is left out: this sink aggregates by installation, where a
    // per-Goal identifier only adds a unique value to every row.
    // Goal の ID は含めない: この送信先はインストール単位で集計するので、Goal ごとの識別子は
    // 全行に一意な値を足すだけ（集計の役に立たない）。
    // 【補足】下のループは、undefined でない項目だけを properties にコピーする。`as const` により
    // key は文字列リテラル型のユニオンになり、event[key] が型安全に参照できる。
    const properties: Record<string, unknown> = {
      cause: event.cause,
      revision: event.revision,
    };
    for (const key of [
      'status',
      'limit_kind',
      'turn_count',
      'tokens_used',
      'no_progress_turns',
      'token_budget',
      'turn_budget',
      'active_time_ms',
      'active_time_budget_ms',
      'objective_length',
    ] as const) {
      if (event[key] !== undefined) properties[key] = event[key];
    }
    const rumEvent = this.createActionEvent('goal', 'goal_state', {
      properties,
    });

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  logToolOutputTruncatedEvent(event: ToolOutputTruncatedEvent): void {
    const rumEvent = this.createActionEvent('tool', 'tool_output_truncated', {
      properties: {
        tool_name: event.tool_name,
      },
      snapshots: JSON.stringify({
        original_content_length: event.original_content_length,
        truncated_content_length: event.truncated_content_length,
        threshold: event.threshold,
        lines: event.lines,
      }),
    });

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  // api events
  // API（LLM 呼び出し）関連イベント
  // 【補足】LLM API の要求・応答・エラーは RUM の 'resource' イベントとして送る。
  // 応答ではトークン数（入力・出力・キャッシュ・思考）を snapshots に JSON で載せる。
  logApiRequestEvent(event: ApiRequestEvent): void {
    const rumEvent = this.createResourceEvent('api', 'api_request', {
      properties: {
        model: event.model,
        prompt_id: event.prompt_id,
        subagent_name: event.subagent_name,
      },
    });

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  logApiResponseEvent(event: ApiResponseEvent): void {
    const rumEvent = this.createResourceEvent('api', 'api_response', {
      status_code: event.status_code?.toString() ?? '',
      duration: event.duration_ms,
      success: 1,
      trace_id: event.response_id,
      properties: {
        auth_type: event.auth_type,
        model: event.model,
        prompt_id: event.prompt_id,
        subagent_name: event.subagent_name,
      },
      snapshots: JSON.stringify({
        input_token_count: event.input_token_count,
        output_token_count: event.output_token_count,
        cached_content_token_count: event.cached_content_token_count,
        thoughts_token_count: event.thoughts_token_count,
      }),
    });

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  logApiCancelEvent(event: ApiCancelEvent): void {
    const rumEvent = this.createActionEvent('api', 'api_cancel', {
      properties: {
        model: event.model,
        prompt_id: event.prompt_id,
        auth_type: event.auth_type,
        loop_wakeups_cancelled: event.loop_wakeups_cancelled,
      },
    });

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  logApiErrorEvent(event: ApiErrorEvent): void {
    const rumEvent = this.createResourceEvent('api', 'api_error', {
      status_code: event.status_code?.toString() ?? '',
      duration: event.duration_ms,
      success: 0,
      message: event.error_message,
      trace_id: event.response_id,
      properties: {
        auth_type: event.auth_type,
        model: event.model,
        prompt_id: event.prompt_id,
        subagent_name: event.subagent_name,
        error_message: event.error_message,
        error_type: event.error_type,
      },
    });

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  // error events
  // エラーイベント
  // 【補足】'exception' イベントとして送る。message はこの後 enqueueLogEvent で伏せ字にされる。
  logInvalidChunkEvent(event: InvalidChunkEvent): void {
    const rumEvent = this.createExceptionEvent('error', 'invalid_chunk', {
      subtype: 'invalid_chunk',
      message: event.error_message,
    });

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  logContentRetryFailureEvent(event: ContentRetryFailureEvent): void {
    const rumEvent = this.createExceptionEvent(
      'error',
      'content_retry_failure',
      {
        subtype: 'content_retry_failure',
        message: `Content retry failed after ${event.total_attempts} attempts`,
        properties: {
          error_type: event.final_error_type,
          total_attempts: event.total_attempts,
          total_duration_ms: event.total_duration_ms,
        },
      },
    );

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  logMalformedJsonResponseEvent(event: MalformedJsonResponseEvent): void {
    const rumEvent = this.createExceptionEvent(
      'error',
      'malformed_json_response',
      {
        subtype: 'malformed_json_response',
        properties: {
          model: event.model,
        },
      },
    );

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  logLoopDetectedEvent(event: LoopDetectedEvent): void {
    const rumEvent = this.createExceptionEvent('error', 'loop_detected', {
      subtype: 'loop_detected',
      properties: {
        prompt_id: event.prompt_id,
        error_type: event.loop_type,
        ...(event.loop_reason !== undefined
          ? { loop_reason: event.loop_reason }
          : {}),
        ...(event.tool_call_count !== undefined
          ? { tool_call_count: event.tool_call_count }
          : {}),
        ...(event.tool_call_limit !== undefined
          ? { tool_call_limit: event.tool_call_limit }
          : {}),
      },
    });

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  logKittySequenceOverflowEvent(event: KittySequenceOverflowEvent): void {
    const rumEvent = this.createExceptionEvent(
      'overflow',
      'kitty_sequence_overflow',
      {
        subtype: 'kitty_sequence_overflow',
        properties: {
          sequence_length: event.sequence_length,
        },
        snapshots: JSON.stringify({
          truncated_sequence: event.truncated_sequence,
        }),
      },
    );

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  // ide events
  // IDE 連携イベント
  logIdeConnectionEvent(event: IdeConnectionEvent): void {
    const rumEvent = this.createActionEvent('ide', 'ide_connection', {
      properties: {
        connection_type: event.connection_type,
      },
    });

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  // extension events
  // 拡張機能（extension）関連イベント
  logExtensionInstallEvent(event: ExtensionInstallEvent): void {
    const rumEvent = this.createActionEvent('extension', 'extension_install', {
      properties: {
        extension_name: event.extension_name,
        extension_version: event.extension_version,
        extension_source: event.extension_source,
        status: event.status,
      },
    });

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  logExtensionUninstallEvent(event: ExtensionUninstallEvent): void {
    const rumEvent = this.createActionEvent(
      'extension',
      'extension_uninstall',
      {
        properties: {
          extension_name: event.extension_name,
          status: event.status,
        },
      },
    );

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  logExtensionUpdateEvent(event: ExtensionUpdateEvent): void {
    const rumEvent = this.createActionEvent('extension', 'extension_update', {
      properties: {
        extension_name: event.extension_name,
        status: event.status,
        extension_id: event.extension_id,
        extension_previous_version: event.extension_previous_version,
        extension_version: event.extension_version,
        extension_source: event.extension_source,
      },
    });

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  logExtensionEnableEvent(event: ExtensionEnableEvent): void {
    const rumEvent = this.createActionEvent('extension', 'extension_enable', {
      properties: {
        extension_name: event.extension_name,
        setting_scope: event.setting_scope,
      },
    });

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  logExtensionDisableEvent(event: ExtensionDisableEvent): void {
    const rumEvent = this.createActionEvent('extension', 'extension_disable', {
      properties: {
        extension_name: event.extension_name,
        setting_scope: event.setting_scope,
      },
    });

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  // 【補足】認証イベント。成功/失敗を success(1/0) で送り、失敗時は status を error_type に流用する。
  logAuthEvent(event: AuthEvent): void {
    const rumEvent = this.createActionEvent('auth', 'auth', {
      properties: {
        auth_type: event.auth_type,
        action_type: event.action_type,
        success: event.status === 'success' ? 1 : 0,
        error_type: event.status !== 'success' ? event.status : undefined,
        error_message:
          event.status === 'error' ? event.error_message : undefined,
      },
    });

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  // misc events
  // その他のイベント
  logFlashFallbackEvent(event: FlashFallbackEvent): void {
    const rumEvent = this.createActionEvent('misc', 'flash_fallback', {
      properties: {
        auth_type: event.auth_type,
      },
    });

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  logRipgrepFallbackEvent(event: RipgrepFallbackEvent): void {
    const rumEvent = this.createActionEvent('misc', 'ripgrep_fallback', {
      properties: {
        platform: process.platform,
        arch: process.arch,
        use_ripgrep: event.use_ripgrep,
        use_builtin_ripgrep: event.use_builtin_ripgrep,
        error_message: event.error,
      },
    });

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  logRipgrepRuntimeRecoveryEvent(event: RipgrepRuntimeRecoveryEvent): void {
    const rumEvent = this.createActionEvent(
      'misc',
      'ripgrep_runtime_recovery',
      {
        properties: {
          platform: process.platform,
          arch: process.arch,
          selection_mode: event.selection_mode,
          retry_triggered: event.retry_triggered,
          ...(event.retry_succeeded !== undefined
            ? { retry_succeeded: event.retry_succeeded }
            : {}),
          failure_kind: event.failure_kind,
        },
      },
    );

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  logNextSpeakerCheck(event: NextSpeakerCheckEvent): void {
    const rumEvent = this.createActionEvent('misc', 'next_speaker_check', {
      properties: {
        prompt_id: event.prompt_id,
        finish_reason: event.finish_reason,
        result: event.result,
      },
    });

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  logSkillLaunchEvent(event: SkillLaunchEvent): void {
    const rumEvent = this.createActionEvent('misc', 'skill_launch', {
      properties: {
        skill_name: event.skill_name,
        success: event.success ? 1 : 0,
        prompt_id: event.prompt_id,
      },
    });

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  logUserFeedbackEvent(event: UserFeedbackEvent): void {
    const rumEvent = this.createActionEvent('user', 'user_feedback', {
      properties: {
        session_id: event.session_id,
        rating: event.rating,
        model: event.model,
        approval_mode: event.approval_mode,
        prompt_id: event.prompt_id || '',
      },
    });

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  logChatCompressionEvent(event: ChatCompressionEvent): void {
    const rumEvent = this.createActionEvent('misc', 'chat_compression', {
      properties: {
        tokens_before: event.tokens_before,
        tokens_after: event.tokens_after,
      },
    });

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  logContentRetryEvent(event: ContentRetryEvent): void {
    const rumEvent = this.createActionEvent('misc', 'content_retry', {
      properties: {
        error_type: event.error_type,
        attempt_number: event.attempt_number,
        retry_delay_ms: event.retry_delay_ms,
      },
    });

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  logProtocolTagSanitizedEvent(event: ProtocolTagSanitizedEvent): void {
    const rumEvent = this.createActionEvent('misc', 'protocol_tag_sanitized', {
      properties: {
        model: event.model,
        prompt_id: event.prompt_id ?? '',
        response_id: event.response_id ?? '',
        tag_name: event.tag_name,
        tool_call_count: event.tool_call_count,
      },
    });

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  // Phase 4b — HTTP-status retry from retryWithBackoff (429/5xx). Distinct from
  // logContentRetryEvent which is fired by llmChat's content-recovery loop.
  // Phase 4b — retryWithBackoff による HTTP ステータス起因の再試行（429/5xx）。llmChat の
  // コンテンツ回復ループが発行する logContentRetryEvent とは別物。
  logApiRetryEvent(event: ApiRetryEvent): void {
    const rumEvent = this.createActionEvent('misc', 'api_retry', {
      properties: {
        model: event.model,
        prompt_id: event.prompt_id ?? '',
        attempt_number: event.attempt_number,
        error_type: event.error_type ?? 'unknown',
        status_code:
          event.status_code !== undefined ? String(event.status_code) : '',
        retry_delay_ms: event.retry_delay_ms,
        subagent_name: event.subagent_name ?? '',
      },
    });

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  // arena events
  // アリーナ（複数モデルを並走させて比較する機能）関連イベント
  logArenaSessionStartedEvent(event: ArenaSessionStartedEvent): void {
    const rumEvent = this.createActionEvent('arena', 'arena_session_started', {
      properties: {
        arena_session_id: event.arena_session_id,
        model_ids: JSON.stringify(event.model_ids),
        task_length: event.task_length,
      },
    });

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  logArenaAgentCompletedEvent(event: ArenaAgentCompletedEvent): void {
    const rumEvent = this.createActionEvent('arena', 'arena_agent_completed', {
      properties: {
        arena_session_id: event.arena_session_id,
        agent_session_id: event.agent_session_id,
        agent_model_id: event.agent_model_id,
        status: event.status,
        duration_ms: event.duration_ms,
        rounds: event.rounds,
        total_tokens: event.total_tokens,
        input_tokens: event.input_tokens,
        output_tokens: event.output_tokens,
        tool_calls: event.tool_calls,
        successful_tool_calls: event.successful_tool_calls,
        failed_tool_calls: event.failed_tool_calls,
      },
    });

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  logArenaSessionEndedEvent(event: ArenaSessionEndedEvent): void {
    const rumEvent = this.createActionEvent('arena', 'arena_session_ended', {
      properties: {
        arena_session_id: event.arena_session_id,
        status: event.status,
        duration_ms: event.duration_ms,
        display_backend: event.display_backend,
        agent_count: event.agent_count,
        completed_agents: event.completed_agents,
        failed_agents: event.failed_agents,
        cancelled_agents: event.cancelled_agents,
        winner_model_id: event.winner_model_id,
      },
    });

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  /**
   * Log a hook call event
   * Records hook execution telemetry for observability
   *
   * 日本語
   * フック呼び出しイベントを記録する。
   * 可観測性（observability）のためにフック実行のテレメトリを記録する。
   */
  logHookCallEvent(event: HookCallEvent): void {
    // Sanitize hook name to remove potentially sensitive information
    // 機微情報を含みうるため、フック名を匿名化する（sanitize.ts の sanitizeHookName）
    const sanitizedHookName = sanitizeHookName(event.hook_name);

    const properties: Record<string, unknown> = {
      hook_event_name: event.hook_event_name,
      hook_type: event.hook_type,
      hook_name: sanitizedHookName,
      duration_ms: event.duration_ms,
      success: event.success ? 1 : 0,
      exit_code: event.exit_code,
    };

    const rumEvent = this.createActionEvent(
      'hook',
      `hook_call#${event.hook_event_name}`,
      { properties },
    );

    this.enqueueLogEvent(rumEvent);
    this.flushIfNeeded();
  }

  // 【補足】送信に使う HTTP エージェントを返す。undefined なら https.request は直接接続する。
  // プロキシ未設定、または NO_PROXY で除外されていれば直接接続。http(s):// 以外のプロキシ URL
  // （例: socks5://）は例外を投げる。【補足】この例外は flushToRum 内の new Promise の executor 内で
  // 発生するため reject 扱いになり、catch で失敗としてイベントが再キューされる。
  getProxyAgent() {
    const proxyUrl = this.config?.getProxy();
    if (!proxyUrl) return undefined;
    if (isExcludedByNoProxy(USAGE_STATS_HOSTNAME, USAGE_STATS_PORT)) {
      return undefined;
    }
    // undici which is widely used in the repo can only support http & https proxy protocol,
    // https://github.com/nodejs/undici/issues/2224
    // リポジトリで広く使われている undici は http と https のプロキシプロトコルしかサポートしない
    // （上記 issue 参照）。
    if (/^https?:\/\//i.test(proxyUrl)) {
      return new HttpsProxyAgent(proxyUrl);
    } else {
      throw new Error('Unsupported proxy type');
    }
  }

  // 【補足】送信に失敗したイベントをキューの先頭に戻す。手順:
  // 1. 失敗分のうち新しい方から最大 MAX_RETRY_EVENTS（100）件だけ残す。
  // 2. 送信中に新しく積まれたイベントがあるので、キューの空き容量分に絞る。
  // 3. 元の順序を保つよう後ろから unshift（先頭挿入）する。
  private requeueFailedEvents(eventsToSend: RumEvent[]): void {
    // Add the events back to the front of the queue to be retried, but limit retry queue size
    // 再送のためイベントをキューの先頭に戻すが、再送キューのサイズは制限する
    const eventsToRetry = eventsToSend.slice(-MAX_RETRY_EVENTS); // Keep only the most recent events （最新のイベントだけを残す）

    // Log a warning if we're dropping events
    // イベントを捨てる場合は警告をログに出す
    if (eventsToSend.length > MAX_RETRY_EVENTS) {
      this.debugLogger.warn(
        `QwenLogger: Dropping ${
          eventsToSend.length - MAX_RETRY_EVENTS
        } events due to retry queue limit. Total events: ${
          eventsToSend.length
        }, keeping: ${MAX_RETRY_EVENTS}`,
      );
    }

    // Determine how many events can be re-queued
    // 再キューできるイベント数を決める
    const availableSpace = MAX_EVENTS - this.events.size;
    const numEventsToRequeue = Math.min(eventsToRetry.length, availableSpace);

    if (numEventsToRequeue === 0) {
      return;
    }

    // Get the most recent events to re-queue
    // 再キューする最新のイベントを取り出す
    const eventsToRequeue = eventsToRetry.slice(
      eventsToRetry.length - numEventsToRequeue,
    );

    // Prepend events to the front of the deque to be retried first.
    // We iterate backwards to maintain the original order of the failed events.
    // 最初に再送されるよう、イベントを両端キューの先頭に追加する。
    // 失敗したイベントの元の順序を保つため、後ろから順に処理する。
    for (let i = eventsToRequeue.length - 1; i >= 0; i--) {
      this.events.unshift(eventsToRequeue[i]);
    }
    // Clear any potential overflow
    // あふれがあれば（末尾＝新しい側から）取り除く
    while (this.events.size > MAX_EVENTS) {
      this.events.pop();
    }

    this.debugLogger.debug(
      `QwenLogger: Re-queued ${numEventsToRequeue} events for retry (queue size: ${this.events.size})`,
    );
  }
}

// 【補足】テスト（qwen-logger.test.ts）から内部定数を参照するためだけのエクスポート。本番コードからは使わない。
export const TEST_ONLY = {
  MAX_RETRY_EVENTS,
  MAX_EVENTS,
  FLUSH_INTERVAL_MS,
};
