/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（qwen serve）のセッション系 HTTP ルート
// （./session.ts の registerSessionRoutes）のうち、主に次の振る舞いを supertest で検証する結合寄りの単体テスト。
//  - POST /session/:id/load と /resume のパラメータ扱い（load 専用の要約リプレイ指定を resume では無視する等）
//  - prompt / mid-turn-message の eventDetailMode（full/summary）の検証と所有ランタイムへの転送
//  - GET /session/:id/transcript の要約（summary）射影がページングを変えないこと
//  - プロンプト終端台帳（prompt terminal ledger）: 以前のデーモンが落ちて in_flight のまま残った
//    プロンプトを、load 時にトランスクリプトから終端を推定して整合し、応答の promptTerminals に載せること
//    （実装: ../prompt-terminal-ledger.ts の reconcileDanglingPromptTerminals()、
//     呼び出し: ../server/session-restore.ts）。
// ACP ブリッジ（AcpSessionBridge）はスタブだが、SessionService と台帳ファイルは一時ディレクトリ上の本物を使う。

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import express, { type Response } from 'express';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionService, type ChatRecord } from '@qwen-code/qwen-code-core';
import {
  appendPromptLedgerRecord,
  readPromptLedgerRecords,
} from '@qwen-code/acp-bridge/promptLedger';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import type { WorkspaceFileSystemFactory } from '../fs/index.js';

// 【補足】セッションのアーカイブ状態チェック（assertSessionLoadable）だけをモックし、
// 常に 'active'（読み込み可能）を返させる。importOriginal で元モジュールの他の関数は本物を使う
// （部分モック）。vi.hoisted() は vi.mock() の巻き上げより前に値を用意するための仕組み。
const archiveMocks = vi.hoisted(() => ({
  assertSessionLoadable: vi.fn(),
}));

vi.mock('../server/session-archive.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/session-archive.js')>()),
  assertSessionLoadable: archiveMocks.assertSessionLoadable,
}));

import { registerSessionRoutes } from './session.js';

// 【補足】テスト全体で共有する一時ディレクトリ。各フィクスチャはこの下にランダムな名前の
// ワークスペース/ランタイムディレクトリを作り、全テスト終了後（afterAll）にまとめて削除する。
const tmpRoot = mkdtempSync(path.join(tmpdir(), 'session-prompt-terminals-'));
afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

interface Fixture {
  workspaceDir: string;
  sessionService: SessionService;
  sessionId: string;
  ledgerPath: string;
  runtime: WorkspaceRuntime;
}

// 【補足】1 テスト分の環境を作る: 一時ワークスペース、本物の SessionService、ランダムなセッション ID、
// その台帳ファイルのパス、そしてスタブのブリッジを持つプライマリ・信頼済みの WorkspaceRuntime。
// loadOverrides でブリッジの load/resume が返す attached（ライブ接続済みか）と
// hasActivePrompt（実行中プロンプトがあるか）を切り替え、台帳整合を行う/行わない条件を作る。
function makeFixture(
  loadOverrides: { attached?: boolean; hasActivePrompt?: boolean } = {},
): Fixture {
  const workspaceDir = path.join(tmpRoot, randomUUID());
  mkdirSync(workspaceDir, { recursive: true });
  const runtimeBaseDir = path.join(tmpRoot, randomUUID());
  const sessionService = new SessionService(workspaceDir, {
    runtimeBaseDir,
  });
  const sessionId = randomUUID();
  const ledgerPath = sessionService.getPromptLedgerPath(sessionId);
  const bridge = bridgeWithColdLoad(sessionId, workspaceDir, loadOverrides);
  return {
    workspaceDir,
    sessionService,
    sessionId,
    ledgerPath,
    runtime: {
      workspaceId: randomUUID(),
      workspaceCwd: workspaceDir,
      sessionRuntimeBaseDir: runtimeBaseDir,
      primary: true,
      trusted: true,
      bridge,
      routeFileSystemFactory: {
        forRequest: vi.fn(),
        assertCanWrite: vi.fn(),
      } as WorkspaceFileSystemFactory,
    } as WorkspaceRuntime,
  };
}

// 【補足】台帳ファイルと同じディレクトリに `<sessionId>.jsonl` 形式のトランスクリプト
// （1 行 1 レコードの JSON Lines）を書き出す。台帳整合はこのトランスクリプトを証拠として読む。
function writeTranscript(fixture: Fixture, records: readonly ChatRecord[]) {
  const transcriptPath = path.join(
    path.dirname(fixture.ledgerPath),
    `${fixture.sessionId}.jsonl`,
  );
  mkdirSync(path.dirname(transcriptPath), { recursive: true });
  writeFileSync(
    transcriptPath,
    records.map((record) => JSON.stringify(record)).join('\n') + '\n',
    'utf8',
  );
}

// 【補足】トランスクリプトの 1 レコード（ChatRecord）を作るヘルパー。
// uuid が 'a' で始まればモデル（assistant）の発話、それ以外はユーザー発話として扱う。
// parentUuid で前のレコードにつなげ、会話の木構造（連鎖）を表現する。
function chatRecord(
  fixture: Fixture,
  uuid: string,
  parentUuid: string | null,
  text: string,
): ChatRecord {
  const isModel = uuid.startsWith('a');
  return {
    uuid,
    parentUuid,
    sessionId: fixture.sessionId,
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, 0)).toISOString(),
    type: isModel ? 'assistant' : 'user',
    provenance: isModel ? 'assistant_output' : 'real_user',
    cwd: fixture.workspaceDir,
    version: '1.0.0',
    message: {
      role: isModel ? 'model' : 'user',
      parts: [{ text }],
    },
  };
}

// 【補足】「コールドロード」（ライブのセッションが無く、ディスクから復元する経路）を模した
// ACP ブリッジのスタブ。loadSession/resumeSession は復元済みセッション情報を返し、
// getSessionSummary は SessionNotFoundError を投げる（＝ライブのセッションが存在しない）ことで、
// ルートがディスクからの復元経路を通るようにする。
function bridgeWithColdLoad(
  sessionId: string,
  workspaceCwd: string,
  loadOverrides: { attached?: boolean; hasActivePrompt?: boolean },
): AcpSessionBridge {
  const restored = {
    sessionId,
    attached: loadOverrides.attached ?? false,
    hasActivePrompt: loadOverrides.hasActivePrompt ?? false,
    currentCwd: workspaceCwd,
  };
  return {
    loadSession: vi.fn(async () => restored),
    resumeSession: vi.fn(async () => restored),
    getMidTurnMessages: vi.fn(() => ({
      messages: [],
      settledMessageIds: [],
      promotedMessageIds: [],
    })),
    getSessionSummary: vi.fn((requestedId: string) => {
      throw new SessionNotFoundError(requestedId);
    }),
  } as unknown as AcpSessionBridge;
}

// 【補足】Express アプリを作り、フィクスチャのランタイム 1 つだけを登録したレジストリで
// registerSessionRoutes() を呼ぶ。mutate（書き込み系の認可ミドルウェア）は素通し、
// archiveCoordinator は渡された関数をそのまま実行し、sendBridgeError は検査しやすい 500 応答を返す。
function makeApp(fixture: Fixture) {
  const app = express();
  app.use(express.json());
  const registry = createWorkspaceRegistry([fixture.runtime]);
  registerSessionRoutes(app, {
    boundWorkspace: fixture.workspaceDir,
    bridge: fixture.runtime.bridge,
    workspaceRegistry: registry,
    archiveCoordinator: {
      runSharedMany: async (_sessionIds, fn) => await fn(),
    } as Parameters<typeof registerSessionRoutes>[1]['archiveCoordinator'],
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
  return app;
}

describe('POST /session/:id/load prompt terminals', () => {
  // 【補足】毎テスト、モックの履歴をクリアし、アーカイブチェックが 'active' を返すよう再設定する。
  beforeEach(() => {
    vi.clearAllMocks();
    archiveMocks.assertSessionLoadable.mockResolvedValue('active');
  });

  // 【補足】load の compactedReplayMode / liveReplayMode に不正値を渡すと、復元処理
  // （loadSession/resumeSession）を呼ぶ前に 400 とフィールド別のエラーコードで拒否することを検証する。
  // 入力検証が副作用（セッション復元）より先に行われることの確認。
  it('validates summary modes on load before restore', async () => {
    const fixture = makeFixture();
    const app = makeApp(fixture);
    for (const field of ['compactedReplayMode', 'liveReplayMode'] as const) {
      const response = await request(app)
        .post(`/session/${fixture.sessionId}/load`)
        .send({ [field]: 'invalid' });
      expect(response.status).toBe(400);
      expect(response.body.code).toBe(
        field === 'compactedReplayMode'
          ? 'invalid_compacted_replay_mode'
          : 'invalid_live_replay_mode',
      );
    }
    expect(fixture.runtime.bridge.loadSession).not.toHaveBeenCalled();
    expect(fixture.runtime.bridge.resumeSession).not.toHaveBeenCalled();
  });

  // 【補足】historyPageSize / liveReplayMode / compactedReplayMode は load 専用フィールドなので、
  // resume では不正値でもエラーにせず無視し、ブリッジの resumeSession にも渡さないことを検証する。
  it('ignores load-only replay fields on resume, even invalid ones', async () => {
    const fixture = makeFixture();
    writeTranscript(fixture, [chatRecord(fixture, 'u1', null, 'question')]);
    const response = await request(makeApp(fixture))
      .post(`/session/${fixture.sessionId}/resume`)
      .send({
        historyPageSize: -5,
        liveReplayMode: 'invalid',
        compactedReplayMode: 'invalid',
      });
    expect(response.status).toBe(200);
    const params = vi.mocked(fixture.runtime.bridge.resumeSession).mock
      .calls[0]?.[0];
    expect(params).not.toHaveProperty('historyPageSize');
    expect(params).not.toHaveProperty('liveReplayMode');
    expect(params).not.toHaveProperty('compactedReplayMode');
  });

  // 【補足】正しい値を渡した場合、load ではブリッジへそのまま転送し、resume では転送しないことを
  // 両アクションで比較する。`as const` で配列要素を 'load' | 'resume' のリテラル型に固定している。
  it.each(['load', 'resume'] as const)(
    'forwards load-only summary fields only on load: %s',
    async (action) => {
      const fixture = makeFixture();
      writeTranscript(fixture, [chatRecord(fixture, 'u1', null, 'question')]);
      const response = await request(makeApp(fixture))
        .post(`/session/${fixture.sessionId}/${action}`)
        .send({
          historyPageSize: 200,
          liveReplayMode: 'summary',
          compactedReplayMode: 'summary',
        });
      expect(response.status).toBe(200);
      const restore = vi.mocked(
        action === 'load'
          ? fixture.runtime.bridge.loadSession
          : fixture.runtime.bridge.resumeSession,
      );
      const params = restore.mock.calls[0]?.[0];
      if (action === 'load')
        expect(params).toMatchObject({
          historyPageSize: 200,
          liveReplayMode: 'summary',
          compactedReplayMode: 'summary',
        });
      else {
        expect(params).not.toHaveProperty('historyPageSize');
        expect(params).not.toHaveProperty('liveReplayMode');
        expect(params).not.toHaveProperty('compactedReplayMode');
      }
    },
  );

  // 【補足】prompt と mid-turn-message（ターン実行中に追加で送るメッセージ）の両方で、
  // eventDetailMode の不正値を 400 invalid_event_detail_mode で拒否することを検証する。
  // getSessionSummary を成功させてライブのセッションが存在する状態にしている。
  it.each(['prompt', 'mid-turn-message'] as const)(
    'rejects invalid eventDetailMode on %s',
    async (route) => {
      const fixture = makeFixture();
      vi.mocked(fixture.runtime.bridge.getSessionSummary).mockReturnValue({
        sessionId: fixture.sessionId,
      } as ReturnType<AcpSessionBridge['getSessionSummary']>);
      const response = await request(makeApp(fixture))
        .post(`/session/${fixture.sessionId}/${route}`)
        .send({
          prompt: [{ type: 'text', text: 'hello' }],
          message: 'hello',
          eventDetailMode: 'invalid',
        });
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('invalid_event_detail_mode');
    },
  );

  // 【補足】prompt の eventDetailMode（full/summary）が、セッション所有ランタイムのブリッジの
  // sendPrompt にそのまま渡されることを検証する。プロンプトは非同期実行なので応答は 202 Accepted で、
  // 応答の promptId がブリッジにも渡される。第 3 引数は中断用の AbortSignal。
  it.each(['full', 'summary'] as const)(
    'forwards prompt eventDetailMode to the owner: %s',
    async (eventDetailMode) => {
      const fixture = makeFixture();
      const bridge = fixture.runtime.bridge;
      vi.mocked(bridge.getSessionSummary).mockReturnValue({
        sessionId: fixture.sessionId,
      } as ReturnType<AcpSessionBridge['getSessionSummary']>);
      bridge.getSessionLastEventId = vi.fn(() => 0);
      bridge.getSessionEventEpoch = vi.fn(() => 'epoch');
      bridge.sendPrompt = vi.fn(async () => ({
        stopReason: 'end_turn' as const,
      }));
      const prompt = [{ type: 'text', text: 'hello' }];
      const response = await request(makeApp(fixture))
        .post(`/session/${fixture.sessionId}/prompt`)
        .send({ prompt, eventDetailMode });
      expect(response.status).toBe(202);
      expect(bridge.sendPrompt).toHaveBeenCalledWith(
        fixture.sessionId,
        { sessionId: fixture.sessionId, prompt, eventDetailMode },
        expect.any(AbortSignal),
        expect.objectContaining({ promptId: response.body.promptId }),
      );
    },
  );

  // 【補足】mid-turn-message の eventDetailMode: 'summary' がブリッジの enqueueMidTurnMessage に
  // 転送され、かつセッションがアイドル（実行中ターンなし）の場合の拒否（accepted: false,
  // reason: 'session_idle'、HTTP は 200）という既存挙動が変わらないことを検証する。
  it('forwards mid-turn summary to the owner without changing idle rejection', async () => {
    const fixture = makeFixture();
    vi.mocked(fixture.runtime.bridge.getSessionSummary).mockReturnValue({
      sessionId: fixture.sessionId,
    } as ReturnType<AcpSessionBridge['getSessionSummary']>);
    fixture.runtime.bridge.enqueueMidTurnMessage = vi.fn(() => ({
      accepted: false,
      reason: 'session_idle' as const,
    }));
    const response = await request(makeApp(fixture))
      .post(`/session/${fixture.sessionId}/mid-turn-message`)
      .send({ message: 'hello', messageId: 'mid', eventDetailMode: 'summary' });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ accepted: false, reason: 'session_idle' });
    expect(fixture.runtime.bridge.getMidTurnMessages).toHaveBeenCalledWith(
      fixture.sessionId,
      undefined,
    );
    expect(fixture.runtime.bridge.enqueueMidTurnMessage).toHaveBeenCalledWith(
      fixture.sessionId,
      'hello',
      undefined,
      'mid',
      { rejectIfIdle: true, eventDetailMode: 'summary' },
    );
  });

  // 【補足】トランスクリプト取得の compactedReplayMode 不正値を 400 で拒否することを、
  // 素のルート（/session/...）とワークスペース修飾ルート（/workspaces/<cwd>/session/...）の両方で検証する。
  it.each([false, true])(
    'rejects invalid transcript summary mode (qualified=%s)',
    async (qualified) => {
      const fixture = makeFixture();
      const prefix = qualified
        ? `/workspaces/${encodeURIComponent(fixture.workspaceDir)}`
        : '';
      const response = await request(makeApp(fixture))
        .get(`${prefix}/session/${fixture.sessionId}/transcript`)
        .query({ compactedReplayMode: 'invalid' });
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('invalid_compacted_replay_mode');
    },
  );

  // 【補足】トランスクリプトの summary 射影の検証。サブエージェント（agent ツール）呼び出しを含む
  // トランスクリプトを用意し、full と summary の両方で取得して比較する:
  //  1. events 以外のページ情報（hasMore, nextCursor 等）は full と summary で同一（ページングは不変）。
  //  2. full にはサブエージェント内部の詳細（parentToolCallId、入れ子のツール名やプロンプト）が含まれる。
  //  3. summary ではそれらの入れ子の詳細が除かれるが、最終結果（'agent answer'）や
  //     トークン数・実行サマリー（executionSummary）は残る。
  // 素のルートとワークスペース修飾ルートの両方で検証する。
  it.each([false, true])(
    'projects transcript summary without changing pagination (qualified=%s)',
    async (qualified) => {
      const fixture = makeFixture();
      const usage = {
        rounds: 1,
        totalDurationMs: 200,
        totalToolCalls: 1,
        successfulToolCalls: 1,
        failedToolCalls: 0,
        successRate: 100,
        thoughtTokens: 0,
        toolUsage: [],
        inputTokens: 100,
        outputTokens: 20,
        cachedTokens: 40,
        totalTokens: 120,
      };
      const output = {
        type: 'task_execution' as const,
        status: 'completed' as const,
        subagentName: 'reviewer',
        taskDescription: 'review',
        tokenCount: 20,
        result: 'agent answer',
        taskPrompt: 'nested prompt',
        toolCalls: [
          {
            callId: 'child-1',
            name: 'nested tool',
            status: 'success' as const,
          },
        ],
        executionSummary: usage,
      };
      writeTranscript(fixture, [
        chatRecord(fixture, 'u1', null, 'question'),
        {
          ...chatRecord(fixture, 'a1', 'u1', ''),
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'agent-1',
                  name: 'agent',
                  args: { prompt: 'nested prompt' },
                },
              },
            ],
          },
        },
        {
          ...chatRecord(fixture, 'r1', 'a1', ''),
          type: 'tool_result',
          toolCallResult: {
            callId: 'agent-1',
            status: 'success',
            resultDisplay: output,
          },
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'agent-1',
                  name: 'agent',
                  response: { output: 'agent answer' },
                },
              },
            ],
          },
        },
        chatRecord(fixture, 'a2', 'r1', 'main answer'),
      ]);
      fixture.runtime.bridge.getSessionTranscriptPage = vi.fn(async () => ({
        v: 1 as const,
        sessionId: fixture.sessionId,
        hasMore: true,
        nextCursor: 'next-page',
        targetRecordId: 'r1',
        hasOlder: true,
        events: [
          {
            v: 1 as const,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'agent-1',
                status: 'completed',
                rawOutput: output,
              },
            },
          },
          {
            v: 1 as const,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: '' },
                _meta: { parentToolCallId: 'agent-1', usage },
              },
            },
          },
        ],
      }));
      const prefix = qualified
        ? `/workspaces/${encodeURIComponent(fixture.workspaceDir)}`
        : '';
      const app = makeApp(fixture);
      const fetchPage = (mode: string) =>
        request(app)
          .get(`${prefix}/session/${fixture.sessionId}/transcript`)
          .query({ compactedReplayMode: mode, limit: 200 });
      const full = await fetchPage('full');
      const summary = await fetchPage('summary');
      expect(full.status).toBe(200);
      expect(summary.status).toBe(200);
      const { events: fullEvents, ...fullPage } = full.body;
      const { events: summaryEvents, ...summaryPage } = summary.body;
      expect(summaryPage).toEqual(fullPage);
      expect(JSON.stringify(fullEvents)).toContain('parentToolCallId');
      expect(JSON.stringify(fullEvents)).toContain('nested tool');
      expect(JSON.stringify(summaryEvents)).not.toContain('parentToolCallId');
      expect(JSON.stringify(summaryEvents)).not.toContain('nested tool');
      expect(JSON.stringify(summaryEvents)).not.toContain('nested prompt');
      expect(JSON.stringify(summaryEvents)).toContain('agent answer');
      const completed = expect.objectContaining({
        rawOutput: expect.objectContaining({
          tokenCount: 20,
          executionSummary: usage,
        }),
      });
      // Both routes now read daemon-local and replay identically, so the
      // completed tool output sits directly under `data` (the singular route
      // no longer wraps bridge events in `data.update`).
      //
      // 日本語
      // 両ルートとも現在はデーモンローカルのデータを読み、同じ方法でリプレイするので、
      // 完了したツール出力は `data` の直下に置かれる（単数形ルートはもはやブリッジの
      // イベントを `data.update` で包まない）。
      expect(summaryEvents).toEqual(
        expect.arrayContaining([expect.objectContaining({ data: completed })]),
      );
    },
  );

  // 【補足】台帳整合の正常系。トランスクリプトにはユーザー発話とモデル応答が揃っているが、
  // 台帳には in_flight（受付済み・終端未記録）の p-route-1 だけがある状態で load すると:
  //  - トランスクリプトから「完了した」と推定し、completed / reconstructed_from_transcript の終端を
  //    応答の promptTerminals に含める。
  //  - その終端を台帳にも追記する（レコードが 1 → 2 件になる）。
  it('reconciles a dangling prompt and returns promptTerminals', async () => {
    const fixture = makeFixture();
    writeTranscript(fixture, [
      chatRecord(fixture, 'u1', null, 'question'),
      chatRecord(fixture, 'a1', 'u1', 'answer'),
    ]);
    appendPromptLedgerRecord(fixture.ledgerPath, {
      v: 1,
      promptId: 'p-route-1',
      state: 'in_flight',
      at: 1,
    });
    const app = makeApp(fixture);

    const res = await request(app)
      .post(`/session/${fixture.sessionId}/load`)
      .send({});

    if (res.status !== 200) {
      throw new Error(`load failed: ${JSON.stringify(res.body)}`);
    }
    expect(res.body.promptTerminals).toEqual([
      {
        v: 1,
        promptId: 'p-route-1',
        terminal: 'completed',
        stopReason: 'reconstructed_from_transcript',
        at: expect.any(Number),
      },
    ]);
    // The verdict is persisted, so a later load sees it without redoing work.
    // 判定結果は永続化されるので、後の load は再計算せずにそれを参照できる。
    expect(readPromptLedgerRecords(fixture.ledgerPath)).toHaveLength(2);
  });

  // 【補足】台帳ファイルが存在しないセッションでは、応答に promptTerminals フィールド自体を
  // 付けない（空配列ではなく undefined）ことを検証する。既存クライアントの応答形状を変えないため。
  it('omits the field when the session has no ledger', async () => {
    const fixture = makeFixture();
    writeTranscript(fixture, [
      chatRecord(fixture, 'u1', null, 'question'),
      chatRecord(fixture, 'a1', 'u1', 'answer'),
    ]);
    const app = makeApp(fixture);

    const res = await request(app)
      .post(`/session/${fixture.sessionId}/load`)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.promptTerminals).toBeUndefined();
  });

  // 【補足】ライブのセッションに接続（attached）された load では整合を行わないことを検証する。
  // ライブの所有者が本当の終端を自分で記録するため、推定による終端を書くと誤った結果になりうる。
  it('does not reconcile an attached load', async () => {
    const fixture = makeFixture({ attached: true });
    writeTranscript(fixture, [
      chatRecord(fixture, 'u1', null, 'question'),
      chatRecord(fixture, 'a1', 'u1', 'answer'),
    ]);
    appendPromptLedgerRecord(fixture.ledgerPath, {
      v: 1,
      promptId: 'p-live-1',
      state: 'in_flight',
      at: 1,
    });
    const app = makeApp(fixture);

    const res = await request(app)
      .post(`/session/${fixture.sessionId}/load`)
      .send({});

    expect(res.status).toBe(200);
    // Still dangling, no terminal to report, and no reconciliation ran.
    // まだ宙に浮いたまま（終端未記録）で、報告する終端は無く、整合処理も実行されていない。
    expect(res.body.promptTerminals).toBeUndefined();
    expect(readPromptLedgerRecords(fixture.ledgerPath)).toHaveLength(1);
  });

  // 【補足】実行中のプロンプトがある（hasActivePrompt）場合も整合しないことを検証する。
  // 台帳のレコード数が 1 のまま（追記されていない）ことで確認する。
  it('does not reconcile a load while a prompt is active', async () => {
    const fixture = makeFixture({ hasActivePrompt: true });
    writeTranscript(fixture, [
      chatRecord(fixture, 'u1', null, 'question'),
      chatRecord(fixture, 'a1', 'u1', 'answer'),
    ]);
    appendPromptLedgerRecord(fixture.ledgerPath, {
      v: 1,
      promptId: 'p-active-1',
      state: 'in_flight',
      at: 1,
    });
    const app = makeApp(fixture);

    const res = await request(app)
      .post(`/session/${fixture.sessionId}/load`)
      .send({});

    expect(res.status).toBe(200);
    // The live entry owns the prompt's terminal; the ledger stays untouched.
    // プロンプトの終端はライブのエントリが管理するので、台帳には手を付けない。
    expect(res.body.promptTerminals).toBeUndefined();
    expect(readPromptLedgerRecords(fixture.ledgerPath)).toHaveLength(1);
  });

  // 【補足】resume では整合を行わず、応答にも promptTerminals を付けないことを検証する
  // （整合は load 限定。session-restore.ts の `action === 'load'` 条件に対応）。
  it('keeps the resume response free of promptTerminals and appends nothing', async () => {
    const fixture = makeFixture();
    writeTranscript(fixture, [
      chatRecord(fixture, 'u1', null, 'question'),
      chatRecord(fixture, 'a1', 'u1', 'answer'),
    ]);
    appendPromptLedgerRecord(fixture.ledgerPath, {
      v: 1,
      promptId: 'p-resume-1',
      state: 'in_flight',
      at: 1,
    });
    const app = makeApp(fixture);

    const res = await request(app)
      .post(`/session/${fixture.sessionId}/resume`)
      .send({});

    expect(res.status).toBe(200);
    // Resume keeps its exact pre-existing response shape: no
    // promptTerminals field and no reconciliation append.
    //
    // 日本語
    // resume は従来の応答形状を厳密に維持する: promptTerminals フィールドは無く、
    // 整合による台帳への追記も行わない。
    expect(res.body.promptTerminals).toBeUndefined();
    expect(readPromptLedgerRecords(fixture.ledgerPath)).toHaveLength(1);
  });
});
