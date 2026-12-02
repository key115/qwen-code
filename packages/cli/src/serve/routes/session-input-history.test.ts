/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッションルート（packages/cli/src/serve/routes/session.ts の
// registerSessionRoutes()）が、プロンプト送信時に「ワークスペース入力履歴」
// （packages/cli/src/serve/workspace-input-history.ts の appendWorkspaceInputHistory()）へ
// 書き込む順序と失敗時の挙動を検証する結合寄りの単体テスト。
// 対象エンドポイント:
//   - POST /session/:id/mid-turn-message（ターン途中の追加メッセージ。200 を返す）
//   - POST /session/:id/prompt（プロンプト投入。202 Accepted を返す）
// 検証したいこと:
//   1. 履歴の永続化が完了するまで HTTP 応答を返さない（応答直後に GET しても履歴が見える）
//   2. 履歴の書き込みに失敗しても応答自体は成功し、警告ログだけ出す（ベストエフォート）
// 書き込み結果は registerWorkspaceInputHistoryRoutes() の GET /workspace/input-history で読み戻して確認する。
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import express, { type Response } from 'express';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import type { WorkspaceFileSystemFactory } from '../fs/index.js';
import type { DaemonLogger } from '../daemon-logger.js';
import { registerWorkspaceInputHistoryRoutes } from './workspace-input-history.js';

// 【補足】appendWorkspaceInputHistory の挙動をテストから操作するための共有状態。
// vi.mock のファクトリはファイル先頭へ巻き上げられて import より前に実行されるため、
// そこから参照する変数は vi.hoisted() で同じく先に初期化しておく必要がある。
// - onCall: 履歴書き込みが呼ばれた瞬間に通知するコールバック
// - gate: これが解決されるまで書き込みを保留させる Promise（応答タイミングの観測用）
// - rejectWith: 設定すると書き込みをこのエラーで失敗させる（ディスク障害の模擬）
const historyGate = vi.hoisted(() => ({
  onCall: undefined as (() => void) | undefined,
  gate: undefined as Promise<void> | undefined,
  rejectWith: undefined as Error | undefined,
}));

// 【補足】importOriginal で本物のモジュールを取り込み、appendWorkspaceInputHistory だけを
// ラップする部分モック。呼び出し通知 → ゲート待ち → 失敗注入の順で処理し、
// 最後は本物の実装に委譲して実ファイルへ書き込む（読み出し側は本物のまま）。
// session.ts と routes/workspace-input-history.ts の両方がこのモジュールを import するため、
// 両方にこのモックが効く。
vi.mock('../workspace-input-history.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../workspace-input-history.js')>();
  return {
    ...actual,
    appendWorkspaceInputHistory: async (
      ...args: Parameters<typeof actual.appendWorkspaceInputHistory>
    ) => {
      historyGate.onCall?.();
      if (historyGate.gate) {
        await historyGate.gate;
      }
      if (historyGate.rejectWith) {
        throw historyGate.rejectWith;
      }
      return actual.appendWorkspaceInputHistory(...args);
    },
  };
});

// 【補足】vi.mock は巻き上げられるので、この import 位置でもモック適用後のモジュールが読み込まれる。
import { registerSessionRoutes } from './session.js';

// 【補足】全テスト共通の一時ルート。realpathSync で macOS の /var → /private/var のような
// シンボリックリンクを解決し、ルート側で正規化されたパスとの比較ずれを防ぐ。
const tmpRoot = realpathSync(
  mkdtempSync(path.join(tmpdir(), 'session-input-history-')),
);
afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

// 【補足】外から resolve できる Promise（Deferred パターン）を作るヘルパー。
// `let resolve!:` の `!` は「確定代入アサーション」で、Promise のコンストラクタ内で
// 同期的に代入されることをコンパイラに伝える（未初期化エラーを抑止）。
function createDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

// 【補足】テストごとの環境（ハーネス）を組み立てる。
// - 一時ワークスペースとランタイム基底ディレクトリを作成
// - AcpSessionBridge（エージェント本体との橋渡し）を最小限のモックで用意。
//   getSessionSummary は自セッション ID 以外で SessionNotFoundError を投げ、
//   sendPrompt は onPromptAdmitted（プロンプト受理通知）を即呼んで end_turn で終わる。
// - 信頼済み・プライマリのワークスペースランタイムを 1 つ登録したレジストリを作り、
//   セッションルートと入力履歴ルートを express に登録する。
// - mutate はミドルウェアを素通し、sendBridgeError は 500 で例外内容を返す簡易実装。
// 戻り値の warn は daemonLog.warn のモックで、失敗時のログ出力確認に使う。
function makeHarness() {
  const workspaceDir = path.join(tmpRoot, randomUUID());
  const runtimeBaseDir = path.join(tmpRoot, randomUUID());
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(runtimeBaseDir, { recursive: true });
  const sessionId = randomUUID();
  const warn = vi.fn();
  const daemonLog = {
    debug: vi.fn(),
    info: vi.fn(),
    warn,
    error: vi.fn(),
  } as unknown as DaemonLogger;

  const bridge = {
    getSessionSummary: vi.fn((requestedId: string) => {
      if (requestedId === sessionId) {
        return {
          sessionId,
          attached: true,
          hasActivePrompt: false,
          currentCwd: workspaceDir,
          lastEventId: 1,
          eventEpoch: 'epoch-1',
        };
      }
      throw new SessionNotFoundError(requestedId);
    }),
    getMidTurnMessages: vi.fn(() => ({
      messages: [],
      settledMessageIds: [],
      promotedMessageIds: [],
    })),
    enqueueMidTurnMessage: vi.fn(
      (_id: string, _text: string, _ctx?: unknown, messageId?: string) => ({
        accepted: true,
        messageId: messageId ?? 'mid-turn-1',
      }),
    ),
    getSessionLastEventId: vi.fn(() => 2),
    getSessionEventEpoch: vi.fn(() => 'epoch-1'),
    getSessionMetadata: vi.fn(() => ({})),
    sendPrompt: vi.fn(
      (
        _id: string,
        _body: unknown,
        _signal?: AbortSignal,
        opts?: { onPromptAdmitted?: () => void },
      ) => {
        opts?.onPromptAdmitted?.();
        return Promise.resolve({ stopReason: 'end_turn' });
      },
    ),
    getPromptReceipt: vi.fn(() => undefined),
  } as unknown as AcpSessionBridge;

  const runtime = {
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
  } as WorkspaceRuntime;

  const app = express();
  app.use(express.json());
  const workspaceRegistry = createWorkspaceRegistry([runtime]);
  registerSessionRoutes(app, {
    boundWorkspace: workspaceDir,
    bridge,
    workspaceRegistry,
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
    daemonLog,
  });
  registerWorkspaceInputHistoryRoutes(app, {
    boundWorkspace: workspaceDir,
    workspaceRegistry,
    mutate: () => (_req, _res, next) => next(),
    safeBody: (req) =>
      req.body && typeof req.body === 'object'
        ? (req.body as Record<string, unknown>)
        : {},
  });

  return { app, sessionId, warn };
}

describe('session input-history write ordering', () => {
  // 【補足】テスト間で historyGate の設定が漏れないよう毎回初期化する。
  beforeEach(() => {
    historyGate.onCall = undefined;
    historyGate.gate = undefined;
    historyGate.rejectWith = undefined;
  });

  // 【補足】mid-turn-message が履歴書き込みの完了を await してから 200 を返すことを検証する。
  // 手順: 1) gate で書き込みを止める 2) 書き込み開始（called）を待つ 3) 50ms 待っても
  // 応答が返っていないことを確認 4) gate を開放して応答を受け取る 5) GET で履歴に
  // 前後の空白を除いた本文が保存されていることを確認する。
  // 応答前に永続化されていないと、クライアントが直後に履歴を読んだとき最新入力が欠ける。
  it('awaits prompt history persistence before POST /session/:id/mid-turn-message returns 200', async () => {
    const { app, sessionId } = makeHarness();
    const called = createDeferred();
    const gate = createDeferred();
    historyGate.onCall = called.resolve;
    historyGate.gate = gate.promise;

    let responded = false;
    const pendingResponse = request(app)
      .post(`/session/${sessionId}/mid-turn-message`)
      .send({ message: '  follow up mid turn  ', messageId: 'msg-order-1' })
      .then((res) => {
        responded = true;
        return res;
      });

    // 【補足】expect が失敗しても finally で必ずゲートを開放し、保留中のリクエストを
    // 終わらせる（テストがハングしたり後続テストに影響したりしないようにするため）。
    try {
      await called.promise;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(responded).toBe(false);
    } finally {
      gate.resolve();
      await pendingResponse.catch(() => {});
    }
    const res = await pendingResponse;
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ accepted: true, messageId: 'msg-order-1' });

    const persisted = await request(app).get(
      '/workspace/input-history?kind=prompt',
    );
    expect(persisted.status).toBe(200);
    expect(persisted.body.entries).toEqual(['follow up mid turn']);
  });

  // 【補足】履歴書き込みが例外で失敗しても、メッセージ受理自体は 200 で成功し、
  // daemonLog.warn に sessionId・kind・エラーメッセージが記録されることを検証する。
  it('still answers 200 and logs warn when mid-turn history persistence fails', async () => {
    const { app, sessionId, warn } = makeHarness();
    historyGate.rejectWith = new Error('simulated disk failure');

    const res = await request(app)
      .post(`/session/${sessionId}/mid-turn-message`)
      .send({ message: 'best effort mid turn', messageId: 'msg-err-1' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ accepted: true, messageId: 'msg-err-1' });
    expect(warn).toHaveBeenCalledWith(
      'failed to record workspace input history',
      expect.objectContaining({
        sessionId,
        kind: 'prompt',
        error: 'simulated disk failure',
      }),
    );
  });

  // 【補足】POST /session/:id/prompt でも同様に、履歴書き込み完了まで 202 を返さないことを検証する。
  // 手順は mid-turn-message のテストと同じで、promptId が返ることと履歴の内容も確認する。
  it('awaits prompt history persistence before POST /session/:id/prompt returns 202', async () => {
    const { app, sessionId } = makeHarness();
    const called = createDeferred();
    const gate = createDeferred();
    historyGate.onCall = called.resolve;
    historyGate.gate = gate.promise;

    let responded = false;
    const pendingResponse = request(app)
      .post(`/session/${sessionId}/prompt`)
      .send({ prompt: [{ type: 'text', text: 'prompt before 202' }] })
      .then((res) => {
        responded = true;
        return res;
      });

    try {
      await called.promise;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(responded).toBe(false);
    } finally {
      gate.resolve();
      await pendingResponse.catch(() => {});
    }
    const res = await pendingResponse;
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ promptId: expect.any(String) });

    const persisted = await request(app).get(
      '/workspace/input-history?kind=prompt',
    );
    expect(persisted.status).toBe(200);
    expect(persisted.body.entries).toEqual(['prompt before 202']);
  });

  // 【補足】プロンプト経路でも履歴書き込み失敗はベストエフォート扱いで、202 を返しつつ警告ログを出す。
  it('still answers 202 and logs warn when prompt history persistence fails', async () => {
    const { app, sessionId, warn } = makeHarness();
    historyGate.rejectWith = new Error('simulated prompt disk failure');

    const res = await request(app)
      .post(`/session/${sessionId}/prompt`)
      .send({ prompt: [{ type: 'text', text: 'best effort prompt' }] });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ promptId: expect.any(String) });
    expect(warn).toHaveBeenCalledWith(
      'failed to record workspace input history',
      expect.objectContaining({
        sessionId,
        kind: 'prompt',
        error: 'simulated prompt disk failure',
      }),
    );
  });
});
