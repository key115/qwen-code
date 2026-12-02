/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hosted-harness プロファイル（`qwen serve` をマネージドランタイムの実行ノードとして
// 動かすモード）における「1 ターン（ユーザー入力 1 件に対するエージェントの応答処理）」の実行本体。
//   - executeHostedTurn(): 1 ターンを実行する中核。モデル呼び出し（runHostedHarnessTextTurn）、
//     ワークスペースツール付きターン（HostedWorkspaceToolTurn）、ワークフロー起動、承認待ち・質問待ちの駐車、
//     ファイル履歴のコミット、終端レコード（turn_result）の書き込みまでを担う。
//     呼び出し元: 本ファイルの prompt ルートと startHostedRecoveredTurn()、wake-scheduler.ts（関数として
//     ../hosted-monitor-wake-turn.ts へ渡す経路を含む）。takeover-routes.ts は呼ばずに同様の処理を独自に持つ。
//   - startHostedRecoveredTurn(): セッション再ロード時に、中断されていたターンを再開する（session-open.ts から）。
//   - registerHostedPromptRoute(): HTTP ルート `POST /session/:id/prompt` を登録する
//     （packages/cli/src/serve/hosted-harness-session.ts から）。
// 状態の永続化はすべて session.managed（authority = イベントジャーナル、sink = チャットレコード、
// resources = 永続リソース）経由で行い、プロセスが落ちても別世代が続きから復旧できるようにしている。
import type { Part } from '@google/genai';
import { WorkflowStartCancelledError } from '@qwen-code/qwen-code-core/agents/runtime/workflow-runner.js';
import { convertToFunctionErrorResponse } from '@qwen-code/qwen-code-core/core/coreToolScheduler.js';
import { HTTP_MANAGED_SESSION_STORE_CONTRACT } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { managedCommandId } from '@qwen-code/qwen-code-core/managed-runtime/managed-command-id.js';
import type { ManagedInvocationObservation } from '@qwen-code/qwen-code-core/managed-runtime/managed-execution-diagnostics.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { ManagedHookActivationController } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-activation.js';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import {
  assertManagedSessionDurableRef,
  type ManagedSessionDurableRef,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import type { Application, Request, Response } from 'express';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { writeStderrLineSafe } from '../../utils/stdioHelpers.js';
import {
  type HostedActionParkRegistration,
  registerHostedActionPark,
} from '../hosted-action-parking.js';
import {
  HostedModelUnavailableError,
  readHostedAgentInstructions,
} from '../hosted-agent-definition.js';
import type { RestoredHostedApprovalContinuation } from '../hosted-approval-continuation.js';
import {
  createHostedLiveApprovalReader,
  type HostedApprovalSelection,
  hostedTurnApproval,
  parseHostedApprovalSelection,
  readHostedTurnApprovalSelection,
} from '../hosted-approval-selection.js';
import {
  commitHostedFileHistory,
  dropPendingHostedFileHistoryTurn,
  HOSTED_UUID,
  readHostedFileHistory,
} from '../hosted-file-history.js';
import type { HostedHarnessInstance } from '../hosted-harness-instance.js';
import {
  HostedImageInputUnsupportedError,
  HostedModelApiError,
  HostedModelRoundLimitError,
  hostedToolOutputBudget,
  runHostedHarnessTextTurn,
} from '../hosted-harness-model.js';
import {
  HOSTED_ATTACHMENT_INPUT_BYTES,
  parseHostedInput,
  readHostedInput,
} from '../hosted-input.js';
import { HostedMcpConnectionQuotaError } from '../hosted-mcp-session.js';
import { hasPlanModeBlock, inputBodyText } from '../hosted-member-chain.js';
import {
  createHostedModelRequest,
  type HostedModelRequest,
  publishHostedModelRequest,
} from '../hosted-model-recovery.js';
import {
  type HostedModelSelection,
  parseHostedModelSelection,
  readHostedTurnModelSelection,
} from '../hosted-model-selection.js';
import { monitorWakeNeedsRecovery } from '../hosted-monitor-wake-turn.js';
import {
  acquireHostedQuestionRuntime,
  questionWaitDefinitionAdmitted,
  waitForHostedQuestion,
} from '../hosted-question-wait.js';
import { HostedRecoveryQuiescingError } from '../hosted-runtime-recovery.js';
import { HostedTextDeltaStream } from '../hosted-text-deltas.js';
import {
  endHostedAction,
  hostedActionAllowed,
  hostedActionDenied,
  hostedLiveApprovalPoll,
  readHostedActionOptions,
} from '../hosted-tool-approval.js';
import { oweHostedTurnCleanup } from '../hosted-turn-cleanup.js';
import {
  isExcludedHostedRecord,
  normalizeHostedTurnRecords,
} from '../hosted-turn-history.js';
import { readHostedQuestionDecision } from '../hosted-user-question.js';
import { isHostedWakeContinuationId } from '../hosted-wake-continuation.js';
import {
  type HostedWorkflowLaunch,
  parseHostedWorkflowLaunchBlock,
  runHostedWorkflowTurn,
  workflowLaunchSummaryText,
} from '../hosted-workflow-turn.js';
import {
  HostedWorkspaceBroker,
  type HostedWorkspaceBrokerOptions,
} from '../hosted-workspace-broker.js';
import {
  HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE,
  HOSTED_WORKSPACE_EXTERNAL_SHELL_PROFILE,
} from '../hosted-workspace-profiles.js';
import {
  type HostedApprovalTurnOptions,
  HostedToolRecoveryRequiredError,
  type HostedWorkspaceContextSlot,
  HostedWorkspaceToolTurn,
  isRetryableWorkspaceAcquisition,
} from '../hosted-workspace-tool-turn.js';
import { extensionAgentsOf } from './configuration-routes.js';
import { startHostedEventIngest } from './event-ingest.js';
import { childAgentsOf, stopPublicChildSource } from './interaction-routes.js';
import { compressionBusy, noteSessionActivity } from './lifecycle-routes.js';
import {
  blockOnTurnRecovery,
  blockRecovery,
  type HostedRuntimeOwnership,
  liftRecoveryBlock,
  retainHostedCleanupHolds,
  retryHostedCleanup,
} from './runtime-ownership.js';
import {
  describeManagedError,
  error,
  hostedTurnBusyReason,
  identity,
  namedStoreFailure,
  object,
  record,
} from './session-http.js';
import type { HostedSession, HostedSuspensionStats } from './session-state.js';
import {
  parkNeedsNoRuntimeSettlement,
  settleCancelledHarnessTurn,
  settleCancelledHookTurn,
} from './turn-cancellation.js';
import {
  acceptedInputSequence,
  hasPendingWakePark,
  readHostedClassifierUserText,
  unansweredPrompts,
  unsettledInputs,
} from './wake-recovery.js';

// 【補足】prompt リクエストの digest（`sha256:` + 16 進 64 桁）の形式チェック用正規表現。
const DIGEST = /^sha256:[0-9a-f]{64}$/u;

/**
 * The prompt deadline timer and the cancel route abort the same controller,
 * so the deadline aborts with a distinguishing reason; settlement reads it
 * back to keep an expiry from being recorded as a user cancellation.
 *
 * 日本語
 * プロンプトの期限タイマーとキャンセルルートは同じ AbortController を中断するので、期限切れは
 * 区別用の理由（reason）付きで中断する。決着処理はそれを読み戻し、期限切れが
 * ユーザーキャンセルとして記録されないようにする。
 * 【補足】Error インスタンスの同一性（===）で判定するため、モジュール内で 1 つだけ作る番兵値（sentinel）。
 */
const HOSTED_TURN_DEADLINE = new Error(
  'The Hosted Harness Turn deadline expired.',
);

/**
 * One prompt-gate Hook reconcile pass gets the grace a single broker poll
 * gets: each status round-trip is itself bounded by the broker's fetch
 * timeout, and a stalled Runtime must not multiply that bound by every
 * pending record while the route waits.
 *
 * 日本語
 * プロンプト受付ゲートでの Hook 調停（reconcile）1 パスには、ブローカーのポーリング 1 回と同じ猶予を与える：
 * 各ステータス往復自体がブローカーの fetch タイムアウトで上限付けされており、停止した Runtime が、
 * ルートの待機中に保留レコードの件数分だけその上限を掛け算で膨らませてはならない。
 */
const HOSTED_HOOK_RECONCILE_BUDGET_MS = 30_000;

/**
 * The terminal classification of a turn whose runner threw. A deadline
 * expiry is an attributable failure, never a cancellation.
 *
 * 日本語
 * ランナーが例外を投げたターンの終端分類。期限切れは原因を特定できる失敗（error）であり、決してキャンセルではない。
 * 【補足】中断されていなければ error、期限切れ番兵による中断なら error/deadline_exceeded、
 * それ以外の中断（ユーザーキャンセル）なら cancelled を返す。
 */
function settledTurnOutcome(abort: AbortController): {
  state: 'cancelled' | 'error';
  stopReason: string;
} {
  if (!abort.signal.aborted) return { state: 'error', stopReason: 'error' };
  return abort.signal.reason === HOSTED_TURN_DEADLINE
    ? { state: 'error', stopReason: 'deadline_exceeded' }
    : { state: 'cancelled', stopReason: 'cancelled' };
}

// 【補足】このターンで使うツール承認（approval）設定を組み立てる。承認機能が無効なら undefined。
// live（特定のワークスペースツールプロファイルかつ lineage を持たないルートセッション）の場合は、
// ターン中も外部ストアから最新の承認モード選択を読み直す readSettings を付ける。
// `...(cond ? {...} : {})` はスプレッド構文による条件付きプロパティ追加（Java には無い書き方）。
// 呼び出し元: 本ファイルの executeHostedTurn()、takeover-routes.ts。
export async function hostedApprovalForTurn(
  session: HostedSession,
  promptId: string,
): Promise<HostedApprovalTurnOptions | undefined> {
  if (!session.approval) return undefined;
  const live =
    session.stores &&
    !session.definition?.['lineage'] &&
    [
      'hosted-workspace-files/1',
      'hosted-workspace-shell/1',
      'hosted-workspace-shell/3',
      'hosted-workspace-shell/4',
      'hosted-workspace-files/3',
      HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE,
      HOSTED_WORKSPACE_EXTERNAL_SHELL_PROFILE,
      'hosted-workspace-files/4',
    ].includes(session.toolProfile ?? '');
  const admission = await readHostedTurnApprovalSelection(
    session.managed,
    promptId,
    live ? () => session.stores!.approvalSelection() : undefined,
  );
  const settings = (await hostedTurnApproval(
    session.managed,
    promptId,
    session.approval,
    admission,
  ))!;
  return {
    settings,
    waiters: session.waiters,
    isBlocked: () => session.blocked,
    ...(live
      ? {
          readSettings: createHostedLiveApprovalReader(
            settings,
            admission,
            () => session.stores!.approvalSelection(),
          ),
        }
      : {}),
  };
}

/**
 * H4e-b3 decisions 5/9: whether this run's first committed input carried
 * an unescaped `plan-mode="required"` preamble. Only a Session with a
 * lineage has a composed first input to read; a root Session's user
 * prompt never makes one. The body's route shape is the `/prompt`
 * array-of-parts, while funnel-written inputs carry a bare `{text}`.
 *
 * 日本語
 * H4e-b3 の決定 5/9：このランで最初にコミットされた入力が、エスケープされていない
 * `plan-mode="required"` の前置き（preamble）を持っていたかどうか。合成された最初の入力を読めるのは
 * lineage（親子関係）を持つセッションだけで、ルートセッションのユーザープロンプトはそれを作らない。
 * 本文のルート形式は `/prompt` の parts 配列だが、ファネル（funnel）経由で書かれた入力は素の `{text}` を持つ。
 */
async function hostedFirstInputPlanMode(
  managed: ManagedSession,
): Promise<boolean> {
  const first = managed.authority
    .readEvents({ afterSequence: 0 })
    .find((event) => event.kind === 'input.accepted');
  if (first === undefined) return false;
  const ref = assertManagedSessionDurableRef(
    first.payload['contentRef'],
    'member first input',
  );
  const body = JSON.parse(
    (await managed.resources.read(ref)).toString('utf8'),
  ) as unknown;
  const text = inputBodyText(body);
  return text !== undefined && hasPlanModeBlock(text);
}

/**
 * H4e-b3a review finding: a member Session's plan mode settles only once
 * its first input is durable — at Session create it has none committed
 * yet, so the flag is answered lazily on every turn construction until a
 * positive answer is cached. A root prompt never arms it.
 *
 * 日本語
 * H4e-b3a のレビュー指摘：メンバー（チームの子）セッションのプランモードは、最初の入力が永続化されて
 * 初めて確定する — セッション作成時点ではまだ何もコミットされていないので、肯定の答えがキャッシュされるまで
 * ターンを構築するたびに遅延評価で答える。ルートのプロンプトがこれを有効にすることはない。
 * 【補足】true は session.memberPlanMode にキャッシュされるが、false はキャッシュしない（後で true に変わり得るため）。
 */
export async function ensureMemberPlanMode(
  session: HostedSession,
): Promise<boolean> {
  if (session.memberPlanMode === true || session.toolProfile === undefined)
    return session.memberPlanMode === true;
  const lineage = object(session.definition?.['lineage']);
  if (
    typeof lineage?.['parentSessionId'] !== 'string' ||
    typeof lineage['parentChildRunId'] !== 'string'
  )
    return false;
  const planMode = await hostedFirstInputPlanMode(session.managed);
  if (planMode) session.memberPlanMode = true;
  return planMode;
}

// A resumed Turn restarts from this text, so an Action park refuses a Turn
// without it exactly as the recovery arms do. A hosted-harness input that
// carries only attachments restarts from empty text, as its live Turn ran:
// executeHostedTurn reads the attachments back from the input itself.
// 日本語
// 再開されたターンはこのテキストから再スタートするので、アクションの駐車（Action park）は、
// リカバリー分岐と同様に、このテキストを持たないターンを拒否する。添付だけを持つ hosted-harness 入力は、
// 生きていたターンと同じく空テキストから再スタートする：executeHostedTurn が入力自身から添付を読み戻す。
// 【補足】戻り値: テキストがあればそれ、添付のみなら ''、どちらも無ければ undefined（＝再開不可）。
export async function hostedOriginalPromptText(
  managed: ManagedSession,
  promptId: string,
): Promise<string | undefined> {
  const user = (await managed.sink.project()).find(
    (item) => item.type === 'user' && item.daemonPromptId === promptId,
  );
  const text = user?.message?.parts
    ?.flatMap((part) => (typeof part.text === 'string' ? [part.text] : []))
    .join('\n');
  if (text) return text;
  return (await readHostedInput(managed, promptId, '')).attachments.length
    ? ''
    : undefined;
}

// 【補足】セッション再ロード（session-open.ts）時に、未決着のターンを再開する。
// 1. ジャーナルの input.accepted から期限（deadline）を、cancel.requested からキャンセル済みかを読み取る。
// 2. 期限タイマーを設定（unref() でタイマーがプロセス終了を妨げないようにする）。キャンセル済みなら即中断。
// 3. session.active を立てて executeHostedTurn() をバックグラウンドで実行する。
// 4. ready Promise は「ワークスペース所有権の獲得などが済み、再開準備ができた」時点で解決される
//    （onResumeReady コールバック）。このため呼び出し側には準備完了まで待たせ、ターン完了までは待たせない。
// `let resolveReady!: ...` の `!` は「確定代入アサーション」。Promise コンストラクタ内で代入されることを
// コンパイラに伝えるための TypeScript 構文。
export async function startHostedRecoveredTurn(
  session: HostedSession,
  sessionId: string,
  cwd: string,
  resume: { promptId: string; text: string; parts: Part[] },
  brokerOptions: HostedWorkspaceBrokerOptions | undefined,
  resumeApproval?: RestoredHostedApprovalContinuation,
  resumeModel?: HostedModelRequest,
  cancellationTakeover = false,
): Promise<void> {
  if (session.poolAccepting?.() === false)
    throw new HostedRecoveryQuiescingError('The Harness is quiescing.');
  const abort = new AbortController();
  const accepted = session.managed.authority
    .eventsInSequenceRange(1, session.managed.authority.committedSequence)
    .find(
      (event) =>
        event.kind === 'input.accepted' &&
        event.payload['turnId'] === resume.promptId,
    );
  const deadline = accepted?.payload['deadline'];
  const cancelled =
    cancellationTakeover ||
    session.managed.authority
      .eventsInSequenceRange(1, session.managed.authority.committedSequence)
      .some(
        (event) =>
          event.kind === 'cancel.requested' &&
          object(event.payload['target'])?.['turnId'] === resume.promptId,
      );
  const timer =
    !cancelled && typeof deadline === 'number'
      ? setTimeout(
          () => abort.abort(HOSTED_TURN_DEADLINE),
          Math.max(0, deadline - Date.now()),
        )
      : undefined;
  timer?.unref();
  session.deadlineTimer = timer;
  if (cancelled) {
    await stopPublicChildSource(session, resume.promptId);
    abort.abort();
  } else if (typeof deadline === 'number' && deadline <= Date.now())
    abort.abort(HOSTED_TURN_DEADLINE);
  session.active = {
    promptId: resume.promptId,
    digest: '',
    abort,
  };
  let resolveReady!: () => void;
  let rejectReady!: (cause: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  // The record reaches this callback even when its own commit later dies,
  // so the turn's already-computed stopReason outlives the raw cause —
  // an armed write latch reports that only as ManagedSessionWritesStoppedError.
  // 日本語
  // レコードは、そのコミット自体が後で失敗しても、このコールバックには届く。そのため、ターンが計算済みの
  // stopReason は元の原因より長く生き残る — 書き込みラッチが作動した後は、原因は
  // ManagedSessionWritesStoppedError としてしか報告されないからである。
  let turnResult: ChatRecord | undefined;
  const resumed = executeHostedTurn(
    session,
    sessionId,
    cwd,
    resume.promptId,
    resume.text,
    abort,
    brokerOptions,
    resumeApproval || resumeModel ? undefined : resume.parts,
    (result) => {
      turnResult = result;
    },
    resolveReady,
    resumeApproval,
    resumeModel,
  );
  // Do not attach a Session whose original continuation cannot acquire
  // Workspace ownership. The caller can retry load without losing it.
  // 日本語
  // 元の継続がワークスペース所有権を獲得できないセッションは接続しない。呼び出し側はそれを失わずにロードを再試行できる。
  void resumed.catch(rejectReady);
  void resumed
    .catch((cause: unknown) => {
      // The automatic bare-load recovery drives the turn entirely inside
      // this helper — without routing through the prompt-route or
      // manual-continue fallbacks that already keep the named store
      // failure. Classify the original cause here too; when a terminal
      // write died on the armed write latch the cause only reads back as
      // ManagedSessionWritesStoppedError, so fall back to the stopReason
      // the turn already computed, exactly as the prompt route does
      // (#13800; memory only, never a persisted terminal claim).
      // 日本語
      // 自動の素ロード（bare-load）リカバリーは、このヘルパー内だけでターンを駆動する — 名前付きストア障害を
      // 既に保持している prompt ルートや手動 continue のフォールバックを経由しない。そのため、ここでも元の原因を
      // 分類する。終端書き込みが作動済みの書き込みラッチで失敗した場合、原因は ManagedSessionWritesStoppedError と
      // しか読み戻せないので、prompt ルートとまったく同じく、ターンが既に計算した stopReason にフォールバックする
      // （#13800。メモリー上のみで、永続化された終端の主張には決してしない）。
      const storeFailure = namedStoreFailure(cause);
      const recordedStopReason = (
        turnResult?.systemPayload as { stopReason?: unknown } | undefined
      )?.['stopReason'];
      blockRecovery(
        session,
        storeFailure ??
          (recordedStopReason === 'managed_session_store_unavailable'
            ? 'managed_session_store_unavailable'
            : undefined),
      );
      writeStderrLineSafe(
        'qwen serve: Hosted Harness recovery remained blocked: ' +
          describeManagedError(cause),
      );
    })
    .finally(() => {
      if (timer) clearTimeout(timer);
      if (session.deadlineTimer === timer) session.deadlineTimer = undefined;
      session.active = undefined;
      noteSessionActivity(session);
    });
  await ready;
  liftRecoveryBlock(session);
}

// E2E fault injection only (QWEN_E2E_CRASH_BEFORE_ASSISTANT_COMMIT=<sessionId>, set
// by the packaged finished-before-commit arm on the generation that must crash):
// once the main model stream's Finished marker is durable but before the assistant
// output commits, hold the turn so the runner can SIGKILL this generation inside
// that window. The next generation must reissue the saved request rather than
// compensate an already-committed terminal. The flag is never set in production.
// 日本語
// E2E 障害注入専用（QWEN_E2E_CRASH_BEFORE_ASSISTANT_COMMIT=<sessionId>。パッケージ版の
// finished-before-commit 分岐が、クラッシュさせるべき世代に設定する）：メインのモデルストリームの
// Finished マーカーが永続化された後、assistant 出力がコミットされる前にターンを保留し、ランナーが
// その窓の中でこの世代を SIGKILL できるようにする。次の世代は、既にコミットされた終端を補償するのではなく、
// 保存されたリクエストを再発行しなければならない。本番環境でこのフラグが設定されることはない。
const crashBeforeCommitSession =
  process.env['QWEN_E2E_CRASH_BEFORE_ASSISTANT_COMMIT'];

let crashBeforeCommitFired = false;

// 【補足】1 ターンを実行して終端レコード（turn_result の ChatRecord）を返す、このファイルの中核関数。
// 再開系の引数で動作モードが変わる:
//   - 通常の新規ターン: resume* がすべて undefined。ユーザー入力レコードを書いてからモデルを呼ぶ。
//   - resumeFromToolResults: ツール結果がコミット済みの状態から、モデル呼び出しを再開する。
//   - resumeApproval: 承認待ち（または質問待ち）で駐車していたターンを、待ちの解決後に再開する。
//   - resumeModel: 保存済みのモデルリクエスト（クラッシュ前に発行済み）を再発行する。
//   - workflowLaunch: モデルではなくワークフローランナーでターンを実行する。
// 大まかな流れ:
//   1. 再開前処理（resumeModel なら放棄された model.attempt を abandoned として記録、
//      resumeApproval なら承認待ちを再度待機し、期限切れ/キャンセルならエラー応答を書いて cancelled で決着）。
//   2. ManagedHookActivationController.runTurn() → harness.run() の中で、履歴の投影・入力レコードの書き込み・
//      ツールターン（HostedWorkspaceToolTurn）の構築を行い、runHostedHarnessTextTurn() でモデルを駆動する。
//   3. 例外を stopReason に分類（deadline_exceeded / model_unavailable / image_input_unsupported など）。
//   4. turn_result を書き込み、ツールターンのクリーンアップ・子エージェント結果の消費を行う。
// onTurnResult は終端レコードを書き込む直前に、onResumeReady は再開準備ができた時点で呼ばれるコールバック。
export async function executeHostedTurn(
  session: HostedSession,
  sessionId: string,
  cwd: string,
  promptId: string,
  text: string,
  abort: AbortController,
  brokerOptions: HostedWorkspaceBrokerOptions | undefined,
  resumeFromToolResults?: Part[],
  onTurnResult?: (result: ChatRecord) => void,
  onResumeReady?: () => void,
  resumeApproval?: RestoredHostedApprovalContinuation,
  resumeModel?: HostedModelRequest,
  workflowLaunch?: HostedWorkflowLaunch,
): Promise<ChatRecord> {
  const authority = session.managed.authority;
  const promptInput = workflowLaunch
    ? { text, parts: [{ text }], attachments: [] }
    : await readHostedInput(session.managed, promptId, text);
  const harness = createManagedHarnessHandle(session.managed);
  let questionRecoveryBroker: HostedWorkspaceBroker | undefined;
  // 【補足】保存済みモデルリクエストの再発行: 前世代がストリームした途中テキストを撤回し、
  // started のまま残っていた最後のメイン model.attempt を abandoned として追記してから再実行する。
  if (resumeModel) {
    await harness.adoptPreparedContinuation(promptId, true);
    session.workspaceContext = resumeModel.workspaceContext ?? undefined;
    await new HostedTextDeltaStream(session.managed, promptId).retractOriginal(
      resumeModel.messageId,
      resumeModel,
    );
    const attempt = authority
      .eventsInSequenceRange(1, authority.committedSequence)
      .findLast(
        (event) =>
          event.kind === 'model.attempt' &&
          typeof event.payload['attemptId'] === 'string' &&
          event.payload['attemptId'].startsWith(`${promptId}:main:`),
      );
    if (attempt?.payload['state'] === 'started') {
      const activation = session.managed.activation;
      const commandId = managedCommandId(
        `${attempt.payload['attemptId']}:abandoned`,
      );
      await authority.appendExecutionEvent(
        {
          operation: 'hostedModelAttempt',
          commandId,
          sessionKey: authority.sessionHeader.sessionKey,
          contentDigest: (
            attempt.payload['routeRef'] as unknown as ManagedSessionDurableRef
          ).digest,
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: commandId,
          sessionKey: authority.sessionHeader.sessionKey,
          kind: 'model.attempt',
          occurredAt: Date.now(),
          subject: {
            type: 'activation',
            scopeId: activation.activationId,
            ...activation,
          },
          payload: { ...attempt.payload, state: 'abandoned' },
        }),
        { class: 'harness', activation },
      );
    }
  }
  // 【補足】承認/質問待ちからの再開。plan.runtime.provisionerKind がある場合は質問待ち（ユーザーへの質問ツール）で、
  // 元のワークスペースランタイムに再接続するためのブローカーを用意する。条件を満たさなければ
  // HostedToolRecoveryRequiredError（＝自動再開できない、手動リカバリーが必要）を投げる。
  if (resumeApproval) {
    const plan = resumeApproval.plan;
    if (plan.runtime?.provisionerKind) {
      if (
        !brokerOptions ||
        session.mcp ||
        session.hooks ||
        session.foregroundOnly ||
        (await ensureMemberPlanMode(session)) ||
        !questionWaitDefinitionAdmitted(
          session.definition,
          session.childDepth ?? 0,
        )
      )
        throw new HostedToolRecoveryRequiredError(
          'Original question Session is not qualified.',
        );
      questionRecoveryBroker = new HostedWorkspaceBroker(
        brokerOptions,
        authority.sessionHeader.sessionKey,
        plan.runtime.runtimeSessionId,
      );
      questionRecoveryBroker.runtime = {
        bindingId: plan.runtime.bindingId,
        generation: plan.runtime.generation,
        workspaceGeneration: plan.runtime.workspaceGeneration,
      };
    }
    // 【補足】承認段階: 駐車登録（registerHostedActionPark）をしてから、回答・期限切れ・中断のいずれかまで待つ。
    // 待ち終了後、まだ requested なら cancelled/expired で閉じ、判定（許可/拒否）を plan.calls の
    // 該当呼び出しの refusal に反映して resumeApproval を作り直す。
    if (plan.stage === 'approval') {
      const actionId = plan.actionId!;
      const original = authority.action(actionId)!;
      const options = await readHostedActionOptions(session.managed, original);
      let parkRegistration: HostedActionParkRegistration | undefined;
      try {
        const liveApproval =
          options.toolName !== 'exit_plan_mode' &&
          !options.requiresHumanDecision
            ? await hostedApprovalForTurn(session, promptId)
            : undefined;
        parkRegistration =
          options.continuationRef !== undefined
            ? {
                promptId,
                options,
                settings: liveApproval?.settings,
                livePoll:
                  liveApproval !== undefined &&
                  liveApproval.readSettings !== undefined,
                globProfile: false,
                freeze: () => session.waiters.park(actionId),
              }
            : undefined;
        if (parkRegistration)
          registerHostedActionPark(session.managed, parkRegistration);
        onResumeReady?.();
        if (
          plan.runtime &&
          questionRecoveryBroker &&
          original.state === 'requested' &&
          !abort.signal.aborted &&
          Date.now() < options.expiresAt
        ) {
          const history = await readHostedFileHistory(session.managed);
          if (history?.pendingTurn || history?.pendingUndo)
            throw new Error('Question file history is still owed.');
          await oweHostedTurnCleanup(
            session.managed,
            promptId,
            questionRecoveryBroker,
          );
          const acquired = await acquireHostedQuestionRuntime(
            questionRecoveryBroker,
            plan.runtime,
            abort.signal,
            options.expiresAt,
          );
          if (acquired)
            await waitForHostedQuestion({
              session: session.managed,
              broker: questionRecoveryBroker,
              brokerOptions: brokerOptions!,
              waiters: session.waiters,
              requestId: actionId,
              expiresAt: options.expiresAt,
              signal: abort.signal,
              registerFreeze: (freeze) => {
                if (parkRegistration) parkRegistration.freeze = freeze;
              },
            });
        } else
          await session.waiters.wait(
            actionId,
            options.expiresAt,
            abort.signal,
            () =>
              authority.action(actionId)?.state !== 'requested' ||
              authority.writesStopped,
            liveApproval?.readSettings
              ? hostedLiveApprovalPoll(
                  session.managed,
                  session.waiters,
                  options,
                  liveApproval.readSettings,
                  abort.signal,
                  false,
                  liveApproval.isBlocked,
                )
              : undefined,
          );
      } catch (cause) {
        throw new HostedToolRecoveryRequiredError(cause);
      } finally {
        if (parkRegistration)
          registerHostedActionPark(session.managed, undefined);
      }
      if (authority.action(actionId)?.state === 'requested')
        await endHostedAction(
          session.managed,
          actionId,
          abort.signal.aborted ? 'cancelled' : 'expired',
        );
      const action = authority.action(actionId)!;
      await harness.resolveDurableWait();
      if (action.state === 'decided' && options.v === 4)
        await readHostedQuestionDecision(session.managed, action, options);
      if (
        action.state === 'decided' &&
        options.v !== 4 &&
        !hostedActionAllowed(action, options.policyRevision) &&
        !hostedActionDenied(action, options.policyRevision)
      )
        throw new HostedToolRecoveryRequiredError(
          'Unknown original approval verdict.',
        );
      const calls = plan.calls.map((item, index) =>
        index === plan.approvalOrdinal
          ? {
              ...item,
              refusal:
                (options.v === 4 && action.state === 'decided') ||
                hostedActionAllowed(action, options.policyRevision)
                  ? null
                  : 'Original approval denied the call.',
            }
          : item,
      );
      resumeApproval = { ...resumeApproval, plan: { ...plan, calls } };
    }
    const expired = plan.calls.some(
      (item) =>
        item.actionId && authority.action(item.actionId)?.state === 'expired',
    );
    const cancelled = plan.calls.some(
      (item) =>
        item.actionId && authority.action(item.actionId)?.state === 'cancelled',
    );
    // 【補足】中断・期限切れ・キャンセルのいずれかなら、モデルを再開せずに終わらせる:
    // 未応答の呼び出しにエラー応答を書き、settleCancelledHarnessTurn() で cancelled 終端を書き、その終端を返す。
    if (abort.signal.aborted || expired || cancelled) {
      if (!(await parkNeedsNoRuntimeSettlement(session.managed)))
        throw new HostedToolRecoveryRequiredError(
          'Original cancellation still owes Runtime outcomes.',
        );
      const fileHistory = await readHostedFileHistory(session.managed);
      if (fileHistory?.pendingUndo)
        throw new HostedToolRecoveryRequiredError(
          'Original file history undo is still owed.',
        );
      if (fileHistory?.pendingTurn === promptId)
        await commitHostedFileHistory(session.managed, {
          ...fileHistory,
          pendingTurn: null,
          pendingMessageId: undefined,
        });
      const answered = new Set(
        (await session.managed.sink.project())
          .filter(
            (item) =>
              item.type === 'tool_result' && item.daemonPromptId === promptId,
          )
          .flatMap(
            (item) =>
              item.message?.parts?.flatMap((part) =>
                part.functionResponse?.id ? [part.functionResponse.id] : [],
              ) ?? [],
          ),
      );
      const results = plan.calls.flatMap((item) =>
        answered.has(item.call.callId)
          ? []
          : convertToFunctionErrorResponse(
              item.call.name,
              item.call.callId,
              [],
              expired
                ? 'Original approval expired.'
                : 'Original Turn was cancelled.',
            ),
      );
      if (results.length)
        await session.managed.sink.write(
          record(session, sessionId, 'tool_result', plan.batchId, {
            daemonPromptId: promptId,
            model: plan.model,
            message: { role: 'user', parts: results },
          }),
        );
      await settleCancelledHarnessTurn(
        session.managed,
        session,
        sessionId,
        promptId,
      );
      const terminal = (await session.managed.sink.project()).findLast(
        (item) =>
          item.subtype === 'turn_result' &&
          object(item.systemPayload)?.['promptId'] === promptId,
      )!;
      if (brokerOptions) await retryHostedCleanup(session, brokerOptions);
      onResumeReady?.();
      return terminal;
    }
    await harness.adoptPreparedContinuation(promptId);
  }
  let turnResult: ChatRecord | undefined;
  let toolTurn: HostedWorkspaceToolTurn | undefined;
  // 【補足】ここからがターン本体。runTurn() はセッションのモデル枠（model slot）をこのターンの間だけ排他的に
  // 確保して Hook 用のモデルスコープを渡し、harness.run() は実行可能なチェックポイントを確保したうえで
  // 中の処理をちょうど 1 回だけ実行する（packages/core/src/managed-runtime/ 参照）。
  // history は「モデルに渡す過去の会話」。ツールプロファイル付きセッションでは、決着済みターンのレコード
  // （と再開中のこのターン自身のレコード）だけに絞り、未応答プロンプトのレコードは除外する。
  const running = new ManagedHookActivationController(session.managed).runTurn(
    promptId,
    async (modelScope) =>
      harness.run(async () => {
        const projected = await session.managed.sink.project();
        const rawModelRecords =
          await session.managed.sink.projectModelRecords();
        const unanswered = unansweredPrompts(session, projected);
        const modelRecords = normalizeHostedTurnRecords(
          rawModelRecords,
          unanswered,
        );
        const settledPrompts = new Set(
          authority
            .eventsInSequenceRange(1, authority.committedSequence)
            .filter((event) => event.kind === 'turn.settled')
            .map((event) => event.payload['turnId']),
        );
        const history = (
          session.toolProfile
            ? modelRecords.filter(
                (entry) =>
                  entry.type === 'system' ||
                  settledPrompts.has(entry.daemonPromptId) ||
                  ((resumeFromToolResults || resumeApproval || resumeModel) &&
                    entry.daemonPromptId === promptId),
              )
            : modelRecords
        ).filter((entry) => !isExcludedHostedRecord(entry, unanswered));
        // 【補足】parentUuid はチャットレコードの連結リスト（親 uuid）を辿るためのカーソル。書き込むたびに進める。
        // 新規ターンでは最初に入力レコードを書く（ウェイク継続なら user ではなく system/turn_attempt）。
        // ストアにキュー済みのユーザーメッセージがあれば、その id:revision を uuid にして重複を防ぐ。
        let parentUuid = projected.at(-1)?.uuid ?? null;
        if (!resumeFromToolResults && !resumeApproval && !resumeModel) {
          const continuation = isHostedWakeContinuationId(promptId);
          const inputRecord = record(
            session,
            sessionId,
            continuation ? 'system' : 'user',
            parentUuid,
            {
              daemonPromptId: promptId,
              ...(continuation
                ? { subtype: 'turn_attempt' }
                : { message: { role: 'user', parts: promptInput.parts } }),
            },
          );
          const initialQueued = await session.stores?.claimUserMessages(
            promptId,
            true,
          );
          if (initialQueued?.length)
            inputRecord.uuid = `${initialQueued[0].id}:${initialQueued[0].revision}`;
          await session.managed.sink.write(inputRecord);
          parentUuid = inputRecord.uuid;
        }
        const messageRecord = (
          type: 'assistant' | 'tool_result',
          parts: Part[],
          model: string,
          identity?: Pick<
            ChatRecord,
            'uuid' | 'timestamp' | 'clientInitiatedSkills'
          >,
        ) =>
          record(session, sessionId, type, parentUuid, {
            daemonPromptId: promptId,
            model,
            message: { role: type === 'assistant' ? 'model' : 'user', parts },
            ...identity,
          });
        const deltas = new HostedTextDeltaStream(session.managed, promptId);
        // 【補足】commit: assistant / tool_result メッセージをシンクに書き込み parentUuid を進める。
        // assistant の場合、ストリーミング（テキスト差分配信）で使った messageId を uuid に引き継ぎ、
        // クライアント側で途中表示と確定メッセージが同一だと分かるようにする。
        const commit = async (
          type: 'assistant' | 'tool_result',
          parts: Part[],
          model: string,
          identity?: Pick<
            ChatRecord,
            'uuid' | 'timestamp' | 'clientInitiatedSkills'
          >,
          diagnostics?: readonly ManagedInvocationObservation[],
        ) => {
          const message = messageRecord(type, parts, model, identity);
          if (type === 'assistant' && deltas) {
            const streamed = deltas.takeMessageId();
            if (streamed !== undefined) message.uuid = streamed;
          }
          await session.managed.sink.write(message, diagnostics);
          parentUuid = message.uuid;
          return message.uuid;
        };
        const workspaceContext: HostedWorkspaceContextSlot = {
          read: () => session.workspaceContext,
          write: (context) => {
            session.workspaceContext = context;
          },
          invalidate: () => {
            session.workspaceContext = undefined;
          },
        };
        // #13803: a workflow Turn owns no tool turn — its work is the
        // runner's own dispatch, and the Session's broker-backed tool
        // surface belongs to model turns.
        // 日本語
        // #13803：ワークフローのターンはツールターンを持たない — その作業はランナー自身のディスパッチであり、
        // セッションのブローカー連携ツール群はモデルターンのものである。
        // 【補足】ツールターンはツールプロファイル＋ブローカー設定がある場合か、メモリー機能がある場合に作る。
        // 第 6 引数のラムダは「そのメッセージがインラインリソース上限に収まるか」の判定関数。
        toolTurn =
          workflowLaunch === undefined &&
          ((session.toolProfile && brokerOptions) || session.memory)
            ? new HostedWorkspaceToolTurn(
                brokerOptions,
                session.managed,
                harness,
                promptId,
                commit,
                (type, parts, model) =>
                  Buffer.byteLength(
                    JSON.stringify(messageRecord(type, parts, model)),
                  ) <=
                  HTTP_MANAGED_SESSION_STORE_CONTRACT.maxInlineResourceBytes,
                session.publication,
                session.shell,
                await hostedApprovalForTurn(session, promptId),
                {
                  recoveryBroker: questionRecoveryBroker,
                  memory: session.memory,
                  memoryOnly: !session.toolProfile,
                  mcp: session.mcp,
                  clientFiles: session.clientFiles,
                  hooks: session.hooks,
                  skills: session.skills,
                  extensionConfig: session.extensionBundle
                    ? {
                        revision: session.extensionBundle.configRevision,
                        packages: session.extensionBundle.packages,
                      }
                    : undefined,
                  extensionAgents: extensionAgentsOf(session),
                  allowedToolNames: session.extensionAgentTools,
                  profile: session.toolProfile,
                  foregroundOnly: session.foregroundOnly,
                  context: workspaceContext,
                  childRuns: session.childRuns,
                  monitors: session.monitors,
                  loops: session.loops,
                  crons: session.crons,
                  wakeKick: () => session.monitorWake?.kick(),
                  backgroundLane: session.backgroundLane,
                  childAgents: childAgentsOf(session),
                  childDepth: session.childDepth,
                  messages: session.messages,
                  teams: session.teams,
                  commands: session.commands,
                  memberPlanMode: await ensureMemberPlanMode(session),
                  publicPlanMode:
                    (
                      await readHostedTurnApprovalSelection(
                        session.managed,
                        promptId,
                      )
                    )?.planMode === true,
                },
              )
            : undefined;
        if (toolTurn && session.skills)
          toolTurn.setToolOutputBudget(hostedToolOutputBudget(session.cwd));
        // 【補足】再開モードごとの前処理: 承認再開なら保存済みのネイティブツールバッチを承認位置の次から実行し、
        // その結果を resumeFromToolResults として後続のモデル呼び出しに渡す。コミット済み結果からの再開なら
        // resumeCommittedResults() で状態を復元する。いずれも準備ができたら onResumeReady を呼ぶ。
        if (resumeApproval) {
          if (!toolTurn)
            throw new HostedToolRecoveryRequiredError(
              'Saved tool owner is unavailable.',
            );
          const authorization = await authority.harnessRunAuthorization();
          if (authorization.status !== 'runnable')
            throw new HostedToolRecoveryRequiredError(
              'Saved tool continuation is blocked.',
            );
          const parts = await toolTurn.resumeSavedNativeBatch(
            resumeApproval,
            resumeApproval.plan.approvalOrdinal + 1,
            abort.signal,
          );
          resumeFromToolResults = parts;
          onResumeReady?.();
        } else if (resumeFromToolResults || resumeModel?.pendingToolResults) {
          if (!toolTurn)
            throw new HostedToolRecoveryRequiredError(
              'Tool turn is unavailable.',
            );
          try {
            await toolTurn.resumeCommittedResults(abort.signal);
          } catch (cause) {
            if (isRetryableWorkspaceAcquisition(cause)) throw cause;
            if (cause instanceof HostedToolRecoveryRequiredError) throw cause;
            throw new HostedToolRecoveryRequiredError(cause);
          }
          onResumeReady?.();
        }
        if (resumeModel && !resumeModel.pendingToolResults) onResumeReady?.();
        let state: 'completed' | 'cancelled' | 'error' = 'completed';
        let stopReason = 'end_turn';
        // 【補足】モデル（またはワークフロー）の実行。runHostedHarnessTextTurn()（../hosted-harness-model.ts）が
        // LLM 呼び出し・ツール呼び出しループ・圧縮（compression）・ストリーミングを行う。ここでは
        // 永続化用のコールバック（commitCompression、userMessages、prepareModel など）を注入している。
        //   - userMessages: ターン途中に届いたユーザーメッセージを取り込み、記録する。
        //   - prepareModel: Hook が無い場合のみ、モデルリクエストのスナップショットを公開（永続化）し、
        //     クラッシュ後に同じリクエストを再発行（resumeModel）できるようにする。
        try {
          const result =
            workflowLaunch !== undefined
              ? await runHostedWorkflowTurn({
                  sessionId,
                  cwd,
                  launch: workflowLaunch,
                  signal: abort.signal,
                  agentDefinition: session.agentDefinition,
                  modelConfig: session.modelConfig,
                })
              : await runHostedHarnessTextTurn({
                  sessionId,
                  cwd,
                  history,
                  excludedPromptIds: unansweredPrompts(session, projected),
                  classifierUserText: () =>
                    readHostedClassifierUserText(session),
                  setLoopClassifier: (classify) => {
                    session.loopClassify = classify;
                  },
                  commitCompression: async (payload) => {
                    await session.managed.sink.write(
                      record(session, sessionId, 'system', null, {
                        subtype: 'chat_compression',
                        systemPayload: payload,
                      }),
                    );
                    // A compaction is fresh context: the next loop fire must
                    // re-deliver the full guidance, not a dangling reminder.
                    // 日本語
                    // 圧縮（compaction）後は新しいコンテキストなので、次のループ発火では宙に浮いたリマインダーではなく
                    // ガイダンス全体を再配信しなければならない。
                    session.loops?.resetResolverCache();
                  },
                  prompt: text,
                  attachmentParts: promptInput.attachments,
                  promptId,
                  ...(session.stores
                    ? {
                        userMessages: {
                          claim: async () =>
                            (
                              await session.stores!.claimUserMessages(promptId)
                            ).map((message) => ({
                              id: `${message.id}:${message.revision}`,
                              ...parseHostedInput(message.input),
                            })),
                          commit: async (id: string, parts: Part[]) => {
                            const message = record(
                              session,
                              sessionId,
                              'user',
                              parentUuid,
                              {
                                uuid: id,
                                daemonPromptId: promptId,
                                subtype: 'mid_turn_user_message',
                                message: { role: 'user', parts },
                              },
                            );
                            await session.managed.sink.write(message);
                            parentUuid = message.uuid;
                          },
                          commitAssistant: async (
                            parts: Part[],
                            model: string,
                          ) => {
                            await commit('assistant', parts, model);
                          },
                        },
                      }
                    : {}),
                  signal: abort.signal,
                  modelScope,
                  workspaceContext,
                  agentDefinition: session.agentDefinition,
                  modelConfig: session.modelConfig,
                  memory: session.memory,
                  userPrompt: authority
                    .eventsInSequenceRange(1, authority.committedSequence)
                    .some(
                      (event) =>
                        event.kind === 'input.accepted' &&
                        event.payload['inputId'] === promptId &&
                        event.payload['source'] === 'hosted-harness',
                    ),
                  publicChildModelRoute: session.publicChildModelRoute,
                  modelSelection: await readHostedTurnModelSelection(
                    session.managed,
                    promptId,
                  ),
                  extensionInstructions: session.extensionContext,
                  agentInstructions: await readHostedAgentInstructions(
                    session.agentDefinition,
                    session.managed.resources,
                  ),
                  skills: session.skills,
                  ...(session.hooks ? { hooks: session.hooks } : {}),
                  ...(toolTurn ? { toolTurn } : {}),
                  ...(resumeFromToolResults ? { resumeFromToolResults } : {}),
                  ...(resumeApproval
                    ? { initialRound: resumeApproval.plan.round + 1 }
                    : {}),
                  ...(resumeModel ? { resumeModel } : {}),
                  ...(!session.hooks
                    ? {
                        prepareModel: async (
                          prepared,
                          round,
                          pendingToolResults,
                          context,
                          captureUnsupported,
                        ) => {
                          if (captureUnsupported) return undefined;
                          const snapshot = createHostedModelRequest(
                            session.managed,
                            promptId,
                            prepared,
                            round,
                            pendingToolResults,
                            context,
                            session.streamOwner,
                          );
                          const ref = await publishHostedModelRequest(
                            session.managed,
                            snapshot,
                          );
                          deltas.bindMessageId(snapshot.messageId);
                          return ref;
                        },
                      }
                    : {}),
                  ...(deltas ? { textDeltas: deltas } : {}),
                });
          if (
            crashBeforeCommitSession === sessionId &&
            !crashBeforeCommitFired
          ) {
            // The stream's Finished marker is already durable (the model layer's
            // finally committed a usage-only output_committed); the assistant
            // message.committed below is not. Hold here so the runner crashes this
            // generation inside the B3a window and the next one must reissue. The
            // hold still observes the Turn's abort signal: a leaked flag must not
            // park a real Session uncancellably, so a cancel/deadline/daemon abort
            // rejects into the enclosing catch and settles the Turn instead.
            // 日本語
            // ストリームの Finished マーカーは既に永続化済み（モデル層の finally が usage のみの output_committed を
            // コミットした）が、下の assistant の message.committed はまだである。ここで保留し、ランナーが B3a の窓の中で
            // この世代をクラッシュさせ、次の世代が再発行しなければならない状況を作る。保留中もターンの中断シグナルは
            // 監視する：漏れたフラグが本物のセッションをキャンセル不能なまま駐車させてはならないので、
            // キャンセル/期限切れ/デーモンの中断は外側の catch へ reject され、ターンを決着させる。
            crashBeforeCommitFired = true;
            writeStderrLineSafe(
              `qwen serve: E2E holding finished turn before assistant commit for Session ${sessionId} prompt ${promptId}`,
            );
            await new Promise<never>((_resolve, reject) => {
              const release = (): void =>
                reject(abort.signal.reason ?? new Error('aborted'));
              if (abort.signal.aborted) release();
              else
                abort.signal.addEventListener('abort', release, { once: true });
            });
          }
          await commit(
            'assistant',
            result.parts ?? [{ text: result.text }],
            result.model,
          );
        } catch (cause) {
          // 【補足】失敗の分類。モニターウェイクのリカバリーが必要な例外だけは再送出し、それ以外は
          // state/stopReason に変換して下で turn_result として記録する（例外を外へ出さない）。
          if (monitorWakeNeedsRecovery(cause)) throw cause;
          const outcome = settledTurnOutcome(abort);
          state = outcome.state;
          stopReason = outcome.stopReason;
          if (
            stopReason === 'error' &&
            cause instanceof HostedImageInputUnsupportedError
          )
            stopReason = 'image_input_unsupported';
          // A deadline expiry must keep naming the deadline: only a generic
          // error outcome may be reclassified as a model-route failure.
          // 期限切れは引き続き期限を名指さなければならない：モデル経路の失敗として再分類してよいのは、
          // 汎用の error 結果だけである。
          if (
            stopReason === 'error' &&
            cause instanceof HostedModelUnavailableError
          )
            stopReason = 'model_unavailable';
          if (
            stopReason === 'error' &&
            cause instanceof HostedModelRoundLimitError
          )
            stopReason = 'model_round_limit';
          if (stopReason === 'error' && cause instanceof HostedModelApiError)
            stopReason = cause.code;
          if (
            stopReason === 'error' &&
            cause instanceof WorkflowStartCancelledError
          ) {
            // A registry-side cancel while the workflow start is held
            // (cancelStarting/abortAll reaches the run's controller with
            // this Turn's signal live) is a cancelled Turn, not a failed
            // one — the Workflow tool answers the same error as cancelled.
            // 日本語
            // ワークフロー開始が保留されている間のレジストリ側キャンセル（cancelStarting/abortAll が、このターンの
            // シグナルが生きたままランのコントローラーに届く）は、失敗ではなくキャンセルされたターンである —
            // Workflow ツールも同じエラーを cancelled として応答する。
            state = 'cancelled';
            stopReason = 'cancelled';
          }
          if (stopReason === 'error') {
            const storeFailure = namedStoreFailure(cause);
            if (storeFailure !== undefined) stopReason = storeFailure;
          }
          if (state === 'error') {
            // The model layer surfaces any abort as a cancellation, so a
            // deadline expiry names the deadline, not the thrown cause.
            // モデル層はあらゆる中断をキャンセルとして表に出すので、期限切れは投げられた原因ではなく期限を名指す。
            writeStderrLineSafe(
              stopReason === 'deadline_exceeded'
                ? `qwen serve: Hosted Harness turn ${promptId} exceeded its deadline.`
                : 'qwen serve: Hosted Harness turn ' +
                    promptId +
                    ' failed: ' +
                    String(cause),
            );
          }
        }
        await toolTurn?.finish();
        // #13856: a turn that ended with its Runtime held owes the close
        // that Runtime's drain — the run outlives the turn by design.
        // 日本語
        // #13856：Runtime を保持したまま終わったターンは、close 時にその Runtime のドレイン（排出）を負う —
        // 設計上、ランはターンより長生きする。
        // 【補足】以下で終端レコード turn_result を作成・書き込みする。onTurnResult には書き込み前に渡す
        // （書き込み失敗時でも stopReason を呼び出し側が参照できるようにするため。startHostedRecoveredTurn 参照）。
        if (toolTurn?.runtimeHeld) session.heldRuntimeTurns.add(promptId);
        turnResult = record(session, sessionId, 'system', null, {
          subtype: 'turn_result',
          systemPayload: { promptId, state, stopReason, endedAt: Date.now() },
        });
        onTurnResult?.(turnResult);
        await session.managed.sink.write(turnResult);
        try {
          session.cleanupHolds?.delete(promptId);
          retainHostedCleanupHolds(session, await toolTurn?.cleanup());
          if (toolTurn?.runtimeHeld) session.heldRuntimeTurns.add(promptId);
        } catch (cause) {
          if (!session.blocked) {
            session.cleanupBlocked = true;
            session.blocked = true;
            session.monitorWake?.kick();
          }
          writeStderrLineSafe(
            'qwen serve: Turn completed with cleanup still owed: ' +
              String(cause),
          );
          // The owed cleanup keeps retrying its full release; the mount
          // goes back now, or the parked Session wedges its storage until
          // that release lands (#13800).
          // 日本語
          // 負っているクリーンアップは完全な解放を再試行し続ける。マウントは今すぐ返す。さもないと、
          // 駐車したセッションがその解放が届くまでストレージを行き詰まらせてしまう（#13800）。
          await toolTurn?.releaseForRecoveryBlock();
        }
        // H4b: the tool-arm results this turn answered are consumed
        // facts only once the turn's own settlement commits durably — a
        // crash before this point leaves accepted-not-consumed evidence
        // (H4b decision 6), never a consumed claim without a settled
        // Turn; each id leaves the owed set as it commits, so a commit
        // that dies mid-flush keeps the remainder owed, never widened
        // and never silently dropped.
        // 日本語
        // H4b：このターンが応答したツール分岐の結果は、ターン自身の決着が永続的にコミットされて初めて
        // 「消費済み」の事実になる — この時点より前のクラッシュは「受理済みだが未消費」の証拠を残す
        // （H4b 決定 6）のであって、決着したターン無しに消費済みを主張することは決してない。各 ID はコミットするごとに
        // 負債集合から外れるので、フラッシュ途中で死んだコミットは残りを負ったままにし、広げることも黙って落とすこともない。
        if (
          state === 'completed' &&
          session.childAgents &&
          session.childConsumption.size > 0
        ) {
          // The settlement above is already durable: a rejected consume
          // commit must not turn this completed turn into a reported
          // failure. The failing id — and every id after it — stays owed
          // for the next completed turn or recovery.
          // 日本語
          // 上の決着は既に永続化されている：消費コミットが拒否されても、この完了ターンを失敗として報告してはならない。
          // 失敗した ID — とそれ以降のすべての ID — は、次の完了ターンかリカバリーまで負債として残る。
          try {
            const consumed = [...session.childConsumption].sort();
            for (const childRunId of consumed) {
              await session.childAgents.markConsumed(childRunId);
              session.childConsumption.delete(childRunId);
            }
          } catch (cause) {
            writeStderrLineSafe(
              'qwen serve: Hosted acceptance consumption faltered (owed ids kept): ' +
                String(cause),
            );
          }
        }
      }),
  );
  // Session availability must not gate on publisher cleanup: the drain is
  // unbounded, and a stalled Session Store would otherwise leave the Session
  // permanently unavailable and undeletable. Each turn owns its publisher,
  // so a next turn shares no listener or capture state with this drain.
  // 日本語
  // セッションの可用性をパブリッシャーのクリーンアップで止めてはならない：ドレインは上限が無く、
  // 停止したセッションストアがあると、セッションが恒久的に利用不能かつ削除不能になってしまう。
  // ターンごとに自分のパブリッシャーを持つので、次のターンはこのドレインとリスナーやキャプチャ状態を共有しない。
  // 【補足】そのため toolTurn.close() は `void` で待たずに起動し、失敗時はセッションをブロック状態にするだけにする。
  try {
    await running.finally(() => {
      void toolTurn?.close().catch((cause: unknown) => {
        session.runtimeRecoveryPromptId = undefined;
        session.blocked = true;
        writeStderrLineSafe(
          'qwen serve: Hosted Shell publisher cleanup failed: ' + String(cause),
        );
      });
    });
  } catch (cause) {
    // The recovery-blocked exit hands back the Workspace mount before the
    // block verdict parks the Session: the lease is the turn's, and a turn
    // that never runs again must not hold it against every later Session
    // on the same storage (#13800). finish() kept it for the uncertain
    // case; the block transition is exactly where the turn proves it will
    // never replay, so this is where the exclusion ends. A turn whose
    // terminal record never landed skipped the cleanup its release is owed
    // to; the route may park it blocked over that write, and the durable
    // cleanup debt keeps owing the full release, so its mount goes back too.
    //
    // 日本語
    // リカバリーブロックでの退出は、ブロック判定がセッションを駐車させる前にワークスペースのマウントを返す：
    // リース（lease）はターンのものであり、二度と実行されないターンが、同じストレージ上の後続のすべての
    // セッションに対してそれを握り続けてはならない（#13800）。finish() は不確実なケースのためにそれを保持していたが、
    // ブロックへの遷移こそがターンが二度とリプレイされないことを証明する地点なので、ここで排他が終わる。
    // 終端レコードが届かなかったターンは、解放が負っているクリーンアップをスキップしている：ルートはその書き込みを
    // 理由にブロック状態で駐車させることがあり、永続的なクリーンアップ負債が完全な解放を負い続けるので、
    // そのマウントも返す。
    if (monitorWakeNeedsRecovery(cause) || toolTurn?.cleanupPending)
      await toolTurn?.releaseForRecoveryBlock();
    throw cause;
  }
  if (!turnResult) throw new Error('Hosted turn did not settle.');
  return turnResult;
}

// 【補足】`POST /session/:id/prompt`（新しいターンの受付）を登録する。
// 呼び出し元: packages/cli/src/serve/hosted-harness-session.ts。引数は分割代入（destructuring）で受ける
// （Java でいうパラメータオブジェクトのフィールドを個別変数に展開する書き方）。
// admitPrompt の処理順:
//   1. セッション状態の前提チェック（クリーンアップ専用のリカバリー状態・終了中・Hook/MCP 処理中なら 409）。
//   2. body の検証: approvalSelection / modelSelection / workflow_launch ブロック / promptId（UUID）/
//      payloadDigest（prompt の SHA-256 と一致するか）/ deadlineMs / eventDelivery（ingest モード）/ サイズ上限（413）。
//   3. 冪等性: 同じ promptId の受付が既にあれば、digest と選択内容が同一なら 202 を再送、違えば 409 conflict。
//   4. Hook リカバリーフェンスがあれば、一度だけ調停してから admitPrompt を再実行（reconciled=true）。
//   5. ターンスロットのラッチ確認、ジャーナル上の受理済み/決着済みの判定、ウェイク駐車の確認。
//   6. input.accepted をジャーナルに追記して 202 を返し、executeHostedTurn() をバックグラウンドで実行する。
// 応答 202 の lastEventId は「この位置以降のイベントを購読すればこのターンの進行が見える」という透かし（watermark）。
export function registerHostedPromptRoute({
  app,
  sessions,
  epoch,
  instance,
  brokerOptions,
  suspensionStats,
  cwd,
  releaseRecoveredRuntime,
}: {
  app: Application;
  sessions: Map<string, HostedSession>;
  epoch: string;
  instance: HostedHarnessInstance | undefined;
  brokerOptions: HostedWorkspaceBrokerOptions | undefined;
  suspensionStats: HostedSuspensionStats;
  cwd: string;
  releaseRecoveredRuntime: HostedRuntimeOwnership['releaseRecoveredRuntime'];
}): void {
  const admitPrompt = async (
    req: Request,
    res: Response,
    reconciled = false,
  ): Promise<void> => {
    const session = identity(req, sessions);
    if (!session) return error(res, 404, 'hosted_session_not_found');
    if (session.recoveryCleanupOnly)
      return error(res, 409, 'hosted_turn_recovery_required');
    if (session.mcpClosing) return error(res, 409, 'hosted_session_closing');
    if (session.hooksBusy)
      return error(res, 409, 'hosted_hook_operation_active');
    if (session.mcpBusy || session.mcpRecovering)
      return error(res, 409, 'hosted_mcp_operation_active');
    const body = object(req.body);
    const promptId = body?.['promptId'];
    const prompt = body?.['prompt'];
    const digest = body?.['payloadDigest'];
    const deadlineMs = body?.['deadlineMs'];
    let approvalSelection: HostedApprovalSelection | undefined;
    try {
      approvalSelection = parseHostedApprovalSelection(
        body?.['approvalSelection'],
      );
      if (
        approvalSelection &&
        (!session.approval ||
          !(
            session.agentDefinition
              ? [
                  'hosted-workspace-files/1',
                  'hosted-workspace-shell/1',
                  'hosted-workspace-shell/3',
                  'hosted-workspace-shell/4',
                  'hosted-workspace-files/3',
                  'hosted-workspace-files/4',
                ]
              : [
                  'hosted-workspace-files/1',
                  'hosted-workspace-shell/1',
                  'hosted-workspace-shell/3',
                  'hosted-workspace-shell/4',
                  'hosted-workspace-files/2',
                  'hosted-workspace-files/3',
                  HOSTED_WORKSPACE_EXTERNAL_FILES_PROFILE,
                  HOSTED_WORKSPACE_EXTERNAL_SHELL_PROFILE,
                  'hosted-workspace-files/4',
                ]
          ).includes(session.toolProfile ?? '') ||
          (approvalSelection.revision === 0 &&
            (approvalSelection.mode !== session.approval.mode ||
              !isDeepStrictEqual(
                approvalSelection.permissionRules,
                session.approval.permissionRules,
              ))))
      )
        throw new Error('Approval selection is unavailable for this Session.');
      if (
        approvalSelection?.planMode &&
        (![
          'hosted-workspace-files/1',
          'hosted-workspace-shell/1',
          'hosted-workspace-shell/3',
          'hosted-workspace-shell/4',
        ].includes(session.toolProfile ?? '') ||
          (session.childDepth ?? 0) !== 0 ||
          session.mcp ||
          session.hooks)
      )
        throw new Error('Public Plan mode is unavailable for this Session.');
    } catch {
      return error(res, 400, 'invalid_hosted_approval_selection');
    }
    let modelSelection: HostedModelSelection | undefined;
    try {
      modelSelection = parseHostedModelSelection(body?.['modelSelection']);
    } catch {
      return error(res, 400, 'invalid_hosted_model_selection');
    }
    const workflowLaunch =
      Array.isArray(prompt) && prompt.length === 1
        ? parseHostedWorkflowLaunchBlock(prompt[0])
        : undefined;
    // #13803: a workflow_launch block names work outside any record, so it
    // is admitted only where the control plane's own creation could mint
    // it — a lined child Session at its very first prompt. Its byte-equal
    // replay answers through the ordinary dedup machinery; every other
    // shape keeps the pre-change refusal.
    // 日本語
    // #13803：workflow_launch ブロックはどのレコードにも無い作業を名指すので、コントロールプレーン自身の作成処理が
    // それを生成し得る場所 — lineage を持つ子セッションの最初のプロンプト — でのみ受け付ける。
    // バイト単位で同一のリプレイは通常の重複排除の仕組みで応答する。それ以外の形はすべて変更前の拒否を維持する。
    if (workflowLaunch !== undefined) {
      if (modelSelection !== undefined || approvalSelection !== undefined)
        return error(res, 400, 'invalid_hosted_model_selection');
      const journaledInputs = session.managed.authority
        .eventsInSequenceRange(1, session.managed.authority.committedSequence)
        .filter((event) => event.kind === 'input.accepted');
      if (
        (session.childDepth ?? 0) < 1 ||
        (journaledInputs.length > 0 &&
          !journaledInputs.some(
            (event) => event.payload['inputId'] === promptId,
          ))
      ) {
        return error(res, 400, 'invalid_hosted_prompt');
      }
    }
    let promptInput: ReturnType<typeof parseHostedInput> | undefined;
    try {
      if (workflowLaunch === undefined) promptInput = parseHostedInput(prompt);
    } catch {
      return error(res, 400, 'invalid_hosted_prompt');
    }
    if (
      typeof promptId !== 'string' ||
      !HOSTED_UUID.test(promptId) ||
      !Array.isArray(prompt) ||
      prompt.length === 0 ||
      typeof digest !== 'string' ||
      !DIGEST.test(digest) ||
      (deadlineMs !== undefined &&
        (!Number.isSafeInteger(deadlineMs) ||
          (deadlineMs as number) < 1 ||
          (deadlineMs as number) > 2_147_483_647)) ||
      digest !==
        `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`
    ) {
      return error(res, 400, 'invalid_hosted_prompt');
    }
    // The dispatcher asks for ingest on a fresh submission it hands to this
    // Harness; the pusher then delivers the Turn's events in its place.
    // 日本語
    // ディスパッチャーは、このハーネスに渡す新規投入に対して ingest（取り込み）を求める。以後はプッシャーが
    // ディスパッチャーの代わりにターンのイベントを配送する。
    // 【補足】eventDelivery は省略可。指定する場合は { mode: 'ingest', turnId: 1〜64 文字 } でなければ 400。
    const eventDelivery =
      body?.['eventDelivery'] === undefined
        ? undefined
        : object(body['eventDelivery']);
    const ingestTurnId = eventDelivery?.['turnId'];
    if (
      body?.['eventDelivery'] !== undefined &&
      (eventDelivery?.['mode'] !== 'ingest' ||
        typeof ingestTurnId !== 'string' ||
        ingestTurnId.length === 0 ||
        ingestTurnId.length > 64)
    )
      return error(res, 400, 'invalid_hosted_event_delivery');
    if (eventDelivery && !session.stores)
      return error(res, 409, 'hosted_event_ingest_unavailable');
    // A replayed admission asks again: the dispatcher hands the Turn off on
    // any 202, so the replay must push from the watermark it answers.
    // 日本語
    // リプレイされた受付も改めて求める：ディスパッチャーは 202 であればどれでもターンを手放すので、
    // リプレイは自分が応答した透かし（watermark）からプッシュしなければならない。
    const pushEvents = (afterSequence: number): void => {
      if (typeof ingestTurnId === 'string')
        startHostedEventIngest({
          session,
          sessionId: req.params['id'],
          epoch,
          promptId,
          turnId: ingestTurnId,
          afterSequence,
        });
    };
    // #13803: a workflow child Session's first Turn carries one
    // `workflow_launch` block instead of text; the journal's user record
    // keeps the one-line summary while the full payload rides the input.
    // 日本語
    // #13803：ワークフローの子セッションの最初のターンは、テキストの代わりに `workflow_launch` ブロックを 1 つ持つ。
    // ジャーナルの user レコードには 1 行の要約を残し、完全なペイロードは入力側に載せる。
    const text = workflowLaunch
      ? workflowLaunchSummaryText(workflowLaunch)
      : promptInput!.text;
    const attachments = (promptInput?.attachments.length ?? 0) > 0;
    const maxBytes = attachments
      ? HOSTED_ATTACHMENT_INPUT_BYTES
      : HTTP_MANAGED_SESSION_STORE_CONTRACT.maxInlineResourceBytes;
    const maxUserRecordBytes = attachments ? maxBytes + 1024 * 1024 : maxBytes;
    // A parent UUID is the largest possible parentUuid in the durable record.
    // 親 UUID は、永続レコード中で取り得る最大の parentUuid である。
    // 【補足】つまりサイズ見積もり用に、parentUuid として promptId（UUID）を仮に入れた最悪ケースのレコードを作っている。
    const userRecord = record(session, req.params['id'], 'user', promptId, {
      daemonPromptId: promptId,
      message: { role: 'user', parts: promptInput?.parts ?? [{ text }] },
    });
    if (
      Buffer.byteLength(JSON.stringify(prompt)) > maxBytes ||
      Buffer.byteLength(JSON.stringify(userRecord)) > maxUserRecordBytes
    )
      return error(res, 413, 'hosted_prompt_too_large');
    const existing = session.admissions.get(promptId);
    if (existing) {
      if (existing.digest !== digest)
        return error(res, 409, 'hosted_prompt_conflict');
      try {
        if (
          !isDeepStrictEqual(
            await readHostedTurnModelSelection(session.managed, promptId),
            modelSelection,
          ) ||
          !isDeepStrictEqual(
            await readHostedTurnApprovalSelection(session.managed, promptId),
            approvalSelection,
          )
        )
          return error(res, 409, 'hosted_prompt_conflict');
      } catch {
        return error(res, 409, 'hosted_prompt_recovery_required');
      }
      res.status(202).json({
        promptId,
        lastEventId: existing.lastEventId,
        eventEpoch: epoch,
      });
      pushEvents(existing.lastEventId);
      return;
    }
    if (
      instance?.accepting === false &&
      acceptedInputSequence(session, promptId) === undefined
    )
      return error(res, 409, 'hosted_harness_quiescing');
    if (session.active) return error(res, 409, 'hosted_turn_active');
    // A Hook recovery fence is not terminal: reconcile the pending records
    // once — a non-cancelling poll, so no fenced occurrence re-dispatches —
    // and settle the turn the fence parked before the admission gate reads
    // either, or a Session whose cancel landed mid-evaluation stays blocked
    // for life. The gate re-arms while the Session stays blocked, not only
    // while records are pending: a pass can drain the last record and still
    // miss the settle — the budget or a client disconnect aborts the shared
    // signal between the two, and a concurrent cancel's settle declines
    // while hooksBusy is held — and blocked is written false only inside
    // settleCancelledHookTurn, so the next prompt must retry it. Only a
    // request that passed body validation and missed the idempotent replay
    // pays for the pass, and the pass is bounded and dies with the client,
    // so a stalled Runtime cannot hold the route open. hooksBusy holds a
    // concurrent prompt at the gate for the duration and is released
    // straight into the settle, which re-takes it before its first await.
    //
    // 日本語
    // Hook のリカバリーフェンスは終端ではない：保留中のレコードを一度だけ調停し — キャンセルを伴わないポーリング
    // なので、フェンスされた発生が再ディスパッチされることはない — 受付ゲートがどちらかを読む前に、フェンスが
    // 駐車させたターンを決着させる。さもないと、評価中にキャンセルが届いたセッションは永遠にブロックされたままになる。
    // ゲートは、レコードが保留中の間だけでなく、セッションがブロックされている間も再び有効になる：1 回のパスで
    // 最後のレコードを排出しても決着を取り逃すことがある — 予算切れやクライアント切断がその 2 つの間で共有シグナルを
    // 中断したり、hooksBusy が保持されている間は並行キャンセルの決着が辞退したりする — そして blocked が false に
    // 書かれるのは settleCancelledHookTurn の中だけなので、次のプロンプトが再試行しなければならない。
    // このパスの代価を払うのは、本文検証を通過し、かつ冪等リプレイに該当しなかったリクエストだけで、パスは上限付きで
    // クライアントと共に終わるので、停止した Runtime がルートを開いたままにすることはできない。hooksBusy はその間
    // 並行するプロンプトをゲートで足止めし、決着処理へ直接解放される。決着処理は最初の await の前にそれを再取得する。
    // 【補足】調停後は admitPrompt(req, res, true) で受付処理を最初からやり直す（reconciled=true で再調停しない）。
    if (
      !reconciled &&
      session.hooks &&
      (session.hooks.hasPendingOperations || session.blocked)
    ) {
      const reconcileAbort = new AbortController();
      const budget = setTimeout(
        () =>
          reconcileAbort.abort(
            new Error('The Hook reconciliation deadline expired.'),
          ),
        HOSTED_HOOK_RECONCILE_BUDGET_MS,
      );
      budget.unref();
      const disconnected = () => {
        if (!res.writableEnded)
          reconcileAbort.abort(new Error('The prompting client disconnected.'));
      };
      res.once('close', disconnected);
      void (async () => {
        try {
          // A blocked Session with nothing pending has nothing to
          // reconcile — only a dropped settle to retry.
          // 何も保留していないブロック中のセッションには調停するものが無い — 取りこぼした決着を再試行するだけである。
          if (session.hooks!.hasPendingOperations) {
            session.hooksBusy = true;
            try {
              await session.hooks!.reconcileUnsettled(reconcileAbort.signal);
            } finally {
              session.hooksBusy = false;
            }
          }
          await settleCancelledHookTurn(session, reconcileAbort.signal);
        } catch (cause) {
          writeStderrLineSafe(
            `qwen serve: Hosted Session ${req.params['id']} Hook reconciliation failed: ${String(cause)}`,
          );
        } finally {
          clearTimeout(budget);
          res.off('close', disconnected);
        }
        void admitPrompt(req, res, true);
      })();
      return;
    }
    // Every latch that guards the turn slot, re-runnable as one
    // expression. The wake-park probe below returns to the event loop,
    // and whatever ran meanwhile (the pump's recovery classification, a
    // concurrent admission, a DELETE closing the Session) may flip any
    // of them, so the claim's check-then-set is atomic only against the
    // LAST synchronous evaluation of this exact set: this first call
    // refuses early, the post-probe one is what guards the claim.
    // 日本語
    // ターンスロットを守るすべてのラッチを、1 つの式として再実行可能にしたもの。下のウェイク駐車の確認は
    // イベントループに制御を返し、その間に実行されたもの（ポンプのリカバリー分類、並行する受付、セッションを閉じる
    // DELETE）がどれかを反転させ得る。そのため取得の「確認してから設定」が原子的になるのは、まさにこの集合の
    // 「最後の」同期評価に対してだけである：この最初の呼び出しは早期に拒否するためのもので、
    // 確認後の呼び出しこそが取得を守る。
    // 【補足】JavaScript はシングルスレッドなので、await を挟まない同期コード区間は他の処理に割り込まれない。
    // これを利用して「最後のラッチ確認 → session.active の設定」を await 無しで連続実行し、排他を実現している。
    const turnSlotLatch = (): string | undefined => {
      if (compressionBusy(session)) return 'session_context_busy';
      if (session.mcpClosing) return 'hosted_session_closing';
      if (session.hooksBusy) return 'hosted_hook_operation_active';
      if (session.mcpBusy || session.mcpRecovering)
        return 'hosted_mcp_operation_active';
      if (session.active) return 'hosted_turn_active';
      if (
        session.blocked ||
        session.managed.authority.currentActivation?.phase !== 'active' ||
        session.mcp?.hasPendingOperations() ||
        session.hooks?.hasPendingOperations
      )
        return 'hosted_turn_recovery_required';
      return undefined;
    };
    // The single-predicate codes are self-attributing; only the
    // multi-predicate recovery refusal names its sub-cause.
    // 単一条件のコードはそれ自体で原因を示す。複数条件から成るリカバリー拒否だけが、その下位原因を名指す。
    const refuseTurnSlot = (code: string): void =>
      error(
        res,
        409,
        code,
        code === 'hosted_turn_recovery_required'
          ? hostedTurnBusyReason(session)
          : undefined,
      );
    const latched = turnSlotLatch();
    if (latched !== undefined) return refuseTurnSlot(latched);
    const acceptedSequence = acceptedInputSequence(session, promptId);
    if (acceptedSequence !== undefined) {
      if (!unsettledInputs(session).has(promptId)) {
        // The journal already accepted and settled this prompt — replay is
        // the point of the journal's commandId idempotency, so answer the
        // original admission with the watermark its own Turn flows from
        // (the sequence of input.accepted itself), rather than a
        // hint that loops the destination unboundedly. It is a replay ONLY
        // when the body proves identity: a different payload under an
        // accepted Id is a conflict, not an answer (R9-1).
        // 日本語
        // ジャーナルはこのプロンプトを既に受理し決着させている — リプレイこそジャーナルの commandId 冪等性の目的なので、
        // 宛先を際限なくループさせるヒントではなく、そのターン自身が流れ出す透かし（input.accepted 自体のシーケンス）で
        // 元の受付に応答する。それがリプレイであるのは、本文が同一性を証明する場合「だけ」である：受理済み ID の下で
        // 異なるペイロードが来たら、それは応答ではなく競合（conflict）である（R9-1）。
        const acceptedEvent = session.managed.authority
          .eventsInSequenceRange(1, session.managed.authority.committedSequence)
          .findLast(
            (event) =>
              event.kind === 'input.accepted' &&
              event.payload['inputId'] === promptId,
          );
        const admissionRef = acceptedEvent?.payload['admissionRef'] as
          | ManagedSessionDurableRef
          | undefined;
        if (admissionRef === undefined) {
          res.status(202).json({
            promptId,
            lastEventId: acceptedSequence,
            eventEpoch: epoch,
          });
          pushEvents(acceptedSequence);
          return;
        }
        if (admissionRef !== undefined) {
          void (async () => {
            // A detached writer must answer every outcome or the request
            // hangs unhandled: a failed identity read can never certify
            // the replay, so it takes the same retriable refusal as the
            // unsettled duplicate (R9-1's deferred aftermath).
            // 日本語
            // 切り離された書き手はすべての結果に応答しなければならない。さもないとリクエストは処理されずに宙づりになる：
            // 同一性の読み取りに失敗したらリプレイを証明できないので、未決着の重複と同じ再試行可能な拒否を返す
            // （R9-1 の後回しにされた後始末）。
            try {
              const acceptedAdmission = object(
                JSON.parse(
                  (await session.managed.resources.read(admissionRef)).toString(
                    'utf8',
                  ),
                ),
              );
              if (
                acceptedAdmission?.['digest'] !== digest ||
                !isDeepStrictEqual(
                  parseHostedModelSelection(
                    acceptedAdmission['modelSelection'],
                  ),
                  modelSelection,
                ) ||
                !isDeepStrictEqual(
                  parseHostedApprovalSelection(
                    acceptedAdmission?.['approvalSelection'],
                  ),
                  approvalSelection,
                )
              ) {
                if (!res.headersSent) error(res, 409, 'hosted_prompt_conflict');
                return;
              }
              if (!res.headersSent) {
                res.status(202).json({
                  promptId,
                  lastEventId: acceptedSequence,
                  eventEpoch: epoch,
                });
                pushEvents(acceptedSequence);
              }
            } catch {
              if (!res.headersSent)
                error(res, 409, 'hosted_prompt_recovery_required');
            }
          })();
          return;
        }
      }
      return error(res, 409, 'hosted_prompt_recovery_required');
    }
    // A fresh Turn must not start over the recovered-but-undriven one: it
    // would supersede the checkpoint the takeover just advertised. A Session
    // that never receives continue/cancel is otherwise invisible to oncall.
    // 日本語
    // 新規ターンは、復旧済みだが駆動されていないターンの上で始まってはならない：引き継ぎ（takeover）が公示したばかりの
    // チェックポイントを置き換えてしまうからである。continue/cancel を受け取らないセッションは、
    // （ここでログを出さなければ）オンコール担当者から見えないままになる。
    if (session.recoveredTurn !== undefined) {
      writeStderrLineSafe(
        `qwen serve: Hosted Harness refused a fresh prompt while recovered Turn ${session.recoveredTurn} is undriven.`,
      );
      return error(res, 409, 'hosted_turn_active');
    }
    // The route's own journal-state guard (R10-2): no admission may stack a
    // fresh promptId on top of a Turn the journal still holds unsettled —
    // submitInput is an unconditional conditional-append, so without this
    // gate an attached-but-parked Session (an inapplicable takeover skips
    // every latch above) would run the new prompt from the parked Turn's
    // mid-flight checkpoint, and its commit would erase that Turn's only
    // checkpoint while two unsettled inputs make every later takeover load
    // fail closed. The code is the SESSION-level wedge, NOT the
    // prompt-scoped one: `hosted_prompt_recovery_required` names exactly
    // one parked prompt (this promptId's own unsettled duplicate, emitter
    // above), because the coordinator proves a lost-reply adoption from it
    // (R11-1); a session-scope refusal must never mint that proof.
    //
    // 日本語
    // ルート自身のジャーナル状態ガード（R10-2）：ジャーナルがまだ未決着として保持しているターンの上に、
    // 新しい promptId を積み重ねる受付をしてはならない — submitInput は無条件の条件付き追記なので、このゲートが
    // 無いと、接続済みだが駐車中のセッション（適用不能な引き継ぎは上のすべてのラッチをスキップする）が、駐車ターンの
    // 途中チェックポイントから新しいプロンプトを実行し、そのコミットがそのターン唯一のチェックポイントを消してしまう。
    // しかも 2 つの未決着入力があると、以後のすべての引き継ぎロードが安全側に失敗（fail closed）する。
    // このコードは「セッション」レベルの行き詰まりであり、プロンプト単位のものではない：
    // `hosted_prompt_recovery_required` はちょうど 1 つの駐車プロンプト（この promptId 自身の未決着の重複。
    // 上で発行）を名指す。コーディネーターはそこから「応答喪失の採用（lost-reply adoption）」を証明するためである
    // （R11-1）。セッション範囲の拒否がその証明を作り出してはならない。
    if (unsettledInputs(session).size !== 0)
      return error(
        res,
        409,
        'hosted_turn_recovery_required',
        'inputs_unsettled',
      );
    // A wake turn a crash left parked at await_runtime — not yet settled
    // by the pump behind this load — kills an admitted prompt at "not a
    // model-start phase", post-admission, where the coordinator cannot
    // retry it. Refuse here, pre-admission with the transient-window code:
    // it clears under the pump's own recovery cycle, so the coordinator
    // retries it past the pre-admission budget while the durable
    // `hosted_turn_recovery_required` still meets it. Queued wake inputs
    // never match the checkpoint's turnId, so queuing is untouched.
    //
    // 日本語
    // クラッシュによって await_runtime で駐車したまま残ったウェイクターン — このロードの背後でポンプがまだ決着させて
    // いないもの — は、受付済みのプロンプトを受付「後」に "not a model-start phase" で殺してしまい、コーディネーターは
    // それを再試行できない。そこで受付「前」に、一時的な窓を表すコードでここで拒否する：それはポンプ自身の
    // リカバリーサイクルで解消されるので、コーディネーターは受付前の予算を超えても再試行し、その間も永続的な
    // `hosted_turn_recovery_required` が引き続き適用される。キュー済みのウェイク入力はチェックポイントの turnId と
    // 一致しないので、キューイングには影響しない。
    if (brokerOptions !== undefined) {
      try {
        if (await hasPendingWakePark(session)) {
          return error(res, 409, 'hosted_turn_recovery_in_progress');
        }
      } catch (cause) {
        // The probe could not prove the checkpoint free: refuse retriably
        // rather than admit against a park it read nothing about.
        // 確認処理がチェックポイントの空きを証明できなかった：何も読めなかった駐車に対して受け付けるのではなく、
        // 再試行可能な形で拒否する。
        writeStderrLineSafe(
          `qwen serve: Hosted prompt of session ${req.params['id']} could not probe a wake park: ${String(cause)}`,
        );
        return error(res, 409, 'hosted_turn_recovery_in_progress');
      }
    }
    // The probe returned to the event loop: the pump's own recovery
    // classification, a concurrent admission, or a DELETE closing the
    // Session may have run meanwhile. Re-run the full latch set —
    // re-reading session.active alone would certify a claim over a
    // Session the probe let wedge — then the journal's own guard; this
    // is what makes the check-then-claim above atomic again.
    // 日本語
    // 確認処理はイベントループに制御を返した：その間に、ポンプ自身のリカバリー分類、並行する受付、セッションを閉じる
    // DELETE が実行されたかもしれない。ラッチ集合全体を再実行し — session.active だけを読み直すと、確認処理の間に
    // 行き詰まったセッションに対する取得を認めてしまう — 次にジャーナル自身のガードを確認する。
    // これが上の「確認してから取得」を再び原子的にする。
    // 【補足】ここから session.active の設定までは await を挟まない（同期的に連続実行される）。
    const relatched = turnSlotLatch();
    if (relatched !== undefined) return refuseTurnSlot(relatched);
    if (instance?.accepting === false)
      return error(res, 409, 'hosted_harness_quiescing');
    if (unsettledInputs(session).size !== 0)
      return error(
        res,
        409,
        'hosted_turn_recovery_required',
        'inputs_unsettled',
      );
    const abort = new AbortController();
    const deadline =
      deadlineMs === undefined ? null : Date.now() + (deadlineMs as number);
    const timer =
      deadlineMs === undefined
        ? undefined
        : setTimeout(
            () => abort.abort(HOSTED_TURN_DEADLINE),
            deadlineMs as number,
          );
    timer?.unref();
    session.deadlineTimer = timer;
    session.active = { promptId, digest, abort };
    // 【補足】ここから先は非同期（fire-and-forget）。HTTP 応答 202 は input.accepted のコミット直後に返し、
    // ターン本体（executeHostedTurn）の完了は待たない。クライアントはイベントストリームで進行を追う。
    void (async () => {
      // A settled Turn's owed file-history retirement runs at admission,
      // while the busy flag still holds the gate — a retirement deferred
      // past the Turn would let the next admission race the durable marker
      // (and this Turn's first write would block on it). A failure leaves
      // it owed; the finally below retries while the flag still holds.
      // 日本語
      // 決着済みターンが負っているファイル履歴の退役（retirement）は、ビジーフラグがまだゲートを保持している受付時に
      // 実行する — ターンの後まで退役を遅らせると、次の受付が永続マーカーと競合する（そしてこのターンの最初の書き込みが
      // それでブロックされる）。失敗すると負債のまま残り、下の finally がフラグを保持している間に再試行する。
      const admissionOwed = session.fileHistoryOwed;
      if (admissionOwed !== undefined) {
        try {
          await dropPendingHostedFileHistoryTurn(
            session.managed,
            admissionOwed,
          );
          if (session.fileHistoryOwed === admissionOwed)
            session.fileHistoryOwed = undefined;
        } catch {
          // Left owed: the finally retries it before the busy flag clears.
          // 負債のまま残す：ビジーフラグが外れる前に finally が再試行する。
        }
      }
      let admitted = false;
      let settled = false;
      let turnResult: ChatRecord | undefined;
      const turnResultRecord = (
        state: 'completed' | 'cancelled' | 'error',
        stopReason: string,
      ) =>
        record(session, req.params['id'], 'system', null, {
          subtype: 'turn_result',
          systemPayload: { promptId, state, stopReason, endedAt: Date.now() },
        });
      try {
        // MCP connection and discovery are lazy: the first readiness of a
        // load is where the reinstall cost lands, so measure it once.
        // MCP の接続と探索（discovery）は遅延実行される：ロード後最初の準備完了時に再インストールのコストが
        // かかるので、それを一度だけ計測する。
        // 【補足】準備完了後、入力本体（managed-input）と受付情報（managed-admission）を永続リソースとして公開し、
        // submitInput() で input.accepted をジャーナルに追記する（commandId=promptId なので冪等）。
        const mcpReadyStart =
          session.mcp && !session.mcpReadyMeasured ? Date.now() : undefined;
        await session.mcp?.ensureReady(abort.signal);
        if (mcpReadyStart !== undefined) {
          session.mcpReadyMeasured = true;
          suspensionStats.mcpReadyMs += Date.now() - mcpReadyStart;
        }
        await session.hooks?.ensureReady(abort.signal);
        abort.signal.throwIfAborted();
        const authority = session.managed.authority;
        const contentRef = await session.managed.resources.publish(
          'managed-input',
          Buffer.from(JSON.stringify(prompt)),
        );
        const admissionRef = await session.managed.resources.publish(
          'managed-admission',
          Buffer.from(
            JSON.stringify({
              promptId,
              digest,
              ...(modelSelection ? { modelSelection } : {}),
              ...(approvalSelection ? { approvalSelection } : {}),
            }),
          ),
        );
        abort.signal.throwIfAborted();
        await authority.submitInput(
          {
            operation: 'submitInput',
            commandId: promptId,
            sessionKey: authority.sessionHeader.sessionKey,
            contentDigest: digest.slice(7),
          },
          {
            inputId: promptId,
            turnId: promptId,
            source: 'hosted-harness',
            contentRef,
            admissionRef,
            deadline,
            wakeReason: 'input',
          },
        );
        admitted = true;
        const lastEventId = authority.committedSequence;
        session.admissions.set(promptId, { digest, lastEventId });
        res.status(202).json({ promptId, lastEventId, eventEpoch: epoch });
        pushEvents(lastEventId);
        turnResult = await executeHostedTurn(
          session,
          req.params['id'],
          cwd,
          promptId,
          text,
          abort,
          brokerOptions,
          undefined,
          (result) => {
            turnResult = result;
          },
          undefined,
          undefined,
          undefined,
          workflowLaunch,
        );
        settled = true;
      } catch (cause) {
        // 【補足】失敗時の扱い: (a) リカバリーが必要な例外 → 受付済みならセッションをリカバリーブロック、
        // 未応答なら 503。(b) 受付済みだが未決着 → 終端レコードを書いて決着を試み、それも失敗したらブロック。
        // (c) まだ HTTP 応答を返していなければ 409（MCP 接続数上限）または 503 を返す。
        if (monitorWakeNeedsRecovery(cause)) {
          if (admitted) blockOnTurnRecovery(session, promptId, cause);
          else if (!res.headersSent)
            error(res, 503, 'hosted_mcp_recovery_required');
          writeStderrLineSafe(
            `qwen serve: Hosted Harness turn ${promptId} is recovery blocked: ${String(cause.cause)}`,
          );
          return;
        }
        if (admitted && !settled) {
          writeStderrLineSafe(
            `qwen serve: Hosted Harness turn ${promptId} could not finish after admission; retrying settlement: ${String(cause)}`,
          );
          const outcome = settledTurnOutcome(abort);
          const storeFailure =
            outcome.stopReason === 'error'
              ? namedStoreFailure(cause)
              : undefined;
          try {
            await session.managed.sink.write(
              turnResult ??
                turnResultRecord(
                  outcome.state,
                  storeFailure ?? outcome.stopReason,
                ),
            );
          } catch (settleCause) {
            // The settlement write couldn't commit (#13800): keep the named
            // failure for the status surface instead of a bare boolean. The
            // name describes the block, not the turn's outcome, so the outer
            // cause counts even for a cancelled turn, and a settlement write
            // that was the first to meet the store names it too.
            // 日本語
            // 決着の書き込みがコミットできなかった（#13800）：素の真偽値ではなく、ステータス表示用に名前付きの失敗を保持する。
            // その名前はターンの結果ではなくブロックを説明するので、キャンセルされたターンでも外側の原因を数え、
            // 最初にストア障害に当たったのが決着の書き込みだった場合はそれも名前にする。
            const recordedStopReason = (
              turnResult?.systemPayload as { stopReason?: unknown } | undefined
            )?.['stopReason'];
            const blockStoreFailure =
              namedStoreFailure(cause) ?? namedStoreFailure(settleCause);
            blockRecovery(
              session,
              blockStoreFailure ??
                (recordedStopReason === 'managed_session_store_unavailable'
                  ? 'managed_session_store_unavailable'
                  : undefined),
            );
            writeStderrLineSafe(
              `qwen serve: Hosted Harness turn ${promptId} could not settle: ${String(settleCause)}`,
            );
          }
        }
        if (!res.headersSent)
          error(
            res,
            cause instanceof HostedMcpConnectionQuotaError ? 409 : 503,
            cause instanceof HostedMcpConnectionQuotaError
              ? cause.message
              : 'hosted_prompt_admission_failed',
          );
      } finally {
        if (timer) clearTimeout(timer);
        if (session.deadlineTimer === timer) session.deadlineTimer = undefined;
        // Backstop for the admission-time retirement: it must finish inside
        // the busy flag, before the Session is re-admittable — a fresh
        // prompt meeting the still-pending marker would block with no
        // terminal record, and an unawaited drop would race the next Turn's
        // own commit.
        // 日本語
        // 受付時の退役の安全網：ビジーフラグの内側、つまりセッションが再受付可能になる前に完了しなければならない —
        // まだ保留中のマーカーに出会った新しいプロンプトは終端レコード無しにブロックされ、await しない削除は
        // 次のターン自身のコミットと競合してしまう。
        if (session.fileHistoryOwed !== undefined) {
          const owed = session.fileHistoryOwed;
          try {
            await dropPendingHostedFileHistoryTurn(session.managed, owed);
            if (session.fileHistoryOwed === owed)
              session.fileHistoryOwed = undefined;
          } catch (cause) {
            writeStderrLineSafe(
              `qwen serve: Hosted Harness file-history retirement of settled Turn ${owed} failed; it stays owed: ${String(cause)}`,
            );
          }
        }
        session.active = undefined;
        noteSessionActivity(session);
        // A settled prompt Turn is a natural retry pacing — but only for a
        // lease a terminal route already owes the Broker. A lease a passive
        // takeover merely adopted must stay owed for the next takeover's
        // idempotent re-acquire: a release here would persist RELEASED and
        // wedge every later acquire on runtime_session_not_acquirable, so
        // close() remains its only discharger. Read the owed identity from
        // the flag only, never from this Turn's own broker. A
        // recovery-blocked exit keeps the owed lease held like the
        // continue route does: the parked Turn still owns it, and a
        // release would persist RELEASED, wedging the later takeover's
        // same-identity re-acquire on runtime_session_not_acquirable.
        //
        // 日本語
        // 決着したプロンプトターンは自然な再試行の間合いになる — ただし、終端ルートが既にブローカーに負っている
        // リース（lease）に限る。受動的な引き継ぎが単に採用しただけのリースは、次の引き継ぎの冪等な再取得のために
        // 負債のまま残さなければならない：ここで解放すると RELEASED が永続化され、以後のすべての取得が
        // runtime_session_not_acquirable で行き詰まるので、close() がその唯一の返済者であり続ける。負っている ID は
        // フラグからだけ読み、このターン自身のブローカーからは決して読まない。リカバリーブロックでの退出は、
        // continue ルートと同様に負っているリースを保持し続ける：駐車中のターンがまだそれを所有しており、
        // 解放すると RELEASED が永続化され、後の引き継ぎによる同一 ID の再取得が runtime_session_not_acquirable で行き詰まる。
        if (!session.blocked && session.runtimeLeaseOwedByTerminalRoute)
          releaseRecoveredRuntime(session);
      }
    })();
  };
  app.post('/session/:id/prompt', (req, res) => admitPrompt(req, res));
}
