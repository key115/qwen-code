/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ホスト型（hosted）ハーネスセッションで、所有者（デーモン/プロセス）が
// 落ちたり中断されたりして「駐車（park）」されたままのターンを、ジャーナル（コミット済みイベント列と
// チェックポイント）とワークスペースランタイムの Runtime Broker から得られる証拠だけで回復・決着させる。
// 主な公開関数と呼び出し元:
// - recoverHostedRuntimeTurn: 引き継ぎ（takeover）時に駐車中ターンを回復可能か判定し報告を作る
//   （hosted-harness-session/takeover-routes.ts, session-open.ts から）。
// - settleParkedTurnCancelled / stopParkedRuntimeExecutions: 取り消されたターンのランタイム実行を止めて
//   cancelled 結果をジャーナルに書く（takeover-routes.ts / wake-recovery.ts 等）。
// - settleInterruptedTurnRuntime: 中断ターンのランタイム側の後始末（wake-scheduler.ts / wake-recovery.ts）。
// - answerCommittedTurnCalls / answerResumedTurnCalls: 未回答の functionCall に functionResponse を補う
//   （hosted-harness-session/turn-cancellation.ts など）。
// - isDurableBlockedVerdict: blocked 判定が永続的か（./hosted-recovery-status.ts からも利用）。
// 基本方針は「ジャーナルに永続化された事実だけを根拠にし、証明できないことは unknown/拒否として安全側に倒す」。
// LLM プロバイダーは assistant の functionCall に対応する functionResponse が無い履歴を不正として拒否する
// ため、未回答の呼び出しを必ず埋めることが重要な目的の 1 つになっている。

import { randomUUID } from 'node:crypto';
import { recordManagedToolMeasurements } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-measurements.js';
import { parseManagedConfigInstallRecord } from '@qwen-code/qwen-code-core/managed-runtime/managed-config-install.js';
import { expandHostedExtensionCommand } from './hosted-extension-command.js';
import { isDeepStrictEqual } from 'node:util';
import type { Part } from '@google/genai';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import {
  getManagedExecutionDiagnostics,
  observeManagedToolResponse,
  type ManagedInvocationObservation,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-execution-diagnostics.js';
import { hostedSkillDiagnostic } from './hosted-skill-diagnostics.js';
import { ManagedSessionConflictError } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { ManagedShellResultSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-shell-result-session.js';
import { ResourceToolResultSegmentStore } from '@qwen-code/qwen-code-core/managed-runtime/resource-tool-result-store.js';
import type { ToolResultEnvelope } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import type {
  HarnessAgentWaitRun,
  HarnessCommandWaitRun,
  HarnessRunAuthorization,
  HarnessToolItem,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-checkpoint.js';
import {
  HARNESS_MODEL_START_PHASES,
  harnessCheckpointIsAgentWait,
  harnessCheckpointIsCommandWait,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-checkpoint.js';
import { managedChildTaskId } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-projection.js';
import {
  assertManagedSessionDurableRef,
  assertManagedSessionStableId,
  type ManagedSessionDurableRef,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { enforceFunctionResponseBudget } from '@qwen-code/qwen-code-core/tools/tool-response-finalizer.js';
import { hostedToolOutputBudget } from './hosted-harness-model.js';
import { RESIDENT_WORKSPACE_CAPABILITY_DIGEST } from './managed-workspace-activation.js';
import {
  HOSTED_MEMORY_READS,
  isHostedMemoryTool,
} from './hosted-memory-session.js';
import {
  convertToFunctionErrorResponse,
  convertToFunctionResponse as baseFunctionResponse,
} from '@qwen-code/qwen-code-core/core/coreToolScheduler.js';
import { HTTP_MANAGED_SESSION_STORE_CONTRACT } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import type { ManagedToolResultPayload } from './managed-runtime-tool-executor.js';
import {
  childRunEndedText,
  childWorkspaceAnswerSuffix,
  type HostedChildAgentSession,
} from './hosted-child-agent-session.js';
import type { HostedSessionMessageSession } from './hosted-session-message-session.js';
import {
  HOSTED_SKILL_APPROVAL_REFUSAL,
  HOSTED_SKILL_BATCH_REFUSAL,
  type HostedSkillCatalog,
} from './hosted-skill-catalog.js';
import {
  HOSTED_TOOL_INPUT_ORDER,
  hostedHookOccurrenceId,
  HostedHookRecoveryRequiredError,
  recordedToolHookFields,
  type HostedHookSession,
} from './hosted-hook-session.js';
import { parseHookExecution } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-record.js';
import {
  HookEventName,
  PreToolUseHookOutput,
  type HookOutput,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import {
  sessionCommandEvidenceText,
  type HostedSessionCommandSession,
} from './hosted-session-command-session.js';
import { sessionMessageId } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-message-operations.js';
import { sessionCommandId } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-command-operations.js';
import {
  HOSTED_TEAM_TOOL_NAMES,
  type HostedTeamSession,
} from './hosted-team-session.js';
import {
  CHILD_LEDGER_TOOL_NAMES,
  fitChildResultInline as baseFitChildResultInline,
  HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
  HOSTED_AGENT_WAIT_ABANDONED_TEXT,
  HOSTED_CHILD_LEDGER_UNKNOWN_TEXT,
  HostedToolRecoveryRequiredError,
  hostedChildBackgroundStartedText,
  hostedBroadcastCommitted,
  hostedChildRunIdFor,
  hostedMessageToChildText,
  HOSTED_MESSAGE_TO_PARENT_TEXT,
  hostedRouteAnswer,
  hostedTeamJoinedText,
  hostedRuntimeSessionId,
  hostedReadRangeGuidance,
  journaledToolResultIds,
  truncateHostedGlobResponse,
  type HostedShellTurnOptions,
} from './hosted-workspace-tool-turn.js';
import { parseTeamState } from '@qwen-code/qwen-code-core/managed-runtime/managed-team-record.js';
import {
  HostedChildChains,
  hostedPromptKey,
  hostedMemberView,
  hostedRouteDetails,
  isEndedMember,
} from './hosted-member-chain.js';
import {
  endHostedAction,
  readHostedActionOptions,
  readHostedApprovalDefinition,
} from './hosted-tool-approval.js';
import { writeStderrLineSafe } from '../utils/stdioHelpers.js';
import {
  commitHostedFileHistory,
  readHostedFileHistory,
} from './hosted-file-history.js';
import {
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerExecutionUnresolved,
  HostedWorkspaceBrokerRejection,
  isTerminalUnknownRejection,
  type HostedWorkspaceBrokerOptions,
} from './hosted-workspace-broker.js';

/** The parked turn is not one this recovery can drive; the caller 409s. （駐車中のターンがこの回復処理では駆動できない。呼び出し側は 409 を返す） */
export class RecoveryDeclined extends Error {}

/** A temporary pool wait, distinct from a deterministic takeover decline. （一時的なプール待ち。決定的な引き継ぎ拒否とは区別される） */
export class HostedRecoveryQuiescingError extends Error {}

/** The A6 evidence block whose pre-aborted cancel is still a terminal escape. （A6 の証拠ブロック。事前中断済みの cancel は依然として終端への脱出路となる） */
export class HostedChildLedgerRecoveryRequiredError extends HostedToolRecoveryRequiredError {}

/** The states a recovery report may advertise: exactly the vocabulary the
 * hosted client's validator accepts (HostedHarnessClient's
 * RUNTIME_EXECUTION_STATES). The broker's wider union folds into it at the
 * report boundary — a still-reconcilable `unknown` becomes outcome
 * `unknown` with no status, so the compiler rejects any new broker state
 * that nobody folded deliberately.
 *
 * 日本語
 * 回復レポートが公開してよい状態。ホスト側クライアントのバリデーターが受け付ける語彙
 * （HostedHarnessClient の RUNTIME_EXECUTION_STATES）とちょうど一致する。Broker のより広いユニオン型は
 * レポートの境界でここに畳み込まれる。まだ照合可能な `unknown` は status 無しの outcome `unknown` になる。
 * そのため、誰も意図的に畳み込んでいない Broker の新状態はコンパイラーが拒否する。 */
export type HostedRuntimeRecoveryExecutionState =
  | 'prepared'
  | 'executing'
  | 'cancel_requested'
  | 'settled'
  | 'abandoned';

// 【補足】回復レポートの 1 実行分。functionCallId はモデルが出した呼び出し ID、executionCallId は
// ランタイム上の実行 ID。outcome が 'known' のときだけ status（実行状態）が付く。
export interface HostedRuntimeRecoveryExecution {
  functionCallId: string;
  toolName: string;
  executionCallId: string;
  runtimeSessionId: string;
  outcome: 'known' | 'unknown';
  status?: { state: HostedRuntimeRecoveryExecutionState };
}

// 【補足】回復レポート。phase はチェックポイントの待ち段階（ランタイム待ち/子エージェント待ち/
// コマンド待ち/結果揃い済み）。
export interface HostedRuntimeRecoveryReport {
  phase: 'await_runtime' | 'await_agent' | 'await_command' | 'results_ready';
  checkpointId: string;
  activationId: string;
  executions: HostedRuntimeRecoveryExecution[];
}

export type HostedRecoveryTurn = {
  promptId: string;
  report: HostedRuntimeRecoveryReport;
  /** Whether the coordinator can still drive this report: every execution
   * reads known, and a drive report reached results_ready. The takeover
   * arms the undriven marker only in that case, since the coordinator fails
   * an undrivable one without ever calling continue/cancel.
   *
   * 日本語
   * コーディネーターがまだこのレポートを駆動できるか。すべての実行が known であり、駆動用レポートが
   * results_ready に達していること。引き継ぎ側はこの場合にだけ「未駆動マーカー」を設定する。駆動できない
   * レポートは、コーディネーターが continue/cancel を一度も呼ばずに失敗させるため。 */
  drivable: boolean;
} &
  // Whether the recovery acquired the Runtime Session, which a later
  // continue/cancel must release; an acquired lease carries the Broker
  // identity its handback needs.
  // 回復処理がランタイムセッションを取得したかどうか。取得した場合は後の continue/cancel が解放する
  // 必要があり、取得済みリースはその返却に必要な Broker 識別（runtimeSessionId）を持つ。
  // 【補足】`&` は交差型（intersection type）、`|` はユニオン型。acquiredRuntime の真偽で
  // runtimeSessionId の有無が決まる「判別可能なユニオン（discriminated union）」になっている。
  (| { acquiredRuntime: false }
    | { acquiredRuntime: true; runtimeSessionId: string }
  );

/**
 * Why a takeover load cannot continue the parked Turn. Every reason is a
 * deterministic function of the durable journal: retrying the load will
 * never change it, so the caller answers a typed terminal refusal instead
 * of the retriable `hosted_turn_recovery_required`.
 *
 * 日本語
 * 引き継ぎ読み込みが駐車中ターンを継続できない理由。どの理由も永続ジャーナルから決定的に導かれ、
 * 読み込みを再試行しても変わらない。そのため呼び出し側は、再試行可能な `hosted_turn_recovery_required`
 * ではなく、型付きの終端拒否を返す。
 * 【補足】呼び出し元の HTTP 応答型として hosted-harness-session/session-http.ts でも参照される。
 */
export type HostedRecoveryDeclineReason =
  /** The parked Turn waits on an approval that died with the owner. （駐車中ターンが、所有者とともに失われた承認を待っている） */
  | 'await_action'
  /** Parked at a model start phase (first model round or a no-tool Turn). （モデル開始フェーズ＝最初のモデル呼び出しかツール無しターンで駐車している） */
  | 'model_start'
  /** A Shell execution was in flight; its drives cannot be rebuilt. （Shell 実行が進行中で、その駆動を再構築できない） */
  | 'shell_in_flight'
  /** A batch was prepared but its arguments never became durable. （バッチは準備されたが、その引数が永続化されなかった） */
  | 'batch_not_durable'
  /** Settled in the journal, terminal record unprojected (Step 3 row). （ジャーナル上は決着済みだが、終端レコードがまだ投影されていない＝Step 3 の行） */
  | 'turn_settled'
  /** The checkpoint's durable bytes fail the parse/identity verdict. （チェックポイントの永続バイト列が解析/識別の検証に失敗した） */
  | 'checkpoint_blocked'
  /** The recovered state still does not authorize this Turn. （決着処理後の状態でもこのターンの実行が許可されない） */
  | 'unresolved_after_settle'
  /** #17260: the Turn's saved public-child recovery profile belongs to a
   * topology this Harness cannot open at all (a shell-era child profile
   * after the move off the shell topology). No retry re-opens it, so the
   * coordinator abandons the recovery on the first drive.
   *
   * 日本語
   * #17260: ターンに保存された公開子エージェントの回復プロファイルが、このハーネスでは一切開けない
   * トポロジーに属している（shell トポロジーから移行した後の、shell 時代の子プロファイルなど）。
   * どの再試行でも再オープンできないため、コーディネーターは最初の駆動で回復を放棄する。 */
  | 'public_child_recovery_unsupported';

export type HostedRuntimeRecoveryOutcome =
  | { readonly kind: 'recovered'; readonly turn: HostedRecoveryTurn }
  | { readonly kind: 'declined'; readonly reason: HostedRecoveryDeclineReason }
  /** No Runtime work a takeover owes this payload: a wait someone else
   * owns (a user approval, a model round), or a cancellation-only load
   * whose Turn needs no Runtime bookkeeping. The route answers the plain
   * attach — exactly the pre-G3 behavior for these shapes.
   *
   * 日本語
   * 引き継ぎがこのペイロードに対して負うランタイム作業が無い。別の誰かが所有する待ち（ユーザー承認や
   * モデル呼び出し）か、ランタイムの帳簿付けが不要な取り消し専用の読み込み。ルートは通常の attach を
   * 返す（これらの形に対しては G3 以前とまったく同じ振る舞い）。 */
  | { readonly kind: 'inapplicable' };

// 【補足】以下 3 つは HostedRuntimeRecoveryOutcome（kind で判別するユニオン型）を作る小さなファクトリー。
function declined(
  reason: HostedRecoveryDeclineReason,
): HostedRuntimeRecoveryOutcome {
  return { kind: 'declined', reason };
}

function recovered(turn: HostedRecoveryTurn): HostedRuntimeRecoveryOutcome {
  return { kind: 'recovered', turn };
}

function inapplicable(): HostedRuntimeRecoveryOutcome {
  return { kind: 'inapplicable' };
}

/** A `blocked` authorization splits into durable parse/identity verdicts
 * and erased store-call failures. `missing_checkpoint` is always durable
 * (continuation without a checkpoint, or no checkpoint committed).
 * `missing_state` splits: durable when the staged bytes are truly absent
 * (authority returns the reason alone), erased when a 429/500/503/timeout
 * read of the staged bytes was caught as `ManagedSessionRecordError` — the
 * authority records that error's message, so the message field is the
 * discriminator. Anything not in the durable set is not proven durable and
 * must NOT end a Turn: the caller throws and keeps its retriable refusal.
 *
 * 日本語
 * `blocked` の実行許可は、永続的な解析/識別の判定と、消える（一時的な）ストア呼び出し失敗に分かれる。
 * `missing_checkpoint` は常に永続的（チェックポイント無しの継続、またはチェックポイント未コミット）。
 * `missing_state` は分岐する: ステージ済みバイト列が本当に無い場合（authority が理由だけを返す）は永続的、
 * ステージ済みバイト列の読み込みが 429/500/503/タイムアウトで `ManagedSessionRecordError` として捕捉された
 * 場合は一時的。authority はそのエラーメッセージを記録するので、message フィールドが判別子になる。
 * 永続集合に入らないものは永続と証明されておらず、ターンを終わらせてはならない。呼び出し側は throw して
 * 再試行可能な拒否のままにする。
 * 【補足】Extract<U, X> はユニオン型 U から X に代入可能なメンバーだけを取り出す型（ここでは blocked のみ）。
 * hosted-recovery-status.ts の inspectHostedRecovery でも operator_required 判定に使われる。 */
export function isDurableBlockedVerdict(
  authorization: Extract<HarnessRunAuthorization, { status: 'blocked' }>,
): boolean {
  return (
    authorization.reason === 'opaque_state' ||
    authorization.reason === 'invalid_state' ||
    authorization.reason === 'identity_mismatch' ||
    authorization.reason === 'missing_checkpoint' ||
    (authorization.reason === 'missing_state' &&
      authorization.message === undefined)
  );
}

// 【補足】isDurableBlockedVerdict の対になる判定: message 付きの missing_state＝ストア読み込みの
// 一時失敗（再試行すれば解消しうる）。
function isTransientStoreBlock(
  authorization: Extract<HarnessRunAuthorization, { status: 'blocked' }>,
): boolean {
  return (
    authorization.reason === 'missing_state' &&
    authorization.message !== undefined
  );
}

/** Broker answers that prove nothing about whether the command committed:
 * the takeover reports the execution as unknown and re-checks it on its next
 * pass. A transport or protocol fault is not one of these, so it still fails
 * the load retriably instead of being read as an unknown outcome.
 *
 * 日本語
 * コマンドがコミットされたかどうかについて何も証明しない Broker の応答。引き継ぎはその実行を unknown と
 * 報告し、次のパスで再確認する。通信やプロトコルの障害はこれに含まれないので、unknown の結果として
 * 読まれるのではなく、読み込みを再試行可能な形で失敗させる。 */
function isUnprovableExecutionAnswer(cause: unknown): boolean {
  if (!(cause instanceof HostedWorkspaceBrokerRejection)) return false;
  if (cause.status === 404 && cause.code === 'runtime_execution_not_found')
    return true;
  if (
    cause.status === 409 &&
    (cause.code === 'runtime_execution_evidence_unavailable' ||
      cause.code === 'runtime_broker_execution_unknown')
  )
    return true;
  return (
    cause.status === 503 &&
    (cause.code === 'runtime_reconciliation_required' ||
      cause.code === 'runtime_execution_reconcile_failed')
  );
}

/** The Broker's refusal to adopt a terminally lost generation whose writers
 * are not proven stopped (#17542): it provisions no replacement under the
 * original identity, yet the generation's executions remain readable from the
 * durable ledger. A passive load may still settle a park whose every execution
 * is terminally abandoned; anything else keeps this refusal.
 *
 * 日本語
 * 書き込み側の停止が証明されていない、終端的に失われた世代（generation）の引き取りを Broker が拒否した
 * もの（#17542）。元の識別のもとで代替ランタイムは用意されないが、その世代の実行は永続台帳から引き続き
 * 読める。受動的な読み込みは、全実行が終端的に abandoned である駐車なら決着させてよい。それ以外は
 * この拒否を維持する。 */
function isRuntimeLostRefusal(cause: unknown): boolean {
  return (
    cause instanceof HostedWorkspaceBrokerRejection &&
    cause.status === 503 &&
    cause.code === 'runtime_broker_runtime_lost'
  );
}

// 【補足】駐車中ターンのランタイム実行（outcomeSource === 'runtime'）が属する「元の」ランタイム
// セッションを特定し、それを指す HostedWorkspaceBroker を作る。
// - tool.intent イベントから executionCallId → 引数参照（argsRef）の対応表を作る。
// - run_shell_command の managed-tool-args なら、定義にフック/MCP が無いことを確認し、promptId から
//   導出したランタイムセッション ID を使う。
// - それ以外は managed-tool-input に記録されたルート（harnessSessionId / runtimeSessionId）を読む。
// - 所有者がちょうど 1 つに定まらなければ RecoveryDeclined（回復不能）。
// 呼び出し元: stopParkedRuntimeExecutions、recoverHostedRuntimeTurn など。
export async function originalRuntimeBroker(
  session: ManagedSession,
  promptId: string,
  items: readonly HarnessToolItem[],
  options: HostedWorkspaceBrokerOptions,
): Promise<HostedWorkspaceBroker> {
  const owners = new Set<string>();
  const intents = new Map(
    session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .filter((event) => event.kind === 'tool.intent')
      .map((event) => [
        event.payload['executionCallId'],
        event.payload['argsRef'],
      ]),
  );
  for (const item of items) {
    if (item.outcomeSource !== 'runtime') continue;
    const ref = intents.get(item.executionCallId) as
      | ManagedSessionDurableRef
      | undefined;
    if (!ref) throw new RecoveryDeclined();
    if (
      ref.kind === 'managed-tool-args' &&
      item.toolName === 'run_shell_command'
    ) {
      const definition = JSON.parse(
        (
          await session.resources.read(
            session.authority.sessionHeader.definitionRef,
          )
        ).toString('utf8'),
      ) as { hookCatalog?: unknown; mcpServers?: unknown };
      if (definition.hookCatalog || definition.mcpServers)
        throw new RecoveryDeclined();
      owners.add(hostedRuntimeSessionId(promptId));
      continue;
    }
    if (ref.kind !== 'managed-tool-input') throw new RecoveryDeclined();
    const route = JSON.parse(
      (await session.resources.read(ref)).toString('utf8'),
    ) as { harnessSessionId?: unknown; runtimeSessionId?: unknown };
    if (
      route.harnessSessionId !==
        session.authority.sessionHeader.sessionKey.sessionId ||
      typeof route.runtimeSessionId !== 'string'
    )
      throw new RecoveryDeclined();
    owners.add(
      assertManagedSessionStableId(
        route.runtimeSessionId,
        'recovered Runtime owner',
      ),
    );
  }
  const [runtimeSessionId] = owners;
  if (owners.size !== 1 || !runtimeSessionId) throw new RecoveryDeclined();
  return new HostedWorkspaceBroker(
    options,
    session.authority.sessionHeader.sessionKey,
    runtimeSessionId,
  );
}

// 【補足】ランタイムが返したツール結果（ManagedToolResultPayload）を、モデル履歴に入れる
// functionResponse の Part 配列（ちょうど 1 要素）に変換する。text / inlineData / fileData 以外の
// パーツは拒否し、response に executionStatus と runtimeError を付け足す。
function toolResultParts(
  item: HarnessToolItem,
  result: ManagedToolResultPayload,
): Part[] {
  const responseParts = result.responseParts as Part[];
  if (
    responseParts.some(
      (part) =>
        !part ||
        typeof part !== 'object' ||
        (typeof part.text !== 'string' && !part.inlineData && !part.fileData),
    )
  )
    throw new Error('Runtime returned an unsupported tool result.');
  const converted =
    result.executionStatus === 'success'
      ? convertToFunctionResponse(item.toolName, item.functionCallId, [
          ...responseParts,
        ])
      : convertToFunctionErrorResponse(
          item.toolName,
          item.functionCallId,
          [...responseParts],
          result.error?.message ?? `Runtime tool ${result.executionStatus}.`,
        );
  const response = converted[0]?.functionResponse;
  if (!response || converted.length !== 1)
    throw new Error('Runtime result cannot be represented durably.');
  response.response = {
    ...response.response,
    executionStatus: result.executionStatus,
    ...(result.error ? { runtimeError: result.error } : {}),
  };
  return converted;
}

// 【補足】ツール結果を managed-tool-outcome リソースとして永続化するための JSON バイト列。
function outcomeBytes(item: HarnessToolItem, parts: Part[]): Buffer {
  return Buffer.from(
    JSON.stringify({ executionCallId: item.executionCallId, ...parts[0] }),
  );
}

// 【補足】取り消された Shell 実行について、ランタイム側の受領記録（receipt）を回復する。
// 1. tool.intent の argsRef が managed-tool-args でなければ対象外（undefined）。
// 2. チェックポイントがこのターンを指し、該当バインディングが dispatch 状態であることを確認。
// 3. 既存の tool.receipt があればその保存済み世代（bindingGeneration）を使い、無ければ Broker から
//    決着済み Shell 結果を読み、「cancelled かつ配信ブロック、かつ出力キャプチャがある/producer_lost」
//    の場合だけ候補として採用する。
// 4. ManagedShellResultSession.acceptRecoveredCancelled で受領を永続化し、その outcomeRef を返す。
async function recoveredShellCancellationReceipt(input: {
  session: ManagedSession;
  promptId: string;
  item: HarnessToolItem;
  broker: HostedWorkspaceBroker;
  shell: HostedShellTurnOptions;
}): Promise<ManagedSessionDurableRef | undefined> {
  const { session, item, broker } = input;
  const authority = session.authority;
  const events = authority.eventsInSequenceRange(
    1,
    authority.committedSequence,
  );
  const intent = events.find(
    (event) =>
      event.kind === 'tool.intent' &&
      event.payload['executionCallId'] === item.executionCallId,
  );
  const argsRef = assertManagedSessionDurableRef(
    intent?.payload['argsRef'],
    'recovered Shell intent argsRef',
  );
  if (argsRef.kind !== 'managed-tool-args') return undefined;
  const authorization = await authority.harnessRunAuthorization();
  if (
    authorization.status !== 'runnable' ||
    authorization.checkpoint.identity.turnId !== input.promptId
  )
    throw new RecoveryDeclined();
  const binding = authorization.checkpoint.runtime?.bindings.find(
    (entry) => entry.executionCallId === item.executionCallId,
  );
  if (!binding || binding.state !== 'dispatch') throw new RecoveryDeclined();
  const original = events.find(
    (event) =>
      event.kind === 'tool.receipt' &&
      event.payload['executionCallId'] === item.executionCallId,
  );
  let generation: string;
  let candidate: ToolResultEnvelope | undefined;
  if (original) {
    const ref = assertManagedSessionDurableRef(
      original.payload['toolOutcomeRef'],
      'recovered Shell receipt outcomeRef',
    );
    const saved = JSON.parse(
      (await session.resources.read(ref)).toString(),
    ) as {
      identity?: { bindingGeneration?: unknown };
    };
    const storedGeneration = saved?.identity?.bindingGeneration;
    if (typeof storedGeneration !== 'string')
      throw new Error('Original Shell receipt binding is missing.');
    generation = storedGeneration;
  } else {
    const settled = await broker.readSettledShellResult(item.executionCallId);
    if (!settled) return undefined;
    const capture = settled.result.capture;
    if (
      settled.result.executionStatus !== 'cancelled' ||
      capture?.deliveryStatus !== 'blocked' ||
      (!capture.manifest &&
        (capture.captureStatus !== 'unavailable' ||
          capture.captureReason !== 'producer_lost'))
    )
      return undefined;
    generation = settled.bindingGeneration;
    candidate = settled.result;
  }
  const admission = new ManagedShellResultSession(
    session,
    new ResourceToolResultSegmentStore(input.shell.resources),
    generation,
    () => input.shell.assertWritable(),
    broker.runtimeSessionId,
    input.shell.resources,
  );
  const key = authority.sessionHeader.sessionKey;
  const receipt = await admission.acceptRecoveredCancelled(
    {
      reference: {
        sessionId: broker.runtimeSessionId,
        promptId: input.promptId,
        callId: binding.invocationBindingId,
        argsDigest: item.inputDigest,
      },
      capture: {
        tenantId: key.tenantId,
        sessionId: key.sessionId,
        turnId: input.promptId,
        executionCallId: item.executionCallId,
        bindingGeneration: generation,
        capturePolicy: 'complete_required',
      },
    },
    item.functionCallId,
    candidate,
  );
  return receipt.outcomeRef;
}

/**
 * Settles every parked Runtime execution of a cancelled turn with a cancelled
 * outcome, so the checkpoint can leave `await_runtime` and the following
 * terminal record can advance the session to a model-start phase.
 *
 * The report distinguishes the three exits a caller must not conflate:
 * `settled` journaled the parked executions; `noop` was a legitimate
 * idempotent retry — the checkpoint no longer names the Turn or nothing
 * parked remains, either way the settle's work is already done;
 * `not-runnable` could not even verify the park (the authorization read
 * came back blocked), so nothing was journaled and the caller must treat
 * the settle as a retry-inviting failure, never as a completed one.
 *
 * 日本語
 * 取り消されたターンの、駐車中のランタイム実行すべてを cancelled の結果で決着させる。これにより
 * チェックポイントが `await_runtime` を抜け、続く終端レコードがセッションをモデル開始フェーズへ進められる。
 *
 * レポートは、呼び出し側が混同してはならない 3 つの出口を区別する:
 * `settled` は駐車中の実行をジャーナルに記録した。`noop` は正当な冪等リトライで、チェックポイントが
 * もうこのターンを指していないか、駐車中のものが残っていない（いずれにせよ決着作業は既に完了済み）。
 * `not-runnable` は駐車の確認すらできなかった（実行許可の読み込みが blocked だった）ので何も記録して
 * おらず、呼び出し側はこれを完了ではなく再試行を促す失敗として扱わねばならない。
 */
export async function settleParkedTurnCancelled(input: {
  session: ManagedSession;
  sessionId: string;
  cwd: string;
  promptId: string;
  /** Executions the stop step accepted on the Broker's terminal fence alone
   * — no stop was ever observed for them, so they journal an honest
   * unobservable outcome instead of a cancellation nobody witnessed.
   *
   * 日本語
   * 停止ステップが Broker の終端フェンス（fence）だけを根拠に受け入れた実行。これらは停止が一度も
   * 観測されていないため、誰も目撃していない取り消しではなく、正直な「観測不能」の結果を記録する。 */
  unobserved?: ReadonlySet<string>;
  broker?: HostedWorkspaceBroker;
  shell?: HostedShellTurnOptions;
}): Promise<'settled' | 'noop' | 'not-runnable'> {
  const authorization = await input.session.authority.harnessRunAuthorization();
  if (authorization.status !== 'runnable') return 'not-runnable';
  const checkpoint = authorization.checkpoint;
  if (checkpoint.identity.turnId !== input.promptId) return 'noop';
  const pending = (checkpoint.tools?.items ?? []).filter(
    (item) => item.state === 'in_progress' && item.outcomeSource === 'runtime',
  );
  if (pending.length === 0) return 'noop';
  const harness = createManagedHarnessHandle(input.session);
  // A write-then-resolve crash window must not journal a tool_result twice
  // when the cancel retries: collect what is already durable. The durable
  // parts also pin the outcome a compensating retry publishes — a record
  // reclaimed between attempts reads as already-stopped to the fresh stop,
  // so recomputing from this attempt's Broker reads would flip an honestly
  // unobserved outcome into a witnessed cancellation that contradicts the
  // journal the checkpoint points at.
  //
  // 日本語
  // 書き込み後・解決前にクラッシュする隙間があっても、cancel の再試行で tool_result を二重に記録しては
  // ならない。そのため既に永続化されたものを集める。永続化済みパーツは、補償的な再試行が公開する結果も
  // 固定する。試行の合間に回収されたレコードは新しい停止からは「既に停止済み」と読めるので、今回の試行の
  // Broker 読み取りから再計算すると、正直な「観測不能」の結果が目撃済みの取り消しへ反転し、
  // チェックポイントが指すジャーナルと矛盾してしまう。
  const journaled = new Map<string, Part[]>();
  for (const entry of await input.session.sink.project()) {
    if (entry.daemonPromptId !== input.promptId || entry.type !== 'tool_result')
      continue;
    for (const part of entry.message?.parts ?? []) {
      const id = part.functionResponse?.id;
      if (typeof id === 'string') journaled.set(id, [part]);
    }
  }
  for (const item of pending) {
    let parts = journaled.get(item.functionCallId);
    if (parts === undefined) {
      const observed = !input.unobserved?.has(item.executionCallId);
      parts = convertToFunctionErrorResponse(
        item.toolName,
        item.functionCallId,
        [],
        observed
          ? 'The Runtime execution was cancelled with its owner.'
          : "The Runtime execution's outcome could not be observed: the Broker fenced the record after losing its owner.",
      );
      const response = parts[0]?.functionResponse;
      if (!response || parts.length !== 1) {
        throw new Error('Runtime result cannot be represented durably.');
      }
      response.response = {
        ...response.response,
        executionStatus: observed ? 'cancelled' : 'unknown',
      };
    }
    const recovered =
      input.broker &&
      input.shell &&
      item.toolName === 'run_shell_command' &&
      !input.unobserved?.has(item.executionCallId)
        ? await recoveredShellCancellationReceipt({
            session: input.session,
            promptId: input.promptId,
            item,
            broker: input.broker,
            shell: input.shell,
          })
        : undefined;
    const outcomeRef =
      recovered ??
      (await input.session.resources.publish(
        'managed-tool-outcome',
        outcomeBytes(item, parts),
      ));
    await recordManagedToolMeasurements(
      input.session,
      item.executionCallId,
      outcomeRef,
      input.broker?.toolMeasurements(item.executionCallId),
    );
    input.broker?.releaseToolMeasurements(item.executionCallId);
    // The assistant's functionCall must meet its functionResponse in the next
    // turn's history, or providers reject the request as malformed.
    // assistant の functionCall は次のターンの履歴で対応する functionResponse と揃っていなければならない。
    // さもないとプロバイダーがリクエストを不正として拒否する。
    if (!journaled.has(item.functionCallId)) {
      await writeRecoveryRecord(input.session, {
        uuid: randomUUID(),
        parentUuid: item.modelMessageId,
        sessionId: input.sessionId,
        timestamp: new Date().toISOString(),
        type: 'tool_result',
        cwd: input.cwd,
        version: 'hosted-harness/1',
        daemonPromptId: input.promptId,
        message: { role: 'user', parts },
      });
    }
    // 【補足】ランタイム待ちのチェックポイント項目を、この結果参照で解決する（記録→解決の順）。
    await harness.resolveAwaitRuntime(item.executionCallId, outcomeRef);
  }
  return 'settled';
}

/**
 * Best-effort stop for the parked executions of a recovered cancellation.
 * A cancellation only becomes durable evidence after the execution reaches a
 * terminal state — issuing cancel is not proof, since the Broker accepts a
 * cancel without having stopped anything yet. An execution the Broker never
 * knew (definitive not-found) is already stopped. A terminally abandoned
 * record is accepted without proof of a stop: the Broker fenced it
 * permanently on loss evidence, so neither cancel nor the terminal poll
 * could ever observe more. A still-reconcilable unknown may cancel its original
 * execution; only a post-cancel settled observation witnesses its stop, and a
 * persistent unknown still fails closed.
 *
 * 日本語
 * 回復した取り消しの、駐車中実行に対するベストエフォートの停止。取り消しは実行が終端状態に達して
 * 初めて永続的な証拠になる。cancel を発行しただけでは証明にならない（Broker は何も止めていなくても
 * cancel を受け付ける）ため。Broker が一度も知らなかった実行（確定的な not-found）は既に停止済み。
 * 終端的に abandoned のレコードは停止の証明無しで受け入れる。Broker が喪失の証拠に基づいて恒久的に
 * フェンスしたので、cancel も終端ポーリングもそれ以上を観測できないため。まだ照合可能な unknown は元の
 * 実行を cancel してよいが、その停止を目撃するのは cancel 後の settled 観測だけで、unknown が続けば
 * 閉じる側（fail closed）に失敗する。
 */
export async function stopParkedRuntimeExecutions(input: {
  session: ManagedSession;
  promptId: string;
  brokerOptions: HostedWorkspaceBrokerOptions;
  /** Caller-owned accumulator the counted ids land in as they are counted,
   * so an attempt that throws mid-stop still carries them — a retried stop
   * reads a reclaimed record as already-stopped, and without the carry the
   * retry would certify the stop nobody observed.
   *
   * 日本語
   * 呼び出し側が所有する蓄積先。数えた ID は数えた時点でここに入るので、停止の途中で throw した試行でも
   * それらを持ち越せる。再試行された停止は回収済みレコードを「既に停止済み」と読むため、持ち越しが無いと
   * 再試行が誰も観測していない停止を認定してしまう。 */
  carryUnobservedInto?: Set<string>;
}): Promise<{
  broker: HostedWorkspaceBroker;
  /** Executions accepted as complete only because the Broker fenced the
   * record terminally: no stop was observed for these, so the caller must
   * not journal them as cancelled.
   *
   * 日本語
   * Broker がレコードを終端的にフェンスしたという理由だけで完了扱いにした実行。停止は観測されて
   * いないので、呼び出し側はこれらを cancelled として記録してはならない。 */
  unobserved: Set<string>;
}> {
  const authorization = await input.session.authority.harnessRunAuthorization();
  if (
    authorization.status !== 'runnable' ||
    authorization.checkpoint.identity.turnId !== input.promptId
  )
    throw new RecoveryDeclined();
  const broker = await originalRuntimeBroker(
    input.session,
    input.promptId,
    authorization.checkpoint.tools?.items ?? [],
    input.brokerOptions,
  );
  // Terminal for the pre-cancel skip — an execution the Broker never knew
  // (a definitive not-found) is already stopped, and a settled result is
  // durable. A permanently fenced record ends the wait too, but the stop
  // was never observed for it, so it is reported separately rather than
  // certified. The post-cancel poll shares only the `settled` half: a
  // record that vanishes after the cancel was issued is one the Broker
  // provably knew one read earlier, so it joins the fenced executions in
  // the unobserved set instead of being certified as a witnessed stop.
  //
  // 日本語
  // cancel 前のスキップにおける終端判定: Broker が一度も知らなかった実行（確定的な not-found）は既に停止済みで、
  // settled の結果は永続的。恒久的にフェンスされたレコードも待ちを終わらせるが、その停止は観測されて
  // いないので認定せず別途報告する。cancel 後のポーリングは `settled` の半分だけを共有する。cancel 発行後に
  // 消えたレコードは、Broker が 1 回前の読み取りで確実に知っていたものなので、目撃済みの停止として
  // 認定せず、フェンスされた実行と同じく unobserved 集合に入れる。
  const stopComplete = (state: { state: string } | undefined): boolean =>
    state === undefined || state.state === 'settled';
  const unobserved = input.carryUnobservedInto ?? new Set<string>();
  for (const item of authorization.checkpoint.tools?.items ?? []) {
    if (item.state !== 'in_progress' || item.outcomeSource !== 'runtime')
      continue;
    // A faulting read observed nothing, so the id rides the carry across
    // the throw — the retry would otherwise read the reclaimed record as
    // already-stopped and certify the stop nobody observed.
    // 読み取りが失敗した場合は何も観測していないので、ID は throw をまたいで持ち越される。そうしないと
    // 再試行が回収済みレコードを「既に停止済み」と読み、誰も観測していない停止を認定してしまう。
    let before: { state: string } | undefined;
    try {
      before = await broker.status(item.executionCallId);
    } catch (cause) {
      unobserved.add(item.executionCallId);
      throw cause;
    }
    if (before?.state === 'unknown') unobserved.add(item.executionCallId);
    if (before?.state === 'abandoned') {
      unobserved.add(item.executionCallId);
      continue;
    }
    if (stopComplete(before)) {
      // A positive witness drops an id a transient fault counted on an
      // earlier attempt; a not-found read is no witness (see above).
      // 肯定的な目撃（settled）は、以前の試行で一時的な障害により数えられた ID を取り除く。
      // not-found の読み取りは目撃ではない（上記参照）。
      if (before?.state === 'settled') unobserved.delete(item.executionCallId);
      continue;
    }
    // 【補足】cancel を発行し（失敗は無視）、最大 30 秒間 250ms 間隔で status をポーリングして終端状態を待つ。
    // settled なら目撃済み停止、not-found/abandoned なら unobserved、unknown や期限切れはエラー。
    await broker.cancel(item.executionCallId).catch(() => undefined);
    const deadline = Date.now() + 30_000;
    for (;;) {
      let status: { state: string } | undefined;
      try {
        status = await broker.status(item.executionCallId);
      } catch (cause) {
        unobserved.add(item.executionCallId);
        throw cause;
      }
      if (status?.state === 'unknown') {
        unobserved.add(item.executionCallId);
        throw new Error('Runtime execution outcome is unknown.');
      }
      if (status === undefined || status.state === 'abandoned') {
        unobserved.add(item.executionCallId);
        break;
      }
      if (status.state === 'settled') {
        unobserved.delete(item.executionCallId);
        break;
      }
      if (Date.now() >= deadline) {
        unobserved.add(item.executionCallId);
        throw new Error(
          'Runtime execution did not reach a terminal state after cancellation.',
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  return { broker, unobserved };
}

/** The Runtime-facing verdict for an interrupted Turn. （中断されたターンに対するランタイム側の判定） */
export type HostedInterruptedTurnRuntime =
  /** Nothing left to stop or settle; the caller's terminal record may land. （止めるもの・決着させるものは残っていない。呼び出し側の終端レコードを書いてよい） */
  | { readonly kind: 'ready'; readonly broker?: HostedWorkspaceBroker }
  /**
   * A durable approval owns the wait. It outlives its owner only as long
   * as its own resolve route stays usable, so the caller must neither
   * settle the Turn over it nor block the Session — the parked approval
   * decides it.
   *
   * 日本語
   * 永続的な承認がこの待ちを所有している。承認は自身の解決ルートが使える限りにおいてのみ所有者より
   * 長生きするので、呼び出し側はターンをその上から決着させても、セッションをブロックしてもならない。
   * 駐車中の承認がそれを決める。
   */
  | { readonly kind: 'held' };

/**
 * Answers every functionCall the dead Turn still owes with a cancelled
 * functionResponse: its assistant message is durable, and a resumed
 * thread carrying a dangling call is a malformed request the provider
 * rejects. Retry-safe — the answered set is re-derived from the journal
 * on every attempt, exactly like the parked-Runtime counterpart above.
 * A call that committed anything is answered by what committed. One that
 * committed nothing is answered as never run (`uncommitted: 'all'`), only
 * when it is a team or agent call no Runtime settlement answers
 * (`'hosted'`), or left as it was (`'none'`).
 *
 * 日本語
 * 死んだターンがまだ負っているすべての functionCall に、取り消しの functionResponse で回答する。その
 * assistant メッセージは永続化済みであり、宙ぶらりんの呼び出しを含む再開スレッドはプロバイダーが拒否する
 * 不正なリクエストになるため。再試行安全: 回答済み集合は試行ごとにジャーナルから導き直す（上の駐車中
 * ランタイム版とまったく同じ）。何かをコミットした呼び出しは、コミットした内容で回答する。何もコミット
 * していない呼び出しは、「一度も実行されなかった」として回答するか（`uncommitted: 'all'`）、ランタイムの
 * 決着が回答しないチーム/エージェント呼び出しの場合だけそうするか（`'hosted'`）、そのまま残す（`'none'`）。
 * 【補足】戻り値は今回新たに回答した呼び出しの数。answerCommittedTurnCalls / answerResumedTurnCalls /
 * settleInterruptedTurnRuntime などから uncommitted を変えて呼ばれる。
 */
async function answerAbandonedTurnCalls(input: {
  session: ManagedSession;
  sessionId: string;
  cwd: string;
  promptId: string;
  message: string;
  uncommitted?: 'all' | 'hosted' | 'none';
  children?: HostedChildAgentSession;
  teams?: HostedTeamSession;
  messages?: HostedSessionMessageSession;
  /** Calls whose Runtime stop was never observed answer with the honest
   * unobservable outcome the parked-Runtime settle journals for them —
   * never a cancellation nobody witnessed.
   *
   * 日本語
   * ランタイムの停止が観測されなかった呼び出しは、駐車中ランタイムの決着処理が記録するのと同じ正直な
   * 「観測不能」の結果で回答する。誰も目撃していない取り消しとしては決して回答しない。 */
  unobserved?: ReadonlySet<string>;
  commands?: HostedSessionCommandSession;
  skills?: HostedSkillCatalog;
  hooks?: HostedHookSession;
  /** A journal projection the caller already holds: one snapshot serves
   * the caller's classification and this answering pass instead of two
   * full walks of the committed events (the settle's projection walk).
   *
   * 日本語
   * 呼び出し側が既に持っているジャーナルの投影。1 つのスナップショットで呼び出し側の分類とこの回答パスの
   * 両方をまかない、コミット済みイベントを 2 回全走査する（決着処理の投影走査）のを避ける。
   * 【補足】Awaited<ReturnType<...>> は「project() の戻り値 Promise を解決した後の型」を表す型演算。 */
  projected?: Awaited<ReturnType<ManagedSession['sink']['project']>>;
}): Promise<number> {
  const uncommitted = input.uncommitted ?? 'all';
  const records = (
    input.projected ?? (await input.session.sink.project())
  ).filter((entry) => entry.daemonPromptId === input.promptId);
  // One authority for the exactly-once predicate: the same helper every
  // replayed fold rides, fed the projection already in hand.
  // exactly-once（ちょうど 1 回）判定の権威は 1 つだけ: 再生されるすべての畳み込みが使うのと同じヘルパーに、
  // 既に手元にある投影を渡す。
  const answered = await journaledToolResultIds(
    input.session,
    input.promptId,
    records,
  );
  // 【補足】owed: 未回答の functionCall ID → {ツール名, それを出した assistant メッセージの uuid}。
  // assistant レコードを走査して集める。'hosted' モードでは skill 呼び出しの回答をバッチで先に計算する。
  const owed = new Map<string, { name: string; messageId: string }>();
  const skillResponses = new Map<string, Part[]>();
  for (const record of records.filter((entry) => entry.type === 'assistant')) {
    const parts = record.message?.parts ?? [];
    if (
      uncommitted === 'hosted' &&
      input.skills &&
      parts.some(
        (part) =>
          part.functionCall?.name === 'skill' &&
          !answered.has(part.functionCall.id ?? ''),
      )
    )
      for (const [id, response] of await hostedSkillBatchResponses(
        input.session,
        input.skills,
        input.promptId,
        record,
        records,
        input.cwd,
        input.hooks,
      ))
        skillResponses.set(id, response);
    for (const part of parts) {
      const call = part.functionCall;
      if (call?.id && call.name && !answered.has(call.id) && !owed.has(call.id))
        owed.set(call.id, {
          name: call.name,
          messageId: record.uuid,
        });
    }
  }
  let answeredNow = 0;
  for (const [functionCallId, call] of owed) {
    const callKey = hostedChildRunIdFor(input.promptId, functionCallId);
    // A background launch and a team tool write only to the journal, before
    // their answers: what committed is answered as committed, never as a
    // call that never ran.
    // バックグラウンド起動とチーム系ツールは、回答より前にジャーナルだけへ書き込む。コミットされた
    // ものはコミット済みとして回答し、決して「一度も実行されなかった呼び出し」としては回答しない。
    const launched = CHILD_LEDGER_TOOL_NAMES.has(call.name)
      ? input.children?.record(callKey)
      : undefined;
    const sent =
      call.name === 'send_message'
        ? sentMessageText(input, functionCallId, callKey)
        : undefined;
    const planDecision =
      call.name === 'team_plan_approval'
        ? await input.teams?.planDecisionEvidence(callKey)
        : undefined;
    // A member's board call shares the team tools' names, but once its
    // outbound committed (H4e-b3) it is a command: answered by its own
    // journal, never as a call that never ran — that would leave the
    // entry live for the relay to deliver after the Turn gave it up.
    // メンバーのボード呼び出しはチーム系ツールと同じ名前を使うが、送信がコミットされた後（H4e-b3）は
    // コマンドである。自身のジャーナルで回答し、「一度も実行されなかった」とは決して回答しない。そうすると
    // ターンが手放した後もエントリーが生きたままになり、リレーが配信してしまうため。
    const commandId =
      input.commands === undefined
        ? undefined
        : sessionCommandId({
            senderSessionId:
              input.session.authority.sessionHeader.sessionKey.sessionId,
            promptKey: hostedPromptKey(input.promptId),
            callId: functionCallId,
          });
    // 【補足】回答パーツの決め方（上から優先）: メモリーツール → skill バッチ回答 → チーム計画承認の決定 →
    // セッションコマンドのジャーナル → send_message の送信結果 → バックグラウンド起動済み →
    // それ以外（コミット状況に応じて取り消し/未実行/unknown のエラー応答、または回答せずスキップ）。
    let parts: Part[];
    if (isHostedMemoryTool(call.name)) {
      if (uncommitted === 'none') continue;
      parts = unconfirmedMemoryResponse(call.name, functionCallId);
    } else if (
      uncommitted === 'hosted' &&
      call.name === 'skill' &&
      input.skills
    ) {
      parts = skillResponses.get(functionCallId)!;
    } else if (planDecision !== undefined) {
      parts = convertToFunctionResponse(call.name, functionCallId, [
        { text: planDecision },
      ]);
    } else if (
      commandId !== undefined &&
      input.commands!.command(commandId) !== undefined
    ) {
      parts = await sessionCommandJournalAnswer(input.commands!, {
        commandId,
        functionCallId,
        toolName: call.name,
      });
    } else if (sent !== undefined) {
      parts = convertToFunctionResponse(call.name, functionCallId, [
        { text: sent },
      ]);
    } else if (launched?.completion === 'sent') {
      const member = input.teams?.membership(callKey);
      parts = convertToFunctionResponse(call.name, functionCallId, [
        {
          text:
            hostedChildBackgroundStartedText(
              launched.kind,
              managedChildTaskId(
                input.session.authority.sessionHeader.sessionKey.sessionId,
                launched.run.executionCallId ?? callKey,
              ),
            ) + (member === undefined ? '' : hostedTeamJoinedText(member)),
        },
      ]);
    } else {
      const committed =
        input.teams !== undefined &&
        HOSTED_TEAM_TOOL_NAMES.includes(call.name) &&
        input.teams.committedBy(call.name, callKey);
      if (
        !committed &&
        (uncommitted === 'none' ||
          (uncommitted === 'hosted' &&
            !HOSTED_TEAM_TOOL_NAMES.includes(call.name) &&
            call.name !== 'team_plan_approval' &&
            call.name !== 'send_message' &&
            !(
              CHILD_LEDGER_TOOL_NAMES.has(call.name) && launched === undefined
            )))
      )
        continue;
      // A6: only a PRESENT ledger's missing record proves never started
      // (admitLaunch commits before dispatch). The continue route's
      // hosted mode refuses the family call outright — the route's catch
      // maps the family to a retriable recovery block — while the
      // terminating settlements ('all') keep folding, but with the
      // unknown-outcome answer that claims nothing.
      // A6: 「一度も開始されていない」ことを証明するのは、台帳が存在していてその中にレコードが無い場合だけ
      // （admitLaunch はディスパッチ前にコミットするため）。continue ルートの hosted モードはこの系統の
      // 呼び出しを即座に拒否し（ルートの catch がこの系統を再試行可能な回復ブロックに対応付ける）、
      // 終了させる決着処理（'all'）は畳み込みを続けるが、何も主張しない unknown 結果の回答を使う。
      const ledgerUnknown =
        CHILD_LEDGER_TOOL_NAMES.has(call.name) && input.children === undefined;
      if (ledgerUnknown && uncommitted === 'hosted')
        throw new HostedChildLedgerRecoveryRequiredError(
          'Child run ledger is unavailable; the gap cannot be proven never-started.',
        );
      // A call whose Runtime stop was never observed answers with the
      // honest unobservable outcome, never a cancellation nobody witnessed.
      // ランタイム停止が観測されなかった呼び出しは正直な「観測不能」の結果で回答し、誰も目撃していない
      // 取り消しとしては回答しない。
      const observed = !input.unobserved?.has(functionCallId);
      parts = convertToFunctionErrorResponse(
        call.name,
        functionCallId,
        [],
        ledgerUnknown
          ? HOSTED_CHILD_LEDGER_UNKNOWN_TEXT
          : !observed
            ? "The Runtime execution's outcome could not be observed: the Broker fenced the record after losing its owner."
            : committed
              ? `The turn was interrupted after this call committed its team change, in full or in part (${input.message}); read task_list before retrying it.`
              : `The tool call never ran: ${input.message}.`,
      );
      const response = parts[0]?.functionResponse;
      if (!response || parts.length !== 1)
        throw new Error('Runtime result cannot be represented durably.');
      response.response = {
        ...response.response,
        executionStatus: ledgerUnknown || !observed ? 'unknown' : 'cancelled',
      };
    }
    await writeRecoveryRecord(
      input.session,
      {
        uuid: randomUUID(),
        parentUuid: call.messageId,
        sessionId: input.sessionId,
        timestamp: new Date().toISOString(),
        type: 'tool_result',
        cwd: input.cwd,
        version: 'hosted-harness/1',
        daemonPromptId: input.promptId,
        message: { role: 'user', parts },
      },
      launched
        ? managedChildTaskId(
            input.sessionId,
            launched.run.executionCallId ?? callKey,
          )
        : undefined,
    );
    answeredNow += 1;
  }
  return answeredNow;
}

/**
 * H4d-b: the answer a send_message call earned when it committed — its
 * outbox entry, or the continuation it launched for a completed child —
 * or undefined when it committed nothing. H4e-b2 names a member and tells
 * a run that proved it never started since, and answers a broadcast by
 * the recipients it committed (decision 9).
 *
 * 日本語
 * H4d-b: send_message 呼び出しがコミットした時点で得るべき回答。その送信箱（outbox）エントリー、または
 * 完了済みの子に対して起動した継続（continuation）。何もコミットしていなければ undefined。H4e-b2 では
 * メンバー名を示し、その後に開始されなかったことが証明された実行を伝え、ブロードキャストにはコミットした
 * 受信者で回答する（決定 9）。
 * 【補足】戻り値の文字列はモデルへの functionResponse のテキストとしてそのまま使われる。
 */
function sentMessageText(
  input: {
    session: ManagedSession;
    promptId: string;
    children?: HostedChildAgentSession;
    messages?: HostedSessionMessageSession;
  },
  callId: string,
  callKey: string,
): string | undefined {
  const message = input.messages?.message(
    sessionMessageId({
      senderSessionId:
        input.session.authority.sessionHeader.sessionKey.sessionId,
      turnId: input.promptId,
      callId,
    }),
  );
  if (message?.direction === 'outbound') {
    if (message.route === 'to_parent') return HOSTED_MESSAGE_TO_PARENT_TEXT;
    if (input.children === undefined)
      return hostedMessageToChildText(message.childRunId);
    const sent = { kind: 'message', childRunId: message.childRunId } as const;
    return hostedRouteAnswer(input.children, {
      ...sent,
      ...hostedRouteDetails(input.session.authority, sent, message.messageId),
    });
  }
  const continued = input.children?.record(callKey);
  if (continued?.predecessorChildRunId) {
    const sent = {
      kind: 'continuation',
      childRunId: continued.childRunId,
      predecessorChildRunId: continued.predecessorChildRunId,
    } as const;
    return hostedRouteAnswer(input.children!, {
      ...sent,
      ...hostedRouteDetails(input.session.authority, sent),
    });
  }
  // H4e-b2 decision 9: a broadcast commits each recipient under its own
  // position's ids. Every position is probed whatever the journaled
  // arguments say, since a hook may have rewritten the input that ran.
  // H4e-b2 決定 9: ブロードキャストは受信者ごとに、その位置（position）の ID でコミットする。フックが実際に
  // 実行された入力を書き換えている可能性があるため、ジャーナル上の引数が何であれ全位置を調べる。
  if (input.children === undefined) return undefined;
  const reached = hostedBroadcastCommitted({
    authority: input.session.authority,
    children: input.children,
    messages: input.messages,
    senderSessionId: input.session.authority.sessionHeader.sessionKey.sessionId,
    promptId: input.promptId,
    callId,
  });
  if (reached.length === 0) return undefined;
  const team = input.session.authority
    .extensionRecordsInDomain('team_state')
    .map((entry) => parseTeamState(entry.record))
    .find((each) => each.lifecycle !== 'deleted');
  const lines = reached
    .map(
      (each) => `- ${each.name ?? `position ${each.position}`}: ${each.text}`,
    )
    .join('\n');
  const arrived = reached.filter((each) => each.arrived).length;
  const head = `The broadcast was interrupted after it was sent to ${reached.length} member${reached.length === 1 ? '' : 's'}${arrived > 0 ? '; do not send it again to the members it reached' : ''}.`;
  // The batch rule keeps the roster the broadcast read; a team deleted or
  // replaced since leaves no roster to tell the rest by, as a live replay
  // finds (decision 9).
  // バッチ規則はブロードキャストが読んだ名簿を保持する。その後チームが削除・置換されていれば、残りの
  // メンバーを伝える名簿が無い（ライブの再生でもそうなる。決定 9）。
  if (
    team === undefined ||
    reached.some(
      (each) =>
        team.members[each.position - 1]?.childRunId !== each.rootChildRunId,
    )
  )
    return `${head} Its team has changed since, so nothing tells who else it was meant for.\n${lines}`;
  const chains = new HostedChildChains(
    input.session.authority.extensionRecordsInDomain('child_run'),
  );
  // A member the call never committed a send to, or whose send reached a
  // run that never started, did not get it; one that has ended since
  // cannot take it by name either.
  // 呼び出しが送信をコミットしなかったメンバー、または送信先の実行が開始されなかったメンバーは受け取って
  // いない。その後終了したメンバーも名前指定では受け取れない。
  // 【補足】各メンバーを missed / ended / settling / stopping / unconfirmed に分類し、モデル向けの案内文に
  // まとめる。
  const missed: string[] = [];
  const ended: string[] = [];
  const settling: string[] = [];
  const stopping: string[] = [];
  const unconfirmed: string[] = [];
  for (const [index, member] of team.members.entries()) {
    const committed = reached.find((each) => each.position === index + 1);
    if (committed?.arrived) continue;
    if (committed?.unconfirmed) {
      unconfirmed.push(member.name);
      continue;
    }
    const view = hostedMemberView(chains, member.childRunId);
    if (view.stoppingBeforeStart) settling.push(member.name);
    else if (view.stopping) stopping.push(member.name);
    else if (isEndedMember(view)) ended.push(member.name);
    else missed.push(member.name);
  }
  return (
    `${head}\n${lines}` +
    (missed.length > 0
      ? `\nIt did not reach: ${missed.join(', ')}. Send to those members by name if they still need it.`
      : '') +
    (ended.length > 0
      ? `\nIt did not reach ${ended.join(', ')}, which ${ended.length === 1 ? 'has' : 'have'} ended and cannot take it.`
      : '') +
    (settling.length > 0
      ? `\nIt did not reach ${settling.join(', ')}, whose latest continuation ${settling.length === 1 ? 'is' : 'are'} being stopped before starting. Check task_list after ${settling.length === 1 ? 'it settles' : 'they settle'}; if ${settling.length === 1 ? 'it ends' : 'they end'} without starting, send by name if still needed.`
      : '') +
    (stopping.length > 0
      ? `\nIt did not reach ${stopping.join(', ')}, which ${stopping.length === 1 ? 'is' : 'are'} being stopped and cannot take it. For more work after ${stopping.length === 1 ? 'it ends' : 'they end'}, launch ${stopping.length === 1 ? 'a new member' : 'new members'} under new names.`
      : '') +
    (unconfirmed.length > 0
      ? `\nDelivery to ${unconfirmed.join(', ')} could not be confirmed. Check with ${unconfirmed.length === 1 ? 'that member' : 'those members'} before sending it again.`
      : '')
  );
}

/** The interruption every settle or resume route below names. （以下の決着/再開ルートすべてが示す中断理由の文言） */
const INTERRUPTED_HARNESS = 'the Harness that asked was interrupted';

// 【補足】個人メモリーツールの結果が永続化される前に中断された場合の回答。結果不明として、自動再試行
// しないようモデルに伝える（読み取り系は status=unavailable、それ以外は unknown）。
function unconfirmedMemoryResponse(name: string, callId: string): Part[] {
  const parts = convertToFunctionErrorResponse(
    name,
    callId,
    [],
    'The personal memory result was not durably recorded before interruption. Its outcome is unknown; do not automatically retry this operation.',
  );
  const response = parts[0]!.functionResponse!;
  response.response = {
    ...response.response,
    status: HOSTED_MEMORY_READS.has(name) ? 'unavailable' : 'unknown',
    executionStatus: 'unknown',
  };
  return parts;
}

// 【補足】回復処理で作った「成功」パーツと、パーツごとの診断情報（observation）の対応。
// WeakSet/WeakMap はキーのオブジェクトが他から参照されなくなれば GC で自動的に消える（Java の
// WeakHashMap に近い）。writeRecoveryRecord が診断（diagnostics）を記録する際に参照する。
const recoveredSuccessfulParts = new WeakSet<object>();
const recoveredFacts = new WeakMap<object, ManagedInvocationObservation>();

// 【補足】core の convertToFunctionResponse / fitChildResultInline のラッパー。結果パーツを
// recoveredSuccessfulParts に登録し、診断上 execution='success' として扱えるようにする。
// Parameters<typeof f> は関数 f の引数タプル型（引数をそのまま転送するための型）。
function convertToFunctionResponse(
  ...args: Parameters<typeof baseFunctionResponse>
): Part[] {
  const parts = baseFunctionResponse(...args);
  for (const part of parts) recoveredSuccessfulParts.add(part);
  return parts;
}

function fitChildResultInline(
  ...args: Parameters<typeof baseFitChildResultInline>
): Part[] {
  const parts = baseFitChildResultInline(...args);
  for (const part of parts) recoveredSuccessfulParts.add(part);
  return parts;
}

// 【補足】回復処理で生成したチャットレコード（tool_result など）をセッションのシンクに書き込む。
// tool_result の場合は、各パーツに対応する実行診断（observation）を複製して taskId や成功フラグ・
// レスポンス内容を反映し、レコードと一緒に記録する。
async function writeRecoveryRecord(
  managed: ManagedSession,
  record: ChatRecord,
  taskId?: string,
): Promise<void> {
  const collector = getManagedExecutionDiagnostics(managed.authority);
  const facts =
    record.type === 'tool_result' && collector
      ? (record.message?.parts ?? []).flatMap((part) => {
          const response = part.functionResponse;
          const fact =
            recoveredFacts.get(part) ??
            (response?.id ? collector.observation(response.id) : undefined);
          if (!fact) return [];
          const observation = structuredClone(fact);
          if (taskId) observation.taskId = taskId;
          if (recoveredSuccessfulParts.has(part))
            observation.execution = 'success';
          observeManagedToolResponse(observation, response?.response);
          return [observation];
        })
      : undefined;
  await managed.sink.write(record, facts);
}

// 【補足】skill 呼び出しの成功結果について、診断情報（許可済み・成功・skill の詳細）を記録し、
// パーツとの対応を recoveredFacts に残す。rememberSkillRefusal は拒否（denied/invalid、未開始）版。
function rememberSkillResult(
  session: ManagedSession,
  catalog: HostedSkillCatalog,
  callId: string,
  args: Record<string, unknown>,
  origin: 'user' | 'model',
  revision: number | undefined,
  parts: Part[],
): Part[] {
  const fact = getManagedExecutionDiagnostics(session.authority)?.observation(
    callId,
  );
  if (fact) {
    fact.toolKind = 'hosted';
    fact.admission = 'allowed';
    fact.execution = 'success';
    fact.skill = hostedSkillDiagnostic(catalog, args, origin, revision);
    for (const part of parts) recoveredFacts.set(part, fact);
  }
  return parts;
}

function rememberSkillRefusal(
  session: ManagedSession,
  callId: string,
  parts: Part[],
  admission: 'denied' | 'invalid',
): Part[] {
  const fact = getManagedExecutionDiagnostics(session.authority)?.observation(
    callId,
  );
  if (fact) {
    fact.toolKind = 'hosted';
    fact.admission = admission;
    fact.execution = 'not_started';
    for (const part of parts) recoveredFacts.set(part, fact);
  }
  return parts;
}

// 【補足】1 つの assistant メッセージ内の skill 呼び出しバッチに対する回答をまとめて作る。
// - skill 以外の呼び出しが混ざっていればバッチ全体を拒否（HOSTED_SKILL_BATCH_REFUSAL）。
// - 既に保存済みの tool_result があればそれを使う。どれかの引数が不正なら全体を拒否。
// - それ以外は hostedSkillResponse で個別に回答を作る。
// - 最後に enforceFunctionResponseBudget でツール出力予算内に収め、切り詰められたかどうか
//   （complete / partial）を診断情報に反映する。
async function hostedSkillBatchResponses(
  session: ManagedSession,
  catalog: HostedSkillCatalog,
  promptId: string,
  assistant: ChatRecord,
  records: readonly ChatRecord[],
  cwd: string,
  hooks?: HostedHookSession,
): Promise<Map<string, Part[]>> {
  const calls = (assistant.message?.parts ?? []).flatMap((part) =>
    part.functionCall?.id ? [part.functionCall] : [],
  );
  const mixed = calls.some((call) => call.name !== 'skill');
  const origin = assistant.clientInitiatedSkills === true ? 'user' : 'model';
  const problems = calls.map((call) =>
    mixed
      ? HOSTED_SKILL_BATCH_REFUSAL
      : catalog.validationError(call.args, origin),
  );
  const entries: Array<{
    callId: string;
    toolName: string;
    responseParts: Part[];
  }> = [];
  for (const [index, call] of calls.entries()) {
    if (call.name !== 'skill') continue;
    const saved = records
      .filter(
        (record) =>
          record.type === 'tool_result' && record.daemonPromptId === promptId,
      )
      .flatMap((record) => record.message?.parts ?? [])
      .filter((part) => part.functionResponse?.id === call.id);
    const responseParts = saved.length
      ? saved
      : problems.some((problem) => problem !== undefined)
        ? rememberSkillRefusal(
            session,
            call.id!,
            convertToFunctionErrorResponse(
              'skill',
              call.id!,
              [],
              problems[index] ??
                'This tool was not executed because another call in the batch has invalid arguments. Retry the batch with corrected arguments.',
            ),
            problems[index] !== undefined ? 'invalid' : 'denied',
          )
        : await hostedSkillResponse(
            session,
            catalog,
            promptId,
            call.id!,
            call.args ?? {},
            origin,
            hooks,
          );
    entries.push({ callId: call.id!, toolName: 'skill', responseParts });
  }
  return new Map(
    enforceFunctionResponseBudget(entries, hostedToolOutputBudget(cwd)).map(
      (entry, index) => {
        const original = entries[index].responseParts;
        const fact = original
          .map((part) => recoveredFacts.get(part))
          .find((value) => value !== undefined);
        if (fact) {
          const observation = structuredClone(fact);
          observation.delivery = isDeepStrictEqual(
            original,
            entry.responseParts,
          )
            ? 'complete'
            : 'partial';
          if (observation.skill)
            observation.skill.delivery = observation.delivery;
          for (const part of entry.responseParts)
            recoveredFacts.set(part, observation);
        }
        return [entry.callId, entry.responseParts];
      },
    ),
  );
}

// 【補足】中断ターンの skill 呼び出し 1 件に対する回答を、ジャーナルに残った証拠から再構成する。
// 1. 引数を検証。フックがある場合は PreToolUse フックの実行記録（hook_execution）を読み、
//    未記録・未開始・入力不一致などなら拒否または HostedHookRecoveryRequiredError（回復に人手が必要）。
// 2. フックの保存結果が deny/block/ask なら拒否回答、updatedInput があれば引数を差し替える。
// 3. 拡張コマンド型の skill なら、有効な config_install の版で expandHostedExtensionCommand を
//    再実行して展開テキストを得る（新たな判断やフックが必要になったら回復不能として throw）。
// 4. それ以外はカタログの静的な応答テキストを返す。
async function hostedSkillResponse(
  session: ManagedSession,
  catalog: HostedSkillCatalog,
  promptId: string,
  callId: string,
  args: unknown,
  origin: 'user' | 'model',
  hooks?: HostedHookSession,
): Promise<Part[]> {
  const refused = (
    reason: string,
    admission: 'denied' | 'invalid' = 'denied',
  ) =>
    rememberSkillRefusal(
      session,
      callId,
      convertToFunctionErrorResponse('skill', callId, [], reason),
      admission,
    );
  const initialProblem = catalog.validationError(args, origin);
  if (initialProblem) return refused(initialProblem, 'invalid');
  if (hooks) {
    const marker = session.authority.extensionRecord(
      'hook_execution',
      hostedHookOccurrenceId(HookEventName.PreToolUse, `${promptId}:${callId}`),
    );
    if (!marker)
      return refused(
        'This Skill call did not run: no PreToolUse Hook decision was recorded before the Harness was interrupted.',
      );
    const record = parseHookExecution(marker.record);
    if (record.run.execution === 'not_started_proven')
      return refused('The turn was cancelled before this tool call ran.');
    if (!record.resultRef) throw new HostedHookRecoveryRequiredError();
    if (
      record.hookId !== '__plan__' ||
      record.eventName !== HookEventName.PreToolUse
    )
      throw new HostedHookRecoveryRequiredError();
    const plan = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(
        await session.resources.read(record.planRef),
      ),
    ) as {
      input: Record<string, unknown>;
      refusedInputDigest?: unknown;
      toolInputOrder?: unknown;
    };
    // A Skill's PreToolUse runs on the model's input in either order, but a
    // plan from an unknown order is no evidence of what it decided.
    // Skill の PreToolUse はどちらの順序でもモデルの入力に対して実行されるが、未知の順序で作られた計画は
    // それが何を決めたかの証拠にならない。
    if (
      plan.toolInputOrder !== undefined &&
      plan.toolInputOrder !== HOSTED_TOOL_INPUT_ORDER
    )
      throw new HostedHookRecoveryRequiredError();
    if (plan.refusedInputDigest !== undefined) {
      const definition = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(
          await session.resources.read(
            session.authority.sessionHeader.definitionRef,
          ),
        ),
      ) as Record<string, unknown>;
      const approval = readHostedApprovalDefinition(definition);
      if (
        !approval ||
        typeof plan.refusedInputDigest !== 'string' ||
        !recordedToolHookFields(
          { input: plan.input, refusedInputDigest: plan.refusedInputDigest },
          {
            tool_name: 'skill',
            tool_input: args,
            tool_use_id: callId,
            permission_mode: approval.mode,
            prompt_id: promptId,
          },
        )
      )
        throw new HostedHookRecoveryRequiredError();
    } else {
      const original = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(
          await session.resources.read(record.inputRef),
        ),
      ) as {
        tool_name?: string;
        tool_use_id?: string;
        prompt_id?: string;
        tool_input?: unknown;
      };
      if (
        original.tool_name !== 'skill' ||
        original.tool_use_id !== callId ||
        original.prompt_id !== promptId ||
        !isDeepStrictEqual(original.tool_input, args)
      )
        throw new HostedHookRecoveryRequiredError();
    }
    const saved = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(
        await session.resources.read(record.resultRef),
      ),
    ) as { output?: HookOutput };
    const output = saved.output && new PreToolUseHookOutput(saved.output);
    const permission = output?.getPermissionDecision();
    if (
      output?.shouldStopExecution() ||
      output?.isBlockingDecision() ||
      permission === 'deny'
    )
      return refused(
        (permission === 'deny' && output?.getPermissionDecisionReason()) ||
          output?.getEffectiveReason() ||
          'PreToolUse Hook denied the call.',
      );
    if (permission === 'ask') return refused(HOSTED_SKILL_APPROVAL_REFUSAL);
    const updated = saved.output?.hookSpecificOutput?.['updatedInput'];
    if (updated && typeof updated === 'object' && !Array.isArray(updated))
      args = updated;
  }
  const problem = catalog.validationError(args, origin);
  const command = catalog.command(args);
  if (!problem && command) {
    const head = session.authority.domainRecord('config_install');
    if (!head) throw new HostedHookRecoveryRequiredError();
    const record = parseManagedConfigInstallRecord(
      JSON.parse(
        (await session.resources.read(head.recordRef)).toString('utf8'),
      ),
    );
    if (record.phase !== 'active') throw new HostedHookRecoveryRequiredError();
    try {
      const text = await expandHostedExtensionCommand({
        session,
        // 【補足】回復時はランタイムを使わないため空オブジェクトを型アサーション（as）で渡している。
        // definitionDigest / decide が呼ばれたら回復不能として throw する。
        broker: {} as HostedWorkspaceBroker,
        promptId,
        callId,
        revision: record.configRevision,
        command,
        args: String((args as Record<string, unknown>)['args'] ?? ''),
        signal: new AbortController().signal,
        definitionDigest: () => {
          throw new HostedHookRecoveryRequiredError();
        },
        decide: async () => {
          throw new HostedHookRecoveryRequiredError();
        },
        completed: async (id, _name, _input, result) => {
          if (
            hooks &&
            !hooks.hasCompletedOccurrence(
              result['executionStatus'] === 'success'
                ? HookEventName.PostToolUse
                : HookEventName.PostToolUseFailure,
              id,
            )
          )
            throw new HostedHookRecoveryRequiredError();
        },
      });
      return rememberSkillResult(
        session,
        catalog,
        callId,
        args as Record<string, unknown>,
        origin,
        record.configRevision,
        convertToFunctionResponse('skill', callId, [{ text }]),
      );
    } catch {
      throw new HostedHookRecoveryRequiredError();
    }
  }
  if (problem) return refused(problem, 'invalid');
  const config = getManagedExecutionDiagnostics(session.authority)?.observation(
    callId,
  )
    ? session.authority.domainRecord('config_install')
    : undefined;
  const revision = config
    ? parseManagedConfigInstallRecord(
        JSON.parse(
          (await session.resources.read(config.recordRef)).toString('utf8'),
        ),
      ).configRevision
    : undefined;
  return rememberSkillResult(
    session,
    catalog,
    callId,
    args as Record<string, unknown>,
    origin,
    revision,
    convertToFunctionResponse('skill', callId, [
      { text: catalog.response(args) },
    ]),
  );
}

/**
 * Answers, by what committed, the calls an interrupted Turn committed but
 * never answered — a team call's writes, a background launch's admission —
 * and leaves every other owed call as it was. Every route that only
 * SETTLES an interrupted Turn runs it before the Turn's terminal: core's
 * orphan repair would otherwise tell the next Turn's model to retry such
 * a call, and the retry redoes it under a new key (a second task, a
 * second member's child). Idempotent; returns how many calls it answered.
 *
 * 日本語
 * 中断されたターンがコミットはしたが回答していない呼び出し（チーム呼び出しの書き込み、バックグラウンド
 * 起動の受理など）に、コミットした内容で回答し、それ以外の未回答呼び出しはそのまま残す。中断ターンを
 * 「決着させるだけ」のすべてのルートは、ターンの終端より前にこれを実行する。さもないと core の孤立呼び出し
 * 修復（orphan repair）が次のターンのモデルにその呼び出しの再試行を促し、再試行は新しいキーでやり直して
 * しまう（2 つ目のタスク、2 人目のメンバーの子など）。冪等で、回答した呼び出しの数を返す。
 * 【補足】uncommitted: 'none' で answerAbandonedTurnCalls を呼ぶ薄いラッパー。
 * 呼び出し元: hosted-harness-session/turn-cancellation.ts など。
 */
export function answerCommittedTurnCalls(input: {
  session: ManagedSession;
  sessionId: string;
  cwd: string;
  promptId: string;
  children?: HostedChildAgentSession;
  teams?: HostedTeamSession;
  messages?: HostedSessionMessageSession;
  commands?: HostedSessionCommandSession;
}): Promise<number> {
  return answerAbandonedTurnCalls({
    ...input,
    message: INTERRUPTED_HARNESS,
    uncommitted: 'none',
  });
}

/**
 * What a route that RESUMES an interrupted Turn answers before the resumed
 * round is read: the committed calls by what committed, and every team or
 * agent call that committed nothing as never run. No Runtime settlement
 * ever answers those, and a resume needs its round whole: a pending file
 * history's check refuses a round with a call unanswered, on every
 * attempt. Runtime calls stay with the checkpoint, and an admitted child
 * is never told it did not start. Idempotent; returns how many it answered.
 *
 * 日本語
 * 中断ターンを「再開する」ルートが、再開するラウンドを読む前に回答するもの: コミット済みの呼び出しは
 * コミットした内容で、何もコミットしていないチーム/エージェント呼び出しは「一度も実行されなかった」として
 * 回答する。ランタイムの決着がそれらに回答することはなく、再開にはラウンド全体が揃っている必要がある
 * （保留中のファイル履歴チェックは、未回答の呼び出しを含むラウンドを毎回拒否する）。ランタイム呼び出しは
 * チェックポイントに任せ、受理済みの子には「開始されなかった」とは決して伝えない。冪等で、回答した数を返す。
 * 【補足】uncommitted: 'hosted' で answerAbandonedTurnCalls を呼ぶ薄いラッパー。
 */
export function answerResumedTurnCalls(input: {
  session: ManagedSession;
  sessionId: string;
  cwd: string;
  promptId: string;
  children?: HostedChildAgentSession;
  teams?: HostedTeamSession;
  messages?: HostedSessionMessageSession;
  commands?: HostedSessionCommandSession;
  skills?: HostedSkillCatalog;
  hooks?: HostedHookSession;
}): Promise<number> {
  return answerAbandonedTurnCalls({
    ...input,
    message: INTERRUPTED_HARNESS,
    uncommitted: 'hosted',
  });
}

/**
 * The agent wait's cancellation settlement (#13708): every outstanding
 * wait run folds the live arm's own abandoned answer and the resolve
 * moves the checkpoint past the wait, so the terminal record can land.
 * The journaled set keeps a replayed cancel silent; the abandoned child
 * is never revoked. Shared by the cancel route and the interrupted-turn
 * funnel: both call the same code the wedge suite pins.
 *
 * 日本語
 * エージェント待ちの取り消し決着（#13708）: 未完了の各待ち実行について、ライブ側と同じ「放棄された」回答を
 * 畳み込み（記録し）、resolve でチェックポイントを待ちの先へ進め、終端レコードを書けるようにする。
 * ジャーナル済み集合により、再生された取り消しは何も書かない。放棄された子エージェントが取り消される
 * （revoke される）ことはない。cancel ルートと中断ターンの合流処理（funnel）で共有され、どちらも wedge
 * テストスイートが固定している同じコードを呼ぶ。
 */
export async function settleCancelledAgentWaitRuns(input: {
  managed: ManagedSession;
  sessionId: string;
  promptId: string;
  cwd: string;
  runs: readonly HarnessAgentWaitRun[];
}): Promise<void> {
  const harness = createManagedHarnessHandle(input.managed);
  const journaled = await journaledToolResultIds(input.managed, input.promptId);
  for (const run of input.runs) {
    const abandoned = convertToFunctionErrorResponse(
      run.toolName,
      run.functionCallId,
      [],
      HOSTED_AGENT_WAIT_ABANDONED_TEXT,
    );
    if (!journaled.has(run.functionCallId))
      await writeRecoveryRecord(input.managed, {
        uuid: randomUUID(),
        parentUuid: run.modelMessageId,
        sessionId: input.sessionId,
        timestamp: new Date().toISOString(),
        type: 'tool_result',
        cwd: input.cwd,
        version: 'hosted-harness/1',
        daemonPromptId: input.promptId,
        message: { role: 'user', parts: abandoned },
      });
    await harness.resolveAwaitAgent(run.childRunId);
  }
}

/**
 * The gap fill of a parked agent-wait round (#13708): a foreground batch
 * parks with some later calls of its last assistant round never reached
 * by the dead loop — the durable wait names only the admitted ones, so
 * each remaining function call must still meet its functionResponse on
 * the resume story, or the model request is malformed. Each fills with
 * the live admission's own never-admitted answer, parented to that
 * round's assistant record; the journaled set keeps a replayed fill
 * silent, and the ledger keeps it honest: a call whose child was
 * admitted in the gap between the last fold and its own wait commit is
 * NOT "never admitted" — it drives to its own terminal through the same
 * poll the live wait ran, and its answer folds truthfully (a fabricated
 * cancellation must never be minted for a live child). A call with no
 * run record fills the live admission's own never-admitted answer.
 * Shared by the continue route, the cancel route, and the
 * interrupted-turn funnel.
 *
 * 日本語
 * 駐車中のエージェント待ちラウンドの隙間埋め（#13708）: フォアグラウンドのバッチは、最後の assistant
 * ラウンドの後半の呼び出しの一部に、死んだループが到達しないまま駐車することがある。永続的な待ちは受理済みの
 * 呼び出しだけを示すので、残りの各 function call も再開時の履歴で functionResponse と揃っていなければ
 * ならず、さもないとモデルリクエストが不正になる。それぞれをライブの受理処理と同じ「受理されなかった」回答で
 * 埋め、そのラウンドの assistant レコードを親にする。ジャーナル済み集合により再生された埋め込みは何も書かず、
 * 台帳（ledger）が正直さを保つ: 最後の畳み込みと自身の待ちコミットの間の隙間で子が受理された呼び出しは
 * 「受理されなかった」ではない。ライブの待ちが行うのと同じポーリングで自身の終端まで駆動し、その回答を
 * 正直に畳み込む（生きている子に対して取り消しを捏造してはならない）。実行レコードの無い呼び出しは、ライブの
 * 受理処理と同じ「受理されなかった」回答で埋める。continue ルート、cancel ルート、中断ターンの合流処理で共有。
 * 【補足】戻り値は書き込んだ回答の数。
 */
export async function fillParkedRoundAgentGaps(input: {
  managed: ManagedSession;
  sessionId: string;
  promptId: string;
  cwd: string;
  /** The never-admitted answer's wording: the cancel route and the
   * recovery family (continue + funnel) name different causes, and the
   * durable journal must not assert one that never happened.
   *
   * 日本語
   * 「受理されなかった」回答の文言。cancel ルートと回復系（continue + 合流処理）では原因の名前が異なり、
   * 永続ジャーナルは起きていないことを主張してはならないため、呼び出し側が指定する。 */
  gapText: string;
  children?: HostedChildAgentSession;
  /** H4d-b: the message funnel, so a committed send_message keeps the
   * answer it earned instead of the never-admitted one.
   *
   * 日本語
   * H4d-b: メッセージの合流処理。コミット済みの send_message が「受理されなかった」ではなく、
   * 本来得た回答を保てるようにする。 */
  messages?: HostedSessionMessageSession;
  skills?: HostedSkillCatalog;
  hooks?: HostedHookSession;
  signal?: AbortSignal;
  consume?: (childRunId: string) => void;
}): Promise<number> {
  const authorization = await input.managed.authority
    .harnessRunAuthorization()
    .catch(() => undefined);
  const waitRuns =
    authorization?.status === 'runnable'
      ? (authorization.checkpoint.agentWait?.runs ?? [])
      : [];
  // The parked round is the one the wait names, never whatever assistant
  // came later — a crash past the last fold can journal another round
  // (a plain tool call whose Runtime wait was never committed), and
  // filling THAT round writes a fabricated answer for a call with no
  // agent story at all.
  // 駐車中のラウンドは待ちが示すラウンドであり、その後に来た任意の assistant ではない。最後の畳み込みの後で
  // クラッシュすると別のラウンド（ランタイム待ちがコミットされなかった普通のツール呼び出し）がジャーナルに
  // 残ることがあり、そのラウンドを埋めると、エージェントとは無関係な呼び出しに捏造した回答を書くことになる。
  const namedRounds = new Set(waitRuns.map((run) => run.modelMessageId));
  // The wait's own calls are never gaps either: their folds and their
  // replay-safe marks belong to the wait-arm channel (settle / resume),
  // and an admitted-but-unsettled wait run polled here would hang the
  // fill forever.
  // 待ち自身の呼び出しも隙間ではない。その畳み込みと再生安全マークは待ち側のチャネル（settle / resume）に
  // 属し、受理済みだが未決着の待ち実行をここでポーリングすると埋め込みが永遠に止まってしまう。
  const waitedCalls = new Set(waitRuns.map((run) => run.functionCallId));
  const projected = await input.managed.sink.project();
  const assistant = projected
    .filter(
      (entry) =>
        entry.daemonPromptId === input.promptId &&
        entry.type === 'assistant' &&
        entry.message?.parts?.some((part) => part.functionCall) &&
        namedRounds.has(entry.uuid),
    )
    .at(-1);
  if (assistant === undefined) return 0;
  // Reuse the projection already in hand: a second project() walks every
  // committed event again, and nothing can change the journal between
  // the two reads (the route holds the turn for the whole recovery).
  // 手元の投影を再利用する。2 回目の project() はコミット済みイベントをすべて走査し直すうえ、2 回の読み取りの
  // 間にジャーナルが変わることはない（ルートが回復処理の間ずっとターンを保持しているため）。
  const journaled = await journaledToolResultIds(
    input.managed,
    input.promptId,
    projected,
  );
  // 【補足】recoveredTasks: callId → 子タスク ID。writeFold が診断の taskId 付与に使う。
  const recoveredTasks = new Map<string, string>();
  const writeFold = async (parts: Part[]): Promise<void> => {
    await writeRecoveryRecord(
      input.managed,
      {
        uuid: randomUUID(),
        parentUuid: assistant.uuid,
        sessionId: input.sessionId,
        timestamp: new Date().toISOString(),
        type: 'tool_result',
        cwd: input.cwd,
        version: 'hosted-harness/1',
        model: 'recovered',
        daemonPromptId: input.promptId,
        message: { role: 'user', parts },
      },
      parts
        .map((part) =>
          part.functionResponse?.id
            ? recoveredTasks.get(part.functionResponse.id)
            : undefined,
        )
        .find((id) => id !== undefined),
    );
  };
  // The fit predicate measures exactly this record shape (a uuid is always
  // 36 chars; the assistant parent is always 36; the timestamp is one ISO
  // string) — never an estimate, or the inline bound would slip. The same
  // template, never a caller lambda: the exact shape is the predicate.
  // 収まるかの判定（fit predicate）はまさにこのレコード形を測る（uuid は常に 36 文字、assistant の親も常に
  // 36 文字、timestamp は 1 つの ISO 文字列）。見積もりではない。見積もりにするとインライン上限がずれるため。
  // 呼び出し側のラムダではなく同じテンプレートを使う: 正確な形そのものが判定基準である。
  // 【補足】fits はセッションストアのインラインリソース上限（maxInlineResourceBytes）以下かを判定する。
  const templateRecord = (parts: Part[]): Buffer =>
    Buffer.from(
      JSON.stringify({
        uuid: '0'.repeat(36),
        parentUuid: '0'.repeat(36),
        sessionId: input.sessionId,
        timestamp: '1970-01-01T00:00:00.000Z',
        type: 'tool_result',
        cwd: input.cwd,
        version: 'hosted-harness/1',
        model: 'recovered',
        daemonPromptId: input.promptId,
        message: { role: 'user', parts },
      }),
      'utf8',
    );
  const fits = (parts: Part[]): boolean =>
    templateRecord(parts).byteLength <=
    HTTP_MANAGED_SESSION_STORE_CONTRACT.maxInlineResourceBytes;
  const skillResponses = input.skills
    ? await hostedSkillBatchResponses(
        input.managed,
        input.skills,
        input.promptId,
        assistant,
        projected,
        input.cwd,
        input.hooks,
      )
    : new Map<string, Part[]>();
  let filled = 0;
  for (const part of assistant.message?.parts ?? []) {
    const callId = part.functionCall?.id;
    const name = part.functionCall?.name;
    if (typeof callId !== 'string' || typeof name !== 'string') continue;
    if (waitedCalls.has(callId)) continue;
    // The journaled set gates only the fold, never the replay-safe marks —
    // both sibling arms in this diff document and follow the same rule.
    // ジャーナル済み集合が制御するのは畳み込み（記録）だけで、再生安全マークは制御しない。この差分の兄弟の
    // 分岐も同じ規則を文書化し従っている。
    const foldOwed = !journaled.has(callId);
    if (isHostedMemoryTool(name)) {
      if (foldOwed) {
        await writeFold(unconfirmedMemoryResponse(name, callId));
        filled += 1;
      }
      continue;
    }
    if (name === 'skill' && input.skills) {
      if (foldOwed) {
        await writeFold(skillResponses.get(callId)!);
        filled += 1;
      }
      continue;
    }
    const children = input.children;
    const sent =
      name === 'send_message'
        ? sentMessageText(
            {
              session: input.managed,
              promptId: input.promptId,
              children,
              messages: input.messages,
            },
            callId,
            hostedChildRunIdFor(input.promptId, callId),
          )
        : undefined;
    if (sent !== undefined) {
      if (foldOwed) {
        await writeFold(
          convertToFunctionResponse(name, callId, [{ text: sent }]),
        );
        filled += 1;
      }
      continue;
    }
    // A6: an unavailable child ledger is unknown evidence, not the
    // never-started proof a present ledger's missing record gives
    // (admitLaunch commits before dispatch). Block, never fold "never ran".
    // An already-journaled gap owes nothing: a replayed fill stays silent.
    // The cancel route and the interrupted-turn settle funnel pre-abort this
    // fill so they terminate at once; for a family call with no ledger, their
    // exempted fold writes the unknown-outcome answer that claims nothing,
    // never "never ran".
    // Only the live-signal continue route blocks — its catch maps the
    // family to a retriable recovery block.
    //
    // 日本語
    // A6: 子実行台帳が利用できないのは「不明」という証拠であり、存在する台帳にレコードが無いことで得られる
    // 「開始されていない」証明ではない（admitLaunch はディスパッチ前にコミットする）。ブロックし、
    // 「実行されなかった」とは決して畳み込まない。既にジャーナル済みの隙間は何も負わない（再生された埋め込みは
    // 何も書かない）。cancel ルートと中断ターンの決着合流処理はこの埋め込みを事前に中断（pre-abort）して
    // 即座に終わらせる。台帳の無いこの系統の呼び出しについては、免除された畳み込みが何も主張しない
    // unknown 結果の回答を書き、「実行されなかった」とは書かない。ブロックするのはライブのシグナルを持つ
    // continue ルートだけで、その catch がこの系統を再試行可能な回復ブロックに対応付ける。
    if (
      foldOwed &&
      children === undefined &&
      CHILD_LEDGER_TOOL_NAMES.has(name)
    ) {
      if (input.signal?.aborted !== true)
        throw new HostedChildLedgerRecoveryRequiredError(
          'Child run ledger is unavailable; the gap cannot be proven never-started.',
        );
      await writeFold(
        convertToFunctionErrorResponse(
          name,
          callId,
          [],
          HOSTED_CHILD_LEDGER_UNKNOWN_TEXT,
        ),
      );
      filled += 1;
      journaled.add(callId);
      continue;
    }
    const admitted =
      children === undefined
        ? undefined
        : children.record(hostedChildRunIdFor(input.promptId, callId));
    if (admitted)
      recoveredTasks.set(
        callId,
        managedChildTaskId(
          input.sessionId,
          admitted.run.executionCallId ??
            hostedChildRunIdFor(input.promptId, callId),
        ),
      );
    if (children === undefined || admitted === undefined) {
      if (foldOwed) {
        await writeFold(
          convertToFunctionErrorResponse(name, callId, [], input.gapText),
        );
        filled += 1;
      }
    } else if (admitted.completion === 'sent') {
      // A background delegation answered with the live arm's started
      // receipt: no wait row exists for it, so its consumption belongs to
      // the wake pump — never to this fill.
      // バックグラウンド委任は、ライブ側の「開始した」受領で回答される。待ち行が存在しないので、その消費は
      // ウェイクポンプ（wake pump）の役目であり、この埋め込みの役目ではない。
      if (foldOwed) {
        const taskId = managedChildTaskId(
          input.managed.authority.sessionHeader.sessionKey.sessionId,
          admitted.run.executionCallId ??
            hostedChildRunIdFor(input.promptId, callId),
        );
        await writeFold(
          convertToFunctionResponse(name, callId, [
            { text: hostedChildBackgroundStartedText(admitted.kind, taskId) },
          ]),
        );
        filled += 1;
      }
    } else {
      const runId =
        admitted.run.executionCallId ??
        hostedChildRunIdFor(input.promptId, callId);
      // Mirrors the live wait's own loop (sans the wait resolve — the
      // orphan carries no wait row): poll the ledger to a terminal and
      // fold what really happened, nothing fabricated.
      // ライブの待ち自身のループを模倣する（待ちの resolve は除く。孤立した呼び出しには待ち行が無い）:
      // 台帳を終端までポーリングし、実際に起きたことを畳み込む。何も捏造しない。
      // 【補足】中断シグナル → 放棄回答、failed/cancelled/recovery_blocked → 終了回答、
      // acceptance（結果受理）あり → 結果本文、のいずれかになるまで 250ms 間隔でポーリングする。
      for (;;) {
        if (input.signal?.aborted === true) {
          if (foldOwed) {
            await writeFold(
              convertToFunctionErrorResponse(
                name,
                callId,
                [],
                HOSTED_AGENT_WAIT_ABANDONED_TEXT,
              ),
            );
            filled += 1;
          }
          break;
        }
        const record = children.record(runId);
        // #14387: a recovery-blocked child is an ending too — its outcome
        // is unwitnessed, but the orphan fill must not poll forever.
        // #14387: 回復ブロックされた子も終了の一種。その結果は目撃されていないが、孤立呼び出しの埋め込みが
        // 永遠にポーリングし続けてはならない。
        if (
          record !== undefined &&
          (record.run.state === 'failed' ||
            record.run.state === 'cancelled' ||
            record.run.state === 'recovery_blocked')
        ) {
          if (foldOwed) {
            await writeFold(
              convertToFunctionErrorResponse(
                name,
                callId,
                [],
                childRunEndedText(record),
              ),
            );
            filled += 1;
          }
          break;
        }
        const acceptance = children.acceptance(runId);
        if (acceptance !== undefined) {
          const text = (
            await input.managed.resources.read(acceptance.contentRef)
          ).toString('utf8');
          // One fit discipline with the live arm (R3-2): the answer still
          // must land, folded to the inline bound with its marker instead
          // of erroring the recovered Turn — the full bytes stay on the
          // acceptance record, and the exact template measures the fold.
          // A worktree child's merge outcome follows, as on the live arm.
          // ライブ側と同じ収め方（R3-2）: 回答は必ず書かれねばならず、回復したターンをエラーにする代わりに
          // マーカー付きでインライン上限まで切り詰めて畳み込む。全バイトは acceptance レコードに残り、
          // 正確なテンプレートが畳み込みを測る。worktree 子のマージ結果がライブ側と同様に後に続く。
          const fitted = fitChildResultInline(
            name,
            callId,
            text,
            fits,
            await childWorkspaceAnswerSuffix(
              record?.kind === 'child_agent' ? record : undefined,
              acceptance,
              (ref) => input.managed.resources.read(ref),
            ),
          );
          if (foldOwed) {
            await writeFold(fitted);
            filled += 1;
          }
          // The replay-safe marks still run when the fold already landed.
          // 畳み込みが既に書かれていても、再生安全マークは実行する。
          await children.markAccepted(runId);
          input.consume?.(runId);
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    journaled.add(callId);
  }
  return filled;
}

/**
 * A member command call's answer by what its journal committed (H4e-b3
 * decision 14): an accepted entry's reply; a planned entry cancelled and
 * told as not sent; a handed-over one told it reached the leader with its
 * reply still missing and a write possibly landed; rejected, cancelled
 * and unknown said so. The settle's conflict is the relay race's own
 * evidence: once it loses, the journal is re-read and answered as it
 * committed. It never consumes the entry — no waiting call reads it.
 *
 * 日本語
 * メンバーのコマンド呼び出しに対する、ジャーナルがコミットした内容による回答（H4e-b3 決定 14）:
 * accepted のエントリーは返信、planned のエントリーは取り消して「未送信」と伝え、引き渡し済みのものは
 * 「リーダーに届いたが返信がまだ無く、書き込みが反映された可能性がある」と伝え、rejected / cancelled /
 * unknown はそのとおりに伝える。決着処理での競合（conflict）はリレーとの競争の証拠そのもの: 負けたら
 * ジャーナルを読み直し、コミットされたとおりに回答する。エントリーを消費（consume）することはない
 * （待っている呼び出しはそれを読まないため）。
 * 【補足】競合で負けた場合などは最大 4 回まで読み直す。それでも決まらなければエラー。
 */
async function sessionCommandJournalAnswer(
  commands: HostedSessionCommandSession,
  run: Pick<HarnessCommandWaitRun, 'commandId' | 'functionCallId' | 'toolName'>,
): Promise<Part[]> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const record = commands.command(run.commandId);
    const state =
      record === undefined
        ? 'planned'
        : (record.run.delivery?.state ?? 'planned');
    if (state === 'accepted' || state === 'consumed') {
      const reply = await commands.readReply(run.commandId);
      if (reply === null) continue;
      return reply.outcome === 'answered'
        ? convertToFunctionResponse(run.toolName, run.functionCallId, [
            { text: reply.text },
          ])
        : convertToFunctionErrorResponse(
            run.toolName,
            run.functionCallId,
            [],
            reply.text,
          );
    }
    try {
      if (record !== undefined && state === 'planned') {
        await commands.settle(run.commandId, 'cancelled');
      } else if (state === 'accepting') {
        await commands.settle(run.commandId, 'unknown');
      }
    } catch (cause) {
      if (cause instanceof ManagedSessionConflictError) continue;
      throw cause;
    }
    return convertToFunctionErrorResponse(
      run.toolName,
      run.functionCallId,
      [],
      sessionCommandEvidenceText(
        // The accepted/consumed arm above answered already; what remains
        // of the delivery vocabulary is exactly the settle-relevant five.
        // accepted/consumed の分岐は上で既に回答済み。配信状態の語彙の残りは、決着に関係するちょうど 5 つ。
        state as 'planned' | 'accepting' | 'rejected' | 'cancelled' | 'unknown',
        record?.kind,
      ),
    );
  }
  throw new Error(`Session command ${run.commandId} never settled.`);
}

/**
 * The command wait's cancellation settlement (H4e-b3 decision 14): every
 * outstanding wait run is answered by what its own journal committed —
 * an accepted entry's reply; a planned entry cancelled and told as not
 * sent; a handed-over one told it reached the leader with its reply still
 * missing and a write possibly landed; rejected, cancelled and unknown
 * said so — or the checkpoint moves past the wait with no terminal
 * record stranding the Turn. The settle's conflict is the relay race's
 * own evidence: once it loses, the journal is re-read and answered as it
 * committed. The journaled set keeps a replayed cancel silent. Shared by
 * the cancel/close path and the interrupted-turn settle.
 *
 * 日本語
 * コマンド待ちの取り消し決着（H4e-b3 決定 14）: 未完了の各待ち実行に、それ自身のジャーナルがコミットした
 * 内容で回答する（accepted は返信、planned は取り消して未送信と伝え、引き渡し済みはリーダーに届いたが
 * 返信が無く書き込みが反映された可能性を伝え、rejected / cancelled / unknown はそのとおりに伝える）。
 * あるいは、ターンを立ち往生させる終端レコード無しにチェックポイントを待ちの先へ進める。決着での競合は
 * リレー競争の証拠であり、負けたらジャーナルを読み直してコミットどおりに回答する。ジャーナル済み集合に
 * より再生された取り消しは何も書かない。cancel/close 経路と中断ターンの決着で共有。
 */
export async function settleCancelledCommandWaitRuns(input: {
  managed: ManagedSession;
  sessionId: string;
  promptId: string;
  cwd: string;
  runs: readonly HarnessCommandWaitRun[];
  commands: HostedSessionCommandSession;
}): Promise<void> {
  const harness = createManagedHarnessHandle(input.managed);
  const journaled = await journaledToolResultIds(input.managed, input.promptId);
  for (const run of input.runs) {
    const parts = await sessionCommandJournalAnswer(input.commands, run);
    if (!journaled.has(run.functionCallId))
      await writeRecoveryRecord(input.managed, {
        uuid: randomUUID(),
        parentUuid: run.modelMessageId,
        sessionId: input.sessionId,
        timestamp: new Date().toISOString(),
        type: 'tool_result',
        cwd: input.cwd,
        version: 'hosted-harness/1',
        daemonPromptId: input.promptId,
        message: { role: 'user', parts },
      });
    await harness.resolveAwaitCommand(run.commandId);
  }
}

/**
 * The gap fill of a parked command round (H4e-b3 decision 4): a command
 * batch parks with some calls of its last assistant round never reached
 * by the dead loop — the checkpoint names every admitted command call,
 * so the only gaps are the journal-only siblings (`send_message` to
 * `"parent"`), which fill from what committed, and anything validation
 * refused, which never ran. A call named by the checkpoint is never a
 * gap: its fold and its replay-safe marks belong to the wait-arm channel
 * (settle / resume). Shared by the cancel/close path and the
 * interrupted-turn settle.
 *
 * 日本語
 * 駐車中のコマンドラウンドの隙間埋め（H4e-b3 決定 4）: コマンドバッチは、最後の assistant ラウンドの
 * 呼び出しの一部に死んだループが到達しないまま駐車することがある。チェックポイントは受理済みのコマンド
 * 呼び出しをすべて示すので、隙間になりうるのはジャーナルのみの兄弟（`"parent"` 宛ての `send_message`）
 * （コミットされた内容で埋める）と、検証で拒否された呼び出し（一度も実行されていない）だけ。チェック
 * ポイントが示す呼び出しは決して隙間ではない（その畳み込みと再生安全マークは待ち側チャネル settle / resume
 * に属する）。cancel/close 経路と中断ターンの決着で共有。
 */
export async function fillParkedRoundCommandGaps(input: {
  managed: ManagedSession;
  sessionId: string;
  promptId: string;
  cwd: string;
  /** The never-admitted sibling's answer wording, caller-named. （受理されなかった兄弟呼び出しへの回答文言。呼び出し側が指定する） */
  gapText: string;
  commands: HostedSessionCommandSession;
  children?: HostedChildAgentSession;
  messages?: HostedSessionMessageSession;
  /** The continue route passes its live signal; the pre-aborted cancel
   * and settle callers terminate at once on the exempted fold.
   *
   * 日本語
   * continue ルートはライブのシグナルを渡す。事前中断済みの cancel / settle の呼び出し側は、免除された
   * 畳み込みで即座に終了する。 */
  signal?: AbortSignal;
}): Promise<number> {
  const authorization = await input.managed.authority
    .harnessRunAuthorization()
    .catch(() => undefined);
  const waitRuns =
    authorization?.status === 'runnable'
      ? (authorization.checkpoint.commandWait?.runs ?? [])
      : [];
  const namedRounds = new Set(waitRuns.map((run) => run.modelMessageId));
  const waitedCalls = new Set(waitRuns.map((run) => run.functionCallId));
  const projected = await input.managed.sink.project();
  const assistant = projected
    .filter(
      (entry) =>
        entry.daemonPromptId === input.promptId &&
        entry.type === 'assistant' &&
        entry.message?.parts?.some((part) => part.functionCall) &&
        namedRounds.has(entry.uuid),
    )
    .at(-1);
  if (assistant === undefined) return 0;
  const journaled = await journaledToolResultIds(
    input.managed,
    input.promptId,
    projected,
  );
  let filled = 0;
  for (const part of assistant.message?.parts ?? []) {
    const callId = part.functionCall?.id;
    const name = part.functionCall?.name;
    if (typeof callId !== 'string' || typeof name !== 'string') continue;
    if (waitedCalls.has(callId)) continue;
    const foldOwed = !journaled.has(callId);
    if (
      foldOwed &&
      input.children === undefined &&
      CHILD_LEDGER_TOOL_NAMES.has(name)
    ) {
      // A6: this fill never reads the ledger, so the sibling cannot be
      // proven never started without it. A live signal (the continue
      // route) refuses — its catch maps the family to a retriable block;
      // a pre-aborted caller (cancel, settle) keeps terminating, on the
      // unknown-outcome answer that claims nothing.
      // A6: この埋め込みは台帳を読まないので、台帳無しには兄弟呼び出しが開始されなかったことを証明できない。
      // ライブのシグナル（continue ルート）は拒否する（その catch がこの系統を再試行可能なブロックに対応付ける）。
      // 事前中断済みの呼び出し側（cancel、settle）は、何も主張しない unknown 結果の回答で終了を続ける。
      if (input.signal?.aborted !== true)
        throw new HostedChildLedgerRecoveryRequiredError(
          'Child run ledger is unavailable; the gap cannot be proven never-started.',
        );
      await writeRecoveryRecord(input.managed, {
        uuid: randomUUID(),
        parentUuid: assistant.uuid,
        sessionId: input.sessionId,
        timestamp: new Date().toISOString(),
        type: 'tool_result',
        cwd: input.cwd,
        version: 'hosted-harness/1',
        model: 'recovered',
        daemonPromptId: input.promptId,
        message: {
          role: 'user',
          parts: convertToFunctionErrorResponse(
            name,
            callId,
            [],
            HOSTED_CHILD_LEDGER_UNKNOWN_TEXT,
          ),
        },
      });
      filled += 1;
      continue;
    }
    const sent =
      name === 'send_message'
        ? await sentMessageText(
            {
              session: input.managed,
              promptId: input.promptId,
              children: input.children,
              messages: input.messages,
            },
            callId,
            hostedChildRunIdFor(input.promptId, callId),
          )
        : undefined;
    // 【補足】タスク系ツールと exit_plan_mode は「planned（未送信）」のコマンド証拠文言で、
    // それ以外は呼び出し側指定の gapText で回答する。
    let parts: Part[] | undefined;
    if (isHostedMemoryTool(name)) {
      parts = unconfirmedMemoryResponse(name, callId);
    } else if (sent !== undefined) {
      parts = convertToFunctionResponse(name, callId, [{ text: sent }]);
    } else {
      parts = convertToFunctionErrorResponse(
        name,
        callId,
        [],
        ['task_list', 'task_create', 'task_update', 'exit_plan_mode'].includes(
          name,
        )
          ? sessionCommandEvidenceText('planned')
          : input.gapText,
      );
    }
    if (foldOwed) {
      await writeRecoveryRecord(input.managed, {
        uuid: randomUUID(),
        parentUuid: assistant.uuid,
        sessionId: input.sessionId,
        timestamp: new Date().toISOString(),
        type: 'tool_result',
        cwd: input.cwd,
        version: 'hosted-harness/1',
        model: 'recovered',
        daemonPromptId: input.promptId,
        message: { role: 'user', parts },
      });
      filled += 1;
    }
    journaled.add(callId);
  }
  return filled;
}

/**
 * The tool names a takeover may answer from the journal alone (#13847):
 * the child orchestration and team vocabulary commits its own durable
 * records before its answers, so a crash between the two leaves the
 * evidence the answer family above reads. Any other name keeps its
 * decline — an owed Runtime call cannot be proven stopped or never run.
 *
 * 日本語
 * 引き継ぎがジャーナルだけから回答してよいツール名（#13847）。子のオーケストレーションとチーム系の語彙は、
 * 回答より前に自身の永続レコードをコミットするので、その間でクラッシュしても上の回答処理群が読む証拠が
 * 残る。それ以外の名前は拒否のまま: 未回答のランタイム呼び出しは、停止したことも実行されなかったことも
 * 証明できないため。
 */
const JOURNAL_ONLY_ANSWERABLE_TOOLS: ReadonlySet<string> = new Set([
  'agent',
  'workflow',
  'send_message',
  'team_plan_approval',
  ...HOSTED_TEAM_TOOL_NAMES,
]);

/**
 * The journal-only interrupted-Turn settlement (#13847): a Turn whose
 * batch committed nothing but journal writes — a background launch, a
 * team call — parks at a model-start phase (or a checkpoint that never
 * bound it), and the typed decline for that park used to wedge the
 * Session forever: the coordinator stamps the Turn terminally failed
 * while the journal keeps the input unsettled, so every later load is
 * refused and the child result relay can never record its attach and
 * result. When the durable journal proves the Turn's still-owed calls
 * are all of the answerable family, the takeover settles instead:
 * every owed call meets its functionResponse (committed ones by their
 * own per-call evidence, the rest as never run — a dangling call would
 * make the resumed thread a malformed request), the dead Turn's pending
 * file-history obligation drops exactly as the interrupted-Turn funnel
 * drops it, and the terminal record settles the Turn so the lead loads
 * again. The answer is the pre-G3 `inapplicable`: a settled Turn owes a
 * takeover nothing, and every redrive of this state converges on the
 * plain attach. A Turn the evidence does not cover — no accepted input,
 * an owed call outside the family, or one whose evidence funnel this
 * load does not hold — returns undefined and keeps its typed decline,
 * never a minted answer. Idempotent: a retry after a partial settle
 * re-derives the owed set from the journal, and a retry after the
 * terminal lands answers `inapplicable` on the settled input.
 *
 * 日本語
 * ジャーナルのみの中断ターン決着（#13847）: バッチがジャーナルへの書き込み（バックグラウンド起動、チーム
 * 呼び出し）しかコミットしていないターンは、モデル開始フェーズ（またはそれを束縛しなかったチェック
 * ポイント）で駐車する。以前はその駐車に対する型付き拒否がセッションを永久に動けなくしていた: コーディネーター
 * はターンを終端的に失敗とするが、ジャーナルは入力を未決着のまま保つので、以降のすべての読み込みが拒否され、
 * 子の結果リレーは attach と結果を記録できなくなる。永続ジャーナルが、ターンの未回答呼び出しがすべて回答可能な
 * 系統であると証明できる場合、引き継ぎは代わりに決着させる: 未回答の各呼び出しに functionResponse を揃え
 * （コミット済みのものはその呼び出し単位の証拠で、残りは「実行されなかった」として。宙ぶらりんの呼び出しは
 * 再開スレッドを不正なリクエストにするため）、死んだターンの保留中ファイル履歴義務を中断ターンの合流処理と
 * まったく同じように取り下げ、終端レコードでターンを決着させてリードが再び読み込めるようにする。回答は
 * G3 以前の `inapplicable`: 決着済みのターンは引き継ぎに何も負わず、この状態の再駆動はすべて通常の attach に
 * 収束する。証拠がカバーしないターン（受理済み入力が無い、系統外の未回答呼び出しがある、その証拠の合流処理を
 * この読み込みが持っていない）は undefined を返して型付き拒否を保ち、回答を捏造しない。冪等: 部分的な決着の
 * 後の再試行はジャーナルから未回答集合を導き直し、終端が書かれた後の再試行は決着済み入力に対して
 * `inapplicable` を返す。
 */
async function settleJournalOnlyInterruptedTurn(input: {
  session: ManagedSession;
  sessionId: string;
  cwd: string;
  promptId: string;
  children?: HostedChildAgentSession;
  teams?: HostedTeamSession;
  messages?: HostedSessionMessageSession;
  commands?: HostedSessionCommandSession;
}): Promise<HostedRuntimeRecoveryOutcome | undefined> {
  const authority = input.session.authority;
  let accepted = false;
  let settled = false;
  for (const event of authority.eventsInSequenceRange(
    1,
    authority.committedSequence,
  )) {
    if (
      event.kind === 'input.accepted' &&
      event.payload['turnId'] === input.promptId
    )
      accepted = true;
    else if (
      event.kind === 'turn.settled' &&
      event.payload['turnId'] === input.promptId
    )
      settled = true;
  }
  if (settled) return inapplicable();
  if (!accepted) return undefined;
  const projected = await input.session.sink.project();
  const records = projected.filter(
    (entry) => entry.daemonPromptId === input.promptId,
  );
  const answered = await journaledToolResultIds(
    input.session,
    input.promptId,
    records,
  );
  for (const record of records) {
    if (record.type !== 'assistant') continue;
    for (const part of record.message?.parts ?? []) {
      const call = part.functionCall;
      if (!call?.id || !call.name || answered.has(call.id)) continue;
      if (!JOURNAL_ONLY_ANSWERABLE_TOOLS.has(call.name)) return undefined;
      // The evidence each answer rides is per-call durable state inside
      // its own funnel; without that funnel the honest answer does not
      // exist, and a minted never-ran would be a false terminal for work
      // the journal may actually carry.
      // 各回答が依拠する証拠は、それぞれの合流処理（funnel）内の呼び出し単位の永続状態。その合流処理が
      // 無ければ正直な回答は存在せず、捏造した「実行されなかった」は、ジャーナルが実際には保持している
      // かもしれない作業に対する偽の終端になる。
      if (
        CHILD_LEDGER_TOOL_NAMES.has(call.name) &&
        input.children === undefined
      )
        return undefined;
      if (
        call.name === 'send_message' &&
        (input.messages === undefined || input.children === undefined)
      )
        return undefined;
      // A team call's committed evidence rides two disjoint funnels —
      // `teams.committedBy` for a lead's own team writes, and the H4e-b3
      // command journal once a member board call's outbound commits —
      // so BOTH must be held, exactly like the send_message guard above.
      // チーム呼び出しのコミット済み証拠は 2 つの独立した合流処理にまたがる（リード自身のチーム書き込みは
      // `teams.committedBy`、メンバーのボード呼び出しは送信コミット後の H4e-b3 コマンドジャーナル）。
      // そのため上の send_message のガードとまったく同様に、両方を持っていなければならない。
      if (
        HOSTED_TEAM_TOOL_NAMES.includes(call.name) &&
        (input.teams === undefined || input.commands === undefined)
      )
        return undefined;
      // A plan approval's committed evidence is the plan decision the
      // teams funnel alone records (teams.planDecisionEvidence) — the
      // standalone HOSTED_TEAM_PLAN_TOOL never lands in the team-tools
      // name list, so it keeps its own one-funnel guard.
      // 計画承認のコミット済み証拠は、teams の合流処理だけが記録する計画決定（teams.planDecisionEvidence）。
      // 単独の HOSTED_TEAM_PLAN_TOOL はチーム系ツール名リストに入らないので、独自の単一合流ガードを保つ。
      if (call.name === 'team_plan_approval' && input.teams === undefined)
        return undefined;
    }
  }
  await answerAbandonedTurnCalls({
    session: input.session,
    sessionId: input.sessionId,
    cwd: input.cwd,
    promptId: input.promptId,
    message: INTERRUPTED_HARNESS,
    uncommitted: 'all',
    children: input.children,
    teams: input.teams,
    messages: input.messages,
    commands: input.commands,
    projected,
  });
  // The dead Turn's pending file-history obligation dies with it, the
  // same shape the interrupted-Turn funnel commits: kept snapshots,
  // dropped marker, or every later load stays refused on the marker.
  // 死んだターンの保留中ファイル履歴義務はターンとともに消える。中断ターンの合流処理がコミットするのと
  // 同じ形（スナップショットは保持、マーカーは削除）。そうしないと以降の読み込みがマーカーで拒否され続ける。
  const savedHistory = await readHostedFileHistory(input.session);
  if (savedHistory?.pendingTurn === input.promptId) {
    await commitHostedFileHistory(input.session, {
      schemaVersion: 1,
      state: savedHistory.state,
      pendingTurn: null,
      pendingUndo: null,
    });
  }
  // The interrupted Turn's terminal: the same cancelled result the
  // channel wake settle stamps (F5), so the input settles and — with
  // the park at a model-start phase — the checkpoint hands the Session
  // over to its next Turn in the same commit.
  // 中断ターンの終端: チャネルのウェイク決着（F5）が刻むのと同じ cancelled の結果。これで入力が決着し、
  // モデル開始フェーズでの駐車と合わせて、チェックポイントが同じコミットでセッションを次のターンへ引き渡す。
  // 【補足】ChatRecord 型に subtype/systemPayload が無いため `as unknown as ChatRecord` で二段階の型
  // アサーションをしている（TypeScript で互換性の無い型へ強制変換する定型句）。
  await writeRecoveryRecord(input.session, {
    uuid: randomUUID(),
    parentUuid: null,
    sessionId: input.sessionId,
    timestamp: new Date().toISOString(),
    type: 'system',
    cwd: input.cwd,
    version: 'hosted-harness/1',
    subtype: 'turn_result',
    systemPayload: {
      promptId: input.promptId,
      state: 'cancelled',
      stopReason: 'harness_interruption',
      endedAt: Date.now(),
    },
  } as unknown as ChatRecord);
  return inapplicable();
}

/**
 * H5/F5 follow-up: the Runtime-facing settlement of an interrupted Turn
 * ahead of its terminal record. A Turn that died inside a tool call parked
 * its checkpoint in `await_runtime`, and a terminal record advances the
 * checkpoint from a model-start phase alone — settling only the record
 * wedges the Session on the next `requireModelStart`. Mirrors the takeover
 * cancellation: prove the parked executions stopped, settle them cancelled
 * (their functionCall must meet a functionResponse before the next model
 * round), and drop the dead Turn's pending file-history obligation on
 * every reachable checkpoint — a retry whose first attempt already left
 * the wait included — or the terminal record strands the marker at
 * `before_model`, where no load can ever clear it. A Turn parked in
 * `await_action` is held while its approval stays `requested` and its
 * deadline lives — the interrupted owner's expiry timer died with it, so
 * an unanswered ask whose deadline passed is expired here before the same
 * ending. A Turn parked at an agent wait (#13708) settles the same way the
 * takeover cancellation does: its outstanding waits fold the live arm's
 * abandoned answers, the resolve moves the checkpoint past the wait, and
 * the round's never-reached calls pair off. Once the durable Action is
 * final, the wait is advanced, the abandoned calls answered, and the
 * turn's Workspace acquisition (its promptId-named runtime session) handed
 * back with the verdict, or every later tool call in the Workspace waits
 * behind a dead holder (F9). The returned Broker releases after the
 * caller's terminal
 * record is durable, never before. Throws with nothing settled when the
 * stop cannot be proven, leaving the Turn to the recovery fleet; a
 * checkpoint the authorization could not verify (a faulting Store read
 * erases into `missing_state`) refuses the same way rather than being
 * mistaken for "no Runtime wait to settle" — and the settle's own
 * re-read after the stop refuses identically, having journaled nothing.
 *
 * 日本語
 * H5/F5 の続き: 中断されたターンの、終端レコードより前に行うランタイム側の決着。ツール呼び出しの最中に
 * 死んだターンはチェックポイントを `await_runtime` で駐車させており、終端レコードはモデル開始フェーズからしか
 * チェックポイントを進められない。レコードだけを決着させると、次の `requireModelStart` でセッションが
 * 動けなくなる。引き継ぎの取り消しを模倣する: 駐車中の実行が停止したことを証明し、cancelled として決着させ
 * （その functionCall は次のモデルラウンドの前に functionResponse と揃わねばならない）、到達可能なすべての
 * チェックポイント上で死んだターンの保留中ファイル履歴義務を取り下げる（最初の試行が既に待ちを抜けている
 * 再試行も含む）。さもないと終端レコードがマーカーを `before_model` に置き去りにし、どの読み込みもそれを
 * 消せなくなる。`await_action` で駐車したターンは、承認が `requested` のままで期限が生きている間は保留される。
 * 中断された所有者の期限タイマーはそれとともに死んだので、期限を過ぎた未回答の問いはここで expired にしてから
 * 同じ終わり方をする。エージェント待ち（#13708）で駐車したターンは引き継ぎの取り消しと同じように決着する:
 * 未完了の待ちはライブ側の放棄回答を畳み込み、resolve でチェックポイントを待ちの先へ進め、ラウンドの未到達
 * 呼び出しを対にする。永続的な Action が確定したら、待ちを進め、放棄された呼び出しに回答し、ターンの
 * ワークスペース取得（promptId を名前に持つランタイムセッション）を判定とともに返却する。そうしないと
 * ワークスペース内の以降のツール呼び出しがすべて死んだ保持者の後ろで待たされる（F9）。返す Broker は、呼び出し
 * 側の終端レコードが永続化された後に解放され、その前には解放されない。停止を証明できなければ何も決着させずに
 * throw し、ターンは回復フリートに任される。実行許可が検証できなかったチェックポイント（Store 読み込みの失敗が
 * `missing_state` に消えたもの）も同様に拒否し、「決着させるランタイム待ちが無い」と誤解しない。停止後の
 * 決着自身の読み直しも、何も記録せずに同様に拒否する。
 * 【補足】戻り値: { kind: 'ready', broker? }（呼び出し側が終端レコードを書いてよい。broker があれば
 * その後に解放する）または { kind: 'held' }（承認がまだ待ちを所有している）。
 * 呼び出し元: hosted-harness-session/wake-scheduler.ts / wake-recovery.ts など。
 */
export async function settleInterruptedTurnRuntime(input: {
  session: ManagedSession;
  sessionId: string;
  cwd: string;
  promptId: string;
  brokerOptions: HostedWorkspaceBrokerOptions | undefined;
  toolProfile: boolean;
  shell?: HostedShellTurnOptions;
  /** Caller-owned accumulator, exactly as in the takeover cancel drive: a
   * stop attempt that throws mid-poll must carry the ids it already
   * counted into the caller's retry — a reclaimed record then reads as
   * already-stopped, and without the carry the retry would certify the
   * stop nobody observed.
   *
   * 日本語
   * 呼び出し側が所有する蓄積先（引き継ぎの cancel 駆動とまったく同じ）: ポーリング途中で throw した停止試行は、
   * 既に数えた ID を呼び出し側の再試行へ持ち越さなければならない。回収済みレコードは「既に停止済み」と読める
   * ため、持ち越しが無いと再試行が誰も観測していない停止を認定してしまう。 */
  carryUnobservedInto?: Set<string>;
  /** The child ledger the agent-wait arm's gap fill polls — the same one
   * the live arm drives, so an admitted orphan never meets a fabricated
   * answer even here.
   *
   * 日本語
   * エージェント待ち分岐の隙間埋めがポーリングする子実行台帳。ライブ側が駆動するのと同じものなので、
   * ここでも受理済みの孤立呼び出しが捏造された回答を受けることはない。 */
  children?: HostedChildAgentSession;
  consume?: (childRunId: string) => void;
  /** H4e-b1: the team funnel that tells which team calls committed. （どのチーム呼び出しがコミットされたかを示すチームの合流処理） */
  teams?: HostedTeamSession;
  /** H4d-b: the message funnel that tells which send_message committed. （どの send_message がコミットされたかを示すメッセージの合流処理） */
  messages?: HostedSessionMessageSession;
  /** H4e-b3: the command funnel that tells a command's committed evidence. （コマンドのコミット済み証拠を示すコマンドの合流処理） */
  commands?: HostedSessionCommandSession;
}): Promise<HostedInterruptedTurnRuntime> {
  const authorization = await input.session.authority.harnessRunAuthorization();
  // Only a committed, readable checkpoint — or the durable absence of any
  // — can prove what the interrupted Turn left parked. A durably blocked
  // verdict names permanent damage and stays with the recovery fleet;
  // a transient one (a faulting Store read erased into missing_state)
  // refuses this attempt the same, but as an ordinary fault so the caller
  // can retry — it is never evidence of no wait either way (R4/R6 P1).
  // 中断ターンが何を駐車したままにしたかを証明できるのは、コミット済みで読めるチェックポイント（または
  // その永続的な不在）だけ。永続的な blocked 判定は恒久的な損傷を示すので回復フリートに任せる。一時的な
  // もの（Store 読み込みの失敗が missing_state に消えたもの）も今回の試行を同様に拒否するが、呼び出し側が
  // 再試行できるよう通常の障害として扱う。どちらの場合も「待ちが無い」証拠にはならない（R4/R6 P1）。
  if (authorization.status === 'blocked') {
    if (!isDurableBlockedVerdict(authorization))
      throw new Error(
        `interrupted turn checkpoint could not be verified (blocked/${authorization.reason})`,
      );
    throw new RecoveryDeclined();
  }
  let broker: HostedWorkspaceBroker | undefined;
  // The calls whose executions the stop counted on the Broker's terminal
  // fence alone, translated for the abandoned-call tail: their stop was
  // never observed, so the tail owes them the honest unobservable outcome
  // rather than a cancellation nobody witnessed.
  // 停止処理が Broker の終端フェンスだけを根拠に数えた実行を、放棄呼び出しの後処理向けに呼び出し ID へ
  // 変換したもの。停止は観測されていないので、後処理はそれらに誰も目撃していない取り消しではなく、
  // 正直な「観測不能」の結果を負う。
  let unobservedCalls: ReadonlySet<string> | undefined;
  if (
    authorization.status === 'runnable' &&
    authorization.checkpoint.identity.turnId === input.promptId
  ) {
    const phase = authorization.checkpoint.continuation.phase;
    if (phase === 'await_action') {
      const requestId = authorization.checkpoint.approval?.requestId;
      const action =
        requestId === undefined
          ? undefined
          : input.session.authority.action(requestId);
      if (action === undefined) return { kind: 'held' };
      let finalState = action.state;
      if (action.state === 'requested') {
        // The interrupted owner's expiry timer died with it, so an
        // unanswered ask must expire here — the pump's slow re-derive is
        // then the owner that observes it. A still-live deadline holds.
        // 中断された所有者の期限タイマーはそれとともに死んだので、未回答の問いはここで期限切れにしなければ
        // ならない（その後はポンプの遅い再導出がそれを観測する所有者になる）。期限がまだ生きていれば保留。
        const options = await readHostedActionOptions(input.session, action);
        if (Date.now() < options.expiresAt) return { kind: 'held' };
        await endHostedAction(
          input.session,
          action.requestId,
          'expired',
          () => !input.session.authority.writesStopped,
        );
        finalState =
          input.session.authority.action(action.requestId)?.state ?? 'expired';
      }
      if (finalState === 'requested') return { kind: 'held' };
      // The final Action outlives the owner that died asking: advance the
      // wait the way the close path does, and let the common tail answer
      // its abandoned calls — a dangling functionCall makes the resumed
      // thread a malformed request the provider rejects.
      // 確定した Action は、問いかけたまま死んだ所有者より長生きする。close 経路と同じように待ちを進め、
      // 共通の後処理に放棄された呼び出しへ回答させる（宙ぶらりんの functionCall は再開スレッドを
      // プロバイダーが拒否する不正なリクエストにするため）。
      await createManagedHarnessHandle(input.session).resolveDurableWait();
    }
    if (phase === 'await_runtime') {
      // Symmetric with the continue/cancel routes: without the tool
      // profile or the Broker there is no way to prove the parked
      // executions stopped.
      // continue/cancel ルートと対称: ツールプロファイルか Broker が無ければ、駐車中の実行が停止したことを
      // 証明する手段が無い。
      // 【補足】手順は (1) stopParkedRuntimeExecutions で停止を確認 → (2) settleParkedTurnCancelled で
      // cancelled/unknown の結果を記録 → (3) 観測できなかった実行の functionCallId を unobservedCalls に変換。
      if (!input.toolProfile || input.brokerOptions === undefined)
        throw new RecoveryDeclined();
      const stopped = await stopParkedRuntimeExecutions({
        session: input.session,
        promptId: input.promptId,
        brokerOptions: input.brokerOptions,
        carryUnobservedInto: input.carryUnobservedInto,
      });
      broker = stopped.broker;
      const settleOutcome = await settleParkedTurnCancelled({
        session: input.session,
        sessionId: input.sessionId,
        cwd: input.cwd,
        promptId: input.promptId,
        unobserved: stopped.unobserved,
        broker,
        shell: input.shell,
      });
      // A settle that could not verify the park journaled nothing: its
      // contract names that a retry-inviting failure, never a completed
      // settle the tail and the caller's terminal record may build on.
      // 駐車を確認できなかった決着は何も記録していない。その契約はこれを再試行を促す失敗と定めており、
      // 後処理や呼び出し側の終端レコードが前提にしてよい完了済みの決着ではない。
      if (settleOutcome === 'not-runnable')
        throw new Error(
          'Interrupted turn settle cannot verify the park (authorization not runnable).',
        );
      if (stopped.unobserved.size > 0)
        unobservedCalls = new Set(
          (authorization.checkpoint.tools?.items ?? [])
            .filter((item) => stopped.unobserved.has(item.executionCallId))
            .map((item) => item.functionCallId),
        );
    }
    if (harnessCheckpointIsAgentWait(authorization.checkpoint)) {
      // The agent wait's own mirror (R1-3): no Runtime executions exist to
      // stop — each outstanding run folds the live arm's abandoned answer,
      // the resolve moves the checkpoint past the wait, and the round's
      // never-reached calls pair off before the terminal record lands.
      // エージェント待ち自身の対応版（R1-3）: 止めるべきランタイム実行は存在しない。未完了の各実行はライブ側の
      // 放棄回答を畳み込み、resolve でチェックポイントを待ちの先へ進め、終端レコードが書かれる前にラウンドの
      // 未到達呼び出しを対にする。
      const outstanding = (
        authorization.checkpoint.agentWait?.runs ?? []
      ).filter((run) => !run.consumed);
      if (outstanding.length > 0) {
        await settleCancelledAgentWaitRuns({
          managed: input.session,
          sessionId: input.sessionId,
          promptId: input.promptId,
          cwd: input.cwd,
          runs: outstanding,
        });
      }
      // The funnel settles the way the takeover cancellation does — so it
      // must never outlive its own settlement: an admitted orphan folds
      // the abandoned answer at once, never a deadline-less poll that
      // would hang the attach/redrive path it runs on (R3-1).
      // この合流処理は引き継ぎの取り消しと同じように決着するので、自身の決着より長生きしてはならない:
      // 受理済みの孤立呼び出しは即座に放棄回答を畳み込み、期限の無いポーリングで、これが走る attach/再駆動の
      // 経路を止めてしまうことは決してない（R3-1）。
      // 【補足】そのため作成直後に abort() した AbortController を signal として渡している（事前中断）。
      const settleFillAbort = new AbortController();
      settleFillAbort.abort();
      await fillParkedRoundAgentGaps({
        managed: input.session,
        sessionId: input.sessionId,
        promptId: input.promptId,
        cwd: input.cwd,
        gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
        children: input.children,
        messages: input.messages,
        signal: settleFillAbort.signal,
        consume: input.consume,
      });
    }
    if (harnessCheckpointIsCommandWait(authorization.checkpoint)) {
      // H4e-b3 decision 14: no Runtime executions exist to stop either —
      // each outstanding command run answers by what its own journal
      // committed, the resolve moves the checkpoint past the wait, and
      // the round's never-reached calls pair off from the same journal.
      // H4e-b3 決定 14: こちらも止めるべきランタイム実行は無い。未完了の各コマンド実行は自身のジャーナルが
      // コミットした内容で回答し、resolve でチェックポイントを待ちの先へ進め、ラウンドの未到達呼び出しは同じ
      // ジャーナルから対にする。
      if (input.commands === undefined)
        throw new Error('Command wait checkpoint has no command funnel.');
      const outstanding = (
        authorization.checkpoint.commandWait?.runs ?? []
      ).filter((run) => !run.folded);
      if (outstanding.length > 0) {
        await settleCancelledCommandWaitRuns({
          managed: input.session,
          sessionId: input.sessionId,
          promptId: input.promptId,
          cwd: input.cwd,
          runs: outstanding,
          commands: input.commands,
        });
      }
      const settleCommandFillAbort = new AbortController();
      settleCommandFillAbort.abort();
      await fillParkedRoundCommandGaps({
        managed: input.session,
        sessionId: input.sessionId,
        promptId: input.promptId,
        cwd: input.cwd,
        gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
        commands: input.commands,
        children: input.children,
        messages: input.messages,
        signal: settleCommandFillAbort.signal,
      });
    }
  }
  // The dead Turn's pending file-history obligation dies with it: keep
  // the snapshots, drop the marker, or every later load stays refused.
  // 死んだターンの保留中ファイル履歴義務はターンとともに消える: スナップショットは保持し、マーカーを
  // 削除する。そうしないと以降の読み込みがすべて拒否され続ける。
  const savedHistory = await readHostedFileHistory(input.session);
  if (savedHistory?.pendingTurn === input.promptId) {
    await commitHostedFileHistory(input.session, {
      schemaVersion: 1,
      state: savedHistory.state,
      pendingTurn: null,
      pendingUndo: null,
    });
  }
  if (
    authorization.status === 'runnable' &&
    authorization.checkpoint.identity.turnId === input.promptId
  ) {
    // Every call the dead Turn still owes is answered on every pass,
    // identically idempotent: a settlement that split across attempts —
    // its wait advanced, its answer write faulted — leaves the retry at a
    // model-start phase with no wait left to detect, and a dangling
    // functionCall would make the resumed thread malformed (R8 P1).
    // 死んだターンがまだ負う呼び出しには、毎回のパスで同じように冪等に回答する。試行をまたいで分割された決着
    // （待ちは進んだが回答の書き込みが失敗した）は、検出すべき待ちが残っていないモデル開始フェーズに再試行を
    // 残し、宙ぶらりんの functionCall は再開スレッドを不正にしてしまうため（R8 P1）。
    const approval = authorization.checkpoint.approval;
    const action =
      approval?.requestId === undefined
        ? undefined
        : input.session.authority.action(approval.requestId);
    await answerAbandonedTurnCalls({
      session: input.session,
      sessionId: input.sessionId,
      cwd: input.cwd,
      promptId: input.promptId,
      message:
        action !== undefined && action.state !== 'requested'
          ? `the approval ended ${action.state} after the Harness that asked was interrupted`
          : 'the Harness that asked was interrupted',
      unobserved: unobservedCalls,
      children: input.children,
      teams: input.teams,
      messages: input.messages,
      commands: input.commands,
    });
  } else {
    // A Turn whose checkpoint never bound it — a batch of team calls and
    // background launches parks nothing — still owes its committed calls
    // their answers; core's orphan repair keeps answering the rest.
    // チェックポイントに一度も束縛されなかったターン（チーム呼び出しとバックグラウンド起動のバッチは何も
    // 駐車しない）も、コミット済みの呼び出しには回答を負う。残りは core の孤立呼び出し修復が回答し続ける。
    await answerCommittedTurnCalls({
      session: input.session,
      sessionId: input.sessionId,
      cwd: input.cwd,
      promptId: input.promptId,
      children: input.children,
      teams: input.teams,
      messages: input.messages,
      commands: input.commands,
    });
  }
  // The handback owed for a taken Workspace survives a settlement split
  // across attempts: a first attempt that advanced the checkpoint and
  // died before answering, or a settle failure afterwards, leaves the
  // retry at a model-start phase with no wait left to detect — yet the
  // dead Turn's runtime session still holds the lease until something
  // releases it. It also survives a Turn that acquired its Workspace
  // before any checkpoint bound its identity — a release against a
  // runtime session that never existed answers 404, which the caller's
  // release already tolerates. Every ready verdict whose trace still
  // names the interrupted Turn therefore hands that session back with
  // it, not only the wait arm's first pass (F13's acquire-first window).
  //
  // 日本語
  // 取得したワークスペースに対して負う返却は、試行をまたいで分割された決着でも生き残る: チェックポイントを
  // 進めてから回答前に死んだ最初の試行や、その後の決着失敗は、検出すべき待ちが残っていないモデル開始
  // フェーズに再試行を残すが、死んだターンのランタイムセッションは何かが解放するまでリースを保持し続ける。
  // また、どのチェックポイントもその識別を束縛する前にワークスペースを取得したターンでも生き残る（存在しない
  // ランタイムセッションへの解放は 404 を返し、呼び出し側の解放は既にそれを許容している）。したがって、
  // 痕跡がまだ中断ターンを指している ready 判定はすべて、待ち分岐の最初のパスだけでなく、そのセッションを
  // 一緒に返却する（F13 の「先に取得する」隙間）。
  // 【補足】Broker の runtimeSessionId として promptId を使う（ターン単位でランタイムセッションを取得する
  // 方式のため）。
  if (
    broker === undefined &&
    input.brokerOptions !== undefined &&
    (authorization.status === 'initial' ||
      (authorization.status === 'runnable' &&
        (authorization.checkpoint.identity.turnId === null ||
          authorization.checkpoint.identity.turnId === input.promptId)))
  ) {
    broker = new HostedWorkspaceBroker(
      input.brokerOptions,
      input.session.authority.sessionHeader.sessionKey,
      input.promptId,
    );
  }
  return broker === undefined ? { kind: 'ready' } : { kind: 'ready', broker };
}

/**
 * Reconciles a parked Runtime turn on a replacement Harness. A continuation
 * load (`passive: false`) re-dispatches every in-progress execution under its
 * original `executionCallId` — the Broker's durable record keeps that
 * exactly-once — commits the tool results and lets the checkpoint reach
 * `results_ready` before the caller answers. A passive load adopts the
 * original Runtime Session and reads execution states for the cancellation
 * path; it never dispatches. It reports that adoption before fallible reads,
 * so the caller retains the lease even when no recovery report returns.
 *
 * A parked state that can be taken over answers `recovered`; one that is
 * deterministically unrecoverable answers `declined` with a typed reason.
 * `inapplicable` is narrowed to the two states a plain attach pays: a
 * requested approval (either shape), resolvable durably by the user; and
 * `turn_settled`, which the load route settles by writing the missing
 * terminal record itself (R11-2) — or refuses retriably when the
 * projection cannot pay. Any other parked state (`initial`, a durably
 * blocked checkpoint, a model-start or unknown phase, a checkpoint naming
 * another Turn) throws on the cancellation side into the caller's
 * retriable refusal, because a plain attach there stands a Session no
 * settlement route can pay (R10-2/R10-1 re-checks). Thrown errors are
 * transient: the caller keeps its plain retriable refusal for them.
 *
 * 日本語
 * 代替ハーネス上で、駐車中のランタイムターンを照合（reconcile）する。継続用の読み込み（`passive: false`）は、
 * 進行中の各実行を元の `executionCallId` で再ディスパッチし（Broker の永続レコードがそれを exactly-once に
 * 保つ）、ツール結果をコミットし、呼び出し側が応答する前にチェックポイントを `results_ready` に到達させる。
 * 受動的な読み込みは元のランタイムセッションを引き取り、取り消し経路のために実行状態を読む。ディスパッチは
 * しない。失敗しうる読み取りより前にその引き取りを報告するので、回復レポートが返らなくても呼び出し側は
 * リースを保持し続ける。
 *
 * 引き継ぎ可能な駐車状態は `recovered` を返し、決定的に回復不能なものは型付きの理由とともに `declined` を
 * 返す。`inapplicable` は、通常の attach で済む 2 つの状態に絞られる: 要求中の承認（どちらの形でも。ユーザーが
 * 永続的に解決できる）と、`turn_settled`（読み込みルートが欠けている終端レコードを自分で書いて決着させる
 * （R11-2）か、投影が対応できなければ再試行可能に拒否する）。それ以外の駐車状態（`initial`、永続的に blocked
 * なチェックポイント、モデル開始フェーズや未知のフェーズ、別のターンを指すチェックポイント）は、取り消し側で
 * throw して呼び出し側の再試行可能な拒否になる。そこで通常の attach をすると、どの決着ルートも対応できない
 * セッションが残ってしまうため（R10-2/R10-1 の再確認）。throw されたエラーは一時的なもので、呼び出し側はそれに
 * 対して通常の再試行可能な拒否を返す。
 * 【補足】呼び出し元: hosted-harness-session/takeover-routes.ts、session-open.ts（引き継ぎ時の読み込み）。
 */
export async function recoverHostedRuntimeTurn(input: {
  session: ManagedSession;
  sessionId: string;
  cwd: string;
  promptId: string;
  brokerOptions: HostedWorkspaceBrokerOptions;
  passive: boolean;
  canStart?: () => boolean;
  /** The evidence funnels of the interrupted-Turn settlement (#13847): a
   * model-start park whose open round holds only journal-only calls
   * answers them by what committed through these — the same shapes the
   * interrupted-Turn funnel settles. A call whose funnel this load does
   * not hold keeps its typed decline instead of minting a false answer.
   *
   * 日本語
   * 中断ターン決着の証拠合流処理（#13847）: 開いているラウンドがジャーナルのみの呼び出しだけを持つモデル開始
   * フェーズの駐車は、これらを通じてコミット済みの内容で回答する（中断ターンの合流処理が決着させるのと同じ形）。
   * この読み込みが合流処理を持っていない呼び出しは、偽の回答を捏造せず型付き拒否のままにする。 */
  children?: HostedChildAgentSession;
  teams?: HostedTeamSession;
  messages?: HostedSessionMessageSession;
  commands?: HostedSessionCommandSession;
  onPassiveRuntimeAcquired?: (runtimeSessionId: string) => void;
  /** Set when the calling Session already holds the Runtime lease from an
   * earlier recovery of the same parked Turn (a re-answered load whose
   * first reply was lost): a failed re-acquire then says nothing about
   * the held lease, so the failure exits below must not release it — a
   * release persists RELEASED and wedges every later redrive on
   * runtime_session_not_acquirable.
   *
   * 日本語
   * 呼び出し元のセッションが、同じ駐車ターンの以前の回復で既にランタイムのリースを保持している場合に
   * 設定する（最初の応答が失われて再応答された読み込み）。このとき再取得の失敗は保持中のリースについて
   * 何も示さないので、以下の失敗時の出口はそれを解放してはならない。解放は RELEASED を永続化し、以降の
   * 再駆動をすべて runtime_session_not_acquirable で行き詰まらせてしまう。 */
  leaseAlreadyHeld?: boolean;
}): Promise<HostedRuntimeRecoveryOutcome> {
  const { session, promptId, passive } = input;
  // One entry to the journal-only settle (#13847): every decline arm
  // below whose park the durable journal can disprove hands the same
  // funnel-honest call — named once so a later argument or precondition
  // can never drift the arms apart.
  // ジャーナルのみの決着（#13847）への唯一の入口: 永続ジャーナルが駐車を反証できる以下の拒否分岐はすべて、
  // 同じ合流処理に忠実な呼び出しを渡す。一度だけ名前を付けておくことで、後から引数や前提条件が変わっても
  // 分岐間で食い違わないようにしている。
  const tryJournalOnlySettle = () =>
    settleJournalOnlyInterruptedTurn({
      session,
      sessionId: input.sessionId,
      cwd: input.cwd,
      promptId,
      children: input.children,
      teams: input.teams,
      messages: input.messages,
      commands: input.commands,
    });
  const authorization = await session.authority.harnessRunAuthorization();
  // A submitted prompt with no checkpoint yet is parked in its first model
  // round; one whose checkpoint no longer parses cannot be driven either.
  // The cancellation-side answers below deliberately throw into the
  // caller's retriable refusal instead of answering inapplicable (R11):
  // a plain attach on these shapes stands a Session no settlement route
  // can pay — no live waiter, no projection, only a durable-looking 200.
  // チェックポイントがまだ無い送信済みプロンプトは最初のモデルラウンドで駐車しており、チェックポイントが
  // もう解析できないものも駆動できない。以下の取り消し側の応答は、inapplicable を返す代わりに意図的に
  // throw して呼び出し側の再試行可能な拒否にする（R11）: これらの形で通常の attach をすると、どの決着ルートも
  // 対応できないセッションが残る（生きた待機者も投影も無く、永続的に見える 200 だけがある）。
  // 【補足】ここから先は「実行許可の状態 → チェックポイントの対象ターン → フェーズ」の順に分類していく。
  if (authorization.status === 'initial') {
    if (passive) throw new Error('Parked in the first model round');
    const journalSettled = await tryJournalOnlySettle();
    if (journalSettled !== undefined) return journalSettled;
    return declined('model_start');
  }
  if (authorization.status === 'blocked') {
    if (isDurableBlockedVerdict(authorization)) {
      if (passive)
        throw new Error(
          authorization.message ??
            `Checkpoint read is durably blocked (${authorization.reason})`,
        );
      return declined('checkpoint_blocked');
    }
    // A store glitch while reading the staged state erased into the same
    // status as a durable verdict: transient, so the caller retries.
    // ステージ済み状態の読み込み中のストアの不調が、永続判定と同じ状態に消えたもの。一時的なので呼び出し側が
    // 再試行する。
    if (isTransientStoreBlock(authorization))
      throw new Error(
        authorization.message ??
          `Checkpoint read was transiently blocked (${authorization.reason})`,
      );
    // A reason this file does not know is not proven durable, and only a
    // durable verdict may end a Turn: stay retriable so a reason core adds
    // later cannot silently become a terminal failure.
    // このファイルが知らない理由は永続的と証明されておらず、ターンを終わらせてよいのは永続判定だけ。
    // 再試行可能なままにして、core が後で追加する理由が黙って終端失敗にならないようにする。
    throw new Error(
      authorization.message ??
        `Checkpoint read was blocked (${authorization.reason})`,
    );
  }
  let checkpoint = authorization.checkpoint;
  if (checkpoint.identity.turnId !== promptId) {
    if (passive)
      throw new Error(
        `Checkpoint names a different Turn (${checkpoint.identity.turnId})`,
      );
    // A checkpoint that never bound the Turn is the yolo journal-only
    // shape (#13847): no wait checkpointed the interrupted Turn, so its
    // crash left a runnable checkpoint that names nothing.
    // ターンを一度も束縛しなかったチェックポイントは、yolo のジャーナルのみの形（#13847）: どの待ちも中断ターンを
    // チェックポイントに記録していないので、そのクラッシュは何も指さない実行可能なチェックポイントを残した。
    if (checkpoint.identity.turnId === null) {
      const journalSettled = await tryJournalOnlySettle();
      if (journalSettled !== undefined) return journalSettled;
    }
    return declined('unresolved_after_settle');
  }
  if (
    checkpoint.continuation.phase !== 'await_runtime' &&
    checkpoint.continuation.phase !== 'results_ready'
  ) {
    // The stale checkpoint copy is not the authority on an approval
    // wait: when the owner died, the durable action record is. A still
    // requested record is a wait the USER owns — never a verdict — so
    // answer inapplicable and let the resolution write durably (D3).
    // Anything else means the wait ended already: with no takeover
    // signal the dead wait may only converge transiently (the route's
    // refusal), for CANCELLING its settle was written before this call —
    // and a drive takeover for a DECIDED wait resolves it through the
    // wait's own gate so the continuation below runs on facts, not on
    // the copy the dead owner left behind (P1-2).
    //
    // 日本語
    // 古いチェックポイントのコピーは承認待ちについての権威ではない。所有者が死んだときは永続的な Action
    // レコードが権威である。まだ requested のレコードはユーザーが所有する待ちであり判定ではないので、
    // inapplicable を返して解決が永続的に書き込まれるのに任せる（D3）。それ以外は待ちが既に終わったことを意味する:
    // 引き継ぎのシグナルが無ければ死んだ待ちは一時的にしか収束できず（ルートの拒否）、CANCELLING ではその決着は
    // この呼び出しより前に書かれている。そして決定済み（DECIDED）の待ちに対する駆動引き継ぎは、待ち自身の
    // ゲートを通してそれを解決するので、以下の継続は死んだ所有者が残したコピーではなく事実に基づいて動く（P1-2）。
    if (
      checkpoint.approval !== null &&
      checkpoint.approval.state === 'requested'
    ) {
      const actionState = session.authority.action(
        checkpoint.approval.requestId,
      )?.state;
      if (actionState === undefined || actionState === 'requested')
        return inapplicable();
      // The wait the USER owns ended: a decided wait advances through
      // its own gate when the boundary exists (the continuation below
      // runs on the fresh check); an undecided one is transient (its
      // terminal honest answer is the route's refusal, not my mint).
      // ユーザーが所有する待ちは終わった: 決定済みの待ちは、境界が存在すれば自身のゲートを通して進む（以下の
      // 継続は新しい確認に基づいて動く）。未決定のものは一時的（その正直な終端回答はルートの拒否であり、
      // ここで捏造するものではない）。
      if (actionState === 'decided') {
        // A drive takeover advances the wait through its own gate (it's
        // the only rider who may add a checkpoint here: a cancellation
        // never crosses it — an earlier version leaked one passively and
        // the journal's verify path had to eat a foreign wait).
        // 駆動引き継ぎは自身のゲートを通して待ちを進める（ここでチェックポイントを追加してよい唯一の主体。
        // 取り消しは決してそれを越えない。以前の版は受動的に 1 つ漏らしてしまい、ジャーナルの検証経路が
        // 他者の待ちを飲み込まねばならなかった）。
        if (!passive) {
          const resolved = await createManagedHarnessHandle(session)
            .resolveDurableWait()
            .catch(() => null);
          if (resolved === null)
            throw new Error(
              'Parked approval decided but its durable wait could not be advanced',
            );
          const after = await session.authority.harnessRunAuthorization();
          if (after.status !== 'runnable')
            throw new Error(
              'Parked approval resolved to an unrunnable continuation',
            );
          checkpoint = after.checkpoint;
        }
      } else {
        throw new Error(
          `Parked approval ended without a decision (${actionState})`,
        );
      }
    }
    // The agent wait (#13708): the fold belongs to the continue/cancel
    // route's resume arm — it owns the Turn's commit channel, the inline
    // fit predicate and the consumption set — so recovery only classifies.
    // The report mirrors the wait runs exactly: a consumed run reads as
    // settled, an outstanding one as still executing. Their outcomes are
    // always known: the relay ledger keeps a waiting child observable, and
    // the coordinator's unknown-outcome gate must never fire on this phase.
    // No Runtime lease is owed: the wait holds no Broker binding. The
    // carried group on model_output_committed is the same wait a breath
    // past its last fold (every run consumed, a model round owed) — a
    // crash there must never fall back to model_start, or the settled
    // work would be read as a false terminal.
    //
    // 日本語
    // エージェント待ち（#13708）: 畳み込みは continue/cancel ルートの再開分岐に属する（そちらがターンのコミット
    // チャネル、インラインの収まり判定、消費集合を所有する）ので、回復処理は分類するだけ。レポートは待ち実行を
    // そのまま映す: 消費済みの実行は settled、未完了の実行は executing として読む。それらの結果は常に known:
    // リレー台帳が待機中の子を観測可能に保ち、コーディネーターの unknown 結果ゲートはこのフェーズで決して
    // 発火してはならない。ランタイムのリースは負わない（待ちは Broker のバインディングを持たない）。
    // model_output_committed で持ち越されたグループは、最後の畳み込みのわずか後の同じ待ち（全実行消費済み、
    // モデルラウンドが未実施）であり、そこでのクラッシュが model_start に戻ってはならない。さもないと決着済みの
    // 作業が偽の終端として読まれてしまう。
    if (harnessCheckpointIsAgentWait(checkpoint)) {
      return recovered({
        promptId,
        acquiredRuntime: false,
        report: {
          phase: 'await_agent',
          checkpointId: checkpoint.identity.checkpointId,
          activationId: session.activation.activationId,
          executions: (checkpoint.agentWait?.runs ?? []).map((run) => ({
            functionCallId: run.functionCallId,
            toolName: run.toolName,
            executionCallId: run.childRunId,
            runtimeSessionId: hostedRuntimeSessionId(promptId),
            outcome: 'known',
            status: { state: run.consumed ? 'settled' : 'executing' },
          })),
        },
        // Always drivable: every run reads known by construction, and the
        // fold belongs to the continue/cancel route's resume arm in every
        // case — unlike a driven await_runtime report still in flight.
        // 常に駆動可能: 構造上すべての実行が known と読め、畳み込みはどの場合も continue/cancel ルートの
        // 再開分岐に属する（まだ実行中の駆動 await_runtime レポートとは異なる）。
        drivable: true,
      });
    }
    // H4e-b3: the command wait classifies exactly like the agent wait —
    // a folded run reads as settled, an outstanding one as executing, and
    // its reply is the relay's durable evidence, so every outcome is
    // known. No Runtime lease is owed on this load either: the wait owns
    // no Broker binding; the mount the checkpoint names a Turn took in an
    // earlier batch returns with its resume, not with the report.
    // H4e-b3: コマンド待ちはエージェント待ちとまったく同じように分類する。畳み込み済みの実行は settled、
    // 未完了の実行は executing として読み、その返信はリレーの永続的な証拠なので、すべての結果が known。
    // この読み込みでもランタイムのリースは負わない（待ちは Broker のバインディングを持たない）。チェック
    // ポイントが示す、以前のバッチでターンが取得したマウントは、レポートではなく再開とともに返却される。
    if (harnessCheckpointIsCommandWait(checkpoint)) {
      return recovered({
        promptId,
        acquiredRuntime: false,
        report: {
          phase: 'await_command',
          checkpointId: checkpoint.identity.checkpointId,
          activationId: session.activation.activationId,
          executions: (checkpoint.commandWait?.runs ?? []).map((run) => ({
            functionCallId: run.functionCallId,
            toolName: run.toolName,
            executionCallId: run.commandId,
            runtimeSessionId: hostedRuntimeSessionId(promptId),
            outcome: 'known',
            status: { state: run.folded ? 'settled' : 'executing' },
          })),
        },
        // Always drivable, exactly like the agent wait above: every run
        // reads known by construction and the fold belongs to the
        // continue/cancel route's resume arm.
        // 上のエージェント待ちとまったく同じく常に駆動可能: 構造上すべての実行が known と読め、畳み込みは
        // continue/cancel ルートの再開分岐に属する。
        drivable: true,
      });
    }
    // Settled in the checkpoint while the journal never landed the settle:
    // it completed and must never be recorded as a failure — answering
    // inapplicable hands the load route the one case it DOES project
    // directly (it writes the missing terminal record itself now, or
    // refuses retriably when the projection cannot pay — R11-2). Never a
    // decline the coordinator would stamp as a false terminal (R8-2).
    // チェックポイント上は決着済みだが、ジャーナルには決着が書かれなかった: 完了しているので失敗として記録しては
    // ならない。inapplicable を返すことで、読み込みルートが直接投影する唯一のケースを渡す（ルートは欠けている
    // 終端レコードを自分で書くか、投影が対応できなければ再試行可能に拒否する。R11-2）。コーディネーターが偽の
    // 終端として刻むような拒否には決してしない（R8-2）。
    if (checkpoint.continuation.phase === 'turn_settled') return inapplicable();
    if (HARNESS_MODEL_START_PHASES.has(checkpoint.continuation.phase)) {
      if (passive)
        throw new Error(
          `Parked at model start (${checkpoint.continuation.phase})`,
        );
      // The bound Turn's own journal-only park (#13847): a batch of
      // background launches or team calls committed no wait a takeover
      // can drive, so the crash left the Turn here — answerable from
      // the journal, never a terminal decline.
      // 束縛されたターン自身のジャーナルのみの駐車（#13847）: バックグラウンド起動やチーム呼び出しのバッチは
      // 引き継ぎが駆動できる待ちを何もコミットしなかったので、クラッシュがターンをここに残した。ジャーナル
      // から回答可能であり、終端の拒否にはしない。
      const journalSettled = await tryJournalOnlySettle();
      if (journalSettled !== undefined) return journalSettled;
      return declined('model_start');
    }
    // A phase outside the model-start vocabulary is not one a takeover
    // may drive: classify by the durable verdict rather than by name.
    // モデル開始の語彙に含まれないフェーズは引き継ぎが駆動してよいものではない: 名前ではなく永続判定で分類する。
    if (passive)
      throw new Error(
        `Parked at an unknown phase (${checkpoint.continuation.phase})`,
      );
    return declined('checkpoint_blocked');
  }
  // 【補足】ここに来るのは await_runtime / results_ready フェーズ。チェックポイントのランタイム実行項目を
  // 対象に、元のランタイムの Broker を組み立てて照合する。
  const items = (checkpoint.tools?.items ?? []).filter(
    (item) => item.outcomeSource === 'runtime',
  );
  let broker: HostedWorkspaceBroker;
  try {
    broker = await originalRuntimeBroker(
      session,
      promptId,
      items,
      input.brokerOptions,
    );
  } catch (cause) {
    // The checkpoint's executions cannot be rebuilt durably (missing args,
    // an args kind mismatch across owners, or a split ownership) — that is
    // a deterministic function of the journal, never a retry-later. A
    // cancellation-only load needs no rebuild at all: it settles the Turn
    // through the cancel route's own fences.
    // チェックポイントの実行を永続的に再構築できない（引数が無い、所有者間で引数の種類が食い違う、所有権が
    // 分かれている）。これはジャーナルから決定的に導かれ、後で再試行すれば済むものではない。取り消し専用の
    // 読み込みは再構築をまったく必要としない: cancel ルート自身のフェンスを通してターンを決着させる。
    if (cause instanceof RecoveryDeclined)
      return passive ? inapplicable() : declined('batch_not_durable');
    throw cause;
  }
  // 【補足】states: executionCallId → 判明した実行状態（undefined は unknown）。最後にレポートへ変換する。
  const pending = items.filter((item) => item.state === 'in_progress');
  const states = new Map<
    string,
    { state: HostedRuntimeRecoveryExecutionState } | undefined
  >();
  let acquiredRuntime = false;
  let runtimeLostRefusal: unknown;
  if (passive && items.length > 0) {
    // A replacement Broker answers status, cancel and release only for a
    // Runtime Session it has adopted, so the cancellation path re-attaches
    // to the dead owner's one first. Acquiring dispatches nothing.
    //
    // The passive path never compensation-releases: a release persists the
    // record as RELEASED, every retried acquire of the same identity then
    // conflicts with 409 runtime_session_not_acquirable, and a load that
    // throws before registration leaves no owner a route could hand back. The
    // adoption instead stays owed to the retried takeover, which re-acquires
    // a READY session under the same identity idempotently server-side; a
    // load that reports successfully hands the lease to the cancel route.
    // The continuation takeover keeps its #13083 handback discipline for
    // now — whether the same wedge reasoning applies there is a recorded
    // follow-up, not settled by this change.
    //
    // 日本語
    // 代替の Broker は、自分が引き取ったランタイムセッションについてしか status・cancel・release に応答しない
    // ので、取り消し経路はまず死んだ所有者のセッションに再接続する。取得（acquire）は何もディスパッチしない。
    //
    // 受動的な経路は補償的な解放を決して行わない: 解放はレコードを RELEASED として永続化し、同じ識別での
    // 再試行された acquire はすべて 409 runtime_session_not_acquirable で競合し、登録前に throw した読み込みは
    // ルートが返却できる所有者を残さない。代わりに引き取りは再試行される引き継ぎに対する義務として残り、
    // 引き継ぎはサーバー側で冪等に同じ識別の READY セッションを再取得する。正常にレポートした読み込みは、
    // リースを cancel ルートへ引き渡す。継続用の引き継ぎは当面 #13083 の返却規律を保つ。同じ行き詰まりの
    // 理屈がそちらにも当てはまるかは記録済みの追跡課題であり、この変更では決着していない。
    try {
      await broker.acquire();
      acquiredRuntime = true;
      input.onPassiveRuntimeAcquired?.(broker.runtimeSessionId);
    } catch (cause) {
      if (!isRuntimeLostRefusal(cause)) throw cause;
      // #17542: an out-of-band termination left the generation LOST with loss
      // evidence but no writer-stop proof, so the Broker provisions no
      // replacement and refuses the adopt. Its executions may still be
      // terminally abandoned, and the status route answers those from the
      // durable ledger without a live Session. Defer to the per-execution read
      // below: only an all-abandoned park may settle over this refusal.
      // #17542: 帯域外の終了により、世代は喪失の証拠付きで LOST になったが書き込み側の停止証明が無いので、
      // Broker は代替を用意せず引き取りを拒否する。その実行は終端的に abandoned かもしれず、status ルートは
      // 生きたセッション無しに永続台帳からそれらに応答する。以下の実行単位の読み取りに委ねる: この拒否を
      // 越えて決着してよいのは、全実行が abandoned の駐車だけ。
      runtimeLostRefusal = cause;
    }
  }
  // The lost tolerance exists only to read an all-abandoned pending park. With
  // no in-progress execution there is no abandoned fence to prove, so the
  // refusal stands and the load parks exactly as it did before the tolerance.
  // 喪失の許容は、全実行 abandoned の保留中駐車を読むためだけに存在する。進行中の実行が無ければ証明すべき
  // abandoned フェンスも無いので、拒否はそのまま残り、読み込みは許容導入前とまったく同じく駐車する。
  if (runtimeLostRefusal !== undefined && pending.length === 0) {
    throw runtimeLostRefusal;
  }
  if (pending.length > 0) {
    if (passive) {
      for (const item of pending) {
        if (runtimeLostRefusal !== undefined) {
          // No live Session may be adopted: read the durable record alone,
          // without asking the dead Runtime. Only a terminal abandoned fence
          // proves the execution stopped without a witness; any other state
          // (or a read that cannot answer) keeps the lost refusal so the load
          // parks rather than settling over a writer that may still be live.
          // 生きたセッションを引き取れない: 死んだランタイムに問い合わせず、永続レコードだけを読む。実行が
          // 目撃者無しに停止したことを証明するのは終端の abandoned フェンスだけ。それ以外の状態（または応答
          // できない読み取り）は喪失拒否を保ち、まだ生きているかもしれない書き込み側の上で決着せずに駐車する。
          const status = await broker
            .status(item.executionCallId)
            .catch(() => undefined);
          if (status?.state !== 'abandoned') throw runtimeLostRefusal;
          states.set(item.executionCallId, { state: 'abandoned' });
          continue;
        }
        // The record may be UNKNOWN only because the dead owner never
        // reported: ask the original Runtime once instead of reading a state
        // nobody refreshes. A settled answer becomes observable, a terminal
        // fence keeps its abandoned distinction, and an answer the Runtime
        // still cannot prove stays unknown.
        // レコードが UNKNOWN なのは、死んだ所有者が報告しなかっただけかもしれない: 誰も更新しない状態を
        // 読む代わりに、元のランタイムに一度問い合わせる（reconcile: true）。settled の応答は観測可能になり、
        // 終端フェンスは abandoned の区別を保ち、ランタイムがまだ証明できない応答は unknown のまま。
        const status = await broker
          .status(item.executionCallId, { reconcile: true })
          .catch((cause) => {
            if (isUnprovableExecutionAnswer(cause)) return undefined;
            throw cause;
          });
        // Only a still-reconcilable unknown reports as failing to account
        // for the execution; a terminally fenced abandoned record keeps its
        // distinction so the coordinator can cancel over it.
        // 実行を説明できないと報告するのは、まだ照合可能な unknown だけ。終端的にフェンスされた abandoned
        // レコードは区別を保ち、コーディネーターがその上で取り消せるようにする。
        states.set(
          item.executionCallId,
          status === undefined || status.state === 'unknown'
            ? undefined
            : { state: status.state },
        );
      }
    } else {
      // The Shell profile's drives need the original publisher, which a
      // replacement cannot rebuild; refuse rather than risk a replay.
      // Shell プロファイルの駆動には元の発行者（publisher）が必要で、代替はそれを再構築できない。
      // 再実行の危険を冒すより拒否する。
      // 【補足】以下は継続用（passive: false）の経路: ランタイムを取得し、保存済み引数で各実行を元の
      // executionCallId のまま再ディスパッチし（Broker 側で exactly-once）、結果を記録して解決する。
      if (pending.some((item) => item.toolName === 'run_shell_command')) {
        return declined('shell_in_flight');
      }
      try {
        await broker.acquire();
        acquiredRuntime = true;
        const harness = createManagedHarnessHandle(session);
        // A write-then-resolve crash window must not journal a tool_result
        // twice when the recovery retries: collect what is already durable.
        // 書き込み後・解決前にクラッシュする隙間があっても、回復の再試行で tool_result を二重に記録しては
        // ならない: 既に永続化されたものを集める。
        const journaled = await journaledToolResultIds(session, promptId);
        const intents = new Map(
          session.authority
            .eventsInSequenceRange(1, session.authority.committedSequence)
            .filter((event) => event.kind === 'tool.intent')
            .map((event) => [
              event.payload['executionCallId'] as string,
              event,
            ]),
        );
        for (const item of pending) {
          const argsRef = intents.get(item.executionCallId)?.payload[
            'argsRef'
          ] as ManagedSessionDurableRef | undefined;
          if (argsRef === undefined) throw new RecoveryDeclined();
          const stored = JSON.parse(
            (await session.resources.read(argsRef)).toString('utf8'),
          ) as { payloadJson?: unknown };
          if (typeof stored.payloadJson !== 'string')
            throw new RecoveryDeclined();
          if (input.canStart?.() === false)
            throw new HostedRecoveryQuiescingError('The Harness is quiescing.');
          const result = await broker
            .execute(
              item.executionCallId,
              stored.payloadJson,
              new AbortController().signal,
              undefined,
              false,
              // A record the dead owner left UNKNOWN is reconciled once:
              // its settled answer is journaled below, and anything still
              // unproved is reported unknown instead of re-dispatched.
              // 死んだ所有者が UNKNOWN のまま残したレコードは一度だけ照合する: settled の応答は下で
              // ジャーナルに記録し、まだ証明されないものは再ディスパッチせず unknown と報告する。
              true,
            )
            .catch((cause) => {
              if (isTerminalUnknownRejection(cause)) {
                // Fenced permanently: the outcome can never be observed, so
                // the report keeps it for the cancel route to settle.
                // 恒久的にフェンスされた: 結果は決して観測できないので、レポートに残して cancel ルートに
                // 決着させる。
                states.set(item.executionCallId, { state: 'abandoned' });
                return undefined;
              }
              if (
                cause instanceof HostedWorkspaceBrokerExecutionUnresolved ||
                isUnprovableExecutionAnswer(cause)
              )
                return undefined;
              throw cause;
            });
          if (result === undefined) continue;
          let parts = toolResultParts(item, result);
          let outcome = outcomeBytes(item, parts);
          let record: ChatRecord = {
            uuid: randomUUID(),
            parentUuid: item.modelMessageId,
            sessionId: input.sessionId,
            timestamp: new Date().toISOString(),
            type: 'tool_result',
            cwd: input.cwd,
            version: 'hosted-harness/1',
            daemonPromptId: promptId,
            message: { role: 'user', parts },
          };
          const fits = (candidate: Part[]) =>
            outcomeBytes(item, candidate).byteLength <=
              HTTP_MANAGED_SESSION_STORE_CONTRACT.maxInlineResourceBytes &&
            Buffer.byteLength(
              JSON.stringify({
                ...record,
                message: { role: 'user', parts: candidate },
              }),
            ) <= HTTP_MANAGED_SESSION_STORE_CONTRACT.maxInlineResourceBytes;
          // 【補足】fits: 結果がセッションストアのインライン上限に収まるか。glob は切り詰めを試み、
          // それでも収まらなければ本文を省略したエラー応答（outputOmitted: true）に差し替える。
          if (item.toolName === 'glob' && !fits(parts)) {
            const truncated = truncateHostedGlobResponse(parts, fits);
            if (truncated) {
              parts = truncated;
              outcome = outcomeBytes(item, parts);
              record = { ...record, message: { role: 'user', parts } };
            }
          }
          if (!fits(parts)) {
            // Mirror the live turn's durable ceiling: keep the settled outcome
            // but omit an oversized body rather than replaying the execution.
            // ライブのターンの永続上限を模倣する: 決着した結果は保ちつつ、実行を再実行するのではなく大きすぎる
            // 本文を省略する。
            const omitted = convertToFunctionErrorResponse(
              item.toolName,
              item.functionCallId,
              [],
              `Tool execution settled as ${result.executionStatus}, but its output exceeds the ${HTTP_MANAGED_SESSION_STORE_CONTRACT.maxInlineResourceBytes}-byte durable Session limit and was omitted.` +
                (item.toolName === 'read_file'
                  ? hostedReadRangeGuidance(
                      broker.capabilityDigest ===
                        RESIDENT_WORKSPACE_CAPABILITY_DIGEST,
                    )
                  : ''),
            );
            const omittedResponse = omitted[0]?.functionResponse;
            if (!omittedResponse || omitted.length !== 1)
              throw new Error('Runtime result cannot be represented durably.');
            omittedResponse.response = {
              ...omittedResponse.response,
              executionStatus: result.executionStatus,
              outputOmitted: true,
            };
            parts.length = 0;
            parts.push(...omitted);
            outcome = outcomeBytes(item, parts);
            record = {
              ...record,
              message: { role: 'user', parts },
            };
          }
          const outcomeRef = await session.resources.publish(
            'managed-tool-outcome',
            outcome,
          );
          await recordManagedToolMeasurements(
            session,
            item.executionCallId,
            outcomeRef,
            broker.toolMeasurements(item.executionCallId),
          );
          broker.releaseToolMeasurements(item.executionCallId);
          if (!journaled.has(item.functionCallId)) {
            await writeRecoveryRecord(session, record);
          }
          await harness.resolveAwaitRuntime(item.executionCallId, outcomeRef);
          states.set(item.executionCallId, { state: 'settled' });
        }
      } catch (cause) {
        // The caller only learns about the lease from a returned report, so
        // every failure exit here must give it back first — unless the
        // Session already held it before this call (see leaseAlreadyHeld).
        // 呼び出し側は返されたレポートからしかリースを知らないので、ここでのすべての失敗出口は先にリースを
        // 返却しなければならない。ただしこの呼び出し以前からセッションがリースを保持していた場合は除く
        // （leaseAlreadyHeld 参照）。
        if (!input.leaseAlreadyHeld) {
          await broker.release().catch((releaseCause) => {
            writeStderrLineSafe(
              `qwen serve: Hosted Harness recovery could not release the Runtime Session: ${String(releaseCause)}`,
            );
          });
          acquiredRuntime = false;
        }
        if (cause instanceof RecoveryDeclined)
          return passive ? inapplicable() : declined('batch_not_durable');
        throw cause;
      }
    }
  } else if (!passive && items.length > 0) {
    // Nothing is left to drive, but the dead owner still holds the Runtime
    // Session it prepared these executions in. Re-attach to it so the
    // terminal route can release the Workspace for other Sessions.
    // 駆動すべきものは何も残っていないが、死んだ所有者はこれらの実行を準備したランタイムセッションをまだ
    // 保持している。それに再接続し、終端ルートが他のセッションのためにワークスペースを解放できるようにする。
    try {
      await broker.acquire();
      acquiredRuntime = true;
    } catch (cause) {
      // A lost acquire reply leaves the lease uncertain: hand back whatever
      // may exist rather than stranding it — unless the Session already holds
      // the lease (leaseAlreadyHeld), where nothing is uncertain and the
      // release would only persist RELEASED against every later redrive.
      // acquire の応答が失われるとリースは不確かになる: 置き去りにせず、存在するかもしれないものを返却する。
      // ただしセッションが既にリースを保持している場合（leaseAlreadyHeld）は不確かなものは何も無く、解放は
      // 以降のすべての再駆動に対して RELEASED を永続化するだけになる。
      if (!input.leaseAlreadyHeld)
        await broker.release().catch((releaseCause) => {
          writeStderrLineSafe(
            `qwen serve: Hosted Harness recovery could not release the Runtime Session: ${String(releaseCause)}`,
          );
        });
      throw cause;
    }
  }
  // 【補足】決着処理の後に実行許可を読み直し、最終的なチェックポイントからレポートを作る。
  let finalAuthorization;
  try {
    finalAuthorization = await session.authority.harnessRunAuthorization();
  } catch (cause) {
    // A failed continuation hands the lease back — but a passive load must
    // not (see the adoption comment above): its retried takeover re-acquires
    // the READY identity idempotently, while a release would wedge it. A
    // lease the Session already held before this call stays held for the
    // same reason (leaseAlreadyHeld).
    // 失敗した継続はリースを返却する。ただし受動的な読み込みは返却してはならない（上の引き取りのコメント参照）:
    // その再試行される引き継ぎは READY の識別を冪等に再取得するが、解放はそれを行き詰まらせる。この呼び出し
    // 以前からセッションが保持していたリースも同じ理由で保持したままにする（leaseAlreadyHeld）。
    if (acquiredRuntime && !passive && !input.leaseAlreadyHeld) {
      await broker.release().catch((releaseCause) => {
        writeStderrLineSafe(
          `qwen serve: Hosted Harness recovery could not release the Runtime Session: ${String(releaseCause)}`,
        );
      });
      acquiredRuntime = false;
    }
    throw cause;
  }
  if (finalAuthorization.status !== 'runnable') {
    // Same split as the catch above: only the continuation path hands its
    // lease back here; a passive load leaves the adoption owed.
    // 上の catch と同じ分け方: ここでリースを返却するのは継続経路だけ。受動的な読み込みは引き取りを義務として残す。
    if (acquiredRuntime && !passive && !input.leaseAlreadyHeld) {
      await broker.release().catch((releaseCause) => {
        writeStderrLineSafe(
          `qwen serve: Hosted Harness recovery could not release the Runtime Session: ${String(releaseCause)}`,
        );
      });
    }
    if (
      finalAuthorization.status === 'blocked' &&
      isTransientStoreBlock(finalAuthorization)
    ) {
      throw new Error(
        finalAuthorization.message ??
          `Checkpoint re-read was transiently blocked (${finalAuthorization.reason})`,
      );
    }
    // A durable verdict re-read after settling is the same fact as the
    // pre-settle one, so it carries the same reason instead of blaming the
    // settlement for a checkpoint that no longer parses.
    // 決着後に読み直した永続判定は決着前のものと同じ事実なので、もう解析できないチェックポイントを決着処理の
    // せいにせず、同じ理由（checkpoint_blocked）を返す。
    if (
      finalAuthorization.status === 'blocked' &&
      isDurableBlockedVerdict(finalAuthorization)
    ) {
      return passive ? inapplicable() : declined('checkpoint_blocked');
    }
    if (passive) return inapplicable();
    // Same rule as the pre-settle read: a reason this file does not know
    // is not proven durable, and only a durable verdict may end the Turn
    // — stay retriable rather than terminalizing on
    // 'unresolved_after_settle'.
    // 決着前の読み取りと同じ規則: このファイルが知らない理由は永続的と証明されておらず、ターンを終わらせて
    // よいのは永続判定だけ。'unresolved_after_settle' で終端化せず、再試行可能なままにする。
    throw new Error(
      finalAuthorization.status === 'blocked'
        ? (finalAuthorization.message ??
          `Checkpoint re-read was blocked (${finalAuthorization.reason})`)
        : 'Checkpoint became unavailable before the re-read settled',
    );
  }
  // 【補足】各実行を known/unknown に変換する。チェックポイント上 settled か、states に状態があれば known。
  const finalCheckpoint = finalAuthorization.checkpoint;
  const executions: HostedRuntimeRecoveryExecution[] = items.map((item) => {
    const state = states.get(item.executionCallId);
    return {
      functionCallId: item.functionCallId,
      toolName: item.toolName,
      executionCallId: item.executionCallId,
      runtimeSessionId: broker.runtimeSessionId,
      outcome:
        item.state === 'settled' || state !== undefined ? 'known' : 'unknown',
      ...(item.state === 'settled'
        ? { status: { state: 'settled' } }
        : state === undefined
          ? {}
          : { status: state }),
    };
  });
  const report: HostedRuntimeRecoveryReport = {
    phase:
      finalCheckpoint.continuation.phase === 'results_ready'
        ? 'results_ready'
        : 'await_runtime',
    checkpointId: finalCheckpoint.identity.checkpointId,
    activationId: session.activation.activationId,
    executions,
  };
  return recovered({
    promptId,
    ...(acquiredRuntime
      ? {
          acquiredRuntime: true as const,
          runtimeSessionId: broker.runtimeSessionId,
        }
      : { acquiredRuntime: false as const }),
    report,
    // The marker arms only for a report the coordinator can drive:
    // everything answered known, and a drive report reached results_ready.
    // マーカーはコーディネーターが駆動できるレポートに対してだけ設定される: すべてが known で回答され、
    // 駆動用レポートは results_ready に達していること。
    // 【補足】`true as const` はリテラル型 true として扱わせる指定（判別可能ユニオンの acquiredRuntime 用）。
    drivable:
      executions.every((execution) => execution.outcome === 'known') &&
      (passive || report.phase === 'results_ready'),
  });
}
