/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Live-client wiring (P1d): builds a real agent-loop event source from a
 * qwen-code `Config` and maps it onto the neutral `StreamEvent` so the OpenTUI
 * backend renders a LIVE conversation (requires valid API credentials at run
 * time). Without credentials this throws and callers fall back to
 * resume/scripted modes.
 *
 * The optional `AbortSignal` is forwarded to `client.sendMessageStream` so the
 * UI can interrupt the live stream (Esc); the generator then rejects with the
 * abort error and the caller settles the UI state.
 *
 * Experimental: part of PR #8677; the legacy ink TUI remains the default until
 * feature parity + regression are complete.
 *
 * 日本語
 * ライブクライアントの配線（P1d）: qwen-code の `Config` から実際のエージェントループの
 * イベントソースを組み立て、中立な `StreamEvent` へ写像することで、OpenTUI バックエンドが
 * ライブの会話を描画できるようにする（実行時に有効な API 認証情報が必要）。認証情報が
 * 無い場合は例外を投げ、呼び出し側は resume/scripted モードへフォールバックする。
 *
 * 任意の `AbortSignal`（中断シグナル）は `client.sendMessageStream` へ転送されるので、
 * UI はライブストリームを中断できる（Esc）。その場合ジェネレータは中断エラーで reject し、
 * 呼び出し側が UI の状態を確定させる。
 *
 * 実験的機能: PR #8677 の一部。機能の同等性と回帰確認が完了するまでは、従来の ink 製 TUI が
 * 既定のままである。
 *
 * 【補足】このファイルの役割（OpenTUI 版の「1 ターン実行エンジン」）:
 * - livePromptEvents() が中心。ユーザー入力 1 回分のターンを非同期ジェネレータ
 *   （async generator）として実行し、
 *   LLM へのストリーミング送信 → ツール呼び出しのスケジューリング（承認・実行）→
 *   ツール結果をモデルへ返送、をモデルがツールを呼ばなくなるまで繰り返す
 *   （エージェントループ）。各段階で OpenTuiStreamEvent を yield して UI に渡す。
 * - 主な呼び出し元: live-turn.ts（livePromptEvents）、
 *   opentui-app-shell.tsx（nextApprovalMode / selectAutoApprovals）、
 *   commands-dispatch.ts / slash-dispatch.ts / start-opentui-ui.tsx（ensureConfigInitialized,
 *   nextLivePromptId）。
 * - 関連: event-adapter.ts（core イベント → OpenTuiStreamEvent の変換）、
 *   shared-model-round.ts（モデル 1 往復分の共通処理）、
 *   ../../services/interactive-mod-tool-scheduler.js（ツールのスケジューラ）。
 * - ink 版 UI（../hooks/use-llm-stream.ts。コメント中の旧名 useGeminiStream）と挙動を揃える（parity）ことが繰り返し
 *   コメントで言及されている。
 */

import {
  completeRestoreToolResponse,
  type RestoreToolResponseBinding,
} from '../utils/restore-tool-response.js';
import { observeInteractiveModTool } from '../../services/interactive-mod-tool-observer.js';
import { t } from '../../i18n/index.js';
import { goalToolResultProvenance } from '@qwen-code/qwen-code-core/goals/goal-tool-result-provenance.js';
import {
  InteractiveModToolScheduler,
  type InteractiveCompletedToolCall,
  type InteractiveToolCall,
} from '../../services/interactive-mod-tool-scheduler.js';
import {
  createNotStartedToolErrorResponse,
  LlmEventType,
  TOOL_LOOP_SKIPPED_MESSAGE,
  TOOL_LOOP_SKIPPED_METADATA,
} from '@qwen-code/qwen-code-core/core/turn.js';
import {
  GOAL_PAUSE_REASON_USER_INTERRUPT,
  goalPauseReasonForFailure,
  type GoalTurnPermit,
} from '@qwen-code/qwen-code-core/goals/goal-protocol.js';
import {
  LoopReason,
  LoopType,
} from '@qwen-code/qwen-code-core/telemetry/types.js';
import {
  endInteractionSpan,
  getActiveInteractionSpan,
} from '@qwen-code/qwen-code-core/telemetry/session-tracing.js';
import { canonicalToolName } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { clearLoadedSkillTracking } from '@qwen-code/qwen-code-core/tools/skill-utils.js';
import { FILE_PATH_TOOLS } from '@qwen-code/qwen-code-core/services/microcompaction/microcompact.js';
import type { HumanPromptInput } from '@qwen-code/qwen-code-core/core/workflow-intent.js';
import type { ModQueuedPrompt } from '@qwen-code/qwen-code-core/mods/types.js';
import { appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { mapToDisplay } from '../hooks/useReactToolScheduler.js';
import { writeToolCheckpoint } from './tool-checkpoint.js';
import {
  sharedModelRound,
  type SharedModelRoundResult,
} from './shared-model-round.js';
import { allocateCanonicalHistoryId } from './live-session-model.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  type AgentLoopDuplicateState,
  type AgentLoopSettledCall,
  type ToolBatchResult,
} from '@qwen-code/qwen-code-core/core/agent-loop.js';
import { getApiHistoryPromptId } from '@qwen-code/qwen-code-core/utils/api-history-metadata.js';
import { promptIdContext } from '@qwen-code/qwen-code-core/utils/promptIdContext.js';
import {
  runUserPromptSubmit,
  type UserPromptSubmitDecision,
} from '@qwen-code/qwen-code-core/hooks/user-prompt-submit.js';
import { createUserPromptSubmitContextPart } from '@qwen-code/qwen-code-core/hooks/user-prompt-submit-context.js';
import type { DualOutputBridge } from '../../dualOutput/DualOutputBridge.js';
import { buildPermissionSuggestions } from '../../nonInteractive/permission-suggestions.js';
import { getInteractiveModSession } from '../../services/interactive-mod-session.js';
import type {
  AgentResultDisplay,
  Config,
  LlmClient,
  ServerLlmStreamEvent,
  SteerInput,
  ToolCallConfirmationDetails,
  ToolCallRequestInfo,
  ToolResultDisplay,
} from '@qwen-code/qwen-code-core';
import {
  APPROVAL_MODES,
  ApprovalMode,
  clampInlineMediaPart,
  compactToolResultDisplayForHistory,
  computeInitialTurnFromHistory,
  didWriteProjectContextFile,
  finalizeToolResponses,
  formatFullTurnVisionNotice,
  formatVisionBridgeNotice,
  getErrorMessage,
  getFullTurnVisionModelSelector,
  getUnsupportedImageFormatWarning,
  hasImageParts,
  isShellProgressData,
  isSupportedImageMimeType,
  normalizeParts,
  parseAndFormatApiError,
  refreshMemoryInstruction,
  runVisionBridge,
  SendMessageType,
  shouldRunVisionBridge,
  splitImageParts,
  ToolNames,
} from '@qwen-code/qwen-code-core';
import type { Part, PartListUnion } from '@google/genai';
import {
  createEventMapper,
  extractStructuredResult,
  renderResultDisplay,
  formatToolArgs,
  toolResultEvent,
  type OpenTuiStreamEvent,
} from './event-adapter.js';
import { isAtCommand } from '../utils/commandUtils.js';
import { handleAtCommand } from '../hooks/atCommandProcessor.js';
import {
  ToolCallStatus,
  type HistoryItem,
  type IndividualToolCallDisplay,
} from '../types.js';
import { collectText } from '@qwen-code/qwen-code-core/services/visionBridge/image-part-utils.js';
import { logAgentLoopEntry } from '@qwen-code/qwen-code-core/config/agent-loop-rollout.js';
import type { OpenTuiInputSubmission } from './input-submission.js';

// 【補足】デバッグログ出力用のロガー（環境変数等で有効化される名前付きロガー）。
const checkpointLogger = createDebugLogger('OPENTUI_CHECKPOINT');
const liveLogger = createDebugLogger('OPENTUI_LIVE');

// 【補足】ターン途中で差し込む「ステアリング」入力（Enter to steer）。
// content は @path 展開等の解決後のパーツ、promptHook は UserPromptSubmit フックの判定結果。
export interface OpenTuiSteeringSubmission extends OpenTuiInputSubmission {
  content: PartListUnion;
  promptHook?: UserPromptSubmitDecision;
}

// 【補足】モデルへ送る準備が済んだリクエスト。リトライ時に同じ内容を再送するため
// LivePromptOptions.retry として受け渡される。
export interface PreparedLiveRequest {
  content: PartListUnion;
  modelOverride?: string;
  inlineModelOverride: boolean;
}

/** Options the backend passes through to the live turn. （バックエンドがライブのターンへ渡すオプション） */
// 【補足】live-turn.ts が livePromptEvents() を呼ぶときに渡す。多くはコールバックで、
// ターン途中の出来事（承認待ち、ステアリング、シェル実行中など）を UI 側へ通知するためのもの。
export interface LivePromptOptions {
  checkpointHistory?: {
    snapshot: () => HistoryItem[];
    allocateId: () => number;
  };
  dualOutput?: DualOutputBridge | null;
  isCurrentTurn?: () => boolean;
  /** Per-turn model override (submit_prompt's modelOverride parity). （ターン単位のモデル上書き。submit_prompt の modelOverride と同等） */
  modelOverride?: string;
  toolCall?: {
    name: string;
    args: Record<string, unknown>;
    restoreResponseBinding?: RestoreToolResponseBinding;
  };
  retry?: PreparedLiveRequest;
  onAcceptedSteering?: (messages: readonly string[]) => void;
  onPreparedRequest?: (request: PreparedLiveRequest | undefined) => void;
  /**
   * "Enter to steer" parity: called at each tool boundary (after tools ran,
   * before their results go back to the model). Returned texts are resolved
   * the way ink resolves a steered message — `@path` expansion, then the
   * prompt-side vision bridge — and appended after the functionResponse parts
   * as genuine user content (the original's drainSteerAtBoundary sampling-
   * boundary drain). Skipped when the turn is aborted (messages then stay
   * queued).
   *
   * 日本語
   * 「Enter でステアリング」の同等機能: 各ツール境界（ツール実行後、その結果をモデルへ
   * 返す前）で呼ばれる。返されたテキストは ink がステアリングされたメッセージを解決するのと
   * 同じ方法（`@path` の展開、次にプロンプト側の vision ブリッジ）で解決され、
   * functionResponse パーツの後ろに本物のユーザーコンテンツとして追加される（元実装の
   * drainSteerAtBoundary によるサンプリング境界での取り出し）。ターンが中断された場合は
   * スキップされる（メッセージはキューに残る）。
   */
  drainSteering?: () => OpenTuiSteeringSubmission[];
  /**
   * Puts drained steering texts back at the front of the queue (ink's
   * `midTurnRestoreRef`). Resolution is all-or-nothing — an abort anywhere in
   * it sends nothing to the model, so every text that left `drainSteering`
   * comes back here rather than vanishing with the turn.
   *
   * 日本語
   * 取り出したステアリングテキストをキューの先頭へ戻す（ink の `midTurnRestoreRef`）。
   * 解決処理は全か無か（all-or-nothing）で、途中のどこで中断してもモデルには何も送られない。
   * そのため `drainSteering` から出ていったテキストはすべて、ターンと一緒に消えるのではなく
   * ここへ戻ってくる。
   */
  restoreSteering?: (submissions: readonly OpenTuiSteeringSubmission[]) => void;
  /**
   * Scheduler-level confirmation requests the permission flow did not
   * auto-approve (ask_user_question in every mode; edit/exec in DEFAULT).
   * The backend renders the matching dialog and resolves the call through
   * `confirmationDetails.onConfirm` — without this the waiting call would
   * never settle and the turn would silently die ("skipped").
   *
   * 日本語
   * 権限フローが自動承認しなかった、スケジューラレベルの確認要求（ask_user_question は
   * どのモードでも、edit/exec は DEFAULT モードで）。バックエンドは対応するダイアログを
   * 描画し、`confirmationDetails.onConfirm` を通じて呼び出しを解決する。これが無いと
   * 待機中の呼び出しは決して確定せず、ターンは黙って終わってしまう（"skipped"）。
   */
  onWaitingCall?: (call: {
    callId: string;
    name: string;
    confirmationDetails: ToolCallConfirmationDetails;
  }) => void;
  /**
   * ink parity (useGeminiStream refreshContextFilesOnWriteRef): when the
   * submitting slash command marked the turn (e.g. a skill that edits
   * GEMINI.md), check each completed tool batch for a context-file write and
   * refresh the memory instruction so the model sees the new content.
   *
   * 日本語
   * ink と同等（useGeminiStream の refreshContextFilesOnWriteRef）: 送信したスラッシュ
   * コマンドがターンに印を付けた場合（例: GEMINI.md を編集するスキル）、完了したツールの
   * バッチごとにコンテキストファイルへの書き込みを確認し、モデルが新しい内容を見られるよう
   * メモリ指示（memory instruction）を再読み込みする。
   */
  refreshContextFilesOnWrite?: boolean;
  /**
   * Raw composer text for `UserPromptSubmit` provenance (`submitted_prompt`).
   * Core only honours it on a UserQuery, so it rides the first turn and the
   * tool-result continuations below omit it by construction — matching the
   * documented rule that continuations carry no provenance.
   *
   * 日本語
   * `UserPromptSubmit` の出所情報（`submitted_prompt`）用の、入力欄の生テキスト。
   * core は UserQuery のときだけこれを尊重するため、最初のターンにだけ載せ、下の
   * ツール結果による継続送信では構造上省かれる。「継続送信は出所情報を持たない」という
   * 文書化された規則と一致する。
   */
  submittedPrompt?: string;
  promptHook?: UserPromptSubmitDecision;
  humanInput?: HumanPromptInput;
  workflowModeEligible?: boolean;
  /** Context the Mods' `prompt.submit` hooks added; rides the first send. （Mod の `prompt.submit` フックが追加したコンテキスト。最初の送信に載る） */
  promptContext?: readonly string[];
  /**
   * The prompt a Mod submitted with `$.prompt.submit` that this turn runs.
   * No `@path` in it is read, the transcript records it as the Mod's, and
   * the sidecar sees its text rather than the frame the model reads.
   *
   * 日本語
   * Mod が `$.prompt.submit` で送信した、このターンで実行するプロンプト。その中の `@path` は
   * 読み込まれず、トランスクリプトには Mod のものとして記録され、サイドカーにはモデルが読む
   * 枠付きの文面ではなくそのテキストが見える。
   */
  modPrompt?: ModQueuedPrompt;
  /**
   * PromptId minted by the backend (`nextLivePromptId`) at submit time so
   * the user item and this request share the checkpoint key. Omitted → one
   * is minted here (first turn of a session, …).
   *
   * 日本語
   * 送信時にバックエンドが（`nextLivePromptId` で）発行した PromptId。ユーザーアイテムと
   * このリクエストが同じチェックポイントのキーを共有するためのもの。省略時はここで発行する
   * （セッションの最初のターンなど）。
   */
  promptId?: string;
  /** Called once UserPromptSubmit admits the prompt, before its request. （UserPromptSubmit がプロンプトを受理した時点で、リクエスト送信前に 1 回呼ばれる） */
  onPromptAdmitted?: () => void;
  /** Sees every event of the turn's model streams, as the client sent it. （ターン内のモデルストリームの全イベントを、クライアントが送出したそのままの形で受け取る） */
  onStreamEvent?: (event: ServerLlmStreamEvent) => void;
  /** Called when every tool of a round was cancelled, which ends the turn. （1 ラウンドのツールがすべてキャンセルされたときに呼ばれる。その場合ターンは終了する） */
  onToolsCancelled?: () => void;
  onExecutingShells?: (calls: readonly ExecutingShellCall[]) => void;
}

/**
 * Next mode in the Shift+Tab cycle (unset mode cycles from DEFAULT). Cycles
 * core's own `APPROVAL_MODES`, so the order cannot drift from the enum ink
 * walks; an unknown mode indexes to -1 and wraps to entry 0, as ink does.
 *
 * 日本語
 * Shift+Tab による切り替えサイクルでの次のモード（未設定のモードは DEFAULT から循環する）。
 * core 自身の `APPROVAL_MODES` を循環するので、ink がたどる enum と順序がずれることは無い。
 * 未知のモードはインデックス -1 となり、ink と同様に先頭（0 番目）へ折り返す。
 */
export function nextApprovalMode(
  current: ApprovalMode | undefined,
): ApprovalMode {
  const idx = APPROVAL_MODES.indexOf(current ?? ApprovalMode.DEFAULT);
  return APPROVAL_MODES[(idx + 1) % APPROVAL_MODES.length];
}

/** A scheduler call parked in `awaiting_approval`, tracked by the backend. （`awaiting_approval` 状態で保留中のスケジューラ呼び出し。バックエンドが追跡する） */
export interface WaitingCallInfo {
  callId: string;
  name: string;
  confirmationDetails: ToolCallConfirmationDetails;
}

// 【補足】実行中のシェルツール呼び出し。pid はプロセス ID、promoteAbortController は
// 【推測】フォアグラウンド実行中のシェルをバックグラウンドへ昇格させる際に使う中断制御。
export interface ExecutingShellCall {
  callId: string;
  pid?: number;
  promoteAbortController?: AbortController;
}

// ink useGeminiStream EDIT_TOOL_NAMES parity (AUTO_EDIT auto-approves edits only).
// ink の useGeminiStream にある EDIT_TOOL_NAMES と同等（AUTO_EDIT は編集系だけを自動承認する）。
const EDIT_TOOL_NAMES = new Set([
  ToolNames.EDIT,
  'replace', // legacy alias, may still arrive from older providers （旧来の別名。古いプロバイダーからまだ届くことがある）
  ToolNames.WRITE_FILE,
  ToolNames.NOTEBOOK_EDIT,
]);

/**
 * Waiting calls an approval-mode switch auto-confirms with ProceedOnce (ink
 * useGeminiStream handleApprovalModeChange parity): YOLO approves every
 * waiting call, AUTO_EDIT only edit tools; calls flagged hideAlwaysAllow
 * (explicit-interaction / PM ask rules) are never auto-approved. Other mode
 * switches auto-approve nothing.
 *
 * 日本語
 * 承認モードを切り替えたときに ProceedOnce で自動確認される待機中の呼び出し（ink の
 * useGeminiStream の handleApprovalModeChange と同等）。YOLO は待機中の呼び出しをすべて
 * 承認し、AUTO_EDIT は編集ツールだけを承認する。hideAlwaysAllow フラグ付きの呼び出し
 * （明示的な対話が必要なもの / PM の ask ルール）は決して自動承認しない。それ以外のモードへの
 * 切り替えでは何も自動承認しない。
 * 【補足】`'hideAlwaysAllow' in details` は、確認詳細のユニオン型のうちそのプロパティを
 * 持つ種類かどうかを判定する型ガード（in 演算子による絞り込み）。
 */
export function selectAutoApprovals(
  newMode: ApprovalMode,
  waiting: readonly WaitingCallInfo[],
): WaitingCallInfo[] {
  if (newMode !== ApprovalMode.YOLO && newMode !== ApprovalMode.AUTO_EDIT) {
    return [];
  }
  let calls = waiting.filter((call) => {
    const details = call.confirmationDetails;
    return !('hideAlwaysAllow' in details && details.hideAlwaysAllow === true);
  });
  if (newMode === ApprovalMode.AUTO_EDIT) {
    calls = calls.filter((call) => EDIT_TOOL_NAMES.has(call.name));
  }
  return calls;
}

// Cross-turn prompt counter for the ink-parity promptId
// (`sessionId########promptCount`, useGeminiStream.ts:3287).
//
// ink と同等の promptId（`sessionId########promptCount`、useGeminiStream.ts:3287）を作るための、
// ターンをまたぐプロンプトカウンタ。
let promptCount = 0;

/** Test/demo seam: reset the module prompt counter. （テスト/デモ用の差し込み口: モジュールのプロンプトカウンタをリセットする） */
export function resetPromptCountForTesting(): void {
  promptCount = 0;
}

/**
 * Ink-parity promptId (`sessionId########promptCount`): minted once per turn
 * at submit time so the echoed user item and the model request share the key
 * file checkpoints are recorded under.
 *
 * 日本語
 * ink と同等の promptId（`sessionId########promptCount`）。送信時にターンごとに 1 回発行され、
 * エコーされたユーザーアイテムとモデルへのリクエストが、ファイルのチェックポイントを記録する
 * キーを共有できるようにする。
 * 【補足】セッション再開時は、再開した会話のターン数より小さい番号を振らないよう
 * promptCount を引き上げる。commands-dispatch.ts などから呼ばれる。
 */
export function nextLivePromptId(config: Config): string {
  const sessionId = config.getSessionId();
  const resumedRecords =
    config.getResumedSessionData?.()?.conversation.messages;
  if (resumedRecords?.length) {
    promptCount = Math.max(
      promptCount,
      computeInitialTurnFromHistory(resumedRecords, sessionId) + 1,
    );
  }
  const id = `${sessionId}########${promptCount}`;
  promptCount += 1;
  return id;
}

/**
 * Single-consumer async queue: lets the scheduler's output callbacks enqueue
 * neutral events while the generator is awaiting tool completion, so live
 * tool output streams instead of arriving in one lump at the end.
 *
 * 日本語
 * 単一コンシューマの非同期キュー: ジェネレータがツールの完了を await している間も、
 * スケジューラの出力コールバックが中立イベントを積めるようにする。これによりライブの
 * ツール出力が、最後にひとかたまりで届くのではなく逐次ストリームされる。
 * 【補足】仕組み: next() はバッファが空なら Promise を作って resolve 関数を wake に保存し
 * 待機する。push()/close() が wake() を呼ぶと待機が解除される。Java の BlockingQueue に
 * 近いが、スレッドではなくイベントループ上の Promise で待つ点が異なる。
 */
function createEventQueue<T>() {
  const buffer: T[] = [];
  let wake: (() => void) | null = null;
  let closed = false;
  return {
    push(item: T) {
      if (closed) return;
      buffer.push(item);
      wake?.();
    },
    close() {
      closed = true;
      wake?.();
    },
    async next(): Promise<T | undefined> {
      for (;;) {
        if (buffer.length > 0) return buffer.shift();
        if (closed) return undefined;
        // Registration happens synchronously before the await yields, so a
        // push can never land between the empty check and the waiter.
        //
        // 待機関数の登録は await で制御を譲る前に同期的に行われるので、空チェックと
        // 待機登録の間に push が割り込むことはあり得ない。
        // 【補足】Promise のコンストラクタに渡した関数（executor）は同期的に即実行される。
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    },
  };
}

/**
 * One `@path` read as the tool card ink renders through `handleAtCommand`'s
 * `addItem` (a `tool_group` history item): start → result → end, so the card
 * is already settled when it lands and a failed read explains itself.
 *
 * 日本語
 * `@path` の読み込み 1 件を、ink が `handleAtCommand` の `addItem`（`tool_group` 履歴
 * アイテム）経由で描画するツールカードとして表す: start → result → end の順なので、
 * カードは追加された時点で既に確定しており、読み込みに失敗した場合もその理由が表示される。
 */
function atMentionCardEvents(
  display: IndividualToolCallDisplay,
): OpenTuiStreamEvent[] {
  const events: OpenTuiStreamEvent[] = [
    {
      type: 'tool-start',
      id: display.callId,
      tool: display.name,
      title: display.description,
    },
  ];
  const result = toolResultEvent(display.callId, display.resultDisplay);
  if (result) events.push(result);
  const failed = display.status === ToolCallStatus.Error;
  events.push({
    type: 'tool-end',
    id: display.callId,
    success: !failed,
    summary: failed ? 'error' : 'ok',
  });
  return events;
}

/**
 * ink parity (use-llm-stream `processQuery` for a fresh turn): `@path`
 * mentions are expanded where the prompt enters the stream, never at the
 * composer, so the transcript keeps what the user typed and queued text that
 * survives to become the next turn is expanded by the time it reaches the
 * model. Text drained mid-turn goes through the same expansion —
 * {@link resolveSteeredPromptParts} adds the read deadline ink puts on that
 * hop ({@link expandAtMentions}'s caller waits indefinitely).
 *
 * `events` carries the read cards even when the expansion declines — the one
 * decline is a failed read, and ink reports it instead of sending the
 * unexpanded text.
 *
 * 日本語
 * ink と同等（新しいターンでの use-llm-stream の `processQuery`）: `@path` メンションは
 * 入力欄ではなく、プロンプトがストリームに入る地点で展開される。そのためトランスクリプトには
 * ユーザーが入力したとおりのテキストが残り、キューに残って次のターンになったテキストも
 * モデルに届くまでに展開される。ターン途中で取り出したテキストも同じ展開を通る。
 * {@link resolveSteeredPromptParts} は ink がその経路に設ける読み込みの期限を追加する
 * （{@link expandAtMentions} の呼び出し元は無期限に待つ）。
 *
 * `events` は展開が辞退された場合でも読み込みカードを運ぶ。辞退は読み込み失敗の 1 通り
 * だけで、ink は展開前のテキストを送らずにその失敗を報告する。
 * 【補足】読み込みカードが 1 枚でもあれば（成否を問わず）、それらのイベントすべてに同じ
 * 正規履歴 ID の tool_group アイテムを紐づける（allocateCanonicalHistoryId() で採番）。
 */
async function expandAtMentions(
  config: Config,
  query: string,
  signal: AbortSignal,
): Promise<{
  parts: PartListUnion;
  events: OpenTuiStreamEvent[];
  declined: boolean;
}> {
  const result = await handleAtCommand({
    query,
    config,
    onDebugMessage: (message) => config.getDebugLogger().debug(message),
    messageId: Date.now(),
    signal,
  });
  const events = (result.toolDisplays ?? []).flatMap(atMentionCardEvents);
  if (result.toolDisplays?.length) {
    const source: HistoryItem = {
      id: allocateCanonicalHistoryId(),
      type: 'tool_group',
      tools: result.toolDisplays,
    };
    for (const event of events) {
      event.historyId = source.id;
      event.canonicalHistoryItem = source;
    }
  }
  if (!result.shouldProceed || result.processedQuery === null) {
    return { parts: query, events, declined: true };
  }
  return { parts: result.processedQuery, events, declined: false };
}

// 【補足】@path 展開後のパーツ（expanded）に、元の入力に含まれていたテキスト以外の
// パーツ（貼り付け画像などの添付）を付け足して失わないようにする。
// 元が単なる文字列なら添付は無いので展開結果をそのまま返す。
function retainAttachments(
  expanded: PartListUnion,
  original: PartListUnion,
): PartListUnion {
  if (typeof original === 'string') return expanded;
  return [
    ...normalizeParts(expanded),
    ...normalizeParts(original).filter((part) => part.text === undefined),
  ];
}

/**
 * The per-turn model override as the vision bridge sees it — ink's two coupled
 * refs. A trailing NUL on `current` marks the bridge's own full-turn pick;
 * `inline` means the override came from `submit_prompt` and wins over the
 * bridge for the whole turn.
 *
 * 日本語
 * vision ブリッジから見たターン単位のモデル上書き。ink の 2 つの連動する ref に相当する。
 * `current` の末尾の NUL 文字（'\0'）は、ブリッジ自身がターン全体用に選んだモデルである
 * ことを示す。`inline` は上書きが `submit_prompt` 由来であることを意味し、ターン全体を
 * 通じてブリッジより優先される。
 * 【補足】オブジェクトとして渡し、関数内で current を書き換えることで呼び出し元にも
 * 結果が伝わる（参照渡し的な使い方）。
 */
interface TurnModelOverride {
  current: string | undefined;
  inline: boolean;
}

/**
 * ink parity (use-llm-stream checkImageFormatsSupport, U-27): true when a part
 * carries an image MIME outside the acceptance list. The check uses the wide
 * acceptance set while the warning text lists the narrower pipeline set —
 * core's own quirk, ported as-is. ink's helper also returns `hasImages` and the
 * offending mime list, but no caller reads either there or here, so the port
 * keeps only the verdict both hops use.
 *
 * 日本語
 * ink と同等（use-llm-stream の checkImageFormatsSupport、U-27）: パーツに受け入れリスト外の
 * 画像 MIME タイプが含まれていれば true。判定には広い受け入れ集合を使い、警告文には
 * より狭いパイプライン対応集合を列挙する。これは core 自身の癖であり、そのまま移植した。
 * ink のヘルパーは `hasImages` と問題のある MIME の一覧も返すが、あちらでもこちらでも
 * それを読む呼び出し元が無いため、移植版は両方の経路で使う判定結果だけを残している。
 */
function hasUnsupportedImageFormat(parts: PartListUnion): boolean {
  if (typeof parts === 'string') return false;

  for (const part of Array.isArray(parts) ? parts : [parts]) {
    if (typeof part === 'string') continue;

    let mimeType: string | undefined;

    if (
      'inlineData' in part &&
      part.inlineData?.mimeType?.startsWith('image/')
    ) {
      mimeType = part.inlineData.mimeType;
    }

    if ('fileData' in part && part.fileData?.mimeType?.startsWith('image/')) {
      mimeType = part.fileData.mimeType;
    }

    if (mimeType && !isSupportedImageMimeType(mimeType)) return true;
  }

  return false;
}

/** ink's INFO row: the warning names the formats the pipeline supports. （ink の INFO 行: 警告文はパイプラインが対応する形式を列挙する） */
function imageFormatWarningEvent(): OpenTuiStreamEvent {
  return { type: 'info', text: getUnsupportedImageFormatWarning() };
}

/**
 * ink parity (`applyVisionBridgeIfNeeded`): with a vision bridge configured and
 * a primary model that cannot read images, an image must be converted before it
 * reaches the model — never forwarded as raw `inlineData`. The shape follows the
 * other non-ink port of this hop (acp-integration
 * `Session.#applyBridgeConversionsIfNeeded`) rather than ink's React hook.
 *
 * `null` parts mean "do not send this": the turn stops (fresh hop) or the
 * message is dropped (steering hop), exactly as ink declines.
 *
 * 日本語
 * ink と同等（`applyVisionBridgeIfNeeded`）: vision ブリッジが設定されていて、主モデルが
 * 画像を読めない場合、画像はモデルに届く前に変換しなければならず、生の `inlineData` の
 * まま転送してはならない。形は ink の React フックではなく、この経路のもう 1 つの非 ink
 * 移植（acp-integration の `Session.#applyBridgeConversionsIfNeeded`）に倣っている。
 *
 * パーツが `null` なら「これは送らない」を意味する: ink が辞退するのとまったく同じく、
 * ターンが止まる（新規送信の経路）か、メッセージが捨てられる（ステアリングの経路）。
 *
 * 【補足】処理の分岐:
 *   1. 画像が無い / 既にターン全体のモデルが決まっている / ブリッジ不要 → そのまま返す
 *   2. 画像を扱えるエージェント対応モデルがある → ターン全体をそのモデルに切り替える
 *      （turnModel.current を更新し、画像は残す）
 *   3. それ以外 → runVisionBridge() で画像をテキスト等に変換する（外部の Vision モデルへ
 *      画像が送信されるため、その旨の通知イベントを出す）
 */
async function applyPromptVisionBridge(
  config: Config,
  parts: PartListUnion,
  signal: AbortSignal,
  turnModel: TurnModelOverride,
): Promise<{ parts: PartListUnion | null; events: OpenTuiStreamEvent[] }> {
  const events: OpenTuiStreamEvent[] = [];
  // Every skip path hands back the caller's own parts, untouched and
  // unnormalized — ink does, so a plain text prompt keeps its shape.
  //
  // スキップするすべての経路で、呼び出し元のパーツを手を加えず正規化もせずに返す。
  // ink もそうしており、単純なテキストのプロンプトはその形を保つ。
  if (!hasImageParts(parts)) return { parts, events };
  if (turnModel.current?.endsWith('\0') || turnModel.inline) {
    return { parts, events };
  }
  if (!shouldRunVisionBridge(config)) return { parts, events };
  if (signal.aborted) return { parts: null, events };

  const fullTurnModel = config.getDefaultVisionBridgeModel();
  if (fullTurnModel?.agentCapable) {
    // The whole turn moves to the image-capable model, so the images stay.
    // ターン全体が画像対応モデルへ移るので、画像はそのまま残る。
    const fullTurnParts = normalizeParts(parts).map((part) =>
      clampInlineMediaPart(part),
    );
    if (!hasImageParts(fullTurnParts)) return { parts: fullTurnParts, events };
    turnModel.current = getFullTurnVisionModelSelector(fullTurnModel);
    // ink shows this as a `vision_notice` row; OpenTUI has no separate notice
    // kind, so it rides the info row the bridge's own text already fills.
    //
    // ink はこれを `vision_notice` 行として表示する。OpenTUI には別の通知種別が無いため、
    // ブリッジ自身のテキストが既に使っている info 行に載せる。
    events.push({
      type: 'info',
      text: formatFullTurnVisionNotice(fullTurnModel),
    });
    return { parts: fullTurnParts, events };
  }

  const bridgeResult = await runVisionBridge({ config, parts, signal });
  // One notice either way: the egress disclosure on success, the reason when
  // the attempt failed or cancelled after images had already been sent.
  //
  // どちらの場合も通知は 1 つ: 成功時は外部送信の開示、画像を送った後で試行が失敗または
  // キャンセルされた場合はその理由。
  if (bridgeResult.status !== 'skipped' || bridgeResult.egressOccurred) {
    events.push({
      type: bridgeResult.status === 'failed' ? 'error' : 'info',
      text: formatVisionBridgeNotice(bridgeResult),
    });
  }
  if (signal.aborted) return { parts: null, events };
  if (bridgeResult.applied && bridgeResult.parts != null) {
    return { parts: normalizeParts(bridgeResult.parts), events };
  }
  // No usable replacement: drop the images and proceed on the remaining text.
  // 使える置き換えが無い: 画像を捨て、残りのテキストで続行する。
  const textOnly = splitImageParts(parts).nonImageParts;
  return { parts: textOnly.length > 0 ? textOnly : null, events };
}

/**
 * A retried continuation can pair a tool result the pre-send snapshot did not
 * yet see. Only its real results and their aliases join `handled`.
 *
 * 日本語
 * リトライされた継続送信は、送信前のスナップショットがまだ見ていなかったツール結果と
 * 対になることがある。`handled` に加わるのは、その実際の結果とその別名だけである。
 * 【補足】AgentLoopDuplicateState.handled は「既に処理済みのツール呼び出し ID →
 * フィンガープリント」の Map で、同じツール呼び出しの重複実行を防ぐために使われる
 * 【推測】。引数の `{ handled }` は分割代入（destructuring）でプロパティを取り出している。
 */
function admitRetriedResults(
  client: LlmClient,
  { handled }: AgentLoopDuplicateState,
  prompt: PartListUnion,
): void {
  const retryIds = normalizeParts(prompt).flatMap(({ functionResponse }) => {
    const id = functionResponse?.id;
    return id && !handled.has(id) ? [id] : [];
  });
  if (retryIds.length === 0) return;
  const repaired = client.getSynthesizedRepairCallIds();
  const fingerprints = client.getHistoryToolCallFingerprints(
    new Set(retryIds.filter((id) => !repaired.has(id))),
  );
  for (const [id, fingerprint] of fingerprints) {
    if (!handled.has(id)) handled.set(id, fingerprint);
  }
}

/** Rejects as soon as `signal` fires, so a read that ignores it cannot park the boundary. （`signal` が発火した瞬間に reject する。シグナルを無視する読み込みがあっても境界で止まり続けないようにするため） */
// 【補足】Promise.race() と組み合わせて「中断されたら即座に諦める」ために使う。
// `{ once: true }` でリスナーは 1 回呼ばれると自動的に解除される。
function abortRejection(signal: AbortSignal): Promise<never> {
  return new Promise<never>((_, reject) => {
    const rejectWithAbort = () =>
      reject(
        signal.reason ?? new Error('Mid-turn @ command resolution aborted'),
      );
    if (signal.aborted) rejectWithAbort();
    else signal.addEventListener('abort', rejectWithAbort, { once: true });
  });
}

// ink's MID_TURN_AT_COMMAND_RESOLVE_TIMEOUT_MS: a hung read must not hold the
// sampling boundary open indefinitely.
//
// ink の MID_TURN_AT_COMMAND_RESOLVE_TIMEOUT_MS に相当: 応答の無い読み込みがサンプリング境界を
// 無期限に開いたままにしてはならない。
const MID_TURN_STEER_READ_TIMEOUT_MS = 10_000;

// 【補足】resolveSteeredPromptParts() の戻り値。ステアリング入力を解決した結果を、
// モデルへ送るパーツ・UI イベント・記録用データ・キューへ戻すものなどに分けて返す。
interface SteeredPromptResolution {
  // 【補足】辞退された（送らない）メッセージについての通知イベント。
  declinedEvents: OpenTuiStreamEvent[];
  /** User content for the model, segments joined by a blank line as ink joins them. （モデルへ送るユーザーコンテンツ。ink と同じく各セグメントを空行で連結したもの） */
  parts: Part[];
  /**
   * Per message, in order: its read cards and bridge notices, then its USER
   * echo (U-12). One flat list so a multi-message steer renders the way ink's
   * `accept()` does — cards₁ row₁ cards₂ row₂ — not all cards then all rows.
   * Discarded when the hop is restored.
   *
   * 日本語
   * メッセージごとに順番に、その読み込みカードとブリッジ通知、続いてその USER エコー（U-12）。
   * 1 つの平坦なリストにしているので、複数メッセージのステアリングは ink の `accept()` と
   * 同じく cards₁ row₁ cards₂ row₂ の順に描画される（全カードの後に全行、ではない）。
   * その経路がキューへ戻される場合は破棄される。
   */
  events: OpenTuiStreamEvent[];
  /**
   * Per surviving message: its own parts and display text, for the chat
   * recorder (U-32) — ink's accept() records each message this way so a
   * steer survives /resume. Empty when the hop is restored.
   *
   * 日本語
   * 生き残ったメッセージごとの、それ自身のパーツと表示テキスト。チャット記録（U-32）用。
   * ink の accept() は各メッセージをこの形で記録するので、ステアリングが /resume 後も残る。
   * その経路がキューへ戻される場合は空になる。
   */
  recordings: SteeredMessageRecording[];
  /** Submissions to put back at the front of the queue on an aborted hop. （中断された経路でキューの先頭へ戻す送信内容） */
  restore?: OpenTuiSteeringSubmission[];
  // 【補足】受理されてモデルへ送られる送信内容（onAcceptedSteering で UI に通知される）。
  accepted: OpenTuiSteeringSubmission[];
}

// 【補足】ステアリングされたメッセージ 1 件分の記録（チャットレコーダーに保存される）。
interface SteeredMessageRecording {
  message: string;
  parts: Part[];
}

/**
 * ink parity (`resolveSteeredMessages`): what the composer queued mid-turn is
 * resolved the same way an idle submission is — `@path` expansion, then the
 * prompt-side vision bridge — before it rides to the model as steering.
 *
 * Slash interception and goal-permit recording stay with their command owner.
 * Successful read cards and echoes commit with core's history acceptance.
 * Explicit declines publish their notices when resolution consumes them.
 *
 * 日本語
 * ink と同等（`resolveSteeredMessages`）: ターン途中に入力欄がキューに積んだものは、
 * アイドル時の送信と同じ方法（`@path` 展開、次にプロンプト側の vision ブリッジ）で解決されて
 * から、ステアリングとしてモデルへ送られる。
 *
 * スラッシュコマンドの横取りとゴール許可の記録は、そのコマンドの担当側に任せる。
 * 成功した読み込みカードとエコーは、core が履歴を受理したときに確定する。
 * 明示的な辞退は、解決処理がそれを消費したときに通知を公開する。
 *
 * 【補足】メッセージごとの手順:
 *   1. 中断済みなら restore()（全件をキューへ戻す結果）を返す
 *   2. `@` コマンドなら期限付き（10 秒）で @path を展開。失敗・辞退なら declinedEvents へ
 *   3. vision ブリッジを適用。null なら辞退
 *   4. UserPromptSubmit フックを実行。blockReason があればブロック（キューには戻さない）
 *   5. 受理: パーツを segments に積み、USER エコーイベント（sentToModel: false）を追加
 * 最後に各セグメントを '\n\n' のテキストパーツで区切って 1 つのパーツ配列にまとめる。
 */
async function resolveSteeredPromptParts(
  config: Config,
  submissions: readonly OpenTuiSteeringSubmission[],
  signal: AbortSignal,
  turnModel: TurnModelOverride,
): Promise<SteeredPromptResolution> {
  const blocked = new Set<OpenTuiSteeringSubmission>();
  const declinedEvents: OpenTuiStreamEvent[] = [];
  // 【補足】restore(): 中断時の戻り値を作るクロージャ。ブロック済みのもの以外を
  // キューへ戻す対象として返し、モデルへは何も送らない。
  const restore = (): SteeredPromptResolution => ({
    parts: [],
    events: [],
    declinedEvents,
    recordings: [],
    restore: submissions.filter((submission) => !blocked.has(submission)),
    accepted: [],
  });
  const events: OpenTuiStreamEvent[] = [];
  const segments: Part[][] = [];
  const recordings: SteeredMessageRecording[] = [];
  const accepted: OpenTuiSteeringSubmission[] = [];

  for (const submission of submissions) {
    const message = submission.text;
    const messageEvents: OpenTuiStreamEvent[] = [];
    if (signal.aborted) return restore();
    let resolved: PartListUnion = submission.content;
    if (isAtCommand(message)) {
      const deadline = new AbortController();
      // 【補足】AbortSignal.any() は、ターン全体の中断と読み込み期限のどちらかが
      // 発火すれば発火する合成シグナルを作る。
      const readSignal = AbortSignal.any([signal, deadline.signal]);
      const timer = setTimeout(() => {
        deadline.abort(new Error('Mid-turn @ command resolution timed out'));
      }, MID_TURN_STEER_READ_TIMEOUT_MS);
      let expanded: Awaited<ReturnType<typeof expandAtMentions>>;
      try {
        expanded = await Promise.race([
          expandAtMentions(config, message, readSignal),
          abortRejection(readSignal),
        ]);
      } catch (error) {
        const reason = getErrorMessage(error);
        config.getDebugLogger().debug(`Mid-turn @ command failed: ${reason}`);
        if (signal.aborted) return restore();
        declinedEvents.push({
          type: 'warning',
          text: `Could not attach file: ${reason}`,
        });
        continue;
      } finally {
        clearTimeout(timer);
      }
      messageEvents.push(...expanded.events);
      if (expanded.declined) {
        if (signal.aborted) return restore();
        declinedEvents.push(...messageEvents);
        continue;
      }
      resolved = retainAttachments(expanded.parts, submission.content);
    }

    const bridged = await applyPromptVisionBridge(
      config,
      resolved,
      signal,
      turnModel,
    );
    messageEvents.push(...bridged.events);
    if (bridged.parts === null) {
      if (signal.aborted) return restore();
      declinedEvents.push(...messageEvents);
      continue;
    }
    let decision = submission.promptHook;
    try {
      // 【補足】`??=` は左辺が null/undefined のときだけ代入する（既にフック判定済みなら
      // 再実行しない）。
      decision ??= await runUserPromptSubmit(
        config,
        message,
        submission.submittedPrompt,
        signal,
      );
    } catch (error) {
      decision = signal.aborted
        ? undefined
        : { blockReason: getErrorMessage(error) };
    }
    if (decision && !signal.aborted) submission.promptHook = decision;
    if (decision?.blockReason !== undefined) {
      blocked.add(submission);
      declinedEvents.push({
        type: 'warning',
        text: `UserPromptSubmit blocked: ${decision.blockReason}`,
      });
      continue;
    }
    if (signal.aborted) return restore();
    events.push(...messageEvents);
    const messageParts = normalizeParts(bridged.parts);
    if (decision?.additionalContext) {
      messageParts.push(
        createUserPromptSubmitContextPart(decision.additionalContext),
      );
    }
    // U-27 (ink :3313-3327): the steering hop checks the resolved parts too.
    // U-27（ink :3313-3327）: ステアリングの経路でも解決後のパーツを検査する。
    if (hasUnsupportedImageFormat(messageParts)) {
      events.push(imageFormatWarningEvent());
    }
    if (messageParts.length > 0) segments.push(messageParts);
    accepted.push(submission);
    recordings.push({ message, parts: messageParts });
    // U-12 (ink accept() :3359-3367): `sentToModel: false` — the steer rides
    // the tool boundary, not a standalone user turn. Not coupled to this
    // message's own parts: accept() echoes every message it recorded. The one
    // residual divergence (ink drops a hop whose joined parts came out empty,
    // :3394) is documented in the batch-9 design doc.
    //
    // U-12（ink accept() :3359-3367）: `sentToModel: false` — ステアリングは独立した
    // ユーザーターンではなく、ツール境界に乗って送られる。このメッセージ自身のパーツとは
    // 連動しない: accept() は記録したすべてのメッセージをエコーする。残る唯一の相違点
    // （連結後のパーツが空になった経路を ink は捨てる、:3394）は batch-9 の設計文書に記載されている。
    events.push({ type: 'user', text: message, sentToModel: false });
  }

  const parts: Part[] = [];
  for (const segment of segments) {
    if (parts.length > 0) parts.push({ text: '\n\n' });
    parts.push(...segment);
  }
  return { parts, events, declinedEvents, recordings, accepted };
}

/**
 * Single shared `config.initialize()` flight for the OpenTUI app. Core joins
 * in-flight callers and reports a settled success as "Config was already
 * initialized"; failures retain their original rejection. The guard gives
 * startup, command loading and every turn the same flight and preserves its
 * result, including Mod readiness, for later awaiters.
 *
 * 日本語
 * OpenTUI アプリ全体で共有する、単一の `config.initialize()` 実行。core は実行中の呼び出し元を
 * 合流させ、既に成功で確定していれば "Config was already initialized" として報告する。
 * 失敗した場合は元の reject を保持する。このガードにより、起動処理・コマンド読み込み・
 * 各ターンが同じ初期化処理を共有し、その結果（Mod の準備完了を含む）を後から待つ側のために
 * 保持する。
 * 【補足】WeakMap はキー（Config）がガベージコレクションされるとエントリも消える Map。
 * Config ごとに 1 つの初期化 Promise をキャッシュする（Java の WeakHashMap に相当）。
 */
const initializationPromises = new WeakMap<Config, Promise<void>>();

// 【補足】Config の初期化を 1 回だけ実行し、全員に同じ Promise を返す。
// start-opentui-ui.tsx / commands-dispatch.ts / slash-dispatch.ts と、各ターンの開始時に呼ばれる。
export function ensureConfigInitialized(config: Config): Promise<void> {
  const pending = initializationPromises.get(config);
  if (pending) return pending;
  const started = config
    .initialize()
    .catch((err) => {
      // A caller that initialized elsewhere already won: its settled success
      // reports as core's re-entry error. A settled failure retains its
      // original rejection — the real error must surface, and core has
      // no retry either way, so the rejected promise stays cached for awaiters.
      //
      // 別の場所で初期化した呼び出し元が既に勝っている: その成功済みの結果は core の再入エラー
      // として報告される。確定した失敗は元の reject を保持する。本当のエラーを表に出す必要が
      // あり、core はいずれにせよリトライしないので、reject された Promise を待つ側のために
      // キャッシュしたままにする。
      if (
        err instanceof Error &&
        err.message === 'Config was already initialized'
      ) {
        return;
      }
      getInteractiveModSession(config)?.failStartup(err);
      throw err;
    })
    .then(async () => {
      // Every OpenTUI transcript row is drawn again on change, so reply and
      // thinking rows are offered in both screen modes.
      //
      // OpenTUI のトランスクリプトの行は変化があるたびに描き直されるので、応答行と思考行は
      // どちらの画面モードでも提供される。
      // 【補足】Mod（拡張）セッションに、UI のどの領域へ描画できるかと、プロンプト送信機能を
      // 持つことを伝えて初期化する。
      await getInteractiveModSession(config)?.initialize(
        ['AbovePrompt', 'AssistantMessage', 'Thinking'],
        {
          prompts: true,
          runsPrompts: true,
        },
      );
    });
  // Fire-and-forget callers (the entry) must not trip unhandled-rejection
  // handling; awaiters still receive the rejection.
  //
  // 投げっぱなし（fire-and-forget）の呼び出し元（エントリポイント）で未処理の reject として
  // 扱われないようにする。await する側には引き続き reject が届く。
  started.catch(() => {});
  initializationPromises.set(config, started);
  return started;
}

// How long a turn waits for a startup initialization that is already in
// flight to create the chat. Bounded so a config that never finishes
// initializing still reports its own error instead of hanging the prompt.
//
// 既に実行中の起動時初期化がチャットを作成するまで、ターンが待つ時間。上限を設けているのは、
// 初期化が終わらない設定でもプロンプトを固まらせず、その設定自身のエラーを報告させるため。
export const STARTUP_CHAT_WAIT_MS = 15_000;
const STARTUP_CHAT_POLL_MS = 100;

// 【補足】ツール呼び出しで終わったターンについて、ゴール（/goal）機能のターン終了処理を行う。
// - permit（ゴールのターン許可）をまだこのターンが保持しているか ownsPermit() で確認する。
// - runtime.finishTurn() が検証（verifier）を走らせ、その間のゴール状態変化を
//   GoalState イベントとして集めて返す。
// - 中断（Esc）されたら pauseGoal() でゴールを一時停止し、失敗時も理由付きで一時停止する。
// livePromptEvents() 後半、ツールやフックがターンを終わらせた分岐から呼ばれる。
async function finishToolGoalTurn(
  config: Config,
  promptId: string,
  permit: GoalTurnPermit,
  signal: AbortSignal,
  isCurrentSession: () => boolean,
): Promise<ServerLlmStreamEvent[]> {
  if (!isCurrentSession()) return [];
  const runtime = config.getGoalRuntime();
  const ownsPermit = () => {
    if (!isCurrentSession()) return false;
    const admitted = runtime.permitForTurn(promptId);
    return (
      admitted?.turnId === permit.turnId &&
      admitted.goalId === permit.goalId &&
      admitted.revision === permit.revision
    );
  };
  if (!ownsPermit()) return [];

  const events: ServerLlmStreamEvent[] = [];
  const unsubscribe = runtime.subscribe((value, cause) => {
    if (
      value.goal?.goalId === permit.goalId &&
      value.goal.revision === permit.revision
    )
      events.push({ type: LlmEventType.GoalState, value, cause });
  });
  let finishing = false;
  const pauseGoal = async (reason: string) => {
    try {
      if (!isCurrentSession()) return;
      if (!ownsPermit()) {
        // The runtime releases the permit before awaiting its verifier.
        // ランタイムは検証処理（verifier）を await する前に許可を解放する。
        // 【補足】そのため finishTurn() 中（finishing）で verifying 状態なら、許可を
        // 失っていても同じゴール・同じリビジョンである限り一時停止してよい。
        if (!finishing) return;
        const { goal, activity } = runtime.getSnapshot();
        if (
          activity !== 'verifying' ||
          goal?.goalId !== permit.goalId ||
          goal.revision !== permit.revision
        )
          return;
      }
      await runtime.dispatch({
        action: 'pause',
        expectedGoalId: permit.goalId,
        expectedRevision: permit.revision,
        reason,
      });
    } catch (error) {
      liveLogger.warn('Failed to pause the interrupted Goal', error);
    }
  };
  let pauseOnAbort: Promise<void> | undefined;
  const onAbort = () => {
    pauseOnAbort ??= pauseGoal(GOAL_PAUSE_REASON_USER_INTERRUPT);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    if (signal.aborted) onAbort();
    else {
      // The verifier reads the recorded tool results from this turn.
      // 検証処理はこのターンで記録されたツール結果を読む。
      // 【補足】そのため先にチャット記録を flush（ディスクへ書き出し）しておく。
      await config.getChatRecordingService()?.flush();
      if (!signal.aborted && ownsPermit()) {
        finishing = true;
        await runtime.finishTurn(permit);
      }
    }
  } catch (error) {
    if (!signal.aborted && isCurrentSession()) {
      await pauseGoal(goalPauseReasonForFailure(getErrorMessage(error)));
      throw error;
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    await pauseOnAbort;
    unsubscribe();
  }
  return events;
}

// 【補足】livePromptEvents() は本ファイルの中心となる非同期ジェネレータ（async function*）。
// `yield` で 1 イベントずつ呼び出し元へ返し、呼び出し元は `for await (const ev of ...)` で
// 受け取る（live-turn.ts）。Java の Iterator を非同期化したものに近い。
// 大まかな流れ:
//   1. Config の初期化とチャットの準備完了を待つ（最大 STARTUP_CHAT_WAIT_MS）
//   2. 最初の送信前に @path 展開と vision ブリッジを適用
//   3. ループ: モデルへ送信しストリームを中立イベントに変換して yield
//      → ツール呼び出し要求があればスケジューラで承認・実行し、出力を逐次 yield
//      → ツール結果（functionResponse）とステアリング入力を次の送信内容にして繰り返す
//   4. ツール要求が無くなる / 中断 / エラーで終了
/**
 * Sends one user prompt through the real client and yields neutral events.
 * The caller (backend) drains this into the streaming model.
 *
 * The prompt is forwarded as a full `PartListUnion` (string or part list,
 * multimodal parts included) — exactly what `submit_prompt` outcomes carry —
 * and an optional per-turn `modelOverride` travels through
 * `SendMessageOptions` the way useGeminiStream feeds it.
 *
 * 日本語
 * ユーザーのプロンプト 1 件を実際のクライアント経由で送信し、中立イベントを yield する。
 * 呼び出し元（バックエンド）はこれを取り出してストリーミングモデルへ流し込む。
 *
 * プロンプトは完全な `PartListUnion`（文字列またはパーツのリストで、マルチモーダルの
 * パーツも含む）として転送される。これは `submit_prompt` の結果が運ぶものとまったく同じである。
 * また任意のターン単位の `modelOverride` は、useGeminiStream が渡すのと同じ方法で
 * `SendMessageOptions` を通じて伝わる。
 */
export async function* livePromptEvents(
  config: Config,
  prompt: PartListUnion,
  signal?: AbortSignal,
  options?: LivePromptOptions,
): AsyncGenerator<OpenTuiStreamEvent> {
  await ensureConfigInitialized(config);
  const client = config.getGeminiClient();
  // `Config.initialize()` flips its own guard before the work runs, so the
  // boot-time command-registry load owning that flight makes the call above
  // throw while `startChat()` has not run yet. Sending then dies in
  // `getChat()` and the prompt is dropped as "Chat not initialized". The
  // registry self-heal in commands-dispatch bounds the same window; this
  // waits it out so the turn starts against a real chat.
  //
  // Chat existence alone is not readiness: `startChat()` assigns the chat and
  // only then awaits the SessionStart hook, its context and `setTools()`, so
  // releasing on existence sends the session's first prompt with no tool
  // declarations. `setTools()` is the flight's last stage and always writes
  // `tools`, which makes its presence the marker that the chat is complete.
  //
  // `Config.initialize()` は処理の実行前に自身のガードを切り替えるので、起動時のコマンド
  // レジストリ読み込みがその初期化を担っていると、`startChat()` がまだ実行されていないのに
  // 上の呼び出しは例外を投げる（【補足】ensureConfigInitialized() 内で「既に初期化済み」の
  // エラーは握りつぶされるので、実際には即座に resolve する）。その状態で送信すると
  // `getChat()` で失敗し、プロンプトは "Chat not initialized" として捨てられる。
  // commands-dispatch のレジストリの自己修復は同じ時間枠を制限しており、ここではそれを
  // 待ち切ることで、ターンが本物のチャットに対して始まるようにする。
  //
  // チャットが存在するだけでは準備完了ではない: `startChat()` はチャットを代入した後で
  // SessionStart フック、そのコンテキスト、`setTools()` を await するので、存在だけで
  // 待機を解くと、セッション最初のプロンプトがツール宣言なしで送られてしまう。
  // `setTools()` は初期化処理の最終段階で、必ず `tools` を書き込むため、その存在が
  // チャット完成の目印になる。
  // 【補足】STARTUP_CHAT_POLL_MS（100ms）間隔のポーリングで待つ。
  const chatDeadline = Date.now() + STARTUP_CHAT_WAIT_MS;
  const chatReady = () =>
    client.isInitialized() &&
    client.getChat().getGenerationConfig().tools !== undefined;
  while (!chatReady() && Date.now() < chatDeadline && !signal?.aborted) {
    await new Promise((resolve) => setTimeout(resolve, STARTUP_CHAT_POLL_MS));
  }
  // An abort before the send must reach runTurn's catch, not the send path:
  // nothing between here and `sendMessageStream` re-checks the signal for
  // text-only input, so a cancelled prompt would still fire its
  // UserPromptSubmit hooks and leave an entry in the session history.
  //
  // 送信前の中断は送信経路ではなく runTurn の catch に届かなければならない: テキストのみの
  // 入力では、ここから `sendMessageStream` までの間にシグナルを再確認する処理が無いため、
  // キャンセルされたプロンプトでも UserPromptSubmit フックが実行され、セッション履歴に
  // エントリが残ってしまう。
  signal?.throwIfAborted();
  // Expiry with a chat assigned but not ready — the flight is still inside,
  // or died inside, the hook or `setTools()` stage — must not fall through:
  // the send would answer the whole turn with zero tool declarations and no
  // error. Gated so the no-chat branch still surfaces the client's own error.
  //
  // チャットは代入済みだが準備ができていない状態で期限切れになった場合（初期化処理がまだ
  // フックか `setTools()` の段階の中にいるか、その中で失敗した）、処理を先へ進めてはならない:
  // 送信するとターン全体がツール宣言ゼロかつエラー無しで応答されてしまう。チャットが無い
  // 分岐ではクライアント自身のエラーが表に出るよう、条件で絞っている。
  if (client.isInitialized() && !chatReady()) {
    throw new Error(
      `Timed out after ${STARTUP_CHAT_WAIT_MS}ms waiting for the startup chat to become ready`,
    );
  }
  // 【補足】current(): このターンがまだ UI 上の「現在のターン」か（新しいターンや
  // セッション切り替えで古いターンを無効化するため）。isCurrentSession() はさらに
  // セッション ID が変わっていないことも確認する。
  const sessionId = config.getSessionId();
  const current = () => options?.isCurrentTurn?.() !== false;
  const isCurrentSession = () =>
    current() && config.getSessionId() === sessionId;
  const dualOutput = options?.dualOutput;
  const promptId = options?.promptId ?? nextLivePromptId(config);
  const abort = signal ?? new AbortController().signal;
  // Read per boundary rather than once: the vision bridge can pick a full-turn
  // model mid-turn, and the rest of the turn then stays on it (ink parity).
  //
  // 一度だけでなく境界ごとに読む: vision ブリッジはターン途中でターン全体用のモデルを
  // 選ぶことがあり、その後のターンはそのモデルのままになる（ink と同等）。
  const turnModel: TurnModelOverride = {
    current: options?.retry
      ? options.retry.modelOverride
      : options?.modelOverride,
    inline: options?.retry
      ? options.retry.inlineModelOverride
      : options?.modelOverride !== undefined,
  };
  // 【補足】createEventMapper() は core の LLM ストリームイベントを OpenTuiStreamEvent の
  // 配列へ変換する関数を作る（event-adapter.ts）。
  const map = createEventMapper({
    // ink handleErrorEvent parity: auth-aware formatting. The Ctrl+Y retry
    // hint travels on the error event's `hint` field (ErrorMessage renders
    // it inline in secondary color).
    //
    // ink の handleErrorEvent と同等: 認証方式を考慮したエラー整形。Ctrl+Y による
    // リトライのヒントはエラーイベントの `hint` フィールドに載る（ErrorMessage がそれを
    // 補助色でインライン描画する）。
    formatError: (error) => {
      try {
        return parseAndFormatApiError(
          error,
          config.getContentGeneratorConfig()?.authType,
          t,
        );
      } catch {
        return error instanceof Error ? error.message : String(error);
      }
    },
    getModelName: () => turnModel.current ?? config.getModel(),
    getMaxSessionTurns: () => config.getMaxSessionTurns(),
  });
  // 【補足】環境変数 QWEN_OPENTUI_DEBUG が設定されていれば、イベント種別を
  // /tmp/opentui-events.log に追記するデバッグモードになる。
  const dbg = process.env['QWEN_OPENTUI_DEBUG'];

  // The ink app drives tool EXECUTION via useReactToolScheduler: the client
  // only yields `tool_call_request` and ends the turn, then the UI schedules
  // the tool and submits the functionResponses to continue. Replicate that
  // loop here so tools actually run under OpenTUI (drain -> schedule ->
  // submit results -> drain again).
  //
  // ink アプリは useReactToolScheduler でツールの「実行」を駆動する: クライアントは
  // `tool_call_request` を yield してターンを終えるだけで、その後 UI がツールを
  // スケジュールし、functionResponse を送信して続行する。OpenTUI でもツールが実際に
  // 動くよう、ここで同じループを再現する（取り出し → スケジュール → 結果を送信 →
  // 再び取り出し）。
  let nextPrompt: PartListUnion = options?.retry?.content ?? prompt;
  // Provenance marks user-typed text: the composer submit and the follow-on
  // turn built from the mid-turn queue both carry it. A slash command's
  // generated `submit_prompt` payload does not, and ink never expands that
  // one (processQuery returns it before its own isAtCommand check).
  //
  // 出所情報（provenance）はユーザーが入力したテキストを示す: 入力欄からの送信と、
  // ターン途中のキューから作られた後続ターンの両方がこれを持つ。スラッシュコマンドが生成した
  // `submit_prompt` のペイロードは持たず、ink もそれを展開しない（processQuery は自身の
  // isAtCommand チェックより前にそれを返す）。
  const typedText =
    typeof prompt === 'string' ? prompt : collectText(normalizeParts(prompt));
  if (
    !options?.toolCall &&
    !options?.retry &&
    !options?.modPrompt &&
    options?.submittedPrompt !== undefined &&
    isAtCommand(typedText)
  ) {
    const expanded = await expandAtMentions(config, typedText, abort);
    for (const ev of expanded.events) yield ev;
    // A failed read reports itself on the card above; ink drops the
    // submission rather than sending the unexpanded text to the model.
    //
    // 読み込みの失敗は上のカード自身が報告する。ink は展開前のテキストをモデルへ送らずに
    // その送信を捨てる。
    if (expanded.declined) return;
    nextPrompt = retainAttachments(expanded.parts, prompt);
  }
  // ink runs the bridge on every query it hands the model
  // (`prepareQueryForLlm`), so an image attached at the composer converts here.
  //
  // ink はモデルに渡すすべてのクエリでブリッジを実行する（`prepareQueryForLlm`）ので、
  // 入力欄で添付された画像はここで変換される。
  if (!options?.toolCall && !options?.retry) {
    const bridged = await applyPromptVisionBridge(
      config,
      nextPrompt,
      abort,
      turnModel,
    );
    for (const ev of bridged.events) yield ev;
    if (bridged.parts === null) return;
    nextPrompt = bridged.parts;
    abort.throwIfAborted();
    // U-27 (ink :3834-3850): the fresh hop checks the user-query parts once,
    // before the send loop — tool-result continuations are never checked.
    //
    // U-27（ink :3834-3850）: 新規送信の経路では、送信ループの前にユーザークエリの
    // パーツを 1 回だけ検査する。ツール結果による継続送信は検査しない。
    if (hasUnsupportedImageFormat(nextPrompt)) {
      yield imageFormatWarningEvent();
    }
  }
  if (!current() || abort.aborted) return;
  if (options?.modPrompt) {
    // As in a headless run: the Mod's text, then which Mod submitted it; a
    // retry of it (Ctrl+Y) reads the same, not as the frame the person typed.
    //
    // ヘッドレス実行と同様: Mod のテキスト、次にどの Mod が送信したか。そのリトライ
    // （Ctrl+Y）も同じ内容として読まれ、人が入力した枠付きの文面としては読まれない。
    // 【補足】dualOutput は【推測】同じ会話を外部（IDE 連携等）にも JSON で出力する
    // ブリッジ。null/undefined のときは `?.` により何もしない。
    dualOutput?.emitUserMessage([{ text: options.modPrompt.text }]);
    dualOutput?.emitSystemMessage('mod_prompt', {
      mod: options.modPrompt.plugin,
    });
  } else if (!options?.toolCall || options.retry)
    dualOutput?.emitUserMessage(normalizeParts(nextPrompt));
  // Core settles this carrier at its request-local history push. Neither a
  // stream event nor a normal empty stream proves that this input was pushed.
  //
  // core はこのキャリアを、リクエスト単位の履歴への追加時に確定させる。ストリーム
  // イベントも通常の空ストリームも、この入力が追加されたことの証明にはならない。
  // 【補足】pendingSteer は次の送信に載せるステアリング入力。core が履歴に取り込めば
  // accept()、取り込まれなければ restore()（キューへ戻す）が呼ばれる。
  let pendingSteer: SteerInput | undefined;
  const acceptedSteerEvents: OpenTuiStreamEvent[] = [];
  let first = true;
  const waitingSeen = new Set<string>();
  // The calls history and this turn already answered, for the shared tool
  // batch, which answers a replay of one in place.
  //
  // 共有ツールバッチ用の、履歴とこのターンで既に応答済みの呼び出し。共有ツールバッチは
  // そのような呼び出しの再実行（リプレイ）にはその場で応答する。
  let duplicates: AgentLoopDuplicateState | undefined;
  // 【補足】ここからエージェントループ本体。1 周 = モデルへの送信 1 回 + ツールバッチ 1 回。
  for (;;) {
    if (!current() || abort.aborted) {
      pendingSteer?.restore();
      return;
    }
    const steerInput = pendingSteer;
    pendingSteer = undefined;
    const prepared: PreparedLiveRequest = {
      content: nextPrompt,
      modelOverride: turnModel.current,
      inlineModelOverride: turnModel.inline,
    };
    let steerAccepted = false;
    // 【補足】carrier: core へ渡すステアリング入力のラッパー。restore() 時に、まだ受理されて
    // いなければ、リトライ用に保存した prepared.content から末尾のステアリング部分を取り除く。
    // `steerInput && {...}` は steerInput が undefined なら undefined を、そうでなければ
    // オブジェクトを返す短絡評価のイディオム。
    const carrier: SteerInput | undefined = steerInput && {
      parts: steerInput.parts,
      accept: () => {
        steerAccepted = true;
        steerInput.accept();
      },
      restore: () => {
        steerInput.restore();
        if (!steerAccepted && steerInput.parts.length > 0) {
          prepared.content = normalizeParts(nextPrompt).slice(
            0,
            -steerInput.parts.length,
          );
        }
      },
    };
    const promptContext = options?.promptHook?.additionalContext
      ? [...(options.promptContext ?? []), options.promptHook.additionalContext]
      : options?.promptContext;
    // 【補足】送信オプション。最初の送信は UserQuery（リトライなら Retry）で、フック結果・
    // モデル上書き・Mod 情報などを条件付きで付ける。2 回目以降はツール結果の返送
    // （ToolResult）でステアリング入力を載せる。`...(cond ? {...} : {})` は条件付きで
    // プロパティを追加するスプレッドのイディオム。
    const sendOptions = first
      ? {
          type: options?.retry
            ? SendMessageType.Retry
            : SendMessageType.UserQuery,
          ...(!options?.retry && options?.workflowModeEligible === true
            ? { workflowModeEligible: true }
            : {}),
          ...(options?.onPromptAdmitted
            ? { onPromptAdmitted: options.onPromptAdmitted }
            : {}),
          ...(!options?.retry && options?.humanInput
            ? { humanInput: options.humanInput }
            : {}),
          ...(turnModel.current ? { modelOverride: turnModel.current } : {}),
          ...(!options?.retry && options?.submittedPrompt
            ? { submittedPrompt: options.submittedPrompt }
            : {}),
          ...(!options?.retry && options?.promptHook
            ? { skipUserPromptSubmit: true as const }
            : {}),
          ...(!options?.retry && promptContext?.length
            ? { promptContext }
            : {}),
          ...(!options?.retry && options?.modPrompt
            ? {
                submittedByMod: options.modPrompt.plugin,
                ...(options.modPrompt.asUser && {
                  submittedAsUser: true as const,
                }),
                // Recall looks for what the Mod asked, not the frame.
                //
                // 記憶の想起（recall）は枠付きの文面ではなく、Mod が尋ねた内容で検索する。
                memoryRecallQuery: options.modPrompt.text,
              }
            : {}),
        }
      : {
          type: SendMessageType.ToolResult,
          ...(turnModel.current ? { modelOverride: turnModel.current } : {}),
          ...(carrier ? { steerInput: carrier } : {}),
        };
    // 【補足】initialTool: クライアント起点で最初にツールを直接実行する場合（モデルを介さない
    // ツール呼び出し。例: スラッシュコマンドの schedule_tool 結果を受けた live-turn.ts の
    // scheduleTool()）。その場合は最初のモデル送信をスキップし、
    // ツール要求を pending に積んで即座にツールカードを表示する。
    const initialTool =
      first && !options?.retry ? options?.toolCall : undefined;
    first = false;
    const pending: ToolCallRequestInfo[] = initialTool
      ? [
          {
            callId: `${initialTool.name}-${randomUUID()}`,
            name: initialTool.name,
            args: initialTool.args,
            isClientInitiated: true,
            prompt_id: promptId,
            executionOrigin: { kind: 'client' },
          },
        ]
      : [];
    const initialToolCallId = pending[0]?.callId;
    if (initialTool?.restoreResponseBinding) {
      initialTool.restoreResponseBinding.executionCallId = initialToolCallId;
    }
    if (initialTool) {
      const request = pending[0];
      yield {
        type: 'tool-start',
        id: request.callId,
        tool: request.name,
        title: request.name,
      };
      const args = formatToolArgs(request.args);
      if (args) yield { type: 'tool-args', id: request.callId, args };
    }
    let streamFailed = false;
    let sharedRound: ReturnType<typeof sharedModelRound> | undefined;
    if (!initialTool) {
      let round: SharedModelRoundResult | undefined;
      options?.onPreparedRequest?.(prepared);
      dualOutput?.startAssistantMessage();
      // Set once the turn read the round to its end; a turn that leaves
      // before then closes the shared round.
      //
      // ターンがラウンドを最後まで読んだ時点で設定される。それより前に抜けるターンは
      // 共有ラウンドを閉じる。
      let roundRead = false;
      try {
        // On the shared agent loop (`experimental.unifiedAgentLoop`), the
        // round and its batch run in one `runAgentLoop` call.
        //
        // 共有エージェントループ（`experimental.unifiedAgentLoop`）上では、ラウンドとその
        // バッチが 1 回の `runAgentLoop` 呼び出しで実行される。
        // 【補足】つまり実装が 2 系統ある: (a) 共有ループ有効時は sharedModelRound() が
        // モデル送信とツール実行をまとめて行う、(b) 無効時は client.sendMessageStream() で
        // ストリームを読み、tool_call_request を pending に集めて、下のスケジューラで実行する。
        const onSharedLoop =
          config.isUnifiedAgentLoopEnabled?.('opentui') === true;
        logAgentLoopEntry(config, 'opentui');
        // Seeded before the turn's first round is sent, so the calls it
        // makes are not taken for replays.
        //
        // ターン最初のラウンドを送信する前に初期値を入れておくので、そのラウンドが行う
        // 呼び出しが再実行（リプレイ）と誤認されることは無い。
        if (onSharedLoop && !duplicates)
          duplicates = {
            handled: new Map(client.getHistoryToolCallFingerprints()),
            responded: new Set<string>(),
          };
        const roundDuplicates = duplicates;
        const useEventBus =
          config.isEventBusAgentLoopEnabled?.('opentui') === true;
        sharedRound =
          onSharedLoop && roundDuplicates
            ? sharedModelRound(
                client,
                { parts: nextPrompt, promptId, options: sendOptions },
                abort,
                {
                  config,
                  duplicates: roundDuplicates,
                  useEventBus,
                  beforeBatch: () => {
                    if (sendOptions.type === SendMessageType.Retry)
                      admitRetriedResults(client, roundDuplicates, nextPrompt);
                  },
                },
              )
            : undefined;
        if (sharedRound)
          liveLogger.debug(
            `model round on the shared agent loop (prompt ${promptId})`,
          );
        const stream =
          sharedRound?.events ??
          client.sendMessageStream(nextPrompt, abort, promptId, sendOptions);
        // 【補足】`for await` でストリームの各イベントを非同期に受け取る。古いターンになったか
        // 中断されたら即座に return する（ジェネレータの終了）。
        for await (const ev of stream) {
          options?.onStreamEvent?.(ev);
          if (!current() || abort.aborted) return;
          dualOutput?.processEvent(ev);
          for (const event of acceptedSteerEvents.splice(0)) yield event;
          if (dbg) {
            try {
              appendFileSync(
                '/tmp/opentui-events.log',
                `${(ev as { type?: string }).type}\n`,
              );
            } catch {
              /* ignore （例外は無視する） */
            }
          }
          // 【補足】リトライやモデルのフォールバックが起きたら、それまでに集めた
          // ツール要求は無効なので捨てる。
          if (!sharedRound) {
            if (ev.type === 'retry' || ev.type === 'model_fallback') {
              pending.length = 0;
            }
            if ((ev as { type?: string }).type === 'tool_call_request') {
              pending.push((ev as { value: ToolCallRequestInfo }).value);
            }
          }
          for (const neutral of map(ev)) {
            if (neutral.type === 'error') streamFailed = true;
            yield neutral;
          }
        }
        round = sharedRound?.result();
        roundRead = true;
      } catch (error) {
        for (const event of acceptedSteerEvents.splice(0)) yield event;
        throw error;
      } finally {
        if (!roundRead) void sharedRound?.close();
        // Covers a synchronous call failure or an unsettled early exit. A
        // carrier already accepted/restored by core makes this a no-op.
        //
        // 同期的な呼び出しの失敗や、確定しないままの早期終了を補う。core が既に
        // accept/restore したキャリアなら、これは何もしない。
        carrier?.restore();
        if (current()) {
          dualOutput?.finalizeAssistantMessage();
          if (round?.stop && round.calls.length > 0) {
            liveLogger.debug('model round stopped before running tools', {
              promptId,
              reason: round.stop,
              callIds: round.calls.map(({ callId }) => callId),
            });
            // Close this attempt's tool uses before yielding the cancelled cards.
            //
            // キャンセル済みカードを yield する前に、この試行のツール使用を閉じる。
            const message = `Tool skipped because the model round stopped (${round.stop}).`;
            for (const call of round.calls) {
              dualOutput?.emitToolResult(
                call,
                createNotStartedToolErrorResponse(call, message),
              );
            }
          }
        }
      }
      let flushed = false;
      try {
        for (const event of acceptedSteerEvents.splice(0)) yield event;
        flushed = true;
      } finally {
        if (!flushed) void sharedRound?.close();
      }
      if (!streamFailed) options?.onPreparedRequest?.(undefined);
      if (round?.stop) {
        // These calls already have visible cards, but will never be scheduled.
        //
        // これらの呼び出しは既に表示カードを持つが、決してスケジュールされない。
        for (const { callId } of round.calls) {
          yield {
            type: 'tool-end',
            id: callId,
            success: false,
            summary: 'cancelled',
          };
        }
        return;
      }
      if (round) pending.push(...round.calls);
    }
    // 【補足】実行すべきツール要求が無い / 中断 / セッションが変わった場合はターン終了。
    // これがエージェントループの正常終了条件（モデルがツールを呼ばずに応答を終えた）。
    if (
      pending.length === 0 ||
      abort.aborted ||
      (sharedRound && !isCurrentSession())
    ) {
      void sharedRound?.close();
      return;
    }

    // 【補足】テレメトリのインタラクションスパン（トレース区間）を、共有ループ時に
    // ツールバッチの完了に合わせて終了させるための関数。
    const interactionOwner = sharedRound
      ? getActiveInteractionSpan(promptId)
      : undefined;
    const endBatchInteraction = (
      status: 'ok' | 'cancelled' | 'error',
      failure?: { errorMessage: string; errorType: string },
    ) => {
      if (
        !interactionOwner ||
        getActiveInteractionSpan(promptId) !== interactionOwner
      )
        return;
      if (abort.aborted || !isCurrentSession()) {
        endInteractionSpan('cancelled', { promptId });
      } else {
        endInteractionSpan(status, { promptId, ...failure });
      }
    };

    // Live output bridge (ink outputUpdateHandler parity): scheduler output
    // chunks are mapped to neutral events and yielded WHILE the tools run.
    //
    // ライブ出力のブリッジ（ink の outputUpdateHandler と同等）: スケジューラの出力チャンクを
    // 中立イベントへ写像し、ツールの実行「中に」yield する。
    const live = createEventQueue<OpenTuiStreamEvent>();
    const taskStarted = new Set<string>();
    const runningTurnTasks = new Set<string>();
    const taskToolsSeen = new Map<string, Set<string>>();
    const mapOutputChunk = (
      callId: string,
      chunk: ToolResultDisplay,
    ): OpenTuiStreamEvent[] => {
      // Shell liveness heartbeats are for headless consumers; the TUI
      // already shows a spinner (ink useReactToolScheduler parity).
      //
      // シェルの生存確認ハートビートはヘッドレスの利用者向け。TUI は既にスピナーを
      // 表示している（ink の useReactToolScheduler と同等）。
      if (isShellProgressData(chunk)) return [];
      const agent = chunk as AgentResultDisplay | null;
      if (
        agent &&
        typeof agent === 'object' &&
        agent.type === 'task_execution'
      ) {
        // Subagent progress → task card events (stream-script.ts shape).
        //
        // サブエージェントの進捗 → タスクカードのイベント（stream-script.ts の形）。
        const out: OpenTuiStreamEvent[] = [];
        if (!taskStarted.has(callId)) {
          taskStarted.add(callId);
          taskToolsSeen.set(callId, new Set());
          out.push({
            type: 'task-start',
            id: callId,
            name: agent.subagentName,
            description: agent.taskDescription,
          });
        }
        const seen = taskToolsSeen.get(callId);
        for (const tc of agent.toolCalls ?? []) {
          if (seen?.has(tc.callId)) continue;
          seen?.add(tc.callId);
          out.push({
            type: 'task-progress',
            id: callId,
            line: `↳ ${tc.description || tc.name}`,
          });
        }
        // A background agent is still owned by this turn until it detaches.
        //
        // バックグラウンドのエージェントは、切り離される（detach）までこのターンが所有する。
        if (agent.status === 'running') {
          runningTurnTasks.add(callId);
        } else {
          runningTurnTasks.delete(callId);
        }
        if (agent.status !== 'running' && agent.status !== 'background') {
          out.push({ type: 'task-end', id: callId });
        }
        return out;
      }
      // 【補足】サブエージェント以外: 構造化結果（差分・Todo・ANSI 等）があれば tool-result、
      // 無ければテキスト化して tool-output として送る。
      const compacted = compactToolResultDisplayForHistory(chunk);
      const structured = extractStructuredResult(compacted);
      if (structured)
        return [
          { type: 'tool-result', id: callId, display: '', ...structured },
        ];
      const display = renderResultDisplay(compacted);
      return display
        ? [{ type: 'tool-output', id: callId, output: display }]
        : [];
    };

    let completed: Array<
      InteractiveCompletedToolCall & {
        nativeAttemptsObserved?: boolean;
      }
    > = [];
    // callIds whose real invocation description already went out (one per
    // call, ink mapToDisplay parity).
    //
    // 実際の呼び出し説明を既に送出した callId（呼び出しごとに 1 回。ink の mapToDisplay と同等）。
    const descriptionSeen = new Set<string>();
    // Calls last seen in the scheduler's queued state, so a status only goes
    // out when it changes.
    //
    // スケジューラの queued（待機）状態で最後に見た呼び出し。状態が変わったときだけ送出するため。
    const queuedSeen = new Set<string>();
    const permissionRequests = new Map<string, string>();
    // 【補足】dualOutput（外部出力）向けに、承認待ちになったら permission request を、
    // 解決したら control response を送出する。permissionRequests は callId → リクエスト ID。
    const emitPermissionTransitions = (
      calls: readonly InteractiveToolCall[],
    ) => {
      if (!current() || !dualOutput?.isConnected) return;
      for (const call of calls) {
        const { callId } = call.request;
        const requestId = permissionRequests.get(callId);
        // MOD hides a completed native attempt behind this placeholder until
        // middleware settles. It carries no permission decision.
        //
        // MOD は、ミドルウェアが確定するまで、完了したネイティブの試行をこのプレース
        // ホルダーの裏に隠す。これは権限の判断を何も持たない。
        if (
          call.status === 'scheduled' &&
          call.nativeAttemptsObserved &&
          !call.invocation
        )
          continue;
        if (call.status === 'awaiting_approval') {
          if (requestId) continue;
          const id = randomUUID();
          permissionRequests.set(callId, id);
          dualOutput.emitPermissionRequest(
            id,
            call.request.name,
            callId,
            call.request.args,
            null,
            buildPermissionSuggestions(call.confirmationDetails),
          );
        } else if (
          requestId &&
          (!abort.aborted ||
            call.status === 'success' ||
            call.status === 'error' ||
            call.status === 'cancelled')
        ) {
          dualOutput.emitControlResponse(
            requestId,
            call.status !== 'cancelled' && call.status !== 'error',
          );
          permissionRequests.delete(callId);
        }
      }
    };
    // Approval may finish during the write; a new entrance replaces its snapshot owner.
    //
    // 承認は書き込み中に完了することがある。新たに承認待ちに入るたびに、スナップショットの
    // 所有者が置き換わる。
    // 【補足】編集系ツールの実行前にファイルのチェックポイント（巻き戻し用スナップショット）を
    // 取るための、callId → リクエストの対応表。
    const checkpointRequests = new Map<
      string,
      { request: ToolCallRequestInfo }
    >();
    const groupId = options?.checkpointHistory?.allocateId();
    const batchId = `tool-batch-${randomUUID()}`;
    // 【補足】ツールバッチを正規履歴の tool_group アイテム（ID は groupId）として
    // UI へ通知するイベントを作る。未完了の呼び出しがあれば pending: true。
    const toolHistoryEvent = (
      calls: InteractiveToolCall[],
    ): OpenTuiStreamEvent | undefined => {
      if (groupId === undefined || calls.length === 0) return;
      return {
        type: 'tool-history',
        item: {
          ...mapToDisplay(
            calls,
            config.getProjectRoot(),
            config.getProjectMemoryOwner?.(),
          ),
          id: groupId,
          batchId,
        },
        pending: calls.some(
          (call) =>
            call.status !== 'success' &&
            call.status !== 'error' &&
            call.status !== 'cancelled',
        ),
      };
    };
    const publishToolHistory = (calls: InteractiveToolCall[]) => {
      const event = toolHistoryEvent(calls);
      if (event) live.push(event);
    };
    const skippedCalls = (status: 'cancelled' | 'error', message: string) =>
      pending.map((request) => ({
        request,
        status,
        response: createNotStartedToolErrorResponse(request, message),
      }));
    let shellOwnerOpen = true;
    const closeShellOwner = () => {
      if (!shellOwnerOpen) return;
      shellOwnerOpen = false;
      options?.onExecutingShells?.([]);
    };
    let isBatchFinished: (() => boolean) | undefined;
    let schedulerCompleted = false;
    let displayedCancelledBatch = false;
    const lastToolCalls = new Map<string, InteractiveToolCall>();
    // Settles the shared batch once the scheduler completed it.
    //
    // スケジューラがバッチを完了させた時点で、共有バッチを確定させる。
    // 【補足】ここでツールのスケジューラを生成する。主なコールバック:
    // - outputUpdateHandler: ツールの逐次出力 → live キューへ
    // - onToolCallsUpdate: 呼び出し状態の変化（承認待ち・実行中・完了など）→ 各種イベントへ
    // - onAllToolCallsComplete（後述）: バッチ完了
    let settleBatch: (() => void) | undefined;
    const scheduler = new InteractiveModToolScheduler({
      config,
      isFinished: () => isBatchFinished?.() === true,
      onNativeAttempt: async (call) => {
        if (isBatchFinished?.()) return;
        return observeInteractiveModTool(
          config,
          call,
          options?.refreshContextFilesOnWrite === true,
        );
      },
      getPreferredEditor: () => undefined,
      onEditorClose: () => {},
      outputUpdateHandler: (callId, chunk) => {
        if (isBatchFinished?.()) return;
        for (const ev of mapOutputChunk(callId, chunk)) live.push(ev);
      },
      onToolCallsUpdate: (calls) => {
        if (isBatchFinished?.()) return;
        if (sharedRound) {
          for (const call of calls)
            lastToolCalls.set(call.request.callId, call);
        }
        if (shellOwnerOpen)
          options?.onExecutingShells?.(
            current() && !abort.aborted
              ? calls.flatMap((call) =>
                  call.status === 'executing' &&
                  call.request.name === ToolNames.SHELL
                    ? [
                        {
                          callId: call.request.callId,
                          pid: call.pid,
                          promoteAbortController: call.promoteAbortController,
                        },
                      ]
                    : [],
                )
              : [],
          );
        emitPermissionTransitions(calls);
        // Real invocation descriptions (ink mapToDisplay): the card title is
        // the tool's own getDescription() off the tracked call's invocation,
        // not a hand-rolled args guess. Pushed once per callId, as soon as
        // the scheduler builds the invocation (validating onward).
        //
        // 実際の呼び出し説明（ink の mapToDisplay）: カードのタイトルは引数から推測したもの
        // ではなく、追跡中の呼び出しの invocation から得たツール自身の getDescription() である。
        // スケジューラが invocation を構築した時点（検証以降）で、callId ごとに 1 回送出する。
        for (const c of calls) {
          const callId = c.request.callId;
          if (descriptionSeen.has(callId)) continue;
          const invocation = 'invocation' in c ? c.invocation : undefined;
          if (!invocation) continue;
          descriptionSeen.add(callId);
          if (
            'modelFacingName' in c.request &&
            c.request.modelFacingName === ToolNames.TOOL_CALL &&
            'tool' in c &&
            c.tool
          ) {
            live.push({
              type: 'tool-start',
              id: callId,
              tool: c.tool.name,
              title: c.tool.displayName,
            });
          }
          live.push({
            type: 'tool-description',
            id: callId,
            description: invocation.getDescription(),
          });
        }
        publishToolHistory(calls);
        // Mirror the calls still awaiting approval: one that left the state
        // (resolved, or bounced back by a PreToolUse 'ask' hook under the
        // same callId) must be able to surface its dialog again. Each
        // entrance also marks the transcript card pending (event-adapter
        // 'confirm' parity): the awaiting marker shows while the card keeps
        // its description under the viewport- and payload-aware pending
        // budget — an MCP dialog carries no args, so the card is the only
        // surface that has them (R5-9).
        //
        // 承認待ちのままの呼び出しを写し取る: その状態を離れた呼び出し（解決された、または
        // 同じ callId のまま PreToolUse の 'ask' フックで差し戻された）は、再びダイアログを
        // 表示できなければならない。承認待ちに入るたびにトランスクリプトのカードも pending に
        // する（event-adapter の 'confirm' と同等）: カードがビューポートとペイロードを考慮した
        // 保留時の予算内で説明を保持している間、承認待ちマーカーが表示される。MCP のダイアログは
        // 引数を持たないので、それを持つ表示面はカードだけである（R5-9）。
        const awaiting = new Set(
          calls
            .filter((c) => c.status === 'awaiting_approval')
            .map((c) => c.request.callId),
        );
        for (const id of waitingSeen) {
          if (!awaiting.has(id)) {
            waitingSeen.delete(id);
            // Release the transcript card's pending marker — without this it
            // would keep claiming "awaiting approval" while the call runs.
            // The card must also record HOW it left: the scheduler cancels
            // the call on No/Esc, so a blanket 'approved' would mislabel a
            // declined tool as user-approved in the transcript.
            //
            // トランスクリプトのカードの pending マーカーを解除する。これが無いと呼び出しの
            // 実行中も「承認待ち」と表示し続けてしまう。カードは「どう抜けたか」も記録しなければ
            // ならない: スケジューラは No/Esc で呼び出しをキャンセルするので、一律に 'approved'
            // にすると、拒否されたツールをユーザーが承認したものとして誤表示してしまう。
            const departed = calls.find((c) => c.request.callId === id);
            live.push({
              type: 'confirm-resolved',
              id,
              outcome:
                departed?.status === 'cancelled' ? 'rejected' : 'approved',
            });
          }
        }
        for (const c of calls) {
          if (c.status !== 'awaiting_approval') continue;
          const callId = c.request.callId;
          if (waitingSeen.has(callId)) continue;
          waitingSeen.add(callId);
          if (
            EDIT_TOOL_NAMES.has(c.request.name) &&
            !c.request.isClientInitiated
          )
            checkpointRequests.set(callId, { request: c.request });
          live.push({
            type: 'confirm',
            id: callId,
            tool: c.request.name,
            title: c.confirmationDetails.title,
          });
          options?.onWaitingCall?.({
            callId,
            name: c.request.name,
            confirmationDetails: c.confirmationDetails,
          });
        }
        // A call approved while the batch still holds another approval goes
        // back to 'scheduled' rather than straight to 'executing'; ink's card
        // reads that status and holds its pending glyph until the call runs.
        //
        // バッチ内に別の承認待ちが残っている間に承認された呼び出しは、すぐ 'executing' には
        // ならず 'scheduled' に戻る。ink のカードはそのステータスを読み、呼び出しが実行される
        // まで待機中のグリフを保持する。
        for (const c of calls) {
          const callId = c.request.callId;
          const queued = c.status === 'scheduled';
          if (queuedSeen.has(callId) === queued) continue;
          if (queued) queuedSeen.add(callId);
          else queuedSeen.delete(callId);
          live.push({ type: 'tool-queued', id: callId, queued });
        }
      },
      // 【補足】バッチ内の全ツール呼び出しが終端状態（成功/エラー/キャンセル）になったときに
      // 呼ばれる。completed に結果を保存し、live キューを閉じて下の待ち受けループを終わらせる。
      // `(call): call is X =>` はユーザー定義の型ガードで、filter の結果の型を絞り込む。
      onAllToolCallsComplete: async (calls) => {
        if (isBatchFinished?.()) {
          settleBatch?.();
          return;
        }
        schedulerCompleted = true;
        closeShellOwner();
        publishToolHistory(calls);
        emitPermissionTransitions(calls);
        completed = calls.filter(
          (call): call is InteractiveCompletedToolCall =>
            call.status === 'success' ||
            call.status === 'error' ||
            call.status === 'cancelled',
        );
        settleBatch?.();
        live.close();
      },
    });
    // 【補足】スケジュールに失敗したとき（中断・例外）、関連するすべてのカードを
    // 拒否済み・完了（cancelled または error）として閉じる。
    const onScheduleFailed = (error: unknown) => {
      if (isBatchFinished?.()) return;
      closeShellOwner();
      const cancelled =
        abort.aborted ||
        (error instanceof Error && error.name === 'AbortError');
      const summary = cancelled ? 'cancelled' : 'error';
      if (sharedRound)
        publishToolHistory(skippedCalls(summary, getErrorMessage(error)));
      const ids = new Set([
        ...pending.map((call) => call.callId),
        ...waitingSeen,
        ...queuedSeen,
        ...descriptionSeen,
      ]);
      for (const id of ids) {
        live.push({ type: 'tool-queued', id, queued: false });
        live.push({ type: 'confirm-resolved', id, outcome: 'rejected' });
        live.push({ type: 'tool-end', id, success: false, summary });
      }
      live.close();
    };
    // On the shared agent loop (`experimental.unifiedAgentLoop`), the round's
    // calls run as one batch of the loop on this scheduler: the batch answers
    // a replay in place, and finalizes, counts and records the results.
    //
    // 共有エージェントループ（`experimental.unifiedAgentLoop`）上では、ラウンドの呼び出しは
    // このスケジューラ上でループの 1 バッチとして実行される: バッチは再実行（リプレイ）には
    // その場で応答し、結果を確定・集計・記録する。
    let scheduled: Promise<unknown>;
    let batch: Promise<ToolBatchResult> | undefined;
    // 【補足】promptIdContext.run() は AsyncLocalStorage 的な仕組みで【推測】、スケジューラ内の
    // 非同期処理全体から現在の promptId を参照できるようにする。
    const scheduleTools = (calls: ToolCallRequestInfo[], signal: AbortSignal) =>
      promptIdContext.run(promptId, () => scheduler.schedule(calls, signal));
    // The results the batch answered without running a call.
    //
    // 呼び出しを実行せずにバッチが応答した結果。
    const answered = sharedRound?.answered ?? [];
    if (sharedRound) {
      liveLogger.debug(
        `tool batch on the shared agent loop (prompt ${promptId}, ${pending.length} call(s))`,
      );
      batch = sharedRound.runBatch({
        run: (requests, signal, hooks) => {
          isBatchFinished = hooks.isFinished;
          const launched = requests.filter((request) =>
            hooks.beforeLaunch(request, []),
          );
          if (launched.length === 0) return Promise.resolve([]);
          publishToolHistory(
            launched.map((request) => ({ status: 'scheduled', request })),
          );
          // The batch settles when the scheduler completes it: `schedule`
          // returns as soon as a call waits for approval.
          //
          // バッチはスケジューラが完了させた時点で確定する: `schedule` は呼び出しが
          // 承認待ちになった時点ですぐに戻ってしまうため。
          // 【補足】そこで resolve を settleBatch に保存しておき、onAllToolCallsComplete から
          // 呼んでもらう（コールバックを Promise に変換するパターン）。
          return new Promise<AgentLoopSettledCall[]>((resolve, reject) => {
            settleBatch = () =>
              resolve(
                completed.map(
                  (call): AgentLoopSettledCall => ({
                    status: call.status,
                    request: call.request,
                    response: call.response,
                    // Check ownership when the shared loop reads the count
                    // flag, since the session can change after settlement.
                    //
                    // 共有ループがカウント用フラグを読む時点で所有権を確認する。確定後に
                    // セッションが変わることがあるため。
                    // 【補足】`get recorded()` はゲッター。プロパティアクセスのたびに評価される。
                    get recorded() {
                      return (
                        !isCurrentSession() ||
                        call.nativeAttemptsObserved === true ||
                        call.status === 'cancelled'
                      );
                    },
                  }),
                ),
              );
            void scheduleTools(launched, signal).catch(reject);
          }).catch((error: unknown) => {
            onScheduleFailed(error);
            throw error;
          });
        },
      });
      // A batch that runs no call never completes the scheduler.
      //
      // 呼び出しを 1 つも実行しないバッチは、スケジューラを完了させることがない。
      // 【補足】そのため closeBatch() で後始末（キャンセル時のカード確定など）を行い、
      // 最後に必ず live キューを閉じる。
      const closeBatch = (result?: ToolBatchResult) => {
        try {
          if (isBatchFinished?.()) {
            closeShellOwner();
            if (current() && dualOutput?.isConnected) {
              for (const requestId of permissionRequests.values()) {
                dualOutput.emitControlResponse(requestId, false);
              }
            }
            permissionRequests.clear();
          }
          if (
            result?.stop === 'cancelled' &&
            !schedulerCompleted &&
            isCurrentSession()
          ) {
            displayedCancelledBatch = true;
            const replayed = new Map(
              answered.map(({ request, response }) => [
                request.callId,
                response,
              ]),
            );
            const settled = skippedCalls(
              'cancelled',
              'Tool call cancelled.',
            ).map((skipped): InteractiveCompletedToolCall => {
              const id = skipped.request.callId;
              const response = replayed.get(id);
              if (response)
                return response.error
                  ? { ...skipped, response, status: 'error' }
                  : { ...skipped, response, status: 'success' };
              const last = lastToolCalls.get(id);
              return last?.status === 'success' ||
                last?.status === 'error' ||
                last?.status === 'cancelled'
                ? last
                : skipped;
            });
            publishToolHistory(settled);
            for (const { request, response, status } of settled) {
              const id = request.callId;
              if (queuedSeen.delete(id))
                live.push({ type: 'tool-queued', id, queued: false });
              if (waitingSeen.delete(id))
                live.push({
                  type: 'confirm-resolved',
                  id,
                  outcome: 'rejected',
                });
              const display = toolResultEvent(id, response.resultDisplay);
              if (status !== 'cancelled' && display) live.push(display);
              live.push({
                type: 'tool-end',
                id,
                success: status === 'success',
                summary: status === 'success' ? 'ok' : status,
              });
            }
          }
        } finally {
          live.close();
        }
      };
      scheduled = batch.then(closeBatch, (error: unknown) => {
        closeBatch();
        throw error;
      });
      void scheduled.catch(() => {});
    } else {
      // 【補足】共有ループ無効時: ここで直接スケジューラにツールを渡す。
      publishToolHistory(
        pending.map((request) => ({ status: 'scheduled', request })),
      );
      scheduled = scheduleTools(pending, abort);
      void scheduled.catch(onScheduleFailed);
    }
    // 【補足】live キューからイベントを取り出して yield する。キューが閉じられる
    // （バッチ完了）まで続く。ツールの実行中もここで出力がリアルタイムに UI へ流れる。
    for (;;) {
      const ev = await live.next();
      if (ev === undefined) break;
      yield ev;
      // The consumer has now folded the preceding assistant and tool events.
      // Capturing inside onToolCallsUpdate would read an undrained live queue.
      //
      // この時点で利用側は、先行するアシスタントとツールのイベントを畳み込み済みである。
      // onToolCallsUpdate の中でスナップショットを取ると、まだ取り出されていない live キューを
      // 読むことになってしまう。
      // 【補足】編集ツールの承認待ち（confirm）時に、巻き戻し用のチェックポイント
      // （UI 履歴 + クライアントの API 履歴のスナップショット）を書き出す。
      if (ev.type === 'confirm') {
        const checkpoint = checkpointRequests.get(ev.id);
        const port = options?.checkpointHistory;
        const directory =
          checkpoint && port && config.getFileCheckpointingEnabled()
            ? config.storage.getProjectTempCheckpointsDir()
            : undefined;
        if (checkpoint && port && directory) {
          try {
            await writeToolCheckpoint({
              directory,
              request: checkpoint.request,
              isCurrent: () =>
                current() &&
                config.getSessionId() === sessionId &&
                !abort.aborted &&
                checkpointRequests.get(ev.id) === checkpoint,
              snapshot: () => {
                const history = port.snapshot();
                const clientHistory = client.getHistoryShallow();
                const promptIds = clientHistory.map(
                  (content) => getApiHistoryPromptId(content) ?? null,
                );
                return {
                  history,
                  clientHistory,
                  ...(promptIds.some(Boolean) ? { promptIds } : {}),
                };
              },
            });
          } catch (error) {
            checkpointLogger.debug(
              'Could not save complete tool checkpoint',
              error,
            );
          }
        }
      }
    }
    await scheduled;
    const shared = batch ? await batch : undefined;
    if (shared?.stop === 'cancelled' && isCurrentSession()) {
      for (const id of runningTurnTasks) yield { type: 'task-end', id };
    }
    if (shared?.stop === 'duplicate_provider_call') {
      // The batch ran nothing: the model repeated a call id it was already
      // answered for, which stops the turn as a loop, as Ink does.
      //
      // バッチは何も実行しなかった: モデルが既に応答済みの呼び出し ID を繰り返したので、
      // Ink と同様にループとしてターンを止める。
      // 【補足】スキップした呼び出しの応答を履歴に追加・記録し、LoopDetected イベントを出す。
      // `satisfies` は型を満たすことだけを検査し、推論された型はそのまま保つ（キャストではない）。
      // `skipped.at(-1)!` の `!` は非 null アサーション（null でないと開発者が保証する）。
      endBatchInteraction('error', {
        errorMessage: 'loop detected',
        errorType: 'loop_detected',
      });
      if (!isCurrentSession()) return;

      const skipped = skippedCalls('cancelled', TOOL_LOOP_SKIPPED_MESSAGE);
      for (const { response } of skipped) {
        for (const part of response.responseParts) {
          part.partMetadata = {
            ...part.partMetadata,
            [TOOL_LOOP_SKIPPED_METADATA]: true,
          };
        }
      }
      const last = skipped.at(-1)!;
      const chat = client.getChat();
      chat.addHistory({
        role: 'user',
        parts: skipped.flatMap(({ response }) => response.responseParts),
      });
      chat.setCompletedToolCallIds([
        ...chat.getCompletedToolCallIds(),
        last.request.callId,
      ]);
      const recorder = config.getChatRecordingService();
      for (const call of skipped) {
        const { request, response, status } = call;
        recorder?.recordToolResult(
          response.responseParts,
          {
            callId: request.callId,
            status,
            resultDisplay: response.resultDisplay,
            error: response.error,
            errorType: response.errorType,
            executionStatus: response.executionStatus,
          },
          call === last ? { subtype: 'tool_loop_end' } : undefined,
        );
      }
      const loopEvent = {
        type: LlmEventType.LoopDetected,
        value: {
          loopType: LoopType.GLOBAL_TOOL_CALL_DUPLICATE,
          loopReason: LoopReason.PROVIDER_DUPLICATE_ID,
        },
      } satisfies ServerLlmStreamEvent;
      options?.onStreamEvent?.(loopEvent);

      const history = toolHistoryEvent(skipped);
      if (history) yield history;
      for (const { request, response } of skipped) {
        if (isCurrentSession()) dualOutput?.emitToolResult(request, response);
        yield {
          type: 'tool-end',
          id: request.callId,
          success: false,
          summary: 'cancelled',
        };
      }
      if (isCurrentSession()) dualOutput?.processEvent(loopEvent);
      yield* map(loopEvent);
      return;
    }
    // 【補足】共有ループで、ファイナライザ（出力の切り詰め）が結果を短縮したツールを調べ、
    // ファイル読み込み系なら読み込みキャッシュに「履歴から追い出された」印を付け、
    // スキル/exec ならスキルの読み込み追跡をクリアする。
    const sharedParts = new Map(
      (shared?.responses ?? []).map(({ callId, parts }) => [callId, parts]),
    );
    if (shared && isCurrentSession()) {
      const clippedTools = new Set<string>();
      for (const { request, response, tool } of completed) {
        // The finalizer only replaces parts whose text it shortens, including
        // error payloads a Mod may have used to return a native result.
        //
        // ファイナライザは、テキストを短縮したパーツだけを置き換える。Mod がネイティブの
        // 結果を返すのに使ったかもしれないエラーのペイロードも含む。
        if (
          sharedParts
            .get(request.callId)
            ?.some((part, index) => part !== response.responseParts[index])
        ) {
          clippedTools.add(canonicalToolName(tool?.name ?? request.name));
        }
      }
      if ([...clippedTools].some((name) => FILE_PATH_TOOLS.has(name))) {
        // Keep prior-read rights while letting the model get the full body.
        //
        // 以前の読み込み権限は保ちつつ、モデルが本文全体を取得できるようにする。
        config.getFileReadCache().markAllReadsEvictedFromHistory();
      }
      if (
        clippedTools.has(ToolNames.SKILL) ||
        clippedTools.has(ToolNames.EXEC)
      ) {
        clearLoadedSkillTracking(
          config.getToolRegistry(),
          'OpenTUI shared tool-output shrink',
        );
      }
    }

    // 【補足】モデルへ返す最終的なツール応答。共有ループならその結果、Mod を使った場合は
    // finalizeToolResponses() で確定し、それ以外は各ツールの応答をそのまま使う。
    const usesMods = completed.some((call) => call.nativeAttemptsObserved);
    const finalResponses = shared
      ? completed.map((call) => ({
          responseParts:
            sharedParts.get(call.request.callId) ?? call.response.responseParts,
          persistedOutputFiles: call.response.persistedOutputFiles,
          artifacts: call.response.artifacts,
        }))
      : usesMods
        ? await finalizeToolResponses(
            config,
            completed.map((call) => ({
              callId: call.request.callId,
              toolName: call.request.name,
              responseParts: call.response?.responseParts ?? [],
              persistedOutputFiles: call.response?.persistedOutputFiles,
              artifacts: call.response?.artifacts,
            })),
          )
        : completed.map((call) => ({
            responseParts: call.response.responseParts,
            persistedOutputFiles: call.response.persistedOutputFiles,
            artifacts: call.response.artifacts,
          }));
    // 【補足】各ツールの結果表示と完了イベントを yield し、応答パーツを集める。
    // 共有ループでない通常のツールは、ここでチャット記録（セッション保存）にも書く。
    const responseParts: Part[] = [];
    for (const [index, call] of completed.entries()) {
      const resp = call.response;
      const result = toolResultEvent(call.request.callId, resp?.resultDisplay);
      if (result) yield result;
      const failed = call.status === 'error' || call.status === 'cancelled';
      yield {
        type: 'tool-end',
        id: call.request.callId,
        success: !failed,
        summary:
          call.status === 'cancelled'
            ? 'cancelled'
            : call.status === 'error'
              ? 'error'
              : 'ok',
      };
      if (resp) {
        const final = finalResponses[index];
        responseParts.push(...final.responseParts);
        if (
          !shared &&
          !initialTool &&
          current() &&
          config.getSessionId() === sessionId
        )
          config.getChatRecordingService()?.recordToolResult(
            final.responseParts,
            {
              callId: call.request.callId,
              status: call.status,
              resultDisplay: resp.resultDisplay,
              error: resp.error,
              errorType: resp.errorType,
              executionStatus: resp.executionStatus,
              persistedOutputFiles: final.persistedOutputFiles,
              artifacts: final.artifacts,
            },
            goalToolResultProvenance(call.request, final.responseParts),
          );
      }
    }
    // The batch's results: in request order and finalized, with the answers
    // to the calls it did not run, which close their cards here.
    //
    // バッチの結果: リクエスト順で確定済み。実行しなかった呼び出しへの応答も含み、
    // それらのカードはここで閉じる。
    const displayed = new Map(
      completed.map((call) => [call.request.callId, call]),
    );
    const answeredOnly = displayedCancelledBatch
      ? []
      : answered.filter(({ request }) => !displayed.has(request.callId));
    if (shared) {
      if (answeredOnly.length > 0) {
        for (const { request, response } of answeredOnly) {
          displayed.set(
            request.callId,
            response.error
              ? { request, response, status: 'error' }
              : { request, response, status: 'success' },
          );
        }
        const ordered = new Set(
          pending.map(({ callId }) => displayed.get(callId)),
        );
        const history = toolHistoryEvent(
          [...ordered].filter((call) => call !== undefined),
        );
        if (history) yield history;
      }
      for (const { request, response } of answeredOnly) {
        const result = toolResultEvent(request.callId, response.resultDisplay);
        if (result) yield result;
        yield {
          type: 'tool-end',
          id: request.callId,
          success: !response.error,
          summary: response.error ? 'error' : 'ok',
        };
      }
      responseParts.splice(0, responseParts.length, ...shared.parts);
      if (isCurrentSession()) {
        for (const response of shared.responses ?? []) response.record?.();
      }
    }
    // Client-initiated slash tools finish locally in Ink. Leave queued user
    // input for its own turn rather than attaching it to tool responses.
    //
    // クライアント起点のスラッシュツールは Ink ではローカルで完結する。キューにある
    // ユーザー入力はツール応答に付けず、それ自身のターンに回す。
    // 【補足】つまり initialTool の場合はモデルへ結果を送り返さずにターンを終える。
    if (initialTool) {
      if (initialTool.restoreResponseBinding) {
        const index = completed.findIndex(
          (call) => call.request.callId === initialToolCallId,
        );
        if (index !== -1) {
          await completeRestoreToolResponse(
            initialTool.restoreResponseBinding,
            completed[index].request,
            finalResponses[index].responseParts,
            () => !abort.aborted && current(),
            {
              toolCallResult: {
                callId: completed[index].request.callId,
                status: completed[index].status,
                resultDisplay: completed[index].response.resultDisplay,
                error: completed[index].response.error,
                errorType: completed[index].response.errorType,
                executionStatus: completed[index].response.executionStatus,
                persistedOutputFiles:
                  finalResponses[index].persistedOutputFiles,
                artifacts: finalResponses[index].artifacts,
              },
              options: goalToolResultProvenance(
                completed[index].request,
                finalResponses[index].responseParts,
              ),
            },
          );
        }
      }
      if (!abort.aborted && current()) {
        for (const [index, call] of completed.entries()) {
          dualOutput?.emitToolResult(call.request, {
            ...call.response,
            ...finalResponses[index],
          });
        }
      }
      return;
    }
    if (shared && !isCurrentSession()) {
      endBatchInteraction('cancelled');
      return;
    }
    // Replay answers keep a declined batch going. Esc stops the whole batch
    // and pairs its retained results without sending another request.
    //
    // 再実行への応答は、辞退されたバッチでも処理を継続させる。Esc はバッチ全体を止め、
    // 保持していた結果を、別のリクエストを送らずに対にする（【補足】履歴には追加する）。
    const cancelled =
      (shared !== undefined && abort.aborted) ||
      (answeredOnly.length === 0 &&
        completed.every((call) => call.status === 'cancelled'));
    // 【補足】ツール応答が次のモデルを指定した場合（modelOverride）、このターンの以降の送信で使う。
    // ただし submit_prompt 由来の上書きや vision ブリッジの選択（末尾 '\0'）が優先される。
    if (!cancelled && !turnModel.inline && !turnModel.current?.endsWith('\0')) {
      for (const call of completed) {
        if ('modelOverride' in call.response)
          turnModel.current = call.response.modelOverride;
      }
    }

    if (!cancelled && !abort.aborted && current()) {
      for (const [index, call] of completed.entries()) {
        dualOutput?.emitToolResult(call.request, {
          ...call.response,
          ...finalResponses[index],
        });
      }
      for (const { request, response } of answeredOnly)
        dualOutput?.emitToolResult(request, response);
    }
    // 【補足】キャンセル / ツールがターンを終了させた / フックが停止させた場合:
    // ツール応答を履歴に追加するだけでモデルへは送らず、ターンを終える。
    const hookStopReason =
      shared?.stop === 'hook_stopped' ? shared.hookStopReason : undefined;
    if (
      cancelled ||
      shared?.stop === 'tool_ended_turn' ||
      hookStopReason !== undefined
    ) {
      // A Goal turn that a tool or a tool hook ended finishes its Goal turn.
      //
      // ツールまたはツールのフックが終わらせたゴールのターンは、そのゴールのターンを終了処理する。
      const permit =
        shared &&
        completed.find(
          (call) =>
            call.response.terminateTurn ||
            (hookStopReason !== undefined &&
              call.response.hookStopReason !== undefined),
        )?.request.goalContext;
      let events: ServerLlmStreamEvent[] = [];
      try {
        if (responseParts.length > 0) {
          await client.addHistory({ role: 'user', parts: responseParts });
        }
        if (cancelled && (!shared || isCurrentSession()))
          options?.onToolsCancelled?.();
        if (permit) {
          events = await finishToolGoalTurn(
            config,
            promptId,
            permit,
            abort,
            isCurrentSession,
          );
        }
      } catch (error) {
        endBatchInteraction(
          'error',
          permit
            ? {
                errorMessage: 'Goal tool continuation could not finish',
                errorType: 'continuation_goal_finish_failed',
              }
            : undefined,
        );
        throw error;
      }
      endBatchInteraction(cancelled ? 'cancelled' : 'ok');
      if (!cancelled && hookStopReason !== undefined && isCurrentSession()) {
        yield {
          type: 'info',
          text: t('A hook stopped the turn: {{reason}}', {
            reason: hookStopReason,
          }),
        };
      }
      for (const event of events) {
        if (!isCurrentSession()) return;
        dualOutput?.processEvent(event);
        yield* map(event);
      }
      return;
    }
    // Sampling boundary: drained steering rides after the tool responses as
    // genuine user content (original useGeminiStream mid-turn drain).
    //
    // サンプリング境界: 取り出したステアリングは、ツール応答の後ろに本物のユーザー
    // コンテンツとして乗る（元の useGeminiStream におけるターン途中の取り出し）。
    if (!abort.aborted) {
      const texts = options?.drainSteering?.() ?? [];
      if (texts.length > 0) {
        const steered = await resolveSteeredPromptParts(
          config,
          texts,
          abort,
          turnModel,
        );
        // Abort check hoisted above the restore branch (R6-5):
        // resolveSteeredPromptParts returns restore() only on an aborted
        // signal, so this covers both windows — an abort inside the @-read
        // hop and one after a clean hop. Both write the completed batch's
        // responses to history (R5-4) and return: the loop must never send a
        // continuation on the dead signal (a functionCall without its
        // response), nor commit a mid-turn user message the model never saw
        // (ink use-llm-stream :3386-3392 re-checks the signal after accept()).
        //
        // 中断の確認を restore 分岐より前に引き上げた（R6-5）:
        // resolveSteeredPromptParts は中断されたシグナルのときだけ restore() を返すので、
        // これで両方の時間枠（@ 読み込みの経路の中での中断と、問題なく終わった経路の後の中断）を
        // カバーする。どちらも完了したバッチの応答を履歴に書き（R5-4）、return する:
        // ループは死んだシグナルの上で継続送信（応答の無い functionCall）をしてはならず、
        // モデルが見ていないターン途中のユーザーメッセージを確定させてもならない
        // （ink の use-llm-stream :3386-3392 は accept() の後でシグナルを再確認する）。
        if (abort.aborted) {
          options?.restoreSteering?.(steered.restore ?? steered.accepted);
          if (responseParts.length > 0) {
            await client.addHistory({ role: 'user', parts: responseParts });
          }
          yield* steered.declinedEvents;
          return;
        }
        yield* steered.declinedEvents;
        let settled = false;
        // 【補足】次の送信に載せるステアリング入力。core が履歴に取り込んだら accept()
        // （UI へのエコー・記録）、取り込まれなかったら restore()（キューへ戻す）。settled で
        // どちらか一方が 1 回だけ実行されるようにしている。
        pendingSteer = {
          parts: steered.parts,
          accept: () => {
            if (settled) return;
            settled = true;
            if (options?.isCurrentTurn?.() === false) return;
            acceptedSteerEvents.push(...steered.events);
            options?.onAcceptedSteering?.(
              steered.recordings.map((recording) => recording.message),
            );
            const recorder = config.getChatRecordingService?.();
            for (const recording of steered.recordings) {
              dualOutput?.emitUserMessage(recording.parts);
              recorder?.recordMidTurnUserMessage(
                recording.parts,
                recording.message,
              );
            }
          },
          restore: () => {
            if (settled) return;
            settled = true;
            if (steered.accepted.length > 0) {
              options?.restoreSteering?.(steered.accepted);
            }
          },
        };
        // An attached carrier settles content already in the request; core
        // does not append its parts a second time.
        //
        // 付与されたキャリアは、既にリクエストに含まれている内容を確定させるだけで、
        // core はそのパーツを二度追加しない。
        responseParts.push(...steered.parts);
      }
    }
    // Context-file write check (ink useGeminiStream parity): a slash command
    // flagged the turn with refreshContextFilesOnWrite; if this batch wrote a
    // context file (GEMINI.md/…), refresh the memory instruction before the
    // next model pass so the updated context is already in the system prompt.
    //
    // コンテキストファイルへの書き込み確認（ink の useGeminiStream と同等）: スラッシュ
    // コマンドが refreshContextFilesOnWrite でターンに印を付けており、このバッチが
    // コンテキストファイル（GEMINI.md など）に書き込んだなら、次のモデル送信の前にメモリ指示を
    // 再読み込みし、更新されたコンテキストが既にシステムプロンプトに入っているようにする。
    if (options?.refreshContextFilesOnWrite && completed.length > 0) {
      const candidates = completed
        .filter(
          (call) =>
            !('nativeAttemptsObserved' in call && call.nativeAttemptsObserved),
        )
        .map((call) => ({
          toolName: call.request.name ?? '',
          args: call.request.args as Record<string, unknown> | undefined,
          status: call.status,
        }));
      if (didWriteProjectContextFile(candidates, config.getProjectRoot())) {
        await refreshMemoryInstruction(config, {
          logContext: 'opentui context-file memory tool batch',
        }).catch((error: unknown) => {
          pendingSteer?.restore();
          throw error;
        });
      }
    }
    // 【補足】返送すべき応答が無ければターン終了。あれば次の周回でモデルへ送る。
    if (responseParts.length === 0) {
      pendingSteer?.restore();
      return;
    }
    nextPrompt = responseParts;
  }
}
