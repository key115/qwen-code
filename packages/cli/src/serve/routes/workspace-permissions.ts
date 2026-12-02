/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// qwen serve デーモンの「権限ルール（permission rules）」API を登録する。
// 権限ルールは settings.json の `permissions.allow` / `permissions.ask` / `permissions.deny` に
// 文字列配列で保存され、ツール実行時に自動許可・確認・拒否のどれにするかを決める。
// - GET  /workspace/permissions, /workspaces/:workspace/permissions
//     … user / workspace 各スコープのルールと、マージ後（merged）のルール、信頼状態を返す
// - POST 同パス … body: { scope, ruleType: 'allow'|'ask'|'deny', rules: [...] } でそのルール種別を丸ごと置き換える
//   （複数形ルートは workspace スコープのみ。ユーザー全体設定を特定ワークスペース経由で変えさせないため）
// 書き込みは DaemonWorkspaceService.setWorkspacePermissionRules() 経由で ACP 子プロセス（稼働中セッション）
// に依頼し、実行中の権限状態にも即座に反映させる。整形・検証は config/permission-settings.ts。
// 呼び出し元: packages/cli/src/serve/server.ts の registerWorkspacePermissionsRoutes() /
// registerWorkspaceQualifiedPermissionsRoutes()。

import type { Application, Request, Response } from 'express';
import {
  buildPermissionSettings,
  isPermissionRuleType,
  normalizePermissionRules,
  PermissionRulesValidationError,
  readPermissionRuleSet,
  type PermissionSettingsScope,
  type QwenPermissionSettings,
} from '../../config/permission-settings.js';
import { loadSettings } from '../../config/settings.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import type { DaemonWorkspaceService } from '../workspace-service/types.js';
import { WorkspacePermissionRulesSessionRequiredError } from '../workspace-service/types.js';
import { parseAndValidateWorkspaceClientId } from '../server/request-helpers.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
  sendGenerationClosedError,
} from '../workspace-route-runtime.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';

// 【補足】単数形ルート用の依存（server.ts から注入）。
// - boundWorkspace: primary ワークスペースのパス
// - isWorkspaceTrusted: 信頼状態を返す関数（未指定なら undefined 扱い）
// - captureGenerationAssertion: 現在のワークスペース世代を捕捉し、「世代がまだ有効か」を検査する関数を返す。
//   ワークスペースが差し替わった後に古い世代のリクエストで設定を書き換えないための仕組み
// - mutate: 変更系ゲート（strict で運用者権限必須）。型の `import('express').RequestHandler` は
//   インライン import 型で、ファイル先頭で import しなくても型だけ参照できる書き方
// - workspace: ワークスペースサービス（ACP 子プロセスへの設定変更依頼を担う）
// - parseAndValidateClientId: リクエストヘッダーのクライアント ID を検証（null は 400 応答済み）
export interface WorkspacePermissionsRouteDeps {
  boundWorkspace: string;
  isWorkspaceTrusted?: () => boolean;
  captureGenerationAssertion?: () => (() => void) | undefined;
  mutate: (opts?: { strict?: boolean }) => import('express').RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  workspace: DaemonWorkspaceService;
  parseAndValidateClientId: (
    req: Request,
    res: Response,
  ) => string | undefined | null;
}

export function registerWorkspacePermissionsRoutes(
  app: Application,
  deps: WorkspacePermissionsRouteDeps,
): void {
  const {
    boundWorkspace,
    mutate,
    safeBody,
    workspace,
    parseAndValidateClientId,
  } = deps;

  // 【補足】現在の権限ルールを取得する。loadSettings() で設定ファイルを毎回読み直す。
  // 未信頼ワークスペースではワークスペース設定（.qwen/settings.json）を読まない
  // （第三者のリポジトリに置かれた設定で権限を緩められないようにするセキュリティ上の配慮）。
  // skipLoadEnvironment: .env の読み込みなど環境変数への副作用を避ける。
  app.get('/workspace/permissions', (_req: Request, res: Response) => {
    try {
      const assertGenerationOpen =
        deps.captureGenerationAssertion?.() ?? (() => {});
      assertGenerationOpen();
      const workspaceTrusted = deps.isWorkspaceTrusted?.();
      res.status(200).json(
        buildPermissionSettings(
          loadSettings(boundWorkspace, {
            skipLoadEnvironment: true,
            skipWorkspaceSettings: workspaceTrusted === false,
            workspaceTrusted,
          }),
        ),
      );
    } catch (err) {
      if (sendGenerationClosedError(res, err)) return;
      writeStderrLine(
        `qwen serve: GET /workspace/permissions error: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      res.status(500).json({
        error: 'Failed to load permission rules',
        code: 'internal_error',
      });
    }
  });

  app.post(
    '/workspace/permissions',
    mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const assertGenerationOpen =
        deps.captureGenerationAssertion?.() ?? (() => {});
      try {
        assertGenerationOpen();
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        throw err;
      }
      // 【補足】更新処理の流れ:
      // 1. 世代チェック → 2. scope / ruleType の検証（未信頼ワークスペースへの workspace スコープ書き込みは 403）
      // 3. 既存ルールを読み、normalizePermissionRules() で新ルールを正規化・検証
      //    （構文不正なルールは 400。ただし既に保存済みの不正ルールはそのまま残すことを許す）
      // 4. ACP 経由で稼働中セッションに反映し、結果（最新の権限設定）を返す
      const body = safeBody(req);
      const scope = body['scope'];
      const ruleType = body['ruleType'];

      if (scope !== 'user' && scope !== 'workspace') {
        res.status(400).json({
          error: 'scope must be "user" or "workspace"',
          code: 'invalid_scope',
        });
        return;
      }
      const permissionScope: PermissionSettingsScope = scope;
      if (
        permissionScope === 'workspace' &&
        deps.isWorkspaceTrusted?.() === false
      ) {
        res.status(403).json({
          error: 'Workspace is not trusted.',
          code: 'untrusted_workspace',
        });
        return;
      }

      if (!isPermissionRuleType(ruleType)) {
        res.status(400).json({
          error: 'ruleType must be "allow", "ask", or "deny"',
          code: 'invalid_rule_type',
        });
        return;
      }

      let rules: string[];
      try {
        const workspaceTrusted = deps.isWorkspaceTrusted?.();
        const settings = loadSettings(boundWorkspace, {
          skipLoadEnvironment: true,
          skipWorkspaceSettings: workspaceTrusted === false,
          workspaceTrusted,
        });
        const scopeSettings =
          permissionScope === 'workspace'
            ? settings.workspace.settings
            : settings.user.settings;
        const existingRules = readPermissionRuleSet(scopeSettings)[ruleType];
        rules = normalizePermissionRules(body['rules'], { existingRules });
      } catch (err) {
        if (err instanceof PermissionRulesValidationError) {
          res.status(400).json({
            error: err.message,
            code: err.code,
          });
          return;
        }
        throw err;
      }

      // 【補足】clientId は「どのクライアントが変更したか」をイベント通知に載せるための ID（任意）。
      const clientId = parseAndValidateClientId(req, res);
      if (clientId === null) return;

      const key = `permissions.${ruleType}`;
      let liveResponse: QwenPermissionSettings;
      try {
        liveResponse = await workspace.setWorkspacePermissionRules(
          {
            route: 'POST /workspace/permissions',
            workspaceCwd: boundWorkspace,
            ...(clientId ? { originatorClientId: clientId } : {}),
          },
          { scope: permissionScope, ruleType, rules },
        );
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        // 【補足】反映先の稼働中 ACP セッションが無い場合は 409（Conflict）。
        if (err instanceof WorkspacePermissionRulesSessionRequiredError) {
          res.status(409).json({
            error:
              'A live ACP session is required to update active permission rules.',
            code: 'permission_session_required',
          });
          return;
        }

        writeStderrLine(
          `qwen serve: POST /workspace/permissions ACP error (key=${key}, scope=${permissionScope}, workspace=${boundWorkspace}): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        res.status(500).json({
          error: 'Failed to update permission rules',
          code: 'permission_update_failed',
        });
        return;
      }

      res.status(200).json(liveResponse);
    },
  );
}

// 【補足】複数ワークスペース対応版 `/workspaces/:workspace/permissions`。
// ランタイムを `:workspace` から解決し、未信頼なら 403。信頼済みが確定しているので
// loadSettings() には workspaceTrusted: true を渡す。clientId はそのランタイムのブリッジで検証する。
export function registerWorkspaceQualifiedPermissionsRoutes(
  app: Application,
  deps: Pick<WorkspacePermissionsRouteDeps, 'mutate' | 'safeBody'> & {
    workspaceRegistry: WorkspaceRegistry;
  },
): void {
  app.get('/workspaces/:workspace/permissions', (req, res) => {
    const runtime = resolveWorkspaceRuntimeFromParam(
      deps.workspaceRegistry,
      req,
      res,
    );
    if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
    try {
      res
        .status(200)
        .json(
          buildPermissionSettings(
            loadSettings(runtime.workspaceCwd, { workspaceTrusted: true }),
          ),
        );
    } catch (err) {
      writeStderrLine(
        `qwen serve: GET /workspaces/:workspace/permissions error: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      res.status(500).json({
        error: 'Failed to load permission rules',
        code: 'internal_error',
      });
    }
  });

  app.post(
    '/workspaces/:workspace/permissions',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      const body = deps.safeBody(req);
      const scope = body['scope'];
      const ruleType = body['ruleType'];

      if (scope !== 'workspace') {
        res.status(400).json({
          error:
            'workspace-qualified permissions routes only support "workspace" scope',
          code: 'global_scope_not_supported_for_workspace_route',
        });
        return;
      }
      const permissionScope: PermissionSettingsScope = 'workspace';

      if (!isPermissionRuleType(ruleType)) {
        res.status(400).json({
          error: 'ruleType must be "allow", "ask", or "deny"',
          code: 'invalid_rule_type',
        });
        return;
      }

      let rules: string[];
      try {
        const settings = loadSettings(runtime.workspaceCwd, {
          workspaceTrusted: true,
        });
        const existingRules = readPermissionRuleSet(
          settings.workspace.settings,
        )[ruleType];
        rules = normalizePermissionRules(body['rules'], { existingRules });
      } catch (err) {
        if (err instanceof PermissionRulesValidationError) {
          res.status(400).json({
            error: err.message,
            code: err.code,
          });
          return;
        }
        throw err;
      }

      const clientId = parseAndValidateWorkspaceClientId(
        req,
        res,
        runtime.bridge,
      );
      if (clientId === null) return;

      try {
        const liveResponse =
          await runtime.workspaceService.setWorkspacePermissionRules(
            {
              route: 'POST /workspaces/:workspace/permissions',
              workspaceCwd: runtime.workspaceCwd,
              ...(clientId ? { originatorClientId: clientId } : {}),
            },
            { scope: permissionScope, ruleType, rules },
          );
        res.status(200).json(liveResponse);
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        if (err instanceof WorkspacePermissionRulesSessionRequiredError) {
          res.status(409).json({
            error:
              'A live ACP session is required to update active permission rules.',
            code: 'permission_session_required',
          });
          return;
        }
        writeStderrLine(
          `qwen serve: POST /workspaces/:workspace/permissions ACP error (ruleType=${ruleType}, workspace=${runtime.workspaceCwd}): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        res.status(500).json({
          error: 'Failed to update permission rules',
          code: 'permission_update_failed',
        });
      }
    },
  );
}
