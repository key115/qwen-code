/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `POST /sessions/recovery/continue`（./session.ts の registerSessionRoutes 内）の単体テスト。
// このルートは、デーモン再起動で中断されたセッション（POST /sessions/recovery が返す候補）を
// 必要ならディスクから復元（cold restore）し、中断したターンの続きを ACP ブリッジの continueSession() で再開させる。
// 1 リクエストで最大 10 セッションを処理し、結果はセッションごとに status
// （accepted / rejected / confirmation_required / not_continuable / error）で返す。主な検証観点:
//  - 処理順序: 復元 → 状態確認（getSessionContextStatus）→ 継続の受け付け → PR 監視ドレインへの通知
//    （onSessionRestored）→ バッチ用クライアントの切り離し（detachClient）
//  - ツール実行途中で中断したターン（interrupted_turn）は confirmToolTurn での明示的な確認が必要
//  - 機械所有（agent / agent-host）のセッションは、永続側・生存側・復元後・ディスパッチ直前の
//    どの時点で判明しても継続しない（hidden_session）。出自を判定できなければ metadata_unreadable
//  - 非同期処理の途中でワークスペースの世代が変わった（差し替え・ドレイン）ら継続しない
//  - アーカイブの共有ロック（runSharedMany）を保持したまま復元と継続を行う
// 復元処理（../server/session-restore.ts の restoreSessionCore）はモック、台帳とトランスクリプトは一時ディレクトリ上の本物。

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import express, { type Response } from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionService } from '@qwen-code/qwen-code-core';
import { parseLineTolerantWithIntegrity } from '@qwen-code/qwen-code-core/utils/jsonl-utils.js';
import {
  appendPromptLedgerRecord,
  type PromptLedgerRecord,
} from '@qwen-code/acp-bridge/promptLedger';
import {
  SessionArchivingError,
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import { DaemonDrainingError } from '../server/session-archive.js';
import { RequestedSessionIdAdmissionError } from '../session-id-admission.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import type { WorkspaceFileSystemFactory } from '../fs/index.js';

// 【補足】セッション復元（restoreSessionCore）をモック化し、既定ではバッチ用クライアント
// （clientId: 'batch-client'）を付けて 'restored' セッションを復元できたことにする（beforeEach で設定）。
const restoreMocks = vi.hoisted(() => ({
  restoreSessionCore: vi.fn(),
}));

vi.mock('../server/session-restore.js', () => ({
  restoreSessionCore: restoreMocks.restoreSessionCore,
}));

import { registerSessionRoutes } from './session.js';

// 【補足】一時ディレクトリを記録し、afterEach で spy の復元とディレクトリ削除を行う。
const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

interface Fixture {
  runtime: WorkspaceRuntime;
  bridge: AcpSessionBridge;
  app: express.Express;
  registry: ReturnType<typeof createWorkspaceRegistry>;
  sessionService: SessionService;
  sessionId: string;
  lockDepth: () => number;
  runSharedMany: ReturnType<typeof vi.fn>;
  seed(
    records: readonly PromptLedgerRecord[],
    sessionId?: string,
    sourceType?: string,
  ): void;
}

// 【補足】テスト環境を構築する:
//  - ブリッジのスタブ: getSessionSummary は既定で SessionNotFoundError（生存セッションなし＝復元が必要）、
//    getSessionContextStatus は「interrupted_prompt で継続可能」、continueSession は受け付け成功を返す
//  - runSharedMany（アーカイブの共有ロック）は lockDepth を増減させ、ロック保持中かをテストで確認できるようにする
//  - primary=false なら別のプライマリランタイムも登録する
//  - onSessionRestored は PR 監視ドレイン（復元されたセッションへの保留通知の配信）へのフックで、任意で渡せる
//  - seed(): 台帳レコードとトランスクリプト（任意で session_source レコード）を書き込む
function makeFixture(
  trusted = true,
  primary = true,
  onSessionRestored?: Parameters<
    typeof registerSessionRoutes
  >[1]['onSessionRestored'],
): Fixture {
  const root = mkdtempSync(path.join(tmpdir(), 'restart-recovery-continue-'));
  roots.push(root);
  const workspaceDir = path.join(root, 'workspace');
  const runtimeBaseDir = path.join(root, 'runtime');
  mkdirSync(workspaceDir, { recursive: true });
  const sessionId = randomUUID();
  const sessionService = new SessionService(workspaceDir, { runtimeBaseDir });
  const bridge = {
    getSessionSummary: vi.fn(() => {
      throw new SessionNotFoundError(sessionId);
    }),
    getSessionContextStatus: vi.fn(async () => ({
      sessionId,
      recovery: { kind: 'interrupted_prompt' as const, canContinue: true },
      state: {},
    })),
    detachClient: vi.fn(async () => {}),
    continueSession: vi.fn(async () => ({
      accepted: true,
      interruption: 'interrupted_prompt' as const,
      promptId: 'prompt-1',
    })),
  } as unknown as AcpSessionBridge;
  const runtime = {
    workspaceId: randomUUID(),
    workspaceCwd: workspaceDir,
    sessionRuntimeBaseDir: runtimeBaseDir,
    primary,
    trusted,
    bridge,
    routeFileSystemFactory: {
      forRequest: vi.fn(),
      assertCanWrite: vi.fn(),
    } as WorkspaceFileSystemFactory,
  } as WorkspaceRuntime;
  let lockDepth = 0;
  const runSharedMany = vi.fn(
    async (_sessionIds: string[], fn: () => Promise<unknown>) => {
      lockDepth += 1;
      try {
        return await fn();
      } finally {
        lockDepth -= 1;
      }
    },
  );
  const app = express();
  const registry = createWorkspaceRegistry(
    primary
      ? [runtime]
      : [
          {
            ...runtime,
            workspaceId: randomUUID(),
            workspaceCwd: path.join(root, 'primary'),
            primary: true,
          },
          runtime,
        ],
  );
  app.use(express.json());
  registerSessionRoutes(app, {
    boundWorkspace: workspaceDir,
    bridge,
    workspaceRegistry: registry,
    ...(onSessionRestored ? { onSessionRestored } : {}),
    archiveCoordinator: {
      runSharedMany,
    } as unknown as Parameters<
      typeof registerSessionRoutes
    >[1]['archiveCoordinator'],
    mutate: () => (_req, _res, next) => next(),
    sendBridgeError: (res: Response, err: unknown) => {
      res.status(500).json({
        error: 'test bridge error',
        detail:
          err instanceof Error ? `${err.name}: ${err.message}` : String(err),
      });
    },
    sessionShellCommandEnabled: true,
    languageCodes: ['en'],
  });
  return {
    runtime,
    bridge,
    app,
    registry,
    sessionService,
    sessionId,
    lockDepth: () => lockDepth,
    runSharedMany,
    seed(records, seedSessionId = sessionId, sourceType) {
      const ledgerPath = sessionService.getPromptLedgerPath(seedSessionId);
      mkdirSync(path.dirname(ledgerPath), { recursive: true });
      if (sourceType !== undefined) {
        writeFileSync(
          path.join(path.dirname(ledgerPath), `${seedSessionId}.jsonl`),
          `${JSON.stringify({
            uuid: 'source-1',
            parentUuid: null,
            sessionId: seedSessionId,
            timestamp: new Date().toISOString(),
            type: 'system',
            subtype: 'session_source',
            systemPayload: { sourceType },
            cwd: workspaceDir,
            version: '1.0.0',
          })}\n`,
          'utf8',
        );
      }
      writeFileSync(
        path.join(path.dirname(ledgerPath), `${seedSessionId}.jsonl`),
        `${JSON.stringify({
          uuid: 'user-1',
          parentUuid: null,
          sessionId: seedSessionId,
          timestamp: new Date().toISOString(),
          type: 'user',
          provenance: 'real_user',
          cwd: workspaceDir,
          version: '1.0.0',
          message: { role: 'user', parts: [{ text: 'continue' }] },
        })}\n`,
        { encoding: 'utf8', flag: 'a' },
      );
      for (const record of records) {
        appendPromptLedgerRecord(ledgerPath, record);
      }
    },
  };
}

// 【補足】台帳レコードのヘルパー（in_flight = 受付済み・未完了、terminal = 終端）。
function inFlight(promptId: string, at: number): PromptLedgerRecord {
  return { v: 1, promptId, state: 'in_flight', at };
}

function terminal(
  promptId: string,
  at: number,
  outcome: 'completed' | 'interrupted',
  code?: string,
): PromptLedgerRecord {
  return {
    v: 1,
    promptId,
    terminal: outcome,
    ...(code === undefined ? {} : { code }),
    at,
  };
}

// 【補足】フィクスチャのセッション 1 件を対象とするリクエスト本文。confirmToolTurn を true にすると、
// ツール実行途中のターンの再開を明示的に許可するフラグを付ける。
function requestBody(fixture: Fixture, confirmToolTurn = false) {
  return {
    sessions: [
      {
        workspace: fixture.runtime.workspaceId,
        sessionId: fixture.sessionId,
      },
    ],
    ...(confirmToolTurn ? { confirmToolTurn: true } : {}),
  };
}

describe('POST /sessions/recovery/continue', () => {
  // 【補足】毎テスト、モック履歴をクリアし、復元が成功する既定の振る舞いを設定し直す。
  beforeEach(() => {
    vi.clearAllMocks();
    restoreMocks.restoreSessionCore.mockResolvedValue({
      kind: 'restored',
      session: { sessionId: 'restored', clientId: 'batch-client' },
    });
  });

  // 【補足】基本ケース: 生存していない中断セッションを復元し、continueSession で継続を受け付けて accepted を返す。
  // detachClient（バッチ用クライアントの切り離し）は continueSession の後に呼ばれることを invocationCallOrder（呼び出し順の通し番号）で確認する。
  // 先に切り離すと、アイドル状態のセッションを閉じる処理が読み込んだばかりのセッションを破棄してしまうため。
  // continueSession には期待する中断の種類と、継続/ディスパッチ直前に状態を再確認するコールバック（assertCanContinue / assertCanDispatch）が渡る。
  it('cold-loads and continues an interrupted prompt', async () => {
    const fixture = makeFixture();
    fixture.seed([inFlight('p1', Date.now())]);

    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture));

    expect(response.status).toBe(200);
    expect(response.body.results).toEqual([
      {
        workspace: fixture.runtime.workspaceId,
        sessionId: fixture.sessionId,
        status: 'accepted',
        kind: 'interrupted_prompt',
        promptId: 'prompt-1',
      },
    ]);
    expect(restoreMocks.restoreSessionCore).toHaveBeenCalledOnce();
    expect(fixture.bridge.detachClient).toHaveBeenCalledWith(
      'restored',
      'batch-client',
    );
    expect(
      vi.mocked(fixture.bridge.detachClient).mock.invocationCallOrder[0]!,
    ).toBeGreaterThan(
      vi.mocked(fixture.bridge.continueSession).mock.invocationCallOrder[0]!,
    );
    expect(fixture.bridge.continueSession).toHaveBeenCalledWith(
      fixture.sessionId,
      {
        promptId: expect.any(String),
        expectedInterruption: 'interrupted_prompt',
        assertCanContinue: expect.any(Function),
        assertCanDispatch: expect.any(Function),
        requireDispatchAck: true,
      },
    );
  });

  // 【補足】復元したセッションについて PR 監視ドレインへ通知（onSessionRestored）し、そのフックが例外を投げても
  // 継続結果（accepted）には影響しないことを検証する。
  it('notifies the PR-watch drain of a cold restore without letting a hook failure cancel continuation', async () => {
    const onSessionRestored = vi.fn(() => {
      throw new Error('drain scheduling failed');
    });
    const fixture = makeFixture(true, true, onSessionRestored);
    fixture.seed([inFlight('p1', Date.now())]);

    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture));

    expect(response.body.results[0].status).toBe('accepted');
    expect(onSessionRestored).toHaveBeenCalledOnce();
    expect(onSessionRestored).toHaveBeenCalledWith({
      runtime: fixture.runtime,
      workspaceCwd: fixture.runtime.workspaceCwd,
      sessionId: 'restored',
    });
  });

  // 【補足】復元自体が失敗した場合は continue_failed を返し、PR 監視ドレインへは通知しない。
  it('does not notify the PR-watch drain when the cold restore fails', async () => {
    const onSessionRestored = vi.fn();
    const fixture = makeFixture(true, true, onSessionRestored);
    fixture.seed([inFlight('p1', Date.now())]);
    restoreMocks.restoreSessionCore.mockRejectedValueOnce(
      new Error('bridge restore failed'),
    );

    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture));

    expect(response.body.results[0]).toMatchObject({
      status: 'error',
      code: 'continue_failed',
    });
    expect(restoreMocks.restoreSessionCore).toHaveBeenCalledOnce();
    expect(onSessionRestored).not.toHaveBeenCalled();
  });

  // 【補足】PR 監視ドレインへの通知は、継続プロンプトの受け付けが完了した後に行うことを検証する:
  //  1. continueSession を admission Promise が解決するまで止める。
  //  2. その間は onSessionRestored が呼ばれていないことを確認。
  //  3. 解放後、呼び出し順が continueSession → onSessionRestored → detachClient になっていることを確認。
  it('does not notify the PR-watch drain before continuation admission', async () => {
    const onSessionRestored = vi.fn();
    const fixture = makeFixture(true, true, onSessionRestored);
    fixture.seed([inFlight('p1', Date.now())]);
    let releaseAdmission!: () => void;
    const admission = new Promise<void>((resolve) => {
      releaseAdmission = resolve;
    });
    vi.mocked(fixture.bridge.continueSession).mockImplementationOnce(
      async () => {
        await admission;
        return {
          accepted: true,
          interruption: 'interrupted_prompt',
          promptId: 'prompt-1',
        };
      },
    );

    const pending = request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture))
      .then((response) => response);
    await vi.waitFor(() =>
      expect(fixture.bridge.continueSession).toHaveBeenCalledOnce(),
    );
    // A watch notification can admit its own prompt once the restore is live.
    // It must not race the user's continuation, which has not been admitted yet.
    //
    // 日本語
    // 復元済みになると、監視の通知は自分のプロンプトを受け付けさせることがある。
    // まだ受け付けられていないユーザーの継続と競合してはならない。
    expect(onSessionRestored).not.toHaveBeenCalled();
    releaseAdmission();
    const response = await pending;

    expect(response.body.results[0].status).toBe('accepted');
    expect(onSessionRestored).toHaveBeenCalledOnce();
    const continuedOrder = vi.mocked(fixture.bridge.continueSession).mock
      .invocationCallOrder[0]!;
    const notifiedOrder = onSessionRestored.mock.invocationCallOrder[0]!;
    const detachedOrder = vi.mocked(fixture.bridge.detachClient).mock
      .invocationCallOrder[0]!;
    expect(notifiedOrder).toBeGreaterThan(continuedOrder);
    expect(detachedOrder).toBeGreaterThan(notifiedOrder);
  });

  // 【補足】すでに生存しているセッションは復元せず、新たなドレイン通知も行わない（復元が起きていないため）。
  it('does not restore or schedule a new drain for an already live session', async () => {
    const onSessionRestored = vi.fn();
    const fixture = makeFixture(true, true, onSessionRestored);
    fixture.seed([inFlight('p1', Date.now())], undefined, 'channel');
    vi.mocked(fixture.bridge.getSessionSummary).mockReturnValue({
      sessionId: fixture.sessionId,
      sourceType: 'channel',
    } as ReturnType<AcpSessionBridge['getSessionSummary']>);

    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture));

    expect(response.body.results[0].status).toBe('accepted');
    expect(restoreMocks.restoreSessionCore).not.toHaveBeenCalled();
    expect(onSessionRestored).not.toHaveBeenCalled();
  });

  // 【補足】復元と継続の両方がアーカイブの共有ロック（runSharedMany）の内側（lockDepth が 1）で実行され、
  // 終了後にロックが解放される（lockDepth が 0）ことを検証する。継続中にセッションがアーカイブされるのを防ぐため。
  it('holds the archive shared lock while continuing', async () => {
    const fixture = makeFixture();
    fixture.seed([inFlight('p1', Date.now())]);
    const depths = { restore: [] as number[], continue: [] as number[] };
    restoreMocks.restoreSessionCore.mockImplementationOnce(async () => {
      depths.restore.push(fixture.lockDepth());
      return {
        kind: 'restored',
        session: { sessionId: 'restored', clientId: 'batch-client' },
      };
    });
    vi.mocked(fixture.bridge.continueSession).mockImplementationOnce(
      async () => {
        depths.continue.push(fixture.lockDepth());
        return {
          accepted: true,
          interruption: 'interrupted_prompt',
          promptId: 'prompt-1',
        };
      },
    );

    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture));

    expect(response.status).toBe(200);
    expect(response.body.results[0]).toEqual({
      workspace: fixture.runtime.workspaceId,
      sessionId: fixture.sessionId,
      status: 'accepted',
      kind: 'interrupted_prompt',
      promptId: 'prompt-1',
    });
    expect(fixture.runSharedMany).toHaveBeenCalledWith(
      [fixture.sessionId],
      expect.any(Function),
    );
    expect(restoreMocks.restoreSessionCore).toHaveBeenCalledOnce();
    expect(fixture.bridge.continueSession).toHaveBeenCalledOnce();
    expect(depths).toEqual({ restore: [1], continue: [1] });
    expect(fixture.lockDepth()).toBe(0);
  });

  // 【補足】共有ロックの取得が一時的な競合（デーモンのドレイン中、セッションのアーカイブ中、別ワークスペースとのセッション ID 衝突）で
  // 失敗した場合、それぞれ対応するエラーコードをセッション単位の結果として返すことを検証する。
  it.each([
    ['daemon_draining', new DaemonDrainingError()],
    ['session_archiving', new SessionArchivingError('session-1')],
    [
      'session_workspace_conflict',
      new RequestedSessionIdAdmissionError(
        'session_workspace_conflict',
        'session-1',
        'Session belongs to another workspace',
      ),
    ],
  ])('returns the transient conflict code %s', async (code, error) => {
    const fixture = makeFixture();
    fixture.seed([inFlight('p1', Date.now())]);
    fixture.runSharedMany.mockRejectedValueOnce(error);

    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture));

    expect(response.status).toBe(200);
    expect(response.body.results[0]).toMatchObject({
      status: 'error',
      code,
    });
  });

  // 【補足】永続側の出自が通常（channel）で生存中のセッションは、復元せずそのまま継続する。
  // getSessionSummary は 1 回だけ呼ばれる（不要な再確認をしない）ことも確認する。
  it('does not load an already live session with a persisted ordinary source', async () => {
    const fixture = makeFixture();
    fixture.seed([inFlight('p1', Date.now())], undefined, 'channel');
    await expect(
      fixture.sessionService.getSessionListItem(fixture.sessionId),
    ).resolves.toMatchObject({ sourceType: 'channel' });
    vi.mocked(fixture.bridge.getSessionSummary).mockReturnValue({
      sessionId: fixture.sessionId,
      sourceType: 'channel',
    } as ReturnType<AcpSessionBridge['getSessionSummary']>);

    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture));

    expect(response.status).toBe(200);
    expect(response.body.results[0].status).toBe('accepted');
    expect(fixture.bridge.getSessionSummary).toHaveBeenCalledOnce();
    expect(restoreMocks.restoreSessionCore).not.toHaveBeenCalled();
  });

  // 【補足】永続側の出自が通常で、生存していない（コールド）セッションは復元してから継続する。
  it('still restores a cold session with a persisted ordinary source', async () => {
    const fixture = makeFixture();
    fixture.seed([inFlight('p1', Date.now())], undefined, 'channel');

    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture));

    expect(response.body.results[0].status).toBe('accepted');
    expect(restoreMocks.restoreSessionCore).toHaveBeenCalledOnce();
  });

  // 【補足】ツール実行途中で中断したターン（interrupted_turn）は、confirmToolTurn なしでは継続せず
  // confirmation_required（code: tool_turn）を返す。その場合もバッチ用クライアントは切り離す。
  // confirmToolTurn: true を付けて再送すると、expectedInterruption: 'interrupted_turn' で継続が受け付けられる。
  it('requires confirmation before continuing a tool turn', async () => {
    const onSessionRestored = vi.fn();
    const fixture = makeFixture(true, true, onSessionRestored);
    fixture.seed([inFlight('p1', Date.now())]);
    vi.mocked(fixture.bridge.getSessionContextStatus).mockResolvedValue({
      sessionId: fixture.sessionId,
      v: 1,
      workspaceCwd: fixture.runtime.workspaceCwd,
      recovery: { kind: 'interrupted_turn', canContinue: true },
      state: {},
    });

    const withoutConfirmation = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture));
    expect(withoutConfirmation.body.results[0]).toMatchObject({
      status: 'confirmation_required',
      kind: 'interrupted_turn',
      code: 'tool_turn',
    });
    expect(onSessionRestored).not.toHaveBeenCalled();
    expect(fixture.bridge.continueSession).not.toHaveBeenCalled();
    expect(fixture.bridge.detachClient).toHaveBeenCalledWith(
      'restored',
      'batch-client',
    );

    vi.mocked(fixture.bridge.continueSession).mockResolvedValueOnce({
      accepted: true,
      interruption: 'interrupted_turn',
      promptId: 'confirmed-tool-turn',
    });
    const withConfirmation = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture, true));
    expect(withConfirmation.body.results[0]).toMatchObject({
      status: 'accepted',
      kind: 'interrupted_turn',
      promptId: 'confirmed-tool-turn',
    });
    expect(fixture.bridge.continueSession).toHaveBeenCalledWith(
      fixture.sessionId,
      {
        promptId: expect.any(String),
        expectedInterruption: 'interrupted_turn',
        assertCanContinue: expect.any(Function),
        assertCanDispatch: expect.any(Function),
        requireDispatchAck: true,
      },
    );
  });

  // 【補足】状態確認時は interrupted_prompt だったが、継続時にブリッジが「実際は interrupted_turn」
  // （interruption_mismatch）と返した場合、確認なしで再開せず confirmation_required にすることを検証する。
  it('does not bypass confirmation when the interruption becomes a tool turn', async () => {
    const fixture = makeFixture();
    fixture.seed([inFlight('p1', Date.now())]);
    vi.mocked(fixture.bridge.continueSession).mockImplementationOnce(
      async (_sessionId, context) => {
        if (context?.expectedInterruption === 'interrupted_prompt') {
          return {
            accepted: false,
            interruption: 'interrupted_turn',
            reason: 'interruption_mismatch',
          };
        }
        return { accepted: true, interruption: 'interrupted_turn' };
      },
    );

    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture));

    expect(response.body.results[0]).toMatchObject({
      status: 'confirmation_required',
      code: 'tool_turn',
      kind: 'interrupted_turn',
    });
    expect(fixture.bridge.continueSession).toHaveBeenCalledWith(
      fixture.sessionId,
      {
        promptId: expect.any(String),
        expectedInterruption: 'interrupted_prompt',
        assertCanContinue: expect.any(Function),
        assertCanDispatch: expect.any(Function),
        requireDispatchAck: true,
      },
    );
  });

  // 【補足】状態確認（getSessionContextStatus）の待ち中にワークスペースのランタイムが差し替えられた
  // （beginReplacement → activateReplacement で新しい世代になった）場合、古い世代での継続を拒否し
  // workspace_runtime_unavailable を返すことを検証する。assertCanContinue がこの世代チェックを行う。
  it('refuses a continuation when the generation closes during its status read', async () => {
    const fixture = makeFixture();
    fixture.seed([inFlight('p1', Date.now())]);
    let releaseStatus: () => void = () => {};
    const statusEntered = new Promise<void>((resolve) => {
      vi.mocked(fixture.bridge.getSessionContextStatus).mockImplementationOnce(
        async () => {
          resolve();
          await new Promise<void>((release) => {
            releaseStatus = release;
          });
          return {
            sessionId: fixture.sessionId,
            v: 1,
            workspaceCwd: fixture.runtime.workspaceCwd,
            recovery: { kind: 'interrupted_prompt', canContinue: true },
            state: {},
          };
        },
      );
    });
    vi.mocked(fixture.bridge.continueSession).mockImplementationOnce(
      async (_sessionId, context) => {
        context?.assertCanContinue?.();
        return {
          accepted: true,
          interruption: 'interrupted_prompt',
          promptId: 'should-not-admit',
        };
      },
    );
    const pending = request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture))
      .then((response) => response);
    await statusEntered;
    const entry = fixture.registry.getEntryByWorkspaceId(
      fixture.runtime.workspaceId,
    );
    expect(entry).toBeDefined();
    fixture.registry.beginReplacement(entry!, 'test');
    fixture.registry.activateReplacement(
      entry!,
      { ...fixture.runtime, generationGuard: undefined },
      'test',
    );
    releaseStatus();

    const response = await pending;
    expect(response.body.results[0]).toMatchObject({
      status: 'error',
      code: 'workspace_runtime_unavailable',
    });
  });

  // 【補足】ブリッジが理由（interruption_mismatch）なしで拒否した場合は、確認要求ではなく単なる rejected として返す。
  it('does not reinterpret an ordinary bridge veto as tool-turn confirmation', async () => {
    const fixture = makeFixture();
    fixture.seed([inFlight('p1', Date.now())]);
    vi.mocked(fixture.bridge.continueSession).mockResolvedValueOnce({
      accepted: false,
      interruption: 'interrupted_turn',
    });

    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture));

    expect(response.body.results[0]).toMatchObject({
      status: 'rejected',
      interruption: 'interrupted_turn',
    });
  });

  // 【補足】トランスクリプトが壊れていて出自を判定できない場合、復元も継続もせず not_continuable / metadata_unreadable を返す。
  // テスト内で先に readCreationMetadataIfReadable が undefined を返す（前提が成立している）ことを確認している。
  it('rejects an indeterminate persisted source without restoring it', async () => {
    const fixture = makeFixture();
    fixture.seed([inFlight('p1', Date.now())], undefined, 'agent');
    const transcriptPath = path.join(
      path.dirname(
        fixture.sessionService.getPromptLedgerPath(fixture.sessionId),
      ),
      `${fixture.sessionId}.jsonl`,
    );
    writeFileSync(transcriptPath, '{torn-json\n', {
      encoding: 'utf8',
      flag: 'a',
    });
    await expect(
      fixture.sessionService.readCreationMetadataIfReadable(
        fixture.sessionId,
        'active',
      ),
    ).resolves.toBeUndefined();

    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture));

    expect(response.body.results[0]).toMatchObject({
      status: 'not_continuable',
      code: 'metadata_unreadable',
    });
    expect(restoreMocks.restoreSessionCore).not.toHaveBeenCalled();
    expect(fixture.bridge.continueSession).not.toHaveBeenCalled();
  });

  // 【補足】状態確認の待ち中にセカンダリのランタイムがドレイン（終了準備）を始めた場合、継続を受け付けず
  // workspace_runtime_unavailable を返すことを検証する。
  it('rejects a runtime that begins draining before continuation admission', async () => {
    const fixture = makeFixture(true, false);
    fixture.seed([inFlight('p1', Date.now())]);
    let releaseStatus: () => void = () => {};
    const statusEntered = new Promise<void>((resolve) => {
      vi.mocked(fixture.bridge.getSessionContextStatus).mockImplementationOnce(
        async () => {
          resolve();
          await new Promise<void>((release) => {
            releaseStatus = release;
          });
          return {
            sessionId: fixture.sessionId,
            v: 1,
            workspaceCwd: fixture.runtime.workspaceCwd,
            recovery: { kind: 'interrupted_prompt', canContinue: true },
            state: {},
          };
        },
      );
    });
    vi.mocked(fixture.bridge.continueSession).mockImplementationOnce(
      async (_sessionId, context) => {
        context?.assertCanContinue?.();
        context?.assertCanDispatch?.();
        return { accepted: true, interruption: 'interrupted_prompt' };
      },
    );
    const pending = request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture))
      .then((response) => response);
    await statusEntered;
    expect(fixture.registry.beginDrain(fixture.runtime)).toBe(true);
    releaseStatus();

    const response = await pending;
    expect(response.body.results[0]).toMatchObject({
      status: 'error',
      code: 'workspace_runtime_unavailable',
    });
  });

  // 【補足】出自メタデータの非同期読み込み中にランタイムの差し替えが始まった場合、読み込み後にランタイムを再確認し、
  // 継続せずに workspace_runtime_unavailable を返すことを検証する（非同期の待ちの後は状態が変わりうるため）。
  it('rechecks the runtime after asynchronous source inspection', async () => {
    const fixture = makeFixture();
    fixture.seed([inFlight('p1', Date.now())]);
    let releaseMetadata: () => void = () => {};
    const metadataEntered = new Promise<void>((resolve) => {
      vi.spyOn(
        SessionService.prototype,
        'readCreationMetadataIfReadable',
      ).mockImplementationOnce(async () => {
        resolve();
        await new Promise<void>((release) => {
          releaseMetadata = release;
        });
        return { sourceType: 'agent' };
      });
    });
    const pending = request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture))
      .then((response) => response);
    await metadataEntered;
    const entry = fixture.registry.getEntryByWorkspaceId(
      fixture.runtime.workspaceId,
    );
    fixture.registry.beginReplacement(entry!, 'changed');
    releaseMetadata();

    const response = await pending;
    expect(response.body.results[0]).toMatchObject({
      status: 'error',
      code: 'workspace_runtime_unavailable',
    });
    expect(fixture.bridge.continueSession).not.toHaveBeenCalled();
  });

  // 【補足】永続側のメタデータは読めないが、生存側の出自が agent と分かっている場合は、metadata_unreadable より
  // 確定している hidden_session を優先して返すことを検証する。
  it('prefers a known hidden source over unreadable persisted metadata', async () => {
    const fixture = makeFixture();
    fixture.seed([inFlight('p1', Date.now())], undefined, 'agent');
    writeFileSync(
      path.join(
        path.dirname(
          fixture.sessionService.getPromptLedgerPath(fixture.sessionId),
        ),
        `${fixture.sessionId}.jsonl`,
      ),
      '{torn-json\n',
      { encoding: 'utf8', flag: 'a' },
    );
    vi.mocked(fixture.bridge.getSessionSummary).mockReturnValue({
      sessionId: fixture.sessionId,
      sourceType: 'agent',
    } as ReturnType<AcpSessionBridge['getSessionSummary']>);

    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture));

    expect(response.body.results[0]).toMatchObject({
      status: 'not_continuable',
      code: 'hidden_session',
    });
    expect(restoreMocks.restoreSessionCore).not.toHaveBeenCalled();
  });

  // 【補足】最初は通常（channel）だったセッションが、状態確認の待ち中に agent に乗っ取られた（出自が変わった）場合、
  // 受け付け前の再確認（assertCanContinue）で hidden_session として拒否することを検証する。
  it('refuses a session taken over by a hidden agent before admission', async () => {
    const fixture = makeFixture();
    fixture.seed([inFlight('p1', Date.now())], undefined, 'channel');
    const summary = vi.mocked(fixture.bridge.getSessionSummary);
    summary.mockReturnValue({
      sessionId: fixture.sessionId,
      sourceType: 'channel',
    } as ReturnType<AcpSessionBridge['getSessionSummary']>);
    let releaseStatus: () => void = () => {};
    const statusEntered = new Promise<void>((resolve) => {
      vi.mocked(fixture.bridge.getSessionContextStatus).mockImplementationOnce(
        async () => {
          resolve();
          await new Promise<void>((release) => {
            releaseStatus = release;
          });
          return {
            sessionId: fixture.sessionId,
            v: 1,
            workspaceCwd: fixture.runtime.workspaceCwd,
            recovery: { kind: 'interrupted_prompt', canContinue: true },
            state: {},
          };
        },
      );
    });
    vi.mocked(fixture.bridge.continueSession).mockImplementationOnce(
      async (_sessionId, context) => {
        context?.assertCanContinue?.();
        return { accepted: true, interruption: 'interrupted_prompt' };
      },
    );
    const pending = request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture))
      .then((response) => response);
    await statusEntered;
    summary.mockReturnValue({
      sessionId: fixture.sessionId,
      sourceType: 'agent',
    } as ReturnType<AcpSessionBridge['getSessionSummary']>);
    releaseStatus();

    const response = await pending;
    expect(response.body.results[0]).toMatchObject({
      status: 'not_continuable',
      code: 'hidden_session',
    });
  });

  // 【補足】出自の確認は最初の検査だけでなく、ディスパッチ直前の関門（assertCanDispatch）でも行う。
  // assertCanContinue と assertCanDispatch の間で出自が agent に変わったら hidden_session で拒否することを検証する。
  it('rechecks source at the dispatch fence, not only its initial inspection', async () => {
    const fixture = makeFixture();
    fixture.seed([inFlight('p1', Date.now())], undefined, 'channel');
    const summary = vi.mocked(fixture.bridge.getSessionSummary);
    summary.mockReturnValue({
      sessionId: fixture.sessionId,
      sourceType: 'channel',
    } as ReturnType<AcpSessionBridge['getSessionSummary']>);
    vi.mocked(fixture.bridge.continueSession).mockImplementationOnce(
      async (_sessionId, context) => {
        context?.assertCanContinue?.();
        summary.mockReturnValue({
          sessionId: fixture.sessionId,
          sourceType: 'agent',
        } as ReturnType<AcpSessionBridge['getSessionSummary']>);
        context?.assertCanDispatch?.();
        return { accepted: true, interruption: 'interrupted_prompt' };
      },
    );

    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture));

    expect(response.body.results[0]).toMatchObject({
      status: 'not_continuable',
      code: 'hidden_session',
    });
  });

  // 【補足】改行なしで連結された 2 つの完全なレコード（glued line）は壊れていないと判定し、通常どおり復元・継続することを検証する。
  it('continues a source-less session with canonical glued tail records', async () => {
    const fixture = makeFixture();
    fixture.seed([inFlight('p1', Date.now())]);
    const transcriptPath = path.join(
      path.dirname(
        fixture.sessionService.getPromptLedgerPath(fixture.sessionId),
      ),
      `${fixture.sessionId}.jsonl`,
    );
    const serialized = [0, 1].map((index) =>
      JSON.stringify({
        uuid: `canonical-glued-${index}`,
        parentUuid: null,
        sessionId: fixture.sessionId,
        timestamp: new Date().toISOString(),
        type: 'user',
        cwd: fixture.runtime.workspaceCwd,
        version: '1.0.0',
        message: {
          role: 'user',
          parts: [{ text: `canonical glued history ${index}` }],
        },
      }),
    );
    const gluedLine = serialized.join('');
    const parsed = parseLineTolerantWithIntegrity(gluedLine, transcriptPath);
    expect(parsed.complete).toBe(true);
    expect(parsed.records).toHaveLength(2);
    writeFileSync(transcriptPath, `${gluedLine}\n`, {
      encoding: 'utf8',
      flag: 'a',
    });

    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture));

    expect(response.body.results).toEqual([
      {
        workspace: fixture.runtime.workspaceId,
        sessionId: fixture.sessionId,
        status: 'accepted',
        kind: 'interrupted_prompt',
        promptId: 'prompt-1',
      },
    ]);
    expect(restoreMocks.restoreSessionCore).toHaveBeenCalledOnce();
    expect(fixture.bridge.continueSession).toHaveBeenCalledOnce();
    expect(fixture.bridge.detachClient).toHaveBeenCalledWith(
      'restored',
      'batch-client',
    );
  });

  // 【補足】先頭メタデータの後ろに途中で切れた session_source レコードがあると出自不明として metadata_unreadable で拒否する。
  it('refuses a torn source record beyond the metadata head', async () => {
    const fixture = makeFixture();
    fixture.seed([inFlight('p1', Date.now())]);
    const transcriptPath = path.join(
      path.dirname(
        fixture.sessionService.getPromptLedgerPath(fixture.sessionId),
      ),
      `${fixture.sessionId}.jsonl`,
    );
    const history = Array.from({ length: 9 }, (_, index) =>
      JSON.stringify({
        uuid: `history-${index}`,
        parentUuid: null,
        sessionId: fixture.sessionId,
        timestamp: new Date().toISOString(),
        type: 'user',
        cwd: fixture.runtime.workspaceCwd,
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: 'history' }] },
      }),
    ).join('\n');
    writeFileSync(
      transcriptPath,
      `${history}\n{"type":"system","subtype":"session_source","systemPayload":{"sourceType":"agent"\n`,
      { encoding: 'utf8', flag: 'a' },
    );

    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture));

    expect(response.body.results[0]).toMatchObject({
      status: 'not_continuable',
      code: 'metadata_unreadable',
    });
    expect(restoreMocks.restoreSessionCore).not.toHaveBeenCalled();
    expect(fixture.bridge.continueSession).not.toHaveBeenCalled();
  });

  // 【補足】レコードが subtype の途中で切れている場合も metadata_unreadable で拒否する。
  it('refuses a session whose source record is torn before its subtype', async () => {
    const fixture = makeFixture();
    fixture.seed([inFlight('p1', Date.now())]);
    const transcriptPath = path.join(
      path.dirname(
        fixture.sessionService.getPromptLedgerPath(fixture.sessionId),
      ),
      `${fixture.sessionId}.jsonl`,
    );
    const history = Array.from({ length: 9 }, (_, index) =>
      JSON.stringify({
        uuid: `history-${index}`,
        parentUuid: null,
        sessionId: fixture.sessionId,
        timestamp: new Date().toISOString(),
        type: 'user',
        cwd: fixture.runtime.workspaceCwd,
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: 'history' }] },
      }),
    ).join('\n');
    writeFileSync(
      transcriptPath,
      `${history}\n{"type":"system","subtype":"se`,
      {
        encoding: 'utf8',
        flag: 'a',
      },
    );

    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture));

    expect(response.body.results[0]).toMatchObject({
      status: 'not_continuable',
      code: 'metadata_unreadable',
    });
    expect(restoreMocks.restoreSessionCore).not.toHaveBeenCalled();
    expect(fixture.bridge.continueSession).not.toHaveBeenCalled();
  });

  // 【補足】末尾チェックのウィンドウ（64 KiB）全体にまたがる途中切れのレコードがある場合も metadata_unreadable で拒否する。
  it('refuses a session when a torn record spans the whole tail window', async () => {
    const fixture = makeFixture();
    fixture.seed([inFlight('p1', Date.now())]);
    const transcriptPath = path.join(
      path.dirname(
        fixture.sessionService.getPromptLedgerPath(fixture.sessionId),
      ),
      `${fixture.sessionId}.jsonl`,
    );
    const history = Array.from({ length: 12 }, (_, index) =>
      JSON.stringify({
        uuid: `history-${index}`,
        parentUuid: null,
        sessionId: fixture.sessionId,
        timestamp: new Date().toISOString(),
        type: 'user',
        cwd: fixture.runtime.workspaceCwd,
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: 'history' }] },
      }),
    ).join('\n');
    const tornTail = '{"type":"system","subtype":"se' + 'x'.repeat(70 * 1024);
    expect(Buffer.byteLength(tornTail)).toBeGreaterThan(64 * 1024);
    writeFileSync(transcriptPath, `${history}\n${tornTail}`, {
      encoding: 'utf8',
      flag: 'a',
    });

    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture));

    expect(response.body.results[0]).toMatchObject({
      status: 'not_continuable',
      code: 'metadata_unreadable',
    });
    expect(restoreMocks.restoreSessionCore).not.toHaveBeenCalled();
    expect(fixture.bridge.continueSession).not.toHaveBeenCalled();
  });

  // 【補足】末尾に改行があっても、先頭の切れた部分を捨てた後に完全なレコードが残らなければ metadata_unreadable で拒否する。
  it('refuses a session when a clipped tail leaves no complete record', async () => {
    const fixture = makeFixture();
    fixture.seed([inFlight('p1', Date.now())]);
    const transcriptPath = path.join(
      path.dirname(
        fixture.sessionService.getPromptLedgerPath(fixture.sessionId),
      ),
      `${fixture.sessionId}.jsonl`,
    );
    const history = Array.from({ length: 12 }, (_, index) =>
      JSON.stringify({
        uuid: `history-${index}`,
        parentUuid: null,
        sessionId: fixture.sessionId,
        timestamp: new Date().toISOString(),
        type: 'user',
        cwd: fixture.runtime.workspaceCwd,
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: 'history' }] },
      }),
    ).join('\n');
    const tornTail = '{"type":"system","subtype":"se' + 'x'.repeat(70 * 1024);
    expect(Buffer.byteLength(tornTail)).toBeGreaterThan(64 * 1024);
    writeFileSync(transcriptPath, `${history}\n${tornTail}\n`, {
      encoding: 'utf8',
      flag: 'a',
    });

    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture));

    expect(response.body.results[0]).toMatchObject({
      status: 'not_continuable',
      code: 'metadata_unreadable',
    });
    expect(restoreMocks.restoreSessionCore).not.toHaveBeenCalled();
    expect(fixture.bridge.continueSession).not.toHaveBeenCalled();
  });

  // 【補足】assertCanContinue の後、ディスパッチ直前までの間にランタイムの差し替えが始まった場合、
  // assertCanDispatch で検出して workspace_runtime_unavailable を返すことを検証する。
  it('rejects a generation that becomes stale at the dispatch fence', async () => {
    const fixture = makeFixture();
    fixture.seed([inFlight('p1', Date.now())]);
    vi.mocked(fixture.bridge.getSessionSummary).mockReturnValue({
      sessionId: fixture.sessionId,
      sourceType: 'channel',
    } as ReturnType<AcpSessionBridge['getSessionSummary']>);
    vi.mocked(fixture.bridge.continueSession).mockImplementationOnce(
      async (_sessionId, context) => {
        context?.assertCanContinue?.();
        const entry = fixture.registry.getEntryByWorkspaceId(
          fixture.runtime.workspaceId,
        );
        fixture.registry.beginReplacement(entry!, 'dispatch-closed');
        context?.assertCanDispatch?.();
        return { accepted: true, interruption: 'interrupted_prompt' };
      },
    );

    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture));

    expect(response.body.results[0]).toMatchObject({
      status: 'error',
      code: 'workspace_runtime_unavailable',
    });
  });

  // 【補足】キャンセル理由が不明（cancellationConfirmationId がある）中断は、confirmToolTurn を付けていても
  // 別の確認（cancellation_confirmation）を要求し、継続しないことを検証する。
  it('requires confirmation when the cancellation reason is unknown', async () => {
    const fixture = makeFixture();
    fixture.seed([inFlight('p1', Date.now())]);
    vi.mocked(fixture.bridge.getSessionContextStatus).mockResolvedValue({
      sessionId: fixture.sessionId,
      v: 1,
      workspaceCwd: fixture.runtime.workspaceCwd,
      recovery: {
        kind: 'interrupted_prompt',
        canContinue: true,
        cancellationConfirmationId: 'confirm-1',
      },
      state: {},
    });

    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture, true));

    expect(response.body.results[0]).toMatchObject({
      status: 'confirmation_required',
      code: 'cancellation_confirmation',
    });
    expect(fixture.bridge.continueSession).not.toHaveBeenCalled();
    expect(fixture.bridge.detachClient).toHaveBeenCalledWith(
      'restored',
      'batch-client',
    );
  });

  // 【補足】永続側の出自が機械所有（agent / agent-host）なら、復元も継続もせず hidden_session で拒否する。
  it.each(['agent', 'agent-host'])(
    'refuses to continue a hidden %s session',
    async (sourceType) => {
      const fixture = makeFixture();
      fixture.seed([inFlight('p1', Date.now())], undefined, sourceType);

      const response = await request(fixture.app)
        .post('/sessions/recovery/continue')
        .send(requestBody(fixture));

      expect(response.body.results[0]).toMatchObject({
        status: 'not_continuable',
        code: 'hidden_session',
      });
      expect(restoreMocks.restoreSessionCore).not.toHaveBeenCalled();
      expect(fixture.bridge.continueSession).not.toHaveBeenCalled();
    },
  );

  // 【補足】生存側の出自が agent なら（永続側に出自が無くても）、復元も継続もせず hidden_session で拒否する。
  it('refuses a live hidden session without restoring it', async () => {
    const fixture = makeFixture();
    fixture.seed([inFlight('p1', Date.now())]);
    vi.mocked(fixture.bridge.getSessionSummary).mockReturnValue({
      sessionId: fixture.sessionId,
      sourceType: 'agent',
    } as ReturnType<AcpSessionBridge['getSessionSummary']>);

    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture));

    expect(response.body.results[0]).toMatchObject({
      status: 'not_continuable',
      code: 'hidden_session',
    });
    expect(restoreMocks.restoreSessionCore).not.toHaveBeenCalled();
    expect(fixture.bridge.continueSession).not.toHaveBeenCalled();
  });

  // 【補足】永続側が通常（default）でも、生存側が agent なら hidden_session で拒否する（どちらか一方でも非表示なら拒否）。
  it('refuses a live hidden source even when persisted metadata is ordinary', async () => {
    const fixture = makeFixture();
    fixture.seed([inFlight('p1', Date.now())], undefined, 'default');
    vi.mocked(fixture.bridge.getSessionSummary).mockReturnValue({
      sessionId: fixture.sessionId,
      sourceType: 'agent',
    } as ReturnType<AcpSessionBridge['getSessionSummary']>);

    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture));

    expect(response.body.results[0]).toMatchObject({
      status: 'not_continuable',
      code: 'hidden_session',
    });
    expect(restoreMocks.restoreSessionCore).not.toHaveBeenCalled();
    expect(fixture.bridge.continueSession).not.toHaveBeenCalled();
  });

  // 【補足】復元して初めて出自が機械所有と分かった場合も、継続せず hidden_session で拒否し、
  // バッチ用クライアントは切り離し、PR 監視ドレインにも通知しないことを検証する。
  it.each(['agent', 'agent-host'])(
    'refuses a %s source visible only after cold restore',
    async (sourceType) => {
      const onSessionRestored = vi.fn();
      const fixture = makeFixture(true, true, onSessionRestored);
      fixture.seed([inFlight('p1', Date.now())]);
      restoreMocks.restoreSessionCore.mockResolvedValueOnce({
        kind: 'restored',
        session: {
          sessionId: 'restored',
          clientId: 'batch-client',
          sourceType,
        },
      });

      const response = await request(fixture.app)
        .post('/sessions/recovery/continue')
        .send(requestBody(fixture));

      expect(response.body.results[0]).toMatchObject({
        status: 'not_continuable',
        code: 'hidden_session',
      });
      expect(fixture.bridge.continueSession).not.toHaveBeenCalled();
      expect(fixture.bridge.detachClient).toHaveBeenCalledWith(
        'restored',
        'batch-client',
      );
      expect(onSessionRestored).not.toHaveBeenCalled();
    },
  );

  // 【補足】履歴が劣化している（degraded_history、canContinue: false）など継続不能な状態なら not_continuable を返し、
  // continueSession は呼ばずにバッチ用クライアントを切り離すことを検証する。
  it('refuses degraded history and an active turn', async () => {
    const fixture = makeFixture();
    fixture.seed([inFlight('p1', Date.now())]);
    vi.mocked(fixture.bridge.getSessionContextStatus).mockResolvedValue({
      sessionId: fixture.sessionId,
      v: 1,
      workspaceCwd: fixture.runtime.workspaceCwd,
      recovery: { kind: 'degraded_history', canContinue: false },
      state: {},
    });

    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture));

    expect(response.body.results[0]).toMatchObject({
      status: 'not_continuable',
      kind: 'degraded_history',
    });
    expect(fixture.bridge.continueSession).not.toHaveBeenCalled();
    expect(fixture.bridge.detachClient).toHaveBeenCalledWith(
      'restored',
      'batch-client',
    );
  });

  // 【補足】ブリッジが継続の受け付けを拒否した（accepted: false, interruption: 'none'）場合は rejected を返し、
  // 受け付けられていないので PR 監視ドレインにも通知しない。
  it('reports a continuation the bridge refuses to admit', async () => {
    const onSessionRestored = vi.fn();
    const fixture = makeFixture(true, true, onSessionRestored);
    fixture.seed([inFlight('p1', Date.now())]);
    vi.mocked(fixture.bridge.continueSession).mockResolvedValueOnce({
      accepted: false,
      interruption: 'none',
    });

    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture));

    expect(response.body.results[0]).toMatchObject({
      status: 'rejected',
      kind: 'interrupted_prompt',
      interruption: 'none',
    });
    expect(onSessionRestored).not.toHaveBeenCalled();
  });

  // 【補足】非表示（agent）のセッションでも、台帳の判定結果（台帳が無い → no_evidence、
  // 正常終了済み → already_moved）が先に決まる場合はその結果を返すことを検証する（出自の検査より台帳の判定が先）。
  it.each([
    { label: 'missing', records: [] as const, code: 'no_evidence' },
    {
      label: 'settled',
      records: [
        inFlight('p1', Date.now() - 1000),
        terminal('p1', Date.now(), 'completed'),
      ],
      code: 'already_moved',
    },
  ])(
    'keeps the ledger result for a $label hidden session',
    async ({ records, code }) => {
      const fixture = makeFixture();
      fixture.seed(records, undefined, 'agent');

      const response = await request(fixture.app)
        .post('/sessions/recovery/continue')
        .send(requestBody(fixture));

      expect(response.body.results[0]).toMatchObject({
        status: 'not_continuable',
        code,
      });
      expect(restoreMocks.restoreSessionCore).not.toHaveBeenCalled();
      expect(fixture.bridge.continueSession).not.toHaveBeenCalled();
    },
  );

  // 【補足】最新プロンプトが正常終了済みのセッションは already_moved として、復元も継続もしない。
  it('does not load a session that already settled', async () => {
    const fixture = makeFixture();
    fixture.seed([
      inFlight('p1', Date.now() - 1000),
      terminal('p1', Date.now(), 'completed'),
    ]);

    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture));

    expect(response.body.results[0]).toMatchObject({
      status: 'not_continuable',
      code: 'already_moved',
    });
    expect(restoreMocks.restoreSessionCore).not.toHaveBeenCalled();
    expect(fixture.bridge.continueSession).not.toHaveBeenCalled();
  });

  // 【補足】'../../escape' のようなセッション ID 形式でない値は、台帳ファイルのパスを組み立てる前に
  // invalid_session_id で拒否する（パストラバーサル対策）。ブリッジにも問い合わせない。
  it('rejects a non-persisted session id before reading a ledger', async () => {
    const fixture = makeFixture();
    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send({
        sessions: [
          { workspace: fixture.runtime.workspaceId, sessionId: '../../escape' },
        ],
      });

    expect(response.body.results[0]).toMatchObject({
      status: 'not_continuable',
      code: 'invalid_session_id',
    });
    expect(restoreMocks.restoreSessionCore).not.toHaveBeenCalled();
    expect(fixture.bridge.getSessionSummary).not.toHaveBeenCalled();
  });

  // 【補足】台帳が無い（中断の証拠が無い）セッションは no_evidence として復元しない。
  it('does not load a session with no ledger evidence', async () => {
    const fixture = makeFixture();
    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture));

    expect(response.body.results[0]).toMatchObject({
      status: 'not_continuable',
      code: 'no_evidence',
    });
    expect(restoreMocks.restoreSessionCore).not.toHaveBeenCalled();
  });

  // 【補足】未登録のワークスペースは workspace_not_found を返し、他のランタイムで代わりに継続したりしない。
  it('reports an unknown workspace without touching another runtime', async () => {
    const fixture = makeFixture();
    fixture.seed([inFlight('p1', Date.now())]);

    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send({
        sessions: [
          { workspace: '/no/such/workspace', sessionId: fixture.sessionId },
        ],
      });

    expect(response.body.results[0]).toMatchObject({
      workspace: '/no/such/workspace',
      status: 'error',
      code: 'workspace_not_found',
    });
    expect(fixture.bridge.continueSession).not.toHaveBeenCalled();
  });

  // 【補足】信頼されていないワークスペースは untrusted_workspace で拒否し、復元もしない。
  it('rejects an untrusted workspace', async () => {
    const fixture = makeFixture(false);
    fixture.seed([inFlight('p1', Date.now())]);

    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture));

    expect(response.body.results[0]).toMatchObject({
      status: 'error',
      code: 'untrusted_workspace',
    });
    expect(restoreMocks.restoreSessionCore).not.toHaveBeenCalled();
  });

  // 【補足】バッチ内の 1 件目の復元が失敗しても、2 件目の処理を続けて accepted にすることを検証する（結果はセッションごと）。
  it('keeps processing after one session fails', async () => {
    const fixture = makeFixture();
    const failed = randomUUID();
    const continued = randomUUID();
    fixture.seed([inFlight('p1', Date.now())], failed);
    fixture.seed([inFlight('p1', Date.now())], continued);
    restoreMocks.restoreSessionCore
      .mockRejectedValueOnce(new Error('load failed'))
      .mockResolvedValueOnce({
        kind: 'restored',
        session: { sessionId: continued, clientId: 'batch-client' },
      });

    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send({
        sessions: [
          { workspace: fixture.runtime.workspaceId, sessionId: failed },
          { workspace: fixture.runtime.workspaceId, sessionId: continued },
        ],
      });

    expect(response.body.results).toHaveLength(2);
    expect(response.body.results[0]).toMatchObject({
      sessionId: failed,
      status: 'error',
      code: 'continue_failed',
    });
    expect(response.body.results[1]).toMatchObject({
      sessionId: continued,
      status: 'accepted',
    });
    expect(fixture.bridge.detachClient).toHaveBeenCalledWith(
      continued,
      'batch-client',
    );
  });

  // 【補足】復元失敗はそのセッションの continue_failed として報告し、継続は呼ばない。
  it('reports a load failure per session', async () => {
    const fixture = makeFixture();
    fixture.seed([inFlight('p1', Date.now())]);
    restoreMocks.restoreSessionCore.mockRejectedValueOnce(
      new Error('load failed'),
    );

    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture));

    expect(response.body.results[0]).toMatchObject({
      status: 'error',
      code: 'continue_failed',
    });
    expect(fixture.bridge.continueSession).not.toHaveBeenCalled();
  });

  // 【補足】状態確認時にセッションが消えていた（code: 'session_not_found' のエラー）場合は、そのコードをそのまま結果に返す。
  it('reports a session that vanished after load', async () => {
    const fixture = makeFixture();
    fixture.seed([inFlight('p1', Date.now())]);
    vi.mocked(fixture.bridge.getSessionSummary).mockReturnValue({
      sessionId: fixture.sessionId,
    } as ReturnType<AcpSessionBridge['getSessionSummary']>);
    vi.mocked(fixture.bridge.getSessionContextStatus).mockRejectedValueOnce(
      Object.assign(new Error('gone'), { code: 'session_not_found' }),
    );

    const response = await request(fixture.app)
      .post('/sessions/recovery/continue')
      .send(requestBody(fixture));

    expect(response.body.results[0]).toMatchObject({
      status: 'error',
      code: 'session_not_found',
    });
  });

  // 【補足】本文の検証: セッション数が上限（10）超え、空配列、空の workspace、未知のフィールドはすべて
  // 400 invalid_restart_recovery_continue_request。
  it('rejects an over-limit batch and an invalid body', async () => {
    const fixture = makeFixture();
    const sessions = Array.from({ length: 11 }, () => ({
      workspace: fixture.runtime.workspaceId,
      sessionId: randomUUID(),
    }));
    for (const body of [
      { sessions },
      { sessions: [] },
      { sessions: [{ workspace: '', sessionId: 'x' }] },
      { sessions: requestBody(fixture).sessions, extra: true },
    ]) {
      const response = await request(fixture.app)
        .post('/sessions/recovery/continue')
        .send(body);
      expect(response.status).toBe(400);
      expect(response.body.code).toBe(
        'invalid_restart_recovery_continue_request',
      );
    }
  });
});
