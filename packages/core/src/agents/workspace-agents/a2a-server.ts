/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * チャットセッション上に、A2A で必須の 5 つの操作を実装します。
 * JSON-RPC 層が担当するのは通信の形式と HTTP ステータスコードです。ここでは、誰が呼べるか、再試行の扱い、呼び出し元に見せるタスクとその状態を管理し、ソケットを使わずに検証できるようにします。
 * A2A のタスクは、デーモンが呼び出し元のために作成したチャットセッション内のエージェント実行 1 回です（`a2a-contract.ts` 参照）。このパッケージは実行を担うデーモンのオーケストレーターに直接依存できないため、{@link A2ASessionPort} を介して利用します。呼び出し元とタスクの対応付け、および冪等性は `external-intake.ts` が扱います。
 * すべての操作で呼び出し元の ID と秘密値を受け取り、権限を確認します。リクエスト本文の ID だけを信用しません。
 * A2A の呼び出し元はツールを承認できません。承認待ちの実行は `INPUT_REQUIRED` と `localStatus: 'awaiting_approval'` で報告し、ワークスペースの所有者が WebShell のチャットセッションで回答します。一覧に表示するセッション名は「A2A · <caller>」です。
 * @fileoverview The five required A2A operations, over chat sessions.
 *
 * Transport-free on purpose. What a JSON-RPC layer adds is framing and HTTP
 * status codes; what can actually be got wrong — who may call, what a retry
 * does, which task a caller may see, what state a caller is told — is all here,
 * so all of it can be exercised without a socket.
 *
 * An A2A task is one agent run in a chat session the daemon created for the
 * caller (see `a2a-contract.ts`). Running agents is the daemon orchestrator's
 * job, which this package cannot reach, so it arrives as an
 * {@link A2ASessionPort}; the caller-to-task mapping and its idempotency are
 * `external-intake.ts`.
 *
 * Every operation takes the caller's identity and secret rather than trusting a
 * caller id in the request body: an id in a payload is a claim, and the whole
 * point of a grant is that the claim gets checked.
 *
 * Approvals: an A2A caller cannot answer a tool approval. A run waiting on
 * one is reported as `INPUT_REQUIRED` with `localStatus: 'awaiting_approval'`,
 * and the workspace owner answers it in the chat session in WebShell (the
 * session is listed there as "A2A · <caller>").
 */

import { createHash } from 'node:crypto';

import type {
  AgentMessageRecordPayload,
  SessionAgentRunStatus,
} from '../session-agents/contract.js';
import {
  isTerminalSessionAgentRunStatus,
  isValidSessionAgentsSessionId,
  readSessionAgents,
} from '../session-agents/binding-store.js';
import { resolveMentionTargetsWithSquads } from '../session-agents/chain.js';
import { readSquads } from '../session-agents/squad-store.js';
import {
  A2A_PROTOCOL_VERSION,
  A2A_TRANSPORT_BINDING,
  QWEN_A2A_EXTENSION_URI,
  a2aMentionText,
  externalRequestKey,
  isTerminalA2ATaskState,
  toA2ATaskState,
} from './a2a-contract.js';
import type { A2ATaskState, QwenA2ATaskMetadata } from './a2a-contract.js';
import { checkA2AGrant } from './a2a-grants.js';
import {
  ExternalIntakeConflictError,
  ExternalIntakeUnknownContextError,
  attachExternalSession,
  completeExternalSubmission,
  getExternalTaskForCaller,
  listExternalTasksForCaller,
  recordExternalTaskResult,
  releaseExternalReservation,
  reserveExternalSubmission,
  type ExternalTaskEntry,
  type ExternalTaskResult,
} from './external-intake.js';
import { isAgentAddressable, readWorkspaceAgents } from './store.js';
import type { WorkspaceAgent } from './types.js';

/**
 * What the transport is told to answer.
 *
 * A closed set, so a new failure cannot reach a caller as an unmapped
 * exception carrying an internal message. `refused` is deliberately one value
 * covering every authorisation failure: an unauthorised caller must not be
 * able to tell "no such agent" from "wrong secret" from "revoked", or it can
 * enumerate this daemon's agents. `unavailable` is retryable: the workspace's
 * agents are not running right now.
 *
 * 日本語
 * トランスポートが返す結果を、あらかじめ定めた種類に限定します。
 * 新しい失敗を未分類の例外として外部へ伝え、内部メッセージが漏れないようにします。認可の失敗にはすべて `refused` を使い、未認可の呼び出し元には対象の有無や資格情報の状態を区別できる応答を返しません。`unavailable` はワークスペースのエージェントが現在稼働していないことを表し、再試行できます。
 */
export type A2AFailure =
  | { kind: 'refused' }
  | { kind: 'not_found' }
  | { kind: 'unavailable' }
  | { kind: 'conflict'; existingTaskId?: string }
  | { kind: 'invalid'; detail: string };

export type A2AResult<T> =
  | { ok: true; value: T }
  | ({ ok: false } & A2AFailure);

/** The A2A `Task` this daemon publishes, in the shape the spec names. （このデーモンが公開する、仕様で定められた形式の A2A `Task` です。） */
export interface A2ATaskView {
  /** The agent run id. （エージェント実行の ID です。） */
  id: string;
  /** The chat session id. （チャットセッションの ID です。） */
  contextId: string;
  status: { state: A2ATaskState; timestamp: string };
  metadata: Record<string, QwenA2ATaskMetadata>;
  /** The granted agent's reply: what the caller asked for. （許可対象のエージェントが返した、呼び出し元の依頼に対する回答です。） */
  answer?: string;
  /** A sentence for `TaskStatus.message`, when the state needs one. （状態に説明が必要な場合に、`TaskStatus.message` に入れる文です。） */
  statusText?: string;
}

export interface A2ACaller {
  callerId: string;
  secret: string;
}

/**
 * A run the orchestrator still reports (its snapshot frame): queued or
 * executing, or finished but not settled — its reply record pending, or
 * interrupted by a daemon restart and offered to the owner for a retry.
 *
 * 日本語
 * オーケストレーターのスナップショットにまだ現れる実行です。キューで待機中または実行中のほか、実行が終了しても確定していない場合を含みます。後者は返信レコードの保存待ちや、デーモンの再起動で中断され、所有者に再試行を案内している場合です。
 */
export interface A2ASessionRun {
  status: SessionAgentRunStatus;
  /** Epoch ms of the last activity. （最後に活動があった時刻をエポックからのミリ秒で表します。） */
  activityAt?: number;
  error?: string;
  totalTokens?: number;
  /** Finished runs: whether the reply record is in the transcript. （終了した実行について、返信レコードが会話記録にあるかを示します。） */
  recorded?: boolean;
  /** Interrupted by a restart; the workspace owner may retry it. （再起動で中断されたため、ワークスペースの所有者が再試行できます。） */
  retryable?: boolean;
}

/** A finished run's `agent_message` record, read from the transcript. （会話記録から読み取った、終了済み実行の `agent_message` レコードです。） */
export interface A2ARecordedReply {
  payload: AgentMessageRecordPayload;
  /** Epoch ms the record was written. （レコードが書き込まれた時刻をエポックからのミリ秒で表します。） */
  at?: number;
}

/**
 * What A2A needs from the daemon's session multi-agent orchestrator. The
 * daemon implements it (`cli/src/serve/session-agents/a2a-sessions.ts`);
 * tests fake it. Refusals are an {@link A2ASessionError}; anything else is an
 * internal failure.
 *
 * 日本語
 * A2A がデーモンのセッション用マルチエージェントオーケストレーターに求める機能です。デーモンでは `cli/src/serve/session-agents/a2a-sessions.ts` が実装し、テストでは代替実装を使います。拒否は {@link A2ASessionError} とし、それ以外は内部の失敗として扱います。
 */
export interface A2ASessionPort {
  /** Creates a chat session for this caller and returns its id. （この呼び出し元のためにチャットセッションを作成し、その ID を返します。） */
  createSession(input: {
    callerId: string;
    agentId: string;
    title: string;
  }): Promise<string>;
  /**
   * Closes and removes a session {@link createSession} made that no task
   * could be recorded against.
   *
   * 日本語
   * {@link createSession} が作成したものの、対応するタスクを記録できなかったセッションを閉じて削除します。
   */
  discardSession(sessionId: string): Promise<void>;
  /**
   * Posts `text` into the session; the agents it @-mentions answer.
   * Idempotent on `clientMessageId`.
   *
   * 日本語
   * `text` をセッションに投稿すると、そこで @ メンションされたエージェントが応答します。`clientMessageId` を基準に冪等です。
   */
  mention(
    sessionId: string,
    input: { text: string; clientMessageId: string },
  ): Promise<{ runs: Array<{ runId: string; agentId: string }> }>;
  /** The run while the orchestrator reports it; undefined otherwise. （オーケストレーターが報告している間は対象の実行を、それ以外は undefined を返します。） */
  liveRun(sessionId: string, runId: string): Promise<A2ASessionRun | undefined>;
  /**
   * The run's `agent_message` record once it is in the transcript; undefined
   * while it is not. Rejects when the transcript cannot be read, so an
   * unreadable file is never taken for "no reply".
   *
   * 日本語
   * 会話記録に保存されていれば、その実行の `agent_message` レコードを返し、まだない場合は undefined を返します。会話記録を読めない場合は拒否し、ファイルの読み取り失敗を「返信なし」として扱うことを防ぎます。
   */
  recordedReply(
    sessionId: string,
    runId: string,
  ): Promise<A2ARecordedReply | undefined>;
  /**
   * Cancels a live run, or dismisses one offered for a retry. False when it
   * is neither.
   *
   * 日本語
   * 進行中の実行をキャンセルするか、再試行可能として提示された実行を取り下げます。どちらにも該当しなければ false を返します。
   */
  cancel(sessionId: string, runId: string): Promise<boolean>;
}

/** A refusal from the port, mapped onto {@link A2AFailure}. （このポートから返される拒否で、{@link A2AFailure} に対応付けます。） */
export class A2ASessionError extends Error {
  constructor(
    readonly kind: 'refused' | 'unavailable',
    message: string,
  ) {
    super(message);
    this.name = 'A2ASessionError';
  }
}

/** What a session created for an external caller is called in WebShell. （外部の呼び出し元用に作成したセッションを WebShell に表示するときの名前です。） */
export function a2aSessionTitle(callerId: string): string {
  return `A2A · ${callerId}`;
}

/**
 * The `clientMessageId` of the post an external message becomes. Derived
 * from the request key, so a retry after a crash between posting and
 * recording the run hits the orchestrator's own idempotency instead of
 * queueing the work twice.
 *
 * 日本語
 * 外部メッセージから作る投稿の `clientMessageId` です。リクエストキーから導出するため、投稿の後、実行の記録前にクラッシュして再試行されても、オーケストレーター自身の冪等性判定により、作業が二重にキューへ入ることを防げます。
 */
export function a2aClientMessageId(key: string): string {
  return `a2a:${createHash('sha256').update(key).digest('hex').slice(0, 48)}`;
}

const APPROVAL_STATUS_TEXT =
  'Waiting for the workspace owner to approve a tool call. Sending more input does not answer it.';
const REPLY_PENDING_STATUS_TEXT =
  'The agent finished; its reply is being recorded.';
const RETRYABLE_STATUS_TEXT =
  'The run was interrupted by a daemon restart; the workspace owner can retry it.';
const UNTRACKED_RUN_ERROR = 'The run is no longer tracked by this workspace.';
const REPLY_NOT_RECORDED_ERROR =
  'The agent finished, but its reply is not in the session.';

/**
 * What a poll saw; `retryable` results may still change, so are not kept.
 * `runId` is the run observed: the task's own, or the one an owner retry
 * replaced it with.
 *
 * 日本語
 * ポーリングで観測した結果です。`retryable` な結果は変化し得るため保存しません。`runId` は観測した実行の ID で、タスク自身の実行か、所有者の再試行でそれを置き換えた実行を示します。
 */
type Observation = ExternalTaskResult & { retryable?: boolean; runId?: string };

function sessionFailure(error: A2ASessionError): A2AFailure {
  return error.kind === 'refused'
    ? { kind: 'refused' }
    : { kind: 'unavailable' };
}

function viewOf(entry: ExternalTaskEntry, observed: Observation): A2ATaskView {
  const metadata: QwenA2ATaskMetadata = {
    ...(observed.localStatus ? { localStatus: observed.localStatus } : {}),
    ...(observed.error ? { error: observed.error } : {}),
    ...(observed.tokensUsed !== undefined
      ? { tokensUsed: observed.tokensUsed }
      : {}),
  };
  const statusText =
    observed.localStatus === 'awaiting_approval'
      ? APPROVAL_STATUS_TEXT
      : observed.retryable
        ? RETRYABLE_STATUS_TEXT
        : observed.state === 'TASK_STATE_WORKING' &&
            observed.localStatus === 'completed'
          ? REPLY_PENDING_STATUS_TEXT
          : observed.error;
  return {
    id: entry.taskId ?? '',
    contextId: entry.sessionId ?? '',
    status: {
      state: observed.state,
      timestamp: new Date(observed.at).toISOString(),
    },
    metadata: { [QWEN_A2A_EXTENSION_URI]: metadata },
    ...(observed.answer ? { answer: observed.answer } : {}),
    ...(statusText ? { statusText } : {}),
  };
}

/**
 * Where the run is now. A run the workspace owner retried is followed to the
 * run that replaced it: the caller's task is the work, not one attempt at it.
 * The retry is read from the session's agent file, where it is persisted
 * with `retryOf` before it runs. Then, in order: what the orchestrator still
 * reports (live, or finished but not settled); the reply record in the
 * transcript; the run as last persisted in the agent file.
 *
 * 日本語
 * 実行の現在の状態を取得します。所有者が再試行していれば、置き換え先の実行をたどります。呼び出し元から見たタスクは、個々の試行ではなく依頼した作業全体だからです。再試行は、開始前に `retryOf` とともに保存したセッションのエージェントファイルから読み取ります。その後、オーケストレーターがまだ報告している状態（実行中または終了後の未確定）、会話記録の返信レコード、エージェントファイルに最後に保存した実行状態の順に確認します。
 */
async function observeRun(
  projectRoot: string,
  port: A2ASessionPort,
  sessionId: string,
  runId: string,
  fallbackAt: number,
  followed: ReadonlySet<string> = new Set(),
): Promise<Observation> {
  const file = await readSessionAgents(projectRoot, sessionId);
  const retry = file.runs.find((candidate) => candidate.retryOf === runId);
  // A run is replaced at most once (`run_already_retried`), so the chain has no
  // length bound and neither does the walk; the followed ids still end it if a
  // store file was edited into a cycle.
  //
  // 日本語
  // 各実行が置き換えられるのは最大 1 回です（`run_already_retried`）。連鎖全体の長さには上限がないので
  // 走査する回数にも上限を設けません。ストアファイル内に循環参照が発生しても、
  // 追跡済みの ID を記録して走査を終了します。
  if (retry && !followed.has(retry.id)) {
    return observeRun(
      projectRoot,
      port,
      sessionId,
      retry.id,
      fallbackAt,
      new Set([...followed, retry.id]),
    );
  }
  const live = await port.liveRun(sessionId, runId);
  if (live && live.recorded !== true) {
    return {
      // Finished, reply record still on its way: never COMPLETED without the
      // answer the caller is waiting for.
      //
      // 日本語
      // 実行が終了していても、返信レコードがまだ届いていなければ、
      // 呼び出し元が待つ回答なしに COMPLETED を報告しません。
      state:
        live.status === 'completed'
          ? 'TASK_STATE_WORKING'
          : toA2ATaskState(live.status),
      at: live.activityAt ?? fallbackAt,
      runId,
      localStatus: live.status,
      ...(live.error ? { error: live.error } : {}),
      ...(live.retryable ? { retryable: true } : {}),
      ...(live.totalTokens !== undefined
        ? { tokensUsed: live.totalTokens }
        : {}),
    };
  }
  const reply = await port.recordedReply(sessionId, runId);
  if (reply) {
    const { payload } = reply;
    return {
      state: toA2ATaskState(payload.status),
      at: reply.at ?? Date.now(),
      runId,
      localStatus: payload.status,
      ...(payload.displayText.trim() ? { answer: payload.displayText } : {}),
      ...(payload.error ? { error: payload.error } : {}),
      ...(payload.totalTokens !== undefined
        ? { tokensUsed: payload.totalTokens }
        : {}),
    };
  }
  const run = file.runs.find((candidate) => candidate.id === runId);
  if (!run) {
    return {
      state: 'TASK_STATE_FAILED',
      at: Date.now(),
      error: UNTRACKED_RUN_ERROR,
    };
  }
  const at = run.endedAt ?? run.startedAt ?? run.createdAt;
  // Not reported by the orchestrator. `recorded: false` marks a finished run
  // whose record had not landed when the daemon stopped: startup recovery
  // offers it to the owner for a retry, so it is not final yet. Any other
  // finished run without a record will not get one.
  //
  // 日本語
  // オーケストレーターでは報告されていません。`recorded: false` は、実行自体は終了したものの、
  // デーモン停止時点でレコードがまだ保存されていなかったことを示します。起動時の復旧で
  // 所有者に再試行を提示するため、まだ最終状態ではありません。それ以外の終了済みの
  // 実行にレコードがなければ、今後もレコードは届きません。
  const offered = run.recorded === false;
  const common = {
    at,
    runId,
    localStatus: run.status,
    ...(offered ? { retryable: true } : {}),
    ...(run.totalTokens !== undefined ? { tokensUsed: run.totalTokens } : {}),
  };
  if (run.status === 'completed') {
    return offered && !run.error
      ? { state: 'TASK_STATE_WORKING', ...common }
      : {
          state: 'TASK_STATE_FAILED',
          error: run.error ?? REPLY_NOT_RECORDED_ERROR,
          ...common,
        };
  }
  return {
    state: isTerminalSessionAgentRunStatus(run.status)
      ? toA2ATaskState(run.status)
      : // On disk but not reported: the orchestrator is starting up and has（ディスク上にだけ存在する場合は、起動中のオーケストレーターが）
        // not adopted it yet. Its recovery settles it.
        //
        // 日本語
        // まだ実行を引き継いでいません。復旧処理で確定します。
        'TASK_STATE_WORKING',
    ...(run.error ? { error: run.error } : {}),
    ...common,
  };
}

/**
 * The task as a poll sees it: its kept result, or its run now. A kept
 * failure is not final while the owner can retry the run, so one whose run
 * was retried since is observed again and its new outcome kept instead.
 *
 * 日本語
 * ポーリングで見るタスクは、すでに保持した結果か、現在の実行の状態です。保持した失敗も所有者が再試行できる間は最終結果ではありません。その後再試行されていれば再び状態を調べ、新しい結果を保存します。
 */
async function observeTask(
  projectRoot: string,
  port: A2ASessionPort,
  callerId: string,
  entry: ExternalTaskEntry,
): Promise<Observation> {
  const { sessionId, taskId } = entry;
  if (!sessionId || !taskId) {
    throw new Error('External task has no run.');
  }
  if (
    entry.result &&
    (entry.result.state !== 'TASK_STATE_FAILED' ||
      !(await readSessionAgents(projectRoot, sessionId)).runs.some(
        (candidate) => candidate.retryOf === taskId,
      ))
  ) {
    return entry.result;
  }
  const observed = await observeRun(
    projectRoot,
    port,
    sessionId,
    taskId,
    entry.createdAt,
  );
  if (!isTerminalA2ATaskState(observed.state) || observed.retryable) {
    return observed;
  }
  if (
    entry.result?.state === observed.state &&
    entry.result.at === observed.at
  ) {
    return entry.result;
  }
  // Kept on first sight: the run is trimmed from the session's agent file
  // after 50 newer ones, and the owner may delete the session.
  //
  // 日本語
  // 初めて観測した時点で結果を保持します。後続の実行が 50 件に達すると元の実行が
  // セッションのエージェントファイルから整理され、所有者がセッション自体を削除する場合もあるためです。
  const { runId: _runId, retryable: _retryable, ...result } = observed;
  return recordExternalTaskResult(projectRoot, callerId, taskId, result, {
    replace: entry.result !== undefined,
  });
}

async function taskView(
  projectRoot: string,
  port: A2ASessionPort,
  callerId: string,
  entry: ExternalTaskEntry,
): Promise<A2ATaskView> {
  return viewOf(entry, await observeTask(projectRoot, port, callerId, entry));
}

/**
 * `admit` gates new work and the card: the agent must still take work.
 * `read` gates reading, listing and withdrawing tasks already submitted: a
 * valid grant and an agent record that still exists are enough, so retiring
 * or disabling an agent does not hide its callers' tasks or leave them
 * uncancelable. Revoking or expiring the grant still hides them.
 *
 * 日本語
 * `admit` は新規受付とカードに適用し、エージェントが現在も作業を受け付けていることを求めます。`read` は送信済みタスクの取得、一覧、取り下げに適用します。有効な権限付与と、まだ存在するエージェントのレコードがあれば足りるため、エージェントを引退・無効化しても、その呼び出し元の既存タスクにアクセスし、キャンセルできます。権限付与自体が失効または期限切れならタスクは見えません。
 */
type AuthorizeMode = 'admit' | 'read';

async function authorize(
  projectRoot: string,
  caller: A2ACaller,
  agentId: string,
  mode: AuthorizeMode = 'admit',
): Promise<{ ok: true; agent: WorkspaceAgent } | { ok: false }> {
  const check = await checkA2AGrant(projectRoot, {
    callerId: caller.callerId,
    agentId,
    secret: caller.secret,
  });
  if (!check.ok) return { ok: false };
  const agents = await readWorkspaceAgents(projectRoot);
  const agent = agents.find((candidate) => candidate.id === agentId);
  // A grant naming an agent that is gone, retired or disabled is not a way in.
  // Checked after the secret so a caller with no valid grant learns nothing
  // about which agents exist.
  //
  // 日本語
  // 削除済み、引退済み、または無効なエージェントの権限付与を、新規受付には使えません。
  // この確認は秘密値を検証した後に行い、有効な権限付与のない呼び出し元に
  // どのエージェントが存在するかを知らせないようにします。
  if (!agent || (mode === 'admit' && !isAgentAddressable(agent))) {
    return { ok: false };
  }
  return { ok: true, agent };
}

/**
 * Accepts of one request key run one at a time within this daemon, so a
 * retry arriving while the first attempt is still starting the run waits
 * for it and then reads it as a duplicate.
 *
 * 日本語
 * このデーモン内では、同じリクエストキーの受付処理を 1 件ずつ実行します。最初の試行が実行を開始する間に再試行が届けば、その完了を待ってから既存の依頼として結果を読みます。
 */
const acceptsInFlight = new Map<string, Promise<unknown>>();

async function serializedByKey<T>(
  key: string,
  run: () => Promise<T>,
): Promise<T> {
  const previous = acceptsInFlight.get(key) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(run);
  acceptsInFlight.set(key, current);
  try {
    return await current;
  } finally {
    if (acceptsInFlight.get(key) === current) acceptsInFlight.delete(key);
  }
}

/**
 * `sendMessage` — submit work, or re-present a submission already made.
 *
 * Without `contextId` the daemon creates a chat session for the caller; with
 * one the caller was given, the message is another turn in that session and
 * the agent continues its native session. Either way the message is posted
 * as `@<agent> <text>` and the run it starts is the task.
 *
 * Returns a `Task` rather than a `Message`: the work is asynchronous, and the
 * spec's Message branch is for an answer available immediately, which an
 * agent turn never is.
 *
 * 日本語
 * `sendMessage` は作業を依頼するか、以前に受け付けた依頼を再提示します。
 * `contextId` がなければデーモンが呼び出し元用にチャットセッションを作ります。以前に付与された `contextId` があれば同じセッションの次のターンとなり、エージェント自身のセッションが継続します。いずれも `@<agent> <text>` の形式で投稿し、それにより始まる実行がタスクになります。
 * 作業は非同期なので、戻り値は `Message` ではなく `Task` です。仕様の `Message` は直ちに回答が用意できる場合の形式ですが、エージェントの 1 ターンはそれに当たりません。
 */
export async function a2aSendMessage(
  projectRoot: string,
  port: A2ASessionPort,
  caller: A2ACaller,
  request: {
    agentId: string;
    messageId: string;
    text: string;
    contextId?: string;
  },
): Promise<A2AResult<A2ATaskView>> {
  if (!request.messageId || !request.text.trim()) {
    return {
      ok: false,
      kind: 'invalid',
      detail: 'messageId and text required',
    };
  }
  // Not a session id at all is the same answer as someone else's session.
  //
  // 日本語
  // そもそもセッション ID ではない値にも、別の呼び出し元のセッションにも、同じ応答を返します。
  if (
    request.contextId !== undefined &&
    !isValidSessionAgentsSessionId(request.contextId)
  ) {
    return { ok: false, kind: 'invalid', detail: 'Unknown contextId.' };
  }
  const auth = await authorize(projectRoot, caller, request.agentId);
  if (!auth.ok) return { ok: false, kind: 'refused' };
  const { agent } = auth;
  const key = externalRequestKey({
    callerId: caller.callerId,
    targetAgentId: agent.id,
    messageId: request.messageId,
  });
  return serializedByKey(
    `${projectRoot}\0${key}`,
    async (): Promise<A2AResult<A2ATaskView>> => {
      let entry: ExternalTaskEntry;
      let reserved: boolean;
      try {
        const reservation = await reserveExternalSubmission(projectRoot, {
          callerId: caller.callerId,
          targetAgentId: agent.id,
          messageId: request.messageId,
          text: request.text,
          ...(request.contextId !== undefined
            ? { contextId: request.contextId }
            : {}),
        });
        entry = reservation.entry;
        reserved = reservation.outcome === 'reserved';
      } catch (error) {
        if (error instanceof ExternalIntakeConflictError) {
          return {
            ok: false,
            kind: 'conflict',
            ...(error.existingTaskId
              ? { existingTaskId: error.existingTaskId }
              : {}),
          };
        }
        if (error instanceof ExternalIntakeUnknownContextError) {
          return { ok: false, kind: 'invalid', detail: error.message };
        }
        throw error;
      }
      if (reserved) {
        // A failure below leaves the reservation without a run; a retry of
        // the same request resumes it (in the same session, if one was made).
        // Set only when this call made the session. The refusal path in the
        // catch removes the session this reservation owns — the one made here,
        // or the one an earlier attempt of the same request attached — and
        // never a session the caller brought as its `contextId`, which is an
        // earlier conversation other messages are still using.
        // Declared outside the try because that catch is what reads it.
        //
        // 日本語
        // この先で失敗した場合は、実行が未記録の予約が残ります。同じリクエストの再試行は
        // その予約を引き継ぎ、セッションをすでに作成していれば同じものを使います。
        // 今回の呼び出しでセッションを作った場合だけ設定します。catch で恒久的な拒否を扱う際に
        // 削除するのは、この予約が所有するセッションです。今回作成したものか、
        // 同じリクエストの以前の試行で予約に対応付けたものが該当します。
        // 呼び出し元が `contextId` として持ち込んだセッションは、ほかのメッセージが
        // 使い続けている既存の会話なので削除しません。
        // catch から参照する必要があるため、try の外で宣言します。
        let createdHere: string | undefined;
        try {
          const roster = await readWorkspaceAgents(projectRoot);
          const squads = await readSquads(projectRoot);
          const text = a2aMentionText(agent.name, request.text, [
            ...roster,
            ...squads.map((squad) => ({
              id: squad.id,
              name: squad.name,
              createdAt: squad.createdAt,
            })),
          ]);
          // The grant is for this agent alone. `a2aMentionText` neutralizes
          // every other agent and squad name; this checks that the post
          // addresses exactly it, and no squad.
          //
          // 日本語
          // 権限付与の宛先はこのエージェントだけです。`a2aMentionText` は
          // ほかのエージェントやスクワッド名を宛先として扱わないようにし、その結果をここで確認します。
          // 投稿の宛先は許可されたエージェントだけで、スクワッドは含みません。
          const targets = resolveMentionTargetsWithSquads(text, roster, squads);
          if (
            targets.agents.length !== 1 ||
            targets.agents[0]?.id !== agent.id ||
            targets.squads.length > 0
          ) {
            return { ok: false, kind: 'refused' };
          }
          let sessionId = entry.sessionId;
          if (!sessionId) {
            const created = await port.createSession({
              callerId: caller.callerId,
              agentId: agent.id,
              title: a2aSessionTitle(caller.callerId),
            });
            createdHere = created;
            try {
              await attachExternalSession(
                projectRoot,
                caller.callerId,
                entry.key,
                created,
              );
            } catch (error) {
              // Not recorded, so a retry would create another: remove this
              // one rather than leave it in the owner's session list.
              //
              // 日本語
              // このセッションは記録されておらず、再試行は別のものを作成するため、
              // 所有者のセッション一覧に残さず削除します。
              await port.discardSession(created).catch(() => {});
              throw error;
            }
            sessionId = created;
          }
          const posted = await port.mention(sessionId, {
            text,
            clientMessageId: a2aClientMessageId(entry.key),
          });
          const run = posted.runs.find(
            (candidate) => candidate.agentId === agent.id,
          );
          if (!run) {
            throw new Error('The post started no run for the granted agent.');
          }
          entry = await completeExternalSubmission(
            projectRoot,
            caller.callerId,
            entry.key,
            run.runId,
          );
        } catch (error) {
          if (error instanceof A2ASessionError) {
            // A permanent refusal is never going to be posted into the
            // session this reservation owns, and every retry would reuse it,
            // so release the reservation and remove the session. A retryable
            // `unavailable` keeps both: that retry continues where it
            // stopped. Release first — removing the session while the
            // reservation still names it would send the retry to a session
            // that is gone.
            //
            // The reservation owns a session this call made, or the one an
            // earlier attempt of this same request attached and an
            // `unavailable` left behind. A session the caller named as its
            // `contextId` is neither: it belongs to earlier messages. The
            // request key's content hash includes the `contextId`, so a retry
            // of a context-bearing request cannot arrive without it and pass
            // this test.
            //
            // 日本語
            // 恒久的に拒否された投稿は、予約が所有するセッションに今後も投稿されません。
            // 再試行のたびに同じセッションを使うことになるため、
            // 予約を解放してセッションを削除します。再試行可能な unavailable では
            // 両方を保持し、次の試行が
            // 中断したところから続けられるようにします。予約は先に解放します。
            // 予約がセッションを参照したままセッションを削除すると、
            // 再試行がすでに存在しないセッションへ向かってしまうためです。
            //
            // 予約が所有するセッションは、今回の呼び出しが作成したものか、
            // 同じリクエストの以前の試行が対応付けた後、unavailable のため
            // 保持されたものです。呼び出し元が contextId として指定したセッションは
            // 以前のメッセージのもので、どちらにも該当しません。
            // リクエストキーの内容ハッシュには `contextId` も含まれるので、コンテキスト付きの
            // リクエストの再試行でそれを省いて、同じリクエストとして
            // この判定を通ることはありません。
            const owned =
              createdHere ??
              (request.contextId === undefined ? entry.sessionId : undefined);
            if (owned && error.kind === 'refused') {
              const released = await releaseExternalReservation(
                projectRoot,
                caller.callerId,
                entry.key,
                owned,
              ).then(
                () => true,
                () => false,
              );
              if (released) {
                await port.discardSession(owned).catch(() => {});
              }
            }
            return { ok: false, ...sessionFailure(error) };
          }
          throw error;
        }
      }
      return {
        ok: true,
        value: await taskView(projectRoot, port, caller.callerId, entry),
      };
    },
  );
}

/** One of this caller's tasks with the grant for its agent still valid. （この呼び出し元のタスクのうち、対象エージェントの権限付与が今も有効なものです。） */
async function authorizedTask(
  projectRoot: string,
  caller: A2ACaller,
  taskId: string,
): Promise<ExternalTaskEntry | undefined> {
  if (!taskId) return undefined;
  const entry = await getExternalTaskForCaller(
    projectRoot,
    caller.callerId,
    taskId,
  );
  if (!entry?.sessionId || !entry.taskId) return undefined;
  // A revoked caller loses its own history too. Otherwise revocation would
  // stop new work while leaving the old readable indefinitely.
  //
  // 日本語
  // 権限を取り消された呼び出し元は、自身の履歴にもアクセスできなくなります。
  // そうしなければ、新しい依頼だけが止まり、過去の結果を無期限に読めてしまいます。
  const auth = await authorize(projectRoot, caller, entry.agentId, 'read');
  return auth.ok ? entry : undefined;
}

/**
 * `getTask` — poll one task.
 *
 * `not_found` covers missing tasks, ownership and credential failures so an
 * unauthorised caller cannot distinguish them by their error codes.
 *
 * 日本語
 * `getTask` はタスクを 1 件ポーリングします。
 * タスクが見つからない場合、所有者が違う場合、資格情報が無効な場合はいずれも `not_found` を返し、未認可の相手がエラーコードから区別できないようにします。
 */
export async function a2aGetTask(
  projectRoot: string,
  port: A2ASessionPort,
  caller: A2ACaller,
  taskId: string,
): Promise<A2AResult<A2ATaskView>> {
  const entry = await authorizedTask(projectRoot, caller, taskId);
  if (!entry) return { ok: false, kind: 'not_found' };
  return {
    ok: true,
    value: await taskView(projectRoot, port, caller.callerId, entry),
  };
}

/** `listTasks` — this caller's tasks for one agent and no one else's. （`listTasks` は、指定したエージェントについて、この呼び出し元自身のタスクだけを列挙します。） */
export async function a2aListTasks(
  projectRoot: string,
  port: A2ASessionPort,
  caller: A2ACaller,
  agentId: string,
): Promise<A2AResult<A2ATaskView[]>> {
  const auth = await authorize(projectRoot, caller, agentId, 'read');
  if (!auth.ok) return { ok: false, kind: 'refused' };
  const entries = await listExternalTasksForCaller(
    projectRoot,
    caller.callerId,
    agentId,
  );
  const value: A2ATaskView[] = [];
  for (const entry of entries) {
    value.push(await taskView(projectRoot, port, caller.callerId, entry));
  }
  return { ok: true, value };
}

/**
 * `cancelTask` — withdraw work.
 *
 * Cancels the run the task denotes now, which after an owner retry is the
 * replacement. A queued run is cancelled at once. An executing one is asked
 * to stop and reaches `CANCELED` when its program has stopped, so the
 * returned task may still be working: `runsStillLive` says so, keeping the
 * receipt and the actual stop separate. A task already finished is reported
 * as it ended, never rewritten to `CANCELED`. A run shared by coalesced
 * messages is one task; cancelling it cancels it for both.
 *
 * 日本語
 * `cancelTask` は依頼を取り下げます。
 * 現在そのタスクに対応している実行をキャンセルします。所有者が再試行した場合は、置き換え先の実行が対象です。キュー内の実行は直ちにキャンセルし、実行中なら停止を要求して、プログラムが実際に止まった時点で `CANCELED` に移します。応答時にまだ動いている場合は `runsStillLive` で示し、要求の受付と停止の完了を区別します。終了済みタスクは実際の結果を報告し、`CANCELED` に書き換えません。複数メッセージが 1 つの実行に統合されていれば同じタスクなので、キャンセルはその両方に適用されます。
 */
export async function a2aCancelTask(
  projectRoot: string,
  port: A2ASessionPort,
  caller: A2ACaller,
  taskId: string,
): Promise<A2AResult<{ task: A2ATaskView; runsStillLive: number }>> {
  const entry = await authorizedTask(projectRoot, caller, taskId);
  if (!entry?.sessionId || !entry.taskId) {
    return { ok: false, kind: 'not_found' };
  }
  const observed = await observeTask(projectRoot, port, caller.callerId, entry);
  let cancelled = false;
  if (
    observed.runId &&
    (!isTerminalA2ATaskState(observed.state) || observed.retryable)
  ) {
    try {
      cancelled = await port.cancel(entry.sessionId, observed.runId);
    } catch (error) {
      if (error instanceof A2ASessionError) {
        return { ok: false, ...sessionFailure(error) };
      }
      throw error;
    }
  }
  const task = await taskView(projectRoot, port, caller.callerId, entry);
  return {
    ok: true,
    value: {
      task,
      // Still live only when a run was asked to stop and has not yet.
      //
      // 日本語
      // 停止を要求した実行がまだ実際には停止していない場合に限り、実行中とみなします。
      runsStillLive:
        cancelled && !isTerminalA2ATaskState(task.status.state) ? 1 : 0,
    },
  };
}

export interface A2AAgentCard {
  protocolVersion: string;
  name: string;
  description: string;
  interfaces: Array<{ url: string; protocolBinding: string }>;
  capabilities: {
    streaming: boolean;
    pushNotifications: boolean;
    extendedAgentCard: boolean;
    extensions: Array<{ uri: string; description: string; required: boolean }>;
  };
  skills: Array<{ id: string; name: string; description: string }>;
}

export const A2A_CARD_NAME = 'Qwen Code workspace agents';
export const A2A_CARD_DESCRIPTION =
  'Workspace agents answering in Qwen Code chat sessions';
export const A2A_EXTENSION_DESCRIPTION =
  'Carries the local run status A2A merges (awaiting_approval: the workspace owner must approve a tool call) and token usage, which A2A 1.0 does not model';

/**
 * `getAuthenticatedExtendedAgentCard` — what this daemon offers one caller.
 *
 * Built per caller rather than published wholesale: the card names the agents
 * it can address, and that list is exactly its grants. A caller with one grant
 * does not learn from the card that other agents exist. The unauthenticated
 * card at `.well-known/agent-card.json` is a different, deliberately emptier
 * document — it exists for discovery, not for enumeration.
 *
 * 日本語
 * `getAuthenticatedExtendedAgentCard` は、デーモンがその呼び出し元に提供する機能を示します。
 * カードを呼び出し元ごとに組み立て、権限付与されているエージェントだけを載せます。1 件の権限付与を受けた呼び出し元にほかのエージェントの存在を知らせません。認証不要の `.well-known/agent-card.json` は別のカードで、サービスを発見するための最小限の情報だけを公開します。
 */
export async function a2aAgentCardForCaller(
  projectRoot: string,
  caller: A2ACaller,
  agentIds: readonly string[],
  baseUrl: string,
): Promise<A2AAgentCard> {
  const skills: A2AAgentCard['skills'] = [];
  for (const agentId of agentIds) {
    const auth = await authorize(projectRoot, caller, agentId);
    if (!auth.ok) continue;
    skills.push({
      id: auth.agent.id,
      name: auth.agent.name,
      description: auth.agent.description ?? '',
    });
  }
  return {
    protocolVersion: A2A_PROTOCOL_VERSION,
    name: A2A_CARD_NAME,
    description: A2A_CARD_DESCRIPTION,
    interfaces: [
      { url: `${baseUrl}/a2a/v1`, protocolBinding: A2A_TRANSPORT_BINDING },
    ],
    capabilities: {
      // Not implemented, so not advertised. The spec gates the optional
      // operations on these flags, and advertising one we do not serve turns a
      // client's correct behaviour into a failed call.
      //
      // 日本語
      // 実装していない機能は公示しません。仕様では、任意の操作を呼べるかどうかは
      // これらのフラグで示します。提供していない操作を公示すると、
      // クライアントは仕様どおりに使っても呼び出しに失敗します。
      streaming: false,
      pushNotifications: false,
      extendedAgentCard: true,
      extensions: [
        {
          uri: QWEN_A2A_EXTENSION_URI,
          description: A2A_EXTENSION_DESCRIPTION,
          required: false,
        },
      ],
    },
    skills,
  };
}
