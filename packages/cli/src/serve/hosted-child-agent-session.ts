/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { MonitorWakeTransientReadError } from './hosted-monitor-wake.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type {
  ChildAgentRun,
  ChildAgentStopReason,
  ChildCompletion,
  ChildSessionRun,
  ChildWorkspaceMode,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-record.js';
import {
  isChildSessionRun,
  parseChildRun,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-record.js';
import type { ChildAcceptance } from '@qwen-code/qwen-code-core/managed-runtime/managed-child-acceptance-record.js';
import { parseChildAcceptance } from '@qwen-code/qwen-code-core/managed-runtime/managed-child-acceptance-record.js';
import type {
  ManagedSessionActor,
  ManagedSessionCommand,
  ManagedSessionInputRequest,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import { ManagedSessionConflictError } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import {
  ManagedSessionRecordError,
  type ManagedSessionDurableRef,
  type ManagedSessionDomain,
  type ManagedSessionKey,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  MANAGED_CHILD_LIMITS,
  admitChildLaunch,
  childAcceptanceBody,
  childAcceptanceConsumedBody,
  childAttachBody,
  childCancelBody,
  childContinuationBody,
  childDeliveryBody,
  childDispatchBody,
  childFailBody,
  childLaunchBody,
  childRecoveryBlockedBody,
  childSettleCompletedBody,
  childStopRequestedBody,
  decodeChildLaunchEnvelope,
  encodeChildLaunchEnvelope,
  encodeWorkflowLaunchEnvelope,
  workflowLaunchBody,
  type ChildAdmission,
  type ChildLaunchEnvelope,
  type PublicChildLaunchSnapshot,
  type WorkflowLaunchEnvelope,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-child-operations.js';
import {
  MANAGED_SESSION_MESSAGE_RUNTIME_LIMITS,
  isUndeliveredMessage,
  outboundMessageBody,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-message-operations.js';
import type { SessionMessage } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-message-record.js';
import { parseSessionMessage } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-message-record.js';
import type { DefinitionPin } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-record.js';
import { isTerminalRunState } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-record.js';
import { managedChildTaskId } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-projection.js';
import { escapeXml } from '@qwen-code/qwen-code-core/utils/xml.js';
import { hostedTeamMembership } from './hosted-team-session.js';
import { parseTeamPlan } from '@qwen-code/qwen-code-core/managed-runtime/managed-team-record.js';
import { parseSessionCommand } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-command-record.js';
import {
  HOSTED_MEMBER_MESSAGE_IN_FLIGHT,
  HOSTED_MEMBER_MESSAGE_PER_RUN,
  HostedChildChains,
  hostedMemberView,
  hostedOpenTeamChainMember,
  hostedRouteDetails,
  isSentInstruction,
  MEMBER_MESSAGE_ID_PREFIX,
  memberPlanModeRequired,
  teamMemberPreamble,
  type HostedRouteDetails,
} from './hosted-member-chain.js';
import {
  stripDisplayControlChars,
  truncateNotificationLabel,
} from '@qwen-code/qwen-code-core/utils/terminalSafe.js';

// H4b of #12827: the hosted orchestrator of a Session's child_agent runs
// and their acceptances. The Java control plane's relay drives creation
// and delivery; the dual path puts every product record on the hosted
// authority, so this funnel commits the record line as facts arrive: the
// launch intent before any side effect, dispatch and attach as the control
// plane proves them, settlement only with the result and receipt copies in
// hand, acceptance as one transaction with its notification input when the
// child completes in the background. Writes are serialized and replay-safe
// by command id, exactly like the Shell funnel. See
// docs/design/2026-10-07-managed-child-session-runtime.md.
//
// 日本語
// #12827 の H4b: Session の child_agent 実行（子エージェント）とその受理（acceptance）を扱う
// ホスト側オーケストレーター。作成と配信は Java コントロールプレーンのリレーが駆動する。
// デュアルパス構成ではすべてのプロダクトレコードをホスト側の権威に置くため、この funnel は
// 事実が届くたびにレコード行をコミットする: 副作用の前に起動の意図（launch intent）、
// コントロールプレーンが証明した時点で dispatch と attach、結果と受領証のコピーが
// 手元に揃ったときにのみ確定（settlement）、そして子がバックグラウンドで完了した場合は
// 通知入力と 1 つのトランザクションで受理（acceptance）を記録する。書き込みは直列化され、
// Shell の funnel と同じくコマンド ID によってリプレイ安全である。
// docs/design/2026-10-07-managed-child-session-runtime.md を参照。
//
// 【補足】このファイルの役割: 親セッションから起動される「子セッション」（子エージェント
// = child_agent、ワークフロー = workflow）のライフサイクル記録と、結果の受け渡しを担う。
// 主な構成要素:
// - HostedChildAgentSession クラス: 起動（launch）→ dispatch → attach → 確定（settle）→
//   受理（accept）→ 消費（consume）の各遷移を child_run / child_acceptance レコードとして記録
// - チーム機能（team member）向けのメッセージ送受信（member message）
// - モデル向け文言の生成関数（childRunEndedText、childResultNotificationText 等）
// 主な利用元:
// - 生成: packages/cli/src/serve/hosted-harness-session/session-open.ts（session.childAgents）
// - packages/cli/src/serve/hosted-workspace-tool-turn.ts（agent ツールの起動・待機）
// - packages/cli/src/serve/hosted-runtime-recovery.ts（再起動後の整合回復）
// - packages/cli/src/serve/hosted-monitor-wake-turn.ts（バックグラウンド完了通知での起床）
// - packages/cli/src/serve/hosted-team-session.ts / hosted-session-message-session.ts
// レコード形式と状態遷移の本体は core の managed-runtime/managed-child-operations.ts にある。

/** The narrow authority/resource pair a HostedChildAgentSession commits through. （HostedChildAgentSession がコミットに使う、最小限の authority/resource の組） */
// 【補足】hosted-child-run-session.ts の HostedChildRunStore より広く、ドメイン横断の
// 読み取り（extensionRecordsInDomain）と、レコードと同時にモデル入力（input）を
// 書き込むコミットをサポートする。
export interface HostedChildAgentStore {
  readonly authority: {
    settlePendingAppend(): Promise<void>;
    extensionRecord(
      domain: ManagedSessionDomain,
      recordId: string,
    ): { readonly record: unknown; readonly revision: number } | undefined;
    extensionRecordsInDomain(
      domain: ManagedSessionDomain,
    ): ReadonlyArray<{ readonly record: unknown }>;
    commitExtensionRecord(
      command: ManagedSessionCommand,
      request: {
        readonly domain: ManagedSessionDomain;
        readonly record: unknown;
        readonly input?: ManagedSessionInputRequest;
      },
      actor: ManagedSessionActor,
    ): Promise<unknown>;
  };
  readonly resources: {
    publish(kind: string, bytes: Buffer): Promise<ManagedSessionDurableRef>;
    read(ref: ManagedSessionDurableRef): Promise<Buffer>;
  };
}

// 【補足】子エージェント起動時の引数。completion は完了時の受け渡し方法
// （フォアグラウンドで待つか、バックグラウンドで通知するか）、workspaceMode は
// 子の作業領域（親と共有 / worktree / スナップショット等）、definition は使用する
// エージェント定義のピン、publicLaunch は公開子セッションとして起動する場合の情報。
export interface ChildAgentLaunchParams {
  readonly publicLaunch?: PublicChildLaunchSnapshot;
  readonly childRunId: string;
  readonly ownerScopeId: string;
  readonly rootSessionId: string;
  readonly completion: ChildCompletion;
  readonly description: string;
  readonly prompt: string;
  readonly definition: DefinitionPin;
  readonly workspaceMode: ChildWorkspaceMode;
  readonly workingDirectory: string;
  readonly executionCallId: string;
}

/**
 * The workflow launch (#13803 decision 3): the script the child executes
 * and its arguments ride the envelope; the pin the admission computed from
 * those exact bytes opens the chain (K3).
 *
 * 日本語
 * ワークフロー起動（#13803 の決定 3）: 子が実行するスクリプトとその引数はエンベロープに
 * 載せて運ばれる。受け付け（admission）がまさにそのバイト列から計算したピンが
 * チェーンの起点になる（K3）。
 */
export interface WorkflowLaunchParams {
  readonly childRunId: string;
  readonly ownerScopeId: string;
  readonly rootSessionId: string;
  readonly completion: ChildCompletion;
  readonly script: string;
  readonly args: unknown;
  readonly definition: DefinitionPin;
  readonly workingDirectory: string;
  readonly executionCallId: string;
}

// 【補足】ホスト自身の書き込みであることを示すアクター（hosted-child-run-session.ts と同じ）。
const TRUSTED: ManagedSessionActor = { class: 'trusted_entry' };

// 【補足】digest は JSON 化したレコードのハッシュ（commandId の contentDigest 用）、
// sha256 は生バイト列のハッシュ（リソース内容の照合用）。
function digest(record: unknown): string {
  return createHash('sha256').update(JSON.stringify(record)).digest('hex');
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * The launch admission answer the tool turn translates into its error. The
 * caller encodes the envelope first (a bound failure there is `byte_limit`)
 * and passes its byte length here.
 *
 * 日本語
 * 起動受け付けの判定結果。ツール Turn はこれを自身のエラーに変換する。呼び出し側は先に
 * エンベロープをエンコードし（そこでの上限超過は `byte_limit`）、そのバイト長をここに渡す。
 *
 * 【補足】core の admitChildLaunch への薄いラッパー。ネストの深さは常に depth: 1
 * として判定する（【推測】このホストが起動するのは親セッション直下の子だけのため）。同一スコープ内の同時実行数・
 * 起動回数・エンベロープサイズ・ワークスペース種別の対応可否などを検査する。
 */
export function childLaunchAdmission(params: {
  readonly workspaceMode: ChildWorkspaceMode;
  /** #13753 I2: the control plane serves child Workspaces. （#13753 I2: コントロールプレーンが子 Workspace を提供する） */
  readonly childWorkspaces: boolean;
  /** #13753 I3: it also serves read-only snapshots. （#13753 I3: 読み取り専用スナップショットも提供する） */
  readonly childSnapshots: boolean;
  readonly sameDefinition: boolean;
  readonly closing: boolean;
  readonly activeInScope: number;
  readonly launchedInScope: number;
  readonly envelopeBytes: number;
}): ChildAdmission {
  return admitChildLaunch({
    closing: params.closing,
    depth: 1,
    activeInScope: params.activeInScope,
    launchedInScope: params.launchedInScope,
    envelopeBytes: params.envelopeBytes,
    workspaceMode: params.workspaceMode,
    childWorkspaces: params.childWorkspaces,
    childSnapshots: params.childSnapshots,
    sameDefinition: params.sameDefinition,
  });
}

/** #13753 I2: what a worktree child's terminal receipt says of its merge. （#13753 I2: worktree 子の終了受領証が、そのマージについて述べている内容） */
// 【補足】outcome: merged=親 Workspace へ未コミット変更としてマージ済み、conflicted=競合、
// blocked=マージ不可、discarded=破棄。resultRef は子の成果を保存した git ref。
export interface ChildWorkspaceOutcome {
  readonly outcome: 'merged' | 'conflicted' | 'blocked' | 'discarded';
  readonly code: string;
  readonly conflictPaths: readonly string[];
  /** Conflict paths the receipt left out to stay within its byte bound. （受領証がバイト上限内に収めるために省いた競合パスの数） */
  readonly omittedConflictPaths: number;
  readonly resultRef?: string;
}

const CHILD_WORKSPACE_OUTCOMES: ReadonlyArray<
  ChildWorkspaceOutcome['outcome']
> = ['merged', 'conflicted', 'blocked', 'discarded'];

const CHILD_WORKSPACE_RESULT_REF =
  /^refs\/qwen\/child-workspaces\/[0-9a-f]{32}\/result$/;

/**
 * Reads the `workspace` member the control plane's relay adds to a
 * worktree child's terminal receipt. The receipt is the parent's opaque
 * resource, so anything off-shape answers undefined rather than a guess.
 *
 * 日本語
 * コントロールプレーンのリレーが worktree 子の終了受領証に追加する `workspace` メンバーを読む。
 * 受領証は親にとって中身が不透明（opaque）なリソースなので、形が合わないものは
 * 推測せず undefined を返す。
 *
 * 【補足】検証項目: mode が 'worktree'、outcome が 4 種のいずれか、code が小文字の識別子形式、
 * conflictPaths が文字列配列、omittedConflictPaths が非負の安全な整数、resultRef が
 * refs/qwen/child-workspaces/<32 桁 16 進>/result 形式。
 */
export function parseChildWorkspaceReceipt(
  bytes: Buffer,
): ChildWorkspaceOutcome | undefined {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    return undefined;
  }
  const workspace =
    typeof value === 'object' && value !== null
      ? (value as Record<string, unknown>)['workspace']
      : undefined;
  if (
    typeof workspace !== 'object' ||
    workspace === null ||
    Array.isArray(workspace)
  )
    return undefined;
  const fields = workspace as Record<string, unknown>;
  const outcome = fields['outcome'];
  const code = fields['code'];
  const paths = fields['conflictPaths'];
  const omitted = fields['omittedConflictPaths'];
  const resultRef = fields['resultRef'];
  if (
    fields['mode'] !== 'worktree' ||
    typeof outcome !== 'string' ||
    !(CHILD_WORKSPACE_OUTCOMES as readonly string[]).includes(outcome) ||
    typeof code !== 'string' ||
    !/^[a-z][a-z0-9_]{0,63}$/.test(code) ||
    (paths !== undefined &&
      (!Array.isArray(paths) ||
        paths.some((path) => typeof path !== 'string'))) ||
    (omitted !== undefined &&
      (!Number.isSafeInteger(omitted) || (omitted as number) < 0)) ||
    (resultRef !== undefined &&
      (typeof resultRef !== 'string' ||
        !CHILD_WORKSPACE_RESULT_REF.test(resultRef)))
  )
    return undefined;
  return {
    outcome: outcome as ChildWorkspaceOutcome['outcome'],
    code,
    conflictPaths: (paths as string[] | undefined) ?? [],
    omittedConflictPaths: (omitted as number | undefined) ?? 0,
    ...(resultRef === undefined ? {} : { resultRef: resultRef as string }),
  };
}

/** The rendered conflict list's own budget, whatever the paths are. （パスの内容に関係なく、描画する競合リスト自体に割り当てるバイト予算） */
const CONFLICT_PATHS_TEXT_BYTES = 4 * 1024;

/**
 * The merge outcome in one model-facing sentence. Conflict paths are file
 * names the child chose, so each is quoted (a newline stays an escape,
 * never a line of its own) and stripped of display controls, and the list
 * stops at its byte budget.
 *
 * 日本語
 * マージ結果をモデル向けの 1 文で表す。競合パスは子が選んだファイル名なので、
 * それぞれを引用符で囲み（改行はエスケープのまま残し、独立した行にはしない）、
 * 表示制御文字を取り除き、リストはバイト予算で打ち切る。
 *
 * 【補足】子が作ったファイル名にプロンプトインジェクション的な文字列や端末制御文字が
 * 含まれていても、モデルへの文脈を壊さないようにするための防御。
 */
export function childWorkspaceOutcomeText(
  outcome: ChildWorkspaceOutcome | undefined,
): string {
  if (outcome === undefined)
    return "the merge outcome is unavailable; inspect this Workspace before relying on the child's changes.";
  const kept =
    outcome.resultRef === undefined
      ? ''
      : `; the child's work is kept at ${outcome.resultRef}`;
  switch (outcome.outcome) {
    case 'merged':
      return 'merged into this Workspace as uncommitted changes.';
    case 'discarded':
      return `discarded; the child's changes did not land${kept}.`;
    case 'blocked':
      return `merge blocked (${outcome.code}); the child's changes did not land${kept}.`;
    default: {
      const quoted: string[] = [];
      let bytes = 0;
      for (const path of outcome.conflictPaths) {
        // JSON leaves the line and paragraph separators raw.
        // （JSON.stringify は行区切り U+2028 と段落区切り U+2029 をエスケープしないので、ここで明示的にエスケープする）
        const text = stripDisplayControlChars(JSON.stringify(path))
          .replace(/\u2028/g, '\\u2028')
          .replace(/\u2029/g, '\\u2029');
        bytes += Buffer.byteLength(text, 'utf8') + 2;
        if (bytes > CONFLICT_PATHS_TEXT_BYTES) break;
        quoted.push(text);
      }
      const more =
        outcome.conflictPaths.length -
        quoted.length +
        outcome.omittedConflictPaths;
      const list =
        quoted.join(', ') +
        (more > 0 ? `${quoted.length > 0 ? ', ' : ''}and ${more} more` : '');
      return `merge conflicted at ${list || 'unlisted paths'}; the child's changes did not land${kept}.`;
    }
  }
}

/**
 * #13753 I2: what a foreground answer ends with for a worktree run — its
 * merge outcome, read from the receipt the acceptance names. Empty for a
 * `shared` run. Both the live wait and the recovery gap fill use it.
 *
 * 日本語
 * #13753 I2: worktree 実行のフォアグラウンド応答の末尾に付ける文。受理レコードが指す
 * 受領証から読んだマージ結果を示す。`shared` 実行では空文字。ライブの待機と、
 * 復旧時の欠落補完（recovery gap fill）の両方がこれを使う。
 */
export async function childWorkspaceAnswerSuffix(
  record: ChildAgentRun | undefined,
  acceptance: ChildAcceptance,
  read: (ref: ManagedSessionDurableRef) => Promise<Buffer>,
): Promise<string> {
  if (record?.workspaceMode !== 'worktree') return '';
  return `\n\n[child workspace] ${childWorkspaceOutcomeText(
    parseChildWorkspaceReceipt(await read(acceptance.terminalReceiptRef)),
  )}`;
}

/**
 * #13753 I2: what a foreground answer ends with for a worktree run that
 * started and then failed or was cancelled. Such a record has no receipt,
 * so the line claims an order, never a landing: the relay settles the run
 * only after a merge it asked for (the child had finished its work) has
 * its outcome, so what landed is already visible here, and what did not
 * may be kept at the result ref. Empty for a `shared` run and for one
 * that never started.
 *
 * 日本語
 * #13753 I2: 開始した後に失敗またはキャンセルされた worktree 実行のフォアグラウンド応答の
 * 末尾に付ける文。こうしたレコードには受領証が無いので、この文は「着地した」とは主張せず
 * 順序だけを述べる: リレーは、自身が要求したマージ（子が作業を終えていた場合）の結果が
 * 出てから実行を確定するので、着地したものはすでにここに見えており、着地しなかったものは
 * result ref に保存されている可能性がある。`shared` 実行と、一度も開始しなかった実行では空文字。
 */
export function childWorkspaceEndedSuffix(record: ChildSessionRun): string {
  if (record.workspaceMode !== 'worktree' || record.run.execution !== 'settled')
    return '';
  return "\n\n[child workspace] the child's changes did not land, unless the child had finished its work before this end and its merge landed them here. Inspect this Workspace before relying on the child's changes; work that did not land may be kept under refs/qwen/child-workspaces/.";
}

/** The model-facing name of a child Session kind, defined once so every
 * answer about a run names the kind its record carries.
 * （子 Session の種類のモデル向け名称。一箇所で定義することで、実行に関するすべての応答が
 * レコードの持つ種類名で統一される。） */
export function childKindLabel(
  kind: ChildSessionRun['kind'],
): 'Child agent' | 'Workflow child' {
  return kind === 'workflow' ? 'Workflow child' : 'Child agent';
}

/**
 * #13753 I2: the one-line end of an ended child run's answer, with its
 * workspace suffix. The live answer and the recovery gap fill must agree
 * (decision 7), so the sentence is defined once, here, and names the kind
 * the record itself carries.
 *
 * 日本語
 * #13753 I2: 終了した子実行の応答の最終行（ワークスペースの末尾文付き）。ライブ応答と
 * 復旧時の欠落補完は一致していなければならない（決定 7）ので、文はここ一箇所で定義し、
 * レコード自身が持つ種類名を使う。
 *
 * 【補足】出力例: "Child agent run failed (process_failed)."
 */
export function childRunEndedText(record: ChildSessionRun): string {
  // #14387: a blocked run never ended — its outcome is unwitnessed, so the
  // sentence says blocked, never a terminal shape it did not take.
  // （#14387: recovery_blocked の実行は終了していない — 結果が確認されていないので、
  // 実際には取っていない終端状態ではなく「blocked」と述べる。）
  const blocked = record.run.state === 'recovery_blocked';
  const state = blocked
    ? 'recovery blocked'
    : record.run.state.replace(/^\w/, (letter) => letter.toLowerCase());
  const reason = blocked ? 'outcome unknown' : (record.stopReason ?? 'unknown');
  return `${childKindLabel(record.kind)} run ${state} (${reason}).${childWorkspaceEndedSuffix(record)}`;
}

/**
 * The notification's own budget, far below the 64 KiB inline cap of both
 * the bundled input and the wake turn's subsequent user `managed-message`
 * envelope: design 5 names the notification the summary of an accepted
 * result whose full bytes ride the acceptance record, so the remainder
 * after its own envelope is owed entirely, never wedged by an escape.
 *
 * 日本語
 * 通知自体のバイト予算。同梱される入力と、起床 Turn がその後に作るユーザーの
 * `managed-message` エンベロープの両方が持つ 64 KiB のインライン上限より十分小さい。
 * 設計 5 は通知を「受理済み結果の要約」と位置づけており、完全なバイト列は受理レコードに
 * 載る。したがって通知自身のエンベロープを除いた残りはすべて確保され、
 * エスケープによって上限に食い込むことはない。
 */
export const CHILD_NOTIFICATION_INLINE_LIMIT = 48 * 1024;

// 【補足】通知本文を切り詰めたときに末尾へ付ける目印。
const TRUNCATION_MARKER =
  '\n… (truncated: the full result is on the acceptance record, H4b decision 5)';

/** Multiline stripping: display-control chars per line; newlines kept. （複数行対応の除去: 行ごとに表示制御文字を除き、改行は残す） */
function stripMultilineControlChars(text: string): string {
  return text.split('\n').map(stripDisplayControlChars).join('\n');
}

/** The text of a background child's result, wrapped for its waiting turn. （バックグラウンド子の結果テキストを、それを待つ Turn 向けに包んだもの） */
export function childResultNotificationText(params: {
  /** The task id the launch's own answer returned (task_…), so the model
   * can follow the child's terminal list surface — never the internal
   * `promptId:callId` marker.
   * （起動時の応答が返したタスク ID（task_…）。モデルが子の終端一覧の画面をたどれるようにする。
   * 内部用の `promptId:callId` 目印は決して使わない。） */
  readonly taskId: string;
  /** The record kind of the child that finished ('child_agent' | 'workflow'). （終了した子のレコード種別） */
  readonly kind: 'child_agent' | 'workflow';
  readonly description: string;
  readonly text: string;
  /** H4e-b1: the member name of a child run on a team roster. （H4e-b1: チーム名簿上での子実行のメンバー名） */
  readonly teammate?: string;
  /** #13753 I2: a worktree child's merge outcome, already rendered. （#13753 I2: worktree 子のマージ結果。描画済みの文字列） */
  readonly workspace?: string;
  readonly plan?: {
    readonly requestId: string;
    readonly revision: number;
    readonly text: string;
  };
}): string {
  // 【補足】<task-notification> という XML 風のタグで包んだ通知文を組み立てる。
  // 値はすべて escapeXml でエスケープし、子の出力がタグ構造を壊せないようにする。
  // plan があればプラン承認要求（plan-approval-request）も含める。
  const label = childKindLabel(params.kind);
  const head = [
    '<task-notification>',
    `<task-id>${escapeXml(params.taskId)}</task-id>`,
    `<kind>${params.kind}</kind>`,
    ...(params.teammate === undefined
      ? []
      : [`<teammate>${escapeXml(params.teammate)}</teammate>`]),
    '<status>completed</status>',
    ...(params.workspace === undefined
      ? []
      : [`<workspace>${escapeXml(params.workspace)}</workspace>`]),
    `<summary>${label} "${escapeXml(truncateNotificationLabel(params.description))}" finished.</summary>`,
    ...(params.plan === undefined
      ? []
      : [
          `<plan-approval-request request="${escapeXml(params.plan.requestId)}" revision="${params.plan.revision}">\n${escapeXml(params.plan.text)}\n</plan-approval-request>`,
        ]),
    '<result>',
  ].join('\n');
  return boundedNotificationText(
    head,
    '</result>\n</task-notification>',
    params.text,
    TRUNCATION_MARKER,
  );
}

/**
 * Wraps `text` between `head` and `tail`, escaped, within the notification
 * budget: an overlong text is cut with `marker` naming where the full
 * bytes stay.
 *
 * 日本語
 * `text` をエスケープして `head` と `tail` の間に包み、通知の予算内に収める。
 * 長すぎるテキストは切り詰め、完全なバイト列がどこに残っているかを示す `marker` を付ける。
 */
export function boundedNotificationText(
  head: string,
  tail: string,
  text: string,
  marker: string,
): string {
  const stripped = stripMultilineControlChars(text);
  const escaped = escapeXml(stripped);
  // What actually publishes wraps the envelope in JSON.stringify on the
  // managed-input resource, and the bound reads those serialized bytes —
  // measuring the XML text alone would overshoot under escape inflation.
  // （実際に保存されるのは managed-input リソース上で JSON.stringify されたエンベロープであり、
  // 上限はその直列化後のバイト数で測る — XML テキストだけを測ると、エスケープによる
  // 膨張分を見落として上限を超えてしまう。）
  const serialized = (body: string) =>
    Buffer.byteLength(JSON.stringify({ text: head + body + tail }), 'utf8');
  if (serialized(escaped) <= CHILD_NOTIFICATION_INLINE_LIMIT) {
    return head + escaped + tail;
  }
  // The cut is a code-POINT slice: a UTF-16 code-unit cut could land
  // between a surrogate pair and emit an unpaired surrogate to the
  // model-facing notification — one split pair, never a character.
  // （切断はコードポイント単位で行う。UTF-16 のコードユニット単位で切るとサロゲートペアの
  // 間で切れ、モデル向け通知に対になっていないサロゲートを出してしまう — それは文字ではなく
  // 分断されたペアの片割れにすぎない。）
  // 【補足】スプレッド `[...str]` は文字列をコードポイント単位の配列に分解する。
  // 収まる最大のコードポイント数を二分探索（binary search）で求める。
  const codePoints = [...stripped];
  const fits = (points: number): boolean =>
    serialized(escapeXml(codePoints.slice(0, points).join('') + marker)) <=
    CHILD_NOTIFICATION_INLINE_LIMIT;
  let low = 0;
  let high = codePoints.length;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  return head + escapeXml(codePoints.slice(0, low).join('') + marker) + tail;
}

/**
 * H4d-b: a child run cannot settle while a message from its parent still
 * owes its handover, nor over more messages than the settlement saw — the
 * message would arrive at a run that has ended. The relay answers it by
 * watching again, never by counting an attempt.
 *
 * 日本語
 * H4d-b: 親からのメッセージがまだ引き渡し（handover）を終えていない間、または確定処理が
 * 把握した数より多くのメッセージがある状態では、子実行を確定できない — そのメッセージは
 * すでに終了した実行に届いてしまうからである。リレーはこれに対し、試行回数を数えるのではなく
 * 再度監視（watch）することで応える。
 */
export class ChildMessagesPendingError extends Error {}

/**
 * Where `send_message` to a child task went, with what its answer must
 * tell about the run it reached (H4e-b2), read on the writes chain.
 *
 * 日本語
 * 子タスクへの `send_message` がどこへ届いたか。到達した実行について応答が伝えるべき
 * 情報（H4e-b2）を含み、書き込みチェーン上で読み取られる。
 *
 * 【補足】kind による判別共用体:
 * - 'message': 実行中の子へそのままメッセージとして届いた
 * - 'continuation': 終了済みの子に対し、続きの実行（continuation）を新たに起動して届けた
 * - 'refused': 届けられなかった（reason に理由）
 * `& HostedRouteDetails` は交差型（intersection type）で、両方のプロパティを併せ持つ型を作る。
 */
export type ChildMessageRoute =
  | ({
      readonly kind: 'message';
      readonly childRunId: string;
    } & HostedRouteDetails)
  | ({
      readonly kind: 'continuation';
      readonly childRunId: string;
      readonly predecessorChildRunId: string;
    } & HostedRouteDetails)
  | { readonly kind: 'refused'; readonly reason: string };

export class HostedChildAgentSession {
  // 【補足】書き込み直列化用の Promise チェーン（hosted-child-run-session.ts と同じ方式）。
  private writes: Promise<void> = Promise.resolve();

  // 【補足】コンストラクター引数:
  // - sourceCancelled: 指定プロンプト（子を起動した親の Turn）がキャンセル済みかを返す関数
  // - launchEnabled: 新しい子の起動を現在許可しているかを返す関数（セッション終了中は false 等）
  // TypeScript の「パラメータープロパティ」（`private readonly x` を引数に書くとフィールドになる）と
  // デフォルト引数を使っている。
  constructor(
    private readonly store: HostedChildAgentStore,
    private readonly key: ManagedSessionKey,
    private readonly sourceCancelled: (promptId: string) => boolean = () =>
      false,
    private readonly launchEnabled: () => boolean = () => true,
  ) {}

  // 【補足】起床 Turn（turnId）が「キャンセルされた起動元に紐づく通知」かを判定する。
  // 受理通知（:accept:notify）やブロック通知（:blocked:notify）の Turn ID から子実行 ID を
  // 取り出し、その子を起動した親プロンプトがキャンセル済みなら true を返す。
  async cancelledNotification(turnId: string): Promise<boolean> {
    if (this.sourceCancelled(turnId)) return true;
    const suffix = [':accept:notify', ':blocked:notify'].find((value) =>
      turnId.endsWith(value),
    );
    if (!suffix) return false;
    const record = this.record(turnId.slice(0, -suffix.length));
    return record !== undefined && this.cancelledLaunch(record);
  }

  private async cancelledLaunch(record: ChildSessionRun): Promise<boolean> {
    if (record.kind !== 'child_agent') return false;
    let bytes: Buffer;
    // 【補足】読み取り失敗は一時的エラーとして包み直し、起床処理側で再試行させる。
    try {
      bytes = await this.store.resources.read(record.inputRef);
    } catch (cause) {
      throw new MonitorWakeTransientReadError(String(cause), { cause });
    }
    const launch = decodeChildLaunchEnvelope(bytes);
    return (
      launch.publicLaunch !== undefined &&
      this.sourceCancelled(launch.publicLaunch.sourcePromptId)
    );
  }

  async publicLaunchSnapshot(
    childRunId: string,
  ): Promise<PublicChildLaunchSnapshot | undefined> {
    const record = this.record(childRunId);
    return record?.kind === 'child_agent'
      ? decodeChildLaunchEnvelope(
          await this.store.resources.read(record.inputRef),
        ).publicLaunch
      : undefined;
  }

  // 【補足】起動元プロンプトがキャンセル済みの子（公開起動された実行中の child_agent）すべてに
  // 停止要求を出す（cancelSourcePrompt を promptId 指定なしで呼ぶ）。
  async stopCancelledSources(): Promise<void> {
    await this.cancelSourcePrompt();
  }

  // 【補足】公開子セッション（publicLaunch）のうち、起動元プロンプトがキャンセルされたものに
  // stopRequested を立てる。promptId を指定すればそのプロンプト由来の子だけが対象。
  // fence は書き込みチェーン内で先に待つ処理（他の書き込みとの順序合わせ）。
  // commandId は `<childRunId>:source-cancel` 固定なので、何度呼んでも一度しか適用されない。
  cancelSourcePrompt(
    promptId?: string,
    fence?: () => Promise<unknown>,
  ): Promise<void> {
    return this.inWrites(async () => {
      await fence?.();
      for (const entry of this.store.authority.extensionRecordsInDomain(
        'child_run',
      )) {
        const record = parseChildRun(entry.record);
        if (
          record.kind !== 'child_agent' ||
          record.stopRequested ||
          isTerminalRunState(record.run.state)
        )
          continue;
        const launch = decodeChildLaunchEnvelope(
          await this.store.resources.read(record.inputRef),
        );
        const source = launch.publicLaunch?.sourcePromptId;
        if (
          source === undefined ||
          (promptId !== undefined && source !== promptId) ||
          !this.sourceCancelled(source)
        )
          continue;
        const next = childStopRequestedBody(record);
        await this.store.authority.commitExtensionRecord(
          {
            operation: 'cancelSourcePromptChildren',
            commandId: `${record.childRunId}:source-cancel`,
            sessionKey: this.key,
            contentDigest: digest(next),
          },
          { domain: 'child_run', record: next },
          TRUSTED,
        );
      }
    });
  }

  /** The last committed body of one child run, parsed. Both child Session
   * kinds answer: the relay and cascade verbs are kind-blind (#13803 K2).
   * （1 つの子実行について最後にコミットされた本体をパースしたもの。両方の子 Session 種別
   * （child_agent / workflow）が対象: リレーとカスケードの操作は種別を区別しない（#13803 K2）。） */
  record(childRunId: string): ChildSessionRun | undefined {
    const existing = this.store.authority.extensionRecord(
      'child_run',
      childRunId,
    );
    if (existing === undefined) return undefined;
    const record = parseChildRun(existing.record);
    return isChildSessionRun(record) ? record : undefined;
  }

  /** The last committed acceptance of one child run, parsed. （1 つの子実行について最後にコミットされた受理レコードをパースしたもの） */
  acceptance(childRunId: string): ChildAcceptance | undefined {
    const existing = this.store.authority.extensionRecord(
      'child_acceptance',
      childRunId,
    );
    return existing ? parseChildAcceptance(existing.record) : undefined;
  }

  /**
   * Every child Session run one owner scope launched, ended or not. The
   * quotas count child Sessions, so both child Session kinds count.
   *
   * 日本語
   * 1 つの所有者スコープが起動したすべての子 Session 実行（終了の有無を問わない）。
   * 上限（quota）は子 Session 単位で数えるため、両方の種別が数に入る。
   *
   * 【補足】chains（HostedChildChains）が渡されればそのキャッシュ済み一覧を使い、
   * 無ければ権威ストアから child_run ドメインを全件読み直す。
   */
  launchedChildRunsOf(
    ownerScopeId: string,
    chains?: HostedChildChains,
  ): readonly ChildSessionRun[] {
    const runs =
      chains?.runs() ??
      this.store.authority
        .extensionRecordsInDomain('child_run')
        .map((entry) => parseChildRun(entry.record))
        .filter(isChildSessionRun);
    return runs.filter((record) => record.ownerScopeId === ownerScopeId);
  }

  /** The non-terminal child Session runs of one owner scope. （1 つの所有者スコープの、終端状態でない子 Session 実行） */
  activeChildRunsOf(
    ownerScopeId: string,
    chains?: HostedChildChains,
  ): readonly ChildSessionRun[] {
    return this.launchedChildRunsOf(ownerScopeId, chains).filter(
      (record) =>
        !isTerminalRunState(record.run.state) &&
        // #14387: a recovery-blocked run is parked — evidence of an
        // unwitnessed execution, never live work — so it does not hold a
        // launch-admission slot (matching the relay's hasLiveTurn gate).
        // （#14387: recovery_blocked の実行は駐車状態 — 確認されていない実行の痕跡であって
        // 稼働中の作業ではない — なので、起動受け付けの枠を占有しない（リレーの
        // hasLiveTurn ゲートと一致させる）。）
        record.run.state !== 'recovery_blocked',
    );
  }

  /** The task id a launch answered for one child run. （起動時に 1 つの子実行に対して返したタスク ID） */
  taskIdOf(childRunId: string): string {
    return managedChildTaskId(this.key.sessionId, childRunId);
  }

  /** The child agent run one task id names, of any chain generation. （タスク ID が指す子エージェント実行。チェーンのどの世代でもよい） */
  runForTask(
    taskId: string,
    chains?: HostedChildChains,
  ): ChildAgentRun | undefined {
    const runs =
      chains?.runs() ??
      this.store.authority
        .extensionRecordsInDomain('child_run')
        .map((entry) => parseChildRun(entry.record));
    for (const record of runs) {
      if (
        record.kind === 'child_agent' &&
        this.taskIdOf(record.childRunId) === taskId
      ) {
        return record;
      }
    }
    return undefined;
  }

  /**
   * The newest run of a continuation chain. A continuation proven never to
   * have started left its predecessor untouched (H4d-a decision 9), so the
   * chain's head stays at the predecessor until another one starts.
   *
   * 日本語
   * 継続（continuation）チェーンの最新の実行。一度も開始しなかったと証明された継続は
   * 先行実行に手を触れずに残す（H4d-a 決定 9）ので、別の継続が開始するまでチェーンの
   * 先頭は先行実行のままである。
   *
   * 【補足】子エージェントへのメッセージは「最初の実行 → 継続 1 → 継続 2 …」というチェーンを
   * 作る。メッセージの送り先はこのチェーンの先頭（最新の実行）になる。
   */
  chainHead(
    run: ChildAgentRun,
    chains: HostedChildChains = new HostedChildChains(
      this.store.authority.extensionRecordsInDomain('child_run'),
    ),
  ): ChildAgentRun {
    // One definition of the head serves this routing and H4e-b2's member
    // views alike. A chain starts at a committed run and the authority
    // keeps a continuation's kind, so its head is a child agent run.
    // （先頭の定義を 1 つにして、このルーティングと H4e-b2 のメンバー表示の両方で使う。
    // チェーンはコミット済みの実行から始まり、権威は継続の種別を保つので、先頭は必ず
    // 子エージェント実行である。）
    const head = chains.head(run.childRunId);
    const record = head && this.record(head.childRunId);
    if (record === undefined)
      throw new Error(`Child run ${run.childRunId} has no chain head.`);
    if (record.kind !== 'child_agent')
      throw new Error(
        `Child run ${run.childRunId} chains back to a workflow run.`,
      );
    return record;
  }

  /** Every message this Session sent to one child run, in any state. （この Session が 1 つの子実行へ送ったすべてのメッセージ。状態は問わない） */
  messagesTo(childRunId: string): readonly SessionMessage[] {
    return this.store.authority
      .extensionRecordsInDomain('session_message')
      .map((entry) => parseSessionMessage(entry.record))
      .filter(
        (message) =>
          message.direction === 'outbound' &&
          message.route === 'to_child' &&
          message.childRunId === childRunId,
      );
  }

  /** The parent's messages to one child run that still owe their handover. （親から 1 つの子実行へのメッセージのうち、まだ引き渡しが済んでいないものの数） */
  undeliveredMessagesTo(childRunId: string): number {
    return this.messagesTo(childRunId).filter(isUndeliveredMessage).length;
  }

  /**
   * One step on this funnel's writes chain. The body must commit through
   * the store directly: a verb of this class inside it would wait on the
   * chain it runs in.
   *
   * 日本語
   * この funnel の書き込みチェーン上の 1 ステップ。本体（body）はストアを直接使って
   * コミットしなければならない: 本体の中でこのクラスの操作を呼ぶと、自分が実行されている
   * チェーンの完了を待つことになり、デッドロックする。
   */
  serialized<T>(body: () => Promise<T>): Promise<T> {
    return this.inWrites(body);
  }

  /**
   * H4d-b: `send_message` to a child task. The routing decision and its
   * commit share the writes chain with settlement, so a message either
   * opens before the run settles (and holds the settlement until its
   * handover) or finds the run ended: a completed run is continued as a
   * new run with the message as its first prompt, any other ending is a
   * named refusal. A re-driven call names the same message or the same
   * continuation again.
   *
   * 日本語
   * H4d-b: 子タスクへの `send_message`。ルーティングの判断とそのコミットは確定処理と
   * 同じ書き込みチェーンを共有するため、メッセージは「実行が確定する前に開かれる（そして
   * 引き渡しまで確定を保留させる）」か「実行が終了済みであることを見つける」かのどちらかになる。
   * 完了済みの実行は、そのメッセージを最初のプロンプトとする新しい実行として継続され、
   * それ以外の終わり方の場合は理由を明示した拒否になる。再実行された呼び出しは、
   * 同じメッセージまたは同じ継続を再び指し示す。
   *
   * 【補足】判定の流れ（すべて inWrites 内で直列に実行）:
   * 1. 同じ messageId がすでに送信済みならリプレイとして同じ経路を返す
   * 2. 同じ continuationRunId の継続がすでに起動済みならリプレイとして返す
   * 3. taskId から子実行を探す（ワークフローや未知の ID なら拒否）
   * 4. 未開始の継続は先行実行へさかのぼり、チームメンバーかどうかを判定する
   * 5. プラン承認の判断（planDecision）があれば、その有効性を検証
   * 6. 継続用の起動エンベロープを試しに作り、サイズ上限を確認
   * 7. チェーン先頭が実行中なら: 停止中/セッション終了中/スナップショット/送信上限を確認して
   *    session_message をコミット（kind='message'）
   * 8. 先頭が正常完了なら: チーム状態・起動受け付けを確認して継続を起動（kind='continuation'）
   * 9. それ以外の終了状態なら拒否
   */
  sendToChild(params: {
    readonly taskId: string;
    readonly text: string;
    readonly messageId: string;
    readonly continuationRunId: string;
    readonly executionCallId: string;
    readonly closing: boolean;
    /** #13753 I2: the host serves child Workspaces, which a continued
     * worktree run needs as its first launch did; absent means it does not.
     * （#13753 I2: ホストが子 Workspace を提供するか。継続される worktree 実行は最初の起動と
     * 同様にこれを必要とする。未指定は提供しないことを意味する。） */
    readonly childWorkspaces?: boolean;
    /** A plan decision can only launch a continuation, never send a message. （プランの判断は継続の起動のみ可能で、メッセージ送信にはならない） */
    readonly continuationOnly?: boolean;
    /** Run all continuation checks without publishing or committing. （保存やコミットをせずに、継続に関する全チェックだけを実行する） */
    readonly preflight?: boolean;
    readonly planDecision?: {
      readonly requestId: string;
      readonly decision: 'approved' | 'rejected';
      readonly childRunId: string;
    };
    /** #13753 I3: the host also serves snapshots, which a continued
     * snapshot run needs likewise.
     * （#13753 I3: ホストがスナップショットも提供するか。継続されるスナップショット実行も同様に必要とする。） */
    readonly childSnapshots?: boolean;
  }): Promise<ChildMessageRoute> {
    return this.inWrites(async () => {
      const content = Buffer.from(params.text, 'utf8');
      const sent = this.store.authority.extensionRecord(
        'session_message',
        params.messageId,
      );
      if (sent !== undefined && !params.continuationOnly && !params.preflight) {
        const message = parseSessionMessage(sent.record);
        if (
          message.direction !== 'outbound' ||
          message.route !== 'to_child' ||
          message.contentDigest !== sha256(content)
        ) {
          throw new ManagedSessionConflictError(
            `Session message ${params.messageId} was sent with different evidence.`,
          );
        }
        return this.routed(
          { kind: 'message', childRunId: message.childRunId },
          params.messageId,
        );
      }
      const continued = this.record(params.continuationRunId);
      if (continued !== undefined) {
        const envelope = decodeChildLaunchEnvelope(
          await this.store.resources.read(continued.inputRef),
        );
        // H4e-b2 decision 5: a member's continuation opens with its
        // preamble, whose presence follows the team and may have changed
        // since, so the committed instruction is read for its form.
        // （H4e-b2 決定 5: メンバーの継続はプリアンブルで始まる。その有無はチームに従い、
        // その後変わっている可能性があるので、コミット済みの指示を読んでその形で判定する。）
        if (
          continued.predecessorChildRunId === null ||
          !isSentInstruction(envelope.prompt, params.text)
        ) {
          throw new ManagedSessionConflictError(
            `Child run ${params.continuationRunId} was launched with different evidence.`,
          );
        }
        return this.routed({
          kind: 'continuation',
          childRunId: continued.childRunId,
          predecessorChildRunId: continued.predecessorChildRunId,
        });
      }
      const chains = new HostedChildChains(
        this.store.authority.extensionRecordsInDomain('child_run'),
      );
      const run = this.runForTask(params.taskId, chains);
      if (run === undefined) {
        // A workflow child's task id is a real task — the refusal says why
        // it takes no message instead of denying it exists.
        // （ワークフロー子のタスク ID は実在するタスクなので、存在を否定するのではなく、
        // なぜメッセージを受け取らないのかを拒否理由で説明する。）
        const workflow = this.store.authority
          .extensionRecordsInDomain('child_run')
          .map((entry) => parseChildRun(entry.record))
          .some(
            (record) =>
              record.kind === 'workflow' &&
              this.taskIdOf(record.childRunId) === params.taskId,
          );
        return {
          kind: 'refused',
          reason: workflow
            ? `Task ${params.taskId} is a workflow child, which takes no messages in this profile; read its task surface instead.`
            : `No child agent task ${params.taskId} was launched by this Session.`,
        };
      }
      // A continuation that never started is no head and left its
      // predecessor untouched (H4d-a decision 9), so its task id routes
      // from that predecessor: an answer that named it must still reach
      // the chain, never read as an ended child.
      // （一度も開始しなかった継続は先頭ではなく、先行実行に手を触れていない（H4d-a 決定 9）。
      // したがってそのタスク ID は先行実行からルーティングする: その ID を返した応答も
      // チェーンに届かなければならず、終了した子として扱ってはならない。）
      let from = run;
      while (
        from.run.execution === 'not_started_proven' &&
        from.predecessorChildRunId !== null
      ) {
        const predecessor = this.record(from.predecessorChildRunId);
        if (predecessor === undefined || predecessor.kind !== 'child_agent')
          break;
        from = predecessor;
      }
      // H4e-b2 decision 2: a run of an open team member's chain is that
      // member, and every continuation of it opens its instruction with
      // the member preamble (decision 5).
      // （H4e-b2 決定 2: 開いているチームメンバーのチェーン上の実行はそのメンバーであり、
      // その継続はすべてメンバー用プリアンブルで指示を始める（決定 5）。）
      const member = hostedOpenTeamChainMember(
        this.store.authority.extensionRecordsInDomain('team_state'),
        chains,
        from.childRunId,
      );
      const planDecision = params.planDecision;
      // 【補足】プラン承認の判断を届ける場合: 対象がアクティブなチームの該当メンバーで、
      // プランが待機中（preflight 時）または判断内容が一致し、かつそれが最新のプランであることを確認する。
      if (planDecision !== undefined) {
        const stored = this.store.authority.extensionRecord(
          'team_plan',
          planDecision.requestId,
        );
        const plan =
          stored === undefined ? undefined : parseTeamPlan(stored.record);
        if (
          member === undefined ||
          member.team.lifecycle !== 'active' ||
          plan?.teamId !== member.team.teamId ||
          plan.member !== member.name ||
          (params.preflight
            ? plan.run.state !== 'waiting'
            : plan.decision !== planDecision.decision)
        ) {
          return {
            kind: 'refused',
            reason:
              'The plan decision no longer belongs to an eligible active member.',
          };
        }
        if (
          this.store.authority
            .extensionRecordsInDomain('team_plan')
            .some((entry) => {
              const other = parseTeamPlan(entry.record);
              return (
                other.teamId === plan.teamId &&
                other.member === plan.member &&
                other.planRevision > plan.planRevision
              );
            })
        )
          return {
            kind: 'refused',
            reason: 'Only the newest plan may continue the member.',
          };
      }
      const instruction =
        member === undefined
          ? params.text
          : // H4e-b3 decision 9: plan mode follows the roster entry until an
            // approved plan of this member exists; team_plan stays disabled
            // here, so the read only ever sees a b3d journal's records.
            // （H4e-b3 決定 9: このメンバーの承認済みプランが存在するまで、プランモードは名簿の
            // 設定に従う。ここでは team_plan は無効のままなので、読み取りで見えるのは
            // b3d ジャーナルのレコードだけである。）
            teamMemberPreamble(
              {
                name: member.name,
                teamName: member.team.name,
              },
              !(params.preflight && planDecision?.decision === 'approved') &&
                memberPlanModeRequired(
                  member.team,
                  this.store.authority.extensionRecordsInDomain('team_plan'),
                  member.name,
                ),
            ) + params.text;
      // The bound is the smaller carrier: the continuation's launch
      // envelope, built from the chain's own description and definition,
      // which no later state changes — so a running and a completed task
      // answer the same text alike.
      // （上限はより小さい運搬手段で決まる: チェーン自身の説明と定義から作る継続の起動
      // エンベロープであり、これは後の状態変化で変わらない — したがって実行中のタスクにも
      // 完了済みのタスクにも、同じテキストなら同じ結果を返す。）
      const launch = decodeChildLaunchEnvelope(
        await this.store.resources.read(run.inputRef),
      );
      let envelope: Buffer;
      try {
        envelope = encodeChildLaunchEnvelope({
          description: launch.description,
          prompt: instruction,
          definition: launch.definition,
        });
      } catch (cause) {
        if (!(cause instanceof ManagedSessionRecordError)) throw cause;
        return {
          kind: 'refused',
          reason:
            member === undefined
              ? `Message exceeds what a child task can carry (byte_limit): keep it under ${MANAGED_CHILD_LIMITS.maxEnvelopeBytes} bytes with its launch description.`
              : `Message exceeds what a child task can carry (byte_limit): keep it under ${MANAGED_CHILD_LIMITS.maxEnvelopeBytes} bytes together with its launch description and the member preamble every continuation of "${member.name}" carries.`,
        };
      }
      const head = this.chainHead(from, chains);
      if (
        planDecision !== undefined &&
        head.childRunId !== planDecision.childRunId
      ) {
        return {
          kind: 'refused',
          reason:
            'The member head changed before the decision could be delivered.',
        };
      }
      const headTask = this.taskIdOf(head.childRunId);
      // H4e-b2 decision 3: a member's refusal names the member.
      // （H4e-b2 決定 3: メンバーに関する拒否ではメンバー名を挙げる。）
      const subject =
        member === undefined
          ? `Child agent task ${headTask}`
          : `Member "${member.name}" (task ${headTask})`;
      // 【補足】ここから先頭（head）が実行中の場合の分岐: メッセージとして直接届ける。
      if (!isTerminalRunState(head.run.state)) {
        if (params.continuationOnly || params.preflight) {
          return {
            kind: 'refused',
            reason: `Decide after ${subject}'s run settles.`,
          };
        }
        if (head.stopRequested) {
          return {
            kind: 'refused',
            reason:
              member === undefined
                ? `${subject} is being stopped and cannot receive messages.`
                : head.predecessorChildRunId !== null &&
                    head.childSessionId === null
                  ? // Stopped before it attached, it may end without
                    // starting, which hands the member back to its
                    // predecessor.
                    // （attach 前に停止された場合、開始せずに終わる可能性があり、
                    // その場合メンバーは先行実行に戻る。）
                    `Member "${member.name}" is being stopped before its latest continuation started and cannot receive messages now. If that continuation ends without starting, the member takes messages again: check task_list once it settles.`
                  : `Member "${member.name}" is being stopped and cannot receive messages.`,
          };
        }
        if (params.closing) {
          return {
            kind: 'refused',
            reason: 'This Session is closing and sends no more messages.',
          };
        }
        // #13753 I3: a snapshot child has no message lane, so nothing may
        // be committed that it could never receive; once it completes, a
        // message continues it as a new snapshot run. It sits below the
        // closing arm because a closing Session admits no continuation.
        // （#13753 I3: スナップショット子にはメッセージレーンが無いので、決して受け取れない
        // ものをコミットしてはならない。完了後であれば、メッセージは新しいスナップショット実行
        // として継続させる。終了中の Session は継続を受け付けないため、この分岐は closing の
        // 分岐より後に置いている。）
        if (head.workspaceMode === 'snapshot') {
          return {
            kind: 'refused',
            reason: `${subject} is a read-only snapshot and takes no messages while it runs. Wait for its result; a message sent after it completes continues it as a new snapshot.`,
          };
        }
        // 【補足】実行あたりの送信総数（maxPerRun）と、未配達の同時保留数（maxInFlightPerRun）の
        // 2 種類の上限を確認してから、本文を保存し session_message をコミットする。
        const sentBefore = this.messagesTo(head.childRunId);
        const limits = MANAGED_SESSION_MESSAGE_RUNTIME_LIMITS;
        if (sentBefore.length >= limits.maxPerRun) {
          return {
            kind: 'refused',
            reason: `${subject} has received its ${limits.maxPerRun} messages (budget_exhausted).`,
          };
        }
        if (
          sentBefore.filter(isUndeliveredMessage).length >=
          limits.maxInFlightPerRun
        ) {
          return {
            kind: 'refused',
            reason: `${subject} has ${limits.maxInFlightPerRun} messages still on their way to it (count_limit); wait for them to arrive.`,
          };
        }
        const contentRef = await this.store.resources.publish(
          'managed-message-content',
          content,
        );
        const body = outboundMessageBody({
          messageId: params.messageId,
          route: 'to_child',
          childRunId: head.childRunId,
          senderSessionId: this.key.sessionId,
          contentRef,
          executionCallId: params.executionCallId,
        });
        await this.store.authority.commitExtensionRecord(
          {
            operation: 'sendSessionMessage',
            commandId: `${params.messageId}:1`,
            sessionKey: this.key,
            contentDigest: digest(body),
          },
          { domain: 'session_message', record: body },
          TRUSTED,
        );
        return this.routed(
          { kind: 'message', childRunId: head.childRunId },
          params.messageId,
          chains,
        );
      }
      if (head.stopReason !== 'completed' || head.stopRequested) {
        // A member is relaunched under a new name: a plain agent launch
        // would not join the team.
        // （メンバーは新しい名前で再起動する: 普通のエージェント起動ではチームに参加しない。）
        return {
          kind: 'refused',
          reason:
            member === undefined
              ? `${subject} ended (${head.run.state}: ${head.stopReason ?? 'unknown'}) and cannot receive messages; launch a new agent instead.`
              : head.stopReason === 'completed'
                ? `Member "${member.name}" completed after a stop was requested and cannot receive messages; for more work, launch a new member under a new name.`
                : `Member "${member.name}" ended (${head.run.state}: ${head.stopReason ?? 'unknown'}) and cannot receive messages; for more work, launch a new member under a new name.`,
        };
      }
      // H4e-b2 decision 2: a member of an active team is continued like
      // any child, and the roster follows its chain. A closing team admits
      // no new work while it drains (H4e-a decision 8); once its team is
      // deleted, a former member continues as a plain child.
      // （H4e-b2 決定 2: アクティブなチームのメンバーは他の子と同様に継続され、名簿はその
      // チェーンに追従する。終了処理中のチームは排出（drain）の間、新しい作業を受け付けない
      // （H4e-a 決定 8）。チームが削除された後は、元メンバーは普通の子として継続する。）
      if (member !== undefined && member.team.lifecycle !== 'active') {
        return {
          kind: 'refused',
          reason: `Member "${member.name}" (task ${headTask}) belongs to team "${member.team.name}", which is closing and takes no new work. Finish it with team_delete.`,
        };
      }
      // A continuation is a launch: it owes the launch admission (H4d-a
      // decision 9), which neither the authority nor the store checks.
      // （継続は起動の一種であり、起動受け付けの判定を受けなければならない（H4d-a 決定 9）。
      // これは権威もストアも検査しないので、ここで行う。）
      const admission = childLaunchAdmission({
        workspaceMode: head.workspaceMode,
        childWorkspaces: params.childWorkspaces === true,
        childSnapshots: params.childSnapshots === true,
        sameDefinition: true,
        closing: params.closing,
        activeInScope: this.activeChildRunsOf(head.ownerScopeId, chains).length,
        launchedInScope: this.launchedChildRunsOf(head.ownerScopeId, chains)
          .length,
        envelopeBytes: envelope.byteLength,
      });
      if (!admission.admitted) {
        return {
          kind: 'refused',
          reason:
            member === undefined
              ? `Hosted child agent refused to continue task ${headTask} (${admission.reason}).`
              : `Hosted child agent refused to continue member "${member.name}" (task ${headTask}) (${admission.reason}).`,
        };
      }
      if (params.preflight) {
        return this.routed(
          {
            kind: 'continuation',
            childRunId: head.childRunId,
            predecessorChildRunId: head.childRunId,
          },
          undefined,
          chains,
        );
      }
      // 【補足】継続の起動: エンベロープを保存し、先頭の実行を先行実行とする新しい child_run を
      // continuationRunId をコマンド ID としてコミットする（再実行しても二重起動しない）。
      const inputRef = await this.store.resources.publish(
        'managed-input',
        envelope,
      );
      const body = childContinuationBody(head, {
        childRunId: params.continuationRunId,
        completion: 'sent',
        inputRef,
        executionCallId: params.executionCallId,
      });
      await this.store.authority.commitExtensionRecord(
        {
          operation: 'continueChildRun',
          commandId: params.continuationRunId,
          sessionKey: this.key,
          contentDigest: digest(body),
        },
        { domain: 'child_run', record: body },
        TRUSTED,
      );
      chains.add(body);
      return this.routed(
        {
          kind: 'continuation',
          childRunId: params.continuationRunId,
          predecessorChildRunId: head.childRunId,
        },
        undefined,
        chains,
      );
    });
  }

  /** A committed route with what its answer must tell (H4e-b2). （コミット済みの経路と、その応答が伝えるべき内容（H4e-b2）） */
  // 【補足】ジェネリクス `Route extends {...}` は「kind と childRunId を持つ任意の型」を受け取り、
  // 戻り値ではその具体的な型を保ったまま HostedRouteDetails を合成する（Java の境界付き型パラメーターに相当）。
  private routed<
    Route extends {
      readonly kind: 'message' | 'continuation';
      readonly childRunId: string;
    },
  >(
    route: Route,
    messageId?: string,
    chains?: HostedChildChains,
  ): Route & HostedRouteDetails {
    return {
      ...route,
      ...hostedRouteDetails(this.store.authority, route, messageId, chains),
    };
  }

  /**
   * H4e-b3 decision 8 (b3c): the running-only send of one member message,
   * executed on the lead's funnels for one roster position of its open
   * team. The head check and the commit ride this one writes chain, so
   * the recipient's state cannot change between them. The send never
   * routes to a continuation and never spends H4b's active cap or H4c's
   * launch budget: a finished, ended or stopping head is not reached.
   * Member messages share H4d-b's 8 in flight and 64 per run on the head
   * with the lead's own, capped to 4 in flight and 16 in all. A re-driven
   * send names the same `msgc_` id with the same content and is answered
   * sent, so nothing is sent twice.
   *
   * 日本語
   * H4e-b3 決定 8（b3c）: メンバー間メッセージを「実行中の相手にだけ」送る処理。リーダーの
   * funnel 上で、開いているチームの名簿の 1 ポジションに対して実行される。先頭の確認と
   * コミットはこの 1 本の書き込みチェーン上で行われるので、その間に受信者の状態は変わらない。
   * この送信は継続へはルーティングせず、H4b の同時実行上限も H4c の起動予算も消費しない:
   * 完了・終了・停止中の先頭には届かない。メンバー間メッセージは、先頭に対する H4d-b の
   * 「同時保留 8 件・実行あたり 64 件」の枠をリーダー自身のメッセージと共有し、さらに
   * 同時保留 4 件・合計 16 件に制限される。再実行された送信は同じ内容の同じ `msgc_` ID を
   * 指すので「送信済み」と応答され、二重送信は起きない。
   *
   * 【補足】戻り値は送信済み（sent）か、届かなかった理由（notReached.reason）のどちらか。
   */
  sendToRunningMember(params: {
    /** The roster entry's run: the launch the recipient's chain started from. （名簿エントリの実行: 受信者のチェーンの起点となった起動） */
    readonly rootChildRunId: string;
    readonly content: Buffer;
    readonly messageId: string;
    /** The `member_message` command that sends it. （これを送信する `member_message` コマンド） */
    readonly executionCallId: string;
  }): Promise<
    | { readonly kind: 'sent' }
    | {
        readonly kind: 'notReached';
        readonly reason:
          | 'finished'
          | 'ended'
          | 'stopping'
          | 'budget_exhausted'
          | 'count_limit'
          | 'member_budget'
          | 'member_count_limit'
          | 'completed_after_stop';
      }
  > {
    return this.inWrites(async () => {
      const sent = this.store.authority.extensionRecord(
        'session_message',
        params.messageId,
      );
      if (sent !== undefined) {
        const message = parseSessionMessage(sent.record);
        if (
          message.direction === 'outbound' &&
          message.route === 'to_child' &&
          message.contentDigest === sha256(params.content)
        ) {
          return { kind: 'sent' };
        }
        throw new ManagedSessionConflictError(
          `Session message ${params.messageId} was sent with different evidence.`,
        );
      }
      const chains = new HostedChildChains(
        this.store.authority.extensionRecordsInDomain('child_run'),
      );
      const view = hostedMemberView(chains, params.rootChildRunId);
      const head = view.head;
      if (
        head === undefined ||
        view.state === 'failed' ||
        view.state === 'cancelled'
      ) {
        return { kind: 'notReached', reason: 'ended' };
      }
      // R1-3: a completed head that was stopped before completing is not
      // the `finished` case — the leader cannot continue it either.
      // （R1-3: 完了前に停止要求された上で完了した先頭は `finished` のケースではない —
      // リーダーもそれを継続できない。）
      if (view.stopRequestedCompletion) {
        return { kind: 'notReached', reason: 'completed_after_stop' };
      }
      if (view.state === 'completed') {
        return { kind: 'notReached', reason: 'finished' };
      }
      if (view.stopping) {
        return { kind: 'notReached', reason: 'stopping' };
      }
      const sentBefore = this.messagesTo(head.childRunId);
      const limits = MANAGED_SESSION_MESSAGE_RUNTIME_LIMITS;
      if (sentBefore.length >= limits.maxPerRun) {
        return { kind: 'notReached', reason: 'budget_exhausted' };
      }
      if (
        sentBefore.filter(isUndeliveredMessage).length >=
        limits.maxInFlightPerRun
      ) {
        return { kind: 'notReached', reason: 'count_limit' };
      }
      // 【補足】メンバー間メッセージは ID の接頭辞（MEMBER_MESSAGE_ID_PREFIX）で識別し、
      // 共通上限に加えてメンバー専用の上限も適用する。
      const memberSent = sentBefore.filter((message) =>
        message.messageId.startsWith(MEMBER_MESSAGE_ID_PREFIX),
      );
      if (memberSent.length >= HOSTED_MEMBER_MESSAGE_PER_RUN) {
        return { kind: 'notReached', reason: 'member_budget' };
      }
      if (
        memberSent.filter(isUndeliveredMessage).length >=
        HOSTED_MEMBER_MESSAGE_IN_FLIGHT
      ) {
        return { kind: 'notReached', reason: 'member_count_limit' };
      }
      const contentRef = await this.store.resources.publish(
        'managed-message-content',
        params.content,
      );
      const body = outboundMessageBody({
        messageId: params.messageId,
        route: 'to_child',
        childRunId: head.childRunId,
        senderSessionId: this.key.sessionId,
        contentRef,
        executionCallId: params.executionCallId,
      });
      await this.store.authority.commitExtensionRecord(
        {
          operation: 'sendSessionMessage',
          commandId: `${params.messageId}:1`,
          sessionKey: this.key,
          contentDigest: digest(body),
        },
        { domain: 'session_message', record: body },
        TRUSTED,
      );
      return { kind: 'sent' };
    });
  }

  /**
   * Revision 1 (`startChildRun`): the launch intent, before any physical
   * side effect. The retried launch returns its opening command, so the
   * creation idempotency the control plane derives from this record can
   * never diverge from it.
   *
   * 日本語
   * リビジョン 1（`startChildRun`）: 物理的な副作用の前に記録する起動の意図。再試行された
   * 起動は最初のコマンドを返すので、コントロールプレーンがこのレコードから導出する作成時の
   * 冪等性がこれと食い違うことはない。
   *
   * 【補足】リプレイ時は保存済みエンベロープと照合し（matches）、一致すれば保存済みの
   * エンベロープを返す。呼び出し元は hosted-workspace-tool-turn.ts（agent ツールの起動処理）で、
   * 戻り値の inputRef を後続処理の routeRef として使う。
   */
  async admit(
    params: ChildAgentLaunchParams & {
      /**
       * H4e-b2 decision 5: the prompt the model sent, when `prompt` opens
       * with a member preamble. A replay accepts a committed prompt that is
       * the sent one alone or behind one well-formed preamble block, since
       * whether the launch carries one follows a team that may have changed
       * since, and goes on with the committed envelope as it is.
       *
       * 日本語
       * H4e-b2 決定 5: `prompt` がメンバー用プリアンブルで始まる場合の、モデルが送った元の
       * プロンプト。リプレイでは、コミット済みのプロンプトが「送られたものそのもの」か
       * 「整形式のプリアンブル 1 ブロックの後ろに送られたものが続く」形であれば受け入れる。
       * 起動にプリアンブルが付くかどうかはその後変わりうるチームに依存するためであり、
       * 受け入れた後はコミット済みのエンベロープをそのまま使って処理を続ける。
       */
      readonly sentPrompt?: string;
    },
  ): Promise<{
    readonly inputRef: ManagedSessionDurableRef;
    readonly envelope: ChildLaunchEnvelope;
  }> {
    const envelope: ChildLaunchEnvelope = {
      description: params.description,
      prompt: params.prompt,
      definition: params.definition,
      ...(params.publicLaunch ? { publicLaunch: params.publicLaunch } : {}),
    };
    const replay = await this.admitLaunch(params, {
      bytes: () => encodeChildLaunchEnvelope(envelope),
      matches: (committedBytes) => {
        const committed = decodeChildLaunchEnvelope(committedBytes);
        const sentPrompt = params.sentPrompt ?? params.prompt;
        return (
          committed.description === params.description &&
          isDeepStrictEqual(committed.definition, params.definition) &&
          committed.publicLaunch?.sourcePromptId ===
            params.publicLaunch?.sourcePromptId &&
          (committed.prompt === params.prompt ||
            isSentInstruction(committed.prompt, sentPrompt))
        );
      },
      build: (inputRef) =>
        childLaunchBody({
          childRunId: params.childRunId,
          ownerScopeId: params.ownerScopeId,
          rootSessionId: params.rootSessionId,
          completion: params.completion,
          inputRef,
          workspaceMode: params.workspaceMode,
          workingDirectory: params.workingDirectory,
          executionCallId: params.executionCallId,
          definition: params.definition,
        }),
    });
    return replay.committedBytes === undefined
      ? { inputRef: replay.inputRef, envelope }
      : {
          inputRef: replay.inputRef,
          envelope: decodeChildLaunchEnvelope(replay.committedBytes),
        };
  }

  /**
   * Revision 1 of a `workflow` launch (#13803 K1): same discipline as
   * {@link admit}, with the workflow envelope and the pin opening the chain.
   *
   * 日本語
   * `workflow` 起動のリビジョン 1（#13803 K1）: {@link admit} と同じ規律で、ワークフロー用
   * エンベロープとピンがチェーンの起点になる。ワークフローの workspaceMode は常に 'shared'。
   */
  async admitWorkflow(params: WorkflowLaunchParams): Promise<{
    readonly inputRef: ManagedSessionDurableRef;
    readonly envelope: WorkflowLaunchEnvelope;
  }> {
    const envelope: WorkflowLaunchEnvelope = {
      definition: params.definition,
      script: params.script,
      args: params.args ?? null,
    };
    const { inputRef } = await this.admitLaunch(
      { ...params, workspaceMode: 'shared' as const },
      {
        bytes: () => encodeWorkflowLaunchEnvelope(envelope),
        build: (inputRef) =>
          workflowLaunchBody({
            childRunId: params.childRunId,
            ownerScopeId: params.ownerScopeId,
            rootSessionId: params.rootSessionId,
            completion: params.completion,
            inputRef,
            workingDirectory: params.workingDirectory,
            executionCallId: params.executionCallId,
            definition: params.definition,
          }),
      },
    );
    return { inputRef, envelope };
  }

  /** A restated launch names the same record. The shared launch path of
   * both kinds — publish, commit, replay by matching evidence (byte
   * identity, or the sent-instruction reading a restated child launch
   * tolerates): anything else conflicts, never a second chain.
   * （言い直された起動は同じレコードを指す。両種別に共通の起動経路 — 保存、コミット、
   * 証拠の一致によるリプレイ（バイト列の同一性、または言い直された子の起動が許容する
   * 「送られた指示」としての読み方）。それ以外は競合とし、2 本目のチェーンは決して作らない。） */
  private async admitLaunch(
    params: {
      readonly childRunId: string;
      readonly ownerScopeId: string;
      readonly rootSessionId: string;
      readonly completion: ChildCompletion;
      readonly definition: DefinitionPin;
      readonly workspaceMode: ChildWorkspaceMode;
      readonly workingDirectory: string;
      readonly executionCallId: string;
    },
    prepared: {
      /** Encoded only where a fresh launch publishes them (or the default
       * matcher compares them): a replay restating a launch whose encoding
       * would now pass the envelope bound still names its committed record
       * (#13858 R3-4).
       * （新規起動で保存するとき（または既定の照合関数が比較するとき）だけエンコードする。
       * 現在のエンコードではエンベロープ上限を超えるような起動の言い直しでも、
       * コミット済みのレコードを指し示せるようにするため（#13858 R3-4）。）
       * 【補足】そのため bytes は値ではなく遅延評価の関数（() => Buffer）になっている。 */
      readonly bytes: () => Buffer;
      readonly build: (inputRef: ManagedSessionDurableRef) => ChildSessionRun;
      readonly matches?: (committedBytes: Buffer) => boolean;
    },
  ): Promise<{
    readonly inputRef: ManagedSessionDurableRef;
    readonly committedBytes?: Buffer;
  }> {
    const existing = this.record(params.childRunId);
    if (existing !== undefined) {
      const committedBytes = await this.store.resources.read(existing.inputRef);
      const matches =
        prepared.matches ??
        ((candidate: Buffer) => isDeepStrictEqual(candidate, prepared.bytes()));
      const sameEvidence =
        existing.ownerScopeId === params.ownerScopeId &&
        existing.rootSessionId === params.rootSessionId &&
        existing.completion === params.completion &&
        existing.workspaceMode === params.workspaceMode &&
        existing.workingDirectory === params.workingDirectory &&
        existing.run.executionCallId === params.executionCallId &&
        isDeepStrictEqual(existing.run.definition, params.definition) &&
        matches(committedBytes);
      if (!sameEvidence) {
        throw new ManagedSessionConflictError(
          `Child run ${params.childRunId} was launched with different evidence.`,
        );
      }
      return { inputRef: existing.inputRef, committedBytes };
    }
    const inputRef = await this.store.resources.publish(
      'managed-input',
      prepared.bytes(),
    );
    await this.commit(
      params.childRunId,
      prepared.build(inputRef),
      params.childRunId,
      'startChildRun',
    );
    return { inputRef };
  }

  /**
   * The control plane admitted the idempotent creation. Step-aware against
   * relays that restate finished work: an identical restatement is a no-op,
   * anything else conflicts instead of rewriting history.
   *
   * 日本語
   * コントロールプレーンが冪等な作成を受け付けた。完了済みの作業を言い直すリレーに対して
   * ステップを意識して振る舞う: 同一の言い直しは no-op、それ以外は履歴を書き換えずに競合とする。
   */
  dispatchStarted(
    childRunId: string,
    params: {
      readonly dispatchId: string;
      readonly runtime: {
        readonly runtimeBindingId: string;
        readonly generation: string;
      };
    },
  ): Promise<void> {
    return this.revise(childRunId, (previous) => {
      if (previous.run.execution !== 'intent') {
        if (
          previous.run.dispatchId === params.dispatchId &&
          isDeepStrictEqual(previous.run.runtime, params.runtime)
        ) {
          return previous;
        }
        throw new ManagedSessionConflictError(
          `Child run ${childRunId} was already dispatched differently.`,
        );
      }
      return childDispatchBody(previous, params);
    });
  }

  /** The child Session's Harness is confirmed live, once and identically. （子 Session のハーネスが稼働中であることを、一度だけ・同一内容で確認した） */
  attach(childRunId: string, childSessionId: string): Promise<void> {
    return this.revise(childRunId, (previous) => {
      if (previous.childSessionId !== null) {
        if (previous.childSessionId === childSessionId) return previous;
        throw new ManagedSessionConflictError(
          `Child run ${childRunId} is already attached to another Session.`,
        );
      }
      return childAttachBody(previous, { childSessionId });
    });
  }

  /**
   * `commitChildResult`: the unique logical terminal result. The parent's
   * copies are published before the settling revision may name them; a
   * result beyond the copy bound is refused here, before any commit.
   *
   * 日本語
   * `commitChildResult`: 論理的に一意な終端結果。親側のコピーは、確定リビジョンがそれを
   * 名指しする前に保存される。コピー上限を超える結果は、コミット前にここで拒否される。
   *
   * 【補足】戻り値は保存した結果（resultRef）の参照。リプレイ時は保存済みの結果・受領証と
   * バイト単位で一致すれば既存の参照を返し、異なれば競合エラーにする。
   */
  async settleCompleted(
    childRunId: string,
    params: {
      readonly result: Buffer;
      readonly receipt: Buffer;
      /** The parent's messages to this run the caller saw before choosing
       * the result; a later one holds the settlement (H4d-b).
       * （呼び出し側が結果を選ぶ前に把握していた、この実行への親からのメッセージ数。
       * それより後のメッセージがあれば確定は保留される（H4d-b）。） */
      readonly messageCount?: number;
    },
  ): Promise<ManagedSessionDurableRef> {
    if (params.result.byteLength > MANAGED_CHILD_LIMITS.maxResultBytes) {
      throw new ManagedSessionRecordError(
        `Child result exceeds ${MANAGED_CHILD_LIMITS.maxResultBytes} bytes (byte_limit).`,
      );
    }
    // A reply lost after the settling revision committed leaves the
    // already-published copies readable: the replay reuses them after
    // proving byte equality, instead of minting new resources and a
    // terminal revision the successor rule must refuse. The read, guard,
    // publications and the commit all queue into the one writes chain,
    // so a racing settle can never scan a half-committed chain.
    // （確定リビジョンのコミット後に応答が失われても、保存済みのコピーは読める状態で残る:
    // リプレイはバイトの同一性を確認したうえでそれらを再利用し、新しいリソースや、後続規則が
    // 拒否せざるを得ない終端リビジョンを作らない。読み取り・ガード・保存・コミットはすべて
    // 1 本の書き込みチェーンに並ぶので、競合する確定処理が半端にコミットされたチェーンを
    // 走査することはない。）
    // 【補足】this.writes を直接つないでいるが、やっていることは inWrites と同じ:
    // 戻り値（resultRef）は呼び出し元へ返し、チェーン側では成功・失敗のどちらも
    // undefined に変換して後続の書き込みを止めない。
    const write = this.writes.then(async () => {
      const existing = this.store.authority.extensionRecord(
        'child_run',
        childRunId,
      );
      if (existing === undefined) {
        throw new Error(`Child run ${childRunId} has no record to revise.`);
      }
      const previous = this.parseSessionRun(existing.record, childRunId);
      if (previous.resultRef != null && previous.terminalReceiptRef != null) {
        const committedResult = await this.store.resources.read(
          previous.resultRef,
        );
        const committedReceipt = await this.store.resources.read(
          previous.terminalReceiptRef,
        );
        if (
          committedResult.equals(params.result) &&
          committedReceipt.equals(params.receipt)
        ) {
          return previous.resultRef;
        }
        throw new ManagedSessionConflictError(
          `Child run ${childRunId} was already settled with a different result.`,
        );
      }
      this.assertSettlementSawEveryMessage(
        childRunId,
        params.messageCount ?? 0,
      );
      const resultRef = await this.store.resources.publish(
        'managed-child-result',
        params.result,
      );
      const terminalReceiptRef = await this.store.resources.publish(
        'managed-runtime-receipt',
        params.receipt,
      );
      const next = childSettleCompletedBody(previous, {
        resultRef,
        terminalReceiptRef,
      });
      await this.store.authority.commitExtensionRecord(
        {
          operation: 'commitChildRunRecord',
          commandId: `${childRunId}:${existing.revision + 1}`,
          sessionKey: this.key,
          contentDigest: digest(next),
        },
        { domain: 'child_run', record: next },
        TRUSTED,
      );
      return resultRef;
    });
    this.writes = write.then(
      () => undefined,
      () => undefined,
    );
    return write;
  }

  /** A proven failure; a pre-creation failure lands on not_started_proven. （証明された失敗。作成前の失敗は not_started_proven に着地する） */
  settleFailed(
    childRunId: string,
    params: {
      readonly stopReason: Extract<
        ChildAgentStopReason,
        'creation_failed' | 'child_failed' | 'quota_exceeded'
      >;
      readonly reason: ChildSessionRun['run']['reason'];
      readonly started: boolean;
      readonly childSessionId?: string;
      /** Present when the caller chose the failure from the child's newest
       * turn; a give-up never waits on a message.
       * （呼び出し側が子の最新 Turn から失敗と判断した場合にのみ指定する。
       * 諦め（give-up）による失敗はメッセージを待たない。） */
      readonly messageCount?: number;
    },
  ): Promise<void> {
    return this.revise(childRunId, (previous) => {
      if (
        params.messageCount !== undefined &&
        !isTerminalRunState(previous.run.state)
      ) {
        this.assertSettlementSawEveryMessage(childRunId, params.messageCount);
      }
      return childFailBody(previous, params);
    });
  }

  /**
   * #14387: the Harness generation running this child was lost and the
   * in-process execution's outcome stays unwitnessed (a workflow's
   * node:vm work leaves no witness on a new generation). The record
   * settles blocked — never re-executed, never failed as if observed. A
   * background (sent) child owes its parent the blocked line — it never
   * produces a result, so the notification rides this commit.
   *
   * 日本語
   * #14387: この子を実行していたハーネスの世代が失われ、プロセス内実行の結果は確認できない
   * ままになった（ワークフローの node:vm 上の作業は、新しい世代に痕跡を残さない）。
   * レコードは blocked として確定する — 再実行もせず、観測したかのように失敗扱いにもしない。
   * バックグラウンド（sent）の子は親に blocked の行を伝える義務がある — 結果を出すことは
   * ないので、通知はこのコミットに同乗させる。
   */
  settleRecoveryBlocked(
    childRunId: string,
    params: {
      readonly reason: ChildSessionRun['run']['reason'];
      readonly childSessionId?: string;
    },
  ): Promise<void> {
    return this.inWrites(async () => {
      const existing = this.store.authority.extensionRecord(
        'child_run',
        childRunId,
      );
      if (existing === undefined) {
        throw new Error(`Child run ${childRunId} has no record to revise.`);
      }
      const previous = this.parseSessionRun(existing.record, childRunId);
      const next = childRecoveryBlockedBody(previous, params);
      if (isDeepStrictEqual(previous, next)) return;
      // The line renders the blocked revision this commit lands, never
      // the running one it replaces (#14165 FG10d).
      // （通知の行は、置き換えられる実行中のリビジョンではなく、このコミットで記録される
      // blocked リビジョンを描画する（#14165 FG10d）。）
      const notification =
        previous.completion === 'sent' &&
        !(await this.cancelledLaunch(previous))
          ? await this.buildBlockedNotification(childRunId, next)
          : undefined;
      await this.store.authority.commitExtensionRecord(
        {
          operation: 'commitChildRunRecord',
          commandId: `${childRunId}:${existing.revision + 1}`,
          sessionKey: this.key,
          contentDigest: digest(next),
        },
        {
          domain: 'child_run',
          record: next,
          ...(notification === undefined ? {} : { input: notification }),
        },
        TRUSTED,
      );
    });
  }

  /** The blocked line for a background child, which never has a result. （結果を持たないバックグラウンド子のための blocked 通知） */
  // 【補足】ManagedSessionInputRequest は「親セッションへのモデル入力」として権威ストアに
  // 書き込まれ、親を起床（wakeReason: 'input'）させて新しい Turn でこの通知を読ませる。
  // inputId/turnId に `:blocked:notify` を付けるので、cancelledNotification() で識別できる。
  private async buildBlockedNotification(
    childRunId: string,
    child: ChildSessionRun,
  ): Promise<ManagedSessionInputRequest> {
    const inputId = `${childRunId}:blocked:notify`;
    const label = child.run.definition?.definitionId ?? child.childRunId;
    const text = [
      '<task-notification>',
      `<task-id>${escapeXml(this.taskIdOf(childRunId))}</task-id>`,
      `<kind>${child.kind}</kind>`,
      '<status>blocked</status>',
      `<summary>${childKindLabel(child.kind)} "${escapeXml(truncateNotificationLabel(label))}" recovery blocked (outcome unknown).</summary>`,
      '<result>',
      escapeXml(childRunEndedText(child)),
      '</result>',
      '</task-notification>',
    ].join('\n');
    return {
      inputId,
      turnId: inputId,
      source: child.kind,
      contentRef: await this.store.resources.publish(
        'managed-input',
        Buffer.from(JSON.stringify({ text }), 'utf8'),
      ),
      deadline: null,
      admissionRef: await this.store.resources.publish(
        'managed-admission',
        Buffer.from('{}', 'utf8'),
      ),
      wakeReason: 'input',
    };
  }

  /** A stop was requested of the owner; set once, never cleared. （所有者に停止が要求された。一度設定したら解除しない） */
  requestStop(
    childRunId: string,
    /**
     * H4e-b3 b3a: evidence identifying the tool call that requested this
     * stop, so an interrupted turn's recovery tells "my caller committed
     * it" from someone else's. The default keeps the revision-shaped id
     * the user-facing cancel paths use.
     *
     * 日本語
     * H4e-b3 b3a: この停止を要求したツール呼び出しを識別する証拠。中断された Turn の復旧時に、
     * 「自分の呼び出しがコミットした」のか他者によるものかを区別できるようにする。
     * 既定値では、ユーザー向けキャンセル経路が使うリビジョン形式の ID のままとなる。
     */
    evidence?: { readonly operation: string; readonly commandId: string },
  ): Promise<void> {
    return this.revise(
      childRunId,
      (previous) => childStopRequestedBody(previous),
      evidence,
    );
  }

  /** `cancelChildRun`/`closeChildScope`: the request was honored. （`cancelChildRun`/`closeChildScope`: 要求が実行された） */
  settleCancelled(
    childRunId: string,
    params: { readonly started: boolean; readonly childSessionId?: string },
  ): Promise<void> {
    return this.revise(childRunId, (previous) =>
      childCancelBody(previous, params),
    );
  }

  /**
   * `acceptChildResult`: the acceptance receipt. On the sent arm the same
   * transaction carries the notification input and the wake the authority
   * generates for it; on the tool arm the acceptance commits alone, and the
   * tool result folds the accepted delivery step into its own commit.
   *
   * 日本語
   * `acceptChildResult`: 受理の受領証。sent 側（バックグラウンド完了）では、同じ
   * トランザクションが通知入力と、権威がそのために生成する起床（wake）を運ぶ。
   * tool 側（フォアグラウンド待機）では受理だけを単独でコミットし、ツール結果が
   * 受理済みの配信ステップを自身のコミットに取り込む。
   */
  async accept(
    childRunId: string,
    params: { readonly notification?: { readonly description: string } } = {},
  ): Promise<ManagedSessionDurableRef> {
    // One serialization for all of: the replay check, both notification
    // resources, and the acceptance commit — a re-driven acceptance mints
    // nothing twice.
    // （リプレイ確認、2 つの通知リソース、受理コミットのすべてを 1 回の直列化で行う —
    // 再実行された受理が何かを二度作ることはない。）
    return this.inWrites(async () => {
      const child = this.mustRecord(childRunId);
      const acceptance = childAcceptanceBody(child, {
        contentRef: child.resultRef!,
        terminalReceiptRef: child.terminalReceiptRef!,
      });
      const existing = this.store.authority.extensionRecord(
        'child_acceptance',
        childRunId,
      );
      if (
        existing !== undefined &&
        isDeepStrictEqual(existing.record, acceptance)
      ) {
        return child.resultRef!;
      }
      const notification =
        params.notification === undefined || (await this.cancelledLaunch(child))
          ? undefined
          : await this.buildResultNotification(
              childRunId,
              child,
              params.notification,
            );
      await this.store.authority.commitExtensionRecord(
        {
          operation: 'acceptChildResult',
          commandId: `${childRunId}:accept`,
          sessionKey: this.key,
          contentDigest: digest(acceptance),
        },
        {
          domain: 'child_acceptance',
          record: acceptance,
          ...(notification === undefined ? {} : { input: notification }),
        },
        TRUSTED,
      );
      return child.resultRef!;
    });
  }

  /**
   * The relay's independent step: the run's delivery reaches accepted. A
   * wake-turn consumption can outrun this commit: accepted or consumed is
   * already past, so it restates nothing, and anything else conflicts.
   *
   * 日本語
   * リレーの独立したステップ: 実行の配信状態が accepted に到達する。起床 Turn による消費が
   * このコミットより先に進むことがある: accepted または consumed ならすでに通過済みなので
   * 何も書き直さず、それ以外の状態からは競合とする。
   *
   * 【補足】配信状態（delivery.state）の遷移: accepting → accepted → consumed。
   */
  markAccepted(childRunId: string): Promise<void> {
    return this.revise(childRunId, (previous) => {
      const delivery = previous.run.delivery?.state;
      if (delivery === 'accepted' || delivery === 'consumed') return previous;
      if (delivery !== 'accepting') {
        throw new ManagedSessionConflictError(
          `Child run ${childRunId} cannot be accepted from ${delivery}.`,
        );
      }
      return childDeliveryBody(previous, 'accepted');
    });
  }

  /**
   * The consuming turn settled: the acceptance's delivery moves first, the
   * run's steps after it in order (the reverse check gates the run's steps
   * on the acceptance chain, never the other way). Each step is its own
   * revision — a wake turn can outrun the relay's accepted commit, so an
   * accepting run takes accepted and consumed as two commits here, and the
   * relay's later accepted is a no-op by the check above it.
   *
   * 日本語
   * 消費する Turn が確定した: まず受理レコードの配信状態を進め、その後に実行側のステップを
   * 順に進める（逆方向のチェックは、実行側のステップを受理チェーンの状態で制限するもので、
   * その逆ではない）。各ステップは個別のリビジョンになる — 起床 Turn はリレーの accepted
   * コミットより先に進むことがあるので、accepting 状態の実行はここで accepted と consumed を
   * 2 回のコミットとして受け取り、後から来るリレーの accepted は上記のチェックにより no-op になる。
   */
  async markConsumed(childRunId: string): Promise<void> {
    const acceptance = this.acceptance(childRunId);
    if (
      acceptance !== undefined &&
      acceptance.run.delivery?.state !== 'consumed'
    ) {
      await this.commitDomain(
        'child_acceptance',
        childRunId,
        childAcceptanceConsumedBody(acceptance),
        `${childRunId}:consume`,
        'acceptChildResult',
      );
    }
    await this.revise(childRunId, (previous) => {
      const delivery = previous.run.delivery?.state;
      if (delivery === 'consumed') return previous;
      if (delivery === 'accepted') {
        return childDeliveryBody(previous, 'consumed');
      }
      if (delivery === 'accepting') {
        return childDeliveryBody(previous, 'accepted');
      }
      throw new ManagedSessionConflictError(
        `Child run ${childRunId} cannot be consumed from ${delivery}.`,
      );
    });
    const after = this.mustRecord(childRunId);
    if (after.run.delivery?.state === 'accepted') {
      await this.revise(childRunId, (previous) =>
        childDeliveryBody(previous, 'consumed'),
      );
    }
  }

  // 【補足】バックグラウンド子の完了通知（親へのモデル入力）を組み立てる。
  // 1. この子が提出し承認待ち（waiting）のチームプランがあれば、その本文を添える
  // 2. worktree 子ならマージ結果の文を添える
  // 3. チームメンバーならメンバー名を添える
  // 4. childResultNotificationText で <task-notification> 文を作り、managed-input として保存
  private async buildResultNotification(
    childRunId: string,
    child: ChildSessionRun,
    params: { readonly description: string },
  ): Promise<ManagedSessionInputRequest> {
    const resultRef = child.resultRef;
    if (resultRef === null) {
      throw new Error(`Child run ${childRunId} has no result to notify.`);
    }
    const inputId = `${childRunId}:accept:notify`;
    const submitted = new Set(
      this.store.authority
        .extensionRecordsInDomain('session_command')
        .map((entry) => parseSessionCommand(entry.record))
        .filter(
          (command) =>
            command.direction === 'inbound' &&
            command.childRunId === childRunId &&
            command.kind === 'plan_submit',
        )
        .map((command) => command.commandId),
    );
    const waiting = this.store.authority
      .extensionRecordsInDomain('team_plan')
      .map((entry) => parseTeamPlan(entry.record))
      .find(
        (plan) => submitted.has(plan.requestId) && plan.run.state === 'waiting',
      );
    const plan =
      waiting === undefined
        ? undefined
        : {
            requestId: waiting.requestId,
            revision: waiting.planRevision,
            text: (await this.store.resources.read(waiting.planRef)).toString(
              'utf8',
            ),
          };
    // #13753 I2: a worktree child's receipt reports its merge, which the
    // waiting turn must see beside the result.
    // （#13753 I2: worktree 子の受領証はマージ結果を報告しており、待機中の Turn は結果と
    // 併せてそれを見なければならない。）
    const workspace =
      child.workspaceMode === 'worktree' && child.terminalReceiptRef !== null
        ? childWorkspaceOutcomeText(
            parseChildWorkspaceReceipt(
              await this.store.resources.read(child.terminalReceiptRef),
            ),
          )
        : undefined;
    return {
      inputId,
      turnId: inputId,
      // The source names the record kind that produced the result; the
      // wake and consumption predicates admit both (#13803 K2).
      // （source は結果を生んだレコードの種別を示す。起床と消費の判定はどちらの種別も受け付ける（#13803 K2）。）
      source: child.kind,
      contentRef: await this.store.resources.publish(
        'managed-input',
        Buffer.from(
          JSON.stringify({
            text: childResultNotificationText({
              taskId: this.taskIdOf(childRunId),
              kind: child.kind,
              description: params.description,
              text: (await this.store.resources.read(resultRef)).toString(
                'utf8',
              ),
              // A run keeps the label of the roster it joined, so a result
              // accepted after its team was deleted still names its member.
              // H4e-b2 decision 6: a continuation is labeled through its
              // chain root while that root is on the open team's roster.
              // （実行は参加した名簿のラベルを保持するので、チーム削除後に受理された結果でも
              // メンバー名を示す。H4e-b2 決定 6: 継続には、そのチェーンの起点が開いている
              // チームの名簿にある間、起点経由でラベルが付く。）
              teammate:
                hostedTeamMembership(
                  this.store.authority.extensionRecordsInDomain('team_state'),
                  childRunId,
                )?.name ??
                hostedOpenTeamChainMember(
                  this.store.authority.extensionRecordsInDomain('team_state'),
                  new HostedChildChains(
                    this.store.authority.extensionRecordsInDomain('child_run'),
                  ),
                  childRunId,
                )?.name,
              ...(workspace === undefined ? {} : { workspace }),
              ...(plan === undefined ? {} : { plan }),
            }),
          }),
          'utf8',
        ),
      ),
      deadline: null,
      admissionRef: await this.store.resources.publish(
        'managed-admission',
        Buffer.from('{}', 'utf8'),
      ),
      wakeReason: 'input',
    };
  }

  /**
   * The settlement stands on the child's newest turn only if no message to
   * the run still owes its handover and none opened after the caller read
   * them: messages are never deleted, so a count above what the caller saw
   * is a message its choice of result could not have accounted for.
   *
   * 日本語
   * 確定が子の最新 Turn に基づいて成立するのは、この実行へのメッセージで引き渡し未了のものが
   * 無く、かつ呼び出し側が読んだ後に開かれたものも無い場合に限る: メッセージは削除されないので、
   * 呼び出し側が見た数を超えていれば、それは結果の選択時に考慮できなかったメッセージである。
   * 【補足】条件を満たさなければ ChildMessagesPendingError を投げ、リレーに再監視させる。
   */
  private assertSettlementSawEveryMessage(
    childRunId: string,
    messageCount: number,
  ): void {
    const messages = this.messagesTo(childRunId);
    const pending = messages.filter(isUndeliveredMessage).length;
    if (pending > 0 || messages.length > messageCount) {
      throw new ChildMessagesPendingError(
        `Child run ${childRunId} has ${messages.length} message(s), ${pending} still owing their handover; the settlement saw ${messageCount}.`,
      );
    }
  }

  private mustRecord(childRunId: string): ChildSessionRun {
    const record = this.record(childRunId);
    if (record === undefined) {
      throw new Error(`Child run ${childRunId} has no record to revise.`);
    }
    return record;
  }

  /** One queued chain: the replay check, the body and resource work, and
   * the commit, so a re-driven verb mints nothing twice.
   * （1 つのキューに並んだ処理: リプレイ確認、本体とリソース操作、コミットを一続きにし、
   * 再実行された操作が何も二度作らないようにする。）
   * 【補足】body の結果（成功/失敗）は呼び出し元へそのまま返し、チェーン側では
   * 成功・失敗のどちらも undefined に変換して後続の書き込みを止めない。 */
  private async inWrites<T>(body: () => Promise<T>): Promise<T> {
    const run = this.writes.then(body);
    this.writes = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  // 【補足】既存 child_run レコードを 1 リビジョン進める共通ヘルパー。step で次の状態を計算し、
  // 変化が無ければ何もしない。commandId は既定で `<childRunId>:<次リビジョン>`、
  // evidence が渡されればその operation/commandId を使う（requestStop の呼び出し元識別用）。
  private revise(
    childRunId: string,
    step: (previous: ChildSessionRun) => ChildSessionRun,
    evidence?: {
      readonly operation?: string;
      readonly commandId?: string;
    },
  ): Promise<void> {
    const write = this.writes.then(async () => {
      const existing = this.store.authority.extensionRecord(
        'child_run',
        childRunId,
      );
      const previousParsed =
        existing === undefined
          ? undefined
          : this.parseSessionRun(existing.record, childRunId);
      if (previousParsed === undefined) {
        throw new Error(`Child run ${childRunId} has no record to revise.`);
      }
      const next = step(previousParsed);
      if (isDeepStrictEqual(previousParsed, next)) return;
      await this.store.authority.commitExtensionRecord(
        {
          operation: evidence?.operation ?? 'commitChildRunRecord',
          commandId:
            evidence?.commandId ?? `${childRunId}:${existing!.revision + 1}`,
          sessionKey: this.key,
          contentDigest: digest(next),
        },
        { domain: 'child_run', record: next },
        TRUSTED,
      );
    });
    this.writes = write.catch(() => undefined);
    return write;
  }

  private parseSessionRun(
    record: unknown,
    childRunId: string,
  ): ChildSessionRun {
    const parsed = parseChildRun(record);
    if (!isChildSessionRun(parsed)) {
      throw new Error(`Child run ${childRunId} is not a child Session run.`);
    }
    return parsed;
  }

  private commit(
    childRunId: string,
    record: ChildSessionRun,
    commandId: string,
    operation: string,
  ): Promise<void> {
    return this.commitDomain(
      'child_run',
      childRunId,
      record,
      commandId,
      operation,
    );
  }

  private commitDomain(
    domain: 'child_run' | 'child_acceptance',
    recordId: string,
    record: unknown,
    commandId: string,
    operation: string,
    input?: ManagedSessionInputRequest,
  ): Promise<void> {
    const write = this.writes.then(async () => {
      const existing = this.store.authority.extensionRecord(domain, recordId);
      // 【補足】新規起動（startChildRun）は、起動元プロンプトがキャンセル済み、または
      // 起動が無効化されている場合は拒否する（既存レコードのリプレイは対象外）。
      if (
        operation === 'startChildRun' &&
        existing === undefined &&
        ((await this.cancelledLaunch(record as ChildSessionRun)) ||
          !this.launchEnabled())
      ) {
        throw new ManagedSessionConflictError(
          'New child launches are disabled or the source prompt was cancelled.',
        );
      }
      if (
        existing !== undefined &&
        domain === 'child_acceptance' &&
        isDeepStrictEqual(existing.record, record)
      ) {
        return;
      }
      await this.store.authority.commitExtensionRecord(
        {
          operation,
          commandId,
          sessionKey: this.key,
          contentDigest: digest(record),
        },
        { domain, record, ...(input === undefined ? {} : { input }) },
        TRUSTED,
      );
    });
    this.writes = write.catch(() => undefined);
    return write;
  }
}
