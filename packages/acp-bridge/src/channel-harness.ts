/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP ブリッジが管理する「チャネル」（ACP 子プロセス `qwen --acp` と
// その通信路 = HarnessChannel）の生成・再利用・アイドル停止・退役（retire）をまとめた
// ハーネス（harness、制御用の器）を作る。1 つのチャネル上に複数セッションが多重化される。
// 主な責務:
// - ensureChannel(): 実行エンジン（'legacy' / 'managed'）ごとにチャネルを取得、無ければ起動（同時要求は 1 つに合流）。
// - アイドルタイマー: セッションやワークスペース操作が無くなったチャネルを一定時間後に停止する。
// - preheat(): 事前起動（ウォームアップ）と keep-alive 期間の延長。
// - 予約カウンタ（runtimeOperationReservations）で、進行中のランタイム操作がある間は停止しない。
// 呼び出し元: packages/acp-bridge/src/bridge.ts が createSessionControlPlane(opts, createChannelHarness) で
// 注入し、packages/acp-bridge/src/session-control-plane.ts が createHarness({...}) として呼ぶ。
// 実際の子プロセス起動は channel-startup.ts、チャネル表の管理は channel-lifecycle.ts、
// 終了処理は channel-transport.ts の terminateChannel() に委譲している。
import type { NewSessionRequest } from '@agentclientprotocol/sdk';
import {
  ShellExecutionService,
  type ShellOutputEvent,
} from '@qwen-code/qwen-code-core';
import { createHarnessConnection } from './channel-connection.js';
import {
  WORKTREE_MCP_DEFER_META_KEY,
  type ChangeSessionCwdRequest,
  type AcpSessionBridge,
} from './bridgeTypes.js';
import type { AcpChannelExitInfo } from './channel.js';
import {
  createChannelLifecycle,
  type HarnessChannel,
} from './channel-lifecycle.js';
import {
  createChannelStartup,
  type ChannelStartupOptions,
} from './channel-startup.js';
import { BridgeTimeoutError, SERVE_CONTROL_EXT_METHODS } from './status.js';
import { terminateChannel } from './channel-transport.js';
import { WorkspaceDrainingError } from './bridgeErrors.js';
import { writeStderrLine } from './internal/stderrLine.js';
import type { BridgeExecutionEngine } from './bridgeOptions.js';

// 【補足】「チャネルにまだ仕事が残っているか」を判定する際に、特定の作業を除外するための指定。
// - ignoreCurrentSessionSpawn: 現在進行中のセッション生成自身を「仕事」として数えない。
// - ignoreRestoreId: 指定 ID のセッション復元（restore）を数えない。
// 【推測】失敗した生成/復元の後始末中に、自分自身が原因でアイドル判定が妨げられないようにするため。
export interface ChannelWorkExclusions {
  ignoreCurrentSessionSpawn?: boolean;
  ignoreRestoreId?: string;
}

// 【補足】createChannelHarness() の引数。ChannelStartupOptions から、ハーネス自身が
// 内部で用意する 3 つ（channelLifecycle / killChannelWithLog / handleChannelExit）を
// Omit（型から除外するユーティリティ型）で取り除き、ハーネス固有のコールバックを足している。
// セッション数や作業有無の判定は呼び出し元（session-control-plane.ts）が持つ状態に依存するため、
// 関数として注入される（依存性注入、DI）。
interface ChannelHarnessOptions
  extends Omit<
    ChannelStartupOptions,
    'channelLifecycle' | 'killChannelWithLog' | 'handleChannelExit'
  > {
  isRuntimeStopping(): boolean;
  beforeChannelExit(info: HarnessChannel): void;
  handleChannelExit(
    info: HarnessChannel,
    exitInfo: AcpChannelExitInfo | undefined,
  ): void;
  hasNoSessionWork(
    info: HarnessChannel,
    exclusions?: ChannelWorkExclusions,
  ): boolean;
  hasNoWorkspaceWork(info: HarnessChannel): boolean;
  channelShouldReapWhenIdle(info: HarnessChannel): boolean;
  getChannelIdleTimeoutMs(): number | undefined;
  /** A kill or a reap has just marked this channel dying. （kill または reap によって、このチャネルが「終了処理中（dying）」に印付けられた直後に呼ばれる） */
  onChannelTerminationStart?(info: HarnessChannel): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】ハーネスを生成するファクトリ関数。クラスではなくクロージャ（関数内のローカル変数を
// 内部関数が捕捉する仕組み）で状態を隠蔽し、最後に公開メソッドをまとめたオブジェクトを返す。
// Java でいえば private フィールドを持つクラスのインスタンスを返すのと同等。
// 内部状態:
// - channelLifecycle: エンジンごとの現在チャネル・起動中 Promise を持つ表（channel-lifecycle.ts）。
// - keepAliveUntil: preheat で延長された「この時刻までは停止しない」期限（エポックミリ秒）。
// - runtimeOperationReservations: エンジンごとの進行中ランタイム操作数。0 でなければ停止しない。
// - pendingKeepAliveDeadlines: 実行中の preheat が要求している keep-alive 期限（Symbol をキーに一意化）。
// - idleTimers / pendingIdleTimers: 稼働中のアイドルタイマーと、「仕事が終わったらタイマーを始めたい」チャネル。
export function createChannelHarness(options: ChannelHarnessOptions) {
  const {
    initTimeoutMs,
    telemetry,
    isShuttingDown,
    hasNoSessionWork,
    hasNoWorkspaceWork,
    channelShouldReapWhenIdle,
    sessionCount,
  } = options;
  // 【補足】複数実行エンジン構成（executionEngines 指定あり）なら既定は 'legacy'、
  // 単一構成なら undefined をキーにする。以降の Map のキーはこの値。
  const defaultEngine = options.executionEngines ? 'legacy' : undefined;
  const channelLifecycle = createChannelLifecycle(defaultEngine);
  let keepAliveUntil = 0;
  const runtimeOperationReservations = new Map<
    BridgeExecutionEngine | undefined,
    number
  >();
  const pendingKeepAliveDeadlines = new Map<symbol, number>();
  const idleTimers = new Map<HarnessChannel, ReturnType<typeof setTimeout>>();
  const pendingIdleTimers = new Set<HarnessChannel>();

  // 【補足】指定エンジンの現在チャネルのうち、終了処理中（isDying）でないものだけを返す。
  function liveHarnessChannel(
    engine: BridgeExecutionEngine | undefined = defaultEngine,
  ): HarnessChannel | undefined {
    const channel = channelLifecycle.currentFor(engine);
    return channel && !channel.isDying ? channel : undefined;
  }

  // 【補足】チャネルに残作業が無いか（＝停止してよいか）を判定する。
  // 1. セッション関連の作業があれば false。
  // 2. 「セッションが捌けたら退役」指定済みなら、セッションさえ無ければ true（他の作業は待たない）。
  // 3. それ以外は、ワークスペース制御の実行中件数・ワークスペース作業・ランタイム操作予約がすべて 0 なら true。
  function hasNoChannelWork(
    ci: HarnessChannel,
    exclusions?: ChannelWorkExclusions,
  ): boolean {
    if (!hasNoSessionWork(ci, exclusions)) return false;
    if (ci.retireWhenSessionsDrain) return true;
    return (
      ci.workspaceControlInFlight === 0 &&
      hasNoWorkspaceWork(ci) &&
      (runtimeOperationReservations.get(ci.executionEngine) ?? 0) === 0
    );
  }

  // 【補足】アイドルタイマーを取り消す。channel 省略時は全チャネルが対象。
  // 保留中（pendingIdleTimers）の印も同時に消す。
  function cancelIdleTimer(channel?: HarnessChannel): void {
    if (channel) pendingIdleTimers.delete(channel);
    else pendingIdleTimers.clear();
    for (const [owner, timer] of idleTimers) {
      if (channel !== undefined && owner !== channel) continue;
      clearTimeout(timer);
      idleTimers.delete(owner);
    }
  }

  // 【補足】チャネルを即座に終了させる。dying 印付け → 通知 → タイマー・生存監視停止 →
  // terminateChannel（子プロセス終了）の順。失敗しても例外は投げずに stderr へ記録するだけ
  // （呼び出し側の後続処理を止めないため）。context はログ用の理由文字列。
  async function killChannelWithLog(
    ci: HarnessChannel,
    context?: string,
  ): Promise<void> {
    ci.isDying = true;
    options.onChannelTerminationStart?.(ci);
    cancelIdleTimer(ci);
    ci.channelLiveness?.stop();
    await terminateChannel(
      ci.channel,
      initTimeoutMs,
      context ?? 'channel kill',
    ).catch((err) => {
      writeStderrLine(
        `qwen serve: channel kill failed${context ? ` (${context})` : ''}: ${String(err)}`,
      );
    });
  }

  // 【補足】チャネルを「穏やかに」退役させる。セッション作業が無ければ即 kill、
  // あれば retireWhenSessionsDrain を立てて、セッションが全て終わるまで退役を先送りする
  // （実行中の会話を途中で切らないため）。
  async function retireChannelAfterSessionsDrain(
    ci: HarnessChannel,
    context: string,
  ): Promise<void> {
    if (ci.isDying) return;
    if (hasNoSessionWork(ci)) {
      await killChannelWithLog(ci, context);
      return;
    }
    ci.retireWhenSessionsDrain = true;
    writeStderrLine(
      `qwen serve: ${context}; deferring channel retirement until ${sessionCount(ci)} active session(s) drain`,
    );
  }

  // 【補足】エラーがブリッジのタイムアウト（BridgeTimeoutError）だった場合のみ、チャネルを退役させる。
  // タイムアウトは子プロセスが応答不能になっている兆候なので、そのチャネルは以後使わない。
  async function retireChannelOnTimeout(
    ci: HarnessChannel,
    error: unknown,
    context: string,
  ): Promise<void> {
    if (error instanceof BridgeTimeoutError && !ci.isDying) {
      await retireChannelAfterSessionsDrain(ci, context);
    }
  }

  // 【補足】設定上のアイドルタイムアウト（ミリ秒）。不正値・0 以下は 0（＝即停止扱い）。
  // 2_147_483_647 は setTimeout が扱える最大値（32 ビット符号付き整数の上限、約 24.8 日）で、
  // これを超えると Node.js は即座に発火してしまうため上限で丸める。
  function configuredChannelIdleTimeoutMs(): number {
    const raw = options.getChannelIdleTimeoutMs();
    return raw !== undefined && Number.isFinite(raw) && raw > 0
      ? Math.min(raw, 2_147_483_647)
      : 0;
  }

  // 【補足】実際に使うアイドルタイムアウト。既定エンジンのチャネルに限り、preheat による
  // keep-alive 期限（確定済み・実行中の両方）までの残り時間と設定値のうち最大を採用する。
  function resolvedChannelIdleTimeoutMs(engine = defaultEngine): number {
    const configured = configuredChannelIdleTimeoutMs();
    if (engine !== defaultEngine) return configured;
    const now = Date.now();
    let pendingKeepAliveMs = 0;
    for (const deadline of pendingKeepAliveDeadlines.values()) {
      pendingKeepAliveMs = Math.max(pendingKeepAliveMs, deadline - now);
    }
    return Math.max(configured, keepAliveUntil - now, pendingKeepAliveMs);
  }

  // 【補足】アイドルタイマーを開始する。
  // 1. ランタイム停止中・dying・既に現行チャネルでない場合は何もしない。
  // 2. まだ仕事があれば pendingIdleTimers に入れて「後で開始」にする。
  // 3. タイムアウトが 0 以下なら即 kill。
  // 4. それ以外は setTimeout を張り、発火時にもう一度仕事の有無を確認してから kill する
  //    （発火までの間に新しい仕事が来ている可能性があるため）。
  // unref() はこのタイマーだけが残っていても Node.js プロセスの終了を妨げないようにする指定。
  async function startIdleTimer(
    ci: HarnessChannel,
    context?: string,
    exclusions?: ChannelWorkExclusions,
  ): Promise<void> {
    if (
      options.isRuntimeStopping() ||
      ci.isDying ||
      liveHarnessChannel(ci.executionEngine) !== ci
    )
      return;
    if (!hasNoChannelWork(ci, exclusions)) {
      pendingIdleTimers.add(ci);
      return;
    }
    cancelIdleTimer(ci);
    const timeoutMs = resolvedChannelIdleTimeoutMs(ci.executionEngine);
    if (timeoutMs <= 0) {
      await killChannelWithLog(ci, context);
      return;
    }
    const idleTimer = setTimeout(() => {
      idleTimers.delete(ci);
      if (hasNoChannelWork(ci)) {
        writeStderrLine(
          `qwen serve: idle timeout (${timeoutMs}ms) expired, killing channel`,
        );
        void killChannelWithLog(ci, 'idle timeout');
      } else {
        pendingIdleTimers.add(ci);
      }
    }, timeoutMs);
    idleTimers.set(ci, idleTimer);
    idleTimer.unref();
  }

  // 【補足】チャネルを無条件で退役させる（容量回収やユーザー確認済みの停止で使う）。
  // 既定エンジンなら keep-alive 期限もリセットする。killChannelWithLog と違い、
  // terminateChannel の Promise（失敗含む）をそのまま呼び出し元に返す。
  function retireChannel(info: HarnessChannel, context: string) {
    info.isDying = true;
    cancelIdleTimer(info);
    if (info.executionEngine === defaultEngine) keepAliveUntil = 0;
    info.channelLiveness?.stop();
    return terminateChannel(info.channel, initTimeoutMs, context);
  }

  // 【補足】「空になったら回収（reap）」と印付けされたチャネルが、本当に空になっていれば終了させる。
  // 終了失敗は無視する（channel.exited のハンドラが後始末を行うため）。
  async function reapPendingEmptyChannel(
    ci: HarnessChannel,
    opts?: { ignoreRestoreId?: string },
  ): Promise<void> {
    if (!channelShouldReapWhenIdle(ci) || !hasNoChannelWork(ci, opts)) return;
    ci.emptyReapPending = false;
    ci.isDying = true;
    options.onChannelTerminationStart?.(ci);
    ci.channelLiveness?.stop();
    await terminateChannel(
      ci.channel,
      initTimeoutMs,
      'pending empty channel',
    ).catch(() => {
      /* best-effort — channel.exited handler still runs */
      // ベストエフォート（失敗しても channel.exited のハンドラは引き続き実行される）
    });
  }

  // 【補足】ワークスペース制御操作 fn をチャネル上で実行するラッパー。
  // 実行中はアイドルタイマーを止め、workspaceControlInFlight を増やして停止判定から守る。
  // タイムアウトならチャネルを退役させてから例外を再送出する。
  // finally で件数を戻し、空チャネルの回収とアイドルタイマー再開を試みる。
  // recordUse=false なら lastUsedAt（最終使用時刻、容量回収の LRU 判定に使われる【推測】）を更新しない。
  async function withWorkspaceControl<T>(
    ci: HarnessChannel,
    fn: () => Promise<T>,
    recordUse = true,
  ): Promise<T> {
    if (options.isRuntimeStopping())
      throw new WorkspaceDrainingError(options.boundWorkspace ?? '');
    if (liveHarnessChannel(ci.executionEngine) === ci) cancelIdleTimer(ci);
    if (recordUse) ci.lastUsedAt = Date.now();
    ci.workspaceControlInFlight++;
    try {
      return await fn();
    } catch (error) {
      await retireChannelOnTimeout(ci, error, 'workspace control timeout');
      throw error;
    } finally {
      if (recordUse) ci.lastUsedAt = Date.now();
      ci.workspaceControlInFlight = Math.max(
        0,
        ci.workspaceControlInFlight - 1,
      );
      await reapPendingEmptyChannel(ci);
      if (!ci.isDying && liveHarnessChannel(ci.executionEngine) === ci) {
        await startIdleTimer(ci, 'workspace control');
      }
    }
  }

  // 【補足】何らかの作業が解放された後に呼ぶ「後始末」。全チャネルについて
  // 1. 空チャネルの回収を試み、2. タイマー待ち（pending）で未開始かつ仕事が無いチャネルのアイドルタイマーを開始する。
  async function settleReleasedRuntimeWork(context: string): Promise<void> {
    const channels = Array.from(channelLifecycle.values());
    for (const ci of channels) {
      await reapPendingEmptyChannel(ci);
    }
    for (const ci of channels) {
      if (
        !ci.isDying &&
        pendingIdleTimers.has(ci) &&
        !idleTimers.has(ci) &&
        hasNoChannelWork(ci)
      ) {
        await startIdleTimer(ci, context);
      }
    }
  }

  // 【補足】ランタイム操作の予約（参照カウント）。reserve → release を必ず対で呼ぶ前提。
  // 予約中はそのエンジンのチャネルがアイドル停止されない。
  function reserveRuntimeOperation(
    engine: BridgeExecutionEngine | undefined = defaultEngine,
  ): void {
    runtimeOperationReservations.set(
      engine,
      (runtimeOperationReservations.get(engine) ?? 0) + 1,
    );
  }

  function decrementRuntimeOperationReservation(
    engine: BridgeExecutionEngine | undefined = defaultEngine,
  ): void {
    const remaining = (runtimeOperationReservations.get(engine) ?? 0) - 1;
    if (remaining > 0) runtimeOperationReservations.set(engine, remaining);
    else runtimeOperationReservations.delete(engine);
  }

  // 【補足】予約を 1 つ解放し、現行チャネルを「タイマー待ち」に入れてから後始末を行う。
  async function releaseRuntimeOperationReservation(
    context: string,
    engine: BridgeExecutionEngine | undefined = defaultEngine,
  ): Promise<void> {
    decrementRuntimeOperationReservation(engine);
    const channel = liveHarnessChannel(engine);
    if (channel) pendingIdleTimers.add(channel);
    await settleReleasedRuntimeWork(context);
  }

  /**
   * Get-or-create the selected engine's ACP channel. N sessions
   * multiplex onto it via `connection.newSession()`. Concurrent callers
   * coalesce through `inFlightChannelSpawn` so we never spawn two
   * children. Wires up the one-and-only `channel.exited` cleanup on
   * first creation so the late-arriving event tears down ALL
   * multiplexed sessions.
   *
   * 日本語
   * 選択された実行エンジンの ACP チャネルを取得し、無ければ作成する（get-or-create）。
   * N 個のセッションが `connection.newSession()` でこのチャネル上に多重化される。
   * 同時に呼ばれた場合は `inFlightChannelSpawn` を通じて 1 つに合流（coalesce）させるので、
   * 子プロセスを 2 つ起動することはない。初回作成時に唯一の `channel.exited` 後始末処理を
   * 取り付けるので、後から届く終了イベントで多重化された全セッションが片付けられる。
   * 【注意: 実装との差異】`inFlightChannelSpawn` という変数はこのファイルに無く、現在は
   * channelLifecycle.startingFor() / startSpawn() / finishSpawn()（channel-lifecycle.ts）が合流を担う。
   * また exited の後始末は channel-startup.ts 側（handleChannelExit）で取り付けられる。
   */
  async function ensureChannel(
    engine: BridgeExecutionEngine | undefined = defaultEngine,
  ): Promise<HarnessChannel> {
    if (options.isRuntimeStopping())
      throw new WorkspaceDrainingError(options.boundWorkspace ?? '');
    if (isShuttingDown()) {
      throw new Error('AcpSessionBridge is shutting down');
    }
    // Skip a channel that's marked dying — its underlying transport is
    // mid-SIGTERM-or-already-dead and `connection.newSession()` on it
    // would either hang or land the caller with a sessionId that
    // immediately 404s on every follow-up.
    //
    // 日本語
    // 終了処理中（dying）と印付けられたチャネルは使わない。その下の通信路は SIGTERM 処理中か
    // 既に死んでおり、そこで `connection.newSession()` を呼ぶとハングするか、以降のすべての
    // 要求で即 404 になる sessionId を呼び出し元に渡してしまう。
    // 【補足】既存の現行チャネルが見つかった時点でアイドルタイマーを止める（これから使うため）。
    // 起動中のものがあればその Promise を待ち、無ければ channelStartup.start() で新規起動する。
    const current = channelLifecycle.currentFor(engine);
    if (current) cancelIdleTimer(current);
    if (current && !current.isDying) return current;
    const starting = channelLifecycle.startingFor(engine);
    if (starting) return await starting;

    const promise = channelLifecycle.startSpawn(
      () => channelStartup.start(engine),
      engine,
    );
    try {
      return await promise;
    } finally {
      channelLifecycle.finishSpawn(engine);
    }
  }

  // 【補足】チャネルの事前起動（preheat、ウォームアップ）。最初のセッション作成時に子プロセス
  // 起動待ちが発生しないよう、既定エンジンのチャネルを先に起動しておく。
  // - keepAliveMs 指定時は、その期間アイドル停止しないよう keepAliveUntil を延長する。
  //   起動完了前でもアイドル判定に反映されるよう、pendingKeepAliveDeadlines に一時登録する。
  // - 実行中はランタイム操作予約を 1 つ保持し、完了後（finally）に解放して後始末する。
  // 型 `NonNullable<AcpSessionBridge['preheat']>` は「AcpSessionBridge の preheat プロパティの型から
  // undefined/null を除いたもの」で、インターフェースのメソッド型をそのまま借りている。
  // 引数名 options は外側の options（ハーネス引数）をシャドーイング（隠蔽）している点に注意。
  const preheat: NonNullable<AcpSessionBridge['preheat']> = async (options) => {
    if (isShuttingDown()) {
      throw new Error('AcpSessionBridge is shutting down');
    }
    reserveRuntimeOperation();
    const rawKeepAliveMs = options?.keepAliveMs;
    const keepAliveMs =
      rawKeepAliveMs !== undefined &&
      Number.isFinite(rawKeepAliveMs) &&
      rawKeepAliveMs > 0
        ? Math.min(rawKeepAliveMs, 2_147_483_647)
        : undefined;
    const pendingKeepAliveToken =
      keepAliveMs === undefined ? undefined : Symbol();
    if (pendingKeepAliveToken && keepAliveMs !== undefined) {
      pendingKeepAliveDeadlines.set(
        pendingKeepAliveToken,
        Date.now() + keepAliveMs,
      );
    }
    let channel: HarnessChannel | undefined;
    try {
      await telemetry.withSpan(
        'channel.preheat',
        { 'qwen-code.daemon.bridge.operation': 'channel.preheat' },
        async () => {
          const info = await ensureChannel();
          channel = info;
          info.lastUsedAt = Date.now();
          if (keepAliveMs !== undefined) {
            keepAliveUntil = Math.max(keepAliveUntil, Date.now() + keepAliveMs);
          }
        },
      );
    } finally {
      if (pendingKeepAliveToken) {
        pendingKeepAliveDeadlines.delete(pendingKeepAliveToken);
      }
      decrementRuntimeOperationReservation();
      if (
        channel &&
        channelLifecycle.has(channel) &&
        resolvedChannelIdleTimeoutMs() > 0
      ) {
        pendingIdleTimers.add(channel);
      }
      await settleReleasedRuntimeWork('channel preheat');
    }
  };

  // 【補足】子プロセスの起動処理（channel-startup.ts）を生成する。ハーネス引数をそのまま渡しつつ、
  // ハーネス内部の channelLifecycle と kill 処理、そしてチャネル終了時のハンドラを差し込む。
  // 終了時の順序: 生存監視停止 → 通信路不可の通知 → アイドルタイマー解除 → 終了前フック →
  // チャネル表から除去 → 呼び出し元の終了ハンドラ。
  // ensureChannel() より後で宣言されているが、ensureChannel が呼ばれるのは
  // この関数の実行完了後なので参照は問題ない（const の TDZ に引っかからない）。
  const channelStartup = createChannelStartup({
    ...options,
    channelLifecycle,
    killChannelWithLog,
    handleChannelExit(info, exitInfo) {
      info.channelLiveness?.stop();
      options.handleChannelTransportUnavailable(info);
      cancelIdleTimer(info);
      options.beforeChannelExit(info);
      channelLifecycle.remove(info);
      options.handleChannelExit(info, exitInfo);
    },
  });

  // 【補足】ハーネスの公開 API。session-control-plane.ts から `harness.xxx` として使われる。
  // `get current()` はゲッター（getter）で、参照のたびに最新値を返す（Java の getCurrent() 相当）。
  return {
    get current() {
      return channelLifecycle.current;
    },
    get starting() {
      return channelLifecycle.starting;
    },
    currentFor: channelLifecycle.currentFor,
    startingFor: channelLifecycle.startingFor,
    startups: channelLifecycle.startups,
    get epoch() {
      return channelStartup.epoch;
    },
    get runtimeOperationReservations() {
      return Array.from(runtimeOperationReservations.values()).reduce(
        (total, count) => total + count,
        0,
      );
    },
    get pendingKeepAliveCount() {
      return pendingKeepAliveDeadlines.size;
    },
    createConnection: createHarnessConnection,
    // 【補足】worktree（git worktree）付きのセッション作成要求なら、`_meta` に
    // WORKTREE_MCP_DEFER_META_KEY を立てて、子プロセス側で MCP サーバーの初期化を
    // worktree 準備完了まで遅らせるよう指示する。既存の `_meta` は保持する。
    withWorktreeInitialization(
      request: NewSessionRequest,
      worktree: boolean,
    ): NewSessionRequest {
      return worktree
        ? {
            ...request,
            _meta: {
              ...(isRecord(request._meta) ? request._meta : {}),
              [WORKTREE_MCP_DEFER_META_KEY]: true,
            },
          }
        : request;
    },
    // 【補足】セッションの作業ディレクトリ変更（`cd`）を、ACP の拡張メソッド（extMethod）
    // SERVE_CONTROL_EXT_METHODS.sessionCd として子プロセスへ要求する。任意項目は値がある時だけ送る。
    changeSessionCwd(
      channel: HarnessChannel,
      sessionId: string,
      req: ChangeSessionCwdRequest,
    ) {
      return channel.connection.extMethod(SERVE_CONTROL_EXT_METHODS.sessionCd, {
        sessionId,
        path: req.path,
        ...(req.allowedRoots ? { allowedRoots: req.allowedRoots } : {}),
        ...(req.managedRelocation
          ? { managedRelocation: req.managedRelocation }
          : {}),
        ...(req.conversationDirectoryExpectation
          ? {
              conversationDirectoryExpectation:
                req.conversationDirectoryExpectation,
            }
          : {}),
      });
    },
    // 【補足】子プロセスを介さず、ブリッジ（デーモン）プロセス内で core の ShellExecutionService を
    // 使ってシェルコマンドを実行する。端末サイズは 120x40 固定、stdout はストリーミングで onOutput に流す。
    // 5 番目の引数 false は shouldUseNodePty（node-pty による擬似端末 PTY を使わない）指定。
    executeShell(
      command: string,
      cwd: string,
      onOutput: (event: ShellOutputEvent) => void,
      signal: AbortSignal,
    ) {
      return ShellExecutionService.execute(
        command,
        cwd,
        onOutput,
        signal,
        false,
        { terminalWidth: 120, terminalHeight: 40 },
        { streamStdout: true },
      );
    },
    values: channelLifecycle.values,
    has: channelLifecycle.has,
    ensure: ensureChannel,
    configuredChannelIdleTimeoutMs,
    cancelIdleTimer,
    startIdleTimer,
    killChannelWithLog,
    retireChannelAfterSessionsDrain,
    retireChannelOnTimeout,
    hasNoChannelWork,
    reapPendingEmptyChannel,
    withWorkspaceControl,
    reserveRuntimeOperation,
    releaseRuntimeOperationReservation,
    settleReleasedRuntimeWork,
    preheat,
    reclaimIdleChannel(info: HarnessChannel) {
      // Retire only this child; shutdown would permanently seal the bridge.
      // この子プロセスだけを退役させる。shutdown を使うとブリッジ全体が恒久的に閉じてしまう。
      // 【補足】容量回収（capacity reclamation）でアイドルなチャネルを解放する時に使う。
      writeStderrLine(`qwen serve: reclaiming idle ACP channel ${info.id}`);
      return retireChannel(info, 'capacity reclamation');
    },
    stopChannel(info: HarnessChannel) {
      return retireChannel(info, 'user-confirmed workspace stop');
    },
    // 【補足】以下はブリッジ停止（shutdown）時に使う。markDying で新規作業の受付を止め、
    // killAllSync は二度目の Ctrl+C 等の強制終了経路で同期的に子プロセスを kill する。
    markDying(channels: readonly HarnessChannel[]) {
      for (const ci of channels) {
        ci.isDying = true;
        ci.channelLiveness?.stop();
      }
    },
    killAllSync(channels: readonly HarnessChannel[]) {
      for (const info of channels) {
        info.channelLiveness?.stop();
        try {
          info.channel.killSync();
        } catch {
          /* best-effort — already-dead child / pid race */
          // ベストエフォート（子が既に死んでいる / pid の競合は無視する）
        }
      }
    },
    terminate(channel: HarnessChannel) {
      return terminateChannel(
        channel.channel,
        initTimeoutMs,
        'bridge shutdown',
      );
    },
  };
}
