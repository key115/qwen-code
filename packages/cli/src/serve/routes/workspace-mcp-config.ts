/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// qwen serve デーモンで、settings.json に永続化される MCP サーバー定義（`mcpServers`）と
// 除外リスト（`mcp.excluded`）を HTTP 経由で参照・追加/更新・削除・有効化/無効化するルートを登録する。
// - `/workspace/config/mcp/...` → ユーザースコープ（~/.qwen/settings.json）を編集。
// - `/workspaces/:workspace/config/mcp/...` → 指定ワークスペースのスコープ（<ws>/.qwen/settings.json）を編集。
// 書き込み後は WorkspaceRuntimeCoordinator（workspace-runtime-coordinator.ts）に MCP 再調整
// （reconcile）を依頼し、settings_changed イベントをクライアントへ配信する。
// 呼び出し元: packages/cli/src/serve/server.ts の registerWorkspaceMcpConfigRoutes(app, {...})。
// 実行中ランタイムだけを操作する（設定ファイルを書かない）ルートは workspace-mcp-control.ts 側。
import { matchesAnyServerPattern } from '@qwen-code/qwen-code-core';
import type { Application, Request, RequestHandler, Response } from 'express';
import { redactMcpServersSetting } from '../../config/mcp-server-secrets.js';
import { loadSettings, SettingScope } from '../../config/settings.js';
import {
  getSettingDefinition,
  validateSettingValue,
} from '../../config/settingsUtils.js';
import type { SendBridgeError } from '../server/error-response.js';
import { validateMcpRuntimeServerName } from '../server/request-helpers.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceEntryFromParam,
  resolveWorkspaceRuntimeFromParam,
} from '../workspace-route-runtime.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { getWorkspaceRuntimeCoordinator } from '../workspace-runtime-coordinator.js';
import {
  prepareSettingWrite,
  withMcpServerMutationLock,
} from './workspace-settings.js';

// 【補足】server.ts から注入される依存。
// - persistSetting: 設定値を指定スコープの settings.json に書き込む。assertGenerationOpen を渡すと
//   書き込み直前にランタイム世代が閉じていないか確認できる。
// - invalidateServeFeaturesCache: /features 等で返す機能情報キャッシュを無効化する。
// - broadcastSettingsChanged: 全ワークスペースへ settings_changed イベントを配信する（server.ts 内で定義）。
interface McpConfigRoutesDeps {
  workspaceRegistry: WorkspaceRegistry;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  persistSetting: (
    workspace: string,
    scope: SettingScope,
    key: string,
    value: unknown,
    assertGenerationOpen?: () => void,
  ) => Promise<void>;
  sendBridgeError: SendBridgeError;
  invalidateServeFeaturesCache: () => void;
  broadcastSettingsChanged: (
    key: string,
    value: unknown,
    scope: string,
    clientId: string | undefined,
  ) => void;
}

// 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実体は単なる文字列で
// 'user' か 'workspace' 以外の値はコンパイルエラーになる。
type McpConfigScope = 'user' | 'workspace';

// 【補足】操作対象。workspaceCwd は設定ファイル読み書きの基準ディレクトリ。
// runtime は書き込み系ルートで解決されたアクティブなランタイム（ユーザースコープや読み取りでは無い）。
interface McpConfigTarget {
  workspaceCwd: string;
  runtime?: WorkspaceRuntime;
}

// 【補足】値がプレーンオブジェクトなら秘密情報（env のトークン、ヘッダーの認証値など）を
// マスク（redact）したコピーを返し、そうでなければ空オブジェクトを返す。
// API 応答にシークレットを含めないためのセキュリティ処理。
function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (redactMcpServersSetting(value) as Record<string, unknown>)
    : {};
}

// 【補足】GET .../config/mcp/servers の応答本体を組み立てる。
// effective=全スコープをマージした実効値、user / workspace=各スコープの生の定義（いずれも redact 済み）。
// `1 as const` で v の型をリテラル 1 に固定し、応答スキーマのバージョンを表す。
function buildMcpConfigStatus(workspaceCwd: string) {
  const settings = loadSettings(workspaceCwd, {
    skipLoadEnvironment: true,
  });
  const effective = asRecord(settings.merged.mcpServers);
  const user = asRecord(settings.user.settings.mcpServers);
  const workspace = asRecord(settings.workspace.settings.mcpServers);
  return {
    v: 1 as const,
    effective,
    user,
    workspace,
  };
}

// 【補足】設定変更の影響を受けるランタイム一覧を返す。
// ユーザースコープの変更は全ワークスペースに効くため、管理下の信頼済みランタイムすべてが対象。
// ワークスペーススコープなら対象ランタイム 1 つのみ（未解決なら空）。
function affectedRuntimes(
  registry: WorkspaceRegistry,
  target: McpConfigTarget,
  scope: McpConfigScope,
): readonly WorkspaceRuntime[] {
  return scope === 'user'
    ? registry.listManaged().filter((runtime) => runtime.trusted)
    : target.runtime
      ? [target.runtime]
      : [];
}

// 【補足】各ランタイムに MCP 設定の再調整（再読み込み・再接続）を非同期で予約する。
// 1 つでも即時に再調整を開始したら 'reconciling'、すべて後回し（ランタイム停止中など）なら
// 'deferred' を返す。この値は応答の `activation` としてクライアントに返される。
function scheduleMcpConfiguration(
  runtimes: readonly WorkspaceRuntime[],
): 'deferred' | 'reconciling' {
  let reconciling = false;
  for (const runtime of runtimes) {
    try {
      if (
        getWorkspaceRuntimeCoordinator(runtime).reconcileMcpConfiguration() ===
        'reconciling'
      ) {
        reconciling = true;
      }
    } catch {
      // Durable configuration is already committed.
      // 永続化された設定はすでに確定（コミット）済みなので、ここでの失敗は無視する。
    }
  }
  return reconciling ? 'reconciling' : 'deferred';
}

// 【補足】ランタイムがある場合は coordinator.runManagementOperation() 経由で実行し、
// 「管理操作中」としてカウントさせる（ドレイン中なら受付拒否、終了処理は操作完了を待つ）。
// ランタイムが無い（ユーザースコープ）場合はそのまま実行する。<T> はジェネリクス（Java と同様）。
function runManagementOperation<T>(
  target: McpConfigTarget,
  operation: () => Promise<T>,
): Promise<T> {
  return target.runtime
    ? getWorkspaceRuntimeCoordinator(target.runtime).runManagementOperation(
        operation,
      )
    : operation();
}

// 【補足】1 つのベースパス（base）とスコープについて、以下 4 種類のルートを登録する共通関数。
//   GET    {base}/config/mcp/servers           … 定義一覧の取得
//   PUT    {base}/config/mcp/servers/:name     … 定義の追加/更新（body: { scope, config }）
//   DELETE {base}/config/mcp/servers/:name     … 定義の削除（query: ?scope=）
//   POST   {base}/config/mcp/:server/enable|disable … mcp.excluded の編集
// resolveReadTarget / resolveMutationTarget は対象解決の戦略（読み取りと書き込みで信頼要件が異なる）。
function registerFor(
  app: Application,
  base: string,
  scope: McpConfigScope,
  resolveReadTarget: (req: Request, res: Response) => McpConfigTarget | null,
  resolveMutationTarget: (
    req: Request,
    res: Response,
  ) => McpConfigTarget | null,
  deps: McpConfigRoutesDeps,
): void {
  const settingScope =
    scope === 'user' ? SettingScope.User : SettingScope.Workspace;

  app.get(`${base}/config/mcp/servers`, (req, res) => {
    const target = resolveReadTarget(req, res);
    if (!target) return;
    try {
      res.status(200).json(buildMcpConfigStatus(target.workspaceCwd));
    } catch (error) {
      deps.sendBridgeError(res, error, {
        route: `GET ${base}/config/mcp/servers`,
      });
    }
  });

  app.put(
    `${base}/config/mcp/servers/:name`,
    deps.mutate({ strict: true }),
    async (req, res) => {
      const target = resolveMutationTarget(req, res);
      if (!target) return;
      const name = req.params['name'];
      if (!validateMcpRuntimeServerName(name, res)) return;
      const body = deps.safeBody(req);
      if (body['scope'] !== scope) {
        res.status(400).json({
          error: `scope must be ${scope}`,
          code: 'invalid_scope',
        });
        return;
      }
      const config = body['config'];
      if (!config || typeof config !== 'object' || Array.isArray(config)) {
        res.status(400).json({
          error: 'config is required and must be an object',
          code: 'invalid_mcp_server_config',
        });
        return;
      }
      // 【補足】書き込みの流れ:
      // 1. withMcpServerMutationLock で「ワークスペース×スコープ」単位に直列化（同時編集による上書き防止）。
      // 2. prepareSettingWrite で既存定義に今回の 1 件をマージし、redact された値を元の秘密値に復元した
      //    persistedValue（保存用）と、再度 redact した publicValue（応答・配信用）を作る。
      // 3. settings スキーマで検証し、NG なら code 付きエラーを投げて下の catch で 400 にする。
      // 4. persistSetting で保存し、影響ランタイムに再調整を予約、最後に settings_changed を配信する。
      try {
        const result = await runManagementOperation(target, async () => {
          let publicValue: unknown;
          await withMcpServerMutationLock(
            target.workspaceCwd,
            settingScope,
            async () => {
              const prepared = prepareSettingWrite(
                target.workspaceCwd,
                settingScope,
                'mcpServers',
                config,
                { operation: 'set', name },
              );
              const definition = getSettingDefinition('mcpServers');
              const validationError = definition
                ? validateSettingValue(definition, prepared.persistedValue)
                : undefined;
              if (validationError) {
                const error = new Error(validationError) as Error & {
                  code?: string;
                };
                error.code = 'invalid_mcp_server_config';
                throw error;
              }
              await deps.persistSetting(
                target.workspaceCwd,
                settingScope,
                'mcpServers',
                prepared.persistedValue,
                target.runtime?.generationGuard?.assertOpen,
              );
              publicValue = prepared.publicValue;
            },
          );
          const servers = asRecord(publicValue);
          return {
            config: servers[name],
            publicValue,
            activation: scheduleMcpConfiguration(
              affectedRuntimes(deps.workspaceRegistry, target, scope),
            ),
          };
        });
        publishConfiguration(
          target,
          scope,
          'mcpServers',
          result.publicValue,
          deps,
        );
        res.status(200).json({
          name,
          scope,
          config: result.config,
          activation: result.activation,
        });
      } catch (error) {
        if (
          error instanceof Error &&
          (error as Error & { code?: string }).code ===
            'invalid_mcp_server_config'
        ) {
          res.status(400).json({
            error: error.message,
            code: 'invalid_mcp_server_config',
          });
          return;
        }
        deps.sendBridgeError(res, error, {
          route: `PUT ${base}/config/mcp/servers/:name`,
        });
      }
    },
  );

  app.delete(
    `${base}/config/mcp/servers/:name`,
    deps.mutate({ strict: true }),
    async (req, res) => {
      const target = resolveMutationTarget(req, res);
      if (!target) return;
      const name = req.params['name'];
      if (!validateMcpRuntimeServerName(name, res)) return;
      if (req.query['scope'] !== scope) {
        res.status(400).json({
          error: `scope must be ${scope}`,
          code: 'invalid_scope',
        });
        return;
      }
      try {
        const result = await runManagementOperation(target, async () => {
          let publicValue: unknown;
          await withMcpServerMutationLock(
            target.workspaceCwd,
            settingScope,
            async () => {
              const prepared = prepareSettingWrite(
                target.workspaceCwd,
                settingScope,
                'mcpServers',
                {},
                { operation: 'remove', name },
              );
              await deps.persistSetting(
                target.workspaceCwd,
                settingScope,
                'mcpServers',
                prepared.persistedValue,
                target.runtime?.generationGuard?.assertOpen,
              );
              publicValue = prepared.publicValue;
            },
          );
          return {
            publicValue,
            activation: scheduleMcpConfiguration(
              affectedRuntimes(deps.workspaceRegistry, target, scope),
            ),
          };
        });
        publishConfiguration(
          target,
          scope,
          'mcpServers',
          result.publicValue,
          deps,
        );
        res.status(200).json({ name, scope, activation: result.activation });
      } catch (error) {
        deps.sendBridgeError(res, error, {
          route: `DELETE ${base}/config/mcp/servers/:name`,
        });
      }
    },
  );

  // 【補足】enable/disable は mcpServers 定義を消さず、除外リスト `mcp.excluded` を編集して切り替える。
  // enable 時、SystemDefaults / System / User スコープ（ワークスペーススコープの操作なら Workspace も）の
  // 除外パターン（matchesAnyServerPattern で判定）にマッチしてしまう場合は、
  // このスコープのリストから名前を外しても有効にならないため 409 Conflict を返す。
  // ただし同じスコープに名前そのものが書かれている場合は今回削除するのでブロック要因から除く。
  for (const action of ['enable', 'disable'] as const) {
    app.post(
      `${base}/config/mcp/:server/${action}`,
      deps.mutate({ strict: true }),
      async (req, res) => {
        const target = resolveMutationTarget(req, res);
        if (!target) return;
        const serverName = req.params['server'];
        if (!validateMcpRuntimeServerName(serverName, res)) return;
        try {
          const result = await runManagementOperation(target, async () => {
            let changed = false;
            let next: string[] = [];
            let blocking: string[] = [];
            await withMcpServerMutationLock(
              target.workspaceCwd,
              settingScope,
              async () => {
                const settings = loadSettings(target.workspaceCwd, {
                  skipLoadEnvironment: true,
                });
                const existing =
                  settings.forScope(settingScope).settings.mcp?.excluded ?? [];
                if (action === 'enable') {
                  const blockingScopes = [
                    SettingScope.SystemDefaults,
                    SettingScope.System,
                    SettingScope.User,
                    ...(settingScope === SettingScope.Workspace
                      ? [SettingScope.Workspace]
                      : []),
                  ];
                  blocking = blockingScopes.flatMap((candidateScope) =>
                    (
                      settings.forScope(candidateScope).settings.mcp
                        ?.excluded ?? []
                    ).filter(
                      (pattern) =>
                        matchesAnyServerPattern(serverName, [pattern]) &&
                        (candidateScope !== settingScope ||
                          pattern !== serverName),
                    ),
                  );
                  if (blocking.length > 0) return;
                }
                next =
                  action === 'enable'
                    ? existing.filter((pattern) => pattern !== serverName)
                    : existing.includes(serverName)
                      ? existing
                      : [...existing, serverName];
                changed = next.length !== existing.length;
                if (changed) {
                  await deps.persistSetting(
                    target.workspaceCwd,
                    settingScope,
                    'mcp.excluded',
                    next,
                    target.runtime?.generationGuard?.assertOpen,
                  );
                }
              },
            );
            // 【補足】ロック内では return するだけにして、応答送信はロック解放後に行う。
            // null を返すことで外側の `if (!result) return;` が後続処理を打ち切る。
            if (blocking.length > 0) {
              res.status(409).json({
                error: `MCP server is excluded by pattern: ${blocking.join(', ')}`,
                code: 'mcp_excluded_by_pattern',
                patterns: blocking,
              });
              return null;
            }
            return {
              changed,
              value: next,
              activation: changed
                ? scheduleMcpConfiguration(
                    affectedRuntimes(deps.workspaceRegistry, target, scope),
                  )
                : ('applied' as const),
            };
          });
          if (!result) return;
          if (result.changed) {
            publishConfiguration(
              target,
              scope,
              'mcp.excluded',
              result.value,
              deps,
            );
          }
          res.status(200).json({
            serverName,
            action,
            ok: true,
            changed: result.changed,
            activation: result.activation,
          });
        } catch (error) {
          deps.sendBridgeError(res, error, {
            route: `POST ${base}/config/mcp/:server/${action}`,
          });
        }
      },
    );
  }
}

// 【補足】設定変更後の通知処理。機能キャッシュを無効化し、settings_changed イベントを配信する。
// ユーザースコープ: broadcastSettingsChanged に加え、対象以外の管理下ランタイムにも個別に配信する。
// ワークスペーススコープ: 対象ランタイムにのみ配信する。
// 通知の失敗は無視する（設定ファイルへの書き込みは既に完了しているため、応答を失敗にしない）。
function publishConfiguration(
  target: McpConfigTarget,
  scope: McpConfigScope,
  key: string,
  value: unknown,
  deps: McpConfigRoutesDeps,
): void {
  deps.invalidateServeFeaturesCache();
  if (scope === 'user') {
    try {
      deps.broadcastSettingsChanged(key, value, scope, undefined);
    } catch {
      // Durable configuration is already committed.
      // 永続化された設定はすでに確定済みなので、配信失敗は無視する。
    }
    for (const candidate of deps.workspaceRegistry.listManaged()) {
      if (candidate.workspaceCwd === target.workspaceCwd) continue;
      try {
        candidate.bridge.publishWorkspaceEvent({
          type: 'settings_changed',
          data: { key, value, scope },
        });
      } catch {
        // Durable configuration is already committed.
        // 永続化された設定はすでに確定済みなので、配信失敗は無視する。
      }
    }
    return;
  }
  try {
    target.runtime?.bridge.publishWorkspaceEvent({
      type: 'settings_changed',
      data: { key, value, scope },
    });
  } catch {
    // Durable configuration is already committed.
    // 永続化された設定はすでに確定済みなので、配信失敗は無視する。
  }
}

// 【補足】公開エントリポイント。2 系統のルートを登録する。
// - 単数形 '/workspace' → 'user' スコープ。対象はプライマリエントリの cwd（ランタイム無し）。
// - 複数形 '/workspaces/:workspace' → 'workspace' スコープ。読み取りはエントリが登録済みであれば可
//   （非アクティブでも可）、書き込みはアクティブかつ信頼済みランタイムが必須。
export function registerWorkspaceMcpConfigRoutes(
  app: Application,
  deps: McpConfigRoutesDeps,
): void {
  registerFor(
    app,
    '/workspace',
    'user',
    () => ({ workspaceCwd: deps.workspaceRegistry.primaryEntry.workspaceCwd }),
    () => ({ workspaceCwd: deps.workspaceRegistry.primaryEntry.workspaceCwd }),
    deps,
  );
  registerFor(
    app,
    '/workspaces/:workspace',
    'workspace',
    (req, res) => {
      const entry = resolveWorkspaceEntryFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      return entry ? { workspaceCwd: entry.workspaceCwd } : null;
    },
    (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      return runtime && requireTrustedWorkspaceRuntime(runtime, res)
        ? { workspaceCwd: runtime.workspaceCwd, runtime }
        : null;
    },
    deps,
  );
}
