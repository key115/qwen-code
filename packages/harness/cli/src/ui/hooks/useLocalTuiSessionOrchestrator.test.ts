/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: useLocalTuiSessionOrchestrator.ts（ローカル TUI のセッション司令塔 Hook）の単体テスト。
// この Hook は packages/harness/cli/src/ui/AppContainer.tsx から呼ばれ、ユーザー入力の受付 → 入力加工
// （スラッシュコマンド / Bash / 画像貼り付け）→ LLM への query() → 結果の履歴表示・トランスクリプト（会話ログ JSONL）保存、
// さらにセッション再開（resume）・分岐（fork）・巻き戻し（rewind）・worktree 切替・タイトル生成・プロンプト候補提示までを束ねる。
// テストの構成:
//   1. 冒頭の vi.hoisted / vi.mock で @qwen-code/core の大半を差し替える（一部は実物を import して挙動を揃える）。
//   2. 小さな純粋関数（buildBashCommandProcessResult など）を個別の describe で検証する。
//   3. 巨大な describe 内で createConfig()（偽 Config）と renderOrchestrator()（Hook を描画して戻り値を取り出す）を使い、
//      Hook の公開メソッド（submitQuery, replaceMessages, rewind 系など）を呼んで副作用を検証する。
// Java で言えば「巨大なサービスクラスを Mockito で依存を全部モックして結合テストする」イメージに近い。

import { mkdtempSync, mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';
import React, { type MutableRefObject } from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  initializeI18nService,
  resetI18nService,
} from '../../../../core/src/i18n/index.js';
import { StreamingToolExecutor } from '../../../../core/src/tool-executor/index.js';
import { watch } from 'chokidar';
import type { CompressOptions } from '../../../../core/src/compression-v2/pipeline.js';
import type { ModelSelectContext } from '../../../../core/src/provider/model/modelSelectContext.js';
import { testModelResolution } from '../../../../core/src/test-utils/model-resolution.js';
import {
  ModelNotAvailableError,
  ModelNotFoundError,
} from '../../../../core/src/utils/httpErrors.js';
import {
  fixedSelection,
  withSessionSelection,
} from '../../../../core/src/test-utils/request-model.js';
import { createAttachmentMessage } from '../../../../core/src/attachments/factory.js';
import { EnvironmentAttachment } from '../../../../core/src/attachments/models/environment-attachment.js';
import { SessionContextAttachment } from '../../../../core/src/attachments/models/session-context-attachment.js';
import { createFileChangedWatcher } from '../../../../core/src/hooks/fileChangedWatcher.js';
import type { HookRegistry } from '../../../../core/src/hooks/hookRegistry.js';
import type { HookEventHandler } from '../../../../core/src/hooks/hookEventHandler.js';

import { cloneUsage } from '../../../../core/src/protocol/provider/empty-usage.js';
import * as Shell from '../../../../core/src/utils/Shell.js';
import { worktreeSessionService } from '../../../../core/src/services/worktreeSessionService.js';
import { FileHistoryManager as RealFileHistoryManager } from '../../../../core/src/file-history/file-history.js';
import { runWithWorkspaceTransition } from '../../../../core/src/utils/workspaceTransition.js';
import { TranscriptStore } from '../../../../core/src/services/transcript/store.js';
import { TranscriptRepository } from '../../../../core/src/services/transcript/repository.js';
import { nodeTranscriptFileSystem } from '../../../../core/src/services/transcript/append-channel.js';
import {
  applyPostCompact,
  AuthType,
  type AttachmentToolUseContext,
  type Config,
  createAttachmentContext,
  createTurnPromptResolver,
  buildStartupMemoryPrefix,
  countRequestTokens,
  sessionStatsService,
  type FileHistoryManager,
  type Message,
  type ModelConfig,
  type PromptBuildResult,
  type TurnPromptResolver,
  type WorktreeSettings,
  executeUserInput,
  ensureConfigReadyForRequest,
  getAttachmentMessages,
  getSkillListingConfig,
  getModelVisibleSkillsForTools,
  generateSessionTitleForCurrentSession,
  HookEventName,
  isVisionSupportedModel,
  isChainParticipant,
  isCommandStyleUserPromptText,
  isHumanTaskInputMessage,
  isTitleEligibleAssistantMessage,
  parseAndFormatApiErrorMessage,
  formatApiErrorDisplayMessage,
  materializePastedContents,
  migrateLegacyWorktreeTranscript,
  processPastedImages,
  query,
  seedStartupStaticMemoryFileReadState,
} from '@qwen-code/core';
import type { LoadedSettings } from '../../config/settings.js';
import { renderHook } from '../../test-utils/render.js';
import { waitFor } from '../../test-utils/async.js';
import { MessageType, StreamingState } from '../types.js';
import { createSessionUiBinding } from '../session/prepareSessionUi.js';
import {
  NOOP_RUNTIME_PROJECTION,
  type LocalTuiSessionOrchestratorResult,
  type RuntimeProjectionController,
} from './localSession.shared.js';
import {
  buildBashCommandProcessResult,
  createRuntimeMessageUuidDeduplicator,
  createTurnPromptResolverAfterRegistryReady,
  isChildScopedQueryEvent,
  useLocalTuiSessionOrchestrator,
} from './useLocalTuiSessionOrchestrator.js';

// 【補足】ファイル変更監視（FileChanged フック用）の実物インスタンス。各テスト後に dispose して監視を残さない。
const fixtureFileWatcher = createFileChangedWatcher();

// 【補足】エラーメッセージ等が i18n（多言語化）カタログを使うため、テストごとに初期化・リセットする。
beforeEach(() => initializeI18nService());
afterEach(() => resetI18nService());

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される（ファイル先頭へ巻き上げられる）。
// vi.mock() のファクトリ内から参照するモック関数は、こうして hoisted で作っておかないと未初期化エラーになる。
// 外部 import（AGENTS.md 等の @import）の永続承認を保存する関数のモック。false を返すと「保存失敗」を表す。
const mockApproveExternalImportsForProject = vi.hoisted(() =>
  vi.fn(() => true),
);

// 【補足】@qwen-code/core モック群が共有する可変状態とスパイの置き場。
// - *Instances 配列: モッククラス（FileHistoryManager / SessionStateStore / トランスクリプト書き込み器など）が
//   new されるたびに自分を push し、テスト側から「何回・どの引数で生成されたか」を検査できるようにする。
// - cwd / originalCwd: setCwd / setOriginalCwd のモックが書き換える疑似的な作業ディレクトリ。
// - vi.resetModules(): 他テストで読み込まれたモジュールキャッシュを捨て、モック適用済みの状態で読み直させる。
const coreMocks = vi.hoisted(() => {
  vi.resetModules();
  return {
    cwd: process.cwd(),
    compressionPipelineInstances: [] as Array<{
      compress: ReturnType<typeof vi.fn>;
      options: { target: string; modelProviderManager: unknown };
    }>,
    fileHistoryManagerInstances: [] as Array<{
      args: {
        cwd: string;
        sessionId: string;
        enabled: boolean;
        acceptLegacySnapshots?: boolean;
      };
      makeSnapshot: ReturnType<typeof vi.fn>;
      reset: ReturnType<typeof vi.fn>;
      rehydrateFromResume: ReturnType<typeof vi.fn>;
      setRecorder: ReturnType<typeof vi.fn>;
      setSessionId: ReturnType<typeof vi.fn>;
    }>,
    restoreInvokedSkillsFromTranscript: vi.fn(),
    applyResumeWorktreeState: vi.fn(),
    rehydrateFileHistory: vi.fn(async (_options?: unknown) => undefined),
    originalCwd: process.cwd(),
    bindSessionUsagePersistence: vi.fn(
      async (): Promise<() => Promise<void>> => async () => undefined,
    ),
    flushSessionUsage: vi.fn(async () => undefined),
    executeConversationRewind: vi.fn(),
    sessionStateStoreInstances: [] as Array<{
      args: { projectRoot: string; sessionId: string };
      setWorkspaceDirectories: ReturnType<typeof vi.fn>;
    }>,
    promptAssemblerContexts: [] as unknown[],
    setWorkspaceDirectoriesImpl: vi.fn(
      async (_directories: readonly string[]): Promise<void> => undefined,
    ),
    transcriptWriterInstances: [] as Array<{
      args: { cwd: string; filePath: string; sessionId: string };
      adoptMainParentUuid: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
      getSessionId: () => string;
      getSessionFilePath: () => string;
      recordActiveLeaf: ReturnType<typeof vi.fn>;
      recordFileHistorySnapshot: ReturnType<typeof vi.fn>;
      recordMessages?: ReturnType<typeof vi.fn>;
      recordRuntimeConfig?: ReturnType<typeof vi.fn>;
      recordWorktreeState: ReturnType<typeof vi.fn>;
      relocate?: ReturnType<typeof vi.fn>;
    }>,
    getPromptSuggestionFeatureConfig: vi.fn(
      (): import('@qwen-code/core').PromptSuggestionFeatureConfig => ({
        enabled: true,
        mode: 'legacy',
        forkEnabled: false,
      }),
    ),
    subscribePromptSuggestionFeatureGate: vi.fn<
      typeof import('@qwen-code/core').subscribePromptSuggestionFeatureGate
    >(() => undefined),
    tryGeneratePromptSuggestion: vi.fn(),
    capturePromptSuggestionForkSource: vi.fn(),
  };
});

// 【補足】ルート（メインエージェント専用）ツールレジストリのモック。Remote Control の成果物配信ツールなどの登録を記録する。
const rootToolRegistryMocks = vi.hoisted(() => ({
  registerTool: vi.fn(),
  unregisterTool: vi.fn(),
  mainRegistryProviders: [] as unknown[],
}));

// 【補足】組み込みアプリプラグインが提供する「プロンプト候補（次に入力しそうな文の提案）」用の追加指示のモック。
const builtinPluginMocks = vi.hoisted(() => ({
  promptSuggestionContributions: vi.fn(
    (): Array<{
      id: string;
      prompt: string;
    }> => [],
  ),
}));

vi.mock('../../app-plugins/registry.js', () => ({
  getAppPlugins: () => ({
    getAppPluginPromptSuggestionContributions:
      builtinPluginMocks.promptSuggestionContributions,
  }),
}));

// 【補足】chokidar（ファイル監視ライブラリ）を無効化し、テスト中に実ファイル監視を起動しない。
vi.mock('chokidar', () => ({
  watch: vi.fn(() => ({
    on: vi.fn().mockReturnThis(),
    close: vi.fn(async () => undefined),
  })),
}));

// 【補足】@qwen-code/core 全体のモック。方針は次の 3 種類の混在:
//   (a) `(await import('../../../../core/src/...')).X` … 実装をそのまま使う（挙動をテストで再現する必要があるもの）
//   (b) vi.fn(...) … 呼び出し記録・戻り値差し替え用のスパイ（query, executeUserInput など主要な境界）
//   (c) 定数やクラスの簡易版 … ブランド名・列挙値・コンストラクタ記録用クラスなど
// 特に query() はエージェントループ本体（LLM 呼び出し + ツール実行）で、各テストが async generator で
// イベント列を yield するよう差し替えて「LLM がこう応答した」状況を作る。
vi.mock('@qwen-code/core', async () => ({
  ...(await import('../../../../core/src/i18n/index.js')),
  backgroundContinuationRegistry: (
    await import(
      '../../../../core/src/tasks/background-continuation-registry.js'
    )
  ).backgroundContinuationRegistry,
  consumeCommandContinuations: (
    await import('../../../../core/src/services/messageQueueManager.js')
  ).consumeCommandContinuations,
  discardCommandContinuations: (
    await import('../../../../core/src/services/messageQueueManager.js')
  ).discardCommandContinuations,
  parseSdkInputBlock: (
    await import('../../../../core/src/engine/headless-projection.js')
  ).parseSdkInputBlock,
  parseAtMentionedPaths: (
    await import(
      '../../../../core/src/attachments/generators/file-generators.js'
    )
  ).parseAtMentionedPaths,
  ENV_RUNNING_ENV: (await import('../../../../core/src/config/brand.js'))
    .ENV_RUNNING_ENV,
  PermissionModeUnavailableError: (
    await import('../../../../core/src/permissions/manager/policy.js')
  ).PermissionModeUnavailableError,
  resolveModelSelectionOverride: (
    await import('../../../../core/src/provider/session-model.js')
  ).resolveModelSelectionOverride,
  modelConfigFromGeneration: (
    await import('../../../../core/src/config/generation-config.js')
  ).modelConfigFromGeneration,
  generationFromModelConfig: (
    await import('../../../../core/src/config/generation-config.js')
  ).generationFromModelConfig,
  isContextWindowSelectionEnabled: () => true,
  isVisionSupportedModel: vi.fn(() => true),
  IMAGE_EXTENSIONS: new Set(['png', 'jpg', 'jpeg', 'webp', 'gif']),
  restoreAttachment: (
    await import('../../../../core/src/attachments/transcript-conversion.js')
  ).restoreAttachment,
  snapshotAttachmentDeltaState: (
    await import('../../../../core/src/attachments/transcript-state.js')
  ).snapshotAttachmentDeltaState,
  createQueryBusinessInfo: vi.fn(
    async (_sessionId, name, id, _source, modelKey) => ({
      id,
      model_key: modelKey,
      name,
      version: '1.0.0',
      product: 'cli',
      type: 'agent',
    }),
  ),
  businessInfoContext: { run: vi.fn((_business, callback) => callback()) },
  isAccountSuspendedError: vi.fn(() => false),
  getErrorMessage: (error: unknown) =>
    error instanceof Error ? error.message : String(error),
  AuthType: {
    QODER_BROWSER: 'qoder-browser',
    QODER_PAT: 'qoder-pat',
  },
  BRAND_CLI_NAME: 'Qwen Code',
  BRAND_CLI_BIN: 'qwen',
  BRAND_ENV_PREFIX: 'QWEN_',
  BRAND_FIXED_ENV_PREFIX: 'QWEN_',
  BRAND_EVENT_PREFIX: 'qwen_',
  BRAND_IGNORE_FILE: '.qwenignore',
  BRAND_NAME: 'Qwen Code',
  buildSlashCommandMetadata: (commandName: string, args?: string) =>
    [
      `<command-message>${commandName}</command-message>`,
      `<command-name>/${commandName}</command-name>`,
      ...(args ? [`<command-args>${args}</command-args>`] : []),
    ].join('\n'),
  CompressionPipeline: class {
    compress = vi.fn();

    constructor(
      readonly options: { target: string; modelProviderManager: unknown },
    ) {
      coreMocks.compressionPipelineInstances.push(this);
    }
  },
  CompressionStatus: {
    COMPRESSED: 'compressed',
    DISABLED: 'disabled',
    FAILED: 'failed',
    NOOP: 'noop',
  },
  ConversationRewindError: class ConversationRewindError extends Error {
    constructor(
      readonly code: string,
      message: string,
    ) {
      super(message);
      this.name = 'ConversationRewindError';
    }
  },
  CoreToolCallStatus: {
    Canceled: 'canceled',
    Error: 'error',
    Success: 'success',
  },
  CoreEvent: {
    MemoryChanged: 'MemoryChanged',
    PermissionModeChanged: 'PermissionModeChanged',
  },
  ExitCodes: {
    FATAL_CANCELLATION_ERROR: 130,
    SUCCESS: 0,
  },
  ENV_PAT: 'GEMINI_API_KEY',
  ENV_BASH_PATH: 'QWEN_BASH_PATH',
  ENV_SHELL_PREFIX: 'QWEN_SHELL_PREFIX',
  ENV_GIT_BASH_PATH: (await import('../../../../core/src/config/brand.js'))
    .ENV_GIT_BASH_PATH,
  ENV_SHELL_PREFIX_COMPAT: 'CLAUDE_CODE_SHELL_PREFIX',
  HookEventName: {
    SessionStart: 'SessionStart',
    UserPromptSubmit: 'UserPromptSubmit',
  },
  DEFAULT_LIFECYCLE_OBSERVER_TIMEOUT_MS: 1000,
  DEFAULT_MAX_TURNS: 100,
  DEFAULT_CHAT_MODEL_MAX_ATTEMPTS: (
    await import('../../../../core/src/config/modelRequestConfig.js')
  ).DEFAULT_CHAT_MODEL_MAX_ATTEMPTS,
  DEFAULT_CONTEXT_FILENAME: 'AGENTS.md',
  DEFAULT_MODEL_CONFIGS: { aliases: {} },
  DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD: 40_000,
  DefaultHookCoordinator: class {
    dispose = vi.fn();
  },
  DefaultI18nCatalog: (
    await import('../../../../core/src/i18n/default-i18n-catalog.js')
  ).DefaultI18nCatalog,
  // 【補足】ファイル履歴（ツールが編集したファイルのバックアップ。rewind 時の復元に使う）の管理クラス。
  // 実クラスを継承しつつ主要メソッドをスパイに置き換え、生成引数（cwd / sessionId / レガシースナップショット受け入れ可否）を
  // coreMocks.fileHistoryManagerInstances に記録する。
  FileHistoryManager: class extends (
    await import('../../../../core/src/file-history/file-history.js')
  ).FileHistoryManager {
    args: {
      cwd: string;
      sessionId: string;
      enabled: boolean;
      acceptLegacySnapshots?: boolean;
    };
    override makeSnapshot = vi.fn(async () => undefined);
    override reset = vi.fn();
    override rehydrateFromResume = vi.fn((options: unknown) =>
      coreMocks.rehydrateFileHistory(options),
    );
    override setRecorder = vi.fn();
    override setSessionId = vi.fn();

    constructor(args: {
      cwd: string;
      sessionId: string;
      enabled: boolean;
      acceptLegacySnapshots?: boolean;
    }) {
      super(args);
      this.args = args;
      coreMocks.fileHistoryManagerInstances.push(this);
    }
  },
  NoopHookCoordinator: class {
    dispose = vi.fn();
  },
  RequestPreparationTiming: (
    await import('../../../../core/src/model-request/preparation-timing.js')
  ).RequestPreparationTiming,
  ROOT_TOOL_CALL_SCOPE_ID: 'root-scheduler',
  REMOVED_MODEL_GENERATION_FIELDS: [],
  REMOVED_PROVIDER_MODEL_FIELDS: [],
  SHELL_TOOL_NAME: 'Bash',
  // 【補足】セッションごとの状態ファイル（<sessionId>.state.json、ワークスペースのディレクトリ一覧など）を保存するクラスの簡易版。
  // setWorkspaceDirectories は coreMocks.setWorkspaceDirectoriesImpl に委譲するので、テストで失敗・保留を注入できる。
  SessionStateStore: class {
    args: { projectRoot: string; sessionId: string };
    setWorkspaceDirectories = vi.fn((directories: readonly string[]) =>
      coreMocks.setWorkspaceDirectoriesImpl(directories),
    );

    constructor(args: { projectRoot: string; sessionId: string }) {
      this.args = args;
      coreMocks.sessionStateStoreInstances.push(this);
    }

    getSessionStatePath() {
      return nodePath.join(
        this.args.projectRoot,
        `${this.args.sessionId}.state.json`,
      );
    }
  },
  Storage: class {
    static getGlobalConfigDir() {
      return nodePath.join(tmpdir(), '.qwen');
    }

    static getGlobalSettingsPath() {
      return nodePath.join(this.getGlobalConfigDir(), 'settings.json');
    }
  },
  SystemPromptAssembler: class {
    clearCache = vi.fn();

    constructor(options: { sessionId: string }) {
      coreMocks.promptAssemblerContexts.push(options.sessionId);
    }
  },
  ToolConfirmationOutcome: {
    Cancel: 'cancel',
    ProceedAlways: 'proceed_always',
    ProceedOnce: 'proceed_once',
  },
  TASK_UPDATE_TOOL_NAME: 'task_update',
  WRITE_TODOS_TOOL_NAME: 'write_todos',
  applyPostCompact: vi.fn(),
  buildSystemPromptForTurn: vi.fn(async () => ''),
  buildSystemPromptResultForTurn: vi.fn(async (_assembler, options) =>
    options.resolvedSource?.source === 'default'
      ? { text: '', source: 'default', bundle: 'full' }
      : { text: '', source: options.resolvedSource?.source ?? 'default' },
  ),
  checkExhaustive: vi.fn((value) => {
    throw new Error(`Unexpected value: ${String(value)}`);
  }),
  clearSystemContext: vi.fn(),
  clearSessionPromptCaches: vi.fn(),
  cloneUsage: vi.fn((usage) => usage),
  coreEvents: {
    emitFeedback: vi.fn(),
    off: vi.fn(),
    on: vi.fn(),
  },
  countAiTitleCadenceHumanPromptMessages: vi.fn(() => 0),
  createCache: vi.fn(() => {
    const values = new Map<unknown, unknown>();
    return {
      clear: () => values.clear(),
      getOrCreate: (key: unknown, factory: () => unknown) => {
        if (!values.has(key)) {
          values.set(key, factory());
        }
        return values.get(key);
      },
    };
  }),
  createAssistantMessage: vi.fn((text = '') => ({
    message: { content: [{ text, type: 'text' }] },
    type: 'assistant',
    uuid: 'assistant-message',
  })),
  createAttachmentContext: vi.fn((cwd: string, agentId?: string) => ({
    agentId,
    announcedAgentTypes: new Set(),
    announcedLazyMcpTools: new Set(),
    announcedMcpInstructionServers: new Set(),
    cwd,
    isFirstTurnSeedDone: false,
    loadedNestedMemoryPaths: new Set(),
    pendingHookAttachments: [],
    pendingHookOutputs: [],
    readFileState: new Map(),
    seenSessionStartHookOutputs: new Set(),
    sentSkillNames: new Map(),
  })),
  // 【補足】resume 時に、トランスクリプト中の添付（attachment）メッセージから添付コンテキストの状態を復元する処理の簡易版。
  // 1. 既に通知済みのスキル名（skill_listing）を sentSkillNames に戻す → 同じスキル一覧を LLM に二重送信しない。
  // 2. SessionStart フックの出力を指紋（JSON 文字列）として記録 → 再開後に同じ SessionStart 文脈を重複注入しない。
  restoreAttachmentTranscriptState: vi.fn(
    (
      ctx: AttachmentToolUseContext,
      messages: Array<{
        type?: string;
        attachment?: Record<string, unknown>;
      }>,
    ) => {
      ctx.sentSkillNames.clear();
      ctx.seenSessionStartHookOutputs.clear();
      const names = new Set<string>();
      for (const message of messages) {
        const attachment = message.attachment;
        if (message.type !== 'attachment' || !attachment) continue;
        if (attachment['type'] === 'skill_listing') {
          for (const name of (attachment['names'] as string[]) ?? []) {
            names.add(name);
          }
        }
        if (
          attachment['type'] === 'hook_output' &&
          attachment['hookEventName'] === 'SessionStart'
        ) {
          ctx.seenSessionStartHookOutputs.add(
            JSON.stringify(attachment['output']),
          );
        }
      }
      if (names.size > 0) {
        ctx.sentSkillNames.set(ctx.agentId ?? 'main', names);
      }
    },
  ),
  restoreInvokedSkillsFromTranscript:
    coreMocks.restoreInvokedSkillsFromTranscript,
  // Mirrors core/attachments/generators/hook-generators.ts: SessionStart
  // payloads already present in restored history are dropped, everything
  // else is queued for the next drain.
  // core/attachments/generators/hook-generators.ts と同じ挙動です。
  // 復元された履歴にある SessionStart のペイロードは除外し、残りは次のキュー処理に回します。
  enqueueHookOutput: vi.fn(
    (
      ctx: AttachmentToolUseContext,
      payload: { hookEventName?: string; output: string },
    ) => {
      if (payload.hookEventName === 'SessionStart') {
        const fingerprint = JSON.stringify(payload.output);
        if (ctx.seenSessionStartHookOutputs.has(fingerprint)) return;
        ctx.seenSessionStartHookOutputs.add(fingerprint);
      }
      ctx.pendingHookOutputs.push(
        payload as AttachmentToolUseContext['pendingHookOutputs'][number],
      );
    },
  ),
  buildStartupMemoryPrefix: vi.fn(() => []),
  createStartupMemoryContext: vi.fn(() => Object.freeze({})),
  createTurnPromptResolver: vi.fn(
    async () => async () =>
      ({ blocks: [], source: 'default', bundle: 'full' }) as const,
  ),
  // Mirrors core/compact-request-resolver.ts: memoized compact resolve,
  // direct-connection lock-step, degrade-to-parent on failure, rethrow cancellation.
  // core/compact-request-resolver.ts と同じ挙動です。
  // 圧縮の解決結果を再利用し、直接接続と処理の進行を揃えます。
  // 失敗時は親に処理を戻し、キャンセルは再送出します。
  createCompactRequestResolver: (
    await vi.importActual<
      typeof import('../../../../core/src/core/compact-request-resolver.js')
    >('../../../../core/src/core/compact-request-resolver.js')
  ).createCompactRequestResolver,
  createSyntheticUserCaveatMessage: vi.fn((text = '') => ({
    message: { content: [{ text, type: 'text' }] },
    type: 'user',
    uuid: 'synthetic-user-message',
  })),
  createSystemMessage: vi.fn((text = '') => ({
    content: text,
    role: 'system',
    type: 'system',
  })),
  createUserMessage: vi.fn(
    (text = '', options: Record<string, unknown> = {}) => ({
      message: { content: [{ text, type: 'text' }] },
      type: 'user',
      ...options,
      uuid: options['uuid'] ?? 'user-message',
    }),
  ),
  diagnosticLogger: {
    debugMessage: vi.fn(),
  },
  ensureQwenRuntimeReady: vi.fn(async () => ({ authenticated: true })),
  ensureConfigReadyForRequest: vi.fn(async () => ({
    status: 'ready',
    source: 'local',
    revision: 'test',
  })),
  loadLatestSessionUsage: vi.fn(async () => null),
  countRequestTokens: vi.fn(() => ({ tokens: 0, source: 'estimate' })),
  buildModelProjectionOptions: vi.fn((_config, targetModel) => ({
    targetModel,
  })),
  executeConversationRewind: coreMocks.executeConversationRewind,
  executeUserInput: vi.fn(),
  escapeXml: vi.fn((value: string) => value),
  filterOrphanedImages: vi.fn((messages) => messages),
  generateSessionTitleForCurrentSession: vi.fn(async () => undefined),
  getAttachmentMessages: vi.fn(() => []),
  getSkillListingConfig: vi.fn(() => ({})),
  getModelVisibleSkillsForTools: vi.fn(() => []),
  getContentBlocks: vi.fn(() => []),
  getOriginalCwd: vi.fn(() => coreMocks.originalCwd),
  getSessionTranscriptPath: vi.fn((projectRoot: string, sessionId: string) =>
    nodePath.join(projectRoot, `${sessionId}.jsonl`),
  ),
  getSystemContext: vi.fn(() => undefined),
  // 【補足】パス比較ヘルパーの再実装。realpath でシンボリックリンクを解決し、Unicode 正規化（NFC）してから
  // 「child が parent と同じか配下か」を判定する。worktree 配下判定のテストでシンボリックリンク経由のパスを使うため実物相当が必要。
  isSameOrChildPath: (child: string, parent: string) => {
    const normalize = (p: string) => {
      let resolved: string;
      try {
        resolved = realpathSync(p);
      } catch {
        resolved = p;
      }
      return nodePath.resolve(resolved).normalize('NFC');
    };
    const childNorm = normalize(child);
    const parentNorm = normalize(parent);
    const rel = nodePath.relative(parentNorm, childNorm);
    return (
      rel === '' ||
      (!!rel && !rel.startsWith('..') && !nodePath.isAbsolute(rel))
    );
  },
  normalizePathForCompare: (p: string) => {
    let resolved: string;
    try {
      resolved = realpathSync(p);
    } catch {
      resolved = p;
    }
    return nodePath.resolve(resolved).normalize('NFC');
  },
  normalizePath: (p: string) => nodePath.normalize(p),
  ownsWorktreeLifecycle: (settings: WorktreeSettings) =>
    settings.lifecycle === 'owner',
  homedir: vi.fn(() => tmpdir()),
  isAbortError: vi.fn(
    (error: unknown) => error instanceof Error && error.name === 'AbortError',
  ),
  // 【補足】「ユーザーによるキャンセルか」の判定。中断シグナル（AbortSignal）が aborted か、
  // AbortError / "operation cancelled" 等のメッセージならキャンセル扱い（エラー表示せず静かに終える経路の検証に使う）。
  isCancellationError: vi.fn(
    (error: unknown, signal?: AbortSignal) =>
      signal?.aborted === true ||
      (error instanceof Error &&
        (error.name === 'AbortError' ||
          error.message.toLowerCase().includes('operation cancelled') ||
          error.message.toLowerCase().includes('operation canceled') ||
          error.message.toLowerCase().includes('cancelled by user') ||
          error.message.toLowerCase().includes('canceled by user'))),
  ),
  isChainParticipant: vi.fn(() => false),
  isCommandStyleUserPromptText: vi.fn(() => false),
  isSDKMode: vi.fn(() => false),
  // Only the bits this suite varies; the real rule is unit-tested in core.
  // このスイートで値を変える部分だけを再現します。
  // ルール本体はコアの単体テストで検証しています。
  isHumanTaskInputMessage: vi.fn(
    (message?: { isMeta?: boolean; humanInput?: { mode?: string } }) =>
      message?.humanInput?.mode === 'prompt' && message.isMeta !== true,
  ),
  isTaskTriggeringPrompt: vi.fn(() => false),
  isTitleEligibleAssistantMessage: vi.fn(() => false),
  makeFakeConfig: vi.fn(() => ({})),
  normalizeMessagesForAPI: vi.fn((messages) => messages),
  isContextAttachmentMessage: (
    await vi.importActual<typeof import('@qwen-code/core')>('@qwen-code/core')
  ).isContextAttachmentMessage,
  parseAndFormatApiError: vi.fn((message: unknown) => String(message)),
  parseAndFormatApiErrorMessage: vi.fn((message: unknown) => String(message)),
  findModelInferenceError: (
    await import('../../../../core/src/provider/modelInferenceError.js')
  ).findModelInferenceError,
  getResultErrorCode: (
    await import('../../../../core/src/utils/resultErrorCode.js')
  ).getResultErrorCode,
  resolveErrorPresentation: (
    await import('../../../../core/src/utils/errorPresentation.js')
  ).resolveErrorPresentation,
  QODER_PROVIDER_ID: 'qoder',
  formatApiErrorDisplayMessage: vi.fn(
    (await import('../../../../core/src/utils/errorParsing.js'))
      .formatApiErrorDisplayMessage,
  ),
  parseReasoningEffortLevel: vi.fn((value) => value),
  parseImagePlaceholderIds: vi.fn(() => []),
  materializePastedContents: vi.fn(async (contents) => contents),
  partToString: vi.fn((part) =>
    typeof part === 'string'
      ? part
      : typeof part?.text === 'string'
        ? part.text
        : '',
  ),
  pickQueryOverrides: vi.fn(
    (
      await vi.importActual<
        typeof import('../../../../core/src/commands/types.js')
      >('../../../../core/src/commands/types.js')
    ).pickQueryOverrides,
  ),
  processPastedImages: vi.fn(async () => []),
  query: vi.fn(),
  createQueryEventBus: vi.fn(() => ({ dispose: vi.fn() })),
  getPromptSuggestionFeatureConfig: coreMocks.getPromptSuggestionFeatureConfig,
  isPromptSuggestionPolicyCurrent: (
    await import(
      '../../../../core/src/config-service/features/promptSuggestion.js'
    )
  ).isPromptSuggestionPolicyCurrent,
  subscribePromptSuggestionFeatureGate:
    coreMocks.subscribePromptSuggestionFeatureGate,
  tryGeneratePromptSuggestion: coreMocks.tryGeneratePromptSuggestion,
  capturePromptSuggestionForkSource:
    coreMocks.capturePromptSuggestionForkSource,
  canGeneratePromptSuggestionFork: (
    await import('../../../../core/src/services/promptSuggestionFork.js')
  ).canGeneratePromptSuggestionFork,
  bindSessionUsagePersistence: coreMocks.bindSessionUsagePersistence,
  INTERACTIVE_USAGE_REQUEST_SETTLE_TIMEOUT_MS: 1_500,
  flushSessionUsage: coreMocks.flushSessionUsage,
  recordSessionUsage: vi.fn(),
  recordSessionUsageInMemory: vi.fn(),
  // 【補足】新しいトランスクリプトの先頭に「現在の worktree 状態（無ければ null）」を記録する処理の簡易版。
  // resume 時はこの記録を読んで、どの worktree で作業していたセッションかを判断する。
  recordInitialWorktreeTranscriptState: vi.fn(async (config, writer) => {
    const settings = config.getWorktreeSettings?.();
    await writer.recordWorktreeState(
      settings
        ? {
            originalCwd: settings.originalCwd,
            preEnterOriginalCwd: settings.originalCwd,
            worktreePath: settings.path,
            worktreeCwd: settings.worktreeCwd,
            worktreeName: settings.name,
            sessionId: config.getSessionId(),
            lifecycle: settings.lifecycle,
          }
        : null,
    );
  }),
  migrateLegacyWorktreeTranscript: vi.fn(async (request) => {
    await request.relocate(request.originalCwd);
  }),
  resolveEffectiveAuthType: vi.fn((authType) => authType),
  // 【補足】システムプロンプトの出どころを決める優先順位の再現:
  // override（明示上書き）> agent（メインスレッドのエージェント定義）> custom（ユーザー設定）> default（既定）。
  resolveEffectivePromptSource: vi.fn((options) => {
    if (options.overrideSystemPrompt !== undefined) {
      return { source: 'override', fixedBody: options.overrideSystemPrompt };
    }
    if (options.mainThreadAgentDefinition) {
      return {
        source: 'agent',
        fixedBody: options.mainThreadAgentDefinition.getSystemPrompt(),
      };
    }
    if (options.customSystemPrompt !== undefined) {
      return { source: 'custom', fixedBody: options.customSystemPrompt };
    }
    return { source: 'default' };
  }),
  toTranscriptWorktreeSession: vi.fn((settings, sessionId) => ({
    originalCwd: settings.originalCwd,
    preEnterOriginalCwd: settings.originalCwd,
    worktreePath: settings.path,
    worktreeCwd: settings.worktreeCwd,
    worktreeName: settings.name,
    worktreeBranch: settings.worktreeBranch,
    originalBranch: settings.originalBranch,
    originalHeadCommit: settings.originalHeadCommit,
    sessionId: settings.sessionId ?? sessionId,
    lifecycle: settings.lifecycle,
    hookBased: settings.hookBased,
    enteredExisting: settings.enteredExisting,
  })),
  runLogger: {
    debug: vi.fn(),
    log: vi.fn(),
    warn: vi.fn(),
  },
  sessionIdContext: {
    run: vi.fn((_sessionId, callback) => callback()),
  },
  seedStartupStaticMemoryFileReadState: vi.fn(),
  startupTaskId: vi.fn((taskId: string) => taskId),
  setCwd: vi.fn((cwd: string) => {
    coreMocks.cwd = cwd;
  }),
  runWithWorkspaceTransition: <T>(
    config: Config,
    operation: () => Promise<T>,
  ) => runWithWorkspaceTransition(config, operation),
  setOriginalCwd: vi.fn((cwd: string) => {
    coreMocks.originalCwd = cwd;
  }),
  stripThoughtSignaturesFromMessages: vi.fn((messages) => messages),
  sessionStatsService: {
    clear: vi.fn(),
    getLastPromptTokenCount: vi.fn(() => 0),
    hydrateFromMessages: vi.fn(),
    setLastPromptTokenCount: vi.fn(),
  },
}));

// 【補足】以下は cli パッケージ内の依存のモック。resume 時の worktree 適用、ルートツールレジストリ、
// 成果物提示ツール、外部 import 承認、各種メッセージ描画部品など、Hook 単体の検証に不要な UI/副作用を切り離す。
vi.mock('../../utils/applyResumeWorktreeState.js', () => ({
  applyResumeWorktreeState: coreMocks.applyResumeWorktreeState,
}));

vi.mock('../../session/rootToolRegistry.js', () => ({
  RootToolRegistry: class {
    registerTool = rootToolRegistryMocks.registerTool;
    unregisterTool = rootToolRegistryMocks.unregisterTool;

    constructor(_config: Config, mainRegistryProvider: unknown) {
      rootToolRegistryMocks.mainRegistryProviders.push(mainRegistryProvider);
    }
  },
}));

vi.mock('../../session/artifacts/presentFilesTool.js', () => ({
  PresentFilesTool: class {
    readonly name = 'mcp__qw-builtin__present_files';
    constructor(readonly present: unknown) {}
  },
}));

vi.mock('../../session/artifacts/artifactProtocol.js', () => ({
  PRESENT_FILES_TOOL_NAME: 'mcp__qw-builtin__present_files',
}));

vi.mock('../../config/externalImportApproval.js', () => ({
  approveExternalImportsForProject: mockApproveExternalImportsForProject,
}));

vi.mock('../components/ExternalImportApprovalDialog.js', () => ({
  ExternalImportApprovalChoice: {
    APPROVE: 'approve',
    ALWAYS_APPROVE: 'always_approve',
    REJECT: 'reject',
  },
}));

vi.mock('../components/messages/HookAttachmentMessage.js', () => ({
  buildHookAttachmentHistoryItem: vi.fn(() => null),
  isStopHookEvent: vi.fn(() => false),
}));

vi.mock('../components/messages/StopHookSummaryMessage.js', () => ({
  buildStopHookSummaryHistoryItem: vi.fn(() => null),
}));

vi.mock('./useRuntimeProjection.js', () => ({
  formatSupplementarySystemContent: vi.fn((content: string) => content),
}));

// 【補足】`!` で始まる Bash 入力（TUI から直接シェルを実行する機能）の結果を、会話履歴用メッセージへ変換する関数のテスト。
// 戻り値の shouldQuery が true なら、その出力を踏まえて LLM に続けて応答させる。
// 既定（respondToBashCommands=false）では LLM を呼ばず、「これはユーザーが手動実行したもの」という注意書き
// （synthetic caveat メッセージ）を先頭に付けて記録だけする。
describe('buildBashCommandProcessResult', () => {
  // 【補足】既定設定では、フォアグラウンド実行が完了しても LLM を呼ばないこと。
  it('does not query the model after a foreground command by default', () => {
    const result = buildBashCommandProcessResult({
      kind: 'completed',
      command: 'echo 2',
      displayOutput: '2',
      modelOutput: { stdout: '2', stderr: '' },
      exitCode: 0,
      signal: null,
    });

    expect(result.shouldQuery).toBe(false);
  });

  // 【補足】respondToBashCommands=true なら LLM に続行させ、入力を <bash-input>、出力を <bash-stdout>/<bash-stderr> タグで
  // 包んだ 2 メッセージだけを渡す（注意書きは付けない）。終了コードが 1 でも完了扱いになることも確認している。
  it('continues the model query after a foreground command completes', () => {
    const result = buildBashCommandProcessResult(
      {
        kind: 'completed',
        command: 'echo 2',
        displayOutput: '2',
        modelOutput: { stdout: '2', stderr: 'warning' },
        exitCode: 1,
        signal: null,
      },
      true,
    );

    expect(result.shouldQuery).toBe(true);
    expect(result.messages).toHaveLength(2);
    expect(result.messages[0]).toMatchObject({
      message: { content: [{ text: '<bash-input>echo 2</bash-input>' }] },
    });
    expect(result.messages[1]).toMatchObject({
      message: {
        content: [
          {
            text: '<bash-stdout>2</bash-stdout><bash-stderr>warning</bash-stderr>',
          },
        ],
      },
    });
  });

  // 【補足】応答を明示的に無効化した場合は、注意書き + 入力 + 出力の 3 メッセージを記録し、LLM は呼ばない。
  it('records a completed command without querying when responses are disabled', () => {
    const result = buildBashCommandProcessResult(
      {
        kind: 'completed',
        command: 'echo 2',
        displayOutput: '2',
        modelOutput: { stdout: '2', stderr: '' },
        exitCode: 0,
        signal: null,
      },
      false,
    );

    expect(result.shouldQuery).toBe(false);
    expect(result.messages).toHaveLength(3);
    expect(result.messages[0]).toMatchObject({
      uuid: 'synthetic-user-message',
    });
    expect(result.messages[1]).toMatchObject({
      message: { content: [{ text: '<bash-input>echo 2</bash-input>' }] },
    });
    expect(result.messages[2]).toMatchObject({
      message: {
        content: [
          { text: '<bash-stdout>2</bash-stdout><bash-stderr></bash-stderr>' },
        ],
      },
    });
  });

  // 【補足】it.each は JUnit の @ParameterizedTest 相当。バックグラウンド化・キャンセルされたコマンドは
  // 「完了」していないため、設定に関係なく LLM を呼ばずに記録だけすることを確認する。
  it.each([
    {
      kind: 'backgrounded' as const,
      command: 'sleep 30',
      pid: 123,
      displayOutput: 'backgrounded',
      modelOutput: { stdout: '', stderr: '' },
    },
    {
      kind: 'cancelled' as const,
      command: 'sleep 30',
      displayOutput: 'cancelled',
      modelOutput: { stdout: '', stderr: 'cancelled' },
      timedOut: false,
    },
  ])('records $kind commands without querying the model', (outcome) => {
    const result = buildBashCommandProcessResult(outcome);

    expect(result.shouldQuery).toBe(false);
    expect(result.messages).toHaveLength(3);
    expect(result.messages[0]).toMatchObject({
      uuid: 'synthetic-user-message',
    });
  });
});

// 【補足】query() が流すイベントが「サブエージェント（子）由来か」を判定する関数のテスト。
// parent_tool_use_id（親のツール呼び出し ID）が付いていれば子のイベント。子の出力をメイン会話の表示・履歴に
// 混ぜないための振り分けに使われる。
describe('isChildScopedQueryEvent', () => {
  it('returns false for top-level stream events', () => {
    expect(
      isChildScopedQueryEvent({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: '正文' },
        },
      }),
    ).toBe(false);
  });

  it('returns true for child stream events', () => {
    expect(
      isChildScopedQueryEvent({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: '正文' },
        },
        parent_tool_use_id: 'toolu-parent-1',
      }),
    ).toBe(true);
  });

  it('returns true for child assistant messages', () => {
    expect(
      isChildScopedQueryEvent({
        type: 'assistant',
        parent_tool_use_id: 'toolu-parent-1',
        uuid: 'assistant-1',
        sessionId: 'session-1',
        timestamp: '2026-04-24T00:00:00.000Z',
        message: {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          stop_sequence: null,
          container: null,
          context_management: null,
          model: 'auto',
          content: [{ type: 'text', text: 'child reply' }],
          stop_reason: 'end_turn',
          usage: { ...cloneUsage(), input_tokens: 1, output_tokens: 1 },
        },
      }),
    ).toBe(true);
  });
});

// 【補足】実行時に届くメッセージを UUID で重複排除する関数のテスト。同じメッセージが複数経路（ストリームと履歴同期など）
// から届いても二重表示・二重保存しないために使う。
describe('createRuntimeMessageUuidDeduplicator', () => {
  // 【補足】手順: (1) 既存履歴の UUID は重複扱い (2) 初見の UUID は初回 false・2 回目 true（内部索引に登録される）
  // (3) 履歴配列に外部から push されたものも検出 (4) 履歴配列自体が差し替わったら索引を作り直す（古い 'new-event' は忘れる）。
  it('indexes appended messages and rebuilds after history replacement', () => {
    let messages = [{ uuid: 'existing' }] as Message[];
    const isDuplicate = createRuntimeMessageUuidDeduplicator(() => messages);

    expect(isDuplicate({ uuid: 'existing' })).toBe(true);
    expect(isDuplicate({ uuid: 'new-event' })).toBe(false);
    expect(isDuplicate({ uuid: 'new-event' })).toBe(true);

    messages.push({ uuid: 'external-append' } as Message);
    expect(isDuplicate({ uuid: 'external-append' })).toBe(true);

    messages = [{ uuid: 'replacement' }] as Message[];
    expect(isDuplicate({ uuid: 'new-event' })).toBe(false);
    expect(isDuplicate({ uuid: 'replacement' })).toBe(true);
  });

  // 【補足】UUID の無いメッセージは識別できないので、常に重複ではない（捨てない）扱いにする。
  it('does not deduplicate messages without a UUID', () => {
    const isDuplicate = createRuntimeMessageUuidDeduplicator(() => []);

    expect(isDuplicate({})).toBe(false);
    expect(isDuplicate({})).toBe(false);
  });
});

// 【補足】Hook 本体の統合的なテスト群。名前は「worktree resume rebinding」だが、実際には次の領域をすべて含む:
//   - セッション再開（resume）/ 分岐（fork）時の cwd・Config・トランスクリプト書き込み器の付け替え
//   - 会話の巻き戻し（rewind）とファイル復元、トランスクリプト永続化の失敗・回復
//   - 入力処理（スラッシュコマンド、Bash、画像貼り付け、起動待ち、ポリシー待ち）とターン（1 往復）の排他制御
//   - タイトル自動生成（ai-title）、プロンプト候補、API エラー表示、圧縮（compact）、モデル選択
describe('useLocalTuiSessionOrchestrator worktree resume rebinding', () => {
  const originalCwd = process.cwd();

  // 【補足】各テスト前に全モックの記録・実装を初期状態へ戻す。モックはファイル全体で共有されるため、
  // これが無いと前のテストで差し替えた実装（mockImplementation）や生成記録が次のテストへ漏れて結果が不安定になる。
  beforeEach(async () => {
    const { initializeI18nService } = await import(
      '../../../../core/src/i18n/index.js'
    );
    initializeI18nService();
    coreMocks.compressionPipelineInstances.length = 0;
    builtinPluginMocks.promptSuggestionContributions.mockReset();
    builtinPluginMocks.promptSuggestionContributions.mockReturnValue([]);
    rootToolRegistryMocks.registerTool.mockReset();
    rootToolRegistryMocks.unregisterTool.mockReset();
    rootToolRegistryMocks.mainRegistryProviders.length = 0;
    coreMocks.fileHistoryManagerInstances.length = 0;
    coreMocks.rehydrateFileHistory.mockReset();
    coreMocks.rehydrateFileHistory.mockResolvedValue(undefined);
    coreMocks.promptAssemblerContexts.length = 0;
    coreMocks.bindSessionUsagePersistence.mockReset();
    coreMocks.bindSessionUsagePersistence.mockResolvedValue(
      async () => undefined,
    );
    coreMocks.flushSessionUsage.mockReset();
    coreMocks.flushSessionUsage.mockResolvedValue(undefined);
    coreMocks.executeConversationRewind.mockReset();
    // 【補足】会話巻き戻し（rewind）のコア実装を再現する既定モック。流れ:
    // 1. 書き込み器が無ければ not-ready で拒否
    // 2. adapter.readState() で現在の状態を取り、対象メッセージの位置を探す（無ければ target-not-found）
    // 3. 対象より前を残す計画（plan）を作り、まずトランスクリプトに「新しい末尾（leaf）」を永続化
    // 4. その間に状態が変わっていないか再確認し、変わっていなければ adapter.commit(plan) で画面へ反映
    // 5. 変わっていた・失敗した場合は adapter.restore() と元の leaf の再記録で補償（ロールバック）して再送出
    coreMocks.executeConversationRewind.mockImplementation(
      async ({ targetUuid, writer, adapter }) => {
        // Mirrors the core contract: a missing transcript writer is rejected
        // before the target is even looked up.
        // コアの仕様と同様に、トランスクリプトの書き込み先がない場合は対象の検索前に拒否します。
        if (!writer) {
          throw Object.assign(
            new Error(
              'Conversation Rewind requires an active transcript writer.',
            ),
            { code: 'not-ready' },
          );
        }
        const before = adapter.readState();
        adapter.assertReady(before);
        const targetIndex = before.messages.findIndex(
          (message: Message) => message.uuid === targetUuid,
        );
        if (targetIndex < 0) {
          throw Object.assign(new Error('target not found'), {
            code: 'target-not-found',
          });
        }
        const retainedMessages = before.messages.slice(0, targetIndex);
        const retainedLeafUuid = retainedMessages.at(-1)?.uuid ?? null;
        const plan = {
          target: {
            message: before.messages[targetIndex],
            displayText: targetUuid,
            prefillText: targetUuid,
            inputMode: 'prompt',
          },
          retainedMessages,
          retainedLeafUuid,
        };
        await writer.recordActiveLeaf(retainedLeafUuid, {
          explicit: true,
          rewound: true,
          durable: true,
        });
        try {
          const current = adapter.readState();
          adapter.assertReady(current);
          const unchanged =
            current.sessionId === before.sessionId &&
            current.leafUuid === before.leafUuid &&
            current.guardRevision === before.guardRevision &&
            current.messages.length === before.messages.length &&
            current.messages.every(
              (message: Message, index: number) =>
                message.uuid === before.messages[index]?.uuid,
            );
          if (!unchanged) {
            throw Object.assign(new Error('state changed'), {
              code: 'state-changed',
            });
          }
          adapter.commit(plan);
          return plan;
        } catch (error) {
          adapter.restore();
          await writer.recordActiveLeaf(before.leafUuid, {
            explicit: true,
            rewound: false,
            durable: true,
          });
          throw error;
        }
      },
    );
    coreMocks.sessionStateStoreInstances.length = 0;
    coreMocks.setWorkspaceDirectoriesImpl.mockReset();
    coreMocks.setWorkspaceDirectoriesImpl.mockResolvedValue(undefined);
    coreMocks.transcriptWriterInstances.length = 0;
    coreMocks.restoreInvokedSkillsFromTranscript.mockReset();
    coreMocks.getPromptSuggestionFeatureConfig.mockReset();
    coreMocks.getPromptSuggestionFeatureConfig.mockReturnValue({
      enabled: true,
      mode: 'legacy',
      forkEnabled: false,
    });
    coreMocks.subscribePromptSuggestionFeatureGate.mockReset();
    coreMocks.subscribePromptSuggestionFeatureGate.mockReturnValue(undefined);
    coreMocks.tryGeneratePromptSuggestion.mockReset();
    coreMocks.tryGeneratePromptSuggestion.mockResolvedValue(null);
    coreMocks.capturePromptSuggestionForkSource.mockReset();
    mockApproveExternalImportsForProject.mockReset().mockReturnValue(true);
    vi.mocked(createAttachmentContext).mockClear();
    vi.mocked(generateSessionTitleForCurrentSession).mockReset();
    vi.mocked(generateSessionTitleForCurrentSession).mockResolvedValue(
      undefined,
    );
    coreMocks.applyResumeWorktreeState.mockReset();
    // 【補足】resume 時の worktree 状態適用の既定モック。トランスクリプトに worktree 情報が無ければ
    // 通常セッション（ordinary、レガシーのファイル履歴スナップショットも受け入れる）、あれば worktree を復元（restored）。
    coreMocks.applyResumeWorktreeState.mockImplementation(
      async (_config, state, record) => {
        if (!state) {
          await record(null);
          return {
            status: 'ordinary',
            worktreeSession: null,
            acceptLegacyFileHistorySnapshots: true,
          };
        }
        await record(state);
        return {
          status: 'restored',
          worktreeSession: state,
          acceptLegacyFileHistorySnapshots: false,
        };
      },
    );
    vi.mocked(isChainParticipant).mockReset();
    vi.mocked(isChainParticipant).mockReturnValue(false);
    vi.mocked(query).mockReset();
    vi.mocked(query).mockImplementation(async function* (_options: unknown) {
      // Preserve the async-generator query mock shape while satisfying require-yield.
      // クエリのモックを非同期ジェネレーターのまま保ちつつ、require-yield を満たします。
      yield* [];
      return { reason: 'end_turn' };
    } as never);
    vi.mocked(parseAndFormatApiErrorMessage).mockReset();
    vi.mocked(parseAndFormatApiErrorMessage).mockImplementation((message) =>
      String(message),
    );
    vi.mocked(materializePastedContents).mockClear();
    vi.mocked(processPastedImages).mockReset();

    vi.mocked(getAttachmentMessages).mockReset();
    vi.mocked(getAttachmentMessages).mockResolvedValue([]);
    vi.mocked(getSkillListingConfig).mockReset().mockResolvedValue({});
    vi.mocked(getModelVisibleSkillsForTools).mockReset().mockReturnValue([]);
    vi.mocked(executeUserInput).mockReset();
    vi.mocked(isCommandStyleUserPromptText).mockReset();
    vi.mocked(isCommandStyleUserPromptText).mockReturnValue(false);
    vi.mocked(seedStartupStaticMemoryFileReadState).mockReset();
    vi.mocked(seedStartupStaticMemoryFileReadState).mockReturnValue(0);
  });

  // 【補足】テスト中に process.chdir() で worktree 内へ移動するケースがあるため、必ず元の cwd に戻す。
  afterEach(() => {
    fixtureFileWatcher.disposeFileChangedWatcher();
    process.chdir(originalCwd);
  });

  // 【補足】一時ディレクトリにメインプロジェクト・旧 worktree・移動先 worktree・追加ワークスペース、
  // および旧 worktree 配下へのシンボリックリンクを作るテスト用ヘルパー。worktree 間の resume を実ファイルシステムで再現する。
  function createDirs() {
    const root = mkdtempSync(nodePath.join(tmpdir(), 'qwen-resume-'));
    const mainRoot = nodePath.join(root, 'main');
    const oldWorktreeRoot = nodePath.join(root, 'worktree-old');
    const oldWorktreeChild = nodePath.join(oldWorktreeRoot, 'pkg');
    const targetWorktreeRoot = nodePath.join(root, 'worktree-target');
    const targetWorktreeChild = nodePath.join(targetWorktreeRoot, 'pkg');
    const extraRoot = nodePath.join(root, 'extra');
    const oldWorktreeChildLink = nodePath.join(root, 'worktree-pkg-link');

    mkdirSync(mainRoot, { recursive: true });
    mkdirSync(oldWorktreeChild, { recursive: true });
    mkdirSync(targetWorktreeChild, { recursive: true });
    mkdirSync(extraRoot, { recursive: true });
    symlinkSync(oldWorktreeChild, oldWorktreeChildLink, 'dir');

    return {
      extraRoot,
      mainRoot,
      oldWorktreeChild,
      oldWorktreeChildLink,
      oldWorktreeRoot,
      targetWorktreeChild,
      targetWorktreeRoot,
    };
  }

  // 【補足】query() を「毎ターン 'Done' と答えて正常終了する LLM」に差し替えるヘルパー。
  // isTitleEligibleAssistantMessage を true にして、タイトル自動生成の対象になる応答として扱わせる。
  function mockSuccessfulAssistantTurns(config: Config) {
    let turnIndex = 0;
    vi.mocked(isTitleEligibleAssistantMessage).mockReturnValue(true);
    vi.mocked(query).mockImplementation(async function* () {
      turnIndex += 1;
      const messageId = `assistant-title-response-${turnIndex}`;
      yield {
        type: 'assistant',
        uuid: messageId,
        sessionId: config.getSessionId(),
        timestamp: '2026-07-23T00:00:00.000Z',
        message: {
          id: messageId,
          type: 'message',
          role: 'assistant',
          stop_sequence: null,
          container: null,
          context_management: null,
          model: 'test-model',
          content: [{ type: 'text', text: 'Done' }],
          stop_reason: 'end_turn',
          usage: { ...cloneUsage(), input_tokens: 1, output_tokens: 1 },
        },
      } as Message;
      return { reason: 'end_turn' };
    } as never);
  }

  // 【補足】fork（分岐）で開いたセッションでは、以降のすべての query() に分岐元セッション ID（sourceSessionId）を渡し、
  // 通常の resume に切り替えたらそれを消すこと。分岐元の追跡（使用量やキャッシュの紐付け）が誤ったセッションに残らないため。
  it('passes a branch source to every TUI query in the current process', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    vi.mocked(query).mockImplementation(async function* () {
      yield { type: 'request_start' };
      return { reason: 'end_turn' };
    } as never);
    const { result } = await renderOrchestrator(config);
    await result.current.replaceMessages([], 'fork-session', {
      restoreExistingSession: true,
      setConfigSessionId: true,
      sourceSessionId: 'source-session',
      transcriptProjectRoot: mainRoot,
    });

    await result.current.submitQuery('first fork prompt');
    await result.current.submitQuery('later prompt');

    expect(vi.mocked(query).mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ sourceSessionId: 'source-session' }),
    );
    expect(vi.mocked(query).mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({ sourceSessionId: 'source-session' }),
    );

    // A plain resume carries no source session, which clears the fork source.
    // 通常の再開では元セッションが指定されないため、分岐元を消去します。
    await result.current.replaceMessages([], 'resumed-session', {
      restoreExistingSession: true,
      setConfigSessionId: true,
      transcriptProjectRoot: mainRoot,
    });
    await result.current.submitQuery('ordinary resumed prompt');

    expect(vi.mocked(query).mock.calls[2]?.[0]).toEqual(
      expect.objectContaining({ sourceSessionId: undefined }),
    );
  });

  // createDirs() 在 Windows 上需要创建 worktree symlink，受限环境会 EPERM。
  // createDirs() は Windows ではシンボリックリンク作成が必要で、権限の制限された環境では EPERM になるためスキップする。
  // 【補足】fork 用に事前に書き出されたトランスクリプトでは、ファイル履歴を再度トランスクリプトへ書き込まない
  // （persistToTranscript: false）ことを確認する。二重記録を防ぐため。
  it.skipIf(process.platform === 'win32')(
    'does not persist file history for a prewritten fork transcript',
    async () => {
      const { mainRoot } = createDirs();
      const { config } = createConfig({
        directories: [mainRoot],
        targetDir: mainRoot,
      });
      const { result } = await renderOrchestrator(config);

      await result.current.replaceMessages([], 'fork-session', {
        restoreExistingSession: true,
        setConfigSessionId: true,
        sourceSessionId: 'source-session',
        transcriptProjectRoot: mainRoot,
        fileHistorySnapshots: [],
        persistFileHistoryToTranscript: false,
      });

      expect(coreMocks.rehydrateFileHistory).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceSessionId: 'source-session',
          persistToTranscript: false,
        }),
      );
    },
  );

  // 【補足】worktree 内で作業中に外部 import を「常に承認」した場合、承認は worktree ではなく元プロジェクト（mainRoot）に
  // 保存されること。worktree は一時的なので、そこに保存すると次回から承認が効かなくなる。
  it('persists external import approval for the original project while running in a worktree', async () => {
    const { mainRoot, targetWorktreeChild, targetWorktreeRoot } = createDirs();
    const { config } = createConfig({
      directories: [targetWorktreeChild],
      targetDir: targetWorktreeChild,
      worktreeSettings: createWorktreeSettings(targetWorktreeRoot, mainRoot),
    });
    const loadedSettings = { merged: {} } as LoadedSettings;
    config.getLoadedSettings = vi.fn(() => loadedSettings);
    process.chdir(targetWorktreeChild);
    const { result } = await renderOrchestrator(config);

    result.current.handleExternalImportApproval({
      choice: 'always_approve' as never,
    });

    expect(mockApproveExternalImportsForProject).toHaveBeenCalledWith(
      mainRoot,
      loadedSettings,
    );
  });

  // 【補足】永続承認の保存に失敗したら外部 import を読み込まない（ユーザーの意図と保存状態を食い違わせない、安全側に倒す）。
  it('does not resolve external imports when permanent approval cannot be saved', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    config.getLoadedSettings = vi.fn(() => ({ merged: {} }) as LoadedSettings);
    mockApproveExternalImportsForProject.mockReturnValueOnce(false);
    const { result } = await renderOrchestrator(config);
    const resolveImports =
      config.getMemoryContextManager()!.resolveExternalImports;
    vi.mocked(resolveImports).mockClear();

    result.current.handleExternalImportApproval({
      choice: 'always_approve' as never,
    });

    expect(resolveImports).not.toHaveBeenCalled();
  });

  // 【補足】ワークスペース（ツールがアクセスを許されるディレクトリ集合）の偽物。failSetDirectoriesOnce=true なら
  // 最初の setDirectories だけ例外を投げ、resume 失敗時のロールバック検証に使う。
  function createWorkspaceContext(
    directories: string[],
    options: { failSetDirectoriesOnce?: boolean } = {},
  ) {
    let currentDirectories = [...directories];
    let shouldFail = options.failSetDirectoriesOnce === true;
    const workspaceContext = {
      addReadOnlyPath: vi.fn(),
      addDirectories: vi.fn((directories: readonly string[]) => {
        currentDirectories = [
          ...new Set([...currentDirectories, ...directories]),
        ];
        return { added: directories, failed: [] };
      }),
      getDirectories: vi.fn(() => [...currentDirectories]),
      setDirectories: vi.fn((nextDirectories: readonly string[]) => {
        if (shouldFail) {
          shouldFail = false;
          throw new Error('setDirectories failed');
        }
        currentDirectories = [...nextDirectories];
      }),
    };
    return workspaceContext;
  }

  // 【補足】Hook が参照する Config（全体設定・ランタイム状態のハブ）の偽物を作るヘルパー。
  // - targetDir / sessionId / worktreeSettings などは let 変数で保持し、setter モックが書き換える（状態を持つ偽物）。
  // - getTranscriptStore().acquireSessionWriter は呼ばれるたびに新しい書き込み器モックを作り、
  //   coreMocks.transcriptWriterInstances に記録する（どの書き込み器に何が書かれたかを後で検査するため）。
  // - 最後に `as unknown as Config` で型を合わせている（Java のように全メソッド実装を強制されない、TS の型アサーション）。
  // 戻り値で config 以外のサブ偽物（modelManager など）も返し、テスト側で個別に挙動を変えられる。
  function createConfig(options: {
    directories: string[];
    targetDir: string;
    worktreeSettings?: WorktreeSettings;
    failSetDirectoriesOnce?: boolean;
    fileHistoryManager?: FileHistoryManager;
  }) {
    let targetDir = options.targetDir;
    let workingDir = options.targetDir;
    let sessionId = 'current-session';
    let worktreeSettings = options.worktreeSettings;
    let fileHistoryManager = options.fileHistoryManager;
    let promptAssembler: { clearCache: ReturnType<typeof vi.fn> } | undefined =
      {
        clearCache: vi.fn(),
      };
    const startupRuntime = {
      onReady: vi.fn(() => vi.fn()),
    };
    const workspaceContext = createWorkspaceContext(options.directories, {
      failSetDirectoriesOnce: options.failSetDirectoriesOnce,
    });
    const memoryContextManager = {
      getUserContext: vi.fn(() => undefined),
      resolveExternalImports: vi.fn(async () => undefined),
      restoreJitPathsFromMessages: vi.fn(),
    };
    const modelManager = {
      getModel: vi.fn(async (key: string) => testModelResolution(key).model),
      getModelConfig: vi.fn((): ModelConfig | undefined => undefined),
      listModels: vi.fn(async () => []),
      select: vi.fn((input: ModelSelectContext) =>
        fixedSelection('test-model').resolve(input),
      ),
    };
    const toolExecutor = new StreamingToolExecutor();
    const config = {
      getToolExecutor: vi.fn(() => toolExecutor),
      getContentGeneratorConfig: vi.fn(() => ({ authType: 'qoder-browser' })),
      getProcessPermissionManager: vi.fn(() => undefined),
      getBuiltinPluginContributions: vi.fn(() => undefined),
      getAppendSystemPrompt: vi.fn(() => undefined),
      getCustomSystemPrompt: vi.fn(() => undefined),
      getEffectiveContextWindow: vi.fn(() => 128_000),
      getFileCheckpointingEnabled: vi.fn(() => true),
      getAgentRegistry: vi.fn(() => undefined),
      getFileHistoryManager: vi.fn(() => fileHistoryManager),
      getHookSystem: vi.fn(() => undefined),
      getMcpClientManager: vi.fn(() => undefined),
      getMemoryContextManager: vi.fn(() => memoryContextManager),
      getModel: vi.fn(() => 'test-model'),
      getModelRequestIdentity: vi.fn(() => 'test-account'),
      getModelProviderManager: vi.fn(() => modelManager),
      hasModelProviderManager: vi.fn(() => true),
      getPermission: vi.fn(() => undefined),
      getPermissionMode: vi.fn(() => 'default'),
      getPermissionModeRestriction: vi.fn(() => undefined),
      getProjectRoot: vi.fn(() => targetDir),
      getSessionArtifactProjectRoot: vi.fn(
        () => worktreeSettings?.originalCwd ?? targetDir,
      ),
      getPromptAssembler: vi.fn(() => promptAssembler),
      getProxy: vi.fn(() => undefined),
      getSessionAgentDefinitionLike: vi.fn(() => undefined),
      getSessionId: vi.fn(() => sessionId),
      getSkillListingBudgetFraction: vi.fn(() => undefined),
      getSkillListingMaxDescChars: vi.fn(() => undefined),
      getSkillManager: vi.fn(() => ({
        getModelVisibleSkills: vi.fn(() => []),
      })),
      getSkillVisibilityOverrides: vi.fn(() => undefined),
      getStartupRuntime: vi.fn(() => startupRuntime),
      getTaskStore: vi.fn(() => undefined),
      getTranscriptStore: vi.fn(() => ({
        acquireSessionWriter: vi.fn(
          async (args: {
            cwd: string;
            filePath: string;
            sessionId: string;
          }) => {
            const writer = {
              args,
              adoptMainParentUuid: vi.fn(),
              close: vi.fn(async () => undefined),
              getSessionId: () => args.sessionId,
              getSessionFilePath: () => args.filePath,
              relocate: vi.fn(async () => undefined),
              recordActiveLeaf: vi.fn(async () => undefined),
              recordAiTitle: vi.fn(async () => undefined),
              recordCustomTitle: vi.fn(async () => undefined),
              recordFileHistorySnapshot: vi.fn(async () => undefined),
              recordMessages: vi.fn(
                async (messages: Message[]) => messages.at(-1)?.uuid ?? null,
              ),
              recordRuntimeConfig: vi.fn(async () => undefined),
              recordTokenStats: vi.fn(async () => undefined),
              recordWorktreeState: vi.fn(async () => undefined),
            };
            coreMocks.transcriptWriterInstances.push(writer);
            return writer;
          },
        ),
      })),
      getTargetDir: vi.fn(() => targetDir),
      getToolRegistry: vi.fn(() => ({
        hasToolEnabled: vi.fn(() => true),
        getSchema: vi.fn(() => []),
      })),
      getWorkingDir: vi.fn(() => workingDir),
      getWorkflowKeywordTriggerEnabled: vi.fn(() => false),
      getWorkspaceContext: vi.fn(() => workspaceContext),
      getWorktreeSettings: vi.fn(() => worktreeSettings),
      isTasksEnabled: vi.fn(() => false),
      isUltracodeActive: vi.fn(() => false),
      // Base initialization is complete by default: the tool registry exists
      // and the turn prompt resolver can be built eagerly, matching the
      // post-startup state every other test in this file assumes.
      // 既定では基本の初期化は完了しています。
      // ツールレジストリが存在し、ターンのプロンプトリゾルバーをすぐに生成できる起動後の状態で、このファイルの他のテストと揃えています。
      isInitialized: vi.fn(() => true),
      waitForStartupGate: vi.fn(async () => ({ status: 'ready' as const })),
      onSkillChange: vi.fn(() => vi.fn()),
      persistSessionTitle: vi.fn(async () => undefined),
      refreshRuntimeWorkspaceServices: vi.fn(),
      synchronizeWorktreeRuntimeState: vi.fn(),
      planStateManager: {
        getPlanFilePath: vi.fn(() => 'plan.md'),
      },
      registerForkContextAccessors: vi.fn(),
      registerSessionRuntimeBinding: vi.fn(),
      setTurnInterrupt: vi.fn(),
      setFileHistoryManager: vi.fn(
        (manager: FileHistoryManager | undefined) => {
          fileHistoryManager = manager;
        },
      ),
      setSessionId: vi.fn((nextSessionId: string) => {
        sessionId = nextSessionId;
      }),
      setPromptAssembler: vi.fn((assembler) => {
        promptAssembler = assembler;
      }),
      setTargetDir: vi.fn((dir: string) => {
        targetDir = nodePath.resolve(dir);
      }),
      setWorkingDir: vi.fn((dir: string) => {
        workingDir = nodePath.resolve(dir);
      }),
      setWorktreeSettings: vi.fn((settings: WorktreeSettings | undefined) => {
        worktreeSettings = settings;
      }),
      storage: {
        getPlansDir: vi.fn(() => nodePath.join(targetDir, '.plans')),
        getProjectTempDir: vi.fn(() => nodePath.join(targetDir, '.tmp')),
      },
      topicState: {
        setTopic: vi.fn(),
        getTopic: vi.fn(() => undefined),
      },
    } as unknown as Config;

    const sessionManager = withSessionSelection(modelManager, config);
    vi.mocked(config.getModelProviderManager).mockReturnValue(
      sessionManager as unknown as ReturnType<
        Config['getModelProviderManager']
      >,
    );
    return {
      config,
      modelManager,
      memoryContextManager,
      startupRuntime,
      workspaceContext,
    };
  }

  // 【補足】worktree 設定の固定値を作る。`satisfies WorktreeSettings` は「型に適合するか検査しつつ、
  // 推論された具体的な型（リテラル型）は保つ」TS の構文（Java の型キャストとは違い、値の型を広げない）。
  function createWorktreeSettings(path: string, originalCwd: string) {
    return {
      baseSha: 'base-sha',
      name: 'old-worktree',
      originalCwd,
      path,
      sessionId: 'current-session',
      worktreeCwd: path,
      worktreeBranch: 'feature/old',
      lifecycle: 'owner',
    } satisfies WorktreeSettings;
  }

  // 【補足】ファイル巻き戻しが一部失敗しても例外にせず、成功分と失敗分の詳細を返すこと。
  // 呼び出し側はそれを見て会話の巻き戻しを続行・ユーザーに警告できる。
  it('returns partial file rewind so the caller can complete conversation rewind', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const { result, unmount } = await renderOrchestrator(config);
    vi.mocked(config.getFileHistoryManager).mockReturnValue({
      rewindDetailed: async () => ({
        filesChanged: ['a.ts'],
        failedFiles: [{ path: 'b.ts', error: 'missing backup' }],
      }),
    } as unknown as FileHistoryManager);
    try {
      await expect(result.current.rewindFiles('checkpoint')).resolves.toEqual({
        filesChanged: ['a.ts'],
        failedFiles: [{ path: 'b.ts', error: 'missing backup' }],
      });
    } finally {
      unmount();
    }
  });

  // 【補足】Hook をテストで動かすためのヘルパー。React の Hook はコンポーネント内でしか呼べないので、
  // Hook を呼ぶだけの TestComponent を renderToString（サーバー描画を 1 回だけ実行）し、戻り値を外側の変数に取り出す。
  // そのため再描画は起きず、result.current は初回描画時のオブジェクトのまま（Hook 内部は ref で状態を持つ前提）。
  // overrides で UI 側コールバック（addItem = 履歴表示への追加 など）や設定値を差し替えられる。
  async function renderOrchestrator(
    config: Config,
    overrides: {
      addItem?: ReturnType<typeof vi.fn>;
      awaitSessionStartHooks?: (signal?: AbortSignal) => Promise<void>;
      onCancelSubmit?: ReturnType<typeof vi.fn>;
      onLocalUserMessage?: ReturnType<typeof vi.fn>;
      onProvisionalSessionTitle?: ReturnType<typeof vi.fn>;
      onPromptSuggestions?: ReturnType<typeof vi.fn>;
      onStartupWaitingChange?: ReturnType<typeof vi.fn>;
      onTurnComplete?: ReturnType<typeof vi.fn>;
      onCoreEvent?: ReturnType<typeof vi.fn>;
      onSlashCommand?: ReturnType<typeof vi.fn>;
      onBashCommand?: ReturnType<typeof vi.fn>;
      initialConversationHistory?: Message[];
      deferInitialTranscriptWriter?: boolean;
      promptSuggestionEnabled?: boolean;
      respondToBashCommands?: boolean;
      maxTurns?: 1000 | 2000 | 3000 | 'unlimited';
      runtimeProjection?: RuntimeProjectionController;
    } = {},
  ) {
    let orchestrator: LocalTuiSessionOrchestratorResult | undefined;
    const addItem = overrides.addItem ?? vi.fn();
    const onCancelSubmit = overrides.onCancelSubmit ?? vi.fn();
    const runtimeProjection =
      overrides.runtimeProjection ?? NOOP_RUNTIME_PROJECTION;
    const mergedSettings = {
      security: {
        auth: { selectedType: AuthType.QODER_BROWSER },
      },
      promptSuggestionEnabled: overrides.promptSuggestionEnabled ?? true,
      respondToBashCommands: overrides.respondToBashCommands ?? false,
      ui: { maxTurns: overrides.maxTurns },
    };
    function TestComponent() {
      orchestrator = useLocalTuiSessionOrchestrator({
        addItem,
        deferInitialTranscriptWriter: overrides.deferInitialTranscriptWriter,
        awaitSessionStartHooks: overrides.awaitSessionStartHooks,
        config,
        focusMachine: null,
        getPreferredEditor: () => undefined,
        onCancelSubmit,
        onLocalUserMessage: overrides.onLocalUserMessage,
        onProvisionalSessionTitle: overrides.onProvisionalSessionTitle,
        onPromptSuggestions: overrides.onPromptSuggestions,
        onStartupWaitingChange: overrides.onStartupWaitingChange,
        onTurnComplete: overrides.onTurnComplete,
        onCoreEvent: overrides.onCoreEvent,
        onSlashCommand: overrides.onSlashCommand,
        onBashCommand: overrides.onBashCommand,
        initialConversationHistory: overrides.initialConversationHistory,
        runtimeProjectionRef: {
          current: runtimeProjection,
        } as MutableRefObject<RuntimeProjectionController>,
        settings: {
          merged: mergedSettings,
        } as unknown as LoadedSettings,
        version: 'test-version',
      });
      return null;
    }

    renderToString(React.createElement(TestComponent));
    if (!orchestrator) {
      throw new Error('orchestrator did not render');
    }

    return {
      addItem,
      mergedSettings,
      onCancelSubmit,
      result: { current: orchestrator },
      unmount: () => undefined,
    };
  }

  // 【補足】getSession() が返すセッションハンドル（UI 以外からも会話を操作できる窓口）の寿命の検証。
  // 1. 遅延生成され、何度呼んでも同じインスタンス
  // 2. UI バインディングを dispose しても接続は切れない（UI の付け外しとセッション寿命は別）
  // 3. ハンドル経由の submitMessage で query が 1 回走り、実行イベント・ターン完了・入力準備完了が通知される
  // 4. Hook の dispose()（ネイティブ終了）で初めて disconnected になり、以後 resume は拒否される
  it('owns one lazy session handle and releases it on native shutdown, not UI unbinding', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const rendered = await renderHook(() =>
      useLocalTuiSessionOrchestrator({
        config,
        addItem: vi.fn(),
        focusMachine: null,
        getPreferredEditor: () => undefined,
        onCancelSubmit: vi.fn(),
        runtimeProjectionRef: { current: NOOP_RUNTIME_PROJECTION },
        settings: {
          merged: {
            security: { auth: { selectedType: AuthType.QODER_BROWSER } },
          },
        } as LoadedSettings,
        version: 'test',
      }),
    );
    const handle = rendered.result.current.getSession();
    expect(rendered.result.current.getSession()).toBe(handle);
    await handle.start();
    const end = vi.spyOn(handle, 'end');
    const binding = createSessionUiBinding(handle, 'local');
    await binding.dispose();
    expect(handle.getState().access.status).toBe('connected');
    const execution = vi.fn();
    const messages = vi.fn();
    handle.observeExecution(execution);
    handle.observe(messages);
    vi.mocked(executeUserInput).mockResolvedValueOnce({
      messages: [
        {
          type: 'user',
          uuid: 'native-owned-input',
          message: { role: 'user', content: 'continue' },
        } as Message,
      ],
      shouldQuery: true,
    });
    vi.mocked(query).mockImplementationOnce(async function* () {
      yield { type: 'request_start' };
      return { reason: 'end_turn' };
    } as never);
    await React.act(async () =>
      handle.submitMessage({
        id: 'native-owned-input',
        text: 'continue',
        content: [{ type: 'text', text: 'continue' }],
      }),
    );
    expect(query).toHaveBeenCalledOnce();
    expect(execution).toHaveBeenCalledWith({
      type: 'query_event',
      event: { type: 'request_start' },
    });
    expect(execution).toHaveBeenCalledWith({ type: 'turn_complete' });
    expect(
      messages.mock.calls.filter(
        ([change]) => change.type === 'input_prepared',
      ),
    ).toHaveLength(1);
    await React.act(async () => {
      await rendered.result.current.dispose();
    });
    expect(handle.getState().access.status).toBe('disconnected');
    await expect(handle.resume()).rejects.toThrow('ended');
    await React.act(async () => rendered.unmount());
    expect(handle.getState().access.status).toBe('disconnected');
    expect(end).not.toHaveBeenCalled();
  });

  // 【補足】空の履歴で replaceMessages（＝セッション切替 / resume の入口）を呼ぶ省略形ヘルパー。
  async function replaceMessages(
    result: { current: LocalTuiSessionOrchestratorResult },
    sessionId: string,
    options: {
      restoreExistingSession: true;
      setConfigSessionId?: boolean;
      targetWorkspaceDirectories?: readonly string[];
      transcriptProjectRoot?: string;
      worktreeSession?:
        | import('@qwen-code/core').TranscriptWorktreeSession
        | null;
    },
  ) {
    await result.current.replaceMessages([] as Message[], sessionId, options);
  }

  // 【補足】外から resolve / reject できる Promise を作るヘルパー（Java の CompletableFuture に近い）。
  // 非同期処理を任意の時点で止めて「途中状態」を検査するのに使う。`let resolve!:` の `!` は
  // 「コンストラクタ内で必ず代入される」ことをコンパイラに伝える明確代入アサーション。
  function deferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    return { promise, resolve, reject };
  }

  // 【補足】巻き戻しテスト用の 3 件の会話（user-a → assistant-a → user-b）。user-b を対象に巻き戻すと前 2 件が残る。
  function rewindMessages(): Message[] {
    return [
      {
        type: 'user',
        uuid: 'user-a',
        timestamp: '2026-08-04T00:00:00.000Z',
        message: { role: 'user', content: 'A' },
      },
      {
        type: 'assistant',
        uuid: 'assistant-a',
        timestamp: '2026-08-04T00:00:01.000Z',
        message: { role: 'assistant', content: [] },
      } as unknown as Message,
      {
        type: 'user',
        uuid: 'user-b',
        timestamp: '2026-08-04T00:00:02.000Z',
        message: { role: 'user', content: 'B' },
      },
    ] as Message[];
  }

  // 【補足】dispose() は何度呼んでも同じ Promise を返し（終了処理は 1 回だけ）、トランスクリプト書き込み器の close 完了まで
  // 解決しないこと。close 前に終了扱いになると、最後の会話ログがファイルに書かれないまま終わる恐れがある。
  it('waits for the active writer to close and shares one shutdown across project replacement and unmount', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const { result, unmount } = await renderOrchestrator(config);
    await result.current.replaceMessages([], config.getSessionId(), {
      restoreExistingSession: true,
      transcriptProjectRoot: mainRoot,
    });
    const writer = coreMocks.transcriptWriterInstances.at(-1)!;
    const close = deferred<void>();
    writer.close.mockImplementation(() => close.promise);
    const pending = result.current.dispose();
    expect(result.current.dispose()).toBe(pending);
    await waitFor(() => expect(writer.close).toHaveBeenCalled());
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    expect(settled).toBe(false);
    unmount();
    close.resolve();
    await pending;
    expect(writer.close).toHaveBeenCalledOnce();
  });

  // 【補足】worktree への resume 中（ファイル履歴の復元を gate で止めている間）に dispose() が呼ばれても、
  // resume が成功・失敗いずれかで決着するまで新旧の書き込み器を閉じないこと。途中で閉じると復元処理が閉じた書き込み器に書こうとして壊れる。
  it.each([false, true])(
    'waits for worktree resume to settle before closing its writers (failure=%s)',
    async (failResume) => {
      const { mainRoot, targetWorktreeRoot } = createDirs();
      const { config } = createConfig({
        directories: [mainRoot],
        targetDir: mainRoot,
      });
      const { result } = await renderOrchestrator(config);
      await result.current.replaceMessages([], 'current-session', {
        restoreExistingSession: true,
        transcriptProjectRoot: mainRoot,
      });
      const previousWriter = coreMocks.transcriptWriterInstances.at(-1)!;
      coreMocks.applyResumeWorktreeState.mockImplementationOnce(
        async (config, state, recordWorktreeState) => {
          const outcome = await worktreeSessionService.restore(
            {
              config,
              sessionId: config.getSessionId(),
              phase: 'restore',
              recordWorktreeState,
            },
            state,
          );
          if (outcome.status !== 'restored')
            throw new Error(JSON.stringify(outcome));
          return {
            status: 'restored',
            worktreeSession: state,
            acceptLegacyFileHistorySnapshots: false,
          };
        },
      );
      const entered = deferred<void>();
      const gate = deferred<void>();
      coreMocks.rehydrateFileHistory.mockImplementationOnce(async () => {
        entered.resolve();
        await gate.promise;
        if (failResume) throw new Error('rehydration failed');
      });
      const resume = result.current.replaceMessages([], 'next-session', {
        restoreExistingSession: true,
        setConfigSessionId: true,
        transcriptProjectRoot: mainRoot,
        fileHistorySnapshots: [],
        worktreeSession: {
          sessionId: 'next-session',
          worktreeName: 'target',
          worktreePath: targetWorktreeRoot,
          worktreeCwd: targetWorktreeRoot,
          originalCwd: mainRoot,
          hookBased: true,
          lifecycle: 'attached',
        },
      });
      const completion = resume.then(
        () => undefined,
        (error: unknown) => error,
      );
      await Promise.race([
        entered.promise,
        completion.then((error) => {
          if (error) throw error;
        }),
      ]);
      const nextWriter = coreMocks.transcriptWriterInstances.at(-1)!;
      let disposed = false;
      const shutdown = result.current.dispose().then(() => {
        disposed = true;
      });
      try {
        // 允许关闭流程推进，但保留 Resume 的异步边界，验证资源不能提前关闭。
        // 終了処理は進められるようにしつつ Resume の非同期処理は止めたままにし、リソースが早まって閉じられないことを確かめる。
        await new Promise((resolve) => setImmediate(resolve));
        expect(disposed).toBe(false);
        expect(nextWriter.close).not.toHaveBeenCalled();
        expect(previousWriter.close).not.toHaveBeenCalled();
        gate.resolve();
        const error = await completion;
        await shutdown;
        expect(error).toEqual(
          failResume ? new Error('rehydration failed') : undefined,
        );
        expect(nextWriter.close).toHaveBeenCalled();
        expect(previousWriter.close).toHaveBeenCalled();
        const finalSessionId = config.getSessionId();
        await expect(
          result.current.replaceMessages([], 'after-disposal', {
            setConfigSessionId: true,
          }),
        ).rejects.toThrow(/closing|disposed/i);
        expect(config.getSessionId()).toBe(finalSessionId);
      } finally {
        gate.resolve();
        await Promise.allSettled([completion, shutdown]);
      }
    },
  );

  // 【補足】起動時に resume 対象が決まっている場合（deferInitialTranscriptWriter: true）、既定の保存先に空のトランスクリプトを
  // 先に作らず、選択されたレガシーパスの書き込み器だけを開くこと。無駄な空セッションファイルが一覧に残るのを防ぐ。
  it('does not create a default-bucket transcript before initial resume opens the selected legacy path', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const { result, unmount } = await renderOrchestrator(config, {
      deferInitialTranscriptWriter: true,
    });
    expect(coreMocks.transcriptWriterInstances).toEqual([]);
    const sessionPath = nodePath.join(mainRoot, 'legacy', 'selected.jsonl');
    await result.current.replaceMessages([], 'selected', {
      restoreExistingSession: true,
      setConfigSessionId: true,
      transcriptProjectRoot: mainRoot,
      sessionPath,
    });
    expect(
      coreMocks.transcriptWriterInstances.map((writer) => writer.args.filePath),
    ).toEqual([sessionPath]);
    unmount();
  });

  // 【補足】実物の TranscriptStore を使い、セッション名（タイトル）が resume 先のトランスクリプトに書かれること、
  // および空セッションではメッセージが記録されるまでメタデータを保留することを検証する。
  it.each([false, true])(
    'persists the initial title to the target transcript (deferred resume: %s)',
    async (deferInitialTranscriptWriter) => {
      const { mainRoot } = createDirs();
      const { config } = createConfig({
        directories: [mainRoot],
        targetDir: mainRoot,
      });
      const store = new TranscriptStore({
        coordinatorOptions: { flushIntervalMs: 0 },
      });
      vi.mocked(config.getTranscriptStore).mockReturnValue(store);
      // Exercise the registered callback instead of treating persistence as a
      // no-op, so this test covers the writer's publication order.
      // 登録されたコールバックを実際に呼び出し、永続化処理の書き込み側が結果を公開する順序を検証します。
      vi.mocked(config.persistSessionTitle).mockImplementation(
        async (title) => {
          const binding = vi
            .mocked(config.registerSessionRuntimeBinding)
            .mock.calls.map(([value]) => value)
            .findLast((value) => value !== undefined);
          expect(binding?.persistSessionTitle).toBeDefined();
          await binding?.persistSessionTitle?.(title.trim());
        },
      );
      const onLocalSessionTitle = vi.fn();
      const { result, unmount } = await renderHook(() =>
        useLocalTuiSessionOrchestrator({
          addItem: vi.fn(),
          config,
          deferInitialTranscriptWriter,
          initialSessionTitle: 'Named session',
          onLocalSessionTitle,
          focusMachine: null,
          getPreferredEditor: () => undefined,
          onCancelSubmit: vi.fn(),
          runtimeProjectionRef: { current: NOOP_RUNTIME_PROJECTION },
          settings: {
            merged: {
              security: { auth: { selectedType: AuthType.QODER_BROWSER } },
            },
          } as unknown as LoadedSettings,
          version: 'test-version',
        }),
      );
      const sessionId = deferInitialTranscriptWriter
        ? 'selected-session'
        : config.getSessionId();
      const filePath = nodePath.join(mainRoot, `${sessionId}.jsonl`);
      try {
        if (deferInitialTranscriptWriter) {
          await result.current.replaceMessages([], sessionId, {
            restoreExistingSession: true,
            setConfigSessionId: true,
            transcriptProjectRoot: mainRoot,
            sessionPath: filePath,
          });
        } else {
          await result.current.replaceMessages([], sessionId);
        }
        await waitFor(() => {
          expect(onLocalSessionTitle).toHaveBeenCalledWith('Named session');
        });
        // Empty sessions intentionally buffer metadata until a message exists.
        // 空のセッションでは、最初のメッセージが作られるまでメタデータをバッファーに保持します。
        await result.current.recordMessage({
          type: 'user',
          uuid: 'first-prompt',
          timestamp: new Date().toISOString(),
          message: { role: 'user', content: 'hello' },
        });
        await result.current.dispose();
        const restored =
          await new TranscriptRepository().loadSessionWriterState(
            filePath,
            sessionId,
          );
        expect(restored.customTitle).toBe('Named session');
        expect(config.topicState.setTopic).toHaveBeenCalledWith(
          'Named session',
          undefined,
        );
      } finally {
        await result.current.dispose();
        unmount();
        await store.close();
      }
    },
  );

  // 【補足】トランスクリプト書き込み器がまだ無い状態での巻き戻しは not-ready で拒否し、メッセージも変更しないこと。
  // 巻き戻しは「ファイルへ記録 → 画面反映」の順で行うため、記録先が無いと安全に実行できない。
  it('rejects local rewind without a current transcript writer', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const { result } = await renderOrchestrator(config);

    await expect(
      result.current.rewindConversation('user-b', {
        getExternalRevision: () => 0,
        assertReady: () => undefined,
        commitView: vi.fn(),
        restoreView: vi.fn(),
      }),
    ).rejects.toMatchObject({ code: 'not-ready' });
    expect(result.current.getMessages()).toEqual([]);
  });

  // 【補足】omitFromTranscript: true（表示専用）の補助履歴項目はトランスクリプトに書かないこと。
  it('does not persist supplementary history items marked as display-only', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const { result } = await renderOrchestrator(config);
    await result.current.replaceMessages([], config.getSessionId(), {
      restoreExistingSession: true,
      transcriptProjectRoot: mainRoot,
    });
    const writer = coreMocks.transcriptWriterInstances.at(-1)!;
    writer.recordMessages?.mockClear();

    await result.current.recordSupplementaryHistoryItem({
      type: 'info',
      text: 'startup command conflict',
      omitFromTranscript: true,
    });

    expect(writer.recordMessages).not.toHaveBeenCalled();
  });

  // 【補足】ローカルのスラッシュコマンド（/model 等）を履歴に残すときは「注意書き」と「<command-name> で包んだコマンド」の
  // 2 メッセージを 1 回の recordMessages でまとめて書くこと。別々に書くと途中で失敗した場合に片方だけ残り、resume 時に壊れた履歴になる。
  it('persists command caveat and wrapper as one writer-owned batch', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    vi.mocked(isCommandStyleUserPromptText).mockReturnValue(true);
    const { result } = await renderOrchestrator(config);
    await result.current.replaceMessages([], config.getSessionId(), {
      restoreExistingSession: true,
      transcriptProjectRoot: mainRoot,
    });
    const writer = coreMocks.transcriptWriterInstances.at(-1)!;
    writer.recordMessages?.mockClear();

    await result.current.recordSupplementaryHistoryItem({
      type: 'user',
      text: '/model',
    });

    expect(writer.recordMessages).toHaveBeenCalledTimes(1);
    const batch = writer.recordMessages?.mock.calls[0]?.[0] as Message[];
    expect(batch).toHaveLength(2);
    expect(batch.map((message) => message.type)).toEqual(['user', 'user']);
    const commandMessage = batch[1];
    if (commandMessage?.type !== 'user') {
      throw new Error('Expected the command wrapper to be a user message.');
    }
    expect(JSON.stringify(commandMessage.message.content)).toContain(
      '<command-name>/model</command-name>',
    );
    expect(result.current.getMessages()).toEqual(batch);
  });

  // 【補足】"/" だけの入力から中身の無い（null content）ユーザーメッセージを作って保存しないこと。
  // 空メッセージが履歴に入ると、次回 LLM に送る際に API エラーの原因になる。
  it('does not persist a null-content user message for a bare slash input', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    vi.mocked(isCommandStyleUserPromptText).mockReturnValue(true);
    const { result } = await renderOrchestrator(config);
    await result.current.replaceMessages([], config.getSessionId(), {
      restoreExistingSession: true,
      transcriptProjectRoot: mainRoot,
    });
    const writer = coreMocks.transcriptWriterInstances.at(-1)!;
    writer.recordMessages?.mockClear();

    // A bare "/" (completion popup dismissed) has no command name, so
    // there is no command metadata to wrap: nothing may be persisted.
    // 補完ポップアップを閉じた状態での入力 "/" だけでは、コマンド名がなく、包み込むコマンドメタデータもありません。
    // 永続化するものはありません。
    await result.current.recordSupplementaryHistoryItem({
      type: 'user',
      text: '/',
    });

    expect(writer.recordMessages).not.toHaveBeenCalled();
    expect(result.current.getMessages()).toEqual([]);
  });

  // 【補足】巻き戻し時は「新しい末尾（active leaf）の記録」が完了するまで画面（commitView）とメッセージを変えないこと。
  // 記録を deferred で止めて途中状態を確認し、解放後に user-b が消えることを検証する。
  // 順序が逆だと、記録に失敗したとき画面だけ巻き戻ってファイルと食い違う。
  it('persists the local rewind marker before committing the view', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    vi.mocked(isChainParticipant).mockReturnValue(true);
    const { result } = await renderOrchestrator(config);
    const messages = rewindMessages();
    await result.current.replaceMessages(messages, 'current-session', {
      restoreExistingSession: true,
      transcriptProjectRoot: mainRoot,
    });
    const writer = coreMocks.transcriptWriterInstances.at(-1)!;
    const marker = deferred<void>();
    writer.recordActiveLeaf.mockImplementationOnce(() => marker.promise);
    const commitView = vi.fn();

    const pending = result.current.rewindConversation('user-b', {
      getExternalRevision: () => 0,
      assertReady: () => undefined,
      commitView,
      restoreView: vi.fn(),
    });
    await vi.waitFor(() =>
      expect(writer.recordActiveLeaf).toHaveBeenCalledTimes(1),
    );
    expect(commitView).not.toHaveBeenCalled();
    expect(result.current.getMessages()).toEqual(messages);

    marker.resolve();
    await pending;
    expect(commitView).toHaveBeenCalledTimes(1);
    expect(result.current.getMessages().map((message) => message.uuid)).toEqual(
      ['user-a', 'assistant-a'],
    );
  });

  // 【補足】ディスク容量不足（ENOSPC）で 1 件目の保存に失敗しても、そのメッセージを捨てずにキューへ残し、
  // 次の保存時に「1 件目 → 2 件目」の順でまとめて書き直すこと（書き込み器は作り直さない）。
  it('saves queued history in order before the next message after storage recovers', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const { result } = await renderOrchestrator(config);
    await result.current.replaceMessages([], config.getSessionId(), {
      restoreExistingSession: true,
      transcriptProjectRoot: mainRoot,
    });
    const writer = coreMocks.transcriptWriterInstances.at(-1)!;
    const originalWriterCount = coreMocks.transcriptWriterInstances.length;
    const first = rewindMessages()[0];
    const next = rewindMessages()[2];
    const failure = Object.assign(
      new Error('ENOSPC: no space left on device, write'),
      { code: 'ENOSPC' },
    );
    writer.recordMessages!.mockRejectedValueOnce(failure);
    await result.current.recordMessage(first);
    await result.current.recordMessage(next);
    expect(
      writer.recordMessages!.mock.calls.map((call) =>
        call[0].map((message: Message) => message.uuid),
      ),
    ).toEqual([[first.uuid], [first.uuid, next.uuid]]);
    expect(writer.recordMessages).toHaveBeenLastCalledWith([first, next]);
    expect(coreMocks.transcriptWriterInstances).toHaveLength(
      originalWriterCount,
    );
  });

  // 【補足】書き込み権限エラーから回復する間も、worktree 状態・選択中のトランスクリプト・ファイル巻き戻しのチェックポイントが
  // 失われず、回復後の会話チェーン（uuid と parentUuid の親子関係）が途切れずにつながることを実物の TranscriptStore で確認する。
  it('preserves the worktree, selected transcript and file rewind checkpoints across permission recovery', async () => {
    const { mainRoot, oldWorktreeRoot } = createDirs();
    const worktreeSettings = createWorktreeSettings(oldWorktreeRoot, mainRoot);
    const { config, workspaceContext } = createConfig({
      directories: [oldWorktreeRoot, mainRoot],
      targetDir: oldWorktreeRoot,
      worktreeSettings,
    });
    const sessionId = config.getSessionId();
    const filePath = nodePath.join(oldWorktreeRoot, 'legacy-session.jsonl');
    let deny = false;
    const failure = Object.assign(
      new Error(`EACCES: permission denied, open '${filePath}'`),
      { code: 'EACCES', syscall: 'open', path: filePath },
    );
    const store = new TranscriptStore({
      coordinatorOptions: {
        flushIntervalMs: 0,
        fileSystem: {
          ...nodeTranscriptFileSystem,
          realpath,
          open: async (target, flags, mode) => {
            if (deny) throw failure;
            return nodeTranscriptFileSystem.open(target, flags, mode);
          },
        },
      },
    });
    vi.mocked(config.getTranscriptStore).mockReturnValue(store);
    vi.mocked(isChainParticipant).mockReturnValue(true);
    const messages = [rewindMessages()[0], rewindMessages()[2]];
    const initialWriter = await store.acquireSessionWriter({
      filePath,
      sessionId,
      cwd: oldWorktreeRoot,
      entrypoint: 'cli',
    });
    await initialWriter.recordMessages(messages);
    await initialWriter.close();
    const { result, addItem } = await renderOrchestrator(config);
    try {
      await result.current.replaceMessages(messages, sessionId, {
        restoreExistingSession: false,
        sessionPath: filePath,
      });
      const snapshot = {
        messageId: messages[0].uuid,
        timestamp: new Date('2026-10-27T00:00:00.000Z'),
        cwd: oldWorktreeRoot,
        trackedFileBackups: {},
      };
      config.getFileHistoryManager()!.restoreStateFromSnapshots([snapshot]);
      const directories = [...workspaceContext.getDirectories()];
      const blocked = { ...messages[0], uuid: 'blocked' };
      const next = { ...messages[0], uuid: 'next' };
      deny = true;
      await result.current.recordMessage(blocked);
      expect(addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: MessageType.ERROR,
          text: expect.stringContaining(filePath),
        }),
        expect.any(Number),
        true,
      );
      deny = false;
      await result.current.recordMessage(next);

      expect(config.getWorkingDir()).toBe(oldWorktreeRoot);
      expect(config.getTargetDir()).toBe(oldWorktreeRoot);
      expect(config.getWorktreeSettings()).toEqual(worktreeSettings);
      expect(workspaceContext.getDirectories()).toEqual(directories);
      expect(
        config.getFileHistoryManager()!.canRewind(snapshot.messageId),
      ).toBe(true);
      const restored = await store
        .repository()
        .resolveSession(filePath, { sessionId });
      expect(
        restored!.chain.map((message) => [message.uuid, message.parentUuid]),
      ).toEqual([
        [messages[0].uuid, null],
        [messages[1].uuid, messages[0].uuid],
        [blocked.uuid, messages[1].uuid],
        [next.uuid, blocked.uuid],
      ]);
    } finally {
      deny = false;
      await result.current.dispose().catch(() => undefined);
      await store.close().catch(() => undefined);
    }
  });

  // 【補足】書き込みが塞がれたままなら LLM を呼ばず、トランスクリプトのパスと権限確認の案内を含むエラーを表示すること。
  // 保存できない状態で会話を続けると、その後のやり取りが全部失われるため。
  it('reports the transcript path and retry guidance without querying while writes remain blocked', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const addItem = vi.fn();
    const { result } = await renderOrchestrator(config, { addItem });
    await result.current.replaceMessages([], config.getSessionId(), {
      restoreExistingSession: true,
      transcriptProjectRoot: mainRoot,
    });
    const writer = coreMocks.transcriptWriterInstances.at(-1)!;
    const failure = Object.assign(
      new Error(`EACCES: permission denied, open '${writer.args.filePath}'`),
      { code: 'EACCES', syscall: 'open', path: writer.args.filePath },
    );
    writer.recordMessages!.mockRejectedValue(failure);
    vi.mocked(isChainParticipant).mockReturnValue(true);
    vi.mocked(executeUserInput).mockResolvedValueOnce({
      messages: [
        {
          type: 'user',
          uuid: 'input-1',
          timestamp: '2026-10-27T00:00:00.000Z',
          message: { role: 'user', content: 'hello' },
        } as Message,
      ],
      shouldQuery: true,
    });
    vi.mocked(query).mockClear();

    await result.current.submitQuery('hello', { useInputProcessor: true });
    await result.current.submitQuery('retry', { useInputProcessor: true });

    expect(query).not.toHaveBeenCalled();
    const transcriptError = addItem.mock.calls
      .map(([item]) => item as { type?: string; text?: string })
      .find(
        (item) =>
          item.type === MessageType.ERROR &&
          item.text?.includes(writer.args.filePath),
      );
    expect(transcriptError?.text).toContain(
      'Failed to save the session transcript',
    );
    expect(transcriptError?.text).toContain('permissions');
  });

  // 【補足】query 前のファイルスナップショット作成に失敗したら、エラーを表示してターンをきちんと終わらせ（finishTurn）、
  // 再起動しなくても次の送信を受け付けること。ターンが終わらないと TUI が「処理中」のまま固まる。
  it('finishes a failed pre-query snapshot and accepts the next submission without restart', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const finishTurn = vi.fn();
    const onTurnComplete = vi.fn();
    const onCoreEvent = vi.fn();
    const { result, addItem } = await renderOrchestrator(config, {
      runtimeProjection: { ...NOOP_RUNTIME_PROJECTION, finishTurn },
      onTurnComplete,
      onCoreEvent,
    });
    await result.current.replaceMessages([], config.getSessionId(), {
      restoreExistingSession: true,
      transcriptProjectRoot: mainRoot,
    });
    const snapshots = coreMocks.fileHistoryManagerInstances.at(-1)!;
    snapshots.makeSnapshot.mockRejectedValueOnce(
      Object.assign(new Error('ENOSPC: no space left on device, write'), {
        code: 'ENOSPC',
      }),
    );
    vi.mocked(query).mockClear();
    await expect(result.current.submitQuery('first')).resolves.toBeUndefined();
    expect(query).not.toHaveBeenCalled();
    expect(finishTurn).toHaveBeenCalledOnce();
    expect(addItem).toHaveBeenCalledWith(
      expect.objectContaining({ type: MessageType.ERROR }),
      expect.any(Number),
      true,
    );
    expect(onTurnComplete).not.toHaveBeenCalled();
    expect(onCoreEvent).not.toHaveBeenCalled();
    await result.current.submitQuery('after cleanup');
    expect(query).toHaveBeenCalledOnce();
    expect(finishTurn).toHaveBeenCalledTimes(2);
  });

  // 【補足】永続化失敗でターンが中断されたとき、既に完了していたツール結果は保存キューから吐き出し（drain）、
  // 回復後の再開ではそのツールを再実行しないこと。ファイル編集などの副作用が二重に起きるのを防ぐ。
  it('drains completed tool results and resumes without executing the tools again', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const finishTurn = vi.fn();
    const { result } = await renderOrchestrator(config, {
      runtimeProjection: { ...NOOP_RUNTIME_PROJECTION, finishTurn },
    });
    await result.current.replaceMessages([], config.getSessionId(), {
      restoreExistingSession: true,
      transcriptProjectRoot: mainRoot,
    });
    const writer = coreMocks.transcriptWriterInstances.at(-1)!;
    let full = true;
    writer.recordMessages!.mockImplementation(async (messages: Message[]) => {
      if (full && messages[0].uuid === 'finished-tool') {
        throw Object.assign(new Error('ENOSPC: write failed'), {
          code: 'ENOSPC',
        });
      }
      return messages.at(-1)?.uuid ?? null;
    });
    let executedTools = 0;
    const releaseQuery = vi.fn();
    vi.mocked(query).mockImplementation(async function* (options: {
      prompt: string;
    }) {
      try {
        if (options.prompt === 'first') {
          yield { ...rewindMessages()[0], uuid: 'first' };
          executedTools += 2;
          yield {
            type: 'user',
            uuid: 'finished-tool',
            timestamp: '2026-10-09T00:00:00.000Z',
            message: {
              role: 'user',
              content: [
                { type: 'tool_result', tool_use_id: 'tool-1', content: 'done' },
              ],
            },
          } as Message;
          // A parallel tool already finished when persistence aborted the turn.
          // 永続化処理がターンを中断した時点で、並列のツール実行は1件完了しています。
          yield {
            type: 'user',
            uuid: 'parallel-tool',
            timestamp: '2026-10-09T00:00:00.000Z',
            message: {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: 'tool-2',
                  content: 'done too',
                },
              ],
            },
          } as Message;
        } else {
          yield { ...rewindMessages()[0], uuid: 'next' };
        }
        return { reason: 'end_turn' };
      } finally {
        releaseQuery();
      }
    } as never);
    await result.current.submitQuery('first');
    expect(finishTurn).toHaveBeenCalledOnce();
    expect(releaseQuery).toHaveBeenCalledOnce();
    expect(executedTools).toBe(2);
    // Still full: the next submission stops before starting another query.
    // まだ空きがないため、次の送信も新たなクエリを開始する前に停止します。
    await result.current.submitQuery('still full');
    expect(query).toHaveBeenCalledOnce();
    full = false;
    await result.current.submitQuery('continue');
    expect(query).toHaveBeenCalledTimes(2);
    expect(executedTools).toBe(2);
    expect(result.current.getMessages().map((message) => message.uuid)).toEqual(
      ['first', 'finished-tool', 'parallel-tool', 'next'],
    );
    expect(writer.recordMessages).toHaveBeenLastCalledWith([
      expect.objectContaining({ uuid: 'next' }),
    ]);
  });

  // 【補足】巻き戻し計画を立てる前に、未保存のトランスクリプト記録を先に書き出す（flush）こと。
  // 書き出し前の記録が巻き戻し後に遅れて書かれると、消したはずのメッセージがファイルに復活する。
  it('flushes pending transcript records before planning a local rewind', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const pendingMessage = {
      type: 'user',
      uuid: 'pending-user',
      timestamp: '2026-08-04T00:00:03.000Z',
      message: { role: 'user', content: 'pending' },
    } as Message;
    const writer = {
      adoptMainParentUuid: vi.fn(),
      close: vi.fn(async () => undefined),
      getSessionId: () => 'current-session',
      recordActiveLeaf: vi.fn(async () => undefined),
      recordAiTitle: vi.fn(async () => undefined),
      recordCustomTitle: vi.fn(async () => undefined),
      recordFileHistorySnapshot: vi.fn(async () => undefined),
      recordMessages: vi.fn(
        async (messages: Message[]) => messages.at(-1)?.uuid ?? null,
      ),
      recordRuntimeConfig: vi.fn(async () => undefined),
      recordTokenStats: vi.fn(async () => undefined),
      recordWorktreeState: vi.fn(async () => undefined),
    };
    const acquireSessionWriter = vi
      .fn()
      .mockRejectedValueOnce(new Error('writer unavailable'))
      .mockResolvedValue(writer);
    vi.mocked(config.getTranscriptStore).mockReturnValue({
      acquireSessionWriter,
    } as unknown as ReturnType<Config['getTranscriptStore']>);
    vi.mocked(isChainParticipant).mockReturnValue(true);
    const { result } = await renderOrchestrator(config);

    await result.current.recordMessage(pendingMessage);
    const messages = rewindMessages();
    await result.current.replaceMessages(messages, 'current-session', {
      restoreExistingSession: true,
      transcriptProjectRoot: mainRoot,
    });

    await result.current.rewindConversation('user-b', {
      getExternalRevision: () => 0,
      assertReady: () => undefined,
      commitView: vi.fn(),
      restoreView: vi.fn(),
    });

    expect(writer.adoptMainParentUuid).toHaveBeenCalledWith('user-b');
    expect(writer.recordMessages).toHaveBeenCalledWith([pendingMessage]);
    expect(writer.recordMessages.mock.invocationCallOrder[0]).toBeLessThan(
      coreMocks.executeConversationRewind.mock.invocationCallOrder[0],
    );
  });

  // 【補足】巻き戻しマーカー（新しい leaf）の保存に失敗したら、メッセージも画面も一切変えないこと（全か無か）。
  it('leaves local messages and view unchanged when marker persistence fails', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    vi.mocked(isChainParticipant).mockReturnValue(true);
    const { result } = await renderOrchestrator(config);
    const messages = rewindMessages();
    await result.current.replaceMessages(messages, 'current-session', {
      restoreExistingSession: true,
      transcriptProjectRoot: mainRoot,
    });
    const writer = coreMocks.transcriptWriterInstances.at(-1)!;
    writer.recordActiveLeaf.mockRejectedValueOnce(new Error('disk failed'));
    const commitView = vi.fn();
    const restoreView = vi.fn();

    await expect(
      result.current.rewindConversation('user-b', {
        getExternalRevision: () => 0,
        assertReady: () => undefined,
        commitView,
        restoreView,
      }),
    ).rejects.toThrow('disk failed');
    expect(result.current.getMessages()).toEqual(messages);
    expect(commitView).not.toHaveBeenCalled();
    expect(restoreView).not.toHaveBeenCalled();
  });

  // 【補足】マーカー保存中に外部の状態（getExternalRevision が返すリビジョン）が変わったら巻き戻しを中止し、
  // 元の leaf を再記録して補償（ロールバック）すること。並行して届いた更新を巻き戻しで上書きしないため。
  it('compensates the old leaf when the external revision changes', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    vi.mocked(isChainParticipant).mockReturnValue(true);
    const { result } = await renderOrchestrator(config);
    const messages = rewindMessages();
    await result.current.replaceMessages(messages, 'current-session', {
      restoreExistingSession: true,
      transcriptProjectRoot: mainRoot,
    });
    const writer = coreMocks.transcriptWriterInstances.at(-1)!;
    const marker = deferred<void>();
    writer.recordActiveLeaf
      .mockImplementationOnce(() => marker.promise)
      .mockResolvedValueOnce(undefined);
    let revision = 1;

    const pending = result.current.rewindConversation('user-b', {
      getExternalRevision: () => revision,
      assertReady: () => undefined,
      commitView: vi.fn(),
      restoreView: vi.fn(),
    });
    await vi.waitFor(() =>
      expect(writer.recordActiveLeaf).toHaveBeenCalledTimes(1),
    );
    revision += 1;
    marker.resolve();

    await expect(pending).rejects.toMatchObject({
      code: 'state-changed',
    });
    expect(writer.recordActiveLeaf).toHaveBeenNthCalledWith(2, 'user-b', {
      explicit: true,
      rewound: false,
      durable: true,
    });
    expect(result.current.getMessages()).toEqual(messages);
  });

  // 【補足】巻き戻し後に記録する次のメッセージの親（parentUuid）は、残した末尾メッセージになること。
  // トランスクリプトは親子リンクで会話の枝を表すため、親を誤ると巻き戻した枝に続けて書かれてしまう。
  it('uses the retained local leaf as the parent of the next recorded message', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    vi.mocked(isChainParticipant).mockReturnValue(true);
    const { result } = await renderOrchestrator(config);
    const messages = rewindMessages();
    await result.current.replaceMessages(messages, 'current-session', {
      restoreExistingSession: true,
      transcriptProjectRoot: mainRoot,
    });
    const writer = coreMocks.transcriptWriterInstances.at(-1)!;
    await result.current.rewindConversation('user-b', {
      getExternalRevision: () => 0,
      assertReady: () => undefined,
      commitView: vi.fn(),
      restoreView: vi.fn(),
    });
    writer.recordMessages?.mockClear();
    const next = {
      type: 'user',
      uuid: 'user-c',
      timestamp: '2026-08-04T00:00:04.000Z',
      message: { role: 'user', content: 'C' },
    } as Message;

    await result.current.recordMessage(next);

    expect(writer.recordActiveLeaf).toHaveBeenCalledWith('assistant-a', {
      explicit: true,
      rewound: true,
      durable: true,
    });
    expect(writer.recordMessages).toHaveBeenCalledWith([next]);
  });

  // 【補足】Remote Control 用の成果物提示ツール（present_files）の登録・解除が、メインエージェント専用の
  // ルートツールレジストリへ委譲されること。サブエージェントのレジストリに漏れると子エージェントからも呼べてしまう。
  it('hosts Remote Control artifact delivery in the root-only tool registry', async () => {
    const dirs = createDirs();
    const { config } = createConfig({
      directories: [dirs.mainRoot],
      targetDir: dirs.mainRoot,
    });
    const { result } = await renderOrchestrator(config);
    const presenter = vi.fn(async () => []);

    expect(coreMocks.promptAssemblerContexts).toContain(config.getSessionId());
    expect(rootToolRegistryMocks.mainRegistryProviders).toEqual([
      expect.any(Function),
    ]);

    const { PresentFilesTool } = await import(
      '../../session/artifacts/presentFilesTool.js'
    );
    result.current.toolRegistry.unregisterTool(
      'mcp__qw-builtin__present_files',
    );
    result.current.toolRegistry.registerTool(new PresentFilesTool(presenter));

    expect(rootToolRegistryMocks.unregisterTool).toHaveBeenCalledWith(
      'mcp__qw-builtin__present_files',
    );
    expect(rootToolRegistryMocks.registerTool).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'mcp__qw-builtin__present_files',
        present: presenter,
      }),
    );

    result.current.toolRegistry.unregisterTool(
      'mcp__qw-builtin__present_files',
    );
    expect(rootToolRegistryMocks.unregisterTool).toHaveBeenLastCalledWith(
      'mcp__qw-builtin__present_files',
    );
  });

  // 【補足】resume 時は、メッセージを再構築する前に Config のセッション ID を新しい ID に切り替えること。
  // 再構築中に作られる記録・キャッシュが旧セッション ID に紐づくのを防ぐ。
  it('sets the config session id before rebuilding resumed messages', async () => {
    const dirs = createDirs();
    const { config } = createConfig({
      directories: [dirs.mainRoot],
      targetDir: dirs.mainRoot,
    });
    const { result, unmount } = await renderOrchestrator(config);
    const setSessionIdMock = vi.mocked(config.setSessionId);
    const schedulerContext = config;

    await replaceMessages(result, 'target-session', {
      restoreExistingSession: true,
      setConfigSessionId: true,
      transcriptProjectRoot: dirs.mainRoot,
    });

    expect(setSessionIdMock).toHaveBeenCalledWith('target-session');
    expect(config.getSessionId()).toBe('target-session');
    expect(schedulerContext.getSessionId()).toBe('target-session');
    expect(coreMocks.sessionStateStoreInstances.at(-1)?.args.sessionId).toBe(
      'target-session',
    );
    expect(setSessionIdMock.mock.invocationCallOrder[0]).toBeLessThan(
      coreMocks.sessionStateStoreInstances.at(-1)!.setWorkspaceDirectories.mock
        .invocationCallOrder[0],
    );

    unmount();
  });

  // 【補足】resume したセッションの使用量（credits）永続化のバインドが完了してから、タイトル生成（これも LLM 呼び出しで課金対象）を
  // 始めること。順序が逆だとタイトル生成の使用量が記録先の無いまま失われる。
  it('restores credits before starting resumed-session title generation', async () => {
    const dirs = createDirs();
    const { config } = createConfig({
      directories: [dirs.mainRoot],
      targetDir: dirs.mainRoot,
    });
    let resolveCreditsBinding:
      | ((dispose: () => Promise<void>) => void)
      | undefined;
    coreMocks.bindSessionUsagePersistence.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCreditsBinding = resolve;
        }),
    );
    vi.mocked(isChainParticipant).mockReturnValue(true);
    const { result } = await renderOrchestrator(config);
    const resumedMessage = {
      type: 'user',
      uuid: 'resumed-user-message',
      message: { content: [{ type: 'text', text: 'resume this work' }] },
    } as Message;

    const resume = result.current.replaceMessages(
      [resumedMessage],
      'resumed-session',
      {
        restoreExistingSession: true,
        setConfigSessionId: true,
        transcriptProjectRoot: dirs.mainRoot,
      },
    );
    await vi.waitFor(() => {
      expect(coreMocks.bindSessionUsagePersistence).toHaveBeenCalled();
    });
    expect(generateSessionTitleForCurrentSession).not.toHaveBeenCalled();

    resolveCreditsBinding?.(async () => undefined);
    await resume;
    await new Promise((resolve) => setImmediate(resolve));

    expect(generateSessionTitleForCurrentSession).toHaveBeenCalledTimes(1);
    expect(
      coreMocks.bindSessionUsagePersistence.mock.invocationCallOrder[0],
    ).toBeLessThan(
      vi.mocked(generateSessionTitleForCurrentSession).mock
        .invocationCallOrder[0],
    );
  });

  // 【補足】対話操作（巻き戻し・resume・履歴再読み込み）で前の使用量バインドを破棄するときは、精算待ちに上限
  // （INTERACTIVE_USAGE_REQUEST_SETTLE_TIMEOUT_MS）を付けること。終了時用の 30 秒を使うと TUI が固まって見える。
  it('caps the settle wait when an interactive path disposes the previous credits binding', async () => {
    const dirs = createDirs();
    const { config } = createConfig({
      directories: [dirs.mainRoot],
      targetDir: dirs.mainRoot,
    });
    // The 30s default belongs to shutdown only; a rewind / resume / history
    // reload must never stall the TUI on credits settlement (issue 0050).
    // 既定の30秒はシャットダウン時だけ使います。
    // 巻き戻し、再開、履歴の再読み込みでは、クレジット精算を待って TUI が止まらないようにします（issue 0050）。
    const disposePrevious = vi.fn(async () => undefined);
    coreMocks.bindSessionUsagePersistence.mockResolvedValueOnce(
      disposePrevious,
    );
    const { result } = await renderOrchestrator(config);

    const firstMessage = {
      type: 'user',
      uuid: 'first-user-message',
      message: { content: [{ type: 'text', text: 'first session' }] },
    } as Message;
    await result.current.replaceMessages([firstMessage], 'first-session', {
      restoreExistingSession: true,
      setConfigSessionId: true,
      transcriptProjectRoot: dirs.mainRoot,
    });
    expect(disposePrevious).not.toHaveBeenCalled();

    const secondMessage = {
      type: 'user',
      uuid: 'second-user-message',
      message: { content: [{ type: 'text', text: 'second session' }] },
    } as Message;
    await result.current.replaceMessages([secondMessage], 'second-session', {
      restoreExistingSession: true,
      setConfigSessionId: true,
      transcriptProjectRoot: dirs.mainRoot,
    });

    expect(disposePrevious).toHaveBeenCalledExactlyOnceWith({
      settleTimeoutMs: 1_500,
    });
  });

  // 【補足】セッション切替時、旧セッションの未保存記録は旧セッションの書き込み器で書き切ってから close すること。
  // 新しい書き込み器に流れると、別セッションのファイルに混入する。
  it('drains pending records through their owning writer before closing it', async () => {
    const dirs = createDirs();
    const { config } = createConfig({
      directories: [dirs.mainRoot],
      targetDir: dirs.mainRoot,
    });
    const { result } = await renderOrchestrator(config);
    await result.current.replaceMessages([], 'current-session', {
      restoreExistingSession: true,
      transcriptProjectRoot: dirs.mainRoot,
    });
    const previousWriter = coreMocks.transcriptWriterInstances.at(-1)!;
    const pendingMessage = {
      type: 'user',
      uuid: 'previous-session-pending-user',
      timestamp: '2026-09-11T00:00:00.000Z',
      message: { role: 'user', content: 'persist before navigating away' },
    } as Message;
    previousWriter.recordMessages?.mockRejectedValueOnce(
      new Error('transient append failure'),
    );

    await result.current.recordMessage(pendingMessage);
    expect(previousWriter.recordMessages).toHaveBeenCalledTimes(1);

    await result.current.replaceMessages([], 'next-session', {
      restoreExistingSession: true,
      setConfigSessionId: true,
      transcriptProjectRoot: dirs.mainRoot,
    });

    expect(previousWriter.recordMessages).toHaveBeenCalledTimes(2);
    expect(previousWriter.recordMessages).toHaveBeenLastCalledWith([
      pendingMessage,
    ]);
    expect(
      previousWriter.recordMessages?.mock.invocationCallOrder.at(-1),
    ).toBeLessThan(previousWriter.close.mock.invocationCallOrder[0]!);
    const nextWriter = coreMocks.transcriptWriterInstances.at(-1)!;
    expect(nextWriter).not.toBe(previousWriter);
    expect(nextWriter.recordMessages).not.toHaveBeenCalledWith([
      pendingMessage,
    ]);
  });

  // 【補足】切替先セッションの書き込み器がまだ準備中（公開前）に発生した記録はキューに貯め、準備完了後に書くこと。
  it('queues target-session records until the target writer is published', async () => {
    const dirs = createDirs();
    const { config } = createConfig({
      directories: [dirs.mainRoot],
      targetDir: dirs.mainRoot,
    });
    const { result } = await renderOrchestrator(config);
    await result.current.replaceMessages([], 'current-session', {
      restoreExistingSession: true,
      transcriptProjectRoot: dirs.mainRoot,
    });
    const previousWriter = coreMocks.transcriptWriterInstances.at(-1)!;
    previousWriter.recordMessages?.mockClear();

    const targetStore = config.getTranscriptStore();
    const acquireTargetWriter = vi.mocked(targetStore.acquireSessionWriter);
    const acquireTargetWriterImpl = acquireTargetWriter.getMockImplementation();
    if (!acquireTargetWriterImpl) {
      throw new Error('Expected a transcript writer acquisition mock.');
    }
    const writerGate = deferred<void>();
    acquireTargetWriter.mockImplementation(async (options) => {
      await writerGate.promise;
      return acquireTargetWriterImpl(options);
    });
    vi.mocked(config.getTranscriptStore).mockReturnValue(targetStore);

    const switching = result.current.replaceMessages([], 'target-session', {
      restoreExistingSession: true,
      setConfigSessionId: true,
      transcriptProjectRoot: dirs.mainRoot,
    });
    await vi.waitFor(() => {
      expect(config.getSessionId()).toBe('target-session');
      expect(acquireTargetWriter).toHaveBeenCalledTimes(1);
    });

    const duringSwitch = {
      type: 'user',
      uuid: 'target-session-during-switch',
      timestamp: '2026-09-11T00:00:01.000Z',
      message: { role: 'user', content: 'record in the target session' },
    } as Message;
    const recording = result.current.recordMessage(duringSwitch);
    await new Promise((resolve) => setImmediate(resolve));
    expect(previousWriter.recordMessages).not.toHaveBeenCalled();

    writerGate.resolve();
    await Promise.all([switching, recording]);

    const targetWriter = coreMocks.transcriptWriterInstances.at(-1)!;
    expect(targetWriter).not.toBe(previousWriter);
    expect(targetWriter.recordMessages).toHaveBeenCalledWith([duringSwitch]);
    expect(previousWriter.recordMessages).not.toHaveBeenCalledWith([
      duringSwitch,
    ]);
  });

  // 【補足】セッション切替前に、生成中のプロンプト候補（次の入力の提案）を中断し保存も済ませること。
  // 旧セッション向けの候補が新セッションで表示されるのを防ぐ。
  it('aborts and flushes a prompt suggestion before switching sessions', async () => {
    const dirs = createDirs();
    const { config } = createConfig({
      directories: [dirs.mainRoot],
      targetDir: dirs.mainRoot,
    });
    const { result } = await renderOrchestrator(config);
    await result.current.replaceMessages([], config.getSessionId(), {
      restoreExistingSession: true,
      transcriptProjectRoot: dirs.mainRoot,
    });
    const previousStore = coreMocks.sessionStateStoreInstances.at(-1);
    let suggestionSignal: AbortSignal | undefined;
    coreMocks.tryGeneratePromptSuggestion.mockImplementationOnce(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise((resolve) => {
          suggestionSignal = signal;
          signal.addEventListener('abort', () => resolve(null), {
            once: true,
          });
        }),
    );
    coreMocks.flushSessionUsage.mockClear();

    await result.current.submitQuery('finish the code change');
    await vi.waitFor(() => {
      expect(coreMocks.tryGeneratePromptSuggestion).toHaveBeenCalledTimes(1);
    });

    await result.current.replaceMessages([], 'next-session', {
      restoreExistingSession: true,
      setConfigSessionId: true,
      transcriptProjectRoot: dirs.mainRoot,
    });

    expect(suggestionSignal?.aborted).toBe(true);
    expect(coreMocks.flushSessionUsage).toHaveBeenCalledWith(previousStore);
  });

  // 【補足】worktree 内から「worktree を使っていない通常セッション」を resume したら、cwd と Config（targetDir 等）を
  // 元プロジェクトへ戻すこと。戻さないと通常セッションのツールが worktree 側のファイルを編集してしまう。
  it('resets cwd/config when resuming a non-worktree session from a worktree', async () => {
    const dirs = createDirs();
    process.chdir(dirs.oldWorktreeRoot);
    const worktreeSettings = createWorktreeSettings(
      dirs.oldWorktreeRoot,
      dirs.mainRoot,
    );
    const { config, workspaceContext } = createConfig({
      directories: [
        dirs.oldWorktreeRoot,
        dirs.oldWorktreeChild,
        dirs.oldWorktreeChildLink,
        dirs.mainRoot,
        dirs.extraRoot,
      ],
      targetDir: dirs.oldWorktreeRoot,
      worktreeSettings,
    });
    const { result, unmount } = await renderOrchestrator(config);

    await replaceMessages(result, 'main-session', {
      restoreExistingSession: true,
      transcriptProjectRoot: dirs.mainRoot,
    });

    expect(config.setTargetDir).toHaveBeenCalledWith(dirs.mainRoot);
    expect(config.setWorkingDir).toHaveBeenCalledWith(dirs.mainRoot);
    expect(config.setWorktreeSettings).toHaveBeenCalledWith(undefined);
    expect(realpathSync(process.cwd())).toBe(realpathSync(dirs.mainRoot));
    expect(workspaceContext.setDirectories).toHaveBeenCalledWith([
      dirs.mainRoot,
      dirs.extraRoot,
    ]);
    expect(coreMocks.transcriptWriterInstances.at(-1)?.args.cwd).toBe(
      dirs.mainRoot,
    );
    expect(coreMocks.fileHistoryManagerInstances.at(-1)?.args.cwd).toBe(
      dirs.mainRoot,
    );

    unmount();
  });

  // 【補足】通常の resume で FileChanged フックの監視パスを新しい cwd に付け替え、切替が確定（commit）したときだけ
  // 通知すること。失敗時（failure=true）は通知せず元の監視を維持する。
  it.each([false, true])(
    'rebinds FileChanged paths during ordinary resume and only notifies a committed switch (failure=%s)',
    async (failResume) => {
      const dirs = createDirs();
      process.chdir(dirs.oldWorktreeRoot);
      const { config } = createConfig({
        directories: [dirs.oldWorktreeRoot],
        targetDir: dirs.oldWorktreeRoot,
        worktreeSettings: createWorktreeSettings(
          dirs.oldWorktreeRoot,
          dirs.mainRoot,
        ),
      });
      const { result, unmount } = await renderOrchestrator(config);
      vi.spyOn(config, 'getHookSystem').mockReturnValue({
        updateFileWatcherCwd: fixtureFileWatcher.updateFileWatcherCwd,
      } as never);
      fixtureFileWatcher.initializeFileChangedWatcher(
        dirs.oldWorktreeRoot,
        {
          getHooksForEvent: () => [{ matcher: 'watched.txt' }],
        } as unknown as HookRegistry,
        {
          fireFileChangedEvent: vi.fn(async () => undefined),
        } as unknown as HookEventHandler,
      );
      const notifyCwdChanged = vi.spyOn(Shell, 'notifyCwdChanged');
      const resumeGate = deferred<void>();
      coreMocks.applyResumeWorktreeState.mockImplementationOnce(
        async (_config, _state, record) => {
          await resumeGate.promise;
          await record(null);
          if (failResume) throw new Error('resume failed');
          return {
            status: 'ordinary',
            worktreeSession: null,
            acceptLegacyFileHistorySnapshots: true,
          };
        },
      );
      const resume = replaceMessages(result, 'ordinary-session', {
        restoreExistingSession: true,
        transcriptProjectRoot: dirs.mainRoot,
        worktreeSession: null,
      });
      const completion = (async () => {
        if (failResume) {
          await expect(resume).rejects.toThrow('resume failed');
        } else {
          await resume;
        }
      })();
      try {
        await waitFor(() =>
          expect(coreMocks.applyResumeWorktreeState).toHaveBeenCalled(),
        );
        expect(watch).toHaveBeenLastCalledWith(
          [nodePath.join(dirs.mainRoot, 'watched.txt')],
          expect.anything(),
        );
        expect(notifyCwdChanged).not.toHaveBeenCalled();
      } finally {
        resumeGate.resolve();
        await completion;
        unmount();
      }
      const expectedCwd = failResume ? dirs.oldWorktreeRoot : dirs.mainRoot;
      expect(config.getWorkingDir()).toBe(expectedCwd);
      expect(watch).toHaveBeenLastCalledWith(
        [nodePath.join(expectedCwd, 'watched.txt')],
        expect.anything(),
      );
      if (failResume) {
        expect(notifyCwdChanged).not.toHaveBeenCalled();
      } else {
        expect(notifyCwdChanged).toHaveBeenCalledWith(
          dirs.oldWorktreeRoot,
          dirs.mainRoot,
          null,
        );
      }
      notifyCwdChanged.mockRestore();
    },
  );

  // 【補足】worktree への resume は、ファイル履歴（FileHistory）の復元が終わってから確定すること。
  // 復元に失敗したら cwd・worktree 設定を元に戻す（中途半端に切り替わった状態を残さない）。
  it.each([false, true])(
    'commits worktree resume only after FileHistory rehydration (failure=%s)',
    async (failResume) => {
      const dirs = createDirs();
      const oldCwd = realpathSync(dirs.oldWorktreeRoot);
      const nextCwd = realpathSync(dirs.targetWorktreeRoot);
      const originalCwd = realpathSync(dirs.mainRoot);
      process.chdir(oldCwd);
      const previousHistory = new RealFileHistoryManager({
        cwd: oldCwd,
        sessionId: 'current-session',
        enabled: true,
      });
      await previousHistory.makeSnapshot('previous-message');
      const previousSnapshots = previousHistory.getSnapshots();
      const { config, workspaceContext } = createConfig({
        directories: [oldCwd],
        targetDir: oldCwd,
        worktreeSettings: createWorktreeSettings(oldCwd, originalCwd),
        fileHistoryManager: previousHistory,
      });
      const { result } = await renderOrchestrator(config, {
        deferInitialTranscriptWriter: true,
      });
      coreMocks.applyResumeWorktreeState.mockImplementationOnce(
        async (config, state, recordWorktreeState) => {
          const outcome = await worktreeSessionService.restore(
            {
              config,
              sessionId: config.getSessionId(),
              phase: 'restore',
              recordWorktreeState,
            },
            state,
          );
          if (outcome.status !== 'restored') {
            throw new Error(JSON.stringify(outcome));
          }
          return {
            status: 'restored',
            worktreeSession: state,
            acceptLegacyFileHistorySnapshots: false,
          };
        },
      );
      const reachedRehydration = deferred<void>();
      const rehydrate = deferred<void>();
      coreMocks.rehydrateFileHistory.mockImplementationOnce(async () => {
        reachedRehydration.resolve();
        await rehydrate.promise;
        if (failResume) throw new Error('rehydration failed');
      });
      const notify = vi.spyOn(Shell, 'notifyCwdChanged');
      const resume = result.current.replaceMessages([], 'next-session', {
        restoreExistingSession: true,
        setConfigSessionId: true,
        transcriptProjectRoot: originalCwd,
        targetWorkspaceDirectories: [dirs.extraRoot],
        fileHistorySnapshots: [],
        worktreeSession: {
          sessionId: 'next-session',
          worktreeName: 'target',
          worktreePath: nextCwd,
          worktreeCwd: nextCwd,
          originalCwd,
          hookBased: true,
          lifecycle: 'attached',
        },
      });
      const completion = resume.then(
        () => undefined,
        (error: unknown) => error,
      );
      try {
        await Promise.race([
          reachedRehydration.promise,
          completion.then((error) => {
            if (error) throw error;
          }),
        ]);
        expect(config.getWorkingDir()).toBe(nextCwd);
        expect(notify).not.toHaveBeenCalled();
        rehydrate.resolve();
        const error = await completion;
        if (failResume) {
          expect(error).toEqual(new Error('rehydration failed'));
          expect(config.getWorkingDir()).toBe(oldCwd);
          expect(workspaceContext.getDirectories()).toEqual([oldCwd]);
          expect(config.getFileHistoryManager()).toBe(previousHistory);
          expect(previousHistory.getSnapshots()).toEqual(previousSnapshots);
          expect(notify).not.toHaveBeenCalled();
        } else {
          expect(error).toBeUndefined();
          expect(workspaceContext.getDirectories()).toContain(dirs.extraRoot);
          expect(notify).toHaveBeenCalledExactlyOnceWith(oldCwd, nextCwd, null);
        }
      } finally {
        rehydrate.resolve();
        await completion;
        notify.mockRestore();
      }
    },
  );

  // 【補足】worktree セッションのトランスクリプト書き込み器は worktree ではなく元プロジェクト（originalCwd）配下に置くこと。
  // worktree は削除されうるため、そこに置くと会話ログも一緒に消える。
  it('anchors a new worktree session writer at originalCwd before recording runtime state', async () => {
    const dirs = createDirs();
    process.chdir(dirs.oldWorktreeRoot);
    const worktreeSettings = createWorktreeSettings(
      dirs.oldWorktreeRoot,
      dirs.mainRoot,
    );
    const { config } = createConfig({
      directories: [dirs.oldWorktreeRoot],
      targetDir: dirs.oldWorktreeRoot,
      worktreeSettings,
    });
    const { result, unmount } = await renderOrchestrator(config);

    await result.current.replaceMessages([], config.getSessionId(), {
      restoreExistingSession: false,
    });

    const writer = coreMocks.transcriptWriterInstances.at(-1);
    expect(writer?.args.cwd).toBe(dirs.mainRoot);
    expect(writer?.args.filePath).toBe(
      nodePath.join(dirs.mainRoot, 'current-session.jsonl'),
    );
    expect(writer?.recordWorktreeState).toHaveBeenCalledWith(
      expect.objectContaining({
        originalCwd: dirs.mainRoot,
        worktreeCwd: dirs.oldWorktreeRoot,
      }),
    );
    unmount();
  });

  // 【補足】旧形式の保存場所を使い続ける（移動しない）書き込み器の場合、そのパスをランタイムバインディング経由で正しく報告すること。
  it('reports the retained legacy writer path through the runtime binding', async () => {
    const dirs = createDirs();
    const legacyTranscriptPath = nodePath.join(
      dirs.oldWorktreeRoot,
      'legacy-session.jsonl',
    );
    const { config } = createConfig({
      directories: [dirs.oldWorktreeRoot],
      targetDir: dirs.oldWorktreeRoot,
      worktreeSettings: createWorktreeSettings(
        dirs.oldWorktreeRoot,
        dirs.mainRoot,
      ),
    });
    vi.mocked(migrateLegacyWorktreeTranscript).mockResolvedValueOnce(undefined);
    const { result, unmount } = await renderHook(() =>
      useLocalTuiSessionOrchestrator({
        addItem: vi.fn(),
        config,
        focusMachine: null,
        getPreferredEditor: () => undefined,
        initialConversationHistory: undefined,
        onCancelSubmit: vi.fn(),
        runtimeProjectionRef: {
          current: NOOP_RUNTIME_PROJECTION,
        } as MutableRefObject<RuntimeProjectionController>,
        settings: {
          merged: {
            security: { auth: { selectedType: AuthType.QODER_BROWSER } },
            promptSuggestionEnabled: true,
          },
        } as unknown as LoadedSettings,
        version: 'test-version',
      }),
    );

    await result.current.replaceMessages([], 'legacy-session', {
      restoreExistingSession: true,
      sessionPath: legacyTranscriptPath,
      transcriptProjectRoot: dirs.mainRoot,
    });

    const binding = vi
      .mocked(config.registerSessionRuntimeBinding)
      .mock.calls.map(([value]) => value)
      .findLast((value) => value !== undefined);

    expect(binding?.getTranscriptPath?.()).toBe(legacyTranscriptPath);
    unmount();
  });

  // 【補足】worktree を抜けた後の旧形式セッションを resume するときは、元プロジェクトで再開し、書き込み器のファイルは移動しないこと。
  it('resumes an exited legacy session in its original project without moving its writer', async () => {
    const dirs = createDirs();
    const legacyTranscriptPath = nodePath.join(
      dirs.oldWorktreeRoot,
      'legacy-session.jsonl',
    );
    const { config } = createConfig({
      directories: [dirs.oldWorktreeRoot],
      targetDir: dirs.oldWorktreeRoot,
    });
    const { result, unmount } = await renderOrchestrator(config);

    await result.current.replaceMessages([], 'legacy-session', {
      restoreExistingSession: true,
      sessionPath: legacyTranscriptPath,
      transcriptProjectRoot: dirs.oldWorktreeRoot,
      originalCwd: dirs.mainRoot,
      worktreeSession: null,
    });

    expect(config.getWorkingDir()).toBe(dirs.mainRoot);
    expect(coreMocks.transcriptWriterInstances.at(-1)?.args).toMatchObject({
      filePath: legacyTranscriptPath,
      cwd: dirs.mainRoot,
    });
    unmount();
  });

  // 【補足】resume 先セッションのワークスペースディレクトリが（既に使われなくなった）worktree 配下でも、そのまま維持すること。
  it('keeps target session workspace directories under the stale worktree root', async () => {
    const dirs = createDirs();
    process.chdir(dirs.oldWorktreeRoot);
    const { config, workspaceContext } = createConfig({
      directories: [
        dirs.oldWorktreeRoot,
        dirs.oldWorktreeChild,
        dirs.mainRoot,
        dirs.extraRoot,
      ],
      targetDir: dirs.oldWorktreeRoot,
      worktreeSettings: createWorktreeSettings(
        dirs.oldWorktreeRoot,
        dirs.mainRoot,
      ),
    });
    const { result, unmount } = await renderOrchestrator(config);

    await replaceMessages(result, 'main-session', {
      restoreExistingSession: true,
      targetWorkspaceDirectories: [dirs.oldWorktreeChild],
      transcriptProjectRoot: dirs.mainRoot,
    });

    expect(workspaceContext.setDirectories).toHaveBeenCalledWith([
      dirs.mainRoot,
      dirs.oldWorktreeChild,
      dirs.extraRoot,
    ]);
    expect(coreMocks.transcriptWriterInstances.at(-1)?.args.cwd).toBe(
      dirs.mainRoot,
    );

    unmount();
  });

  // 【補足】resume 時に適用する worktree 状態は、トランスクリプトに記録された状態を入力として使うこと（現在の Config ではなく）。
  it('uses the transcript worktree state as the resume input', async () => {
    const dirs = createDirs();
    process.chdir(dirs.mainRoot);
    const { config } = createConfig({
      directories: [dirs.mainRoot],
      targetDir: dirs.mainRoot,
    });
    const { result, unmount } = await renderOrchestrator(config);

    await replaceMessages(result, 'current-session', {
      restoreExistingSession: true,
      transcriptProjectRoot: dirs.targetWorktreeRoot,
      worktreeSession: {
        originalCwd: dirs.mainRoot,
        preEnterOriginalCwd: dirs.mainRoot,
        sessionId: 'current-session',
        worktreeName: 'target-worktree',
        worktreePath: dirs.targetWorktreeRoot,
        worktreeBranch: 'feature/target',
        lifecycle: 'attached',
      },
    });

    expect(coreMocks.applyResumeWorktreeState).toHaveBeenCalledWith(
      config,
      expect.objectContaining({
        worktreePath: dirs.targetWorktreeRoot,
        lifecycle: 'attached',
      }),
      expect.any(Function),
    );
    expect(coreMocks.transcriptWriterInstances.at(-1)?.args.cwd).toBe(
      dirs.mainRoot,
    );
    unmount();
  });

  // 【補足】worktree が見つからず代替先へフォールバックした場合は、旧形式のファイル履歴スナップショットを受け付けないこと
  // （acceptLegacySnapshots=false）。別ディレクトリ前提のスナップショットで巻き戻すと無関係なファイルを上書きしかねない。
  it('rejects legacy FileHistory snapshots after missing-worktree fallback', async () => {
    const dirs = createDirs();
    const { config } = createConfig({
      directories: [dirs.mainRoot],
      targetDir: dirs.mainRoot,
    });
    coreMocks.applyResumeWorktreeState.mockImplementationOnce(
      async (_config, _state, record) => {
        await record(null);
        return {
          status: 'fallback',
          worktreeSession: null,
          acceptLegacyFileHistorySnapshots: false,
        };
      },
    );
    const { result, unmount } = await renderOrchestrator(config);

    await replaceMessages(result, 'missing-worktree-session', {
      restoreExistingSession: true,
      transcriptProjectRoot: dirs.mainRoot,
      worktreeSession: {
        originalCwd: dirs.mainRoot,
        preEnterOriginalCwd: dirs.mainRoot,
        sessionId: 'missing-worktree-session',
        worktreeName: 'missing-worktree',
        worktreePath: dirs.targetWorktreeRoot,
        lifecycle: 'owner',
      },
    });

    expect(
      coreMocks.fileHistoryManagerInstances.at(-1)?.args.acceptLegacySnapshots,
    ).toBe(false);
    unmount();
  });

  // 【補足】トランスクリプトに worktree=null（＝worktree 不使用）が明示されていれば、それを正として扱うこと。
  // 「記録が無い（undefined）」と「使っていない（null）」を区別している。
  it('treats an explicit transcript worktree null as authoritative on resume', async () => {
    const dirs = createDirs();
    process.chdir(dirs.oldWorktreeRoot);
    const { config } = createConfig({
      directories: [dirs.oldWorktreeRoot, dirs.mainRoot],
      targetDir: dirs.oldWorktreeRoot,
      worktreeSettings: createWorktreeSettings(
        dirs.oldWorktreeRoot,
        dirs.mainRoot,
      ),
    });
    const { result, unmount } = await renderOrchestrator(config);

    await replaceMessages(result, 'main-session', {
      restoreExistingSession: true,
      transcriptProjectRoot: dirs.mainRoot,
      worktreeSession: null,
    });

    expect(config.setWorktreeSettings).toHaveBeenCalledWith(undefined);
    expect(coreMocks.transcriptWriterInstances.at(-1)?.args.cwd).toBe(
      dirs.mainRoot,
    );
    unmount();
  });

  // 【補足】worktree 状態が null の通常セッションを resume するとき、明示されたトランスクリプトのルート
  // （無し / 現 worktree のルート / worktree 内の子ディレクトリ）に応じて正しいプロジェクトルートを選ぶことを 3 パターンで検証する。
  it.each([
    ['without explicit transcript root', undefined],
    ['when explicit root is the current worktree root', 'root'],
    ['when explicit root is inside the current worktree', 'child'],
  ])(
    'uses the explicit ordinary-session root for null state %s',
    async (_, root) => {
      const dirs = createDirs();
      process.chdir(dirs.oldWorktreeRoot);
      const explicitRoot =
        root === 'root'
          ? dirs.oldWorktreeRoot
          : root === 'child'
            ? dirs.oldWorktreeChild
            : undefined;
      const { config } = createConfig({
        directories: [
          dirs.oldWorktreeRoot,
          dirs.oldWorktreeChild,
          dirs.mainRoot,
        ],
        targetDir: dirs.oldWorktreeRoot,
        worktreeSettings: createWorktreeSettings(
          dirs.oldWorktreeRoot,
          dirs.mainRoot,
        ),
      });
      const { result, unmount } = await renderOrchestrator(config);

      await replaceMessages(result, 'current-worktree-session', {
        restoreExistingSession: true,
        ...(explicitRoot ? { transcriptProjectRoot: explicitRoot } : {}),
      });

      if (explicitRoot) {
        expect(config.setWorktreeSettings).toHaveBeenCalledWith(undefined);
        expect(config.setTargetDir).toHaveBeenCalledWith(explicitRoot);
        expect(coreMocks.transcriptWriterInstances.at(-1)?.args.cwd).toBe(
          explicitRoot,
        );
      } else {
        expect(config.setWorktreeSettings).toHaveBeenCalledWith(undefined);
        expect(config.setTargetDir).toHaveBeenCalledWith(dirs.mainRoot);
        expect(coreMocks.transcriptWriterInstances.at(-1)?.args.cwd).toBe(
          dirs.mainRoot,
        );
      }

      unmount();
    },
  );

  // 【補足】resume 対象の worktree が既に削除されていたら、現在のプロジェクトのまま再開すること（存在しないディレクトリへ移動しない）。
  it('preserves the current project when a resumed transcript worktree has been removed', async () => {
    const dirs = createDirs();
    const missingWorktreeRoot = nodePath.join(
      dirs.mainRoot,
      '.qwen',
      'worktrees',
      'removed',
    );
    process.chdir(dirs.mainRoot);
    const { config } = createConfig({
      directories: [dirs.mainRoot, dirs.extraRoot],
      targetDir: dirs.mainRoot,
    });
    const { result, unmount } = await renderOrchestrator(config);

    await replaceMessages(result, 'removed-worktree-session', {
      restoreExistingSession: true,
      transcriptProjectRoot: missingWorktreeRoot,
    });

    expect(config.setTargetDir).not.toHaveBeenCalledWith(missingWorktreeRoot);
    expect(config.setWorkingDir).not.toHaveBeenCalledWith(missingWorktreeRoot);
    expect(realpathSync(process.cwd())).toBe(realpathSync(dirs.mainRoot));
    expect(coreMocks.sessionStateStoreInstances.at(-1)?.args.projectRoot).toBe(
      missingWorktreeRoot,
    );
    expect(coreMocks.transcriptWriterInstances.at(-1)?.args.cwd).toBe(
      dirs.mainRoot,
    );
    expect(coreMocks.fileHistoryManagerInstances.at(-1)?.args.cwd).toBe(
      dirs.mainRoot,
    );

    unmount();
  });

  // 【補足】明示ルートへのリセット中に失敗（setDirectories の例外）したら、cwd と Config を以前の値へロールバックすること。
  it('rolls back previous cwd/config when explicit root reset fails', async () => {
    const dirs = createDirs();
    process.chdir(dirs.oldWorktreeRoot);
    const worktreeSettings = createWorktreeSettings(
      dirs.oldWorktreeRoot,
      dirs.mainRoot,
    );
    const { config, workspaceContext } = createConfig({
      directories: [dirs.oldWorktreeRoot, dirs.mainRoot],
      failSetDirectoriesOnce: true,
      targetDir: dirs.oldWorktreeRoot,
      worktreeSettings,
    });
    const { result, unmount } = await renderOrchestrator(config);
    const replaceOptions = {
      restoreExistingSession: true,
      transcriptProjectRoot: dirs.mainRoot,
    };

    await expect(
      result.current.replaceMessages(
        [] as Message[],
        'main-session',
        replaceOptions,
      ),
    ).rejects.toThrow('setDirectories failed');

    expect(config.setTargetDir).toHaveBeenLastCalledWith(dirs.oldWorktreeRoot);
    expect(config.setWorkingDir).toHaveBeenLastCalledWith(dirs.oldWorktreeRoot);
    expect(config.setWorktreeSettings).toHaveBeenLastCalledWith(
      worktreeSettings,
    );
    expect(workspaceContext.setDirectories).toHaveBeenLastCalledWith([
      dirs.oldWorktreeRoot,
      dirs.mainRoot,
    ]);
    expect(realpathSync(process.cwd())).toBe(
      realpathSync(dirs.oldWorktreeRoot),
    );
    expect(coreMocks.transcriptWriterInstances).toHaveLength(0);
    expect(coreMocks.fileHistoryManagerInstances).toHaveLength(0);

    unmount();
  });

  // 【補足】resume が失敗したら、セッション ID・メッセージ・書き込み器をすべて以前のまま保つこと（現在の会話を継続できる）。
  it('keeps the previous session identity, messages and writer when resume fails', async () => {
    const dirs = createDirs();
    process.chdir(dirs.oldWorktreeRoot);
    const { config, workspaceContext } = createConfig({
      directories: [dirs.oldWorktreeRoot, dirs.mainRoot],
      targetDir: dirs.oldWorktreeRoot,
    });
    const { result, unmount } = await renderOrchestrator(config);
    const previousMessage = {
      type: 'user',
      uuid: 'previous-message',
      message: { role: 'user', content: 'previous conversation' },
    } as Message;
    await result.current.replaceMessages([previousMessage], 'current-session', {
      restoreExistingSession: true,
    });
    const previousWriter = coreMocks.transcriptWriterInstances.at(-1)!;
    workspaceContext.setDirectories.mockImplementationOnce(() => {
      throw new Error('setDirectories failed');
    });

    await expect(
      result.current.replaceMessages([], 'failed-session', {
        restoreExistingSession: true,
        setConfigSessionId: true,
        transcriptProjectRoot: dirs.mainRoot,
      }),
    ).rejects.toThrow('setDirectories failed');

    expect(config.getSessionId()).toBe('current-session');
    expect(result.current.getMessages()).toEqual([previousMessage]);
    expect(previousWriter.close).not.toHaveBeenCalled();
    expect(coreMocks.transcriptWriterInstances).toHaveLength(1);

    unmount();
  });

  // 【補足】ここから数件は「起動・resume 直後で裏の準備が終わっていなくても、ローカルのスラッシュコマンドは即座に動く」ことの検証。
  // /resume や /help が起動処理の完了待ちで固まると、ユーザーは何も操作できなくなる。
  // このテストは、ワークスペース状態の保存が保留中（Promise 未解決）でもコマンドが実行されることを確認する。
  it('executes a local slash command while workspace state persistence is pending', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    let resolveStateWrite: (() => void) | undefined;
    coreMocks.setWorkspaceDirectoriesImpl.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveStateWrite = resolve;
      }),
    );
    const { result } = await renderOrchestrator(config);

    let rebuildSettled = false;
    const rebuildPromise = result.current
      .replaceMessages([], config.getSessionId(), {
        restoreExistingSession: true,
        transcriptProjectRoot: mainRoot,
      })
      .then(() => {
        rebuildSettled = true;
      });
    await vi.waitFor(() => {
      expect(coreMocks.setWorkspaceDirectoriesImpl).toHaveBeenCalled();
      expect(rebuildSettled).toBe(true);
    });
    await rebuildPromise;

    vi.mocked(executeUserInput).mockResolvedValueOnce({
      messages: [],
      shouldQuery: false,
    });
    vi.mocked(query).mockClear();

    await result.current.submitQuery('/model', {
      useInputProcessor: true,
    });

    expect(executeUserInput).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({
        attachmentCtx: expect.objectContaining({
          agentId: config.getSessionId(),
          cwd: mainRoot,
        }),
      }),
    );
    expect(query).not.toHaveBeenCalled();

    resolveStateWrite?.();
    await new Promise((resolve) => setImmediate(resolve));
  });

  // 【補足】トランスクリプトからの履歴再構築がまだ走っていなくても、ローカルのスラッシュコマンドを振り分けられること。
  it('dispatches a local slash command before transcript rebuild has run', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const { result } = await renderOrchestrator(config);
    vi.mocked(executeUserInput).mockResolvedValueOnce({
      messages: [],
      shouldQuery: false,
    });
    vi.mocked(query).mockClear();

    await result.current.submitQuery('/model', {
      useInputProcessor: true,
    });

    expect(coreMocks.transcriptWriterInstances).toHaveLength(0);
    expect(executeUserInput).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({
        attachmentCtx: expect.objectContaining({
          agentId: config.getSessionId(),
          cwd: mainRoot,
        }),
      }),
    );
    expect(query).not.toHaveBeenCalled();
  });

  // 【補足】回帰テスト: ツールレジストリ未初期化（isInitialized=false）でも、スラッシュコマンドだけの送信では
  // ターン用プロンプトリゾルバーを作らずにコマンドを実行し、処理中状態を残さないこと。
  it('dispatches a local slash command while the tool registry is still initializing', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    // Reproduces feedback "启动后立刻 /resume 就卡死": during slow startups the
    // tool registry only exists after Config base initialization, while the
    // TUI input is already usable. Building the turn prompt resolver on a
    // slash submission then dereferenced an undefined registry.
    // 「启动后立刻 /resume 就卡死」（起動直後に /resume すると応答しなくなる）という報告を再現する。
    // 起動が遅いと、TUI の入力が可能になった時点では、Config の基本初期化後に作られるツールレジストリがまだ存在しないことがある。
    // このときにスラッシュコマンドを送信すると、ターンのプロンプト解決処理の構築中に undefined のレジストリを参照していた。
    (
      config.isInitialized as unknown as ReturnType<typeof vi.fn>
    ).mockReturnValue(false);
    vi.mocked(createTurnPromptResolver).mockImplementation(async () =>
      // Mirror core's render-inputs crash when the registry is undefined.
      // レジストリが undefined のときにコアの描画用入力処理が失敗する状況を再現します。
      Promise.reject(
        new TypeError(
          "undefined is not an object (evaluating 'agentLoopContext.toolRegistry.getAllToolNames')",
        ),
      ),
    );
    try {
      const startTurn = vi.fn();
      const finishTurn = vi.fn();
      const { result } = await renderOrchestrator(config, {
        runtimeProjection: {
          ...NOOP_RUNTIME_PROJECTION,
          startTurn,
          finishTurn,
        },
      });
      vi.mocked(executeUserInput).mockResolvedValueOnce({
        messages: [],
        shouldQuery: false,
      });
      vi.mocked(query).mockClear();
      vi.mocked(createTurnPromptResolver).mockClear();

      await expect(
        result.current.submitQuery('/model', {
          useInputProcessor: true,
        }),
      ).resolves.toBeUndefined();

      // Slash-only submissions never need the system prompt: no resolver is
      // built, the command is dispatched, and the turn is not left busy.
      // スラッシュコマンドだけの送信にはシステムプロンプトが不要です。
      // リゾルバーを生成せずにコマンドを実行し、ターンの処理中状態を解除します。
      expect(createTurnPromptResolver).not.toHaveBeenCalled();
      expect(executeUserInput).toHaveBeenCalledWith(
        expect.any(Array),
        expect.objectContaining({ cwd: mainRoot }),
      );
      expect(query).not.toHaveBeenCalled();
      expect(finishTurn).toHaveBeenCalled();
    } finally {
      vi.mocked(createTurnPromptResolver).mockRestore();
    }
  });

  // 【補足】createTurnPromptResolverAfterRegistryReady（遅延生成版のプロンプトリゾルバー）の単体検証。
  // 1. 未初期化なら生成しない 2. 'base' ゲート（ツールレジストリ設定完了）を待つ 3. 準備完了後に 1 回だけ生成し、以後は再利用。
  it('waits for base initialization before building the deferred turn prompt resolver', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    let initialized = false;
    let releaseBaseGate: (() => void) | undefined;
    const waitForStartupGate = vi.fn(
      (_gate: string) =>
        new Promise<void>((resolve) => {
          releaseBaseGate = () => resolve();
        }),
    );
    Object.assign(config, {
      isInitialized: vi.fn(() => initialized),
      waitForStartupGate,
    });
    const resolveSystemPromptInner: TurnPromptResolver = vi.fn(
      async () =>
        ({
          blocks: [],
          source: 'default',
          bundle: 'full',
        }) as unknown as PromptBuildResult,
    );
    const createResolver = vi.fn(async () => resolveSystemPromptInner);

    const resolver = createTurnPromptResolverAfterRegistryReady(
      config,
      createResolver,
    );

    // Not initialized: the factory must not build anything yet.
    // 初期化が済んでいないため、ファクトリーはまだ何も生成しないはずです。
    expect(createResolver).not.toHaveBeenCalled();

    let resolved: Awaited<ReturnType<typeof resolver>> | undefined;
    const resolverPromise = resolver().then((value) => {
      resolved = value;
    });
    await new Promise((resolve) => setImmediate(resolve));

    // Still waiting on the 'base' gate (which Config marks ready only after
    // the tool registry is assigned) — no resolver built, promise pending.
    // まだ 'base' が準備完了になるのを待っています。
    // Config はツールレジストリを設定してから準備完了にするので、リゾルバーは未生成で Promise は保留中です。
    expect(waitForStartupGate).toHaveBeenCalledTimes(1);
    expect(waitForStartupGate.mock.calls[0]?.[0]).toBe('base');
    expect(createResolver).not.toHaveBeenCalled();
    expect(resolved).toBeUndefined();

    initialized = true;
    releaseBaseGate?.();
    await resolverPromise;

    expect(createResolver).toHaveBeenCalledTimes(1);
    expect(resolved).toBe(resolveSystemPromptInner);

    // The built resolver is reused for later requests within this turn.
    // 生成されたリゾルバーを同じターンの後続リクエストでも再利用します。
    await resolver();
    expect(createResolver).toHaveBeenCalledTimes(1);
  });

  // 【補足】Config が初期化済みでも、リゾルバーの生成は最初にプロンプトが要求される時点まで遅らせること
  // （ポリシー等がまだ読み込み中の可能性があるため、早く作ると古い設定でシステムプロンプトが組まれる）。
  it('defers the turn prompt resolver until after request readiness even with initialized config', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const resolveSystemPromptInner: TurnPromptResolver = vi.fn(
      async () =>
        ({
          blocks: [],
          source: 'default',
          bundle: 'full',
        }) as unknown as PromptBuildResult,
    );
    const createResolver = vi.fn(async () => resolveSystemPromptInner);

    const resolver = createTurnPromptResolverAfterRegistryReady(
      config,
      createResolver,
    );

    // Base readiness alone is insufficient: policy may still be loading.
    // 基本の準備が完了しても、ポリシーは読み込み中の場合があります。
    expect(createResolver).not.toHaveBeenCalled();
    expect(config.waitForStartupGate).not.toHaveBeenCalled();
    await expect(resolver()).resolves.toBe(resolveSystemPromptInner);
    expect(createResolver).toHaveBeenCalledTimes(1);
  });

  // 【補足】リモート設定（ensureConfigReadyForRequest）の取得が終わるまで、入力処理と最初のターンのポリシー確定を待つこと。
  // 待たないと、管理者が配布した権限ポリシー等が反映される前に LLM へ送信してしまう。
  it('waits for remote configuration before processing input and capturing the first turn policy', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    let releaseConfig!: () => void;
    vi.mocked(ensureConfigReadyForRequest).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseConfig = () =>
            resolve({ status: 'ready', source: 'remote', revision: 'test:1' });
        }),
    );
    const { result } = await renderOrchestrator(config);
    vi.mocked(createTurnPromptResolver).mockClear();
    vi.mocked(executeUserInput).mockClear();
    vi.mocked(executeUserInput).mockResolvedValueOnce({
      messages: [],
      shouldQuery: true,
    });
    vi.mocked(query).mockClear();

    const pending = result.current.submitQuery('hello', {
      useInputProcessor: true,
    });
    await vi.waitFor(() => expect(releaseConfig).toBeTypeOf('function'));
    expect(executeUserInput).not.toHaveBeenCalled();
    expect(createTurnPromptResolver).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();

    releaseConfig();
    await pending;
    expect(executeUserInput).toHaveBeenCalledTimes(1);
    expect(createTurnPromptResolver).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(1);
  });

  // 【補足】ここから数件は「フック出力・添付（attachment）コンテキスト」の引き継ぎ規則の検証。
  // 添付コンテキストは、次の LLM 呼び出し時に会話へ差し込む追加情報（フック出力・スキル一覧・環境情報など）を保持する。
  // 同じセッション内で cwd だけ変わった場合は、未送信のフック出力を捨てずに保持すること。
  it('preserves pending hook output when cwd changes within one session', async () => {
    const { mainRoot, oldWorktreeRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const { result } = await renderOrchestrator(config);

    result.current.queueHookContext('before worktree restore');
    config.setWorkingDir(oldWorktreeRoot);
    result.current.queueHookContext('after worktree restore');

    const contexts = vi
      .mocked(createAttachmentContext)
      .mock.results.map(({ value }) => value as AttachmentToolUseContext);
    const previousContext = contexts.at(-2);
    const reboundContext = contexts.at(-1);

    expect(previousContext?.pendingHookOutputs).toEqual([]);
    expect(
      reboundContext?.pendingHookOutputs.map(({ output }) => output),
    ).toEqual(['before worktree restore', 'after worktree restore']);
  });

  // 【補足】resume 時に履歴から添付状態を復元し、履歴に既にある SessionStart フックの文脈を二重に注入しないこと。
  it('restores attachment state and skips duplicate SessionStart context', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const history = [
      {
        type: 'attachment',
        uuid: 'skills',
        timestamp: '2026-08-19T00:00:00.000Z',
        attachment: {
          type: 'skill_listing',
          content: '- inspect: Inspect a repository',
          names: ['inspect'],
          skillCount: 1,
          isInitial: true,
        },
      },
      {
        type: 'attachment',
        uuid: 'session-hook',
        timestamp: '2026-08-19T00:00:01.000Z',
        attachment: {
          type: 'hook_output',
          hookEventName: 'SessionStart',
          output: 'workspace ready',
        },
      },
    ] as Message[];
    const { result } = await renderOrchestrator(config, {
      initialConversationHistory: history,
    });

    result.current.queueHookContext(
      'workspace ready',
      HookEventName.SessionStart,
      'additionalContext',
    );
    result.current.queueHookContext(
      'new startup context',
      HookEventName.SessionStart,
      'additionalContext',
    );

    const attachmentCtx = vi.mocked(createAttachmentContext).mock.results.at(-1)
      ?.value as AttachmentToolUseContext;
    expect([
      ...attachmentCtx.sentSkillNames.get(config.getSessionId())!,
    ]).toEqual(['inspect']);
    expect(attachmentCtx.pendingHookOutputs).toEqual([
      expect.objectContaining({ output: 'new startup context' }),
    ]);
  });

  // 【補足】resume 時に、過去に呼び出したスキル（Skill）の本文をトランスクリプトから復元すること
  // （restoreInvokedSkillsFromTranscript が呼ばれる）。復元しないと、圧縮後などにスキルの指示が失われる。
  it('restores invoked Skill bodies during session resume', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const history = [
      {
        type: 'attachment',
        uuid: 'invoked-skills',
        timestamp: '2026-08-19T00:00:02.000Z',
        attachment: {
          type: 'invoked_skills',
          skills: [
            {
              name: 'inspect',
              path: '/skills/inspect/SKILL.md',
              content: 'Rendered inspect body',
            },
          ],
        },
      },
    ] as Message[];
    const { result } = await renderOrchestrator(config);

    await result.current.replaceMessages(history, 'resumed-session', {
      restoreExistingSession: true,
      setConfigSessionId: true,
      transcriptProjectRoot: mainRoot,
    });

    expect(coreMocks.restoreInvokedSkillsFromTranscript).toHaveBeenCalledWith(
      expect.any(Object),
      history,
    );
  });

  // 【補足】キュー済みの SessionStart 文脈が、差し替え後の履歴に既に含まれているなら破棄すること（重複防止）。
  it('drops queued SessionStart context already present in replacement history', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const { result } = await renderOrchestrator(config);
    const history = [
      {
        type: 'attachment',
        uuid: 'session-hook',
        timestamp: '2026-08-19T00:00:01.000Z',
        attachment: {
          type: 'hook_output',
          hookEventName: 'SessionStart',
          output: 'workspace ready',
        },
      },
    ] as Message[];

    result.current.queueHookContext(
      'workspace ready',
      HookEventName.SessionStart,
      'additionalContext',
    );
    await result.current.replaceMessages(history, config.getSessionId(), {
      restoreExistingSession: true,
    });

    const attachmentCtx = vi.mocked(createAttachmentContext).mock.results.at(-1)
      ?.value as AttachmentToolUseContext;
    expect(attachmentCtx.pendingHookOutputs).toEqual([]);
  });

  // 【補足】別セッションへ切り替えたら、旧セッションの未送信フック出力を持ち越さないこと。
  it('does not carry pending hook output into a new session', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const { result } = await renderOrchestrator(config);

    result.current.queueHookContext('old session output');
    config.setSessionId('next-session');
    result.current.queueHookContext('new session output');

    const contexts = vi
      .mocked(createAttachmentContext)
      .mock.results.map(({ value }) => value as AttachmentToolUseContext);
    const previousContext = contexts.at(-2);
    const nextSessionContext = contexts.at(-1);

    expect(
      previousContext?.pendingHookOutputs.map(({ output }) => output),
    ).toEqual(['old session output']);
    expect(
      nextSessionContext?.pendingHookOutputs.map(({ output }) => output),
    ).toEqual(['new session output']);
  });

  // 【補足】ワークスペース状態の保存が失敗した後でも、ローカルのスラッシュコマンドは引き続き使えること。
  it('keeps local slash dispatch available after workspace state persistence fails', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    coreMocks.setWorkspaceDirectoriesImpl.mockRejectedValueOnce(
      Object.assign(new Error('rename failed'), { code: 'EPERM' }),
    );
    const { result } = await renderOrchestrator(config);

    await result.current.replaceMessages([], config.getSessionId(), {
      restoreExistingSession: true,
      transcriptProjectRoot: mainRoot,
    });
    await new Promise((resolve) => setImmediate(resolve));

    vi.mocked(executeUserInput).mockResolvedValueOnce({
      messages: [],
      shouldQuery: false,
    });
    vi.mocked(query).mockClear();

    await result.current.submitQuery('/model', {
      useInputProcessor: true,
    });

    expect(executeUserInput).toHaveBeenCalledTimes(1);
    expect(query).not.toHaveBeenCalled();
  });

  // 【補足】worktree 状態の解決結果が null（通常セッション）になった後でも、通常の resume が問題なく使えること。
  it('keeps ordinary resume usable after the resolver selects null state', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const { result } = await renderOrchestrator(config);

    await expect(
      result.current.replaceMessages([], config.getSessionId(), {
        restoreExistingSession: true,
        transcriptProjectRoot: mainRoot,
      }),
    ).resolves.toBeUndefined();
    expect(coreMocks.transcriptWriterInstances).toHaveLength(1);
    expect(coreMocks.setWorkspaceDirectoriesImpl).toHaveBeenCalled();

    vi.mocked(executeUserInput).mockResolvedValueOnce({
      messages: [],
      shouldQuery: false,
    });
    vi.mocked(query).mockClear();

    await result.current.submitQuery('/model', {
      useInputProcessor: true,
    });

    expect(executeUserInput).toHaveBeenCalledTimes(1);
    expect(query).not.toHaveBeenCalled();
  });

  // 【補足】ここから入力処理（executeUserInput = スラッシュコマンド解釈・画像貼り付け・@ファイル参照などを行う入力プロセッサ）の検証。
  // プロセッサが例外を投げたとき、加工なしの「生入力」経路にこっそり切り替えて LLM へ送らないこと。
  // 生入力として送ると、/model [Image #1] のような入力がそのまま LLM に渡り、意図しない応答や画像の取りこぼしが起きる。
  it('does not downgrade processor failures to the raw input path', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const addItem = vi.fn();
    vi.mocked(isCommandStyleUserPromptText).mockReturnValue(true);
    const { result } = await renderOrchestrator(config, { addItem });
    vi.mocked(executeUserInput).mockRejectedValueOnce(
      new Error('processor failed'),
    );
    vi.mocked(getAttachmentMessages).mockClear();
    vi.mocked(processPastedImages).mockClear();
    vi.mocked(query).mockClear();

    await result.current.submitQuery('/model [Image #1]', {
      pastedContents: {
        1: {
          type: 'image',
          content: 'not-used',
          id: 1,
        },
      },
      useInputProcessor: true,
    });

    expect(query).not.toHaveBeenCalled();
    expect(getAttachmentMessages).not.toHaveBeenCalled();
    expect(processPastedImages).not.toHaveBeenCalled();
    expect(
      addItem.mock.calls.some(
        ([item]) =>
          item.type === MessageType.USER && item.text === '/model [Image #1]',
      ),
    ).toBe(false);
    expect(addItem).toHaveBeenCalledWith({
      type: MessageType.ERROR,
      text: 'Error: processor failed',
    });
  });

  // 【補足】貼り付け画像が入力処理で拒否されたら、入力欄にプロンプトを戻すこと（ユーザーが打った文章を失わない）。
  it('restores the prompt when input processing rejects a pasted image', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const onCancelSubmit = vi.fn();
    const { result } = await renderOrchestrator(config, { onCancelSubmit });
    vi.mocked(executeUserInput).mockResolvedValueOnce({
      messages: [],
      shouldQuery: false,
      resultIsError: true,
      resultText: 'Unable to attach image',
    });
    vi.mocked(query).mockClear();

    await result.current.submitQuery('inspect [Image #0]', {
      pastedContents: {
        0: {
          type: 'image',
          content: 'not-used',
          id: 0,
        },
      },
      useInputProcessor: true,
    });

    expect(query).not.toHaveBeenCalled();
    expect(onCancelSubmit).toHaveBeenCalledWith(true);
  });

  // 【補足】入力処理中 / モデル呼び出し準備中にキャンセル（Esc）された入力は、履歴にも LLM にも渡さず破棄すること。
  // deferred で各段階に処理を止め、そこでキャンセルして挙動を確認する。
  it.each([
    { stage: 'input processing', shouldQuery: true },
    { stage: 'input processing', shouldQuery: false },
    { stage: 'model preparation', shouldQuery: true },
  ])(
    'discards cancelled input after $stage (shouldQuery=$shouldQuery)',
    async ({ stage, shouldQuery }) => {
      const { mainRoot } = createDirs();
      const { config } = createConfig({
        directories: [mainRoot],
        targetDir: mainRoot,
      });
      Object.assign(config, {
        getGoalManager: () => ({ isGoalActive: false }),
      });
      const onLocalUserMessage = vi.fn();
      const handleInputResolved = vi.fn();
      const { result } = await renderOrchestrator(config, {
        onLocalUserMessage,
        runtimeProjection: {
          ...NOOP_RUNTIME_PROJECTION,
          handleInputResolved,
        },
      });
      const entered = deferred<void>();
      const processed =
        deferred<Awaited<ReturnType<typeof executeUserInput>>>();
      vi.mocked(executeUserInput).mockImplementationOnce(async () => {
        entered.resolve();
        return processed.promise;
      });
      const preparing = deferred<void>();
      const prepared = deferred<void>();
      if (stage === 'model preparation') {
        const whenReady = vi.fn()
          .mockResolvedValueOnce(undefined)
          .mockImplementationOnce(async () => {
            preparing.resolve();
            await prepared.promise;
          });
        config.getProcessPermissionManager = vi.fn(() => ({
          getManagedPolicy: () => ({ whenReady }),
        })) as unknown as Config['getProcessPermissionManager'];
      }
      vi.mocked(query).mockClear();

      const submission = result.current.submitQuery('cancelled prompt', {
        useInputProcessor: true,
      });
      await entered.promise;
      if (stage === 'input processing') {
        result.current.cancelOngoingRequest();
      }
      processed.resolve({
        messages: [
          {
            type: 'user',
            uuid: 'cancelled-processed-user',
            message: { role: 'user', content: 'cancelled prompt' },
          } as Message,
        ],
        shouldQuery,
      });
      if (stage === 'model preparation') {
        await preparing.promise;
        result.current.cancelOngoingRequest();
        prepared.resolve();
      }
      handleInputResolved.mockClear();
      await submission;

      expect(onLocalUserMessage).not.toHaveBeenCalled();
      expect(handleInputResolved).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();
    },
  );

  // 【補足】中断（abort）された入力処理は、エラー表示も生入力経路への切替もせず静かに終えること。
  it('silently stops an aborted processor without entering the raw input path', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const addItem = vi.fn();
    vi.mocked(isCommandStyleUserPromptText).mockReturnValue(true);
    const { result } = await renderOrchestrator(config, { addItem });
    const abortError = new Error('cancelled');
    abortError.name = 'AbortError';
    vi.mocked(executeUserInput).mockRejectedValueOnce(abortError);
    vi.mocked(getAttachmentMessages).mockClear();
    vi.mocked(query).mockClear();

    await result.current.submitQuery('/model', {
      useInputProcessor: true,
    });

    expect(query).not.toHaveBeenCalled();
    expect(getAttachmentMessages).not.toHaveBeenCalled();
    expect(addItem).not.toHaveBeenCalled();
  });

  // 【補足】「/foo」のようなコマンド風の入力が未知コマンドで通常テキストとして扱われた場合、ユーザーの入力として画面に表示（エコー）すること。
  // 表示しないと、ユーザーには自分の入力が消えて LLM だけが応答したように見える。
  it('echoes command-style input that falls back to a plain text prompt', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const promptText = '/Users/demo/dashboard 分析这个项目';
    const addItem = vi.fn();
    const onSlashCommand = vi.fn(async () => false as const);
    const { result } = await renderOrchestrator(config, {
      addItem,
      onSlashCommand,
    });
    vi.mocked(executeUserInput).mockImplementationOnce(
      async (_commands, context) => {
        // Mirror processor.ts: unknown slash-style input asks the slash
        // handler first; a `false` result falls back to a plain text prompt.
        // processor.ts と同様に、未知のスラッシュ形式の入力はまずスラッシュハンドラーに渡します。
        // 結果が false なら、プレーンテキストのプロンプトとして扱います。
        const slashResult = await context.onSlashCommand?.(
          promptText,
          [],
          [],
          [],
        );
        expect(slashResult).toBe(false);
        return {
          messages: [
            {
              type: 'user',
              uuid: 'processed-user-message',
              message: { role: 'user', content: promptText },
              origin: { kind: 'human' },
            } as Message,
          ],
          shouldQuery: true,
        };
      },
    );
    vi.mocked(query).mockClear();

    await result.current.submitQuery(promptText, {
      useInputProcessor: true,
    });

    expect(onSlashCommand).toHaveBeenCalledWith(promptText, undefined);
    expect(
      addItem.mock.calls.filter(
        ([item]) => item.type === MessageType.USER && item.text === promptText,
      ),
    ).toHaveLength(1);
    expect(query).toHaveBeenCalledTimes(1);
    expect(vi.mocked(query).mock.calls[0]?.[0]).toMatchObject({
      prompt: promptText,
      skipInitialUserMessage: true,
    });
  });

  // 【補足】処理中に送ってキューに入ったコマンド風入力でも、同じくエコーされること。
  it('echoes queued command-style input that falls back to plain text', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const promptText = '/Users/demo/queued 分析这个项目';
    const addItem = vi.fn();
    const onSlashCommand = vi.fn(async () => false as const);
    const { result } = await renderOrchestrator(config, {
      addItem,
      onSlashCommand,
    });
    vi.mocked(executeUserInput).mockImplementationOnce(
      async (commands, context) => {
        expect(commands).toMatchObject([
          {
            prompt: promptText,
            commandMode: 'prompt',
            origin: { kind: 'human' },
          },
        ]);
        const slashResult = await context.onSlashCommand?.(
          promptText,
          [],
          [],
          [],
        );
        expect(slashResult).toBe(false);
        return {
          messages: [
            {
              type: 'user',
              uuid: 'queued-processed-user-message',
              message: { role: 'user', content: promptText },
              origin: { kind: 'human' },
            } as Message,
          ],
          shouldQuery: true,
        };
      },
    );
    vi.mocked(query).mockClear();

    await result.current.submitQuery(promptText, {
      queuedCommands: [
        {
          prompt: promptText,
          commandMode: 'prompt',
          priority: 'next',
          origin: { kind: 'human' },
        },
      ],
      useInputProcessor: true,
    });

    expect(onSlashCommand).toHaveBeenCalledWith(promptText, undefined);
    expect(
      addItem.mock.calls.filter(
        ([item]) => item.type === MessageType.USER && item.text === promptText,
      ),
    ).toHaveLength(1);
    expect(query).toHaveBeenCalledTimes(1);
    expect(vi.mocked(query).mock.calls[0]?.[0]).toMatchObject({
      prompt: promptText,
      skipInitialUserMessage: true,
    });
  });

  // 【補足】コマンド風入力がテキスト扱いになったとき、貼り付け画像を 1 回だけ（二重にならず）反映すること。
  it('mirrors pasted images once when command-style input falls back to text', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const promptText = '/Users/demo/image [Image #1] 分析这个项目';
    const pastedContents = {
      1: {
        id: 1,
        type: 'image' as const,
        content: '',
        sourcePath: '/tmp/pasted-image.png',
      },
    };
    const materializedContents = {
      1: {
        ...pastedContents[1],
        content: 'base64-image',
        mediaType: 'image/png',
        isImageContentPrepared: true,
      },
    };
    const addItem = vi.fn();
    const onLocalUserMessage = vi.fn();
    const onSlashCommand = vi.fn(async () => false as const);
    vi.mocked(isCommandStyleUserPromptText).mockReturnValue(true);
    const { result } = await renderOrchestrator(config, {
      addItem,
      onLocalUserMessage,
      onSlashCommand,
    });
    vi.mocked(materializePastedContents).mockResolvedValueOnce(
      materializedContents,
    );
    vi.mocked(executeUserInput).mockImplementationOnce(
      async (_commands, context) => {
        const slashResult = await context.onSlashCommand?.(
          promptText,
          [],
          [],
          [],
        );
        expect(slashResult).toBe(false);
        return {
          messages: [
            {
              type: 'user',
              uuid: 'image-processed-user-message',
              message: { role: 'user', content: promptText },
              origin: { kind: 'human' },
            } as Message,
          ],
          shouldQuery: false,
        };
      },
    );

    await result.current.submitQuery(promptText, {
      pastedContents,
      useInputProcessor: true,
    });

    expect(materializePastedContents).toHaveBeenCalledWith(
      pastedContents,
      expect.any(AbortSignal),
    );
    expect(onSlashCommand).toHaveBeenCalledWith(
      promptText,
      materializedContents,
    );
    expect(
      addItem.mock.calls.filter(
        ([item]) => item.type === MessageType.USER && item.text === promptText,
      ),
    ).toHaveLength(1);
    expect(onLocalUserMessage).toHaveBeenCalledTimes(1);
    expect(onLocalUserMessage).toHaveBeenCalledWith({
      text: promptText,
      contentBlocks: [
        { type: 'text', text: promptText },
        {
          type: 'image',
          source: {
            type: 'base64',
            mediaType: 'image/png',
            data: 'base64-image',
          },
        },
      ],
      uuid: expect.any(String),
    });
  });

  // 【補足】既知のスラッシュコマンドで処理された入力は、コマンド側が表示を担うのでエコーしないこと（二重表示防止）。
  it('does not echo input handled by a known slash command', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const addItem = vi.fn();
    const onSlashCommand = vi.fn(async () => ({ type: 'handled' as const }));
    vi.mocked(isCommandStyleUserPromptText).mockReturnValue(true);
    const { result } = await renderOrchestrator(config, {
      addItem,
      onSlashCommand,
    });
    vi.mocked(executeUserInput).mockImplementationOnce(
      async (_commands, context) => {
        await context.onSlashCommand?.('/model', [], [], []);
        return {
          messages: [],
          shouldQuery: false,
        };
      },
    );
    vi.mocked(query).mockClear();

    await result.current.submitQuery('/model', {
      useInputProcessor: true,
    });

    expect(onSlashCommand).toHaveBeenCalledWith('/model', undefined);

    expect(
      addItem.mock.calls.some(([item]) => item.type === MessageType.USER),
    ).toBe(false);
  });

  // 【補足】画像入力の対応可否（vision 対応モデルか）は、起動準備が終わってモデルが確定してから判定すること。
  // vision 非対応・キャンセルの各ケースで、貼り付け画像の一時データが後片付けされることも確認する。
  it.each(['vision', 'non-vision', 'cancelled'] as const)(
    'checks image capability after readiness and cleans up %s input',
    async (scenario) => {
      const { mainRoot } = createDirs();
      const { config } = createConfig({
        directories: [mainRoot],
        targetDir: mainRoot,
      });
      let resolveReadiness!: () => void;
      const readiness = new Promise<void>((resolve) => {
        resolveReadiness = resolve;
      });
      const runtimeProjection = {
        ...NOOP_RUNTIME_PROJECTION,
        startTurn: vi.fn(),
        finishTurn: vi.fn(),
      };
      Object.assign(config, {
        getGoalManager: () => ({ isGoalActive: false }),
      });
      const vision = vi.mocked(isVisionSupportedModel).mockReturnValue(false);
      vision.mockClear();
      vi.mocked(executeUserInput).mockClear();
      vi.mocked(executeUserInput).mockResolvedValue({
        messages: [],
        shouldQuery: false,
      });
      const { result, onCancelSubmit } = await renderOrchestrator(config, {
        awaitSessionStartHooks: () => readiness,
        runtimeProjection,
      });
      const submission = result.current.submitUserInput(
        'describe @/tmp/startup-image.png',
      );
      await Promise.resolve();
      expect(vision).not.toHaveBeenCalled();
      expect(executeUserInput).not.toHaveBeenCalled();
      if (scenario === 'cancelled') result.current.cancelOngoingRequest();
      vision.mockReturnValue(scenario === 'vision');
      resolveReadiness();
      await submission;
      if (scenario === 'vision') {
        expect(vision).toHaveBeenCalledWith(
          expect.objectContaining({ key: 'test-model' }),
        );
        expect(executeUserInput).toHaveBeenCalledOnce();
      } else {
        expect(executeUserInput).not.toHaveBeenCalled();
        expect(runtimeProjection.finishTurn).toHaveBeenCalled();
        if (scenario === 'non-vision')
          expect(onCancelSubmit).toHaveBeenCalledWith(true);
      }
      vision.mockReturnValue(true);
    },
  );

  // 【補足】ここからターン（1 回の送信 → 応答完了まで）の排他制御と起動待ちの検証。
  // 起動準備（MCP 接続など）の完了前に送信しても、ターンは即座に「処理中」として確保し、二重送信を防ぐこと。
  it('claims a normal model turn before startup readiness completes', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    let resolveReadiness!: () => void;
    const readiness = new Promise<void>((resolve) => {
      resolveReadiness = resolve;
    });
    const runtimeProjection: RuntimeProjectionController = {
      ...NOOP_RUNTIME_PROJECTION,
      startTurn: vi.fn(),
      handleInputResolved: vi.fn(),
      finishTurn: vi.fn(),
    };
    vi.mocked(executeUserInput).mockResolvedValueOnce({
      messages: [],
      shouldQuery: true,
    });
    const { result } = await renderOrchestrator(config, {
      awaitSessionStartHooks: vi.fn(() => readiness),
      runtimeProjection,
    });

    const submission = result.current.submitQuery('explain this code', {
      useInputProcessor: true,
    });

    expect(runtimeProjection.startTurn).toHaveBeenCalledWith({
      modelTurnActive: true,
    });
    expect(runtimeProjection.handleInputResolved).not.toHaveBeenCalled();

    resolveReadiness();
    await submission;

    expect(runtimeProjection.handleInputResolved).toHaveBeenCalledWith(true);
  });

  // 【補足】起動待ちの表示は一時的な進捗（onStartupWaitingChange）として出し、会話履歴（addItem）には残さないこと。
  it('shows startup readiness as transient progress instead of feed history', async () => {
    vi.useFakeTimers();
    try {
      const { mainRoot } = createDirs();
      const { config } = createConfig({
        directories: [mainRoot],
        targetDir: mainRoot,
      });
      let resolveReadiness!: () => void;
      const readiness = new Promise<void>((resolve) => {
        resolveReadiness = resolve;
      });
      const addItem = vi.fn();
      const onStartupWaitingChange = vi.fn();
      const { result } = await renderOrchestrator(config, {
        addItem,
        awaitSessionStartHooks: vi.fn(() => readiness),
        onStartupWaitingChange,
      });

      const submission = result.current.submitQuery('explain this code');
      await vi.advanceTimersByTimeAsync(300);

      expect(onStartupWaitingChange).toHaveBeenCalledWith(true);
      expect(addItem).not.toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining('Preparing project context'),
        }),
        expect.anything(),
      );

      resolveReadiness();
      await submission;

      expect(onStartupWaitingChange).toHaveBeenLastCalledWith(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】タスク起動の判定に、コア共通の「人間が入力したメッセージか」ルール（isHumanTaskInputMessage）を使うこと。
  // TUI 独自の判定を持つと、SDK など他の入口と挙動がずれる。
  it('uses the shared human-input rule for raw TUI task triggers', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const { result } = await renderOrchestrator(config);
    vi.mocked(query).mockClear();
    vi.mocked(isHumanTaskInputMessage).mockClear();

    await result.current.submitQuery('explain this code');

    expect(isHumanTaskInputMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'user',
        origin: { kind: 'human' },
        humanInput: {
          text: 'explain this code',
          mode: 'prompt',
        },
      }),
    );
    expect(vi.mocked(query).mock.calls[0]?.[0]).toMatchObject({
      taskTrigger: 'user_prompt',
      userMessageSubmittedAtMs: expect.any(Number),
    });

    vi.mocked(query).mockClear();
    await result.current.submitQuery('internal follow-up', { isMeta: true });

    expect(vi.mocked(query).mock.calls[0]?.[0]).toMatchObject({
      taskTrigger: 'continuation',
      userMessageSubmittedAtMs: undefined,
    });
  });

  // 【補足】管理ポリシー（組織が配布する権限・制限の設定）が最初に読み込まれるまで、LLM へのリクエストを送らないこと。
  it('waits for the first managed policy before submitting a TUI request', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    let finish!: () => void;
    const ready = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const whenReady = vi.fn(() => ready);
    config.getProcessPermissionManager = vi.fn(() => ({
      getManagedPolicy: () => ({ whenReady }),
    })) as unknown as Config['getProcessPermissionManager'];
    let restricted = false;
    config.getPermissionModeRestriction = vi.fn(() =>
      restricted ? 'Host policy restriction' : undefined,
    );
    vi.mocked(parseAndFormatApiErrorMessage).mockImplementation((error) =>
      error instanceof Error ? error.message : String(error),
    );
    const onCoreEvent = vi.fn();
    const { result } = await renderOrchestrator(config, { onCoreEvent });
    vi.mocked(query).mockClear();
    vi.mocked(executeUserInput).mockClear();
    const submission = result.current.submitQuery('test first request', {
      useInputProcessor: true,
    });
    try {
      await waitFor(() => expect(whenReady).toHaveBeenCalled());
      expect(query).not.toHaveBeenCalled();
      expect(executeUserInput).not.toHaveBeenCalled();
      restricted = true;
      finish();
      await submission;
      expect(query).not.toHaveBeenCalled();
      expect(executeUserInput).not.toHaveBeenCalled();
      expect(onCoreEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error_notification',
          message: 'Host policy restriction',
        }),
      );
    } finally {
      finish();
      await submission;
    }
  });

  // 【補足】ポリシーで制限された権限モード（yolo = 全ツール自動承認、auto = 自動判定）ではメッセージ送信を拒否し、
  // 制限が解除（reopen）された後は新しいメッセージを受け付けること。
  it.each(['yolo', 'auto'] as const)(
    'blocks a message in restricted %s mode and permits a new message after reopening',
    async (mode) => {
      const { mainRoot } = createDirs();
      const { config } = createConfig({
        directories: [mainRoot],
        targetDir: mainRoot,
      });
      const message = `企业管理员已禁用${mode}模式，如需开启，请联系您所在企业的管理员`;
      vi.mocked(parseAndFormatApiErrorMessage).mockImplementation((error) =>
        error instanceof Error ? error.message : String(error),
      );
      let restricted = true;
      config.getPermissionMode = vi.fn(() => mode);
      config.getPermissionModeRestriction = vi.fn(() =>
        restricted ? message : undefined,
      );
      const addItem = vi.fn();
      const onTurnComplete = vi.fn();
      const onCoreEvent = vi.fn();
      const { result } = await renderOrchestrator(config, {
        addItem,
        onTurnComplete,
        onCoreEvent,
      });
      vi.mocked(query).mockClear();
      vi.mocked(executeUserInput).mockClear();

      await result.current.submitQuery('explain this code', {
        useInputProcessor: true,
      });

      expect(query).not.toHaveBeenCalled();
      expect(executeUserInput).not.toHaveBeenCalled();
      expect(addItem).toHaveBeenCalledWith(
        expect.objectContaining({ type: MessageType.ERROR, text: message }),
      );
      expect(onTurnComplete).toHaveBeenCalledOnce();
      expect(onCoreEvent).toHaveBeenCalledWith({
        type: 'error_notification',
        error_type: 'submission_failed',
        message,
        timestamp: expect.any(String),
      });
      expect(onCoreEvent.mock.invocationCallOrder[0]).toBeLessThan(
        onTurnComplete.mock.invocationCallOrder[0],
      );
      expect(config.getPermissionMode()).toBe(mode);
      restricted = false;
      await result.current.submitQuery('new message');
      expect(query).toHaveBeenCalledOnce();
      expect(onTurnComplete).toHaveBeenCalledTimes(2);
    },
  );

  // 【補足】入力準備の後でポリシーに拒否された場合、拒否を報告してからターンを 1 回だけ完了させること（二重完了しない）。
  it('reports a policy rejection after input preparation before completing the turn once', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const message = 'Mode disabled after input preparation';
    vi.mocked(parseAndFormatApiErrorMessage).mockImplementation((error) =>
      error instanceof Error ? error.message : String(error),
    );
    config.getPermissionModeRestriction = vi
      .fn()
      .mockReturnValueOnce(undefined)
      .mockReturnValue(message);
    const onTurnComplete = vi.fn();
    const onCoreEvent = vi.fn();
    const { result } = await renderOrchestrator(config, {
      onTurnComplete,
      onCoreEvent,
    });
    vi.mocked(query).mockClear();
    await result.current.submitQuery('test policy update');
    expect(query).not.toHaveBeenCalled();
    expect(onCoreEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error_notification', message }),
    );
    expect(onTurnComplete).toHaveBeenCalledOnce();
    expect(onCoreEvent.mock.invocationCallOrder[0]).toBeLessThan(
      onTurnComplete.mock.invocationCallOrder[0],
    );
  });

  // 【補足】処理中のセッションが新しい送信を拒否したとき、実行中の既存ターンを誤って完了扱いにしないこと。
  it('does not complete an existing turn when a busy session rejects a new submission', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const onTurnComplete = vi.fn();
    const runtimeProjection = {
      ...NOOP_RUNTIME_PROJECTION,
      getStreamingState: () => StreamingState.Responding,
      finishTurn: vi.fn(),
    };
    const { result } = await renderOrchestrator(config, {
      runtimeProjection,
      onTurnComplete,
    });
    await result.current.submitQuery('not admitted');
    expect(onTurnComplete).not.toHaveBeenCalled();
    expect(runtimeProjection.finishTurn).not.toHaveBeenCalled();
  });

  // 【補足】競合状態（race condition）の検証。手順:
  // 1. ターン A を実行中に Esc で中断 → 表示は即座に Idle になる
  // 2. キューの追加指示でターン B が開始（Responding）
  // 3. その後でターン A の後片付けが終わっても、ターン B の「処理中」を解除してはいけない
  // 4. ターン B 実行中の新規送信は、別のメインターンとして受け付けない
  it('keeps the next turn busy when an interrupted turn finishes tearing down after it starts', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    Object.assign(config, {
      getGoalManager: () => ({ isGoalActive: false }),
    });
    let streamingState = StreamingState.Idle;
    const runtimeProjection: RuntimeProjectionController = {
      ...NOOP_RUNTIME_PROJECTION,
      getStreamingState: () => streamingState,
      startTurn: vi.fn(() => {
        streamingState = StreamingState.Responding;
      }),
      finishTurn: vi.fn(() => {
        streamingState = StreamingState.Idle;
      }),
      cancelTurn: vi.fn(() => {
        streamingState = StreamingState.Idle;
      }),
    };
    const nextTurnReady = deferred<void>();
    let holdReadiness = false;
    const { result } = await renderOrchestrator(config, {
      awaitSessionStartHooks: () =>
        holdReadiness ? nextTurnReady.promise : Promise.resolve(),
      runtimeProjection,
    });
    const interruptedQueryStarted = deferred<void>();
    const releaseInterruptedQuery = deferred<void>();
    const queriedPrompts: string[] = [];
    vi.mocked(query).mockImplementation(async function* (options: {
      prompt: string;
    }) {
      queriedPrompts.push(options.prompt);
      if (options.prompt === 'interrupted') {
        interruptedQueryStarted.resolve();
        await releaseInterruptedQuery.promise;
        return { reason: 'abort' };
      }
      yield* [];
      return { reason: 'end_turn' };
    } as never);

    const interrupted = result.current.submitQuery('interrupted');
    await interruptedQueryStarted.promise;
    // Esc makes the projection idle at once so the queued follow-up can drain
    // while the interrupted turn is still unwinding.
    // Esc で表示上の状態をすぐに待機中へ戻すため、中断したターンの終了処理中でも、キューにある追加指示を処理できます。
    result.current.cancelOngoingRequest();
    expect(streamingState).toBe(StreamingState.Idle);

    holdReadiness = true;
    const followUp = result.current.submitQuery('queued follow-up');
    expect(streamingState).toBe(StreamingState.Responding);

    // The interrupted turn's teardown must not release the follow-up's turn.
    // 中断したターンの終了処理で、追加指示のターンまで解放しないことを確認します。
    releaseInterruptedQuery.resolve();
    await interrupted;
    expect(streamingState).toBe(StreamingState.Responding);

    // A submission made while the follow-up runs is not admitted as another
    // main turn.
    // 追加指示の実行中に送信しても、新しいメインターンとしては受け付けません。
    await result.current.submitQuery('sent while busy');

    nextTurnReady.resolve();
    await followUp;
    expect(queriedPrompts).toEqual(['interrupted', 'queued follow-up']);
    expect(streamingState).toBe(StreamingState.Idle);
  });

  // 【補足】権限モードが制限されていても、ローカルのスラッシュコマンド（モード変更など）は使えること。使えないと制限から抜け出せない。
  it('keeps local slash commands available in a restricted mode', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    config.getPermissionMode = vi.fn(() => 'yolo' as const);
    config.getPermissionModeRestriction = vi.fn(() => 'Mode restricted');
    vi.mocked(isCommandStyleUserPromptText).mockReturnValue(true);
    vi.mocked(executeUserInput).mockResolvedValueOnce({
      messages: [],
      shouldQuery: false,
    });
    const { result } = await renderOrchestrator(config);
    vi.mocked(query).mockClear();
    await result.current.submitQuery('/help', { useInputProcessor: true });
    expect(executeUserInput).toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  // 【補足】ローカルのスラッシュコマンドはモデル応答の進捗表示（Responding 状態）に入らないこと。
  it('keeps local slash commands outside model progress', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const runtimeProjection: RuntimeProjectionController = {
      ...NOOP_RUNTIME_PROJECTION,
      startTurn: vi.fn(),
      handleInputResolved: vi.fn(),
    };
    vi.mocked(isCommandStyleUserPromptText).mockReturnValue(true);
    vi.mocked(executeUserInput).mockResolvedValueOnce({
      messages: [],
      shouldQuery: false,
    });
    const { result } = await renderOrchestrator(config, {
      runtimeProjection,
    });

    await result.current.submitQuery('/help', {
      useInputProcessor: true,
    });

    expect(runtimeProjection.startTurn).toHaveBeenCalledWith({
      modelTurnActive: false,
    });
    expect(runtimeProjection.handleInputResolved).toHaveBeenCalledWith(false);
  });

  // 【補足】LLM を使うスラッシュコマンド（入力処理結果の shouldQuery=true）は、モデルのターンへ昇格して query() を呼ぶこと。
  it('promotes model-backed slash commands from the shared shouldQuery result', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const runtimeProjection: RuntimeProjectionController = {
      ...NOOP_RUNTIME_PROJECTION,
      startTurn: vi.fn(),
      handleInputResolved: vi.fn(),
    };
    vi.mocked(isCommandStyleUserPromptText).mockReturnValue(true);
    const onSlashCommand = vi.fn(async () => ({
      type: 'submit_prompt' as const,
      content: 'review current changes',
    }));
    vi.mocked(executeUserInput).mockImplementationOnce(
      async (_commands, context) => {
        const processed = await context.onSlashCommand?.(
          '/review current changes',
          [],
          [],
          [],
        );
        expect(processed).not.toBe(false);
        return processed as Exclude<typeof processed, false | undefined>;
      },
    );
    const { result } = await renderOrchestrator(config, {
      runtimeProjection,
      onSlashCommand,
    });

    await result.current.submitQuery('/review current changes', {
      useInputProcessor: true,
    });

    expect(runtimeProjection.startTurn).toHaveBeenCalledWith({
      modelTurnActive: false,
    });
    expect(runtimeProjection.handleInputResolved).toHaveBeenCalledWith(true);

  });

  // 【補足】ダイアログ内でユーザーが入力して送信したプロンプトは、システム生成ではなく「ユーザー本人の発言」として記録すること。
  it('records a submitted prompt the user typed in a dialog as their words', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    vi.mocked(isCommandStyleUserPromptText).mockReturnValue(true);
    const onSlashCommand = vi.fn(async () => ({
      type: 'submit_prompt' as const,
      content: 'Only check the migration scripts.',
      isMeta: true,
      isUserDecision: true,
    }));
    let recorded: unknown;
    vi.mocked(executeUserInput).mockImplementationOnce(
      async (_commands, context) => {
        const processed = await context.onSlashCommand?.('/review', [], [], []);
        expect(processed).not.toBe(false);
        recorded = (processed as { messages: unknown[] }).messages;
        return processed as Exclude<typeof processed, false | undefined>;
      },
    );
    const { result } = await renderOrchestrator(config, { onSlashCommand });

    await result.current.submitQuery('/review', { useInputProcessor: true });

    expect(recorded).toEqual([
      expect.objectContaining({
        type: 'user',
        isMeta: true,
        isUserDecision: true,
        origin: { kind: 'human' },
      }),
    ]);
  });

  // 【補足】ツールが予約した「送信後プロンプト」（コマンド完了後に自動で続ける指示）では LLM を呼ぶこと。
  it('queries the model for a scheduled tool post-submit prompt', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    vi.mocked(isCommandStyleUserPromptText).mockReturnValue(true);
    const onSlashCommand = vi.fn(async () => ({
      type: 'schedule_tool' as const,
      postSubmitPrompt: 'continue after the scheduled tool',
    }));
    vi.mocked(executeUserInput).mockImplementationOnce(
      async (_commands, context) => {
        const processed = await context.onSlashCommand?.('/init', [], [], []);
        expect(processed).not.toBe(false);
        return processed as Exclude<typeof processed, false | undefined>;
      },
    );
    const { result } = await renderOrchestrator(config, { onSlashCommand });

    await result.current.submitQuery('/init', {
      useInputProcessor: true,
    });
    expect(query).toHaveBeenCalledOnce();
  });

  // 【補足】ここから Bash 入力（!コマンド）と Hook の結合検証。respondToBashCommands=true でコマンドが完了したら LLM を呼ぶこと。
  it('queries the model after a completed bash outcome', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const onBashCommand = vi.fn(async () => ({
      kind: 'completed' as const,
      command: 'pwd',
      displayOutput: mainRoot,
      modelOutput: { stdout: mainRoot, stderr: '' },
      exitCode: 0,
      signal: null,
    }));
    vi.mocked(executeUserInput).mockImplementationOnce(
      async (_commands, context) => {
        const processed = await context.onBashCommand?.('pwd', []);
        expect(processed).toBeDefined();
        return processed!;
      },
    );
    const { result } = await renderOrchestrator(config, {
      onBashCommand,
      respondToBashCommands: true,
    });

    await result.current.submitQuery('pwd', {
      commandMode: 'bash',
      useInputProcessor: true,
    });
    expect(query).toHaveBeenCalledOnce();
    expect(onBashCommand.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(query).mock.invocationCallOrder[0],
    );
  });

  // 【補足】Bash への LLM 応答が無効なら、コマンド結果を記録するだけで LLM は呼ばないこと。
  it('does not query the model for a bash command with model responses disabled', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const onBashCommand = vi.fn(async () => ({
      kind: 'completed' as const,
      command: 'pwd',
      displayOutput: mainRoot,
      modelOutput: { stdout: mainRoot, stderr: '' },
      exitCode: 0,
      signal: null,
    }));
    vi.mocked(executeUserInput).mockImplementationOnce(
      async (_commands, context) => {
        const processed = await context.onBashCommand?.('pwd', []);
        expect(processed).toBeDefined();
        return processed!;
      },
    );
    const { result } = await renderOrchestrator(config, {
      onBashCommand,
      respondToBashCommands: false,
    });

    await result.current.submitQuery('pwd', {
      commandMode: 'bash',
      useInputProcessor: true,
    });

    expect(query).not.toHaveBeenCalled();
  });

  // 【補足】バックグラウンド化・キャンセル等の未完了 Bash 結果では、設定に関係なく LLM を呼ばないこと。
  it.each([
    {
      name: 'backgrounded',
      outcome: {
        kind: 'backgrounded' as const,
        command: 'sleep 30',
        pid: 123,
        displayOutput: 'backgrounded',
        modelOutput: { stdout: '', stderr: '' },
      },
    },
    {
      name: 'cancelled',
      outcome: {
        kind: 'cancelled' as const,
        command: 'sleep 30',
        displayOutput: 'cancelled',
        modelOutput: { stdout: '', stderr: 'cancelled' },
        timedOut: false,
      },
    },
    { name: 'missing', outcome: undefined },
  ])(
    'does not query the model for a $name bash outcome',
    async ({ outcome }) => {
      const { mainRoot } = createDirs();
      const { config } = createConfig({
        directories: [mainRoot],
        targetDir: mainRoot,
      });
      const onBashCommand = vi.fn(async () => outcome);
      vi.mocked(executeUserInput).mockImplementationOnce(
        async (_commands, context) => {
          const processed = await context.onBashCommand?.('sleep 30', []);
          expect(processed).toBeDefined();
          return processed!;
        },
      );
      const { result } = await renderOrchestrator(config, {
        onBashCommand,
        respondToBashCommands: true,
      });

      await result.current.submitQuery('sleep 30', {
        commandMode: 'bash',
        useInputProcessor: true,
      });

      expect(query).not.toHaveBeenCalled();
    },
  );

  // 【補足】LLM を呼ぶかどうかは、入力プロセッサの最終結果（shouldQuery）だけで決めること（途中の判定に依存しない最終関門）。
  it('uses the final processor result as a catch-all model request boundary', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    vi.mocked(isCommandStyleUserPromptText).mockReturnValue(true);
    vi.mocked(executeUserInput).mockResolvedValueOnce({
      messages: [],
      shouldQuery: true,
    });
    const { result } = await renderOrchestrator(config);

    await result.current.submitQuery('/future-model-command', {
      useInputProcessor: true,
    });

    const inputContext = vi.mocked(executeUserInput).mock.calls[0][1];
    const queryOptions = vi.mocked(query).mock.calls[0][0];
    expect(inputContext.taskId).toEqual(expect.any(String));
    expect(inputContext.taskId).toBe(queryOptions.preallocatedRequestSetId);
    expect(inputContext.promptId).toBe(queryOptions.promptId);

  });

  // 【補足】起動準備（SessionStart フック / リクエスト設定の取得）が失敗したら、通常のプロンプトを入力欄へ戻すこと。
  it.each(['SessionStart', 'request configuration'])(
    'restores a non-slash prompt when startup readiness fails in %s',
    async (failureSource) => {
      const { mainRoot } = createDirs();
      const { config } = createConfig({
        directories: [mainRoot],
        targetDir: mainRoot,
      });
      const addItem = vi.fn();
      const onCancelSubmit = vi.fn();
      if (failureSource === 'request configuration') {
        vi.mocked(ensureConfigReadyForRequest).mockRejectedValueOnce(
          new Error('configuration readiness boom'),
        );
      }
      const runtimeProjection: RuntimeProjectionController = {
        ...NOOP_RUNTIME_PROJECTION,
        startTurn: vi.fn(),
        finishTurn: vi.fn(),
      };
      const { result } = await renderOrchestrator(config, {
        addItem,
        onCancelSubmit,
        runtimeProjection,
        awaitSessionStartHooks: vi.fn(async () => {
          if (failureSource === 'SessionStart')
            throw new Error('startup readiness boom');
        }),
      });

      await result.current.submitQuery('keep this prompt');

      expect(addItem).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'keep this prompt' }),
      );
      expect(onCancelSubmit).toHaveBeenCalledWith(true);
      expect(runtimeProjection.startTurn).toHaveBeenCalledWith({
        modelTurnActive: true,
      });
      expect(runtimeProjection.finishTurn).toHaveBeenCalledOnce();
    },
  );

  // 【補足】ターン終了時のエラーを履歴に表示するとき、"API Error:" のような包み文字列を取り除いて読みやすくすること。
  it('strips API Error wrapper from terminal error history text', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const expectedMessage =
      'Your Billing Group has reached its Credits limit for this billing cycle. Please contact admin to continue';
    vi.mocked(parseAndFormatApiErrorMessage).mockReturnValue(expectedMessage);
    vi.mocked(query).mockImplementation(async function* () {
      yield* [];
      return {
        reason: 'error',
        error: new Error('raw api error'),
      };
    } as never);
    const addItem = vi.fn();
    const { result } = await renderOrchestrator(config, { addItem });

    await result.current.submitQuery('hello');

    expect(addItem).toHaveBeenCalledWith(
      {
        type: MessageType.ERROR,
        text: expectedMessage,
      },
      expect.any(Number),
      true,
    );
  });

  // 【補足】1 回の送信で LLM ↔ ツールを往復できる上限回数（maxTurns 設定）が query() に渡ること。'unlimited' は無制限。
  it('uses the configured TUI turn limit and supports unlimited runs', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const configured = await renderOrchestrator(config, { maxTurns: 2000 });

    await configured.result.current.submitQuery('keep working');

    expect(vi.mocked(query).mock.calls[0]?.[0]?.maxTurns).toBe(2000);

    vi.mocked(query).mockClear();
    const unlimited = await renderOrchestrator(config, {
      maxTurns: 'unlimited',
    });
    await unlimited.result.current.submitQuery('keep working forever');

    expect(vi.mocked(query).mock.calls[0]?.[0]?.maxTurns).toBeUndefined();
  });

  // 【補足】上限回数で停止したときは、エラーではなく警告として理由を説明すること。
  it('explains a TUI max-turn stop as a warning', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    vi.mocked(query).mockImplementation(async function* () {
      yield* [];
      return { reason: 'max_turns' };
    } as never);
    const addItem = vi.fn();
    const { result } = await renderOrchestrator(config, {
      addItem,
      maxTurns: 2000,
    });

    await result.current.submitQuery('long task');

    expect(addItem).toHaveBeenCalledWith(
      {
        type: MessageType.WARNING,
        text: expect.stringMatching(/2000-turn limit.*type "continue"/),
      },
      expect.any(Number),
    );
  });

  // 【補足】新しい添付コンテキストを作るとき、起動時に読み込み済みの静的メモリファイル（AGENTS.md 等）を「読了済み」として
  // 登録すること。登録しないと、同じファイルを LLM に再度添付して重複・トークン浪費になる。
  it('seeds startup static memory read-state for new attachment contexts', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    vi.mocked(seedStartupStaticMemoryFileReadState).mockReturnValue(1);
    const { result } = await renderOrchestrator(config);

    await result.current.replaceMessages([], config.getSessionId(), {
      restoreExistingSession: true,
      transcriptProjectRoot: mainRoot,
    });
    expect(seedStartupStaticMemoryFileReadState).toHaveBeenCalledTimes(2);

    await result.current.submitQuery('hello');

    expect(seedStartupStaticMemoryFileReadState).toHaveBeenCalledTimes(2);
    expect(getAttachmentMessages).toHaveBeenCalled();
    expect(
      vi.mocked(seedStartupStaticMemoryFileReadState).mock
        .invocationCallOrder[1],
    ).toBeLessThan(
      vi.mocked(getAttachmentMessages).mock.invocationCallOrder[0],
    );
  });

  // 【補足】生入力経路で生成された永続的な添付（resume 後も必要な情報）をトランスクリプトに記録すること。
  it('records durable attachments generated on the raw input path', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const reminder = {
      type: 'attachment',
      uuid: 'task-reminder-message',
      timestamp: '2026-08-03T00:00:00.000Z',
      attachment: {
        type: 'task_reminder',
        content: [],
        itemCount: 0,
      },
    } as Message;
    vi.mocked(getAttachmentMessages).mockResolvedValueOnce([reminder as never]);
    vi.mocked(isChainParticipant).mockImplementation(
      (message) =>
        message.type === 'attachment' &&
        message.attachment.type === 'task_reminder',
    );
    vi.mocked(query).mockImplementation(async function* (options: {
      userMessage?: { uuid?: string };
      promptId?: string;
      initialInputAttachments?: Message[];
    }) {
      yield {
        type: 'user',
        uuid: options.userMessage?.uuid ?? 'human-message',
        timestamp: '2026-08-03T00:00:00.000Z',
        promptId: options.promptId,
        message: {
          role: 'user',
          content: 'continue the task',
        },
      } as Message;
      for (const attachment of options.initialInputAttachments ?? []) {
        yield attachment;
      }
      return { reason: 'end_turn' };
    } as never);
    const { result } = await renderOrchestrator(config);

    await result.current.replaceMessages([], config.getSessionId(), {
      restoreExistingSession: true,
      transcriptProjectRoot: mainRoot,
    });
    const writer = coreMocks.transcriptWriterInstances.at(-1);
    writer?.recordMessages?.mockClear();

    await result.current.submitQuery('continue the task');

    expect(writer?.recordMessages?.mock.calls).toHaveLength(2);
    const persistedUser = writer?.recordMessages?.mock.calls[0]?.[0]?.[0] as
      | Message
      | undefined;
    expect(persistedUser?.type).toBe('user');
    expect(writer?.recordMessages).toHaveBeenLastCalledWith([reminder]);
  });

  // 【補足】「リマインダー（reminder）添付の送信済み基準（baseline）」の検証群。
  // 遅延読み込み MCP ツールの一覧（mcp_lazy_tools_delta）のような添付は、一度 LLM に届けば以後は差分だけ送る。
  // ところがフックでプロンプトが止められる等で実際には届かなかった場合、「送信済み」と記録したままだと二度と送られない。
  // そこで「本当に届いた（query が添付を yield した）ときだけ基準を進める」ことを確認する。
  describe('raw input reminder baseline', () => {
    const lazyReminder = {
      type: 'attachment',
      uuid: 'lazy-mcp-reminder',
      timestamp: '2026-10-17T00:00:00.000Z',
      attachment: {
        type: 'mcp_lazy_tools_delta',
        content: 'catalog',
        isInitial: true,
        addedNames: ['mcp__files__read'],
        removedNames: [],
      },
    } as Message;

    // 【補足】添付生成のモック: まだ通知していなければ lazyReminder を返し、通知済みとして記録する（実装の差分送信を模倣）。
    function announceCatalogWhenMissing() {
      vi.mocked(getAttachmentMessages).mockImplementation((async (
        _prompt: string,
        ctx: AttachmentToolUseContext,
      ) => {
        if (ctx.announcedLazyMcpTools.has('mcp__files__read')) return [];
        ctx.announcedLazyMcpTools.add('mcp__files__read');
        return [lazyReminder];
      }) as never);
      vi.mocked(isChainParticipant).mockImplementation(
        (message) => message.type === 'attachment',
      );
    }

    function userEvent(options: {
      userMessage?: { uuid?: string };
      promptId?: string;
    }): Message {
      return {
        type: 'user',
        uuid: options.userMessage?.uuid ?? 'human-message',
        timestamp: '2026-10-17T00:00:00.000Z',
        promptId: options.promptId,
        message: { role: 'user', content: 'hello' },
      } as Message;
    }

    type QueryOptions = {
      userMessage?: { uuid?: string };
      promptId?: string;
      initialInputAttachments?: Message[];
    };

    // 【補足】添付が LLM に届く前にターンが終わる 2 パターン（フックがブロック / フックが停止）。
    const endsBeforeAttachments: Array<
      [string, (options: QueryOptions) => AsyncGenerator<Message>]
    > = [
      [
        'a hook blocks the prompt',
        async function* () {
          // A blocked prompt yields only the hook's own attachments, if any.
          // プロンプトがブロックされたときは、フック自身の添付情報があれば、それだけが返ります。
          yield* [] as Message[];
          return { reason: 'error' };
        } as never,
      ],
      [
        'a hook stops the prompt',
        async function* (options: QueryOptions) {
          yield userEvent(options);
          return { reason: 'end_turn' };
        } as never,
      ],
    ];

    // 【補足】1 回目が添付到達前に終わったら、2 回目の送信で同じリマインダーを再送すること。
    it.each(endsBeforeAttachments)(
      're-sends the reminder after %s',
      async (_label, endedQuery) => {
        const { mainRoot } = createDirs();
        const { config } = createConfig({
          directories: [mainRoot],
          targetDir: mainRoot,
        });
        announceCatalogWhenMissing();
        vi.mocked(query)
          .mockImplementationOnce(endedQuery as never)
          .mockImplementationOnce(async function* (options: QueryOptions) {
            yield userEvent(options);
            for (const attachment of options.initialInputAttachments ?? []) {
              yield attachment;
            }
            return { reason: 'end_turn' };
          } as never);
        const { result } = await renderOrchestrator(config);

        await result.current.submitQuery('hello');
        await result.current.submitQuery('hello');

        const secondCall = vi.mocked(query).mock.calls.at(-1)?.[0];
        expect(secondCall?.initialInputAttachments).toEqual([lazyReminder]);
      },
    );

    // 【補足】スキル添付だけ届いて MCP 添付が届かないまま途中終了（正常 return / 例外 / 書き込み失敗）した場合、
    // 届いたスキルは送信済みのまま保ち、次回は MCP 添付だけを再送すること。
    it.each(['return', 'throw', 'write-failure'] as const)(
      'preserves accepted Skill delivery and retries only MCP after partial %s',
      async (failureKind) => {
        const { mainRoot } = createDirs();
        const { config } = createConfig({
          directories: [mainRoot],
          targetDir: mainRoot,
        });
        const skillMessage = {
          type: 'attachment',
          uuid: 'accepted-skill',
          timestamp: '2026-10-18T00:00:00Z',
          attachment: {
            type: 'skill_listing',
            content: '- alpha: skill',
            names: ['alpha'],
            skillCount: 1,
            isInitial: true,
          },
        } as Message;
        let attachmentCtx: AttachmentToolUseContext | undefined;
        vi.mocked(getAttachmentMessages).mockImplementation((async (
          _input: string,
          ctx: AttachmentToolUseContext,
        ) => {
          attachmentCtx = ctx;
          const out: Message[] = [];
          if (!ctx.sentSkillNames.get(ctx.agentId ?? 'main')?.has('alpha')) {
            ctx.sentSkillNames.set(ctx.agentId ?? 'main', new Set(['alpha']));
            ctx.sentSkillListingFingerprints = new Map([
              [ctx.agentId ?? 'main', 'generated-fingerprint'],
            ]);
            out.push(skillMessage);
          }
          if (!ctx.announcedLazyMcpTools.has('mcp__files__read')) {
            ctx.announcedLazyMcpTools.add('mcp__files__read');
            out.push(lazyReminder);
          }
          return out;
        }) as never);
        vi.mocked(isChainParticipant).mockImplementation(
          (m) => m.type === 'attachment',
        );
        vi.mocked(query)
          .mockImplementationOnce(async function* (options: QueryOptions) {
            yield userEvent(options);
            yield options.initialInputAttachments![0];
            if (failureKind === 'throw')
              throw new Error('consumer interrupted between attachments');
            if (failureKind === 'write-failure') {
              for (const attachment of options.initialInputAttachments!.slice(
                1,
              ))
                yield attachment;
            }
            return { reason: 'end_turn' };
          } as never)
          .mockImplementation(async function* (options: QueryOptions) {
            yield userEvent(options);
            for (const attachment of options.initialInputAttachments ?? [])
              yield attachment;
            return { reason: 'end_turn' };
          } as never);
        const { result } = await renderOrchestrator(config);
        if (failureKind === 'write-failure') {
          await result.current.replaceMessages([], config.getSessionId(), {
            restoreExistingSession: true,
            transcriptProjectRoot: mainRoot,
          });
          const writer = coreMocks.transcriptWriterInstances.at(-1)!;
          writer.recordMessages!.mockImplementation(
            async (messages: Message[]) => {
              if (messages.some((m) => m.uuid === 'accepted-skill'))
                throw new Error('disk full');
              return messages.at(-1)?.uuid ?? null;
            },
          );
        }
        await result.current.submitQuery('first');
        if (failureKind !== 'write-failure') {
          expect([
            ...attachmentCtx!.sentSkillNames.get(
              attachmentCtx!.agentId ?? 'main',
            )!,
          ]).toEqual(['alpha']);
          expect(attachmentCtx!.announcedLazyMcpTools.size).toBe(0);
        }
        if (failureKind === 'write-failure') {
          coreMocks.transcriptWriterInstances
            .at(-1)
            ?.recordMessages?.mockImplementation(
              async (messages: Message[]) => messages.at(-1)?.uuid ?? null,
            );
        }
        await result.current.submitQuery('retry');
        const expected = failureKind === 'write-failure' ? [] : [lazyReminder];
        expect(
          vi.mocked(query).mock.calls.at(-1)?.[0].initialInputAttachments,
        ).toEqual(expected);
        await result.current.submitQuery('stable');
        expect(
          vi.mocked(query).mock.calls.at(-1)?.[0].initialInputAttachments,
        ).toEqual([]);
      },
    );

    // 【補足】画面への反映（projection）側が例外で配信を中断したら、その例外で query を閉じ、基準は進めないこと。
    it('closes the query with the consumer error when projection interrupts delivery', async () => {
      const { mainRoot } = createDirs();
      const { config } = createConfig({
        directories: [mainRoot],
        targetDir: mainRoot,
      });
      const failure = new Error('projection failed');
      const closed = vi.fn();
      const finalized = vi.fn();
      vi.mocked(query).mockImplementation(async function* () {
        try {
          yield {
            type: 'assistant',
            uuid: 'failed-projection',
            timestamp: '2026-10-18T00:00:00Z',
            message: {
              id: 'failed-projection',
              type: 'message',
              role: 'assistant',
              stop_sequence: null,
              container: null,
              context_management: null,
              stop_reason: null,
              model: 'test-model',
              content: [{ type: 'text', text: 'answer' }],
            },
          } satisfies Message;
          return { reason: 'end_turn' };
        } catch (error) {
          closed(error);
          throw error;
        } finally {
          finalized();
        }
      } as never);
      const { result } = await renderOrchestrator(config, {
        runtimeProjection: {
          ...NOOP_RUNTIME_PROJECTION,
          handleAssistantMessage: () => {
            throw failure;
          },
        },
      });
      await result.current.submitQuery('hello');
      expect(closed).toHaveBeenCalledExactlyOnceWith(failure);
      expect(finalized).toHaveBeenCalledOnce();
    });

    // 【補足】リマインダーが一度 yield（＝LLM に届いた）されたら基準を保持し、次回は再送しないこと。
    it('keeps the baseline once the reminder is yielded', async () => {
      const { mainRoot } = createDirs();
      const { config } = createConfig({
        directories: [mainRoot],
        targetDir: mainRoot,
      });
      announceCatalogWhenMissing();
      vi.mocked(query).mockImplementation(async function* (
        options: QueryOptions,
      ) {
        yield userEvent(options);
        for (const attachment of options.initialInputAttachments ?? []) {
          yield attachment;
        }
        return { reason: 'end_turn' };
      } as never);
      const { result } = await renderOrchestrator(config);

      await result.current.submitQuery('hello');
      await result.current.submitQuery('hello');

      const secondCall = vi.mocked(query).mock.calls.at(-1)?.[0];
      expect(secondCall?.initialInputAttachments).toEqual([]);
    });
  });

  // 【補足】生入力経路でも、コア共通のスキル一覧設定（getSkillListingConfig）と「呼び出せるスキル集合」を使うこと。
  it('uses the shared discovery config and callable Skill set on raw TUI input', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const listingConfig = { preserveNames: true, columnsPerToken: 3 as const };
    // The shared helper's behavior is covered in core. This checks the raw
    // input route actually forwards its result instead of assembling legacy options.
    // 共通ヘルパーの挙動はコアで検証済みです。
    // ここでは生の入力を受ける経路が旧形式のオプションを組み立てず、ヘルパーの結果を引き渡すことを確認します。
    vi.mocked(getSkillListingConfig).mockResolvedValue(listingConfig);
    vi.mocked(getModelVisibleSkillsForTools).mockReturnValue(null);
    const { result } = await renderOrchestrator(config);
    await result.current.submitQuery('continue the workflow', { isMeta: true });

    expect(getSkillListingConfig).toHaveBeenCalledWith(
      config,
      expect.objectContaining({
        model: 'test-model',
      }),
    );
    expect(getModelVisibleSkillsForTools).toHaveBeenCalledWith(config, []);
    expect(
      vi.mocked(query).mock.calls.at(-1)?.[0].toolRegistry?.getSchema,
    ).toHaveBeenCalledWith('test-model');
    const call = vi.mocked(getAttachmentMessages).mock.calls.at(-1)!;
    expect(call[3]).toBeNull();
    expect(call[4]?.skillListingConfig).toBe(listingConfig);
  });

  // 【補足】ここからセッションタイトル自動生成（ai-title。LLM に会話の要約タイトルを付けさせる機能）の検証。
  // 最初の実質的なプロンプトを受けたら、ターン完了を待たずにタイトル生成を開始すること（一覧に早くタイトルを出すため）。
  it('starts ai-title generation from the first real prompt before the turn completes', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const onProvisionalSessionTitle = vi.fn();
    const { result } = await renderOrchestrator(config, {
      onProvisionalSessionTitle,
    });
    await result.current.replaceMessages([], config.getSessionId(), {
      restoreExistingSession: true,
      transcriptProjectRoot: mainRoot,
    });

    await result.current.submitQuery('fix terminal tab titles', {
      countTowardsAiTitleCadence: true,
    });

    expect(generateSessionTitleForCurrentSession).toHaveBeenCalledWith(
      expect.objectContaining({
        config,
        description: 'fix terminal tab titles',
        signal: expect.any(AbortSignal),
      }),
    );
    const titleBusiness = vi.mocked(generateSessionTitleForCurrentSession).mock
      .calls[0]?.[0].businessInfo;
    const mainQuery = vi.mocked(query).mock.calls[0]?.[0];
    expect(titleBusiness?.id).toBeTruthy();
    expect(titleBusiness?.model_key).toBe('test-model');
    expect(titleBusiness?.id).toBe(mainQuery?.businessInfo?.id);
    expect(titleBusiness?.id).toBe(mainQuery?.userMessage?.requestSetId);
    expect(onProvisionalSessionTitle).toHaveBeenCalledWith(
      'fix terminal tab titles',
    );
  });

  // 【補足】バックグラウンドタスクの完了でエージェントが自動的に起こされる（background wake）ときの課金用 businessId の扱い。
  // 起こされたターンは元のユーザーターンの businessId を引き継ぎつつ、リクエストセットは毎回新規に割り当て、
  // ユーザーが新たに入力したらリセットされることを検証する。
  describe(
    'background wake businessId',
    () => {
      it(
        'inherits B1 after B2 while allocating fresh request sets and resetting for user input',
        async () => {
          const mainRoot = mkdtempSync(
            nodePath.join(
              tmpdir(),
              'qoder-background-wake-'
            ),
          );
          const { config } = createConfig({
            directories: [mainRoot],
            targetDir: mainRoot,
          });
          const { result } = await renderOrchestrator(config);
          await result.current.submitQuery('user B2');
          const user = vi.mocked(query).mock.calls.at(-1)![0];
          await result.current.submitQuery(
            'background B1',
            {
              backgroundWakeBusinessId: 'B1',
            }
          );
          const wake = vi.mocked(query).mock.calls.at(-1)![0];
          expect(wake.businessInfo?.id).toBe('B1');
          expect(wake.preallocatedRequestSetId).toEqual(expect.any(String));
          expect(wake.preallocatedRequestSetId).not.toBe(
            user.preallocatedRequestSetId,
          );
          expect(wake.preallocatedRequestSetId).not.toBe('B1');
          await result.current.submitQuery('next user');
          const next = vi.mocked(query).mock.calls.at(-1)![0];
          expect(next.businessInfo?.id).toBe(next.preallocatedRequestSetId);
          expect(next.businessInfo?.id).not.toBe('B1');
        }
      );
    }
  );

  // 【補足】タイトル生成に使うモデル（課金先）は最初に決めたものを保ち、後のターンで別モデルが選ばれても変えないこと。
  it('retains the first title business model while a later turn selects another model', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const titleGate = deferred<void>();
    vi.mocked(generateSessionTitleForCurrentSession).mockImplementationOnce(
      () => titleGate.promise,
    );
    const { result } = await renderOrchestrator(config);
    await result.current.replaceMessages([], config.getSessionId(), {
      restoreExistingSession: true,
      transcriptProjectRoot: mainRoot,
    });
    vi.mocked(config.getModel).mockReturnValue('ultimate');
    await result.current.submitQuery('first turn', {
      countTowardsAiTitleCadence: true,
    });
    const firstTitle = vi.mocked(generateSessionTitleForCurrentSession).mock
      .calls[0][0].businessInfo;
    vi.mocked(config.getModel).mockReturnValue('auto');
    await result.current.submitQuery('second turn');
    const secondBusiness = vi.mocked(query).mock.calls.at(-1)?.[0].businessInfo;
    expect(firstTitle?.model_key).toBe('ultimate');
    expect(secondBusiness?.model_key).toBe('auto');
    expect(secondBusiness?.id).not.toBe(firstTitle?.id);
    titleGate.resolve();
    await titleGate.promise;
    expect(firstTitle?.model_key).toBe('ultimate');
  });

  // 【補足】ローカルのスラッシュコマンド（/help 等）は会話の内容ではないので、タイトル生成のきっかけにしないこと。
  it('does not generate an ai-title for a local slash command', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const onProvisionalSessionTitle = vi.fn();
    const { result } = await renderOrchestrator(config, {
      onProvisionalSessionTitle,
    });
    await result.current.replaceMessages([], config.getSessionId(), {
      restoreExistingSession: true,
      transcriptProjectRoot: mainRoot,
    });
    vi.mocked(generateSessionTitleForCurrentSession).mockClear();
    vi.mocked(isCommandStyleUserPromptText).mockReturnValue(true);
    vi.mocked(executeUserInput).mockResolvedValueOnce({
      messages: [],
      shouldQuery: false,
    });

    await result.current.submitQuery('/help', {
      countTowardsAiTitleCadence: true,
      useInputProcessor: true,
    });

    expect(generateSessionTitleForCurrentSession).not.toHaveBeenCalled();
    expect(onProvisionalSessionTitle).not.toHaveBeenCalled();
  });

  // 【補足】LLM を使うスラッシュコマンドは実質的な依頼なので、タイトル生成の対象にすること。
  it('generates an ai-title for a model-backed slash command', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const onProvisionalSessionTitle = vi.fn();
    const { result } = await renderOrchestrator(config, {
      onProvisionalSessionTitle,
    });
    await result.current.replaceMessages([], config.getSessionId(), {
      restoreExistingSession: true,
      transcriptProjectRoot: mainRoot,
    });
    vi.mocked(generateSessionTitleForCurrentSession).mockClear();
    vi.mocked(isCommandStyleUserPromptText).mockReturnValue(true);
    vi.mocked(executeUserInput).mockResolvedValueOnce({
      messages: [],
      shouldQuery: true,
    });

    await result.current.submitQuery('/review current changes', {
      countTowardsAiTitleCadence: true,
      useInputProcessor: true,
    });

    expect(generateSessionTitleForCurrentSession).toHaveBeenCalledWith(
      expect.objectContaining({
        config,
        description: '/review current changes',
        signal: expect.any(AbortSignal),
      }),
    );
    expect(onProvisionalSessionTitle).toHaveBeenCalledWith(
      '/review current changes',
    );
  });

  // 【補足】ターンが完了しても、実行中のタイトル生成リクエストを中断しないこと（ターンとは独立した処理）。
  it('keeps the first prompt title request alive when the turn completes', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    let finishEarlyTitle: (() => void) | undefined;
    vi.mocked(generateSessionTitleForCurrentSession).mockClear();
    vi.mocked(generateSessionTitleForCurrentSession).mockImplementationOnce(
      ({ onTitleWritten }) =>
        new Promise<void>((resolve) => {
          finishEarlyTitle = () => {
            onTitleWritten?.('Improve terminal titles', 'fresh-ai');
            resolve();
          };
        }),
    );
    mockSuccessfulAssistantTurns(config);
    const { result } = await renderOrchestrator(config);
    await result.current.replaceMessages([], config.getSessionId(), {
      restoreExistingSession: true,
      transcriptProjectRoot: mainRoot,
    });

    await result.current.submitQuery('improve terminal titles', {
      countTowardsAiTitleCadence: true,
    });

    expect(generateSessionTitleForCurrentSession).toHaveBeenCalledTimes(1);
    const firstSignal = vi.mocked(generateSessionTitleForCurrentSession).mock
      .calls[0]?.[0].signal;
    expect(firstSignal?.aborted).toBe(false);

    finishEarlyTitle?.();
    await new Promise((resolve) => setImmediate(resolve));

    expect(generateSessionTitleForCurrentSession).toHaveBeenCalledTimes(1);
  });

  // 【補足】最初のターンでのタイトル生成（2 回の試行）が両方失敗したら、次の実質的なプロンプトで再挑戦すること。
  it('retries title generation on the next meaningful prompt after both first-turn attempts fail', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    vi.mocked(generateSessionTitleForCurrentSession).mockReset();
    vi.mocked(generateSessionTitleForCurrentSession).mockResolvedValue(
      undefined,
    );
    mockSuccessfulAssistantTurns(config);
    const { result } = await renderOrchestrator(config);
    await result.current.replaceMessages([], config.getSessionId(), {
      restoreExistingSession: true,
      transcriptProjectRoot: mainRoot,
    });

    await result.current.submitQuery('first prompt', {
      countTowardsAiTitleCadence: true,
    });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(generateSessionTitleForCurrentSession).toHaveBeenCalledTimes(2);

    await result.current.submitQuery('second prompt', {
      countTowardsAiTitleCadence: true,
    });

    expect(generateSessionTitleForCurrentSession).toHaveBeenCalledTimes(4);
    expect(generateSessionTitleForCurrentSession).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        description: 'second prompt',
      }),
    );
  });

  // 【補足】既にタイトルが書き込まれていれば、3 回目のプロンプトで再生成しないこと（無駄な LLM 呼び出しを避ける）。
  it('does not regenerate a written local title on the third prompt', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    vi.mocked(generateSessionTitleForCurrentSession).mockReset();
    vi.mocked(generateSessionTitleForCurrentSession).mockImplementation(
      async ({ onTitleWritten }) => {
        onTitleWritten?.('Stable title', 'fresh-ai');
      },
    );
    mockSuccessfulAssistantTurns(config);
    const { result } = await renderOrchestrator(config);
    await result.current.replaceMessages([], config.getSessionId(), {
      restoreExistingSession: true,
      transcriptProjectRoot: mainRoot,
    });

    await result.current.submitQuery('first prompt', {
      countTowardsAiTitleCadence: true,
    });
    await new Promise((resolve) => setImmediate(resolve));
    const callsAfterFirstTurn = vi.mocked(generateSessionTitleForCurrentSession)
      .mock.calls.length;

    await result.current.submitQuery('second prompt', {
      countTowardsAiTitleCadence: true,
    });
    await result.current.submitQuery('third prompt', {
      countTowardsAiTitleCadence: true,
    });

    expect(generateSessionTitleForCurrentSession).toHaveBeenCalledTimes(
      callsAfterFirstTurn,
    );
  });

  // 【補足】ここからプロンプト候補（ターン終了後に「次に入力しそうな文」を LLM に提案させる機能）の検証。
  // モード: legacy（TUI 独自の上書き指示を使う）/ shared（コア共通の仕組み）。fork は会話を分岐させて候補を作る方式。
  // プラグインの追加指示が無い場合でも、TUI 汎用の上書き指示を完全な形で渡すこと。
  it('passes the complete generic TUI prompt suggestion override without plugin contributions', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const { result } = await renderOrchestrator(config);

    await result.current.submitQuery('finish the code change');
    await new Promise((resolve) => setImmediate(resolve));

    const suggestionRequest = coreMocks.tryGeneratePromptSuggestion.mock
      .calls[0]?.[0] as
      | { systemPromptOverride?: string; businessInfo?: { id?: string } }
      | undefined;
    expect(suggestionRequest?.businessInfo?.id).toBeTruthy();
    expect(suggestionRequest?.businessInfo?.id).toBe(
      vi.mocked(query).mock.calls[0]?.[0].businessInfo?.id,
    );
    expect(suggestionRequest?.systemPromptOverride).toContain(
      "You generate optional next-action suggestions for a general local AI agent's TUI",
    );
    expect(suggestionRequest?.systemPromptOverride).not.toContain(
      '## Example plugin guidance',
    );
    expect(suggestionRequest?.systemPromptOverride).toContain(
      'Return up to 3 short, distinct instructions',
    );
  });

  // 【補足】mode × forkEnabled の 4 通りで、候補が複数あっても最初の空でない 1 件だけを UI に届けること。
  // legacy では TUI の上書き指示（systemPromptOverride）を渡し、shared では渡さないことも確認する。
  it.each([
    { mode: 'legacy', forkEnabled: false },
    { mode: 'legacy', forkEnabled: true },
    { mode: 'shared', forkEnabled: false },
    { mode: 'shared', forkEnabled: true },
  ] as const)(
    'delivers only the first non-empty prompt suggestion in $mode with forkEnabled=$forkEnabled',
    async ({ mode, forkEnabled }) => {
      const { mainRoot } = createDirs();
      const { config } = createConfig({
        directories: [mainRoot],
        targetDir: mainRoot,
      });
      coreMocks.getPromptSuggestionFeatureConfig.mockReturnValue({
        enabled: true,
        mode,
        forkEnabled,
      });
      if (forkEnabled) {
        coreMocks.capturePromptSuggestionForkSource.mockImplementationOnce(
          (forkConfig) => ({ config: forkConfig, snapshot: {} }),
        );
      }
      coreMocks.tryGeneratePromptSuggestion.mockResolvedValueOnce({
        suggestion:
          '\n  \n  run the focused tests  \n\nrun the focused tests\ninspect the diff\nprepare a summary\n',
      });
      const onPromptSuggestions = vi.fn();
      const { result } = await renderOrchestrator(config, {
        onPromptSuggestions,
      });

      await result.current.submitQuery('finish the code change');
      await waitFor(() => {
        expect(onPromptSuggestions).toHaveBeenCalledExactlyOnceWith(
          ['run the focused tests'],
          expect.any(String),
        );
      });
      expect(coreMocks.tryGeneratePromptSuggestion).toHaveBeenCalledOnce();
      const request = coreMocks.tryGeneratePromptSuggestion.mock.calls[0]?.[0];
      expect(onPromptSuggestions.mock.calls[0]?.[1]).toBe(request.promptId);
      if (forkEnabled) {
        expect(request.forkSource).toMatchObject({ config, snapshot: {} });
        expect(
          coreMocks.capturePromptSuggestionForkSource,
        ).toHaveBeenCalledWith(config, request.promptId, expect.any(String));
      }
      expect(request.systemPromptOverride).toEqual(
        mode === 'legacy' ? expect.any(String) : undefined,
      );
    },
  );

  // 【補足】フックがターンを停止（hook_stopped）した場合は、fork 用の会話スナップショット取得を行わないこと。
  it.each([
    { mode: 'legacy', forkEnabled: false },
    { mode: 'legacy', forkEnabled: true },
    { mode: 'shared', forkEnabled: false },
    { mode: 'shared', forkEnabled: true },
  ] as const)(
    'skips fork capture after hook_stopped in $mode with forkEnabled=$forkEnabled',
    async ({ mode, forkEnabled }) => {
      const { mainRoot } = createDirs();
      const { config } = createConfig({
        directories: [mainRoot],
        targetDir: mainRoot,
      });
      coreMocks.getPromptSuggestionFeatureConfig.mockReturnValue({
        enabled: true,
        mode,
        forkEnabled,
      });
      coreMocks.capturePromptSuggestionForkSource.mockImplementation(
        (forkConfig) => ({ config: forkConfig, snapshot: {} }),
      );
      coreMocks.tryGeneratePromptSuggestion.mockResolvedValueOnce({
        suggestion: 'run the tests',
      });
      vi.mocked(query).mockImplementationOnce(async function* () {
        yield* [];
        return { reason: 'end_turn', terminalDetail: 'hook_stopped' };
      } as never);
      const onPromptSuggestions = vi.fn();
      const { result } = await renderOrchestrator(config, {
        onPromptSuggestions,
      });
      await result.current.submitQuery('finish the code change');
      await new Promise((resolve) => setImmediate(resolve));
      expect(
        coreMocks.capturePromptSuggestionForkSource,
      ).not.toHaveBeenCalled();
      expect(
        coreMocks.tryGeneratePromptSuggestion,
      ).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ forkSource: undefined }),
      );
      if (forkEnabled) {
        expect(onPromptSuggestions).not.toHaveBeenCalled();
      } else {
        expect(onPromptSuggestions).toHaveBeenCalledExactlyOnceWith(
          ['run the tests'],
          expect.any(String),
        );
      }
    },
  );

  // 【補足】fork 方式の候補生成中に、ツール一覧やシステムプロンプトがバックグラウンドで更新されても、その候補は配信すること。
  it.each(['tools', 'system prompt'])(
    'delivers an in-flight fork suggestion after a background refresh of %s',
    async (refresh) => {
      const { mainRoot } = createDirs();
      const { config } = createConfig({
        directories: [mainRoot],
        targetDir: mainRoot,
      });
      coreMocks.getPromptSuggestionFeatureConfig.mockReturnValue({
        enabled: true,
        mode: 'shared',
        forkEnabled: true,
      });
      coreMocks.capturePromptSuggestionForkSource.mockImplementationOnce(
        (forkConfig) => ({ config: forkConfig, snapshot: {} }),
      );
      let completeSuggestion!: (value: { suggestion: string }) => void;
      coreMocks.tryGeneratePromptSuggestion.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            completeSuggestion = resolve;
          }),
      );
      const onPromptSuggestions = vi.fn();
      const { result, unmount } = await renderHook(() =>
        useLocalTuiSessionOrchestrator({
          addItem: vi.fn(),
          config,
          focusMachine: null,
          getPreferredEditor: () => undefined,
          onCancelSubmit: vi.fn(),
          onPromptSuggestions,
          runtimeProjectionRef: { current: NOOP_RUNTIME_PROJECTION },
          settings: {
            merged: { promptSuggestionEnabled: true },
          } as LoadedSettings,
          version: 'test-version',
        }),
      );
      try {
        await result.current.submitQuery('finish the code change');
        await waitFor(() =>
          expect(coreMocks.tryGeneratePromptSuggestion).toHaveBeenCalledOnce(),
        );
        const binding = vi
          .mocked(config.registerSessionRuntimeBinding)
          .mock.calls.map(([value]) => value)
          .findLast((value) => value !== undefined);
        expect(binding).toBeDefined();
        await binding!.refreshRuntimeContext({
          refreshTools: refresh === 'tools',
          refreshSystemPrompt: refresh === 'system prompt',
        });
        completeSuggestion({ suggestion: 'run the tests' });
        await waitFor(() =>
          expect(onPromptSuggestions).toHaveBeenCalledExactlyOnceWith(
            ['run the tests'],
            expect.any(String),
          ),
        );
      } finally {
        unmount();
      }
    },
  );

  // 【補足】新しい query が始まったら、生成中の候補は古くなるので捨てること（ユーザーが既に次を入力している）。
  it('ignores an in-flight fork prompt suggestion after a new query starts', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    coreMocks.getPromptSuggestionFeatureConfig.mockReturnValue({
      enabled: true,
      mode: 'shared',
      forkEnabled: true,
    });
    coreMocks.capturePromptSuggestionForkSource.mockImplementation(
      (forkConfig) => ({ config: forkConfig, snapshot: {} }),
    );
    let completeSuggestion!: (value: { suggestion: string }) => void;
    coreMocks.tryGeneratePromptSuggestion.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          completeSuggestion = resolve;
        }),
    );
    const onPromptSuggestions = vi.fn();
    const { result } = await renderOrchestrator(config, {
      onPromptSuggestions,
    });
    await result.current.submitQuery('finish the code change');
    await waitFor(() =>
      expect(coreMocks.tryGeneratePromptSuggestion).toHaveBeenCalledOnce(),
    );
    await result.current.submitQuery('make a different change');
    completeSuggestion({ suggestion: 'run the previous tests' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(onPromptSuggestions).not.toHaveBeenCalled();
    expect(
      coreMocks.tryGeneratePromptSuggestion.mock.calls[0]?.[0].signal.aborted,
    ).toBe(true);
  });

  // 【補足】候補生成はバックグラウンド処理なので、ターン完了はその終了を待たないこと（待つと入力可能になるのが遅れる）。
  it('finishes the turn without waiting for a background prompt suggestion', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    let resolveSuggestion!: (value: null) => void;
    coreMocks.tryGeneratePromptSuggestion.mockImplementationOnce(
      () =>
        new Promise<null>((resolve) => {
          resolveSuggestion = resolve;
        }),
    );
    const finishTurn = vi.fn();
    try {
      const { result } = await renderOrchestrator(config, {
        runtimeProjection: { ...NOOP_RUNTIME_PROJECTION, finishTurn },
      });
      await result.current.submitQuery('finish the code change');
      expect(finishTurn).toHaveBeenCalledOnce();
      await waitFor(() =>
        expect(coreMocks.tryGeneratePromptSuggestion).toHaveBeenCalledOnce(),
      );
    } finally {
      resolveSuggestion?.(null);
    }
  });

  // 【補足】設定で無効なら候補を要求しないこと。
  it('does not request prompt suggestions when they are disabled', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const { result } = await renderOrchestrator(config, {
      promptSuggestionEnabled: false,
    });

    await result.current.submitQuery('finish the code change');
    await new Promise((resolve) => setImmediate(resolve));

    expect(coreMocks.tryGeneratePromptSuggestion).not.toHaveBeenCalled();
  });

  // 【補足】生成中に設定が無効化されたら、届いた候補を表示しないこと。
  it('ignores an in-flight prompt suggestion after the setting is disabled', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    let resolveSuggestion:
      | ((value: { suggestion: string }) => void)
      | undefined;
    coreMocks.tryGeneratePromptSuggestion.mockReturnValue(
      new Promise((resolve) => {
        resolveSuggestion = resolve;
      }),
    );
    const onPromptSuggestions = vi.fn();
    const { mergedSettings, result } = await renderOrchestrator(config, {
      onPromptSuggestions,
    });

    await result.current.submitQuery('finish the code change');
    expect(coreMocks.tryGeneratePromptSuggestion).toHaveBeenCalledTimes(1);

    mergedSettings.promptSuggestionEnabled = false;
    resolveSuggestion?.({ suggestion: 'continue with another change' });
    await new Promise((resolve) => setImmediate(resolve));

    expect(onPromptSuggestions).not.toHaveBeenCalled();
  });

  // 【補足】組み込みプラグインが提供する追加指示を、TUI の候補用上書き指示に含めて渡すこと。
  it('passes builtin plugin guidance to the TUI prompt suggestion override', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    builtinPluginMocks.promptSuggestionContributions.mockReturnValue([
      { id: 'example', prompt: '## Example plugin guidance' },
    ]);
    const { result } = await renderOrchestrator(config);

    await result.current.submitQuery('finish the code change');
    await new Promise((resolve) => setImmediate(resolve));

    const suggestionRequest = coreMocks.tryGeneratePromptSuggestion.mock
      .calls[0]?.[0] as { systemPromptOverride?: string } | undefined;
    expect(suggestionRequest?.systemPromptOverride).toContain(
      "You generate optional next-action suggestions for a general local AI agent's TUI",
    );
    expect(suggestionRequest?.systemPromptOverride).toContain(
      '## Example plugin guidance',
    );
  });

  // 【補足】shared モードではプラグイン指示も上書き指示も使わず、legacy モードへ戻したら再び使うこと（モード切替の往復）。
  it('skips plugin contributions and the prompt suggestion override in shared mode, then restores them in legacy mode', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    builtinPluginMocks.promptSuggestionContributions.mockReturnValue([
      { id: 'example', prompt: '## Example plugin guidance' },
    ]);
    coreMocks.getPromptSuggestionFeatureConfig.mockReturnValue({
      enabled: true,
      mode: 'shared',
      forkEnabled: false,
    });
    const { result } = await renderOrchestrator(config);

    await result.current.submitQuery('finish the code change');
    await waitFor(() =>
      expect(coreMocks.tryGeneratePromptSuggestion).toHaveBeenCalledOnce(),
    );

    expect(
      builtinPluginMocks.promptSuggestionContributions,
    ).not.toHaveBeenCalled();
    expect(coreMocks.tryGeneratePromptSuggestion).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ systemPromptOverride: undefined }),
    );

    coreMocks.getPromptSuggestionFeatureConfig.mockReturnValue({
      enabled: true,
      mode: 'legacy',
      forkEnabled: false,
    });
    await result.current.submitQuery('finish another code change');
    await waitFor(() =>
      expect(coreMocks.tryGeneratePromptSuggestion).toHaveBeenCalledTimes(2),
    );

    expect(
      builtinPluginMocks.promptSuggestionContributions,
    ).toHaveBeenCalledOnce();
    expect(coreMocks.tryGeneratePromptSuggestion).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        systemPromptOverride: expect.stringContaining(
          '## Example plugin guidance',
        ),
      }),
    );
  });

  // 【補足】プロンプト候補の機能ゲート（QCS = 設定サービスから配信される有効/無効・モード設定）が
  // 実行中に変わったときの配信規則の検証群。候補が出来上がった後でも、TUI に届ける直前に最新の設定で再確認する。
  describe('prompt suggestion feature gate delivery', () => {
    type FeatureConfig = ReturnType<
      typeof coreMocks.getPromptSuggestionFeatureConfig
    >;

    // 【補足】機能ゲートの購読（subscribe）をモックし、テストから notify() で設定変更イベントを発火できるようにする。
    function mockFeatureGateSubscription() {
      let listener:
        | Parameters<typeof coreMocks.subscribePromptSuggestionFeatureGate>[0]
        | undefined;
      const unsubscribe = vi.fn(() => {
        listener = undefined;
      });
      coreMocks.subscribePromptSuggestionFeatureGate.mockImplementation(
        (onChange) => {
          listener = onChange;
          return unsubscribe;
        },
      );
      return {
        notify: (featureConfig: FeatureConfig) => listener?.(featureConfig),
        unsubscribe,
      };
    }

    // 【補足】候補が既に出来上がった後、TUI に届ける前に設定が変わったら（無効化 / fork のみ / shared へ / shared→legacy）その候補を破棄すること。
    // テストは queueMicrotask で「コア側の処理確定後・TUI 再開前」という狭いタイミングに変更通知を差し込む。
    it.each([
      {
        change: 'disabled',
        configs: [{ enabled: false, mode: 'legacy', forkEnabled: false }],
      },
      {
        change: 'fork only',
        configs: [{ enabled: true, mode: 'legacy', forkEnabled: true }],
      },
      {
        change: 'shared mode',
        configs: [{ enabled: true, mode: 'shared', forkEnabled: false }],
      },
      {
        change: 'shared mode then back to legacy mode',
        configs: [
          { enabled: true, mode: 'shared', forkEnabled: false },
          { enabled: true, mode: 'legacy', forkEnabled: false },
        ],
      },
    ] as const)(
      'aborts an already-resolved prompt suggestion when QCS changes to $change before TUI delivery',
      async ({ configs }) => {
        const { mainRoot } = createDirs();
        const { config } = createConfig({
          directories: [mainRoot],
          targetDir: mainRoot,
        });
        const { notify, unsubscribe } = mockFeatureGateSubscription();
        coreMocks.tryGeneratePromptSuggestion.mockImplementationOnce(() => {
          // The change happens after Core settles but before the TUI resumes.
          // コアの処理が確定した後、TUI が再開する前に変更が発生します。
          const resolved = Promise.resolve({ suggestion: 'run the tests' });
          queueMicrotask(() => {
            for (const featureConfig of configs) {
              coreMocks.getPromptSuggestionFeatureConfig.mockReturnValue(
                featureConfig,
              );
              notify(featureConfig);
            }
          });
          return resolved;
        });
        const onPromptSuggestions = vi.fn();
        const { result } = await renderOrchestrator(config, {
          onPromptSuggestions,
        });

        await result.current.submitQuery('finish the code change');
        await new Promise((resolve) => setImmediate(resolve));

        expect(coreMocks.tryGeneratePromptSuggestion).toHaveBeenCalledOnce();
        expect(
          coreMocks.subscribePromptSuggestionFeatureGate,
        ).toHaveBeenCalledOnce();
        expect(onPromptSuggestions).not.toHaveBeenCalled();
        const { signal } = coreMocks.tryGeneratePromptSuggestion.mock
          .calls[0]![0] as { signal: AbortSignal };
        expect(signal.aborted).toBe(true);
        expect(unsubscribe).toHaveBeenCalledOnce();
      },
    );

    // 【補足】変更通知が来なくても、配信直前に設定を読み直してモードが変わっていれば候補を出さないこと（通知漏れへの保険）。
    it('blocks an already-resolved prompt suggestion when a fresh QCS read changes mode without notification', async () => {
      const { mainRoot } = createDirs();
      const { config } = createConfig({
        directories: [mainRoot],
        targetDir: mainRoot,
      });
      const { unsubscribe } = mockFeatureGateSubscription();
      coreMocks.tryGeneratePromptSuggestion.mockImplementationOnce(() => {
        const resolved = Promise.resolve({ suggestion: 'run the tests' });
        queueMicrotask(() => {
          coreMocks.getPromptSuggestionFeatureConfig.mockReturnValue({
            enabled: true,
            mode: 'shared',
            forkEnabled: false,
          });
        });
        return resolved;
      });
      const onPromptSuggestions = vi.fn();
      const { result } = await renderOrchestrator(config, {
        onPromptSuggestions,
      });

      await result.current.submitQuery('finish the code change');
      await new Promise((resolve) => setImmediate(resolve));

      expect(coreMocks.tryGeneratePromptSuggestion).toHaveBeenCalledOnce();
      expect(
        coreMocks.subscribePromptSuggestionFeatureGate,
      ).toHaveBeenCalledOnce();
      expect(onPromptSuggestions).not.toHaveBeenCalled();
      expect(unsubscribe).toHaveBeenCalledOnce();
    });

    // 【補足】同じモードのまま設定がホット更新されただけなら候補は配信し、コールバック後に購読を解除すること（リスナーの残留防止）。
    it.each(['legacy', 'shared'] as const)(
      'delivers a prompt suggestion after a same-mode QCS hot update in %s mode and unsubscribes after the callback',
      async (mode) => {
        const { mainRoot } = createDirs();
        const { config } = createConfig({
          directories: [mainRoot],
          targetDir: mainRoot,
        });
        coreMocks.getPromptSuggestionFeatureConfig.mockReturnValue({
          enabled: true,
          mode,
          forkEnabled: false,
        });
        const { notify, unsubscribe } = mockFeatureGateSubscription();
        coreMocks.tryGeneratePromptSuggestion.mockImplementationOnce(() => {
          const resolved = Promise.resolve({ suggestion: 'run the tests' });
          queueMicrotask(() => {
            const featureConfig = { enabled: true, mode, forkEnabled: false };
            coreMocks.getPromptSuggestionFeatureConfig.mockReturnValue(
              featureConfig,
            );
            notify(featureConfig);
          });
          return resolved;
        });
        const onPromptSuggestions = vi.fn(() => unsubscribe.mock.calls.length);
        const { result } = await renderOrchestrator(config, {
          onPromptSuggestions,
        });

        await result.current.submitQuery('finish the code change');
        await new Promise((resolve) => setImmediate(resolve));

        expect(coreMocks.tryGeneratePromptSuggestion).toHaveBeenCalledOnce();
        expect(
          coreMocks.subscribePromptSuggestionFeatureGate,
        ).toHaveBeenCalledOnce();
        expect(onPromptSuggestions).toHaveReturnedWith(0);
        expect(onPromptSuggestions).toHaveBeenCalledExactlyOnceWith(
          ['run the tests'],
          expect.any(String),
        );
        const { signal } = coreMocks.tryGeneratePromptSuggestion.mock
          .calls[0]![0] as { signal: AbortSignal };
        expect(signal.aborted).toBe(false);
        expect(unsubscribe).toHaveBeenCalledOnce();
      },
    );

    // 【補足】最初から機能が無効なら、候補生成そのものを行わないこと。
    it.each(['legacy', 'shared'] as const)(
      'does not generate a prompt suggestion when QCS is initially disabled in %s mode',
      async (mode) => {
        const { mainRoot } = createDirs();
        const { config } = createConfig({
          directories: [mainRoot],
          targetDir: mainRoot,
        });
        coreMocks.getPromptSuggestionFeatureConfig.mockReturnValue({
          enabled: false,
          mode,
          forkEnabled: false,
        });
        coreMocks.tryGeneratePromptSuggestion.mockResolvedValue({
          suggestion: 'run the tests',
        });
        const onPromptSuggestions = vi.fn();
        const { result } = await renderOrchestrator(config, {
          onPromptSuggestions,
        });

        await result.current.submitQuery('finish the code change');
        await new Promise((resolve) => setImmediate(resolve));

        expect(coreMocks.tryGeneratePromptSuggestion).not.toHaveBeenCalled();
        expect(
          coreMocks.subscribePromptSuggestionFeatureGate,
        ).not.toHaveBeenCalled();
        expect(
          builtinPluginMocks.promptSuggestionContributions,
        ).not.toHaveBeenCalled();
        expect(onPromptSuggestions).not.toHaveBeenCalled();
      },
    );
  });

  // 【補足】ここから API エラー表示の検証。今回のターンで起きたエラー（クォータ超過 429 など）について、
  // エラーコードに応じた分かりやすい案内文（例: プロバイダーの使用量と上限を確認）を表示すること。
  it.each([
    {
      code: 'insufficient_quota',
      status: 429,
      kind: 'quota_exhausted' as const,
      expected: 'check your provider usage and limits',
    },
    {
      code: undefined,
      status: 503,
      kind: 'server' as const,
      expected: 'temporarily unavailable',
    },
    {
      code: undefined,
      status: 408,
      kind: 'server' as const,
      expected: 'did not respond in time',
    },
  ])(
    'restores the current-turn $status message for $code',
    async ({ code, status, kind, expected }) => {
      const { ModelInferenceError } = await import(
        '../../../../core/src/provider/modelInferenceError.js'
      );
      const failure = new ModelInferenceError('private provider diagnostic', {
        code,
        status,
        kind,
        phase: 'before_output',
      });
      const { mainRoot } = createDirs();
      const { config } = createConfig({
        directories: [mainRoot],
        targetDir: mainRoot,
      });
      vi.mocked(query).mockImplementation(async function* () {
        yield { type: 'request_start' };
        return { reason: 'error', error: failure };
      } as never);
      const addItem = vi.fn();
      const { result } = await renderOrchestrator(config, { addItem });
      await result.current.submitQuery('hello');
      const errors = addItem.mock.calls.filter(
        ([item]) => item.type === MessageType.ERROR,
      );
      expect(errors).toHaveLength(1);
      expect(errors[0][0].text).toContain(expected);
      expect(failure.code).toBe(code);
    },
  );

  // 【補足】モデルカタログに無いモデル（コード 10404）を使った場合、コードとモデル切替の案内を表示すること。
  it('renders the model catalog error with code 10404 and a model switch hint', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    vi.mocked(query).mockImplementationOnce(async function* () {
      yield* [];
      throw new ModelNotAvailableError('Model "missing" is unavailable.');
    } as never);
    const addItem = vi.fn();
    const { result } = await renderOrchestrator(config, { addItem });
    await result.current.submitQuery('hello');

    const text =
      'The selected model is unavailable (10404). Run /model to choose another model.';
    expect(formatApiErrorDisplayMessage).toHaveBeenCalledWith(10404, text);
    expect(addItem).toHaveBeenCalledWith({ type: MessageType.ERROR, text });
  });

  // 【補足】エラーの発生元がプロバイダー（外部 LLM API）かローカルかに応じて、TUI 側の表示文言を境界（host boundary）で選ぶこと。
  // プロバイダーの内部診断メッセージ（Provider diagnostic）をそのまま画面に出さないことも確認する。
  it.each([
    { code: '112', provider: true },
    { code: '140', provider: true },
    { code: 'EXTERNAL_TOKEN_RATE_LIMITED', provider: true },
    { code: undefined, provider: true },
    { code: 'max_output_tokens', provider: false },
    { code: 406, provider: false },
  ])(
    'selects TUI text for Provider/local code $code at the host boundary',
    async ({ code, provider }) => {
      const { ModelInferenceError } = await import(
        '../../../../core/src/provider/modelInferenceError.js'
      );
      const failure = provider
        ? new ModelInferenceError('Provider diagnostic', {
            code: code === undefined ? undefined : String(code),
            kind: 'invalid_request',
            status: 403,
            phase: 'before_output',
          })
        : Object.assign(new Error('Provider diagnostic'), { code });
      const { mainRoot } = createDirs();
      const { config } = createConfig({
        directories: [mainRoot],
        targetDir: mainRoot,
      });
      vi.mocked(query).mockImplementation(async function* () {
        const { createAssistantAPIErrorMessage } = await import(
          '../../../../core/src/protocol/transcript/conversions.js'
        );
        yield createAssistantAPIErrorMessage({
          content: failure.message,
          displayErrorCode: code,
        });
        return { reason: 'error', error: failure };
      } as never);
      const addItem = vi.fn();
      const { result } = await renderOrchestrator(config, { addItem });
      await result.current.submitQuery('hello');
      expect(formatApiErrorDisplayMessage).toHaveBeenCalledWith(
        provider ? undefined : code,
        expect.any(String),
      );
      const errors = addItem.mock.calls.filter(
        ([item]) => item.type === MessageType.ERROR,
      );
      expect(errors).toHaveLength(1);
      expect(errors[0][0].text).not.toContain('Provider diagnostic');
    },
  );

  // 【補足】認証エラー（401 等）を、プロバイダーの種類（自社 qoder / カスタムプロバイダー）に応じた文言で表示すること。
  // カスタムプロバイダーに自社製品向けの案内文を出すと誤誘導になるため、発生元で出し分ける。
  it.each([
    {
      code: '401',
      status: 401,
      providerSource: 'custom-provider',
      expectedCode: undefined,
    },
    {
      code: 'invalid_api_key',
      status: undefined,
      providerSource: 'custom-provider',
      expectedCode: undefined,
    },
    {
      code: '403',
      status: 403,
      providerSource: 'custom-provider',
      expectedCode: undefined,
    },
    { code: '401', status: 401, providerSource: 'qoder', expectedCode: '401' },
  ])(
    'renders current-turn auth error $code (provider=$providerSource)',
    async ({ code, status, providerSource, expectedCode }) => {
      const { ModelInferenceError } = await import(
        '../../../../core/src/provider/modelInferenceError.js'
      );
      const { createAssistantAPIErrorMessage } = await import(
        '../../../../core/src/protocol/transcript/conversions.js'
      );
      const failure = new ModelInferenceError('private provider diagnostic', {
        code,
        status,
        kind: 'auth',
        phase: 'before_output',
      });
      const { mainRoot } = createDirs();
      const { config } = createConfig({
        directories: [mainRoot],
        targetDir: mainRoot,
      });
      vi.mocked(query).mockImplementation(async function* () {
        yield createAssistantAPIErrorMessage({
          content: failure.message,
          displayErrorCode: code,
          modelError: { kind: 'auth', status, providerSource },
        });
        return { reason: 'error', error: failure };
      } as never);
      const addItem = vi.fn();
      const { result } = await renderOrchestrator(config, { addItem });
      await result.current.submitQuery('hello');
      expect(formatApiErrorDisplayMessage).toHaveBeenLastCalledWith(
        expectedCode,
        expect.any(String),
      );
      expect(failure.code).toBe(code);
      const errors = addItem.mock.calls.filter(
        ([item]) => item.type === MessageType.ERROR,
      );
      expect(errors).toHaveLength(1);
      expect(errors[0][0].text).not.toContain('private provider diagnostic');
      if (providerSource === 'custom-provider' && code === '401') {
        // A later failure without source metadata must not use product text.
        // 後続で発生するエラーには発生元のメタデータがないため、製品固有の文言を使わないことを確認します。
        vi.mocked(query).mockImplementation(async function* () {
          yield { type: 'request_start' };
          return { reason: 'error', error: failure };
        } as never);
        await result.current.submitQuery('next turn');
        expect(formatApiErrorDisplayMessage).toHaveBeenLastCalledWith(
          undefined,
          expect.stringContaining('credentials'),
        );
      }
    },
  );

  // 【補足】実行中に起きた HTTP 403 / コード 122 のエラー文言を、発生元プロバイダーの範囲に限定して出し分けること。
  it.each([
    {
      providerSource: 'qoder',
      kind: 'quota_exhausted',
      expected: 'Billing Group',
    },
    {
      providerSource: 'custom-provider',
      kind: 'auth',
      expected: 'permissions',
    },
    {
      providerSource: 'qwen-subscription',
      kind: 'auth',
      expected: 'permissions',
    },
    { providerSource: undefined, kind: 'auth', expected: 'permissions' },
  ] as const)(
    'scopes live HTTP 403/code 122 text to its provider (provider=$providerSource)',
    async ({ providerSource, kind, expected }) => {
      const { ModelInferenceError } = await import(
        '../../../../core/src/provider/modelInferenceError.js'
      );
      const { createAssistantAPIErrorMessage } = await import(
        '../../../../core/src/protocol/transcript/conversions.js'
      );
      const failure = new ModelInferenceError('Provider diagnostic', {
        code: '122',
        status: 403,
        kind,
        phase: 'before_output',
      });
      const { mainRoot } = createDirs();
      const { config } = createConfig({
        directories: [mainRoot],
        targetDir: mainRoot,
      });
      vi.mocked(query).mockImplementation(async function* () {
        yield createAssistantAPIErrorMessage({
          content: failure.message,
          displayErrorCode: failure.code,
          modelError: { kind, status: 403, providerSource },
        });
        return { reason: 'error', error: failure };
      } as never);
      const addItem = vi.fn();
      const { result } = await renderOrchestrator(config, { addItem });
      await result.current.submitQuery('hello');

      expect(addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: MessageType.ERROR,
          text: expect.stringContaining(expected),
        }),
        expect.any(Number),
        true,
      );
    },
  );

  // 【補足】エラー用に内部生成された（synthetic）アシスタントメッセージは、通常の応答として表示しないこと（エラーは別途 1 回だけ表示）。
  it('does not render synthetic API error assistant messages', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const rawApiError =
      'Qoder API error: FORBIDDEN - {"code":"122","message":"{}"}';
    const displayMessage = 'Billing Group Credits exhausted';
    vi.mocked(formatApiErrorDisplayMessage).mockReturnValueOnce(displayMessage);
    vi.mocked(query).mockImplementation(async function* () {
      yield {
        type: 'assistant',
        uuid: 'api-error-message',
        timestamp: '2026-06-27T00:00:00.000Z',
        message: {
          id: 'msg_api_error',
          type: 'message',
          role: 'assistant',
          stop_sequence: null,
          container: null,
          context_management: null,
          model: '<synthetic>',
          content: [{ type: 'text', text: rawApiError }],
          stop_reason: null,
        },
        isApiErrorMessage: true,
      } as Message;
      return {
        reason: 'error',
        error: new Error(rawApiError),
      };
    } as never);
    const runtimeProjection: RuntimeProjectionController = {
      ...NOOP_RUNTIME_PROJECTION,
      handleAssistantMessage: vi.fn(),
    };
    const addItem = vi.fn();
    const { result } = await renderOrchestrator(config, {
      addItem,
      runtimeProjection,
    });

    await result.current.submitQuery('hello');

    expect(runtimeProjection.handleAssistantMessage).not.toHaveBeenCalled();
    expect(addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        text: displayMessage,
      }),
      expect.any(Number),
      true,
    );
    const renderedError = addItem.mock.calls.find(
      ([item]) => item.type === MessageType.ERROR,
    )?.[0];
    expect(renderedError).not.toHaveProperty('excludedFromContext');
    expect(formatApiErrorDisplayMessage).toHaveBeenCalledWith(
      '122',
      expect.any(String),
    );
  });

  // 【補足】出力トークン上限（max output tokens）で途中終了した場合、そこまでの部分テキストは残し、終了エラーを 1 件だけ表示すること。
  it('max output tokens preserves partial text and displays one terminal error', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const displayMessage =
      'The response is incomplete. Split the task and retry.';
    vi.mocked(formatApiErrorDisplayMessage).mockReturnValueOnce(displayMessage);
    vi.mocked(query).mockImplementation(async function* () {
      yield {
        type: 'assistant',
        uuid: 'partial-output',
        timestamp: '2026-10-13T00:00:00.000Z',
        message: {
          id: 'partial-output',
          type: 'message',
          role: 'assistant',
          stop_sequence: null,
          container: null,
          context_management: null,
          model: 'test-model',
          content: [{ type: 'text', text: 'Partial response' }],
          stop_reason: 'max_tokens',
        },
      } as Message;
      yield {
        type: 'assistant',
        uuid: 'max-output-error',
        timestamp: '2026-10-13T00:00:00.000Z',
        message: {
          id: 'max-output-error',
          type: 'message',
          role: 'assistant',
          stop_sequence: null,
          container: null,
          context_management: null,
          model: '<synthetic>',
          content: [{ type: 'text', text: displayMessage }],
          stop_reason: null,
        },
        isApiErrorMessage: true,
        displayErrorCode: 'max_output_tokens',
        errorFallbackMessage: displayMessage,
      } as Message;
      return {
        reason: 'error',
        modelStopReason: 'max_tokens',
        error: Object.assign(new Error(displayMessage), {
          code: 'max_output_tokens',
          error_code: 'max_output_tokens',
        }),
      };
    } as never);
    const runtimeProjection: RuntimeProjectionController = {
      ...NOOP_RUNTIME_PROJECTION,
      handleAssistantMessage: vi.fn(),
    };
    const addItem = vi.fn();
    const { result } = await renderOrchestrator(config, {
      addItem,
      runtimeProjection,
    });
    await result.current.submitQuery('Original prompt');
    expect(
      runtimeProjection.handleAssistantMessage,
    ).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        content: [{ type: 'text', text: 'Partial response' }],
      }),
    );
    expect(
      addItem.mock.calls
        .filter(([item]) => item.type === MessageType.ERROR)
        .map(([item]) => item.text),
    ).toEqual([displayMessage]);
  });

  // 【補足】モデルが回答を拒否（refusal）した場合も、部分テキストは残し、拒否は 1 件のエラー項目として表示すること。
  it('preserves partial text and renders refusal as one error item', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const dynamicMessage = 'Dynamic 406 content-filtered message';
    vi.mocked(formatApiErrorDisplayMessage).mockReturnValueOnce(dynamicMessage);
    vi.mocked(query).mockImplementation(async function* () {
      yield {
        type: 'assistant',
        uuid: 'partial-refusal-message',
        timestamp: '2026-07-20T00:00:00.000Z',
        message: {
          id: 'partial-refusal-message',
          type: 'message',
          role: 'assistant',
          stop_sequence: null,
          container: null,
          context_management: null,
          model: 'test-model',
          content: [{ type: 'text', text: 'Partial response' }],
          stop_reason: 'refusal',
        },
      } as Message;
      yield {
        type: 'assistant',
        uuid: 'content-filtered-message',
        timestamp: '2026-07-20T00:00:00.000Z',
        message: {
          id: 'content-filtered-message',
          type: 'message',
          role: 'assistant',
          stop_sequence: null,
          container: null,
          context_management: null,
          model: '<synthetic>',
          content: [{ type: 'text', text: dynamicMessage }],
          stop_reason: null,
        },
        isApiErrorMessage: true,
        isContentFilteredMessage: true,
        displayErrorCode: 406,
        errorFallbackMessage: 'Session blocked',
      } as Message;
      return {
        reason: 'error',
        modelStopReason: 'refusal',
        error: Object.assign(new Error(dynamicMessage), {
          code: 'MODEL_REFUSAL',
          error_code: 'MODEL_REFUSAL',
          status: 406,
        }),
      };
    } as never);
    const runtimeProjection: RuntimeProjectionController = {
      ...NOOP_RUNTIME_PROJECTION,
      handleAssistantMessage: vi.fn(),
    };
    const addItem = vi.fn();
    const { result } = await renderOrchestrator(config, {
      addItem,
      runtimeProjection,
    });

    await result.current.submitQuery('hello');

    expect(runtimeProjection.handleAssistantMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        stop_reason: 'refusal',
        content: [{ type: 'text', text: 'Partial response' }],
      }),
    );
    expect(addItem).toHaveBeenCalledWith(
      {
        type: MessageType.ERROR,
        text: dynamicMessage,
        excludedFromContext: true,
      },
      expect.any(Number),
      true,
    );
    expect(
      addItem.mock.calls.filter(
        ([item]) =>
          item.type === MessageType.ERROR && item.text === dynamicMessage,
      ),
    ).toHaveLength(1);
  });

  // 【補足】同じツール呼び出しの繰り返しを許可するリスト（allowlist）を、TUI の複数 query 間で同一インスタンスとして使い回すこと。
  // query ごとに作り直すと、「同じ呼び出しの繰り返し」検知が毎回リセットされてしまう。
  it('reuses repeated tool call allowlist across direct TUI queries', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const queryOptions: Array<{
      prompt?: string;
      repeatedToolCallAllowedKeys?: Set<string>;
    }> = [];
    vi.mocked(query).mockImplementation(async function* (options: {
      prompt?: string;
      repeatedToolCallAllowedKeys?: Set<string>;
    }) {
      queryOptions.push(options);
      // Preserve the async-generator query mock shape while satisfying require-yield.
      // クエリのモックを非同期ジェネレーターのまま保ちつつ、require-yield を満たします。
      yield* [];
      return { reason: 'end_turn' };
    } as never);
    vi.mocked(executeUserInput).mockResolvedValue({
      messages: [],
      shouldQuery: false,
    });
    const { result, unmount } = await renderOrchestrator(config);

    await result.current.submitQuery('first prompt');
    await Promise.resolve();
    const firstQueryOptions = queryOptions.filter(
      (options) => options.repeatedToolCallAllowedKeys instanceof Set,
    )[0];
    const firstAllowlist = firstQueryOptions?.repeatedToolCallAllowedKeys;
    expect(firstAllowlist).toBeInstanceOf(Set);
    firstAllowlist!.add('Read:{"file_path":"/tmp/same.txt"}');

    await result.current.submitQuery('second prompt');
    await Promise.resolve();
    const secondQueryOptions = queryOptions.filter(
      (options) => options.repeatedToolCallAllowedKeys instanceof Set,
    )[1];
    const secondAllowlist = secondQueryOptions?.repeatedToolCallAllowedKeys;

    expect(secondAllowlist).toBe(firstAllowlist);
    expect(secondAllowlist!.has('Read:{"file_path":"/tmp/same.txt"}')).toBe(
      true,
    );

    await result.current.replaceMessages(
      [] as Message[],
      config.getSessionId(),
      {
        restoreExistingSession: true,
        transcriptProjectRoot: mainRoot,
      },
    );
    await result.current.submitQuery('third prompt');
    await Promise.resolve();
    const thirdQueryOptions = queryOptions.filter(
      (options) => options.repeatedToolCallAllowedKeys instanceof Set,
    )[2];
    const thirdAllowlist = thirdQueryOptions?.repeatedToolCallAllowedKeys;

    expect(thirdAllowlist).toBe(firstAllowlist);
    expect(thirdAllowlist!.has('Read:{"file_path":"/tmp/same.txt"}')).toBe(
      false,
    );

    unmount();
  });

  // 【補足】テスト名の訳: 「TUI の既定モデルは上書き（modelOverride）として渡さない。1 回限りの effort=%s」。
  // スキル等が effort（推論の深さ）だけを指定した場合、モデルは既定のまま querySelection に effort だけを載せることを確認する。
  it.each([undefined, 'low'] as const)(
    'TUI 默认模型不作为覆盖传递，单次 effort=%s',
    async (effort) => {
      const { mainRoot } = createDirs();
      const { config } = createConfig({
        directories: [mainRoot],
        targetDir: mainRoot,
      });
      vi.mocked(executeUserInput).mockResolvedValueOnce({
        messages: [],
        shouldQuery: true,
        effort,
      });
      const { result, unmount } = await renderOrchestrator(config);
      try {
        await result.current.submitQuery('/skill', { useInputProcessor: true });
        expect(query).toHaveBeenCalledOnce();
        expect(vi.mocked(query).mock.calls[0]![0]).not.toHaveProperty(
          'modelOverride',
        );
        expect(vi.mocked(query).mock.calls[0]![0].querySelection).toEqual(
          effort === undefined
            ? undefined
            : { key: undefined, config: { reasoning: { effort } } },
        );
      } finally {
        unmount();
      }
    },
  );

  // 【補足】テスト名の訳: 「TUI の frontmatter（スキル定義ファイル先頭のメタデータ）で指定したモデルと effort は後で解決する。
  // モデルカタログに無くても、query の前に先回りして止めない」。
  // カタログ未登録のモデル名をここで getModel して弾くと、後から登録されるモデルや query 側の正式な解決処理を妨げるため、
  // querySelection にキーと effort をそのまま渡すことを確認する。
  it('TUI frontmatter 模型与 effort 延后兑换，目录缺失不提前阻断查询', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const getModel = vi
      .mocked(config.getModelProviderManager().getModel)
      .mockResolvedValue(undefined);
    vi.mocked(executeUserInput).mockResolvedValueOnce({
      messages: [],
      shouldQuery: true,
      model: 'not-yet-listed',
      effort: 'low',
    });
    const { result, unmount } = await renderOrchestrator(config);
    try {
      await result.current.submitQuery('/skill', { useInputProcessor: true });
      expect(executeUserInput).toHaveBeenCalledTimes(1);
      expect(query).toHaveBeenCalledTimes(1);
      expect(vi.mocked(query).mock.calls[0]![0]).not.toHaveProperty(
        'modelOverride',
      );
      expect(vi.mocked(query).mock.calls[0]![0]).toMatchObject({
        querySelection: {
          key: 'not-yet-listed',
          config: { reasoning: { effort: 'low' } },
        },
      });
      expect(getModel).not.toHaveBeenCalledWith('not-yet-listed');
    } finally {
      unmount();
    }
  });

  // 【補足】モデル既定のコンテキストウィンドウ（扱える最大トークン数）は Config に残し、query 側のモデル選択時に解決させること。
  it('leaves model-default context windows in Config for query selection', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const { result } = await renderOrchestrator(config);
    await result.current.submitQuery('use the configured context window');
    expect(config.getEffectiveContextWindow).not.toHaveBeenCalled();
    expect(vi.mocked(query).mock.calls[0]?.[0]).not.toHaveProperty(
      'contextWindow',
    );
  });

  // 【補足】resume 後のトークン数は、復元した履歴だけでなく現在のシステムプロンプト・ツール定義・メモリ接頭辞を含めた
  // 「実際に送るリクエスト全体」で数え直すこと。履歴だけで数えると残りコンテキスト量の表示や自動圧縮の判断がずれる。
  it('recounts the complete resumed request with current prompt, tools and memory prefix', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const { result, unmount } = await renderHook(() =>
      useLocalTuiSessionOrchestrator({
        config,
        addItem: vi.fn(),
        focusMachine: null,
        getPreferredEditor: () => undefined,
        onCancelSubmit: vi.fn(),
        initialConversationHistory: undefined,
        runtimeProjectionRef: { current: NOOP_RUNTIME_PROJECTION },
        settings: {
          merged: {
            security: { auth: { selectedType: AuthType.QODER_BROWSER } },
          },
        } as unknown as LoadedSettings,
        version: 'test-version',
      }),
    );
    const summary = {
      type: 'user',
      uuid: 'summary',
      timestamp: '2026-01-01T00:00:00.000Z',
      message: { role: 'user', content: 'resumed compact summary' },
    } as Message;
    const prefix = {
      ...summary,
      uuid: 'prefix',
      message: { blocks: 'startup memory' },
    } as Message;
    result.current.setMessages(() => [summary]);
    vi.mocked(createTurnPromptResolver).mockResolvedValueOnce(
      async () =>
        ({
          blocks: [{ type: 'text', text: 'restored system prompt' }],
        }) as never,
    );
    vi.mocked(buildStartupMemoryPrefix).mockReturnValueOnce([prefix]);
    vi.mocked(countRequestTokens).mockReturnValueOnce({
      tokens: 52003,
      source: 'estimate',
    });
    await result.current.refreshContextTokenCount();
    expect(countRequestTokens).toHaveBeenLastCalledWith(
      expect.objectContaining({
        model: 'test-model',
        messages: [prefix, summary],
        systemPrompt: [{ type: 'text', text: 'restored system prompt' }],
        tools: expect.any(Array),
      }),
    );
    expect(sessionStatsService.setLastPromptTokenCount).toHaveBeenLastCalledWith(
      52003,
    );
    unmount();
  });

  // 【補足】ここから会話圧縮（compact。長くなった履歴を要約に置き換えてトークンを節約する処理）の検証。
  // 手動 / 自動の圧縮後、/btw（本筋を邪魔せず脇で質問する機能）が使う会話スナップショットを「起動時接頭辞 + 要約 + 新しい環境情報」に
  // 更新すること。一方、既に実行中の fork（分岐した会話）が持つスナップショットは書き換えないこと（実行中の処理の前提を壊さない）。
  it.each(['manual', 'auto'] as const)(
    'refreshes the btw snapshot after %s compact without mutating in-flight forks',
    async (trigger) => {
      const { mainRoot } = createDirs();
      const { config } = createConfig({
        directories: [mainRoot],
        targetDir: mainRoot,
      });
      const message = (uuid: string): Message => ({
        type: 'user',
        uuid,
        timestamp: '2026-01-01T00:00:00.000Z',
        message: { role: 'user', content: uuid },
      });
      const prefix = message('startup-prefix');
      const oldHistory = message('old-history');
      const summary = message('compact-summary');
      const recovery = message('recovery-attachment');
      const environment = (workingDirectory: string) =>
        createAttachmentMessage(
          new EnvironmentAttachment({
            type: 'environment',
            snapshot: {
              workingDirectory,
              isWorktree: false,
              isGitRepo: true,
              additionalWorkingDirectories: [],
              platform: 'linux',
              shell: 'bash',
              osVersion: 'test',
              architecture: 'x64',
              nodeVersion: 'test',
            },
          }),
        );
      const sessionContext = (gitStatus: string) =>
        createAttachmentMessage(
          new SessionContextAttachment({
            type: 'session_context',
            context: { gitStatus },
          }),
        );
      const oldContext = [environment('/old'), sessionContext('old branch')];
      const newEnvironment = environment('/new');
      const newSessionContext = sessionContext('new branch');
      const snapshot = {
        model: 'test-model',
        modelResolution: testModelResolution('test-model'),
        systemPrompt: [{ type: 'text', text: 'parent system' }],
        toolSchemas: [{ name: 'Read' }],
        requestPrefixMessages: [prefix],
        forkContextMessages: [oldHistory],
        contextAttachmentMessages: oldContext,
        contextWindow: 200_000,
        lastAssistantUsage: { input_tokens: 157_000 },
      };
      let compressAutomatically: (
        prior: Message[],
        next: Message[],
      ) => Promise<readonly Message[]>;
      vi.mocked(query).mockImplementation(async function* (options: {
        onCacheSafeSnapshot: (value: unknown) => void;
        onCompressionCompleted: typeof compressAutomatically;
      }) {
        options.onCacheSafeSnapshot(snapshot);
        compressAutomatically = options.onCompressionCompleted;
        yield* [];
        return { reason: 'end_turn' };
      } as never);
      const { result, unmount } = await renderHook(() =>
        useLocalTuiSessionOrchestrator({
          config,
          addItem: vi.fn(),
          focusMachine: null,
          getPreferredEditor: () => undefined,
          onCancelSubmit: vi.fn(),
          runtimeProjectionRef: { current: NOOP_RUNTIME_PROJECTION },
          settings: {
            merged: {
              security: { auth: { selectedType: AuthType.QODER_BROWSER } },
            },
          } as LoadedSettings,
          version: 'test-version',
        }),
      );
      await result.current.submitQuery('prime snapshot');
      const accessors = vi
        .mocked(config.registerForkContextAccessors)
        .mock.calls.map(([value]) => value)
        .findLast((value) => value !== undefined)!;
      expect(accessors.getCacheSafeQuerySnapshot!()).toBe(snapshot);
      vi.mocked(applyPostCompact).mockImplementationOnce(
        async (_prior, next, callbacks) => {
          callbacks.replaceMessages([...next]);
          // Even while recovery/persistence is pending, /btw must see the summary.
          // 復旧や永続化の処理中でも、/btw には要約が見える必要があります。
          expect(accessors.getCacheSafeQuerySnapshot!()).toMatchObject({
            forkContextMessages: [prefix, summary, newEnvironment],
            contextAttachmentMessages: [newEnvironment],
            lastAssistantUsage: undefined,
          });
          callbacks.pushAttachments([recovery, newSessionContext]);
          return [...next, recovery, newSessionContext];
        },
      );
      if (trigger === 'manual') {
        coreMocks.compressionPipelineInstances
          .at(-1)!
          .compress.mockResolvedValueOnce({
            newHistory: [summary, newEnvironment],
            info: { compressionStatus: 'compressed' },
          });
        await result.current.runManualCompress();
      } else {
        await compressAutomatically!([oldHistory], [summary, newEnvironment]);
      }
      const refreshed = accessors.getCacheSafeQuerySnapshot!();
      expect(refreshed).toEqual({
        ...snapshot,
        forkContextMessages: [
          prefix,
          summary,
          newEnvironment,
          recovery,
          newSessionContext,
        ],
        contextAttachmentMessages: [newEnvironment, newSessionContext],
        lastAssistantUsage: undefined,
      });
      expect(refreshed).not.toBe(snapshot);
      expect(snapshot.forkContextMessages).toEqual([oldHistory]);
      expect(snapshot.contextAttachmentMessages).toBe(oldContext);
      expect(snapshot.lastAssistantUsage.input_tokens).toBe(157_000);
      unmount();
    },
  );

  // 【補足】TUI の手動圧縮は、親のスナップショット（キャッシュ共有用に保存された過去の状態）ではなく現在の会話コンテキストから組み立てること。
  it('builds TUI manual compact from the current context instead of the parent snapshot', async () => {
    const { mainRoot } = createDirs();
    const { config, modelManager } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    vi.mocked(query).mockImplementation(async function* (options: {
      onCacheSafeSnapshot?: (snapshot: unknown) => void;
    }) {
      options.onCacheSafeSnapshot?.({
        forkContextMessages: [],
        model: 'routed-parent-model',
        toolSchemas: [],
        reasoningEffort: 'low',
        contextWindow: 128_000,
      });
      yield* [];
      return { reason: 'end_turn' };
    } as never);
    const { result } = await renderOrchestrator(config);
    await result.current.submitQuery('prime compact snapshot');

    const select = vi.spyOn(modelManager, 'select');
    select
      .mockResolvedValueOnce(
        testModelResolution('test-model', {
          contextWindow: 128_000,
        }),
      )
      .mockResolvedValue(
        testModelResolution('routed-compact-model', {
          reasoningEffort: 'high',
          contextWindow: 256_000,
        }),
      );
    let resolvedCompactRequest: unknown;
    const pipeline = coreMocks.compressionPipelineInstances.at(-1)!;
    pipeline.compress.mockImplementation(
      async (_history: unknown, options: CompressOptions) => {
        expect(options.modelResolution.model.key).toBe('test-model');
        expect(options.systemPrompt).toEqual([]);
        expect(options.tools).toBeDefined();
        resolvedCompactRequest = await options.resolveCompactSelection!();
        return {
          newHistory: null,
          info: {
            originalTokenCount: 1,
            newTokenCount: 1,
            compressionStatus: 'noop',
          },
        };
      },
    );

    await result.current.runManualCompress();

    expect(select.mock.calls[0]![0]).toMatchObject({
      purpose: 'main',
      parentSelection: undefined,
      overrideSelection: undefined,
    });
    expect(config.getEffectiveContextWindow).not.toHaveBeenCalled();
    expect(modelManager.getModelConfig).not.toHaveBeenCalled();
    expect(select).toHaveBeenCalledWith(
      expect.objectContaining({
        purpose: 'compact',
        parentSelection: expect.objectContaining({
          model: expect.objectContaining({ key: 'test-model' }),
          config: expect.objectContaining({
            context: { contextWindow: 128_000 },
          }),
        }),
      }),
    );
    expect(resolvedCompactRequest).toMatchObject({
      selection: {
        model: { key: 'routed-compact-model' },
        config: {
          reasoning: { effort: 'high' },
          context: { contextWindow: 256_000 },
        },
      },
    });
    expect(pipeline.options.modelProviderManager).toBe(
      config.getModelProviderManager(),
    );
    const compactOptions = pipeline.compress.mock.calls[0]![1];
    for (const key of [
      'model',
      'generation',
      'thinkingBudget',
      'reasoningEffort',
      'contextWindow',
      'resolveCompactRequest',
    ]) {
      expect(compactOptions).not.toHaveProperty(key);
    }
  });

  // 【補足】設定モデルが変わった後は、旧モデル用の親スナップショットを使わないこと（モデルが違うとプロンプトキャッシュも共有できない）。
  it('ignores the parent snapshot after the configured model changes', async () => {
    const { mainRoot } = createDirs();
    const { config, modelManager } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    vi.mocked(query).mockImplementation(async function* (options: {
      onCacheSafeSnapshot?: (snapshot: unknown) => void;
    }) {
      options.onCacheSafeSnapshot?.({
        forkContextMessages: [],
        model: 'routed-parent-model',
        systemPrompt: 'parent system prompt',
        toolSchemas: [],
        thinkingBudget: 512,
        reasoningEffort: 'low',
        contextWindow: 128_000,
      });
      yield* [];
      return { reason: 'end_turn' };
    } as never);
    const { result } = await renderOrchestrator(config);
    await result.current.submitQuery('prime compact snapshot');

    vi.mocked(config.getModel).mockReturnValue('switched-model');
    vi.mocked(config.getModelProviderManager().getModelConfig).mockReturnValue({
      reasoning: { effort: 'high' },
    });
    vi.mocked(config.getEffectiveContextWindow).mockReturnValue(256_000);

    const select = vi.spyOn(modelManager, 'select');
    select.mockImplementation(async (input) => {
      if (input.purpose === 'compact') throw new Error('policy unavailable');
      return testModelResolution(config.getModel(), {
        reasoningEffort: 'high',
        contextWindow: 256_000,
      });
    });
    let resolvedCompactRequest: unknown;
    const pipeline = coreMocks.compressionPipelineInstances.at(-1)!;
    pipeline.compress.mockImplementation(
      async (_history: unknown, options: CompressOptions) => {
        expect(options.modelResolution).toMatchObject({
          model: { key: 'switched-model' },
          config: {
            reasoning: { effort: 'high' },
            context: { contextWindow: 256_000 },
          },
        });
        expect(options.systemPrompt).not.toBe('parent system prompt');
        expect(
          options.modelResolution.config.reasoning?.thinking,
        ).toBeUndefined();
        resolvedCompactRequest = await options.resolveCompactSelection!();
        return {
          newHistory: null,
          info: {
            originalTokenCount: 1,
            newTokenCount: 1,
            compressionStatus: 'noop',
          },
        };
      },
    );

    await result.current.runManualCompress();

    expect(select).toHaveBeenCalledWith(
      expect.objectContaining({
        purpose: 'compact',
        parentSelection: expect.objectContaining({
          model: expect.objectContaining({ key: 'switched-model' }),
          config: {
            reasoning: { effort: 'high' },
            context: { contextWindow: 256_000 },
          },
        }),
      }),
    );
    expect(resolvedCompactRequest).toMatchObject({
      selection: {
        model: { key: 'switched-model' },
        config: {
          reasoning: { effort: 'high' },
          context: { contextWindow: 256_000 },
        },
      },
      source: 'current',
    });
  });

  // 【補足】手動圧縮のモデル振り分け（routing）が失敗したら、現在のコンテキストでの圧縮にフォールバックすること。
  it('falls back to the current context when TUI manual compact routing fails', async () => {
    const { mainRoot } = createDirs();
    const { config, modelManager } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    vi.mocked(query).mockImplementation(async function* (options: {
      onCacheSafeSnapshot?: (snapshot: unknown) => void;
    }) {
      options.onCacheSafeSnapshot?.({
        forkContextMessages: [],
        model: 'routed-parent-model',
        toolSchemas: [],
        reasoningEffort: 'low',
        contextWindow: 128_000,
      });
      yield* [];
      return { reason: 'end_turn' };
    } as never);
    const { result } = await renderOrchestrator(config);
    await result.current.submitQuery('prime compact snapshot');

    const select = vi.spyOn(modelManager, 'select');
    select.mockImplementation(async (input) => {
      if (input.purpose === 'compact') throw new Error('policy unavailable');
      return testModelResolution(config.getModel(), { contextWindow: 128_000 });
    });
    let resolvedCompactRequest: unknown;
    const pipeline = coreMocks.compressionPipelineInstances.at(-1)!;
    pipeline.compress.mockImplementation(
      async (_history: unknown, options: CompressOptions) => {
        expect(options.modelResolution.model.key).toBe('test-model');
        resolvedCompactRequest = await options.resolveCompactSelection!();
        return {
          newHistory: null,
          info: {
            originalTokenCount: 1,
            newTokenCount: 1,
            compressionStatus: 'noop',
          },
        };
      },
    );

    await result.current.runManualCompress();

    expect(select).toHaveBeenCalledTimes(2);
    expect(select).toHaveBeenCalledWith(
      expect.objectContaining({
        purpose: 'compact',
        parentSelection: expect.objectContaining({
          model: expect.objectContaining({ key: 'test-model' }),
          config: expect.objectContaining({
            context: { contextWindow: 128_000 },
          }),
        }),
      }),
    );
    expect(resolvedCompactRequest).toMatchObject({
      selection: {
        model: { key: 'test-model' },
        config: { context: { contextWindow: 128_000 } },
      },
      source: 'current',
    });
  });

  // 【補足】圧縮用モデル選択のアダプター経由でも、prepareParent の 404（モデル未検出）からの回復処理と SDK 向けラベルが保たれること。
  it('preserves prepareParent 404 recovery and SDK labels through the compact selection adapter', async () => {
    const { mainRoot } = createDirs();
    const { config, modelManager } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const manager = config.getModelProviderManager();
    modelManager.select.mockRejectedValueOnce(
      new ModelNotFoundError('Session model unavailable', 404),
    );
    const labels = { taskId: 'compact-policy', subTask: 'recovered-parent' };
    const policy = vi.fn(async () => ({ model: 'recovered-model', labels }));
    Object.assign(config, { getModelPolicy: policy });
    const { result } = await renderOrchestrator(config);
    const pipeline = coreMocks.compressionPipelineInstances.at(-1)!;
    pipeline.compress.mockImplementation(
      async (_history, options: CompressOptions) => {
        expect(options.modelResolution.model.key).toBe('recovered-model');
        const resolved = await options.resolveCompactSelection!();
        expect(resolved.selection).toBe(options.modelResolution);
        expect(resolved.policyLabels).toEqual(labels);
        expect(resolved.source).toBe('sdk-policy');
        return { newHistory: null, info: { compressionStatus: 'noop' } };
      },
    );

    await result.current.runManualCompress();

    expect(policy).toHaveBeenCalledOnce();
    expect(pipeline.options.modelProviderManager).toBe(manager);
  });

  // 【補足】テスト名の訳: 「TUI の手動圧縮が NOOP（何もしない）なら、SDK のモデルポリシーを先回りして呼ばない」。
  // 圧縮不要と判明した時点で、圧縮用モデルの選択（ホストのポリシー問い合わせ）を行わず、'main' 用の選択だけで済むことを確認する。
  it('TUI manual compact 的 NOOP 不提前调用 SDK 策略', async () => {
    const { mainRoot } = createDirs();
    const { config, modelManager } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const { result } = await renderOrchestrator(config);
    const host = vi.fn(async () => {
      // 【補足】エラーメッセージの訳: 「NOOP ではホストを呼ぶべきではない」。呼ばれたらテストを失敗させる見張り役。
      throw new Error('NOOP 不应调用宿主');
    });
    Object.assign(config, { getModelPolicy: host });
    const select = vi.spyOn(modelManager, 'select');
    select.mockImplementation((input) =>
      fixedSelection(config.getModel()).resolve(input),
    );
    const pipeline = coreMocks.compressionPipelineInstances.at(-1)!;
    pipeline.compress.mockResolvedValue({
      newHistory: null,
      info: {
        originalTokenCount: 0,
        newTokenCount: 0,
        compressionStatus: 'noop',
      },
    });
    await result.current.runManualCompress();
    expect(select.mock.calls.map(([input]) => input.purpose)).toEqual(['main']);
    expect(host).not.toHaveBeenCalled();
  });

  // 【補足】手動圧縮のモデル振り分け中にキャンセルされたら、フォールバックせずキャンセルをそのまま再送出すること。
  it('rethrows TUI manual compact routing cancellation', async () => {
    const { mainRoot } = createDirs();
    const { config, modelManager } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const { result } = await renderOrchestrator(config);
    const cancellationError = new Error('Operation cancelled by user');
    const select = vi.spyOn(modelManager, 'select');
    select.mockImplementation(async (input) => {
      if (input.purpose === 'compact') throw cancellationError;
      return fixedSelection(config.getModel()).resolve(input);
    });
    const pipeline = coreMocks.compressionPipelineInstances.at(-1)!;
    pipeline.compress.mockImplementation(
      async (_history: unknown, options: CompressOptions) => {
        await options.resolveCompactSelection!();
        throw new Error('unreachable');
      },
    );

    await expect(result.current.runManualCompress()).rejects.toBe(
      cancellationError,
    );
  });

  // 【補足】ターンごとに requestSetId（そのターン内の LLM リクエスト群を束ねる ID）を 1 つ事前に割り当て、
  // query と課金情報（businessInfo）の両方で同じ値を使うこと。
  it('preallocates one requestSetId shared by the turn query and its business info', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const { result } = await renderOrchestrator(config);

    await result.current.submitQuery('trace this query');

    const queryOptions = vi.mocked(query).mock.calls[0]?.[0] as
      | {
          preallocatedRequestSetId?: string;
          businessInfo?: { id: string };
        }
      | undefined;

    expect(queryOptions?.preallocatedRequestSetId).toEqual(expect.any(String));
    // 计量与请求集锚在同一次 turn 上：businessInfo.id 就是预分配的 requestSetId。
    // 課金計測とリクエストセットは同じターンに紐づく。つまり businessInfo.id は事前に割り当てた requestSetId と同じ値になる。
    expect(queryOptions?.businessInfo?.id).toBe(
      queryOptions?.preallocatedRequestSetId,
    );
  });

  // 【補足】同じセッションを別々の TUI（別プロセス等）で resume した場合でも、ユーザーメッセージの UUID が衝突しないこと。
  // 衝突すると重複排除で片方のメッセージが消えたり、トランスクリプトの親子関係が壊れたりする。
  it('generates distinct user message UUIDs for separate TUI owners of the same resumed session', async () => {
    const { mainRoot } = createDirs();
    const firstConfig = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    }).config;
    const secondConfig = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    }).config;
    const existingMessages = [
      {
        type: 'user',
        uuid: 'user:current-session########2',
        timestamp: '2026-07-16T00:00:00.000Z',
        message: {
          role: 'user',
          content: 'existing prompt',
        },
      },
    ] as Message[];
    const first = await renderOrchestrator(firstConfig);
    const second = await renderOrchestrator(secondConfig);

    await first.result.current.replaceMessages(
      existingMessages,
      'current-session',
      {
        restoreExistingSession: true,
        transcriptProjectRoot: mainRoot,
      },
    );
    await second.result.current.replaceMessages(
      existingMessages,
      'current-session',
      {
        restoreExistingSession: true,
        transcriptProjectRoot: mainRoot,
      },
    );
    const [firstFileHistoryManager, secondFileHistoryManager] =
      coreMocks.fileHistoryManagerInstances.slice(-2);
    await first.result.current.submitQuery('first concurrent prompt');
    await second.result.current.submitQuery('second concurrent prompt');

    const firstUserMessage = vi.mocked(query).mock.calls[0]?.[0]?.userMessage;
    const secondUserMessage = vi.mocked(query).mock.calls[1]?.[0]?.userMessage;

    expect(firstUserMessage?.uuid).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(secondUserMessage?.uuid).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(secondUserMessage?.uuid).not.toBe(firstUserMessage?.uuid);
    expect(firstFileHistoryManager?.makeSnapshot).toHaveBeenCalledWith(
      firstUserMessage?.uuid,
    );
    expect(secondFileHistoryManager?.makeSnapshot).toHaveBeenCalledWith(
      secondUserMessage?.uuid,
    );
  });

  // 【補足】ローカルセッションの入力メタデータ（入力モードなど）が、元のユーザー入力エントリを通じて最後まで引き継がれること。
  it('preserves local session input metadata through the original user input entry', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const { result } = await renderOrchestrator(config);
    await result.current.replaceMessages([], 'current-session', {
      restoreExistingSession: true,
      transcriptProjectRoot: mainRoot,
    });
    const listed = testModelResolution('test-model').model;
    vi.mocked(config.getModelProviderManager().getModel).mockResolvedValue({
      ...listed,
      capabilities: { ...listed.capabilities, vision: true },
    });
    const contentBlocks = [
      { type: 'text' as const, text: 'provided local input' },
    ];
    const userMessage = {
      uuid: 'local-session-original',
      timestamp: '2026-11-02T12:00:00Z',
    };
    vi.mocked(executeUserInput).mockResolvedValueOnce({
      messages: [
        {
          type: 'user',
          uuid: userMessage.uuid,
          message: { role: 'user', content: 'provided local input' },
        } as Message,
      ],
      shouldQuery: true,
    });
    await result.current.submitUserInput('provided local input', {
      contentBlocks,
      userMessage,
      hideFromDisplay: true,
    });
    expect(executeUserInput).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          uuid: userMessage.uuid,
          prompt: contentBlocks,
        }),
      ],
      expect.any(Object),
    );
    expect(vi.mocked(query).mock.calls[0]?.[0]?.userMessage).toEqual(
      expect.objectContaining(userMessage),
    );
    expect(
      coreMocks.fileHistoryManagerInstances.at(-1)?.makeSnapshot,
    ).toHaveBeenCalledWith(userMessage.uuid);
  });

  // 【補足】呼び出し側が指定したユーザーメッセージ UUID を、query とファイル履歴（スナップショットの紐付け先）の両方でそのまま使うこと。
  // 一致しないと、そのメッセージを指定した巻き戻しでファイルを復元できない。
  it('preserves a caller-provided user message UUID across query and file history', async () => {
    const { mainRoot } = createDirs();
    const { config } = createConfig({
      directories: [mainRoot],
      targetDir: mainRoot,
    });
    const { result } = await renderOrchestrator(config);

    await result.current.replaceMessages([], 'current-session', {
      restoreExistingSession: true,
      transcriptProjectRoot: mainRoot,
    });
    await result.current.submitQuery('provided identity', {
      userMessage: {
        uuid: 'provided-user-message-id',
      },
    });

    expect(vi.mocked(query).mock.calls[0]?.[0]?.userMessage?.uuid).toBe(
      'provided-user-message-id',
    );
    expect(
      coreMocks.fileHistoryManagerInstances.at(-1)?.makeSnapshot,
    ).toHaveBeenCalledWith('provided-user-message-id');
  });
});
