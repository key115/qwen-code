/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Squad CRUD for session multi-agent collaboration (session-multi-agent design §11). Same gates as
 * `registerSessionAgentRoutes`: bearer auth (global), trusted workspace,
 * per-workspace `experimental.agentCollaboration` (404
 * `agent_collaboration_disabled`), and strict `mutate` on every write.
 *
 *   GET    /workspaces/:workspace/agent/squads          -> {squads: SessionSquadView[]}
 *   POST   /workspaces/:workspace/agent/squads          -> 201 {squad}
 *   PATCH  /workspaces/:workspace/agent/squads/:squadId -> {squad}
 *   DELETE /workspaces/:workspace/agent/squads/:squadId -> {squad} (retired)
 *
 * Every write publishes `{type: 'changed', scope: 'squads'}` on the
 * workspace's session-agent event hub, so open clients refetch.
 *
 * 日本語
 * セッション内マルチエージェント協調（session-multi-agent 設計 §11）向けのスクワッド（squad）
 * CRUD ルート。`registerSessionAgentRoutes` と同じゲートを通る: ベアラー認証（グローバル）、
 * 信頼済みワークスペース、ワークスペースごとの `experimental.agentCollaboration`
 * （無効なら 404 `agent_collaboration_disabled`）、そしてすべての書き込みに対する厳格な `mutate`。
 *
 *   GET    /workspaces/:workspace/agent/squads          -> {squads: SessionSquadView[]}（一覧）
 *   POST   /workspaces/:workspace/agent/squads          -> 201 {squad}（作成）
 *   PATCH  /workspaces/:workspace/agent/squads/:squadId -> {squad}（部分更新）
 *   DELETE /workspaces/:workspace/agent/squads/:squadId -> {squad}（引退状態にする）
 *
 * すべての書き込みはワークスペースのセッションエージェント用イベントハブに
 * `{type: 'changed', scope: 'squads'}` を発行し、開いているクライアントに再取得させる。
 */

// 【補足】このファイルの役割: 「スクワッド」= リーダーエージェントがメンバーエージェントを
// 取りまとめるチーム定義を、HTTP 経由で一覧・作成・更新・引退させるルートを登録する。
// - 登録元: packages/cli/src/serve/server.ts（agentCollaboration がどこかで有効な場合のみ
//   registerSessionAgentRoutes の直後に registerSessionAgentSquadRoutes を呼ぶ）
// - 永続化ロジック本体: packages/core/src/agents/session-agents/squad-store.ts
//   （ワークスペースロック下で読み書きする createSquad / updateSquad / retireSquad など）
// - 変更通知: packages/cli/src/serve/session-agents/events.ts の getSessionAgentEventHub()
// このファイル自体は入力の受け渡しと HTTP ステータスへの変換だけを担い、検証は store 側が行う。

import type { Application, Request, RequestHandler, Response } from 'express';
import {
  SquadStoreError,
  createSquad,
  isValidSquadId,
  listSquadViews,
  retireSquad,
  updateSquad,
} from '@qwen-code/qwen-code-core/agents/session-agents/squad-store.js';
import { getSessionAgentEventHub } from '../session-agents/events.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
} from '../workspace-route-runtime.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';

// 【補足】ルート登録に必要な依存。
// - workspaceRegistry: URL の :workspace からワークスペースランタイムを解決する
// - mutate: 書き込み系リクエストの前段ミドルウェアを作る関数（packages/cli/src/serve/auth.ts の
//   createMutationGate() 製）。strict: true だと、トークン未設定のデーモンでも
//   オペレーター権限（ベアラー／ペアリング認証、または信頼済みループバック）が無い要求を 401 で拒否する
// - isAgentCollaborationEnabledFor: ワークスペース単位で機能が有効かを返す
export interface RegisterSessionAgentSquadRoutesDeps {
  workspaceRegistry: WorkspaceRegistry;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  /** Same per-workspace opt-in check the session-agent routes use. （セッションエージェントのルートと同じ、ワークスペース単位のオプトイン判定。） */
  isAgentCollaborationEnabledFor: (workspaceCwd: string) => boolean;
}

// 【補足】Express アプリにスクワッド用の 4 ルートを登録する。各ハンドラは共通の手順を踏む:
// 1. runtimeFor() でワークスペース解決・信頼・機能有効・閉鎖状態をチェック（失敗時は応答済みで return）
// 2. 必要なら squadIdParam() で ID を検証
// 3. squad-store の関数を呼び、成功したら changed() で変更イベントを発行
// 4. 例外は fail() で HTTP ステータスに変換
export function registerSessionAgentSquadRoutes(
  app: Application,
  deps: RegisterSessionAgentSquadRoutesDeps,
): void {
  const prefix = '/workspaces/:workspace/agent/squads';

  // 【補足】リクエストから使ってよいランタイムを取り出す。各チェックで不合格なら
  // その場でエラー応答を書き、undefined を返す（呼び出し側は undefined なら何もせず return する）。
  // generationGuard.closed は、ワークスペースのランタイムが入れ替え／終了処理中であることを示し、
  // その場合は 503 で一時的に利用不可と返す。
  const runtimeFor = (
    req: Request,
    res: Response,
  ): WorkspaceRuntime | undefined => {
    const runtime = resolveWorkspaceRuntimeFromParam(
      deps.workspaceRegistry,
      req,
      res,
    );
    if (!runtime) return undefined;
    if (!requireTrustedWorkspaceRuntime(runtime, res)) return undefined;
    if (!deps.isAgentCollaborationEnabledFor(runtime.workspaceCwd)) {
      res.status(404).json({ error: 'agent_collaboration_disabled' });
      return undefined;
    }
    if (runtime.generationGuard?.closed) {
      res.status(503).json({ error: 'workspace_runtime_closed' });
      return undefined;
    }
    return runtime;
  };

  // 【補足】URL の :squadId を検証する。形式不正は「存在しない」と同じ 404 で返す。
  // isValidSquadId は型ガード（戻り値 `value is string`）なので、通過後は string として扱える。
  const squadIdParam = (req: Request, res: Response): string | undefined => {
    const squadId = req.params['squadId'];
    if (!isValidSquadId(squadId)) {
      res.status(404).json({ error: 'squad_not_found' });
      return undefined;
    }
    return squadId;
  };

  // 【補足】例外を HTTP 応答に変換する共通処理。
  // - SquadStoreError: store 側が意図して投げた業務エラー（status / code を持つ）をそのまま返す
  // - ロックファイル競合（"lock file is already being held"）: 他の書き込みがワークスペースロックを
  //   保持中なので、503 workspace_busy と Retry-After: 11 秒を返して再試行を促す
  // - それ以外: 500
  // 【補足】`unknown` 型は Java の Object に近いが、型を絞り込む（instanceof 等）まで操作できない。
  const fail = (res: Response, error: unknown) => {
    if (error instanceof SquadStoreError) {
      res.status(error.status).json({
        error: error.code,
        message: error.message,
      });
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    if (/lock file is already being held/i.test(message)) {
      res
        .set('Retry-After', '11')
        .status(503)
        .json({ error: 'workspace_busy' });
      return;
    }
    res.status(500).json({ error: message });
  };

  // 【補足】書き込み成功後に、そのワークスペースのイベントハブへ「squads が変わった」と通知する。
  // SSE などで購読中のクライアント（Web Shell 等）が一覧を取り直すきっかけになる。
  const changed = (runtime: WorkspaceRuntime) => {
    getSessionAgentEventHub(runtime.workspaceCwd).publish({
      type: 'changed',
      scope: 'squads',
    });
  };

  // 【補足】リクエストボディがプレーンなオブジェクトのときだけそれを使い、それ以外（null・配列・
  // 文字列など）は空オブジェクトとして扱う。各フィールドの型検証は squad-store 側で行う。
  const body = (req: Request): Record<string, unknown> =>
    typeof req.body === 'object' &&
    req.body !== null &&
    !Array.isArray(req.body)
      ? (req.body as Record<string, unknown>)
      : {};

  // 【補足】GET: スクワッド一覧。読み取りなので mutate ミドルウェアは付けない。
  app.get(prefix, async (req: Request, res: Response) => {
    const runtime = runtimeFor(req, res);
    if (!runtime) return;
    try {
      res.json({ squads: await listSquadViews(runtime.workspaceCwd) });
    } catch (error) {
      fail(res, error);
    }
  });

  // 【補足】POST: スクワッド作成。ボディの値は unknown のまま渡し、検証は createSquad 側に任せる。
  app.post(
    prefix,
    deps.mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const runtime = runtimeFor(req, res);
      if (!runtime) return;
      const input = body(req);
      try {
        const squad = await createSquad(runtime.workspaceCwd, {
          name: input['name'],
          description: input['description'],
          instructions: input['instructions'],
          leaderAgentId: input['leaderAgentId'],
          members: input['members'],
        });
        changed(runtime);
        res.status(201).json({ squad });
      } catch (error) {
        fail(res, error);
      }
    },
  );

  // 【補足】PATCH: 部分更新。`...('name' in input ? {...} : {})` は「ボディにキーが存在するときだけ
  // そのフィールドを更新オブジェクトに含める」スプレッド構文のイディオム。キーが無い＝変更しない、
  // キーはあるが値が null 等＝store 側で検証、という区別を保つため。
  app.patch(
    `${prefix}/:squadId`,
    deps.mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const runtime = runtimeFor(req, res);
      if (!runtime) return;
      const squadId = squadIdParam(req, res);
      if (!squadId) return;
      const input = body(req);
      try {
        const squad = await updateSquad(runtime.workspaceCwd, squadId, {
          ...('name' in input ? { name: input['name'] } : {}),
          ...('description' in input
            ? { description: input['description'] }
            : {}),
          ...('instructions' in input
            ? { instructions: input['instructions'] }
            : {}),
          ...('leaderAgentId' in input
            ? { leaderAgentId: input['leaderAgentId'] }
            : {}),
          ...('members' in input ? { members: input['members'] } : {}),
        });
        changed(runtime);
        res.json({ squad });
      } catch (error) {
        fail(res, error);
      }
    },
  );

  // Retires: the squad keeps its name and history and takes no new work.
  // 引退させる: スクワッドは名前と履歴を保持したまま、新しい仕事を受けなくなる。
  // 【補足】DELETE だが物理削除ではなく論理的な「引退（retire）」で、引退後のスクワッドを返す。
  app.delete(
    `${prefix}/:squadId`,
    deps.mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const runtime = runtimeFor(req, res);
      if (!runtime) return;
      const squadId = squadIdParam(req, res);
      if (!squadId) return;
      try {
        const squad = await retireSquad(runtime.workspaceCwd, squadId);
        changed(runtime);
        res.json({ squad });
      } catch (error) {
        fail(res, error);
      }
    },
  );
}
