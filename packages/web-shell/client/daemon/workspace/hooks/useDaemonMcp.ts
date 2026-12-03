/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useMemo } from 'react';
import { useDaemonWorkspaceEventSignals } from '../../session/DaemonSessionProvider.js';
import { useDaemonWorkspace } from '../DaemonWorkspaceProvider.js';
import type { DaemonResourceOptions } from '../types.js';
import { useDaemonResource } from './useDaemonResource.js';
import { useWorkspaceEventReload } from './useWorkspaceEventReload.js';

// 【補足】このファイルの役割: MCP（Model Context Protocol: 外部ツール/リソースをエージェントに提供する仕組み）
// サーバーの状態を読み込み、設定・初期化・再読み込み・ツール/リソース一覧取得・再起動・有効化/無効化・
// 追加/削除の操作関数をまとめて返す React フック。daemon-react-sdk.ts では useMcp として公開され、
// MCP 管理画面が利用する【推測】。mcpVersion（MCP 関連イベント）で自動再読み込みする。
// workspaceCwd を指定すると、そのワークスペース専用クライアント（client.workspaceByCwd）経由で
// ワークスペースのランタイム（runtime: そのワークスペース用のエージェントプロセス）に対して操作する。

interface DaemonMcpOptions extends DaemonResourceOptions {
  workspaceCwd?: string;
}

export function useDaemonMcp(options: DaemonMcpOptions = {}) {
  const { actions, client, workspaceCwd } = useDaemonWorkspace();
  const { workspaceCwd: requestedWorkspaceCwd, ...resourceOptions } = options;
  const workspaceClient = useMemo(
    () =>
      requestedWorkspaceCwd
        ? client.workspaceByCwd(requestedWorkspaceCwd)
        : undefined,
    [client, requestedWorkspaceCwd],
  );
  const load = useCallback(
    () =>
      workspaceClient ? workspaceClient.runtimeMcp() : actions.loadMcpStatus(),
    [actions, workspaceClient],
  );
  const result = useDaemonResource(load, resourceOptions);
  const signals = useDaemonWorkspaceEventSignals();
  useWorkspaceEventReload(
    signals?.mcpVersion,
    result.reload,
    resourceOptions.autoLoad === true || result.data !== undefined,
  );
  // 【補足】操作関数群。基本方針は「workspaceClient があればワークスペース限定ルート、
  // 無ければ Provider の actions（プライマリワークスペースのルート）」。
  // useMemo で依存値が変わらない限り同じオブジェクトを返し、利用側の再レンダーを抑える。
  const api = useMemo(
    () => ({
      ensureRuntime: () =>
        workspaceClient
          ? workspaceClient.ensureRuntime()
          : actions.ensureRuntime(),
      runtimeStatus: () =>
        workspaceClient
          ? workspaceClient.runtimeStatus()
          : workspaceCwd
            ? client.workspaceByCwd(workspaceCwd).runtimeStatus()
            : Promise.reject(new Error('Workspace is unavailable.')),
      loadConfig: () =>
        workspaceClient ? workspaceClient.mcpConfig() : actions.loadMcpConfig(),
      initialize: () =>
        workspaceClient
          ? workspaceClient.ensureRuntime().then(() => ({ accepted: true }))
          : actions.initializeMcp(),
      reloadConfig: () =>
        workspaceClient
          ? workspaceClient.reloadRuntimeMcp()
          : actions.reloadMcp(),
      loadTools: (serverName: string) =>
        workspaceClient
          ? workspaceClient.runtimeMcpTools(serverName)
          : actions.loadMcpTools(serverName),
      loadResources: (serverName: string) =>
        workspaceClient
          ? workspaceClient.runtimeMcpResources(serverName)
          : actions.loadMcpResources(serverName),
      restartServer: (serverName: string) =>
        workspaceClient
          ? workspaceClient.restartRuntimeMcpServer(serverName)
          : actions.restartMcpServer(serverName),
      // 【補足】`Parameters<typeof fn>[1]` は関数 fn の第 2 引数の型を取り出すユーティリティ型。
      // 別ワークスペースでの enable/disable は、ランタイム操作ではなく設定ファイル（settings）の書き換えで実現する:
      //   - enable: user スコープと workspace スコープの両方で有効化する。
      //   - disable: 現在の設定を読み、サーバーが user 設定にだけ存在すれば user、そうでなければ workspace で無効化する。
      // 各スコープの結果の changed を OR で集約し、どれも changed を返さなければ戻り値に含めない。
      // それ以外の action（restart 等）はランタイム操作 manageRuntimeMcpServer に委譲する。
      manageServer: async (
        serverName: string,
        action: Parameters<typeof actions.manageMcpServer>[1],
      ) => {
        if (!workspaceClient)
          return actions.manageMcpServer(serverName, action);
        if (action !== 'enable' && action !== 'disable') {
          return workspaceClient.manageRuntimeMcpServer(serverName, action);
        }
        const config =
          action === 'disable' ? await workspaceClient.mcpConfig() : undefined;
        const scopes =
          action === 'enable'
            ? (['user', 'workspace'] as const)
            : [
                Object.hasOwn(config!.user, serverName) &&
                !Object.hasOwn(config!.workspace, serverName)
                  ? ('user' as const)
                  : ('workspace' as const),
              ];
        let changed: boolean | undefined;
        for (const scope of scopes) {
          const result = await (scope === 'user'
            ? client.setUserMcpServerEnabled(serverName, action === 'enable')
            : workspaceClient.setMcpServerEnabled(
                serverName,
                action === 'enable',
              ));
          if (result.changed !== undefined) {
            changed = (changed ?? false) || result.changed;
          }
        }
        return {
          serverName,
          action,
          ok: true as const,
          ...(changed === undefined ? {} : { changed }),
        };
      },
      // 【補足】ランタイム限定（設定ファイルに保存しない一時的な）MCP サーバーの追加/削除は
      // プライマリワークスペースでしかサポートされないため、別ワークスペースでは即座に reject する。
      addServer: (
        request: Parameters<typeof actions.addRuntimeMcpServer>[0],
      ) =>
        workspaceClient
          ? Promise.reject(
              new Error(
                'Runtime-only MCP servers are unavailable outside the primary workspace.',
              ),
            )
          : actions.addRuntimeMcpServer(request),
      removeServer: (name: string) =>
        workspaceClient
          ? Promise.reject(
              new Error(
                'Runtime-only MCP servers are unavailable outside the primary workspace.',
              ),
            )
          : actions.removeRuntimeMcpServer(name),
      // 【補足】設定ファイル上の MCP サーバー定義の変更。workspace スコープかつ別ワークスペースのときだけ
      // そのワークスペースのクライアントを使い、user スコープ（全ワークスペース共通）は常に actions 経由。
      setConfigServer: (
        name: string,
        scope: 'user' | 'workspace',
        config: Record<string, unknown>,
      ) =>
        scope === 'workspace' && workspaceClient
          ? workspaceClient.setMcpServer(name, config)
          : actions.setMcpServer(name, scope, config),
      removeConfigServer: (name: string, scope: 'user' | 'workspace') =>
        scope === 'workspace' && workspaceClient
          ? workspaceClient.removeMcpServer(name)
          : actions.removeMcpServer(name, scope),
      setConfigServerEnabled: (
        name: string,
        scope: 'user' | 'workspace',
        enabled: boolean,
      ) =>
        scope === 'workspace' && workspaceClient
          ? workspaceClient.setMcpServerEnabled(name, enabled)
          : actions.setMcpServerEnabled(name, scope, enabled),
    }),
    [actions, client, workspaceClient, workspaceCwd],
  );
  return { ...result, status: result.data, ...api };
}
