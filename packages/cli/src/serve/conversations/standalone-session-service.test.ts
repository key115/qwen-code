/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: StandaloneSessionService（standalone-session-service.ts）の単体テスト。
// standalone セッション = 特定プロジェクトに属さない Conversations 用セッション。サービスは作成・取得・一覧・
// 復元（load/resume）・改名・アーカイブ・削除（クラッシュ回復用ジャーナル付き）を担う。
// テストでは ACP ブリッジ（子プロセスとの通信層）・ディレクトリ操作（ConversationWorkspace）・削除ジャーナルを
// すべて vi.fn() のモックに置き換え、SessionService（core のトランスクリプト保存層）は prototype を vi.spyOn で差し替える。
// 主な検証観点:
//   1. 正常系の処理順序（spawn → 永続化確認 → cwd 束縛 commit → 起動設定 → release → 最初のプロンプト）
//   2. 失敗時に「安全にロールバックできるか」「結果不明なので runtime を隔離（quarantine）すべきか」の分類
//   3. 削除の段階的コミット（journal → staged → transcript 削除 → 後片付け）とクラッシュ後の回復
//   4. 子セッションやレガシー/他種別のセッションをトップレベル API から見せない（情報を漏らさない）こと
//   5. 失敗診断ログ（creation failure diagnostics）に秘密情報（プロンプト本文・エラー詳細）が載らないこと
// 関連: routes/standalone-sessions.test.ts（HTTP ルート側）、live/live-task-service.test.ts（利用側）。
import { RequestError } from '@agentclientprotocol/sdk';
import {
  BridgeTimeoutError,
  BridgeChannelClosedError,
} from '@qwen-code/acp-bridge/status';
import {
  SessionNotFoundError,
  AcpChildCapacityExceededError,
  RequestedSessionIdRejectedError,
  StandaloneSessionSpawnError,
  SystemOverloadedError,
} from '@qwen-code/acp-bridge/bridgeErrors';
import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from '@qwen-code/acp-bridge/bridgeTypes';
import {
  ApprovalMode,
  SessionIdCaseConflictError,
  SessionService,
  SessionStorageEntryError,
  SessionTranscriptDurabilityError,
  SessionWriterLostError,
  writeSessionPrs,
} from '@qwen-code/qwen-code-core';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import type { DaemonLogger } from '../daemon-logger.js';
import { registerStandaloneSessionRoutes } from '../routes/standalone-sessions.js';
import { sendBridgeError } from '../server/error-response.js';
import * as daemonTracing from '@qwen-code/qwen-code-core/telemetry/daemon-tracing.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { SessionArchiveCoordinator } from '../server/session-archive.js';
import { ConversationRuntimeOwnershipError } from './conversation-runtime-errors.js';
import {
  StandaloneSessionService,
  StandaloneSessionServiceError,
  type StandaloneSessionServiceOptions,
} from './standalone-session-service.js';
import type {
  StandaloneDeletionJournal,
  StandaloneDeletionJournalEntry,
  StandaloneDeletionRecordV2,
} from './standalone-deletion-journal.js';

// 【補足】vi.mock() のファクトリはファイル先頭へ巻き上げ（hoist）られて import より先に実行されるため、
// ファクトリ内で使うモック関数は vi.hoisted() で同じく先に作っておく必要がある（Java の static 初期化順の問題に近い）。
// session-list.js の一覧取得をモックにし、list() のテストで「ブリッジから返った一覧行」を自由に差し込めるようにしている。
const { listWorkspaceSessionsForResponse } = vi.hoisted(() => ({
  listWorkspaceSessionsForResponse: vi.fn(),
}));

vi.mock('../server/session-list.js', () => ({
  listWorkspaceSessionsForResponse,
}));

// 【補足】エクスポート本体（session-export.js の exportSessionTranscript）だけをモックに差し替え、
// それ以外のエクスポート関連関数は importOriginal で本物を残す（部分モック）。
// 呼び出し時に渡された config.getChannel() を後で検査するため、引数の型を最小限だけ宣言している。
const { exportSessionTranscriptMock } = vi.hoisted(() => ({
  exportSessionTranscriptMock: vi.fn(
    async (_options: {
      config?: { getChannel?: () => string | undefined };
    }) => ({
      format: 'json',
      content: '{}',
      metadata: {},
    }),
  ),
}));

vi.mock('../server/session-export.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/session-export.js')>()),
  exportSessionTranscript: exportSessionTranscriptMock,
}));

// 【補足】テスト共通の固定値。sessionId は正しい UUID v4 形式（不正形式は invalid_request になるため）。
// root = Conversations ルートディレクトリの同一性（パス + device/inode。inode 比較でディレクトリのすり替えを検知する）。
// identity = セッション専用の作業ディレクトリ（ルート直下の子ディレクトリ）の同一性。
const sessionId = '11111111-1111-4111-8111-111111111111';
const root = {
  configuredRoot: '/conversations',
  canonicalRoot: '/conversations',
  device: 1,
  inode: 2,
  inodeVerifiable: true,
};
const identity = {
  root,
  storageSessionId: sessionId,
  name: 'conversation-child',
  canonicalPath: '/conversations/conversation-child',
  device: 1,
  inode: 3,
};

// 【補足】createHarness() が返すテスト用の道具一式。service（テスト対象）と、それに注入した各モックへの参照を持つ。
// bridge の型は「AcpSessionBridge のうち使うメソッドだけを Pick し、各値を vi.fn() 型に置き換えた」マップ型
// （mapped type: { [K in ...]: ... }）。Java でいうインターフェースのモック実装を型レベルで自動生成しているイメージ。
interface Harness {
  service: StandaloneSessionService;
  warn: ReturnType<typeof vi.fn>;
  runtime: WorkspaceRuntime;
  bridge: {
    [K in keyof Pick<
      AcpSessionBridge,
      | 'setSessionConfigOption'
      | 'spawnStandaloneSession'
      | 'restoreStandaloneSession'
      | 'getSessionSummary'
      | 'getSessionCurrentCwd'
      | 'changeSessionCwd'
      | 'commitManagedConversationBinding'
      | 'releaseManagedConversationBinding'
      | 'getSessionEventEpoch'
      | 'getSessionLastEventId'
      | 'sendPrompt'
      | 'updateSessionMetadata'
      | 'killSession'
      | 'detachClient'
      | 'deleteSessionAttachments'
      | 'markSessionCatalogChanged'
    >]: ReturnType<typeof vi.fn>;
  };
  reservation: { release: ReturnType<typeof vi.fn> };
  restoreReservation: { release: ReturnType<typeof vi.fn> };
  ensureRuntime: ReturnType<typeof vi.fn>;
  inspectStandaloneDirectory: ReturnType<typeof vi.fn>;
  ensureStandaloneDirectory: ReturnType<typeof vi.fn>;
  lifecycle: SessionArchiveCoordinator;
  quarantineRuntime: ReturnType<typeof vi.fn>;
  hasForeignSessionOwner: ReturnType<typeof vi.fn>;
  invalidateSessionListCache: ReturnType<typeof vi.fn>;
  deletionJournal: {
    [K in keyof Pick<
      StandaloneDeletionJournal,
      | 'listSessionIds'
      | 'hasRecord'
      | 'read'
      | 'writePrepared'
      | 'writeStaged'
      | 'clear'
    >]: ReturnType<typeof vi.fn>;
  };
  inspectStandaloneDeletionPaths: ReturnType<typeof vi.fn>;
  stageStandaloneDirectory: ReturnType<typeof vi.fn>;
  restoreStagedStandaloneDirectory: ReturnType<typeof vi.fn>;
  removeStagedStandaloneDirectory: ReturnType<typeof vi.fn>;
  discardEmptyConversationDirectory: ReturnType<typeof vi.fn>;
  confirmStandaloneRootDurability: ReturnType<typeof vi.fn>;
  getWorkspaceProvidersStatus: ReturnType<typeof vi.fn>;
  assertExactRoot: ReturnType<typeof vi.fn>;
}

// 【補足】テスト対象 StandaloneSessionService を「全依存がモックの状態」で組み立てるファクトリ。
// 既定の振る舞いは「すべて成功する正常系」:
//   1. spawnStandaloneSession は sessionId のセッションを作成し、ソース種別の永続化にも成功（sourcePersisted: true）
//   2. ディレクトリ検査は常に ready / 準備は created、cwd 変更は identity のパスへ成功
//   3. 削除ジャーナルは空（回復すべき削除なし）、他 runtime の所有者なし
//   4. sendPrompt は即座に onPromptAdmitted（受付完了）を呼び end_turn で終わる
// 各テストは必要なモックだけを mockResolvedValueOnce 等で上書きして異常系を作る。
// exportChannel はエクスポートに付くチャネル名（デーモン起動時に決まる値）を模す。
function createHarness(exportChannel?: string): Harness {
  // 【補足】restoreStandaloneSession が呼ばれるまではブリッジにセッションが無い（getSessionSummary が
  // SessionNotFoundError）、復元後はサマリーを返す、という「ライブ状態の変化」を再現するための変数。
  let restoredSummary: BridgeSessionSummary | undefined;
  const bridge = {
    setSessionConfigOption: vi.fn(),
    spawnStandaloneSession: vi.fn(async () => ({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      attached: false,
      sourceType: 'standalone',
      sourcePersisted: true,
    })),
    getSessionSummary: vi.fn(() => {
      if (restoredSummary) return restoredSummary;
      throw new SessionNotFoundError(sessionId);
    }),
    getSessionCurrentCwd: vi.fn(() => identity.canonicalPath),
    restoreStandaloneSession: vi.fn(async (_action, request) => {
      restoredSummary = {
        sessionId,
        workspaceCwd: root.canonicalRoot,
        createdAt: '2026-08-24T00:00:00.000Z',
        sourceType: 'standalone',
        clientCount: 0,
        hasActivePrompt: false,
      };
      return {
        sessionId,
        workspaceCwd: root.canonicalRoot,
        currentCwd: root.canonicalRoot,
        attached: false,
        ...(request.clientId !== undefined
          ? { clientId: request.clientId }
          : {}),
        sourceType: 'standalone',
        state: {},
      };
    }),
    changeSessionCwd: vi.fn(async () => ({
      previousCwd: root.canonicalRoot,
      newCwd: identity.canonicalPath,
      warnings: [],
    })),
    commitManagedConversationBinding: vi.fn(async () => undefined),
    releaseManagedConversationBinding: vi.fn(async () => undefined),
    getSessionEventEpoch: vi.fn(() => 'epoch-1'),
    getSessionLastEventId: vi.fn(() => 7),
    sendPrompt: vi.fn((_id, _request, _signal, context) => {
      context?.onPromptAdmitted?.();
      return Promise.resolve({ stopReason: 'end_turn' });
    }),
    updateSessionMetadata: vi.fn((_id, metadata) => metadata),
    killSession: vi.fn(async () => true),
    detachClient: vi.fn(async () => undefined),
    deleteSessionAttachments: vi.fn(async () => undefined),
    markSessionCatalogChanged: vi.fn(),
  };
  const getWorkspaceProvidersStatus = vi.fn(async () => ({
    v: 1 as const,
    workspaceCwd: root.canonicalRoot,
    initialized: true,
    acpChannelLive: false,
    current: { authType: 'openai', modelId: 'qwen-test' },
    approvalMode: 'default' as const,
    providers: [],
  }));
  const runtime = {
    workspaceId: 'conversations',
    workspaceCwd: root.canonicalRoot,
    sessionRuntimeBaseDir: '/runtime',
    primary: false,
    provenance: 'live-conversation',
    trusted: true,
    removable: false,
    env: {
      mode: 'parent-process',
      overlayKeys: [],
      effectiveEnv: process.env,
    },
    bridge: bridge as unknown as AcpSessionBridge,
    workspaceService: { getWorkspaceProvidersStatus },
  } as unknown as WorkspaceRuntime;
  const reservation = { release: vi.fn() };
  const restoreReservation = { release: vi.fn() };
  // 【補足】quarantineRuntime（runtime の終端隔離）の擬似実装。本番の server.ts と同様に、隔離したら
  // service.freezeForTerminalQuarantine() を呼び、以後 assertRuntimeCurrent が conversation_runtime_unavailable を投げるようにする。
  let runtimeQuarantined = false;
  const quarantineRuntime = vi.fn(async (candidate: WorkspaceRuntime) => {
    runtimeQuarantined = true;
    service.freezeForTerminalQuarantine(candidate);
  });
  const invalidateSessionListCache = vi.fn();
  const hasForeignSessionOwner = vi.fn(async () => false);
  const ensureRuntime = vi.fn(async () => runtime);
  const inspectStandaloneDirectory = vi.fn(async () => ({
    status: 'ready' as const,
    identity,
  }));
  const ensureStandaloneDirectory = vi.fn(async () => ({
    status: 'recreated' as const,
    identity,
  }));
  const deletionJournal = {
    listSessionIds: vi.fn(async () => []),
    hasRecord: vi.fn(async () => false),
    read: vi.fn(async () => undefined),
    writePrepared: vi.fn(async () => undefined),
    writeStaged: vi.fn(async () => undefined),
    clear: vi.fn(async () => undefined),
  };
  const inspectStandaloneDeletionPaths = vi.fn(async () => ({
    status: 'normal' as const,
    identity,
  }));
  const stageStandaloneDirectory = vi.fn(async () => ({
    ...identity,
    name: `${identity.name}.deleting`,
    canonicalPath: `${identity.canonicalPath}.deleting`,
  }));
  const restoreStagedStandaloneDirectory = vi.fn(async () => identity);
  const removeStagedStandaloneDirectory = vi.fn(async () => undefined);
  const discardEmptyConversationDirectory = vi.fn(async () => true);
  const confirmStandaloneRootDurability = vi.fn(async () => undefined);
  const assertExactRoot = vi.fn(async () => root);
  const lifecycle = new SessionArchiveCoordinator();
  const warn = vi.fn();
  // 【補足】サービスへ注入する依存一式。runRuntimeActivity は本番では runtime の活動数を数えるラッパーだが、
  // テストでは operation をそのまま実行するだけにしている。lifecycle（共有/排他ロック）は本物を使う。
  const options: StandaloneSessionServiceOptions = {
    daemonLog: { warn },
    exportChannel,
    ensureRuntime,
    assertRuntimeCurrent: vi.fn(() => {
      if (runtimeQuarantined) {
        throw Object.assign(new Error('Conversation runtime unavailable'), {
          code: 'conversation_runtime_unavailable',
        });
      }
    }),
    quarantineRuntime,
    runRuntimeActivity: async (_runtime, operation) => operation(),
    workspace: {
      assertExactRoot,
      prepareStandaloneDirectory: vi.fn(async () => ({
        identity,
        created: true,
      })),
      discardEmptyConversationDirectory,
      inspectStandaloneDirectory,
      ensureStandaloneDirectory,
      inspectStandaloneDeletionPaths,
      createStandaloneDeletionExpectation: vi.fn(async () => identity),
      stageStandaloneDirectory,
      restoreStagedStandaloneDirectory,
      removeStagedStandaloneDirectory,
      confirmStandaloneRootDurability,
    },
    deletionJournal: deletionJournal as unknown as StandaloneDeletionJournal,
    lifecycle,
    requestedSessionIdAdmission: {
      reserveCreate: vi.fn(async () => reservation),
      reserveRestore: vi.fn(() => restoreReservation),
    },
    hasForeignSessionOwner,
    invalidateSessionListCache,
  };
  const service = new StandaloneSessionService(options);
  return {
    service,
    warn,
    runtime,
    bridge,
    reservation,
    restoreReservation,
    ensureRuntime,
    inspectStandaloneDirectory,
    ensureStandaloneDirectory,
    lifecycle,
    quarantineRuntime,
    hasForeignSessionOwner,
    invalidateSessionListCache,
    deletionJournal,
    inspectStandaloneDeletionPaths,
    stageStandaloneDirectory,
    restoreStagedStandaloneDirectory,
    removeStagedStandaloneDirectory,
    discardEmptyConversationDirectory,
    confirmStandaloneRootDurability,
    getWorkspaceProvidersStatus,
    assertExactRoot,
  };
}

// 【補足】「新規作成」用のディスク状態モック。findSessionIdIgnoringCase は 1 回目（作成前の不在確認）で
// undefined（まだ無い）、2 回目以降（作成後の永続化確認）で sessionId を返す。
// つまり「作成前は存在せず、spawn 後にトランスクリプトが standalone として永続化された」状況を作る。
function mockDurableStandalone(): void {
  vi.spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
    .mockResolvedValueOnce(undefined)
    .mockResolvedValue(sessionId);
  vi.spyOn(SessionService.prototype, 'getSessionLocation').mockResolvedValue(
    'active',
  );
  vi.spyOn(
    SessionService.prototype,
    'readCreationMetadataIfReadable',
  ).mockResolvedValue({ sourceType: 'standalone' });
}

// 【補足】既存の standalone セッションがアクティブ（未アーカイブ）領域に保存済みである状態を模す。
// storageSessionId を変えると、ディスク上の綴り（大文字など）が正規化 ID と異なるケースを作れる。
function mockActiveStandalone(storageSessionId = sessionId): void {
  vi.spyOn(
    SessionService.prototype,
    'findSessionIdIgnoringCase',
  ).mockResolvedValue(storageSessionId);
  vi.spyOn(SessionService.prototype, 'getSessionLocation').mockResolvedValue(
    'active',
  );
  vi.spyOn(
    SessionService.prototype,
    'readCreationMetadataIfReadable',
  ).mockResolvedValue({ sourceType: 'standalone' });
}

// 【補足】旧バージョンで作られた standalone 相当のセッション（作成メタデータの sourceType が 'default'）を模す。
// レガシー互換の復元 API（restoreLegacyForCompatibility）のテストで使う。
function mockActiveLegacyStandalone(storageSessionId = sessionId): void {
  vi.spyOn(
    SessionService.prototype,
    'findSessionIdIgnoringCase',
  ).mockResolvedValue(storageSessionId);
  vi.spyOn(SessionService.prototype, 'getSessionLocation').mockResolvedValue(
    'active',
  );
  vi.spyOn(
    SessionService.prototype,
    'readCreationMetadataIfReadable',
  ).mockResolvedValue({ sourceType: 'default' });
}

// 【補足】アーカイブ済み（archived 領域に移動済み）の standalone セッションを模す。
function mockArchivedStandalone(storageSessionId = sessionId): void {
  vi.spyOn(
    SessionService.prototype,
    'findSessionIdIgnoringCase',
  ).mockResolvedValue(storageSessionId);
  vi.spyOn(SessionService.prototype, 'getSessionLocation').mockResolvedValue(
    'archived',
  );
  vi.spyOn(
    SessionService.prototype,
    'readCreationMetadataIfReadable',
  ).mockResolvedValue({ sourceType: 'standalone' });
}

// 【補足】トランスクリプトの書き込みリース（writer lease = 他プロセスと同時に書き換えないための排他権）をモックする。
// 改名・アーカイブ・削除など「コールドな（ライブでない）セッションのファイルを直接変更する」処理はリースを取得してから行う。
// 返す lease の isReleased / isReleaseDurabilityPending はテスト側で書き換えて、解放失敗・解放の永続化待ちを再現する。
// あわせて削除系で使う SessionService のライフサイクル用メソッド（削除確認・親ディレクトリ同一性取得など）も成功に固定する。
function mockWriterLease(): {
  assertOwnedAndUnchanged: ReturnType<typeof vi.fn>;
  assertCleanupOwned: ReturnType<typeof vi.fn>;
  release: ReturnType<typeof vi.fn>;
  isReleased: boolean;
  isReleaseDurabilityPending: boolean;
} {
  const lease = {
    assertOwnedAndUnchanged: vi.fn(async () => undefined),
    assertCleanupOwned: vi.fn(),
    release: vi.fn(async () => undefined),
    isReleased: false,
    isReleaseDurabilityPending: false,
  };
  vi.spyOn(
    SessionService.prototype,
    'acquireSessionWriterLease',
  ).mockResolvedValue(lease as never);
  vi.spyOn(
    SessionService.prototype,
    'acquireSessionMaintenanceLease',
  ).mockResolvedValue(lease as never);
  vi.spyOn(
    SessionService.prototype,
    'confirmSessionTranscriptDeletionForLifecycle',
  ).mockResolvedValue();
  vi.spyOn(
    SessionService.prototype,
    'getSessionTranscriptParentIdentityForLifecycle',
  ).mockResolvedValue({ device: 11, inode: 12, inodeVerifiable: true });
  vi.spyOn(
    SessionService.prototype,
    'getSessionTranscriptLocationForLifecycle',
  ).mockResolvedValue(undefined);
  return lease;
}

// 【補足】削除ジャーナル（standalone-deletion-journal.ts）に書かれるレコード（V2 形式）のテスト用データを作る。
// 削除は 2 段階で記録される: prepared（削除開始前の状態を記録）→ staged（ディレクトリを *.deleting に退避済み）。
// phase='prepared' なら prepared だけ、'staged' なら両方を持つエントリを返す。回復処理のテストで deletionJournal.read の戻り値に使う。
function deletionEntry(phase: 'prepared' | 'staged' = 'staged'): {
  prepared: StandaloneDeletionRecordV2;
  staged?: StandaloneDeletionRecordV2;
} {
  const prepared = {
    version: 2 as const,
    phase: 'prepared' as const,
    sessionId,
    storageSessionId: sessionId,
    transcriptLocation: 'active' as const,
    transcriptParent: {
      device: 11,
      inode: 12,
      inodeVerifiable: true,
    },
    root: {
      canonicalPath: root.canonicalRoot,
      device: root.device,
      inode: root.inode,
      inodeVerifiable: root.inodeVerifiable,
    },
    directory: {
      kind: 'present' as const,
      normalName: identity.name,
      stagedName: `${identity.name}.deleting`,
      device: identity.device,
      inode: identity.inode,
      inodeVerifiable: true,
    },
  };
  return phase === 'prepared'
    ? { prepared }
    : { prepared, staged: { ...prepared, phase: 'staged' } };
}

// 【補足】旧形式（version 1）の削除ジャーナル。V1 には transcriptParent（トランスクリプト親ディレクトリの同一性）が無いため、
// 回復時に「トランスクリプトがもう消えたのか、元から別物なのか」を確定できない場合がある。その扱いを検証するのに使う。
function legacyDeletionEntry(): StandaloneDeletionJournalEntry {
  const current = deletionEntry().prepared;
  return {
    prepared: {
      version: 1,
      phase: 'prepared',
      sessionId: current.sessionId,
      storageSessionId: current.storageSessionId,
      transcriptLocation: current.transcriptLocation,
      root: current.root,
      directory: current.directory,
    },
    staged: {
      version: 1,
      phase: 'staged',
      sessionId: current.sessionId,
      storageSessionId: current.storageSessionId,
      transcriptLocation: current.transcriptLocation,
      root: current.root,
      directory: current.directory,
    },
  };
}

// 【補足】各テスト後に vi.spyOn で差し替えた SessionService.prototype のメソッドを元に戻す（テスト間の干渉防止）。
afterEach(() => {
  vi.restoreAllMocks();
});

// 【補足】サービスの公開メソッド（create / createWithInitialPrompt / get / list / load / resume / rename /
// archive / unarchive / delete など）の振る舞いを網羅的に検証するメインのテスト群。
describe('StandaloneSessionService', () => {
  // 【補足】エクスポート時、デーモン起動時に決めたチャネル名（ここでは 'desktop'）が config.getChannel() として渡ることを確認。
  // ワークスペースセッション側のエクスポートと同じ区分で集計されるために必要。
  it('labels standalone exports with the boot-resolved daemon channel', async () => {
    const { service } = createHarness('desktop');
    mockActiveStandalone();
    await service.export(sessionId, 'json');
    const call = exportSessionTranscriptMock.mock.calls.at(-1)![0] as {
      config?: { getChannel?: () => string | undefined };
    };
    expect(call.config?.getChannel?.()).toBe('desktop');
  });

  // 【補足】getOptions()（GET /standalone/session-options 用）が Conversations 専用 runtime から
  // プロバイダー状態を読み、内部情報（workspaceCwd = サーバー上の実パス、acpChannelLive）を応答から除くことを確認。
  // また読み取りだけでセッションを spawn しない（副作用がない）ことも検証する。
  it('reads options from the exact runtime without exposing its cwd', async () => {
    const harness = createHarness();

    const options = await harness.service.getOptions();

    expect(harness.ensureRuntime).toHaveBeenCalledOnce();
    expect(harness.assertExactRoot).toHaveBeenCalledWith(root.canonicalRoot);
    expect(harness.getWorkspaceProvidersStatus).toHaveBeenCalledWith({
      route: 'GET /standalone/session-options',
      workspaceCwd: root.canonicalRoot,
    });
    expect(options).toEqual({
      v: 1,
      initialized: true,
      current: { authType: 'openai', modelId: 'qwen-test' },
      approvalMode: 'default',
      providers: [],
    });
    expect(options).not.toHaveProperty('workspaceCwd');
    expect(options).not.toHaveProperty('acpChannelLive');
    expect(harness.bridge.spawnStandaloneSession).not.toHaveBeenCalled();
  });

  // 【補足】返ってきたプロバイダー状態の workspaceCwd が別ルートなら、取り違えの可能性があるので
  // 値を返さずエラー（fail closed = 不確かなときは安全側に倒して拒否）にすることを確認。
  it('fails closed when provider status belongs to another runtime', async () => {
    const harness = createHarness();
    harness.getWorkspaceProvidersStatus.mockResolvedValueOnce({
      v: 1,
      workspaceCwd: '/other',
      initialized: true,
      providers: [],
    });

    await expect(harness.service.getOptions()).rejects.toMatchObject({
      code: 'conversation_runtime_ownership_compromised',
      retryable: false,
    });
  });

  // 【補足】読み取りの途中で runtime が隔離された場合、結果を返さず conversation_runtime_unavailable にすることを確認。
  // 非同期処理の await 後に「runtime がまだ有効か」を再確認していることの検証。
  it('fails closed when the runtime is quarantined during the read', async () => {
    const harness = createHarness();
    harness.getWorkspaceProvidersStatus.mockImplementationOnce(async () => {
      await harness.quarantineRuntime(harness.runtime);
      return {
        v: 1,
        workspaceCwd: root.canonicalRoot,
        initialized: true,
        providers: [],
      };
    });

    await expect(harness.service.getOptions()).rejects.toMatchObject({
      code: 'conversation_runtime_unavailable',
    });
  });

  // 【補足】create()（プロンプトなしの作成）が永続化済みのセッションを返し、作業ディレクトリ情報を含み、
  // プロンプトは送らず、ID 予約（reservation）を 1 回だけ解放することを確認する基本正常系。
  it('creates a durable standalone session without admitting a prompt', async () => {
    mockDurableStandalone();
    const harness = createHarness();

    const created = await harness.service.create({ sessionId });

    expect(created).toMatchObject({
      session: {
        sessionId,
        sourceType: 'standalone',
        currentCwd: identity.canonicalPath,
      },
      projectlessOutputDirectory: identity.canonicalPath,
      workingDirectory: { state: 'ready' },
    });
    expect(harness.bridge.sendPrompt).not.toHaveBeenCalled();
    expect(harness.bridge.spawnStandaloneSession).toHaveBeenCalledOnce();
    expect(harness.reservation.release).toHaveBeenCalledOnce();
  });

  // 【補足】startupConfig（起動時のモデル/推論強度の指定）と旧形式の modelServiceId を同時に指定するのは不正。
  // サービス境界で検証し、セッション作成などの副作用より前に invalid_startup_config で拒否することを確認。
  it('rejects an invalid startupConfig at the service boundary before any side effect', async () => {
    // Callers that build service requests without a route parser
    // (live-task-service, create-sub-session) get the same validation:
    // the legacy modelServiceId combination is refused and nothing spawns.
    // 日本語
    // ルートのパーサーを経由せずにサービスへのリクエストを組み立てる呼び出し元（live-task-service, create-sub-session）
    // も同じ検証を受ける: 旧来の modelServiceId との組み合わせは拒否され、何も spawn されない。
    const harness = createHarness();
    await expect(
      harness.service.createWithInitialPrompt(
        {
          sessionId,
          startupConfig: { modelServiceId: 'gpt-5.4(openai)' },
          modelServiceId: 'gpt-4.1(openai)',
        },
        'hello',
      ),
    ).rejects.toMatchObject({ code: 'invalid_startup_config' });
    expect(harness.bridge.spawnStandaloneSession).not.toHaveBeenCalled();
    expect(harness.bridge.setSessionConfigOption).not.toHaveBeenCalled();
  });

  // 【補足】起動設定（モデル → 推論強度）の適用順序を sequence 配列に記録して検証する。
  // 期待順: cwd 束縛の commit → model → reasoning_effort → 束縛の release → 最初のプロンプト。
  // commit 前に設定すると束縛失敗時の後始末が複雑になり、プロンプト後だと最初のターンが既定モデルで走ってしまうため。
  it('applies startup selection after commit and before release and initial prompt', async () => {
    mockDurableStandalone();
    const harness = createHarness();
    const sequence: string[] = [];
    harness.bridge.commitManagedConversationBinding.mockImplementation(
      async () => {
        sequence.push('commit');
      },
    );
    harness.bridge.releaseManagedConversationBinding.mockImplementation(
      async () => {
        sequence.push('release');
      },
    );
    harness.bridge.setSessionConfigOption.mockImplementation(
      async (_id, request) => {
        sequence.push(request.configId);
        return {
          configOptions: [
            { id: 'model', currentValue: 'gpt-5.4(openai)' },
            { id: 'reasoning_effort', currentValue: 'high' },
          ],
        };
      },
    );
    harness.bridge.sendPrompt.mockImplementation(
      (_id, _req, _signal, context) => {
        sequence.push('prompt');
        context?.onPromptAdmitted?.();
        return Promise.resolve({ stopReason: 'end_turn' });
      },
    );
    const created = await harness.service.createWithInitialPrompt(
      {
        sessionId,
        startupConfig: {
          modelServiceId: 'gpt-5.4(openai)',
          reasoningEffort: 'high',
        },
      },
      'hello',
    );
    expect(sequence).toEqual([
      'commit',
      'model',
      'reasoning_effort',
      'release',
      'prompt',
    ]);
    expect(created.session).toMatchObject({
      modelApplied: true,
      startupConfigApplied: {
        modelServiceId: 'gpt-5.4(openai)',
        reasoningEffort: 'high',
        effectiveReasoning: { state: 'enabled', effort: 'high' },
      },
    });
  });

  // 【補足】モデルだけ指定し推論強度を指定しない場合、setSessionConfigOption は model の 1 回だけ呼ばれ、
  // 応答の startupConfigApplied に reasoningEffort / effectiveReasoning が含まれないことを確認。
  it('prepares a model-only standalone session without a reasoning option', async () => {
    mockDurableStandalone();
    const harness = createHarness();
    const modelServiceId = 'gpt-4.1(openai)';
    harness.bridge.setSessionConfigOption.mockResolvedValue({
      configOptions: [{ id: 'model', currentValue: modelServiceId }],
    });
    const created = await harness.service.createWithInitialPrompt(
      { sessionId, startupConfig: { modelServiceId } },
      'hello',
    );
    expect(created.session).toMatchObject({
      modelApplied: true,
      startupConfigApplied: { modelServiceId },
    });
    expect(created.session.startupConfigApplied).not.toHaveProperty(
      'reasoningEffort',
    );
    expect(created.session.startupConfigApplied).not.toHaveProperty(
      'effectiveReasoning',
    );
    expect(
      harness.bridge.setSessionConfigOption,
    ).toHaveBeenCalledExactlyOnceWith(sessionId, {
      sessionId,
      configId: 'model',
      value: modelServiceId,
    });
    expect(
      harness.bridge.releaseManagedConversationBinding,
    ).toHaveBeenCalledOnce();
    expect(harness.bridge.sendPrompt).toHaveBeenCalledOnce();
  });

  // 【補足】起動設定がエージェントに明確に拒否された（invalidParams）場合は「確実に失敗」なので完全にロールバックし、
  // 同じ ID で再試行できることを確認する。persisted 変数でトランスクリプトの有無を模擬し、
  // ロールバックで removeSession → persisted=false となり、2 回目の作成が成功することを見る。
  it('rolls back a rejected selection and allows the same standalone id to be retried', async () => {
    mockDurableStandalone();
    let persisted = false;
    vi.mocked(SessionService.prototype.findSessionIdIgnoringCase)
      .mockReset()
      .mockImplementation(async () => (persisted ? sessionId : undefined));
    const remove = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockImplementation(async () => {
        persisted = false;
        return true;
      });
    const harness = createHarness();
    harness.bridge.spawnStandaloneSession.mockImplementation(async () => {
      persisted = true;
      return {
        sessionId,
        workspaceCwd: root.canonicalRoot,
        attached: false,
        sourceType: 'standalone',
        sourcePersisted: true,
      };
    });
    harness.bridge.setSessionConfigOption
      .mockRejectedValueOnce(
        RequestError.invalidParams(undefined, 'selection failed'),
      )
      .mockResolvedValue({
        configOptions: [
          { id: 'model', currentValue: 'gpt-5.4(openai)' },
          { id: 'reasoning_effort', currentValue: 'high' },
        ],
      });
    const request = {
      sessionId,
      startupConfig: {
        modelServiceId: 'gpt-5.4(openai)',
        reasoningEffort: 'high' as const,
      },
    };
    await expect(
      harness.service.createWithInitialPrompt(request, 'hello'),
    ).rejects.toMatchObject({
      code: 'startup_config_rejected',
      message: expect.stringContaining('selection failed'),
    });
    expect(persisted).toBe(false);
    expect(remove).toHaveBeenCalledExactlyOnceWith(sessionId);
    expect(
      harness.discardEmptyConversationDirectory,
    ).toHaveBeenCalledExactlyOnceWith(sessionId);
    expect(harness.bridge.killSession).toHaveBeenCalledTimes(1);
    expect(
      harness.bridge.releaseManagedConversationBinding,
    ).not.toHaveBeenCalled();
    expect(harness.bridge.sendPrompt).not.toHaveBeenCalled();
    await expect(
      harness.service.createWithInitialPrompt(request, 'retry'),
    ).resolves.toMatchObject({ session: { sessionId, modelApplied: true } });
    expect(persisted).toBe(true);
    expect(harness.bridge.sendPrompt).toHaveBeenCalledOnce();
  });

  // 【補足】タイムアウトやチャネル切断など「エージェント側で設定が適用されたか分からない」失敗は、
  // 結果不明（standalone_creation_outcome_unknown）として扱い、トランスクリプトを削除しない（回復可能な状態で残す）ことを確認。
  // it.each は配列の各要素でテストを繰り返す（JUnit の @ParameterizedTest に相当、%s に値が入る）。
  it.each([
    new Error('channel closed'),
    new BridgeTimeoutError('setSessionConfigOption', 10),
    new BridgeChannelClosedError('mid-request'),
  ])('keeps uncertain startup failures recoverable: %s', async (error) => {
    mockDurableStandalone();
    const remove = vi.spyOn(SessionService.prototype, 'removeSession');
    const harness = createHarness();
    harness.bridge.setSessionConfigOption.mockRejectedValueOnce(error);
    await expect(
      harness.service.createWithInitialPrompt(
        { sessionId, startupConfig: { modelServiceId: 'gpt-5.4(openai)' } },
        'hello',
      ),
    ).rejects.toMatchObject({ code: 'standalone_creation_outcome_unknown' });
    expect(remove).not.toHaveBeenCalled();
    expect(
      harness.bridge.releaseManagedConversationBinding,
    ).not.toHaveBeenCalled();
    expect(harness.bridge.sendPrompt).not.toHaveBeenCalled();
  });

  // 【補足】設定拒否後のロールバック中にセッション終了（killSession）自体が失敗した場合、
  // 安全に片付けられないので runtime を隔離し、結果不明として報告することを確認。
  it('retains uncertain-outcome containment when startup cleanup fails', async () => {
    mockDurableStandalone();
    const harness = createHarness();
    harness.bridge.setSessionConfigOption.mockRejectedValueOnce(
      RequestError.invalidParams(undefined, 'selection failed'),
    );
    harness.bridge.killSession.mockRejectedValueOnce(new Error('close failed'));
    await expect(
      harness.service.createWithInitialPrompt(
        {
          sessionId,
          startupConfig: {
            modelServiceId: 'gpt-5.4(openai)',
            reasoningEffort: 'high',
          },
        },
        'hello',
      ),
    ).rejects.toMatchObject({ code: 'standalone_creation_outcome_unknown' });
    expect(harness.quarantineRuntime).toHaveBeenCalled();
    expect(
      harness.bridge.releaseManagedConversationBinding,
    ).not.toHaveBeenCalled();
    expect(harness.bridge.sendPrompt).not.toHaveBeenCalled();
  });

  // 【補足】トップレベル作成時の起動設定拒否と、定期実行タスク（scheduled task）の子セッションのモデル適用失敗が、
  // 同じロールバック手順を通ることを確認する回帰テスト。
  it('runs the same rollback sequence for a rejected startup selection and an unapplied scheduled-child model', async () => {
    // The startup-config branch and the model_selection_failed branch
    // share one rollback helper; both must run the identical sequence so
    // the two copies cannot drift.
    // 日本語
    // 起動設定の拒否分岐と model_selection_failed 分岐は 1 つのロールバック補助関数を共有している。
    // 2 つのコピーが食い違わないよう、両方が同一の手順を実行しなければならない。
    // 【補足】instrument() で killSession / discardEmptyConversationDirectory / removeSession の呼び出し順を記録し、
    // 最後に両分岐の記録が同じ（kill → remove → ディレクトリ破棄）であることを比較する。
    const sequences: string[][] = [];
    let current: string[] | undefined;
    const instrument = (h: Harness) => {
      current = [];
      sequences.push(current);
      h.bridge.killSession.mockImplementation(async () => {
        current?.push('killSession');
        return true;
      });
      h.discardEmptyConversationDirectory.mockImplementation(async () => {
        current?.push('discardEmptyConversationDirectory');
        return true;
      });
    };
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockImplementation(async () => {
        current?.push('removeSession');
        return true;
      });

    // Branch 1: a definite startup-config rejection.
    // 分岐 1: 起動設定が明確に拒否されるケース。
    mockDurableStandalone();
    let persisted = false;
    vi.mocked(SessionService.prototype.findSessionIdIgnoringCase)
      .mockReset()
      .mockImplementation(async () => (persisted ? sessionId : undefined));
    removeSession.mockImplementation(async () => {
      current?.push('removeSession');
      persisted = false;
      return true;
    });
    const startupHarness = createHarness();
    instrument(startupHarness);
    startupHarness.bridge.spawnStandaloneSession.mockImplementation(
      async () => {
        persisted = true;
        return {
          sessionId,
          workspaceCwd: root.canonicalRoot,
          attached: false,
          sourceType: 'standalone',
          sourcePersisted: true,
        };
      },
    );
    startupHarness.bridge.setSessionConfigOption.mockRejectedValueOnce(
      RequestError.invalidParams(undefined, 'selection failed'),
    );
    await expect(
      startupHarness.service.createWithInitialPrompt(
        { sessionId, startupConfig: { modelServiceId: 'gpt-5.4(openai)' } },
        'hello',
      ),
    ).rejects.toMatchObject({ code: 'startup_config_rejected' });

    // Branch 2: the scheduled child's spawn-time model apply failed.
    // 分岐 2: 定期実行の子セッションで spawn 時のモデル適用が失敗したケース。
    // 【補足】findSessionIdIgnoringCase の戻り値列は「親の作成前不在確認 → 親の永続化確認 → 親の検証（大文字表記）→
    // 子の作成前不在確認 → 子の永続化確認 → ロールバック後の不在確認」の順の呼び出しに対応させている。
    const childSessionId = '22222222-2222-4222-8222-222222222222';
    const storageParentSessionId = sessionId.toUpperCase();
    vi.mocked(SessionService.prototype.findSessionIdIgnoringCase)
      .mockReset()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(sessionId)
      .mockResolvedValueOnce(storageParentSessionId)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(childSessionId)
      .mockResolvedValueOnce(undefined);
    vi.mocked(SessionService.prototype.readCreationMetadataIfReadable)
      .mockReset()
      .mockResolvedValueOnce({ sourceType: 'standalone' })
      .mockResolvedValueOnce({ sourceType: 'standalone' })
      .mockResolvedValue({
        sourceType: 'standalone',
        parentSessionId: storageParentSessionId,
      });
    removeSession.mockImplementation(async () => {
      current?.push('removeSession');
      return true;
    });
    const childHarness = createHarness();
    instrument(childHarness);
    await childHarness.service.createWithInitialPrompt(
      { sessionId },
      'parent task',
    );
    childHarness.bridge.getSessionSummary.mockReturnValue({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      createdAt: '2026-08-24T00:00:00.000Z',
      sourceType: 'standalone',
      clientCount: 0,
      hasActivePrompt: false,
    });
    childHarness.bridge.spawnStandaloneSession.mockResolvedValueOnce({
      sessionId: childSessionId,
      workspaceCwd: root.canonicalRoot,
      attached: false,
      sourceType: 'standalone',
      sourcePersisted: true,
      parentSessionPersisted: true,
      modelApplied: false,
    });
    await expect(
      childHarness.service.createChildWithInitialPrompt(
        {
          sessionId: childSessionId,
          parentSessionId: sessionId,
          promptId: 'prompt-child',
          modelServiceId: 'missing-model',
          sourceType: 'default',
          sourceId: 'scheduled_task_run:task-1',
        },
        'child task',
      ),
    ).rejects.toMatchObject({
      code: 'model_selection_failed',
      sessionId: childSessionId,
    });

    expect(sequences).toEqual([
      ['killSession', 'removeSession', 'discardEmptyConversationDirectory'],
      ['killSession', 'removeSession', 'discardEmptyConversationDirectory'],
    ]);
  });

  // 【補足】spawn 時に指定モデルを適用できなかった（modelApplied: false）場合、通常の作成では失敗にせず、
  // 応答の modelApplied: false としてクライアントに伝えることを確認。
  it('surfaces a failed spawn-time model apply as modelApplied false', async () => {
    mockDurableStandalone();
    const harness = createHarness();
    harness.bridge.spawnStandaloneSession.mockResolvedValueOnce({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      attached: false,
      sourceType: 'standalone',
      sourcePersisted: true,
      modelApplied: false,
    });

    const created = await harness.service.create({
      sessionId,
      modelServiceId: 'qwen3.8-max(USE_OPENAI)',
    });

    expect(created.session).toMatchObject({ modelApplied: false });
  });

  // 【補足】作成応答の送信前に HTTP クライアントが切断した場合の後始末（cleanupDisconnectedCreate）。
  // 途中で runtime が隔離（ロールオーバー）されていても、作成時の runtime（origin）のブリッジから
  // 応答用クライアントを detach できることを確認。現在の runtime を引き直すと別ブリッジを触ってしまうため。
  it('detaches a create response client from its origin runtime after rollover', async () => {
    mockDurableStandalone();
    const harness = createHarness();
    harness.bridge.spawnStandaloneSession.mockResolvedValueOnce({
      sessionId,
      clientId: 'response-client',
      workspaceCwd: root.canonicalRoot,
      attached: false,
      sourceType: 'standalone',
      sourcePersisted: true,
    });

    const created = await harness.service.create({ sessionId });
    await harness.quarantineRuntime(harness.runtime);
    await harness.service.cleanupDisconnectedCreate(created);

    expect(harness.bridge.detachClient).toHaveBeenCalledWith(
      sessionId,
      'response-client',
    );
  });

  // 【補足】detach が一時的に失敗しても作成元の情報を保持しておき、2 回目の後始末で成功できることを確認。
  it('retains the create origin when response cleanup must be retried', async () => {
    mockDurableStandalone();
    const harness = createHarness();
    harness.bridge.spawnStandaloneSession.mockResolvedValueOnce({
      sessionId,
      clientId: 'response-client',
      workspaceCwd: root.canonicalRoot,
      attached: false,
      sourceType: 'standalone',
      sourcePersisted: true,
    });
    harness.bridge.detachClient.mockRejectedValueOnce(new Error('transient'));

    const created = await harness.service.create({ sessionId });
    await expect(
      harness.service.cleanupDisconnectedCreate(created),
    ).rejects.toThrow('transient');
    await expect(
      harness.service.cleanupDisconnectedCreate(created),
    ).resolves.toBeUndefined();

    expect(harness.bridge.detachClient).toHaveBeenCalledTimes(2);
  });

  // 【補足】変更系操作の前には削除ジャーナルを走査（sweep）して中断された削除を回復する。
  // 走査が一時エラー（EIO）で失敗したら操作も失敗するが、次回の操作で走査を再試行し成功することを確認。
  // 失敗を「走査済み」と記憶してしまうと、未回復の削除が残ったまま操作が進んでしまう。
  it('retries deletion reconciliation after a transient sweep failure', async () => {
    mockActiveStandalone();
    const harness = createHarness();
    harness.deletionJournal.listSessionIds
      .mockRejectedValueOnce(
        Object.assign(new Error('transient'), { code: 'EIO' }),
      )
      .mockResolvedValueOnce([]);
    harness.bridge.getSessionSummary.mockReturnValue({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      sourceType: 'standalone',
      clientCount: 1,
      hasActivePrompt: false,
    });

    await expect(
      harness.service.rename(sessionId, 'First attempt'),
    ).rejects.toMatchObject({ code: 'EIO' });
    await expect(
      harness.service.rename(sessionId, 'Second attempt'),
    ).resolves.toEqual({ sessionId, displayName: 'Second attempt' });

    expect(harness.deletionJournal.listSessionIds).toHaveBeenCalledTimes(2);
    expect(harness.bridge.updateSessionMetadata).toHaveBeenCalledOnce();
  });

  // 【補足】走査に成功しても結果をキャッシュせず、操作のたびに走査することを確認（別プロセスが新たに削除を始めうるため）。
  it('repeats deletion reconciliation after a successful sweep', async () => {
    mockActiveStandalone();
    const harness = createHarness();
    harness.bridge.getSessionSummary.mockReturnValue({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      sourceType: 'standalone',
      clientCount: 1,
      hasActivePrompt: false,
    });

    await harness.service.rename(sessionId, 'First name');
    await harness.service.rename(sessionId, 'Second name');

    expect(harness.deletionJournal.listSessionIds).toHaveBeenCalledTimes(2);
  });

  // 【補足】読み取り専用の get() でも、その ID の削除ジャーナルが存在する（削除途中）なら、
  // 中途半端な状態を見せずに retryable な conflict を返すことを確認。読み取りでは回復処理（journal.read）は行わない。
  it('fails read-only exact lookup closed while deletion is journaled', async () => {
    mockActiveStandalone();
    vi.spyOn(SessionService.prototype, 'getSessionListItem').mockResolvedValue({
      sessionId,
      cwd: root.canonicalRoot,
      startTime: '2026-08-24T00:00:00.000Z',
      mtime: Date.parse('2026-08-24T00:00:00.000Z'),
      filePath: '/runtime/chats/session.jsonl',
      messageCount: 1,
      prompt: 'hello',
    });
    const harness = createHarness();
    harness.deletionJournal.hasRecord.mockResolvedValueOnce(true);

    await expect(harness.service.get(sessionId)).rejects.toMatchObject({
      code: 'standalone_session_conflict',
      retryable: true,
    });

    expect(harness.deletionJournal.read).not.toHaveBeenCalled();
  });

  // 【補足】ライブ（ブリッジ上で稼働中）のセッションの改名は、ファイルを直接書かずブリッジの
  // updateSessionMetadata 経由で行い、操作したクライアント ID も伝えることを確認。
  it('renames a verified live standalone through the bridge', async () => {
    mockActiveStandalone();
    const harness = createHarness();
    harness.bridge.getSessionSummary.mockReturnValue({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      sourceType: 'standalone',
      clientCount: 1,
      hasActivePrompt: false,
    });

    await expect(
      harness.service.rename(sessionId, 'Named session', 'client-1'),
    ).resolves.toEqual({ sessionId, displayName: 'Named session' });

    expect(harness.bridge.updateSessionMetadata).toHaveBeenCalledWith(
      sessionId,
      { displayName: 'Named session' },
      { clientId: 'client-1' },
    );
  });

  // 【補足】ライブでない（コールドな）セッションの改名は、書き込みリースを取得したうえで
  // renameSessionForLifecycle（保存内容が変わっていないか・まだ変更してよいかを確認するコールバック付き）で行うことを確認。
  // 通常の renameSession は使わない（排他なしで書くと ACP 子プロセスの書き込みと競合するため）。
  it('renames a cold standalone through the fenced lifecycle primitive', async () => {
    mockActiveStandalone();
    const harness = createHarness();
    const lease = mockWriterLease();
    const rename = vi
      .spyOn(SessionService.prototype, 'renameSessionForLifecycle')
      .mockImplementation(async (_id, _title, _source, _location, options) => {
        await options?.assertStorageUnchanged?.();
        options?.assertCanMutate?.();
        return true;
      });
    const ordinaryRename = vi.spyOn(SessionService.prototype, 'renameSession');

    await expect(
      harness.service.rename(sessionId, 'Named session'),
    ).resolves.toEqual({ sessionId, displayName: 'Named session' });

    expect(rename).toHaveBeenCalledWith(
      sessionId,
      'Named session',
      'manual',
      'active',
      expect.objectContaining({
        assertStorageUnchanged: expect.any(Function),
        assertCanMutate: expect.any(Function),
      }),
    );
    expect(lease.assertOwnedAndUnchanged).toHaveBeenCalledOnce();
    expect(ordinaryRename).not.toHaveBeenCalled();
    // Parent-side lifecycle acquisitions on the Conversations runtime use the
    // hardened local reclaim policy shared with the ACP writer they fence.
    // 日本語
    // Conversations runtime 上で親プロセス側が行うライフサイクル用のリース取得は、それが排他する ACP 書き込み側と
    // 共通の強化されたローカル回収ポリシー（reclaim/takeover policy）を使う。
    expect(
      vi.mocked(SessionService.prototype.acquireSessionWriterLease).mock
        .calls[0]?.[1],
    ).toEqual({
      processKind: 'daemon',
      reclaimPolicy: 'local',
      takeoverPolicy: 'certified',
    });
  });

  // 【補足】空文字・空白のみ・改行入り・257 文字以上の表示名は、runtime に触る前に invalid_request で弾くことを確認。
  it.each(['', '   ', 'bad\nname', 'x'.repeat(257)])(
    'rejects an invalid standalone display name before runtime work',
    async (displayName) => {
      const harness = createHarness();

      await expect(
        harness.service.rename(sessionId, displayName),
      ).rejects.toMatchObject({ code: 'invalid_request' });
      expect(harness.ensureRuntime).not.toHaveBeenCalled();
    },
  );

  // 【補足】アーカイブ/アーカイブ解除がリース付きで実行され、core の archiveSessions / unarchiveSessions に
  // assertCanMutate・assertCleanupOwned コールバックを渡し、後者がリースの所有確認に繋がっていること、
  // 最後にリースを解放することを確認。core 結果の resolvedConflicts は応答から除かれる。
  it('archives and unarchives only top-level standalone transcripts', async () => {
    const archiveHarness = createHarness();
    mockActiveStandalone();
    const archiveLease = mockWriterLease();
    const archive = vi
      .spyOn(SessionService.prototype, 'archiveSessions')
      .mockResolvedValue({
        archived: [sessionId],
        alreadyArchived: [],
        resolvedConflicts: [],
        notFound: [],
        errors: [],
      });

    await expect(archiveHarness.service.archive([sessionId])).resolves.toEqual({
      archived: [sessionId],
      alreadyArchived: [],
      notFound: [],
      errors: [],
    });
    const archiveOptions = archive.mock.calls[0]?.[1];
    expect(archiveOptions).toEqual(
      expect.objectContaining({
        assertCanMutate: expect.any(Function),
        assertCleanupOwned: expect.any(Function),
      }),
    );
    archiveOptions?.assertCleanupOwned?.();
    expect(archiveLease.assertCleanupOwned).toHaveBeenCalledOnce();
    expect(archiveLease.release).toHaveBeenCalledOnce();

    vi.restoreAllMocks();
    const unarchiveHarness = createHarness();
    mockArchivedStandalone();
    const unarchiveLease = mockWriterLease();
    const unarchive = vi
      .spyOn(SessionService.prototype, 'unarchiveSessions')
      .mockResolvedValue({
        unarchived: [sessionId],
        alreadyActive: [],
        resolvedConflicts: [],
        notFound: [],
        errors: [],
      });

    await expect(
      unarchiveHarness.service.unarchive([sessionId]),
    ).resolves.toEqual({
      unarchived: [sessionId],
      alreadyActive: [],
      notFound: [],
      errors: [],
    });
    const unarchiveOptions = unarchive.mock.calls[0]?.[1];
    expect(unarchiveOptions).toEqual(
      expect.objectContaining({
        assertCanMutate: expect.any(Function),
        assertCleanupOwned: expect.any(Function),
      }),
    );
    unarchiveOptions?.assertCleanupOwned?.();
    expect(unarchiveLease.assertCleanupOwned).toHaveBeenCalledOnce();
    expect(unarchiveLease.release).toHaveBeenCalledOnce();
  });

  // 【補足】予期しない例外は「競合（conflict）」ではなく standalone_session_operation_failed としてセッション単位の errors に入ることを確認。
  // 競合と誤報するとクライアントが無意味な再試行をしてしまう。
  it('does not misreport an unexpected batch failure as a session conflict', async () => {
    mockActiveStandalone();
    const harness = createHarness();
    mockWriterLease();
    vi.spyOn(SessionService.prototype, 'archiveSessions').mockRejectedValue(
      new Error('storage unavailable'),
    );

    await expect(harness.service.archive([sessionId])).resolves.toMatchObject({
      archived: [],
      errors: [
        {
          sessionId,
          code: 'standalone_session_operation_failed',
        },
      ],
    });
  });

  // 【補足】ファイルの移動自体は成功したが後処理でリースを失った（SessionWriterLostError）場合でも、
  // 実際の場所が archived に変わっているので、一覧キャッシュと catalog を無効化することを確認。
  // getSessionLocation を active → active → archived と変化させて「移動後」を再現している。
  it('invalidates the catalog when archive cleanup fails after the move', async () => {
    mockActiveStandalone();
    const harness = createHarness();
    mockWriterLease();
    vi.mocked(SessionService.prototype.getSessionLocation)
      .mockResolvedValueOnce('active')
      .mockResolvedValueOnce('active')
      .mockResolvedValue('archived');
    vi.spyOn(SessionService.prototype, 'archiveSessions').mockResolvedValue({
      archived: [],
      alreadyArchived: [],
      resolvedConflicts: [],
      notFound: [],
      errors: [{ sessionId, error: new SessionWriterLostError() }],
    });

    await expect(harness.service.archive([sessionId])).resolves.toMatchObject({
      archived: [],
      errors: [
        {
          sessionId,
          code: 'session_writer_lost',
        },
      ],
    });

    expect(harness.bridge.markSessionCatalogChanged).toHaveBeenCalledOnce();
    expect(harness.invalidateSessionListCache).toHaveBeenCalledWith(
      harness.runtime,
    );
  });

  // 【補足】上のテストのアーカイブ解除版（archived → active への移動後に後処理が失敗）。
  it('invalidates the catalog when unarchive cleanup fails after the move', async () => {
    mockArchivedStandalone();
    const harness = createHarness();
    mockWriterLease();
    vi.mocked(SessionService.prototype.getSessionLocation)
      .mockResolvedValueOnce('archived')
      .mockResolvedValueOnce('archived')
      .mockResolvedValue('active');
    vi.spyOn(SessionService.prototype, 'unarchiveSessions').mockResolvedValue({
      unarchived: [],
      alreadyActive: [],
      resolvedConflicts: [],
      notFound: [],
      errors: [{ sessionId, error: new SessionWriterLostError() }],
    });

    await expect(harness.service.unarchive([sessionId])).resolves.toMatchObject(
      {
        unarchived: [],
        errors: [
          {
            sessionId,
            code: 'session_writer_lost',
          },
        ],
      },
    );

    expect(harness.bridge.markSessionCatalogChanged).toHaveBeenCalledOnce();
    expect(harness.invalidateSessionListCache).toHaveBeenCalledWith(
      harness.runtime,
    );
  });

  // 【補足】削除の正常系の全手順を確認する。手順:
  //   1. ジャーナルに prepared を書く（クラッシュしても回復できるように）
  //   2. 作業ディレクトリを *.deleting へ退避（stage）し、ジャーナルに staged を書く
  //   3. トランスクリプトを削除（ここが「コミット点」。以後は削除完了扱い）
  //   4. 付随状態の後片付け → 退避ディレクトリ削除 → 添付ファイル削除 → ジャーナル消去 → リース解放
  it('journals, stages, commits, and cleans a standalone deletion', async () => {
    mockActiveStandalone();
    const harness = createHarness();
    const lease = mockWriterLease();
    vi.spyOn(
      SessionService.prototype,
      'removeSessionTranscriptForLifecycle',
    ).mockResolvedValue(true);
    const cleanupRemovedState = vi
      .spyOn(SessionService.prototype, 'cleanupRemovedSessionStateForLifecycle')
      .mockResolvedValue();

    await expect(harness.service.delete([sessionId])).resolves.toEqual({
      removed: [sessionId],
      notFound: [],
      errors: [],
      fileCleanupPending: [],
    });

    expect(harness.deletionJournal.writePrepared).toHaveBeenCalledOnce();
    expect(harness.stageStandaloneDirectory).toHaveBeenCalledWith(
      sessionId,
      identity,
    );
    expect(harness.deletionJournal.writeStaged).toHaveBeenCalledOnce();
    expect(harness.removeStagedStandaloneDirectory).toHaveBeenCalledWith(
      sessionId,
      identity,
    );
    expect(harness.bridge.deleteSessionAttachments).toHaveBeenCalledWith(
      sessionId,
      { assertCanCommit: expect.any(Function) },
    );
    expect(harness.deletionJournal.clear).toHaveBeenCalledOnce();
    const cleanupOptions = cleanupRemovedState.mock.calls[0]?.[1];
    expect(cleanupOptions).toEqual({
      assertCanMutate: expect.any(Function),
      assertCleanupOwned: expect.any(Function),
    });
    cleanupOptions?.assertCleanupOwned?.();
    expect(lease.assertCleanupOwned).toHaveBeenCalledOnce();
    expect(lease.release).toHaveBeenCalledOnce();
  });

  // 【補足】同じ ID を別 runtime（別ワークスペース）が使っている場合、ジャーナルを書く前に conflict で止まることを確認。
  it('does not begin deletion while another runtime owns the id', async () => {
    mockActiveStandalone();
    const harness = createHarness();
    harness.hasForeignSessionOwner.mockResolvedValueOnce(true);

    await expect(harness.service.delete([sessionId])).resolves.toMatchObject({
      removed: [],
      errors: [
        {
          sessionId,
          code: 'standalone_session_conflict',
        },
      ],
    });

    expect(harness.deletionJournal.writePrepared).not.toHaveBeenCalled();
    expect(harness.bridge.killSession).not.toHaveBeenCalled();
  });

  // 【補足】コミット後の後片付けが失敗しても削除自体は成功（removed）として報告し、fileCleanupPending に載せ、
  // ジャーナルを消さずに残す（次回の走査で後片付けを再試行するための証拠）ことを確認。
  it('retains deletion evidence when post-commit cleanup fails', async () => {
    mockActiveStandalone();
    const harness = createHarness();
    mockWriterLease();
    vi.spyOn(
      SessionService.prototype,
      'removeSessionTranscriptForLifecycle',
    ).mockResolvedValue(true);
    vi.spyOn(
      SessionService.prototype,
      'cleanupRemovedSessionStateForLifecycle',
    ).mockRejectedValue(new Error('sidecar I/O failed'));

    await expect(harness.service.delete([sessionId])).resolves.toEqual({
      removed: [sessionId],
      notFound: [],
      errors: [],
      fileCleanupPending: [sessionId],
    });

    expect(harness.deletionJournal.clear).not.toHaveBeenCalled();
    expect(harness.removeStagedStandaloneDirectory).toHaveBeenCalledOnce();
  });

  // 【補足】後片付け中に書き込みリースを失った（別プロセスが所有者になった可能性）場合は、
  // 添付削除・ディレクトリ削除などの破壊的処理を止め、ジャーナルを残すことを確認。
  it('stops destructive cleanup when deletion loses writer ownership', async () => {
    mockActiveStandalone();
    const harness = createHarness();
    mockWriterLease();
    vi.spyOn(
      SessionService.prototype,
      'removeSessionTranscriptForLifecycle',
    ).mockResolvedValue(true);
    vi.spyOn(
      SessionService.prototype,
      'cleanupRemovedSessionStateForLifecycle',
    ).mockRejectedValue(new SessionWriterLostError());

    await expect(harness.service.delete([sessionId])).resolves.toEqual({
      removed: [sessionId],
      notFound: [],
      errors: [],
      fileCleanupPending: [sessionId],
    });

    expect(harness.bridge.deleteSessionAttachments).not.toHaveBeenCalled();
    expect(harness.removeStagedStandaloneDirectory).not.toHaveBeenCalled();
    expect(harness.deletionJournal.clear).not.toHaveBeenCalled();
  });

  // 【補足】上と同様に、runtime の所有権を失った場合も破壊的な後片付けを止めることを確認。
  it('stops destructive cleanup when deletion loses runtime ownership', async () => {
    mockActiveStandalone();
    const harness = createHarness();
    mockWriterLease();
    vi.spyOn(
      SessionService.prototype,
      'removeSessionTranscriptForLifecycle',
    ).mockResolvedValue(true);
    vi.spyOn(
      SessionService.prototype,
      'cleanupRemovedSessionStateForLifecycle',
    ).mockRejectedValue(
      new ConversationRuntimeOwnershipError(
        'conversation_runtime_unavailable',
        true,
      ),
    );

    await expect(harness.service.delete([sessionId])).resolves.toEqual({
      removed: [sessionId],
      notFound: [],
      errors: [],
      fileCleanupPending: [sessionId],
    });

    expect(harness.bridge.deleteSessionAttachments).not.toHaveBeenCalled();
    expect(harness.removeStagedStandaloneDirectory).not.toHaveBeenCalled();
    expect(harness.deletionJournal.clear).not.toHaveBeenCalled();
  });

  // 【補足】添付ファイルの削除が失敗したらジャーナルを残し fileCleanupPending にすることを確認。
  it('retains deletion evidence when attachment cleanup fails', async () => {
    mockActiveStandalone();
    const harness = createHarness();
    mockWriterLease();
    vi.spyOn(
      SessionService.prototype,
      'removeSessionTranscriptForLifecycle',
    ).mockResolvedValue(true);
    vi.spyOn(
      SessionService.prototype,
      'cleanupRemovedSessionStateForLifecycle',
    ).mockResolvedValue();
    harness.bridge.deleteSessionAttachments.mockRejectedValueOnce(
      new Error('attachment I/O failed'),
    );

    await expect(harness.service.delete([sessionId])).resolves.toEqual({
      removed: [sessionId],
      notFound: [],
      errors: [],
      fileCleanupPending: [sessionId],
    });

    expect(harness.deletionJournal.clear).not.toHaveBeenCalled();
  });

  // 【補足】リース解放が「解放はしたがディスクへの永続化が未確認（durability pending）」で失敗したケース。
  // 1 回目の削除は pending で終わり、2 回目（回復）の前に保留中のリースの解放を再試行して完了させてから
  // ジャーナル回復を行うことを確認（release の呼び出し回数 4 回 = 失敗 2 回 + 再試行成功 + 回復時の解放）。
  it('retries a durability-pending lease before exact deletion recovery', async () => {
    mockActiveStandalone();
    const harness = createHarness();
    const lease = mockWriterLease();
    lease.release
      .mockImplementationOnce(async () => {
        lease.isReleased = true;
        lease.isReleaseDurabilityPending = true;
        throw new Error('release I/O failed');
      })
      .mockRejectedValueOnce(new Error('release I/O failed'))
      .mockImplementation(async () => {
        lease.isReleaseDurabilityPending = false;
      });
    vi.spyOn(
      SessionService.prototype,
      'removeSessionTranscriptForLifecycle',
    ).mockResolvedValue(true);
    vi.spyOn(
      SessionService.prototype,
      'cleanupRemovedSessionStateForLifecycle',
    ).mockResolvedValue();

    await expect(harness.service.delete([sessionId])).resolves.toEqual({
      removed: [sessionId],
      notFound: [],
      errors: [],
      fileCleanupPending: [sessionId],
    });
    expect(harness.deletionJournal.clear).not.toHaveBeenCalled();

    vi.mocked(
      SessionService.prototype.findSessionIdIgnoringCase,
    ).mockResolvedValue(undefined);
    harness.deletionJournal.read.mockResolvedValueOnce(
      deletionEntry() as never,
    );
    harness.inspectStandaloneDeletionPaths.mockResolvedValueOnce({
      status: 'absent',
    });

    await expect(harness.service.delete([sessionId])).resolves.toEqual({
      removed: [sessionId],
      notFound: [],
      errors: [],
      fileCleanupPending: [],
    });

    expect(lease.release).toHaveBeenCalledTimes(4);
    expect(harness.deletionJournal.clear).toHaveBeenCalledOnce();
  });

  // 【補足】解放時にリース喪失（SessionWriterLostError）となったリースは「解放待ち」として保留（park）しないことを確認。
  // 保留すると次の回復処理がそのリースの解放完了を待ち続けてしまう。回復時は新しいリースを取得する。
  it('does not park a lost lease before exact deletion recovery', async () => {
    mockActiveStandalone();
    const harness = createHarness();
    const lostLease = mockWriterLease();
    lostLease.release.mockRejectedValue(new SessionWriterLostError());
    const nextLease = {
      assertOwnedAndUnchanged: vi.fn(async () => undefined),
      assertCleanupOwned: vi.fn(),
      release: vi.fn(async () => undefined),
      isReleased: false,
      isReleaseDurabilityPending: false,
    };
    vi.mocked(SessionService.prototype.acquireSessionWriterLease)
      .mockResolvedValueOnce(lostLease as never)
      .mockResolvedValueOnce(nextLease as never);
    vi.spyOn(
      SessionService.prototype,
      'removeSessionTranscriptForLifecycle',
    ).mockResolvedValue(true);
    vi.spyOn(
      SessionService.prototype,
      'cleanupRemovedSessionStateForLifecycle',
    ).mockResolvedValue();

    await expect(harness.service.delete([sessionId])).resolves.toEqual({
      removed: [sessionId],
      notFound: [],
      errors: [],
      fileCleanupPending: [sessionId],
    });

    vi.mocked(
      SessionService.prototype.findSessionIdIgnoringCase,
    ).mockResolvedValue(undefined);
    harness.deletionJournal.read.mockResolvedValueOnce(
      deletionEntry() as never,
    );
    harness.inspectStandaloneDeletionPaths.mockResolvedValueOnce({
      status: 'absent',
    });

    await expect(harness.service.delete([sessionId])).resolves.toEqual({
      removed: [sessionId],
      notFound: [],
      errors: [],
      fileCleanupPending: [],
    });

    expect(
      SessionService.prototype.acquireSessionWriterLease,
    ).toHaveBeenCalledTimes(2);
    expect(nextLease.release).toHaveBeenCalledOnce();
    expect(harness.deletionJournal.clear).toHaveBeenCalledOnce();
  });

  // 【補足】一度は永続化待ちで保留されたリースが、再試行時に喪失と判明した場合は保留から追い出し（evict）、
  // 新しいリースで回復を進めることを確認。
  it('evicts a parked lost lease before exact deletion recovery', async () => {
    mockActiveStandalone();
    const harness = createHarness();
    const lostLease = mockWriterLease();
    lostLease.release
      .mockImplementationOnce(async () => {
        lostLease.isReleased = true;
        lostLease.isReleaseDurabilityPending = true;
        throw new Error('release I/O failed');
      })
      .mockRejectedValueOnce(new Error('release I/O failed'))
      .mockRejectedValueOnce(new SessionWriterLostError());
    const nextLease = {
      assertOwnedAndUnchanged: vi.fn(async () => undefined),
      assertCleanupOwned: vi.fn(),
      release: vi.fn(async () => undefined),
      isReleased: false,
      isReleaseDurabilityPending: false,
    };
    vi.mocked(SessionService.prototype.acquireSessionWriterLease)
      .mockResolvedValueOnce(lostLease as never)
      .mockResolvedValueOnce(nextLease as never);
    vi.spyOn(
      SessionService.prototype,
      'removeSessionTranscriptForLifecycle',
    ).mockResolvedValue(true);
    vi.spyOn(
      SessionService.prototype,
      'cleanupRemovedSessionStateForLifecycle',
    ).mockResolvedValue();

    await expect(harness.service.delete([sessionId])).resolves.toEqual({
      removed: [sessionId],
      notFound: [],
      errors: [],
      fileCleanupPending: [sessionId],
    });

    vi.mocked(
      SessionService.prototype.findSessionIdIgnoringCase,
    ).mockResolvedValue(undefined);
    harness.deletionJournal.read.mockResolvedValueOnce(
      deletionEntry() as never,
    );
    harness.inspectStandaloneDeletionPaths.mockResolvedValueOnce({
      status: 'absent',
    });

    await expect(harness.service.delete([sessionId])).resolves.toEqual({
      removed: [sessionId],
      notFound: [],
      errors: [],
      fileCleanupPending: [],
    });

    expect(lostLease.release).toHaveBeenCalledTimes(3);
    expect(
      SessionService.prototype.acquireSessionWriterLease,
    ).toHaveBeenCalledTimes(2);
    expect(nextLease.release).toHaveBeenCalledOnce();
    expect(harness.deletionJournal.clear).toHaveBeenCalledOnce();
  });

  // 【補足】回復処理: ジャーナルに staged があるがトランスクリプトがまだ残っている = コミット前に中断した削除。
  // この場合は削除を取り消し、*.deleting を元の名前に戻してジャーナルを消す。
  // セッションは存在し続けるので、同じ ID の create は conflict になる。
  it('rolls back a staged directory when recovery finds the transcript intact', async () => {
    mockActiveStandalone();
    const harness = createHarness();
    mockWriterLease();
    harness.deletionJournal.read.mockResolvedValueOnce(
      deletionEntry() as never,
    );
    harness.inspectStandaloneDeletionPaths.mockResolvedValueOnce({
      status: 'staged',
      identity: {
        ...identity,
        name: `${identity.name}.deleting`,
        canonicalPath: `${identity.canonicalPath}.deleting`,
      },
    });

    await expect(harness.service.create({ sessionId })).rejects.toMatchObject({
      code: 'standalone_session_conflict',
    });

    expect(harness.restoreStagedStandaloneDirectory).toHaveBeenCalledWith(
      sessionId,
      identity,
    );
    expect(harness.deletionJournal.clear).toHaveBeenCalledWith(sessionId, root);
  });

  // 【補足】回復処理: トランスクリプトが既に無い = コミット後に中断した削除。残りの後片付け
  // （退避ディレクトリ削除・状態の後片付け・添付削除・ジャーナル消去）を最後まで実行することを確認。
  it('finishes staged cleanup when recovery finds the transcript committed', async () => {
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(undefined);
    const cleanup = vi
      .spyOn(SessionService.prototype, 'cleanupRemovedSessionStateForLifecycle')
      .mockResolvedValue();
    const harness = createHarness();
    mockWriterLease();
    harness.deletionJournal.read.mockResolvedValueOnce(
      deletionEntry() as never,
    );
    harness.inspectStandaloneDeletionPaths.mockResolvedValueOnce({
      status: 'staged',
      identity: {
        ...identity,
        name: `${identity.name}.deleting`,
        canonicalPath: `${identity.canonicalPath}.deleting`,
      },
    });

    await expect(harness.service.delete([sessionId])).resolves.toEqual({
      removed: [sessionId],
      notFound: [],
      errors: [],
      fileCleanupPending: [],
    });

    expect(harness.removeStagedStandaloneDirectory).toHaveBeenCalledWith(
      sessionId,
      identity,
    );
    expect(cleanup).toHaveBeenCalledWith(
      sessionId,
      expect.objectContaining({ assertCanMutate: expect.any(Function) }),
    );
    expect(harness.bridge.deleteSessionAttachments).toHaveBeenCalledWith(
      sessionId,
      { assertCanCommit: expect.any(Function) },
    );
    expect(harness.deletionJournal.clear).toHaveBeenCalledWith(sessionId, root);
  });

  // 【補足】ID 検索では見つからない（メタデータが読めない等）が、物理ファイルは active にある場合、
  // 回復処理がそのトランスクリプトを保存内容不変の確認付きで削除してから完了することを確認。
  it('deletes an unreadable transcript before completing journal recovery', async () => {
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(undefined);
    const harness = createHarness();
    const lease = mockWriterLease();
    vi.spyOn(
      SessionService.prototype,
      'getSessionTranscriptLocationForLifecycle',
    )
      .mockResolvedValueOnce('active')
      .mockResolvedValue(undefined);
    const remove = vi
      .spyOn(SessionService.prototype, 'removeSessionTranscriptForLifecycle')
      .mockImplementation(async (_id, _location, _parent, options) => {
        await options?.assertStorageUnchanged?.();
        options?.assertCanMutate?.();
        return true;
      });
    harness.deletionJournal.read.mockResolvedValueOnce(
      deletionEntry() as never,
    );
    harness.inspectStandaloneDeletionPaths.mockResolvedValueOnce({
      status: 'staged',
      identity: {
        ...identity,
        name: `${identity.name}.deleting`,
        canonicalPath: `${identity.canonicalPath}.deleting`,
      },
    });

    await expect(harness.service.delete([sessionId])).resolves.toEqual({
      removed: [sessionId],
      notFound: [],
      errors: [],
      fileCleanupPending: [],
    });

    expect(remove).toHaveBeenCalledWith(
      sessionId,
      'active',
      deletionEntry().prepared.transcriptParent,
      expect.objectContaining({
        assertStorageUnchanged: expect.any(Function),
        assertCanMutate: expect.any(Function),
      }),
    );
    expect(
      SessionService.prototype.confirmSessionTranscriptDeletionForLifecycle,
    ).toHaveBeenCalledWith('active', deletionEntry().prepared.transcriptParent);
    expect(harness.deletionJournal.clear).toHaveBeenCalledOnce();
    expect(lease.assertOwnedAndUnchanged).toHaveBeenCalledTimes(2);
  });

  // 【補足】旧形式 V1 ジャーナルで、トランスクリプトがまだ物理的に存在する場合は安全側としてロールバックし、
  // トランスクリプトは削除しない（結果は notFound 扱い）ことを確認。
  it('rolls back a legacy V1 journal while the transcript still exists', async () => {
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(undefined);
    const harness = createHarness();
    mockWriterLease();
    const remove = vi
      .spyOn(SessionService.prototype, 'removeSessionTranscriptForLifecycle')
      .mockResolvedValue(true);
    vi.mocked(
      SessionService.prototype.getSessionTranscriptLocationForLifecycle,
    ).mockResolvedValue('active');
    harness.deletionJournal.read.mockResolvedValueOnce(
      legacyDeletionEntry() as never,
    );
    harness.inspectStandaloneDeletionPaths.mockResolvedValueOnce({
      status: 'staged',
      identity: {
        ...identity,
        name: `${identity.name}.deleting`,
        canonicalPath: `${identity.canonicalPath}.deleting`,
      },
    });

    await expect(harness.service.delete([sessionId])).resolves.toEqual({
      removed: [],
      notFound: [sessionId],
      errors: [],
      fileCleanupPending: [],
    });

    expect(harness.restoreStagedStandaloneDirectory).toHaveBeenCalledOnce();
    expect(harness.deletionJournal.clear).toHaveBeenCalledOnce();
    expect(remove).not.toHaveBeenCalled();
  });

  // 【補足】V1 ジャーナルでトランスクリプトが既に見当たらない場合、V1 には親ディレクトリの同一性情報が無く
  // 削除完了か確定できないため、ジャーナルを残し transcript_deletion_outcome_unknown を返すことを確認。
  it('keeps a legacy V1 journal when transcript deletion is already ambiguous', async () => {
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(undefined);
    const harness = createHarness();
    mockWriterLease();
    harness.deletionJournal.read.mockResolvedValueOnce(
      legacyDeletionEntry() as never,
    );
    harness.inspectStandaloneDeletionPaths.mockResolvedValueOnce({
      status: 'staged',
      identity: {
        ...identity,
        name: `${identity.name}.deleting`,
        canonicalPath: `${identity.canonicalPath}.deleting`,
      },
    });

    await expect(harness.service.delete([sessionId])).resolves.toMatchObject({
      removed: [],
      errors: [
        {
          sessionId,
          code: 'transcript_deletion_outcome_unknown',
        },
      ],
    });

    expect(harness.deletionJournal.clear).not.toHaveBeenCalled();
  });

  // 【補足】トランスクリプトが別プロジェクトのもの（foreign_project）と判明した場合、回復を中止
  // （deletion_recovery_compromised）し、何も削除しないことを確認。
  it('fails recovery closed for a foreign physical transcript', async () => {
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(undefined);
    const harness = createHarness();
    mockWriterLease();
    vi.spyOn(
      SessionService.prototype,
      'getSessionTranscriptLocationForLifecycle',
    ).mockRejectedValue(
      new SessionStorageEntryError(sessionId, 'foreign_project'),
    );
    harness.deletionJournal.read.mockResolvedValueOnce(
      deletionEntry() as never,
    );
    harness.inspectStandaloneDeletionPaths.mockResolvedValueOnce({
      status: 'staged',
      identity: {
        ...identity,
        name: `${identity.name}.deleting`,
        canonicalPath: `${identity.canonicalPath}.deleting`,
      },
    });

    await expect(harness.service.delete([sessionId])).resolves.toMatchObject({
      removed: [],
      errors: [{ code: 'deletion_recovery_compromised', sessionId }],
    });

    expect(harness.removeStagedStandaloneDirectory).not.toHaveBeenCalled();
    expect(harness.deletionJournal.clear).not.toHaveBeenCalled();
  });

  // 【補足】回復処理中の後片付け失敗も、通常削除と同様に fileCleanupPending とし、ジャーナルを残すことを確認。
  it('reports committed recovery cleanup failures as file cleanup pending', async () => {
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(undefined);
    vi.spyOn(
      SessionService.prototype,
      'cleanupRemovedSessionStateForLifecycle',
    ).mockRejectedValue(new Error('sidecar I/O failed'));
    const harness = createHarness();
    mockWriterLease();
    harness.deletionJournal.read.mockResolvedValueOnce(
      deletionEntry() as never,
    );
    harness.inspectStandaloneDeletionPaths.mockResolvedValueOnce({
      status: 'staged',
      identity: {
        ...identity,
        name: `${identity.name}.deleting`,
        canonicalPath: `${identity.canonicalPath}.deleting`,
      },
    });

    await expect(harness.service.delete([sessionId])).resolves.toEqual({
      removed: [sessionId],
      notFound: [],
      errors: [],
      fileCleanupPending: [sessionId],
    });

    expect(harness.deletionJournal.clear).not.toHaveBeenCalled();
  });

  // 【補足】回復処理中に書き込みリースを失ったら添付削除を行わず、ジャーナルを残すことを確認。
  it('stops attachment cleanup when recovery loses writer ownership', async () => {
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(undefined);
    vi.spyOn(
      SessionService.prototype,
      'cleanupRemovedSessionStateForLifecycle',
    ).mockRejectedValue(new SessionWriterLostError());
    const harness = createHarness();
    mockWriterLease();
    harness.deletionJournal.read.mockResolvedValueOnce(
      deletionEntry() as never,
    );
    harness.inspectStandaloneDeletionPaths.mockResolvedValueOnce({
      status: 'absent',
    });

    await expect(harness.service.delete([sessionId])).resolves.toEqual({
      removed: [sessionId],
      notFound: [],
      errors: [],
      fileCleanupPending: [sessionId],
    });

    expect(harness.bridge.deleteSessionAttachments).not.toHaveBeenCalled();
    expect(harness.deletionJournal.clear).not.toHaveBeenCalled();
  });

  // 【補足】回復処理中に runtime 所有権を失った場合も同様に止まることを確認。
  it('stops attachment cleanup when recovery loses runtime ownership', async () => {
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(undefined);
    vi.spyOn(
      SessionService.prototype,
      'cleanupRemovedSessionStateForLifecycle',
    ).mockRejectedValue(
      new ConversationRuntimeOwnershipError(
        'conversation_runtime_unavailable',
        true,
      ),
    );
    const harness = createHarness();
    mockWriterLease();
    harness.deletionJournal.read.mockResolvedValueOnce(
      deletionEntry() as never,
    );
    harness.inspectStandaloneDeletionPaths.mockResolvedValueOnce({
      status: 'absent',
    });

    await expect(harness.service.delete([sessionId])).resolves.toEqual({
      removed: [sessionId],
      notFound: [],
      errors: [],
      fileCleanupPending: [sessionId],
    });

    expect(harness.bridge.deleteSessionAttachments).not.toHaveBeenCalled();
    expect(harness.deletionJournal.clear).not.toHaveBeenCalled();
  });

  // 【補足】ロールバックでディレクトリを元に戻した後、ルートディレクトリの永続化（fsync）確認に失敗したら
  // ジャーナルを消さない。次回の試行で確認に成功して初めてジャーナルを消すことを確認。
  // 先に消すとクラッシュ時にディレクトリ名の変更が失われ、手がかりも無くなるため。
  it('reconfirms a restored normal directory before clearing recovery evidence', async () => {
    mockActiveStandalone();
    const harness = createHarness();
    mockWriterLease();
    harness.deletionJournal.read
      .mockResolvedValueOnce(deletionEntry() as never)
      .mockResolvedValueOnce(deletionEntry() as never);
    harness.inspectStandaloneDeletionPaths.mockResolvedValue({
      status: 'normal',
      identity,
    });
    harness.confirmStandaloneRootDurability
      .mockRejectedValueOnce(new Error('root fsync failed'))
      .mockResolvedValueOnce(undefined);

    await expect(harness.service.create({ sessionId })).rejects.toMatchObject({
      code: 'working_directory_recovery_failed',
    });
    expect(harness.deletionJournal.clear).not.toHaveBeenCalled();

    await expect(harness.service.create({ sessionId })).rejects.toMatchObject({
      code: 'standalone_session_conflict',
    });
    expect(harness.deletionJournal.clear).toHaveBeenCalledWith(sessionId, root);
  });

  // 【補足】退避ディレクトリが既に無い場合も、ルートの永続化を確認してからジャーナルを消すことを確認。
  // また最後の後片付け呼び出しの assertCleanupOwned がリースの所有確認に繋がっていることも検証する。
  it('reconfirms an absent staged directory before completing cleanup retry', async () => {
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(undefined);
    const cleanupRemovedState = vi
      .spyOn(SessionService.prototype, 'cleanupRemovedSessionStateForLifecycle')
      .mockResolvedValue();
    const harness = createHarness();
    const lease = mockWriterLease();
    harness.deletionJournal.read
      .mockResolvedValueOnce(deletionEntry() as never)
      .mockResolvedValueOnce(deletionEntry() as never);
    harness.inspectStandaloneDeletionPaths.mockResolvedValue({
      status: 'absent',
    });
    harness.confirmStandaloneRootDurability
      .mockRejectedValueOnce(new Error('root fsync failed'))
      .mockResolvedValueOnce(undefined);

    await expect(harness.service.delete([sessionId])).resolves.toEqual({
      removed: [sessionId],
      notFound: [],
      errors: [],
      fileCleanupPending: [sessionId],
    });
    expect(harness.deletionJournal.clear).not.toHaveBeenCalled();

    await expect(harness.service.delete([sessionId])).resolves.toEqual({
      removed: [sessionId],
      notFound: [],
      errors: [],
      fileCleanupPending: [],
    });
    expect(harness.deletionJournal.clear).toHaveBeenCalledWith(sessionId, root);
    const cleanupCalls = cleanupRemovedState.mock.calls;
    const cleanupOptions = cleanupCalls[cleanupCalls.length - 1]?.[1];
    expect(cleanupOptions).toEqual({
      assertCanMutate: expect.any(Function),
      assertCleanupOwned: expect.any(Function),
    });
    cleanupOptions?.assertCleanupOwned?.();
    expect(lease.assertCleanupOwned).toHaveBeenCalledOnce();
  });

  // 【補足】ファイル削除（unlink）後のディレクトリ同期（fsync）が失敗すると、削除がディスクに確定したか不明。
  // この場合は transcript_deletion_outcome_unknown を返し、ジャーナルを残すことを確認。
  it('keeps deletion outcome unknown when transcript directory sync fails after unlink', async () => {
    const find = vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    );
    find
      .mockResolvedValueOnce(sessionId)
      .mockResolvedValueOnce(sessionId)
      .mockResolvedValue(undefined);
    vi.spyOn(SessionService.prototype, 'getSessionLocation').mockResolvedValue(
      'active',
    );
    vi.spyOn(
      SessionService.prototype,
      'readCreationMetadataIfReadable',
    ).mockResolvedValue({ sourceType: 'standalone' });
    vi.spyOn(
      SessionService.prototype,
      'removeSessionTranscriptForLifecycle',
    ).mockRejectedValue(
      new SessionTranscriptDurabilityError({ cause: new Error('EIO') }),
    );
    const harness = createHarness();
    mockWriterLease();

    await expect(harness.service.delete([sessionId])).resolves.toMatchObject({
      removed: [],
      errors: [
        {
          sessionId,
          code: 'transcript_deletion_outcome_unknown',
        },
      ],
      fileCleanupPending: [],
    });

    expect(harness.deletionJournal.clear).not.toHaveBeenCalled();
  });

  // 【補足】ジャーナルに残る ID を別 runtime が使っているなら、パスの検査にも進まず回復を中止することを確認。
  it('fails recovery closed when another runtime owns the journaled id', async () => {
    const harness = createHarness();
    harness.deletionJournal.read.mockResolvedValueOnce(
      deletionEntry() as never,
    );
    harness.hasForeignSessionOwner.mockResolvedValueOnce(true);

    await expect(harness.service.delete([sessionId])).resolves.toMatchObject({
      removed: [],
      errors: [
        {
          sessionId,
          code: 'deletion_recovery_compromised',
        },
      ],
    });

    expect(harness.inspectStandaloneDeletionPaths).not.toHaveBeenCalled();
    expect(harness.deletionJournal.clear).not.toHaveBeenCalled();
  });

  // 【補足】通常名と *.deleting が両方ある等、ディレクトリの状態が矛盾（compromised）していたら、
  // 何も復元せず再試行不可（retryable: false）のエラーにすることを確認。
  it('fails closed when deletion recovery sees conflicting directory paths', async () => {
    mockActiveStandalone();
    const harness = createHarness();
    harness.deletionJournal.read.mockResolvedValueOnce(
      deletionEntry() as never,
    );
    harness.inspectStandaloneDeletionPaths.mockResolvedValueOnce({
      status: 'compromised',
    });

    await expect(harness.service.create({ sessionId })).rejects.toMatchObject({
      code: 'deletion_recovery_compromised',
      retryable: false,
    });

    expect(harness.restoreStagedStandaloneDirectory).not.toHaveBeenCalled();
    expect(harness.deletionJournal.clear).not.toHaveBeenCalled();
  });

  // 【補足】トランスクリプト削除がコミット前に失敗したら、退避したディレクトリを元に戻しジャーナルを消して
  // transcript_deletion_failed を返すことを確認（中途半端な削除状態を残さない）。
  it('restores staged state when transcript deletion fails before commit', async () => {
    mockActiveStandalone();
    const harness = createHarness();
    mockWriterLease();
    vi.mocked(
      SessionService.prototype.getSessionTranscriptLocationForLifecycle,
    ).mockResolvedValue('active');
    vi.spyOn(
      SessionService.prototype,
      'removeSessionTranscriptForLifecycle',
    ).mockRejectedValue(new Error('unlink failed'));
    harness.inspectStandaloneDeletionPaths
      .mockResolvedValueOnce({ status: 'normal', identity })
      .mockResolvedValueOnce({
        status: 'staged',
        identity: {
          ...identity,
          name: `${identity.name}.deleting`,
          canonicalPath: `${identity.canonicalPath}.deleting`,
        },
      });

    await expect(harness.service.delete([sessionId])).resolves.toMatchObject({
      removed: [],
      errors: [
        {
          sessionId,
          code: 'transcript_deletion_failed',
        },
      ],
    });

    expect(harness.restoreStagedStandaloneDirectory).toHaveBeenCalledWith(
      sessionId,
      identity,
    );
    expect(harness.deletionJournal.clear).toHaveBeenCalledWith(sessionId, root);
  });

  // 【補足】子セッション（深さ 1）の作成。まず親をトップレベルとして作成し、その後 createChildWithInitialPrompt で
  // 子を作る。spawn には親 ID をディスク上の綴り（storageParentSessionId = 大文字）で渡し、
  // 親子関係が永続化され（parentSessionPersisted）、子に最初のプロンプトが送られることを確認。
  it('creates a depth-1 child with explicit standalone source and durable parent lineage', async () => {
    const childSessionId = '22222222-2222-4222-8222-222222222222';
    const storageParentSessionId = sessionId.toUpperCase();
    vi.spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(sessionId)
      .mockResolvedValueOnce(storageParentSessionId)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValue(childSessionId);
    vi.spyOn(SessionService.prototype, 'getSessionLocation').mockResolvedValue(
      'active',
    );
    vi.spyOn(SessionService.prototype, 'readCreationMetadataIfReadable')
      .mockResolvedValueOnce({ sourceType: 'standalone' })
      .mockResolvedValueOnce({ sourceType: 'standalone' })
      .mockResolvedValue({
        sourceType: 'standalone',
        parentSessionId: storageParentSessionId,
      });
    const harness = createHarness();

    await harness.service.createWithInitialPrompt({ sessionId }, 'parent task');
    harness.bridge.getSessionSummary.mockReturnValue({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      createdAt: '2026-08-24T00:00:00.000Z',
      sourceType: 'standalone',
      clientCount: 0,
      hasActivePrompt: false,
    });
    harness.bridge.spawnStandaloneSession.mockResolvedValueOnce({
      sessionId: childSessionId,
      workspaceCwd: root.canonicalRoot,
      attached: false,
      sourceType: 'standalone',
      sourcePersisted: true,
      parentSessionPersisted: true,
    });

    const child = await harness.service.createChildWithInitialPrompt(
      {
        sessionId: childSessionId,
        parentSessionId: sessionId,
        promptId: 'prompt-child',
      },
      'child task',
    );

    expect(harness.bridge.spawnStandaloneSession).toHaveBeenLastCalledWith({
      workspaceCwd: root.canonicalRoot,
      sessionId: childSessionId,
      parentSessionId: storageParentSessionId,
    });
    expect(child).toMatchObject({
      session: {
        sessionId: childSessionId,
        sourceType: 'standalone',
        parentSessionPersisted: true,
      },
      initialPrompt: { promptId: 'prompt-child', lastEventId: 7 },
    });
    expect(harness.bridge.sendPrompt).toHaveBeenLastCalledWith(
      childSessionId,
      expect.objectContaining({ sessionId: childSessionId }),
      undefined,
      expect.objectContaining({ promptId: 'prompt-child' }),
    );
  });

  // 【補足】定期実行タスク（sourceId が 'scheduled_task_run:' で始まる）の子セッションは、指定モデルが適用できなければ
  // プロンプトを送る前にロールバックし model_selection_failed とすることを確認。
  // 指定外のモデルで無人実行されると意図と違う結果・コストになるため。診断ログに親 ID・フェーズ等が載ることも検証。
  it('rolls back a child before prompt admission when its model is not applied', async () => {
    const childSessionId = '22222222-2222-4222-8222-222222222222';
    const storageParentSessionId = sessionId.toUpperCase();
    vi.spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(sessionId)
      .mockResolvedValueOnce(storageParentSessionId)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(childSessionId)
      .mockResolvedValueOnce(undefined);
    vi.spyOn(SessionService.prototype, 'getSessionLocation').mockResolvedValue(
      'active',
    );
    vi.spyOn(SessionService.prototype, 'readCreationMetadataIfReadable')
      .mockResolvedValueOnce({ sourceType: 'standalone' })
      .mockResolvedValueOnce({ sourceType: 'standalone' })
      .mockResolvedValue({
        sourceType: 'standalone',
        parentSessionId: storageParentSessionId,
      });
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const harness = createHarness();

    await harness.service.createWithInitialPrompt({ sessionId }, 'parent task');
    harness.bridge.getSessionSummary.mockReturnValue({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      createdAt: '2026-08-24T00:00:00.000Z',
      sourceType: 'standalone',
      clientCount: 0,
      hasActivePrompt: false,
    });
    harness.bridge.spawnStandaloneSession.mockResolvedValueOnce({
      sessionId: childSessionId,
      workspaceCwd: root.canonicalRoot,
      attached: false,
      sourceType: 'standalone',
      sourcePersisted: true,
      parentSessionPersisted: true,
      modelApplied: false,
    });
    harness.bridge.sendPrompt.mockClear();

    await expect(
      harness.service.createChildWithInitialPrompt(
        {
          sessionId: childSessionId,
          parentSessionId: sessionId,
          promptId: 'prompt-child',
          modelServiceId: 'missing-model',
          sourceType: 'default',
          sourceId: 'scheduled_task_run:task-1',
        },
        'child task',
      ),
    ).rejects.toMatchObject({
      code: 'model_selection_failed',
      sessionId: childSessionId,
    });

    expect(harness.warn).toHaveBeenCalledExactlyOnceWith(
      'Standalone session creation failed.',
      expect.objectContaining({
        sessionId: childSessionId,
        relatedSessionId: sessionId,
        phase: 'model_selection',
        dispatchState: 'dispatched',
        cleanupOutcome: 'rolled_back',
      }),
    );
    expect(harness.bridge.killSession).toHaveBeenCalledWith(childSessionId, {
      requireZeroAttaches: true,
    });
    expect(removeSession).toHaveBeenCalledWith(childSessionId);
    expect(harness.discardEmptyConversationDirectory).toHaveBeenCalledWith(
      childSessionId,
    );
    expect(harness.bridge.sendPrompt).not.toHaveBeenCalled();
    expect(harness.bridge.markSessionCatalogChanged).toHaveBeenCalled();
  });

  // 【補足】定期実行以外の子セッションは、モデル未適用でも作成を続行し modelApplied: false を返すことを確認。
  it('keeps a non-scheduled child when its selected model is not applied', async () => {
    const childSessionId = '22222222-2222-4222-8222-222222222222';
    const storageParentSessionId = sessionId.toUpperCase();
    vi.spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(sessionId)
      .mockResolvedValueOnce(storageParentSessionId)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(childSessionId)
      .mockResolvedValueOnce(undefined);
    vi.spyOn(SessionService.prototype, 'getSessionLocation').mockResolvedValue(
      'active',
    );
    vi.spyOn(SessionService.prototype, 'readCreationMetadataIfReadable')
      .mockResolvedValueOnce({ sourceType: 'standalone' })
      .mockResolvedValueOnce({ sourceType: 'standalone' })
      .mockResolvedValue({
        sourceType: 'standalone',
        parentSessionId: storageParentSessionId,
      });
    const removeSession = vi.spyOn(SessionService.prototype, 'removeSession');
    const harness = createHarness();

    await harness.service.createWithInitialPrompt({ sessionId }, 'parent task');
    harness.bridge.getSessionSummary.mockReturnValue({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      createdAt: '2026-08-24T00:00:00.000Z',
      sourceType: 'standalone',
      clientCount: 0,
      hasActivePrompt: false,
    });
    harness.bridge.spawnStandaloneSession.mockResolvedValueOnce({
      sessionId: childSessionId,
      workspaceCwd: root.canonicalRoot,
      attached: false,
      sourceType: 'standalone',
      sourcePersisted: true,
      parentSessionPersisted: true,
      modelApplied: false,
    });
    harness.bridge.sendPrompt.mockClear();

    await expect(
      harness.service.createChildWithInitialPrompt(
        {
          sessionId: childSessionId,
          parentSessionId: sessionId,
          promptId: 'prompt-child',
          modelServiceId: 'missing-model',
          sourceType: 'default',
          sourceId: 'agent-run-7',
        },
        'child task',
      ),
    ).resolves.toMatchObject({
      session: { sessionId: childSessionId, modelApplied: false },
    });

    expect(harness.bridge.killSession).not.toHaveBeenCalled();
    expect(removeSession).not.toHaveBeenCalled();
    expect(harness.discardEmptyConversationDirectory).not.toHaveBeenCalled();
    expect(harness.bridge.sendPrompt).toHaveBeenCalled();
  });

  // 【補足】定期実行の子でもモデルが適用できていれば通常どおり作成・プロンプト送信することを確認。
  it('keeps a scheduled-task child when its selected model is applied', async () => {
    const childSessionId = '22222222-2222-4222-8222-222222222222';
    const storageParentSessionId = sessionId.toUpperCase();
    vi.spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(sessionId)
      .mockResolvedValueOnce(storageParentSessionId)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(childSessionId)
      .mockResolvedValueOnce(undefined);
    vi.spyOn(SessionService.prototype, 'getSessionLocation').mockResolvedValue(
      'active',
    );
    vi.spyOn(SessionService.prototype, 'readCreationMetadataIfReadable')
      .mockResolvedValueOnce({ sourceType: 'standalone' })
      .mockResolvedValueOnce({ sourceType: 'standalone' })
      .mockResolvedValue({
        sourceType: 'standalone',
        parentSessionId: storageParentSessionId,
      });
    const removeSession = vi.spyOn(SessionService.prototype, 'removeSession');
    const harness = createHarness();

    await harness.service.createWithInitialPrompt({ sessionId }, 'parent task');
    harness.bridge.getSessionSummary.mockReturnValue({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      createdAt: '2026-08-24T00:00:00.000Z',
      sourceType: 'standalone',
      clientCount: 0,
      hasActivePrompt: false,
    });
    harness.bridge.spawnStandaloneSession.mockResolvedValueOnce({
      sessionId: childSessionId,
      workspaceCwd: root.canonicalRoot,
      attached: false,
      sourceType: 'standalone',
      sourcePersisted: true,
      parentSessionPersisted: true,
      modelApplied: true,
    });
    harness.bridge.sendPrompt.mockClear();

    await expect(
      harness.service.createChildWithInitialPrompt(
        {
          sessionId: childSessionId,
          parentSessionId: sessionId,
          promptId: 'prompt-child',
          modelServiceId: 'model-x',
          sourceType: 'default',
          sourceId: 'scheduled_task_run:task-1',
        },
        'child task',
      ),
    ).resolves.toMatchObject({
      session: { sessionId: childSessionId, modelApplied: true },
    });

    expect(harness.bridge.killSession).not.toHaveBeenCalled();
    expect(removeSession).not.toHaveBeenCalled();
    expect(harness.discardEmptyConversationDirectory).not.toHaveBeenCalled();
    expect(harness.bridge.sendPrompt).toHaveBeenCalled();
  });

  // 【補足】ロールバック中の空ディレクトリ破棄が失敗しても、元の原因（model_selection_failed）を報告することを確認。
  it('keeps the model failure when rollback directory cleanup fails', async () => {
    const childSessionId = '22222222-2222-4222-8222-222222222222';
    const storageParentSessionId = sessionId.toUpperCase();
    vi.spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(sessionId)
      .mockResolvedValueOnce(storageParentSessionId)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(childSessionId)
      .mockResolvedValueOnce(undefined);
    vi.spyOn(SessionService.prototype, 'getSessionLocation').mockResolvedValue(
      'active',
    );
    vi.spyOn(SessionService.prototype, 'readCreationMetadataIfReadable')
      .mockResolvedValueOnce({ sourceType: 'standalone' })
      .mockResolvedValueOnce({ sourceType: 'standalone' })
      .mockResolvedValue({
        sourceType: 'standalone',
        parentSessionId: storageParentSessionId,
      });
    vi.spyOn(SessionService.prototype, 'removeSession').mockResolvedValue(true);
    const harness = createHarness();
    harness.discardEmptyConversationDirectory.mockRejectedValueOnce(
      new Error('discard failed'),
    );

    await harness.service.createWithInitialPrompt({ sessionId }, 'parent task');
    harness.bridge.getSessionSummary.mockReturnValue({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      createdAt: '2026-08-24T00:00:00.000Z',
      sourceType: 'standalone',
      clientCount: 0,
      hasActivePrompt: false,
    });
    harness.bridge.spawnStandaloneSession.mockResolvedValueOnce({
      sessionId: childSessionId,
      workspaceCwd: root.canonicalRoot,
      attached: false,
      sourceType: 'standalone',
      sourcePersisted: true,
      parentSessionPersisted: true,
      modelApplied: false,
    });

    await expect(
      harness.service.createChildWithInitialPrompt(
        {
          sessionId: childSessionId,
          parentSessionId: sessionId,
          promptId: 'prompt-child',
          modelServiceId: 'missing-model',
          sourceType: 'default',
          sourceId: 'scheduled_task_run:task-1',
        },
        'child task',
      ),
    ).rejects.toMatchObject({
      code: 'model_selection_failed',
      sessionId: childSessionId,
    });
  });

  // 【補足】ロールバックで子セッションを閉じられなかった（killSession が false）場合は、安全に片付けられないので
  // runtime を隔離し、トランスクリプトもディレクトリも削除しないことを確認。
  it('preserves the child directory when model rollback requires runtime quarantine', async () => {
    const childSessionId = '22222222-2222-4222-8222-222222222222';
    const storageParentSessionId = sessionId.toUpperCase();
    vi.spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(sessionId)
      .mockResolvedValueOnce(storageParentSessionId)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(childSessionId);
    vi.spyOn(SessionService.prototype, 'getSessionLocation').mockResolvedValue(
      'active',
    );
    vi.spyOn(SessionService.prototype, 'readCreationMetadataIfReadable')
      .mockResolvedValueOnce({ sourceType: 'standalone' })
      .mockResolvedValueOnce({ sourceType: 'standalone' })
      .mockResolvedValue({
        sourceType: 'standalone',
        parentSessionId: storageParentSessionId,
      });
    const removeSession = vi.spyOn(SessionService.prototype, 'removeSession');
    const harness = createHarness();

    await harness.service.createWithInitialPrompt({ sessionId }, 'parent task');
    harness.bridge.getSessionSummary.mockReturnValue({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      createdAt: '2026-08-24T00:00:00.000Z',
      sourceType: 'standalone',
      clientCount: 0,
      hasActivePrompt: false,
    });
    harness.bridge.spawnStandaloneSession.mockResolvedValueOnce({
      sessionId: childSessionId,
      workspaceCwd: root.canonicalRoot,
      attached: false,
      sourceType: 'standalone',
      sourcePersisted: true,
      parentSessionPersisted: true,
      modelApplied: false,
    });
    harness.bridge.killSession.mockResolvedValueOnce(false);

    await expect(
      harness.service.createChildWithInitialPrompt(
        {
          sessionId: childSessionId,
          parentSessionId: sessionId,
          promptId: 'prompt-child',
          modelServiceId: 'missing-model',
          sourceType: 'default',
          sourceId: 'scheduled_task_run:task-1',
        },
        'child task',
      ),
    ).rejects.toMatchObject({
      code: 'standalone_creation_outcome_unknown',
      sessionId: childSessionId,
    });

    expect(harness.quarantineRuntime).toHaveBeenCalledWith(harness.runtime);
    expect(removeSession).not.toHaveBeenCalled();
    expect(harness.discardEmptyConversationDirectory).not.toHaveBeenCalled();
  });

  // 【補足】作成処理の途中（spawn 待ち）に同じ ID（大文字表記でも）を get() すると、メモリ上の作成中エントリから
  // { state: 'creating' } を返し、runtime の再取得やディスク参照をしないことを確認。
  // releaseSpawn で spawn の完了タイミングをテスト側から制御している。
  it('returns an in-flight create without re-entering the runtime or storage', async () => {
    mockDurableStandalone();
    const getSessionListItem = vi
      .spyOn(SessionService.prototype, 'getSessionListItem')
      .mockResolvedValue(undefined);
    const harness = createHarness();
    let releaseSpawn!: () => void;
    const spawnStarted = new Promise<void>((resolve) => {
      harness.bridge.spawnStandaloneSession.mockImplementationOnce(
        () =>
          new Promise((spawnResolve) => {
            releaseSpawn = () => {
              spawnResolve({
                sessionId,
                workspaceCwd: root.canonicalRoot,
                attached: false,
                sourceType: 'standalone',
                sourcePersisted: true,
              });
            };
            resolve();
          }),
      );
    });
    const creating = harness.service.createWithInitialPrompt(
      { sessionId },
      'first task',
    );
    await spawnStarted;

    await expect(harness.service.get(sessionId.toUpperCase())).resolves.toEqual(
      { sessionId, state: 'creating' },
    );
    expect(harness.ensureRuntime).toHaveBeenCalledOnce();
    expect(getSessionListItem).not.toHaveBeenCalled();

    releaseSpawn();
    await creating;
  });

  // 【補足】作成途中の子セッションは、公開用の get() には not_found とし、内部タスク用の getForInternalTask() だけが
  // creating を返すことを確認（子セッションをトップレベル API で見せない方針）。
  it('does not expose an in-flight child as a top-level create', async () => {
    const childSessionId = '22222222-2222-4222-8222-222222222222';
    const storageParentSessionId = sessionId.toUpperCase();
    vi.spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(sessionId)
      .mockResolvedValueOnce(storageParentSessionId)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValue(childSessionId);
    vi.spyOn(SessionService.prototype, 'getSessionLocation').mockResolvedValue(
      'active',
    );
    vi.spyOn(SessionService.prototype, 'readCreationMetadataIfReadable')
      .mockResolvedValueOnce({ sourceType: 'standalone' })
      .mockResolvedValueOnce({ sourceType: 'standalone' })
      .mockResolvedValue({
        sourceType: 'standalone',
        parentSessionId: storageParentSessionId,
      });
    const harness = createHarness();
    await harness.service.createWithInitialPrompt({ sessionId }, 'parent task');
    harness.bridge.getSessionSummary.mockReturnValue({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      createdAt: '2026-08-24T00:00:00.000Z',
      sourceType: 'standalone',
      clientCount: 0,
      hasActivePrompt: false,
    });
    let releaseSpawn!: () => void;
    const spawnStarted = new Promise<void>((resolve) => {
      harness.bridge.spawnStandaloneSession.mockImplementationOnce(
        () =>
          new Promise((spawnResolve) => {
            releaseSpawn = () => {
              spawnResolve({
                sessionId: childSessionId,
                workspaceCwd: root.canonicalRoot,
                attached: false,
                sourceType: 'standalone',
                sourcePersisted: true,
                parentSessionPersisted: true,
              });
            };
            resolve();
          }),
      );
    });
    const creating = harness.service.createChildWithInitialPrompt(
      {
        sessionId: childSessionId,
        parentSessionId: sessionId,
        promptId: 'prompt-child',
      },
      'child task',
    );
    await spawnStarted;

    await expect(harness.service.get(childSessionId)).rejects.toMatchObject({
      code: 'standalone_session_not_found',
      sessionId: childSessionId,
    });
    await expect(
      harness.service.getForInternalTask(childSessionId),
    ).resolves.toEqual({ sessionId: childSessionId, state: 'creating' });

    releaseSpawn();
    await creating;
  });

  // 【補足】ディスク上の ID が大文字でも、応答は正規化（小文字）ID で返し、アーカイブ済みの情報を
  // 永続化データから組み立てる（ブリッジには問い合わせない）ことを確認。
  it('returns a canonical archived summary for a mixed-case transcript', async () => {
    const storageSessionId = sessionId.toUpperCase();
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(storageSessionId);
    vi.spyOn(SessionService.prototype, 'getSessionLocation').mockResolvedValue(
      'archived',
    );
    vi.spyOn(
      SessionService.prototype,
      'readCreationMetadataIfReadable',
    ).mockResolvedValue({ sourceType: 'standalone' });
    vi.spyOn(SessionService.prototype, 'getSessionListItem').mockResolvedValue({
      sessionId: storageSessionId,
      cwd: root.canonicalRoot,
      startTime: '2026-08-24T00:00:00.000Z',
      mtime: Date.parse('2026-08-24T01:00:00.000Z'),
      prompt: 'archived task',
      filePath: '/transcripts/session.jsonl',
      sourceType: 'standalone',
      isArchived: true,
    });
    const harness = createHarness();

    await expect(harness.service.get(sessionId)).resolves.toMatchObject({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      sourceType: 'standalone',
      context: { kind: 'standalone' },
      displayName: 'archived task',
      isArchived: true,
      clientCount: 0,
      hasActivePrompt: false,
    });
    expect(harness.bridge.getSessionSummary).not.toHaveBeenCalled();
  });

  // 【補足】standalone 以外（sourceType: 'live'）のセッションは、ID を知っていても standalone API では not_found とし、
  // 存在すら明かさないことを確認。
  it('does not reveal a foreign persisted source through exact lookup', async () => {
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(sessionId);
    vi.spyOn(SessionService.prototype, 'getSessionLocation').mockResolvedValue(
      'active',
    );
    vi.spyOn(
      SessionService.prototype,
      'readCreationMetadataIfReadable',
    ).mockResolvedValue({ sourceType: 'live' });
    const harness = createHarness();

    await expect(harness.service.get(sessionId)).rejects.toMatchObject({
      code: 'standalone_session_not_found',
      sessionId,
    });
    expect(harness.bridge.getSessionSummary).not.toHaveBeenCalled();
  });

  // 【補足】親 ID を持つ子トランスクリプトはトップレベルの get() では not_found、内部タスク用では取得できることを確認。
  it('does not reveal a child transcript through exact top-level lookup', async () => {
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(sessionId);
    vi.spyOn(SessionService.prototype, 'getSessionLocation').mockResolvedValue(
      'active',
    );
    vi.spyOn(
      SessionService.prototype,
      'readCreationMetadataIfReadable',
    ).mockImplementation(async (targetSessionId) =>
      targetSessionId === sessionId
        ? {
            sourceType: 'standalone',
            parentSessionId: '22222222-2222-4222-8222-222222222222',
          }
        : { sourceType: 'standalone' },
    );
    vi.spyOn(SessionService.prototype, 'getSessionListItem').mockResolvedValue({
      sessionId,
      cwd: root.canonicalRoot,
      startTime: '2026-08-24T00:00:00.000Z',
      mtime: Date.parse('2026-08-24T01:00:00.000Z'),
      prompt: 'child task',
      filePath: '/transcripts/session.jsonl',
      sourceType: 'standalone',
      isArchived: false,
    });
    const harness = createHarness();

    await expect(harness.service.get(sessionId)).rejects.toMatchObject({
      code: 'standalone_session_not_found',
      sessionId,
    });
    expect(harness.bridge.getSessionSummary).not.toHaveBeenCalled();

    await expect(
      harness.service.getForInternalTask(sessionId),
    ).resolves.toMatchObject({
      sessionId,
      sourceType: 'standalone',
      parentSessionId: '22222222-2222-4222-8222-222222222222',
      context: { kind: 'standalone' },
    });
  });

  // 【補足】get() の結果は、ID・ワークスペース・作成日時などの「同一性」は永続化データを正とし、
  // 表示名・更新日時・接続数・実行中フラグなどの「変化する状態」だけをライブ情報で上書きすることを確認。
  // ライブ側の workspaceCwd や createdAt は信用しない（'/must-not-replace-owner-root' が使われないこと）。
  it('merges only volatile live state onto authoritative persisted identity', async () => {
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(sessionId);
    vi.spyOn(SessionService.prototype, 'getSessionLocation').mockResolvedValue(
      'active',
    );
    vi.spyOn(
      SessionService.prototype,
      'readCreationMetadataIfReadable',
    ).mockResolvedValue({ sourceType: 'standalone' });
    vi.spyOn(SessionService.prototype, 'getSessionListItem').mockResolvedValue({
      sessionId,
      cwd: root.canonicalRoot,
      startTime: '2026-08-24T00:00:00.000Z',
      mtime: Date.parse('2026-08-24T01:00:00.000Z'),
      prompt: 'persisted title',
      filePath: '/transcripts/session.jsonl',
      sourceType: 'standalone',
      isArchived: false,
    });
    const harness = createHarness();
    harness.bridge.getSessionSummary.mockReturnValue({
      sessionId,
      workspaceCwd: '/must-not-replace-owner-root',
      createdAt: '2099-01-01T00:00:00.000Z',
      updatedAt: '2026-08-24T02:00:00.000Z',
      displayName: 'live title',
      sourceType: 'standalone',
      clientCount: 2,
      hasActivePrompt: true,
      isWaitingForPermission: true,
    });

    await expect(harness.service.get(sessionId)).resolves.toMatchObject({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      createdAt: '2026-08-24T00:00:00.000Z',
      updatedAt: '2026-08-24T02:00:00.000Z',
      displayName: 'live title',
      sourceType: 'standalone',
      context: { kind: 'standalone' },
      clientCount: 2,
      hasActivePrompt: true,
      isWaitingForPermission: true,
      isArchived: false,
    });
  });

  // 【補足】ライブ側のセッションが worktree（git worktree による隔離状態）を持っているのは standalone として不整合なので、
  // conflict として拒否することを確認。
  it('rejects a live worktree collision during exact lookup', async () => {
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(sessionId);
    vi.spyOn(SessionService.prototype, 'getSessionLocation').mockResolvedValue(
      'active',
    );
    vi.spyOn(
      SessionService.prototype,
      'readCreationMetadataIfReadable',
    ).mockResolvedValue({ sourceType: 'standalone' });
    vi.spyOn(SessionService.prototype, 'getSessionListItem').mockResolvedValue({
      sessionId,
      cwd: root.canonicalRoot,
      startTime: '2026-08-24T00:00:00.000Z',
      mtime: Date.parse('2026-08-24T01:00:00.000Z'),
      prompt: 'persisted title',
      filePath: '/transcripts/session.jsonl',
      sourceType: 'standalone',
      isArchived: false,
    });
    const harness = createHarness();
    harness.bridge.getSessionSummary.mockReturnValue({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      createdAt: '2026-08-24T00:00:00.000Z',
      sourceType: 'standalone',
      clientCount: 0,
      hasActivePrompt: false,
      worktree: { slug: 'other', path: '/other', branch: 'other' },
    });

    await expect(harness.service.get(sessionId)).rejects.toMatchObject({
      code: 'standalone_session_conflict',
      sessionId,
    });
  });

  // 【補足】セッションに紐づく PR 一覧は、ディスク上のサイドカーファイル（*.pr.json）とライブ情報を PR 番号で突き合わせ、
  // 同じ番号ならライブ側を優先して合成することを確認。実ファイルを一時ディレクトリに書き、finally で必ず削除する。
  it('merges persisted PR bindings with live bindings by PR number', async () => {
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'standalone-prs-'));
    const sidecar = path.join(temp, `${sessionId}.pr.json`);
    await writeSessionPrs(sidecar, [
      {
        number: 7,
        url: 'https://example.com/persisted-only',
        createdAt: '2026-08-24T00:00:00.000Z',
      },
      {
        number: 8,
        url: 'https://example.com/persisted-stale',
        createdAt: '2026-08-24T00:01:00.000Z',
      },
    ]);
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(sessionId);
    vi.spyOn(SessionService.prototype, 'getSessionLocation').mockResolvedValue(
      'active',
    );
    vi.spyOn(
      SessionService.prototype,
      'readCreationMetadataIfReadable',
    ).mockResolvedValue({ sourceType: 'standalone' });
    vi.spyOn(SessionService.prototype, 'getSessionListItem').mockResolvedValue({
      sessionId,
      cwd: root.canonicalRoot,
      startTime: '2026-08-24T00:00:00.000Z',
      mtime: Date.parse('2026-08-24T01:00:00.000Z'),
      prompt: 'persisted title',
      filePath: '/transcripts/session.jsonl',
      sourceType: 'standalone',
      isArchived: false,
    });
    vi.spyOn(
      SessionService.prototype,
      'getPrSessionPathForArchiveState',
    ).mockReturnValue(sidecar);
    const harness = createHarness();
    harness.bridge.getSessionSummary.mockReturnValue({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      createdAt: '2026-08-24T00:00:00.000Z',
      sourceType: 'standalone',
      clientCount: 1,
      hasActivePrompt: false,
      prs: [
        { number: 8, url: 'https://example.com/live-current' },
        { number: 9, url: 'https://example.com/live-only' },
      ],
    });

    try {
      await expect(harness.service.get(sessionId)).resolves.toMatchObject({
        prs: [
          { number: 7, url: 'https://example.com/persisted-only' },
          { number: 8, url: 'https://example.com/live-current' },
          { number: 9, url: 'https://example.com/live-only' },
        ],
      });
    } finally {
      await fs.rm(temp, { recursive: true, force: true });
    }
  });

  // 【補足】一覧で大文字小文字だけ異なる同じ ID が 2 件あれば、どちらが正しいか決められないので両方を除外することを確認。
  // 一意な行は残し、ID を正規化し、信用できない workspaceCwd は所有ルートに置き換える。
  // 一覧取得には standalone のトップレベルだけを指定して呼ぶことも検証する。
  it('drops both spellings when the standalone catalog has a case conflict', async () => {
    const uniqueSessionId = '22222222-2222-4222-8222-222222222222';
    listWorkspaceSessionsForResponse.mockResolvedValueOnce({
      sessions: [
        {
          sessionId,
          workspaceCwd: root.canonicalRoot,
          createdAt: '2026-08-24T00:00:00.000Z',
          sourceType: 'standalone',
          clientCount: 0,
          hasActivePrompt: false,
        },
        {
          sessionId: sessionId.toUpperCase(),
          workspaceCwd: root.canonicalRoot,
          createdAt: '2026-08-24T00:00:00.000Z',
          sourceType: 'standalone',
          clientCount: 0,
          hasActivePrompt: false,
        },
        {
          sessionId: uniqueSessionId.toUpperCase(),
          workspaceCwd: '/untrusted-root',
          createdAt: '2026-08-24T01:00:00.000Z',
          sourceType: 'standalone',
          clientCount: 0,
          hasActivePrompt: false,
        },
      ],
    });
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(uniqueSessionId.toUpperCase());
    vi.spyOn(SessionService.prototype, 'getSessionLocation').mockResolvedValue(
      'active',
    );
    vi.spyOn(
      SessionService.prototype,
      'readCreationMetadataIfReadable',
    ).mockResolvedValue({ sourceType: 'standalone' });
    const harness = createHarness();

    await expect(harness.service.list()).resolves.toEqual({
      sessions: [
        {
          sessionId: uniqueSessionId,
          workspaceCwd: root.canonicalRoot,
          createdAt: '2026-08-24T01:00:00.000Z',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          clientCount: 0,
          hasActivePrompt: false,
        },
      ],
    });
    expect(listWorkspaceSessionsForResponse).toHaveBeenCalledWith(
      harness.bridge,
      root.canonicalRoot,
      { conversationKind: 'standalone-top-level' },
      { runtimeBaseDir: '/runtime', worktreeRoot: '.qwen/worktrees' },
    );
  });

  // 【補足】ブランチ隔離状態（branch）を持つ行は standalone として不整合なので一覧から除くことを確認。
  it('omits a list row carrying foreign live isolation state', async () => {
    listWorkspaceSessionsForResponse.mockResolvedValueOnce({
      sessions: [
        {
          sessionId,
          workspaceCwd: root.canonicalRoot,
          createdAt: '2026-08-24T00:00:00.000Z',
          sourceType: 'standalone',
          clientCount: 0,
          hasActivePrompt: false,
          branch: { name: 'foreign', baseBranch: 'main' },
        },
      ],
    });
    const harness = createHarness();

    await expect(harness.service.list()).resolves.toEqual({ sessions: [] });
  });

  // 【補足】一覧取得後、行ごとの再検証の時点で既に削除されていた行は除くことを確認。
  it('drops a catalog item deleted before its shared revalidation', async () => {
    listWorkspaceSessionsForResponse.mockResolvedValueOnce({
      sessions: [
        {
          sessionId,
          workspaceCwd: root.canonicalRoot,
          createdAt: '2026-08-24T00:00:00.000Z',
          sourceType: 'standalone',
          clientCount: 0,
          hasActivePrompt: false,
        },
      ],
    });
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(undefined);
    const harness = createHarness();

    await expect(harness.service.list()).resolves.toEqual({ sessions: [] });
  });

  // 【補足】あるセッションが排他ロック中（アーカイブ・削除などの状態遷移中）なら、その行だけを一覧から除き、
  // 他の安定した行は返すことを確認。lifecycle.runExclusiveAfterShared で排他ロックを握ったまま list() を呼んでいる。
  it('omits a transitioning catalog row without hiding stable rows', async () => {
    const stableSessionId = '22222222-2222-4222-8222-222222222222';
    listWorkspaceSessionsForResponse.mockResolvedValueOnce({
      sessions: [
        {
          sessionId,
          workspaceCwd: root.canonicalRoot,
          createdAt: '2026-08-24T00:00:00.000Z',
          sourceType: 'standalone',
          clientCount: 0,
          hasActivePrompt: false,
        },
        {
          sessionId: stableSessionId,
          workspaceCwd: root.canonicalRoot,
          createdAt: '2026-08-24T01:00:00.000Z',
          sourceType: 'standalone',
          clientCount: 0,
          hasActivePrompt: false,
        },
      ],
    });
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockImplementation(async (candidate) => candidate);
    vi.spyOn(SessionService.prototype, 'getSessionLocation').mockResolvedValue(
      'active',
    );
    vi.spyOn(
      SessionService.prototype,
      'readCreationMetadataIfReadable',
    ).mockResolvedValue({ sourceType: 'standalone' });
    const harness = createHarness();
    let releaseExclusive!: () => void;
    let markExclusiveEntered!: () => void;
    const exclusiveEntered = new Promise<void>((resolve) => {
      markExclusiveEntered = resolve;
    });
    const heldExclusive = harness.lifecycle.runExclusiveAfterShared(
      sessionId,
      async () => {
        markExclusiveEntered();
        await new Promise<void>((resolve) => {
          releaseExclusive = resolve;
        });
      },
    );
    await exclusiveEntered;

    try {
      await expect(harness.service.list()).resolves.toEqual({
        sessions: [
          {
            sessionId: stableSessionId,
            workspaceCwd: root.canonicalRoot,
            createdAt: '2026-08-24T01:00:00.000Z',
            sourceType: 'standalone',
            context: { kind: 'standalone' },
            clientCount: 0,
            hasActivePrompt: false,
          },
        ],
      });
    } finally {
      releaseExclusive();
      await heldExclusive;
    }
  });

  // 【補足】一覧の行検証（削除ジャーナル確認）中に AbortSignal で中断されたら AbortError で終了し、
  // それ以降のディスク検査に進まないことを確認（クライアント切断時に無駄な I/O をしない）。
  it('aborts while a catalog row is waiting for durable verification', async () => {
    listWorkspaceSessionsForResponse.mockResolvedValueOnce({
      sessions: [
        {
          sessionId,
          workspaceCwd: root.canonicalRoot,
          createdAt: '2026-08-24T00:00:00.000Z',
          sourceType: 'standalone',
          clientCount: 0,
          hasActivePrompt: false,
        },
      ],
    });
    const harness = createHarness();
    let releaseVerification!: () => void;
    const verificationStarted = new Promise<void>((resolve) => {
      harness.deletionJournal.hasRecord.mockImplementationOnce(
        () =>
          new Promise<boolean>((release) => {
            releaseVerification = () => release(false);
            resolve();
          }),
      );
    });
    const inspect = vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    );
    const controller = new AbortController();

    const listing = harness.service.list({ signal: controller.signal });
    await verificationStarted;
    controller.abort(new DOMException('Request aborted', 'AbortError'));
    releaseVerification();

    await expect(listing).rejects.toMatchObject({ name: 'AbortError' });
    expect(inspect).not.toHaveBeenCalled();
  });

  // 【補足】ディスク上に大文字小文字違いの同一 ID があるエラー（SessionIdCaseConflictError）は conflict に変換されることを確認。
  it('maps case-only persisted ambiguity to a standalone conflict', async () => {
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockRejectedValue(new SessionIdCaseConflictError(sessionId));
    const harness = createHarness();

    await expect(harness.service.get(sessionId)).rejects.toMatchObject({
      code: 'standalone_session_conflict',
      sessionId,
    });
    expect(harness.bridge.getSessionSummary).not.toHaveBeenCalled();
  });

  // 【補足】子トランスクリプトはトップレベルの load / resume で復元できない（not_found）ことを確認。
  it('does not restore a child transcript through the top-level API', async () => {
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(sessionId);
    vi.spyOn(SessionService.prototype, 'getSessionLocation').mockResolvedValue(
      'active',
    );
    vi.spyOn(
      SessionService.prototype,
      'readCreationMetadataIfReadable',
    ).mockResolvedValue({
      sourceType: 'standalone',
      parentSessionId: '22222222-2222-4222-8222-222222222222',
    });
    const harness = createHarness();

    await expect(harness.service.load(sessionId)).rejects.toMatchObject({
      code: 'standalone_session_not_found',
      sessionId,
    });
    await expect(harness.service.resume(sessionId)).rejects.toMatchObject({
      code: 'standalone_session_not_found',
      sessionId,
    });
    expect(harness.bridge.restoreStandaloneSession).not.toHaveBeenCalled();
  });

  // 【補足】内部タスク用の resumeForInternalTask では子トランスクリプトを復元でき、親 ID をブリッジへ渡すことを確認。
  it('restores a child transcript for an internal task', async () => {
    const parentSessionId = '22222222-2222-4222-8222-222222222222';
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(sessionId);
    vi.spyOn(SessionService.prototype, 'getSessionLocation').mockResolvedValue(
      'active',
    );
    vi.spyOn(
      SessionService.prototype,
      'readCreationMetadataIfReadable',
    ).mockImplementation(async (targetSessionId) =>
      targetSessionId === sessionId
        ? {
            sourceType: 'standalone',
            parentSessionId,
          }
        : undefined,
    );
    const harness = createHarness();
    harness.bridge.restoreStandaloneSession.mockResolvedValueOnce({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      sourceType: 'standalone',
      parentSessionId,
      attached: false,
      hasActivePrompt: false,
      clientCount: 0,
    });
    harness.bridge.getSessionSummary
      .mockImplementationOnce(() => {
        throw new SessionNotFoundError(sessionId);
      })
      .mockReturnValue({
        sessionId,
        workspaceCwd: root.canonicalRoot,
        createdAt: '2026-08-24T00:00:00.000Z',
        sourceType: 'standalone',
        parentSessionId,
        clientCount: 0,
        hasActivePrompt: false,
      });

    await expect(
      harness.service.resumeForInternalTask(sessionId),
    ).resolves.toMatchObject({
      sessionId,
      sourceType: 'standalone',
      parentSessionId,
      context: { kind: 'standalone' },
    });
    expect(harness.bridge.restoreStandaloneSession).toHaveBeenCalledWith(
      'resume',
      {
        sessionId,
        workspaceCwd: root.canonicalRoot,
        parentSessionId,
      },
    );
  });

  // 【補足】repairDirectory()（作業ディレクトリの修復）は、履歴再生なしの resume でセッションを起こしてディレクトリを
  // 再束縛し、そのために付けた応答用クライアントを detach し、プロンプトは送らないことを確認。
  it('repairs through prompt-less resume and detaches its response client', async () => {
    mockActiveStandalone();
    const harness = createHarness();

    await expect(harness.service.repairDirectory(sessionId)).resolves.toEqual({
      sessionId,
      projectlessOutputDirectory: identity.canonicalPath,
      workingDirectory: { state: 'ready' },
    });

    expect(harness.bridge.restoreStandaloneSession).toHaveBeenCalledWith(
      'resume',
      expect.not.objectContaining({ historyReplay: expect.anything() }),
    );
    expect(harness.bridge.detachClient).toHaveBeenCalledWith(
      sessionId,
      expect.any(String),
    );
    expect(harness.bridge.sendPrompt).not.toHaveBeenCalled();
  });

  // 【補足】修復時の detach が一時的に失敗しても内部で再試行して成功することを確認。
  it('retries transient response cleanup during directory repair', async () => {
    mockActiveStandalone();
    const harness = createHarness();
    harness.bridge.detachClient.mockRejectedValueOnce(new Error('transient'));

    await expect(harness.service.repairDirectory(sessionId)).resolves.toEqual({
      sessionId,
      projectlessOutputDirectory: identity.canonicalPath,
      workingDirectory: { state: 'ready' },
    });

    expect(harness.bridge.detachClient).toHaveBeenCalledTimes(2);
  });

  // 【補足】ディレクトリが失われていて再作成した場合、「中身は復元できない」旨の警告を返すことを確認。
  it('preserves the data-loss warning when repair recreates a directory', async () => {
    mockActiveStandalone();
    const harness = createHarness();
    harness.inspectStandaloneDirectory.mockResolvedValueOnce({
      status: 'missing',
    });

    await expect(harness.service.repairDirectory(sessionId)).resolves.toEqual({
      sessionId,
      projectlessOutputDirectory: identity.canonicalPath,
      workingDirectory: {
        state: 'recreated',
        warnings: [expect.stringContaining('could not be recovered')],
      },
    });

    expect(harness.bridge.detachClient).toHaveBeenCalledWith(
      sessionId,
      expect.any(String),
    );
  });

  // 【補足】コールドロード（ブリッジ上に無いセッションをディスクから復元）の全体確認。
  // 大文字の ID でも正規化され、失われたディレクトリを再作成して警告し、load オプションをブリッジへ渡し
  // （historyReplay: 'response' = 履歴を応答として再生）、cwd 変更 → 束縛 commit → release → 予約解放を各 1 回行う。
  it('cold-loads, binds, and reports a recreated missing directory', async () => {
    mockActiveStandalone(sessionId.toUpperCase());
    const harness = createHarness();
    harness.inspectStandaloneDirectory.mockResolvedValueOnce({
      status: 'missing',
    });

    await expect(
      harness.service.load(sessionId.toUpperCase(), {
        clientId: 'client-1',
        historyPageSize: 20,
        liveReplayMode: 'summary',
        approvalMode: ApprovalMode.AUTO,
      }),
    ).resolves.toMatchObject({
      sessionId,
      currentCwd: identity.canonicalPath,
      sourceType: 'standalone',
      context: { kind: 'standalone' },
      projectlessOutputDirectory: identity.canonicalPath,
      workingDirectory: {
        state: 'recreated',
        warnings: [expect.stringContaining('could not be recovered')],
      },
    });

    expect(harness.ensureStandaloneDirectory).toHaveBeenCalledWith(
      sessionId,
      undefined,
    );
    expect(harness.bridge.restoreStandaloneSession).toHaveBeenCalledWith(
      'load',
      {
        sessionId,
        workspaceCwd: root.canonicalRoot,
        clientId: 'client-1',
        historyPageSize: 20,
        liveReplayMode: 'summary',
        approvalMode: ApprovalMode.AUTO,
        historyReplay: 'response',
      },
    );
    expect(harness.bridge.changeSessionCwd).toHaveBeenCalledOnce();
    expect(
      harness.bridge.commitManagedConversationBinding,
    ).toHaveBeenCalledOnce();
    expect(
      harness.bridge.releaseManagedConversationBinding,
    ).toHaveBeenCalledOnce();
    expect(harness.restoreReservation.release).toHaveBeenCalledOnce();
  });

  // 【補足】一度ロードしたセッションがブリッジから消えた（世代が終わった）後は、記録済みの同一性に固執せず、
  // 新しく作り直されたディレクトリ（inode が違う）を受け入れることを確認。
  it('adopts a safely recreated directory once the local generation is gone', async () => {
    mockActiveStandalone();
    const harness = createHarness();
    await harness.service.load(sessionId);

    // Idle reap: the bridge forgets the session. Another participant may then
    // legitimately recreate the directory with a fresh identity.
    // 日本語
    // アイドル回収（idle reap）: ブリッジがセッションを忘れる。その後、別の参加者が新しい同一性で
    // 正当にディレクトリを再作成することがある。
    harness.bridge.getSessionSummary.mockImplementationOnce(() => {
      throw new SessionNotFoundError(sessionId);
    });
    harness.bridge.getSessionEventEpoch.mockImplementationOnce(() => {
      throw new SessionNotFoundError(sessionId);
    });
    const recreated = { ...identity, inode: identity.inode + 1 };
    harness.inspectStandaloneDirectory.mockClear();
    harness.inspectStandaloneDirectory.mockResolvedValueOnce({
      status: 'ready',
      identity: recreated,
    });

    await expect(harness.service.load(sessionId)).resolves.toMatchObject({
      sessionId,
      currentCwd: recreated.canonicalPath,
      workingDirectory: { state: 'ready' },
    });
    // The orphaned pin was discarded before the directory was inspected:
    // no stale `expected` identity condemned the recreated directory.
    // 日本語
    // 孤立したピン（pin = 記録済みのディレクトリ同一性）はディレクトリ検査の前に破棄された:
    // 古い expected 同一性が再作成されたディレクトリを不正と判定することはなかった。
    expect(harness.inspectStandaloneDirectory.mock.calls[0]).toEqual([
      sessionId,
      undefined,
    ]);
  });

  // 【補足】セッションがまだブリッジ上に常駐しているのにディレクトリの同一性が変わった（compromised）場合は、
  // すり替えの可能性があるので working_directory_compromised で拒否することを確認。
  it('fails closed when the directory identity changes while its generation is resident', async () => {
    mockActiveStandalone();
    const harness = createHarness();
    await harness.service.load(sessionId);

    harness.inspectStandaloneDirectory.mockClear();
    harness.inspectStandaloneDirectory.mockResolvedValueOnce({
      status: 'compromised',
    });

    await expect(harness.service.load(sessionId)).rejects.toMatchObject({
      code: 'working_directory_compromised',
      sessionId,
    });
    // The resident generation's pin remains authoritative as `expected`.
    // 常駐している世代のピンが引き続き正であり、expected として渡される。
    expect(harness.inspectStandaloneDirectory.mock.calls[0]).toEqual([
      sessionId,
      identity,
    ]);
  });

  // 【補足】イベントの世代（eventEpoch）が変わった = 常駐セッションが別の世代に置き換わったなら、
  // 古いピンを破棄して検査することを確認。
  it('discards the pin when the resident generation was replaced', async () => {
    mockActiveStandalone();
    const harness = createHarness();
    await harness.service.load(sessionId);

    harness.bridge.getSessionEventEpoch.mockReturnValue('epoch-2');
    const recreated = { ...identity, inode: identity.inode + 1 };
    harness.inspectStandaloneDirectory.mockClear();
    harness.inspectStandaloneDirectory.mockResolvedValueOnce({
      status: 'ready',
      identity: recreated,
    });
    harness.bridge.restoreStandaloneSession.mockResolvedValue({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      currentCwd: recreated.canonicalPath,
      attached: true,
      clientId: 'attached-client',
      sourceType: 'standalone',
      state: {},
    });

    await expect(harness.service.load(sessionId)).resolves.toMatchObject({
      attached: true,
    });
    expect(harness.inspectStandaloneDirectory.mock.calls[0]).toEqual([
      sessionId,
      undefined,
    ]);
  });

  // 【補足】常駐世代の確認（getSessionEventEpoch）が想定外のエラーになったら、推測で進めずそのエラーで失敗することを確認。
  it('fails closed when the bridge probe of the resident generation is indeterminate', async () => {
    mockActiveStandalone();
    const harness = createHarness();
    await harness.service.load(sessionId);

    const probeFailure = new Error('bridge probe failed');
    harness.bridge.getSessionSummary.mockImplementationOnce(() => {
      throw new SessionNotFoundError(sessionId);
    });
    harness.bridge.getSessionEventEpoch.mockImplementationOnce(() => {
      throw probeFailure;
    });

    await expect(harness.service.load(sessionId)).rejects.toBe(probeFailure);
  });

  // 【補足】ロード後にセッションが終了した状態で削除する場合、古いピンを使わずにディレクトリを新たに検査することを確認。
  it('inspects the directory fresh when deleting after the local generation exited', async () => {
    mockActiveStandalone();
    const harness = createHarness();
    await harness.service.load(sessionId);

    // The session is then closed or reaped: nothing resident remains.
    // その後セッションは閉じられるか回収され、常駐しているものは何も残らない。
    let live = true;
    harness.bridge.getSessionSummary.mockImplementation(() => {
      if (!live) throw new SessionNotFoundError(sessionId);
      return {
        sessionId,
        workspaceCwd: root.canonicalRoot,
        createdAt: '2026-08-24T00:00:00.000Z',
        sourceType: 'standalone',
        clientCount: 0,
        hasActivePrompt: false,
      };
    });
    harness.bridge.killSession.mockImplementation(async () => {
      live = false;
      return true;
    });
    harness.bridge.getSessionEventEpoch.mockImplementation(() => {
      throw new SessionNotFoundError(sessionId);
    });
    const lease = mockWriterLease();
    vi.spyOn(
      SessionService.prototype,
      'removeSessionTranscriptForLifecycle',
    ).mockResolvedValue(true);
    vi.spyOn(
      SessionService.prototype,
      'cleanupRemovedSessionStateForLifecycle',
    ).mockResolvedValue();

    await expect(harness.service.delete([sessionId])).resolves.toMatchObject({
      removed: [sessionId],
      errors: [],
    });
    // The lifecycle lease was held before the inspection, and no orphaned pin
    // was supplied as the expected identity.
    // 日本語
    // ライフサイクル用リースは検査の前に保持されており、孤立したピンが expected 同一性として渡されることはなかった。
    expect(lease.assertOwnedAndUnchanged).toHaveBeenCalled();
    expect(harness.inspectStandaloneDeletionPaths).toHaveBeenCalledWith(
      sessionId,
      undefined,
    );
  });

  // 【補足】ディレクトリが無くても、セッションが実行中（hasActivePrompt）なら閉じたり再作成したりせず、
  // retryable な session_busy を返すことを確認（実行中のターンを壊さない）。
  it('does not recreate a missing directory under an active live entry', async () => {
    mockActiveStandalone();
    const harness = createHarness();
    harness.inspectStandaloneDirectory.mockResolvedValueOnce({
      status: 'missing',
    });
    harness.bridge.getSessionSummary.mockReturnValue({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      createdAt: '2026-08-24T00:00:00.000Z',
      sourceType: 'standalone',
      clientCount: 1,
      hasActivePrompt: true,
    });

    await expect(harness.service.load(sessionId)).rejects.toMatchObject({
      code: 'session_busy',
      sessionId,
      retryable: true,
    });

    expect(harness.ensureStandaloneDirectory).not.toHaveBeenCalled();
    expect(harness.bridge.killSession).not.toHaveBeenCalled();
    expect(harness.bridge.restoreStandaloneSession).not.toHaveBeenCalled();
  });

  // 【補足】接続中クライアントが無くてもバックグラウンド処理が残っていて閉じられない（killSession が false）なら、
  // ディレクトリを再作成せず session_busy を返すことを確認。
  it('does not recreate a missing directory until background work permits close', async () => {
    mockActiveStandalone();
    const harness = createHarness();
    harness.inspectStandaloneDirectory.mockResolvedValueOnce({
      status: 'missing',
    });
    harness.bridge.getSessionSummary.mockReturnValue({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      createdAt: '2026-08-24T00:00:00.000Z',
      sourceType: 'standalone',
      clientCount: 0,
      hasActivePrompt: false,
    });
    harness.bridge.killSession.mockResolvedValueOnce(false);

    await expect(harness.service.resume(sessionId)).rejects.toMatchObject({
      code: 'session_busy',
      sessionId,
      retryable: true,
    });

    expect(harness.bridge.killSession).toHaveBeenCalledWith(sessionId, {
      requireZeroAttaches: true,
    });
    expect(harness.ensureStandaloneDirectory).not.toHaveBeenCalled();
    expect(harness.bridge.restoreStandaloneSession).not.toHaveBeenCalled();
  });

  // 【補足】resume は load と違い履歴の再生（historyReplay）を指定せず、hideInheritedHistory などのオプションだけを渡すことを確認。
  it('resumes without enabling load history replay', async () => {
    mockActiveStandalone();
    const harness = createHarness();

    await expect(
      harness.service.resume(sessionId, { hideInheritedHistory: true }),
    ).resolves.toMatchObject({
      sessionId,
      workingDirectory: { state: 'ready' },
    });

    expect(harness.bridge.restoreStandaloneSession).toHaveBeenCalledWith(
      'resume',
      {
        sessionId,
        workspaceCwd: root.canonicalRoot,
        hideInheritedHistory: true,
      },
    );
    expect(harness.restoreReservation.release).toHaveBeenCalledOnce();
  });

  // 【補足】コールド復元の応答送信前にクライアントが切断した場合、復元元 runtime のクライアントを detach し、
  // セッション自体は閉じない（killSession しない）ことを確認。
  it('detaches the response client from a captured cold restore', async () => {
    mockActiveStandalone();
    const harness = createHarness();

    const restored = await harness.service.load(sessionId, {
      clientId: 'response-client',
    });
    await harness.quarantineRuntime(harness.runtime);
    await harness.service.cleanupDisconnectedRestore(restored);

    expect(harness.bridge.detachClient).toHaveBeenCalledWith(
      sessionId,
      'response-client',
    );
    expect(harness.bridge.killSession).not.toHaveBeenCalled();
  });

  // 【補足】復元時の後始末（detach）が一時失敗しても、2 回目で成功できることを確認。
  it('retains the restore origin when response cleanup must be retried', async () => {
    mockActiveStandalone();
    const harness = createHarness();
    harness.bridge.detachClient.mockRejectedValueOnce(new Error('transient'));

    const restored = await harness.service.load(sessionId, {
      clientId: 'response-client',
    });
    await expect(
      harness.service.cleanupDisconnectedRestore(restored),
    ).rejects.toThrow('transient');
    await expect(
      harness.service.cleanupDisconnectedRestore(restored),
    ).resolves.toBeUndefined();

    expect(harness.bridge.detachClient).toHaveBeenCalledTimes(2);
  });

  // 【補足】既に稼働中のセッションへのアタッチ（ウォーム復元）でも、後始末は応答用クライアントの detach だけで、
  // 他のクライアントが使っているセッションは閉じないことを確認。
  it('detaches only the response client from a captured warm restore', async () => {
    mockDurableStandalone();
    const harness = createHarness();
    await harness.service.createWithInitialPrompt({ sessionId }, 'first task');
    harness.bridge.getSessionSummary.mockReturnValue({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      createdAt: '2026-08-24T00:00:00.000Z',
      sourceType: 'standalone',
      clientCount: 1,
      hasActivePrompt: false,
    });
    harness.bridge.restoreStandaloneSession.mockResolvedValue({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      currentCwd: identity.canonicalPath,
      attached: true,
      clientId: 'response-client',
      sourceType: 'standalone',
      state: {},
    });

    const restored = await harness.service.load(sessionId);
    await harness.service.cleanupDisconnectedRestore(restored);

    expect(harness.bridge.detachClient).toHaveBeenCalledWith(
      sessionId,
      'response-client',
    );
    expect(harness.bridge.killSession).not.toHaveBeenCalled();
  });

  // 【補足】レガシー互換の復元 API は、旧形式（sourceType: 'default'）のセッションを standalone として復元することを確認。
  it('normalizes only legacy standalone source through the compatibility restore', async () => {
    mockActiveLegacyStandalone();
    const harness = createHarness();

    await expect(
      harness.service.restoreLegacyForCompatibility('resume', sessionId),
    ).resolves.toMatchObject({
      sessionId,
      sourceType: 'standalone',
      context: { kind: 'standalone' },
    });
    expect(harness.bridge.restoreStandaloneSession).toHaveBeenCalledWith(
      'resume',
      {
        sessionId,
        workspaceCwd: root.canonicalRoot,
      },
    );
  });

  // 【補足】旧形式のセッションがアイドル状態でブリッジ上に残っていれば、一度閉じてから standalone として復元し直すことを確認。
  it('closes an idle legacy live entry before restoring it as standalone', async () => {
    mockActiveLegacyStandalone();
    const harness = createHarness();
    harness.bridge.getSessionSummary.mockReturnValueOnce({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      createdAt: '2026-08-24T00:00:00.000Z',
      sourceType: 'default',
      clientCount: 0,
      hasActivePrompt: false,
    });

    await expect(
      harness.service.restoreLegacyForCompatibility('load', sessionId),
    ).resolves.toMatchObject({
      sessionId,
      attached: false,
      sourceType: 'standalone',
    });

    expect(harness.bridge.killSession).toHaveBeenCalledWith(sessionId, {
      requireZeroAttaches: true,
    });
    expect(harness.bridge.restoreStandaloneSession).toHaveBeenCalledOnce();
  });

  // 【補足】旧形式のセッションが実行中なら閉じずに session_busy を返すことを確認。
  it('leaves an active legacy live entry untouched and reports it busy', async () => {
    mockActiveLegacyStandalone();
    const harness = createHarness();
    harness.bridge.getSessionSummary.mockReturnValueOnce({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      createdAt: '2026-08-24T00:00:00.000Z',
      sourceType: 'default',
      clientCount: 1,
      hasActivePrompt: true,
    });

    await expect(
      harness.service.restoreLegacyForCompatibility('resume', sessionId),
    ).rejects.toMatchObject({
      code: 'session_busy',
      sessionId,
      retryable: true,
    });

    expect(harness.bridge.killSession).not.toHaveBeenCalled();
    expect(harness.bridge.restoreStandaloneSession).not.toHaveBeenCalled();
  });

  // 【補足】明示的な standalone セッションはレガシー互換 API の対象外（not_found）であることを確認。正規 API を使わせるため。
  it('does not expose explicit standalone through the legacy compatibility restore', async () => {
    mockActiveStandalone();
    const harness = createHarness();

    await expect(
      harness.service.restoreLegacyForCompatibility('load', sessionId),
    ).rejects.toMatchObject({
      code: 'standalone_session_not_found',
      sessionId,
    });
    expect(harness.bridge.restoreStandaloneSession).not.toHaveBeenCalled();
  });

  // 【補足】アーカイブ済みセッションの load は session_archived で拒否し、復元の ID 予約は解放することを確認。
  it('rejects an archived standalone session before restore admission', async () => {
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(sessionId);
    vi.spyOn(SessionService.prototype, 'getSessionLocation').mockResolvedValue(
      'archived',
    );
    vi.spyOn(
      SessionService.prototype,
      'readCreationMetadataIfReadable',
    ).mockResolvedValue({ sourceType: 'standalone' });
    const harness = createHarness();

    await expect(harness.service.load(sessionId)).rejects.toMatchObject({
      code: 'session_archived',
      sessionId,
    });
    expect(harness.bridge.restoreStandaloneSession).not.toHaveBeenCalled();
    expect(harness.restoreReservation.release).toHaveBeenCalledOnce();
  });

  // 【補足】作成時に束縛・解放済みのライブセッションへのロードでは、既存の束縛を確認して再利用し、
  // 余分な cwd 変更・commit をしない（作成時の 1 回のまま）ことを確認。
  it('reuses an exact released binding when attaching to the live session', async () => {
    mockDurableStandalone();
    const harness = createHarness();
    await harness.service.createWithInitialPrompt({ sessionId }, 'first task');
    harness.bridge.getSessionSummary.mockReturnValue({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      createdAt: '2026-08-24T00:00:00.000Z',
      sourceType: 'standalone',
      clientCount: 1,
      hasActivePrompt: false,
    });
    harness.bridge.restoreStandaloneSession.mockResolvedValue({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      currentCwd: identity.canonicalPath,
      attached: true,
      clientId: 'attached-client',
      sourceType: 'standalone',
      state: {},
    });

    await expect(harness.service.load(sessionId)).resolves.toMatchObject({
      attached: true,
      currentCwd: identity.canonicalPath,
      workingDirectory: { state: 'ready' },
    });

    expect(harness.bridge.changeSessionCwd).toHaveBeenCalledOnce();
    expect(
      harness.bridge.commitManagedConversationBinding,
    ).toHaveBeenCalledOnce();
    expect(
      harness.bridge.releaseManagedConversationBinding,
    ).toHaveBeenCalledOnce();
    expect(harness.restoreReservation.release).toHaveBeenCalledOnce();
  });

  // 【補足】アタッチ後の再確認でディレクトリが compromised と判明したら、アタッチしたクライアントを detach し、
  // working_directory_compromised で失敗することを確認。
  it('detaches a reused attach when its pinned directory changes during restore', async () => {
    mockDurableStandalone();
    const harness = createHarness();
    await harness.service.createWithInitialPrompt({ sessionId }, 'first task');
    harness.inspectStandaloneDirectory.mockClear();
    harness.inspectStandaloneDirectory
      .mockResolvedValueOnce({ status: 'ready', identity })
      .mockResolvedValueOnce({ status: 'compromised' });
    harness.bridge.getSessionSummary.mockReturnValue({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      createdAt: '2026-08-24T00:00:00.000Z',
      sourceType: 'standalone',
      clientCount: 1,
      hasActivePrompt: false,
    });
    harness.bridge.restoreStandaloneSession.mockResolvedValue({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      currentCwd: identity.canonicalPath,
      attached: true,
      clientId: 'attached-client',
      sourceType: 'standalone',
      state: {},
    });

    await expect(harness.service.load(sessionId)).rejects.toMatchObject({
      code: 'working_directory_compromised',
      sessionId,
    });
    expect(harness.bridge.detachClient).toHaveBeenCalledWith(
      sessionId,
      'attached-client',
    );
  });

  // 【補足】cwd 変更後、ACP 子プロセスが想定と異なるパスを報告したら、アタッチ前のセッションを閉じて失敗とすることを確認。
  // 閉じられたので runtime の隔離は不要。束縛 commit もしない。
  it('discards an unattached restore when the child reports a different cwd', async () => {
    mockActiveStandalone();
    const harness = createHarness();
    harness.bridge.changeSessionCwd.mockResolvedValueOnce({
      previousCwd: root.canonicalRoot,
      newCwd: '/unexpected/path',
      warnings: [],
    });

    await expect(harness.service.load(sessionId)).rejects.toMatchObject({
      code: 'working_directory_compromised',
      sessionId,
    });
    expect(harness.bridge.killSession).toHaveBeenCalledWith(sessionId, {
      requireZeroAttaches: true,
    });
    expect(harness.quarantineRuntime).not.toHaveBeenCalled();
    expect(
      harness.bridge.commitManagedConversationBinding,
    ).not.toHaveBeenCalled();
  });

  // 【補足】assertCwdReadyUnderShared（cwd に依存する処理の前のチェック）が、ライブセッションの現在 cwd が
  // 記録済みのディレクトリから外れていたら working_directory_compromised を投げることを確認。
  it('rejects cwd-bound work when the live entry moved away from its pin', async () => {
    mockDurableStandalone();
    const harness = createHarness();
    await harness.service.createWithInitialPrompt({ sessionId }, 'first task');
    harness.bridge.getSessionSummary.mockReturnValue({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      createdAt: '2026-08-24T00:00:00.000Z',
      sourceType: 'standalone',
      clientCount: 1,
      hasActivePrompt: false,
    });
    harness.bridge.getSessionCurrentCwd.mockReturnValue('/unexpected/path');

    await expect(
      harness.service.assertCwdReadyUnderShared(harness.runtime, sessionId),
    ).rejects.toMatchObject({
      code: 'working_directory_compromised',
      sessionId,
    });
  });

  // 【補足】dispatchPrompt はプロンプトが受け付けられる（onPromptAdmitted）までの間だけ共有ロックを保持し、
  // ターン全体の完了は待たないことを確認。手順:
  //   1. dispatchPrompt を開始し、受付前で止めておく
  //   2. その間に排他ロック（runExclusiveAfterShared）を要求 → まだ入れない（exclusiveEntered が false）
  //   3. admit() で受付完了 → 排他ロックに入れる。ターンはまだ終わっていない
  // 長時間のターン中にアーカイブ等が永久に待たされないようにするための設計。
  it('holds the lifecycle shared admission only until prompt admission', async () => {
    mockDurableStandalone();
    const harness = createHarness();
    await harness.service.createWithInitialPrompt({ sessionId }, 'first task');
    harness.bridge.getSessionSummary.mockReturnValue({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      createdAt: '2026-08-24T00:00:00.000Z',
      sourceType: 'standalone',
      clientCount: 1,
      hasActivePrompt: false,
    });
    let admit!: () => void;
    let settleTurn!: (value: string) => void;
    let markDispatched!: () => void;
    const dispatched = new Promise<void>((resolve) => {
      markDispatched = resolve;
    });
    const prompt = harness.service.dispatchPrompt(
      sessionId.toUpperCase(),
      async (runtime, canonicalSessionId, onPromptAdmitted) => {
        expect(runtime).toBe(harness.runtime);
        expect(canonicalSessionId).toBe(sessionId);
        admit = onPromptAdmitted;
        markDispatched();
        return new Promise<string>((resolve) => {
          settleTurn = resolve;
        });
      },
    );
    await dispatched;
    let exclusiveEntered = false;
    const exclusive = harness.lifecycle.runExclusiveAfterShared(
      sessionId,
      async () => {
        exclusiveEntered = true;
      },
    );
    await Promise.resolve();
    expect(exclusiveEntered).toBe(false);

    admit();
    await exclusive;
    expect(exclusiveEntered).toBe(true);
    settleTurn('done');
    await expect(prompt).resolves.toBe('done');
  });

  // 【補足】createWithInitialPrompt の正常系を詳細に確認: spawn に正規化 ID とモデル・承認モードを渡し、
  // cwd 変更時にルート/子ディレクトリの同一性（inode）を期待値として渡し、commit → release → プロンプト送信、
  // 予約解放、一覧キャッシュ無効化をそれぞれ 1 回行い、隔離はしない。
  it('creates, durably verifies, binds, releases, then admits the first prompt', async () => {
    mockDurableStandalone();
    const harness = createHarness();

    await expect(
      harness.service.createWithInitialPrompt(
        {
          sessionId: sessionId.toUpperCase(),
          modelServiceId: 'model-a',
          approvalMode: ApprovalMode.DEFAULT,
        },
        'do the task',
      ),
    ).resolves.toMatchObject({
      session: { sessionId, sourceType: 'standalone' },
      projectlessOutputDirectory: identity.canonicalPath,
      workingDirectory: { state: 'ready' },
    });

    expect(harness.bridge.spawnStandaloneSession).toHaveBeenCalledWith({
      workspaceCwd: root.canonicalRoot,
      sessionId,
      modelServiceId: 'model-a',
      approvalMode: 'default',
    });
    expect(harness.bridge.changeSessionCwd).toHaveBeenCalledWith(
      sessionId,
      expect.objectContaining({
        path: identity.canonicalPath,
        allowedRoots: [root.canonicalRoot],
        managedRelocation: 'live-conversation',
        conversationDirectoryExpectation: expect.objectContaining({
          canonicalSessionId: sessionId,
          root: expect.objectContaining({ inode: root.inode }),
          child: expect.objectContaining({ inode: identity.inode }),
        }),
      }),
    );
    expect(
      harness.bridge.commitManagedConversationBinding,
    ).toHaveBeenCalledOnce();
    expect(
      harness.bridge.releaseManagedConversationBinding,
    ).toHaveBeenCalledOnce();
    expect(harness.bridge.sendPrompt).toHaveBeenCalledOnce();
    expect(harness.reservation.release).toHaveBeenCalledOnce();
    expect(harness.quarantineRuntime).not.toHaveBeenCalled();
    expect(harness.invalidateSessionListCache).toHaveBeenCalledOnce();
  });

  // 【補足】作成 API は最初のプロンプトの受付完了で戻り、ターン（LLM の応答）の完了は待たないことを確認。
  // vi.waitFor で sendPrompt が呼ばれるまで待ち、admit() 後に作成が完了し、ターンはまだ未完了であることを見る。
  it('returns creation after asynchronous admission without waiting for the first turn', async () => {
    mockDurableStandalone();
    const harness = createHarness();
    let admit!: () => void;
    let settleTurn!: () => void;
    const turn = new Promise<{ stopReason: 'end_turn' }>((resolve) => {
      settleTurn = () => resolve({ stopReason: 'end_turn' });
    });
    harness.bridge.sendPrompt.mockImplementationOnce(
      (_id, _request, _signal, context) => {
        admit = context?.onPromptAdmitted ?? (() => {});
        return turn;
      },
    );

    const creating = harness.service.createWithInitialPrompt(
      { sessionId },
      'long-running task',
    );
    await vi.waitFor(() => expect(admit).toBeTypeOf('function'));
    admit();

    const created = await creating;
    expect(created.session).toMatchObject({ sessionId });
    expect(harness.reservation.release).toHaveBeenCalledOnce();
    let turnSettled = false;
    void turn.then(() => {
      turnSettled = true;
    });
    await Promise.resolve();
    expect(turnSettled).toBe(false);

    settleTurn();
    await expect(turn).resolves.toEqual({
      stopReason: 'end_turn',
    });
  });

  // 【補足】UUID 形式でない ID は spawn も予約もせず invalid_request で拒否することを確認。
  it('rejects malformed UUIDs before runtime admission', async () => {
    const harness = createHarness();

    await expect(
      harness.service.createWithInitialPrompt(
        { sessionId: 'not-a-uuid' },
        'do the task',
      ),
    ).rejects.toMatchObject({ code: 'invalid_request' });

    expect(harness.bridge.spawnStandaloneSession).not.toHaveBeenCalled();
    expect(harness.reservation.release).not.toHaveBeenCalled();
  });

  // 【補足】同じ ID（大文字小文字違いも同一扱い）の作成が並行して来たら、2 つ目は spawn せず retryable な conflict にすることを確認。
  it('rejects a concurrent create for the same canonical UUID before spawning', async () => {
    mockDurableStandalone();
    const harness = createHarness();
    let releaseSpawn!: () => void;
    const spawnStarted = new Promise<void>((resolve) => {
      harness.bridge.spawnStandaloneSession.mockImplementationOnce(
        () =>
          new Promise((spawnResolve) => {
            releaseSpawn = () => {
              spawnResolve({
                sessionId,
                workspaceCwd: root.canonicalRoot,
                attached: false,
                sourceType: 'standalone',
                sourcePersisted: true,
              });
            };
            resolve();
          }),
      );
    });
    const first = harness.service.createWithInitialPrompt(
      { sessionId },
      'first task',
    );
    await spawnStarted;

    await expect(
      harness.service.createWithInitialPrompt(
        { sessionId: sessionId.toUpperCase() },
        'second task',
      ),
    ).rejects.toMatchObject({
      code: 'standalone_session_conflict',
      retryable: true,
    });
    expect(harness.bridge.spawnStandaloneSession).toHaveBeenCalledOnce();

    releaseSpawn();
    await expect(first).resolves.toMatchObject({ session: { sessionId } });
    expect(harness.reservation.release).toHaveBeenCalledOnce();
  });

  // 【補足】ACP 子プロセスの同時数上限（capacity）超過で、要求送信前（dispatched=false）に失敗し、
  // かつトランスクリプトの不在が確認できた場合は、安全なロールバック（standalone_creation_rolled_back）とし、
  // 上限情報を応答に含め、隔離はしないことを確認。
  it('retains capacity only after a pre-dispatch absence check', async () => {
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(undefined);
    const harness = createHarness();
    harness.bridge.spawnStandaloneSession.mockRejectedValueOnce(
      new StandaloneSessionSpawnError(
        false,
        new AcpChildCapacityExceededError(1, 1),
      ),
    );
    await expect(
      harness.service.createWithInitialPrompt({ sessionId }, 'do the task'),
    ).rejects.toMatchObject({
      code: 'standalone_creation_rolled_back',
      retryable: true,
      capacity: {
        code: 'acp_child_capacity_exhausted',
        maxConcurrentChildren: 1,
        committedAcpChildren: 1,
      },
    });
    expect(harness.quarantineRuntime).not.toHaveBeenCalled();
    expect(harness.reservation.release).toHaveBeenCalledOnce();
  });

  // 【補足】上限超過でも、ロールバック後の不在確認でトランスクリプトが見つかった（何か作られた）なら、
  // 結果不明として runtime 隔離を優先し、予約も解放しない（ID を凍結する）ことを確認。
  it('keeps quarantine precedence when capacity rollback cannot verify absence', async () => {
    vi.spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(sessionId);
    const harness = createHarness();
    harness.bridge.spawnStandaloneSession.mockRejectedValueOnce(
      new StandaloneSessionSpawnError(
        false,
        new AcpChildCapacityExceededError(1, 1),
      ),
    );
    await expect(
      harness.service.createWithInitialPrompt({ sessionId }, 'do the task'),
    ).rejects.toMatchObject({ code: 'standalone_creation_outcome_unknown' });
    expect(harness.quarantineRuntime).toHaveBeenCalledWith(harness.runtime);
    expect(harness.reservation.release).not.toHaveBeenCalled();
  });

  // 【補足】要求送信後（dispatched=true）の失敗は、原因が上限超過でも子プロセス側で何が起きたか分からないので結果不明とし、隔離することを確認。
  it('does not classify a post-dispatch capacity cause as safe rollback', async () => {
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(undefined);
    const harness = createHarness();
    harness.bridge.spawnStandaloneSession.mockRejectedValueOnce(
      new StandaloneSessionSpawnError(
        true,
        new AcpChildCapacityExceededError(1, 1),
      ),
    );
    await expect(
      harness.service.createWithInitialPrompt({ sessionId }, 'do the task'),
    ).rejects.toMatchObject({ code: 'standalone_creation_outcome_unknown' });
    expect(harness.quarantineRuntime).toHaveBeenCalledWith(harness.runtime);
  });

  // 【補足】newSession 要求の送信前の失敗は、子プロセス側に何も起きていないので、閉じる処理も隔離もせずロールバックすることを確認。
  it('cleanly rolls back a failure before newSession dispatch', async () => {
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(undefined);
    const harness = createHarness();
    harness.bridge.spawnStandaloneSession.mockRejectedValueOnce(
      new StandaloneSessionSpawnError(false, new Error('channel failed')),
    );

    await expect(
      harness.service.createWithInitialPrompt({ sessionId }, 'do the task'),
    ).rejects.toMatchObject({
      code: 'standalone_creation_rolled_back',
      retryable: true,
    });

    expect(harness.bridge.killSession).not.toHaveBeenCalled();
    expect(harness.quarantineRuntime).not.toHaveBeenCalled();
    expect(harness.reservation.release).toHaveBeenCalledOnce();
  });

  // 【補足】システム過負荷（SystemOverloadedError）による受付拒否は、ロールバック扱いの 500 エラーに包まず、
  // 元のエラーをそのまま投げ直す（HTTP 層で 503 等の適切な応答にするため）ことを確認。
  it('rethrows a load-admission refusal instead of a rolled-back 500', async () => {
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(undefined);
    const harness = createHarness();
    const refusal = new SystemOverloadedError('cpu_load', 2.5, 20);
    harness.bridge.spawnStandaloneSession.mockRejectedValueOnce(
      new StandaloneSessionSpawnError(false, refusal),
    );

    await expect(
      harness.service.createWithInitialPrompt({ sessionId }, 'do the task'),
    ).rejects.toBe(refusal);

    expect(harness.bridge.killSession).not.toHaveBeenCalled();
    expect(harness.quarantineRuntime).not.toHaveBeenCalled();
    expect(harness.reservation.release).toHaveBeenCalledOnce();
    // Expected backpressure must not emit creation-failure diagnostics.
    // 想定内のバックプレッシャー（負荷による受付拒否）では作成失敗の診断ログを出してはならない。
    expect(harness.warn).not.toHaveBeenCalledWith(
      'Standalone session creation failed.',
      expect.anything(),
    );
  });

  // 【補足】ペアになっているブリッジが既にその ID のセッションをホストしている（session_id_conflict）場合、
  // 所有者がトランスクリプトを書いていてもいなくても、こちらは何も作っていないので conflict（再試行不可）とし、
  // 閉じる処理や隔離はしないことを確認。
  it.each([
    ['has not persisted anything', false],
    ['already wrote its transcript', true],
  ])(
    'classifies an ID a paired Bridge already hosts as a conflict when its owner %s',
    async (_state, ownerPersisted) => {
      let spawnAttempted = false;
      vi.spyOn(
        SessionService.prototype,
        'findSessionIdIgnoringCase',
      ).mockImplementation(async () =>
        ownerPersisted && spawnAttempted ? sessionId : undefined,
      );
      const harness = createHarness();
      harness.bridge.spawnStandaloneSession.mockImplementationOnce(async () => {
        spawnAttempted = true;
        throw new StandaloneSessionSpawnError(
          false,
          new RequestedSessionIdRejectedError('session_id_conflict', sessionId),
        );
      });

      await expect(
        harness.service.createWithInitialPrompt({ sessionId }, 'do the task'),
      ).rejects.toMatchObject({
        code: 'standalone_session_conflict',
        retryable: false,
        creationDiagnostic: {
          dispatchState: 'not_dispatched',
          cleanupOutcome: 'not_needed',
        },
      });

      expect(spawnAttempted).toBe(true);
      expect(harness.bridge.killSession).not.toHaveBeenCalled();
      expect(harness.quarantineRuntime).not.toHaveBeenCalled();
      expect(harness.reservation.release).toHaveBeenCalledOnce();
    },
  );

  // 【補足】要求送信後に応答が失われた場合は結果不明なので、runtime を隔離し、予約を解放しない（ID を凍結して再利用させない）ことを確認。
  it('freezes the UUID and quarantines after dispatched spawn ambiguity', async () => {
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(undefined);
    const harness = createHarness();
    harness.bridge.spawnStandaloneSession.mockRejectedValueOnce(
      new StandaloneSessionSpawnError(true, new Error('response lost')),
    );

    await expect(
      harness.service.createWithInitialPrompt({ sessionId }, 'do the task'),
    ).rejects.toMatchObject({
      code: 'standalone_creation_outcome_unknown',
    });

    expect(harness.quarantineRuntime).toHaveBeenCalledWith(harness.runtime);
    expect(harness.reservation.release).not.toHaveBeenCalled();
  });

  // 【補足】作成はできたがソース種別（standalone）の永続化に失敗した（sourcePersisted: false）場合、
  // セッションを閉じてトランスクリプトを削除し、catalog 変更を通知してロールバックすることを確認。
  it('closes and removes a fresh transcript when source persistence failed', async () => {
    vi.spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined);
    vi.spyOn(SessionService.prototype, 'removeSession').mockResolvedValue(true);
    const harness = createHarness();
    harness.bridge.spawnStandaloneSession.mockResolvedValueOnce({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      attached: false,
      sourceType: 'standalone',
      sourcePersisted: false,
    });

    await expect(
      harness.service.createWithInitialPrompt({ sessionId }, 'do the task'),
    ).rejects.toMatchObject({
      code: 'standalone_creation_rolled_back',
      retryable: true,
    });

    expect(harness.bridge.killSession).toHaveBeenCalledWith(sessionId, {
      requireZeroAttaches: true,
    });
    expect(SessionService.prototype.removeSession).toHaveBeenCalledWith(
      sessionId,
    );
    expect(harness.bridge.markSessionCatalogChanged).toHaveBeenCalledOnce();
    expect(harness.quarantineRuntime).not.toHaveBeenCalled();
    expect(harness.reservation.release).toHaveBeenCalledOnce();
  });

  // 【補足】上のロールバックで削除後もトランスクリプトが残っている（不在を証明できない）なら、runtime を隔離することを確認。
  it('quarantines when rollback cannot prove the fresh transcript is absent', async () => {
    vi.spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(sessionId);
    vi.spyOn(SessionService.prototype, 'removeSession').mockResolvedValue(
      false,
    );
    const harness = createHarness();
    harness.bridge.spawnStandaloneSession.mockResolvedValueOnce({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      attached: false,
      sourceType: 'standalone',
      sourcePersisted: false,
    });

    await expect(
      harness.service.createWithInitialPrompt({ sessionId }, 'do the task'),
    ).rejects.toMatchObject({ code: 'standalone_creation_outcome_unknown' });
    expect(harness.bridge.markSessionCatalogChanged).not.toHaveBeenCalled();
    expect(harness.quarantineRuntime).toHaveBeenCalledWith(harness.runtime);
    expect(harness.reservation.release).not.toHaveBeenCalled();
  });

  // 【補足】cwd 束縛の commit が 1 回再試行しても失敗したら結果不明として隔離し、release もプロンプト送信もしないことを確認。
  it('quarantines when binding commit remains unknown after one retry', async () => {
    mockDurableStandalone();
    const harness = createHarness();
    harness.bridge.commitManagedConversationBinding.mockRejectedValue(
      new Error('transport lost'),
    );

    await expect(
      harness.service.createWithInitialPrompt({ sessionId }, 'do the task'),
    ).rejects.toMatchObject({
      code: 'standalone_creation_outcome_unknown',
    });

    expect(
      harness.bridge.commitManagedConversationBinding,
    ).toHaveBeenCalledTimes(2);
    expect(
      harness.bridge.releaseManagedConversationBinding,
    ).not.toHaveBeenCalled();
    expect(harness.bridge.sendPrompt).not.toHaveBeenCalled();
    expect(harness.quarantineRuntime).toHaveBeenCalledWith(harness.runtime);
    expect(harness.reservation.release).not.toHaveBeenCalled();
  });

  // 【補足】Managed エンジン側が一時的に隔離中（解除可能: liftable）で commit を拒否した場合（JSON-RPC エラーコード -32024）、
  // runtime は隔離せず、retryable な managed_engine_quarantined として元のエラーを cause に付けて返すことを確認。
  it('surfaces a liftable Managed engine quarantine refusal without freezing the runtime', async () => {
    mockDurableStandalone();
    const harness = createHarness();
    const refusal = Object.assign(
      new Error(
        "The Managed engine is quarantined: a Runtime worker's stop could not be proven (3 groups remain).",
      ),
      { code: -32024, data: { errorKind: 'managed_engine_quarantined' } },
    );
    harness.bridge.commitManagedConversationBinding.mockRejectedValue(refusal);

    await expect(
      harness.service.createWithInitialPrompt({ sessionId }, 'do the task'),
    ).rejects.toMatchObject({
      code: 'managed_engine_quarantined',
      retryable: true,
      cause: refusal,
    });

    expect(
      harness.bridge.commitManagedConversationBinding,
    ).toHaveBeenCalledTimes(2);
    expect(harness.quarantineRuntime).not.toHaveBeenCalled();
    expect(harness.reservation.release).toHaveBeenCalled();
  });

  // 【補足】上のテストの復元（load）経路版。
  it('reports a liftable quarantine on the restore path as retryable, never directory-compromised', async () => {
    // The commit-arm refusal arrives inside a session load/resume: the
    // translation happens once at bindAndRelease, so restore's own catch
    // must see the StandaloneSessionServiceError shape — classifiable as
    // retryable, not the compromised-directory fallback.
    // 日本語
    // commit 段階の拒否がセッションの load/resume 中に届くケース: 変換は bindAndRelease で一度だけ行われるので、
    // 復元処理自身の catch は StandaloneSessionServiceError の形を受け取る必要がある —
    // 再試行可能として分類でき、ディレクトリ不正（compromised）へのフォールバックにはならない。
    mockActiveStandalone();
    const harness = createHarness();
    const refusal = Object.assign(
      new Error(
        "The Managed engine is quarantined: a Runtime worker's stop could not be proven (3 groups remain).",
      ),
      { code: -32024, data: { errorKind: 'managed_engine_quarantined' } },
    );
    harness.bridge.commitManagedConversationBinding.mockRejectedValue(refusal);

    await expect(harness.service.load(sessionId)).rejects.toMatchObject({
      code: 'managed_engine_quarantined',
      retryable: true,
      cause: refusal,
    });

    expect(
      harness.bridge.commitManagedConversationBinding,
    ).toHaveBeenCalledTimes(2);
    expect(harness.quarantineRuntime).not.toHaveBeenCalled();
  });

  // 【補足】ブリッジが要求と違う ID のセッションを返した場合、その返された方だけを閉じ（要求した ID のセッションには触れない）、
  // トランスクリプト削除はせず runtime を隔離することを確認。
  it('closes only a wrong fresh returned session before quarantining', async () => {
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(undefined);
    const removeSession = vi.spyOn(SessionService.prototype, 'removeSession');
    const harness = createHarness();
    const returnedSessionId = '22222222-2222-4222-8222-222222222222';
    harness.bridge.spawnStandaloneSession.mockResolvedValueOnce({
      sessionId: returnedSessionId,
      workspaceCwd: root.canonicalRoot,
      attached: false,
      sourceType: 'standalone',
      sourcePersisted: true,
    });

    await expect(
      harness.service.createWithInitialPrompt({ sessionId }, 'do the task'),
    ).rejects.toMatchObject({
      code: 'standalone_creation_outcome_unknown',
    });

    expect(harness.bridge.killSession).toHaveBeenCalledWith(returnedSessionId, {
      requireZeroAttaches: true,
    });
    expect(harness.bridge.killSession).not.toHaveBeenCalledWith(
      sessionId,
      expect.anything(),
    );
    expect(removeSession).not.toHaveBeenCalled();
    expect(harness.quarantineRuntime).toHaveBeenCalledWith(harness.runtime);
    expect(harness.reservation.release).not.toHaveBeenCalled();
  });

  // 【補足】新規作成のはずが worktree 隔離状態を持って返ってきた（standalone として不整合）場合、閉じてから隔離することを確認。
  it('closes a fresh creation carrying foreign isolation state before quarantining', async () => {
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(undefined);
    const harness = createHarness();
    harness.bridge.spawnStandaloneSession.mockResolvedValueOnce({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      attached: false,
      sourceType: 'standalone',
      sourcePersisted: true,
      worktree: { slug: 'foreign', path: '/foreign', branch: 'foreign' },
    });

    await expect(
      harness.service.createWithInitialPrompt({ sessionId }, 'do the task'),
    ).rejects.toMatchObject({
      code: 'standalone_creation_outcome_unknown',
    });

    expect(harness.bridge.killSession).toHaveBeenCalledWith(sessionId, {
      requireZeroAttaches: true,
    });
    expect(harness.quarantineRuntime).toHaveBeenCalledWith(harness.runtime);
    expect(harness.reservation.release).not.toHaveBeenCalled();
  });

  // 【補足】新規作成のはずが既存セッションへのアタッチ（attached: true）として返ってきた場合、
  // 他者のセッションかもしれないので閉じずにクライアントだけ detach し、隔離することを確認。
  it('detaches an unexpected attach result before quarantining', async () => {
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(undefined);
    const harness = createHarness();
    harness.bridge.spawnStandaloneSession.mockResolvedValueOnce({
      sessionId,
      workspaceCwd: root.canonicalRoot,
      attached: true,
      clientId: 'unexpected-client',
      sourceType: 'standalone',
      sourcePersisted: true,
    });

    await expect(
      harness.service.createWithInitialPrompt({ sessionId }, 'do the task'),
    ).rejects.toMatchObject({
      code: 'standalone_creation_outcome_unknown',
    });

    expect(harness.bridge.detachClient).toHaveBeenCalledWith(
      sessionId,
      'unexpected-client',
    );
    expect(harness.bridge.killSession).not.toHaveBeenCalled();
    expect(harness.quarantineRuntime).toHaveBeenCalledWith(harness.runtime);
    expect(harness.reservation.release).not.toHaveBeenCalled();
  });
});

// 【補足】作成失敗時の診断ログ（daemonLog.warn とテレメトリ）のテスト群。どのフェーズ（phase）で、要求送信済みか
// （dispatchState）、後始末の結果（cleanupOutcome）は何かを正しく記録し、かつエラー本文やプロンプトなどの
// 秘密情報（SECRET_* という目印の文字列）がログに一切含まれないことを確認する。
describe('creation failure diagnostics', () => {
  // 【補足】runtime 取得の失敗は phase: 'runtime'、未送信・後始末不要として記録し、元のエラーをそのまま投げることを確認。
  it('attributes runtime acquisition failure before dispatch', async () => {
    const h = createHarness();
    const original = new ConversationRuntimeOwnershipError(
      'conversation_runtime_unavailable',
      true,
    );
    h.ensureRuntime.mockRejectedValueOnce(original);
    await expect(h.service.create({ sessionId })).rejects.toBe(original);
    expect(h.warn).toHaveBeenCalledExactlyOnceWith(
      'Standalone session creation failed.',
      {
        sessionId,
        phase: 'runtime',
        reason: 'runtime_changed',
        dispatchState: 'not_dispatched',
        cleanupOutcome: 'not_needed',
      },
    );
    expect(h.bridge.spawnStandaloneSession).not.toHaveBeenCalled();
    expect(h.quarantineRuntime).not.toHaveBeenCalled();
  });

  // 【補足】永続化確認（作成メタデータ読み取り）の失敗は durable_validation フェーズ・隔離済みとして記録し、
  // 束縛やプロンプトに進まず、エラーメッセージ（SECRET_DURABLE）をログに出さないことを確認。
  it('attributes failed durable validation after confirmed source persistence', async () => {
    mockDurableStandalone();
    const original = new Error('SECRET_DURABLE');
    vi.mocked(
      SessionService.prototype.readCreationMetadataIfReadable,
    ).mockRejectedValueOnce(original);
    const h = createHarness();
    await expect(h.service.create({ sessionId })).rejects.toMatchObject({
      code: 'standalone_creation_outcome_unknown',
      cause: original,
    });
    expect(h.warn).toHaveBeenCalledExactlyOnceWith(
      'Standalone session creation failed.',
      {
        sessionId,
        workspaceId: 'conversations',
        phase: 'durable_validation',
        reason: 'unknown',
        dispatchState: 'dispatched',
        cleanupOutcome: 'quarantined',
      },
    );
    expect(h.bridge.commitManagedConversationBinding).not.toHaveBeenCalled();
    expect(h.bridge.sendPrompt).not.toHaveBeenCalled();
    expect(JSON.stringify(h.warn.mock.calls)).not.toContain('SECRET_DURABLE');
  });

  // 【補足】実際の HTTP ルート（registerStandaloneSessionRoutes + express + supertest）を通して、
  // 送信前失敗とソース永続化失敗の 2 パターンで以下を確認する統合寄りのテスト:
  //   1. HTTP 応答が 500 + Retry-After: 5 + rolled_back の決まった本文になる（API 契約の維持）
  //   2. 診断ログのフェーズ・理由・送信状態が各パターンに合っている
  //   3. 無関係な兄弟セッション（siblingId）や他セッションを閉じない、隔離もしない
  //   4. テレメトリへ渡すエラーは cause もスタックも除いた安全なコピーで、SECRET_SENTINEL がどこにも出ない
  // `as const` は配列要素をリテラル型（'pre-dispatch' | 'source-persistence'）として扱わせる TypeScript の構文。
  it.each(['pre-dispatch', 'source-persistence'] as const)(
    'preserves the HTTP contract and safely diagnoses %s through the real route',
    async (mode) => {
      vi.spyOn(
        SessionService.prototype,
        'findSessionIdIgnoringCase',
      ).mockResolvedValue(undefined);
      vi.spyOn(SessionService.prototype, 'removeSession').mockResolvedValue(
        true,
      );
      const traceError = vi
        .spyOn(daemonTracing, 'recordDaemonError')
        .mockImplementation(() => undefined);
      const traceLog = vi
        .spyOn(daemonTracing, 'emitDaemonLog')
        .mockImplementation(() => undefined);
      const h = createHarness();
      const siblingId = '33333333-3333-4333-8333-333333333333';
      const sibling = { sessionId: siblingId, sourceType: 'standalone' };
      h.bridge.getSessionSummary.mockImplementation((id: string) => {
        if (id === siblingId) return sibling;
        throw new SessionNotFoundError(id);
      });
      const original = new Error('SECRET_SENTINEL', {
        cause: { token: 'SECRET_SENTINEL' },
      });
      const spawnError = new StandaloneSessionSpawnError(false, original);
      if (mode === 'pre-dispatch')
        h.bridge.spawnStandaloneSession.mockRejectedValueOnce(spawnError);
      else
        h.bridge.spawnStandaloneSession.mockResolvedValueOnce({
          sessionId,
          attached: false,
          sourceType: 'standalone',
          sourcePersisted: false,
        });
      const routeWarn = vi.fn();
      let caught: unknown;
      const app = express();
      app.use(express.json());
      registerStandaloneSessionRoutes(app, {
        service: h.service,
        mutate: () => (_req, _res, next) => next(),
        isWorkspaceTrusted: () => true,
        sendBridgeError: (res, error, context) => {
          caught = error;
          sendBridgeError(res, error, context, {
            warn: routeWarn,
          } as unknown as DaemonLogger);
        },
      });
      const response = await request(app)
        .post('/standalone/sessions')
        .send({ sessionId });
      expect(response.status).toBe(500);
      expect(response.headers['retry-after']).toBe('5');
      expect(response.body).toEqual({
        error:
          'Standalone session creation failed before durable source persistence and was rolled back.',
        code: 'standalone_creation_rolled_back',
        errorKind: 'standalone_creation_rolled_back',
        retryable: true,
        sessionId,
      });
      expect(h.warn).toHaveBeenCalledExactlyOnceWith(
        'Standalone session creation failed.',
        {
          sessionId,
          workspaceId: 'conversations',
          phase:
            mode === 'pre-dispatch'
              ? 'spawn_pre_dispatch'
              : 'source_persistence',
          reason: mode === 'pre-dispatch' ? 'unknown' : 'source_not_confirmed',
          dispatchState:
            mode === 'pre-dispatch' ? 'not_dispatched' : 'dispatched',
          cleanupOutcome: 'rolled_back',
        },
      );
      expect(routeWarn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ sessionId }),
      );
      expect(h.bridge.sendPrompt).not.toHaveBeenCalled();
      expect(h.bridge.getSessionSummary(siblingId)).toBe(sibling);
      expect(h.quarantineRuntime).not.toHaveBeenCalled();
      expect(
        h.bridge.killSession.mock.calls.every(([id]) => id === sessionId),
      ).toBe(true);
      expect(traceError).toHaveBeenCalled();
      expect(traceLog).toHaveBeenCalledWith(
        'Standalone session creation failed.',
        expect.objectContaining({
          'session.id': sessionId,
          'creation.cleanup_outcome': 'rolled_back',
        }),
      );
      expect(caught).toBeInstanceOf(StandaloneSessionServiceError);
      if (mode === 'pre-dispatch') {
        expect((caught as Error).cause).toBe(spawnError);
        expect(((caught as Error).cause as Error).cause).toBe(original);
      }
      for (const [, safeError] of traceError.mock.calls) {
        expect(safeError).toBeInstanceOf(Error);
        expect((safeError as Error).cause).toBeUndefined();
        expect((safeError as Error).stack).not.toContain('SECRET_SENTINEL');
      }
      expect(
        JSON.stringify([
          response.body,
          h.warn.mock.calls,
          routeWarn.mock.calls,
          traceError.mock.calls,
          traceLog.mock.calls,
        ]),
      ).not.toContain('SECRET_SENTINEL');
    },
  );

  // 【補足】ソース永続化失敗後のロールバックで killSession が失敗した場合、元の rolled_back を cause に残した
  // outcome_unknown を返すことを確認。さらに隔離自体も失敗したら cleanupOutcome は 'unknown'、成功なら 'quarantined'。
  it.each([false, true])(
    'keeps the source failure when cleanup fails (quarantine rejects=%s)',
    async (rejectQuarantine) => {
      vi.spyOn(
        SessionService.prototype,
        'findSessionIdIgnoringCase',
      ).mockResolvedValue(undefined);
      const h = createHarness();
      h.bridge.spawnStandaloneSession.mockResolvedValueOnce({
        sessionId,
        attached: false,
        sourceType: 'standalone',
        sourcePersisted: false,
      });
      h.bridge.killSession.mockRejectedValueOnce(new Error('SECRET_CLEANUP'));
      if (rejectQuarantine)
        h.quarantineRuntime.mockRejectedValueOnce(
          new Error('SECRET_QUARANTINE'),
        );
      const error = await h.service
        .create({ sessionId })
        .catch((error: unknown) => error);
      expect(error).toMatchObject({
        code: 'standalone_creation_outcome_unknown',
        cause: { code: 'standalone_creation_rolled_back' },
      });
      expect(h.warn).toHaveBeenCalledExactlyOnceWith(
        expect.any(String),
        expect.objectContaining({
          sessionId,
          phase: 'source_persistence',
          reason: 'source_not_confirmed',
          dispatchState: 'dispatched',
          cleanupOutcome: rejectQuarantine ? 'unknown' : 'quarantined',
        }),
      );
      expect(JSON.stringify(h.warn.mock.calls)).not.toContain('SECRET_');
    },
  );

  // 【補足】子セッション作成で親の検証に失敗した場合、エラーは親 ID を示すが、診断ログは子の ID を主として
  // relatedSessionId に親 ID を記録することを確認。プロンプト本文や promptId はログに出さない。
  it('correlates direct child parent-validation failure to the child', async () => {
    const parentSessionId = '22222222-2222-4222-8222-222222222222';
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(undefined);
    const h = createHarness();
    await expect(
      h.service.createChildWithInitialPrompt(
        { sessionId, parentSessionId, promptId: 'private-prompt-id' },
        'SECRET_PROMPT',
      ),
    ).rejects.toMatchObject({ sessionId: parentSessionId });
    expect(h.warn).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      expect.objectContaining({
        sessionId,
        relatedSessionId: parentSessionId,
        phase: 'parent_validation',
        dispatchState: 'not_dispatched',
        cleanupOutcome: 'not_needed',
      }),
    );
    expect(h.bridge.spawnStandaloneSession).not.toHaveBeenCalled();
    expect(JSON.stringify(h.warn.mock.calls)).not.toContain('SECRET_PROMPT');
    expect(JSON.stringify(h.warn.mock.calls)).not.toContain(
      'private-prompt-id',
    );
  });

  // 【補足】送信後の失敗で隔離を試み、その隔離も失敗した場合でも、最初の原因（original）を cause として保持し、
  // 後始末結果を 'unknown' と記録することを確認。後から起きたエラーで元の原因を上書きしない。
  it('retains the first dispatched cause when quarantine itself fails', async () => {
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(undefined);
    const h = createHarness();
    const original = new StandaloneSessionSpawnError(
      true,
      new Error('SECRET_FIRST'),
    );
    h.bridge.spawnStandaloneSession.mockRejectedValueOnce(original);
    h.quarantineRuntime.mockRejectedValueOnce(new Error('SECRET_SECOND'));
    await expect(h.service.create({ sessionId })).rejects.toMatchObject({
      cause: original,
    });
    expect(h.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        phase: 'spawn_dispatched',
        dispatchState: 'dispatched',
        cleanupOutcome: 'unknown',
      }),
    );
    expect(JSON.stringify(h.warn.mock.calls)).not.toContain('SECRET_');
  });

  // 【補足】束縛 commit 失敗・最初のプロンプト送信の同期例外のそれぞれで、後始末（killSession）も失敗した場合に
  // 最初のエラーを cause として保持し、隔離済みとして記録することを確認。
  it.each(['binding', 'initial_prompt'] as const)(
    'retains the first %s failure through cleanup',
    async (phase) => {
      mockDurableStandalone();
      const h = createHarness();
      const original = new Error('SECRET_FIRST');
      if (phase === 'binding')
        h.bridge.commitManagedConversationBinding
          .mockRejectedValueOnce(original)
          .mockRejectedValueOnce(new Error('SECRET_RETRY'));
      else
        h.bridge.sendPrompt.mockImplementationOnce(() => {
          throw original;
        });
      h.bridge.killSession.mockRejectedValueOnce(new Error('SECRET_CLEANUP'));
      await expect(
        h.service.createWithInitialPrompt({ sessionId }, 'SECRET_PROMPT'),
      ).rejects.toMatchObject({
        code: 'standalone_creation_outcome_unknown',
        cause: original,
      });
      expect(h.warn).toHaveBeenCalledExactlyOnceWith(
        expect.any(String),
        expect.objectContaining({
          phase,
          cleanupOutcome: 'quarantined',
          dispatchState: 'dispatched',
        }),
      );
      expect(JSON.stringify(h.warn.mock.calls)).not.toContain('SECRET_');
    },
  );

  // 【補足】最初のプロンプトの受付が非同期に失敗（Promise が reject）した場合、セッションを閉じて
  // cleanupOutcome: 'closed' と記録し、エラー内容をログに出さないことを確認。
  it('retains an asynchronous initial admission failure without logging its payload', async () => {
    mockDurableStandalone();
    const h = createHarness();
    const original = new Error('SECRET_ADMISSION');
    h.bridge.sendPrompt.mockRejectedValueOnce(original);
    const outcome = await h.service
      .createWithInitialPrompt({ sessionId }, 'SECRET_PROMPT')
      .catch((error: unknown) => error);
    expect(outcome).toMatchObject({
      code: 'standalone_creation_outcome_unknown',
      cause: { cause: original },
    });
    expect(h.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        phase: 'initial_prompt',
        cleanupOutcome: 'closed',
      }),
    );
    expect(JSON.stringify(h.warn.mock.calls)).not.toContain('SECRET_');
  });

  // 【補足】正常な作成では警告ログを一切出さないことを確認（誤検知の防止）。
  it('does not diagnose healthy creation as failure', async () => {
    mockDurableStandalone();
    const h = createHarness();
    await expect(h.service.create({ sessionId })).resolves.toMatchObject({
      session: { sessionId },
    });
    expect(h.warn).not.toHaveBeenCalled();
  });

  // 【補足】不正な親 ID（UUID でない文字列・undefined・null）は invalid_request とし、診断ログに親 ID の値を含めない
  // （relatedSessionId を出さない）こと、runtime 取得前に止まることを確認。
  it.each(['SECRET_PARENT', undefined, null])(
    'omits invalid parent identity %s from direct-child diagnostics',
    async (parentSessionId) => {
      const h = createHarness();
      await expect(
        h.service.createChildWithInitialPrompt(
          {
            sessionId,
            parentSessionId: parentSessionId as string,
            promptId: 'private',
          },
          'SECRET_PROMPT',
        ),
      ).rejects.toMatchObject({ code: 'invalid_request' });
      expect(h.warn).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
        sessionId,
        phase: 'parent_validation',
        reason: 'unknown',
        dispatchState: 'not_dispatched',
        cleanupOutcome: 'not_needed',
      });
      expect(h.ensureRuntime).not.toHaveBeenCalled();
    },
  );

  // 【補足】ログ出力・テレメトリがすべて例外を投げても、作成処理の結果（rolled_back と予約解放）に影響しないことを確認。
  // 診断は「ベストエフォート」であり、本来の処理を壊してはならない。
  it('keeps the creation result when every diagnostic sink throws', async () => {
    vi.spyOn(
      SessionService.prototype,
      'findSessionIdIgnoringCase',
    ).mockResolvedValue(undefined);
    vi.spyOn(daemonTracing, 'recordDaemonError').mockImplementation(() => {
      throw new Error('telemetry unavailable');
    });
    const h = createHarness();
    h.warn.mockImplementation(() => {
      throw new Error('logger unavailable');
    });
    const original = new StandaloneSessionSpawnError(
      false,
      new Error('original'),
    );
    h.bridge.spawnStandaloneSession.mockRejectedValueOnce(original);
    await expect(h.service.create({ sessionId })).rejects.toMatchObject({
      code: 'standalone_creation_rolled_back',
      cause: original,
    });
    expect(h.reservation.release).toHaveBeenCalledOnce();
  });
});
