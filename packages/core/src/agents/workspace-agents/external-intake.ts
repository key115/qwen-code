/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * 外部タスクと依頼した呼び出し元の対応関係を管理します。
 * A2A のプロトコル側は `a2a-contract.ts` に定義し、このファイルは永続化を担当します。外部タスクはチャットセッション内のエージェント実行ですが、セッションにも実行にも外部の依頼主の情報はありません。そのため呼び出し元ごとに `<agentsDir>/a2a/<callerId>.json` を用意し、モード 0600 でワークスペースのロック下に保存します。守るのは、再試行で作業を二重に開始しないことと、ほかの呼び出し元の作業を閲覧・操作・続行できないことです。
 * 受付は 3 段階です。まずリクエストキーを予約し、次にロック外でセッションを作成してメッセージを投稿し、最後に実行を記録します。実行の開始をロック内で行わないのは、オーケストレーターも実行の保存に同じロックを使い、入れ子を認めないためです。実行を記録する前に止まった予約は、同じ依頼の再試行で引き継ぎ、複製しません。
 * @fileoverview Which external tasks belong to which caller.
 *
 * The protocol half of A2A is frozen in `a2a-contract.ts`; this is the store
 * half. An external task is an agent run in a chat session (see the contract),
 * and neither the session nor the run knows who outside asked for it, so this
 * file is what does: one JSON file per caller at `<agentsDir>/a2a/<callerId>.json`,
 * mode 0600, written under the workspace lock. It has to get two things right,
 * both about persistence rather than about A2A:
 *
 *   - a retry must not produce a second piece of work, and
 *   - one caller must not be able to read, steer or continue another's.
 *
 * Accepting work is three steps, because starting the run cannot happen
 * inside the lock (the orchestrator persists runs under the same lock, which
 * refuses to nest): reserve the request key, then create the session and post
 * the message outside the lock, then record the run. A reservation without a
 * run is resumed by a retry of the same request, never duplicated.
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { atomicWriteJSON } from '../../utils/atomicFileWrite.js';
import { isNodeError } from '../../utils/errors.js';
import type { SessionAgentRunStatus } from '../session-agents/contract.js';
import { isValidSessionAgentsSessionId } from '../session-agents/binding-store.js';
import { externalRequestKey, type A2ATaskState } from './a2a-contract.js';
import {
  STORE_DIR_MODE,
  STORE_FILE_OPTIONS,
  getAgentsDir,
  isValidId,
  withAgentStoreTransaction,
} from './store.js';

const A2A_DIRNAME = 'a2a';

export const A2A_CALLER_FILE_SCHEMA_VERSION = 1 as const;

/** The first terminal view of a task, kept so it outlives the run's records. （タスクが最初に終端状態に達したときの情報を保持し、実行の元レコードが消えた後にも参照できるようにします。） */
export interface ExternalTaskResult {
  state: A2ATaskState;
  /** Epoch ms the task reached that state. （タスクがその状態に達した時刻をエポックからのミリ秒で表します。） */
  at: number;
  /** The granted agent's reply. （許可対象のエージェントが返した回答です。） */
  answer?: string;
  error?: string;
  localStatus?: SessionAgentRunStatus;
  tokensUsed?: number;
}

/** One accepted (or reserved) external message. （受け付け済み、または予約済みの外部メッセージ 1 件です。） */
export interface ExternalTaskEntry {
  /** {@link externalRequestKey} of the request. （このリクエストの {@link externalRequestKey} です。） */
  key: string;
  /** Digest of what was asked; a reused key with another digest is refused. （依頼内容のダイジェストです。同じキーでダイジェストが異なる依頼は拒否します。） */
  contentHash: string;
  agentId: string;
  messageId: string;
  createdAt: number;
  /** The chat session (A2A `contextId`); absent until it exists. （チャットセッションの ID（A2A の `contextId`）です。セッションを作成するまでは未設定です。） */
  sessionId?: string;
  /**
   * The agent run (A2A task id); absent until the post was accepted. Two
   * entries share one when the second message arrived while the first run
   * was still queued: the orchestrator coalesces them into one run.
   *
   * 日本語
   * エージェントの実行 ID（A2A のタスク ID）です。投稿の受付までは未設定です。最初の実行がまだキューにある間に 2 件目のメッセージが届いた場合、オーケストレーターが 1 件の実行にまとめるため、2 つのエントリが同じ実行 ID を共有します。
   */
  taskId?: string;
  result?: ExternalTaskResult;
}

/** A chat session the daemon created for this caller and agent. （デーモンがこの呼び出し元とエージェントのために作成したチャットセッションです。） */
export interface ExternalContextEntry {
  sessionId: string;
  agentId: string;
  createdAt: number;
}

/** On disk: `<agentsDir>/a2a/<callerId>.json`, mode 0600. （ディスク上の保存先は `<agentsDir>/a2a/<callerId>.json`、モードは 0600 です。） */
export interface ExternalCallerFile {
  schemaVersion: typeof A2A_CALLER_FILE_SCHEMA_VERSION;
  callerId: string;
  contexts: ExternalContextEntry[];
  tasks: ExternalTaskEntry[];
}

/**
 * Raised when a caller reuses a key for different content.
 *
 * Its own class because the transport has to answer this one differently from
 * every other failure: it is not "your request failed", it is "you already used
 * this id for something else", and a caller that cannot tell those apart will
 * retry forever.
 *
 * 日本語
 * 呼び出し元が同じキーを異なる内容で再使用したときに送出します。
 * トランスポートが通常の失敗と区別して「その ID は別の依頼で使用済み」と応答できるよう、独自のエラークラスを用意します。区別できないと、呼び出し元が際限なく再試行してしまいます。
 */
export class ExternalIntakeConflictError extends Error {
  constructor(
    readonly key: string,
    readonly existingTaskId: string | undefined,
  ) {
    super(
      `Request key already accepted for different content${existingTaskId ? ` (task ${existingTaskId})` : ''}`,
    );
    this.name = 'ExternalIntakeConflictError';
  }
}

/**
 * Raised for a `contextId` that is not a session this caller was given for
 * this agent. One answer for "no such session" and "someone else's".
 *
 * 日本語
 * `contextId` が、対象エージェントについてこの呼び出し元に割り当てられたセッションでなければ送出します。「存在しないセッション」と「別の呼び出し元のセッション」には同じ結果を返します。
 */
export class ExternalIntakeUnknownContextError extends Error {
  constructor() {
    super('Unknown contextId.');
    this.name = 'ExternalIntakeUnknownContextError';
  }
}

export interface ExternalSubmission {
  /** Stable id of the authenticated caller, from the transport's auth. （トランスポートの認証で確認した呼び出し元の、安定した ID です。） */
  callerId: string;
  /** The local agent this work is aimed at. （この作業の対象となるローカルエージェントです。） */
  targetAgentId: string;
  /** `Message.messageId` as the caller minted it. （呼び出し元が発行した `Message.messageId` です。） */
  messageId: string;
  text: string;
  /** Continue in this chat session; absent starts a new one. （続行するチャットセッションです。省略すると新しいセッションを開始します。） */
  contextId?: string;
}

export type ExternalReservation =
  /** The same request was accepted before; nothing more to do. （同じ依頼を以前に受け付けているため、追加の処理は不要です。） */
  | { outcome: 'duplicate'; entry: ExternalTaskEntry }
  /** New, or a retry of a request whose run was never recorded. （新しい依頼か、実行を記録する前に中断した依頼の再試行です。） */
  | { outcome: 'reserved'; entry: ExternalTaskEntry };

export function getExternalCallersDir(projectRoot: string): string {
  return path.join(getAgentsDir(projectRoot), A2A_DIRNAME);
}

export function getExternalCallerFilePath(
  projectRoot: string,
  callerId: string,
): string {
  // Caller ids come from grants, which hold the same pattern; anything else
  // could escape the directory.
  //
  // 日本語
  // 呼び出し元の ID は権限付与に由来し、そこでも同じ形式を要求しています。
  // この制限により、ファイルを所定のディレクトリ内に保ちます。
  if (!isValidId(callerId)) {
    throw new Error(`Invalid caller id: ${JSON.stringify(callerId)}`);
  }
  return path.join(getExternalCallersDir(projectRoot), `${callerId}.json`);
}

function emptyCallerFile(callerId: string): ExternalCallerFile {
  return {
    schemaVersion: A2A_CALLER_FILE_SCHEMA_VERSION,
    callerId,
    contexts: [],
    tasks: [],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isValidResult(value: unknown): boolean {
  return (
    value === undefined ||
    (isRecord(value) &&
      typeof value['state'] === 'string' &&
      isFiniteNumber(value['at']) &&
      isOptionalString(value['answer']) &&
      isOptionalString(value['error']) &&
      isOptionalString(value['localStatus']) &&
      (value['tokensUsed'] === undefined ||
        isFiniteNumber(value['tokensUsed'])))
  );
}

function isValidTaskEntry(value: unknown): value is ExternalTaskEntry {
  return (
    isRecord(value) &&
    typeof value['key'] === 'string' &&
    typeof value['contentHash'] === 'string' &&
    typeof value['agentId'] === 'string' &&
    typeof value['messageId'] === 'string' &&
    isFiniteNumber(value['createdAt']) &&
    (value['sessionId'] === undefined ||
      isValidSessionAgentsSessionId(value['sessionId'])) &&
    isOptionalString(value['taskId']) &&
    isValidResult(value['result'])
  );
}

function isValidContextEntry(value: unknown): value is ExternalContextEntry {
  return (
    isRecord(value) &&
    isValidSessionAgentsSessionId(value['sessionId']) &&
    typeof value['agentId'] === 'string' &&
    isFiniteNumber(value['createdAt'])
  );
}

/**
 * Parses a caller file read from disk. Refuses rather than repairs: treating
 * an unreadable file as empty would forget every idempotency key in it, and
 * a retry would then start the work a second time.
 *
 * 日本語
 * ディスクから読み込んだ呼び出し元のファイルを解析します。不正な場合は自動修復せず拒否します。読めないファイルを空とみなすと、保存済みの冪等性キーをすべて忘れ、再試行が作業を二重に開始してしまうためです。
 */
export function parseExternalCallerFile(
  value: unknown,
  callerId: string,
  filePath: string,
): ExternalCallerFile {
  if (!isRecord(value)) {
    throw new Error(`Malformed A2A caller file ${filePath}.`);
  }
  if (value['schemaVersion'] !== A2A_CALLER_FILE_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported A2A caller file schema version ${JSON.stringify(value['schemaVersion'])} in ${filePath}; this build supports version ${A2A_CALLER_FILE_SCHEMA_VERSION}.`,
    );
  }
  if (value['callerId'] !== callerId) {
    throw new Error(
      `A2A caller file ${filePath} names caller ${JSON.stringify(value['callerId'])}, not ${callerId}.`,
    );
  }
  const contexts = value['contexts'];
  const tasks = value['tasks'];
  if (
    !Array.isArray(contexts) ||
    !contexts.every(isValidContextEntry) ||
    !Array.isArray(tasks) ||
    !tasks.every(isValidTaskEntry)
  ) {
    throw new Error(`Malformed A2A caller file ${filePath}.`);
  }
  return {
    schemaVersion: A2A_CALLER_FILE_SCHEMA_VERSION,
    callerId,
    contexts: contexts as ExternalContextEntry[],
    tasks: tasks as ExternalTaskEntry[],
  };
}

/**
 * One caller's file. Read without the lock: writes are atomic renames, and a
 * reader only ever needs a consistent snapshot. Absent is an empty file.
 *
 * 日本語
 * 呼び出し元 1 件分のファイルです。書き込みはアトミックな名前変更で確定し、読み手には一貫したスナップショットがあればよいので、ロックなしで読みます。ファイルがまだない場合は空として扱います。
 */
export async function readExternalCallerFile(
  projectRoot: string,
  callerId: string,
): Promise<ExternalCallerFile> {
  const filePath = getExternalCallerFilePath(projectRoot, callerId);
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf-8');
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      return emptyCallerFile(callerId);
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(
      `Malformed JSON in ${filePath} — fix or delete the file; refusing to treat it as empty.`,
    );
  }
  return parseExternalCallerFile(parsed, callerId, filePath);
}

/**
 * Read-modify-write under the workspace lock. Must not be called from inside
 * another agent store transaction: the lock refuses to nest.
 *
 * 日本語
 * ワークスペースのロック下で読み取り、変更、書き込みを行います。ロックは入れ子にできないため、別のエージェントストアのトランザクション内から呼ぶことはできません。
 */
async function updateExternalCallerFile<T>(
  projectRoot: string,
  callerId: string,
  mutate: (file: ExternalCallerFile) => T,
): Promise<T> {
  const filePath = getExternalCallerFilePath(projectRoot, callerId);
  return withAgentStoreTransaction(projectRoot, async () => {
    const file = await readExternalCallerFile(projectRoot, callerId);
    const result = mutate(file);
    // Validate what is about to be written with the rules a read uses, so a
    // bad in-memory value fails here rather than wedging the next read.
    //
    // 日本語
    // 書き込もうとしている値を、読み取り時と同じ規則で検証します。
    // これにより、不正なメモリ上の値をここで拒否し、次の読み取りができなくなるのを防ぎます。
    parseExternalCallerFile(file, callerId, filePath);
    await fs.mkdir(getExternalCallersDir(projectRoot), {
      recursive: true,
      mode: STORE_DIR_MODE,
    });
    await atomicWriteJSON(filePath, file, STORE_FILE_OPTIONS);
    return result;
  });
}

/**
 * The digest that decides whether a repeated key is the same request.
 *
 * Length-prefixed for the same reason the key itself is: these are strings
 * from outside, and joining them with a separator would let a caller move
 * content across field boundaries without changing the digest. The context
 * is part of it: the same message id sent into another session is a
 * different request.
 *
 * 日本語
 * 同じキーの依頼が前回と同一かを判断するダイジェストです。
 * キー自体と同様に、外部から来た文字列の各フィールドに長さを付け、境界が一意に定まる形式で計算します。コンテキストも含めるため、同じメッセージ ID でも別のセッション宛てなら別の依頼として扱います。
 */
function contentHashOf(submission: ExternalSubmission): string {
  const hash = createHash('sha256');
  for (const part of [submission.text, submission.contextId ?? '']) {
    hash.update(`${part.length}:${part}`);
  }
  return hash.digest('hex');
}

/**
 * Step 1: reserve the request key, or recognise the request as a retry.
 *
 * The lookup and the reservation are one write. Split across two, a retry
 * arriving between them would be looked up, not found, and accepted a second
 * time — which is exactly the failure the key exists to prevent.
 *
 * 日本語
 * 手順 1。リクエストキーを予約するか、以前の依頼の再試行であると識別します。
 * 検索と予約を 1 回の書き込みで処理します。途中に別の再試行があっても同じ依頼を二重に受け付けないためです。
 */
export async function reserveExternalSubmission(
  projectRoot: string,
  submission: ExternalSubmission,
): Promise<ExternalReservation> {
  const key = externalRequestKey({
    callerId: submission.callerId,
    targetAgentId: submission.targetAgentId,
    messageId: submission.messageId,
  });
  const contentHash = contentHashOf(submission);
  return updateExternalCallerFile(
    projectRoot,
    submission.callerId,
    (file): ExternalReservation => {
      const existing = file.tasks.find((entry) => entry.key === key);
      if (existing) {
        if (existing.contentHash !== contentHash) {
          throw new ExternalIntakeConflictError(key, existing.taskId);
        }
        // Deliberately does not post the message again. A retry means the
        // caller did not hear the answer, not that it wants the work twice.
        //
        // 日本語
        // メッセージは意図して再投稿しません。再試行は前回の回答が呼び出し元に届かなかったという意味で、
        // 同じ作業を 2 回依頼するという意味ではありません。
        return existing.taskId
          ? { outcome: 'duplicate', entry: { ...existing } }
          : { outcome: 'reserved', entry: { ...existing } };
      }
      if (
        submission.contextId !== undefined &&
        !file.contexts.some(
          (context) =>
            context.sessionId === submission.contextId &&
            context.agentId === submission.targetAgentId,
        )
      ) {
        throw new ExternalIntakeUnknownContextError();
      }
      const entry: ExternalTaskEntry = {
        key,
        contentHash,
        agentId: submission.targetAgentId,
        messageId: submission.messageId,
        createdAt: Date.now(),
        ...(submission.contextId ? { sessionId: submission.contextId } : {}),
      };
      file.tasks.push(entry);
      return { outcome: 'reserved', entry: { ...entry } };
    },
  );
}

/**
 * Step 2 (new context only): records the chat session created for a
 * reservation. Recorded before the message is posted, so a retry after a
 * crash continues in that session instead of creating another.
 *
 * 日本語
 * 手順 2（新しいコンテキストの場合だけ）。予約のために作成したチャットセッションを記録します。投稿する前に記録するため、その後クラッシュしても、再試行が新規に作らず同じセッションを引き継げます。
 */
export async function attachExternalSession(
  projectRoot: string,
  callerId: string,
  key: string,
  sessionId: string,
): Promise<void> {
  await updateExternalCallerFile(projectRoot, callerId, (file) => {
    const entry = file.tasks.find((candidate) => candidate.key === key);
    if (!entry) throw new Error('External reservation disappeared.');
    entry.sessionId = sessionId;
    if (!file.contexts.some((context) => context.sessionId === sessionId)) {
      file.contexts.push({
        sessionId,
        agentId: entry.agentId,
        createdAt: Date.now(),
      });
    }
  });
}

/**
 * Undoes {@link attachExternalSession} for a session nothing will ever be
 * posted into, because the post was permanently refused. Without it the
 * reservation keeps naming an empty chat session in the owner's list and
 * points every retry at that session. Removing the session itself is the
 * caller's, and must happen after this: the other order leaves a reservation
 * naming a session that is already gone.
 *
 * Drops the context only when no other entry names that session. A context is
 * what makes a `contextId` this caller may continue, so one another task
 * still needs stays.
 *
 * 日本語
 * 恒久的な拒否によって今後も投稿されないセッションについて、{@link attachExternalSession} による対応付けを元に戻します。これをしないと、所有者の一覧に空のチャットセッションが残り、再試行のたびに予約がそこを指します。セッション自体を取り除くのは呼び出し元の責任で、この処理の後に行います。順序が逆だと、予約が存在しないセッションを参照します。
 * コンテキストを取り除くのは、ほかのエントリがそのセッションを参照していない場合だけです。`contextId` をこの呼び出し元が続行できる根拠はコンテキストにあるため、別のタスクがまだ必要とするものは残します。
 */
export async function releaseExternalReservation(
  projectRoot: string,
  callerId: string,
  key: string,
  sessionId: string,
): Promise<void> {
  await updateExternalCallerFile(projectRoot, callerId, (file) => {
    const entry = file.tasks.find((candidate) => candidate.key === key);
    if (!entry || entry.sessionId !== sessionId) return;
    delete entry.sessionId;
    const stillNamed = file.tasks.some(
      (candidate) => candidate.sessionId === sessionId,
    );
    if (stillNamed) return;
    file.contexts = file.contexts.filter(
      (context) => context.sessionId !== sessionId,
    );
  });
}

/** Step 3: records the run the post started. Returns the updated entry. （手順 3。投稿が開始した実行を記録し、更新済みのエントリを返します。） */
export async function completeExternalSubmission(
  projectRoot: string,
  callerId: string,
  key: string,
  taskId: string,
): Promise<ExternalTaskEntry> {
  return updateExternalCallerFile(projectRoot, callerId, (file) => {
    const entry = file.tasks.find((candidate) => candidate.key === key);
    if (!entry) throw new Error('External reservation disappeared.');
    entry.taskId = taskId;
    return { ...entry };
  });
}

/**
 * Keeps the first terminal view of a task, on every entry that names it.
 * Never overwrites one already kept unless `replace`: the owner retried a
 * failed run and the retry has ended.
 *
 * 日本語
 * タスクの最初の終端状態を、そのタスクを参照するすべてのエントリで保持します。すでに保持した値を上書きするのは `replace` を指定したときだけです。所有者が失敗した実行を再試行し、その試行も終了した場合に使います。
 */
export async function recordExternalTaskResult(
  projectRoot: string,
  callerId: string,
  taskId: string,
  result: ExternalTaskResult,
  options: { replace?: boolean } = {},
): Promise<ExternalTaskResult> {
  return updateExternalCallerFile(projectRoot, callerId, (file) => {
    const entries = file.tasks.filter((entry) => entry.taskId === taskId);
    const kept =
      (options.replace
        ? undefined
        : entries.find((entry) => entry.result)?.result) ?? result;
    for (const entry of entries) entry.result = kept;
    return kept;
  });
}

/**
 * One task, if it is this caller's.
 *
 * Returns `undefined` for "no such task" and for "not yours" alike. The
 * transport must not distinguish them either: a caller able to tell a task
 * exists but belongs to someone else can enumerate another client's work.
 *
 * 日本語
 * この呼び出し元が所有していればタスクを 1 件返します。
 * 存在しない場合と、別の呼び出し元が所有する場合はいずれも `undefined` を返します。トランスポートの応答でも両者を区別せず、ほかの利用者の作業の存在を開示しないようにします。
 */
export async function getExternalTaskForCaller(
  projectRoot: string,
  callerId: string,
  taskId: string,
): Promise<ExternalTaskEntry | undefined> {
  if (!isValidId(callerId) || !taskId) return undefined;
  const file = await readExternalCallerFile(projectRoot, callerId);
  return file.tasks.find((entry) => entry.taskId === taskId);
}

/**
 * This caller's accepted tasks for one agent, oldest first, one entry per
 * task (coalesced messages share a task).
 *
 * 日本語
 * この呼び出し元について、1 つのエージェントが受け付けたタスクを古い順に返します。タスクごとに 1 エントリで、統合されたメッセージは同じタスクを共有します。
 */
export async function listExternalTasksForCaller(
  projectRoot: string,
  callerId: string,
  agentId: string,
): Promise<ExternalTaskEntry[]> {
  if (!isValidId(callerId)) return [];
  const file = await readExternalCallerFile(projectRoot, callerId);
  const seen = new Set<string>();
  const tasks: ExternalTaskEntry[] = [];
  for (const entry of file.tasks) {
    if (entry.agentId !== agentId || !entry.taskId) continue;
    if (seen.has(entry.taskId)) continue;
    seen.add(entry.taskId);
    tasks.push(entry);
  }
  return tasks;
}
