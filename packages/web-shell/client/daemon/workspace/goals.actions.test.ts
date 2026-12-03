/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDaemonWorkspaceActions } from './actions.js';

// 【補足】このファイルの役割: ./actions.ts のゴール（`/goal` コマンドで設定する長期目標）関連の
// ワークスペース操作 listGoals / clearGoal / controlGoal の単体テスト。
// Web Shell のゴール一覧画面などが、これらを通して daemon の REST ルートを呼ぶ。
// fetch をモックにして、URL・HTTP メソッド・認証ヘッダー・応答の正規化・エラー時の例外を確認する。

// Stub the native HTTP implementation and verify route, authentication,
// response normalization and error handling.
// ネイティブの HTTP 実装（fetch）をスタブに置き換え、ルート・認証・応答の正規化・エラー処理を検証する。
// 【補足】getClient が返す `{}` はダミー。これらの操作は requireClient() で存在確認だけを行い、
// 通信自体は fetch で行うため中身は不要。
function makeActions(token?: string) {
  return createDaemonWorkspaceActions({
    getClient: () => ({}) as never,
    getWorkspaceCwd: () => '/ws',
    baseUrl: '',
    token,
  });
}

// 【補足】fetch の戻り値（Response）のうち、テスト対象が使う ok / status / json() だけを持つ
// 簡易オブジェクトを作るヘルパー。ok は成功応答、fail はエラー応答用。
const ok = (body: unknown) => ({
  ok: true,
  status: 200,
  json: async () => body,
});
const fail = (status: number, body: unknown) => ({
  ok: false,
  status,
  json: async () => body,
});

describe('goals workspace actions', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // 【補足】モックの呼び出し記録 call は [url, init] の配列。init（fetch の第 2 引数）を取り出し、
  // そのヘッダーを Headers オブジェクトに変換して大文字小文字を気にせず読めるようにする。
  const initOf = (call: unknown[]) => call[1] as RequestInit;
  const headersOf = (init: RequestInit) => new Headers(init.headers);

  // 【補足】ゴール一覧の取得。daemon は v=2 のスナップショット形式で返すが、古い形式の行や
  // 壊れた値が混ざっても UI が落ちないよう、actions.ts の hasGoalSnapshot() で除外して件数を数える。
  describe('listGoals', () => {
    it('GETs /goals and returns the goals with the dropped count', async () => {
      const goal = {
        sessionId: 's1',
        snapshot: { v: 2, goal: null, activity: 'idle' },
      };
      fetchMock.mockResolvedValue(ok({ v: 1, goals: [goal], droppedCount: 2 }));

      const list = await makeActions('tok').listGoals();

      expect(list).toEqual({ goals: [goal], droppedCount: 2 });
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('/goals');
      expect(initOf(fetchMock.mock.calls[0]).method ?? 'GET').toBe('GET');
      expect(headersOf(init).get('authorization')).toBe('Bearer tok');
    });

    // 【補足】snapshot を持たない旧形式の行は除外され、その件数が daemon 報告の droppedCount（2）に
    // 加算されて 3 になることを確認する。「何件見えていないか」をユーザーに伝えるための値。
    it('drops legacy rows without snapshots and counts them', async () => {
      const current = {
        sessionId: 'current',
        snapshot: { v: 2, goal: null, activity: 'idle' },
      };
      fetchMock.mockResolvedValue(
        ok({
          v: 1,
          goals: [{ sessionId: 'legacy' }, current],
          droppedCount: 2,
        }),
      );

      await expect(makeActions().listGoals()).resolves.toEqual({
        goals: [current],
        droppedCount: 3,
      });
    });

    // 【補足】以下 3 件は、goals や droppedCount が欠落・型違い・負数などの不正値でも、
    // 空配列や 0 に正規化されることの確認（防御的なパース）。
    it('normalizes a missing goals array to empty', async () => {
      fetchMock.mockResolvedValue(ok({ v: 1 }));
      expect(await makeActions().listGoals()).toEqual({
        goals: [],
        droppedCount: 0,
      });
    });

    it('normalizes a non-array goals field to empty', async () => {
      fetchMock.mockResolvedValue(ok({ v: 1, goals: 'nope' }));
      expect(await makeActions().listGoals()).toEqual({
        goals: [],
        droppedCount: 0,
      });
    });

    it('normalizes a missing or nonsensical droppedCount to 0', async () => {
      fetchMock.mockResolvedValue(ok({ v: 1, goals: [], droppedCount: -1 }));
      expect((await makeActions().listGoals()).droppedCount).toBe(0);

      fetchMock.mockResolvedValue(ok({ v: 1, goals: [], droppedCount: 'two' }));
      expect((await makeActions().listGoals()).droppedCount).toBe(0);
    });

    it('throws on a non-ok response', async () => {
      fetchMock.mockResolvedValue(fail(500, { error: 'boom' }));
      await expect(makeActions().listGoals()).rejects.toThrow();
    });

    // 【補足】workspaceId を渡すと `/workspaces/<id>/goals`（ワークスペース修飾ルート）を使う。
    // 以下、ID の URL エンコード、undefined を明示的に渡した場合はプライマリ用ルートのままであること、
    // 修飾ルートでのエラー（信頼されていないワークスペースの 403）も例外になることを確認する。
    it('GETs the qualified route when a workspaceId is given', async () => {
      const goal = {
        sessionId: 's1',
        snapshot: { v: 2, goal: null, activity: 'idle' },
      };
      fetchMock.mockResolvedValue(ok({ v: 1, goals: [goal], droppedCount: 0 }));

      const list = await makeActions('tok').listGoals('ws-2');

      expect(list).toEqual({ goals: [goal], droppedCount: 0 });
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('/workspaces/ws-2/goals');
      expect(initOf(fetchMock.mock.calls[0]).method ?? 'GET').toBe('GET');
      expect(headersOf(init).get('authorization')).toBe('Bearer tok');
    });

    it('encodes the workspace id in the qualified path', async () => {
      fetchMock.mockResolvedValue(ok({ v: 1, goals: [], droppedCount: 0 }));

      await makeActions().listGoals('a/b c');

      expect(fetchMock.mock.calls[0][0]).toBe('/workspaces/a%2Fb%20c/goals');
    });

    it('keeps the unqualified primary route for an explicit undefined', async () => {
      fetchMock.mockResolvedValue(ok({ v: 1, goals: [], droppedCount: 0 }));

      await makeActions().listGoals(undefined);

      expect(fetchMock.mock.calls[0][0]).toBe('/goals');
    });

    it('throws on a non-ok qualified response', async () => {
      fetchMock.mockResolvedValue(
        fail(403, { error: 'Workspace is not trusted.' }),
      );
      await expect(makeActions().listGoals('ws-2')).rejects.toThrow();
      expect(fetchMock.mock.calls[0][0]).toBe('/workspaces/ws-2/goals');
    });
  });

  // 【補足】セッションのゴールを消去する。チャットで `/goal clear` と打った場合と同じ
  // daemon ルート（POST /session/<id>/goal/clear）を使うことで、両経路の挙動を一致させている。
  describe('clearGoal', () => {
    it('POSTs to the per-session clear route with an encoded id', async () => {
      fetchMock.mockResolvedValue(ok({ cleared: true }));

      const result = await makeActions('tok').clearGoal('a/b c');

      expect(result).toEqual({ cleared: true });
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('/session/a%2Fb%20c/goal/clear');
      expect(initOf(fetchMock.mock.calls[0]).method).toBe('POST');
      expect(headersOf(init).get('authorization')).toBe('Bearer tok');
    });

    it('reuses the same daemon route a `/goal clear` in chat takes', async () => {
      fetchMock.mockResolvedValue(ok({ cleared: false }));
      await makeActions().clearGoal('s1');
      expect(fetchMock.mock.calls[0][0]).toBe('/session/s1/goal/clear');
    });

    it('throws on a non-ok response', async () => {
      fetchMock.mockResolvedValue(fail(404, { error: 'no session' }));
      await expect(makeActions().clearGoal('gone')).rejects.toThrow();
    });
  });

  // 【補足】ゴールの一時停止・再開などの制御。楽観的並行性制御（optimistic concurrency）のため、
  // 「操作対象と想定するゴール ID（expectedGoalId）とリビジョン（expectedRevision）」を一緒に送る。
  // 別の画面やエージェントが先にゴールを変更していれば daemon は 409（stale revision）を返し、
  // 古い情報に基づく誤操作を防ぐ。リクエスト本文が JSON のままそのまま送られることも検証する。
  describe('controlGoal', () => {
    it('POSTs an optimistic-concurrency request to the session goal route', async () => {
      const response = {
        snapshot: { v: 2, goal: null, activity: 'idle' },
      };
      fetchMock.mockResolvedValue(ok(response));
      const request = {
        action: 'pause' as const,
        expectedGoalId: 'goal-1',
        expectedRevision: 3,
      };

      await expect(
        makeActions('tok').controlGoal('a/b c', request),
      ).resolves.toEqual(response);

      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('/session/a%2Fb%20c/goal');
      expect(initOf(fetchMock.mock.calls[0]).method).toBe('POST');
      expect(headersOf(init).get('authorization')).toBe('Bearer tok');
      expect(headersOf(init).get('content-type')).toBe('application/json');
      expect(initOf(fetchMock.mock.calls[0]).body).toBe(
        JSON.stringify(request),
      );
    });

    it('throws on a non-ok response', async () => {
      fetchMock.mockResolvedValue(fail(409, { error: 'stale revision' }));
      await expect(
        makeActions().controlGoal('s1', {
          action: 'resume',
          expectedGoalId: 'goal-1',
          expectedRevision: 2,
        }),
      ).rejects.toThrow();
    });
  });
});
