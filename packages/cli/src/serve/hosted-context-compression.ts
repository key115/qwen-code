/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { getManagedSessionDiagnostics } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-diagnostics.js';
import { MANAGED_MODEL_STATISTICS_KINDS } from '@qwen-code/qwen-code-core/managed-runtime/managed-model-statistics.js';
import type { Content } from '@google/genai';
import { llmPreparedProviderPin } from '@qwen-code/qwen-code-core/core/llm-chat.js';
import {
  getApiHistoryPromptId,
  markApiHistoryPrompt,
} from '@qwen-code/qwen-code-core/utils/api-history-metadata.js';
import {
  getStartupContextLength,
  markCompressedHistory,
} from '@qwen-code/qwen-code-core/core/environmentContext.js';
import { estimateContentTokens } from '@qwen-code/qwen-code-core/services/tokenEstimation.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { CompressionStatus } from '@qwen-code/qwen-code-core/core/turn.js';
import {
  ChatCompressionService,
  firePostCompact,
  type ChatCompressionCandidate,
} from '@qwen-code/qwen-code-core/services/chatCompressionService.js';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import {
  parseHistoryMaintenance,
  type HistoryMaintenance,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-history-maintenance-record.js';
import {
  publishManagedMessageBody,
  readManagedMessageBody,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-message-chunks.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  createHookOutput,
  HookEventName,
  type HookInput,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import { loadCliConfig, type CliArgs } from '../config/config.js';
import type { HostedModelConfigReader } from './hosted-model-config.js';
import { loadSettings } from '../config/settings.js';
import { getSeparatedHookSettings } from '../config/hook-approvals.js';
import { applyHostedModelPin } from './hosted-harness-model.js';
import type { HostedAgentDefinition } from './hosted-agent-definition.js';
import {
  excludedHostedPrompts,
  filterHostedTurnHistory,
  isExcludedHostedRecord,
  normalizeHostedTurnRecords,
} from './hosted-turn-history.js';
import { buildSessionHistoryFromConversation } from '@qwen-code/qwen-code-core/services/session-api-history.js';
import type { HostedModelSelection } from './hosted-model-selection.js';

// 【補足】このファイルの役割: Managed Session の会話履歴を、HTTP ルート経由の要求で
// 「手動コンテキスト圧縮（/compress 相当）」するオーケストレーター HostedContextCompression を提供する。
// 圧縮は history_maintenance レコードとして権威ストアに記録される永続的な操作で、
// プロセスが途中で落ちても resume() で再開できる。
// 大まかな流れ:
// 1. admit(): 現時点の履歴を切り出し（historyCutSequence）、圧縮要求（履歴・指示・
//    プロバイダー/ポリシーのピン）をリソースとして保存し、phase='admitted' でコミット
// 2. execute(): 一時的な CLI Config を作り、core の ChatCompressionService で要約を生成。
//    候補（candidate）を保存して phase='candidate' → 最終的に chat_compression システム
//    レコードを作り、compaction（置換範囲）付きで phase='settled' をコミット
// - 生成・呼び出し元: packages/cli/src/serve/hosted-harness-session/lifecycle-routes.ts
//   （session.compression を遅延生成し、admit/status/resume を呼ぶ）
// - 圧縮ロジック本体: packages/core/src/services/chatCompressionService.ts

const debugLogger = createDebugLogger('HOSTED_CONTEXT_COMPRESSION');

// 【補足】クライアントが送る圧縮要求。operationId は冪等キー、expectedCompactionRevision は
// 楽観的排他のための「最後の圧縮イベントのシーケンス番号」、modelSelection は任意のモデル指定。
export interface HostedCompressionIntent {
  operationId: string;
  expectedCompactionRevision: number;
  modelSelection?: HostedModelSelection;
}

// 【補足】admit 時に保存する圧縮要求の完全なスナップショット。再開時にこれを読み戻して
// 同じ入力で圧縮をやり直せるようにする。providerPin/policyPin は「保存時と同じ
// LLM プロバイダー設定・圧縮ポリシーか」を再開時に検証するためのダイジェスト。
interface CompressionRequest extends HostedCompressionIntent {
  version: 1;
  historyCutSequence: number;
  providerPin: string;
  policyPin: string;
  instructions: string;
  history: Content[];
  completedToolCallIds: string[];
  historyPromptIds: Array<string | null>;
  contextPrefixLength: number;
}

// 【補足】LLM が生成した圧縮後の履歴候補。保存しておけば、確定前にクラッシュしても
// LLM を再度呼ばずに候補から確定処理を再開できる。
interface PersistedCandidate extends ChatCompressionCandidate {
  promptIds: Array<string | null>;
  contextPrefixLength: number;
}

// 【補足】コンストラクター引数。busy は「Turn 実行中などで圧縮できない」判定、
// hasPendingHooks は未処理フックの有無、fireHook は PreCompact/PostCompact フックの発火関数。
interface CompressionOptions {
  session: ManagedSession;
  cwd: string;
  agentDefinition?: HostedAgentDefinition;
  modelConfig?: HostedModelConfigReader;
  instructions: () => Promise<string>;
  busy: () => boolean;
  hasPendingHooks: () => boolean;
  fireHook?: (
    event: HookEventName,
    operationId: string,
    fields: HookInput,
  ) => Promise<unknown>;
  /** A route-driven compaction is fresh context too: the loop resolver must
   * re-deliver the full guidance on the next fire, not a dangling reminder.
   * （ルート経由の圧縮も新しいコンテキストとして扱う。loop リゾルバーは次回の発火時に、
   * 宙に浮いたリマインダーではなく完全なガイダンスを再配信しなければならない。） */
  onCompactionCommitted?: () => void;
}

// 【補足】HTTP 応答用の圧縮状態。status は内部の phase/run.state を 5 状態に丸めたもの。

export interface HostedCompressionStatus {
  operationId: string;
  status: 'pending' | 'running' | 'recovery_blocked' | 'completed' | 'failed';
  outcome?: 'compressed' | 'noop';
  compactionRevision: number;
  failureCode?: string;
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// 【補足】圧縮要求の受け付け拒否。code（例: session_context_busy,
// compaction_revision_conflict, idempotency_conflict）は lifecycle-routes.ts で
// HTTP エラー応答のコードとして使われる。
export class HostedCompressionRefusal extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export class HostedContextCompression {
  // 【補足】admitting: admit() の準備中フラグ（同時 admit の排除）。
  // running: バックグラウンドで実行中の execute() の Promise（同時実行は 1 つまで）。
  private admitting = false;
  private running?: Promise<void>;

  constructor(private readonly options: CompressionOptions) {}

  // 【補足】受け付け準備中、または未完了の履歴メンテナンス操作が権威ストアにあれば busy。
  get busy(): boolean {
    return (
      this.admitting ||
      !!this.options.session.authority.activeHistoryMaintenance
    );
  }

  // 【補足】現在の圧縮リビジョン = 最後の 'context.compacted' イベントのシーケンス番号（無ければ 0）。
  get revision(): number {
    const authority = this.options.session.authority;
    return (
      authority
        .eventsInSequenceRange(1, authority.committedSequence)
        .findLast((event) => event.kind === 'context.compacted')?.sequence ?? 0
    );
  }

  private record(operationId: string): HistoryMaintenance | undefined {
    const saved = this.options.session.authority.extensionRecord(
      'history_maintenance',
      operationId,
    );
    return saved ? parseHistoryMaintenance(saved.record) : undefined;
  }

  status(operationId: string): HostedCompressionStatus | undefined {
    const record = this.record(operationId);
    if (!record) return undefined;
    return {
      operationId,
      status:
        record.phase === 'settled'
          ? record.outcome === 'failed'
            ? 'failed'
            : 'completed'
          : record.run.state === 'recovery_blocked'
            ? 'recovery_blocked'
            : record.phase === 'admitted'
              ? 'pending'
              : 'running',
      ...(record.outcome === 'compressed' || record.outcome === 'noop'
        ? { outcome: record.outcome }
        : {}),
      compactionRevision:
        record.compactionRevision ?? record.expectedCompactionRevision,
      ...(record.failureCode ? { failureCode: record.failureCode } : {}),
    };
  }

  // 【補足】read/publish はメッセージ本文用のチャンク分割形式（managed-message-chunks）で
  // 大きな JSON を保存/読み出しする。履歴全体を含むため通常のインライン上限を超えうる。
  private async read<T>(ref: ManagedSessionDurableRef): Promise<T> {
    return JSON.parse(
      (
        await readManagedMessageBody(
          (part) => this.options.session.resources.read(part),
          ref,
        )
      ).toString('utf8'),
    ) as T;
  }

  private publish(value: unknown): Promise<ManagedSessionDurableRef> {
    return publishManagedMessageBody(
      this.options.session.resources,
      Buffer.from(JSON.stringify(value)),
    );
  }

  // 【補足】圧縮要求を受け付ける。手順:
  // 1. 同じ operationId の記録があれば、保存済み要求と内容が一致するか確認して
  //    resume() し、現在の状態を返す（冪等なリプレイ）
  // 2. busy またはリビジョン不一致なら拒否
  // 3. committedSequence までのイベントから、確定済み Turn（turn.settled）と
  //    システムレコード・既存の圧縮レコードだけを使って API 履歴を再構築する
  //    （未応答のプロンプトは除外）
  // 4. 一時 Config を作ってプロバイダー/ポリシーのピンを計算し、要求を保存（Config は必ず shutdown）
  // 5. 準備中に Turn が始まっていないか再確認し、phase='admitted' のレコードをコミット
  // 6. resume() でバックグラウンド実行を開始し、状態を返す
  // コミット前の予期しない失敗は context_compression_preparation_failed に変換する。
  async admit(
    intent: HostedCompressionIntent,
  ): Promise<HostedCompressionStatus> {
    const previous = this.record(intent.operationId);
    if (previous) {
      const saved = await this.read<CompressionRequest>(previous.requestRef);
      if (
        saved.expectedCompactionRevision !==
          intent.expectedCompactionRevision ||
        JSON.stringify(saved.modelSelection) !==
          JSON.stringify(intent.modelSelection)
      )
        throw new HostedCompressionRefusal('idempotency_conflict');
      this.resume();
      return this.status(intent.operationId)!;
    }
    if (this.busy || this.options.busy())
      throw new HostedCompressionRefusal('session_context_busy');
    if (this.revision !== intent.expectedCompactionRevision)
      throw new HostedCompressionRefusal('compaction_revision_conflict');
    this.admitting = true;
    let committing = false;
    try {
      const session = this.options.session;
      const historyCutSequence = session.authority.committedSequence;
      const settled = new Set(
        session.authority
          .eventsInSequenceRange(1, historyCutSequence)
          .filter((event) => event.kind === 'turn.settled')
          .map((event) => event.payload['turnId']),
      );
      const projected =
        await session.sink.projectModelRecords(historyCutSequence);
      const unanswered = excludedHostedPrompts(
        session.authority.eventsInSequenceRange(1, historyCutSequence),
        projected,
      );
      const records = normalizeHostedTurnRecords(projected, unanswered);
      const history = buildSessionHistoryFromConversation({
        messages: records.filter(
          (entry) =>
            entry.subtype === 'chat_compression' ||
            ((entry.type === 'system' || settled.has(entry.daemonPromptId)) &&
              !isExcludedHostedRecord(entry, unanswered)),
        ),
      });
      history.apiHistory = filterHostedTurnHistory(
        history.apiHistory,
        unanswered,
      );
      const instructions = await this.options.instructions();
      const config = await this.createConfig(intent, instructions).catch(() => {
        throw new HostedCompressionRefusal(
          'context_compression_configuration_unavailable',
        );
      });
      let requestRef: ManagedSessionDurableRef;
      try {
        requestRef = await this.publish({
          ...intent,
          version: 1,
          historyCutSequence,
          instructions,
          providerPin: llmPreparedProviderPin(
            config.getContentGeneratorConfig(),
          ),
          policyPin: this.policyPin(config),
          history: history.apiHistory,
          historyPromptIds: history.apiHistory.map(
            (entry) => getApiHistoryPromptId(entry) ?? null,
          ),
          contextPrefixLength: getStartupContextLength(history.apiHistory, {
            includeCompressed: true,
          }),
          completedToolCallIds: [...(history.completedToolCallIds ?? [])],
          // 【補足】`satisfies` は値の型を CompressionRequest に適合するか検査するが、
          // 推論された型自体は変えない TypeScript の演算子（キャストの `as` より安全）。
        } satisfies CompressionRequest);
      } finally {
        await config.shutdown({
          shutdownTelemetry: false,
          strictResourceCleanup: true,
        });
      }
      if (this.options.busy())
        throw new HostedCompressionRefusal('session_context_busy');
      // 【補足】診断機能が有効なセッションでは schemaVersion 2（モデル統計の参照を持つ形式）を使う。
      const record: HistoryMaintenance = {
        ...(getManagedSessionDiagnostics(this.options.session.authority)
          ? { schemaVersion: 2 as const, modelStatsRef: null }
          : { schemaVersion: 1 as const }),
        kind: 'context_compression',
        operationId: intent.operationId,
        expectedCompactionRevision: intent.expectedCompactionRevision,
        historyCutSequence,
        requestRef,
        phase: 'admitted',
        attempt: 0,
        candidateRef: null,
        outcome: null,
        failureCode: null,
        compactionRevision: null,
        run: {
          state: 'admitted',
          reason: null,
          definition: null,
          executionCallId: null,
          effectId: null,
          dispatchId: null,
          deliveryId: null,
          execution: null,
          runtime: null,
          delivery: null,
        },
      };
      committing = true;
      await this.commit(record);
      this.resume();
      return this.status(intent.operationId)!;
    } catch (cause) {
      if (!committing && !(cause instanceof HostedCompressionRefusal))
        throw new HostedCompressionRefusal(
          'context_compression_preparation_failed',
        );
      throw cause;
    } finally {
      this.admitting = false;
    }
  }

  // 【補足】未完了の履歴メンテナンス操作があれば、バックグラウンドで execute() を開始する
  // （await しない fire-and-forget）。すでに実行中、または書き込み停止中なら何もしない。
  // 失敗はデバッグログに残すだけで、状態はレコード側（recovery_blocked/failed）で表現される。
  resume(): void {
    if (this.running || this.options.session.authority.writesStopped) return;
    const current = this.options.session.authority.activeHistoryMaintenance;
    if (!current) return;
    this.running = this.execute(current)
      .catch((cause: unknown) => {
        debugLogger.debug('Context compression needs durable recovery', cause);
      })
      .finally(() => {
        this.running = undefined;
      });
  }

  async wait(): Promise<void> {
    await this.running;
  }

  // 【補足】圧縮結果に影響する設定（圧縮設定・圧縮用モデル・高速モデル・構成済みモデル一覧）の
  // ダイジェスト。`Awaited<ReturnType<typeof loadCliConfig>>` は「loadCliConfig が返す
  // Promise の中身の型」を表す型レベルの式。
  private policyPin(config: Awaited<ReturnType<typeof loadCliConfig>>): string {
    return digest({
      compression: config.getChatCompression(),
      compactionModel: config.getCompactionModel(),
      fastModel: config.getFastModel(),
      models: config
        .getAllConfiguredModels()
        .map(({ id, authType, registryBaseUrl }) => ({
          id,
          authType,
          registryBaseUrl,
        })),
    });
  }

  // 【補足】圧縮専用の一時的な CLI Config を作る。安全側の設定:
  // - Workspace 設定・環境ファイルを読まず、ワークスペースを非信頼として扱う（safeMode）
  // - ツール実行は常に拒否（toolInvocationGuard）、LSP/MCP 探索/スキル/チェックポイントは無効
  // - フックは PreCompact/PostCompact のみ、ホスト側の fireHook に委譲する
  // モデルはセッションのモデル設定、または要求の modelSelection / エージェント定義のモデルに固定し、
  // 最後に認証を更新して返す。初期化途中で失敗したら shutdown してから例外を再送出する。
  private async createConfig(
    intent: HostedCompressionIntent,
    instructions: string,
  ) {
    const settings = loadSettings(this.options.cwd, {
      skipLoadEnvironment: true,
      skipWorkspaceSettings: true,
      workspaceTrusted: false,
    });
    const argv = {
      acp: true,
      safeMode: true,
      chatRecording: false,
      sessionIdGenerated: true,
      sessionId:
        this.options.session.authority.sessionHeader.sessionKey.sessionId,
    } as CliArgs;
    const sessionModelConfig = await this.options.modelConfig?.();
    if (
      sessionModelConfig &&
      intent.modelSelection &&
      sessionModelConfig.model !== intent.modelSelection.modelId
    ) {
      throw new Error('Session model configuration conflicts.');
    }
    const config = await loadCliConfig(
      settings.merged,
      argv,
      this.options.cwd,
      undefined,
      getSeparatedHookSettings(settings),
      undefined,
      undefined,
      undefined,
      true,
      {
        toolInvocationGuard: () => ({ allowed: false }),
        lspDisabled: true,
        ...(sessionModelConfig
          ? { modelConfiguration: sessionModelConfig }
          : {}),
      },
    );
    try {
      if (!sessionModelConfig)
        await applyHostedModelPin(
          config,
          intent.modelSelection
            ? { id: intent.modelSelection.modelId }
            : this.options.agentDefinition?.model,
        );
      config.setUserMemory(instructions);
      await config.initialize({
        skipHooks: true,
        skipMcpDiscovery: true,
        skipSkillManager: true,
        skipFileCheckpointing: true,
        lenientToolWarmup: true,
        ...(this.options.fireHook
          ? {
              managedHookDispatcher: {
                hasHooksForEvent: (event) =>
                  event === HookEventName.PreCompact ||
                  event === HookEventName.PostCompact,
                execute: async (event, fields) => {
                  const result = await this.options.fireHook!(
                    event,
                    intent.operationId,
                    fields,
                  );
                  const output = result
                    ? createHookOutput(event, result)
                    : undefined;
                  return {
                    success: true,
                    allOutputs: output ? [output] : [],
                    errors: [],
                    totalDuration: 0,
                    finalOutput: output,
                  };
                },
              },
            }
          : {}),
      });
      config.setUserMemory(instructions);
      const authType = config.getModelsConfig().getCurrentAuthType();
      if (!authType)
        throw new Error('Hosted compression authentication is unavailable.');
      await config.refreshAuth(authType, true);
      return config;
    } catch (cause) {
      await config.shutdown({
        shutdownTelemetry: false,
        strictResourceCleanup: true,
      });
      throw cause;
    }
  }

  // 【補足】コミットの入口。診断機能があれば serialCommit で他の診断用コミットと直列化する。
  private async commit(
    record: HistoryMaintenance,
    compaction?: {
      summaryRef: ManagedSessionDurableRef;
      compactionId: string;
      fromSequence: number;
      toSequence: number;
      replacedMessageIds: string[];
    },
  ): Promise<void> {
    const session = this.options.session;
    const diagnostics = getManagedSessionDiagnostics(session.authority);
    const commit = () => this.commitOwned(record, compaction);
    return diagnostics ? diagnostics.serialCommit(commit) : commit();
  }

  private async commitOwned(
    record: HistoryMaintenance,
    compaction?: {
      summaryRef: ManagedSessionDurableRef;
      compactionId: string;
      fromSequence: number;
      toSequence: number;
      replacedMessageIds: string[];
    },
  ): Promise<void> {
    const session = this.options.session;
    const diagnostics = getManagedSessionDiagnostics(session.authority);
    // 【補足】schemaVersion 2 で、候補生成・確定・復旧ブロックのいずれかに到達した時点で
    // まだモデル統計を保存していなければ、そのスナップショットを保存して参照を付ける。
    if (
      record.schemaVersion === 2 &&
      record.modelStatsRef === null &&
      (record.phase === 'candidate' ||
        record.phase === 'settled' ||
        record.run.state === 'recovery_blocked') &&
      diagnostics
    ) {
      record = {
        ...record,
        modelStatsRef: await diagnostics.publish(
          MANAGED_MODEL_STATISTICS_KINDS.snapshot,
        ),
      };
    }
    const revision =
      session.authority.extensionRecord(
        'history_maintenance',
        record.operationId,
      )?.revision ?? 0;
    // 【補足】commandId は「operationId:次リビジョン」。compaction を渡したときは、
    // 履歴の置換（指定シーケンス範囲のメッセージを要約に差し替える）も同じコミットで行われる。
    // アクターは harness（現在のアクティベーションを添えて、古いプロセスからの書き込みを防ぐ【推測】）。
    await session.authority.commitHistoryMaintenance(
      {
        operation: 'contextCompression',
        commandId: `${record.operationId}:${revision + 1}`,
        sessionKey: session.authority.sessionHeader.sessionKey,
        contentDigest: digest(record),
      },
      { record, ...(compaction ? { compaction } : {}) },
      { class: 'harness', activation: session.activation },
    );
  }

  private async execute(initial: HistoryMaintenance): Promise<void> {
    const diagnostics =
      initial.schemaVersion === 2
        ? getManagedSessionDiagnostics(this.options.session.authority)
        : undefined;
    const run = () => this.executeOwned(initial);
    return diagnostics ? diagnostics.run('compression', run) : run();
  }

  // 【補足】圧縮の実行本体。手順:
  // 1. 保存済み要求を読み、Config を再構築し、ピンが一致するか検証（不一致なら失敗）
  // 2. 履歴にプロンプト ID と既存圧縮の目印を付け直してチャットに設定
  // 3. 候補が保存済みならそれを使い（PostCompact フックだけ発火）、無ければ
  //    phase='generating' をコミットしてから ChatCompressionService.compress() を呼ぶ。
  //    onPreparedCompaction コールバックで候補を保存し phase='candidate' をコミットする
  // 4. 圧縮されなかった場合: NOOP なら outcome='noop'、それ以外は 'failed' で確定して終了
  // 5. 候補から chat_compression システムレコードを作って保存し、置換範囲
  //    （compactedThroughSequence+1 〜 historyCutSequence のメッセージ）とともに settled をコミット
  // 例外時: 候補が保存済みか未処理フックがあれば recovery_blocked（後で再開可能）、
  // そうでなければ failed で確定する。書き込み停止中はそのまま例外を投げる。
  private async executeOwned(initial: HistoryMaintenance): Promise<void> {
    let current = initial;
    let config: Awaited<ReturnType<typeof loadCliConfig>> | undefined;
    // 【補足】中断されることのないダミーのシグナル（圧縮は途中キャンセルしない設計）。
    const signal = new AbortController().signal;
    try {
      const request = await this.read<CompressionRequest>(current.requestRef);
      config = await this.createConfig(request, request.instructions);
      if (
        request.version !== 1 ||
        request.operationId !== current.operationId ||
        request.historyCutSequence !== current.historyCutSequence ||
        request.providerPin !==
          llmPreparedProviderPin(config.getContentGeneratorConfig()) ||
        request.policyPin !== this.policyPin(config)
      )
        throw new Error('Saved compression configuration is unavailable.');
      const chat = config.getLlmClient().getChat();
      request.history.forEach((entry, index) =>
        markApiHistoryPrompt(entry, request.historyPromptIds[index]),
      );
      markCompressedHistory(request.history, request.contextPrefixLength);
      chat.setHistory(request.history, request.completedToolCallIds);
      let candidate: PersistedCandidate;
      if (current.candidateRef) {
        candidate = await this.read<PersistedCandidate>(current.candidateRef);
        await firePostCompact(config, candidate, signal);
      } else {
        current = {
          ...current,
          phase: 'generating',
          attempt: current.attempt + 1,
          run: { ...current.run, state: 'running', reason: null },
          failureCode: null,
        };
        await this.commit(current);
        const result = await new ChatCompressionService().compress(chat, {
          promptId: current.operationId,
          force: true,
          trigger: 'manual',
          config,
          consecutiveFailures: 0,
          originalTokenCount: estimateContentTokens(request.history),
          signal,
          restoreRecentFiles: false,
          onPreparedCompaction: async (prepared) => {
            prepared.info.originalTokenCountIsEstimated = true;
            const candidateRef = await this.publish({
              ...prepared,
              promptIds: prepared.newHistory.map(
                (entry) => getApiHistoryPromptId(entry) ?? null,
              ),
              contextPrefixLength: getStartupContextLength(
                prepared.newHistory,
                { includeCompressed: true },
              ),
            } satisfies PersistedCandidate);
            current = { ...current, phase: 'candidate', candidateRef };
            await this.commit(current);
            current = this.record(current.operationId)!;
          },
        });
        if (
          result.info.compressionStatus !== CompressionStatus.COMPRESSED ||
          !result.newHistory
        ) {
          const noop = result.info.compressionStatus === CompressionStatus.NOOP;
          await this.commit({
            ...current,
            phase: 'settled',
            outcome: noop ? 'noop' : 'failed',
            failureCode: noop ? null : 'context_compression_failed',
            compactionRevision: null,
            run: {
              ...current.run,
              state: noop ? 'settled' : 'failed',
              reason: null,
            },
          });
          return;
        }
        if (!current.candidateRef)
          throw new Error('Compression candidate was not committed.');
        candidate = await this.read<PersistedCandidate>(current.candidateRef);
      }
      const session = this.options.session;
      const uuid = randomUUID();
      const record = {
        ...session.authority.recordEnvelope,
        uuid,
        parentUuid: null,
        sessionId: session.authority.sessionHeader.sessionKey.sessionId,
        timestamp: new Date().toISOString(),
        type: 'system',
        subtype: 'chat_compression',
        systemPayload: {
          info: candidate.info,
          compressedHistory: candidate.newHistory,
          summaryPrefixLength:
            candidate.info.summaryPrefixLength ?? candidate.newHistory.length,
          completedToolCallIds: request.completedToolCallIds,
          promptIds: candidate.promptIds,
          contextPrefixLength: candidate.contextPrefixLength,
        },
      };
      const summaryRef = await this.publish(record);
      await this.commit(
        {
          ...current,
          phase: 'settled',
          outcome: 'compressed',
          failureCode: null,
          compactionRevision: null,
          run: { ...current.run, state: 'settled', reason: null },
        },
        {
          summaryRef,
          compactionId: current.operationId,
          fromSequence: session.authority.compactedThroughSequence + 1,
          toSequence: current.historyCutSequence,
          replacedMessageIds: session.authority
            .eventsInSequenceRange(
              session.authority.compactedThroughSequence + 1,
              current.historyCutSequence,
            )
            .filter((event) => event.kind === 'message.committed')
            .map((event) => event.payload['messageId'] as string),
        },
      );
      this.options.onCompactionCommitted?.();
    } catch (cause) {
      if (this.options.session.authority.writesStopped) throw cause;
      const actual = this.record(current.operationId);
      if (actual?.phase === 'settled') return;
      current = actual ?? current;
      const blocked =
        this.options.hasPendingHooks() || current.candidateRef !== null;
      await this.commit({
        ...current,
        phase: blocked ? current.phase : 'settled',
        outcome: blocked ? null : 'failed',
        failureCode: blocked ? null : 'context_compression_failed',
        compactionRevision: null,
        run: {
          ...current.run,
          state: blocked ? 'recovery_blocked' : 'failed',
          reason: blocked ? 'handler_unavailable' : null,
        },
      });
    } finally {
      await config?.shutdown({
        shutdownTelemetry: false,
        strictResourceCleanup: true,
      });
    }
  }
}
