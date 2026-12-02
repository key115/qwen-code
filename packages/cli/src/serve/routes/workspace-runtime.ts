/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// qwen serve デーモンの「ワークスペースランタイム（workspace runtime）のライフサイクル」API を登録する。
// ワークスペースランタイムとは、ワークスペース 1 つに対応する ACP 子プロセス（エージェント本体）と、
// その上で準備される Skills / MCP サーバー群のまとまり。
// - POST /workspace/runtime/ensure, /workspaces/:workspace/runtime/ensure
//     … ランタイムを起動（または温め直し）し、Skills/MCP の準備完了を待って状態を返す
// - GET  /workspace/runtime/status, /workspaces/:workspace/runtime/status
//     … 現在のランタイム状態（生存中か、runtimeEpoch、Skills/MCP の準備状態）を返す
// 実処理は packages/cli/src/serve/workspace-runtime-coordinator.ts の WorkspaceRuntimeCoordinator
// （ensure() / status()）に委譲する。停止 API は workspace-runtime-stop.ts 側。
// 呼び出し元: packages/cli/src/serve/server.ts の registerWorkspaceRuntimeRoutes(app, {...}) と
// registerWorkspaceQualifiedRuntimeRoutes(app, {...})。

import type { Application, Request, RequestHandler, Response } from 'express';
import type { SendBridgeError } from '../server/error-response.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
  sendWorkspaceRuntimeUnavailable,
} from '../workspace-route-runtime.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { getWorkspaceRuntimeCoordinatorIfSupported } from '../workspace-runtime-coordinator.js';

// 【補足】ルート登録に必要な依存（server.ts から注入される）。
// - workspaceRegistry: 登録済みワークスペースとそのランタイムを管理するレジストリ
// - mutate: 変更系ルート用の認可ゲート（auth.ts の createMutationGate() が作るファクトリ）。
//   `strict: true` で運用者権限を強制する。ここでは非 strict の mutate() を使う
// - safeBody: req.body をオブジェクトとして安全に取り出すヘルパー
// - sendBridgeError: 例外を HTTP エラー応答へ変換する共通関数（server/error-response.ts）
interface RegisterWorkspaceRuntimeRoutesDeps {
  workspaceRegistry: WorkspaceRegistry;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  sendBridgeError: SendBridgeError;
}

// 【補足】リクエストから対象ランタイムを決める関数の型。解決できなければ自分でエラー応答を
// 書いたうえで null を返す（呼び出し側は null なら何もせず return する）。
// `/workspace`（primary 固定）と `/workspaces/:workspace`（パラメーター指定）で実装を差し替えるために使う。
type ResolveRuntime = (req: Request, res: Response) => WorkspaceRuntime | null;

// 【補足】ランタイムのブリッジがライフサイクル管理に対応していればコーディネーター
// （WorkspaceRuntimeCoordinator、ランタイムごとに遅延生成してキャッシュ）を返し、
// 非対応なら 501 Not Implemented を返して null を返す。
function requireRuntimeCoordinator(runtime: WorkspaceRuntime, res: Response) {
  const coordinator = getWorkspaceRuntimeCoordinatorIfSupported(runtime);
  if (coordinator) return coordinator;
  res.status(501).json({
    error: 'Workspace runtime lifecycle is not supported',
    code: 'workspace_runtime_not_supported',
  });
  return null;
}

function registerFor(
  app: Application,
  base: string,
  resolveRuntime: ResolveRuntime,
  deps: Pick<
    RegisterWorkspaceRuntimeRoutesDeps,
    'mutate' | 'safeBody' | 'sendBridgeError'
  >,
): void {
  const { mutate, safeBody, sendBridgeError } = deps;

  // 【補足】ensure: ランタイムを起動済み・Skills/MCP 準備済みの状態にする。
  // 1. 対象ランタイム解決 → 2. コーディネーター取得 → 3. body にパラメーターがあれば 400
  //    （将来の拡張で意味が変わらないよう、未知の入力は受け付けない設計【推測】）
  // 4. coordinator.ensure() を await し、最終ステータスを 200 で返す。
  //    引数なし ensure() は既定タイムアウト 60 秒で keep-alive の予熱（preheat）を必ず行う。
  //    失敗（起動中・容量超過・初期化失敗など）は sendBridgeError がエラーコードに変換する。

  app.post(`${base}/runtime/ensure`, mutate(), async (req, res) => {
    const runtime = resolveRuntime(req, res);
    if (!runtime) return;
    const coordinator = requireRuntimeCoordinator(runtime, res);
    if (!coordinator) return;
    const route = `POST ${base}/runtime/ensure`;
    if (Object.keys(safeBody(req)).length > 0) {
      res.status(400).json({
        error: 'Workspace runtime ensure does not accept parameters',
        code: 'workspace_runtime_ensure_takes_no_parameters',
      });
      return;
    }
    try {
      res.status(200).json(await coordinator.ensure());
    } catch (error) {
      sendBridgeError(res, error, { route });
    }
  });

  // 【補足】status: 副作用なしで現在の状態スナップショットを返す（ランタイムの起動はしない）。
  app.get(`${base}/runtime/status`, (req, res) => {
    const runtime = resolveRuntime(req, res);
    if (!runtime) return;
    const coordinator = requireRuntimeCoordinator(runtime, res);
    if (!coordinator) return;
    res.status(200).json(coordinator.status());
  });
}

// 【補足】単数形 `/workspace/runtime/*`（primary ワークスペース固定）を登録する。
// primary のエントリが active でなければ 503（Retry-After: 1、code: workspace_runtime_unavailable）を返し、
// 信頼されていない（untrusted）ワークスペースなら 403 を返す。
export function registerWorkspaceRuntimeRoutes(
  app: Application,
  deps: RegisterWorkspaceRuntimeRoutesDeps,
): void {
  registerFor(
    app,
    '/workspace',
    (_req, res) => {
      const entry = deps.workspaceRegistry.primaryEntry;
      const runtime =
        entry.state === 'active' ? entry.current?.runtime : undefined;
      if (!runtime) {
        sendWorkspaceRuntimeUnavailable(res, entry);
        return null;
      }
      return requireTrustedWorkspaceRuntime(runtime, res) ? runtime : null;
    },
    deps,
  );
}

// 【補足】複数ワークスペース対応の `/workspaces/:workspace/runtime/*` を登録する。
// `:workspace` パラメーター（ID やパスのセレクター）からランタイムを解決する以外は単数形と同じ。
// deps の型は `Pick<...> & {...}`（必要なプロパティだけを抜き出した型と交差型）で、
// Java のインターフェースを部分的に切り出して合成するイメージ。
export function registerWorkspaceQualifiedRuntimeRoutes(
  app: Application,
  deps: Pick<
    RegisterWorkspaceRuntimeRoutesDeps,
    'mutate' | 'safeBody' | 'sendBridgeError'
  > & { workspaceRegistry: WorkspaceRegistry },
): void {
  registerFor(
    app,
    '/workspaces/:workspace',
    (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime) return null;
      return requireTrustedWorkspaceRuntime(runtime, res) ? runtime : null;
    },
    deps,
  );
}
