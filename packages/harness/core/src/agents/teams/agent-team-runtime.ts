/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: エージェントチームの永続状態をファイルシステム上で管理する「データ層」。
// 保存場所（<設定ホーム>/teams/<エンコード済みチーム名>/）:
//   - config.json          … チームの名簿（roster）。リーダーのセッション ID とメンバー一覧・状態
//   - .lock                … 名簿更新用のロックファイル
//   - inboxes/<メンバー>.json（+ .lock）… メンバーごとの受信箱（未読メッセージの配列）
// 複数のエージェント（同一プロセス内の並行処理や、別プロセスの可能性も含む）が同時に読み書きするため、
// すべての更新は proper-lockfile によるファイルロック内で「読む → 変更 → 書く」を行う。
// 主な呼び出し元: config/config.ts（チームの初期化・削除）、agents/subagent-tool.ts（メンバー予約・状態更新）、
// agents/teams/agent-team-tools.ts（メッセージ送受信）、agent-team-wakeup.ts / agent-team-hook-coordinator.ts など。

import {
  isSameBusiness,
  type BusinessInfo,
} from '../../qoder/business-info.js';
import { existsSync } from 'node:fs';
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import {
  mkdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { lock } from 'proper-lockfile';
import { getConfigHomeDir } from '../../utils/paths.js';
import { isNodeError } from '../../utils/errors.js';
import { runLogger } from '../../utils/runLogger.js';
import { AGENT_COLORS, type AgentColor } from '../types.js';

// 【補足】リーダー（メインエージェント）の予約済みメンバー名。リーダーの agentId はセッション ID になる。
export const TEAM_LEAD_MEMBER_NAME = 'team-lead';

// 【補足】メンバーの状態: running（実行中）/ idle（待機中、起こせる）/ stopped（停止済み、起こせない）。
export type TeamMemberStatus = 'running' | 'idle' | 'stopped';

// 【補足】名簿（config.json）に保存されるメンバー 1 人分の情報。
// agentId は通常 `<名前>@<チーム名>`、taskId はタスクレジストリ上のタスク ID、
// joinedAt / updatedAt / idleSince は ISO 8601 形式の時刻文字列。
export interface AgentTeamMember {
  name: string;
  agentId: string;
  taskId?: string;
  agentType: string;
  /** Teammate 首次启动时解析出的模型。 （チームメイトの初回起動時に解決されたモデル。再開時もこのモデルを使う。） */
  resolvedModel?: string;
  sessionId: string;
  status: TeamMemberStatus;
  color?: AgentColor;
  description?: string;
  prompt?: string;
  cwd?: string;
  worktreePath?: string;
  joinedAt: string;
  updatedAt: string;
  idleSince?: string;
}

// 【補足】チームの名簿全体。leadSessionId でどのセッションのチームかを識別する。
export interface AgentTeamConfig {
  name: string;
  leadSessionId: string;
  createdAt: string;
  updatedAt: string;
  members: AgentTeamMember[];
}

// 【補足】受信箱に保存される 1 通のメッセージ。businessInfo / customContext は送信時の業務コンテキストで、
// 受信側が同じ業務のメッセージだけをまとめて処理するために使う。
export interface TeamMailboxMessage {
  businessInfo?: Readonly<BusinessInfo>;
  customContext?: Readonly<Record<string, string>>;
  id: string;
  from: string;
  to: string;
  text: string;
  summary?: string;
  timestamp: string;
  read: boolean;
  color?: AgentColor;
}

// 【補足】以下 3 つの型は、メンバー予約（reserveAgentTeamMember）の失敗を分類するためのもの。
//   - FailureStage: どの段階で失敗したか（ロック準備 → 取得 → 名簿読込 → 検証 → 書込 → 不変条件確認 → ロック解放）
//   - ErrorCode: 具体的な失敗理由
//   - CommitState: 名簿への書き込みが行われたか（not_written / unknown / written）。
//     書き込み済みなら、呼び出し元は予約したメンバーをロールバック（削除）する必要がある。
export type AgentTeamReservationFailureStage =
  | 'lock_prepare'
  | 'lock_acquire'
  | 'roster_read'
  | 'roster_validate'
  | 'roster_write'
  | 'reservation_invariant'
  | 'lock_release';

export type AgentTeamReservationErrorCode =
  | 'roster_lock_prepare_failed'
  | 'roster_lock_timeout'
  | 'roster_lock_acquire_failed'
  | 'team_not_found'
  | 'roster_parse_failed'
  | 'roster_read_failed'
  | 'roster_schema_invalid'
  | 'lead_session_mismatch'
  | 'invalid_member_name'
  | 'reserved_member_name'
  | 'roster_write_failed'
  | 'reservation_invariant_failed'
  | 'roster_lock_release_failed';

export type AgentTeamReservationCommitState =
  | 'not_written'
  | 'unknown'
  | 'written';

// 【補足】判定に使ってよい既知のファイルシステムエラーコードの一覧（ホワイトリスト）。
// 想定外の値をそのまま扱わないようにするため。現状は ELOCKED（ロック取得タイムアウト）の判定に使う。
const SAFE_FILESYSTEM_ERROR_CODES = new Set([
  'EACCES',
  'EBUSY',
  'EDQUOT',
  'EEXIST',
  'EIO',
  'EISDIR',
  'ELOCKED',
  'EMFILE',
  'ENFILE',
  'ENOENT',
  'ENOSPC',
  'ENOTDIR',
  'EPERM',
  'EROFS',
]);

function getSafeFilesystemErrorCode(error: unknown): string | undefined {
  if (
    !isNodeError(error) ||
    typeof error.code !== 'string' ||
    !SAFE_FILESYSTEM_ERROR_CODES.has(error.code)
  ) {
    return undefined;
  }
  return error.code;
}

/**
 * Classifies roster failures and identifies committed reservations for rollback.
 *
 * 日本語
 * 名簿（roster）操作の失敗を分類し、ロールバックが必要な「書き込み済みの予約」を特定する。
 *
 * 【補足】`#reservedAgentId` の `#` は ECMAScript の真のプライベートフィールド（実行時にも外部から
 * アクセス不可。TypeScript の `private` は型チェック時のみの制限）。値は
 * getReservedAgentIdForRollback() 経由でだけ読める。agents/subagent-tool.ts が起動失敗時の
 * ロールバックでこれを使う。`super(message, { cause })` は原因となった例外を連鎖させる
 * （Java の `new Exception(msg, cause)` に相当）。
 */
export class AgentTeamReservationError extends Error {
  readonly stage: AgentTeamReservationFailureStage;
  readonly code: AgentTeamReservationErrorCode;
  readonly commitState: AgentTeamReservationCommitState;
  readonly #reservedAgentId?: string;

  constructor(params: {
    message: string;
    stage: AgentTeamReservationFailureStage;
    code: AgentTeamReservationErrorCode;
    commitState: AgentTeamReservationCommitState;
    cause?: unknown;
    reservedAgentId?: string;
  }) {
    super(params.message, { cause: params.cause });
    this.name = 'AgentTeamReservationError';
    this.stage = params.stage;
    this.code = params.code;
    this.commitState = params.commitState;
    this.#reservedAgentId = params.reservedAgentId;
  }

  getReservedAgentIdForRollback(): string | undefined {
    return this.#reservedAgentId;
  }
}

// 【補足】proper-lockfile のロック設定。取得失敗時は 5〜100ms 間隔で最大 30 回リトライする
// （それでも取れなければ ELOCKED エラー）。realpath: false はロック対象パスのシンボリックリンク解決をしない指定。
const LOCK_OPTIONS = {
  retries: {
    retries: 30,
    minTimeout: 5,
    maxTimeout: 100,
  },
  realpath: false,
};

function nowIso(): string {
  return new Date().toISOString();
}

// 【補足】チーム名・メンバー名をファイル名として安全な文字列に変換する。
// UTF-8 → Base64 にし、さらにファイル名で問題になる `+` `/` を `-` `_` に置換、末尾の `=` を除去
// （URL-safe Base64）。`..` や `/` を含む名前によるパストラバーサルを防ぎ、大文字小文字の違いも保持する。
// 例: 'alpha' → 'v-YWxwaGE'
export function sanitizeTeamPathComponent(value: string): string {
  const encoded = Buffer.from(value, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
  return `v-${encoded}`;
}

export function getAgentTeamsDir(): string {
  return path.join(getConfigHomeDir(), 'teams');
}

export function getAgentTeamDir(teamName: string): string {
  return path.join(getAgentTeamsDir(), sanitizeTeamPathComponent(teamName));
}

export function getAgentTeamConfigPath(teamName: string): string {
  return path.join(getAgentTeamDir(teamName), 'config.json');
}

function getTeamLockPath(teamName: string): string {
  return path.join(getAgentTeamDir(teamName), '.lock');
}

function getTeamInboxDir(teamName: string): string {
  return path.join(getAgentTeamDir(teamName), 'inboxes');
}

function getTeamInboxPath(teamName: string, memberName: string): string {
  return path.join(
    getTeamInboxDir(teamName),
    `${sanitizeTeamPathComponent(memberName)}.json`,
  );
}

// 【補足】ロック対象のファイルを用意する（proper-lockfile は既存ファイルに対してロックを取るため）。
// flag 'wx' は「存在しなければ作成、存在すればエラー」。他の処理と同時に作成して EEXIST になっても問題ないので無視する。
async function ensureLockFile(lockPath: string): Promise<void> {
  await mkdir(path.dirname(lockPath), { recursive: true });
  if (!existsSync(lockPath)) {
    try {
      await writeFile(lockPath, '', { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (!isNodeError(error) || error.code !== 'EEXIST') {
        throw error;
      }
    }
  }
}

// 【補足】ファイルロックを取得して action を実行し、finally で必ず解放する
// （Java の try-with-resources / synchronized ブロックに相当する、プロセスをまたぐ排他制御）。
async function withFileLock<T>(
  lockPath: string,
  action: () => Promise<T>,
): Promise<T> {
  await ensureLockFile(lockPath);
  const release = await lock(lockPath, LOCK_OPTIONS);
  try {
    return await action();
  } finally {
    await release();
  }
}

// 【補足】JSON ファイルを読む。ファイルが無ければ null。それ以外の読み込みエラーや JSON 構文エラーは例外を投げる。
// `as T` は型アサーション（実行時の検証は行わない。Java のキャストと違い失敗しても例外にならない）。
async function readJsonFile<T>(filePath: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(filePath, 'utf8')) as T;
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(value, null, 2), 'utf8');
}

// 【補足】名簿にメンバーを追加または更新（upsert）した新しい名簿オブジェクトを返す（元のオブジェクトは変更しない）。
// 名前は大文字小文字を区別せずに照合する。既存なら既存の値に上書きマージし、新規なら joinedAt を付ける。
// idle 以外の状態では idleSince を削除する。
// `Omit<AgentTeamMember, 'joinedAt' | 'updatedAt'>` は、指定したプロパティを除いた型を作るユーティリティ型。
function upsertMember(
  config: AgentTeamConfig,
  member: Omit<AgentTeamMember, 'joinedAt' | 'updatedAt'>,
): AgentTeamConfig {
  const timestamp = nowIso();
  const index = config.members.findIndex(
    (entry) => entry.name.toLowerCase() === member.name.toLowerCase(),
  );
  const nextMember: AgentTeamMember =
    index >= 0
      ? {
          ...config.members[index],
          ...member,
          updatedAt: timestamp,
        }
      : {
          ...member,
          joinedAt: timestamp,
          updatedAt: timestamp,
        };
  if (nextMember.status !== 'idle') {
    delete nextMember.idleSince;
  }
  const members = [...config.members];
  if (index >= 0) {
    members[index] = nextMember;
  } else {
    members.push(nextMember);
  }
  return {
    ...config,
    members,
    updatedAt: timestamp,
  };
}

// 【補足】ファイルから読んだ名簿が、予約処理に必要な最低限の構造を満たすか検査する
// （ファイルが手で編集されたり壊れたりしている場合への防御）。
function hasValidReservationRosterShape(
  value: AgentTeamConfig,
): boolean {
  return (
    typeof value.leadSessionId === 'string' &&
    Array.isArray(value.members) &&
    value.members.every(
      (member) =>
        typeof member === 'object' &&
        member !== null &&
        typeof member.name === 'string' &&
        typeof member.agentId === 'string',
    )
  );
}

// 【補足】チームを用意する（無ければ作成）。リーダーを running 状態のメンバーとして登録・更新する。
// config/config.ts からセッションのチーム初期化時に呼ばれる。
export async function ensureAgentTeam(params: {
  teamName: string;
  leadSessionId: string;
}): Promise<AgentTeamConfig> {
  return withFileLock(getTeamLockPath(params.teamName), async () => {
    const configPath = getAgentTeamConfigPath(params.teamName);
    const existing = await readJsonFile<AgentTeamConfig>(configPath);
    const timestamp = nowIso();
    const base: AgentTeamConfig =
      existing ?? {
        name: params.teamName,
        leadSessionId: params.leadSessionId,
        createdAt: timestamp,
        updatedAt: timestamp,
        members: [],
      };
    const next = upsertMember(base, {
      name: TEAM_LEAD_MEMBER_NAME,
      agentId: params.leadSessionId,
      agentType: 'team-lead',
      sessionId: params.leadSessionId,
      status: 'running',
    });
    await writeJsonFile(configPath, next);
    return next;
  });
}

// 【補足】名簿を読む（ロックなし）。存在しなければ null。読むだけなので排他制御は省略している。
export async function readAgentTeamConfig(
  teamName: string,
): Promise<AgentTeamConfig | null> {
  return readJsonFile<AgentTeamConfig>(getAgentTeamConfigPath(teamName));
}

// 【補足】メンバーを追加・更新する。名簿が無ければリーダーだけを含む名簿を新規作成してから追加する。
export async function upsertAgentTeamMember(params: {
  teamName: string;
  leadSessionId: string;
  member: Omit<AgentTeamMember, 'joinedAt' | 'updatedAt'>;
}): Promise<AgentTeamConfig> {
  return withFileLock(getTeamLockPath(params.teamName), async () => {
    const timestamp = nowIso();
    const current =
      (await readJsonFile<AgentTeamConfig>(
        getAgentTeamConfigPath(params.teamName),
      )) ??
      {
        name: params.teamName,
        leadSessionId: params.leadSessionId,
        createdAt: timestamp,
        updatedAt: timestamp,
        members: [
          {
            name: TEAM_LEAD_MEMBER_NAME,
            agentId: params.leadSessionId,
            agentType: 'team-lead',
            sessionId: params.leadSessionId,
            status: 'running',
            joinedAt: timestamp,
            updatedAt: timestamp,
          },
        ],
      };
    const next = upsertMember(current, params.member);
    await writeJsonFile(getAgentTeamConfigPath(params.teamName), next);
    return next;
  });
}

// 【補足】新しいチームメイトの名前・ID・色を名簿上に予約する（チームメイト起動前に agents/subagent-tool.ts から呼ばれる）。
// 手順:
//   1. ロックファイルを準備してロックを取得（失敗段階ごとに AgentTeamReservationError を投げる）。
//   2. 名簿を読み、存在・構造・リーダーのセッション一致を検証。
//   3. 名前を検証・正規化: 制御文字は拒否、`@` は `-` に置換（agentId の区切り文字と衝突するため）、
//      'main'（SendMessage でメイン会話を表す予約名）は拒否。既存名と重複すれば `-2`, `-3`… を付ける。
//   4. リーダー以外のメンバー数に応じて AGENT_COLORS から色を順番に割り当てる。
//   5. agentId を `<名前>@<チーム名>` で生成し、名簿に書き込む。
//   6. ロックを解放。予約処理が失敗していた場合は解放失敗をログに留め、元のエラーを優先して投げる。
// 書き込み後の失敗は commitState: 'written' / 'unknown' と reservedAgentId を持たせ、呼び出し元がロールバックできるようにする。
export async function reserveAgentTeamMember(params: {
  teamName: string;
  leadSessionId: string;
  member: Omit<
    AgentTeamMember,
    'agentId' | 'joinedAt' | 'updatedAt' | 'color'
  > & { agentId?: string };
}): Promise<{ config: AgentTeamConfig; member: AgentTeamMember }> {
  const lockPath = getTeamLockPath(params.teamName);
  try {
    await ensureLockFile(lockPath);
  } catch (error) {
    throw new AgentTeamReservationError({
      message: 'Failed to prepare the Agent Team roster lock.',
      stage: 'lock_prepare',
      code: 'roster_lock_prepare_failed',
      commitState: 'not_written',
      cause: error,
    });
  }

  let release: () => Promise<void>;
  try {
    release = await lock(lockPath, LOCK_OPTIONS);
  } catch (error) {
    throw new AgentTeamReservationError({
      message: 'Failed to acquire the Agent Team roster lock.',
      stage: 'lock_acquire',
      code:
        getSafeFilesystemErrorCode(error) === 'ELOCKED'
          ? 'roster_lock_timeout'
          : 'roster_lock_acquire_failed',
      commitState: 'not_written',
      cause: error,
    });
  }

  let result: { config: AgentTeamConfig; member: AgentTeamMember } | undefined;
  let reservationError: unknown;
  let generatedAgentId: string | undefined;
  let rosterWritten = false;
  try {
    const configPath = getAgentTeamConfigPath(params.teamName);
    let current: AgentTeamConfig | null;
    try {
      current = await readJsonFile<AgentTeamConfig>(configPath);
    } catch (error) {
      throw new AgentTeamReservationError({
        message:
          error instanceof SyntaxError
            ? 'The Agent Team roster contains invalid JSON.'
            : 'Failed to read the Agent Team roster.',
        stage: 'roster_read',
        code:
          error instanceof SyntaxError
            ? 'roster_parse_failed'
            : 'roster_read_failed',
        commitState: 'not_written',
        cause: error,
      });
    }
    if (!current) {
      throw new AgentTeamReservationError({
        message: `Agent Team "${params.teamName}" is not initialized for session "${params.leadSessionId}".`,
        stage: 'roster_read',
        code: 'team_not_found',
        commitState: 'not_written',
      });
    }
    if (!hasValidReservationRosterShape(current)) {
      throw new AgentTeamReservationError({
        message: 'The Agent Team roster has an invalid structure.',
        stage: 'roster_validate',
        code: 'roster_schema_invalid',
        commitState: 'not_written',
      });
    }
    if (current.leadSessionId !== params.leadSessionId) {
      throw new AgentTeamReservationError({
        message: `Agent Team "${params.teamName}" belongs to a different session.`,
        stage: 'roster_validate',
        code: 'lead_session_mismatch',
        commitState: 'not_written',
      });
    }
    // 【補足】\p{Cc} は Unicode の制御文字カテゴリ（u フラグで Unicode プロパティエスケープが使える）。
    if (/\p{Cc}/u.test(params.member.name)) {
      throw new AgentTeamReservationError({
        message:
          'Invalid name: control characters are not allowed in agent names.',
        stage: 'roster_validate',
        code: 'invalid_member_name',
        commitState: 'not_written',
      });
    }
    const normalizedName = params.member.name.replaceAll('@', '-');
    if (normalizedName === 'main') {
      throw new AgentTeamReservationError({
        message:
          '"main" is a reserved recipient name because SendMessage routes it to the main conversation.',
        stage: 'roster_validate',
        code: 'reserved_member_name',
        commitState: 'not_written',
      });
    }
    const existingNames = new Set(
      current.members.map((member) => member.name.toLowerCase()),
    );
    let assignedName = normalizedName;
    if (existingNames.has(assignedName.toLowerCase())) {
      let suffix = 2;
      while (existingNames.has(`${normalizedName}-${suffix}`.toLowerCase())) {
        suffix++;
      }
      assignedName = `${normalizedName}-${suffix}`;
    }

    const assignedCount = current.members.filter(
      (member) => member.name !== TEAM_LEAD_MEMBER_NAME,
    ).length;
    const color = AGENT_COLORS[assignedCount % AGENT_COLORS.length];
    const agentId =
      params.member.agentId ?? `${assignedName}@${params.teamName}`;
    generatedAgentId = agentId;
    const next = upsertMember(current, {
      ...params.member,
      name: assignedName,
      agentId,
      color,
    });
    try {
      await writeJsonFile(configPath, next);
    } catch (error) {
      throw new AgentTeamReservationError({
        message: 'Failed to write the Agent Team roster.',
        stage: 'roster_write',
        code: 'roster_write_failed',
        commitState: 'unknown',
        cause: error,
        reservedAgentId: agentId,
      });
    }
    rosterWritten = true;
    const reserved = next.members.find((member) => member.agentId === agentId);
    if (!reserved) {
      throw new AgentTeamReservationError({
        message: `Failed to reserve teammate "${assignedName}" in team "${params.teamName}".`,
        stage: 'reservation_invariant',
        code: 'reservation_invariant_failed',
        commitState: 'written',
        reservedAgentId: agentId,
      });
    }
    result = { config: next, member: reserved };
  } catch (error) {
    reservationError =
      error instanceof AgentTeamReservationError
        ? error
        : new AgentTeamReservationError({
            message: 'The Agent Team reservation failed unexpectedly.',
            stage: 'reservation_invariant',
            code: 'reservation_invariant_failed',
            commitState: rosterWritten ? 'written' : 'not_written',
            cause: error,
            reservedAgentId: rosterWritten ? generatedAgentId : undefined,
          });
  }

  // 【補足】withFileLock() を使わず手動でロックを解放しているのは、解放失敗も
  // 'lock_release' 段階のエラーとして細かく分類するため。
  try {
    await release();
  } catch (error) {
    if (reservationError !== undefined) {
      runLogger.warn(
        '[AgentTeamRuntime] Failed to release the roster lock after a reservation error:',
        error,
      );
    } else {
      throw new AgentTeamReservationError({
        message: 'Failed to release the Agent Team roster lock.',
        stage: 'lock_release',
        code: 'roster_lock_release_failed',
        commitState: 'written',
        cause: error,
        reservedAgentId: result?.member.agentId,
      });
    }
  }

  if (reservationError !== undefined) {
    throw reservationError;
  }
  if (!result) {
    throw new AgentTeamReservationError({
      message: 'The Agent Team reservation completed without a result.',
      stage: 'reservation_invariant',
      code: 'reservation_invariant_failed',
      commitState: 'unknown',
    });
  }
  return result;
}

// 【補足】メンバーの状態を更新する。idle にするときは idleSince に現在時刻を入れ、それ以外では消す。
// チームが存在しなければ null。
export async function updateAgentTeamMemberStatus(params: {
  teamName: string;
  memberName: string;
  status: TeamMemberStatus;
}): Promise<AgentTeamConfig | null> {
  return withFileLock(getTeamLockPath(params.teamName), async () => {
    const current = await readAgentTeamConfig(params.teamName);
    if (!current) return null;
    const timestamp = nowIso();
    const members = current.members.map((member) =>
      member.name === params.memberName
        ? {
            ...member,
            status: params.status,
            updatedAt: timestamp,
            idleSince: params.status === 'idle' ? timestamp : undefined,
          }
        : member,
    );
    const next = { ...current, members, updatedAt: timestamp };
    await writeJsonFile(getAgentTeamConfigPath(params.teamName), next);
    return next;
  });
}

// 【補足】agentId または名前に一致するメンバーを名簿から削除する。削除したら true。
// 予約後にチームメイトの起動が失敗した場合のロールバックなどで使われる。
export async function removeAgentTeamMember(params: {
  teamName: string;
  agentId?: string;
  memberName?: string;
}): Promise<boolean> {
  if (!params.agentId && !params.memberName) {
    throw new Error('agentId or memberName is required to remove a teammate.');
  }
  return withFileLock(getTeamLockPath(params.teamName), async () => {
    const configPath = getAgentTeamConfigPath(params.teamName);
    const current = await readJsonFile<AgentTeamConfig>(configPath);
    if (!current) return false;
    const members = current.members.filter((member) => {
      if (params.agentId && member.agentId === params.agentId) return false;
      if (params.memberName && member.name === params.memberName) return false;
      return true;
    });
    if (members.length === current.members.length) return false;
    await writeJsonFile(configPath, {
      ...current,
      members,
      updatedAt: nowIso(),
    });
    return true;
  });
}

// 【補足】停止中のメンバーを起こす権利をロック内で排他的に取得する（agent-team-wakeup.ts から呼ばれる）。
// idle（または allowStaleRunning 時の running）なら状態を running に書き換えて claimed: true を返す。
// stopped は起こせないため member_not_found 扱い、running は already_running を返す。
// 戻り値は `claimed` を判別子とするユニオン型（discriminated union）で、claimed が true のときだけ
// member が必ず存在することを型で表現している。
export async function claimAgentTeamMemberWake(params: {
  teamName: string;
  memberName: string;
  allowStaleRunning?: boolean;
}): Promise<
  | { claimed: true; member: AgentTeamMember }
  | {
      claimed: false;
      reason: 'team_not_found' | 'member_not_found' | 'already_running';
      member?: AgentTeamMember;
    }
> {
  return withFileLock(getTeamLockPath(params.teamName), async () => {
    const configPath = getAgentTeamConfigPath(params.teamName);
    const existing = await readJsonFile<AgentTeamConfig>(configPath);
    if (!existing) {
      return { claimed: false, reason: 'team_not_found' };
    }
    const memberIndex = existing.members.findIndex(
      (member) => member.name === params.memberName,
    );
    if (memberIndex < 0) {
      return { claimed: false, reason: 'member_not_found' };
    }

    const member = existing.members[memberIndex];
    if (member.status === 'stopped') {
      return { claimed: false, reason: 'member_not_found' };
    }
    if (member.status === 'running' && !params.allowStaleRunning) {
      return { claimed: false, reason: 'already_running', member };
    }

    const timestamp = nowIso();
    const nextMember: AgentTeamMember = {
      ...member,
      status: 'running',
      updatedAt: timestamp,
      idleSince: undefined,
    };
    const members = [...existing.members];
    members[memberIndex] = nextMember;
    await writeJsonFile(configPath, {
      ...existing,
      members,
      updatedAt: timestamp,
    });
    return { claimed: true, member: nextMember };
  });
}

// 【補足】チームのディレクトリ（名簿・受信箱すべて）を削除する。config/config.ts のセッション終了処理から呼ばれる。
export async function removeAgentTeam(teamName: string): Promise<void> {
  await rm(getAgentTeamDir(teamName), { recursive: true, force: true });
}

// 【補足】2 つのカスタムコンテキスト（文字列→文字列のマップ）が同じ内容かを比較する浅い等価判定。
function isSameCustomContext(
  a: Readonly<Record<string, string>> | undefined,
  b: Readonly<Record<string, string>> | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => a[key] === b[key])
  );
}

// 【補足】宛先メンバーの受信箱ファイルにメッセージを追記する。受信箱ごとのロック内で
// 「読む → 末尾に追加 → 書く」を行い、同時送信でメッセージが失われないようにする。
// businessInfo / customContext は送信元の値をコピーして保存する（後から元オブジェクトが変わっても影響しない）。
export async function sendTeamMessage(params: {
  businessInfo?: Readonly<BusinessInfo>;
  customContext?: Readonly<Record<string, string>>;
  teamName: string;
  from: string;
  to: string;
  text: string;
  summary?: string;
  color?: AgentColor;
}): Promise<TeamMailboxMessage> {
  const inboxPath = getTeamInboxPath(params.teamName, params.to);
  return withFileLock(`${inboxPath}.lock`, async () => {
    const current =
      (await readJsonFile<TeamMailboxMessage[]>(inboxPath)) ?? [];
    const message: TeamMailboxMessage = {
      id: randomUUID(),
      businessInfo: params.businessInfo
        ? { ...params.businessInfo }
        : undefined,
      customContext: params.customContext
        ? { ...params.customContext }
        : undefined,
      from: params.from,
      to: params.to,
      text: params.text,
      summary: params.summary,
      timestamp: nowIso(),
      read: false,
      color: params.color,
    };
    await writeJsonFile(inboxPath, [...current, message]);
    return message;
  });
}

// 【補足】受信箱を読む。オプション:
//   - unreadOnly: 未読だけを対象にする
//   - oneBusinessBatch: 先頭メッセージと同じ業務情報・カスタムコンテキストのものだけを 1 バッチとして返す
//     （異なる業務のメッセージを 1 回のプロンプトに混ぜないため）
//   - markRead: 返したメッセージを既読化する。実装上は read フラグを立てるのではなく、
//     既読・選択済みのメッセージを受信箱ファイルから削除し、残りの未読だけを書き戻す。
export async function readTeamInbox(params: {
  teamName: string;
  memberName: string;
  unreadOnly?: boolean;
  markRead?: boolean;
  oneBusinessBatch?: boolean;
}): Promise<TeamMailboxMessage[]> {
  const inboxPath = getTeamInboxPath(params.teamName, params.memberName);
  return withFileLock(`${inboxPath}.lock`, async () => {
    const current =
      (await readJsonFile<TeamMailboxMessage[]>(inboxPath)) ?? [];
    const available = params.unreadOnly
      ? current.filter((message) => !message.read)
      : current;
    const selected = params.oneBusinessBatch
      ? available.filter(
          (message) =>
            isSameBusiness(message.businessInfo, available[0]?.businessInfo) &&
            isSameCustomContext(
              message.customContext,
              available[0]?.customContext,
            ),
        )
      : available;
    if (params.markRead && current.length > 0) {
      const selectedIds = new Set(selected.map((message) => message.id));
      await writeJsonFile(
        inboxPath,
        current.filter(
          (message) => !message.read && !selectedIds.has(message.id),
        ),
      );
    }
    return selected;
  });
}

// 【補足】指定 ID のメッセージを既読化する（readTeamInbox と同様、実際には受信箱から削除する）。
// 変化が無ければ書き込みを省略する。
export async function markTeamMessageRead(params: {
  teamName: string;
  memberName: string;
  messageId: string;
}): Promise<void> {
  const inboxPath = getTeamInboxPath(params.teamName, params.memberName);
  await withFileLock(`${inboxPath}.lock`, async () => {
    const current =
      (await readJsonFile<TeamMailboxMessage[]>(inboxPath)) ?? [];
    const remaining = current.filter(
      (message) => !message.read && message.id !== params.messageId,
    );
    if (remaining.length === current.length) return;
    await writeJsonFile(inboxPath, remaining);
  });
}
