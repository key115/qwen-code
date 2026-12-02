/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A2A inbound transport: the public Agent Card and `POST /a2a/v1`
 * (JSON-RPC). Mounted only while agent collaboration is enabled for some
 * workspace, and refused per request for a workspace that has it off.
 *
 * A task is one agent run in a chat session the daemon creates for the
 * caller; the `contextId` it returns is that session, and a later message
 * with it continues there (core `a2a-contract.ts`). The caller cannot answer
 * the agent's tool approvals: a run waiting on one reports `INPUT_REQUIRED`
 * and the workspace owner answers it in WebShell.
 *
 * 日本語
 * A2A（Agent-to-Agent プロトコル）の受信側トランスポート: 公開 Agent Card と `POST /a2a/v1`
 * （JSON-RPC）。いずれかのワークスペースでエージェント連携が有効な間だけマウントされ、
 * 連携を無効にしているワークスペース宛てのリクエストはリクエスト単位で拒否される。
 *
 * タスク（task）とは、デーモンが呼び出し元のために作成するチャットセッション内での 1 回のエージェント実行。
 * 返される `contextId` はそのセッションを指し、同じ contextId を付けた後続メッセージはそこで続行する
 * （コアの `a2a-contract.ts`）。呼び出し元はエージェントのツール承認に応答できない: 承認待ちの実行は
 * `INPUT_REQUIRED` を報告し、ワークスペースの所有者が WebShell で応答する。
 *
 * 【補足】このファイルの役割（まとめ）:
 * - 外部エージェントからの A2A リクエストを、@a2a-js/sdk の JSON-RPC ハンドラーに橋渡しする HTTP 層。
 * - 認証は「Bearer（グラント秘密）+ ワークスペース ID + 呼び出し元 ID + エージェント ID」ヘッダーの組で行い、
 *   実際のタスク操作はコアの a2a-server.ts（a2aSendMessage / a2aGetTask など）に委譲する。
 * - 登録元: packages/cli/src/serve/server.ts の registerA2ATransportRoutes() 呼び出し。
 */

import {
  AgentCard,
  Role,
  TaskState,
  taskStateFromJSON,
  type ListTasksResponse,
  type StreamResponse,
  type Task,
} from '@a2a-js/sdk';
import {
  A2AError,
  JsonRpcRequestMalformedError,
  JsonRpcTaskNotFoundError,
  JsonRpcUnsupportedOperationError,
} from '@a2a-js/sdk/errors';
import {
  UnauthenticatedUser,
  type A2ARequestHandler,
  type ServerCallContext,
  type User,
} from '@a2a-js/sdk/server';
import { jsonRpcHandler } from '@a2a-js/sdk/server/express';
import type {
  A2AAgentCard,
  A2ACaller,
  A2AFailure,
  A2ASessionPort,
  A2ATaskView,
} from '@qwen-code/qwen-code-core';
import {
  A2A_AGENT_CARD_PATH,
  A2A_CONTENT_TYPE,
  A2A_PROTOCOL_VERSION,
  A2A_TRANSPORT_BINDING,
  QWEN_A2A_EXTENSION_URI,
} from '@qwen-code/qwen-code-core/agents/workspace-agents/a2a-contract.js';
import {
  A2A_CARD_DESCRIPTION,
  A2A_CARD_NAME,
  A2A_EXTENSION_DESCRIPTION,
  a2aAgentCardForCaller,
  a2aCancelTask,
  a2aGetTask,
  a2aListTasks,
  a2aSendMessage,
} from '@qwen-code/qwen-code-core/agents/workspace-agents/a2a-server.js';
import { checkA2AGrant } from '@qwen-code/qwen-code-core/agents/workspace-agents/a2a-grants.js';
import type {
  Application,
  NextFunction,
  Request,
  RequestHandler,
  Response,
} from 'express';
import type { RateLimiterInstance } from '../rate-limit.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { createA2ASessionPort } from '../session-agents/a2a-sessions.js';
import { getSessionAgentOrchestrator } from '../session-agents/orchestrator.js';
import { requireTrustedWorkspaceRuntime } from '../workspace-route-runtime.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';

// 【補足】A2A エンドポイントのパスと、独自の JSON-RPC エラーコード（-32010〜-32012: 拒否・冪等性衝突・
// エージェント利用不可）、および認証に使うカスタムヘッダー名。
const A2A_PATH = '/a2a/v1';
const REQUEST_REFUSED = -32010;
const IDEMPOTENCY_CONFLICT = -32011;
const AGENTS_UNAVAILABLE = -32012;

const HEADER_WORKSPACE = 'x-qwen-workspace-id';
const HEADER_CALLER = 'x-qwen-caller-id';
const HEADER_AGENT = 'x-qwen-agent-id';

// 【補足】認証済み A2A 呼び出し元を表す SDK の User 実装。リクエストごとに authenticateA2A() で生成され、
// RPC メソッドは context.user から projectRoot・caller・agentId・セッションポートを取り出して使う。
// assertCurrent は、認証後にワークスペースが入れ替わる/無効化された場合に処理を拒否するためのチェック関数。
class AuthenticatedA2AUser implements User {
  readonly isAuthenticated = true;

  constructor(
    readonly projectRoot: string,
    readonly caller: A2ACaller,
    readonly agentId: string,
    readonly baseUrl: string,
    readonly assertCurrent: () => void,
    readonly sessions: A2ASessionPort,
  ) {}

  get userName(): string {
    return this.caller.callerId;
  }
}

// 【補足】Express の Request に a2aUser プロパティを足した交差型（intersection type: `A & B`）。
type A2ARequest = Request & { a2aUser?: AuthenticatedA2AUser };

// `list()`, not `listAll()`: internal runtimes (live conversations) are not
// workspaces an external caller can name.
//
// 日本語
// `listAll()` ではなく `list()` を使う: 内部ランタイム（ライブ会話）は、外部の呼び出し元が
// 名指しできるワークスペースではないため。
function runtimeFor(registry: WorkspaceRegistry, workspaceId: string) {
  return registry.list().find((runtime) => runtime.workspaceId === workspaceId);
}

function baseUrl(req: Request): string {
  return `${req.protocol}://${req.get('host') ?? '127.0.0.1'}`;
}

function rateLimitExceeded(res: Response): void {
  res.status(429).json({
    error: 'Rate limit exceeded',
    code: 'rate_limit_exceeded',
    tier: 'mutation',
  });
}

/** The A2A view of a workspace's session agents. （ワークスペースのセッションエージェントを A2A から見たビュー（を作るファクトリー）。） */
export type A2ASessionPortFactory = (
  runtime: WorkspaceRuntime,
) => A2ASessionPort;

/**
 * Built per request from the runtime's current bridge and the orchestrator
 * the session-agent routes own; refuses as unavailable when that
 * orchestrator is not up (or belongs to a replaced bridge).
 *
 * 日本語
 * ランタイムの現在のブリッジと、セッションエージェント用ルートが所有するオーケストレーターから
 * リクエストごとに構築する。そのオーケストレーターが起動していない（または置き換え済みのブリッジに
 * 属している）場合は「利用不可」として拒否する。
 */
function defaultSessionPort(runtime: WorkspaceRuntime): A2ASessionPort {
  return createA2ASessionPort({
    workspaceCwd: runtime.workspaceCwd,
    runtimeBaseDir: runtime.sessionRuntimeBaseDir,
    bridge: runtime.bridge,
    orchestrator: getSessionAgentOrchestrator(runtime.workspaceCwd),
  });
}

// 【補足】A2A 認証ミドルウェア。手順:
// 1. 認証前に接続元 IP 単位でレート制限（総当たり対策）。
// 2. Authorization: Bearer と各ヘッダーを読み、対象ワークスペースのランタイムを解決する。
// 3. ワークスペースの信頼（trust）確認 → 連携有効確認 → グラント（checkA2AGrant）照合。
// 4. 認証成功後は呼び出し元 ID 単位でもレート制限し、req.a2aUser に AuthenticatedA2AUser を設定する。
// ヘッダー不足・グラント不一致などの認証失敗では 401 を返さず next() する（a2aUser 未設定のまま SDK に渡り、
// RPC 側で拒否される）。ただし未信頼ワークスペースは requireTrustedWorkspaceRuntime が、グラントストアの
// 読み取り失敗は 500 で、ここで直接応答する。
function authenticateA2A(
  registry: WorkspaceRegistry,
  rateLimiter: Pick<RateLimiterInstance, 'checkRate'> | undefined,
  isEnabledFor: ((workspaceCwd: string) => boolean) | undefined,
  sessionPortFor: A2ASessionPortFactory,
): RequestHandler {
  return async (request, res, next) => {
    const req = request as A2ARequest;
    if (
      rateLimiter &&
      !rateLimiter.checkRate(
        `a2a:preauth:${req.ip || req.socket.remoteAddress || 'unknown'}`,
        'mutation',
      )
    ) {
      rateLimitExceeded(res);
      return;
    }

    const authorization = /^Bearer ([A-Za-z0-9_-]{32,})$/.exec(
      req.get('authorization') ?? '',
    );
    const workspaceId = req.get(HEADER_WORKSPACE);
    const callerId = req.get(HEADER_CALLER);
    const agentId = req.get(HEADER_AGENT);
    const runtime = workspaceId ? runtimeFor(registry, workspaceId) : undefined;
    if (!authorization || !callerId || !agentId || !runtime) {
      next();
      return;
    }
    const generation = registry.getEntryByWorkspaceId(
      runtime.workspaceId,
    )?.current;
    // Trust first: the opt-in check below reads the workspace's settings, and
    // an unauthenticated request must not make the daemon read an untrusted
    // workspace's files.
    //
    // 日本語
    // 信頼チェックを先に行う: 下のオプトイン確認はワークスペースの設定を読むが、未認証のリクエストが
    // デーモンに信頼されていないワークスペースのファイルを読ませてはならないため。
    if (!requireTrustedWorkspaceRuntime(runtime, res)) return;
    // A workspace that has since opted out keeps its grants on disk; they
    // stop working with the rest of its collaboration surface.
    //
    // 日本語
    // その後オプトアウトしたワークスペースのグラントはディスク上に残るが、連携機能の他の部分と一緒に
    // 機能しなくなる。
    if (isEnabledFor !== undefined && !isEnabledFor(runtime.workspaceCwd)) {
      next();
      return;
    }
    const caller = { callerId, secret: authorization[1] };
    let grant: Awaited<ReturnType<typeof checkA2AGrant>>;
    try {
      grant = await checkA2AGrant(runtime.workspaceCwd, {
        ...caller,
        agentId,
      });
    } catch (error) {
      // Same boundary as the RPC methods: a damaged grant store is logged,
      // and the unauthenticated caller learns only that the request failed.
      //
      // 日本語
      // RPC メソッドと同じ境界: 壊れたグラントストアはログに記録し、未認証の呼び出し元には
      // リクエストが失敗したことだけを伝える。
      writeStderrLine(
        `qwen serve: A2A authentication failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      res.status(500).json({ error: 'Internal error.' });
      return;
    }
    if (!grant.ok) {
      next();
      return;
    }
    if (
      rateLimiter &&
      !rateLimiter.checkRate(`a2a:caller:${callerId}`, 'mutation')
    ) {
      rateLimitExceeded(res);
      return;
    }
    // 【補足】isCurrent: 認証時点のランタイム世代（generation）がまだ有効で、閉じられておらず、信頼済みで、
    // 連携が有効なままかを判定する。認証後の各 RPC でも assertCurrent 経由で再確認される。
    const isCurrent = () => {
      const entry = registry.getEntryByWorkspaceId(runtime.workspaceId);
      return (
        entry?.state === 'active' &&
        entry.current === generation &&
        entry.current?.runtime === runtime &&
        !entry.current.guard.closed &&
        runtime.trusted &&
        (isEnabledFor?.(runtime.workspaceCwd) ?? true)
      );
    };
    if (!isCurrent()) {
      next();
      return;
    }
    req.a2aUser = new AuthenticatedA2AUser(
      runtime.workspaceCwd,
      caller,
      agentId,
      baseUrl(req),
      () => {
        if (!isCurrent()) fail({ kind: 'refused' });
      },
      sessionPortFor(runtime),
    );
    next();
  };
}

// 【補足】SDK の userBuilder。認証ミドルウェアが設定した a2aUser があればそれを、無ければ未認証ユーザーを返す。
async function buildUser(req: Request): Promise<User> {
  return (req as A2ARequest).a2aUser ?? new UnauthenticatedUser();
}

// 【補足】RPC ハンドラー内で認証済みユーザーを取り出す。未認証なら「拒否」エラー、認証済みでも
// ワークスペースの状態が変わっていれば assertCurrent() が拒否エラーを投げる。
function authenticated(context: ServerCallContext): AuthenticatedA2AUser {
  if (!(context.user instanceof AuthenticatedA2AUser)) {
    throw new JsonRpcRequestMalformedError({
      envelopeCode: REQUEST_REFUSED,
      message: 'Request refused.',
    });
  }
  context.user.assertCurrent();
  return context.user;
}

// 【補足】コアの A2AFailure（判別共用体）を A2A/JSON-RPC のエラーに変換して投げる。戻り値型 `never` は
// 「この関数は決して正常に戻らない」ことを表す（必ず例外を投げる）。
function fail(failure: A2AFailure): never {
  switch (failure.kind) {
    case 'invalid':
      throw new JsonRpcRequestMalformedError({ message: failure.detail });
    case 'not_found':
      throw new JsonRpcTaskNotFoundError({ message: 'Task not found.' });
    case 'refused':
      throw new JsonRpcRequestMalformedError({
        envelopeCode: REQUEST_REFUSED,
        message: 'Request refused.',
      });
    case 'unavailable':
      throw new JsonRpcRequestMalformedError({
        envelopeCode: AGENTS_UNAVAILABLE,
        message: 'Agents are not available in this workspace right now.',
      });
    case 'conflict':
      throw new JsonRpcRequestMalformedError({
        envelopeCode: IDEMPOTENCY_CONFLICT,
        message: failure.existingTaskId
          ? `Message id was already used for different content. Existing task: ${failure.existingTaskId}.`
          : 'Message id was already used for different content.',
        ...(failure.existingTaskId
          ? { metadata: { existingTaskId: failure.existingTaskId } }
          : {}),
      });
    default: {
      // `A2AFailure` is a closed union, so this is unreachable today. It is
      // here so that adding a member is a compile error at the one place that
      // decides what a caller is told, rather than a silent fall-through that
      // returns success for a failure.
      //
      // 日本語
      // `A2AFailure` は閉じたユニオン型なので、現時点ではここに到達しない。それでもこれを置くのは、
      // メンバーを追加したときに、呼び出し元へ何を伝えるかを決める唯一の場所でコンパイルエラーにするため。
      // そうしないと、失敗に対して成功を返す「黙ったフォールスルー」になってしまう。
      // 【補足】`const unreachable: never = failure` は網羅性チェック（exhaustiveness check）の定番イディオム。
      const unreachable: never = failure;
      throw new Error(`Unmapped A2A failure: ${JSON.stringify(unreachable)}`);
    }
  }
}

// 【補足】コアの Result 型（ok: true/false）から値を取り出し、失敗なら fail() で例外に変換する。
function unwrap<T>(
  result: { ok: true; value: T } | ({ ok: false } & A2AFailure),
): T {
  return result.ok ? result.value : fail(result);
}

function textPart(value: string) {
  return {
    content: { $case: 'text' as const, value },
    metadata: undefined,
    filename: '',
    mediaType: 'text/plain',
  };
}

// 【補足】コアのタスクビュー（A2ATaskView）を SDK の Task 型に変換する。
function task(view: A2ATaskView): Task {
  return {
    id: view.id,
    contextId: view.contextId,
    status: {
      state: taskStateFromJSON(view.status.state),
      // Why the task is where it is, when that needs saying: waiting on the
      // workspace owner's approval, or the error it failed with.
      //
      // 日本語
      // タスクがなぜその状態にあるのか、説明が必要な場合の理由: ワークスペース所有者の承認待ち、
      // または失敗したときのエラー。
      message: view.statusText
        ? {
            messageId: `${view.id}:status`,
            contextId: view.contextId,
            taskId: view.id,
            role: Role.ROLE_AGENT,
            parts: [textPart(view.statusText)],
            metadata: undefined,
            extensions: [],
            referenceTaskIds: [],
          }
        : undefined,
      timestamp: view.status.timestamp,
    },
    // The granted agent's reply, once the run has finished.
    // 実行が完了した後の、許可されたエージェントの返答。
    artifacts: view.answer
      ? [
          {
            artifactId: 'answer',
            name: 'answer',
            description: '',
            parts: [textPart(view.answer)],
            metadata: undefined,
            extensions: [],
          },
        ]
      : [],
    history: [],
    metadata: view.metadata,
  };
}

// 【補足】Agent Card に載せるセキュリティ要件: bearer・workspace・caller・agent の 4 スキームすべてが必要。
function securityRequirements() {
  return [
    {
      schemes: {
        bearer: { list: [] },
        workspace: { list: [] },
        caller: { list: [] },
        agent: { list: [] },
      },
    },
  ];
}

// 【補足】コアの A2AAgentCard を SDK の AgentCard 型に変換し、セキュリティスキーム定義を付与する。
function card(source: A2AAgentCard): AgentCard {
  const requirements = securityRequirements();
  return {
    name: source.name,
    description: source.description,
    supportedInterfaces: source.interfaces.map((entry) => ({
      url: entry.url,
      protocolBinding: entry.protocolBinding,
      protocolVersion: source.protocolVersion,
      tenant: '',
    })),
    provider: undefined,
    version: '1.0.0',
    capabilities: {
      streaming: source.capabilities.streaming,
      pushNotifications: source.capabilities.pushNotifications,
      extendedAgentCard: source.capabilities.extendedAgentCard,
      extensions: source.capabilities.extensions.map((extension) => ({
        ...extension,
        params: undefined,
      })),
    },
    securitySchemes: {
      bearer: {
        scheme: {
          $case: 'httpAuthSecurityScheme',
          value: {
            description: 'Opaque A2A grant secret',
            scheme: 'Bearer',
            bearerFormat: 'opaque',
          },
        },
      },
      workspace: {
        scheme: {
          $case: 'apiKeySecurityScheme',
          value: {
            description: 'Workspace containing the target agent',
            location: 'header',
            name: HEADER_WORKSPACE,
          },
        },
      },
      caller: {
        scheme: {
          $case: 'apiKeySecurityScheme',
          value: {
            description: 'Stable external caller id',
            location: 'header',
            name: HEADER_CALLER,
          },
        },
      },
      agent: {
        scheme: {
          $case: 'apiKeySecurityScheme',
          value: {
            description: 'Agent addressed by this grant',
            location: 'header',
            name: HEADER_AGENT,
          },
        },
      },
    },
    securityRequirements: requirements,
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: source.skills.map((skill) => ({
      ...skill,
      tags: [],
      examples: [],
      inputModes: ['text/plain'],
      outputModes: ['text/plain'],
      securityRequirements: requirements,
    })),
    signatures: [],
  };
}

// 【補足】誰でも取得できる公開 Agent Card。スキル一覧は空で、詳細（スキル）は認証後の
// 拡張カード（getAuthenticatedExtendedAgentCard）で呼び出し元ごとに返す。
function publicCard(origin: string): AgentCard {
  return card({
    protocolVersion: A2A_PROTOCOL_VERSION,
    name: A2A_CARD_NAME,
    description: A2A_CARD_DESCRIPTION,
    interfaces: [
      {
        url: `${origin}${A2A_PATH}`,
        protocolBinding: A2A_TRANSPORT_BINDING,
      },
    ],
    capabilities: {
      streaming: false,
      pushNotifications: false,
      extendedAgentCard: true,
      extensions: [
        {
          uri: QWEN_A2A_EXTENSION_URI,
          description: A2A_EXTENSION_DESCRIPTION,
          required: false,
        },
      ],
    },
    skills: [],
  });
}

// 【補足】受信メッセージを検証してテキストを取り出す。user ロール・messageId 必須、既存タスクへの追加は不可、
// テキストパートのみ対応。複数パートは改行で連結する。
function messageText(params: Parameters<A2ARequestHandler['sendMessage']>[0]) {
  const message = params.message;
  if (!message || message.role !== Role.ROLE_USER || !message.messageId) {
    fail({
      kind: 'invalid',
      detail: 'A user message with messageId is required.',
    });
  }
  // A task is one agent turn; further input is a new message in the same
  // context, which starts the next turn (and task) in that chat session.
  //
  // 日本語
  // タスクは 1 回のエージェントターン。追加の入力は同じコンテキスト（contextId）での新しいメッセージとして送り、
  // それがそのチャットセッションでの次のターン（とタスク）を開始する。
  if (message.taskId) {
    fail({
      kind: 'invalid',
      detail:
        'Messages cannot be added to an existing task; send a new message with its contextId.',
    });
  }
  if (
    message.parts.length === 0 ||
    message.parts.some((part) => part.content?.$case !== 'text')
  ) {
    fail({ kind: 'invalid', detail: 'Only text message parts are supported.' });
  }
  return {
    messageId: message.messageId,
    ...(message.contextId ? { contextId: message.contextId } : {}),
    text: message.parts
      .map((part) => (part.content?.$case === 'text' ? part.content.value : ''))
      .join('\n'),
  };
}

function extensionMetadata(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

function unsupported(): JsonRpcUnsupportedOperationError {
  return new JsonRpcUnsupportedOperationError({
    message: 'This optional operation is not supported.',
  });
}

/**
 * The SDK answers any error that is not an A2A error with its own message, so
 * a store failure would hand an outside caller absolute paths and other
 * callers' thread ids. Those are logged here; the caller learns only that the
 * request failed.
 *
 * 日本語
 * SDK は A2A エラー以外の例外に対して、その例外自身のメッセージで応答する。そのためストアの失敗が
 * 外部の呼び出し元に絶対パスや他の呼び出し元のスレッド ID を渡してしまいかねない。それらはここでログに
 * 記録し、呼び出し元にはリクエストが失敗したことだけを伝える。
 */
function withoutInternalDetail(handler: A2ARequestHandler): A2ARequestHandler {
  const methods = [
    'getAuthenticatedExtendedAgentCard',
    'sendMessage',
    'getTask',
    'listTasks',
    'cancelTask',
  ] as const;
  const wrapped: Record<string, unknown> = { ...handler };
  for (const name of methods) {
    const method = handler[name] as (...args: unknown[]) => Promise<unknown>;
    wrapped[name] = async (...args: unknown[]) => {
      try {
        return await method.apply(handler, args);
      } catch (error) {
        if (error instanceof A2AError) throw error;
        writeStderrLine(
          `qwen serve: A2A ${name} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        throw new Error('Internal error.');
      }
    };
  }
  return wrapped as unknown as A2ARequestHandler;
}

// 【補足】SDK の A2ARequestHandler 実装。各メソッドは authenticated() で呼び出し元を確認し、
// コアの a2a-server.ts の関数に委譲して結果を SDK の型に変換する。
// ストリーミングとプッシュ通知はサポートしない（Agent Card でも false と宣言）。
function requestHandler(): A2ARequestHandler {
  return withoutInternalDetail({
    getAgentCard: async () => publicCard('http://localhost'),

    getAuthenticatedExtendedAgentCard: async (_params, context) => {
      const user = authenticated(context);
      const extended = await a2aAgentCardForCaller(
        user.projectRoot,
        user.caller,
        [user.agentId],
        user.baseUrl,
      );
      if (extended.skills.length === 0) {
        fail({ kind: 'refused' });
      }
      return card(extended);
    },

    sendMessage: async (params, context) => {
      const user = authenticated(context);
      const input = messageText(params);
      return task(
        unwrap(
          await a2aSendMessage(user.projectRoot, user.sessions, user.caller, {
            agentId: user.agentId,
            ...input,
          }),
        ),
      );
    },

    getTask: async (params, context) => {
      const user = authenticated(context);
      return task(
        unwrap(
          await a2aGetTask(
            user.projectRoot,
            user.sessions,
            user.caller,
            params.id,
          ),
        ),
      );
    },

    // 【補足】listTasks: タスク一覧を contextId / 状態で絞り込み、pageToken（数値オフセット文字列）で
    // ページングする。pageSize は 1〜100（既定 50）。
    listTasks: async (params, context): Promise<ListTasksResponse> => {
      const user = authenticated(context);
      let tasks = unwrap(
        await a2aListTasks(
          user.projectRoot,
          user.sessions,
          user.caller,
          user.agentId,
        ),
      ).map(task);
      if (params.contextId) {
        tasks = tasks.filter((entry) => entry.contextId === params.contextId);
      }
      if (params.status !== TaskState.TASK_STATE_UNSPECIFIED) {
        tasks = tasks.filter((entry) => entry.status?.state === params.status);
      }
      const totalSize = tasks.length;
      const pageSize = params.pageSize ?? 50;
      if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
        fail({ kind: 'invalid', detail: 'Invalid pageSize.' });
      }
      const offset = params.pageToken ? Number(params.pageToken) : 0;
      if (!Number.isSafeInteger(offset) || offset < 0) {
        fail({ kind: 'invalid', detail: 'Invalid pageToken.' });
      }
      const page = tasks.slice(offset, offset + pageSize);
      return {
        tasks: page,
        nextPageToken:
          offset + page.length < totalSize ? String(offset + page.length) : '',
        pageSize,
        totalSize,
      };
    },

    // 【補足】cancelTask: キャンセル後もまだ動作中の実行があるか（runsStillLive）を、Qwen 独自拡張の
    // メタデータとしてタスクに付与して返す。
    cancelTask: async (params, context) => {
      const user = authenticated(context);
      const cancelled = unwrap(
        await a2aCancelTask(
          user.projectRoot,
          user.sessions,
          user.caller,
          params.id,
        ),
      );
      const result = task(cancelled.task);
      const metadata = extensionMetadata(
        result.metadata?.[QWEN_A2A_EXTENSION_URI],
      );
      result.metadata = {
        ...result.metadata,
        [QWEN_A2A_EXTENSION_URI]: {
          ...metadata,
          runsStillLive: cancelled.runsStillLive,
        },
      };
      return result;
    },

    // Declared with the generator signature the interface requires, but it
    // refuses before yielding: the capability is advertised false, so a client
    // that follows the card never calls it, and one that ignores the card is
    // told rather than left waiting on a stream that will not come.
    //
    // 日本語
    // インターフェースが要求するジェネレーターのシグネチャで宣言しているが、yield する前に拒否する:
    // この機能は Agent Card で false と宣言しているので、カードに従うクライアントは呼ばない。カードを
    // 無視するクライアントには、来ないストリームを待たせるのではなく、非対応であることを伝える。
    sendMessageStream(): AsyncGenerator<StreamResponse, void, undefined> {
      throw unsupported();
    },
    createTaskPushNotificationConfig: async () => {
      throw unsupported();
    },
    getTaskPushNotificationConfig: async () => {
      throw unsupported();
    },
    listTaskPushNotificationConfigs: async () => {
      throw unsupported();
    },
    deleteTaskPushNotificationConfig: async () => {
      throw unsupported();
    },
    resubscribe(): AsyncGenerator<StreamResponse, void, undefined> {
      throw unsupported();
    },
  });
}

// 【補足】A2A のルートを Express アプリに登録する。
// - GET /.well-known/agent-card.json : 公開 Agent Card（A2A-Version ヘッダー付き）。
// - /a2a/v1 : 認証ミドルウェア → Content-Type の正規化（A2A 専用 MIME を application/json として扱わせる）
//   → SDK の jsonRpcHandler。
// rateLimiter / isEnabledFor は server.ts から注入される。sessionPortFor は server.ts では省略され
// （既定の defaultSessionPort）、テストで差し替えられる。
export function registerA2ATransportRoutes(
  app: Application,
  workspaceRegistry: WorkspaceRegistry,
  rateLimiter?: Pick<RateLimiterInstance, 'checkRate'>,
  isEnabledFor?: (workspaceCwd: string) => boolean,
  sessionPortFor: A2ASessionPortFactory = defaultSessionPort,
): void {
  app.get(`/${A2A_AGENT_CARD_PATH}`, (req: Request, res: Response): void => {
    res.setHeader('A2A-Version', A2A_PROTOCOL_VERSION);
    res.setHeader('Content-Type', A2A_CONTENT_TYPE);
    res
      .status(200)
      .send(JSON.stringify(AgentCard.toJSON(publicCard(baseUrl(req)))));
  });

  app.use(
    A2A_PATH,
    authenticateA2A(
      workspaceRegistry,
      rateLimiter,
      isEnabledFor,
      sessionPortFor,
    ),
    (req: Request, res: Response, next: NextFunction): void => {
      if (req.is(A2A_CONTENT_TYPE)) {
        req.headers['content-type'] = 'application/json';
      }
      res.setHeader('A2A-Version', A2A_PROTOCOL_VERSION);
      res.setHeader('Content-Type', A2A_CONTENT_TYPE);
      next();
    },
    jsonRpcHandler({
      requestHandler: requestHandler(),
      userBuilder: buildUser,
    }),
  );
}
