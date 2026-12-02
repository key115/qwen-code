/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP エージェント子プロセス（チャネル）1 本を起動し、
// initialize ハンドシェイクを完了させて「接続可能なチャネル」として公開するまでの処理。
// - createChannelStartup は channel-harness.ts から 1 回呼ばれ、返された start(engine) が
//   新しいチャネルが必要になるたび（channelLifecycle.startSpawn 経由）に呼ばれる。
// - start() の大まかな流れ:
//   1. チャネルファクトリ（spawnChannel.ts 等）で子プロセスを起動（タイムアウト付き）。
//   2. HarnessChannel を構築し、transportFailed / exited の購読を登録して全チャネル集合に追加。
//   3. ACP の initialize を送り、能力交渉（channel-handshake.ts）と起動プロファイル記録を行う。
//   4. 途中で失敗・シャットダウン・早期終了があれば isDying を立てて terminateChannel で片付ける。
//   5. ランタイムエポックを採番して publish し、合意していれば生存監視（channel-liveness.ts）を開始。
import { randomBytes, randomUUID } from 'node:crypto';
import { PRIVATE_ACP_CAPABILITY_ENV } from '@qwen-code/qwen-code-core';
import type {
  AcpChannel,
  AcpChannelExitInfo,
  ChannelFactory,
  ChannelFactoryStartupContext,
} from './channel.js';
import type { HarnessChannel, ChannelLifecycle } from './channel-lifecycle.js';
import type {
  BridgeRuntimeEpochSource,
  BridgeTelemetry,
  BridgeExecutionEngine,
  BridgeOptions,
} from './bridgeOptions.js';
import type { NdJsonQueueLimitError } from './ndJsonStream.js';
import {
  BridgeChannelClosedError,
  BridgeTimeoutError,
  SERVE_STATUS_EXT_METHODS,
} from './status.js';
import { CHANNEL_LIVENESS_VERSION } from './bridgeTypes.js';
import {
  createChannelInitializeRequest,
  negotiateChannelCapabilities,
} from './channel-handshake.js';
import {
  terminateChannel,
  raceChannelUnavailable,
} from './channel-transport.js';
import {
  startChannelLivenessMonitor,
  type ChannelLivenessFailure,
} from './channel-liveness.js';
import {
  sampleChannelProcess,
  type ChannelProcessSample,
} from './channel-process-sample.js';
import { getChannelStartupProfileAttributes } from './channel-startup-profile.js';
import { withTimeout } from './with-timeout.js';
import { writeStderrLine } from './internal/stderrLine.js';

// Single source for the sample-field guards shared by the kill line and the
// grace line: an operator comparing both lines from one incident must see
// one format for the same sample. Field order stays pinned by bridge tests.
//
// 日本語
// kill 時のログ行と猶予延長時のログ行で共有する、サンプルフィールドの整形処理の唯一の定義元:
// 同じインシデントの 2 つの行を見比べる運用者は、同じサンプルについて同じ書式を見る必要がある。
// フィールドの並び順はブリッジのテストで固定されている。
// 【補足】`||` を使うので wchan が空文字（読めなかった）の場合も '?' になる。
function wchanEvidence(sample: ChannelProcessSample | undefined): string {
  return sample?.wchan || '?';
}

// 【補足】RSS をバイトから MB（1048576 = 1024*1024）に変換して文字列化する。サンプルが無ければ '?'。
function rssMbEvidence(sample: ChannelProcessSample | undefined): string {
  return sample ? String(Math.round(sample.rssBytes / 1048576)) : '?';
}

// 【補足】createChannelStartup の依存一式。チャネルハーネス（channel-harness.ts）が自分の状態や
// コールバックをここに渡す（コンストラクターインジェクションに相当）。主なもの:
// - channelFactory / executionEngines: エンジン未指定時と 'legacy' / 'managed' 指定時のファクトリ。
// - boundWorkspace / childEnvOverrides: 子プロセスの作業ディレクトリと環境変数上書き。
// - initTimeoutMs: 起動〜initialize 完了までの合計の上限。
// - runtimeEpochSource: 単調増加するランタイムエポックの採番元。
// - construct/handle*/killChannelWithLog/sessionCount: ハーネス側の処理へのコールバック。
// `Pick<NonNullable<...>, 'legacy' | 'managed'>` は「元の型から指定キーだけを抜き出した型」を作る
// TypeScript のユーティリティ型。
export interface ChannelStartupOptions {
  channelFactory: ChannelFactory;
  executionEngines?: Pick<
    NonNullable<BridgeOptions['executionEngines']>,
    'legacy' | 'managed'
  >;
  boundWorkspace: string;
  childEnvOverrides: Readonly<Record<string, string | undefined>>;
  initTimeoutMs: number;
  telemetry: BridgeTelemetry;
  channelLifecycle: ChannelLifecycle;
  initialRuntimeEpoch: number;
  runtimeEpochSource: BridgeRuntimeEpochSource;
  delegateReadTextFileToClient: boolean;
  isExternalToolGuardRequired(): boolean;
  isShuttingDown(): boolean;
  constructHarnessChannel(
    channel: AcpChannel,
    id: string,
    engine?: BridgeExecutionEngine,
  ): HarnessChannel;
  handleChannelTransportUnavailable(info: HarnessChannel): void;
  handleChannelExit(
    info: HarnessChannel,
    exitInfo: AcpChannelExitInfo | undefined,
  ): void;
  killChannelWithLog(info: HarnessChannel, context: string): Promise<void>;
  sessionCount(info: HarnessChannel): number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】エラーオブジェクトの code を、英数字と `_.-` の 64 文字以内に限ってテレメトリー用に取り出す。
// 任意の文字列をそのまま記録すると秘密情報やユーザーデータが漏れ得るため、形式で絞り込んでいる。
function safeTransportFailureCode(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined;
  const code = error['code'];
  return typeof code === 'string' && /^[a-z0-9_.-]{1,64}$/iu.test(code)
    ? code
    : undefined;
}

// 【補足】NDJSON のキュー上限超過エラー（ndJsonStream.ts の NdJsonQueueLimitError）に限り、
// どの予算が超過したかと各バイト数を `budget:required=..:available=..:cap=..` 形式で要約する。
// 数値以外は '?' にし、生のエラーメッセージは使わない。
function safeTransportFailureDetail(error: unknown): string | undefined {
  if (!isRecord(error) || error['code'] !== 'ndjson_queue_limit_exceeded') {
    return undefined;
  }
  const queueError = error as Partial<NdJsonQueueLimitError>;
  const budget =
    typeof queueError.budget === 'string' &&
    /^[a-z0-9_.-]{1,64}$/iu.test(queueError.budget)
      ? queueError.budget
      : 'unknown';
  const numbers: string[] = [];
  for (const value of [
    queueError.requiredBytes,
    queueError.availableBytes,
    queueError.maxQueuedBytes,
  ]) {
    numbers.push(
      typeof value === 'number' && Number.isFinite(value)
        ? String(Math.max(0, Math.floor(value)))
        : '?',
    );
  }
  return `${budget}:required=${numbers[0]}:available=${numbers[1]}:cap=${numbers[2]}`;
}

// 【補足】引数で分割代入（destructuring）を使い、オプションオブジェクトの各プロパティを
// ローカル変数として受け取っている。戻り値は { epoch（getter）, start } のオブジェクト。
export function createChannelStartup({
  channelFactory,
  executionEngines,
  boundWorkspace,
  childEnvOverrides,
  initTimeoutMs,
  telemetry,
  channelLifecycle,
  initialRuntimeEpoch,
  runtimeEpochSource,
  delegateReadTextFileToClient,
  isExternalToolGuardRequired,
  isShuttingDown,
  constructHarnessChannel,
  handleChannelTransportUnavailable,
  handleChannelExit,
  killChannelWithLog,
  sessionCount,
}: ChannelStartupOptions) {
  let runtimeEpoch = initialRuntimeEpoch;

  async function start(
    engine?: BridgeExecutionEngine,
  ): Promise<HarnessChannel> {
    const factory =
      engine === undefined ? channelFactory : executionEngines![engine];
    // 【補足】子プロセスに「信頼された親（デーモン）」であることを証明するための使い捨ての秘密トークン。
    // 環境変数 PRIVATE_ACP_CAPABILITY_ENV で子へ渡し、initialize 要求にも同じ値を入れて照合させる。
    const privateParentCapability = randomBytes(32).toString('base64url');
    const acpChannelId = randomUUID();
    const startupStartedAt = Date.now();
    // 【補足】起動処理全体の中断用。タイムアウト・失敗時に abort し、ファクトリ側の待機を打ち切る。
    const startupAbort = new AbortController();
    const startup: ChannelFactoryStartupContext = {};
    const factoryPromise = telemetry.withSpan(
      'channel.spawn',
      {
        'qwen-code.daemon.bridge.operation': 'channel.spawn',
        'qwen-code.daemon.channel.reused': false,
        'qwen-code.daemon.acp_channel.id': acpChannelId,
      },
      async () =>
        await factory(
          boundWorkspace,
          {
            ...childEnvOverrides,
            [PRIVATE_ACP_CAPABILITY_ENV]: privateParentCapability,
          },
          startupAbort.signal,
          startup,
        ),
    );
    // 【補足】ファクトリの完了を initTimeoutMs まで待つ。タイムアウトしたら、ファクトリが報告する
    // 具体的な原因（getTimeoutError）を優先して投げる。タイムアウト後に遅れて生成されたチャネルは
    // 孤児にならないよう、後から terminateChannel で片付ける（void で結果を待たずに登録だけする）。
    let channel: AcpChannel;
    try {
      channel = await withTimeout(
        factoryPromise,
        initTimeoutMs,
        'channel factory',
      );
    } catch (error) {
      const failure =
        error instanceof BridgeTimeoutError
          ? (startup.getTimeoutError?.() ?? error)
          : error;
      startupAbort.abort(failure);
      void factoryPromise.then(
        (lateChannel) =>
          terminateChannel(
            lateChannel,
            initTimeoutMs,
            'late channel factory result',
          ).catch((teardownError) => {
            writeStderrLine(
              `qwen serve: late ACP channel teardown failed: ${String(teardownError)}`,
            );
          }),
        () => undefined,
      );
      throw failure;
    }
    let info: HarnessChannel;
    try {
      info = constructHarnessChannel(channel, acpChannelId, engine);
    } catch (error) {
      try {
        channel.killSync();
      } catch {
        // The asynchronous teardown below remains authoritative.
        // 下の非同期の後始末が正式な処理なので、ここでの失敗は無視する。
      }
      try {
        // Raw exit is successful teardown after the forced signal; kill()
        // supplies the bounded failure path when exit is never observed.
        // 強制シグナル送信後に生の exit が来れば後始末は成功とみなす。exit が観測されない場合は
        // kill()（terminateChannel）が時間制限付きの失敗経路を提供する。
        await Promise.race([
          channel.exited.then(() => undefined),
          terminateChannel(
            channel,
            initTimeoutMs,
            'channel construction failure',
          ),
        ]);
      } catch (teardownError) {
        throw new AggregateError(
          [error, teardownError],
          'ACP channel construction and teardown failed',
        );
      }
      throw error;
    }

    const { connection } = info;
    // 【補足】トランスポート失敗時の状態更新。子プロセスはまだ生きている可能性があるが、もう作業を
    // 受け付けないよう isDying を立て、生存監視を止め、ハーネスに通知する。既に終了処理中でなければ
    // 「トランスポートガードが終了の引き金を引いた」と記録する（テレメトリー用）。
    const markTransportFailed = (error: unknown) => {
      if (!info.isDying) {
        info.transportFailureInitiatedTeardown = true;
      }
      info.transportFailed = true;
      info.transportFailureCode = safeTransportFailureCode(error);
      info.transportFailureDetail = safeTransportFailureDetail(error);
      info.isDying = true;
      info.channelLiveness?.stop();
      handleChannelTransportUnavailable(info);
    };
    void channel.transportFailed?.then(
      markTransportFailed,
      markTransportFailed,
    );
    channelLifecycle.track(info);
    // Belt-and-suspenders leak detection. The set is intentionally
    // multi-entry to cover the `killSession`-then-`spawnOrAttach`
    // overlap window (size 2 per engine is legitimate: one dying + one fresh
    // attach-target). Anything higher implies a `channel.exited`
    // handler never fired for some prior channel — a real leak we'd
    // otherwise notice only as gradually-growing RSS over hours.
    // The warning surfaces it the moment it happens. Threshold is
    // 2 per engine because that's the design ceiling; bumping it requires
    // updating both this guard and the comments around
    // `aliveChannels` declaration.
    //
    // 日本語
    // 念のための（belt-and-suspenders）リーク検出。この集合は、`killSession` の後に
    // `spawnOrAttach` が来る重なり期間をカバーするため、意図的に複数エントリを許している
    // （エンジンごとにサイズ 2 は正当: 終了中 1 本 + 新しい接続先 1 本）。それより多いのは、以前の
    // どこかのチャネルで `channel.exited` ハンドラーが発火しなかったことを意味する — そうでなければ
    // 何時間もかけて RSS が徐々に増えることでしか気付けない、本物のリークである。
    // この警告は発生した瞬間にそれを表面化させる。閾値がエンジンごとに 2 なのは、それが設計上の
    // 上限だからであり、変更するにはこのガードと `aliveChannels` 宣言周辺のコメントの両方を
    // 更新する必要がある。
    const engineChannelCount = [...channelLifecycle.values()].filter(
      (candidate) => candidate.executionEngine === engine,
    ).length;
    if (engineChannelCount > 2) {
      writeStderrLine(
        `qwen serve: WARNING engine=${engine ?? 'single'} channelCount=${engineChannelCount} ` +
          `(expected 1, max 2 per engine during killSession-then-spawnOrAttach ` +
          `overlap) — possible channel leak; check that prior channels' ` +
          `channel.exited fired and the handler ran cleanup.`,
      );
    }

    // One-time channel.exited cleanup. The child dying takes ALL
    // multiplexed sessions with it — iterate `sessionIds` (snapshot
    // first to be safe against concurrent killSession during
    // iteration), publish `session_died` on each session's bus,
    // remove from byId / defaultEntry / pending tables.
    //
    // Registered BEFORE the `initialize` await so init-failure /
    // child-crash / late-shutdown all converge here. During
    // handshake `sessionIds` is empty — the cleanup loop no-ops,
    // the stderr line still fires, and `aliveChannels.delete(info)`
    // clears the entry through the normal exit path.
    //
    // BkUyD: drop from `aliveChannels` ONLY when the OS process is
    // actually gone. Async kill paths mark `isDying = true` but
    // leave the entry in `aliveChannels` until this handler fires,
    // so `killAllSync` still has a reference to fire SIGKILL during
    // the SIGTERM grace window — even if a concurrent `spawnOrAttach`
    // has already reassigned `channelInfo` to a fresh channel.
    //
    // 日本語
    // 1 回限りの channel.exited 時の片付け。子プロセスが死ぬと、多重化されていたすべての
    // セッションが道連れになる — `sessionIds` を走査し（走査中の並行 killSession に備えて先に
    // スナップショットを取る）、各セッションのバスに `session_died` を発行し、byId / defaultEntry /
    // 保留テーブルから削除する。
    //
    // `initialize` を await する「前に」登録するので、初期化失敗・子プロセスのクラッシュ・
    // 遅延シャットダウンのすべてがここに集約される。ハンドシェイク中は `sessionIds` が空なので
    // 片付けのループは何もしないが、stderr への出力は行われ、`aliveChannels.delete(info)` が
    // 通常の終了経路でエントリを消す。
    //
    // BkUyD: `aliveChannels` から外すのは、OS プロセスが実際に消えたとき「だけ」。非同期の kill
    // 経路は `isDying = true` を立てるが、このハンドラーが発火するまでエントリを `aliveChannels` に
    // 残す。そのため、並行する `spawnOrAttach` が既に `channelInfo` を新しいチャネルに
    // 差し替えていても、`killAllSync` は SIGTERM 猶予期間中に SIGKILL を送るための参照を持てる。
    // 【補足】実際の片付けはハーネス側の handleChannelExit（channel-harness.ts）が行う。
    void channel.exited.then((exitInfo) => {
      handleChannelExit(info, exitInfo);
    });

    // Initialize handshake. The channel is already in
    // `aliveChannels` and the `channel.exited` handler above is
    // registered, so failure paths (init throw, timeout, late
    // shutdown) only need to mark dying + kill — the handler does
    // the alive-set cleanup when the OS reaps the child.
    //
    // 日本語
    // initialize ハンドシェイク。チャネルは既に `aliveChannels` に入っており、上の
    // `channel.exited` ハンドラーも登録済みなので、失敗経路（初期化の例外、タイムアウト、遅延
    // シャットダウン）は dying を立てて kill するだけでよい — OS が子プロセスを回収したときに
    // ハンドラーが生存集合の片付けを行う。
    // 【補足】タイムアウトはファクトリで使った分を差し引いた残り時間（最低 1ms）。
    // raceChannelUnavailable により、待機中に子が死ねば BridgeChannelClosedError で即座に失敗する。
    let channelLivenessNegotiated = false;
    try {
      await telemetry.withSpan(
        'channel.initialize',
        {
          'qwen-code.daemon.bridge.operation': 'channel.initialize',
          'qwen-code.daemon.acp_channel.id': acpChannelId,
        },
        async () => {
          const remainingStartupMs = Math.max(
            1,
            initTimeoutMs - (Date.now() - startupStartedAt),
          );
          const response = await withTimeout(
            raceChannelUnavailable(
              channel,
              connection.initialize(
                createChannelInitializeRequest(
                  privateParentCapability,
                  delegateReadTextFileToClient,
                ),
              ),
              'during initialize',
            ),
            remainingStartupMs,
            'initialize',
          );
          const capabilities = negotiateChannelCapabilities(
            response,
            isExternalToolGuardRequired(),
          );
          info.retirementReceipts = capabilities.retirementReceipts;
          if (capabilities.activeWork) {
            info.activeWork = { ...capabilities.activeWork, seq: 0 };
          }
          channelLivenessNegotiated = capabilities.channelLiveness;
          try {
            const attributes = getChannelStartupProfileAttributes(
              response,
              Date.now(),
              initTimeoutMs,
            );
            if (attributes && telemetry.setActiveSpanAttributes) {
              telemetry.setActiveSpanAttributes(attributes);
            }
          } catch {
            // Startup profiling must not affect bridge behavior.
            // 起動プロファイリングがブリッジの動作に影響してはならない（例外は握りつぶす）。
          }
          return response;
        },
      );
    } catch (err) {
      // Mark the half-initialized channel as dying/unavailable, then
      // kill it. Coalesced callers (`inFlightChannelSpawn` branch in
      // `ensureChannel`) observe the same rejection on this promise
      // and propagate it to their callers; the `inFlightSpawns`
      // tracker is cleared in `spawnOrAttach`'s finally so a follow-
      // up call retries cleanly. The `channel.exited` handler
      // registered earlier removes `info` from `aliveChannels` once
      // the OS reaps the child. `isDying` here is the cross-path
      // invariant marker (matches `killSession` / `doSpawn`-
      // newSession-failure / `shutdown`): "any channel in
      // `aliveChannels` with `isDying === true` is mid-teardown."
      //
      // 日本語
      // 初期化が半端なチャネルを終了中/使用不能としてマークしてから kill する。合流した呼び出し元
      // （`ensureChannel` の `inFlightChannelSpawn` 分岐）はこの Promise で同じ reject を観測し、
      // 自分の呼び出し元へ伝播する。`inFlightSpawns` の追跡は `spawnOrAttach` の finally で
      // クリアされるので、後続の呼び出しはきれいに再試行できる。先に登録した `channel.exited`
      // ハンドラーが、OS が子を回収した時点で `info` を `aliveChannels` から削除する。ここでの
      // `isDying` は経路をまたぐ不変条件のマーカー（`killSession` / `doSpawn` の newSession 失敗 /
      // `shutdown` と同じ）: 「`aliveChannels` 内で `isDying === true` のチャネルは後始末の最中」。
      info.isDying = true;
      startupAbort.abort(err);
      await terminateChannel(
        channel,
        initTimeoutMs,
        'channel initialization failure',
      ).catch(() => undefined);
      throw err;
    }

    // 【補足】ハンドシェイク中に別経路（トランスポート失敗等）で終了処理が始まっていた場合。
    if (info.isDying) {
      await channel.kill().catch(() => {});
      throw new BridgeChannelClosedError('during initialize');
    }

    // Late-shutdown re-check: if shutdown flipped during the
    // handshake, tear this channel down rather than leak past
    // `process.exit(0)`. Same cleanup pattern as the init-failure
    // path: mark dying + kill, let the exited handler reap.
    //
    // 日本語
    // 遅延シャットダウンの再確認: ハンドシェイク中にシャットダウンに切り替わっていたら、
    // `process.exit(0)` の後まで漏れ出さないよう、このチャネルを破棄する。初期化失敗経路と同じ
    // 片付けパターン: dying を立てて kill し、回収は exited ハンドラーに任せる。
    if (isShuttingDown()) {
      info.isDying = true;
      startupAbort.abort(new Error('AcpSessionBridge is shutting down'));
      await terminateChannel(channel, initTimeoutMs, 'late shutdown').catch(
        () => undefined,
      );
      throw new Error('AcpSessionBridge is shutting down');
    }
    // 【補足】ハンドシェイク中に子が終了し、exited ハンドラーで既に集合から外されていた場合。
    if (!channelLifecycle.has(info)) {
      info.isDying = true;
      const error = new BridgeChannelClosedError(
        'during channel initialization',
      );
      startupAbort.abort(error);
      await terminateChannel(
        channel,
        initTimeoutMs,
        'exited during initialization',
      ).catch(() => undefined);
      throw error;
    }

    // Handshake succeeded — now publish the channel as the
    // attach-available slot. `channelInfo` is assigned LAST so
    // `ensureChannel`'s fast-path (`if (channelInfo && !.isDying)`)
    // never returns a still-handshaking channel to a concurrent
    // caller.
    //
    // 日本語
    // ハンドシェイク成功 — ここで初めてチャネルを接続可能な枠として公開する。`channelInfo` を
    // 「最後に」代入するので、`ensureChannel` の高速経路（`if (channelInfo && !.isDying)`）が
    // ハンドシェイク中のチャネルを並行する呼び出し元に返すことはない。
    // 【補足】ランタイムエポックは単調増加でなければならない（古いチャネル由来の応答・セッションを
    // 新しいものと区別するための世代番号【推測】）。採番元が不正な値を返したらチャネルを破棄して失敗させる。
    const previousRuntimeEpoch = runtimeEpochSource.current();
    const nextRuntimeEpoch = runtimeEpochSource.allocate();
    if (
      !Number.isSafeInteger(previousRuntimeEpoch) ||
      previousRuntimeEpoch < runtimeEpoch ||
      !Number.isSafeInteger(nextRuntimeEpoch) ||
      nextRuntimeEpoch <= previousRuntimeEpoch
    ) {
      info.isDying = true;
      const epochError = new Error(
        `Runtime epoch source must increase monotonically (local=${runtimeEpoch}, current=${previousRuntimeEpoch}, next=${nextRuntimeEpoch}).`,
      );
      startupAbort.abort(epochError);
      await terminateChannel(
        channel,
        initTimeoutMs,
        'invalid runtime epoch',
      ).catch(() => undefined);
      throw epochError;
    }
    runtimeEpoch = nextRuntimeEpoch;
    info.runtimeEpoch = nextRuntimeEpoch;
    info.lastUsedAt = Date.now();
    channelLifecycle.publish(info);
    info.handshakeComplete = true;
    // 【補足】子プロセスが生存監視に対応している場合だけ監視を開始する。失敗時は:
    // 1. markTransportFailed で使用不能にする。
    // 2. 証拠（pid/state/wchan/CPU 差分/RSS 等）をテレメトリーイベントと stderr に出す。
    // 3. transportGuard があれば fail()（後始末はトランスポート側が行う）、無ければ kill する。
    if (channelLivenessNegotiated) {
      const failChannelLiveness = (error: ChannelLivenessFailure) => {
        if (info.isDying || !channelLifecycle.has(info)) return;
        markTransportFailed(error);
        const evidence = error.evidence;
        const sample = evidence?.lastSample;
        telemetry.event('channel.liveness_failed', {
          'qwen-code.daemon.acp_channel.id': info.id,
          'qwen-code.daemon.channel.session_count': sessionCount(info),
          'qwen-code.daemon.channel.transport_error_code': error.code,
          // Per-field guards: the attribute contract admits no undefined
          // values, and numeric zero (a zero-CPU stall's cpu_delta_ticks)
          // is evidence, so guard numerics on !== undefined, not truthiness.
          // フィールドごとのガード: 属性の契約は undefined の値を許さず、数値のゼロ（CPU ゼロの停止での
          // cpu_delta_ticks）も証拠なので、数値は真偽値ではなく !== undefined で判定する。
          // 【補足】`...(条件 ? {...} : {})` は条件付きでプロパティを追加するスプレッド構文の定番パターン。
          ...(evidence
            ? {
                ...(info.channel.pid !== undefined
                  ? {
                      'qwen-code.daemon.channel.liveness.pid': info.channel.pid,
                    }
                  : {}),
                ...(sample
                  ? {
                      'qwen-code.daemon.channel.liveness.state': sample.state,
                      ...(sample.wchan
                        ? {
                            'qwen-code.daemon.channel.liveness.wchan':
                              sample.wchan,
                          }
                        : {}),
                      'qwen-code.daemon.channel.liveness.rss_bytes':
                        sample.rssBytes,
                    }
                  : {}),
                ...(evidence.lastCpuDeltaTicks !== undefined
                  ? {
                      'qwen-code.daemon.channel.liveness.cpu_delta_ticks':
                        evidence.lastCpuDeltaTicks,
                    }
                  : {}),
                'qwen-code.daemon.channel.liveness.busy_extensions':
                  evidence.busyExtensions,
                'qwen-code.daemon.channel.liveness.consecutive_timeouts':
                  evidence.consecutiveTimeouts,
              }
            : {}),
        });
        // SIGKILL destroys the scene; the evidence must land in the log
        // before the kill so the next incident is triageable.
        // SIGKILL で現場が消えてしまうので、次のインシデントを調査できるよう、証拠は kill より前に
        // ログへ書き出さなければならない。
        const evidenceSuffix = evidence
          ? ` pid=${info.channel.pid ?? '?'} state=${sample?.state ?? '?'} wchan=${wchanEvidence(sample)} cpuDelta=${evidence.lastCpuDeltaTicks ?? '?'} busy=${evidence.busyExtensions} timeouts=${evidence.consecutiveTimeouts} rssMB=${rssMbEvidence(sample)}`
          : '';
        writeStderrLine(
          `qwen serve: channel liveness failed (${error.code})${evidenceSuffix}; killing channel`,
        );
        if (info.channel.transportGuard) {
          info.channel.transportGuard.fail(error);
        } else {
          void killChannelWithLog(info, 'channel liveness failure');
        }
      };
      info.channelLiveness = startChannelLivenessMonitor({
        probe: (nonce) =>
          info.connection.extMethod(SERVE_STATUS_EXT_METHODS.channelPing, {
            v: CHANNEL_LIVENESS_VERSION,
            nonce,
          }),
        sampleProcess: () => sampleChannelProcess(info.channel.pid),
        onBusyExtension: ({ extension, limit, cpuDeltaTicks, sample }) => {
          const graceSuffix = sample
            ? ` state=${sample.state} wchan=${wchanEvidence(sample)} rssMB=${rssMbEvidence(sample)}`
            : '';
          writeStderrLine(
            `qwen serve: channel liveness probe timed out but agent pid=${info.channel.pid ?? '?'} consumed CPU (${cpuDeltaTicks} ticks)${graceSuffix}; extending grace ${extension}/${limit}`,
          );
        },
        onFailure: failChannelLiveness,
        isActive: () =>
          channelLifecycle.currentFor(engine) === info &&
          channelLifecycle.has(info) &&
          !info.isDying &&
          !isShuttingDown(),
      });
    }
    telemetry.metrics?.channelLifecycle('spawn');
    return info;
  }

  return {
    get epoch() {
      return runtimeEpoch;
    },
    start,
  };
}
