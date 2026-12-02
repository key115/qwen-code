/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { createDaemonRestRequest } from '../../daemon/rest-request.js';
import type {
  AgentConfigPatch,
  NewWorkspaceAgent,
  WorkspaceAgentRuntimeView,
  WorkspaceAgentSummaryView,
} from './ThreadsPage';
import type {
  ConnectExistingInput,
  JoinCoordinatorInput,
  JoinToken,
} from './add-runtime-dialog';
import type { AgentShare, AgentShareSummary } from './share-agent-dialog';
import type { SessionSquadView } from '@qwen-code/sdk/daemon';

// 【補足】このファイルの役割: ワークスペース単位のエージェント管理 REST API クライアント。
// エージェント定義の一覧・作成・更新・削除、別マシンのランタイム（runtime host）の接続・参加・削除、
// 参加トークン発行、エージェント共有（share）、小隊（squad）の CRUD を `/workspaces/:cwd/agent/...` に送る。
// 主な呼び出し元: ./agents-route.tsx（Agents ページ）と ./useAgentChatEntry.ts（@ ピッカー用の一覧取得）。
// 型は ThreadsPage.tsx / add-runtime-dialog.tsx / share-agent-dialog.tsx から `import type` で借りている
// （`import type` はコンパイル後に消えるので、実行時の循環依存を生まない）。

/** Body of a squad create; on update, `null` clears a text field. （小隊作成時の本文。更新時は `null` でテキスト項目を空にする） */
// 【補足】`string | null` は Java の nullable String に近いが、TypeScript では null を許すことを型で明示する。
// 更新では Partial<SquadInput>（全プロパティを省略可能にした型）を送るので、
// 「省略＝変更しない」「null＝消去」を区別できる。
export interface SquadInput {
  name: string;
  description: string | null;
  instructions: string | null;
  leaderAgentId: string;
  members: Array<{ agentId: string; role?: string }>;
}

/** Agent roster, runtimes, enrollment and sharing for one workspace. （1 つのワークスペースのエージェント名簿・ランタイム・登録（enrollment）・共有） */
// 【補足】`name?(...)` の `?` はメソッド自体が省略可能という意味。古いデーモンやテスト用フェイクでは
// 未実装のことがあり、呼び出し側は `api.listSquads?.()` のように存在確認してから使う。
export interface ThreadsApi {
  connectRemoteHost?(input: ConnectExistingInput): Promise<unknown>;
  /** Makes this daemon a runtime of another coordinator. （このデーモンを別の coordinator のランタイムにする） */
  joinCoordinator?(input: JoinCoordinatorInput): Promise<unknown>;
  listAgents(): Promise<{
    agents: WorkspaceAgentSummaryView[];
    runtime?: WorkspaceAgentRuntimeView;
    runtimes?: WorkspaceAgentRuntimeView[];
  }>;
  /** A single-use token for `qwen serve --join` on another machine. （別マシンで `qwen serve --join` に使う一回限りのトークン） */
  createJoinToken?(supersedesHostId?: string): Promise<JoinToken>;
  removeHost?(hostId: string): Promise<unknown>;
  createShare?(agentId: string): Promise<AgentShare>;
  listShares?(agentId: string): Promise<{ shares: AgentShareSummary[] }>;
  revokeShare?(agentId: string, callerId: string): Promise<unknown>;
  createAgent(input: NewWorkspaceAgent): Promise<unknown>;
  deleteAgent(id: string): Promise<unknown>;
  setAgentEnabled(id: string, enabled: boolean): Promise<unknown>;
  updateAgent(id: string, patch: AgentConfigPatch): Promise<unknown>;
  /** Squads; absent on a daemon without them. （小隊。小隊機能のないデーモンでは存在しない） */
  listSquads?(): Promise<{ squads: SessionSquadView[] }>;
  createSquad?(input: SquadInput): Promise<unknown>;
  updateSquad?(id: string, input: Partial<SquadInput>): Promise<unknown>;
  /** Retires the squad (it keeps its name and history). （小隊を引退させる。名前と履歴は残る） */
  retireSquad?(id: string): Promise<unknown>;
}

// 【補足】ThreadsApi の HTTP 実装を作るファクトリ。構造は session-agents-api.ts の
// createSessionAgentsHttpApi とほぼ同じで、request() が共通の送信・エラー変換を担う。
// post() は第 3 引数で中断シグナル（AbortSignal）などを追加でき、時間のかかるランタイム接続系で使う。
export function createThreadsHttpApi(
  baseUrl: string,
  token: string | undefined,
  workspaceCwd: string,
  client?: DaemonClient,
): ThreadsApi {
  const root = `/workspaces/${encodeURIComponent(workspaceCwd)}/agent`;
  const rest = createDaemonRestRequest(baseUrl, token, client);
  const request = async <T>(path: string, init?: RequestInit): Promise<T> => {
    const response = await rest(`${root}${path}`, {
      ...init,
      headers: {
        ...(init?.body ? { 'content-type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });
    // A proxy or a route mounted after startup can answer with HTML.
    // プロキシや起動後にマウントされたルートは HTML で応答しうる（JSON 解析失敗は空オブジェクト扱い）。
    const body = (await response.json().catch(() => ({}))) as T & {
      error?: string;
    };
    if (!response.ok) {
      throw new Error(
        body.error || `Agent request failed (${response.status})`,
      );
    }
    return body;
  };
  const post = <T>(path: string, body: unknown, init?: RequestInit) =>
    request<T>(path, {
      ...init,
      method: 'POST',
      body: JSON.stringify(body),
    });

  return {
    // No `provider`: a v2 remote reports which programs it has, and the
    // coordinator adds an agent per program once it heartbeats. The
    // coordinator's own budget is two sequential remote legs, 20 s and 90 s,
    // so the caller owns a deadline that outlasts it instead of inheriting
    // the SDK's 30 s REST timeout.
    //
    // 日本語
    // `provider` は送らない。v2 のリモートは自分が持つプログラム（エージェント実行環境）を報告し、
    // coordinator はハートビート受信後にプログラムごとにエージェントを追加する。coordinator 自身の
    // 時間予算はリモートへの 2 段の逐次処理（20 秒と 90 秒）なので、SDK の 30 秒 REST タイムアウトを
    // 引き継ぐのではなく、それより長い期限を呼び出し側が持つ。
    // 【補足】AbortSignal.timeout(ms) は指定時間後に自動で中断される中断シグナルを作る標準 API。
    // rest-request.ts は呼び出し側がシグナルを渡すと SDK 側の接続タイムアウトを無効化する。
    connectRemoteHost: (input) =>
      post('/hosts/remote-connect', input, {
        signal: AbortSignal.timeout(120_000),
      }),
    // Likewise: this daemon probes its programs, enrolls and sends up to
    // three heartbeats (up to 10 s each), saves the connection, which can
    // wait about 13.5 s for its lock, and probes its programs again. Past the
    // SDK's 30 s, a join that already spent its token would be reported as
    // failed.
    //
    // 日本語
    // 同様に: このデーモンは自分のプログラムを調べ、登録し、ハートビートを最大 3 回（各最大 10 秒）送り、
    // 接続を保存し（ロック待ちに約 13.5 秒かかりうる）、もう一度プログラムを調べる。SDK の 30 秒で
    // 打ち切ると、すでにトークンを消費した参加が失敗として報告されてしまう。
    joinCoordinator: (input) =>
      post('/hosts/connect', input, { signal: AbortSignal.timeout(90_000) }),
    listAgents: () => request('/agents'),
    createJoinToken: (supersedesHostId) =>
      post('/hosts/enrollment', supersedesHostId ? { supersedesHostId } : {}),
    removeHost: (hostId) =>
      request(`/hosts/${encodeURIComponent(hostId)}`, { method: 'DELETE' }),
    createShare: (agentId) =>
      post(`/agents/${encodeURIComponent(agentId)}/shares`, {}),
    listShares: (agentId) =>
      request(`/agents/${encodeURIComponent(agentId)}/shares`),
    revokeShare: (agentId, callerId) =>
      request(
        `/agents/${encodeURIComponent(agentId)}/shares/${encodeURIComponent(callerId)}`,
        { method: 'DELETE' },
      ),
    createAgent: (input) => post('/agents', input),
    deleteAgent: (id) =>
      request(`/agents/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    setAgentEnabled: (id, enabled) =>
      request(`/agents/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled }),
      }),
    updateAgent: (id, patch) =>
      request(`/agents/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),
    listSquads: () => request('/squads'),
    createSquad: (input) => post('/squads', input),
    updateSquad: (id, input) =>
      request(`/squads/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(input),
      }),
    retireSquad: (id) =>
      request(`/squads/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  };
}
