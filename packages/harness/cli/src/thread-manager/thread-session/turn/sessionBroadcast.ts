/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHookDiagnosticsPublisher } from '../../../hookDiagnostics.js';
import type { LoadedSettings } from '../../../config/settings.js';

/**
 * 会话状态广播面：七类 `ThreadNotice` 的会话级生产者，每会话一份。
 * 只产语义通知、不构造帧；`system` 与 subtype、`uuid` 与 `session_id` 信封、蛇形字段名归宿主。
 * 不得 import headlessSession 的任何符号。
 *
 * 日本語
 * セッション状態のブロードキャスト層：7 種類の `ThreadNotice` をセッション単位で生成する役。
 * セッションごとに 1 つ作られる。意味的な通知（semantic notice）だけを作り、ワイヤーフレームは組み立てない。
 * `system` と subtype、`uuid`・`session_id` のエンベロープ、スネークケースのフィールド名はホスト側の責務。
 * headlessSession のシンボルを一切 import してはならない。
 */

// 【補足】このファイルの役割:
// - 1 つのスレッドセッションについて、「状態が変わったこと」をホスト（SDK クライアントや daemon）へ
//   知らせる通知を生成する。対象は 権限ポリシー / 利用可能モデル一覧 / 権限モード（status）/
//   artifact 一覧 / hook 診断 / スラッシュコマンド一覧 / goal / plan モード の各変更。
// - 呼び出し元: thread-manager/thread-session/threadSession.ts が createSessionBroadcast() で生成し、
//   initialize 完了後に startAfterInitialize()、セッション終了時に dispose() を呼ぶ。
// - 通知のデータ源は主に coreEvents（プロセス全体で 1 つのイベントバス）。複数セッションが同じ
//   プロセスにいるため、onSessionEvent で自セッション分だけ受け取り、さらに「前回値と比較して
//   変わったときだけ送る」ことで他セッションの変更が混ざる（串台＝混線）のを防いでいる。
// - stream-json 出力モード以外では通知をほぼ出さない（isStreamJson の分岐）。

import { isDeepStrictEqual } from 'node:util';
import {
  CoreEvent,
  coreEvents,
  OutputFormat,
  runLogger,
  type Config,
  type PermissionPolicySnapshot,
  type GoalClearedPayload,
  type GoalUpdatedPayload,
  type PlanStateChangedPayload,
  type QueryEvent,
  type SlashCommand as SDKSlashCommand,
} from '@qwen-code/core';
import { buildSessionPermissionPolicy } from '../initialize/sessionInitializeSnapshot.js';
import type { SessionQueryRunner } from '../query/sessionQueryRunner.js';
import { getSdkPermissionMode } from '../../../session/permissionMode.js';
import {
  createSessionArtifactRuntime,
  type SessionArtifactRuntime,
} from '../../../session/artifacts/sessionArtifactRuntime.js';
import {
  buildSdkCommandSnapshot,
  SdkCommandCatalogPublisher,
} from '../../../sdkCommandCatalog.js';
import { buildGoalSnapshot } from '../../../utils/goalControlProtocol.js';
import { buildAvailableModelsSnapshot } from '../../../worker/availableModelsSnapshot.js';
import type { ThreadNotice } from '../contract/hostContext.js';
import type { ThreadSessionDeclarations } from '../contract/threadSessionTypes.js';

/** artifact 观察 flush 的超时上界。 （artifact 観測キューを flush する際のタイムアウト上限） */
const ARTIFACT_FLUSH_TIMEOUT_MS = 1000;

// 【補足】以下 2 関数は、ホストが initialize 時に「この通知を受け取れる」と宣言したかを判定する。
// 古いクライアントは未知の通知を受け取ると困るため、宣言（declarations）が true の場合だけ送る。

function supportsSdkAvailableModelsUpdate(
  declarations: ThreadSessionDeclarations,
): boolean {
  return declarations.supportsAvailableModelsUpdate === true;
}

function supportsSdkCommandsChanged(
  declarations: ThreadSessionDeclarations,
): boolean {
  return declarations.supportsCommandsChanged === true;
}

export interface SessionBroadcastParams {
  readonly config: Config;
  readonly sessionId: string;
  /**
   * 出站写一条语义通知；subtype 字符串、`uuid` 与 `session_id` 信封、蛇形字段名归宿主。
   *
   * 日本語
   * 意味的な通知を 1 件外部へ書き出す。subtype 文字列、`uuid`・`session_id` のエンベロープ、
   * スネークケースのフィールド名への変換はホスト側の責務。
   */
  readonly emitNotice: (notice: ThreadNotice) => void;
  /** runner 是懒建的；持久状态不依赖它，transcript 历史合并才读取它的消息快照。 （runner は遅延生成される。永続状態はこれに依存せず、transcript 履歴のマージ時だけそのメッセージスナップショットを読む） */
  readonly getQueryRunner: () => SessionQueryRunner | null;
  readonly getSettings: () => LoadedSettings;
  /**
   * `initialize` 决定的控制面形态，决定 permissionMode 取原始视图还是 SDK 映射视图。
   * 装配之后才定，因此用 getter 读。
   *
   * 日本語
   * `initialize` で決まるコントロール面の形態。permissionMode を「生の値」で返すか
   * 「SDK 向けにマッピングした値」で返すかを決める。組み立て後に確定するので getter で読む。
   */
  readonly isIndependentPlanModeControls: () => boolean;
}

export interface SessionBroadcast {
  /**
   * `initialize` 成功、回包与 `system/init` 都已出门之后调用。命令目录的初始快照取自
   * 回包里的 `commands`，避免 publisher 把已经报过的目录再发一遍。
   *
   * 日本語
   * `initialize` が成功し、その応答と `system/init` の両方が送出された後に呼ぶ。コマンド一覧の
   * 初期スナップショットは応答内の `commands` を使う。publisher が既に報告済みの一覧を
   * もう一度送ってしまうのを避けるため。
   */
  startAfterInitialize(options: {
    declarations: ThreadSessionDeclarations;
    initialCommands: readonly SDKSlashCommand[];
  }): void;
  /** 发 `system/init` 之后调用：先恢复持久状态，再按可用性合并 runner 历史。 （`system/init` 送出後に呼ぶ。まず永続化された状態を復元し、runner があればその履歴をマージする） */
  initializeArtifacts(): Promise<void>;
  /** turn 循环的每个原始 QueryEvent 都要喂进来，否则 artifact 快照永远是空的。 （ターンループの生の QueryEvent をすべて渡すこと。渡さないと artifact スナップショットは空のままになる） */
  observeQueryEvent(event: QueryEvent): void;
  /** 最终 assistant 出站前等待本轮 artifact observation 完成。 （最終 assistant メッセージを送る前に、このターンの artifact 観測の完了を待つ） */
  waitForArtifacts(): Promise<void>;
  /** 每会话独占的 artifact 运行时；host refresh 与 `resolve_session_artifacts` 要用。 （セッション専有の artifact ランタイム。ホストの refresh と `resolve_session_artifacts` が使う） */
  readonly artifactRuntime: SessionArtifactRuntime;
  /** 会话关闭时调用：停派发 → 等在途 → 退订。幂等。 （セッション終了時に呼ぶ：配信停止 → 処理中の完了待ち → 購読解除。何度呼んでも安全＝冪等） */
  dispose(): Promise<void>;
}

// 【補足】ファクトリ関数。Java ならクラス + コンストラクタで書くところを、TypeScript ではクロージャ
// （関数内のローカル変数を内側の関数が保持する仕組み）で private 状態を持ち、メソッドを持つ
// オブジェクトリテラルを返す形で実装している。

export function createSessionBroadcast(
  params: SessionBroadcastParams,
): SessionBroadcast {
  const {
    config,
    sessionId,
    emitNotice,
    getQueryRunner,
    isIndependentPlanModeControls,
  } = params;
  const isStreamJson = config.getOutputFormat() === OutputFormat.STREAM_JSON;

  let disposed = false;
  let unsubscribePermissionPolicy: (() => void) | undefined;
  let lastPermissionPolicy: PermissionPolicySnapshot | undefined;
  // 【補足】権限ポリシー（allow/deny ルール等）の現在値を組み立て、前回送った値と深い比較
  // （isDeepStrictEqual）で同じなら送らない。変化したときだけ permissionPolicyChanged を通知する。
  const publishPermissionPolicy = (): void => {
    if (disposed) return;
    const policy = buildSessionPermissionPolicy(config);
    if (isDeepStrictEqual(lastPermissionPolicy, policy)) return;
    lastPermissionPolicy = policy;
    emitNoticeLogged({ kind: 'permissionPolicyChanged', policy });
  };

  // 广播出站统一经这里打点：只记 kind，通知负载（模型目录、命令目录、goal 快照等）
  // 体积大且可能带用户内容，刻意不进日志。
  // 日本語
  // ブロードキャストの送出はすべてここを通してログを取る。記録するのは kind だけ。通知の中身
  // （モデル一覧、コマンド一覧、goal スナップショット等）は大きく、ユーザーの内容を含み得るため
  // 意図的にログへ出さない。
  const emitNoticeLogged = (notice: ThreadNotice): void => {
    runLogger.log('[thread-session] broadcast notice', {
      sessionId,
      kind: notice.kind,
    });
    emitNotice(notice);
  };

  // ── available_models_update ────────────────────────────────────────────────
  // （利用可能モデル一覧の更新通知）
  // 【補足】publishModelState の流れ:
  //   1. revision を 1 増やし、開始時点の model / identity / sessionId を控える。
  //   2. await でモデル一覧スナップショットを非同期に作る（この間に別の呼び出しが走り得る）。
  //   3. 完了時、revision が最新でない・モデルやセッションが途中で変わった・dispose 済みなら破棄
  //      （古い結果で新しい状態を上書きしないための「世代チェック」）。
  //   4. force でなく fingerprint が前回と同じなら送らない。違えば送って fingerprint を更新。
  let modelStatePublisherStarted = false;
  let lastModelStateFingerprint: string | null = null;
  let modelStateRevision = 0;
  const publishModelState = async (force = false): Promise<void> => {
    if (!modelStatePublisherStarted || disposed) return;
    // 快照仍要读：fingerprint 自比对是「变了才发」的唯一依据。models 是原始目录快照，
    // wire 投影归宿主。
    // 日本語
    // スナップショットはやはり読む必要がある。fingerprint の自己比較が「変わったときだけ送る」
    // 唯一の判断材料だから。models は生の一覧スナップショットで、ワイヤー形式への変換はホスト側。
    const revision = ++modelStateRevision;
    const model = config.getModel();
    const identity = config.getModelRequestIdentity();
    const targetSessionId = config.getSessionId();
    try {
      const snapshot = await buildAvailableModelsSnapshot(config);
      if (
        !modelStatePublisherStarted ||
        disposed ||
        revision !== modelStateRevision ||
        model !== config.getModel() ||
        identity !== config.getModelRequestIdentity() ||
        targetSessionId !== config.getSessionId()
      )
        return;
      if (!force && snapshot.fingerprint === lastModelStateFingerprint) return;
      emitNoticeLogged({
        kind: 'availableModelsChanged',
        models: snapshot.models,
        currentModel: snapshot.currentModel,
      });
      lastModelStateFingerprint = snapshot.fingerprint;
    } catch (error) {
      runLogger.warn('[thread-session] 模型目录发布失败', { sessionId, error });
    }
  };

  // ── status ─────────────────────────────────────────────────────────────────
  // ── 状態 ─────────────────────────────────────────────────────────────────
  // （status 通知: 権限モード（permission mode）が変わったことを知らせる）
  let lastRawPermissionMode = config.getPermissionMode();
  const reportSessionMode = (): void => {
    if (disposed) return;
    // 订阅已按本会话过滤；自比对保留为第二道挡板：忽略 payload、回读自己的 config。
    // （購読は既に自セッションで絞り込まれているが、自己比較を第二の防壁として残す。
    //   イベントの payload は無視し、自分の config を読み直す）
    const rawMode = config.getPermissionMode();
    if (rawMode === lastRawPermissionMode) return;
    lastRawPermissionMode = rawMode;
    // `status: null` 是帧上的遗留形状，由宿主补齐；通知只带解析后的 permissionMode。
    // （フレーム上の `status: null` は互換のための旧形式でホストが補う。通知には解決済みの
    //   permissionMode だけを載せる）
    emitNoticeLogged({
      kind: 'statusChanged',
      permissionMode: isIndependentPlanModeControls()
        ? rawMode
        : getSdkPermissionMode(config),
    });
  };

  // ── artifacts_update ───────────────────────────────────────────────────────
  // 【補足】artifact（会話中に生成・変更されたファイル等の成果物）の一覧を追跡する。
  // artifactQueue は Promise を数珠つなぎにした「直列実行キュー」。.then() で次の処理を
  // つなげることで、非同期の観測処理が到着順に 1 つずつ実行される（Java の単一スレッド
  // Executor に近い）。各段の .catch() で失敗を握りつぶし、キュー全体が止まらないようにしている。
  const artifactRuntime = createSessionArtifactRuntime(config);
  let artifactStateInitialization: Promise<void> | null = null;
  let artifactHistoryInitialization: Promise<void> | null = null;
  let artifactQueue: Promise<void> = Promise.resolve();
  /** 停止接纳新的观察必须在 flush 之前，否则 teardown 期间落进来的事件永远等不到 flush。 （新しい観測の受け付け停止は flush より前に行うこと。さもないと終了処理中に来たイベントが永遠に flush されない） */
  let admitArtifactObservations = true;
  const disposeArtifactSubscription = artifactRuntime.subscribe(
    (artifacts, observation) => {
      if (!isStreamJson || disposed) return;
      // artifacts 是运行时给的快照，原样透传；宿主渲染成 `artifacts_update` 帧。
      // （artifacts はランタイムが渡すスナップショットで、そのまま渡す。ホストが
      //   `artifacts_update` フレームに変換する）
      emitNoticeLogged({
        kind: 'artifactsChanged',
        artifacts,
        ...(observation?.changedArtifacts
          ? { changedArtifacts: observation.changedArtifacts }
          : {}),
      });
    },
  );

  // 【補足】`??=` は「左辺が null/undefined のときだけ代入」。初期化 Promise を一度だけ作り、
  // 以後の呼び出しは同じ Promise を await する（多重初期化を防ぐメモ化）。
  // 1 段目: 永続化された artifact 状態を復元（空のメッセージ列で initialize）。
  // 2 段目: runner がいればその会話履歴から artifact を再構築（forcePublish: false で通知は抑制）。
  const initializeArtifacts = async (): Promise<void> => {
    artifactStateInitialization ??= artifactRuntime
      .initialize([])
      .then(() => undefined);
    await artifactStateInitialization;
    const runner = getQueryRunner();
    if (!runner) return;
    artifactHistoryInitialization ??= artifactRuntime
      .initialize(runner.getMessages(), { forcePublish: false })
      .then(() => undefined);
    await artifactHistoryInitialization;
  };

  const observeQueryEvent = (event: QueryEvent): void => {
    if (!admitArtifactObservations) return;
    artifactQueue = artifactQueue
      .then(async () => {
        await initializeArtifacts();
        await artifactRuntime.observeEvent(event);
      })
      .catch((error) => {
        runLogger.warn('[thread-session] artifact observation failed', {
          sessionId,
          error,
        });
      });
  };

  // 【補足】キューに溜まった観測処理の完了を待つが、最大 ARTIFACT_FLUSH_TIMEOUT_MS で打ち切る。
  // Promise.race は先に決着した方を採用する。観測処理が詰まってもセッション終了が
  // 永久にブロックされないようにするための保険。
  const flushArtifactQueue = async (): Promise<void> => {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      artifactQueue.then(() => 'flushed' as const),
      new Promise<'timeout'>((resolve) => {
        timeout = setTimeout(
          () => resolve('timeout'),
          ARTIFACT_FLUSH_TIMEOUT_MS,
        );
      }),
    ]);
    if (timeout) clearTimeout(timeout);
    if (outcome === 'timeout') {
      runLogger.warn(
        `[thread-session] artifact flush timed out after ${ARTIFACT_FLUSH_TIMEOUT_MS}ms`,
        { sessionId },
      );
    }
  };

  // Static diagnostics are snapshots, independent of Hook execution events.
  // 静的な診断はスナップショットであり、フック実行イベントとは独立している。
  const hookDiagnostics = isStreamJson
    ? createHookDiagnosticsPublisher({
        config,
        getSettings: params.getSettings,
        publish: (snapshot) =>
          emitNoticeLogged({ kind: 'hookDiagnostics', snapshot }),
      })
    : undefined;
  // ── commands_changed ───────────────────────────────────────────────────────
  // （スラッシュコマンド一覧の変更通知）
  let commandCatalogPublisher: SdkCommandCatalogPublisher | undefined;
  let closeCommandCatalogAdmission: (() => void) | undefined;

  // ── coreEvents 订阅 ────────────────────────────────────────────────────────
  // （coreEvents の購読）
  // 【補足】unsubs には購読解除関数を溜めておき、dispose 時にまとめて呼ぶ。
  const unsubs: Array<() => void> = [];
  if (isStreamJson) {
    // ModelChanged 是会话级事件，走 onSessionEvent 过滤；ModelInfoChanged 是进程级事件，
    // 无法按归属过滤，串台靠 fingerprint 自比对吃掉。两个 handler 都忽略 payload、回读 config。
    // 日本語
    // ModelChanged はセッション単位のイベントなので onSessionEvent で絞り込む。ModelInfoChanged は
    // プロセス単位のイベントで所属セッションを判別できないため、他セッション由来の混線は
    // fingerprint の自己比較で吸収する。どちらのハンドラも payload は無視して config を読み直す。
    const handleModelStateChange = () => {
      void publishModelState();
    };
    unsubs.push(
      coreEvents.onSessionEvent(
        CoreEvent.ModelChanged,
        sessionId,
        handleModelStateChange,
      ),
    );
    coreEvents.on(CoreEvent.ModelInfoChanged, handleModelStateChange);
    unsubs.push(() => {
      coreEvents.off(CoreEvent.ModelInfoChanged, handleModelStateChange);
    });

    const publisher = new SdkCommandCatalogPublisher(
      () => buildSdkCommandSnapshot(config),
      (commands) => {
        // commands 是命令目录快照，原样透传；宿主渲染成 `commands_changed` 帧。
        // （commands はコマンド一覧のスナップショットでそのまま渡す。ホストが
        //   `commands_changed` フレームに変換する）
        emitNoticeLogged({ kind: 'commandsChanged', commands });
      },
    );
    commandCatalogPublisher = publisher;
    // `config.getStartupRuntime()` 是每会话 Config 自带的，不是进程单例，
    // 因此这条订阅天然按会话隔离。
    // （`config.getStartupRuntime()` はセッションごとの Config が持つものでプロセス単一の
    //   シングルトンではないため、この購読は自然にセッション単位で分離される）
    const unsubscribeCommands = config
      .getStartupRuntime()
      .onChange('commands', () => publisher.notify());
    let commandCatalogSubscriptionOpen = true;
    closeCommandCatalogAdmission = () => {
      if (!commandCatalogSubscriptionOpen) return;
      commandCatalogSubscriptionOpen = false;
      unsubscribeCommands();
    };

    // 会话级事件：只收本会话的权限模式变更。
    // （セッション単位のイベント：自セッションの権限モード変更だけを受け取る）
    unsubs.push(
      coreEvents.onSessionEvent(
        CoreEvent.PermissionModeChanged,
        sessionId,
        reportSessionMode,
      ),
    );

    // ── goal_updated / goal_cleared ─────────────────────────────────────────
    // 过滤须先于回读单槽 goal；快照显式传 sessionId，不靠 daemon 根 config 兜底。
    // （単一スロットの goal を読み直す前に必ずセッションで絞り込むこと。スナップショットには
    //   sessionId を明示的に渡し、daemon のルート config へのフォールバックに頼らない）
    // 【補足】goal はユーザーが設定する「このセッションで達成したい目標」。GoalManager が 1 件だけ保持する。
    const reportGoalUpdated = (payload: GoalUpdatedPayload): void => {
      if (disposed) return;
      const goal = config.getGoalManager().getGoal();
      // 读不到就不发，不发空快照。
      // （読めなければ送らない。空のスナップショットは送らない）
      if (!goal) return;
      // goal 是 `buildGoalSnapshot` 的 wire 快照，原样透传；reason 原样带出。
      // （goal は `buildGoalSnapshot` が作るワイヤー用スナップショットでそのまま渡す。reason もそのまま載せる）
      // 【補足】`...(cond ? { reason } : {})` はスプレッド構文で「条件が真のときだけプロパティを足す」定番の書き方。
      emitNoticeLogged({
        kind: 'goalChanged',
        goal: buildGoalSnapshot(goal),
        ...(payload.reason ? { reason: payload.reason } : {}),
      });
    };
    const reportGoalCleared = (payload: GoalClearedPayload): void => {
      if (disposed) return;
      // goalId 是产品名；帧上蛇形 `goal_id` 的改名归宿主。
      // （goalId は内部での名前。フレーム上のスネークケース `goal_id` への改名はホスト側）
      emitNoticeLogged({
        kind: 'goalCleared',
        goalId: payload.goalId,
        ...(payload.reason ? { reason: payload.reason } : {}),
      });
    };
    unsubs.push(
      coreEvents.onSessionEvent(
        CoreEvent.GoalUpdated,
        sessionId,
        reportGoalUpdated,
      ),
      coreEvents.onSessionEvent(
        CoreEvent.GoalCleared,
        sessionId,
        reportGoalCleared,
      ),
    );

    // ── plan_mode_changed ───────────────────────────────────────────────────
    // PlanStateChangedPayload 带 sessionId，经 onSessionEvent 过滤到本会话。
    // （PlanStateChangedPayload は sessionId を持つので、onSessionEvent で自セッション分に絞り込める）
    const reportPlanModeChanged = (payload: PlanStateChangedPayload): void => {
      if (disposed) return;
      // 帧上把 active 包在 plan_mode 一层是 wire 形状，归宿主。
      // （フレーム上で active を plan_mode の下に包むのはワイヤー形式の都合で、ホスト側の責務）
      emitNoticeLogged({ kind: 'planModeChanged', active: payload.active });
    };
    unsubs.push(
      coreEvents.onSessionEvent(
        CoreEvent.PlanStateChanged,
        sessionId,
        reportPlanModeChanged,
      ),
    );
  }

  let disposePromise: Promise<void> | null = null;
  const runDispose = async (): Promise<void> => {
    runLogger.log('[thread-session] broadcast dispose started', { sessionId });
    unsubscribePermissionPolicy?.();
    // 顺序：artifact flush 与退订 → 命令目录停派发 → drain → dispose → coreEvents 退订；
    // 停止接纳命令变更必须早于 drain。`disposed` 最后置位，flush 期间仍可 publish 最后一批快照。
    // 日本語
    // 順序：artifact の flush と購読解除 → コマンド一覧の配信停止 → drain（処理中の送信を出し切る）
    // → dispose → coreEvents の購読解除。コマンド変更の受け付け停止は drain より前でなければならない。
    // `disposed` は最後に立てる。flush 中に最後のスナップショットを publish できるようにするため。
    admitArtifactObservations = false;
    modelStatePublisherStarted = false;
    modelStateRevision++;
    await flushArtifactQueue();
    artifactRuntime.cancelHostRecovery();
    disposeArtifactSubscription();
    hookDiagnostics?.dispose();
    closeCommandCatalogAdmission?.();
    await commandCatalogPublisher?.drain();
    commandCatalogPublisher?.dispose();
    for (const unsub of unsubs) unsub();
    unsubs.length = 0;
    disposed = true;
    runLogger.log('[thread-session] broadcast disposed', { sessionId });
  };

  return {
    artifactRuntime,

    startAfterInitialize({ declarations, initialCommands }) {
      if (disposed) return;
      // 【補足】プロセス共有の PermissionManager が subscribePolicyChanges を持つ場合だけ購読する
      // （型キャストと `?.` で「メソッドが無ければ何もしない」形にしている）。
      if (isStreamJson && !unsubscribePermissionPolicy) {
        const policyManager = config.getProcessPermissionManager() as
          | { subscribePolicyChanges?: (listener: () => void) => () => void }
          | undefined;
        unsubscribePermissionPolicy =
          policyManager?.subscribePolicyChanges?.(publishPermissionPolicy);
        // 先订阅，再补发当前快照，覆盖初始化期间发生的变化。
        // （先に購読してから現在のスナップショットを追送し、初期化中に起きた変更も取りこぼさない）
        publishPermissionPolicy();
      }
      hookDiagnostics?.start();
      runLogger.log('[thread-session] broadcast started', {
        sessionId,
        streamJson: isStreamJson,
        commandsChanged: supportsSdkCommandsChanged(declarations),
        modelsUpdate: supportsSdkAvailableModelsUpdate(declarations),
        initialCommands: initialCommands.length,
      });
      if (supportsSdkCommandsChanged(declarations)) {
        commandCatalogPublisher?.start(initialCommands);
      }
      if (supportsSdkAvailableModelsUpdate(declarations)) {
        modelStatePublisherStarted = true;
        void publishModelState(true);
      }
    },

    initializeArtifacts,
    observeQueryEvent,
    waitForArtifacts: () => artifactQueue,

    // 【補足】dispose を何度呼んでも runDispose は 1 回だけ実行され、同じ Promise が返る（冪等）。
    dispose() {
      disposePromise ??= runDispose();
      return disposePromise;
    },
  };
}
