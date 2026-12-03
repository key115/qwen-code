/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SDK の公開エントリ（'@qwen-code/sdk' = src/index.ts、および
// '@qwen-code/sdk/daemon' = src/daemon/index.ts）から、daemon 関連の値・型が漏れなく
// export され続けていることを固定する「公開 API 表面（public surface）」のテスト。
// SDK は src/daemon/index.ts（サブバレル）→ src/index.ts（トップレベル）の 2 段で再 export しているため、
// 片方にだけ追加して公開漏れになる事故が起きやすい。それを次の 2 つの仕組みで防ぐ:
//   1. 型のみの import（import type）: 公開されていない名前があると tsc がコンパイルエラーにする。
//      このファイルは tsconfig.test-fence.json で npm run typecheck の対象に入っている。
//   2. 実行時のアサーション（typeof X === 'function' や配列の内容比較）: vitest は esbuild で
//      型を消して実行するため、型だけのチェックはテスト実行では効かない。値として確認できるものは実行時にも確認する。
// expectTypeOf<...>() は型レベルの検査（toEqualTypeOf は型が完全一致、not.toBeNever は型が存在すること）。
import { describe, it, expect, expectTypeOf } from 'vitest';
import type { DaemonContinueSessionResult } from '../../src/daemon/index.js';
import * as Public from '../../src/index.js';
import * as DaemonPublic from '../../src/daemon/index.js';

import {
  DAEMON_KNOWN_EVENT_TYPE_VALUES,
  PENDING_PROMPT_ADDED_EVENT,
  PENDING_PROMPT_STARTED_EVENT,
  PENDING_PROMPT_COMPLETED_EVENT,
  asKnownDaemonEvent,
} from '../../src/daemon/events.js';
// Type-only imports also exercise the public entry: any name missing
// from `src/index.ts` is a tsc compile error and the suite refuses to
// build, which is the regression fence for the kind of "exists in
// `src/daemon/index.ts` but not re-exported by the published entry"
// gap that two-layer SDK re-exports are easy to drift on.
//
// 日本語
// 型のみの import も公開エントリを検査する役目を持つ: `src/index.ts` に存在しない名前があれば
// tsc のコンパイルエラーになり、テストスイートがビルドできなくなる。これは
// 「`src/daemon/index.ts` には存在するが、公開エントリから再 export されていない」という、
// 2 段構えの SDK 再 export で起きがちなずれ（drift）に対する退行防止の柵（fence）になっている。
import type {
  DaemonClient,
  CreateStandaloneSessionOptions,
  DaemonArchiveStandaloneSessionsResult,
  DaemonDeleteStandaloneSessionsResult,
  DaemonRestoredStandaloneSession,
  DaemonSessionRestoreStrategy,
  DaemonStandaloneBatchError,
  DaemonStandaloneCreationRecovery,
  DaemonStandaloneDirectoryResult,
  DaemonStandaloneFields,
  DaemonStandaloneMetadataResult,
  DaemonStandaloneSession,
  DaemonStandaloneSessionOptions,
  DaemonStandaloneSessionCreating,
  DaemonStandaloneSessionListOptions,
  DaemonStandaloneSessionListPage,
  DaemonStandaloneSessionLookup,
  DaemonStandaloneSessionSummary,
  DaemonStandaloneWorkingDirectory,
  DaemonUnarchiveStandaloneSessionsResult,
  RestoreStandaloneSessionRequest,
  WorkspaceDaemonClient,
  DaemonClientEvictedData,
  DaemonClientEvictedEvent,
  DaemonChannelControlState,
  DaemonChannelControlTransition,
  DaemonChannelDelivery,
  DaemonChannelNotifyRequest,
  DaemonChannelNotifyResult,
  DaemonChannelPairingApprovalsSnapshot,
  DaemonChannelPairingSubject,
  DaemonChannelPairingRevocationRequest,
  DaemonChannelPairingRevocationResult,
  DaemonChannelDeliveryErrorCode,
  DaemonChannelDeliveryResultData,
  DaemonChannelDeliveryResultEvent,
  DaemonChannelSelection,
  DaemonChannelSetResult,
  DaemonChannelStartupAttemptFailure,
  DaemonChannelStartupFailure,
  DaemonChannelStopResult,
  DaemonChannelWorkerStartErrorResponse,
  DaemonControlEvent,
  DaemonEvent,
  DaemonEventEnvelope,
  DaemonGithubSetupCompletedData,
  DaemonGithubSetupCompletedEvent,
  DaemonGithubSetupGitignoreResult,
  DaemonGithubSetupRequest,
  DaemonGithubSetupResult,
  DaemonGithubSetupWorkflowResult,
  DaemonHistoryTruncatedData,
  DaemonHistoryTruncatedEvent,
  DaemonKnownEventType,
  DaemonModelSwitchedData,
  DaemonModelSwitchedEvent,
  DaemonModelSwitchFailedData,
  DaemonModelSwitchFailedEvent,
  DaemonLspServerStatus,
  DaemonPermissionOption,
  DaemonPermissionRequestData,
  DaemonPermissionRequestEvent,
  DaemonPermissionResolvedData,
  DaemonPermissionResolvedEvent,
  DaemonPendingPromptAddedData,
  DaemonPendingPromptAddedEvent,
  DaemonPendingPromptStartedData,
  DaemonPendingPromptStartedEvent,
  DaemonPendingPromptCompletedData,
  DaemonPendingPromptCompletedEvent,
  DaemonPendingPromptEvent,
  DaemonPendingPromptSummary,
  DaemonPendingPromptsResult,
  DaemonSessionLspStatus,
  DaemonSessionAgentsStatus,
  DaemonAgentTrace,
  DaemonAgentTraceNode,
  DaemonSessionResourcesStatus,
  DaemonRuntimeMcpAddRequest,
  DaemonRuntimeMcpAddResult,
  DaemonRuntimeMcpRemoveResult,
  DaemonSessionDiedData,
  DaemonSessionDiedEvent,
  DaemonSessionEvent,
  DaemonSessionCatalogVersion,
  DaemonSessionCatalogWorkspace,
  DaemonSessionCatalogRequest,
  DaemonSessionCatalogPage,
  DaemonSessionCatalogError,
  DaemonSessionCatalogResult,
  DaemonSessionLiveState,
  DaemonSessionLiveStateBatchRequest,
  DaemonSessionLiveStateBatchSnapshot,
  DaemonSessionLiveStateBatchError,
  DaemonSessionLiveStateBatchResult,
  DaemonRestartRecoveryBatchRequest,
  DaemonRestartRecoveryBatchResult,
  DaemonRestartRecoveryContinueRequest,
  DaemonRestartRecoveryContinueResult,
  DaemonSessionTurnIndexEntry,
  DaemonSessionTurnIndexPage,
  DaemonSessionTurnIndexPageOptions,
  DaemonWorkspaceSessionLiveState,
  DaemonSessionRecapResult,
  DaemonModRow,
  DaemonModRowAnswer,
  DaemonModLogEvent,
  DaemonSkillBatchToggleError,
  DaemonSkillBatchToggleErrorCode,
  DaemonSkillBatchToggleItem,
  DaemonSkillBatchToggleResult,
  DaemonUserSkillActivation,
  DaemonUserSkillsActivationResult,
  ExtensionDefaultActivationBatchItem,
  ExtensionMutationResponse,
  ExtensionWorkspaceActivationBatchItem,
  ExtensionWorkspaceBatchActivationState,
  DaemonSessionRecordingDegradedData,
  DaemonSessionRecordingDegradedEvent,
  DaemonSessionUpdateData,
  DaemonSessionUpdateEvent,
  DaemonSessionViewState,
  DaemonLogHealth,
  DaemonLogIssue,
  DaemonLogMode,
  DaemonStatusReport,
  DaemonStatusReportDetail,
  DaemonStatusReportIssue,
  DaemonStatusReportLevel,
  DaemonStatusReportSection,
  DaemonStatusReportSession,
  DaemonStreamErrorData,
  DaemonStreamErrorEvent,
  DaemonStreamLifecycleEvent,
  DaemonTrustChangeRequestedData,
  DaemonTrustChangeRequestedEvent,
  DaemonWorkspaceTrustChangeRequest,
  DaemonWorkspaceTrustChangeResult,
  DaemonWorkspaceTrustDesiredState,
  DaemonWorkspaceTrustLevel,
  DaemonWorkspaceTrustSource,
  DaemonWorkspaceTrustState,
  DaemonWorkspaceTrustStatus,
  DaemonWorkspaceUpdate,
  DaemonWorkspaceMemoryDreamOptions,
  DaemonWorkspaceMemoryDreamResult,
  DaemonWorkspaceMemoryDreamTask,
  DaemonWorkspaceMemoryForgetMatch,
  DaemonWorkspaceMemoryForgetOptions,
  DaemonWorkspaceMemoryForgetResult,
  DaemonWorkspaceMemoryForgetTask,
  DaemonVoiceAudioInput,
  DaemonVoiceMode,
  DaemonVoiceModelDescriptor,
  DaemonVoiceTransport,
  DaemonWorkspaceMemoryRememberContextMode,
  DaemonWorkspaceMemoryRememberOptions,
  DaemonWorkspaceMemoryRememberResult,
  DaemonWorkspaceMemoryRememberTask,
  DaemonWorkspaceMemoryRememberTaskStatus,
  DaemonWorkspaceMemoryTaskStatus,
  DaemonWorkspaceMemoryTopic,
  DaemonWorkspaceVoiceStatus,
  DaemonWorkspaceVoiceTranscribeOptions,
  DaemonWorkspaceVoiceTranscriptionResult,
  DaemonWorkspaceVoiceUpdate,
  KnownDaemonEvent,
} from '../../src/index.js';
import {
  DAEMON_UI_DEBUG_REASONS,
  DAEMON_UI_UNRECOGNIZED_DIAGNOSTIC_REASONS,
  isTaskExecutionMode,
  selectUnrecognizedDiagnostics,
  UNRECOGNIZED_DIAGNOSTICS_LIMIT,
} from '../../src/daemon/index.js';
import type {
  DaemonResourceLink,
  DaemonUiUserResourceLinkEvent,
  PromptContentBlock,
  DaemonChannelStartupAttemptFailure as DaemonEntryChannelStartupAttemptFailure,
  DaemonChannelStartupFailure as DaemonEntryChannelStartupFailure,
  DaemonChannelWorkerStartErrorResponse as DaemonEntryChannelWorkerStartErrorResponse,
  DaemonSessionResourcesStatus as DaemonEntrySessionResourcesStatus,
  DaemonUiDebugReason as DaemonEntryUiDebugReason,
  DaemonUnrecognizedDiagnostic as DaemonEntryUnrecognizedDiagnostic,
  DaemonUnrecognizedDiagnosticReason as DaemonEntryUnrecognizedDiagnosticReason,
} from '../../src/daemon/index.js';

// 【補足】以下は「ルート（'@qwen-code/sdk'）と daemon サブパスの両方から、同一の型として
// 取得できること」を確認する検査群。toEqualTypeOf で両エントリの型が完全一致することを見ている。
it('exports hook page contracts from the root and daemon entry points', () => {
  expectTypeOf<
    Public.DaemonSessionTurnIndexEntry['historyPromptId']
  >().toEqualTypeOf<string | undefined>();
  expectTypeOf<Public.DaemonSessionTurnHooksPage>().toEqualTypeOf<DaemonPublic.DaemonSessionTurnHooksPage>();
  expectTypeOf<Public.DaemonSessionTurnHooksPageOptions>().toEqualTypeOf<DaemonPublic.DaemonSessionTurnHooksPageOptions>();
  expectTypeOf<
    ReturnType<Public.DaemonClient['getSessionTurnHooksPage']>
  >().toEqualTypeOf<Promise<Public.DaemonSessionTurnHooksPage>>();
  expectTypeOf<
    ReturnType<Public.WorkspaceDaemonClient['getSessionTurnHooksPage']>
  >().toEqualTypeOf<Promise<Public.DaemonSessionTurnHooksPage>>();
});

// 【補足】Extract<Union, {type:'zip-file'}> が never になること＝旧来の DaemonSkillInstallSource には
// zip-file を追加していない（既存の型を広げて互換性を壊していない）ことを確認している。
it('exports native Skill archive contracts without widening legacy runtime sources', () => {
  expect(Public.DaemonSkillInstallError).toBe(
    DaemonPublic.DaemonSkillInstallError,
  );
  expectTypeOf<Public.DaemonSkillArchiveInstallRequest>().toEqualTypeOf<DaemonPublic.DaemonSkillArchiveInstallRequest>();
  expectTypeOf<Public.DaemonSkillArchiveInstallResult>().toEqualTypeOf<DaemonPublic.DaemonSkillArchiveInstallResult>();
  expectTypeOf<Public.DaemonSkillInstallAttempt>().toEqualTypeOf<DaemonPublic.DaemonSkillInstallAttempt>();
  expectTypeOf<Public.DaemonSkillInstallOptions>().toEqualTypeOf<DaemonPublic.DaemonSkillInstallOptions>();
  expectTypeOf<
    Extract<Public.DaemonSkillInstallSource, { type: 'zip-file' }>
  >().toBeNever();
  expectTypeOf<
    Extract<
      Public.DaemonSkillConfigInstallRequest['source'],
      { type: 'zip-file' }
    >
  >().toEqualTypeOf<{ type: 'zip-file'; path: string; sha256?: string }>();
});

describe('memory import public types', () => {
  it('exports the complete wire contract through both entries', () => {
    expectTypeOf<Public.DaemonMemoryImportScope>().toEqualTypeOf<DaemonPublic.DaemonMemoryImportScope>();
    expectTypeOf<Public.DaemonMemoryImportSourceFile>().toEqualTypeOf<DaemonPublic.DaemonMemoryImportSourceFile>();
    expectTypeOf<Public.DaemonMemoryImportSource>().toEqualTypeOf<DaemonPublic.DaemonMemoryImportSource>();
    expectTypeOf<Public.DaemonMemoryImportSection>().toEqualTypeOf<DaemonPublic.DaemonMemoryImportSection>();
    expectTypeOf<Public.DaemonMemoryImportEstimate>().toEqualTypeOf<DaemonPublic.DaemonMemoryImportEstimate>();
    expectTypeOf<Public.DaemonMemoryImportPreview>().toEqualTypeOf<DaemonPublic.DaemonMemoryImportPreview>();
    expectTypeOf<Public.DaemonMemoryImportSelection>().toEqualTypeOf<DaemonPublic.DaemonMemoryImportSelection>();
    expectTypeOf<Public.DaemonMemoryImportRequest>().toEqualTypeOf<DaemonPublic.DaemonMemoryImportRequest>();
    expectTypeOf<Public.DaemonMemoryImportItemResult>().toEqualTypeOf<DaemonPublic.DaemonMemoryImportItemResult>();
    expectTypeOf<Public.DaemonMemoryImportResult>().toEqualTypeOf<DaemonPublic.DaemonMemoryImportResult>();
    expectTypeOf<Public.DaemonMemoryImportTask>().toEqualTypeOf<DaemonPublic.DaemonMemoryImportTask>();
    expectTypeOf<
      Public.WorkspaceDaemonClient['previewMemoryImport']
    >().returns.toEqualTypeOf<Promise<Public.DaemonMemoryImportPreview>>();
    expectTypeOf<
      Public.WorkspaceDaemonClient['submitMemoryImport']
    >().returns.toEqualTypeOf<Promise<Public.DaemonMemoryImportTask>>();
    expectTypeOf<
      Public.WorkspaceDaemonClient['listMemoryImports']
    >().returns.toEqualTypeOf<Promise<Public.DaemonMemoryImportTask[]>>();
    expectTypeOf<
      Public.WorkspaceDaemonClient['getMemoryImport']
    >().returns.toEqualTypeOf<Promise<Public.DaemonMemoryImportTask>>();
    expectTypeOf<
      Public.WorkspaceDaemonClient['getMemoryImportSource']
    >().returns.toEqualTypeOf<Promise<Public.DaemonMemoryImportSection>>();
    expectTypeOf<
      Public.WorkspaceDaemonClient['cancelMemoryImport']
    >().returns.toEqualTypeOf<Promise<Public.DaemonMemoryImportTask>>();
    expectTypeOf<
      Public.WorkspaceDaemonClient['retryMemoryImport']
    >().returns.toEqualTypeOf<Promise<Public.DaemonMemoryImportTask>>();
  });
});

// 【補足】resource_link は ACP のコンテンツブロックの一種（ファイル等への参照）。
// 判別用の type: 'resource_link' と、null を許すメタデータ群が型として保たれていることを確認する。
describe('resource-link public surface', () => {
  it('keeps the ACP discriminator and nullable metadata in the daemon API', () => {
    const resourceLink: DaemonResourceLink = {
      type: 'resource_link',
      uri: 'transit://attachment',
      name: 'report.pdf',
      mimeType: null,
      size: null,
      description: null,
      title: null,
      annotations: {
        audience: null,
        lastModified: null,
        priority: null,
        _meta: null,
      },
      _meta: null,
    };
    const event: DaemonUiUserResourceLinkEvent = {
      type: 'user.resource_link.delta',
      resourceLink,
    };
    const promptContent: PromptContentBlock[] = [resourceLink];
    expect(event.resourceLink).toBe(resourceLink);
    expect(promptContent[0]).toBe(resourceLink);
    expectTypeOf(event.resourceLink.type).toEqualTypeOf<'resource_link'>();
  });
});

// 【補足】古い daemon は eventEpoch を返さない。SDK の型ではオプショナル（string | undefined）にして
// 新しい SDK から古い daemon へ接続しても型・実行時ともに問題ないことを確認する（後方互換性）。
describe('continuation compatibility', () => {
  it('accepts an older daemon response without an event epoch', () => {
    const accepted: DaemonContinueSessionResult = {
      accepted: true,
      interruption: 'interrupted_prompt',
      promptId: 'continue-1',
      lastEventId: 17,
    };
    expect(accepted.eventEpoch).toBeUndefined();
    expectTypeOf(accepted.eventEpoch).toEqualTypeOf<string | undefined>();
  });
});
describe('public SDK entry — typed daemon event surface (#4217)', () => {
  it('exports the runtime narrow + reducer surface', () => {
    expect(typeof Public.DaemonAttachmentUploadError).toBe('function');
    expect(typeof Public.asKnownDaemonEvent).toBe('function');
    expect(typeof Public.isKnownDaemonEvent).toBe('function');
    expect(typeof Public.isDaemonEventType).toBe('function');
    expect(typeof Public.reduceDaemonSessionEvent).toBe('function');
    expect(typeof Public.reduceDaemonSessionEvents).toBe('function');
    expect(typeof Public.createDaemonSessionViewState).toBe('function');
    expect(Public.PENDING_PROMPT_ADDED_EVENT).toBe(PENDING_PROMPT_ADDED_EVENT);
    expect(Public.PENDING_PROMPT_STARTED_EVENT).toBe(
      PENDING_PROMPT_STARTED_EVENT,
    );
    expect(Public.PENDING_PROMPT_COMPLETED_EVENT).toBe(
      PENDING_PROMPT_COMPLETED_EVENT,
    );
    // F2 (#4175 commit 6 review fix — claude-opus-4-7 W121): pin
    // `isWorkspaceScopedBudgetEvent` to the SDK public surface. PR
    // description + event JSDoc tell consumers to use this helper to
    // branch on `scope === 'workspace'`; without this pinning the
    // export could silently drop on a future barrel reshuffle (same
    // failure mode caught for PR-21 auth surface).
    //
    // 日本語
    // `isWorkspaceScopedBudgetEvent` を SDK の公開 API として固定する（レビュー指摘への対応）。
    // PR 説明とイベントの JSDoc で、利用者に `scope === 'workspace'` の分岐にはこのヘルパーを使うよう
    // 案内している。ここで固定しないと、将来バレルを組み替えた際に気付かれず export が消える恐れがある
    // （PR-21 の認証 API で実際に起きたのと同じ失敗パターン）。
    expect(typeof Public.isWorkspaceScopedBudgetEvent).toBe('function');
    // 【補足】逆方向の検査: 内部用の変換関数が誤って公開エントリに出ていないこと。
    expect('projectChatRecordsToDaemonTranscript' in Public).toBe(false);
    expect(Public.STANDALONE_SESSIONS_CAPABILITY).toBe(
      'standalone_sessions_v1',
    );
    expect(Public.STANDALONE_SESSION_OPTIONS_CAPABILITY).toBe(
      'standalone_session_options_v1',
    );
    expect(typeof Public.isStandaloneSessionNotFoundError).toBe('function');
    expect(typeof Public.isStandaloneCreationOutcomeUnknown).toBe('function');
    expect(typeof Public.DaemonStandaloneProtocolError).toBe('function');
    expect(typeof Public.DaemonStandaloneCreationOutcomeUnknownError).toBe(
      'function',
    );
  });

  it('exports standalone session SDK types from the package entry', () => {
    expectTypeOf<CreateStandaloneSessionOptions>().not.toBeNever();
    expectTypeOf<RestoreStandaloneSessionRequest>().not.toBeNever();
    expectTypeOf<DaemonStandaloneSession>().not.toBeNever();
    expectTypeOf<DaemonStandaloneSessionOptions>().not.toBeNever();
    expectTypeOf<DaemonRestoredStandaloneSession>().not.toBeNever();
    expectTypeOf<DaemonStandaloneSessionSummary>().not.toBeNever();
    expectTypeOf<DaemonStandaloneSessionLookup>().not.toBeNever();
    expectTypeOf<DaemonStandaloneSessionListOptions>().not.toBeNever();
    expectTypeOf<DaemonStandaloneSessionListPage>().not.toBeNever();
    expectTypeOf<DaemonStandaloneDirectoryResult>().not.toBeNever();
    expectTypeOf<DaemonStandaloneMetadataResult>().not.toBeNever();
    expectTypeOf<DaemonArchiveStandaloneSessionsResult>().not.toBeNever();
    expectTypeOf<DaemonUnarchiveStandaloneSessionsResult>().not.toBeNever();
    expectTypeOf<DaemonDeleteStandaloneSessionsResult>().not.toBeNever();
    expectTypeOf<DaemonStandaloneBatchError>().not.toBeNever();
    expectTypeOf<DaemonStandaloneFields>().not.toBeNever();
    expectTypeOf<DaemonStandaloneSessionCreating>().not.toBeNever();
    expectTypeOf<DaemonStandaloneWorkingDirectory>().not.toBeNever();
    expectTypeOf<DaemonStandaloneCreationRecovery>().not.toBeNever();
    expectTypeOf<DaemonSessionRestoreStrategy>().not.toBeNever();
    expectTypeOf<DaemonSessionTurnIndexEntry>().not.toBeNever();
    expectTypeOf<DaemonSessionTurnIndexPage>().not.toBeNever();
    expectTypeOf<DaemonSessionTurnIndexPageOptions>().not.toBeNever();
  });

  it('exports session agent types from the package entry', () => {
    expectTypeOf<DaemonSessionAgentsStatus>().not.toBeNever();
    expectTypeOf<DaemonAgentTrace>().not.toBeNever();
    expectTypeOf<DaemonAgentTraceNode>().not.toBeNever();
  });

  it('round-trips a raw DaemonEvent through the public narrow helper', () => {
    // Pin the user-facing contract: `import { asKnownDaemonEvent }
    // from '@qwen-code/sdk'` must work end-to-end via the published
    // entry, not just exist as a re-export inside src/daemon/index.ts.
    //
    // 日本語
    // 利用者向けの契約を固定する: `import { asKnownDaemonEvent } from '@qwen-code/sdk'` が
    // 公開エントリ経由で最初から最後まで動くこと。src/daemon/index.ts 内で再 export されているだけでは不十分。
    // 【補足】asKnownDaemonEvent は型の付いていない DaemonEvent を、type による判別ユニオン
    // （discriminated union）の既知イベント型へ絞り込む（narrow）関数。未知のイベントなら undefined を返す。
    const evt: DaemonEvent = {
      id: 1,
      v: 1,
      type: 'model_switched',
      data: { sessionId: 'sess-1', modelId: 'qwen-plus' },
    };
    const narrowed = Public.asKnownDaemonEvent(evt);
    if (narrowed?.type === 'model_switched') {
      expect(narrowed.data.modelId).toBe('qwen-plus');
    } else {
      expect.fail('expected typed model_switched');
    }
  });

  it('exposes the typed event schema types at the public entry (compile-time)', () => {
    // The type-only imports at the top of this file would fail to
    // compile if any of these names were absent from src/index.ts.
    // The runtime expectations below document the surface set the
    // SDK promises to ship and give tooling that ignores type-only
    // imports a runtime assertion trail.
    //
    // 日本語
    // ファイル先頭の型のみの import は、これらの名前が src/index.ts に無ければコンパイルできない。
    // 以下の実行時の期待値は、SDK が配布を約束している API 一覧を文書化するとともに、
    // 型のみの import を無視するツールに対しても実行時のアサーションの痕跡を残す役割がある。
    expectTypeOf<KnownDaemonEvent>().not.toBeNever();
    expectTypeOf<DaemonSessionEvent>().not.toBeNever();
    expectTypeOf<DaemonControlEvent>().not.toBeNever();
    expectTypeOf<DaemonStreamLifecycleEvent>().not.toBeNever();
    expectTypeOf<DaemonSessionViewState>().not.toBeNever();
    expectTypeOf<DaemonKnownEventType>().not.toBeNever();
    expectTypeOf<DaemonEventEnvelope<'foo', { x: 1 }>>().not.toBeNever();

    expectTypeOf<DaemonSessionUpdateEvent>().not.toBeNever();
    expectTypeOf<DaemonPermissionRequestEvent>().not.toBeNever();
    expectTypeOf<DaemonPermissionResolvedEvent>().not.toBeNever();
    expectTypeOf<DaemonPendingPromptAddedEvent>().not.toBeNever();
    expectTypeOf<DaemonPendingPromptStartedEvent>().not.toBeNever();
    expectTypeOf<DaemonPendingPromptCompletedEvent>().not.toBeNever();
    expectTypeOf<DaemonPendingPromptEvent>().not.toBeNever();
    expectTypeOf<DaemonModelSwitchedEvent>().not.toBeNever();
    expectTypeOf<DaemonModelSwitchFailedEvent>().not.toBeNever();
    expectTypeOf<DaemonSessionDiedEvent>().not.toBeNever();
    expectTypeOf<DaemonSessionRecordingDegradedEvent>().not.toBeNever();
    expectTypeOf<DaemonClientEvictedEvent>().not.toBeNever();
    expectTypeOf<DaemonHistoryTruncatedEvent>().not.toBeNever();
    expectTypeOf<DaemonStreamErrorEvent>().not.toBeNever();

    expectTypeOf<DaemonSessionUpdateData>().not.toBeNever();
    expectTypeOf<DaemonPermissionRequestData>().not.toBeNever();
    expectTypeOf<DaemonPermissionResolvedData>().not.toBeNever();
    expectTypeOf<DaemonPendingPromptAddedData>().not.toBeNever();
    expectTypeOf<DaemonPendingPromptStartedData>().not.toBeNever();
    expectTypeOf<DaemonPendingPromptCompletedData>().not.toBeNever();
    expectTypeOf<DaemonPendingPromptSummary>().not.toBeNever();
    expectTypeOf<DaemonPendingPromptsResult>().not.toBeNever();
    expectTypeOf<DaemonModelSwitchedData>().not.toBeNever();
    expectTypeOf<DaemonModelSwitchFailedData>().not.toBeNever();
    expectTypeOf<DaemonSessionDiedData>().not.toBeNever();
    expectTypeOf<DaemonSessionRecordingDegradedData>().not.toBeNever();
    expectTypeOf<DaemonClientEvictedData>().not.toBeNever();
    expectTypeOf<DaemonChannelSelection>().not.toBeNever();
    expectTypeOf<DaemonChannelDelivery>().not.toBeNever();
    expectTypeOf<DaemonChannelNotifyRequest>().not.toBeNever();
    expectTypeOf<DaemonChannelNotifyResult>().not.toBeNever();
    expectTypeOf<DaemonChannelPairingApprovalsSnapshot>().not.toBeNever();
    expectTypeOf<DaemonChannelPairingSubject>().not.toBeNever();
    expectTypeOf<DaemonChannelPairingRevocationRequest>().not.toBeNever();
    expectTypeOf<DaemonChannelPairingRevocationResult>().not.toBeNever();
    expectTypeOf<DaemonChannelDeliveryErrorCode>().not.toBeNever();
    expectTypeOf<DaemonChannelDeliveryResultData>().not.toBeNever();
    expectTypeOf<DaemonChannelDeliveryResultEvent>().not.toBeNever();
    expectTypeOf<DaemonChannelControlTransition>().not.toBeNever();
    expectTypeOf<DaemonChannelControlState>().not.toBeNever();
    expectTypeOf<DaemonChannelSetResult>().not.toBeNever();
    expectTypeOf<DaemonChannelStartupFailure>().not.toBeNever();
    expectTypeOf<DaemonChannelStartupAttemptFailure>().not.toBeNever();
    expectTypeOf<DaemonChannelStopResult>().not.toBeNever();
    expectTypeOf<DaemonChannelWorkerStartErrorResponse>().not.toBeNever();
    expectTypeOf<DaemonChannelStartupFailure>().toEqualTypeOf<DaemonEntryChannelStartupFailure>();
    expectTypeOf<DaemonChannelStartupAttemptFailure>().toEqualTypeOf<DaemonEntryChannelStartupAttemptFailure>();
    expectTypeOf<DaemonChannelWorkerStartErrorResponse>().toEqualTypeOf<DaemonEntryChannelWorkerStartErrorResponse>();
    expectTypeOf<DaemonHistoryTruncatedData>().not.toBeNever();
    expectTypeOf<DaemonStreamErrorData>().not.toBeNever();
    expectTypeOf<DaemonPermissionOption>().not.toBeNever();
    expectTypeOf<DaemonLspServerStatus>().not.toBeNever();
    expectTypeOf<DaemonSessionLspStatus>().not.toBeNever();
    expectTypeOf<DaemonSessionResourcesStatus>().toEqualTypeOf<DaemonEntrySessionResourcesStatus>();
    expectTypeOf<DaemonTrustChangeRequestedData>().not.toBeNever();
    expectTypeOf<DaemonTrustChangeRequestedEvent>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceTrustChangeRequest>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceTrustChangeResult>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceTrustDesiredState>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceTrustLevel>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceTrustSource>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceTrustState>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceTrustStatus>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceUpdate>().toEqualTypeOf<{
      displayName: string | null;
    }>();
    expectTypeOf<DaemonVoiceAudioInput>().not.toBeNever();
    expectTypeOf<DaemonVoiceMode>().not.toBeNever();
    expectTypeOf<DaemonVoiceModelDescriptor>().not.toBeNever();
    expectTypeOf<DaemonVoiceTransport>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceVoiceStatus>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceVoiceTranscribeOptions>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceVoiceTranscriptionResult>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceVoiceUpdate>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceMemoryRememberContextMode>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceMemoryRememberOptions>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceMemoryRememberResult>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceMemoryRememberTask>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceMemoryRememberTaskStatus>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceMemoryTaskStatus>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceMemoryTopic>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceMemoryForgetMatch>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceMemoryForgetOptions>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceMemoryForgetResult>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceMemoryForgetTask>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceMemoryDreamOptions>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceMemoryDreamResult>().not.toBeNever();
    expectTypeOf<DaemonWorkspaceMemoryDreamTask>().not.toBeNever();
    expectTypeOf<DaemonGithubSetupCompletedData>().not.toBeNever();
    expectTypeOf<DaemonGithubSetupCompletedEvent>().not.toBeNever();
    expectTypeOf<DaemonGithubSetupGitignoreResult>().not.toBeNever();
    expectTypeOf<DaemonGithubSetupRequest>().not.toBeNever();
    expectTypeOf<DaemonGithubSetupResult>().not.toBeNever();
    expectTypeOf<DaemonGithubSetupWorkflowResult>().not.toBeNever();
    // #4175 follow-up: the recap result type lives under the daemon
    // sub-barrel and is re-exported at the top-level. Without this
    // assertion a future barrel reshuffle could silently drop the
    // result type SDK consumers need to type `client.recapSession`.
    //
    // 日本語
    // #4175 の追加対応: recap（セッション要約）の結果型は daemon サブバレルにあり、トップレベルから再 export されている。
    // このアサーションが無いと、将来のバレル組み替えで、利用者が `client.recapSession` の戻り値に
    // 型を付けるのに必要な結果型が気付かれず消える恐れがある。
    expectTypeOf<DaemonSessionRecapResult>().not.toBeNever();
    expectTypeOf<DaemonModRow>().not.toBeNever();
    expectTypeOf<DaemonModRowAnswer>().not.toBeNever();
    expectTypeOf<DaemonModLogEvent>().not.toBeNever();
    expect(typeof Public.DaemonClient.prototype.setUserSkillsActivation).toBe(
      'function',
    );
    expectTypeOf<
      Awaited<ReturnType<DaemonClient['setUserSkillsActivation']>>
    >().toEqualTypeOf<DaemonUserSkillsActivationResult>();
    expectTypeOf<
      Parameters<DaemonClient['setUserSkillsActivation']>[1]
    >().toEqualTypeOf<DaemonUserSkillActivation>();
    expectTypeOf<DaemonLspServerStatus>().not.toBeNever();
    expectTypeOf<DaemonSessionLspStatus>().not.toBeNever();
    // Batch Skill toggle surface: type-only imports are erased at vitest
    // runtime, so the prototype check is the fence that actually executes
    // here; the shape assertions pin the contract for any tsc pass.
    //
    // 日本語
    // スキルの一括有効化／無効化 API: 型のみの import は vitest 実行時には消えるため、
    // 実際に実行される柵は prototype のチェック（メソッドが存在するか）。
    // 型の形のアサーションは tsc での型チェック時に契約を固定する。
    expect(typeof Public.DaemonClient.prototype.setWorkspaceSkillsEnabled).toBe(
      'function',
    );
    expectTypeOf<
      Awaited<ReturnType<DaemonClient['setWorkspaceSkillsEnabled']>>
    >().toEqualTypeOf<DaemonSkillBatchToggleResult>();
    expectTypeOf<DaemonSkillBatchToggleItem>().toEqualTypeOf<{
      skillName: string;
      enabled: boolean;
      changed: boolean;
    }>();
    expectTypeOf<DaemonSkillBatchToggleError>().toEqualTypeOf<{
      skillName: string;
      code: DaemonSkillBatchToggleErrorCode;
      error: string;
      reason?: 'not_user_invocable' | 'inactive_extension' | 'locked';
      lockedScope?: 'system' | 'user' | 'systemDefaults';
    }>();
    expect(
      typeof Public.DaemonClient.prototype.setExtensionDefaultActivations,
    ).toBe('function');
    expect(
      typeof Public.WorkspaceDaemonClient.prototype.setExtensionActivations,
    ).toBe('function');
    expectTypeOf<
      Awaited<ReturnType<DaemonClient['setExtensionDefaultActivations']>>
    >().toEqualTypeOf<ExtensionMutationResponse>();
    expectTypeOf<
      Awaited<ReturnType<WorkspaceDaemonClient['setExtensionActivations']>>
    >().toEqualTypeOf<ExtensionMutationResponse>();
    expectTypeOf<
      Parameters<DaemonClient['setExtensionDefaultActivations']>
    >().toEqualTypeOf<
      [
        extensionNames: readonly string[],
        state: 'enabled' | 'disabled',
        clientId?: string,
      ]
    >();
    expectTypeOf<
      Parameters<WorkspaceDaemonClient['setExtensionActivations']>
    >().toEqualTypeOf<
      [
        extensionNames: readonly string[],
        state: ExtensionWorkspaceBatchActivationState,
        clientId?: string,
      ]
    >();
    expectTypeOf<ExtensionWorkspaceBatchActivationState>().toEqualTypeOf<
      'enabled' | 'disabled' | 'inherit'
    >();
    expectTypeOf<ExtensionDefaultActivationBatchItem>().toEqualTypeOf<{
      name: string;
      defaultActivation: 'enabled' | 'disabled';
    }>();
    expectTypeOf<ExtensionWorkspaceActivationBatchItem>().toEqualTypeOf<{
      name: string;
      workspaceActivation: 'enabled' | 'disabled' | null;
      effectiveActivation: 'enabled' | 'disabled';
    }>();
    expectTypeOf<
      NonNullable<
        NonNullable<
          Awaited<ReturnType<DaemonClient['extensionOperation']>>['result']
        >['results']
      >
    >().toEqualTypeOf<
      Array<
        | ExtensionDefaultActivationBatchItem
        | ExtensionWorkspaceActivationBatchItem
      >
    >();
    // `GET /daemon/status` report surface (PR 5174 client coverage): the
    // envelope plus the sub-shapes UI dashboards need to type against.
    // `GET /daemon/status` のステータスレポート API（PR 5174 のクライアント対応）: 外側の構造と、
    // UI ダッシュボードが型付けに使う内側の部分型を固定する。
    expectTypeOf<DaemonStatusReport>().not.toBeNever();
    expectTypeOf<DaemonLogMode>().not.toBeNever();
    expectTypeOf<DaemonLogHealth>().not.toBeNever();
    expectTypeOf<DaemonLogIssue>().not.toBeNever();
    expectTypeOf<
      DaemonStatusReport['limits']['compactedReplayMaxBytes']
    >().toEqualTypeOf<number>();
    expectTypeOf<
      Pick<
        DaemonStatusReport['limits'],
        | 'acpPreAttachMaxFramesPerStream'
        | 'acpPreAttachMaxFramesPerConnection'
        | 'acpPreAttachMaxFramesGlobal'
        | 'acpPreAttachMaxPayloadBytesPerConnection'
        | 'acpPreAttachMaxPayloadBytesGlobal'
      >
    >().toEqualTypeOf<{
      acpPreAttachMaxFramesPerStream?: number | null;
      acpPreAttachMaxFramesPerConnection?: number | null;
      acpPreAttachMaxFramesGlobal?: number | null;
      acpPreAttachMaxPayloadBytesPerConnection?: number | null;
      acpPreAttachMaxPayloadBytesGlobal?: number | null;
    }>();
    expectTypeOf<
      DaemonStatusReport['limits']['acpPreAttachMaxPayloadBytesGlobal']
    >().toEqualTypeOf<number | null | undefined>();
    expectTypeOf<
      Pick<DaemonStatusReport['runtime']['transport']['acp'], 'preAttach'>
    >().toEqualTypeOf<{
      preAttach?: {
        bufferedConnectionFrames: number;
        bufferedSessionFrames: number;
        pendingDeliveryFrames: number;
        usedFrames: number;
        usedBytes: number;
        highWaterFrames: number;
        highWaterBytes: number;
        guardFailures: number;
      };
    }>();
    expectTypeOf<undefined>().toMatchTypeOf<
      DaemonStatusReport['runtime']['transport']['acp']['preAttach']
    >();
    expectTypeOf<
      Pick<
        NonNullable<DaemonStatusReport['full']>['acpConnections'][number],
        | 'bufferedConnectionFrames'
        | 'bufferedSessionFrames'
        | 'pendingDeliveryFrames'
        | 'preAttachOwnedFrames'
        | 'preAttachOwnedBytes'
      >
    >().toEqualTypeOf<{
      bufferedConnectionFrames?: number;
      bufferedSessionFrames?: number;
      pendingDeliveryFrames?: number;
      preAttachOwnedFrames?: number;
      preAttachOwnedBytes?: number;
    }>();
    expectTypeOf<
      NonNullable<
        DaemonStatusReport['full']
      >['acpConnections'][number]['preAttachOwnedFrames']
    >().toEqualTypeOf<number | undefined>();
    const legacyAcpConnections: NonNullable<
      DaemonStatusReport['full']
    >['acpConnections'] = [{}];
    expect(legacyAcpConnections).toHaveLength(1);
    expectTypeOf<
      NonNullable<
        DaemonStatusReport['full']
      >['acpConnections'][number]['connectionIdPrefix']
    >().toEqualTypeOf<string | undefined>();
    expectTypeOf<undefined>().toMatchTypeOf<
      NonNullable<DaemonStatusReport['full']>['acpMounts']
    >();
    expectTypeOf<
      NonNullable<
        NonNullable<DaemonStatusReport['full']>['acpMounts']
      >[number]['preAttachGuardFailures']
    >().toEqualTypeOf<number>();
    expectTypeOf<DaemonStatusReport['daemon']>().toMatchTypeOf<{
      runId?: string;
      logMode?: DaemonLogMode;
      logHealth?: DaemonLogHealth;
      logIssues?: readonly DaemonLogIssue[];
      logDroppedRecords?: number;
      logDroppedBytes?: number;
    }>();
    expectTypeOf<DaemonStatusReportDetail>().not.toBeNever();
    expectTypeOf<DaemonStatusReportIssue>().not.toBeNever();
    expectTypeOf<DaemonStatusReportLevel>().not.toBeNever();
    expectTypeOf<DaemonStatusReportSection>().not.toBeNever();
    expectTypeOf<DaemonStatusReportSession>().not.toBeNever();
  });

  // 【補足】複数ワークスペースのセッション一覧を 1 リクエストでまとめて取得する API の型を固定する。
  // 結果はワークスペースごとに成功ページかエラーのどちらか（ユニオン型）になる。
  it('exposes batched session catalogs at the public entry', () => {
    expect(typeof Public.DaemonClient.prototype.listSessionsCatalog).toBe(
      'function',
    );
    expectTypeOf<DaemonSessionCatalogWorkspace>().toEqualTypeOf<{
      workspace: string;
      cursor?: string;
    }>();
    expectTypeOf<DaemonSessionCatalogRequest>().toEqualTypeOf<{
      workspaces: 'all' | DaemonSessionCatalogWorkspace[];
      options?: Omit<
        Public.DaemonSessionListPageOptions,
        'cursor' | 'liveOnly'
      >;
      includeGroups?: boolean;
    }>();
    expectTypeOf<DaemonSessionCatalogPage>().toEqualTypeOf<{
      sessions: Public.DaemonSessionSummary[];
      nextCursor?: string;
      liveMergeFailed?: boolean;
      truncated?: boolean;
      workspace: string;
      workspaceId: string;
      cwd: string;
      groups?: Public.DaemonSessionGroupCatalog;
    }>();
    expectTypeOf<DaemonSessionCatalogError>().toEqualTypeOf<{
      workspace: string;
      workspaceId?: string;
      cwd?: string;
      error: { code: string; message: string; status: number };
    }>();
    expectTypeOf<DaemonSessionCatalogResult>().toEqualTypeOf<{
      workspaces: Array<DaemonSessionCatalogPage | DaemonSessionCatalogError>;
    }>();
    expectTypeOf<DaemonClient['listSessionsCatalog']>().toEqualTypeOf<
      (
        request: DaemonSessionCatalogRequest,
        opts?: { signal?: AbortSignal; timeoutMs?: number },
      ) => Promise<DaemonSessionCatalogResult>
    >();
  });

  it('parses every kind of background turn a daemon emits', () => {
    // A consumer built against an older SDK would reject a kind it has
    // never seen and lose the turn, so every kind the daemon can emit has
    // to be listed here as well as in the type.
    //
    // 日本語
    // 古い SDK でビルドされた利用者は、見たことのない kind を拒否してそのターンを失ってしまう。
    // そのため daemon が送出し得るすべての kind を、型だけでなくここ（パーサーの許可リスト）にも列挙しておく必要がある。
    // 【補足】最後の 'something-else' のように未知の kind は undefined（解析失敗）になることも確認している。
    for (const kind of [
      'agent',
      'monitor',
      'shell',
      'workflow',
      'peer',
    ] as const) {
      expect(
        Public.parseDaemonBackgroundTurn({
          turnId: 't1',
          taskId: 'k1',
          kind,
          startedAt: 1,
        }),
      ).toMatchObject({ kind });
    }
    expect(
      Public.parseDaemonBackgroundTurn({
        turnId: 't1',
        taskId: 'k1',
        kind: 'something-else',
        startedAt: 1,
      }),
    ).toBeUndefined();
  });

  it('exposes the workspace session live-state surface at the public entry', () => {
    expect(typeof Public.parseDaemonBackgroundTurn).toBe('function');
    // The prototype checks execute under vitest (type-only imports are
    // erased). The type shape assertions pin the wire contract via the
    // package typecheck, which compiles this file through
    // tsconfig.test-fence.json — the default tsconfig excludes test/.
    //
    // 日本語
    // prototype のチェックは vitest 上で実行される（型のみの import は消えるため）。
    // 型の形のアサーションは、パッケージの typecheck がこのファイルを tsconfig.test-fence.json 経由で
    // コンパイルすることでワイヤ契約を固定する。既定の tsconfig は test/ を対象外にしている。
    expect(
      typeof Public.DaemonClient.prototype.getWorkspaceSessionLiveState,
    ).toBe('function');
    expect(
      typeof Public.WorkspaceDaemonClient.prototype.getSessionLiveState,
    ).toBe('function');
    expectTypeOf<DaemonSessionCatalogVersion>().toEqualTypeOf<{
      generation: string;
      revision: number;
    }>();
    expectTypeOf<DaemonSessionLiveState>().toEqualTypeOf<{
      sessionId: string;
      clientCount: number;
      hasActivePrompt: boolean;
      activeWorkState?: 'active' | 'idle' | 'unknown' | 'unsupported';
      backgroundTurn?: Public.DaemonBackgroundTurn;
      hasRunningBackgroundTasks?: boolean;
      isWaitingForPermission: boolean;
      isWaitingForUserQuestion: boolean;
      hasTurnError?: boolean;
      updatedAt?: string;
    }>();
    expectTypeOf<DaemonWorkspaceSessionLiveState>().toEqualTypeOf<{
      v: 1;
      catalogVersion: DaemonSessionCatalogVersion;
      sessions: DaemonSessionLiveState[];
    }>();
    expect(typeof Public.DaemonClient.prototype.getSessionsLiveState).toBe(
      'function',
    );
    expectTypeOf<DaemonSessionLiveStateBatchRequest>().toEqualTypeOf<{
      workspaces: string[];
    }>();
    expectTypeOf<DaemonSessionLiveStateBatchSnapshot>().toEqualTypeOf<{
      workspace: string;
      workspaceId: string;
      cwd: string;
      v: 1;
      catalogVersion: DaemonSessionCatalogVersion;
      sessions: DaemonSessionLiveState[];
    }>();
    expectTypeOf<DaemonSessionLiveStateBatchError>().toEqualTypeOf<{
      workspace: string;
      workspaceId?: string;
      cwd?: string;
      error: { code: string; message: string; status: number };
    }>();
    expectTypeOf<DaemonSessionLiveStateBatchResult>().toEqualTypeOf<{
      workspaces: Array<
        DaemonSessionLiveStateBatchSnapshot | DaemonSessionLiveStateBatchError
      >;
    }>();
    expectTypeOf<DaemonClient['getSessionsLiveState']>().toEqualTypeOf<
      (
        request: DaemonSessionLiveStateBatchRequest,
        opts?: { signal?: AbortSignal; timeoutMs?: number },
      ) => Promise<DaemonSessionLiveStateBatchResult>
    >();
  });

  // 【補足】daemon 再起動後に中断されたセッションを一覧・まとめて再開する API の型を固定する。
  // confirmToolTurn は、ツール実行途中で止まったターンを再開してよいかの明示的な確認フラグ。
  it('exposes the restart recovery batch surface', () => {
    expect(typeof Public.DaemonClient.prototype.getRestartRecoveries).toBe(
      'function',
    );
    expect(typeof Public.DaemonClient.prototype.continueRestartRecoveries).toBe(
      'function',
    );
    expectTypeOf<DaemonRestartRecoveryBatchRequest>().toEqualTypeOf<{
      workspaces: string[];
      sinceMs?: number;
    }>();
    expectTypeOf<DaemonRestartRecoveryContinueRequest>().toEqualTypeOf<{
      sessions: Array<{ workspace: string; sessionId: string }>;
      confirmToolTurn?: boolean;
    }>();
    expectTypeOf<DaemonRestartRecoveryContinueResult['status']>().toEqualTypeOf<
      | 'accepted'
      | 'not_continuable'
      | 'confirmation_required'
      | 'rejected'
      | 'error'
    >();
    expectTypeOf<DaemonClient['getRestartRecoveries']>().toEqualTypeOf<
      (
        request: DaemonRestartRecoveryBatchRequest,
        opts?: { signal?: AbortSignal; timeoutMs?: number },
      ) => Promise<DaemonRestartRecoveryBatchResult>
    >();
  });

  it('exposes the PR 21 auth device-flow surface at the public entry', () => {
    // PR #4255 fold-in 9 review thread #11: the auth surface had
    // been re-exported from `src/daemon/index.ts` but never from
    // the published `src/index.ts`, so SDK consumers got
    // `undefined` for everything except `client.auth.start()`
    // (which traveled through the already-exported `DaemonClient`).
    //
    // 日本語
    // PR #4255 のレビュー指摘: 認証（デバイスフロー）関連の API は `src/daemon/index.ts` からは再 export されていたが、
    // 公開エントリ `src/index.ts` からは一度も export されていなかった。そのため SDK 利用者には
    // `client.auth.start()`（既に export 済みの `DaemonClient` 経由で届いていた）以外がすべて `undefined` に見えていた。
    // 【補足】デバイスフロー（device flow）は、ブラウザで別途コードを入力してログインする OAuth の方式。
    expect(typeof Public.DaemonAuthFlow).toBe('function');
    expect(typeof Public.reduceDaemonAuthEvent).toBe('function');
    expect(typeof Public.reduceDaemonAuthEvents).toBe('function');
    expect(typeof Public.createDaemonAuthState).toBe('function');
    expect(typeof Public.DEVICE_FLOW_EXPIRY_GRACE_MS).toBe('number');
  });

  it('mirrors the T2.9 errorKind additions in DAEMON_ERROR_KINDS (issue #4514)', () => {
    // The SDK-side `DAEMON_ERROR_KINDS` is hand-mirrored from the
    // serve-side `SERVE_ERROR_KINDS` in `acp-bridge/src/status.ts`.
    // T2.9 added two kinds (`prompt_deadline_exceeded` for the
    // POST /session/:id/prompt 504, `writer_idle_timeout` for the
    // terminal SSE client_evicted frame). Lock them so a future PR
    // that bumps the serve list without touching the SDK list fails
    // here instead of shipping a typed-on-server-but-unknown-on-SDK
    // mismatch.
    //
    // 日本語
    // SDK 側の `DAEMON_ERROR_KINDS` は、サーバー側 `acp-bridge/src/status.ts` の `SERVE_ERROR_KINDS` を
    // 手作業で写したもの。T2.9 で 2 種類が追加された（POST /session/:id/prompt の 504 に対応する
    // `prompt_deadline_exceeded` と、SSE の終端フレーム client_evicted に対応する `writer_idle_timeout`）。
    // 将来サーバー側の一覧だけを増やして SDK 側を更新しない PR が、
    // 「サーバーでは型付きなのに SDK では未知」という不整合を出荷せず、ここで失敗するように固定する。
    expect(Public.DAEMON_ERROR_KINDS).toContain('prompt_deadline_exceeded');
    expect(Public.DAEMON_ERROR_KINDS).toContain('writer_idle_timeout');
    expect(Public.DAEMON_ERROR_KINDS).toContain('restore_timeout');
  });
});

// 【補足】実行時に MCP サーバーが追加／削除されたときの daemon イベントについて、
// 既知イベント一覧への登録と、asKnownDaemonEvent で正しい型に絞り込めることを確認する（drift の保険）。
// 一覧から漏れると、SDK はこのイベントを「未知」として扱い、UI に反映されなくなる。
describe('mcp_server_added event drift insurance', () => {
  it('is exported in DAEMON_KNOWN_EVENT_TYPE_VALUES', () => {
    expect(DAEMON_KNOWN_EVENT_TYPE_VALUES).toContain('mcp_server_added');
  });

  it('asKnownDaemonEvent returns the right discriminator', () => {
    const evt: DaemonEvent = {
      v: 1,
      type: 'mcp_server_added',
      data: {
        name: 'echo',
        transport: 'stdio',
        replaced: false,
        shadowedSettings: false,
        toolCount: 3,
        originatorClientId: 'client-1',
      },
    };
    const known = asKnownDaemonEvent(evt);
    expect(known?.type).toBe('mcp_server_added');
    if (known?.type === 'mcp_server_added') {
      expect(known.data.name).toBe('echo');
      expect(known.data.transport).toBe('stdio');
      expect(known.data.replaced).toBe(false);
      expect(known.data.shadowedSettings).toBe(false);
      expect(known.data.toolCount).toBe(3);
      expect(known.data.originatorClientId).toBe('client-1');
    }
  });
});

describe('mcp_server_removed event drift insurance', () => {
  it('is exported in DAEMON_KNOWN_EVENT_TYPE_VALUES', () => {
    expect(DAEMON_KNOWN_EVENT_TYPE_VALUES).toContain('mcp_server_removed');
  });

  it('asKnownDaemonEvent returns the right discriminator', () => {
    const evt: DaemonEvent = {
      v: 1,
      type: 'mcp_server_removed',
      data: {
        name: 'echo',
        wasShadowingSettings: true,
        originatorClientId: 'client-2',
      },
    };
    const known = asKnownDaemonEvent(evt);
    expect(known?.type).toBe('mcp_server_removed');
    if (known?.type === 'mcp_server_removed') {
      expect(known.data.name).toBe('echo');
      expect(known.data.wasShadowingSettings).toBe(true);
      expect(known.data.originatorClientId).toBe('client-2');
    }
  });
});

// 【補足】実行時の MCP サーバー追加／削除 API のリクエスト・結果型が、想定どおりのオブジェクトを
// 受け入れることを確認する（代入できなければ tsc エラー）。
// 'add soft-refuse' は追加を拒否せず「スキップした」と返すケース（例: ツール数の予算超過の警告のみ）。
describe('runtime MCP add/remove SDK types', () => {
  it('request type compiles', () => {
    const req: DaemonRuntimeMcpAddRequest = {
      name: 'echo',
      config: {
        command: 'node',
        args: ['echo.js'],
        type: 'stdio',
        appResourceMaxBytes: 4_194_304,
        appResourceTimeoutMs: 30_000,
      },
      displayName: 'Echo Server',
    };
    expect(req.name).toBe('echo');
  });

  it('add result has right shape', () => {
    const res: DaemonRuntimeMcpAddResult = {
      name: 'echo',
      transport: 'stdio',
      replaced: false,
      shadowedSettings: false,
      toolCount: 0,
      originatorClientId: 'client-x',
    };
    expect(res.replaced).toBe(false);
  });

  it('add soft-refuse has right shape', () => {
    const res: DaemonRuntimeMcpAddResult = {
      name: 'echo',
      skipped: true,
      reason: 'budget_warning_only',
    };
    expect(res.skipped).toBe(true);
  });

  it('remove result has right shape', () => {
    const res: DaemonRuntimeMcpRemoveResult = {
      name: 'echo',
      removed: true,
      wasShadowingSettings: false,
      originatorClientId: 'client-x',
    };
    expect(res.removed).toBe(true);
  });
});

describe('daemon UI debug-reason public surface', () => {
  it('pins the union shipped by @qwen-code/sdk/daemon', () => {
    // A type-only guard would not hold here: vitest transpiles through
    // esbuild, which erases `export type` without checking it, and this
    // package's tsconfig excludes `test/`, so nothing type-checks this file.
    // The union therefore ships as a closed enum value — matching
    // DAEMON_ERROR_KINDS and friends — and the runtime assertion below is
    // what actually fails if the re-export is dropped or the members drift.
    //
    // 日本語
    // 型だけのガードではここは守れない: vitest は esbuild でトランスパイルし、`export type` を検査せずに消す。
    // さらにこのパッケージの tsconfig は `test/` を除外しているので、このファイルを型チェックするものが無い。
    // そこでこのユニオン型は、DAEMON_ERROR_KINDS 等と同様に閉じた列挙の「値」としても配布しており、
    // 再 export が消えたりメンバーがずれたりしたときに実際に失敗するのは、下の実行時アサーションである。
    // 【注意: 実装との差異】現在は tsconfig.test-fence.json がこのファイルを含んでおり、
    // `npm run typecheck`（tsc --noEmit -p tsconfig.test-fence.json）で型チェックされる。
    // 「何も型チェックしない」という記述は test-fence 導入前の状況と思われる【推測】。
    expect(DAEMON_UI_DEBUG_REASONS).toEqual([
      'unrecognized_event',
      'unrecognized_session_update',
      'malformed_payload',
    ]);
    expectTypeOf<DaemonEntryUiDebugReason>().toEqualTypeOf<
      'unrecognized_event' | 'unrecognized_session_update' | 'malformed_payload'
    >();
  });
});

describe('unrecognized-diagnostic sidechannel public surface (#8823)', () => {
  it('pins the routed reason subset as a runtime value', () => {
    // Same esbuild-erasure hazard as DAEMON_UI_DEBUG_REASONS: the router
    // keys on this array at runtime, so it must ship as a value, and the
    // subset must stay inside the parent union.
    //
    // 日本語
    // DAEMON_UI_DEBUG_REASONS と同じく esbuild による型消去の危険がある: ルーター（振り分け処理）は
    // 実行時にこの配列をキーにするので値として配布しなければならず、またこの部分集合は
    // 親のユニオン型の範囲内に留まっていなければならない。
    expect(DAEMON_UI_UNRECOGNIZED_DIAGNOSTIC_REASONS).toEqual([
      'unrecognized_event',
      'unrecognized_session_update',
    ]);
    for (const reason of DAEMON_UI_UNRECOGNIZED_DIAGNOSTIC_REASONS) {
      expect(DAEMON_UI_DEBUG_REASONS).toContain(reason);
    }
    expectTypeOf<DaemonEntryUnrecognizedDiagnosticReason>().toEqualTypeOf<
      'unrecognized_event' | 'unrecognized_session_update'
    >();
  });

  it('routes every unrecognized_*-prefixed debug reason (#8823)', () => {
    // Membership is what the router tests, but Web Shell hides debug blocks
    // by the `unrecognized_` prefix — so any reason added to
    // DAEMON_UI_DEBUG_REASONS under that prefix must join the routed
    // subset, otherwise those frames fall through to `appendStatusBlock`
    // (finalizing the streaming block, consuming the maxBlocks budget)
    // while renderers hide the resulting block: the #8823 symptoms,
    // invisible until usage-loss reports arrive.
    //
    // 日本語
    // ルーターが判定に使うのは配列への所属だが、Web Shell はデバッグ用ブロックを `unrecognized_` という
    // 接頭辞で非表示にしている。したがって DAEMON_UI_DEBUG_REASONS にその接頭辞で追加した理由は、
    // 必ず振り分け対象の部分集合にも加えなければならない。そうしないと、そのフレームは
    // `appendStatusBlock` に流れ（ストリーミング中のブロックを確定させ、maxBlocks の上限枠を消費する）、
    // しかもできたブロックはレンダラーで非表示になる。これが #8823 の症状で、
    // 「表示が消えた」という利用者からの報告が来るまで気付けない。
    for (const reason of DAEMON_UI_DEBUG_REASONS) {
      if (!reason.startsWith('unrecognized_')) continue;
      expect(DAEMON_UI_UNRECOGNIZED_DIAGNOSTIC_REASONS).toContain(reason);
    }
  });

  it('reaches the selector and the cap through the daemon entry', () => {
    // The PR's Risk & Scope points adapters at `@qwen-code/sdk/daemon`; an
    // export missing from the barrel is a compile error for every consumer,
    // so pin reachability the way DAEMON_UI_DEBUG_REASONS is pinned.
    //
    // 日本語
    // PR の「リスクと影響範囲」では、アダプター群が `@qwen-code/sdk/daemon` を参照するとしている。
    // バレルから export が欠ければすべての利用者でコンパイルエラーになるので、
    // DAEMON_UI_DEBUG_REASONS と同じやり方で到達可能性を固定する（上限値 50 も含めて）。
    expect(typeof selectUnrecognizedDiagnostics).toBe('function');
    expect(UNRECOGNIZED_DIAGNOSTICS_LIMIT).toBe(50);
    expectTypeOf<DaemonEntryUnrecognizedDiagnostic>().toHaveProperty(
      'debugReason',
    );
  });
});

describe('task executionMode guard public surface', () => {
  it('pins the fail-closed literal whitelist at the daemon entry', () => {
    // webui's projection (`projectSubagentToolUpdate`) and the web-shell
    // adapter (`daemonToolBlockToToolCall`) both import this guard from
    // @qwen-code/sdk/daemon; a dropped re-export is a compile error for
    // them, and a widened or narrowed literal set silently re-routes live
    // vs recorded classification. Pin the runtime behavior here the way
    // DAEMON_UI_DEBUG_REASONS pins its closed union.
    //
    // 日本語
    // webui の投影処理（`projectSubagentToolUpdate`）と web-shell のアダプター（`daemonToolBlockToToolCall`）は
    // どちらもこのガードを @qwen-code/sdk/daemon から import している。再 export が消えれば両者でコンパイルエラーになり、
    // 許可するリテラルの集合が広がったり狭まったりすると、「ライブ実行」と「記録済み」の分類が気付かれず変わってしまう。
    // そこで DAEMON_UI_DEBUG_REASONS が閉じたユニオンを固定するのと同じ方法で、実行時の振る舞いを固定する。
    // 【補足】fail-closed = 不明な値（'detached'、undefined、数値、オブジェクト等）はすべて false として安全側に倒す。
    expect(typeof isTaskExecutionMode).toBe('function');
    expect(isTaskExecutionMode('foreground')).toBe(true);
    expect(isTaskExecutionMode('background')).toBe(true);
    expect(isTaskExecutionMode('detached')).toBe(false);
    expect(isTaskExecutionMode('')).toBe(false);
    expect(isTaskExecutionMode(undefined)).toBe(false);
    expect(isTaskExecutionMode(42)).toBe(false);
    expect(isTaskExecutionMode({})).toBe(false);
  });
});

// 【補足】ステータスレポートに後から追加された負荷制御（load admission）の情報が、
// オプショナル（undefined 許容）として定義されていること＝古い daemon と互換を保つ追加であることを確認する。
it('mirrors runtime.loadAdmission as an additive optional member', () => {
  expectTypeOf<DaemonStatusReport['runtime']['loadAdmission']>().toEqualTypeOf<
    | {
        enabled: boolean;
        overloaded: boolean;
        reason: string | null;
        loadRatio: number;
        eventLoopLagP99Ms: number;
        sampledAtMs: number;
      }
    | undefined
  >();
});
