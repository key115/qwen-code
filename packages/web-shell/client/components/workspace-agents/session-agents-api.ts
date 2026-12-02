/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { findDaemonAvailability } from '../../daemon/availability.js';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { createDaemonRestRequest } from '../../daemon/rest-request.js';
import type {
  SessionAgentEventFrame,
  SessionAgentRunFrame,
  SessionAgentRunStatus,
} from '@qwen-code/sdk/daemon';
import { subscribeAgentStream, type AgentStreamState } from './agent-events';

// 【補足】このファイルの役割: チャットセッション内で @メンションされたエージェントを操作する
// デーモン（qwen serve）REST API と SSE（Server-Sent Events）購読の薄いクライアント。
// ルートはすべて `/workspaces/:cwd/agent/sessions/:sessionId/...` 配下で、セッション単位にスコープされる。
// 主な呼び出し元: client/App.tsx（セッション画面で実行一覧を表示）と
// ./useAgentChatEntry.ts（@メンション送信時）。購読は ./agent-events.ts の subscribeAgentStream に委譲し、
// 同じ URL の購読者同士でストリームを共有する。

/** 202 body of `POST sessions/:sessionId/mentions`. （`POST sessions/:sessionId/mentions` が返す 202 応答の本文） */
// 【補足】recordId はメンションを含むユーザーメッセージの記録 ID。deferred が true のときは
// メインモデルの応答ターンが実行中のためメッセージの記録が後回しにされた状態
// （useAgentChatEntry.ts の PendingAgentMention 参照）。
// runs は起動されたエージェント実行（run）ごとの ID と初期状態。
export interface SessionMentionResult {
  recordId: string;
  deferred?: boolean;
  runs: Array<{
    runId: string;
    agentId: string;
    status: SessionAgentRunStatus;
  }>;
  /** Why some mentioned squads were not started (the others were). （メンションされた小隊の一部が起動されなかった理由。他は起動済み） */
  squadError?: string;
}

/**
 * The session-scoped collaboration routes: agents answering @-mentions inside
 * an ordinary chat session.
 *
 * 日本語
 * セッション単位の協調ルート。通常のチャットセッション内で @メンションに応答するエージェントを扱う。
 *
 * 【補足】TypeScript の interface はメソッドシグネチャだけを宣言する点で Java の interface と同様だが、
 * 実装側は class でなくオブジェクトリテラル（createSessionAgentsHttpApi の戻り値）でよい（構造的型付け）。
 * テストではこの interface を満たすフェイクを渡して HTTP を介さずに検証できる。
 * subscribe は購読解除関数を返す（React の useEffect のクリーンアップで呼ぶ想定）。
 */
export interface SessionAgentsApi {
  listRuns(sessionId: string): Promise<{ frames: SessionAgentRunFrame[] }>;
  mention(
    sessionId: string,
    input: { text: string; clientMessageId: string },
  ): Promise<SessionMentionResult>;
  cancelRun(sessionId: string, runId: string): Promise<unknown>;
  /** Runs a failed run marked `retryable` again. （`retryable` と印の付いた失敗済み実行を再実行する） */
  retryRun(sessionId: string, runId: string): Promise<unknown>;
  stopAll(sessionId: string): Promise<unknown>;
  respondToPermission(
    sessionId: string,
    runId: string,
    requestId: string,
    optionId: string,
  ): Promise<unknown>;
  subscribe(
    sessionId: string,
    onEvent: (event: SessionAgentEventFrame) => void,
    onState: (state: AgentStreamState) => void,
  ): () => void;
}

// 【補足】SessionAgentsApi の HTTP 実装を作るファクトリ。
// baseUrl/token はデーモンの接続先と Bearer トークン、workspaceCwd はワークスペースのパス（URL エンコードして
// ルートに埋め込む）、client は既存の DaemonClient（省略時は rest-request.ts 側で生成）。
// 内部の request() は共通の送信処理で、本文があれば JSON ヘッダーを付け、失敗時は
// サーバーの message → error → ステータスコードの順でエラーメッセージを選んで throw する。
export function createSessionAgentsHttpApi(
  baseUrl: string,
  token: string | undefined,
  workspaceCwd: string,
  client?: DaemonClient,
): SessionAgentsApi {
  const root = `/workspaces/${encodeURIComponent(workspaceCwd)}/agent`;
  const rest = createDaemonRestRequest(baseUrl, token, client);
  const session = (sessionId: string) =>
    `/sessions/${encodeURIComponent(sessionId)}`;
  const request = async <T>(path: string, init?: RequestInit): Promise<T> => {
    const response = await rest(`${root}${path}`, {
      ...init,
      headers: {
        ...(init?.body ? { 'content-type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });
    // A proxy or a route mounted after startup can answer with HTML.
    // プロキシや起動後にマウントされたルートは HTML で応答しうる。
    // 【補足】そのため JSON 解析の失敗は握りつぶして空オブジェクトとし、下の !response.ok 判定に任せる。
    const body = (await response.json().catch(() => ({}))) as T & {
      error?: string;
      message?: string;
    };
    if (!response.ok) {
      throw new Error(
        body.message ||
          body.error ||
          `Agent request failed (${response.status})`,
      );
    }
    return body;
  };
  const post = <T>(path: string, body: unknown) =>
    request<T>(path, { method: 'POST', body: JSON.stringify(body) });

  return {
    listRuns: (sessionId) => request(`${session(sessionId)}/runs`),
    mention: (sessionId, input) =>
      post(`${session(sessionId)}/mentions`, input),
    cancelRun: (sessionId, runId) =>
      post(
        `${session(sessionId)}/runs/${encodeURIComponent(runId)}/cancel`,
        {},
      ),
    retryRun: (sessionId, runId) =>
      post(`${session(sessionId)}/runs/${encodeURIComponent(runId)}/retry`, {}),
    stopAll: (sessionId) => post(`${session(sessionId)}/stop`, {}),
    respondToPermission: (sessionId, runId, requestId, optionId) =>
      post(
        `${session(sessionId)}/runs/${encodeURIComponent(
          runId,
        )}/permission/${encodeURIComponent(requestId)}`,
        { optionId },
      ),
    // 【補足】SSE 購読。第 1 引数の URL は共有ストリームを識別するキーとしても使われる。
    // 第 5 引数は実際の接続処理で、デーモンが利用可能になるまで（中断シグナル AbortSignal 付きで）待ってから
    // `Accept: text/event-stream` で接続する。第 6 引数は切断時のコールバックで、デーモンの死活確認を促す。
    subscribe: (sessionId, onEvent, onState) =>
      subscribeAgentStream<SessionAgentEventFrame>(
        `${baseUrl.replace(/\/+$/, '')}${root}/session-events?sessionId=${encodeURIComponent(sessionId)}`,
        token,
        onEvent,
        onState,
        async (signal) => {
          await findDaemonAvailability(
            baseUrl,
            token,
            client,
          )?.waitUntilAvailable(signal);
          return rest(
            `${root}/session-events?sessionId=${encodeURIComponent(sessionId)}`,
            { headers: { Accept: 'text/event-stream' }, signal },
          );
        },
        () => {
          void findDaemonAvailability(baseUrl, token, client)?.check();
        },
      ),
  };
}
