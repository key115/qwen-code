/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: マネージド（ホスト型）セッション 1 件について、永続化されたジャーナル
// （トランザクション列）と、そこから参照される全リソースを辿り、「リカバリー可能な一貫した状態か」を検証する。
// - 呼び出し元: ./workspace-recovery-worker.ts の runRecoveryWorker() が、セッションごとに
//   verifyRecoverySession(source, sessionIO(...), purpose) を呼ぶ。
// - I/O は RecoverySessionIO インターフェース経由で抽象化されており、capture（親から取得してバンドルに保存）と
//   verify（バンドルから読み戻す）の両方で同じ検証ロジックを使う。
// - 検証の観点: ジャーナルのリビジョン・シーケンス・コミットダイジェストの連鎖、各リソースのサイズとダイジェスト、
//   セッション定義（ツールプロファイル等）が復旧対象としてサポートされているか、ドメイン記録（タイトル・TODO・
//   ファイル履歴など）の前後関係、Shell ツールの出力キャプチャの完全性、ターン・チェックポイントが
//   「途中で止まった作業」を残していないか、参照の閉包（closure）に未検証のリソースが残っていないか。
// 不整合は requireValue() で 'Workspace recovery: <理由>.' という Error として投げる。

import path from 'node:path';
import {
  MANAGED_TOOL_MEASUREMENTS_KIND,
  parseManagedToolMeasurementEvidence,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-measurements.js';
import {
  EXECUTION_DIAGNOSTICS_KIND,
  parseManagedExecutionEvidence,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-execution-diagnostics.js';
import { validateTodos } from '@qwen-code/qwen-code-core/tools/todoWrite.js';
import { checkHostedTodoWriteInput } from './hosted-workspace-tool-input.js';
import { readHarnessCheckpoint } from '@qwen-code/qwen-code-core/managed-runtime/managed-checkpoint-history.js';
import { MANAGED_MODEL_STATISTICS_RESOURCE_KINDS } from '@qwen-code/qwen-code-core/managed-runtime/managed-model-statistics.js';
import {
  HOSTED_RECOVERY_RESOURCE_KINDS,
  parseHostedRecoveryResource,
  hostedRecoveryReferences,
} from '@qwen-code/qwen-code-core/managed-runtime/hosted-recovery-records.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  describeTransaction,
  collectNestedResourceRefs,
  parseStoredTransaction,
  requireStoredTransactionMatches,
  type StoredTransaction,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import {
  HARNESS_TURN_COMPLETE_BOUNDARY,
  type HarnessCheckpointV1,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-checkpoint.js';
import {
  MANAGED_SESSION_LIMITS,
  assertManagedSessionDurableRef,
  managedSessionEventsDigest,
  managedSessionKeysEqual,
  parseManagedSessionEvent,
  parseManagedSessionHeader,
  parseManagedSessionRecordJson,
  type ManagedSessionDurableRef,
  type ManagedSessionEvent,
  type ManagedSessionJsonValue,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  MANAGED_MESSAGE_PART_KIND,
  readManagedMessageBody,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-message-chunks.js';
import {
  MANAGED_TOOL_RESULT_KINDS,
  isToolResultEnvelopeOf,
  isToolResultPageAt,
  parseToolResultEnvelope,
  parseToolResultManifestBytes,
  parseToolResultPageBytes,
  parseToolResultSealRequest,
  type ToolResultManifest,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import {
  parseToolPublicationBinding,
  toolPublicationManifestIdentity,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-publication.js';
import { parseManagedToolFileHistoryState } from '@qwen-code/qwen-code-core/tools/managed-tool-file-history-protocol.js';
import { validateTranscriptRecord } from '@qwen-code/qwen-code-core/utils/transcript-records.js';
import {
  encodeManagedContextBinding,
  type ManagedContextBinding,
} from './managed-workspace-binding.js';
import { parseHostedFileHistoryRecord } from './hosted-file-history-protocol.js';
import { readHostedApprovalDefinition } from './hosted-tool-approval.js';
import {
  parseSessionSkillsRef,
  readHostedSkills,
} from './hosted-skill-catalog.js';
import {
  hasHostedExternalExcludedOptions,
  isHostedWorkspaceExternalProfile,
  isHostedWorkspaceExternalShellProfile,
  isHostedWorkspaceProfile,
  isHostedWorkspaceShellProfile,
} from './hosted-workspace-profiles.js';

// 【補足】親（マネージドエージェントサーバー）から渡されるセッションの「元情報」。
// - binding: セッションが属するテナント等の文脈バインディング。
// - publicSession: 公開側のセッション状態（DELETED かどうか等）。
// - retirement: 削除（退役）済みセッションの情報。null なら未退役。
// - head: 非公開ジャーナルの先頭（最新）状態。ジャーナルを最後まで辿った結果がこれと一致する必要がある。
// - retiredHead: 退役後に回収された head（head が null かつ retirement があるときのみ許される）。
// `readonly` は再代入不可のプロパティ（Java の final フィールドに近いが、型チェック時のみの制約）。
export interface RecoverySessionSource {
  readonly sessionId: string;
  readonly binding: ManagedContextBinding;
  readonly configRef: string;
  readonly policyRef: string;
  readonly approvalMode: string;
  readonly publicSession: {
    readonly version: number;
    readonly status: string;
    readonly lastSequence: number;
    readonly harnessBootId: string | null;
    readonly harnessEventEpoch: number;
    readonly harnessLastEventId: number;
    readonly deletedAt: number | null;
  };
  readonly creation: {
    readonly actorIdHex: string;
    readonly idempotencyKey: string;
    readonly requestDigest: string;
    readonly turnId: string | null;
    readonly createdAt: number;
  };
  readonly retirement: {
    readonly tenantId: string;
    readonly sessionId: string;
    readonly operationId: string;
    readonly generation: number;
    readonly retiredAt: number;
    readonly recoveryProtected: boolean;
  } | null;
  readonly retiredHead?: RecoverySessionSource['head'];
  readonly head: {
    readonly tenantId: string;
    readonly workspaceId: string;
    readonly sessionId: string;
    readonly state: string;
    readonly writerId: string | null;
    readonly writerGeneration: number;
    readonly writerLeaseUntil: string | null;
    readonly journalRevision: number;
    readonly committedSequence: number;
    readonly lastCommitDigest: string | null;
    readonly activationEpoch: number;
    readonly latestCheckpointResourceId: string | null;
    readonly compactedThroughRevision: number;
    readonly recoveryStatus: string;
    readonly recoveryDetailCode: string | null;
  } | null;
}

// 【補足】Shell ツール実行結果の「公開（publication）受領証」。元の Shell 出力キャプチャがどの公開 ID で
// 配信され、どのストリーム（stdout/stderr）がいくつのセグメント・何バイトで封印（seal）されたかを示す。
export interface RecoveryPublicationReceipt {
  readonly publicationId: string;
  readonly binding: unknown;
  readonly terminalRef: ManagedSessionDurableRef;
  readonly outcomeRef: ManagedSessionDurableRef;
  readonly manifestRef: ManagedSessionDurableRef | null;
  readonly receiptSequence: number;
  readonly receiptRevision: number;
  readonly seals: ReadonlyArray<{
    readonly streamId: string;
    readonly segmentCount: number;
    readonly byteLength: number;
    readonly digest: string;
  }>;
}

// 【補足】検証に必要な I/O の抽象（実装は workspace-recovery-worker.ts の sessionIO()）。
// - transactions: ジャーナルのトランザクションをリビジョン順に返す。
// - read: 永続リソース参照（DurableRef）の本体バイト列を取得。
// - enqueue / nextReference / completeReference: 参照グラフを辿るための作業キュー（親側で重複排除・管理される）。
//   検証中に見つけた参照を enqueue し、最後に nextReference で未処理のものを取り出して検証し、completeReference で完了にする。
// - publicationReceipt / publicationObject: Shell 出力の公開受領証と公開オブジェクト（セグメント本体）の取得。
// - verifyBackup: ファイル履歴のバックアップファイルがバンドル内に存在するかの確認。
export interface RecoverySessionIO {
  transactions(): AsyncIterable<StoredTransaction>;
  read(ref: ManagedSessionDurableRef): Promise<Buffer>;
  enqueue(ref: ManagedSessionDurableRef): Promise<void>;
  nextReference(): Promise<ManagedSessionDurableRef | null>;
  completeReference(ref: ManagedSessionDurableRef): Promise<void>;
  publicationReceipt(request: {
    sessionId: string;
    executionCallId: string;
    sequence: number;
    outcomeRef: ManagedSessionDurableRef;
    manifestRef: ManagedSessionDurableRef | null;
  }): Promise<RecoveryPublicationReceipt>;
  publicationObject(request: {
    sessionId: string;
    publicationId: string;
    slotKey: string;
  }): Promise<{
    slotKey: string;
    resourceId: string | null;
    kind: string | null;
    byteLength: number;
    digest: string;
    bytesBase64: string;
  }>;
  verifyBackup(request: {
    ownerSessionId: string;
    filePath: string;
    backupFileName: string;
    version: number;
    backupTime: string;
  }): Promise<void>;
}

// 【補足】ジャーナルで `domain.committed` として記録されるドメイン（セッションの付随状態）の種類。
// リソース種別は `managed-<domain>`（例: managed-todo_state）になる。
const DOMAINS = [
  'session_metadata',
  'file_history',
  'goal_state',
  'todo_state',
  'session_source',
];
// 【補足】リカバリーで扱えるリソース種別の許可リスト。これ以外の kind の参照があれば read() が
// 'unsupported resource protocol' で拒否する（未知のデータ形式を検証せずに通さないため）。
const RESOURCE_KINDS = new Set([
  EXECUTION_DIAGNOSTICS_KIND,
  MANAGED_TOOL_MEASUREMENTS_KIND,
  'managed-definition',
  'managed-agent-instructions',
  'managed-agent-skills',
  'managed-root',
  'managed-input',
  'managed-admission',
  'managed-activation-install',
  'managed-activation-boundary',
  'managed-tool-input',
  'managed-tool-definition',
  'managed-tool-args',
  'managed-tool-outcome',
  'managed-action-options',
  ...HOSTED_RECOVERY_RESOURCE_KINDS,
  'managed-action-decision',
  'managed-message',
  'managed-message-part',
  'managed-message-chunks',
  'managed-turn-result',
  'managed-compaction-summary',
  'managed-checkpoint',
  'managed-checkpoint-history',
  'managed-api-history',
  ...DOMAINS.map((domain) => `managed-${domain}`),
  ...Object.values(MANAGED_TOOL_RESULT_KINDS),
  'managed-tool-terminal',
  'managed-hosted-model-route',
  'managed-hosted-model-usage',
  ...MANAGED_MODEL_STATISTICS_RESOURCE_KINDS,
]);

// 【補足】検証用アサーション。戻り値型 `asserts value` はアサーション関数の宣言で、
// この呼び出し以降、TypeScript は value を truthy（null/undefined でない等）とみなして型を絞り込む。
function requireValue(value: unknown, message: string): asserts value {
  if (!value) throw new Error(`Workspace recovery: ${message}.`);
}

function object(value: unknown): Record<string, unknown> {
  requireValue(
    value !== null && typeof value === 'object' && !Array.isArray(value),
    'expected a resource object',
  );
  return value as Record<string, unknown>;
}

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function decodeBase64(value: string): Buffer {
  const bytes = Buffer.from(value, 'base64');
  requireValue(bytes.toString('base64') === value, 'invalid base64 bytes');
  return bytes;
}

// 【補足】バイト列を厳密な UTF-8 としてデコードし、マネージドセッション記録用の制限付き JSON パーサーで解析する。
function json(bytes: Buffer): ManagedSessionJsonValue {
  return parseManagedSessionRecordJson(
    new TextDecoder('utf-8', { fatal: true }).decode(bytes),
    bytes.length,
  );
}

function durableRef(value: unknown): ManagedSessionDurableRef {
  return assertManagedSessionDurableRef(
    value as ManagedSessionJsonValue,
    'recovery resource',
  );
}

// 【補足】任意の値（JSON 構造）を再帰的に走査し、resourceId / kind / schemaVersion / byteLength / digest を
// すべて持つオブジェクトを永続リソース参照（DurableRef）とみなして作業キューに追加する。
// これにより、検証済みデータから参照されるリソースの閉包（closure）をもれなく辿れる。
async function enqueueRefs(
  value: unknown,
  io: RecoverySessionIO,
): Promise<void> {
  if (Array.isArray(value)) {
    for (const item of value) await enqueueRefs(item, io);
  } else if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (
      ['resourceId', 'kind', 'schemaVersion', 'byteLength', 'digest'].every(
        (key) => Object.hasOwn(record, key),
      )
    ) {
      await io.enqueue(durableRef(record));
    } else {
      for (const item of Object.values(record)) await enqueueRefs(item, io);
    }
  }
}

// 【補足】読み手（UI・トランスクリプト）向けの記録として妥当か検証する: 診断エラー無し、セッション ID 一致、
// cwd / version / timestamp が文字列であること。
function readerRecord(
  value: unknown,
  sessionId: string,
): Record<string, unknown> {
  const parsed = validateTranscriptRecord(value);
  const record = object(value);
  requireValue(
    parsed.record &&
      parsed.diagnostics.length === 0 &&
      parsed.record.sessionId === sessionId &&
      typeof record['cwd'] === 'string' &&
      typeof record['version'] === 'string' &&
      typeof record['timestamp'] === 'string',
    'invalid reader-facing record',
  );
  return record;
}

// 【補足】チェックポイントが「完全に落ち着いた」状態か判定する。モデル呼び出し前かターン完了の段階で、
// 保留中のイベント・出力途中のモデル試行・未消費のツール結果・送信中のランタイム呼び出し・承認待ち・
// フォローアップ（入力・キャンセル・ゴール・cron・通知・子実行）がひとつも無いこと。
// これが偽なら、復旧すると途中の作業が失われる・二重実行されるおそれがある。
function settledCheckpoint(checkpoint: HarnessCheckpointV1): boolean {
  return (
    ['before_model', 'turn_settled'].includes(checkpoint.continuation.phase) &&
    checkpoint.continuation.pendingEventIds.length === 0 &&
    checkpoint.attempt?.outputState !== 'started' &&
    (checkpoint.tools?.items ?? []).every(
      (item) => item.state === 'settled' && item.consumed,
    ) &&
    (checkpoint.runtime?.bindings ?? []).every(
      (item) => item.state !== 'dispatch',
    ) &&
    checkpoint.approval === null &&
    checkpoint.followUp.pendingInputIds.length === 0 &&
    checkpoint.followUp.cancelRequestIds.length === 0 &&
    checkpoint.followUp.goalPermitIds.length === 0 &&
    checkpoint.followUp.cronIds.length === 0 &&
    checkpoint.followUp.notificationIds.length === 0 &&
    checkpoint.followUp.childRunIds.length === 0
  );
}

/**
 * Whether the definition's Session Skills reference passes the same parse the
 * resident load applies. A malformed reference rejects through the gate's own
 * vocabulary instead of escaping with the parser's message.
 *
 * 日本語
 * 定義に含まれる Session Skills 参照が、常駐側の読み込み処理と同じ解析を通るかどうか。
 * 不正な参照は、パーサーのメッセージのまま例外として漏れるのではなく、このゲート自身の用語
 * （'unsupported Hosted profile'）で拒否される。
 */
function admitsSessionSkillsRef(ref: unknown): boolean {
  if (ref === undefined) return true;
  try {
    parseSessionSkillsRef(ref);
    return true;
  } catch {
    return false;
  }
}

// 【補足】セッション 1 件の検証本体。purpose が 'migration'（ワークスペース移行）の場合は追加制約がかかる。
// 戻り値の fileHistory は、ファイル履歴を 1 つでも検証したか（captured）どうか。ワーカーが sessionComplete で親に報告する。
// 処理の流れ:
//   1. binding・退役情報（retirement / retiredHead）・head の形式と整合性を検証。
//   2. ジャーナルのトランザクションを順に読み、バイト列・ダイジェスト・リビジョン連番を検証。
//      - リビジョン 1 は session.create（genesis）。セッション定義がサポート対象のプロファイルか確認。
//      - 以降はイベント列を読み、シーケンス連番・コミット連鎖・各イベント種別ごとの整合性を確認。
//   3. 最終状態が head と一致し、未完了のターン・クリーンアップ・ファイル履歴操作・作業が残っていないか確認。
//   4. 作業キューに溜まった参照を全て取り出し、種類ごとに内容を検証する（閉包の検証）。
// 内部関数（read / backups / domainBody / manifest / toolReceipt）は、外側の変数（revision 等）を
// クロージャで共有するため、この関数の中に定義されている。
export async function verifyRecoverySession(
  source: RecoverySessionSource,
  io: RecoverySessionIO,
  purpose: 'recovery' | 'migration' = 'recovery',
): Promise<{ fileHistory: 'captured' | 'not_captured' }> {
  encodeManagedContextBinding(source.binding);
  const head = source.head;
  const retirement = source.retirement;
  requireValue(
    retirement == null ||
      (retirement.tenantId === source.binding.tenantId &&
        retirement.sessionId === source.sessionId &&
        typeof retirement.operationId === 'string' &&
        retirement.operationId.length > 0 &&
        retirement.operationId.length <= 128 &&
        retirement.generation === 1 &&
        Number.isSafeInteger(retirement.retiredAt) &&
        retirement.retiredAt > 0 &&
        retirement.recoveryProtected === false &&
        source.publicSession.status === 'DELETED' &&
        Number.isSafeInteger(source.publicSession.deletedAt) &&
        Number(source.publicSession.deletedAt) > 0 &&
        (!head ||
          (head.state === 'DELETED' &&
            head.latestCheckpointResourceId === null &&
            head.writerId === null &&
            head.writerLeaseUntil === null))),
    'invalid pinned retirement',
  );
  const retiredHead = source.retiredHead;
  requireValue(
    retiredHead == null ||
      (head === null &&
        retirement != null &&
        retiredHead.tenantId === source.binding.tenantId &&
        retiredHead.sessionId === source.sessionId &&
        typeof retiredHead.workspaceId === 'string' &&
        retiredHead.workspaceId.length > 0 &&
        retiredHead.state === 'DELETED' &&
        retiredHead.writerId === null &&
        retiredHead.writerLeaseUntil === null &&
        retiredHead.latestCheckpointResourceId === null &&
        retiredHead.recoveryStatus === 'READY' &&
        Number.isSafeInteger(retiredHead.writerGeneration) &&
        retiredHead.writerGeneration >= 0 &&
        Number.isSafeInteger(retiredHead.journalRevision) &&
        retiredHead.journalRevision >= 0 &&
        retiredHead.compactedThroughRevision === retiredHead.journalRevision &&
        Number.isSafeInteger(retiredHead.committedSequence) &&
        retiredHead.committedSequence >= 0 &&
        Number.isSafeInteger(retiredHead.activationEpoch) &&
        retiredHead.activationEpoch >= 0 &&
        ((retiredHead.lastCommitDigest === null &&
          retiredHead.committedSequence === 0) ||
          (typeof retiredHead.lastCommitDigest === 'string' &&
            /^[0-9a-f]{64}$/u.test(retiredHead.lastCommitDigest)))),
    'invalid collected retirement head',
  );
  if (purpose === 'migration') {
    requireValue(Boolean(head || retirement), 'uninitialized migration member');
  }
  // 【補足】ジャーナルを辿りながら更新する状態変数群:
  // revision / sequence / commitDigest / activationEpoch … 連番とコミット連鎖の現在値
  // latestCheckpoint … 最新のチェックポイント、cleanupDebt … 未確認のクリーンアップ
  // activeTurn … 入力受付済みで未完了のターン、hasContinuation / lastWorkSequence … 最後の「作業」イベント位置
  // domains … ドメインごとの最新リビジョンと参照、latestHistoryPending … ファイル履歴に保留操作があるか
  let revision = 0;
  let sequence = 0;
  let commitDigest: string | null = null;
  let activationEpoch = 0;
  let latestCheckpoint: {
    id: string;
    ref: ManagedSessionDurableRef;
    boundary: unknown;
    state: HarnessCheckpointV1;
  } | null = null;
  const cleanupDebt = new Map<string, unknown>();
  let activeTurn: string | null = null;
  let hasContinuation = false;
  let lastWorkSequence = 0;
  let lastCheckpointSequence = 0;
  let hasHistory = false;
  const domains = new Map<
    string,
    { revision: number; ref: ManagedSessionDurableRef }
  >();
  let latestHistoryPending = false;
  const key = head && {
    tenantId: head.tenantId,
    workspaceId: head.workspaceId,
    sessionId: source.sessionId,
  };
  requireValue(
    !head ||
      (head.sessionId === source.sessionId &&
        head.tenantId === source.binding.tenantId &&
        head.journalRevision >= 1 &&
        head.compactedThroughRevision === 0 &&
        head.recoveryStatus === 'READY'),
    'unsupported private journal head',
  );

  // 【補足】リソースを読む共通処理: 種別が許可リストにあるか確認し、作業キューにも登録（後で completeReference される）、
  // 取得したバイト列の長さとダイジェストが参照の宣言と一致するか検証する。
  async function read(ref: ManagedSessionDurableRef): Promise<Buffer> {
    const validated = durableRef(ref);
    requireValue(
      validated.schemaVersion === 1 && RESOURCE_KINDS.has(validated.kind),
      'unsupported resource protocol',
    );
    await io.enqueue(validated);
    const bytes = await io.read(validated);
    requireValue(
      bytes.length === validated.byteLength &&
        digest(bytes) === validated.digest,
      'resource bytes conflict',
    );
    return bytes;
  }

  // 【補足】ファイル履歴のスナップショット群を検証し、各バックアップファイルの存在を io.verifyBackup で確認する。
  // 移行時は、追跡ファイルのパスがワークスペース相対の正規化済みパスであること（外部パスでないこと）も要求する。
  async function backups(value: unknown): Promise<void> {
    const state = parseManagedToolFileHistoryState({
      ownerSessionId: source.sessionId,
      revision: 0,
      snapshots: value,
    });
    hasHistory = true;
    for (const snapshot of state.snapshots) {
      for (const [filePath, backup] of Object.entries(
        snapshot.trackedFileBackups,
      )) {
        if (purpose === 'migration') {
          requireValue(
            !path.isAbsolute(filePath) &&
              path.normalize(filePath) === filePath &&
              filePath !== '.',
            'external migration history path',
          );
        }
        requireValue(!backup.failed, 'file history backup failed');
        if (backup.backupFileName !== null) {
          await io.verifyBackup({
            ownerSessionId: state.ownerSessionId,
            filePath,
            ...backup,
            backupFileName: backup.backupFileName,
          });
        }
      }
    }
  }

  // 【補足】ドメイン記録 1 件を読み、検証して返す。
  //   - revision が正の整数で、前の記録（previousRecordRef）があればそのリビジョンが 1 小さいこと、無ければ revision 1。
  //   - session_metadata: タイトルが空でない文字列。todo_state: TODO リストとして妥当。
  //   - それ以外: 読み手向け system 記録で subtype が一致。file_history ならバックアップも検証する。
  //   - 最後に本文中の参照を作業キューへ追加する。
  async function domainBody(
    ref: ManagedSessionDurableRef,
  ): Promise<Record<string, unknown>> {
    const body = object(json(await read(ref)));
    requireValue(
      Number.isSafeInteger(body['revision']) &&
        (body['revision'] as number) > 0 &&
        typeof body['operationId'] === 'string',
      'invalid domain record',
    );
    if (body['previousRecordRef'] !== null) {
      const previousRef = durableRef(body['previousRecordRef']);
      requireValue(
        previousRef.kind === ref.kind,
        'domain predecessor kind conflicts',
      );
      const previous = object(json(await read(previousRef)));
      requireValue(
        previous['revision'] === (body['revision'] as number) - 1,
        'domain predecessor revision conflicts',
      );
    } else {
      requireValue(body['revision'] === 1, 'missing domain predecessor');
    }
    if (ref.kind === 'managed-session_metadata') {
      requireValue(
        typeof body['title'] === 'string' && body['title'].length > 0,
        'invalid session title',
      );
    } else if (ref.kind === 'managed-todo_state') {
      requireValue(
        !checkHostedTodoWriteInput({ todos: body['todos'] }).error &&
          !validateTodos(body['todos']),
        'invalid Hosted Todo state',
      );
    } else {
      const record = readerRecord(body['record'], source.sessionId);
      const subtype =
        ref.kind === 'managed-file_history'
          ? 'file_history_snapshot'
          : ref.kind.slice('managed-'.length);
      requireValue(
        record['type'] === 'system' && record['subtype'] === subtype,
        'domain reader record conflicts',
      );
      if (ref.kind === 'managed-file_history') {
        const snapshots = object(record['systemPayload'])['snapshots'];
        await backups(snapshots);
        if ('state' in body) {
          const { state } = parseHostedFileHistoryRecord(
            body,
            source.sessionId,
          );
          requireValue(
            isDeepStrictEqual(state.snapshots, snapshots),
            'Hosted history snapshots conflict',
          );
        }
      }
    }
    await enqueueRefs(body, io);
    return body;
  }

  // 【補足】Shell ツール出力キャプチャのマニフェストを検証する。キャプチャが完全（complete・切り詰め無し・
  // stdout と stderr の 2 ストリーム・封印済み）であることを確認し、各ストリームの全バイトを読んで
  // ストリーム全体のダイジェストと照合する。
  //   - receipt あり（元の公開経路）: セグメント本体は publicationObject から取得し、受領証の seal 情報と一致を確認。
  //   - receipt なし（ローカル経路）: セグメント本体と seal 記録は、captureId 等から決定的に導いた resourceId で読む。
  async function manifest(
    ref: ManagedSessionDurableRef,
    receipt?: RecoveryPublicationReceipt,
  ): Promise<ToolResultManifest> {
    requireValue(
      ref.kind === MANAGED_TOOL_RESULT_KINDS.manifest,
      'invalid manifest kind',
    );
    const parsed = parseToolResultManifestBytes(await read(ref));
    requireValue(
      parsed.tenantId === source.binding.tenantId &&
        parsed.sessionId === source.sessionId &&
        parsed.captureStatus === 'complete' &&
        parsed.captureScope === 'process_pipes' &&
        parsed.capturePolicy === 'complete_required' &&
        !parsed.upstreamTruncated &&
        parsed.contents.length === 2,
      'incomplete or foreign Shell capture',
    );
    if (receipt) {
      const pagedStreams = parsed.contents
        .filter((stream) => 'pages' in stream.body)
        .map((stream) => stream.streamId);
      requireValue(
        receipt.seals.length === pagedStreams.length &&
          receipt.seals.every((seal) => pagedStreams.includes(seal.streamId)),
        'original Shell capture seal ownership conflicts',
      );
    }
    for (const [streamIndex, stream] of parsed.contents.entries()) {
      requireValue(
        ['stdout', 'stderr'].includes(stream.streamId) &&
          stream.role === stream.streamId &&
          stream.state === 'sealed',
        'invalid Shell stream',
      );
      const hash = createHash('sha256');
      let count = 0;
      if ('ref' in stream.body) {
        hash.update(await read(stream.body.ref));
      } else {
        for (const [pageIndex, pageRef] of stream.body.pages.entries()) {
          const page = parseToolResultPageBytes(await read(pageRef.ref));
          requireValue(
            isToolResultPageAt(parsed, streamIndex, pageIndex, page),
            'Shell page position conflicts',
          );
          for (const [index, segment] of page.segments.entries()) {
            const ordinal = page.firstOrdinal + index;
            let bytes: Buffer;
            if (receipt) {
              const slotKey = `segment:${stream.streamId}:${ordinal}`;
              const stored = await io.publicationObject({
                sessionId: source.sessionId,
                publicationId: receipt.publicationId,
                slotKey,
              });
              bytes = decodeBase64(stored.bytesBase64);
              requireValue(
                stored.slotKey === slotKey &&
                  stored.kind === null &&
                  stored.resourceId === null &&
                  stored.byteLength === segment.byteLength &&
                  stored.digest === segment.digest,
                'original Shell segment metadata conflicts',
              );
            } else {
              bytes = await read({
                resourceId: digest(
                  Buffer.from(
                    JSON.stringify([
                      parsed.captureId,
                      stream.streamId,
                      ordinal,
                    ]),
                  ),
                ),
                kind: MANAGED_TOOL_RESULT_KINDS.content,
                schemaVersion: 1,
                ...segment,
              });
            }
            requireValue(
              bytes.length === segment.byteLength &&
                digest(bytes) === segment.digest,
              'Shell segment bytes conflict',
            );
            hash.update(bytes);
            count++;
          }
        }
        const seal = {
          segmentCount: count,
          byteLength: stream.byteLength,
          digest: stream.digest,
        };
        if (receipt) {
          requireValue(
            isDeepStrictEqual(
              receipt.seals.find((item) => item.streamId === stream.streamId),
              { streamId: stream.streamId, ...seal },
            ),
            'original Shell seal conflicts',
          );
        } else {
          const bytes = Buffer.from(JSON.stringify(seal));
          const stored = await read({
            resourceId: digest(
              Buffer.from(
                JSON.stringify([parsed.captureId, stream.streamId, 'seal']),
              ),
            ),
            kind: MANAGED_TOOL_RESULT_KINDS.content,
            schemaVersion: 1,
            byteLength: bytes.length,
            digest: digest(bytes),
          });
          parseToolResultSealRequest({
            captureId: parsed.captureId,
            streamId: stream.streamId,
            ...object(json(stored)),
          });
        }
      }
      requireValue(
        hash.digest('hex') === stream.digest,
        'full Shell stream digest conflicts',
      );
    }
    await io.completeReference(ref);
    return parsed;
  }

  // 【補足】`tool.receipt` イベント（ツール実行結果の受領）を検証する。結果（outcome）が「確定済み」の
  // いずれかの形（未開始・完全なキャプチャ付きでコミット・切り離し（detached）・プロデューサー喪失によるキャンセル）であることを確認する。
  //   - outcome.version === 1: ローカル Shell。識別情報とマニフェストの一致を確認。
  //   - それ以外: 元の（公開経路の）Shell。公開受領証・終端（terminal）結果・マニフェストの識別情報を突き合わせる。
  async function toolReceipt(event: ManagedSessionEvent): Promise<void> {
    const outcomeRef = durableRef(event.payload['toolOutcomeRef']);
    requireValue(
      outcomeRef.kind === 'managed-tool-outcome',
      'invalid Shell outcome kind',
    );
    const outcome = object(json(await read(outcomeRef)));
    const envelope = parseToolResultEnvelope(outcome['envelope']);
    const manifestRef = envelope.capture?.manifest ?? null;
    const lostCancellation =
      outcome['version'] === 1 &&
      outcome['decision'] === 'blocked' &&
      envelope.executionStatus === 'cancelled' &&
      envelope.capture?.captureStatus === 'unavailable' &&
      envelope.capture.captureReason === 'producer_lost' &&
      envelope.capture.deliveryStatus === 'pending' &&
      manifestRef === null;
    requireValue(
      event.payload['historyRevision'] === event.sequence &&
        isDeepStrictEqual(event.payload['resultRef'], manifestRef) &&
        isDeepStrictEqual(
          event.payload['resources'],
          manifestRef ? [manifestRef] : [],
        ) &&
        ((envelope.executionStatus === 'not_started' &&
          envelope.capture === null) ||
          (outcome['decision'] === 'committed' &&
            envelope.capture?.captureStatus === 'complete') ||
          (outcome['decision'] === 'blocked' &&
            envelope.capture?.captureStatus === 'detached') ||
          lostCancellation),
      'unsettled or conflicting Shell receipt',
    );
    if (outcome['version'] === 1) {
      const identity = object(outcome['identity']);
      requireValue(
        identity['tenantId'] === source.binding.tenantId &&
          identity['sessionId'] === source.sessionId &&
          identity['executionCallId'] === event.payload['executionCallId'],
        'local Shell identity conflicts',
      );
      if (envelope.executionStatus === 'not_started' || lostCancellation)
        return;
      requireValue(manifestRef, 'local Shell receipt has no capture');
      const parsed = await manifest(manifestRef);
      requireValue(
        isToolResultEnvelopeOf(envelope, parsed),
        'local Shell envelope conflicts',
      );
      requireValue(
        isDeepStrictEqual(
          identity,
          Object.fromEntries(
            [
              'tenantId',
              'sessionId',
              'turnId',
              'executionCallId',
              'callId',
              'invocationDigest',
              'bindingGeneration',
              'captureId',
              'revision',
            ].map((field) => [
              field,
              parsed[field as keyof ToolResultManifest],
            ]),
          ),
        ),
        'local Shell identity conflicts',
      );
    } else {
      requireValue(
        outcome['schemaVersion'] === 1 &&
          isDeepStrictEqual(outcome['manifestRef'], manifestRef),
        'invalid original Shell outcome',
      );
      const history = object(outcome['history']);
      requireValue(
        typeof history['messageId'] === 'string' &&
          typeof history['timestamp'] === 'string' &&
          typeof history['model'] === 'string' &&
          Array.isArray(history['parts']),
        'invalid Shell reader history',
      );
      if (envelope.executionStatus === 'not_started') return;
      // A detached start handle owns no publication delivery: the durable
      // proof of its process is the child_run record, not a publication
      // receipt, so replay stops at the family check for it.
      //
      // 日本語
      // 切り離された（detached）開始ハンドルは公開配信を持たない: そのプロセスの永続的な証拠は
      // 公開受領証ではなく child_run の記録なので、再生（replay）はその種別の確認で打ち切る。
      if (envelope.capture?.captureStatus === 'detached') return;
      const receipt = await io.publicationReceipt({
        sessionId: source.sessionId,
        executionCallId: event.payload['executionCallId'] as string,
        sequence: event.sequence,
        outcomeRef,
        manifestRef,
      });
      const binding = parseToolPublicationBinding(receipt.binding);
      requireValue(
        receipt.publicationId === binding.publicationId &&
          key &&
          managedSessionKeysEqual(binding.sessionKey, key) &&
          binding.executionCallId === event.payload['executionCallId'] &&
          binding.intentSequence < event.sequence &&
          receipt.receiptSequence === event.sequence &&
          receipt.receiptRevision === revision &&
          isDeepStrictEqual(receipt.outcomeRef, outcomeRef) &&
          isDeepStrictEqual(receipt.manifestRef, manifestRef),
        'original publication receipt conflicts',
      );
      await enqueueRefs(binding, io);
      requireValue(
        receipt.terminalRef.kind === 'managed-tool-terminal',
        'invalid original terminal kind',
      );
      requireValue(
        isDeepStrictEqual(
          parseToolResultEnvelope(json(await read(receipt.terminalRef))),
          envelope,
        ),
        'original terminal outcome conflicts',
      );
      requireValue(manifestRef, 'original Shell capture lacks a manifest');
      const parsed = await manifest(manifestRef, receipt);
      requireValue(
        isToolResultEnvelopeOf(envelope, parsed) &&
          Object.entries(toolPublicationManifestIdentity(binding)).every(
            ([field, value]) =>
              parsed[field as keyof ToolResultManifest] === value,
          ),
        'original publication manifest identity conflicts',
      );
    }
  }

  // 【補足】ジャーナル本体のループ。各トランザクションは JSONL（1 行 1 JSON、末尾改行必須）で、
  // 最終行がコミットマーカー、それ以前の行がイベント（genesis ではヘッダー記録）になっている【推測】。
  for await (const raw of io.transactions()) {
    requireValue(head && key, 'journal exists without private head');
    const tx = parseStoredTransaction({ ...raw, recordEncoding: 'identity' });
    requireValue(
      tx.journalRevision === revision + 1 &&
        tx.journalRevision <= head.journalRevision &&
        tx.byteLength <= MANAGED_SESSION_LIMITS.maxTransactionBytes,
      'journal revisions or size conflict',
    );
    const bytes = decodeBase64(tx.recordBytesBase64);
    requireValue(
      bytes.length === tx.byteLength && digest(bytes) === tx.recordDigest,
      'transaction bytes conflict',
    );
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    requireValue(text.endsWith('\n'), 'incomplete transaction JSONL');
    const records = text
      .slice(0, -1)
      .split('\n')
      .map((line) =>
        parseManagedSessionRecordJson(
          line,
          MANAGED_SESSION_LIMITS.maxEventBytes,
        ),
      );
    const descriptor = describeTransaction(
      records,
      bytes,
      activationEpoch,
      key,
    );
    requireStoredTransactionMatches(tx, descriptor);
    revision++;
    if (revision === 1) {
      requireValue(
        descriptor.operation === 'session.create',
        'missing genesis',
      );
      const header = parseManagedSessionHeader(
        object(records[1])['managedSession'],
      );
      requireValue(
        object(object(records[0])['systemPayload'])['engine'] === 'managed' &&
          header.definitionRef.kind === 'managed-definition' &&
          header.rootSnapshotRef.kind === 'managed-root',
        'invalid genesis',
      );
      const definition = object(json(await read(header.definitionRef)));
      // The W1b bundle includes Hosted file-search and Shell profiles in
      // its capture closure, so a search-capable Session must not abort
      // recovery of the whole shared storage.
      //
      // 日本語
      // W1b バンドルは Hosted のファイル検索と Shell のプロファイルをキャプチャ閉包に含むので、
      // 検索可能なセッションがあっても共有ストレージ全体のリカバリーを中断してはならない。
      // 【補足】MCP サーバーを使う定義、除外オプション付きの外部プロファイル、壊れた Skills 参照、
      // 未知のプロファイルはサポート外として拒否する。
      requireValue(
        definition['engine'] === 'managed' &&
          definition['sessionId'] === source.sessionId &&
          definition['mcpServers'] === undefined &&
          (!isHostedWorkspaceExternalProfile(definition['toolProfile']) ||
            !hasHostedExternalExcludedOptions(
              definition,
              definition['toolProfile'],
            )) &&
          // The external lanes admit a Session skill catalog, so the malformed
          // reference the exclusion list used to reject needs its own check:
          // the resident load parses the same field and would fail every turn.
          // Deliberately every hosted profile, not just external: a definition
          // that reaches recovery carrying a broken reference must be refused
          // whatever lane wrote it.
          // （外部レーンは Session のスキルカタログを受け入れるので、以前は除外リストが弾いていた不正な参照に
          // 専用のチェックが必要になる: 常駐側の読み込みは同じフィールドを解析し、毎ターン失敗してしまう。
          // 外部だけでなく意図的にすべての hosted プロファイルが対象: 壊れた参照を持ったままリカバリーに
          // 到達した定義は、どのレーンが書いたものであれ拒否しなければならない）
          admitsSessionSkillsRef(definition['sessionSkillsRef']) &&
          (definition['toolProfile'] === undefined ||
            isHostedWorkspaceProfile(definition['toolProfile'])),
        'unsupported Hosted profile',
      );
      if (purpose === 'migration') {
        requireValue(
          definition['toolProfile'] === 'hosted-workspace-files/1' &&
            definition['hookCatalog'] === undefined &&
            definition['mcpServers'] === undefined &&
            definition['captureBytes'] === undefined,
          'unsupported migration profile',
        );
      }
      requireValue(
        readHostedApprovalDefinition(definition) &&
          (definition['captureBytes'] === undefined ||
            ((isHostedWorkspaceShellProfile(definition['toolProfile']) ||
              isHostedWorkspaceExternalShellProfile(
                definition['toolProfile'],
              )) &&
              Number.isSafeInteger(definition['captureBytes']) &&
              (definition['captureBytes'] as number) >= 1 &&
              (definition['captureBytes'] as number) <= 2 ** 41)),
        'invalid frozen Hosted definition',
      );
      requireValue(
        typeof object(json(await read(header.rootSnapshotRef)))['cwd'] ===
          'string',
        'invalid root snapshot',
      );
      await enqueueRefs(header, io);
      continue;
    }
    requireValue(
      descriptor.operation !== 'session.create' &&
        descriptor.firstSequence === sequence + 1 &&
        descriptor.eventCount === records.length - 1 &&
        descriptor.eventCount <= MANAGED_SESSION_LIMITS.maxTransactionEvents &&
        descriptor.previousCommitDigest === commitDigest,
      'journal sequence or commit chain conflicts',
    );
    const events = records
      .slice(0, -1)
      .map((record) =>
        parseManagedSessionEvent(object(record)['managedSession']),
      );
    requireValue(
      descriptor.eventsDigest === managedSessionEventsDigest(events) &&
        descriptor.lastSequence === sequence + events.length,
      'commit marker content conflicts',
    );
    // 【補足】イベント種別ごとの追跡:
    //   hosted.cleanup → クリーンアップ状態を記録（最終的に全て confirmed である必要）
    //   input.accepted / turn.settled → ターンの開始と完了（入れ子・未完了は不可）
    //   model.attempt / tool.intent / tool.receipt / 承認要求（action.changed の state='requested'）/ assistant・tool_result メッセージ → 「作業」として位置を記録
    //   domain.committed → ドメイン記録の連鎖を検証、checkpoint.committed → チェックポイントを検証して最新として保持
    //   message.committed / turn.settled / context.compacted → 参照先の読み手向け記録を検証
    for (const event of events) {
      requireValue(
        event.sequence === sequence + 1,
        'noncontiguous event sequence',
      );
      if (event.kind === 'hosted.cleanup')
        cleanupDebt.set(
          event.payload['cleanupId'] as string,
          event.payload['state'],
        );
      if (event.kind === 'input.accepted') {
        requireValue(activeTurn === null, 'overlapping unresolved inputs');
        activeTurn = event.payload['turnId'] as string;
      } else if (event.kind === 'turn.settled') {
        requireValue(
          activeTurn === event.payload['turnId'],
          'turn settlement has no accepted input',
        );
        requireValue(
          event.payload['pendingOwnersRef'] === null,
          'turn has pending owners',
        );
        activeTurn = null;
      } else if (
        ['model.attempt', 'tool.intent', 'tool.receipt'].includes(event.kind)
      ) {
        hasContinuation = true;
        lastWorkSequence = event.sequence;
      }
      if (
        event.kind === 'action.changed' &&
        event.payload['state'] === 'requested'
      ) {
        hasContinuation = true;
        lastWorkSequence = event.sequence;
      }
      if (
        event.kind === 'message.committed' &&
        ['assistant', 'tool_result'].includes(event.payload['role'] as string)
      ) {
        hasContinuation = true;
        lastWorkSequence = event.sequence;
      }
      if (event.kind === 'domain.committed') {
        const domain = event.payload['domain'] as string;
        requireValue(DOMAINS.includes(domain), 'unsupported committed domain');
        const ref = durableRef(event.payload['recordRef']);
        requireValue(
          ref.kind === `managed-${domain}`,
          'domain reference kind conflicts',
        );
        const body = await domainBody(ref);
        const prior = domains.get(domain);
        requireValue(
          body['revision'] === (prior?.revision ?? 0) + 1 &&
            isDeepStrictEqual(body['previousRecordRef'], prior?.ref ?? null) &&
            body['operationId'] === event.payload['operationId'],
          'domain journal chain conflicts',
        );
        domains.set(domain, { revision: body['revision'] as number, ref });
        if (domain === 'file_history')
          latestHistoryPending =
            body['pendingTurn'] != null || body['pendingUndo'] != null;
      }
      if (event.kind === 'checkpoint.committed') {
        const ref = durableRef(event.payload['stateRef']);
        requireValue(
          ref.kind === 'managed-checkpoint' &&
            (event.payload['coveredSequence'] as number) <=
              tx.firstSequence - 1 &&
            event.payload['previousCheckpointId'] ===
              (latestCheckpoint?.id ?? null),
          'checkpoint coverage or predecessor conflicts',
        );
        for (const nested of collectNestedResourceRefs(ref, await read(ref)))
          await io.enqueue(nested);
        const state = await readHarnessCheckpoint({ read }, ref);
        requireValue(
          managedSessionKeysEqual(state.identity.sessionKey, key) &&
            state.identity.checkpointId === event.payload['checkpointId'] &&
            state.identity.coveredSequence ===
              event.payload['coveredSequence'] &&
            state.identity.previousCheckpointId ===
              event.payload['previousCheckpointId'],
          'checkpoint identity conflicts',
        );
        latestCheckpoint = {
          id: state.identity.checkpointId,
          ref,
          boundary: event.payload['boundary'],
          state,
        };
        lastCheckpointSequence = event.sequence;
        await enqueueRefs(state, io);
        if (state.resume.fileHistoryRef) {
          const history = object(json(await read(state.resume.fileHistoryRef)));
          requireValue(
            history['ownerSessionId'] === source.sessionId,
            'checkpoint file history owner conflicts',
          );
          parseManagedToolFileHistoryState(history);
          await backups(history['snapshots']);
        }
      }
      if (event.kind === 'tool.receipt') await toolReceipt(event);
      const recordRef =
        event.kind === 'message.committed'
          ? event.payload['contentRef']
          : event.kind === 'turn.settled'
            ? event.payload['resultRef']
            : event.kind === 'context.compacted'
              ? event.payload['summaryRef']
              : null;
      if (recordRef) {
        const record = readerRecord(
          json(await readManagedMessageBody(read, durableRef(recordRef))),
          source.sessionId,
        );
        if (event.kind === 'message.committed')
          requireValue(
            record['uuid'] === event.payload['messageId'] &&
              record['type'] === event.payload['role'] &&
              record['parentUuid'] === event.payload['parentMessageId'],
            'message journal identity conflicts',
          );
        await enqueueRefs(record, io);
      }
      await enqueueRefs(event.payload, io);
      sequence = event.sequence;
    }
    activationEpoch = descriptor.activationEpoch;
    commitDigest = descriptor.commitDigest;
  }
  requireValue(
    !head ||
      (revision === head.journalRevision &&
        sequence === head.committedSequence &&
        commitDigest === head.lastCommitDigest &&
        activationEpoch === head.activationEpoch &&
        (retirement
          ? head.latestCheckpointResourceId === null
          : (latestCheckpoint?.ref.resourceId ?? null) ===
            head.latestCheckpointResourceId)),
    'journal does not match pinned private head',
  );
  // 【補足】「切り取り位置（cut）」に未完了の Harness 作業が無いことを確認する。
  // チェックポイントがあれば、それがターン完了境界（または作業の無いターン外の状態）で、最後の作業より後にあり、
  // かつ完全に落ち着いていること。チェックポイントが無ければ、作業イベント自体が無いこと。
  requireValue(
    activeTurn === null &&
      ![...cleanupDebt.values()].some((state) => state !== 'confirmed') &&
      !latestHistoryPending &&
      (latestCheckpoint
        ? (latestCheckpoint.boundary === HARNESS_TURN_COMPLETE_BOUNDARY ||
            (!hasContinuation &&
              latestCheckpoint.state.identity.turnId === null)) &&
          lastWorkSequence < lastCheckpointSequence &&
          settledCheckpoint(latestCheckpoint.state)
        : !hasContinuation),
    'cut has unfinished Harness work',
  );
  // 【補足】参照閉包の検証ループ。作業キューが空になる（nextReference が null）まで、未完了の参照を 1 つずつ取り出し、
  // 種別ごとに内容を検証して、さらに含まれる参照をキューに追加していく（グラフ探索。取り出し順は親側の実装で決まり、
  // Java の WorkspaceRecoveryStore.nextRef() は PENDING の参照を target_id 順に 1 件ずつ返す）。
  // ジャーナル上の受領証を経由せずに現れた Shell マニフェストは、検証の根拠が無いのでエラーにする。
  for (;;) {
    const ref = await io.nextReference();
    if (ref === null) break;
    const bytes = await read(ref);
    if (ref.kind === MANAGED_TOOL_RESULT_KINDS.manifest)
      throw new Error(
        'Workspace recovery: Shell manifest has no verified journal receipt.',
      );
    if (
      ref.kind.startsWith('managed-') &&
      DOMAINS.some((domain) => ref.kind === `managed-${domain}`)
    )
      await domainBody(ref);
    else if (ref.kind === 'managed-checkpoint') {
      for (const nested of collectNestedResourceRefs(ref, bytes))
        await io.enqueue(nested);
      const state = await readHarnessCheckpoint({ read }, ref);
      requireValue(
        key && managedSessionKeysEqual(state.identity.sessionKey, key),
        'checkpoint closure owner conflicts',
      );
      await enqueueRefs(state, io);
    } else if (ref.kind === 'managed-checkpoint-history') {
      for (const nested of collectNestedResourceRefs(ref, bytes))
        await io.enqueue(nested);
    } else if (ref.kind === MANAGED_TOOL_MEASUREMENTS_KIND) {
      requireValue(ref.schemaVersion === 1, 'unsupported tool measurements');
      parseManagedToolMeasurementEvidence(bytes);
    } else if (ref.kind === EXECUTION_DIAGNOSTICS_KIND) {
      if (ref.schemaVersion !== 1)
        throw new Error(
          'Workspace recovery: unsupported execution diagnostics.',
        );
      parseManagedExecutionEvidence(bytes);
    } else if (HOSTED_RECOVERY_RESOURCE_KINDS.has(ref.kind)) {
      for (const nested of hostedRecoveryReferences(
        parseHostedRecoveryResource(bytes, key ?? undefined, ref.kind),
      ))
        await io.enqueue(nested);
    } else if (ref.kind === 'managed-agent-instructions') {
      requireValue(
        bytes.byteLength <= 64 * 1024,
        'agent instructions exceed 64 KiB',
      );
      new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } else if (ref.kind === 'managed-agent-skills') {
      await readHostedSkills(ref, { read: async () => bytes });
    } else if (ref.kind === 'managed-api-history') {
      const history = json(bytes);
      requireValue(Array.isArray(history), 'invalid API history');
      await enqueueRefs(history, io);
    } else if (
      // A message part is a raw byte slice of its document, not JSON, and
      // references nothing.
      // （メッセージパートは JSON ではなく文書の生のバイト断片で、何も参照しない）
      ref.kind !== MANAGED_TOOL_RESULT_KINDS.content &&
      ref.kind !== MANAGED_MESSAGE_PART_KIND
    )
      await enqueueRefs(json(bytes), io);
    await io.completeReference(ref);
  }
  return { fileHistory: hasHistory ? 'captured' : 'not_captured' };
}
