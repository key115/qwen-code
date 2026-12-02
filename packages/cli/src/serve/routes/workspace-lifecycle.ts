/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import type { SendBridgeError } from '../server/error-response.js';
import {
  createBuildWorkspaceCtx,
  parseAndValidateWorkspaceClientId,
} from '../server/request-helpers.js';
import type { DaemonWorkspaceService } from '../workspace-service/index.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
  sendUntrustedWorkspaceResponse,
} from '../workspace-route-runtime.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';

// 【補足】このファイルの役割: ワークスペースの「ライフサイクル」系ルート（初期化・設定再読み込み）を登録する。
// - `POST /workspace/init` / `POST /workspaces/:workspace/init`
//     ワークスペースルートにコンテキストファイル（既定は QWEN.md）を空ファイルとして作成する。
//     既に内容がある場合は競合エラー、force=true なら内容を 0 バイトに切り詰める（テンプレート本文は書かない）。
// - `POST /workspace/reload` / `POST /workspaces/:workspace/reload`
//     デーモン側の環境変数（.env / settings.env）を読み直し、ACP 子プロセスに workspaceReload を送って
//     子側の設定・セッションを更新させる（設定全体の再読み込み）。
// - `POST /workspaces/:workspace/models/reload`
//     モデルプロバイダーの登録情報と起動環境だけを再読み込みする。
// 実処理は ../workspace-service/index.ts の DaemonWorkspaceService（initWorkspace / reload /
// reloadModelProviders）。呼び出し元: packages/cli/src/serve/server.ts。
// すべて状態を変更するので mutate({ strict: true })（厳格な認可ゲート）を通す。

// 【補足】プライマリ用ルート登録の依存一覧。
// - workspace: プライマリワークスペースのサービス
// - invalidateServeFeaturesCache: reload 後に「サーバー機能一覧」のキャッシュを破棄する（server.ts 側）
// - parseAndValidateClientId: リクエストのクライアント ID を検証。null なら応答済み（400 等）、
//   undefined なら未指定。どのクライアントが操作したかをイベントの発信元として記録するのに使う【推測】
interface RegisterWorkspaceLifecycleRoutesDeps {
  boundWorkspace: string;
  workspace: DaemonWorkspaceService;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  sendBridgeError: SendBridgeError;
  invalidateServeFeaturesCache: () => void;
  parseAndValidateClientId: (
    req: Request,
    res: Response,
  ) => string | undefined | null;
  isWorkspaceTrusted?: () => boolean;
  captureGenerationAssertion?: () => (() => void) | undefined;
}

export function registerWorkspaceLifecycleRoutes(
  app: Application,
  deps: RegisterWorkspaceLifecycleRoutesDeps,
): void {
  const {
    boundWorkspace,
    workspace,
    mutate,
    safeBody,
    sendBridgeError,
    invalidateServeFeaturesCache,
    parseAndValidateClientId,
  } = deps;
  // 【補足】ルート名とクライアント ID から WorkspaceRequestContext（操作元・ルート・cwd）を作る関数。
  // サービス層はこのコンテキストを使ってイベント通知の発信元などを判断する。
  const buildWorkspaceCtx = createBuildWorkspaceCtx(boundWorkspace);

  app.post('/workspace/init', mutate({ strict: true }), async (req, res) => {
    const assertGenerationOpen = deps.captureGenerationAssertion?.();
    try {
      assertGenerationOpen?.();
    } catch (err) {
      sendBridgeError(res, err, { route: 'POST /workspace/init' });
      return;
    }
    if (deps.isWorkspaceTrusted?.() === false) {
      sendUntrustedWorkspaceResponse(res);
      return;
    }
    const body = safeBody(req);
    const force = body['force'];
    if (force !== undefined && typeof force !== 'boolean') {
      res.status(400).json({
        error: '`force` must be a boolean when provided',
        code: 'invalid_force_flag',
      });
      return;
    }
    const clientId = parseAndValidateClientId(req, res);
    if (clientId === null) return;
    try {
      assertGenerationOpen?.();
      const ctx = buildWorkspaceCtx('POST /workspace/init', clientId);
      const result = await workspace.initWorkspace(ctx, {
        force: force === true,
      });
      res.status(200).json(result);
    } catch (err) {
      sendBridgeError(res, err, { route: 'POST /workspace/init' });
    }
  });

  // 【補足】reload では、まずフォルダ信頼（trust）状態の再照合を非同期で依頼する（待たない）。
  // requestTrustReconcile は run-qwen-serve.ts が app.locals に設定する関数で、存在しない構成もあるので
  // `?.()` で呼ぶ。失敗は信頼ポリシー監視側が別途報告するので、ここでは握りつぶす。
  // 再読み込み後は serve features キャッシュを無効化し、次回の機能一覧取得で新しい設定が反映されるようにする。
  app.post('/workspace/reload', mutate({ strict: true }), async (req, res) => {
    void (req.app.locals as { requestTrustReconcile?: () => Promise<void> })
      .requestTrustReconcile?.()
      .catch(() => {
        // The policy monitor reports reconciliation failures separately.
        // 再照合の失敗はポリシー監視（policy monitor）が別途報告する。
      });
    const clientId = parseAndValidateClientId(req, res);
    if (clientId === null) return;
    try {
      const ctx = buildWorkspaceCtx('POST /workspace/reload', clientId);
      const result = await workspace.reload(ctx);
      invalidateServeFeaturesCache();
      res.status(200).json(result);
    } catch (err) {
      sendBridgeError(res, err, { route: 'POST /workspace/reload' });
    }
  });
}

// 【補足】`/workspaces/:workspace/...` 版の登録。deps の型は `Pick<型, キー...>` で既存インターフェースから
// 必要なプロパティだけを抜き出し、`&`（交差型）で workspaceRegistry を追加している。
// Java でいえば、既存インターフェースの一部メソッドだけを持つ新しい型をその場で合成するイメージ。
// 各ルートは URL の :workspace からランタイムを解決し、信頼済みかを確認してから、そのランタイムの
// workspaceService に処理を委譲する。
export function registerWorkspaceQualifiedLifecycleRoutes(
  app: Application,
  deps: Pick<
    RegisterWorkspaceLifecycleRoutesDeps,
    'mutate' | 'safeBody' | 'sendBridgeError' | 'invalidateServeFeaturesCache'
  > & {
    workspaceRegistry: WorkspaceRegistry;
  },
): void {
  app.post(
    '/workspaces/:workspace/init',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      const body = deps.safeBody(req);
      const force = body['force'];
      if (force !== undefined && typeof force !== 'boolean') {
        res.status(400).json({
          error: '`force` must be a boolean when provided',
          code: 'invalid_force_flag',
        });
        return;
      }
      const clientId = parseAndValidateWorkspaceClientId(
        req,
        res,
        runtime.bridge,
      );
      if (clientId === null) return;
      const route = 'POST /workspaces/:workspace/init';
      try {
        const ctx = createBuildWorkspaceCtx(runtime.workspaceCwd)(
          route,
          clientId,
        );
        const result = await runtime.workspaceService.initWorkspace(ctx, {
          force: force === true,
        });
        res.status(200).json(result);
      } catch (err) {
        deps.sendBridgeError(res, err, { route });
      }
    },
  );

  app.post(
    '/workspaces/:workspace/models/reload',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      const clientId = parseAndValidateWorkspaceClientId(
        req,
        res,
        runtime.bridge,
      );
      if (clientId === null) return;
      const route = 'POST /workspaces/:workspace/models/reload';
      try {
        runtime.generationGuard?.assertOpen();
        const ctx = createBuildWorkspaceCtx(runtime.workspaceCwd)(
          route,
          clientId,
        );
        const result = await runtime.workspaceService.reloadModelProviders(ctx);
        runtime.generationGuard?.assertOpen();
        res.status(200).json(result);
      } catch (err) {
        deps.sendBridgeError(res, err, { route });
      }
    },
  );

  app.post(
    '/workspaces/:workspace/reload',
    deps.mutate({ strict: true }),
    async (req, res) => {
      void (req.app.locals as { requestTrustReconcile?: () => Promise<void> })
        .requestTrustReconcile?.()
        .catch(() => {
          // The policy monitor reports reconciliation failures separately.
          // 再照合の失敗はポリシー監視（policy monitor）が別途報告する。
        });
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      const clientId = parseAndValidateWorkspaceClientId(
        req,
        res,
        runtime.bridge,
      );
      if (clientId === null) return;
      const route = 'POST /workspaces/:workspace/reload';
      try {
        const ctx = createBuildWorkspaceCtx(runtime.workspaceCwd)(
          route,
          clientId,
        );
        const result = await runtime.workspaceService.reload(ctx);
        deps.invalidateServeFeaturesCache();
        res.status(200).json(result);
      } catch (err) {
        deps.sendBridgeError(res, err, { route });
      }
    },
  );
}
