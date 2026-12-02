// 【補足】このファイルの役割: Java 製 managed-agent-server 向けの ManagedAgentProvider 実装を作る。
// ManagedAgentProvider（managed-agent-provider.ts で定義されたインターフェース）は Web Shell の Managed UI が
// バックエンドに依存せず使う抽象 API で、ここではそれを JavaManagedAgentClient（HTTP クライアント）への
// 委譲で実装し、さらに次の「アダプター層の責務」を担う:
//   - 応答の同一性検査（sessionId / operationId などが要求と一致するか。不一致なら例外でフェイルクローズド）
//   - Java の DTO を UI 側の型へ変換（セッション要約・保留アクション・イベント射影など）
//   - 承認回答のポーリング確定、SSE イベントの購読と再同期
// 主な呼び出し元: packages/web-shell/client/ManagedAgentWebShell.tsx、ManagedStandaloneApp.tsx、main.tsx が
// createJavaManagedAgentProvider() を呼んでプロバイダーを生成する。
import { requireExtensionSnapshot } from './managed-extension-types';
import type { components } from './generated/managed-agent-api';
import {
  isJavaAgentResyncRequired,
  JavaManagedAgentClient,
  type JavaAgentAction,
  type JavaAgentSession,
  type JavaManagedAgentClientOptions,
} from './java-managed-agent-client';
import {
  projectJavaAgentEvent,
  projectJavaAgentItem,
} from './java-managed-agent-event-projector';
import { managedRequestId } from './managed-session-storage';
import { isManagedApprovalMode } from './managed-agent-provider';
import { browserArtifactSave } from './managed-artifact-download';
import type { ManagedArtifactSave } from './managed-tool-result-types';
import type { ManagedMcpManagementSnapshot } from './managed-mcp-management-types';
import { parseManagedPermissionRules } from '@qwen-code/qwen-code-core/managed-runtime/managed-permission-rules.js';
import type {
  ManagedAgentCommandOptions,
  ManagedAgentPendingAction,
  ManagedAgentProvider,
  ManagedAgentRuntimeState,
  ManagedAgentSessionPhase,
  ManagedAgentSessionSummary,
  ManagedTaskCancelOperation,
  ManagedApprovalMode,
  ManagedModelContext,
  ManagedModelSelection,
  ManagedModelPreset,
} from './managed-agent-provider';

export interface JavaManagedAgentProviderOptions
  extends JavaManagedAgentClientOptions {
  agentId?: string;
  /** Include tenant and actor identity; replace this scope/provider when either changes. Token refresh alone can use getHeaders. （テナントと操作者の識別情報を含める。どちらかが変わったらこのスコープ/プロバイダーを作り直すこと。トークン更新だけなら getHeaders で対応できる） */
  productScope?: string;
  enableWorkspaceBinding?: boolean;
  modelPresets?: readonly ManagedModelPreset[];
  /** Acquire a streaming save target during the user gesture, then call openStream. （ユーザー操作（クリック等）の最中にストリーミング保存先を確保し、その後 openStream を呼ぶ） */
  saveArtifact?: ManagedArtifactSave;
}

// 【補足】診断 API の応答が想定スキーマ（schemaVersion 1）かつ要求したセッションのものかを検査する。
// ジェネリクス `T extends {...}` は「少なくともこの 2 フィールドを持つ型」という上限境界（Java の <T extends X> 相当）。
function requireDiagnosticSnapshot<
  T extends { schemaVersion: 1; sessionId: string },
>(snapshot: T, sessionId: string): T {
  if (snapshot?.schemaVersion !== 1 || snapshot.sessionId !== sessionId) {
    throw new Error('Managed diagnostics identity mismatch');
  }
  return snapshot;
}

// 【補足】Awaited<ReturnType<...>> で「respondAction メソッドが返す Promise の中身の型」を取り出している。
type JavaCommandOperation = Awaited<
  ReturnType<JavaManagedAgentClient['respondAction']>
>;

// Waits between reads of an accepted approval answer's operation. The service
// forwards the answer to the Harness right away and retries a failed delivery
// with its own backoff, so a few reads over half a minute see it settle.
//
// 日本語
// 受理された承認回答の operation を読み直す間隔。サービスは回答を即座に Harness へ転送し、
// 配信に失敗したら独自のバックオフで再試行するので、30 秒ほどの間に数回読めば確定が見える。
// 【補足】合計は約 30 秒（250ms〜8s の段階的な待ち）。
const ACTION_RESPONSE_POLL_DELAYS_MS = [
  250, 500, 1_000, 2_000, 2_000, 4_000, 4_000, 8_000, 8_000,
];

/**
 * Follows an accepted approval answer to the end of its operation. `202` only
 * means the answer was admitted: delivery can still fail, for example when the
 * Workspace stops accepting it, and the operation stays `running` while the
 * Session is blocked. Reading the same operation, rather than answering again,
 * keeps the original attempt and its idempotency key (#12867 D6). An answer
 * still unsettled after the polling budget is reported as unconfirmed; the
 * same key replays this operation when the user answers again.
 *
 * 日本語
 * 受理された承認回答を、その operation が終わるまで追跡する。`202` は回答が受け付けられたことを
 * 意味するだけで、配信はまだ失敗し得る（例: Workspace が受け付けを止めた場合）。セッションがブロック
 * されている間 operation は `running` のままになる。再回答せず同じ operation を読み直すことで、
 * 元の試行とその冪等性キー（idempotency key）を保てる（#12867 D6）。ポーリング予算を使い切っても
 * 未確定なら「未確認」として報告する。ユーザーが再度回答すると、同じキーでこの operation が再生される。
 * 【補足】operation の種別（action_response）・sessionId・operationId が一致しない応答は例外にする。
 */
async function settleActionResponse(
  client: JavaManagedAgentClient,
  sessionId: string,
  operation: JavaCommandOperation,
  signal: AbortSignal | undefined,
): Promise<JavaCommandOperation> {
  let current = operation;
  for (const delay of ACTION_RESPONSE_POLL_DELAYS_MS) {
    if (current.status !== 'pending' && current.status !== 'running') {
      return current;
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
    signal?.throwIfAborted();
    const read = await client.queryOperation(
      { sessionId, operationId: current.operationId },
      signal,
    );
    if (read.type !== 'action_response') {
      throw new Error(
        `Managed Agent operation ${read.operationId} is not an approval answer`,
      );
    }
    if (
      (read.sessionId !== undefined && read.sessionId !== sessionId) ||
      !read.operationId ||
      read.operationId !== current.operationId
    ) {
      throw new Error('Managed Agent action response identity mismatch');
    }
    current = read;
  }
  if (current.status !== 'pending' && current.status !== 'running') {
    return current;
  }
  throw new Error(
    `Managed Agent approval answer not confirmed yet (operation ${current.operationId} is ${current.status})`,
  );
}

// 【補足】プロバイダーのファクトリ。ManagedAgentProvider の各メンバー（sideQueries, lifecycle, extensions,
// mcpManagement, diagnostics, tasks, ...）をオブジェクトリテラルで組み立てて返す。
// Workspace バインディングを有効にする場合、localStorage 等の保存領域を利用者ごとに分離するため
// productScope の明示指定が必須（無ければ生成時に例外）。
export function createJavaManagedAgentProvider(
  options: JavaManagedAgentProviderOptions,
): ManagedAgentProvider {
  const client = new JavaManagedAgentClient(options);
  const saveArtifact = options.saveArtifact ?? browserArtifactSave();
  const agentId = options.agentId ?? 'qwen-code';
  if (options.enableWorkspaceBinding && !options.productScope?.trim()) {
    throw new Error('Workspace binding requires an explicit productScope');
  }
  async function createWorkspaceSession(
    request: {
      agentId: string;
      modelId?: string;
      memoryStoreId?: string;
      workspaceId: string;
      cwdRelative: string;
      text?: string;
      input?: import('./managed-agent-provider').ManagedInputBlock[];
      approvalMode?: ManagedApprovalMode;
      planMode?: boolean;
      skills?: import('./managed-agent-provider').ManagedSessionSkill[];
      extensionPins?: import('./managed-extension-types').ManagedExtensionPin[];
      worktree?: { baseRef?: string };
    },
    command: ManagedAgentCommandOptions,
  ) {
    // 【補足】Workspace 上にセッションを作成する内部関数。'auto' 承認モードは作成時には指定できず、
    // 作成後に変更する必要がある。未指定の任意項目は `...(cond ? {} : {key})` のスプレッドでキーごと省く
    // （undefined を送らないため）。初期テキストがあればターンも同時に開始されるので turnId を必須とする。
    const approvalMode = request.approvalMode;
    if (approvalMode === 'auto')
      throw new Error('Select Auto after creating the Managed Session.');
    const result = await client.createSession(
      {
        requestId: managedRequestId(),
        idempotencyKey: command.idempotencyKey,
        agentId: request.agentId,
        ...(request.worktree === undefined
          ? {}
          : { worktree: request.worktree }),
        ...(request.modelId === undefined ? {} : { modelId: request.modelId }),
        ...(request.memoryStoreId === undefined
          ? {}
          : { memoryStoreId: request.memoryStoreId }),
        ...(request.skills?.length ? { skills: request.skills } : {}),
        ...(request.extensionPins === undefined
          ? {}
          : { extensionPins: request.extensionPins }),
        // Without a title the Session list and header fall back to a UUID
        // prefix, unlike the standard shell's prompt-derived title.
        // タイトルが無いとセッション一覧やヘッダーは UUID の先頭部分で代用表示してしまう
        // （標準シェルがプロンプトからタイトルを作るのとは異なる）。そのためプロンプトからタイトルを付ける。
        ...(request.text === undefined
          ? {}
          : { title: titleFor(request.text) }),
        ...(approvalMode === undefined ? {} : { approvalMode }),
        ...(request.planMode === undefined
          ? {}
          : { planMode: request.planMode }),
        input:
          request.input ??
          (request.text === undefined
            ? []
            : [{ type: 'input_text', text: request.text }]),
        metadata: { clientId: command.clientId },
        workspace: {
          workspaceId: request.workspaceId,
          cwdRelative: request.cwdRelative,
        },
      },
      command.signal,
    );
    if (!result.sessionId || (request.text !== undefined && !result.turnId))
      throw new Error(
        'Managed Agent create response is missing admission identity',
      );
    return { sessionId: result.sessionId };
  }
  // 【補足】ここから ManagedAgentProvider の実体。多くのメンバーは client の対応メソッドへそのまま委譲し、
  // 一部は応答の同一性検査（require* 関数）を挟む。
  return {
    sideQueries: {
      context: (sessionId, options) =>
        client.sideQueryContext(sessionId, options.signal),
      create: (sessionId, request, options) =>
        client.createSideQuery(
          sessionId,
          request,
          options.idempotencyKey,
          options.signal,
        ),
      list: (sessionId, options) =>
        client.listSideQueries(
          { sessionId, cursor: options.cursor, limit: options.limit },
          options.signal,
        ),
      get: (sessionId, queryId, options) =>
        client.getSideQuery(sessionId, queryId, options.signal),
      stream: (sessionId, queryId, options) =>
        client.streamSideQuery(
          { sessionId, queryId, afterRevision: options.afterRevision },
          options.signal,
        ),
      cancel: (sessionId, queryId, options) =>
        client.cancelSideQuery(sessionId, queryId, options.signal),
    },
    userMessages: {
      query: (sessionId, options) =>
        client.queryUserMessages(sessionId, options.signal),
      command: (sessionId, command, options) =>
        client.commandUserMessages(
          sessionId,
          command,
          options.idempotencyKey,
          options.signal,
        ),
    },
    lifecycle: {
      submit: (kind, sessionId, command) =>
        client.lifecycleCommand(
          kind,
          {
            sessionId,
            idempotencyKey: command.idempotencyKey,
            requestId: managedRequestId(),
          },
          command.signal,
        ),
      async unarchive(sessionId, command) {
        return toSessionSummary(
          await client.unarchiveSession(
            {
              sessionId,
              idempotencyKey: command.idempotencyKey,
              requestId: managedRequestId(),
            },
            command.signal,
          ),
        );
      },
      async query(sessionId, operationId, request) {
        const operation = await client.queryOperation(
          { sessionId, operationId },
          request.signal,
        );
        if (!['close', 'archive', 'delete'].includes(operation.type))
          throw new Error('Unexpected lifecycle operation type');
        return operation as components['schemas']['WebShellCommandOperation'];
      },
    },
    exportSnapshot: (sessionId, request) =>
      client.exportSnapshot(
        { sessionId, cursor: request.cursor, limit: 100 },
        request.signal,
      ),
    exportConsistency: 'live',
    storageKey: storageKey(options),
    workspaceFiles: {
      query: (request, command) =>
        client.queryWorkspaceFiles(request, command.signal),
      read: (request, command) =>
        client.readWorkspaceFile(request, command.signal),
      upload: (request, data, command) =>
        client.uploadWorkspaceFile(request, data, command.signal),
      queryUpload: (uploadId, command) =>
        client.queryWorkspaceFileUpload(uploadId, command.signal),
    },
    canCancel: true,
    titleSearch: true,
    recovery: {
      query: (sessionId, request) =>
        client.getRecovery(sessionId, request.signal),
      recheck: (sessionId, turnId, request) =>
        client.recheckRecovery(sessionId, turnId, request.signal),
    },
    async queryCancelOperation(sessionId, operationId, request) {
      const operation = await client.queryOperation(
        { sessionId, operationId },
        request.signal,
      );
      if (
        operation.type !== 'cancel' ||
        operation.sessionId !== sessionId ||
        operation.operationId !== operationId
      ) {
        throw new Error('Managed Turn cancellation identity mismatch');
      }
      return operation;
    },
    async renameSession(sessionId, displayName, command) {
      const result = await client.renameSession(
        {
          sessionId,
          title: displayName,
          idempotencyKey: command.idempotencyKey,
        },
        command.signal,
      );
      if (
        result.sessionId !== sessionId ||
        typeof result.title !== 'string' ||
        !result.title.trim()
      ) {
        throw new Error('Managed Agent rename response is invalid');
      }
      return { displayName: result.title };
    },
    skills: {
      list: (sessionId, request) =>
        client.getSessionSkills(sessionId, request.signal),
    },
    mcp: {
      list: (sessionId, request) =>
        client.getSessionMcp(sessionId, request.signal),
    },
    clientFiles: {
      transport: () => client.clientFilesTransport(),
    },
    extensions: {
      storageScope: options.productScope?.trim()
        ? storageKey(options)
        : undefined,
      list: (workspaceId, request) =>
        client.listExtensionPackages(workspaceId, request.signal),
      publish: (workspaceId, extensionId, digest, manifest, archive, request) =>
        client.publishExtensionPackage(
          workspaceId,
          extensionId,
          digest,
          manifest,
          archive,
          request.idempotencyKey,
          request.signal,
        ),
      importPackage: (workspaceId, extensionId, metadata, source, request) =>
        client.importExtensionPackage(
          workspaceId,
          extensionId,
          metadata,
          source,
          request.idempotencyKey,
          request.signal,
        ),
      inspect: (workspaceId, pin, request) =>
        client.inspectExtensionPackage(workspaceId, pin, request.signal),
      previewPackage: (workspaceId, metadata, source, request) =>
        client.previewExtensionPackage(
          workspaceId,
          metadata,
          source,
          request.signal,
        ),
      runtimeSkillCandidates: (sessionId, request) =>
        client.getRuntimeSkillCandidates(sessionId, request.signal),
      runtimeSkillSnapshot: (sessionId, input, request) =>
        client.snapshotRuntimeSkill(sessionId, input, request.signal),
      importRuntimeSkill: (sessionId, input, request) =>
        client.importRuntimeSkill(
          sessionId,
          input,
          request.idempotencyKey,
          request.signal,
        ),
      lookupPackageOperation: (workspaceId, kind, key, request) =>
        client.lookupExtensionPackageOperation(
          workspaceId,
          kind,
          key,
          request.signal,
        ),
      lookupApplyOperation: async (sessionId, key, request) =>
        requireExtensionSnapshot(
          await client.lookupExtensionApplyOperation(
            sessionId,
            key,
            request.signal,
          ),
          sessionId,
        ),
      settings: (workspaceId, extensionId, request) =>
        client.getExtensionSettings(workspaceId, extensionId, request.signal),
      saveSettings: (workspaceId, extensionId, revision, values, request) =>
        client.saveExtensionSettings(
          workspaceId,
          extensionId,
          revision,
          values,
          request.idempotencyKey,
          request.signal,
        ),
      query: async (sessionId, request) =>
        requireExtensionSnapshot(
          await client.queryExtensionConfiguration(
            sessionId,
            undefined,
            request.signal,
          ),
          sessionId,
        ),
      apply: async (sessionId, selection, request) =>
        requireExtensionSnapshot(
          await client.applyExtensionConfiguration(
            sessionId,
            selection,
            request.idempotencyKey,
            request.signal,
          ),
          sessionId,
        ),
      operation: async (sessionId, operationId, request) =>
        requireExtensionSnapshot(
          await client.queryExtensionConfiguration(
            sessionId,
            operationId,
            request.signal,
          ),
          sessionId,
        ),
      resume: async (sessionId, operationId, recoverPrevious, request) =>
        requireExtensionSnapshot(
          await client.resumeExtensionConfiguration(
            sessionId,
            operationId,
            recoverPrevious,
            request.signal,
          ),
          sessionId,
        ),
      package: (workspaceId, pin, request) =>
        client.getExtensionPackage(workspaceId, pin, request.signal),
    },
    // 【補足】MCP サーバー管理。submit では応答の operation が送ったコマンド（action/serverId）と一致し、
    // revision が expectedRevision + 1 になっていること（楽観的ロックで 1 つだけ進んだこと）を検査する。
    mcpManagement: {
      storageScope: options.productScope?.trim()
        ? storageKey(options)
        : undefined,
      async query(sessionId, request) {
        return requireMcpManagementSnapshot(
          await client.queryMcpManagement(
            { sessionId, requestId: managedRequestId() },
            request.signal,
          ),
          sessionId,
        );
      },
      async submit(sessionId, command, request) {
        const snapshot = requireMcpManagementSnapshot(
          await client.submitMcpManagement(
            {
              ...command,
              sessionId,
              requestId: request.requestId,
              idempotencyKey: request.idempotencyKey,
            },
            request.signal,
          ),
          sessionId,
        );
        if (
          !snapshot.operation ||
          snapshot.operation.action !== command.action ||
          snapshot.operation.serverId !== command.serverId ||
          snapshot.operation.revision !== command.expectedRevision + 1
        )
          throw new Error('Managed MCP operation identity mismatch');
        return snapshot;
      },
      async operation(sessionId, operationId, request) {
        const snapshot = requireMcpManagementSnapshot(
          await client.getMcpManagementOperation(
            { sessionId, operationId, requestId: managedRequestId() },
            request.signal,
          ),
          sessionId,
        );
        if (snapshot.operation?.operationId !== operationId)
          throw new Error('Managed MCP operation identity mismatch');
        return snapshot;
      },
    },
    diagnostics: {
      async getActivityStatistics(sessionId, request) {
        return requireDiagnosticSnapshot(
          await client.getActivityStatistics(sessionId, request.signal),
          sessionId,
        );
      },
      async listActivity(sessionId, request) {
        return requireDiagnosticSnapshot(
          await client.listActivity(
            {
              sessionId,
              kind: request.kind,
              cursor: request.cursor,
              limit: request.limit,
            },
            request.signal,
          ),
          sessionId,
        );
      },
      async getContextUsage(sessionId, request) {
        return requireDiagnosticSnapshot(
          await client.getDiagnosticContextUsage(sessionId, request.signal),
          sessionId,
        );
      },
      async getStatistics(sessionId, request) {
        return requireDiagnosticSnapshot(
          await client.getDiagnosticStatistics(sessionId, request.signal),
          sessionId,
        );
      },
      async getResources(sessionId, request) {
        return requireDiagnosticSnapshot(
          await client.getDiagnosticResources(sessionId, request.signal),
          sessionId,
        );
      },
      async listAgentTrace(sessionId, request) {
        return requireDiagnosticSnapshot(
          await client.listDiagnosticAgentTrace(
            { sessionId, cursor: request.cursor, limit: request.limit },
            request.signal,
          ),
          sessionId,
        );
      },
    },
    tasks: {
      list: (sessionId, request) =>
        client.listTasks(
          { sessionId, cursor: request.cursor, limit: request.limit },
          request.signal,
        ),
      async get(sessionId, taskId, request) {
        const task = await client.getTask(
          { sessionId, taskId },
          request.signal,
        );
        if (task.sessionId !== sessionId || task.taskId !== taskId)
          throw new Error('Task identity mismatch');
        return task;
      },
      listEvents: (sessionId, taskId, request) =>
        client.listTaskEvents(
          { sessionId, taskId, after: request.after, limit: request.limit },
          request.signal,
        ),
      cancel: {
        async submit(sessionId, taskId, command) {
          return requireTaskCancelOperation(
            await client.cancelTask(
              {
                sessionId,
                taskId,
                idempotencyKey: command.idempotencyKey,
                requestId: managedRequestId(),
              },
              command.signal,
            ),
            sessionId,
            taskId,
          );
        },
        async query(sessionId, taskId, operationId, request) {
          const operation = requireTaskCancelOperation(
            await client.queryOperation(
              { sessionId, operationId },
              request.signal,
            ),
            sessionId,
            taskId,
          );
          if (operation.operationId !== operationId)
            throw new Error('Task cancel operation identity mismatch');
          return operation;
        },
      },
    },
    // 【補足】承認モード（ツール実行時に毎回確認するか等）の取得・変更。サーバー応答の各フィールドを
    // 実行時に型検査し、不正なら例外にする。変更時は revision が期待値より進んでいること、
    // replayed（冪等キーによる再生か）が boolean であることを確認する。
    // 権限ルール（allow/ask/deny）は core の parseManagedPermissionRules で検証・正規化する。
    approvalChange: {
      async queryOptions(sessionId, request) {
        const result = await client.getSessionApproval(
          sessionId,
          request.signal,
        );
        if (
          !isManagedApprovalMode(result.approvalMode) ||
          !Number.isSafeInteger(result.approvalRevision) ||
          result.approvalRevision < 0 ||
          typeof result.supported !== 'boolean' ||
          !Array.isArray(result.availableApprovalModes) ||
          !result.availableApprovalModes.every(isManagedApprovalMode) ||
          !result.availableApprovalModes.includes(result.approvalMode) ||
          (result.permissionRulesSupported !== undefined &&
            typeof result.permissionRulesSupported !== 'boolean')
        )
          throw new Error('Invalid Session approval options');
        return {
          approvalMode: result.approvalMode,
          approvalRevision: result.approvalRevision,
          availableApprovalModes: result.availableApprovalModes,
          supported: result.supported,
          ...(result.permissionRulesSupported === true
            ? { permissionRulesSupported: true }
            : {}),
          ...(result.permissionRules === undefined
            ? {}
            : {
                permissionRules: parseManagedPermissionRules(
                  result.permissionRules,
                ),
              }),
          ...(result.liveSupported === true ? { liveSupported: true } : {}),
          ...(typeof result.planMode === 'boolean'
            ? { planMode: result.planMode }
            : {}),
          ...(typeof result.planModeSupported === 'boolean'
            ? { planModeSupported: result.planModeSupported }
            : {}),
        };
      },
      async submit(sessionId, request, command) {
        const { permissionRules, ...selection } = request;
        const result = await client.changeApproval(
          {
            ...selection,
            ...(permissionRules === undefined
              ? {}
              : {
                  permissionRules: {
                    allow: [...permissionRules.allow],
                    ask: [...permissionRules.ask],
                    deny: [...permissionRules.deny],
                  },
                }),
            sessionId,
            idempotencyKey: command.idempotencyKey,
            requestId: command.requestId,
          },
          command.signal,
        );
        if (
          result.sessionId !== sessionId ||
          result.approvalMode !== request.approvalMode ||
          !Number.isSafeInteger(result.approvalRevision) ||
          result.approvalRevision <= request.expectedRevision ||
          typeof result.replayed !== 'boolean'
        )
          throw new Error('Approval change identity mismatch');
        return {
          sessionId: result.sessionId,
          approvalMode: result.approvalMode,
          approvalRevision: result.approvalRevision,
          replayed: result.replayed,
          ...(result.permissionRules === undefined
            ? {}
            : {
                permissionRules: parseManagedPermissionRules(
                  result.permissionRules,
                ),
              }),
          ...(typeof result.planMode === 'boolean'
            ? { planMode: result.planMode }
            : {}),
        };
      },
    },
    // 【補足】セッションで使う LLM モデルの一覧取得と切り替え。モデル ID の重複や空ラベルは不正として拒否する。
    modelChange: {
      async queryOptions(sessionId, request) {
        const result = await client.getSessionModels(sessionId, request.signal);
        const selection = modelSelection(result.modelSelection);
        if (
          !selection ||
          typeof result.supported !== 'boolean' ||
          !Array.isArray(result.models) ||
          result.models.some(
            (item) =>
              !modelId(item.modelId) ||
              typeof item.label !== 'string' ||
              !item.label.trim(),
          ) ||
          new Set(result.models.map((item) => item.modelId)).size !==
            result.models.length
        )
          throw new Error('Invalid Session model options');
        return {
          supported: result.supported,
          modelSelection: selection,
          models: result.models.map(({ modelId, label }) => ({
            modelId,
            label,
          })),
        };
      },
      async submit(sessionId, request, command) {
        const result = await client.changeModel(
          {
            ...request,
            sessionId,
            idempotencyKey: command.idempotencyKey,
            requestId: managedRequestId(),
          },
          command.signal,
        );
        const selection = modelSelection(result.modelSelection);
        if (
          result.sessionId !== sessionId ||
          !selection ||
          selection.modelId !== request.modelId ||
          selection.revision <= request.expectedRevision ||
          typeof result.replayed !== 'boolean'
        )
          throw new Error('Model change identity mismatch');
        return {
          sessionId,
          modelSelection: selection,
          replayed: result.replayed,
        };
      },
    },
    contextCompression: {
      async submit(sessionId, request, command) {
        return requireContextCompressionOperation(
          await client.compressContext(
            {
              ...request,
              sessionId,
              idempotencyKey: command.idempotencyKey,
              requestId: managedRequestId(),
            },
            command.signal,
          ),
          sessionId,
        );
      },
      async query(sessionId, operationId, request) {
        const operation = requireContextCompressionOperation(
          await client.queryOperation(
            { sessionId, operationId },
            request.signal,
          ),
          sessionId,
        );
        if (operation.operationId !== operationId)
          throw new Error('Context compression operation identity mismatch');
        return operation;
      },
    },
    // 【補足】保留アクション（権限確認・質問）の取得と回答。
    //   listPending: カーソルページングで全件取得（同じカーソルが繰り返されたら無限ループ防止で例外）、
    //     toPendingAction で UI 型に変換し、"sessionId:actionId" で重複除去する。
    //   respond: 送信 → 受理（onAccepted 通知）→ settleActionResponse でポーリング確定（onSettlement 通知）。
    //     最終的に失敗系ステータスなら code 付きの例外を投げる。
    actions: {
      async listPending(sessionId, request) {
        const actions: ManagedAgentPendingAction[] = [];
        const cursors = new Set<string>();
        let cursor: string | undefined;
        do {
          const page = await client.queryActions(
            {
              sessionId,
              limit: 20,
              ...(cursor ? { cursor } : {}),
              ...(request.includeChildren ? { includeChildren: true } : {}),
            },
            request.signal,
          );
          actions.push(...page.data.flatMap(toPendingAction));
          cursor = page.hasMore ? (page.nextCursor ?? undefined) : undefined;
          if (cursor && cursors.has(cursor))
            throw new Error('Action cursor repeated');
          if (cursor) cursors.add(cursor);
        } while (cursor && !request.signal?.aborted);
        return [
          ...new Map(
            actions.map((action) => [
              `${action.sessionId}:${action.actionId}`,
              action,
            ]),
          ).values(),
        ];
      },
      async respond(action, response, command) {
        // 【補足】権限アクションには optionId 文字列、質問アクションには回答オブジェクトが渡るはず。
        // その対応が崩れていたら送信前に拒否する。
        if ((action.kind === 'question') !== (typeof response !== 'string')) {
          throw new Error('Action response kind does not match the request');
        }
        const accepted = await client.respondAction(
          {
            requestId: managedRequestId(),
            idempotencyKey: command.idempotencyKey,
            sessionId: action.sessionId,
            actionId: action.actionId,
            response: {
              inputRevision: action.inputRevision,
              policyRevision: action.policyRevision,
              ...(typeof response === 'string'
                ? { kind: 'permission' as const, optionId: response }
                : response),
            },
          },
          command.signal,
        );
        if (
          (accepted.sessionId !== undefined &&
            accepted.sessionId !== action.sessionId) ||
          (accepted.type !== undefined &&
            accepted.type !== 'action_response') ||
          !accepted.operationId
        ) {
          throw new Error('Managed Agent action response identity mismatch');
        }
        command.onAccepted?.({
          ...accepted,
          sessionId: accepted.sessionId ?? action.sessionId,
        });
        const result = await settleActionResponse(
          client,
          action.sessionId,
          accepted,
          command.signal,
        );
        command.onSettlement?.({
          ...result,
          sessionId: result.sessionId ?? action.sessionId,
        });
        // A cancelled or recovery-blocked operation did not apply the answer,
        // so the card must stay rather than hide as if it had. The failure
        // code rides the error so the hook can tell an ended Action (no
        // retry can succeed) from a delivery failure worth retrying.
        //
        // 日本語
        // cancelled や recovery_blocked の operation は回答を適用していないので、適用されたかのように
        // カードを隠さず残す必要がある。失敗コードをエラーに載せ、フック側が「終了したアクション
        // （再試行しても成功しない）」と「再試行の価値がある配信失敗」を区別できるようにする。
        // 【補足】Object.assign で Error オブジェクトに code プロパティを後付けしている。
        if (
          result.status === 'failed' ||
          result.status === 'cancelled' ||
          result.status === 'recovery_blocked'
        ) {
          throw Object.assign(
            new Error(
              `Managed Agent approval answer ${result.status} (${result.failureCode ?? 'unknown'})`,
            ),
            { code: result.failureCode ?? 'unknown' },
          );
        }
      },
    },
    toolDetails: {
      get: (sessionId, itemId, request) =>
        client.getToolDetails(sessionId, itemId, request.signal),
    },
    terminal: {
      ticket: (sessionId, terminalId, request) =>
        client.terminalTicket(sessionId, terminalId, request.signal),
      webSocketUrl: (sessionId, terminalId) =>
        client.terminalWebSocketUrl(sessionId, terminalId),
    },
    toolResults: {
      canDownload: saveArtifact !== undefined,
      getResult: (sessionId, itemId, request) =>
        client.getToolResult(sessionId, itemId, request.signal),
      listArtifacts: (sessionId, request) =>
        client.listArtifacts(
          { sessionId, cursor: request.cursor, limit: request.limit },
          request.signal,
        ),
      getArtifact: (sessionId, artifactId, request) =>
        client.getArtifact(sessionId, artifactId, request.signal),
      readRange: (artifact, offset, length, request) =>
        client.readArtifactRange(artifact, offset, length, request.signal),
      async downloadArtifact(artifact, request) {
        if (!saveArtifact) {
          throw new Error('This host does not support streaming downloads');
        }
        await saveArtifact(artifact, {
          signal: request.signal,
          openStream: () => client.openArtifactStream(artifact, request.signal),
        });
      },
    },
    workspaceArtifacts: {
      listArtifacts: (workspaceId, request) =>
        client.listWorkspaceArtifacts(
          { workspaceId, cursor: request.cursor, limit: request.limit },
          request.signal,
        ),
    },
    // 【補足】Workspace バインディングが有効なときだけ workspaceBinding / sessionWorktrees メンバーを追加する
    // （条件付きスプレッド）。UI はメンバーの有無で機能の表示を切り替える。
    ...(options.enableWorkspaceBinding
      ? {
          workspaceBinding: {
            agentId,
            modelPresets: options.modelPresets,
            registration: {
              listNodes: (request) => client.listRuntimeNodes(request.signal),
              async checkDirectory(request, options) {
                const checked = await client.checkWorkspaceDirectory(
                  request,
                  options.signal,
                );
                if (checked.nodeId !== request.nodeId)
                  throw new Error('Workspace directory identity mismatch');
                return checked;
              },
              async create(request, command) {
                const operation = await client.registerWorkspace(
                  {
                    ...request,
                    idempotencyKey: command.idempotencyKey,
                    requestId: managedRequestId(),
                  },
                  command.signal,
                );
                if (
                  operation.type !== 'workspace_create' ||
                  !operation.operationId
                )
                  throw new Error('Workspace operation identity mismatch');
                return operation;
              },
              async query(operationId, request) {
                const operation = await client.getWorkspaceOperation(
                  operationId,
                  request.signal,
                );
                if (
                  operation.type !== 'workspace_create' ||
                  operation.operationId !== operationId
                )
                  throw new Error('Workspace operation identity mismatch');
                return operation;
              },
            },
            async list(request) {
              const page = await client.listWorkspaces(
                { cursor: request.cursor, limit: request.limit },
                request.signal,
              );
              return {
                data: page.data,
                defaultWorkspace: page.defaultWorkspace,
                nextCursor: page.nextCursor ?? undefined,
                supported: page.capabilities?.workspaceBinding === true,
                canCreateWorkspace:
                  page.capabilities?.workspaceCreation === true,
                canSelectDirectory:
                  page.capabilities?.workspaceDirectorySelection === true,
                canImportLocalDirectory:
                  page.capabilities?.localDirectoryImport === true,
                supportsApprovalModeSelection:
                  page.capabilities?.approvalModeSelection === true,
                artifactLibrary:
                  page.capabilities?.workspaceArtifactLibrary === true,
              };
            },
            async get(workspaceId, request) {
              return client.getWorkspace(workspaceId, request.signal);
            },
            createWorkspace: (request, command) =>
              client.createWorkspace(
                { ...request, idempotencyKey: command.idempotencyKey },
                command.signal,
              ),
            directories: (request, command) =>
              client.workspaceDirectories(request, command.signal),
            getSessionOptions: (agentId, request) =>
              client.getSessionOptions(agentId, request.signal),
            createEmpty: (
              {
                agentId,
                modelId,
                memoryStoreId,
                workspaceId,
                cwdRelative,
                approvalMode,
                planMode,
                skills,
                extensionPins,
                worktree,
              },
              command,
            ) =>
              createWorkspaceSession(
                {
                  agentId,
                  modelId,
                  memoryStoreId,
                  workspaceId,
                  cwdRelative,
                  approvalMode,
                  planMode,
                  skills,
                  extensionPins,
                  worktree,
                },
                command,
              ),
            createSession: createWorkspaceSession,
          },
          sessionWorktrees: {
            options: (request, options) =>
              client.worktreeOptions(request, options.signal),
            list: (workspaceId, options) =>
              client.listSessionWorktrees(workspaceId, options.signal),
            inspect: (workspaceId, worktreeId, options) =>
              client.inspectSessionWorktree(
                workspaceId,
                worktreeId,
                options.signal,
              ),
            cleanup: (workspaceId, worktreeId, options) =>
              client.cleanupSessionWorktree(
                {
                  workspaceId,
                  worktreeId,
                  idempotencyKey: options.idempotencyKey,
                },
                options.signal,
              ),
          },
        }
      : {}),
    async listSessions(request) {
      const page = await client.listSessions(
        {
          cursor: request.cursor,
          limit: request.limit,
          archiveState: request.archiveState,
          titleQuery: request.titleQuery,
        },
        request.signal,
      );
      return {
        sessions: page.data.map(toSessionSummary),
        nextCursor: page.nextCursor ?? undefined,
      };
    },
    async getSession(sessionId, request) {
      return toSessionSummary(
        await client.getSession(sessionId, request.signal),
      );
    },
    // 【補足】トランスクリプト取得。永続アイテム（items）から再構成したイベントと、
    // まだアイテムに畳み込まれていない末尾イベント（events）を合わせ、sequence（id）順に並べて返す。
    // coveredSequence はこのスナップショットがどこまでのイベントを含むかを示し、SSE 再接続の起点になる。
    async getTranscript(sessionId, request) {
      const transcript = await client.getTranscript(
        {
          sessionId,
          cursor: request.before,
          limit: request.limit,
        },
        request.signal,
      );
      if (
        !Number.isSafeInteger(transcript.coveredSequence) ||
        transcript.coveredSequence < 0
      ) {
        throw new Error('Invalid message transcript coverage.');
      }
      const itemEvents = transcript.items.flatMap(projectJavaAgentItem);
      const tailEvents = transcript.events.flatMap((event) => {
        const projected = projectJavaAgentEvent(event);
        return projected ? [projected] : [];
      });
      return {
        events: [...itemEvents, ...tailEvents].sort(
          (left, right) => left.id - right.id,
        ),
        olderCursor: transcript.olderCursor ?? undefined,
        lastEventId: transcript.coveredSequence,
        history: 'items',
      };
    },
    // 【補足】Workspace に紐付かない通常セッションの作成。最初のプロンプトでターンも開始されるので turnId を必須とする。
    // idempotencyKey により、ネットワーク再送で同じセッションが二重作成されるのを防ぐ。
    async createSession(request, command) {
      const result = await client.createSession(
        {
          requestId: managedRequestId(),
          idempotencyKey: command.idempotencyKey,
          agentId,
          title: titleFor(request.text),
          ...(request.memoryStoreId === undefined
            ? {}
            : { memoryStoreId: request.memoryStoreId }),
          input: request.input ?? [{ type: 'input_text', text: request.text }],
          metadata: { clientId: command.clientId },
        },
        command.signal,
      );
      if (!result.turnId) {
        throw new Error('Managed Agent create response is missing turnId');
      }
      return { sessionId: result.sessionId, turnId: result.turnId };
    },
    // 【補足】既存セッションへのプロンプト送信。応答の turnId / operationId は chat-controller.ts が
    // settlement イベントとの照合に使うため、欠けていれば例外にする。
    async submitPrompt(sessionId, request, command) {
      const result = await client.submitTurn(
        {
          requestId: managedRequestId(),
          idempotencyKey: command.idempotencyKey,
          sessionId,
          input: request.input ?? [{ type: 'input_text', text: request.text }],
          metadata: { clientId: command.clientId },
        },
        command.signal,
      );
      if (
        result.sessionId !== sessionId ||
        !result.turnId ||
        !result.operationId
      ) {
        throw new Error(
          'Managed Agent submit response is missing admission identity',
        );
      }
      return {
        sessionId,
        turnId: result.turnId,
        operationId: result.operationId,
      };
    },
    async cancel(sessionId, turnId, command) {
      const result = await client.cancelTurn(
        {
          requestId: managedRequestId(),
          idempotencyKey: command.idempotencyKey,
          sessionId,
          turnId,
        },
        command.signal,
      );
      if (
        result.sessionId !== sessionId ||
        result.turnId !== turnId ||
        !result.operationId
      ) {
        throw new Error('Managed Turn cancellation identity mismatch');
      }
      return { sessionId, turnId, operationId: result.operationId };
    },
    // 【補足】SSE イベントの購読（非同期ジェネレーター）。lastEventId 以降のイベントを要求し、
    // Java イベントを projectJavaAgentEvent で内部イベントに変換して yield する。
    // resync が必要と通知されたら 'stream_gap' イベントを 1 件出して終了し、呼び出し側にトランスクリプトの再読込を促す。
    async *subscribeEvents(sessionId, request) {
      for await (const event of client.streamEvents(
        { sessionId, afterSequence: request.lastEventId },
        request.signal,
        request.onEstablished,
        request.onAlive,
      )) {
        if (isJavaAgentResyncRequired(event)) {
          // Events after the cursor are gone: reload the transcript.
          // カーソル以降のイベントは既に失われている。トランスクリプトを読み直すこと。
          yield {
            id: request.lastEventId ?? 0,
            at: Date.now(),
            type: 'stream_gap',
            sessionId,
            turnId: '',
            data: event,
          };
          return;
        }
        const projected = projectJavaAgentEvent(event);
        if (projected) yield projected;
      }
    },
  };
}

// 【補足】Java のセッション DTO を UI 用のセッション要約に変換する。主な導出:
//   - phase: アクティブターンのステータスとランタイム状態から toPhase で決める
//   - active: ターンが終端状態（completed/failed/cancelled/recovery_blocked）でなければ実行中
//   - capabilities: サーバーが true と明示した機能だけを載せる（未知/false はキーごと省略）
//   - canSend / canCancel: 送信・取消ボタンを有効にできるかをクライアント側で計算する
// 承認モードや revision などは実行時に値を検査し、不正値は載せない。
function toSessionSummary(
  session: JavaAgentSession,
): ManagedAgentSessionSummary {
  const turnStatus = session.activeTurn?.status.toLowerCase();
  const recoveryBlocked = turnStatus === 'recovery_blocked';
  const runtimeState = toRuntimeState(session.environment?.state);
  const phase = toPhase(turnStatus, runtimeState);
  const active =
    turnStatus !== undefined &&
    !['completed', 'failed', 'cancelled', 'recovery_blocked'].includes(
      turnStatus,
    );
  const sessionActive = session.status.toLowerCase() === 'active';
  // A bound Session takes later Turns only from the caller the service
  // allows; everything else about a bound Session stays read-only.
  // Workspace に紐付いたセッションは、サービスが許可した呼び出し元からのみ後続ターンを受け付ける。
  // それ以外の点では、紐付いたセッションは読み取り専用のままとなる。
  const workspaceTurns =
    Boolean(session.workspace) && session.capabilities?.workspaceTurns === true;
  const errorCode =
    session.activeTurn?.errorCode ?? session.environment?.errorCode;
  const observation = modelContext(session.modelContext);
  const selectedModel = modelSelection(session.modelSelection);
  return {
    sessionId: session.sessionId,
    agentId: session.agentId,
    ...(typeof session.planMode === 'boolean'
      ? { planMode: session.planMode }
      : {}),
    ...(typeof session.planModeSupported === 'boolean'
      ? { planModeSupported: session.planModeSupported }
      : {}),
    ...(isManagedApprovalMode(session.approvalMode)
      ? { approvalMode: session.approvalMode }
      : {}),
    ...(isManagedApprovalMode(session.initialApprovalMode)
      ? { initialApprovalMode: session.initialApprovalMode }
      : {}),
    ...(Number.isSafeInteger(session.approvalRevision) &&
    Number(session.approvalRevision) >= 0
      ? { approvalRevision: session.approvalRevision }
      : {}),
    ...(observation ? { modelContext: observation } : {}),
    ...(selectedModel ? { modelSelection: selectedModel } : {}),
    compactionRevision: session.compactionRevision ?? 0,
    ...(session.contextCompressionOperationId
      ? { contextCompressionOperationId: session.contextCompressionOperationId }
      : {}),
    lifecycleStatus: session.status.toLowerCase(),
    lastSequence: session.lastSequence,
    lifecycleOperation: session.lifecycleOperation,
    activeTurnId: session.activeTurn?.turnId,
    ...(session.recovery ? { recovery: session.recovery } : {}),
    title: session.title || session.sessionId,
    workspace: session.workspace,
    ...(session.worktree ? { worktree: session.worktree } : {}),
    createdAt: session.createdAt,
    admittedAt: session.activeTurn?.submittedAt ?? session.createdAt,
    updatedAt: session.updatedAt,
    phase,
    runtimeReady: runtimeState === 'ready',
    runtimeState,
    capabilities: {
      ...(session.capabilities?.sessionClose === true
        ? { sessionClose: true }
        : {}),
      ...(session.capabilities?.sessionArchive === true
        ? { sessionArchive: true }
        : {}),
      ...(session.capabilities?.sessionUnarchive === true
        ? { sessionUnarchive: true }
        : {}),
      ...(session.capabilities?.sessionDelete === true
        ? { sessionDelete: true }
        : {}),
      ...(session.capabilities?.rename === true ? { canRename: true } : {}),
      ...(session.capabilities?.tasks === true ? { tasks: true } : {}),
      ...(session.capabilities?.diagnostics === true
        ? { diagnostics: true }
        : {}),
      ...(session.capabilities?.artifacts === true ? { artifacts: true } : {}),
      ...(session.capabilities?.btw === true ? { btw: true } : {}),
      ...(session.capabilities?.recap === true ? { recap: true } : {}),
      ...(session.capabilities?.terminal !== undefined
        ? { terminal: session.capabilities.terminal }
        : {}),
      ...(session.capabilities?.clientFiles === true
        ? { clientFiles: true }
        : {}),
      // 【補足】送信可能条件: セッションが active、実行中ターンが無い、文脈圧縮中でない、回復ブロック中でない、
      // 回復情報が次ターンを禁止していない、Workspace 紐付きなら workspaceTurns 権限があり前景シェルが禁止されていない。
      canSend:
        sessionActive &&
        !active &&
        !session.contextCompressionOperationId &&
        !recoveryBlocked &&
        session.recovery?.nextTurnAllowed !== false &&
        (!session.workspace ||
          (workspaceTurns && session.capabilities?.foregroundShell !== false)),
      // The creator may cancel a running bound Turn after the Workspace stops
      // admitting new work, so cancel is not tied to workspaceTurns; the
      // server refuses anyone else.
      //
      // 日本語
      // Workspace が新しい作業の受け付けを止めた後でも、作成者は実行中の紐付きターンを取り消せる。
      // そのため取消は workspaceTurns に依存させない（作成者以外はサーバーが拒否する）。
      canCancel:
        sessionActive &&
        (active || recoveryBlocked) &&
        turnStatus !== 'cancelling' &&
        session.recovery?.actions.cancel !== false,
      ...(workspaceTurns ? { workspaceTurns: true } : {}),
      ...(session.capabilities?.modelChange === true
        ? { modelChange: true }
        : {}),
      ...(session.capabilities?.contextCompression === true
        ? { contextCompression: true }
        : {}),
      ...(session.capabilities?.approvalModeChange === true
        ? { approvalModeChange: true }
        : {}),
      ...(session.capabilities?.actions === true ? { actions: true } : {}),
      ...(session.capabilities?.childAgents === true
        ? { childAgents: true }
        : {}),
      ...(session.capabilities?.inputAttachments === true
        ? { inputAttachments: true }
        : {}),
    },
    ...(errorCode ? { failure: { code: errorCode, message: errorCode } } : {}),
  };
}

// 【補足】有効なモデル ID かを判定する型ガード: 空白のみでない、UTF-8 で 512 バイト以下、
// C0/C1 制御文字（0x00-0x1F, 0x7F-0x9F）を含まない。
function modelId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    Boolean(value.trim()) &&
    new TextEncoder().encode(value).length <= 512 &&
    !Array.from(value).some((character) => {
      const code = character.charCodeAt(0);
      return code < 32 || (code >= 127 && code <= 159);
    })
  );
}

// 【補足】モデル選択状態（revision と選択中 modelId）を検証して取り出す。revision 0 はまだ選択されていない初期状態で、
// revision > 0 なのに modelId が無いのは不整合として undefined を返す。
function modelSelection(value: unknown): ManagedModelSelection | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const data = value as Record<string, unknown>;
  if (
    !Number.isSafeInteger(data['revision']) ||
    Number(data['revision']) < 0 ||
    (data['modelId'] !== undefined && !modelId(data['modelId'])) ||
    (Number(data['revision']) > 0 && data['modelId'] === undefined)
  )
    return undefined;
  return {
    revision: Number(data['revision']),
    ...(modelId(data['modelId']) ? { modelId: data['modelId'] } : {}),
  };
}

// 【補足】直近に観測されたモデルの文脈情報（入力トークン数・コンテキストウィンドウサイズ）を検証して取り出す。
// UI のコンテキスト使用率表示に使われる。不正な数値フィールドは個別に省く。
function modelContext(value: unknown): ManagedModelContext | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const data = value as Record<string, unknown>;
  if (
    typeof data['modelId'] !== 'string' ||
    !data['modelId'].trim() ||
    typeof data['observedAt'] !== 'number' ||
    !Number.isSafeInteger(data['observedAt']) ||
    data['observedAt'] < 0
  )
    return undefined;
  const inputTokens = data['inputTokens'];
  const contextWindowSize = data['contextWindowSize'];
  return {
    modelId: data['modelId'],
    observedAt: data['observedAt'],
    ...(typeof inputTokens === 'number' &&
    Number.isSafeInteger(inputTokens) &&
    inputTokens >= 0
      ? { inputTokens }
      : {}),
    ...(typeof contextWindowSize === 'number' &&
    Number.isSafeInteger(contextWindowSize) &&
    contextWindowSize > 0
      ? { contextWindowSize }
      : {}),
  };
}

function requireContextCompressionOperation(
  operation: Awaited<ReturnType<JavaManagedAgentClient['queryOperation']>>,
  sessionId: string,
) {
  if (
    operation.type !== 'context_compression' ||
    operation.sessionId !== sessionId ||
    !operation.operationId ||
    !Number.isSafeInteger(operation.expectedCompactionRevision) ||
    operation.expectedCompactionRevision < 0 ||
    !['pending', 'running', 'recovery_blocked', 'completed', 'failed'].includes(
      operation.status,
    )
  )
    throw new Error('Context compression operation identity mismatch');
  return operation;
}

// 【補足】Java のアクション DTO を保留アクションに変換する。'requested'（回答待ち）以外は空配列で除外する
// （flatMap と組み合わせて filter + map を 1 度に行うための配列返し）。
// 質問アクションは questions を、権限アクションは選択肢（id/label のみ）と入力プレビューを持つ。
function toPendingAction(action: JavaAgentAction): ManagedAgentPendingAction[] {
  if (action.state !== 'requested') return [];
  return [
    {
      actionId: action.actionId,
      sessionId: action.sessionId,
      ...(action.turnId ? { turnId: action.turnId } : {}),
      functionCallId: action.functionCallId,
      toolName: action.toolName,
      inputRevision: action.inputRevision,
      policyRevision: action.policyRevision,
      createdAt: action.createdAt,
      expiresAt: action.expiresAt,
      ...(action.kind === 'question'
        ? { kind: 'question' as const, questions: action.questions }
        : {
            options: action.options.map(({ id, label }) => ({ id, label })),
            ...(action.inputPreview
              ? { inputPreview: action.inputPreview }
              : {}),
          }),
    },
  ];
}

function toRuntimeState(value: string | undefined): ManagedAgentRuntimeState {
  const normalized = value?.toLowerCase();
  return normalized === 'starting' ||
    normalized === 'ready' ||
    normalized === 'failed'
    ? normalized
    : 'unknown';
}

// 【補足】ターンのステータス（小文字化済み）とランタイム状態から、セッションのフェーズを決める。
// recovery_blocked は failed 扱い、受理/キュー中はランタイム起動中なら runtime_starting、ターンが無ければ created。
function toPhase(
  turnStatus: string | undefined,
  runtimeState: ManagedAgentRuntimeState,
): ManagedAgentSessionPhase {
  if (turnStatus === 'completed') return 'completed';
  if (turnStatus === 'failed' || turnStatus === 'recovery_blocked') {
    return 'failed';
  }
  if (turnStatus === 'cancelled') return 'cancelled';
  if (turnStatus === 'cancelling') return 'cancelling';
  if (
    turnStatus === 'running' ||
    turnStatus === 'in_progress' ||
    turnStatus === 'requires_action'
  ) {
    return 'agent_running';
  }
  if (turnStatus === 'accepted' || turnStatus === 'queued') {
    return runtimeState === 'starting' ? 'runtime_starting' : 'admitted';
  }
  return turnStatus === undefined ? 'created' : 'admitted';
}

// 【補足】最初のプロンプトからセッションタイトルを作る（制御文字除去 → 空白圧縮 → 80 文字で切り詰め）。
function titleFor(text: string): string {
  // The server refuses C0 control characters and DEL in a title; pasted
  // terminal output carries ANSI escapes verbatim, so fold them to spaces
  // beside the whitespace collapse instead of failing the Session create.
  //
  // 日本語
  // サーバーはタイトル中の C0 制御文字と DEL を拒否する。貼り付けられた端末出力は ANSI エスケープを
  // そのまま含むので、セッション作成を失敗させる代わりに、空白の圧縮と合わせてそれらを空白に置き換える。
  const title = text
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
  // Slice by code point: a code-unit cut can leave a lone high surrogate, which
  // no store column keeps, so the server would persist it as '?'.
  //
  // 日本語
  // コードポイント単位で切る。コードユニット（UTF-16）単位で切ると上位サロゲートが単独で残ることがあり、
  // どの保存カラムもそれを保持できないため、サーバーは '?' として保存してしまう。
  // 【補足】Array.from(文字列) はサロゲートペア（絵文字など）を 1 要素として分割する。最大 80 文字、超えたら 77 文字 + "..."。
  const units = Array.from(title);
  return units.length <= 80 ? title : `${units.slice(0, 77).join('')}...`;
}

// 【補足】タスク取消 operation の同一性検査。operation 自体が cancelled になっているのは想定外として拒否する。
function requireTaskCancelOperation(
  operation: Awaited<ReturnType<JavaManagedAgentClient['queryOperation']>>,
  sessionId: string,
  taskId: string,
): ManagedTaskCancelOperation {
  if (
    operation.type !== 'task_cancel' ||
    operation.sessionId !== sessionId ||
    operation.taskId !== taskId ||
    !operation.operationId ||
    operation.status === 'cancelled'
  )
    throw new Error('Task cancel operation identity mismatch');
  return operation as ManagedTaskCancelOperation;
}

function requireMcpManagementSnapshot(
  snapshot: ManagedMcpManagementSnapshot,
  sessionId: string,
): ManagedMcpManagementSnapshot {
  if (
    snapshot.sessionId !== sessionId ||
    !Number.isSafeInteger(snapshot.revision) ||
    snapshot.revision < 0 ||
    typeof snapshot.supported !== 'boolean' ||
    !Array.isArray(snapshot.servers) ||
    !Array.isArray(snapshot.availableServers)
  )
    throw new Error('Managed MCP Session identity mismatch');
  return snapshot;
}

// 【補足】ブラウザ保存領域（localStorage 等）のキー接頭辞を作る。接続先 URL・productScope（テナント/利用者）・
// agentId で分離し、別環境や別ユーザーの保存データが混ざらないようにする。
// Workspace バインディング有効時は区切り文字衝突を避けるため JSON 配列文字列をキーにし、末尾にバージョン名を含める。
function storageKey(options: JavaManagedAgentProviderOptions): string {
  const base = new URL(
    options.baseUrl,
    typeof window === 'undefined' ? 'http://localhost' : window.location.origin,
  );
  base.search = '';
  base.hash = '';
  const baseKey = `${base.origin}${base.pathname.replace(/\/+$/, '')}`;
  const scope = options.productScope ?? 'default';
  const prefix = `${baseKey}:managed:${scope}`;
  return options.enableWorkspaceBinding
    ? JSON.stringify([
        baseKey,
        scope,
        options.agentId ?? 'qwen-code',
        'workspace-binding-v1',
      ])
    : prefix;
}
