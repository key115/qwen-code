/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Web Shell（ブラウザ UI）から daemon（qwen-code のサーバープロセス）上の
// セッションを操作する「アクション群」を生成する。中心は createDaemonSessionActions() で、
// プロンプト送信（sendPrompt）、キャンセル、権限応答（permission）、モデル／モード／設定変更、
// セッションの新規作成・切り替え・復元（load/resume）・fork・branch・rewind、
// mid-turn メッセージ、アーティファクト、ゴール制御などの操作を DaemonSessionActions として返す。
// 呼び出し元: packages/web-shell/client/daemon/session/DaemonSessionProvider.tsx の useMemo 内で
// createDaemonSessionActions({...}) として組み立てられ、React Context 経由で UI コンポーネントに配られる。
// 状態は React の setState（setConnection 等）と、ref（RefBox: 再レンダーを起こさない可変参照）で共有する。
// 関連: ./types.ts（型定義）、./mappers.ts（daemon 応答 → UI 状態の変換）、./session-config-sync.ts（設定同期）、
// ./clientLifecycle.ts（clientId の永続化）、@qwen-code/sdk/daemon（daemon との HTTP/SSE 通信クライアント）。
import type { Dispatch, SetStateAction } from 'react';
import type { McpAppGeneratedUiInvalidation } from '../../mcpAppHostContext.js';
import type {
  DaemonApprovalMode,
  DaemonClient,
  DaemonSessionContextStatus,
  DaemonSessionClient,
  DaemonSessionBtwResult,
  DaemonSessionGenerationEvent,
  CreateSessionRequest,
  DaemonForkSessionResult,
  DaemonMidTurnMessageResult,
  DaemonMidTurnMessagesResult,
  DaemonRemoveMidTurnMessageResult,
  DaemonSendMidTurnMessagesNowResult,
  DaemonPendingPromptSummary,
  DaemonRewindResult,
  DaemonSessionRecapResult,
  DaemonRewindSnapshotInfo,
  DaemonSessionCancelableTaskKind,
  DaemonSessionArtifactsEnvelope,
  DaemonSessionArtifactInput,
  DaemonSessionArtifactMutationResult,
  DaemonTranscriptStore,
  DaemonCapabilities,
  DaemonBranchSessionRequest,
  GoalControlRequest,
  GoalSnapshotV2,
  DaemonBranchedSession,
  DaemonSessionAttachmentReference,
  PermissionResponse,
  PromptContentBlock,
  PromptRequest,
} from '@qwen-code/sdk/daemon';
import {
  DaemonHttpError,
  parseDaemonBackgroundTurn,
  DaemonStandaloneCreationOutcomeUnknownError,
  DaemonTransportClosedError,
  isDaemonTurnError,
  isStaleBranchPointError,
  type PromptResult,
} from '@qwen-code/sdk/daemon';
import { isDefinitelyRejectedPromptAdmission } from '../../utils/promptAdmission.js';
import {
  extractHttpStatus,
  isInvalidClientIdError,
  isAcpChildCapacityError,
  isSessionLimitExceededError,
  isSystemOverloadedError,
} from './httpErrors.js';
import {
  applyConfigOptions,
  applySessionConfigContext,
  getPlanExecutionMode,
  mapProviderStatus,
  mapSessionContextModels,
  mapReasoningControls,
  mapSessionContextReasoning,
  mapSupportedCommands,
  selectGoalState,
  selectGoalStateFromRead,
} from './mappers.js';
import {
  beginSessionConfigMutation,
  beginSessionConfigRead,
  getSessionConfigSync,
  observeSessionConfig,
  queueSessionConfigRefresh,
  type SessionConfigSyncMap,
  type SessionConfigSync,
} from './session-config-sync.js';
import {
  attachmentUriForName,
  daemonPromptImageToBlob,
  toDaemonPromptContent,
  withAttachmentTokens,
} from './promptContent.js';
import {
  clearPassiveAssistantDoneTimer,
  withActionTimeout,
  type TimerRef,
} from '../timing.js';
import { isTransientSessionReadError } from '../../utils/sessionErrors.js';
import {
  getPersistedClientId,
  persistStableClientId,
} from './clientLifecycle.js';
import {
  daemonClientSessionContext,
  getDaemonErrorCode,
  getStandaloneConnectionState,
  resolveActionSessionContext,
  sessionContextKey,
} from './session-context.js';
import type {
  ActivePrompt,
  AddDaemonSessionNotice,
  DaemonActivePromptState,
  DaemonConnectionState,
  DaemonNoticeOperation,
  DaemonPromptFile,
  DaemonPromptSettledEvent,
  DaemonPromptStatus,
  DaemonSessionActions,
  SettledPrompt,
  PendingSessionLoad,
  DaemonProductSessionContext,
} from './types.js';
import type { WebShellSessionAdapter } from './session-adapter.js';

// 【補足】React の useRef() が返すオブジェクトと同じ形（{ current: T }）。React に依存させずに
// 「値を書き換えても再レンダーしない共有の可変箱」として受け取るための最小インターフェース。
interface RefBox<T> {
  current: T;
}

// 【補足】daemon がプロンプトを受理（admission）した結果。promptId はターンの識別子、
// completion はそのターンが終わるまで待てる Promise（後で解決される場合のみ存在）。
type PromptAdmission = { promptId: string; completion?: Promise<void> };

// 【補足】daemon との接続断を示すエラーかを判定する。SDK の DaemonTransportClosedError（SSE/HTTP 切断）か、
// ブラウザごとに文言が違う fetch のネットワーク失敗（Chrome: "Failed to fetch"、Firefox: "NetworkError"、
// Safari: "Load failed"、Node: "fetch failed"）の TypeError を拾う。
function isDaemonSessionDisconnectedError(error: unknown): boolean {
  return (
    error instanceof DaemonTransportClosedError ||
    (error instanceof TypeError &&
      /(?:fetch failed|failed to fetch|networkerror|load failed)/i.test(
        error.message,
      ))
  );
}

// 【補足】UI から渡された添付ファイル（DaemonPromptFile）を送信用の統一形式に正規化する。
// data（Blob）が無ければ text から Blob を作り、MIME 型は mimeType / mediaType / media_type の順で拾い
// （呼び出し元ごとに命名が揺れているため）、どれも無ければ 'text/plain' とする。
// `...(cond ? {...} : {})` は「条件を満たすときだけプロパティを追加する」TypeScript/JS の定番イディオム。
function normalizePromptFiles(
  files: readonly DaemonPromptFile[] | undefined,
): Array<{ name: string; data: Blob; text?: string; mimeType: string }> {
  return (files ?? []).map((file) => ({
    name: file.name,
    data: file.data ?? new Blob([file.text ?? '']),
    ...(file.text !== undefined ? { text: file.text } : {}),
    mimeType:
      file.mimeType || file.mediaType || file.media_type || 'text/plain',
  }));
}

// 【補足】'image/png; charset=...' のようなパラメータ付き MIME 型から本体部分だけを小文字で取り出す。
function imageAttachmentMimeType(mimeType: string): string {
  return mimeType.split(';', 1)[0]?.trim().toLowerCase() || mimeType;
}

// 【補足】画像添付のファイル名を MIME 型から作る（例: image/svg+xml → image.svg、image/jpg → image.jpeg）。
function imageAttachmentName(mimeType: string): string {
  const extension = imageAttachmentMimeType(mimeType)
    .slice('image/'.length)
    .split('+', 1)[0];
  return `image.${extension === 'jpg' ? 'jpeg' : extension || 'img'}`;
}

// 【補足】トランスクリプト（会話ログ表示用のストア）に記録する添付ファイル情報を作る。
// アップロード済みなら attachmentId を名前として使い、includeData が true のときだけ Blob 本体も含める。
function promptFilesForTranscript(
  files: ReturnType<typeof normalizePromptFiles>,
  fileReferences: ReadonlyArray<DaemonSessionAttachmentReference | undefined>,
  includeData = false,
) {
  return files.map((file, index) => ({
    name: fileReferences[index]?.attachmentId ?? file.name,
    mimeType: file.mimeType,
    ...(file.text !== undefined ? { text: file.text } : {}),
    ...(includeData ? { data: file.data } : {}),
    ...(fileReferences[index]
      ? { attachmentId: fileReferences[index].attachmentId }
      : {}),
  }));
}

// 【補足】添付ファイルのアップロード失敗を、プロンプト送信自体の失敗と区別するための専用エラー型。
// `constructor(readonly reason: unknown)` は TypeScript のパラメータプロパティ構文で、
// 引数宣言と同時に読み取り専用フィールド reason を定義する（Java ならフィールド宣言＋代入に相当）。
class AttachmentUploadError extends Error {
  constructor(readonly reason: unknown) {
    super(reason instanceof Error ? reason.message : String(reason));
  }
}

// 【補足】セッション復元（restore）のタイムアウト関連定数。
// - DEFAULT_RESTORE_SERVER_TIMEOUT_MS: daemon が capabilities で上限を広告しない場合の既定値（60 秒）。
// - REQUEST_HEADROOM_MS / WATCHDOG_HEADROOM_MS: サーバー側の上限より少し長く待つための余裕。
//   HTTP リクエストのタイムアウト（+10 秒）より UI の監視タイマー（watchdog, +15 秒）を長くし、
//   サーバーが先にタイムアウト応答を返せるようにしている。
// - MAX_TIMER_DELAY_MS: setTimeout が扱える最大値（2^31-1 ミリ秒、約 24.8 日）。
const DEFAULT_RESTORE_SERVER_TIMEOUT_MS = 60_000;
const REQUEST_HEADROOM_MS = 10_000;
const WATCHDOG_HEADROOM_MS = 15_000;
// The SDK charges a capability preflight to its generic request deadline rather
// than to the session budget, so a cold create chain spans both. Keep in sync
// with DEFAULT_FETCH_TIMEOUT_MS in sdk-typescript's DaemonClient.ts.
// SDK は capability のプリフライト（事前確認）を、セッション予算ではなく汎用リクエストの期限に計上する。
// そのため冷えた状態からの作成チェーンは両方の時間にまたがる。
// sdk-typescript の DaemonClient.ts にある DEFAULT_FETCH_TIMEOUT_MS と値を揃えておくこと。
const CAPABILITY_PREFLIGHT_BUDGET_MS = 30_000;
// 【補足】既存セッションへの attach 操作を UI 側で打ち切るまでの時間。
const ATTACH_WATCHDOG_TIMEOUT_MS = 30_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

// 【補足】daemon が capabilities.limits.sessionRestoreTimeoutMs で広告した復元タイムアウトを採用する。
// 正の整数でなければ既定値（60 秒）にフォールバックする。
function resolveAdvertisedServerTimeoutMs(
  capabilities: DaemonCapabilities | undefined,
): number {
  const advertised = capabilities?.limits?.sessionRestoreTimeoutMs;
  return typeof advertised === 'number' &&
    Number.isInteger(advertised) &&
    advertised > 0
    ? advertised
    : DEFAULT_RESTORE_SERVER_TIMEOUT_MS;
}

// 【補足】セッション復元時の HTTP リクエストタイムアウトと UI 監視（watchdog）タイムアウトを算出する。
// setTimeout の上限を超える場合は、リクエスト側は 0（= タイムアウト無し）、watchdog 側は undefined（監視しない）にする。
// 呼び出し元: DaemonSessionProvider.tsx の復元処理、および本ファイル内の load/resume 系アクション。
export function resolveSessionRestoreTimeouts(
  capabilities: DaemonCapabilities | undefined,
): { requestTimeoutMs: number; watchdogTimeoutMs: number | undefined } {
  const serverTimeoutMs = resolveAdvertisedServerTimeoutMs(capabilities);
  const requestTimeoutMs = serverTimeoutMs + REQUEST_HEADROOM_MS;
  const watchdogTimeoutMs = serverTimeoutMs + WATCHDOG_HEADROOM_MS;
  return {
    requestTimeoutMs:
      requestTimeoutMs > MAX_TIMER_DELAY_MS ? 0 : requestTimeoutMs,
    watchdogTimeoutMs:
      watchdogTimeoutMs > MAX_TIMER_DELAY_MS ? undefined : watchdogTimeoutMs,
  };
}

/**
 * Limit for a workspace create, which waits for the capability preflight and
 * then for the create request. The SDK sizes that request from the same
 * advertised session budget as a restore, so an action limit below the sum of
 * the two reports a timeout on a spawn the daemon is still finishing.
 *
 * 日本語
 * ワークスペースのセッション作成（create）に対する UI 側の制限時間。作成は capability のプリフライトを待ち、
 * その後に作成リクエストを待つ。SDK はそのリクエストの期限を復元と同じ広告済みセッション予算から決めるため、
 * アクションの制限時間が両者の合計より短いと、daemon がまだ起動処理中のセッション生成（spawn）を
 * タイムアウトとして報告してしまう。
 * 【補足】合計 = プリフライト（30 秒）+ 作成リクエスト（max(広告値+10 秒, 30 秒)）+ 余裕 15 秒。
 */
export function resolveCreateWatchdogTimeoutMs(
  capabilities: DaemonCapabilities | undefined,
): number {
  // The SDK floors a spawn deadline at its generic request budget, so a restore
  // budget pinned below that must not shrink the create half of this chain.
  // SDK は spawn の期限を汎用リクエスト予算で下限処理する（それより短くしない）。そのため、それより低く
  // 設定された復元予算によって、このチェーンの作成部分を縮めてはならない。
  const createRequestMs = Math.max(
    resolveAdvertisedServerTimeoutMs(capabilities) + REQUEST_HEADROOM_MS,
    CAPABILITY_PREFLIGHT_BUDGET_MS,
  );
  const watchdogTimeoutMs =
    CAPABILITY_PREFLIGHT_BUDGET_MS + createRequestMs + WATCHDOG_HEADROOM_MS;
  // setTimeout treats a delay above the 32-bit ceiling as 1ms and fires at once,
  // which would report a timeout on a create that had barely started.
  // setTimeout は 32 ビット上限を超える遅延を 1ms として扱い即座に発火するため、
  // ほとんど始まっていない作成をタイムアウトとして報告してしまう。
  return Math.min(watchdogTimeoutMs, MAX_TIMER_DELAY_MS);
}

function clearPendingLoadTimeout(load: PendingSessionLoad): void {
  if (load.timeout !== undefined) clearTimeout(load.timeout);
}

// 【補足】保留中の読み込み（PendingSessionLoad）が抱えている「復元済みだがまだ採用されていない」
// セッションを取り出し、元の参照はクリアする（所有権の移譲。二重に detach/使用されるのを防ぐ）。
export function takePendingRestoredSession(
  load: PendingSessionLoad | undefined,
): DaemonSessionClient | undefined {
  if (!load) return undefined;
  const restored = load.restoredSession;
  load.restoredSession = undefined;
  return restored;
}

// 【補足】採用されなかった worktree 復元セッションを daemon から切り離す（リソースリーク防止）。
// `void promise.catch(...)` は「結果を待たずに投げっぱなしにする（fire-and-forget）」ことを明示する書き方で、
// 失敗はコンソール警告のみに留める。
export function detachPendingRestoredSession(
  load: PendingSessionLoad | undefined,
): void {
  const restored = takePendingRestoredSession(load);
  if (!restored) return;
  void restored.detach().catch((error: unknown) => {
    console.warn(
      '[DaemonSessionActions] detach of an unconsumed worktree restore failed:',
      error,
    );
  });
}

// 【補足】createDaemonSessionActions() に DaemonSessionProvider.tsx から渡される依存一式。
// - *Ref: React の useRef で保持された可変状態（現在のセッション、実行中プロンプト、保留中ロード等）。
// - set*: React の setState 関数。UI 状態（接続状態、プロンプト状態、復元対象など）を更新する。
// - create*/restore*: daemon 上にセッションを作る・復元するファクトリ関数。
// - on*: プロンプト受理・完了・削除などのイベントをプロバイダー側へ通知するコールバック（省略可能）。
// 関数を引数で受け取る設計により、このファイル自体は React コンポーネントに依存せずテストしやすくなっている【推測】。
export interface CreateDaemonSessionActionsArgs {
  store: DaemonTranscriptStore;
  sessionRef: RefBox<DaemonSessionClient | undefined>;
  getSessionAdapter?: () => WebShellSessionAdapter | undefined;
  activePromptsRef: RefBox<Map<string, ActivePrompt>>;
  settledPromptsRef: RefBox<Map<string, SettledPrompt>>;
  pendingSessionLoadRef: RefBox<PendingSessionLoad | undefined>;
  pendingSessionLoadIdRef: RefBox<number>;
  sessionConfigGeneration: SessionConfigSyncMap;
  sessionRecoveryGeneration: WeakMap<DaemonSessionClient, number>;
  heartbeatSupportedRef: RefBox<boolean>;
  manualSessionClearRef: RefBox<boolean>;
  skipNextCleanupDetachSessionRef: RefBox<DaemonSessionClient | undefined>;
  passiveAssistantDoneTimerRef: TimerRef;
  /**
   * Daemon-authoritative "a prompt is in flight" state and its owner,
   * published by the host through `setDaemonActivePrompt`.
   * `undefined` means no authority is available (a daemon without
   * `workspace_session_live_state`, or a host that never wires it) and the
   * silence-based heuristics stay in charge.
   *
   * 日本語
   * 「プロンプトが実行中かどうか」とその所有者について、daemon が権威を持つ状態。ホストが
   * `setDaemonActivePrompt` を通じて公開する。`undefined` は権威情報が得られないこと
   * （`workspace_session_live_state` を持たない daemon、またはこれを配線していないホスト）を意味し、
   * その場合はイベントが途絶えたかどうかに基づくヒューリスティック判定が引き続き使われる。
   */
  daemonActivePromptRef: RefBox<DaemonActivePromptState | undefined>;
  /**
   * Settle the current session's restored-prompt snapshot (the `hasActivePrompt`
   * flag `/load` returned). A restored prompt has no terminal handling in this
   * browser — it can only be settled by the event stream — so the
   * `setDaemonActivePrompt` backstop settles it when the daemon reports the
   * turn finished. Returns whether a restored prompt was settled.
   *
   * 日本語
   * 現在のセッションの「復元されたプロンプト」スナップショット（`/load` が返した `hasActivePrompt` フラグ）を
   * 完了扱いにする。復元されたプロンプトはこのブラウザ上に終了処理を持たず、イベントストリームでしか
   * 完了できない。そのため daemon がターン終了を報告したとき、`setDaemonActivePrompt` の
   * バックストップ（最後の砦）がこれを完了させる。復元プロンプトを完了させたかどうかを返す。
   */
  settleRestoredActivePrompt: () => boolean;
  /**
   * Apply the provider's buffered transcript batch (`TRANSCRIPT_DISPATCH_BATCH_MS`)
   * so a read of the store sees every event delivered so far. Every
   * provider-side settle path flushes first; an action that settles a turn has
   * to do the same or it reads a store up to one batch window stale.
   *
   * 日本語
   * プロバイダーがバッファリングしているトランスクリプトのバッチ（`TRANSCRIPT_DISPATCH_BATCH_MS`）を適用し、
   * ストアを読んだときにこれまで届いたすべてのイベントが見えるようにする。プロバイダー側の完了処理は
   * すべて最初に flush する。ターンを完了させるアクションも同じことをしないと、最大 1 バッチ分古い
   * ストアを読むことになる。
   */
  flushTranscript: () => void;
  getCreateSessionRequest: () => CreateSessionRequest;
  createDetachedSession: (
    workspaceCwd?: string,
    overrides?: Pick<
      CreateSessionRequest,
      'approvalMode' | 'sourceType' | 'worktree' | 'branch' | 'startupConfig'
    >,
  ) => Promise<DaemonSessionClient>;
  createDetachedStandaloneSession: (
    overrides?: Pick<
      CreateSessionRequest,
      'approvalMode' | 'modelServiceId' | 'startupConfig'
    >,
  ) => Promise<DaemonSessionClient>;
  restoreDetachedWorktreeSession: (
    sessionId: string,
    workspaceCwd: string,
  ) => Promise<DaemonSessionClient>;
  getDefaultSessionContext: () => DaemonProductSessionContext | undefined;
  getClient?: () => DaemonClient | undefined;
  getConnection: () => DaemonConnectionState;
  getPromptStatus: () => DaemonPromptStatus;
  getEventDetailMode: () => 'full' | 'summary';
  hasSessionActivePrompt: () => boolean;
  resetCurrentSessionActivePrompt: () => void;
  restartEventStream: (sessionId: string) => void;
  addNotice: AddDaemonSessionNotice;
  setConnection: Dispatch<SetStateAction<DaemonConnectionState>>;
  setPromptStatus: Dispatch<SetStateAction<DaemonPromptStatus>>;
  setRestoreSessionId: Dispatch<SetStateAction<string | undefined>>;
  setRestoreSessionContext: Dispatch<
    SetStateAction<DaemonProductSessionContext | undefined>
  >;
  setRestoreMode: Dispatch<SetStateAction<'load' | 'resume'>>;
  setRestoreSessionNonce: Dispatch<SetStateAction<number>>;
  setAttachSessionNonce: Dispatch<SetStateAction<number>>;
  setNewSessionNonce: Dispatch<SetStateAction<number>>;
  clearLiveJournalRepair?: () => void;
  onGeneratedUiInvalidated?: (
    owner: DaemonSessionClient,
    reason: McpAppGeneratedUiInvalidation['reason'],
    sessionId?: string,
  ) => void;
  onPromptAdmitted?: (
    owner: DaemonSessionClient,
    admission: {
      promptId: string;
      label: string;
      blockId?: string;
    },
  ) => void;
  onPromptSettled?: (event: DaemonPromptSettledEvent) => boolean;
  onContinuationAdmitted?: (
    owner: DaemonSessionClient,
    promptId: string,
  ) => void;
  onPromptRemoved?: (
    owner: DaemonSessionClient,
    promptId: string,
    // Present only when the removal bypassed the session object (the
    // stale-session branch routes to `session.client.removePendingPrompt` and
    // hands over the foreign owner session id, since `session` there is the
    // *current* session, not the prompt's owner).
    // セッションオブジェクトを経由せずに削除した場合にのみ渡される（古いセッション向けの分岐では
    // `session.client.removePendingPrompt` に回し、所有元である別セッションの ID を渡す。
    // そこでの `session` はプロンプトの所有者ではなく *現在の* セッションだから）。
    sessionId?: string,
  ) => void;
}

// 【補足】セッションをクリアした後に UI に残すモデル一覧を決める。ワークスペース文脈（またはコンテキスト未設定）なら
// プロバイダー状態から再計算した一覧（無ければ現在の一覧）を残し、それ以外（Live/standalone 等）なら undefined にする。
export function getWorkspaceModelsAfterSessionClear(
  current: DaemonConnectionState,
): DaemonConnectionState['models'] {
  if (
    current.sessionContext !== undefined &&
    current.sessionContext.kind !== 'workspace'
  ) {
    return undefined;
  }
  return current.providers
    ? mapProviderStatus(current.providers).models
    : current.models;
}

// 【補足】推論強度（reasoning_effort）の設定オプションを、対象モデルのプロバイダー情報に反映した
// 新しい providers を返す（イミュータブル更新）。変更が無ければ元のオブジェクトをそのまま返し、
// React の不要な再レンダーを避ける。setReasoningEffort で persist した設定を、モデル一覧（providers）側の
// 表示にも即座に反映するために使われる【推測】。
function withPersistedReasoningPreview(
  providers: DaemonConnectionState['providers'],
  modelId: string | undefined,
  configOptions: unknown[],
): DaemonConnectionState['providers'] {
  const targetModelId = modelId ?? providers?.current?.modelId;
  const isReasoningOption = (option: unknown) =>
    typeof option === 'object' &&
    option !== null &&
    'id' in option &&
    option.id === 'reasoning_effort';
  const reasoningConfigOptions = configOptions.filter(isReasoningOption);
  if (!providers || !targetModelId || reasoningConfigOptions.length === 0) {
    return providers;
  }

  let changed = false;
  const nextProviders = providers.providers.map((provider) => {
    let providerChanged = false;
    const models = provider.models.map((model) => {
      if (
        model.modelId !== targetModelId ||
        !model.configOptions?.some(isReasoningOption)
      ) {
        return model;
      }
      changed = true;
      providerChanged = true;
      return {
        ...model,
        configOptions: [
          ...(model.configOptions ?? []).filter(
            (option) => !isReasoningOption(option),
          ),
          ...reasoningConfigOptions,
        ],
      };
    });
    return providerChanged ? { ...provider, models } : provider;
  });
  return changed ? { ...providers, providers: nextProviders } : providers;
}

// 【補足】セッションをクリア（新規チャット開始・削除・切り離し等）したときの接続状態（DaemonConnectionState）を作る。
// 手順:
//   1. clearedSessionId が無いか現在のセッションと一致する場合のみ、セッション固有のフィールドを削除する。
//   2. dropSessionContext が true ならセッションコンテキスト（Live など）も捨てる。
//   3. preserveWorkspaceMetadata が true ならワークスペース単位のコマンド/スキル/モデルを残し、
//      false ならそれらも削除する。
//   4. 最後に status を 'connected' に戻し、ロード中・エラー等の一時状態をリセットする。
// 引数の既定値（`= current.sessionContext === undefined || ...`）は前の引数を参照できる点が Java と異なる。
// 呼び出し元: DaemonSessionProvider.tsx（セッション消失時など）と本ファイル内の clear 系アクション。
export function getConnectionAfterSessionClear(
  current: DaemonConnectionState,
  clearedSessionId: string | undefined,
  preserveWorkspaceMetadata = current.sessionContext === undefined ||
    current.sessionContext.kind === 'workspace',
  dropSessionContext = false,
): DaemonConnectionState {
  const next = { ...current };
  if (!clearedSessionId || current.sessionId === clearedSessionId) {
    delete next.sessionId;
    delete next.runtimeStopped;
    delete next.runtimeStopPersistenceUnconfirmed;
    delete next.capacityRecovery;
    delete next.clientId;
    delete next.displayName;
    delete next.titleSource;
    delete next.tokenUsage;
    delete next.tokenCount;
    delete next.goalState;
    delete next.restoredArtifacts;
    delete next.restoredArtifactsSessionId;
    delete next.artifactCountHint;
    delete next.artifactCountHintSessionId;
    delete next.backgroundTurn;
    delete next.finishedBackgroundTurnId;
    delete next.backgroundTurnObservedAt;
    delete next.standaloneSession;
    // Drop the session-scoped raw snapshots (both carry the cleared
    // sessionId), which also makes the effect's canReuseSessionMetadata
    // check refetch fresh data for the next session.
    // セッション単位の生スナップショット（どちらもクリアされた sessionId を持つ）を捨てる。これにより
    // effect 側の canReuseSessionMetadata チェックも、次のセッション用に新しいデータを取り直すようになる。
    delete next.supportedCommands;
    delete next.context;
    delete next.reasoning;
    delete next.workflowMode;
    delete next.workflowModePending;
    next.workflowModeStatus = 'unbound';
    if (dropSessionContext) {
      // Leaving a context (Live, in practice) has to be a real state change.
      // An undefined pending session context means "inherit from the
      // connection" downstream, so a cleared connection that still advertises
      // the old context sends the next prompt straight back into it —
      // `createSession` then rejects a live context (#12620).
      // コンテキスト（実際には Live）から離れることは、本当の状態変化でなければならない。
      // 保留中のセッションコンテキストが undefined だと下流では「接続から継承する」を意味するため、
      // 古いコンテキストを広告したままのクリア済み接続は、次のプロンプトをそのまま元のコンテキストへ
      // 送り返してしまい、`createSession` が Live コンテキストを拒否する（#12620）。
      delete next.sessionContext;
    }
    if (preserveWorkspaceMetadata) {
      // Keep `commands`/`skills`: they are workspace-scoped (skills, custom,
      // MCP-prompt and workflow slash commands all live at the workspace/config
      // level, not the session), so they stay valid after the session is
      // cleared. Clearing starts a fresh deferred session that is not created
      // until the first prompt (#6066); preserving these keeps skill-backed
      // slash commands like /review autocompleting in that window — the same
      // guarantee #6153 added for the initial deferred connect. The next
      // session's available_commands_update refreshes them once it lands.
      // `commands`/`skills` は残す。これらはワークスペース単位（スキル、カスタム、MCP プロンプト、ワークフローの
      // スラッシュコマンドはすべてセッションではなくワークスペース/設定のレベルにある）なので、セッションを
      // クリアした後も有効。クリアすると最初のプロンプトまで作成されない遅延セッションが始まる（#6066）。
      // これらを残すことで、その間も /review のようなスキル由来のスラッシュコマンドが補完され続ける
      // （初回の遅延接続について #6153 が追加したのと同じ保証）。次のセッションの available_commands_update が
      // 届いた時点でこれらは更新される。
      next.models = getWorkspaceModelsAfterSessionClear(current);
    } else {
      delete next.commands;
      delete next.skills;
      delete next.models;
      delete next.currentModel;
      delete next.currentMode;
      delete next.planExecutionMode;
      delete next.contextWindow;
      delete next.providers;
      delete next.gitBranch;
      delete next.gitStatus;
    }
  }
  return {
    ...next,
    status: 'connected',
    loadingTranscript: undefined,
    catchingUp: undefined,
    error: undefined,
    errorStatus: undefined,
    missingSession: false,
  };
}

// 【補足】セッションごとの「復旧世代番号」を 1 進めて返す。非同期の復旧処理が完了したとき、
// 自分の世代が最新かどうかを比べて、古い（後から追い越された）処理の結果を捨てるために使う。
// WeakMap はキー（セッションオブジェクト）が GC されるとエントリも自動で消えるため、メモリリークしない。
export function advanceSessionRecoveryGeneration(
  generations: WeakMap<DaemonSessionClient, number>,
  session: DaemonSessionClient,
): number {
  const generation = (generations.get(session) ?? 0) + 1;
  generations.set(session, generation);
  return generation;
}

// 【補足】Web Shell のセッション操作 API（DaemonSessionActions）を生成するファクトリ関数。
// 引数は DaemonSessionProvider.tsx から渡される依存一式（CreateDaemonSessionActionsArgs）で、
// `({ store, sessionRef, ... }: 型)` は引数オブジェクトの分割代入（Java には無い構文）。
// 戻り値は sendPrompt / cancel / setModel / newSession / loadSession などのメソッドを持つオブジェクト。
// 関数内の let 変数（トークン・世代番号など）はクロージャで共有され、各アクション間の競合
// （古い非同期処理の結果が新しい操作を上書きすること）を検出するために使われる。
export function createDaemonSessionActions({
  store,
  sessionRef,
  getSessionAdapter,
  activePromptsRef,
  settledPromptsRef,
  pendingSessionLoadRef,
  pendingSessionLoadIdRef,
  sessionConfigGeneration,
  sessionRecoveryGeneration,
  heartbeatSupportedRef,
  manualSessionClearRef,
  skipNextCleanupDetachSessionRef,
  passiveAssistantDoneTimerRef,
  daemonActivePromptRef,
  settleRestoredActivePrompt,
  flushTranscript,
  getCreateSessionRequest,
  createDetachedSession,
  createDetachedStandaloneSession,
  restoreDetachedWorktreeSession,
  getDefaultSessionContext,
  getClient,
  getConnection,
  getPromptStatus,
  getEventDetailMode,
  hasSessionActivePrompt,
  resetCurrentSessionActivePrompt,
  restartEventStream,
  addNotice,
  setConnection,
  setPromptStatus,
  setRestoreSessionId,
  setRestoreSessionContext,
  setRestoreMode,
  setRestoreSessionNonce,
  setAttachSessionNonce,
  setNewSessionNonce,
  clearLiveJournalRepair = () => undefined,
  onGeneratedUiInvalidated,
  onPromptAdmitted,
  onPromptSettled,
  onContinuationAdmitted,
  onPromptRemoved,
}: CreateDaemonSessionActionsArgs): DaemonSessionActions {
  // 【補足】以下はアクション間で共有するクロージャ状態。
  // - silentHardFailureNoticeKeys: 既に通知済みの致命的エラーのキー（同じ通知を繰り返さないため）。
  // - reasoningActionToken / appliedReasoningActionToken: 推論強度変更の新旧判定用トークン。
  // - modelMutationGeneration: モデル変更の世代番号（古い変更結果の適用を防ぐ）。
  // - branchInFlight: branch 操作の多重実行防止フラグ。
  // - attachment*: 添付ファイルをアップロードした daemon クライアント/セッション/clientId の記録。
  const silentHardFailureNoticeKeys = new Set<string>();
  let noticeOwner = sessionRef.current;
  let reasoningActionToken = 0;
  let appliedReasoningActionToken = 0;
  let modelMutationGeneration = 0;
  let pendingPersistedReasoningAction: Promise<void> | undefined;
  let branchInFlight = false;
  const workflowWrites = new WeakSet<SessionConfigSync>();
  let attachmentClient = sessionRef.current?.client;
  let attachmentSessionId = sessionRef.current?.sessionId;
  let attachmentClientId = sessionRef.current?.clientId;

  // 【補足】standalone セッション（ワークスペースに属さない単独セッション）の場合だけ、
  // ホストが提供するセッションアダプター（WebShellSessionAdapter）を返す。それ以外は undefined。
  const adapterFor = (session: DaemonSessionClient) => {
    const adapter = getSessionAdapter?.();
    return adapter && session.restoreStrategy?.kind === 'standalone'
      ? adapter
      : undefined;
  };

  // 【補足】プロンプトを daemon に送信（submit）し、受理結果（PromptAdmission）を返す。
  // アダプターがあればそちらに委譲し、無ければ DaemonSessionClient.submitPrompt を直接呼ぶ。
  // beforeDispatch は送信直前に clientId を受け取るフック（受理前に UI 側の準備をするため）。
  // signal（AbortSignal）が中断済みなら throwIfAborted() で即座に例外を投げる。
  async function submitSessionPrompt(
    session: DaemonSessionClient,
    request: PromptRequest,
    signal?: AbortSignal,
    beforeDispatch?: (clientId: string | undefined) => void | Promise<void>,
  ): Promise<PromptAdmission> {
    const adapter = adapterFor(session);
    if (adapter) {
      signal?.throwIfAborted();
      await beforeDispatch?.(session.clientId);
      return await adapter.submitPrompt(session, request, signal);
    }
    if (beforeDispatch) {
      return session.submitPrompt(request, signal, beforeDispatch);
    }
    if (signal) return session.submitPrompt(request, signal);
    return session.submitPrompt(request);
  }

  // 【補足】セッションのコンテキスト（session.context()）を取り直し、接続状態の recovery 情報を更新する。
  // 世代番号（generation）と sessionRef の一致を await の前後・setState の中で二重にチェックし、
  // 待っている間にセッションが切り替わった／新しい復旧が始まった場合は結果を捨てる。
  async function refreshSessionRecovery(session: DaemonSessionClient) {
    const generation = advanceSessionRecoveryGeneration(
      sessionRecoveryGeneration,
      session,
    );
    const configCurrent = getConnection().context
      ? undefined
      : beginSessionConfigRead(sessionConfigGeneration, session);
    const isOwner = captureConfigOwner(session);
    const context = await withActionTimeout(
      session.context(),
      'Load context timed out',
    ).catch(() => undefined);
    if (
      context &&
      sessionRef.current === session &&
      context.sessionId === session.sessionId &&
      sessionRecoveryGeneration.get(session) === generation
    ) {
      setConnection((current) => {
        if (
          sessionRef.current !== session ||
          sessionRecoveryGeneration.get(session) !== generation
        )
          return current;
        const next =
          configCurrent?.() && isOwner(current)
            ? applySessionConfigContext(current, context)
            : current;
        return {
          ...next,
          context: next.context
            ? { ...next.context, recovery: context.recovery }
            : { ...context, state: {} },
        };
      });
    }
  }

  // 【補足】standalone セッションの作業ディレクトリが消えた／危険な状態（missing/compromised）という
  // daemon のエラーコードだけを拾い、接続状態の standaloneSession.errorCode に反映して UI に表示させる。
  function publishStandaloneWorkingDirectoryError(
    sessionId: string,
    error: unknown,
  ): void {
    const errorCode = getDaemonErrorCode(error);
    if (
      errorCode !== 'working_directory_missing' &&
      errorCode !== 'working_directory_compromised'
    ) {
      return;
    }
    setConnection((current) =>
      current.sessionId === sessionId &&
      current.sessionContext?.kind === 'standalone'
        ? {
            ...current,
            standaloneSession: {
              ...current.standaloneSession,
              errorCode,
            },
          }
        : current,
    );
  }

  // 【補足】呼び出し時点の「設定の所有者」情報（セッション、クライアント、clientId、イベント epoch、
  // 設定同期状態、sessionId、セッションコンテキスト）を記録し、後で「まだ同じ所有者か」を判定する
  // 関数を返す（クロージャ）。非同期処理の完了後に、別セッションへ設定を誤適用しないための安全装置。
  function captureConfigOwner(session: DaemonSessionClient) {
    const before = getConnection();
    const state = getSessionConfigSync(sessionConfigGeneration, session);
    const client = session.client;
    const clientId = session.clientId;
    const epoch = session.eventEpoch;
    return (current = getConnection()) =>
      sessionRef.current === session &&
      session.client === client &&
      session.clientId === clientId &&
      session.eventEpoch === epoch &&
      sessionConfigGeneration.get(session) === state &&
      current.sessionId === before.sessionId &&
      sessionContextKey(current.sessionContext) ===
        sessionContextKey(before.sessionContext);
  }

  // 【補足】daemon からセッション設定（context）を読み直して UI の設定状態と突き合わせる（reconcile）。
  // 読み込みに失敗した、または sessionId が食い違う場合は workflowModeStatus を 'unknown' にする。
  async function reconcileSessionConfig(
    session: DaemonSessionClient,
    isOwner: ReturnType<typeof captureConfigOwner>,
  ): Promise<void> {
    if (!isOwner()) return;
    const isCurrent = beginSessionConfigRead(sessionConfigGeneration, session);
    try {
      const context = await withActionTimeout(
        session.context(),
        'Refresh session configuration timed out',
      );
      setConnection((current) =>
        isOwner(current) && isCurrent()
          ? context.sessionId === session.sessionId
            ? applySessionConfigContext(current, context)
            : { ...current, workflowModeStatus: 'unknown' }
          : current,
      );
    } catch {
      setConnection((current) =>
        isOwner(current) && isCurrent()
          ? { ...current, workflowModeStatus: 'unknown' }
          : current,
      );
    }
  }

  // 【補足】設定変更（モデル・モード等）の Promise をタイムアウト付きで待ち、終了時（成功・失敗問わず
  // finally）に変更中フラグを解除する。reconcile が true で所有者が変わっていなければ、
  // daemon 側の実際の設定を読み直す処理をキューに積む。`<T>` はジェネリクス（Java と同様）。
  async function trackSessionConfigMutation<T>(
    session: DaemonSessionClient,
    operation: Promise<T>,
    timeoutMessage: string,
    mutation = beginSessionConfigMutation(sessionConfigGeneration, session),
    reconcile = true,
  ): Promise<T> {
    const isOwner = captureConfigOwner(session);
    try {
      return await withActionTimeout(operation, timeoutMessage);
    } finally {
      mutation.finish();
      if (
        reconcile &&
        isOwner() &&
        getConnection().workflowModeStatus !== undefined
      ) {
        queueSessionConfigRefresh(sessionConfigGeneration, session, () => {
          void reconcileSessionConfig(session, isOwner);
        });
      }
    }
  }

  // 【補足】入力テキストがスラッシュコマンド（/xxx）で、そのコマンドが組み込み（builtin-command）なら
  // true を返す＝添付ファイルを捨てる（組み込みコマンドは添付を使わないため）。
  // `//` や `/*` で始まる文やパス風の名前はコマンドとみなさない。コマンド一覧が未ロードで判定できない場合は
  // daemon から一覧を取り直す（その場合は Promise<boolean> を返すので、戻り値型がユニオン型になっている）。
  function discardsSlashCommandAttachments(
    session: DaemonSessionClient,
    text: string,
    hasAttachments: boolean,
    signal?: AbortSignal,
    isCurrent: () => boolean = () => sessionRef.current === session,
  ): boolean | Promise<boolean> {
    const trimmed = text.trim();
    if (!trimmed.startsWith('/')) return false;
    if (trimmed.startsWith('//') || trimmed.startsWith('/*')) return false;
    const name = trimmed.slice(1).trim().split(/\s+/, 1)[0];
    if (!name) return false;
    if (name.includes('/') || name.includes('\\')) return false;
    // Keep this lexical gate and two-pass lookup aligned with the daemon's
    // isSlashCommand/parseSlashCommand behavior. A built-in entry marks a
    // fully loaded command snapshot; until then unresolved commands fail closed.
    // The connection's snapshot belongs to the current session only; a
    // detached client must classify against its own catalog (the async read
    // below), not the session the user navigated to.
    // この字句的な判定と 2 段階の検索（name → altNames）は、daemon の isSlashCommand/parseSlashCommand の
    // 挙動と揃えておくこと。組み込みエントリの存在は「コマンド一覧のスナップショットが完全にロード済み」の
    // 目印であり、それまでは解決できないコマンドを安全側（fail closed）に倒す。
    // 接続が持つスナップショットは現在のセッションだけのもの。切り離されたクライアントは、ユーザーが
    // 移動した先のセッションではなく、自分のカタログ（下の非同期読み込み）に照らして分類しなければならない。
    let commands =
      sessionRef.current === session ? getConnection().commands : undefined;
    const findCommand = () =>
      commands?.find((candidate) => candidate.name === name) ??
      commands?.find((candidate) => candidate.altNames?.includes(name));
    const command = findCommand();
    if (
      hasAttachments &&
      !command &&
      !commands?.some((candidate) => candidate.source === 'builtin-command')
    ) {
      // The classification read bounds below the default action timeout and
      // races the caller's abort so a cancelled prompt settles immediately
      // instead of after the round trip.
      // 分類のための読み込みは既定のアクションタイムアウトより短く（5 秒）制限し、呼び出し側の中断（abort）と
      // 競争（race）させる。これによりキャンセルされたプロンプトは往復を待たずに即座に決着する。
      const request = withActionTimeout(
        session.supportedCommands(),
        'Loading commands timed out',
        5_000,
      );
      return (
        signal ? Promise.race([request, rejectOnAbort(signal)]) : request
      ).then((status) => {
        if (!isCurrent())
          throw new Error('Session changed before prompt submission');
        const mapped = mapSupportedCommands(status);
        commands = mapped.commands;
        setConnection((current) =>
          sessionRef.current === session
            ? { ...current, ...mapped, supportedCommands: status }
            : current,
        );
        const resolved = findCommand();
        return resolved
          ? resolved.source === 'builtin-command'
          : !commands.some(
              (candidate) => candidate.source === 'builtin-command',
            );
      });
    }
    if (command) return command.source === 'builtin-command';
    return !commands?.some(
      (candidate) => candidate.source === 'builtin-command',
    );
  }

  // 【補足】プロンプト本文と添付（画像・ファイル）から daemon に送る content ブロック列を組み立てる。
  // 手順:
  //   1. discardAttachments（組み込みコマンド）なら本文だけ。
  //   2. daemon が 'session_attachments' 機能を持ち uploadAttachment があれば、画像とファイルを事前アップロードする。
  //      持たない場合、ファイル添付はエラー、画像はインライン（base64）で送る。
  //   3. Promise.allSettled で全アップロードを並行実行し、全成功なら本文の先頭テキストに添付トークンを埋め込み、
  //      アップロード参照ブロックを本文の直後に挿入する。
  //   4. 一部でも失敗したら成功分を削除（ロールバック）し、404（エンドポイント無し）で画像だけならインライン送信に
  //      フォールバック、それ以外は AttachmentUploadError を投げる。
  // 戻り値の references は全参照、fileReferences はファイル（画像以外）の参照だけ。
  async function promptContentWithUploadedAttachments(
    session: DaemonSessionClient,
    text: string,
    images: ReadonlyArray<{ data: string; mimeType: string }>,
    files: ReadonlyArray<{
      name: string;
      data: Blob;
      text?: string;
      mimeType: string;
    }>,
    discardAttachments: boolean,
    signal?: AbortSignal,
  ): Promise<{
    content: PromptContentBlock[];
    references: DaemonSessionAttachmentReference[];
    fileReferences: DaemonSessionAttachmentReference[];
  }> {
    if (discardAttachments) {
      return {
        content: toDaemonPromptContent(text),
        references: [],
        fileReferences: [],
      };
    }
    const supportsAttachmentUpload =
      getConnection().capabilities?.features.includes('session_attachments') ===
      true;
    const canUploadAttachments =
      supportsAttachmentUpload &&
      typeof session.uploadAttachment === 'function';
    if (files.length > 0 && !canUploadAttachments) {
      throw new Error('File attachment upload is not supported');
    }
    const uploadableImages = canUploadAttachments
      ? images.filter((image) => image.mimeType !== 'image/*')
      : [];
    const inlineImages = images.filter(
      (image) => !uploadableImages.includes(image),
    );
    const uploadableFiles = canUploadAttachments ? files : [];
    const inlineFiles = files.filter((file) => !uploadableFiles.includes(file));
    if (uploadableImages.length === 0 && uploadableFiles.length === 0) {
      return {
        content: toDaemonPromptContent(text, images, files),
        references: [],
        fileReferences: [],
      };
    }
    const results = await Promise.allSettled([
      ...uploadableImages.map(
        async (image) =>
          await session.uploadAttachment(
            daemonPromptImageToBlob(image),
            imageAttachmentName(image.mimeType),
            imageAttachmentMimeType(image.mimeType),
            signal,
          ),
      ),
      ...uploadableFiles.map(
        async (file) =>
          await session.uploadAttachment(
            file.data,
            file.name,
            file.mimeType,
            signal,
          ),
      ),
    ]);
    const references = results.flatMap((result) =>
      result.status === 'fulfilled' ? [result.value] : [],
    );
    const failure = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (!failure) {
      const content = toDaemonPromptContent(text, inlineImages, inlineFiles);
      const fileReferences = references.slice(uploadableImages.length);
      content[0] = {
        type: 'text',
        text: withAttachmentTokens(
          text,
          files.map((file, index) =>
            attachmentUriForName(
              fileReferences[index]?.attachmentId ?? file.name,
            ),
          ),
        ),
      };
      content.splice(1, 0, ...references);
      return {
        content,
        references,
        fileReferences,
      };
    }
    await removeUploadedAttachments(session, references);
    if (extractHttpStatus(failure.reason) === 404) {
      if (uploadableFiles.length > 0) {
        throw new AttachmentUploadError(failure.reason);
      }
      return {
        content: toDaemonPromptContent(text, images, files),
        references: [],
        fileReferences: [],
      };
    }
    throw new AttachmentUploadError(failure.reason);
  }

  // 【補足】アップロード済み添付を daemon から削除する（失敗しても無視するベストエフォート）。
  async function removeUploadedAttachments(
    session: DaemonSessionClient,
    references: readonly DaemonSessionAttachmentReference[],
  ): Promise<void> {
    await Promise.allSettled(
      references.map((reference) =>
        session.removeAttachment(reference.attachmentId),
      ),
    );
  }

  // 【補足】プロンプト受理（admission）が一時的に失敗したときの再試行間隔（1 回目 400ms、2 回目 1200ms）。
  // `as const` は配列を読み取り専用のタプル型（readonly [400, 1200]）として推論させる指定。
  const PROMPT_ADMISSION_RETRY_DELAYS_MS = [400, 1200] as const;

  // 【補足】指定ミリ秒待つ Promise。待機中に signal が中断されたらタイマーを解除して即 reject する
  // （中断可能な sleep）。{ once: true } でリスナーは 1 回呼ばれたら自動解除される。
  function waitForAdmissionRetryDelay(
    ms: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted) {
      return Promise.reject(
        signal.reason ?? new DOMException('Aborted', 'AbortError'),
      );
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  // 【補足】プロンプトが受理された後、アップロード済み添付を daemon の「セッションソース（session sources）」
  // として登録する（daemon が 'session_sources' 機能を持つ場合のみ）。失敗したものは、再試行しても無駄な
  // エラー（上限到達・不正・添付消失）を除いて remaining に残し、警告通知の sourceRetry ボタンから
  // 再試行できるようにする。送信自体は成功しているので、通知は「送信済みだが一部保存できなかった」という扱い。
  const registerAcceptedAttachmentSources = (
    session: DaemonSessionClient,
    references: readonly DaemonSessionAttachmentReference[],
    fileReferences: readonly DaemonSessionAttachmentReference[],
    files: readonly { name: string }[],
  ): void => {
    if (
      !references.length ||
      !getConnection().capabilities?.features.includes('session_sources')
    )
      return;
    const sessionId = session.sessionId;
    const clientId = session.clientId;
    let remaining = references.map((reference) => ({
      reference,
      title:
        files[fileReferences.indexOf(reference)]?.name ??
        reference.attachmentId,
    }));
    const retry = async (): Promise<void> => {
      if (sessionRef.current !== session) return;
      const results = await Promise.allSettled(
        remaining.map(({ reference: attachment, title }) =>
          session.client.upsertSessionSource(
            sessionId,
            {
              title,
              locator: {
                type: 'attachment',
                attachmentId: attachment.attachmentId,
              },
            },
            clientId,
          ),
        ),
      );
      remaining = remaining.filter((_, index) => {
        const result = results[index];
        if (result?.status !== 'rejected') return false;
        const code = getDaemonErrorCode(result.reason);
        return (
          code !== 'source_limit_reached' &&
          code !== 'invalid_source' &&
          code !== 'source_attachment_not_found'
        );
      });
      if (sessionRef.current !== session || !remaining.length) return;
      noticeForSession(session)({
        severity: 'warning',
        category: 'user_action',
        code: 'daemon.sources.registration_failed',
        message: 'Message sent; some source details could not be saved',
        recoverable: true,
        sourceRetry: retry,
      });
    };
    void retry().catch(() => {});
  };

  // 【補足】既に現在のセッションではなくなった（stale）セッション向けの通知は UI に出さず捨てる、
  // addNotice と同じシグネチャのダミー関数。
  const ignoreStaleNotice: AddDaemonSessionNotice = (notice) => ({
    ...notice,
    id: notice.id ?? 'stale-session-notice',
    createdAt: notice.createdAt ?? 0,
  });
  // 【補足】セッションに応じた通知関数を返す。現在のセッションなら本物の addNotice、そうでなければ破棄用。
  // 通知の所有セッションが変わったら、抑制済みエラーキーの集合をリセットする。
  const noticeForSession = (session: DaemonSessionClient) => {
    if (sessionRef.current !== session) return ignoreStaleNotice;
    if (noticeOwner !== session) silentHardFailureNoticeKeys.clear();
    noticeOwner = session;
    return addNotice;
  };

  // 【補足】現在のセッションに紐づくブラウザ側の一時状態をすべて破棄する。実行中プロンプトを
  // AbortController で中断、完了記録を消去、保留中のロードがあればタイマー解除・復元セッション切り離し・
  // AbortError で reject し、トランスクリプトストアと復元対象をリセットする。新規セッション開始時などに使う。
  function clearActiveSessionState() {
    clearLiveJournalRepair();
    silentHardFailureNoticeKeys.clear();
    for (const [, active] of activePromptsRef.current) {
      active.controller.abort();
    }
    activePromptsRef.current.clear();
    settledPromptsRef.current.clear();
    setPromptStatus('idle');
    clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
    if (pendingSessionLoadRef.current) {
      if (
        skipNextCleanupDetachSessionRef.current?.sessionId ===
        pendingSessionLoadRef.current.sessionId
      ) {
        skipNextCleanupDetachSessionRef.current = undefined;
      }
      clearPendingLoadTimeout(pendingSessionLoadRef.current);
      detachPendingRestoredSession(pendingSessionLoadRef.current);
      pendingSessionLoadRef.current.reject(
        new DOMException('Session cleared', 'AbortError'),
      );
      pendingSessionLoadRef.current = undefined;
    }
    store.reset();
    setRestoreSessionId(undefined);
    setRestoreSessionContext(undefined);
  }

  // 【補足】セッション読み込み（load/resume/attach）の「保留中ロード」を登録し、その完了を待つ Promise を返す。
  // 実際の読み込みは DaemonSessionProvider.tsx 側の effect（restoreSessionNonce 等の変化で起動）が行い、
  // 終わったら pendingSessionLoadRef.current.resolve/reject を呼んでこの Promise を決着させる。
  // - loadId で世代を管理し、前の保留中ロードは「新しい要求に置き換えられた」AbortError で reject する。
  // - watchdog タイマー（attach は 30 秒、load/resume は広告値ベース）が切れたら、接続を disconnected に戻して
  //   タイムアウトエラーで reject する（ただし既にそのセッションが現在のセッションになっていれば接続状態は触らない）。
  // `new Promise((resolve, reject) => ...)` の resolve/reject を外部（ref）に保存するのは
  // 「外から決着させられる Promise（deferred パターン）」の典型。
  function startPendingSessionLoad(
    sessionId: string,
    mode: PendingSessionLoad['mode'],
    sessionContext?: DaemonProductSessionContext,
    signal?: AbortSignal,
    replaySource?: PendingSessionLoad['replaySource'],
    restoredSession?: DaemonSessionClient,
  ): Promise<void> {
    const loadId = pendingSessionLoadIdRef.current + 1;
    pendingSessionLoadIdRef.current = loadId;
    if (pendingSessionLoadRef.current) {
      clearPendingLoadTimeout(pendingSessionLoadRef.current);
      detachPendingRestoredSession(pendingSessionLoadRef.current);
      pendingSessionLoadRef.current.reject(
        new DOMException(
          `Session ${mode} superseded by a newer request`,
          'AbortError',
        ),
      );
    }
    const loadPromise = new Promise<void>((resolve, reject) => {
      const restoreTimeouts = resolveSessionRestoreTimeouts(
        getConnection().capabilities,
      );
      const watchdogTimeoutMs =
        mode === 'attach'
          ? ATTACH_WATCHDOG_TIMEOUT_MS
          : restoreTimeouts.watchdogTimeoutMs;
      const timeout =
        watchdogTimeoutMs === undefined
          ? undefined
          : setTimeout(() => {
              if (pendingSessionLoadRef.current?.id === loadId) {
                detachPendingRestoredSession(pendingSessionLoadRef.current);
                pendingSessionLoadRef.current = undefined;
                if (sessionRef.current?.sessionId !== sessionId) {
                  manualSessionClearRef.current = true;
                  setRestoreSessionId(undefined);
                  setRestoreSessionContext(undefined);
                  setConnection((current) => {
                    if (
                      current.status !== 'connecting' ||
                      current.sessionId !== sessionId
                    ) {
                      return current;
                    }
                    return {
                      ...getConnectionAfterSessionClear(current, sessionId),
                      status: 'disconnected',
                      sessionId: undefined,
                    };
                  });
                }
                reject(
                  dispatchActionError(
                    addNotice,
                    `${capitalize(mode)} session failed`,
                    new Error(`Session ${mode} timed out`),
                    getSessionLoadNoticeOperation(mode),
                  ),
                );
              }
            }, watchdogTimeoutMs);
      pendingSessionLoadRef.current = {
        id: loadId,
        sessionId,
        mode,
        ...(sessionContext ? { sessionContext } : {}),
        timeout,
        ...(mode !== 'attach'
          ? { requestTimeoutMs: restoreTimeouts.requestTimeoutMs }
          : {}),
        resolve,
        reject,
        ...(signal ? { signal } : {}),
        ...(replaySource ? { replaySource } : {}),
        ...(restoredSession ? { restoredSession } : {}),
      };
    });
    return loadPromise;
  }

  // 【補足】別セッション（または同じセッションの再読み込み）へ切り替える中核処理。
  // 手順:
  //   1. 中断済みなら即 reject。採用されなかった復元セッション（restoredSession）は detach する。
  //   2. 現在のコンテキストと引数から切り替え先のセッションコンテキスト/ワークスペースを決め、保留中ロードを登録する。
  //   3. 現在のセッションの実行中プロンプト待ちを中断し、daemon 権威のアクティブプロンプト状態もリセットする。
  //   4. 現在のセッションを detach（同じセッションの再読み込みなら、ロード成功後に detach）。
  //   5. 接続状態を 'connecting' にし、セッション固有フィールドをクリア。standalone/Live をまたぐ場合は
  //      ワークスペースのメタデータも捨てる。
  //   6. setRestoreSessionNonce を進めて Provider 側の復元 effect を起動する。
  //   7. 失敗時は接続にエラーを記録（失敗した対象は表示したまま）し、エラーを再送出する。
  // 呼び出し元: 本ファイルの loadSession / resumeSession 等のアクション。
  function startSessionSwitch(
    sessionId: string,
    mode: 'load' | 'resume',
    options?: {
      workspaceCwd?: string;
      sessionContext?: DaemonProductSessionContext;
      reconcilePromptActivity?: boolean;
      artifactCountHint?: number;
      failureAction?: string;
      failureOperation?: DaemonNoticeOperation;
      restoredSession?: DaemonSessionClient;
    },
    signal?: AbortSignal,
    replaySource?: PendingSessionLoad['replaySource'],
  ): Promise<void> {
    let restoredAdopted = false;
    const detachUnadoptedRestored = () => {
      if (!restoredAdopted && options?.restoredSession) {
        void options.restoredSession.detach().catch(() => {});
      }
    };
    if (replaySource !== 'memory') {
      clearLiveJournalRepair();
    }
    if (signal?.aborted) {
      detachUnadoptedRestored();
      return Promise.reject(
        new DOMException('Session load cancelled', 'AbortError'),
      );
    }
    let targetSessionContext: DaemonProductSessionContext | undefined;
    let targetWorkspaceCwd: string | undefined;
    let currentSession: DaemonSessionClient | undefined;
    let currentSessionId: string | undefined;
    let currentConnection: ReturnType<typeof getConnection>;
    let currentSessionContext: DaemonProductSessionContext | undefined;
    let loadPromise: Promise<void>;
    try {
      manualSessionClearRef.current = false;
      currentSession = sessionRef.current;
      currentSessionId = currentSession?.sessionId;
      currentConnection = getConnection();
      currentSessionContext =
        currentConnection.sessionContext ??
        (currentConnection.workspaceCwd
          ? { kind: 'workspace' as const, cwd: currentConnection.workspaceCwd }
          : daemonClientSessionContext(currentSession));
      const fallbackContext = currentConnection.error
        ? getDefaultSessionContext()
        : (currentSessionContext ?? getDefaultSessionContext());
      targetSessionContext = resolveActionSessionContext(
        options?.sessionContext,
        options?.workspaceCwd,
        fallbackContext,
      );
      targetWorkspaceCwd =
        targetSessionContext?.kind === 'workspace'
          ? targetSessionContext.cwd
          : undefined;
      loadPromise = startPendingSessionLoad(
        sessionId,
        mode,
        targetSessionContext,
        signal,
        replaySource,
        options?.restoredSession,
      );
      restoredAdopted = true;
    } catch (error) {
      detachUnadoptedRestored();
      throw error;
    }
    const pendingLoad = pendingSessionLoadRef.current;
    if (pendingLoad && options?.reconcilePromptActivity) {
      pendingLoad.reconcilePromptActivity = true;
    }
    const activePrompt = currentSessionId
      ? activePromptsRef.current.get(currentSessionId)
      : undefined;
    activePrompt?.reject?.(
      new DOMException('Session switch interrupted prompt wait', 'AbortError'),
    );
    if (currentSessionId) {
      activePromptsRef.current.delete(currentSessionId);
    }
    daemonActivePromptRef.current = undefined;
    resetCurrentSessionActivePrompt();
    const reloadingCurrentSession =
      mode === 'load' &&
      currentSessionId === sessionId &&
      sessionContextKey(currentSessionContext) ===
        sessionContextKey(targetSessionContext);
    const crossesNonWorkspaceBoundary =
      sessionContextKey(currentSessionContext) !==
        sessionContextKey(targetSessionContext) &&
      (currentSessionContext?.kind === 'standalone' ||
        currentSessionContext?.kind === 'live' ||
        targetSessionContext?.kind === 'standalone' ||
        targetSessionContext?.kind === 'live');
    const switchesNonWorkspaceSession =
      currentConnection.sessionId !== undefined &&
      currentConnection.sessionId !== sessionId &&
      currentSessionContext?.kind === targetSessionContext?.kind &&
      (targetSessionContext?.kind === 'standalone' ||
        targetSessionContext?.kind === 'live');
    if (currentSession) {
      const detachCurrentSession = () =>
        currentSession.detach().catch((error: unknown) => {
          console.warn(
            '[DaemonSessionActions] detach before session switch failed:',
            error,
          );
        });
      if (reloadingCurrentSession) {
        skipNextCleanupDetachSessionRef.current = currentSession;
        void loadPromise
          .then(detachCurrentSession, () => undefined)
          .finally(() => {
            if (skipNextCleanupDetachSessionRef.current === currentSession) {
              skipNextCleanupDetachSessionRef.current = undefined;
            }
          });
      } else {
        void detachCurrentSession();
      }
    }
    if (!reloadingCurrentSession) sessionRef.current = undefined;
    if (!reloadingCurrentSession) {
      setConnection((current) => {
        const base =
          crossesNonWorkspaceBoundary || switchesNonWorkspaceSession
            ? getConnectionAfterSessionClear(current, currentSessionId, false)
            : current;
        return {
          ...base,
          status: 'connecting',
          sessionId,
          sessionContext: targetSessionContext,
          workspaceCwd: targetWorkspaceCwd,
          gitBranch:
            current.workspaceCwd === targetWorkspaceCwd
              ? base.gitBranch
              : undefined,
          standaloneSession: undefined,
          clientId: undefined,
          displayName: undefined,
          titleSource: undefined,
          backgroundTurn: undefined,
          finishedBackgroundTurnId: undefined,
          backgroundTurnObservedAt: undefined,
          goalState: undefined,
          error: undefined,
          errorStatus: undefined,
          missingSession: false,
          loadingTranscript: true,
          catchingUp: undefined,
          // Click-time artifact count from the list summary, keyed like the
          // restored snapshot so the optimistic switch cannot leak it across
          // sessions. Both fields move together; no hint clears any stale one.
          // 一覧サマリーから得たクリック時点のアーティファクト数。復元スナップショットと同様に sessionId で
          // キー付けし、楽観的な切り替えでセッション間に漏れないようにする。2 つのフィールドは常に一緒に動き、
          // ヒントが無い場合は古いヒントを消す。
          artifactCountHint: options?.artifactCountHint,
          artifactCountHintSessionId:
            options?.artifactCountHint !== undefined ? sessionId : undefined,
        };
      });
    }
    if (!reloadingCurrentSession || !options?.reconcilePromptActivity) {
      setPromptStatus('idle');
    }
    settledPromptsRef.current.clear();
    clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
    if (!reloadingCurrentSession) store.reset();
    setRestoreMode(mode);
    setRestoreSessionId(sessionId);
    setRestoreSessionContext(targetSessionContext);
    setRestoreSessionNonce((nonce) => nonce + 1);
    return loadPromise.catch((error: unknown) => {
      if (
        pendingLoad?.reconcilePromptActivity &&
        pendingSessionLoadIdRef.current !== pendingLoad.id
      ) {
        throw error;
      }
      // The failed target stays visible (sessionId + workspaceCwd) so the UI
      // can render the load error in context. Only mark the connection as
      // failed; the next switch's workspace derivation skips a failed
      // connection so it cannot inherit this target's workspace. While this
      // load is still the current one — a superseding load has already
      // replaced the connecting state.
      // 失敗した対象（sessionId + workspaceCwd）は表示したままにし、UI がその文脈でロードエラーを描画できるようにする。
      // 接続を失敗状態としてマークするだけにする。次の切り替えでのワークスペース導出は失敗した接続を
      // 飛ばすので、この対象のワークスペースを引き継ぐことはない。これを行うのはこのロードがまだ現行のもので
      // ある間だけ（後続のロードが既に connecting 状態を置き換えている場合は行わない）。
      if (
        !isAbortError(error) &&
        (pendingSessionLoadRef.current === undefined ||
          pendingSessionLoadRef.current === pendingLoad)
      ) {
        if (
          pendingLoad?.reconcilePromptActivity &&
          getConnection().sessionId === sessionId &&
          !hasLocallySubmittedPrompt(activePromptsRef.current, sessionId)
        ) {
          setPromptStatus('idle');
        }
        setConnection((current) => ({
          ...current,
          error: error instanceof Error ? error.message : String(error),
          errorStatus: extractHttpStatus(error),
          standaloneSession:
            targetSessionContext?.kind === 'standalone'
              ? {
                  ...current.standaloneSession,
                  errorCode: getDaemonErrorCode(error),
                }
              : undefined,
          loadingTranscript: undefined,
          catchingUp: undefined,
          // The failed target stays visible (sessionId + workspaceCwd
          // above), but its click-time count must not outlive the load:
          // no snapshot or cache entry will ever retire it on this path.
          // 失敗した対象は（上の sessionId + workspaceCwd で）表示したままだが、クリック時点の件数はロードより
          // 長生きさせてはならない。この経路ではスナップショットもキャッシュエントリもそれを破棄しないため。
          artifactCountHint: undefined,
          artifactCountHintSessionId: undefined,
        }));
      }
      if (isSystemOverloadedError(error)) {
        throw dispatchActionError(
          addNotice,
          options?.failureAction ?? `${capitalize(mode)} session failed`,
          error,
          options?.failureOperation ?? getSessionLoadNoticeOperation(mode),
          { code: 'system_overloaded' },
        );
      }
      throw error;
    });
  }

  // 【補足】ここから下が外部に公開するアクション（DaemonSessionActions）の実装。
  // 各メソッドは types.ts の DaemonSessionActions インターフェースに沿っており、引数の型はそこから推論される。
  return {
    // 【補足】daemon のライブ状態ポーリング（workspace_session_live_state）から得た「プロンプト実行中か」を
    // 受け取り、UI のプロンプト状態を補正する。主な目的は、終了イベントが届かなかったターン
    // （ストリーム切断・daemon 再起動）でスピナーが回り続けるのを防ぐ「バックストップ」。
    // - owner（workspaceCwd + sessionId）が現在のセッションと違う、または古いリクエストの結果なら無視する。
    // - backgroundTurn（バックグラウンドで続くターン）情報を接続状態に反映する。
    // - active が false（または true → 不明への変化）で、このブラウザが送ったプロンプトでなければ、
    //   トランスクリプトを flush してアシスタント出力を完了扱いにし、プロンプト状態を idle にする。
    // - active が undefined（権威喪失）で UI がまだ実行中なら、セッションを再読み込みして実態と突き合わせる。
    setDaemonActivePrompt(
      active,
      owner = {
        workspaceCwd: sessionRef.current?.workspaceCwd,
        sessionId: sessionRef.current?.sessionId,
      },
      backgroundTurn,
      requestStartedAt,
    ) {
      backgroundTurn = parseDaemonBackgroundTurn(backgroundTurn);
      const connection = getConnection();
      const backstopSession = sessionRef.current;
      if (
        backstopSession !== undefined &&
        connection.sessionId === backstopSession.sessionId &&
        (backstopSession.workspaceCwd !== owner.workspaceCwd ||
          backstopSession.sessionId !== owner.sessionId)
      ) {
        return;
      }
      if (
        connection.sessionId === owner.sessionId &&
        backstopSession?.sessionId === owner.sessionId &&
        backstopSession?.workspaceCwd === owner.workspaceCwd &&
        requestStartedAt !== undefined &&
        requestStartedAt <= (connection.backgroundTurnObservedAt ?? -Infinity)
      )
        return;
      const previous = daemonActivePromptRef.current;
      const pendingLoad = pendingSessionLoadRef.current;
      const reconcilingActivity =
        pendingLoad?.reconcilePromptActivity === true &&
        pendingLoad.sessionId === owner.sessionId &&
        backstopSession?.workspaceCwd === owner.workspaceCwd;
      if (
        reconcilingActivity &&
        previous?.active === false &&
        previous.sessionId === owner.sessionId &&
        previous.workspaceCwd === owner.workspaceCwd &&
        active !== false
      ) {
        // Completion observed during recovery outranks older active samples.
        // 復旧中に観測された「完了」は、それより古い「実行中」のサンプルより優先する。
        return;
      }
      daemonActivePromptRef.current = { active, ...owner };
      if (
        active !== undefined &&
        backstopSession?.sessionId === owner.sessionId &&
        backstopSession?.workspaceCwd === owner.workspaceCwd
      ) {
        setConnection((current) => {
          const nextBackgroundTurn =
            current.finishedBackgroundTurnId === backgroundTurn?.turnId
              ? undefined
              : backgroundTurn;
          return current.backgroundTurn === nextBackgroundTurn
            ? current
            : {
                ...current,
                backgroundTurn: nextBackgroundTurn,
                backgroundTurnObservedAt:
                  requestStartedAt ?? current.backgroundTurnObservedAt,
                finishedBackgroundTurnId:
                  current.backgroundTurn && !nextBackgroundTurn
                    ? current.backgroundTurn.turnId
                    : current.finishedBackgroundTurnId,
              };
        });
      }
      // A fresh `false` is a settle signal even when this provider has not seen
      // the preceding `true`; that is how a restored prompt is released after
      // the first post-attach live-state poll. The bridge withholds cached
      // answers until that fresh poll. Losing a previously known `true`
      // reconciles a running observer against a fresh load snapshot.
      // Gaining `true` never revives a finished turn: the live-state poll
      // trails the event stream, so reviving would flash the indicator back on
      // for one poll interval after every turn_complete. A turn that really is
      // still running is revived by its next event, as it was before this
      // signal existed.
      //
      // 日本語
      // このプロバイダーが直前の `true` を見ていなくても、新しい `false` は完了（settle）のシグナルである。
      // 復元されたプロンプトは、attach 後最初のライブ状態ポーリングでこうして解放される。ブリッジは
      // その新しいポーリングまでキャッシュ済みの回答を保留する。以前に分かっていた `true` を失うと、
      // 実行中のオブザーバーを新しいロードスナップショットと突き合わせる。
      // `true` を得ても、終わったターンを復活させることはない。ライブ状態のポーリングはイベントストリームより
      // 遅れるため、復活させると turn_complete のたびに 1 ポーリング間隔だけインジケーターが再点灯してしまう。
      // 本当にまだ実行中のターンは、このシグナルが存在する前と同様、次のイベントによって復活する。
      const lostAuthority =
        previous?.active === true &&
        previous.workspaceCwd === owner.workspaceCwd &&
        previous.sessionId === owner.sessionId;
      if (
        backstopSession === undefined ||
        backstopSession.workspaceCwd !== owner.workspaceCwd ||
        backstopSession.sessionId !== owner.sessionId ||
        active === true ||
        (!lostAuthority && active !== false)
      ) {
        return;
      }
      // Terminal events normally settle the turn well before this. This is the
      // backstop for the ones that never arrive (dropped stream, daemon
      // restart mid-turn), so a pane held alive through silent tool gaps
      // cannot stay stuck on a turn the daemon already finished (#9487).
      // A prompt this browser submitted settles via its own terminal handling;
      // a lagging live-state sample must not cut it short. A *restored* prompt
      // (the /load snapshot after a refresh) has no local terminal handling —
      // the event stream is its only settle path, which is exactly the failure
      // this backstop covers — so settle it here rather than deferring to it.
      // 通常は終了イベントがこれよりずっと前にターンを完了させる。これは届かなかった終了イベント
      // （ストリーム断、ターン途中の daemon 再起動）に対するバックストップで、ツール実行中の無音の間も
      // 生かされていたペインが、daemon 側では既に終わったターンで止まったままにならないようにする（#9487）。
      // このブラウザが送信したプロンプトは自身の終了処理で完了するので、遅れて届いたライブ状態のサンプルで
      // 途中で打ち切ってはならない。*復元された* プロンプト（リフレッシュ後の /load スナップショット）は
      // ローカルの終了処理を持たず、イベントストリームが唯一の完了経路であり、それこそがこのバックストップが
      // カバーする失敗なので、イベントストリームに任せずここで完了させる。
      if (
        hasLocallySubmittedPrompt(
          activePromptsRef.current,
          backstopSession.sessionId,
        )
      ) {
        return;
      }
      if (active === undefined && getPromptStatus() !== 'idle') {
        void startSessionSwitch(backstopSession.sessionId, 'load', {
          sessionContext:
            connection.sessionContext ??
            daemonClientSessionContext(backstopSession),
          reconcilePromptActivity: true,
        }).catch(() => undefined);
        return;
      }
      const settledRestoredPrompt = settleRestoredActivePrompt();
      if (
        !lostAuthority &&
        !settledRestoredPrompt &&
        !connection.backgroundTurn &&
        !reconcilingActivity
      )
        return;
      // Commit the buffered batch before reading the store. Without this the
      // read races the 16ms window: a chunk burst still buffered at flip time
      // lands *after* the `assistant.done` below, and the reducer mints a fresh
      // `streaming: true` block that nothing is left to close — the final
      // message then renders a streaming cursor forever. Flushing first folds
      // that burst into the block this settle closes.
      // ストアを読む前にバッファ済みのバッチを確定させる。これが無いと読み込みが 16ms の窓と競合する。
      // 切り替え時点でまだバッファにあるチャンクの塊が下の `assistant.done` の *後に* 着地し、
      // reducer が誰も閉じない新しい `streaming: true` ブロックを作ってしまう。すると最終メッセージに
      // ストリーミングカーソルが永遠に表示される。先に flush すれば、その塊はこの完了処理が閉じるブロックに取り込まれる。
      flushTranscript();
      if (store.getSnapshot().activeAssistantBlockId) {
        store.dispatch({ type: 'assistant.done', reason: 'daemon_idle' });
        clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
      }
      // Still no active block after the flush: nothing to close, and an armed
      // passive timer (if any) stays armed harmlessly — it no-ops without an
      // active block.
      // A turn settled from live state rather than from a terminal event is
      // the interesting case for an oncall report: it says the event stream
      // never delivered one.
      // flush 後もアクティブなブロックが無い場合: 閉じるものは無く、仕掛けられた受動タイマー（もしあれば）は
      // そのままでも無害（アクティブなブロックが無ければ何もしない）。
      // 終了イベントではなくライブ状態からターンを完了させたケースは、オンコール報告で注目すべきもの。
      // イベントストリームが終了イベントを届けなかったことを意味するため。
      console.debug(
        '[DaemonSessionActions] settled turn from daemon prompt state (sessionId=%s, daemonActivePrompt=%s)',
        backstopSession.sessionId,
        String(active),
      );
      setPromptStatus('idle');
    },

    // 【補足】ユーザーのプロンプトを現在のセッションに送信するメインのアクション。
    // 流れ:
    //   1. 現在のセッションを取得（無ければエラー通知）。同じセッションで実行中なら拒否。
    //   2. AbortController を作って activePromptsRef に登録し、プロンプト状態を 'waiting' にする。
    //   3. 画像・ファイルを正規化し、組み込みスラッシュコマンドなら添付を捨てる判定をする。
    //   4. 添付が無い等の条件なら、楽観的（optimistic）にユーザーメッセージを先にトランスクリプトへ追加する。
    //   5. 添付をアップロードし、PromptRequest（本文・idempotencyKey・_meta 等）を組み立てて送信する。
    //      idempotencyKey がある場合だけ、一時的な失敗を最大 2 回（400ms/1200ms 後）再試行する
    //      （同じキーなら daemon 側で重複受理されないため安全に再送できる）。
    //   6. 受理後はターン完了（completion）を待ち、完了・失敗・キャンセルに応じて状態と通知を更新する。
    // 呼び出し元: UI の入力欄（Composer 系コンポーネント）から DaemonSessionProvider 経由で呼ばれる【推測】。
    async sendPrompt(text, options) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Prompt failed',
        'send_prompt',
      );
      const sessionId = session.sessionId;
      if (activePromptsRef.current.has(sessionId)) {
        throw dispatchActionError(
          addNotice,
          'Prompt failed',
          'A prompt is already in progress',
          'send_prompt',
        );
      }
      clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
      const localPrompt = { sessionId, startedAt: Date.now() };
      setConnection((current) => ({ ...current, localPrompt }));
      setPromptStatus('waiting');
      const ctrl = new AbortController();
      activePromptsRef.current.set(sessionId, {
        controller: ctrl,
        replayedTurnEvents: new Map(),
      });
      let admissionError = false;
      let beforeDispatchFailed = false;
      try {
        // Normalize images once and pass the same array to both calls
        // 画像の正規化は一度だけ行い、同じ配列を両方の呼び出しに渡す
        const normalizedImages: Array<{ data: string; mimeType: string }> = (
          options?.images ?? []
        ).map((img) => ({
          data: img.data,
          mimeType:
            img.mimeType || img.mediaType || img.media_type || 'image/*',
        }));
        const normalizedFiles = normalizePromptFiles(options?.files);
        const classification = discardsSlashCommandAttachments(
          session,
          text,
          normalizedImages.length > 0 || normalizedFiles.length > 0,
          ctrl.signal,
        );
        const discardAttachments =
          typeof classification === 'boolean'
            ? classification
            : await classification;
        if (sessionRef.current !== session)
          throw new Error('Session changed before prompt submission');
        ctrl.signal.throwIfAborted();
        const adapter = adapterFor(session);
        if (adapter) {
          await session.waitForEventStream(ctrl.signal);
          if (sessionRef.current !== session) {
            throw new Error('Session changed before prompt submission');
          }
        }
        const displayedImages = discardAttachments ? [] : normalizedImages;
        const displayedFiles = discardAttachments ? [] : normalizedFiles;
        const inputAnnotations =
          options?.inputAnnotations && options.inputAnnotations.length > 0
            ? options.inputAnnotations
            : undefined;
        const shouldRecordUserMessage =
          options?.optimisticUserMessage !== false;
        const shouldAppendOptimisticMessage =
          !adapter && shouldRecordUserMessage;
        const optimisticMessageAppended =
          shouldAppendOptimisticMessage &&
          displayedImages.length === 0 &&
          displayedFiles.length === 0 &&
          !options?.beforeDispatch;
        let optimisticBlockId: string | undefined = options?.bindBlockId;
        if (optimisticMessageAppended) {
          store.appendLocalUserMessage(
            text,
            displayedImages,
            inputAnnotations ? { inputAnnotations } : undefined,
            [],
          );
          if (onPromptAdmitted) {
            optimisticBlockId = store.getSnapshot().blocks.at(-1)?.id;
          }
        }
        let uploaded: Awaited<
          ReturnType<typeof promptContentWithUploadedAttachments>
        >;
        try {
          uploaded = await promptContentWithUploadedAttachments(
            session,
            text,
            normalizedImages,
            normalizedFiles,
            discardAttachments,
            ctrl.signal,
          );
        } catch (error) {
          if (
            sessionRef.current === session &&
            shouldRecordUserMessage &&
            !optimisticMessageAppended
          ) {
            store.appendLocalUserMessage(
              text,
              displayedImages,
              inputAnnotations ? { inputAnnotations } : undefined,
              promptFilesForTranscript(displayedFiles, [], true),
            );
          }
          throw error instanceof AttachmentUploadError ? error.reason : error;
        }
        if (ctrl.signal.aborted) {
          await removeUploadedAttachments(session, uploaded.references);
          if (
            sessionRef.current === session &&
            shouldRecordUserMessage &&
            !optimisticMessageAppended &&
            !options?.beforeDispatch
          ) {
            store.appendLocalUserMessage(
              text,
              displayedImages,
              inputAnnotations ? { inputAnnotations } : undefined,
              promptFilesForTranscript(displayedFiles, [], true),
            );
          }
          ctrl.signal.throwIfAborted();
        }
        const promptRequest: Record<string, unknown> = {
          prompt: uploaded.content,
          eventDetailMode: getEventDetailMode(),
        };
        if (options?.idempotencyKey) {
          promptRequest['idempotencyKey'] = options.idempotencyKey;
        }
        options?.onAdmissionStarted?.();
        if (inputAnnotations || typeof options?.submittedPrompt === 'string') {
          promptRequest['_meta'] = {
            ...(typeof options?.submittedPrompt === 'string'
              ? { 'qwen.submittedPrompt': options.submittedPrompt }
              : {}),
            ...(inputAnnotations ? { inputAnnotations } : {}),
          };
        }
        if (options?.retry) {
          promptRequest['retry'] = true;
        }
        if (options?.suppressInputHistory) {
          promptRequest['suppressInputHistory'] = true;
        }
        let accepted: PromptAdmission;
        // 【補足】呼び出し側の beforeDispatch をラップし、その中で例外（同期・非同期どちらも）が起きたかを
        // beforeDispatchFailed に記録する。beforeDispatch 自体の失敗は再試行せず、トランスクリプトへの
        // ユーザーメッセージ追加も行わないために区別している。
        const guardedBeforeDispatch = options?.beforeDispatch
          ? (clientId: string | undefined): void | Promise<void> => {
              beforeDispatchFailed = false;
              try {
                const result = options.beforeDispatch!(clientId);
                if (
                  result &&
                  typeof (result as Promise<void>).then === 'function'
                ) {
                  return (result as Promise<void>).catch((error: unknown) => {
                    beforeDispatchFailed = true;
                    throw error;
                  });
                }
                return result;
              } catch (error) {
                beforeDispatchFailed = true;
                throw error;
              }
            }
          : undefined;
        try {
          const request = promptRequest as PromptRequest;
          for (let attempt = 0; ; attempt += 1) {
            beforeDispatchFailed = false;
            try {
              accepted = await submitSessionPrompt(
                session,
                request,
                ctrl.signal,
                guardedBeforeDispatch,
              );
              break;
            } catch (error) {
              const retryDelayMs = PROMPT_ADMISSION_RETRY_DELAYS_MS[attempt];
              if (
                beforeDispatchFailed ||
                !options?.idempotencyKey ||
                adapter ||
                retryDelayMs === undefined ||
                ctrl.signal.aborted ||
                sessionRef.current !== session ||
                isAbortError(error) ||
                isDefinitelyRejectedPromptAdmission(error)
              ) {
                throw error;
              }
              await waitForAdmissionRetryDelay(retryDelayMs, ctrl.signal);
              if (sessionRef.current !== session) {
                throw new DOMException(
                  'Session changed before prompt retry',
                  'AbortError',
                );
              }
            }
          }
        } catch (error) {
          admissionError = true;
          publishStandaloneWorkingDirectoryError(sessionId, error);
          const definiteRejection = isDefinitelyRejectedPromptAdmission(error);
          if (definiteRejection) {
            await removeUploadedAttachments(session, uploaded.references);
          }
          if (
            sessionRef.current === session &&
            shouldRecordUserMessage &&
            !optimisticMessageAppended &&
            !beforeDispatchFailed &&
            !(options?.beforeDispatch && isAbortError(error))
          ) {
            store.appendLocalUserMessage(
              text,
              displayedImages,
              inputAnnotations ? { inputAnnotations } : undefined,
              promptFilesForTranscript(
                displayedFiles,
                definiteRejection ? [] : uploaded.fileReferences,
                definiteRejection,
              ),
            );
          }
          throw error;
        } finally {
          // 【補足】送信の成否にかかわらず、セッションが（再接続等で）新しい clientId を得ていれば接続状態に反映する。
          setConnection((current) => {
            const clientId = session.clientId;
            if (
              sessionRef.current !== session ||
              current.sessionId !== session.sessionId ||
              !clientId ||
              current.clientId === clientId
            ) {
              return current;
            }
            return { ...current, clientId };
          });
        }
        if (
          sessionRef.current === session &&
          shouldAppendOptimisticMessage &&
          !optimisticMessageAppended
        ) {
          store.appendLocalUserMessage(
            text,
            displayedImages,
            inputAnnotations ? { inputAnnotations } : undefined,
            promptFilesForTranscript(displayedFiles, uploaded.fileReferences),
          );
          if (onPromptAdmitted) {
            optimisticBlockId = store.getSnapshot().blocks.at(-1)?.id;
          }
        }
        const active = activePromptsRef.current.get(sessionId);
        if (active?.controller === ctrl) active.promptId = accepted.promptId;
        onPromptAdmitted?.(session, {
          promptId: accepted.promptId,
          label: text,
          ...(optimisticBlockId ? { blockId: optimisticBlockId } : {}),
        });
        if (
          !adapter &&
          activePromptsRef.current.get(sessionId)?.controller === ctrl
        ) {
          restartEventStream(sessionId);
        }
        registerAcceptedAttachmentSources(
          session,
          uploaded.references,
          uploaded.fileReferences,
          displayedFiles,
        );
        // The prompt is admitted to the session here — signal it before we wait
        // out the (possibly long) turn, so an admission-only caller can proceed.
        // ここでプロンプトはセッションに受理された。（長くなりうる）ターンの終了を待つ前に通知し、
        // 受理だけを知りたい呼び出し側が先に進めるようにする。
        options?.onAdmitted?.({ promptId: accepted.promptId });
        // 【補足】ターン完了の待ち方は 2 系統ある。
        //   - turnResult: イベントストリーム経由で activePromptsRef の resolve/reject が呼ばれるのを待つ。
        //   - accepted.completion: SDK が提供する完了 Promise（ある場合）。解決したらこちらからも resolve する。
        // どちらか先に来た方でターンが決着する。
        const turnResult = waitForAcceptedPromptCompletion(
          activePromptsRef.current,
          settledPromptsRef.current,
          sessionId,
          ctrl,
          accepted.promptId,
        );
        void accepted.completion
          ?.then(() => {
            const active = activePromptsRef.current.get(sessionId);
            if (active?.controller !== ctrl || !active.resolve) return;
            if (sessionRef.current === session) {
              flushTranscript();
              clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
              store.dispatch({ type: 'assistant.done', reason: 'end_turn' });
            }
            active.resolve({ stopReason: 'end_turn' });
            onPromptSettled?.({
              sessionId,
              promptId: accepted.promptId,
              outcome: 'completed',
              stopReason: 'end_turn',
            });
          })
          .catch((error: unknown) => {
            const active = activePromptsRef.current.get(sessionId);
            if (active?.controller === ctrl) active.reject?.(error);
          });
        try {
          return await turnResult;
        } catch (error) {
          if (accepted.completion && !isDaemonTurnError(error)) {
            const cancelled = isAbortError(error);
            onPromptSettled?.({
              sessionId,
              promptId: accepted.promptId,
              originatorClientId: session.clientId,
              outcome: cancelled ? 'cancelled' : 'failed',
              ...(cancelled
                ? { stopReason: 'cancelled' }
                : {
                    error: {
                      message:
                        error instanceof Error ? error.message : String(error),
                    },
                  }),
            });
          }
          throw error;
        }
      } catch (error) {
        // 【補足】エラーの種類に応じて後始末を分ける。キャンセル（AbortError）は通常 'cancelled' として正常終了扱い、
        // beforeDispatch 失敗と daemon のターンエラー（isDaemonTurnError）は通知を出さずそのまま再送出、
        // それ以外は 'error' でアシスタント出力を閉じて通知付きで投げる。MCP App 由来の受理失敗は呼び出し元に返す。
        if (isAbortError(error)) {
          if (sessionRef.current?.sessionId === sessionId) {
            store.dispatch({ type: 'assistant.done', reason: 'cancelled' });
          }
          if (options?.source === 'mcp-app' && admissionError) throw error;
          return { stopReason: 'cancelled' };
        }
        if (beforeDispatchFailed) {
          if (sessionRef.current?.sessionId === sessionId) {
            store.dispatch({ type: 'assistant.done', reason: 'cancelled' });
          }
          throw error;
        }
        if (isDaemonTurnError(error)) {
          throw error;
        }
        if (sessionRef.current?.sessionId === sessionId) {
          store.dispatch({ type: 'assistant.done', reason: 'error' });
        }
        if (options?.source === 'mcp-app' && admissionError) {
          throw error;
        }
        throw dispatchActionError(
          addNotice,
          'Prompt failed',
          error,
          'send_prompt',
        );
      } finally {
        setConnection((current) => {
          if (current.localPrompt !== localPrompt) return current;
          const next = { ...current };
          delete next.localPrompt;
          return next;
        });
        const active = activePromptsRef.current.get(sessionId);
        if (active?.controller === ctrl) {
          activePromptsRef.current.delete(sessionId);
        }
        if (
          sessionRef.current?.sessionId === sessionId &&
          !hasSessionActivePrompt()
        ) {
          setPromptStatus('idle');
        }
      }
    },

    // 【補足】中断されたターン（daemon 再起動などで途切れたもの）を再開する。
    // 接続済み・ロード完了済みで、context.recovery.canContinue が true の場合のみ実行できる。
    // 二重実行を防ぐため、開始時に canContinue を楽観的に false にし、受理されなかった・4xx で拒否された場合だけ
    // 終了時に refreshSessionRecovery で daemon の実際の復旧状態を読み直す。
    // isCurrentConversation は「待っている間にセッション切り替え等が起きていないか」を判定する。
    async continueSession(options = {}) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Continue failed',
        'continue_session',
      );
      const sessionId = session.sessionId;
      if (hasSessionActivePrompt() || activePromptsRef.current.has(sessionId)) {
        throw dispatchActionError(
          addNotice,
          'Continue failed',
          'A prompt is already in progress',
          'continue_session',
        );
      }
      const connection = getConnection();
      if (
        connection.status !== 'connected' ||
        connection.sessionId !== sessionId ||
        connection.loadingTranscript ||
        connection.catchingUp ||
        connection.context?.sessionId !== sessionId ||
        connection.context?.recovery?.canContinue !== true
      ) {
        throw dispatchActionError(
          addNotice,
          'Continue failed',
          'Session has no resumable interrupted turn',
          'continue_session',
        );
      }
      const ctrl = new AbortController();
      const sessionLoadId = pendingSessionLoadIdRef.current;
      const isCurrentConversation = () =>
        pendingSessionLoadIdRef.current === sessionLoadId &&
        getConnection().sessionId === sessionId &&
        getConnection().workspaceCwd === connection.workspaceCwd &&
        (sessionRef.current?.sessionId === sessionId ||
          activePromptsRef.current.get(sessionId)?.controller === ctrl);
      let admitted = false;
      let refreshRecovery = false;
      activePromptsRef.current.set(sessionId, {
        controller: ctrl,
        replayedTurnEvents: new Map(),
      });
      clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
      setPromptStatus('waiting');
      advanceSessionRecoveryGeneration(sessionRecoveryGeneration, session);
      setConnection((current) =>
        sessionRef.current === session
          ? {
              ...current,
              context: current.context?.recovery
                ? {
                    ...current.context,
                    recovery: {
                      ...current.context.recovery,
                      canContinue: false,
                    },
                  }
                : current.context,
            }
          : current,
      );
      try {
        const accepted = await session.continueSession(ctrl.signal, options);
        admitted = accepted.accepted;
        refreshRecovery = !admitted;
        if (!accepted.accepted || !isCurrentConversation()) return;
        const active = activePromptsRef.current.get(sessionId);
        if (active?.controller === ctrl) {
          active.promptId = accepted.promptId;
        }
        onContinuationAdmitted?.(
          sessionRef.current ?? session,
          accepted.promptId,
        );
        if (activePromptsRef.current.get(sessionId)?.controller === ctrl) {
          restartEventStream(sessionId);
        }
        await waitForAcceptedPromptCompletion(
          activePromptsRef.current,
          settledPromptsRef.current,
          sessionId,
          ctrl,
          accepted.promptId,
        );
      } catch (error) {
        refreshRecovery =
          !admitted &&
          error instanceof DaemonHttpError &&
          error.status >= 400 &&
          error.status < 500;
        if (!isCurrentConversation()) throw error;
        if (isAbortError(error)) {
          store.dispatch({ type: 'assistant.done', reason: 'cancelled' });
          return;
        }
        if (isDaemonTurnError(error)) throw error;
        // A lost admission response leaves recovery disabled until a server
        // event or a reload reconciles it. Never automatically POST again.
        // 受理応答が失われた場合、サーバーイベントか再読み込みで突き合わせるまで復旧は無効のままになる。
        // 自動的に再度 POST してはならない（ターンが二重に再開されるおそれがあるため【推測】）。
        publishStandaloneWorkingDirectoryError(sessionId, error);
        throw dispatchActionError(
          addNotice,
          'Continue failed',
          error,
          'continue_session',
        );
      } finally {
        const currentConversation = isCurrentConversation();
        if (activePromptsRef.current.get(sessionId)?.controller === ctrl) {
          activePromptsRef.current.delete(sessionId);
        }
        if (
          currentConversation &&
          !hasSessionActivePrompt() &&
          !store.getSnapshot().activeAssistantBlockId
        ) {
          setPromptStatus('idle');
        }
        const currentSession = sessionRef.current;
        if (
          currentConversation &&
          currentSession?.sessionId === sessionId &&
          refreshRecovery
        ) {
          await refreshSessionRecovery(currentSession);
        }
      }
    },

    // 【補足】sendPrompt と似ているが、こちらは「受理（admission）まで」を行い、ターン完了を待たずに
    // 受理結果（promptId）を返す版。ターンの完了は completion で非同期に処理し、onPromptSettled で通知する。ローカルの activePromptsRef 管理や再試行ループを持たない点が sendPrompt と異なる。
    // options.sessionId を渡すと、送信直前に現在のセッションが変わっていないかを検証する。
    async submitPrompt(text, options) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Prompt failed',
        'send_prompt',
      );
      if (options?.sessionId && session.sessionId !== options.sessionId) {
        throw new Error('Session changed before prompt submission');
      }
      const normalizedImages: Array<{ data: string; mimeType: string }> = (
        options?.images ?? []
      ).map((img) => ({
        data: img.data,
        mimeType: img.mimeType || img.mediaType || img.media_type || 'image/*',
      }));
      const normalizedFiles = normalizePromptFiles(options?.files);
      const classification = discardsSlashCommandAttachments(
        session,
        text,
        normalizedImages.length > 0 || normalizedFiles.length > 0,
        options?.signal,
      );
      const discardAttachments =
        typeof classification === 'boolean'
          ? classification
          : await classification;
      if (sessionRef.current !== session)
        throw new Error('Session changed before prompt submission');
      if (typeof classification !== 'boolean')
        options?.signal?.throwIfAborted();
      const adapter = adapterFor(session);
      if (adapter) {
        await session.waitForEventStream(options?.signal);
        if (sessionRef.current !== session) {
          throw new Error('Session changed before prompt submission');
        }
      }
      const displayedImages = discardAttachments ? [] : normalizedImages;
      const displayedFiles = discardAttachments ? [] : normalizedFiles;
      const inputAnnotations =
        options?.inputAnnotations && options.inputAnnotations.length > 0
          ? options.inputAnnotations
          : undefined;
      const shouldRecordUserMessage = options?.optimisticUserMessage !== false;
      const shouldAppendOptimisticMessage = !adapter && shouldRecordUserMessage;
      const optimisticMessageAppended =
        shouldAppendOptimisticMessage &&
        displayedImages.length === 0 &&
        displayedFiles.length === 0;
      let optimisticBlockId: string | undefined;
      if (optimisticMessageAppended) {
        store.appendLocalUserMessage(
          text,
          displayedImages,
          inputAnnotations ? { inputAnnotations } : undefined,
          [],
        );
        if (onPromptAdmitted) {
          optimisticBlockId = store.getSnapshot().blocks.at(-1)?.id;
        }
      }
      let uploaded: Awaited<
        ReturnType<typeof promptContentWithUploadedAttachments>
      >;
      try {
        uploaded = await promptContentWithUploadedAttachments(
          session,
          text,
          normalizedImages,
          normalizedFiles,
          discardAttachments,
          options?.signal,
        );
        // Only a cancelled upload has a payload that must not be submitted.
        // Without uploads the prompt still goes through admission so the
        // accepted id can be removed exactly by the aborted-signal path below.
        // 送信してはならないペイロードを持つのは、キャンセルされたアップロードだけ。アップロードが無い場合は
        // プロンプトはそのまま受理処理に進み、受理された ID を下の中断シグナル経路で正確に取り除けるようにする。
        if (options?.signal?.aborted && uploaded.references.length > 0) {
          await removeUploadedAttachments(session, uploaded.references);
          options.signal.throwIfAborted();
        }
      } catch (error) {
        if (
          sessionRef.current === session &&
          shouldRecordUserMessage &&
          !optimisticMessageAppended
        ) {
          store.appendLocalUserMessage(
            text,
            displayedImages,
            inputAnnotations ? { inputAnnotations } : undefined,
            promptFilesForTranscript(displayedFiles, [], true),
          );
        }
        throw error instanceof AttachmentUploadError ? error.reason : error;
      }
      const promptRequest: Record<string, unknown> = {
        prompt: uploaded.content,
        eventDetailMode: getEventDetailMode(),
      };
      if (options?.idempotencyKey) {
        promptRequest['idempotencyKey'] = options.idempotencyKey;
      }
      if (inputAnnotations || typeof options?.submittedPrompt === 'string') {
        promptRequest['_meta'] = {
          ...(typeof options?.submittedPrompt === 'string'
            ? { 'qwen.submittedPrompt': options.submittedPrompt }
            : {}),
          ...(inputAnnotations ? { inputAnnotations } : {}),
        };
      }
      if (options?.retry) {
        promptRequest['retry'] = true;
      }
      if (options?.suppressInputHistory) {
        promptRequest['suppressInputHistory'] = true;
      }
      options?.onAdmissionStarted?.();
      let accepted: PromptAdmission;
      try {
        const request = promptRequest as PromptRequest;
        accepted = await submitSessionPrompt(
          session,
          request,
          adapter ? options?.signal : undefined,
        );
      } catch (error) {
        publishStandaloneWorkingDirectoryError(session.sessionId, error);
        const definiteRejection = isDefinitelyRejectedPromptAdmission(error);
        if (definiteRejection) {
          await removeUploadedAttachments(session, uploaded.references);
        }
        if (
          sessionRef.current === session &&
          shouldRecordUserMessage &&
          !optimisticMessageAppended
        ) {
          store.appendLocalUserMessage(
            text,
            displayedImages,
            inputAnnotations ? { inputAnnotations } : undefined,
            promptFilesForTranscript(
              displayedFiles,
              definiteRejection ? [] : uploaded.fileReferences,
              definiteRejection,
            ),
          );
        }
        throw error;
      }
      // 【補足】SDK の完了 Promise を「完了/キャンセル/失敗」の決着オブジェクトに変換しておく。
      // `'completed' as const` はリテラル型として推論させ、後で outcome による判別ユニオンとして扱えるようにする。
      const completion = accepted.completion?.then(
        () => ({ outcome: 'completed' as const, stopReason: 'end_turn' }),
        (error: unknown) =>
          isAbortError(error)
            ? { outcome: 'cancelled' as const, stopReason: 'cancelled' }
            : {
                outcome: 'failed' as const,
                error: {
                  message:
                    error instanceof Error ? error.message : String(error),
                },
              },
      );
      if (shouldAppendOptimisticMessage && !optimisticMessageAppended) {
        store.appendLocalUserMessage(
          text,
          displayedImages,
          inputAnnotations ? { inputAnnotations } : undefined,
          promptFilesForTranscript(displayedFiles, uploaded.fileReferences),
        );
        if (onPromptAdmitted) {
          optimisticBlockId = store.getSnapshot().blocks.at(-1)?.id;
        }
      }
      onPromptAdmitted?.(session, {
        promptId: accepted.promptId,
        label: text,
        ...(optimisticBlockId ? { blockId: optimisticBlockId } : {}),
      });
      // 【補足】受理の直前・最中にキャンセルされていた場合は、daemon のキューから受理済みプロンプトを取り除く。
      // 取り除けたら添付も削除して removedAfterAbort: true を返す。取り除けなければ（既に実行開始等）通知を出す。
      if (options?.signal?.aborted) {
        try {
          const removal = await session.removePendingPrompt(accepted.promptId);
          if (removal.removed) {
            onPromptRemoved?.(session, accepted.promptId);
            await removeUploadedAttachments(session, uploaded.references);
            return { promptId: accepted.promptId, removedAfterAbort: true };
          }
        } catch (err) {
          console.warn(
            '[submitPrompt] removePendingPrompt failed after abort',
            err,
          );
          addNotice({
            severity: 'error',
            category: 'user_action',
            operation: 'send_prompt',
            code: 'daemon.send_prompt.pending_cleanup_failed',
            message:
              'Prompt was accepted after cancellation but could not be removed from the queue.',
            debugMessage: err instanceof Error ? err.message : String(err),
            recoverable: true,
          });
        }
      }
      registerAcceptedAttachmentSources(
        session,
        uploaded.references,
        uploaded.fileReferences,
        displayedFiles,
      );
      // 【補足】ターンが決着したら onPromptSettled に通知する。コールバックが false を返した（自分で処理した）、
      // セッションが切り替わった、または別のプロンプトが実行中なら UI 側の後始末はしない。
      void completion?.then((settlement) => {
        if (
          onPromptSettled?.({
            sessionId: session.sessionId,
            promptId: accepted.promptId,
            originatorClientId: session.clientId,
            ...settlement,
          }) === false ||
          sessionRef.current !== session ||
          hasSessionActivePrompt()
        )
          return;
        flushTranscript();
        clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
        store.dispatch({
          type: 'assistant.done',
          reason: settlement.stopReason ?? 'error',
        });
        setPromptStatus('idle');
        if (settlement.outcome === 'failed') {
          dispatchActionError(
            addNotice,
            'Prompt failed',
            settlement.error.message,
            'send_prompt',
          );
        }
      });
      if (options?.signal?.aborted) {
        throw (
          options.signal.reason ?? new DOMException('Aborted', 'AbortError')
        );
      }
      return { promptId: accepted.promptId };
    },

    async sendDetachedPrompt(session, text, options) {
      // Admission-only dispatch to a session created for a first prompt whose
      // submitter navigated away during creation. Nothing here may write the
      // transcript store, prompt status, or connection: they belong to the
      // session the user navigated to. The daemon keeps the session and runs
      // the turn after this client detaches.
      // 最初のプロンプトのために作られたセッションへの、受理のみのディスパッチ。送信者はセッション作成中に
      // 別の画面へ移動している。ここではトランスクリプトストア・プロンプト状態・接続のいずれにも書き込んではならない
      // （それらはユーザーが移動した先のセッションのものだから）。daemon はセッションを保持し、
      // このクライアントが detach した後にターンを実行する。
      // 【補足】最後に finally で必ず session.detach() し、この一時的な接続を閉じる。
      try {
        const normalizedImages: Array<{ data: string; mimeType: string }> = (
          options?.images ?? []
        ).map((img) => ({
          data: img.data,
          mimeType:
            img.mimeType || img.mediaType || img.media_type || 'image/*',
        }));
        const normalizedFiles = normalizePromptFiles(options?.files);
        const classification = discardsSlashCommandAttachments(
          session,
          text,
          normalizedImages.length > 0 || normalizedFiles.length > 0,
          undefined,
          // The detached client is owned by this dispatch; no session switch
          // can supersede it, and its command snapshot must never publish to
          // the current connection (the setConnection guard below stays
          // keyed on sessionRef).
          // 切り離されたクライアントはこのディスパッチが所有しているので、セッション切り替えで置き換えられることは無く、
          // そのコマンドスナップショットを現在の接続に公開してはならない（下の setConnection のガードは
          // 引き続き sessionRef をキーにしている）。
          () => true,
        );
        const discardAttachments =
          typeof classification === 'boolean'
            ? classification
            : await classification;
        const uploaded = await promptContentWithUploadedAttachments(
          session,
          text,
          normalizedImages,
          normalizedFiles,
          discardAttachments,
        );
        const inputAnnotations =
          options?.inputAnnotations && options.inputAnnotations.length > 0
            ? options.inputAnnotations
            : undefined;
        const promptRequest: Record<string, unknown> = {
          prompt: uploaded.content,
          eventDetailMode: getEventDetailMode(),
        };
        if (options?.idempotencyKey) {
          promptRequest['idempotencyKey'] = options.idempotencyKey;
        }
        if (inputAnnotations || typeof options?.submittedPrompt === 'string') {
          promptRequest['_meta'] = {
            ...(typeof options?.submittedPrompt === 'string'
              ? { 'qwen.submittedPrompt': options.submittedPrompt }
              : {}),
            ...(inputAnnotations ? { inputAnnotations } : {}),
          };
        }
        if (options?.retry) {
          promptRequest['retry'] = true;
        }
        if (options?.suppressInputHistory) {
          promptRequest['suppressInputHistory'] = true;
        }
        options?.onAdmissionStarted?.();
        let accepted: PromptAdmission;
        try {
          accepted = await submitSessionPrompt(
            session,
            promptRequest as PromptRequest,
            undefined,
            options?.beforeDetachedDispatch,
          );
        } catch (error) {
          if (isDefinitelyRejectedPromptAdmission(error)) {
            await removeUploadedAttachments(session, uploaded.references);
          }
          throw error;
        }
        options?.onAdmitted?.({ promptId: accepted.promptId });
        void accepted.completion?.catch((error: unknown) => {
          if (!isAbortError(error)) {
            console.warn(
              '[DaemonSessionActions] detached prompt failed:',
              error,
            );
          }
        });
        return { promptId: accepted.promptId };
      } finally {
        await session.detach().catch((error: unknown) => {
          console.warn(
            '[DaemonSessionActions] detach after detached prompt failed:',
            error,
          );
        });
      }
    },

    // 【補足】現在のセッションで実行中のプロンプトをキャンセルする。
    // 1. ローカルの AbortController を abort して待機を解除する。
    // 2. daemon への cancel 完了までの間、「キャンセル中の目印」として別の AbortController（cancelGuard）を
    //    activePromptsRef に置く。sendPrompt は activePromptsRef にエントリがあると「実行中」として拒否するため、
    //    キャンセル完了前に新しいプロンプトが送られるのを防げる。
    // 3. daemon の session.cancel() を呼び、復旧情報があれば読み直す。最後に目印を外し状態を idle に戻す。
    async cancel() {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Cancel failed',
        'cancel_prompt',
      );
      const active = activePromptsRef.current.get(session.sessionId);
      active?.controller.abort();
      clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
      const cancelGuard = active ? new AbortController() : undefined;
      if (cancelGuard) {
        activePromptsRef.current.set(session.sessionId, {
          controller: cancelGuard,
        });
      }
      try {
        await withActionTimeout(session.cancel(), 'Cancel timed out');
        if (
          cancelGuard &&
          sessionRef.current === session &&
          activePromptsRef.current.get(session.sessionId)?.controller ===
            cancelGuard &&
          getConnection().context?.recovery
        ) {
          void refreshSessionRecovery(session);
        }
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Cancel failed',
          error,
          'cancel_prompt',
        );
      } finally {
        if (
          cancelGuard &&
          activePromptsRef.current.get(session.sessionId)?.controller ===
            cancelGuard
        ) {
          activePromptsRef.current.delete(session.sessionId);
        }
        if (
          sessionRef.current?.sessionId === session.sessionId &&
          !hasSessionActivePrompt()
        ) {
          setPromptStatus('idle');
        }
      }
    },

    // 【補足】ワークスペースのモデル一覧を再取得する（/model 系 UI や設定変更後に使用）。
    // options.reloadProviders === false なら読み取り専用（daemon にプロバイダーの再読み込みをさせない）。
    // isCurrent() で「接続・セッション・ワークスペース・クライアントが開始時から変わっていない」ことを各 await 後に確認し、
    // 変わっていたら結果を捨てて終了する。サブスクリプション（qwen-subscription）で選択中のモデルが一覧から
    // 消えた場合は、/model で選び直すよう促すエラーを投げる。
    async refreshModels(beforeRefresh, options) {
      const session = sessionRef.current;
      const before = getConnection();
      const readOnly = options?.reloadProviders === false;
      const priorModelMutation = modelMutationGeneration;
      const context = before.sessionContext;
      const client = session?.client ?? getClient?.();
      const workspaceCwd =
        session?.workspaceCwd ??
        (context?.kind === 'workspace' ? context.cwd : before.workspaceCwd);
      if (
        !client ||
        !workspaceCwd ||
        before.status !== 'connected' ||
        (context && context.kind !== 'workspace')
      ) {
        throw new Error('Model refresh requires a connected workspace.');
      }
      const isCurrent = (current = getConnection()) =>
        sessionRef.current === session &&
        current.sessionId === before.sessionId &&
        sessionContextKey(current.sessionContext) ===
          sessionContextKey(context) &&
        current.workspaceCwd === before.workspaceCwd &&
        current.status === 'connected' &&
        (session ? session.client === client : getClient?.() === client) &&
        (!readOnly ||
          (priorModelMutation === modelMutationGeneration &&
            current.currentModel === before.currentModel));
      const checkSubscriptionSelection = (models: typeof before.models) => {
        const selected = before.models?.find(
          (model) => model.id === before.currentModel,
        );
        if (
          selected?.authType === 'qwen-subscription' &&
          !models?.some((model) => model.id === before.currentModel)
        ) {
          throw new Error(
            `The selected model, ${selected.baseModelId ?? selected.label}, is no longer available. Run /model to choose another model.`,
          );
        }
      };
      await beforeRefresh?.({ workspaceCwd, sessionId: session?.sessionId });
      if (!isCurrent()) return;
      if (readOnly && session) {
        // Invalidate older reconnect snapshots without starting a config write.
        // 設定の書き込みを開始せずに、古い再接続スナップショットを無効化する。
        observeSessionConfig(sessionConfigGeneration, session);
      }
      const workspace = client.workspaceByCwd(workspaceCwd);
      if (!readOnly) {
        const reload = workspace.reloadModelProviders({
          clientId: session?.clientId,
        });
        const result = await (session
          ? trackSessionConfigMutation(
              session,
              reload,
              'Reload models timed out',
            )
          : reload);
        if (!isCurrent()) return;
        if (
          result.status !== 'applied' &&
          !(result.status === 'deferred' && !session)
        ) {
          throw new Error('Unable to reload model providers.');
        }
      }
      if (session) {
        const status = await session.context();
        if (!isCurrent()) return;
        const providers = await workspace.workspaceProviders();
        if (!isCurrent()) return;
        if (!providers.initialized) {
          throw new Error(
            providers.errors?.[0]?.error ??
              'Unable to read the refreshed model list.',
          );
        }
        const refreshed = mapSessionContextModels(status);
        if (
          status.sessionId !== session.sessionId ||
          (!refreshed && providers.current?.authType)
        ) {
          throw new Error('Unable to read the refreshed session model list.');
        }
        const models = refreshed ?? { models: [] };
        const currentModel =
          readOnly ||
          models.models.some((model) => model.id === refreshed?.currentModel)
            ? refreshed?.currentModel
            : undefined;
        setConnection((current) =>
          isCurrent(current)
            ? {
                ...current,
                providers,
                models: models.models,
                ...(readOnly && current.context
                  ? {
                      context: {
                        ...current.context,
                        state: {
                          ...current.context.state,
                          _meta: {
                            ...current.context.state._meta,
                            authType: status.state._meta?.['authType'],
                          },
                          models: status.state.models,
                        },
                      },
                    }
                  : {}),
                contextWindow:
                  models.models.find(
                    (model) => model.id === current.currentModel,
                  )?.contextWindow ?? current.contextWindow,
                ...((readOnly ||
                  (models.models.length === 0 &&
                    !providers.current?.authType)) &&
                priorModelMutation === modelMutationGeneration
                  ? {
                      currentModel,
                      contextWindow:
                        models.models.find((model) => model.id === currentModel)
                          ?.contextWindow ??
                        (current.currentModel === currentModel
                          ? current.contextWindow
                          : undefined),
                      reasoning:
                        current.currentModel === currentModel
                          ? current.reasoning
                          : undefined,
                    }
                  : {}),
              }
            : current,
        );
        if (!readOnly) checkSubscriptionSelection(models.models);
      } else {
        const providers = await workspace.workspaceProviders();
        if (!isCurrent()) return;
        const { models, currentModel, contextWindow } =
          mapProviderStatus(providers);
        if (
          !providers.initialized ||
          (models.length === 0 &&
            providers.current?.authType &&
            !(readOnly && providers.current.authType === 'qwen-subscription'))
        ) {
          throw new Error(
            providers.errors?.[0]?.error ??
              'Unable to read the refreshed model list.',
          );
        }
        setConnection((current) =>
          isCurrent(current)
            ? {
                ...current,
                providers,
                models,
                ...(readOnly
                  ? {
                      currentModel: providers.current?.authType
                        ? currentModel
                        : undefined,
                      contextWindow: providers.current?.authType
                        ? (contextWindow ??
                          (current.currentModel === currentModel
                            ? current.contextWindow
                            : undefined))
                        : undefined,
                    }
                  : {}),
              }
            : current,
        );
        if (!readOnly) checkSubscriptionSelection(models);
      }
    },

    // 【補足】現在のセッションのモデルを切り替える。
    // 1. daemon に setModel を送り（設定変更として追跡、ただし自動の reconcile はしない）、
    // 2. 成功したら modelMutationGeneration を進めて currentModel を楽観的に更新（推論設定はリセット）、
    // 3. session.context() を読み直して設定オプション・推論設定・コンテキスト情報を反映する。
    // 各段階で世代番号と所有者を確認し、後から別のモデル変更が始まっていれば古い結果は捨てる。
    // 失敗時は daemon の実際の設定を読み直す処理をキューに積んでから、通知付きエラーを投げる。
    async setModel(modelId) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Set model failed',
        'switch_model',
      );
      const isOwner = captureConfigOwner(session);
      try {
        const result = await trackSessionConfigMutation(
          session,
          session.setModel(modelId),
          'Set model timed out',
          undefined,
          false,
        );
        if (!isOwner()) return result;
        const modelGeneration = isOwner()
          ? ++modelMutationGeneration
          : undefined;
        if (modelGeneration !== undefined) {
          setConnection((current) => {
            if (
              !isOwner(current) ||
              modelGeneration !== modelMutationGeneration
            ) {
              return current;
            }
            return { ...current, currentModel: modelId, reasoning: undefined };
          });
        }
        const configCurrent = beginSessionConfigRead(
          sessionConfigGeneration,
          session,
        );
        const context = await withActionTimeout(
          session.context(),
          'Refresh model context timed out',
        )
          .then((value) =>
            value.sessionId === session.sessionId ? value : undefined,
          )
          .catch(() => undefined);
        if (
          modelGeneration !== undefined &&
          sessionRef.current === session &&
          modelGeneration === modelMutationGeneration
        ) {
          setConnection((current) => {
            if (
              sessionRef.current !== session ||
              modelGeneration !== modelMutationGeneration ||
              current.currentModel !== modelId ||
              !isOwner(current) ||
              !configCurrent()
            ) {
              return current;
            }
            return {
              ...current,
              ...(context
                ? applyConfigOptions(current, context.state.configOptions ?? [])
                : { workflowModeStatus: 'unknown' as const }),
              context: context
                ? {
                    ...context,
                    recovery: current.context
                      ? current.context.recovery
                      : context.recovery,
                  }
                : current.context,
              reasoning: context
                ? mapSessionContextReasoning(context)
                : undefined,
            };
          });
        }
        return result;
      } catch (error) {
        if (isOwner() && getConnection().workflowModeStatus !== undefined) {
          queueSessionConfigRefresh(sessionConfigGeneration, session, () => {
            void reconcileSessionConfig(session, isOwner);
          });
        }
        throw dispatchActionError(
          addNotice,
          'Set model failed',
          error,
          'switch_model',
        );
      }
    },

    // 【補足】ワークフローモード（workflow_mode 設定オプション）の ON/OFF を切り替える。
    // 利用可能な状態（ready かつ available）で、同じセッションへの書き込みが進行中でないときだけ実行できる。
    // daemon が persisted: true で永続化を確認しない限り失敗扱い。終了時は 'syncing' にして実際の値を読み直す。
    async setWorkflowMode(requested) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Set Workflow mode failed',
        'set_workflow_mode',
      );
      const before = getConnection();
      if (
        before.status !== 'connected' ||
        before.workflowModeStatus !== 'ready' ||
        !before.workflowMode ||
        workflowWrites.has(
          getSessionConfigSync(sessionConfigGeneration, session),
        ) ||
        (requested && !before.workflowMode.available)
      ) {
        throw new Error('Workflow mode is not available for this session');
      }
      const isOwner = captureConfigOwner(session);
      const workflowState = getSessionConfigSync(
        sessionConfigGeneration,
        session,
      );
      workflowWrites.add(workflowState);
      const mutation = beginSessionConfigMutation(
        sessionConfigGeneration,
        session,
      );
      setConnection((current) =>
        isOwner(current) ? { ...current, workflowModePending: true } : current,
      );
      try {
        const result = await trackSessionConfigMutation(
          session,
          session.setConfigOption('workflow_mode', requested ? 'on' : 'off'),
          'Workflow mode update was not confirmed',
          mutation,
          false,
        );
        if (result?.persisted !== true)
          throw new Error('Workflow mode update was not confirmed');
      } catch (error) {
        throw dispatchActionError(
          isOwner() ? addNotice : ignoreStaleNotice,
          'Workflow mode update was not confirmed',
          error,
          'set_workflow_mode',
        );
      } finally {
        mutation.finish();
        workflowWrites.delete(workflowState);
        if (isOwner()) {
          setConnection((current) =>
            isOwner(current)
              ? {
                  ...current,
                  workflowModePending: false,
                  workflowModeStatus: 'syncing',
                }
              : current,
          );
          queueSessionConfigRefresh(sessionConfigGeneration, session, () => {
            void reconcileSessionConfig(session, isOwner);
          });
        }
      }
    },

    // 【補足】推論強度（reasoning_effort: 'none' / 'default' / 具体的な強度）を設定する。
    // - opts.persist が true なら永続化も要求し、その完了を pendingPersistedReasoningAction で他のアクションが待てるようにする。
    // - daemon の応答（configOptions）から実際に反映された値を確認し、一致しなければエラー。
    // - actionToken / modelMutationGeneration / sourceModel で、より新しい推論変更やモデル変更が無い場合だけ UI に適用する。
    async setReasoningEffort(value, opts) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Set reasoning effort failed',
        'set_reasoning_effort',
      );
      let completePersistedAction: (() => void) | undefined;
      const persistedAction = opts?.persist
        ? new Promise<void>((resolve) => {
            completePersistedAction = resolve;
          })
        : undefined;
      if (persistedAction) pendingPersistedReasoningAction = persistedAction;

      const actionToken = ++reasoningActionToken;
      const sourceModel = getConnection().currentModel;
      const sourceModelGeneration = modelMutationGeneration;
      const isOwner = captureConfigOwner(session);
      const mutation = beginSessionConfigMutation(
        sessionConfigGeneration,
        session,
      );
      try {
        const result = await trackSessionConfigMutation(
          session,
          session.setConfigOption('reasoning_effort', value, opts),
          'Set reasoning effort timed out',
          mutation,
          false,
        );
        const nextReasoning = mapReasoningControls(result.configOptions);
        const confirmed =
          value === 'none'
            ? nextReasoning?.enabled === false
            : value === 'default'
              ? nextReasoning !== undefined
              : nextReasoning?.enabled === true &&
                nextReasoning.effort === value;
        if (!confirmed || (opts?.persist && result.persisted !== true)) {
          throw new Error(
            `Daemon did not confirm reasoning effort ${JSON.stringify(value)}`,
          );
        }
        const current = getConnection();
        if (
          isOwner() &&
          mutation.isCurrent() &&
          sourceModelGeneration === modelMutationGeneration &&
          current.currentModel === sourceModel &&
          actionToken > appliedReasoningActionToken
        ) {
          appliedReasoningActionToken = actionToken;
          // Check freshness before enqueueing: our own readback can start
          // before React applies this update. Later observations enqueue after it.
          // キューに積む前に新しさを確認する。自分自身の読み戻しは、React がこの更新を適用する前に
          // 始まりうるため。それより後の観測はこの更新の後にキューへ積まれる。
          setConnection((current) => {
            if (
              !isOwner(current) ||
              sourceModelGeneration !== modelMutationGeneration ||
              current.currentModel !== sourceModel
            ) {
              return current;
            }
            const configOptions = result.configOptions;
            return {
              ...current,
              reasoning: nextReasoning,
              providers:
                opts?.persist && result.persisted
                  ? withPersistedReasoningPreview(
                      current.providers,
                      sourceModel,
                      configOptions,
                    )
                  : current.providers,
              context: current.context
                ? {
                    ...current.context,
                    state: {
                      ...current.context.state,
                      configOptions: [
                        ...(current.context.state.configOptions ?? []).filter(
                          (item) =>
                            !item ||
                            typeof item !== 'object' ||
                            (item as { id?: unknown }).id !==
                              'reasoning_effort',
                        ),
                        ...configOptions.filter(
                          (item) =>
                            item &&
                            typeof item === 'object' &&
                            (item as { id?: unknown }).id ===
                              'reasoning_effort',
                        ),
                      ],
                    },
                  }
                : current.context,
            };
          });
        }
      } catch (error) {
        throw dispatchActionError(
          noticeForSession(session),
          'Set reasoning effort failed',
          error,
          'set_reasoning_effort',
        );
      } finally {
        mutation.finish();
        if (isOwner() && getConnection().workflowModeStatus !== undefined) {
          queueSessionConfigRefresh(sessionConfigGeneration, session, () => {
            void reconcileSessionConfig(session, isOwner);
          });
        }
        completePersistedAction?.();
        if (pendingPersistedReasoningAction === persistedAction) {
          pendingPersistedReasoningAction = undefined;
        }
      }
    },

    // 【補足】承認モード（approval mode: ツール実行時にユーザー確認を求めるかどうかの方針。plan モード等を含む）を設定する。
    // daemon の応答で確定したモードを currentMode に反映し、plan モードなら計画実行モードも保持する。
    async setApprovalMode(mode, opts) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Set approval mode failed',
        'set_approval_mode',
      );
      const isOwner = captureConfigOwner(session);
      try {
        const result = await trackSessionConfigMutation(
          session,
          session.client.setSessionApprovalMode(session.sessionId, mode, {
            persist: opts?.persist,
            clientId: session.clientId,
            ...(opts?.planMode !== undefined
              ? { planMode: opts.planMode }
              : {}),
          }),
          'Set approval mode timed out',
        );
        if (isOwner()) {
          setConnection((current) =>
            isOwner(current)
              ? {
                  ...current,
                  currentMode: result.mode || mode,
                  planExecutionMode:
                    result.mode === 'plan'
                      ? result.planExecutionMode
                      : undefined,
                }
              : current,
          );
        }
        return result;
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Set approval mode failed',
          error,
          'set_approval_mode',
        );
      }
    },

    // 【補足】ツール実行の権限要求（permission request）に対するユーザーの応答（許可/拒否など）を daemon に送る。
    // requestId は daemon がイベントで通知した権限要求の ID。
    async respondToPermission(requestId, response) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Permission response failed',
        'submit_permission',
      );
      try {
        return await withActionTimeout(
          session.respondToSessionPermission(requestId, response),
          'Permission response timed out',
        );
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Permission response failed',
          error,
          'submit_permission',
        );
      }
    },

    async submitPermission(requestId, optionId, answers) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Permission response failed',
        'submit_permission',
      );
      const response =
        optionId !== undefined && optionId.length > 0
          ? {
              outcome: { outcome: 'selected' as const, optionId },
              ...(answers ? { answers } : {}),
            }
          : {
              outcome: { outcome: 'cancelled' as const },
              ...(answers ? { answers } : {}),
            };
      try {
        return await withActionTimeout(
          session.respondToSessionPermission(requestId, response),
          'Permission response timed out',
        );
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Permission response failed',
          error,
          'submit_permission',
        );
      }
    },

    // 【補足】daemon へ生存確認（heartbeat）を送る。daemon が heartbeat をサポートしない場合は何もしない。
    // 定期的に送ることで、daemon 側がこのクライアントを「接続中」とみなし続けられる【推測】。
    async heartbeat() {
      const session = sessionRef.current;
      if (!session || !heartbeatSupportedRef.current) return undefined;
      return withActionTimeout(session.heartbeat(), 'Heartbeat timed out');
    },

    // 【補足】セッション一覧を取得する。standalone 文脈なら standalone セッション一覧、
    // それ以外は現在のワークスペース（workspaceCwd）のセッション一覧を返す。
    async listSessions(options) {
      const session = sessionRef.current;
      if (!session) return [];
      try {
        if (getConnection().sessionContext?.kind === 'standalone') {
          return await withActionTimeout(
            session.client.listStandaloneSessions(options),
            'List sessions timed out',
          );
        }
        if (!session.workspaceCwd) return [];
        return await withActionTimeout(
          session.client.listWorkspaceSessions(session.workspaceCwd, options),
          'List sessions timed out',
        );
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'List sessions failed',
          error,
          'list_sessions',
        );
      }
    },

    // 【補足】指定セッションを 'load' モード（トランスクリプトを読み込んで表示する）で開く。
    async loadSession(sessionId, options) {
      return startSessionSwitch(sessionId, 'load', options);
    },

    // 【補足】git worktree 上のセッションを、現在の画面に結び付けずに（detached）復元する。
    // 過負荷エラー（system_overloaded）の場合のみ通知を出し、エラーはそのまま呼び出し側に返す。
    async restoreWorktreeSession(sessionId, options) {
      try {
        return await restoreDetachedWorktreeSession(
          sessionId,
          options.workspaceCwd,
        );
      } catch (error) {
        if (isSystemOverloadedError(error)) {
          dispatchActionError(
            addNotice,
            'Restore worktree session failed',
            error,
            'load_session',
            { code: 'system_overloaded' },
          );
        }
        throw error;
      }
    },

    // 【補足】現在のセッションを同じコンテキストで再読み込みする（replaySource でイベント再生元を指定可能）。
    async reloadSession(signal, options) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Reload session failed',
        'load_session',
      );
      return startSessionSwitch(
        session.sessionId,
        'load',
        {
          sessionContext:
            getConnection().sessionContext ??
            daemonClientSessionContext(session),
        },
        signal,
        options?.replaySource,
      );
    },

    // 【補足】指定セッションを 'resume' モード（中断した会話を再開する）で開く。load との違いは Provider 側の復元処理による。
    async resumeSession(sessionId, options) {
      return startSessionSwitch(sessionId, 'resume', options);
    },

    async createSession(options?: {
      workspaceCwd?: string;
      getCurrentWorkspaceCwd?: () => string | undefined;
      sessionContext?: DaemonProductSessionContext;
      modelServiceId?: string;
      startupConfig?: CreateSessionRequest['startupConfig'];
      approvalMode?: DaemonApprovalMode;
      sourceType?: string;
      worktree?: { slug?: string };
      branch?: { name: string };
      keepOnNavigation?: boolean;
      navigationOutcome?: { bound: boolean };
      sourceVersion?: number;
      getCurrentSourceVersion?: () => number;
    }) {
      // 【補足】新しいセッションを daemon 上に作成する。
      // 分岐:
      //   A. 現在アクティブなセッションがある場合: 画面のセッションは切り替えず、新セッションのクライアントを返すだけ
      //      （standalone なら createDetachedStandaloneSession、ワークスペースなら createOrAttachSession）。
      //   B. アクティブなセッションが無い場合: 作成したセッションを sessionRef に設定し、接続状態を 'connected' にする。
      //      ただし作成中にユーザーが別セッション/ワークスペースへ移動した場合は、keepOnNavigation なら
      //      未バインドで返し、そうでなければ detach して AbortError にする。
      // Live コンテキストでは作成不可。standalone では sourceType/worktree/branch を、
      // ワークスペースでは modelServiceId を受け付けない。
      // trackCreate: タイムアウト等で呼び出し側が諦めた後に作成が遅れて完了した場合、その結果を detach して
      // daemon 側にセッションが孤立して残らないようにする仕組み（retireLateResult フラグ）。
      let targetSessionContext: DaemonProductSessionContext | undefined;
      let rawCreateStarted = false;
      let rawCreateSettled = false;
      let retireLateResult = false;
      let publishStandaloneRecovery = false;
      const trackCreate = <T>(
        request: Promise<T>,
        retire: (created: T) => Promise<unknown>,
      ) => {
        rawCreateStarted = true;
        void request.then(
          (created) => {
            rawCreateSettled = true;
            if (retireLateResult) {
              void retire(created).catch((error: unknown) => {
                console.warn(
                  '[DaemonSessionActions] detach after timed-out create failed:',
                  error,
                );
              });
            }
          },
          () => {
            rawCreateSettled = true;
          },
        );
        return request;
      };
      try {
        manualSessionClearRef.current = false;
        const currentConnection = getConnection();
        const connectionSessionIdAtStart = currentConnection.sessionId;
        const getWorkspaceSelectionKey = () => {
          const cwd = options?.getCurrentWorkspaceCwd?.();
          return sessionContextKey(
            cwd === undefined ? undefined : { kind: 'workspace', cwd },
          );
        };
        const workspaceSelectionAtStart = getWorkspaceSelectionKey();
        targetSessionContext = resolveActionSessionContext(
          options?.sessionContext,
          options?.workspaceCwd,
          currentConnection.error
            ? getDefaultSessionContext()
            : (currentConnection.sessionContext ?? getDefaultSessionContext()),
        );
        if (targetSessionContext?.kind === 'live') {
          throw new Error('Live session context does not support create');
        }
        if (
          targetSessionContext?.kind === 'standalone' &&
          (options?.sourceType !== undefined ||
            options?.worktree !== undefined ||
            options?.branch !== undefined)
        ) {
          throw new Error(
            'Standalone session creation does not support sourceType, worktree, or branch options',
          );
        }
        if (
          targetSessionContext?.kind !== 'standalone' &&
          options?.modelServiceId !== undefined
        ) {
          throw new Error(
            'Per-call modelServiceId is only supported for standalone session creation',
          );
        }
        // Fold the initial approval mode into the create request so the daemon
        // applies it atomically at spawn (`POST /session` →
        // `spawnOrAttach({ approvalMode })`), avoiding a follow-up
        // `setApprovalMode` round-trip. Approval mode is fail-closed at spawn:
        // an application failure aborts creation (this call rejects) rather than
        // leaving the session in a different mode than the caller requested.
        // 初期の承認モードを作成リクエストに含め、daemon が spawn 時に原子的に適用するようにする
        // （`POST /session` → `spawnOrAttach({ approvalMode })`）。これで後続の `setApprovalMode` 往復を避けられる。
        // 承認モードは spawn 時に fail-closed（安全側）で扱われる。適用に失敗すると、呼び出し側が要求したのとは
        // 異なるモードのままセッションを残すのではなく、作成自体が中止される（この呼び出しは reject される）。
        const requestOverrides = {
          ...(options?.approvalMode !== undefined
            ? { approvalMode: options.approvalMode }
            : {}),
          ...(options?.sourceType !== undefined
            ? { sourceType: options.sourceType }
            : {}),
          ...(options?.worktree !== undefined
            ? { worktree: options.worktree }
            : {}),
          ...(options?.branch !== undefined ? { branch: options.branch } : {}),
          ...(options?.startupConfig
            ? { startupConfig: options.startupConfig }
            : {}),
        };
        const session = sessionRef.current;
        const activeSession =
          session && getConnection().sessionId === session.sessionId
            ? session
            : undefined;
        if (activeSession) {
          if (targetSessionContext?.kind === 'standalone') {
            const nextClient = await trackCreate(
              createDetachedStandaloneSession({
                ...(options?.modelServiceId !== undefined
                  ? { modelServiceId: options.modelServiceId }
                  : {}),
                ...(options?.approvalMode !== undefined
                  ? { approvalMode: options.approvalMode }
                  : {}),
                ...(options?.startupConfig
                  ? { startupConfig: options.startupConfig }
                  : {}),
              }),
              (created) => created.detach(),
            );
            persistStableClientId(nextClient.clientId, nextClient.sessionId);
            return nextClient.session;
          }
          const nextSession = await withActionTimeout(
            trackCreate(
              activeSession.client.createOrAttachSession({
                ...getCreateSessionRequest(),
                ...(targetSessionContext?.kind === 'workspace'
                  ? { workspaceCwd: targetSessionContext.cwd }
                  : {}),
                ...requestOverrides,
              }),
              (created) =>
                activeSession.client.detachSession(
                  created.sessionId,
                  created.clientId,
                ),
            ),
            'Create session timed out',
            resolveCreateWatchdogTimeoutMs(getConnection().capabilities),
          );
          persistStableClientId(nextSession.clientId, nextSession.sessionId);
          return nextSession;
        }

        publishStandaloneRecovery = targetSessionContext?.kind === 'standalone';
        const trackedCreate = trackCreate(
          targetSessionContext?.kind === 'standalone'
            ? createDetachedStandaloneSession({
                ...(options?.modelServiceId !== undefined
                  ? { modelServiceId: options.modelServiceId }
                  : {}),
                ...(options?.approvalMode !== undefined
                  ? { approvalMode: options.approvalMode }
                  : {}),
                ...(options?.startupConfig
                  ? { startupConfig: options.startupConfig }
                  : {}),
              })
            : createDetachedSession(
                targetSessionContext?.kind === 'workspace'
                  ? targetSessionContext.cwd
                  : undefined,
                requestOverrides,
              ),
          (created) => created.detach(),
        );
        const nextSession =
          targetSessionContext?.kind === 'standalone'
            ? await trackedCreate
            : await withActionTimeout(
                trackedCreate,
                'Create session timed out',
                resolveCreateWatchdogTimeoutMs(getConnection().capabilities),
              );
        const userMovedAway =
          (getConnection().sessionId !== connectionSessionIdAtStart ||
            getWorkspaceSelectionKey() !== workspaceSelectionAtStart ||
            (options?.sourceVersion !== undefined &&
              options.getCurrentSourceVersion?.() !== options.sourceVersion)) &&
          getConnection().sessionId !== nextSession.sessionId;
        if (manualSessionClearRef.current || userMovedAway) {
          if (options?.keepOnNavigation) {
            // A submitted prompt owns this session even though the user
            // navigated away: hand the client back unbound so the caller can
            // dispatch without hijacking the navigation. Binding here would
            // replace the session the user just opened.
            // ユーザーが別の画面へ移動しても、送信済みのプロンプトがこのセッションを所有している。
            // そこでクライアントを未バインドのまま返し、呼び出し側が移動を乗っ取らずにディスパッチできるようにする。
            // ここでバインドすると、ユーザーが今開いたセッションを置き換えてしまう。
            if (options.navigationOutcome) {
              options.navigationOutcome.bound = false;
            }
            return nextSession;
          }
          try {
            await withActionTimeout(
              nextSession.detach(),
              'Detach cleared session timed out',
            );
          } catch (error) {
            console.warn(
              '[DaemonSessionActions] detach after interrupted create failed:',
              error,
            );
          }
          throw new DOMException('Session creation interrupted', 'AbortError');
        }
        const createdSessionContext =
          targetSessionContext?.kind === 'standalone'
            ? targetSessionContext
            : daemonClientSessionContext(nextSession);
        if (!createdSessionContext) {
          throw new Error('The created session did not identify its workspace');
        }
        persistStableClientId(nextSession.clientId, nextSession.sessionId);
        sessionRef.current = nextSession;
        skipNextCleanupDetachSessionRef.current = nextSession;
        setConnection((current) => {
          const base =
            createdSessionContext.kind === 'workspace'
              ? current
              : getConnectionAfterSessionClear(
                  current,
                  current.sessionId,
                  false,
                );
          return {
            ...base,
            status: 'connected',
            sessionId: nextSession.sessionId,
            sessionContext: createdSessionContext,
            backgroundTurn: undefined,
            finishedBackgroundTurnId: undefined,
            backgroundTurnObservedAt: undefined,
            goalState: undefined,
            ...(nextSession.clientId ? { clientId: nextSession.clientId } : {}),
            workspaceCwd:
              createdSessionContext.kind === 'workspace'
                ? createdSessionContext.cwd
                : undefined,
            standaloneSession:
              createdSessionContext.kind === 'standalone'
                ? getStandaloneConnectionState(nextSession.session)
                : undefined,
            error: undefined,
            errorStatus: undefined,
            missingSession: false,
          };
        });
        return nextSession;
      } catch (error) {
        // 【補足】作成リクエストが未決着のまま失敗（主にタイムアウト）した場合、後で完了したセッションを捨てる印を立てる。
        // standalone 作成の結果が不明（DaemonStandaloneCreationOutcomeUnknownError）な場合は、
        // 復旧情報付きのエラー状態を接続に設定し、UI から復旧操作ができるようにする。
        if (rawCreateStarted && !rawCreateSettled) retireLateResult = true;
        if (
          publishStandaloneRecovery &&
          error instanceof DaemonStandaloneCreationOutcomeUnknownError
        ) {
          setConnection((current) => {
            const base = getConnectionAfterSessionClear(
              current,
              current.sessionId,
              false,
            );
            return {
              ...base,
              status: 'error',
              sessionId: error.sessionId,
              sessionContext: { kind: 'standalone' },
              workspaceCwd: undefined,
              standaloneSession: {
                creationRecovery: error.recovery,
                errorCode: getDaemonErrorCode(error.originalError),
              },
              error: error.message,
              errorStatus: extractHttpStatus(error.originalError),
              missingSession: false,
            };
          });
        }
        throw dispatchActionError(
          addNotice,
          `Create session failed${
            targetSessionContext?.kind === 'workspace'
              ? ` (workspace: ${targetSessionContext.cwd})`
              : ''
          }`,
          error,
          'create_session',
          isSessionLimitExceededError(error)
            ? { code: 'session_limit_exceeded' }
            : isSystemOverloadedError(error)
              ? { code: 'system_overloaded' }
              : undefined,
        );
      }
    },

    // 【補足】現在のセッションに（再）attach する。保留中ロードを 'attach' モードで登録し、
    // setAttachSessionNonce で Provider 側の attach 処理を起動、その完了を待つ。
    async attachSession() {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Attach session failed',
        'attach_session',
      );
      const loadPromise = startPendingSessionLoad(
        session.sessionId,
        'attach',
        getConnection().sessionContext,
      );
      const targetSessionContext = getConnection().sessionContext;
      setRestoreSessionContext(targetSessionContext);
      setAttachSessionNonce((nonce) => nonce + 1);
      return loadPromise;
    },

    // 【補足】現在のセッションを画面から外し、「新しいチャット」状態にする（daemon 側のセッションは削除しない）。
    // 永続化中の推論強度変更があれば完了を待ってから、ローカル状態をクリアして接続状態を更新する。
    // dropSessionContext が true なら Live 等のセッションコンテキストも捨てる（getConnectionAfterSessionClear 参照）。
    async clearSession(options?: { dropSessionContext?: boolean }) {
      const session = sessionRef.current;
      manualSessionClearRef.current = true;
      if (session) onGeneratedUiInvalidated?.(session, 'cleared');
      if (pendingPersistedReasoningAction) {
        await pendingPersistedReasoningAction.catch(() => undefined);
      }
      if (sessionRef.current === session) {
        const refreshStandaloneOptions =
          getConnection().sessionContext?.kind === 'standalone';
        clearActiveSessionState();
        sessionRef.current = undefined;
        setConnection((current) =>
          getConnectionAfterSessionClear(
            current,
            session?.sessionId,
            undefined,
            options?.dropSessionContext === true,
          ),
        );
        if (refreshStandaloneOptions) {
          setRestoreSessionNonce((nonce) => nonce + 1);
        }
      }
      if (session) {
        try {
          await withActionTimeout(session.detach(), 'Clear session timed out');
        } catch (error) {
          console.warn('[DaemonSessionActions] detach on clear failed:', error);
        }
      }
    },

    // 【補足】「新しいチャット」を開始する。Live 文脈では作成不可。ローカル状態をクリアし、
    // setNewSessionNonce で Provider 側の新規セッション準備を起動する（実際のセッション作成は最初のプロンプト時に
    // 遅延して行われる。getConnectionAfterSessionClear のコメントの #6066 参照）。
    async newSession() {
      if (getConnection().sessionContext?.kind === 'live') {
        throw dispatchActionError(
          addNotice,
          'Create session failed',
          new Error('Live session context does not support create'),
          'create_session',
        );
      }
      manualSessionClearRef.current = false;
      clearActiveSessionState();
      setConnection((current) => ({
        ...current,
        backgroundTurn: undefined,
        finishedBackgroundTurnId: undefined,
        backgroundTurnObservedAt: undefined,
        goalState: undefined,
        missingSession: false,
        error: undefined,
        errorStatus: undefined,
      }));
      setNewSessionNonce((nonce) => nonce + 1);
    },

    async releaseSession(sessionId) {
      try {
        const session = sessionRef.current;
        // The release dialog is reachable from the empty new-session screen,
        // where no session client exists yet. Fall back to the workspace
        // daemon client so the recovery action still frees the slot.
        // 解放ダイアログは、まだセッションクライアントが存在しない空の新規セッション画面からも開ける。
        // その場合はワークスペースの daemon クライアントにフォールバックし、復旧操作でも枠（slot）を解放できるようにする。
        // 【補足】セッション数上限（session_limit_exceeded）に達したときに、既存セッションを閉じて枠を空けるための操作。
        const client = session?.client ?? getClient?.();
        if (!client) {
          throw new Error('Daemon session is not connected');
        }
        await withActionTimeout(
          client.closeSession(sessionId),
          'Release session timed out',
        );
        if (session) onGeneratedUiInvalidated?.(session, 'deleted', sessionId);
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Release session failed',
          error,
          'release_session',
        );
      }
    },

    // 【補足】現在のセッションを daemon 上で閉じる（session.close()）。clearSession（画面から外すだけ）とは異なる。
    async closeSession() {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Close session failed',
        'close_session',
      );
      try {
        await withActionTimeout(session.close(), 'Close session timed out');
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Close session failed',
          error,
          'close_session',
        );
      }
    },

    // 【補足】利用可能なスラッシュコマンド・スキル一覧を daemon から取り直して接続状態に反映する。
    async refreshCommands() {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Refresh commands failed',
        'refresh_commands',
      );
      try {
        const status = await withActionTimeout(
          session.supportedCommands(),
          'Refresh commands timed out',
        );
        if (sessionRef.current === session) {
          const { commands, skills } = mapSupportedCommands(status);
          setConnection((current) => ({
            ...current,
            commands,
            skills,
            supportedCommands: status,
          }));
        }
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Refresh commands failed',
          error,
          'refresh_commands',
        );
      }
    },

    // 【補足】セッションのコンテキスト（設定オプション、承認モード、モデル、推論設定、復旧情報など）を取得し、
    // 接続状態に反映してから返す。opts.silent では、セッション未接続や一時的な読み込みエラーを通知なしで投げる。
    async getContext(opts) {
      const currentSession = sessionRef.current;
      if (!currentSession && opts?.silent) {
        throw new Error('Daemon session is not connected');
      }
      const session = requireSessionForAction(
        addNotice,
        currentSession,
        'Load context failed',
        'load_context',
      );
      const configCurrent = beginSessionConfigRead(
        sessionConfigGeneration,
        session,
      );
      const isOwner = captureConfigOwner(session);
      try {
        const context = await withActionTimeout(
          session.context(),
          'Load context timed out',
        );
        setConnection((current) => {
          if (!isOwner(current) || !configCurrent()) {
            return current;
          }
          if (context.sessionId !== session.sessionId)
            return { ...current, workflowModeStatus: 'unknown' };
          const currentMode = getModeFromSessionContext(context);
          return {
            ...applyConfigOptions(current, context.state.configOptions ?? []),
            context: {
              ...context,
              recovery: current.context
                ? current.context.recovery
                : context.recovery,
            },
            currentMode: currentMode ?? current.currentMode,
            planExecutionMode:
              currentMode !== undefined
                ? getPlanExecutionMode(context)
                : current.planExecutionMode,
            currentModel:
              getModelFromSessionContext(context) ?? current.currentModel,
            reasoning: mapSessionContextReasoning(context),
          };
        });
        return context;
      } catch (error) {
        setConnection((current) =>
          isOwner(current) && configCurrent()
            ? { ...current, workflowModeStatus: 'unknown' }
            : current,
        );
        if (opts?.silent && isTransientSessionReadError(error)) {
          throw error;
        }
        throw dispatchActionError(
          addNotice,
          'Load context failed',
          error,
          'load_context',
        );
      }
    },

    async getContextUsage(opts) {
      // Mirrors getStats: a missing session rethrows raw without a notice.
      // getStats と同じ挙動: セッションが無い場合は通知を出さずにそのまま例外を投げる。
      // 【補足】コンテキストウィンドウの使用量（トークン数）を取得する。syncCounters が true で、待っている間に
      // モデル・トークン数等が変わっていなければ、UI のトークンカウンター（tokenCount）も更新する。
      const session = sessionRef.current;
      if (!session) throw new Error('Daemon session is not connected');
      const before = getConnection();
      const modelGeneration = modelMutationGeneration;
      const { syncCounters, ...requestOptions } = opts ?? {};
      try {
        const snapshot = await withActionTimeout(
          session.contextUsage(opts ? requestOptions : undefined),
          'Load context usage timed out',
        );
        if (
          syncCounters &&
          snapshot.sessionId === session.sessionId &&
          snapshot.usage.totalTokens > 0 &&
          snapshot.usage.contextWindowSize > 0
        ) {
          setConnection((current) =>
            sessionRef.current === session &&
            current.sessionId === session.sessionId &&
            current.workspaceCwd === before.workspaceCwd &&
            current.status === 'connected' &&
            !current.loadingTranscript &&
            !current.catchingUp &&
            modelMutationGeneration === modelGeneration &&
            current.currentModel === before.currentModel &&
            current.tokenCount === before.tokenCount &&
            current.contextWindow === before.contextWindow &&
            current.tokenUsage === before.tokenUsage
              ? {
                  ...current,
                  tokenCount: snapshot.usage.totalTokens,
                }
              : current,
          );
        }
        return snapshot;
      } catch (error) {
        // Opt-in silence for surfaces that re-collect automatically (the
        // context panel): notifying there would stack identical notices for
        // as long as the session is down. User-initiated callers keep the
        // attributed notice and the suppressed duplicate toast.
        // 自動で再収集する画面（コンテキストパネル）向けのオプトインの沈黙。そこで通知すると、セッションが
        // 落ちている間ずっと同じ通知が積み重なってしまう。ユーザー操作による呼び出し側は、帰属付きの通知と
        // 重複トーストの抑制をそのまま維持する。
        if (opts?.silent && isTransientSessionReadError(error)) {
          throw error;
        }
        // Route through noticeForSession so the dedupe registry stays
        // session-scoped, and only register dedupe keys while this session is
        // still live, so a stale in-flight failure neither toasts for a
        // session the user left nor suppresses the current session's notice.
        // noticeForSession を経由させて重複排除の登録簿をセッション単位に保ち、重複排除キーはこのセッションが
        // まだ有効な間だけ登録する。こうすると、古い処理中の失敗が、ユーザーが離れたセッションについてトーストを
        // 出すことも、現在のセッションの通知を抑制することもない。
        const live = sessionRef.current === session;
        throw dispatchActionError(
          noticeForSession(session),
          'Load context usage failed',
          error,
          'load_context_usage',
          opts?.silent && live
            ? {
                dispatchedNoticeKeys: silentHardFailureNoticeKeys,
                noticeOnceKey: getActionErrorNoticeKey(
                  'load_context_usage',
                  error,
                ),
              }
            : undefined,
        );
      }
    },

    // 【補足】セッションの表示名を変更する（メタデータ更新）。
    async renameSession(displayName) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Rename session failed',
        'rename_session',
      );
      try {
        return await withActionTimeout(
          session.updateMetadata({ displayName }),
          'Rename session timed out',
        );
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Rename session failed',
          error,
          'rename_session',
        );
      }
    },

    // 【補足】セッションに Pull Request の情報を紐付ける（メタデータ更新）。
    async bindSessionPr(pr) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Bind PR failed',
        'bind_session_pr',
      );
      try {
        return await withActionTimeout(
          session.updateMetadata({ pr }),
          'Bind PR timed out',
        );
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Bind PR failed',
          error,
          'bind_session_pr',
        );
      }
    },

    // 【補足】セッションの要約（recap）を daemon に生成させて返す。
    async recapSession(): Promise<DaemonSessionRecapResult> {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Recap session failed',
        'recap_session',
      );
      try {
        return await withActionTimeout(
          session.recap(),
          'Recap session timed out',
        );
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Recap session failed',
          error,
          'recap_session',
        );
      }
    },

    // 【補足】アシスタントの応答（ターン）への評価（フィードバック）をテレメトリとして送る。失敗は警告ログのみ。
    async rateAssistantTurn(promptId, rating) {
      const session = sessionRef.current;
      if (!session) return;
      try {
        await withActionTimeout(
          session.rateSessionTurn(promptId, rating),
          'Assistant feedback telemetry timed out',
        );
      } catch (error) {
        console.warn('[web-shell] assistant feedback telemetry failed:', error);
      }
    },

    // 【補足】`async *` は非同期ジェネレーター（AsyncGenerator）。`for await (const ev of ...)` で
    // 逐次イベントを受け取れる。`yield*` は内側のジェネレーター（SDK の generateContent）の値をそのまま流す委譲構文。
    // セッション文脈で任意のコンテンツをストリーミング生成する用途【推測】。
    async *generateSessionContent(
      prompt: string,
      opts?: { signal?: AbortSignal },
    ): AsyncGenerator<DaemonSessionGenerationEvent> {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Generate content failed',
        'generate_session_content',
      );
      yield* session.generateContent(prompt, opts);
    },

    // 【補足】巻き戻し（rewind）可能な地点（スナップショット）の一覧を取得する。
    async getRewindSnapshots(opts?: { silent?: boolean }): Promise<{
      snapshots: DaemonRewindSnapshotInfo[];
    }> {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Load rewind snapshots failed',
        'rewind_snapshots',
      );
      try {
        return await withActionTimeout(
          session.getRewindSnapshots(),
          'Load rewind snapshots timed out',
        );
      } catch (error) {
        if (opts?.silent) throw error;
        throw dispatchActionError(
          addNotice,
          'Load rewind snapshots failed',
          error,
          'rewind_snapshots',
        );
      }
    },

    // 【補足】指定プロンプトの地点まで会話を巻き戻す。rewindFiles が true ならファイル変更も戻す。
    // 成功したら MCP App の生成 UI を無効化（'rewound'）する。
    async rewindSession(
      promptId: string,
      opts?: { rewindFiles?: boolean; silent?: boolean },
    ): Promise<DaemonRewindResult> {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Rewind session failed',
        'rewind_session',
      );
      try {
        const result = await withActionTimeout(
          session.rewind(promptId, opts),
          'Rewind session timed out',
        );
        onGeneratedUiInvalidated?.(session, 'rewound');
        return result;
      } catch (error) {
        if (opts?.silent) throw error;
        throw dispatchActionError(
          addNotice,
          'Rewind session failed',
          error,
          'rewind_session',
        );
      }
    },

    // 【補足】「btw（ちなみに）」質問: メインの会話の流れを止めずに、セッション文脈で脇道の質問をする機能。
    // daemon が 'session_btw_stream' に対応していればストリーミングで回答を逐次 yield し、
    // 非対応なら一括の btw() を呼んで最後に 'done' だけを返す。
    async *btwSessionStream(
      question: string,
      opts?: { signal?: AbortSignal },
    ): AsyncGenerator<{ type: 'answer' | 'done'; answer: string }> {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Side question failed',
        'btw_session',
      );
      let code: string | undefined;
      try {
        if (
          getConnection().capabilities?.features?.includes(
            'session_btw_stream',
          ) !== true
        ) {
          const result = await withActionTimeout(
            session.btw(question, opts),
            'Side question timed out',
          );
          yield {
            type: 'done',
            answer: result.answer ?? '',
          };
          return;
        }
        for await (const event of session.btwStream(question, opts)) {
          if (event.type === 'error') {
            code = event.code;
            throw new Error(event.message);
          }
          yield { type: event.type, answer: event.answer };
          if (event.type === 'done') return;
        }
        throw new Error('Side question stream ended before completion');
      } catch (error) {
        if (opts?.signal?.aborted || isAbortError(error)) throw error;
        throw dispatchActionError(
          addNotice,
          'Side question failed',
          error,
          'btw_session',
          { code: code ?? getDaemonErrorCode(error) },
        );
      }
    },

    // 【補足】btw 質問の非ストリーミング版。回答全体をまとめて返す。中断（abort）は通知せずにそのまま投げる。
    async btwSession(
      question: string,
      opts?: { signal?: AbortSignal },
    ): Promise<DaemonSessionBtwResult> {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Side question failed',
        'btw_session',
      );
      try {
        return await withActionTimeout(
          session.btw(question, opts),
          'Side question timed out',
        );
      } catch (error) {
        if (opts?.signal?.aborted || isAbortError(error)) {
          throw error;
        }
        throw dispatchActionError(
          addNotice,
          'Side question failed',
          error,
          'btw_session',
        );
      }
    },

    // 【補足】添付を事前アップロードする（入力欄に貼り付けた時点などで呼ばれる【推測】）。
    // 'name' を持つならファイル、持たなければ画像として扱う（`'name' in attachment` はユニオン型を絞り込む型ガード）。
    // アップロード先のクライアント/セッション/clientId を記録し、後でセッションが切り替わった後でも
    // removeAttachment で元のセッションから削除できるようにする。
    async uploadAttachment(attachment, opts) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Attachment upload failed',
        'send_prompt',
      );
      if (opts?.sessionId && opts.sessionId !== session.sessionId) {
        throw new Error('Attachment session changed');
      }
      const mimeType =
        attachment.mimeType ??
        attachment.mediaType ??
        attachment.media_type ??
        ('name' in attachment ? 'application/octet-stream' : 'image/*');
      attachmentClient = session.client;
      attachmentSessionId = session.sessionId;
      attachmentClientId = session.clientId;
      if ('name' in attachment) {
        return await session.uploadAttachment(
          attachment.data ??
            new Blob([attachment.text ?? ''], { type: mimeType }),
          attachment.name,
          mimeType,
          opts?.signal,
        );
      }
      return await session.uploadAttachment(
        daemonPromptImageToBlob(attachment),
        imageAttachmentName(mimeType),
        imageAttachmentMimeType(mimeType),
        opts?.signal,
      );
    },

    // 【補足】アップロード済み添付の内容を読み出す（プレビュー表示用）。
    async readAttachment(attachmentId) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Attachment preview failed',
        'read_attachment',
      );
      return await session.readAttachment(attachmentId);
    },

    async listAttachments() {
      // Background panel refresh: failures are swallowed by the caller, so a
      // missing or unreachable session must never surface a user-facing notice.
      // バックグラウンドのパネル更新: 失敗は呼び出し側で握りつぶされるので、セッションが無い・到達できない場合でも
      // ユーザー向けの通知を出してはならない。
      const session = sessionRef.current;
      if (!session) throw new Error('Daemon session is not connected');
      return await session.listAttachments();
    },

    // 【補足】添付を削除する。対象が現在のセッションならそのまま削除。別セッション（切り替え前にアップロードしたもの）
    // なら、そのセッション用に永続化された clientId（または uploadAttachment 時に記録した clientId）で認証して削除する。
    // clientId が無効と言われた場合（isInvalidClientIdError）は clientId なしで再試行する。
    async removeAttachment(attachmentId, opts) {
      const session = sessionRef.current;
      const sessionId = opts?.sessionId ?? session?.sessionId;
      const client = session?.client ?? attachmentClient;
      if (!sessionId || !client) {
        throw dispatchActionError(
          addNotice,
          'Attachment removal failed',
          new Error('Daemon session is not connected'),
          'remove_attachment',
        );
      }
      if (sessionId === session?.sessionId) {
        return await session.removeAttachment(attachmentId);
      }
      const clientId =
        getPersistedClientId(sessionId) ??
        (attachmentSessionId === sessionId ? attachmentClientId : undefined);
      try {
        return clientId
          ? await client.removeSessionAttachment(sessionId, attachmentId, {
              clientId,
            })
          : await client.removeSessionAttachment(sessionId, attachmentId);
      } catch (error) {
        if (!clientId || !isInvalidClientIdError(error)) throw error;
        return await client.removeSessionAttachment(sessionId, attachmentId);
      }
    },

    async enqueueMidTurnMessage(
      message: string,
      opts?: {
        signal?: AbortSignal;
        messageId?: string;
        content?: PromptContentBlock[];
        onAdmissionStarted?: () => void;
      },
    ): Promise<DaemonMidTurnMessageResult> {
      // Calls without an id are the old-daemon compatibility path and fall back
      // locally. With a stable id, transport failure is ambiguous (the POST may
      // already have committed), so let the caller reconcile instead of
      // reporting a false rejection.
      // ID なしの呼び出しは古い daemon 向けの互換経路で、失敗時はローカルにフォールバックする。
      // 安定した ID がある場合、通信失敗は曖昧（POST が既にコミットされているかもしれない）なので、
      // 誤った拒否を報告するのではなく、呼び出し側に突き合わせ（reconcile）を任せる。
      // 【補足】mid-turn メッセージ: アシスタントがターンを実行中に、ユーザーが追加で送るメッセージ。
      // daemon のキューに積まれ、ターンの合間に取り込まれる。
      const session = sessionRef.current;
      if (!session) return { accepted: false };
      try {
        const { onAdmissionStarted, ...requestOptions } = opts ?? {};
        onAdmissionStarted?.();
        return await session.enqueueMidTurnMessage(message, {
          ...requestOptions,
          eventDetailMode: getEventDetailMode(),
        });
      } catch (err) {
        if (opts?.messageId) throw err;
        // An abort is the designed settle-time cancel (the message stays in the
        // browser queue for the next turn), not a failure — stay silent. Any
        // OTHER error (daemon down, 4xx/5xx, network, timeout) silently disables
        // mid-turn drain for every client, so surface it at debug for DevTools
        // without raising a user-facing notice.
        // 中断（abort）は設計上の完了時キャンセル（メッセージは次のターンのためにブラウザのキューに残る）であり、
        // 失敗ではないので何も出さない。それ以外のエラー（daemon ダウン、4xx/5xx、ネットワーク、タイムアウト）は
        // すべてのクライアントで mid-turn の取り込みを黙って無効化してしまうので、ユーザー向け通知は出さずに
        // DevTools 用に debug レベルで出力する。
        if (!(err instanceof DOMException && err.name === 'AbortError')) {
          console.debug(
            '[enqueueMidTurnMessage] legacy push failed; kept for next turn',
            err,
          );
        }
        return { accepted: false };
      }
    },

    // 【補足】キューに積んだ mid-turn メッセージを取り消す。
    async removeMidTurnMessage(
      messageId: string,
      opts,
    ): Promise<DaemonRemoveMidTurnMessageResult> {
      const session = sessionRef.current;
      if (!session) return { removed: false };
      if (opts?.sessionId && session.sessionId !== opts.sessionId) {
        // Authenticate against the target session when editing a row restored
        // after a session switch.
        // セッション切り替え後に復元された行を編集する場合は、対象セッションに対して認証する。
        const targetClientId =
          getPersistedClientId(opts.sessionId) ?? session.clientId;
        return await session.client.removeMidTurnMessage(
          opts.sessionId,
          messageId,
          {
            ...(targetClientId ? { clientId: targetClientId } : {}),
          },
        );
      }
      return await session.removeMidTurnMessage(messageId);
    },

    // 【補足】キューにある mid-turn メッセージを、ターンの区切りを待たずに今すぐ送るよう daemon に要求する。
    async sendMidTurnMessagesNow(
      opts,
    ): Promise<DaemonSendMidTurnMessagesNowResult> {
      const session = sessionRef.current;
      if (!session) return { requested: false };
      if (opts?.sessionId && session.sessionId !== opts.sessionId) {
        // Authenticate against the target session, like removals of rows
        // restored after a session switch.
        // セッション切り替え後に復元された行の削除と同様に、対象セッションに対して認証する。
        const targetClientId =
          getPersistedClientId(opts.sessionId) ?? session.clientId;
        return await session.client.sendMidTurnMessagesNow(opts.sessionId, {
          ...(targetClientId ? { clientId: targetClientId } : {}),
        });
      }
      return await session.sendMidTurnMessagesNow();
    },

    async getMidTurnMessages(opts?: {
      signal?: AbortSignal;
    }): Promise<DaemonMidTurnMessagesResult | undefined> {
      // Best-effort and silent, like `enqueueMidTurnMessage`: reconciliation
      // is a bookkeeping recovery aid (page refresh / missed echo), not a
      // user-initiated action. `undefined` means callers preserve their
      // current state because delivery is unknown.
      // `enqueueMidTurnMessage` と同様にベストエフォートかつ無通知。この突き合わせは記録の復旧補助
      // （ページ更新・取りこぼしたエコー）であり、ユーザーが起こした操作ではない。`undefined` は配送状況が
      // 不明なので、呼び出し側は現在の状態を維持することを意味する。
      const session = sessionRef.current;
      if (!session) return undefined;
      try {
        return await session.getMidTurnMessages(opts);
      } catch (err) {
        if (!(err instanceof DOMException && err.name === 'AbortError')) {
          console.debug(
            '[getMidTurnMessages] reconciliation query failed; keeping current state',
            err,
          );
        }
        return undefined;
      }
    },

    // 【補足】daemon のキューに積まれた（まだ実行されていない）プロンプトの一覧を取得する。
    async getPendingPrompts(opts) {
      const session = sessionRef.current;
      if (!session)
        return { pendingPrompts: [] as DaemonPendingPromptSummary[] };
      if (opts?.sessionId && session.sessionId !== opts.sessionId) {
        throw new Error('Session changed before pending prompts refresh');
      }
      return await session.getPendingPrompts();
    },

    // 【補足】キュー内の保留中プロンプトを削除する。別セッションのものならクライアント経由で削除し、
    // onPromptRemoved に所有元セッション ID を渡す（CreateDaemonSessionActionsArgs.onPromptRemoved のコメント参照）。
    async removePendingPrompt(promptId: string, opts) {
      const session = sessionRef.current;
      if (!session) return { removed: false };
      if (opts?.sessionId && session.sessionId !== opts.sessionId) {
        const result = await session.client.removePendingPrompt(
          opts.sessionId,
          promptId,
        );
        if (result.removed) {
          onPromptRemoved?.(session, promptId, opts.sessionId);
        }
        return result;
      }
      const result = await session.removePendingPrompt(promptId);
      if (result.removed) onPromptRemoved?.(session, promptId);
      return result;
    },

    // 【補足】シェルコマンド（入力欄の `!` コマンド等【推測】）を daemon 上で実行する。
    // 通常のプロンプトと区別するため、activePromptsRef には getShellPromptKey() の専用キーで登録する。
    async sendShellCommand(command: string) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Shell command failed',
        'send_shell_command',
      );
      const shellKey = getShellPromptKey(session.sessionId);
      setPromptStatus('waiting');
      const ctrl = new AbortController();
      activePromptsRef.current.set(shellKey, { controller: ctrl });
      try {
        return await session.shellCommand(command, ctrl.signal);
      } catch (error) {
        publishStandaloneWorkingDirectoryError(session.sessionId, error);
        throw dispatchActionError(
          addNotice,
          'Shell command failed',
          error,
          'send_shell_command',
        );
      } finally {
        if (activePromptsRef.current.get(shellKey)?.controller === ctrl) {
          activePromptsRef.current.delete(shellKey);
        }
        if (
          sessionRef.current?.sessionId === session.sessionId &&
          !hasSessionActivePrompt()
        ) {
          setPromptStatus('idle');
        }
      }
    },

    // 【補足】セッションのタスク一覧（バックグラウンドタスク等）を取得する。includeSubSessions でサブセッション分も含める。
    // opts.silent（定期ポーリング）では一時的なエラーは通知せず、恒久的なエラーも同じものは 1 回だけ通知する。
    async getTasks(opts) {
      const session = sessionRef.current;
      if (!session) throw new Error('Daemon session is not connected');
      try {
        return await withActionTimeout(
          session.tasks(
            opts?.includeSubSessions ? { includeSubSessions: true } : {},
          ),
          'Get tasks timed out',
        );
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === 'Daemon session is not connected'
        ) {
          throw error;
        }
        if (opts?.silent && isTransientActionError(error)) {
          throw error;
        }
        throw dispatchActionError(
          addNotice,
          'Get tasks failed',
          error,
          'load_tasks',
          opts?.silent
            ? {
                dispatchedNoticeKeys: silentHardFailureNoticeKeys,
                noticeOnceKey: getActionErrorNoticeKey('load_tasks', error),
              }
            : undefined,
        );
      }
    },

    async getTaskRuntime(taskId) {
      const session = sessionRef.current;
      if (!session) throw new Error('Daemon session is not connected');
      // Polled by an open detail panel; a transient failure is rendered
      // inline there, so this must not raise a notice on every tick.
      // 開いている詳細パネルからポーリングされる。一時的な失敗はそこでインライン表示されるので、
      // ここでポーリングのたびに通知を出してはならない。
      return await withActionTimeout(
        session.taskRuntime(taskId),
        'Get task runtime timed out',
      );
    },

    // 【補足】ワークフロータスクの一覧を取得する（エラー処理は getTasks と同じ方針）。
    async getWorkflowTasks(opts) {
      const session = sessionRef.current;
      if (!session) throw new Error('Daemon session is not connected');
      try {
        return await withActionTimeout(
          session.workflowTasks(),
          'Get tasks timed out',
        );
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === 'Daemon session is not connected'
        ) {
          throw error;
        }
        if (opts?.silent && isTransientActionError(error)) {
          throw error;
        }
        throw dispatchActionError(
          addNotice,
          'Get tasks failed',
          error,
          'load_tasks',
          opts?.silent
            ? {
                dispatchedNoticeKeys: silentHardFailureNoticeKeys,
                noticeOnceKey: getActionErrorNoticeKey('load_tasks', error),
              }
            : undefined,
        );
      }
    },

    // 【補足】タスクをキャンセルする。source はスケジュール由来（cron / wakeup）のタスクを区別するため。
    async cancelTask(
      taskId: string,
      kind: DaemonSessionCancelableTaskKind,
      source?: 'cron' | 'wakeup',
    ) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Cancel task failed',
        'cancel_task',
      );
      try {
        return await withActionTimeout(
          session.cancelTask(taskId, kind, source),
          'Cancel task timed out',
        );
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Cancel task failed',
          error,
          'cancel_task',
        );
      }
    },

    // 【補足】ワークフロータスクを操作する（一時停止・再開・リトライ・再実行・履歴削除）。
    async controlWorkflowTask(
      taskId: string,
      action: 'pause' | 'resume' | 'retry' | 'rerun' | 'delete-history',
    ) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Control workflow failed',
        'control_workflow',
      );
      try {
        return await withActionTimeout(
          session.controlWorkflowTask(taskId, action),
          'Control workflow timed out',
        );
      } catch (error) {
        throw dispatchActionError(
          noticeForSession(session),
          'Control workflow failed',
          error,
          'control_workflow',
        );
      }
    },

    // 【補足】保存済みワークフローを名前指定で実行する。daemon の応答の changed を started に読み替えて返す。
    async runSavedWorkflow(name: string) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Run saved workflow failed',
        'run_saved_workflow',
      );
      try {
        const { changed, ...result } = await withActionTimeout(
          session.client.sessionWorkflowTaskAction(
            session.sessionId,
            name,
            'run-saved',
            session.clientId,
          ),
          'Run saved workflow timed out',
        );
        return { started: changed, ...result };
      } catch (error) {
        throw dispatchActionError(
          noticeForSession(session),
          'Run saved workflow failed',
          error,
          'run_saved_workflow',
        );
      }
    },

    // 【補足】保存済みワークフローの定義を読み出す。
    async readSavedWorkflow(name: string) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Read saved workflow failed',
        'read_saved_workflow',
      );
      try {
        const status = await withActionTimeout(
          session.savedWorkflow(name),
          'Read saved workflow timed out',
        );
        return status.workflow;
      } catch (error) {
        throw dispatchActionError(
          noticeForSession(session),
          'Read saved workflow failed',
          error,
          'read_saved_workflow',
        );
      }
    },

    // 【補足】ゴール（セッションに設定する長期目標。/goal 系機能【推測】）を解除する。
    async clearGoal() {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Clear goal failed',
        'clear_goal',
      );
      try {
        return await withActionTimeout(
          session.clearGoal(),
          'Clear goal timed out',
        );
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Clear goal failed',
          error,
          'clear_goal',
        );
      }
    },

    async getGoal() {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Load goal failed',
        'load_goal',
      );
      // A read the daemon answered while goal-less can resolve after a
      // concurrent create; its bare-null snapshot carries no `clearedGoal`
      // tombstone, so reconciling it would wipe the new goal. Stamp the read
      // with the goal observed at issue time: a bare-null response may only
      // clear the goal it actually observed.
      // ゴールが無い状態で daemon が応答した読み込みは、並行して行われた作成の後に解決することがある。
      // その「単なる null」のスナップショットは `clearedGoal` の墓標（tombstone: 削除済みの印）を持たないので、
      // それで突き合わせると新しいゴールを消してしまう。そこで読み込みに発行時点で観測していたゴールを刻印する。
      // 単なる null の応答が消してよいのは、実際に観測していたゴールだけ。
      const observedGoalId = getConnection().goalState?.goal?.goalId;
      try {
        const response = await withActionTimeout(
          session.goal(),
          'Load goal timed out',
        );
        setConnection((current) => {
          if (current.sessionId !== session.sessionId) return current;
          const goalState = selectGoalStateFromRead(
            current.goalState,
            response.snapshot,
            observedGoalId,
          );
          if (goalState === current.goalState) return current;
          return { ...current, goalState };
        });
        return response;
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Load goal failed',
          error,
          'load_goal',
        );
      }
    },

    // 【補足】イベント等で受け取ったゴールのスナップショットを、対象セッションが現在のものなら接続状態に反映する。
    // selectGoalState（mappers.ts）が新旧スナップショットのどちらを採用するかを決める。
    applyGoalSnapshot(sessionId: string, snapshot: GoalSnapshotV2) {
      setConnection((current) =>
        current.sessionId === sessionId
          ? {
              ...current,
              goalState: selectGoalState(current.goalState, snapshot),
            }
          : current,
      );
    },

    // 【補足】ゴールの作成・更新などの制御要求を daemon に送り、応答のスナップショットを反映する。
    async controlGoal(request: GoalControlRequest) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Control goal failed',
        'control_goal',
      );
      try {
        const response = await withActionTimeout(
          session.controlGoal(request),
          'Control goal timed out',
        );
        setConnection((current) =>
          current.sessionId === session.sessionId
            ? {
                ...current,
                goalState: selectGoalState(
                  current.goalState,
                  response.snapshot,
                ),
              }
            : current,
        );
        return response;
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Control goal failed',
          error,
          'control_goal',
        );
      }
    },

    // 【補足】セッションの統計情報を取得する。接続断エラーは通知せずそのまま投げる。
    async getStats() {
      const session = sessionRef.current;
      if (!session) throw new Error('Daemon session is not connected');
      try {
        return await withActionTimeout(session.stats(), 'Load stats timed out');
      } catch (error) {
        if (isDaemonSessionDisconnectedError(error)) {
          throw error;
        }
        throw dispatchActionError(
          addNotice,
          'Load stats failed',
          error,
          'load_stats',
        );
      }
    },

    // 【補足】以下 3 つはセッションソース（会話の参照資料として登録した添付・リンク等）の一覧取得・追加/更新・削除。
    async listSources() {
      const session = sessionRef.current;
      if (!session) throw new Error('Daemon session is not connected');
      return withActionTimeout(session.listSources(), 'Load sources timed out');
    },

    async upsertSource(source) {
      const session = sessionRef.current;
      if (!session) throw new Error('Daemon session is not connected');
      return withActionTimeout(
        session.upsertSource(source),
        'Add source timed out',
      );
    },

    async removeSource(sourceId) {
      const session = sessionRef.current;
      if (!session) throw new Error('Daemon session is not connected');
      return withActionTimeout(
        session.removeSource(sourceId),
        'Remove source timed out',
      );
    },

    // 【補足】セッションのアーティファクト（会話中に生成された成果物）を読み込む／追加する。
    async loadArtifacts(): Promise<DaemonSessionArtifactsEnvelope> {
      const session = sessionRef.current;
      if (!session) throw new Error('Daemon session is not connected');
      return withActionTimeout(session.artifacts(), 'Load artifacts timed out');
    },

    async addArtifact(
      artifact: DaemonSessionArtifactInput,
    ): Promise<DaemonSessionArtifactMutationResult> {
      const session = sessionRef.current;
      if (!session) throw new Error('Daemon session is not connected');
      return withActionTimeout(
        session.addArtifact(artifact),
        'Add artifact timed out',
      );
    },

    // 【補足】セッションに属さない（daemon 全体の）権限要求に応答する。respondToPermission はセッション単位。
    async respondToGlobalPermission(
      requestId: string,
      response: PermissionResponse,
    ): Promise<boolean> {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Global permission response failed',
        'submit_permission',
      );
      try {
        return await withActionTimeout(
          session.client.respondToPermission(requestId, response),
          'Global permission response timed out',
        );
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Global permission response failed',
          error,
          'submit_permission',
        );
      }
    },

    // 【補足】現在のセッションから分岐（branch）した新しいセッションを daemon に作らせ、可能ならそちらに切り替える。
    // - branchInFlight で多重実行を防ぐ（InvalidStateError を投げる）。
    // - 分岐リクエスト中にユーザーが別セッションへ移動していなければ（switchStarted）、新セッションを 'load' で開く。
    //   切り替え完了は switchCompleted（Promise<boolean>）で呼び出し側に返す。
    // - atRecordId 無し、または worktree 指定がある場合、daemon は分岐セッションに attach 済みの clientId を返すので、
    //   それを永続化し、切り替えない／失敗したときは detach して後始末する。
    // - 古い分岐点（stale branch point）や worktree 有効化失敗は、呼び出し側が独自に表示するため通知済み扱いにして投げる。
    async branchSession(options: DaemonBranchSessionRequest = {}) {
      if (branchInFlight) {
        throw new DOMException(
          'A branch request is already in progress',
          'InvalidStateError',
        );
      }
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Branch session failed',
        'branch_session',
      );
      const sourceSessionId = session.sessionId;
      const loadGeneration = pendingSessionLoadIdRef.current;
      branchInFlight = true;
      try {
        const branchRequest = session.client.branchSession(
          sourceSessionId,
          options,
          session.clientId,
        );
        const result = await branchRequest;
        const switchStarted =
          sessionRef.current === session &&
          pendingSessionLoadIdRef.current === loadGeneration;
        const restored =
          !('atRecordId' in options) ||
          options.atRecordId === undefined ||
          ('worktree' in options && options.worktree !== undefined)
            ? (result as DaemonBranchedSession)
            : undefined;
        let switchCompleted: Promise<boolean> | undefined;
        if (switchStarted) {
          if (restored?.clientId) {
            persistStableClientId(restored.clientId, restored.sessionId);
          }
          switchCompleted = startSessionSwitch(result.sessionId, 'load', {
            failureAction: 'Branch session failed',
            failureOperation: 'branch_session',
          })
            .then(() => true)
            .catch((switchError: unknown) => {
              if (restored?.clientId) {
                void session.client
                  .detachSession(restored.sessionId, restored.clientId)
                  .catch(() => undefined);
              }
              if (isAbortError(switchError)) return false;
              dispatchActionError(
                addNotice,
                'Branch session failed',
                switchError,
                'branch_session',
                isSystemOverloadedError(switchError)
                  ? { code: 'system_overloaded' }
                  : undefined,
              );
              return false;
            });
        } else if (restored?.clientId) {
          void session.client
            .detachSession(restored.sessionId, restored.clientId)
            .catch(() => undefined);
        }
        return {
          sessionId: result.sessionId,
          displayName: result.displayName,
          switchStarted,
          ...(switchCompleted ? { switchCompleted } : {}),
          ...(result.sourceWarnings?.length
            ? { sourceWarnings: result.sourceWarnings }
            : {}),
        };
      } catch (error) {
        if (
          isStaleBranchPointError(error) ||
          (error instanceof DaemonHttpError &&
            (error.body as { code?: unknown } | null)?.code ===
              'branch_worktree_activation_failed')
        ) {
          throw markNoticeDispatched(error);
        }
        throw dispatchActionError(
          addNotice,
          'Branch session failed',
          error,
          'branch_session',
          isSystemOverloadedError(error)
            ? { code: 'system_overloaded' }
            : undefined,
        );
      } finally {
        branchInFlight = false;
      }
    },

    // 【補足】現在のセッション用に git worktree のブランチを作成する。
    async createWorktreeBranch(name: string) {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Create worktree branch failed',
        'create_worktree_branch',
      );
      try {
        return await withActionTimeout(
          session.client.createWorktreeBranch(session.sessionId, name, {
            workspaceCwd: session.workspaceCwd,
          }),
          'Create worktree branch timed out',
        );
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Create worktree branch failed',
          error,
          'create_worktree_branch',
        );
      }
    },

    // 【補足】セッションの作業場所をローカル（元のワークスペース）と worktree の間で引き渡す（handoff）。
    async handoffWorktree(to: 'local' | 'worktree') {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Worktree handoff failed',
        'handoff_worktree',
      );
      try {
        return await withActionTimeout(
          session.client.handoffWorktreeSession(session.sessionId, to, {
            workspaceCwd: session.workspaceCwd,
          }),
          'Worktree handoff timed out',
        );
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Worktree handoff failed',
          error,
          'handoff_worktree',
        );
      }
    },

    // 【補足】現在のセッションを指示文（directive）付きで fork（複製して別タスクとして走らせる）する。
    async forkSession(directive: string): Promise<DaemonForkSessionResult> {
      const session = requireSessionForAction(
        addNotice,
        sessionRef.current,
        'Fork session failed',
        'fork_session',
      );
      try {
        return await withActionTimeout(
          session.fork(directive),
          'Fork session timed out',
        );
      } catch (error) {
        throw dispatchActionError(
          addNotice,
          'Fork session failed',
          error,
          'fork_session',
          isSystemOverloadedError(error)
            ? { code: 'system_overloaded' }
            : undefined,
        );
      }
    },
  };
}

// 【補足】受理済みプロンプト（promptId）のターン完了を待つ Promise を返す。
// 仕組み: activePrompts のエントリに resolve/reject を書き込み、DaemonSessionProvider.tsx 側のイベント処理が
// ターン終了イベント（turn_complete 等）を受けたときにそれを呼ぶ。イベントが先に来てしまった場合に備え、
// Provider は settledPrompts（getPromptSettledKey をキーとする完了記録）にも結果を残すので、まずそちらを確認する。
// AbortController が中断されたら AbortError で reject する。
function waitForAcceptedPromptCompletion(
  activePrompts: Map<string, ActivePrompt>,
  settledPrompts: Map<string, SettledPrompt>,
  sessionId: string,
  controller: AbortController,
  promptId: string,
): Promise<PromptResult> {
  return new Promise<PromptResult>((resolve, reject) => {
    // IMPORTANT: Check settledPrompts BEFORE activePrompts. The turn event
    // may have already freed the active slot (allowing a new prompt to start).
    // If we checked activePrompts first, we'd find the NEXT prompt's controller
    // and incorrectly reject this one as aborted.
    // 重要: activePrompts より「前に」settledPrompts を確認すること。ターンイベントが既にアクティブ枠を解放して
    // いる（次のプロンプトが開始できる状態になっている）可能性がある。activePrompts を先に確認すると、
    // 「次の」プロンプトの controller を見つけてしまい、このプロンプトを中断されたものとして誤って reject してしまう。
    const settledKey = getPromptSettledKey(sessionId, promptId);
    const settled = settledPrompts.get(settledKey);
    if (settled) {
      settledPrompts.delete(settledKey);
      if (settled.status === 'resolved') {
        resolve(settled.result);
      } else {
        reject(settled.error);
      }
      return;
    }
    const active = activePrompts.get(sessionId);
    if (active?.controller !== controller) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    if (active.promptId !== undefined && active.promptId !== promptId) {
      reject(new Error(`Prompt accepted with unexpected id ${promptId}`));
      return;
    }
    if (controller.signal.aborted) {
      activePrompts.delete(sessionId);
      reject(
        controller.signal.reason ?? new DOMException('Aborted', 'AbortError'),
      );
      return;
    }
    const cleanup = () => {
      controller.signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      const current = activePrompts.get(sessionId);
      if (current?.controller === controller) {
        activePrompts.delete(sessionId);
      }
      cleanup();
      reject(
        controller.signal.reason ?? new DOMException('Aborted', 'AbortError'),
      );
    };
    activePrompts.set(sessionId, {
      ...active,
      promptId,
      resolve: (result) => {
        cleanup();
        resolve(result);
      },
      reject: (error) => {
        cleanup();
        reject(error);
      },
    });
    controller.signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Key under which a shell command tracks its prompt in the active-prompt map.
 * Shell commands run as their own prompt alongside a conversation turn, so they
 * cannot share the plain session key.
 *
 * 日本語
 * シェルコマンドがアクティブプロンプトのマップ内で自分のプロンプトを管理するときのキー。
 * シェルコマンドは会話のターンと並行して独自のプロンプトとして動くので、素のセッションキーを共有できない。
 * 【補足】例: sessionId が "abc" なら "abc:shell"。sendShellCommand と hasLocallySubmittedPrompt で使われる。
 */
export function getShellPromptKey(sessionId: string): string {
  return `${sessionId}:shell`;
}

/**
 * Whether this browser has a prompt of any kind in flight for `sessionId`.
 *
 * Every active-prompt key scheme lives here. Readers that hand-rolled the
 * membership check would silently miss a new prompt kind, and a reader that
 * answers "no local prompt" for one that is running lets a lagging live-state
 * sample settle a turn this browser is still driving (#9487).
 *
 * 日本語
 * このブラウザが `sessionId` について、何らかの種類のプロンプトを実行中かどうか。
 *
 * アクティブプロンプトのキー体系はすべてここに集約する。メンバーシップ判定を手書きした読み手は新しい
 * プロンプト種別を黙って見落としてしまう。また、実行中のプロンプトについて「ローカルのプロンプトは無い」と
 * 答える読み手がいると、遅れて届いたライブ状態のサンプルが、このブラウザがまだ進めているターンを
 * 完了扱いにしてしまう（#9487）。
 * 【補足】呼び出し元: 本ファイルの setDaemonActivePrompt / startSessionSwitch、DaemonSessionProvider.tsx。
 */
export function hasLocallySubmittedPrompt(
  activePrompts: ReadonlyMap<string, ActivePrompt>,
  sessionId: string,
): boolean {
  return (
    activePrompts.has(sessionId) ||
    activePrompts.has(getShellPromptKey(sessionId))
  );
}

// 【補足】settledPrompts マップのキー。[sessionId, promptId] を JSON 文字列化して、区切り文字の衝突なく一意にする。
// DaemonSessionProvider.tsx がターン完了時にこのキーで結果を保存し、waitForAcceptedPromptCompletion が読む。
export function getPromptSettledKey(
  sessionId: string,
  promptId: string,
): string {
  return JSON.stringify([sessionId, promptId]);
}

// 【補足】セッションコンテキストの state.modes から現在のモード ID（currentModeId または旧名 currentMode）を取り出す。
// state は unknown 型の緩い構造なので、typeof チェックで安全に絞り込んでいる。
function getModeFromSessionContext(
  context: DaemonSessionContextStatus,
): string | undefined {
  const modes =
    typeof context.state.modes === 'object' && context.state.modes !== null
      ? (context.state.modes as Record<string, unknown>)
      : undefined;
  const mode = modes?.['currentModeId'] ?? modes?.['currentMode'];
  return typeof mode === 'string' ? mode : undefined;
}

// 【補足】同様に state.models から現在のモデル ID（currentModelId または currentModel）を取り出す。
function getModelFromSessionContext(
  context: DaemonSessionContextStatus,
): string | undefined {
  const models =
    typeof context.state.models === 'object' && context.state.models !== null
      ? (context.state.models as Record<string, unknown>)
      : undefined;
  const model = models?.['currentModelId'] ?? models?.['currentModel'];
  return typeof model === 'string' ? model : undefined;
}

// 【補足】セッションが無ければ「未接続」エラー通知を出して例外を投げ、あればそのセッションを返す。
// 戻り値の型が DaemonSessionClient（undefined を含まない）になるので、呼び出し側で null チェックが不要になる。
function requireSessionForAction(
  addNotice: AddDaemonSessionNotice,
  session: DaemonSessionClient | undefined,
  action: string,
  operation: DaemonNoticeOperation,
): DaemonSessionClient {
  if (!session) {
    throw dispatchActionError(
      addNotice,
      action,
      'Daemon session is not connected',
      operation,
    );
  }
  return session;
}

// 【補足】アクション失敗を UI 通知（notice）に変換し、「通知済み」の印を付けた Error を返す（呼び出し側で throw する）。
// - 既に通知済み（_alreadyDispatched）のエラーは二重通知しない。
// - 中断（AbortError）は通知しない。
// - 過負荷（system_overloaded）は warning、それ以外は error。ACP 子プロセス枠の枯渇は専用コードにする。
// - noticeOnceKey と dispatchedNoticeKeys を渡すと、同じキーの通知は 1 回だけ出す（ポーリングでの通知連発防止）。
function dispatchActionError(
  addNotice: AddDaemonSessionNotice,
  action: string,
  error: unknown,
  operation: DaemonNoticeOperation,
  opts?: {
    dispatchedNoticeKeys?: Set<string>;
    noticeOnceKey?: string;
    code?: string;
  },
): Error {
  if (
    error instanceof Error &&
    '_alreadyDispatched' in error &&
    error._alreadyDispatched === true
  ) {
    return error;
  }
  if (isAbortError(error)) {
    if (error instanceof Error) return error;
    const message = error instanceof DOMException ? error.message : 'Aborted';
    const abortError = new Error(message);
    abortError.name = 'AbortError';
    return abortError;
  }
  const message = error instanceof Error ? error.message : String(error);
  const overloaded =
    isSystemOverloadedError(error) || opts?.code === 'system_overloaded';
  const noticeKey = opts?.noticeOnceKey;
  const dispatchedNoticeKeys = opts?.dispatchedNoticeKeys;
  if (!noticeKey || !dispatchedNoticeKeys?.has(noticeKey)) {
    addNotice({
      severity: overloaded ? 'warning' : 'error',
      category: 'user_action',
      operation,
      code: isAcpChildCapacityError(error)
        ? 'acp_child_capacity_exhausted'
        : overloaded
          ? 'system_overloaded'
          : (opts?.code ?? `daemon.${operation}.failed`),
      message: `${action}: ${message}`,
      debugMessage: message,
      recoverable: true,
    });
    if (noticeKey) {
      dispatchedNoticeKeys?.add(noticeKey);
    }
  }
  return markNoticeDispatched(
    error instanceof Error ? error : new Error(message),
  );
}

// 【補足】重複通知抑制用のキー（操作名 + エラーメッセージ）。
function getActionErrorNoticeKey(
  operation: DaemonNoticeOperation,
  error: unknown,
): string {
  return `${operation}:${getActionErrorMessage(error)}`;
}

function getActionErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// 【補足】一時的なエラー（中断、5xx、408 タイムアウト、429 レート制限、タイムアウト/ネットワーク系メッセージ）かを判定する。
// silent なポーリングではこれらを通知せずに投げ、次回のポーリングに任せる。
function isTransientActionError(error: unknown): boolean {
  if (isAbortError(error)) return true;
  const status = extractHttpStatus(error);
  if (status !== undefined) {
    return status >= 500 || status === 408 || status === 429;
  }
  const message = getActionErrorMessage(error).toLowerCase();
  return (
    message.includes('timed out') ||
    message.includes('failed to fetch') ||
    message.includes('network error') ||
    message.includes('networkerror')
  );
}

// 【補足】signal が中断されたら reject する（決して resolve しない）Promise。Promise.race と組み合わせて
// 「中断されたら待つのをやめる」ために使う。戻り値型 Promise<never> は「正常値を返さない」ことを表す。
function rejectOnAbort(signal: AbortSignal): Promise<never> {
  if (signal.aborted) {
    return Promise.reject(
      signal.reason ?? new DOMException('Aborted', 'AbortError'),
    );
  }
  return new Promise<never>((_resolve, reject) => {
    signal.addEventListener(
      'abort',
      () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError')),
      { once: true },
    );
  });
}

// 【補足】中断エラーかを判定する。ブラウザの DOMException と、name を 'AbortError' にした通常の Error の両方を対象にする。
function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError')
  );
}

// 【補足】エラーオブジェクトに _alreadyDispatched: true を付ける（Object.assign で元のオブジェクトを書き換える）。
// 上位の catch で dispatchActionError が再度呼ばれても、二重に通知しないための印。
function markNoticeDispatched(error: Error): Error {
  return Object.assign(error, {
    _alreadyDispatched: true as const,
  });
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

// 【補足】読み込みモード（load/resume/attach）を通知用の操作名に対応付ける。
function getSessionLoadNoticeOperation(
  mode: PendingSessionLoad['mode'],
): DaemonNoticeOperation {
  if (mode === 'resume') return 'resume_session';
  if (mode === 'attach') return 'attach_session';
  return 'load_session';
}
