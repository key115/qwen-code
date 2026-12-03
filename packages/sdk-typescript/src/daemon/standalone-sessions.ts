/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DaemonHttpError } from './DaemonHttpError.js';
import { DAEMON_APPROVAL_MODES, DAEMON_ERROR_KINDS } from './types.js';
import type {
  DaemonApprovalMode,
  SessionStartupConfig,
  DaemonRestoredSession,
  DaemonSession,
  DaemonSessionArchiveState,
  DaemonSessionSummary,
  DaemonWorkspaceProvidersStatus,
} from './types.js';

// 【補足】このファイルの役割:
// 「スタンドアロンセッション（standalone session）」= 特定のプロジェクト（ワークスペース）に
// 紐付かない会話（トップレベルの「New Chat」など）を扱う REST API（`/standalone/...`）の
// 型定義と、デーモン応答の検証関数（parse*）をまとめたもの。
// 設計の詳細: docs/design/standalone-daemon-sessions.md
// 主な呼び出し元: daemon/DaemonClient.ts の createStandaloneSession() / listStandaloneSessions() など、
// daemon/DaemonSessionClient.ts。公開 API として daemon/index.ts から再エクスポートされる。
// parse* 関数は「unknown な JSON を受け取り、必須項目と型を確認して、不正なら
// DaemonStandaloneProtocolError を投げ、正しければ型付きで返す」という共通パターン。
// `as unknown as T` は TypeScript の型だけを付け替える二段キャスト（実行時には何もしない）で、
// 検証を済ませた後に使っている。

// 【補足】デーモンがこの機能に対応しているかを示す capability 名。DaemonClient は
// 呼び出し前に requireCapability() でこれを確認し、古いデーモンでは明示的に失敗させる。
export const STANDALONE_SESSIONS_CAPABILITY = 'standalone_sessions_v1';
export const STANDALONE_SESSION_OPTIONS_CAPABILITY =
  'standalone_session_options_v1';

// 【補足】スタンドアロンセッション作成画面で選べるモデルプロバイダー等の情報。
// ワークスペース版の状態型から、ワークスペース内部の情報（workspaceCwd, acpChannelLive）を除いた型。
// Omit<T, K> は T から K のプロパティを除いた型を作る組み込みユーティリティ型。
export type DaemonStandaloneSessionOptions = Omit<
  DaemonWorkspaceProvidersStatus,
  'workspaceCwd' | 'acpChannelLive'
>;

// 【補足】作成時のオプション。sessionId を省略すると DaemonClient がランダムな ID を生成する
// （ID をクライアント側で決めるのは、通信失敗時に「作成されたか」を後から問い合わせられるようにするため）。
export interface CreateStandaloneSessionOptions {
  startupConfig?: SessionStartupConfig;
  sessionId?: string;
  modelServiceId?: string;
  approvalMode?: DaemonApprovalMode;
}

// 【補足】保存済みセッションを再開（restore）するときのオプション。履歴のページサイズや、
// 再生（replay）を全文で行うか要約で行うかなどを指定する。
export interface RestoreStandaloneSessionRequest {
  approvalMode?: DaemonApprovalMode;
  historyPageSize?: number;
  liveReplayMode?: 'full' | 'summary';
  compactedReplayMode?: 'full' | 'summary';
  hideInheritedHistory?: boolean;
  timeoutMs?: number;
}

// 【補足】セッション用の作業ディレクトリの状態。'recreated' は消えていたので作り直したことを示す。
export interface DaemonStandaloneWorkingDirectory {
  state: 'ready' | 'recreated';
  warnings?: string[];
}

// 【補足】スタンドアロンセッションに共通で付く追加項目。projectlessOutputDirectory は
// プロジェクトを持たない会話の出力ファイル置き場。
export interface DaemonStandaloneFields {
  sourceType: 'standalone';
  context: { kind: 'standalone' };
  projectlessOutputDirectory: string;
  workingDirectory: DaemonStandaloneWorkingDirectory;
}

export type DaemonStandaloneSession = DaemonSession & DaemonStandaloneFields;

export type DaemonRestoredStandaloneSession = DaemonRestoredSession &
  DaemonStandaloneFields;

export interface DaemonStandaloneSessionSummary extends DaemonSessionSummary {
  sourceType: 'standalone';
  context: { kind: 'standalone' };
}

// 【補足】作成処理がまだ完了していないセッション（ID だけ確保済み）を表す。
export interface DaemonStandaloneSessionCreating {
  sessionId: string;
  state: 'creating';
}

export type DaemonStandaloneSessionLookup =
  | DaemonStandaloneSessionSummary
  | DaemonStandaloneSessionCreating;

export interface DaemonStandaloneSessionListOptions {
  /** Descending order; question sort requires session_last_user_prompt_sort. Unknown times sort last. （降順。最後のユーザー質問時刻での並べ替えには capability session_last_user_prompt_sort が必要。時刻不明のものは末尾に並ぶ） */
  sortBy?: 'updatedAt' | 'lastUserPromptAt';
  pageSize?: number;
  cursor?: string;
  archiveState?: DaemonSessionArchiveState;
}

// 【補足】一覧の 1 ページ分。nextCursor があれば次ページあり。liveMergeFailed は実行中セッションの
// 情報を合成できなかったこと、truncated は結果が打ち切られたことを示す【推測】。
export interface DaemonStandaloneSessionListPage {
  sessions: DaemonStandaloneSessionSummary[];
  nextCursor?: string;
  liveMergeFailed?: boolean;
  truncated?: boolean;
}

export interface DaemonStandaloneDirectoryResult {
  sessionId: string;
  projectlessOutputDirectory: string;
  workingDirectory: DaemonStandaloneWorkingDirectory;
}

export interface DaemonStandaloneMetadataResult {
  sessionId: string;
  displayName: string;
}

// 【補足】一括操作（アーカイブ・削除など）で個別のセッションが失敗したときの情報。
// 一括操作は全体を失敗にせず、成功・該当なし・エラーをセッションごとに振り分けて返す。
export interface DaemonStandaloneBatchError {
  sessionId: string;
  code: string;
  message: string;
}

export interface DaemonArchiveStandaloneSessionsResult {
  archived: string[];
  alreadyArchived: string[];
  notFound: string[];
  errors: DaemonStandaloneBatchError[];
}

export interface DaemonUnarchiveStandaloneSessionsResult {
  unarchived: string[];
  alreadyActive: string[];
  notFound: string[];
  errors: DaemonStandaloneBatchError[];
}

// 【補足】fileCleanupPending は、削除は済んだがファイルの後片付けが未完了のセッション ID 一覧。
export interface DaemonDeleteStandaloneSessionsResult {
  removed: string[];
  notFound: string[];
  errors: DaemonStandaloneBatchError[];
  fileCleanupPending: string[];
}

// 【補足】作成リクエストの結果が不明（タイムアウトや通信断）になったとき、後から問い合わせて
// 分かった状態: まだ作成中 / 既に存在（作成成功）/ 存在しない（作成されなかった）/ 問い合わせも失敗。
export type DaemonStandaloneCreationRecovery =
  | { state: 'creating'; sessionId: string }
  | { state: 'existing'; session: DaemonStandaloneSessionSummary }
  | { state: 'absent'; sessionId: string }
  | { state: 'unknown'; sessionId: string; error: unknown };

// 【補足】デーモンの応答が想定した形でないときの例外。route（例: 'POST /standalone/sessions'）と
// 何が不正だったか（detail）をメッセージに含める。
// constructor 引数の `readonly route` は、引数宣言と同時にプロパティを定義する TypeScript の省略記法。
export class DaemonStandaloneProtocolError extends Error {
  constructor(
    readonly route: string,
    detail: string,
  ) {
    super(`${route}: malformed standalone-session response (${detail})`);
    this.name = 'DaemonStandaloneProtocolError';
  }
}

// 【補足】作成が成功したか失敗したか分からないときに DaemonClient.createStandaloneSession() が投げる例外。
// recovery に後追い確認の結果が入るので、利用者はそれを見てから再試行するかを決める
// （確認せずに再試行すると同じセッションを二重に作ろうとする恐れがあるため）。
export class DaemonStandaloneCreationOutcomeUnknownError extends Error {
  constructor(
    readonly sessionId: string,
    readonly recovery: DaemonStandaloneCreationRecovery,
    readonly originalError: unknown,
  ) {
    super(
      `Standalone session creation outcome is unknown for ${sessionId}; inspect recovery before retrying.`,
    );
    this.name = 'DaemonStandaloneCreationOutcomeUnknownError';
  }
}

type JsonRecord = Record<string, unknown>;

// 【補足】以下は検証用の小さなヘルパー群。いずれも不正なら DaemonStandaloneProtocolError を投げる。
// asRecord: 値が（配列でない）オブジェクトであることを確認して返す。
function asRecord(
  value: unknown,
  route: string,
  field = 'response',
): JsonRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DaemonStandaloneProtocolError(route, `expected ${field} object`);
  }
  return value as JsonRecord;
}

// 【補足】必須の文字列フィールドを取り出す。allowEmpty が false なら空文字も不正とする。
function requireString(
  value: JsonRecord,
  field: string,
  route: string,
  allowEmpty = false,
): string {
  const result = value[field];
  if (typeof result !== 'string' || (!allowEmpty && result.length === 0)) {
    throw new DaemonStandaloneProtocolError(route, `expected ${field} string`);
  }
  return result;
}

function requireStringArray(
  value: JsonRecord,
  field: string,
  route: string,
): void {
  const result = value[field];
  if (
    !Array.isArray(result) ||
    !result.every((item) => typeof item === 'string')
  ) {
    throw new DaemonStandaloneProtocolError(route, `expected ${field}[]`);
  }
}

// 【補足】sessionId を取り出し、expected が指定されていれば一致を確認する
// （別セッションの応答を誤って受け取っていないかの検査）。
function requireSessionId(
  value: JsonRecord,
  route: string,
  expected?: string,
): string {
  const sessionId = requireString(value, 'sessionId', route);
  if (expected !== undefined && sessionId !== expected) {
    throw new DaemonStandaloneProtocolError(
      route,
      `expected sessionId ${expected}, received ${sessionId}`,
    );
  }
  return sessionId;
}

function validateContext(value: JsonRecord, route: string): void {
  if (asRecord(value['context'], route, 'context')['kind'] !== 'standalone') {
    throw new DaemonStandaloneProtocolError(
      route,
      'expected standalone context',
    );
  }
}

function validateWorkingDirectory(value: unknown, route: string): void {
  const directory = asRecord(value, route, 'workingDirectory');
  if (directory['state'] !== 'ready' && directory['state'] !== 'recreated') {
    throw new DaemonStandaloneProtocolError(
      route,
      'invalid workingDirectory.state',
    );
  }
  if (directory['warnings'] !== undefined) {
    requireStringArray(directory, 'warnings', route);
  }
}

// 【補足】DaemonStandaloneFields の 4 項目（sourceType, context, projectlessOutputDirectory, workingDirectory）を検証する。
function validateStandaloneFields(value: JsonRecord, route: string): void {
  if (value['sourceType'] !== 'standalone') {
    throw new DaemonStandaloneProtocolError(
      route,
      'expected standalone sourceType',
    );
  }
  validateContext(value, route);
  requireString(value, 'projectlessOutputDirectory', route);
  validateWorkingDirectory(value['workingDirectory'], route);
}

function validateOptionalString(
  value: JsonRecord,
  field: string,
  route: string,
): void {
  if (value[field] !== undefined && typeof value[field] !== 'string') {
    throw new DaemonStandaloneProtocolError(route, `expected ${field} string`);
  }
}

// 【補足】プロバイダーやエラー 1 件分の「状態セル」（kind, status, error, hint, errorKind）を検証する。
function validateStatusCell(value: JsonRecord, route: string): void {
  requireString(value, 'kind', route);
  if (
    !['ok', 'warning', 'error', 'disabled', 'not_started', 'unknown'].includes(
      String(value['status']),
    )
  ) {
    throw new DaemonStandaloneProtocolError(route, 'invalid status');
  }
  for (const field of ['error', 'hint']) {
    validateOptionalString(value, field, route);
  }
  if (
    value['errorKind'] !== undefined &&
    !DAEMON_ERROR_KINDS.includes(
      value['errorKind'] as (typeof DAEMON_ERROR_KINDS)[number],
    )
  ) {
    throw new DaemonStandaloneProtocolError(route, 'invalid errorKind');
  }
}

// 【補足】プロバイダーが提供するモデル 1 件の検証。ID・表示名・コンテキスト長（contextLimit, 正の有限数）・
// 現在選択中か（isCurrent）・対応する入力形式（modalities: 画像/PDF/音声/動画）などを確認する。
function validateProviderModel(value: unknown, route: string): void {
  const model = asRecord(value, route, 'provider model');
  requireString(model, 'modelId', route);
  requireString(model, 'baseModelId', route);
  requireString(model, 'name', route, true);
  if (
    model['description'] !== undefined &&
    model['description'] !== null &&
    typeof model['description'] !== 'string'
  ) {
    throw new DaemonStandaloneProtocolError(route, 'invalid description');
  }
  if (
    model['contextLimit'] !== undefined &&
    (typeof model['contextLimit'] !== 'number' ||
      !Number.isFinite(model['contextLimit']) ||
      model['contextLimit'] <= 0)
  ) {
    throw new DaemonStandaloneProtocolError(route, 'invalid contextLimit');
  }
  for (const field of ['baseUrl', 'envKey']) {
    validateOptionalString(model, field, route);
  }
  for (const field of ['isCurrent', 'isRuntime']) {
    if (typeof model[field] !== 'boolean') {
      throw new DaemonStandaloneProtocolError(
        route,
        `expected ${field} boolean`,
      );
    }
  }
  if (model['modalities'] !== undefined) {
    const modalities = asRecord(model['modalities'], route, 'modalities');
    for (const field of ['image', 'pdf', 'audio', 'video']) {
      if (
        modalities[field] !== undefined &&
        typeof modalities[field] !== 'boolean'
      ) {
        throw new DaemonStandaloneProtocolError(
          route,
          `expected modalities.${field} boolean`,
        );
      }
    }
  }
  if (
    model['configOptions'] !== undefined &&
    !Array.isArray(model['configOptions'])
  ) {
    throw new DaemonStandaloneProtocolError(route, 'expected configOptions[]');
  }
}

// 【補足】`GET /standalone/session-options` の応答を検証する。
// ワークスペース内部情報（workspaceCwd 等）が含まれていたら、情報漏れとしてエラーにする点に注意
// （プロジェクトに紐付かない画面にワークスペースのパスを出さないための防御）。
export function parseStandaloneSessionOptions(
  value: unknown,
  route: string,
): DaemonStandaloneSessionOptions {
  const options = asRecord(value, route);
  if (
    options['workspaceCwd'] !== undefined ||
    options['acpChannelLive'] !== undefined
  ) {
    throw new DaemonStandaloneProtocolError(
      route,
      'standalone options exposed workspace internals',
    );
  }
  if (options['v'] !== 1) {
    throw new DaemonStandaloneProtocolError(route, 'expected v=1');
  }
  if (typeof options['initialized'] !== 'boolean') {
    throw new DaemonStandaloneProtocolError(
      route,
      'expected initialized boolean',
    );
  }
  if (options['current'] !== undefined) {
    const current = asRecord(options['current'], route, 'current');
    for (const field of [
      'authType',
      'modelId',
      'baseUrl',
      'fastModelId',
      'visionModelId',
    ]) {
      validateOptionalString(current, field, route);
    }
  }
  if (
    options['approvalMode'] !== undefined &&
    !DAEMON_APPROVAL_MODES.includes(
      options['approvalMode'] as DaemonApprovalMode,
    )
  ) {
    throw new DaemonStandaloneProtocolError(route, 'invalid approvalMode');
  }
  if (!Array.isArray(options['providers'])) {
    throw new DaemonStandaloneProtocolError(route, 'expected providers[]');
  }
  for (const value of options['providers']) {
    const provider = asRecord(value, route, 'provider');
    validateStatusCell(provider, route);
    if (provider['kind'] !== 'model_provider') {
      throw new DaemonStandaloneProtocolError(
        route,
        'expected model_provider kind',
      );
    }
    requireString(provider, 'authType', route);
    if (typeof provider['current'] !== 'boolean') {
      throw new DaemonStandaloneProtocolError(
        route,
        'expected provider current boolean',
      );
    }
    if (!Array.isArray(provider['models'])) {
      throw new DaemonStandaloneProtocolError(route, 'expected models[]');
    }
    for (const model of provider['models']) {
      validateProviderModel(model, route);
    }
  }
  if (options['errors'] !== undefined) {
    if (!Array.isArray(options['errors'])) {
      throw new DaemonStandaloneProtocolError(route, 'expected errors[]');
    }
    for (const value of options['errors']) {
      validateStatusCell(asRecord(value, route, 'error'), route);
    }
  }
  return options as unknown as DaemonStandaloneSessionOptions;
}

// 【補足】作成されたセッション（`POST /standalone/sessions` の応答など）を検証する。
export function parseStandaloneSession(
  value: unknown,
  route: string,
  expectedSessionId?: string,
): DaemonStandaloneSession {
  const session = asRecord(value, route);
  requireSessionId(session, route, expectedSessionId);
  requireString(session, 'workspaceCwd', route);
  if (typeof session['attached'] !== 'boolean') {
    throw new DaemonStandaloneProtocolError(route, 'expected attached boolean');
  }
  if (
    session['modelApplied'] !== undefined &&
    typeof session['modelApplied'] !== 'boolean'
  ) {
    throw new DaemonStandaloneProtocolError(
      route,
      'expected modelApplied boolean',
    );
  }
  validateStandaloneFields(session, route);
  return session as unknown as DaemonStandaloneSession;
}

// 【補足】再開したセッションの応答を検証する。通常のセッション項目に加えて state オブジェクトが必要。
export function parseRestoredStandaloneSession(
  value: unknown,
  route: string,
  expectedSessionId: string,
): DaemonRestoredStandaloneSession {
  const raw = asRecord(value, route);
  parseStandaloneSession(raw, route, expectedSessionId);
  asRecord(raw['state'], route, 'state');
  return raw as unknown as DaemonRestoredStandaloneSession;
}

// 【補足】一覧表示用のセッション概要 1 件を検証する。
export function parseStandaloneSummary(
  value: unknown,
  route: string,
  expectedSessionId?: string,
): DaemonStandaloneSessionSummary {
  const summary = asRecord(value, route);
  requireSessionId(summary, route, expectedSessionId);
  requireString(summary, 'workspaceCwd', route);
  if (summary['sourceType'] !== 'standalone') {
    throw new DaemonStandaloneProtocolError(
      route,
      'expected standalone sourceType',
    );
  }
  validateContext(summary, route);
  return summary as unknown as DaemonStandaloneSessionSummary;
}

// 【補足】ID によるセッション検索の応答を検証する。作成中なら { state: 'creating' }、そうでなければ概要。
export function parseStandaloneLookup(
  value: unknown,
  route: string,
  expectedSessionId: string,
): DaemonStandaloneSessionLookup {
  const lookup = asRecord(value, route);
  if (lookup['state'] === 'creating') {
    const sessionId = requireSessionId(lookup, route, expectedSessionId);
    return { sessionId, state: 'creating' };
  }
  return parseStandaloneSummary(lookup, route, expectedSessionId);
}

// 【補足】`GET /standalone/sessions` の 1 ページ分を検証する（各セッション概要も 1 件ずつ検証）。
export function parseStandaloneListPage(
  value: unknown,
  route: string,
): DaemonStandaloneSessionListPage {
  const page = asRecord(value, route);
  if (!Array.isArray(page['sessions'])) {
    throw new DaemonStandaloneProtocolError(route, 'expected sessions[]');
  }
  if (
    page['nextCursor'] !== undefined &&
    typeof page['nextCursor'] !== 'string'
  ) {
    throw new DaemonStandaloneProtocolError(
      route,
      'expected nextCursor string',
    );
  }
  for (const field of ['liveMergeFailed', 'truncated']) {
    if (page[field] !== undefined && typeof page[field] !== 'boolean') {
      throw new DaemonStandaloneProtocolError(
        route,
        `expected ${field} boolean`,
      );
    }
  }
  for (const session of page['sessions'])
    parseStandaloneSummary(session, route);
  return page as unknown as DaemonStandaloneSessionListPage;
}

// 【補足】`POST /standalone/sessions/:id/repair-directory`（作業ディレクトリの修復）の応答を検証する。
export function parseStandaloneDirectoryResult(
  value: unknown,
  route: string,
  expectedSessionId: string,
): DaemonStandaloneDirectoryResult {
  const result = asRecord(value, route);
  requireSessionId(result, route, expectedSessionId);
  requireString(result, 'projectlessOutputDirectory', route);
  validateWorkingDirectory(result['workingDirectory'], route);
  return result as unknown as DaemonStandaloneDirectoryResult;
}

// 【補足】`PATCH /standalone/sessions/:id/metadata`（表示名の変更など）の応答を検証する。displayName は空文字可。
export function parseStandaloneMetadataResult(
  value: unknown,
  route: string,
  expectedSessionId: string,
): DaemonStandaloneMetadataResult {
  const result = asRecord(value, route);
  requireSessionId(result, route, expectedSessionId);
  requireString(result, 'displayName', route, true);
  return result as unknown as DaemonStandaloneMetadataResult;
}

// 【補足】一括操作の応答に共通の検証。fields で指定した文字列配列と、errors 配列の各要素を確認する。
function validateBatch(
  value: unknown,
  route: string,
  fields: string[],
): JsonRecord {
  const result = asRecord(value, route);
  for (const field of fields) requireStringArray(result, field, route);
  if (!Array.isArray(result['errors'])) {
    throw new DaemonStandaloneProtocolError(route, 'expected errors[]');
  }
  for (const item of result['errors']) {
    const error = asRecord(item, route, 'batch error');
    for (const field of ['sessionId', 'code', 'message']) {
      requireString(error, field, route);
    }
  }
  return result;
}

export function parseArchiveStandaloneSessionsResult(
  value: unknown,
  route: string,
): DaemonArchiveStandaloneSessionsResult {
  return validateBatch(value, route, [
    'archived',
    'alreadyArchived',
    'notFound',
  ]) as unknown as DaemonArchiveStandaloneSessionsResult;
}

export function parseUnarchiveStandaloneSessionsResult(
  value: unknown,
  route: string,
): DaemonUnarchiveStandaloneSessionsResult {
  return validateBatch(value, route, [
    'unarchived',
    'alreadyActive',
    'notFound',
  ]) as unknown as DaemonUnarchiveStandaloneSessionsResult;
}

export function parseDeleteStandaloneSessionsResult(
  value: unknown,
  route: string,
): DaemonDeleteStandaloneSessionsResult {
  return validateBatch(value, route, [
    'removed',
    'notFound',
    'fileCleanupPending',
  ]) as unknown as DaemonDeleteStandaloneSessionsResult;
}

// 【補足】デーモンが「そのスタンドアロンセッションは存在しない」（HTTP 404 + code）を返したかの判定。
export function isStandaloneSessionNotFoundError(error: unknown): boolean {
  return (
    error instanceof DaemonHttpError &&
    error.status === 404 &&
    recordCode(error.body) === 'standalone_session_not_found'
  );
}

// 【補足】作成結果が不明であることを示すエラーかの判定（SDK 側の例外、またはデーモンが返した同じ code）。
// DaemonClient.createStandaloneSession() はこれが真のとき、後追い確認（recoverStandaloneCreation）を行う。
export function isStandaloneCreationOutcomeUnknown(error: unknown): boolean {
  return (
    error instanceof DaemonStandaloneCreationOutcomeUnknownError ||
    (error instanceof DaemonHttpError &&
      recordCode(error.body) === 'standalone_creation_outcome_unknown')
  );
}

// 【補足】HTTP エラー本文がオブジェクトなら code フィールドを取り出す。
function recordCode(value: unknown): unknown {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)['code']
    : undefined;
}
