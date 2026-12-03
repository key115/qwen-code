/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: DaemonClient（デーモンの HTTP API をそのまま映した低レベルクライアント。
// 各メソッドに sessionId を毎回渡す必要がある）を「1 つのセッションに束縛した」ラッパークラス
// DaemonSessionClient を定義する。
// - 利用者: TUI・チャネル（Slack 等の連携）・IDE・web-shell のバックエンドなどのアダプター層。
//   例えば web-shell は DaemonClient.createSession() / loadSession() 等が返すこの
//   インスタンスを通じてプロンプト送信・イベント購読を行う。
// - 主な責務:
//   1. sessionId を内部に保持し、各 API 呼び出しに自動で付与する（呼び出し側は ID を持ち回らなくてよい）。
//   2. SSE イベント購読で「最後に見たイベント ID」と「イベントバスのエポック」を記録し、
//      再接続時に Last-Event-ID で取りこぼし無く再開（replay）できるようにする。
//   3. デーモン再起動などで clientId が無効（400 invalid_client_id）になった場合に、再アタッチ（reattach）して
//      新しい clientId を取り直し、プロンプト受付を 1 回だけ再試行する（withClientIdSelfHeal）。
//   4. 添付ファイルのキャッシュ、生成 UI（generated UI）の状態の読み書き制御など、セッション単位の補助機能。
// - イベントの中身（payload）は解釈しない。型付きの解釈は events.ts の asKnownDaemonEvent /
//   reduceDaemonSessionEvent が担当する。
import type { DaemonClient } from './DaemonClient.js';
import { DaemonHttpError } from './DaemonHttpError.js';
import {
  isNonBlockingAccepted,
  matchTurnEvent,
  normalizePendingPromptLimit,
  type CreateSessionRequest,
  type DaemonSseConnectReason,
  type NonBlockingPromptAccepted,
  type PromptRequest,
  type RestoreSessionRequest,
  type RestoreWorktreeSessionRequest,
  type ResumeSessionRequest,
  type SubscribeOptions,
  type WorktreeResetSessionRequest,
} from './DaemonClient.js';
import { parseDaemonBackgroundTurn } from './types.js';
import type {
  DaemonBackgroundTurn,
  DaemonForkSessionResult,
  DaemonEvent,
  DaemonMessageGroupsSnapshot,
  DaemonDeleteMessageGroupsResult,
  DaemonRewindResult,
  DaemonRewindSnapshotInfo,
  DaemonSessionBtwResult,
  DaemonSessionBtwStreamEvent,
  DaemonSessionAgentsStatus,
  DaemonAgentTrace,
  DaemonSessionArtifact,
  DaemonSessionAttachmentData,
  DaemonSessionAttachmentReference,
  DaemonSessionTranscriptPage,
  DaemonSessionTranscriptPageOptions,
  DaemonSessionTurnIndexPage,
  DaemonSessionTurnIndexPageOptions,
  DaemonSessionGenerationEvent,
  DaemonMidTurnMessageResult,
  DaemonMidTurnMessagesResult,
  DaemonRemoveMidTurnMessageResult,
  DaemonSendMidTurnMessagesNowResult,
  DaemonPendingPromptsResult,
  DaemonRemovePendingPromptResult,
  DaemonSessionContextStatus,
  DaemonContinueSessionResult,
  DaemonSessionContextUsageStatus,
  DaemonSessionConfigOptionResult,
  ReasoningSelection,
  DaemonSessionLspStatus,
  DaemonSessionResourcesStatus,
  DaemonSessionRecapResult,
  DaemonModRow,
  DaemonModRowAnswer,
  DaemonSessionSummary,
  DaemonShellCommandResult,
  DaemonSessionArtifactInput,
  DaemonSessionArtifactMutationResult,
  DaemonSessionArtifactsEnvelope,
  SessionSourceInput,
  SessionSourcesResult,
  SessionSourceUpsertResult,
  SessionSourceRemoveResult,
  DaemonSessionState,
  DaemonSession,
  DaemonRestoredSession,
  DaemonSessionStatsStatus,
  DaemonSessionSupportedCommandsStatus,
  DaemonSessionCancelableTaskKind,
  DaemonSessionTaskRuntimeStatus,
  DaemonSessionTasksStatus,
  DaemonSessionWorkflowTaskStatus,
  DaemonWorkflowActionInput,
  DaemonSessionWorkflowTasksStatus,
  DaemonSessionSavedWorkflowStatus,
  HeartbeatResult,
  GoalControlRequest,
  GoalStateResponse,
  PermissionResponse,
  PromptContentBlock,
  PromptResult,
  RateSessionTurnResult,
  SetModelResult,
  SessionMetadataResult,
  DaemonSessionPrInfo,
} from './types.js';
import type {
  CreateStandaloneSessionOptions,
  DaemonRestoredStandaloneSession,
  RestoreStandaloneSessionRequest,
} from './standalone-sessions.js';

/** Compacted replay snapshot returned by the daemon on session load. （セッション読み込み時にデーモンが返す、圧縮済みのリプレイ用スナップショット） */
// 【補足】各フィールドの意味:
//   - compactedReplay: 過去のイベントを圧縮（同種の連続イベントをまとめる等）したもの。画面の再構築に使う。
//   - liveJournal: 圧縮対象になっていない直近のイベント（進行中ターンの分など）。
//   - lifecycleReplay / lifecycleReplayIncomplete: セッションのライフサイクル系イベントのリプレイと、
//     それが不完全かどうか。【推測】
export interface DaemonReplaySnapshot {
  compactedReplay: DaemonEvent[];
  liveJournal: DaemonEvent[];
  lifecycleReplay?: DaemonEvent[];
  lifecycleReplayIncomplete?: boolean;
}

/** Standalone session metadata supplied by a host without a local workspace. （ローカルのワークスペースを持たないホストが渡す、スタンドアロンセッションのメタデータ） */
// 【補足】`Omit<T, 'k'> & {...}` は「T から k を除いた型」に別の型を合成（交差型 intersection）したもの。
// 通常の DaemonSession では必須の workspaceCwd を任意にし、sourceType を 'standalone' に固定している。
export type StandaloneSessionMetadata = Omit<DaemonSession, 'workspaceCwd'> & {
  sourceType: 'standalone';
  context: { kind: 'standalone' };
  workspaceCwd?: string;
};

// 【補足】DaemonSessionClient のコンストラクタ引数。DaemonClient 側（create/load/resume 等）の
// レスポンスからこのオプションを組み立てて new する。
export interface DaemonSessionClientOptions {
  client: DaemonClient;
  session: DaemonSession | StandaloneSessionMetadata;
  /** True when load/resume attached to a session with an in-flight prompt. （load/resume で接続したセッションに実行中のプロンプトがある場合 true） */
  hasActivePrompt?: boolean;
  /** ACP state returned by load/resume; empty for create/attach clients. （load/resume が返した ACP の状態。create/attach で作ったクライアントでは空） */
  state?: DaemonSessionState;
  /**
   * Seed replay state for callers that persisted the last seen SSE event id.
   * When omitted, the first event subscription starts live. Values must be
   * finite, non-negative integers because the daemon uses these ids as
   * `Last-Event-ID` resume cursors.
   *
   * 日本語
   * 最後に見た SSE イベント ID を永続化している呼び出し側のための、リプレイ状態の初期値。
   * 省略すると、最初のイベント購読はライブ（現在時点から）で始まる。デーモンはこの ID を
   * `Last-Event-ID` の再開カーソルとして使うので、値は有限の非負整数でなければならない。
   */
  lastEventId?: number;
  /**
   * Epoch token of the event bus that produced `lastEventId` (the
   * `eventEpoch` field of load/resume responses). Paired with the cursor
   * on every subscription so a daemon restart is detected as an epoch
   * mismatch instead of a numeric guess. Absent on older daemons — the
   * first subscription then learns the epoch from the
   * `X-Qwen-Event-Epoch` response header.
   *
   * 日本語
   * `lastEventId` を発行したイベントバスのエポックトークン（load/resume レスポンスの `eventEpoch`）。
   * 毎回の購読でカーソルと組にして送ることで、デーモンの再起動を数値からの推測ではなく
   * エポック不一致として検出できる。古いデーモンでは存在せず、その場合は最初の購読が
   * `X-Qwen-Event-Epoch` レスポンスヘッダーからエポックを知る。
   */
  eventEpoch?: string;
  /** Compacted replay snapshot from daemon load response. （デーモンの load レスポンスに含まれる圧縮済みリプレイスナップショット） */
  replaySnapshot?: DaemonReplaySnapshot;
  /** True when the load response explicitly carried both replay arrays. （load レスポンスが 2 つのリプレイ配列を両方とも明示的に含んでいた場合 true） */
  replaySnapshotComplete?: boolean;
  /** True when persisted replay was only partially reconstructed. （永続化されたリプレイを部分的にしか再構築できなかった場合 true） */
  replayPartial?: boolean;
  /** Diagnostic for a partial persisted replay. （部分的なリプレイになった理由の診断メッセージ） */
  replayError?: string;
  /** True when older persisted records precede the replay snapshot. （リプレイスナップショットより古い永続化レコードがまだある場合 true。履歴の追加読み込みが可能） */
  historyHasMore?: boolean;
  /**
   * Fallback pagination anchor from the daemon: the oldest
   * `qwen.session.recordId` in the last persisted transcript page,
   * read from the transcript when the replay
   * snapshot's `history_truncated` marker carries none (live sessions
   * whose in-flight turn capped the journal before any turn boundary).
   * Clients use it as `beforeRecordId` when no recordId is available
   * in the retained window.
   *
   * 日本語
   * デーモンから渡される、ページングのフォールバック用の基準点（anchor）: 最後に永続化された
   * トランスクリプトのページで最も古い `qwen.session.recordId`。リプレイスナップショットの
   * `history_truncated` マーカーが recordId を持っていない場合（進行中のターンがターン境界より前に
   * ジャーナルの上限に達したライブセッション）に、トランスクリプトから読み取られる。
   * 保持されている範囲に recordId が無いとき、クライアントはこれを `beforeRecordId` として使う。
   */
  historyAnchorRecordId?: string;
  /** Optional source-projection boundary from the full load snapshot. （完全な load スナップショットにおける、ソース投影の境界（ウォーターマーク）。任意） */
  replayProjectionWatermark?: number;
  /**
   * True when the daemon reported publication retention or compaction failure.
   * Consumers should prefer the full transcript over the snapshot when set.
   *
   * 日本語
   * デーモンが「公開データの保持（publication retention）」または「圧縮（compaction）」の失敗を
   * 報告した場合 true。設定されているときは、利用側はスナップショットより完全なトランスクリプトを優先すべき。
   */
  replayDegraded?: boolean;
  /** Restored artifact snapshot embedded in the load/resume response. （load/resume レスポンスに埋め込まれた、復元済みの成果物（artifact）スナップショット） */
  restoredArtifacts?: DaemonSessionArtifact[];
  /**
   * Local per-session prompt cap. The counter is shared with the parent
   * `DaemonClient`; other session clients using the same parent instance
   * contend on the same count. Set to `null`, `0`, or `Infinity` to disable
   * the local guard. Server-side admission still applies.
   *
   * 日本語
   * ローカル（クライアント側）でのセッションごとのプロンプト数の上限。カウンターは親の `DaemonClient` と
   * 共有され、同じ親インスタンスを使う他のセッションクライアントとも同じカウントを取り合う。
   * `null`・`0`・`Infinity` を指定するとローカルの制限を無効にする。サーバー側の受付制御は引き続き適用される。
   */
  maxPendingPromptsPerSession?: number | null;
}

// 【補足】セッションを復元するときの方法。ワークスペースに属するセッションならその cwd を使い、
// スタンドアロンセッションなら別経路（standalone-sessions.ts）で復元する。
// `kind` で分岐する判別可能ユニオン（discriminated union）で、Java の sealed interface + record に近い。
export type DaemonSessionRestoreStrategy =
  | { kind: 'workspace'; workspaceCwd: string }
  | { kind: 'standalone' };

// 【補足】セッション単位の購読オプション。DaemonClient の SubscribeOptions から、このクラスが
// 自動管理する項目（clientId、直前のストリーム ID、ストリーム受理コールバック）を Omit で除いている。
export interface DaemonSessionSubscribeOptions
  extends Omit<
    SubscribeOptions,
    'clientId' | 'previousSseStreamId' | 'onSseStreamAccepted'
  > {
  /**
   * Reuse this client's last seen SSE event id when `lastEventId` is not
   * supplied. Defaults to true so reconnecting client adapters get replay
   * behavior without carrying the id through every call.
   *
   * 日本語
   * `lastEventId` が指定されていない場合に、このクライアントが最後に見た SSE イベント ID を再利用する。
   * 既定は true。再接続するクライアントアダプターが、毎回 ID を持ち回らなくてもリプレイの振る舞いを得られるように。
   */
  resume?: boolean;
}

// 【補足】値が「セッション添付ファイルへの参照」として妥当かを判定する型ガード。
// 条件: type が image か resource、attachmentId と mimeType が空でない文字列、size が 0 以上の安全な整数。
// image の場合はさらに mimeType が image/ で始まり、size が 0 より大きいこと。
// プロンプト内の添付参照（実体ではなく ID）を検出・検証するために使う。
function isSessionAttachmentReference(
  value: unknown,
): value is DaemonSessionAttachmentReference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    (record['type'] === 'image' || record['type'] === 'resource') &&
    typeof record['attachmentId'] === 'string' &&
    record['attachmentId'].length > 0 &&
    typeof record['mimeType'] === 'string' &&
    record['mimeType'].length > 0 &&
    (record['type'] !== 'image' || record['mimeType'].startsWith('image/')) &&
    typeof record['size'] === 'number' &&
    Number.isSafeInteger(record['size']) &&
    record['size'] >= 0 &&
    (record['type'] !== 'image' || record['size'] > 0)
  );
}

// 【補足】添付ファイルのダウンロード結果をメモリにキャッシュするときの上限（合計 32 MiB / 最大 128 件）。
// 同じ添付を何度も取得しないためのキャッシュだが、上限を設けないとブラウザ等でメモリを食い尽くすため。
const MAX_ATTACHMENT_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_ATTACHMENT_CACHE_ENTRIES = 128;

// 【補足】スタンドアロンセッションの復元結果（DaemonRestoredStandaloneSession）から DaemonSessionClient を作る。
// 1. 分割代入で、リプレイ関連・イベントカーソル関連のフィールドを取り出し、残り（...session）をセッション情報とする。
// 2. includeReplay が true の場合だけリプレイスナップショット関連のオプションを付与する
//    （`...(cond ? {...} : {})` は条件付きでプロパティを足す TypeScript/JS の慣用句）。
// 3. lastEventId が無ければ 0 から（最初から）購読するようにする。
function createStandaloneRestoredClient(
  client: DaemonClient,
  restored: DaemonRestoredStandaloneSession,
  includeReplay: boolean,
): DaemonSessionClient {
  const {
    state,
    hasActivePrompt,
    compactedReplay,
    liveJournal,
    lifecycleReplay,
    lifecycleReplayIncomplete,
    historyHasMore,
    historyAnchorRecordId,
    replayProjectionWatermark,
    replayDegraded,
    partial,
    replayError,
    lastEventId,
    eventEpoch,
    artifacts,
    ...session
  } = restored;
  return new DaemonSessionClient({
    client,
    session,
    hasActivePrompt,
    state,
    lastEventId: lastEventId ?? 0,
    eventEpoch,
    restoredArtifacts: artifacts,
    ...(includeReplay
      ? {
          replaySnapshot: {
            compactedReplay: compactedReplay ?? [],
            liveJournal: liveJournal ?? [],
            ...(lifecycleReplay !== undefined ? { lifecycleReplay } : {}),
            ...(lifecycleReplayIncomplete !== undefined
              ? { lifecycleReplayIncomplete }
              : {}),
          },
          replaySnapshotComplete:
            Array.isArray(compactedReplay) && Array.isArray(liveJournal),
          replayPartial: partial === true,
          replayError,
          historyHasMore,
          historyAnchorRecordId,
          replayProjectionWatermark,
          replayDegraded,
        }
      : {}),
  });
}

/**
 * Session-scoped wrapper around `DaemonClient`.
 *
 * `DaemonClient` mirrors the raw HTTP API and requires a `sessionId` on each
 * method. `DaemonSessionClient` is the adapter-facing layer for TUI, channel,
 * IDE, and web backends: it binds one daemon session, forwards the existing
 * Stage 1 routes, and preserves SSE replay state. It intentionally does not
 * interpret daemon event payloads; typed event reducers belong to the protocol
 * schema layer — see `asKnownDaemonEvent` and `reduceDaemonSessionEvent` in
 * `./events.js` for the typed consumption surface.
 *
 * 日本語
 * `DaemonClient` をセッション単位で包むラッパー。
 *
 * `DaemonClient` は生の HTTP API を映したもので、各メソッドに `sessionId` が必要。
 * `DaemonSessionClient` は TUI・チャネル・IDE・Web のバックエンド向けのアダプター層で、
 * 1 つのデーモンセッションを束縛し、既存の Stage 1 ルートへ転送し、SSE のリプレイ状態を保持する。
 * デーモンのイベントペイロードは意図的に解釈しない。型付きのイベント集約（reducer）はプロトコルの
 * スキーマ層の役割で、型付きで扱いたい場合は `./events.js` の `asKnownDaemonEvent` と
 * `reduceDaemonSessionEvent` を参照すること。
 */
export class DaemonSessionClient {
  readonly client: DaemonClient;
  readonly session: DaemonSession;
  readonly restoreStrategy: DaemonSessionRestoreStrategy;
  readonly state: DaemonSessionState;
  /**
   * Not `readonly`: {@link consumeReplaySnapshot} swaps it for an empty
   * snapshot once the provider has injected it into the transcript store,
   * releasing the raw wire events (tens of MiB on busy sessions) instead of
   * retaining them for the session client's lifetime.
   *
   * 日本語
   * `readonly` ではない理由: {@link consumeReplaySnapshot} が、プロバイダーがトランスクリプトの
   * ストアに注入し終えた時点で空のスナップショットに差し替え、生の通信イベント（忙しいセッションでは
   * 数十 MiB になる）をセッションクライアントの存続期間中ずっと抱え込まずに解放するため。
   */
  replaySnapshot: DaemonReplaySnapshot;
  readonly replaySnapshotComplete: boolean;
  readonly replayPartial: boolean;
  readonly replayError: string | undefined;
  readonly hasActivePrompt: boolean;
  readonly backgroundTurn?: DaemonBackgroundTurn;
  readonly hasRunningBackgroundTasks?: boolean;
  readonly historyHasMore: boolean;
  /**
   * Fallback pagination anchor from the daemon load response (see
   * {@link DaemonSessionClientOptions.historyAnchorRecordId}). Undefined
   * when the retained window already carries a recordId or the daemon
   * could not read one from the persisted transcript.
   *
   * 日本語
   * デーモンの load レスポンスから得た、ページングのフォールバック用の基準点
   * （{@link DaemonSessionClientOptions.historyAnchorRecordId} 参照）。保持範囲に既に recordId がある場合や、
   * デーモンが永続化トランスクリプトから読み取れなかった場合は undefined。
   */
  readonly historyAnchorRecordId: string | undefined;
  /** Snapshot observation only; not advanced with the live SSE cursor. （スナップショット時点の観測値。ライブの SSE カーソルに合わせて進めることはしない） */
  readonly replayProjectionWatermark: number | undefined;
  /**
   * True when the load response flagged the replay snapshot as degraded
   * (`replayDegraded` — publication retention or compaction failed, so
   * `replaySnapshot` may lag behind live events). Prefer the full
   * transcript (see `fullTranscriptAvailable`) when set.
   *
   * 日本語
   * load レスポンスがリプレイスナップショットを「劣化（degraded）」と示した場合 true
   * （`replayDegraded` — 公開データの保持や圧縮に失敗したため、`replaySnapshot` がライブイベントより
   * 遅れている可能性がある）。設定されているときは完全なトランスクリプト（`fullTranscriptAvailable` 参照）を優先する。
   */
  readonly replayDegraded: boolean;
  /** Restored artifact snapshot from the load/resume response, if embedded. （load/resume レスポンスに埋め込まれていた場合の、復元済み成果物スナップショット） */
  readonly restoredArtifacts?: DaemonSessionArtifact[];
  // 【補足】このクライアントが最後に受け取った SSE イベント ID。再接続時の Last-Event-ID に使う。
  private lastSeenEventId: number | undefined;
  /**
   * Epoch token paired with {@link lastSeenEventId}. Seeded from the
   * load/resume/create response when available, refreshed from every
   * subscription's `X-Qwen-Event-Epoch` response header.
   *
   * 日本語
   * {@link lastSeenEventId} と組になるエポックトークン。load/resume/create のレスポンスで得られれば
   * それで初期化し、以後は購読のたびに `X-Qwen-Event-Epoch` レスポンスヘッダーから更新する。
   */
  private lastSeenEpoch: string | undefined;
  // 【補足】以下は SSE 購読の状態管理用:
  //   - hasAcceptedRestStream / lastAcceptedRestStreamId: REST/SSE ストリームが受理されたか、その ID
  //     （次回接続時に previousSseStreamId として送り、デーモン側の診断に使う）。
  //   - subscriptionActive: 現在購読中か（二重購読の防止）。
  //   - eventStreamReady / eventStreamReadiness: 購読がイベント受信可能になったか、その通知用 EventTarget
  //     （プロンプト送信前に購読の準備完了を待つため）。
  private hasAcceptedRestStream = false;
  private lastAcceptedRestStreamId: string | undefined;
  private subscriptionActive = false;
  private eventStreamReady = false;
  private eventStreamReadiness?: EventTarget;
  /** In-flight `reattach()` so concurrent prompts re-register only once. （実行中の `reattach()`。並行するプロンプトが再登録を 1 回だけ行うよう Promise を共有する） */
  private reattaching?: Promise<void>;
  // 【補足】生成 UI（generated UI）状態の読み取り世代と、取り消し（revocation）のリビジョン番号。
  // 古い読み取り結果が新しい書き込みを上書きしないよう、世代番号で前後関係を判定する。【推測】
  private generatedUiReadGeneration = 0;
  private generatedUiRevocationRevision = 0;
  // 【補足】生成 UI が無効化（取り消し）されたときに通知するリスナーの集合。
  private readonly generatedUiRevocationListeners = new Set<
    (revision: number) => void
  >();
  // 【補足】実行中の cancel() の Promise。並行した cancel 呼び出しを 1 回にまとめるため。
  private cancelling?: Promise<void>;
  // 【補足】このセッションで同時に保留できるプロンプト数の上限（ローカルの制限）。
  private readonly promptLimit: number;
  // 【補足】添付ファイルのキャッシュ。キー → 取得中/取得済みの Promise とサイズ。
  // Promise ごとキャッシュするので、同じ添付の同時取得も 1 回の通信にまとまる。
  // attachmentCacheBytes で合計サイズを管理し、MAX_ATTACHMENT_CACHE_* を超えたら古いものから捨てる。
  private readonly attachmentCache = new Map<
    string,
    {
      pending: Promise<DaemonSessionAttachmentData>;
      size: number;
      attachmentId: string;
    }
  >();
  private attachmentCacheBytes = 0;
  // 【補足】中断シグナル（AbortSignal）ごとに一意な番号を振るための WeakMap。キャッシュキーに
  // シグナルを区別する番号を含めるのに使う（attachmentCacheKey 参照）。WeakMap なのでシグナルが GC されれば自動的に消える。
  private readonly attachmentCacheSignalIds = new WeakMap<
    AbortSignal,
    number
  >();
  private nextAttachmentCacheSignalId = 0;
  // 【補足】ノンブロッキング（非同期受付）で送ったプロンプトの完了待ち一覧。キーはプロンプト ID。
  // SSE で完了イベントを受けたら対応する resolve/reject を呼び、prompt() の Promise を完了させる。
  private readonly _pendingPrompts = new Map<
    string,
    {
      resolve: (r: PromptResult) => void;
      reject: (e: unknown) => void;
    }
  >();

  // 【補足】コンストラクタ: オプションからフィールドを初期化する。
  // - セッションが standalone 由来なら復元方法を 'standalone'、それ以外は 'workspace' に決める。
  // - workspaceCwd が無い（standalone）場合は空文字で埋め、session の型を揃える。
  // - lastEventId は validateLastEventId で有限の非負整数かを検証する（不正なら例外）。
  // - promptLimit は個別指定が無ければ親 DaemonClient の設定を使う。
  constructor(opts: DaemonSessionClientOptions) {
    this.client = opts.client;
    const workspaceCwd = opts.session.workspaceCwd ?? '';
    this.restoreStrategy =
      opts.session.sourceType === 'standalone' &&
      'context' in opts.session &&
      opts.session.context?.kind === 'standalone'
        ? { kind: 'standalone' }
        : { kind: 'workspace', workspaceCwd };
    this.session = { ...opts.session, workspaceCwd };
    this.updateGeneratedUi(this.session.generatedUi);
    this.state = { ...(opts.state ?? {}) };
    this.hasActivePrompt = opts.hasActivePrompt ?? false;
    this.backgroundTurn = parseDaemonBackgroundTurn(
      opts.session.backgroundTurn,
    );
    this.hasRunningBackgroundTasks = opts.session.hasRunningBackgroundTasks;
    this.historyHasMore = opts.historyHasMore ?? false;
    this.historyAnchorRecordId = opts.historyAnchorRecordId;
    this.replayProjectionWatermark = opts.replayProjectionWatermark;
    this.replayDegraded = opts.replayDegraded ?? false;
    this.restoredArtifacts = opts.restoredArtifacts;
    this.replaySnapshot = opts.replaySnapshot ?? {
      compactedReplay: [],
      liveJournal: [],
    };
    this.replaySnapshotComplete = opts.replaySnapshotComplete ?? false;
    this.replayPartial = opts.replayPartial ?? false;
    this.replayError = opts.replayError;
    this.lastSeenEventId = validateLastEventId(opts.lastEventId);
    this.lastSeenEpoch = opts.eventEpoch;
    this.promptLimit =
      opts.maxPendingPromptsPerSession === undefined
        ? opts.client.maxPendingPromptsPerSession
        : normalizePendingPromptLimit(opts.maxPendingPromptsPerSession);
  }

  /** Replays the latest confirmed denial so late subscribers cannot miss it. （確定済みの最新の拒否（無効化）を、後から購読したリスナーにも即座に再通知して取りこぼしを防ぐ） */
  // 【補足】戻り値は購読解除用の関数（React の useEffect のクリーンアップでそのまま返せる形）。
  subscribeGeneratedUiRevocation(listener: (revision: number) => void) {
    this.generatedUiRevocationListeners.add(listener);
    if (this.generatedUiRevocationRevision > 0)
      listener(this.generatedUiRevocationRevision);
    return () => {
      this.generatedUiRevocationListeners.delete(listener);
    };
  }

  // 【補足】セッションの生成 UI の状態を更新する。version 1 で enabled が false（無効化された）場合は
  // 取り消しリビジョンを 1 つ進めて、登録済みリスナー全員に通知する。
  private updateGeneratedUi(status: DaemonSession['generatedUi']) {
    this.session.generatedUi = status;
    if (status?.version !== 1 || status.enabled !== false) return;
    const revision = ++this.generatedUiRevocationRevision;
    for (const listener of this.generatedUiRevocationListeners)
      listener(revision);
  }

  /**
   * Creates a new daemon session or attaches to an existing matching session.
   *
   * 日本語
   * 新しいデーモンセッションを作成するか、条件に一致する既存セッションにアタッチ（接続）する。
   */
  static async createOrAttach(
    client: DaemonClient,
    req: CreateSessionRequest = {},
    clientId?: string,
  ): Promise<DaemonSessionClient> {
    const session = await client.createOrAttachSession(req, clientId);
    // Seed the first subscription from the daemon replay ring whenever
    // events can fire during the session-creation window — otherwise
    // they land in the per-session ring before the consumer's first
    // `events()` call and never reach the live stream.
    //
    // Two such windows exist today:
    // - **Newly-created sessions** (`session.attached === false`): the
    //   child's `newSession` handler runs MCP discovery synchronously
    //   in legacy blocking mode and as background work in progressive
    //   mode. The daemon's `mcp_budget_warning` / `mcp_child_refused_batch`
    //   push events fire during this window and are buffered on
    //   `BridgeClient.earlyEvents` until `byId.set` runs, then drained
    //   into the per-session bus before `spawnOrAttach` returns. The
    //   guardrail events advertised via `mcp_guardrail_events` are
    //   useless without this seed because they predate any live
    //   subscription.
    // - **Carve-out**: attach-time `modelServiceId` and
    //   `approvalMode` changes are reported on SSE, not only the
    //   create/attach HTTP response. The original carve-out covered
    //   just model changes; approval-mode changes have the same
    //   pre-subscription event window. The unified rule below subsumes
    //   newly-created sessions while preserving re-attach semantics for
    //   callers without attach-time state changes.
    //
    // The daemon treats Last-Event-ID: 0 as "replay from the beginning
    // of the bounded ring"; if older events have already been evicted,
    // clients receive the retained suffix and continue live from there.
    //
    // 日本語
    // セッション作成の間にイベントが発火し得る場合は、最初の購読をデーモンのリプレイリングの先頭から
    // 始める。そうしないと、それらのイベントは利用側が最初に `events()` を呼ぶ前にセッションごとの
    // リングに入ってしまい、ライブストリームには届かない。
    //
    // 現在そのような期間は 2 つある:
    // - **新規作成されたセッション**（`session.attached === false`）: 子プロセスの `newSession` ハンドラーは
    //   MCP の探索を、従来のブロッキングモードでは同期的に、プログレッシブモードではバックグラウンドで実行する。
    //   デーモンの `mcp_budget_warning` / `mcp_child_refused_batch` プッシュイベントはこの期間に発火し、
    //   `byId.set` が実行されるまで `BridgeClient.earlyEvents` に溜められ、`spawnOrAttach` が返る前に
    //   セッションごとのバスへ流し込まれる。`mcp_guardrail_events` で広告されるガードレールイベントは
    //   どのライブ購読よりも前に起きるので、この初期値（0 からの再生）が無いと役に立たない。
    // - **例外扱い（carve-out）**: アタッチ時の `modelServiceId` と `approvalMode` の変更は、create/attach の
    //   HTTP レスポンスだけでなく SSE でも報告される。元々の例外はモデル変更だけが対象だったが、承認モードの
    //   変更にも同じ「購読前のイベント期間」がある。下の統一ルールは新規作成セッションを包含しつつ、
    //   アタッチ時に状態変更をしない呼び出し側については再アタッチの意味を保つ。
    //
    // デーモンは Last-Event-ID: 0 を「上限付きリングの先頭から再生」と解釈する。古いイベントが既に
    // 押し出されていれば、クライアントは保持されている後半部分を受け取り、そこからライブで続ける。
    const lastEventId =
      !session.attached || req.modelServiceId || req.approvalMode
        ? 0
        : undefined;
    return new DaemonSessionClient({
      client,
      session,
      hasActivePrompt: session.hasActivePrompt,
      lastEventId,
      // Newer daemons may stamp the bus epoch on the create/attach
      // response; older ones don't — the first subscription then learns it
      // from the `X-Qwen-Event-Epoch` response header.
      // （訳）新しいデーモンは create/attach のレスポンスにバスのエポックを付けることがあるが、
      // 古いものは付けない — その場合は最初の購読が `X-Qwen-Event-Epoch` レスポンスヘッダーから知る。
      eventEpoch: session.eventEpoch,
    });
  }

  /**
   * Loads an existing daemon session and seeds the first event subscription
   * from the start of the daemon replay ring so history replay frames emitted
   * during `session/load` are visible to this client.
   *
   * 日本語
   * 既存のデーモンセッションを読み込み（load）、最初のイベント購読をデーモンのリプレイリングの先頭から
   * 始める。これにより `session/load` 中に発行された履歴再生フレームがこのクライアントに見える。
   * 【補足】load は履歴の再生を伴う（画面に過去の会話を表示したいとき）。下の resume は履歴を再生しない。
   */
  static async load(
    client: DaemonClient,
    sessionId: string,
    req: RestoreSessionRequest = {},
    clientId?: string,
  ): Promise<DaemonSessionClient> {
    const restored = await client.loadSession(sessionId, req, clientId);
    return this.fromRestoredSession(client, restored, req.signal);
  }

  /**
   * Resumes an existing daemon session without requesting history replay.
   * When the daemon returns a watermark (`lastEventId`), uses it as the
   * initial SSE cursor. Falls back to 0 for older daemons so
   * post-resume events (e.g. `available_commands_update`) are captured.
   *
   * 日本語
   * 既存のデーモンセッションを、履歴の再生を要求せずに再開（resume）する。デーモンがウォーターマーク
   * （`lastEventId`）を返したら、それを最初の SSE カーソルとして使う。古いデーモン向けには 0 に
   * フォールバックし、再開後のイベント（例: `available_commands_update`）を取りこぼさないようにする。
   */
  static async resume(
    client: DaemonClient,
    sessionId: string,
    req: ResumeSessionRequest = {},
    clientId?: string,
  ): Promise<DaemonSessionClient> {
    const {
      state,
      hasActivePrompt,
      lastEventId: serverLastEventId,
      eventEpoch,
      artifacts,
      ...session
    } = await client.resumeSession(sessionId, req, clientId);
    return new DaemonSessionClient({
      client,
      session,
      hasActivePrompt,
      state,
      lastEventId: serverLastEventId ?? 0,
      eventEpoch,
      restoredArtifacts: artifacts,
    });
  }

  /**
   * Transfer a worktree session's checkout ownership to a fresh replacement
   * session and return a client bound to the replacement's identity. That
   * client carries whatever `clientId` the response had: a fresh transfer
   * mints and registers an owner-style one for the spawn it performs, while
   * an idempotent resume of a committed transfer returns none. The
   * registration is not an attachment (the replacement's attach count is
   * unaffected), but it is a client registration, and a non-empty one is what
   * holds the daemon's idle cleanup off — so detach a minted id you do not
   * keep using, or the replacement stays live indefinitely. A registered
   * attachment still requires the normal restore surface: load or resume the
   * replacement, passing the minted id to reuse that registration instead of
   * adding a second one. The replacement is a brand-new conversation; the
   * superseded session keeps its transcript on the daemon and is never
   * restored again (its restore surfaces `worktree_session_superseded`). The
   * existing reattach identity guard applies to the replacement client
   * unchanged.
   *
   * 日本語
   * worktree セッションのチェックアウトの所有権を新しい代替セッションに移し、代替セッションの ID に
   * 束縛されたクライアントを返す。そのクライアントはレスポンスにあった `clientId` をそのまま持つ:
   * 新規の移譲では、実行する起動（spawn）用に所有者型の ID が発行・登録されるが、コミット済みの移譲を
   * 冪等に再開した場合は何も返らない。この登録はアタッチではない（代替セッションのアタッチ数は変わらない）が、
   * クライアント登録ではあり、空でない登録がデーモンのアイドル時クリーンアップを止める —
   * そのため使い続けない発行済み ID は detach すること。さもないと代替セッションが無期限に生き続ける。
   * 登録済みアタッチメントには通常の復元手順が引き続き必要: 代替セッションを load または resume し、
   * 発行された ID を渡して、2 つ目を追加する代わりにその登録を再利用する。代替セッションはまったく新しい
   * 会話であり、置き換えられた元のセッションはデーモン上にトランスクリプトを残すが、二度と復元されない
   * （復元しようとすると `worktree_session_superseded` になる）。既存の再アタッチ時の ID ガードは、
   * 代替クライアントにもそのまま適用される。
   */
  static async resetWorktree(
    client: DaemonClient,
    sessionId: string,
    req: WorktreeResetSessionRequest = {},
  ): Promise<DaemonSessionClient> {
    const session = await client.resetWorktreeSession(sessionId, req);
    return new DaemonSessionClient({
      client,
      session,
      hasActivePrompt: session.hasActivePrompt,
      // The replacement is freshly created: seed from the start of its bus
      // so events fired during the transfer window are not skipped.
      // （訳）代替セッションは新規作成されたものなので、移譲の間に発火したイベントを飛ばさないよう、
      // バスの先頭から購読を始める。
      lastEventId: 0,
      eventEpoch: session.eventEpoch,
    });
  }

  /**
   * Restore this session's retained worktree, preserving its workspace owner.
   * The server performs snapshot selection and ordinary session loading before
   * this returns a client whose replay starts at the server's last event id.
   *
   * 日本語
   * このセッションの保持されている worktree を、ワークスペースの所有者を保ったまま復元する。
   * サーバーはスナップショットの選択と通常のセッション読み込みを行い、その後、サーバーの最後の
   * イベント ID からリプレイが始まるクライアントを返す。
   */
  static async restoreWorktree(
    client: DaemonClient,
    sessionId: string,
    req: RestoreWorktreeSessionRequest = {},
    clientId?: string,
  ): Promise<DaemonSessionClient> {
    const restored = await client.restoreWorktreeSession(
      sessionId,
      req,
      clientId,
    );
    return this.fromRestoredSession(client, restored, req.signal);
  }

  // 【補足】load / restoreWorktree の共通処理。復元結果のレスポンスを分割代入でリプレイ関連と
  // セッション本体に分け、DaemonSessionClient を作ってから hydrateReplaySnapshot() で
  // リプレイスナップショット内の添付参照を実データ（画像）に置き換える処理を待ってから返す。
  private static async fromRestoredSession(
    client: DaemonClient,
    restored: DaemonRestoredSession,
    signal?: AbortSignal,
  ): Promise<DaemonSessionClient> {
    const replaySnapshotComplete =
      Array.isArray(restored.compactedReplay) &&
      Array.isArray(restored.liveJournal);
    const {
      state,
      hasActivePrompt,
      compactedReplay,
      liveJournal,
      lifecycleReplay,
      lifecycleReplayIncomplete,
      historyHasMore,
      historyAnchorRecordId,
      replayProjectionWatermark,
      replayDegraded,
      partial,
      replayError,
      lastEventId: serverLastEventId,
      eventEpoch,
      artifacts,
      ...session
    } = restored;
    const result = new DaemonSessionClient({
      client,
      session,
      hasActivePrompt,
      state,
      lastEventId: serverLastEventId ?? 0,
      eventEpoch,
      restoredArtifacts: artifacts,
      replaySnapshot: {
        compactedReplay: compactedReplay ?? [],
        liveJournal: liveJournal ?? [],
        ...(lifecycleReplay !== undefined ? { lifecycleReplay } : {}),
        ...(lifecycleReplayIncomplete !== undefined
          ? { lifecycleReplayIncomplete }
          : {}),
      },
      replaySnapshotComplete,
      replayPartial: partial === true,
      replayError,
      historyHasMore,
      historyAnchorRecordId,
      replayProjectionWatermark,
      replayDegraded,
    });
    await result.hydrateReplaySnapshot(signal);
    return result;
  }

  // 【補足】ローカルのワークスペースを持たないスタンドアロンセッションを作成する。新規作成なので購読は 0 から。
  static async createStandalone(
    client: DaemonClient,
    options: CreateStandaloneSessionOptions = {},
  ): Promise<DaemonSessionClient> {
    const session = await client.createStandaloneSession(options);
    return new DaemonSessionClient({
      client,
      session,
      hasActivePrompt: session.hasActivePrompt,
      lastEventId: 0,
      eventEpoch: session.eventEpoch,
    });
  }

  // 【補足】スタンドアロンセッションを履歴の再生付きで読み込む（load 相当）。
  static async loadStandalone(
    client: DaemonClient,
    sessionId: string,
    request: RestoreStandaloneSessionRequest = {},
    clientId?: string,
  ): Promise<DaemonSessionClient> {
    const restored = await client.loadStandaloneSession(
      sessionId,
      request,
      clientId,
    );
    const result = createStandaloneRestoredClient(client, restored, true);
    await result.hydrateReplaySnapshot();
    return result;
  }

  // 【補足】スタンドアロンセッションを履歴の再生無しで再開する（resume 相当）。
  static async resumeStandalone(
    client: DaemonClient,
    sessionId: string,
    request: RestoreStandaloneSessionRequest = {},
    clientId?: string,
  ): Promise<DaemonSessionClient> {
    const restored = await client.resumeStandaloneSession(
      sessionId,
      request,
      clientId,
    );
    return createStandaloneRestoredClient(client, restored, false);
  }

  // 【補足】以下はセッション情報への読み取り専用アクセサ（getter）。Java の getXxx() に相当するが、
  // 呼び出し側はプロパティのように `c.sessionId` と書ける。
  get sessionId(): string {
    return this.session.sessionId;
  }

  get workspaceCwd(): string {
    return this.session.workspaceCwd;
  }

  get attached(): boolean {
    return this.session.attached;
  }

  get clientId(): string | undefined {
    return this.session.clientId;
  }

  get worktree(): DaemonSession['worktree'] {
    return this.session.worktree;
  }

  get worktreeState(): DaemonSession['worktreeState'] {
    return this.session.worktreeState;
  }

  get branch(): DaemonSession['branch'] {
    return this.session.branch;
  }

  /**
   * Only present on a fresh spawn (`attached: false`) that carried
   * `modelServiceId` or `startupConfig`; an attach omits the key or, when
   * it coalesced with an in-flight spawn, reports the spawn owner's
   * outcome. Startup preparation succeeds only with true; legacy false
   * means the switch was rejected (surfaced via `model_switch_failed`)
   * and the session uses the agent default model.
   *
   * 日本語
   * `modelServiceId` または `startupConfig` を伴う新規起動（`attached: false`）でだけ存在する。
   * アタッチではキーが省略されるか、進行中の起動とまとめられた場合は起動の所有者側の結果を報告する。
   * 起動準備が成功するのは true のときだけ。従来の false は切り替えが拒否された
   * （`model_switch_failed` で通知される）ことを意味し、セッションはエージェント既定のモデルを使う。
   */
  get modelApplied(): DaemonSession['modelApplied'] {
    return this.session.modelApplied;
  }

  get startupConfigApplied(): DaemonSession['startupConfigApplied'] {
    return this.session.startupConfigApplied;
  }

  // 【補足】最後に見た SSE イベント ID / エポック。呼び出し側が永続化して次回の load 時に渡すのに使える。
  get lastEventId(): number | undefined {
    return this.lastSeenEventId;
  }

  get eventEpoch(): string | undefined {
    return this.lastSeenEpoch;
  }

  /**
   * Returns the retained replay snapshot and drops the client's reference
   * to it. Call once the snapshot has been injected into a transcript
   * store; the raw wire events are no longer needed (SSE continues from
   * `lastEventId`, and older history is served by pagination) and can
   * otherwise pin tens of MiB per session client.
   *
   * 日本語
   * 保持しているリプレイスナップショットを返し、クライアント側の参照を手放す。スナップショットを
   * トランスクリプトのストアに注入し終えたら 1 回呼ぶこと。生の通信イベントはもう不要で
   * （SSE は `lastEventId` から続き、古い履歴はページングで取得される）、放っておくと
   * セッションクライアントごとに数十 MiB をメモリに留めてしまう。
   */
  consumeReplaySnapshot(): DaemonReplaySnapshot {
    const snapshot = this.replaySnapshot;
    this.replaySnapshot = { compactedReplay: [], liveJournal: [] };
    return snapshot;
  }

  // 【補足】呼び出し側が外部で管理しているイベント ID を設定し直す。検証付き（不正値は例外）。
  setLastEventId(lastEventId: number | undefined): void {
    this.lastSeenEventId = validateLastEventId(lastEventId);
  }

  /** Wait for an accepted live stream before a submission that has no admission cursor. （受付カーソルを持たない送信の前に、ライブストリームが受理されるまで待つ） */
  // 【補足】処理の流れ:
  //   1. 既にストリームの準備ができていれば即座に返る。
  //   2. そうでなければ EventTarget の 'ready' イベントを待つ（subscribeEvents 内で準備完了時に発火）。
  //   3. 呼び出し側のシグナルで中断されたら AbortError、30 秒待っても来なければ TimeoutError で reject。
  //   どの経路でも cleanup() でタイマーとリスナーを解除し、リークを防ぐ。
  // `??=` は「左辺が null/undefined のときだけ代入」する演算子（遅延初期化に使う）。
  async waitForEventStream(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.eventStreamReady) return;
    const readiness = (this.eventStreamReadiness ??= new EventTarget());
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        readiness.removeEventListener('ready', onReady);
        signal?.removeEventListener('abort', onAbort);
      };
      const onReady = () => {
        cleanup();
        resolve();
      };
      const onAbort = () => {
        cleanup();
        reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(
          new DOMException(
            'Timed out waiting for event stream',
            'TimeoutError',
          ),
        );
      }, 30_000);
      readiness.addEventListener('ready', onReady, { once: true });
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  // 【補足】プロンプトを送り、そのターンが完了するまで待って結果を返す。
  // - SSE 購読をしていない場合: ブロッキング版 client.prompt() で、HTTP レスポンスとして結果を受け取る。
  // - SSE 購読中の場合（通常の UI）:
  //   1. reservePromptSlot でローカルの同時実行枠を確保（上限超過なら例外）。
  //   2. promptNonBlocking で「受付済み（promptId）」だけを即座に受け取る。
  //   3. _pendingPrompts に resolve/reject を登録し、SSE で turn_complete / turn_error が届いたら
  //      iterateEvents 内の _dispatchTurnEvent でそれを呼んで Promise を完了させる。
  //   4. 呼び出し側がシグナルで中断したら、デーモンに cancel（interrupted）を送り、Promise を reject する。
  //   どの経路で終わっても releaseAdmission() で枠を返す。
  // withClientIdSelfHeal で包んでいるので、clientId が無効になっていても 1 回だけ自動で回復・再試行する。
  async prompt(
    req: PromptRequest,
    signal?: AbortSignal,
  ): Promise<PromptResult> {
    signal?.throwIfAborted();
    if (!this.subscriptionActive) {
      return await this.withClientIdSelfHeal(() =>
        this.client.prompt(this.sessionId, req, signal, this.clientId),
      );
    }

    const releaseAdmission = this.client.reservePromptSlot(
      this.sessionId,
      this.promptLimit,
    );
    let accepted: NonBlockingPromptAccepted | PromptResult;
    try {
      accepted = await this.withClientIdSelfHeal(() =>
        this.client.promptNonBlocking(
          this.sessionId,
          req,
          signal,
          this.clientId,
        ),
      );
      // 【補足】デーモンが非同期受付に対応していない（古い等）場合は、完了済みの結果がそのまま返るのでそれを返す。
      if (!isNonBlockingAccepted(accepted)) {
        releaseAdmission();
        return accepted;
      }
      // 【補足】受付を待っている間に SSE ストリームが終わっていたら、完了イベントを受け取れないので失敗にする。
      if (!this.subscriptionActive) {
        throw Error('SSE stream ended');
      }
    } catch (err) {
      releaseAdmission();
      throw err;
    }

    return new Promise<PromptResult>((resolve, reject) => {
      const onAbort = () => {
        const pending = this._pendingPrompts.get(accepted.promptId);
        if (pending && this._pendingPrompts.delete(accepted.promptId)) {
          this.client
            .cancel(this.sessionId, this.clientId, {
              cancelReason: 'interrupted',
            })
            .catch(() => {});
          pending.reject(
            signal!.reason ?? new DOMException('Aborted', 'AbortError'),
          );
        }
      };
      const cleanup = () => signal?.removeEventListener('abort', onAbort);
      this._pendingPrompts.set(accepted.promptId, {
        resolve: (r) => {
          cleanup();
          releaseAdmission();
          resolve(r);
        },
        reject: (e) => {
          cleanup();
          releaseAdmission();
          reject(e);
        },
      });
      if (signal?.aborted) {
        onAbort();
      } else {
        signal?.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  /**
   * Submit a prompt and return as soon as the daemon accepts it.
   *
   * This is admission-only: it does not reserve a client-side prompt slot,
   * register the prompt in `_pendingPrompts`, or wait for the matching
   * `turn_complete` / `turn_error` SSE event. Callers that need final turn
   * results should use `prompt()` or manage SSE terminal events themselves.
   * `beforeDispatch` can reject a stale caller before each HTTP attempt,
   * including the retry after client registration recovery. An asynchronous
   * caller revalidation must settle before the request is sent. Abortion
   * interrupts that asynchronous wait as well.
   *
   * 日本語
   * プロンプトを送り、デーモンが受け付けた時点ですぐに返る。
   *
   * これは「受付のみ」: クライアント側のプロンプト枠を確保せず、`_pendingPrompts` にも登録せず、
   * 対応する `turn_complete` / `turn_error` の SSE イベントも待たない。ターンの最終結果が必要な
   * 呼び出し側は `prompt()` を使うか、SSE の終端イベントを自分で処理すること。
   * `beforeDispatch` を使うと、各 HTTP 送信の前（クライアント登録を回復した後の再試行も含む）に、
   * 古くなった呼び出し側を拒否できる。呼び出し側の非同期の再検証は、リクエスト送信前に完了しなければならない。
   * 中断（abort）はその非同期の待ちも打ち切る。
   * 【補足】do-while ループ: beforeDispatch を待っている間に reattach で clientId が変わった場合、
   * 新しい clientId で検証し直すために繰り返す。
   */
  async submitPrompt(
    req: PromptRequest,
    signal?: AbortSignal,
    beforeDispatch?: (clientId: string | undefined) => void | Promise<void>,
  ): Promise<NonBlockingPromptAccepted> {
    const accepted = await this.withClientIdSelfHeal(async () => {
      let guardedClientId: string | undefined;
      do {
        if (signal?.aborted) throw signal.reason;
        guardedClientId = this.clientId;
        if (beforeDispatch && signal) {
          // A signal must also settle an asynchronous caller guard before the
          // transport has a request it could abort.
          // （訳）シグナルがある場合は、トランスポートが中断できるリクエストをまだ持っていない段階の
          // 非同期の呼び出し側ガードも、シグナルで打ち切れるようにする必要がある。
          await this.waitForCallerAbort(
            () => beforeDispatch(guardedClientId),
            signal,
          );
        } else if (beforeDispatch) {
          await beforeDispatch(guardedClientId);
        }
      } while (guardedClientId !== this.clientId);
      if (signal?.aborted) throw signal.reason;
      return this.client.promptNonBlocking(
        this.sessionId,
        req,
        signal,
        guardedClientId,
      );
    }, signal);
    if (!isNonBlockingAccepted(accepted)) {
      throw new Error('Expected non-blocking prompt acceptance');
    }
    return accepted;
  }

  /** Return continuation admission; terminal results arrive on the event stream. （中断されたターンの継続を依頼し、受付結果だけを返す。最終結果はイベントストリームで届く） */
  async continueSession(
    signal?: AbortSignal,
    options: { confirmCancellation?: string } = {},
  ): Promise<DaemonContinueSessionResult> {
    signal?.throwIfAborted();
    return await this.withClientIdSelfHeal(() =>
      this.client.continueSession(this.sessionId, {
        clientId: this.clientId,
        signal,
        confirmCancellation: options.confirmCancellation,
      }),
    );
  }

  // 【補足】以下 4 メソッドはセッション添付ファイルの アップロード / 読み取り / 一覧 / 削除。
  // いずれも sessionId と clientId を自動で付け、withClientIdSelfHeal で clientId 失効から自動回復する。
  // `...(cond ? { k } : {})` は値があるときだけプロパティを含める慣用句（undefined を送らないため）。
  async uploadAttachment(
    data: Blob,
    name: string,
    mimeType: string,
    signal?: AbortSignal,
  ): Promise<DaemonSessionAttachmentReference> {
    return await this.withClientIdSelfHeal(() =>
      this.client.uploadSessionAttachment(
        this.sessionId,
        data,
        name,
        mimeType,
        {
          ...(signal ? { signal } : {}),
          ...(this.clientId ? { clientId: this.clientId } : {}),
        },
      ),
    );
  }

  async readAttachment(
    attachmentId: string,
    signal?: AbortSignal,
  ): Promise<DaemonSessionAttachmentData> {
    return await this.withClientIdSelfHeal(() =>
      this.client.readSessionAttachment(this.sessionId, attachmentId, {
        ...(signal ? { signal } : {}),
        ...(this.clientId ? { clientId: this.clientId } : {}),
      }),
    );
  }

  async listAttachments(
    signal?: AbortSignal,
  ): Promise<DaemonSessionAttachmentReference[]> {
    return await this.withClientIdSelfHeal(() =>
      this.client.listSessionAttachments(this.sessionId, {
        ...(signal ? { signal } : {}),
        ...(this.clientId ? { clientId: this.clientId } : {}),
      }),
    );
  }

  async removeAttachment(
    attachmentId: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const removed = await this.withClientIdSelfHeal(() =>
      this.client.removeSessionAttachment(this.sessionId, attachmentId, {
        ...(signal ? { signal } : {}),
        ...(this.clientId ? { clientId: this.clientId } : {}),
      }),
    );
    // 【補足】削除に成功したら、その添付のキャッシュも全部捨てて合計サイズを減らす。
    if (removed) {
      for (const [key, cached] of this.attachmentCache) {
        if (cached.attachmentId !== attachmentId) continue;
        this.attachmentCache.delete(key);
        this.attachmentCacheBytes -= cached.size;
      }
    }
    return removed;
  }

  /**
   * Cancel only this caller's wait, preserving the caller's exact reason.
   * The operation has its own lifecycle: shared reattachment and an async
   * caller-supplied guard may still settle after the wait is cancelled.
   *
   * 日本語
   * この呼び出し側の「待ち」だけを中断し、呼び出し側が指定した中断理由をそのまま保つ。
   * 操作自体は独自のライフサイクルを持つ: 共有の再アタッチや、呼び出し側が渡した非同期ガードは、
   * 待ちが中断された後にも完了し得る。
   * 【補足】Promise.race で「操作の完了」と「シグナルによる reject」の早い方を採用する。
   * aborted.catch(() => {}) は、race に負けた側の reject が「未処理の Promise 拒否（unhandled rejection）」
   * として警告されるのを防ぐためのもの。
   */
  private async waitForCallerAbort<T>(
    operation: () => Promise<T> | T,
    signal: AbortSignal,
  ): Promise<T> {
    if (signal.aborted) {
      throw signal.reason;
    }
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    aborted.catch(() => {});
    try {
      return await Promise.race([operation(), aborted]);
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Run a prompt-admission call, recovering from a stale `clientId`.
   *
   * A daemon restart (or session reload) wipes the daemon's in-memory client
   * registration, so a prompt sent with our now-unknown `clientId` is rejected
   * at admission with `400 invalid_client_id` (see PR #5784). That rejection
   * happens before the turn is registered, so the prompt never ran — retrying
   * cannot double-execute. We re-register to obtain a fresh `clientId` and
   * retry the admission exactly once. Any other error (and a second
   * `invalid_client_id`) propagates.
   *
   * With an abort signal, caller cancellation takes precedence over this
   * classification and preserves its exact reason.
   *
   * 日本語
   * プロンプト受付の呼び出しを実行し、古くなった `clientId` から回復する。
   *
   * デーモンの再起動（またはセッションの再読み込み）でデーモンのメモリ上のクライアント登録が消えるため、
   * もはや知られていない `clientId` で送ったプロンプトは受付時点で `400 invalid_client_id` として拒否される
   * （PR #5784 参照）。この拒否はターンが登録される前に起きるので、プロンプトは実行されておらず、
   * 再試行しても二重実行にはならない。そこで再登録して新しい `clientId` を得て、受付をちょうど 1 回だけ
   * 再試行する。それ以外のエラー（および 2 回目の `invalid_client_id`）はそのまま投げる。
   *
   * 中断シグナルがある場合は、呼び出し側の中断がこの分類より優先され、その理由がそのまま保たれる。
   */
  private async withClientIdSelfHeal<T>(
    fn: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (signal?.aborted) throw signal.reason;
      if (!isInvalidClientId(err)) throw err;
      if (signal) {
        await this.waitForCallerAbort(() => this.reattach(), signal);
      } else {
        await this.reattach();
      }
      return await fn();
    }
  }

  /**
   * Re-register this client against the (already-restored) session to obtain a
   * fresh daemon-assigned `clientId`. Concurrent callers coalesce onto a single
   * in-flight `resume` so we never orphan extra registrations.
   *
   * 日本語
   * （既に復元済みの）セッションに対してこのクライアントを再登録し、デーモンが割り当てる新しい
   * `clientId` を得る。並行した呼び出しは実行中の 1 つの `resume` にまとめられるので、
   * 余分な登録が孤立して残ることはない。
   * 【補足】処理の流れ:
   *   1. 既に再アタッチ中ならその Promise を共有して待つ。
   *   2. clientId を付けずに resume（standalone なら専用ルート）し、新しい登録を発行させる。
   *   3. worktree の永続化証明（persisted-v1）を持っていた場合、resume 結果と同じ worktree かを確認する。
   *      worktree 情報が消えていれば手元の主張を捨て、別の worktree なら detach して例外にする（安全のため）。
   *   4. 生成 UI の状態と clientId を更新する（SSE カーソルは動かさない）。
   */
  private async reattach(): Promise<void> {
    if (this.reattaching) return this.reattaching;
    const generatedUiGeneration = ++this.generatedUiReadGeneration;
    // Send no clientId so the bridge issues a fresh registration rather than
    // validating the stale one. Keep the original context explicit: workspace
    // restore resolves by cwd, while standalone restore must use its dedicated
    // route and never fall back to the primary runtime.
    //
    // 日本語
    // clientId を送らないことで、ブリッジに古いものを検証させるのではなく新しい登録を発行させる。
    // 元の文脈は明示的に保つ: ワークスペースの復元は cwd で解決し、スタンドアロンの復元は専用ルートを使い、
    // 決してプライマリランタイムにフォールバックしてはいけない。
    const resume =
      this.restoreStrategy.kind === 'standalone'
        ? this.client.resumeStandaloneSession(this.sessionId)
        : this.client.resumeSession(this.sessionId, {
            workspaceCwd: this.restoreStrategy.workspaceCwd,
          });
    this.reattaching = resume.then(async (session) => {
      if (this.session.worktreeState === 'persisted-v1') {
        if (!session.worktree) {
          // The daemon resumed the session with no worktree object at all —
          // most often a legitimate exit (exit_worktree removes the sidecar
          // without notifying this client), but also a cleared in-memory
          // association or a provenance that skips sidecar restore. The
          // client cannot distinguish these, so it drops the cached claim and
          // lets the caller's identity gate re-establish the truth on its
          // next load or selection. The heal does not gate this call's retry:
          // `withClientIdSelfHeal` re-runs the pending operation right after
          // the reattach, so one turn can still execute in a directory this
          // client can no longer attest. A caller that requires worktree
          // attestation must re-verify it before dispatching, not rely on the
          // dropped claim. A response that still carries `worktree` metadata
          // is never treated as proof of exit.
          //
          // 日本語
          // デーモンが worktree オブジェクトをまったく持たずにセッションを再開した — 最も多いのは正当な終了
          // （exit_worktree はこのクライアントに通知せずにサイドカーを削除する）だが、メモリ上の関連付けが
          // 消えた場合や、サイドカーの復元を省く由来（provenance）の場合もある。クライアントはこれらを区別
          // できないので、キャッシュしていた主張を捨て、呼び出し側の ID ゲートが次の load や選択の際に
          // 真実を確立し直すのに任せる。この回復はこの呼び出しの再試行を止めない: `withClientIdSelfHeal` は
          // 再アタッチ直後に保留中の操作を再実行するので、このクライアントがもはや証明できないディレクトリで
          // 1 ターンが実行され得る。worktree の証明を必要とする呼び出し側は、捨てられた主張に頼らず、
          // 送信前に検証し直さなければならない。`worktree` メタデータを持ったままのレスポンスは、
          // 決して終了の証拠とはみなさない。
          this.session.worktree = undefined;
          this.session.worktreeState = undefined;
        } else {
          const sameWorktree =
            session.worktreeState === 'persisted-v1' &&
            session.worktree.path === this.session.worktree?.path;
          if (!sameWorktree) {
            await this.client
              .detachSession(session.sessionId, session.clientId)
              .catch(() => {});
            throw new Error(
              `Daemon lost durable worktree identity for session ${this.sessionId}`,
            );
          }
          this.session.worktree = session.worktree;
          this.session.worktreeState = session.worktreeState;
        }
      }
      // Refresh attachment identity and capabilities without moving the SSE cursor.
      // （訳）SSE カーソルは動かさずに、アタッチメントの ID と機能情報だけを更新する。
      // 【補足】世代番号が変わっていない（この再アタッチ中に別の生成 UI 読み取りが走っていない）ときだけ更新する。
      if (generatedUiGeneration === this.generatedUiReadGeneration) {
        this.updateGeneratedUi(session.generatedUi);
      }
      this.session.clientId = session.clientId;
    });
    try {
      await this.reattaching;
    } finally {
      this.reattaching = undefined;
    }
  }

  /** Stop lifecycle work while preserving recovery; use cancel() for a user stop. （復旧可能性を保ったままライフサイクル処理を止める。ユーザー操作による停止には cancel() を使う） */
  async interrupt(): Promise<void> {
    await this.client.cancel(this.sessionId, this.clientId, {
      cancelReason: 'interrupted',
    });
  }

  // 【補足】ユーザーによる停止。並行した呼び出しは同じ Promise を共有し、デーモンへの cancel 要求は 1 回にまとめる。
  async cancel(): Promise<void> {
    const cancelling =
      this.cancelling ?? this.client.cancel(this.sessionId, this.clientId);
    this.cancelling = cancelling;
    try {
      await cancelling;
    } finally {
      if (this.cancelling === cancelling) {
        this.cancelling = undefined;
      }
    }
  }

  /**
   * Bump the daemon's last-seen bookkeeping for this session. Adapters
   * with a long-lived view of a session (TUI/IDE/web) can fire this on
   * an interval to keep diagnostics fresh and feed future revocation
   * policy. Forwards the bound `clientId` so identified clients update
   * their per-client timestamp instead of just the session-wide one.
   *
   * 日本語
   * このセッションについて、デーモン側の「最後に見た時刻」の記録を更新する。セッションを長時間表示し続ける
   * アダプター（TUI / IDE / Web）は、これを一定間隔で呼ぶことで診断情報を新しく保ち、将来の取り消し
   * （revocation）ポリシーの材料にできる。束縛されている `clientId` も送るので、識別済みクライアントは
   * セッション全体の時刻だけでなくクライアントごとの時刻も更新される。
   */
  heartbeat(): Promise<HeartbeatResult> {
    return this.client.heartbeat(this.sessionId, this.clientId);
  }

  // 【補足】以下はセッションの「ソース」（参照資料などの情報源【推測】）と成果物（artifact）の
  // 一覧 / 追加・更新 / 削除。どれも sessionId と clientId を付けて DaemonClient に委譲するだけ。
  listSources(): Promise<SessionSourcesResult> {
    return this.client.listSessionSources(this.sessionId, this.clientId);
  }

  upsertSource(source: SessionSourceInput): Promise<SessionSourceUpsertResult> {
    return this.client.upsertSessionSource(
      this.sessionId,
      source,
      this.clientId,
    );
  }

  removeSource(sourceId: string): Promise<SessionSourceRemoveResult> {
    return this.client.removeSessionSource(
      this.sessionId,
      sourceId,
      this.clientId,
    );
  }

  artifacts(): Promise<DaemonSessionArtifactsEnvelope> {
    return this.client.listSessionArtifacts(this.sessionId, this.clientId);
  }

  addArtifact(
    artifact: DaemonSessionArtifactInput,
  ): Promise<DaemonSessionArtifactMutationResult> {
    return this.client.addSessionArtifact(
      this.sessionId,
      artifact,
      this.clientId,
    );
  }

  removeArtifact(
    artifactId: string,
  ): Promise<DaemonSessionArtifactMutationResult> {
    return this.client.removeSessionArtifact(
      this.sessionId,
      artifactId,
      this.clientId,
    );
  }

  // 【補足】セッションで使うモデルを切り替える。
  setModel(modelId: string): Promise<SetModelResult> {
    return this.client.setSessionModel(this.sessionId, modelId, this.clientId);
  }

  /**
   * Report a per-turn satisfied/not-satisfied mark to telemetry.
   * Fire-and-forget callers should swallow failures: the mark is local UI
   * state and never depends on this call's outcome.
   *
   * 日本語
   * ターンごとの「満足 / 不満足」の評価をテレメトリーに報告する。
   * 結果を待たない（fire-and-forget）呼び出し側は失敗を握りつぶすべき: 評価の表示はローカル UI の状態であり、
   * この呼び出しの結果には決して依存しない。
   */
  rateSessionTurn(
    promptId: string,
    rating: 'up' | 'down',
  ): Promise<RateSessionTurnResult> {
    return this.client.rateSessionTurn(
      this.sessionId,
      promptId,
      rating,
      this.clientId,
    );
  }

  // 【補足】TypeScript のオーバーロード宣言。上 2 つが呼び出し側に見える「シグネチャ」で、
  // configId が 'reasoning_effort' なら ReasoningSelection と persist、'workflow_mode' なら 'on'|'off' のみ、
  // という組み合わせを型で強制する。3 つ目が実装本体（Java と違い実装は 1 つだけ書く）。
  // 実行時にも workflow_mode の値と persist 指定を検証し、不正なら例外にする。
  setConfigOption(
    configId: 'reasoning_effort',
    value: ReasoningSelection,
    opts?: { persist?: boolean },
  ): Promise<DaemonSessionConfigOptionResult>;
  setConfigOption(
    configId: 'workflow_mode',
    value: 'on' | 'off',
  ): Promise<DaemonSessionConfigOptionResult>;
  async setConfigOption(
    configId: 'reasoning_effort' | 'workflow_mode',
    value: ReasoningSelection | 'on' | 'off',
    opts?: { persist?: boolean },
  ): Promise<DaemonSessionConfigOptionResult> {
    if (configId === 'workflow_mode') {
      if ((value !== 'on' && value !== 'off') || opts !== undefined) {
        throw new Error(
          'Workflow mode requires on/off and does not accept persist',
        );
      }
      return this.client.setSessionConfigOption(
        this.sessionId,
        configId,
        value,
        { clientId: this.clientId },
      );
    }
    return this.client.setSessionConfigOption(
      this.sessionId,
      configId,
      value as ReasoningSelection,
      {
        clientId: this.clientId,
        persist: opts?.persist,
      },
    );
  }

  // 【補足】メッセージグループ（会話の発言のまとまり）のスナップショット取得と削除。
  // 削除時はスナップショット ID を渡し、取得後に会話が変わっていないことをデーモン側で確認させる【推測】。
  getMessageGroups(): Promise<DaemonMessageGroupsSnapshot> {
    return this.client.getMessageGroups(this.sessionId);
  }

  deleteMessageGroups(
    snapshot: string,
    groupIds: string[],
  ): Promise<DaemonDeleteMessageGroupsResult> {
    return this.client.deleteMessageGroups(
      this.sessionId,
      snapshot,
      groupIds,
      this.clientId,
    );
  }

  // 【補足】巻き戻し（rewind）: 指定したプロンプトの時点まで会話を戻す。rewindFiles を指定すると
  // ファイルの変更も巻き戻す。getRewindSnapshots で戻れる地点の一覧を得る。
  getRewindSnapshots(): Promise<{
    snapshots: DaemonRewindSnapshotInfo[];
  }> {
    return this.client.getRewindSnapshots(this.sessionId);
  }

  rewind(
    promptId: string,
    opts?: { rewindFiles?: boolean },
  ): Promise<DaemonRewindResult> {
    return this.client.rewindSession(this.sessionId, promptId, {
      clientId: this.clientId,
      ...(opts?.rewindFiles !== undefined
        ? { rewindFiles: opts.rewindFiles }
        : {}),
    });
  }

  // 【補足】このセッションを分岐（fork）して新しいセッションを作る。directive は分岐先への指示。
  fork(directive: string): Promise<DaemonForkSessionResult> {
    return this.client.forkSession(
      this.sessionId,
      { directive },
      this.clientId,
    );
  }

  /**
   * One-sentence "where did I leave off" recap of this session. See
   * `DaemonClient.recapSession` for the full contract: best-effort
   * (may return `recap: null`); the optional `signal` aborts only the
   * local HTTP fetch — the daemon-side wait + the LLM call in the ACP
   * child both run to completion regardless (no cross-process abort
   * plumbing in v1).
   *
   * 日本語
   * このセッションの「どこまでやったか」を 1 文で要約する。完全な契約は `DaemonClient.recapSession` を参照:
   * ベストエフォート（`recap: null` が返ることもある）。任意の `signal` が中断するのはローカルの HTTP 取得だけで、
   * デーモン側の待ちと ACP 子プロセス内の LLM 呼び出しは関係なく最後まで実行される
   * （v1 にはプロセスをまたいで中断を伝える仕組みが無い）。
   */
  recap(opts?: { signal?: AbortSignal }): Promise<DaemonSessionRecapResult> {
    return this.client.recapSession(this.sessionId, {
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(this.clientId ? { clientId: this.clientId } : {}),
    });
  }

  /** Ask this session's Mods for a row; see `DaemonClient.askSessionModRow`. （このセッションの Mod に表示行を問い合わせる。`DaemonClient.askSessionModRow` 参照） */
  askModRow(
    row: DaemonModRow,
    opts?: { signal?: AbortSignal },
  ): Promise<DaemonModRowAnswer> {
    return this.client.askSessionModRow(this.sessionId, row, {
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(this.clientId ? { clientId: this.clientId } : {}),
    });
  }

  // 【補足】ステートレス・ツール無しのモデル生成をストリーミングで受け取る（AsyncGenerator を返す）。
  generateContent(
    prompt: string,
    opts?: { signal?: AbortSignal },
  ): AsyncGenerator<DaemonSessionGenerationEvent> {
    return this.client.generateSessionContent(this.sessionId, prompt, {
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(this.clientId ? { clientId: this.clientId } : {}),
    });
  }

  // 【補足】/btw（本流の会話を邪魔せず横から質問する機能）。btwStream はストリーミング版、btw は結果をまとめて返す版。
  btwStream(
    question: string,
    opts?: { signal?: AbortSignal },
  ): AsyncGenerator<DaemonSessionBtwStreamEvent> {
    return this.client.streamSessionBtw(this.sessionId, question, {
      ...opts,
      ...(this.clientId ? { clientId: this.clientId } : {}),
    });
  }

  btw(
    question: string,
    opts?: { signal?: AbortSignal },
  ): Promise<DaemonSessionBtwResult> {
    return this.client.btwSession(this.sessionId, question, {
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(this.clientId ? { clientId: this.clientId } : {}),
    });
  }

  /**
   * Queue a user message typed while this session's turn is still running so
   * the ACP child can drain it mid-turn. Forwards the client id bound at
   * create/attach. Accepted requests become daemon-owned even when the active
   * turn settles while the request is in flight.
   *
   * 日本語
   * このセッションのターンがまだ実行中のときに入力されたユーザーメッセージをキューに入れ、ACP 子プロセスが
   * ターンの途中でそれを取り込めるようにする。create/attach 時に束縛された clientId を送る。
   * 受け付けられたリクエストは、送信中にアクティブなターンが終わってもデーモンの管理下に入る。
   */
  enqueueMidTurnMessage(
    message: string,
    opts?: {
      signal?: AbortSignal;
      eventDetailMode?: 'full' | 'summary';
      messageId?: string;
      content?: PromptContentBlock[];
    },
  ): Promise<DaemonMidTurnMessageResult> {
    return this.client.enqueueMidTurnMessage(this.sessionId, message, {
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(opts?.eventDetailMode !== undefined
        ? { eventDetailMode: opts.eventDetailMode }
        : {}),
      ...(opts?.messageId ? { messageId: opts.messageId } : {}),
      ...(opts?.content && opts.content.length > 0
        ? { content: opts.content }
        : {}),
      ...(this.clientId ? { clientId: this.clientId } : {}),
    });
  }

  /**
   * Ask the daemon to deliver this session's queued mid-turn messages now.
   * See `DaemonClient.sendMidTurnMessagesNow`.
   *
   * 日本語
   * このセッションのキューにあるターン途中メッセージを、今すぐ届けるようデーモンに依頼する。
   * `DaemonClient.sendMidTurnMessagesNow` 参照。
   */
  sendMidTurnMessagesNow(): Promise<DaemonSendMidTurnMessagesNowResult> {
    return this.client.sendMidTurnMessagesNow(this.sessionId, {
      ...(this.clientId ? { clientId: this.clientId } : {}),
    });
  }

  // 【補足】キューにあるターン途中メッセージを 1 件取り消す。
  removeMidTurnMessage(
    messageId: string,
  ): Promise<DaemonRemoveMidTurnMessageResult> {
    return this.client.removeMidTurnMessage(this.sessionId, messageId, {
      ...(this.clientId ? { clientId: this.clientId } : {}),
    });
  }

  /**
   * Fetch the mid-turn reconciliation snapshot (queue + delivery-state rings) for
   * this session. Forwards the bound client id. See
   * `DaemonClient.getMidTurnMessages` — requires the daemon to advertise
   * `session_mid_turn_message_query`; older daemons reject with 404 and
   * callers preserve their current state.
   *
   * 日本語
   * このセッションのターン途中メッセージの突き合わせ用スナップショット（キュー + 配信状態のリング）を取得する。
   * 束縛された clientId を送る。`DaemonClient.getMidTurnMessages` 参照 — デーモンが
   * `session_mid_turn_message_query` を広告している必要があり、古いデーモンは 404 で拒否するので、
   * 呼び出し側は現在の状態を維持する。
   * 【補足】各メッセージの content に含まれる添付参照は hydrateContent で実データに置き換えてから返す。
   * Promise.all で全メッセージ分を並行して処理する。
   */
  async getMidTurnMessages(opts?: {
    signal?: AbortSignal;
  }): Promise<DaemonMidTurnMessagesResult> {
    const result = await this.client.getMidTurnMessages(this.sessionId, {
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(this.clientId ? { clientId: this.clientId } : {}),
    });
    return {
      ...result,
      messages: await Promise.all(
        result.messages.map(async (message) => ({
          ...message,
          ...(message.content
            ? { content: await this.hydrateContent(message.content) }
            : {}),
        })),
      ),
    };
  }

  // 【補足】まだ実行されていない保留中プロンプトの一覧。添付参照は hydrateContent で実データに置き換える。
  async getPendingPrompts(): Promise<DaemonPendingPromptsResult> {
    const result = await this.client.getPendingPrompts(this.sessionId, {
      ...(this.clientId ? { clientId: this.clientId } : {}),
    });
    return {
      pendingPrompts: await Promise.all(
        result.pendingPrompts.map(async (prompt) => ({
          ...prompt,
          ...(prompt.content
            ? { content: await this.hydrateContent(prompt.content) }
            : {}),
        })),
      ),
    };
  }

  // 【補足】永続化されたトランスクリプト（会話記録）を 1 ページ取得する。各イベントの添付参照を実データに置き換える。
  async getTranscriptPage(
    opts: DaemonSessionTranscriptPageOptions = {},
  ): Promise<DaemonSessionTranscriptPage> {
    const page = await this.client.getSessionTranscriptPage(this.sessionId, {
      ...opts,
      clientId: opts.clientId ?? this.clientId,
    });
    return {
      ...page,
      events: await Promise.all(
        page.events.map(async (event) => await this.hydrateEvent(event)),
      ),
    };
  }

  // 【補足】ターン（1 往復）単位の索引を 1 ページ取得する（長い会話のナビゲーション用）。
  async getTurnIndexPage(
    opts: DaemonSessionTurnIndexPageOptions = {},
  ): Promise<DaemonSessionTurnIndexPage> {
    return this.client.getSessionTurnIndexPage(this.sessionId, {
      ...opts,
      clientId: opts.clientId ?? this.clientId,
    });
  }

  // 【補足】保留中のプロンプトを 1 件取り消す。
  removePendingPrompt(
    promptId: string,
  ): Promise<DaemonRemovePendingPromptResult> {
    return this.client.removePendingPrompt(this.sessionId, promptId, {
      ...(this.clientId ? { clientId: this.clientId } : {}),
    });
  }

  /**
   * Execute a direct daemon-side shell command for this session. Requires the
   * daemon to opt in to direct session shell with bearer auth or
   * trusted-loopback authority; this wrapper automatically forwards the client
   * id bound when the session was created or attached.
   *
   * 日本語
   * このセッションについて、デーモン側でシェルコマンドを直接実行する。デーモンが直接セッションシェルを
   * bearer 認証または信頼済みループバック権限付きで有効にしている必要がある。このラッパーは、
   * セッション作成またはアタッチ時に束縛されたクライアント ID を自動で送る。
   */
  shellCommand(
    command: string,
    signal?: AbortSignal,
  ): Promise<DaemonShellCommandResult> {
    return this.client.shellCommand(this.sessionId, command, {
      ...(signal ? { signal } : {}),
      ...(this.clientId ? { clientId: this.clientId } : {}),
    });
  }

  // 【補足】セッションのコンテキスト情報を取得し、ついでに `_meta.generatedUi` から生成 UI の状態を読み取って更新する。
  // 世代番号（generation）で「この呼び出しより後に別の読み取り / 再アタッチが始まっていないか」を確認し、
  // 古い結果で新しい状態を上書きしないようにしている。値の形が想定どおりでなければ generatedUi は undefined にする。
  // 失敗時は（まだ最新の読み取りであれば）状態を不明（undefined）に戻してから例外を再送出する。
  async context(): Promise<DaemonSessionContextStatus> {
    const generation = ++this.generatedUiReadGeneration;
    try {
      const status = await this.client.sessionContext(
        this.sessionId,
        this.clientId,
      );
      if (generation === this.generatedUiReadGeneration) {
        const value = status.state._meta?.['generatedUi'];
        let generatedUi: DaemonSession['generatedUi'];
        if (
          status.v === 1 &&
          status.sessionId === this.sessionId &&
          value &&
          typeof value === 'object' &&
          !Array.isArray(value) &&
          'version' in value &&
          value.version === 1 &&
          'enabled' in value &&
          typeof value.enabled === 'boolean'
        ) {
          generatedUi = {
            version: 1,
            enabled: value.enabled,
            ...('reason' in value && typeof value.reason === 'string'
              ? { reason: value.reason }
              : {}),
          };
        }
        this.updateGeneratedUi(generatedUi);
      }
      return status;
    } catch (error) {
      if (generation === this.generatedUiReadGeneration)
        this.session.generatedUi = undefined;
      throw error;
    }
  }

  // 【補足】以下は診断系の取得メソッド（状態・コンテキスト使用量など）。いずれも DaemonClient に委譲するだけ。
  status(): Promise<DaemonSessionSummary> {
    return this.client.sessionStatus(this.sessionId, this.clientId);
  }

  contextUsage(
    opts: { detail?: boolean } = {},
  ): Promise<DaemonSessionContextUsageStatus> {
    return this.client.sessionContextUsage(this.sessionId, opts, this.clientId);
  }

  supportedCommands(): Promise<DaemonSessionSupportedCommandsStatus> {
    return this.client.sessionSupportedCommands(this.sessionId, this.clientId);
  }

  tasks(
    opts: { includeSubSessions?: boolean } = {},
  ): Promise<DaemonSessionTasksStatus> {
    return this.client.sessionTasks(this.sessionId, this.clientId, opts);
  }

  taskRuntime(taskId: string): Promise<DaemonSessionTaskRuntimeStatus> {
    return this.client.sessionTaskRuntime(
      this.sessionId,
      taskId,
      this.clientId,
    );
  }

  // 【補足】agents = セッション内のサブエージェント一覧、agentTrace = エージェントの実行トレース。
  agents(signal?: AbortSignal): Promise<DaemonSessionAgentsStatus> {
    return this.client.sessionAgents(this.sessionId, this.clientId, signal);
  }

  agentTrace(
    opts: { rootAgentId?: string; signal?: AbortSignal } = {},
  ): Promise<DaemonAgentTrace> {
    return this.client.sessionAgentTrace(this.sessionId, {
      ...opts,
      clientId: this.clientId,
    });
  }

  // 【補足】ワークフロー（複数ステップの自動処理）タスクの一覧と、保存済みワークフローの取得。
  workflowTasks(): Promise<DaemonSessionWorkflowTasksStatus> {
    return this.client.sessionWorkflowTasks(this.sessionId, this.clientId);
  }

  savedWorkflow(name: string): Promise<DaemonSessionSavedWorkflowStatus> {
    return this.client.sessionSavedWorkflow(
      this.sessionId,
      name,
      this.clientId,
    );
  }

  lspStatus(): Promise<DaemonSessionLspStatus> {
    return this.client.sessionLspStatus(this.sessionId, this.clientId);
  }

  resources(): Promise<DaemonSessionResourcesStatus> {
    return this.client.sessionResources(this.sessionId, this.clientId);
  }

  // 【補足】タスクのキャンセル。source はスケジュール起動（cron）か wakeup 起動かの区別【推測】。
  cancelTask(
    taskId: string,
    kind: DaemonSessionCancelableTaskKind,
    source?: 'cron' | 'wakeup',
  ): Promise<{ cancelled: boolean }> {
    return this.client.sessionTaskCancel(
      this.sessionId,
      taskId,
      kind,
      this.clientId,
      source,
    );
  }

  // 【補足】ワークフロータスクへの操作（一時停止・再開・再試行・再実行・履歴削除・保存済み実行・スクリプト実行）。
  controlWorkflowTask(
    taskId: string,
    action:
      | 'pause'
      | 'resume'
      | 'retry'
      | 'rerun'
      | 'delete-history'
      | 'run-saved'
      | 'run-script',
    input?: DaemonWorkflowActionInput,
  ): Promise<{
    changed: boolean;
    status?: DaemonSessionWorkflowTaskStatus['status'];
    taskId?: string;
  }> {
    return this.client.sessionWorkflowTaskAction(
      this.sessionId,
      taskId,
      action,
      this.clientId,
      input,
    );
  }

  // 【補足】ゴール（セッションに設定する達成目標・条件）の解除 / 取得 / 制御。
  clearGoal(): Promise<{ cleared: boolean; condition?: string }> {
    return this.client.sessionGoalClear(this.sessionId, this.clientId);
  }

  goal(): Promise<GoalStateResponse> {
    return this.client.sessionGoal(this.sessionId, this.clientId);
  }

  controlGoal(request: GoalControlRequest): Promise<GoalStateResponse> {
    return this.client.sessionGoalControl(
      this.sessionId,
      request,
      this.clientId,
    );
  }

  stats(): Promise<DaemonSessionStatsStatus> {
    return this.client.sessionStats(this.sessionId, this.clientId);
  }

  // 【補足】ツール実行の許可要求（permission request）への回答。respondToPermission は requestId だけで、
  // respondToSessionPermission はセッション ID も付けたルート（acpRouteTable.ts の 2 種類のルートに対応）。
  // 戻り値の boolean は回答が受理されたか（既に他のクライアントが回答済みなら false 等【推測】）。
  async respondToPermission(
    requestId: string,
    response: PermissionResponse,
  ): Promise<boolean> {
    return await this.client.respondToPermission(
      requestId,
      response,
      this.clientId,
    );
  }

  async respondToSessionPermission(
    requestId: string,
    response: PermissionResponse,
  ): Promise<boolean> {
    return await this.client.respondToSessionPermission(
      this.sessionId,
      requestId,
      response,
      this.clientId,
    );
  }

  // 【補足】close = セッション自体を閉じる、detach = このクライアントの接続だけを外す（セッションは残る）。
  async close(): Promise<void> {
    return await this.client.closeSession(this.sessionId, this.clientId);
  }

  async detach(): Promise<void> {
    return await this.client.detachSession(this.sessionId, this.clientId);
  }

  // 【補足】セッションのメタデータ（表示名・関連 PR 情報など）を更新する。
  async updateMetadata(metadata: {
    displayName?: string;
    /** Best-effort initial title for a session without a custom title. （独自タイトルが無いセッションに付ける、ベストエフォートの初期タイトル） */
    initialDisplayName?: string;
    pr?: Omit<DaemonSessionPrInfo, 'issues'>;
  }): Promise<SessionMetadataResult> {
    return await this.client.updateSessionMetadata(
      this.sessionId,
      metadata,
      this.clientId,
    );
  }

  // 【補足】セッションのイベントストリームを購読する。戻り値は `for await (const ev of c.events())` で回す
  // 非同期イテレーター。ループを抜ければ購読も自動で終了する。
  events(
    opts: DaemonSessionSubscribeOptions = {},
  ): AsyncGenerator<DaemonEvent, void, unknown> {
    return this.openEventSubscription(opts);
  }

  /**
   * @deprecated Use {@link events} instead. Both methods are equivalent. （非推奨: 代わりに {@link events} を使うこと。両メソッドは同等）
   */
  subscribeEvents(
    opts: DaemonSessionSubscribeOptions = {},
  ): AsyncGenerator<DaemonEvent, void, unknown> {
    return this.openEventSubscription(opts);
  }

  // 【補足】イテレーターを手作りして返す理由: 同じクライアントで二重に購読しないよう、
  // 「最初の next() が呼ばれた時点」で購読中フラグを取得（acquire）し、return()/throw()/ストリーム終了で
  // 必ず解放（release）するため。ジェネレーター関数をそのまま返すと、まだ next() されていない段階の
  // 状態管理を挟めない。release は何度呼ばれても 1 回分しか効かないよう released フラグで守っている。
  private openEventSubscription(
    opts: DaemonSessionSubscribeOptions,
  ): AsyncGenerator<DaemonEvent, void, unknown> {
    const requestedLastEventId = validateLastEventId(opts.lastEventId);
    let started = false;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.subscriptionActive = false;
      this.eventStreamReady = false;
    };
    const acquire = () => {
      if (started) return;
      if (this.subscriptionActive) {
        throw new Error('subscription active');
      }
      this.subscriptionActive = true;
      started = true;
    };
    const iterator = this.iterateEvents(
      { ...opts, lastEventId: requestedLastEventId },
      release,
    );

    return {
      next: async (value?: unknown) => {
        if (!released) {
          acquire();
        }
        return await iterator.next(value);
      },
      return: async () => {
        try {
          return await iterator.return(undefined);
        } finally {
          release();
        }
      },
      throw: async (error?: unknown) => {
        try {
          return await iterator.throw(error);
        } finally {
          release();
        }
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };
  }

  // 【補足】実際の購読処理（非同期ジェネレーター）。処理の流れ:
  //   1. オプションから、このクラスが管理する項目（clientId 等）を取り除く。
  //   2. 再開カーソル（lastEventId）とエポックを決める: 呼び出し側の明示指定 > resume=true なら最後に見た値。
  //   3. DaemonClient.subscribeEvents を呼び、コールバックでストリーム受理・エポック学習を記録する。
  //   4. 受け取った各イベントの添付参照を実データに置き換え（hydrateEvent）、ターン完了イベントなら
  //      保留中の prompt() を完了させ（_dispatchTurnEvent）、呼び出し側に yield する。
  //   5. yield の後で lastSeenEventId を進める（呼び出し側が処理し終えたイベントだけをカーソルに反映するため）。
  //   6. 終了時（正常・例外・中断いずれも）には保留中の prompt() をすべて reject し、購読フラグを解放する。
  private async *iterateEvents(
    opts: DaemonSessionSubscribeOptions,
    release: () => void,
  ): AsyncGenerator<DaemonEvent, void, unknown> {
    try {
      const {
        resume = true,
        sseConnectReason: requestedConnectReason,
        ...sessionSubscribeOpts
      } = opts;
      // `Omit` protects TypeScript callers; sanitize the runtime object too so
      // untyped JavaScript cannot override session-owned REST stream identity.
      // （訳）`Omit` は TypeScript の呼び出し側を守るだけなので、実行時のオブジェクトも消毒（sanitize）して、
      // 型の無い JavaScript からセッションが所有する REST ストリームの ID を上書きされないようにする。
      const subscribeOpts: SubscribeOptions = { ...sessionSubscribeOpts };
      delete subscribeOpts.clientId;
      delete subscribeOpts.previousSseStreamId;
      delete subscribeOpts.onSseStreamAccepted;
      const lastEventId =
        subscribeOpts.lastEventId ??
        (resume ? this.lastSeenEventId : undefined);
      // Same seeding rhythm as the cursor: an explicit caller epoch wins,
      // otherwise pair the resumed cursor with the epoch it was minted in.
      // （訳）カーソルと同じ決め方: 呼び出し側が明示したエポックが優先され、そうでなければ
      // 再開カーソルを、それが発行されたときのエポックと組にする。
      const epoch =
        subscribeOpts.epoch ?? (resume ? this.lastSeenEpoch : undefined);
      const callerOnEpoch = subscribeOpts.onEpoch;
      const markReady = () => {
        if (!this.eventStreamReady) {
          this.eventStreamReady = true;
          this.eventStreamReadiness?.dispatchEvent(new Event('ready'));
        }
      };
      // 【補足】REST 以外（ACP）のトランスポートでは SSE ストリーム ID の概念が無いので記録をリセットする。
      // 接続理由は、以前に REST ストリームが受理されていれば 'resume'、初回なら 'initial' とする。
      const restSubscription = this.client.transport.type === 'rest';
      if (!restSubscription) {
        this.hasAcceptedRestStream = false;
        this.lastAcceptedRestStreamId = undefined;
      }
      const sseConnectReason: DaemonSseConnectReason =
        requestedConnectReason ??
        (this.hasAcceptedRestStream ? 'resume' : 'initial');

      for await (const event of this.client.subscribeEvents(this.sessionId, {
        ...subscribeOpts,
        lastEventId,
        ...(this.clientId ? { clientId: this.clientId } : {}),
        sseConnectReason,
        ...(this.lastAcceptedRestStreamId
          ? {
              previousSseStreamId: this.lastAcceptedRestStreamId,
            }
          : {}),
        onSseStreamAccepted: (streamId: string | undefined) => {
          this.hasAcceptedRestStream = true;
          this.lastAcceptedRestStreamId = streamId;
          markReady();
        },
        onEventStreamReady: () => {
          markReady();
          subscribeOpts.onEventStreamReady?.();
        },
        ...(epoch !== undefined ? { epoch } : {}),
        onEpoch: (learned) => {
          this.lastSeenEpoch = learned;
          callerOnEpoch?.(learned);
        },
      })) {
        markReady();
        const hydratedEvent = await this.hydrateEvent(event, opts.signal);
        this._dispatchTurnEvent(hydratedEvent);
        yield hydratedEvent;
        if (event.id !== undefined) {
          this.lastSeenEventId = Math.max(
            this.lastSeenEventId ?? 0,
            validateLastEventId(event.id),
          );
        }
      }
    } finally {
      this._rejectAllPending(new Error('SSE stream ended'));
      release();
    }
  }

  /** Resolve attachment references in the replay supplied to a restored client. （復元されたクライアントに渡されたリプレイ内の添付参照を、実データに解決する） */
  async hydrateReplaySnapshot(signal?: AbortSignal): Promise<void> {
    this.replaySnapshot.compactedReplay = await Promise.all(
      this.replaySnapshot.compactedReplay.map(
        async (event) => await this.hydrateEvent(event, signal),
      ),
    );
    this.replaySnapshot.liveJournal = await Promise.all(
      this.replaySnapshot.liveJournal.map(
        async (event) => await this.hydrateEvent(event, signal),
      ),
    );
  }

  // 【補足】イベント 1 件の中に含まれる添付参照（attachmentId だけのブロック）を実データに置き換える。
  // 対象は session_update（update.content または content）と mid_turn_message_injected（items[].content）。
  // 置き換えが無ければ元のイベントオブジェクトをそのまま返す（不要なコピーを避け、参照の同一性も保つ）。
  // イベントは不変（immutable）として扱い、スプレッド構文で新しいオブジェクトを作って返す。
  private async hydrateEvent(
    event: DaemonEvent,
    signal?: AbortSignal,
  ): Promise<DaemonEvent> {
    if (!event.data || typeof event.data !== 'object') return event;
    const data = event.data as Record<string, unknown>;
    if (event.type === 'session_update') {
      const update = data['update'];
      if (update && typeof update === 'object' && !Array.isArray(update)) {
        const content = (update as Record<string, unknown>)['content'];
        const hydrated = await this.hydrateBlock(content, signal);
        if (hydrated === content) return event;
        return {
          ...event,
          data: { ...data, update: { ...update, content: hydrated } },
        };
      }
      const content = data['content'];
      const hydrated = await this.hydrateBlock(content, signal);
      if (hydrated === content) return event;
      return { ...event, data: { ...data, content: hydrated } };
    }
    if (event.type !== 'mid_turn_message_injected') return event;
    const items = data['items'];
    if (!Array.isArray(items)) return event;
    return {
      ...event,
      data: {
        ...data,
        items: await Promise.all(
          items.map(async (item) => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) {
              return item;
            }
            const record = item as Record<string, unknown>;
            return Array.isArray(record['content'])
              ? {
                  ...record,
                  content: await this.hydrateContent(record['content'], signal),
                }
              : item;
          }),
        ),
      },
    };
  }

  // 【補足】コンテンツブロックの配列をまとめて hydrateBlock する。
  private async hydrateContent(
    content: readonly unknown[],
    signal?: AbortSignal,
  ): Promise<PromptContentBlock[]> {
    return await Promise.all(
      content.map(async (block) => await this.hydrateBlock(block, signal)),
    );
  }

  // Pending reads are shared only within the same cancellation scope.
  // （訳）取得中の読み取りは、同じキャンセル範囲（同じ AbortSignal）の中でだけ共有する。
  // 【補足】別のシグナルで取得を共有すると、片方の中断がもう片方の取得まで失敗させてしまうため。
  // シグナル無しは 'ambient:' キーで全体共有、シグナル有りはシグナルごとの番号をキーに含める。
  private attachmentCacheKey(
    attachmentId: string,
    signal?: AbortSignal,
  ): string {
    if (!signal) return `ambient:${attachmentId}`;
    let signalId = this.attachmentCacheSignalIds.get(signal);
    if (signalId === undefined) {
      signalId = this.nextAttachmentCacheSignalId++;
      this.attachmentCacheSignalIds.set(signal, signalId);
    }
    return `signal:${signalId}:${attachmentId}`;
  }

  // 【補足】コンテンツブロック 1 つを実データに置き換える。手順:
  //   1. 添付参照でなければそのまま返す。resource（画像以外のファイル）は置き換えない。
  //   2. キャッシュにあれば、Map から一度消して入れ直す（Map は挿入順を保つので、これで「最近使った」扱いになる = LRU）。
  //   3. 無ければ readSessionAttachment を開始し、その Promise をキャッシュに入れる。件数または合計バイト数が
  //      上限を超えたら、最も古いキー（Map の先頭）から追い出す。取得が失敗したらキャッシュから自分を取り除く。
  //   4. 取得結果を image ブロック（base64 データ + MIME タイプ）に変換して返す。
  //   5. 404/410 なら「もう存在しない」というテキストに置き換え、それ以外の失敗は参照のまま返して後で再試行できるようにする。
  private async hydrateBlock(
    block: unknown,
    signal?: AbortSignal,
  ): Promise<PromptContentBlock> {
    if (!isSessionAttachmentReference(block)) {
      return block as PromptContentBlock;
    }
    if (block.type === 'resource') return block;
    const cacheKey = this.attachmentCacheKey(block.attachmentId, signal);
    let cached = this.attachmentCache.get(cacheKey);
    if (cached) {
      this.attachmentCache.delete(cacheKey);
      this.attachmentCache.set(cacheKey, cached);
    } else {
      const pending = this.withClientIdSelfHeal(() =>
        this.client.readSessionAttachment(this.sessionId, block.attachmentId, {
          ...(this.clientId ? { clientId: this.clientId } : {}),
          ...(signal ? { signal } : {}),
        }),
      );
      cached = { pending, size: block.size, attachmentId: block.attachmentId };
      this.attachmentCache.set(cacheKey, cached);
      this.attachmentCacheBytes += block.size;
      while (
        this.attachmentCache.size > MAX_ATTACHMENT_CACHE_ENTRIES ||
        this.attachmentCacheBytes > MAX_ATTACHMENT_CACHE_BYTES
      ) {
        const oldestKey = this.attachmentCache.keys().next().value;
        if (oldestKey === undefined) break;
        const evicted = this.attachmentCache.get(oldestKey);
        this.attachmentCache.delete(oldestKey);
        this.attachmentCacheBytes -= evicted?.size ?? 0;
      }
      void pending.catch(() => {
        if (this.attachmentCache.get(cacheKey)?.pending !== pending) return;
        this.attachmentCache.delete(cacheKey);
        this.attachmentCacheBytes -= block.size;
      });
    }
    try {
      const attachment = await cached.pending;
      return {
        type: 'image',
        data: attachment.data,
        mimeType: attachment.mimeType,
        // Keep the reference id on the hydrated block so message images stay
        // re-fetchable after a reload (Web Shell previews persist the id
        // instead of the data URL).
        // （訳）再読み込み後もメッセージの画像を取り直せるよう、置き換え後のブロックにも参照 ID を残す
        // （Web Shell のプレビューはデータ URL ではなく ID を永続化する）。
        attachmentId: block.attachmentId,
      };
    } catch (err) {
      // 404/410 means the daemon no longer holds the blob, so pin the
      // placeholder. Any other failure is transient: return the reference
      // unchanged so the snapshot keeps its attachment id and a later hydration
      // pass can retry (the failed cache entry evicted itself above).
      //
      // 日本語
      // 404/410 はデーモンがもうその blob（バイナリデータ）を持っていないことを意味するので、プレースホルダーに固定する。
      // それ以外の失敗は一時的なもの: 参照をそのまま返し、スナップショットが添付 ID を保ったまま、後の置き換え処理で
      // 再試行できるようにする（失敗したキャッシュエントリは上で自ら追い出されている）。
      if (
        err instanceof DaemonHttpError &&
        (err.status === 404 || err.status === 410)
      ) {
        return {
          type: 'text',
          text: '[Attachment is no longer available]',
        };
      }
      return block;
    }
  }

  // 【補足】turn_complete / turn_error イベントを受けたら、同じ promptId で待っている prompt() の Promise を完了させる。
  // matchTurnEvent が結果（PromptResult）への変換を行い、エラーなら例外を投げるので reject に回す。
  private _dispatchTurnEvent(event: DaemonEvent): void {
    if (event.type !== 'turn_complete' && event.type !== 'turn_error') return;
    const promptId = (event.data as { promptId?: string } | null | undefined)
      ?.promptId;
    if (!promptId) return;
    const pending = this._pendingPrompts.get(promptId);
    if (!pending) return;
    this._pendingPrompts.delete(promptId);
    try {
      const result = matchTurnEvent(event, promptId);
      if (result !== undefined) pending.resolve(result);
    } catch (err) {
      pending.reject(err);
    }
  }

  // 【補足】SSE ストリームが終わったときに、待っている prompt() をすべて失敗させる（永遠に待たせないため）。
  private _rejectAllPending(err: unknown): void {
    for (const [, pending] of this._pendingPrompts) {
      pending.reject(err);
    }
    this._pendingPrompts.clear();
  }
}

// 【補足】lastEventId の検証。undefined はそのまま、それ以外は 0 以上の整数でなければ TypeError。
// 上 3 行はオーバーロード宣言で、「number を渡せば number、undefined なら undefined が返る」ことを型で表している。
function validateLastEventId(lastEventId: number): number;
function validateLastEventId(lastEventId: undefined): undefined;
function validateLastEventId(
  lastEventId: number | undefined,
): number | undefined;
function validateLastEventId(
  lastEventId: number | undefined,
): number | undefined {
  if (lastEventId === undefined) return undefined;
  if (!Number.isInteger(lastEventId) || lastEventId < 0) {
    throw new TypeError('invalid lastEventId');
  }
  return lastEventId;
}

/**
 * True for the daemon's `400 invalid_client_id` prompt-admission rejection
 * (the stale-clientId signal a daemon restart / session reload produces).
 *
 * 日本語
 * デーモンのプロンプト受付時の `400 invalid_client_id` 拒否なら true
 * （デーモンの再起動やセッションの再読み込みで発生する、古い clientId を示すシグナル）。
 */
function isInvalidClientId(err: unknown): boolean {
  return (
    err instanceof DaemonHttpError &&
    err.status === 400 &&
    typeof err.body === 'object' &&
    err.body !== null &&
    (err.body as { code?: unknown }).code === 'invalid_client_id'
  );
}
