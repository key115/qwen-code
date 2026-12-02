/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: packages/cli/src/serve/routes/scheduled-tasks.ts が登録する
// 定期実行タスク（scheduled task / cron タスク）の REST ルートを検証する大規模なユニットテスト。
// - registerScheduledTasksRoutes(): デーモンの束縛ワークスペース向け `/scheduled-tasks` ルート
//   （一覧・作成・PATCH 更新・削除・手動実行 run・実行履歴など）
// - registerWorkspaceQualifiedScheduledTasksRoutes(): `/workspaces/:workspace/scheduled-tasks` 版
// - createScheduledTaskWithExistingSession(): 既存セッションを紐付けて作成する関数
//   （packages/cli/src/serve/run-qwen-serve.ts の cron ツール連携から呼ばれる）
// - scheduledTaskSessionName(): タスク名から表示用セッション名を作る関数
// セッション ACP ブリッジは StubBridge（下で定義）で置き換え、cron ファイル（タスクの永続化先）は
// 一時ディレクトリへ向けた本物の core 実装（readCronTasks / updateCronTasks 等）で読み書きする。
// そのため「HTTP 応答」と「ディスク上の cron ファイル」「ブリッジに対する副作用（spawn/close）」の
// 3 点を突き合わせて検証するテストが多い。
import express from 'express';
import type { Request } from 'express';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import {
  MAX_CRON_TASK_ROUTING_ID_LENGTH,
  SessionService,
  SessionOrganizationService,
  Storage,
  getCronFilePath,
  readCronTasks,
  cronTaskLegacyDeletionId,
  removeCronTasks,
  updateCronTasks,
} from '@qwen-code/qwen-code-core';
import {
  SessionNotFoundError,
  SystemOverloadedError,
} from '@qwen-code/acp-bridge/bridgeErrors';
import type {
  BridgeClientRequestContext,
  CloseSessionOpts,
} from '@qwen-code/acp-bridge';
import {
  registerScheduledTasksRoutes,
  registerWorkspaceQualifiedScheduledTasksRoutes,
  createScheduledTaskWithExistingSession,
  scheduledTaskSessionName,
} from './scheduled-tasks.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { removeTasksForSessions } from '../scheduled-task-session-lifecycle.js';
import { ChannelDeliveryAuthorizationStore } from '../channel-delivery-authorization.js';
import { ConversationRuntimeActivityGate } from '../conversations/conversation-runtime-activity.js';

// 【補足】デーモンが標準エラーへ書くログ行をここに溜め、警告ログの内容を検証できるようにする。
// vi.mock() のファクトリは import より先に実行されるため、参照する配列は vi.hoisted() で先に作る。
const stderrLines = vi.hoisted(() => [] as string[]);

// 【補足】部分モック: 本物の stdioHelpers を展開し、writeStderrLine だけを配列への push に差し替える。
vi.mock('../../utils/stdioHelpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/stdioHelpers.js')>()),
  writeStderrLine: (line: string) => stderrLines.push(line),
}));

// 【補足】本番の server.ts が渡す safeBody と同等の簡易版。JSON ボディがオブジェクトでなければ {} を返す。
function safeBody(req: Request): Record<string, unknown> {
  return req.body && typeof req.body === 'object'
    ? (req.body as Record<string, unknown>)
    : {};
}

// 【補足】既存セッションの紐付け（bind）系テストで使う固定のセッション ID（UUID 形式）。
// CALLER = 呼び出し元セッション、MISSING = 存在しない、OTHER = 別ワークスペース等、
// BUSY = プロンプト実行中、SECONDARY = 2 つ目の正常セッション、という用途で使い分ける。
const CALLER_SESSION_ID = '10000000-0000-4000-8000-000000000001';
const MISSING_SESSION_ID = '10000000-0000-4000-8000-000000000002';
const OTHER_SESSION_ID = '10000000-0000-4000-8000-000000000003';
const BUSY_SESSION_ID = '10000000-0000-4000-8000-000000000004';
const SECONDARY_SESSION_ID = '10000000-0000-4000-8000-000000000005';

/** Stub session bridge: mints sequential fake session ids and records spawns /
 * closes so tests can assert binding and rollback without a real child. */
// セッションブリッジのスタブ: 連番の偽セッション ID を払い出し、spawn（生成）と close（終了）を
// 記録する。実際の子プロセスなしで、セッションの紐付けとロールバックを検証できるようにするため。
// 【補足】本物は packages/acp-bridge の HttpAcpBridge 相当（ACP で qwen 子プロセスと通信する）。
// ルートが使うメソッドだけを持ち、呼び出し内容を spawned / prompts / closed などの配列に記録する。
// failNext: 次の spawnOrAttach を失敗させる（true なら汎用エラー、Error ならその例外）
// modelApplied: モデル指定付き spawn の応答に modelApplied を含めるか
// persistenceError: ensureDefaultSessionPersisted（セッションのディスク永続化）を失敗させる
interface StubBridge {
  spawnOrAttach(req: {
    workspaceCwd: string;
    modelServiceId?: string;
    sessionScope?: 'single' | 'thread';
    parentSessionId?: string;
    sourceType?: string;
    sourceId?: string;
  }): Promise<{ sessionId: string; modelApplied?: boolean }>;
  sendPrompt(
    sessionId: string,
    req: { sessionId: string; prompt: Array<{ type: 'text'; text: string }> },
    signal?: AbortSignal,
    context?: { onPromptAdmitted?: () => void },
  ): Promise<unknown>;
  closeSession(
    sessionId: string,
    context?: BridgeClientRequestContext,
    opts?: CloseSessionOpts,
  ): Promise<unknown>;
  ensureDefaultSessionPersisted(sessionId: string): Promise<void>;
  updateSessionMetadata(
    sessionId: string,
    metadata: {
      displayName?: string;
      titleSource?: 'manual' | 'auto';
    },
  ): unknown;
  getSessionSummary(sessionId: string): {
    sessionId: string;
    workspaceCwd: string;
    hasActivePrompt: boolean;
    pendingInteractionCount?: number;
    parentSessionId?: string;
    sourceType?: string;
    sourceId?: string;
  };
  liveSessions: Map<
    string,
    {
      sessionId: string;
      workspaceCwd: string;
      hasActivePrompt: boolean;
      pendingInteractionCount?: number;
      parentSessionId?: string;
      sourceType?: string;
      sourceId?: string;
    }
  >;
  markSessionCatalogChanged: ReturnType<typeof vi.fn>;
  spawned: string[];
  spawnScopes: Array<'single' | 'thread' | undefined>;
  spawnSources: Array<{ sourceType?: string; sourceId?: string }>;
  spawnParents: Array<string | undefined>;
  spawnModels: Array<string | undefined>;
  prompts: Array<{ sessionId: string; text: string }>;
  closed: string[];
  closeOptions: Array<CloseSessionOpts | undefined>;
  persisted: string[];
  named: Array<{
    sessionId: string;
    displayName?: string;
    titleSource?: 'manual' | 'auto';
  }>;
  failNext: boolean | Error;
  modelApplied?: boolean;
  persistenceError?: Error;
}

// 【補足】StubBridge を生成する。spawnOrAttach は `sess-1`, `sess-2` … と連番の ID を払い出し、
// liveSessions（生存中セッションの表）に登録する。closeSession は表から削除し、
// getSessionSummary / ensureDefaultSessionPersisted は表に無い ID に SessionNotFoundError を投げる
// （本物のブリッジと同じ「存在しないセッション」の扱いを再現するため）。
function makeStubBridge(): StubBridge {
  let seq = 0;
  const bridge: StubBridge = {
    spawned: [],
    spawnScopes: [],
    spawnSources: [],
    spawnParents: [],
    spawnModels: [],
    prompts: [],
    closed: [],
    closeOptions: [],
    persisted: [],
    named: [],
    markSessionCatalogChanged: vi.fn(),
    failNext: false,
    liveSessions: new Map(),
    async spawnOrAttach(req) {
      if (bridge.failNext) {
        const error = bridge.failNext;
        bridge.failNext = false;
        throw error === true ? new Error('spawn failed') : error;
      }
      const sessionId = `sess-${++seq}`;
      bridge.spawned.push(sessionId);
      bridge.spawnScopes.push(req.sessionScope);
      bridge.spawnParents.push(req.parentSessionId);
      bridge.spawnModels.push(req.modelServiceId);
      bridge.spawnSources.push({
        ...(req.sourceType !== undefined ? { sourceType: req.sourceType } : {}),
        ...(req.sourceId !== undefined ? { sourceId: req.sourceId } : {}),
      });
      bridge.liveSessions.set(sessionId, {
        sessionId,
        workspaceCwd: req.workspaceCwd,
        hasActivePrompt: false,
        ...(req.sourceType !== undefined ? { sourceType: req.sourceType } : {}),
      });
      return {
        sessionId,
        ...(req.modelServiceId !== undefined &&
        bridge.modelApplied !== undefined
          ? { modelApplied: bridge.modelApplied }
          : {}),
      };
    },
    async sendPrompt(sessionId, req, _signal, context) {
      bridge.prompts.push({ sessionId, text: req.prompt[0]?.text ?? '' });
      context?.onPromptAdmitted?.();
      return { stopReason: 'end_turn' };
    },
    async closeSession(sessionId, _context, opts) {
      bridge.closed.push(sessionId);
      bridge.closeOptions.push(opts);
      bridge.liveSessions.delete(sessionId);
      return undefined;
    },
    async ensureDefaultSessionPersisted(sessionId: string) {
      if (bridge.persistenceError) throw bridge.persistenceError;
      if (!bridge.liveSessions.has(sessionId)) {
        throw new SessionNotFoundError(sessionId);
      }
      bridge.persisted.push(sessionId);
    },
    updateSessionMetadata(sessionId, metadata) {
      bridge.named.push({ sessionId, ...metadata });
      return metadata;
    },
    getSessionSummary(sessionId) {
      const summary = bridge.liveSessions.get(sessionId);
      if (!summary) throw new SessionNotFoundError(sessionId);
      return summary;
    },
  };
  return bridge;
}

// 【補足】テストで「既に存在するセッション」を用意するためのヘルパー。busy（プロンプト実行中）、
// 未解決のインタラクション数、親セッション、作成元（sourceType / sourceId）を指定できる。
function addLiveSession(
  bridge: StubBridge,
  sessionId: string,
  workspaceCwd: string,
  options: {
    busy?: boolean;
    pendingInteractionCount?: number;
    parentSessionId?: string;
    sourceType?: string;
    sourceId?: string;
  } = {},
): void {
  bridge.liveSessions.set(sessionId, {
    sessionId,
    workspaceCwd,
    hasActivePrompt: options.busy === true,
    ...(options.pendingInteractionCount !== undefined
      ? { pendingInteractionCount: options.pendingInteractionCount }
      : {}),
    ...(options.parentSessionId !== undefined
      ? { parentSessionId: options.parentSessionId }
      : {}),
    ...(options.sourceType ? { sourceType: options.sourceType } : {}),
    ...(options.sourceId ? { sourceId: options.sourceId } : {}),
  });
}

// 【補足】各テストが使う一式: Express アプリ、一時ディレクトリ（scratch）、ワークスペース、
// スタブブリッジ、セッション削除のスパイ、チャネル配信の認可ストア。
interface Harness {
  app: express.Application;
  scratch: string;
  workspace: string;
  bridge: StubBridge;
  cleanupSession: ReturnType<typeof vi.fn>;
  channelDeliveryAuthorizations: ChannelDeliveryAuthorizationStore;
}

// 【補足】テスト環境を組み立てる。
// - runtimeTrusted: undefined なら getRuntime を渡さない（ランタイム情報なしの単純構成）。
//   true/false を渡すと、その信頼状態のワークスペースランタイムを返す getRuntime と cleanupSession を渡す
// - generationGuard: ランタイムの「世代」ガード。ランタイムの入れ替え・終了中に closed になり、
//   assertOpen() が例外を投げる。途中で閉じるケースのテストで差し込む
// cleanupSession はロールバック時にルートから呼ばれ、セッションを閉じてディスクからも削除する。
async function makeHarness(
  runtimeTrusted?: boolean,
  generationGuard?: WorkspaceRuntime['generationGuard'],
): Promise<Harness> {
  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'sched-route-'));
  const workspace = path.join(scratch, 'workspace');
  await fsp.mkdir(workspace, { recursive: true });
  // The durable tasks file lands under the runtime base dir, not the real
  // ~/.qwen — redirect it into the scratch dir for the duration of the test.
  // 永続的なタスクファイルは実際の ~/.qwen ではなくランタイムのベースディレクトリ配下に置かれるので、
  // テストの間はそれを一時ディレクトリに向け直す。
  Storage.setRuntimeBaseDir(scratch);

  const bridge = makeStubBridge();
  const channelDeliveryAuthorizations = new ChannelDeliveryAuthorizationStore();
  const getRuntime =
    runtimeTrusted === undefined
      ? undefined
      : () =>
          ({
            workspaceId: 'primary',
            workspaceCwd: workspace,
            sessionRuntimeBaseDir: scratch,
            primary: true,
            trusted: runtimeTrusted,
            bridge,
            generationGuard,
          }) as unknown as WorkspaceRuntime;
  const cleanupSession = vi.fn(
    async (_runtime: WorkspaceRuntime, sessionId: string) => {
      await bridge.closeSession(sessionId);
      await new SessionService(workspace, {
        runtimeBaseDir: scratch,
      }).removeSession(sessionId);
    },
  );
  const app = express();
  app.use(express.json());
  registerScheduledTasksRoutes(app, {
    boundWorkspace: workspace,
    // Non-strict mutate is a passthrough (matches the loopback web-shell).
    // 非厳格な mutate は素通し（ループバック接続の Web Shell と同じ扱い）。
    mutate: () => (_req, _res, next) => next(),
    safeBody,
    bridge,
    channelDeliveryAuthorizations,
    ...(getRuntime ? { getRuntime, cleanupSession } : {}),
  });
  return {
    app,
    scratch,
    workspace,
    bridge,
    cleanupSession,
    channelDeliveryAuthorizations,
  };
}

// 【補足】ベースディレクトリの差し替えを元に戻し、一時ディレクトリを削除する。
async function teardown(h: Harness): Promise<void> {
  Storage.setRuntimeBaseDir(null);
  await fsp.rm(h.scratch, { recursive: true, force: true });
}

// 【補足】「cron ファイルへの書き込み（コミット）の最中に世代が閉じる」状況を作るガード。
// assertOpen() の 3 回目の呼び出しで queueMicrotask により（同期処理が終わった直後に）closed にする。
// これにより、書き込み自体は成功したが直後にランタイムが閉じた場合のロールバックを検証できる。
function closeGenerationDuringCronCommit(): WorkspaceRuntime['generationGuard'] {
  let open = true;
  let checks = 0;
  return {
    get closed() {
      return !open;
    },
    assertOpen() {
      checks += 1;
      if (!open) {
        throw Object.assign(new Error('generation closed'), {
          code: 'workspace_generation_closed',
        });
      }
      if (checks === 3) queueMicrotask(() => (open = false));
    },
    close() {
      open = false;
    },
  };
}

// 【補足】束縛ワークスペース向け `/scheduled-tasks` ルート全般のテスト。
// 各テストの前に新しいハーネス（一時ディレクトリ＋スタブブリッジ）を作り、後で削除する。
describe('scheduled-tasks routes', () => {
  let h: Harness;

  beforeEach(async () => {
    stderrLines.length = 0;
    h = await makeHarness();
  });

  afterEach(async () => {
    await teardown(h);
  });

  // 【補足】ワークスペースの信頼が取り消された（trusted: false）状態では、タスク作成を
  // 403 untrusted_workspace で拒否し、セッションも生成しないこと。
  it('rejects primary scheduled-task writes after trust is revoked', async () => {
    await teardown(h);
    h = await makeHarness(false);

    const res = await request(h.app)
      .post('/scheduled-tasks')
      .send({ cron: '* * * * *', prompt: 'blocked' });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('untrusted_workspace');
    expect(h.bridge.spawned).toHaveLength(0);
  });

  // 【補足】セッション生成（spawn）直後にランタイムの世代が閉じた場合、503
  // workspace_runtime_unavailable を返し、作ったばかりのセッションを cleanupSession で片付け、
  // cron ファイルも作らない（readFile が失敗する＝ファイルが存在しない）こと。
  // spawnOrAttach を包んで、本物の生成後に generationOpen = false にしている。
  it('returns 503 and removes the new session when generation closes after spawn', async () => {
    await teardown(h);
    let generationOpen = true;
    h = await makeHarness(true, {
      get closed() {
        return !generationOpen;
      },
      assertOpen() {
        if (!generationOpen) {
          throw Object.assign(new Error('generation closed'), {
            code: 'workspace_generation_closed',
          });
        }
      },
      close() {
        generationOpen = false;
      },
    });
    const spawn = h.bridge.spawnOrAttach.bind(h.bridge);
    h.bridge.spawnOrAttach = async (input) => {
      const session = await spawn(input);
      generationOpen = false;
      return session;
    };

    const res = await request(h.app)
      .post('/scheduled-tasks')
      .send({ cron: '* * * * *', prompt: 'stale' });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(h.cleanupSession).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceCwd: h.workspace }),
      'sess-1',
    );
    expect(h.bridge.closed).toEqual(['sess-1']);
    await expect(
      fsp.readFile(getCronFilePath(h.workspace), 'utf8'),
    ).rejects.toThrow();
  });

  // 【補足】タスク数上限の事前チェック中（assertOpen の 2 回目）に世代が閉じたら、
  // セッションを生成する前に 503 で中止すること（無駄な子セッションを作らない）。
  it('does not spawn a session when generation closes during the cap precheck', async () => {
    await teardown(h);
    let checks = 0;
    h = await makeHarness(true, {
      closed: false,
      assertOpen() {
        checks += 1;
        if (checks === 2) {
          throw Object.assign(new Error('generation closed'), {
            code: 'workspace_generation_closed',
          });
        }
      },
      close() {},
    });

    const res = await request(h.app)
      .post('/scheduled-tasks')
      .send({ cron: '* * * * *', prompt: 'stale' });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(h.bridge.spawned).toEqual([]);
  });

  // 【補足】cron ファイルへの書き込み後（assertOpen の 5 回目の直後）に世代が閉じた場合、
  // 書き込んだタスクを取り消し、生成したセッションも閉じる（全体をロールバックする）こと。
  it('rolls back the task and session when generation closes after commit', async () => {
    await teardown(h);
    let checks = 0;
    let generationOpen = true;
    h = await makeHarness(true, {
      get closed() {
        return !generationOpen;
      },
      assertOpen() {
        checks += 1;
        if (!generationOpen) {
          throw Object.assign(new Error('generation closed'), {
            code: 'workspace_generation_closed',
          });
        }
        if (checks === 5) {
          queueMicrotask(() => {
            generationOpen = false;
          });
        }
      },
      close() {
        generationOpen = false;
      },
    });

    const res = await request(h.app)
      .post('/scheduled-tasks')
      .send({ cron: '* * * * *', prompt: 'stale' });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(h.bridge.closed).toEqual(['sess-1']);
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  // 【補足】POST /scheduled-tasks の短縮ヘルパー。
  const create = (body: Record<string, unknown>) =>
    request(h.app).post('/scheduled-tasks').send(body);

  // 【補足】タスクが無い状態の一覧はバージョン付きの { v: 1, tasks: [] } になること。
  it('returns an empty list initially', async () => {
    const res = await request(h.app).get('/scheduled-tasks');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ v: 1, tasks: [] });
  });

  // 【補足】作成すると正規化されたビュー（recurring / enabled / sessionMode の既定値が埋まる）を
  // 201 で返し、一覧にも同じ ID で現れること。既定の sessionMode は 'persistent'（毎回同じセッション）。
  it('creates a task (normalized view) and lists it', async () => {
    const res = await create({
      name: 'Digest',
      cron: '30 12 * * 1-5',
      prompt: 'summarize the day',
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      name: 'Digest',
      cron: '30 12 * * 1-5',
      prompt: 'summarize the day',
      recurring: true,
      enabled: true,
      sessionMode: 'persistent',
    });
    expect(typeof res.body.id).toBe('string');

    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks).toHaveLength(1);
    expect(list.body.tasks[0].id).toBe(res.body.id);
  });

  // 【補足】ゲート（gate: 発火時にモデルを使わず先に実行するシェルコマンド。結果で実行可否を決める）付きの作成。
  // - 前後の空白は trim され、ビューには gate と gateStatus: null（まだ一度も評価されていない）が載る
  // - cron ファイルには gate に加え、同じ値の condition（ダウングレード用ヒューズ）も保存される。
  //   condition は旧バージョンのバイナリがゲート付きタスクを無条件に実行しないための互換フィールド
  // - ゲート無しのタスクはビュー上 gate: null になる
  it('creates a gated task: the view carries the gate, the file carries its downgrade fuse', async () => {
    const res = await create({
      cron: '*/2 * * * *',
      prompt: 'handle the events below',
      gate: '  ./probe.sh --gate  ',
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      gate: './probe.sh --gate',
      gateStatus: null,
      recurring: true,
      enabled: true,
    });
    const [stored] = await readCronTasks(h.workspace);
    expect(stored).toMatchObject({
      gate: './probe.sh --gate',
      condition: './probe.sh --gate',
    });
    const plain = await create({ cron: '0 9 * * *', prompt: 'p' });
    expect(plain.body).toMatchObject({ gate: null, gateStatus: null });
  });

  // 【補足】不正なゲートは 400 invalid_gate で拒否すること: 空文字・空白のみ、バックグラウンド実行（`&`）を
  // 含むもの（ラッパー経由も含む）、コメントのみ、長すぎる文字列（2049 文字）、文字列でない値。
  // また一回限り（recurring: false）のタスクへのゲートは 400 gate_requires_recurring。
  // どの場合もタスクもセッションも作られないこと。
  it('rejects an invalid gate and a gate on a one-shot, creating nothing', async () => {
    // The wrapper forms reach the same `backgroundsAnyPart` check as
    // `cron_create`: an `&` inside the script, behind a prefix too.
    // ラッパー形式（bash -c や nohup 経由）も `cron_create` ツールと同じ `backgroundsAnyPart`
    // チェックに到達する: スクリプト内部の `&` も、前置コマンドの後ろにあっても検出される。
    for (const gate of [
      '',
      '   ',
      'sleep 5 &',
      "bash -c './probe.sh &'",
      "nohup bash -c './probe.sh &'",
      '# waiting for the token',
      'x'.repeat(2049),
      7,
    ]) {
      const res = await create({ cron: '0 9 * * *', prompt: 'p', gate });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_gate');
    }
    const oneShot = await create({
      cron: '30 14 28 2 *',
      prompt: 'p',
      recurring: false,
      gate: './probe.sh',
    });
    expect(oneShot.status).toBe(400);
    expect(oneShot.body.code).toBe('gate_requires_recurring');
    expect(await readCronTasks(h.workspace)).toEqual([]);
    expect(h.bridge.spawned).toEqual([]);
  });

  // 【補足】PATCH でゲートを設定・置換・削除できることと、gateStatus（スケジューラーが記録する
  // ゲート評価結果）の扱いを検証する:
  // 1. 設定直後は gateStatus: null
  // 2. 同じコマンドのまま他フィールドを更新しても gateStatus は保持される
  // 3. 別のコマンドに置換すると gateStatus はリセットされ、condition も追随する
  // 4. ゲート付きのまま一回限りに変えようとすると 400 gate_requires_recurring
  // 5. gate: null で削除できる
  it('sets, replaces and clears a gate via PATCH, starting its status over', async () => {
    const created = await create({ cron: '*/2 * * * *', prompt: 'p' });
    const id = created.body.id as string;

    const set = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ gate: './probe.sh' });
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({ gate: './probe.sh', gateStatus: null });

    // A status the scheduler recorded for the old command does not describe
    // the new one.
    // 古いコマンドについてスケジューラーが記録した状態は、新しいコマンドの状態を表さない。
    // 【補足】ここでは updateCronTasks でスケジューラーが gateStatus を書いた状況を直接作っている。
    await updateCronTasks(h.workspace, (tasks) =>
      tasks.map((t) =>
        t.id === id
          ? {
              ...t,
              gateStatus: {
                lastAt: 1_700_000_000_000,
                lastOutcome: 'quiet',
                quietSinceDelivery: 3,
                consecutiveFailures: 0,
              },
            }
          : t,
      ),
    );
    const same = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ gate: './probe.sh', prompt: 'p2' });
    expect(same.body.gateStatus).toMatchObject({ quietSinceDelivery: 3 });
    const replaced = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ gate: './other.sh' });
    expect(replaced.body).toMatchObject({
      gate: './other.sh',
      gateStatus: null,
    });
    expect((await readCronTasks(h.workspace))[0]).toMatchObject({
      gate: './other.sh',
      condition: './other.sh',
    });

    const oneShot = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ recurring: false });
    expect(oneShot.status).toBe(400);
    expect(oneShot.body.code).toBe('gate_requires_recurring');

    const cleared = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ gate: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body).toMatchObject({ gate: null, gateStatus: null });
    const [stored] = await readCronTasks(h.workspace);
    expect(stored).not.toHaveProperty('gate');
    expect(stored).not.toHaveProperty('condition');
    expect(stored).not.toHaveProperty('gateStatus');

    const invalid = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ gate: 'sleep 5 &' });
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('invalid_gate');
  });

  // 【補足】旧デーモンや手編集で作られた「ゲート付きの一回限りタスク」が既にある場合の互換性:
  // 無効化や、変更していないフィールドの再送（同じ gate を含む）は通し、新しいゲートの設定だけを
  // 400 gate_requires_recurring で拒否する。gate: null での削除は可能で、condition も一緒に消えること。
  // seedTask（describe の後半で定義）で cron ファイルに直接タスクを書き込んで用意している。
  it('keeps an existing one-shot gated task editable and refuses only a new one-shot gate', async () => {
    // Such a task comes from an older daemon or a hand edit: other edits and
    // clearing the gate must still go through.
    // このようなタスクは古いデーモンや手作業での編集から来る: それ以外の編集やゲートの削除は
    // 引き続き通らなければならない。
    await seedTask({
      id: 'oneshot-gated',
      cron: '30 14 28 2 *',
      prompt: 'p',
      recurring: false,
      createdAt: 1_700_000_000_000,
      lastFiredAt: null,
      enabled: true,
      sessionId: 'sess-oneshot-gated',
      gate: './probe.sh',
      condition: './probe.sh',
    });
    const disable = await request(h.app)
      .patch('/scheduled-tasks/oneshot-gated')
      .send({ enabled: false });
    expect(disable.status).toBe(200);
    // A client that re-sends fields it did not change makes no new one-shot
    // gate either.
    // 変更していないフィールドを再送するクライアントも、新しい一回限りゲートを作ったことにはならない。
    const resent = await request(h.app)
      .patch('/scheduled-tasks/oneshot-gated')
      .send({ prompt: 'p2', gate: './probe.sh', recurring: false });
    expect(resent.status).toBe(200);
    const regate = await request(h.app)
      .patch('/scheduled-tasks/oneshot-gated')
      .send({ gate: './other.sh' });
    expect(regate.status).toBe(400);
    expect(regate.body.code).toBe('gate_requires_recurring');
    const cleared = await request(h.app)
      .patch('/scheduled-tasks/oneshot-gated')
      .send({ gate: null });
    expect(cleared.status).toBe(200);
    const [stored] = await readCronTasks(h.workspace);
    expect(stored).not.toHaveProperty('gate');
    expect(stored).not.toHaveProperty('condition');
    expect(stored).toMatchObject({ enabled: false, prompt: 'p2' });
  });

  // 【補足】旧形式のガード付きタスク（gate を持たず condition だけを持つ。廃止された isolated 実行モード＋
  // 前提条件の名残）に対しては、ゲートの設定・削除のどちらも 409 task_legacy_unsupported で拒否すること。
  // ゲート編集で condition が消えると、安全装置なしでプロンプトが実行されてしまうため。
  // 一覧ではこのタスクは enabled: false（実行不可）として見えること。
  it('refuses a gate edit on a legacy guarded task so its condition is never stripped', async () => {
    await seedTask({
      id: 'legacy-guard',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_000_000,
      enabled: true,
      sessionId: 'sess-legacy-guard',
      condition: 'only when files changed',
    });
    for (const body of [{ gate: './probe.sh' }, { gate: null }]) {
      const res = await request(h.app)
        .patch('/scheduled-tasks/legacy-guard')
        .send(body);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('task_legacy_unsupported');
    }
    const [stored] = await readCronTasks(h.workspace);
    expect(stored).toMatchObject({ condition: 'only when files changed' });
    expect(stored).not.toHaveProperty('gate');
    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks[0]).toMatchObject({ enabled: false, gate: null });
  });

  // 【補足】ゲート付きタスクを手動実行（POST /:id/run）すると、デーモンはゲートを自分では実行せず、
  // 「手動実行なのでゲートコマンドを自分で実行して判断せよ」という指示とコマンド本文をプロンプトに
  // 含めてモデルに送ること。プロンプトの末尾はタスク本来の指示文になる。
  it('asks the model to run the gate itself on a manual per-run fire', async () => {
    const created = await create({
      cron: '*/2 * * * *',
      prompt: 'review the next PR',
      sessionMode: 'per_run',
      gate: './probe.sh --gate',
    });
    expect(created.status).toBe(201);
    const run = await request(h.app).post(
      `/scheduled-tasks/${created.body.id}/run`,
    );
    expect(run.status).toBe(200);
    const text = h.bridge.prompts[0]?.text ?? '';
    expect(text).toContain('Trigger: manual');
    expect(text).toContain('Manual run of a gated scheduled task.');
    // Sent as written: permission rules match the command the model runs.
    // 書かれたとおりに送る: 権限ルールはモデルが実行するコマンドそのものに照合されるため。
    expect(text).toContain('\n./probe.sh --gate\n');
    expect(text).toMatch(/\n\nreview the next PR$/);
  });

  // 【補足】sessionMode: 'per_run' のタスクを手動実行すると、作成時に作られた「コントローラー」セッション
  // （spawned[0]）ではなく、その子として新しいセッション（spawned[1]）を生成して送ること。検証内容:
  // - 親は controllerSessionId、作成元は sourceId = `scheduled_task_run:<タスクID>`
  // - 表示名は「タスク名 · MM-DD HH:mm」（実行ごとに一覧で区別できるように）、titleSource: 'auto'
  // - プロンプトにはタスク名・ID・スケジュール・Trigger: manual などのヘッダーと本文が入る
  // - 応答と cron ファイルの runs（実行履歴）の最後の要素に子セッション ID が記録される
  it('dispatches each manual per-run fire into a fresh child session', async () => {
    const created = await create({
      name: 'Review PRs',
      cron: '0 * * * *',
      prompt: 'review the next PR',
      sessionMode: 'per_run',
    });
    expect(created.status).toBe(201);
    expect(created.body.sessionMode).toBe('per_run');
    const controllerSessionId = created.body.sessionId as string;

    const run = await request(h.app).post(
      `/scheduled-tasks/${created.body.id}/run`,
    );

    expect(run.status).toBe(200);
    const childSessionId = h.bridge.spawned[1]!;
    expect(childSessionId).not.toBe(controllerSessionId);
    expect(h.bridge.spawnParents[1]).toBe(controllerSessionId);
    expect(h.bridge.spawnSources[1]).toEqual({
      sourceType: 'default',
      sourceId: `scheduled_task_run:${created.body.id}`,
    });
    expect(h.bridge.named[1]).toEqual({
      sessionId: childSessionId,
      // Task label + local trigger time, so runs are told apart in the list.
      // タスク名＋ローカルの発火時刻。一覧で各実行を区別できるようにするため。
      displayName: expect.stringMatching(
        /^Review PRs · \d{2}-\d{2} \d{2}:\d{2}$/,
      ),
      titleSource: 'auto',
    });
    expect(h.bridge.prompts).toHaveLength(1);
    expect(h.bridge.prompts[0]).toMatchObject({ sessionId: childSessionId });
    expect(h.bridge.prompts[0]?.text).toContain('Scheduled task: Review PRs');
    expect(h.bridge.prompts[0]?.text).toContain(`Task ID: ${created.body.id}`);
    expect(h.bridge.prompts[0]?.text).toContain('Schedule: 0 * * * *');
    expect(h.bridge.prompts[0]?.text).toContain('Trigger: manual');
    expect(h.bridge.prompts[0]?.text).toContain(
      'This is a scheduled task run. Execute the instructions below now.',
    );
    expect(h.bridge.prompts[0]?.text).toMatch(/\n\nreview the next PR$/);
    expect(run.body.runs.at(-1)).toMatchObject({
      kind: 'manual',
      sessionId: childSessionId,
    });
    const stored = await readCronTasks(h.workspace);
    expect(stored[0]?.sessionMode).toBe('per_run');
    expect(stored[0]?.runs?.at(-1)?.sessionId).toBe(childSessionId);
  });

  // 【補足】per_run タスクに保存したモデル（modelServiceId）とセッショングループ（groupId）が、
  // 手動実行で生成する子セッションに適用されること: spawn 時にモデルを渡し、
  // SessionOrganizationService（セッションの整理情報）上で子セッションがそのグループに入り、
  // セッション一覧の変更通知（markSessionCatalogChanged）が出る。
  it('applies the saved model and group to each manual per-run session', async () => {
    const organization = new SessionOrganizationService(h.workspace);
    const group = await organization.createGroup({
      name: 'Automations',
      color: 'blue',
    });
    const created = await create({
      cron: '0 * * * *',
      prompt: 'review the next PR',
      sessionMode: 'per_run',
      modelServiceId: 'qwen-max(openai)',
      groupId: group.id,
    });

    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      modelServiceId: 'qwen-max(openai)',
      groupId: group.id,
    });
    const run = await request(h.app).post(
      `/scheduled-tasks/${created.body.id}/run`,
    );

    expect(run.status).toBe(200);
    const childSessionId = h.bridge.spawned[1]!;
    expect(h.bridge.spawnModels[1]).toBe('qwen-max(openai)');
    expect(
      (await organization.readSnapshot()).sessions.get(childSessionId),
    ).toMatchObject({ groupId: group.id });
    expect(h.bridge.markSessionCatalogChanged).toHaveBeenCalled();
  });

  // 【補足】保存されたグループが後から削除されていても実行自体は失敗させず、グループなしで子セッションを
  // 作ってプロンプトを送ること。グループに入れられなかった旨は警告ログ（stderr）に出る。
  it('runs without a group when the saved group was deleted', async () => {
    const organization = new SessionOrganizationService(h.workspace);
    const group = await organization.createGroup({
      name: 'Automations',
      color: 'blue',
    });
    const created = await create({
      cron: '0 * * * *',
      prompt: 'review the next PR',
      sessionMode: 'per_run',
      groupId: group.id,
    });
    await organization.deleteGroup(group.id);

    const run = await request(h.app).post(
      `/scheduled-tasks/${created.body.id}/run`,
    );

    expect(run.status).toBe(200);
    const childSessionId = h.bridge.spawned[1]!;
    expect(h.bridge.prompts).toContainEqual(
      expect.objectContaining({ sessionId: childSessionId }),
    );
    expect(
      (await organization.readSnapshot()).sessions.has(childSessionId),
    ).toBe(false);
    expect(stderrLines).toContainEqual(
      expect.stringMatching(/could not be assigned.*group not found/i),
    );
  });

  // 【補足】編集ダイアログは変更していないフィールドも再送してくる。削除済みのグループ ID が
  // 「現在の値と同じ」なら PATCH は通すこと（ユーザーがプロンプトを直せなくなるのを防ぐ）。
  // 一方、別の存在しないグループ ID への変更は 400 group_not_found で拒否する。
  it('edits a task when the dialog re-sends its deleted group', async () => {
    const organization = new SessionOrganizationService(h.workspace);
    const group = await organization.createGroup({
      name: 'Automations',
      color: 'blue',
    });
    const created = await create({
      cron: '0 * * * *',
      prompt: 'original prompt',
      sessionMode: 'per_run',
      groupId: group.id,
    });
    await organization.deleteGroup(group.id);

    const updated = await request(h.app)
      .patch(`/scheduled-tasks/${created.body.id}`)
      .send({
        prompt: 'updated prompt',
        sessionMode: 'per_run',
        groupId: group.id,
      });

    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({
      prompt: 'updated prompt',
      groupId: group.id,
    });

    const rejected = await request(h.app)
      .patch(`/scheduled-tasks/${created.body.id}`)
      .send({ groupId: 'another-missing-group' });

    expect(rejected.status).toBe(400);
    expect(rejected.body.code).toBe('group_not_found');
  });

  // 【補足】タスク自体が存在しないなら、グループの存在チェック（400）より先に 404 task_not_found を返すこと。
  it('answers 404, not group_not_found, when the task id does not exist', async () => {
    // The missing-group probe runs before the mutation, so without an
    // explicit ordering the handler's own 404 was masked by the 400.
    // グループ欠落の確認は更新処理より前に走るので、順序を明示しないと
    // ハンドラー自身の 404 が 400 に覆い隠されていた。
    const res = await request(h.app)
      .patch('/scheduled-tasks/no-such-task')
      .send({ groupId: 'missing-group' });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('task_not_found');
  });

  // 【補足】作成時に存在しないグループを指定したら、セッションを生成する前に 400 で拒否すること。
  it('rejects a missing group before creating the task session', async () => {
    const res = await create({
      cron: '0 * * * *',
      prompt: 'review the next PR',
      sessionMode: 'per_run',
      groupId: 'missing-group',
    });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('group_not_found');
    expect(h.bridge.spawned).toEqual([]);
  });

  // 【補足】per_run 用のルーティング項目（modelServiceId / groupId）の検証。セッション生成前に弾くこと:
  // - persistent モードでの指定 → 400 session_routing_requires_per_run（per_run 専用の項目のため）
  // - 空のモデル ID、改行を含むモデル ID → 400 invalid_model_service_id。改行はログ行の偽装
  //   （`qwen serve: forged` のような偽のログを差し込む攻撃）につながるため拒否する
  // - 上限（MAX_CRON_TASK_ROUTING_ID_LENGTH）を超える長さのグループ ID → 400 invalid_group_id
  it('validates per-run routing fields before creating the task session', async () => {
    const persistent = await create({
      cron: '0 * * * *',
      prompt: 'review the next PR',
      sessionMode: 'persistent',
      modelServiceId: 'qwen-max(openai)',
    });
    const emptyModel = await create({
      cron: '0 * * * *',
      prompt: 'review the next PR',
      sessionMode: 'per_run',
      modelServiceId: '',
    });
    const longGroup = await create({
      cron: '0 * * * *',
      prompt: 'review the next PR',
      sessionMode: 'per_run',
      groupId: 'g'.repeat(MAX_CRON_TASK_ROUTING_ID_LENGTH + 1),
    });
    const unsafeModel = await create({
      cron: '0 * * * *',
      prompt: 'review the next PR',
      sessionMode: 'per_run',
      modelServiceId: 'model\nqwen serve: forged',
    });

    expect(persistent.status).toBe(400);
    expect(persistent.body.code).toBe('session_routing_requires_per_run');
    expect(emptyModel.status).toBe(400);
    expect(emptyModel.body.code).toBe('invalid_model_service_id');
    expect(longGroup.status).toBe(400);
    expect(longGroup.body.code).toBe('invalid_group_id');
    expect(unsafeModel.status).toBe(400);
    expect(unsafeModel.body.code).toBe('invalid_model_service_id');
    expect(h.bridge.spawned).toEqual([]);
  });

  // 【補足】PATCH で per_run のモデル・グループを設定できること、改行入りのグループ ID は拒否すること、
  // そして persistent モードへ切り替えると両者が自動的に null（クリア）になること。
  it('updates and clears per-run model and group routing', async () => {
    const organization = new SessionOrganizationService(h.workspace);
    const group = await organization.createGroup({
      name: 'Automations',
      color: 'blue',
    });
    const created = await create({
      cron: '0 * * * *',
      prompt: 'review the next PR',
      sessionMode: 'per_run',
    });

    const updated = await request(h.app)
      .patch(`/scheduled-tasks/${created.body.id}`)
      .send({
        modelServiceId: 'qwen-max(openai)',
        groupId: group.id,
      });

    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({
      modelServiceId: 'qwen-max(openai)',
      groupId: group.id,
    });

    const unsafeGroup = await request(h.app)
      .patch(`/scheduled-tasks/${created.body.id}`)
      .send({ groupId: 'group\nqwen serve: forged' });
    expect(unsafeGroup.status).toBe(400);
    expect(unsafeGroup.body.code).toBe('invalid_group_id');

    const persistent = await request(h.app)
      .patch(`/scheduled-tasks/${created.body.id}`)
      .send({ sessionMode: 'persistent' });
    expect(persistent.status).toBe(200);
    expect(persistent.body).toMatchObject({
      sessionMode: 'persistent',
      modelServiceId: null,
      groupId: null,
    });
  });

  // 【補足】一回限り（recurring: false）のタスクは実行時に cron ファイルから取り除かれる（消費される）。
  // 子セッションの生成に失敗した場合（failNext）は 500 scheduled_task_session_dispatch_failed を返し、
  // タスクを一時停止（enabled: false）の状態で元に戻すこと。実行履歴には sessionDispatchFailed: true が残る。
  // 戻さないと、一度も実行されていないタスクが失われてしまうため。
  it('restores a per-run one-shot when fresh-session admission fails', async () => {
    const created = await create({
      cron: '0 0 1 1 *',
      prompt: 'run once',
      recurring: false,
      sessionMode: 'per_run',
    });
    h.bridge.failNext = true;

    const run = await request(h.app).post(
      `/scheduled-tasks/${created.body.id}/run`,
    );

    expect(run.status).toBe(500);
    expect(run.body.code).toBe('scheduled_task_session_dispatch_failed');
    const stored = await readCronTasks(h.workspace);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      id: created.body.id,
      recurring: false,
      sessionMode: 'per_run',
      enabled: false,
    });
    expect(stored[0]?.runs).toHaveLength(1);
    expect(stored[0]?.runs?.[0]).toMatchObject({
      kind: 'manual',
      sessionDispatchFailed: true,
    });
  });

  // 【補足】背景: 一回限りタスクの復元処理（scheduled-tasks.ts の restoreConsumedOneShot()）は、
  // cron ファイル層が記録する「削除世代（deletion generation）」を消費時と復元時で比べ、その間に
  // 誰かが同じタスクを削除していれば復元しない（ユーザーの削除を勝手に復活させないため）。
  // このテストでは、ディスパッチ中（タスクは消費済みでファイルは空）に「別の所有者（aaaa…）」を
  // expectedSessionId に指定した削除を送る。それは 404 で何も削除せず、削除世代も 0 のままなので、
  // 復元を拒否する理由にならず、タスクは enabled: false で元に戻ること。
  // spawnOrAttach を mockImplementationOnce で包み、ディスパッチの「途中」に割り込む操作を再現している。
  // ?expectedSessionId= は「このセッションに紐付いたタスク」を指定して操作対象を一意にするクエリ。
  it('does not let a failed owner delete veto one-shot restoration', async () => {
    addLiveSession(
      h.bridge,
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      h.workspace,
    );
    addLiveSession(
      h.bridge,
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      h.workspace,
    );
    const owned = await create({
      cron: '0 0 1 1 *',
      prompt: 'owned one-shot',
      recurring: false,
      sessionMode: 'per_run',
      sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    });
    expect(owned.status).toBe(201);
    const withFailedDispatch = await request(h.app)
      .patch(`/scheduled-tasks/${owned.body.id}`)
      .query({ expectedSessionId: owned.body.sessionId })
      .send({ modelServiceId: 'missing-model' });
    expect(withFailedDispatch.status).toBe(200);
    const id = owned.body.id as string;
    const spawnOrAttach = h.bridge.spawnOrAttach.bind(h.bridge);
    let tasksDuringDispatch: Awaited<ReturnType<typeof readCronTasks>> = [];
    let genBeforeDelete: number | undefined;
    let staleDeleteStatus: number | undefined;
    let genAfterDelete: number | undefined;
    vi.spyOn(h.bridge, 'spawnOrAttach').mockImplementationOnce(async (req) => {
      const child = await spawnOrAttach(req);
      tasksDuringDispatch = await readCronTasks(h.workspace);
      // 【補足】書き込みを伴わない updateCronTasks で、このタスク ID の削除世代を読み取るヘルパー。
      const readGen = async () => {
        let generation: number | undefined;
        await updateCronTasks(h.workspace, (tasks) => tasks, {
          observeDeletionIds: [id],
          onDeletionGenerations: (generations) => {
            generation = generations.get(id);
          },
        });
        return generation;
      };
      genBeforeDelete = await readGen();
      const staleDelete = await request(h.app)
        .delete(`/scheduled-tasks/${id}`)
        .query({
          expectedSessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        });
      staleDeleteStatus = staleDelete.status;
      genAfterDelete = await readGen();
      return { ...child, modelApplied: false };
    });

    const run = await request(h.app)
      .post(`/scheduled-tasks/${id}/run`)
      .query({ expectedSessionId: owned.body.sessionId });

    expect(tasksDuringDispatch).toEqual([]);
    expect(genBeforeDelete).toBe(0);
    expect(staleDeleteStatus).toBe(404);
    expect(genAfterDelete).toBe(0);
    expect(run.status).toBe(500);
    expect(run.body.code).toBe('scheduled_task_session_dispatch_failed');
    expect(await readCronTasks(h.workspace)).toEqual([
      expect.objectContaining({
        id,
        prompt: 'owned one-shot',
        sessionId: owned.body.sessionId,
        enabled: false,
        sessionMode: 'per_run',
      }),
    ]);
  });

  // 【補足】所有者指定（expectedSessionId 付き）で実行して一回限りタスクを消費した後、ディスパッチ中に
  // 所有者指定なしの旧形式（legacy）削除が来た場合: 削除は対象が無いので 404 だが、旧形式の削除キーに
  // 削除世代（1）が記録される。これはユーザーの削除意図とみなされ、ディスパッチ失敗後も復元しないこと。
  // 子セッションはタスクの紐付けセッションを親として生成されることも確認している。
  it('honours a legacy bare delete after consuming an owner-qualified run', async () => {
    const created = await create({
      cron: '0 0 1 1 *',
      prompt: 'owner-qualified consumed delete',
      recurring: false,
      sessionMode: 'per_run',
      modelServiceId: 'missing-model',
    });
    expect(created.status).toBe(201);
    const originalSpawn = h.bridge.spawnOrAttach.bind(h.bridge);
    let childSessionId: string | undefined;
    let spawnParentSessionId: string | undefined;
    let tasksDuringDispatch: Awaited<ReturnType<typeof readCronTasks>> = [];
    let deleteStatus: number | undefined;
    let bareDeletionGeneration: number | undefined;
    vi.spyOn(h.bridge, 'spawnOrAttach').mockImplementationOnce(async (req) => {
      const child = await originalSpawn(req);
      childSessionId = child.sessionId;
      spawnParentSessionId = req.parentSessionId;
      tasksDuringDispatch = await readCronTasks(h.workspace);
      const deleted = await request(h.app).delete(
        `/scheduled-tasks/${created.body.id}`,
      );
      deleteStatus = deleted.status;
      await updateCronTasks(h.workspace, (tasks) => tasks, {
        observeDeletionIds: [created.body.id],
        onDeletionGenerations: (generations) => {
          bareDeletionGeneration = generations.get(created.body.id);
        },
      });
      return { ...child, modelApplied: false };
    });

    const run = await request(h.app)
      .post(`/scheduled-tasks/${created.body.id}/run`)
      .query({ expectedSessionId: created.body.sessionId });

    expect(childSessionId).not.toBe(created.body.sessionId);
    expect(spawnParentSessionId).toBe(created.body.sessionId);
    expect(tasksDuringDispatch).toEqual([]);
    expect(deleteStatus).toBe(404);
    expect(bareDeletionGeneration).toBe(1);
    expect(run.status).toBe(500);
    expect(run.body.code).toBe('scheduled_task_session_dispatch_failed');
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  // 【補足】ディスパッチ中に同じ所有者が再度削除した場合（404 だが、[セッションID, タスクID] の
  // JSON を削除キーとする世代が 1 になる）は、ユーザーの削除を尊重して復元しないこと。
  it('does not restore a consumed one-shot after its owner deletes it again', async () => {
    addLiveSession(
      h.bridge,
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      h.workspace,
    );
    const owned = await create({
      cron: '0 0 1 1 *',
      prompt: 'same-owner consumed delete',
      recurring: false,
      sessionMode: 'per_run',
      sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    });
    expect(owned.status).toBe(201);
    const patched = await request(h.app)
      .patch(`/scheduled-tasks/${owned.body.id}`)
      .query({ expectedSessionId: owned.body.sessionId })
      .send({ modelServiceId: 'missing-model' });
    expect(patched.status).toBe(200);
    const originalSpawn = h.bridge.spawnOrAttach.bind(h.bridge);
    let tasksDuringDispatch: Awaited<ReturnType<typeof readCronTasks>> = [];
    let duplicateDeleteStatus: number | undefined;
    let ownerDeletionGeneration: number | undefined;
    vi.spyOn(h.bridge, 'spawnOrAttach').mockImplementationOnce(async (req) => {
      const child = await originalSpawn(req);
      tasksDuringDispatch = await readCronTasks(h.workspace);
      const duplicateDelete = await request(h.app)
        .delete(`/scheduled-tasks/${owned.body.id}`)
        .query({ expectedSessionId: owned.body.sessionId });
      duplicateDeleteStatus = duplicateDelete.status;
      const deletionKey = JSON.stringify([owned.body.sessionId, owned.body.id]);
      await updateCronTasks(h.workspace, (tasks) => tasks, {
        observeDeletionIds: [deletionKey],
        onDeletionGenerations: (generations) => {
          ownerDeletionGeneration = generations.get(deletionKey);
        },
      });
      return { ...child, modelApplied: false };
    });

    const run = await request(h.app)
      .post(`/scheduled-tasks/${owned.body.id}/run`)
      .query({ expectedSessionId: owned.body.sessionId });

    expect(tasksDuringDispatch).toEqual([]);
    expect(duplicateDeleteStatus).toBe(404);
    expect(ownerDeletionGeneration).toBe(1);
    expect(run.status).toBe(500);
    expect(run.body.code).toBe('scheduled_task_session_dispatch_failed');
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  // 【補足】it.each はパラメーター化テスト（JUnit の @ParameterizedTest に相当）。`$scenario` が
  // テスト名に埋め込まれる。`as const` で各要素をリテラル型として扱わせている。
  // 削除履歴が失われた場合は「削除されたかどうか判断できない」ので、安全側（復元しない）に倒すこと:
  // - corrupt-rebuild: 削除履歴ファイル（`<cronファイル>.deletions`）が壊れて作り直された → 復元しない
  // - eviction: 10,000 件の無関係な削除で古い履歴が上限超過により追い出された → 復元しない
  // - intact-no-delete / intact-unrelated-delete: 履歴が無傷なら（無関係な削除があっても）復元する
  it.each([
    { scenario: 'corrupt-rebuild', expectRestored: false },
    { scenario: 'eviction', expectRestored: false },
    { scenario: 'intact-no-delete', expectRestored: true },
    { scenario: 'intact-unrelated-delete', expectRestored: true },
  ] as const)(
    'rejects failed-dispatch restoration when deletion history is lost ($scenario)',
    async ({ scenario, expectRestored }) => {
      addLiveSession(
        h.bridge,
        'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        h.workspace,
      );
      const owned = await create({
        cron: '0 0 1 1 *',
        prompt: `one-shot ${scenario}`,
        recurring: false,
        sessionMode: 'per_run',
        sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        modelServiceId: 'missing-model',
      });
      expect(owned.status).toBe(201);
      const originalSpawn = h.bridge.spawnOrAttach.bind(h.bridge);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      let tasksDuringDispatch: Awaited<ReturnType<typeof readCronTasks>> = [];
      let deleteStatus: number | undefined;
      vi.spyOn(h.bridge, 'spawnOrAttach').mockImplementationOnce(
        async (req) => {
          const child = await originalSpawn(req);
          tasksDuringDispatch = await readCronTasks(h.workspace);
          if (scenario === 'corrupt-rebuild') {
            const deleted = await request(h.app)
              .delete(`/scheduled-tasks/${owned.body.id}`)
              .query({ expectedSessionId: owned.body.sessionId });
            deleteStatus = deleted.status;
            await fsp.writeFile(
              `${getCronFilePath(h.workspace)}.deletions`,
              '{corrupt',
            );
            await updateCronTasks(h.workspace, (tasks) => tasks, {
              deletionIds: ['unrelated-after-corrupt'],
            });
          } else if (scenario === 'eviction') {
            const deleted = await request(h.app)
              .delete(`/scheduled-tasks/${owned.body.id}`)
              .query({ expectedSessionId: owned.body.sessionId });
            deleteStatus = deleted.status;
            await updateCronTasks(h.workspace, (tasks) => tasks, {
              deletionIds: Array.from(
                { length: 10_000 },
                (_, i) => `evict-route-${i}`,
              ),
            });
          } else if (scenario === 'intact-unrelated-delete') {
            await updateCronTasks(h.workspace, (tasks) => tasks, {
              deletionIds: ['unrelated-intact'],
            });
          }
          return { ...child, modelApplied: false };
        },
      );

      let runStatus: number | undefined;
      let runCode: string | undefined;
      try {
        const run = await request(h.app)
          .post(`/scheduled-tasks/${owned.body.id}/run`)
          .query({ expectedSessionId: owned.body.sessionId });
        runStatus = run.status;
        runCode = run.body.code;
      } finally {
        warn.mockRestore();
      }

      expect(tasksDuringDispatch).toEqual([]);
      if (scenario === 'corrupt-rebuild' || scenario === 'eviction') {
        expect(deleteStatus).toBe(404);
      }
      expect(runStatus).toBe(500);
      expect(runCode).toBe('scheduled_task_session_dispatch_failed');

      const remaining = await readCronTasks(h.workspace);
      if (expectRestored) {
        expect(remaining).toHaveLength(1);
        expect(remaining[0]).toMatchObject({
          id: owned.body.id,
          enabled: false,
        });
      } else {
        expect(remaining).toEqual([]);
      }
    },
  );

  // 【補足】1049 行目のテストの逆パターン。所有者指定なし（旧形式）で実行して消費した後、所有者指定の
  // 削除が来た場合も、その削除を尊重して復元しないこと。
  it('honours an owner-qualified delete after a legacy run consumed the task', async () => {
    addLiveSession(
      h.bridge,
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      h.workspace,
    );
    const owned = await create({
      cron: '0 0 1 1 *',
      prompt: 'legacy consumed delete',
      recurring: false,
      sessionMode: 'per_run',
      sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      modelServiceId: 'missing-model',
    });
    expect(owned.status).toBe(201);
    const originalSpawn = h.bridge.spawnOrAttach.bind(h.bridge);
    let tasksDuringDispatch: Awaited<ReturnType<typeof readCronTasks>> = [];
    let deleteStatus: number | undefined;
    vi.spyOn(h.bridge, 'spawnOrAttach').mockImplementationOnce(async (req) => {
      const child = await originalSpawn(req);
      tasksDuringDispatch = await readCronTasks(h.workspace);
      const deleted = await request(h.app)
        .delete(`/scheduled-tasks/${owned.body.id}`)
        .query({ expectedSessionId: owned.body.sessionId });
      deleteStatus = deleted.status;
      return { ...child, modelApplied: false };
    });

    const run = await request(h.app).post(
      `/scheduled-tasks/${owned.body.id}/run`,
    );

    expect(tasksDuringDispatch).toEqual([]);
    expect(deleteStatus).toBe(404);
    expect(run.status).toBe(500);
    expect(run.body.code).toBe('scheduled_task_session_dispatch_failed');
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  // 【補足】同じタスク ID（'shared-id'）を持つタスクが異なる所有者（紐付けセッション）に 2 つある状況。
  // 所有者 A の一回限りタスクのディスパッチ中に、所有者 B のタスクを削除（200）しても、削除世代は
  // B のキーだけが 1 になり（[1, 0]）、A のタスクの復元は妨げられないこと。
  // updateCronTasks で ID を書き換えて、意図的に ID の重複を作っている。
  it('keeps another owner’s delete from vetoing a one-shot recovery', async () => {
    addLiveSession(
      h.bridge,
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      h.workspace,
    );
    addLiveSession(
      h.bridge,
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      h.workspace,
    );
    const other = await create({
      cron: '0 0 1 1 *',
      prompt: 'owner B delete',
      recurring: true,
      sessionMode: 'per_run',
      sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });
    const owned = await create({
      cron: '0 0 1 1 *',
      prompt: 'owner A one-shot',
      recurring: false,
      sessionMode: 'per_run',
      sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    });
    const id = 'shared-id';
    await updateCronTasks(h.workspace, (tasks) =>
      tasks.map((task) => ({ ...task, id })),
    );
    const patched = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .query({ expectedSessionId: owned.body.sessionId })
      .send({ modelServiceId: 'missing-model' });
    expect(patched.status).toBe(200);
    const generationOf = async (key: readonly unknown[]) => {
      const guardKey = JSON.stringify(key);
      let generation: number | undefined;
      await updateCronTasks(h.workspace, (tasks) => tasks, {
        observeDeletionIds: [guardKey],
        onDeletionGenerations: (generations) => {
          generation = generations.get(guardKey);
        },
      });
      return generation;
    };
    const keys = [
      [other.body.sessionId, id],
      [owned.body.sessionId, id],
    ] as const;
    const originalSpawn = h.bridge.spawnOrAttach.bind(h.bridge);
    let sessionIdsDuringDispatch: Array<string | undefined> = [];
    let removedStatus: number | undefined;
    let generationsAfterDelete: Array<number | undefined> = [];
    vi.spyOn(h.bridge, 'spawnOrAttach').mockImplementationOnce(async (req) => {
      const child = await originalSpawn(req);
      sessionIdsDuringDispatch = (await readCronTasks(h.workspace)).map(
        (task) => task.sessionId,
      );
      const removed = await request(h.app)
        .delete(`/scheduled-tasks/${id}`)
        .query({ expectedSessionId: other.body.sessionId });
      removedStatus = removed.status;
      generationsAfterDelete = await Promise.all(keys.map(generationOf));
      return { ...child, modelApplied: false };
    });

    const run = await request(h.app)
      .post(`/scheduled-tasks/${id}/run`)
      .query({ expectedSessionId: owned.body.sessionId });

    expect(sessionIdsDuringDispatch).toEqual([other.body.sessionId]);
    expect(removedStatus).toBe(200);
    expect(generationsAfterDelete).toEqual([1, 0]);
    expect(run.status).toBe(500);
    expect(run.body.code).toBe('scheduled_task_session_dispatch_failed');
    expect(await readCronTasks(h.workspace)).toEqual([
      expect.objectContaining({
        id,
        sessionId: owned.body.sessionId,
        enabled: false,
      }),
    ]);
  });

  // 【補足】Express のクエリパーサーは `a[0]=x` や `a[]=x` を配列・オブジェクトとして解釈する。
  // expectedSessionId がこうした形式（URL エンコードされた `%5B0%5D` も含む）で来たら、DELETE / PATCH /
  // run のどれでも 400 invalid_expected_session_id で拒否し、cron ファイルを一切変更しないこと
  // （変更前後のファイル内容をバイト単位で比較）。曖昧な所有者指定で誤ったタスクを操作しないため。
  it('rejects bracketed array expectedSessionId query spellings without mutating the task file', async () => {
    const created = await create({
      cron: '0 0 1 1 *',
      prompt: 'keep untouched',
      recurring: true,
    });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    const beforeBytes = await fsp.readFile(
      getCronFilePath(h.workspace),
      'utf8',
    );

    const delBracketArray = await request(h.app).delete(
      `/scheduled-tasks/${id}?expectedSessionId[0]=a&expectedSessionId[1]=b`,
    );
    expect(delBracketArray.status).toBe(400);
    expect(delBracketArray.body.code).toBe('invalid_expected_session_id');

    const delEncodedBracket = await request(h.app).delete(
      `/scheduled-tasks/${id}?expectedSessionId%5B0%5D=sessB`,
    );
    expect(delEncodedBracket.status).toBe(400);
    expect(delEncodedBracket.body.code).toBe('invalid_expected_session_id');

    const patchBracket = await request(h.app)
      .patch(`/scheduled-tasks/${id}?expectedSessionId[]=a`)
      .send({ enabled: false });
    expect(patchBracket.status).toBe(400);
    expect(patchBracket.body.code).toBe('invalid_expected_session_id');

    const runBracket = await request(h.app).post(
      `/scheduled-tasks/${id}/run?expectedSessionId[0]=a`,
    );
    expect(runBracket.status).toBe(400);
    expect(runBracket.body.code).toBe('invalid_expected_session_id');

    expect(await fsp.readFile(getCronFilePath(h.workspace), 'utf8')).toBe(
      beforeBytes,
    );
  });

  // 【補足】同じ ID のタスクが別の所有者にもある状態で、自分の一回限りタスクのセッション生成が失敗したら、
  // 他人のタスクはそのまま残し、自分のタスクだけを enabled: false で復元すること（合計 2 件）。
  // 「同じ ID のタスクがまだ存在する」という判定を ID だけで行うと、復元されずに失われてしまうため。
  it('restores a failed one-shot despite a same-id task from another owner', async () => {
    addLiveSession(
      h.bridge,
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      h.workspace,
    );
    addLiveSession(
      h.bridge,
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      h.workspace,
    );
    await create({
      cron: '0 0 1 1 *',
      prompt: 'other owner',
      recurring: true,
      sessionMode: 'per_run',
      sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });
    const owned = await create({
      cron: '0 0 1 1 *',
      prompt: 'owned one-shot',
      recurring: false,
      sessionMode: 'per_run',
      sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    });
    const id = 'shared-one-shot';
    await updateCronTasks(h.workspace, (tasks) =>
      tasks.map((task) => ({ ...task, id })),
    );
    h.bridge.failNext = true;

    const run = await request(h.app)
      .post(`/scheduled-tasks/${id}/run`)
      .query({ expectedSessionId: owned.body.sessionId });

    expect(run.status).toBe(500);
    const stored = await readCronTasks(h.workspace);
    expect(stored).toHaveLength(2);
    expect(
      stored.find((task) => task.sessionId === owned.body.sessionId),
    ).toMatchObject({
      id,
      enabled: false,
      recurring: false,
      sessionMode: 'per_run',
    });
  });

  // 【補足】ディスパッチ中に、同じ ID を持つ別所有者のタスクが「セッション削除に伴う一括削除」
  // （removeTasksForSessions）で消えても、自分の一回限りタスクは復元されること。
  // セッション単位の削除キーは他所有者のものなので、自分の復元を止める理由にならない。
  // 【補足】modelServiceId: 'missing-model' と、spawn 応答の modelApplied: false の組み合わせで
  // 「指定モデルを適用できなかった」＝ディスパッチ失敗を起こしている（以降の多くのテストで同じ手法）。
  it('restores a failed one-shot after a same-id sibling session is deleted', async () => {
    addLiveSession(
      h.bridge,
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      h.workspace,
    );
    addLiveSession(
      h.bridge,
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      h.workspace,
    );
    const other = await create({
      cron: '0 0 1 1 *',
      prompt: 'other owner',
      recurring: true,
      sessionMode: 'per_run',
      sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });
    const owned = await create({
      cron: '0 0 1 1 *',
      prompt: 'owned one-shot',
      recurring: false,
      sessionMode: 'per_run',
      modelServiceId: 'missing-model',
      sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    });
    const id = 'shared-one-shot';
    await updateCronTasks(h.workspace, (tasks) =>
      tasks.map((task) => ({ ...task, id })),
    );
    const originalSpawn = h.bridge.spawnOrAttach.bind(h.bridge);
    let tasksAfterSessionRemoval: Awaited<ReturnType<typeof readCronTasks>> =
      [];
    vi.spyOn(h.bridge, 'spawnOrAttach').mockImplementationOnce(async (req) => {
      const child = await originalSpawn(req);
      await removeTasksForSessions(h.workspace, [other.body.sessionId]);
      tasksAfterSessionRemoval = await readCronTasks(h.workspace);
      return { ...child, modelApplied: false };
    });

    const run = await request(h.app)
      .post(`/scheduled-tasks/${id}/run`)
      .query({ expectedSessionId: owned.body.sessionId });

    expect(tasksAfterSessionRemoval).toEqual([]);
    expect(run.status).toBe(500);
    expect(run.body.code).toBe('scheduled_task_session_dispatch_failed');
    expect(await readCronTasks(h.workspace)).toEqual([
      expect.objectContaining({
        id,
        sessionId: owned.body.sessionId,
        enabled: false,
      }),
    ]);
  });

  // 【補足】同じ ID で「紐付けなし（sessionId なし）」と「紐付けあり」の 2 タスクがある状況。
  // ディスパッチ中に expectedSessionId=''（空文字＝紐付けなしのタスクを指定）で削除すると、
  // 紐付けなしのタスクだけが消え（200）、削除世代は [null, id] のキーだけが 1 になる。
  // 紐付けありタスクの所有者キー・旧形式キー・セッションキーは 0 のままで、復元は妨げられないこと。
  it('deletes an unbound sibling without vetoing bound recovery', async () => {
    addLiveSession(
      h.bridge,
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      h.workspace,
    );
    const owned = await create({
      cron: '0 0 1 1 *',
      prompt: 'owned one-shot',
      recurring: false,
      sessionMode: 'per_run',
      sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      modelServiceId: 'missing-model',
    });
    await create({
      cron: '0 0 1 1 *',
      prompt: 'unbound sibling',
      recurring: true,
    });
    const id = 'shared-unbound-bound';
    await updateCronTasks(h.workspace, (tasks) =>
      tasks.map((task) => ({
        ...task,
        id,
        sessionId: task.id === owned.body.id ? owned.body.sessionId : undefined,
      })),
    );
    const originalSpawn = h.bridge.spawnOrAttach.bind(h.bridge);
    const ownerKey = JSON.stringify([owned.body.sessionId, id]);
    let childSessionId: string | undefined;
    let spawnParentSessionId: string | undefined;
    let remainingBeforeDelete: Awaited<ReturnType<typeof readCronTasks>> = [];
    let deletedStatus: number | undefined;
    let deletedBody: unknown;
    let tasksAfterDelete: Awaited<ReturnType<typeof readCronTasks>> = [];
    let observed = new Map<string, number>();
    vi.spyOn(h.bridge, 'spawnOrAttach').mockImplementationOnce(async (req) => {
      const child = await originalSpawn(req);
      childSessionId = child.sessionId;
      spawnParentSessionId = req.parentSessionId;
      remainingBeforeDelete = await readCronTasks(h.workspace);
      const deleted = await request(h.app)
        .delete(`/scheduled-tasks/${id}`)
        .query({ expectedSessionId: '' });
      deletedStatus = deleted.status;
      deletedBody = deleted.body;
      tasksAfterDelete = await readCronTasks(h.workspace);
      await updateCronTasks(h.workspace, (tasks) => tasks, {
        observeDeletionIds: [
          JSON.stringify([null, id]),
          ownerKey,
          id,
          `session:${owned.body.sessionId}`,
        ],
        onDeletionGenerations: (generations) => {
          observed = new Map(generations);
        },
      });
      return { ...child, modelApplied: false };
    });

    const run = await request(h.app)
      .post(`/scheduled-tasks/${id}/run`)
      .query({ expectedSessionId: owned.body.sessionId });

    expect(childSessionId).not.toBe(owned.body.sessionId);
    expect(spawnParentSessionId).toBe(owned.body.sessionId);
    expect(remainingBeforeDelete).toHaveLength(1);
    expect(remainingBeforeDelete[0]?.sessionId).toBeUndefined();
    expect(deletedStatus).toBe(200);
    expect(deletedBody).toEqual({ deleted: true, id });
    expect(tasksAfterDelete).toEqual([]);
    expect(observed.get(JSON.stringify([null, id]))).toBe(1);
    expect(observed.get(ownerKey)).toBe(0);
    expect(observed.get(id)).toBe(0);
    expect(observed.get(`session:${owned.body.sessionId}`)).toBe(0);
    expect(run.status).toBe(500);
    expect(run.body.code).toBe('scheduled_task_session_dispatch_failed');
    expect(await readCronTasks(h.workspace)).toEqual([
      expect.objectContaining({
        id,
        sessionId: owned.body.sessionId,
        enabled: false,
      }),
    ]);
  });

  // 【補足】所有者指定なし（旧形式）の実行でディスパッチに失敗した場合も、一回限りタスクを復元すること。
  // '[json-legacy' のように `[` で始まる ID は JSON 配列形式の削除キーと紛らわしいため、
  // ID の解釈が混同されないことを確認するケースとして入れている。
  it.each(['ordinary-legacy', '[json-legacy'])(
    'restores a failed one-shot after an unqualified legacy run: %s',
    async (taskId) => {
      addLiveSession(h.bridge, OTHER_SESSION_ID, h.workspace);
      const owned = await create({
        cron: '0 0 1 1 *',
        prompt: 'legacy guarded recovery',
        recurring: false,
        sessionMode: 'per_run',
        sessionId: OTHER_SESSION_ID,
        modelServiceId: 'missing-model',
      });
      expect(owned.status).toBe(201);
      await updateCronTasks(h.workspace, (tasks) =>
        tasks.map((task) => ({ ...task, id: taskId })),
      );
      const originalSpawn = h.bridge.spawnOrAttach.bind(h.bridge);
      vi.spyOn(h.bridge, 'spawnOrAttach').mockImplementationOnce(
        async (req) => ({
          ...(await originalSpawn(req)),
          modelApplied: false,
        }),
      );

      const run = await request(h.app).post(
        `/scheduled-tasks/${encodeURIComponent(taskId)}/run`,
      );

      expect(run.status).toBe(500);
      expect(run.body.code).toBe('scheduled_task_session_dispatch_failed');
      expect(await readCronTasks(h.workspace)).toEqual([
        expect.objectContaining({
          id: taskId,
          sessionId: OTHER_SESSION_ID,
          enabled: false,
        }),
      ]);
    },
  );

  // 【補足】所有者付き削除キーは JSON.stringify([セッションID, タスクID]) の形式。わざとその文字列と
  // 同じ ID（collisionId）を持つ紐付けなしタスクを作り、ディスパッチ中に削除する。
  // その削除は旧形式キー（cronTaskLegacyDeletionId(collisionId)）側に世代 1 として記録され、
  // collisionId そのもの（＝ victim の所有者キーと同じ文字列）の世代は 0 のままなので、
  // victim の復元が誤って拒否されないこと。キーの名前空間が分離されていることの検証。
  it('does not confuse a legacy id with another owner’s deletion guard', async () => {
    addLiveSession(
      h.bridge,
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      h.workspace,
    );
    const owned = await create({
      cron: '0 0 1 1 *',
      prompt: 'guarded owner recovery',
      recurring: false,
      sessionMode: 'per_run',
      sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      modelServiceId: 'missing-model',
    });
    expect(owned.status).toBe(201);
    const id = 'victim';
    const collisionId = JSON.stringify([owned.body.sessionId, id]);
    await updateCronTasks(h.workspace, (tasks) => {
      const original = tasks[0]!;
      return [
        { ...original, id },
        {
          ...original,
          id: collisionId,
          prompt: 'unbound legacy identifier',
          sessionId: undefined,
          sessionMode: undefined,
          recurring: true,
        },
      ];
    });
    const originalSpawn = h.bridge.spawnOrAttach.bind(h.bridge);
    let collisionDeleteStatus: number | undefined;
    vi.spyOn(h.bridge, 'spawnOrAttach').mockImplementationOnce(async (req) => {
      const child = await originalSpawn(req);
      const deleted = await request(h.app).delete(
        `/scheduled-tasks/${encodeURIComponent(collisionId)}`,
      );
      collisionDeleteStatus = deleted.status;
      return { ...child, modelApplied: false };
    });

    const run = await request(h.app)
      .post(`/scheduled-tasks/${id}/run`)
      .query({ expectedSessionId: owned.body.sessionId });

    expect(collisionDeleteStatus).toBe(200);
    expect(run.status).toBe(500);
    expect(run.body.code).toBe('scheduled_task_session_dispatch_failed');
    expect(await readCronTasks(h.workspace)).toEqual([
      expect.objectContaining({
        id,
        sessionId: owned.body.sessionId,
        enabled: false,
      }),
    ]);
    let generations = new Map<string, number>();
    await updateCronTasks(h.workspace, (tasks) => tasks, {
      observeDeletionIds: [collisionId, cronTaskLegacyDeletionId(collisionId)],
      onDeletionGenerations: (observed) => {
        generations = new Map(observed);
      },
    });
    expect(generations.get(collisionId)).toBe(0);
    expect(generations.get(cronTaskLegacyDeletionId(collisionId))).toBe(1);
  });

  // 【補足】同じ ID・別所有者の 2 つの per_run 繰り返しタスクを、Date.now を固定して「同じ時刻」に並行実行する。
  // 実行履歴（runs）の各記録が、それぞれの所有者のタスクに正しい子セッション ID で記録されること。
  // 時刻だけで実行記録を照合すると取り違えるため、所有者も合わせて特定していることを確かめる。
  it('attributes same-timestamp per-run outcomes to their expected owners', async () => {
    addLiveSession(
      h.bridge,
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      h.workspace,
    );
    addLiveSession(
      h.bridge,
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      h.workspace,
    );
    const other = await create({
      cron: '0 0 1 1 *',
      prompt: 'other owner',
      recurring: true,
      sessionMode: 'per_run',
      sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });
    const owned = await create({
      cron: '0 0 1 1 *',
      prompt: 'owned recurring',
      recurring: true,
      sessionMode: 'per_run',
      sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    });
    const id = 'shared-recurring';
    await updateCronTasks(h.workspace, (tasks) =>
      tasks.map((task) => ({ ...task, id })),
    );
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    let otherRun;
    let ownedRun;
    try {
      [otherRun, ownedRun] = await Promise.all([
        request(h.app)
          .post(`/scheduled-tasks/${id}/run`)
          .query({ expectedSessionId: other.body.sessionId }),
        request(h.app)
          .post(`/scheduled-tasks/${id}/run`)
          .query({ expectedSessionId: owned.body.sessionId }),
      ]);
    } finally {
      clock.mockRestore();
    }

    expect(otherRun?.status).toBe(200);
    expect(ownedRun?.status).toBe(200);
    const otherChild = otherRun?.body.runs?.at(-1)?.sessionId;
    const ownedChild = ownedRun?.body.runs?.at(-1)?.sessionId;
    expect(otherChild).toBeDefined();
    expect(ownedChild).toBeDefined();
    expect(otherChild).not.toBe(ownedChild);
    const stored = await readCronTasks(h.workspace);
    expect(
      stored
        .find((task) => task.sessionId === other.body.sessionId)
        ?.runs?.find((run) => run.at === 1_700_000_000_000)?.sessionId,
    ).toBe(otherChild);
    expect(
      stored
        .find((task) => task.sessionId === owned.body.sessionId)
        ?.runs?.find((run) => run.at === 1_700_000_000_000)?.sessionId,
    ).toBe(ownedChild);
  });

  // 【補足】同じタスクを同じ時刻に 2 回続けて手動実行しても、2 つの実行記録がそれぞれ別の
  // 子セッション ID を持つこと（実行記録は時刻ではなく実行 ID で照合されている）。
  it('attributes sequential same-owner, same-timestamp runs to their own children', async () => {
    const created = await create({
      cron: '0 0 * * *',
      prompt: 'same-instant recurring run',
      recurring: true,
      sessionMode: 'per_run',
    });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    let first;
    let second;
    try {
      first = await request(h.app)
        .post(`/scheduled-tasks/${created.body.id}/run`)
        .query({ expectedSessionId: created.body.sessionId });
      second = await request(h.app)
        .post(`/scheduled-tasks/${created.body.id}/run`)
        .query({ expectedSessionId: created.body.sessionId });
    } finally {
      clock.mockRestore();
    }

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const childIds = [first, second].map(
      (run) => run.body.runs.at(-1)?.sessionId,
    );
    expect(new Set(childIds).size).toBe(2);
    const [stored] = await readCronTasks(h.workspace);
    expect(stored?.runs).toHaveLength(2);
    expect(stored?.runs?.map((run) => run.sessionId)).toEqual(childIds);
  });

  // 【補足】作成時のセッション生成がシステム過負荷（SystemOverloadedError: CPU 負荷率やイベントループ遅延が
  // 閾値超え）で拒否された場合、汎用の 500 ではなく 503 system_overloaded と Retry-After: 15、
  // 負荷の詳細（reason / loadRatio / eventLoopLagP99Ms）をそのまま返し、タスクも作らないこと。
  // クライアントが「時間をおいて再試行すべき」と判断できるようにするため。
  it('preserves overload coding when task creation needs a fresh child', async () => {
    h.bridge.failNext = new SystemOverloadedError('cpu_load', 2.5, 20);

    const response = await create({
      cron: '0 0 1 1 *',
      prompt: 'requires a fresh task child',
      recurring: true,
    });

    expect(response.status).toBe(503);
    expect(response.headers['retry-after']).toBe('15');
    expect(response.body).toMatchObject({
      code: 'system_overloaded',
      reason: 'cpu_load',
      loadRatio: 2.5,
      eventLoopLagP99Ms: 20,
    });
    expect(h.bridge.spawned).toEqual([]);
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  // 【補足】手動実行で per_run の子セッション生成が過負荷で拒否された場合も、同じ 503 の形式を保つこと。
  // 一回限りタスクは失敗記録付き・一時停止の状態で復元される。
  it('preserves overload coding for refused per-run children', async () => {
    const created = await create({
      cron: '0 0 1 1 *',
      prompt: 'run once',
      recurring: false,
      sessionMode: 'per_run',
    });
    const boundBefore = [...h.bridge.spawned];
    expect(boundBefore).toHaveLength(1);
    h.bridge.failNext = new SystemOverloadedError('cpu_load', 2.5, 20);

    const run = await request(h.app).post(
      `/scheduled-tasks/${created.body.id}/run`,
    );

    expect(run.status).toBe(503);
    expect(run.headers['retry-after']).toBe('15');
    expect(run.body).toMatchObject({
      error:
        'System overloaded (cpu_load: load ratio 2.50, event-loop p99 20 ms); new sessions are paused until load subsides',
      code: 'system_overloaded',
      reason: 'cpu_load',
      loadRatio: 2.5,
      eventLoopLagP99Ms: 20,
    });
    expect([...h.bridge.spawned]).toEqual(boundBefore);
    const stored = await readCronTasks(h.workspace);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      id: created.body.id,
      recurring: false,
      sessionMode: 'per_run',
      enabled: false,
    });
    expect(stored[0]?.runs?.[0]).toMatchObject({
      kind: 'manual',
      sessionDispatchFailed: true,
    });
  });

  // 【補足】ディスパッチに失敗して一時停止になった一回限りタスクは、再度の手動実行を 409 task_disabled で
  // 拒否し（セッションも作らない）、PATCH で enabled: true にした後なら実行できること。
  // 実行に成功した一回限りタスクは消費されて cron ファイルから消える。
  it('keeps a failed per-run one-shot paused until explicitly re-enabled', async () => {
    const created = await create({
      cron: '0 0 1 1 *',
      prompt: 'run once',
      recurring: false,
      sessionMode: 'per_run',
    });
    const id = created.body.id as string;
    h.bridge.failNext = true;
    expect(
      (await request(h.app).post(`/scheduled-tasks/${id}/run`)).status,
    ).toBe(500);
    const spawnsAfterFailure = h.bridge.spawned.length;

    const retry = await request(h.app).post(`/scheduled-tasks/${id}/run`);

    expect(retry.status).toBe(409);
    expect(retry.body.code).toBe('task_disabled');
    expect(h.bridge.spawned).toHaveLength(spawnsAfterFailure);
    expect((await readCronTasks(h.workspace))[0]?.runs).toHaveLength(1);
    const enabled = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ enabled: true });
    expect(enabled.status).toBe(200);
    expect(enabled.body.enabled).toBe(true);

    const rerun = await request(h.app).post(`/scheduled-tasks/${id}/run`);

    expect(rerun.status).toBe(200);
    expect(h.bridge.prompts).toHaveLength(1);
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  // 【補足】ディスパッチ失敗で一時停止した一回限りタスクを再有効化しても、createdAt / lastFiredAt を変えないこと。
  it('re-enabling a dispatch-failed one-shot keeps its consumed anchors', async () => {
    // Re-seating the anchor would point a date-pinned cron at its next
    // occurrence (up to a year out) and strand the retry — the tick's
    // candidate window only spans the jitter around now. Keeping the
    // consumed slot lets the scheduler's missed-one-shot pass deliver the
    // retry (confirm-first) on the next reload.
    // 日本語
    // 起点（anchor）を置き直すと、日付固定の cron（例: 1 月 1 日 0:00）は次回の発生時刻（最大 1 年先）を
    // 指すことになり、再試行が取り残される — ティック処理の候補ウィンドウは現在時刻前後のジッター幅しか
    // 見ないため。消費済みの枠をそのまま残せば、次回の再読み込み時にスケジューラーの
    // 「取りこぼした一回限りタスク」処理が（確認を先に取ってから）再試行を届けられる。
    // 【補足】起点 = createdAt / lastFiredAt。再有効化してもこれらが変わらないことを検証する。
    const created = await create({
      cron: '0 0 1 1 *',
      prompt: 'run once',
      recurring: false,
      sessionMode: 'per_run',
    });
    const id = created.body.id as string;
    h.bridge.failNext = true;
    expect(
      (await request(h.app).post(`/scheduled-tasks/${id}/run`)).status,
    ).toBe(500);
    const stored = (await readCronTasks(h.workspace))[0];
    expect(stored?.enabled).toBe(false);
    expect(stored?.runs?.[0]?.sessionDispatchFailed).toBe(true);

    const enabled = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ enabled: true });

    expect(enabled.status).toBe(200);
    expect(enabled.body.enabled).toBe(true);
    expect(enabled.body.createdAt).toBe(stored?.createdAt);
    expect(enabled.body.lastFiredAt).toBe(stored?.lastFiredAt);
  });

  // 【補足】前のテストとの対比。再有効化と同時に cron（スケジュール）も変更した場合は新しい意図とみなし、
  // createdAt を現在時刻に置き直すこと（取りこぼしの再試行ではなく、次の発生時刻に発火させる）。
  it('a schedule edit alongside the re-enable still re-seats a dispatch-failed one-shot', async () => {
    const created = await create({
      cron: '0 0 1 1 *',
      prompt: 'run once',
      recurring: false,
      sessionMode: 'per_run',
    });
    const id = created.body.id as string;
    h.bridge.failNext = true;
    expect(
      (await request(h.app).post(`/scheduled-tasks/${id}/run`)).status,
    ).toBe(500);
    const stored = (await readCronTasks(h.workspace))[0];

    const now = Date.now();
    const enabled = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ enabled: true, cron: '0 9 * * *' });

    // A new schedule is a fresh intent: the task fires at its next
    // occurrence, not as a missed retry of the consumed slot.
    // 新しいスケジュールは新たな意図: タスクは消費済み枠の取りこぼし再試行としてではなく、
    // 次の発生時刻に発火する。
    expect(enabled.status).toBe(200);
    expect(enabled.body.createdAt).toBeGreaterThanOrEqual(now - 5_000);
    expect(enabled.body.createdAt).not.toBe(stored?.createdAt);
  });

  // 【補足】モデル適用に失敗する子セッション生成の途中で、利用者が removeCronTasks でタスクを削除した場合
  // （消費済みなので削除件数 0 だが、削除履歴には残る）、復元しないこと。
  // 作りかけの子セッション（sess-2）は閉じ、プロンプトは送らない。
  it('does not restore a per-run one-shot deleted during failed model selection', async () => {
    const created = await create({
      cron: '0 0 1 1 *',
      prompt: 'run once',
      recurring: false,
      sessionMode: 'per_run',
      modelServiceId: 'missing-model',
    });
    const id = created.body.id as string;
    const spawnOrAttach = h.bridge.spawnOrAttach.bind(h.bridge);
    vi.spyOn(h.bridge, 'spawnOrAttach').mockImplementationOnce(async (req) => {
      const child = await spawnOrAttach(req);
      expect(await readCronTasks(h.workspace)).toEqual([]);
      expect(await removeCronTasks(h.workspace, [id])).toBe(0);
      return { ...child, modelApplied: false };
    });

    const run = await request(h.app).post(`/scheduled-tasks/${id}/run`);

    expect(run.status).toBe(500);
    expect(run.body.code).toBe('scheduled_task_session_dispatch_failed');
    expect(h.bridge.prompts).toEqual([]);
    expect(h.bridge.closed).toContain('sess-2');
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  // 【補足】ディスパッチ中に親（タスクの紐付けセッション）が削除され、そのセッションのタスクが一括削除された
  // 場合も復元しないこと。親セッションが無いタスクを復活させても意味がないため。
  it('does not restore a per-run one-shot whose parent is deleted during dispatch', async () => {
    const created = await create({
      cron: '0 0 1 1 *',
      prompt: 'run once',
      recurring: false,
      sessionMode: 'per_run',
      modelServiceId: 'missing-model',
    });
    const id = created.body.id as string;
    const spawnOrAttach = h.bridge.spawnOrAttach.bind(h.bridge);
    vi.spyOn(h.bridge, 'spawnOrAttach').mockImplementationOnce(async (req) => {
      const child = await spawnOrAttach(req);
      expect(await readCronTasks(h.workspace)).toEqual([]);
      expect(req.parentSessionId).toBe(created.body.sessionId);
      await removeTasksForSessions(h.workspace, [req.parentSessionId!]);
      return { ...child, modelApplied: false };
    });

    const run = await request(h.app).post(`/scheduled-tasks/${id}/run`);

    expect(run.status).toBe(500);
    expect(run.body.code).toBe('scheduled_task_session_dispatch_failed');
    expect(h.bridge.prompts).toEqual([]);
    expect(h.bridge.closed).toContain('sess-2');
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  // 【補足】子セッションは作れたが、プロンプトの受け付け（sendPrompt）が非同期に失敗した場合
  // （ここでは SessionNotFoundError で reject）も、ディスパッチ失敗として扱うこと:
  // 子セッションを閉じ、タスクを失敗記録付きで一時停止状態に復元し、子セッションをグループにも残さない。
  it('restores a per-run one-shot when prompt admission rejects asynchronously', async () => {
    const organization = new SessionOrganizationService(h.workspace);
    const group = await organization.createGroup({
      name: 'Automations',
      color: 'blue',
    });
    const created = await create({
      cron: '0 0 1 1 *',
      prompt: 'run once',
      recurring: false,
      sessionMode: 'per_run',
      groupId: group.id,
    });
    h.bridge.sendPrompt = vi.fn(() =>
      Promise.reject(new SessionNotFoundError('sess-2')),
    );

    const run = await request(h.app).post(
      `/scheduled-tasks/${created.body.id}/run`,
    );

    expect(run.status).toBe(500);
    expect(run.body.code).toBe('scheduled_task_session_dispatch_failed');
    expect(h.bridge.closed).toContain('sess-2');
    const stored = await readCronTasks(h.workspace);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      id: created.body.id,
      recurring: false,
      sessionMode: 'per_run',
      enabled: false,
    });
    expect(stored[0]?.runs).toHaveLength(1);
    expect(stored[0]?.runs?.[0]).toMatchObject({
      kind: 'manual',
      sessionDispatchFailed: true,
    });
    expect((await organization.readSnapshot()).sessions.has('sess-2')).toBe(
      false,
    );
  });

  // 【補足】spawn 応答で modelApplied: false（指定モデルを適用できなかった）なら、別のモデルで黙って
  // 実行せずにディスパッチ失敗とすること。子セッションを閉じ、プロンプトは送らず、履歴に失敗を残す。
  it('fails a per-run dispatch when the selected model is not applied', async () => {
    const created = await create({
      cron: '0 * * * *',
      prompt: 'run with the selected model',
      sessionMode: 'per_run',
      modelServiceId: 'missing-model',
    });
    h.bridge.modelApplied = false;

    const run = await request(h.app).post(
      `/scheduled-tasks/${created.body.id}/run`,
    );

    expect(run.status).toBe(500);
    expect(run.body.code).toBe('scheduled_task_session_dispatch_failed');
    expect(h.bridge.closed).toContain('sess-2');
    expect(h.bridge.prompts).toEqual([]);
    expect((await readCronTasks(h.workspace))[0]?.runs?.at(-1)).toMatchObject({
      sessionDispatchFailed: true,
    });
  });

  // 【補足】ディスパッチ中に同じファイルへ無関係なタスクが書き込まれても、失敗した一回限りタスクを復元すること。
  it('restores a consumed one-shot even when an unrelated write lands during dispatch', async () => {
    // The one-shot is removed from the store before dispatch so it cannot race
    // its scheduled slot. The undo must not be gated on the file still being
    // byte-identical: a recurring task's tick persist, a keepalive binding, or
    // another client's PATCH can land inside the dispatch window, and an
    // equality-gated undo would destroy a schedule that never executed.
    // 日本語
    // 一回限りタスクは、予定された実行枠と競合しないよう、ディスパッチ前にストアから取り除かれる。
    // 取り消し（undo）はファイルがバイト単位で同一のままであることを条件にしてはならない:
    // 繰り返しタスクのティックによる保存、keepalive による紐付け、他クライアントの PATCH などが
    // ディスパッチ中に入り得るので、一致を条件にした取り消しでは一度も実行されていないスケジュールが失われる。
    const created = await create({
      cron: '0 0 1 1 *',
      prompt: 'run once',
      recurring: false,
      sessionMode: 'per_run',
    });
    const spawnOrAttach = h.bridge.spawnOrAttach.bind(h.bridge);
    h.bridge.spawnOrAttach = async (req) => {
      // An unrelated task appears on the same workspace file mid-dispatch.
      // ディスパッチの途中で、同じワークスペースのファイルに無関係なタスクが現れる。
      await updateCronTasks(h.workspace, (tasks) => [
        ...tasks,
        {
          id: 'concurrent-task',
          cron: '0 9 * * *',
          prompt: 'unrelated',
          recurring: true,
          createdAt: 1_700_000_000_000,
          lastFiredAt: 1_700_000_000_000,
          sessionId: CALLER_SESSION_ID,
        },
      ]);
      await spawnOrAttach(req);
      throw new Error('spawn failed');
    };

    const run = await request(h.app).post(
      `/scheduled-tasks/${created.body.id}/run`,
    );

    expect(run.status).toBe(500);
    expect(run.body.code).toBe('scheduled_task_session_dispatch_failed');
    const stored = await readCronTasks(h.workspace);
    // The failed task remains visible alongside the unrelated write.
    // 失敗したタスクは、無関係な書き込みと並んで引き続き見える。
    expect(stored.map((t) => t.id).sort()).toEqual(
      ['concurrent-task', created.body.id].sort(),
    );
    expect(stored.find((t) => t.id === created.body.id)).toMatchObject({
      recurring: false,
      sessionMode: 'per_run',
    });
  });

  // 【補足】紐付けセッションの無いタスクを per_run に変換しようとしたら 409
  // session_mode_requires_bound_session で拒否すること（per_run は紐付けセッションを親に子を作るため）。
  it('rejects a per-run conversion on a task with no bound session', async () => {
    // Tool-created durable tasks start unbound (`cron_create` omits sessionId)
    // and the dialog offers Edit unconditionally. Accepting the conversion
    // would leave a task whose every manual run 500s with a phantom failed-run
    // record until the keepalive heartbeat binds it.
    // 日本語
    // ツールで作られた永続タスクは紐付けなしで始まり（`cron_create` は sessionId を省略する）、
    // ダイアログは無条件で「編集」を提示する。変換を受け入れると、keepalive のハートビートが紐付けるまで、
    // 手動実行のたびに 500 と実体のない失敗実行記録が残るタスクになってしまう。
    await updateCronTasks(h.workspace, (tasks) => [
      ...tasks,
      {
        id: 'unbound-task',
        cron: '0 9 * * *',
        prompt: 'unbound',
        recurring: true,
        createdAt: 1_700_000_000_000,
        lastFiredAt: 1_700_000_000_000,
      },
    ]);

    const res = await request(h.app)
      .patch('/scheduled-tasks/unbound-task')
      .send({ sessionMode: 'per_run' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('session_mode_requires_bound_session');
    const stored = await readCronTasks(h.workspace);
    expect(stored.find((t) => t.id === 'unbound-task')?.sessionMode).toBe(
      undefined,
    );
  });

  // 【補足】未知の sessionMode（'new'）は 400 invalid_session_mode。per_run とチャネル配信（delivery）の
  // 組み合わせは 400 session_mode_delivery_unsupported（未対応の組み合わせ）。どちらもセッションを作らない。
  it('rejects invalid or channel-delivery per-run session modes', async () => {
    const invalid = await create({
      cron: '0 * * * *',
      prompt: 'p',
      sessionMode: 'new',
    });
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('invalid_session_mode');

    const delivery = await create({
      cron: '0 * * * *',
      prompt: 'p',
      sessionMode: 'per_run',
      delivery: {
        kind: 'channel',
        target: { channelName: 'dingtalk', type: 'user', id: 'u1' },
      },
    });
    expect(delivery.status).toBe(400);
    expect(delivery.body.code).toBe('session_mode_delivery_unsupported');
    expect(h.bridge.spawned).toEqual([]);
  });

  // 【補足】チャネル配信（delivery: 実行結果を DingTalk などのチャネルに送る設定）付きでの作成。
  // 作成と同時に ChannelDeliveryAuthorizationStore（../channel-delivery-authorization.ts）へ
  // 「このタスクの次回発火（lastFiredAt + 1 分）での、この宛先への配信」が許可登録されていて、
  // consume() が true を返すこと。エージェントが任意の宛先へ送れないよう、許可済みの配信だけが通る仕組み。
  it('creates and persists a task with channel delivery', async () => {
    const delivery = {
      kind: 'channel',
      target: {
        channelName: 'dingtalk',
        type: 'user' as const,
        id: 'user-1',
      },
    };

    const res = await create({
      cron: '30 12 * * 1-5',
      prompt: 'summarize the day',
      delivery,
    });

    expect(res.status).toBe(201);
    expect(res.body.delivery).toEqual(delivery);
    const firedAt = res.body.lastFiredAt + 60_000;
    expect(
      h.channelDeliveryAuthorizations.consume(h.workspace, {
        sessionId: res.body.sessionId,
        deliveryId: `${res.body.id}:${firedAt}`,
        source: 'scheduled',
        taskId: res.body.id,
        firedAt,
        target: delivery.target,
      }),
    ).toBe(true);
    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks[0].delivery).toEqual(delivery);
  });

  // 【補足】形式不正な delivery（channelName が target の外にある）は、セッション生成前に
  // 400 channel_delivery_invalid で拒否すること。
  it('rejects malformed delivery before creating a task session', async () => {
    const res = await create({
      cron: '30 12 * * 1-5',
      prompt: 'summarize the day',
      delivery: {
        kind: 'channel',
        channelName: 'dingtalk',
        target: { type: 'user', id: 'user-1' },
      },
    });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('channel_delivery_invalid');
    expect(h.bridge.spawned).toEqual([]);
  });

  // 【補足】PATCH で delivery だけを変更すると、認可ストアの許可も新しい宛先に差し替わり、
  // 古い宛先への配信は拒否される（false）こと。
  it('updates delivery via PATCH (sole field)', async () => {
    const created = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      delivery: {
        kind: 'channel',
        target: { channelName: 'dingtalk', type: 'user', id: 'user-1' },
      },
    });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    const sid = created.body.sessionId as string;

    const newDelivery = {
      kind: 'channel',
      target: { channelName: 'feishu', type: 'chat' as const, id: 'chat-2' },
    };
    const patch = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ delivery: newDelivery });
    expect(patch.status).toBe(200);
    expect(patch.body.delivery).toEqual(newDelivery);

    // The authorization store reflects the new target.
    // 認可ストアは新しい宛先を反映している。
    const firedAt = patch.body.lastFiredAt + 60_000;
    expect(
      h.channelDeliveryAuthorizations.consume(h.workspace, {
        sessionId: sid,
        deliveryId: `${id}:${firedAt}`,
        source: 'scheduled',
        taskId: id,
        firedAt,
        target: newDelivery.target,
      }),
    ).toBe(true);
    // The old target's authorization is revoked.
    // 古い宛先の許可は取り消されている。
    expect(
      h.channelDeliveryAuthorizations.consume(h.workspace, {
        sessionId: sid,
        deliveryId: `${id}:${firedAt}`,
        source: 'scheduled',
        taskId: id,
        firedAt,
        target: {
          channelName: 'dingtalk',
          type: 'user' as const,
          id: 'user-1',
        },
      }),
    ).toBe(false);
  });

  // 【補足】delivery: null で配信設定を削除でき、許可も取り消されること。
  it('clears delivery via PATCH with null', async () => {
    const created = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      delivery: {
        kind: 'channel',
        target: { channelName: 'dingtalk', type: 'user', id: 'user-1' },
      },
    });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    const sid = created.body.sessionId as string;

    const patch = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ delivery: null });
    expect(patch.status).toBe(200);
    expect(patch.body.delivery).toBeUndefined();

    // The authorization is revoked — a delivery against the old target fails.
    // 許可は取り消されている — 古い宛先への配信は失敗する。
    const firedAt = patch.body.lastFiredAt + 60_000;
    expect(
      h.channelDeliveryAuthorizations.consume(h.workspace, {
        sessionId: sid,
        deliveryId: `${id}:${firedAt}`,
        source: 'scheduled',
        taskId: id,
        firedAt,
        target: {
          channelName: 'dingtalk',
          type: 'user' as const,
          id: 'user-1',
        },
      }),
    ).toBe(false);
  });

  // 【補足】PATCH で形式不正な delivery を送ったら 400 で拒否し、保存済みの delivery は変えないこと。
  it('rejects malformed delivery via PATCH (400, task unchanged)', async () => {
    const created = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      delivery: {
        kind: 'channel',
        target: { channelName: 'dingtalk', type: 'user', id: 'user-1' },
      },
    });
    const id = created.body.id as string;

    const patch = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ delivery: { kind: 'channel', bad: true } });
    expect(patch.status).toBe(400);
    expect(patch.body.code).toBe('channel_delivery_invalid');

    // The stored delivery is untouched.
    // 保存済みの配信設定は変更されていない。
    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks[0].delivery).toEqual({
      kind: 'channel',
      target: { channelName: 'dingtalk', type: 'user', id: 'user-1' },
    });
  });

  // 【補足】配信設定の無いタスクに PATCH で delivery を追加すると、新しい宛先の許可が登録されること。
  it('adds delivery to a task that had none via PATCH', async () => {
    const created = await create({ cron: '0 9 * * *', prompt: 'p' });
    expect(created.status).toBe(201);
    expect(created.body.delivery).toBeUndefined();
    const id = created.body.id as string;
    const sid = created.body.sessionId as string;

    const delivery = {
      kind: 'channel',
      target: { channelName: 'feishu', type: 'user' as const, id: 'user-9' },
    };
    const patch = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ delivery });
    expect(patch.status).toBe(200);
    expect(patch.body.delivery).toEqual(delivery);

    // The authorization store now accepts deliveries for the new target.
    // 認可ストアは新しい宛先への配信を受け付けるようになった。
    const firedAt = patch.body.lastFiredAt + 60_000;
    expect(
      h.channelDeliveryAuthorizations.consume(h.workspace, {
        sessionId: sid,
        deliveryId: `${id}:${firedAt}`,
        source: 'scheduled',
        taskId: id,
        firedAt,
        target: delivery.target,
      }),
    ).toBe(true);
  });

  // 【補足】sessionId を指定せずに作成すると、ブリッジで新しいセッションを 1 つ生成して紐付けること。
  // 作成元は sourceType: 'scheduled_task' / sourceId: タスク ID。応答だけでなくディスクにも保存され、
  // 正常系ではセッションを閉じない。
  it('binds a created task to a freshly minted session', async () => {
    const res = await create({ cron: '0 9 * * *', prompt: 'p' });
    expect(res.status).toBe(201);
    // The task carries the id of the session the bridge minted for it.
    // タスクには、ブリッジがそのタスク用に生成したセッションの ID が入っている。
    expect(h.bridge.spawned).toHaveLength(1);
    expect(res.body.sessionId).toBe(h.bridge.spawned[0]);
    expect(h.bridge.spawnSources).toEqual([
      { sourceType: 'scheduled_task', sourceId: res.body.id },
    ]);
    // And it's persisted on disk, not just in the response.
    // しかも応答だけでなく、ディスクにも保存されている。
    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks[0].sessionId).toBe(h.bridge.spawned[0]);
    // No teardown on the happy path.
    // 正常系では後片付け（セッションのクローズ）は起きない。
    expect(h.bridge.closed).toEqual([]);
  });

  // 【補足】deps.bridge（liveBridge）と getRuntime() が返すランタイムの bridge（runtimeBridge）が異なる場合、
  // リクエスト時点で捕捉したランタイム世代のブリッジを使うこと。ランタイムが入れ替わった後に
  // 古い（または別の）ブリッジでセッションを作ってしまわないため。
  it('uses the bridge from the captured runtime generation', async () => {
    const runtimeBridge = makeStubBridge();
    const liveBridge = makeStubBridge();
    const app = express();
    app.use(express.json());
    registerScheduledTasksRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req, _res, next) => next(),
      safeBody,
      bridge: liveBridge,
      getRuntime: () =>
        ({
          workspaceId: 'primary',
          workspaceCwd: h.workspace,
          primary: true,
          trusted: true,
          bridge: runtimeBridge,
        }) as unknown as WorkspaceRuntime,
    });

    const res = await request(app)
      .post('/scheduled-tasks')
      .send({ cron: '0 9 * * *', prompt: 'p' });

    expect(res.status).toBe(201);
    expect(runtimeBridge.spawned).toEqual([res.body.sessionId]);
    expect(liveBridge.spawned).toEqual([]);
  });

  // 【補足】per_run セッションの生成が使えない構成（bridge なし）でも、既存 per_run タスクの
  // プロンプトだけの編集（sessionMode は同じ値の再送）は通すこと。実際の変換は 409 session_mode_unavailable。
  it('allows a prompt-only edit of a per_run task where dispatch is unavailable', async () => {
    // The edit dialog prefills and re-sends the task's own sessionMode on every
    // PATCH. Gating on the raw value would make a per_run task already on disk
    // unsavable wherever task-session management is off — the user could only
    // save by switching to persistent, silently changing its run semantics.
    // 日本語
    // 編集ダイアログは PATCH のたびにタスク自身の sessionMode を初期値として再送する。生の値で判定すると、
    // タスクセッション管理が無効な環境では、既にディスク上にある per_run タスクが保存できなくなり、
    // 利用者は persistent に切り替えるしかなく、実行の意味が黙って変わってしまう。
    await updateCronTasks(h.workspace, (tasks) => [
      ...tasks,
      {
        id: 'seeded-per-run',
        cron: '0 9 * * *',
        prompt: 'before',
        recurring: true,
        createdAt: 1_700_000_000_000,
        lastFiredAt: 1_700_000_000_000,
        sessionId: CALLER_SESSION_ID,
        sessionMode: 'per_run',
      },
    ]);
    const app = express();
    app.use(express.json());
    registerScheduledTasksRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req, _res, next) => next(),
      safeBody,
      // no bridge — fresh-session dispatch is unavailable here （ブリッジなし — ここでは新規セッションへのディスパッチは使えない）
    });

    const res = await request(app)
      .patch('/scheduled-tasks/seeded-per-run')
      .send({ prompt: 'after', sessionMode: 'per_run' });

    expect(res.status).toBe(200);
    const stored = await readCronTasks(h.workspace);
    expect(stored.find((t) => t.id === 'seeded-per-run')).toMatchObject({
      prompt: 'after',
      sessionMode: 'per_run',
    });

    // An actual conversion is still refused where dispatch is unavailable.
    // ディスパッチが使えない環境では、実際の変換は引き続き拒否される。
    await updateCronTasks(h.workspace, (tasks) => [
      ...tasks,
      {
        id: 'seeded-persistent',
        cron: '0 9 * * *',
        prompt: 'p',
        recurring: true,
        createdAt: 1_700_000_000_000,
        lastFiredAt: 1_700_000_000_000,
        sessionId: CALLER_SESSION_ID,
      },
    ]);
    const converted = await request(app)
      .patch('/scheduled-tasks/seeded-persistent')
      .send({ sessionMode: 'per_run' });
    expect(converted.status).toBe(409);
    expect(converted.body.code).toBe('session_mode_unavailable');
  });

  // 【補足】bridge が無い構成では、タスクは紐付けなし（sessionId: null）で作成できるが、
  // 既存セッションの紐付け要求は 409 session_binding_unavailable、per_run は 409 session_mode_unavailable。
  it('creates an unbound task without a bridge but rejects requested binding', async () => {
    // Mirrors createServeApp passing no bridge when resident task-session
    // management is off: binding a task to a session nothing keeps resident /
    // reloads would leave it dormant, so those callers get unbound tasks.
    // 日本語
    // 常駐タスクセッション管理が無効なときに createServeApp が bridge を渡さないのと同じ構成。
    // 何も常駐させず再読み込みもしないセッションにタスクを紐付けると休眠状態のまま放置されるので、
    // そうした呼び出し元には紐付けなしのタスクを返す。
    const app = express();
    app.use(express.json());
    registerScheduledTasksRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req, _res, next) => next(),
      safeBody,
      // no bridge （ブリッジなし）
    });
    const res = await request(app)
      .post('/scheduled-tasks')
      .send({ cron: '0 9 * * *', prompt: 'p' });
    expect(res.status).toBe(201);
    expect(res.body.sessionId).toBeNull(); // unbound — fires via shared owner （紐付けなし — 共有のオーナー経由で発火する）
    expect(h.bridge.spawned).toEqual([]); // nothing was spawned （何も生成されていない）

    const rejected = await request(app).post('/scheduled-tasks').send({
      cron: '0 10 * * *',
      prompt: 'p',
      sessionId: CALLER_SESSION_ID,
    });
    expect(rejected.status).toBe(409);
    expect(rejected.body.code).toBe('session_binding_unavailable');

    const perRun = await request(app).post('/scheduled-tasks').send({
      cron: '0 11 * * *',
      prompt: 'p',
      sessionMode: 'per_run',
    });
    expect(perRun.status).toBe(409);
    expect(perRun.body.code).toBe('session_mode_unavailable');
  });

  // 【補足】本番の配線を再現: getRuntime はブリッジ付きの稼働ランタイムを返すが、deps.bridge は無い。
  // この場合もランタイムのブリッジで紐付けを復活させず、紐付け要求は 409 で拒否（fail closed）すること。
  it('rejects requested binding when management is off even with an active runtime bridge', async () => {
    // Mirrors the production createServeApp wiring exactly: getRuntime is
    // always wired to the primary runtime (active, carrying a bridge), while
    // deps `bridge` is undefined because manageScheduledTaskSessions is off.
    // The runtime bridge must NOT re-enable session binding in that case —
    // nothing would keep the bound session resident or rehydrate it after a
    // daemon restart, so caller-session requests fail closed with 409.
    // 日本語
    // 本番の createServeApp の配線をそのまま再現する: getRuntime は常にプライマリランタイム
    // （稼働中でブリッジを持つ）に接続される一方、manageScheduledTaskSessions が無効なため deps の
    // `bridge` は undefined。この場合にランタイムのブリッジでセッション紐付けを再有効化してはならない —
    // 紐付けたセッションを常駐させたり、デーモン再起動後に復元したりするものが何も無いため、
    // 呼び出し元セッションの要求は 409 で安全側に失敗させる。
    const runtimeBridge = makeStubBridge();
    const app = express();
    app.use(express.json());
    registerScheduledTasksRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req, _res, next) => next(),
      safeBody,
      // no deps bridge — resident task-session management is off （deps の bridge なし — 常駐タスクセッション管理は無効）
      getRuntime: () =>
        ({
          workspaceId: 'primary',
          workspaceCwd: h.workspace,
          primary: true,
          trusted: true,
          bridge: runtimeBridge,
        }) as unknown as WorkspaceRuntime,
    });

    const unbound = await request(app)
      .post('/scheduled-tasks')
      .send({ cron: '0 9 * * *', prompt: 'p' });
    expect(unbound.status).toBe(201);
    expect(unbound.body.sessionId).toBeNull(); // unbound — fires via shared owner （紐付けなし — 共有のオーナー経由で発火する）
    expect(runtimeBridge.spawned).toEqual([]); // nothing was spawned （何も生成されていない）

    const rejected = await request(app).post('/scheduled-tasks').send({
      cron: '0 10 * * *',
      prompt: 'p',
      sessionId: CALLER_SESSION_ID,
    });
    expect(rejected.status).toBe(409);
    expect(rejected.body.code).toBe('session_binding_unavailable');
    expect(runtimeBridge.spawned).toEqual([]);
    // The rejected POST persisted nothing — only the unbound task remains.
    // 拒否された POST は何も保存していない — 紐付けなしのタスクだけが残っている。
    expect(await readCronTasks(h.workspace)).toEqual([
      expect.objectContaining({ id: unbound.body.id }),
    ]);
  });

  // 【補足】sessionId に既存の（呼び出し元が所有する）セッションを指定すると、新規生成せずにそれを紐付けること。
  // セッションはディスクへ永続化（ensureDefaultSessionPersisted）されるが、名前は変えない。
  // cron ファイルには sessionOwnedByTask: false（タスクがセッションを所有しない＝削除時に消さない）が記録され、
  // タスク名を変更してもセッション名は変更されないこと。
  it('reuses a caller-owned session without minting or renaming it', async () => {
    addLiveSession(h.bridge, CALLER_SESSION_ID, h.workspace);

    const res = await create({
      name: 'Digest',
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: CALLER_SESSION_ID,
    });

    expect(res.status).toBe(201);
    expect(res.body.sessionId).toBe(CALLER_SESSION_ID);
    expect(h.bridge.spawned).toEqual([]);
    expect(h.bridge.persisted).toEqual([CALLER_SESSION_ID]);
    expect(h.bridge.named).toEqual([]);
    expect(await readCronTasks(h.workspace)).toEqual([
      expect.objectContaining({
        sessionId: CALLER_SESSION_ID,
        sessionOwnedByTask: false,
      }),
    ]);

    await request(h.app)
      .patch(`/scheduled-tasks/${res.body.id}`)
      .send({ name: 'Renamed task' })
      .expect(200);
    expect(h.bridge.named).toEqual([]);
  });

  // 【補足】ブリッジに ensureDefaultSessionPersisted が無い（永続化できない）場合は、既存セッションの
  // 紐付けを 409 で拒否し、タスクを作らないこと。永続化されないセッションは再起動後に消えるため。
  it('fails closed when existing-session persistence is unavailable', async () => {
    addLiveSession(h.bridge, CALLER_SESSION_ID, h.workspace);
    delete (h.bridge as Partial<StubBridge>).ensureDefaultSessionPersisted;

    const res = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: CALLER_SESSION_ID,
    });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('session_binding_unavailable');
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  // 【補足】セッションの会話記録（transcript）のディスク保存が失敗したら（disk full）、
  // 500 session_persistence_failed を返し、タスクを紐付けない（作らない）こと。
  it('does not bind a task when the session transcript cannot be persisted', async () => {
    addLiveSession(h.bridge, CALLER_SESSION_ID, h.workspace);
    h.bridge.persistenceError = new Error('disk full');

    const res = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: CALLER_SESSION_ID,
    });

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('session_persistence_failed');
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  // 【補足】永続化の最中にセッションが消えた（SessionNotFoundError）場合は 404 session_not_found。
  it('returns 404 when the session disappears during persistence', async () => {
    addLiveSession(h.bridge, CALLER_SESSION_ID, h.workspace);
    h.bridge.ensureDefaultSessionPersisted = async (sessionId) => {
      h.bridge.liveSessions.delete(sessionId);
      throw new SessionNotFoundError(sessionId);
    };

    const res = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: CALLER_SESSION_ID,
    });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('session_not_found');
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  // 【補足】永続化の最中にランタイム世代が閉じた場合は、永続化自体のエラー（channel closed）ではなく
  // 503 workspace_runtime_unavailable を返すこと（原因はランタイムの終了なので、再試行可能と伝えるため）。
  it('returns 503 when the runtime generation closes during persistence', async () => {
    await teardown(h);
    let generationOpen = true;
    h = await makeHarness(true, {
      get closed() {
        return !generationOpen;
      },
      assertOpen() {
        if (!generationOpen) {
          throw Object.assign(new Error('generation closed'), {
            code: 'workspace_generation_closed',
          });
        }
      },
      close() {
        generationOpen = false;
      },
    });
    addLiveSession(h.bridge, CALLER_SESSION_ID, h.workspace);
    h.bridge.ensureDefaultSessionPersisted = async () => {
      generationOpen = false;
      throw new Error('channel closed');
    };

    const res = await request(h.app).post('/scheduled-tasks').send({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: CALLER_SESSION_ID,
    });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  // 【補足】既存セッション紐付けの入力検証: UUID でない ID は 400 invalid_session_id、存在しないセッションは
  // 404 session_not_found、プロンプト実行中（busy）のセッションは 409 session_busy。
  it('rejects invalid, missing, and busy caller sessions', async () => {
    const invalid = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: 'not-a-uuid',
    });
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('invalid_session_id');

    const missing = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: MISSING_SESSION_ID,
    });
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('session_not_found');

    addLiveSession(h.bridge, BUSY_SESSION_ID, h.workspace, { busy: true });
    const busy = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: BUSY_SESSION_ID,
    });
    expect(busy.status).toBe(409);
    expect(busy.body.code).toBe('session_busy');
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  // 【補足】未回答のインタラクション（権限確認待ちなど）があるセッションは 409 session_busy。
  // さらに、紐付けに適さないセッション（子セッション、チャネル・スタンドアロン・音声ライブ・未知の
  // 作成元、sourceId 付き）は 409 session_source_ineligible で拒否すること。
  // 紐付けてよいのは、人が通常使うトップレベルのセッションだけという方針の検証。
  // 【補足】`[...].entries()` は [インデックス, 要素] の組を返すイテレーター。分割代入で受け取っている。
  it('rejects a pending interaction and ineligible session sources', async () => {
    addLiveSession(h.bridge, CALLER_SESSION_ID, h.workspace, {
      pendingInteractionCount: 1,
    });
    const pending = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: CALLER_SESSION_ID,
    });
    expect(pending.status).toBe(409);
    expect(pending.body.code).toBe('session_busy');

    h.bridge.liveSessions.delete(CALLER_SESSION_ID);
    for (const [index, options] of [
      { parentSessionId: 'parent-1' },
      { sourceType: 'channel' },
      { sourceType: 'standalone' },
      { sourceType: 'live_voice' },
      { sourceType: 'unknown' },
      { sourceId: 'source-1' },
    ].entries()) {
      const sessionId = `10000000-0000-4000-8000-${String(index + 10).padStart(12, '0')}`;
      addLiveSession(h.bridge, sessionId, h.workspace, options);
      const response = await create({
        cron: '0 9 * * *',
        prompt: 'p',
        sessionId,
      });
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('session_source_ineligible');
    }
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  // 【補足】createScheduledTaskWithExistingSession() を cron ツール経由（source: 'cron-tool'）で直接呼ぶ経路。
  // モデルが cron_create ツールで「今のセッションで定期実行」を作るとき、呼び出し元セッションは当然
  // プロンプト実行中（busy）なので、この信頼された経路では busy でも紐付けを許可すること。
  // lastFiredAt は分の頭に揃い、（ブリッジ自身のセッションなので）永続化は呼ばれない。
  it('allows the trusted cron-tool path to bind its active caller session', async () => {
    addLiveSession(h.bridge, BUSY_SESSION_ID, h.workspace, { busy: true });

    const task = await createScheduledTaskWithExistingSession(
      {
        workspaceCwd: h.workspace,
        runtimeBaseDir: h.scratch,
        bridge: h.bridge,
      },
      {
        sessionId: BUSY_SESSION_ID,
        cron: '0 9 * * *',
        prompt: 'continue',
        recurring: true,
      },
      { source: 'cron-tool', assertCallerPromptActive: () => undefined },
    );

    expect(task).toEqual(
      expect.objectContaining({
        sessionId: BUSY_SESSION_ID,
        sessionOwnedByTask: false,
      }),
    );
    expect(task.lastFiredAt).not.toBeNull();
    expect(task.lastFiredAt! % 60_000).toBe(0);
    expect(h.bridge.persisted).toEqual([]);
  });

  // 【補足】Math.random を 0 に固定して、生成されるタスク ID を既存タスク（'aaaaaaaa'）と衝突させる。
  // ID が衝突したら scheduled_task_id_conflict で失敗し、既存タスクを上書きしないこと。
  it('rejects a generated id collision when binding an existing session', async () => {
    addLiveSession(h.bridge, BUSY_SESSION_ID, h.workspace, { busy: true });
    const existing = {
      id: 'aaaaaaaa',
      cron: '0 9 * * *',
      prompt: 'other-owner',
      recurring: true,
      enabled: true,
      createdAt: 0,
      lastFiredAt: 0,
      sessionId: 'session-b',
    };
    await updateCronTasks(h.workspace, () => [existing]);
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      await expect(
        createScheduledTaskWithExistingSession(
          {
            workspaceCwd: h.workspace,
            runtimeBaseDir: h.scratch,
            bridge: h.bridge,
          },
          {
            sessionId: BUSY_SESSION_ID,
            cron: '0 9 * * *',
            prompt: 'continue',
            recurring: true,
          },
          { source: 'cron-tool', assertCallerPromptActive: () => undefined },
        ),
      ).rejects.toMatchObject({ code: 'scheduled_task_id_conflict' });
    } finally {
      random.mockRestore();
    }
    expect(await readCronTasks(h.workspace)).toEqual([existing]);
  });

  // 【補足】cron ツール経路でも REST ルートと同じゲート検証（invalid_gate / gate_requires_recurring）を行い、
  // 正しいゲートは trim して gate と condition（ダウングレード用ヒューズ）の両方を保存すること。
  it('stores a gate and its fuse for the cron-tool path and validates it like the route', async () => {
    addLiveSession(h.bridge, BUSY_SESSION_ID, h.workspace, { busy: true });
    const target = {
      workspaceCwd: h.workspace,
      runtimeBaseDir: h.scratch,
      bridge: h.bridge,
    };
    const options = {
      source: 'cron-tool' as const,
      assertCallerPromptActive: () => undefined,
    };

    await expect(
      createScheduledTaskWithExistingSession(
        target,
        {
          sessionId: BUSY_SESSION_ID,
          cron: '0 9 * * *',
          prompt: 'continue',
          recurring: true,
          gate: 'sleep 5 &',
        },
        options,
      ),
    ).rejects.toMatchObject({ code: 'invalid_gate' });
    await expect(
      createScheduledTaskWithExistingSession(
        target,
        {
          sessionId: BUSY_SESSION_ID,
          cron: '30 14 28 2 *',
          prompt: 'continue',
          recurring: false,
          gate: './probe.sh',
        },
        options,
      ),
    ).rejects.toMatchObject({ code: 'gate_requires_recurring' });
    expect(await readCronTasks(h.workspace)).toEqual([]);

    const task = await createScheduledTaskWithExistingSession(
      target,
      {
        sessionId: BUSY_SESSION_ID,
        cron: '*/2 * * * *',
        prompt: 'continue',
        recurring: true,
        gate: ' ./probe.sh --gate ',
      },
      options,
    );
    expect(task).toMatchObject({
      sessionId: BUSY_SESSION_ID,
      gate: './probe.sh --gate',
      condition: './probe.sh --gate',
    });
    expect((await readCronTasks(h.workspace))[0]).toMatchObject({
      gate: './probe.sh --gate',
      condition: './probe.sh --gate',
    });
  });

  // 【補足】assertCallerPromptActive は「ツールを呼んだ当のプロンプトがまだ実行中か」を確認するコールバック。
  // 事前確認に加えて、タスクファイルのロック取得後にもう一度確認すること（合計 2 回）。
  // 1 回目の後に activePromptId が変わるよう細工し、2 回目で 'stale prompt' として失敗→何も書かないことを見る。
  // ロック待ちの間にプロンプトが終わっていたら、古い依頼でタスクを作らないための対策。
  it('rechecks the exact caller prompt inside the task-file lock', async () => {
    addLiveSession(h.bridge, BUSY_SESSION_ID, h.workspace, { busy: true });
    let activePromptId = 'prompt-a';
    const assertCallerPromptActive = vi.fn(() => {
      if (activePromptId !== 'prompt-a') throw new Error('stale prompt');
      activePromptId = 'prompt-b';
    });

    await expect(
      createScheduledTaskWithExistingSession(
        {
          workspaceCwd: h.workspace,
          runtimeBaseDir: h.scratch,
          bridge: h.bridge,
        },
        {
          sessionId: BUSY_SESSION_ID,
          cron: '0 9 * * *',
          prompt: 'continue',
          recurring: true,
        },
        { source: 'cron-tool', assertCallerPromptActive },
      ),
    ).rejects.toThrow('stale prompt');
    expect(assertCallerPromptActive).toHaveBeenCalledTimes(2);
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  // 【補足】信頼された cron ツール経路でも、busy は許すが未回答のインタラクションがあるセッションは
  // session_busy で拒否すること。
  it('keeps pending interactions ineligible on the trusted cron-tool path', async () => {
    addLiveSession(h.bridge, BUSY_SESSION_ID, h.workspace, {
      busy: true,
      pendingInteractionCount: 1,
    });

    await expect(
      createScheduledTaskWithExistingSession(
        {
          workspaceCwd: h.workspace,
          runtimeBaseDir: h.scratch,
          bridge: h.bridge,
        },
        {
          sessionId: BUSY_SESSION_ID,
          cron: '0 9 * * *',
          prompt: 'continue',
          recurring: true,
        },
        { source: 'cron-tool', assertCallerPromptActive: () => undefined },
      ),
    ).rejects.toMatchObject({ code: 'session_busy' });
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  // 【補足】スケジュールタスク専用に作られたセッション（sourceType: 'scheduled_task'）には
  // 新しいタスクを紐付けられない（409 session_already_bound）。
  it('rejects sessions reserved for scheduled tasks', async () => {
    addLiveSession(h.bridge, OTHER_SESSION_ID, h.workspace, {
      sourceType: 'scheduled_task',
    });

    const res = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: OTHER_SESSION_ID,
    });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('session_already_bound');
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  // 【補足】既に別のタスクが紐付いているセッションには、2 つ目のタスクを紐付けられない（409 session_already_bound）。
  it('rejects a session already bound to another task', async () => {
    addLiveSession(h.bridge, CALLER_SESSION_ID, h.workspace);
    await updateCronTasks(h.workspace, (tasks) => [
      ...tasks,
      {
        id: 'existing-task',
        cron: '0 9 * * *',
        prompt: 'existing',
        recurring: true,
        createdAt: 1_700_000_000_000,
        lastFiredAt: 1_700_000_000_000,
        sessionId: CALLER_SESSION_ID,
      },
    ]);

    const res = await create({
      cron: '0 10 * * *',
      prompt: 'p',
      sessionId: CALLER_SESSION_ID,
    });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('session_already_bound');
    expect(await readCronTasks(h.workspace)).toHaveLength(1);
  });

  // 【補足】既存セッションを紐付ける作成経路でも、ゲートとダウングレード用ヒューズが保存されること。
  it('carries a gate into a task bound to the caller session', async () => {
    // The bound-session branch hands the body to the existing-session
    // creator: the gate and its downgrade fuse must reach the stored task.
    // 紐付けセッションの分岐はボディを既存セッション用の作成関数に渡す: ゲートとその
    // ダウングレード用ヒューズが、保存されるタスクまで届かなければならない。
    addLiveSession(h.bridge, CALLER_SESSION_ID, h.workspace);
    const res = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: CALLER_SESSION_ID,
      gate: './probe.sh',
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ gate: './probe.sh', gateStatus: null });
    const [stored] = await readCronTasks(h.workspace);
    expect(stored).toMatchObject({
      sessionId: CALLER_SESSION_ID,
      gate: './probe.sh',
      condition: './probe.sh',
    });
  });

  // 【補足】同じセッションへの紐付けを 2 つ同時に要求しても、成功は 1 つ（201）だけで、
  // もう一方は 409 session_already_bound になること。ファイルロック内で重複を確認している証拠。
  it('binds a caller session at most once across concurrent creates', async () => {
    addLiveSession(h.bridge, CALLER_SESSION_ID, h.workspace);

    const responses = await Promise.all([
      create({
        cron: '0 9 * * *',
        prompt: 'p',
        sessionId: CALLER_SESSION_ID,
      }),
      create({
        cron: '0 10 * * *',
        prompt: 'q',
        sessionId: CALLER_SESSION_ID,
      }),
    ]);

    expect(responses.map((res) => res.status).sort()).toEqual([201, 409]);
    expect(responses.find((res) => res.status === 409)?.body.code).toBe(
      'session_already_bound',
    );
    expect(await readCronTasks(h.workspace)).toHaveLength(1);
  });

  // 【補足】cron ファイルが壊れていてタスクの書き込みに失敗しても、呼び出し元のセッション
  // （タスクが所有していない既存セッション）は閉じないこと。ロールバックで他人のセッションを壊さないため。
  it('leaves the caller session open when the task write fails', async () => {
    addLiveSession(h.bridge, CALLER_SESSION_ID, h.workspace);
    const file = getCronFilePath(h.workspace);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, 'CORRUPT {{{', 'utf8');

    const res = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: CALLER_SESSION_ID,
    });

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('scheduled_tasks_write_failed');
    expect(h.bridge.closed).toEqual([]);
    expect(h.cleanupSession).not.toHaveBeenCalled();
  });

  // 【補足】getSessionSummary の 2 回目（コミット直前の再確認）でセッションが消えていたら、
  // 404 session_not_found を返し、タスクは書かず、（他人の）セッションも閉じないこと。
  it('fails cleanly when the session disappears before commit', async () => {
    addLiveSession(h.bridge, CALLER_SESSION_ID, h.workspace);
    const getSummary = h.bridge.getSessionSummary.bind(h.bridge);
    let calls = 0;
    h.bridge.getSessionSummary = (sessionId) => {
      calls += 1;
      if (calls === 2) throw new SessionNotFoundError(sessionId);
      return getSummary(sessionId);
    };

    const res = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: CALLER_SESSION_ID,
    });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('session_not_found');
    expect(await readCronTasks(h.workspace)).toEqual([]);
    expect(h.bridge.closed).toEqual([]);
  });

  // 【補足】セッション情報の取得が想定外のエラーで失敗したら 500 scheduled_tasks_session_failed。
  it('returns 500 when session lookup fails unexpectedly', async () => {
    h.bridge.getSessionSummary = () => {
      throw new Error('lookup failed');
    };

    const res = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: CALLER_SESSION_ID,
    });

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('scheduled_tasks_session_failed');
    expect(await readCronTasks(h.workspace)).toEqual([]);
  });

  // 【補足】タスク用セッションは必ず sessionScope: 'thread'（独立した新規セッション）で生成し、
  // 共有のワークスペースセッションに相乗りしないこと。2 タスクで 2 つの別セッションができる。
  it('mints the task session with thread scope (never reuses the shared session)', async () => {
    // The daemon default scope is 'single' (attach to the shared workspace
    // session). A task MUST get its own isolated session, so the route forces
    // 'thread' — otherwise two tasks / a task + open chat would collide.
    // 日本語
    // デーモンの既定スコープは 'single'（ワークスペースで共有されるセッションに接続する）。
    // タスクは必ず自分専用の隔離されたセッションを持たなければならないので、ルートは 'thread' を強制する —
    // そうしないと 2 つのタスク、あるいはタスクと開いているチャットが衝突する。
    await create({ cron: '0 9 * * *', prompt: 'p' });
    await create({ cron: '0 10 * * *', prompt: 'q' });
    expect(h.bridge.spawnScopes).toEqual(['thread', 'thread']);
    // Distinct sessions — no attach/reuse.
    // 別々のセッション — 接続・再利用はしない。
    expect(new Set(h.bridge.spawned).size).toBe(2);
  });

  // 【補足】新規生成した紐付けセッションの表示名は、タスク名があればタスク名、無ければプロンプト本文から付け、
  // titleSource: 'auto'（自動命名。後でユーザーが手動で付けた名前は上書きしない目印）とすること。
  it('names the bound session after the task (name preferred over prompt)', async () => {
    const named = await create({
      name: 'Digest',
      cron: '0 9 * * *',
      prompt: 'summarize the day',
    });
    expect(h.bridge.named).toEqual([
      {
        sessionId: named.body.sessionId,
        displayName: 'Digest',
        titleSource: 'auto',
      },
    ]);

    const unnamed = await create({ cron: '0 9 * * *', prompt: 'do the thing' });
    expect(h.bridge.named[1]).toEqual({
      sessionId: unnamed.body.sessionId,
      displayName: 'do the thing',
      titleSource: 'auto',
    });
  });

  // 【補足】セッション生成に失敗したら 500 を返し、セッションの無いタスクをディスクに残さないこと。
  it('returns 500 and writes nothing when the session cannot be minted', async () => {
    h.bridge.failNext = true;
    const res = await create({ cron: '0 9 * * *', prompt: 'p' });
    expect(res.status).toBe(500);
    expect(res.body.code).toBe('scheduled_tasks_session_failed');
    // The task must not land on disk without its session.
    // セッションの無いタスクがディスクに書かれてはならない。
    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks).toEqual([]);
  });

  // 【補足】セッション生成は成功したがタスクの書き込みが失敗した場合のロールバック: 生きている子を閉じ（close）、
  // ディスク上のセッションも削除（SessionService.removeSession）し、セッション一覧の変更を 1 回通知すること。
  it('rolls back the minted session (close + remove) when the commit fails', async () => {
    // Corrupt the tasks file so the spawn SUCCEEDS but the authoritative write
    // throws → the rollback must both close the live child AND remove the
    // persisted session, or a rejected create leaks an orphan session.
    // 日本語
    // タスクファイルを壊しておき、spawn は「成功」するが正となる書き込みが例外を投げるようにする →
    // ロールバックは生きている子プロセスを閉じ、かつ永続化されたセッションも削除しなければならない。
    // さもないと、拒否された作成が孤児セッションを漏らす。
    const file = getCronFilePath(h.workspace);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, 'CORRUPT {{{', 'utf8');
    const removeSpy = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    try {
      const res = await create({ cron: '0 9 * * *', prompt: 'p' });
      expect(res.status).toBe(500);
      expect(h.bridge.spawned).toHaveLength(1); // spawn happened （spawn は行われた）
      expect(h.bridge.closed).toEqual([h.bridge.spawned[0]]); // closed （閉じられた）
      expect(removeSpy).toHaveBeenCalledWith(h.bridge.spawned[0]); // and removed （そして削除された）
      // The persisted removal changes the catalog, so the catalog clock must
      // advance with it.
      // 永続化されたセッションの削除はカタログ（セッション一覧）を変えるので、カタログの時計
      // （バージョン）もそれに合わせて進めなければならない。
      expect(h.bridge.markSessionCatalogChanged).toHaveBeenCalledTimes(1);
    } finally {
      removeSpy.mockRestore();
    }
  });

  // 【補足】前のテストと同じ失敗だが、removeSession が false（既に存在しない）なら、
  // 一覧に変化が無いので markSessionCatalogChanged を呼ばないこと（無駄な再取得を起こさない）。
  it('does not mark the catalog when the rollback removal is a no-op', async () => {
    // Same failure shape as the rollback test above, but the persisted session
    // is already gone — a no-op removal carries no catalog change and must not
    // advance the version.
    // 上のロールバックのテストと同じ失敗の形だが、永続化されたセッションは既に無い —
    // 何もしない削除はカタログの変更を伴わないので、バージョンを進めてはならない。
    const file = getCronFilePath(h.workspace);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, 'CORRUPT {{{', 'utf8');
    const removeSpy = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(false);
    try {
      const res = await create({ cron: '0 9 * * *', prompt: 'p' });
      expect(res.status).toBe(500);
      expect(h.bridge.closed).toEqual([h.bridge.spawned[0]]);
      expect(h.bridge.markSessionCatalogChanged).not.toHaveBeenCalled();
    } finally {
      removeSpy.mockRestore();
    }
  });

  // 【補足】解析できない cron 式は 400 invalid_cron。
  it('rejects an unparseable cron', async () => {
    const res = await create({ cron: 'not a cron', prompt: 'x' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_cron');
  });

  // 【補足】構文上は正しいが決して発火しない cron（2 月 30 日）も 400 invalid_cron で拒否すること。
  it('rejects a syntactically-valid but impossible cron (Feb 30)', async () => {
    // parseCron accepts "0 0 30 2 *" but nextFireTime rejects it — the route
    // runs both, so a task that could never fire is refused.
    // parseCron は "0 0 30 2 *" を受け付けるが nextFireTime はこれを拒否する — ルートは両方を
    // 実行するので、決して発火しないタスクは拒否される。
    const res = await create({ cron: '0 0 30 2 *', prompt: 'x' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_cron');
  });

  // 【補足】タスクファイルが壊れているときの一覧取得は、空リストを装わず 500 scheduled_tasks_read_failed を返すこと。
  // エラーメッセージは汎用的な文言にし、内部のファイルパスを含めない（情報漏えい防止）。
  it('returns 500 when the tasks file is corrupt', async () => {
    // A file that exists but does not parse is corruption, not an empty
    // schedule; the route surfaces it rather than hiding the user's tasks.
    // 存在するのに解析できないファイルは「空のスケジュール」ではなく破損である。ルートはそれを
    // 隠さずに表面化させ、ユーザーのタスクが黙って消えたように見せない。
    const file = getCronFilePath(h.workspace);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, 'NOT JSON {{{', 'utf8');
    const res = await request(h.app).get('/scheduled-tasks');
    expect(res.status).toBe(500);
    expect(res.body.code).toBe('scheduled_tasks_read_failed');
    // The client message must stay generic — no leak of the internal file path.
    // クライアント向けメッセージは汎用的なままにする — 内部のファイルパスを漏らさない。
    expect(res.body.error).toBe(
      'Failed to read scheduled tasks (the tasks file may be corrupt)',
    );
    expect(res.body.error).not.toContain(file);
  });

  // 【補足】空白だけのプロンプトは trim 後に空となり、400 invalid_prompt。
  it('rejects a whitespace-only prompt', async () => {
    const res = await create({ cron: '0 9 * * *', prompt: '   ' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_prompt');
  });

  // 【補足】PATCH で enabled を切り替えると、応答と一覧の両方に反映されること。
  it('toggles enabled via PATCH', async () => {
    const created = await create({ cron: '0 9 * * *', prompt: 'x' });
    const id = created.body.id as string;

    const patch = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ enabled: false });
    expect(patch.status).toBe(200);
    expect(patch.body.enabled).toBe(false);

    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks[0].enabled).toBe(false);
  });

  // 【補足】name に空文字を送ると名前が削除され、ビュー上は null になること。
  it('clears the name when patched to an empty string', async () => {
    const created = await create({
      name: 'Named',
      cron: '0 9 * * *',
      prompt: 'p',
    });
    const id = created.body.id as string;
    const patch = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ name: '' });
    expect(patch.status).toBe(200);
    expect(patch.body.name).toBeNull();
  });

  // 【補足】存在しないタスクへの PATCH は 404 task_not_found。
  it('404s when patching a missing task', async () => {
    const res = await request(h.app)
      .patch('/scheduled-tasks/missing1')
      .send({ enabled: false });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('task_not_found');
  });

  // 【補足】対象が見つからず何も書き込まなかった PATCH では、その後の世代チェック（2 回目以降の assertOpen で
  // 例外になるよう細工）を行わず、本来の 404 をそのまま返すこと。assertOpen は 1 回しか呼ばれない。
  // 書き込みが無いのにランタイム終了扱い（503）で 404 が上書きされないことの確認。
  it('preserves a missing PATCH response when no mutation committed', async () => {
    await teardown(h);
    let checks = 0;
    h = await makeHarness(true, {
      closed: false,
      assertOpen() {
        checks += 1;
        if (checks > 1) {
          throw Object.assign(new Error('generation closed'), {
            code: 'workspace_generation_closed',
          });
        }
      },
      close() {},
    });

    const res = await request(h.app)
      .patch('/scheduled-tasks/missing1')
      .send({ enabled: false });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('task_not_found');
    expect(checks).toBe(1);
  });

  // 【補足】タスクファイルの無いワークスペースで削除しても 404 を返すだけで、タスク用ディレクトリを
  // 作らないこと（存在しないものを消すだけで副作用としてファイルを作らない）。
  it('does not create task storage when deleting from a workspace without a task file', async () => {
    const directory = path.dirname(getCronFilePath(h.workspace));
    await expect(fsp.access(directory)).rejects.toMatchObject({
      code: 'ENOENT',
    });

    const deleted = await request(h.app).delete(
      '/scheduled-tasks/missing-task',
    );

    expect(deleted.status).toBe(404);
    expect(deleted.body.code).toBe('task_not_found');
    await expect(fsp.access(directory)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  // 【補足】同じ ID のタスクが 2 つ（session-b と session-a に紐付け）あるとき、expectedSessionId=session-a を
  // 付けた run / PATCH / DELETE は session-a 側のタスクだけを対象にすること。
  // 削除しても session-b 側は残り、sessionOwnedByTask: false なのでセッションも閉じない。
  it('scopes duplicate-id mutations to the expected session', async () => {
    const tasks = [
      {
        id: 'shared-id',
        cron: '0 9 * * *',
        prompt: 'PROMPT_B',
        recurring: true,
        enabled: true,
        createdAt: 0,
        lastFiredAt: 0,
        sessionId: 'session-b',
        sessionOwnedByTask: false,
      },
      {
        id: 'shared-id',
        cron: '0 9 * * *',
        prompt: 'PROMPT_A',
        recurring: true,
        enabled: true,
        createdAt: 0,
        lastFiredAt: 0,
        sessionId: 'session-a',
        sessionOwnedByTask: false,
      },
    ];
    await updateCronTasks(h.workspace, () => tasks);

    const run = await request(h.app)
      .post('/scheduled-tasks/shared-id/run')
      .query({ expectedSessionId: 'session-a' });
    expect(run.status).toBe(200);
    expect(run.body.sessionId).toBe('session-a');
    expect(run.body.prompt).toBe('PROMPT_A');

    const toggle = await request(h.app)
      .patch('/scheduled-tasks/shared-id')
      .query({ expectedSessionId: 'session-a' })
      .send({ enabled: false });
    expect(toggle.status).toBe(200);
    expect(toggle.body).toMatchObject({
      id: 'shared-id',
      sessionId: 'session-a',
      prompt: 'PROMPT_A',
      enabled: false,
    });

    const deletion = await request(h.app)
      .delete('/scheduled-tasks/shared-id')
      .query({ expectedSessionId: 'session-a' });
    expect(deletion.status).toBe(200);
    expect(await readCronTasks(h.workspace)).toEqual([tasks[0]]);
    expect(h.bridge.closed).toEqual([]);
  });

  // 【補足】ID が重複しているのに所有者（expectedSessionId）を指定しない旧形式の操作は、どれを対象に
  // すべきか決められないので 409 ambiguous_scheduled_task_id で拒否し、ファイルを一切変更しないこと。
  // `%s` には it.each の引数（'patch' / 'run' / 'delete'）が入る。
  it.each(['patch', 'run', 'delete'] as const)(
    'rejects an ambiguous legacy %s without an owner',
    async (method) => {
      const tasks = [
        {
          id: 'shared-id',
          cron: '0 9 * * *',
          prompt: 'PROMPT_B',
          recurring: true,
          enabled: true,
          createdAt: 0,
          lastFiredAt: 0,
          sessionId: 'session-b',
          sessionOwnedByTask: false,
        },
        {
          id: 'shared-id',
          cron: '0 9 * * *',
          prompt: 'PROMPT_A',
          recurring: true,
          enabled: true,
          createdAt: 0,
          lastFiredAt: 0,
          sessionId: 'session-a',
          sessionOwnedByTask: false,
        },
      ];
      await updateCronTasks(h.workspace, () => tasks);

      const response =
        method === 'patch'
          ? await request(h.app)
              .patch('/scheduled-tasks/shared-id')
              .send({ enabled: false })
          : method === 'run'
            ? await request(h.app).post('/scheduled-tasks/shared-id/run')
            : await request(h.app).delete('/scheduled-tasks/shared-id');

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('ambiguous_scheduled_task_id');
      expect(await readCronTasks(h.workspace)).toEqual(tasks);
      expect(h.bridge.closed).toEqual([]);
    },
  );

  // 【補足】ID が一意でも、expectedSessionId が実際の紐付けセッションと異なれば 404 とし、変更しないこと。
  it('does not mutate a unique task for a different expected session', async () => {
    const task = {
      id: 'unique-id',
      cron: '0 9 * * *',
      prompt: 'PROMPT_A',
      recurring: true,
      enabled: true,
      createdAt: 0,
      lastFiredAt: 0,
      sessionId: 'session-a',
      sessionOwnedByTask: false,
    };
    await updateCronTasks(h.workspace, () => [task]);

    const response = await request(h.app)
      .patch('/scheduled-tasks/unique-id')
      .query({ expectedSessionId: 'session-b' })
      .send({ enabled: false });

    expect(response.status).toBe(404);
    expect(await readCronTasks(h.workspace)).toEqual([task]);
  });

  // 【補足】expectedSessionId='' は「紐付けなしのタスク」を意味し、紐付けなしタスクの操作を許可すること。
  // 配列（?expectedSessionId=a&expectedSessionId=b）は 400 invalid_expected_session_id で拒否し、変更しない。
  it('distinguishes an unbound owner and rejects malformed owner selectors', async () => {
    const task = {
      id: 'unbound-id',
      cron: '0 9 * * *',
      prompt: 'PROMPT_A',
      recurring: true,
      enabled: true,
      createdAt: 0,
      lastFiredAt: 0,
      sessionOwnedByTask: false,
    };
    await updateCronTasks(h.workspace, () => [task]);

    const allowed = await request(h.app)
      .patch('/scheduled-tasks/unbound-id')
      .query({ expectedSessionId: '' })
      .send({ enabled: false });
    expect(allowed.status).toBe(200);
    expect(allowed.body.sessionId).toBeNull();

    const malformed = await request(h.app)
      .patch('/scheduled-tasks/unbound-id')
      .query({ expectedSessionId: ['a', 'b'] })
      .send({ enabled: true });
    expect(malformed.status).toBe(400);
    expect(malformed.body.code).toBe('invalid_expected_session_id');
    expect((await readCronTasks(h.workspace))[0]!.enabled).toBe(false);
  });

  // 【補足】REST での作成時にも、生成した ID が既存タスクと衝突したら重複を追加せずに拒否すること。
  it('refuses a generated id collision without appending a duplicate', async () => {
    const existing = {
      id: 'aaaaaaaa',
      cron: '0 9 * * *',
      prompt: 'existing',
      recurring: true,
      enabled: true,
      createdAt: 0,
      lastFiredAt: 0,
    };
    await updateCronTasks(h.workspace, () => [existing]);
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const response = await create({ cron: '0 9 * * *', prompt: 'new' });
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('scheduled_task_id_conflict');
    } finally {
      random.mockRestore();
    }
    expect(await readCronTasks(h.workspace)).toEqual([existing]);
  });

  // 【補足】削除の基本動作と削除世代の記録を検証する:
  // 1. 削除前の削除世代は 0、削除すると 200 { deleted: true, id } で世代が 1 になる
  // 2. タスク専用セッションには closeIfUnheld: true（作業中でなければ閉じる）付きでクローズを依頼する
  // 3. 2 回目の削除は 404 だが、削除世代は 2 に進む（削除の意図は記録される）。セッションは追加で閉じない
  it('deletes a task, then 404s on repeat', async () => {
    const created = await create({ cron: '0 9 * * *', prompt: 'x' });
    const id = created.body.id as string;
    let deletionGeneration: number | undefined;
    await updateCronTasks(h.workspace, (tasks) => tasks, {
      observeDeletionIds: [id],
      onDeletionGenerations: (generations) => {
        deletionGeneration = generations.get(id);
      },
    });
    expect(deletionGeneration).toBe(0);

    const del = await request(h.app).delete(`/scheduled-tasks/${id}`);
    expect(del.status).toBe(200);
    expect(del.body).toEqual({ deleted: true, id });
    await updateCronTasks(h.workspace, (tasks) => tasks, {
      observeDeletionIds: [id],
      onDeletionGenerations: (generations) => {
        deletionGeneration = generations.get(id);
      },
    });
    expect(deletionGeneration).toBe(1);
    // The task's dedicated session is offered a conditional close with it;
    // production retains it while work holds it.
    // タスク専用セッションには、タスクと一緒に条件付きのクローズが申し出られる。
    // 本番では、作業がセッションを保持している間はセッションを残す。
    expect(h.bridge.closed).toEqual([created.body.sessionId]);
    expect(h.bridge.closeOptions).toEqual([
      {
        closeIfUnheld: true,
        reason: 'scheduled_task_deleted',
      },
    ]);

    const again = await request(h.app).delete(`/scheduled-tasks/${id}`);
    expect(again.status).toBe(404);
    await updateCronTasks(h.workspace, (tasks) => tasks, {
      observeDeletionIds: [id],
      onDeletionGenerations: (generations) => {
        deletionGeneration = generations.get(id);
      },
    });
    expect(deletionGeneration).toBe(2);
    // A no-op delete (already gone) closes nothing further.
    // 何もしない削除（既に消えている）では、それ以上何も閉じない。
    expect(h.bridge.closed).toEqual([created.body.sessionId]);
  });

  // 【補足】既存セッションを紐付けたタスク（sessionOwnedByTask: false）を削除しても、
  // そのセッションは閉じずに残すこと（タスクがセッションを所有していないため）。
  it('keeps a caller-owned session open when its task is deleted', async () => {
    addLiveSession(h.bridge, CALLER_SESSION_ID, h.workspace);
    const created = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: CALLER_SESSION_ID,
    });

    const deleted = await request(h.app).delete(
      `/scheduled-tasks/${created.body.id}`,
    );

    expect(deleted.status).toBe(200);
    expect(await readCronTasks(h.workspace)).toEqual([]);
    expect(h.bridge.closed).toEqual([]);
    expect(h.bridge.getSessionSummary(CALLER_SESSION_ID).sessionId).toBe(
      CALLER_SESSION_ID,
    );
  });

  // 【補足】PATCH の同名テストの DELETE 版。何も書き込まなかった削除では世代チェックをせず、404 をそのまま返す。
  it('preserves a missing DELETE response when no mutation committed', async () => {
    await teardown(h);
    let checks = 0;
    h = await makeHarness(true, {
      closed: false,
      assertOpen() {
        checks += 1;
        if (checks > 1) {
          throw Object.assign(new Error('generation closed'), {
            code: 'workspace_generation_closed',
          });
        }
      },
      close() {},
    });

    const res = await request(h.app).delete('/scheduled-tasks/missing1');

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('task_not_found');
    expect(checks).toBe(1);
  });

  // 【補足】手動実行すると lastFiredAt（最終発火時刻）が進み、runs に kind: 'manual' の記録が追加され、
  // その記録には紐付けセッションの ID が入ること。
  it('records a manual run: advances lastFiredAt and appends a manual run', async () => {
    const created = await create({ cron: '0 9 * * *', prompt: 'p' });
    const id = created.body.id as string;
    const before = created.body.lastFiredAt as number;

    const res = await request(h.app).post(`/scheduled-tasks/${id}/run`);
    expect(res.status).toBe(200);
    expect(res.body.lastFiredAt).toBeGreaterThan(before);
    expect(res.body.runs).toHaveLength(1);
    expect(res.body.runs[0].kind).toBe('manual');
    // The manual run is tagged with the task's bound session.
    // 手動実行の記録には、タスクの紐付けセッションが付けられる。
    expect(res.body.runs[0].sessionId).toBe(created.body.sessionId);
  });

  // 【補足】存在しないタスクの手動実行は 404 task_not_found。
  it('404s a manual run for an unknown task', async () => {
    const res = await request(h.app).post(
      '/scheduled-tasks/does-not-exist/run',
    );
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('task_not_found');
  });

  // 【補足】無効化されたタスクの手動実行は 409 task_disabled とし、実体のない実行記録を残さず、
  // lastFiredAt も変えないこと。
  it('refuses a manual run for a disabled task (409, no phantom record)', async () => {
    await seedTask({
      id: 'off1',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_000_000,
      enabled: false,
    });
    const res = await request(h.app).post('/scheduled-tasks/off1/run');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('task_disabled');
    // No run recorded and lastFiredAt untouched.
    // 実行は記録されず、lastFiredAt も変わらない。
    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks[0].runs).toEqual([]);
    expect(list.body.tasks[0].lastFiredAt).toBe(1_700_000_000_000);
  });

  // 【補足】紐付けセッションのアーカイブに伴って無効化されたタスク（disabledByArchive: true）も手動実行できない。
  it('refuses a manual run for an archive-disabled task (409)', async () => {
    await seedTask({
      id: 'arch3',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_000_000,
      enabled: false,
      disabledByArchive: true,
      sessionId: 'sess-arch3',
    });
    const res = await request(h.app).post('/scheduled-tasks/arch3/run');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('task_disabled');
  });

  // 【補足】旧形式のガード付きタスクは、一覧（GET）で enabled: false・nextRunAt: null と報告されること。
  // 比較用の通常タスクは有効で、次回実行時刻（数値）を持つ。
  it('reports a legacy guarded task (still-on-disk `condition`) as disabled on GET, fail-closed', async () => {
    // A task written by a pre-removal version as an isolated run with a
    // `condition` precondition — the field is no longer part of DurableCronTask,
    // so it lives on disk as an unknown key (isValidTask ignores it). Even
    // though its on-disk `enabled` is true, the REST list must fail it CLOSED:
    // reported disabled with no next-run, so the management UI never shows it
    // active or offers a Run affordance for a task the scheduler refuses to fire.
    // 日本語
    // 廃止前のバージョンが、`condition` という前提条件付きの isolated 実行として書き込んだタスク —
    // このフィールドはもう DurableCronTask の一部ではないので、ディスク上では未知のキーとして残る
    // （isValidTask はこれを無視する）。ディスク上の `enabled` が true であっても、REST の一覧は
    // これを安全側（CLOSED）に倒さなければならない: 無効で次回実行なしと報告し、スケジューラーが発火を
    // 拒否するタスクを、管理 UI が有効と表示したり「実行」ボタンを出したりしないようにする。
    await seedTask({
      id: 'legacy-guard',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_000_000,
      enabled: true,
      sessionId: 'sess-legacy-guard',
      condition: 'only when files changed',
    });
    // A normal enabled task, appended alongside, for contrast.
    // 比較のため、通常の有効なタスクを並べて追加する。
    const normal = await create({ cron: '0 9 * * *', prompt: 'ok' });
    expect(normal.status).toBe(201);

    const res = await request(h.app).get('/scheduled-tasks');
    expect(res.status).toBe(200);
    const legacy = res.body.tasks.find(
      (t: { id: string }) => t.id === 'legacy-guard',
    );
    expect(legacy.enabled).toBe(false); // fail-closed despite on-disk enabled:true （ディスク上は enabled:true でも安全側に倒して無効）
    expect(legacy.nextRunAt).toBeNull(); // no next-run advertised （次回実行は提示しない）
    // The ordinary task is unaffected — enabled with a real next-run.
    // 通常のタスクは影響を受けない — 有効で、実際の次回実行時刻を持つ。
    const ok = res.body.tasks.find(
      (t: { id: string }) => t.id === normal.body.id,
    );
    expect(ok.enabled).toBe(true);
    expect(typeof ok.nextRunAt).toBe('number');
  });

  // 【補足】旧形式のガード付きタスクの手動実行は 409 task_legacy_unsupported で拒否し、記録を残さないこと。
  // エラーメッセージは、タスクを作り直す方法（create_sub_session ツールの利用）を案内する。
  it('refuses a manual run for a legacy guarded task (409 task_legacy_unsupported, no record)', async () => {
    // The direct `/run` path is a second fail-closed guard: the task's on-disk
    // `enabled` may still be true, so the disabled check is not enough. Running
    // it here would execute the prompt with its removed safety gate ignored.
    // 直接の `/run` 経路は 2 つ目の安全側ガードである: ディスク上の `enabled` はまだ true かもしれないので、
    // 無効チェックだけでは足りない。ここで実行すると、廃止された安全ゲートを無視してプロンプトを実行してしまう。
    await seedTask({
      id: 'legacy-run',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_000_000,
      enabled: true,
      sessionId: 'sess-legacy-run',
      condition: 'only when files changed',
    });
    const res = await request(h.app).post('/scheduled-tasks/legacy-run/run');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('task_legacy_unsupported');
    // The message points at re-creating the task / the create_sub_session path.
    // メッセージは、タスクの作り直し／create_sub_session を使う方法を案内している。
    expect(res.body.error).toContain('create_sub_session');
    // No phantom run recorded and lastFiredAt untouched.
    // 実体のない実行は記録されず、lastFiredAt も変わらない。
    const list = await request(h.app).get('/scheduled-tasks');
    const t = list.body.tasks.find(
      (x: { id: string }) => x.id === 'legacy-run',
    );
    expect(t.runs).toEqual([]);
    expect(t.lastFiredAt).toBe(1_700_000_000_000);
  });

  // 【補足】旧形式タスクの拒否（書き込みなし）も、後続の世代チェックで 503 に置き換えず 409 のまま返すこと。
  it('preserves a no-write legacy rejection when the generation closes', async () => {
    await teardown(h);
    let checks = 0;
    h = await makeHarness(true, {
      closed: false,
      assertOpen() {
        checks += 1;
        if (checks > 1) {
          throw Object.assign(new Error('generation closed'), {
            code: 'workspace_generation_closed',
          });
        }
      },
      close() {},
    });
    await seedTask({
      id: 'legacy-run',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_000_000,
      enabled: true,
      sessionId: 'sess-legacy-run',
      condition: 'only when files changed',
    });

    const res = await request(h.app).post('/scheduled-tasks/legacy-run/run');

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('task_legacy_unsupported');
    expect(checks).toBe(1);
  });

  // 【補足】旧形式のガード付きタスクを PATCH で有効化しようとしたら 409 task_legacy_unsupported で拒否し、
  // 無効のまま残すこと。
  it('refuses to enable a legacy guarded task via PATCH (409 task_legacy_unsupported)', async () => {
    // `toView` reports the task disabled, so the only PATCH the UI sends is the
    // Enable toggle. Accepting it (200) would read back disabled again — an
    // Enable control that can never succeed with no error. Reject it instead.
    // `toView` はこのタスクを無効と報告するので、UI が送る PATCH は「有効化」トグルだけになる。
    // それを受け入れて（200）も読み戻すとまた無効になる — エラーも出ずに決して成功しない有効化操作に
    // なってしまう。代わりに拒否する。
    await seedTask({
      id: 'legacy-enable',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: null,
      enabled: false,
      sessionId: 'sess-legacy-enable',
      condition: 'only when files changed',
    });
    const res = await request(h.app)
      .patch('/scheduled-tasks/legacy-enable')
      .send({ enabled: true });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('task_legacy_unsupported');
    // The task stays disabled on disk (no write) and still reads back disabled.
    // タスクはディスク上で無効のまま（書き込みなし）で、読み戻しても無効のまま。
    const list = await request(h.app).get('/scheduled-tasks');
    const t = list.body.tasks.find(
      (x: { id: string }) => x.id === 'legacy-enable',
    );
    expect(t.enabled).toBe(false);
  });

  // 【補足】旧形式タスクへの PATCH 拒否も、書き込みが無ければ世代チェックで上書きされず 409 のまま返ること。
  it('preserves a legacy PATCH rejection when no mutation committed', async () => {
    await teardown(h);
    let checks = 0;
    h = await makeHarness(true, {
      closed: false,
      assertOpen() {
        checks += 1;
        if (checks > 1) {
          throw Object.assign(new Error('generation closed'), {
            code: 'workspace_generation_closed',
          });
        }
      },
      close() {},
    });
    await seedTask({
      id: 'legacy-enable',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: null,
      enabled: false,
      sessionId: 'sess-legacy-enable',
      condition: 'only when files changed',
    });

    const res = await request(h.app)
      .patch('/scheduled-tasks/legacy-enable')
      .send({ enabled: true });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('task_legacy_unsupported');
    expect(checks).toBe(1);
  });

  // 【補足】一回限りタスクを手動実行すると、ストアから取り除かれること（スケジューラーが再度発火しないように）。
  // 応答には実行記録が載り、nextRunAt は null。
  it('removes a ONE-SHOT task on manual run (so the scheduler cannot fire it again)', async () => {
    await seedTask({
      id: 'os-run',
      cron: '0 9 1 1 *',
      prompt: 'p',
      recurring: false,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_000_000,
      enabled: true,
    });
    const res = await request(h.app).post('/scheduled-tasks/os-run/run');
    expect(res.status).toBe(200);
    expect(res.body.runs.at(-1).kind).toBe('manual'); // run recorded in response （応答に実行が記録されている）
    expect(res.body.nextRunAt).toBeNull(); // consumed — no future fire advertised （消費済み — 今後の発火は提示されない）
    // The one-shot is gone from the store — its single fire already happened.
    // 一回限りタスクはストアから消えている — 唯一の発火は既に起きたため。
    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks).toEqual([]);
  });

  // 【補足】一回限りタスクを手動実行で消費したら、そのタスクのチャネル配信の許可も取り消されること
  // （次回の発火は無いので、残った許可が悪用されないようにする）。
  it('revokes channel delivery when a manual run consumes a one-shot task', async () => {
    const delivery = {
      kind: 'channel',
      target: {
        channelName: 'dingtalk',
        type: 'user' as const,
        id: 'user-1',
      },
    };
    const created = await create({
      cron: '0 9 1 1 *',
      prompt: 'p',
      recurring: false,
      delivery,
    });

    const res = await request(h.app).post(
      `/scheduled-tasks/${created.body.id}/run`,
    );

    expect(res.status).toBe(200);
    const firedAt = res.body.lastFiredAt + 60_000;
    expect(
      h.channelDeliveryAuthorizations.consume(h.workspace, {
        sessionId: created.body.sessionId,
        deliveryId: `${created.body.id}:${firedAt}`,
        source: 'scheduled',
        taskId: created.body.id,
        firedAt,
        target: delivery.target,
      }),
    ).toBe(false);
  });

  // 【補足】繰り返しタスクは手動実行してもストアに残る（lastFiredAt が更新されるだけ）。
  it('keeps a RECURRING task on manual run (only stamps lastFiredAt)', async () => {
    await seedTask({
      id: 'rec-run',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_000_000,
      enabled: true,
    });
    const res = await request(h.app).post('/scheduled-tasks/rec-run/run');
    expect(res.status).toBe(200);
    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks).toHaveLength(1); // still scheduled （引き続きスケジュールされている）
  });

  // 【補足】1 ワークスペースあたりのタスク上限（50 件）を超える作成は 409 max_tasks_reached とし、
  // 上限は spawn の前に事前チェックするので、超過時にセッションを作らない（後片付けも不要）こと。
  it('rejects a create past the max-tasks cap without spawning a session', async () => {
    for (let i = 0; i < 50; i++) {
      const r = await create({ cron: '0 9 * * *', prompt: `p${i}` });
      expect(r.status).toBe(201);
    }
    const over = await create({ cron: '0 9 * * *', prompt: 'overflow' });
    expect(over.status).toBe(409);
    expect(over.body.code).toBe('max_tasks_reached');
    // The cap is pre-checked BEFORE spawning, so an over-cap create never mints
    // a session — no orphan task session to roll back (spawned stays at 50).
    // 上限は spawn の「前に」事前チェックされるので、上限超過の作成ではセッションが生成されない —
    // ロールバックすべき孤児のタスクセッションも無い（spawned は 50 のまま）。
    expect(h.bridge.spawned).toHaveLength(50);
    expect(h.bridge.closed).toEqual([]);
  });

  // 【補足】事前チェック時点では 49 件で通過したが、spawn 中に別の書き込みで 50 件に達した（競合）場合:
  // ロック内の最終チェックで 409 max_tasks_reached を返し、生成済みセッション（sess-1）を閉じ、
  // 並行して書かれたタスクは残すこと。書き込みが無いので 4 回目以降の世代チェック（例外になる細工）は
  // 行われず（checks が 3 のまま）、409 が 503 に置き換わらないことも確認する。
  it('preserves a concurrent max-tasks response when no mutation committed', async () => {
    await teardown(h);
    let checks = 0;
    h = await makeHarness(true, {
      closed: false,
      assertOpen() {
        checks += 1;
        if (checks > 3) {
          throw Object.assign(new Error('generation closed'), {
            code: 'workspace_generation_closed',
          });
        }
      },
      close() {},
    });
    const file = getCronFilePath(h.workspace);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const tasks = Array.from({ length: 49 }, (_, index) => ({
      id: `task-${index}`,
      cron: '0 9 * * *',
      prompt: `prompt-${index}`,
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_000_000,
      enabled: true,
    }));
    await fsp.writeFile(file, JSON.stringify(tasks), 'utf8');
    const spawnOrAttach = h.bridge.spawnOrAttach;
    h.bridge.spawnOrAttach = async (req) => {
      const session = await spawnOrAttach(req);
      await fsp.writeFile(
        file,
        JSON.stringify([
          ...tasks,
          {
            id: 'concurrent-task',
            cron: '0 9 * * *',
            prompt: 'concurrent prompt',
            recurring: true,
            createdAt: 1_700_000_000_000,
            lastFiredAt: 1_700_000_000_000,
            enabled: true,
          },
        ]),
        'utf8',
      );
      return session;
    };

    const res = await create({ cron: '0 9 * * *', prompt: 'overflow' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('max_tasks_reached');
    expect(checks).toBe(3);
    expect(h.bridge.spawned).toEqual(['sess-1']);
    expect(h.bridge.closed).toEqual(['sess-1']);
    const stored = await readCronTasks(h.workspace);
    expect(stored).toHaveLength(50);
    expect(stored.at(-1)?.id).toBe('concurrent-task');
  });

  // 【補足】PATCH で cron・プロンプト・繰り返し指定を一度に更新でき、応答と一覧に反映されること。
  it('updates cron / prompt / recurring via PATCH', async () => {
    const created = await create({
      cron: '0 9 * * *',
      prompt: 'orig',
      recurring: true,
    });
    const id = created.body.id as string;

    const patch = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ cron: '30 12 * * 1-5', prompt: 'updated', recurring: false });
    expect(patch.status).toBe(200);
    expect(patch.body).toMatchObject({
      cron: '30 12 * * 1-5',
      prompt: 'updated',
      recurring: false,
    });

    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks[0]).toMatchObject({
      cron: '30 12 * * 1-5',
      prompt: 'updated',
      recurring: false,
    });
  });

  // 【補足】タスク名を変えると紐付けセッションの表示名も追随すること。cron だけの変更では名前を触らず、
  // 名前を消すとセッション名はプロンプト本文に戻る。
  it('renames the bound session to follow the task name via PATCH', async () => {
    const created = await create({
      name: 'Old',
      cron: '0 9 * * *',
      prompt: 'p',
    });
    const id = created.body.id as string;
    const sid = created.body.sessionId as string;
    expect(h.bridge.named).toEqual([
      { sessionId: sid, displayName: 'Old', titleSource: 'auto' },
    ]);

    // Renaming the task re-labels its session.
    // タスク名を変えると、そのセッションの表示名も付け直される。
    const rename = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ name: 'New' });
    expect(rename.status).toBe(200);
    expect(h.bridge.named).toContainEqual({
      sessionId: sid,
      displayName: 'New',
      titleSource: 'auto',
    });

    // A bare cron edit does NOT re-touch the session name.
    // cron だけの編集では、セッション名に触れ「ない」。
    const count = h.bridge.named.length;
    await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ cron: '0 10 * * *' });
    expect(h.bridge.named).toHaveLength(count);

    // Clearing the name falls the session label back to the prompt.
    // 名前を消すと、セッションの表示名はプロンプトに戻る。
    await request(h.app).patch(`/scheduled-tasks/${id}`).send({ name: '' });
    expect(h.bridge.named).toContainEqual({
      sessionId: sid,
      displayName: 'p',
      titleSource: 'auto',
    });
  });

  // 【補足】PATCH の不正な cron は 400 invalid_cron とし、保存済みの cron を変えないこと。
  it('rejects an invalid cron via PATCH', async () => {
    const created = await create({ cron: '0 9 * * *', prompt: 'x' });
    const id = created.body.id as string;
    const patch = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ cron: 'nope' });
    expect(patch.status).toBe(400);
    expect(patch.body.code).toBe('invalid_cron');
    // The bad PATCH must not have mutated the stored cron.
    // 不正な PATCH が保存済みの cron を変更していてはならない。
    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks[0].cron).toBe('0 9 * * *');
  });

  // 【補足】更新できるフィールドを 1 つも含まない PATCH（空ボディ）は 400 empty_patch。
  it('rejects a PATCH with no updatable fields', async () => {
    const created = await create({ cron: '0 9 * * *', prompt: 'x' });
    const id = created.body.id as string;
    const patch = await request(h.app).patch(`/scheduled-tasks/${id}`).send({});
    expect(patch.status).toBe(400);
    expect(patch.body.code).toBe('empty_patch');
  });

  // 【補足】作成時の入力検証: プロンプト 100,000 文字超 → invalid_prompt、名前 200 文字超 → invalid_name、
  // recurring / enabled が boolean 以外（'yes' や 1）→ invalid_recurring / invalid_enabled。
  // JavaScript は暗黙の型変換が緩いので、ルート側で型を厳密に確認していることの検証。
  it('enforces POST field limits and boolean types', async () => {
    const longPrompt = await create({
      cron: '0 9 * * *',
      prompt: 'x'.repeat(100_001),
    });
    expect(longPrompt.status).toBe(400);
    expect(longPrompt.body.code).toBe('invalid_prompt');

    const longName = await create({
      cron: '0 9 * * *',
      prompt: 'x',
      name: 'n'.repeat(201),
    });
    expect(longName.status).toBe(400);
    expect(longName.body.code).toBe('invalid_name');

    const badRecurring = await create({
      cron: '0 9 * * *',
      prompt: 'x',
      recurring: 'yes',
    });
    expect(badRecurring.status).toBe(400);
    expect(badRecurring.body.code).toBe('invalid_recurring');

    const badEnabled = await create({
      cron: '0 9 * * *',
      prompt: 'x',
      enabled: 1,
    });
    expect(badEnabled.status).toBe(400);
    expect(badEnabled.body.code).toBe('invalid_enabled');
  });

  // 【補足】廃止されたフィールド（runMode）を送ってきたら、黙って無視せず 400 unsupported_field で知らせること。
  // メッセージはフィールド名と代替手段（create_sub_session ツール）を示し、タスクもセッションも作らない。
  it('rejects a POST carrying the removed `runMode` field (400 unsupported_field, nothing created)', async () => {
    const res = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      runMode: 'isolated',
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('unsupported_field');
    // The message names the field and points to the create_sub_session path.
    // メッセージはフィールド名を挙げ、create_sub_session を使う方法を案内する。
    expect(res.body.error).toContain('runMode');
    expect(res.body.error).toContain('create_sub_session');
    // The task must not land on disk, and no session is spawned for it.
    // タスクはディスクに書かれてはならず、そのためのセッションも生成されない。
    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks).toEqual([]);
    expect(h.bridge.spawned).toEqual([]);
  });

  // 【補足】同じく廃止された condition フィールドを作成時に送ったら 400 unsupported_field。
  // （condition は内部的にはゲートのダウングレード用ヒューズとして保存されるが、クライアントからは受け付けない）
  it('rejects a POST carrying the removed `condition` field (400 unsupported_field, nothing created)', async () => {
    const res = await create({
      cron: '0 9 * * *',
      prompt: 'p',
      condition: 'only when files changed',
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('unsupported_field');
    expect(res.body.error).toContain('condition');
    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks).toEqual([]);
    expect(h.bridge.spawned).toEqual([]);
  });

  // 【補足】PATCH に runMode が含まれていたら、他のフィールド（prompt）の更新も含めて全体を拒否し、タスクを変えないこと。
  it('rejects a PATCH carrying the removed `runMode` field (400 unsupported_field, task unchanged)', async () => {
    const created = await create({ cron: '0 9 * * *', prompt: 'orig' });
    const id = created.body.id as string;

    const patch = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ prompt: 'updated', runMode: 'isolated' });
    expect(patch.status).toBe(400);
    expect(patch.body.code).toBe('unsupported_field');
    expect(patch.body.error).toContain('runMode');

    // The rejected PATCH must not have mutated the stored task.
    // 拒否された PATCH が保存済みのタスクを変更していてはならない。
    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks[0].prompt).toBe('orig');
  });

  // 【補足】PATCH に condition が含まれていた場合も同様に全体を拒否する。
  it('rejects a PATCH carrying the removed `condition` field (400 unsupported_field, task unchanged)', async () => {
    const created = await create({ cron: '0 9 * * *', prompt: 'orig' });
    const id = created.body.id as string;

    const patch = await request(h.app)
      .patch(`/scheduled-tasks/${id}`)
      .send({ prompt: 'updated', condition: 'x' });
    expect(patch.status).toBe(400);
    expect(patch.body.code).toBe('unsupported_field');
    expect(patch.body.error).toContain('condition');

    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks[0].prompt).toBe('orig');
  });

  // Seeds the on-disk file directly so a task can carry a real prior fire.
  // ディスク上のファイルに直接書き込み、タスクが実際の過去の発火記録を持てるようにする。
  // 【補足】ルート経由では作れない状態（旧形式タスク、過去の lastFiredAt、壊れた runs など）を用意するのに使う。
  // const の関数式だがファイル前半のテストからも使えるのは、テスト本体（it のコールバック）が
  // describe 本体の実行完了後に走り、その時点では初期化済みだから。
  const seedTask = async (task: Record<string, unknown>) => {
    const file = getCronFilePath(h.workspace);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, JSON.stringify([task]), 'utf8');
  };

  // 【補足】「コミット中に世代が閉じる」系テスト用の、紐付けセッション付き繰り返しタスクの雛形。
  const staleMutationTask = () => ({
    id: 'stale-task',
    cron: '0 9 * * *',
    prompt: 'original',
    recurring: true,
    createdAt: 1_700_000_000_000,
    lastFiredAt: 1_700_000_000_000,
    enabled: true,
    sessionId: 'stale-session',
  });

  // 【補足】PATCH の書き込み中に世代が閉じたら 503 を返し、cron ファイルを元の内容に戻すこと。
  it('rolls back a PATCH that commits while the generation closes', async () => {
    await teardown(h);
    h = await makeHarness(true, closeGenerationDuringCronCommit());
    const original = staleMutationTask();
    await seedTask(original);

    const res = await request(h.app)
      .patch('/scheduled-tasks/stale-task')
      .send({ prompt: 'stale update' });

    expect(res.status).toBe(503);
    expect(await readCronTasks(h.workspace)).toEqual([original]);
  });

  // 【補足】DELETE の書き込み中に世代が閉じたら 503 を返し、削除を取り消し、セッションも閉じないこと。
  it('rolls back a DELETE that commits while the generation closes', async () => {
    await teardown(h);
    h = await makeHarness(true, closeGenerationDuringCronCommit());
    const original = staleMutationTask();
    await seedTask(original);

    const res = await request(h.app).delete('/scheduled-tasks/stale-task');

    expect(res.status).toBe(503);
    expect(await readCronTasks(h.workspace)).toEqual([original]);
    expect(h.bridge.closed).toEqual([]);
  });

  // 【補足】手動実行の記録の書き込み中に世代が閉じたら 503 を返し、実行記録を取り消すこと。
  it('rolls back a manual run that commits while the generation closes', async () => {
    await teardown(h);
    h = await makeHarness(true, closeGenerationDuringCronCommit());
    const original = staleMutationTask();
    await seedTask(original);

    const res = await request(h.app).post('/scheduled-tasks/stale-task/run');

    expect(res.status).toBe(503);
    expect(await readCronTasks(h.workspace)).toEqual([original]);
  });

  // 【補足】name / enabled / runs を持たない旧形式（ツールが以前に書いた形式）のタスクを、一覧では
  // name: null、enabled: true、runs: [] に正規化して返すこと（後方互換性）。
  it('normalizes a legacy task (no name/enabled) on GET', async () => {
    // Pre-fields format, as tool-created tasks were written before this PR.
    // これらのフィールドが導入される前の形式。この PR 以前にツールが作ったタスクはこう書かれていた。
    await seedTask({
      id: 'leg1',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: null,
    });
    const res = await request(h.app).get('/scheduled-tasks');
    expect(res.status).toBe(200);
    // Backward compatibility: absent name → null, absent enabled → true.
    // 後方互換性: name が無ければ null、enabled が無ければ true。
    expect(res.body.tasks[0]).toMatchObject({
      id: 'leg1',
      name: null,
      enabled: true,
    });
    // Absent runs normalizes to an empty array (never undefined on the wire).
    // runs が無ければ空配列に正規化する（通信上で undefined にはしない）。
    expect(res.body.tasks[0].runs).toEqual([]);
  });

  // 【補足】ディスク上の実行履歴（scheduled: 予定どおりの発火、catch-up: 取りこぼし分の追い付き実行）を
  // 一覧でそのまま返すこと。
  it('surfaces on-disk run history on GET', async () => {
    await seedTask({
      id: 'h1',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_540_000,
      runs: [
        { at: 1_700_000_480_000, kind: 'scheduled' },
        { at: 1_700_000_540_000, kind: 'catch-up' },
      ],
    });
    const res = await request(h.app).get('/scheduled-tasks');
    expect(res.status).toBe(200);
    expect(res.body.tasks[0].runs).toEqual([
      { at: 1_700_000_480_000, kind: 'scheduled' },
      { at: 1_700_000_540_000, kind: 'catch-up' },
    ]);
  });

  // 【補足】nextRunAt（次回実行予定時刻）は有効なタスクでは未来の数値、無効化すると null、再有効化で再び数値になること。
  it('computes nextRunAt for an enabled task and nulls it when disabled', async () => {
    const created = await create({ cron: '0 9 * * *', prompt: 'p' });
    expect(created.status).toBe(201);
    // Enabled → a concrete future fire time.
    // 有効 → 具体的な未来の発火時刻。
    expect(typeof created.body.nextRunAt).toBe('number');
    expect(created.body.nextRunAt).toBeGreaterThan(Date.now());

    // Disabling drops it — a paused task has no next run.
    // 無効化すると消える — 一時停止中のタスクには次回実行が無い。
    const patched = await request(h.app)
      .patch(`/scheduled-tasks/${created.body.id}`)
      .send({ enabled: false });
    expect(patched.status).toBe(200);
    expect(patched.body.nextRunAt).toBeNull();

    // Re-enabling brings it back.
    // 再有効化すると戻る。
    const reenabled = await request(h.app)
      .patch(`/scheduled-tasks/${created.body.id}`)
      .send({ enabled: true });
    expect(typeof reenabled.body.nextRunAt).toBe('number');
  });

  // 【補足】runs が壊れている（at が数値でない）タスクがあれば、黙って捨てずに読み取り失敗（500）として扱うこと。
  // 利用者にファイルの修正か削除を促す方針（fix-or-delete）。
  it('rejects a task whose run history is malformed (fix-or-delete)', async () => {
    // A present-but-corrupt `runs` routes through the same read failure as any
    // other corrupt field rather than being silently dropped.
    // 存在するが壊れている `runs` は、黙って捨てられるのではなく、他の壊れたフィールドと同じ
    // 読み取り失敗の経路をたどる。
    await seedTask({
      id: 'bad1',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: null,
      runs: [{ at: 'not-a-number' }],
    });
    const res = await request(h.app).get('/scheduled-tasks');
    expect(res.status).toBe(500);
    expect(res.body.code).toBe('scheduled_tasks_read_failed');
  });

  // 【補足】ここから数件は「起点（anchor）」の扱いのテスト。スケジューラーは繰り返しタスクなら lastFiredAt、
  // 一回限りタスクなら createdAt を起点に「起点より後で、まだ発火していない枠」を探す。起点が古いままだと、
  // 再読み込み時に過去の枠を「取りこぼし」とみなして追い付き実行（catch-up）してしまうため、
  // スケジュールの意味が変わる操作では起点を現在に置き直す（re-seat）必要がある。
  // このテスト: 一時停止中だった繰り返しタスクを再有効化すると、lastFiredAt が現在（の分の頭）以降に進み、
  // 停止中に「逃した」発火をまとめて実行しないこと。
  it('re-enabling a previously-fired task resumes from now (no catch-up)', async () => {
    const createdAt = 1_700_000_000_000;
    const firedAt = createdAt + 3 * 86_400_000; // a genuine past fire （実際の過去の発火）
    await seedTask({
      id: 'r1',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt,
      lastFiredAt: firedAt,
      enabled: false,
    });
    const now = Date.now();
    const patch = await request(h.app)
      .patch('/scheduled-tasks/r1')
      .send({ enabled: true });
    expect(patch.status).toBe(200);
    expect(patch.body.enabled).toBe(true);
    // lastFiredAt advanced to ~now so the scheduler won't catch up the fires
    // it "missed" while paused.
    // lastFiredAt はほぼ現在まで進められるので、スケジューラーは一時停止中に「逃した」発火を
    // 追い付き実行しない。
    expect(patch.body.lastFiredAt).toBeGreaterThan(firedAt);
    expect(patch.body.lastFiredAt).toBeGreaterThanOrEqual(now - (now % 60_000));
  });

  // 【補足】一度も発火しないまま停止したタスクでも、再有効化時に lastFiredAt を現在に置き直すこと。
  it('re-enabling a recurring task disabled before its first run also resumes from now', async () => {
    // A task paused before ever firing must not catch-up its missed slot on
    // re-enable — every recurring false→true transition is stamped to now.
    // 一度も発火する前に一時停止したタスクも、再有効化時に取りこぼした枠を追い付き実行してはならない —
    // 繰り返しタスクの false→true の遷移はすべて現在時刻で刻印される。
    const createdAt = 1_700_000_000_000;
    const createdMinute = createdAt - (createdAt % 60_000);
    await seedTask({
      id: 'n1',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt,
      lastFiredAt: createdMinute, // never actually fired （実際には一度も発火していない）
      enabled: false,
    });
    const now = Date.now();
    const patch = await request(h.app)
      .patch('/scheduled-tasks/n1')
      .send({ enabled: true });
    expect(patch.status).toBe(200);
    expect(patch.body.lastFiredAt).toBeGreaterThan(createdMinute);
    expect(patch.body.lastFiredAt).toBeGreaterThanOrEqual(now - (now % 60_000));
  });

  // 【補足】予定枠を過ぎてから再有効化した一回限りタスクは、createdAt を現在に置き直して「次の発生時刻」に
  // 発火させること。置き直さないと、次回の再読み込みで取りこぼしとして即発火・削除されてしまう。
  // vi.useFakeTimers({ toFake: ['Date'] }) で Date だけを偽物にし（supertest が使う本物のタイマーは残す）、
  // 時計を当日の 0 時に固定して 9:00 までの余裕を確保している。
  it('re-enabling a one-shot task re-seats its anchor (not fired as missed + deleted)', async () => {
    // A one-shot paused past its slot then re-enabled must fire at its NEXT
    // occurrence, not be read as a missed one-shot on the next reload and
    // silently deleted. Pin the clock at local midnight so the projected 09:00
    // is hours out and the <=90s early one-shot jitter can't undercut `now`.
    // 日本語
    // 予定枠を過ぎて一時停止し、その後再有効化された一回限りタスクは、「次の」発生時刻に発火しなければならず、
    // 次回の再読み込みで取りこぼした一回限りタスクと読まれて黙って削除されてはならない。時計をローカルの
    // 午前 0 時に固定し、予測される 09:00 が数時間先になるようにして、一回限りタスクの最大 90 秒早める
    // ジッターが `now` を下回らないようにする。
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date().setHours(0, 0, 0, 0));
    try {
      const createdAt = 1_700_000_000_000; // long past （ずっと過去）
      await seedTask({
        id: 'o1',
        cron: '0 9 * * *',
        prompt: 'p',
        recurring: false,
        createdAt,
        lastFiredAt: createdAt,
        enabled: false,
      });
      const now = Date.now();
      const patch = await request(h.app)
        .patch('/scheduled-tasks/o1')
        .send({ enabled: true });
      expect(patch.status).toBe(200);
      expect(patch.body.createdAt).toBeGreaterThanOrEqual(now - 5_000); // re-seated （置き直された）
      expect(patch.body.nextRunAt).toBeGreaterThan(now); // fires at NEXT occurrence （次の発生時刻に発火する）
      expect(patch.body.nextRunAt).toBeLessThanOrEqual(now + 86_400_000);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】有効な繰り返しタスクの cron を変えたら、lastFiredAt を現在に置き直すこと
  // （新しい式の過去の枠を、保存直後の再読み込みで遡って発火させないため）。
  it('editing an enabled recurring task cron re-seats the anchor to now (no catch-up on save)', async () => {
    // A bare cron edit must not let the next file-watch reload retroactively
    // fire an already-past slot of the NEW expression — critical for a bound
    // task, whose catch-up runs on every reload, not just initial load.
    // cron だけの編集でも、次のファイル監視による再読み込みで「新しい」式の過去の枠を遡って
    // 発火させてはならない — 紐付けタスクでは特に重要で、その追い付き実行は初回読み込み時だけでなく
    // 再読み込みのたびに走る。
    const createdAt = 1_700_000_000_000;
    const firedAt = createdAt + 3 * 86_400_000; // a genuine past fire （実際の過去の発火）
    await seedTask({
      id: 'c1',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt,
      lastFiredAt: firedAt,
      enabled: true,
      sessionId: 'sess-x',
    });
    const now = Date.now();
    const patch = await request(h.app)
      .patch('/scheduled-tasks/c1')
      .send({ cron: '30 8 * * *' });
    expect(patch.status).toBe(200);
    expect(patch.body.cron).toBe('30 8 * * *');
    expect(patch.body.lastFiredAt).toBeGreaterThan(firedAt);
    expect(patch.body.lastFiredAt).toBeGreaterThanOrEqual(now - (now % 60_000));
  });

  // 【補足】見た目だけ違う等価な cron（`0 9` → `00 9`）への変更では起点を置き直さないこと。
  // 比較は文字列ではなく実効的なスケジュールで行う。保存は書かれたとおり（verbatim）。
  it('a cosmetically-different but equivalent cron does NOT re-seat the anchor', async () => {
    // `0 9 * * *` → `00 9 * * *` fires identically; re-seating would drop a
    // legitimately-pending catch-up. The comparison is on the effective schedule.
    // `0 9 * * *` → `00 9 * * *` は同じように発火する。置き直すと、正当に保留中の追い付き実行を
    // 落としてしまう。比較は実効的なスケジュールに対して行う。
    const createdAt = 1_700_000_000_000;
    const firedAt = createdAt + 3 * 86_400_000;
    await seedTask({
      id: 'eq1',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt,
      lastFiredAt: firedAt,
      enabled: true,
    });
    const patch = await request(h.app)
      .patch('/scheduled-tasks/eq1')
      .send({ cron: '00 9 * * *' });
    expect(patch.status).toBe(200);
    expect(patch.body.cron).toBe('00 9 * * *'); // stored verbatim （書かれたとおりに保存）
    expect(patch.body.lastFiredAt).toBe(firedAt); // anchor untouched （起点はそのまま）
  });

  // 【補足】プロンプトだけの編集では起点（lastFiredAt）を動かさないこと。
  it('editing only the prompt of an enabled recurring task leaves the anchor untouched', async () => {
    // A non-schedule edit must NOT disturb the firing anchor.
    // スケジュール以外の編集で、発火の起点を乱しては「ならない」。
    const createdAt = 1_700_000_000_000;
    const firedAt = createdAt + 3 * 86_400_000;
    await seedTask({
      id: 'p2',
      cron: '0 9 * * *',
      prompt: 'orig',
      recurring: true,
      createdAt,
      lastFiredAt: firedAt,
      enabled: true,
    });
    const patch = await request(h.app)
      .patch('/scheduled-tasks/p2')
      .send({ prompt: 'updated' });
    expect(patch.status).toBe(200);
    expect(patch.body.prompt).toBe('updated');
    expect(patch.body.lastFiredAt).toBe(firedAt); // schedule untouched （スケジュールはそのまま）
  });

  // 【補足】一回限り→繰り返しへの切り替えでは、起点の参照先が createdAt から lastFiredAt に変わるので、
  // lastFiredAt を現在に置き直すこと。
  it('flipping a one-shot task to recurring re-seats the anchor to now', async () => {
    // The anchor source flips from createdAt to lastFiredAt, so re-seat it.
    // 起点の参照元が createdAt から lastFiredAt に切り替わるので、置き直す。
    const createdAt = 1_700_000_000_000;
    await seedTask({
      id: 'x1',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: false,
      createdAt,
      lastFiredAt: createdAt - (createdAt % 60_000),
      enabled: true,
    });
    const now = Date.now();
    const patch = await request(h.app)
      .patch('/scheduled-tasks/x1')
      .send({ recurring: true });
    expect(patch.status).toBe(200);
    expect(patch.body.recurring).toBe(true);
    expect(patch.body.lastFiredAt).toBeGreaterThanOrEqual(now - (now % 60_000));
  });

  // 【補足】繰り返し→一回限りへの切り替えでは、createdAt を現在に置き直して次の発生時刻に発火させること。
  it('flipping recurring→one-shot re-seats createdAt so it fires next, not as missed', async () => {
    // A long-ago createdAt would make the new one-shot read as a MISSED slot the
    // scheduler fires + deletes immediately. Re-seating createdAt to now points
    // its next fire at the upcoming occurrence instead.
    //
    // Pin the clock at local midnight so the projected 09:00 is hours out: a
    // one-shot landing on :00/:30 is jittered EARLY by up to 90s, so a real clock
    // inside that window makes nextRunAt legitimately land before `now`. Fake
    // only Date so supertest's real timers keep working.
    // 日本語
    // 大昔の createdAt のままだと、新しい一回限りタスクは「取りこぼした」枠と読まれ、スケジューラーが
    // 即座に発火して削除してしまう。createdAt を現在に置き直すと、次の発火はこれから来る発生時刻を指す。
    //
    // 時計をローカルの午前 0 時に固定し、予測される 09:00 が数時間先になるようにする: :00/:30 に当たる
    // 一回限りタスクは最大 90 秒「早く」ずらされる（ジッター）ので、実時間がその幅の中にあると nextRunAt が
    // 正当に `now` より前になり得る。Date だけを偽物にして、supertest の本物のタイマーは動かし続ける。
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date().setHours(0, 0, 0, 0));
    try {
      const createdAt = 1_700_000_000_000;
      const firedAt = createdAt + 3 * 86_400_000;
      await seedTask({
        id: 'r2o',
        cron: '0 9 * * *',
        prompt: 'p',
        recurring: true,
        createdAt,
        lastFiredAt: firedAt,
        enabled: true,
      });
      const now = Date.now();
      const patch = await request(h.app)
        .patch('/scheduled-tasks/r2o')
        .send({ recurring: false });
      expect(patch.status).toBe(200);
      expect(patch.body.recurring).toBe(false);
      expect(patch.body.createdAt).toBeGreaterThanOrEqual(now - 5_000); // re-seated （置き直された）
      // The upcoming 09:00, minus at most the 90s early jitter.
      // これから来る 09:00（最大 90 秒の前倒しジッターを差し引いたもの）。
      expect(patch.body.nextRunAt).toBeGreaterThan(now); // fires at NEXT occurrence （次の発生時刻に発火する）
      expect(patch.body.nextRunAt).toBeLessThanOrEqual(now + 86_400_000);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】無効なままスケジュールを編集した場合も、その時点で createdAt を置き直すこと。
  // 後の再有効化（それ自体はスケジュール変更を伴わない）で古い起点が残り、即発火・削除されるのを防ぐ。
  it('re-seats a schedule edit made while DISABLED (so a later re-enable is not a missed fire)', async () => {
    // Edit a disabled one-shot's cron in one request, re-enable in another. The
    // re-seat must happen at edit time (even disabled), or the re-enable — which
    // has no schedule change of its own — leaves a weeks-old anchor that fires
    // + deletes the task immediately.
    // 日本語
    // 無効な一回限りタスクの cron を 1 つのリクエストで編集し、別のリクエストで再有効化する。
    // 置き直しは編集時（無効でも）に行わなければならない。さもないと、自身はスケジュール変更を伴わない
    // 再有効化が数週間前の起点を残し、タスクを即座に発火して削除してしまう。
    const createdAt = 1_700_000_000_000;
    await seedTask({
      id: 'do1',
      cron: '0 9 1 1 *',
      prompt: 'p',
      recurring: false,
      createdAt,
      lastFiredAt: createdAt,
      enabled: false,
    });
    const now = Date.now();
    const patch = await request(h.app)
      .patch('/scheduled-tasks/do1')
      .send({ cron: '30 8 1 1 *' });
    expect(patch.status).toBe(200);
    expect(patch.body.enabled).toBe(false); // still disabled （まだ無効のまま）
    expect(patch.body.createdAt).toBeGreaterThanOrEqual(now - 5_000); // re-seated now （今、置き直された）
  });

  // 【補足】有効な一回限りタスクの cron 編集でも createdAt を置き直し、次の発生時刻（年 1 回の式なら最大約 366 日先）に
  // 発火させること。
  it('editing an ENABLED one-shot cron re-seats createdAt (fires next, not as missed)', async () => {
    // Pin the clock at local midnight so the yearly projection is months out and
    // the <=90s early one-shot jitter on a :00/:30 landing can't undercut `now`.
    // 時計をローカルの午前 0 時に固定し、年 1 回の予測が数か月先になるようにして、:00/:30 に当たる
    // 一回限りタスクの最大 90 秒の前倒しジッターが `now` を下回らないようにする。
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date().setHours(0, 0, 0, 0));
    try {
      const createdAt = 1_700_000_000_000; // long past （ずっと過去）
      await seedTask({
        id: 'eo1',
        cron: '0 9 1 1 *',
        prompt: 'p',
        recurring: false,
        createdAt,
        lastFiredAt: createdAt,
        enabled: true,
      });
      const now = Date.now();
      const patch = await request(h.app)
        .patch('/scheduled-tasks/eo1')
        .send({ cron: '30 8 1 1 *' });
      expect(patch.status).toBe(200);
      expect(patch.body.createdAt).toBeGreaterThanOrEqual(now - 5_000); // re-seated （置き直された）
      expect(patch.body.nextRunAt).toBeGreaterThan(now); // fires at NEXT occurrence （次の発生時刻に発火する）
      // A yearly cron is up to ~366 days out from the pinned midnight; the bound
      // rejects a far-future anchor without assuming which year the test runs in.
      // 年 1 回の cron は、固定した午前 0 時から最大で約 366 日先になる。この上限は、テストが何年に
      // 実行されるかを仮定せずに、遠すぎる未来の起点を弾く。
      expect(patch.body.nextRunAt).toBeLessThanOrEqual(now + 366 * 86_400_000);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】紐付けセッションのアーカイブによって無効化されたタスク（disabledByArchive）の再有効化は
  // 409 task_session_archived で拒否し、書き込まないこと（先にセッションのアーカイブ解除が必要）。
  it('rejects re-enabling an archive-disabled task via PATCH (409, no write)', async () => {
    // Disabled BY archiving its session — re-enabling here would show it enabled
    // while the session stays archived and can't fire. Must unarchive instead.
    // セッションのアーカイブ「によって」無効化されている — ここで再有効化すると、セッションはアーカイブされたまま
    // 発火できないのに有効と表示されてしまう。代わりにアーカイブを解除しなければならない。
    await seedTask({
      id: 'arch1',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_000_000,
      enabled: false,
      disabledByArchive: true,
      sessionId: 'sess-arch',
    });
    const patch = await request(h.app)
      .patch('/scheduled-tasks/arch1')
      .send({ enabled: true });
    expect(patch.status).toBe(409);
    expect(patch.body.code).toBe('task_session_archived');
    // The file was not mutated — the task stays disabled with its marker.
    // ファイルは変更されていない — タスクは目印付きで無効のまま。
    const list = await request(h.app).get('/scheduled-tasks');
    expect(list.body.tasks[0].enabled).toBe(false);
  });

  // 【補足】アーカイブの目印が無い（ユーザー自身が無効化した）タスクは、通常どおり再有効化できること。
  it('still allows re-enabling a user-disabled task (no archive marker) via PATCH', async () => {
    // enabled:false WITHOUT disabledByArchive = the user's own off switch.
    // disabledByArchive を伴わない enabled:false = ユーザー自身によるオフ。
    await seedTask({
      id: 'usr1',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_000_000,
      enabled: false,
    });
    const patch = await request(h.app)
      .patch('/scheduled-tasks/usr1')
      .send({ enabled: true });
    expect(patch.status).toBe(200);
    expect(patch.body.enabled).toBe(true);
  });

  // 【補足】アーカイブで無効化されたタスクでも、有効化以外の編集（cron 変更）は許可すること。
  it('lets an archive-disabled task be edited in other ways (cron) without re-enabling', async () => {
    // Only enabled:true is blocked; a cron edit that leaves it disabled is fine.
    // 阻止されるのは enabled:true だけ。無効のままにする cron の編集は問題ない。
    await seedTask({
      id: 'arch2',
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      createdAt: 1_700_000_000_000,
      lastFiredAt: 1_700_000_000_000,
      enabled: false,
      disabledByArchive: true,
      sessionId: 'sess-arch2',
    });
    const patch = await request(h.app)
      .patch('/scheduled-tasks/arch2')
      .send({ cron: '30 8 * * *' });
    expect(patch.status).toBe(200);
    expect(patch.body.cron).toBe('30 8 * * *');
    expect(patch.body.enabled).toBe(false); // still disabled （まだ無効のまま）
  });
});

// 【補足】scheduledTaskSessionName(): タスク名（またはプロンプト）からセッションの表示名を作る関数のテスト。
// 表示名は UI やターミナルに出るため、空白の正規化・制御文字の除去・長さ制限・双方向テキスト制御文字の除去を行う。
// 呼び出し元: scheduled-tasks.ts のセッション命名処理と packages/cli/src/serve/scheduled-task-keepalive.ts。
describe('scheduledTaskSessionName', () => {
  // 【補足】前後の空白を除き、連続する空白を 1 つにまとめて 1 行のタイトルにすること。
  it('keeps the title flat and collapses whitespace', () => {
    expect(scheduledTaskSessionName('  Daily   digest ')).toBe('Daily digest');
  });

  // 【補足】ANSI エスケープシーケンス（`\x1b[31m` = 文字色を赤にする CSI シーケンス）などの制御文字を除去すること。
  // 制御文字が残ると、ブリッジ側のタイトル検査が名前変更自体を拒否してしまう。
  it('strips terminal control sequences (else the bridge guard drops the rename)', () => {
    // The CSI sequence is flattened to a space (and collapsed), leaving no
    // control char to trip the bridge's title guard.
    // CSI シーケンスは空白 1 つに平坦化され（さらに連続空白はまとめられ）、ブリッジのタイトル検査に
    // 引っかかる制御文字は残らない。
    const name = scheduledTaskSessionName('ab\x1b[31mc');
    expect(name).toBe('ab c');
    // eslint-disable-next-line no-control-regex
    expect(/[\x00-\x1f\x7f-\x9f]/.test(name)).toBe(false);
  });

  // 【補足】60 文字の上限で切り詰めるとき、サロゲートペア（UTF-16 で 2 単位を使う絵文字など）を途中で
  // 分断しないこと。JavaScript の文字列は UTF-16 単位で length を数えるため、単純な slice() だと
  // 上位サロゲートだけが残って文字化けする。切り詰めた場合は末尾に「…」が付く。
  it('truncates on a code-point boundary (no lone surrogate)', () => {
    // 59 ASCII then an emoji straddling the 60-char cap — a naive slice would
    // split its surrogate pair, leaving an orphaned high surrogate.
    // ASCII 59 文字の後に、60 文字の上限をまたぐ絵文字を置く — 単純な slice ではそのサロゲートペアが
    // 分断され、相方のいない上位サロゲートが残ってしまう。
    const name = scheduledTaskSessionName('x'.repeat(59) + '\u{1F600}tail');
    for (let i = 0; i < name.length; i++) {
      const c = name.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff) {
        const next = name.charCodeAt(i + 1);
        expect(next >= 0xdc00 && next <= 0xdfff).toBe(true); // always paired （常にペアになっている）
      }
    }
    expect(name.endsWith('…')).toBe(true);
  });

  // 【補足】Unicode の双方向テキスト制御文字（RLO や LRI などの bidi override / isolate）を除去すること。
  // これらは表示上の文字順を入れ替えられるため、「invfdp.exe」を別の名前に見せかける
  // Trojan Source 型の偽装に使われ得る。ブリッジ側の検査は C0 制御文字と DEL しか見ないので、ここで防ぐ。
  it('strips Unicode bidi override/isolate chars (Trojan-Source reordering defense)', () => {
    // The bridge's title guard only rejects C0/DEL, so bidi controls (all
    // > 0x9f) slip through and would visually reorder the label in renderers
    // that honor bidi. Inputs are built from code points so this test file
    // itself carries no reordering controls.
    // ブリッジのタイトル検査は C0 制御文字と DEL しか拒否しないので、bidi 制御文字（すべて 0x9f より大きい）は
    // すり抜けてしまい、bidi を解釈する描画環境ではラベルの見た目の順序を入れ替えてしまう。
    // 入力はコードポイントから組み立てているので、このテストファイル自体には並べ替え用の制御文字は含まれない。
    const RLO = String.fromCodePoint(0x202e); // right-to-left override （右から左への上書き）
    expect(scheduledTaskSessionName(`inv${RLO}fdp.exe`)).toBe('invfdp.exe');
    // Every isolate (U+2066 LRI, U+2067 RLI, U+2068 FSI, U+2069 PDI) too.
    // すべての isolate 文字（U+2066 LRI、U+2067 RLI、U+2068 FSI、U+2069 PDI）も同様。
    const isolates = [0x2066, 0x2067, 0x2068, 0x2069]
      .map((c) => String.fromCodePoint(c))
      .join('');
    expect(scheduledTaskSessionName(`a${isolates}b`)).toBe('ab');
    // And the remaining embedding/override chars (U+202A-U+202D).
    // そして残りの embedding / override 文字（U+202A〜U+202D）も。
    const embeds = [0x202a, 0x202b, 0x202c, 0x202d]
      .map((c) => String.fromCodePoint(c))
      .join('');
    expect(scheduledTaskSessionName(`x${embeds}y`)).toBe('xy');
    // And the standalone directional marks (U+061C ALM, U+200E LRM, U+200F RLM),
    // which are also Bidi_Control but invisible rather than reordering.
    // さらに単独の方向マーク（U+061C ALM、U+200E LRM、U+200F RLM）も。これらも Bidi_Control だが、
    // 並べ替えではなく不可視の文字として働く。
    const marks = [0x061c, 0x200e, 0x200f]
      .map((c) => String.fromCodePoint(c))
      .join('');
    expect(scheduledTaskSessionName(`m${marks}n`)).toBe('mn');
  });
});

// ── Workspace-qualified routes ──────────────────────────────────────────────
// ── ワークスペース修飾付きルート（/workspaces/:workspace/scheduled-tasks） ──
// 【補足】デーモンが複数のワークスペースを扱う構成で、URL のワークスペース ID（またはエンコードした絶対パス）
// から対象ランタイムを解決し、そのワークスペース固有の cron ファイル・ブリッジでタスクを操作するルートのテスト。

// 【補足】テスト用の簡易ワークスペースランタイム。provenance: 'live-conversation' は、Conversations 機能
// （ライブ会話）用にデーモンが内部的に持つワークスペースを表し、通常の一覧（list）からは隠される。
interface QualifiedRuntime {
  workspaceId: string;
  workspaceCwd: string;
  sessionRuntimeBaseDir: string;
  trusted: boolean;
  provenance?: 'existing' | 'live-conversation';
  bridge: StubBridge;
}

interface QualifiedHarness {
  app: express.Application;
  scratch: string;
  primary: QualifiedRuntime;
  secondary: QualifiedRuntime;
  untrusted: QualifiedRuntime;
  activity: ConversationRuntimeActivityGate;
  workspaceRegistry: WorkspaceRegistry;
}

/** A registry stub exposing only what the qualified route resolver touches:
 * lookup by id, lookup by cwd, and list (for the mismatch fallback). */
// ワークスペースレジストリのスタブ。修飾付きルートのリゾルバーが触るものだけを公開する:
// ID による検索、cwd による検索、そして（不一致時のフォールバック用の）一覧。
// 【補足】先頭のランタイムをプライマリとみなす。live-conversation のランタイムは list / getBy* からは隠し、
// listAll / getManagedBy* からは見えるようにして、本物のレジストリの「内部ワークスペース」の扱いを再現する。
// resolveLiveSessionOwner は各ランタイムのブリッジにセッションの有無を問い合わせ、
// 見つからない / 1 つ / 複数（ambiguous）を返す（既存セッション紐付け時の所有者判定に使われる）。
function makeStubRegistry(runtimes: QualifiedRuntime[]): WorkspaceRegistry {
  const asRuntime = (r: QualifiedRuntime) => r as unknown as WorkspaceRuntime;
  const entries = runtimes.map((runtime, index) => ({
    workspaceId: runtime.workspaceId,
    workspaceCwd: runtime.workspaceCwd,
    primary: index === 0,
    removable: index !== 0,
    get internal() {
      return runtime.provenance === 'live-conversation';
    },
    registrationIds: [],
    lastGenerationId: 1,
    state: 'active' as const,
    current: {
      generationId: 1,
      policyRevision: 'test',
      runtime: asRuntime(runtime),
      guard: {
        closed: false,
        assertOpen: () => {},
        close: () => {},
      },
    },
    configuredRevision: 'test',
    appliedRevision: 'test',
  }));
  return {
    list: () =>
      runtimes
        .filter((runtime) => runtime.provenance !== 'live-conversation')
        .map(asRuntime),
    listEntries: () => entries.filter((entry) => !entry.internal),
    listAll: () => runtimes.map(asRuntime),
    listAllEntries: () => entries,
    getEntryByWorkspaceId: (id: string) =>
      entries.find((entry) => entry.workspaceId === id),
    getEntryByWorkspaceCwd: (cwd: string) =>
      entries.find((entry) => entry.workspaceCwd === cwd),
    getManagedEntryByWorkspaceId: (id: string) =>
      entries.find((entry) => entry.workspaceId === id),
    getManagedEntryByWorkspaceCwd: (cwd: string) =>
      entries.find((entry) => entry.workspaceCwd === cwd),
    getByWorkspaceId: (id: string) => {
      const found = runtimes.find((r) => r.workspaceId === id);
      return found?.provenance === 'live-conversation'
        ? undefined
        : found
          ? asRuntime(found)
          : undefined;
    },
    getByWorkspaceCwd: (cwd: string) => {
      const found = runtimes.find((r) => r.workspaceCwd === cwd);
      return found?.provenance === 'live-conversation'
        ? undefined
        : found
          ? asRuntime(found)
          : undefined;
    },
    getManagedByWorkspaceId: (id: string) => {
      const found = runtimes.find((runtime) => runtime.workspaceId === id);
      return found ? asRuntime(found) : undefined;
    },
    getManagedByWorkspaceCwd: (cwd: string) => {
      const found = runtimes.find((runtime) => runtime.workspaceCwd === cwd);
      return found ? asRuntime(found) : undefined;
    },
    resolveLiveSessionOwner: (sessionId: string) => {
      const matches = runtimes.filter((runtime) => {
        try {
          runtime.bridge.getSessionSummary(sessionId);
          return true;
        } catch (error) {
          if (error instanceof SessionNotFoundError) return false;
          throw error;
        }
      });
      if (matches.length === 0) return { kind: 'not_found' };
      if (matches.length === 1) {
        return { kind: 'found', runtime: asRuntime(matches[0]!) };
      }
      return { kind: 'ambiguous', runtimes: matches.map(asRuntime) };
    },
  } as unknown as WorkspaceRegistry;
}

// 【補足】3 つのワークスペース（primary: 信頼済み、secondary: 信頼済み、untrusted: 未信頼）を作り、
// 本物のサーバーと同様に `/scheduled-tasks`（プライマリ用）と修飾付きルートの両方を同じアプリに登録する。
// 各ランタイムは独自の sessionRuntimeBaseDir を持ち、cron ファイルもワークスペースごとに分かれる。
// activity（ConversationRuntimeActivityGate）は Conversations ランタイムへの処理を数え、
// デーモン終了時に「新規受付停止＋実行中処理の完了待ち」を行うゲート。
async function makeQualifiedHarness(): Promise<QualifiedHarness> {
  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'sched-wsq-'));
  Storage.setRuntimeBaseDir(scratch);

  const mkRuntime = async (
    name: string,
    trusted: boolean,
  ): Promise<QualifiedRuntime> => {
    const workspaceCwd = path.join(scratch, name);
    await fsp.mkdir(workspaceCwd, { recursive: true });
    return {
      workspaceId: `id-${name}`,
      workspaceCwd,
      sessionRuntimeBaseDir: path.join(scratch, `runtime-${name}`),
      trusted,
      bridge: makeStubBridge(),
    };
  };

  const primary = await mkRuntime('primary', true);
  const secondary = await mkRuntime('secondary', true);
  const untrusted = await mkRuntime('untrusted', false);
  const runtimes = [primary, secondary, untrusted];
  const activity = new ConversationRuntimeActivityGate();
  const workspaceRegistry = makeStubRegistry(runtimes);

  const app = express();
  app.use(express.json());
  // Both surfaces share the app, as in the real server: the primary's own
  // cron file behind `/scheduled-tasks`, every workspace behind the qualified
  // route. `bridge`-per-runtime comes from the registry.
  // 本物のサーバーと同様に、両方の窓口が同じアプリを共有する: `/scheduled-tasks` の背後には
  // プライマリ自身の cron ファイル、修飾付きルートの背後にはすべてのワークスペース。
  // ランタイムごとの `bridge` はレジストリから得る。
  registerScheduledTasksRoutes(app, {
    boundWorkspace: primary.workspaceCwd,
    mutate: () => (_req, _res, next) => next(),
    safeBody,
    bridge: primary.bridge,
    getRuntime: () => primary as unknown as WorkspaceRuntime,
    workspaceRegistry,
  });
  registerWorkspaceQualifiedScheduledTasksRoutes(app, {
    workspaceRegistry,
    mutate: () => (_req, _res, next) => next(),
    safeBody,
    manageScheduledTaskSessions: true,
    conversationRuntimeActivity: activity,
  });
  return {
    app,
    scratch,
    primary,
    secondary,
    untrusted,
    activity,
    workspaceRegistry,
  };
}

// 【補足】修飾付きルートのテスト。ワークスペース間でタスク・セッション・cron ファイルが混ざらないこと、
// 信頼・内部ワークスペース・終了処理（drain）の扱いが正しいことを検証する。
describe('workspace-qualified scheduled-tasks routes', () => {
  let h: QualifiedHarness;

  beforeEach(async () => {
    h = await makeQualifiedHarness();
  });
  afterEach(async () => {
    Storage.setRuntimeBaseDir(null);
    await fsp.rm(h.scratch, { recursive: true, force: true });
  });

  // 【補足】qualified: 修飾付きルートの URL を作る。cronFilePath: そのランタイムのベースディレクトリを
  // 一時的に有効にした状態で cron ファイルのパスを求める（Storage.runWithResolvedRuntimeBaseDir）。
  const qualified = (id: string) => `/workspaces/${id}/scheduled-tasks`;
  const cronFilePath = (runtime: QualifiedRuntime) =>
    Storage.runWithResolvedRuntimeBaseDir(runtime.sessionRuntimeBaseDir, () =>
      getCronFilePath(runtime.workspaceCwd),
    );

  // 【補足】secondary 宛ての作成は secondary のブリッジでセッションを生成し、secondary の一覧にだけ現れ、
  // プライマリには影響しないこと。
  it('creates a task in the targeted workspace, isolated from the primary', async () => {
    const res = await request(h.app)
      .post(qualified(h.secondary.workspaceId))
      .send({ cron: '0 9 * * *', prompt: 'secondary work' });
    expect(res.status).toBe(201);
    // The bound session was minted through the SECONDARY workspace's bridge.
    // 紐付けセッションは「secondary」ワークスペースのブリッジで生成された。
    expect(h.secondary.bridge.spawned).toHaveLength(1);
    expect(h.primary.bridge.spawned).toHaveLength(0);

    // It lands in the secondary's list, and NOT the primary's.
    // secondary の一覧に入り、プライマリの一覧には入ら「ない」。
    const secList = await request(h.app).get(
      qualified(h.secondary.workspaceId),
    );
    expect(secList.body.tasks).toHaveLength(1);
    expect(secList.body.tasks[0].prompt).toBe('secondary work');
    const primaryList = await request(h.app).get('/scheduled-tasks');
    expect(primaryList.body.tasks).toHaveLength(0);
  });

  // 【補足】Conversations 用の内部ワークスペースでも、修飾付きルートなら既存のライブ会話セッションを
  // 紐付けてタスクを作れること（新しいセッションは生成しない）。
  it('reuses a live-conversation session on the qualified endpoint', async () => {
    h.secondary.provenance = 'live-conversation';
    addLiveSession(
      h.secondary.bridge,
      SECONDARY_SESSION_ID,
      h.secondary.workspaceCwd,
    );

    const res = await request(h.app)
      .post(qualified(h.secondary.workspaceId))
      .send({
        cron: '0 9 * * *',
        prompt: 'p',
        sessionId: SECONDARY_SESSION_ID,
      });

    expect(res.status).toBe(201);
    expect(res.body.sessionId).toBe(SECONDARY_SESSION_ID);
    expect(h.secondary.bridge.spawned).toEqual([]);
  });

  // 【補足】プライマリ用の `/scheduled-tasks` に、別ワークスペース（secondary）のセッションを紐付けようとしたら
  // 400 session_workspace_mismatch で拒否すること（ワークスペースをまたいだ紐付けを防ぐ）。
  it('rejects a foreign session on the primary endpoint', async () => {
    addLiveSession(
      h.secondary.bridge,
      SECONDARY_SESSION_ID,
      h.secondary.workspaceCwd,
    );

    const res = await request(h.app).post('/scheduled-tasks').send({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: SECONDARY_SESSION_ID,
    });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('session_workspace_mismatch');
    expect(h.primary.bridge.spawned).toEqual([]);
  });

  // 【補足】同じセッション ID が 2 つのランタイムに存在する（所有者が特定できない）場合は
  // 500 ambiguous_session_owner とし、どちらでもセッションを生成しないこと。
  it('rejects a session claimed by two runtimes as ambiguous', async () => {
    addLiveSession(
      h.primary.bridge,
      SECONDARY_SESSION_ID,
      h.primary.workspaceCwd,
    );
    addLiveSession(
      h.secondary.bridge,
      SECONDARY_SESSION_ID,
      h.secondary.workspaceCwd,
    );

    const res = await request(h.app).post('/scheduled-tasks').send({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: SECONDARY_SESSION_ID,
    });

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('ambiguous_session_owner');
    expect(h.primary.bridge.spawned).toEqual([]);
    expect(h.secondary.bridge.spawned).toEqual([]);
  });

  // 【補足】セッション所有者の解決自体が例外を投げたら 500 scheduled_tasks_session_failed にすること。
  it('maps owner lookup failures to a session error', async () => {
    h.workspaceRegistry.resolveLiveSessionOwner = () => {
      throw new Error('owner lookup failed');
    };

    const res = await request(h.app).post('/scheduled-tasks').send({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: CALLER_SESSION_ID,
    });

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('scheduled_tasks_session_failed');
  });

  // 【補足】所有者の解決結果が unavailable（ランタイムが一時的に使えない）なら、503
  // workspace_runtime_unavailable と Retry-After: 1 を返し、クライアントに再試行を促すこと。
  it('preserves the retry hint for an unavailable session owner', async () => {
    h.workspaceRegistry.resolveLiveSessionOwner = () => ({
      kind: 'unavailable',
    });

    const res = await request(h.app).post('/scheduled-tasks').send({
      cron: '0 9 * * *',
      prompt: 'p',
      sessionId: CALLER_SESSION_ID,
    });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(res.headers['retry-after']).toBe('1');
  });

  // 【補足】ディスク上でも、secondary 自身のランタイムベースディレクトリ配下の cron ファイルにだけ書かれ、
  // プライマリのファイルにも、プロセス全体の既定ベースディレクトリ（フォールバック）側のファイルにも書かれないこと。
  it('writes to the targeted workspace’s own cron file on disk', async () => {
    await request(h.app)
      .post(qualified(h.secondary.workspaceId))
      .send({ cron: '0 9 * * *', prompt: 'p' });
    const onDisk = JSON.parse(
      await fsp.readFile(cronFilePath(h.secondary), 'utf-8'),
    );
    expect(onDisk).toHaveLength(1);
    // Neither the primary runtime nor the process-global fallback was touched.
    // プライマリのランタイムにも、プロセス全体のフォールバック先にも触れていない。
    await expect(
      fsp.readFile(cronFilePath(h.primary), 'utf-8'),
    ).rejects.toThrow();
    await expect(
      fsp.readFile(getCronFilePath(h.secondary.workspaceCwd), 'utf-8'),
    ).rejects.toThrow();
  });

  // 【補足】修飾付きルートでも PATCH・手動実行・削除が一通り動くこと。
  it('patches / runs / deletes a task addressed by its workspace', async () => {
    const created = await request(h.app)
      .post(qualified(h.secondary.workspaceId))
      .send({ cron: '0 9 * * *', prompt: 'p', name: 'orig' });
    const id = created.body.id as string;

    const patched = await request(h.app)
      .patch(`${qualified(h.secondary.workspaceId)}/${id}`)
      .send({ name: 'renamed' });
    expect(patched.status).toBe(200);
    expect(patched.body.name).toBe('renamed');

    const ran = await request(h.app)
      .post(`${qualified(h.secondary.workspaceId)}/${id}/run`)
      .send();
    expect(ran.status).toBe(200);
    expect(ran.body.lastFiredAt).toBeGreaterThan(0);

    const del = await request(h.app)
      .delete(`${qualified(h.secondary.workspaceId)}/${id}`)
      .send();
    expect(del.status).toBe(200);
    const after = await request(h.app).get(qualified(h.secondary.workspaceId));
    expect(after.body.tasks).toHaveLength(0);
  });

  // 【補足】ワークスペースは ID だけでなく、URL エンコードした絶対パスでも指定できること。
  it('resolves a workspace by absolute path too', async () => {
    const res = await request(h.app)
      .post(qualified(encodeURIComponent(h.secondary.workspaceCwd)))
      .send({ cron: '0 9 * * *', prompt: 'via path' });
    expect(res.status).toBe(201);
    expect(h.secondary.bridge.spawned).toHaveLength(1);
  });

  // 【補足】未知のワークスペース指定は 400 workspace_mismatch。
  it('rejects an unknown workspace with 400 workspace_mismatch', async () => {
    const res = await request(h.app).get(qualified('id-nope')).send();
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('workspace_mismatch');
  });

  // 【補足】未信頼ワークスペースへの作成は 403 untrusted_workspace で、セッションも生成しないこと。
  it('rejects an untrusted workspace with 403, without spawning', async () => {
    const res = await request(h.app)
      .post(qualified(h.untrusted.workspaceId))
      .send({ cron: '0 9 * * *', prompt: 'p' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('untrusted_workspace');
    expect(h.untrusted.bridge.spawned).toHaveLength(0);
  });

  // 【補足】Conversations 用の内部ワークスペースでは、新しいルートセッションを生成する通常の作成を
  // 400 live_session_creation_reserved で拒否し、cron ファイルも作らないこと
  // （そのワークスペースのルートセッション生成は Conversations 機能専用に予約されているため）。
  it('rejects generic task creation in the Conversations workspace', async () => {
    h.secondary.provenance = 'live-conversation';

    const res = await request(h.app)
      .post(qualified(h.secondary.workspaceId))
      .send({ cron: '0 9 * * *', prompt: 'must not create a root session' });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('live_session_creation_reserved');
    expect(h.secondary.bridge.spawned).toHaveLength(0);
    await expect(
      fsp.readFile(getCronFilePath(h.secondary.workspaceCwd), 'utf-8'),
    ).rejects.toThrow();
  });

  // 【補足】conversationRuntimeActivity（活動ゲート）が渡されていない構成では、内部ワークスペースのタスクを
  // 読むことすらせず 503 conversation_runtime_unavailable を返すこと（安全側に倒す）。
  it('fails closed before internal task reads when the activity gate is absent', async () => {
    h.secondary.provenance = 'live-conversation';
    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedScheduledTasksRoutes(app, {
      workspaceRegistry: makeStubRegistry([
        h.primary,
        h.secondary,
        h.untrusted,
      ]),
      mutate: () => (_req, _res, next) => next(),
      safeBody,
      manageScheduledTaskSessions: true,
    });

    const response = await request(app).get(qualified(h.secondary.workspaceId));

    expect(response.status).toBe(503);
    expect(response.body.code).toBe('conversation_runtime_unavailable');
  });

  // 【補足】内部ワークスペースのタスク削除は、ハンドラー全体（セッションのクローズ完了まで）の間、活動ゲートの
  // リース（実行中カウント）を保持すること。手順:
  // 1. closeSession を「closePending が解決するまで終わらない」ように差し替えて削除を開始する
  // 2. クローズが始まった時点で sealAndWait()（デーモン終了の待機）を呼び、まだ解決しない（drained=false）ことを確認
  // 3. クローズを完了させると削除が 200 で終わり、その後に drain が解決する
  // 4. 封印（seal）後の新しいリクエストは 503 daemon_draining で拒否される
  // 終了処理がクローズ途中の削除を置き去りにしないことの検証。
  it('holds the Conversations activity lease for the whole delete handler', async () => {
    const created = await request(h.app)
      .post(qualified(h.secondary.workspaceId))
      .send({ cron: '0 9 * * *', prompt: 'p' });
    const taskId = created.body.id as string;
    h.secondary.provenance = 'live-conversation';
    let finishClose: (() => void) | undefined;
    const closePending = new Promise<void>((resolve) => {
      finishClose = resolve;
    });
    const originalClose = h.secondary.bridge.closeSession.bind(
      h.secondary.bridge,
    );
    vi.spyOn(h.secondary.bridge, 'closeSession').mockImplementation(
      async (sessionId) => {
        await originalClose(sessionId);
        await closePending;
      },
    );

    const deletion = request(h.app)
      .delete(`${qualified(h.secondary.workspaceId)}/${taskId}`)
      .then((response) => response);
    await vi.waitFor(() => expect(h.secondary.bridge.closed).toHaveLength(1));
    let drained = false;
    const drain = h.activity.sealAndWait().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);

    finishClose?.();
    expect((await deletion).status).toBe(200);
    await drain;
    expect(drained).toBe(true);

    const late = await request(h.app).get(qualified(h.secondary.workspaceId));
    expect(late.status).toBe(503);
    expect(late.body.code).toBe('daemon_draining');
  });
});
