/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createMutationGate } from './auth.js';
import type {
  AcpSessionBridge,
  BridgeWorkspaceMemoryDreamResult,
  BridgeWorkspaceMemoryForgetRequest,
  BridgeWorkspaceMemoryForgetResult,
  BridgeWorkspaceMemoryRememberRequest,
  BridgeWorkspaceMemoryRememberResult,
} from './acp-session-bridge.js';
import { WorkspaceDrainingError } from './acp-session-bridge.js';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import {
  mountWorkspaceMemoryRememberRoutes,
  mountWorkspaceQualifiedMemoryRememberRoutes,
  WorkspaceRememberTaskLane,
  type WorkspaceRememberRouteDeps,
} from './workspace-remember.js';
import { MAX_REMEMBER_CONTENT_BYTES } from '../runtime/workspace-memory-remember-constants.js';

// 【補足】このファイルの役割: workspace-remember.ts（ワークスペース単位の「メモリ」タスク API）の単体テスト。
// - 対象 HTTP ルート: POST/GET /workspace/memory/{remember,forget,dream}[/:taskId]（プライマリ用）と
//   /workspaces/:workspace/memory/...（ワークスペース指定付き）。POST は 202 + taskId を返し、
//   実処理は WorkspaceRememberTaskLane（直列実行キュー）で非同期に走る。クライアントは GET でポーリングする。
// - remember=記憶の追加、forget=記憶の削除、dream=記憶の整理（重複除去・コンパクション）。
// - 実際の LLM エージェントは呼ばず、AcpSessionBridge をスタブ（buildBridgeStub）に差し替えて、
//   キュー制御・権限（クライアント ID ごとの可視性）・エラーコード変換・memory_changed イベント発行を検証する。
// - 本番では serve/server.ts（プライマリ）と serve/acp-http/index.ts（セカンダリワークスペース）がルートとレーンを生成する。
// - HTTP は supertest（express アプリをポートを開かずに叩くライブラリ）で呼び出す。

// 【補足】vi.hoisted は vi.mock のファクトリより先に評価される値を作るための仕組み。
// vi.mock はファイル先頭に巻き上げ（hoist）られるため、通常の const をファクトリ内で参照できない。
// ここではデバッグロガーをモックに差し替え、ログ出力内容（秘匿情報のマスキング等）を後で検査できるようにしている。
const { mockDebugLogger } = vi.hoisted(() => ({
  mockDebugLogger: {
    debug: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
  },
}));

vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/qwen-code-core')>()),
  createDebugLogger: () => mockDebugLogger,
}));

// 【補足】publishWorkspaceEvent に渡されるイベント型。id と v（バージョン）はイベントバス側で付与されるため除外している
// （Omit<T, K> は型 T からプロパティ K を取り除くユーティリティ型）。
type RecordedEvent = Omit<BridgeEvent, 'id' | 'v'>;

// 【補足】外部から resolve/reject できる Promise（いわゆる Deferred）。ブリッジ呼び出しを「実行中のまま止めて」おき、
// テスト側の任意のタイミングで完了・失敗させることで、直列実行や破棄（dispose）中の挙動を再現する。
interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// 【補足】条件が真になるまで 5ms 間隔でポーリングし、1 秒を超えたら失敗する簡易ヘルパー。
// タスクはレーン上で非同期実行されるため、POST 直後には完了していない。その完了を待つために使う。
function waitFor(predicate: () => boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() - started > 1000) {
        reject(new Error('timed out waiting for condition'));
        return;
      }
      setTimeout(tick, 5);
    };
    tick();
  });
}

// 【補足】AcpSessionBridge（デーモンと ACP エージェント子プロセスの橋渡し）のテスト用スタブを作る。
// - knownIds: 接続中として扱うクライアント ID。Set を渡すとそのまま参照されるので、テスト中に clear() して
//   「クライアントが切断した」状態を作れる。
// - available / availableImpl: 管理メモリ（managed auto-memory）が使えるかの判定結果。
// - rememberImpl / forgetImpl / dreamImpl: 各タスクの実処理（既定は成功結果を即返す）。
// - publishImpl: memory_changed イベント発行の差し替え（発行失敗の再現用）。
// 戻り値には呼び出し記録（rememberCalls 等）と発行イベント（events）が付き、テストから検査できる。
// セッション系メソッドは「メモリタスクでは使われないはず」なので呼ばれたら例外を投げるようにしている。
function buildBridgeStub(opts: {
  knownIds?: Iterable<string>;
  available?: boolean;
  availableImpl?: () => Promise<boolean>;
  rememberImpl?: (
    req: BridgeWorkspaceMemoryRememberRequest,
  ) => Promise<BridgeWorkspaceMemoryRememberResult>;
  forgetImpl?: (
    req: BridgeWorkspaceMemoryForgetRequest,
  ) => Promise<BridgeWorkspaceMemoryForgetResult>;
  dreamImpl?: () => Promise<BridgeWorkspaceMemoryDreamResult>;
  publishImpl?: (event: RecordedEvent) => void;
}): AcpSessionBridge & {
  events: RecordedEvent[];
  rememberCalls: BridgeWorkspaceMemoryRememberRequest[];
  forgetCalls: BridgeWorkspaceMemoryForgetRequest[];
  dreamCalls: number;
} {
  const events: RecordedEvent[] = [];
  const rememberCalls: BridgeWorkspaceMemoryRememberRequest[] = [];
  const forgetCalls: BridgeWorkspaceMemoryForgetRequest[] = [];
  let dreamCalls = 0;
  const known =
    opts.knownIds instanceof Set
      ? opts.knownIds
      : new Set<string>(opts.knownIds ?? []);
  const rememberImpl =
    opts.rememberImpl ??
    (async () => ({
      summary: 'saved',
      filesTouched: ['/mem/project/MEMORY.md'],
      touchedScopes: ['project'],
    }));
  const forgetImpl =
    opts.forgetImpl ??
    (async () => ({
      summary: 'forgot',
      removedEntries: [
        {
          topic: 'project',
          summary: 'old preference',
          filePath: '/mem/project/project.md',
        },
      ],
      touchedTopics: ['project'],
      touchedScopes: ['project'],
    }));
  const dreamImpl =
    opts.dreamImpl ??
    (async () => ({
      summary: 'dreamed',
      touchedTopics: ['project'],
      dedupedEntries: 1,
    }));

  return {
    events,
    rememberCalls,
    forgetCalls,
    get dreamCalls() {
      return dreamCalls;
    },
    publishWorkspaceEvent(event: RecordedEvent) {
      if (opts.publishImpl) {
        opts.publishImpl(event);
        return;
      }
      events.push(event);
    },
    knownClientIds() {
      return new Set(known);
    },
    async runWorkspaceMemoryRemember(
      req: BridgeWorkspaceMemoryRememberRequest,
    ) {
      rememberCalls.push(req);
      return rememberImpl(req);
    },
    async runWorkspaceMemoryForget(req: BridgeWorkspaceMemoryForgetRequest) {
      forgetCalls.push(req);
      return forgetImpl(req);
    },
    async runWorkspaceMemoryDream() {
      dreamCalls++;
      return dreamImpl();
    },
    async isWorkspaceMemoryRememberAvailable() {
      if (opts.availableImpl) return opts.availableImpl();
      return opts.available ?? true;
    },
    spawnOrAttach: () => {
      throw new Error('session path must not be used');
    },
    loadSession: () => {
      throw new Error('session path must not be used');
    },
    resumeSession: () => {
      throw new Error('session path must not be used');
    },
    sendPrompt: () => {
      throw new Error('session prompt path must not be used');
    },
    cancelSession: () => {
      throw new Error('not implemented');
    },
    subscribeEvents: () => {
      throw new Error('not implemented');
    },
    closeSession: () => {
      throw new Error('not implemented');
    },
    updateSessionMetadata: () => {
      throw new Error('not implemented');
    },
    respondToPermission: () => false,
    respondToSessionPermission: () => false,
    listWorkspaceSessions: () => [],
    getSessionSummary: () => {
      throw new Error('not implemented');
    },
    recordHeartbeat: () => {
      throw new Error('not implemented');
    },
    getHeartbeatState: () => undefined,
    queryWorkspaceStatus: async <T>(
      _method: string,
      idle: () => T,
    ): Promise<T> => idle(),
    invokeWorkspaceCommand: async () => {
      throw new Error('not implemented');
    },
    killSession: async () => true,
    detachClient: async () => {},
    sessionCount: 0,
    pendingPermissionCount: 0,
    killAllSync: () => {},
    shutdown: async () => {},
    preheat: async () => {},
    // 【補足】`as unknown as T` は TypeScript の二段キャスト。インターフェースの全メンバーを実装していない
    // オブジェクトを強制的に T として扱う（Java の無検査キャストに近い）。テスト用スタブでよく使う手法。
  } as unknown as AcpSessionBridge & {
    events: RecordedEvent[];
    rememberCalls: BridgeWorkspaceMemoryRememberRequest[];
    forgetCalls: BridgeWorkspaceMemoryForgetRequest[];
    dreamCalls: number;
  };
}

// 【補足】プライマリ用ルート（/workspace/memory/...）を載せた express アプリを組み立てる。
// - auth: createMutationGate（serve/auth.ts）の設定。既定はトークン設定済み・認証任意。
// - lane: 既定では新しいレーンを作る。テストによっては事前に操作したレーン（ドレイン中など）を渡す。
// - routeOverrides: captureGenerationAssertion や isWorkspaceTrusted など任意の依存を上書きする。
// parseClientId / safeBody は server.ts 側の実装を簡略化して再現したもの（X-Qwen-Client-Id ヘッダーの形式チェックと
// ボディがオブジェクトでなければ空オブジェクトにする処理）。
function buildApp(
  bridge: AcpSessionBridge,
  auth: { tokenConfigured: boolean; requireAuth: boolean } = {
    tokenConfigured: true,
    requireAuth: false,
  },
  lane = new WorkspaceRememberTaskLane(bridge),
  routeOverrides: Partial<WorkspaceRememberRouteDeps> = {},
) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  mountWorkspaceMemoryRememberRoutes(app, {
    bridge,
    lane,
    mutate: createMutationGate(auth),
    parseClientId: (req, res) => {
      const raw = req.get('x-qwen-client-id');
      if (raw === undefined || raw === '') return undefined;
      if (raw.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(raw)) {
        res.status(400).json({
          error: '`X-Qwen-Client-Id` must be a non-empty token',
          code: 'invalid_client_id',
        });
        return null;
      }
      return raw;
    },
    safeBody: (req) => {
      const raw = req.body;
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        return Object.create(null) as Record<string, unknown>;
      }
      return raw as Record<string, unknown>;
    },
    ...routeOverrides,
  });
  return app;
}

describe('workspace memory remember routes', () => {
  // 【補足】ワークスペース指定付きルート（/workspaces/:workspace/memory/remember）が、resolveRouteDeps で解決した
  // セカンダリワークスペースのブリッジ・レーンにだけタスクを流し、プライマリには一切触れないことを確認する。
  // 複数ワークスペースを 1 デーモンで扱う構成で、別ワークスペースの記憶に書き込む事故を防ぐための検証。
  it('routes qualified remember tasks to the selected workspace lane', async () => {
    const primary = buildBridgeStub({});
    const secondary = buildBridgeStub({});
    const secondaryLane = new WorkspaceRememberTaskLane(
      secondary,
      '/work/secondary',
    );
    const app = express();
    app.use(express.json({ limit: '1mb' }));
    const mutate = createMutationGate({
      tokenConfigured: true,
      requireAuth: false,
    });
    const common = {
      parseClientId: () => undefined,
      safeBody: (req: express.Request) => req.body as Record<string, unknown>,
    };
    mountWorkspaceQualifiedMemoryRememberRoutes(app, {
      mutate,
      resolveRouteDeps: (req, res) => {
        if (req.params['workspace'] !== 'secondary-id') {
          res.status(400).json({ code: 'workspace_mismatch' });
          return null;
        }
        return {
          bridge: secondary,
          lane: secondaryLane,
          ...common,
        };
      },
    });

    const post = await request(app)
      .post('/workspaces/secondary-id/memory/remember')
      .send({ content: 'Secondary only' })
      .expect(202);
    await waitFor(() => secondary.rememberCalls.length === 1);

    await request(app)
      .get(`/workspaces/secondary-id/memory/remember/${post.body.taskId}`)
      .expect(200);
    expect(secondary.rememberCalls).toEqual([
      { content: 'Secondary only', contextMode: 'workspace' },
    ]);
    expect(primary.rememberCalls).toEqual([]);
  });

  // 【補足】remember の基本フロー: POST → 202（status=queued と UUID 形式の taskId）→ 非同期実行 → GET で completed。
  // ブリッジへ渡る引数、結果の要約（summary はレーン側で固定文言に正規化される）、
  // 送信元クライアント ID 付きの memory_changed イベント発行までを一通り検証する。
  it('queues and completes a hidden workspace remember task', async () => {
    const bridge = buildBridgeStub({ knownIds: ['client-1'] });
    const app = buildApp(bridge);

    const post = await request(app)
      .post('/workspace/memory/remember')
      .set('X-Qwen-Client-Id', 'client-1')
      .send({ content: 'Remember this', contextMode: 'clean' })
      .expect(202);

    expect(post.body).toMatchObject({
      status: 'queued',
      contextMode: 'clean',
    });
    const taskId = post.body.taskId as string;
    expect(taskId).toMatch(
      /^remember-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    await waitFor(() => bridge.rememberCalls.length === 1);
    await waitFor(() => bridge.events.length === 1);

    const get = await request(app)
      .get(`/workspace/memory/remember/${taskId}`)
      .set('X-Qwen-Client-Id', 'client-1')
      .expect(200);
    expect(get.body).toMatchObject({
      taskId,
      status: 'completed',
      contextMode: 'clean',
      result: {
        summary: 'Memory update completed.',
        touchedScopes: ['project'],
      },
    });
    expect(bridge.rememberCalls[0]).toEqual({
      content: 'Remember this',
      contextMode: 'clean',
    });
    expect(bridge.events[0]).toMatchObject({
      type: 'memory_changed',
      originatorClientId: 'client-1',
      data: {
        scope: 'managed',
        source: 'workspace_memory_remember',
        taskId,
        touchedScopes: ['project'],
      },
    });
  });

  // 【補足】forget の基本フロー。taskId が "forget-" で始まること、scope=user がブリッジとスナップショットに
  // 反映されること、削除結果（removedEntries 等）がそのまま返り、memory_changed が発行されることを確認する。
  it('queues and completes a hidden workspace forget task', async () => {
    const bridge = buildBridgeStub({
      knownIds: ['client-1'],
      forgetImpl: vi.fn(
        async (): Promise<BridgeWorkspaceMemoryForgetResult> => ({
          summary: 'forgot',
          removedEntries: [
            {
              topic: 'user',
              summary: 'old preference',
              filePath: '/mem/user/user.md',
            },
          ],
          touchedTopics: ['user', 'reference'],
          touchedScopes: ['user'],
        }),
      ),
    });
    const app = buildApp(bridge);

    const post = await request(app)
      .post('/workspace/memory/forget')
      .set('X-Qwen-Client-Id', 'client-1')
      .send({ query: 'old preference', scope: 'user' })
      .expect(202);

    const taskId = post.body.taskId as string;
    expect(taskId).toMatch(/^forget-/);
    await waitFor(() => bridge.forgetCalls.length === 1);
    await waitFor(() => bridge.events.length === 1);

    const get = await request(app)
      .get(`/workspace/memory/forget/${taskId}`)
      .set('X-Qwen-Client-Id', 'client-1')
      .expect(200);
    expect(get.body).toMatchObject({
      taskId,
      status: 'completed',
      scope: 'user',
      result: {
        summary: 'forgot',
        touchedTopics: ['user', 'reference'],
        touchedScopes: ['user'],
        removedEntries: [
          {
            topic: 'user',
            summary: 'old preference',
            filePath: '/mem/user/user.md',
          },
        ],
      },
    });
    expect(bridge.forgetCalls[0]).toEqual({
      query: 'old preference',
      scope: 'user',
    });
    expect(bridge.events[0]).toMatchObject({
      type: 'memory_changed',
      originatorClientId: 'client-1',
      data: {
        scope: 'managed',
        source: 'workspace_memory_forget',
        taskId,
        touchedScopes: ['user'],
      },
    });
  });

  // 【補足】scope 付き remember（project スコープ）が、ブリッジ呼び出しと GET のタスクスナップショットの両方に残ることを確認する。
  it('echoes a scoped remember back on the task snapshot', async () => {
    const bridge = buildBridgeStub({ knownIds: ['client-1'] });
    const app = buildApp(bridge);

    const post = await request(app)
      .post('/workspace/memory/remember')
      .set('X-Qwen-Client-Id', 'client-1')
      .send({ content: 'Remember this', scope: 'project' })
      .expect(202);
    const taskId = post.body.taskId as string;
    await waitFor(() => bridge.rememberCalls.length === 1);

    // The snapshot is the only place a polling client learns which scope the
    // daemon actually accepted: the enqueue response carries a task id, not
    // the request echo, so a scope silently dropped on the way into the lane
    // would be invisible until the write landed in the wrong store.
    //
    // 日本語
    // ポーリングするクライアントが「デーモンが実際に受け付けたスコープ」を知る手段はこのスナップショットだけ。
    // 投入時のレスポンスはタスク ID を返すだけでリクエスト内容をエコーしないため、レーンに入る途中で
    // スコープが黙って落とされても、書き込みが誤った保存先に入るまで誰も気付けない。
    const get = await request(app)
      .get(`/workspace/memory/remember/${taskId}`)
      .set('X-Qwen-Client-Id', 'client-1')
      .expect(200);
    expect(get.body).toMatchObject({ taskId, scope: 'project' });
    expect(bridge.rememberCalls[0]).toStrictEqual({
      content: 'Remember this',
      contextMode: 'workspace',
      scope: 'project',
    });
  });

  // 【補足】scope 未指定の remember では、ブリッジ引数とスナップショットに scope キー自体が存在しないことを確認する。
  // toStrictEqual は toEqual と違い「値が undefined のキー」も区別するため、この検証に使っている。
  it('omits scope from an unscoped remember rather than passing undefined', async () => {
    const bridge = buildBridgeStub({ knownIds: ['client-1'] });
    const app = buildApp(bridge);

    const post = await request(app)
      .post('/workspace/memory/remember')
      .set('X-Qwen-Client-Id', 'client-1')
      .send({ content: 'Remember this' })
      .expect(202);
    const taskId = post.body.taskId as string;
    await waitFor(() => bridge.rememberCalls.length === 1);

    // `toStrictEqual` is the point: an explicit `scope: undefined` reaching
    // the bridge reads as "a scope was requested" to anything that checks
    // for the key rather than its value, and automatic scope selection is
    // exactly the branch that must stay absent.
    //
    // 日本語
    // ここで `toStrictEqual` を使うことが肝心。明示的な `scope: undefined` がブリッジに届くと、値ではなく
    // キーの有無で判定するコードからは「スコープが指定された」と読めてしまう。スコープの自動選択は、
    // まさにそのキーが存在しないときの分岐なので、キーは確実に欠けていなければならない。
    expect(bridge.rememberCalls[0]).toStrictEqual({
      content: 'Remember this',
      contextMode: 'workspace',
    });
    const get = await request(app)
      .get(`/workspace/memory/remember/${taskId}`)
      .set('X-Qwen-Client-Id', 'client-1')
      .expect(200);
    expect(get.body).not.toHaveProperty('scope');
  });

  // 【補足】project スコープの forget がレーンを経由してブリッジへそのまま渡り、スナップショットにも残ることを確認する。
  it('passes a project-scoped forget through the lane and echoes it back', async () => {
    const bridge = buildBridgeStub({
      knownIds: ['client-1'],
      forgetImpl: vi.fn(
        async (): Promise<BridgeWorkspaceMemoryForgetResult> => ({
          summary: 'forgot',
          removedEntries: [
            {
              topic: 'project',
              summary: 'stale project note',
              filePath: '/mem/project/project.md',
            },
          ],
          touchedTopics: ['project'],
          touchedScopes: ['project'],
        }),
      ),
    });
    const app = buildApp(bridge);

    // The twin above pins 'user'. Forget is the destructive half of this
    // surface, so the scope that selects WHICH store gets deleted from must
    // be pinned for both values, not one.
    //
    // 日本語
    // 上の対になるテストは 'user' を固定している。forget はこの API の破壊的な側なので、
    // 「どの保存先から削除するか」を決めるスコープは片方だけでなく両方の値について固定（検証）する必要がある。
    const post = await request(app)
      .post('/workspace/memory/forget')
      .set('X-Qwen-Client-Id', 'client-1')
      .send({ query: 'stale project note', scope: 'project' })
      .expect(202);
    const taskId = post.body.taskId as string;
    await waitFor(() => bridge.forgetCalls.length === 1);

    const get = await request(app)
      .get(`/workspace/memory/forget/${taskId}`)
      .set('X-Qwen-Client-Id', 'client-1')
      .expect(200);
    expect(get.body).toMatchObject({
      taskId,
      status: 'completed',
      scope: 'project',
      result: { touchedScopes: ['project'] },
    });
    expect(bridge.forgetCalls[0]).toStrictEqual({
      query: 'stale project note',
      scope: 'project',
    });
  });

  // 【補足】scope 未指定の forget でも scope キーが漏れないことを確認する（remember 版と同じ契約）。
  it('omits scope from an unscoped forget rather than passing undefined', async () => {
    const bridge = buildBridgeStub({
      knownIds: ['client-1'],
      forgetImpl: vi.fn(
        async (): Promise<BridgeWorkspaceMemoryForgetResult> => ({
          summary: 'forgot',
          removedEntries: [],
          touchedTopics: [],
          touchedScopes: [],
        }),
      ),
    });
    const app = buildApp(bridge);

    const post = await request(app)
      .post('/workspace/memory/forget')
      .set('X-Qwen-Client-Id', 'client-1')
      .send({ query: 'anything' })
      .expect(202);
    const taskId = post.body.taskId as string;
    await waitFor(() => bridge.forgetCalls.length === 1);

    // Same contract as the remember twin: the omitted direction is a real
    // branch (`...(params.scope ? { scope } : {})` on both the task record
    // and the bridge call), and only a strict compare can catch it leaking
    // an undefined-valued key.
    //
    // 日本語
    // remember 側の対テストと同じ契約。省略される側も実際の分岐（タスクレコードとブリッジ呼び出しの両方にある
    // `...(params.scope ? { scope } : {})`）であり、値が undefined のキーが漏れることを検出できるのは厳密比較だけ。
    expect(bridge.forgetCalls[0]).toStrictEqual({ query: 'anything' });
    const get = await request(app)
      .get(`/workspace/memory/forget/${taskId}`)
      .set('X-Qwen-Client-Id', 'client-1')
      .expect(200);
    expect(get.body).not.toHaveProperty('scope');
  });

  // 【補足】remember エージェントが要求外のスコープに書き込んだ（code=remember_scope_mismatch）場合、
  // タスクが failed になり、専用の公開メッセージと詳細（details）が返ることを確認する。
  // mockRejectedValueOnce は 1 回目の呼び出しだけ指定のエラーで reject させる vitest の機能。
  it('surfaces a scope mismatch with its public message', async () => {
    const bridge = buildBridgeStub({
      rememberImpl: vi.fn().mockRejectedValueOnce(
        Object.assign(
          new Error('Remember agent wrote outside the requested user scope'),
          {
            code: 'remember_scope_mismatch',
          },
        ),
      ),
    });
    const app = buildApp(bridge);

    // The scope guard is the whole point of the scoped remember surface, and
    // its public message is the only thing a client can show: without this,
    // `remember_scope_mismatch` could fall through to the generic
    // remember-failed text and nobody would learn the write was refused for
    // crossing a scope boundary.
    //
    // 日本語
    // スコープガードこそがスコープ付き remember API の要であり、その公開メッセージはクライアントが表示できる唯一の情報。
    // この検証がないと `remember_scope_mismatch` が汎用の remember 失敗文言に埋もれてしまい、
    // 書き込みがスコープ境界をまたいだために拒否されたことを誰も知ることができない。
    const post = await request(app)
      .post('/workspace/memory/remember')
      .send({ content: 'cross-scope', scope: 'user' })
      .expect(202);
    await waitFor(() => bridge.rememberCalls.length === 1);
    await request(app)
      .get(`/workspace/memory/remember/${post.body.taskId}`)
      .expect(200)
      .expect((res) => {
        expect(res.body.status).toBe('failed');
        expect(res.body.error).toEqual({
          code: 'remember_scope_mismatch',
          message: 'Remember agent wrote outside the requested memory scope.',
          details: 'Remember agent wrote outside the requested user scope',
        });
      });
  });

  // 【補足】dream の基本フロー。ボディ不要で投入でき、taskId が "dream-" で始まり、結果が返ることを確認する。
  // memory_changed の touchedScopes はトピックから導出される（touchedScopesFromTopics）ため、
  // 'feedback','project' のトピックから ['user','project'] になる点も検証している。
  it('queues and completes a hidden workspace dream task', async () => {
    const bridge = buildBridgeStub({
      knownIds: ['client-1'],
      dreamImpl: vi.fn(
        async (): Promise<BridgeWorkspaceMemoryDreamResult> => ({
          summary: 'dreamed',
          touchedTopics: ['feedback', 'project'],
          dedupedEntries: 1,
        }),
      ),
    });
    const app = buildApp(bridge);

    const post = await request(app)
      .post('/workspace/memory/dream')
      .set('X-Qwen-Client-Id', 'client-1')
      .send({})
      .expect(202);

    const taskId = post.body.taskId as string;
    expect(taskId).toMatch(/^dream-/);
    await waitFor(() => bridge.dreamCalls === 1);
    await waitFor(() => bridge.events.length === 1);

    const get = await request(app)
      .get(`/workspace/memory/dream/${taskId}`)
      .set('X-Qwen-Client-Id', 'client-1')
      .expect(200);
    expect(get.body).toMatchObject({
      taskId,
      status: 'completed',
      result: {
        summary: 'dreamed',
        touchedTopics: ['feedback', 'project'],
        dedupedEntries: 1,
      },
    });
    expect(bridge.events[0]).toMatchObject({
      type: 'memory_changed',
      originatorClientId: 'client-1',
      data: {
        scope: 'managed',
        source: 'workspace_memory_dream',
        taskId,
        touchedScopes: ['user', 'project'],
      },
    });
  });

  // 【補足】トークン未設定で、信頼済みモード（ループバック信頼など）もゲートに渡されていない場合、
  // メモリタスクのルート（mutate({ strict: true })）が GET でも 401 token_required を返すことを確認する。
  // 記憶の読み書きは機密性が高いため、権限が確認できない要求には参照すら許さない。
  it('requires authority when trusted mode is omitted from the gate', async () => {
    const bridge = buildBridgeStub({});
    const app = buildApp(bridge, {
      tokenConfigured: false,
      requireAuth: false,
    });

    await request(app)
      .get('/workspace/memory/remember/remember-test')
      .expect(401)
      .expect((res) => {
        expect(res.body.code).toBe('token_required');
      });
  });

  // 【補足】入力検証をまとめて確認する:
  // 1. 空白のみ・上限超過の content → 400 invalid_content（前後空白は trim され、trim 後に上限ちょうどなら受理）
  // 2. 未知の contextMode → 400 invalid_context_mode
  // 3. 接続していないクライアント ID → 400 invalid_client_id（POST・GET とも）
  // 4. 存在しないタスク ID → 種類別の 404（remember/forget/dream_task_not_found）
  // 5. forget の空白のみ・上限超過 query → 400 invalid_query
  it('validates content, contextMode, client id, and unknown task ids', async () => {
    const bridge = buildBridgeStub({ knownIds: ['known'] });
    const app = buildApp(bridge);

    await request(app)
      .post('/workspace/memory/remember')
      .send({ content: '   ' })
      .expect(400)
      .expect((res) => expect(res.body.code).toBe('invalid_content'));
    await request(app)
      .post('/workspace/memory/remember')
      .send({ content: 'x'.repeat(64 * 1024 + 1) })
      .expect(400)
      .expect((res) => expect(res.body.code).toBe('invalid_content'));
    await request(app)
      .post('/workspace/memory/remember')
      .send({ content: ` ${'x'.repeat(MAX_REMEMBER_CONTENT_BYTES)} ` })
      .expect(202);
    await waitFor(() => bridge.rememberCalls.length === 1);
    expect(bridge.rememberCalls[0]?.content).toBe(
      'x'.repeat(MAX_REMEMBER_CONTENT_BYTES),
    );
    await request(app)
      .post('/workspace/memory/remember')
      .send({ content: 'x', contextMode: 'thread' })
      .expect(400)
      .expect((res) => expect(res.body.code).toBe('invalid_context_mode'));
    await request(app)
      .post('/workspace/memory/remember')
      .set('X-Qwen-Client-Id', 'missing')
      .send({ content: 'x' })
      .expect(400)
      .expect((res) => expect(res.body.code).toBe('invalid_client_id'));
    await request(app)
      .get('/workspace/memory/remember/remember-missing')
      .expect(404)
      .expect((res) => expect(res.body.code).toBe('remember_task_not_found'));
    await request(app)
      .post('/workspace/memory/forget')
      .send({ query: '   ' })
      .expect(400)
      .expect((res) => expect(res.body.code).toBe('invalid_query'));
    await request(app)
      .post('/workspace/memory/forget')
      .send({ query: 'x'.repeat(MAX_REMEMBER_CONTENT_BYTES + 1) })
      .expect(400)
      .expect((res) => expect(res.body.code).toBe('invalid_query'));
    await request(app)
      .get('/workspace/memory/forget/forget-missing')
      .expect(404)
      .expect((res) => expect(res.body.code).toBe('forget_task_not_found'));
    await request(app)
      .get('/workspace/memory/dream/dream-missing')
      .expect(404)
      .expect((res) => expect(res.body.code).toBe('dream_task_not_found'));
    await request(app)
      .get('/workspace/memory/remember/remember-missing')
      .set('X-Qwen-Client-Id', 'missing')
      .expect(400)
      .expect((res) => expect(res.body.code).toBe('invalid_client_id'));
  });

  // 【補足】forget の scope に "project"/"user" 以外を渡すと、タスク投入前に 400 invalid_scope で弾かれ、ブリッジが呼ばれないことを確認する。
  it('rejects an invalid forget scope before enqueuing the task', async () => {
    const bridge = buildBridgeStub({});
    const app = buildApp(bridge);

    await request(app)
      .post('/workspace/memory/forget')
      .send({ query: 'old preference', scope: 'global' })
      .expect(400)
      .expect((res) => expect(res.body.code).toBe('invalid_scope'));
    expect(bridge.forgetCalls).toHaveLength(0);
  });

  // 【補足】クライアント ID 付きで作ったタスクは、ID なしの要求や別クライアントからは 404（存在自体を隠す）、
  // 作成したクライアントからのみ 200 で見えることを確認する（タスク情報のクライアント間漏えい防止）。
  it('does not expose client-owned task status to other clients', async () => {
    const bridge = buildBridgeStub({ knownIds: ['client-1', 'client-2'] });
    const app = buildApp(bridge);

    const post = await request(app)
      .post('/workspace/memory/remember')
      .set('X-Qwen-Client-Id', 'client-1')
      .send({ content: 'Remember this' })
      .expect(202);
    const taskId = post.body.taskId as string;

    await request(app).get(`/workspace/memory/remember/${taskId}`).expect(404);
    await request(app)
      .get(`/workspace/memory/remember/${taskId}`)
      .set('X-Qwen-Client-Id', 'client-2')
      .expect(404);
    await request(app)
      .get(`/workspace/memory/remember/${taskId}`)
      .set('X-Qwen-Client-Id', 'client-1')
      .expect(200);
  });

  // 【補足】逆方向: クライアント ID なしで作ったタスクは、登録済みクライアントからは見えず、ID なしの要求からのみ見える。
  it('does not expose clientless task status to registered clients', async () => {
    const bridge = buildBridgeStub({ knownIds: ['client-1'] });
    const app = buildApp(bridge);

    const post = await request(app)
      .post('/workspace/memory/remember')
      .send({ content: 'Remember this' })
      .expect(202);
    const taskId = post.body.taskId as string;

    await request(app)
      .get(`/workspace/memory/remember/${taskId}`)
      .set('X-Qwen-Client-Id', 'client-1')
      .expect(404);
    await request(app).get(`/workspace/memory/remember/${taskId}`).expect(200);
  });

  // 【補足】forget タスクの ID を remember/dream の GET エンドポイントで引いても 404 になる（種類ごとに名前空間を分離）ことを確認する。
  it('does not expose a task through a different memory task endpoint', async () => {
    const bridge = buildBridgeStub({});
    const app = buildApp(bridge);

    const post = await request(app)
      .post('/workspace/memory/forget')
      .send({ query: 'old preference' })
      .expect(202);
    const taskId = post.body.taskId as string;

    await request(app).get(`/workspace/memory/remember/${taskId}`).expect(404);
    await request(app).get(`/workspace/memory/dream/${taskId}`).expect(404);
    await request(app).get(`/workspace/memory/forget/${taskId}`).expect(200);
  });

  // 【補足】クライアントが切断（knownIds から消える）した後は、そのクライアント ID でのポーリングが
  // 400 invalid_client_id になることを確認する。knownIds に渡した Set をそのまま clear() して切断を再現している。
  it('rejects task polling after the client detaches', async () => {
    const knownIds = new Set(['client-1']);
    const bridge = buildBridgeStub({ knownIds });
    const app = buildApp(bridge);

    const post = await request(app)
      .post('/workspace/memory/remember')
      .set('X-Qwen-Client-Id', 'client-1')
      .send({ content: 'Remember this' })
      .expect(202);

    knownIds.clear();

    await request(app)
      .get(`/workspace/memory/remember/${post.body.taskId}`)
      .set('X-Qwen-Client-Id', 'client-1')
      .expect(400)
      .expect((res) => expect(res.body.code).toBe('invalid_client_id'));
  });

  // 【補足】保留タスクの全体上限（MAX_PENDING=16）を検証する。1 件目を未完了の Promise で止めたまま 16 件積むと、
  // 17 件目は 429 remember_queue_full になる。最後に resolve して後続タスクを流し、テスト終了後に宙に浮かないようにする。
  it('rejects new tasks when the hidden remember queue is full', async () => {
    const pending = deferred<BridgeWorkspaceMemoryRememberResult>();
    const bridge = buildBridgeStub({
      rememberImpl: vi.fn(() => pending.promise),
    });
    const app = buildApp(bridge);

    for (let i = 0; i < 16; i++) {
      await request(app)
        .post('/workspace/memory/remember')
        .send({ content: `remember ${i}` })
        .expect(202);
    }
    await request(app)
      .post('/workspace/memory/remember')
      .send({ content: 'overflow' })
      .expect(429)
      .expect((res) => {
        expect(res.body.code).toBe('remember_queue_full');
      });

    pending.resolve({
      filesTouched: [],
      touchedScopes: [],
    });
  });

  // 【補足】forget/dream 用の副上限（MAX_NON_REMEMBER_PENDING=8）を検証する。forget を 8 件積むと dream は 429 になるが、
  // remember はまだ全体上限に余裕があるので 202 で受理される（削除・整理の集中で remember が枯渇しない設計）。
  it('reserves queue capacity for remember tasks when forget and dream burst', async () => {
    const pendingForget = deferred<BridgeWorkspaceMemoryForgetResult>();
    const bridge = buildBridgeStub({
      forgetImpl: vi.fn(() => pendingForget.promise),
    });
    const app = buildApp(bridge);

    for (let i = 0; i < 8; i++) {
      await request(app)
        .post('/workspace/memory/forget')
        .send({ query: `forget ${i}` })
        .expect(202);
    }

    await request(app).post('/workspace/memory/dream').send({}).expect(429);
    await request(app)
      .post('/workspace/memory/remember')
      .send({ content: 'remember still has capacity' })
      .expect(202);

    pendingForget.resolve({
      removedEntries: [],
      touchedTopics: [],
      touchedScopes: [],
    });
  });

  // 【補足】終了済みタスクの TTL（5 分）による削除を検証する。private な tasks マップへ型キャストで直接アクセスし、
  // updatedAt を 6 分前に書き換える。削除は新規投入時（evictTerminalTasks）に行われるため、
  // 書き換え直後はまだ取得でき、次の enqueue の後に消えていることを確認する。
  it('evicts terminal tasks after the TTL when new tasks are queued', async () => {
    const bridge = buildBridgeStub({});
    const lane = new WorkspaceRememberTaskLane(bridge);
    const first = lane.enqueue({
      content: 'old remember',
      contextMode: 'workspace',
    });
    await waitFor(() => lane.get(first.taskId)?.status === 'completed');

    const internalLane = lane as unknown as {
      tasks: Map<string, { updatedAt: string }>;
    };
    const firstRecord = internalLane.tasks.get(first.taskId);
    expect(firstRecord).toBeDefined();
    firstRecord!.updatedAt = new Date(Date.now() - 6 * 60_000).toISOString();

    expect(lane.get(first.taskId)).toBeDefined();
    lane.enqueue({
      content: 'fresh remember',
      contextMode: 'workspace',
    });

    expect(lane.get(first.taskId)).toBeUndefined();
  });

  // 【補足】ワークスペース削除時のレーン制御を検証する:
  // 1. beginDrain 中は enqueue が WorkspaceDrainingError を投げ、cancelDrain（削除の取り消し）で再び受け付ける。
  // 2. dispose すると未開始（queued）タスクは即 failed（workspace_removed）になり、保留数は実行中の 1 件だけになる。
  // 3. 実行中タスクはその後ブリッジが失敗しても workspace_removed で終わり、memory_changed は発行されず、
  //    待機していたタスクがブリッジに渡ることもない。
  it('rolls back the enqueue gate and fails queued tasks on disposal', async () => {
    const first = deferred<BridgeWorkspaceMemoryRememberResult>();
    const bridge = buildBridgeStub({
      rememberImpl: vi.fn(async () => first.promise),
    });
    const lane = new WorkspaceRememberTaskLane(bridge, '/work/remove-me');
    const running = lane.enqueue({
      content: 'running',
      contextMode: 'workspace',
    });
    const queued = lane.enqueue({
      content: 'queued',
      contextMode: 'workspace',
    });
    await waitFor(() => lane.get(running.taskId)?.status === 'running');

    lane.beginDrain();
    expect(() =>
      lane.enqueue({ content: 'blocked', contextMode: 'workspace' }),
    ).toThrow(WorkspaceDrainingError);
    lane.cancelDrain();
    const queuedAfterRollback = lane.enqueue({
      content: 'queued after rollback',
      contextMode: 'workspace',
    });

    lane.dispose();
    expect(lane.get(queued.taskId)).toMatchObject({
      status: 'failed',
      error: { code: 'workspace_removed' },
    });
    expect(lane.get(queuedAfterRollback.taskId)).toMatchObject({
      status: 'failed',
      error: { code: 'workspace_removed' },
    });
    expect(lane.pendingCount()).toBe(1);

    first.reject(new Error('bridge closed'));
    await waitFor(() => lane.get(running.taskId)?.status === 'failed');
    expect(lane.get(running.taskId)).toMatchObject({
      error: { code: 'workspace_removed' },
    });
    expect(bridge.events).toEqual([]);
    expect(bridge.rememberCalls.map((call) => call.content)).toEqual([
      'running',
    ]);
  });

  // 【補足】dispose 後にブリッジが「成功」で完了しても、結果は破棄され workspace_removed の失敗になり、
  // イベントも発行されないことを確認する（削除済みワークスペースの書き込み結果をクライアントに見せないため）。
  it('fails a successful bridge result that settles after disposal', async () => {
    const first = deferred<BridgeWorkspaceMemoryRememberResult>();
    const bridge = buildBridgeStub({
      rememberImpl: vi.fn(async () => first.promise),
    });
    const lane = new WorkspaceRememberTaskLane(bridge, '/work/remove-me');
    const running = lane.enqueue({
      content: 'running',
      contextMode: 'workspace',
    });
    await waitFor(() => lane.get(running.taskId)?.status === 'running');

    lane.dispose();
    first.resolve({ filesTouched: [], touchedScopes: [] });

    await waitFor(() => lane.get(running.taskId)?.status === 'failed');
    expect(lane.get(running.taskId)).toMatchObject({
      error: { code: 'workspace_removed' },
    });
    expect(bridge.events).toEqual([]);
  });

  // 【補足】ランタイム世代（generation）の検証。待機中タスクの assertGenerationOpen が、実行開始時点で
  // 「世代が閉じた（ランタイムが再起動・停止した）」と例外を投げれば、そのタスクはブリッジを呼ばずに failed になる。
  // 古いランタイム向けに受け付けたタスクが新しいランタイムで実行されるのを防ぐ。
  it('does not run a queued task after its runtime generation closes', async () => {
    const first = deferred<BridgeWorkspaceMemoryRememberResult>();
    const bridge = buildBridgeStub({
      rememberImpl: vi.fn(async () => first.promise),
    });
    const lane = new WorkspaceRememberTaskLane(bridge);
    const running = lane.enqueue({
      content: 'running',
      contextMode: 'workspace',
    });
    let generationClosed = false;
    const queued = lane.enqueue({
      content: 'stale queued task',
      contextMode: 'workspace',
      assertGenerationOpen: () => {
        if (generationClosed) throw new Error('generation closed');
      },
    });
    await waitFor(() => lane.get(running.taskId)?.status === 'running');

    generationClosed = true;
    first.resolve({ filesTouched: [], touchedScopes: [] });

    await waitFor(() => lane.get(queued.taskId)?.status === 'failed');
    expect(bridge.rememberCalls.map((call) => call.content)).toEqual([
      'running',
    ]);
  });

  // 【補足】直列実行の検証。1 件目が完了するまで 2 件目は開始されない（20ms 待っても starts は ['one'] のまま）。
  // 1 件目を resolve すると 2 件目が開始し、最終的に両方 completed、memory_changed は 2 回発行される。
  // 同じ MEMORY.md 等への同時書き込みを避けるための設計。
  it('runs hidden remember tasks serially within the remember lane', async () => {
    const first = deferred<BridgeWorkspaceMemoryRememberResult>();
    const second = deferred<BridgeWorkspaceMemoryRememberResult>();
    const starts: string[] = [];
    const bridge = buildBridgeStub({
      rememberImpl: vi.fn(async (req) => {
        starts.push(req.content);
        return req.content === 'one' ? first.promise : second.promise;
      }),
    });
    const app = buildApp(bridge);

    const postOne = await request(app)
      .post('/workspace/memory/remember')
      .send({ content: 'one' })
      .expect(202);
    const postTwo = await request(app)
      .post('/workspace/memory/remember')
      .send({ content: 'two' })
      .expect(202);

    await waitFor(() => starts.length === 1);
    expect(starts).toEqual(['one']);

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(starts).toEqual(['one']);

    first.resolve({
      summary: 'first',
      filesTouched: ['/mem/project/first.md'],
      touchedScopes: ['project'],
    });
    await waitFor(() => starts.length === 2);
    expect(starts).toEqual(['one', 'two']);

    second.resolve({
      summary: 'second',
      filesTouched: ['/mem/project/second.md'],
      touchedScopes: ['project'],
    });

    await request(app)
      .get(`/workspace/memory/remember/${postOne.body.taskId}`)
      .expect(200)
      .expect((res) => expect(res.body.status).toBe('completed'));
    await request(app)
      .get(`/workspace/memory/remember/${postTwo.body.taskId}`)
      .expect(200)
      .expect((res) => expect(res.body.status).toBe('completed'));
    expect(bridge.events).toHaveLength(2);
  });

  // 【補足】remember / forget / dream は種類が違っても 1 本のレーンで投入順に 1 件ずつ実行されることを確認する。
  it('serializes remember, forget, and dream tasks in one lane', async () => {
    const remember = deferred<BridgeWorkspaceMemoryRememberResult>();
    const forget = deferred<BridgeWorkspaceMemoryForgetResult>();
    const dream = deferred<BridgeWorkspaceMemoryDreamResult>();
    const starts: string[] = [];
    const bridge = buildBridgeStub({
      rememberImpl: vi.fn(async () => {
        starts.push('remember');
        return remember.promise;
      }),
      forgetImpl: vi.fn(async () => {
        starts.push('forget');
        return forget.promise;
      }),
      dreamImpl: vi.fn(async () => {
        starts.push('dream');
        return dream.promise;
      }),
    });
    const app = buildApp(bridge);

    await request(app)
      .post('/workspace/memory/remember')
      .send({ content: 'remember one' })
      .expect(202);
    await request(app)
      .post('/workspace/memory/forget')
      .send({ query: 'forget one' })
      .expect(202);
    await request(app).post('/workspace/memory/dream').send({}).expect(202);

    await waitFor(() => starts.length === 1);
    expect(starts).toEqual(['remember']);
    remember.resolve({ filesTouched: [], touchedScopes: [] });
    await waitFor(() => starts.length === 2);
    expect(starts).toEqual(['remember', 'forget']);
    forget.resolve({
      removedEntries: [],
      touchedTopics: [],
      touchedScopes: [],
    });
    await waitFor(() => starts.length === 3);
    expect(starts).toEqual(['remember', 'forget', 'dream']);
    dream.resolve({ touchedTopics: [], dedupedEntries: 0 });
  });

  // 【補足】remember エージェントが何もファイルを更新しなかった（filesTouched が空）場合、
  // 「記憶した」と誤解させないよう remember_no_update で failed にし、memory_changed も発行しないことを確認する。
  it('fails no-op remember results without publishing memory_changed', async () => {
    const bridge = buildBridgeStub({
      rememberImpl: vi.fn(async () => ({
        summary: 'nothing to save',
        filesTouched: [],
        touchedScopes: [],
      })),
    });
    const app = buildApp(bridge);

    const post = await request(app)
      .post('/workspace/memory/remember')
      .send({ content: 'no-op' })
      .expect(202);

    await waitFor(() => bridge.rememberCalls.length === 1);
    await request(app)
      .get(`/workspace/memory/remember/${post.body.taskId}`)
      .expect(200)
      .expect((res) =>
        expect(res.body).toMatchObject({
          status: 'failed',
          error: {
            code: 'remember_no_update',
            message: 'Remember agent did not update any memory.',
          },
        }),
      );
    expect(bridge.events).toHaveLength(0);
  });

  // 【補足】forget/dream は「該当なし・変更なし」でも正常完了（completed）とするが、変化がないので memory_changed は発行しない。
  // remember の no-op が失敗扱いなのと対照的な仕様である点に注意。
  it('does not publish memory_changed for no-op forget or dream results', async () => {
    const bridge = buildBridgeStub({
      forgetImpl: vi.fn(async () => ({
        summary: 'nothing matched',
        removedEntries: [],
        touchedTopics: [],
        touchedScopes: [],
      })),
      dreamImpl: vi.fn(async () => ({
        summary: 'nothing changed',
        touchedTopics: [],
        dedupedEntries: 0,
      })),
    });
    const app = buildApp(bridge);

    const forgetPost = await request(app)
      .post('/workspace/memory/forget')
      .send({ query: 'missing' })
      .expect(202);
    const dreamPost = await request(app)
      .post('/workspace/memory/dream')
      .send({})
      .expect(202);

    await waitFor(() => bridge.forgetCalls.length === 1);
    await waitFor(() => bridge.dreamCalls === 1);
    await request(app)
      .get(`/workspace/memory/forget/${forgetPost.body.taskId}`)
      .expect(200)
      .expect((res) => expect(res.body.status).toBe('completed'));
    await request(app)
      .get(`/workspace/memory/dream/${dreamPost.body.taskId}`)
      .expect(200)
      .expect((res) => expect(res.body.status).toBe('completed'));
    expect(bridge.events).toHaveLength(0);
  });

  // 【補足】memory_changed の発行（イベントバス）が例外を投げても、記憶の更新自体は成功しているのでタスクは completed のまま、
  // error も付かないことを確認する（通知失敗をタスク失敗に波及させない）。
  it('keeps the task completed when memory_changed publishing fails', async () => {
    const bridge = buildBridgeStub({
      publishImpl: vi.fn(() => {
        throw new Error('event bus failed');
      }),
    });
    const app = buildApp(bridge);

    const post = await request(app)
      .post('/workspace/memory/remember')
      .send({ content: 'remember this' })
      .expect(202);

    await waitFor(() => bridge.rememberCalls.length === 1);
    await request(app)
      .get(`/workspace/memory/remember/${post.body.taskId}`)
      .expect(200)
      .expect((res) => {
        expect(res.body.status).toBe('completed');
        expect(res.body.error).toBeUndefined();
      });
  });

  // 【補足】管理メモリが無効なワークスペースでは、remember の POST が投入前に 409 managed_memory_unavailable で拒否されることを確認する。
  it('returns 409 when managed memory is unavailable', async () => {
    const bridge = buildBridgeStub({
      available: false,
    });
    const app = buildApp(bridge);
    await request(app)
      .post('/workspace/memory/remember')
      .send({ content: 'remember me' })
      .expect(409)
      .expect((res) => {
        expect(res.body.code).toBe('managed_memory_unavailable');
      });
    expect(bridge.rememberCalls).toHaveLength(0);
  });

  // 【補足】forget は管理メモリの可否に関係なく実行できることを、available=false/true の両方で確認する
  // （it.each は配列の各値でテストを繰り返す機能。%s に値が埋め込まれる）。
  // 自動メモリを無効にした後でも、過去に保存した記憶を消せる必要があるため。
  it.each([false, true])(
    'runs forget with managed memory availability %s',
    async (available) => {
      const bridge = buildBridgeStub({ available });
      const app = buildApp(bridge);

      const post = await request(app)
        .post('/workspace/memory/forget')
        .send({ query: 'old preference' })
        .expect(202);

      await waitFor(() => bridge.forgetCalls.length === 1);
      await request(app)
        .get(`/workspace/memory/forget/${post.body.taskId}`)
        .expect(200)
        .expect((res) => {
          expect(res.body.status).toBe('completed');
          expect(res.body.result.removedEntries).toHaveLength(1);
        });
      expect(bridge.events).toHaveLength(1);
    },
  );

  // 【補足】管理メモリ無効かつ該当なしの forget は、summary 未指定でも既定文言（'No managed auto-memory entries matched.'）で
  // completed になり、イベントは発行されないことを確認する。
  it('completes a no-op forget while automatic memory is unavailable', async () => {
    const bridge = buildBridgeStub({
      available: false,
      forgetImpl: vi.fn(async () => ({
        removedEntries: [],
        touchedTopics: [],
        touchedScopes: [],
      })),
    });
    const app = buildApp(bridge);

    const post = await request(app)
      .post('/workspace/memory/forget')
      .send({ query: 'missing' })
      .expect(202);

    await waitFor(() => bridge.forgetCalls.length === 1);
    await request(app)
      .get(`/workspace/memory/forget/${post.body.taskId}`)
      .expect(200)
      .expect((res) => {
        expect(res.body).toMatchObject({
          status: 'completed',
          result: {
            summary: 'No managed auto-memory entries matched.',
            removedEntries: [],
            touchedTopics: [],
            touchedScopes: [],
          },
        });
      });
    expect(bridge.events).toHaveLength(0);
  });

  // 【補足】可否チェック（isWorkspaceMemoryRememberAvailable）自体が例外を投げた場合、種類別のコード
  // （remember_failed / dream_failed）で 500 を返し、どのタスクもブリッジに渡らないことを確認する。
  it('returns kind-specific error codes when the availability check throws', async () => {
    const bridge = buildBridgeStub({
      availableImpl: vi.fn().mockRejectedValue(new Error('bridge closed')),
    });
    const app = buildApp(bridge);
    await request(app)
      .post('/workspace/memory/remember')
      .send({ content: 'remember me' })
      .expect(500)
      .expect((res) => {
        expect(res.body.code).toBe('remember_failed');
      });
    await request(app)
      .post('/workspace/memory/dream')
      .send({})
      .expect(500)
      .expect((res) => {
        expect(res.body.code).toBe('dream_failed');
      });
    expect(bridge.rememberCalls).toHaveLength(0);
    expect(bridge.forgetCalls).toHaveLength(0);
    expect(bridge.dreamCalls).toBe(0);
  });

  // 【補足】可否チェックの await 中にランタイム世代が閉じた場合の競合を検証する。
  // 手順: 1) POST を送り可否チェックを Deferred で止める 2) closed=true にして世代を閉じる 3) チェックを失敗させる。
  // このとき「可否チェック失敗（500）」ではなく、世代が閉じたことを優先して 503 workspace_runtime_unavailable を返す。
  it('returns runtime unavailable when the generation closes during availability checking', async () => {
    const availability = deferred<boolean>();
    const availableImpl = vi.fn(() => availability.promise);
    const bridge = buildBridgeStub({ availableImpl });
    let closed = false;
    const app = buildApp(bridge, undefined, undefined, {
      captureGenerationAssertion: () => () => {
        if (closed) {
          throw Object.assign(new Error('closed'), {
            code: 'workspace_generation_closed',
          });
        }
      },
    });
    const responsePromise = request(app)
      .post('/workspace/memory/remember')
      .send({ content: 'remember me' })
      .then((response) => response);
    await waitFor(() => availableImpl.mock.calls.length === 1);
    closed = true;
    availability.reject(new Error('bridge closed'));

    const response = await responsePromise;
    expect(response.status).toBe(503);
    expect(response.body.code).toBe('workspace_runtime_unavailable');
  });

  // 【補足】未信頼ワークスペースでは、タスク GET がタスク検索（404 判定）より前に 403 untrusted_workspace で拒否されることを、
  // 3 種類それぞれで確認する（存在しない ID でも 404 ではなく 403 になる＝検索まで到達していない）。
  it.each(['remember', 'forget', 'dream'])(
    'rejects untrusted %s task reads before task lookup',
    async (kind) => {
      const bridge = buildBridgeStub({});
      const app = buildApp(bridge, undefined, undefined, {
        isWorkspaceTrusted: () => false,
      });

      const response = await request(app).get(
        `/workspace/memory/${kind}/missing`,
      );

      expect(response.status).toBe(403);
      expect(response.body.code).toBe('untrusted_workspace');
    },
  );

  // 【補足】ランタイム世代が既に閉じている場合も、タスク GET は検索前に 503 workspace_runtime_unavailable を返すことを確認する。
  it.each(['remember', 'forget', 'dream'])(
    'rejects closed-generation %s task reads before task lookup',
    async (kind) => {
      const bridge = buildBridgeStub({});
      const app = buildApp(bridge, undefined, undefined, {
        captureGenerationAssertion: () => () => {
          throw new Error('closed');
        },
      });

      const response = await request(app).get(
        `/workspace/memory/${kind}/missing`,
      );

      expect(response.status).toBe(503);
      expect(response.body.code).toBe('workspace_runtime_unavailable');
    },
  );

  // 【補足】投入時の例外から code を取り出す処理自体が失敗するケースを検証する。
  // どのプロパティを読んでも例外を投げる Proxy（ES の動的プロキシ。Java の java.lang.reflect.Proxy に近い）を
  // enqueue 系メソッドから投げさせ、それでも種類別の汎用コード（remember_failed 等）で 500 を返し、
  // 抽出失敗が warn ログに 1 回ずつ（計 3 回）記録されることを確認する。
  it('falls back to kind-specific codes when enqueue code extraction throws', async () => {
    mockDebugLogger.warn.mockClear();
    const bridge = buildBridgeStub({});
    const lane = new WorkspaceRememberTaskLane(bridge);
    const err = new Proxy(
      {},
      {
        get() {
          throw new Error('code getter failed');
        },
      },
    );
    vi.spyOn(lane, 'enqueue').mockImplementation(() => {
      throw err;
    });
    vi.spyOn(lane, 'enqueueForget').mockImplementation(() => {
      throw err;
    });
    vi.spyOn(lane, 'enqueueDream').mockImplementation(() => {
      throw err;
    });
    const app = buildApp(bridge, undefined, lane);

    await request(app)
      .post('/workspace/memory/remember')
      .send({ content: 'remember me' })
      .expect(500)
      .expect((res) => {
        expect(res.body).toEqual({
          error: 'Workspace memory remember failed.',
          code: 'remember_failed',
        });
      });
    await request(app)
      .post('/workspace/memory/forget')
      .send({ query: 'old preference' })
      .expect(500)
      .expect((res) => {
        expect(res.body).toEqual({
          error: 'Workspace memory forget failed.',
          code: 'forget_failed',
        });
      });
    await request(app)
      .post('/workspace/memory/dream')
      .send({})
      .expect(500)
      .expect((res) => {
        expect(res.body).toEqual({
          error: 'Workspace memory dream failed.',
          code: 'dream_failed',
        });
      });
    expect(mockDebugLogger.warn).toHaveBeenCalledTimes(3);
    expect(mockDebugLogger.warn).toHaveBeenCalledWith(
      'Failed to extract workspace memory error code:',
      { extractionError: 'code getter failed' },
    );
  });

  // 【補足】ドレイン中（削除処理中）のレーンへの投入は、WorkspaceDrainingError が 503 workspace_draining と
  // 固定の公開メッセージに変換されることを確認する。
  it('maps a draining workspace to a stable 503 response', async () => {
    const bridge = buildBridgeStub({});
    const lane = new WorkspaceRememberTaskLane(bridge, '/work/draining');
    lane.beginDrain();
    const app = buildApp(bridge, undefined, lane);

    await request(app)
      .post('/workspace/memory/remember')
      .send({ content: 'remember me' })
      .expect(503)
      .expect((res) => {
        expect(res.body).toEqual({
          error: 'Workspace runtime is being removed.',
          code: 'workspace_draining',
        });
      });
  });

  // 【補足】ブリッジ失敗のコード変換を 3 パターンで検証する:
  // 1. Error に code プロパティ（remember_path_escape）→ そのコードと公開メッセージ、details にエラーメッセージ。
  // 2. ACP の JSON-RPC エラー形式（data.errorKind）で managed_memory_unavailable → details は付けない
  //    （内部の設定パスなどを含みうるメッセージを外に出さないため）。
  // 3. data.errorKind が remember_timeout → タイムアウト用の公開メッセージ。
  it('records bridge failures with stable public error codes', async () => {
    const bridge = buildBridgeStub({
      rememberImpl: vi
        .fn()
        .mockRejectedValueOnce(
          Object.assign(new Error('agent wrote /tmp/outside'), {
            code: 'remember_path_escape',
          }),
        )
        .mockRejectedValueOnce({
          data: { errorKind: 'managed_memory_unavailable' },
          message: 'internal managed memory config path',
        })
        .mockRejectedValueOnce({
          data: { errorKind: 'remember_timeout' },
        }),
    });
    const app = buildApp(bridge);

    const first = await request(app)
      .post('/workspace/memory/remember')
      .send({ content: 'escape' })
      .expect(202);
    await waitFor(() => bridge.rememberCalls.length === 1);
    await request(app)
      .get(`/workspace/memory/remember/${first.body.taskId}`)
      .expect(200)
      .expect((res) => {
        expect(res.body.status).toBe('failed');
        expect(res.body.error).toEqual({
          code: 'remember_path_escape',
          message: 'Remember agent touched a path outside managed memory.',
          details: 'agent wrote /tmp/outside',
        });
      });

    const second = await request(app)
      .post('/workspace/memory/remember')
      .send({ content: 'unavailable' })
      .expect(202);
    await waitFor(() => bridge.rememberCalls.length === 2);
    await request(app)
      .get(`/workspace/memory/remember/${second.body.taskId}`)
      .expect(200)
      .expect((res) => {
        expect(res.body.status).toBe('failed');
        expect(res.body.error).toEqual({
          code: 'managed_memory_unavailable',
          message: 'Managed memory is unavailable for this daemon workspace.',
        });
      });

    const third = await request(app)
      .post('/workspace/memory/remember')
      .send({ content: 'timeout' })
      .expect(202);
    await waitFor(() => bridge.rememberCalls.length === 3);
    await request(app)
      .get(`/workspace/memory/remember/${third.body.taskId}`)
      .expect(200)
      .expect((res) => {
        expect(res.body.status).toBe('failed');
        expect(res.body.error).toEqual({
          code: 'remember_timeout',
          message: 'Workspace memory remember timed out.',
        });
      });
  });

  // 【補足】エラーメッセージに含まれる秘匿情報（Authorization: Bearer トークン）が、タスクの details と
  // デバッグログ（details・stack）の両方で `<redacted>` にマスクされ、生のトークン文字列がどこにも残らないことを確認する。
  it('logs sanitized details for task-lane failures', async () => {
    mockDebugLogger.error.mockClear();
    const bridge = buildBridgeStub({
      rememberImpl: vi
        .fn()
        .mockRejectedValue(
          new Error('Authorization: Bearer secret-token-value'),
        ),
    });
    const app = buildApp(bridge);

    const post = await request(app)
      .post('/workspace/memory/remember')
      .send({ content: 'secret' })
      .expect(202);
    await waitFor(() => bridge.rememberCalls.length === 1);
    await request(app)
      .get(`/workspace/memory/remember/${post.body.taskId}`)
      .expect(200)
      .expect((res) => {
        expect(res.body.status).toBe('failed');
        expect(res.body.error).toEqual({
          code: 'remember_failed',
          message: 'Workspace memory remember failed.',
          details: 'Authorization: <redacted>',
        });
      });

    expect(mockDebugLogger.error).toHaveBeenCalledWith(
      'Workspace memory remember task failed:',
      expect.objectContaining({
        taskId: post.body.taskId,
        code: 'remember_failed',
        details: 'Authorization: <redacted>',
        stack: expect.stringContaining('Authorization: <redacted>'),
      }),
    );
    expect(JSON.stringify(mockDebugLogger.error.mock.calls)).not.toContain(
      'secret-token-value',
    );
  });

  // 【補足】レーン実行中のブリッジ失敗が「読むと例外を投げる Proxy」だった場合でも、remember_failed にフォールバックし、
  // details は付けず、ログには '<details unavailable>' と抽出失敗の warn が記録されることを確認する。
  it('falls back when task-lane error code extraction throws', async () => {
    mockDebugLogger.error.mockClear();
    mockDebugLogger.warn.mockClear();
    const err = new Proxy(
      {},
      {
        get() {
          throw new Error('code getter failed');
        },
      },
    );
    const bridge = buildBridgeStub({
      rememberImpl: vi.fn().mockRejectedValue(err),
    });
    const app = buildApp(bridge);

    const post = await request(app)
      .post('/workspace/memory/remember')
      .send({ content: 'proxy failure' })
      .expect(202);
    await waitFor(() => bridge.rememberCalls.length === 1);
    await request(app)
      .get(`/workspace/memory/remember/${post.body.taskId}`)
      .expect(200)
      .expect((res) => {
        expect(res.body.status).toBe('failed');
        expect(res.body.error).toEqual({
          code: 'remember_failed',
          message: 'Workspace memory remember failed.',
        });
      });

    expect(mockDebugLogger.warn).toHaveBeenCalledWith(
      'Failed to extract workspace memory error code:',
      { extractionError: 'code getter failed' },
    );
    expect(mockDebugLogger.error).toHaveBeenCalledWith(
      'Workspace memory remember task failed:',
      expect.objectContaining({
        taskId: post.body.taskId,
        code: 'remember_failed',
        details: '<details unavailable>',
      }),
    );
  });

  // 【補足】forget / dream のブリッジ失敗がそれぞれ forget_failed / dream_failed として記録され、
  // 種類別のログメッセージ（'Workspace memory forget task failed:' 等）に details と stack が残ることを確認する。
  it('records forget and dream failures with kind-specific error codes', async () => {
    mockDebugLogger.error.mockClear();
    const bridge = buildBridgeStub({
      forgetImpl: vi.fn().mockRejectedValue(new Error('forget failed')),
      dreamImpl: vi.fn().mockRejectedValue(new Error('dream failed')),
    });
    const app = buildApp(bridge);

    const forgetPost = await request(app)
      .post('/workspace/memory/forget')
      .send({ query: 'old preference' })
      .expect(202);
    await waitFor(() => bridge.forgetCalls.length === 1);
    await request(app)
      .get(`/workspace/memory/forget/${forgetPost.body.taskId}`)
      .expect(200)
      .expect((res) => {
        expect(res.body.status).toBe('failed');
        expect(res.body.error).toEqual({
          code: 'forget_failed',
          message: 'Workspace memory forget failed.',
          details: 'forget failed',
        });
      });
    expect(mockDebugLogger.error).toHaveBeenCalledWith(
      'Workspace memory forget task failed:',
      expect.objectContaining({
        taskId: forgetPost.body.taskId,
        code: 'forget_failed',
        details: 'forget failed',
        stack: expect.stringContaining('forget failed'),
      }),
    );

    const dreamPost = await request(app)
      .post('/workspace/memory/dream')
      .send({})
      .expect(202);
    await waitFor(() => bridge.dreamCalls === 1);
    await request(app)
      .get(`/workspace/memory/dream/${dreamPost.body.taskId}`)
      .expect(200)
      .expect((res) => {
        expect(res.body.status).toBe('failed');
        expect(res.body.error).toEqual({
          code: 'dream_failed',
          message: 'Workspace memory dream failed.',
          details: 'dream failed',
        });
      });
    expect(mockDebugLogger.error).toHaveBeenCalledWith(
      'Workspace memory dream task failed:',
      expect.objectContaining({
        taskId: dreamPost.body.taskId,
        code: 'dream_failed',
        details: 'dream failed',
        stack: expect.stringContaining('dream failed'),
      }),
    );
  });
});
