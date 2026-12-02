/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（qwen serve）の「セッション一覧」系 API の中核ロジック。
// - ディスク上の永続セッション（JSONL 会話記録）と、ACP ブリッジ上で稼働中（live）のセッションを
//   マージして BridgeSessionSummary の一覧を作り、ページング（カーソル cursor）付きで返す。
// - 「organized」ビュー（グループ/ピン留めで整理された一覧）、親セッションでの絞り込み、検索、件数集計にも対応する。
// - worktree・PR・成果物・ゴールなどのサイドカー（sidecar: 会話記録の横に置く付随ファイル）を読み込んで行に付与する。
// - 主な呼び出し元: packages/cli/src/serve/routes/session.ts（一覧/検索/件数 API）、
//   packages/cli/src/serve/acp-http/dispatch.ts（server.ts の再エクスポート経由）、
//   packages/cli/src/serve/conversations/standalone-session-service.ts。
// - ディスク走査は重いため、persisted-session-list-cache.ts の短期キャッシュ（TTL 2 秒）を挟んでいる。
import path from 'node:path';
import * as fs from 'node:fs/promises';
import { GitWorktreeService } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { selectWorktreeSnapshot } from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import {
  addDaemonRequestAttribute,
  SESSION_PR_LIST_LIMIT,
  SessionService,
  SessionOrganizationError,
  Storage,
  readWorktreeSession,
  readWorktreeSessionMarker,
  canonicalSessionPrUrl,
  readSessionPrsDetailed,
  readSessionArtifactSummarySidecarAsync,
  readSessionGoalSidecar,
  toSessionPrInfo,
  type SessionArchiveState,
  type SessionGroupPresetColor,
  type SessionPr,
} from '@qwen-code/qwen-code-core';
import {
  GROUP_COLOR_OPTIONS,
  type SessionGroupCatalog,
} from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import type { SessionPrInfo } from '@qwen-code/acp-bridge/bridgeTypes';
import {
  isPromptLedgerTerminalRecord,
  readPromptLedgerRecords,
} from '@qwen-code/acp-bridge/promptLedger';
import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from '../acp-session-bridge.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import { createSessionOrganizationService } from '../session-organization-helpers.js';
import { preclassifyWorktreeCleanup } from './worktree-orphan-cleanup.js';
import { assertRestoreCoordinates } from './worktree-snapshot-binding.js';
import { canConvergeInterruptedSnapshotMove } from './worktree-snapshot-pairs.js';
import {
  PersistedSessionListCache,
  waitForSessionListLoad,
  type PersistedSessionListSnapshot,
  type SessionListLoad,
} from './persisted-session-list-cache.js';
import { laterActivityTimestamp } from './activity-timestamp.js';
import { classifyTopLevelConversationSource } from '../../runtime/live-session-source.js';
import {
  normalizeSessionIdForLookup,
  parseCallerSuppliedSessionId,
} from '../../config/session-id.js';
import {
  HIDDEN_CATALOG_SOURCE_TYPES,
  isHiddenCatalogSource,
} from '../../runtime/agent-session-source.js';

// 【補足】ページサイズの既定値と上限、organized ビューで扱う最大セッション数（数値の `_` は桁区切り）。
const DEFAULT_SESSION_PAGE_SIZE = 20;
const MAX_SESSION_PAGE_SIZE = 100;
const MAX_ORGANIZED_SESSIONS = 50_000;
// Bounds the emitted-identity list an activity cursor may carry; the cursor
// travels as a query parameter, so it must stay well under URL/header limits.
// 日本語
// アクティビティ順カーソルに含められる「出力済みセッション ID」リストの上限。
// カーソルはクエリパラメータとして運ばれるので、URL/ヘッダーの長さ制限を十分下回る必要がある。
const MAX_EMITTED_CURSOR_SESSION_IDS = 64;
// 【補足】永続セッション一覧のキャッシュ有効期間（2 秒）。モジュールレベルのシングルトンとして、
// 同じデーモンプロセス内のすべてのリクエストで共有される。
const PERSISTED_SESSION_LIST_CACHE_TTL_MS = 2_000;
const persistedSessionListCache = new PersistedSessionListCache(
  PERSISTED_SESSION_LIST_CACHE_TTL_MS,
  MAX_ORGANIZED_SESSIONS,
);
// Each row is owned by one persisted snapshot. Its sidecars expire with it.
// 日本語
// 各行（セッション要約）は 1 つの永続スナップショットに所有される。そのサイドカーもスナップショットと一緒に期限切れになる。
interface PersistedSidecarLoad extends SessionListLoad<BridgeSessionSummary> {
  worktreeLoad?: SessionListLoad<BridgeSessionSummary>;
}

// 【補足】キャッシュ済みスナップショットに「worktree 情報の再検証が必要か」のフラグを足した型。
interface CachedCatalogSnapshot extends PersistedSessionListSnapshot {
  revalidateWorktree: boolean;
}

// 【補足】WeakMap はキーのオブジェクトが不要になると自動的にエントリも回収される Map（Java の WeakHashMap に相当）。
// セッション要約オブジェクトごとにサイドカーの読み込み状態を紐付け、スナップショットと共に寿命を終えさせる。
const persistedSidecarLoads = new WeakMap<
  Readonly<BridgeSessionSummary>,
  PersistedSidecarLoad
>();

// 【補足】一覧 API のクエリ由来のオプション。
// sortBy: 並び順の基準 / cursor: 次ページ位置 / size: ページサイズ / archiveState: active か archived か /
// view: 'organized' ならグループ整理ビュー / group: organized ビューで対象とするグループ。
export interface ListWorkspaceSessionsOptions {
  sortBy?: 'updatedAt' | 'lastUserPromptAt';
  cursor?: string;
  size?: number;
  archiveState?: SessionArchiveState;
  view?: 'organized';
  group?: string;
  /**
   * Restrict the result to sessions spawned by this parent (via
   * `create_sub_session`), matched exactly against each session's
   * `parentSessionId`. When set on the default (non-organized) path the whole
   * workspace is gathered and filtered before pagination, so a page is never
   * silently short of matches; the returned cursor is opaque and activity-based
   * (not the numeric storage cursor). Absent = no parent filter.
   *
   * 日本語
   * このセッションが（`create_sub_session` によって）生成した子セッションだけに結果を絞る。
   * 各セッションの `parentSessionId` と完全一致で照合する。既定（organized でない）経路で指定した場合は、
   * ワークスペース全体を集めて絞り込んでからページングするため、ページ内の該当件数が黙って
   * 不足することはない。返すカーソルは不透明（opaque）でアクティビティ基準のもの（数値のストレージカーソルではない）。
   * 未指定なら親による絞り込みはしない。
   */
  parentSessionId?: string;
  /** Filter by source; `default` includes legacy and `qwen-live` tasks. （起動元種別で絞り込む。`default` には旧来のセッションと `qwen-live` タスクも含まれる） */
  sourceType?: string;
  /** Further restrict `sourceType` matches to this source identifier. （`sourceType` に一致したもののうち、さらにこの起動元 ID に限定する） */
  sourceId?: string;
  /** Internal Conversations catalog restricted to top-level standalone rows. （内部の Conversations カタログ用。トップレベルの独立（standalone）行だけに限定する） */
  conversationKind?: 'standalone-top-level';
}

// 【補足】一覧 API の戻り値。groups は organized ビューのグループ定義、nextCursor は次ページ用、
// liveMergeFailed は稼働中セッションのマージに失敗した（永続分だけ返した）こと、
// truncated は上限件数で打ち切ったことを表す。
export interface ListWorkspaceSessionsResult {
  sessions: BridgeSessionSummary[];
  groups?: SessionGroupCatalog;
  nextCursor?: string;
  liveMergeFailed?: boolean;
  truncated?: boolean;
}

/**
 * Aggregate session counts for `GET .../session-info`.
 *
 * `expensive` is always true: the persisted totals require a disk scan of
 * local JSONL files and must not be polled in a tight loop.
 *
 * 日本語
 * `GET .../session-info` 用のセッション件数集計。
 *
 * `expensive` は常に true: 永続分の件数はローカルの JSONL ファイルをディスク走査する必要があり、
 * 短い間隔でポーリングしてはならない。
 */
export interface WorkspaceSessionInfoResult {
  active: number;
  archived: number;
  total: number;
  live?: number;
  expensive: true;
  /**
   * Stable machine-readable hint that this response came from a full disk
   * scan. Clients should refresh infrequently / on demand only.
   *
   * 日本語
   * この応答がディスク全体の走査で得られたことを示す、機械可読で安定したヒント。
   * クライアントは更新を控えめに、または必要時のみにすること。
   */
  cost: 'disk_scan';
  truncated?: boolean;
}

// 【補足】一覧の読み取り方法を制御する内部オプション（クエリではなく呼び出し側のコードが指定する）。
export interface ListWorkspaceSessionsReadOptions {
  /** Merge live bridge state into persisted summaries. （稼働中ブリッジの状態を永続セッション要約にマージする） */
  mergeLive?: boolean;
  /** Explicitly control whether prompt-time reads may persist sidecars. （プロンプト送信時の読み取りでサイドカーの書き込みを許可するかを明示的に制御する） */
  allowSidecarWrite?: boolean;
  /** Paginate the combined persisted/live catalog, including unfiltered reads. （絞り込みなしの読み取りも含め、永続分と稼働中分を合わせたカタログをページングする） */
  paginateMerged?: boolean;
  includeGroups?: boolean;
  /** Runtime root owned by the selected managed workspace. （選択された管理対象ワークスペースが所有するランタイムのルートディレクトリ） */
  runtimeBaseDir?: string;
  /** Resolved `worktree.root` setting (or fail-closed sentinel) for this workspace. （このワークスペースで解決済みの `worktree.root` 設定値、または失敗時に安全側へ倒すための番兵値 sentinel） */
  worktreeRoot?: string;
  /** Aborts this caller's wait without cancelling other shared waiters. （この呼び出し側の待機だけを中断し、同じ読み込みを共有して待つ他の呼び出しは取り消さない） */
  signal?: AbortSignal;
  /** Optional retirement-fence probe for search results that lack a bridge parameter. （ブリッジ引数を持たない検索結果向けの、任意の「退役フェンス（retirement fence）」判定関数） */
  isSessionRetirementFenced?: (sessionId: string) => boolean;
}

// 【補足】runtimeBaseDir を必須にした、既定値解決後の内部用オプション型。
interface ResolvedListWorkspaceSessionsReadOptions {
  mergeLive?: boolean;
  allowSidecarWrite?: boolean;
  paginateMerged?: boolean;
  includeGroups?: boolean;
  runtimeBaseDir: string;
  worktreeRoot?: string;
  signal?: AbortSignal;
}

// 【補足】キャッシュ無効化の対象（ランタイムのルート・ワークスペース・active/archived の別）。
export interface InvalidateWorkspaceSessionListCacheOptions {
  runtimeBaseDir: string;
  workspaceCwd: string;
  archiveStates: readonly SessionArchiveState[];
}

// 【補足】永続セッション一覧キャッシュを、指定した archiveState ごとに破棄する。
// セッションの作成・アーカイブ・PR 更新などでディスク上の状態が変わったときに呼ばれ、次の一覧取得で再走査させる
// （呼び出し元: packages/cli/src/serve/server.ts、acp-http/dispatch.ts、server/worktree-retention.ts、server/session-pr-refresh.ts）。
export function invalidateWorkspaceSessionListCache(
  options: InvalidateWorkspaceSessionListCacheOptions,
): void {
  for (const archiveState of options.archiveStates) {
    persistedSessionListCache.invalidate({
      runtimeBaseDir: options.runtimeBaseDir,
      workspaceCwd: options.workspaceCwd,
      archiveState,
    });
  }
}

// 【補足】クライアントが送ってきたカーソル文字列が不正なときの例外。kind でどの種類のカーソルとして
// 解釈に失敗したかを示す（ルート側で 400 Bad Request に変換される【推測】）。
export class InvalidCursorError extends Error {
  constructor(
    cursor: string,
    kind:
      | 'numeric'
      | 'persisted'
      | 'organized'
      | 'live'
      | 'parent'
      | 'metadata' = 'numeric',
  ) {
    super(`Invalid cursor: "${cursor}" is not a valid ${kind} cursor`);
    this.name = 'InvalidCursorError';
  }
}

/**
 * True when `cursor` addresses a position in the persisted session store: a
 * bare page offset, or one of the composite `"<mtime>|<name>"` cursors minted
 * by listSessions when a page ends inside a group of files sharing an mtime.
 * Callers use this to pick the persisted listing path over the live one; it
 * only classifies the shape, `parseSessionCursor` still rejects bad values.
 *
 * 日本語
 * `cursor` が永続セッションストア内の位置を指しているとき true を返す。すなわち、素のページオフセット（数値）か、
 * 同じ更新時刻（mtime）を持つファイル群の途中でページが終わったときに listSessions が発行する
 * `"<mtime>|<name>"` 形式の複合カーソルのいずれか。呼び出し側はこれを使って稼働中経路ではなく
 * 永続一覧の経路を選ぶ。ここでは形だけを分類し、不正な値の拒否は引き続き `parseSessionCursor` が行う。
 */
export function isPersistedSessionCursor(cursor: string): boolean {
  if (cursor === '') return false;
  const trimmed = cursor.trim();
  if (trimmed === '') return false;
  // Composite cursors are opaque to this layer beyond their mtime prefix. An
  // empty prefix ("|name") is malformed: Number('') is 0, so without this
  // guard it would pass as a real position and answer 200 with an empty page.
  // 日本語
  // 複合カーソルは、mtime の接頭辞以外はこの層からは不透明である。接頭辞が空（"|name"）なのは不正:
  // Number('') は 0 になるため、このガードが無いと実在する位置として通り、空ページで 200 を返してしまう。
  const parts = trimmed.split('|');
  if (parts.length === 2 && parts[0].trim() !== '' && parts[1].length > 0) {
    const mtime = Number(parts[0]);
    if (Number.isFinite(mtime) && mtime >= 0) return true;
  }
  const parsed = Number(trimmed);
  return (
    Number.isFinite(parsed) && parsed >= 0 && parsed <= Number.MAX_SAFE_INTEGER
  );
}

// 【補足】永続一覧用カーソルを解析する。空文字なら先頭ページ（undefined）、数値ならオフセット、
// 複合カーソルなら文字列のまま返す。戻り値の `number | string | undefined` はユニオン型。
function parseSessionCursor(cursor: string): number | string | undefined {
  if (cursor === '') return undefined;
  if (!isPersistedSessionCursor(cursor)) {
    throw new InvalidCursorError(cursor, 'persisted');
  }
  const trimmed = cursor.trim();
  // A bare offset parses as a number; a composite cursor stays opaque so it
  // can be handed back to the persisted listing layer verbatim.
  // 日本語
  // 素のオフセットは数値として解析する。複合カーソルは永続一覧層へそのまま返せるよう、不透明な文字列のまま保つ。
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : trimmed;
}

// 【補足】organized ビューのカーソルの中身（JSON を base64url でエンコードしてクライアントに渡す）。
// last は前ページ最後の行の並びキー、emitted は既に出力した ID（重複出力防止用）。
// group / archiveState / sourceType などはカーソル発行時の条件で、別条件のリクエストに流用されるのを検出するために含める。
interface OrganizedCursor {
  sortBy?: 'updatedAt' | 'lastUserPromptAt';
  catalogKind?: 'organized';
  paginateMerged?: boolean;
  group: string;
  archiveState: SessionArchiveState;
  sourceType?: string;
  sourceId?: string;
  conversationKind?: 'standalone-top-level';
  last: OrganizedCursorKey;
  emitted?: string[];
}

// 【補足】organized ビューの並びキー: ピン留め → アクティビティ時刻 → セッション ID の順に比較する。
interface OrganizedCursorKey {
  isPinned: boolean;
  activityTime: number;
  sessionId: string;
}

// 【補足】稼働中セッション一覧カーソルの並びキー（アクティビティ時刻 + セッション ID）。
interface LiveSessionCursorKey {
  activityTime: number;
  sessionId: string;
}

/**
 * `emitted` is optional so cursors minted before the field existed stay
 * valid; absent means no identities are excluded.
 *
 * 日本語
 * `emitted` は省略可能にしてあるので、このフィールドができる前に発行されたカーソルも有効なまま使える。
 * 省略時は除外する ID が無いという意味になる。
 * 【補足】戻り値: 正常なら ID 配列、形式不正なら undefined（呼び出し側で InvalidCursorError にする）。
 */
function parseEmittedSessionIds(value: unknown): readonly string[] | undefined {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.some((id) => typeof id !== 'string' || id.length === 0)
  ) {
    return undefined;
  }
  return value as string[];
}

// 【補足】organized カーソルをデコードして検証する。
// 1. base64url → UTF-8 文字列 → JSON の順に復元する。
// 2. 型と値（last の各項目）を unknown から手作業で検証する（外部入力なので型アサーションだけを信用しない）。
// 3. カーソル発行時の条件（group / archiveState / sortBy / sourceType など）が今回のリクエストと一致するか確認する。
// 4. 何か一つでも不正なら、try 内で投げた Error も含めて catch で InvalidCursorError に統一する。
// 【補足】`as` は Java のキャストと違い実行時チェックを一切しない。そのため typeof 等で明示的に確かめている。
function parseOrganizedCursor(
  cursor: string,
  expected: {
    group: string;
    archiveState: SessionArchiveState;
    paginateMerged: boolean;
    sortBy?: 'updatedAt' | 'lastUserPromptAt';
    sourceType?: string;
    sourceId?: string;
    conversationKind?: 'standalone-top-level';
  },
): { last: OrganizedCursorKey; emitted: readonly string[] } | undefined {
  if (cursor === '') return undefined;
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed = JSON.parse(decoded) as unknown;
    const last = (parsed as OrganizedCursor).last;
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed) ||
      typeof last !== 'object' ||
      last === null ||
      Array.isArray(last) ||
      typeof last.isPinned !== 'boolean' ||
      typeof last.activityTime !== 'number' ||
      !Number.isFinite(last.activityTime) ||
      typeof last.sessionId !== 'string' ||
      last.sessionId.length === 0 ||
      ((parsed as OrganizedCursor).catalogKind !== undefined &&
        (parsed as OrganizedCursor).catalogKind !== 'organized') ||
      ((parsed as OrganizedCursor).paginateMerged !== undefined &&
        (parsed as OrganizedCursor).paginateMerged !==
          expected.paginateMerged) ||
      ((parsed as OrganizedCursor).sortBy ?? 'updatedAt') !==
        (expected.sortBy ?? 'updatedAt') ||
      (parsed as OrganizedCursor).group !== expected.group ||
      (parsed as OrganizedCursor).archiveState !== expected.archiveState ||
      (parsed as OrganizedCursor).sourceType !== expected.sourceType ||
      (parsed as OrganizedCursor).sourceId !== expected.sourceId ||
      (parsed as OrganizedCursor).conversationKind !== expected.conversationKind
    ) {
      throw new Error('invalid organized cursor');
    }
    const emitted = parseEmittedSessionIds((parsed as OrganizedCursor).emitted);
    if (emitted === undefined) {
      throw new Error('invalid organized cursor');
    }
    return { last, emitted };
  } catch {
    throw new InvalidCursorError(cursor, 'organized');
  }
}

// 【補足】organized カーソルを生成する。JSON → base64url（URL セーフな Base64）でエンコードする。
// emitted が空なら項目自体を省略してカーソルを短く保つ。
function encodeOrganizedCursor(
  last: OrganizedCursorKey,
  group: string,
  archiveState: SessionArchiveState,
  paginateMerged: boolean,
  sourceType?: string,
  sourceId?: string,
  conversationKind?: 'standalone-top-level',
  emitted: readonly string[] = [],
  sortBy?: 'updatedAt' | 'lastUserPromptAt',
): string {
  return Buffer.from(
    JSON.stringify({
      catalogKind: 'organized',
      sortBy,
      paginateMerged,
      group,
      archiveState,
      sourceType,
      sourceId,
      conversationKind,
      last,
      ...(emitted.length > 0 ? { emitted } : {}),
    }),
    'utf8',
  ).toString('base64url');
}

// 【補足】稼働中セッション一覧用カーソルのデコードと検証。不正なら InvalidCursorError(kind='live')。
function parseLiveSessionCursor(
  cursor: string,
): LiveSessionCursorKey | undefined {
  if (cursor === '') return undefined;
  try {
    const parsed = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8'),
    ) as unknown;
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed) ||
      typeof (parsed as LiveSessionCursorKey).activityTime !== 'number' ||
      !Number.isFinite((parsed as LiveSessionCursorKey).activityTime) ||
      typeof (parsed as LiveSessionCursorKey).sessionId !== 'string' ||
      (parsed as LiveSessionCursorKey).sessionId.length === 0
    ) {
      throw new Error('invalid live cursor');
    }
    return parsed as LiveSessionCursorKey;
  } catch {
    throw new InvalidCursorError(cursor, 'live');
  }
}

function encodeLiveSessionCursor(last: LiveSessionCursorKey): string {
  return Buffer.from(JSON.stringify(last), 'utf8').toString('base64url');
}

/** Binds an opaque cursor to the metadata filter that produced it. （不透明なカーソルを、それを生成したメタデータ絞り込み条件に結び付ける） */
interface SessionMetadataFilter {
  sortBy?: 'updatedAt' | 'lastUserPromptAt';
  parentSessionId?: string;
  sourceType?: string;
  sourceId?: string;
  conversationKind?: 'standalone-top-level';
}

// 【補足】セッションが起動元（source）の絞り込み条件に合うかを判定する。
// - conversationKind が 'standalone-top-level' なら、トップレベルの独立会話以外を除外する。
// - sourceType は完全一致。ただし 'default' 指定時は、旧来の未設定（undefined）と 'qwen-live' も含める。
// - sourceId は指定時のみ完全一致で比較する。
function matchesSessionMetadataSource(
  session: BridgeSessionSummary,
  filter: Pick<
    SessionMetadataFilter,
    'sourceType' | 'sourceId' | 'conversationKind'
  >,
): boolean {
  if (
    filter.conversationKind === 'standalone-top-level' &&
    classifyTopLevelConversationSource(session)?.kind !== 'standalone'
  ) {
    return false;
  }
  const sourceTypeMatches =
    filter.sourceType === undefined ||
    session.sourceType === filter.sourceType ||
    // Live-created tasks retain attribution while sharing the task catalog. （稼働中に作成されたタスクは、タスクカタログを共有しつつ起動元の情報を保持する）
    (filter.sourceType === 'default' &&
      (session.sourceType === undefined || session.sourceType === 'qwen-live'));
  return (
    sourceTypeMatches &&
    // Source identifiers remain exact within the selected catalog. （選択されたカタログ内では、起動元 ID は完全一致で比較する）
    (filter.sourceId === undefined || session.sourceId === filter.sourceId)
  );
}

// 【補足】メタデータ絞り込み（親セッション/起動元）付き一覧のカーソルを検証する。
// parseOrganizedCursor と同じ方針で、カーソル内の条件が今回のリクエスト条件と一致しなければ拒否する。
// エラー種別は、親セッション指定があれば 'parent'、無ければ 'metadata' として報告する。
// 【補足】`SessionMetadataFilter & {...}` は交差型（intersection type）で、両方のプロパティを併せ持つ型。
function parseMetadataSessionCursor(
  cursor: string,
  expected: SessionMetadataFilter & {
    archiveState: SessionArchiveState;
    paginateMerged: boolean;
  },
): { last: LiveSessionCursorKey; emitted: readonly string[] } | undefined {
  if (cursor === '') return undefined;
  try {
    const parsed = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8'),
    ) as unknown;
    const last = (parsed as { last?: LiveSessionCursorKey }).last;
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed) ||
      typeof last !== 'object' ||
      last === null ||
      Array.isArray(last) ||
      typeof last.activityTime !== 'number' ||
      !Number.isFinite(last.activityTime) ||
      typeof last.sessionId !== 'string' ||
      last.sessionId.length === 0 ||
      ((parsed as { catalogKind?: unknown }).catalogKind !== undefined &&
        (parsed as { catalogKind?: unknown }).catalogKind !== 'metadata') ||
      ((parsed as { paginateMerged?: unknown }).paginateMerged !== undefined &&
        (parsed as { paginateMerged?: unknown }).paginateMerged !==
          expected.paginateMerged) ||
      ((parsed as { sortBy?: unknown }).sortBy ?? 'updatedAt') !==
        (expected.sortBy ?? 'updatedAt') ||
      (parsed as { parentSessionId?: unknown }).parentSessionId !==
        expected.parentSessionId ||
      (parsed as { sourceType?: unknown }).sourceType !== expected.sourceType ||
      (parsed as { sourceId?: unknown }).sourceId !== expected.sourceId ||
      (parsed as { conversationKind?: unknown }).conversationKind !==
        expected.conversationKind ||
      (parsed as { archiveState?: unknown }).archiveState !==
        expected.archiveState
    ) {
      throw new Error('invalid metadata cursor');
    }
    const emitted = parseEmittedSessionIds(
      (parsed as { emitted?: unknown }).emitted,
    );
    if (emitted === undefined) {
      throw new Error('invalid metadata cursor');
    }
    return {
      last: { activityTime: last.activityTime, sessionId: last.sessionId },
      emitted,
    };
  } catch {
    throw new InvalidCursorError(
      cursor,
      expected.parentSessionId !== undefined ? 'parent' : 'metadata',
    );
  }
}

// 【補足】メタデータ絞り込みカーソルを生成する。filter の内容をスプレッドで展開してカーソルに埋め込む。
function encodeMetadataSessionCursor(
  last: LiveSessionCursorKey,
  filter: SessionMetadataFilter,
  archiveState: SessionArchiveState,
  paginateMerged: boolean,
  emitted: readonly string[] = [],
): string {
  return Buffer.from(
    JSON.stringify({
      catalogKind: 'metadata',
      paginateMerged,
      ...filter,
      archiveState,
      last,
      ...(emitted.length > 0 ? { emitted } : {}),
    }),
    'utf8',
  ).toString('base64url');
}

/**
 * Enrich persisted session summaries with worktree metadata from sidecar
 * files so the ⑂ badge survives daemon restarts. Shared by all three
 * listing paths (default, organized, metadata-filtered).
 *
 * 日本語
 * 永続セッションの要約に、サイドカーファイルから得た worktree メタデータを付与し、
 * デーモンを再起動しても ⑂ バッジが残るようにする。3 つの一覧経路（既定、organized、メタデータ絞り込み）すべてで共有される。
 * 【注意: 実装との差異】この JSDoc は内容的には下の enrichWorktreeSidecars() の説明だが、
 * 直下にある isBridgeSessionRetirementFenced() の上に置かれている。
 * 【補足】isBridgeSessionRetirementFenced() 自体は、セッションが「退役（retirement）」済みとして
 * ブリッジ上でフェンス（以後の操作を拒否する印）されているかを返す。正規化前後の両方の ID を確認し、
 * 台帳が読めない場合は安全側（true）に倒す。worktree-retention.ts や routes/session.ts から使われる。
 */
export function isBridgeSessionRetirementFenced(
  bridge: Partial<Pick<AcpSessionBridge, 'getSessionRetirement'>>,
  sessionId: string,
): boolean {
  if (!bridge.getSessionRetirement) return false;
  const normalized = normalizeSessionIdForLookup(sessionId);
  const ids = normalized === sessionId ? [sessionId] : [sessionId, normalized];
  try {
    return ids.some((id) => Boolean(bridge.getSessionRetirement!(id)));
  } catch {
    // Unreadable or corrupt retirement ledger entries fail closed.
    // （読めない、または破損した退役台帳エントリは「フェンスあり」として安全側に倒す）
    return true;
  }
}

// 【補足】永続セッション要約（bySessionId）を、worktree サイドカーの内容で上書き更新する（Map をその場で変更する）。
// 各セッションごとの流れ:
// 1. サイドカーを読む。読めない場合は、既に削除済み表示ならその復元可能フラグだけを false にする。
//    サイドカーが存在しない場合は worktree 情報を取り除く。
// 2. チェックアウト内のマーカーがこのセッションを指していなければ、チェックアウト消失の可能性を調べる。
//    実際に存在せず（ENOENT）、セッション/slug が厳密に対応する退避スナップショットがあれば「削除済み（復元可能候補）」とする。
// 3. 削除済みかつ active 一覧で、退役フェンスも無ければ、本当に復元できるか（canRestore）を判定する。
// 4. 最終的な worktree 情報（slug, path, branch, baseCommit など）を組み立てて行に設定する。
// 【補足】signal?.throwIfAborted() は中断シグナル（AbortSignal）が発火済みなら例外を投げ、長いループを素早く止める。
export async function enrichWorktreeSidecars(
  bySessionId: Map<string, BridgeSessionSummary>,
  sessionService: SessionService,
  archiveState: SessionArchiveState = 'active',
  signal?: AbortSignal,
  isSessionRetirementFenced?: (sessionId: string) => boolean,
): Promise<void> {
  // 【補足】ランタイムのルート候補（プロジェクトルートと Git リポジトリのトップ）を初回だけ計算してキャッシュする遅延評価。
  let runtimeRoots: readonly string[] | undefined;
  const getRuntimeRoots = async () => {
    if (runtimeRoots !== undefined) return runtimeRoots;
    const roots = new Set([sessionService.getProjectRoot()]);
    try {
      const repoTop = await new GitWorktreeService(
        sessionService.getProjectRoot(),
      ).getRepoTopLevel();
      if (repoTop) roots.add(repoTop);
    } catch {
      // The runtime root still bounds a plain workspace. Ownership
      // calibration and the actual restore use a fresh Git read.
      // （Git が読めなくても、通常のワークスペースならランタイムのルートだけで範囲を限定できる。
      // 所有権の確認や実際の復元時には改めて Git を読み直す）
    }
    runtimeRoots = [...roots];
    return runtimeRoots;
  };
  for (const [sessionId, summary] of bySessionId) {
    signal?.throwIfAborted();
    const sidecarPath = sessionService.getWorktreeSessionPathForArchiveState(
      sessionId,
      archiveState,
    );
    // 【補足】`Awaited<ReturnType<typeof f>>` は「非同期関数 f の戻り値 Promise を解いた型」を取り出す型演算。
    let sidecar: Awaited<ReturnType<typeof readWorktreeSession>>;
    let readFailed = false;
    try {
      sidecar = await readWorktreeSession(sidecarPath, {
        signal,
        onInvalid: () => {
          readFailed = true;
        },
      });
    } catch {
      signal?.throwIfAborted();
      sidecar = null;
      readFailed = true;
    }
    if (!sidecar) {
      if (readFailed) {
        if (summary.worktree?.worktreeRemoved) {
          bySessionId.set(sessionId, {
            ...summary,
            worktree: { ...summary.worktree, canRestore: false },
          });
        }
        continue;
      }
      if (summary.worktree) {
        const updated = { ...summary };
        delete updated.worktree;
        bySessionId.set(sessionId, updated);
      }
      continue;
    }
    let removed = sidecar.worktreeRemoved;
    if (
      !removed &&
      (await readWorktreeSessionMarker(sidecar.worktreePath)) !== sessionId
    ) {
      // A historical removal can lose the checkout and its marker before the
      // sidecar binding is written. Only a genuinely absent checkout with an
      // exact session/slug pair may be exposed as a retained snapshot.
      // 日本語
      // 過去の削除処理では、サイドカーの結び付けが書き込まれる前にチェックアウトとそのマーカーが失われることがある。
      // チェックアウトが本当に存在せず、セッションと slug の組が厳密に一致する場合だけ、保持スナップショットとして公開してよい。
      try {
        await fs.lstat(sidecar.worktreePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          const candidate = await preclassifyWorktreeCleanup(
            sessionService,
            sessionId,
            sessionService.getProjectRoot(),
            {
              quiet: true,
              runtimeRoots: await getRuntimeRoots(),
              worktreeRoot: sessionService.getWorktreeRoot?.(),
            },
          );
          if (
            candidate &&
            path.dirname(candidate.sidecarPath) === path.dirname(sidecarPath)
          ) {
            try {
              await assertRestoreCoordinates(candidate);
              const selected = await selectWorktreeSnapshot({
                directory: path.dirname(candidate.sidecarPath),
                sessionId,
                slug: candidate.sidecar.slug,
              });
              if (selected) {
                removed = { archiveKey: path.basename(selected.snapshotPath) };
              }
            } catch {
              // Invalid coordinates or an unreadable pair are not a restore
              // capability; leave the ordinary missing-owner handling intact.
              // （座標が不正、またはスナップショットの組が読めない場合は復元可能とは見なさず、
              // 通常の「所有者不明」処理をそのまま残す）
            }
          }
        }
      }
      if (!removed) {
        if (summary.worktree) {
          const stripped = { ...summary };
          delete stripped.worktree;
          bySessionId.set(sessionId, stripped);
        }
        continue;
      }
    }
    let canRestore = false;
    if (
      removed &&
      archiveState === 'active' &&
      !isSessionRetirementFenced?.(sessionId)
    ) {
      try {
        // The restore route refuses every non-active location, so a row that
        // still has an archived twin must not advertise a capability the
        // click can never satisfy.
        // 日本語
        // 復元ルートは active 以外の所在をすべて拒否するので、アーカイブ側にも同じセッションがある行では、
        // クリックしても決して満たせない機能（復元可能）を表示してはならない。
        if (
          (await sessionService.getMaintainableSessionLocation(sessionId)) ===
          'active'
        ) {
          const candidate = await preclassifyWorktreeCleanup(
            sessionService,
            sessionId,
            sessionService.getProjectRoot(),
            {
              quiet: true,
              runtimeRoots: await getRuntimeRoots(),
              worktreeRoot: sessionService.getWorktreeRoot?.(),
            },
          );
          if (
            candidate &&
            path.dirname(candidate.sidecarPath) === path.dirname(sidecarPath)
          ) {
            await assertRestoreCoordinates(candidate);
            try {
              canRestore =
                (await selectWorktreeSnapshot({
                  directory: path.dirname(sidecarPath),
                  sessionId,
                  slug: sidecar.slug,
                  archiveKey: removed.archiveKey,
                })) !== undefined;
            } catch {
              canRestore = false;
            }
            if (!canRestore && candidate.otherStateSidecarDir !== undefined) {
              canRestore = await canConvergeInterruptedSnapshotMove(
                candidate.otherStateSidecarDir,
                path.dirname(sidecarPath),
                sessionId,
                sidecar.slug,
                removed.archiveKey,
              );
            }
          }
        }
      } catch {
        // An unavailable pair is shown as such, never as a restore capability.
        // （スナップショットの組が利用できない場合はその旨を表示し、決して復元可能とはしない）
      }
    }
    // Normal metadata remains with its scan snapshot so a concurrent sidecar
    // write never tears a cold response; refresh coordinates only when a
    // previously removed entry has just been restored or no worktree was
    // cached yet.
    //
    // 日本語
    // 通常のメタデータは走査時のスナップショットのまま保つので、並行するサイドカー書き込みが
    // コールド応答を中途半端な状態にすることはない。座標（slug/path/branch 等）を更新するのは、
    // 以前に削除済みだったエントリが復元された直後か、まだ worktree 情報がキャッシュされていない場合だけ。
    const worktree =
      !removed &&
      summary.worktree &&
      summary.worktree.worktreeRemoved === undefined
        ? { ...summary.worktree }
        : {
            ...(summary.worktree ?? {}),
            slug: sidecar.slug,
            path: sidecar.worktreePath,
            branch: sidecar.worktreeBranch,
            baseCommit:
              sidecar.worktreeBase || sidecar.originalHeadCommit || undefined,
            baseBranch: sidecar.originalBranch || undefined,
          };
    delete worktree.worktreeRemoved;
    delete worktree.canRestore;
    if (removed) {
      worktree.worktreeRemoved = removed;
      worktree.canRestore = canRestore;
    }
    bySessionId.set(sessionId, {
      ...summary,
      worktree,
    });
  }
}

/**
 * Enrich persisted session summaries with GitHub PR bindings from sidecar
 * files so the binding survives daemon restarts. Same pattern as
 * {@link enrichWorktreeSidecars}. Runs before the live merge, when the map
 * only holds persisted summaries — {@link mergeLiveSessionSummary} merges
 * these with the live entry's daemon-lifetime bindings.
 *
 * 日本語
 * 永続セッションの要約に、サイドカーファイルから得た GitHub PR の紐付けを付与し、デーモンを再起動しても
 * 紐付けが残るようにする。{@link enrichWorktreeSidecars} と同じパターン。マップが永続分の要約だけを
 * 保持している稼働中マージ前に実行される。{@link mergeLiveSessionSummary} が、これらを稼働中エントリの
 * デーモン存続期間中の紐付けとマージする。
 */
async function enrichPrSidecars(
  bySessionId: Map<string, BridgeSessionSummary>,
  sessionService: SessionService,
  // Required (no default): silently defaulting to 'active' would let a
  // future archived-listing call site that omits the argument enrich from
  // the wrong chats dir and drop every binding.
  // 日本語
  // 必須（既定値なし）: 黙って 'active' を既定にすると、将来アーカイブ一覧の呼び出し箇所が引数を省略した場合に、
  // 間違ったチャットディレクトリから付与してしまい、紐付けをすべて失う。
  archiveState: SessionArchiveState,
  signal?: AbortSignal,
): Promise<void> {
  for (const [sessionId, summary] of bySessionId) {
    signal?.throwIfAborted();
    let result: Awaited<ReturnType<typeof readSessionPrsDetailed>>;
    try {
      const sidecarPath = sessionService.getPrSessionPathForArchiveState(
        sessionId,
        archiveState,
      );
      result = signal
        ? await readSessionPrsDetailed(sidecarPath, { signal })
        : await readSessionPrsDetailed(sidecarPath);
    } catch {
      signal?.throwIfAborted();
      result = { status: 'invalid' };
    }
    if (result.status === 'ok') {
      bySessionId.set(sessionId, {
        ...summary,
        prs: sidecarToPrInfos(result.prs),
      });
    }
    // An unreadable sidecar is UNKNOWN bindings, not an unbind: leave `prs`
    // unset rather than projecting an empty list. The PR-bindings snapshot
    // reads the sidecars itself and reports such a session as partial.
    //
    // 日本語
    // 読めないサイドカーは「紐付け不明」であって「紐付け解除」ではない。空リストとして投影せず `prs` を未設定のまま残す。
    // PR 紐付けのスナップショット機能は自分でサイドカーを読み、そのようなセッションを部分的（partial）として報告する。
  }
}

/**
 * Enrich persisted session summaries with the restorable artifact count from
 * the summary sidecar so the header entry can show it at click time. Same
 * best-effort pattern as {@link enrichPrSidecars}: a missing or unreadable
 * sidecar is an UNKNOWN count, not zero artifacts, and leaves the field
 * unset. Runs before the live merge; a live entry's own count supersedes it.
 *
 * 日本語
 * 永続セッションの要約に、要約サイドカーから得た「復元可能な成果物の件数」を付与し、ヘッダーの項目が
 * クリック時に件数を表示できるようにする。{@link enrichPrSidecars} と同じベストエフォートのパターン:
 * サイドカーが無い・読めない場合は「件数不明」であって 0 件ではないので、フィールドは未設定のままにする。
 * 稼働中マージの前に実行され、稼働中エントリ自身の件数があればそちらが優先される。
 */
async function enrichArtifactSummaries(
  bySessionId: Map<string, BridgeSessionSummary>,
  sessionService: SessionService,
  archiveState: SessionArchiveState,
  signal?: AbortSignal,
): Promise<void> {
  for (const [sessionId, summary] of bySessionId) {
    signal?.throwIfAborted();
    let count: number | undefined;
    try {
      const sidecarPath = sessionService.getArtifactSummaryPathForArchiveState(
        sessionId,
        archiveState,
      );
      // Yield between reads so a cancelled page stops doing work promptly. （読み込みの合間に制御を返し、取り消されたページの処理がすぐ止まるようにする）
      const sidecar = signal
        ? await readSessionArtifactSummarySidecarAsync(sidecarPath, { signal })
        : await readSessionArtifactSummarySidecarAsync(sidecarPath);
      count = sidecar?.artifactCount;
    } catch {
      signal?.throwIfAborted();
      count = undefined;
    }
    if (count !== undefined && count > 0) {
      bySessionId.set(sessionId, { ...summary, artifactCount: count });
    }
  }
}

/**
 * Enrich persisted session summaries with the goal list projection from
 * sidecar files, so the sidebar marker survives daemon restarts and shows
 * for unloaded/archived sessions the live-only Goals listing cannot see.
 * Same pattern as {@link enrichPrSidecars}; disk-only, no IPC probes. An
 * absent or unreadable sidecar leaves `goal` unset (no marker).
 *
 * 日本語
 * 永続セッションの要約に、サイドカーファイルから得たゴール（goal）一覧の投影を付与する。これにより、
 * サイドバーの印がデーモン再起動後も残り、稼働中セッションしか見えない Goals 一覧では見えない
 * 未ロード/アーカイブ済みセッションにも表示される。{@link enrichPrSidecars} と同じパターンで、
 * ディスクのみを読み、IPC による問い合わせは行わない。サイドカーが無い・読めない場合は `goal` を未設定（印なし）のままにする。
 */
async function enrichGoalSidecars(
  bySessionId: Map<string, BridgeSessionSummary>,
  sessionService: SessionService,
  archiveState: SessionArchiveState,
  signal?: AbortSignal,
): Promise<void> {
  for (const [sessionId, summary] of bySessionId) {
    signal?.throwIfAborted();
    let sidecar: Awaited<ReturnType<typeof readSessionGoalSidecar>>;
    try {
      const sidecarPath = sessionService.getGoalSessionPathForArchiveState(
        sessionId,
        archiveState,
      );
      sidecar = signal
        ? await readSessionGoalSidecar(sidecarPath, { signal })
        : await readSessionGoalSidecar(sidecarPath);
    } catch {
      signal?.throwIfAborted();
      sidecar = null;
    }
    if (sidecar) {
      bySessionId.set(sessionId, {
        ...summary,
        goal: {
          status: sidecar.status,
          objective: sidecar.objective,
          updatedAt: new Date(sidecar.updatedAt).toISOString(),
        },
      });
    }
  }
}

/**
 * Teardown flush codes: `flushPromptTerminals` publishes an `error` terminal
 * with one of these codes for every still-pending prompt when the daemon
 * shuts down, the agent channel exits, or the session is closed/killed. The
 * turn was cut off by teardown, not by a model failure, so the session can
 * offer "Continue execution" on its next load.
 *
 * 日本語
 * 終了処理（teardown）時のフラッシュで使うコード: デーモンの停止、エージェントとの通信チャネルの終了、
 * セッションのクローズ/強制終了の際に、`flushPromptTerminals` が未完了のプロンプトすべてに対して
 * これらのコードのいずれかを持つ `error` 終端レコードを発行する。そのターンはモデルの失敗ではなく
 * 終了処理で打ち切られたので、次回ロード時にセッションは「実行を続ける（Continue execution）」を提示できる。
 */
const CONTINUATION_TEARDOWN_CODES = new Set([
  'daemon_shutdown',
  'channel_closed',
  'session_closed',
  'session_killed',
]);

/**
 * Only the ledger's last record decides, so a small tail window suffices;
 * the reader drops a torn final line and falls back to the previous record.
 *
 * 日本語
 * 判定に使うのは台帳（ledger）の最後のレコードだけなので、末尾の小さな範囲を読めば足りる。
 * 読み取り側は途中で切れた最終行を捨て、1 つ前のレコードにフォールバックする。
 */
const CONTINUATION_LEDGER_TAIL_BYTES = 4 * 1024;

/**
 * Enrich persisted summaries with prompt-ledger continuation evidence so the
 * sidebar can mark sessions whose latest prompt was cut off mid-flight. Same
 * pattern as {@link enrichPrSidecars}; active sessions only — the ledger path
 * is the active one, and archived conversations are closed. Fail-closed: an
 * unreadable ledger leaves the field absent.
 *
 * 日本語
 * 永続セッションの要約に、プロンプト台帳（prompt ledger）から得た「続行が必要」の根拠を付与し、
 * 最新のプロンプトが実行途中で打ち切られたセッションにサイドバーで印を付けられるようにする。
 * {@link enrichPrSidecars} と同じパターンで、対象は active セッションのみ（台帳のパスは active 側のもので、
 * アーカイブ済みの会話は閉じているため）。安全側に倒す（fail-closed）: 台帳が読めなければフィールドは付けない。
 */
async function enrichPromptContinuation(
  bySessionId: Map<string, BridgeSessionSummary>,
  sessionService: SessionService,
  archiveState: SessionArchiveState,
  signal?: AbortSignal,
): Promise<void> {
  if (archiveState !== 'active') return;
  let scanned = 0;
  for (const [sessionId, summary] of bySessionId) {
    signal?.throwIfAborted();
    // The ledger reads are synchronous; yield periodically so a large
    // result does not stall the daemon's event loop.
    // （台帳の読み取りは同期処理なので、結果が多い場合でもデーモンのイベントループを止めないよう、定期的に制御を返す）
    // 【補足】64 件ごとに setImmediate で一度イベントループに処理を譲り、他のリクエストを処理させる。
    if (++scanned % 64 === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      signal?.throwIfAborted();
    }
    let records: ReturnType<typeof readPromptLedgerRecords>;
    try {
      records = readPromptLedgerRecords(
        sessionService.getPromptLedgerPath(sessionId),
        { tailBytes: CONTINUATION_LEDGER_TAIL_BYTES },
      );
    } catch {
      signal?.throwIfAborted();
      continue;
    }
    const last = records[records.length - 1];
    if (!last) continue;
    // 【補足】打ち切り判定: 最後のレコードが終端（terminal）でない＝受理されたまま終わっていない、
    // または終端が 'interrupted'（中断）か、終了処理由来のエラーコードなら「続行が必要」とする。
    const cutOff = !isPromptLedgerTerminalRecord(last)
      ? true // dangling admission: no terminal ever landed （宙ぶらりんの受理記録: 終端レコードが一度も書かれていない）
      : last.terminal === 'interrupted' ||
        (last.terminal === 'error' &&
          last.code !== undefined &&
          CONTINUATION_TEARDOWN_CODES.has(last.code));
    if (cutOff) {
      bySessionId.set(sessionId, { ...summary, needsContinuation: true });
    }
  }
}

// 【補足】SessionService.listSessions() が返す永続セッション項目を、API 応答用の BridgeSessionSummary に変換する。
// 表示名はユーザー指定のタイトルを優先し、無ければ最初のプロンプト。稼働状態の項目（clientCount 等）は既定値で埋める。
function toSummary(item: {
  sessionId: string;
  cwd: string;
  startTime: string;
  mtime: number;
  prompt: string;
  customTitle?: string;
  titleSource?: 'manual' | 'auto';
  parentSessionId?: string;
  sourceType?: string;
  sourceId?: string;
  isArchived?: boolean;
}): BridgeSessionSummary {
  return {
    sessionId: item.sessionId,
    workspaceCwd: item.cwd,
    createdAt: item.startTime,
    updatedAt: new Date(item.mtime).toISOString(),
    displayName: item.customTitle || item.prompt,
    ...(item.customTitle && item.titleSource
      ? { titleSource: item.titleSource }
      : {}),
    ...(item.parentSessionId ? { parentSessionId: item.parentSessionId } : {}),
    ...(item.sourceType ? { sourceType: item.sourceType } : {}),
    ...(item.sourceId !== undefined ? { sourceId: item.sourceId } : {}),
    clientCount: 0,
    hasActivePrompt: false,
    isArchived: item.isArchived === true,
  };
}

// 【補足】セッションが今まさに作業中か（プロンプト実行中、アクティブ、バックグラウンドタスク実行中など）を判定する。
function hasActiveSessionWork(session: BridgeSessionSummary): boolean {
  return (
    session.hasActivePrompt ||
    session.activeWorkState === 'active' ||
    session.hasRunningBackgroundTasks === true ||
    Boolean(session.backgroundTurn)
  );
}

/**
 * Merges a live session's summary onto its persisted counterpart for a session
 * that exists in both. The persisted record owns identity/immutable facts
 * (`createdAt`, `parentSessionId` lineage) while the live entry owns volatile
 * state (`clientCount`, `hasActivePrompt`, a fresher `displayName`). `updatedAt`
 * is the one field neither side owns outright: the later valid value wins.
 * Shared by all three list paths (default, organized, metadata-filtered) so the merge
 * rule lives in one place.
 *
 * 日本語
 * 永続側と稼働中側の両方に存在するセッションについて、稼働中の要約を永続側の要約に重ねてマージする。
 * 永続レコードは同一性や不変の事実（`createdAt`、`parentSessionId` による系譜）を所有し、稼働中エントリは
 * 変化しやすい状態（`clientCount`、`hasActivePrompt`、より新しい `displayName`）を所有する。
 * `updatedAt` だけはどちらも完全には所有しないフィールドで、有効な値のうち後のものが勝つ。
 * 3 つの一覧経路（既定、organized、メタデータ絞り込み）すべてで共有し、マージ規則を 1 か所にまとめている。
 */
function mergeLiveSessionSummary(
  existing: BridgeSessionSummary,
  live: BridgeSessionSummary,
): BridgeSessionSummary {
  const merged: BridgeSessionSummary = {
    ...existing,
    ...live,
    createdAt: existing.createdAt,
    displayName: live.displayName ?? existing.displayName,
    // Immutable lineage; the persisted transcript is authoritative, and a live
    // entry only carries it when spawned this run.
    // （不変の系譜情報。永続の会話記録が正であり、稼働中エントリがこれを持つのは今回の起動中に生成された場合だけ）
    parentSessionId: existing.parentSessionId ?? live.parentSessionId,
    sourceType: existing.sourceType ?? live.sourceType,
    sourceId:
      existing.sourceType !== undefined ? existing.sourceId : live.sourceId,
    updatedAt: laterActivityTimestamp(live.updatedAt, existing.updatedAt),
    clientCount: live.clientCount,
    hasActivePrompt: live.hasActivePrompt,
    backgroundTurn: live.backgroundTurn,
    hasRunningBackgroundTasks: live.hasRunningBackgroundTasks,
    isArchived: false,
  };
  if (live.worktree) {
    // Snapshot lifecycle changes are owned by the sidecar, not a live
    // summary that may predate its removal or restoration.
    // （スナップショットのライフサイクル変化（削除/復元）はサイドカーが所有する。
    // その削除や復元より前の古い稼働中要約に任せてはならない）
    const worktree = { ...live.worktree };
    delete worktree.worktreeRemoved;
    delete worktree.canRestore;
    const removed = existing.worktree?.worktreeRemoved;
    if (removed) {
      merged.worktree = {
        ...worktree,
        worktreeRemoved: removed,
        ...(existing.worktree?.canRestore !== undefined
          ? { canRestore: existing.worktree.canRestore }
          : {}),
      };
    } else {
      merged.worktree = worktree;
    }
  }
  // Work in flight supersedes the persisted cut-off evidence: the running
  // turn owns the transcript tail now, so a fresh catalog read of a running
  // session must not carry the continuation hint.
  // 日本語
  // 実行中の作業は、永続側の打ち切りの根拠より優先する: 実行中のターンが今は会話記録の末尾を所有しているので、
  // 実行中セッションをカタログから新たに読んだ結果に「続行」のヒントを含めてはならない。
  if (hasActiveSessionWork(merged)) {
    delete merged.needsContinuation;
  }
  // The live entry only knows PR bindings from this daemon lifetime while the
  // sidecar-enriched persisted summary holds the full history. The sidecar is
  // the append-only binding-time record (last = latest — the order the badge
  // renders by), so it supplies the merged order; the live entry overlays
  // fresher volatile data onto it. Positional concatenation (persisted-only
  // before live) breaks that order whenever a persisted-only binding is
  // NEWER than a live one — exactly what a shell-hook write lands after a
  // GitDialog bind. For `state` the sidecar wins: the refresh timer rewrites
  // it there, while the live entry is frozen at bind-time.
  //
  // 日本語
  // 稼働中エントリはこのデーモン起動中の PR 紐付けしか知らないが、サイドカーで補完された永続要約は全履歴を持つ。
  // サイドカーは紐付け時点を追記していく記録（最後 = 最新で、バッジもこの順で描画する）なので、マージ後の順序は
  // サイドカーが決め、稼働中エントリはより新しい変化しやすいデータをその上に重ねる。位置による連結
  // （永続のみの分を稼働中の分より前に置く）は、永続のみの紐付けが稼働中の紐付けより新しいときに順序を壊す。
  // これはまさに、GitDialog での紐付けの後にシェルフックが書き込むケースで起きる。
  // `state` についてはサイドカーが勝つ: 更新タイマーはそちらを書き換えるが、稼働中エントリは紐付け時点で固定されている。
  if (existing.prs || live.prs) {
    merged.prs = mergeSummaryPrs(existing.prs, live.prs);
  }
  // The live entry is authoritative for its artifact count (the spread above
  // already overlays a non-zero one). When it omits the field — count zero —
  // a stale sidecar-derived count from the persisted summary must not survive.
  // The exception is a pending restore: the entry is live but its store is
  // not hydrated yet, so the omission is unknown, not zero, and the
  // sidecar-enriched count stays until the restore settles.
  //
  // 日本語
  // 稼働中エントリはその成果物件数について正である（上のスプレッドで 0 以外の件数は既に重ねられている）。
  // 稼働中エントリがフィールドを省略している、つまり件数 0 のときは、永続要約側のサイドカー由来の古い件数を残してはならない。
  // 例外は復元処理中の場合: エントリは稼働中だがストアがまだ読み込まれていないので、省略は 0 ではなく「不明」であり、
  // 復元が落ち着くまでサイドカー由来の件数を残す。
  if (live.artifactCount === undefined && live.artifactCountPending !== true) {
    delete merged.artifactCount;
  }
  return merged;
}

// 【補足】サイドカー形式の PR 情報（SessionPr）を API 応答用の SessionPrInfo に変換する。
function sidecarToPrInfos(sidecar: readonly SessionPr[]): SessionPrInfo[] {
  return sidecar.map(toSessionPrInfo);
}

/**
 * Merges persisted (sidecar-enriched) PR bindings with a live entry's for
 * summary rendering. The sidecar is the append-only binding-time record
 * (last = latest — the order the badge renders by), so it supplies the
 * merged order; the live entry overlays fresher volatile data onto it.
 * Positional concatenation (persisted-only before live) breaks that order
 * whenever a persisted-only binding is NEWER than a live one — exactly what
 * a shell-hook write lands after a GitDialog bind. For `state` and `issues`
 * the persisted sidecar wins: the refresh timer rewrites them there, while
 * the live entry is frozen at bind-time — and only for the same PR (same
 * canonical url), whose live spelling (a query, a trailing slash) is kept.
 * A same-numbered entry at a DIFFERENT canonical url is another PR: the
 * sidecar-only writers (the shell hook, backfill) re-bind without touching
 * the live entry, so the persisted binding wins wholesale and no stale live
 * field survives; when a hand-edited sidecar holds two same-numbered
 * entries, the live binding attaches to the url-matched one. A binding
 * present only in the live entry was either bound this daemon lifetime and
 * has not landed in the sidecar yet (the newest binding), or was EVICTED
 * from the sidecar once it overflowed; eviction only happens at the cap, so
 * below it a live-only entry is genuinely the newest and at the cap it must
 * not be re-appended as the session's latest.
 *
 * 日本語
 * 要約の描画用に、永続側（サイドカーで補完済み）の PR 紐付けと稼働中エントリの紐付けをマージする。
 * サイドカーは紐付け時点を追記していく記録（最後 = 最新で、バッジもこの順で描画する）なので、
 * マージ後の順序はサイドカーが決め、稼働中エントリはより新しい変化しやすいデータをその上に重ねる。
 * 位置による連結（永続のみの分を稼働中の分より前に置く）は、永続のみの紐付けが稼働中の紐付けより
 * 新しいとき（まさに GitDialog での紐付けの後にシェルフックが書き込むケース）に順序を壊す。
 * `state` と `issues` については永続サイドカーが勝つ: 更新タイマーはそちらを書き換えるが、稼働中エントリは
 * 紐付け時点で固定されている。ただしそれは同じ PR（同じ正規化 URL）の場合だけで、その稼働中側の表記
 * （クエリや末尾スラッシュ）は保たれる。番号が同じでも正規化 URL が異なるエントリは別の PR である:
 * サイドカーだけを書く処理（シェルフック、バックフィル）は稼働中エントリに触れずに紐付け直すので、
 * 永続側の紐付けが丸ごと勝ち、稼働中側の古いフィールドは残らない。手で編集されたサイドカーに同じ番号の
 * エントリが 2 つある場合、稼働中の紐付けは URL が一致する方に付く。稼働中エントリにしかない紐付けは、
 * このデーモン起動中に紐付けられてまだサイドカーに書かれていない（最新の紐付け）か、サイドカーが
 * あふれたときに追い出された（evicted）かのどちらかである。追い出しは上限に達したときだけ起きるので、
 * 上限未満なら稼働中のみのエントリは本当に最新であり、上限に達しているならセッションの最新として再追加してはならない。
 */
function mergeSummaryPrs(
  persistedPrs: readonly SessionPrInfo[] | undefined,
  livePrs: readonly SessionPrInfo[] | undefined,
): SessionPrInfo[] {
  const live = livePrs ?? [];
  const persisted = persistedPrs ?? [];
  const liveByNumber = new Map(live.map((l) => [l.number, l]));
  const persistedNumbers = new Set(persisted.map((p) => p.number));
  const consumedLive = new Set<number>();
  const ordered: SessionPrInfo[] = [];
  for (const p of persisted) {
    const liveEntry = liveByNumber.get(p.number);
    if (!liveEntry) {
      ordered.push(p);
      continue;
    }
    const samePr =
      canonicalSessionPrUrl(p.url) === canonicalSessionPrUrl(liveEntry.url);
    // Matched by url, not a number-keyed map: a hand-edited sidecar can
    // hold two same-numbered entries, and the live binding must attach to
    // its own entry, not whichever one comes last.
    // （番号をキーにした Map ではなく URL で照合する: 手で編集されたサイドカーには同じ番号のエントリが 2 つ
    // ありうるので、稼働中の紐付けは最後に来た方ではなく、自分自身のエントリに付かなければならない）
    const matchedTwinExists = persisted.some(
      (q) =>
        q.number === p.number &&
        canonicalSessionPrUrl(q.url) === canonicalSessionPrUrl(liveEntry.url),
    );
    if (!samePr && matchedTwinExists) continue;
    if (consumedLive.has(p.number)) continue;
    consumedLive.add(p.number);
    ordered.push(
      samePr
        ? {
            ...liveEntry,
            ...(p.state ? { state: p.state } : {}),
            ...(p.issues ? { issues: p.issues } : {}),
          }
        : p,
    );
  }
  for (const liveEntry of live) {
    // Gate on the PERSISTED size: eviction only happens at the cap, so
    // below it a live-only entry is genuinely the newest binding and must
    // not be dropped once the running total fills up — the final slice
    // keeps the newest and evicts the oldest persisted instead.
    // 日本語
    // 永続側の件数で判定する: 追い出しは上限に達したときだけ起きるので、上限未満なら稼働中のみのエントリは
    // 本当に最新の紐付けであり、合計が埋まったからといって捨ててはならない。最後の slice が最新分を残し、
    // 代わりに最も古い永続分を追い出す。
    if (
      !persistedNumbers.has(liveEntry.number) &&
      persisted.length < SESSION_PR_LIST_LIMIT
    ) {
      ordered.push(liveEntry);
    }
  }
  // 【補足】slice(-N) は末尾 N 件を取り出す（最新 N 件を残す）。
  return ordered.slice(-SESSION_PR_LIST_LIMIT);
}

/**
 * Builds the first-page insertion for a session that is live but has no
 * persisted record yet. The bind route persists the PR sidecar before the
 * session's first flush, so best-effort read it: the row then renders the
 * sidecar's refreshed `state` instead of the live entry's bind-time
 * snapshot, matching {@link mergeLiveSessionSummary}.
 *
 * 日本語
 * 稼働中だがまだ永続レコードを持たないセッションについて、先頭ページに差し込む行を作る。
 * 紐付けルートはセッションの最初のフラッシュより前に PR サイドカーを保存するので、ベストエフォートで読む:
 * すると行は稼働中エントリの紐付け時点のスナップショットではなく、サイドカーの更新済み `state` を描画し、
 * {@link mergeLiveSessionSummary} と同じ結果になる。
 */
async function liveOnlySummary(
  live: BridgeSessionSummary,
  sessionService: SessionService,
  signal?: AbortSignal,
): Promise<BridgeSessionSummary> {
  const summary: BridgeSessionSummary = {
    ...live,
    createdAt: live.createdAt,
    clientCount: live.clientCount,
    hasActivePrompt: live.hasActivePrompt,
    backgroundTurn: live.backgroundTurn,
    hasRunningBackgroundTasks: live.hasRunningBackgroundTasks,
    isArchived: false,
  };
  let result: Awaited<ReturnType<typeof readSessionPrsDetailed>>;
  try {
    const sidecarPath = sessionService.getPrSessionPathForArchiveState(
      live.sessionId,
      'active',
    );
    result = signal
      ? await readSessionPrsDetailed(sidecarPath, { signal })
      : await readSessionPrsDetailed(sidecarPath);
  } catch {
    signal?.throwIfAborted();
    result = { status: 'invalid' };
  }
  if (result.status === 'ok') {
    summary.prs = mergeSummaryPrs(sidecarToPrInfos(result.prs), live.prs);
  }
  // Invalid: unknown bindings, not an unbind; the live entry's own bindings
  // (if any) survive via the spread above.
  // （読めない場合: 紐付け不明であって紐付け解除ではない。稼働中エントリ自身の紐付けがあれば、上のスプレッドで残る）
  return summary;
}

// 【補足】キャッシュ上の永続要約を書き換えないよう、worktree のネストしたオブジェクトも含めて浅くコピーする。
function clonePersistedSummary(
  session: Readonly<BridgeSessionSummary>,
): BridgeSessionSummary {
  return {
    ...session,
    ...(session.worktree ? { worktree: { ...session.worktree } } : {}),
  };
}

// 【補足】1 つの永続セッション要約について、各サイドカー（続行ヒント・worktree・PR・成果物件数・ゴール）を読み込んで
// 補完した要約を返す。結果は persistedSidecarLoads（WeakMap）にキャッシュし、同じスナップショットの行は再利用する。
// - 読み込みは独自の AbortController で行い、呼び出し側の signal とは切り離す（複数の待機者で共有するため）。
// - revalidateWorktree が true なら、完了済みのキャッシュでも worktree 情報だけは読み直す。
function readPersistedSidecars(
  session: Readonly<BridgeSessionSummary>,
  service: SessionService,
  archiveState: SessionArchiveState,
  signal: AbortSignal | undefined,
  revalidateWorktree: boolean,
  isSessionRetirementFenced?: (sessionId: string) => boolean,
): Promise<BridgeSessionSummary> {
  signal?.throwIfAborted();
  const cachedLoad = persistedSidecarLoads.get(session);
  let load = cachedLoad;
  // A load created or still pending for this call already read the sidecar
  // in this request; revalidating it again would double every page read.
  // （この呼び出しのために作られた、またはまだ実行中の読み込みは、このリクエスト内で既にサイドカーを読んでいる。
  // ここで再検証すると、ページ読み取りのたびに読み込みが倍になってしまう）
  const revalidateCachedWorktree =
    revalidateWorktree &&
    cachedLoad !== undefined &&
    !cachedLoad.controller.signal.aborted &&
    cachedLoad.settled;
  if (!load || load.controller.signal.aborted) {
    const controller = new AbortController();
    const read = async () => {
      const readSignal = controller.signal;
      readSignal.throwIfAborted();
      const rows = new Map([[session.sessionId, { ...session }]]);
      await enrichPromptContinuation(rows, service, archiveState, readSignal);
      await enrichWorktreeSidecars(
        rows,
        service,
        archiveState,
        readSignal,
        isSessionRetirementFenced,
      );
      await enrichPrSidecars(rows, service, archiveState, readSignal);
      await enrichArtifactSummaries(rows, service, archiveState, readSignal);
      await enrichGoalSidecars(rows, service, archiveState, readSignal);
      readSignal.throwIfAborted();
      return rows.get(session.sessionId)!;
    };
    // 【補足】読み込みが失敗した場合は、自分が登録したエントリのままであればキャッシュから外して次回再試行させる。
    // finally で settled（完了済み）を立て、後続の呼び出しが「完了済みキャッシュ」として扱えるようにする。
    const started: PersistedSidecarLoad = {
      controller,
      waiterCount: 0,
      settled: false,
      promise: Promise.resolve()
        .then(read)
        .catch((error: unknown) => {
          if (persistedSidecarLoads.get(session) === started) {
            persistedSidecarLoads.delete(session);
          }
          throw error;
        })
        .finally(() => {
          started.settled = true;
        }),
    };
    persistedSidecarLoads.set(session, started);
    load = started;
  }
  const metadataLoad = load;
  return waitForSessionListLoad(metadataLoad, signal).then(async (cached) => {
    // A fresh scan and its joiners already share this validated projection. （新規の走査とそれに相乗りした待機者は、既に検証済みのこの投影結果を共有している）
    if (!revalidateCachedWorktree) return clonePersistedSummary(cached);
    let worktreeLoad = metadataLoad.worktreeLoad;
    if (
      !worktreeLoad ||
      worktreeLoad.settled ||
      worktreeLoad.controller.signal.aborted
    ) {
      // Removal and restoration can change while metadata is cached. Share
      // only the pending read; a later view validates the sidecar again.
      // （メタデータのキャッシュ中にも削除や復元は変わりうる。共有するのは実行中の読み込みだけで、
      // 後で表示されるときにはサイドカーを再度検証する）
      const controller = new AbortController();
      const started: SessionListLoad<BridgeSessionSummary> = {
        controller,
        waiterCount: 0,
        settled: false,
        promise: Promise.resolve()
          .then(async () => {
            controller.signal.throwIfAborted();
            const rows = new Map([
              [session.sessionId, clonePersistedSummary(cached)],
            ]);
            await enrichWorktreeSidecars(
              rows,
              service,
              archiveState,
              controller.signal,
              isSessionRetirementFenced,
            );
            controller.signal.throwIfAborted();
            return rows.get(session.sessionId)!;
          })
          .catch((error: unknown) => {
            if (metadataLoad.worktreeLoad === started) {
              delete metadataLoad.worktreeLoad;
            }
            throw error;
          })
          .finally(() => {
            started.settled = true;
          }),
      };
      worktreeLoad = started;
      metadataLoad.worktreeLoad = started;
    }
    return waitForSessionListLoad(worktreeLoad, signal).then(
      clonePersistedSummary,
    );
  });
}

// 【補足】1 ページ分の行（page）について、サイドカー情報と稼働中セッションの状態を付与する（page の各要素をその場で書き換える）。
// ページング後に必要な行だけを補完することで、全件のサイドカーを読むコストを避けている。
// 1. 永続側の行はサイドカーを読み込んだ詳細を作る。
// 2. 稼働中の行があれば、永続の詳細とマージ（無ければ稼働中のみの行を作る）。
// 3. 詳細から worktree / prs / artifactCount / goal / needsContinuation だけを元の行にコピーする。
//    並び順やカーソルに使う項目は書き換えない。
async function enrichCatalogPage(
  page: BridgeSessionSummary[],
  persistedById: ReadonlyMap<string, Readonly<BridgeSessionSummary>>,
  liveRows: readonly BridgeSessionSummary[],
  service: SessionService,
  archiveState: SessionArchiveState,
  signal: AbortSignal | undefined,
  revalidateWorktree: boolean,
  isSessionRetirementFenced?: (sessionId: string) => boolean,
): Promise<void> {
  const selectedIds = new Set(page.map((session) => session.sessionId));
  const detailsById = new Map<string, BridgeSessionSummary>();
  for (const { sessionId } of page) {
    const stored = persistedById.get(sessionId);
    if (stored) {
      detailsById.set(
        sessionId,
        clonePersistedSummary(
          await readPersistedSidecars(
            stored,
            service,
            archiveState,
            signal,
            revalidateWorktree,
            isSessionRetirementFenced,
          ),
        ),
      );
    }
  }
  // Replay live merges on the enriched rows. The selected summaries keep
  // their organization, sort keys, and cursor identity.
  // （補完済みの行に対して稼働中マージを再適用する。選択された要約は、整理情報・並びキー・カーソル上の同一性を保つ）
  for (const live of liveRows) {
    signal?.throwIfAborted();
    if (!selectedIds.has(live.sessionId)) continue;
    const stored = detailsById.get(live.sessionId);
    detailsById.set(
      live.sessionId,
      stored
        ? mergeLiveSessionSummary(stored, live)
        : await liveOnlySummary(live, service, signal),
    );
  }
  signal?.throwIfAborted();
  for (const session of page) {
    const details = detailsById.get(session.sessionId);
    if (!details) continue;
    if (details.worktree !== undefined) session.worktree = details.worktree;
    if (details.prs !== undefined) session.prs = details.prs;
    if (details.artifactCount !== undefined)
      session.artifactCount = details.artifactCount;
    if (details.goal !== undefined) session.goal = details.goal;
    if (details.needsContinuation !== undefined)
      session.needsContinuation = details.needsContinuation;
  }
}

// 【補足】ワークスペースの永続セッションを全件（上限 MAX_ORGANIZED_SESSIONS 件まで）ディスクから読み込む。
// SessionService.listSessions() を 1 万件ずつページングして呼び、上限に達したら打ち切って truncated を立てる。
// 隠しカタログの起動元種別（HIDDEN_CATALOG_SOURCE_TYPES）は除外する。走査時間などの計測値も返す。
async function loadAllPersistedSummaries(
  sessionService: SessionService,
  archiveState: SessionArchiveState,
  signal: AbortSignal,
): Promise<PersistedSessionListSnapshot> {
  const scanStartedAt = performance.now();
  signal.throwIfAborted();
  // Organized view needs global pin/group ordering before pagination; v1 keeps
  // the storage API unchanged and performs that merge in memory.
  // （organized ビューはページングの前に全体でのピン留め/グループ順の並べ替えが必要。v1 ではストレージ API を
  // 変えず、そのマージをメモリ上で行う）
  const sessions: BridgeSessionSummary[] = [];
  let truncated = false;
  let scanPages = 0;
  let catalogReadFallbacks = 0;
  let cursor: number | string | undefined;
  do {
    scanPages += 1;
    const page = await sessionService.listSessions({
      cursor,
      size: 10_000,
      archiveState,
      signal,
      forCatalog: true,
      excludeSourceTypes: [...HIDDEN_CATALOG_SOURCE_TYPES],
    });
    signal.throwIfAborted();
    catalogReadFallbacks += page.catalogReadFallbacks ?? 0;
    const remaining = MAX_ORGANIZED_SESSIONS - sessions.length;
    sessions.push(...page.items.slice(0, remaining).map(toSummary));
    cursor = page.nextCursor;
    if (page.items.length === 0) {
      break;
    }
    if (
      page.items.length > remaining ||
      (sessions.length >= MAX_ORGANIZED_SESSIONS && cursor !== undefined)
    ) {
      writeStderrLine(
        `qwen serve: organized session list truncated at ${MAX_ORGANIZED_SESSIONS} sessions`,
      );
      truncated = true;
      break;
    }
  } while (cursor !== undefined);
  const bySessionId = new Map(
    sessions.map((session) => [session.sessionId, session]),
  );
  signal.throwIfAborted();
  return {
    sessions: [...bySessionId.values()],
    truncated,
    scanPages,
    catalogReadFallbacks,
    scanDurationMs: Math.max(0, performance.now() - scanStartedAt),
  };
}

// 【補足】永続セッション全件をキャッシュ経由で取得する。キャッシュにヒットすれば走査を省略し、
// 外れれば loadAllPersistedSummaries() でディスクを走査する（同時リクエストは 1 回の走査を共有する）。
// addDaemonRequestAttribute() でキャッシュ状態や走査時間をリクエストの計測属性（テレメトリ）として記録する。
// キャッシュヒット時は worktree 情報が古い可能性があるので revalidateWorktree を true にして返す。
async function listAllPersistedSummaries(
  sessionService: SessionService,
  workspaceCwd: string,
  archiveState: SessionArchiveState,
  runtimeBaseDir: string,
  queryKind: 'organized' | 'metadata',
  signal?: AbortSignal,
): Promise<CachedCatalogSnapshot> {
  const lookup = persistedSessionListCache.lookup(
    { runtimeBaseDir, workspaceCwd, archiveState },
    (loadSignal) =>
      loadAllPersistedSummaries(sessionService, archiveState, loadSignal),
    { signal },
  );
  addDaemonRequestAttribute(
    'qwen-code.daemon.session_list.cache_status',
    lookup.status,
  );
  addDaemonRequestAttribute(
    'qwen-code.daemon.session_list.archive_state',
    archiveState,
  );
  addDaemonRequestAttribute(
    'qwen-code.daemon.session_list.query_kind',
    queryKind,
  );
  if (lookup.cacheAgeMs !== undefined) {
    addDaemonRequestAttribute(
      'qwen-code.daemon.session_list.cache_age_ms',
      lookup.cacheAgeMs,
    );
  }

  const snapshot = await lookup.promise;
  signal?.throwIfAborted();
  addDaemonRequestAttribute(
    'qwen-code.daemon.session_list.persisted_sessions',
    snapshot.sessions.length,
  );
  addDaemonRequestAttribute(
    'qwen-code.daemon.session_list.scan_pages',
    snapshot.scanPages,
  );
  addDaemonRequestAttribute(
    'qwen-code.daemon.session_list.truncated',
    snapshot.truncated,
  );
  if (lookup.status !== 'cache_hit') {
    addDaemonRequestAttribute(
      'qwen-code.daemon.session_list.scan_duration_ms',
      snapshot.scanDurationMs,
    );
    addDaemonRequestAttribute(
      'qwen-code.daemon.session_list.catalog_read_fallbacks',
      snapshot.catalogReadFallbacks ?? 0,
    );
  }
  return {
    ...snapshot,
    revalidateWorktree: lookup.status === 'cache_hit',
  };
}

// 【補足】並び替え用のアクティビティ時刻（ミリ秒）を求める。
// lastUserPromptAt 順のとき、値が無いセッションは最小値にして末尾へ回す。updatedAt 順では updatedAt → createdAt の順に使う。
function getSummaryActivityTime(
  session: BridgeSessionSummary,
  sortBy?: 'updatedAt' | 'lastUserPromptAt',
): number {
  if (sortBy === 'lastUserPromptAt') {
    const time = Date.parse(session.lastUserPromptAt ?? '');
    return Number.isFinite(time) ? time : Number.MIN_SAFE_INTEGER;
  }
  const time = Date.parse(session.updatedAt ?? session.createdAt);
  return Number.isFinite(time) ? time : 0;
}

function getLiveSessionCursorKey(
  session: BridgeSessionSummary,
  sortBy?: 'updatedAt' | 'lastUserPromptAt',
): LiveSessionCursorKey {
  return {
    activityTime: getSummaryActivityTime(session, sortBy),
    sessionId: session.sessionId,
  };
}

// 【補足】比較関数: 新しい順（時刻の降順）、同時刻ならセッション ID の昇順。Array.prototype.sort に渡す
// Java の Comparator と同じ規約（負なら a が先）。
function compareLiveSessionCursorKeys(
  a: LiveSessionCursorKey,
  b: LiveSessionCursorKey,
): number {
  const byTime = b.activityTime - a.activityTime;
  if (byTime !== 0) return byTime;
  return a.sessionId.localeCompare(b.sessionId);
}

// 【補足】organized ビューの比較: ピン留めを先頭に、次に新しい順、最後に ID 順。
function compareOrganizedSessions(
  activityTimeById: ReadonlyMap<string, number>,
  a: BridgeSessionSummary,
  b: BridgeSessionSummary,
): number {
  return compareOrganizedCursorKeys(
    getOrganizedCursorKey(activityTimeById, a),
    getOrganizedCursorKey(activityTimeById, b),
  );
}

function getOrganizedCursorKey(
  activityTimeById: ReadonlyMap<string, number>,
  session: BridgeSessionSummary,
): OrganizedCursorKey {
  return {
    isPinned: session.isPinned === true,
    activityTime: activityTimeById.get(session.sessionId) ?? 0,
    sessionId: session.sessionId,
  };
}

function compareOrganizedCursorKeys(
  a: OrganizedCursorKey,
  b: OrganizedCursorKey,
): number {
  const byPinned = Number(b.isPinned) - Number(a.isPinned);
  if (byPinned !== 0) return byPinned;
  const byTime = b.activityTime - a.activityTime;
  if (byTime !== 0) return byTime;
  return a.sessionId.localeCompare(b.sessionId);
}

/**
 * Rebuilds the emitted-identity list an activity cursor carries across a
 * pagination pass. A row's activity key is not stable: a live watermark that
 * leads the transcript mtime evaporates when the live entry retires, and a
 * live-only row gains a persisted key only after its first flush. Either
 * transition can drop a row already emitted on an earlier page back behind
 * the cursor boundary, where the strictly-older key filter would admit it a
 * second time. The cursor therefore names the emitted rows whose keys were
 * live-derived, and the after-cursor filter excludes them for the rest of the
 * pass.
 *
 * The list stays bounded. An identity is dropped once its persisted key alone
 * can no longer pass the key filter (`reenters`). Past
 * MAX_EMITTED_CURSOR_SESSION_IDS the identities with the highest persisted
 * keys are dropped first — they leave the re-admission window soonest — and a
 * dropped identity degrades to an at-most-once duplicate instead of failing
 * the pass.
 *
 * 日本語
 * アクティビティ順カーソルがページング処理全体を通じて運ぶ「出力済み ID」リストを作り直す。
 * 行のアクティビティキーは安定しない: 会話記録の mtime より先行していた稼働中の値（watermark）は
 * 稼働中エントリが退役すると消え、稼働中のみの行は最初のフラッシュの後に初めて永続側のキーを得る。
 * どちらの遷移でも、前のページで既に出力した行がカーソル境界の後ろへ戻ってしまい、
 * 「厳密に古いキー」だけを通す絞り込みがその行をもう一度通してしまう。そこでカーソルは、キーが
 * 稼働中由来だった出力済みの行を列挙し、カーソル以降の絞り込みは処理の残りの間それらを除外する。
 *
 * リストは有界に保つ。ある ID は、その永続キーだけではもはやキーの絞り込みを通れなくなった時点
 * （`reenters`）で外す。MAX_EMITTED_CURSOR_SESSION_IDS を超えた場合は、永続キーが最も大きい ID から
 * 先に外す（それらが最も早く再入場の範囲から出るため）。外された ID は、処理全体の失敗ではなく
 * 「高々 1 回の重複表示」に劣化するだけで済む。
 */
function nextEmittedSessionIds(options: {
  carried: ReadonlySet<string>;
  page: readonly BridgeSessionSummary[];
  liveSessionIds: ReadonlySet<string>;
  listedById: ReadonlyMap<string, BridgeSessionSummary>;
  persistedTimeById: ReadonlyMap<string, number>;
  reenters: (row: BridgeSessionSummary, persistedTime: number) => boolean;
}): string[] {
  const candidates = new Set(options.carried);
  for (const row of options.page) {
    if (options.liveSessionIds.has(row.sessionId)) {
      candidates.add(row.sessionId);
    }
  }
  const kept: Array<{ sessionId: string; persistedTime: number }> = [];
  for (const sessionId of candidates) {
    const row = options.listedById.get(sessionId);
    if (!row) {
      // Absent from the filtered collection — but absence can be transient:
      // the persisted snapshot is a short-TTL cache that can predate a
      // live-only row's first flush, group membership can move mid-pass, and
      // the live list can be unavailable. Retain the identity until a
      // persisted floor rules re-admission out; the cap bounds the list.
      //
      // 日本語
      // 絞り込み後の集合に存在しない。ただし不在は一時的でありうる: 永続スナップショットは短い TTL のキャッシュなので
      // 稼働中のみの行の最初のフラッシュより古いことがあり、グループ所属は処理の途中で変わりえ、
      // 稼働中一覧が利用できないこともある。永続側の下限で再入場がありえないと確定するまで ID を保持する。リストの長さは上限で抑える。
      kept.push({ sessionId, persistedTime: Number.NEGATIVE_INFINITY });
      continue;
    }
    const persistedTime = options.persistedTimeById.get(sessionId);
    if (persistedTime === undefined) {
      // Live-only: no persisted floor yet, so it can land anywhere once it
      // flushes.
      // （稼働中のみ: まだ永続側の下限が無いので、フラッシュされるとどこにでも入りうる）
      kept.push({ sessionId, persistedTime: Number.NEGATIVE_INFINITY });
      continue;
    }
    if (options.reenters(row, persistedTime)) {
      kept.push({ sessionId, persistedTime });
    }
  }
  // 【補足】上限超過時は永続時刻の昇順に並べ、先頭 N 件を残す（`length` への代入で配列を切り詰める JS の書き方）。
  if (kept.length > MAX_EMITTED_CURSOR_SESSION_IDS) {
    kept.sort((a, b) => a.persistedTime - b.persistedTime);
    kept.length = MAX_EMITTED_CURSOR_SESSION_IDS;
  }
  return kept.map((entry) => entry.sessionId);
}

// 【補足】セッション整理サービスの情報（グループ ID・色・ピン留め）を行に付与した新しいオブジェクトを返す。
// 整理情報が無いセッションは未分類（groupId: null）・ピン留めなしとして扱う。
function applyOrganization(
  session: BridgeSessionSummary,
  organization:
    | {
        groupId: string | null;
        color?: SessionGroupPresetColor | null;
        isPinned: boolean;
        pinnedAt?: string;
      }
    | undefined,
): BridgeSessionSummary {
  return {
    ...session,
    groupId: organization?.groupId ?? null,
    color: organization?.color ?? null,
    isPinned: organization?.isPinned === true,
    ...(organization?.pinnedAt !== undefined
      ? { pinnedAt: organization.pinnedAt }
      : {}),
  };
}

// 【補足】organized ビュー（グループ/ピン留めで整理された一覧）の取得。
// 1. 整理情報のスナップショットを読み、指定グループの存在を確認（不明なら SessionOrganizationError）。
// 2. 永続セッション全件（キャッシュ経由）と稼働中セッションをマージし、整理情報を付与する。
// 3. グループで絞り込み、ピン留め → 新しい順で並べ、カーソル以降の 1 ページを切り出す。
// 4. ページ内の行だけサイドカーで補完し、次ページ用カーソルを発行する。
async function listOrganizedWorkspaceSessionsForResponse(
  bridge: AcpSessionBridge,
  workspaceCwd: string,
  options: ListWorkspaceSessionsOptions,
  pageSize: number,
  readOptions: ResolvedListWorkspaceSessionsReadOptions,
): Promise<ListWorkspaceSessionsResult> {
  const archiveState = options.archiveState ?? 'active';
  const sessionService = new SessionService(workspaceCwd, {
    ...(readOptions.worktreeRoot !== undefined
      ? { worktreeRoot: readOptions.worktreeRoot }
      : {}),
  });
  const organizationService = createSessionOrganizationService(workspaceCwd);
  readOptions.signal?.throwIfAborted();
  const snapshot = await organizationService.readSnapshot();
  readOptions.signal?.throwIfAborted();
  const knownGroupIds = new Set(snapshot.groups.map((group) => group.id));
  const group = options.group ?? 'all';
  if (
    group !== 'all' &&
    group !== 'pinned' &&
    group !== 'ungrouped' &&
    !knownGroupIds.has(group)
  ) {
    throw new SessionOrganizationError(
      `Group not found: ${group}`,
      'group_not_found',
      'group',
    );
  }
  // 【補足】カーソルがあれば、発行時の条件と今回の条件が一致するかも含めて検証する。
  const cursor =
    options.cursor !== undefined
      ? parseOrganizedCursor(options.cursor, {
          paginateMerged: readOptions.paginateMerged === true,
          group,
          sortBy: options.sortBy,
          archiveState,
          sourceType: options.sourceType,
          sourceId: options.sourceId,
          conversationKind: options.conversationKind,
        })
      : undefined;
  const cursorKey = cursor?.last;
  const emittedBeforePage = new Set(cursor?.emitted ?? []);
  const isFirstPage = cursorKey === undefined;
  let liveMergeFailed = false;

  // 【補足】ここから永続セッション（キャッシュ経由の全件）を読み込み、整理情報を付与して Map に入れる。
  const bySessionId = new Map<string, BridgeSessionSummary>();
  const persisted = await listAllPersistedSummaries(
    sessionService,
    workspaceCwd,
    archiveState,
    readOptions.runtimeBaseDir,
    'organized',
    readOptions.signal,
  );
  readOptions.signal?.throwIfAborted();
  const persistedById = new Map<string, Readonly<BridgeSessionSummary>>();
  for (const session of persisted.sessions) {
    persistedById.set(session.sessionId, session);
    bySessionId.set(
      session.sessionId,
      applyOrganization(
        { ...session },
        snapshot.sessions.get(session.sessionId),
      ),
    );
  }
  // Activity floors: the key a row falls back to once its live entry is gone. （アクティビティの下限: 稼働中エントリが消えたときに行が戻る先のキー）
  const persistedTimeById = new Map(
    persisted.sessions.map((session) => [
      session.sessionId,
      getSummaryActivityTime(session),
    ]),
  );
  const liveSessionIds = new Set<string>();
  const liveRows: BridgeSessionSummary[] = [];

  // 【補足】稼働中セッションのマージ。アーカイブ一覧では稼働中セッションは対象外。
  // マージに失敗しても一覧全体は失敗させず、永続分だけで応答し liveMergeFailed を立てる（劣化運転）。
  if (readOptions.mergeLive !== false && archiveState !== 'archived') {
    try {
      const liveSessions = bridge.listWorkspaceSessions(workspaceCwd);
      for (const live of liveSessions) {
        liveSessionIds.add(live.sessionId);
        const existing = bySessionId.get(live.sessionId);
        const organization = snapshot.sessions.get(live.sessionId);
        if (existing) {
          // Merged on every page, not just the first: the page-1 cursor is
          // encoded from merged activity keys, so a later page that keyed the
          // same row by its persisted mtime alone would re-admit a row whose
          // watermark leads storage and return it twice.
          //
          // 日本語
          // 最初のページだけでなく毎ページでマージする: 1 ページ目のカーソルはマージ後のアクティビティキーから
          // エンコードされるので、後のページで同じ行を永続側の mtime だけでキー付けすると、稼働中の値が
          // ストレージより先行している行を再入場させ、2 回返してしまう。
          bySessionId.set(
            live.sessionId,
            applyOrganization(
              mergeLiveSessionSummary(existing, live),
              organization,
            ),
          );
        } else if (
          // Preserve legacy first-page-only insertion unless the caller
          // requests pagination across the complete merged catalog. Question
          // sorting also needs later pages: a live-only row has no question
          // time yet, so it sorts last and would otherwise be unreachable.
          //
          // 日本語
          // 呼び出し側がマージ後のカタログ全体にわたるページングを要求しない限り、旧来の「先頭ページだけに差し込む」
          // 挙動を保つ。質問（ユーザープロンプト）時刻での並べ替えでも後のページが必要: 稼働中のみの行にはまだ
          // 質問時刻が無いので末尾に並び、そうしないと到達できなくなる。
          (isFirstPage ||
            readOptions.paginateMerged ||
            options.sortBy === 'lastUserPromptAt') &&
          // `listAllPersistedSummaries` already scanned every persisted
          // session when the scan wasn't truncated, so a `sessionId` missing
          // from `bySessionId` is definitively new — no disk re-check
          // needed. Re-checking here raced a session that persists its
          // first write (e.g. a `displayName` update) between the scan
          // above and this point: `existing` stayed undefined but
          // `sessionExists` flipped to true, silently dropping the live
          // session from the response instead of merging it.
          //
          // 日本語
          // `listAllPersistedSummaries` は走査が打ち切られていなければ永続セッションをすべて走査済みなので、
          // `bySessionId` に無い `sessionId` は確実に新規であり、ディスクの再確認は不要。ここで再確認すると、
          // 上の走査とこの時点の間に最初の書き込み（たとえば `displayName` の更新）を永続化したセッションと競合した:
          // `existing` は undefined のままなのに `sessionExists` が true に変わり、稼働中セッションをマージせずに
          // 応答から黙って落としてしまっていた。
          // 【補足】つまり、打ち切り（truncated）時だけはディスク上に存在するかを確認し、存在しなければ稼働中のみの行として追加する。
          (!persisted.truncated ||
            !(await (readOptions.signal
              ? sessionService.sessionExists(live.sessionId, {
                  signal: readOptions.signal,
                })
              : sessionService.sessionExists(live.sessionId))))
        ) {
          bySessionId.set(
            live.sessionId,
            applyOrganization({ ...live, isArchived: false }, organization),
          );
        } else {
          continue;
        }
        liveRows.push(live);
      }
    } catch (error) {
      readOptions.signal?.throwIfAborted();
      liveMergeFailed = true;
      writeStderrLine(
        `qwen serve: organized session list live merge failed; using persisted sessions only: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  // 【補足】グループ条件での絞り込み。'all' / 'pinned' / 'ungrouped' / 個別グループ ID の 4 通り。
  // `== null` は null と undefined の両方に一致する（JS の緩い等価比較をあえて使っている）。
  const filtered = [...bySessionId.values()].filter((session) => {
    if (isHiddenCatalogSource(session.sourceType)) return false;
    if (!matchesSessionMetadataSource(session, options)) return false;
    if (group === 'all') return true;
    if (group === 'pinned') return session.isPinned === true;
    if (group === 'ungrouped')
      return session.groupId == null && session.color == null;
    // Color takes precedence over a named group in the sidebar's bucketing, so
    // a session carrying a color tag is never shown under its group. Keep the
    // named-group filter consistent for REST/ACP consumers (the store allows
    // both fields even though the UI keeps them mutually exclusive).
    //
    // 日本語
    // サイドバーの振り分けでは色が名前付きグループより優先されるので、色タグを持つセッションは
    // そのグループの下には決して表示されない。REST/ACP の利用者向けにも名前付きグループの絞り込みを一貫させる
    // （UI では両者を排他にしているが、ストア上は両方のフィールドを持てる）。
    return session.color == null && session.groupId === group;
  });
  readOptions.signal?.throwIfAborted();
  // 【補足】ユーザープロンプト時刻順の場合は、プロンプト台帳から時刻を読み込んで行に付与し、下限時刻も更新する。
  if (options.sortBy === 'lastUserPromptAt') {
    await enrichPromptTimes(
      filtered,
      sessionService,
      archiveState,
      readOptions,
      true,
    );
    for (const session of filtered)
      persistedTimeById.set(
        session.sessionId,
        getSummaryActivityTime(session, options.sortBy),
      );
  }
  const activityTimeById = new Map(
    filtered.map((session) => [
      session.sessionId,
      getSummaryActivityTime(session, options.sortBy),
    ]),
  );
  filtered.sort((a, b) => compareOrganizedSessions(activityTimeById, a, b));
  readOptions.signal?.throwIfAborted();
  const afterCursor =
    cursorKey === undefined
      ? filtered
      : filtered.filter(
          (session) =>
            // A row already emitted at a live-derived key stays excluded even
            // if its key regressed behind the cursor (live retirement, or a
            // live-only row that persisted mid-pass).
            // （稼働中由来のキーで既に出力した行は、そのキーがカーソルより後ろに後退しても
            // （稼働中エントリの退役や、稼働中のみの行が処理の途中で永続化された場合）除外したままにする）
            !emittedBeforePage.has(session.sessionId) &&
            compareOrganizedCursorKeys(
              cursorKey,
              getOrganizedCursorKey(activityTimeById, session),
            ) < 0,
        );
  // 【補足】1 ページ分を切り出し、続きがあれば最後の行をカーソル境界として次ページ用カーソルを作る。
  const page = afterCursor.slice(0, pageSize);
  let nextCursor: string | undefined;
  if (page.length < afterCursor.length) {
    const boundary = getOrganizedCursorKey(
      activityTimeById,
      page[page.length - 1]!,
    );
    const emitted = nextEmittedSessionIds({
      carried: emittedBeforePage,
      page,
      liveSessionIds,
      listedById: new Map(
        filtered.map((session) => [session.sessionId, session]),
      ),
      persistedTimeById,
      // `isPinned` is re-read from the organization snapshot on every page
      // request, so a pin flip between fetches can move the persisted key
      // across the pinned/unpinned blocks. Keep the identity while the key
      // could re-enter under either state.
      // 日本語
      // `isPinned` はページ要求のたびに整理スナップショットから読み直されるので、取得の合間にピン留めが切り替わると、
      // 永続キーがピン留め/非ピン留めのブロックをまたいで移動しうる。どちらの状態でも再入場しうる間は ID を保持する。
      reenters: (row, persistedTime) =>
        [true, false].some(
          (isPinned) =>
            compareOrganizedCursorKeys(boundary, {
              isPinned,
              activityTime: persistedTime,
              sessionId: row.sessionId,
            }) < 0,
        ),
    });
    nextCursor = encodeOrganizedCursor(
      boundary,
      group,
      archiveState,
      readOptions.paginateMerged === true,
      options.sourceType,
      options.sourceId,
      options.conversationKind,
      emitted,
      options.sortBy,
    );
  }
  await enrichCatalogPage(
    page,
    persistedById,
    liveRows,
    sessionService,
    archiveState,
    readOptions.signal,
    persisted.revalidateWorktree,
    (id) => isBridgeSessionRetirementFenced(bridge, id),
  );
  return {
    sessions: page,
    ...(readOptions.includeGroups
      ? {
          groups: {
            groups: snapshot.groups,
            colorOptions: [...GROUP_COLOR_OPTIONS],
          },
        }
      : {}),
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    ...(liveMergeFailed ? { liveMergeFailed: true } : {}),
    ...(persisted.truncated ? { truncated: true } : {}),
  };
}

/**
 * Applies persisted metadata filters before pagination so pages are not
 * silently short of matches.
 *
 * 日本語
 * 永続側のメタデータ絞り込みをページングの前に適用し、ページ内の該当件数が黙って不足しないようにする。
 * 【補足】親セッション ID や起動元（sourceType/sourceId）での絞り込みが指定されたときの一覧取得。
 * organized ビューと同様に全件を集めてから絞り込み・並べ替え・ページングを行う（カーソルはメタデータ用）。
 */
async function listWorkspaceSessionsByMetadataForResponse(
  bridge: AcpSessionBridge,
  workspaceCwd: string,
  options: ListWorkspaceSessionsOptions,
  pageSize: number,
  filter: SessionMetadataFilter,
  readOptions: ResolvedListWorkspaceSessionsReadOptions,
): Promise<ListWorkspaceSessionsResult> {
  const archiveState = options.archiveState ?? 'active';
  const sessionService = new SessionService(workspaceCwd, {
    ...(readOptions.worktreeRoot !== undefined
      ? { worktreeRoot: readOptions.worktreeRoot }
      : {}),
  });
  const bySessionId = new Map<string, BridgeSessionSummary>();
  const persisted = await listAllPersistedSummaries(
    sessionService,
    workspaceCwd,
    archiveState,
    readOptions.runtimeBaseDir,
    'metadata',
    readOptions.signal,
  );
  readOptions.signal?.throwIfAborted();
  // 【補足】Conversations カタログ（standalone-top-level）用の場合は、ID を正規の綴りに正規化する。
  // 正規化後に同じ ID になるファイルが複数ある（大文字小文字違いなど）場合は、どちらが正しいか決められないので
  // その ID を一覧から除外し、conflictedStandaloneIds に記録する（稼働中側の同 ID も後で除外する）。
  const canonicalizeStandaloneIds =
    filter.conversationKind === 'standalone-top-level';
  const conflictedStandaloneIds = new Set<string>();
  const persistedById = new Map<string, Readonly<BridgeSessionSummary>>();
  const persistedTimeById = new Map<string, number>();
  for (const session of persisted.sessions) {
    let sessionId = session.sessionId;
    if (canonicalizeStandaloneIds) {
      const parsed = parseCallerSuppliedSessionId(sessionId);
      if (parsed.kind !== 'valid') continue;
      sessionId = parsed.sessionId;
      if (conflictedStandaloneIds.has(sessionId)) continue;
      if (bySessionId.has(sessionId)) {
        bySessionId.delete(sessionId);
        persistedById.delete(sessionId);
        persistedTimeById.delete(sessionId);
        conflictedStandaloneIds.add(sessionId);
        continue;
      }
    }
    persistedById.set(sessionId, session);
    bySessionId.set(sessionId, {
      ...session,
      sessionId,
    });
    persistedTimeById.set(sessionId, getSummaryActivityTime(session));
  }
  // Activity floors: the key a row falls back to once its live entry is gone. （アクティビティの下限: 稼働中エントリが消えたときに行が戻る先のキー）
  // 【注意: 実装との差異】このコメントが指す下限 Map（persistedTimeById）は、この位置ではなく上のループの前で
  // 宣言・設定済み。直下の 2 行は稼働中 ID の集合と稼働中行の配列である。
  const liveSessionIds = new Set<string>();
  const liveRows: BridgeSessionSummary[] = [];

  let liveMergeFailed = false;
  if (readOptions.mergeLive !== false && archiveState !== 'archived') {
    try {
      for (const live of bridge.listWorkspaceSessions(workspaceCwd)) {
        let sessionId = live.sessionId;
        if (canonicalizeStandaloneIds) {
          const parsed = parseCallerSuppliedSessionId(sessionId);
          if (
            parsed.kind !== 'valid' ||
            conflictedStandaloneIds.has(parsed.sessionId)
          ) {
            continue;
          }
          sessionId = parsed.sessionId;
        }
        const canonicalLive =
          sessionId === live.sessionId ? live : { ...live, sessionId };
        liveSessionIds.add(sessionId);
        const existing = bySessionId.get(sessionId);
        if (existing) {
          bySessionId.set(
            sessionId,
            mergeLiveSessionSummary(existing, canonicalLive),
          );
        } else if (
          // See the matching comment in
          // `listOrganizedWorkspaceSessionsForResponse`: an untruncated scan
          // already covers every persisted session, so skip the racy
          // re-check when nothing was truncated.
          // （`listOrganizedWorkspaceSessionsForResponse` の対応するコメントを参照: 打ち切られていない走査は
          // 永続セッションをすべて網羅しているので、何も打ち切られていなければ競合しうる再確認を省略する）
          !persisted.truncated ||
          !(await (readOptions.signal
            ? sessionService.sessionExists(sessionId, {
                signal: readOptions.signal,
              })
            : sessionService.sessionExists(sessionId)))
        ) {
          bySessionId.set(sessionId, { ...canonicalLive, isArchived: false });
        } else {
          continue;
        }
        liveRows.push(canonicalLive);
      }
    } catch (error) {
      readOptions.signal?.throwIfAborted();
      liveMergeFailed = true;
      writeStderrLine(
        `qwen serve: session metadata filter live merge failed; using persisted sessions only: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  // 【補足】隠しカタログの起動元を除外し、親セッション ID と起動元条件で絞り込む。
  const matches = [...bySessionId.values()].filter(
    (session) =>
      !isHiddenCatalogSource(session.sourceType) &&
      (filter.parentSessionId === undefined ||
        session.parentSessionId === filter.parentSessionId) &&
      matchesSessionMetadataSource(session, filter),
  );
  readOptions.signal?.throwIfAborted();
  // Reject a cross-sort cursor before paying for any transcript read. （別の並び順で発行されたカーソルは、会話記録を読むコストを払う前に拒否する）
  const cursor =
    options.cursor !== undefined && options.cursor !== ''
      ? parseMetadataSessionCursor(options.cursor, {
          paginateMerged: readOptions.paginateMerged === true,
          ...filter,
          archiveState,
        })
      : undefined;
  if (options.sortBy === 'lastUserPromptAt') {
    await enrichPromptTimes(
      matches,
      sessionService,
      archiveState,
      readOptions,
      true,
    );
    for (const session of matches)
      persistedTimeById.set(
        session.sessionId,
        getSummaryActivityTime(session, options.sortBy),
      );
  }
  matches.sort((a, b) =>
    compareLiveSessionCursorKeys(
      getLiveSessionCursorKey(a, options.sortBy),
      getLiveSessionCursorKey(b, options.sortBy),
    ),
  );
  const cursorKey = cursor?.last;
  const emittedBeforePage = new Set(cursor?.emitted ?? []);
  const afterCursor =
    cursorKey === undefined
      ? matches
      : matches.filter(
          (session) =>
            // See the organized path: exclude rows already emitted at a
            // live-derived key whose key regressed behind the cursor.
            // （organized の経路を参照: 稼働中由来のキーで出力済みで、そのキーがカーソルより後ろに後退した行を除外する）
            !emittedBeforePage.has(session.sessionId) &&
            compareLiveSessionCursorKeys(
              cursorKey,
              getLiveSessionCursorKey(session, options.sortBy),
            ) < 0,
        );
  const page = afterCursor.slice(0, pageSize);
  let nextCursor: string | undefined;
  if (page.length < afterCursor.length) {
    const boundary = getLiveSessionCursorKey(
      page[page.length - 1]!,
      options.sortBy,
    );
    const emitted = nextEmittedSessionIds({
      carried: emittedBeforePage,
      page,
      liveSessionIds,
      listedById: new Map(
        matches.map((session) => [session.sessionId, session]),
      ),
      persistedTimeById,
      reenters: (row, persistedTime) =>
        compareLiveSessionCursorKeys(boundary, {
          activityTime: persistedTime,
          sessionId: row.sessionId,
        }) < 0,
    });
    nextCursor = encodeMetadataSessionCursor(
      boundary,
      filter,
      archiveState,
      readOptions.paginateMerged === true,
      emitted,
    );
  }
  await enrichCatalogPage(
    page,
    persistedById,
    liveRows,
    sessionService,
    archiveState,
    readOptions.signal,
    persisted.revalidateWorktree,
    (id) => isBridgeSessionRetirementFenced(bridge, id),
  );
  return {
    sessions: page,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    ...(liveMergeFailed ? { liveMergeFailed: true } : {}),
    ...(persisted.truncated ? { truncated: true } : {}),
  };
}

// 【補足】プロンプト時刻の読み込み Promise を、中断シグナル（AbortSignal）で途中で打ち切れるようにラップする。
// 元の Promise 自体は取り消せないが、待つ側は abort 時にすぐ reject で抜けられる。
// どちらの結末でもイベントリスナーを外し、リスナーのリーク（メモリリーク）を防ぐ。
// `void promise.then(...)` の void は「戻り値の Promise を意図的に無視する」ことを lint に示す書き方。
function waitForQuestionTime(
  promise: Promise<string | undefined>,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener('abort', abort);
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    void promise.then(
      (value) => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', abort);
        reject(error);
      },
    );
  });
}

// 【補足】セッション一覧 API の公開エントリポイント（routes/session.ts の一覧ルート、routes/session-catalog.ts、
// acp-http/dispatch.ts（server.ts の再エクスポート経由）、conversations/standalone-session-service.ts、
// live/live-task-service.ts などから呼ばれる）。
// 1. ワークスペースのランタイムルート（runtimeBaseDir）を解決し、Storage.runWithResolvedRuntimeBaseDir() で
//    その文脈の中で実処理（listWorkspaceSessionsForResponseInRuntime）を実行する。
// 2. 並び順がプロンプト時刻でなければ、表示用に各行の lastUserPromptAt を後から付与する。
// 3. 「続行が必要」の印が付いた行について、ページ補完中に新しいプロンプトが始まっていないかを稼働中ブリッジで
//    再確認し、作業中なら印を外す。
export async function listWorkspaceSessionsForResponse(
  bridge: AcpSessionBridge,
  workspaceCwd: string,
  options?: ListWorkspaceSessionsOptions,
  readOptions: ListWorkspaceSessionsReadOptions = {},
): Promise<ListWorkspaceSessionsResult> {
  readOptions.signal?.throwIfAborted();
  const archiveState = options?.archiveState ?? 'active';
  const runtimeBaseDir = new Storage(
    workspaceCwd,
    readOptions.runtimeBaseDir,
  ).getRuntimeBaseDir();
  const result = await Storage.runWithResolvedRuntimeBaseDir(
    runtimeBaseDir,
    () =>
      listWorkspaceSessionsForResponseInRuntime(bridge, workspaceCwd, options, {
        ...(readOptions.mergeLive !== undefined
          ? { mergeLive: readOptions.mergeLive }
          : {}),
        ...(readOptions.allowSidecarWrite !== undefined
          ? { allowSidecarWrite: readOptions.allowSidecarWrite }
          : {}),
        ...(readOptions.paginateMerged !== undefined
          ? { paginateMerged: readOptions.paginateMerged }
          : {}),
        ...(readOptions.includeGroups !== undefined
          ? { includeGroups: readOptions.includeGroups }
          : {}),
        ...(readOptions.worktreeRoot !== undefined
          ? { worktreeRoot: readOptions.worktreeRoot }
          : {}),
        ...(readOptions.signal !== undefined
          ? { signal: readOptions.signal }
          : {}),
        runtimeBaseDir,
      }),
  );
  readOptions.signal?.throwIfAborted();
  if (options?.sortBy !== 'lastUserPromptAt') {
    await enrichPromptTimes(
      result.sessions,
      new SessionService(workspaceCwd, {
        runtimeBaseDir,
        ...(readOptions.worktreeRoot !== undefined
          ? { worktreeRoot: readOptions.worktreeRoot }
          : {}),
      }),
      archiveState,
      readOptions,
    );
  }
  if (
    archiveState === 'active' &&
    readOptions.mergeLive !== false &&
    !result.liveMergeFailed
  ) {
    // A prompt can start and write its admission while the page is enriched. （ページ補完中にプロンプトが開始し、その受理記録を書き込むことがありうる）
    for (const session of result.sessions) {
      if (!session.needsContinuation) continue;
      try {
        const live = bridge.getSessionSummary(session.sessionId);
        if (live.workspaceCwd === workspaceCwd && hasActiveSessionWork(live)) {
          delete session.needsContinuation;
        }
      } catch (error) {
        if (!(error instanceof SessionNotFoundError)) throw error;
      }
    }
  }
  return result;
}

// 【補足】各行に最後のユーザープロンプト時刻（lastUserPromptAt）を読み込んで設定する。
// - 同時実行数 2 のワーカープール: Array.from で 2 つの非同期ワーカーを作り、共有の nextIndex から順に取り出して処理する
//   （JS はシングルスレッドなので nextIndex++ に競合は起きない）。ディスク I/O の同時実行数を抑えるための工夫。
// - preferCache: キャッシュ（サイドカー）の値を優先して読むか。allowSidecarWrite: 読み取り時にキャッシュを書き込んでよいか
//   （未指定なら mergeLive が false でない限り許可）。
// - 1 件の読み込み失敗でページ全体を失敗させず、その行だけ undefined にする。ただし中断は優先して投げ直す。
async function enrichPromptTimes(
  sessions: BridgeSessionSummary[],
  service: SessionService,
  archiveState: SessionArchiveState,
  readOptions: Pick<
    ListWorkspaceSessionsReadOptions,
    'signal' | 'mergeLive' | 'allowSidecarWrite'
  >,
  preferCache = false,
): Promise<void> {
  let nextIndex = 0;
  const allowSidecarWrite =
    readOptions.allowSidecarWrite ?? readOptions.mergeLive !== false;
  const promptReadOptions =
    preferCache || readOptions.signal || !allowSidecarWrite
      ? {
          ...(preferCache ? { preferCache: true } : {}),
          ...(readOptions.signal ? { signal: readOptions.signal } : {}),
          ...(!allowSidecarWrite ? { allowSidecarWrite: false } : {}),
        }
      : undefined;
  await Promise.all(
    Array.from({ length: Math.min(2, sessions.length) }, async () => {
      while (nextIndex < sessions.length) {
        readOptions.signal?.throwIfAborted();
        const session = sessions[nextIndex++]!;
        try {
          session.lastUserPromptAt = await waitForQuestionTime(
            promptReadOptions
              ? service.getLastUserPromptAt(
                  session.sessionId,
                  archiveState,
                  promptReadOptions,
                )
              : service.getLastUserPromptAt(session.sessionId, archiveState),
            readOptions.signal,
          );
        } catch {
          // One unreadable transcript must not fail the page; abort still wins. （読めない会話記録が 1 つあってもページ全体を失敗させてはならない。ただし中断は常に優先する）
          readOptions.signal?.throwIfAborted();
          session.lastUserPromptAt = undefined;
        }
      }
    }),
  );
  readOptions.signal?.throwIfAborted();
}

// 【補足】ランタイム文脈の中で実際に一覧を組み立てる。リクエスト内容に応じて 3 つの経路に振り分ける:
// 1. view === 'organized' → listOrganizedWorkspaceSessionsForResponse（グループ整理ビュー）
// 2. 全体ページング指定・プロンプト時刻順・親/起動元/conversationKind での絞り込み → listWorkspaceSessionsByMetadataForResponse
// 3. それ以外（既定）→ ストレージの数値/複合カーソルでディスクから 1 ページ分だけ読み、サイドカー補完と
//    稼働中マージを行って updatedAt の新しい順に並べる（この関数の後半）。
// ページサイズは 1〜MAX_SESSION_PAGE_SIZE に丸める。
async function listWorkspaceSessionsForResponseInRuntime(
  bridge: AcpSessionBridge,
  workspaceCwd: string,
  options: ListWorkspaceSessionsOptions | undefined,
  readOptions: ResolvedListWorkspaceSessionsReadOptions,
): Promise<ListWorkspaceSessionsResult> {
  readOptions.signal?.throwIfAborted();
  const rawSize = options?.size;
  const requestedSize =
    typeof rawSize === 'number' && Number.isSafeInteger(rawSize)
      ? rawSize
      : DEFAULT_SESSION_PAGE_SIZE;
  const pageSize = Math.min(Math.max(requestedSize, 1), MAX_SESSION_PAGE_SIZE);

  if (options?.view === 'organized') {
    return listOrganizedWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      options,
      pageSize,
      readOptions,
    );
  }

  if (
    readOptions.paginateMerged ||
    options?.sortBy === 'lastUserPromptAt' ||
    options?.parentSessionId !== undefined ||
    options?.sourceType !== undefined ||
    options?.conversationKind !== undefined
  ) {
    return listWorkspaceSessionsByMetadataForResponse(
      bridge,
      workspaceCwd,
      options ?? {},
      pageSize,
      {
        ...(options?.sortBy !== undefined ? { sortBy: options.sortBy } : {}),
        ...(options?.parentSessionId !== undefined
          ? { parentSessionId: options.parentSessionId }
          : {}),
        ...(options?.sourceType !== undefined
          ? { sourceType: options.sourceType }
          : {}),
        ...(options?.sourceId !== undefined
          ? { sourceId: options.sourceId }
          : {}),
        ...(options?.conversationKind !== undefined
          ? { conversationKind: options.conversationKind }
          : {}),
      },
      readOptions,
    );
  }

  // 【補足】既定経路: `!= null` は null と undefined の両方を除外する（緩い比較の意図的な利用）。
  let persistedCursor: number | string | undefined;
  if (options?.cursor != null) {
    persistedCursor = parseSessionCursor(options.cursor);
  }
  const isFirstPage = persistedCursor === undefined;

  const sessionService = new SessionService(workspaceCwd, {
    ...(readOptions.worktreeRoot !== undefined
      ? { worktreeRoot: readOptions.worktreeRoot }
      : {}),
  });
  const archiveState = options?.archiveState ?? 'active';
  const persisted = await sessionService.listSessions({
    cursor: persistedCursor,
    size: pageSize,
    archiveState,
    excludeSourceTypes: [...HIDDEN_CATALOG_SOURCE_TYPES],
    ...(readOptions.signal ? { signal: readOptions.signal } : {}),
  });
  readOptions.signal?.throwIfAborted();
  const bySessionId = new Map<string, BridgeSessionSummary>();

  for (const item of persisted.items) {
    bySessionId.set(item.sessionId, toSummary(item));
  }

  await enrichWorktreeSidecars(
    bySessionId,
    sessionService,
    archiveState,
    readOptions.signal,
    (id) => isBridgeSessionRetirementFenced(bridge, id),
  );
  await enrichPrSidecars(
    bySessionId,
    sessionService,
    archiveState,
    readOptions.signal,
  );
  await enrichArtifactSummaries(
    bySessionId,
    sessionService,
    archiveState,
    readOptions.signal,
  );
  await enrichGoalSidecars(
    bySessionId,
    sessionService,
    archiveState,
    readOptions.signal,
  );
  await enrichPromptContinuation(
    bySessionId,
    sessionService,
    archiveState,
    readOptions.signal,
  );
  readOptions.signal?.throwIfAborted();

  // 【補足】アーカイブ一覧や、稼働中マージ不要の読み取りでは永続分だけをそのまま返す。
  if (archiveState === 'archived' || readOptions.mergeLive === false) {
    const sessions = [...bySessionId.values()];
    const nextCursor =
      persisted.nextCursor != null ? String(persisted.nextCursor) : undefined;
    return { sessions, nextCursor };
  }

  // 【補足】稼働中セッションのマージ。稼働中のみの行は先頭ページにだけ差し込む（ページ境界をまたいだ重複を避けるため【推測】）。
  const liveSessions = bridge
    .listWorkspaceSessions(workspaceCwd)
    .filter((session) => !isHiddenCatalogSource(session.sourceType));
  for (const live of liveSessions) {
    const existing = bySessionId.get(live.sessionId);
    if (existing) {
      bySessionId.set(live.sessionId, mergeLiveSessionSummary(existing, live));
    } else if (
      isFirstPage &&
      // If this is a complete scan (no further pages), a missing
      // `sessionId` here is definitively new — no disk re-check needed.
      // Re-checking raced a session that persists its first write (e.g. a
      // `displayName` update) between the scan above and this point:
      // `existing` stayed undefined but `sessionExists` flipped to true,
      // silently dropping the live session from the response instead of
      // merging it.
      //
      // 日本語
      // 完全な走査（後続ページなし）であれば、ここで見つからない `sessionId` は確実に新規であり、ディスクの再確認は不要。
      // 再確認すると、上の走査とこの時点の間に最初の書き込み（たとえば `displayName` の更新）を永続化したセッションと
      // 競合した: `existing` は undefined のままなのに `sessionExists` が true に変わり、稼働中セッションを
      // マージせずに応答から黙って落としてしまっていた。
      (persisted.nextCursor == null ||
        !(await (readOptions.signal
          ? sessionService.sessionExists(live.sessionId, {
              signal: readOptions.signal,
            })
          : sessionService.sessionExists(live.sessionId))))
    ) {
      bySessionId.set(
        live.sessionId,
        await liveOnlySummary(live, sessionService, readOptions.signal),
      );
    }
  }

  const sessions = [...bySessionId.values()].sort((a, b) => {
    const aTime = Date.parse(a.updatedAt ?? a.createdAt);
    const bTime = Date.parse(b.updatedAt ?? b.createdAt);
    return bTime - aTime;
  });
  readOptions.signal?.throwIfAborted();

  const nextCursor =
    persisted.nextCursor != null ? String(persisted.nextCursor) : undefined;

  return { sessions, nextCursor };
}

// 【補足】稼働中（ブリッジ上でメモリにある）セッションだけの一覧を返す（routes/session.ts から使用）。
// ディスクの全件走査をしないので軽量。稼働中用カーソル（アクティビティ時刻 + ID）でページングする。
export async function listLiveWorkspaceSessionsForResponse(
  bridge: AcpSessionBridge,
  workspaceCwd: string,
  options?: Pick<ListWorkspaceSessionsOptions, 'cursor' | 'size'>,
  readOptions: {
    runtimeBaseDir?: string;
    signal?: AbortSignal;
  } = {},
): Promise<ListWorkspaceSessionsResult> {
  const runtimeBaseDir = new Storage(
    workspaceCwd,
    readOptions.runtimeBaseDir,
  ).getRuntimeBaseDir();
  return Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, async () => {
    const rawSize = options?.size;
    const requestedSize =
      typeof rawSize === 'number' && Number.isSafeInteger(rawSize)
        ? rawSize
        : DEFAULT_SESSION_PAGE_SIZE;
    const pageSize = Math.min(
      Math.max(requestedSize, 1),
      MAX_SESSION_PAGE_SIZE,
    );
    const cursorKey =
      options?.cursor !== undefined
        ? parseLiveSessionCursor(options.cursor)
        : undefined;
    const sessions = bridge
      .listWorkspaceSessions(workspaceCwd)
      .filter((session) => !isHiddenCatalogSource(session.sourceType))
      .sort((a, b) =>
        compareLiveSessionCursorKeys(
          getLiveSessionCursorKey(a),
          getLiveSessionCursorKey(b),
        ),
      );
    const afterCursor =
      cursorKey === undefined
        ? sessions
        : sessions.filter(
            (session) =>
              compareLiveSessionCursorKeys(
                cursorKey,
                getLiveSessionCursorKey(session),
              ) < 0,
          );
    const page = afterCursor.slice(0, pageSize);
    // The bind route persists the PR sidecar before the session's first
    // flush, and a bridge entry re-created after a restart/close/reload
    // carries no `prs`, so every live-only row must read the sidecar like
    // the sibling live-only paths do — unconditionally.
    //
    // 日本語
    // 紐付けルートはセッションの最初のフラッシュより前に PR サイドカーを保存し、再起動/クローズ/再読み込み後に
    // 作り直されたブリッジのエントリは `prs` を持たない。そのため、稼働中のみの行はすべて、兄弟の
    // 稼働中のみの経路と同様に、無条件にサイドカーを読まなければならない。
    const sessionService = new SessionService(workspaceCwd);
    const enriched = await Promise.all(
      page.map((summary) =>
        liveOnlySummary(summary, sessionService, readOptions.signal),
      ),
    );
    const nextCursor =
      page.length < afterCursor.length
        ? encodeLiveSessionCursor(
            getLiveSessionCursorKey(page[page.length - 1]!),
          )
        : undefined;
    return {
      sessions: enriched,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
    };
  });
}

// 【補足】検索 API の戻り値。一致したセッションごとに要約と抜粋（snippet）を返す。
export interface SearchWorkspaceSessionsResult {
  results: Array<{ session: BridgeSessionSummary; snippet: string }>;
}

/**
 * Searches user/assistant message text across the workspace's persisted
 * active sessions and returns one summary + snippet per matching session,
 * most recently modified first. Persisted-only: live sessions without a
 * flushed transcript have no searchable content yet, and read-only secondary
 * runtimes may only inspect the persisted store.
 *
 * 日本語
 * ワークスペースの永続 active セッション全体で、ユーザー/アシスタントのメッセージ本文を検索し、
 * 一致したセッションごとに要約 1 件と抜粋 1 件を、更新日時の新しい順に返す。対象は永続分のみ:
 * 会話記録がまだフラッシュされていない稼働中セッションには検索できる内容が無く、
 * 読み取り専用の副ランタイムは永続ストアしか参照できないため。
 * 【補足】routes/session.ts の検索ルートから呼ばれる。実際の全文検索は core の SessionService.searchSessionContent()。
 */
export async function searchWorkspaceSessionsForResponse(
  workspaceCwd: string,
  query: string,
  options: { maxResults?: number } = {},
  readOptions: ListWorkspaceSessionsReadOptions = {},
): Promise<SearchWorkspaceSessionsResult> {
  readOptions.signal?.throwIfAborted();
  const runtimeBaseDir = new Storage(
    workspaceCwd,
    readOptions.runtimeBaseDir,
  ).getRuntimeBaseDir();
  return Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, async () => {
    const sessionService = new SessionService(workspaceCwd, {
      ...(readOptions.worktreeRoot !== undefined
        ? { worktreeRoot: readOptions.worktreeRoot }
        : {}),
    });
    const hits = await sessionService.searchSessionContent(query, {
      ...(options.maxResults !== undefined
        ? { maxResults: options.maxResults }
        : {}),
      ...(readOptions.signal ? { signal: readOptions.signal } : {}),
    });
    const bySessionId = new Map<string, BridgeSessionSummary>();
    // Ghost hits (sessions the client's loaded catalog page doesn't carry)
    // must render with the same organization state as catalog entries —
    // pin/group/color — or they break the pin/group invariants downstream.
    //
    // 日本語
    // ゴーストヒット（クライアントが読み込んだカタログページに含まれないセッション）も、カタログのエントリと同じ
    // 整理状態（ピン留め/グループ/色）で描画しなければならない。そうしないと下流でピン留め/グループの不変条件が壊れる。
    const organizationSnapshot =
      await createSessionOrganizationService(workspaceCwd).readSnapshot();
    readOptions.signal?.throwIfAborted();
    for (const hit of hits) {
      readOptions.signal?.throwIfAborted();
      const item = await sessionService.getSessionListItem(hit.sessionId);
      if (item && !isHiddenCatalogSource(item.sourceType))
        bySessionId.set(
          hit.sessionId,
          applyOrganization(
            toSummary(item),
            organizationSnapshot.sessions.get(hit.sessionId),
          ),
        );
    }
    await enrichWorktreeSidecars(
      bySessionId,
      sessionService,
      'active',
      readOptions.signal,
      readOptions.isSessionRetirementFenced,
    );
    await enrichPrSidecars(
      bySessionId,
      sessionService,
      'active',
      readOptions.signal,
    );
    await enrichArtifactSummaries(
      bySessionId,
      sessionService,
      'active',
      readOptions.signal,
    );
    await enrichGoalSidecars(
      bySessionId,
      sessionService,
      'active',
      readOptions.signal,
    );
    await enrichPromptContinuation(
      bySessionId,
      sessionService,
      'active',
      readOptions.signal,
    );
    readOptions.signal?.throwIfAborted();
    // 【補足】検索結果の順序（hits の順）を保ったまま結果を組み立てる。隠しカタログ等で除外された行は飛ばす。
    const results: SearchWorkspaceSessionsResult['results'] = [];
    for (const hit of hits) {
      const session = bySessionId.get(hit.sessionId);
      if (session) results.push({ session, snippet: hit.snippet });
    }
    return { results };
  });
}

/**
 * Scans local persisted session JSONL files for aggregate counts and merges
 * the current in-memory live count from the bridge.
 *
 * This is an O(n) disk walk. Callers (and HTTP clients) must treat it as an
 * infrequent / on-demand operator endpoint, not a polling source.
 *
 * 日本語
 * ローカルに永続化されたセッションの JSONL ファイルを走査して件数を集計し、ブリッジから得た
 * メモリ上の現在の稼働中件数とマージする。
 *
 * これは O(n) のディスク走査である。呼び出し側（および HTTP クライアント）は、ポーリングの情報源ではなく、
 * まれに／必要時にだけ使う運用者向けエンドポイントとして扱わなければならない。
 * 【補足】呼び出し元: routes/session.ts の `GET .../session-info`（server.ts は再エクスポートのみ）。
 */
export async function getWorkspaceSessionInfoForResponse(
  bridge: AcpSessionBridge,
  workspaceCwd: string,
  options: { includeLive?: boolean; worktreeRoot?: string } = {},
): Promise<WorkspaceSessionInfoResult> {
  const counts = await new SessionService(workspaceCwd, {
    ...(options.worktreeRoot !== undefined
      ? { worktreeRoot: options.worktreeRoot }
      : {}),
  }).getSessionInfoCounts({
    excludeSourceTypes: [...HIDDEN_CATALOG_SOURCE_TYPES],
  });
  return {
    active: counts.active,
    archived: counts.archived,
    total: counts.total,
    ...(options.includeLive === false
      ? {}
      : {
          live: bridge
            .listWorkspaceSessions(workspaceCwd)
            .filter((session) => !isHiddenCatalogSource(session.sourceType))
            .length,
        }),
    expensive: true,
    cost: 'disk_scan',
    ...(counts.truncated ? { truncated: true } : {}),
  };
}

// 【補足】クエリ文字列の `size` を整数に変換する。文字列でない・整数表記でない場合は undefined（呼び出し側で 400 等）。
// 安全な整数範囲（Number.MAX_SAFE_INTEGER）を超える巨大な値は、負なら 1、正なら上限値に丸めて受け付ける。
export function parseSessionPageSizeQuery(raw: unknown): number | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed)) return undefined;
  if (Number.isSafeInteger(parsed)) return parsed;
  return trimmed.startsWith('-') ? 1 : MAX_SESSION_PAGE_SIZE;
}
